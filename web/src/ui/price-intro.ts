// The animation that leads into the price slide (deviation 29): about 7 s, drawn live on one deterministic
// timeline like the logo transition, so it is sharp on every screen, runs on the customer's screen at the
// same time and can be seeked frame by frame in tests.
//
// One coast, twice. First in a storm ("Ohne Guide"): rain, dark clouds, what can go wrong drops in line by
// line and the weeks tick the counter down to −3.000 €, money falling off it like embers. Then the brand's
// sun rises on the horizon and a wave of light rolls out from it: where it passes, the storm becomes the
// sunset of Face to Face and the counter rolls through zero to +3.000 €; then the lines flip to their
// counterparts one by one, top to bottom.
//
// The pace is for reading along, one thing at a time, and nothing lies on top of anything else (the owner
// found a 7 s version far too fast and asked for about 17 s without overlaps). There are three lines only,
// the three that matter most for the sale (owner), and left and right belong together: with every line on
// the right two of slide 13's six weeks go by on the left.
//    0.0 –  1.2  the storm comes over the slide
//    1.2 –  5.0  what can go wrong: a line every 1.5 s, and with each two weeks of −500 €: −1.000, −2.000, −3.000 €
//    5.5 –  6.2  one sheet of lightning, it stands
//    6.2 –  8.8  sunrise, the wave of light; it takes the counter back to 0 and empties the weeks
//    8.6 – 11.2  the lines flip one by one (a second apart), and with each its two weeks of slide 13 come
//                back: the counter +200, +1.600, +3.000 €
//   12.6 – 14.3  three stickers are slapped onto the third line's card ("+ Anwälte" …), 0.7 s apart, each
//                with a small impact: little characters, die-cut with a white edge, that blink and sway;
//                they cover the card, like stickers do, and stand until 15.3
//   15.3 – 16.4  the card shakes and throws the stickers off; its line is there again
//   16.4 – 19.0  the lines and the counter leave, a burst of sparks out of the sun: "Spar mit uns!", it stands
//   19.0 – 20.5  the sun opens onto the price slide, its card and rows come in, the monthly price last
// The sun has the middle to itself (the counter is left of it, the lines right of it); texts that share a
// place change one after the other, never through each other.
//
// Words and figures are the built-in slides' own (i18n `intro`). Per frame only transforms, opacity, two
// clip/mask shapes and one canvas change; there are no CSS transitions in here.
import { de } from '../i18n/de';
import { P } from './logo-transition';
import { el } from './state';
import { run } from './timeline';
import { $, $$, clamp, E, esc, lerp, mk, seg } from './util';

const T = de.intro;
export const INTRO_SECONDS = 20.5;
const WEEKS = 6, STEP = 500, GAIN = [-500, 700, 700, 700, 700, 700];
/** When things happen (seconds): lines come in (a week ticks TICK after each), lightning, the wave, lines flip, stickers, the card shakes them off, leaving, burst, opening. */
const I0 = 1.2, ID = 1.5, TICK = .22, FLASH = 5.5, WAVE0 = 6.2, WAVE1 = 8.8, F0 = 8.6, FD = 1, S0 = 12.6, SD = .7, SHAKE = 15.3, LEAVE = 16.4, BURST = 16.9, OPEN = 19;
/** Weeks per line, and when week `k` lands (storm) and comes back (sunset): the two of a line 0.2 s apart. */
const PER = WEEKS / T.pairs.length;
const weekIn = (k: number) => I0 + Math.floor(k / PER) * ID + TICK + (k % PER) * .2;
const weekBack = (k: number) => F0 + Math.floor(k / PER) * FD + .25 + (k % PER) * .2;
/** What a line's weeks add up to in the sunset (slide 13: −500 + 700, then 700 + 700 …): +200, +1.400, +1.400. */
const LINE_GAIN = T.pairs.map((_, i) => GAIN.slice(i * PER, (i + 1) * PER).reduce((a, b) => a + b, 0));
const RMAX = 68;
/** The sun's place: % of the stage width, % of its height (the horizon of Face to Face). */
const SUN = { x: 50, y: 66 };

const CHECK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
const CROSS = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10M17 7L7 17"/></svg>';
const MINUS = '−';
/* ---------- the stickers' little characters (drawn here: flat shapes with a face, no image files) ---------- */
const INK = '#2a1240';
const face = (x: number, y: number, k = 1, ink = INK, cheeks = true): string =>
  `<circle class="eye" cx="${x - 3.6 * k}" cy="${y}" r="${1.5 * k}" fill="${ink}"/><circle class="eye" cx="${x + 3.6 * k}" cy="${y}" r="${1.5 * k}" fill="${ink}"/>` +
  `<path d="M${x - 3.4 * k} ${y + 3.8 * k}q${3.4 * k} ${3 * k} ${6.8 * k} 0" stroke="${ink}" stroke-width="${1.5 * k}" stroke-linecap="round" fill="none"/>` +
  (cheeks ? `<circle cx="${x - 6.4 * k}" cy="${y + 3.2 * k}" r="${1.7 * k}" fill="#ff8a8a" opacity=".75"/><circle cx="${x + 6.4 * k}" cy="${y + 3.2 * k}" r="${1.7 * k}" fill="#ff8a8a" opacity=".75"/>` : '');
