// The seller's offer panel and the live price slide (deviation 26), with media stubbed: the panel exists
// only for the presenter, guests receive only the computed price figures, slide 16 follows the panel live,
// late joiners and reloads keep the price, the panel shrinks the stage, keys in it do not page.
'use strict';
const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { startServer, launch, waitFor, sleep, SCRATCH } = require('./lib/harness.cjs');
const C = require('./lib/call.cjs');
const F = require('../web/src/offer/formula.ts');

const OUT = path.join(SCRATCH, 'offer');
fs.mkdirSync(OUT, { recursive: true });
const WIDE = { viewport: { width: 1440, height: 900 } };
/** Keys of the inputs; none of them may ever reach a guest or the server. */
const SECRET_KEYS = ['"age"', '"levels"', '"work"', '"degree"', '"skill"', '"english"'];
const PRICE_KEYS = ['aprTenths', 'listMonthly', 'monthly', 'months', 'offer', 'total'];

let browser, server;
const open = [];
async function person(name, opts) { const p = await C.participant(browser, name, opts); open.push(p); return p; }
/** Records the WebSocket frames a page receives and sends. */
function frames(p) {
  const f = { rx: [], tx: [] };
  p.page.on('websocket', ws => {
    ws.on('framereceived', d => f.rx.push(String(d.payload)));
    ws.on('framesent', d => f.tx.push(String(d.payload)));
  });
  return f;
}

before(async () => {
  [server, browser] = await Promise.all([startServer({ env: { WTG_MEDIA: '0' } }), launch()]);
});
afterEach(async t => {
  if (t.passed === false || process.env.WTG_E2E_LOGS) {
    for (const p of open) console.log(p.logs.slice(-40).join('\n'));
    console.log(server.logs().split('\n').slice(-40).join('\n'));
  }
  const bad = C.unexpectedWarnings(open);
  for (const p of open.splice(0)) await p.ctx.close().catch(() => {});
  if (bad.length) throw new Error(`unexpected client warnings:\n${bad.join('\n')}`);
});
after(async () => { await browser?.close(); await server?.stop(); });

const priceOn = page => page.evaluate(() => {
  const r = document.querySelector('.slide.price .pslide');
  const t = f => r.querySelector(`[data-f="${f}"]`).textContent;
  return { offer: Number(r.dataset.offer), monthly: Number(r.dataset.monthly), offerText: t('offer'), monthlyText: t('monthly'), saveText: t('save'), pct: t('pct') };
});
const expected = input => F.computePrice(input);
const input = (levels, age = null) => ({ age, levels: { ...F.defaultInput().levels, ...levels } });
async function toSlide16(host, guests) {
  await host.page.evaluate(() => { location.hash = '#folie-16'; });
  const s = await C.inSync(host, guests);
  assert.strictEqual(s.i, 15, 'on slide 16');
}
/** Sets a slider with the keyboard (focus, then arrow keys) and returns the slide index before and after. */
async function slide(page, q, from, to) {
  const before = (await C.state(page)).i;
  await page.focus(`#o-${q}`);
  const key = to > from ? 'ArrowRight' : 'ArrowLeft';
  for (let k = 0; k < Math.abs(to - from); k++) await page.keyboard.press(key);
  await sleep(1000); // a slide change would have started by now
  return [before, (await C.state(page)).i];
}

