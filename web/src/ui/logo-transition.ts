// The big logo transition: the pin drops, lands, the sun rises inside it and the camera flies
// through the sun into the next view (ported from legacy/app.js, same timing and maths).
import { makePin, maskURL, wordSVG } from './logo';
import { el } from './state';
import { run } from './timeline';
import { $, $$, clamp, E, lerp, RM, seg } from './util';

document.documentElement.style.setProperty('--pinmask', `url("${maskURL}")`);

const { deck: deckEl, stage, f2f, world, veil, rim, fx, lockup, pin: pinEl, word: wordEl, glow, rays, shadow, rings, canvas } = el;
const ctx = canvas.getContext('2d') as CanvasRenderingContext2D;

pinEl.innerHTML = makePin('fx');
wordEl.innerHTML = wordSVG;
export const P = {
  sun: $<SVGElement>('.sun', pinEl), glow: $<SVGElement>('.sunglow', pinEl), bars: $$<SVGElement>('.bar', pinEl),
  birds: $$<SVGElement>('.bird', pinEl), palms: $<SVGElement>('.palms', pinEl), shine: $<SVGElement>('.shine', pinEl),
};
const letters = $$<SVGElement>('.ltr', wordEl);

/* ---------- Sparks (computed, so every point in time looks the same) ---------- */
interface Spark { x: number; y: number; vx: number; vy: number; k: number; g: number; life: number; d: number; w: number; c: string }
let sparks: Spark[] = [];
function seedSparks(x: number, y: number, unit: number, vh: number): void {
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const cols = ['#fff6c8', '#ffe08a', '#ffc46b', '#ff9a3c', '#fc7465'];
  sparks = Array.from({ length: 120 }, (_, n) => {
    const side = n % 2 ? 1 : -1, up = rnd() < .3;
    const a = up ? -Math.PI / 2 + (rnd() - .5) * 1.2 : (side > 0 ? 0 : Math.PI) - side * (.12 + rnd() * .75);
    const sp = (up ? .45 + rnd() * .6 : .5 + rnd() * 1.1) * vh;
    return {
      x: x + (rnd() - .5) * unit * 120, y: y - rnd() * unit * 20,
      vx: Math.cos(a) * sp, vy: Math.sin(a) * sp * (up ? 1 : .55),
      k: 2.4 + rnd() * 1.8, g: vh * .9, life: .5 + rnd() * .9, d: rnd() * .08,
      w: (1.1 + rnd() * 2) * Math.max(1, vh / 900), c: cols[(rnd() * cols.length) | 0] as string,
    };
  });
}
function drawSparks(tau: number): void {
  const dpr = canvas.width / areaW;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (tau <= 0) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.globalCompositeOperation = 'lighter';
  ctx.lineCap = 'round';
  const pos = (p: Spark, s: number): [number, number] => {
    const e = (1 - Math.exp(-p.k * s)) / p.k;
    return [p.x + p.vx * e, p.y + p.vy * e + (p.g / p.k) * (s - e)];
  };
  for (const p of sparks) {
    const s = tau - p.d;
    if (s <= 0 || s >= p.life) continue;
    const a = (1 - s / p.life) ** 1.6;
    const [x1, y1] = pos(p, Math.max(0, s - .018)), [x2, y2] = pos(p, s);
    ctx.strokeStyle = p.c; ctx.globalAlpha = a; ctx.lineWidth = p.w;
    ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

const PX = (v: number) => v.toFixed(2) + 'px';
type MaskStyle = CSSStyleDeclaration & { webkitMaskSize: string; webkitMaskPosition: string };
function setMask(e: HTMLElement, x: number, y: number, w: number, h: number): void {
  const st = e.style as MaskStyle;
  const sz = `${PX(w)} ${PX(h)}`, ps = `${PX(x)} ${PX(y)}`;
  st.webkitMaskSize = sz; st.maskSize = sz;
  st.webkitMaskPosition = ps; st.maskPosition = ps;
}
const op = (v: number | string) => String(v);

/**
 * The area the transition plays in: the window right of the seller's offer panel (deviation 26), so the
 * pin lands in the middle of the stage and its hole lines up with it. Without the panel (guests, panel
 * minimised) this is the whole window, as in the prototype.
 */
let areaW = innerWidth;
function area(): { x: number; w: number } {
  const panel = document.body.classList.contains('offer') ? document.getElementById('offer') : null;
  const x = panel ? Math.max(0, Math.round(panel.getBoundingClientRect().right)) : 0;
  return { x, w: Math.max(1, innerWidth - x) };
}
/** Where an element's own box starts relative to the transition area (masks are positioned in that box). */
function boxOffset(e: HTMLElement, ax: number): { x: number; y: number } {
  const r = e.getBoundingClientRect();
  return { x: ax - r.left, y: -r.top };
}

export function logoTransition(origin: HTMLElement | null, dest: HTMLElement, withWord: boolean, onDone?: () => void): void {
  document.body.classList.add('morph');
  const A = area();
  const vw = A.w, vh = innerHeight;
  areaW = vw;
  // The effects and the rim live in the area; the destination's mask is shifted into its own box.
  fx.style.left = PX(A.x); rim.style.left = PX(A.x); veil.style.left = PX(A.x);
  const u = Math.min(vh * .42 / 842, vw * (withWord ? .84 : .5) / (withWord ? 1503 : 612));
  const lw = 1503 * u, lh = 842 * u;
  const lx = (vw - lw) / 2, ly = (vh - lh) / 2 - vh * .015;
  const dx0 = lw / 2 - 306 * u, dxEnd = withWord ? 0 : dx0;
  const TM = withWord
    ? { drop: .08, land: .52, inner: .32, wA: 1.0, wB: 1.52, shine: 1.7, zoom: 2.15 }
    : { drop: .06, land: .48, inner: .26, wA: 0, wB: 0, shine: 1.05, zoom: 1.45 };
  const ZD = 1.0, END = TM.zoom + ZD;
  const O = { x: lx + dxEnd + 306 * u, y: ly + 306.5 * u };
  const dmax = Math.max(...[[0, 0], [vw, 0], [0, vh], [vw, vh]].map(([x, y]) => Math.hypot((x as number) - O.x, (y as number) - O.y)));
  const smax = 1.1 * dmax / (295.5 * u);
  const originInner = origin === deckEl ? stage : origin === f2f ? world : null;
  const destInner = dest === deckEl ? stage : world;
  const dpr = Math.min(2, devicePixelRatio || 1);

  // Initial set-up
  canvas.width = Math.round(vw * dpr); canvas.height = Math.round(vh * dpr);
  Object.assign(lockup.style, { left: PX(lx), top: PX(ly), width: PX(lw), height: PX(lh), transform: '', transformOrigin: `${PX(dxEnd + 306 * u)} ${PX(306.5 * u)}` });
  Object.assign(pinEl.style, { width: PX(612 * u), height: PX(842 * u) });
  Object.assign(wordEl.style, { left: PX(696 * u), top: PX(99 * u), width: PX(807 * u), height: PX(598 * u), opacity: withWord ? '1' : '0' });
  const gS = 612 * u * 3.4, rS = 612 * u * 4.4, shW = 612 * u * 1.05, rgW = 612 * u * 2.7;
  Object.assign(glow.style, { width: PX(gS), height: PX(gS), left: '0', top: '0' });
  Object.assign(rays.style, { width: PX(rS), height: PX(rS), left: '0', top: '0' });
  Object.assign(shadow.style, { width: PX(shW), height: PX(shW * .2), left: '0', top: '0' });
  const tip = { x: lx + dx0 + 306 * u, y: ly + 832 * u };
  rings.forEach(r => Object.assign(r.style, { width: PX(rgW), height: PX(rgW * .24), left: PX(tip.x - rgW / 2), top: PX(tip.y - rgW * .12) }));
  seedSparks(tip.x, tip.y, u, vh);
  rim.style.setProperty('--ox', PX(O.x)); rim.style.setProperty('--oy', PX(O.y));
  veil.style.visibility = 'visible'; fx.style.visibility = 'visible';
  dest.classList.add('masked');
  const off = boxOffset(dest, A.x);
  setMask(dest, O.x + off.x, O.y + off.y, 0, 0);
  setMask(rim, O.x, O.y, 0, 0);
  let liveSet = false;
  // Leaving Face to Face: its small corner logo goes before the big pin comes, so there is one logo at a time.
  const mini = origin === f2f ? $<HTMLElement>('.mini', f2f) : null;
  if (mini) mini.style.transition = 'none';

  const render = (t: number) => {
    // 1 · old content steps back, the veil comes
    if (originInner) originInner.style.transform = `scale(${1 - .05 * E.outC(seg(t, 0, .9))})`;
    veil.style.opacity = E.outC(seg(t, 0, .55)).toFixed(3);
    if (mini) mini.style.opacity = (1 - seg(t, 0, TM.drop)).toFixed(3);

    // 2 · pin drops, lands, bounces
    const dx = withWord ? lerp(dx0, 0, E.ioC(seg(t, TM.wA, TM.wB))) : dx0;
    const fall = seg(t, TM.drop, TM.land), aft = t - TM.land;
    let y = 0, sx = 1, sy = 1, rot = 0, opa = 1;
    if (t < TM.land) {
      y = -(ly + lh + 60) * (1 - E.inQd(fall));
      sx = sy = lerp(.7, 1, E.outC(fall));
      rot = lerp(-10, 0, E.outC(fall));
      opa = clamp(fall * 6);
    } else if (aft < .11) {
      const p = E.outC(aft / .11); sy = lerp(1, .87, p); sx = lerp(1, 1.1, p);
    } else if (aft < .32) {
      const p = E.outC((aft - .11) / .21); sy = lerp(.87, 1.04, p); sx = lerp(1.1, .97, p); y = -lh * .035 * Math.sin(p * Math.PI / 2);
    } else {
      const p = E.ioC(seg(aft, .32, .6)); sy = lerp(1.04, 1, p); sx = lerp(.97, 1, p); y = -lh * .035 * (1 - p);
    }
    const zp = seg(t, TM.zoom, END);
    const s = Math.exp(Math.log(smax) * zp ** 2.35);
    pinEl.style.transform = `translate(${PX(dx)},${PX(y)}) rotate(${rot.toFixed(2)}deg) scale(${sx.toFixed(4)},${sy.toFixed(4)})`;
    pinEl.style.opacity = (opa * (1 - E.ioC(seg(zp, .16, .5)))).toFixed(3);
    lockup.style.transform = zp > 0 ? `scale(${s.toFixed(4)})` : '';

    // 3 · picture inside the pin: sun rises, reflection, birds, palms, shine
    const ti = t - TM.inner;
    P.sun.style.transform = `translateY(${((1 - E.outC(seg(ti, 0, 1.05))) * 118).toFixed(2)}px)`;
    P.glow.style.opacity = (E.outC(seg(ti, .15, .6)) * (1 - E.ioC(seg(ti, .6, 1.5))) * .85).toFixed(3);
    P.glow.style.transform = `scale(${lerp(.5, 1.1, E.outC(seg(ti, .1, 1.2))).toFixed(3)})`;
    P.bars.forEach((b, i) => {
      const p = seg(ti, .34 + i * .045, .89 + i * .045);
      b.style.transform = `scaleX(${E.outX(p).toFixed(4)})`; b.style.opacity = clamp(p * 3).toFixed(3);
    });
    P.birds.forEach((b, i) => {
      const p = seg(ti, .45 + i * .14, 1.45 + i * .14), e = E.outC(p);
      const flap = 1 - .5 * Math.abs(Math.sin(p * Math.PI * 4)) * (1 - p);
      b.style.transform = `translate(${((1 - e) * -110).toFixed(2)}px,${((1 - e) * 45).toFixed(2)}px) scaleY(${flap.toFixed(3)})`;
      b.style.opacity = clamp(p * 4).toFixed(3);
    });
    {
      const p = seg(ti, .42, 1.42);
      const sc = Math.max(0, lerp(.15, 1, E.outBack(p, 1.9)));
      const r = -16 * (1 - E.outC(p)) + 7 * Math.sin(p * Math.PI * 2.2) * (1 - p);
      P.palms.style.transform = `rotate(${r.toFixed(2)}deg) scale(${sc.toFixed(4)})`;
      P.palms.style.opacity = clamp(p * 5).toFixed(3);
    }
    {
      const p = seg(t, TM.shine, TM.shine + .62);
      P.shine.style.transform = `translateX(${lerp(0, 1150, E.ioC(p)).toFixed(1)}px)`;
      P.shine.style.opacity = op(p > 0 && p < 1 ? 1 : 0);
    }
    // Lettering: line by line, every line readable at once
    if (withWord) letters.forEach(l => {
      const line = +(l.dataset.line as string), i = +(l.dataset.i as string);
      const st = TM.wA + .3 + line * .09 + (i % 6) * .016;
      const p = seg(t, st, st + .62), e = E.outX(p);
      l.style.transform = `translate(${((1 - e) * -60).toFixed(2)}px,${((1 - e) * 70).toFixed(2)}px) scale(${lerp(.86, 1, e).toFixed(4)})`;
      l.style.opacity = clamp(p * 3).toFixed(3);
    });
    wordEl.style.opacity = withWord ? (1 - seg(zp, 0, .28)).toFixed(3) : '0';

    // 4 · landing: shadow, rings, glow, rays, sparks
    const cx = lx + dx + 306 * u, cy = ly + 306.5 * u + y;
    const zoomFade = 1 - seg(zp, 0, .35);
    {
      const sc = t < TM.land ? lerp(.25, 1, E.inQd(fall)) : (aft < .11 ? lerp(1, 1.08, aft / .11) : lerp(1.08, 1, seg(aft, .11, .5)));
      shadow.style.transform = `translate(${PX(lx + dx + 306 * u - shW / 2)},${PX(ly + 838 * u - shW * .1)}) scale(${sc.toFixed(3)})`;
      shadow.style.opacity = ((t < TM.land ? lerp(0, .6, fall) : .55) * (1 - seg(zp, 0, .2))).toFixed(3);
    }
    rings.forEach((r, k) => {
      const rt = aft - k * .13, p = seg(rt, 0, 1.2);
      r.style.transform = `scale(${lerp(.12, 1, E.outC(p)).toFixed(4)})`;
      r.style.opacity = rt <= 0 ? '0' : ((1 - p) ** 1.4 * .95 * zoomFade).toFixed(3);
    });
    {
      const a = aft <= 0 ? 0 : (aft < .25 ? E.outC(aft / .25) * .95 : lerp(.95, .5, E.ioC(seg(aft, .25, 1.1))));
      const sc = lerp(.5, 1, E.outC(seg(aft, 0, .7)));
      glow.style.transform = `translate(${PX(cx - gS / 2)},${PX(cy - gS / 2)}) scale(${(sc * (zp > 0 ? Math.sqrt(s) : 1)).toFixed(4)})`;
      glow.style.opacity = (a * (1 - seg(zp, 0, .45))).toFixed(3);
      const ra = .42 * seg(aft, .05, .8) * zoomFade;
      rays.style.transform = `translate(${PX(cx - rS / 2)},${PX(cy - rS / 2)}) rotate(${(t * 9).toFixed(2)}deg) scale(${(lerp(.7, 1, E.outC(seg(aft, 0, .9))) * (zp > 0 ? s : 1)).toFixed(4)})`;
      rays.style.opacity = ra.toFixed(3);
    }
    drawSparks(aft);

    // 5 · flight through the sun: the new picture appears in the pin and fills the screen
    if (zp > 0) {
      dest.classList.add('dest');
      const w = 612 * u * s, h = 842 * u * s;
      setMask(dest, O.x + off.x - 306 * u * s, O.y + off.y - 306.5 * u * s, w, h);
      const rs = s * 1.028;
      setMask(rim, O.x - 306 * u * rs, O.y - 306.5 * u * rs, 612 * u * rs, 842 * u * rs);
      rim.style.visibility = 'visible';
      rim.style.opacity = (seg(zp, 0, .12) * (1 - seg(zp, .8, 1))).toFixed(3);
      dest.style.opacity = E.outC(seg(zp, .06, .42)).toFixed(3);
      destInner.style.transform = `scale(${lerp(1.14, 1, E.outC(zp)).toFixed(4)})`;
      if (dest === f2f && !liveSet && zp > .45) { liveSet = true; f2f.classList.add('live'); }
    } else {
      dest.classList.remove('dest');
      rim.style.visibility = 'hidden';
      dest.style.opacity = '';
    }
  };

  const done = () => {
    if (origin) { origin.classList.remove('on'); if (originInner) originInner.style.transform = ''; }
    if (mini) { f2f.classList.remove('live'); mini.style.opacity = ''; mini.style.transition = ''; }
    dest.classList.add('on');
    dest.classList.remove('dest', 'masked');
    const st = dest.style as MaskStyle;
    st.opacity = ''; st.webkitMaskSize = ''; st.maskSize = ''; st.webkitMaskPosition = ''; st.maskPosition = '';
    destInner.style.transform = '';
    veil.style.cssText = ''; rim.style.cssText = ''; fx.style.visibility = 'hidden'; fx.style.left = '';
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (dest === f2f) f2f.classList.add('live');
    document.body.classList.remove('morph');
    if (onDone) onDone();
  };

  if (RM.matches) { // calm variant
    veil.style.visibility = 'hidden'; fx.style.visibility = 'hidden'; fx.style.left = ''; rim.style.left = ''; veil.style.left = '';
    dest.classList.remove('masked');
    dest.classList.add('on', 'dest');
    run(.45, t => { dest.style.opacity = (t / .45).toFixed(3); }, done);
    return;
  }
  run(END, render, done);
}
