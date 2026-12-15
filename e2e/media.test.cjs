// M2 acceptance (spec 17, 18): media through the SFU in real Chromium with fake camera and
// microphone. Scenarios 1, 3 and 11; join time and server forwarding delay are measured and printed.
'use strict';
const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { startServer, launch, waitFor, sleep, SCRATCH } = require('./lib/harness.cjs');
const C = require('./lib/call.cjs');
const Mx = require('./lib/media.cjs');

let browser, server;
const open = [];
const joins = [];
async function person(name, opts) { const p = await C.participant(browser, name, opts); open.push(p); return p; }

before(async () => {
  [server, browser] = await Promise.all([startServer(), launch()]);
});
afterEach(async t => {
  if (t.passed === false || process.env.WTG_E2E_LOGS) {
    for (const p of open) console.log(p.logs.slice(-30).join('\n'));
    console.log(server.logs().split('\n').slice(-60).join('\n'));
  }
  const bad = C.unexpectedWarnings(open);
  for (const p of open.splice(0)) await p.ctx.close().catch(() => {});
  if (bad.length) throw new Error(`unexpected client warnings:\n${bad.join('\n')}`);
});
after(async () => {
  const out = path.join(SCRATCH, 'measurements.json');
  const m = await Mx.metrics(server.url).catch(() => new Map());
  const q = k => m.get(`wtg_sfu_forward_seconds{quantile="${k}"}`);
  const res = {
    joinMs: joins.map(j => j.joinMs), fromJoinedMs: joins.map(j => j.fromJoinedMs),
    forwardP50ms: q('0.5') * 1000, forwardP99ms: q('0.99') * 1000, forwardCount: m.get('wtg_sfu_forward_seconds_count'),
  };
  fs.writeFileSync(out, JSON.stringify(res, null, 2));
  console.log('measurements:', JSON.stringify(res));
  await browser?.close(); await server?.stop();
});

async function recordJoin(p) {
  const d = await waitFor(() => p.page.evaluate(() => { const x = window.__wtgCall.peer(); return x.joinMs !== null && x; }), { what: 'join time' });
  joins.push({ joinMs: d.joinMs, fromJoinedMs: d.fromJoinedMs });
  return d;
}

test('scenario 1: host starts, guest is admitted, both receive audio and video; join time', async () => {
  const host = await person('host'), guest = await person('guest');
  const link = await C.hostStart(host, server);
  await C.guestJoin(host, guest, link, 'Lena');
  const [hp, gp] = [await Mx.pidOf(host.page), await Mx.pidOf(guest.page)];
  const h = await Mx.receives(host.page, gp, { what: 'at host' });
  const g = await Mx.receives(guest.page, hp, { what: 'at guest' });
  console.log(`  host receives guest: ${JSON.stringify(h)}\n  guest receives host: ${JSON.stringify(g)}`);
  await waitFor(() => Mx.tileShowsVideo(host.page, gp), { what: 'guest video on the host tile' });
  await waitFor(() => Mx.tileShowsVideo(guest.page, hp), { what: 'host video on the guest tile' });
  // The audio of a slot and its video are in one stream (lip sync, spec 9.2).
  const kinds = await host.page.evaluate(p => { const a = document.querySelector(`audio[data-pid="${p}"]`); return a && a.srcObject ? a.srcObject.getTracks().map(t => t.kind).sort() : []; }, gp);
  assert.deepStrictEqual(kinds, ['audio', 'video'], 'one stream per slot');
  const d = await recordJoin(guest);
  console.log(`  join: "Jetzt beitreten" -> first remote audio ${d.joinMs} ms (from admission ${d.fromJoinedMs} ms)`);
  assert.ok(d.joinMs <= 2500, `join within p95 target (${d.joinMs} ms)`);
});

