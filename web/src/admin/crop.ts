// The crop module of the admin area (deviation 27): place an image in a fixed 16:9 frame.
//
// The frame has the largest size that fits; the image lies behind it and is moved by dragging (mouse,
// touch, pen), zoomed by wheel, pinch, the slider or +/-, nudged with the arrow keys. "Füllen" (cover) is
// the default and can never leave a gap: the drag is clamped. "Einpassen" (contain) shows the whole image;
// the bars are filled with a blurred, darkened copy of the image. The result is rendered in the browser
// at 1920x1080 (WebP, JPEG where the browser cannot encode WebP).
import { de } from '../i18n/de';
import type { Edit } from '../ui/types';
import { esc, mk } from '../ui/util';

const a = de.admin;
export const OUT_W = 1920;
export const OUT_H = 1080;
/** Below this many source pixels across the slide's width the image is called small. */
export const SMALL_W = 1280;
const ZOOM_MAX = 4;

export interface CropResult { blob: Blob; edit: Omit<Edit, 'orig'> }

/** The placement: mode, zoom over the mode's base scale, and the frame centre in the image (0..1). */
export interface Place { mode: 'fill' | 'fit'; zoom: number; cx: number; cy: number }

const clampN = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);

/** Scale (output px per source px) for an output `w`x`h` frame. */
export function scaleFor(p: Place, iw: number, ih: number, w: number, h: number): number {
  const base = p.mode === 'fill' ? Math.max(w / iw, h / ih) : Math.min(w / iw, h / ih);
  return base * p.zoom;
}

/** Keeps the placement valid: in "Füllen" the image always covers the frame; in "Einpassen" the frame
 * centre stays on the image. */
export function clampPlace(p: Place, iw: number, ih: number): Place {
  const zoom = clampN(p.zoom, 1, ZOOM_MAX);
  const s = scaleFor({ ...p, zoom }, iw, ih, OUT_W, OUT_H);
  if (p.mode === 'fit') return { mode: 'fit', zoom, cx: clampN(p.cx, 0, 1), cy: clampN(p.cy, 0, 1) };
  const hx = OUT_W / (2 * s * iw), hy = OUT_H / (2 * s * ih);
  return {
    mode: 'fill', zoom,
    cx: hx >= 0.5 ? 0.5 : clampN(p.cx, hx, 1 - hx),
    cy: hy >= 0.5 ? 0.5 : clampN(p.cy, hy, 1 - hy),
  };
}

/** Source pixels that end up across the slide's 1920 px (fewer than SMALL_W: may look blurry). */
export function sourceAcross(p: Place, iw: number, ih: number): number {
  return OUT_W / scaleFor(p, iw, ih, OUT_W, OUT_H);
}

/** Draws the placement into `ctx` at `w`x`h`. */
export function render(ctx: CanvasRenderingContext2D, img: CanvasImageSource, iw: number, ih: number, p: Place, w: number, h: number): void {
  ctx.save();
  ctx.fillStyle = '#0c0818';
  ctx.fillRect(0, 0, w, h);
  if (p.mode === 'fit') {
    // The bars: the same image, covering, blurred and darkened.
    const cs = Math.max(w / iw, h / ih) * 1.08;
    ctx.filter = `blur(${Math.round(w / 40)}px) brightness(.55) saturate(1.1)`;
    ctx.drawImage(img, (w - iw * cs) / 2, (h - ih * cs) / 2, iw * cs, ih * cs);
    ctx.filter = 'none';
  }
  const s = scaleFor(p, iw, ih, w, h);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, w / 2 - p.cx * iw * s, h / 2 - p.cy * ih * s, iw * s, ih * s);
  ctx.restore();
}

async function encode(c: HTMLCanvasElement): Promise<Blob> {
  const webp = await new Promise<Blob | null>(r => c.toBlob(r, 'image/webp', 0.9));
  if (webp && webp.type === 'image/webp') return webp;
  const jpg = await new Promise<Blob | null>(r => c.toBlob(r, 'image/jpeg', 0.92));
  if (!jpg) throw new Error('encode');
  return jpg;
}

/** Decodes with the EXIF orientation applied. */
export async function decode(blob: Blob): Promise<ImageBitmap> {
  return createImageBitmap(blob, { imageOrientation: 'from-image' });
}

