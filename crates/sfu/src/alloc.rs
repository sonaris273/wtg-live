//! Downlink allocation per subscriber (spec 9.4, 9.5, 11.3), as a pure function so it can be tested
//! without transports.
//!
//! Order: audio is paid for first (outside this function); then the lowest video step for every visible
//! tile; then upgrades, active speaker first. A visible tile that cannot get even the lowest step is
//! paused, and the subscriber is "starved" (`conn: weak`).
//!
//! A step is a spatial layer plus the highest temporal layer forwarded. Higher spatial layers are only
//! planned at full frame rate; dropping temporal layers is the instant reaction while a lower spatial
//! layer waits for its keyframe (done by the forwarder, spec 9.4), and the lowest layer may run at a
//! reduced frame rate before video pauses (11.3 steps 1-4).

/// Share of a layer's full rate that its temporal layers up to T0, T1, T2 carry (L1T3: 7.5/15/30 fps).
pub const TL_SHARE: [f64; 3] = [0.45, 0.7, 1.0];
/// Upgrading needs this much headroom over the step's rate; keeping a step needs none (hysteresis).
pub const UPGRADE_HEADROOM: f64 = 1.15;

/// One (spatial layer, highest temporal layer) choice.
pub type Step = (usize, u8);

#[derive(Debug, Clone, PartialEq)]
pub struct Want {
    /// Whether the tile is on screen at all. Hidden tiles get nothing and do not starve the subscriber.
    pub visible: bool,
    /// Highest spatial layer worth sending for the tile size (index into `rates`).
    pub top: usize,
    /// Full-frame-rate bitrate per spatial layer, bit/s, lowest first.
    pub rates: Vec<u64>,
    /// Whether the publisher sends temporal layers that can be dropped.
    pub temporal: bool,
    /// Speaker level 0..100; louder tiles are upgraded first.
    pub level: u8,
    /// The step allocated last time, for hysteresis.
    pub prev: Option<Step>,
}

impl Want {
    fn ladder(&self) -> Vec<Step> {
        let top = self.top.min(self.rates.len().saturating_sub(1));
        let mut out = vec![];
        for l in 0..=top {
            if self.temporal && l == 0 {
                out.extend((0..3u8).map(|t| (l, t)));
            } else {
                out.push((l, 2));
            }
        }
        out
    }

    fn cost(&self, s: Step) -> f64 {
        let rate = self.rates.get(s.0).copied().unwrap_or(0) as f64;
        rate * TL_SHARE.get(usize::from(s.1)).copied().unwrap_or(1.0)
    }

