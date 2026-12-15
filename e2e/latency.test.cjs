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
