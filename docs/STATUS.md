# WTG Live v2 — Status

Truthful state per milestone (spec section 18). "Verified" means the command was run and passed on the
date given; anything else is listed as unverified or open. Automated browser runs cover Chromium only.

Common set-up (once): `cd web && npm install && npm run build` and `cargo build -p wtg-server`.
Browser tests use the preinstalled Playwright library and `node --test` (no extra install).

## M0 — Foundation (done, verified 2026-12-14)

Done and verified:
- Cargo workspace with crates `proto`, `core`, `dsp`, `room`, `sfu`, `server`, `sim`; `cargo test --workspace` passes.
- Prototype moved with `git mv`: code to `legacy/`, assets to `web/public/`.
- Presentation ported to strict TypeScript modules (`web/src/ui/*`), all strings in `web/src/i18n/de.ts`.
  Build: `cd web && npm run build` (type check + Vite + payload budget; JS before call 47.7 kB gz).
- Server serves the app with cache rules, security headers and `/healthz`.
- Visual parity with the prototype, pixel for pixel (max channel delta 0) for 19 logo-transition frames
  (boot and Face to Face → slides), all 19 slides, the slide wipe, the control bar and both panels:
  `cd e2e && node --test --test-concurrency=1 visual.test.cjs` → 3/3 pass.
  The only intended difference (a v2 help row for Shift+D) is marked `data-v2` and excluded.

## M1 — Control plane (done, verified 2026-12-14)

Done and verified:
- `wtg-proto` (messages, validation, tokens), `wtg-room` (rooms, green room, knock/admit/deny, presentation
  state, resume by signed session token, unload grace, `going_away`, call summaries):
  `cargo test --workspace` → proto 17, room 23, server 8, sim 3, core 40 pass (`--features ts`: 41).
- Client engine `wtg-core` (sans-IO state machine, backoff, resume, error-code table, quality controller),
  compiled to WASM (`cd web && npm run wasm`; 105 kB gz, budget 150) and driving the browser shell
  (`web/src/call/engine.ts`, `call.ts`).
- Simulation: `cargo run -q -p wtg-sim --release -- 10000` → "10000 passed, 0 failed" (12 s; 50k connection
  drops, 16.5k server restarts, 33k reloads). Also 40,000 further seeds passed (`-- 40000 10000`).
- Server: WebSocket control actor, `POST /api/rooms` (host code or host-token rotation), `GET /api/rooms/:room`,
  `GET /api/ice`, `/metrics`, per-IP limits, graceful SIGTERM (`going_away`), relay credentials (static secret).
- Browser end-to-end, media stubbed (server with `WTG_MEDIA=0`, no media plane yet), real Chromium against
  the real server built with `cargo build -p wtg-server --features test-hooks`:
  `cd e2e && NODE_PATH=/usr/local/lib/node_modules_global npm test` → 11/11 pass (3 visual + 8 control),
  run twice in a row. Scenarios: 2 (deny and knock again), 4 (slide/Face to Face sync incl. changes during
  an animation and a late joiner), 5 (guest reload without knock; host reload, guest stays, host resumes
  the slide), 6 (socket dropped by the client and killed by the server; control resumes), 13 (duplicate
  tab for guest and host, room full, unknown room, old client → reload banner).
- `cargo clippy --workspace --all-targets -- -D warnings` clean; `cargo fmt --all` applied.

Done but unverified:
- Scenario 6 "media continues": there is no media in M1; only the control part is tested. Re-checked in M2.
- Cloudflare relay mode: credentials list is read from config; the periodic fetch is M4.

Open: nothing for the M1 acceptance criteria.

## M2 — Media plane (done, verified 2026-12-14)

Decision gate (spec 18): audio and video forwarding through the custom SFU (`str0m` 0.26) is stable in
Chromium in every run so far; no switch to LiveKit.

Done and verified:
- `wtg-sfu` (sans-IO): one ICE-lite `Rtc` per participant on one shared UDP socket, demultiplexed by source
  address with STUN-username fallback; fixed m-line layout (mic, camera, receive slot pairs); slot binding
  and `slots` events; msid rewrite so a slot's audio and video share one stream; RTP timestamp continuity
  when a slot changes source; keyframe requests on admission, on new viewers, on receiver PLI and on
  incoming loss, coalesced to one per 500 ms; nothing forwarded before admission or after leave;
  speaker detection from the `ssrc-audio-level` extension (`speakers`, at most 5 Hz, on change).
  `cargo test -p wtg-sfu` → 6 pass (in-memory `str0m` clients against the SFU logic).