    /// What `s` must fit into: a step above the previous one needs headroom.
    fn need(&self, s: Step) -> f64 {
        let c = self.cost(s);
        if self.prev.is_some_and(|p| s <= p) { c } else { c * UPGRADE_HEADROOM }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Allocation {
    /// Per want, in input order: the step to forward, or `None` (paused or hidden).
    pub steps: Vec<Option<Step>>,
    /// A visible tile got nothing.
    pub starved: bool,
    /// Bit/s the allocation uses.
    pub used: u64,
    /// Bit/s everything wanted would use: the probing target.
    pub desired: u64,
}

pub fn allocate(budget: f64, wants: &[Want]) -> Allocation {
    let mut steps: Vec<Option<Step>> = vec![None; wants.len()];
    let mut order: Vec<usize> = (0..wants.len()).filter(|&i| wants[i].visible && !wants[i].rates.is_empty()).collect();
    order.sort_by(|&a, &b| wants[b].level.cmp(&wants[a].level).then(a.cmp(&b)));
    let mut left = budget;
    let mut starved = false;
    let mut desired = 0.0;
    let ladders: Vec<Vec<Step>> = wants.iter().map(Want::ladder).collect();
    // Lowest step for every visible tile.
    for &i in &order {
        let w = &wants[i];
        if let Some(&s) = ladders[i].first() {
            desired += ladders[i].last().map(|&t| w.cost(t)).unwrap_or(0.0);
            if w.need(s) <= left {
                left -= w.cost(s);
                steps[i] = Some(s);
            } else {
                starved = true;
            }
        }
    }
    // Upgrades, loudest first, each as far as it goes.
    for &i in &order {
        let w = &wants[i];
        let Some(start) = steps[i] else { continue };
        let mut cur = start;
        for &s in ladders[i].iter().filter(|&&s| s > start) {
            let extra = w.need(s) - w.cost(cur);
            if extra > left {
                break;
            }
            left -= w.cost(s) - w.cost(cur);
            cur = s;
        }
        steps[i] = Some(cur);
    }
    let used = steps.iter().zip(wants).filter_map(|(s, w)| s.map(|s| w.cost(s))).sum::<f64>();
    Allocation { steps, starved, used: used as u64, desired: desired as u64 }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn want(level: u8) -> Want {
        Want { visible: true, top: 2, rates: vec![150_000, 500_000, 1_700_000], temporal: true, level, prev: None }
    }

    #[test]
    fn plenty_of_bandwidth_gives_the_top_layer_at_full_rate() {
        let a = allocate(5_000_000.0, &[want(0)]);
        assert_eq!(a.steps, vec![Some((2, 2))]);
        assert!(!a.starved);
        assert_eq!(a.desired, 1_700_000);
    }

    #[test]
    fn the_tile_size_caps_the_layer() {
        let mut w = want(0);
        w.top = 0;
        let a = allocate(5_000_000.0, &[w]);
        assert_eq!(a.steps, vec![Some((0, 2))]);
    }

    #[test]
    fn under_pressure_spatial_layers_step_down_and_the_lowest_drops_frame_rate() {
        // 600 kbit/s: h at full rate needs 575 with headroom; f does not fit.
        let a = allocate(600_000.0, &[want(0)]);
        assert_eq!(a.steps, vec![Some((1, 2))]);
        // 300 kbit/s: h does not fit; q at full rate does.
        let a = allocate(300_000.0, &[want(0)]);
        assert_eq!(a.steps, vec![Some((0, 2))]);
        // 100 kbit/s: only q at T0 (67.5 * 1.15).
        let a = allocate(100_000.0, &[want(0)]);
        assert_eq!(a.steps, vec![Some((0, 0))]);
        assert!(!a.starved);
    }

    #[test]
    fn below_the_lowest_step_video_pauses_and_the_subscriber_is_starved() {
        let a = allocate(50_000.0, &[want(0)]);
        assert_eq!(a.steps, vec![None]);
        assert!(a.starved);
        assert_eq!(a.used, 0);
    }

    #[test]
    fn every_visible_tile_gets_its_lowest_step_before_anyone_is_upgraded() {
        // Two tiles, 900 kbit/s: both get q T0 first, then the speaker is upgraded first.
        let a = allocate(900_000.0, &[want(0), want(80)]);
        let (quiet, loud) = (a.steps[0].unwrap(), a.steps[1].unwrap());
        assert_eq!(loud, (1, 2));
        assert_eq!(quiet, (0, 2));
        assert!(a.used as f64 <= 900_000.0);
    }

    #[test]
    fn the_speaker_keeps_video_when_only_one_tile_fits() {
        let a = allocate(90_000.0, &[want(0), want(80)]);
        assert_eq!(a.steps[1], Some((0, 0)));
        assert_eq!(a.steps[0], None);
        assert!(a.starved);
    }

    #[test]
    fn hidden_tiles_get_nothing_and_starve_no_one() {
        let mut w = want(0);
        w.visible = false;
        let a = allocate(50_000.0, &[w]);
        assert_eq!(a.steps, vec![None]);
        assert!(!a.starved);
    }

    #[test]
    fn keeping_a_step_needs_no_headroom_but_upgrading_does() {
        // h at full rate is 500k; 540k keeps it but is not enough to reach it from below.
        let mut w = want(0);
        w.prev = Some((1, 2));
        assert_eq!(allocate(540_000.0, &[w.clone()]).steps, vec![Some((1, 2))]);
        w.prev = Some((0, 2));
        assert_eq!(allocate(540_000.0, &[w]).steps, vec![Some((0, 2))]);
    }

    #[test]
    fn a_publisher_without_temporal_layers_has_only_full_rate_steps() {
        let mut w = want(0);
        w.temporal = false;
        let a = allocate(300_000.0, &[w]);
        assert_eq!(a.steps, vec![Some((0, 2))]);
    }
}
