/* WTG Präsentation live – Folien, Face-to-Face-Modus und Logo-Übergang. */
{
'use strict';
const L = window.WTG_LOGO, DECK = window.WTG_DECK;
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const RM = matchMedia('(prefers-reduced-motion: reduce)');
const clamp = (v, a = 0, b = 1) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;
const seg = (t, a, b) => clamp((t - a) / (b - a));
const E = {
  outC: t => 1 - (1 - t) ** 3,
  ioC: t => (t < .5 ? 4 * t * t * t : 1 - ((-2 * t + 2) ** 3) / 2),
  ioQ: t => (t < .5 ? 8 * t ** 4 : 1 - ((-2 * t + 2) ** 4) / 2),
  outX: t => (t >= 1 ? 1 : 1 - 2 ** (-10 * t)),
  inQd: t => t * t,
  outBack: (t, s = 1.70158) => 1 + (s + 1) * (t - 1) ** 3 + s * (t - 1) ** 2,
};
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const store = {
  get(k, d) { try { const v = localStorage.getItem('wtg-live-' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem('wtg-live-' + k, JSON.stringify(v)); } catch (e) { /* ohne Speicher */ } },
};

document.documentElement.style.setProperty('--pinmask', `url("${L.maskURL}")`);

/* ---------- Elemente ---------- */
const deckEl = $('#deck'), stage = $('#stage'), f2f = $('#f2f'), world = $('#f2f .world');
const veil = $('#veil'), rim = $('#rim'), fx = $('#fx');
const lockup = $('#fx .lockup'), pinEl = $('#fx .pin'), wordEl = $('#fx .word');
const glow = $('#fx .glow'), rays = $('#fx .rays'), shadow = $('#fx .shadow'), rings = $$('#fx .rings i');
const canvas = $('#fx .sparks'), ctx = canvas.getContext('2d');

/* ---------- Folien bauen ---------- */
const pct = (v, of) => (v / of * 100).toFixed(4) + '%';
function layerHTML(l, title) {
  const box = `left:${pct(l.x, 1920)};top:${pct(l.y, 1080)};width:${pct(l.w, 1920)};height:${pct(l.h, 1080)}`;
  const c = l.crop;
  const inner = `left:${pct(c.x, l.w)};top:${pct(c.y, l.h)};width:${pct(c.w, l.w)};height:${pct(c.h, l.h)}`;
  if (l.type === 'img') return `<div class="layer" style="${box}"><img src="${l.src}" alt="${esc(title)}" draggable="false" decoding="async" style="${inner}"></div>`;
  const base = l.src.replace(/\.mp4$/, '');
  return `<div class="layer vid" style="${box};--r:${(l.radius / 1920 * 100).toFixed(3)}cqw;--rot:${l.rot || 0}deg">` +
    `<video muted loop playsinline preload="auto" poster="${l.poster}" style="${inner}">` +
    `<source src="${base}.mp4" type="video/mp4"><source src="${base}.webm" type="video/webm"></video></div>`;
}
stage.innerHTML = DECK.map((s, i) => `<section class="slide" data-i="${i}" aria-label="Folie ${s.n}: ${esc(s.title)}">` +
  s.layers.map(l => layerHTML(l, s.title)).join('') + '<div class="shade"></div></section>').join('') + '<div id="edge"></div>';
const slides = $$('.slide', stage), edge = $('#edge'), N = slides.length;

/* ---------- Logo einsetzen ---------- */
pinEl.innerHTML = L.makePin('fx');
wordEl.innerHTML = L.wordSVG;
const P = {
  sun: $('.sun', pinEl), glow: $('.sunglow', pinEl), bars: $$('.bar', pinEl),
  birds: $$('.bird', pinEl), palms: $('.palms', pinEl), shine: $('.shine', pinEl),
};
const letters = $$('.ltr', wordEl);
const mini = $('#f2f .mini');
mini.innerHTML = `<div class="pin">${L.makePin('mini')}</div><div class="word">${L.wordSVG}</div>`;

/* ---------- Face-to-Face-Welt: Spiegelung, Vögel, Insel ---------- */
{
  const k = 30 / 215; // Logo-Einheiten -> vmin (Sonne 215 Einheiten = 30vmin)
  const rows = [[[87, .97]], [[79, .98]], [[92, .97]], [[139, .63]], [[18, .66], [57, .66], [18, .66]], [[48, .35], [18, .35]],
    [[47, .22], [47, .29]], [[37, .17]], [[18, .15]]];
  const refl = $('#f2f .refl');
  refl.style.gap = (11.5 * k).toFixed(3) + 'vmin';
  refl.style.paddingTop = (16 * k).toFixed(3) + 'vmin';
  refl.innerHTML = rows.map(r => `<div class="row" style="gap:${(12 * k).toFixed(3)}vmin">` + r.map(([w, o]) =>
    `<b style="width:${(w * k).toFixed(3)}vmin;height:${(13 * k).toFixed(3)}vmin;--o:${o};--d:${(2.2 + Math.random() * 2.4).toFixed(2)}s;--dl:-${(Math.random() * 3).toFixed(2)}s"></b>`).join('') + '</div>').join('');
  const bird = (i, vb) => `<svg viewBox="${vb}"><g fill="#2a1240">${P.birds[i].innerHTML}</g></svg>`;
  const flock = [[0, '128 182 80 30', 14, 26, 46, 0], [1, '177 151 83 22', 22, 21, 52, 14], [0, '128 182 80 30', 30, 31, 60, 30], [1, '177 151 83 22', 9, 16, 70, 44]];
  $('#f2f .birds').innerHTML = flock.map(([i, vb, top, , dur, dl], n) => {
    const s = bird(i, vb);
    return s.replace('<svg ', `<svg style="top:${top}vh;--d:${dur}s;--dl:-${dl}s;width:${[5.2, 4, 3.4, 4.6][n]}vmin" `);
  }).join('');
  $('#f2f .isle').innerHTML = `<svg viewBox="0 0 440 300" preserveAspectRatio="xMaxYMax meet">
    <path d="M10 300 C 90 292 170 268 250 252 C 320 238 380 236 440 238 L 440 300 Z" fill="#26103d"/>
    <path d="M120 300 C 200 290 280 272 340 262 C 380 256 410 255 440 256 L 440 300 Z" fill="#1a0b2e"/>
    <svg x="250" y="62" width="150" height="190" viewBox="378 131 126 139" preserveAspectRatio="xMidYMax meet" overflow="visible">
      <g class="palm" fill="#1f0c34">${P.palms.innerHTML}</g></svg></svg>`;
}

/* ---------- Zustand ---------- */
const S = { i: 0, at: 0, mode: 'deck', busy: false, cam: store.get('cam', false), typed: '', queue: null, call: false, guest: false };
// Anschlüsse für den Videocall (call.js): Wechsel melden, Ruhe melden, Mikro/Kamera
const hooks = { change: null, idle: null, cam: null, camOn: null, mic: null, boot: null };
const emit = st => { if (hooks.change) hooks.change(st); };
const idle = () => { if (hooks.idle) setTimeout(hooks.idle, 0); };

function playVideos() {
  slides.forEach((s, k) => $$('video', s).forEach(v => {
    if (k === S.i && S.mode === 'deck') { if (v.dataset.on !== '1') { v.currentTime = 0; v.dataset.on = '1'; } v.play().catch(() => {}); }
    else { v.pause(); v.dataset.on = ''; }
  }));
}
function setSlide(i) {
  slides.forEach((s, k) => s.classList.toggle('cur', k === i));
  S.i = S.at = i;
}
function ui() {
  $('#count').textContent = `${S.i + 1} / ${N}`;
  $('#progress i').style.width = ((S.i + 1) / N * 100).toFixed(2) + '%';
  $('#progress').classList.toggle('on', S.mode === 'deck');
  $('#b-f2f b').textContent = S.mode === 'f2f' ? 'Zur Folie' : 'Face to Face';
  $('#b-cam').setAttribute('aria-pressed', String(S.call ? !!(hooks.camOn && hooks.camOn()) : !!S.cam));
  $$('.gridin button').forEach((b, k) => b.classList.toggle('cur', k === S.i));
  const h = S.mode === 'f2f' ? '#face' : '#folie-' + (S.i + 1);
  if (!S.guest) try { if (location.hash !== h) history.replaceState(null, '', h); } catch (e) { /* Rahmen ohne Verlauf */ }
}
let toastT = 0;
function toast(msg, ms = 2600) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('on');
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('on'), ms);
}

