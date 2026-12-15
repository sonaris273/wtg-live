// Presentation state and the hooks the call layer plugs into (ported from legacy/app.js).
import { $, $$, store } from './util';

export type Mode = 'deck' | 'f2f';
export interface ChangeEvent { i: number; mode: Mode; how?: string }
export interface AppState {
  i: number; at: number; mode: Mode; busy: boolean; cam: boolean; typed: string; queue: number | null;
  call: boolean; guest: boolean;
}

export const S: AppState = { i: 0, at: 0, mode: 'deck', busy: false, cam: store.get('cam', false), typed: '', queue: null, call: false, guest: false };

// Connection points for the video call: report changes, report idle, mic/camera, boot override.
export const hooks: {
  change: ((st: ChangeEvent) => void) | null;
  idle: (() => void) | null;
  cam: (() => void) | null;
  camOn: (() => boolean) | null;
  mic: (() => void) | null;
  boot: (() => boolean) | null;
  key: ((e: KeyboardEvent) => boolean) | null;
  /** In a call: seconds since slide `i` began on the call's shared clock (synced slide video), else null. */
  videoClock: ((i: number) => number | null) | null;
  /** Presenter: the offer price changed (computed figures only; deviation 26). */
  price: ((p: import('../offer/formula').PriceFigures) => void) | null;
} = { change: null, idle: null, cam: null, camOn: null, mic: null, boot: null, key: null, videoClock: null, price: null };

export const emit = (st: ChangeEvent): void => { if (hooks.change) hooks.change(st); };
export const idle = (): void => { if (hooks.idle) setTimeout(hooks.idle, 0); };

export const el = {
  deck: $('#deck'), stage: $('#stage'), f2f: $('#f2f'), world: $('#f2f .world'),
  veil: $('#veil'), rim: $('#rim'), fx: $('#fx'),
  lockup: $('#fx .lockup'), pin: $('#fx .pin'), word: $('#fx .word'),
  glow: $('#fx .glow'), rays: $('#fx .rays'), shadow: $('#fx .shadow'), rings: $$('#fx .rings i'),
  canvas: $<HTMLCanvasElement>('#fx .sparks'),
};
