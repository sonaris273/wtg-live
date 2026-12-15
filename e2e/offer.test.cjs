// The seller's offer panel and the live price slide (deviation 26), with media stubbed: the panel and its
// controls exist only for the presenter; guests receive the computed figures plus the explanation (age, the
// four levels, per-factor amounts) and nothing else; slide 16 follows the panel live with one row per factor;
// late joiners and reloads keep it; the panel shrinks the stage; keys in it do not page.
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
/** The documented keys of `price` (PROTOCOL.md): the six figures, plus the optional explanation `why`. */
const FIGURE_KEYS = ['aprTenths', 'listMonthly', 'monthly', 'months', 'offer', 'total'];
const WHY_KEYS = ['age', 'amounts', 'levels'];
const LEVEL_KEYS = ['degree', 'english', 'skill', 'work'];
const AMOUNT_KEYS = ['age', 'degree', 'english', 'skill', 'work'];
/** Labels that only the panel has; the slide's rows use the factor names, never these. */
const PANEL_ONLY = ['Alter (Jahre)', 'Angebot erstellen', 'Zurücksetzen', 'Preisformel noch nicht bestätigt'];
/** Asserts that a `price` object has exactly the documented keys and nothing else. */
function priceShape(p, what) {
  const keys = Object.keys(p).sort();
  assert.deepStrictEqual(keys.filter(k => k !== 'why'), FIGURE_KEYS, `${what}: the six figures`);
  if (!('why' in p)) return;
  const w = p.why;
  assert.ok(Object.keys(w).every(k => WHY_KEYS.includes(k)) && 'age' in w && 'levels' in w, `${what}: why keys ${Object.keys(w)}`);
  assert.ok(w.age === null || (Number.isInteger(w.age) && w.age >= 18 && w.age <= 35), `${what}: age ${w.age}`);
  assert.deepStrictEqual(Object.keys(w.levels).sort(), LEVEL_KEYS, `${what}: level keys`);
  for (const v of Object.values(w.levels)) assert.ok(Number.isInteger(v) && v >= 1 && v <= 10, `${what}: level ${v}`);
  if ('amounts' in w) {
    assert.deepStrictEqual(Object.keys(w.amounts).sort(), AMOUNT_KEYS, `${what}: amount keys`);
    for (const v of Object.values(w.amounts)) assert.ok(Number.isInteger(v) && v >= 0, `${what}: amount ${v}`);
  }
}
/** "−66,67 €" / "0,00 €" / "1.200,00 €" in cents. */
const cents = t => {
  const m = /^(−)?([\d.]+),(\d\d) €$/.exec(t.trim());
  assert.ok(m, `an amount: "${t}"`);
  return Number(m[2].replace(/\./g, '')) * 100 + Number(m[3]);
};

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
/** The explanation block as the page shows it: visible rows with label, level text, bar width and amount. */
const whyOn = page => page.evaluate(() => {
  const r = document.querySelector('.slide.price .pslide'), b = r.querySelector('.ps-why');
  const rows = [...b.querySelectorAll('.pw-row')].filter(e => !e.hidden && getComputedStyle(e).display !== 'none').map(e => {
    const bar = e.querySelector('.pw-bar i');
    return { k: e.dataset.k, label: e.querySelector('b').textContent, lv: e.querySelector('[data-lv]').textContent, amt: e.querySelector('[data-amt]').textContent, bar: bar ? Math.round(parseFloat(bar.style.width) * 100) / 100 : null };
  });
  return { shown: !b.hidden && b.getBoundingClientRect().height > 0, title: b.querySelector('h3').textContent, rows, save: r.querySelector('[data-f="save"]').textContent, why: r.dataset.why };
});
const LABELS = { work: 'Arbeitserfahrung', degree: 'Abschluss / Ausbildung', skill: 'Kompetenzlevel', english: 'Englischlevel', age: 'Alter' };
/** Waits until the page's rows show exactly what `computePrice(inp)` explains, numbers settled, and checks the sum. */
async function rowsMatch(page, inp, what) {
  const p = expected(inp), w = p.why;
  const want = [...['work', 'degree', 'skill', 'english'].map(k => ({
    k, label: LABELS[k], lv: `${w.levels[k]}/10`, amt: w.amounts[k] > 0 ? `−${F.euros(w.amounts[k])}` : F.euros(0),
    bar: Math.round(((w.levels[k] - 1) / 9) * 10000) / 100,
  })), ...(w.age === null ? [] : [{ k: 'age', label: 'Alter', lv: `${w.age} Jahre`, amt: w.amounts.age > 0 ? `−${F.euros(w.amounts.age)}` : F.euros(0), bar: null }])];
  let got;
  try {
    await waitFor(async () => { got = await whyOn(page); return got.shown && JSON.stringify(got.rows) === JSON.stringify(want) && got.save === F.euros(p.total - p.offer); },
      { timeout: 5000, what });
  } catch (e) { throw new Error(`${e.message}\n  want rows ${JSON.stringify(want)}, save ${F.euros(p.total - p.offer)}\n  got ${JSON.stringify(got)}`); }
  assert.strictEqual(got.title, 'So setzt sich dein Preis zusammen');
  const sum = got.rows.reduce((s, r) => s + cents(r.amt), 0);
  assert.strictEqual(sum, cents(got.save), `${what}: row amounts add up to "Du sparst" (${sum} vs ${got.save})`);
  return got;
}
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

