// The built-in deck (compiled in from deck-data.ts): the default and the fallback (deviation 27).
import { DECK as BUILTIN_DATA } from './deck-data';
import type { Slide } from './types';

export const BUILTIN_ID = 'builtin';
/** The built-in deck; slide 16 is the live price slide. */
export const BUILTIN: Slide[] = BUILTIN_DATA.map(s => (s.n === 16 ? { ...s, kind: 'price' as const } : { ...s }));
