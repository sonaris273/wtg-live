// M3 acceptance, quality (spec 17, 18): scenario 9 (random loss) and scenario 10 (downlink caps),
// measured with getStats under the impairment simulator.
'use strict';
const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert');
const { startServer, launch, waitFor, sleep } = require('./lib/harness.cjs');
const C = require('./lib/call.cjs');
const Mx = require('./lib/media.cjs');

let browser, server;
const open = [];
/** Browsers a test launched besides the shared one. */
const extra = [];
async function person(name, opts) { const p = await C.participant(browser, name, opts); open.push(p); return p; }

before(async () => { [server, browser] = await Promise.all([startServer(), launch()]); });
afterEach(async t => {
  if (t.passed === false || process.env.WTG_E2E_LOGS) {
    for (const p of open) console.log(p.logs.slice(-30).join('\n'));
    console.log(server.logs().split('\n').slice(-60).join('\n'));
  }
  const bad = C.unexpectedWarnings(open);
  for (const p of open.splice(0)) await p.ctx.close().catch(() => {});
  for (const b of extra.splice(0)) await b.close().catch(() => {});
  if (bad.length) throw new Error(`unexpected client warnings:\n${bad.join('\n')}`);
});
after(async () => { await browser?.close(); await server?.stop(); });

/** Concealment ratio, frames per second and audio packets over a window, as `page` receives `pid`. */
async function windowStats(page, pid, ms) {
  const a = await Mx.fromPid(page, pid);
  await sleep(ms);
  const b = await Mx.fromPid(page, pid);
  const samples = b.samples - a.samples;
  return {
    concealed: samples > 0 ? (b.concealed - a.concealed) / samples : 1,
    fps: (b.videoFrames - a.videoFrames) / (ms / 1000),
    audioPackets: b.audioPackets - a.audioPackets,
    width: b.videoWidth,
  };
}

const fmt = s => `concealed ${(s.concealed * 100).toFixed(2)} %, ${s.fps.toFixed(1)} fps, ${s.width}px wide, ${s.audioPackets} audio packets`;

/** The publisher's simulcast layers as `page` sends them: rid, active, width, frames per second. */
async function sending(page) {
  return page.evaluate(async () => {
    const st = await window.__wtgCall.stats();
    return st.filter(r => r.type === 'outbound-rtp' && r.kind === 'video')
      .map(r => ({ rid: r.rid || '-', w: r.frameWidth || 0, fps: r.framesPerSecond || 0, active: r.active, limit: r.qualityLimitationReason }))
      .sort((a, b) => a.rid.localeCompare(b.rid));
  });
}
const fmtLayers = l => l.map(x => `${x.rid}:${x.active ? 'on' : 'off'} ${x.w}px ${Math.round(x.fps)}fps`).join(', ');

async function pair() {
  const host = await person('host'), guest = await person('guest');
  const link = await C.hostStart(host, server);
  await C.guestJoin(host, guest, link, 'Lena');
  const [hp, gp] = [await Mx.pidOf(host.page), await Mx.pidOf(guest.page)];
  await Mx.receives(host.page, gp);
  await Mx.receives(guest.page, hp);
  return { host, guest, hp, gp };
}

