// Videos over the slides (deviation 28). In a call the slides keep the size they have without one; the
// other person's video lies on the slide in its "video spot" (deck data), the own picture is a small circle
// bottom left of the slide area, further people small circles beside it. The video elements are the
// call's bubbles (`.pb`), only moved and resized here, so they keep playing.
//
// Tight slides (no real free area): the presenter sees where the customer sees him, as a translucent
// outline ("silhouette"), and can move and resize it; the customer's screen follows through `place`. The
// customer's video tile on the presenter's page can be moved there too, for his own view only.
import { de } from '../i18n/de';
import type { AppApi } from '../ui/app';
import { DECK } from '../ui/deck';
import { FALLBACK } from '../ui/spot-detect';
import type { Spot } from '../ui/types';
import { $, mk } from '../ui/util';

export interface Place { x: number; y: number; d: number }
export interface OverPerson { id: string; self: boolean; host: boolean; name: string; bub: HTMLElement; card: HTMLElement }
interface Circle { cx: number; cy: number; d: number }
interface Box { l: number; t: number; r: number; b: number }

/** Bounds of a moved place (also checked by the server, crates/proto). */
export const PLACE_MIN_D = 120, PLACE_MAX_D = 640;
const SW = 1920, SH = 1080;
/** Throttle for `place` while dragging (about 16 per second), plus the final value on release. */
const SEND_MS = 60;
/** A pointer must move this far before it is a drag (a shorter press is a click and does nothing). */
const DRAG_PX = 5;
/** The hint on a tight slide stays this long. */
const HINT_MS = 2600;
/** The spot's speaker keeps it at least this long before another speaker takes it. */
const SPEAKER_HOLD_MS = 2500;

let A: AppApi;
let ROLE: 'host' | 'guest' = 'guest';
let sendPlace: (slide: number, at: Place | null) => void = () => {};
let list: () => OverPerson[] = () => [];
let selfStream: () => MediaStream | null = () => null;

const body = document.body;
const people = $('#people');
const ctl = $('#ctl');
/** Moved places of this call per slide (the server's state; the presenter's own on his page). */
const places = new Map<number, Place>();
/** The customer tile moved by the presenter for his own view, per slide (position only, not sent). */
const localTile = new Map<number, { x: number; y: number }>();
/** Tight slides whose hint was shown in this call; after a drag no more hints. */
const hinted = new Set<number>();
let dragged = false;
let lastPlaceAt = 0;
/** The remote who has the spot (most recent speaker, held a moment). */
let spotHolder: string | null = null;
let spotSince = 0;
/** Mode as last shown: during a switch between Face to Face and the slides the videos follow the morph. */
let shownMode: 'deck' | 'f2f' = 'f2f';
/** Target sizes in CSS pixels per person (drives the layer request). */
const targets = new Map<string, number>();

/* ---------- Silhouette (presenter, tight slides) ---------- */
const GRIP = '<svg viewBox="0 0 24 24"><path d="M12 3v18M3 12h18M12 3l-3 3M12 3l3 3M12 21l-3-3M12 21l3-3M3 12l3-3M3 12l3 3M21 12l-3-3M21 12l-3 3"/></svg>';
const sil = mk(`<div id="me-place" tabindex="0" role="button" hidden><div class="mp-pic"><video muted playsinline autoplay></video>` +
  `<div class="av"><span></span></div></div><span class="mp-ring"></span><span class="mp-lbl"></span>` +
  `<span class="mp-grip">${GRIP}</span><span class="mp-size" role="presentation"></span><span class="mp-hint"></span></div>`);
$('.mp-lbl', sil).textContent = de.call.placeLabel;
$('.mp-hint', sil).textContent = de.call.placeHint;
$('.mp-size', sil).title = de.call.placeSize;
sil.setAttribute('aria-label', de.call.placeAria);
sil.style.viewTransitionName = 'wtg-me-place';
const silVideo = $<HTMLVideoElement>('video', sil);

