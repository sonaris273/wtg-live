// Finds a slide's "video spot" (deviation 28): the largest area that carries no information, where the
// other person's video can lie during a call. Used by the admin editor on upload and by
// e2e/tools/find-spots.cjs for the built-in deck (whose results were then checked and corrected by hand).
//
// Method: luminance edges (Sobel) on a 240x135 copy of the slide (one cell = 8 slide pixels), smoothed to a
// detail density; cells above a threshold, the reserved corners and the slide's margin count as busy; a
// chamfer distance transform gives, for every free cell, the distance to the nearest busy one; the
// largest inscribed circle is at the maximum. Without a real free area the spot is a small circle in the
// least busy corner, marked `tight`. Pure code, no DOM: it runs in the browser and in Node.

import type { Spot } from './types';
export type { Spot };
export interface Rect { x: number; y: number; w: number; h: number }

export const SLIDE_W = 1920, SLIDE_H = 1080;
/** Grid the detector works on (8 slide pixels per cell). */
export const GRID_W = 240, GRID_H = 135;
const CELL = SLIDE_W / GRID_W;
/** Bounds the server checks too (crates/server/src/deck.rs). */
export const SPOT_MIN_D = 120, SPOT_MAX_D = 900;
/** A spot is never larger than this, even on an empty sky: the video should not dominate the slide. */
export const SPOT_CAP_D = 460;
/** Below this free diameter a slide is tight; its spot is then this big, in the least busy corner. */
export const FREE_MIN_D = 300, TIGHT_D = 240;
/** Distance kept from the slide's edge. */
export const EDGE = 40;
/** Detail density above which a cell is busy (0..255 luminance units per pixel, smoothed). */
const BUSY = 9;
/**
 * Parts of the slide that the call itself covers: the own picture (and the offer chip) bottom left, the
 * control bar bottom centre on small screens. A spot never goes there.
 */
export const RESERVED: Rect[] = [
  { x: 0, y: 760, w: 420, h: 320 },
  { x: 520, y: 960, w: 880, h: 120 },
];

/** A centred default for a slide the detector has not seen (decks saved before spots existed). */
export const FALLBACK: Spot = { x: 1580, y: 300, d: TIGHT_D, tight: true };

function busyMap(rgba: ArrayLike<number>, w: number, h: number): Uint8Array {
  const L = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) L[i] = 0.299 * (rgba[i * 4] ?? 0) + 0.587 * (rgba[i * 4 + 1] ?? 0) + 0.114 * (rgba[i * 4 + 2] ?? 0);
  const at = (x: number, y: number) => L[Math.min(h - 1, Math.max(0, y)) * w + Math.min(w - 1, Math.max(0, x))] as number;
  const g = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const gx = at(x + 1, y - 1) + 2 * at(x + 1, y) + at(x + 1, y + 1) - at(x - 1, y - 1) - 2 * at(x - 1, y) - at(x - 1, y + 1);
    const gy = at(x - 1, y + 1) + 2 * at(x, y + 1) + at(x + 1, y + 1) - at(x - 1, y - 1) - 2 * at(x, y - 1) - at(x + 1, y - 1);
    g[y * w + x] = Math.abs(gx) + Math.abs(gy);
  }
  // 5x5 box blur: density of detail rather than single edges.
  const busy = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let s = 0, n = 0;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      const xx = x + dx, yy = y + dy;
      if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
      s += g[yy * w + xx] as number; n++;
    }
    busy[y * w + x] = s / n / 8 > BUSY ? 1 : 0;
  }
  return busy;
}

function mark(busy: Uint8Array, r: Rect): void {
  const x0 = Math.max(0, Math.floor(r.x / CELL)), y0 = Math.max(0, Math.floor(r.y / CELL));
  const x1 = Math.min(GRID_W, Math.ceil((r.x + r.w) / CELL)), y1 = Math.min(GRID_H, Math.ceil((r.y + r.h) / CELL));
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) busy[y * GRID_W + x] = 1;
}