test('metrics: join time, candidate type, layers, estimate and keyframe requests are exported (spec 15)', async () => {
  const host = await person('host'), guest = await person('guest');
  const link = await C.hostStart(host, server);
  await C.guestJoin(host, guest, link, 'Lena');
  const gp = await Mx.pidOf(guest.page);
  await Mx.receives(host.page, gp, { what: 'at host' });
  // Clients send a stats sample every 5 s; the first one carries the join time.
  const m = await waitFor(async () => {
    const m = await Mx.metrics(server.url);
    return (m.get('wtg_join_seconds_count') ?? 0) >= 1 && (m.get('wtg_client_samples_total{candidate="direct"}') ?? 0) >= 2 && m;
  }, { what: 'join time and candidate samples in /metrics', timeout: 20000, interval: 500 });
  const has = prefix => [...m.keys()].some(k => k.startsWith(prefix) && m.get(k) > 0);
  for (const k of ['wtg_layer_samples_total{layer=', 'wtg_client_estimate_kbps_count{dir="down"}', 'wtg_client_rtt_seconds_count',
    'wtg_client_bitrate_kbps_count{dir="up"}', 'wtg_keyframe_requests_total', 'wtg_rooms', 'wtg_participants']) {
    assert.ok(has(k), `metric ${k}`);
  }
  // Presenter overlay (Shift+D): one row for the guest with round trip, layer and the server's estimate.
  await host.page.keyboard.press('Shift+D');
  const row = await waitFor(() => host.page.evaluate(() => {
    const o = document.querySelector('#overlay');
    if (!o || o.hidden) return null;
    const cells = [...o.querySelectorAll('tr')].slice(1).map(tr => [...tr.children].map(td => td.textContent));
    return cells.find(c => c[0] === 'Lena' && /kbit\/s/.test(c[5]) && /^(q|h|f)/.test(c[6])) ?? null;
  }), { what: 'overlay row for the guest with estimate and layer', timeout: 15000, interval: 500 });
  console.log(`  overlay row: ${JSON.stringify(row)}`);
  console.log(`  join histogram count ${m.get('wtg_join_seconds_count')}, sum ${m.get('wtg_join_seconds_sum')} s; layers ${[...m.keys()].filter(k => k.startsWith('wtg_layer_samples_total')).map(k => `${k.slice(24)}=${m.get(k)}`).join(' ')}`);
});

test('scenario 3: three and four participants, slot map correct, everyone receives everyone', async () => {
  const host = await person('host'), g1 = await person('g1'), g2 = await person('g2'), g3 = await person('g3');
  const link = await C.hostStart(host, server);
  await C.guestJoin(host, g1, link, 'Lena');
  await C.guestJoin(host, g2, link, 'Max');
  const all3 = [host, g1, g2];
  const pids = new Map();
  for (const p of all3) pids.set(p, await Mx.pidOf(p.page));
  for (const a of all3) for (const b of all3) if (a !== b) await Mx.receives(a.page, pids.get(b), { what: `${b.name} at ${a.name}` });
  await recordJoin(g2);
  // The fourth joins.
  await C.guestJoin(host, g3, link, 'Ida');
  const all = [...all3, g3];
  pids.set(g3, await Mx.pidOf(g3.page));
  for (const a of all) {
    // Slot map: exactly the three others, each on its own slot.
    const map = await a.page.evaluate(() => window.__wtgCall.peer().map);
    const others = all.filter(b => b !== a).map(b => pids.get(b)).sort();
    assert.deepStrictEqual(map.map(([, p]) => p).sort(), others, `${a.name} slot map`);
    assert.strictEqual(new Set(map.map(([s]) => s)).size, 3, `${a.name}: distinct slots`);
    for (const b of all) if (a !== b) await Mx.receives(a.page, pids.get(b), { what: `${b.name} at ${a.name}` });
  }
  await recordJoin(g3);
  // A participant leaves: the others' slot maps shrink, media of the rest keeps flowing.
  await g1.page.evaluate(() => { const b = document.querySelector('#b-call'); b.click(); b.click(); });
  await C.waitPhase(g1.page, 'ended');
  for (const a of [host, g2, g3]) {
    await waitFor(async () => (await a.page.evaluate(() => window.__wtgCall.peer().map)).every(([, p]) => p !== pids.get(g1)), { what: `${a.name}: slot of the leaver freed` });
  }
  await Mx.receives(g2.page, pids.get(g3), { what: 'after a leave' });
});

