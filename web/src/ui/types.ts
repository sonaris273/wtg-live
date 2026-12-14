export interface Crop { x: number; y: number; w: number; h: number }
export interface ImgLayer { type: 'img'; src: string; x: number; y: number; w: number; h: number; crop: Crop }
export interface VideoLayer {
  type: 'video'; src: string; poster: string; x: number; y: number; w: number; h: number; crop: Crop;
  radius: number; rot?: number; shadow?: unknown;
}
export type Layer = ImgLayer | VideoLayer;
export interface Slide { n: number; title: string; layers: Layer[] }
