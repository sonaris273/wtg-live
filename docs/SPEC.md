# WTG Live v2 — Architecture and Implementation Spec

Status: approved for implementation · Branch: `claude/modest-newton-6kbiec` · Date: 2026-12-14

WTG Live is the live sales presentation of Work and Travel Guide: a presenter walks one guest (sometimes a
small group) through 19 slides and switches into a calm "Face to Face" view, with a built-in video call.
This document specifies how to rebuild the prototype as a production system whose call quality is on the
level of Google Meet for small rooms, and better than Meet in the places where a purpose-built app can be.

Contents

1. [Summary](#1-summary)
2. [The prototype and where it falls short](#2-the-prototype-and-where-it-falls-short)
3. [Goals, non-goals, quality targets](#3-goals-non-goals-quality-targets)
4. [Key decisions](#4-key-decisions)
5. [System overview](#5-system-overview)
6. [Tech stack](#6-tech-stack)
7. [Repository layout](#7-repository-layout)
8. [Control plane](#8-control-plane)
9. [Media plane (SFU)](#9-media-plane-sfu)
10. [Client](#10-client)
11. [Latency handling and adaptive quality](#11-latency-handling-and-adaptive-quality)
12. [Resilience and error handling](#12-resilience-and-error-handling)
13. [Presentation sync](#13-presentation-sync)
14. [Security and privacy](#14-security-and-privacy)
15. [Observability](#15-observability)
16. [Deployment and operations](#16-deployment-and-operations)
17. [Testing and verification](#17-testing-and-verification)
18. [Milestones and acceptance criteria](#18-milestones-and-acceptance-criteria)
19. [Open decisions for the owner](#19-open-decisions-for-the-owner)
20. [Risks](#20-risks)

---

## 1. Summary

- **Media goes through the browser's native WebRTC engine**, never through code we ship. It has hardware
  codecs, echo cancellation, an adaptive jitter buffer and congestion control that no WebAssembly pipeline can
  match today. This is also what Google Meet does.
- **A Rust server replaces PeerJS**: one static binary containing the signalling service, the room logic and a
  selective forwarding unit (SFU) built on the sans-IO WebRTC library `str0m`. Every participant holds exactly
  one connection, to the server. No public third-party broker, no mesh, no host-as-hub.
- **Rust compiled to WebAssembly runs in the client where it actually helps**: (a) the session engine — the
  state machine for connect, reconnect, negotiation and quality decisions, shared with the server's test suite
  and tested deterministically; (b) audio DSP in an AudioWorklet (noise suppression, voice activity).
- **The UI stays what it is**: the existing vanilla DOM/CSS presentation and its logo animation are ported
  behaviour-for-behaviour to TypeScript modules. All user-facing text stays German (du-form).
- **Slides are never sent as video.** Every client renders them natively and the server only syncs state. This
  is the main structural advantage over Meet screen sharing and it is kept and hardened.
- **Reliability is designed in**: control plane and media plane fail and recover independently, sessions resume
  from signed tokens (even across a server restart), ICE restarts instead of re-calls, an audio-first
  degradation ladder, and a relay fallback for networks that block UDP.
- **Everything is measurable**: quality targets in section 3 are enforced by automated tests that run real
  browsers against the real server with a built-in network impairment simulator.

## 2. The prototype and where it falls short

The prototype is a static site (GitHub Pages) of five files: `deck.js` (slide data), `logo.js` (vector logo),
`app.js` (slides, Face to Face, logo transition), `call.js` (video call), `app.css`.

What it does well and must be preserved:

- Slides and the logo transition render locally on every client; the presenter only sends `{slide, mode}`
  (`call.js:411`, `call.js:495-508`). Guests see pixel-perfect slides with zero video bandwidth.
- Friendly flow: guest link, green room with camera preview and mic meter, knock and admit, clear German
  error texts for every `getUserMedia` failure (`call.js:105-113`).
- Placeholder tracks so a participant without camera or mic still receives media (`call.js:60-71`).
- The deterministic animation timeline with a manual test hook (`app.js:117-134`).

Structural problems (each one is addressed in this spec):

| # | Problem | Where | Consequence |
|---|---------|-------|-------------|
| P1 | Signalling runs through the public PeerJS cloud broker | `call.js:20`, `lib/peerjs.min.js` | No SLA, no control, outages break every call |
| P2 | STUN only, no relay | `call.js:15-19` | Calls fail outright on symmetric NAT, many mobile and company networks (`call.js:271` just tells the user) |
| P3 | Full mesh: every participant connects to every other | `call.js:479` | Upload and CPU grow with each participant; quality collapses beyond 3 |
| P4 | The host browser is the signalling hub and the only source of truth | `call.js:293-372` | Host reload or network blip drops everyone; room state lives in one tab |
| P5 | Recovery is "call again" up to 2 times | `call.js:265-273` | No ICE restart, no session resume; network switch (Wi-Fi to mobile) kills the call |
| P6 | Re-admission trusts a client-chosen peer id | `call.js:283-284`, `call.js:328` | Anyone who learns an id is let in without knocking |
| P7 | No bandwidth or quality control | — | No simulcast, no layer selection, no audio priority, no stats, no adaptation |
| P8 | No measurement | — | Nobody can tell why a call was bad |
| P9 | No build, no tests, no types | — | Regressions are found by guests |

## 3. Goals, non-goals, quality targets

### 3.1 Goals

1. Voice that stays intelligible and uninterrupted when everything else degrades.
2. Lowest achievable latency for natural conversation.
3. Calls that connect from any network a browser can reach HTTPS from.
4. Automatic recovery from every transient failure, without user action and without losing the room.
5. Small rooms: optimised for 1:1, good up to 8 participants.
6. Zero install, zero account for guests; one link.
7. Operable by a non-engineer: one container, one config file, a health page.

### 3.2 Non-goals for v2

Recording, chat, screen sharing (slides are native), virtual backgrounds, rooms above 8, native mobile apps,
calendar integration, end-to-end encryption through the SFU (design leaves room, see 14.4).

### 3.3 Quality targets

"Regional" means both participants in Europe on healthy broadband or LTE, server in Germany. Targets are
verified as described in section 17.

| Metric | Target |
|--------|--------|
| Mouth-to-ear audio latency, regional | p50 ≤ 150 ms, p95 ≤ 250 ms |
| Glass-to-glass video latency, regional | p50 ≤ 200 ms, p95 ≤ 350 ms |
| Latency added by the server per packet | p50 < 1 ms, p99 < 5 ms |
| Join: "Jetzt beitreten" to first remote audio (transport pre-warmed) | p50 ≤ 1.0 s, p95 ≤ 2.5 s |
| Slide change, presenter to guest | p95 ≤ 100 ms plus network round trip |
| Audio at 10 % random packet loss | no audible dropouts |
| Audio at 20 % random packet loss | intelligible, video may pause |
| Network outage of 5 s | call resumes within 2 s of the network returning, no user action |
| Network switch (Wi-Fi ↔ mobile) | audio gap ≤ 3 s, no rejoin |
| Server restart or deploy | all rooms re-formed within 5 s, no user action |
| Call setup success across network types | ≥ 99.5 % with relay fallback configured |
| Video in 1:1 | 720p30 standard; 1080p30 when both sides have ≥ 3 Mbit/s; down to 180p at 150 kbit/s |
| Below ~100 kbit/s | audio only, automatically, with video returning by itself |
| Server capacity | ≥ 50 concurrent 1:1 calls on 1 vCPU (no transcoding) |
| Web payload before the call starts | JS ≤ 120 kB gzip, WASM core ≤ 150 kB gzip, DSP module lazy |

### 3.4 Where this beats Meet, and where it does not

Better: native slides at 60 fps and full resolution instead of a compressed screen share; all bandwidth goes
to voice and faces; transport is pre-warmed in the green room so admission is instant; 1:1 gets one
high-quality layer instead of a group-call compromise; no account, no app, a German flow built for one job.

Not better, stated honestly: Google runs hundreds of edge locations and ML audio enhancement in the cloud.
This system runs in one region by default. For participants far from that region the last-mile path decides
quality. Multi-region is a later, separate step (section 16.5).

## 4. Key decisions

Each decision lists what was chosen, why, and what was rejected.

**D1 — WebRTC is the media transport.** The browser's engine provides Opus with FEC, NetEQ, AEC3, hardware
video codecs and transport-wide congestion control, all native. *Rejected:* a custom WebTransport + WebCodecs
+ WASM pipeline. It would mean re-implementing jitter buffering, loss concealment and congestion control in
user space, with weaker echo-cancellation integration and uneven Safari support. Revisit when Media over QUIC
is broadly deployed; nothing here blocks that.

**D2 — SFU for every call, including 1:1.** One code path, one set of failure modes, reliable connectivity
(the server has a public address, so most NAT problems disappear), server-side quality control. The extra hop
costs a few milliseconds regionally, which is small next to the jitter buffer. *Rejected for v2:* mesh (P3),
and peer-to-peer for 1:1 with SFU fallback. The hybrid is the classic source of switching bugs; it is kept as
optional milestone M6, to be built only if measurements on real calls show a gain worth having.

**D3 — The SFU is written in Rust on `str0m`.** Pure Rust, sans-IO (no hidden threads or sockets, so the whole
media plane is deterministic and unit-testable), one static binary, one UDP port for all clients.
*Rejected:* LiveKit (Go; excellent and the lowest-risk route, but a separate system to operate and far wider
than this scope), mediasoup (C++ worker with Rust bindings; proven but a heavier build and less control),
`webrtc-rs` (not sans-IO, harder to test and reason about). See the decision gate in section 18: if the
custom SFU misses its quality gates at M2, LiveKit replaces the media plane and everything else stays.

**D4 — One RTCPeerConnection per client, only the client makes offers, receive slots are pre-negotiated.**
A single transport halves handshake time. One-sided offering removes negotiation glare by construction.
Pre-negotiated receive slots mean a participant joining or leaving needs no SDP exchange at all.

**D5 — Rust/WASM in the client is used for logic and DSP, not for media transport.** The session engine is
the hardest part to get right (reconnects, races, ordering) and benefits most from Rust's type system and
from deterministic simulation tests shared with the server. Audio DSP is the one place where WASM improves
on what the browser gives.

**D6 — Control messages travel over a WebSocket, not a data channel.** State sync must keep working while
media is being re-established, and the reverse. Two independent channels give independent recovery.

**D7 — The server is the source of truth for room and presentation state; signed tokens make it rebuildable.**
Clients carry signed session tokens. After a server restart, the room re-forms from the tokens the clients
present; no database is needed.

**D8 — The UI is ported, not rewritten.** Vanilla TypeScript, no framework. The existing look, timing and
German copy are requirements, and a framework would add weight for no user benefit.

## 5. System overview

```mermaid
flowchart LR
  subgraph Browser["Browser (presenter or guest)"]
    UI["UI: slides, Face to Face, logo transition (TypeScript)"]
    Shell["IO shell (TypeScript): WebSocket, RTCPeerConnection, devices, timers"]
    Core["Session engine (Rust → WASM, sans-IO)"]
    DSP["Audio worklet (Rust → WASM): denoise, VAD"]
    RTC["Native WebRTC engine"]
    UI <--> Shell
    Shell <--> Core
    Shell --> DSP --> RTC
    Shell <--> RTC
  end
  subgraph Server["wtg-live-server (Rust, one binary)"]
    HTTP["HTTP + static files (axum)"]
    SIG["Signalling + room logic (sans-IO)"]
    SFU["SFU (str0m, sans-IO) + UDP driver (tokio)"]
    MET["Metrics, call summaries"]
    SIG <--> SFU
    SIG --> MET
    SFU --> MET
  end
  Shell -- "WSS /ws (JSON)" --> SIG
  RTC -- "SRTP over UDP (one port)" --> SFU
  RTC -. "fallback: TURN over TLS 443" .-> TURN["TURN relay"] -.-> SFU
  Browser -- "HTTPS" --> HTTP
```

Join sequence (guest):

```mermaid
sequenceDiagram
  participant G as Guest
  participant S as Server
  participant H as Host
  G->>S: WSS hello(room, name)
  S-->>G: welcome(pid, tokens, iceServers)
  Note over G,S: green room — transport pre-warms
  G->>S: offer (send audio+video inactive, recv slots)
  S-->>G: answer (+ server candidates)
  Note over G,S: ICE + DTLS complete, no media flows yet
  G->>S: knock
  S->>H: knock(pid, name)
  H->>S: admit(pid)
  S-->>G: joined(snapshot: roster, presentation, slot map)
  S-->>H: participant_joined + slot_map
  Note over G,S: encodings go active, media flows within one round trip
```

## 6. Tech stack

Versions are resolved at implementation time: pin the newest stable release of each, commit `Cargo.lock`
and `package-lock.json`, and read the current docs of each crate before using it rather than relying on
remembered APIs (`str0m` in particular moves quickly).

| Area | Choice | Notes |
|------|--------|-------|
| Server language | Rust (stable, edition 2024) | `#![forbid(unsafe_code)]` in all our crates |
| Async runtime | `tokio` | multi-thread; the SFU hot loop on a dedicated task |
| HTTP and WebSocket | `axum` (+ `tower-http`) | static files, `/ws`, `/api/*`, `/healthz`, `/metrics` |
| WebRTC stack (server) | `str0m` | ICE-lite, DTLS-SRTP, RTP/RTCP, TWCC, send-side bandwidth estimation |
| Serialisation | `serde` + `serde_json` | JSON text frames; debuggability over bytes |
| Tokens | HMAC-SHA256 (`hmac`, `sha2`), base64url | no JWT library needed |
| Logging | `tracing` + JSON formatter | one event per line |
| Metrics | `metrics` + Prometheus exporter | |
| Config | TOML file + env overrides (`figment` or equivalent) | |
| Client language | TypeScript (strict) | no UI framework |
| Bundler | Vite | hashed assets, immutable caching |
| WASM toolchain | `wasm32-unknown-unknown`, `wasm-bindgen` (core), plain `cdylib` exports (DSP), `wasm-opt -Oz` | |
| Noise suppression | `nnnoiseless` (pure-Rust RNNoise) | in an AudioWorklet |
| End-to-end tests | Playwright + Chromium with fake media devices | |
| Deployment | Docker (multi-stage, static binary on distroless), Docker Compose, Caddy for TLS | |
| Relay | TURN over TLS 443 — managed (Cloudflare Realtime TURN) or self-hosted `coturn` | configurable |

## 7. Repository layout

The prototype on `main` keeps running on GitHub Pages untouched until cutover.

```
Cargo.toml                 workspace
crates/
  proto/                   wtg-proto     messages, ids, error codes, tokens (shared by server and client)
  core/                    wtg-core      client session engine, sans-IO; native for tests, wasm for the browser
  dsp/                     wtg-dsp       denoise + VAD + level; wasm cdylib for the AudioWorklet
  room/                    wtg-room      server room and admission logic, sans-IO
  sfu/                     wtg-sfu       media plane on str0m, sans-IO forwarding logic + impairment simulator
  server/                  wtg-server    binary: axum, tokio UDP driver, config, metrics, static files
  sim/                     wtg-sim       deterministic simulation tests: N engines + room logic, fault injection
web/
  index.html
  src/
    ui/                    deck.ts, stage.ts, logo-transition.ts, f2f.ts, panels.ts, toast.ts   (ported)
    call/                  shell.ts (IO), devices.ts, tiles.ts, setup.ts, quality-overlay.ts
    worklets/              denoise.worklet.ts
    i18n/de.ts             every user-facing string
    wasm/                  generated bindings (git-ignored)
  public/                  folien/, video/, schrift/
e2e/                       Playwright tests and fixtures
deploy/                    Dockerfile, compose.yaml, Caddyfile, config.example.toml
docs/                      SPEC.md, PROTOCOL.md, OPERATIONS.md, MANUAL_TESTS.md, LIES_MICH.md (German, for the owner)
legacy/                    the prototype's index.html, app.js, call.js, app.css, lib/ — reference only
```

Dependency rule: `proto` depends on nothing of ours; `core`, `room`, `sfu` depend on `proto`; `server`
depends on `room` and `sfu`; `sim` depends on `core` and `room`. `core`, `room` and the forwarding logic in
`sfu` perform no IO and read no clock; time and randomness are passed in.

## 8. Control plane

### 8.1 Transport

WebSocket at `wss://<host>/ws`, JSON text frames, one message per frame. Every message is an object with a
`t` (type) field. The first client message must be `hello`. Application-level `ping`/`pong` every 5 s
(browsers cannot send WebSocket ping frames); either side closes after 15 s of silence.

`docs/PROTOCOL.md` is the normative message reference and is generated from, or checked against, the types in
`wtg-proto`. Unknown fields are ignored; unknown message types are answered with a non-fatal `error`.

### 8.2 Identities and tokens

- **Room id**: 12 characters from the prototype's unambiguous alphabet (`abcdefghjkmnpqrstuvwxyz23456789`),
  shown as `xxxx-xxxx-xxxx`. About 59 bits; guessing is additionally rate-limited and gated by admission.
- **Participant id** (`pid`): server-assigned, random, stable for a session across reconnects.
- **Tokens**: `base64url(json payload) + "." + base64url(HMAC-SHA256)`, signed with a server secret that is
  persisted on disk so tokens survive restarts. Payload: `kind`, `room`, `pid`, `role`, `call`, `iat`, `exp`.
  - `host` token: proves the right to run a room. Issued by `POST /api/rooms`. Long-lived (90 days).
  - `session` token: issued in `welcome`. Carries `admitted: true` once the host admits the guest.
    Valid for the current `call` id only, 12 h maximum.
- **Host authorisation**: creating a room requires a host access code (`Authorization: Bearer <code>`),
  configured on the server as a list of salted hashes. The presenter enters it once; the browser stores the
  resulting host token. Without this, anyone could use the server as a free relay.
- **Call id**: random, created when the host starts a call. Ending the call invalidates every admission.

This fixes P6: re-admission after a reload or reconnect is proven by a signed token, not by a claimed id.

### 8.3 HTTP API

| Route | Purpose |
|-------|---------|
| `POST /api/rooms` | host code → `{room, hostToken, guestUrl}`; also accepts an existing host token to rotate the room |
| `GET /api/rooms/:room` | `{exists, live}` for the guest page (no roster, no names) |
| `GET /api/ice` | short-lived ICE server list for a valid session token |
| `GET /healthz` | liveness and build info |
| `GET /metrics` | Prometheus; bound to localhost or protected by a token |
| `GET /*` | static web app; hashed assets `Cache-Control: immutable`, `index.html` `no-cache` |

Guest link: `https://<host>/r/<room>`. Host link: `https://<host>/` (the presenter's own room is remembered
locally, as in the prototype; "Neuen Link machen" rotates it).

### 8.4 Messages

Client → server

| `t` | Fields | Notes |
|-----|--------|-------|
| `hello` | `proto`, `room`, `name`, `token?`, `build`, `caps` | `token` is a host or session token when present |
| `knock` | — | guest asks to be admitted; implied for holders of an admitted session token |
| `admit` / `deny` | `pid` | host only |
| `offer` | `sdp`, `gen`, `iceRestart` | `gen` increases per offer; stale answers are dropped |
| `candidate` | `candidate`, `gen` | trickle ICE |
| `media` | `mic`, `cam` | intent and device state, for tile badges |
| `layout` | `tiles: [{pid, w, h}]` | rendered size in device pixels; drives layer selection |
| `present` | `slide`, `mode`, `how` | host only |
| `stats` | compact quality sample | every 5 s |
| `sync` | `rev` | request a fresh snapshot after a gap |
| `leave` | `reason` | deliberate hang-up |
| `end` | — | host ends the call for everyone |
| `ping` | `t` | |

Server → client

| `t` | Fields | Notes |
|-----|--------|-------|
| `welcome` | `pid`, `session`, `role`, `iceServers`, `serverTime`, `limits` | |
| `waiting` | `hostOnline` | guest is in the green room or has knocked |
| `knock` / `knock_gone` | `pid`, `name` | to the host |
| `denied` | — | |
| `joined` | `rev`, `call`, `roster[]`, `presentation`, `slots[]`, `session` | full snapshot; also sent on resume |
| `roster` | `rev`, `joined[]`, `left[]`, `updated[]` | delta |
| `slots` | `rev`, `map: [{slot, pid}]` | which participant is on which receive slot |
| `answer` | `sdp`, `gen` | |
| `presentation` | `rev`, `slide`, `mode`, `how`, `at` | `at` = server time |
| `speakers` | `[{pid, level}]` | at most 5 Hz, only on change |
| `publish` | `layers: [{rid, active, maxBitrate}]`, `hd` | which simulcast layers to send; `hd`: capture 1080p (9.4, deviation 25) |
| `conn` | `pid`, `state` | `ok`, `weak`, `reconnecting` — for tile badges |
| `error` | `code`, `fatal`, `retryMs?` | codes in 12.4 |
| `going_away` | `retryMs` | server is restarting; reconnect after `retryMs` |
| `ended` | `by` | call finished |
| `pong` | `t`, `serverTime` | also used for clock offset |

Every state-changing server message carries `rev`, a per-room counter. A client that sees a gap sends `sync`
and receives a new `joined` snapshot. Snapshots are idempotent: applying one always yields the correct state.

### 8.5 Room lifecycle

```
(none) ──host hello──▶ Open ──host starts call──▶ Live ──host `end`──▶ Open
                         ▲                         │
                         └──── idle 12 h ──────────┴── host absent > 10 min ──▶ Ended
```

- A room is created in memory when its host connects with a valid host token (also after a server restart).
- Guests who arrive before the host wait in the green room with the socket open and are told the presenter
  is not online yet; they knock automatically when the host arrives.
- The host leaving does **not** end the call. The room stays live for 10 minutes, guests keep hearing each
  other and see "Dein Gesprächspartner verbindet sich neu …". This fixes P4.
- A second connection with the same `pid` replaces the first; the older tab is told
  `error{code: "duplicate_session", fatal: true}`.
- Limits (configurable): 8 participants per room, 10 waiting guests, 200 rooms.

### 8.6 Admission

Guests are never admitted automatically on first contact. `knock` shows the host the existing knock card
with chime. `admit` upgrades the guest's session token to `admitted`; from then on reconnects and reloads
skip the knock. `deny` closes the guest's socket after delivering `denied`. Knocks are rate-limited per
connection and per IP.

## 9. Media plane (SFU)

### 9.1 Transport

- One UDP socket on a configurable port (default 3478) serves all clients, IPv4 and IPv6. Packets are
  demultiplexed by remote address, falling back to the STUN username for new or migrated addresses.
- The server is ICE-lite with host candidates for its configured public addresses. No STUN server is needed
  for the client to reach it.
- Connectivity ladder, tried by ICE in parallel and chosen by priority:
  1. UDP directly to the SFU.
  2. TURN over UDP or TCP via the configured relay.
  3. TURN over TLS on port 443 — works wherever HTTPS works.
- Bundle everything on one transport, `rtcp-mux` only. No SCTP/data channel is negotiated.

### 9.2 Negotiation model

The client creates all transceivers, in a fixed order, and is the only offerer:

| m-line | Direction (client view) | Content |
|--------|------------------------|---------|
| 0 | sendonly | microphone, Opus |
| 1 | sendonly | camera, simulcast `q`, `h`, `f` |
| 2 + 2i | recvonly | receive slot *i* audio |
| 3 + 2i | recvonly | receive slot *i* video |

The initial offer contains 3 receive slots (a 4-person call). When the roster would exceed the slots, the
engine adds slots and re-offers; slots are never removed during a call. In its answer the server gives both
m-lines of slot *i* the same `msid`, so the browser keeps that participant's audio and video lip-synced.

The server binds participants to slots and announces the binding with `slots`. Binding a participant to a
free slot needs no SDP. Rules for the SFU when a slot's source changes: RTP sequence numbers continue,
timestamps continue with an offset, and video starts with a keyframe (requested from the publisher by PLI).
If a browser mishandles a re-bound slot, the fallback is to retire that slot and add a new one by re-offer.

Sender reports must be forwarded or regenerated so that receivers can map RTP time to wall-clock time;
without them lip sync breaks.

### 9.3 Audio

- Opus, 48 kHz, mono, 20 ms frames, in-band FEC on, DTX on, target 32 kbit/s (range 16–40).
- RED (redundant audio, RFC 2198) is negotiated when the browser offers it and forwarded unchanged to
  subscribers that negotiated it; for others the SFU strips RED to the primary Opus payload. (M3)
- Audio is forwarded packet for packet, never mixed, never decoded. With at most 8 participants every remote
  speaker has a slot; top-N speaker selection is not needed.
- Audio is exempt from the SFU's bandwidth allocation: it is always sent first (see 11.3).
- The `ssrc-audio-level` header extension feeds speaker detection on the server without decoding. The
  server publishes smoothed `speakers` updates; the UI's talking ring uses them for remote tiles and a local
  analyser (later: the DSP worklet's VAD) for the own tile.

### 9.4 Video

- Capture 1280×720 at 30 fps by default (the green room offers 1080p to presenters on desktop).
- Baseline codec: **VP8** simulcast with three layers and temporal scalability (`L1T3`), because it works
  identically in Chrome, Edge, Firefox and Safari. H.264 is offered as well for devices that only encode it
  in hardware. VP9/AV1 SVC is an M5 experiment behind a flag.

  | rid | Resolution | fps | Max bitrate |
  |-----|-----------|-----|-------------|
  | `f` | 1280×720 (1920×1080 in HD mode) | 30 | 1.7 Mbit/s (3.0 in HD) |
  | `h` | 640×360 | 30 | 500 kbit/s |
  | `q` | 320×180 | 15 | 150 kbit/s |

- **Layer selection per subscriber**: the SFU picks, for each slot, the smallest layer that covers the tile
  size reported in `layout`, capped by that subscriber's downlink estimate. Dropping temporal layers is the
  instant reaction (no keyframe needed); switching spatial layer follows at the next keyframe.
- **Publish control**: the SFU tells each publisher which layers anyone currently needs (`publish`). Unused
  layers are paused, so in a 1:1 call the whole uplink goes to the single layer the other side is watching.
- **Keyframes**: PLI/FIR from subscribers and layer switches are forwarded to the publisher, coalesced to at
  most one request per layer per 500 ms. No periodic keyframes.
- Forwarding mode: implement with `str0m`'s RTP-level API so packets are forwarded as they arrive, with
  sequence number, timestamp and (for VP8) picture-id continuity maintained across layer and source switches.
  A simpler frame-level implementation is acceptable for M2 if it passes M2's gates; RTP-level forwarding is
  required by M3.

### 9.5 Congestion control

- **Uplink** (client → SFU): the browser's own controller, fed by transport-wide feedback from the SFU.
- **Downlink** (SFU → client): the SFU's send-side estimator, fed by the client's transport-wide feedback,
  with pacing and probing (padding) before a subscriber is upgraded to a higher layer.
- **Allocation** per subscriber, in this order: all audio; lowest video layer for every visible tile; then
  upgrades, active speaker first. A subscriber whose estimate cannot carry even the lowest layer gets video
  paused per slot and is told so (`conn: weak`), so the UI can show "Bild pausiert – schwache Verbindung".
- Negotiated header extensions: `mid`, `rid`/`repaired-rid`, transport-wide-cc, `ssrc-audio-level`,
  video orientation, `playout-delay` (min 0 for video), `abs-capture-time` (for latency measurement).
- RTX and NACK for video in both directions; the SFU keeps a retransmission buffer of about 1 s per stream.

### 9.6 Structure

`wtg-sfu` is split in two:

- **Logic** (sans-IO): rooms, peers, slot binding, layer selection, allocation, keyframe coalescing. Driven
  by `handle_input(now, input) -> outputs`. Tested without sockets by connecting `str0m` instances to each
  other in memory.
- **Driver** (`wtg-server`): one tokio task owns the UDP socket and all `Rtc` instances, with a timer wheel
  for `str0m` timeouts. The control plane talks to it over bounded channels. No lock is taken on the packet
  path. Receive and send use batched syscalls where the platform offers them.

The **impairment simulator** sits between the socket and the logic: per peer and direction it can apply loss
(random and burst), delay, jitter, a rate cap and a blackhole. It is compiled only with the `test-hooks`
feature and driven by `POST /debug/impair`. It is the basis for the network tests in section 17.

## 10. Client

### 10.1 Structure

```
UI (TS)  ──intents──▶  Shell (TS)  ──inputs──▶  Engine (Rust/WASM)
   ▲                      │  ▲                        │
   └────view updates──────┘  └──────commands──────────┘
```

- **Engine** (`wtg-core`): a pure state machine. `engine.handle(input) -> commands[]`, JSON across the
  boundary. It owns: connection and resume logic, backoff, negotiation sequencing (`gen`), slot bookkeeping,
  roster and presentation replicas with `rev` tracking, the quality controller (11.4) and the mapping from
  failures to user-facing states. It performs no IO and never reads the clock; the shell passes time in.
- **Shell**: executes commands (open or close the WebSocket, create the peer connection, create an offer,
  apply an answer, set encoding parameters, start or cancel a timer) and feeds events back (socket open,
  message, close; ICE and connection state; track events; device changes; visibility; online/offline; stats).
  It contains no decisions.
- **UI**: the ported presentation plus call views. It receives view-model updates from the shell and sends
  intents (join, mic, camera, admit, next slide).

Inputs and commands are defined as Rust enums in `wtg-core` and exported as TypeScript types, so the two
sides cannot drift.

### 10.2 Session states

```
Idle → Connecting → GreenRoom → Knocking → InCall ⇄ Reconnecting → Ended
                         ▲          │ denied
                         └──────────┘
```

Media transport has its own sub-state inside `GreenRoom`, `Knocking`, `InCall`:
`New → Connecting → Connected ⇄ Restarting → Failed(rebuild)`.

### 10.3 Devices

- Constraints: audio `{echoCancellation, noiseSuppression, autoGainControl: true, channelCount: 1}`; video
  `{width: 1280, height: 720, frameRate: 30, facingMode: "user"}`; device ids remembered as in the prototype.
- Fallback order on failure as in the prototype: both → audio only → video only, with the same German
  explanations. Joining without any device is allowed.
- Switching camera or microphone uses `replaceTrack`: no renegotiation, no interruption.
- `devicechange` and track `ended` are handled: if the active device disappears (headset unplugged), switch
  to the default device and show a toast. Speaker selection via `setSinkId` where supported.
- `track.contentHint = "speech"` for the microphone. Audio encoding gets `priority: "high"`,
  `networkPriority: "high"`.
- Autoplay: if playback is blocked, the existing "Ton einschalten" card appears.
- Mobile: handle camera interruption when the page is backgrounded (tell others via `media`, resume on
  return), orientation changes, and the screen wake lock as in the prototype.

### 10.4 Audio DSP worklet (M5)

- Default is the browser's native noise suppression: it adds no latency.
- "Geräusche stärker filtern" switches the microphone path to
  `getUserMedia(noiseSuppression: false)` → `AudioWorkletNode` (RNNoise via `wtg-dsp`) → destination track.
  Cost: about 10 ms of algorithmic delay plus WebAudio buffering. It must be measured; the toggle ships only
  if the added mouth-to-ear delay stays under 30 ms.
- The WASM module is compiled on the main thread and transferred to the worklet. The processor re-blocks
  128-sample quanta into 480-sample frames, allocates nothing on the audio thread and bypasses itself if
  processing exceeds its time budget or the context is not at 48 kHz.
- The module also outputs voice-activity probability and level for the local talking indicator.

### 10.5 UI port

- Behaviour, layout, timing, keyboard shortcuts and copy are preserved exactly. `legacy/` is the reference.
- `app.js`, `deck.js`, `logo.js` become typed ES modules with the same logic; the global `window.WTG_*`
  objects become imports. The manual timeline hook (`__wtg.seek`, `__wtg.finish`) is kept for tests.
- `call.js` is replaced by `web/src/call/*`: the views (setup panel, tiles, bubbles, knock cards, call bar)
  are kept, the PeerJS logic is removed.
- All strings move to `i18n/de.ts`.
- New UI, in the existing visual language: connection badge per tile (weak, reconnecting), "Bild pausiert",
  a reconnecting banner, the host access code prompt, a quality overlay for the presenter (Shift+D).

## 11. Latency handling and adaptive quality

### 11.1 Budget (regional, healthy network)

| Stage | Audio | Video |
|-------|-------|-------|
| Capture and processing | 10–20 ms | 0–33 ms |
| Encode | ~26 ms (20 ms frame + look-ahead) | 5–15 ms |
| Uplink | 5–25 ms | 5–25 ms |
| SFU | < 1 ms | < 1 ms |
| Downlink | 5–25 ms | 5–25 ms |
| Jitter buffer | 20–60 ms (adaptive) | 0–30 ms |
| Decode and output | 10–30 ms | 5–25 ms |
| **Total** | **≈ 80–190 ms** | **≈ 30–155 ms** |

The network legs and the jitter buffer are the variable parts. The design therefore concentrates on a short,
stable path (9.1), on never making the jitter buffer grow needlessly (11.2), and on preventing congestion
rather than recovering from it (11.3).

### 11.2 Receive side

- Video receivers get `jitterBufferTarget = 0` and the server sets `playout-delay` min 0: render as soon as
  decodable.
- Audio keeps NetEQ's adaptive behaviour. The engine does not fight it; it only raises the target in steps
  when sustained jitter causes concealment, and lowers it again when the path is clean.
- Audio and video of one participant share a stream, so the browser aligns them.
- Clock offset to the server is estimated from `ping`/`pong` and used for synced slide media and for latency
  measurement.

### 11.3 Audio-first policy

Under pressure, quality is given up in this order, and restored in reverse:

1. Drop temporal layers of non-speaker tiles, then of the speaker.
2. Switch tiles to lower spatial layers.
3. Pause video on non-speaker tiles.
4. Pause all incoming video ("Bild pausiert – schwache Verbindung").
5. On the uplink: lower own video bitrate, then frame rate, then pause the camera upload (the user is told).
6. Audio bitrate down to 16 kbit/s.

Audio is never paused by the system. RED and FEC stay on throughout.

### 11.4 Quality controller (in the engine)

Input: one `getStats` sample per second (round trip, loss, jitter, available outgoing bitrate, frames
decoded and dropped, freezes, concealed audio samples, `qualityLimitationReason`, selected candidate type).
Output: connection grade per direction (`good`, `ok`, `weak`), uplink encoding changes, receive-side jitter
target changes, UI hints, and the 5-second `stats` report. It reacts to CPU limitation separately from
bandwidth limitation: on CPU limitation it lowers capture resolution and frame rate, not bitrate.
Hysteresis: degrade after 2 bad seconds, recover after 10 good ones.

### 11.5 Fast join

- The green room opens the socket, receives `welcome` and establishes ICE and DTLS while the user checks
  their camera. Encodings are inactive and the server forwards nothing until admission.
- On `joined` the engine activates the encodings; the server requests keyframes; media flows within one
  round trip.
- Slide images for the current and next slide are decoded ahead of time, as in the prototype.

## 12. Resilience and error handling

### 12.1 Principles

1. The control channel and the media transport recover independently. Losing one never tears down the other.
2. Every wait has a timeout; every retry has capped exponential backoff with jitter.
3. Recovery is automatic and silent for the first 2 seconds; after that the UI says what is happening.
4. The room outlives any single connection, including the host's and the server process's.
5. No failure leaves the user without a next step: a state, a message in German, and an action.

### 12.2 Failure matrix

| Failure | Detected by | Automatic action | User sees | Gives up |
|---------|-------------|------------------|-----------|----------|
| WebSocket drops | close event, or 15 s without `pong` | reconnect with backoff 0.25 → 8 s, resume with session token; media keeps flowing | after 2 s: "Verbindung wird wiederhergestellt …" | never while the page is open |
| ICE `disconnected` | connection state | wait 2 s, then ICE restart | tile badge "schwach" | — |
| ICE `failed` | connection state | ICE restart; after 2 failed restarts rebuild the peer connection | banner "Verbinde neu …" | after 60 s: message with "Nochmal versuchen" |
| Network change | `online`, connection change, candidate pair change | immediate ICE restart | nothing if under 2 s | — |
| UDP blocked | no direct candidate pair | relay candidates over TLS 443 are already in the race | nothing | if no relay is configured: clear message |
| Server restart or deploy | `going_away` or socket close | reconnect after `retryMs`; the room re-forms from tokens; the transport is rebuilt | "Verbinde neu …" for a few seconds | — |
| Host disappears | server-side timeout | room stays live 10 min | guests: "Dein Gesprächspartner verbindet sich neu …" | call ends after 10 min |
| Guest disappears | server-side timeout 15 s | tile marked reconnecting, removed after 60 s | tile badge, then toast | — |
| Page reload | — | session token in `sessionStorage`; rejoin without knocking | normal entry animation | — |
| Same session in two tabs | server | newest wins | old tab: "Der Call läuft in einem anderen Fenster" | — |
| Camera or mic fails mid-call | track `ended` / `mute` | switch to default device, else continue without | toast naming the device | — |
| Permission denied or device busy | `getUserMedia` error | offer to join without | the prototype's German texts | — |
| Autoplay blocked | `play()` rejection | — | "Ton einschalten" card | — |
| Weak downlink | SFU estimate, client stats | audio-first ladder (11.3) | "Bild pausiert – schwache Verbindung" | — |
| CPU overload | `qualityLimitationReason` | lower capture resolution and frame rate | nothing | — |
| Tab in background (mobile) | `visibilitychange` | tell others camera is paused; resume on return | others see avatar | — |
| Client build too old | `hello.proto` check | — | "Bitte Seite neu laden" with a button | — |
| Room full or unknown | server | — | clear message | — |
| Malformed message | validation | drop, count, `error` non-fatal; close on repeated abuse | nothing | — |

### 12.3 Server robustness

- All external input is length-limited and validated in `wtg-proto` before it reaches room logic.
- Bounded channels everywhere; a slow WebSocket client is disconnected instead of growing a queue.
- A panic in one room's handling is caught at the task boundary, logged with the room id, and ends only that
  room.
- Graceful shutdown on SIGTERM: stop accepting, send `going_away`, flush call summaries, exit.
- No `unwrap` or `expect` on anything derived from network input (enforced by clippy lints in CI).

### 12.4 Error codes

`room_not_found`, `room_full`, `lobby_full`, `denied`, `unauthorized`, `proto_version`, `rate_limited`,
`duplicate_session`, `bad_message`, `call_ended`, `server_busy`, `internal`. Each maps to one German
message in `i18n/de.ts` and to one engine transition. The mapping is tested for completeness.

## 13. Presentation sync

- The host applies slide changes locally at once (no round trip for the presenter) and sends `present`.
- The server validates the sender, stamps `rev` and `at`, stores the state and broadcasts `presentation`.
- Guests apply it through the existing queue (`pend` / `tryApply`): a change arriving during an animation is
  applied when the animation ends, and only the latest one counts.
- Late joiners and reconnecting clients get the state in the `joined` snapshot.
- If the host is offline the state stays as it is.
- M5: slide videos start in sync using the server timestamp and the clock offset, within about 100 ms.
- Offer price (deviation 26): slide 16 shows a live price card; the presenter sets the inputs in a panel
  only his page has, and the computed figures travel as `price` (stored with the call, in `joined`).

## 14. Security and privacy

1. HTTPS and WSS only; HSTS. Media is DTLS-SRTP between each client and the server.
2. The server sees media in memory only. Nothing is recorded or written to disk.
3. Tokens are signed and scoped (8.2). Host actions are checked server-side against the role in the token.
4. E2EE: not in v2. The SFU only forwards payloads, so frame encryption with encoded transforms can be added
   later without changing the architecture.
5. Abuse limits: per-IP limits on room creation, sockets, knocks and pre-warmed transports; unadmitted
   transports are closed after 10 minutes; caps on rooms and participants.
6. Web hardening: strict Content-Security-Policy (self only; `wasm-unsafe-eval` for WASM), no third-party
   scripts or fonts, `Permissions-Policy` limited to camera, microphone, fullscreen, wake lock;
   `X-Robots-Tag: noindex`.
7. Names are sanitised and length-limited on both ends and always inserted as text, never as HTML.
8. Privacy (GDPR): no accounts, no cookies, no analytics. Logs contain no names and no full IP addresses.
   Call summaries hold technical metrics only and are deleted after 30 days. Hosting in the EU.
9. Dependencies: `cargo deny` and `npm audit` in CI.

## 15. Observability

- **Logs**: JSON lines with `room`, `pid`, `call` on every event.
- **Metrics** (`/metrics`): rooms and participants; join time histogram; setup failures by reason; candidate
  type in use (direct, relay UDP, relay TLS); per-direction bitrate, loss, round trip, estimate; layer
  distribution; keyframe requests; forwarding delay histogram; WebSocket reconnects; ICE restarts; resumes.
- **Call summary**: one JSON line per ended call with duration and, per participant, browser family, candidate
  type, join time, average and worst round trip, loss, bitrate, freezes, concealment ratio, reconnect count
  and an estimated audio quality score. This answers "why was that call bad" after the fact (P8).
- **Presenter overlay** (Shift+D): live round trip, loss, bitrate and layer per participant.
- **Green-room check** (M5): a 3-second connectivity and bandwidth probe that tells the guest whether their
  connection is good, weak, or relayed, before they join.

## 16. Deployment and operations

1. **Artifact**: one Docker image with the static binary and the built web app.
2. **Compose**: `caddy` (TLS certificates, HTTP/2, reverse proxy for HTTP and WebSocket; HTTP/3 off so UDP 443
   stays free) and `wtg-live` (host networking for the UDP port). Optional `coturn` service.
3. **Config** (`config.toml` plus env): public URL, public IPv4/IPv6, UDP port, host access codes, token
   secret path, relay settings (`none`, `static-secret` for coturn, or `cloudflare`), limits, log level.
4. **Sizing**: a 2-vCPU, 4 GB VPS in Germany carries this workload many times over. Bandwidth for one 1:1
   call at 720p is about 4 Mbit/s through the server.
5. **Multi-region** (later): one server per region and a room-to-region assignment in the room id. Not needed
   until participants are regularly far from the server.
6. **Cutover**: deploy v2 to its own hostname, run real calls, then point the public link at it. The GitHub
   Pages prototype remains as the fallback until then.
7. **Docs**: `docs/OPERATIONS.md` (engineer) and `docs/LIES_MICH.md` (German, plain language: how to start,
   update, check health, and what to do when a guest cannot connect).

## 17. Testing and verification

| Layer | What | How |
|-------|------|-----|
| Unit | proto round trips, token signing and expiry, input validation, room rules, layer selection, allocation | `cargo test` |
| Engine | every state transition, every error code, backoff timing | `cargo test` on native `wtg-core` |
| Simulation | N engines against the room logic with random message drops, delays, reorders, disconnects and server restarts; invariants: everyone converges on the same roster and presentation, nobody is stuck, no admitted guest knocks twice | `wtg-sim`, seeded, thousands of runs in CI |
| SFU integration | `str0m` clients against the SFU logic in memory: forwarding, slot rebinding, layer switches, NACK/RTX, keyframe coalescing | `cargo test` |
| Browser end-to-end | real Chromium with fake camera and microphone against the real server | Playwright |
| Network behaviour | the end-to-end suite under the impairment simulator | Playwright + `/debug/impair` |
| Visual parity | key frames of the logo transition and each slide against the prototype, using the manual timeline hook | Playwright screenshots |
| Soak | 30-minute 3-party call; memory and CPU flat; no drift | script |
| Manual | Firefox, Safari on macOS, Safari on iOS, Chrome on Android; real networks incl. a UDP-blocked one | `docs/MANUAL_TESTS.md` checklist |

End-to-end scenarios (each asserts on `getStats`, not on the UI alone: packets and audio energy received,
frames decoded):

1. Host starts, guest knocks, is admitted; both receive audio and video; join-time target met.
2. Deny; guest sees the message and can knock again.
3. Three and four participants; slot map correct; everyone receives everyone.
4. Slide and Face to Face sync, including a change during an animation and a late joiner.
5. Guest reloads: back in without knocking. Host reloads: guests stay, host returns.
6. WebSocket killed: media continues, control resumes.
7. Media blackholed 5 s: ICE restart, media returns within target.
8. Server restarted mid-call: everyone is back within target.
9. 10 % and 20 % loss: audio concealment ratio stays under threshold; video degrades and recovers.
10. Downlink capped to 300 kbit/s then 80 kbit/s: layers step down, video pauses, audio continues; reverse on release.
11. Camera and microphone toggles, device switch, join without devices.
12. Latency: glass-to-glass measured with a time code rendered into the fake camera and read back from the
    received video; audio buffer delay from `getStats`.
13. Duplicate tab, room full, unknown room, old client.

Automated runs cover Chromium. Firefox and Safari are covered by the manual checklist; this limit is stated in
the test report rather than hidden.

CI (GitHub Actions): format, clippy with warnings denied, tests, WASM build with size check, web build with
size check, end-to-end suite.

## 18. Milestones and acceptance criteria

Each milestone ends with all its tests green, committed and pushed. A milestone is not done because the code
exists; it is done when its acceptance criteria are demonstrated.

**M0 — Foundation.** Workspace, toolchain, Vite build, prototype moved to `legacy/`, UI ported without the
call, server serves the app and `/healthz`. *Accept:* presentation behaves like the prototype (visual parity
tests), `cargo test` and web build pass.

**M1 — Control plane.** `wtg-proto`, tokens, rooms, green room, knock/admit/deny, presentation sync, resume,
`going_away`; engine in WASM driving the shell; simulation tests. No media yet. *Accept:* scenarios 2, 4, 5,
6, 13 pass with media stubbed; simulation suite passes 10,000 seeded runs.

**M2 — Media plane.** SFU with audio and single-layer video, receive slots, pre-warm, 2–4 participants,
`media`, `speakers`. *Accept:* scenarios 1, 3, 11 pass; join-time target met locally; server forwarding delay
target met. **Decision gate:** if audio or video forwarding is not stable in Chromium here, stop and switch
the media plane to LiveKit (server process plus its JS SDK behind the shell); the control plane, engine, UI
and tests stay.

**M3 — Quality and recovery.** Simulcast, layer selection, downlink estimation and allocation, publish
control, audio-first ladder, RED, quality controller, ICE restart, transport rebuild, device hot-swap,
impairment simulator. *Accept:* scenarios 7, 8, 9, 10, 12 pass with the targets of section 3.3.

**M4 — Production.** Relay integration, limits, security headers, metrics, call summaries, presenter overlay,
Docker image, Compose, Caddy, operations docs, CI. *Accept:* `docker compose up` yields a working call on a
clean machine; soak test passes; manual checklist written.

**M5 — Beyond Meet.** Green-room connection check, DSP worklet with measured latency, synced slide video,
1080p mode for 1:1, VP9/AV1 experiment. *Accept:* each feature ships only with its measurement.

**M6 — Optional.** Peer-to-peer path for 1:1 calls, behind a flag, only if real-call data justifies it.

## 19. Open decisions for the owner

These do not block implementation; defaults are in brackets.

1. **Hosting.** v2 needs a small server with a public IP (the prototype needed none). [A VPS in Germany,
   roughly 5–10 € per month.]
2. **Address.** Which hostname the live presentation should use. [Configurable; decided at cutover.]
3. **Where presenters are.** If presenters regularly call from Australia, a second region may be worth it.
   [One region, Germany.]
4. **Relay.** Managed (Cloudflare, pay per use, free tier) or self-hosted `coturn`. [Managed.]
5. **Host access.** One shared access code or one per presenter. [One per presenter.]
6. **Room size.** [8.]

## 20. Risks

| Risk | Likelihood | Mitigation |
|------|-----------|------------|
| Custom SFU takes longer to stabilise than planned | medium | sans-IO tests from day one; simple forwarding first; decision gate at M2 with LiveKit as the fallback |
| Slot rebinding misbehaves in a browser | medium | fallback: retire the slot and re-offer a new one |
| Safari and iOS differences (simulcast, autoplay, audio routing, background camera) | high | VP8/H.264 baseline, feature detection, manual checklist, no reliance on Chromium-only APIs in the core path |
| Automated tests cover only Chromium | certain | manual checklist; stated in every test report |
| WASM engine makes debugging harder | low | JSON inputs and commands are logged on demand and can be replayed natively |
| Single region is far from some participants | low for now | measure with call summaries; multi-region design is ready (16.5) |
| Owner cannot operate a server | medium | one container, German operations guide, health page, managed relay |

## Deviations

Recorded during implementation (rule: small, with a reason, nothing dropped silently).

1. **`ping`/`pong` field is `ts`, not `t`** (8.4). `t` is already the message-type tag of every frame, so a
   field of the same name would collide in the JSON encoding. Meaning unchanged.
2. **Room id = 8 random characters + 4 check characters** (8.2). The last four characters are an HMAC of the
   first eight under the server secret, so ids this server never issued are rejected without a lookup
   (`room_not_found`) and guessing needs a valid check as well. Random part: about 40 bits instead of 59;
   together with the check, the per-IP rate limit and admission by the host this is still far beyond
   guessing range. Display format `xxxx-xxxx-xxxx` unchanged.
3. **Two extra client messages: `name`** (rename in the green room or call) **and server message `quality`**
   (host only, every 5 s, data for the presenter overlay of M4). The spec lists the overlay but no message
   that carries its data.
4. **`welcome` carries `epoch`** (8.4). It identifies the server process; a client that sees a new epoch
   after a reconnect rebuilds its media transport instead of trying an ICE restart against a server that
   no longer knows it. Needed to meet scenario 8 without a timeout.
5. **Deny, then knock again uses a new socket** (8.6). After `denied` the client closes its control socket
   and reconnects (new green-room session) so a second knock starts from a clean state. The guest sees the
   message and the button stays usable, as required.
6. **Unload grace** (8.5). A guest whose page sends `leave{reason:"unload"}` (reload, tab close) is removed
   only after 4 s; if the same session comes back within that time it stays in the call without a
   "hat aufgelegt" toast. Without this a reload would flash "left" and "joined" to everyone.
7. **`slots` does not take part in `rev` gap detection**. `slots` is per receiver and always a full map,
   so a lost or reordered `slots` message cannot leave a client inconsistent; counting it would trigger
   needless `sync` round trips on every slot change.
8. **`room_full` is non-fatal for a knock** (12.4). A guest who knocks into a full call sees the message and
   may retry (after 30 s); only a resume into a full call is fatal.
9. **Help panel gains one row (Shift+D)**, marked `data-v2` so the visual parity test can tell it apart
   from the prototype.
10. **A call started by the presenter opens Face to Face; a presenter page returning after a reload adopts
    the call's current slide** instead of announcing its own (fresh) state. Otherwise a host reload would
    reset everyone to slide 1.
11. **M2 forwards at frame level** (9.4 allows this for M2): `str0m` depacketises each incoming frame and
    packetises it again per receiver. Packets of a video frame therefore leave the server when the frame
    is complete, not one by one; audio (one packet per frame) is unaffected. RTP-level forwarding is
    M3 work as the spec requires.
12. **Only Opus and VP8 are negotiated (M2, still in M3).** H.264 (9.4) is not offered: every receiver must
    decode the sender's codec (no transcoding), all automated tests run on Chromium (VP8), and mixing
    codecs in one room needs a per-room codec choice the spec does not define. Owner decision (see
    STATUS): offer H.264 only for devices without VP8 hardware, after manual Safari/iOS tests.
13. **No batched socket syscalls yet** (9.6). One `recv_from`/`send_to` per datagram. The measured
    forwarding delay is far inside the target; batching is a throughput optimisation for the capacity
    target (≥ 50 calls per vCPU), which is not measured yet.
14. **Forwarding stays frame-level in M3** (9.4 requires RTP-level by M3). `str0m` reassembles each frame and
    packetises it again per receiver, in its frame-level API. What this costs, measured: forwarding delay
    p50 0.05–0.06 ms, p99 0.18–0.25 ms (target p50 < 1 ms, p99 < 5 ms); glass to glass 53–73 ms p50 on
    loopback (target 200 ms). What it keeps: sequence and timestamp continuity across layer and source
    switches (timestamps by offset; sequence numbers and VP8 picture ids are written new by `str0m`),
    temporal-layer dropping (the VP8 layer index comes with each frame), NACK/RTX per leg (`str0m`
    on both sides), RED recovery on the uplink. What it loses: packets of a video frame leave together
    when the frame is complete, not one by one (about one frame's packet spread, a few ms at 720p); RTX
    is per leg, not end to end. RTP-level forwarding was not attempted for time: it needs own SSRC,
    sequence and picture-id rewriting, RED stripping and keyframe detection, with new risk; the measured
    numbers do not call for it. Owner decision.
15. **Higher simulcast layers are only planned at full frame rate** (9.4, 11.3). Dropping temporal layers is
    used as the instant reaction (while a lower spatial layer waits for its keyframe the current one is
    cut to its base rate at once) and on the lowest layer before video pauses. Steady states like
    "640×360 at 5 fps" are avoided because a smaller picture at full frame rate looks better for faces.
16. **The lowest simulcast layer always stays on** (9.4 `publish`: "unused layers are paused"). It costs
    about 100–150 kbit/s of uplink, and it gives the browser a layer to fall back to when its uplink cannot
    carry the watched one (observed under 20 % loss and after outages: with only `h` active the browser
    suspended video entirely). A requested layer that does not arrive within 2 s counts as failed and the
    receiver gets the next lower one; it is retried after 10 s.
17. **Scenario 7 (5 s blackhole) does not trigger an ICE restart in Chromium** (17). Chromium keeps the
    ICE connection "connected" through a 5 s outage, so media simply resumes (65–343 ms after the network
    returns). The ICE restart path is verified by an extra scenario 7b (15 s blackhole, transport goes
    through "restarting", `gen` 3, media back within 2 s).

18. **The image carries a glibc binary, not a static one** (16.1). The musl target is not available in the
    build environment used here, and `str0m`'s crypto pulls in `aws-lc-sys` (C code), which makes a static
    musl build fragile. The runtime image is `debian:bookworm-slim` with the dynamically linked binary
    (links only libc, libm, libgcc_s). Same behaviour; the image is larger than a scratch image would be.
19. **Cloudflare relay credentials are shared by all clients until the next refresh** (9.1, 16.3). The server
    fetches one set of ICE servers from the Cloudflare API at start and every half lifetime, and hands the
    same set to every `welcome`. Fetching per participant would put an API round trip into every join (the
    join-time target is 1.5 s) and couple joins to the API's availability. The credentials only open the
    relay, which is billed per use; leaked ones expire with the refresh.
20. **The self-hosted coturn profile has no TURN over TLS on 443** (9.1 step 3). Caddy holds TCP 443 on the
    same machine, so the Compose profile serves TURN over UDP and TCP on port 3479 only. TURN over TLS 443 is
    available with relay mode `cloudflare`, or with coturn on a second IP address (not prepared).
21. **Audio RED is not forwarded unchanged; the SFU repairs and re-protects it** (9.3). Audio stays on the
    frame-level path: `str0m` unwraps the browser's RED, fills single losses from it, and the SFU sends
    its own RED with two levels (distances 1 and 2) to every subscriber. Measured cause of the scenario 9
    failures (10 % uplink loss, per-frame trace at the SFU and receiver stats): not RED handling, but
    `str0m`'s default hold of up to 15 packets (300 ms) behind every loss that RED could not repair; the
    released burst cost the receiver about 90 ms of concealment per event and raised its jitter buffer
    target from 20 to about 160 ms. With the hold limited to 3 packets (`AUDIO_REORDER`) uplink
    concealment fell from 3.24 % to 0.5–1.2 % in the same probe, with no frame held longer than 5 ms
    behind a repaired loss. Pass-through would give receivers only the browser's single level of
    redundancy instead of two, so it was not implemented. Instead (2026-12-15) the SFU negotiates NACK for
    the microphone's Opus and asks the browser to resend what RED could not repair (spec 9.3 names RED and
    in-band FEC; NACK for audio is an addition); the hold is 5 packets (100 ms) so the resend arrives in time.
22. **The SFU pads and restarts its downlink estimator to recover after congestion** (9.5). Spec 9.5 leaves
    probing to the transport library. `str0m` 0.26 keeps the loss history of a congested period and bounds
    every increase to 1.5x of the acknowledged rate, so after a cap was lifted video stayed paused for
    8–19 s although its probes measured the free capacity. The SFU therefore requests padding up to the
    current estimate while video is held back and no loss is reported, and restarts the estimator
    (`bwe().reset`) once the estimate rises again after a loss episode (constants `RECOVER_*`). This uses
    only `str0m`'s public API; it would be dropped if `str0m` recovers by itself.
23. **The green-room check judges the path, not the bandwidth** (15). Before admission no media flows on the
    guest's transport, so a 3 s bandwidth probe would need padding the SFU only sends with active media.
    The check uses what the transport shows in that time: relay or not, round trip, loss. A bandwidth part
    would need a probe stream from the SFU before admission.
24. **The stronger noise filter runs in a worker on the microphone's own frames, not in an AudioWorklet**
    (10.4). Measured with the worklet design (raw and filtered microphone side by side in one page): the
    filter path added 28–58 ms (19.3 ms of it re-blocking 128-sample quanta into RNNoise's 480-sample frames
    plus RNNoise's own frame; the rest the second WebAudio hop's buffers), over the 30 ms limit. Chromium's
    `MediaStreamTrackProcessor` delivers the microphone in 10 ms frames, exactly 480 samples at 48 kHz, so
    a worker runs RNNoise on them and writes into a `MediaStreamTrackGenerator` track: 10.0 ms added
    (RNNoise's frame), nothing re-blocked, no WebAudio on the path. Firefox and Safari lack these APIs for
    audio, so the toggle is hidden there (they keep the browser's own suppression). The voice-activity
    value RNNoise returns is not used for the talking indicator (the existing local analyser stays). The
    WASM module is instantiated without `wasm-bindgen`'s JS glue (numbers-only exports).
25. **1080p for a call of two is switched by the SFU, not offered in the green room** (9.4). The SFU sets
    `hd` in `publish` (both publishers capture 1920x1080, the top layer up to 3 Mbit/s, the lower layers
    scaled to stay 360p and 180p) when exactly two participants are admitted, both receive each other's top
    layer into a tile taller than 720p covers (900 device pixels), the call has run 15 s without loss and
    both downlink estimates reach 3.7 Mbit/s (3 Mbit/s plus audio within the allocation's 85 % share; to
    show that, both sides are padded for up to 8 s, then not again for 30 s). It goes back to 720p when a
    third participant is admitted, loss is reported, an estimate falls below 2 Mbit/s, or the allocation
    drops the top layer for 1.5 s. The leave threshold is below the entry one because in HD less than
    3 Mbit/s is often sent (1.1–1.3 Mbit/s measured with the test camera), so the estimate above that is
    untested and moves by seconds (2.3–5.1 Mbit/s seen on loopback without loss). The browser's own
    uplink controller limits the top layer if the publisher's uplink cannot carry it; the SFU does not
    check the uplink beforehand. **Frame-rate guard:** HD must never give worse video than 720p. At the
    switch the SFU keeps each side's 720p frame rate (its top layer as received, averaged over ~5 s, and
    the browser's last statistics report of frames decoded). After 4 s of grace HD is left **for the rest
    of the call** (no retry, so it cannot flap) when either publisher's top layer arrives at under 85 % of
    its 720p rate for 3 s, or when a browser report taken wholly in HD (reports cover 5 s) shows it
    decoding at under 85 % of its 720p rate, or its camera newly limited by CPU. 85 % is 17 fps at the
    test camera's 20; a healthy call moves by about a frame per second between checks. **Off by default:**
    the server setting `hd` (`WTG_HD=1`) switches automatic 1080p on. It ships off because it has only been
    measured with a test camera on a machine without hardware video support (there 1080p cost frame rate
    in most runs, and the 2 Mbit/s leave rule fired without need in about 1 run of 10), not with real
    cameras.
26. **Seller-only offer panel and a live price slide (slide 16)**, added at the owner's request (13). The
    presenter's page (never a guest page) has a panel on the left: age and four qualification sliders
    1–10, labelled as on the IT team's CRM page "Angebot erstellen". The price is computed in the
    presenter's browser by `web/src/offer/formula.ts`; only the figures (`total`, `offer`, `monthly`,
    `listMonthly`, `months`, `aprTenths`) are sent, as the additive message `price` (`docs/PROTOCOL.md`).
    The server bounds-checks them, keeps the last one per call (reset when the call ends) and puts it in
    `joined`; `price` carries no `rev`, and a client sends it only if `welcome.features` lists `price`, so
    older clients and servers are unaffected. The panel is 240–300 px wide (19.5 % of the window); while it
    is open the stage, Face to Face, the control bar, the progress bar and the call status move into the
    remaining area; minimised it is a chip with the monthly price at the bottom left. Keys typed into its
    inputs do not reach the presentation; a slider set with the mouse gives the keyboard back at once.
    **The formula is a hypothesis, not the IT team's rule**: base 1.199,00 €, up to 150 € discount per
    slider (linear from level 1 to 10), 12 instalments at 13 % effective annual interest; it reproduces the
    one screenshot available (all at 5, no age: 932,33 €, 266,67 €, 22,2 %, 83 and 107 €/month) and
    nothing more. The age rule (up to 60 € more off at 18, nothing at 35, none outside 18–35 or without an
    age) was made up because the owner wants every input to change the price. The panel shows a
    seller-only "not confirmed" note until `FORMULA_CONFIRMED` is set. Visual parity: slide 16 is no
    longer compared with the prototype (it replaces the prototype's static image), and the parity test
    runs with the panel minimised (its chip is `data-v2`), so the presentation itself is still compared;
    the overview grid keeps the prototype's thumbnail of slide 16.
    **Explanation on slide 16 (owner's follow-up, reverses the earlier "inputs never leave the seller's
    browser" rule):** the owner wants the buyer to see why he gets this price, so `price` gained the optional
    `why` (age or null, the four levels, optionally the amount each factor takes off, in cents). Slide 16
    shows it to everyone under "So setzt sich dein Preis zusammen": one row per slider (inline SVG icon,
    the panel's label, "n/10" with a level bar, the amount) and an "Alter" row only with a valid age. The
    web formula splits `total - offer` over the rows by largest remainder, so they add up to "Du sparst" to
    the cent (unit-tested); if the real rule is not a sum, `amounts` is left out and the rows show levels
    and bars only. The server additionally checks levels 1–10, age null or 18–35, each amount and their sum
    at most `total`, and no age amount without an age; it does not demand the exact sum, so a real rule
    with other rounding is not rejected. The controls still exist only on the presenter's page; the
    panel's eyebrow now says "Nur du siehst die Regler". The panel is not reset when a new call starts (the
    owner's decision).
    **Owner's findings on the panel (follow-up):** (a) The Face to Face ↔ slides logo transition now runs
    in the area right of the open panel: the flight, the glow, the veil and the rim are centred there and
    the pin-shaped hole is computed relative to the destination's own box (before, the flight was centred
    on the window and the hole of Face to Face, which starts right of the panel, sat beside the pin: the
    owner's "two logos"). (b) The prototype fades Face to Face's small corner logo only after the big pin
    has appeared, so for a moment two logos show; it now fades out over the pin's drop, so exactly one logo
    is visible at every moment. Consequence for visual parity: in the three F2F→slides key frames the
    corner logo is hidden in both screenshots (`noCornerLogo` in `e2e/visual.test.cjs`); everything else in
    those frames, and every other frame, is still compared. A black stage frame was not reproduced in
    Chromium (seeked frames and a real-time screencast, panel open and minimised, slide 1, the price slide,
    a video slide, host and guest in a call); `e2e/transition.test.cjs` guards it. (c) The chip shows the
    offer total above the monthly rate; where it would touch the control bar it first turns compact in the
    corner and only then moves above the bar. (d) Minimise and restore use a view transition (the panel
    slides, the stage or Face to Face grows or shrinks as one picture) where the browser has it; elsewhere,
    with reduced motion or during a logo transition the layout changes at once.
27. **Admin area: the presentation can be changed for good at `/admin`** (owner's request; extends 13).
    The slides are server data now: the built-in 19 slides stay in the web bundle as the default and the
    fallback; every save in `deck_dir` (default `data/deck`, env `WTG_DECK_DIR`) is a new version
    (`versions/<id>.json`, written to a temporary file, synced and renamed), `current` names the live one,
    uploaded images are stored under the SHA-256 of their bytes in `media/`. A missing or broken deck
    file falls back to the built-in deck with a warning in the log. Everything that assumed 19 slides or
    "slide 16" follows the loaded deck; the live price slide is the slide of kind `price` (the built-in
    slide 16), it can be moved but not replaced or deleted, and without one the offer panel says so.
    *Pinning:* a call is pinned to the deck version the starting host's page loaded (`hello.deck`, kept
    per call, cleared when it ends, sent in `joined.deck`, and in `GET /api/rooms/{room}` so a guest page
    loads that version before it connects); a page with a different version reloads once. Chosen over
    pinning at room creation because rooms outlive calls (host tokens last 90 days). Consequence: a host
    page opened before an edit and not reloaded starts its call with the older version; host and guests
    still see the same slides, and the next page load gets the new deck. Old versions stay loadable
    (`/api/deck?v=`), so a running call is never broken by an edit.
    *Login:* own codes (`admin_codes`, env `WTG_ADMIN_CODES`, hashed with `hash-code`); none configured
    = admin area off (404). An admin token (8 h, own MAC domain, so host and session tokens never pass)
    is kept in the tab's session storage. 5 failed logins per IP in 15 minutes block that IP for the rest
    of the window, even with the right code.
    *Editor* (`/admin`, a separate page and bundle, so the presentation's size budget is unchanged): tiles
    with number and title, "+" before, between and after the slides (always visible on touch), drag and
    drop and "Nach vorn"/"Nach hinten", "Ersetzen", "Zuschnitt ändern" (uploaded slides only: the
    original is kept for that), "Titel ändern", "Löschen" with two confirmations (the second button in a
    different place and armed only after 450 ms, focus on "Abbrechen" in both, no closing by clicking
    beside the dialog). Every change saves at once as a new version; "Rückgängig" undoes the last change
    (by saving the previous deck again); "Frühere Fassungen" restores any version, including the original
    presentation, as a new version. Two editors at once: the later save gets 409 and the editor asks to reload (nothing is overwritten).
    *Crop:* in the browser, a fixed 16:9 frame; "Füllen" (default, no gaps possible) or "Einpassen" (the
    bars are a blurred, darkened copy of the picture); drag, wheel, pinch, slider (zoom 1–4) and arrow
    keys; EXIF orientation respected; rendered at 1920x1080 as WebP (JPEG where the browser cannot encode
    WebP) and uploaded with the original and the crop settings. Warning under 1280 px width.
    *Simplifications:* only images (PNG, JPEG, WebP) can be uploaded; video slides keep their built-in
    videos (they can be moved, renamed, deleted or replaced by a picture). The server checks the magic
    bytes and the size the image header declares; it does not decode or re-encode images. Thumbnails show
    a slide's first picture. The e2e visual parity runs on the built-in deck (an empty deck directory).
28. **Videos over the slides: no camera rail during the slides** (owner's request; changes the in-call
    layout of 13 and deviation 26). In a call the stage keeps exactly its size without a call (with and
    without the offer panel); there is no camera rail any more.
    *Layout:* the other person's video is a circle in the slide's "video spot", the largest area without
    information. The own picture is a small circle at the bottom left (56–104 px, 13 % of the stage
    height): below the slide when the window has room there, otherwise on the slide's bottom-left corner,
    always above the chip and off the control bar. The camera button still switches it; camera off shows
    the initial, as before. Further people are small circles beside the own picture.
    *Mirror decision:* the guest page shows the presenter in the spot, always; the presenter page shows the
    customer in the spot, and with several customers the one who spoke last (held 2.5 s). Face to Face
    keeps its layout; between Face to Face and the slides every video glides between its card and its
    circle.
    *Spot data:* each slide has an optional `spot` (`x`, `y` = centre, `d` = diameter in 1920x1080 slide
    pixels; `tight` = the slide has no real free area). The format is additive: a deck without spots gets
    a fallback (top right, 240 px, tight). The server checks only the bounds (diameter 120–900, the circle
    inside the slide). The built-in spots (`web/src/ui/spots.ts`) were found by the detector
    (`web/src/ui/spot-detect.ts`: edge density on a 240x135 grid, the own picture's corner and the bottom
    bar reserved, distance transform) run by `e2e/tools/find-spots.cjs`, then checked slide by slide;
    10 of 19 were corrected by hand where the result touched text, numbers or a face. On the owner's wish
    all 19 were then set by hand for symmetry (centred between their neighbours, equal distances, tops on a
    line with logo, card or headline; 2 and 12 larger and fixed, 13 and 14 on the seam between the halves). On the price
    slide the spot covers neither the card nor the rows (tested with 4 and 5 rows). Tight slides: 3, 4, 6, 7,
    8, 9, 15, 16; the smallest spot is 150 px (slide 7, between headline and logo).
    *Admin:* every slide has a "Video-Platz" (drag, size handle, arrow keys, "Automatisch") and a switch
    "Wenig Platz: Video im Call verschiebbar" (= `tight`); upload, replace and a new crop run the detector
    in the browser. Saved with the deck version.
    *Movement:* videos glide (0.55 s, eased) on a slide change, between Face to Face and the slides and when
    the panel opens or closes; the video element is never re-created and keeps playing. With reduced
    motion only a short fade. The layer request follows the circle's size (a 400 px spot gets 360p, a
    150 px spot 180p).
    *Tight slides, presenter page only:* the presenter sees his own picture, translucent in a shimmering
    outline labelled "So sieht dich der Kunde", exactly where and as large as the customer sees him. He
    drags it (and resizes it with the handle, 120–640 px, kept inside the slide and off the control bar);
    the customer's screen follows (message `place`, see `docs/PROTOCOL.md`). Double click or Escape
    puts it back to the slide's spot on both screens. The hint ("Verschiebbar" and a small nudge) shows once
    per tight slide per call and not after the first drag. The customer's own tile waits beside the own
    picture (below the slide if there is room, else in the band above the slide if there is room, else on
    the slide's bottom-left corner); the presenter may drag it for his own view only (nothing is sent).
    Normal slides have no outline, nothing can be dragged there, and nothing is sent. The guest page has no
    outline and no handles.
    *Wire:* `place` (presenter only, admitted, feature-gated by `place` in `welcome.features`): slide index
    and centre/size or `null` (back to the spot). The server checks only the bounds; it cannot cheaply know
    which slides are tight (the deck is a file the server does not interpret per slide in the room), so the
    client sends it only for tight slides. A guest's `place` is answered with `unauthorized`. The places are
    kept per slide for the call, sent in `joined.places` to late joiners and reloads, and cleared when the
    call ends. While dragging the presenter sends at most about 16 updates per second plus the final value;
    receivers glide to each.
    *Consequences:* the e2e visual parity (no call) is unaffected. The earlier rail tests now assert the
    stage size with a call is the size without one. On a tight slide the customer's tile and the own
    picture can lie on the slide's bottom-left corner when the window has no room below or above the slide
    (with the panel minimised at 1440x900 they cover the start of slide 16's footer line, not the card or
    the rows).

29. **An animation leads into the price slide** (owner's request, 2026-12-16; extends 26). One step forward
    onto the price slide (`kind: 'price'`) plays 20.5 s first (`web/src/ui/price-intro.ts`, texts in i18n
    `intro`): the coast of Face to Face in a storm, title "Ohne Guide" (rain; three lines of what can go
    wrong come in one by one, and with every line two weeks of −500 € land on the left and the counter
    falls: −1.000, −2.000, −3.000 €; one sheet of lightning), then the brand's sun rises on the horizon
    and a wave of light rolls out from it; where it passes the storm becomes the sunset, the title
    becomes "Mit Work & Travel Guide", the counter goes back to 0 and the weeks empty; then the lines
    flip to their counterparts one by one, top to bottom, and with every line its two weeks of slide 13
    come back (−500 and +700, then +700 and +700 …) while the counter adds them up line by line: +200,
    +1.600, +3.000 € (it takes a line's two weeks together and never shows a negative figure there:
    owner, a dip to −500 € under "Mit Work & Travel Guide" confuses); then three stickers are slapped
    onto the third line's card, "+ Anwälte", "+ 3 virtuelle Mitarbeiter", "+ die beste App auf dem
    Markt" (owner's wording; lawyers: slides 9 and 14; the three are the AI helpers of slide 6; "the
    best app on the market" is the owner's claim and on no slide). Each sticker is a little character
    with a face for its subject (a smiling pair of scales, three robots, a happy phone with a star;
    drawn in `price-intro.ts`, no image files), cut out with a white edge, with its label; on the card
    they sway and blink. They come a second after the last line, cover the card on purpose, like
    stickers, and after a moment the card shakes them off, so its line is there again; they leave, a burst of sparks out of the sun, "Spar mit uns!"; the sun opens onto the
    price slide, whose card and rows come in, the monthly price last.
    *The three lines* (owner: at most three, the ones that matter most for the sale, each something WTG
    itself does; the tax rate was taken out as "not ours"): the job search from Germany instead of 6–8
    weeks of searching after landing (slides 5, 6, 14), the visa application filled in together instead
    of a wrong cross that costs months (slide 4), the guide who is there 24/7 instead of hardly any help
    when something goes wrong (slides 9, 10, 14). The weeks, −3.000 € and +3.000 € are slide 13's;
    nothing new is claimed. The lines carry no amounts (owner: none on the right, or one that fits the
    left; the slides give none per line), and a line landing together with two weeks does not say that
    this line costs 1.000 €: the boxes are labelled as weeks. An edited deck keeps these texts: if the slides
    they quote are changed, change `intro` in `web/src/i18n/de.ts` too.
    *Pace and layout* (owner: a 7 s version was far too fast to follow, and nothing may overlap): one
    thing at a time, with pauses; left and right move together (a line and its week); the sun
    has the middle to itself, the counter is left of it and the lines right of it, the title is large in
    the middle at the top; texts that share a place change one after the other; the lines and the
    counter fade out instead of moving across each other. A test checks every 0.1 s that no two of these
    elements' boxes intersect.
    *How:* one deterministic timeline like the logo transition (seekable, the same on every screen), DOM
    with transforms and opacity, one clip-path circle, one radial mask, one canvas for rain and sparks
    (computed from the time, seeded); no CSS transitions. *When:* only one step forward from the slide
    before; not backwards, not on a jump (overview, number keys, hash), not with reduced motion.
    *Skip:* any paging or a click on the slide ends it at once on the price slide (the key press does not
    page on); the presenter then sends the price slide as a jump and guests skip too. *In a call:* guests
    start it from the same `present` step (no new message); the video circles are hidden while it plays.