test('scenario 9: 10 % and 20 % random loss, audio concealment stays low, video degrades and recovers', async () => {
  const { host, guest, hp, gp } = await pair();
  await sleep(3000);
  const clean = await windowStats(guest.page, hp, 5000);
  const codec = await guest.page.evaluate(async () => {
    const st = await window.__wtgCall.stats();
    const o = st.find(r => r.type === 'outbound-rtp' && r.kind === 'audio');
    return st.find(r => r.id === o?.codecId)?.mimeType;
  });
  // Uplink RED in use? The SFU counts microphone packets that carry the offered RED payload type.
  const red = (await Mx.metrics(server.url)).get('wtg_sfu_red_in_total') ?? 0;
  console.log(`  clean:      ${fmt(clean)}; guest microphone sends ${codec} (stats); RED packets at the server so far: ${red}`);
  const res = {};
  for (const loss of [0.1, 0.2]) {
    // Loss on both legs of the guest (uplink and downlink), as on a bad mobile network.
    await Mx.post(server.url + '/debug/impair', { pid: gp, up: { loss }, down: { loss } });
    await sleep(3000);
    const [down, up] = await Promise.all([windowStats(guest.page, hp, 10000), windowStats(host.page, gp, 10000)]);
    console.log(`  loss ${loss * 100} %: guest receives ${fmt(down)}; host receives ${fmt(up)}; guest sends ${fmtLayers(await sending(guest.page))}`);
    res[loss] = { down, up };
  }
  await Mx.post(server.url + '/debug/impair', { pid: gp, up: {}, down: {} });
  // Recovery is measured: until both directions are back to clean frame rates (2 s windows).
  const tr = Date.now();
  let after, afterUp;
  for (;;) {
    [after, afterUp] = await Promise.all([windowStats(guest.page, hp, 2000), windowStats(host.page, gp, 2000)]);
    if ((after.fps >= clean.fps * 0.8 && afterUp.fps >= 15 && afterUp.concealed < 0.01) || Date.now() - tr > 30000) break;
  }
  console.log(`  recovered after ${Date.now() - tr} ms: guest receives ${fmt(after)}; host receives ${fmt(afterUp)}; guest sends ${fmtLayers(await sending(guest.page))}`);
  assert.ok(afterUp.fps >= 15 && afterUp.concealed < 0.01, `uplink video and audio recover (${fmt(afterUp)})`);
  // Thresholds (spec 3.3 gives none in numbers): 10 % loss "no audible dropouts" -> at most 2 % of the
  // samples concealed; 20 % loss "intelligible" -> at most 5 %. Checked in both directions.
  for (const [loss, max] of [[0.1, 0.02], [0.2, 0.05]]) {
    for (const dir of ['down', 'up']) {
      const c = res[loss][dir].concealed;
      assert.ok(c <= max, `${loss * 100} % loss, ${dir}: concealment ${(c * 100).toFixed(2)} % <= ${max * 100} %`);
      assert.ok(res[loss][dir].audioPackets > 300, 'audio continues');
    }
  }
  assert.ok(after.fps >= clean.fps * 0.8, `video recovers (${after.fps.toFixed(1)} vs ${clean.fps.toFixed(1)} fps)`);
});


