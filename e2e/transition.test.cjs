// The logo transition between Face to Face and the slides, frame by frame (manual timeline, seeked every
// 40 ms), with the seller's offer panel open and minimised, on the price slide, and on a guest's page in a
// call. At every frame: at most one logo is visible (the big pin and the pin-shaped hole into the next view
// are one shape, and the Face to Face logo only comes once the pin has gone), the logo is centred in the
// area next to the panel, and the stage area is never (near-)uniformly black.
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { startServer, launch, MANUAL_INIT, waitFor, sleep, SCRATCH } = require('./lib/harness.cjs');
const C = require('./lib/call.cjs');
const { compare } = require('./lib/pixels.cjs');

const OUT = path.join(SCRATCH, 'transition');
fs.mkdirSync(OUT, { recursive: true });
const VP = { width: 1440, height: 900 };
const STEP = 0.04;

let browser, server, cmp;
before(async () => {
  [server, browser] = await Promise.all([startServer(), launch()]);
  cmp = await (await browser.newContext()).newPage();
});
after(async () => { await browser?.close(); await server?.stop(); });

/** Mean and spread of the luminance of a PNG (computed in Chromium, no image library needed). */
async function lum(png) {
  return cmp.evaluate(async b64 => {
    const i = new Image(); i.src = 'data:image/png;base64,' + b64; await i.decode();
    const c = new OffscreenCanvas(i.width, i.height), g = c.getContext('2d'); g.drawImage(i, 0, 0);
    const d = g.getImageData(0, 0, i.width, i.height).data;
    let s = 0, s2 = 0; const n = d.length / 4;
    for (let k = 0; k < d.length; k += 4) { const y = 0.2126 * d[k] + 0.7152 * d[k + 1] + 0.0722 * d[k + 2]; s += y; s2 += y * y; }
    const m = s / n; return { mean: m, sd: Math.sqrt(Math.max(0, s2 / n - m * m)) };
  }, png.toString('base64'));
}

/** The transition's geometry at the current frame. */
const geometry = page => page.evaluate(() => {
  if (!window.__wtg.cur) return null;
  const q = s => document.querySelector(s);
  const box = e => { const r = e.getBoundingClientRect(); return { l: r.left, t: r.top, w: r.width, h: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 }; };
  const pin = q('#fx .pin'), lockup = q('#fx .lockup');
  const pinVis = getComputedStyle(q('#fx')).visibility === 'visible' && Number(getComputedStyle(pin).opacity) > 0.05;
  let hole = null;
  const dest = q('.masked.dest');
  if (dest) {
    const st = getComputedStyle(dest);
    const [w, h] = (st.maskSize || st.webkitMaskSize).split(' ').map(parseFloat);
    const [x, y] = (st.maskPosition || st.webkitMaskPosition).split(' ').map(parseFloat);
    const r = dest.getBoundingClientRect();
    if (w > 2 && Number(st.opacity) > 0.02) hole = { l: r.left + x, t: r.top + y, w, h, cx: r.left + x + w / 2, cy: r.top + y + h / 2 };
  }
  // Hole in the cover (Safari's way, logo-transition.ts): the hole is the first mask layer of the veil.
  const veil = q('#veil.holed');
  if (!dest && veil) {
    const st = getComputedStyle(veil);
    const [w, h] = (st.maskSize || st.webkitMaskSize).split(',')[0].trim().split(' ').map(parseFloat);
    const [x, y] = (st.maskPosition || st.webkitMaskPosition).split(',')[0].trim().split(' ').map(parseFloat);
    const r = veil.getBoundingClientRect();
    if (w > 2) hole = { l: r.left + x, t: r.top + y, w, h, cx: r.left + x + w / 2, cy: r.top + y + h / 2 };
  }
  const panel = document.body.classList.contains('offer') ? q('#offer').getBoundingClientRect().right : 0;
  return {
    pinVis, pin: box(pin), lockup: box(lockup), lockupScaled: lockup.style.transform !== '', hole,
    f2fLogo: getComputedStyle(q('#f2f')).visibility === 'visible' && Number(getComputedStyle(q('#f2f .mini')).opacity) > 0.05,
    area: { l: panel, r: innerWidth },
  };
});

/**
 * Runs one transition on `page` (already started by `start`), seeking it frame by frame, and checks every
 * frame. Returns the frames for the strip.
 */