/* ---------- Zeitleiste (ein Takt pro Bild, für Tests auch von Hand steuerbar) ---------- */
let raf = 0;
const T = window.__wtg = { manual: !!window.__wtgManual, cur: null };
function run(dur, render, done) {
  cancelAnimationFrame(raf);
  T.cur = { dur, render, done };
  render(0);
  if (T.manual) return;
  const t0 = performance.now();
  const tick = now => {
    const t = Math.min((now - t0) / 1000, dur);
    render(t);
    if (t < dur) raf = requestAnimationFrame(tick); else { T.cur = null; done && done(); }
  };
  raf = requestAnimationFrame(tick);
}
T.seek = t => T.cur && T.cur.render(Math.min(t, T.cur.dur));
T.finish = () => { const c = T.cur; if (c) { c.render(c.dur); T.cur = null; c.done && c.done(); } };

/* ---------- Folienwechsel ---------- */
// S.at = Ziel, auf das gerade geblättert wird (damit schnelles Doppelklicken am Klicker zwei Folien weitergeht)
function go(n, how) {
  if (S.mode !== 'deck') return;
  n = Math.max(0, Math.min(N - 1, n | 0));
  if (S.busy) { if (!how && n !== S.at) { S.queue = n; S.at = n; } return; }
  if (n === S.i) return;
  const a = slides[S.i], b = slides[n], dir = n > S.i ? 1 : -1;
  const jump = how === 'jump' || Math.abs(n - S.i) > 1 || RM.matches;
  const shA = $('.shade', a);
  S.busy = true; S.at = n;
  emit({ i: n, mode: 'deck', how: jump ? 'jump' : '' });
  b.classList.add('anim');
  const dur = jump ? .5 : .9;
  $('#count').textContent = `${n + 1} / ${N}`;
  $('#progress i').style.width = ((n + 1) / N * 100).toFixed(2) + '%';
  run(dur, t => {
    const p = E.ioQ(t / dur);
    if (jump) {
      b.style.opacity = p;
      b.style.transform = RM.matches ? '' : `scale(${1.03 - .03 * p})`;
      shA.style.opacity = .35 * p;
      return;
    }
    const x = dir > 0 ? (1 - p) * 100 : p * 100;
    a.style.transform = `translateX(${-dir * 7 * p}%) scale(${1 - .045 * p})`;
    shA.style.opacity = .55 * p;
    b.style.clipPath = dir > 0 ? `inset(0 0 0 ${x}%)` : `inset(0 ${100 - x}% 0 0)`;
    b.style.transform = `translateX(${dir * 9 * (1 - p)}%)`;
    edge.style.left = x + '%';
    edge.style.opacity = Math.sin(p * Math.PI).toFixed(3);
  }, () => {
    for (const s of [a, b]) { s.style.cssText = ''; $('.shade', s).style.opacity = 0; }
    a.classList.remove('cur'); b.classList.remove('anim'); b.classList.add('cur');
    edge.style.opacity = 0;
    S.i = n; S.busy = false;
    playVideos(); ui();
    const q = S.queue; S.queue = null;
    if (q !== null && q !== n) go(q); else idle();
  });
}
const next = () => go(S.at + 1);
const prev = () => go(S.at - 1);