test('offer panel: only the presenter has it; slide 16 follows it live; guests get only the figures', async () => {
  const host = await person('host', WIDE), guest = await person('guest');
  const hf = frames(host), gf = frames(guest);
  const link = await C.hostStart(host, server);
  await C.guestJoin(host, guest, link, 'Lena');
  await toSlide16(host, [guest]);

  // The guest page has no panel, no chip, no slider, no age field, not even hidden.
  const dom = await guest.page.evaluate(() => ({
    panel: !!document.querySelector('#offer, #offer-chip, #o-age, input[type=range]'),
    html: document.documentElement.outerHTML,
    bodyOffer: document.body.classList.contains('offer'),
  }));
  assert.strictEqual(dom.panel, false, 'no panel element in the guest DOM');
  assert.strictEqual(dom.bodyOffer, false);
  for (const label of ['Arbeitserfahrung', 'Englischlevel', 'Alter (Jahre)']) assert.ok(!dom.html.includes(label), `guest DOM has no "${label}"`);

  // Before anything is touched: the all-5 default, as on the IT team's page.
  const d = expected(F.defaultInput());
  let g = await priceOn(guest.page);
  assert.deepStrictEqual([g.offer, g.offerText, g.monthlyText, g.saveText, g.pct], [d.offer, '932,33 €', '83 €', '266,67 €', '−22,2 %']);

  // The seller: age 18, Arbeitserfahrung 8 (arrow keys in the focused slider), then Englischlevel 10.
  await host.page.fill('#o-age', '18');
  const [i0, i1] = await slide(host.page, 'work', 5, 8);
  assert.deepStrictEqual([i0, i1], [15, 15], 'arrow keys in a focused slider do not change the slide');
  await host.page.focus('#o-age');
  for (const k of ['ArrowRight', 'ArrowLeft', ' ', 'b', 'g', 'PageDown']) await host.page.keyboard.press(k);
  await sleep(800);
  assert.strictEqual((await C.state(host.page)).i, 15, 'keys in the age field do not change the slide');
  assert.strictEqual((await C.state(host.page)).mode, 'deck', 'B in the age field does not open Face to Face');
  assert.strictEqual(await host.page.inputValue('#o-age'), '18', 'letters and spaces are not taken as an age');
  await waitFor(async () => (await priceOn(guest.page)).offer === expected(input({ work: 8 }, 18)).offer, { what: 'guest price after age and slider' });

  // Delay: the last slider step until the guest's slide has the figures, and until its numbers settle.
  await host.page.focus('#o-english');
  for (let k = 0; k < 4; k++) await host.page.keyboard.press('ArrowRight');
  const want = expected(input({ work: 8, english: 9 }, 18));
  const t0 = Date.now();
  await host.page.keyboard.press('ArrowRight');
  const last = expected(input({ work: 8, english: 10 }, 18));
  assert.notStrictEqual(want.offer, last.offer);
  await waitFor(async () => (await priceOn(guest.page)).offer === last.offer, { timeout: 5000, interval: 10, what: 'guest gets the new price' });
  const tData = Date.now() - t0;
  await waitFor(async () => (await priceOn(guest.page)).offerText === F.euros(last.offer), { timeout: 5000, interval: 10, what: 'guest shows the new price' });
  const tShown = Date.now() - t0;
  g = await priceOn(guest.page);
  const h = await priceOn(host.page);
  console.log(`  price to the guest: figures after ${tData} ms, numbers settled after ${tShown} ms; ${g.offerText}, ${g.monthlyText}/Monat, ${g.pct}`);
  assert.deepStrictEqual([g.offer, g.monthly, g.offerText, g.saveText], [last.offer, last.monthly, F.euros(last.offer), F.euros(last.total - last.offer)]);
  assert.deepStrictEqual([h.offer, h.offerText], [g.offer, g.offerText], 'host slide shows the same');
  assert.ok(tData <= 1000, `guest has the new price within 1 s (${tData} ms)`);
  // The panel's own summary and the slider badge.
  assert.strictEqual(await C.text(host.page, '#offer .o-m b'), `${last.monthly} €/Monat`);
  assert.strictEqual(await C.text(host.page, '#offer [data-v="english"]'), '10/10');

  // Frames: the guest never received (and the host never sent) the inputs; prices are the six figures.
  await sleep(300);
  for (const [who, list] of [['guest received', gf.rx], ['host sent', hf.tx], ['host received', hf.rx]]) {
    const leak = list.filter(m => SECRET_KEYS.some(k => m.includes(k)));
    assert.deepStrictEqual(leak, [], `${who}: no frame with slider values or age`);
  }
  const prices = gf.rx.map(m => JSON.parse(m)).filter(m => m.t === 'price');
  assert.ok(prices.length >= 3, `guest received price messages (${prices.length})`);
  for (const m of prices) assert.deepStrictEqual(Object.keys(m.price).sort(), PRICE_KEYS, 'only the computed figures');
  const joined = gf.rx.map(m => JSON.parse(m)).filter(m => m.t === 'joined');
  for (const m of joined) assert.ok(!('levels' in m) && !('age' in m));
  console.log(`  frames checked: guest received ${gf.rx.length} (${prices.length} price), host sent ${hf.tx.length}`);
});