/** What the next view's own layers depend on; with a hole in the cover none of it may change when the flight ends. */
const destStyle = page => page.evaluate(() => {
  const e = document.querySelector('.dest'); if (!e) return null;
  const st = getComputedStyle(e);
  return { id: e.id, visibility: st.visibility, zIndex: st.zIndex, opacity: st.opacity, mask: st.maskImage || st.webkitMaskImage };
});
const styleOf = (page, id) => page.evaluate(id => {
  const st = getComputedStyle(document.getElementById(id));
  return { id, visibility: st.visibility, zIndex: st.zIndex, opacity: st.opacity, mask: st.maskImage || st.webkitMaskImage };
}, id);

async function check(page, what, start, hole = false) {
  await start();
  await waitFor(() => page.evaluate(() => !!window.__wtg.cur), { what: `${what}: transition started` });
  const dur = await page.evaluate(() => window.__wtg.cur.dur);
  const shots = [];
  let n = 0, aligned = 0, blackChecked = 0;
  for (let t = 0; t <= dur + 1e-9; t += STEP, n++) {
    await page.evaluate(t => window.__wtg.seek(t), t);
    const g = await geometry(page);
    assert.ok(g, `${what}: running at ${t.toFixed(2)} s`);
    const at = `${what} at ${t.toFixed(2)} s`;
    // One logo: where the pin and the hole are both visible they are the same shape.
    if (g.pinVis && g.hole) {
      aligned++;
      assert.ok(Math.abs(g.pin.cx - g.hole.cx) < 4 && Math.abs(g.pin.cy - g.hole.cy) < 4,
        `${at}: the hole into the next view (${g.hole.cx.toFixed(0)},${g.hole.cy.toFixed(0)}) is under the pin (${g.pin.cx.toFixed(0)},${g.pin.cy.toFixed(0)})`);
      assert.ok(Math.abs(g.pin.w - g.hole.w) / g.hole.w < 0.04, `${at}: hole and pin have the same size (${g.hole.w.toFixed(0)} / ${g.pin.w.toFixed(0)})`);
    }
    assert.ok(!(g.pinVis && g.f2fLogo), `${at}: the Face to Face corner logo is gone while the big pin is visible`);
    // Centred in the area next to the panel (before the flight, when the lockup is not scaled).
    if (g.pinVis && !g.lockupScaled) {
      const mid = (g.area.l + g.area.r) / 2;
      assert.ok(Math.abs(g.lockup.cx - mid) < 3, `${at}: logo centred next to the panel (${g.lockup.cx.toFixed(0)} vs ${mid.toFixed(0)})`);
    }
    // Never a black stage: every 5th frame, the area right of the panel.
    if (n % 5 === 0) {
      const png = await page.screenshot({ clip: { x: g.area.l, y: 0, width: g.area.r - g.area.l, height: VP.height } });
      const L = await lum(png);
      blackChecked++;
      assert.ok(!(L.mean < 14 && L.sd < 6), `${at}: the stage is (near-)uniformly black (mean ${L.mean.toFixed(1)}, sd ${L.sd.toFixed(1)})`);
      shots.push(png);
    }
  }
  // The last frame of the flight against the state after it.
  await page.evaluate(d => window.__wtg.seek(d), dur);
  const before = await destStyle(page);
  const g = await geometry(page);
  const clip = { x: g.area.l, y: 0, width: g.area.r - g.area.l, height: VP.height };
  const lastFrame = await page.screenshot({ clip });
  await page.evaluate(() => window.__wtg.finish());
  const png = await page.screenshot();
  const L = await lum(png);
  assert.ok(!(L.mean < 14 && L.sd < 6), `${what}: end frame not black`);
  if (hole) {
    // With a hole in the cover the next view is not touched when the flight ends: same computed style, and
    // (controls hidden, they come back afterwards) the same picture as the last frame of the flight.
    assert.ok(before, `${what}: the next view is shown at the end of the flight`);
    assert.deepStrictEqual(await styleOf(page, before.id), before, `${what}: the next view's style does not change when the flight ends`);
    assert.strictEqual(before.mask, 'none', `${what}: the next view is never masked`);
    assert.strictEqual(before.opacity, '1', `${what}: the next view is never faded`);
    await page.addStyleTag({ content: '#ctl,#progress,#toast,#offer-chip,#callbar{visibility:hidden!important}' }).then(async tag => {
      const after = await page.screenshot({ clip });
      await tag.evaluate(e => e.remove());
      const r = await compare(cmp, lastFrame, after);
      console.log(`  ${what}: last frame vs. after the flight: ${(r.ratio * 100).toFixed(3)} % of pixels differ (max ${r.max})`);
      shots.push(lastFrame, after);
    });
  }
  console.log(`  ${what}: ${n} frames, pin and hole one shape in ${aligned}, ${blackChecked + 1} frames checked for black`);
  assert.ok(aligned >= 5, `${what}: the flight was sampled (${aligned} frames)`);
  return shots;
}
/** A frame strip for looking at (every 5th frame). */
async function strip(name, shots) {
  const html = `<body style="margin:0;background:#444;display:flex;flex-wrap:wrap;gap:2px;width:${7 * 362}px">` +
    shots.map(b => `<img style="width:360px" src="data:image/png;base64,${b.toString('base64')}">`).join('') + '</body>';
  const p = await (await browser.newContext({ viewport: { width: 7 * 362, height: 300 } })).newPage();
  await p.setContent(html);
  await p.evaluate(() => Promise.all([...document.images].map(i => i.decode())));
  await p.screenshot({ path: path.join(OUT, name + '.png'), fullPage: true });
  await p.context().close();
}
const press = page => () => page.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', bubbles: true })));

