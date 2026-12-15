// The seller's offer panel (deviation 26): the controls exist only on the presenter's page, never in a
// guest's DOM. The seller sets what he learns about the buyer; the price is computed here. The figures and
// the explanation (age, the four levels, what each takes off) go to the price slide and, in a call, to
// everyone: the price slide (slide 16 of the built-in deck) shows them to the buyer as the reason for his
// price. The controls' state is kept in
// this browser.
import { de } from '../i18n/de';
import { hooks } from '../ui/state';
import { $, $$, esc, mk, store } from '../ui/util';
import {
  computePrice, decimal, defaultInput, euros, FORMULA_CONFIRMED, LEVEL_MAX, LEVEL_MIN, QUALIFICATIONS,
  saving, validAge, type OfferInput, type PriceFigures, type Qualification,
} from './formula';
import { PRICE_SLIDE, setPrice } from './slide';

const o = de.offer;
const KEY = 'offer';
const KEY_MIN = 'offer-min';

function load(): OfferInput {
  const d = defaultInput();
  const v = store.get<Partial<OfferInput> | null>(KEY, null);
  if (!v || typeof v !== 'object') return d;
  const age = typeof v.age === 'number' && Number.isFinite(v.age) ? Math.round(v.age) : null;
  const levels = { ...d.levels };
  for (const q of QUALIFICATIONS) {
    const x = v.levels?.[q];
    if (typeof x === 'number' && x >= LEVEL_MIN && x <= LEVEL_MAX) levels[q] = Math.round(x);
  }
  return { age, levels };
}

const MIN_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>';
const OPEN_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg>';

function qualHTML(q: Qualification): string {
  const t = o.levels[q] as { label: string; min: string; max: string };
  return `<div class="o-q"><div class="o-row"><label for="o-${q}">${esc(t.label)}</label><span class="o-v" data-v="${q}"></span></div>` +
    `<input type="range" id="o-${q}" data-q="${q}" min="${LEVEL_MIN}" max="${LEVEL_MAX}" step="1">` +
    `<div class="o-ends" aria-hidden="true"><span>${esc(t.min)}</span><span>${esc(t.max)}</span></div></div>`;
}

