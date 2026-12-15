// Generated from crates/core by `cargo test -p wtg-core --features ts`. Do not edit by hand.

export type Pid = string;

export type Input = { "type": "init", url: string, room: string, name: string, hostToken: string | null, sessionToken: string | null, build: string, 
/**
 * The browser can do WebRTC and the shell will run media.
 */
media: boolean, 
/**
 * Random seed for backoff jitter.
 */
seed: number, red: boolean, simulcast: boolean, 
/**
 * The deck version this page shows (deviation 27); sent in `hello`. Empty: unknown.
 */
deck: string, } | { "type": "connect" } | { "type": "knock" } | { "type": "admit", pid: Pid, } | { "type": "deny", pid: Pid, } | { "type": "present", slide: number, mode: Mode, how: How, } | { "type": "media_state", mic: boolean, cam: boolean, } | { "type": "name", name: string, } | { "type": "price", price: Price, } | { "type": "place", slide: number, at: Place | null, } | { "type": "layout", tiles: Array<Tile>, } | { "type": "hangup" } | { "type": "unload" } | { "type": "retry" } | { "type": "ws_opened" } | { "type": "ws_message", text: string, } | { "type": "ws_closed" } | { "type": "timer", id: string, } | { "type": "online" } | { "type": "visibility", visible: boolean, } | { "type": "offer_ready", gen: number, sdp: string, } | { "type": "negotiation_failed", gen: number, } | { "type": "pc_state", state: string, } | { "type": "stats", s: StatsSample, local: LocalStats, } | { "type": "first_audio", ms: number, };

export type LocalStats = { 
/**
 * Concealed audio samples / total samples in the last second.
 */
concealed1s: number | null, 
/**
 * Packets lost / expected, downlink, last second.
 */
lossDown1s: number | null, 
/**
 * Packets lost / expected, uplink (remote-inbound-rtp), last second.
 */
lossUp1s: number | null, };

export type Phase = "idle" | "connecting" | "green_room" | "knocking" | "in_call" | "reconnecting" | "ended" | "failed";

export type MediaPhase = "off" | "new" | "connecting" | "connected" | "restarting" | "failed";

export type Banner = "restoring" | "reconnecting" | "host_away" | "failed" | "uplink_paused";

export type Grade = "good" | "ok" | "weak";

export type KnockCard = { pid: Pid, name: string, };

export type View = { phase: Phase, role: Role | null, pid: Pid | null, 
/**
 * Admitted participants including oneself, in server order.
 */
roster: Array<Member>, knocks: Array<KnockCard>, hostOnline: boolean, banner: Banner | null, 
/**
 * A message key: an error code (`room_full`, …), `denied`, `ended`, `call_ended`.
 */
notice: string | null, 
/**
 * Whether the user asked to join (guest knocked / host started) and has not left.
 */
wantsCall: boolean, media: MediaPhase, gradeUp: Grade, gradeDown: Grade, 
/**
 * All incoming video paused by the audio-first policy.
 */
videoPaused: boolean, 
/**
 * Round trip to the server (ms), from ping/pong.
 */
rtt: number | null, 
/**
 * Estimated server clock minus local clock (ms).
 */
clockOffset: number | null, };

export type SendParams = { 
/**
 * Whether the camera upload is active at all.
 */
video: boolean, 
/**
 * Cap on the total video bitrate, bit/s.
 */
maxBitrate: number, 
/**
 * Max frame rate.
 */
maxFps: number, 
/**
 * Capture height to request (CPU limitation lowers this).
 */
captureHeight: number, 
/**
 * Opus target bitrate, bit/s.
 */
audioBitrate: number, };

export type Command = { "cmd": "ws_open", url: string, } | { "cmd": "ws_send", text: string, } | { "cmd": "ws_close" } | { "cmd": "set_timer", id: string, ms: number, } | { "cmd": "cancel_timer", id: string, } | { "cmd": "store", key: string, value: string | null, } | { "cmd": "view", view: View, } | { "cmd": "present", slide: number, mode: Mode, how: How, at: bigint, } | { "cmd": "price", price: Price | null, } | { "cmd": "places", list: Array<SlidePlace>, } | { "cmd": "place", slide: number, at: Place | null, } | { "cmd": "deck", deck: string, } | { "cmd": "joined", first: boolean, } | { "cmd": "toast", key: string, name: string | null, } | { "cmd": "slots", map: Array<SlotBinding>, } | { "cmd": "speakers", list: Array<Speaker>, } | { "cmd": "quality", list: Array<QualityRow>, } | { "cmd": "pc_create", iceServers: Array<IceServer>, red: boolean, simulcast: boolean, } | { "cmd": "pc_offer", gen: number, iceRestart: boolean, slots: number, } | { "cmd": "pc_answer", sdp: string, gen: number, } | { "cmd": "pc_close" } | { "cmd": "pc_send_active", active: boolean, } | { "cmd": "pc_publish", layers: Array<LayerCtl>, 
/**
 * Send the top layer at 1080p (spec 9.4, HD mode).
 */
hd: boolean, } | { "cmd": "pc_send_params", params: SendParams, } | { "cmd": "pc_jitter_target", ms: number, } | { "cmd": "reload" } | { "cmd": "log", msg: string, };

