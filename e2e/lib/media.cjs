// Media assertions from getStats (spec 17: packets and audio energy received, frames decoded).
'use strict';
const { waitFor } = require('./harness.cjs');

/**
 * What `page` receives from participant `pid`: inbound audio packets and energy, inbound video
 * frames decoded, found through the receive slot the server bound `pid` to.
 */
async function fromPid(page, pid) {
  return page.evaluate(async who => {
    const d = window.__wtgCall.peer();
    const slot = (d.map || []).find(([, p]) => p === who);
    if (!slot) return null;
    const mids = d.mids[slot[0]];
    if (!mids) return null;
    const st = await window.__wtgCall.stats();
    const out = { slot: slot[0], audioPackets: 0, audioEnergy: 0, concealed: 0, samples: 0, videoFrames: 0, videoWidth: 0, videoHeight: 0, videoBytes: 0, jitterBufferMs: null };
    for (const r of st) {
      if (r.type !== 'inbound-rtp') continue;
      if (r.kind === 'audio' && r.mid === mids[0]) {
        out.audioPackets = r.packetsReceived || 0; out.audioEnergy = r.totalAudioEnergy || 0;
        out.concealed = r.concealedSamples || 0; out.samples = r.totalSamplesReceived || 0;
        if (r.jitterBufferEmittedCount) out.jitterBufferMs = 1000 * r.jitterBufferDelay / r.jitterBufferEmittedCount;
      }
      if (r.kind === 'video' && r.mid === mids[1]) { out.videoFrames = r.framesDecoded || 0; out.videoWidth = r.frameWidth || 0; out.videoHeight = r.frameHeight || 0; out.videoBytes = r.bytesReceived || 0; }
    }
    return out;
  }, pid);
}

/** Waits until `page` receives audio with energy and decodes video frames from `pid`, growing over time. */
async function receives(page, pid, { video = true, timeout = 15000, what = '' } = {}) {
  const a = await waitFor(async () => {
    const s = await fromPid(page, pid);
    return s && s.audioPackets > 20 && s.audioEnergy > 0 && (!video || s.videoFrames > 5) ? s : false;
  }, { timeout, what: `media from ${pid} ${what}` });
  // And it keeps flowing.
  await new Promise(r => setTimeout(r, 1000));
  const b = await fromPid(page, pid);
  if (!(b.audioPackets > a.audioPackets + 20)) throw new Error(`audio from ${pid} stalled: ${a.audioPackets} -> ${b.audioPackets}`);
  if (video && !(b.videoFrames > a.videoFrames + 5)) throw new Error(`video from ${pid} stalled: ${a.videoFrames} -> ${b.videoFrames}`);
  return b;
}

/** The rendered `<video>` of `pid`'s tile shows frames. */
async function tileShowsVideo(page, pid) {
  return page.evaluate(p => {
    const v = document.querySelector(`#f2f .pc[data-pid="${p}"] video`) || document.querySelector(`#people .pb[data-pid="${p}"] video`);
    return !!v && v.videoWidth > 0 && !v.paused;
  }, pid);
}

async function pidOf(page) { return page.evaluate(() => window.__wtgCall.view().pid); }

/** Server metrics as a map name{labels} -> value. */
async function metrics(url) {
  const r = await fetch(url + '/metrics');
  const text = await r.text();
  const m = new Map();
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const i = line.lastIndexOf(' ');
    m.set(line.slice(0, i), Number(line.slice(i + 1)));
  }
  return m;
}

module.exports = { fromPid, receives, tileShowsVideo, pidOf, metrics };

async function post(url, body) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${url}: ${r.status} ${await r.text()}`);
  return r.json();
}
module.exports.post = post;
