/* WTG Präsentation live – Videocall.
   Der Präsentierer startet den Call, der Gast kommt per Link (?raum=…) dazu und gibt Kamera und Mikro frei.
   Bild und Ton gehen direkt von Browser zu Browser (WebRTC, Vermittlung über PeerJS).
   Folienwechsel und Face to Face schickt der Präsentierer als kurze Nachricht; jeder Browser spielt
   die Animation selbst ab, darum sieht der Gast sie gestochen scharf und flüssig. */
{
'use strict';
const A = window.WTG_APP;
const { S, $, $$, toast, store, hooks } = A;
const Peer = window.Peer;

/* ---------- Einstellungen ---------- */
// Optional vor call.js setzbar: window.WTG_CALL_CONFIG = { publicUrl, iceServers: [...TURN...], peer: {...} }
const CFG = window.WTG_CALL_CONFIG || {};
const ICE = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
  { urls: 'stun:stun.cloudflare.com:3478' },
  ...(CFG.iceServers || []),
];
const PEER_OPTS = Object.assign({ debug: 1, config: { iceServers: ICE } }, CFG.peer || {});
const PREFIX = 'wtg-live-';
const ALPH = 'abcdefghjkmnpqrstuvwxyz23456789';
const rnd = n => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => ALPH[b % ALPH.length]).join('');
const clean = (v, n = 16) => String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, n);
const nameOk = v => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40);
const idOk = v => typeof v === 'string' && v.length < 80 && v.startsWith(PREFIX);
const ss = {
  get(k) { try { return sessionStorage.getItem('wtg-live-' + k); } catch (e) { return null; } },
  set(k, v) { try { sessionStorage.setItem('wtg-live-' + k, v); } catch (e) { /* egal */ } },
};

const q = new URLSearchParams(location.search);
const ROLE = clean(q.get('raum')) ? 'guest' : 'host';
let room = ROLE === 'guest' ? clean(q.get('raum')) : (clean(q.get('leiten')) || clean(store.get('raum', '')));
if (ROLE === 'host' && room.length < 5) room = rnd(7);
if (ROLE === 'host') store.set('raum', room);
const BASE = CFG.publicUrl || (/^https?:$/.test(location.protocol) ? location.origin + location.pathname : '');
const hostId = () => PREFIX + room;
const guestLink = () => (BASE || 'https://…/index.html') + '?raum=' + room;
const myName = () => nameOk(store.get('name', '')) || (ROLE === 'host' ? 'Work and Travel Guide' : 'Gast');

/* ---------- Elemente ---------- */
const setup = $('#setup'), svid = $('#svid'), sprev = $('.sprev', setup), meterI = $('.smeter i', setup);
const sState = $('.s-state', setup), sGo = $('#sgo'), sAllow = $('#sallow'), sAlt = $('#salt');
const cams = $('#f2f .cams'), rail = $('#people'), knockEl = $('#knock'), bar = $('#callbar');
const bMic = $('#b-mic'), bCall = $('#b-call');
const body = document.body;
const mk = html => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstChild; };
const setState = msg => { sState.textContent = msg || ''; };