export type Role = "host" | "guest";

export type Mode = "deck" | "f2f";

export type How = "step" | "jump";

export type ConnState = "ok" | "weak" | "reconnecting";

export type Tile = { pid: Pid, w: number, h: number, };

export type StatsSample = { 
/**
 * Round trip to the server, ms.
 */
rtt: number | null, 
/**
 * Fraction of packets lost, uplink (as reported by the server via RTCP).
 */
lossUp: number | null, 
/**
 * Fraction of packets lost, downlink.
 */
lossDown: number | null, 
/**
 * Audio jitter, ms.
 */
jitter: number | null, 
/**
 * Sending bitrate, kbit/s.
 */
kbpsUp: number | null, 
/**
 * Receiving bitrate, kbit/s.
 */
kbpsDown: number | null, 
/**
 * Available outgoing bitrate estimated by the browser, kbit/s.
 */
availOut: number | null, 
/**
 * Frames decoded per second over all remote video.
 */
fpsDown: number | null, 
/**
 * Freezes in the last interval.
 */
freezes: number | null, 
/**
 * Concealed audio samples / total samples in the interval.
 */
concealed: number | null, 
/**
 * Selected candidate type: host, srflx, prflx, relay.
 */
cand: string | null, 
/**
 * Relay protocol if relayed: udp, tcp, tls.
 */
relay: string | null, 
/**
 * qualityLimitationReason of the camera sender.
 */
qlr: string | null, 
/**
 * Audio jitter buffer delay, ms.
 */
jbAudio: number | null, 
/**
 * Engine grade for up- and downlink.
 */
gradeUp: string | null, gradeDown: string | null, 
/**
 * Browser family, e.g. "chrome".
 */
browser: string | null, 
/**
 * Time from "Jetzt beitreten" to the first remote audio, ms (reported once).
 */
joinMs: number | null, };

export type IceServer = { urls: Array<string>, username?: string | null, credential?: string | null, };

export type Member = { pid: Pid, name: string, role: Role, mic: boolean, cam: boolean, conn: ConnState, };

export type SlotBinding = { slot: number, pid: Pid, };

export type Speaker = { pid: Pid, 
/**
 * 0..=100
 */
level: number, };

export type LayerCtl = { rid: string, active: boolean, maxBitrate: number, };

export type QualityRow = { pid: Pid, s: StatsSample, 
/**
 * Video layer the server currently sends of this participant to the host ("q","h","f","-").
 */
layer: string, 
/**
 * Server-side downlink estimate for this participant, kbit/s.
 */
est: number | null, };

export type Price = { 
/**
 * Full price incl. VAT, euro cents.
 */
total: number, 
/**
 * Offered price incl. VAT, euro cents (at most `total`).
 */
offer: number, 
/**
 * Monthly instalment for `offer`, whole euros.
 */
monthly: number, 
/**
 * Monthly instalment for `total`, whole euros (shown struck through).
 */
listMonthly: number, 
/**
 * Number of instalments.
 */
months: number, 
/**
 * Effective annual interest of the instalments, tenths of a percent.
 */
aprTenths: number, 
/**
 * Why this price: the chosen levels, the age and what each takes off. Absent from older presenters:
 * the slide then shows the card without the explanation.
 */
why?: PriceWhy, };

export type Place = { x: number, y: number, d: number, };

export type SlidePlace = { slide: number, at: Place, };

export type PriceWhy = { 
/**
 * Age in years (18..=35), or null when none (or no valid one) is entered.
 */
age: number | null, levels: Levels, 
/**
 * Per-factor amounts; absent when the price rule is not a sum of per-factor amounts.
 */
amounts?: Amounts, };

export type Levels = { work: number, degree: number, skill: number, english: number, };

export type Amounts = { work: number, degree: number, skill: number, english: number, age: number, };

export type ErrorCode = "room_not_found" | "room_full" | "lobby_full" | "denied" | "unauthorized" | "proto_version" | "rate_limited" | "duplicate_session" | "bad_message" | "call_ended" | "server_busy" | "internal";

