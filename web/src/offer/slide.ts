// The live price slide ("Individuelle Kalkulation", deviation 26; slide 16 of the built-in deck, found by its
// kind `price` since deviation 27): everyone sees the price card; the presenter's panel (panel.ts) or the call (guests) feeds it with computed figures only.
import { de } from '../i18n/de';
import { PRICE_INDEX } from '../ui/deck';
import { slides } from '../ui/stage';
import { $, esc, RM } from '../ui/util';
import {
  computePrice, decimal, defaultInput, euros, LEVEL_MAX, LEVEL_MIN, QUALIFICATIONS, saving, type PriceFigures, type Qualification,
} from './formula';

/** Index of the price slide in this page's deck (found by kind, deviation 27); -1 if the deck has none. */
export const PRICE_SLIDE = PRICE_INDEX;

const o = de.offer;
const CHECK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
/** One icon per factor, one stroke style (24 px grid, round caps), drawn here: no icon library. */
const ICON: Record<Qualification | 'age', string> = {
  work: '<rect x="3" y="7" width="18" height="13" rx="2.5"/><path d="M9 7V5.5A1.5 1.5 0 0 1 10.5 4h3A1.5 1.5 0 0 1 15 5.5V7M3 12.5h18M10.5 12.5v1.5h3v-1.5"/>',
  degree: '<path d="M2.5 9.5L12 5l9.5 4.5L12 14z"/><path d="M6.5 11.8v3.7c0 1.4 2.5 3 5.5 3s5.5-1.6 5.5-3v-3.7M21.5 9.5v5"/>',
  skill: '<path d="M12 3.5l2.6 5.3 5.9.9-4.25 4.1 1 5.8L12 16.9l-5.25 2.7 1-5.8L3.5 9.7l5.9-.9z"/>',
  english: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.3 2.3 3.5 5.2 3.5 8.5s-1.2 6.2-3.5 8.5c-2.3-2.3-3.5-5.2-3.5-8.5s1.2-6.2 3.5-8.5z"/>',
  age: '<rect x="3.5" y="5" width="17" height="15.5" rx="2.5"/><path d="M3.5 10h17M8 3v4M16 3v4M8 14h2M14 14h2M8 17h2"/>',
};
const FACTORS = [...QUALIFICATIONS, 'age'] as const;
type Factor = (typeof FACTORS)[number];
const label = (k: Factor) => (k === 'age' ? o.whyAge : (o.levels[k] as { label: string }).label);
const row = (k: Factor) => `<li class="pw-row${k === 'age' ? ' age' : ''}" data-k="${k}"${k === 'age' ? ' hidden' : ''}>` +
  `<span class="pw-ic"><svg viewBox="0 0 24 24" aria-hidden="true">${ICON[k]}</svg></span>` +
  `<span class="pw-main"><span class="pw-top"><b>${esc(label(k))}</b><em data-lv></em></span>` +
  (k === 'age' ? '' : '<span class="pw-bar"><i></i></span>') + '</span><span class="pw-amt" data-amt></span></li>';
const html = `<div class="pslide">
  <div class="ps-glow"></div>
  <div class="ps-left">
    <p class="ps-eye"><i></i>${esc(o.eyebrow)}</p>
    <h2 class="ps-h"><span>${esc(o.h1)}</span><span class="g">${esc(o.h2)}</span></h2>
    <p class="ps-lead">${esc(o.lead)}</p>
    <section class="ps-why" hidden aria-label="${esc(o.whyTitle)}">
      <h3>${esc(o.whyTitle)}</h3>
      <ul>${FACTORS.map(row).join('')}</ul>
    </section>
  </div>
  <section class="ps-card" aria-label="${esc(o.yourPrice)}">
    <p class="ps-eye2">${esc(o.yourPrice)}</p>
    <p class="ps-list"><s data-f="listMonthly"></s></p>
    <p class="ps-big"><b data-f="monthly"></b><span class="pm">${esc(o.perMonth)}</span><span class="vat">${esc(o.inclVat)}</span></p>
    <p class="ps-inst" data-f="instalments"></p>
    <p class="ps-apr" data-f="apr"></p>
    <p class="ps-valid">${CHECK}<span>${esc(o.valid)}</span></p>
    <dl class="ps-rows">
      <dt>${esc(o.total)} <small>${esc(o.inclVat)}</small></dt><dd data-f="total"></dd>
      <dt>${esc(o.yourOffer)}</dt><dd data-f="offer"></dd>
      <dt>${esc(o.youSave)} <em data-f="pct"></em></dt><dd class="save" data-f="save"></dd>
    </dl>
  </section>
  <p class="ps-foot"><i></i>${esc(o.foot)}</p>
</div>`;

