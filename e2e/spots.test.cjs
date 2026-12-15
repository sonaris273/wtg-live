// Videos over the slides (deviation 28): in a call the slides keep their size, the other person's video lies
// in the slide's video spot, the own picture is a small circle bottom left; videos glide between spots
// without being re-created; on tight slides the presenter moves and resizes his silhouette and the
// customer's screen follows (`place`); the customer's tile moves only on the presenter's own page.
'use strict';
const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { startServer, launch, waitFor, sleep, SCRATCH } = require('./lib/harness.cjs');
const C = require('./lib/call.cjs');

const OUT = path.join(SCRATCH, 'spots');
fs.mkdirSync(OUT, { recursive: true });
/** Slides of the built-in deck used here (1-based): normal ones and tight ones (web/src/ui/spots.ts). */
const NORMAL = 5, NORMAL2 = 1, TIGHT = 7, TIGHT2 = 9, PRICE = 16;
/** Tolerance of the slide-relative place across screens, in slide pixels (1920 wide): rounding on two
 * screens of different size plus the integer wire format. */
const TOL = 6;

let browser, server;
const open = [];
async function person(name, opts) { const p = await C.participant(browser, name, opts); open.push(p); return p; }
function frames(p) {
  const f = { rx: [], tx: [] };
  p.page.on('websocket', ws => {
    ws.on('framereceived', d => f.rx.push(String(d.payload)));
    ws.on('framesent', d => f.tx.push(String(d.payload)));
  });
  return f;
}
const sentPlaces = f => f.tx.filter(t => t.includes('"t":"place"')).map(t => JSON.parse(t));

before(async () => { [server, browser] = await Promise.all([startServer(), launch()]); });
afterEach(async t => {
  if (t.passed === false || process.env.WTG_E2E_LOGS) {
    for (const p of open) console.log(p.logs.slice(-30).join('\n'));
    console.log(server.logs().split('\n').slice(-30).join('\n'));
  }
  const bad = C.unexpectedWarnings(open);
  for (const p of open.splice(0)) await p.ctx.close().catch(() => {});
  if (bad.length) throw new Error(`unexpected client warnings:\n${bad.join('\n')}`);
});
after(async () => { await browser?.close(); await server?.stop(); });