/** A little robot head: antenna, ears, a dark visor with bright eyes and a smile. */
const bot = (cx: number, cy: number, w: number, h: number, col: string, dark: string): string =>
  `<path d="M${cx} ${cy - h / 2}v-5.5" stroke="${dark}" stroke-width="1.8" stroke-linecap="round" fill="none"/><circle cx="${cx}" cy="${cy - h / 2 - 7}" r="2.5" fill="#ffd35c"/>` +
  `<rect x="${cx - w / 2 - 2.4}" y="${cy - 3.2}" width="${w + 4.8}" height="6.4" rx="3.2" fill="${dark}"/>` +
  `<rect x="${cx - w / 2}" y="${cy - h / 2}" width="${w}" height="${h}" rx="${h * .34}" fill="${col}"/>` +
  `<rect x="${cx - w / 2 + 2.8}" y="${cy - h / 2 + 3}" width="${w - 5.6}" height="${h - 6.4}" rx="${(h - 6.4) * .42}" fill="#1d1035"/>` +
  face(cx, cy - 1.4, w / 26, '#fff', false) +
  `<circle cx="${cx - w * .3}" cy="${cy + 1.6}" r="${w * .055}" fill="#ff8a8a" opacity=".9"/><circle cx="${cx + w * .3}" cy="${cy + 1.6}" r="${w * .055}" fill="#ff8a8a" opacity=".9"/>`;
const star = (cx: number, cy: number, R: number, r: number): string =>
  'M' + Array.from({ length: 10 }, (_, n) => { const a = -Math.PI / 2 + n * Math.PI / 5, q = n % 2 ? r : R; return `${(cx + Math.cos(a) * q).toFixed(2)} ${(cy + Math.sin(a) * q).toFixed(2)}`; }).join('L') + 'Z';
const spark = (x: number, y: number, q: number): string => `<path d="M${x} ${y - q}q${q * .18} ${q * .82} ${q} ${q}q${-q * .82} ${q * .18}${-q} ${q}q${-q * .18}${-q * .82}${-q}${-q}q${q * .82}${-q * .18} ${q}${-q}z" fill="#ffd35c"/>`;
/**
 * One character per sticker, for its subject: a smiling pair of scales (the lawyers), three little robots (the
 * three virtual staff), a happy phone with a star (the app). Each `[viewBox, shapes]`.
 */
const STICKER_ART: [string, string][] = [
  ['0 0 64 60',
    '<rect x="19" y="50" width="26" height="6" rx="3" fill="#e9a52a"/><rect x="29.5" y="14" width="5" height="38" rx="2.5" fill="#f5b63a"/>' +
    '<rect x="7" y="13" width="50" height="5" rx="2.5" fill="#e9a52a"/><circle cx="32" cy="11" r="4.6" fill="#ffd35c"/>' +
    '<path d="M12 18L5.5 33M12 18l6.5 15M52 18l-6.5 15M52 18l6.5 15" stroke="#b9791a" stroke-width="1.6" stroke-linecap="round" fill="none"/>' +
    '<path d="M3 33h18a9 9 0 0 1-18 0z" fill="#ffd35c"/><path d="M43 33h18a9 9 0 0 1-18 0z" fill="#ffd35c"/>' +
    '<circle cx="32" cy="33" r="10.5" fill="#f5b63a"/><circle cx="32" cy="33" r="8.6" fill="#fff6d6"/>' + face(32, 31.4, .92)],
  ['0 0 84 58',
    bot(17, 38, 20, 16, '#ffd35c', '#c9941f') + bot(67, 38, 20, 16, '#ff8a5c', '#d95f3a') + bot(42, 33, 27, 22, '#5fe89a', '#2fae6a') +
    spark(8, 12, 3.4) + spark(77, 13, 2.8)],
  ['0 0 66 62',
    '<path d="M19 36q-9-2-10-11M47 36q9-2 10-11" stroke="#2b1a78" stroke-width="3.8" stroke-linecap="round" fill="none"/>' +
    '<circle cx="9" cy="24" r="2.9" fill="#2b1a78"/><circle cx="57" cy="24" r="2.9" fill="#2b1a78"/>' +
    '<rect x="19" y="8" width="28" height="48" rx="7.5" fill="#2b1a78"/><rect x="22.5" y="13.5" width="21" height="36" rx="4.5" fill="#ffcf6b"/>' +
    '<rect x="22.5" y="34" width="21" height="15.5" rx="4.5" fill="#ffb35c"/><rect x="22.5" y="34" width="21" height="6" fill="#ffb35c"/>' +
    '<rect x="29.5" y="10" width="7" height="1.8" rx=".9" fill="#6a58c4"/><rect x="29" y="51.6" width="8" height="1.7" rx=".85" fill="#6a58c4"/>' +
    face(33, 27.5, 1) +
    `<circle cx="49" cy="11" r="8.6" fill="#ff7a59"/><path d="${star(49, 11, 5.6, 2.4)}" fill="#fff"/>` + spark(7, 44, 3) + spark(59, 46, 2.4)],
];
const money = (v: number): string => {
  const r = Math.round(v / 50) * 50, a = Math.abs(r);
  const n = a >= 1000 ? `${Math.floor(a / 1000)}.${String(a % 1000).padStart(3, '0')}` : String(a);
  return `${r === 0 ? '' : r < 0 ? MINUS : '+'}${n} €`;
};
/** Yellow to orange to coral, as in the headlines of the slides. */
const mix = (p: number): string => {
  const stops: [number, number, number][] = [[255, 228, 106], [255, 194, 28], [255, 155, 61], [255, 122, 89]];
  const x = clamp(p) * (stops.length - 1), i = Math.min(stops.length - 2, Math.floor(x)), f = x - i;
  const a = stops[i] as [number, number, number], b = stops[i + 1] as [number, number, number];
  return `rgb(${a.map((v, k) => Math.round(lerp(v, b[k] as number, f))).join(',')})`;
};
const letters = (w: string) => [...w].map(c => (c === ' ' ? '<i class="sp"> </i>' : `<i>${esc(c)}</i>`)).join('');
const sine = (p: number) => .5 - .5 * Math.cos(Math.PI * clamp(p));