/* ---------- Eigene Kamera und eigenes Mikro ---------- */
const M = { real: null, stream: null, self: null, mic: true, cam: true, hasV: false, hasA: false, ctx: null, bv: null, ba: null };
function audioCtx() {
  const C = window.AudioContext || window.webkitAudioContext;
  if (!M.ctx && C) M.ctx = new C();
  if (M.ctx && M.ctx.state === 'suspended') M.ctx.resume().catch(() => {});
  return M.ctx;
}
// Platzhalter, damit eine Verbindung auch ohne Kamera/Mikro Bild und Ton der anderen empfängt
function blankVideo() {
  const c = document.createElement('canvas'); c.width = 160; c.height = 120;
  const g = c.getContext('2d');
  const paint = () => { g.fillStyle = '#1d1035'; g.fillRect(0, 0, 160, 120); };
  paint(); setInterval(paint, 1000);
  const s = c.captureStream ? c.captureStream(2) : null;
  return s ? s.getVideoTracks()[0] : null;
}
function blankAudio() {
  const ac = audioCtx(); if (!ac || !ac.createMediaStreamDestination) return null;
  return ac.createMediaStreamDestination().stream.getAudioTracks()[0] || null;
}
function buildSend() {
  const vt = M.real && M.real.getVideoTracks()[0], at = M.real && M.real.getAudioTracks()[0];
  M.hasV = !!vt; M.hasA = !!at;
  if (vt) vt.enabled = M.cam; if (at) at.enabled = M.mic;
  const v = vt || M.bv || (M.bv = blankVideo()), a = at || M.ba || (M.ba = blankAudio());
  M.stream = new MediaStream([v, a].filter(Boolean));
  M.self = vt ? new MediaStream([vt]) : null;
  svid.srcObject = M.self; if (M.self) svid.play().catch(() => {});
  sprev.classList.toggle('on', M.hasV && M.cam);
  watchTalk('me', at);
  for (const c of calls.values()) pushTracks(c);
  refreshSelf();
}
async function getMedia() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return 'insecure';
  const camId = store.get('camId', ''), micId = store.get('micId', '');
  const v = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30, max: 30 } };
  if (camId) v.deviceId = { ideal: camId }; else v.facingMode = 'user';
  const a = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
  if (micId) a.deviceId = { ideal: micId };
  if (M.real) { M.real.getTracks().forEach(t => t.stop()); M.real = null; }
  let s = null, err = 'fail';
  for (const c of [{ video: v, audio: a }, { video: false, audio: a }, { video: v, audio: false }]) {
    try { s = await navigator.mediaDevices.getUserMedia(c); break; } catch (e) {
      err = e.name || 'fail';
      if (err === 'NotAllowedError' || err === 'SecurityError') break;
    }
  }
  M.real = s;
  buildSend();
  if (s) { fillDevices(); return 'ok'; }
  return err;
}
const MEDIA_ERR = {
  insecure: 'Kamera und Mikro gehen nur über die Online-Adresse (https). Öffne den Link direkt im Browser.',
  NotAllowedError: 'Kamera und Mikro sind gerade blockiert. Tipp oben in der Adresszeile auf das Kamera- oder Schloss-Symbol, erlaube beides und lade die Seite neu.',
  SecurityError: 'Kamera und Mikro sind hier gesperrt. Öffne den Link direkt im Browser (nicht in einer Vorschau).',
  NotFoundError: 'Keine Kamera und kein Mikro gefunden. Du kannst trotzdem ohne Kamera dabei sein.',
  NotReadableError: 'Die Kamera wird gerade von einem anderen Programm benutzt (z. B. Zoom oder Teams). Schließ es und versuch es nochmal.',
  OverconstrainedError: 'Diese Kamera passt nicht. Wähl eine andere aus.',
  fail: 'Kamera und Mikro ließen sich nicht starten. Du kannst trotzdem ohne Kamera dabei sein.',
};
async function fillDevices() {
  try {
    const list = await navigator.mediaDevices.enumerateDevices();
    const fill = (sel, kind, cur) => {
      const ds = list.filter(d => d.kind === kind);
      sel.replaceChildren(...ds.map((d, k) => {
        const o = document.createElement('option'); o.value = d.deviceId;
        o.textContent = d.label || (kind === 'videoinput' ? 'Kamera ' : 'Mikrofon ') + (k + 1);
        if (cur && cur === d.deviceId) o.selected = true;
        return o;
      }));
      return ds.length;
    };
    const vt = M.real && M.real.getVideoTracks()[0], at = M.real && M.real.getAudioTracks()[0];
    const n1 = fill($('#scam'), 'videoinput', vt && vt.getSettings().deviceId);
    const n2 = fill($('#smic'), 'audioinput', at && at.getSettings().deviceId);
    $('.s-dev', setup).hidden = !(n1 > 1 || n2 > 1);
  } catch (e) { /* ohne Auswahl */ }
}
$('#scam').onchange = e => { store.set('camId', e.target.value); getMedia(); };
$('#smic').onchange = e => { store.set('micId', e.target.value); getMedia(); };

/* ---------- Wer spricht? (leuchtender Rand) ---------- */
const talk = new Map();
function watchTalk(id, track) {
  const old = talk.get(id); if (old) { try { old.src.disconnect(); } catch (e) { /* weg */ } talk.delete(id); }
  const ac = audioCtx(); if (!ac || !track) return;
  try {
    const src = ac.createMediaStreamSource(new MediaStream([track]));
    const an = ac.createAnalyser(); an.fftSize = 512; src.connect(an);
    talk.set(id, { src, an, buf: new Uint8Array(512), lvl: 0 });
  } catch (e) { /* ohne Anzeige */ }
}
setInterval(() => {
  for (const [id, t] of talk) {
    t.an.getByteTimeDomainData(t.buf);
    let sum = 0; for (const b of t.buf) sum += (b - 128) ** 2;
    const rms = Math.sqrt(sum / t.buf.length) / 128;
    t.lvl = Math.max(rms, t.lvl * .8);
    const p = people.get(id);
    const on = t.lvl > .045 && (id === 'me' ? M.mic : !p || p.mic);
    if (p) { p.card.classList.toggle('talk', on); p.bub.classList.toggle('talk', on); }
    if (id === 'me') meterI.style.width = Math.min(100, t.lvl * 380).toFixed(0) + '%';
  }
}, 110);

