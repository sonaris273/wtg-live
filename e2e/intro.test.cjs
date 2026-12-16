// The animation into the price slide (deviation 29, web/src/ui/price-intro.ts): it plays on one step forward
// onto the price slide, tells its story with the slides' own words and figures, one thing at a time and
// without anything lying on anything else, ends on the price slide and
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
    stickers: q('.in-st').filter(e => li(e) > 0.6 && e.dataset.on === '1').map(e => e.textContent),
    sky: li(document.querySelector('#intro .in-sky')),
  };
});

test('the animation tells the story with the slides\' figures and ends on the price slide, nothing left behind', { timeout: 120000 }, async () => {
  const { ctx, page, errors } = await open('#folie-15', { manual: true });
  await key(page, 'ArrowRight');
  await waitFor(() => page.evaluate(() => !!window.__wtg.cur), { what: 'animation started' });
  assert.strictEqual(await page.evaluate(() => window.__wtg.cur.dur), 20.5, '20.5 seconds');
  const T = de.intro, bad = T.pairs.map(p => p.bad), good = T.pairs.map(p => p.good);
  const at = async t => { await page.evaluate(t => window.__wtg.seek(t), t); return shows(page); };
  // Three lines only, and left and right belong together: with every line (1.5 s apart) its two weeks of
  // -500 land and the counter falls by 1.000.
  const m = '\u2212';
  const val = x => Number(x.replace(m, '-').replace('+', '').replace('.', '').replace(' €', ''));
  assert.strictEqual(bad.length, 3, 'three lines, no more');
  for (let k = 0; k < bad.length; k++) {
    const x = await at(1.2 + k * 1.5 + 1.0);
    assert.deepStrictEqual(x.bad, bad.slice(0, k + 1), `line ${k + 1} is in, the next is not`);
    assert.strictEqual(val(x.num), -1000 * (k + 1), `with line ${k + 1} the counter is at ${-1000 * (k + 1)}`);
    assert.deepStrictEqual(x.weeks, Array(2 * (k + 1)).fill(m + '500 €'), `${2 * (k + 1)} weeks of -500`);
  }
  // no amounts on the lines themselves
  assert.strictEqual(await page.evaluate(() => /€/.test([...document.querySelectorAll('#intro .in-list')].map(e => e.textContent).join(' '))), false);
  let s = await at(6.1);
  assert.deepStrictEqual(s.bad, bad); assert.deepStrictEqual(s.good, []);
  assert.strictEqual(s.num, m + '3.000 €');
  // the wave takes the counter back to 0 (only upwards) and empties the weeks; the lines still wait
  const up = [];
  for (let t = 6.2; t <= 8.55; t += 0.05) up.push(val((await at(t)).num));
  for (let k = 1; k < up.length; k++) assert.ok(up[k] >= up[k - 1], `the wave only takes the counter up: ${[...new Set(up)].join(' ')}`);
  s = await at(8.55);
  assert.strictEqual(s.num, '0 €'); assert.deepStrictEqual(s.bad, bad, 'the lines wait until the light is there');
  assert.deepStrictEqual(s.weeks, Array(6).fill(''), 'the weeks are empty');
  // then every line flips (a second apart, top to bottom) and with it its two weeks of slide 13 come back
  const gain = [-500, 700, 700, 700, 700, 700];
  const wk = v => (v < 0 ? m : '+') + Math.abs(v) + ' €';
  for (let k = 0; k < good.length; k++) {
    const n = 2 * (k + 1), sum = gain.slice(0, n).reduce((a, b) => a + b, 0);
    const x = await at(8.6 + k * 1.0 + 0.85);
    assert.deepStrictEqual(x.good, good.slice(0, k + 1), `line ${k + 1} has flipped`);
    assert.deepStrictEqual(x.bad, bad.slice(k + 1), 'the ones below it have not');
    assert.strictEqual(val(x.num), sum, `with line ${k + 1} the counter is at ${sum}`);
    assert.deepStrictEqual(x.weeks.slice(0, n), gain.slice(0, n).map(wk));
    assert.deepStrictEqual(x.weeks.slice(n), Array(6 - n).fill(''));
  }
  s = await at(11.5);
  assert.deepStrictEqual(s.good, good); assert.deepStrictEqual(s.bad, []);
  assert.strictEqual(s.num, '+3.000 €');
  assert.deepStrictEqual(s.stickers, [], 'no sticker before the third line has flipped');
  // in the sunset the counter never goes below 0 and never back (the first week's -500 is taken with its +700)
  const rise = [];
  for (let t = 8.55; t <= 11.5; t += 0.05) rise.push(val((await at(t)).num));
  assert.ok(rise.every(v => v >= 0), `never negative with WTG: ${[...new Set(rise)].join(' ')}`);
  for (let k = 1; k < rise.length; k++) assert.ok(rise[k] >= rise[k - 1], 'only rising');
  // then the three stickers are slapped onto the third line's card, one after the other (0.7 s apart)
  assert.deepStrictEqual((await at(12.5)).stickers, [], 'the stickers wait a second after the last line');
  for (let k = 0; k < T.plus.length; k++) assert.deepStrictEqual((await at(12.6 + k * 0.7 + 0.4)).stickers, T.plus.slice(0, k + 1), `sticker ${k + 1} has landed`);
  s = await at(15.2);
  assert.deepStrictEqual(s.stickers, T.plus); assert.deepStrictEqual(s.good, good); assert.strictEqual(s.num, '+3.000 €');
  // they are slapped onto the card and cover it, like stickers; each is a little character with a face, and
  // every label can be read in full (no sticker lies on another one's label)
  const stuck = await page.evaluate(() => {
    const card = document.querySelector('#intro .in-list li:last-child').getBoundingClientRect();
    return [...document.querySelectorAll('#intro .in-st')].map(e => {
      const b = e.getBoundingClientRect();
      const w = Math.min(b.right, card.right) - Math.max(b.left, card.left), h = Math.min(b.bottom, card.bottom) - Math.max(b.top, card.top);
      return { onCard: w > 0 && h > 0 && (w * h) / (b.width * b.height) > 0.2, face: e.querySelectorAll('svg.art .eye').length >= 2 };
    });
  });
  assert.deepStrictEqual(stuck, Array(3).fill({ onCard: true, face: true }), 'every sticker lies on the third card and is a character with a face');
  const covered = await page.evaluate(() => {
    const st = [...document.querySelectorAll('#intro .in-st')], out = [];
    st.forEach((e, i) => {
      // the text itself (the label's box without its padding), against every sticker stuck on later
      const range = document.createRange(); range.selectNodeContents(e.querySelector('b')); const tx = range.getBoundingClientRect();
      st.slice(i + 1).forEach((o, k) => { for (const part of [o.querySelector('b'), o.querySelector('svg.art')]) {
        const b = part.getBoundingClientRect();
        const w = Math.min(tx.right, b.right) - Math.max(tx.left, b.left), h = Math.min(tx.bottom, b.bottom) - Math.max(tx.top, b.top);
        if (w > 2 && h > tx.height * 0.25) out.push(`sticker ${i + 1}'s text under sticker ${i + k + 2} (${w.toFixed(0)} x ${h.toFixed(0)} px)`);
      } });
    });
    return out;
  });
  assert.deepStrictEqual(covered, [], 'every sticker\'s text can be read');
  // then the card shakes them off: they are gone and the card's line is there again
  s = await at(16.35);
  assert.deepStrictEqual(s.stickers, [], 'the stickers have come off');
  assert.strictEqual(await page.evaluate(() => [...document.querySelectorAll('#intro .in-st')].every(e => Number(getComputedStyle(e).opacity) < 0.05)), true, 'and are gone');
  assert.deepStrictEqual(s.good, good, 'the three lines stand free again');
  // the call to action
  s = await at(18.8);
  assert.strictEqual(s.say, T.say1 + T.say2, 'the headline is complete');
  assert.deepStrictEqual([s.good, s.bad, s.weeks, s.stickers], [[], [], [], []], 'the lines, the weeks and the stickers have left before the headline');
  assert.ok(s.sky > 0.99, 'on the sunset');
  for (const t of [0, 2, 3.5, 5, 6.1, 7.5, 8.55, 9.5, 10.5, 11.5, 13.3, 14, 15.2, 15.7, 16.35, 18.5, 19.5, 20.1]) { await at(t); await page.screenshot({ path: path.join(OUT, `t${String(t).replace('.', '_')}.png`) }); }
  // the price slide is underneath before the sun opens, and comes in with its rows
  await at(19.4);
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

test('the two titles sit in pills with room on both sides of the text', { timeout: 60000 }, async () => {
  const { ctx, page } = await open('#folie-15', { manual: true });
  await key(page, 'ArrowRight');
  await waitFor(() => page.evaluate(() => !!window.__wtg.cur), { what: 'animation started' });
  for (const [t, sel] of [[3, '.in-badge.bad'], [10, '.in-badge.good']]) {
    await page.evaluate(t => window.__wtg.seek(t), t);
    const r = await page.evaluate(sel => {
      const e = document.querySelector('#intro ' + sel), b = e.getBoundingClientRect();
      const range = document.createRange(); range.selectNodeContents(e); const tx = [...range.getClientRects()].filter(x => x.width > 1);
      const right = Math.max(...tx.map(x => x.right)), left = Math.min(...[...e.querySelectorAll('span')].map(x => x.getBoundingClientRect().left));
      return { padRight: b.right - right, padLeft: left - b.left, h: b.height, op: Number(getComputedStyle(e).opacity) };
    }, sel);
    assert.ok(r.op > 0.9, `${sel} is shown at ${t} s`);
    assert.ok(r.padRight >= r.h * 0.45, `${sel}: room right of the text (${r.padRight.toFixed(0)} px in a ${r.h.toFixed(0)} px pill)`);
    assert.ok(r.padLeft >= r.h * 0.18, `${sel}: room left of the icon (${r.padLeft.toFixed(0)} px)`);
  }
  await page.evaluate(() => window.__wtg.finish());
  await ctx.close();
});

test('nothing lies on top of anything else, at any time (every 0.1 s)', { timeout: 180000 }, async () => {
  const { ctx, page, errors } = await open('#folie-15', { manual: true });
  await key(page, 'ArrowRight');
  await waitFor(() => page.evaluate(() => !!window.__wtg.cur), { what: 'animation started' });
  // Everything that carries meaning: badges, labels, the counter, captions, weeks, lines, the headline, and of
  // the scenery the sun, the island and the birds. (Rain, sparks and the wave's edge are light, not objects.)
  const boxes = () => page.evaluate(() => {
    const root = document.querySelector('#intro');
    const shown = e => { let o = 1; for (let x = e; x && x !== root; x = x.parentElement) { const s = getComputedStyle(x); if (s.visibility === 'hidden') return 0; o *= Number(s.opacity); } return o; };
    const sky = document.querySelector('#intro .in-sky');
    const circle = /circle\(([\d.]+)px/.exec(sky.style.clipPath || '');
    const lit = circle ? Number(circle[1]) : 0;
    const st = document.querySelector('#stage').getBoundingClientRect();
    const out = [];
    const add = (sel, name) => document.querySelectorAll('#intro ' + sel).forEach((e, i) => {
      if (shown(e) <= 0.05) return;
      const r = e.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return;
      out.push({ n: `${name}${i ? i + 1 : ''}`, l: r.left - st.left, t: r.top - st.top, r: r.right - st.left, b: r.bottom - st.top });
    });
    add('.in-badge.bad', 'title "Ohne Guide"'); add('.in-badge.good', 'title "Mit Work & Travel Guide"');
    add('.in-lab span', 'label '); add('.in-num b', 'counter'); add('.in-cap span', 'caption '); add('.in-wk', 'week '); add('.in-list li', 'line ');
    // a sticker counts once it has landed (while it comes down it is in the air above the picture)
    document.querySelectorAll('#intro .in-st').forEach((e, i) => { if (e.dataset.on === '1' && shown(e) > 0.05) { const r = e.getBoundingClientRect(); out.push({ n: `sticker ${i + 1}`, l: r.left - st.left, t: r.top - st.top, r: r.right - st.left, b: r.bottom - st.top }); } });
    if (getComputedStyle(document.querySelector('#intro .in-say')).visibility !== 'hidden') add('.in-say span', 'headline ');
    // scenery only where the light already is (the sunset is clipped to the circle)
    if (lit > st.width * 0.12) { add('.in-sun', 'sun'); add('.in-isle > svg', 'island'); add('.in-bird', 'bird '); }
    return out;
  });
  const hits = [];
  for (let t = 0; t <= 19 + 1e-9; t += 0.1) {
    await page.evaluate(t => window.__wtg.seek(t), t);
    const b = await boxes();
    for (let i = 0; i < b.length; i++) for (let j = i + 1; j < b.length; j++) {
      const x = b[i], y = b[j];
      // the stickers are slapped onto the third line's card on purpose and may lie on each other's edges
      if ((x.n.startsWith('sticker') && (y.n === 'line 3' || y.n.startsWith('sticker'))) || (y.n.startsWith('sticker') && x.n === 'line 3')) continue;
      const w = Math.min(x.r, y.r) - Math.max(x.l, y.l), h = Math.min(x.b, y.b) - Math.max(x.t, y.t);
      if (w > 2 && h > 2) hits.push(`${t.toFixed(1)} s: ${x.n} and ${y.n} (${w.toFixed(0)} x ${h.toFixed(0)} px)`);
    }
  }
  assert.deepStrictEqual(hits.slice(0, 12), [], 'overlaps');
  await page.evaluate(() => window.__wtg.finish());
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
    await waitFor(async () => Number(await guest.page.evaluate(() => getComputedStyle(document.querySelector('#people')).opacity)) < 0.05, { timeout: 2000, what: 'the video circles are away during the animation' });
    await waitFor(async () => { const h = await st(host.page), g = await st(guest.page); return !h.intro && !g.intro && h.i === PRICE && g.i === PRICE; }, { timeout: 26000, what: 'both on the price slide after it' });
    const total = Date.now() - t0;
    console.log(`  both play it ${tBoth} ms after the key press; both on the price slide after ${total} ms`);
    assert.ok(total >= 20000 && total <= 23000, `about 20.5 s (${total} ms)`);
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
