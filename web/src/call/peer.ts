// The media transport (spec 10.2). M1: control plane only, so the peer connection is not built yet;
// the engine is told whether the browser could run media, and pc_* commands are ignored.
import type { Command } from './engine-types';
import type { Shell } from './engine';

let shell: Shell | null = null;

export const peer = {
  supported(): boolean { return typeof RTCPeerConnection !== 'undefined'; },
  bind(s: Shell): void { shell = s; },
  command(_c: Command): void { /* M2 */ },
  tracks(_a: MediaStreamTrack | null, _v: MediaStreamTrack | null): void { /* M2 */ },
  markJoin(_t: number): void { /* M2 */ },
  debug(): unknown { return { bound: !!shell }; },
};
