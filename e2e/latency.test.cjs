// M3 acceptance, scenario 12 (spec 17): latency. Glass to glass from a time code rendered into the
// sender's camera and read back from each displayed frame; mouth to ear from clicks on the wall-clock
// second detected in the received audio; the audio jitter buffer delay from getStats. Targets: spec 3.3.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert');
const { startServer, launch, sleep, SCRATCH } = require('./lib/harness.cjs');
const C = require('./lib/call.cjs');
const Mx = require('./lib/media.cjs');
const L = require('./lib/latency.cjs');

let browser, server;
const open = [];
async function person(name, opts) { const p = await C.participant(browser, name, opts); open.push(p); return p; }

before(async () => { [server, browser] = await Promise.all([startServer(), launch()]); });
afterEach(async t => {
  if (t.passed === false || process.env.WTG_E2E_LOGS) {
    for (const p of open) console.log(p.logs.slice(-30).join('\n'));
    console.log(server.logs().split('\n').slice(-60).join('\n'));
  }
  const bad = C.unexpectedWarnings(open);
  for (const p of open.splice(0)) await p.ctx.close().catch(() => {});
  if (bad.length) throw new Error(`unexpected client warnings:\n${bad.join('\n')}`);
});
after(async () => { await browser?.close(); await server?.stop(); });

const f = x => (Number.isFinite(x) ? Math.round(x) : 'n/a');

test('scenario 12: glass-to-glass video and mouth-to-ear audio latency within targets', async () => {
  const host = await person('host', { init: L.senderInit }), guest = await person('guest', { init: L.senderInit });
  const link = await C.hostStart(host, server);
  await C.guestJoin(host, guest, link, 'Lena');
  const [hp, gp] = [await Mx.pidOf(host.page), await Mx.pidOf(guest.page)];
  await Mx.receives(guest.page, hp);
  await Mx.receives(host.page, gp);
  await sleep(3000);
  await L.startReading(guest.page, hp);
  await L.startReading(host.page, gp);
  const res = {};
  // Loopback first, then a regional path: 15 ms (+/- 5 ms jitter) each way on every leg, i.e. about 60 ms
  // round trip between the two browsers through the server.
  for (const [phase, rule] of [['loopback', null], ['regional', { delayMs: 15, jitterMs: 5 }]]) {
    if (rule) {
      for (const pid of [hp, gp]) await Mx.post(server.url + '/debug/impair', { pid, up: rule, down: rule });
      await sleep(3000);
    }
    for (const page of [host.page, guest.page]) await page.evaluate(() => { window.__lat.g2g = []; window.__lat.m2e = []; window.__lat.bad = 0; });
    await sleep(15000);
    for (const [name, page, pid] of [['guest receives host', guest.page, hp], ['host receives guest', host.page, gp]]) {
      const r = await L.readings(page);
      const s = await Mx.fromPid(page, pid);
      const rtt = await page.evaluate(async () => {
        const st = await window.__wtgCall.stats();
        const pair = st.find(x => x.type === 'candidate-pair' && x.nominated && x.state === 'succeeded');
        return pair ? pair.currentRoundTripTime * 1000 : null;
      });
      const row = {
        frames: r.g2g.length, unreadable: r.bad, g2gP50: L.pct(r.g2g, 50), g2gP95: L.pct(r.g2g, 95),
        clicks: r.m2e.length, m2eP50: L.pct(r.m2e, 50), m2eP95: L.pct(r.m2e, 95), audioJitterBufferMs: s.jitterBufferMs, rttMs: rtt, width: s.videoWidth,
      };
      res[`${phase}: ${name}`] = row;
      console.log(`  ${phase}, ${name}: glass-to-glass p50 ${f(row.g2gP50)} ms, p95 ${f(row.g2gP95)} ms (${row.frames} frames, ${row.unreadable} unreadable, ${row.width}px); ` +
        `mouth-to-ear p50 ${f(row.m2eP50)} ms, p95 ${f(row.m2eP95)} ms (${row.clicks} clicks); audio jitter buffer ${f(row.audioJitterBufferMs)} ms; RTT to server ${f(rtt)} ms`);
    }
  }
  fs.mkdirSync(SCRATCH, { recursive: true });
  fs.writeFileSync(path.join(SCRATCH, 'latency.json'), JSON.stringify(res, null, 2));
  for (const [name, row] of Object.entries(res)) {
    assert.ok(row.frames >= 100, `${name}: enough frames read (${row.frames})`);
    assert.ok(row.clicks >= 8, `${name}: enough clicks heard (${row.clicks})`);
    assert.ok(row.g2gP50 <= 200 && row.g2gP95 <= 350, `${name}: glass-to-glass p50 ${f(row.g2gP50)} <= 200, p95 ${f(row.g2gP95)} <= 350`);
    assert.ok(row.m2eP50 <= 150 && row.m2eP95 <= 250, `${name}: mouth-to-ear p50 ${f(row.m2eP50)} <= 150, p95 ${f(row.m2eP95)} <= 250`);
  }
});

