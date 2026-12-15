// M1 acceptance (spec 17, 18): control-plane scenarios 2, 4, 5, 6 and 13 in real Chromium against the
// real server, with media stubbed (the server runs without a media plane).
'use strict';
const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { startServer, launch, waitFor, sleep } = require('./lib/harness.cjs');
const C = require('./lib/call.cjs');
const { de } = require('./lib/de.cjs');

let browser, server;
const open = [];
async function person(name, opts) { const p = await C.participant(browser, name, opts); open.push(p); return p; }

before(async () => {
  [server, browser] = await Promise.all([startServer({ env: { WTG_MEDIA: '0' } }), launch()]);
});
afterEach(async t => {
  if (t.passed === false || process.env.WTG_E2E_LOGS) {
    for (const p of open) console.log(p.logs.slice(-40).join('\n'));
    console.log(server.logs().split('\n').slice(-60).join('\n'));
  }
  const bad = C.unexpectedWarnings(open);
  for (const p of open.splice(0)) await p.ctx.close().catch(() => {});
  if (bad.length) throw new Error(`unexpected client warnings:\n${bad.join('\n')}`);
});
after(async () => { await browser?.close(); await server?.stop(); });

function post(url, body) {
  return new Promise((res, rej) => {
    const data = JSON.stringify(body);
    const r = http.request(url, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': data.length } }, resp => {
      let out = ''; resp.on('data', d => { out += d; }); resp.on('end', () => res(JSON.parse(out || '{}')));
    });
    r.on('error', rej); r.end(data);
  });
}

/** Counts knock cards ever shown on the host page (to prove "no knocking" after a reload). */
const countKnocks = page => page.evaluate(() => {
  if (!window.__knockCount) {
    window.__knockCount = { n: 0 };
    new MutationObserver(ms => { for (const m of ms) for (const n of m.addedNodes) if (n.dataset && n.dataset.id) window.__knockCount.n++; })
      .observe(document.querySelector('#knock'), { childList: true });
  }
  return window.__knockCount.n;
});

test('scenario 2: deny, the guest sees the message and can knock again', async () => {
  const host = await person('host'), guest = await person('guest');
  const link = await C.hostStart(host, server);
  await C.guestKnock(guest, link, 'Lena');
  await C.answerKnock(host, 'Lena', false);
  await waitFor(async () => (await C.text(guest.page, '#setup .s-state')) === de.setup.denied, { what: 'denied message' });
  assert.strictEqual(await C.phase(guest.page), 'green_room');
  assert.strictEqual(await guest.page.evaluate(() => document.querySelector('#sgo').disabled), false, 'join button usable again');
  await waitFor(() => host.page.evaluate(() => !document.querySelector('#knock .kn[data-id]')), { what: 'knock card gone' });
  // Knock again: admitted this time.
  await C.click(guest.page, '#sgo');
  await C.waitPhase(guest.page, 'knocking');
  await C.answerKnock(host, 'Lena', true);
  await C.waitPhase(guest.page, 'in_call');
  // The host's roster update can arrive a moment after the guest is in the call.
  await waitFor(async () => (await C.rosterNames(host.page)).length === 2, { timeout: 3000, what: 'host roster has the guest' });
  assert.deepStrictEqual(await C.rosterNames(host.page), ['Lena', 'Tim']);
  assert.deepStrictEqual(await C.rosterNames(guest.page), ['Lena', 'Tim']);
  await waitFor(() => host.page.evaluate(n => document.querySelector('#callbar span').textContent.includes(n), 'Lena'), { what: 'call bar names the guest' });
});

