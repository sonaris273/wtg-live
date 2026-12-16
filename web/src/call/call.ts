// The call layer (spec 10.1, 10.5): views ported from legacy/call.js, driven by the engine.
// The prototype's PeerJS logic is gone: the engine decides, this module shows and reports.
import { de } from '../i18n/de';
import type { AppApi } from '../ui/app';
import type { Mode } from '../ui/state';
import { toast } from '../ui/toast';
import { $, $$, mk, session, store } from '../ui/util';
import { audioCtx, buildSend, deviceHooks, getMedia, M, mediaError, nsState, stopReal } from './devices';
import { loadEngine, Shell } from './engine';
import type { Banner, Command, KnockCard, Member, QualityRow, View } from './engine-types';
import { peer } from './peer';
import * as Over from './over';
import { computePrice, defaultInput, type PriceFigures } from '../offer/formula';
import { setPrice } from '../offer/slide';
import { DECK_ID } from '../ui/deck';

const BUILD = (import.meta.env.VITE_BUILD as string | undefined) ?? 'dev';
// eslint-disable-next-line no-control-regex
const nameOk = (v: unknown): string => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40);

/* ---------- Who am I, which room ---------- */
const path = /^\/r\/([a-z0-9-]{12,20})\/?$/i.exec(location.pathname);
export const ROLE: 'host' | 'guest' = path ? 'guest' : 'host';
interface HostInfo { token: string; room: string; display: string }
const hostInfo = (): HostInfo | null => {
  const h = store.get<HostInfo | null>('host', null);
  return h && typeof h.token === 'string' && typeof h.room === 'string' ? h : null;
};
let room = ROLE === 'guest' ? (path?.[1] ?? '').toLowerCase().replace(/-/g, '') : (hostInfo()?.room ?? '');
const display = (r: string) => (r.length === 12 ? `${r.slice(0, 4)}-${r.slice(4, 8)}-${r.slice(8)}` : r);
const guestLink = () => `${location.origin}/r/${display(room)}`;
const myName = () => nameOk(store.get('name', '')) || (ROLE === 'host' ? de.call.defaultHost : de.call.defaultGuest);
const wsUrl = () => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;

/* ---------- Elements ---------- */
const setup = $('#setup'), sState = $('.s-state', setup), sGo = $<HTMLButtonElement>('#sgo');
const sAllow = $<HTMLButtonElement>('#sallow'), sAlt = $<HTMLButtonElement>('#salt'), sCode = $('.s-code', setup);
const cams = $('#f2f .cams'), rail = $('#people'), knockEl = $('#knock'), bar = $('#callbar');
const bMic = $('#b-mic'), bCall = $('#b-call'), bannerEl = $('#banner'), overlay = $('#overlay');
const body = document.body;
/** A message set by this module (not by the engine view) stays until the next engine message. */
let localState = false;
const setState = (msg: string, local = false) => { sState.textContent = msg || ''; localState = local && !!msg; };

let A: AppApi;
let shell: Shell | null = null;
let V: View | null = null;
let enteredCall = false;
let pendingEnter = false;
let joinAt = 0;
/** The host clicked "Call starten" on this page (as opposed to returning after a reload). */
let startedHere = false;
/** Presenter: the last offer price from the panel (re-sent to every new engine). */
let lastPrice: PriceFigures | null = null;