test('offer panel: only the presenter has it; slide 16 follows it live with the explanation; guests get exactly the documented keys', async () => {
  const host = await person('host', WIDE), guest = await person('guest');
  const hf = frames(host), gf = frames(guest);
  const link = await C.hostStart(host, server);
  await C.guestJoin(host, guest, link, 'Lena');
  await toSlide16(host, [guest]);

  // The guest page has no panel, no chip, no slider, no age field, no panel text, not even hidden.
  const dom = await guest.page.evaluate(() => ({
    panel: !!document.querySelector('#offer, #offer-chip, #o-age, input[type=range]'),
    html: document.documentElement.outerHTML,
    bodyOffer: document.body.classList.contains('offer'),
  }));
  assert.strictEqual(dom.panel, false, 'no panel element in the guest DOM');
  assert.strictEqual(dom.bodyOffer, false);
  for (const label of PANEL_ONLY) assert.ok(!dom.html.includes(label), `guest DOM has no "${label}"`);
  assert.strictEqual(await guest.page.evaluate(() => document.querySelectorAll('.pslide input, .pslide button, .pslide [contenteditable]').length), 0, 'the slide has no controls');

  // Before anything is touched: the all-5 default, as on the IT team's page.
  const d = expected(F.defaultInput());
  let g = await priceOn(guest.page);
  assert.deepStrictEqual([g.offer, g.offerText, g.monthlyText, g.saveText, g.pct], [d.offer, '932,33 €', '83 €', '266,67 €', '−22,2 %']);
  let rows = await rowsMatch(guest.page, F.defaultInput(), 'guest default');
  assert.deepStrictEqual(rows.rows.map(r => r.k), ['work', 'degree', 'skill', 'english'], 'four rows without an age');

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
  rows = await rowsMatch(guest.page, input({ work: 8 }, 18), 'guest after age 18 and Arbeitserfahrung 8');
  assert.deepStrictEqual(rows.rows.map(r => r.k), ['work', 'degree', 'skill', 'english', 'age'], 'five rows with an age');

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
  // The host's own count-up may end a few frames after the guest's: wait for its end state too.
  await waitFor(async () => (await priceOn(host.page)).offerText === F.euros(last.offer), { timeout: 5000, interval: 10, what: 'host shows the new price' });
  const h = await priceOn(host.page);
  console.log(`  price to the guest: figures after ${tData} ms, numbers settled after ${tShown} ms; ${g.offerText}, ${g.monthlyText}/Monat, ${g.pct}`);
  assert.deepStrictEqual([g.offer, g.monthly, g.offerText, g.saveText], [last.offer, last.monthly, F.euros(last.offer), F.euros(last.total - last.offer)]);
  assert.deepStrictEqual([h.offer, h.offerText], [g.offer, g.offerText], 'host slide shows the same');
  assert.ok(tData <= 1000, `guest has the new price within 1 s (${tData} ms)`);
  // The panel's own summary and the slider badge.
  assert.strictEqual(await C.text(host.page, '#offer .o-m b'), `${last.monthly} €/Monat`);
  assert.strictEqual(await C.text(host.page, '#offer [data-v="english"]'), '10/10');
  rows = await rowsMatch(guest.page, input({ work: 8, english: 10 }, 18), 'guest after Englischlevel 10');
  const hostRows = await rowsMatch(host.page, input({ work: 8, english: 10 }, 18), 'host slide');
  assert.deepStrictEqual(hostRows.rows, rows.rows, 'host slide shows the same rows');

  // Removing the age removes the row on the guest; the price follows.
  await host.page.fill('#o-age', '');
  rows = await rowsMatch(guest.page, input({ work: 8, english: 10 }), 'guest after the age is removed');
  assert.deepStrictEqual(rows.rows.map(r => r.k), ['work', 'degree', 'skill', 'english'], 'age row gone');
  // A level-1 row: no amount, an empty bar.
  await slide(host.page, 'skill', 5, 1);
  rows = await rowsMatch(guest.page, input({ work: 8, english: 10, skill: 1 }), 'guest with Kompetenzlevel 1');
  assert.deepStrictEqual(rows.rows.find(r => r.k === 'skill'), { k: 'skill', label: 'Kompetenzlevel', lv: '1/10', amt: '0,00 €', bar: 0 });

  // Frames: price messages carry exactly the documented keys; nothing else carries the levels or the age.
  await sleep(300);
  const parsed = list => list.map(m => JSON.parse(m));
  for (const [who, list] of [['guest received', gf.rx], ['host sent', hf.tx], ['host received', hf.rx]]) {
    for (const m of parsed(list)) {
      if (m.t === 'price') priceShape(m.price, `${who} price`);
      else if (m.t === 'joined') { if (m.price) priceShape(m.price, `${who} joined.price`); }
      else assert.ok(!/"(levels|why|amounts)"/.test(JSON.stringify(m)), `${who}: no explanation outside price (${m.t})`);
    }
  }
  const prices = parsed(gf.rx).filter(m => m.t === 'price');
  assert.ok(prices.length >= 3, `guest received price messages (${prices.length})`);
  assert.ok(prices.every(m => m.price.why && m.price.why.amounts), 'every price carries the explanation with amounts');
  const lastWhy = prices.at(-1).price.why;
  assert.deepStrictEqual(lastWhy, expected(input({ work: 8, english: 10, skill: 1 })).why, 'the last explanation the guest got');
  assert.ok(prices.some(m => m.price.why.age === 18), 'the age was sent while it was set');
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
  for (const m of lf.rx.map(x => JSON.parse(x)).filter(m => m.t === 'joined' || m.t === 'price')) if (m.price) priceShape(m.price, `late ${m.t}`);
  await rowsMatch(late.page, input({ skill: 2, degree: 9 }, 30), 'late joiner');

  await guest.page.reload();
  await C.waitPhase(guest.page, 'in_call');
  await waitFor(async () => (await priceOn(guest.page)).offer === want.offer, { what: 'guest after reload' });
  await rowsMatch(guest.page, input({ skill: 2, degree: 9 }, 30), 'guest after reload');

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

/** Waits until a minimise / restore of the panel has settled (it cross-fades where the browser can). */
const settled = (page, open) => waitFor(() => page.evaluate(o => document.body.classList.contains('offer') === o && !document.body.classList.contains('relayout'), open), { what: open ? 'panel restored' : 'panel minimised' });
const rect = (page, sel) => page.evaluate(s => { const e = document.querySelector(s); if (!e) return null; const r = e.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height, vis: getComputedStyle(e).display !== 'none' && !e.hidden }; }, sel);

test('offer panel: minimise and restore change the stage; remembered; F2F makes room', async () => {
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

  const figures = await host.page.evaluate(() => ({ total: document.querySelector('#offer .o-off span').textContent, monthly: document.querySelector('#offer .o-m b').textContent }));
  await host.page.click('#offer .o-min');
  await settled(host.page, false);
  const chip = await rect(host.page, '#offer-chip');
  stage = await rect(host.page, '#stage');
  panel = await rect(host.page, '#offer');
  console.log(`  minimised: chip ${chip.w.toFixed(0)}x${chip.h.toFixed(0)} at (${chip.l.toFixed(0)}, ${chip.t.toFixed(0)}), stage ${stage.w.toFixed(0)}x${stage.h.toFixed(0)}`);
  assert.strictEqual(panel.vis, false);
  assert.ok(chip.vis && chip.l < 40 && chip.b > 900 - 40, 'chip at the bottom left');
  assert.ok(chip.w <= 190 && chip.h <= 56, `chip stays small (${chip.w.toFixed(0)}x${chip.h.toFixed(0)})`);
  assert.ok(Math.abs(stage.w - 1440) < 1, 'stage full width again');
  // Two lines: the offer total on top, the monthly rate below, the same figures as in the panel.
  const lines = await host.page.evaluate(() => {
    const b = document.querySelector('#offer-chip .c-t b'), m = document.querySelector('#offer-chip .c-t span');
    return { total: b.textContent, monthly: m.textContent, totalBottom: b.getBoundingClientRect().bottom, monthlyTop: m.getBoundingClientRect().top };
  });
  assert.match(lines.total, /^[\d.]+,\d\d €$/);
  assert.match(lines.monthly, /^\d+ €\/Monat$/);
  assert.deepStrictEqual([lines.total, lines.monthly], [figures.total, figures.monthly], 'chip shows the panel\'s total and monthly rate');
  assert.ok(lines.totalBottom <= lines.monthlyTop + 1, 'total above the monthly rate');
  await host.page.screenshot({ path: path.join(OUT, 'chip-1440x900.png') });
  // The chip and the control bar do not overlap (bar shown by moving the mouse), the bar stays one row,
  // at the wide window and at smaller ones (where it would touch the bar it turns compact, else it moves up).
  for (const vp of [{ width: 1440, height: 900 }, { width: 960, height: 600 }, { width: 860, height: 600 }, { width: 800, height: 450 }]) {
    await host.page.setViewportSize(vp);
    await sleep(300);
    await host.page.mouse.move(vp.width / 2 - 20, vp.height / 2); await host.page.mouse.move(vp.width / 2, vp.height / 2 + 10);
    await sleep(500);
    const [c, bar] = [await rect(host.page, '#offer-chip'), await rect(host.page, '#ctl')];
    const oneRow = await host.page.evaluate(() => { const t = [...document.querySelectorAll('#ctl > *')].filter(e => e.getClientRects().length).map(e => Math.round(e.getBoundingClientRect().top + e.getBoundingClientRect().height / 2)); return Math.max(...t) - Math.min(...t) <= 4; });
    console.log(`  ${vp.width}x${vp.height}: chip ${c.l.toFixed(0)}-${c.r.toFixed(0)} x ${c.t.toFixed(0)}-${c.b.toFixed(0)}, bar ${bar.l.toFixed(0)}-${bar.r.toFixed(0)} x ${bar.t.toFixed(0)}-${bar.b.toFixed(0)}`);
    assert.ok(c.r < bar.l || c.t > bar.b || c.b < bar.t, `chip does not overlap the control bar at ${vp.width}x${vp.height}`);
    assert.ok(c.b <= vp.height && c.l >= 0, `chip inside the window at ${vp.width}x${vp.height}`);
    assert.ok(oneRow, `control bar in one row at ${vp.width}x${vp.height}`);
    await host.page.screenshot({ path: path.join(OUT, `chip-${vp.width}x${vp.height}.png`) });
  }
  // On the price slide the chip covers neither the explanation rows nor the price card, with 4 and 5 rows.
  // (At 800x450 the stage fills the window and the compact chip lies on the start of the slide's footer
  // line, which the control bar covers there anyway; documented in docs/STATUS.md.)
  await host.page.evaluate(() => { location.hash = '#folie-16'; });
  await waitFor(async () => { const s = await C.state(host.page); return s.i === 15 && !s.busy; }, { what: 'slide 16' });
  for (const age of ['', '18']) {
    await host.page.evaluate(a => { const e = document.querySelector('#o-age'); e.value = a; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); }, age);
    for (const vp of [{ width: 1440, height: 900 }, { width: 960, height: 600 }, { width: 860, height: 600 }, { width: 800, height: 450 }]) {
      await host.page.setViewportSize(vp);
      await sleep(700);
      const r = await host.page.evaluate(() => {
        const box = e => { const b = e.getBoundingClientRect(); return { l: b.left, t: b.top, r: b.right, b: b.bottom }; };
        const c = box(document.querySelector('#offer-chip'));
        const parts = [...document.querySelectorAll('.pslide .pw-row:not([hidden]), .pslide .ps-card')];
        return { rows: document.querySelectorAll('.pslide .pw-row:not([hidden])').length, hit: parts.filter(e => { const b = box(e); return b.l < c.r && b.r > c.l && b.t < c.b && b.b > c.t; }).map(e => e.className) };
      });
      assert.strictEqual(r.rows, age ? 5 : 4, `rows on slide 16 at ${vp.width}x${vp.height}`);
      assert.deepStrictEqual(r.hit, [], `chip covers no row and not the card on slide 16 at ${vp.width}x${vp.height} with ${r.rows} rows`);
    }
    await host.page.screenshot({ path: path.join(OUT, `chip-price-800x450-${age ? 5 : 4}rows.png`) });
  }
  await host.page.evaluate(() => { const e = document.querySelector('#o-age'); e.value = ''; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); });
  await host.page.setViewportSize({ width: 1440, height: 900 });
  await host.page.evaluate(() => { location.hash = '#folie-5'; });
  await waitFor(async () => { const s = await C.state(host.page); return s.i === 4 && !s.busy; }, { what: 'back to slide 5' });

  await host.page.reload();
  await waitFor(() => host.page.evaluate(() => document.querySelector('#deck').classList.contains('on')), { what: 'deck after reload' });
  assert.strictEqual((await rect(host.page, '#offer')).vis, false, 'minimised state remembered');
  await host.page.click('#offer-chip');
  await settled(host.page, true);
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

test('offer panel in a call: stage beside the panel as without a call (no camera rail, deviation 28); price slide with 4 and 5 rows renders at 1920x1080 and small', async () => {
  const host = await person('host', WIDE), guest = await person('guest', { viewport: { width: 1920, height: 1080 } });
  const link = await C.hostStart(host, server);
  await C.guestJoin(host, guest, link, 'Lena');
  await toSlide16(host, [guest]);
  await sleep(1200);
  const [panel, stage] = [await rect(host.page, '#offer'), await rect(host.page, '#stage')];
  console.log(`  call: panel 0-${panel.r.toFixed(0)}, stage ${stage.l.toFixed(0)}-${stage.r.toFixed(0)} (${stage.w.toFixed(0)}x${stage.h.toFixed(0)})`);
  assert.ok(stage.l >= panel.r - 0.5, 'stage right of the panel');
  assert.ok(Math.abs(stage.w - (1440 - panel.w)) < 2, `stage fills the width beside the panel, as without a call (${stage.w})`);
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
    // The explanation: inside the title column, clear of the card and the footer, every row's parts inside
    // the row, nothing overflowing, rows not overlapping each other.
    const why = document.querySelector('.ps-why');
    if (!why || why.hidden) bad.push('no explanation block');
    else {
      const wr = why.getBoundingClientRect();
      if (wr.left < slideR.left || wr.right > cr.left || wr.bottom > foot.top + 0.5 || wr.bottom > left.bottom + 0.5) bad.push('explanation outside its column');
      const h3 = why.querySelector('h3'), lead = document.querySelector('.ps-lead');
      if (lead && lead.getBoundingClientRect().bottom > wr.top + 0.5) bad.push('lead runs into the explanation');
      if (h3.scrollWidth > h3.clientWidth + 1) bad.push('explanation title overflows');
      const rows = [...why.querySelectorAll('.pw-row')].filter(e => !e.hidden);
      let prev = -Infinity;
      for (const row of rows) {
        const rr = row.getBoundingClientRect();
        if (rr.top < prev - 0.5) bad.push('rows overlap: ' + row.dataset.k);
        prev = rr.bottom;
        if (rr.right > wr.right + 0.5 || rr.bottom > wr.bottom + 0.5) bad.push('row outside the block: ' + row.dataset.k);
        for (const e of row.querySelectorAll('.pw-ic, svg, b, em, .pw-bar, .pw-amt')) {
          const r = e.getBoundingClientRect();
          if (!r.width) continue;
          if (r.left < rr.left - 0.5 || r.right > rr.right + 0.5 || r.top < rr.top - 0.5 || r.bottom > rr.bottom + 0.5) bad.push(`row ${row.dataset.k}: outside: ${e.className.baseVal ?? e.className} ${e.textContent}`);
          if (e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== 'inline') bad.push(`row ${row.dataset.k}: overflows: ${e.textContent}`);
        }
        const [b, em, amt] = ['b', 'em', '.pw-amt'].map(q => row.querySelector(q).getBoundingClientRect());
        if (b.right > em.left + 0.5 && em.width) bad.push(`row ${row.dataset.k}: label runs into the level`);
        if (Math.max(b.right, em.right) > amt.left + 0.5) bad.push(`row ${row.dataset.k}: text runs into the amount`);
      }
      bad.push(...[`rows:${rows.length}`]);
    }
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
  /** Checks guest and host at the current sizes with `n` rows; `sizes` names the shots. */
  const checkAll = async (n, gName, hName) => {
    await sleep(900); // bars and numbers settle
    assert.deepStrictEqual(await layoutCheck(guest.page), [`rows:${n}`], `guest ${gName}`);
    assert.deepStrictEqual(await layoutCheck(host.page), [`rows:${n}`], `host ${hName} with panel`);
    assert.deepStrictEqual(await barCheck(host.page), [], `control bar ${hName}`);
    await guest.page.screenshot({ path: path.join(OUT, `price-slide-${gName}-${n}rows.png`) });
    await host.page.screenshot({ path: path.join(OUT, `host-call-${hName}-${n}rows.png`) });
  };
  // Four rows (no age, the default levels).
  await checkAll(4, '1920x1080', '1440x900');
  // Five rows with the largest values: all levels 10, age 18.
  await host.page.fill('#o-age', '18');
  for (const q of ['work', 'degree', 'skill', 'english']) await slide(host.page, q, 5, 10);
  const max = input({ work: 10, degree: 10, skill: 10, english: 10 }, 18);
  await rowsMatch(guest.page, max, 'guest, all at maximum');
  await checkAll(5, '1920x1080', '1440x900');
  await guest.page.setViewportSize({ width: 800, height: 450 });
  await host.page.setViewportSize({ width: 960, height: 600 });
  await checkAll(5, '800x450', '960x600');
  // Back to four rows at the small size.
  await host.page.fill('#o-age', '');
  await rowsMatch(guest.page, input({ work: 10, degree: 10, skill: 10, english: 10 }), 'guest, age removed');
  await checkAll(4, '800x450', '960x600');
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