/* ---------- Geometry ---------- */
const stageBox = (): DOMRect => $('#stage').getBoundingClientRect();
const curSlide = (): number => (A.S.mode === 'deck' ? A.S.at : A.S.i);
export function spotOf(i: number): Spot { return DECK[i]?.spot ?? FALLBACK; }
const tight = (i: number): boolean => !!spotOf(i).tight;
const toPx = (p: { x: number; y: number; d: number }, r: DOMRect): Circle => {
  const k = r.width / SW;
  return { cx: r.left + p.x * k, cy: r.top + p.y * k, d: p.d * k };
};
const toSlide = (c: Circle, r: DOMRect): Place => {
  const k = r.width / SW;
  return { x: (c.cx - r.left) / k, y: (c.cy - r.top) / k, d: c.d / k };
};
const box = (e: Element): Box => { const b = e.getBoundingClientRect(); return { l: b.left, t: b.top, r: b.right, b: b.bottom }; };
const circleHits = (c: Circle, o: Box, m: number): boolean => {
  const x = Math.max(o.l - m, Math.min(c.cx, o.r + m)), y = Math.max(o.t - m, Math.min(c.cy, o.b + m));
  return (c.cx - x) ** 2 + (c.cy - y) ** 2 < (c.d / 2) ** 2;
};
const boxesHit = (a: Box, b: Box, m: number): boolean => a.l < b.r + m && a.r + m > b.l && a.t < b.b + m && a.b + m > b.t;
const circlesHit = (a: Circle, b: Circle): boolean => Math.hypot(a.cx - b.cx, a.cy - b.cy) < (a.d + b.d) / 2 - 2;
const visible = (e: HTMLElement): boolean => !e.hidden && e.getClientRects().length > 0 && getComputedStyle(e).display !== 'none';

/** What the call itself puts on the bottom of the screen: the control bar and the offer chip. */
function chrome(): Box[] {
  const out: Box[] = [];
  if (visible(ctl)) out.push(box(ctl));
  const chip = document.getElementById('offer-chip');
  if (chip && visible(chip)) out.push(box(chip));
  return out;
}
/** Keeps a circle inside the stage and off the obstacles (moved up past them). */
function settle(c: Circle, r: DOMRect, obstacles: Box[]): Circle {
  const out = { ...c };
  const clampIn = () => {
    const h = out.d / 2;
    out.cx = Math.min(Math.max(out.cx, r.left + h), r.right - h);
    out.cy = Math.min(Math.max(out.cy, Math.max(r.top, 0) + h), Math.min(r.bottom, innerHeight) - h);
  };
  clampIn();
  for (let n = 0; n < 3; n++) {
    let moved = false;
    for (const o of obstacles) if (circleHits(out, o, 8)) { out.cy = o.t - 8 - out.d / 2; moved = true; }
    if (!moved) break;
    clampIn();
  }
  return out;
}
/** A place the server accepts: whole pixels, inside the slide, size within the bounds. */
export function boundPlace(p: Place): Place {
  const d = Math.round(Math.min(PLACE_MAX_D, Math.max(PLACE_MIN_D, p.d)));
  const h = Math.ceil(d / 2);
  return { x: Math.round(Math.min(SW - h, Math.max(h, p.x))), y: Math.round(Math.min(SH - h, Math.max(h, p.y))), d };
}

/* ---------- Layout ---------- */
function setCircle(e: HTMLElement, c: Circle): void {
  const d = Math.max(0, Math.round(c.d));
  e.style.width = e.style.height = d + 'px';
  e.style.transform = `translate3d(${Math.round(c.cx - d / 2)}px,${Math.round(c.cy - d / 2)}px,0)`;
}
/** Jump without a glide (next frame transitions again). */
function instant(e: HTMLElement): void {
  e.classList.add('now');
  void e.offsetWidth;
  requestAnimationFrame(() => e.classList.remove('now'));
}
function cardCircle(p: OverPerson): Circle {
  const b = p.card.getBoundingClientRect();
  return { cx: b.left + b.width / 2, cy: b.top + b.height / 2, d: Math.min(b.width, b.height) };
}
function selfSize(r: DOMRect): number { return Math.round(Math.min(104, Math.max(56, Math.min(r.height, innerHeight) * 0.13))); }

