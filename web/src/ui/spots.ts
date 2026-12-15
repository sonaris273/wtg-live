// Video spots of the built-in deck (deviation 28): where the other person's video lies on each slide
// during a call. First found by e2e/tools/find-spots.cjs (web/src/ui/spot-detect.ts); then every slide was
// looked at with a measuring grid and the spot set by hand for symmetry (owner, 2026-12-15): centred between
// the two things it sits between, the same distance to the top as to the side, tops on a line with the
// logo, a card or the headline. `tight` marks slides with no real free area (a smaller circle where it
// covers least; the smallest is 150 px on slide 7).
import type { Spot } from './spot-detect';

export const BUILTIN_SPOTS: (Spot & { hand?: true })[] = [
  { x: 1150, y: 250, d: 380, hand: true }, // 1 sky: same gap to the headline (left) as to the logo (right), clear of the board
  { x: 1678, y: 242, d: 400, hand: true }, // 2 header photo, right of the text: 42 px to its top, bottom and the right edge (owner: larger, fixed)
  { x: 1760, y: 822, d: 190, tight: true, hand: true }, // 3 right of the last question: 65 px to it and to the right edge
  { x: 879, y: 157, d: 210, tight: true, hand: true }, // 4 halfway between the headline and the visa card, on the headline's centre line
  { x: 1670, y: 250, d: 360, hand: true }, // 5 top right: 70 px to the top and to the right edge
  { x: 757, y: 178, d: 190, tight: true, hand: true }, // 6 halfway between the headline and the 50 % badge, on the headline's centre line
  { x: 1552, y: 110, d: 150, tight: true, hand: true }, // 7 halfway between the headline and the logo, top on a line with the logo
  { x: 1217, y: 128, d: 170, tight: true, hand: true }, // 8 halfway between the headline and "12 Tage", above the day scale
  { x: 762, y: 275, d: 160, tight: true, hand: true }, // 9 sky of the photo, centred under "Mitten im Outback"
  { x: 1735, y: 185, d: 270, hand: true }, // 10 top right above the guides: 50 px to the top and to the right edge
  { x: 908, y: 190, d: 260, hand: true }, // 11 sky: same gap to the headline as to the profile card, above the dancer
  { x: 1255, y: 288, d: 270, hand: true }, // 12 sky, centred above the Landcruiser, between the route and the phone (owner: fixed)
  { x: 885, y: 260, d: 430, hand: true }, // 13 on the seam, centred between the two numbers, top on a line with the badges (owner)
  { x: 960, y: 198, d: 300, hand: true }, // 14 on the seam, centred above the icon column, top on a line with the badges (owner)
  { x: 1782, y: 448, d: 200, tight: true, hand: true }, // 15 centred above "Z", halfway between the cards and "Z"
  { x: 816, y: 238, d: 230, tight: true, hand: true }, // 16 price slide: halfway between headline and card, top on a line with the card
  { x: 293, y: 398, d: 360, hand: true }, // 17 centred above step 01, between it and the headline
  { x: 1270, y: 155, d: 230, hand: true }, // 18 halfway between the headline and the logo, on their line (clear of the list card)
  { x: 1360, y: 325, d: 330, hand: true }, // 19 sky: 25 px to the headline and to the logo, above the horizon
];
