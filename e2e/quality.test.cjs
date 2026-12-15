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

/** A call of two on large screens (1920x1080 at 2x: the Face to Face tile is taller than 720p covers). The
 * guest runs in a second browser: contexts of one browser share its test camera, which then delivers one
 * resolution to both (seen: one side's switch to 1080p kept both at 720p). */
async function hdPair({ guestInit } = {}) {
  const big = { viewport: { width: 1920, height: 1080 }, scale: 2 };
  const second = await launch();
  extra.push(second);
  const host = await person('host', big);
  const guest = await C.participant(second, 'guest', { ...big, init: guestInit });
  open.push(guest);
  const link = await C.hostStart(host, server);
  await C.guestJoin(host, guest, link, 'Lena');
  const [hp, gp] = [await Mx.pidOf(host.page), await Mx.pidOf(guest.page)];
  await Mx.receives(guest.page, hp);
  await Mx.receives(host.page, gp);
  await waitFor(async () => (await C.state(guest.page)).mode === 'f2f' || null, { timeout: 5000, what: 'f2f' }).catch(() => {});
  return { big, host, guest, link, hp, gp, t0: Date.now(), guard0: guardLeft().length };
}
const heightIs = async (page, pid, ok) => { const s = await Mx.fromPid(page, pid); return s && s.videoHeight > 0 && ok(s.videoHeight) ? s : null; };
/** Height, frame rate and bitrate `page` receives from `pid` over `ms`. */
async function rxv(page, pid, ms) {
  const a = await Mx.fromPid(page, pid);
  await sleep(ms);
  const b = await Mx.fromPid(page, pid);
  return { h: b.videoHeight, w: b.videoWidth, fps: (b.videoFrames - a.videoFrames) / (ms / 1000), kbps: Math.round((b.videoBytes - a.videoBytes) * 8 / ms) };
}
const fv = s => `${s.w}x${s.h}, ${s.fps.toFixed(1)} fps, ${s.kbps} kbit/s`;
/** The 720p frame rates of both directions before HD (the guard's reference, measured here as well). */
async function base720(c) {
  await waitFor(async () => (await heightIs(c.guest.page, c.hp, h => h === 720)) && (await heightIs(c.host.page, c.gp, h => h === 720)),
    { timeout: 20000, interval: 500, what: '720p both ways' }).catch(async e => {
    const [g, h] = [await Mx.fromPid(c.guest.page, c.hp), await Mx.fromPid(c.host.page, c.gp)];
    throw new Error(`${e.message}: guest gets ${g?.videoWidth}x${g?.videoHeight}, host gets ${h?.videoWidth}x${h?.videoHeight}; modes ${(await C.state(c.host.page)).mode}/${(await C.state(c.guest.page)).mode}`);
  });
  await sleep(1000);
  // Up to 5 one-second windows; only windows at 720p at both ends count (HD can switch on meanwhile:
  // seen once, the reference was then taken in HD at 8 fps). At least 3 s are needed.
  const sum = { g: { f: 0, b: 0, w: 1280 }, h: { f: 0, b: 0, w: 1280 }, s: 0 };
  for (let k = 0; k < 5; k++) {
    const a = await Promise.all([Mx.fromPid(c.guest.page, c.hp), Mx.fromPid(c.host.page, c.gp)]);
    await sleep(1000);
    const b = await Promise.all([Mx.fromPid(c.guest.page, c.hp), Mx.fromPid(c.host.page, c.gp)]);
    if (![...a, ...b].every(s => s.videoHeight === 720)) break;
    sum.g.f += b[0].videoFrames - a[0].videoFrames; sum.g.b += b[0].videoBytes - a[0].videoBytes;
    sum.h.f += b[1].videoFrames - a[1].videoFrames; sum.h.b += b[1].videoBytes - a[1].videoBytes;
    sum.s += 1;
  }
  assert.ok(sum.s >= 3, `a 720p reference of at least 3 s before HD (got ${sum.s} s)`);
  const one = x => ({ w: 1280, h: 720, fps: x.f / sum.s, kbps: Math.round(x.b * 8 / (sum.s * 1000)) });
  const [g, h] = [one(sum.g), one(sum.h)];
  console.log(`  720p before HD (${sum.s} s): guest gets ${fv(g)}; host gets ${fv(h)}`);
  return { g: g.fps, h: h.fps };
}
const guardLeft = () => server.logs().split('\n').filter(l => l.includes('off for this call'));
const hdFlags = async c => Promise.all([c.host, c.guest].map(p => p.page.evaluate(() => window.__wtgCall.peer().hd)));
/** HD must not cost frame rate (deviation 25): at least 85 % of the 720p rate, as the server's guard. */
const BAR = 0.85;

