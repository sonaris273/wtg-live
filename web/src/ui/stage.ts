// Slides: building the stage and the slide change animation (ported from legacy/app.js).
import { de } from '../i18n/de';
import { DECK, PRICE_INDEX } from './deck';
import { priceIntro } from './price-intro';
import { emit, el, hooks, idle, S } from './state';
import { run, T } from './timeline';
import type { Layer } from './types';
import { $, $$, E, esc, RM } from './util';

const pct = (v: number, of: number) => (v / of * 100).toFixed(4) + '%';
function layerHTML(l: Layer, title: string): string {
  const box = `left:${pct(l.x, 1920)};top:${pct(l.y, 1080)};width:${pct(l.w, 1920)};height:${pct(l.h, 1080)}`;
  const c = l.crop;
  const inner = `left:${pct(c.x, l.w)};top:${pct(c.y, l.h)};width:${pct(c.w, l.w)};height:${pct(c.h, l.h)}`;
  if (l.type === 'img') return `<div class="layer" style="${box}"><img src="${l.src}" alt="${esc(title)}" draggable="false" decoding="async" style="${inner}"></div>`;
  const base = l.src.replace(/\.mp4$/, '');
  return `<div class="layer vid" style="${box};--r:${(l.radius / 1920 * 100).toFixed(3)}cqw;--rot:${l.rot || 0}deg">` +
    `<video muted loop playsinline preload="auto" poster="${l.poster}" style="${inner}">` +
    `<source src="${base}.mp4" type="video/mp4"><source src="${base}.webm" type="video/webm"></video></div>`;
}
el.stage.innerHTML = DECK.map((s, i) => `<section class="slide" data-i="${i}" aria-label="${esc(de.doc.slideAria(s.n, s.title))}">` +
  s.layers.map(l => layerHTML(l, s.title)).join('') + '<div class="shade"></div></section>').join('') + '<div id="edge"></div>';

export const slides = $$('.slide', el.stage);
const edge = $('#edge');
export const N = slides.length;

/** Where a slide video should be: in a call, the time since its slide began on the shared clock (spec 13, M5). */
function videoTarget(v: HTMLVideoElement, k: number): number | null {
  const e = hooks.videoClock ? hooks.videoClock(k) : null;
  return e === null || !(v.duration > 0) ? null : e % v.duration;
}
/** Seeks only when the video is off by more than this (a seek costs a short decode stall). */
const VIDEO_SYNC_S = 0.08;
function syncVideo(v: HTMLVideoElement, k: number): void {
  const t = videoTarget(v, k);
  if (t === null) return;
  let d = Math.abs(v.currentTime - t);
  d = Math.min(d, v.duration - d);
  if (d > VIDEO_SYNC_S) v.currentTime = t;
}
export function playVideos(): void {
  slides.forEach((s, k) => $$<HTMLVideoElement>('video', s).forEach(v => {
    if (k === S.i && S.mode === 'deck') {
      if (v.dataset.on !== '1') {
        v.dataset.on = '1';
        v.currentTime = videoTarget(v, k) ?? 0;
        if (!(v.duration > 0)) v.addEventListener('loadedmetadata', () => syncVideo(v, k), { once: true });
      }
      v.play().catch(() => {});
    } else { v.pause(); v.dataset.on = ''; }
  }));
}
// Playback drifts (start-up, stalls, timer differences), and a late joiner learns the start only after its
// video began: check four times a second (a few property reads; a seek only past VIDEO_SYNC_S).
setInterval(() => {
  if (!hooks.videoClock || S.mode !== 'deck') return;
  $$<HTMLVideoElement>('video', slides[S.i]).forEach(v => { if (v.dataset.on === '1' && !v.paused) syncVideo(v, S.i); });
}, 250);
export function setSlide(i: number): void {
  slides.forEach((s, k) => s.classList.toggle('cur', k === i));
  S.i = S.at = i;
}
export function ui(): void {
  $('#count').textContent = `${S.i + 1} / ${N}`;
  $('#progress i').style.width = ((S.i + 1) / N * 100).toFixed(2) + '%';
  $('#progress').classList.toggle('on', S.mode === 'deck');
  $('#b-f2f b').textContent = S.mode === 'f2f' ? de.ctl.toDeck : de.ctl.f2f;
  $('#b-cam').setAttribute('aria-pressed', String(S.call ? !!(hooks.camOn && hooks.camOn()) : !!S.cam));
  $$('.gridin button').forEach((b, k) => b.classList.toggle('cur', k === S.i));
  const h = S.mode === 'f2f' ? '#face' : '#folie-' + (S.i + 1);
  if (!S.guest) try { if (location.hash !== h) history.replaceState(null, '', h); } catch { /* frame without history */ }
}

