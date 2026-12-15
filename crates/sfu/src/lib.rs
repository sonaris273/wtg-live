//! The SFU logic (spec 9), sans-IO: one `str0m::Rtc` per participant, receive-slot binding, frame-level
//! forwarding with timestamp continuity per slot, simulcast layer selection and downlink allocation,
//! publish control, keyframe coalescing and speaker detection.
//!
//! The driver (`wtg-server`) feeds packets, timeouts and control commands in and sends the transmits
//! out. Nothing here touches a socket or reads the clock.
#![cfg_attr(test, allow(clippy::unwrap_used, clippy::expect_used, clippy::panic))]

pub mod alloc;
#[cfg(feature = "test-hooks")]
pub mod impair;
mod sdp;
#[cfg(test)]
mod tests;

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};

use str0m::bwe::{Bitrate, BweKind};
use str0m::crypto::CryptoProvider;
use str0m::format::CodecExtra;
use str0m::media::{Frequency, KeyframeRequestKind, MediaData, MediaTime, Mid, Rid};
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc};
use wtg_proto::{ConnState, LayerCtl, Pid, RoomId, SlotBinding, Speaker, Tile};
use wtg_room::{MediaCmd, MediaEvent};

pub use sdp::OfferLayout;

/// Minimum distance between two keyframe requests to the same publisher (spec 9.4).
const KEYFRAME_COALESCE: Duration = Duration::from_millis(500);
/// Speaker updates at most this often (spec 8.4: at most 5 Hz).
const SPEAKERS_EVERY: Duration = Duration::from_millis(200);
/// A transport that has not connected (or lost ICE) for this long is dropped.
const DEAD_AFTER: Duration = Duration::from_secs(60);
/// Downlink allocation and publish control run this often (and on every rebind or layout change).
const ALLOCATE_EVERY: Duration = Duration::from_millis(500);
/// Server-side numbers for the presenter overlay are sent this often.
const QUALITY_EVERY: Duration = Duration::from_secs(2);
/// The downlink estimator starts here before feedback arrives.
const BWE_INITIAL_KBPS: u64 = 1_000;
/// Share of the downlink estimate the allocation may plan with; the rest absorbs estimate noise.
const BUDGET_SHARE: f64 = 0.85;
/// Bit/s one forwarded audio stream costs on the wire with RED (two redundant frames). RED stays on at
/// every rate (spec 11.3): measured at an 80 kbit/s cap it recovers the queue's losses (scenario 10).
const AUDIO_COST: f64 = 110_000.0;
/// A layer the publisher was asked for but does not send after this long counts as failed (the browser
/// suspends layers its uplink cannot carry) and is tried again after `LAYER_RETRY`.
const LAYER_GRACE: Duration = Duration::from_secs(2);
const LAYER_RETRY: Duration = Duration::from_secs(10);
/// Packets a gap in received audio may hold later frames back (see the `Rtc` set-up).
const AUDIO_REORDER: usize = 5;
/// No packet from a participant for this long is an outage: the allocation freezes, and when packets
/// return the downlink estimator restarts from the estimate before the outage.
const OUTAGE_AFTER: Duration = Duration::from_secs(1);
/// How long after a pause in sending the estimate is held (see `Peer::resume_grace`).
const RESUME_GRACE: Duration = Duration::from_secs(2);
/// Recovery restarts of the downlink estimator (see `allocate`): after this many rising estimates in a
/// row, at most once per spacing.
const RECOVER_RISES: u32 = 1;
/// After a recovery restart its start rate is held this long (as after a pause, `RESUME_GRACE`).
const RECOVER_HOLD: Duration = Duration::from_secs(1);
const RECOVER_SPACING: Duration = Duration::from_secs(5);
/// Within this window after a recovery restart, the estimator is restarted again from the new estimate
/// whenever it has grown by RECOVER_CHAIN_GAIN since the last restart (a new pair of initial probes).
/// A recovery restart needs a loss report within this window.
const RECOVER_AFTER_LOSS: Duration = Duration::from_secs(20);
const RECOVER_CHAIN: Duration = Duration::from_secs(3);
const RECOVER_CHAIN_GAIN: f64 = 1.3;
const RECOVER_CHAIN_STEP: Duration = Duration::from_millis(400);
/// While the downlink estimate holds video back, a probe for more is re-armed this often.
const PROBE_EVERY: Duration = Duration::from_secs(4);
/// 1080p in a call of two (spec 9.4, `f` in HD mode): the publishers capture and send their top layer at
/// 1920x1080 and up to HD_RATE (3 Mbit/s) once both downlink estimates carry it: HD_ENTER is HD_RATE plus
/// audio within BUDGET_SHARE. They go back to 720p when either side stops getting the top layer for
/// HD_SHORT checks in a row (the allocation, with the layer's measured rate, no longer fits it), when
/// loss is reported, when either estimate falls below HD_LEAVE, or when a third participant joins.
/// HD_LEAVE is well below HD_ENTER: in HD less than HD_RATE is often sent (1.1-1.3 Mbit/s measured with
/// Chromium's test camera), so the estimate above that is untested and wanders (seen: 2.3-5.1 Mbit/s on
/// loopback within seconds, without loss).
const HD_RATE: u64 = 3_000_000;
const HD_ENTER: u64 = 3_700_000;
const HD_LEAVE: u64 = 2_000_000;
const HD_SHORT: u32 = 3;
/// An estimate rises to at most 1.5x of what is acknowledged, so with 720p flowing it cannot show
/// HD_ENTER: once a call of two has received its full layers without loss for HD_STABLE (an upgrade after
/// good seconds, as in spec 11.4), both sides are padded towards HD_ENTER for at most HD_TRY. A try that
/// fails, and leaving HD, wait HD_RETRY before the next try.
const HD_STABLE: Duration = Duration::from_secs(15);
/// Only for tiles taller than this (device pixels): smaller ones are covered by 720p (see
/// `layer_for_height`), so 1080p would cost bandwidth without a visible gain.
const HD_TILE: u32 = 720 * 5 / 4;
/// Frame-rate guard: HD must not cost frame rate. After HD_GUARD_GRACE (the switch itself: new capture
/// size, keyframe, encoder ramp), HD is left for the rest of the call when either publisher's top layer
/// arrives at less than HD_SLOW of its rate at 720p for HD_SLOW_TICKS checks in a row (3 s), or when a
/// browser's statistics report taken wholly in HD shows it decoding at less than HD_SLOW of its last
/// report at 720p, or its camera newly limited by CPU. 85 %: at the test camera's 20 fps that is 17 fps;
/// the frame rate of a healthy call moves by about one frame per second between checks. Measured before
/// the guard: 16.4-18.6 fps in HD where 720p gave 20 (passing runs) and 11.0-14.0 fps (failing runs).
const HD_SLOW: f64 = 0.85;
const HD_SLOW_TICKS: u32 = 6;
const HD_GUARD_GRACE: Duration = Duration::from_secs(4);
/// A browser statistics report covers this long (`STATS_REPORT_MS` in the client engine).
const RX_REPORT: Duration = Duration::from_secs(5);
const HD_TRY: Duration = Duration::from_secs(8);
const HD_RETRY: Duration = Duration::from_secs(30);
/// Simulcast layer names in quality order (spec 9.4); other rids sort after these in offer order.
const RID_ORDER: [&str; 3] = ["q", "h", "f"];
/// Nominal bitrate per rid (spec 9.4), used until the layer's real rate has been measured.
fn nominal_rate(rid: Option<&Rid>, hd: bool) -> u64 {
    match rid.map(|r| &**r) {
        Some("q") => 150_000,
        Some("h") => 500_000,
        Some("f") if hd => HD_RATE,
        Some("f") => 1_700_000,
        _ => 800_000,
    }
}
/// Pixel height of each rid at a 720p capture (1080p for `f` in HD mode), for choosing the smallest
/// layer that covers a tile.
fn layer_height(rid: Option<&Rid>, hd: bool) -> u32 {
    match rid.map(|r| &**r) {
        Some("q") => 180,
        Some("h") => 360,
        Some("f") if hd => 1080,
        _ => 720,
    }
}

#[derive(Debug, Clone)]
pub struct SfuConfig {
    /// Host candidates announced to clients (public address and UDP port of the shared socket).
    pub candidates: Vec<SocketAddr>,
    /// Automatic 1080p for calls of two (see HD_ENTER). Off: calls stay at 720p.
    pub hd: bool,
}

/// A datagram to send.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Transmit {
    pub source: SocketAddr,
    pub destination: SocketAddr,
    pub data: Vec<u8>,
}

#[derive(Debug)]
pub enum Out {
    Transmit(Transmit),
    Event(MediaEvent),
}

/// Counters for metrics and tests.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Counters {
    pub packets_in: u64,
    pub unmatched_in: u64,
    pub frames_in: u64,
    pub frames_out: u64,
    pub keyframe_requests: u64,
    /// RTP packets received in RED format on a microphone line (uplink RED in use).
    pub red_in: u64,
    pub transports: u64,
    pub transports_dropped: u64,
}