test('scenario 10: downlink capped to 300 then 80 kbit/s, layers step down, video pauses, audio continues; reverse on release', async () => {
  const { host, guest, hp, gp } = await pair();
  // Both in Face to Face: big tiles, the top layer is wanted.
  await waitFor(async () => (await C.state(guest.page)).mode === 'f2f' || null, { timeout: 5000, what: 'f2f' }).catch(() => {});
  await sleep(5000);
  const clean = await windowStats(guest.page, hp, 4000);
  console.log(`  clean:    ${fmt(clean)}; host sends ${fmtLayers(await sending(host.page))}`);
  assert.ok(clean.fps >= 15, 'clean video flows');

  await Mx.post(server.url + '/debug/impair', { pid: gp, down: { rateKbps: 300 } });
  // The layer steps down (smaller frames) and video keeps flowing.
  const t300 = Date.now();
  await waitFor(async () => {
    const s = await Mx.fromPid(guest.page, hp);
    return s && s.videoWidth > 0 && s.videoWidth < clean.width ? s : null;
  }, { timeout: 20000, what: 'lower layer at 300 kbit/s' });
  const stepDown = Date.now() - t300;
  await sleep(3000);
  const at300 = await windowStats(guest.page, hp, 6000);
  console.log(`  300 kbit/s: ${fmt(at300)} (stepped down after ${stepDown} ms); host sends ${fmtLayers(await sending(host.page))}`);
  assert.ok(at300.width < clean.width, 'a lower layer');
  assert.ok(at300.fps > 2, 'video continues at 300 kbit/s');
  assert.ok(at300.audioPackets > 200 && at300.concealed < 0.05, `audio continues at 300 kbit/s (${fmt(at300)})`);

  await Mx.post(server.url + '/debug/impair', { pid: gp, down: { rateKbps: 80 } });
  // Video pauses, the guest is told ("Bild pausiert"), audio continues.
  const t80 = Date.now();
  await waitFor(async () => (await C.view(guest.page)).videoPaused || null, { timeout: 20000, what: 'video paused at 80 kbit/s' });
  const pauseMs = Date.now() - t80;
  await sleep(3000);
  const at80 = await windowStats(guest.page, hp, 6000);
  const shown = await guest.page.evaluate(() => !!document.querySelector('.pc.vpaused'));
  console.log(`  80 kbit/s: ${fmt(at80)} (paused after ${pauseMs} ms, banner ${shown}); host sends ${fmtLayers(await sending(host.page))}`);
  assert.ok(at80.fps < 1, `video paused at 80 kbit/s (${at80.fps.toFixed(1)} fps)`);
  assert.ok(shown, '"Bild pausiert" shown');
  assert.ok(at80.audioPackets > 200, `audio continues at 80 kbit/s (${at80.audioPackets} packets in 6 s)`);
  assert.ok(at80.concealed < 0.1, `audio intelligible at 80 kbit/s (concealed ${(at80.concealed * 100).toFixed(2)} %)`);

  // Release: video comes back by itself, up to the full layer.
  await Mx.post(server.url + '/debug/impair', { pid: gp, up: {}, down: {} });
  const tr = Date.now();
  await waitFor(async () => !(await C.view(guest.page)).videoPaused || null, { timeout: 20000, what: 'video resumes' });
  const resumeMs = Date.now() - tr;
  await waitFor(async () => {
    const s = await Mx.fromPid(guest.page, hp);
    return s && s.videoWidth >= clean.width ? s : null;
  }, { timeout: 30000, what: 'full layer again' });
  const fullMs = Date.now() - tr;
  const back = await windowStats(guest.page, hp, 4000);
  console.log(`  released: ${fmt(back)} (resumed after ${resumeMs} ms, full layer after ${fullMs} ms)`);
  assert.ok(back.fps >= 15 && back.width >= clean.width, 'full video again');
  // Bound from the spec (11.4: recover after 10 good seconds): the previous layer is back within 10 s.
  assert.ok(fullMs <= 10000, `previous layer back within 10 s of the release (${fullMs} ms)`);
  // Stretch goal set by the project coordinator (not the owner, not the spec): within 5 s. Measured and
  // printed every run, not asserted; the owner decides whether it becomes a requirement.
  console.log(`  stretch goal (full layer within 5 s of the release): ${fullMs <= 5000 ? 'met' : 'missed'} (${fullMs} ms)`);
});

test('green-room check (spec 15): good on a clean path, weak at 300 ms round trip', async () => {
  const host = await person('host');
  const link = await C.hostStart(host, server);
  const verdict = async (name, impair) => {
    const g = await person(name);
    await g.page.goto(link);
    await waitFor(async () => (await C.phase(g.page)) === 'green_room', { what: `${name} green room` });
    const pid = await Mx.pidOf(g.page);
    if (impair) await Mx.post(server.url + '/debug/impair', { pid, up: { delayMs: 150 }, down: { delayMs: 150 } });
    const t0 = Date.now();
    const v = await waitFor(async () => {
      const c = await g.page.evaluate(() => window.__wtgCall.check());
      return c && c !== 'running' ? c : null;
    }, { timeout: 20000, what: `${name} check verdict` });
    const text = await C.text(g.page, '.s-check');
    console.log(`  ${name}: ${v} after ${Date.now() - t0} ms ("${text}")`);
    await g.ctx.close();
    return v;
  };
  assert.equal(await verdict('clean', false), 'good');
  assert.equal(await verdict('slow', true), 'weak');
});

