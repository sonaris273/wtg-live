// M3 acceptance, recovery (spec 17, 18): scenario 7 (media blackholed 5 s) and scenario 8 (server
// restarted mid-call), with the times measured against spec 3.3.
'use strict';
const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert');
const { startServer, launch, waitFor, sleep } = require('./lib/harness.cjs');
const C = require('./lib/call.cjs');
const Mx = require('./lib/media.cjs');

let browser, server;
const open = [];
async function person(name, opts) { const p = await C.participant(browser, name, opts); open.push(p); return p; }

before(async () => { [server, browser] = await Promise.all([startServer(), launch()]); });
afterEach(async t => {
  if (t.passed === false || process.env.WTG_E2E_LOGS) {
    for (const p of open) console.log(p.logs.slice(-30).join('\n'));
    console.log(server.logs().split('\n').slice(-80).join('\n'));
  }
  const bad = C.unexpectedWarnings(open);
  for (const p of open.splice(0)) await p.ctx.close().catch(() => {});
  if (bad.length) throw new Error(`unexpected client warnings:\n${bad.join('\n')}`);
});
after(async () => { await browser?.close(); await server?.stop(); });

/**
 * Time until `page` receives fresh media from `pid` again: audio packets (default) or decoded video
 * frames (`video`), polled every 50 ms from the call on.
 */
async function flowing(page, pid, { timeout = 20000, video = false } = {}) {
  const t0 = Date.now();
  const key = video ? 'videoFrames' : 'audioPackets';
  let a = await Mx.fromPid(page, pid).catch(() => null);
  for (;;) {
    await sleep(50);
    const b = await Mx.fromPid(page, pid).catch(() => null);
    if (a && b && b[key] > a[key] + 1) return Date.now() - t0;
    a = b;
    if (Date.now() - t0 > timeout) throw new Error(`${key} from ${pid} did not return within ${timeout} ms`);
  }
}

test('scenario 7: media blackholed 5 s, media returns within 2 s', async () => {
  const host = await person('host'), guest = await person('guest');
  const link = await C.hostStart(host, server);
  await C.guestJoin(host, guest, link, 'Lena');
  const [hp, gp] = [await Mx.pidOf(host.page), await Mx.pidOf(guest.page)];
  await Mx.receives(guest.page, hp);
  await Mx.receives(host.page, gp);
  await Mx.post(server.url + '/debug/impair', { pid: gp, up: { blackhole: true }, down: { blackhole: true } });
  await sleep(500);
  const x1 = await Mx.fromPid(guest.page, hp);
  await sleep(2000);
  const x2 = await Mx.fromPid(guest.page, hp);
  assert.ok(x2.audioPackets - x1.audioPackets <= 2, `the blackhole really cuts media (${x1.audioPackets} -> ${x2.audioPackets})`);
  await sleep(2500);
  const during = await C.view(guest.page);
  console.log(`  during the outage: media ${during.media}, banner ${during.banner}`);
  await Mx.post(server.url + '/debug/impair', { pid: gp, up: {}, down: {} });
  const [tg, th, vg, vh] = await Promise.all([
    flowing(guest.page, hp), flowing(host.page, gp), flowing(guest.page, hp, { video: true }), flowing(host.page, gp, { video: true }),
  ]);
  console.log(`  media back after the network returned: guest receives audio in ${tg} ms, video in ${vg} ms; host receives audio in ${th} ms, video in ${vh} ms`);
  const d = await guest.page.evaluate(() => window.__wtgCall.peer());
  console.log(`  transport: ${JSON.stringify({ gen: d.gen, creates: d.counters.creates, state: d.state })}`);
  assert.ok(Math.max(tg, th) <= 2000, `call resumes within 2 s of the network returning (${tg} / ${th} ms)`);
  assert.ok(Math.max(vg, vh) <= 2000, `video resumes within 2 s of the network returning (${vg} / ${vh} ms)`);
  assert.strictEqual((await C.view(guest.page)).phase, 'in_call');
  await Mx.receives(guest.page, hp, { what: 'video after the outage' });
});