test('noise filter (spec 10.4): added mouth-to-ear delay under 30 ms, noise floor lowered', async () => {
  // The guest's microphone: clicks on the wall-clock second over steady broadband noise. Calls with the
  // stronger filter off and on, alternating; the host measures mouth to ear and the level between clicks.
  // Mouth to ear moves by up to ~30 ms from one call to the next (fresh jitter buffers and WebAudio
  // FIFOs), so each setting gets three calls and the medians are compared. With the filter on, the guest
  // page also measures the filter path alone: raw and filtered microphone side by side in one context.
  const noisy = () => { window.__latNoise = 0.04; };
  const filterOn = () => { localStorage.setItem('wtg-live-ns', 'true'); };
  const runs = { off: [], on: [] };
  const warnings = [];
  for (const on of [false, true, false, true, false, true]) {
    const host = await person('host', { init: L.senderInit });
    const guest = await person('guest', { init: on ? `(${noisy})();(${filterOn})();(${L.senderInit})()` : `(${noisy})();(${L.senderInit})()` });
    const link = await C.hostStart(host, server);
    await C.guestJoin(host, guest, link, 'Lena');
    const gp = await Mx.pidOf(guest.page);
    await Mx.receives(host.page, gp);
    await L.startReading(host.page, gp);
    if (on) await L.startTap(guest.page);
    // RNNoise learns the noise over a few seconds.
    await sleep(8000);
    await host.page.evaluate(() => { window.__lat.m2e = []; window.__lat.floor = []; });
    if (on) await guest.page.evaluate(() => { window.__tap.on = [[], []]; });
    await sleep(15000);
    const r = await L.readings(host.page);
    const state = await guest.page.evaluate(() => !!document.querySelector('#sns')?.checked && window.__wtgCall.ns());
    const tap = on ? await L.tapDelays(guest.page) : [];
    const run = { m2eP50: L.pct(r.m2e, 50), m2eP95: L.pct(r.m2e, 95), clicks: r.m2e.length, floor: L.pct(r.floor, 50), state, tapP50: L.pct(tap, 50), tapN: tap.length };
    runs[on ? 'on' : 'off'].push(run);
    console.log(`  filter ${on ? 'on ' : 'off'}: mouth-to-ear p50 ${f(run.m2eP50)} ms, p95 ${f(run.m2eP95)} ms (${run.clicks} clicks); ` +
      `noise floor ${(20 * Math.log10(run.floor)).toFixed(1)} dBFS (${r.floor.length} blocks); filter ${state}` +
      (on ? `; filter path alone ${tap.length ? tap.map(x => x.toFixed(1)).join('/') : 'n/a'} ms` : ''));
    warnings.push(...C.unexpectedWarnings([host, guest]));
    for (const p of open.splice(0)) await p.ctx.close().catch(() => {});
  }
  const med = xs => L.pct(xs, 50);
  const off = med(runs.off.map(x => x.m2eP50)), onM = med(runs.on.map(x => x.m2eP50));
  const added = onM - off;
  const reduction = 20 * Math.log10(med(runs.on.map(x => x.floor)) / med(runs.off.map(x => x.floor)));
  const path0 = med(runs.on.map(x => x.tapP50));
  console.log(`  noise filter: mouth-to-ear p50 median off ${f(off)} ms, on ${f(onM)} ms: added ${f(added)} ms ` +
    `(per call off ${runs.off.map(x => f(x.m2eP50)).join('/')}, on ${runs.on.map(x => f(x.m2eP50)).join('/')}); ` +
    `filter path alone ${path0.toFixed(1)} ms; noise floor ${reduction.toFixed(1)} dB`);
  fs.mkdirSync(SCRATCH, { recursive: true });
  fs.writeFileSync(path.join(SCRATCH, 'noise-filter.json'), JSON.stringify({ runs, added, path: path0, reduction }, null, 2));
  assert.deepStrictEqual(warnings, [], 'no unexpected client warnings');
  assert.ok(runs.on.every(x => x.state === 'on'), 'the toggle is on and the filter runs in the filtered calls');
  assert.ok(runs.off.every(x => x.state === false), 'the toggle is off in the other calls');
  assert.ok([...runs.off, ...runs.on].every(x => x.clicks >= 10), 'enough clicks heard');
  assert.ok(added < 30, `added mouth-to-ear delay under 30 ms (${f(added)} ms)`);
  assert.ok(path0 < 30, `the filter path alone adds under 30 ms (${path0.toFixed(1)} ms)`);
  assert.ok(reduction <= -10, `noise floor lowered by at least 10 dB (${reduction.toFixed(1)} dB)`);
});
