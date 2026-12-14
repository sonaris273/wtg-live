//! Quality controller (spec 11.3, 11.4).
//!
//! Input: one `getStats` sample per second. Output: a grade per direction, uplink sender
//! parameters (the audio-first ladder for the uplink), the audio jitter-buffer target and the
//! 5-second `stats` report. Hysteresis: degrade after 2 bad seconds, recover after 10 good ones.

use crate::{LocalStats, SendParams};
use serde::{Deserialize, Serialize};
use wtg_proto::StatsSample;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub enum Grade {
    #[default]
    Good,
    Ok,
    Weak,
}

impl Grade {
    pub fn as_str(self) -> &'static str {
        match self {
            Grade::Good => "good",
            Grade::Ok => "ok",
            Grade::Weak => "weak",
        }
    }
    fn better(self) -> Grade {
        match self {
            Grade::Weak => Grade::Ok,
            _ => Grade::Good,
        }
    }
}

pub const DEGRADE_SECS: u32 = 2;
pub const RECOVER_SECS: u32 = 10;

/// A grade with hysteresis.
#[derive(Debug, Clone, Default)]
pub struct Hyst {
    pub grade: Grade,
    worse: u32,
    better: u32,
}

impl Hyst {
    /// Feeds one second's raw grade; returns true if the grade changed.
    pub fn feed(&mut self, raw: Grade) -> bool {
        if raw > self.grade {
            self.better = 0;
            self.worse += 1;
            if self.worse >= DEGRADE_SECS {
                self.grade = raw;
                self.worse = 0;
                return true;
            }
        } else if raw < self.grade {
            self.worse = 0;
            self.better += 1;
            if self.better >= RECOVER_SECS {
                self.grade = self.grade.better();
                self.better = 0;
                return true;
            }
        } else {
            self.worse = 0;
            self.better = 0;
        }
        false
    }
}

/// Uplink ladder (spec 11.3 step 5 and 6): video bitrate, then frame rate, then the camera upload,
/// then the audio bitrate. Index 0 is full quality.
#[derive(Debug, Clone, Copy)]
pub struct Step {
    pub video: bool,
    pub max_bitrate: u32,
    pub max_fps: u32,
    pub audio_bitrate: u32,
}

pub const LADDER: [Step; 6] = [
    Step { video: true, max_bitrate: 2_350_000, max_fps: 30, audio_bitrate: 32_000 },
    Step { video: true, max_bitrate: 800_000, max_fps: 30, audio_bitrate: 32_000 },
    Step { video: true, max_bitrate: 300_000, max_fps: 30, audio_bitrate: 32_000 },
    Step { video: true, max_bitrate: 150_000, max_fps: 15, audio_bitrate: 32_000 },
    Step { video: false, max_bitrate: 0, max_fps: 15, audio_bitrate: 32_000 },
    Step { video: false, max_bitrate: 0, max_fps: 15, audio_bitrate: 16_000 },
];
/// First ladder step without video.
pub const STEP_NO_VIDEO: usize = 4;

/// Capture heights for CPU limitation (spec 11.4: lower resolution and frame rate, not bitrate).
pub const CPU_HEIGHTS: [u32; 3] = [720, 540, 360];
pub const CPU_FPS: [u32; 3] = [30, 24, 15];

pub const JB_STEP_MS: u32 = 20;
pub const JB_MAX_MS: u32 = 200;

/// Classifies the downlink of one second.
pub fn raw_down(s: &StatsSample, l: &LocalStats) -> Grade {
    let loss = l.loss_down1s.or(s.loss_down).unwrap_or(0.0);
    let rtt = s.rtt.unwrap_or(0.0);
    let jitter = s.jitter.unwrap_or(0.0);
    let conc = l.concealed1s.or(s.concealed).unwrap_or(0.0);
    if loss > 0.08 || rtt > 500.0 || jitter > 60.0 || conc > 0.05 || s.freezes.unwrap_or(0) > 0 {
        Grade::Weak
    } else if loss > 0.02 || rtt > 250.0 || jitter > 30.0 || conc > 0.01 {
        Grade::Ok
    } else {
        Grade::Good
    }
}