/** The remote who gets the spot: on a guest page the presenter (mirror), else the latest speaker. */
function holder(remotes: OverPerson[]): OverPerson | undefined {
  if (ROLE === 'guest') return remotes.find(p => p.host) ?? remotes[0];
  return remotes.find(p => p.id === spotHolder) ?? remotes[0];
}

/** The remote spot's place on this page for slide i, in slide pixels. */
function remotePlace(i: number): Place {
  const s = spotOf(i);
  if (ROLE === 'guest') return places.get(i) ?? s;
  const l = localTile.get(i);
  return l ? { x: l.x, y: l.y, d: s.d } : s;
}

let lastRender = { slide: -1 };
export function render(): void {
  const all = list();
  const call = A.S.call;
  people.classList.toggle('on', call);
  const remotes = all.filter(p => !p.self);
  const me = all.find(p => p.self);
  const settled = !A.S.busy || (A.S.mode === 'deck' && shownMode === 'deck');
  const i = curSlide();
  const r = stageBox();
  targets.clear();
  if (!call) { hideSil(); return; }
  if (A.S.mode === 'f2f' || !settled) {
    // Face to Face, or the morph between: park the bubbles on their cards (glide there while leaving the
    // slides; hidden while Face to Face shows or the slides are still being revealed).
    const leaving = A.S.mode === 'f2f' && !settled && shownMode === 'deck';
    for (const p of all) {
      p.bub.classList.toggle('gone', !leaving);
      if (!leaving) instant(p.bub);
      setCircle(p.bub, cardCircle(p));
      p.bub.classList.remove('movable');
      p.bub.classList.toggle('spot', p === holder(remotes));
    }
    if (A.S.mode === 'f2f' && !A.S.busy) shownMode = 'f2f';
    hideSil();
    for (const p of remotes) { const b = p.card.getBoundingClientRect(); targets.set(p.id, Math.min(b.width, b.height)); }
    return;
  }
  shownMode = 'deck';
  const fresh = lastRender.slide !== i;
  lastRender = { slide: i };
  const base = chrome();
  // Own picture and further people: small circles bottom left of the slide area, above the chip and off the bar.
  const sd = selfSize(r);
  const smalls = [me, ...remotes.filter(p => p !== holder(remotes))].filter((p): p is OverPerson => !!p);
  const used: Box[] = [];
  let x = r.left + 14 + sd / 2;
  // Below the slide when the window has room there (letterbox), else on the slide's bottom-left corner.
  let floor = r.bottom + sd + 12 <= innerHeight - 8 ? r.bottom + 10 + sd : Math.min(r.bottom, innerHeight) - 14;
  for (const o of base) if (o.l < r.left + 14 + sd + 8 && o.r > r.left && o.t < floor) floor = Math.min(floor, o.t - 10);
  for (const p of smalls) {
    let c: Circle = { cx: x, cy: floor - sd / 2, d: sd };
    for (const o of base) if (circleHits(c, o, 8)) c = { ...c, cy: o.t - 10 - sd / 2 };
    setCircle(p.bub, c);
    p.bub.classList.remove('gone', 'spot', 'movable');
    used.push({ l: c.cx - sd / 2, t: c.cy - sd / 2, r: c.cx + sd / 2, b: c.cy + sd / 2 });
    targets.set(p.id, sd);
    x += sd + 10;
  }
  const obstacles = [...base, ...used];
  const h = holder(remotes);
  if (h) {
    let c: Circle;
    if (ROLE === 'host' && tight(i) && !localTile.has(i)) {
      // Tight slide on the presenter's page: the spot shows where the customer sees *him* (silhouette), so
      // the customer's own tile waits beside the presenter's small picture, bottom left, until moved.
      // Below the slide (letterbox) it takes the row's size, so it stays off the slide; on the slide a
      // little larger than the own picture (the slide is full: that is why it is tight).
      const below = floor - sd >= r.bottom - 1;
      const d = below ? sd : Math.round(sd * 1.15);
      c = { cx: x - sd / 2 + d / 2, cy: floor - d / 2, d };
      // No room below the slide: the band above it (right of the call bar) if it has room, else on the slide.
      const top: Circle = { cx: r.right - 14 - sd / 2, cy: Math.max(r.top, 0) / 2, d: sd };
      const bars = ['callbar', 'banner'].map(id => document.getElementById(id)).filter((e): e is HTMLElement => !!e && visible(e)).map(box);
      if (!below && r.top >= sd + 16 && !bars.some(o => circleHits(top, o, 8))) c = top;
      else for (const o of base) if (circleHits(c, o, 8)) c = { ...c, cy: o.t - 10 - d / 2 };
      // In the letterbox it is kept in the row beside the own picture; on the slide, inside the slide.
      if (c.cy > r.top && (!below || [...base, ...used].some(o => circleHits(c, o, 4)))) c = settle(c, r, base);
    } else c = settle(toPx(remotePlace(i), r), r, obstacles);
    setCircle(h.bub, c);
    h.bub.classList.remove('gone');
    h.bub.classList.add('spot');
    const movable = ROLE === 'host' && tight(i);
    h.bub.classList.toggle('movable', movable);
    if (movable) { h.bub.tabIndex = 0; h.bub.setAttribute('aria-label', de.call.tileAria(h.name)); }
    else { h.bub.removeAttribute('tabindex'); h.bub.removeAttribute('aria-label'); }
    targets.set(h.id, c.d);
  }
  // The silhouette: the presenter's own video as the customer sees it, on tight slides only.
  if (ROLE === 'host' && tight(i) && remotes.length) showSil(i, r, obstacles, h ? h.bub : null, fresh);
  else hideSil();
}