test('synced slide video (spec 13, M5): a late joiner plays the slide video within 100 ms of the host', async () => {
  const host = await person('host'), first = await person('first'), guest = await person('guest');
  const link = await C.hostStart(host, server);
  await C.guestJoin(host, first, link, 'Lena');
  await host.page.keyboard.press('b');
  await C.inSync(host, [first]);
  await host.page.keyboard.press('1'); await host.page.keyboard.press('1'); await host.page.keyboard.press('Enter');
  let s = await C.inSync(host, [first]);
  assert.deepStrictEqual([s.i, s.mode], [10, 'deck'], `on the video slide (${JSON.stringify(s)})`);
  // A second guest comes in while the video has been running for a while.
  await sleep(3000);
  await C.guestJoin(host, guest, link, 'Max');
  s = await C.inSync(host, [first, guest]);
  assert.deepStrictEqual([s.i, s.mode], [10, 'deck'], 'the late joiner is on the video slide');
  const pos = page => page.evaluate(() => {
    const v = document.querySelector('.slide.cur video');
    return v && { now: Date.now(), t: v.currentTime, d: v.duration, playing: !v.paused && v.readyState >= 3 };
  });
  await waitFor(async () => (await pos(host.page))?.playing && (await pos(guest.page))?.playing, { timeout: 10000, what: 'videos playing' });
  const diffs = [];
  for (let k = 0; k < 8; k++) {
    await sleep(700);
    const [h, g] = await Promise.all([pos(host.page), pos(guest.page)]);
    // Host position at the guest's sample time, then the shortest distance around the loop.
    let d = Math.abs(((h.t + (g.now - h.now) / 1000) - g.t) % h.d);
    d = Math.min(d, h.d - d);
    diffs.push(Math.round(d * 1000));
  }
  diffs.sort((a, b) => a - b);
  console.log(`  host-guest video offset ms (sorted): ${diffs.join(', ')}`);
  assert.ok(diffs[diffs.length - 1] <= 100, `slide video in sync within 100 ms (${diffs.join(', ')})`);
});

test('1080p in a call of two (spec 9.4, HD mode): on with room to spare, 720p when a third joins or at 1 Mbit/s', async () => {
  // A large screen (1920x1080 at 2x): the Face to Face tile is taller than 720p covers. The guest runs in
  // a second browser: contexts of one browser share its test camera, which then delivers one resolution
  // to both (seen: one side's switch to 1080p kept both at 720p).
  const big = { viewport: { width: 1920, height: 1080 }, scale: 2 };
  const second = await launch();
  extra.push(second);
  await hdCall(big, second);
});

