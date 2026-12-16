// The animation into the price slide (deviation 29, web/src/ui/price-intro.ts): it plays on one step forward
// onto the price slide, tells its story with the slides' own words and figures, ends on the price slide and
// leaves nothing behind; any paging skips it; guests see it at the same time and skip with the presenter;
// it does not play backwards, on a jump or with reduced motion.
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { startServer, launch, MANUAL_INIT, waitFor, sleep, SCRATCH } = require('./lib/harness.cjs');
const C = require('./lib/call.cjs');
const { de } = require('./lib/de.cjs');

const OUT = path.join(SCRATCH, 'intro');
fs.mkdirSync(OUT, { recursive: true });
const VP = { width: 1280, height: 720 };
/** Built-in deck: the price slide is slide 16 (index 15). */
const PRICE = 15;

let browser, server;
before(async () => { [server, browser] = await Promise.all([startServer(), launch()]); });
after(async () => { await browser?.close(); await server?.stop(); });

const key = (page, k) => page.evaluate(k => document.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true })), k);
const st = page => page.evaluate(() => ({
  i: Number(document.querySelector('#stage .slide.cur').dataset.i),
  intro: document.body.classList.contains('intro'),
  shown: document.querySelector('#intro')?.classList.contains('on') ?? false,
  running: !!window.__wtg.cur,
}));
async function open(hash, { manual = false, reducedMotion } = {}) {
  const ctx = await browser.newContext({ viewport: VP, deviceScaleFactor: 1, reducedMotion });
  if (manual) await ctx.addInitScript(MANUAL_INIT);
  await ctx.addInitScript(() => { localStorage.setItem('wtg-live-offer-min', 'true'); });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(server.url + '/' + hash);
  await waitFor(() => page.evaluate(() => document.querySelector('#deck').classList.contains('on') && !window.__wtg.cur), { what: 'deck' });
  return { ctx, page, errors };
}
/** What the animation shows right now: texts that are visible (opacity and visibility), by part. */
const shows = page => page.evaluate(() => {
  const vis = e => { const s = getComputedStyle(e); return s.visibility !== 'hidden' && Number(s.opacity) > 0.6 && e.getClientRects().length > 0; };
  const li = e => { let o = 1; for (let x = e; x && x.id !== 'intro'; x = x.parentElement) o *= Number(getComputedStyle(x).opacity); return o; };
  const q = s => [...document.querySelectorAll('#intro ' + s)];
  return {
    num: document.querySelector('#intro .in-num b').textContent,
    bad: q('.in-face.bad').filter(e => vis(e) && li(e) > 0.6).map(e => e.querySelector('.tx').textContent),
    good: q('.in-face.good').filter(e => vis(e) && li(e) > 0.6).map(e => e.querySelector('.tx').textContent),
    weeks: q('.in-wk').filter(e => li(e) > 0.6).map(e => e.lastElementChild.textContent),
    say: q('.in-say i').filter(e => li(e) > 0.6).map(e => e.textContent).join(''),
    sky: li(document.querySelector('#intro .in-sky')),
  };
});