/** The animation into the price slide is running (deviation 29). */
let intro = false;
export const introRunning = (): boolean => intro;
/** Ends the animation into the price slide at once, on the price slide. */
export function skipIntro(): void { if (intro) T.finish(); }

// S.at = target currently being paged to (so a fast double click on the clicker moves two slides)
export function go(n: number, how?: string): void {
  if (S.mode !== 'deck') return;
  n = Math.max(0, Math.min(N - 1, n | 0));
  // Any paging during the animation into the price slide skips it (and tells the guests to skip it too).
  if (intro) { const at = S.at; skipIntro(); if (!S.guest) emit({ i: at, mode: 'deck', how: 'jump' }); return; }
  if (S.busy) { if (!how && n !== S.at) { S.queue = n; S.at = n; } return; }
  if (n === S.i) return;
  const a = slides[S.i] as HTMLElement, b = slides[n] as HTMLElement, dir = n > S.i ? 1 : -1;
  const jump = how === 'jump' || Math.abs(n - S.i) > 1 || RM.matches;
  const shA = $('.shade', a);
  S.busy = true; S.at = n;
  emit({ i: n, mode: 'deck', how: jump ? 'jump' : '' });
  b.classList.add('anim');
  const dur = jump ? .5 : .9;
  $('#count').textContent = `${n + 1} / ${N}`;
  $('#progress i').style.width = ((n + 1) / N * 100).toFixed(2) + '%';
  const finish = () => {
    for (const s of [a, b]) { s.style.cssText = ''; $('.shade', s).style.opacity = '0'; }
    a.classList.remove('cur'); b.classList.remove('anim'); b.classList.add('cur');
    edge.style.opacity = '0';
    S.i = n; S.busy = false;
    playVideos(); ui();
    const q = S.queue; S.queue = null;
    if (q !== null && q !== n) go(q); else idle();
  };
  // One step forward onto the price slide: the animation leads into it (not with reduced motion: `jump`).
  if (!jump && dir > 0 && n === PRICE_INDEX) {
    b.classList.remove('anim');
    intro = true;
    priceIntro(a, b, () => { intro = false; finish(); });
    return;
  }
  run(dur, t => {
    const p = E.ioQ(t / dur);
    if (jump) {
      b.style.opacity = String(p);
      b.style.transform = RM.matches ? '' : `scale(${1.03 - .03 * p})`;
      shA.style.opacity = String(.35 * p);
      return;
    }
    const x = dir > 0 ? (1 - p) * 100 : p * 100;
    a.style.transform = `translateX(${-dir * 7 * p}%) scale(${1 - .045 * p})`;
    shA.style.opacity = String(.55 * p);
    b.style.clipPath = dir > 0 ? `inset(0 0 0 ${x}%)` : `inset(0 ${100 - x}% 0 0)`;
    b.style.transform = `translateX(${dir * 9 * (1 - p)}%)`;
    edge.style.left = x + '%';
    edge.style.opacity = Math.sin(p * Math.PI).toFixed(3);
  }, finish);
}
export const next = (): void => go(S.at + 1);
export const prev = (): void => go(S.at - 1);
