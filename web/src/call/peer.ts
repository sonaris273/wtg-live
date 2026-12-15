// The media transport (spec 9.2, 10.1): executes the engine's pc_* commands on one RTCPeerConnection
// and reports state, offers and statistics back. It decides nothing.
//
// m-line layout (fixed, client is the only offerer): 0 microphone, 1 camera, then per receive slot i
// audio (2 + 2i) and video (3 + 2i).
import type { Shell } from './engine';
import type { Command, LayerCtl, LocalStats, SendParams, SlotBinding, Speaker, StatsSample } from './engine-types';

type Attach = (pid: string, stream: MediaStream | null) => void;
type Talking = (pid: string, on: boolean) => void;

interface SlotRx { a: RTCRtpTransceiver; v: RTCRtpTransceiver; stream: MediaStream }

let shell: Shell | null = null;
let pc: RTCPeerConnection | null = null;
let gen = 0;
let tx: { a: RTCRtpTransceiver; v: RTCRtpTransceiver } | null = null;
const slots: SlotRx[] = [];
/** slot -> pid, as the server announced it. */
let slotMap = new Map<number, string>();
let active = false;
let params: SendParams | null = null;
/** Simulcast layers the server wants (spec 9.4 `publish`); null until the first `publish`: all on. */
let published: Map<string, LayerCtl> | null = null;
/** Camera simulcast layers, lowest first (spec 9.4). */
const LAYERS = [
  { rid: 'q', scaleResolutionDownBy: 4, maxBitrate: 150_000, maxFramerate: 15 },
  { rid: 'h', scaleResolutionDownBy: 2, maxBitrate: 500_000, maxFramerate: 30 },
  { rid: 'f', scaleResolutionDownBy: 1, maxBitrate: 1_700_000, maxFramerate: 30 },
] as const;
const layerOf = (rid?: string) => LAYERS.find(l => l.rid === rid);
/** The engine's top uplink step allows every layer at its maximum: then the server's caps apply alone. */
const LAYERS_SUM = LAYERS.reduce((n, l) => n + l.maxBitrate, 0);
/** HD mode (spec 9.4, a call of two): capture 1920x1080, the top layer up to the server's cap, the lower
 * layers scaled further so they keep their 360p and 180p. */
let hd = false;
const HD_SCALE = 1.5;
let local: { audio: MediaStreamTrack | null; video: MediaStreamTrack | null } = { audio: null, video: null };
let statsT = 0;
let joinAt = 0;
let joinMs: number | null = null;
/** When `joined` arrived (admission), to separate the host's decision time from the transport. */
let joinedAt = 0;
let fromJoinedMs: number | null = null;
let joinT = 0;
let talking = new Set<string>();
let onAttach: Attach = () => {};
let onTalking: Talking = () => {};
const counters = { offers: 0, answers: 0, failures: 0, creates: 0 };

const browser = (() => {
  const u = navigator.userAgent;
  return /Edg\//.test(u) ? 'edge' : /Firefox\//.test(u) ? 'firefox' : /Chrome\//.test(u) ? 'chrome' : /Safari\//.test(u) ? 'safari' : 'other';
})();

function input(i: Parameters<Shell['handle']>[0]): void { shell?.handle(i); }

function create(iceServers: RTCIceServer[], simulcast: boolean): void {
  close();
  published = null;
  setHd(false);
  counters.creates++;
  const p = new RTCPeerConnection({ iceServers, bundlePolicy: 'max-bundle', rtcpMuxPolicy: 'require' });
  pc = p;
  const enc = (bitrate?: number): RTCRtpEncodingParameters => {
    const e: RTCRtpEncodingParameters & { networkPriority?: string } = { active };
    if (bitrate) e.maxBitrate = bitrate;
    return e;
  };
  const a = p.addTransceiver(local.audio ?? 'audio', { direction: 'sendonly', sendEncodings: [{ ...enc(), priority: 'high', networkPriority: 'high' } as RTCRtpEncodingParameters] });
  const v = addCamera(p, simulcast ? LAYERS.map(l => ({ ...enc(l.maxBitrate), ...l, scalabilityMode: 'L1T3' })) : [enc()]);
  tx = { a, v };
  // The microphone sends RED (Opus with the previous frame as redundancy) when the server accepts it, so
  // uplink losses are recovered before the SFU (spec 9.3); receive slots keep Opus first.
  preferCodecs(a, 'audio', ['audio/red', 'audio/opus']);
  preferCodecs(v, 'video', ['video/VP8']);
  p.onconnectionstatechange = () => { if (pc === p) input({ type: 'pc_state', state: p.connectionState }); };
  clearInterval(statsT);
  statsT = window.setInterval(() => void sample(), 1000);
}