test('the animation tells the story with the slides\' figures and ends on the price slide, nothing left behind', { timeout: 120000 }, async () => {
  const { ctx, page, errors } = await open('#folie-15', { manual: true });
  await key(page, 'ArrowRight');
  await waitFor(() => page.evaluate(() => !!window.__wtg.cur), { what: 'animation started' });
  assert.strictEqual(await page.evaluate(() => window.__wtg.cur.dur), 7, 'about 7 seconds');
  const T = de.intro, bad = T.pairs.map(p => p.bad), good = T.pairs.map(p => p.good);
  const at = async t => { await page.evaluate(t => window.__wtg.seek(t), t); return shows(page); };
  // the grey: everything that goes wrong has dropped in, six weeks of -500 make -3.000
  let s = await at(2.4);
  assert.deepStrictEqual(s.bad, bad); assert.deepStrictEqual(s.good, []);
  assert.strictEqual(s.num, '−3.000 €');
  assert.deepStrictEqual(s.weeks, Array(6).fill('−500 €'));
  // the count goes down week by week
  const down = [];
  for (const t of [0.5, 0.9, 1.2, 1.5, 1.8, 2.1, 2.4]) down.push((await at(t)).num);
  const val = x => Number(x.replace('−', '-').replace('+', '').replace('.', '').replace(' €', ''));
  for (let k = 1; k < down.length; k++) assert.ok(val(down[k]) <= val(down[k - 1]), `counting down: ${down.join(', ')}`);
  // the seam has passed: every line is its counterpart, the count is +3.000, the weeks as on slide 13
  s = await at(4.4);
  assert.deepStrictEqual(s.good, good); assert.deepStrictEqual(s.bad, []);
  assert.strictEqual(s.num, '+3.000 €');
  assert.deepStrictEqual(s.weeks, ['−500 €', '+700 €', '+700 €', '+700 €', '+700 €', '+700 €']);
  // through zero on the way
  const mid = [];
  for (let t = 2.5; t <= 4.4; t += 0.05) mid.push(val((await at(t)).num));
  assert.ok(mid.some(v => v > -3000 && v < 0) && mid.some(v => v > 0 && v < 3000), `rolls through zero: ${[...new Set(mid)].join(' ')}`);
  for (let k = 1; k < mid.length; k++) assert.ok(mid[k] >= mid[k - 1], 'the count only rises while the seam passes');
  // the call to action
  s = await at(5.9);
  assert.strictEqual(s.say, T.say1 + T.say2, 'the headline is complete');
  assert.ok(s.sky > 0.99, 'on the sunset');
  for (const t of [0, 1, 2, 3, 4, 5, 6, 6.5]) { await at(t); await page.screenshot({ path: path.join(OUT, `t${String(t).replace('.', '_')}.png`) }); }
  // the price slide is underneath before the sun opens, and comes in with its rows
  await at(6.4);
  assert.strictEqual(await page.evaluate(() => document.querySelector('#stage .slide.anim')?.classList.contains('price')), true);
  await page.evaluate(() => window.__wtg.finish());
  const end = await st(page);
  assert.deepStrictEqual(end, { i: PRICE, intro: false, shown: false, running: false });
  const left = await page.evaluate(() => [...document.querySelectorAll('.slide.price .pslide [style]')]
    .filter(e => e.style.opacity || e.style.transform).map(e => e.className));
  assert.deepStrictEqual(left, [], 'no styles of the entrance are left on the price slide');
  assert.strictEqual(await page.evaluate(() => { const m = getComputedStyle(document.querySelector('#intro')); return m.display; }), 'none');
  assert.strictEqual(await page.evaluate(() => window.__wtgCall.state().busy), false);
  assert.deepStrictEqual(errors, []);
  await ctx.close();
});

test('paging during the animation skips it and lands on the price slide; it plays again next time', { timeout: 60000 }, async () => {
  const { ctx, page, errors } = await open('#folie-15');
  await key(page, 'ArrowRight');
  await waitFor(async () => (await st(page)).intro, { what: 'animation running' });
  await sleep(1200);
  assert.strictEqual((await st(page)).i, PRICE - 1, 'still on the slide before, under the animation');
  const t0 = Date.now();
  await key(page, 'ArrowRight');
  await waitFor(async () => { const s = await st(page); return !s.intro && !s.running && s.i === PRICE; }, { timeout: 1500, what: 'skipped onto the price slide' });
  assert.ok(Date.now() - t0 < 1500);
  await sleep(300);
  assert.strictEqual((await st(page)).i, PRICE, 'the skipping key press does not page on');
  // back and forward again: backwards there is none, forwards it plays again
  await key(page, 'ArrowLeft');
  await waitFor(async () => { const s = await st(page); return s.i === PRICE - 1 && !s.running; }, { what: 'one back' });
  await key(page, 'ArrowRight');
  await waitFor(async () => (await st(page)).intro, { what: 'animation again' });
  await page.locator('#stage').click({ position: { x: 40, y: 40 } });
  await waitFor(async () => { const s = await st(page); return !s.intro && s.i === PRICE; }, { timeout: 1500, what: 'a click on the slide skips it too' });
  assert.deepStrictEqual(errors, []);
  await ctx.close();
});

