// The generated vector logo (see scripts/gen-data.mjs). The raster plate inside the pin is a
// separate image file so it does not weigh on the JavaScript bundle.
import plateUrl from '../assets/logo-plate.webp';
import { LOGO_META, MASK_URL, PIN_SVG, WORD_SVG } from './logo-data';

export const LOGO = LOGO_META;
export const maskURL = MASK_URL;
export const wordSVG = WORD_SVG;
export const plateURL: string = plateUrl;
export const makePin = (p: string): string => PIN_SVG.replace(/§/g, p + '-').replace('{PLATE}', plateUrl);

/** Resolves when the plate image is decoded, so the first logo frame is complete. */
export function plateReady(): Promise<void> {
  const img = new Image(); img.src = plateUrl;
  return img.decode().catch(() => undefined);
}
