//! The impairment simulator (spec 9.6): sits between the socket and the SFU logic and applies, per
//! participant and direction, random and burst loss, delay, jitter, a rate cap with a bounded queue and
//! a blackhole. Compiled only with the `test-hooks` feature; driven by `POST /debug/impair`.

use std::collections::{BTreeMap, VecDeque};
use std::time::{Duration, Instant};

use serde::Deserialize;
use wtg_proto::Pid;

/// Impairment of one direction. All fields default to "no impairment".
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Rule {
    /// Random loss, 0..1.
    pub loss: f64,
    /// Burst loss: probability to enter a burst per packet, and mean burst length in packets.
    pub burst: f64,
    pub burst_len: f64,
    /// Fixed one-way delay and uniform jitter, ms.
    pub delay_ms: u64,
    pub jitter_ms: u64,
    /// Rate cap in kbit/s (0 = none) with a queue of at most `queue_ms` (default 300 ms) behind it.
    pub rate_kbps: u64,
    pub queue_ms: u64,
    /// Drop everything.
    pub blackhole: bool,
}

impl Rule {
    pub fn is_none(&self) -> bool {
        *self == Rule::default()
    }
}

/// Up = client to server, down = server to client.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(default)]
pub struct Impairment {
    pub up: Rule,
    pub down: Rule,
}

#[derive(Debug, Default)]
struct Lane {
    rule: Rule,
    in_burst: u64,
    /// When the bottleneck link is free again (rate cap).
    busy_until: Option<Instant>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Dir {
    Up,
    Down,
}

/// Verdict for one packet.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    Pass,
    Drop,
    Delay(Instant),
}

#[derive(Debug)]
pub struct Impairments {
    lanes: BTreeMap<(Pid, Dir), Lane>,
    rng: u64,
    pub dropped: u64,
}

impl Default for Impairments {
    fn default() -> Self {
        Self { lanes: BTreeMap::new(), rng: 0x9e37_79b9_7f4a_7c15, dropped: 0 }
    }
}

impl Impairments {
    pub fn set(&mut self, pid: Pid, imp: Impairment) {
        for (dir, rule) in [(Dir::Up, imp.up), (Dir::Down, imp.down)] {
            if rule.is_none() {
                self.lanes.remove(&(pid.clone(), dir));
            } else {
                let lane = self.lanes.entry((pid.clone(), dir)).or_default();
                lane.rule = rule;
            }
        }
    }

    pub fn clear(&mut self) {
        self.lanes.clear();
    }

    pub fn active(&self) -> bool {
        !self.lanes.is_empty()
    }

    fn rand(&mut self) -> f64 {
        // SplitMix64: deterministic, good enough for test impairments.
        self.rng = self.rng.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.rng;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        ((z ^ (z >> 31)) >> 11) as f64 / (1u64 << 53) as f64
    }

    pub fn judge(&mut self, pid: &Pid, dir: Dir, now: Instant, bytes: usize) -> Verdict {
        let Some(rule) = self.lanes.get(&(pid.clone(), dir)).map(|l| l.rule.clone()) else { return Verdict::Pass };
        if rule.blackhole {
            self.dropped += 1;
            return Verdict::Drop;
        }
        let r1 = self.rand();
        let r2 = self.rand();
        let r3 = self.rand();
        let Some(lane) = self.lanes.get_mut(&(pid.clone(), dir)) else { return Verdict::Pass };
        if lane.in_burst > 0 {
            lane.in_burst -= 1;
            self.dropped += 1;
            return Verdict::Drop;
        }
        if rule.burst > 0.0 && r1 < rule.burst {
            lane.in_burst = rule.burst_len.max(1.0).round() as u64 - 1;
            self.dropped += 1;
            return Verdict::Drop;
        }
        if r2 < rule.loss {
            self.dropped += 1;
            return Verdict::Drop;
        }
        let mut at = now;
        if rule.rate_kbps > 0 {
            // A bottleneck link: serialise at the rate, drop when the queue is longer than allowed.
            let tx = Duration::from_micros(bytes as u64 * 8 * 1000 / rule.rate_kbps.max(1));
            let start = lane.busy_until.filter(|b| *b > now).unwrap_or(now);
            let queue = start.saturating_duration_since(now);
            let limit = Duration::from_millis(if rule.queue_ms == 0 { 300 } else { rule.queue_ms });
            if queue > limit {
                self.dropped += 1;
                return Verdict::Drop;
            }
            lane.busy_until = Some(start + tx);
            at = start + tx;
        }
        let delay = rule.delay_ms as f64 + rule.jitter_ms as f64 * r3;
        at += Duration::from_micros((delay * 1000.0) as u64);
        if at > now { Verdict::Delay(at) } else { Verdict::Pass }
    }
}

/// Packets held back by delay, jitter or the rate cap, released in time order.
#[derive(Debug)]
pub struct Held<T> {
    q: VecDeque<(Instant, u64, T)>,
    seq: u64,
}

impl<T> Default for Held<T> {
    fn default() -> Self {
        Self { q: VecDeque::new(), seq: 0 }
    }
}

impl<T> Held<T> {
    pub fn push(&mut self, at: Instant, item: T) {
        self.seq += 1;
        // Keep sorted by release time (stable for equal times); jitter may reorder, as real networks do.
        let pos = self.q.iter().position(|(t, _, _)| *t > at).unwrap_or(self.q.len());
        self.q.insert(pos, (at, self.seq, item));
    }

    pub fn next(&self) -> Option<Instant> {
        self.q.front().map(|(t, _, _)| *t)
    }

    pub fn pop_due(&mut self, now: Instant) -> Option<T> {
        if self.q.front().is_some_and(|(t, _, _)| *t <= now) { self.q.pop_front().map(|(_, _, x)| x) } else { None }
    }
}
