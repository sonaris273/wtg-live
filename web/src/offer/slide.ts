// The live price slide (slide 16, "Individuelle Kalkulation", deviation 26): everyone sees the price
// card; the presenter's panel (panel.ts) or the call (guests) feeds it with computed figures only.
import { de } from '../i18n/de';
import { DECK } from '../ui/deck';
import { slides } from '../ui/stage';
import { $, esc, RM } from '../ui/util';
import { computePrice, decimal, defaultInput, euros, saving, type PriceFigures } from './formula';

/** Index of the price slide in the deck. */
export const PRICE_SLIDE = DECK.findIndex(s => s.n === 16);

const o = de.offer;
const CHECK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
const html = `<div class="pslide">
  <div class="ps-glow"></div>
  <div class="ps-left">
    <p class="ps-eye"><i></i>${esc(o.eyebrow)}</p>
    <h2 class="ps-h"><span>${esc(o.h1)}</span><span class="g">${esc(o.h2)}</span></h2>
    <p class="ps-lead">${esc(o.lead)}</p>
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

/** Figures as shown; tweened towards `target`. */
interface Shown { monthly: number; listMonthly: number; total: number; offer: number; save: number; pct: number }
let shown: Shown | null = null;
let target: PriceFigures | null = null;
let raf = 0;

const aprText = (tenths: number) => (tenths % 10 === 0 ? String(tenths / 10) : decimal(tenths / 10));
function figures(p: PriceFigures): Shown {
  const s = saving(p);
  return { monthly: p.monthly, listMonthly: p.listMonthly, total: p.total, offer: p.offer, save: s.cents, pct: s.pct };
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
}

/** Shows `p` on the price slide; numbers run smoothly to their new values (not with reduced motion). */
export function setPrice(p: PriceFigures, animate = true): void {
  target = p;
  if (!root) return;
  // The exact figures, at once, for tests and assistive tech.
  root.dataset.offer = String(p.offer);
  root.dataset.monthly = String(p.monthly);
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