/* ---------- People: big cards in Face to Face, circles over the slides (over.ts, deviation 28) ---------- */
interface Person {
  id: string; name: string; self: boolean; host: boolean; mic: boolean; cam: boolean;
  card: HTMLElement; bub: HTMLElement; audio?: HTMLAudioElement; stream: MediaStream | null;
}
const people = new Map<string, Person>();
const MUT = '<svg viewBox="0 0 24 24"><rect x="9" y="3.5" width="6" height="11" rx="3"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v2.5M4 4l16 16"/></svg>';
function addPerson(id: string, name: string, self: boolean): Person {
  const have = people.get(id);
  if (have) return have;
  const card = mk(`<figure class="pc${self ? ' me' : ''}"><video muted playsinline autoplay></video><div class="av"><span></span></div>` +
    `<div class="vpause"></div><figcaption><i class="mut"></i><span class="nm"></span></figcaption></figure>`);
  const bub = mk(`<div class="pb${self ? ' me' : ''}"><video muted playsinline autoplay></video><div class="av"><span></span></div>` +
    `<span class="nm"></span><i class="mut"></i></div>`);
  for (const el of [card, bub]) { const m = $('.mut', el); m.innerHTML = MUT; m.title = de.call.micOffTitle; }
  $('.vpause', card).textContent = de.call.videoPaused;
  card.dataset.pid = id; bub.dataset.pid = id;
  const p: Person = { id, name: '', self, host: false, mic: true, cam: true, card, bub, stream: null };
  bub.style.viewTransitionName = 'wtg-pb-' + id.replace(/[^a-z0-9]/gi, '');
  if (!self) {
    p.audio = document.createElement('audio'); p.audio.autoplay = true; p.audio.setAttribute('playsinline', '');
    p.audio.dataset.pid = id; body.appendChild(p.audio);
  }
  const meC = $('.pc.me', cams), meB = $('.pb.me', rail);
  if (self || !meC) { cams.appendChild(card); rail.appendChild(bub); } else { cams.insertBefore(card, meC); rail.insertBefore(bub, meB); }
  people.set(id, p);
  setName(p, name);
  // The own picture comes from the local camera (a person added by a later roster update needs it too).
  attach(id, self ? M.self : peer.streamOf(id));
  paint(p); layout();
  return p;
}
function setName(p: Person, name: string): void {
  name = nameOk(name); if (!name || name === p.name) return;
  p.name = name;
  const shown = p.self ? de.call.you(name) : name;
  for (const el of [p.card, p.bub]) { $('.nm', el).textContent = shown; $('.av span', el).textContent = name.charAt(0).toUpperCase(); }
}
function paint(p: Person): void {
  const cam = p.self ? M.cam && M.hasV : p.cam && !!p.stream, mic = p.self ? M.mic && M.hasA : p.mic;
  for (const el of [p.card, p.bub]) { el.classList.toggle('camoff', !cam); el.classList.toggle('micoff', !mic); }
}
/** Shows a participant's media (called by the transport, M2). */
export function attach(id: string, stream: MediaStream | null): void {
  const p = people.get(id); if (!p) return;
  p.stream = stream;
  const vstream = stream && stream.getVideoTracks().length ? new MediaStream(stream.getVideoTracks()) : null;
  for (const v of [$<HTMLVideoElement>('video', p.card), $<HTMLVideoElement>('video', p.bub)]) {
    const want = p.self ? stream : vstream;
    if (v.srcObject !== want) v.srcObject = want;
    if (want) v.play().catch(() => {});
  }
  if (p.audio) {
    if (p.audio.srcObject !== stream) p.audio.srcObject = stream;
    if (stream) p.audio.play().catch(needSound);
  }
  paint(p);
}
export function setTalking(id: string, on: boolean): void {
  const p = people.get(id); if (!p) return;
  p.card.classList.toggle('talk', on); p.bub.classList.toggle('talk', on);
  if (on && !p.self) Over.spoke(id);
}
function removePerson(id: string): void {
  const p = people.get(id); if (!p) return;
  people.delete(id);
  p.card.remove(); p.bub.remove();
  if (p.audio) { p.audio.srcObject = null; p.audio.remove(); }
  layout();
}
function refreshSelf(): void {
  const me = V?.pid; const p = me ? people.get(me) : undefined;
  if (p) { attach(p.id, M.self); paint(p); }
  updateButtons(); A.ui(); Over.render();
}
const remotes = () => [...people.values()].filter(p => !p.self);
/** Largest tiles that fit (prototype algorithm). */
function layout(): void {
  const waiting = ROLE === 'host' && A.S.call && !remotes().length;
  let w = $('.pc.wait', cams);
  if (waiting && !w) {
    w = mk('<figure class="pc wait"><div><span class="ring"></span><p></p><button class="pill"></button></div></figure>');
    $('p', w).textContent = de.call.waitGuest;
    const b = $<HTMLButtonElement>('button', w); b.textContent = de.call.copyGuestLink; b.onclick = copyLink;
    cams.insertBefore(w, $('.pc.me', cams));
  } else if (!waiting && w) w.remove();
  const n = cams.children.length;
  if (n) {
    const W = cams.clientWidth, H = cams.clientHeight, g = Math.min(innerWidth, innerHeight) * .025;
    let bw = 0, bh = 0;
    for (const ar of [1, 4 / 3, 16 / 10]) for (let c = 1; c <= n; c++) {
      const r = Math.ceil(n / c);
      const tw = Math.min((W - g * (c - 1)) / c, ((H - g * (r - 1)) / r) * ar);
      if (tw * tw / ar > bw * bh) { bw = tw; bh = tw / ar; }
    }
    cams.style.setProperty('--tw', Math.max(0, Math.floor(bw) - 1) + 'px');
    cams.style.setProperty('--th', Math.max(0, Math.floor(bh) - 1) + 'px');
    cams.style.gap = Math.floor(g) + 'px';
  }
  Over.render();
  reportLayout();
}
addEventListener('resize', layout);

/** Rendered tile sizes in device pixels drive the server's layer choice (spec 9.4). */
let layoutT = 0;
function reportLayout(): void {
  clearTimeout(layoutT);
  layoutT = window.setTimeout(() => {
    if (!shell || !A.S.call) return;
    const dpr = devicePixelRatio || 1;
    const tiles = remotes().map(p => {
      // Over the slides the circle's target size (not a size in the middle of a glide).
      const d = A.S.mode === 'f2f' ? null : Over.size(p.id);
      const r = p.card.getBoundingClientRect();
      const [w, h] = d === null ? [r.width, r.height] : [d, d];
      return { pid: p.id, w: Math.round(w * dpr), h: Math.round(h * dpr) };
    });
    shell.handle({ type: 'layout', tiles });
  }, 150);
}