/** The camera transceiver; without temporal-layer support the layers are sent without `scalabilityMode`. */
function addCamera(p: RTCPeerConnection, encodings: RTCRtpEncodingParameters[]): RTCRtpTransceiver {
  try {
    return p.addTransceiver(local.video ?? 'video', { direction: 'sendonly', sendEncodings: encodings });
  } catch (e) {
    console.warn('[peer] camera encodings', e);
    const plain = encodings.map(({ scalabilityMode: _s, ...rest }: RTCRtpEncodingParameters & { scalabilityMode?: string }) => rest);
    return p.addTransceiver(local.video ?? 'video', { direction: 'sendonly', sendEncodings: plain });
  }
}

function preferCodecs(t: RTCRtpTransceiver, kind: 'audio' | 'video', order: string[]): void {
  try {
    const caps = RTCRtpReceiver.getCapabilities?.(kind)?.codecs ?? RTCRtpSender.getCapabilities?.(kind)?.codecs;
    if (!caps || !t.setCodecPreferences) return;
    const first = order.flatMap(m => caps.filter(c => c.mimeType === m));
    const rest = caps.filter(c => !order.includes(c.mimeType) && /rtx|red|ulpfec/i.test(c.mimeType));
    if (first.length) t.setCodecPreferences([...first, ...rest]);
  } catch { /* browser default order */ }
}

function ensureSlots(n: number): void {
  const p = pc; if (!p) return;
  while (slots.length < n) {
    const a = p.addTransceiver('audio', { direction: 'recvonly' });
    const v = p.addTransceiver('video', { direction: 'recvonly' });
    preferCodecs(a, 'audio', ['audio/opus']);
    preferCodecs(v, 'video', ['video/VP8']);
    // Render video as soon as it is decodable (spec 11.2).
    try { (v.receiver as RTCRtpReceiver & { jitterBufferTarget?: number }).jitterBufferTarget = 0; } catch { /* unsupported */ }
    slots.push({ a, v, stream: new MediaStream([a.receiver.track, v.receiver.track]) });
  }
}

async function offer(g: number, iceRestart: boolean, n: number): Promise<void> {
  const p = pc; if (!p) return;
  gen = g;
  ensureSlots(n);
  try {
    const o = await p.createOffer({ iceRestart });
    if (pc !== p || gen !== g) return;
    await p.setLocalDescription(o);
    if (pc !== p || gen !== g) return;
    counters.offers++;
    input({ type: 'offer_ready', gen: g, sdp: p.localDescription?.sdp ?? o.sdp ?? '' });
  } catch (e) {
    counters.failures++;
    console.warn('[peer] offer failed', e);
    if (pc === p) input({ type: 'negotiation_failed', gen: g });
  }
}

async function answer(sdp: string, g: number): Promise<void> {
  const p = pc; if (!p || g !== gen) return;
  try {
    await p.setRemoteDescription({ type: 'answer', sdp });
    counters.answers++;
    applyParams();
    rebindAll();
  } catch (e) {
    counters.failures++;
    console.warn('[peer] answer failed', e);
    if (pc === p) input({ type: 'negotiation_failed', gen: g });
  }
}

function close(): void {
  clearInterval(statsT);
  const p = pc; pc = null; tx = null;
  slots.length = 0;
  for (const pid of new Set(slotMap.values())) onAttach(pid, null);
  slotMap = new Map();
  prev = null;
  if (p) { p.onconnectionstatechange = null; try { p.close(); } catch { /* closed */ } }
}

/** Pending parameter changes per sender, applied one after another. */
const encQueue = new WeakMap<RTCRtpSender, Promise<void>>();

