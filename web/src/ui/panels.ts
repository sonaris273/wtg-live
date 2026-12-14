// Overview grid, help, fullscreen and all input handling (ported from legacy/app.js).
import { de } from '../i18n/de';
import { DECK } from './deck';
import { toDeck, toF2F, toggleCamLocal, toggleF2F } from './f2f';
import { go, N, next, prev, setSlide, ui } from './stage';
import { el, hooks, S } from './state';
import { toast } from './toast';
import { $, $$, esc } from './util';

const { stage } = el;

export async function toggleCam(): Promise<void> {
  if (S.call) { if (hooks.cam) hooks.cam(); return; }
  await toggleCamLocal();
}

/* ---------- Overview and help ---------- */
const grid = $('#grid'), help = $('#help');
$('.gridin', grid).innerHTML = DECK.map((s, i) => `<button data-i="${i}" aria-label="${esc(de.doc.slideAria(s.n, s.title))}">` +
  `<img src="${(s.layers.find(l => l.type === 'img') as { src: string }).src}" alt="" loading="lazy" draggable="false"><span>${s.n}</span></button>`).join('');
const helpRow = (v2: boolean) => ([k, v]: [string, string]) => {
  const dt = document.createElement('dt'); dt.textContent = k;
  const dd = document.createElement('dd'); dd.textContent = v;
  if (v2) { dt.dataset.v2 = ''; dd.dataset.v2 = ''; }
  return [dt, dd];
};
$('dl', help).replaceChildren(...de.help.rows.flatMap(helpRow(false)), ...de.help.rowsV2.flatMap(helpRow(true)));
export function closePanels(): void { grid.hidden = true; help.hidden = true; }
function toggleGrid(): void {
  const open = grid.hidden; closePanels(); grid.hidden = !open;
  if (open) { ui(); const b = $$('.gridin button')[S.i]; if (b) b.focus({ preventScroll: false }); }
}
function toggleHelp(): void { const open = help.hidden; closePanels(); help.hidden = !open; if (open) $('.close', help).focus(); }
grid.addEventListener('click', e => {
  const b = (e.target as Element).closest<HTMLElement>('button[data-i]');
  closePanels();
  if (!b) return;
  const i = +(b.dataset.i as string);
  if (S.mode === 'f2f') { setSlide(i); ui(); toDeck(); } else go(i, 'jump');
});
help.addEventListener('click', e => { if (e.target === help || (e.target as Element).closest('.close')) closePanels(); });

/* ---------- Fullscreen ---------- */
export function fullscreen(): void {
  try {
    if (document.fullscreenElement) void document.exitFullscreen();
    else document.documentElement.requestFullscreen().catch(() => toast(de.toast.noFullscreen));
  } catch { toast(de.toast.noFullscreen); }
}