test('offer price: late joiner, guest reload and presenter reload keep it; the presenter keeps his inputs', async () => {
  const host = await person('host', WIDE), guest = await person('guest');
  const link = await C.hostStart(host, server);
  await C.guestJoin(host, guest, link, 'Lena');
  await toSlide16(host, [guest]);
  await host.page.fill('#o-age', '30');
  await slide(host.page, 'skill', 5, 2);
  await slide(host.page, 'degree', 5, 9);
  const want = expected(input({ skill: 2, degree: 9 }, 30));
  await waitFor(async () => (await priceOn(guest.page)).offer === want.offer, { what: 'guest price' });

  const late = await person('late');
  const lf = frames(late);
  await C.guestJoin(host, late, link, 'Ben');
  let p = await priceOn(late.page);
  assert.strictEqual(p.offer, want.offer, 'late joiner sees the current price');
  assert.ok(lf.rx.some(m => m.includes('"t":"joined"') && m.includes(`"offer":${want.offer}`)), 'it came in the snapshot');
  assert.ok(!lf.rx.some(m => SECRET_KEYS.some(k => m.includes(k))));

  await guest.page.reload();
  await C.waitPhase(guest.page, 'in_call');
  await waitFor(async () => (await priceOn(guest.page)).offer === want.offer, { what: 'guest after reload' });

  await host.page.reload();
  await C.waitPhase(host.page, 'in_call');
  await waitFor(() => host.page.evaluate(() => window.__wtgCall.entered()), { what: 'host back' });
  const kept = await host.page.evaluate(() => ({
    age: document.querySelector('#o-age').value,
    levels: Object.fromEntries([...document.querySelectorAll('#offer input[type=range]')].map(r => [r.dataset.q, Number(r.value)])),
  }));
  assert.deepStrictEqual(kept, { age: '30', levels: { work: 5, degree: 9, skill: 2, english: 5 } }, 'presenter keeps his inputs after a reload');
  p = await priceOn(host.page);
  assert.strictEqual(p.offer, want.offer);
  await sleep(1000);
  for (const pg of [guest.page, late.page]) assert.strictEqual((await priceOn(pg)).offer, want.offer, 'guests keep the price over the presenter reload');
  // Still live after the reload.
  await slide(host.page, 'work', 5, 6);
  const next = expected(input({ skill: 2, degree: 9, work: 6 }, 30));
  await waitFor(async () => (await priceOn(late.page)).offer === next.offer, { what: 'live after host reload' });
});

const rect = (page, sel) => page.evaluate(s => { const e = document.querySelector(s); if (!e) return null; const r = e.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height, vis: getComputedStyle(e).display !== 'none' && !e.hidden }; }, sel);