/**
 * Changes a sender's encodings. Calls are chained per sender: Chrome invalidates the parameters of a
 * `getParameters()` once any `setParameters()` completes, so two overlapping changes made the second fail
 * with "getParameters() has never been called on this sender". Each step reads fresh parameters.
 */
function setEnc(t: RTCRtpTransceiver | undefined, f: (e: RTCRtpEncodingParameters) => void): Promise<void> {
  if (!t) return Promise.resolve();
  const s = t.sender;
  const next = (encQueue.get(s) ?? Promise.resolve()).then(async () => {
    const prm = s.getParameters();
    if (!prm.encodings || !prm.encodings.length) return;
    for (const e of prm.encodings) f(e);
    try { await s.setParameters(prm); } catch (e) { console.warn('[peer] setParameters', e); }
  });
  encQueue.set(s, next);
  return next;
}

function applyParams(): void {
  void setEnc(tx?.a, e => { e.active = active; if (params) e.maxBitrate = params.audioBitrate; });
  void setEnc(tx?.v, e => {
    // A simulcast layer is on only if the server needs it; the engine's caps apply to every layer.
    const layer = layerOf(e.rid), want = e.rid ? published?.get(e.rid) : undefined;
    e.active = active && (params ? params.video : true) && (want ? want.active : true);
    if (layer) e.scaleResolutionDownBy = layer.scaleResolutionDownBy === 1 ? 1 : layer.scaleResolutionDownBy * (hd ? HD_SCALE : 1);
    const cap = want?.maxBitrate || layer?.maxBitrate;
    if (params) {
      // In HD mode the top layer's cap (3 Mbit/s) is above the engine's top step, which only means
      // "unconstrained"; any lower step still caps it.
      const free = hd && params.maxBitrate >= LAYERS_SUM;
      e.maxBitrate = cap ? (free ? cap : Math.min(cap, params.maxBitrate)) : params.maxBitrate;
      e.maxFramerate = Math.min(params.maxFps, layer?.maxFramerate ?? params.maxFps);
    }
    // Test hook for the HD frame-rate guard (e2e): a top layer that cannot keep its frame rate in HD.
    const slowHd = (window as unknown as { __wtgTestHdFps?: number }).__wtgTestHdFps;
    if (hd && slowHd && layer?.scaleResolutionDownBy === 1) e.maxFramerate = slowHd;
  });
}

/** Re-announces every slot's stream (after a new answer or a new map). */
function rebindAll(): void {
  for (const [slot, pid] of slotMap) { const s = slots[slot]; if (s) onAttach(pid, s.stream); }
}

function setSlots(map: SlotBinding[]): void {
  const next = new Map<number, string>(map.map(b => [b.slot, b.pid]));
  const gone = new Set(slotMap.values());
  for (const pid of next.values()) gone.delete(pid);
  slotMap = next;
  for (const pid of gone) onAttach(pid, null);
  rebindAll();
}

function speakers(list: Speaker[]): void {
  const now = new Set(list.filter(s => s.level >= 30).map(s => s.pid));
  for (const pid of talking) if (!now.has(pid)) onTalking(pid, false);
  for (const pid of now) if (!talking.has(pid)) onTalking(pid, true);
  talking = now;
}