/** Chamfer (3-4) distance to the nearest busy cell or the margin, in cells. */
function distance(busy: Uint8Array): Float32Array {
  const w = GRID_W, h = GRID_H, INF = 1e9, m = Math.ceil(EDGE / CELL);
  const d = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const edge = x < m || y < m || x >= w - m || y >= h - m;
    d[y * w + x] = busy[y * w + x] || edge ? 0 : INF;
  }
  const get = (x: number, y: number) => (x < 0 || y < 0 || x >= w || y >= h ? 0 : d[y * w + x] as number);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x; if (!d[i]) continue;
    d[i] = Math.min(d[i] as number, get(x - 1, y) + 3, get(x, y - 1) + 3, get(x - 1, y - 1) + 4, get(x + 1, y - 1) + 4);
  }
  for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) {
    const i = y * w + x; if (!d[i]) continue;
    d[i] = Math.min(d[i] as number, get(x + 1, y) + 3, get(x, y + 1) + 3, get(x + 1, y + 1) + 4, get(x - 1, y + 1) + 4);
  }
  for (let i = 0; i < d.length; i++) d[i] = (d[i] as number) / 3;
  return d;
}

/** Keeps a spot inside the slide and within the size bounds; whole pixels (the server wants integers). */
export function clampSpot(s: Spot): Spot {
  const d = Math.round(Math.min(SPOT_MAX_D, Math.max(SPOT_MIN_D, s.d)));
  const r = Math.ceil(d / 2);
  const x = Math.round(Math.min(SLIDE_W - r, Math.max(r, s.x)));
  const y = Math.round(Math.min(SLIDE_H - r, Math.max(r, s.y)));
  return s.tight ? { x, y, d, tight: true } : { x, y, d };
}

/**
 * The spot of one slide. `rgba` is the slide scaled to GRID_W x GRID_H (canvas ImageData); `busyRects`
 * (slide pixels) are parts that always count as content, e.g. a playing video layer.
 */
export function detectSpot(rgba: ArrayLike<number>, busyRects: Rect[] = []): Spot {
  const busy = busyMap(rgba, GRID_W, GRID_H);
  for (const r of [...RESERVED, ...busyRects]) mark(busy, r);
  const dist = distance(busy);
  let best = 0, bi = 0;
  for (let i = 0; i < dist.length; i++) if ((dist[i] as number) > best) { best = dist[i] as number; bi = i; }
  const free = 2 * best * CELL;
  if (free >= FREE_MIN_D) {
    const cx = (bi % GRID_W + 0.5) * CELL, cy = (Math.floor(bi / GRID_W) + 0.5) * CELL;
    return clampSpot({ x: cx, y: cy, d: Math.min(SPOT_CAP_D, free - 2 * CELL) });
  }
  // Tight: the least busy corner (bottom left is the own picture's).
  const r = TIGHT_D / 2, pad = EDGE + r;
  const corners = [[pad, pad], [SLIDE_W - pad, pad], [SLIDE_W - pad, SLIDE_H - pad - 60]] as const;
  let pick: readonly [number, number] = corners[1], least = Infinity;
  for (const c of corners) {
    let n = 0;
    for (let y = 0; y < GRID_H; y++) for (let x = 0; x < GRID_W; x++) {
      const dx = (x + 0.5) * CELL - c[0], dy = (y + 0.5) * CELL - c[1];
      if (dx * dx + dy * dy <= r * r) n += busy[y * GRID_W + x] as number;
    }
    if (n < least) { least = n; pick = c; }
  }
  return clampSpot({ x: pick[0], y: pick[1], d: TIGHT_D, tight: true });
}

/** The busy map as the detector sees it (for the overlay in the contact sheet). */
export function debugMap(rgba: ArrayLike<number>, busyRects: Rect[] = []): Uint8Array {
  const busy = busyMap(rgba, GRID_W, GRID_H);
  for (const r of [...RESERVED, ...busyRects]) mark(busy, r);
  return busy;
}
