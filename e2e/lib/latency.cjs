// Latency measurement for scenario 12 (spec 17): the sender's camera is replaced by a canvas that shows
// the wall clock as a block code, its microphone by a click once per second on the wall-clock second.
// The receiver reads the code back from each displayed frame (glass to glass) and detects click onsets in
// the received audio (mouth to ear, WebAudio to WebAudio). Both pages run on one machine, so they share
// the clock.
'use strict';

/** Init script for the sender (runs in the page before the app). */
function senderInit() {
  const W = 1280, H = 720, B = 80, COLS = 16;
  let cam = null;
  let mic = null;
  function bits(v, n) { const out = []; for (let i = n - 1; i >= 0; i--) out.push((v >>> i) & 1); return out; }
  function camTrack() {
    if (cam) return cam.clone();
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const g = c.getContext('2d');
    const draw = () => {
      const v = Date.now() % 0x100000000;
      // Three rows of 16 blocks: 32 bits of the clock, then the inverted low 16 bits as a check.
      const all = [...bits(v, 32), ...bits(~v & 0xffff, 16)];
      g.fillStyle = '#808080'; g.fillRect(0, 0, W, H);
      all.forEach((b, i) => { g.fillStyle = b ? '#ffffff' : '#000000'; g.fillRect((i % COLS) * B, 240 + Math.floor(i / COLS) * B, B, B); });
    };
    draw();
    setInterval(draw, 5);
    cam = c.captureStream(30).getVideoTracks()[0];
    return cam.clone();
  }
  function micTrack() {
    if (mic) return mic.clone();
    const ctx = new AudioContext({ sampleRate: 48000 });
    const osc = ctx.createOscillator(); osc.frequency.value = 1000;
    const gain = ctx.createGain(); gain.gain.value = 0;
    const dst = ctx.createMediaStreamDestination();
    osc.connect(gain).connect(dst); osc.start();
    // Optional steady broadband noise under the clicks (noise filter test): window.__latNoise = level.
    if (window.__latNoise) {
      const len = ctx.sampleRate * 2, buf = ctx.createBuffer(1, len, ctx.sampleRate), d = buf.getChannelData(0);
      let x = 12345;
      for (let i = 0; i < len; i++) { x = (x * 1103515245 + 12345) >>> 0; d[i] = ((x >>> 8) / (1 << 24) * 2 - 1) * window.__latNoise; }
      const src = ctx.createBufferSource(); src.buffer = buf; src.loop = true; src.connect(dst); src.start();
    }
    void ctx.resume();
    let next = Math.ceil(Date.now() / 1000) * 1000 + 1000;
    // Schedule each click on its wall-clock second, mapped into the context's timeline.
    setInterval(() => {
      const ts = ctx.getOutputTimestamp();
      if (ts.contextTime === undefined || ts.performanceTime === undefined) return;
      const wallNow = performance.timeOrigin + ts.performanceTime;
      while (next - wallNow < 400) {
        const at = ts.contextTime + (next - wallNow) / 1000;
        if (at > ctx.currentTime + 0.01) { gain.gain.setValueAtTime(0.8, at); gain.gain.setValueAtTime(0, at + 0.06); }
        next += 1000;
      }
    }, 100);
    mic = dst.stream.getAudioTracks()[0];
    return mic.clone();
  }
  const md = navigator.mediaDevices;
  const orig = md.getUserMedia.bind(md);
  md.getUserMedia = async c => {
    const s = await orig(c);
    for (const t of s.getTracks()) {
      const repl = t.kind === 'video' ? camTrack() : micTrack();
      s.removeTrack(t); t.stop(); s.addTrack(repl);
    }
    return s;
  };
}

