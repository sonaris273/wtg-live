// Presentation entry: boot sequence and the API the call layer uses (ported from legacy/app.js).
import { plateReady } from './logo';
import { logoTransition } from './logo-transition';
import { toDeck, toF2F } from './f2f';
import { closePanels, fullscreen } from './panels';
import { go, introRunning, N, playVideos, setSlide, skipIntro, slides, ui } from './stage';
import { el, hooks, idle, S } from './state';
import { toast } from './toast';
import { $, $$, esc, RM, store } from './util';

const { deck: deckEl, f2f, world } = el;

/* ---------- Start: load everything first, then the logo lands ---------- */
function boot(): void {
  if (hooks.boot && hooks.boot() === true) return;
  const m = /^#folie-(\d+)$/.exec(location.hash);
  setSlide(m ? Math.max(0, Math.min(N - 1, +(m[1] as string) - 1)) : 0);
  if (m) { S.mode = 'deck'; deckEl.classList.add('on'); ui(); playVideos(); return; }
  S.mode = 'f2f'; S.busy = true; ui();
  logoTransition(null, f2f, true, () => { S.busy = false; idle(); });
}

export function start(): void {
  const firstImg = $<HTMLImageElement>('img', slides[0] as HTMLElement);
  const ready = Promise.race([
    Promise.all([document.fonts ? document.fonts.ready : 0, firstImg.decode ? firstImg.decode().catch(() => {}) : 0, plateReady()]),
    new Promise(r => setTimeout(r, 2500)),
  ]);
  void ready.then(() => requestAnimationFrame(boot));
  // preload the remaining slides in the background
  setTimeout(() => $$<HTMLImageElement>('img', el.stage).forEach(img => { if (img.decode) img.decode().catch(() => {}); }), 1200);
}

export const A = { S, N, $, $$, esc, store, toast, ui, go, introRunning, skipIntro, toF2F, toDeck, setSlide, logoTransition, playVideos, fullscreen, closePanels, hooks, deckEl, f2f, world, slides, RM };
export type AppApi = typeof A;