/* ---------- Personen: große Karten im Face to Face, kleine Kreise neben den Folien ---------- */
const people = new Map();
const MUT = '<svg viewBox="0 0 24 24"><rect x="9" y="3.5" width="6" height="11" rx="3"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v2.5M4 4l16 16"/></svg>';
function addPerson(id, name, self) {
  let p = people.get(id);
  if (p) { setName(p, name); return p; }
  p = { id, name: '', self: !!self, mic: true, cam: true, stream: null };
  p.card = mk(`<figure class="pc${self ? ' me' : ''}"><video muted playsinline autoplay></video><div class="av"><span></span></div>` +
    `<figcaption><i class="mut" title="Mikro aus">${MUT}</i><span class="nm"></span></figcaption></figure>`);
  p.bub = mk(`<div class="pb${self ? ' me' : ''}"><video muted playsinline autoplay></video><div class="av"><span></span></div>` +
    `<span class="nm"></span><i class="mut">${MUT}</i></div>`);
  if (!self) { p.audio = document.createElement('audio'); p.audio.autoplay = true; p.audio.setAttribute('playsinline', ''); body.appendChild(p.audio); }
  const meC = $('.pc.me', cams), meB = $('.pb.me', rail);
  if (self || !meC) { cams.appendChild(p.card); rail.appendChild(p.bub); } else { cams.insertBefore(p.card, meC); rail.insertBefore(p.bub, meB); }
  people.set(id, p);
  setName(p, name);
  paint(p); layout();
  return p;
}
function setName(p, name) {
  name = nameOk(name); if (!name) return;
  p.name = name;
  const shown = p.self ? name + ' (du)' : name;
  for (const el of [p.card, p.bub]) { $('.nm', el).textContent = shown; $('.av span', el).textContent = name.charAt(0).toUpperCase(); }
}
function paint(p) {
  const cam = p.self ? M.cam && M.hasV : p.cam, mic = p.self ? M.mic && M.hasA : p.mic;
  for (const el of [p.card, p.bub]) { el.classList.toggle('camoff', !cam); el.classList.toggle('micoff', !mic); }
}
function attach(p, stream) {
  p.stream = stream;
  for (const v of [$('video', p.card), $('video', p.bub)]) { if (v.srcObject !== stream) v.srcObject = stream; v.play().catch(() => {}); }
  if (p.audio && stream) {
    if (p.audio.srcObject !== stream) p.audio.srcObject = stream;
    p.audio.play().catch(needSound);
    watchTalk(p.id, stream.getAudioTracks()[0]);
  }
}
function removePerson(id) {
  const p = people.get(id); if (!p) return;
  people.delete(id); talk.delete(id);
  p.card.remove(); p.bub.remove();
  if (p.audio) { p.audio.srcObject = null; p.audio.remove(); }
  const c = calls.get(id); if (c) { calls.delete(id); try { c.close(); } catch (e) { /* zu */ } }
  layout(); updateBar();
}
function refreshSelf() {
  const p = people.get('me'); if (!p) return;
  attach(p, M.self); paint(p); updateButtons();
}
const remotes = () => [...people.values()].filter(p => !p.self);
// größtmögliche Kacheln für die Fläche finden
function layout() {
  const waiting = ROLE === 'host' && S.call && !remotes().length;
  let w = $('.pc.wait', cams);
  if (waiting && !w) {
    w = mk('<figure class="pc wait"><div><span class="ring"></span><p>Warte auf deinen Gast …</p><button class="pill">Gast-Link kopieren</button></div></figure>');
    $('button', w).onclick = copyLink;
    cams.insertBefore(w, $('.pc.me', cams));
  } else if (!waiting && w) w.remove();
  const n = cams.children.length; if (!n) return;
  const W = cams.clientWidth, H = cams.clientHeight, g = Math.min(innerWidth, innerHeight) * .025;
  let best = [0, 0];
  for (const ar of [1, 4 / 3, 16 / 10]) for (let c = 1; c <= n; c++) {
    const r = Math.ceil(n / c);
    const tw = Math.min((W - g * (c - 1)) / c, ((H - g * (r - 1)) / r) * ar);
    if (tw * tw / ar > best[0] * best[1]) best = [tw, tw / ar];
  }
  // abrunden, sonst bricht eine Reihe wegen eines Zehntelpixels um
  cams.style.setProperty('--tw', Math.max(0, Math.floor(best[0]) - 1) + 'px');
  cams.style.setProperty('--th', Math.max(0, Math.floor(best[1]) - 1) + 'px');
  cams.style.gap = Math.floor(g) + 'px';
}
addEventListener('resize', layout);

/* ---------- Ton (falls der Browser das Abspielen erst nach einem Tipp erlaubt) ---------- */
let soundCard = null;
function needSound() {
  if (soundCard) return;
  soundCard = mk('<div class="kn"><p><b>Ton einschalten</b><br>Dein Browser wartet auf einen Tipp.</p><button class="yes">Ton an</button></div>');
  $('button', soundCard).onclick = () => {
    audioCtx(); for (const p of people.values()) if (p.audio) p.audio.play().catch(() => {});
    soundCard.remove(); soundCard = null;
  };
  knockEl.appendChild(soundCard);
}

