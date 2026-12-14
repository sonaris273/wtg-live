// Face to Face: the sunset world, switching between slides and Face to Face, and the own camera
// outside a call (ported from legacy/app.js).
import { de } from '../i18n/de';
import { makePin, wordSVG } from './logo';
import { P, logoTransition } from './logo-transition';
import { slides, playVideos, ui } from './stage';
import { el, emit, idle, S } from './state';
import { toast } from './toast';
import { $, $$, store } from './util';

const { deck: deckEl, f2f } = el;

const mini = $('#f2f .mini');
mini.innerHTML = `<div class="pin">${makePin('mini')}</div><div class="word">${wordSVG}</div>`;

/* ---------- Face to Face world: reflection, birds, island ---------- */
{
  const k = 30 / 215; // logo units -> vmin (sun 215 units = 30vmin)
  const rows: [number, number][][] = [[[87, .97]], [[79, .98]], [[92, .97]], [[139, .63]], [[18, .66], [57, .66], [18, .66]], [[48, .35], [18, .35]],
    [[47, .22], [47, .29]], [[37, .17]], [[18, .15]]];
  const refl = $('#f2f .refl');
  refl.style.gap = (11.5 * k).toFixed(3) + 'vmin';
  refl.style.paddingTop = (16 * k).toFixed(3) + 'vmin';
  refl.innerHTML = rows.map(r => `<div class="row" style="gap:${(12 * k).toFixed(3)}vmin">` + r.map(([w, o]) =>
    `<b style="width:${(w * k).toFixed(3)}vmin;height:${(13 * k).toFixed(3)}vmin;--o:${o};--d:${(2.2 + Math.random() * 2.4).toFixed(2)}s;--dl:-${(Math.random() * 3).toFixed(2)}s"></b>`).join('') + '</div>').join('');
  const bird = (i: number, vb: string) => `<svg viewBox="${vb}"><g fill="#2a1240">${(P.birds[i] as SVGElement).innerHTML}</g></svg>`;
  const flock: [number, string, number, number, number, number][] = [[0, '128 182 80 30', 14, 26, 46, 0], [1, '177 151 83 22', 22, 21, 52, 14], [0, '128 182 80 30', 30, 31, 60, 30], [1, '177 151 83 22', 9, 16, 70, 44]];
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

/* ---------- Face to Face on / off ---------- */
export function toF2F(): void {
  if (S.busy || S.mode === 'f2f') return;
  S.busy = true; S.mode = 'f2f';
  f2f.classList.remove('live');
  f2f.classList.toggle('withcam', !!S.cam && !S.call);
  if (S.cam && !S.call) void camStart();
  slides.forEach(s => $$<HTMLVideoElement>('video', s).forEach(v => v.pause()));
  ui();
  emit({ i: S.i, mode: 'f2f' });
  logoTransition(deckEl, f2f, true, () => { S.busy = false; playVideos(); idle(); });
}
export function toDeck(first?: boolean): void {
  if (S.busy || S.mode === 'deck') return;
  S.busy = true; S.mode = 'deck';
  ui();
  emit({ i: S.i, mode: 'deck', how: 'jump' });
  logoTransition(f2f, deckEl, false, () => {
    S.busy = false; f2f.classList.remove('live', 'withcam'); camStop(); playVideos(); ui();
    if (first && !S.guest && !S.call && !store.get('hint', false)) { store.set('hint', true); toast(de.toast.hint, 3200); }
    idle();
  });
}
export const toggleF2F = (): void => (S.mode === 'f2f' ? toDeck(true) : toF2F());

/* ---------- Camera (only when the browser allows it) ---------- */
let stream: MediaStream | null = null;
async function camStart(): Promise<boolean> {
  const v = $<HTMLVideoElement>('#camvid'), fig = $('#f2f .cam');
  if (stream) return true;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1920 }, height: { ideal: 1080 }, facingMode: 'user' }, audio: false });
    v.srcObject = stream; await v.play().catch(() => {});
    fig.classList.add('ready');
    return true;
  } catch {
    S.cam = false; store.set('cam', false); f2f.classList.remove('withcam'); ui();
    toast(de.toast.camBlocked, 4200);
    return false;
  }
}
function camStop(): void {
  if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
  $<HTMLVideoElement>('#camvid').srcObject = null; $('#f2f .cam').classList.remove('ready');
}
export async function toggleCamLocal(): Promise<void> {
  S.cam = !S.cam; store.set('cam', S.cam); ui();
  if (S.mode !== 'f2f') { toast(S.cam ? de.toast.camNextF2F : de.toast.f2fNoCam); return; }
  if (S.cam) { f2f.classList.add('withcam'); await camStart(); }
  else { f2f.classList.remove('withcam'); setTimeout(() => { if (!S.cam) camStop(); }, 900); }
}