/* ---------- Statistics: one sample per second for the engine's quality controller (spec 11.4) ---------- */
interface Prev { t: number; m: Map<string, Record<string, number>> }
let prev: Prev | null = null;
async function sample(): Promise<void> {
  const p = pc; if (!p || p.connectionState === 'closed') return;
  let rep: RTCStatsReport;
  try { rep = await p.getStats(); } catch { return; }
  const t = performance.now(), cur = new Map<string, Record<string, number>>();
  const s: StatsSample = {
    rtt: null, lossUp: null, lossDown: null, jitter: null, kbpsUp: null, kbpsDown: null, availOut: null, fpsDown: null,
    freezes: null, concealed: null, cand: null, relay: null, qlr: null, jbAudio: null, gradeUp: null, gradeDown: null,
    browser, joinMs: null,
  };
  const d = (id: string, k: string, v: number | undefined): number => {
    const x = prev?.m.get(id)?.[k];
    let o = cur.get(id); if (!o) { o = {}; cur.set(id, o); }
    o[k] = v ?? 0;
    return x === undefined || v === undefined ? 0 : v - x;
  };
  let sent = 0, recv = 0, lost = 0, got = 0, frames = 0, freezes = 0, conc = 0, total = 0, jit: number[] = [], lossUp: number[] = [];
  let jbd = 0, jbe = 0;
  const byId = new Map<string, Record<string, unknown>>();
  rep.forEach(r => byId.set(r.id, r as Record<string, unknown>));
  rep.forEach(raw => {
    const r = raw as Record<string, unknown> & { type: string; id: string; kind?: string };
    const n = (k: string) => (typeof r[k] === 'number' ? r[k] as number : undefined);
    if (r.type === 'candidate-pair' && (r.nominated || r.selected) && r.state === 'succeeded') {
      if (n('currentRoundTripTime') !== undefined) s.rtt = Math.round((n('currentRoundTripTime') as number) * 1000);
      if (n('availableOutgoingBitrate') !== undefined) s.availOut = Math.round((n('availableOutgoingBitrate') as number) / 1000);
      const lc = byId.get(r.localCandidateId as string);
      if (lc) { s.cand = (lc.candidateType as string) ?? null; s.relay = (lc.relayProtocol as string) ?? null; }
    } else if (r.type === 'outbound-rtp') {
      sent += d(r.id, 'b', n('bytesSent'));
      if (r.kind === 'video' && typeof r.qualityLimitationReason === 'string') s.qlr = r.qualityLimitationReason;
    } else if (r.type === 'remote-inbound-rtp') {
      // Only reports that arrived in this second: a paused simulcast layer keeps its last report forever.
      const fresh = d(r.id, 'rr', n('roundTripTimeMeasurements')) > 0;
      if (fresh && n('fractionLost') !== undefined) lossUp.push(n('fractionLost') as number);
    } else if (r.type === 'inbound-rtp') {
      recv += d(r.id, 'b', n('bytesReceived'));
      lost += Math.max(0, d(r.id, 'l', n('packetsLost')));
      got += d(r.id, 'p', n('packetsReceived'));
      if (r.kind === 'video') { frames += d(r.id, 'f', n('framesDecoded')); freezes += d(r.id, 'z', n('freezeCount')); }
      if (r.kind === 'audio') {
        conc += d(r.id, 'c', n('concealedSamples')); total += d(r.id, 't', n('totalSamplesReceived'));
        jbd += d(r.id, 'jd', n('jitterBufferDelay')); jbe += d(r.id, 'je', n('jitterBufferEmittedCount'));
        if (n('jitter') !== undefined && (n('packetsReceived') ?? 0) > 0) jit.push((n('jitter') as number) * 1000);
      }
    }
  });
  const dt = prev ? (t - prev.t) / 1000 : 0;
  prev = { t, m: cur };
  if (!dt) return;
  s.kbpsUp = Math.round(sent * 8 / dt / 1000);
  s.kbpsDown = Math.round(recv * 8 / dt / 1000);
  s.lossDown = got + lost > 0 ? lost / (got + lost) : null;
  s.lossUp = lossUp.length ? Math.max(...lossUp) : null;
  s.jitter = jit.length ? jit.reduce((a, b) => a + b, 0) / jit.length : null;
  s.fpsDown = frames / dt;
  s.freezes = freezes;
  s.concealed = total > 0 ? conc / total : null;
  s.jbAudio = jbe > 0 ? (jbd / jbe) * 1000 : null;
  const l: LocalStats = { concealed1s: s.concealed, lossDown1s: s.lossDown, lossUp1s: s.lossUp };
  last = s;
  input({ type: 'stats', s, local: l });
}
let last: StatsSample | null = null;

/** Join time: from "Jetzt beitreten" to the first remote audio with energy (spec 3.3). */
function watchFirstAudio(): void {
  clearInterval(joinT);
  if (joinMs !== null || !joinAt) return;
  const t0 = performance.now();
  joinT = window.setInterval(async () => {
    const p = pc;
    if (!p || performance.now() - t0 > 30000) { clearInterval(joinT); return; }
    const rep = await p.getStats().catch(() => null);
    let heard = false;
    rep?.forEach(r => {
      const x = r as { type: string; kind?: string; totalAudioEnergy?: number; packetsReceived?: number };
      if (x.type === 'inbound-rtp' && x.kind === 'audio' && (x.packetsReceived ?? 0) > 0 && (x.totalAudioEnergy ?? 0) > 0) heard = true;
    });
    if (heard && joinMs === null) {
      joinMs = Math.round(performance.now() - joinAt);
      fromJoinedMs = Math.round(performance.now() - joinedAt);
      clearInterval(joinT);
      input({ type: 'first_audio', ms: joinMs });
    }
  }, 20);
}