/* ---------- Funken (berechnet, damit jeder Zeitpunkt gleich aussieht) ---------- */
let sparks = [];
function seedSparks(x, y, unit, vh) {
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
      w: (1.1 + rnd() * 2) * Math.max(1, vh / 900), c: cols[(rnd() * cols.length) | 0],
    };
  });
}
function drawSparks(tau) {
  const dpr = canvas.width / innerWidth;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (tau <= 0) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.globalCompositeOperation = 'lighter';
  ctx.lineCap = 'round';
  const pos = (p, s) => {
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

/* ---------- Der große Logo-Übergang ---------- */
const PX = v => v.toFixed(2) + 'px';
function setMask(el, x, y, w, h) {
  const sz = `${PX(w)} ${PX(h)}`, ps = `${PX(x)} ${PX(y)}`;
  el.style.webkitMaskSize = sz; el.style.maskSize = sz;
  el.style.webkitMaskPosition = ps; el.style.maskPosition = ps;
}

function logoTransition(origin, dest, withWord, onDone) {
  document.body.classList.add('morph');
  const vw = innerWidth, vh = innerHeight;
  const u = Math.min(vh * .42 / 842, vw * (withWord ? .84 : .5) / (withWord ? 1503 : 612));
  const lw = 1503 * u, lh = 842 * u;
  const lx = (vw - lw) / 2, ly = (vh - lh) / 2 - vh * .015;
  const dx0 = lw / 2 - 306 * u, dxEnd = withWord ? 0 : dx0;
  const TM = withWord
    ? { drop: .08, land: .52, inner: .32, wA: 1.0, wB: 1.52, shine: 1.7, zoom: 2.15 }
    : { drop: .06, land: .48, inner: .26, shine: 1.05, zoom: 1.45 };
  const ZD = 1.0, END = TM.zoom + ZD;
  const O = { x: lx + dxEnd + 306 * u, y: ly + 306.5 * u };
  const dmax = Math.max(...[[0, 0], [vw, 0], [0, vh], [vw, vh]].map(([x, y]) => Math.hypot(x - O.x, y - O.y)));
  const smax = 1.1 * dmax / (295.5 * u);
  const originInner = origin === deckEl ? stage : origin === f2f ? world : null;
  const destInner = dest === deckEl ? stage : world;
  const dpr = Math.min(2, devicePixelRatio || 1);

  // Grundaufstellung
  canvas.width = Math.round(vw * dpr); canvas.height = Math.round(vh * dpr);
  Object.assign(lockup.style, { left: PX(lx), top: PX(ly), width: PX(lw), height: PX(lh), transform: '', transformOrigin: `${PX(dxEnd + 306 * u)} ${PX(306.5 * u)}` });
  Object.assign(pinEl.style, { width: PX(612 * u), height: PX(842 * u) });
  Object.assign(wordEl.style, { left: PX(696 * u), top: PX(99 * u), width: PX(807 * u), height: PX(598 * u), opacity: withWord ? 1 : 0 });
  const gS = 612 * u * 3.4, rS = 612 * u * 4.4, shW = 612 * u * 1.05, rgW = 612 * u * 2.7;
  Object.assign(glow.style, { width: PX(gS), height: PX(gS), left: 0, top: 0 });
  Object.assign(rays.style, { width: PX(rS), height: PX(rS), left: 0, top: 0 });
  Object.assign(shadow.style, { width: PX(shW), height: PX(shW * .2), left: 0, top: 0 });
  const tip = { x: lx + dx0 + 306 * u, y: ly + 832 * u };
  rings.forEach(r => Object.assign(r.style, { width: PX(rgW), height: PX(rgW * .24), left: PX(tip.x - rgW / 2), top: PX(tip.y - rgW * .12) }));
  seedSparks(tip.x, tip.y, u, vh);
  rim.style.setProperty('--ox', PX(O.x)); rim.style.setProperty('--oy', PX(O.y));
  veil.style.visibility = 'visible'; fx.style.visibility = 'visible';
  dest.classList.add('masked');
  setMask(dest, O.x, O.y, 0, 0);
  setMask(rim, O.x, O.y, 0, 0);
  let liveSet = false;

  const render = t => {
    // 1 · alter Inhalt tritt zurück, Schleier kommt
    if (originInner) originInner.style.transform = `scale(${1 - .05 * E.outC(seg(t, 0, .9))})`;
    veil.style.opacity = E.outC(seg(t, 0, .55)).toFixed(3);

    // 2 · Pin fällt, landet, federt
    const dx = withWord ? lerp(dx0, 0, E.ioC(seg(t, TM.wA, TM.wB))) : dx0;
    const fall = seg(t, TM.drop, TM.land), aft = t - TM.land;
    let y = 0, sx = 1, sy = 1, rot = 0, op = 1;
    if (t < TM.land) {
      y = -(ly + lh + 60) * (1 - E.inQd(fall));
      sx = sy = lerp(.7, 1, E.outC(fall));
      rot = lerp(-10, 0, E.outC(fall));
      op = clamp(fall * 6);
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
    pinEl.style.opacity = (op * (1 - E.ioC(seg(zp, .16, .5)))).toFixed(3);
    lockup.style.transform = zp > 0 ? `scale(${s.toFixed(4)})` : '';

    // 3 · Bild im Pin: Sonne geht auf, Spiegelung, Vögel, Palmen, Glanz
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
      P.shine.style.opacity = p > 0 && p < 1 ? 1 : 0;
    }
    // Schriftzug: Zeile für Zeile, jede Zeile sofort lesbar
    if (withWord) letters.forEach(l => {
      const line = +l.dataset.line, i = +l.dataset.i;
      const st = TM.wA + .3 + line * .09 + (i % 6) * .016;
      const p = seg(t, st, st + .62), e = E.outX(p);
      l.style.transform = `translate(${((1 - e) * -60).toFixed(2)}px,${((1 - e) * 70).toFixed(2)}px) scale(${lerp(.86, 1, e).toFixed(4)})`;
      l.style.opacity = clamp(p * 3).toFixed(3);
    });
    wordEl.style.opacity = withWord ? (1 - seg(zp, 0, .28)).toFixed(3) : 0;

    // 4 · Landung: Schatten, Ringe, Leuchten, Strahlen, Funken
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
      r.style.opacity = rt <= 0 ? 0 : ((1 - p) ** 1.4 * .95 * zoomFade).toFixed(3);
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

    // 5 · Flug durch die Sonne: neues Bild erscheint im Pin und füllt den Schirm
    if (zp > 0) {
      dest.classList.add('dest');
      const w = 612 * u * s, h = 842 * u * s;
      setMask(dest, O.x - 306 * u * s, O.y - 306.5 * u * s, w, h);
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
    dest.classList.add('on');
    dest.classList.remove('dest', 'masked');
    for (const p of ['opacity', 'webkitMaskSize', 'maskSize', 'webkitMaskPosition', 'maskPosition']) dest.style[p] = '';
    destInner.style.transform = '';
    veil.style.cssText = ''; rim.style.cssText = ''; fx.style.visibility = 'hidden';
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (dest === f2f) f2f.classList.add('live');
    document.body.classList.remove('morph');
    onDone && onDone();
  };

  if (RM.matches) { // ruhige Variante
    veil.style.visibility = 'hidden'; fx.style.visibility = 'hidden';
    dest.classList.remove('masked');
    dest.classList.add('on', 'dest');
    run(.45, t => { dest.style.opacity = (t / .45).toFixed(3); }, done);
    return;
  }
  run(END, render, done);
}

/* ---------- Face to Face an / aus ---------- */
function toF2F() {
  if (S.busy || S.mode === 'f2f') return;
  S.busy = true; S.mode = 'f2f';
  f2f.classList.remove('live');
  f2f.classList.toggle('withcam', !!S.cam && !S.call);
  if (S.cam && !S.call) camStart();
  slides.forEach(s => $$('video', s).forEach(v => v.pause()));
  ui();
  emit({ i: S.i, mode: 'f2f' });
  logoTransition(deckEl, f2f, true, () => { S.busy = false; playVideos(); idle(); });
}
function toDeck(first) {
  if (S.busy || S.mode === 'deck') return;
  S.busy = true; S.mode = 'deck';
  ui();
  emit({ i: S.i, mode: 'deck', how: 'jump' });
  logoTransition(f2f, deckEl, false, () => {
    S.busy = false; f2f.classList.remove('live', 'withcam'); camStop(); playVideos(); ui();
    if (first && !S.guest && !S.call && !store.get('hint', false)) { store.set('hint', true); toast('Tipp: B oder Punkt = Face to Face · H = alle Tasten', 3200); }
    idle();
  });
}
const toggleF2F = () => (S.mode === 'f2f' ? toDeck(true) : toF2F());

/* ---------- Kamera (nur wenn der Browser sie erlaubt) ---------- */
let stream = null;
async function camStart() {
  const v = $('#camvid'), fig = $('#f2f .cam');
  if (stream) return true;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1920 }, height: { ideal: 1080 }, facingMode: 'user' }, audio: false });
    v.srcObject = stream; await v.play().catch(() => {});
    fig.classList.add('ready');
    return true;
  } catch (e) {
    S.cam = false; store.set('cam', false); f2f.classList.remove('withcam'); ui();
    toast('Kamera nicht verfügbar – bitte im Browser erlauben (in der Claude-Vorschau ist sie gesperrt).', 4200);
    return false;
  }
}
function camStop() {
  if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
  $('#camvid').srcObject = null; $('#f2f .cam').classList.remove('ready');
}
async function toggleCam() {
  if (S.call) { if (hooks.cam) hooks.cam(); return; }
  S.cam = !S.cam; store.set('cam', S.cam); ui();
  if (S.mode !== 'f2f') { toast(S.cam ? 'Kamera kommt beim nächsten Face to Face dazu' : 'Face to Face ohne Kamera'); return; }
  if (S.cam) { f2f.classList.add('withcam'); await camStart(); }
  else { f2f.classList.remove('withcam'); setTimeout(() => { if (!S.cam) camStop(); }, 900); }
}