let root: HTMLElement | null = null;
function build(): HTMLElement {
  if (root) return root;
  const bird = (i: number, vb: string) => `<svg class="in-bird" viewBox="${vb}"><g fill="#2a1240">${(P.birds[i] as SVGElement).innerHTML}</g></svg>`;
  root = mk(`<div id="intro" aria-hidden="true">
    <div class="in-storm"><div class="in-scene">
      <div class="in-cl a"></div><div class="in-cl b"></div><div class="in-cl c"></div>
      <div class="in-ssea"></div><div class="in-flash"></div><div class="grain"></div><div class="in-vig"></div>
    </div></div>
    <div class="in-sky"><div class="in-scene">
      <div class="in-rays"></div><div class="in-halo"></div><div class="in-sun"></div><div class="in-sea"></div><div class="in-refl"></div>
      <div class="in-isle"><svg viewBox="0 0 440 300" preserveAspectRatio="xMaxYMax meet">
        <path d="M10 300 C 90 292 170 268 250 252 C 320 238 380 236 440 238 L 440 300 Z" fill="#26103d"/>
        <path d="M120 300 C 200 290 280 272 340 262 C 380 256 410 255 440 256 L 440 300 Z" fill="#1a0b2e"/>
        <svg x="250" y="62" width="150" height="190" viewBox="378 131 126 139" preserveAspectRatio="xMidYMax meet" overflow="visible">
          <g fill="#1f0c34">${P.palms.innerHTML}</g></svg></svg></div>
      ${bird(0, '128 182 80 30')}${bird(1, '177 151 83 22')}${bird(0, '128 182 80 30')}
    </div></div>
    <div class="in-front"></div>
    <canvas class="in-fx"></canvas>
    <div class="in-lay">
      <p class="in-badge bad"><span>${CROSS}</span>${esc(T.without)}</p>
      <p class="in-badge good"><span>${CHECK}</span>${esc(T.withUs)}</p>
      <div class="in-count">
        <p class="in-lab"><span class="bad">${esc(T.costLabel)}</span><span class="good">${esc(T.gainLabel)}</span></p>
        <p class="in-num"><b></b></p>
        <p class="in-cap"><span class="bad">${esc(T.costCap)}</span><span class="good">${esc(T.gainCap)}</span></p>
        <div class="in-weeks">${Array.from({ length: WEEKS }, (_, k) => `<span class="in-wk"><small>${esc(T.week(k + 1))}</small><b></b></span>`).join('')}</div>
      </div>
      <ul class="in-list">${T.pairs.map(p => `<li>
        <span class="in-face bad"><span class="mk">${CROSS}</span><span class="tx">${esc(p.bad)}</span></span>
        <span class="in-face good"><span class="mk">${CHECK}</span><span class="tx">${esc(p.good)}</span></span></li>`).join('')}</ul>
      <div class="in-stk">${T.plus.map((x, i) => `<span class="in-st s${i + 1}"><svg class="art" viewBox="${(STICKER_ART[i] as [string, string])[0]}" aria-hidden="true">${(STICKER_ART[i] as [string, string])[1]}</svg><b>${esc(x)}</b></span>`).join('')}</div>
    </div>
    <h2 class="in-say"><span class="a">${letters(T.say1)}</span><span class="b">${letters(T.say2)}</span></h2>
    <div class="in-ring"></div>
  </div>`);
  el.stage.appendChild(root);
  return root;
}

