// Small helpers shared by the presentation modules (ported from legacy/app.js).
export const $ = <T extends Element = HTMLElement>(s: string, r: ParentNode = document): T => r.querySelector(s) as T;
export const $$ = <T extends Element = HTMLElement>(s: string, r: ParentNode = document): T[] => [...r.querySelectorAll(s)] as T[];
export const RM = matchMedia('(prefers-reduced-motion: reduce)');
export const clamp = (v: number, a = 0, b = 1): number => (v < a ? a : v > b ? b : v);
export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
export const seg = (t: number, a: number, b: number): number => clamp((t - a) / (b - a));
export const E = {
  outC: (t: number) => 1 - (1 - t) ** 3,
  ioC: (t: number) => (t < .5 ? 4 * t * t * t : 1 - ((-2 * t + 2) ** 3) / 2),
  ioQ: (t: number) => (t < .5 ? 8 * t ** 4 : 1 - ((-2 * t + 2) ** 4) / 2),
  outX: (t: number) => (t >= 1 ? 1 : 1 - 2 ** (-10 * t)),
  inQd: (t: number) => t * t,
  outBack: (t: number, s = 1.70158) => 1 + (s + 1) * (t - 1) ** 3 + s * (t - 1) ** 2,
};
export const esc = (s: unknown): string =>
  String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
export const store = {
  get<T>(k: string, d: T): T {
    try { const v = localStorage.getItem('wtg-live-' + k); return v == null ? d : JSON.parse(v) as T; } catch { return d; }
  },
  set(k: string, v: unknown): void {
    try { localStorage.setItem('wtg-live-' + k, JSON.stringify(v)); } catch { /* without storage */ }
  },
};
export const session = {
  get(k: string): string | null { try { return sessionStorage.getItem('wtg-live-' + k); } catch { return null; } },
  set(k: string, v: string): void { try { sessionStorage.setItem('wtg-live-' + k, v); } catch { /* ignore */ } },
  del(k: string): void { try { sessionStorage.removeItem('wtg-live-' + k); } catch { /* ignore */ } },
};
export const mk = <T extends Element = HTMLElement>(html: string): T => {
  const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstChild as T;
};