/** Starts reading `pid`'s tile on the receiving page: frame codes and click onsets. */
async function startReading(page, pid) {
  await page.evaluate(async who => {
    const video = document.querySelector(`#f2f .pc[data-pid="${who}"] video`) || document.querySelector(`#people .pb[data-pid="${who}"] video`);
    if (!video || !video.srcObject) throw new Error('no video for ' + who);
    const out = (window.__lat = { g2g: [], m2e: [], bad: 0, floor: [] });
    const c = document.createElement('canvas'), g = c.getContext('2d', { willReadFrequently: true });
    const onFrame = (now, meta) => {
      const w = video.videoWidth, h = video.videoHeight;
      if (w && h) {
        if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
        g.drawImage(video, 0, 0, w, h);
        const s = w / 1280;
        const px = g.getImageData(0, 0, w, h).data;
        const bit = i => {
          const x = Math.floor(((i % 16) * 80 + 40) * s), y = Math.floor((240 + Math.floor(i / 16) * 80 + 40) * s);
          const k = (y * w + x) * 4;
          return (px[k] + px[k + 1] + px[k + 2]) / 3 > 128 ? 1 : 0;
        };
        let v = 0, chk = 0;
        for (let i = 0; i < 32; i++) v = v * 2 + bit(i);
        for (let i = 32; i < 48; i++) chk = chk * 2 + bit(i);
        if (((~v) & 0xffff) === chk) {
          const shown = (performance.timeOrigin + meta.expectedDisplayTime) % 0x100000000;
          const lat = (shown - v + 0x100000000) % 0x100000000;
          if (lat < 10000) out.g2g.push(lat);
        } else out.bad++;
      }
      video.requestVideoFrameCallback(onFrame);
    };
    video.requestVideoFrameCallback(onFrame);
    // Click onsets: the first loud block after silence (a ScriptProcessor: the page's content security
    // policy does not allow loading a worklet from a blob).
    const ctx = new AudioContext({ sampleRate: 48000 });
    await ctx.resume();
    const node = ctx.createScriptProcessor(256, 1, 1);
    let quiet = 0;
    node.onaudioprocess = e => {
      const ch = e.inputBuffer.getChannelData(0);
      let en = 0; for (let i = 0; i < ch.length; i++) en += ch[i] * ch[i];
      const rms = Math.sqrt(en / ch.length);
      if (rms > 0.05) {
        if (quiet > 0.3 * ctx.sampleRate) {
          // The block was captured one block before it is played out at e.playbackTime.
          const ts = ctx.getOutputTimestamp();
          const t = e.playbackTime - ch.length / ctx.sampleRate;
          const wall = performance.timeOrigin + ts.performanceTime + (t - ts.contextTime) * 1000;
          // The click was sent on the nearest earlier wall-clock second.
          out.m2e.push(((wall % 1000) + 1000) % 1000);
        }
        quiet = 0;
      } else {
        quiet += ch.length;
        // The level between clicks (noise floor), from 0.3 s after the last loud block.
        if (quiet > 0.3 * ctx.sampleRate && out.floor.length < 20000) out.floor.push(rms);
      }
    };
    // The tile's <video> shows the video track only; the slot's full stream plays in an <audio> element.
    const vt = video.srcObject.getVideoTracks()[0];
    const el = [...document.querySelectorAll('audio')].find(x => x.srcObject && x.srcObject.getVideoTracks().some(t => t.id === vt.id));
    if (!el) throw new Error('no audio element for ' + who);
    const audioOnly = new MediaStream(el.srcObject.getAudioTracks());
    ctx.createMediaStreamSource(audioOnly).connect(node);
    node.connect(ctx.destination);
  }, pid);
}

async function readings(page) { return page.evaluate(() => window.__lat); }

/**
 * On the sending page with the noise filter on: the raw microphone and the filtered track side by side in
 * one context, click onsets found per sample in each, so their distance is what the filter path adds.
 */
async function startTap(page) {
  await page.evaluate(async () => {
    const [raw, out] = window.__wtgCall.nsTracks();
    if (!raw || !out || raw === out) throw new Error('no filtered microphone');
    const ctx = new AudioContext({ sampleRate: 48000 });
    await ctx.resume();
    const m = ctx.createChannelMerger(2);
    ctx.createMediaStreamSource(new MediaStream([raw])).connect(m, 0, 0);
    ctx.createMediaStreamSource(new MediaStream([out])).connect(m, 0, 1);
    const node = ctx.createScriptProcessor(1024, 2, 1);
    const tap = (window.__tap = { on: [[], []], ctx, node });
    const quiet = [0, 0];
    let n = 0;
    node.onaudioprocess = e => {
      for (let c = 0; c < 2; c++) {
        const ch = e.inputBuffer.getChannelData(c);
        for (let i = 0; i < ch.length; i++) {
          if (Math.abs(ch[i]) > 0.3) { if (quiet[c] > 0.3 * ctx.sampleRate) tap.on[c].push(n + i); quiet[c] = 0; } else quiet[c]++;
        }
      }
      n += e.inputBuffer.length;
    };
    m.connect(node); node.connect(ctx.destination);
  });
}

/** Per click: how much later the filtered onset came than the raw one, in ms. */
async function tapDelays(page) {
  return page.evaluate(() => {
    const [raw, out] = window.__tap.on, d = [];
    for (const r of raw) { const o = out.find(x => x >= r && x - r < 9600); if (o !== undefined) d.push((o - r) / 48); }
    return d;
  });
}

function pct(xs, p) {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
}

module.exports = { senderInit, startReading, readings, startTap, tapDelays, pct };