#[derive(Debug, Default)]
struct Slot {
    audio: Option<Mid>,
    video: Option<Mid>,
    source: Option<Pid>,
    /// Spatial layer of the source being forwarded now; `None` until a keyframe of `want` arrived.
    cur: Option<usize>,
    /// Layer the allocation chose; `None` pauses video on this slot. A switch happens at a keyframe of
    /// the new layer; until then the old one keeps flowing.
    want: Option<usize>,
    /// Highest temporal layer forwarded (2 = all).
    max_tl: u8,
    /// Step allocated last, for hysteresis.
    step: Option<alloc::Step>,
    audio_ts: Continuity,
    video_ts: Continuity,
}

/// Keeps the outgoing RTP timestamps of one m-line continuous across source changes (spec 9.2).
#[derive(Debug, Default)]
struct Continuity {
    /// Source participant and spatial layer the offset belongs to.
    source: Option<(Pid, usize)>,
    offset: i64,
    last_out: Option<(u64, Instant)>,
}

impl Continuity {
    fn map(&mut self, source: &Pid, layer: usize, t: MediaTime, now: Instant) -> MediaTime {
        let freq = t.frequency();
        if self.source.as_ref().is_none_or(|(p, l)| p != source || *l != layer) {
            self.source = Some((source.clone(), layer));
            self.offset = match self.last_out {
                // Continue from the last timestamp sent, advanced by the wall-clock gap.
                Some((last, at)) => {
                    let gap = now.saturating_duration_since(at).as_micros() as i64 * i64::from(freq.get()) / 1_000_000;
                    (last as i64).wrapping_add(gap.max(1)).wrapping_sub(t.numer() as i64)
                }
                None => 0,
            };
        }
        let out = (t.numer() as i64).wrapping_add(self.offset) as u64;
        self.last_out = Some((out, now));
        MediaTime::new(out, freq)
    }
}

struct Peer {
    room: RoomId,
    rtc: Rtc,
    fingerprint: String,
    audio_in: Option<Mid>,
    video_in: Option<Mid>,
    slots: Vec<Slot>,
    timeout: Instant,
    created: Instant,
    connected: bool,
    lost_since: Option<Instant>,
    /// Last keyframe request per spatial layer of this publisher.
    keyframe_req: BTreeMap<usize, Instant>,
    /// Smoothed audio level in dBov (-127..0) for speaker detection.
    level: f32,
    level_at: Option<Instant>,
    /// As a publisher: simulcast layers, lowest first (empty: one layer), and their measured rates.
    rids: Vec<Rid>,
    /// RED payload type the client offered for its microphone.
    red_pt: Option<u8>,
    meters: Vec<Meter>,
    /// Whether the camera sends VP8 temporal layers (seen a frame with a layer index above 0).
    temporal: bool,
    /// Last `publish` sent to this publisher (active flag per layer).
    published: Option<Vec<bool>>,
    /// Per layer: since when it is switched on, and when it last failed to arrive.
    on_at: Vec<Option<Instant>>,
    failed_at: Vec<Option<Instant>>,
    /// Last packet from this participant, recent estimates, and the estimate to restart from after an
    /// outage.
    last_rx: Instant,
    est_hist: VecDeque<u64>,
    outage_est: Option<u64>,
    /// Last re-armed probe while the estimate holds video back.
    probe_at: Option<Instant>,
    /// Bytes sent to this participant, and the estimate the allocation last used.
    sent: Meter,
    usable_est: u64,
    /// After a pause in what is sent to this participant (the source's outage, everyone's camera off), the
    /// burst at resumption is no congestion evidence: until then the estimate is not lowered.
    resume_grace: Option<Instant>,
    /// When the start-up hold after the first source ends and the estimate is checked once.
    start_check: Option<Instant>,
    /// Last receiver report of more than 1 % loss on what we send, and the last recovery probe.
    lossy_at: Option<Instant>,
    recover_at: Option<Instant>,
    /// Time and start rate of the last recovery restart (first or chained).
    recover_last: Option<(Instant, u64)>,
    /// Raw estimate at the last allocation and how many allocations in a row it rose.
    prev_raw: u64,
    rises: u32,
    /// As a subscriber: downlink estimate in bit/s, tile height per source, starved state.
    estimate: Option<u64>,
    tiles: BTreeMap<Pid, u32>,
    weak: bool,
    /// Since when the allocation has not starved (recovery from `weak` needs 2 s of it).
    ok_since: Option<Instant>,
    quality_at: Option<Instant>,
    /// As a publisher: sends its top layer at 1080p (HD mode). As a subscriber: padded towards HD_ENTER
    /// during an HD try.
    hd: bool,
    hd_pad: bool,
    published_hd: bool,
    /// As a subscriber: the last statistics report of the browser (spec 15, every 5 s): when it came,
    /// frames decoded per second over that report, and whether the camera sender was limited by CPU.
    rx_report: Option<(Instant, f32, bool)>,
}

/// Incoming bitrate and frame rate of one layer.
#[derive(Debug, Default, Clone)]
struct Meter {
    bytes: u64,
    rate: Option<f64>,
    seen: Option<Instant>,
    /// Frames since the last tick; frame rate smoothed over about 1 s and over about 5 s.
    frames: u64,
    fps: Option<f64>,
    fps_slow: Option<f64>,
}

impl Meter {
    fn add(&mut self, now: Instant, len: usize) {
        // Payload plus about 50 bytes of IP, UDP, RTP and SRTP per packet of ~1100 bytes.
        self.bytes += len as u64 + 50 * (len as u64).div_ceil(1100);
        self.frames += 1;
        self.seen = Some(now);
    }

    fn tick(&mut self, now: Instant, dt: Duration) {
        if self.seen.is_none_or(|t| now.saturating_duration_since(t) > Duration::from_secs(2)) {
            self.rate = None;
            self.seen = None;
            self.fps = None;
            self.fps_slow = None;
        } else if dt > Duration::ZERO {
            let r = self.bytes as f64 * 8.0 / dt.as_secs_f64();
            self.rate = Some(self.rate.map_or(r, |old| 0.5 * old + 0.5 * r));
            let f = self.frames as f64 / dt.as_secs_f64();
            self.fps = Some(self.fps.map_or(f, |old| 0.5 * old + 0.5 * f));
            self.fps_slow = Some(self.fps_slow.map_or(f, |old| 0.9 * old + 0.1 * f));
        }
        self.bytes = 0;
        self.frames = 0;
    }
}

impl Peer {
    /// Spatial layer index of a received video frame; `None` for an rid not in the offer.
    fn layer_of(&self, rid: Option<Rid>) -> Option<usize> {
        if self.rids.is_empty() {
            return Some(0);
        }
        rid.and_then(|r| self.rids.iter().position(|x| *x == r))
    }

    fn layer_count(&self) -> usize {
        self.rids.len().max(1)
    }

    fn rid(&self, layer: usize) -> Option<Rid> {
        self.rids.get(layer).copied()
    }

    /// Bitrate per layer for the allocation. A camera that sends nothing at all (off) costs nothing,
    /// so its slot stays ready for the first frame.
    fn rates(&self) -> Vec<u64> {
        if self.meters.iter().all(|m| m.seen.is_none() && m.rate.is_none()) {
            return vec![0; self.layer_count()];
        }
        (0..self.layer_count())
            .map(|l| {
                let nominal = nominal_rate(self.rid(l).as_ref(), self.hd);
                // A measured rate, but never far below nominal: a layer that just started is ramping up.
                self.meters.get(l).and_then(|m| m.rate).map_or(nominal, |r| (r as u64).max(nominal / 3))
            })
            .collect()
    }

    /// Smallest layer whose height covers a tile `h` device pixels tall (spec 9.4).
    fn layer_for_height(&self, h: Option<u32>) -> usize {
        let top = self.layer_count() - 1;
        let Some(h) = h else { return top };
        // A layer covers a tile up to 25 % larger than itself.
        (0..=top).find(|&l| layer_height(self.rid(l).as_ref(), self.hd) * 5 / 4 >= h).unwrap_or(top)
    }

    /// Highest layer that is not known to be failing (the lowest always counts as available).
    fn top_available(&self, now: Instant) -> usize {
        (1..self.layer_count())
            .rev()
            .find(|&l| {
                self.failed_at.get(l).copied().flatten().is_none_or(|t| now.saturating_duration_since(t) > LAYER_RETRY)
            })
            .unwrap_or(0)
    }