test('scenario 4: slide and Face to Face sync, changes during an animation, late joiner', async () => {
  const host = await person('host'), g1 = await person('g1'), g2 = await person('g2');
  const link = await C.hostStart(host, server);
  assert.strictEqual((await C.state(host.page)).mode, 'f2f', 'host enters the call in Face to Face');
  await C.guestJoin(host, g1, link, 'Lena');
  let s = await C.inSync(host, [g1]);
  assert.strictEqual(s.mode, 'f2f');
  // To the slides, then three steps in quick succession (during the slide animation).
  await host.page.keyboard.press('b');
  s = await C.inSync(host, [g1]);
  assert.strictEqual(s.mode, 'deck');
  for (let k = 0; k < 3; k++) { await host.page.keyboard.press('ArrowRight'); await sleep(60); }
  s = await C.inSync(host, [g1]);
  assert.ok(s.i >= 1, `host moved on (slide ${s.i})`);
  // Jump by number.
  await host.page.keyboard.press('7'); await host.page.keyboard.press('Enter');
  s = await C.inSync(host, [g1]);
  assert.strictEqual(s.i, 6);
  // A late joiner gets the current state.
  await C.guestJoin(host, g2, link, 'Max');
  s = await C.inSync(host, [g1, g2]);
  assert.deepStrictEqual([s.i, s.mode], [6, 'deck']);
  // Back to Face to Face and a change right in the middle of the transition.
  await host.page.keyboard.press('b'); await sleep(150); await host.page.keyboard.press('b');
  s = await C.inSync(host, [g1, g2]);
  await host.page.keyboard.press('b');
  s = await C.inSync(host, [g1, g2]);
  assert.deepStrictEqual(await C.rosterNames(g2.page), ['Lena', 'Max', 'Tim']);
});

test('scenario 5: guest reloads and is back without knocking; host reloads, guests stay', async () => {
  const host = await person('host'), guest = await person('guest');
  const link = await C.hostStart(host, server);
  await C.guestJoin(host, guest, link, 'Lena');
  await host.page.keyboard.press('b');
  await C.inSync(host, [guest]);
  await host.page.keyboard.press('4'); await host.page.keyboard.press('Enter');
  assert.strictEqual((await C.inSync(host, [guest])).i, 3);
  const knocks0 = await countKnocks(host.page);

  await guest.page.reload();
  await C.waitPhase(guest.page, 'in_call');
  await waitFor(() => guest.page.evaluate(() => window.__wtgCall.entered() && !window.__wtgCall.state().busy), { what: 'guest back' });
  assert.strictEqual(await countKnocks(host.page), knocks0, 'no knock card after the guest reload');
  let s = await C.inSync(host, [guest]);
  assert.deepStrictEqual([s.i, s.mode], [3, 'deck']);
  assert.deepStrictEqual(await C.rosterNames(host.page), ['Lena', 'Tim']);

  // Host reload: the guest stays in the call the whole time.
  let guestLeft = false;
  const watch = (async () => {
    const t0 = Date.now();
    while (Date.now() - t0 < 6000) { const ph = await C.phase(guest.page); if (ph !== 'in_call') guestLeft = ph; await sleep(100); }
  })();
  await host.page.reload();
  await C.waitPhase(host.page, 'in_call');
  await waitFor(() => host.page.evaluate(() => window.__wtgCall.entered()), { what: 'host back in the call UI' });
  await watch;
  assert.strictEqual(guestLeft, false, 'guest stayed in the call');
  s = await C.inSync(host, [guest]);
  assert.deepStrictEqual([s.i, s.mode], [3, 'deck'], 'host continues where the call was');
  assert.deepStrictEqual(await C.rosterNames(host.page), ['Lena', 'Tim']);
  await host.page.keyboard.press('ArrowRight');
  s = await C.inSync(host, [guest]);
  assert.strictEqual(s.i, 4);
});

test('scenario 6: control socket killed, control resumes (media stubbed)', async () => {
  const host = await person('host'), guest = await person('guest');
  const link = await C.hostStart(host, server);
  await C.guestJoin(host, guest, link, 'Lena');
  await host.page.keyboard.press('b');
  await C.inSync(host, [guest]);
  // 1) The client drops its socket.
  await guest.page.evaluate(() => window.__wtgCall.dropSocket());
  await sleep(100);
  await host.page.keyboard.press('ArrowRight');
  await C.waitPhase(guest.page, 'in_call');
  let s = await C.inSync(host, [guest]);
  assert.strictEqual(s.i, 1);
  // 2) The server kills the host's socket; a change made meanwhile is delivered after resume.
  const pid = (await C.view(host.page)).pid;
  const r = await post(server.url + '/debug/kick', { pid });
  assert.ok(r.kicked >= 1, 'server dropped the host socket');
  await host.page.keyboard.press('ArrowRight');
  s = await C.inSync(host, [guest]);
  assert.strictEqual(s.i, 2);
  await C.waitPhase(host.page, 'in_call');
  assert.deepStrictEqual(await C.rosterNames(guest.page), ['Lena', 'Tim']);
  assert.strictEqual(await host.page.evaluate(() => document.querySelectorAll('#knock .kn[data-id]').length), 0);
});