/// Classifies the uplink of one second.
pub fn raw_up(s: &StatsSample, l: &LocalStats, cap_kbps: f32) -> Grade {
    let loss = l.loss_up1s.or(s.loss_up).unwrap_or(0.0);
    let rtt = s.rtt.unwrap_or(0.0);
    let bw_short = match s.avail_out {
        Some(a) => a < 0.8 * cap_kbps,
        None => false,
    };
    let bw = s.qlr.as_deref() == Some("bandwidth");
    if loss > 0.08 || rtt > 500.0 || (bw_short && bw) {
        Grade::Weak
    } else if loss > 0.02 || rtt > 250.0 || bw_short || bw {
        Grade::Ok
    } else {
        Grade::Good
    }
}

/// The ladder step that fits an available outgoing bitrate (kbit/s).
pub fn step_for_avail(avail_kbps: f32) -> usize {
    if avail_kbps < 100.0 {
        return STEP_NO_VIDEO;
    }
    let budget = avail_kbps * 1000.0 * 0.85;
    for (i, s) in LADDER.iter().enumerate() {
        if s.video && (s.max_bitrate + s.audio_bitrate) as f32 <= budget {
            return i;
        }
    }
    3
}

#[derive(Debug, Clone, Default)]
struct Report {
    n: u32,
    rtt: (f32, u32),
    loss_up: (f32, u32),
    loss_down: (f32, u32),
    jitter: (f32, u32),
    kbps_up: (f32, u32),
    kbps_down: (f32, u32),
    avail_out: (f32, u32),
    fps_down: (f32, u32),
    concealed: (f32, u32),
    jb_audio: (f32, u32),
    freezes: u32,
    last: StatsSample,
}

fn acc(slot: &mut (f32, u32), v: Option<f32>) {
    if let Some(v) = v.filter(|v| v.is_finite()) {
        slot.0 += v;
        slot.1 += 1;
    }
}

fn avg(slot: (f32, u32)) -> Option<f32> {
    if slot.1 == 0 { None } else { Some(((slot.0 / slot.1 as f32) * 1000.0).round() / 1000.0) }
}

/// What the controller wants changed after a sample.
#[derive(Debug, Default, PartialEq)]
pub struct Changes {
    pub grades: bool,
    pub params: Option<SendParams>,
    pub jitter_target: Option<u32>,
}

#[derive(Debug, Clone, Default)]
pub struct Controller {
    pub up: Hyst,
    pub down: Hyst,
    /// Current uplink ladder step.
    pub step: usize,
    step_bad: u32,
    step_good: u32,
    pub cpu: usize,
    cpu_bad: u32,
    cpu_good: u32,
    pub jb_target: u32,
    jb_bad: u32,
    jb_good: u32,
    report: Report,
    join_ms: Option<u32>,
    sent_params: Option<SendParams>,
}

impl Controller {
    pub fn params(&self) -> SendParams {
        let s = LADDER[self.step.min(LADDER.len() - 1)];
        let cpu = self.cpu.min(CPU_HEIGHTS.len() - 1);
        SendParams {
            video: s.video,
            max_bitrate: s.max_bitrate,
            max_fps: s.max_fps.min(CPU_FPS[cpu]),
            capture_height: CPU_HEIGHTS[cpu],
            audio_bitrate: s.audio_bitrate,
        }
    }

    /// Whether the camera upload is currently paused by the ladder.
    pub fn uplink_paused(&self) -> bool {
        !LADDER[self.step.min(LADDER.len() - 1)].video
    }

    pub fn set_join_ms(&mut self, ms: u32) {
        self.join_ms.get_or_insert(ms);
    }