    /// Marks layers that were requested but do not arrive as failed, and clears layers that arrive.
    fn check_layers(&mut self, now: Instant) -> bool {
        let recent = |m: &Meter| m.seen.is_some_and(|t| now.saturating_duration_since(t) < Duration::from_millis(1500));
        // Only while the camera sends at all (the lowest layer is always on).
        let sending = self.meters.first().is_some_and(recent);
        let mut changed = false;
        for l in 1..self.layer_count() {
            let arrives = self.meters.get(l).is_some_and(recent);
            let failed = self.failed_at.get(l).copied().flatten();
            let on_long =
                self.on_at.get(l).copied().flatten().is_some_and(|t| now.saturating_duration_since(t) > LAYER_GRACE);
            let next = if arrives {
                None
            } else if sending && on_long && failed.is_none_or(|t| now.saturating_duration_since(t) > LAYER_RETRY) {
                Some(now)
            } else {
                failed
            };
            if next != failed {
                changed = true;
                if let Some(x) = self.failed_at.get_mut(l) {
                    *x = next;
                }
            }
        }
        changed
    }

    fn layer_name(&self, layer: usize) -> String {
        self.rid(layer).map_or_else(|| "1".to_string(), |r| r.to_string())
    }
}

fn rid_rank(r: &str) -> usize {
    RID_ORDER.iter().position(|x| *x == r).unwrap_or(RID_ORDER.len())
}

/// One member's 720p reference for the frame-rate guard: its top layer's frame rate, and its browser's
/// last report (frames decoded per second, camera limited by CPU).
type HdBase = (Pid, f64, Option<(f32, bool)>);
/// One member's frame rates now: top layer (about 1 s, about 5 s), last browser report.
type HdRates = (Pid, Option<f64>, Option<f64>, Option<(Instant, f32, bool)>);

/// Per-room speaker state for change detection.
#[derive(Default)]
struct RoomState {
    last_speakers: Vec<Speaker>,
    last_sent: Option<Instant>,
    /// HD mode (see HD_ENTER): on, the running try, and the earliest next try.
    hd: bool,
    hd_try: Option<Instant>,
    hd_next: Option<Instant>,
    /// Checks in a row (one per ALLOCATE_EVERY) in HD mode with a side not getting the top layer.
    hd_short: u32,
    /// Since when both sides get their full layers without loss.
    hd_good: Option<Instant>,
    /// Frame-rate guard (see HD_SLOW): when HD started, per member the top layer's frame rate and the
    /// browser's last report before it, checks in a row with HD slower, and whether HD is off for the
    /// rest of this call.
    hd_since: Option<Instant>,
    hd_base: Vec<HdBase>,
    hd_slow: u32,
    hd_blocked: bool,
}

pub struct Sfu {
    cfg: SfuConfig,
    crypto: Arc<CryptoProvider>,
    peers: BTreeMap<Pid, Peer>,
    /// Admitted participants per room (from `Join`/`Leave`), also for those without a transport yet.
    admitted: BTreeMap<RoomId, BTreeSet<Pid>>,
    rooms: BTreeMap<RoomId, RoomState>,
    /// Last source address per participant: the fast path of the demultiplexer.
    by_addr: BTreeMap<SocketAddr, Pid>,
    out: Egress,
    pub counters: Counters,
    alloc_at: Option<Instant>,
    #[cfg(feature = "test-hooks")]
    held_in: impair::Held<(Pid, SocketAddr, SocketAddr, Vec<u8>)>,
}

/// Outgoing datagrams and events. With `test-hooks`, datagrams pass the impairment simulator.
#[derive(Default)]
struct Egress {
    q: VecDeque<Out>,
    #[cfg(feature = "test-hooks")]
    imp: impair::Impairments,
    #[cfg(feature = "test-hooks")]
    held: impair::Held<Transmit>,
}

impl Egress {
    fn event(&mut self, e: MediaEvent) {
        self.q.push_back(Out::Event(e));
    }

    #[cfg_attr(not(feature = "test-hooks"), allow(unused_variables))]
    fn transmit(&mut self, now: Instant, pid: &Pid, t: Transmit) {
        #[cfg(feature = "test-hooks")]
        match self.imp.judge(pid, impair::Dir::Down, now, t.data.len()) {
            impair::Verdict::Drop => return,
            impair::Verdict::Delay(at) => return self.held.push(at, t),
            impair::Verdict::Pass => {}
        }
        self.q.push_back(Out::Transmit(t));
    }
}

enum Work {
    Forward(Pid, Box<MediaData>),
    /// Ask a publisher for a keyframe of one spatial layer, or of every layer (`None`).
    Keyframe(Pid, Option<usize>),
}

impl Sfu {
    pub fn new(cfg: SfuConfig, crypto: Arc<CryptoProvider>) -> Self {
        Self {
            cfg,
            crypto,
            peers: BTreeMap::new(),
            admitted: BTreeMap::new(),
            rooms: BTreeMap::new(),
            by_addr: BTreeMap::new(),
            out: Egress::default(),
            counters: Counters::default(),
            alloc_at: None,
            #[cfg(feature = "test-hooks")]
            held_in: impair::Held::default(),
        }
    }

    /// The next output, if any. Call until `None` after every `handle_*`.
    pub fn poll(&mut self) -> Option<Out> {
        self.out.q.pop_front()
    }

    /// Earliest time `handle_timeout` must be called.
    pub fn next_timeout(&self) -> Option<Instant> {
        let t = self.peers.values().map(|p| p.timeout).min();
        #[cfg(feature = "test-hooks")]
        let t = [t, self.held_in.next(), self.out.held.next()].into_iter().flatten().min();
        t
    }

    /// Test hook: impair the network of one participant (spec 9.6).
    #[cfg(feature = "test-hooks")]
    pub fn impair(&mut self, pid: Pid, imp: impair::Impairment) {
        self.out.imp.set(pid, imp);
    }

    #[cfg(feature = "test-hooks")]
    pub fn impair_clear(&mut self) {
        self.out.imp.clear();
    }

    pub fn peer_count(&self) -> usize {
        self.peers.len()
    }