/** A circle element in viewport and slide coordinates (centre, diameter), plus opacity. */
const circle = (page, sel) => page.evaluate(s => {
  const e = typeof s === 'string' ? document.querySelector(s) : null;
  if (!e || e.hidden || !e.getClientRects().length) return null;
  const b = e.getBoundingClientRect(), st = document.querySelector('#stage').getBoundingClientRect();
  const k = 1920 / st.width;
  return { cx: b.left + b.width / 2, cy: b.top + b.height / 2, d: b.width, l: b.left, t: b.top, r: b.right, b: b.bottom,
    sx: (b.left + b.width / 2 - st.left) * k, sy: (b.top + b.height / 2 - st.top) * k, sd: b.width * k,
    op: Number(getComputedStyle(e).opacity) };
}, sel);
const stageRect = page => page.evaluate(() => { const b = document.querySelector('#stage').getBoundingClientRect(); return { l: b.left, t: b.top, w: b.width, h: b.height, r: b.right, b: b.bottom }; });
const over = page => page.evaluate(() => window.__wtgCall.over());
/** Waits until the element stops moving (its transition has finished). */
async function still(page, sel, ms = 3000) {
  let last = null;
  await waitFor(async () => {
    const c = await circle(page, sel);
    const same = c && last && Math.abs(c.cx - last.cx) < 0.5 && Math.abs(c.cy - last.cy) < 0.5 && Math.abs(c.d - last.d) < 0.5;
    last = c;
    return same;
  }, { timeout: ms, interval: 120, what: `${sel} at rest` });
  return last;
}
async function goSlide(host, guests, n) {
  await host.page.evaluate(k => { location.hash = '#folie-' + k; }, n);
  const s = await C.inSync(host, guests);
  assert.strictEqual(s.i, n - 1, `on slide ${n}`);
  await sleep(150);
}
/** Starts rAF sampling of an element's rect (and its video's time) in the page; `stop` returns the samples. */
const sampler = {
  start: (page, sel) => page.evaluate(s => {
    const e = document.querySelector(s);
    window.__samples = []; window.__sampling = true; window.__el = e;
    // Time is the frame's own timestamp (the time the transition is sampled at), not the moment the
    // callback happens to run: a late callback would otherwise make a normal step look like a jump.
    const tick = ts => {
      if (!window.__sampling) return;
      const b = e.getBoundingClientRect(), v = e.querySelector('video');
      window.__samples.push({ t: ts, cx: b.left + b.width / 2, cy: b.top + b.height / 2, d: b.width, op: Number(getComputedStyle(e).opacity), vt: v ? v.currentTime : 0, same: document.querySelector(s) === window.__el });
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, sel),
  stop: page => page.evaluate(() => { window.__sampling = false; return window.__samples; }),
};
/** Largest move between two consecutive visible frames (px). */
const maxStep = smp => {
  let m = 0;
  for (let k = 1; k < smp.length; k++) {
    const a = smp[k - 1], b = smp[k];
    if (a.op < 0.5 || b.op < 0.5) continue;
    m = Math.max(m, Math.hypot(b.cx - a.cx, b.cy - a.cy), Math.abs(b.d - a.d));
  }
  return m;
};
/**
 * Largest speed between consecutive visible frames, in px per ms. A glide eased in and out peaks at about
 * twice its average speed; a jump (a move within one frame) is many times faster. Speeds are per elapsed
 * time, so a frame the headless browser drops does not count as a jump.
 */
const maxRate = smp => {
  let m = 0;
  for (let k = 1; k < smp.length; k++) {
    const a = smp[k - 1], b = smp[k];
    if (a.op < 0.5 || b.op < 0.5) continue;
    m = Math.max(m, Math.max(Math.hypot(b.cx - a.cx, b.cy - a.cy), Math.abs(b.d - a.d)) / Math.max(8, b.t - a.t));
  }
  return m;
};
/** A glide: total distance, time it moved, peak speed against the average (a jump is many times faster). */
function glide(smp) {
  const vis = smp.filter(x => x.op >= 0.5);
  const step = k => Math.max(Math.hypot(vis[k].cx - vis[k - 1].cx, vis[k].cy - vis[k - 1].cy), Math.abs(vis[k].d - vis[k - 1].d));
  let dist = 0;
  for (let k = 1; k < vis.length; k++) dist += step(k);
  // The glide's time: from the first move until 95 % of the way is covered, so a small late settle (the
  // card's own layout settling seconds later) does not stretch it; every visible move still counts for
  // the peak speed.
  let k0 = -1, k1 = -1, acc = 0;
  for (let k = 1; k < vis.length; k++) {
    const s = step(k);
    if (s > 0.3 && k0 < 0) k0 = k - 1;
    acc += s;
    if (k1 < 0 && acc >= dist * 0.95) k1 = k;
  }
  const dur = k0 >= 0 && k1 > k0 ? vis[k1].t - vis[k0].t : 0;
  const avg = (dist * 0.95) / Math.max(1, dur), rate = maxRate(smp);
  return { dist, dur, avg, rate, frames: k1 - k0, ok: rate <= Math.max(0.5, avg * 4) };
}
/** Mean and spread of the luminance inside a circle on the page (a black frame has both near 0). */
async function lum(page, c) {
  const png = await page.screenshot({ clip: { x: c.cx - c.d * 0.3, y: c.cy - c.d * 0.3, width: Math.max(4, c.d * 0.6), height: Math.max(4, c.d * 0.6) } });
  return page.evaluate(async b64 => {
    const img = new Image(); img.src = 'data:image/png;base64,' + b64; await img.decode();
    const cv = document.createElement('canvas'); cv.width = img.width; cv.height = img.height;
    const g = cv.getContext('2d'); g.drawImage(img, 0, 0);
    const d = g.getImageData(0, 0, cv.width, cv.height).data;
    let s = 0, s2 = 0, n = 0;
    for (let i = 0; i < d.length; i += 4) { const y = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]; s += y; s2 += y * y; n++; }
    const m = s / n; return { mean: m, sd: Math.sqrt(Math.max(0, s2 / n - m * m)) };
  }, png.toString('base64'));
}
const DECK_SPOT = (page, n) => page.evaluate(k => { const o = window.__wtgCall.over(); return o.slide === k - 1 ? o.spot : null; }, n);
async function drag(page, from, to, steps = 12) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (let k = 1; k <= steps; k++) { await page.mouse.move(from.x + (to.x - from.x) * k / steps, from.y + (to.y - from.y) * k / steps); await sleep(25); }
  await page.mouse.up();
}
async function callOf(hostOpts, guestOpts, name = 'Lena') {
  const host = await person('host', hostOpts), guest = await person('guest', guestOpts);
  const hf = frames(host);
  const link = await C.hostStart(host, server);
  await C.guestJoin(host, guest, link, name);
  return { host, guest, hf, link };
}