test('no animation backwards, on a jump or with reduced motion', { timeout: 60000 }, async () => {
  let o = await open('#folie-17');
  let seen = false;
  await key(o.page, 'ArrowLeft');
  for (let k = 0; k < 12; k++) { seen = seen || (await st(o.page)).intro; await sleep(100); }
  await waitFor(async () => { const s = await st(o.page); return s.i === PRICE && !s.running; }, { what: 'back on the price slide' });
  assert.strictEqual(seen, false, 'none backwards');
  // a jump from slide 3 (number keys + Enter are a jump; here the hash)
  await o.page.evaluate(() => { location.hash = '#folie-3'; });
  await waitFor(async () => (await st(o.page)).i === 2 && !(await st(o.page)).running, { what: 'slide 3' });
  await o.page.evaluate(() => { location.hash = '#folie-16'; });
  seen = false;
  for (let k = 0; k < 10; k++) { seen = seen || (await st(o.page)).intro; await sleep(100); }
  await waitFor(async () => { const s = await st(o.page); return s.i === PRICE && !s.running; }, { what: 'jumped onto the price slide' });
  assert.strictEqual(seen, false, 'none on a jump');
  await o.ctx.close();
  o = await open('#folie-15', { reducedMotion: 'reduce' });
  await key(o.page, 'ArrowRight');
  seen = false;
  for (let k = 0; k < 10; k++) { seen = seen || (await st(o.page)).intro; await sleep(100); }
  await waitFor(async () => { const s = await st(o.page); return s.i === PRICE && !s.running; }, { what: 'price slide with reduced motion' });
  assert.strictEqual(seen, false, 'none with reduced motion');
  await o.ctx.close();
});

test('in a call the guest sees it at the same time, skips with the presenter, and both end on the price slide', { timeout: 120000 }, async () => {
  const host = await C.participant(browser, 'host', { viewport: VP });
  const guest = await C.participant(browser, 'guest', { viewport: VP });
  try {
    const link = await C.hostStart(host, server);
    await C.guestJoin(host, guest, link, 'Lena');
    if ((await C.state(host.page)).mode === 'f2f') { await key(host.page, 'b'); }
    await C.inSync(host, [guest]);
    await host.page.evaluate(() => { location.hash = '#folie-15'; });
    await waitFor(async () => { const s = await C.inSync(host, [guest]); return s.i === PRICE - 1; }, { what: 'both on slide 15' });
    // played through
    const t0 = Date.now();
    await key(host.page, 'ArrowRight');
    await waitFor(async () => (await st(host.page)).intro && (await st(guest.page)).intro, { timeout: 2000, what: 'both play the animation' });
    const tBoth = Date.now() - t0;
    // the video circles step back while it plays
    await waitFor(async () => Number(await guest.page.evaluate(() => getComputedStyle(document.querySelector('#people')).opacity)) < 0.3, { timeout: 2000, what: 'the circles are faint during the animation' });
    await waitFor(async () => { const h = await st(host.page), g = await st(guest.page); return !h.intro && !g.intro && h.i === PRICE && g.i === PRICE; }, { timeout: 10000, what: 'both on the price slide after it' });
    const total = Date.now() - t0;
    console.log(`  both play it ${tBoth} ms after the key press; both on the price slide after ${total} ms`);
    assert.ok(total >= 6500 && total <= 9000, `about 7 s (${total} ms)`);
    // skipped by the presenter
    await key(host.page, 'ArrowLeft');
    await waitFor(async () => { const s = await C.inSync(host, [guest]); return s.i === PRICE - 1; }, { what: 'both back on slide 15' });
    await key(host.page, 'ArrowRight');
    await waitFor(async () => (await st(host.page)).intro && (await st(guest.page)).intro, { timeout: 2000, what: 'both play it again' });
    await sleep(1000);
    const t1 = Date.now();
    await key(host.page, 'ArrowRight');
    await waitFor(async () => { const h = await st(host.page), g = await st(guest.page); return !h.intro && !g.intro && h.i === PRICE && g.i === PRICE; }, { timeout: 2000, what: 'both skipped onto the price slide' });
    console.log(`  skipped: the guest is on the price slide ${Date.now() - t1} ms after the presenter's key press`);
    await sleep(400);
    assert.strictEqual((await C.inSync(host, [guest])).i, PRICE, 'nobody paged on');
    // and on they go
    await key(host.page, 'ArrowRight');
    await waitFor(async () => { const s = await C.inSync(host, [guest]); return s.i === PRICE + 1; }, { what: 'both on slide 17' });
    assert.deepStrictEqual(C.unexpectedWarnings([host, guest]), []);
  } finally { await host.ctx.close(); await guest.ctx.close(); }
});