/* ---------- Verbindungen ---------- */
const calls = new Map();
function pushTracks(call) {
  const pc = call.peerConnection; if (!pc || !pc.getTransceivers) return;
  for (const tr of pc.getTransceivers()) {
    const kind = tr.receiver && tr.receiver.track && tr.receiver.track.kind;
    const t = kind === 'video' ? M.stream.getVideoTracks()[0] : kind === 'audio' ? M.stream.getAudioTracks()[0] : null;
    if (t && tr.sender && tr.sender.track !== t) tr.sender.replaceTrack(t).catch(() => {});
  }
}
function wireCall(call, caller) {
  const id = call.peer;
  const old = calls.get(id); if (old && old !== call) { try { old.close(); } catch (e) { /* zu */ } }
  calls.set(id, call);
  call.on('stream', st => { if (calls.get(id) !== call) return; const p = people.get(id) || addPerson(id, 'Gast'); attach(p, st); });
  call.on('close', () => { if (calls.get(id) === call) calls.delete(id); });
  call.on('error', () => {});
  const pc = call.peerConnection; if (!pc) return;
  let tries = 0;
  pc.addEventListener('iceconnectionstatechange', () => {
    const st = pc.iceConnectionState, p = people.get(id);
    if (p) p.card.classList.toggle('weak', st === 'disconnected' || st === 'failed');
    if (st === 'failed' && calls.get(id) === call) {
      if (caller && tries++ < 2 && S.call) { toast('Bildverbindung hakt – baue sie neu auf …', 3000); setTimeout(() => S.call && callPeer(id), 1200); }
      else if (!caller) toast('Keine direkte Bildverbindung zu ' + (p ? p.name : 'deinem Gast') + ' – das Netz dort blockiert sie vermutlich.', 6000);
    }
  });
}
function callPeer(id) {
  const peer = ROLE === 'guest' ? G.peer : H.peer; if (!peer || peer.destroyed) return;
  const call = peer.call(id, M.stream, { metadata: { raum: room, name: myName() } });
  if (call) wireCall(call, true);
}
const send = (conn, msg) => { try { if (conn && conn.open) conn.send(msg); } catch (e) { /* zu */ } };