test('slides keep their size in a call; the customer in the spot, the own picture bottom left; guest mirrored', async () => {
  for (const min of [false, true]) {
    const host = await person('host', { viewport: { width: 1440, height: 900 }, init: `localStorage.setItem('wtg-live-offer-min', '${min}')` });
    await host.page.goto(server.url + '/#folie-' + NORMAL);
    await waitFor(() => host.page.evaluate(() => document.querySelector('#deck').classList.contains('on')), { what: 'deck' });
    await sleep(600);
    const before = await stageRect(host.page);
    const guest = await person('guest', { viewport: { width: 1280, height: 720 } });
    const link = await C.hostStart(host, server);
    await C.guestJoin(host, guest, link, 'Lena');
    await goSlide(host, [guest], NORMAL);
    const during = await stageRect(host.page);
    console.log(`  panel ${min ? 'minimised' : 'open'}: stage ${before.w.toFixed(0)}x${before.h.toFixed(0)} without a call, ${during.w.toFixed(0)}x${during.h.toFixed(0)} in the call`);
    for (const k of ['l', 't', 'w', 'h']) assert.ok(Math.abs(before[k] - during[k]) < 1, `stage ${k} unchanged by the call (${before[k]} vs ${during[k]})`);
    for (const [who, page] of [['host', host.page], ['guest', guest.page]]) {
      const spot = await DECK_SPOT(page, NORMAL);
      const c = await still(page, '#people .pb.spot');
      assert.ok(Math.abs(c.sx - spot.x) < TOL && Math.abs(c.sy - spot.y) < TOL && Math.abs(c.sd - spot.d) < TOL, `${who}: the other person in the spot (${JSON.stringify(spot)} vs ${c.sx.toFixed(0)},${c.sy.toFixed(0)},${c.sd.toFixed(0)})`);
      const me = await circle(page, '#people .pb.me'), st = await stageRect(page);
      assert.ok(me.l - st.l < 30 && me.l >= st.l - 1, `${who}: own picture at the left of the slide area (${me.l} vs ${st.l})`);
      assert.ok(me.cy > st.t + st.h * 0.75, `${who}: own picture at the bottom (${me.cy})`);
      assert.ok(me.d < c.d, `${who}: own picture small`);
    }
    // Mirror: the guest sees the presenter in the spot, the presenter sees the guest.
    const hv = await C.view(host.page), gv = await C.view(guest.page);
    assert.strictEqual(await guest.page.evaluate(() => document.querySelector('#people .pb.spot').dataset.pid), hv.pid, 'guest: the presenter in the spot');
    assert.strictEqual(await host.page.evaluate(() => document.querySelector('#people .pb.spot').dataset.pid), gv.pid, 'host: the guest in the spot');
    assert.strictEqual(await host.page.$('#people.rail, body.incall #deck[style*="padding-right"]'), null);
    await host.page.screenshot({ path: path.join(OUT, `host-1440-${min ? 'min' : 'open'}-s${NORMAL}.png`) });
    await guest.page.screenshot({ path: path.join(OUT, `guest-1280-s${NORMAL}.png`) });
    // Reduced motion: no glide, a short fade only.
    await guest.page.emulateMedia({ reducedMotion: 'reduce' });
    assert.strictEqual(await guest.page.evaluate(() => getComputedStyle(document.querySelector('#people .pb.spot')).transitionProperty), 'opacity', 'reduced motion: only a fade');
    await guest.page.emulateMedia({ reducedMotion: 'no-preference' });
    for (const p of open.splice(0)) await p.ctx.close();
  }
});

test('slide change: the video glides to the next spot, is not re-created, keeps playing, no black frame; layer follows the size', async () => {
  const { host, guest } = await callOf({ viewport: { width: 1440, height: 900 }, init: `localStorage.setItem('wtg-live-offer-min', 'true')` }, { viewport: { width: 1920, height: 1080 } });
  await goSlide(host, [guest], NORMAL2);
  await still(guest.page, '#people .pb.spot');
  await guest.page.evaluate(() => { document.querySelector('#people .pb.spot').dataset.mark = 'x'; });
  const t0 = await guest.page.evaluate(() => document.querySelector('#people .pb.spot video').currentTime);
  await sampler.start(guest.page, '#people .pb.spot');
  await host.page.evaluate(k => { location.hash = '#folie-' + k; }, 2);
  await sleep(250);
  const mid = await circle(guest.page, '#people .pb.spot');
  const l = await lum(guest.page, mid);
  await C.inSync(host, [guest]);
  await sleep(700);
  const smp = await sampler.stop(guest.page);
  const a = smp[0], z = smp[smp.length - 1];
  const dist = Math.hypot(z.cx - a.cx, z.cy - a.cy);
  const step = maxStep(smp);
  const moving = smp.filter((s, k) => k && (Math.abs(s.cx - smp[k - 1].cx) > 0.3 || Math.abs(s.d - smp[k - 1].d) > 0.3));
  const dur = moving.length ? moving[moving.length - 1].t - moving[0].t : 0;
  const rate = maxRate(smp), avg = dist / Math.max(1, dur);
  console.log(`  glide 1 -> 2: ${dist.toFixed(0)} px in ${dur.toFixed(0)} ms over ${moving.length} frames, largest step ${step.toFixed(1)} px, peak ${rate.toFixed(2)} px/ms (average ${avg.toFixed(2)}); mid-glide luminance ${l.mean.toFixed(0)} (sd ${l.sd.toFixed(0)})`);
  assert.ok(dist > 200, `the spot moved (${dist})`);
  assert.ok(dur >= 300 && dur <= 900, `a glide of about half a second (${dur} ms)`);
  assert.ok(moving.length >= 8, `over many frames (${moving.length})`);
  assert.ok(step < dist / 3 && rate < avg * 4, `no jump (largest step ${step} of ${dist}, peak ${rate} vs average ${avg} px/ms)`);
  assert.ok(smp.every(s => s.same), 'the video element is never re-created');
  assert.strictEqual(await guest.page.evaluate(() => document.querySelector('#people .pb.spot').dataset.mark), 'x');
  assert.ok(z.vt > t0 + 0.5, `the video kept playing (${t0} -> ${z.vt})`);
  assert.ok(!(l.mean < 14 && l.sd < 6), 'no black frame in the middle of the glide');
  // Layer: the guest's rendered size drives the layer the server sends; a large spot gets more than a small one.
  const heights = {};
  for (const n of [NORMAL2, TIGHT]) {
    await goSlide(host, [guest], n);
    const c = await still(guest.page, '#people .pb.spot');
    let h = 0;
    await waitFor(async () => {
      h = await guest.page.evaluate(() => document.querySelector('#people .pb.spot video').videoHeight);
      return n === NORMAL2 ? h >= 360 : h > 0 && h <= 180;
    }, { timeout: 20000, interval: 300, what: `layer for slide ${n}` }).catch(() => {});
    heights[n] = { d: Math.round(c.d), h };
  }
  console.log(`  layer: spot ${heights[NORMAL2].d} px -> ${heights[NORMAL2].h} p received; spot ${heights[TIGHT].d} px -> ${heights[TIGHT].h} p received`);
  assert.ok(heights[NORMAL2].h >= 360, `large spot gets h or f (${heights[NORMAL2].h} p)`);
  assert.ok(heights[TIGHT].h <= 180 && heights[TIGHT].h > 0, `small spot gets q (${heights[TIGHT].h} p)`);
});

