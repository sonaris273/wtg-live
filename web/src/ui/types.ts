export interface Crop { x: number; y: number; w: number; h: number }
export interface ImgLayer { type: 'img'; src: string; x: number; y: number; w: number; h: number; crop: Crop }
export interface VideoLayer {
  type: 'video'; src: string; poster: string; x: number; y: number; w: number; h: number; crop: Crop;
  radius: number; rot?: number; shadow?: unknown;
}
export type Layer = ImgLayer | VideoLayer;
/** How an uploaded slide was cut from its original (deviation 27), so the crop can be changed later. */
export interface Edit { orig: string; mode: 'fill' | 'fit'; zoom: number; cx: number; cy: number }
/** `n` is the 1-based position in the deck; `kind: 'price'` marks the live price slide. */
export interface Slide { n: number; title: string; layers: Layer[]; kind?: 'price'; edit?: Edit }