async function hdCall(big, second) {
  const host = await person('host', big);
  const guest = await C.participant(second, 'guest', big);
  open.push(guest);
  const link = await C.hostStart(host, server);
  await C.guestJoin(host, guest, link, 'Lena');
  const [hp, gp] = [await Mx.pidOf(host.page), await Mx.pidOf(guest.page)];
  await Mx.receives(guest.page, hp);
  await Mx.receives(host.page, gp);
  // Face to Face: big tiles, the top layer is wanted.
  await waitFor(async () => (await C.state(guest.page)).mode === 'f2f' || null, { timeout: 5000, what: 'f2f' }).catch(() => {});
  const t0 = Date.now();
  const tall = async (page, pid, min) => {
    const s = await Mx.fromPid(page, pid);
    return s && s.videoHeight >= min ? s : null;
  };
  /** Height, frame rate and bitrate `page` receives from `pid` over `ms`. */
  const rx = async (page, pid, ms) => {
    const a = await Mx.fromPid(page, pid);
    await sleep(ms);
    const b = await Mx.fromPid(page, pid);
    return { h: b.videoHeight, w: b.videoWidth, fps: (b.videoFrames - a.videoFrames) / (ms / 1000), kbps: Math.round((b.videoBytes - a.videoBytes) * 8 / ms) };
  };
  const f = s => `${s.w}x${s.h}, ${s.fps.toFixed(1)} fps, ${s.kbps} kbit/s`;
  // Both directions reach 1080p (after 15 good seconds and a short probe).
  await waitFor(() => tall(guest.page, hp, 1080), { timeout: 45000, interval: 500, what: 'guest receives 1080p' }).catch(async e => {
    const [g, h] = [await Mx.fromPid(guest.page, hp), await sending(host.page)];
    const raw = await host.page.evaluate(async () => (await window.__wtgCall.stats()).filter(r => r.type === 'outbound-rtp' && r.kind === 'video').map(r => [r.rid, r.frameWidth, r.frameHeight, r.qualityLimitationReason, r.targetBitrate]));
    throw new Error(`${e.message}; guest gets ${g?.videoWidth}x${g?.videoHeight}; host sends ${fmtLayers(h)} ${JSON.stringify(raw)}; host HD ${await host.page.evaluate(() => window.__wtgCall.peer().hd)}`);
  });
  await waitFor(() => tall(host.page, gp, 1080), { timeout: 15000, interval: 500, what: 'host receives 1080p' });
  const onMs = Date.now() - t0;
  await sleep(2000);
  const [g1, h1] = await Promise.all([rx(guest.page, hp, 5000), rx(host.page, gp, 5000)]);
  console.log(`  HD after ${onMs} ms: guest gets ${f(g1)}; host gets ${f(h1)}; host sends ${fmtLayers(await sending(host.page))}`);
  assert.ok(g1.h >= 1080 && h1.h >= 1080 && g1.fps >= 15 && h1.fps >= 15, 'both receive 1080p video');

  // A third participant: back to 720p for everyone.
  const third = await person('third', big);
  const t3 = Date.now();
  await C.guestJoin(host, third, link, 'Max');
  await waitFor(async () => {
    const [a, b] = await Promise.all([Mx.fromPid(guest.page, hp), Mx.fromPid(host.page, gp)]);
    return a && b && a.videoHeight > 0 && a.videoHeight <= 720 && b.videoHeight > 0 && b.videoHeight <= 720 || null;
  }, { timeout: 15000, interval: 500, what: '720p with three' });
  const threeMs = Date.now() - t3;
  // Three browsers decode at once on the test machine: the frame rate is lower than in the call of two.
  await sleep(2000);
  const g3 = await rx(guest.page, hp, 4000);
  console.log(`  third joined: 720p after ${threeMs} ms (from the join click); guest gets ${f(g3)}; host sends ${fmtLayers(await sending(host.page))}`);
  assert.ok(g3.h > 0 && g3.h <= 720 && g3.fps >= 5, `video continues at 720p (${f(g3)})`);

  // The third leaves: HD again; then the guest's downlink is capped at 1 Mbit/s: back down.
  await third.page.evaluate(() => { const b = document.querySelector('#b-call'); b.click(); b.click(); });
  await C.waitPhase(third.page, 'ended');
  await third.ctx.close();
  open.splice(open.indexOf(third), 1);
  await waitFor(() => tall(guest.page, hp, 1080), { timeout: 45000, interval: 500, what: 'HD again with two' });
  await Mx.post(server.url + '/debug/impair', { pid: gp, down: { rateKbps: 1000 } });
  const tc = Date.now();
  await waitFor(async () => {
    const s = await Mx.fromPid(guest.page, hp);
    return s && s.videoHeight > 0 && s.videoHeight <= 720 || null;
  }, { timeout: 15000, interval: 500, what: '720p or less at 1 Mbit/s' });
  const capMs = Date.now() - tc;
  await sleep(3000);
  const [gc, hs] = await Promise.all([rx(guest.page, hp, 4000), sending(host.page)]);
  const hd = await host.page.evaluate(() => window.__wtgCall.peer().hd);
  console.log(`  1 Mbit/s: down after ${capMs} ms; guest gets ${f(gc)}; host sends ${fmtLayers(hs)}; host HD ${hd}`);
  assert.ok(gc.h <= 720 && gc.fps > 2, 'video continues below 1080p');
  assert.equal(hd, false, 'the host captures at 720p again');
  await Mx.post(server.url + '/debug/impair', { pid: gp, up: {}, down: {} });
}