    /// Feeds one per-second sample.
    pub fn sample(&mut self, s: &StatsSample, l: &LocalStats) -> Changes {
        let mut ch = Changes::default();
        let cur = LADDER[self.step.min(LADDER.len() - 1)];
        let cap_kbps = (cur.max_bitrate + cur.audio_bitrate) as f32 / 1000.0;
        let up_raw = raw_up(s, l, cap_kbps);
        let down_raw = raw_down(s, l);
        ch.grades = self.up.feed(up_raw) | self.down.feed(down_raw);

        // Uplink ladder: bandwidth pressure moves one step down per 2 bad seconds (or straight to
        // the step the estimate allows); 10 good seconds move one step up.
        let target = s.avail_out.map(step_for_avail);
        let pressure = up_raw == Grade::Weak || target.is_some_and(|t| t > self.step);
        let room = up_raw == Grade::Good && target.is_none_or(|t| t < self.step);
        if pressure {
            self.step_good = 0;
            self.step_bad += 1;
            if self.step_bad >= DEGRADE_SECS {
                self.step_bad = 0;
                let next = match target {
                    Some(t) if t > self.step => t,
                    _ => (self.step + 1).min(STEP_NO_VIDEO),
                };
                self.step = next.min(LADDER.len() - 1);
            }
        } else if room && self.step > 0 {
            self.step_bad = 0;
            self.step_good += 1;
            if self.step_good >= RECOVER_SECS {
                self.step_good = 0;
                self.step -= 1;
            }
        } else {
            self.step_bad = 0;
            self.step_good = 0;
        }
        // Audio bitrate down to 16 kbit/s only when even audio is struggling (spec 11.3 step 6).
        if self.step == STEP_NO_VIDEO && s.avail_out.is_some_and(|a| a < 40.0) {
            self.step = STEP_NO_VIDEO + 1;
        } else if self.step == STEP_NO_VIDEO + 1 && s.avail_out.is_some_and(|a| a >= 60.0) {
            self.step = STEP_NO_VIDEO;
        }

        // CPU limitation: lower capture resolution and frame rate, not bitrate.
        if s.qlr.as_deref() == Some("cpu") {
            self.cpu_good = 0;
            self.cpu_bad += 1;
            if self.cpu_bad >= DEGRADE_SECS && self.cpu + 1 < CPU_HEIGHTS.len() {
                self.cpu += 1;
                self.cpu_bad = 0;
            }
        } else {
            self.cpu_bad = 0;
            self.cpu_good += 1;
            if self.cpu_good >= RECOVER_SECS && self.cpu > 0 {
                self.cpu -= 1;
                self.cpu_good = 0;
            }
        }

        // Audio jitter buffer: raise in steps under sustained concealment, lower when clean.
        let conc = l.concealed1s.unwrap_or(0.0);
        if conc > 0.02 {
            self.jb_good = 0;
            self.jb_bad += 1;
            if self.jb_bad >= DEGRADE_SECS && self.jb_target < JB_MAX_MS {
                self.jb_target += JB_STEP_MS;
                self.jb_bad = 0;
                ch.jitter_target = Some(self.jb_target);
            }
        } else if conc < 0.005 {
            self.jb_bad = 0;
            self.jb_good += 1;
            if self.jb_good >= RECOVER_SECS && self.jb_target > 0 {
                self.jb_target -= JB_STEP_MS;
                self.jb_good = 0;
                ch.jitter_target = Some(self.jb_target);
            }
        }

        let p = self.params();
        if self.sent_params.as_ref() != Some(&p) {
            self.sent_params = Some(p.clone());
            ch.params = Some(p);
        }

        let r = &mut self.report;
        r.n += 1;
        acc(&mut r.rtt, s.rtt);
        acc(&mut r.loss_up, l.loss_up1s.or(s.loss_up));
        acc(&mut r.loss_down, l.loss_down1s.or(s.loss_down));
        acc(&mut r.jitter, s.jitter);
        acc(&mut r.kbps_up, s.kbps_up);
        acc(&mut r.kbps_down, s.kbps_down);
        acc(&mut r.avail_out, s.avail_out);
        acc(&mut r.fps_down, s.fps_down);
        acc(&mut r.concealed, l.concealed1s.or(s.concealed));
        acc(&mut r.jb_audio, s.jb_audio);
        r.freezes += s.freezes.unwrap_or(0);
        r.last = s.clone();
        ch
    }

    /// The initial sender parameters (sent once when the peer connection is created).
    pub fn initial_params(&mut self) -> SendParams {
        let p = self.params();
        self.sent_params = Some(p.clone());
        p
    }