/** The own talking ring comes from a local analyser (remote rings come from the server's `speakers`). */
let meter: { track: MediaStreamTrack; an: AnalyserNode; buf: Float32Array<ArrayBuffer> } | null = null;
let selfTalk = false;
function selfLevel(): void {
  const me = V?.pid; const tr = M.real?.getAudioTracks()[0];
  if (!A.S.call || !me || !tr || !M.mic) { if (selfTalk && me) setTalking(me, false); selfTalk = false; return; }
  if (!meter || meter.track !== tr) {
    const ac = audioCtx(); if (!ac) return;
    const an = ac.createAnalyser(); an.fftSize = 512;
    ac.createMediaStreamSource(new MediaStream([tr])).connect(an);
    meter = { track: tr, an, buf: new Float32Array(new ArrayBuffer(512 * 4)) };
  }
  meter.an.getFloatTimeDomainData(meter.buf);
  let sum = 0; for (const x of meter.buf) sum += x * x;
  const on = Math.sqrt(sum / meter.buf.length) > 0.02;
  if (on !== selfTalk) { selfTalk = on; setTalking(me, on); }
}
setInterval(selfLevel, 150);

/* ---------- Sound (when the browser plays only after a tap) ---------- */
let soundCard: HTMLElement | null = null;
function needSound(): void {
  if (soundCard) return;
  soundCard = mk('<div class="kn"><p><b></b><br><span></span></p><button class="yes"></button></div>');
  $('b', soundCard).textContent = de.call.soundTitle; $('p span', soundCard).textContent = de.call.soundSub;
  const b = $<HTMLButtonElement>('button', soundCard); b.textContent = de.call.soundBtn;
  b.onclick = () => {
    audioCtx(); for (const p of people.values()) if (p.audio) p.audio.play().catch(() => {});
    soundCard?.remove(); soundCard = null;
  };
  knockEl.appendChild(soundCard);
}

/* ---------- Knock cards (host) ---------- */
function syncKnocks(list: KnockCard[]): void {
  const want = new Set(list.map(k => k.pid));
  const cards = $$<HTMLElement>('.kn[data-id]', knockEl);
  cards.forEach(el => { if (!want.has(el.dataset.id as string)) el.remove(); });
  const have = new Set(cards.map(el => el.dataset.id));
  for (const k of list) {
    if (have.has(k.pid)) continue;
    const el = mk('<div class="kn"><span class="kav"></span><p><b></b> <span></span></p><button class="yes"></button><button class="no"></button></div>');
    el.dataset.id = k.pid;
    $('b', el).textContent = k.name; $('p span', el).textContent = de.call.knocks;
    $('.kav', el).textContent = k.name.charAt(0).toUpperCase();
    const yes = $<HTMLButtonElement>('.yes', el), no = $<HTMLButtonElement>('.no', el);
    yes.textContent = de.call.admit; no.textContent = de.call.deny;
    yes.onclick = () => { yes.disabled = no.disabled = true; shell?.handle({ type: 'admit', pid: k.pid }); };
    no.onclick = () => { yes.disabled = no.disabled = true; shell?.handle({ type: 'deny', pid: k.pid }); };
    knockEl.appendChild(el);
    chime();
    body.classList.add('ui');
  }
}
function chime(): void {
  const ac = audioCtx(); if (!ac) return;
  const t = ac.currentTime;
  for (const [f, d] of [[784, 0], [1175, .13]] as [number, number][]) {
    const o = ac.createOscillator(), g = ac.createGain();
    o.type = 'sine'; o.frequency.value = f;
    g.gain.setValueAtTime(0, t + d); g.gain.linearRampToValueAtTime(.14, t + d + .02); g.gain.exponentialRampToValueAtTime(.0001, t + d + .7);
    o.connect(g); g.connect(ac.destination); o.start(t + d); o.stop(t + d + .75);
  }
}

/* ---------- Links (host) ---------- */
function copyLink(): void {
  const done = () => toast(de.toast.linkCopied, 2400);
  const fallback = () => { openSetup('host'); const i = $<HTMLInputElement>('#slink'); i.focus(); i.select(); toast(de.toast.linkSelected, 2400); };
  try { navigator.clipboard.writeText(guestLink()).then(done, fallback); } catch { fallback(); }
}
function fillLink(): void {
  const has = !!room && !!hostInfo();
  $('.s-link', setup).hidden = !has;
  $<HTMLInputElement>('#slink').value = has ? guestLink() : '';
  $<HTMLAnchorElement>('#swa').href = has ? 'https://wa.me/?text=' + encodeURIComponent(de.call.waShare(guestLink())) : '#';
}

/** `POST /api/rooms` with a host access code, or with the current host token for a new link. */
async function createRoom(secret: string): Promise<'ok' | 'unauthorized' | 'error'> {
  try {
    const r = await fetch('/api/rooms', { method: 'POST', headers: { Authorization: 'Bearer ' + secret } });
    if (r.status === 401) return 'unauthorized';
    if (!r.ok) return 'error';
    const j = await r.json() as { room: string; roomDisplay: string; hostToken: string };
    store.set('host', { token: j.hostToken, room: j.room, display: j.roomDisplay });
    room = j.room;
    return 'ok';
  } catch { return 'error'; }
}