/* ---------- Präsentierer (Gastgeber) ---------- */
const H = { peer: null, guests: new Map(), known: new Set(JSON.parse(ss.get('known') || '[]')), ending: false };
const remember = id => { H.known.add(id); ss.set('known', JSON.stringify([...H.known].slice(-20))); };
function hostStart() {
  if (H.peer) return;
  if (!Peer || window.self !== window.top) { setState(window.self !== window.top ? 'Der Call geht nur über die Online-Adresse der Präsentation, nicht in einer Vorschau.' : 'Der Call-Baustein konnte nicht geladen werden. Bitte Seite neu laden.'); return; }
  if (!BASE) { setState('Der Call geht nur über die Online-Adresse der Präsentation, nicht aus einer Datei auf dem Rechner.'); return; }
  H.ending = false;
  setState('Verbinde …'); sGo.disabled = true;
  const peer = H.peer = new Peer(hostId(), PEER_OPTS);
  peer.on('open', () => { sGo.disabled = false; setState(''); if (!S.call) enterCall(); });
  peer.on('connection', conn => {
    conn.on('data', d => onHostData(conn, d));
    conn.on('close', () => guestClosed(conn));
    conn.on('error', () => guestClosed(conn));
  });
  peer.on('call', call => {
    const g = H.guests.get(call.peer);
    if (!g || !g.in) { call.close(); return; }
    call.answer(M.stream); wireCall(call, false);
  });
  peer.on('disconnected', () => {
    if (H.ending || peer.destroyed) return;
    setTimeout(() => { if (!peer.destroyed && peer.disconnected) peer.reconnect(); }, 1500);
  });
  peer.on('error', e => {
    if (e.type === 'unavailable-id') {
      sGo.disabled = false; peer.destroy(); H.peer = null;
      setState('Dieser Call ist schon in einem anderen Fenster offen. Schließ das andere Fenster oder mach einen neuen Link.');
      if (S.call) { leaveCall(); toast('Der Call läuft schon in einem anderen Fenster.', 5000); }
    } else if (e.type === 'browser-incompatible') {
      sGo.disabled = false; setState('Dieser Browser kann keine Videocalls. Nimm Chrome, Edge oder Safari.');
    } else if (e.type !== 'peer-unavailable') {
      if (!S.call) { sGo.disabled = false; setState('Keine Verbindung zum Call-Dienst. Prüf das Internet und versuch es nochmal.'); peer.destroy(); H.peer = null; }
      else toast('Verbindung zum Call-Dienst wackelt – ich versuche es weiter …', 4000);
    }
  });
}
function onHostData(conn, d) {
  if (!d || typeof d !== 'object') return;
  const id = conn.peer;
  if (d.t === 'hallo') {
    const old = H.guests.get(id);
    if (old && old.conn !== conn) { try { old.conn.close(); } catch (e) { /* zu */ } }
    const g = { id, conn, name: nameOk(d.name) || 'Gast', in: false, mic: !!d.mic, cam: !!d.cam };
    H.guests.set(id, g);
    if (H.known.has(id)) admit(id); else knock(g);
  } else if (d.t === 'medien') {
    const g = H.guests.get(id); if (!g || !g.in) return;
    g.mic = !!d.mic; g.cam = !!d.cam;
    const p = people.get(id); if (p) { p.mic = g.mic; p.cam = g.cam; paint(p); }
    sendAll({ t: 'medien', id, name: g.name, mic: g.mic, cam: g.cam }, id);
  } else if (d.t === 'tschuess') {
    const g = H.guests.get(id); if (g) { g.bye = true; dropGuest(id); }
  }
}
function sendAll(msg, except) { for (const g of H.guests.values()) if (g.in && g.id !== except) send(g.conn, msg); }
function admit(id) {
  const g = H.guests.get(id); if (!g || g.in) return;
  g.in = true; remember(id); unknock(id);
  const p = addPerson(id, g.name); p.mic = g.mic; p.cam = g.cam; paint(p);
  const others = [...H.guests.values()].filter(o => o.in && o.id !== id);
  others.forEach(o => send(o.conn, { t: 'neu', id, name: g.name, mic: g.mic, cam: g.cam }));
  send(g.conn, {
    t: 'rein', host: { id: hostId(), name: myName(), mic: M.mic && M.hasA, cam: M.cam && M.hasV },
    peers: others.map(o => ({ id: o.id, name: o.name, mic: o.mic, cam: o.cam })),
    st: { i: S.at, mode: S.mode },
  });
  toast(g.name + ' ist dabei', 2400);
  layout(); updateBar();
}
function deny(id) {
  const g = H.guests.get(id); unknock(id);
  if (!g) return;
  send(g.conn, { t: 'nein' });
  H.guests.delete(id);
  setTimeout(() => { try { g.conn.close(); } catch (e) { /* zu */ } }, 400);
}
function guestClosed(conn) {
  const g = H.guests.get(conn.peer);
  if (g && g.conn === conn) dropGuest(conn.peer);
}
function dropGuest(id) {
  const g = H.guests.get(id); if (!g) return;
  H.guests.delete(id); unknock(id);
  if (!g.in) return;
  removePerson(id);
  sendAll({ t: 'weg', id });
  if (!H.ending) toast(g.bye ? g.name + ' hat aufgelegt' : g.name + ' ist raus – mit dem Link kommt ' + g.name + ' automatisch wieder rein', 4200);
  updateBar();
}
function knock(g) {
  unknock(g.id);
  const el = mk(`<div class="kn" data-id=""><span class="kav"></span><p><b></b> möchte rein</p><button class="yes">Reinlassen</button><button class="no">Nein</button></div>`);
  el.dataset.id = g.id;
  $('b', el).textContent = g.name; $('.kav', el).textContent = g.name.charAt(0).toUpperCase();
  $('.yes', el).onclick = () => admit(g.id);
  $('.no', el).onclick = () => deny(g.id);
  knockEl.appendChild(el);
  chime();
  body.classList.add('ui');
}
function unknock(id) { $$('.kn', knockEl).forEach(el => { if (el.dataset.id === id) el.remove(); }); }
function chime() {
  const ac = audioCtx(); if (!ac) return;
  const t = ac.currentTime;
  [[784, 0], [1175, .13]].forEach(([f, d]) => {
    const o = ac.createOscillator(), g = ac.createGain();
    o.type = 'sine'; o.frequency.value = f;
    g.gain.setValueAtTime(0, t + d); g.gain.linearRampToValueAtTime(.14, t + d + .02); g.gain.exponentialRampToValueAtTime(.0001, t + d + .7);
    o.connect(g); g.connect(ac.destination); o.start(t + d); o.stop(t + d + .75);
  });
}
function copyLink() {
  const done = () => toast('Link kopiert – schick ihn deinem Gast', 2400);
  try { navigator.clipboard.writeText(guestLink()).then(done, fallback); } catch (e) { fallback(); }
  function fallback() { openSetup('host'); const i = $('#slink'); i.focus(); i.select(); toast('Link markiert – jetzt kopieren', 2400); }
}
$('#scopy').onclick = copyLink;
$('#cb-copy').onclick = copyLink;
$('#snew').onclick = () => {
  if (S.call) { toast('Während des Calls bleibt der Link gleich'); return; }
  room = rnd(7); store.set('raum', room); fillLink(); toast('Neuer Link ist fertig');
};
function fillLink() {
  $('#slink').value = guestLink();
  $('#swa').href = 'https://wa.me/?text=' + encodeURIComponent('Hier ist der Link zu unserem Gespräch: ' + guestLink());
}
// Folienwechsel und Face to Face an alle schicken
hooks.change = st => { if (ROLE === 'host' && S.call) sendAll({ t: 'zustand', i: st.i, mode: st.mode, how: st.how || '' }); view(); };