    /// A control-plane command.
    pub fn handle_cmd(&mut self, now: Instant, cmd: MediaCmd) {
        match cmd {
            MediaCmd::Offer { room, pid, sdp, r#gen, ice_restart: _ } => self.offer(now, room, pid, &sdp, r#gen),
            MediaCmd::Join { room, pid } => {
                self.admitted.entry(room.clone()).or_default().insert(pid.clone());
                self.rebind_room(now, &room);
                self.request_keyframe(now, &pid, None, true);
            }
            MediaCmd::Leave { pid } => {
                if let Some(room) = self.room_of_admitted(&pid) {
                    if let Some(set) = self.admitted.get_mut(&room) {
                        set.remove(&pid);
                    }
                    self.rebind_room(now, &room);
                }
            }
            MediaCmd::Drop { pid } => self.drop_peer(now, &pid),
            MediaCmd::Received { pid, fps, cpu } => {
                if let Some(p) = self.peers.get_mut(&pid)
                    && let Some(f) = fps
                {
                    p.rx_report = Some((now, f, cpu));
                }
            }
            MediaCmd::Layout { pid, tiles } => {
                if let Some(p) = self.peers.get_mut(&pid) {
                    p.tiles = tiles.into_iter().map(|Tile { pid, h, .. }| (pid, h)).collect();
                    self.allocate(now, &pid);
                }
            }
        }
    }

    /// A datagram from the shared socket.
    pub fn handle_packet(&mut self, now: Instant, source: SocketAddr, destination: SocketAddr, data: &[u8]) {
        self.counters.packets_in += 1;
        let Ok(contents) = data.try_into() else {
            self.counters.unmatched_in += 1;
            return;
        };
        let input = Input::Receive(now, Receive { proto: Protocol::Udp, source, destination, contents });
        // Fast path: the address seen last for a participant; else ask every transport (STUN username).
        let pid = match self.by_addr.get(&source) {
            Some(pid) if self.peers.get(pid).is_some_and(|p| p.rtc.accepts(&input)) => Some(pid.clone()),
            _ => {
                let found = self.peers.iter().find(|(_, p)| p.rtc.accepts(&input)).map(|(pid, _)| pid.clone());
                if let Some(pid) = &found {
                    self.by_addr.insert(source, pid.clone());
                }
                found
            }
        };
        let Some(pid) = pid else {
            self.counters.unmatched_in += 1;
            return;
        };
        // RTP (not RTCP: second byte 192..=223) whose payload type is the offered RED: the header is not
        // encrypted by SRTP, so this needs no decryption.
        if let (Some(&b0), Some(&b1)) = (data.first(), data.get(1))
            && b0 >> 6 == 2
            && !(192..=223).contains(&b1)
            && self.peers.get(&pid).and_then(|p| p.red_pt) == Some(b1 & 0x7f)
        {
            self.counters.red_in += 1;
        }
        #[cfg(feature = "test-hooks")]
        match self.out.imp.judge(&pid, impair::Dir::Up, now, data.len()) {
            impair::Verdict::Drop => return,
            impair::Verdict::Delay(at) => return self.held_in.push(at, (pid, source, destination, data.to_vec())),
            impair::Verdict::Pass => {}
        }
        self.deliver(now, &pid, input);
    }

    fn deliver(&mut self, now: Instant, pid: &Pid, input: Input) {
        let pid = pid.clone();
        if let Some(p) = self.peers.get_mut(&pid) {
            if let Some(est) = p.outage_est.take() {
                // Back after an outage: the estimator lost its feedback during the outage and would
                // start from almost nothing; restart it from where it was.
                tracing::info!(%pid, est, "media back after an outage; downlink estimate restored");
                p.rtc.bwe().reset(Bitrate::bps(est));
                p.estimate = Some(est);
            }
            p.last_rx = now;
            if let Err(e) = p.rtc.handle_input(input) {
                tracing::debug!(%pid, "rtc input error: {e}");
            }
        }
        let mut work = VecDeque::new();
        self.drain(now, &pid, &mut work);
        self.run(now, work);
    }

    /// Timers: drives every transport whose deadline has passed, publishes speakers, drops dead peers.
    pub fn handle_timeout(&mut self, now: Instant) {
        #[cfg(feature = "test-hooks")]
        {
            while let Some(t) = self.out.held.pop_due(now) {
                self.out.q.push_back(Out::Transmit(t));
            }
            while let Some((pid, source, destination, data)) = self.held_in.pop_due(now) {
                if let Ok(contents) = data.as_slice().try_into() {
                    let input = Input::Receive(now, Receive { proto: Protocol::Udp, source, destination, contents });
                    self.deliver(now, &pid, input);
                }
            }
        }
        let due: Vec<Pid> = self.peers.iter().filter(|(_, p)| p.timeout <= now).map(|(k, _)| k.clone()).collect();
        let mut work = VecDeque::new();
        for pid in due {
            if let Some(p) = self.peers.get_mut(&pid)
                && let Err(e) = p.rtc.handle_input(Input::Timeout(now))
            {
                tracing::debug!(%pid, "rtc timeout error: {e}");
            }
            self.drain(now, &pid, &mut work);
        }
        self.run(now, work);
        self.speakers(now);
        if self.alloc_at.is_none_or(|t| now.saturating_duration_since(t) >= ALLOCATE_EVERY) {
            let dt = self.alloc_at.map_or(Duration::ZERO, |t| now.saturating_duration_since(t));
            self.alloc_at = Some(now);
            for (pid, p) in self.peers.iter_mut() {
                for m in &mut p.meters {
                    m.tick(now, dt);
                }
                let was_idle = p.sent.rate.is_none();
                p.sent.tick(now, dt);
                if was_idle && p.sent.rate.is_some() && p.connected {
                    tracing::info!(%pid, est = p.usable_est, "sending again after a pause; estimate held");
                    p.rtc.bwe().reset(Bitrate::bps(p.usable_est));
                    p.estimate = Some(p.usable_est);
                    p.resume_grace = Some(now + RESUME_GRACE);
                }
                if p.check_layers(now) {
                    tracing::info!(%pid, failed = ?p.failed_at.iter().map(Option::is_some).collect::<Vec<_>>(), "layers");
                }
            }
            let pids: Vec<Pid> = self.peers.keys().cloned().collect();
            for pid in &pids {
                self.allocate(now, pid);
            }
            self.update_hd(now);
            for pid in &pids {
                self.publish(now, pid);
                self.quality(now, pid);
            }
        }
        let dead: Vec<Pid> = self
            .peers
            .iter()
            .filter(|(_, p)| {
                !p.rtc.is_alive()
                    || p.lost_since.is_some_and(|t| now.saturating_duration_since(t) > DEAD_AFTER)
                    || (!p.connected && now.saturating_duration_since(p.created) > DEAD_AFTER)
            })
            .map(|(k, _)| k.clone())
            .collect();
        for pid in dead {
            tracing::info!(%pid, "media transport dropped (dead)");
            self.drop_transport(&pid);
        }
    }

    fn offer(&mut self, now: Instant, room: RoomId, pid: Pid, sdp: &str, r#gen: u32) {
        let Some(layout) = OfferLayout::parse(sdp) else {
            tracing::warn!(%pid, "unusable offer");
            return;
        };
        // A different DTLS fingerprint means a new peer connection on the client: new transport.
        let replace = self.peers.get(&pid).is_some_and(|p| p.fingerprint != layout.fingerprint || p.room != room);
        if replace {
            self.drop_transport(&pid);
        }
        if !self.peers.contains_key(&pid) {
            let cfg = Rtc::builder()
                .set_ice_lite(true)
                .set_crypto_provider(self.crypto.clone())
                .clear_codecs()
                // RED (RFC 2198) on audio: received RED is unwrapped by str0m and used to recover
                // losses; towards receivers that negotiated it, two levels of redundancy are sent
                // (spec 9.3, 11.3).
                .enable_opus(true, true)
                .set_red_distances(&[1, 2])
                // A gap in the microphone stream is held for at most AUDIO_REORDER packets (str0m's
                // default, 15 = 300 ms, held every unrecoverable loss and released a burst that cost
                // the receiver 90 ms of concealment each and a larger jitter buffer). Losses that RED
                // repairs are filled from the next packet; the rest is asked for again (NACK, below)
                // and the resent packet arrives within this hold.
                .set_reordering_size_audio(AUDIO_REORDER)
                // Receiver reports of what we send (loss) gate the estimator recovery (RECOVER_RISES).
                .set_stats_interval(Some(Duration::from_secs(1)))
                .enable_vp8(true)
                // Send-side estimation of the downlink, fed by the client's transport-wide feedback,
                // with probing towards the rate the allocation wants (spec 9.5).
                .enable_bwe(Some(Bitrate::kbps(BWE_INITIAL_KBPS)));
            // NACK for the microphone: what RED cannot repair (two losses in a row) the SFU asks the
            // browser to resend; Chrome keeps a send history for audio once `nack` is negotiated for Opus
            // (measured: all such gaps refilled within 37-76 ms on the loopback). `str0m` sends NACKs only
            // for streams with a resend payload type unless told otherwise (`forward`).
            let mut cfg = cfg;
            let red = cfg.codec_config().red_distances().to_vec();
            let mut ps = cfg.codec_config().params().to_vec();
            for p in &mut ps {
                if p.spec().codec == str0m::format::Codec::Opus {
                    p.set_fb_nack(true);
                }
            }
            *cfg.codec_config() = str0m::format::CodecConfig::new_from_payload_params(ps);
            cfg.codec_config().set_red_distances(&red);
            let mut rtc = cfg.build(now);
            for addr in &self.cfg.candidates {
                if let Ok(c) = Candidate::host(*addr, "udp") {
                    rtc.add_local_candidate(c);
                }
            }
            self.counters.transports += 1;
            self.peers.insert(
                pid.clone(),
                Peer {
                    room: room.clone(),
                    rtc,
                    fingerprint: layout.fingerprint.clone(),
                    audio_in: None,
                    video_in: None,
                    slots: vec![],
                    timeout: now,
                    created: now,
                    connected: false,
                    lost_since: None,
                    keyframe_req: BTreeMap::new(),
                    level: -127.0,
                    level_at: None,
                    rids: vec![],
                    red_pt: None,
                    meters: vec![Meter::default()],
                    temporal: false,
                    published: None,
                    on_at: vec![Some(now)],
                    failed_at: vec![None],
                    last_rx: now,
                    est_hist: VecDeque::new(),
                    outage_est: None,
                    probe_at: None,
                    sent: Meter::default(),
                    usable_est: BWE_INITIAL_KBPS * 1000,
                    resume_grace: None,
                    start_check: None,
                    lossy_at: None,
                    recover_at: None,
                    recover_last: None,
                    prev_raw: 0,
                    rises: 0,
                    estimate: None,
                    tiles: BTreeMap::new(),
                    weak: false,
                    ok_since: None,
                    quality_at: None,
                    hd: false,
                    hd_pad: false,
                    published_hd: false,
                    rx_report: None,
                },
            );
        }
        let Some(p) = self.peers.get_mut(&pid) else { return };
        let offer = match str0m::change::SdpOffer::from_sdp_string(sdp) {
            Ok(o) => o,
            Err(e) => {
                tracing::warn!(%pid, "offer does not parse: {e}");
                return;
            }
        };
        let answer = match p.rtc.sdp_api().accept_offer(offer) {
            Ok(a) => a,
            Err(e) => {
                tracing::warn!(%pid, "offer rejected: {e}");
                return;
            }
        };
        // The m-line layout is fixed by the client (spec 9.2).
        p.audio_in = layout.audio_in;
        p.video_in = layout.video_in;
        p.red_pt = layout.red_in;
        let mut rids = layout.rids.clone();
        rids.sort_by_key(|r| rid_rank(r));
        let rids: Vec<Rid> = rids.iter().map(|r| Rid::from(r.as_str())).collect();
        if rids != p.rids {
            let n = rids.len().max(1);
            p.meters = vec![Meter::default(); n];
            p.published = None;
            // The browser starts with every layer on.
            p.on_at = vec![Some(now); n];
            p.failed_at = vec![None; n];
            p.rids = rids;
        }
        for (i, (a, v)) in layout.slots.iter().enumerate() {
            if p.slots.len() <= i {
                p.slots.push(Slot::default());
            }
            if let Some(s) = p.slots.get_mut(i) {
                s.audio = *a;
                s.video = *v;
            }
        }
        let text = sdp::prefer_red_uplink(&sdp::group_slots(&answer.to_sdp_string(), &layout), &layout);
        self.out.event(MediaEvent::Answer { pid: pid.clone(), sdp: text, r#gen });
        let mut work = VecDeque::new();
        self.drain(now, &pid, &mut work);
        self.run(now, work);
        self.rebind(now, &pid);
    }

    /// Drains one transport after a mutation (str0m's single-mutation invariant).
    fn drain(&mut self, now: Instant, pid: &Pid, work: &mut VecDeque<Work>) {
        let Some(p) = self.peers.get_mut(pid) else { return };
        loop {
            match p.rtc.poll_output() {
                Ok(Output::Timeout(t)) => {
                    p.timeout = t;
                    break;
                }
                Ok(Output::Transmit(t)) => {
                    p.sent.bytes += t.contents.len() as u64;
                    p.sent.seen = Some(now);
                    self.out.transmit(
                        now,
                        pid,
                        Transmit { source: t.source, destination: t.destination, data: t.contents.to_vec() },
                    )
                }
                Ok(Output::Event(e)) => match e {
                    Event::IceConnectionStateChange(s) => {
                        tracing::debug!(%pid, "ice {s:?}");
                        match s {
                            IceConnectionState::Disconnected => {
                                p.lost_since.get_or_insert(now);
                            }
                            IceConnectionState::Connected | IceConnectionState::Completed => p.lost_since = None,
                            _ => {}
                        }
                    }
                    Event::Connected => {
                        p.connected = true;
                        p.lost_since = None;
                        tracing::info!(%pid, "media transport connected");
                        work.push_back(Work::Keyframe(pid.clone(), None));
                    }
                    Event::EgressBitrateEstimate(BweKind::Twcc { estimate, .. }) => {
                        p.estimate = Some(estimate.as_u64());
                    }
                    Event::MediaEgressStats(st) => {
                        tracing::trace!(target: "wtg_sfu::alloc", %pid, loss = ?st.loss, mid = %st.mid, "egress stats");
                        if st.loss.is_some_and(|l| l > 0.01) {
                            p.lossy_at = Some(now);
                        }
                    }
                    Event::MediaData(d) => {
                        self.counters.frames_in += 1;
                        if Some(d.mid) == p.audio_in
                            && let Some(db) = d.ext_vals.audio_level
                        {
                            // Fast attack, slow release.
                            let db = f32::from(db).clamp(-127.0, 0.0);
                            p.level = if db > p.level { 0.5 * p.level + 0.5 * db } else { 0.9 * p.level + 0.1 * db };
                            p.level_at = Some(now);
                        }
                        if Some(d.mid) == p.video_in {
                            let layer = p.layer_of(d.rid);
                            if let Some(m) = layer.and_then(|l| p.meters.get_mut(l)) {
                                m.add(now, d.data.len());
                            }
                            if let CodecExtra::Vp8(x) = d.codec_extra
                                && x.layer_index > 0
                            {
                                p.temporal = true;
                            }
                            if !d.contiguous {
                                work.push_back(Work::Keyframe(pid.clone(), layer));
                            }
                        }
                        work.push_back(Work::Forward(pid.clone(), Box::new(d)));
                    }
                    Event::KeyframeRequest(r) => {
                        // A receiver asks for a keyframe on one of its slots: ask the source.
                        if let Some(s) = p.slots.iter().find(|s| s.video == Some(r.mid))
                            && let Some(src) = s.source.clone()
                        {
                            work.push_back(Work::Keyframe(src, s.cur.or(s.want)));
                        }
                    }
                    _ => {}
                },
                Err(e) => {
                    tracing::debug!(%pid, "rtc poll error: {e}");
                    p.rtc.disconnect();
                    break;
                }
            }
        }
    }

    fn run(&mut self, now: Instant, mut work: VecDeque<Work>) {
        while let Some(w) = work.pop_front() {
            match w {
                Work::Forward(src, d) => self.forward(now, &src, &d, &mut work),
                Work::Keyframe(src, layer) => self.request_keyframe(now, &src, layer, false),
            }
        }
    }

    /// Sends one frame of `src` to every admitted receiver that has `src` on a slot.
    fn forward(&mut self, now: Instant, src: &Pid, d: &MediaData, work: &mut VecDeque<Work>) {
        // Audio has no resend payload type, so `str0m` would not ask for lost microphone packets.
        if let Some(sp) = self.peers.get_mut(src)
            && Some(d.mid) == sp.audio_in
            && let Some(rx) = sp.rtc.direct_api().stream_rx_by_mid(d.mid, None)
        {
            rx.suppress_nack(false);
        }
        let Some(sp) = self.peers.get(src) else { return };
        let is_audio = Some(d.mid) == sp.audio_in;
        let is_video = Some(d.mid) == sp.video_in;
        if !is_audio && !is_video {
            return;
        }
        let room = sp.room.clone();
        if !self.is_admitted(&room, src) {
            return;
        }
        if is_audio {
            // Per-frame evidence for audio under loss (enable with `wtg_sfu::audio=trace`).
            tracing::trace!(target: "wtg_sfu::audio", %src, ts = d.time.numer(), seq = **d.seq_range.start(),
                seq_end = **d.seq_range.end(), held_us = now.saturating_duration_since(d.network_time).as_micros() as u64,
                len = d.data.len(), "audio frame");
        }
        let layer = if is_video { sp.layer_of(d.rid) } else { Some(0) };
        let Some(layer) = layer else { return };
        let tl = match &d.codec_extra {
            CodecExtra::Vp8(x) => x.layer_index,
            _ => 0,
        };
        let receivers: Vec<Pid> = self
            .peers
            .iter()
            .filter(|(k, p)| *k != src && p.room == room && p.connected)
            .filter(|(_, p)| p.slots.iter().any(|s| s.source.as_ref() == Some(src)))
            .map(|(k, _)| k.clone())
            .collect();
        let keyframe = is_video && d.is_keyframe();
        for r in receivers {
            if !self.is_admitted(&room, &r) {
                continue;
            }
            let Some(p) = self.peers.get_mut(&r) else { continue };
            let Some(slot) = p.slots.iter_mut().find(|s| s.source.as_ref() == Some(src)) else { continue };
            let (mid, time) = if is_audio {
                let Some(mid) = slot.audio else { continue };
                (mid, slot.audio_ts.map(src, 0, d.time, now))
            } else {
                let Some(mid) = slot.video else { continue };
                let Some(want) = slot.want else {
                    slot.cur = None;
                    continue;
                };
                // Switch to the wanted layer at its keyframe; until then the current one keeps flowing.
                if layer == want && slot.cur != Some(want) && keyframe {
                    slot.cur = Some(want);
                }
                if slot.cur != Some(layer) {
                    if layer == want && !keyframe {
                        work.push_back(Work::Keyframe(src.clone(), Some(want)));
                    }
                    continue;
                }
                // Temporal layers above the allocation are dropped: no keyframe needed (spec 9.4). While a
                // lower layer waits for its keyframe, the current one is cut to its base frame rate at once.
                let limit = if slot.cur > slot.want { 0 } else { slot.max_tl };
                if tl > limit {
                    continue;
                }
                (mid, slot.video_ts.map(src, layer, d.time, now))
            };
            let Some(writer) = p.rtc.writer(mid) else { continue };
            let Some(pt) = writer.match_params(d.params) else { continue };
            let mut writer = writer;
            if is_audio && let Some(level) = d.ext_vals.audio_level {
                writer = writer.audio_level(level, d.ext_vals.voice_activity.unwrap_or(false));
            }
            if is_video {
                // Render as soon as decodable (spec 11.2).
                let zero = MediaTime::new(0, Frequency::HUNDREDTHS);
                writer = writer.playout_delay(zero, zero);
            }
            match writer.write(pt, d.network_time, time, d.data.clone()) {
                Ok(()) => self.counters.frames_out += 1,
                Err(e) => tracing::debug!(%r, "write failed: {e}"),
            }
            self.drain(now, &r, work);
        }
    }

    /// Asks a publisher for a keyframe of one spatial layer (or all), at most once per layer per 500 ms
    /// unless `force` (spec 9.4).
    fn request_keyframe(&mut self, now: Instant, src: &Pid, layer: Option<usize>, force: bool) {
        let Some(p) = self.peers.get_mut(src) else { return };
        let Some(mid) = p.video_in else { return };
        if !p.connected {
            return;
        }
        let layers: Vec<usize> = match layer {
            Some(l) => vec![l],
            None => (0..p.layer_count()).collect(),
        };
        for l in layers {
            if !force && p.keyframe_req.get(&l).is_some_and(|t| now.saturating_duration_since(*t) < KEYFRAME_COALESCE) {
                continue;
            }
            let rid = p.rid(l);
            let Some(mut w) = p.rtc.writer(mid) else { return };
            if w.request_keyframe(rid, KeyframeRequestKind::Pli).is_ok() {
                p.keyframe_req.insert(l, now);
                self.counters.keyframe_requests += 1;
            }
        }
        // A keyframe request produces only RTCP output.
        let mut work = VecDeque::new();
        self.drain(now, src, &mut work);
        self.run(now, work);
    }

    fn is_admitted(&self, room: &RoomId, pid: &Pid) -> bool {
        self.admitted.get(room).is_some_and(|s| s.contains(pid))
    }

    fn room_of_admitted(&self, pid: &Pid) -> Option<RoomId> {
        self.admitted.iter().find(|(_, s)| s.contains(pid)).map(|(r, _)| r.clone())
    }

    fn rebind_room(&mut self, now: Instant, room: &RoomId) {
        let pids: Vec<Pid> = self.peers.iter().filter(|(_, p)| &p.room == room).map(|(k, _)| k.clone()).collect();
        for pid in pids {
            self.rebind(now, &pid);
        }
    }

    /// Binds the other admitted participants of the room to this receiver's slots. Existing bindings
    /// stay; new sources take the lowest free slot (spec 9.2).
    fn rebind(&mut self, now: Instant, pid: &Pid) {
        let Some(p) = self.peers.get(pid) else { return };
        let room = p.room.clone();
        let sources: Vec<Pid> = if self.is_admitted(&room, pid) {
            self.admitted.get(&room).map(|s| s.iter().filter(|x| *x != pid).cloned().collect()).unwrap_or_default()
        } else {
            vec![]
        };
        let Some(p) = self.peers.get_mut(pid) else { return };
        let before: Vec<Option<Pid>> = p.slots.iter().map(|s| s.source.clone()).collect();
        for s in p.slots.iter_mut() {
            if s.source.as_ref().is_some_and(|x| !sources.contains(x)) {
                s.source = None;
                s.cur = None;
                s.want = None;
                s.step = None;
            }
        }
        let mut newly = vec![];
        for src in &sources {
            if p.slots.iter().any(|s| s.source.as_ref() == Some(src)) {
                continue;
            }
            if let Some(s) = p.slots.iter_mut().find(|s| s.source.is_none() && s.audio.is_some()) {
                s.source = Some(src.clone());
                s.cur = None;
                s.want = Some(0);
                s.max_tl = 2;
                s.step = None;
                newly.push(src.clone());
            }
        }
        if !newly.is_empty() && before.iter().all(Option::is_none) {
            // First source for this subscriber (it was alone or not admitted): the estimator has seen
            // no media so far and its value is stale; start from the initial rate (or the last one
            // tested, if higher).
            let est = p.usable_est.max(BWE_INITIAL_KBPS * 1000);
            p.rtc.bwe().reset(Bitrate::bps(est));
            p.estimate = Some(est);
            p.est_hist.clear();
            // The start is a burst (keyframes of every layer, a browser that is still busy setting up its
            // decoders): delay feedback in the first moments is no congestion evidence. Seen in e2e runs
            // without loss: the estimate fell from 1000 to 88-96 kbit/s 0.3-0.7 s after the first source,
            // below the lowest video step, and video paused for up to 3.5 s right after joining. The
            // estimate is held as after a pause, and checked once when the hold ends (`start_check`).
            p.usable_est = est;
            p.resume_grace = Some(now + RESUME_GRACE);
            p.start_check = Some(now + RESUME_GRACE);
        }
        let after: Vec<Option<Pid>> = p.slots.iter().map(|s| s.source.clone()).collect();
        if before != after {
            let map = p
                .slots
                .iter()
                .enumerate()
                .filter_map(|(i, s)| s.source.clone().map(|pid| SlotBinding { slot: i as u32, pid }))
                .collect();
            self.out.event(MediaEvent::Slots { pid: pid.clone(), map });
        }
        // The allocation picks the layers; it also asks the new sources for keyframes of them.
        if !newly.is_empty() {
            self.allocate(now, pid);
        }
        for src in newly {
            self.publish(now, &src);
        }
    }

    /// Chooses, for every video slot of subscriber `pid`, the layer and temporal depth that fit its
    /// downlink estimate (spec 9.5), sets the probing target and reports `weak`.
    fn allocate(&mut self, now: Instant, pid: &Pid) {
        let Some(p) = self.peers.get_mut(pid) else { return };
        if !p.connected {
            return;
        }
        if now.saturating_duration_since(p.last_rx) > OUTAGE_AFTER {
            // Outage: keep the allocation as it is, remember the estimate from before.
            if p.outage_est.is_none() {
                p.outage_est = p.est_hist.iter().max().copied().or(p.estimate);
            }
            return;
        }
        // End of the start-up hold (see `rebind`): if the estimate collapsed meanwhile without any loss
        // report, the collapse came from the start burst; the estimator restarts once from the held value
        // with another hold. On a link that really is slower, loss or the delay after this hold takes it
        // down again.
        if let Some(t) = p.start_check
            && now >= t
        {
            p.start_check = None;
            let raw = p.estimate.unwrap_or(0);
            let clean = p.lossy_at.is_none_or(|l| now.saturating_duration_since(l) >= RESUME_GRACE);
            if clean && raw < p.usable_est / 2 {
                tracing::info!(%pid, raw, held = p.usable_est, "start-up: estimator restarted");
                p.rtc.bwe().reset(Bitrate::bps(p.usable_est));
                p.estimate = Some(p.usable_est);
                p.resume_grace = Some(now + RESUME_GRACE);
            }
        }
        if let Some(e) = p.estimate {
            p.est_hist.push_back(e);
            if p.est_hist.len() > 4 {
                p.est_hist.pop_front();
            }
        }
        let Some(p) = self.peers.get(pid) else { return };
        let levels: BTreeMap<&Pid, u8> = self
            .rooms
            .get(&p.room)
            .map(|r| r.last_speakers.iter().map(|s| (&s.pid, s.level)).collect())
            .unwrap_or_default();
        let mut wants = vec![];
        let mut idx = vec![];
        let mut audio = 0usize;
        for (i, s) in p.slots.iter().enumerate() {
            let Some(src) = &s.source else { continue };
            let Some(sp) = self.peers.get(src) else { continue };
            if s.audio.is_some() && sp.audio_in.is_some() {
                audio += 1;
            }
            if s.video.is_none() || sp.video_in.is_none() {
                continue;
            }
            let h = p.tiles.get(src).copied();
            wants.push(alloc::Want {
                visible: h != Some(0),
                top: sp.layer_for_height(h).min(sp.top_available(now)),
                rates: sp.rates(),
                temporal: sp.temporal,
                level: levels.get(src).copied().unwrap_or(0),
                prev: s.step,
            });
            idx.push(i);
        }
        // An estimate only says something about the link when we sent near it; while much less is sent
        // (alone in the room, video paused for other reasons) a falling estimate is no evidence of
        // congestion, so the last tested value stays.
        let raw = p.estimate.unwrap_or(BWE_INITIAL_KBPS * 1000);
        let tested = p.sent.rate.unwrap_or(0.0) >= raw as f64 * 0.5;
        let grace = p.resume_grace.is_some_and(|t| now < t);
        let est = if tested && !grace { raw } else { raw.max(p.usable_est) };
        let audio_cost = audio as f64 * AUDIO_COST;
        let a = alloc::allocate(est as f64 * BUDGET_SHARE - audio_cost, &wants);
        let Some(p) = self.peers.get_mut(pid) else { return };
        p.usable_est = est;
        let mut keyframes = vec![];
        for (k, &i) in idx.iter().enumerate() {
            let Some(s) = p.slots.get_mut(i) else { continue };
            let step = a.steps.get(k).copied().flatten();
            s.step = step;
            match step {
                Some((l, t)) => {
                    s.want = Some(l);
                    s.max_tl = t;
                    if s.cur != Some(l)
                        && let Some(src) = &s.source
                    {
                        keyframes.push((src.clone(), l));
                    }
                }
                None => {
                    s.want = None;
                    s.cur = None;
                }
            }
        }
        // Probe towards what everything wanted would need (spec 9.5), with a margin: an estimate lands
        // somewhat below the probe rate.
        let desired = (a.desired as f64 * alloc::UPGRADE_HEADROOM + audio_cost) / BUDGET_SHARE * 1.25;
        // While the estimate holds video back (paused or below the wanted layer), the estimator learns
        // nothing new from the little that is sent: re-arm an allocation probe now and then. Only an
        // increase of the desired rate triggers one, so it is lowered for one round and raised again at
        // the next allocation.
        let held_back = a.starved || a.used < a.desired;
        let mut target = desired as u64;
        // Recovery (scenario 10): after a period of heavy loss, `str0m`'s loss-based estimator keeps the
        // estimate low for 10-20 s although its probes already measure the free capacity (seen: probe
        // results of 0.6-1.6 Mbit/s while the estimate stayed at 150-220 kbit/s). When video is held back
        // and the delay-based estimate has risen for RECOVER_RISES allocations in a row (spare capacity,
        // no queue building up) without a loss report, the estimator is restarted from the current
        // estimate; it then runs its initial probes (3x and 6x) without the stale loss history. At most
        // once per RECOVER_SPACING.
        if raw > p.prev_raw {
            p.rises += 1;
        } else if raw < p.prev_raw {
            p.rises = 0;
        }
        p.prev_raw = raw;
        let clean = p.lossy_at.is_none_or(|t| now.saturating_duration_since(t) >= Duration::from_secs(1));
        let spaced = p.recover_at.is_none_or(|t| now.saturating_duration_since(t) >= RECOVER_SPACING);
        // Only after a loss episode: at the start of a call the estimate rises without one, and its own
        // initial probes are already running.
        let after_loss = p.lossy_at.is_some_and(|t| now.saturating_duration_since(t) < RECOVER_AFTER_LOSS);
        if held_back && clean && after_loss && spaced && p.rises >= RECOVER_RISES && p.connected {
            p.recover_at = Some(now);
            p.rises = 0;
            p.probe_at = Some(now);
            // From at least what audio and the lowest video step need: video resumes at once, and what
            // it sends lets the estimate (bounded by 1.5x of what is acknowledged) climb. Were the link
            // still capped, the loss would take the estimate down again within a second.
            let lowest = wants
                .iter()
                .filter(|w| w.visible)
                .filter_map(|w| w.rates.first().map(|r| *r as f64 * if w.temporal { alloc::TL_SHARE[0] } else { 1.0 }))
                .fold(0.0, f64::max);
            let floor = (audio_cost + lowest * alloc::UPGRADE_HEADROOM) / BUDGET_SHARE;
            let init = est.max(floor as u64);
            tracing::info!(%pid, est, init, "recovery: estimator restarted");
            p.recover_last = Some((now, init));
            p.rtc.bwe().reset(Bitrate::bps(init));
            // Feedback on packets lost before the release still arrives for a moment and would take the
            // fresh estimate down at once (seen: 220 -> 175 kbit/s within 0.5 s): hold it briefly.
            p.usable_est = init;
            p.resume_grace = Some(now + RECOVER_HOLD);
        } else if held_back
            && p.connected
            && p.recover_at.is_some_and(|t| now.saturating_duration_since(t) < RECOVER_CHAIN)
            && let Some((at, init)) = p.recover_last
            && now.saturating_duration_since(at) >= RECOVER_CHAIN_STEP
            && est as f64 >= init as f64 * RECOVER_CHAIN_GAIN
        {
            // The restarted estimator accepts its probe results only up to about 1.5x of what is sent
            // (seen: probes measured 1.9 Mbit/s, the estimate became 346 kbit/s at 195 kbit/s sent), and
            // little is sent while video is held back. The estimate grown since the last restart shows the
            // link carries it, so restart once more from there; no loss-report check here, as the reports
            // arrive late (the growth itself is the evidence).
            tracing::info!(%pid, est, "recovery: estimator restarted again");
            p.recover_last = Some((now, est));
            p.rtc.bwe().reset(Bitrate::bps(est));
        }
        if held_back && p.probe_at.is_none_or(|t| now.saturating_duration_since(t) >= PROBE_EVERY) {
            p.probe_at = Some(now);
            target = target.min(est);
        }
        // While video is held back and the link reports no loss, pad up to the estimate: `str0m` raises its
        // estimate to at most 1.5x of what is acknowledged, so with little sent (paused or low layer) it
        // cannot climb to the rate of the next layer. Padding never exceeds the estimate (`str0m` pacer).
        let mut minimum = if held_back && clean { est } else { 0 };
        if p.hd_pad && !held_back && clean {
            // HD try (see HD_TRY): padding up to HD_ENTER, bounded by the estimate as above.
            minimum = HD_ENTER;
            target = target.max(HD_ENTER * 3 / 2);
        }
        p.rtc.bwe().set_bitrate(Bitrate::bps(minimum), Bitrate::bps(target));
        tracing::trace!(target: "wtg_sfu::alloc", %pid, raw, est, sent = p.sent.rate.unwrap_or(0.0) as u64, target,
            starved = a.starved, used = a.used, desired = a.desired, steps = ?a.steps, "allocation");
        let weak = if a.starved {
            p.ok_since = None;
            true
        } else {
            let since = *p.ok_since.get_or_insert(now);
            p.weak && now.saturating_duration_since(since) < Duration::from_secs(2)
        };
        if weak != p.weak {
            p.weak = weak;
            tracing::info!(%pid, weak, est, "downlink allocation");
            let state = if weak { ConnState::Weak } else { ConnState::Ok };
            self.out.event(MediaEvent::Health { pid: pid.clone(), state });
        }
        let mut work = VecDeque::new();
        self.drain(now, pid, &mut work);
        self.run(now, work);
        for (src, l) in keyframes {
            self.request_keyframe(now, &src, Some(l), false);
        }
    }

    /// Tells a simulcast publisher which layers anyone needs (spec 9.4); unused layers pause. The lowest
    /// layer always stays on: a new viewer gets a picture at once, and when the publisher's uplink cannot
    /// carry the layer that is watched, the browser still has a layer to fall back to (deviation 16).
    fn publish(&mut self, now: Instant, pid: &Pid) {
        let Some(p) = self.peers.get(pid) else { return };
        if p.rids.is_empty() || !p.connected || !self.is_admitted(&p.room, pid) {
            return;
        }
        let mut need = vec![false; p.rids.len()];
        for (k, r) in &self.peers {
            if k == pid || r.room != p.room {
                continue;
            }
            for s in r.slots.iter().filter(|s| s.source.as_ref() == Some(pid)) {
                for l in [s.want, s.cur].into_iter().flatten() {
                    if let Some(x) = need.get_mut(l) {
                        *x = true;
                    }
                }
            }
        }
        if let Some(x) = need.first_mut() {
            *x = true;
        }
        let hd = p.hd;
        if p.published.as_ref() == Some(&need) && p.published_hd == hd {
            return;
        }
        let layers = p
            .rids
            .iter()
            .zip(&need)
            .map(|(r, a)| LayerCtl { rid: r.to_string(), active: *a, max_bitrate: nominal_rate(Some(r), hd) as u32 })
            .collect();
        tracing::info!(%pid, ?need, hd, "publish");
        if let Some(p) = self.peers.get_mut(pid) {
            for (l, on) in need.iter().enumerate() {
                if let Some(at) = p.on_at.get_mut(l) {
                    *at = match (*on, *at) {
                        (true, Some(t)) => Some(t),
                        (true, None) => Some(now),
                        (false, _) => None,
                    };
                }
            }
            p.published = Some(need);
            p.published_hd = hd;
        }
        self.out.event(MediaEvent::Publish { pid: pid.clone(), layers, hd });
    }

    /// HD mode for calls of two (see HD_ENTER): switches it on and off per room and marks the
    /// subscribers to pad during a try. `publish` then tells the publishers.
    fn update_hd(&mut self, now: Instant) {
        let rooms: Vec<(RoomId, Vec<Pid>)> =
            self.admitted.iter().map(|(r, s)| (r.clone(), s.iter().cloned().collect())).collect();
        for (room, members) in rooms {
            // Both connected, both sending simulcast video, and nobody else admitted.
            let pair = self.cfg.hd
                && members.len() == 2
                && members.iter().all(|m| {
                    self.peers.get(m).is_some_and(|p| p.connected && p.video_in.is_some() && p.rids.len() >= 3)
                });
            let clean =
                |p: &Peer| p.lossy_at.is_none_or(|t| now.saturating_duration_since(t) >= Duration::from_secs(5));
            // Every forwarded video slot gets the top layer the source offers, into a tile 720p does not
            // cover.
            let full = |p: &Peer| {
                p.slots.iter().filter(|s| s.source.is_some() && s.video.is_some()).all(|s| {
                    s.source.as_ref().and_then(|src| self.peers.get(src).map(|sp| (src, sp))).is_some_and(
                        |(src, sp)| {
                            s.cur == Some(sp.layer_count() - 1)
                                && s.want == s.cur
                                && !p.weak
                                && p.tiles.get(src).is_some_and(|h| *h > HD_TILE)
                        },
                    )
                })
            };
            let peers: Vec<&Peer> = members.iter().filter_map(|m| self.peers.get(m)).collect();
            // Per member: top layer's frame rate (about 1 s and about 5 s), last browser report.
            let rates: Vec<HdRates> = members
                .iter()
                .filter_map(|m| self.peers.get(m).map(|p| (m, p)))
                .map(|(m, p)| {
                    let top = p.meters.get(p.layer_count() - 1);
                    (m.clone(), top.and_then(|t| t.fps), top.and_then(|t| t.fps_slow), p.rx_report)
                })
                .collect();
            let min_est = peers.iter().map(|p| p.usable_est).min().unwrap_or(0);
            let all_clean = peers.iter().all(|p| clean(p));
            let all_full = peers.iter().all(|p| full(p));
            let st = self.rooms.entry(room.clone()).or_default();
            let was = st.hd;
            let mut started = false;
            st.hd_good = if pair && all_clean && all_full { st.hd_good.or(Some(now)) } else { None };
            let stable = st.hd_good.is_some_and(|t| now.saturating_duration_since(t) >= HD_STABLE);
            if !pair {
                st.hd = false;
                st.hd_try = None;
            } else if st.hd {
                st.hd_short = if all_full { 0 } else { st.hd_short + 1 };
                let since = st.hd_since.unwrap_or(now);
                let judged = now.saturating_duration_since(since) >= HD_GUARD_GRACE;
                let mut slow_send = false;
                let mut slow_rx = None;
                for (pid, base_tx, base_rx) in &st.hd_base {
                    let Some((_, fps, _, rep)) = rates.iter().find(|r| &r.0 == pid) else { continue };
                    if judged && *base_tx > 0.0 && fps.is_none_or(|f| f < base_tx * HD_SLOW) {
                        slow_send = true;
                    }
                    if let (Some((at, f, cpu)), Some((bf, bcpu))) = (rep, base_rx)
                        && *at >= since + HD_GUARD_GRACE + RX_REPORT
                        && ((f64::from(*f) < f64::from(*bf) * HD_SLOW) || (*cpu && !bcpu))
                    {
                        slow_rx = Some((pid.clone(), *f, *bf, *cpu));
                    }
                }
                st.hd_slow = if slow_send { st.hd_slow + 1 } else { 0 };
                if st.hd_slow >= HD_SLOW_TICKS || slow_rx.is_some() {
                    let now_fps: Vec<String> = rates
                        .iter()
                        .map(|(p, f, _, r)| {
                            format!("{p}: {:.1} fps sent, {:?} decoded", f.unwrap_or(0.0), r.map(|x| x.1))
                        })
                        .collect();
                    tracing::info!(room = %room, base = ?st.hd_base, now = ?now_fps, slow_rx = ?slow_rx,
                        "hd mode: slower than at 720p, off for this call");
                    st.hd = false;
                    st.hd_blocked = true;
                    st.hd_slow = 0;
                    st.hd_short = 0;
                } else if min_est < HD_LEAVE || !all_clean || st.hd_short >= HD_SHORT {
                    st.hd = false;
                    st.hd_short = 0;
                    st.hd_slow = 0;
                    st.hd_next = Some(now + HD_RETRY);
                }
            } else if st.hd_blocked {
                st.hd_try = None;
            } else if min_est >= HD_ENTER && all_clean {
                st.hd = true;
                st.hd_try = None;
                st.hd_since = Some(now);
                st.hd_slow = 0;
                // The 720p frame rates to compare with: the top layer's over the last ~5 s, and the last
                // browser report.
                st.hd_base = rates
                    .iter()
                    .map(|(p, _, slow, r)| (p.clone(), slow.unwrap_or(0.0), r.map(|x| (x.1, x.2))))
                    .collect();
            } else if let Some(t) = st.hd_try {
                if now.saturating_duration_since(t) > HD_TRY || !all_clean {
                    tracing::info!(room = %room, min_est, all_clean, "hd try failed");
                    st.hd_try = None;
                    st.hd_next = Some(now + HD_RETRY);
                }
            } else if stable && st.hd_next.is_none_or(|t| now >= t) {
                tracing::info!(room = %room, min_est, "hd try");
                st.hd_try = Some(now);
                started = true;
            }
            let (hd, pad) = (st.hd, st.hd_try.is_some());
            if hd != was {
                tracing::info!(room = %room, hd, min_est, all_clean, all_full, base = ?st.hd_base, "hd mode");
            }
            for m in &members {
                if let Some(p) = self.peers.get_mut(m) {
                    p.hd = hd && pair;
                    p.hd_pad = pad;
                    if started {
                        // Seen: an estimate that stays flat for many seconds while padding doubles what is
                        // sent. A restart from the current value runs the estimator's initial probes.
                        p.rtc.bwe().reset(Bitrate::bps(p.usable_est));
                    }
                }
            }
        }
    }

    /// Server-side numbers for the presenter overlay: which layer of `pid` each other participant gets,
    /// and `pid`'s own downlink estimate.
    fn quality(&mut self, now: Instant, pid: &Pid) {
        let Some(p) = self.peers.get(pid) else { return };
        if !p.connected
            || !self.is_admitted(&p.room, pid)
            || p.quality_at.is_some_and(|t| now.saturating_duration_since(t) < QUALITY_EVERY)
        {
            return;
        }
        let mut layer_to = vec![];
        for (k, r) in &self.peers {
            if k == pid || r.room != p.room {
                continue;
            }
            if let Some(s) = r.slots.iter().find(|s| s.source.as_ref() == Some(pid)) {
                let text = match (s.want, s.cur) {
                    (None, _) => "paused".to_string(),
                    (Some(_), None) => "wait".to_string(),
                    (Some(_), Some(c)) if p.temporal && s.max_tl < 2 => format!("{}/T{}", p.layer_name(c), s.max_tl),
                    (Some(_), Some(c)) => p.layer_name(c),
                };
                layer_to.push((k.clone(), text));
            }
        }
        let est_kbps = p.estimate.map(|e| (e / 1000) as u32);
        if let Some(p) = self.peers.get_mut(pid) {
            p.quality_at = Some(now);
        }
        self.out.event(MediaEvent::Quality { pid: pid.clone(), layer_to, est_kbps });
    }

    fn speakers(&mut self, now: Instant) {
        let rooms: Vec<RoomId> = self.admitted.keys().cloned().collect();
        for room in rooms {
            let st = self.rooms.entry(room.clone()).or_default();
            if st.last_sent.is_some_and(|t| now.saturating_duration_since(t) < SPEAKERS_EVERY) {
                continue;
            }
            let Some(members) = self.admitted.get(&room) else { continue };
            let mut list: Vec<Speaker> = members
                .iter()
                .filter_map(|pid| self.peers.get(pid).map(|p| (pid, p)))
                .filter_map(|(pid, p)| {
                    // Stale levels (no audio for 500 ms, e.g. DTX silence) count as silent.
                    let fresh =
                        p.level_at.is_some_and(|t| now.saturating_duration_since(t) < Duration::from_millis(500));
                    let level = if fresh { ((p.level + 60.0) / 60.0 * 100.0).clamp(0.0, 100.0) } else { 0.0 };
                    // Quantised so tiny changes do not cause traffic.
                    let level = ((level / 10.0).round() * 10.0) as u8;
                    (level >= 30).then(|| Speaker { pid: pid.clone(), level })
                })
                .collect();
            list.sort_by(|a, b| b.level.cmp(&a.level).then(a.pid.cmp(&b.pid)));
            let st = self.rooms.entry(room.clone()).or_default();
            if list != st.last_speakers {
                st.last_speakers = list.clone();
                st.last_sent = Some(now);
                self.out.event(MediaEvent::Speakers { room, list });
            }
        }
    }

    fn drop_transport(&mut self, pid: &Pid) {
        if let Some(mut p) = self.peers.remove(pid) {
            p.rtc.disconnect();
            self.counters.transports_dropped += 1;
        }
        self.by_addr.retain(|_, v| v != pid);
    }

    fn drop_peer(&mut self, now: Instant, pid: &Pid) {
        let room = self.peers.get(pid).map(|p| p.room.clone()).or_else(|| self.room_of_admitted(pid));
        self.drop_transport(pid);
        if let Some(room) = room {
            if let Some(set) = self.admitted.get_mut(&room) {
                set.remove(pid);
                if set.is_empty() {
                    self.admitted.remove(&room);
                    self.rooms.remove(&room);
                }
            }
            self.rebind_room(now, &room);
        }
    }

    /// For tests and the overlay: which source each slot of `pid` shows.
    pub fn slots_of(&self, pid: &Pid) -> Vec<Option<Pid>> {
        self.peers.get(pid).map(|p| p.slots.iter().map(|s| s.source.clone()).collect()).unwrap_or_default()
    }

    /// For tests: per slot of subscriber `pid`, the layer forwarded now, the layer wanted and the
    /// highest temporal layer.
    pub fn layers_of(&self, pid: &Pid) -> Vec<(Option<usize>, Option<usize>, u8)> {
        self.peers.get(pid).map(|p| p.slots.iter().map(|s| (s.cur, s.want, s.max_tl)).collect()).unwrap_or_default()
    }

    /// For tests and metrics: the downlink estimate of `pid`, bit/s.
    pub fn estimate_of(&self, pid: &Pid) -> Option<u64> {
        self.peers.get(pid).and_then(|p| p.estimate)
    }

    pub fn is_connected(&self, pid: &Pid) -> bool {
        self.peers.get(pid).is_some_and(|p| p.connected)
    }
}