/* ---------- Übersicht und Hilfe ---------- */
const grid = $('#grid'), help = $('#help');
$('.gridin', grid).innerHTML = DECK.map((s, i) => `<button data-i="${i}" aria-label="Folie ${s.n}: ${esc(s.title)}">` +
  `<img src="${s.layers.find(l => l.type === 'img').src}" alt="" loading="lazy" draggable="false"><span>${s.n}</span></button>`).join('');
function closePanels() { grid.hidden = true; help.hidden = true; }
function toggleGrid() {
  const open = grid.hidden; closePanels(); grid.hidden = !open;
  if (open) { ui(); const b = $$('.gridin button')[S.i]; b && b.focus({ preventScroll: false }); }
}
function toggleHelp() { const open = help.hidden; closePanels(); help.hidden = !open; if (open) $('.close', help).focus(); }
grid.addEventListener('click', e => {
  const b = e.target.closest('button[data-i]');
  closePanels();
  if (!b) return;
  const i = +b.dataset.i;
  if (S.mode === 'f2f') { setSlide(i); ui(); toDeck(); } else go(i, 'jump');
});
help.addEventListener('click', e => { if (e.target === help || e.target.closest('.close')) closePanels(); });

/* ---------- Vollbild ---------- */
function fullscreen() {
  try {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen().catch(() => toast('Vollbild ist hier nicht erlaubt'));
  } catch (e) { toast('Vollbild ist hier nicht erlaubt'); }
}

