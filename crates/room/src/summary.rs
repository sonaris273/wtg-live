//! Call summaries (spec 15): technical metrics only, no names, no addresses.

use serde::Serialize;
use wtg_proto::{Pid, Role, StatsSample};

#[derive(Debug, Clone, Default)]
pub(crate) struct Acc {
    n: u32,
    rtt_sum: f64,
    rtt_max: f32,
    loss_sum: f64,
    loss_max: f32,
    kbps_up_sum: f64,
    kbps_down_sum: f64,
    jitter_sum: f64,
    freezes: u32,
    concealed_sum: f64,
    concealed_n: u32,
    pub(crate) last: StatsSample,
    join_ms: Option<u32>,
}

impl Acc {
    pub(crate) fn add(&mut self, s: &StatsSample) {
        self.n += 1;
        if let Some(r) = s.rtt {
            self.rtt_sum += f64::from(r);
            self.rtt_max = self.rtt_max.max(r);
        }
        let loss = s.loss_down.unwrap_or(0.0).max(s.loss_up.unwrap_or(0.0));
        self.loss_sum += f64::from(loss);
        self.loss_max = self.loss_max.max(loss);
        self.kbps_up_sum += f64::from(s.kbps_up.unwrap_or(0.0));
        self.kbps_down_sum += f64::from(s.kbps_down.unwrap_or(0.0));
        self.jitter_sum += f64::from(s.jitter.unwrap_or(0.0));
        self.freezes += s.freezes.unwrap_or(0);
        if let Some(c) = s.concealed {
            self.concealed_sum += f64::from(c);
            self.concealed_n += 1;
        }
        if self.join_ms.is_none() {
            self.join_ms = s.join_ms;
        }
        // Keep descriptive fields from earlier samples when a later one omits them.
        let mut last = s.clone();
        if last.cand.is_none() {
            last.cand = self.last.cand.clone();
        }
        if last.browser.is_none() {
            last.browser = self.last.browser.clone();
        }
        self.last = last;
    }

    pub(crate) fn summary(
        &self,
        pid: &Pid,
        role: Role,
        in_call_ms: Option<u64>,
        reconnects: u32,
    ) -> ParticipantSummary {
        let n = f64::from(self.n.max(1));
        let rtt_avg = (self.rtt_sum / n) as f32;
        let loss_avg = (self.loss_sum / n) as f32;
        let jitter = (self.jitter_sum / n) as f32;
        ParticipantSummary {
            pid: pid.as_str()[..4].to_string(),
            role: if role == Role::Host { "host" } else { "guest" },
            browser: self.last.browser.clone(),
            candidate: self.last.cand.clone(),
            relay: self.last.relay.clone(),
            join_ms: self.join_ms,
            in_call_secs: in_call_ms.map(|m| m / 1000),
            samples: self.n,
            rtt_avg_ms: rtt_avg,
            rtt_max_ms: self.rtt_max,
            loss_avg,
            loss_max: self.loss_max,
            kbps_up_avg: (self.kbps_up_sum / n) as f32,
            kbps_down_avg: (self.kbps_down_sum / n) as f32,
            freezes: self.freezes,
            concealment: if self.concealed_n > 0 {
                (self.concealed_sum / f64::from(self.concealed_n)) as f32
            } else {
                0.0
            },
            reconnects,
            mos: if self.n > 0 { mos(rtt_avg, jitter, loss_avg) } else { 0.0 },
        }
    }
}

/// Estimated audio quality (MOS, 1..4.5) from a simplified E-model (ITU-T G.107 style):
/// one-way delay ≈ rtt/2 + jitter buffer; Opus loss robustness factor.
pub fn mos(rtt_ms: f32, jitter_ms: f32, loss: f32) -> f32 {
    let d = rtt_ms / 2.0 + 2.0 * jitter_ms + 20.0;
    let id = 0.024 * d + if d > 177.3 { 0.11 * (d - 177.3) } else { 0.0 };
    let ppl = (loss * 100.0).clamp(0.0, 100.0);
    let ie = 95.0 * ppl / (ppl + 10.0); // Bpl ≈ 10 for Opus with FEC (approximation)
    let r = (93.2 - id - ie).clamp(0.0, 100.0);
    let m = 1.0 + 0.035 * r + 7.0e-6 * r * (r - 60.0) * (100.0 - r);
    (m.clamp(1.0, 4.5) * 100.0).round() / 100.0
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParticipantSummary {
    /// First 4 characters of the pid only.
    pub pid: String,
    pub role: &'static str,
    pub browser: Option<String>,
    pub candidate: Option<String>,
    pub relay: Option<String>,
    pub join_ms: Option<u32>,
    pub in_call_secs: Option<u64>,
    pub samples: u32,
    pub rtt_avg_ms: f32,
    pub rtt_max_ms: f32,
    pub loss_avg: f32,
    pub loss_max: f32,
    pub kbps_up_avg: f32,
    pub kbps_down_avg: f32,
    pub freezes: u32,
    pub concealment: f32,
    pub reconnects: u32,
    pub mos: f32,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CallSummary {
    /// First 4 characters of the room id only.
    pub room: String,
    pub duration_secs: u64,
    pub ended_at: u64,
    pub reason: String,
    pub participants: Vec<ParticipantSummary>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mos_is_monotonic_in_loss_and_delay() {
        let good = mos(30.0, 5.0, 0.0);
        assert!(good > 4.2, "{good}");
        assert!(mos(30.0, 5.0, 0.05) < good);
        assert!(mos(400.0, 5.0, 0.0) < good);
        assert!(mos(30.0, 5.0, 0.3) < 3.0);
    }
}
