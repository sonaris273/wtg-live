// The admin area at /admin (deviation 27): change the presentation for good, Canva-like.
// Own page and own entry: presenters and guests never load this code. Every change is saved at once as a
// new deck version on the server; the last change can be undone; every earlier version can be restored.
import './admin.css';
import { de } from '../i18n/de';
import { BUILTIN, BUILTIN_ID } from '../ui/builtin';
import { clampSpot, detectSpot, FALLBACK, GRID_H, GRID_W, type Rect } from '../ui/spot-detect';
import type { Edit, Layer, Slide, Spot } from '../ui/types';
import { esc, mk } from '../ui/util';
import { decode, openCrop, type Place } from './crop';

const a = de.admin;
type DSlide = Omit<Slide, 'n'>;
const TOKEN = 'wtg-live-admin';
const TYPES = ['image/png', 'image/jpeg', 'image/webp'];
const MAX_FILE = 20 * 1024 * 1024;
const root = document.getElementById('admin') as HTMLElement;
document.title = a.docTitle;

/* ---------- Server ---------- */
const token = {
  get: (): string | null => { try { return sessionStorage.getItem(TOKEN); } catch { return null; } },
  set: (t: string | null) => { try { if (t) sessionStorage.setItem(TOKEN, t); else sessionStorage.removeItem(TOKEN); } catch { /* ignore */ } },
};
async function api(method: string, url: string, body?: unknown, raw?: Blob): Promise<Response> {
  const headers: Record<string, string> = {};
  const t = token.get();
  if (t) headers.Authorization = `Bearer ${t}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (raw) headers['Content-Type'] = raw.type || 'application/octet-stream';
  return fetch(url, { method, headers, cache: 'no-store', body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
}
const strip = (s: Slide[]): DSlide[] => s.map(({ n: _n, ...rest }) => structuredClone(rest));

/* ---------- Small UI helpers ---------- */
let toastT = 0;
function toast(msg: string, ms = 3200): void {
  let t = document.querySelector<HTMLElement>('.ad-toast');
  if (!t) { t = mk('<div class="ad-toast" role="status" aria-live="polite"></div>'); document.body.append(t); }
  t.textContent = msg; t.classList.add('on');
  clearTimeout(toastT); toastT = window.setTimeout(() => t?.classList.remove('on'), ms);
}

/** A modal dialog; resolves with the value passed to `done` (null on Escape, or on a click outside unless
 * `sticky`: the delete dialogs only close by their buttons or Escape, so a stray click does nothing). */
function dialog<T>(cls: string, html: string, setup: (el: HTMLElement, done: (v: T | null) => void) => void, sticky = false): Promise<T | null> {
  const prev = document.activeElement as HTMLElement | null;
  const back = mk<HTMLDivElement>(`<div class="ad-modal ${cls}"><div class="ad-dlg" role="dialog" aria-modal="true">${html}</div></div>`);
  document.body.append(back);
  return new Promise(resolve => {
    const done = (v: T | null) => { back.remove(); document.removeEventListener('keydown', key, true); if (prev && document.contains(prev)) prev.focus(); resolve(v); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(null); } };
    document.addEventListener('keydown', key, true);
    if (!sticky) back.addEventListener('pointerdown', e => { if (e.target === back) done(null); });
    setup(back.querySelector('.ad-dlg') as HTMLElement, done);
  });
}

/* ---------- Login ---------- */
async function showLogin(msg = '', then?: () => void): Promise<void> {
  let status: Response | null = null;
  try { status = await fetch('/api/admin', { cache: 'no-store' }); } catch { msg = a.offline; }
  const off = status?.status === 404;
  const card = mk(`<div class="ad-login"><form class="ad-card" novalidate>
      <p class="ad-eye"><i></i>WTG Live</p>
      <h1>${esc(a.loginTitle)}</h1>
      <p class="lead">${esc(off ? a.disabled : a.loginLead)}</p>
      ${off ? '' : `<label for="ad-code">${esc(a.code)}</label>
      <input id="ad-code" type="password" autocomplete="current-password" maxlength="200" required>
      <p class="ad-err" role="alert">${esc(msg)}</p>
      <button class="primary big" type="submit">${esc(a.login)}</button>`}
    </form></div>`);
  if (then) { card.classList.add('over'); document.body.append(card); } else root.replaceChildren(card);
  if (off) return;
  const input = card.querySelector('input') as HTMLInputElement, err = card.querySelector('.ad-err') as HTMLElement;
  input.focus();
  card.querySelector('form')?.addEventListener('submit', async e => {
    e.preventDefault();
    const code = input.value.trim();
    if (!code) return;
    let r: Response;
    try { r = await fetch('/api/admin/login', { method: 'POST', headers: { Authorization: `Bearer ${code}` }, cache: 'no-store' }); } catch { err.textContent = a.offline; return; }
    if (r.status === 429) { err.textContent = a.rateLimited; return; }
    if (r.status === 404) { err.textContent = a.disabled; return; }
    if (!r.ok) { err.textContent = a.badCode; input.select(); return; }
    token.set(((await r.json()) as { token: string }).token);
    if (then) { card.remove(); then(); } else void startEditor();
  });
}

/* ---------- Editor state ---------- */
let slides: DSlide[] = [];
let base = BUILTIN_ID;
let sel: number | null = null;
let undo: DSlide[] | null = null;
let saving = false, dirty = false, failed = false, conflict = false;

const fullImg = (src: string): Layer => ({ type: 'img', src, x: 0, y: 0, w: 1920, h: 1080, crop: { x: 0, y: 0, w: 1920, h: 1080 } });
const thumb = (s: DSlide): string => {
  const l = s.layers.find(x => x.type === 'img') ?? s.layers[0];
  return l ? (l.type === 'img' ? l.src : l.poster) : '';
};
const hasVideo = (s: DSlide) => s.layers.some(l => l.type === 'video');
const titleOf = (s: DSlide) => s.title || a.newTitle;

async function startEditor(): Promise<void> {
  if (!token.get()) return showLogin();
  // A token that no longer works: back to the login.
  const v = await api('GET', '/api/admin/deck/versions').catch(() => null);
  if (!v) return showLogin(a.offline);
  if (v.status === 404) return showLogin();
  if (v.status === 401) { token.set(null); return showLogin(); }
  const d = await (await fetch('/api/deck', { cache: 'no-store' })).json() as { id: string; slides?: DSlide[] };
  base = d.id;
  slides = d.slides?.length ? d.slides : strip(BUILTIN);
  root.replaceChildren(mk(`<div class="ad">
    <header class="ad-top">
      <div class="ad-brand"><span class="pin" aria-hidden="true"></span><b>WTG Live</b><span>${esc(a.brand)}</span></div>
      <div class="ad-state" role="status" aria-live="polite"><i></i><span></span><button type="button" class="ghost sm ad-retry" hidden></button></div>
      <div class="ad-tools">
        <button type="button" class="ghost ad-undo" disabled>${esc(a.undo)}</button>
        <button type="button" class="ghost ad-vers">${esc(a.versions)}</button>
        <button type="button" class="ghost ad-out">${esc(a.logout)}</button>
      </div>
    </header>
    <p class="ad-note">${esc(a.note)}</p>
    <p class="ad-hint">${esc(a.hint)}</p>
    <main class="ad-grid" aria-label="${esc(a.brand)}"></main>
    <section class="ad-actions" hidden aria-live="polite"></section>
    <input type="file" class="ad-file" accept="${TYPES.join(',')}" hidden>
  </div>`));
  const $ = <T extends HTMLElement = HTMLElement>(s: string) => root.querySelector(s) as T;
  $('.ad-undo').addEventListener('click', doUndo);
  $('.ad-vers').addEventListener('click', () => void showVersions());
  $('.ad-out').addEventListener('click', () => { token.set(null); void showLogin(); });
  $('.ad-retry').addEventListener('click', () => { if (conflict) location.reload(); else void save(); });
  wireDrop($('.ad-grid'));
  render();
  state('saved');
}

/* ---------- Saving ---------- */
function state(s: 'saved' | 'saving' | 'failed' | 'conflict' | 'expired'): void {
  const el = root.querySelector<HTMLElement>('.ad-state');
  if (!el) return;
  el.dataset.state = s;
  const text = { saved: a.saved, saving: a.saving, failed: a.saveFailed, conflict: a.conflict, expired: a.expired }[s];
  (el.querySelector('span') as HTMLElement).textContent = text;
  const b = el.querySelector('.ad-retry') as HTMLButtonElement;
  b.hidden = s === 'saved' || s === 'saving';
  b.textContent = s === 'conflict' ? a.reload : a.retry;
}

/** Saves the current slides as a new version. Changes made while a save runs are saved right after it;
 * a failed save keeps everything here and offers "Nochmal versuchen". */
async function save(): Promise<void> {
  dirty = true;
  if (saving || conflict) return;
  while (dirty) {
    dirty = false; saving = true; failed = false;
    state('saving');
    let r: Response | null = null;
    try { r = await api('PUT', '/api/admin/deck', { base, slides }); } catch { r = null; }
    saving = false;
    if (r && r.ok) { base = ((await r.json()) as { id: string }).id; continue; }
    dirty = true; failed = true;
    if (r?.status === 409) { conflict = true; state('conflict'); return; }
    if (r?.status === 401) { state('expired'); void showLogin('', () => void save()); return; }
    state('failed');
    return;
  }
  state('saved');
}
addEventListener('beforeunload', e => { if (saving || dirty || failed) e.preventDefault(); });

/** Applies a change: the previous deck becomes the one-step undo. */
function change(next: DSlide[], selAfter: number | null = sel): void {
  undo = slides;
  slides = next;
  sel = selAfter;
  render();
  void save();
}
function doUndo(): void {
  if (!undo) return;
  const prev = undo;
  undo = null;
  slides = prev;
  sel = sel !== null && sel < slides.length ? sel : null;
  render();
  void save();
  toast(a.undone);
}

/* ---------- Rendering ---------- */
const PLUS = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';
function render(): void {
  const grid = root.querySelector<HTMLElement>('.ad-grid');
  if (!grid) return;
  const ins = (k: number) => `<button type="button" class="ad-ins" data-pos="${k}" title="${esc(a.insertHere(k + 1))}" aria-label="${esc(a.insertHere(k + 1))}">${PLUS}</button>`;
  grid.innerHTML = slides.map((s, i) => `<div class="ad-cell">${ins(i)}<div class="ad-tile${i === sel ? ' sel' : ''}${s.kind === 'price' ? ' price' : ''}" data-i="${i}" draggable="true" tabindex="0" role="button" aria-pressed="${i === sel}" aria-label="${esc(a.slideN(i + 1))}: ${esc(titleOf(s))}">` +
    `<div class="th"><img src="${esc(thumb(s))}" alt="" draggable="false" loading="lazy">` +
    (s.kind === 'price' ? `<span class="badge">${esc(a.priceTile)}</span>` : hasVideo(s) ? '<span class="badge vid">Video</span>' : '') + '</div>' +
    `<div class="cap"><b>${i + 1}</b><span>${esc(titleOf(s))}</span></div></div></div>`).join('') +
    `<div class="ad-cell last">${ins(slides.length)}</div>`;
  (root.querySelector('.ad-undo') as HTMLButtonElement).disabled = !undo;
  root.dataset.n = String(slides.length);
  renderActions();
}

function renderActions(): void {
  const box = root.querySelector<HTMLElement>('.ad-actions');
  if (!box) return;
  const s = sel === null ? undefined : slides[sel];
  if (!s || sel === null) { box.hidden = true; box.replaceChildren(); return; }
  const price = s.kind === 'price', last = slides.length <= 1;
  const btn = (k: string, label: string, dis = false, cls = 'ghost') => `<button type="button" class="${cls}" data-act="${k}"${dis ? ' disabled' : ''}>${esc(label)}</button>`;
  box.hidden = false;
  box.innerHTML = `<div class="ad-sel"><img src="${esc(thumb(s))}" alt=""><div><p class="ad-eye">${esc(a.slideN(sel + 1))}</p><h2>${esc(titleOf(s))}</h2></div>
      <button type="button" class="x" data-act="close" aria-label="${esc(a.close)}">×</button></div>
    <div class="ad-btns">
      ${btn('replace', a.replace, price)}${s.edit && !price ? btn('recrop', a.recrop) : ''}${btn('rename', a.rename)}
      ${btn('earlier', a.earlier, sel === 0)}${btn('later', a.later, sel === slides.length - 1)}
      ${btn('delete', a.del, price || last, 'danger')}
    </div>
    ${price ? `<p class="ad-why">${esc(a.priceLocked)}</p>` : last ? `<p class="ad-why">${esc(a.lastSlide)}</p>` : hasVideo(s) ? `<p class="ad-why">${esc(a.videoNote)}</p>` : ''}
    <div class="ad-spot">
      <div class="ad-sprev"><img src="${esc(thumb(s))}" alt="" draggable="false"><div class="ad-sc" tabindex="0" role="slider" aria-label="${esc(a.spotAria)}"><i class="ad-sz"></i></div></div>
      <div class="ad-sinfo"><h3>${esc(a.spot)}</h3><p class="ad-why">${esc(a.spotLead)}</p>
        <div class="ad-btns">${btn('spot-auto', a.spotAuto)}</div>
        <label class="ad-tight"><input type="checkbox" data-act="spot-tight"${spotOfSlide(s).tight ? ' checked' : ''}> <span>${esc(a.spotTight)}</span></label>
        <p class="ad-why sm">${esc(a.spotTightHelp)}</p>
      </div>
    </div>`;
  wireSpot(box, sel);
}

/* ---------- Video spot (deviation 28) ---------- */
const spotOfSlide = (s: DSlide): Spot => s.spot ?? FALLBACK;
/** Shows the spot on the preview (percent of the slide, so it scales with the preview). */
function placeSpot(c: HTMLElement, sp: Spot): void {
  c.style.left = ((sp.x - sp.d / 2) / 1920 * 100).toFixed(3) + '%';
  c.style.top = ((sp.y - sp.d / 2) / 1080 * 100).toFixed(3) + '%';
  c.style.width = (sp.d / 1920 * 100).toFixed(3) + '%';
  c.classList.toggle('tight', !!sp.tight);
}
function setSpot(i: number, sp: Spot): void {
  const s = slides[i];
  if (!s) return;
  const next = slides.slice();
  next[i] = { ...s, spot: clampSpot(sp) };
  change(next, i);
}
function wireSpot(box: HTMLElement, i: number): void {
  const s = slides[i];
  const c = box.querySelector<HTMLElement>('.ad-sc'), pv = box.querySelector<HTMLElement>('.ad-sprev');
  if (!s || !c || !pv) return;
  let sp = { ...spotOfSlide(s) };
  placeSpot(c, sp);
  let d: { x0: number; y0: number; s0: Spot; size: boolean; id: number } | null = null;
  c.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    e.preventDefault(); e.stopPropagation();
    c.setPointerCapture(e.pointerId);
    d = { x0: e.clientX, y0: e.clientY, s0: { ...sp }, size: (e.target as Element).classList.contains('ad-sz'), id: e.pointerId };
    c.classList.add('drag');
  });
  c.addEventListener('pointermove', e => {
    if (!d || e.pointerId !== d.id) return;
    const k = 1920 / pv.getBoundingClientRect().width;
    if (d.size) {
      const b = pv.getBoundingClientRect();
      const cx = b.left + d.s0.x / k, cy = b.top + d.s0.y / k;
      sp = clampSpot({ ...d.s0, d: 2 * Math.hypot(e.clientX - cx, e.clientY - cy) * k });
    } else sp = clampSpot({ ...d.s0, x: d.s0.x + (e.clientX - d.x0) * k, y: d.s0.y + (e.clientY - d.y0) * k });
    placeSpot(c, sp);
  });
  const end = (e: PointerEvent) => {
    if (!d || e.pointerId !== d.id) return;
    d = null; c.classList.remove('drag');
    const was = spotOfSlide(s);
    if (sp.x !== was.x || sp.y !== was.y || sp.d !== was.d || !s.spot) setSpot(i, sp);
  };
  c.addEventListener('pointerup', end);
  c.addEventListener('pointercancel', end);
  c.addEventListener('keydown', e => {
    const step = e.shiftKey ? 80 : 20;
    const m: Record<string, [number, number, number]> = { ArrowLeft: [-step, 0, 0], ArrowRight: [step, 0, 0], ArrowUp: [0, -step, 0], ArrowDown: [0, step, 0], '+': [0, 0, 20], '=': [0, 0, 20], '-': [0, 0, -20] };
    const v = m[e.key];
    if (!v) return;
    e.preventDefault();
    setSpot(i, { ...sp, x: sp.x + v[0], y: sp.y + v[1], d: sp.d + v[2] });
    root.querySelector<HTMLElement>('.ad-sc')?.focus();
  });
}
/** Finds the spot of a slide image (the same detection as e2e/tools/find-spots.cjs). */
async function detect(src: Blob | string, busy: Rect[] = []): Promise<Spot> {
  const blob = typeof src === 'string' ? await (await fetch(src)).blob() : src;
  const bmp = await createImageBitmap(blob);
  const cv = document.createElement('canvas');
  cv.width = GRID_W; cv.height = GRID_H;
  const g = cv.getContext('2d');
  if (!g) return FALLBACK;
  g.drawImage(bmp, 0, 0, GRID_W, GRID_H);
  return detectSpot(g.getImageData(0, 0, GRID_W, GRID_H).data, busy);
}
/** "Automatisch": a built-in slide gets its checked spot back; any other is detected from its image. */
async function autoSpot(i: number): Promise<void> {
  const s = slides[i];
  if (!s) return;
  const src = s.layers[0]?.type === 'img' ? s.layers[0].src : '';
  const b = BUILTIN.find(x => x.spot && ((x.kind === 'price' && s.kind === 'price') || (x.layers[0]?.type === 'img' && x.layers[0].src === src)));
  let sp: Spot;
  if (b?.spot) sp = b.spot;
  else {
    const busy = s.layers.filter(l => l.type === 'video').map(l => ({ x: l.x, y: l.y, w: l.w, h: l.h }));
    try { sp = await detect(thumb(s), busy); } catch { sp = FALLBACK; }
  }
  setSpot(i, sp);
}

/* ---------- Interaction ---------- */
root.addEventListener('click', e => {
  const t = e.target as Element;
  const insB = t.closest<HTMLElement>('.ad-ins');
  if (insB) { void insertAt(Number(insB.dataset.pos)); return; }
  const act = t.closest<HTMLElement>('[data-act]');
  if (act && !(act as HTMLButtonElement).disabled) { void action(act.dataset.act as string); return; }
  const tile = t.closest<HTMLElement>('.ad-tile');
  if (tile) { const i = Number(tile.dataset.i); sel = sel === i ? null : i; render(); }
});
root.addEventListener('keydown', e => {
  const tile = (e.target as Element).closest?.<HTMLElement>('.ad-tile');
  if (tile && (e.key === 'Enter' || e.key === ' ')) {
    e.preventDefault();
    const i = Number(tile.dataset.i); sel = sel === i ? null : i; render();
    root.querySelector<HTMLElement>(`.ad-tile[data-i="${i}"]`)?.focus();
  }
});

function move(from: number, pos: number): void {
  if (pos === from || pos === from + 1) return;
  const next = slides.slice();
  const [s] = next.splice(from, 1);
  const to = pos > from ? pos - 1 : pos;
  next.splice(to, 0, s as DSlide);
  change(next, to);
}

async function action(k: string): Promise<void> {
  if (sel === null) return;
  const i = sel, s = slides[i];
  if (!s && k !== 'close') return;
  switch (k) {
    case 'close': sel = null; render(); break;
    case 'earlier': move(i, i - 1); focusAct('earlier'); break;
    case 'later': move(i, i + 2); focusAct('later'); break;
    case 'replace': { const f = await pickFile(); if (f) await fromFile(f, { replace: i }); break; }
    case 'recrop': await recrop(i); break;
    case 'rename': await rename(i); break;
    case 'delete': await remove(i); break;
    case 'spot-auto': await autoSpot(i); focusAct('spot-auto'); break;
    case 'spot-tight': {
      const box = root.querySelector<HTMLInputElement>('[data-act="spot-tight"]');
      if (s) setSpot(i, { ...spotOfSlide(s), tight: !!box?.checked });
      root.querySelector<HTMLElement>('[data-act="spot-tight"]')?.focus();
      break;
    }
  }
}
const focusAct = (k: string) => root.querySelector<HTMLButtonElement>(`[data-act="${k}"]:not(:disabled)`)?.focus();

function pickFile(): Promise<File | null> {
  const input = root.querySelector<HTMLInputElement>('.ad-file');
  if (!input) return Promise.resolve(null);
  input.value = '';
  return new Promise(resolve => {
    input.onchange = () => resolve(input.files?.[0] ?? null);
    input.click();
  });
}

async function insertAt(pos: number): Promise<void> {
  const f = await pickFile();
  if (f) await fromFile(f, { insert: pos });
}

async function upload(blob: Blob, kind: 'slide' | 'orig'): Promise<string> {
  const r = await api('POST', `/api/admin/media?kind=${kind}`, undefined, blob);
  if (r.status === 401) { token.set(null); throw new Error('expired'); }
  if (!r.ok) throw new Error(String(r.status));
  return ((await r.json()) as { src: string }).src;
}

/** A new or replacing slide from an image file: crop module, render, upload slide and original. */
async function fromFile(f: File, at: { insert: number } | { replace: number }): Promise<void> {
  if (!TYPES.includes(f.type)) { toast(a.onlyImages, 5000); return; }
  if (f.size > MAX_FILE) { toast(a.tooBig, 5000); return; }
  if ('replace' in at && slides[at.replace]?.kind === 'price') { toast(a.priceLocked, 5000); return; }
  let bmp: ImageBitmap;
  try { bmp = await decode(f); } catch { toast(a.onlyImages, 5000); return; }
  const res = await openCrop(bmp);
  if (!res) return;
  toast(a.uploading, 60_000);
  let src: string, orig: string;
  try { [src, orig] = await Promise.all([upload(res.blob, 'slide'), upload(f, 'orig')]); } catch (e) {
    toast(a.uploadFailed, 5000);
    if ((e as Error).message === 'expired') void showLogin();
    return;
  }
  toast(a.saving, 1500);
  const edit: Edit = { orig, ...res.edit };
  // The video spot of the new picture, found automatically; the admin can move it afterwards.
  let spot: Spot;
  try { spot = await detect(res.blob); } catch { spot = FALLBACK; }
  const next = slides.slice();
  if ('insert' in at) {
    next.splice(at.insert, 0, { title: a.newTitle, layers: [fullImg(src)], edit, spot });
    change(next, at.insert);
  } else {
    const old = next[at.replace] as DSlide;
    next[at.replace] = { title: old.title, layers: [fullImg(src)], edit, spot };
    change(next, at.replace);
  }
}

async function recrop(i: number): Promise<void> {
  const s = slides[i];
  if (!s?.edit) return;
  let bmp: ImageBitmap;
  try { bmp = await decode(await (await fetch(s.edit.orig)).blob()); } catch { toast(a.uploadFailed, 5000); return; }
  const start: Place = { mode: s.edit.mode, zoom: s.edit.zoom, cx: s.edit.cx, cy: s.edit.cy };
  const res = await openCrop(bmp, start);
  if (!res) return;
  let src: string;
  try { src = await upload(res.blob, 'slide'); } catch { toast(a.uploadFailed, 5000); return; }
  const next = slides.slice();
  let spot: Spot;
  try { spot = await detect(res.blob); } catch { spot = FALLBACK; }
  next[i] = { ...s, layers: [fullImg(src)], edit: { orig: s.edit.orig, ...res.edit }, spot };
  change(next, i);
}

async function rename(i: number): Promise<void> {
  const s = slides[i];
  if (!s) return;
  const t = await dialog<string>('ren', `<h2>${esc(a.rename)}</h2>
      <label for="ad-title">${esc(a.titleLabel)}</label><input id="ad-title" maxlength="200" autocomplete="off">
      <p class="lead">${esc(a.titleHelp)}</p>
      <div class="ad-dbtns"><button type="button" class="ghost no">${esc(a.cancel)}</button><button type="button" class="primary yes">${esc(a.save)}</button></div>`,
  (el, done) => {
    const input = el.querySelector('input') as HTMLInputElement;
    input.value = s.title;
    input.select();
    input.focus();
    el.querySelector('.no')?.addEventListener('click', () => done(null));
    el.querySelector('.yes')?.addEventListener('click', () => done(input.value));
    input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); done(input.value); } });
  });
  // eslint-disable-next-line no-control-regex
  const title = t?.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 200);
  if (title === undefined || title === s.title) return;
  const next = slides.slice();
  next[i] = { ...s, title };
  change(next, i);
}

/** Delete with two distinct confirmations. Focus starts on "Abbrechen" in both; the confirm buttons sit
 * in different places, and the second one only arms after a moment, so a double click passes neither. */
async function remove(i: number): Promise<void> {
  const s = slides[i];
  if (!s || s.kind === 'price' || slides.length <= 1) return;
  const one = await dialog<boolean>('del1', `<img class="ad-dthumb" src="${esc(thumb(s))}" alt="">
      <h2>${esc(a.del1(i + 1, titleOf(s)))}</h2><p class="lead">${esc(a.del1Lead)}</p>
      <div class="ad-dbtns"><button type="button" class="ghost no">${esc(a.cancel)}</button><button type="button" class="danger yes">${esc(a.delYes)}</button></div>`,
  (el, done) => {
    el.querySelector('.no')?.addEventListener('click', () => done(false));
    el.querySelector('.yes')?.addEventListener('click', () => done(true));
    (el.querySelector('.no') as HTMLElement).focus();
  }, true);
  if (!one) return;
  const two = await dialog<boolean>('del2', `<div class="ad-warn" aria-hidden="true">!</div>
      <h2>${esc(a.del2)}</h2><p class="lead">${esc(a.del2Lead)}</p>
      <div class="ad-dbtns rev"><button type="button" class="danger yes" disabled>${esc(a.delFinal)}</button><button type="button" class="ghost no">${esc(a.cancel)}</button></div>`,
  (el, done) => {
    const yes = el.querySelector('.yes') as HTMLButtonElement;
    setTimeout(() => { yes.disabled = false; }, 450);
    el.querySelector('.no')?.addEventListener('click', () => done(false));
    yes.addEventListener('click', () => done(true));
    (el.querySelector('.no') as HTMLElement).focus();
  }, true);
  if (!two) return;
  const next = slides.slice();
  next.splice(i, 1);
  change(next, null);
}

async function showVersions(): Promise<void> {
  const r = await api('GET', '/api/admin/deck/versions').catch(() => null);
  if (!r || !r.ok) { toast(a.offline); return; }
  const v = await r.json() as { current: string; versions: { id: string; at: number; n: number }[] };
  const row = (id: string, when: string, n: number) => `<li><div><b>${esc(when)}</b><span>${esc(a.slides(n))}${id === v.current ? ` · <em>${esc(a.current)}</em>` : ''}</span></div>` +
    (id === v.current ? '' : `<button type="button" class="ghost sm" data-v="${esc(id)}">${esc(a.restore)}</button>`) + '</li>';
  const id = await dialog<string>('vers', `<h2>${esc(a.versions)}</h2><p class="lead">${esc(a.versionsLead)}</p>
      <ul class="ad-vlist">${v.versions.map(x => row(x.id, a.when(new Date(x.at)), x.n)).join('')}${row(BUILTIN_ID, a.builtin, BUILTIN.length)}</ul>
      <div class="ad-dbtns"><button type="button" class="ghost no">${esc(a.close)}</button></div>`,
  (el, done) => {
    el.querySelector('.no')?.addEventListener('click', () => done(null));
    el.querySelectorAll<HTMLButtonElement>('[data-v]').forEach(b => b.addEventListener('click', () => done(b.dataset.v as string)));
    (el.querySelector('.no') as HTMLElement).focus();
  });
  if (!id) return;
  let restored: DSlide[];
  if (id === BUILTIN_ID) restored = strip(BUILTIN);
  else {
    const d = await (await fetch(`/api/deck?v=${encodeURIComponent(id)}`, { cache: 'no-store' })).json() as { slides?: DSlide[] };
    if (!d.slides?.length) { toast(a.offline); return; }
    restored = d.slides;
  }
  change(restored, null);
  toast(a.restored);
}

/* ---------- Drag and drop: reorder slides, drop image files ---------- */
function wireDrop(grid: HTMLElement): void {
  let from: number | null = null;
  const clear = () => grid.querySelectorAll('.over-l,.over-r,.over').forEach(e => e.classList.remove('over-l', 'over-r', 'over'));
  /** Where a drop at `e` goes: a tile (left or right half) or an insert gap. */
  const target = (e: DragEvent): { pos: number; tile: number | null; el: Element | null; side: 'l' | 'r' | null } => {
    const t = e.target as Element;
    const ins = t.closest<HTMLElement>('.ad-ins');
    if (ins) return { pos: Number(ins.dataset.pos), tile: null, el: ins, side: null };
    const tile = t.closest<HTMLElement>('.ad-tile');
    if (tile) {
      const i = Number(tile.dataset.i), r = tile.getBoundingClientRect();
      const right = e.clientX > r.left + r.width / 2;
      return { pos: right ? i + 1 : i, tile: i, el: tile, side: right ? 'r' : 'l' };
    }
    return { pos: slides.length, tile: null, el: null, side: null };
  };
  grid.addEventListener('dragstart', e => {
    const tile = (e.target as Element).closest<HTMLElement>('.ad-tile');
    if (!tile || !e.dataTransfer) return;
    from = Number(tile.dataset.i);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', `wtg-slide:${from}`);
    tile.classList.add('dragging');
  });
  grid.addEventListener('dragend', () => { from = null; clear(); grid.querySelectorAll('.dragging').forEach(x => x.classList.remove('dragging')); });
  const over = (e: DragEvent) => {
    const files = !!e.dataTransfer?.types.includes('Files');
    if (from === null && !files) return;
    e.preventDefault();
    clear();
    const t = target(e);
    if (files && t.tile !== null) t.el?.classList.add('over');
    else if (t.el) t.el.classList.add(t.side ? `over-${t.side}` : 'over');
  };
  grid.addEventListener('dragover', over);
  grid.addEventListener('dragleave', e => { if (e.target === grid) clear(); });
  grid.addEventListener('drop', e => {
    e.preventDefault();
    clear();
    const t = target(e);
    const file = e.dataTransfer?.files?.[0];
    if (file) {
      // A file on a slide replaces it; anywhere else it is inserted there.
      if (t.tile !== null) void fromFile(file, { replace: t.tile });
      else void fromFile(file, { insert: t.pos });
      return;
    }
    if (from !== null) move(from, t.pos);
    from = null;
  });
  // Files dropped anywhere else on the page are inserted at the end instead of opening in the tab.
  addEventListener('dragover', e => { if (e.dataTransfer?.types.includes('Files')) e.preventDefault(); });
  addEventListener('drop', e => {
    if (!(e.target as Element).closest?.('.ad-grid') && e.dataTransfer?.files?.[0]) { e.preventDefault(); void fromFile(e.dataTransfer.files[0], { insert: slides.length }); }
  });
}

/** For tests: what the editor holds. */
interface AdminState { base: string; n: number; saving: boolean; dirty: boolean; failed: boolean; titles: string[]; kinds: (string | null)[]; srcs: string[]; edits: (Edit | null)[]; spots: (Spot | null)[] }
declare global { interface Window { __wtgAdmin: { state: () => AdminState } } }
window.__wtgAdmin = {
  state: () => ({
    base, n: slides.length, saving, dirty, failed, titles: slides.map(s => s.title), kinds: slides.map(s => s.kind ?? null),
    srcs: slides.map(thumb), edits: slides.map(s => s.edit ?? null), spots: slides.map(s => s.spot ?? null),
  }),
};

void startEditor();