/* ---------- Eingaben ---------- */
let typedT = 0;
addEventListener('keydown', e => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.target.closest && e.target.closest('input,select,textarea')) return;
  const k = e.key;
  if (S.call && (k === 'm' || k === 'M')) { if (hooks.mic) hooks.mic(); e.preventDefault(); return; }
  if (S.guest) {
    if (k === 'f' || k === 'F') fullscreen(); else if (k === 'k' || k === 'K') toggleCam(); else return;
    e.preventDefault(); return;
  }
  if (!grid.hidden || !help.hidden) {
    if (k === 'Escape' || (!help.hidden && /^[hH?]$/.test(k))) { closePanels(); e.preventDefault(); }
    else if (/^[gGoO]$/.test(k)) { toggleGrid(); e.preventDefault(); }
    return;
  }
  if (/^[0-9]$/.test(k)) {
    S.typed = (S.typed + k).slice(-2); toast('Folie ' + S.typed + ' – Enter zum Springen', 2000);
    clearTimeout(typedT); typedT = setTimeout(() => { S.typed = ''; }, 2500);
    e.preventDefault(); return;
  }
  if (k === 'Enter' && S.typed) {
    const n = +S.typed - 1; S.typed = '';
    if (S.mode === 'f2f') { setSlide(Math.max(0, Math.min(N - 1, n))); toDeck(); } else go(n, 'jump');
    e.preventDefault(); return;
  }
  const nextKeys = ['ArrowRight', 'ArrowDown', 'PageDown', ' ', 'Enter', 'n', 'N'];
  const prevKeys = ['ArrowLeft', 'ArrowUp', 'PageUp', 'Backspace', 'p', 'P'];
  if (nextKeys.includes(k)) { S.mode === 'f2f' ? toDeck(true) : next(); }
  else if (prevKeys.includes(k)) { S.mode === 'f2f' ? toDeck(true) : prev(); }
  else if (['b', 'B', '.', ',', 'w', 'W'].includes(k)) toggleF2F();
  else if (k === 'k' || k === 'K') toggleCam();
  else if (/^[gGoO]$/.test(k)) toggleGrid();
  else if (k === 'f' || k === 'F' || k === 'F5') fullscreen();
  else if (/^[hH?]$/.test(k)) toggleHelp();
  else if (k === 'Home') S.mode === 'deck' ? go(0, 'jump') : (setSlide(0), toDeck());
  else if (k === 'End') S.mode === 'deck' ? go(N - 1, 'jump') : (setSlide(N - 1), toDeck());
  else return;
  e.preventDefault();
});