/* ---------- particles: computed from the time alone, so every point in time looks the same ---------- */
interface Rain { x: number; y: number; v: number; l: number; a: number }
interface Ember { k: number; x: number; y: number; vx: number; vy: number; r: number; life: number; c: string }
interface Front { a: number; o: number; l: number; ph: number; c: string }
interface Mote { x: number; y: number; v: number; ph: number; r: number; a: number }
interface Spark { vx: number; vy: number; k: number; life: number; d: number; w: number; c: string }
interface Slap { i: number; a: number; v: number; l: number; c: string }
const FX = (() => {
  let seed = 4711;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const gold = ['#fff6c8', '#ffe08a', '#ffc46b', '#ff9a3c', '#fc7465'];
  const pick = (a: string[]) => a[(rnd() * a.length) | 0] as string;
  return {
    rain: Array.from({ length: 170 }, (): Rain => ({ x: rnd(), y: rnd(), v: .9 + rnd() * .9, l: .025 + rnd() * .05, a: .1 + rnd() * .22 })),
    embers: Array.from({ length: WEEKS * 13 }, (_, n): Ember => ({
      k: n % WEEKS, x: 9 + rnd() * 30, y: 36 + rnd() * 8, vx: (rnd() - .5) * 7, vy: 2 + rnd() * 9, r: .16 + rnd() * .3, life: .7 + rnd() * .6,
      c: pick(['#ff5f52', '#ff7a59', '#ff9a3c', '#ffb37a']),
    })),
    front: Array.from({ length: 150 }, (): Front => ({ a: rnd() * Math.PI * 2, o: -1.6 + rnd() * 4.4, l: .5 + rnd() * 1.7, ph: rnd() * 6.28, c: pick(gold) })),
    motes: Array.from({ length: 80 }, (): Mote => ({ x: rnd() * 100, y: rnd() * 66, v: .6 + rnd() * 1.6, ph: rnd() * 6.28, r: .08 + rnd() * .2, a: .25 + rnd() * .55 })),
    // the little impact when a sticker lands: sparks flying out sideways from under it
    slaps: Array.from({ length: 3 * 22 }, (_, n): Slap => ({ i: n % 3, a: (rnd() < .5 ? 0 : Math.PI) + (rnd() - .5) * 1.5, v: 9 + rnd() * 16, l: .5 + rnd() * 1.1, c: pick(gold) })),
    burst: Array.from({ length: 190 }, (): Spark => {
      const a = -Math.PI * rnd(), sp = 22 + rnd() * 62;
      return { vx: Math.cos(a) * sp, vy: Math.sin(a) * sp * .8, k: 1.7 + rnd() * 1.5, life: .8 + rnd() * 1.1, d: rnd() * .12, w: .12 + rnd() * .24, c: pick(gold) };
    }),
  };
})();

type MaskStyle = CSSStyleDeclaration & { webkitMaskImage: string };
const px = (v: number) => v.toFixed(2) + 'px';
const op = (v: number) => clamp(v).toFixed(3);

/**
 * Plays the animation over slide `a` and ends on the price slide `b`. `done` runs once, when it has ended
 * or was skipped (`run`'s timeline: `window.__wtg.finish()`).
 */
