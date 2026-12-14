// Own camera and microphone (spec 10.3), ported from legacy/call.js.
import { de } from '../i18n/de';
import { toast } from '../ui/toast';
import { $, store } from '../ui/util';

export const M = {
  real: null as MediaStream | null,
  /** Tracks to send: real ones or blank placeholders so a connection also works without devices. */
  audio: null as MediaStreamTrack | null,
  video: null as MediaStreamTrack | null,
  self: null as MediaStream | null,
  mic: true,
  cam: true,
  hasV: false,
  hasA: false,
  ctx: null as AudioContext | null,
  bv: null as MediaStreamTrack | null,
  ba: null as MediaStreamTrack | null,
};

/** Called whenever the tracks to send change (the peer connection swaps them with replaceTrack). */
export const deviceHooks: { tracks: (() => void) | null; changed: (() => void) | null } = { tracks: null, changed: null };

export function audioCtx(): AudioContext | null {
  const C = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!M.ctx && C) M.ctx = new C();
  if (M.ctx && M.ctx.state === 'suspended') M.ctx.resume().catch(() => {});
  return M.ctx;
}

function blankVideo(): MediaStreamTrack | null {
  const c = document.createElement('canvas'); c.width = 160; c.height = 120;
  const g = c.getContext('2d');
  const paint = () => { if (g) { g.fillStyle = '#1d1035'; g.fillRect(0, 0, 160, 120); } };
  paint(); setInterval(paint, 1000);
  const s = c.captureStream ? c.captureStream(2) : null;
  return s ? (s.getVideoTracks()[0] ?? null) : null;
}

function blankAudio(): MediaStreamTrack | null {
  const ac = audioCtx(); if (!ac || !ac.createMediaStreamDestination) return null;
  return ac.createMediaStreamDestination().stream.getAudioTracks()[0] ?? null;
}

export function buildSend(): void {
  const vt = M.real?.getVideoTracks()[0] ?? null, at = M.real?.getAudioTracks()[0] ?? null;
  M.hasV = !!vt; M.hasA = !!at;
  if (vt) vt.enabled = M.cam;
  if (at) { at.enabled = M.mic; if ('contentHint' in at) at.contentHint = 'speech'; }
  M.video = vt || M.bv || (M.bv = blankVideo());
  M.audio = at || M.ba || (M.ba = blankAudio());
  M.self = vt ? new MediaStream([vt]) : null;
  const svid = $<HTMLVideoElement>('#svid');
  svid.srcObject = M.self; if (M.self) svid.play().catch(() => {});
  $('#setup .sprev').classList.toggle('on', M.hasV && M.cam);
  for (const t of [vt, at]) if (t) t.addEventListener('ended', () => void lost(t), { once: true });
  if (deviceHooks.tracks) deviceHooks.tracks();
  if (deviceHooks.changed) deviceHooks.changed();
}

export type MediaResult = 'ok' | string;

export async function getMedia(): Promise<MediaResult> {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return 'insecure';
  const camId = store.get('camId', ''), micId = store.get('micId', '');
  const v: MediaTrackConstraints = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30, max: 30 } };
  if (camId) v.deviceId = { ideal: camId }; else v.facingMode = 'user';
  const a: MediaTrackConstraints = { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 };
  if (micId) a.deviceId = { ideal: micId };
  stopReal();
  let s: MediaStream | null = null, err = 'fail';
  // Fallback order as in the prototype: both, audio only, video only.
  for (const c of [{ video: v, audio: a }, { video: false, audio: a }, { video: v, audio: false }]) {
    try { s = await navigator.mediaDevices.getUserMedia(c); break; } catch (e) {
      err = (e as Error).name || 'fail';
      if (err === 'NotAllowedError' || err === 'SecurityError') break;
    }
  }
  M.real = s;
  buildSend();
  if (s) { void fillDevices(); return 'ok'; }
  return err;
}

export function stopReal(): void {
  if (M.real) { M.real.getTracks().forEach(t => t.stop()); M.real = null; }
}

export function mediaError(r: string): string {
  return de.mediaErr[r] ?? (de.mediaErr.fail as string);
}

export async function fillDevices(): Promise<void> {
  try {
    const list = await navigator.mediaDevices.enumerateDevices();
    const fill = (sel: HTMLSelectElement, kind: MediaDeviceKind, cur: string | undefined) => {
      const ds = list.filter(d => d.kind === kind);
      sel.replaceChildren(...ds.map((d, k) => {
        const o = document.createElement('option'); o.value = d.deviceId;
        o.textContent = d.label || (kind === 'videoinput' ? de.setup.cam + ' ' : de.setup.mic + ' ') + (k + 1);
        if (cur && cur === d.deviceId) o.selected = true;
        return o;
      }));
      return ds.length;
    };
    const vt = M.real?.getVideoTracks()[0], at = M.real?.getAudioTracks()[0];
    const n1 = fill($<HTMLSelectElement>('#scam'), 'videoinput', vt?.getSettings().deviceId);
    const n2 = fill($<HTMLSelectElement>('#smic'), 'audioinput', at?.getSettings().deviceId);
    $('#setup .s-dev').hidden = !(n1 > 1 || n2 > 1);
  } catch { /* without a device list */ }
}

/** A device disappeared mid-call (headset unplugged): fall back to the default device (spec 10.3). */
async function lost(t: MediaStreamTrack): Promise<void> {
  if (!M.real || !M.real.getTracks().includes(t)) return;
  const label = t.label || (t.kind === 'video' ? de.setup.cam : de.setup.mic);
  store.set(t.kind === 'video' ? 'camId' : 'micId', '');
  const r = await getMedia();
  const back = t.kind === 'video' ? M.hasV : M.hasA;
  toast(r === 'ok' && back ? de.toast.deviceLost(label) : de.toast.deviceGone(label), 4200);
}

if (navigator.mediaDevices && 'ondevicechange' in navigator.mediaDevices) {
  navigator.mediaDevices.addEventListener('devicechange', () => { if (M.real) void fillDevices(); });
}

$<HTMLSelectElement>('#scam').onchange = e => { store.set('camId', (e.target as HTMLSelectElement).value); void getMedia(); };
$<HTMLSelectElement>('#smic').onchange = e => { store.set('micId', (e.target as HTMLSelectElement).value); void getMedia(); };
