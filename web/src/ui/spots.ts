// Video spots of the built-in deck (deviation 28): where the other person's video lies on each slide
// during a call. Found by e2e/tools/find-spots.cjs (web/src/ui/spot-detect.ts), then every slide was
// looked at with the spot drawn on it; `hand` marks the ones corrected by hand because the automatic
// result touched text, numbers or a face, or because the slide has no real free area (`tight`, a smaller
// circle where it covers least; the smallest is 150 px on slide 7).
import type { Spot } from './spot-detect';

export const BUILTIN_SPOTS: (Spot & { hand?: true })[] = [
  { x: 1052, y: 244, d: 400 }, // 1 sky right of the headline
  { x: 1760, y: 160, d: 240, tight: true }, // 2 top right, on the header photo
  { x: 1775, y: 815, d: 200, tight: true, hand: true }, // 3 right of the last question (auto touched the first)
  { x: 880, y: 175, d: 220, tight: true, hand: true }, // 4 between headline and visa card (auto covered the steps)
  { x: 1640, y: 250, d: 360, hand: true }, // 5 top right, above the weeks (auto sat between the columns)
  { x: 750, y: 165, d: 200, tight: true, hand: true }, // 6 between headline and the 50 % badge (auto covered a label)
  { x: 1555, y: 112, d: 150, tight: true, hand: true }, // 7 between headline and logo (auto covered a phone)
  { x: 1215, y: 140, d: 180, tight: true, hand: true }, // 8 between headline and "12 Tage" (auto covered 45 AUD/h)
  { x: 790, y: 245, d: 170, tight: true, hand: true }, // 9 sky of the photo (auto covered "Das ist Yannik")
  { x: 1724, y: 188, d: 288 }, // 10 above the guides
  { x: 788, y: 196, d: 304 }, // 11 sky beside the headline
  { x: 1760, y: 860, d: 240, tight: true }, // 12 roadside bottom right
  { x: 1100, y: 236, d: 384 }, // 13 the bright seam between the halves
  { x: 260, y: 540, d: 427 }, // 14 the dark left half
  { x: 1760, y: 430, d: 200, tight: true, hand: true }, // 15 right edge above "Z" (auto covered a card)
  { x: 815, y: 200, d: 230, tight: true, hand: true }, // 16 price slide: beside the headline, clear of card and rows
  { x: 330, y: 395, d: 380, hand: true }, // 17 left, above step 01 (auto touched it)
  { x: 1708, y: 356, d: 336 }, // 18 right part of the list card
  { x: 1380, y: 332, d: 368 }, // 19 sky between headline and logo
];