test('offer panel: minimise and restore change the stage; remembered; F2F and call rail make room', async () => {
  const host = await person('host', WIDE);
  await host.page.goto(server.url + '/#folie-5');
  await waitFor(() => host.page.evaluate(() => document.querySelector('#deck').classList.contains('on')), { what: 'deck' });
  let panel = await rect(host.page, '#offer'), stage = await rect(host.page, '#stage');
  console.log(`  open: panel ${panel.w.toFixed(0)} px, stage ${stage.w.toFixed(0)}x${stage.h.toFixed(0)} at x ${stage.l.toFixed(0)}`);
  assert.ok(panel.vis && panel.w >= 240 && panel.w <= 300, `panel 240-300 px wide at 1440 (${panel.w})`);
  assert.ok(stage.l >= panel.r - 0.5, 'stage is right of the panel, nothing covered');
  assert.ok(Math.abs(stage.w / stage.h - 16 / 9) < 0.01, 'stage still 16:9');
  assert.ok(Math.abs(stage.w - (1440 - panel.w)) < 2, 'stage fills the remaining width');
  const ctl = await rect(host.page, '#ctl');
  assert.ok(Math.abs((ctl.l + ctl.r) / 2 - (panel.r + 1440) / 2) < 2, 'control bar centred under the stage');

  await host.page.click('#offer .o-min');
  const chip = await rect(host.page, '#offer-chip');
  stage = await rect(host.page, '#stage');
  panel = await rect(host.page, '#offer');
  console.log(`  minimised: chip ${chip.w.toFixed(0)}x${chip.h.toFixed(0)} at (${chip.l.toFixed(0)}, ${chip.t.toFixed(0)}), stage ${stage.w.toFixed(0)}x${stage.h.toFixed(0)}`);
  assert.strictEqual(panel.vis, false);
  assert.ok(chip.vis && chip.l < 40 && chip.b > 900 - 40, 'chip at the bottom left');
  assert.ok(Math.abs(stage.w - 1440) < 1, 'stage full width again');
  assert.match(await C.text(host.page, '#offer-chip'), /^\d+ €\/Monat$/);
  // The chip and the control bar do not overlap (bar shown by moving the mouse).
  await host.page.mouse.move(700, 400); await host.page.mouse.move(720, 410);
  await sleep(500);
  const bar = await rect(host.page, '#ctl');
  assert.ok(chip.r < bar.l || chip.t > bar.b || chip.b < bar.t, 'chip does not overlap the control bar');

  await host.page.reload();
  await waitFor(() => host.page.evaluate(() => document.querySelector('#deck').classList.contains('on')), { what: 'deck after reload' });
  assert.strictEqual((await rect(host.page, '#offer')).vis, false, 'minimised state remembered');
  await host.page.click('#offer-chip');
  stage = await rect(host.page, '#stage'); panel = await rect(host.page, '#offer');
  assert.ok(panel.vis && Math.abs(stage.w - (1440 - panel.w)) < 2, 'restored with one click');

  // A slider set with the mouse gives the keys back: the clicker pages, the slider stays.
  const box = await rect(host.page, '#o-work');
  await host.page.mouse.click(box.l + box.w * 0.9, (box.t + box.b) / 2);
  const v0 = await host.page.inputValue('#o-work');
  const s0 = (await C.state(host.page)).i;
  await host.page.keyboard.press('ArrowRight');
  await waitFor(async () => !(await C.state(host.page)).busy && (await C.state(host.page)).i === s0 + 1, { what: 'clicker pages after a mouse change' });
  assert.strictEqual(await host.page.inputValue('#o-work'), v0, 'slider unchanged by the clicker');
  assert.ok(Number(v0) >= 9, `mouse click set the slider (${v0})`);

  // Face to Face (after restoring, keys page again at once): the scene starts right of the panel.
  await host.page.keyboard.press('b');
  await waitFor(async () => !(await C.state(host.page)).busy && (await C.state(host.page)).mode === 'f2f', { what: 'f2f' });
  const f2f = await rect(host.page, '#f2f'), say = await rect(host.page, '#f2f .say h1');
  assert.ok(f2f.l >= panel.r - 0.5 && say.l >= panel.r, 'Face to Face is not covered by the panel');
  await host.page.screenshot({ path: path.join(OUT, 'host-f2f-1440.png') });
});