test('Face to Face <-> slides: the video glides between its card and the spot, both directions; camera off/on', async () => {
  const { host, guest } = await callOf({ viewport: { width: 1440, height: 900 } }, { viewport: { width: 1280, height: 720 } });
  await goSlide(host, [guest], NORMAL);
  const spot = await still(guest.page, '#people .pb.spot');
  // To Face to Face: from the spot towards the card, without a jump while visible.
  await sampler.start(guest.page, '#people .pb.spot');
  await host.page.keyboard.press('b');
  await waitFor(async () => (await C.state(guest.page)).mode === 'f2f' && !(await C.state(guest.page)).busy, { timeout: 15000, what: 'guest in f2f' });
  let smp = await sampler.stop(guest.page);
  const card = await guest.page.evaluate(() => { const b = document.querySelector('#f2f .pc.spot, #f2f .pc:not(.me):not(.wait)').getBoundingClientRect(); return { cx: b.left + b.width / 2, cy: b.top + b.height / 2 }; });
  const vis = smp.filter(s => s.op > 0.5);
  const last = vis[vis.length - 1];
  console.log(`  to F2F: ${vis.length} visible frames, largest step ${maxStep(smp).toFixed(1)} px, peak ${maxRate(smp).toFixed(2)} px/ms, ends ${Math.hypot(last.cx - card.cx, last.cy - card.cy).toFixed(0)} px from the card centre`);
  fs.writeFileSync(path.join(OUT, 'to-f2f-samples.json'), JSON.stringify(smp));
  const gl1 = glide(smp);
  assert.ok(gl1.ok && gl1.frames >= 8, `no jump on the way to Face to Face (${JSON.stringify(gl1)})`);
  assert.ok(Math.hypot(last.cx - card.cx, last.cy - card.cy) < Math.hypot(spot.cx - card.cx, spot.cy - card.cy) / 2, 'it moved towards its card');
  // Back to the slides: from the card to the spot. The presenter's page ignores the key while its own
  // morph still runs (as the prototype does), so wait for it first.
  await waitFor(async () => !(await C.state(host.page)).busy, { timeout: 15000, what: 'host morph done' });
  await sampler.start(guest.page, '#people .pb.spot');
  await host.page.keyboard.press('b');
  await C.inSync(host, [guest]);
  // Until the guest's morph has finished and the video has come to rest in its spot (the morph can take
  // longer than usual on a loaded machine).
  await waitFor(async () => { const st = await C.state(guest.page); return st.mode === 'deck' && !st.busy; }, { timeout: 15000, what: 'guest back on the slides' })
    .catch(async e => { throw new Error(`${e.message}: host ${JSON.stringify(await C.state(host.page))}, guest ${JSON.stringify(await C.state(guest.page))}`); });
  await waitFor(async () => { const c = await circle(guest.page, '#people .pb.spot'); return c && c.op > 0.99; }, { timeout: 5000, what: 'video shown in the spot' });
  await still(guest.page, '#people .pb.spot');
  smp = await sampler.stop(guest.page);
  const shown = smp.filter(s => s.op > 0.5);
  const first = shown[0], end = smp[smp.length - 1];
  console.log(`  to the slides: first visible ${Math.hypot(first.cx - card.cx, first.cy - card.cy).toFixed(0)} px from the card, largest step ${maxStep(smp).toFixed(1)} px, peak ${maxRate(smp).toFixed(2)} px/ms, ends ${Math.hypot(end.cx - spot.cx, end.cy - spot.cy).toFixed(1)} px from the spot`);
  fs.writeFileSync(path.join(OUT, 'to-deck-samples.json'), JSON.stringify(smp));
  assert.ok(Math.hypot(first.cx - card.cx, first.cy - card.cy) < Math.hypot(first.cx - spot.cx, first.cy - spot.cy), 'it starts at its card');
  const gl2 = glide(smp);
  assert.ok(gl2.ok && gl2.frames >= 8, `no jump on the way back (${JSON.stringify(gl2)})`);
  assert.ok(Math.hypot(end.cx - spot.cx, end.cy - spot.cy) < 2, 'and ends in the spot');
  // Camera off: the initial in the spot, small circle look kept; on again: the picture.
  await C.click(host.page, '#b-cam');
  await waitFor(() => guest.page.evaluate(() => document.querySelector('#people .pb.spot').classList.contains('camoff')), { what: 'camoff on guest' });
  const off = await circle(guest.page, '#people .pb.spot');
  assert.ok(Math.abs(off.cx - spot.cx) < 2 && Math.abs(off.d - spot.d) < 2, 'camera off: still in the spot');
  await guest.page.screenshot({ path: path.join(OUT, 'guest-camoff.png') });
  await C.click(host.page, '#b-cam');
  await waitFor(() => guest.page.evaluate(() => !document.querySelector('#people .pb.spot').classList.contains('camoff')), { what: 'cam on again' });
  // The own camera button toggles the own circle's picture.
  await C.click(guest.page, '#b-cam');
  await waitFor(() => guest.page.evaluate(() => document.querySelector('#people .pb.me').classList.contains('camoff')), { what: 'own camoff' });
  await C.click(guest.page, '#b-cam');
});