test('scenario 11: microphone and camera toggles, device switch, join without devices', async () => {
  const host = await person('host'), guest = await person('guest'), bare = await person('bare');
  const link = await C.hostStart(host, server);
  await C.guestJoin(host, guest, link, 'Lena');
  const [hp, gp] = [await Mx.pidOf(host.page), await Mx.pidOf(guest.page)];
  await Mx.receives(guest.page, hp);

  // Microphone off at the host: the guest sees the muted badge and no more audio energy arrives.
  await host.page.keyboard.press('m');
  await waitFor(async () => (await C.view(guest.page)).roster.find(m => m.pid === hp)?.mic === false, { what: 'mic off in roster' });
  await waitFor(() => guest.page.evaluate(p => document.querySelector(`#f2f .pc[data-pid="${p}"]`)?.classList.contains('micoff'), hp), { what: 'mute badge' });
  await sleep(600);
  const e1 = (await Mx.fromPid(guest.page, hp)).audioEnergy;
  await sleep(1500);
  const e2 = (await Mx.fromPid(guest.page, hp)).audioEnergy;
  assert.ok(e2 - e1 < 0.001, `no audio energy while muted (${e2 - e1})`);
  await host.page.keyboard.press('m');
  await waitFor(async () => (await Mx.fromPid(guest.page, hp)).audioEnergy > e2 + 0.001, { what: 'audio energy after unmute' });

  // Camera off and on at the guest (no renegotiation).
  const gen0 = (await guest.page.evaluate(() => window.__wtgCall.peer())).gen;
  await guest.page.keyboard.press('k');
  await waitFor(async () => (await C.view(host.page)).roster.find(m => m.pid === gp)?.cam === false, { what: 'cam off in roster' });
  await waitFor(() => host.page.evaluate(p => document.querySelector(`#f2f .pc[data-pid="${p}"]`)?.classList.contains('camoff'), gp), { what: 'camoff tile' });
  await guest.page.keyboard.press('k');
  await waitFor(async () => (await C.view(host.page)).roster.find(m => m.pid === gp)?.cam === true, { what: 'cam on in roster' });
  await Mx.receives(host.page, gp, { what: 'after camera on' });

  // Device switch: pick another microphone/camera in the setup panel; tracks are swapped in place.
  const devs = await guest.page.evaluate(async () => (await navigator.mediaDevices.enumerateDevices()).map(d => ({ kind: d.kind, id: d.deviceId, label: d.label })));
  const mics = devs.filter(d => d.kind === 'audioinput'), camsList = devs.filter(d => d.kind === 'videoinput');
  console.log(`  fake devices: ${mics.length} microphones, ${camsList.length} cameras`);
  const before = await Mx.fromPid(host.page, gp);
  const target = mics[mics.length - 1];
  await guest.page.evaluate(id => { const s = document.querySelector('#smic'); s.value = id; s.dispatchEvent(new Event('change')); }, target.id);
  await waitFor(() => guest.page.evaluate(id => document.querySelector('#smic').value === id, target.id), { what: 'switch applied' });
  await sleep(1500);
  const after = await Mx.fromPid(host.page, gp);
  assert.ok(after.audioPackets > before.audioPackets + 40, 'audio continues after the device switch');
  assert.ok(after.videoFrames > before.videoFrames + 10, 'video continues after the device switch');
  assert.strictEqual((await guest.page.evaluate(() => window.__wtgCall.peer())).gen, gen0, 'no renegotiation for toggles and device switch');

  // Join without devices: "Ohne Kamera beitreten".
  await bare.page.goto(link);
  await C.waitPhase(bare.page, 'green_room');
  await bare.page.evaluate(n => { document.querySelector('#sname').value = n; }, 'Ohne');
  await C.click(bare.page, '#salt');
  await C.answerKnock(host, 'Ohne');
  await C.waitPhase(bare.page, 'in_call');
  const bp = await Mx.pidOf(bare.page);
  await Mx.receives(bare.page, hp, { what: 'host at the device-less guest' });
  const v = await C.view(host.page);
  const m = v.roster.find(x => x.pid === bp);
  assert.ok(m && m.cam === false && m.mic === false, 'shown without camera and microphone');
  await waitFor(() => host.page.evaluate(p => document.querySelector(`#f2f .pc[data-pid="${p}"]`)?.classList.contains('camoff'), bp), { what: 'avatar tile' });
});

test('scenario 6 (media part): control socket killed, media keeps flowing', async () => {
  const host = await person('host'), guest = await person('guest');
  const link = await C.hostStart(host, server);
  await C.guestJoin(host, guest, link, 'Lena');
  const [hp, gp] = [await Mx.pidOf(host.page), await Mx.pidOf(guest.page)];
  await Mx.receives(host.page, gp);
  // Block the guest's reconnects for 3 s so the outage is real, then drop its socket.
  await guest.page.evaluate(() => {
    const WS = window.WebSocket; window.__blockWs = true;
    window.WebSocket = function (u) { if (window.__blockWs) throw new Error('blocked'); return new WS(u); };
    window.WebSocket.prototype = WS.prototype; window.WebSocket.OPEN = WS.OPEN;
    window.__wtgCall.dropSocket();
  });
  const a = await Mx.fromPid(guest.page, hp), b = await Mx.fromPid(host.page, gp);
  await sleep(3000);
  const a2 = await Mx.fromPid(guest.page, hp), b2 = await Mx.fromPid(host.page, gp);
  assert.notStrictEqual((await C.view(guest.page)).phase, 'in_call', 'control is really down');
  assert.ok(a2.audioPackets > a.audioPackets + 100 && a2.videoFrames > a.videoFrames + 30, `guest keeps receiving during the outage (${a.audioPackets}->${a2.audioPackets}, ${a.videoFrames}->${a2.videoFrames})`);
  assert.ok(b2.audioPackets > b.audioPackets + 100 && b2.videoFrames > b.videoFrames + 30, 'host keeps receiving from the guest during the outage');
  await guest.page.evaluate(() => { window.__blockWs = false; });
  await C.waitPhase(guest.page, 'in_call', 20000);
  await Mx.receives(guest.page, hp, { what: 'after control resumed' });
  assert.strictEqual((await guest.page.evaluate(() => window.__wtgCall.peer())).counters.creates, 1, 'same transport, no rebuild');
});
