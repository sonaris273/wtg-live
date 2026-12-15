// The deck a page shows (deviation 27). The built-in deck is compiled in and is the default and the
// fallback; an edited deck comes from the server. A page opened for a room with a live call loads the
// version that call is pinned to, so host and guests always show the same slides; otherwise the latest.
import { BUILTIN } from './builtin';
import type { Slide } from './types';
import { store } from './util';

export type { Slide, Layer } from './types';
export { BUILTIN, BUILTIN_ID } from './builtin';

/** The room this page belongs to: the guest link's, or the presenter's stored room. */
function pageRoom(): string {
  const m = /^\/r\/([a-z0-9-]{12,20})\/?$/i.exec(location.pathname);
  if (m) return (m[1] as string).toLowerCase().replace(/-/g, '');
  const h = store.get<{ room?: unknown } | null>('host', null);
  return h && typeof h.room === 'string' ? h.room : '';
}

const json = async (url: string): Promise<unknown> => {
  const r = await fetch(url, { cache: 'no-store' });
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  return r.json();
};

/** Deck slides as stored on the server, numbered by position. */
export function numbered(slides: Omit<Slide, 'n'>[]): Slide[] {
  return slides.map((s, i) => ({ ...s, n: i + 1 }));
}

async function load(): Promise<{ id: string; slides: Slide[] }> {
  try {
    const room = pageRoom();
    let v: string | null = null;
    if (room) {
      const info = await json(`/api/rooms/${encodeURIComponent(room)}`) as { deck?: unknown };
      if (typeof info.deck === 'string') v = info.deck;
    }
    const d = await json('/api/deck' + (v ? `?v=${encodeURIComponent(v)}` : '')) as { id?: unknown; slides?: unknown };
    if (typeof d.id === 'string' && Array.isArray(d.slides) && d.slides.length) return { id: d.id, slides: numbered(d.slides as Slide[]) };
    if (typeof d.id === 'string') return { id: d.id, slides: BUILTIN };
  } catch (e) {
    console.warn('deck: using the built-in deck', e);
  }
  return { id: '', slides: BUILTIN };
}

const loaded = await load();
/** The slides of this page. */
export const DECK: Slide[] = loaded.slides;
/** Its version id (`builtin`, a saved version, or '' when the server could not be asked). */
export const DECK_ID: string = loaded.id;
/** Index of the live price slide, -1 if the deck has none. */
export const PRICE_INDEX: number = DECK.findIndex(s => s.kind === 'price');