/* ---------- Gast ---------- */
const G = { peer: null, conn: null, id: ss.get('gid') || PREFIX + 'g-' + rnd(12), phase: 'lobby', timer: 0 };
ss.set('gid', G.id);
let pend = null;
function guestStart() {
  if (!Peer) { setState('Der Call-Baustein konnte nicht geladen werden. Bitte Seite neu laden.'); return; }
  G.phase = 'knock'; sGo.disabled = true; sAlt.hidden = true;
  setState('Du klopfst an …');
  if (G.peer && !G.peer.destroyed) { if (G.peer.open) knockHost(); return; }
  const peer = G.peer = new Peer(G.id, PEER_OPTS);
  peer.on('open', () => { if (G.phase === 'knock' || G.phase === 'lost') knockHost(); });
  peer.on('call', call => {
    const md = call.metadata || {};
    if (G.phase !== 'call' || md.raum !== room || !idOk(call.peer)) { call.close(); return; }
    if (!people.has(call.peer)) addPerson(call.peer, md.name || 'Gast');
    call.answer(M.stream); wireCall(call, false);
  });
  peer.on('disconnected', () => {
    if (G.phase === 'end' || peer.destroyed) return;
    setTimeout(() => { if (!peer.destroyed && peer.disconnected) peer.reconnect(); }, 1500);
  });
  peer.on('error', e => {
    if (e.type === 'peer-unavailable') {
      if (G.phase === 'knock') setState('Dein Gesprächspartner ist noch nicht online. Bleib einfach hier – du kommst automatisch rein, sobald es losgeht.');
      if (G.phase === 'knock' || G.phase === 'lost') retry(4000);
    } else if (e.type === 'unavailable-id') {
      G.id = PREFIX + 'g-' + rnd(12); ss.set('gid', G.id); peer.destroy(); G.peer = null; guestStart();
    } else if (e.type === 'browser-incompatible') {
      setState('Dieser Browser kann keine Videocalls. Nimm Chrome, Edge oder Safari.'); sGo.disabled = false;
    } else if (G.phase !== 'end') {
      if (G.phase === 'knock') setState('Keine Verbindung zum Call-Dienst – ich versuche es weiter …');
      retry(5000);
    }
  });
}
function retry(ms) {
  clearTimeout(G.timer);
  G.timer = setTimeout(() => {
    if (G.phase !== 'knock' && G.phase !== 'lost') return;
    if (!G.peer || G.peer.destroyed) { G.peer = null; guestStart(); } else if (G.peer.disconnected) G.peer.reconnect(); else knockHost();
  }, ms);
}
function knockHost() {
  clearTimeout(G.timer);
  if (G.conn) { const c = G.conn; G.conn = null; try { c.close(); } catch (e) { /* zu */ } }
  const conn = G.conn = G.peer.connect(hostId(), { reliable: true });
  if (!conn) { retry(4000); return; }
  conn.on('open', () => send(conn, { t: 'hallo', name: myName(), mic: M.mic && M.hasA, cam: M.cam && M.hasV }));
  conn.on('data', d => { if (conn === G.conn) onGuestData(d); });
  conn.on('close', () => {
    if (conn !== G.conn) return;
    if (G.phase === 'call') { G.phase = 'lost'; toast('Verbindung unterbrochen – verbinde neu …', 4000); retry(1500); }
    else if (G.phase === 'knock') retry(4000);
  });
  G.timer = setTimeout(() => { if (!conn.open && (G.phase === 'knock' || G.phase === 'lost')) knockHost(); }, 9000);
}
function onGuestData(d) {
  if (!d || typeof d !== 'object') return;
  if (d.t === 'rein') {
    const first = !S.call;
    G.phase = 'call'; clearTimeout(G.timer);
    const h = d.host || {};
    if (!idOk(h.id)) return;
    const hp = addPerson(h.id, h.name || 'Gastgeber'); hp.mic = !!h.mic; hp.cam = !!h.cam; paint(hp);
    const peers = Array.isArray(d.peers) ? d.peers.filter(p => p && idOk(p.id)).slice(0, 8) : [];
    for (const o of peers) { const p = addPerson(o.id, o.name || 'Gast'); p.mic = !!o.mic; p.cam = !!o.cam; paint(p); }
    callPeer(h.id); peers.forEach(o => callPeer(o.id));
    if (first) enterCallGuest(d.st || {}); else { toast('Wieder verbunden', 1800); apply(d.st || {}); }
  } else if (d.t === 'nein') {
    G.phase = 'lobby'; sGo.disabled = false; sAlt.hidden = false;
    setState('Gerade geht es leider nicht. Versuch es gleich nochmal.');
  } else if (d.t === 'zustand') apply(d);
  else if (d.t === 'medien') {
    const p = idOk(d.id) && people.get(d.id);
    if (p) { p.mic = !!d.mic; p.cam = !!d.cam; setName(p, d.name); paint(p); }
  } else if (d.t === 'neu') {
    if (!idOk(d.id) || d.id === G.id) return;
    const p = addPerson(d.id, d.name || 'Gast'); p.mic = !!d.mic; p.cam = !!d.cam; paint(p);
  } else if (d.t === 'weg') {
    if (idOk(d.id)) removePerson(d.id);
  } else if (d.t === 'ende') guestEnd();
}
function apply(st) {
  const i = Math.max(0, Math.min(A.N - 1, st.i | 0));
  pend = { i, mode: st.mode === 'f2f' ? 'f2f' : 'deck', how: st.how === 'jump' ? 'jump' : '' };
  tryApply();
}
function tryApply() {
  if (!pend || S.busy || ROLE !== 'guest' || !S.call) return;
  const st = pend; pend = null;
  if (st.mode === 'f2f') {
    if (S.mode !== 'f2f') { A.setSlide(st.i); A.toF2F(); } else if (st.i !== S.i) { A.setSlide(st.i); A.ui(); }
  } else if (S.mode === 'f2f') { A.setSlide(st.i); A.toDeck(); }
  else if (st.i !== S.i) A.go(st.i, st.how === 'jump' || Math.abs(st.i - S.i) > 1 ? 'jump' : undefined);
  view();
}
hooks.idle = () => { view(); tryApply(); };
function enterCallGuest(st) {
  closeSetup();
  S.call = true; body.classList.add('incall');
  addPerson('me', myName(), true); refreshSelf();
  const i = Math.max(0, Math.min(A.N - 1, st.i | 0));
  A.setSlide(i); S.mode = st.mode === 'f2f' ? 'f2f' : 'deck'; S.busy = true;
  A.ui(); view(); updateButtons(); updateBar(); wake();
  // der große Logo-Auftritt – jetzt für den Gast
  setTimeout(() => A.logoTransition(null, S.mode === 'f2f' ? A.f2f : A.deckEl, true, () => {
    S.busy = false; A.playVideos(); A.ui(); view(); layout(); tryApply();
  }), 380);
}
function guestEnd() {
  G.phase = 'end'; clearTimeout(G.timer);
  for (const id of [...people.keys()]) removePerson(id);
  if (G.peer) { try { G.peer.destroy(); } catch (e) { /* zu */ } G.peer = null; }
  if (M.real) { M.real.getTracks().forEach(t => t.stop()); M.real = null; buildSend(); }
  S.call = false; body.classList.remove('incall');
  updateBar(); openSetup('end');
}