test('scenario 8: server restarted mid-call, everyone back within 5 s', async () => {
  const host = await person('host'), g1 = await person('g1'), g2 = await person('g2');
  const link = await C.hostStart(host, server);
  await C.guestJoin(host, g1, link, 'Lena');
  await C.guestJoin(host, g2, link, 'Max');
  await host.page.keyboard.press('b');
  await C.inSync(host, [g1, g2]);
  await host.page.keyboard.press('3'); await host.page.keyboard.press('Enter');
  const slide = await C.inSync(host, [g1, g2]);
  const all = [host, g1, g2];
  const pids = new Map();
  for (const p of all) pids.set(p, await Mx.pidOf(p.page));
  for (const a of all) for (const b of all) if (a !== b) await Mx.receives(a.page, pids.get(b), { video: false });
  const t0 = Date.now();
  await server.restart('SIGTERM');
  const restartMs = Date.now() - t0;
  // Everyone receives everyone again; no knock, no user action.
  const times = await Promise.all(all.flatMap(a => all.filter(b => b !== a).map(async b => {
    await waitFor(async () => (await C.phase(a.page)) === 'in_call', { timeout: 20000, what: `${a.name} in call` });
    const pid = await Mx.pidOf(b.page);
    await waitFor(async () => { const s = await Mx.fromPid(a.page, pid); return s && s.audioPackets > 5; }, { timeout: 20000, interval: 50, what: `${b.name} at ${a.name}` });
    return Date.now() - t0;
  })));
  const worst = Math.max(...times) - restartMs;
  console.log(`  server down and up again in ${restartMs} ms; all media back ${Math.max(...times)} ms after the stop (${worst} ms after the new process was up)`);
  assert.ok(worst <= 5000, `rooms re-formed within 5 s (${worst} ms)`);
  const s = await C.inSync(host, [g1, g2]);
  assert.deepStrictEqual([s.i, s.mode], [slide.i, slide.mode], 'presentation state restored');
  assert.deepStrictEqual(await C.rosterNames(g2.page), ['Lena', 'Max', 'Tim']);
  assert.strictEqual(await host.page.evaluate(() => document.querySelectorAll('#knock .kn[data-id]').length), 0, 'nobody knocks again');
});

test('scenario 7b: longer outage (15 s): ICE restart or rebuild, media returns', async () => {
  const host = await person('host'), guest = await person('guest');
  const link = await C.hostStart(host, server);
  await C.guestJoin(host, guest, link, 'Lena');
  const [hp, gp] = [await Mx.pidOf(host.page), await Mx.pidOf(guest.page)];
  await Mx.receives(guest.page, hp);
  await Mx.post(server.url + '/debug/impair', { pid: gp, up: { blackhole: true }, down: { blackhole: true } });
  const seen = new Set();
  const t0 = Date.now();
  while (Date.now() - t0 < 15000) { const v = await C.view(guest.page); seen.add(`${v.media}/${v.banner}`); await sleep(250); }
  console.log(`  states during the outage: ${[...seen].join(', ')}`);
  await Mx.post(server.url + '/debug/impair', { pid: gp, up: {}, down: {} });
  const [tg, th, vg, vh] = await Promise.all([
    flowing(guest.page, hp), flowing(host.page, gp), flowing(guest.page, hp, { video: true }), flowing(host.page, gp, { video: true }),
  ]);
  const d = await guest.page.evaluate(() => window.__wtgCall.peer());
  console.log(`  media back: audio guest ${tg} ms, host ${th} ms; video guest ${vg} ms, host ${vh} ms; transport ${JSON.stringify({ gen: d.gen, creates: d.counters.creates })}`);
  assert.ok(Math.max(tg, th) <= 2000, `audio resumes within 2 s of the network returning (${tg} / ${th} ms)`);
  // No spec target for an outage this long; 5 s is this test's bound for video.
  assert.ok(Math.max(vg, vh) <= 5000, `video resumes within 5 s of the network returning (${vg} / ${vh} ms)`);
  assert.ok(d.gen > 1 || d.counters.creates > 1, 'the engine restarted ICE or rebuilt the transport');
  await Mx.receives(host.page, gp, { what: 'video after the long outage' });
});
