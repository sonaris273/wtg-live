// The built-in deck (compiled in from deck-data.ts): the default and the fallback (deviation 27).
import { DECK as BUILTIN_DATA } from './deck-data';
import { BUILTIN_SPOTS } from './spots';
import type { Slide } from './types';

export const BUILTIN_ID = 'builtin';
/** The built-in deck; slide 16 is the live price slide; every slide has its video spot (deviation 28). */
export const BUILTIN: Slide[] = BUILTIN_DATA.map((s, i) => {
  const sp = BUILTIN_SPOTS[i];
  const spot = sp ? { x: sp.x, y: sp.y, d: sp.d, ...(sp.tight ? { tight: true } : {}) } : undefined;
  return { ...s, ...(s.n === 16 ? { kind: 'price' as const } : {}), ...(spot ? { spot } : {}) };
});