/* ---------- Engine ---------- */
function startEngine(): void {
  if (shell) { shell.dispose(); shell = null; }
  V = null;
  if (!room) return;
  shell = new Shell(onCommand);
  peer.bind(shell, attach, setTalking);
  const seed = crypto.getRandomValues(new Uint32Array(1))[0] ?? 1;
  shell.handle({
    type: 'init', url: wsUrl(), room, name: myName(),
    hostToken: ROLE === 'host' ? (hostInfo()?.token ?? null) : null,
    sessionToken: session.get('session-' + room),
    build: BUILD, media: peer.supported(), seed, red: true, simulcast: true, deck: DECK_ID,
  });
  shell.handle({ type: 'media_state', mic: M.mic && M.hasA, cam: M.cam && M.hasV });
  if (lastPrice) shell.handle({ type: 'price', price: lastPrice });
  shell.handle({ type: 'connect' });
}

function onCommand(c: Command): void {
  switch (c.cmd) {
    case 'store':
      if (c.key === 'session') { if (c.value) session.set('session-' + room, c.value); else session.del('session-' + room); }
      else if (c.key === 'host' && !c.value) store.set('host', null);
      break;
    case 'view': render(c.view); break;
    case 'present': if (ROLE === 'guest') videoAnchor = { i: c.slide, at: Number(c.at) }; present(c.slide, c.mode, c.how); break;
    case 'joined': onJoined(c.first); break;
    case 'price': if (ROLE === 'guest') setPrice(c.price ?? computePrice(defaultInput())); break;
    case 'places': Over.setPlaces(c.list); break;
    case 'place': Over.setPlace(c.slide, c.at); break;
    case 'toast': toastKey(c.key, c.name); break;
    case 'quality': quality(c.list); break;
    case 'reload': location.reload(); break;
    case 'deck': deckMismatch(c.deck); break;
    default: peer.command(c);
  }
}

/** The call shows another deck version than this page (deviation 27): reload, the page then loads the call's
 * version. Once per version, so a server that keeps answering differently cannot make the page loop. */
function deckMismatch(deck: string): void {
  if (session.get('deck-reload') === deck) { console.warn(`deck: the call shows ${deck}, this page ${DECK_ID}`); return; }
  session.set('deck-reload', deck);
  location.reload();
}

function toastKey(key: string, name: string | null): void {
  const v = (de.toast as Record<string, unknown>)[key];
  if (typeof v === 'function') toast((v as (n: string) => string)(name ?? ''), 4200);
  else if (typeof v === 'string') toast(v, 2400);
}

/* ---------- Rendering the engine's view ---------- */
function render(v: View): void {
  const prev = V; V = v;
  if (enteredCall) {
    // In the call the roster is the truth.
    const ids = new Set(v.roster.map(m => m.pid));
    for (const id of [...people.keys()]) if (!ids.has(id)) removePerson(id);
    for (const m of v.roster) member(m, m.pid === v.pid);
    for (const p of people.values()) p.card.classList.toggle('vpaused', v.videoPaused && !p.self);
    updateBar();
  }
  if (ROLE === 'host') syncKnocks(v.knocks);
  banner(v);
  const was = prev?.phase;
  if (v.phase === 'ended' && was !== 'ended' && ROLE === 'guest') guestEnd();
  if (enteredCall && (v.phase === 'green_room' || v.phase === 'failed')) leaveCallUi(v.phase === 'green_room');
  if (v.phase === 'failed' && was !== 'failed' && v.notice === 'duplicate_session') toast(de.toast.otherWindow, 5000);
  if (v.phase === 'failed' && v.notice === 'unauthorized' && ROLE === 'host') { store.set('host', null); showCode(true); fillLink(); }
  setupState(v);
}

function member(m: Member, self: boolean): void {
  const p = addPerson(m.pid, m.name, self);
  setName(p, m.name);
  if (!self) { p.mic = m.mic; p.cam = m.cam; }
  p.host = m.role === 'host';
  paint(p);
  const badge = self ? '' : m.conn === 'weak' ? de.call.weak : m.conn === 'reconnecting' ? de.call.reconnecting : '';
  for (const el of [p.card, p.bub]) { if (badge) el.dataset.badge = badge; else delete el.dataset.badge; }
}

const BANNER: Record<Banner, string> = {
  restoring: de.call.banner.restoring,
  reconnecting: de.call.banner.reconnecting,
  host_away: de.call.banner.hostAway,
  failed: de.call.banner.failed,
  uplink_paused: de.call.banner.uplinkPaused,
};
let lastBanner: Banner | null = null;
function banner(v: View): void {
  const span = $('span', bannerEl), btn = $<HTMLButtonElement>('button', bannerEl);
  let text = '', label = '', action: null | (() => void) = null;
  if (v.phase === 'failed' && v.notice === 'proto_version') {
    text = de.errors.proto_version as string; label = de.call.banner.reload; action = () => location.reload();
  } else if (v.banner && enteredCall) {
    text = BANNER[v.banner];
    if (v.banner === 'failed') { label = de.call.banner.retry; action = () => shell?.handle({ type: 'retry' }); }
  }
  if ((lastBanner === 'restoring' || lastBanner === 'reconnecting') && !v.banner && enteredCall && v.phase === 'in_call') toast(de.toast.back, 1800);
  lastBanner = v.banner;
  bannerEl.hidden = !text;
  span.textContent = text;
  btn.hidden = !action; btn.textContent = label; btn.onclick = action;
  bannerEl.dataset.kind = v.banner ?? (text ? 'notice' : '');
}