test('1080p in a call of two (spec 9.4, HD mode): HD holds at the 720p frame rate or the guard takes it back; 720p with three or at 1 Mbit/s', async () => {
  const c = await hdPair();
  const { host, guest, hp, gp } = c;
  const base = await base720(c);
  await waitFor(() => heightIs(guest.page, hp, h => h >= 1080), { timeout: 45000, interval: 500, what: 'guest receives 1080p' });
  const onMs = Date.now() - c.t0;
  // The guard has judged by now: 4 s grace, 3 s of the top layer's frame rate, and a browser report
  // (every 5 s) taken wholly in HD.
  await sleep(16000);
  const [g1, h1] = await Promise.all([rxv(guest.page, hp, 5000), rxv(host.page, gp, 5000)]);
  const flags = await hdFlags(c);
  const left = guardLeft().slice(c.guard0);
  const held = flags.every(Boolean) && g1.h >= 1080 && h1.h >= 1080;
  console.log(`  HD after ${onMs} ms; 16 s later: ${held ? 'HD held' : left.length ? 'guard left HD' : 'HD left without the guard'}: ` +
    `guest gets ${fv(g1)} (720p: ${base.g.toFixed(1)} fps), host gets ${fv(h1)} (720p: ${base.h.toFixed(1)} fps); host sends ${fmtLayers(await sending(host.page))}`);
  if (held) {
    assert.ok(g1.fps >= base.g * BAR && h1.fps >= base.h * BAR, `HD at >= 85 % of the 720p frame rate (guest ${g1.fps.toFixed(1)}/${base.g.toFixed(1)}, host ${h1.fps.toFixed(1)}/${base.h.toFixed(1)})`);
  } else if (!left.length) {
    // Third outcome, seen in about 1 of 10 runs on loopback: the bandwidth rule (estimate under HD_LEAVE)
    // took HD back, not the guard. Known weakness, listed in STATUS: the estimate drifts down in HD
    // because less is sent than was probed. The call must then be at 720p and its 720p frame rate (or
    // back in HD at that rate after the 30 s retry), never in HD below the bar.
    let last = [g1, h1];
    const fine = ([g, h]) => g.h > 0 && h.h > 0 && g.fps >= base.g * BAR && h.fps >= base.h * BAR;
    if (!fine(last)) {
      await waitFor(async () => {
        last = await Promise.all([rxv(guest.page, hp, 2000), rxv(host.page, gp, 2000)]);
        return fine(last) || null;
      }, { timeout: 10000, interval: 0, what: 'frame rate back' }).catch(() => {});
    }
    console.log(`  HD left without the guard (bandwidth rule): guest gets ${fv(last[0])}, host gets ${fv(last[1])}; third-participant and 1 Mbit/s checks skipped in this run`);
    assert.ok(fine(last), `after HD was left without the guard: at the 720p frame rate (guest ${fv(last[0])} vs ${base.g.toFixed(1)}, host ${fv(last[1])} vs ${base.h.toFixed(1)})`);
    return;
  } else {
    // The guard took HD back: 720p at the earlier frame rate, and HD not tried again.
    // The guard watches all through HD, so it can leave during the sample above (seen: 20 s after the
    // switch, on a browser's report). The 720p rate must be back within 10 s of the sample, polled in
    // 2 s windows both ways; printed with the time since the guard's log line.
    const leftAt = Date.parse(JSON.parse(left[0].slice(left[0].indexOf('{'))).timestamp);
    let last = [g1, h1];
    const ok = ([g, h]) => g.h > 0 && g.h <= 720 && h.h > 0 && h.h <= 720 && g.fps >= base.g * BAR && h.fps >= base.h * BAR;
    if (!ok(last)) {
      await waitFor(async () => {
        last = await Promise.all([rxv(guest.page, hp, 2000), rxv(host.page, gp, 2000)]);
        return ok(last) || null;
      }, { timeout: 10000, interval: 0, what: '720p frame rate back' }).catch(() => {});
    }
    console.log(`  guard left HD ${Date.now() - leftAt} ms ago: guest gets ${fv(last[0])}, host gets ${fv(last[1])}`);
    assert.ok(ok(last), `720p at the 720p frame rate again (guest ${fv(last[0])} vs ${base.g.toFixed(1)}, host ${fv(last[1])} vs ${base.h.toFixed(1)})`);
    await sleep(35000);
    assert.deepStrictEqual(await hdFlags(c), [false, false], 'HD not tried again in this call');
    console.log('  guard left HD: third-participant and 1 Mbit/s checks need HD and are skipped in this run');
    return;
  }

  // A third participant: back to 720p for everyone.
  const third = await person('third', c.big);
  const t3 = Date.now();
  await C.guestJoin(host, third, c.link, 'Max');
  await waitFor(async () => (await heightIs(guest.page, hp, h => h <= 720)) && (await heightIs(host.page, gp, h => h <= 720)),
    { timeout: 15000, interval: 500, what: '720p with three' });
  const threeMs = Date.now() - t3;
  // Three browsers decode at once on the test machine: the frame rate is lower than in the call of two.
  await sleep(2000);
  const g3 = await rxv(guest.page, hp, 4000);
  console.log(`  third joined: 720p after ${threeMs} ms (from the join click); guest gets ${fv(g3)}; host sends ${fmtLayers(await sending(host.page))}`);
  assert.ok(g3.h > 0 && g3.h <= 720 && g3.fps >= 5, `video continues at 720p (${fv(g3)})`);

  // The third leaves: HD again; then the guest's downlink is capped at 1 Mbit/s: back down.
  await third.page.evaluate(() => { const b = document.querySelector('#b-call'); b.click(); b.click(); });
  await C.waitPhase(third.page, 'ended');
  await third.ctx.close();
  open.splice(open.indexOf(third), 1);
  await waitFor(() => heightIs(guest.page, hp, h => h >= 1080), { timeout: 45000, interval: 500, what: 'HD again with two' });
  await Mx.post(server.url + '/debug/impair', { pid: gp, down: { rateKbps: 1000 } });
  const tc = Date.now();
  await waitFor(() => heightIs(guest.page, hp, h => h <= 720), { timeout: 15000, interval: 500, what: '720p or less at 1 Mbit/s' });
  const capMs = Date.now() - tc;
  await sleep(3000);
  const [gc, hs] = await Promise.all([rxv(guest.page, hp, 4000), sending(host.page)]);
  const hd = await host.page.evaluate(() => window.__wtgCall.peer().hd);
  console.log(`  1 Mbit/s: down after ${capMs} ms; guest gets ${fv(gc)}; host sends ${fmtLayers(hs)}; host HD ${hd}`);
  assert.ok(gc.h <= 720 && gc.fps > 2, 'video continues below 1080p');
  assert.equal(hd, false, 'the host captures at 720p again');
  await Mx.post(server.url + '/debug/impair', { pid: gp, up: {}, down: {} });
});