$('#b-prev').onclick = () => (S.mode === 'f2f' ? toDeck(true) : prev());
$('#b-next').onclick = () => (S.mode === 'f2f' ? toDeck(true) : next());
$('#b-f2f').onclick = toggleF2F;
$('#b-cam').onclick = toggleCam;
$('#b-grid').onclick = toggleGrid;
$('#b-full').onclick = fullscreen;
$('#b-help').onclick = toggleHelp;
$$('#ctl button').forEach(b => b.addEventListener('keydown', e => { if (e.key === ' ' || e.key === 'Enter') e.stopPropagation(); }));

stage.addEventListener('click', e => { if (S.mode === 'deck' && !S.guest && !e.target.closest('video')) next(); });
{
  let x0 = null, y0 = 0;
  addEventListener('touchstart', e => { x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; }, { passive: true });
  addEventListener('touchend', e => {
    if (x0 === null || S.guest) return;
    const dx = e.changedTouches[0].clientX - x0, dy = e.changedTouches[0].clientY - y0; x0 = null;
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.4 && grid.hidden && help.hidden) {
      if (S.mode === 'f2f') toDeck(true); else (dx < 0 ? next() : prev());
    }
  }, { passive: true });
}
{
  let idleT = 0;
  const wake = () => {
    document.body.classList.add('ui'); document.body.classList.remove('idle');
    clearTimeout(idleT);
    idleT = setTimeout(() => { if (!$('#ctl').matches(':hover')) { document.body.classList.remove('ui'); document.body.classList.add('idle'); } }, 2400);
  };
  addEventListener('mousemove', wake); addEventListener('touchstart', wake, { passive: true });
}
addEventListener('hashchange', () => {
  if (S.guest) return;
  const m = /^#folie-(\d+)$/.exec(location.hash);
  if (location.hash === '#face') { if (S.mode === 'deck') toF2F(); return; }
  if (!m) return;
  if (S.mode === 'f2f') { S.i = S.at = Math.max(0, Math.min(N - 1, +m[1] - 1)); setSlide(S.i); toDeck(); }
  else go(+m[1] - 1, 'jump');
});

