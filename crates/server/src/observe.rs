//! Prometheus metrics derived from client stats samples and media-plane events (spec 15).
//!
//! Distributions (round trip, loss, bitrate, estimate) are histograms over the 5-second client samples, so a
//! dashboard can show e.g. the share of samples with more than 5 % loss. Labels are low-cardinality only.

use std::sync::atomic::{AtomicBool, Ordering};

use wtg_proto::msg::ClientMsg;
use wtg_room::{Input, MediaEvent};
use wtg_sfu::Counters;

static DESCRIBED: AtomicBool = AtomicBool::new(false);

/// Sets histogram buckets for the metrics below. Call once before installing the recorder.
pub fn buckets(
    b: metrics_exporter_prometheus::PrometheusBuilder,
) -> Result<metrics_exporter_prometheus::PrometheusBuilder, metrics_exporter_prometheus::BuildError> {
    use metrics_exporter_prometheus::Matcher;
    b.set_buckets_for_metric(
        Matcher::Full("wtg_join_seconds".into()),
        &[0.25, 0.5, 0.75, 1.0, 1.5, 2.0, 3.0, 5.0, 10.0],
    )?
    .set_buckets_for_metric(
        Matcher::Full("wtg_client_rtt_seconds".into()),
        &[0.01, 0.025, 0.05, 0.1, 0.15, 0.25, 0.4, 1.0],
    )?
    .set_buckets_for_metric(Matcher::Suffix("_loss_ratio".into()), &[0.0, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 1.0])?
    .set_buckets_for_metric(
        Matcher::Suffix("_kbps".into()),
        &[50.0, 100.0, 200.0, 400.0, 800.0, 1500.0, 2500.0, 4000.0, 8000.0],
    )?
    .set_buckets_for_metric(
        Matcher::Full("wtg_client_concealment_ratio".into()),
        &[0.0, 0.001, 0.005, 0.01, 0.02, 0.05, 0.1, 1.0],
    )
    // `wtg_sfu_forward_seconds` stays a summary (quantiles), as the e2e measurements read it.
}

fn describe() {
    if DESCRIBED.swap(true, Ordering::Relaxed) {
        return;
    }
    metrics::describe_histogram!("wtg_join_seconds", "Click on join to first remote audio, from the client");
    metrics::describe_counter!("wtg_client_samples_total", "Client stats samples by candidate type in use");
    metrics::describe_counter!("wtg_layer_samples_total", "Per receiver and 2 s: which layer was forwarded");
    metrics::describe_counter!("wtg_health_total", "Downlink health changes judged by the SFU");
}

/// Observes a control-plane input before the room server handles it.
pub fn input(i: &Input) {
    describe();
    match i {
        Input::Msg { msg: ClientMsg::Stats { s }, .. } => {
            let cand = match (s.cand.as_deref(), s.relay.as_deref()) {
                (Some("relay"), Some("udp")) => "relay_udp",
                (Some("relay"), Some("tcp")) => "relay_tcp",
                (Some("relay"), Some("tls")) => "relay_tls",
                (Some("relay"), _) => "relay",
                (Some("host" | "srflx" | "prflx"), _) => "direct",
                _ => "unknown",
            };
            metrics::counter!("wtg_client_samples_total", "candidate" => cand).increment(1);
            if let Some(ms) = s.join_ms {
                metrics::histogram!("wtg_join_seconds").record(f64::from(ms) / 1000.0);
            }
            let h = |name: &'static str, dir: &'static str, v: Option<f32>, scale: f64| {
                if let Some(v) = v.filter(|v| v.is_finite()) {
                    metrics::histogram!(name, "dir" => dir).record(f64::from(v) * scale);
                }
            };
            h("wtg_client_rtt_seconds", "both", s.rtt, 0.001);
            h("wtg_client_loss_ratio", "up", s.loss_up, 1.0);
            h("wtg_client_loss_ratio", "down", s.loss_down, 1.0);
            h("wtg_client_bitrate_kbps", "up", s.kbps_up, 1.0);
            h("wtg_client_bitrate_kbps", "down", s.kbps_down, 1.0);
            h("wtg_client_estimate_kbps", "up", s.avail_out, 1.0);
            h("wtg_client_concealment_ratio", "down", s.concealed, 1.0);
        }
        Input::Media(ev) => media(ev),
        _ => {}
    }
}

fn media(ev: &MediaEvent) {
    match ev {
        MediaEvent::Quality { layer_to, est_kbps, .. } => {
            for (_, layer) in layer_to {
                let l = match layer.split('/').next().unwrap_or("") {
                    "q" => "q",
                    "h" => "h",
                    "f" => "f",
                    "paused" => "paused",
                    "wait" => "wait",
                    _ => "other",
                };
                metrics::counter!("wtg_layer_samples_total", "layer" => l).increment(1);
            }
            if let Some(e) = est_kbps {
                metrics::histogram!("wtg_client_estimate_kbps", "dir" => "down").record(f64::from(*e));
            }
        }
        MediaEvent::Health { state, .. } => {
            let s = if matches!(state, wtg_proto::msg::ConnState::Ok) { "ok" } else { "weak" };
            metrics::counter!("wtg_health_total", "state" => s).increment(1);
        }
        _ => {}
    }
}

/// Mirrors the SFU's own counters into Prometheus counters.
pub fn sfu(c: &Counters) {
    metrics::counter!("wtg_sfu_packets_in_total").absolute(c.packets_in);
    metrics::counter!("wtg_sfu_unmatched_in_total").absolute(c.unmatched_in);
    metrics::counter!("wtg_sfu_frames_in_total").absolute(c.frames_in);
    metrics::counter!("wtg_sfu_frames_out_total").absolute(c.frames_out);
    metrics::counter!("wtg_keyframe_requests_total").absolute(c.keyframe_requests);
    metrics::counter!("wtg_sfu_red_in_total").absolute(c.red_in);
    metrics::counter!("wtg_sfu_transports_total").absolute(c.transports);
    metrics::counter!("wtg_sfu_transports_dropped_total").absolute(c.transports_dropped);
}