test('1080p frame-rate guard (deviation 25): HD that costs frame rate is left, 720p rate back, no retry', async () => {
  // The guest's top layer is held to 8 fps while in HD (test hook): an encoder that cannot keep up.
  const c = await hdPair({ guestInit: () => { window.__wtgTestHdFps = 8; } });
  const { host, guest, hp, gp } = c;
  const base = await base720(c);
  await waitFor(() => heightIs(host.page, gp, h => h >= 1080), { timeout: 45000, interval: 250, what: 'host receives 1080p' });
  const tOn = Date.now();
  const slow = await rxv(host.page, gp, 2000);
  await waitFor(() => heightIs(host.page, gp, h => h <= 720), { timeout: 20000, interval: 250, what: 'back to 720p' });
  const offMs = Date.now() - tOn;
  const left = guardLeft().slice(c.guard0);
  // The 720p frame rate is back within 8 s of leaving.
  const tOff = Date.now();
  const back = await waitFor(async () => { const r = await rxv(host.page, gp, 2000); return r.fps >= base.h * BAR ? r : null; },
    { timeout: 8000, interval: 0, what: '720p frame rate back' });
  const backMs = Date.now() - tOff;
  console.log(`  HD at ${fv(slow)} (720p before: ${base.h.toFixed(1)} fps): left after ${offMs} ms; ${fv(back)} ${backMs} ms later; guard: ${left.length} line(s)`);
  assert.ok(left.length > 0, 'the guard left HD');
  assert.ok(offMs <= 12000, `HD left within 12 s (${offMs} ms)`);
  // waitFor's last 2 s sample may start just before its 8 s: the bound actually held is 10 s.
  assert.ok(backMs <= 10000, `720p frame rate back within 10 s of leaving (${backMs} ms)`);
  // No retry: HD_RETRY (30 s) plus a try would have come within 45 s.
  for (let k = 0; k < 45; k++) {
    await sleep(1000);
    assert.deepStrictEqual(await hdFlags(c), [false, false], `HD not tried again (${k + 1} s after)`);
  }
  const later = await rxv(host.page, gp, 3000);
  console.log(`  45 s later: still 720p, host gets ${fv(later)}`);
  assert.ok(later.h <= 720 && later.fps >= base.h * BAR, `720p at the earlier frame rate (${fv(later)} vs ${base.h.toFixed(1)})`);
});