function setupState(v: View): void {
  if (setup.hidden || setup.classList.contains('end')) return;
  const n = v.notice;
  let msg = '';
  if (v.phase === 'failed') msg = (n && de.errors[n]) || de.setup.noService;
  else if (v.phase === 'knocking') msg = ROLE === 'guest' ? (v.hostOnline ? de.setup.knocking : de.setup.hostOffline) : de.setup.connecting;
  else if (v.wantsCall && v.banner === 'restoring') msg = de.setup.stillTrying;
  else if (v.wantsCall && (v.phase === 'connecting' || v.phase === 'reconnecting' || v.phase === 'idle')) msg = de.setup.connecting;
  else if (v.phase === 'green_room' && n && n !== 'ended') msg = (n === 'denied' ? de.setup.denied : de.errors[n]) ?? '';
  if (msg || !localState) setState(msg);
  maybeCheck(v);
  sGo.disabled = v.phase === 'knocking' || (v.wantsCall && v.phase !== 'green_room' && v.phase !== 'failed');
  // Retry from a terminal failure: the button joins again.
  sGo.dataset.retry = v.phase === 'failed' ? '1' : '';
}

/* ---------- Synced slide video (spec 13, M5) ---------- */
// Server time (ms) when the current slide began: the host's own estimate when it changes the slide, the
// server's stamp `at` for guests. Videos then play at (server now - start) on every page.
let videoAnchor: { i: number; at: number } | null = null;
function videoClock(i: number): number | null {
  if (!videoAnchor || videoAnchor.i !== i || !V || V.clockOffset === null) return null;
  return Math.max(0, (performance.now() + V.clockOffset - videoAnchor.at) / 1000);
}

/* ---------- Green-room connection check (spec 15, M5) ---------- */
// Once the guest's transport is up (it connects in the green room, before admission), three seconds of
// its statistics give a verdict: relayed (TURN), weak (round trip or loss too high) or good. Before
// admission no media flows, so this judges the path (round trip of the connectivity checks, relay or not,
// loss if any), not the bandwidth.
const CHECK_MS = 3000, CHECK_RTT_WEAK = 250, CHECK_LOSS_WEAK = 0.05;
type CheckVerdict = 'running' | 'good' | 'weak' | 'relay';
let checkV: CheckVerdict | null = null;
const sCheck = $('.s-check');
function showCheck(v: CheckVerdict): void {
  checkV = v;
  sCheck.hidden = false;
  sCheck.dataset.v = v;
  sCheck.textContent = de.setup.check[v];
}
function maybeCheck(v: View): void {
  if (ROLE !== 'guest' || checkV || v.phase !== 'green_room' || peer.latest().state !== 'connected') return;
  showCheck('running');
  const t0 = performance.now();
  let rtt = 0, loss = 0, relay = false;
  const t = window.setInterval(() => {
    const { state, s } = peer.latest();
    if (s) {
      rtt = Math.max(rtt, s.rtt ?? 0);
      loss = Math.max(loss, s.lossDown ?? 0, s.lossUp ?? 0);
      relay ||= s.cand === 'relay';
    }
    if (state !== 'connected') { clearInterval(t); checkV = null; sCheck.hidden = true; return; }
    if (performance.now() - t0 < CHECK_MS) return;
    clearInterval(t);
    showCheck(relay ? 'relay' : rtt > CHECK_RTT_WEAK || loss > CHECK_LOSS_WEAK ? 'weak' : 'good');
  }, 250);
}

/* ---------- Presentation sync (guests apply through the prototype's queue) ---------- */
let pend: { i: number; mode: Mode; how: string } | null = null;
function present(slide: number, mode: Mode, how: 'step' | 'jump'): void {
  const i = Math.max(0, Math.min(A.N - 1, slide | 0));
  // A host gets this only when it adopts the call's state (after a reload); see engine on_joined.
  if (ROLE === 'guest' && pendingEnter) { pendingEnter = false; enterCallGuest(i, mode); return; }
  // The presenter skipped the animation into the price slide (deviation 29): skip it here too.
  if (how === 'jump' && mode === 'deck' && A.introRunning() && i === A.S.at) { A.skipIntro(); return; }
  pend = { i, mode, how: how === 'jump' ? 'jump' : '' };
  tryApply();
}
function tryApply(): void {
  if (!pend || A.S.busy || !A.S.call) return;
  const st = pend; pend = null;
  if (st.mode === 'f2f') {
    if (A.S.mode !== 'f2f') { A.setSlide(st.i); A.toF2F(); } else if (st.i !== A.S.i) { A.setSlide(st.i); A.ui(); }
  } else if (A.S.mode === 'f2f') { A.setSlide(st.i); A.toDeck(); }
  else if (st.i !== A.S.i) A.go(st.i, st.how === 'jump' || Math.abs(st.i - A.S.i) > 1 ? 'jump' : undefined);
  view();
}