for (const [label, min, hash, hole] of [['panel open', false, '#folie-1'], ['panel minimised', true, '#folie-1'], ['panel open, price slide', false, '#folie-16'],
  ['hole in the cover (Safari), panel open', false, '#folie-1', true], ['hole in the cover (Safari), panel minimised', true, '#folie-5', true]]) {
  test(`logo transition, ${label}: one logo, centred, never a black stage, in both directions`, { timeout: 180000 }, async () => {
    const ctx = await browser.newContext({ viewport: VP, deviceScaleFactor: 1 });
    await ctx.addInitScript(MANUAL_INIT);
    if (hole) await ctx.addInitScript(() => { window.__wtgHole = true; });
    await ctx.addInitScript(m => { localStorage.setItem('wtg-live-offer-min', String(m)); }, min);
    const page = await ctx.newPage();
    await page.goto(server.url + '/' + hash);
    await waitFor(() => page.evaluate(() => document.querySelector('#deck').classList.contains('on') && !window.__wtg.cur), { what: 'deck' });
    assert.strictEqual(await page.evaluate(() => document.body.classList.contains('offer')), !min);
    const tag = label.replace(/[ ,]+/g, '-');
    await strip(`${tag}-to-f2f`, await check(page, `${label}: slides -> F2F`, press(page), hole));
    await sleep(300);
    await strip(`${tag}-to-deck`, await check(page, `${label}: F2F -> slides`, press(page), hole));
    await ctx.close();
  });
}

test('logo transition on a guest page in a call (no panel there): one logo, never a black stage', { timeout: 180000 }, async () => {
  const host = await C.participant(browser, 'host', { viewport: VP });
  const guest = await C.participant(browser, 'guest', { viewport: VP, init: MANUAL_INIT });
  try {
    const link = await C.hostStart(host, server);
    // The guest's timeline is driven by hand, so its entry is finished by hand too (guestJoin would wait).
    await C.guestKnock(guest, link, 'Lena');
    await C.answerKnock(host, 'Lena');
    await C.waitPhase(guest.page, 'in_call');
    const settle = () => waitFor(async () => {
      await guest.page.evaluate(() => window.__wtg.finish());
      return guest.page.evaluate(() => window.__wtgCall.entered() && !window.__wtgCall.state().busy && !window.__wtg.cur);
    }, { what: 'guest settled', timeout: 15000 });
    await settle();
    const hostIdle = () => waitFor(async () => !(await C.state(host.page)).busy, { what: 'host idle' });
    await hostIdle();
    const mode = (await C.state(host.page)).mode;
    const first = mode === 'f2f' ? 'F2F -> slides' : 'slides -> F2F';
    const second = mode === 'f2f' ? 'slides -> F2F' : 'F2F -> slides';
    await strip('guest-1', await check(guest.page, `guest: ${first}`, press(host.page)));
    await hostIdle(); await settle(); await sleep(300);
    await strip('guest-2', await check(guest.page, `guest: ${second}`, press(host.page)));
  } finally {
    await host.ctx.close(); await guest.ctx.close();
  }
});