/* ---------- Start: erst alles laden, dann landet das Logo ---------- */
function boot() {
  if (hooks.boot && hooks.boot() === true) return;
  const m = /^#folie-(\d+)$/.exec(location.hash);
  setSlide(m ? Math.max(0, Math.min(N - 1, +m[1] - 1)) : 0);
  if (m) { S.mode = 'deck'; deckEl.classList.add('on'); ui(); playVideos(); return; }
  S.mode = 'f2f'; S.busy = true; ui();
  logoTransition(null, f2f, true, () => { S.busy = false; idle(); });
}
const firstImg = $('img', slides[0]);
const ready = Promise.race([
  Promise.all([document.fonts ? document.fonts.ready : 0, firstImg.decode ? firstImg.decode().catch(() => {}) : 0]),
  new Promise(r => setTimeout(r, 2500)),
]);
ready.then(() => requestAnimationFrame(boot));
window.WTG_APP = { S, N, $, $$, esc, store, toast, ui, go, toF2F, toDeck, setSlide, logoTransition, playVideos, fullscreen, closePanels, hooks, deckEl, f2f, world, slides, RM };
// übrige Folien im Hintergrund vorladen
setTimeout(() => $$('img', stage).forEach(img => { if (img.decode) img.decode().catch(() => {}); }), 1200);
}