/* ---------- Entering and leaving the call ---------- */
function onJoined(first: boolean): void {
  if (ROLE === 'guest') { if (!enteredCall) pendingEnter = true; }
  else if (!enteredCall) enterCall();
  if (first) void ensureDevices();
  if (joinAt) peer.markJoin(joinAt);
}

/** After a reload, the camera comes back by itself if the browser remembers the permission. */
async function ensureDevices(): Promise<void> {
  if (M.real) return;
  try {
    const q = navigator.permissions ? await navigator.permissions.query({ name: 'microphone' as PermissionName }) : null;
    if (q && q.state === 'granted') { await getMedia(); refreshSelf(); sendMedia(); }
  } catch { /* stays without devices */ }
}

function startCallUi(): void {
  closeSetup();
  enteredCall = true;
  A.S.call = true; body.classList.add('incall');
  if (!M.audio) buildSend();
  if (V) for (const m of V.roster) member(m, m.pid === V.pid);
  refreshSelf();
}

function enterCall(): void {
  startCallUi();
  layout(); updateBar(); updateButtons(); void wake();
  if (startedHere) {
    // A call started on this page begins Face to Face (prototype behaviour).
    toast(de.toast.online, 3200);
    if (A.S.mode === 'deck' && !A.S.busy) A.toF2F(); else A.ui();
  } else A.ui();
  startedHere = false;
  tryApply();
}

function enterCallGuest(i: number, mode: Mode): void {
  startCallUi();
  A.setSlide(i); A.S.mode = mode; A.S.busy = true;
  A.ui(); view(); updateButtons(); updateBar(); void wake();
  // The big logo entrance, now for the guest.
  setTimeout(() => A.logoTransition(null, A.S.mode === 'f2f' ? A.f2f : A.deckEl, true, () => {
    A.S.busy = false; A.playVideos(); A.ui(); view(); layout(); tryApply();
  }), 380);
}

function leaveCallUi(withToast: boolean): void {
  enteredCall = false;
  for (const id of [...people.keys()]) removePerson(id);
  stopReal(); buildSend();
  A.S.call = false; body.classList.remove('incall');
  Over.reset();
  layout(); updateBar(); updateButtons(); A.ui();
  if (withToast) toast(de.toast.ended, 2000);
}

function guestEnd(): void {
  if (enteredCall) leaveCallUi(false);
  pendingEnter = false;
  openSetup('end');
}

let wl: WakeLockSentinel | null = null;
async function wake(): Promise<void> {
  try { if (navigator.wakeLock && A.S.call && !wl) { wl = await navigator.wakeLock.request('screen'); wl.addEventListener('release', () => { wl = null; }); } } catch { /* without wake lock */ }
}
document.addEventListener('visibilitychange', () => {
  const visible = document.visibilityState === 'visible';
  if (visible && A.S.call) void wake();
  shell?.handle({ type: 'visibility', visible });
});
addEventListener('online', () => shell?.handle({ type: 'online' }));
addEventListener('beforeunload', e => {
  if (!A.S.call || ROLE !== 'host') return;
  e.preventDefault(); e.returnValue = '';
});
addEventListener('pagehide', () => { if (A.S.call) shell?.handle({ type: 'unload' }); });

let turnHint = false;
function view(): void {
  body.classList.toggle('f2fv', A.S.mode === 'f2f');
  Over.render();
  if (ROLE === 'guest' && A.S.call && A.S.mode === 'deck' && !turnHint && innerHeight > innerWidth * 1.2) {
    turnHint = true; setTimeout(() => toast(de.toast.turnPhone, 4200), 1200);
  }
  reportLayout();
}

/* ---------- Bar, buttons ---------- */
function updateBar(): void {
  const rs = remotes();
  bar.hidden = !A.S.call;
  bar.classList.toggle('wait', A.S.call && ROLE === 'host' && !rs.length);
  $('span', bar).textContent = !A.S.call ? '' : rs.length ? de.call.inCallWith(rs.map(p => p.name).join(', ')) : de.call.onlineWaiting;
  $('#cb-copy').hidden = ROLE !== 'host';
  layout();
}
function updateButtons(): void {
  bMic.setAttribute('aria-pressed', String(M.mic && M.hasA));
  $('#b-cam').setAttribute('aria-pressed', String(A.S.call ? M.cam && M.hasV : !!A.S.cam));
  const end = A.S.call || ROLE === 'guest';
  bCall.classList.toggle('end', end);
  $('b', bCall).textContent = end ? de.ctl.hangUp : de.ctl.call;
  bCall.title = end ? de.ctl.hangUpTitle : de.ctl.callTitle;
}
function sendMedia(): void {
  shell?.handle({ type: 'media_state', mic: M.mic && M.hasA, cam: M.cam && M.hasV });
}
function toggleMic(): void {
  if (!M.hasA) { toast(de.toast.noMic, 3600); return; }
  M.mic = !M.mic; M.real?.getAudioTracks().forEach(t => { t.enabled = M.mic; });
  sendMedia(); refreshSelf(); toast(M.mic ? de.toast.micOn : de.toast.micOff, 1300);
}
async function toggleCamCall(): Promise<void> {
  if (!M.hasV) {
    const r = await getMedia();
    if (!M.hasV) { toast(mediaError(r), 5000); return; }
    M.cam = true; buildSend(); sendMedia(); refreshSelf(); return;
  }
  M.cam = !M.cam; M.real?.getVideoTracks().forEach(t => { t.enabled = M.cam; });
  sendMedia(); refreshSelf(); toast(M.cam ? de.toast.camOn : de.toast.camOff, 1300);
}