/* ---------- Silhouette ---------- */
function silPlace(i: number): Place { return places.get(i) ?? spotOf(i); }
function showSil(i: number, r: DOMRect, obstacles: Box[], tile: HTMLElement | null, fresh: boolean): void {
  const wasHidden = sil.hidden;
  sil.hidden = false;
  sil.dataset.slide = String(i);
  const st = selfStream();
  if (silVideo.srcObject !== st) { silVideo.srcObject = st; if (st) silVideo.play().catch(() => {}); }
  const me = list().find(p => p.self);
  sil.classList.toggle('camoff', !!me?.bub.classList.contains('camoff'));
  $('.av span', sil).textContent = $('.av span', me?.bub ?? sil).textContent ?? '';
  if (!drag || drag.el !== sil) {
    const c = settle(toPx(silPlace(i), r), r, obstacles);
    if (wasHidden) instant(sil);
    setCircle(sil, c);
  }
  overlapCheck(tile);
  if (fresh && !dragged && !hinted.has(i)) {
    hinted.add(i);
    sil.classList.remove('hint'); void sil.offsetWidth; sil.classList.add('hint');
    window.setTimeout(() => sil.classList.remove('hint'), HINT_MS);
  }
}
function hideSil(): void {
  if (sil.hidden) return;
  sil.hidden = true; sil.classList.remove('hint', 'drag');
}
/** While the silhouette lies on the customer's tile it shows no picture, so his face stays visible. */
function overlapCheck(tile: HTMLElement | null): void {
  if (!tile || sil.hidden) { sil.classList.remove('over'); return; }
  const a = sil.getBoundingClientRect(), b = tile.getBoundingClientRect();
  sil.classList.toggle('over', circlesHit({ cx: a.left + a.width / 2, cy: a.top + a.height / 2, d: a.width }, { cx: b.left + b.width / 2, cy: b.top + b.height / 2, d: b.width }));
}

