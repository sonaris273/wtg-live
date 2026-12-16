// The deterministic animation timeline: one render call per frame; for tests it can be driven
// by hand through window.__wtg (seek / finish) when window.__wtgManual is set before load.
type Render = (t: number) => void;
interface Cur { dur: number; render: Render; done?: () => void }
export interface Timeline { manual: boolean; cur: Cur | null; seek: (t: number) => void; finish: () => void }

declare global { interface Window { __wtgManual?: boolean; __wtg: Timeline } }

let raf = 0;
export const T: Timeline = {
  manual: !!window.__wtgManual,
  cur: null,
  seek: t => { if (T.cur) T.cur.render(Math.min(t, T.cur.dur)); },
  // Also used to skip a running animation: the frame loop is stopped first, so `done` runs once.
  finish: () => { const c = T.cur; cancelAnimationFrame(raf); if (c) { c.render(c.dur); T.cur = null; if (c.done) c.done(); } },
};
window.__wtg = T;

export function run(dur: number, render: Render, done?: () => void): void {
  cancelAnimationFrame(raf);
  T.cur = { dur, render, done };
  render(0);
  if (T.manual) return;
  const t0 = performance.now();
  const tick = (now: number) => {
    const t = Math.min((now - t0) / 1000, dur);
    render(t);
    if (t < dur) raf = requestAnimationFrame(tick); else { T.cur = null; if (done) done(); }
  };
  raf = requestAnimationFrame(tick);
}
