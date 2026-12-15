// Visual parity (spec 17, M0): key frames of the logo transition, every slide, the slide wipe and
// the panels are rendered by the prototype (legacy/) and by the port, then compared pixel by pixel.
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { startServer, startLegacy, launch, MANUAL_INIT, waitFor, SCRATCH } = require('./lib/harness.cjs');
const { compare } = require('./lib/pixels.cjs');

const MAX_RATIO = 0.004; // at most 0.4 % of pixels may differ by more than the tolerance
const OUT = path.join(SCRATCH, 'visual');
fs.mkdirSync(OUT, { recursive: true });

let browser, legacy, server, cmpPage;
before(async () => {
  [legacy, server, browser] = await Promise.all([startLegacy(), startServer(), launch()]);
  cmpPage = await browser.newPage();
});
after(async () => { await browser?.close(); await legacy?.stop(); await server?.stop(); });

async function open(base, hash = '') {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
  await ctx.addInitScript(MANUAL_INIT);
  // The seller's offer panel (v2, deviation 26) is minimised here, so the stage has the prototype's full
  // size; its chip is marked data-v2 and hidden in the shots. Parity is asserted for the presentation itself.
  await ctx.addInitScript(() => { try { localStorage.setItem('wtg-live-offer-min', 'true'); } catch { /* none */ } });
  const page = await ctx.newPage();
  await page.goto(base + '/' + hash);
  return page;
}
/** Freezes everything that is not driven by the manual timeline: CSS animations, transitions, videos. */
async function still(page) {
  await page.evaluate(async () => {
    for (const a of document.getAnimations()) {
      if (a.constructor.name === 'CSSAnimation') { a.pause(); a.currentTime = 0; } else a.finish();
    }
    await Promise.all([...document.querySelectorAll('video')].map(v => { v.pause(); if (v.currentTime === 0) return null; return new Promise(r => { v.onseeked = r; v.currentTime = 0; setTimeout(r, 500); }); }));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
}
async function shot(page, { ui = false, noCornerLogo = false } = {}) {
  // A synthetic mousemove on load can show the control bar at random; normalise unless wanted.
  if (!ui) await page.evaluate(() => { document.body.classList.remove('ui'); document.body.classList.remove('idle'); });
  // Elements added in v2 on purpose (marked data-v2) are not part of the parity comparison.
  await page.evaluate(() => document.querySelectorAll('[data-v2]').forEach(e => { e.style.display = 'none'; }));
  // Leaving Face to Face, v2 fades the scene's small corner logo out before the big pin drops, so only one
  // logo is ever visible (SPEC deviation 26, owner's finding); the prototype lets it dim under the veil.
  // In those key frames that one element is left out of both shots; everything else is compared.
  if (noCornerLogo) await page.evaluate(() => { const m = document.querySelector('#f2f .mini'); if (m) m.style.visibility = 'hidden'; });
  await still(page);
  const png = await page.screenshot();
  if (noCornerLogo) await page.evaluate(() => { const m = document.querySelector('#f2f .mini'); if (m) m.style.visibility = ''; });
  return png;
}

async function both(fn) {
  const a = await fn(legacy.url, 'legacy');
  const b = await fn(server.url, 'port');
  return [a, b];
}
async function check(name, a, b) {
  const r = await compare(cmpPage, a, b);
  if (r.ratio > MAX_RATIO) {
    fs.writeFileSync(path.join(OUT, name + '-legacy.png'), a);
    fs.writeFileSync(path.join(OUT, name + '-port.png'), b);
  }
  console.log(`  ${name}: ${(r.ratio * 100).toFixed(3)} % differ, max delta ${r.max}`);
  assert.ok(r.size, `${name}: screenshot sizes differ`);
  assert.ok(r.ratio <= MAX_RATIO, `${name}: ${(r.ratio * 100).toFixed(3)} % pixels differ (max delta ${r.max}); images in ${OUT}`);
  return r;
}

const bootTimes = [0.15, 0.4, 0.6, 0.9, 1.3, 1.7, 2.0, 2.3, 2.6, 2.9, 3.1];

test('boot logo transition key frames match the prototype', { timeout: 240000 }, async () => {
  const pages = await both(async base => {
    const p = await open(base);
    await waitFor(() => p.evaluate(() => !!window.__wtg.cur), { what: 'boot transition' });
    return p;
  });
  for (const t of bootTimes) {
    const imgs = [];
    for (const p of pages) { await p.evaluate(t => window.__wtg.seek(t), t); imgs.push(await shot(p)); }
    await check('boot-' + t, imgs[0], imgs[1]);
  }
  const fin = [];
  for (const p of pages) { await p.evaluate(() => window.__wtg.finish()); fin.push(await shot(p)); }
  await check('boot-final-f2f', fin[0], fin[1]);
  // Face to Face -> slides (logo without lettering)
  for (const t of [0.3, 0.7, 1.2, 1.6, 2.0, 2.3]) {
    const imgs = [];
    for (const p of pages) {
      await p.evaluate(t => { if (!window.__wtg.cur) document.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', bubbles: true })); window.__wtg.seek(t); }, t);
      imgs.push(await shot(p, { noCornerLogo: true }));
    }
    await check('to-deck-' + t, imgs[0], imgs[1]);
  }
  const deck = [];
  for (const p of pages) { await p.evaluate(() => window.__wtg.finish()); deck.push(await shot(p)); }
  await check('to-deck-final', deck[0], deck[1]);
  for (const p of pages) await p.context().close();
});

test('every slide matches the prototype', { timeout: 400000 }, async () => {
  for (let n = 1; n <= 19; n++) {
    // Slide 16 is the live price slide now (deviation 26); offer.test.cjs checks how it renders.
    if (n === 16) { console.log('  slide-16: replaced by the live price slide (deviation 26), not compared'); continue; }
    const [a, b] = await both(async base => {
      const p = await open(base, '#folie-' + n);
      await waitFor(() => p.evaluate(() => document.querySelector('#deck').classList.contains('on')), { what: 'deck on' });
      await p.evaluate(() => Promise.all([...document.querySelectorAll('.slide.cur img')].map(i => i.decode())));
      const img = await shot(p);
      await p.context().close();
      return img;
    });
    await check('slide-' + n, a, b);
  }
});

test('slide wipe, controls and panels match the prototype', { timeout: 240000 }, async () => {
  const pages = await both(async base => {
    const p = await open(base, '#folie-3');
    await waitFor(() => p.evaluate(() => document.querySelector('#deck').classList.contains('on')), { what: 'deck on' });
    await p.evaluate(() => Promise.all([...document.querySelectorAll('.slide img')].slice(0, 8).map(i => i.decode())));
    return p;
  });
  for (const t of [0.2, 0.45, 0.7]) {
    const imgs = [];
    for (const p of pages) {
      await p.evaluate(t => { if (!window.__wtg.cur) document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); window.__wtg.seek(t); }, t);
      imgs.push(await shot(p));
    }
    await check('wipe-' + t, imgs[0], imgs[1]);
  }
  const imgs = [];
  for (const p of pages) { await p.evaluate(() => window.__wtg.finish()); await p.mouse.move(400, 300); await p.mouse.move(420, 310); imgs.push(await shot(p, { ui: true })); }
  await check('controls', imgs[0], imgs[1]);
  for (const key of ['h', 'g']) {
    const pi = [];
    for (const p of pages) {
      await p.keyboard.press('Escape');
      await p.keyboard.press(key);
      await p.evaluate(() => Promise.race([Promise.all([...document.querySelectorAll('.gridin img')].map(i => i.decode().catch(() => {}))), new Promise(r => setTimeout(r, 3000))]));
      await p.mouse.move(10, 10);
      pi.push(await shot(p));
    }
    await check('panel-' + key, pi[0], pi[1]);
  }
  for (const p of pages) await p.context().close();
});