/* ---------- Dragging ---------- */
interface Drag { el: HTMLElement; kind: 'move' | 'size' | 'tile'; id: number; x0: number; y0: number; c0: Circle; moved: boolean; slide: number }
let drag: Drag | null = null;
let sendT = 0, lastSend = 0;
function circleOf(e: HTMLElement): Circle {
  const b = e.getBoundingClientRect();
  return { cx: b.left + b.width / 2, cy: b.top + b.height / 2, d: b.width };
}
function stopAll(e: Event): void { e.stopPropagation(); }
function beginDrag(e: PointerEvent, el: HTMLElement, kind: Drag['kind']): void {
  if (e.button !== 0) return;
  e.preventDefault(); e.stopPropagation();
  el.setPointerCapture(e.pointerId);
  drag = { el, kind, id: e.pointerId, x0: e.clientX, y0: e.clientY, c0: circleOf(el), moved: false, slide: curSlide() };
}
function moveDrag(e: PointerEvent): void {
  if (!drag || e.pointerId !== drag.id) return;
  e.preventDefault(); e.stopPropagation();
  const dx = e.clientX - drag.x0, dy = e.clientY - drag.y0;
  if (!drag.moved && Math.hypot(dx, dy) < DRAG_PX) return;
  if (!drag.moved) { drag.moved = true; drag.el.classList.add('drag'); }
  const r = stageBox();
  let c: Circle;
  if (drag.kind === 'size') {
    const k = r.width / SW;
    // The handle sits on the rim: its distance from the centre is the new radius.
    const d = Math.min(PLACE_MAX_D * k, Math.max(PLACE_MIN_D * k, 2 * Math.hypot(e.clientX - drag.c0.cx, e.clientY - drag.c0.cy)));
    c = { cx: drag.c0.cx, cy: drag.c0.cy, d };
  } else c = { cx: drag.c0.cx + dx, cy: drag.c0.cy + dy, d: drag.c0.d };
  applyDrag(c, false);
}
function obstaclesNow(): Box[] {
  const out = chrome();
  for (const p of list()) if (!p.bub.classList.contains('spot') && !p.bub.classList.contains('gone')) out.push(box(p.bub));
  return out;
}
function applyDrag(c: Circle, final: boolean): void {
  if (!drag) return;
  const r = stageBox();
  const set = settle(c, r, obstaclesNow());
  if (drag.kind === 'tile') {
    const p = toSlide(set, r);
    localTile.set(drag.slide, { x: Math.round(p.x), y: Math.round(p.y) });
    setCircle(drag.el, set);
    overlapCheck(drag.el);
    return;
  }
  const p = boundPlace(toSlide(set, r));
  places.set(drag.slide, p);
  setCircle(sil, toPx(p, r));
  overlapCheck(list().find(q => q.bub.classList.contains('spot'))?.bub ?? null);
  throttledSend(drag.slide, p, final);
}
function throttledSend(slide: number, p: Place | null, final: boolean): void {
  clearTimeout(sendT);
  const now = performance.now();
  if (final || now - lastSend >= SEND_MS) { lastSend = now; sendPlace(slide, p); return; }
  sendT = window.setTimeout(() => { lastSend = performance.now(); sendPlace(slide, places.get(slide) ?? null); }, SEND_MS - (now - lastSend));
}
function endDrag(e: PointerEvent): void {
  if (!drag || e.pointerId !== drag.id) return;
  e.stopPropagation();
  const d = drag;
  if (d.moved) {
    applyDrag(circleOf(d.el), true);
    if (d.kind !== 'tile') dragged = true;
    d.el.classList.remove('drag');
  }
  drag = null;
  // The clicker (arrow keys) pages again at once.
  d.el.blur();
  render();
}
function resetPlace(i: number): void {
  places.delete(i);
  clearTimeout(sendT);
  sendPlace(i, null);
  render();
}
function wireDrag(el: HTMLElement, kindOf: (e: PointerEvent) => Drag['kind'] | null): void {
  el.addEventListener('pointerdown', e => { const k = kindOf(e); if (k) beginDrag(e, el, k); else e.stopPropagation(); });
  el.addEventListener('pointermove', moveDrag);
  el.addEventListener('pointerup', endDrag);
  el.addEventListener('pointercancel', endDrag);
  for (const t of ['click', 'touchstart', 'touchend', 'mousedown', 'wheel'] as const) el.addEventListener(t, stopAll, { passive: true });
}

