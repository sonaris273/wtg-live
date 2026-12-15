//! Noise suppression for the microphone (spec 10.4): RNNoise (the `nnnoiseless` port) on 480-sample
//! frames at 48 kHz.
//!
//! The browser runs this in a worker on the microphone's 10 ms frames (`web/public/worklets/ns-worker.js`).
//! The module is instantiated without the `wasm-bindgen` JS glue, so it exports numbers only and keeps one
//! state per instance (a page has one microphone): the worker writes a frame into the input buffer, calls
//! [`ns_process`] and reads the output buffer.
#![cfg_attr(test, allow(clippy::unwrap_used, clippy::expect_used, clippy::panic))]

use nnnoiseless::DenoiseState;
use std::cell::RefCell;

#[cfg(feature = "wasm")]
use wasm_bindgen::prelude::wasm_bindgen;

/// Samples per frame (10 ms at 48 kHz).
pub const FRAME: usize = DenoiseState::FRAME_SIZE;
/// RNNoise works on 16-bit sample values; Web Audio uses -1..1.
const SCALE: f32 = 32_767.0;

/// One suppressor with its frame buffers.
pub struct Suppressor {
    state: Box<DenoiseState<'static>>,
    input: Vec<f32>,
    output: Vec<f32>,
}

impl Default for Suppressor {
    fn default() -> Self {
        Self::new()
    }
}

impl Suppressor {
    pub fn new() -> Self {
        Self { state: DenoiseState::new(), input: vec![0.0; FRAME], output: vec![0.0; FRAME] }
    }

    /// Denoises one frame (`FRAME` samples in -1..1) into `out`; returns the voice probability (0..1).
    pub fn process(&mut self, frame: &[f32], out: &mut [f32]) -> f32 {
        for (d, s) in self.input.iter_mut().zip(frame) {
            *d = s * SCALE;
        }
        let vad = self.state.process_frame(&mut self.output, &self.input);
        for (d, s) in out.iter_mut().zip(&self.output) {
            *d = s / SCALE;
        }
        vad
    }
}

/// The module's suppressor and the frame buffers shared with the worklet.
struct Global {
    ns: Suppressor,
    input: Vec<f32>,
    output: Vec<f32>,
}

thread_local! {
    static G: RefCell<Option<Global>> = const { RefCell::new(None) };
}

fn with<R>(f: impl FnOnce(&mut Global) -> R) -> R {
    G.with(|g| {
        let mut g = g.borrow_mut();
        let g = g.get_or_insert_with(|| Global {
            ns: Suppressor::new(),
            input: vec![0.0; FRAME],
            output: vec![0.0; FRAME],
        });
        f(g)
    })
}

/// Address (in the module's memory) of the input frame: `FRAME` f32 values.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn ns_input() -> usize {
    with(|g| g.input.as_mut_ptr() as usize)
}

/// Address of the output frame: `FRAME` f32 values.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn ns_output() -> usize {
    with(|g| g.output.as_mut_ptr() as usize)
}

/// Denoises the input frame into the output frame; returns the voice probability.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn ns_process() -> f32 {
    with(|g| g.ns.process(&g.input, &mut g.output))
}

/// Samples per frame, for the worklet.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn ns_frame() -> usize {
    FRAME
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Deterministic white noise in -a..a.
    fn noise(n: usize, a: f32, seed: &mut u64) -> Vec<f32> {
        (0..n)
            .map(|_| {
                *seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
                ((*seed >> 40) as f32 / (1u64 << 24) as f32 * 2.0 - 1.0) * a
            })
            .collect()
    }

    fn rms(x: &[f32]) -> f32 {
        (x.iter().map(|v| v * v).sum::<f32>() / x.len() as f32).sqrt()
    }

    #[test]
    fn steady_broadband_noise_is_attenuated() {
        let mut ns = Suppressor::new();
        let mut seed = 7;
        let mut out = vec![0.0; FRAME];
        let (mut rin, mut rout) = (0.0, 0.0);
        for k in 0..1000 {
            let f = noise(FRAME, 0.05, &mut seed);
            ns.process(&f, &mut out);
            // After five seconds of adaptation (RNNoise learns the noise over seconds).
            if k >= 500 {
                rin += rms(&f);
                rout += rms(&out);
            }
        }
        let db = 20.0 * (rout / rin).log10();
        println!("broadband noise: {db:.1} dB");
        assert!(db < -10.0, "noise reduced by at least 10 dB: {db:.1} dB");
    }

    /// What the filter adds in delay to a click like the latency test's (a 1 kHz tone switched on over
    /// noise), found by the first output sample above half the tone's amplitude.
    #[test]
    fn a_click_comes_through_within_one_frame_and_a_half() {
        let mut ns = Suppressor::new();
        let mut seed = 3;
        let mut out = vec![0.0; FRAME];
        let mut delays = vec![];
        let mut t = 0usize;
        // Ten clicks of 60 ms, one per second, after five seconds of noise.
        let (mut onset_in, mut found) = (None::<usize>, true);
        for _ in 0..1500 {
            let mut f = noise(FRAME, 0.04, &mut seed);
            for (i, x) in f.iter_mut().enumerate() {
                let n = t + i;
                let in_click = n >= 240_000 && n % 48_000 < 2_880;
                if in_click {
                    if n.is_multiple_of(48_000) {
                        onset_in = Some(n);
                        found = false;
                    }
                    *x += 0.8 * (2.0 * std::f32::consts::PI * 1000.0 * n as f32 / 48_000.0).sin();
                }
            }
            ns.process(&f, &mut out);
            if !found
                && let Some(on) = onset_in
                && let Some(i) = out.iter().position(|v| v.abs() > 0.4)
            {
                delays.push((t + i).saturating_sub(on) as f32 / 48.0);
                found = true;
            }
            t += FRAME;
        }
        println!("click onset delay through the filter, ms: {delays:?}");
        assert!(delays.len() >= 9, "clicks pass the filter: {delays:?}");
        assert!(delays.iter().all(|d| *d <= 15.0), "{delays:?}");
    }

    #[test]
    fn the_exports_process_through_the_shared_buffers() {
        assert_eq!(ns_frame(), 480);
        assert_ne!(ns_input(), ns_output());
        let p = ns_process();
        assert!((0.0..=1.0).contains(&p));
    }
}