let sure = 0;
function onCallButton(): void {
  if (ROLE === 'host' && !A.S.call) { openSetup('host'); return; }
  if (ROLE === 'guest' && !A.S.call) return;
  if (!bCall.classList.contains('sure')) {
    bCall.classList.add('sure'); $('b', bCall).textContent = de.ctl.hangUpSure;
    clearTimeout(sure); sure = window.setTimeout(() => { bCall.classList.remove('sure'); updateButtons(); }, 3200);
    return;
  }
  bCall.classList.remove('sure'); clearTimeout(sure);
  shell?.handle({ type: 'hangup' });
}

/* ---------- Presenter overlay (Shift+D): connection values of everyone ---------- */
const qrows = new Map<string, QualityRow>();
function quality(list: QualityRow[]): void {
  for (const r of list) qrows.set(r.pid, r);
  if (!overlay.hidden) drawOverlay();
}
function drawOverlay(): void {
  const o = de.overlay;
  const pct = (v: number | null | undefined) => (v == null ? '–' : (v * 100).toFixed(1) + ' %');
  const num = (v: number | null | undefined, u: string) => (v == null ? '–' : Math.round(v) + ' ' + u);
  const rows = [...qrows.values()].filter(r => people.has(r.pid)).map(r => {
    const name = people.get(r.pid)?.name ?? r.pid;
    const way = r.s.cand === 'relay' ? o.relay : r.s.cand ? o.direct : '–';
    const grade = o.grade[r.s.gradeDown ?? ''] ?? '–';
    return [name, num(r.s.rtt, 'ms'), pct(r.s.lossDown), num(r.s.kbpsDown, 'kbit/s'), num(r.s.kbpsUp, 'kbit/s'), num(r.est, 'kbit/s'), r.layer, way, grade];
  });
  const head = ['', o.rtt, o.loss, o.down, o.up, o.est, o.layer, o.path, ''];
  const h3 = document.createElement('h3'); h3.textContent = o.title;
  const table = document.createElement('table');
  [head, ...rows].forEach((row, k) => {
    const tr = document.createElement('tr');
    for (const cell of row) { const td = document.createElement(k ? 'td' : 'th'); td.textContent = cell; tr.appendChild(td); }
    table.appendChild(tr);
  });
  overlay.replaceChildren(h3, table);
}

/* ---------- Setup panel (start for presenter and guest, goodbye for the guest) ---------- */
type SetupMode = 'host' | 'guest' | 'end';
function showCode(on: boolean): void {
  sCode.hidden = !on;
  if (on && setup.classList.contains('host')) $('.s-sub', setup).textContent = de.setup.code.sub;
}
function openSetup(mode: SetupMode): void {
  const t = de.setup.modes[mode];
  setup.className = 'panel ' + mode; setup.hidden = false;
  $('.s-eye', setup).textContent = t.eye; $('.s-h', setup).textContent = t.h; $('.s-sub', setup).textContent = t.sub;
  sGo.textContent = t.go; sAlt.textContent = t.alt;
  $<HTMLInputElement>('#sname').value = nameOk(store.get('name', ''));
  if (mode === 'host') { fillLink(); showCode(!hostInfo()); } else { sCode.hidden = true; $('.s-link', setup).hidden = true; }
  const ready = !!M.real || mode === 'end';
  sAllow.hidden = ready; sGo.hidden = !ready; sAlt.hidden = ready || !t.alt; sGo.disabled = false;
  setState(''); if (V) setupState(V);
  body.classList.add('ui');
  setTimeout(() => (ready ? sGo : sAllow).focus(), 60);
}
function closeSetup(): void {
  if (setup.hidden) return;
  setup.classList.add('out');
  setTimeout(() => { setup.hidden = true; setup.classList.remove('out'); }, 380);
}

async function go(): Promise<void> {
  store.set('name', nameOk($<HTMLInputElement>('#sname').value));
  if (setup.classList.contains('end')) { location.reload(); return; }
  if (!M.audio) buildSend();
  joinAt = performance.now();
  try { await loadEngine(); } catch { setState(de.setup.noService, true); return; }
  if (ROLE === 'host' && !hostInfo()) {
    const code = $<HTMLInputElement>('#scode').value.trim();
    if (!code) { showCode(true); $<HTMLInputElement>('#scode').focus(); return; }
    sGo.disabled = true; setState(de.setup.connecting, true);
    const r = await createRoom(code);
    sGo.disabled = false;
    if (r !== 'ok') { setState(r === 'unauthorized' ? de.setup.code.wrong : de.setup.noService, true); return; }
    $<HTMLInputElement>('#scode').value = '';
    showCode(false); fillLink(); startEngine();
  }
  if (!shell || (V && V.phase === 'failed' && V.notice === 'unauthorized')) startEngine();
  else if (V && (V.phase === 'failed' || V.phase === 'ended')) shell.handle({ type: 'retry' });
  shell?.handle({ type: 'name', name: myName() });
  sendMedia();
  if (ROLE === 'host') {
    // The presenter's own page is the truth for a call it starts: it opens Face to Face.
    startedHere = true;
    shell?.handle({ type: 'present', slide: A.S.i, mode: 'f2f', how: 'jump' });
  }
  shell?.handle({ type: 'knock' });
}