/** Arrow keys move, + and − resize (silhouette), Esc returns to the default. */
function keyMove(e: KeyboardEvent, el: HTMLElement, kind: 'move' | 'tile'): void {
  const step = e.shiftKey ? 80 : 20;
  const dir: Record<string, [number, number, number]> = {
    ArrowLeft: [-step, 0, 0], ArrowRight: [step, 0, 0], ArrowUp: [0, -step, 0], ArrowDown: [0, step, 0],
    '+': [0, 0, 20], '=': [0, 0, 20], '-': [0, 0, -20],
  };
  const i = curSlide();
  if (e.key === 'Escape') {
    e.preventDefault(); e.stopPropagation();
    if (kind === 'tile') { localTile.delete(i); render(); } else resetPlace(i);
    return;
  }
  const m = dir[e.key];
  if (!m || (kind === 'tile' && m[2])) return;
  e.preventDefault(); e.stopPropagation();
  const r = stageBox(), k = r.width / SW;
  const c = circleOf(el);
  drag = { el, kind, id: -1, x0: 0, y0: 0, c0: c, moved: true, slide: i };
  applyDrag({ cx: c.cx + m[0] * k, cy: c.cy + m[1] * k, d: Math.min(PLACE_MAX_D * k, Math.max(PLACE_MIN_D * k, c.d + m[2] * k)) }, true);
  drag = null;
}

/* ---------- From the call ---------- */
export function setPlaces(l: { slide: number; at: Place }[]): void {
  places.clear();
  for (const p of l) places.set(p.slide, p.at);
  render();
}
export function setPlace(slide: number, at: Place | null): void {
  const now = performance.now();
  // Live updates while the presenter drags: short glides between them; a single change glides calmly.
  const live = now - lastPlaceAt < 300;
  lastPlaceAt = now;
  if (at) places.set(slide, at); else places.delete(slide);
  for (const p of list()) p.bub.classList.toggle('follow', live);
  render();
}
export function spoke(id: string): void {
  const now = performance.now();
  if (id === spotHolder) { spotSince = now; return; }
  const p = list().find(q => q.id === id);
  if (!p || p.self || (spotHolder && now - spotSince < SPEAKER_HOLD_MS)) return;
  spotHolder = id; spotSince = now;
  render();
}
/** The call ended or this page left it: every place back to its default. */
export function reset(): void {
  places.clear(); localTile.clear(); hinted.clear(); dragged = false; spotHolder = null; shownMode = 'f2f';
  hideSil();
}
/** Test and debugging hook: the current slide, its spot, the moved places (no media, no tokens). */
export function debug(): unknown {
  const i = curSlide();
  return { slide: i, spot: spotOf(i), places: [...places].map(([slide, at]) => ({ slide, at })), local: [...localTile], sil: !sil.hidden, hinted: [...hinted], dragged, shownMode };
}
/** Rendered size of a person's video in CSS pixels (for the layer request), or null. */
export function size(id: string): number | null { return targets.get(id) ?? null; }

export function init(app: AppApi, role: 'host' | 'guest', o: { people: () => OverPerson[]; send: (slide: number, at: Place | null) => void; selfStream: () => MediaStream | null }): void {
  A = app; ROLE = role; list = o.people; sendPlace = o.send; selfStream = o.selfStream;
  if (role === 'host') {
    body.appendChild(sil);
    wireDrag(sil, e => ((e.target as Element).closest('.mp-size') ? 'size' : 'move'));
    sil.addEventListener('dblclick', e => { e.stopPropagation(); resetPlace(curSlide()); });
    sil.addEventListener('keydown', e => keyMove(e, sil, 'move'));
    // The customer's tile: movable only on tight slides, for this page only.
    people.addEventListener('pointerdown', e => {
      const t = (e.target as Element).closest<HTMLElement>('.pb.movable');
      if (t) beginDrag(e, t, 'tile');
    });
    people.addEventListener('pointermove', moveDrag);
    people.addEventListener('pointerup', endDrag);
    people.addEventListener('pointercancel', endDrag);
    people.addEventListener('dblclick', e => {
      if (!(e.target as Element).closest('.pb.movable')) return;
      e.stopPropagation(); localTile.delete(curSlide()); render();
    });
    people.addEventListener('keydown', e => {
      const t = (e.target as Element).closest<HTMLElement>('.pb.movable');
      if (t) keyMove(e, t, 'tile');
    });
  }
  for (const t of ['click', 'touchstart', 'touchend', 'mousedown'] as const) people.addEventListener(t, stopAll, { passive: true });
  addEventListener('resize', render);
  if (ctl && 'ResizeObserver' in window) new ResizeObserver(() => render()).observe(ctl);
  new MutationObserver(() => render()).observe(body, { attributes: true, attributeFilter: ['class'] });
}