/* ---------- Input ---------- */
let typedT = 0;
addEventListener('keydown', e => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const tgt = e.target as Element | null;
  if (tgt && tgt.closest && tgt.closest('input,select,textarea')) return;
  const k = e.key;
  if (hooks.key && hooks.key(e)) { e.preventDefault(); return; }
  if (S.call && (k === 'm' || k === 'M')) { if (hooks.mic) hooks.mic(); e.preventDefault(); return; }
  if (S.guest) {
    if (k === 'f' || k === 'F') fullscreen(); else if (k === 'k' || k === 'K') void toggleCam(); else return;
    e.preventDefault(); return;
  }
  if (!grid.hidden || !help.hidden) {
    if (k === 'Escape' || (!help.hidden && /^[hH?]$/.test(k))) { closePanels(); e.preventDefault(); }
    else if (/^[gGoO]$/.test(k)) { toggleGrid(); e.preventDefault(); }
    return;
  }
  if (/^[0-9]$/.test(k)) {
    S.typed = (S.typed + k).slice(-2); toast(de.toast.typed(S.typed), 2000);
    clearTimeout(typedT); typedT = window.setTimeout(() => { S.typed = ''; }, 2500);
    e.preventDefault(); return;
  }
  if (k === 'Enter' && S.typed) {
    const n = +S.typed - 1; S.typed = '';
    if (S.mode === 'f2f') { setSlide(Math.max(0, Math.min(N - 1, n))); toDeck(); } else go(n, 'jump');
    e.preventDefault(); return;
  }
  const nextKeys = ['ArrowRight', 'ArrowDown', 'PageDown', ' ', 'Enter', 'n', 'N'];
  const prevKeys = ['ArrowLeft', 'ArrowUp', 'PageUp', 'Backspace', 'p', 'P'];
  if (nextKeys.includes(k)) { if (S.mode === 'f2f') toDeck(true); else next(); }
  else if (prevKeys.includes(k)) { if (S.mode === 'f2f') toDeck(true); else prev(); }
  else if (['b', 'B', '.', ',', 'w', 'W'].includes(k)) toggleF2F();
  else if (k === 'k' || k === 'K') void toggleCam();
  else if (/^[gGoO]$/.test(k)) toggleGrid();
  else if (k === 'f' || k === 'F' || k === 'F5') fullscreen();
  else if (/^[hH?]$/.test(k)) toggleHelp();
  else if (k === 'Home') { if (S.mode === 'deck') go(0, 'jump'); else { setSlide(0); toDeck(); } }
  else if (k === 'End') { if (S.mode === 'deck') go(N - 1, 'jump'); else { setSlide(N - 1); toDeck(); } }
  else return;
  e.preventDefault();
});

$('#b-prev').onclick = () => (S.mode === 'f2f' ? toDeck(true) : prev());
$('#b-next').onclick = () => (S.mode === 'f2f' ? toDeck(true) : next());
$('#b-f2f').onclick = toggleF2F;
$('#b-cam').onclick = () => void toggleCam();
$('#b-grid').onclick = toggleGrid;
$('#b-full').onclick = fullscreen;
$('#b-help').onclick = toggleHelp;
$$('#ctl button').forEach(b => b.addEventListener('keydown', e => { if (e.key === ' ' || e.key === 'Enter') e.stopPropagation(); }));

stage.addEventListener('click', e => { if (S.mode === 'deck' && !S.guest && !(e.target as Element).closest('video')) next(); });
{
  let x0: number | null = null, y0 = 0;
  addEventListener('touchstart', e => { const t = e.touches[0]; if (t) { x0 = t.clientX; y0 = t.clientY; } }, { passive: true });
  addEventListener('touchend', e => {
    const t = e.changedTouches[0];
    if (x0 === null || S.guest || !t) return;
    const dx = t.clientX - x0, dy = t.clientY - y0; x0 = null;
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.4 && grid.hidden && help.hidden) {
      if (S.mode === 'f2f') toDeck(true); else if (dx < 0) next(); else prev();
    }
  }, { passive: true });
}
{
  let idleT = 0;
  const wake = () => {
    document.body.classList.add('ui'); document.body.classList.remove('idle');
    clearTimeout(idleT);
    idleT = window.setTimeout(() => { if (!$('#ctl').matches(':hover')) { document.body.classList.remove('ui'); document.body.classList.add('idle'); } }, 2400);
  };
  addEventListener('mousemove', wake); addEventListener('touchstart', wake, { passive: true });
}
addEventListener('hashchange', () => {
  if (S.guest) return;
  const m = /^#folie-(\d+)$/.exec(location.hash);
  if (location.hash === '#face') { if (S.mode === 'deck') toF2F(); return; }
  if (!m) return;
  if (S.mode === 'f2f') { S.i = S.at = Math.max(0, Math.min(N - 1, +(m[1] as string) - 1)); setSlide(S.i); toDeck(); }
  else go(+(m[1] as string) - 1, 'jump');
});