/* ---------- Gemeinsam: in den Call und wieder raus ---------- */
function enterCall() {
  closeSetup();
  S.call = true; body.classList.add('incall');
  addPerson('me', myName(), true); refreshSelf();
  layout(); updateBar(); updateButtons(); wake();
  toast('Du bist online – schick deinem Gast den Link', 3200);
  if (S.mode === 'deck' && !S.busy) A.toF2F(); else A.ui();
}
function leaveCall() {
  H.ending = true;
  sendAll({ t: 'ende' });
  const peer = H.peer; H.peer = null;
  setTimeout(() => {
    for (const c of calls.values()) { try { c.close(); } catch (e) { /* zu */ } }
    calls.clear();
    if (peer) try { peer.destroy(); } catch (e) { /* zu */ }
  }, 400);
  for (const id of [...people.keys()]) removePerson(id);
  H.guests.clear(); H.known.clear(); ss.set('known', '[]');
  $$('.kn', knockEl).forEach(el => el.remove());
  if (M.real) { M.real.getTracks().forEach(t => t.stop()); M.real = null; buildSend(); }
  S.call = false; body.classList.remove('incall');
  layout(); updateBar(); updateButtons(); A.ui();
  toast('Call beendet', 2000);
}
let wl = null;
async function wake() { try { if (navigator.wakeLock && S.call) wl = await navigator.wakeLock.request('screen'); } catch (e) { /* egal */ } }
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && S.call) wake(); });
addEventListener('beforeunload', e => {
  if (!S.call) return;
  if (ROLE === 'guest') { send(G.conn, { t: 'tschuess' }); return; }
  e.preventDefault(); e.returnValue = '';
});
addEventListener('pagehide', () => { if (S.call && ROLE === 'guest') send(G.conn, { t: 'tschuess' }); });

let turnHint = false;
function view() {
  body.classList.toggle('f2fv', S.mode === 'f2f');
  if (ROLE === 'guest' && S.call && S.mode === 'deck' && !turnHint && innerHeight > innerWidth * 1.2) {
    turnHint = true; setTimeout(() => toast('Tipp: Dreh dein Handy quer – dann werden die Folien größer', 4200), 1200);
  }
}

/* ---------- Leiste, Knöpfe, Status ---------- */
function updateBar() {
  const rs = remotes();
  bar.hidden = !S.call;
  bar.classList.toggle('wait', S.call && ROLE === 'host' && !rs.length);
  $('span', bar).textContent = !S.call ? '' : rs.length ? 'Im Call mit ' + rs.map(p => p.name).join(', ') : 'Online · warte auf deinen Gast';
  $('#cb-copy').hidden = ROLE !== 'host';
  layout();
}
function updateButtons() {
  bMic.setAttribute('aria-pressed', String(M.mic && M.hasA));
  $('#b-cam').setAttribute('aria-pressed', String(S.call ? M.cam && M.hasV : !!S.cam));
  bCall.classList.toggle('end', S.call || ROLE === 'guest');
  $('b', bCall).textContent = S.call || ROLE === 'guest' ? 'Auflegen' : 'Call';
  bCall.title = S.call || ROLE === 'guest' ? 'Call beenden' : 'Videocall starten';
}
function sendMedia() {
  const m = { mic: M.mic && M.hasA, cam: M.cam && M.hasV, name: myName() };
  if (ROLE === 'host') sendAll({ t: 'medien', id: hostId(), ...m }); else send(G.conn, { t: 'medien', ...m });
}
function toggleMic() {
  if (!M.hasA) { toast('Kein Mikrofon an – erlaub es oben in der Adresszeile und lade neu', 3600); return; }
  M.mic = !M.mic; M.real.getAudioTracks().forEach(t => { t.enabled = M.mic; });
  sendMedia(); refreshSelf(); toast(M.mic ? 'Mikro an' : 'Mikro aus', 1300);
}
async function toggleCamCall() {
  if (!M.hasV) {
    const r = await getMedia();
    if (!M.hasV) { toast(MEDIA_ERR[r] || MEDIA_ERR.fail, 5000); return; }
    M.cam = true; buildSend(); sendMedia(); return;
  }
  M.cam = !M.cam; M.real.getVideoTracks().forEach(t => { t.enabled = M.cam; });
  sendMedia(); refreshSelf(); A.ui(); toast(M.cam ? 'Kamera an' : 'Kamera aus', 1300);
}
hooks.mic = toggleMic;
hooks.cam = toggleCamCall;
hooks.camOn = () => M.cam && M.hasV;
bMic.onclick = toggleMic;
let sure = 0;
bCall.onclick = () => {
  if (ROLE === 'host' && !S.call) { openSetup('host'); return; }
  if (ROLE === 'guest' && !S.call) return;
  if (!bCall.classList.contains('sure')) {
    bCall.classList.add('sure'); $('b', bCall).textContent = 'Wirklich auflegen?';
    clearTimeout(sure); sure = setTimeout(() => { bCall.classList.remove('sure'); updateButtons(); }, 3200);
    return;
  }
  bCall.classList.remove('sure'); clearTimeout(sure);
  if (ROLE === 'host') leaveCall(); else { send(G.conn, { t: 'tschuess' }); setTimeout(guestEnd, 150); }
};