const slide = slides[PRICE_SLIDE];
let root: HTMLElement | null = null;
if (slide) {
  // The static image of the prototype makes way for the live card (the shade stays for the wipe).
  slide.querySelectorAll('.layer').forEach(l => l.remove());
  slide.insertAdjacentHTML('afterbegin', html);
  slide.classList.add('price');
  root = $('.pslide', slide);
}

/** Figures as shown; tweened towards `target` (amounts per factor included). */
interface Shown {
  monthly: number; listMonthly: number; total: number; offer: number; save: number; pct: number;
  work: number; degree: number; skill: number; english: number; age: number;
}
let shown: Shown | null = null;
let target: PriceFigures | null = null;
let raf = 0;

const aprText = (tenths: number) => (tenths % 10 === 0 ? String(tenths / 10) : decimal(tenths / 10));
function figures(p: PriceFigures): Shown {
  const s = saving(p);
  const a = p.why?.amounts;
  return {
    monthly: p.monthly, listMonthly: p.listMonthly, total: p.total, offer: p.offer, save: s.cents, pct: s.pct,
    work: a?.work ?? 0, degree: a?.degree ?? 0, skill: a?.skill ?? 0, english: a?.english ?? 0, age: a?.age ?? 0,
  };
}
function paint(v: Shown, p: PriceFigures): void {
  if (!root) return;
  const set = (f: string, t: string) => { const e = $(`[data-f="${f}"]`, root as HTMLElement); if (e && e.textContent !== t) e.textContent = t; };
  set('listMonthly', o.listMonthly(Math.round(v.listMonthly)));
  set('monthly', `${Math.round(v.monthly)} €`);
  set('total', euros(v.total));
  set('offer', euros(v.offer));
  set('save', euros(v.save));
  set('pct', o.savePct(decimal(Math.round(v.pct * 10) / 10)));
  set('instalments', o.instalments(p.months));
  set('apr', o.apr(aprText(p.aprTenths)));
  for (const k of FACTORS) {
    const e = $(`.pw-row[data-k="${k}"] [data-amt]`, root);
    const c = Math.round(v[k]);
    const t = c > 0 ? o.minus(euros(c)) : euros(0);
    if (e.textContent !== t) e.textContent = t;
    e.classList.toggle('zero', c === 0);
  }
}

/** The explanation's structure (rows, levels, bars) follows the target at once; bars glide by CSS. */
function explain(p: PriceFigures): void {
  if (!root) return;
  const block = $('.ps-why', root), w = p.why;
  block.hidden = !w;
  root.classList.toggle('with-why', !!w);
  if (!w) return;
  block.classList.toggle('noamt', !w.amounts);
  for (const q of QUALIFICATIONS) {
    const r = $(`.pw-row[data-k="${q}"]`, root), lv = w.levels[q];
    $('[data-lv]', r).textContent = o.of10(lv);
    $('.pw-bar i', r).style.width = `${(((lv - LEVEL_MIN) / (LEVEL_MAX - LEVEL_MIN)) * 100).toFixed(2)}%`;
  }
  const ageRow = $('.pw-row[data-k="age"]', root);
  ageRow.hidden = w.age === null;
  if (w.age !== null) $('[data-lv]', ageRow).textContent = o.years(w.age);
  block.dataset.rows = String(w.age === null ? 4 : 5);
}

/** Shows `p` on the price slide; numbers run smoothly to their new values (not with reduced motion). */
export function setPrice(p: PriceFigures, animate = true): void {
  target = p;
  if (!root) return;
  // The exact figures, at once, for tests and assistive tech.
  root.dataset.offer = String(p.offer);
  root.dataset.monthly = String(p.monthly);
  root.dataset.why = p.why ? JSON.stringify(p.why) : '';
  explain(p);
  const to = figures(p);
  if (!shown || !animate || RM.matches) { cancelAnimationFrame(raf); shown = to; paint(to, p); return; }
  const from = { ...shown };
  const t0 = performance.now(), dur = 550;
  cancelAnimationFrame(raf);
  const step = (now: number) => {
    const k = Math.min(1, (now - t0) / dur), e = 1 - (1 - k) ** 3;
    const v = Object.fromEntries((Object.keys(to) as (keyof Shown)[]).map(f => [f, from[f] + (to[f] - from[f]) * e])) as unknown as Shown;
    shown = k >= 1 ? to : v;
    paint(shown, p);
    if (k < 1) raf = requestAnimationFrame(step);
  };
  raf = requestAnimationFrame(step);
}
export const currentPrice = (): PriceFigures | null => target;

// Before anyone has set a price: the all-5 default, as on the IT team's page.
setPrice(computePrice(defaultInput()), false);