test('scenario 13a: duplicate tab (host and guest)', async () => {
  const host = await person('host'), guest = await person('guest');
  const link = await C.hostStart(host, server);
  await C.guestJoin(host, guest, link, 'Lena');
  // Guest: the tab is duplicated (the browser copies sessionStorage).
  const store = await guest.page.evaluate(() => JSON.stringify(Object.entries(sessionStorage)));
  const dup = await guest.ctx.newPage();
  await dup.addInitScript(s => { if (!sessionStorage.length) for (const [k, v] of JSON.parse(s)) sessionStorage.setItem(k, v); }, store);
  await dup.goto(link);
  await C.waitPhase(dup, 'in_call');
  await C.waitPhase(guest.page, 'failed');
  assert.strictEqual((await C.view(guest.page)).notice, 'duplicate_session');
  await waitFor(async () => (await C.text(guest.page, '#toast')) === de.toast.otherWindow, { what: 'other-window toast' });
  // Host: the same for the presenter's tab ("duplicate tab" copies sessionStorage).
  const hstore = await host.page.evaluate(() => JSON.stringify(Object.entries(sessionStorage)));
  const dupHost = await host.ctx.newPage();
  dupHost.on('dialog', d => void d.accept().catch(() => {}));
  await dupHost.addInitScript(s => { if (!sessionStorage.length) for (const [k, v] of JSON.parse(s)) sessionStorage.setItem(k, v); }, hstore);
  await dupHost.goto(server.url + '/');
  await C.waitPhase(dupHost, 'in_call');
  await C.waitPhase(host.page, 'failed');
  assert.strictEqual((await C.view(host.page)).notice, 'duplicate_session');
  // The old tabs stay quiet (terminal), the new ones work.
  await sleep(1500);
  assert.strictEqual(await C.phase(host.page), 'failed');
  assert.strictEqual(await C.phase(guest.page), 'failed');
  assert.strictEqual(await C.phase(dup), 'in_call');
  assert.strictEqual(await C.phase(dupHost), 'in_call');
  assert.deepStrictEqual(await C.rosterNames(dup), ['Lena', 'Tim']);
});

test('scenario 13b: room full', async () => {
  const small = await startServer({ env: { WTG_MEDIA: '0', WTG_MAX_PARTICIPANTS: '2' } });
  try {
    const host = await person('host'), g1 = await person('g1'), g2 = await person('g2');
    const link = await C.hostStart(host, small);
    await C.guestJoin(host, g1, link, 'Lena');
    await g2.page.goto(link);
    await C.waitPhase(g2.page, 'green_room');
    await C.click(g2.page, '#salt');
    await waitFor(async () => (await C.text(g2.page, '#setup .s-state')) === de.errors.room_full, { what: 'room full message' });
    assert.notStrictEqual(await C.phase(g2.page), 'in_call');
    assert.deepStrictEqual(await C.rosterNames(host.page), ['Lena', 'Tim']);
  } finally { await small.stop(); }
});

test('scenario 13c: unknown room', async () => {
  const guest = await person('guest');
  await guest.page.goto(server.url + '/r/abcd-efgh-jkmn');
  await C.waitPhase(guest.page, 'failed');
  assert.strictEqual((await C.view(guest.page)).notice, 'room_not_found');
  await waitFor(async () => (await C.text(guest.page, '#setup .s-state')) === de.errors.room_not_found, { what: 'unknown room message' });
});

test('scenario 13d: old client is asked to reload', async () => {
  const host = await person('host');
  const link = await C.hostStart(host, server);
  // An outdated client: the hello carries an older protocol version.
  const old = await person('old', { init: () => {
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (d) { return send.call(this, typeof d === 'string' ? d.replace('"proto":1', '"proto":0') : d); };
  } });
  await old.page.goto(link);
  await C.waitPhase(old.page, 'failed');
  assert.strictEqual((await C.view(old.page)).notice, 'proto_version');
  await waitFor(() => old.page.evaluate(() => !document.querySelector('#banner').hidden), { what: 'reload banner' });
  assert.strictEqual(await C.text(old.page, '#banner span'), de.errors.proto_version);
  assert.strictEqual(await C.text(old.page, '#banner button'), de.call.banner.reload);
});