export function initOfferPanel(): void {
  let input = load();
  let minimised = store.get<boolean>(KEY_MIN, false) === true;

  const panel = mk(`<aside id="offer" data-v2 aria-label="${esc(o.panelAria)}">
    <header class="o-head"><div><p class="o-eye">${esc(o.onlyYou)}</p><h2>${esc(o.title)}</h2><p class="o-sub">${esc(PRICE_SLIDE >= 0 ? o.onSlide(PRICE_SLIDE + 1) : o.noPriceSlide)}</p></div>
      <button type="button" class="o-min" title="${esc(o.minimise)}" aria-label="${esc(o.minimise)}">${MIN_ICON}</button></header>
    <div class="o-sum" aria-live="polite"><p class="o-m"><b></b></p><p class="o-off"><span></span><em></em></p></div>
    ${FORMULA_CONFIRMED ? '' : `<p class="o-warn" role="note">${esc(o.unconfirmed)}</p>`}
    <div class="o-body">
      <h3>${esc(o.personal)}</h3>
      <label class="o-age" for="o-age">${esc(o.age)}</label>
      <input id="o-age" type="text" inputmode="numeric" maxlength="2" autocomplete="off" aria-describedby="o-hint">
      <p class="o-hint" id="o-hint"></p>
      <h3>${esc(o.quals)}</h3>
      ${QUALIFICATIONS.map(qualHTML).join('')}
      <button type="button" class="o-reset">${esc(o.reset)}</button>
    </div>
  </aside>`);
  const chip = mk(`<button type="button" id="offer-chip" data-v2 title="${esc(o.restore)}" aria-label="${esc(o.restore)}">` +
    `<span class="c-t"><b></b><span></span></span>${OPEN_ICON}</button>`);
  document.getElementById('app')?.append(panel, chip);

  const ageEl = $<HTMLInputElement>('#o-age', panel);
  const hint = $('.o-hint', panel);
  const ranges = $$<HTMLInputElement>('input[type=range]', panel);

  // Keys typed into a slider or the age field belong to the panel: no slide changes, no shortcuts.
  // On the buttons only Space and Enter (they press the button); other keys, e.g. a clicker, still page.
  for (const el of [panel, chip]) {
    el.addEventListener('keydown', e => {
      const t = e.target as HTMLElement;
      if (t.tagName === 'INPUT') {
        e.stopPropagation();
        if (t === ageEl && (e.key === 'Enter' || e.key === 'Escape')) ageEl.blur();
      } else if (e.key === ' ' || e.key === 'Enter') e.stopPropagation();
    });
    // A swipe on a slider must not page the slides either.
    el.addEventListener('touchstart', e => e.stopPropagation(), { passive: true });
    el.addEventListener('touchend', e => e.stopPropagation(), { passive: true });
  }

  /**
   * The chip sits at the bottom left, in the letterbox where there is one; only when it would run into the
   * control bar (narrow windows, a wider bar in a call) does it move up above the bar.
   */
  const ctl = document.getElementById('ctl');
  function placeChip(): void {
    if (chip.hidden || !ctl) return;
    // Bottom left beside the control bar; if it would touch the bar, first a compact chip in the corner,
    // and only if that still touches it, above the bar (it then lies on the slide area).
    chip.classList.remove('lift', 'compact');
    const b = ctl.getBoundingClientRect();
    const hits = (): boolean => { const a = chip.getBoundingClientRect(); return b.width > 0 && a.right + 8 > b.left && a.left < b.right + 8; };
    if (hits()) chip.classList.add('compact');
    if (hits()) { chip.classList.remove('compact'); chip.classList.add('lift'); }
  }
  addEventListener('resize', placeChip);
  if (ctl && 'ResizeObserver' in window) new ResizeObserver(placeChip).observe(ctl);

  function layout(): void {
    document.body.classList.toggle('offer', !minimised);
    panel.hidden = minimised;
    chip.hidden = !minimised;
    placeChip();
    // The stage size depends on it: let the call re-measure its tiles.
    dispatchEvent(new Event('resize'));
  }
  /**
   * Minimise or restore as one calm motion: where the browser has view transitions the old and the new
   * layout cross-fade (the stage, Face to Face and the panel move together instead of snapping, and the
   * Face to Face headline does not glide on its own afterwards); elsewhere, during a logo transition or
   * with reduced motion, the layout changes at once. `body.relayout` is set until it has settled.
   */
  function setMinimised(min: boolean): void {
    minimised = min;
    store.set(KEY_MIN, min);
    const d = document as Document & { startViewTransition?: (cb: () => void) => { finished: Promise<void> } };
    const body = document.body;
    if (!d.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches || body.classList.contains('morph')) {
      layout();
      return;
    }
    body.classList.add('relayout');
    const done = () => body.classList.remove('relayout');
    try {
      d.startViewTransition(layout).finished.then(done, done);
    } catch {
      layout(); done();
    }
  }

  function show(p: PriceFigures): void {
    const s = saving(p);
    $('.o-m b', panel).textContent = o.perMonthShort(p.monthly);
    $('.o-off span', panel).textContent = euros(p.offer);
    $('.o-off em', panel).textContent = o.savePct(decimal(s.pct));
    $('.c-t b', chip).textContent = euros(p.offer);
    $('.c-t span', chip).textContent = o.perMonthShort(p.monthly);
  }

  function apply(fromUser: boolean): void {
    for (const r of ranges) {
      const q = r.dataset.q as Qualification, v = input.levels[q];
      if (r.value !== String(v)) r.value = String(v);
      r.style.setProperty('--p', `${((v - LEVEL_MIN) / (LEVEL_MAX - LEVEL_MIN)) * 100}%`);
      $(`[data-v="${q}"]`, panel).textContent = o.of10(v);
    }
    const raw = ageEl.value.trim();
    const bad = raw !== '' && validAge(input.age) === null;
    ageEl.classList.toggle('bad', bad);
    ageEl.setAttribute('aria-invalid', String(bad));
    hint.textContent = bad ? o.ageBad : o.ageHint;
    const p = computePrice(input);
    show(p);
    setPrice(p, fromUser);
    if (hooks.price) hooks.price(p);
    if (fromUser) store.set(KEY, input);
  }

  ageEl.value = input.age === null ? '' : String(input.age);
  ageEl.addEventListener('input', () => {
    const digits = ageEl.value.replace(/\D/g, '').slice(0, 2);
    if (digits !== ageEl.value) ageEl.value = digits;
    input = { ...input, age: digits === '' ? null : Number(digits) };
    apply(true);
  });
  for (const r of ranges) {
    // Set with the mouse: give the focus back, so the clicker pages the slides instead of moving the slider.
    r.addEventListener('pointerup', () => r.blur());
    r.addEventListener('input', () => {
      input = { ...input, levels: { ...input.levels, [r.dataset.q as Qualification]: Number(r.value) } };
      apply(true);
    });
  }
  $('.o-reset', panel).addEventListener('click', e => { input = defaultInput(); ageEl.value = ''; apply(true); (e.currentTarget as HTMLElement).blur(); });
  $('.o-min', panel).addEventListener('click', () => setMinimised(true));
  chip.addEventListener('click', () => setMinimised(false));

  layout();
  apply(false);
}