    /// Takes the aggregated 5-second report, or `None` if no sample arrived.
    pub fn take_report(&mut self) -> Option<StatsSample> {
        let r = std::mem::take(&mut self.report);
        if r.n == 0 {
            return None;
        }
        Some(StatsSample {
            rtt: avg(r.rtt),
            loss_up: avg(r.loss_up),
            loss_down: avg(r.loss_down),
            jitter: avg(r.jitter),
            kbps_up: avg(r.kbps_up),
            kbps_down: avg(r.kbps_down),
            avail_out: avg(r.avail_out),
            fps_down: avg(r.fps_down),
            freezes: Some(r.freezes),
            concealed: avg(r.concealed),
            cand: r.last.cand,
            relay: r.last.relay,
            qlr: r.last.qlr,
            jb_audio: avg(r.jb_audio),
            grade_up: Some(self.up.grade.as_str().into()),
            grade_down: Some(self.down.grade.as_str().into()),
            browser: r.last.browser,
            join_ms: self.join_ms.take(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn good() -> StatsSample {
        StatsSample {
            rtt: Some(30.0),
            loss_down: Some(0.0),
            loss_up: Some(0.0),
            jitter: Some(5.0),
            ..Default::default()
        }
    }

    #[test]
    fn hysteresis_two_bad_ten_good() {
        let mut h = Hyst::default();
        assert!(!h.feed(Grade::Weak));
        assert!(h.feed(Grade::Weak));
        assert_eq!(h.grade, Grade::Weak);
        for _ in 0..9 {
            assert!(!h.feed(Grade::Good));
        }
        assert!(h.feed(Grade::Good));
        assert_eq!(h.grade, Grade::Ok, "recovers one step at a time");
        // A single bad second in between resets the recovery count.
        for _ in 0..5 {
            h.feed(Grade::Good);
        }
        h.feed(Grade::Weak);
        for _ in 0..9 {
            assert!(!h.feed(Grade::Good));
        }
        assert!(h.feed(Grade::Good));
        assert_eq!(h.grade, Grade::Good);
    }

    #[test]
    fn ladder_drops_video_below_100k_and_returns() {
        let mut c = Controller::default();
        let low = StatsSample { avail_out: Some(80.0), ..good() };
        c.sample(&low, &LocalStats::default());
        assert!(!c.uplink_paused(), "one bad second is not enough");
        let ch = c.sample(&low, &LocalStats::default());
        assert!(c.uplink_paused());
        assert!(ch.params.is_some_and(|p| !p.video && p.audio_bitrate == 32_000));
        let high = StatsSample { avail_out: Some(3000.0), ..good() };
        let mut steps = vec![];
        for _ in 0..60 {
            c.sample(&high, &LocalStats::default());
            steps.push(c.step);
        }
        assert_eq!(c.step, 0, "video returns by itself: {steps:?}");
    }

    #[test]
    fn audio_bitrate_lowered_only_when_audio_struggles() {
        let mut c = Controller::default();
        let s = StatsSample { avail_out: Some(30.0), ..good() };
        for _ in 0..4 {
            c.sample(&s, &LocalStats::default());
        }
        assert_eq!(c.params().audio_bitrate, 16_000);
    }

    #[test]
    fn cpu_limitation_lowers_resolution_not_bitrate() {
        let mut c = Controller::default();
        let s = StatsSample { qlr: Some("cpu".into()), ..good() };
        c.sample(&s, &LocalStats::default());
        c.sample(&s, &LocalStats::default());
        let p = c.params();
        assert_eq!(p.capture_height, 540);
        assert_eq!(p.max_bitrate, LADDER[0].max_bitrate);
        assert!(p.max_fps < 30);
    }

    #[test]
    fn jitter_target_steps_up_and_down() {
        let mut c = Controller::default();
        let bad = LocalStats { concealed1s: Some(0.05), ..Default::default() };
        c.sample(&good(), &bad);
        let ch = c.sample(&good(), &bad);
        assert_eq!(ch.jitter_target, Some(20));
        let clean = LocalStats { concealed1s: Some(0.0), ..Default::default() };
        let mut last = None;
        for _ in 0..10 {
            if let Some(t) = c.sample(&good(), &clean).jitter_target {
                last = Some(t);
            }
        }
        assert_eq!(last, Some(0));
    }

    #[test]
    fn report_averages_and_carries_grades() {
        let mut c = Controller::default();
        assert!(c.take_report().is_none());
        c.set_join_ms(640);
        c.sample(&StatsSample { rtt: Some(20.0), freezes: Some(1), ..Default::default() }, &LocalStats::default());
        c.sample(&StatsSample { rtt: Some(40.0), freezes: Some(2), ..Default::default() }, &LocalStats::default());
        let r = c.take_report().unwrap();
        assert_eq!(r.rtt, Some(30.0));
        assert_eq!(r.freezes, Some(3));
        assert_eq!(r.join_ms, Some(640));
        assert_eq!(r.grade_up.as_deref(), Some("good"));
        assert!(c.take_report().is_none());
    }

    #[test]
    fn grades_follow_loss() {
        let mut c = Controller::default();
        let lossy = StatsSample { loss_down: Some(0.2), ..good() };
        c.sample(&lossy, &LocalStats::default());
        assert!(c.sample(&lossy, &LocalStats::default()).grades);
        assert_eq!(c.down.grade, Grade::Weak);
    }
}