/* ---------- Start ---------- */
export function init(app: AppApi): void {
  A = app;
  const { hooks } = A;
  if (ROLE === 'guest') { A.S.guest = true; body.classList.add('guest'); }
  deviceHooks.changed = () => { refreshSelf(); };
  Over.init(A, ROLE, {
    people: () => [...people.values()],
    send: (slide, at) => shell?.handle({ type: 'place', slide, at }),
    selfStream: () => M.self,
  });
  deviceHooks.tracks = () => peer.tracks(M.audio, M.video);

  // Slide changes and Face to Face go to everyone (the server keeps the state, spec 8.4).
  hooks.change = st => {
    if (ROLE === 'host') {
      if (V && V.clockOffset !== null) videoAnchor = { i: st.i, at: performance.now() + V.clockOffset };
      shell?.handle({ type: 'present', slide: st.i, mode: st.mode, how: st.how === 'jump' ? 'jump' : 'step' });
    }
    view();
  };
  hooks.idle = () => { view(); tryApply(); };
  hooks.videoClock = videoClock;
  if (ROLE === 'host') hooks.price = p => { lastPrice = p; shell?.handle({ type: 'price', price: p }); };
  hooks.mic = toggleMic;
  hooks.cam = () => void toggleCamCall();
  hooks.camOn = () => M.cam && M.hasV;
  hooks.key = e => {
    if (e.key === 'D' && e.shiftKey && A.S.call && ROLE === 'host') {
      overlay.hidden = !overlay.hidden; if (!overlay.hidden) drawOverlay(); return true;
    }
    return false;
  };
  hooks.boot = () => {
    // A presenter page that is already back in the call (after a reload) keeps the call's slide.
    if (ROLE === 'host' && enteredCall) { A.ui(); tryApply(); return true; }
    if (ROLE !== 'guest') return false;
    A.closePanels();
    // Back after a reload: the call (and its entrance) may already be running.
    if (enteredCall || pendingEnter) return true;
    openSetup('guest');
    return true;
  };
  bMic.onclick = toggleMic;
  bCall.onclick = onCallButton;
  $('#scopy').onclick = copyLink;
  $('#cb-copy').onclick = copyLink;
  $('#snew').onclick = async () => {
    if (A.S.call) { toast(de.toast.linkFixedInCall); return; }
    const h = hostInfo(); if (!h) { showCode(true); return; }
    await loadEngine().catch(() => {});
    const r = await createRoom(h.token);
    if (r === 'ok') { fillLink(); startEngine(); toast(de.toast.newLink); }
    else if (r === 'unauthorized') { store.set('host', null); fillLink(); showCode(true); }
    else setState(de.setup.noService, true);
  };
  $('#sclose').onclick = () => {
    if (ROLE !== 'host') return;
    closeSetup();
    if (!A.S.call && M.real) { stopReal(); buildSend(); }
  };
  setup.addEventListener('keydown', e => { if (e.key === 'Escape' && ROLE === 'host') $('#sclose').click(); e.stopPropagation(); });
  $<HTMLInputElement>('#sname').addEventListener('input', e => {
    store.set('name', nameOk((e.target as HTMLInputElement).value));
  });
  sAllow.onclick = async () => {
    audioCtx();
    sAllow.disabled = true; setState(de.setup.asking, true);
    const r = await getMedia();
    sAllow.disabled = false;
    if (r === 'ok') { sAllow.hidden = true; sGo.hidden = false; sAlt.hidden = true; setState(M.hasV ? '' : de.setup.noCamButMic, true); sGo.focus(); }
    else { setState(mediaError(r), true); sAlt.hidden = false; }
    sendMedia();
  };
  sAlt.onclick = () => { audioCtx(); buildSend(); void go(); };
  sGo.onclick = () => { audioCtx(); void go(); };

  updateButtons(); updateBar();
  // Test and debugging hook: the view only, no tokens.
  (window as unknown as { __wtgCall: unknown }).__wtgCall = {
    view: () => V, role: ROLE, state: () => ({ i: A.S.i, mode: A.S.mode, busy: A.S.busy, call: A.S.call }), room: () => room, entered: () => enteredCall,
    dropSocket: () => shell?.dropSocket(), log: () => shell?.log ?? [], peer: () => peer.debug(), stats: () => peer.stats(),
    check: () => checkV, ns: () => nsState, over: () => Over.debug(), nsTracks: () => [M.real?.getAudioTracks()[0] ?? null, M.audio],
  };
  // The connection check starts once the transport is up, whatever renders next.
  window.setInterval(() => { if (V && !setup.hidden) maybeCheck(V); }, 500);
  // The green room opens at once: socket (and in M2 the transport) are ready before the user is (spec 11.5).
  loadEngine().then(() => { if (room) startEngine(); }, () => setState(de.setup.noService, true));
}