export const peer = {
  supported(): boolean { return typeof RTCPeerConnection !== 'undefined'; },
  bind(s: Shell, attach?: Attach, talk?: Talking): void {
    shell = s;
    if (attach) onAttach = attach;
    if (talk) onTalking = talk;
  },
  command(c: Command): void {
    switch (c.cmd) {
      case 'pc_create': create(c.iceServers.map(i => ({ urls: i.urls, username: i.username ?? undefined, credential: i.credential ?? undefined })), c.simulcast); break;
      case 'pc_offer': void offer(c.gen, c.iceRestart, c.slots); break;
      case 'pc_answer': void answer(c.sdp, c.gen); break;
      case 'pc_close': close(); break;
      case 'pc_send_active': active = c.active; applyParams(); break;
      case 'pc_send_params': params = c.params; applyParams(); break;
      case 'pc_jitter_target':
        for (const s of slots) { try { (s.a.receiver as RTCRtpReceiver & { jitterBufferTarget?: number }).jitterBufferTarget = c.ms; } catch { /* unsupported */ } }
        break;
      case 'pc_publish': publish(c.layers, c.hd); break;
      case 'slots': setSlots(c.map); break;
      case 'speakers': speakers(c.list); break;
      default: break;
    }
  },
  /** New own tracks (device switch, blank placeholder): swapped without renegotiation (spec 10.3). */
  tracks(audio: MediaStreamTrack | null, video: MediaStreamTrack | null): void {
    local = { audio, video };
    if (hd) void capture(video);
    if (tx) {
      void tx.a.sender.replaceTrack(audio).catch(() => {});
      void tx.v.sender.replaceTrack(video).catch(() => {});
    }
  },
  markJoin(t: number): void { if (!joinAt) { joinAt = t; joinedAt = performance.now(); watchFirstAudio(); } },
  streamOf(pid: string): MediaStream | null {
    for (const [slot, p] of slotMap) if (p === pid) return slots[slot]?.stream ?? null;
    return null;
  },
  debug(): unknown {
    return {
      state: pc?.connectionState ?? 'none', gen, hd, capture: local.video ? [local.video.getSettings().width, local.video.getSettings().height, local.video.readyState, local.video === tx?.v.sender.track] : null, slots: slots.length, published: published ? [...published.values()] : null, mids: slots.map(x => [x.a.mid, x.v.mid]), map: [...slotMap.entries()], active, joinMs, fromJoinedMs,
      counters: { ...counters }, last,
    };
  },
  /** The latest one-second statistics sample and the transport state (green-room check). */
  latest(): { state: string; s: StatsSample | null } {
    return { state: pc?.connectionState ?? 'none', s: last };
  },
  /** For tests: the raw statistics of the current transport. */
  async stats(): Promise<unknown[]> {
    const out: unknown[] = [];
    (await pc?.getStats())?.forEach(r => out.push(r));
    return out;
  },
};

/** The server's simulcast layer choice (spec 9.4): unused layers pause, the uplink goes to the rest. */
function publish(layers: LayerCtl[], on: boolean): void {
  published = new Map(layers.map(l => [l.rid, l]));
  setHd(on);
  applyParams();
}

/** Switches the camera's capture between 1080p (HD mode) and 720p. */
function setHd(on: boolean): void {
  if (on === hd) return;
  hd = on;
  void capture(local.video);
}

async function capture(t: MediaStreamTrack | null): Promise<void> {
  if (!t || t.kind !== 'video' || !(t.getSettings().deviceId)) return;
  const [w, h] = hd ? [1920, 1080] : [1280, 720];
  try { await t.applyConstraints({ ...t.getConstraints(), width: { ideal: w }, height: { ideal: h } }); } catch (e) { console.warn('[peer] hd capture', e); }
}