- Driver in `wtg-server` (`media.rs`): tokio task owning socket and SFU, bounded channels to the control
  actor, forwarding-delay histogram `wtg_sfu_forward_seconds`.
- Client transport `web/src/call/peer.ts`: executes `pc_*`, pre-warms in the green room (encodings inactive
  until admitted), slot streams to tiles, `replaceTrack` for device changes, 1 s `getStats` samples to the
  engine, join-time measurement.
- Browser end-to-end with media (real Chromium, fake devices, real server):
  `cd e2e && NODE_PATH=/usr/local/lib/node_modules_global npm test` → 15/15 pass (3 visual, 8 control,
  4 media), run three times in a row with no failure. Media scenarios assert on `getStats` (audio packets
  and energy, frames decoded, per slot): 1 (host + guest), 3 (three and four participants, slot maps,
  everyone receives everyone, a leave frees the slot), 11 (mic/camera toggles, device switch without
  renegotiation, join without devices), 6 media part (control socket down 3 s, media keeps flowing, same
  transport afterwards).
- Measured locally (loopback, Chromium, debug server build with optimised dependencies), written by the
  suite to `$WTG_SCRATCH/measurements.json`:
  - join "Jetzt beitreten" → first remote audio with energy, guest with pre-warmed transport and
    immediate admission: 151–260 ms over 9 joins (target p50 ≤ 1.0 s, p95 ≤ 2.5 s); admission → audio
    141–241 ms.
  - server forwarding delay (packet read → forwarded packets handed to the kernel): p50 0.05 ms,
    p99 0.18–0.24 ms over ~11,000 forwarding events (target p50 < 1 ms, p99 < 5 ms). Frame-level
    forwarding (see deviations): for video this is measured from the packet that completes a frame.

Done but unverified:
- Firefox and Safari (manual checklist, M4). Real networks (only loopback here).
- IPv6 candidates (code path exists, not tested).

Open (planned for M3): simulcast and layer selection, RTP-level forwarding, RED, BWE allocation and
`publish`, impairment simulator, batched socket syscalls.

## M3 — Quality and recovery (in progress)

Done and verified so far (`cargo test -p wtg-sfu` → 18 pass; e2e commands below):
- Impairment simulator (`test-hooks`): per participant and direction loss (random and burst), delay,
  jitter, rate cap with queue, blackhole; `POST /debug/impair`.
- Simulcast: the camera sends `q`/`h`/`f` (VP8, `L1T3`); the SFU picks per receive slot the smallest layer
  that covers the reported tile, capped by the subscriber's downlink estimate (`str0m` send-side BWE with
  probing); switches at the new layer's keyframe and cuts the old layer to its base frame rate meanwhile;
  allocation audio first, lowest step for every visible tile, then upgrades speaker first; video paused
  and `conn: weak` when even the lowest step does not fit. Unit tests for the allocation (`alloc.rs`),
  in-memory simulcast tests (layer follows tile size, publish pauses unused layers, timestamps continuous
  across a layer switch, hidden tile gets no video).
- `publish` control: the client applies the server's layer choice (`peer.ts`).
- RED towards subscribers (distances 1 and 2), on at every rate; RED listed first for the microphone in the
  answer.
- Recovery: scenario 7 (5 s blackhole), 7b (15 s, ICE restart), 8 (server restart) pass:
  `cd e2e && NODE_PATH=/usr/local/lib/node_modules_global node --experimental-strip-types --test recovery.test.cjs`.
- Scenario 10 (downlink cap 300 then 80 kbit/s) passes:
  `... --test quality.test.cjs`.

Known failing: scenario 9 fails in some runs on the uplink direction at 10 % loss (concealment 0.5–3.7 %
over 11 runs against the test's 2 % threshold); details in the M3 summary once M3 is closed.

Open: scenario 12 (latency), RTP-level forwarding (see deviations), STATUS summary.

## M4 — Production

Not started.

## M5 — Beyond Meet

Not started.