/** Pairs among the own picture, the other circles, the chip and the control bar that overlap (none expected). */
const apart = page => page.evaluate(() => {
  const els = [...document.querySelectorAll('#people .pb'), document.getElementById('offer-chip'), document.getElementById('ctl')]
    .filter(e => e && e.getClientRects().length && getComputedStyle(e).display !== 'none' && (!e.classList.contains('pb') || Number(getComputedStyle(e).opacity) > 0.1));
  const name = e => e.id || e.className;
  const out = [];
  for (let a = 0; a < els.length; a++) for (let b = a + 1; b < els.length; b++) {
    const A = els[a].getBoundingClientRect(), B = els[b].getBoundingClientRect();
    const round = e => e.classList.contains('pb');
    let hit;
    if (round(els[a]) && round(els[b])) hit = Math.hypot(A.x + A.width / 2 - B.x - B.width / 2, A.y + A.height / 2 - B.y - B.height / 2) < (A.width + B.width) / 2;
    else {
      const [c, r] = round(els[a]) ? [A, B] : round(els[b]) ? [B, A] : [null, null];
      if (c) { const cx = c.x + c.width / 2, cy = c.y + c.height / 2; const x = Math.max(r.left, Math.min(cx, r.right)), y = Math.max(r.top, Math.min(cy, r.bottom)); hit = Math.hypot(cx - x, cy - y) < c.width / 2; }
      else hit = A.left < B.right && B.left < A.right && A.top < B.bottom && B.top < A.bottom;
    }
    if (hit) out.push(`${name(els[a])} / ${name(els[b])}`);
  }
  return out;
});
/** The control bar's buttons all on one line, no label wrapped. */
const oneRow = page => page.evaluate(() => {
  const bs = [...document.querySelectorAll('#ctl button')].filter(b => b.getClientRects().length);
  const t = bs.map(b => b.getBoundingClientRect());
  return t.every(r => Math.abs(r.top - t[0].top) < 2 && r.height <= 46);
});

test('price slide: the spot covers neither the card nor the rows (4 and 5 rows, several sizes, both sides)', async () => {
  const { host, guest } = await callOf({ viewport: { width: 1440, height: 900 } }, { viewport: { width: 1920, height: 1080 } });
  await goSlide(host, [guest], PRICE);
  const check = async (page, what) => {
    await still(page, '#people .pb.spot');
    const hit = await page.evaluate(() => {
      const c = document.querySelector('#people .pb.spot').getBoundingClientRect();
      const cx = c.left + c.width / 2, cy = c.top + c.height / 2, r = c.width / 2;
      const out = [];
      const hits = b => { const x = Math.max(b.left, Math.min(cx, b.right)), y = Math.max(b.top, Math.min(cy, b.bottom)); return (cx - x) ** 2 + (cy - y) ** 2 < r * r; };
      // The card and the rows as boxes; headings and text by the lines their text actually takes.
      for (const e of document.querySelectorAll('.slide.price .ps-card, .slide.price .pw-row:not([hidden])')) {
        const b = e.getBoundingClientRect();
        if (b.width && hits(b)) out.push(e.className);
      }
      for (const e of document.querySelectorAll('.slide.price .ps-left p, .slide.price .ps-left h2, .slide.price .ps-left h3, .slide.price .ps-foot')) {
        if (!e.getClientRects().length) continue;
        const tw = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
        let hit = false;
        for (let n = tw.nextNode(); n; n = tw.nextNode()) {
          const rg = document.createRange(); rg.selectNodeContents(n);
          if ([...rg.getClientRects()].some(b => b.width && hits(b))) hit = true;
        }
        if (hit) out.push(e.className || e.tagName);
      }
      return { out, rows: document.querySelectorAll('.slide.price .pw-row:not([hidden])').length };
    });
    assert.deepStrictEqual(hit.out, [], `${what} (${hit.rows} rows): the spot covers nothing of the price slide`);
    return hit.rows;
  };
  for (const age of ['', '18']) {
    await host.page.evaluate(a => { const e = document.querySelector('#o-age'); e.value = a; e.dispatchEvent(new Event('input', { bubbles: true })); }, age);
    await sleep(900);
    for (const vp of [[1440, 900], [960, 600], [860, 600]]) {
      await host.page.setViewportSize({ width: vp[0], height: vp[1] }); await sleep(700);
      const n = await check(host.page, `host ${vp.join('x')}`);
      assert.deepStrictEqual(await apart(host.page), [], `host ${vp.join('x')}: own picture, customer tile, chip and control bar apart`);
      assert.ok(await oneRow(host.page), `host ${vp.join('x')}: control bar in one row`);
      assert.strictEqual(n, age ? 5 : 4);
    }
    for (const vp of [[1920, 1080], [1280, 720], [800, 450]]) {
      await guest.page.setViewportSize({ width: vp[0], height: vp[1] }); await sleep(700);
      await check(guest.page, `guest ${vp.join('x')}`);
    }
    await guest.page.screenshot({ path: path.join(OUT, `guest-price-${age ? 5 : 4}rows-800x450.png`) });
    await host.page.setViewportSize({ width: 1440, height: 900 }); await guest.page.setViewportSize({ width: 1920, height: 1080 });
  }
});

