// Stronger noise filter (spec 10.4, deviation 24): RNNoise from the wtg-dsp WASM module in a worker, on the
// microphone's own 10 ms frames (MediaStreamTrackProcessor -> this worker -> MediaStreamTrackGenerator).
// Chromium delivers 480-sample frames at 48 kHz, RNNoise's frame size, so nothing is re-blocked and the
// only added delay is RNNoise's own (one frame, 10 ms) plus the processing time. An AudioWorklet needs a
// second WebAudio hop and re-blocking of 128-sample quanta; measured, that path added 28-58 ms.
// Frames of another size or rate, a module that fails, or processing that repeatedly takes too long:
// frames pass unchanged.
'use strict';

const SLOW_MS = 6; // a 10 ms frame must not take longer than this
const SLOW_LIMIT = 5; // frames in a row

let x = null, vin = null, vout = null, buf = null, frame = 0, inPtr = 0, outPtr = 0;
let on = false, slow = 0;

function views() {
  if (x.memory.buffer !== buf) {
    buf = x.memory.buffer;
    vin = new Float32Array(buf, inPtr, frame);
    vout = new Float32Array(buf, outPtr, frame);
  }
}

function bypass(why) {
  if (!on) return;
  on = false;
  postMessage({ bypass: why });
}

function filter(data, controller) {
  if (!on || data.numberOfFrames !== frame || data.sampleRate !== 48000) {
    if (on && (data.numberOfFrames !== frame || data.sampleRate !== 48000)) bypass(`${data.numberOfFrames} samples at ${data.sampleRate} Hz`);
    controller.enqueue(data);
    return;
  }
  views();
  // The first channel, converted to 32-bit float if the browser delivers another format.
  try { data.copyTo(vin, { planeIndex: 0, format: 'f32-planar' }); } catch (err) {
    bypass(String(err));
    controller.enqueue(data);
    return;
  }
  const t0 = performance.now();
  x.ns_process();
  slow = performance.now() - t0 > SLOW_MS ? slow + 1 : 0;
  if (slow >= SLOW_LIMIT) bypass('slow');
  views(); // the module's memory may have grown
  const out = new AudioData({
    format: 'f32-planar', sampleRate: 48000, numberOfFrames: frame, numberOfChannels: 1,
    timestamp: data.timestamp, data: new Float32Array(vout),
  });
  data.close();
  controller.enqueue(out);
}

onmessage = e => {
  const { module, readable, writable } = e.data;
  try {
    const imports = {};
    for (const i of WebAssembly.Module.imports(module)) {
      if (!imports[i.module]) imports[i.module] = {};
      // Glue functions the module may import; none is needed for numbers-only calls.
      imports[i.module][i.name] = /throw|panic/.test(i.name) ? () => { throw new Error('wtg-dsp: ' + i.name); } : () => 0;
    }
    x = new WebAssembly.Instance(module, imports).exports;
    if (x.__wbindgen_start) x.__wbindgen_start();
    frame = x.ns_frame();
    // The buffers' addresses (their first use sets the module's state up, which may grow its memory).
    inPtr = x.ns_input();
    outPtr = x.ns_output();
    on = true;
  } catch (err) {
    postMessage({ error: String(err) });
  }
  readable.pipeThrough(new TransformStream({ transform: filter })).pipeTo(writable).catch(err => postMessage({ error: 'stream: ' + err }));
};