/* ---------- Vorschau-Fenster (Start für Präsentierer und Gast, Abschied für den Gast) ---------- */
const TXT = {
  host: { eye: 'Videocall', h: 'Call starten', sub: 'Schick deinem Gast den Link. Damit kommt er direkt in deine Präsentation – mit Kamera und Mikro. Du lässt ihn mit einem Klick rein.', go: 'Call starten', alt: 'Ohne Kamera starten' },
  guest: { eye: 'Work and Travel Guide', h: 'Schön, dass du da bist.', sub: 'Gleich geht’s los: Du siehst die Präsentation live, und ihr könnt euch sehen und hören. Erlaub dafür einmal Kamera und Mikro.', go: 'Jetzt beitreten', alt: 'Ohne Kamera beitreten' },
  end: { eye: 'Work and Travel Guide', h: 'Danke fürs Gespräch!', sub: 'Schön, dass du dabei warst. Bis bald – und viel Vorfreude auf Australien.', go: 'Nochmal beitreten', alt: '' },
};
function openSetup(mode) {
  const t = TXT[mode];
  setup.className = 'panel ' + mode; setup.hidden = false;
  $('.s-eye', setup).textContent = t.eye; $('.s-h', setup).textContent = t.h; $('.s-sub', setup).textContent = t.sub;
  sGo.textContent = t.go; sAlt.textContent = t.alt;
  $('#sname').value = nameOk(store.get('name', ''));
  if (mode === 'host') fillLink();
  const ready = !!M.real || mode === 'end';
  sAllow.hidden = ready; sGo.hidden = !ready; sAlt.hidden = ready || !t.alt; sGo.disabled = false;
  setState('');
  if (mode === 'host' && (!BASE || window.self !== window.top)) setState('Hinweis: Der Call geht nur über die Online-Adresse der Präsentation, nicht in einer Vorschau.');
  body.classList.add('ui');
  setTimeout(() => (ready ? sGo : sAllow).focus(), 60);
}
function closeSetup() {
  if (setup.hidden) return;
  setup.classList.add('out');
  setTimeout(() => { setup.hidden = true; setup.classList.remove('out'); }, 380);
}
$('#sclose').onclick = () => { if (ROLE === 'host') { closeSetup(); if (!S.call && M.real) { M.real.getTracks().forEach(t => t.stop()); M.real = null; buildSend(); } } };
setup.addEventListener('keydown', e => { if (e.key === 'Escape' && ROLE === 'host') { $('#sclose').click(); } e.stopPropagation(); });
$('#sname').addEventListener('input', e => {
  store.set('name', nameOk(e.target.value));
  const p = people.get('me'); if (p) setName(p, myName());
});
sAllow.onclick = async () => {
  audioCtx();
  sAllow.disabled = true; setState('Dein Browser fragt gleich nach Kamera und Mikro – bitte erlauben.');
  const r = await getMedia();
  sAllow.disabled = false;
  if (r === 'ok') { sAllow.hidden = true; sGo.hidden = false; sAlt.hidden = true; setState(M.hasV ? '' : 'Ohne Kamera, aber mit Mikro.'); sGo.focus(); }
  else { setState(MEDIA_ERR[r] || MEDIA_ERR.fail); sAlt.hidden = false; }
};
sAlt.onclick = () => { audioCtx(); buildSend(); go(); };
sGo.onclick = () => { audioCtx(); go(); };
function go() {
  store.set('name', nameOk($('#sname').value));
  if (setup.classList.contains('end')) { location.reload(); return; }
  if (!M.stream) buildSend();
  if (ROLE === 'host') hostStart(); else guestStart();
}

/* ---------- Start ---------- */
hooks.boot = () => {
  if (ROLE !== 'guest') return false;
  S.guest = true; body.classList.add('guest');
  A.closePanels();
  openSetup('guest');
  return true;
};
if (ROLE === 'guest') { S.guest = true; body.classList.add('guest'); }
updateButtons(); updateBar();
}
