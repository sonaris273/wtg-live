//! WASM boundary: JSON strings in and out, so the TypeScript side stays a thin shell.

use crate::Engine;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub struct WasmEngine {
    e: Engine,
}

impl Default for WasmEngine {
    fn default() -> Self {
        Self::new()
    }
}

#[wasm_bindgen]
impl WasmEngine {
    #[wasm_bindgen(constructor)]
    pub fn new() -> WasmEngine {
        WasmEngine { e: Engine::new() }
    }

    /// Feeds one input (JSON of `Input`) at `now` ms; returns a JSON array of `Command`s.
    pub fn handle(&mut self, now: f64, input: &str) -> String {
        self.e.handle_json(now, input)
    }
}