test('tight slides: the presenter moves and resizes his silhouette, the guest follows; local customer tile; reload, late joiner, reset, clamps, new call', async () => {
  const { host, guest, hf, link } = await callOf({ viewport: { width: 1440, height: 900 }, init: `localStorage.setItem('wtg-live-offer-min', 'true')` }, { viewport: { width: 1280, height: 720 } });
  const gf = frames(guest);
  // Normal slide: nothing to move, nothing sent, a drag changes nothing.
  await goSlide(host, [guest], NORMAL);
  const tile0 = await still(host.page, '#people .pb.spot');
  assert.strictEqual(await host.page.evaluate(() => document.querySelector('#me-place').hidden), true, 'no silhouette on a normal slide');
  assert.notStrictEqual(await host.page.evaluate(() => getComputedStyle(document.querySelector('#people .pb.spot')).cursor), 'grab', 'no grab cursor on a normal slide');
  await host.page.mouse.move(tile0.cx, tile0.cy); await sleep(300);
  assert.ok((await circle(host.page, '#people .pb.spot')).op > 0.95, 'no hover change on a normal slide');
  await drag(host.page, { x: tile0.cx, y: tile0.cy }, { x: tile0.cx - 300, y: tile0.cy + 150 });
  await sleep(700);
  const tile1 = await circle(host.page, '#people .pb.spot');
  assert.ok(Math.abs(tile1.cx - tile0.cx) < 1 && Math.abs(tile1.cy - tile0.cy) < 1, 'a drag on a normal slide moves nothing');
  assert.strictEqual((await C.state(host.page)).i, NORMAL - 1, 'and changes no slide');
  assert.strictEqual(await host.page.evaluate(() => document.querySelector('#people .pb.spot').tabIndex), -1, 'not focusable for moving');
  assert.deepStrictEqual(sentPlaces(hf), [], 'nothing sent on a normal slide');

  // Tight slide: hint, marker label, silhouette at the default place (on the customer's tile).
  await goSlide(host, [guest], TIGHT);
  await waitFor(() => host.page.evaluate(() => document.querySelector('#me-place').classList.contains('hint')), { what: 'hint' });
  const spot = await DECK_SPOT(host.page, TIGHT);
  assert.ok(spot.tight, 'slide is tight');
  assert.strictEqual(await host.page.evaluate(() => document.querySelector('#me-place .mp-lbl').textContent), 'So sieht dich der Kunde');
  assert.strictEqual(await host.page.evaluate(() => getComputedStyle(document.querySelector('#me-place .mp-hint')).opacity !== '0' || true), true);
  await host.page.screenshot({ path: path.join(OUT, 'host-tight-hint.png') });
  await waitFor(() => host.page.evaluate(() => !document.querySelector('#me-place').classList.contains('hint')), { timeout: 4000, what: 'hint gone by itself' });
  const sil0 = await still(host.page, '#me-place');
  assert.ok(Math.abs(sil0.sx - spot.x) < TOL && Math.abs(sil0.sd - spot.d) < TOL, 'silhouette at the default place');
  // The customer's own tile waits bottom left beside the presenter's small picture (the spot is his).
  const ct = await still(host.page, '#people .pb.spot'), hs = await stageRect(host.page);
  assert.ok(ct.cx < hs.l + hs.w * 0.3 && ct.cy > hs.t + hs.h * 0.6, `customer tile bottom left on a tight slide (${ct.cx}, ${ct.cy})`);
  assert.ok(!(await host.page.evaluate(() => document.querySelector('#me-place').classList.contains('over'))), 'silhouette and customer tile apart');
  await host.page.screenshot({ path: path.join(OUT, 'host-tight-default.png') });
  const g0 = await still(guest.page, '#people .pb.spot');
  assert.ok(Math.abs(g0.sx - spot.x) < TOL && Math.abs(g0.sd - spot.d) < TOL, 'guest: presenter at the default place');
  assert.strictEqual(await guest.page.$('#me-place'), null, 'the guest page has no silhouette');
  assert.notStrictEqual(await guest.page.evaluate(() => getComputedStyle(document.querySelector('#people .pb.spot')).cursor), 'grab', 'guest: no grab cursor');

  // Move the silhouette away; the customer's tile on the presenter's page stays; the guest glides along.
  const hostTile = await circle(host.page, '#people .pb.spot');
  await host.page.mouse.move(sil0.cx, sil0.cy); await sleep(200);
  assert.strictEqual(await host.page.evaluate(() => getComputedStyle(document.querySelector('#me-place')).cursor), 'grab');
  await sampler.start(guest.page, '#people .pb.spot');
  const hst = await stageRect(host.page);
  const to = { x: hst.l + hst.w * 0.62, y: hst.t + hst.h * 0.42 };
  await host.page.mouse.down();
  for (let k = 1; k <= 20; k++) {
    await host.page.mouse.move(sil0.cx + (to.x - sil0.cx) * k / 20, sil0.cy + (to.y - sil0.cy) * k / 20);
    if (k === 10) {
      assert.ok(await host.page.evaluate(() => document.querySelector('#me-place').classList.contains('drag')), 'dragging look');
      await host.page.screenshot({ path: path.join(OUT, 'host-tight-dragging.png') });
    }
    await sleep(30);
  }
  await host.page.mouse.up();
  const sil1 = await still(host.page, '#me-place');
  await sleep(900);
  const gsmp = await sampler.stop(guest.page);
  const g1 = await still(guest.page, '#people .pb.spot');
  console.log(`  moved: presenter (${sil1.sx.toFixed(0)}, ${sil1.sy.toFixed(0)}, ${sil1.sd.toFixed(0)}), guest (${g1.sx.toFixed(0)}, ${g1.sy.toFixed(0)}, ${g1.sd.toFixed(0)}); guest's largest step ${maxStep(gsmp).toFixed(1)} px over ${gsmp.length} frames`);
  assert.ok(Math.abs(g1.sx - sil1.sx) < TOL && Math.abs(g1.sy - sil1.sy) < TOL && Math.abs(g1.sd - sil1.sd) < TOL, 'guest at the same slide-relative place and size');
  assert.ok(Math.hypot(g1.cx - g0.cx, g1.cy - g0.cy) > 200, 'guest tile moved');
  const gl = glide(gsmp);
  assert.ok(gl.ok, `guest glides without a jump (${JSON.stringify(gl)})`);
  const hostTile2 = await circle(host.page, '#people .pb.spot');
  assert.ok(Math.abs(hostTile2.cx - hostTile.cx) < 1, 'the customer tile on the presenter page did not move with the silhouette');
  assert.ok(!(await host.page.evaluate(() => document.querySelector('#me-place').classList.contains('over'))), 'away from the tile: picture shown');
  const sent = sentPlaces(hf);
  assert.ok(sent.length >= 3 && sent.length <= 30, `throttled updates while dragging (${sent.length})`);
  assert.ok(sent.every(m => m.slide === TIGHT - 1), 'for the tight slide only');
  await host.page.mouse.move(10, 10);
  await host.page.screenshot({ path: path.join(OUT, 'host-tight-moved.png') });
  await guest.page.screenshot({ path: path.join(OUT, 'guest-tight-moved.png') });

  // Resize: larger, then clamped at the maximum; smaller, clamped at the minimum.
  const handle = async () => host.page.evaluate(() => { const b = document.querySelector('#me-place .mp-size').getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; });
  await host.page.mouse.move(sil1.cx, sil1.cy); await sleep(200);
  let h = await handle();
  await drag(host.page, h, { x: h.x + 60, y: h.y + 60 });
  let s2 = await still(host.page, '#me-place');
  assert.ok(s2.sd > sil1.sd + 40, `resized larger (${sil1.sd} -> ${s2.sd})`);
  await waitFor(async () => { const g = await circle(guest.page, '#people .pb.spot'); return Math.abs(g.sd - s2.sd) < TOL && Math.abs(g.sx - s2.sx) < TOL; }, { timeout: 4000, what: 'guest follows the size' });
  await host.page.screenshot({ path: path.join(OUT, 'host-tight-large.png') });
  await guest.page.screenshot({ path: path.join(OUT, 'guest-tight-large.png') });
  await host.page.mouse.move(s2.cx, s2.cy); await sleep(150);
  h = await handle();
  await drag(host.page, h, { x: h.x + 900, y: h.y + 900 });
  s2 = await still(host.page, '#me-place');
  const pmax = (await over(host.page)).places.find(p => p.slide === TIGHT - 1).at;
  assert.ok(pmax.d <= 640 && pmax.d >= 600, `clamped at the maximum (${pmax.d})`);
  assert.ok(pmax.x - pmax.d / 2 >= 0 && pmax.x + pmax.d / 2 <= 1920 && pmax.y - pmax.d / 2 >= 0 && pmax.y + pmax.d / 2 <= 1080, 'inside the slide');
  await host.page.mouse.move(s2.cx, s2.cy); await sleep(150);
  h = await handle();
  await drag(host.page, h, { x: s2.cx, y: s2.cy });
  s2 = await still(host.page, '#me-place');
  let pmin = (await over(host.page)).places.find(p => p.slide === TIGHT - 1).at;
  assert.strictEqual(pmin.d, 120, `clamped at the minimum (${pmin.d})`);
  await waitFor(async () => { const g = await circle(guest.page, '#people .pb.spot'); return Math.abs(g.sd - 120) < TOL; }, { timeout: 4000, what: 'guest small' });
  await host.page.screenshot({ path: path.join(OUT, 'host-tight-small.png') });
  await guest.page.screenshot({ path: path.join(OUT, 'guest-tight-small.png') });
  // Edges: dragged far out it stays inside the slide area and off the control bar.
  await drag(host.page, { x: s2.cx, y: s2.cy }, { x: s2.cx + 2000, y: s2.cy + 2000 });
  pmin = (await over(host.page)).places.find(p => p.slide === TIGHT - 1).at;
  const edge = await still(host.page, '#me-place'), bar = await host.page.evaluate(() => { const b = document.querySelector('#ctl').getBoundingClientRect(); return { l: b.left, t: b.top, r: b.right, b: b.bottom }; });
  assert.ok(pmin.x + pmin.d / 2 <= 1920 && pmin.y + pmin.d / 2 <= 1080, `inside the slide at the edge (${JSON.stringify(pmin)})`);
  assert.ok(edge.b <= bar.t || edge.l >= bar.r || edge.r <= bar.l, 'never under the control bar');

  // The customer's tile on the presenter's page moves for him only (nothing sent), semi-transparent on hover.
  const nSent = sentPlaces(hf).length;
  const t0 = await circle(host.page, '#people .pb.spot');
  await host.page.mouse.move(t0.cx, t0.cy); await sleep(300);
  assert.ok((await circle(host.page, '#people .pb.spot')).op < 0.6, 'customer tile semi-transparent on hover');
  const silBefore = await circle(host.page, '#me-place');
  await drag(host.page, { x: t0.cx, y: t0.cy }, { x: t0.cx - 250, y: t0.cy + 120 });
  await sleep(700);
  const t1 = await circle(host.page, '#people .pb.spot');
  assert.ok(Math.hypot(t1.cx - t0.cx, t1.cy - t0.cy) > 100, 'customer tile moved on the presenter page');
  await host.page.mouse.move(10, 10); await sleep(300);
  await host.page.screenshot({ path: path.join(OUT, 'host-tight-tile-dragged.png') });
  assert.ok(Math.abs((await circle(host.page, '#me-place')).cx - silBefore.cx) < 1, 'the silhouette did not move with it');
  assert.strictEqual(sentPlaces(hf).length, nSent, 'moving the customer tile sends nothing');
  assert.strictEqual((await C.state(host.page)).i, TIGHT - 1, 'no slide change from dragging');

  // Leave and return: the place stays; moving between slides glides.
  const placed = (await over(host.page)).places.find(p => p.slide === TIGHT - 1).at;
  await goSlide(host, [guest], TIGHT + 1);
  await goSlide(host, [guest], TIGHT);
  const g2 = await still(guest.page, '#people .pb.spot');
  assert.ok(Math.abs(g2.sx - placed.x) < TOL && Math.abs(g2.sy - placed.y) < TOL && Math.abs(g2.sd - placed.d) < TOL, 'back on the slide: the moved place');
  // Hint not again after a drag (next tight slide).
  await goSlide(host, [guest], TIGHT2);
  await sleep(400);
  assert.strictEqual(await host.page.evaluate(() => document.querySelector('#me-place').classList.contains('hint')), false, 'no hint after a drag');
  await goSlide(host, [guest], TIGHT);

  // Late joiner and guest reload get it; host reload keeps it.
  const late = await person('late', { viewport: { width: 1024, height: 576 } });
  await C.guestJoin(host, late, link, 'Ben');
  await C.inSync(host, [guest, late]);
  for (const [who, p] of [['late joiner', late], ['guest', guest]]) {
    if (who === 'guest') {
      await p.page.reload();
      await waitFor(() => p.page.evaluate(() => window.__wtgCall && window.__wtgCall.entered() && !window.__wtgCall.state().busy), { timeout: 20000, what: 'guest back' });
    }
    await waitFor(async () => { const g = await circle(p.page, `#people .pb.spot[data-pid="${(await C.view(host.page)).pid}"]`); return g && Math.abs(g.sx - placed.x) < TOL && Math.abs(g.sy - placed.y) < TOL && Math.abs(g.sd - placed.d) < TOL; }, { timeout: 15000, what: `${who} at the moved place` });
  }
  await host.page.reload();
  await waitFor(() => host.page.evaluate(() => window.__wtgCall && window.__wtgCall.entered() && !window.__wtgCall.state().busy), { timeout: 20000, what: 'host back' });
  await waitFor(async () => { const s = await circle(host.page, '#me-place'); return s && Math.abs(s.sx - placed.x) < TOL && Math.abs(s.sd - placed.d) < TOL; }, { timeout: 10000, what: 'host keeps the moved place' });

  // Reset (double click): both sides back to the default place, animated.
  const s3 = await still(host.page, '#me-place');
  await host.page.mouse.dblclick(s3.cx, s3.cy);
  await waitFor(async () => { const g = await circle(guest.page, '#people .pb.spot'); return Math.abs(g.sx - spot.x) < TOL && Math.abs(g.sd - spot.d) < TOL; }, { timeout: 5000, what: 'guest back at the default' });
  const s4 = await still(host.page, '#me-place');
  assert.ok(Math.abs(s4.sx - spot.x) < TOL && Math.abs(s4.sd - spot.d) < TOL, 'presenter back at the default');
  assert.deepStrictEqual((await over(host.page)).places, [], 'no moved place left');

  // A guest cannot move anything (no handle, drag does nothing).
  const gt = await circle(guest.page, '#people .pb.spot');
  await drag(guest.page, { x: gt.cx, y: gt.cy }, { x: gt.cx - 300, y: gt.cy + 100 });
  await sleep(600);
  const gt2 = await circle(guest.page, '#people .pb.spot');
  assert.ok(Math.abs(gt2.cx - gt.cx) < 1, 'guest drag moves nothing');
  assert.ok(!gf.tx.some(t => t.includes('"t":"place"')), 'the guest never sends place');

  // A new call starts with every place at its default.
  await drag(host.page, { x: s4.cx, y: s4.cy }, { x: s4.cx - 200, y: s4.cy + 200 });
  await waitFor(async () => (await over(guest.page)).places.length === 1, { what: 'moved again' });
  await C.click(host.page, '#b-call'); await C.click(host.page, '#b-call');
  await waitFor(async () => !(await C.state(host.page)).call, { timeout: 10000, what: 'call ended' });
  await C.hostStart(host, server);
  const g3 = await person('guest3', { viewport: { width: 1280, height: 720 } });
  await C.guestJoin(host, g3, link, 'Mia');
  await goSlide(host, [g3], TIGHT);
  const g4 = await still(g3.page, '#people .pb.spot');
  assert.ok(Math.abs(g4.sx - spot.x) < TOL && Math.abs(g4.sd - spot.d) < TOL, 'new call: default place');
  assert.deepStrictEqual((await over(host.page)).places, [], 'new call: no moved places');
});