test('offer panel in a call: stage between panel and camera rail; price slide renders at 1920x1080 and small', async () => {
  const host = await person('host', WIDE), guest = await person('guest', { viewport: { width: 1920, height: 1080 } });
  const link = await C.hostStart(host, server);
  await C.guestJoin(host, guest, link, 'Lena');
  await toSlide16(host, [guest]);
  await sleep(1200);
  const [panel, stage, rail] = [await rect(host.page, '#offer'), await rect(host.page, '#stage'), await rect(host.page, '#people')];
  console.log(`  call: panel 0-${panel.r.toFixed(0)}, stage ${stage.l.toFixed(0)}-${stage.r.toFixed(0)} (${stage.w.toFixed(0)}x${stage.h.toFixed(0)}), rail ${rail.l.toFixed(0)}-${rail.r.toFixed(0)}`);
  assert.ok(stage.l >= panel.r - 0.5 && stage.r <= rail.l + 0.5, 'stage between panel and camera rail');
  assert.ok(Math.abs(stage.w / stage.h - 16 / 9) < 0.01);

  // Nothing clipped or overlapping on the price slide, in the panel either.
  const layoutCheck = page => page.evaluate(() => {
    const bad = [];
    const slideR = document.querySelector('.slide.price').getBoundingClientRect();
    const card = document.querySelector('.ps-card'), cr = card.getBoundingClientRect();
    if (cr.left < slideR.left || cr.right > slideR.right + 0.5 || cr.top < slideR.top || cr.bottom > slideR.bottom + 0.5) bad.push('card outside the slide');
    for (const e of card.querySelectorAll('p, dt, dd, b, s, em, span')) {
      const r = e.getBoundingClientRect();
      if (r.width === 0) continue;
      if (r.left < cr.left - 0.5 || r.right > cr.right + 0.5 || r.bottom > cr.bottom + 0.5) bad.push('outside the card: ' + e.textContent);
      if (e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== 'inline') bad.push('overflows: ' + e.textContent);
    }
    const left = document.querySelector('.ps-left').getBoundingClientRect();
    if (left.right > cr.left) bad.push('title column runs into the card');
    const foot = document.querySelector('.ps-foot').getBoundingClientRect();
    if (foot.bottom > slideR.bottom || foot.top < left.bottom) bad.push('footer overlaps');
    const p = document.querySelector('#offer');
    if (p) {
      const pr = p.getBoundingClientRect();
      for (const e of p.querySelectorAll('h2, h3, label, p, .o-v, .o-ends span, input, button')) {
        const r = e.getBoundingClientRect();
        if (r.width && (r.left < pr.left - 0.5 || r.right > pr.right + 0.5)) bad.push('panel: outside ' + (e.textContent || e.id));
      }
      const b = p.querySelector('.o-body');
      if (b.scrollWidth > b.clientWidth + 1) bad.push('panel scrolls sideways');
    }
    return bad;
  });
  /** The control bar: one row, every button inside it, right of the panel. */
  const barCheck = page => page.evaluate(() => {
    const c = document.querySelector('#ctl').getBoundingClientRect(), p = document.querySelector('#offer').getBoundingClientRect();
    const bad = [...document.querySelectorAll('#ctl button')].filter(b => {
      const r = b.getBoundingClientRect();
      return r.width && (r.right > c.right + 0.5 || r.left < c.left - 0.5 || b.scrollWidth > b.clientWidth + 1 || r.height > 50);
    }).map(b => b.id);
    if (c.height > 70) bad.push('bar wraps: ' + c.height);
    if (c.left < p.right) bad.push('bar under the panel');
    return bad;
  });
  assert.deepStrictEqual(await layoutCheck(guest.page), [], 'guest 1920x1080');
  assert.deepStrictEqual(await layoutCheck(host.page), [], 'host 1440x900 with panel');
  assert.deepStrictEqual(await barCheck(host.page), [], 'control bar 1440x900');
  await guest.page.screenshot({ path: path.join(OUT, 'price-slide-1920x1080.png') });
  await host.page.screenshot({ path: path.join(OUT, 'host-call-1440x900.png') });
  await guest.page.setViewportSize({ width: 800, height: 450 });
  await host.page.setViewportSize({ width: 960, height: 600 });
  await sleep(800);
  assert.deepStrictEqual(await layoutCheck(guest.page), [], 'guest 800x450');
  assert.deepStrictEqual(await layoutCheck(host.page), [], 'host 960x600 with panel');
  assert.deepStrictEqual(await barCheck(host.page), [], 'control bar 960x600');
  await guest.page.screenshot({ path: path.join(OUT, 'price-slide-800x450.png') });
  await host.page.screenshot({ path: path.join(OUT, 'host-call-960x600.png') });
  console.log(`  screenshots in ${OUT}`);
});

test('offer panel without a call: the presenter alone sees his price on slide 16', async () => {
  const host = await person('host', WIDE);
  await host.page.goto(server.url + '/#folie-16');
  await waitFor(() => host.page.evaluate(() => document.querySelector('#deck').classList.contains('on')), { what: 'deck' });
  await slide(host.page, 'english', 5, 1);
  await waitFor(async () => (await priceOn(host.page)).offerText === F.euros(expected(input({ english: 1 })).offer), { what: 'local price' });
  await host.page.fill('#o-age', '40');
  assert.strictEqual(await host.page.getAttribute('#o-age', 'aria-invalid'), 'true', 'age outside 18-35 marked');
  assert.strictEqual((await priceOn(host.page)).offer, expected(input({ english: 1 })).offer, 'an age outside 18-35 does not count');
  await host.page.click('#offer .o-reset');
  assert.strictEqual((await priceOn(host.page)).offer, expected(F.defaultInput()).offer, 'reset');
});