export function priceIntro(a: HTMLElement, b: HTMLElement, done: () => void): void {
  const r = build();
  const W = el.stage.clientWidth, H = el.stage.clientHeight, u = W / 100; // u = 1 % of the stage width
  const q = <E2 extends HTMLElement = HTMLElement>(s: string) => $<E2>(s, r);
  const storm = q('.in-storm'), sky = q('.in-sky'), front = q('.in-front'), lay = q('.in-lay'), ring = q('.in-ring');
  const scenes = $$('.in-scene', r), clouds = $$('.in-cl', r), flash = q('.in-flash');
  const badgeBad = q('.in-badge.bad'), badgeGood = q('.in-badge.good');
  const num = q('.in-num b'), numWrap = q('.in-num'), weeks = $$('.in-wk', r);
  const items = $$('.in-list li', r), stickers = $$('.in-st', r);
  /** Where each sticker lies (its centre and width in px of the stage), for the sparks of its impact. */
  let stick: { x: number; y: number; w: number }[] = [];
  const pairs = $$<HTMLElement>('.in-count span.bad, .in-count span.good', r);
  const sun = q('.in-sun'), halo = q('.in-halo'), rays = q('.in-rays'), refl = q('.in-refl'), isle = q('.in-isle');
  const birds = $$<SVGElement>('.in-bird', r);
  const say = q('.in-say'), sayLetters = $$('.in-say i', r);
  // "mit uns!" runs from yellow to coral, one colour per letter (a clipped gradient over moving letters is unreliable).
  const second = $$('.in-say .b i', r);
  second.forEach((l, i) => { l.style.color = mix(i / Math.max(1, second.length - 1)); });
  const canvas = q<HTMLCanvasElement>('.in-fx'), ctx = canvas.getContext('2d') as CanvasRenderingContext2D;
  const dpr = Math.min(2, devicePixelRatio || 1);
  canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
  // The price slide's own parts, for its entrance.
  const card = $('.ps-card', b), left = $('.ps-left', b), big = $('.ps-big', b), foot = $('.ps-foot', b);
  const rows = $$('.pw-row', b).filter(x => !x.hidden);

  document.body.classList.add('intro');
  r.classList.add('on');
  // measured now that the animation is laid out
  stick = stickers.map(e => {
    const box = e.parentElement as HTMLElement;
    return { x: box.offsetLeft + e.offsetLeft + e.offsetWidth / 2, y: box.offsetTop + e.offsetTop + e.offsetHeight / 2, w: e.offsetWidth };
  });
  const cx = SUN.x * u, cy = SUN.y / 100 * H;
  /** Distance of a point (% of the width, % of the height) from the sun, in % of the width. */
  const dist = (x: number, y: number) => Math.hypot(x - SUN.x, (y - SUN.y) / 100 * H / u);

  const draw = (t: number, R: number, stormA: number) => {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.lineCap = 'round';
    // rain, slanted; and the money that falls off the counter with every week
    if (stormA > 0) {
      ctx.globalCompositeOperation = 'source-over';
      ctx.strokeStyle = '#cfd6e6';
      for (const p of FX.rain) {
        const y = ((p.y + t * p.v) % 1.15 - .08) * H, x = (p.x * 1.25 - .05) * W - y * .2, len = p.l * H;
        ctx.globalAlpha = p.a * stormA; ctx.lineWidth = Math.max(1, .09 * u);
        ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x - len * .2, y + len); ctx.stroke();
      }
      for (const p of FX.embers) {
        const s = t - (weekIn(p.k) + .02);
        if (s <= 0 || s >= p.life) continue;
        const x = (p.x + p.vx * s) * u, y = p.y / 100 * H + (p.vy * s + 26 * s * s) * u;
        ctx.globalAlpha = (1 - s / p.life) ** 1.3 * stormA; ctx.fillStyle = p.c;
        ctx.beginPath(); ctx.arc(x, y, p.r * u, 0, 6.2832); ctx.fill();
      }
      // the wave of light wipes the storm's particles away
      if (R > 0) { ctx.globalCompositeOperation = 'destination-out'; ctx.globalAlpha = 1; ctx.beginPath(); ctx.arc(cx, cy, R * u, 0, 6.2832); ctx.fill(); }
    }
    ctx.globalCompositeOperation = 'lighter';
    // sparks riding the front of the wave
    const wave = Math.sin(seg(t, WAVE0, WAVE1) * Math.PI) ** .5;
    if (wave > 0) for (const p of FX.front) {
      const rr = (R + p.o) * u, tw = .45 + .55 * Math.sin(t * 22 + p.ph);
      const c = Math.cos(p.a), s = Math.sin(p.a);
      ctx.globalAlpha = wave * tw; ctx.strokeStyle = p.c; ctx.lineWidth = Math.max(1, .1 * u);
      ctx.beginPath(); ctx.moveTo(cx + c * rr, cy + s * rr); ctx.lineTo(cx + c * (rr + p.l * u), cy + s * (rr + p.l * u)); ctx.stroke();
    }
    // golden motes rising in the evening air, where the light already is
    const air = seg(t, WAVE0 + .6, WAVE0 + 1.8) * (1 - seg(t, OPEN, OPEN + .45));
    if (air > 0) for (const p of FX.motes) {
      const y = ((p.y - t * p.v * 2.2) % 66 + 66) % 66, x = p.x + Math.sin(t * .9 + p.ph) * 1.2;
      if (dist(x, y) > R) continue;
      ctx.globalAlpha = p.a * air * (.6 + .4 * Math.sin(t * 3 + p.ph)); ctx.fillStyle = '#ffe9a8';
      ctx.beginPath(); ctx.arc(x * u, y / 100 * H, p.r * u, 0, 6.2832); ctx.fill();
    }
    // a sticker lands: sparks fly out from under it
    for (const p of FX.slaps) {
      const s = t - (S0 + p.i * SD + .2);
      if (s <= 0 || s >= .4) continue;
      const c0 = stick[p.i];
      if (!c0) continue;
      const e = 1 - Math.exp(-6 * s);
      const ox = c0.x + Math.cos(p.a) * c0.w / 2, d = p.v * e / 6 * u;
      const x1 = ox + Math.cos(p.a) * d, y1 = c0.y + Math.sin(p.a) * d * .5;
      ctx.globalAlpha = (1 - s / .4) ** 1.2; ctx.strokeStyle = p.c; ctx.lineWidth = Math.max(1, .13 * u);
      ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x1 + Math.cos(p.a) * p.l * u, y1 + Math.sin(p.a) * p.l * u * .5); ctx.stroke();
    }
    // the burst out of the sun when the lines and the counter have left
    const tb = t - BURST;
    if (tb > 0) for (const p of FX.burst) {
      const s = tb - p.d;
      if (s <= 0 || s >= p.life) continue;
      const pos = (v: number): [number, number] => { const e = (1 - Math.exp(-p.k * v)) / p.k; return [cx + p.vx * e * u, cy + (p.vy * e + 5 * v * v) * u]; };
      const [x1, y1] = pos(Math.max(0, s - .04)), [x2, y2] = pos(s);
      ctx.globalAlpha = (1 - s / p.life) ** 1.5 * (1 - seg(t, OPEN, OPEN + .35)); ctx.strokeStyle = p.c; ctx.lineWidth = Math.max(1, p.w * u);
      ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
    }
    ctx.globalAlpha = 1;
  };

  const render = (t: number) => {
    // 0 · the storm comes over the slide; the price slide waits underneath once it has closed
    const stormIn = E.outC(seg(t, 0, .7));
    storm.style.opacity = op(stormIn);
    b.classList.toggle('anim', t >= .85);
    const R = RMAX * sine(seg(t, WAVE0, WAVE1));
    // the camera pushes in during the storm and breathes out with the sunrise
    const zoom = lerp(1, 1.06, seg(t, 0, WAVE0)) - .06 * E.outC(seg(t, WAVE0, WAVE0 + 2.2));
    scenes.forEach(s => { s.style.transform = `scale(${zoom.toFixed(4)})`; });
    clouds.forEach((c, i) => { c.style.transform = `translate(${px((i % 2 ? -1 : 1) * (.8 + i * .35) * t * u)},${px(Math.sin(t * .6 + i * 2) * .5 * u)})`; });
    // one sheet of lightning when the count has hit the bottom
    flash.style.opacity = op(t >= FLASH ? .55 * Math.exp(-(t - FLASH) * 11) : t >= FLASH - .12 ? .22 * Math.exp(-(t - FLASH + .12) * 30) : 0);
    sky.style.clipPath = `circle(${px(R * u)} at ${px(cx)} ${px(cy)})`;
    sky.style.visibility = R > 0 ? 'visible' : 'hidden';
    front.style.width = front.style.height = px(2 * R * u);
    front.style.transform = `translate(${px(cx - R * u)},${px(cy - R * u)})`;
    front.style.opacity = op(Math.sin(seg(t, WAVE0, WAVE1) * Math.PI) ** .5);
    draw(t, R, stormIn * (1 - seg(R, RMAX * .9, RMAX)));

    // the sunset itself
    {
      const rise = E.outC(seg(t, WAVE0, WAVE0 + 1.9)), pop = Math.sin(seg(t, BURST - .1, BURST + .5) * Math.PI);
      sun.style.transform = `translate(-50%,${px((1 - rise) * 7.4 * u)}) scale(${(1 + .14 * pop).toFixed(4)})`;
      halo.style.transform = `translate(-50%,-50%) scale(${(lerp(.35, 1, E.outC(seg(t, WAVE0, WAVE0 + 2.6))) * (1 + .25 * pop)).toFixed(4)})`;
      halo.style.opacity = op(.85 * seg(t, WAVE0, WAVE0 + .8) + .15 * pop);
      rays.style.transform = `translate(-50%,-50%) rotate(${(t * 7).toFixed(2)}deg) scale(${lerp(.6, 1.08, E.outC(seg(t, WAVE0 + .3, OPEN))).toFixed(4)})`;
      rays.style.opacity = op(.32 * seg(t, WAVE0 + .5, WAVE0 + 2) + .3 * seg(t, BURST - .2, BURST + .4));
      refl.style.opacity = op(seg(t, WAVE0 + 1.2, WAVE0 + 2.4) * .9);
      refl.style.transform = `translateX(-50%) scaleX(${lerp(.4, 1, E.outC(seg(t, WAVE0 + 1.2, WAVE0 + 3))).toFixed(4)})`;
      // the island comes when the lines on that side have gone
      isle.style.transform = `translateX(${px((1 - E.outC(seg(t, LEAVE + .6, LEAVE + 1.9))) * 6 * u)})`;
      isle.style.opacity = op(seg(t, LEAVE + .6, LEAVE + 1.2));
      birds.forEach((bd, i) => {
        // low over the sea on the left, below the headline
        const s = t - (LEAVE + .5 + i * .45), x = -6 + s * (7.4 - i * 1.1), y = 28.5 + i * 2.1 + Math.sin(s * 1.1 + i) * .6;
        bd.style.transform = `translate(${px(x * u)},${px(y * u)}) scaleY(${(1 - .5 * Math.abs(Math.sin(s * 4.4 + i))).toFixed(3)})`;
        bd.style.opacity = op(s * 3);
      });
    }

    // 3 · the lines and the counter leave (each fades and lifts a little; nothing moves across anything else)
    const leave = (delay: number) => {
      const g = E.ioC(seg(t, LEAVE + delay, LEAVE + .38 + delay));
      return { g, tr: `translateY(${px(-1.4 * u * g)}) scale(${lerp(1, .97, g).toFixed(4)})` };
    };

    // 1 · the title in the middle at the top: "Ohne Guide", then, when the light is there, "Mit Work & Travel Guide"
    {
      const inB = E.outBack(seg(t, .8, 1.3), 1.4), passed = clamp((R - dist(50, 12.6)) / 9 + .5);
      const g = leave(0), turned = seg(passed, .55, 1);
      badgeBad.style.opacity = op(seg(t, .8, 1.1) * (1 - seg(passed, 0, .45)));
      badgeBad.style.transform = `translate(-50%,${px((1 - inB) * -2 * u)}) scale(${lerp(1, .92, seg(passed, 0, .45)).toFixed(4)})`;
      badgeGood.style.opacity = op(turned * 1.5 * (1 - g.g));
      badgeGood.style.transform = `translateX(-50%) ${g.tr} scale(${lerp(.75, 1, E.outBack(turned, 1.8)).toFixed(4)})`;
    }

    // Left and right belong together. 1 · with every line its two weeks of −500 € land and the counter falls;
    // 2 · the wave takes the counter back to 0 and empties the weeks; then with every line that flips its
    // two weeks of slide 13 come back (−500 and +700, then +700 and +700 …) and the counter adds them up.
    const roll = E.ioC(clamp((R - dist(41, 37.3)) / (dist(8, 37.3) - dist(41, 37.3))));
    // The counter in the sunset rises line by line and never goes below 0 (owner: a dip to −500 for the
    // first week confuses): it takes a line's weeks together, 0, +200, +1.600, +3.000 €.
    let landed = 0, gained = 0, counting = false;
    LINE_GAIN.forEach((v, i) => { const t0 = F0 + i * FD + .25; if (t >= t0) counting = true; gained += v * E.outC(seg(t, t0, t0 + .5)); });
    weeks.forEach((w, k) => {
      const tIn = weekIn(k), pIn = seg(t, tIn, tIn + .32);
      landed += E.outC(seg(t, tIn + .05, tIn + .3));
      const x = 8.6 + k * 5.9, cleared = clamp((R - dist(x, 59)) / 4 + .5);
      const tF = weekBack(k), pF = seg(t, tF, tF + .3);
      const g = leave(.02 * k);
      const txt = pF > 0 ? money(GAIN[k] as number) : cleared > .5 ? '' : money(-STEP);
      const bEl = w.lastElementChild as HTMLElement;
      if (bEl.textContent !== txt) bEl.textContent = txt;
      w.classList.toggle('up', pF > 0 && (GAIN[k] as number) > 0);
      w.classList.toggle('off', cleared > .5 && pF <= 0);
      const drop = E.outBack(pIn, 2.2), turn = Math.abs(Math.cos(cleared * Math.PI));
      w.style.opacity = op(pIn * 3 * (1 - g.g));
      w.style.transform = `${g.tr} translateY(${px((1 - drop) * -2.2 * u)}) scaleY(${turn.toFixed(4)}) scale(${(pF > 0 ? lerp(.8, 1, E.outBack(pF, 2)) : 1).toFixed(4)})`;
    });
    {
      const value = counting ? gained : lerp(-STEP * landed, 0, roll);
      const txt = money(value), shownV = Math.round(value / 50) * 50;
      if (num.textContent !== txt) num.textContent = txt;
      numWrap.classList.toggle('up', shownV > 0);
      numWrap.classList.toggle('nil', shownV === 0);
      // a jolt each time a week lands
      let last = -1;
      for (let k = 0; k < WEEKS; k++) if (t >= weekIn(k)) last = k;
      const since = last < 0 ? 0 : t - weekIn(last), jolt = last >= 0 && t < WAVE0 ? Math.exp(-since * 12) * Math.sin(since * 50) : 0;
      const g = leave(.06);
      numWrap.style.transform = `${g.tr} translate(${px(jolt * .4 * u)},${px(Math.abs(jolt) * .3 * u)})`;
      numWrap.style.opacity = op(seg(t, .8, 1.2) * (1 - g.g));
      const g2 = leave(.1);
      for (const e2 of pairs) {
        const isGood = e2.classList.contains('good');
        const d = e2.closest('.in-cap') ? dist(22, 49.4) : dist(20, 25.6);
        const passed = clamp((R - d) / 8 + .5);
        // one after the other: the old text is gone before the new one comes
        e2.style.opacity = op(seg(t, .8, 1.2) * (isGood ? seg(passed, .55, 1) : 1 - seg(passed, 0, .45)) * (1 - g2.g));
        e2.style.transform = g2.tr;
      }
    }

    // 1 · what goes wrong comes in, a line at a time; 2 · once the light is there the lines flip one by one, top to bottom
    items.forEach((li, i) => {
      const t0 = I0 + i * ID, p = seg(t, t0, t0 + .5);
      // each line comes in from the right, in its own row (never across the line above)
      const drop = E.outBack(p, 1.6);
      const flip = E.ioC(seg(t, F0 + i * FD, F0 + i * FD + .6));
      const g = leave(.03 * i);
      li.style.opacity = op(p * 2.5 * (1 - g.g));
      // in the end the last card shakes its stickers off
      const sk = i === items.length - 1 && t > SHAKE && t < SHAKE + .8 ? Math.exp(-(t - SHAKE) * 5) * Math.sin((t - SHAKE) * 42) : 0;
      li.style.transform = `${g.tr} translateX(${px((1 - drop) * 7 * u + sk * .5 * u)}) rotate(${(sk * 2.4).toFixed(2)}deg)`;
      const [bad, good] = [li.firstElementChild as HTMLElement, li.lastElementChild as HTMLElement];
      bad.style.transform = `perspective(${px(60 * u)}) rotateX(${(-Math.min(flip, .5) * 180).toFixed(2)}deg)`;
      bad.style.visibility = flip < .5 ? 'visible' : 'hidden';
      good.style.transform = `perspective(${px(60 * u)}) rotateX(${((1 - Math.max(flip, .5)) * 180).toFixed(2)}deg) scale(${(1 + .07 * Math.sin(seg(flip, .5, 1) * Math.PI)).toFixed(4)})`;
      good.style.visibility = flip >= .5 ? 'visible' : 'hidden';
    });
    // 2b · the stickers on the third line's card: each is slapped on (comes down from close to the viewer,
    // lands with a little squash), turned a few degrees like a sticker, and covers the card; when the card
    // shakes they come off and fall.
    stickers.forEach((e, i) => {
      const t0 = S0 + i * SD, p = seg(t, t0, t0 + .22), s2 = t - (t0 + .22);
      const squash = s2 > 0 ? Math.exp(-s2 * 16) * Math.sin(s2 * 38) * .07 : 0;
      const tf = SHAKE + .14 + i * .11, f = seg(t, tf, tf + .65);
      // riding the card's shake, then falling: down with gravity, a little sideways, tumbling
      const ride = t > SHAKE && t <= tf ? Math.exp(-(t - SHAKE) * 5) * Math.sin((t - SHAKE) * 42) : 0;
      // on the card they sway a little and blink twice, like something alive
      const sway = s2 > 0 && t < tf ? Math.sin(s2 * 3.1 + i * 1.7) * .6 * Math.min(1, s2 * 2) : 0;
      const rot = ([-3, 1.6, -1.2][i] as number) + (1 - E.outC(p)) * (i % 2 ? -9 : 9) + sway + ride * 2.4 + (i % 2 ? -1 : 1) * 38 * f;
      e.classList.toggle('blink', (s2 > .55 && s2 < .68) || (s2 > 1.55 && s2 < 1.67));
      e.dataset.on = p >= 1 && t < tf ? '1' : '';
      e.style.opacity = op(seg(p, 0, .3) * (1 - seg(f, .55, 1)));
      e.style.transform = `translate(${px(((i - 1) * 3.4 * f + ride * .5) * u)},${px(27 * f * f * u)}) rotate(${rot.toFixed(2)}deg) ` +
        `scale(${(lerp(1.9, 1, E.inQd(p)) * (1 + squash)).toFixed(4)},${(lerp(1.9, 1, E.inQd(p)) * (1 - squash)).toFixed(4)})`;
    });
    // the picture shudders a little as each line lands in the storm (and a touch as each sticker lands)
    {
      const k = Math.min(T.pairs.length - 1, Math.floor((t - I0) / ID)), since = t - (I0 + k * ID + .36);
      const sh = t > I0 && t < WAVE0 && since > 0 ? Math.exp(-since * 14) * Math.sin(since * 60) * .22 * u : 0;
      let sl = 0;
      for (let i = 0; i < stickers.length; i++) { const s = t - (S0 + i * SD + .22); if (s > 0 && s < .5) sl = Math.exp(-s * 18) * Math.sin(s * 80) * .16 * u; }
      lay.style.transform = `translate(${px(sh)},${px(-sh * .6 + sl)})`;
    }

    // 3 · "Spar mit uns!"
    {
      const out = E.inQd(seg(t, OPEN, OPEN + .6));
      say.style.transform = `translate(-50%,-50%) scale(${(lerp(1, 1.05, seg(t, BURST + .1, OPEN)) * lerp(1, 1.12, out)).toFixed(4)})`;
      say.style.opacity = op(1 - seg(t, OPEN, OPEN + .45));
      say.style.visibility = t >= BURST - .1 ? 'visible' : 'hidden';
      sayLetters.forEach((l, i) => {
        const sec = l.parentElement?.classList.contains('b');
        const t0 = (sec ? BURST + .28 : BURST) + (i % 9) * .04, p = seg(t, t0, t0 + .6), e = E.outBack(p, 1.6);
        l.style.transform = `translateY(${px((1 - E.outX(p)) * 5 * u)}) scale(${lerp(.6, 1, e).toFixed(4)})`;
        l.style.opacity = op(p * 3);
      });
    }

    // 4 · the sun opens onto the price slide
    {
      const o = E.ioC(seg(t, OPEN, OPEN + .9));
      const RR = o * Math.hypot(W, H) * .78;
      const st = r.style as MaskStyle;
      const mask = o > 0 ? `radial-gradient(circle at ${px(cx)} ${px(cy)},transparent ${px(Math.max(0, RR - 1))},#000 ${px(RR + 1)})` : '';
      st.webkitMaskImage = mask; st.maskImage = mask;
      ring.style.opacity = op(Math.sin(seg(t, OPEN, OPEN + .9) * Math.PI) ** .7);
      ring.style.width = ring.style.height = px(2 * RR);
      ring.style.transform = `translate(${px(cx - RR)},${px(cy - RR)})`;
      const part = (e2: HTMLElement | null, t0: number, d: number, dy: number) => {
        if (!e2) return;
        const p = E.outC(seg(t, t0, t0 + d));
        e2.style.opacity = op(seg(t, t0, t0 + d * .6));
        e2.style.transform = `translateY(${px((1 - p) * dy * u)})`;
      };
      part(left, OPEN + .2, .5, 1.6);
      part(card, OPEN + .3, .55, 2.4);
      part(foot, OPEN + .7, .45, 1);
      rows.forEach((row, k) => {
        const t0 = OPEN + .5 + k * .1, p = E.outBack(seg(t, t0, t0 + .38), 1.5);
        row.style.opacity = op(seg(t, t0, t0 + .18));
        row.style.transform = `translateX(${px((1 - p) * -2.2 * u)})`;
      });
      if (big) {
        const p = seg(t, OPEN + 1, INTRO_SECONDS);
        big.style.transformOrigin = '0 80%';
        big.style.transform = `scale(${lerp(.82, 1, E.outBack(p, 2.4)).toFixed(4)})`;
        big.style.opacity = op(p * 2.5);
      }
    }
  };

  const end = () => {
    r.classList.remove('on');
    const st = r.style as MaskStyle; st.webkitMaskImage = ''; st.maskImage = '';
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (const e2 of [card, left, big, foot, ...rows]) if (e2) { e2.style.opacity = ''; e2.style.transform = ''; e2.style.transformOrigin = ''; }
    document.body.classList.remove('intro');
    done();
  };
  run(INTRO_SECONDS, render, end);
}