/** Opens the crop module for `bmp`. Resolves with the rendered slide, or null on "Abbrechen". */
export function openCrop(bmp: ImageBitmap, start?: Place): Promise<CropResult | null> {
  const iw = bmp.width, ih = bmp.height;
  let p: Place = clampPlace(start ?? { mode: 'fill', zoom: 1, cx: 0.5, cy: 0.5 }, iw, ih);
  const prevFocus = document.activeElement as HTMLElement | null;

  const root = mk<HTMLDivElement>(`<div class="crop" role="dialog" aria-modal="true" aria-labelledby="crop-h">
    <header class="crop-top">
      <div><h2 id="crop-h">${esc(a.cropTitle)}</h2><p>${esc(a.cropLead)}</p></div>
      <div class="seg" role="group">
        <button type="button" data-mode="fill">${esc(a.fill)}</button><button type="button" data-mode="fit">${esc(a.fit)}</button>
      </div>
    </header>
    <div class="crop-area">
      <canvas class="crop-img" aria-hidden="true"></canvas>
      <div class="crop-frame" tabindex="0" aria-label="${esc(a.cropAria)}"><i class="g1"></i><i class="g2"></i><i class="g3"></i><i class="g4"></i></div>
    </div>
    <footer class="crop-bot">
      <label class="crop-zoom"><span>${esc(a.zoom)}</span><input type="range" min="1" max="${ZOOM_MAX}" step="0.01"></label>
      <figure class="crop-prev"><canvas width="320" height="180"></canvas><figcaption>${esc(a.preview)}</figcaption></figure>
      <div class="crop-msg"><p class="crop-small" role="status"></p><p class="crop-fitnote">${esc(a.fitNote)}</p><p class="crop-keys">${esc(a.keys)}</p></div>
      <div class="crop-btns"><button type="button" class="ghost crop-cancel">${esc(a.cancel)}</button><button type="button" class="primary crop-apply">${esc(a.apply)}</button></div>
    </footer>
  </div>`);
  document.body.append(root);
  const area = root.querySelector('.crop-area') as HTMLElement;
  const frame = root.querySelector('.crop-frame') as HTMLElement;
  const view = root.querySelector('.crop-img') as HTMLCanvasElement;
  const zoom = root.querySelector('input[type=range]') as HTMLInputElement;
  const prev = root.querySelector('.crop-prev canvas') as HTMLCanvasElement;
  const small = root.querySelector('.crop-small') as HTMLElement;

  /** Frame size in CSS px, largest 16:9 that fits the area with a margin. */
  let fw = 0, fh = 0, aw = 0, ah = 0;
  function layout(): void {
    aw = area.clientWidth; ah = area.clientHeight;
    const m = Math.max(24, Math.min(aw, ah) * 0.06);
    fw = Math.min(aw - 2 * m, (ah - 2 * m) * 16 / 9); fh = fw * 9 / 16;
    frame.style.width = `${fw}px`; frame.style.height = `${fh}px`;
    frame.style.left = `${(aw - fw) / 2}px`; frame.style.top = `${(ah - fh) / 2}px`;
    const dpr = Math.min(devicePixelRatio || 1, 2);
    view.width = Math.round(aw * dpr); view.height = Math.round(ah * dpr);
    view.style.width = `${aw}px`; view.style.height = `${ah}px`;
    draw();
  }
  let raf = 0;
  function draw(): void {
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => {
      const dpr = view.width / Math.max(1, aw);
      const ctx = view.getContext('2d');
      if (ctx) {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, view.width, view.height);
        // The whole image as placed (also outside the frame, where it is dimmed by the frame's shadow).
        ctx.setTransform(dpr, 0, 0, dpr, (aw - fw) / 2 * dpr, (ah - fh) / 2 * dpr);
        const s = scaleFor(p, iw, ih, fw, fh);
        if (p.mode === 'fit') render(ctx, bmp, iw, ih, p, fw, fh);
        else ctx.drawImage(bmp, fw / 2 - p.cx * iw * s, fh / 2 - p.cy * ih * s, iw * s, ih * s);
      }
      const pc = prev.getContext('2d');
      if (pc) render(pc, bmp, iw, ih, p, prev.width, prev.height);
    });
    zoom.value = String(p.zoom);
    root.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.mode === p.mode)));
    root.classList.toggle('fit', p.mode === 'fit');
    const across = sourceAcross(p, iw, ih);
    small.textContent = across < SMALL_W ? a.small : '';
    // For tests and assistive tooling: the placement as numbers.
    root.dataset.place = JSON.stringify({ ...p, across: Math.round(across), iw, ih });
  }
  const set = (q: Partial<Place>) => { p = clampPlace({ ...p, ...q }, iw, ih); draw(); };

  /** Moves the image by `dx`,`dy` CSS px on screen. */
  const moveBy = (dx: number, dy: number) => {
    const s = scaleFor(p, iw, ih, fw, fh);
    set({ cx: p.cx - dx / (s * iw), cy: p.cy - dy / (s * ih) });
  };
  /** Zooms to `z`, keeping the image point under (`px`,`py`) (relative to the frame centre) in place. */
  const zoomAt = (z: number, px = 0, py = 0) => {
    const s0 = scaleFor(p, iw, ih, fw, fh);
    const ix = p.cx + px / (s0 * iw), iy = p.cy + py / (s0 * ih);
    const nz = clampN(z, 1, ZOOM_MAX);
    const s1 = scaleFor({ ...p, zoom: nz }, iw, ih, fw, fh);
    set({ zoom: nz, cx: ix - px / (s1 * iw), cy: iy - py / (s1 * ih) });
  };

  const pts = new Map<number, { x: number; y: number }>();
  let pinch0 = 0, zoom0 = 1;
  area.addEventListener('pointerdown', e => {
    // No default: the mouse must not take the focus away from the frame (keys keep working).
    e.preventDefault();
    area.setPointerCapture(e.pointerId);
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    root.classList.add('moving');
    if (pts.size === 2) { const [q, r] = [...pts.values()] as [{ x: number; y: number }, { x: number; y: number }]; pinch0 = Math.hypot(q.x - r.x, q.y - r.y); zoom0 = p.zoom; }
    frame.focus({ preventScroll: true });
  });
  area.addEventListener('pointermove', e => {
    const last = pts.get(e.pointerId);
    if (!last) return;
    const cur = { x: e.clientX, y: e.clientY };
    pts.set(e.pointerId, cur);
    if (pts.size === 1) moveBy(cur.x - last.x, cur.y - last.y);
    else if (pts.size === 2 && pinch0 > 0) {
      const [q, r] = [...pts.values()] as [{ x: number; y: number }, { x: number; y: number }];
      zoomAt(zoom0 * Math.hypot(q.x - r.x, q.y - r.y) / pinch0);
    }
  });
  const up = (e: PointerEvent) => {
    pts.delete(e.pointerId);
    if (!pts.size) root.classList.remove('moving');
    pinch0 = 0;
    frame.focus({ preventScroll: true });
  };
  area.addEventListener('pointerup', up);
  area.addEventListener('pointercancel', up);
  area.addEventListener('wheel', e => {
    e.preventDefault();
    const r = frame.getBoundingClientRect();
    zoomAt(p.zoom * Math.exp(-e.deltaY * 0.0015), e.clientX - (r.left + r.width / 2), e.clientY - (r.top + r.height / 2));
  }, { passive: false });
  zoom.addEventListener('input', () => zoomAt(Number(zoom.value)));
  root.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach(b => b.addEventListener('click', () => {
    // Switching mode starts that mode centred at its base size: a good result at once.
    set({ mode: b.dataset.mode as Place['mode'], zoom: 1, cx: 0.5, cy: 0.5 });
  }));

  return new Promise(resolve => {
    let done = false;
    const close = (r: CropResult | null) => {
      if (done) return; done = true;
      removeEventListener('resize', layout);
      root.remove();
      if (prevFocus && document.contains(prevFocus)) prevFocus.focus();
      resolve(r);
    };
    const apply = async () => {
      if (done) return;
      const c = document.createElement('canvas');
      c.width = OUT_W; c.height = OUT_H;
      const ctx = c.getContext('2d');
      if (!ctx) return close(null);
      render(ctx, bmp, iw, ih, p, OUT_W, OUT_H);
      const blob = await encode(c);
      close({ blob, edit: { mode: p.mode, zoom: Math.round(p.zoom * 1e4) / 1e4, cx: Math.round(p.cx * 1e5) / 1e5, cy: Math.round(p.cy * 1e5) / 1e5 } });
    };
    root.querySelector('.crop-cancel')?.addEventListener('click', () => close(null));
    root.querySelector('.crop-apply')?.addEventListener('click', () => void apply());
    root.addEventListener('keydown', e => {
      const step = e.shiftKey ? fw / 10 : fw / 100;
      const k = e.key;
      if (k === 'Escape') { e.preventDefault(); close(null); return; }
      if (k === 'Enter' && !(e.target instanceof HTMLButtonElement)) { e.preventDefault(); void apply(); return; }
      if (e.target instanceof HTMLInputElement && (k === 'ArrowLeft' || k === 'ArrowRight')) return; // the slider
      // The image follows the arrow.
      const mv: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
      if (mv[k]) { e.preventDefault(); const [x, y] = mv[k] as [number, number]; moveBy(x, y); return; }
      if (k === '+' || k === '=') { e.preventDefault(); zoomAt(p.zoom * 1.1); }
      else if (k === '-' || k === '_') { e.preventDefault(); zoomAt(p.zoom / 1.1); }
    });
    addEventListener('resize', layout);
    layout();
    frame.focus({ preventScroll: true });
  });
}
