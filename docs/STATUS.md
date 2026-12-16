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

## M3 — Quality and recovery (scenario 9 fixed 2026-12-14; scenario 10 improved, 5 s target not met reliably)

Verify:
- `cargo test --workspace` (sfu 19 pass incl. allocation and simulcast tests).
- Full browser suite, from `e2e/` after `cargo build -p wtg-server --features test-hooks` (last build!) and
  `cd web && npm run build`: `NODE_PATH=/usr/local/lib/node_modules_global npm test`.
  Full runs on 2026-12-14 (21 tests, 22 with the M4 metrics test):
  run 1 21/21 pass; run 2 20/21 (scenario 7: `video resumes within 2 s of the network returning
  (1293 / 3026 ms)`; fixed, see below); after the fix run 3 (media + recovery files) 8/8, run 4 21/22
  (scenario 9: `10 % loss, up: concealment 3.20 % <= 2 %`), run 5 22/22; after the uplink-RED counter
  run 6 (quality file) 2/2, run 7 21/22 (scenario 10: `timeout waiting for video resumes: null`).

Done and verified:
- Impairment simulator (`test-hooks` only): per participant and direction loss (random and burst), delay,
  jitter, rate cap with queue, blackhole; `POST /debug/impair`.
- Simulcast: the camera sends `q`/`h`/`f` (VP8, `L1T3`); the SFU picks per receive slot the smallest layer
  that covers the reported tile, capped by the subscriber's downlink estimate (`str0m` send-side BWE with
  probing); switches at the new layer's keyframe and cuts the old layer to its base frame rate meanwhile;
  allocation audio first, lowest step for every visible tile, then upgrades speaker first; video paused
  and `conn: weak` when even the lowest step does not fit. Unit tests for the allocation (`alloc.rs`),
  in-memory simulcast tests (layer follows tile size, publish pauses unused layers, timestamps continuous
  across a layer switch, hidden tile gets no video).
- `publish` control: the client applies the server's layer choice (`peer.ts`).
- RED towards subscribers (distances 1 and 2), on at every rate. RED is listed first for the microphone in
  the answer, and Chromium does send RED uplink: the SFU counts microphone packets with the offered RED
  payload type (`wtg_sfu_red_in_total`, 1529 packets after the clean phase of scenario 9), although
  Chromium's stats report `audio/opus` as the sender's codec.
- Scenario 7 (5 s blackhole; audio back 65–343 ms, video 65–1509 ms). One run (run 2) took 3026 ms for
  video: the burst of frames after the outage made the receiver's delay-based estimate drop to 311 kbit/s
  and video paused for 2.5 s. Fix: after a pause in what the SFU sends to a participant, the estimator is
  restarted from the last usable estimate and not lowered for 2 s (`RESUME_GRACE`); no failure since
  (runs 3–5). Scenario 7b (15 s, ICE restart; audio 56–170 ms, video 506–3292 ms). Scenario 8 (server
  restart; all media back 1.7–2.1 s after the stop).
- Scenario 10 (downlink 300 then 80 kbit/s): steps down to `q` in 1.1–2.1 s, video paused after 1.3–1.7 s
  at 80 kbit/s with the banner, audio concealment 0–0.2 %; after release video resumes in 10.6–14.6 s and
  the full layer is back in 11–18 s (probing is slow by design: one step per probe round).
- Scenario 12 (latency, time code in the fake camera, click track in the fake microphone):
  loopback glass-to-glass p50 44–73 ms, p95 62–104 ms; mouth-to-ear p50 76–90 ms, p95 80–105 ms.
  "Regional" (15 ms ± 5 ms added each way on every leg, RTT 33–40 ms): glass-to-glass p50 100–124 ms,
  p95 116–202 ms; mouth-to-ear p50 124–142 ms, p95 129–150 ms. Numbers in `$WTG_SCRATCH/latency.json`.

Scenario 10 (cap released), **improved, not yet at target** (2026-12-15). The test asserted a 5 s bound for a while
(a stretch goal set by the project coordinator, not by the owner or the spec; corrected 2026-12-15, see
below). Measured cause (trace `str0m::bwe_=trace`,
`wtg_sfu::alloc=trace`): `str0m` does probe after the release (results 0.6–1.9 Mbit/s), but its estimate
stays at 70–220 kbit/s because (a) the loss-based estimator keeps the loss history of the cap period and
(b) every increase is bounded to 1.5x of the acknowledged rate, and little is sent while video is paused.
Changes in `crates/sfu/src/lib.rs` (`allocate`): while video is held back and no loss is reported, the SFU
asks `str0m` to pad up to the estimate (`set_bitrate(minimum = est)`); after a loss episode, when the
estimate starts rising without fresh loss, the estimator is restarted from the rate audio plus the lowest
video step need (start rate held 1 s), and restarted again from each 1.3x gain within 3 s.
Results, `s10loop` (scenario 10 alone, 5 s assertion): before 11.8 / 14.2 s and 7.9 / 8.3 s (resumed / full);
last variant 5.0, 6.2, 4.1, 3.7 s to the full layer (2 of 4 within 5 s; a fifth run was cut off by a machine
restart). The padding also fixed the 300 kbit/s phase, which before failed intermittently with
`video continues at 300 kbit/s` (0.8–1.7 fps; with padding 4.8–12 fps, no failure in 14 runs), and the call-start flake
`video from <pid> stalled` (estimate collapsing to ~100 kbit/s at start; 0 of 14 runs with padding, 5 of 24
without). Checked without regression on this build: scenario 7 and 7b pass, scenario 9 passes (uplink 1.29 %
/ 3.14 %, downlink 0 % / 1.04 % concealment at 10 / 20 % loss). **Open:** the 5 s target is met in about
half the runs; the remaining delay is the trigger (the estimate starts rising only 1.3–2.9 s after the
release). Verify: `cd e2e && NODE_PATH=/usr/local/lib/node_modules_global node --experimental-strip-types --test --test-name-pattern "scenario 10" quality.test.cjs`

Full suite, 5 runs in a row on fccf823 (`cd e2e && NODE_PATH=/usr/local/lib/node_modules_global npm test`):
21/22, 21/22, 21/22, 21/22, 22/22. Every failure was scenario 10's known tail, verbatim:
`AssertionError [ERR_ASSERTION]: previous layer back within 5 s of the release (6026 ms)`, `(6781 ms)`,
`(9778 ms)`, `(6657 ms)`; run 5 released in 4026 ms. Scenario 9 in those runs: uplink 0.14-0.69 %,
downlink 0-0.50 % concealment at 10 % loss. No other test failed, and no `[peer]` warning was logged.

Scenario 10, last bounded attempt (2026-12-15), 5 runs per variant, neither kept: (a) allocating at once
when the estimate rises after a loss episode (instead of at the next 500 ms tick): full layer after 4.2,
4.7, 4.8, 7.9 s, one run failed `video paused at 80 kbit/s (1.0 fps)` - the estimate itself starts rising
only 1-2 s after the release, so reacting faster to it gains little; (b) restarting the estimator once no
loss was reported for 1 s, without waiting for a rise: 4.1-6.1 s (4 of 5 within 5 s), but false restarts
during the 80 kbit/s cap raised audio concealment there to 2.5-4.2 % (otherwise 0-1 %). Final code (711058b
plus docs), 10 runs, full layer after the release: 4.66, 6.59, 5.62, 4.47, 6.55, 7.19, 4.66, 4.54, 5.60,
4.98 s; 5 of 10 within 5 s, and every failure was `previous layer back within 5 s of the release`.
Stopped here as agreed. **Test corrected (2026-12-15):** the hard assertion is now the spec's bound (11.4,
"recover after 10 good seconds"): full layer back within 10 s of the release. The 5 s stretch goal (set by
the project coordinator, not the owner) is measured and printed every run (`stretch goal ... met/missed`)
but does not fail the test. Measured distribution against it: 5 of 10 runs within 5 s, range 4.47-7.19 s
(plus 4.0-9.8 s in the suite runs). The owner decides whether 5 s becomes a hard requirement.

Scenario 9 (random loss) **fixed** on 2026-12-14. Root cause, from a per-frame trace at the SFU
(`wtg_sfu::audio=trace`) and the receiver's `getStats` under 10 % uplink loss: `str0m` held every frame
behind an unrepairable loss for up to 15 packets (300 ms; 74 of 978 frames held 60–300 ms), then released
them in a burst; the receiver concealed ~93 ms per event and its jitter-buffer target rose from 20 to
~160 ms (concealment 3.24 %). RED repairs did not reorder anything (0 frames out of order). The hold is now
3 packets (`AUDIO_REORDER`, deviation 21); the same probe gives 0.5–1.2 %. Unit test
`a_lost_audio_packet_holds_later_frames_back_for_at_most_a_few_packets` (fails with the old value).
Scenario 9 then passed 10 times in a row
(`cd e2e && NODE_PATH=/usr/local/lib/node_modules_global node --experimental-strip-types --test --test-name-pattern "scenario 9" quality.test.cjs`):
uplink concealment 0.17–1.83 % at 10 % loss (threshold 2 %), 2.07–4.23 % at 20 % (threshold 5 %);
downlink 0–0.45 % at 10 % and 0.12–1.13 % at 20 % (before: 0–1.55 % over both). The remaining uplink
concealment is mostly double losses: Chromium sends one level of RED, so two lost packets in a row (1 % of
packets at 10 % loss, 4 % at 20 %) cannot be repaired anywhere.

Scenario 9, second round (2026-12-15): the margin was thin (the coordinator's suite run: `10 % loss, up:
concealment 2.00 % <= 2 %`). Measured, 10 runs each of the test, uplink concealment at 10 % loss:
08eab71's SFU 0.20–1.60 % (median ~1.0 %; one run failed with `video recovers (0.0 vs 20.0 fps)`); 7d5bd42
0.36–2.37 % (median ~1.4 %, 2 failures); 7d5bd42 without padding 0.82–1.94 % (4 runs, so padding is not the
cause); hold 0 packets 0.28–1.29 %, hold 1 packet 0.68–1.38 % (5 runs each). The spread is mostly the floor:
over a 10 s window (500 frames) about 1 % of frames lose both their packet and the next one, which one level
of browser RED cannot repair (SFU trace: 6–7 of 1000 frames missing), so the 2 % limit sat at the tail of
that alone. Fix: NACK for the microphone. The SFU negotiates `nack` for Opus and asks for what RED could not
repair; Chromium answers (outbound `nackCount` 8–15, `retransmittedPacketsSent` 8–18 per 20 s) and the
resent packet arrives 37–76 ms after the gap, so the hold is now 5 packets (100 ms; with 3 the resends came
too late and 7 of 1000 frames stayed missing; with 4 or 5: 0–1 missing). Unit tests
`the_answer_asks_for_nack_on_the_microphone`, `a_lost_audio_packet_holds_later_frames_back_for_at_most_a_few_packets`
(fails with the old hold of 15). **Scenario 9 then passed 20 times in a row**; concealment, 20 runs:
uplink at 10 % loss 0–0.80 % (median 0.21 %), at 20 % 0–1.35 % (median 0.60 %); downlink at 10 % 0–0.89 %
(median 0.11 %), at 20 % 0.24–1.20 % (median 0.41 %). Downlink before (08eab71, 10 runs): 0–0.30 % (median
0) at 10 %, 0.11–1.65 % (median 0.64 %) at 20 %. The downlink path did not change; the slightly higher
values at 10 % are within the run-to-run spread, not proven either way.

Client fix (2026-12-15): `[peer] setParameters InvalidStateError ... getParameters() has never been called`
came from two overlapping encoding changes on the same sender (`applyParams` fires both without waiting;
Chrome invalidates the first `getParameters()` result once any `setParameters()` completes). Changes are now
chained per sender, each reading fresh parameters (`web/src/call/peer.ts`, `setEnc`). Every e2e file now
fails a test whose clients logged `[peer] setParameters` or `[peer] camera encodings`
(`e2e/lib/call.cjs`, `unexpectedWarnings`); 20 scenario 9 runs passed with it.

Scenario 1 "video stalled" (2026-12-15). Measured: `media.test.cjs` 20 times on db79f4c's code and 20 times on
fccf823, alternating (`WTG_LOG_LEVEL=info,str0m=warn,wtg_sfu::alloc=trace`): db79f4c 1 failure in 20
(`Error: video from exnz2kxvrknq stalled: 8 -> 8`), fccf823 0 in 20; every other test passed in all 40
runs. The difference between the two is not significant; the cause is older than either. Cause, from the
SFU's allocation trace of the failing run and of the coordinator's failing suite run: the subscriber that
was alone before (the host) gets its first source, its downlink estimator restarts at 1000 kbit/s, and 0.2-
0.7 s later the estimate falls without any loss report, to 235 and then 88 kbit/s (coordinator's run: 96
kbit/s), below the lowest video step: the allocation paused the guest's video for the host (`starved`,
`weak`) for 3.5 s, until the estimate had crept back to 188 kbit/s. A real stall: the host saw the guest's
video stop right after admitting them. The same dip happens in every run, only less deep: 30 runs of scenario
1 (15 under extra CPU load) all show the start-up estimate falling to 230-320 kbit/s within a second, with
no loss. It is the start burst (keyframes of every layer, a browser still setting up decoders) read as
delay-based congestion. Fix (`crates/sfu/src/lib.rs`, `rebind`/`allocate`): after the first source the
estimate is held for 2 s (as after a pause), and when the hold ends, if the estimate has fallen below half
the held value without loss, the estimator restarts once from the held value. With the fix, 15 runs of
scenario 1 under the same extra load: the allocation never starved; the start-up restart happened in 10 of
15 runs, and afterwards the estimate rose to 1.0-1.1 Mbit/s within a second (none fell again). Result on the
final commit (32b3e66): scenario 1 alone 20 times, 20 passed, the allocation never starved, start-up dip
210-322 kbit/s in every run, restart in 10 of 20; and scenario 1 passed in all 5 full-suite runs below.

Deviations 14–17 in `docs/SPEC.md` (frame-level forwarding kept; temporal dropping only as instant
reaction; lowest layer always on; scenario 7 does not cause an ICE restart in Chromium).

## M4 — Production (in progress; acceptance not demonstrated, see below)

Done and verified:
- Relay integration: `static-secret` (coturn TURN REST credentials, M1) and `cloudflare` (fetch and refresh of
  ICE servers from the Cloudflare API, both answer formats): `cargo test -p wtg-server` (12 pass; the fetch
  test runs against a local mock server with a fake token). **Not verified against the real Cloudflare API**
  (no account here).
- Limits and security headers: done in M1 (`cargo test -p wtg-server`, `cargo test -p wtg-room`).
- Metrics (spec 15): join time histogram, candidate type in use, round trip, loss, bitrate and estimate per
  direction, concealment, layer distribution, downlink health, keyframe requests, forwarding delay, errors by
  code, ICE restarts, resumes. Verified by the e2e test "metrics: join time, candidate type, layers, estimate
  and keyframe requests are exported" (`cd e2e && ... --test media.test.cjs`).
- Call summaries: one file per UTC day, files older than 30 days deleted
  (`cargo test -p wtg-server summaries`).
- Presenter overlay (Shift+D) shows round trip, loss, bitrate, the server's estimate ("Möglich") and the layer
  per participant; verified in the same e2e test (row for the guest with estimate and layer).
- `wtg-live-server healthcheck` (used by the image's health check): checked by hand against a running server
  (exit 0 while up, 1 when stopped).
- Release build as in the Dockerfile: `cargo build --release --locked -p wtg-server` passes; `npm run build`
  passes (JS before call 60.0 kB gz of 120, WASM 105.3 kB gz of 150).
- `docker compose config --quiet` passes for `deploy/compose.yaml` (with and without `--profile coturn`).
- `cargo deny check` (advisories, bans, licenses, sources): ok. `npm audit`: 0 vulnerabilities.
- Docs: `docs/OPERATIONS.md`, `docs/LIES_MICH.md`, `docs/MANUAL_TESTS.md` (manual checklist written; no
  results recorded yet).
- Soak test passed: `cd e2e && NODE_PATH=/usr/local/lib/node_modules_global node soak.cjs` (30 minutes,
  three participants, debug build with test hooks): media kept flowing in every 30-second interval,
  server RSS 24.2 MB (first quarter after warm-up) to 25.3 MB (last quarter), CPU 6.88 % to 6.69 % of
  one core.

Done but unverified:
- `Dockerfile`, `deploy/compose.yaml`, `deploy/Caddyfile`: no Docker daemon in this environment, so the image
  was never built and `docker compose up` was never run. The acceptance "`docker compose up` yields a working
  call on a clean machine" is therefore **not demonstrated**. Caddy's configuration was not validated (no
  `caddy` binary).
- CI workflow `.github/workflows/ci.yml`: never run here (runs only on GitHub).

Open:
- First real deployment and a manual test round (`docs/MANUAL_TESTS.md`), including Safari, Firefox,
  mobile and relayed networks.
- Server capacity measurement (participants per vCPU).

## M5 — Beyond Meet (in progress, 2026-12-15)

Done and verified, each with its measurement:
- **Server capacity** (spec 3.3: at least 50 concurrent 1:1 calls on one vCPU): ignored test
  `capacity_of_one_to_one_calls` in `crates/sfu/src/tests.rs`. Every participant is an in-memory `str0m`
  client publishing audio (50 packets/s) and three simulcast layers at 30 fps (600 / 2000 / 7000-byte frames,
  about 150 / 480 / 1700 kbit/s) and receiving the other's top layer; only time inside the SFU is counted.
  Command: `CARGO_TARGET_DIR=... taskset -c 0 cargo test --release -p wtg-sfu capacity -- --ignored --nocapture`
  (`WTG_LOAD_CALLS` sets the number). Result: **50 calls: 0.437 s of SFU time per second (44 % of one core)**,
  100 calls: 0.919 s (92 %); every receiver got >= 30 fps. Not included: UDP send/receive system calls, the
  socket loop and the control plane of the real server, so the real figure is higher; not measured on a
  real vCPU.
- **Green-room connection check** (spec 15): once the guest's transport is up in the green room, 3 s of its
  statistics give "good", "weak" (round trip > 250 ms or loss > 5 %) or "relay" (TURN), shown under the
  buttons (`web/src/call/call.ts`, `maybeCheck`). Test `green-room check (spec 15)` in
  `e2e/quality.test.cjs`: clean path "good" after 3.1 s, 150 ms delay each way "weak" after 3.7 s.
  Before admission no media flows, so it judges the path, not the bandwidth (deviation 23). The "relay"
  verdict is not tested here (no TURN server in this environment).
- **Synced slide video** (spec 13): every page plays a slide video at (server now - the slide's start), from
  the server's `at` stamp (guests) or the host's own estimate, and corrects drift above 80 ms
  (`web/src/ui/stage.ts`, `hooks.videoClock`); the engine now measures the clock right after `welcome`
  instead of 5 s later (unit test `the_clock_is_measured_right_after_welcome`). Test `synced slide video`
  in `e2e/quality.test.cjs` (a second guest joins 3 s after the video started): host-guest offset 32-58 ms
  in 5 of 5 runs (8 samples each); without the sync the same test measures 7.07 s.

- **Stronger noise filter** (spec 10.4, "Geräusche stärker filtern", off by default): RNNoise
  (`nnnoiseless` 0.5, BSD-3) in `crates/dsp`, built to WASM by `web/scripts/build-wasm.mjs`; in Chromium a
  worker runs it on the microphone's 10 ms frames (`web/public/worklets/ns-worker.js`, deviation 24). Loaded
  only when the toggle is on: WASM 354,732 bytes, **195.7 kB gzip** (size check, `npm run build`), worker
  1.4 kB gzip; nothing of it is in the initial payload (JS 61.2 kB gz of 120, core WASM 105.6 kB of 150).
  Test `noise filter (spec 10.4)` in `e2e/latency.test.cjs`: the guest's microphone is 1 kHz clicks on the
  wall-clock second over white noise (0.04), six calls alternating off/on, the host measures mouth to ear
  and the level between clicks; with the filter on the guest page also measures the filter path alone (raw
  and filtered microphone side by side). Result (one run, 3 calls each): mouth to ear p50 off 73/78/80 ms,
  on 77/84/90 ms, **added 6 ms** (median of calls; target < 30); filter path alone **10.0 ms** in every
  click of every call (0.0-0.2 ms spread); **noise floor -33.2 dB** (median; per call -26.7 to -44.4 dB);
  every click still heard. In the 5 full-suite runs below: added mouth to ear -14 to +17 ms (median of 3
  calls each; single calls move by up to ~40 ms, which is why calls are repeated), filter path alone 10.0 or
  20.0 ms per call (one 10 ms frame queued more in some calls; 11.3 ms in one), noise floor -28.3 to
  -43.4 dB; the test passed 5 of 5. Unit tests in `crates/dsp`: steady noise -25 dB after adaptation, a click passes
  10.1 ms later. Buffering: none beyond RNNoise's frame (Chromium's frames are 480 samples). With the
  AudioWorklet design of the spec the same measurement gave 28-58 ms (19.3 ms of re-blocking and RNNoise
  plus 9-35 ms of the second WebAudio hop), so that design was dropped. Firefox and Safari: toggle hidden
  (no audio `MediaStreamTrackProcessor`); not tested here. The filter bypasses itself on frames other than
  480 samples at 48 kHz or when a frame takes over 6 ms five times in a row (not triggered in the tests;
  about 1.8 ms of CPU per second of audio measured in Node).
- **1080p for a call of two** (spec 9.4, HD mode; deviation 25): switched by the SFU (`hd` in `publish`)
  when exactly two are in the call, both receive each other's top layer into a tile taller than 720p
  covers, 15 s without loss, and both downlink estimates reach 3.7 Mbit/s (both sides padded for up to 8 s
  to show it); back to 720p on a third participant, loss, an estimate below 2 Mbit/s or the allocation
  dropping the top layer. Unit tests `a_call_of_two_goes_hd_and_back_to_720p_when_a_third_joins`,
  `a_call_of_two_with_tiles_720p_covers_stays_at_720p`. Test `1080p in a call of two` in
  `e2e/quality.test.cjs` (1920x1080 windows at 2x, the guest in a second browser because contexts of one
  browser share its test camera): HD after 23.1 s, guest receives **1920x1080 at 18.6 fps, 1019 kbit/s**,
  host 1920x1080 at 17.8 fps, 997 kbit/s (the test camera's content needs ~1 Mbit/s even at 1080p and
  delivers at most 20 fps); third participant joins: 720p everywhere 5.9 s after the join click; after it
  leaves HD comes back; guest's downlink capped at 1 Mbit/s: down to 640x360 within 2.1 s, the host
  captures at 720p again. Scenario 12 (latency) runs in 1280x720 windows, where the tiles are small and HD
  does not switch on, so its numbers are not affected by design; latency in HD mode itself was not
  measured (the latency test's camera is a canvas, which cannot switch to 1080p). Earlier runs of the HD
  test failed in three ways that led to the final design: an estimate that stayed flat while padded (the
  estimator is now restarted at the start of a try), leaving HD at 3 Mbit/s although ~1.1 Mbit/s was sent
  (now 2 Mbit/s), and a shared test camera. Not tested: a real camera, a real uplink below 3 Mbit/s.

  History (superseded by the frame-rate guard below): on 32b3e66 the HD test failed in 3 of 5 full-suite
  runs. Twice the frame rate at 1080p was under the test's 15 fps bar (guest received 11.0 and 14.0 fps),
  once HD had switched off before the measurement (1280x720 at 10.8 fps). Passing runs: 16.4-18.6 fps at
  1080p against ~20 fps (the test camera's maximum) at 720p.

- **HD frame-rate guard** (deviation 25): automatic 1080p must never leave a call with worse video than
  720p. On entering HD the SFU stores, per publisher, the slow average (EWMA 0.1 per 500 ms) of the top
  layer's forwarded frame rate at 720p and the receiver's last reported decoded fps and CPU limitation
  (`stats` message, 5 s averages). After a 4 s grace it leaves HD when any publisher's forwarded top layer
  stays below 85 % of its 720p rate for 6 ticks (3 s) in a row, or a receiver's report taken wholly in HD
  shows decoded fps below 85 % of its 720p value or a newly set CPU limitation. Then 720p for the rest
  of the call: no new try (log `hd mode: slower than at 720p, off for this call`). 85 % of the camera's
  20 fps is 17 fps: the passing runs above were at or above it, the failing ones well below.
  Unit tests (`cargo test -p wtg-sfu --release`): `hd_that_costs_frame_rate_is_left_for_the_rest_of_the_call`,
  `hd_at_the_frame_rate_of_720p_holds`, `hd_is_left_when_a_browser_decodes_slower_than_at_720p`.
  E2E (`e2e/quality.test.cjs`): the HD test now measures 720p for 5 s before HD, waits 16 s after HD and
  prints `HD held` (then asserts >= 85 % of the 720p rate both ways and runs the third-participant and
  1 Mbit/s checks) or `guard left HD` (then asserts the guard's log line, 720p both ways at >= 85 % and no
  HD 35 s later); it fails if the call is still in HD below the bar. A second test forces slow HD with a
  test hook (`window.__wtgTestHdFps = 8` caps the guest's top layer while in HD; CPU throttling was not
  used because it slows 720p too) and asserts HD is left within 12 s, 720p at >= 85 % within 8 s, no HD
  for 45 s. The 720p reference counts only 1 s windows that stay at 720p both ways (at least 3 s, up to
  5 s): once, before this rule, HD switched on during the reference and test 2 passed against an 8 fps
  "720p" rate, which did not count.

  Repeat runs, both HD tests (`cd e2e && NODE_PATH=/usr/local/lib/node_modules_global node
  --experimental-strip-types --no-warnings --test --test-concurrency=1 --test-name-pattern "1080p"
  quality.test.cjs`), 10 in a row on the final test file: **19 of 20 tests passed, 9 of 10 runs fully
  green**. Test 1: **HD held 4** (HD at 17.8-20.0 fps against 720p references of 17.2-20.4; third
  participant: 720p 4.7-6.4 s after the join click; at 1 Mbit/s down within 1.0-4.1 s), **guard left HD 5**
  (720p back at 18.4-20.5 fps both ways; checked 1.9-14.9 s after the guard's log line; no HD 35 s later),
  **1 failure: HD left by the estimate rule, not the guard**, verbatim `AssertionError [ERR_ASSERTION]:
  not in HD and the guard did not leave it (flags false,false)`: the server log shows the downlink estimate
  falling to 1.97 Mbit/s (under the 2 Mbit/s leave threshold) 6 s after HD started on loopback; the video
  was then 720p at 19.4 fps both ways (720p reference 20.4), so not worse than 720p, but the test counts
  only "held" and "guard" as passing, as asked. Test 2 (forced slow HD): **10 of 10**, HD at 7.0-8.5 fps
  against 16.8-20.6 at 720p, left 6.4-7.0 s after HD came on, 720p rate back (17.5-20.5 fps) 2.0-4.1 s
  later, no HD in the following 45 s, 17.7-20.3 fps at 720p then. Two earlier series on the same guard
  (before the test fixes above): 9/10 runs (one failure at the call's start, verbatim `Error: video from
  qssatsujdedy stalled: 65 -> 70` in the shared `receives` helper before any HD; test 1 then: guard left
  HD 8, HD held 1) and an interrupted one (3 runs; one failure, `720p frame rate back (guest 15.2/19.8,
  host 15.2/19.8)`, because the guard left HD during the single sample; the test now polls for up to 10 s).
  No run ended with the call in HD below 85 % of the 720p rate.

Full suite, 5 runs in a row on 32b3e66 (`cd e2e && NODE_PATH=/usr/local/lib/node_modules_global npm test`):
25/26, 26/26, 25/26, 26/26, 25/26. Every failure was the new HD test, verbatim
`AssertionError [ERR_ASSERTION]: both receive 1080p video` (runs 1, 3, 5; details above). Scenario 1 passed
5 of 5. Scenario 9 concealment at 10 % loss 0-0.43 %, at 20 % 0-1.49 %. Scenario 10: full layer 4.0-6.0 s
after the release (stretch goal of 5 s met in 3 of 5). Scenario 12 loopback: glass to glass p50 51-66 ms,
mouth to ear p50 78-100 ms (before: 47-51 and 79-81 ms in one run; HD does not engage in its 1280x720
windows and the noise filter is off, so the spread is the run-to-run spread seen in the noise test). No
`[peer]` or `[ns]` warning in any run.

Full suite, 3 runs in a row on bdee761 (same command; 27 tests): **25/27, 27/27, 26/27**. Failures verbatim:
- run 1, `latency.test.cjs:79` noise filter: `AssertionError [ERR_ASSERTION]: added mouth-to-ear delay under
  30 ms (31 ms)` (median off 83 ms, on 114 ms; per call off 103/70/83, on 116/91/114; filter path alone
  20.0 ms). Runs 2 and 3: added 20 and 6 ms.
- run 1, `quality.test.cjs:191` synced slide video: `AssertionError [ERR_ASSERTION]: slide video in sync
  within 100 ms (48, 48, 48, 48, 48, 49, 88, 142)`. Runs 2 and 3: 31-32 and 45-46 ms.
- run 3, `quality.test.cjs:354` HD guard (forced slow HD): `AssertionError [ERR_ASSERTION]: 720p at the
  earlier frame rate`: HD (6.0 fps) was left after 6448 ms and the 720p rate was back (20.5 fps) 8175 ms
  later, but the last 3 s sample 45 s later was 17.3 fps against a bar of 17.34 (85 % of 20.4), i.e. one
  frame short; the assertion now prints the numbers. The 720p rate itself varies this much on this
  machine (720p references 15.0-20.8 fps over all HD runs).
HD test 1 in the three runs: HD held (20.0/19.6 fps at 1080p), guard left HD, guard left HD; 720p back at
19.8-20.0 fps. Scenario 1 passed 3 of 3 (full layer 3.9-4.5 s after the release).

VP9/AV1, M6 and H.264 left out as agreed.

### Automatic 1080p is off by default (2026-12-15, after d2823d4)

Verification run of the full suite on d2823d4 (one run): 26/27. Failure verbatim: `AssertionError
[ERR_ASSERTION]: not in HD and the guard did not leave it (flags false,false)`; the call was at 1280x720,
20.0 fps both ways. This is the known case above: the 2 Mbit/s leave rule fired on loopback, not the guard.

Changes:
- Server setting `hd` (`WTG_HD=1`), **default off**: calls stay at 720p unless the operator switches
  automatic 1080p on (`docs/OPERATIONS.md`). Reason: HD has only been measured with the test camera on a
  machine without hardware video support, where it cost frame rate in most runs and the leave rule fired
  without need in about 1 run of 10. Unit test `hd_switched_off_in_the_configuration_never_starts`. The
  e2e suite starts its server with `WTG_HD=1`, so both HD tests still run.
- HD test 1 accepts a third outcome and prints it: `HD left without the guard` (the bandwidth rule took HD
  back). It then asserts both sides are at >= 85 % of their 720p frame rate and skips the third-participant
  and 1 Mbit/s checks. It still fails if a call is left in HD below the bar.

Verified: fmt, clippy, `cargo test --workspace` (SFU 27 + 1 ignored). Both HD tests 3 runs in a row: 3/3,
test 1 gave each outcome once (bandwidth rule: 720p at 19.8 fps both ways against 20.4/20.6; guard: 720p at
19.8/19.6 against 19.8; held: 1080p at 19.2/19.4 fps against 19.6/19.2, then 640x360 3.1 s after the
1 Mbit/s cap). Full suite, one run: **27/27** (noise filter added 5 ms, floor -42.1 dB; scenario 9 at 10 %
loss 0.00 / 0.88 %; scenario 10 full layer after 4.97 s; HD test: guard left HD).

Open on HD: the leave rule's false trigger is not fixed (it would need a probe before leaving); HD on real
cameras and machines with hardware video support is not measured. Still flaky at low rates in the earlier
three-run series, not touched here: noise-filter delay (31 ms once against 30), slide-video sync (142 ms
once against 100), the last frame-rate sample of the forced guard test (17.3 fps once against 17.34).

## Offer panel and live price slide (deviation 26, 2026-12-15)

**The price formula is provisional, not the IT team's rule.** It is a hypothesis fitted to one screenshot
of their "Angebot erstellen" page (all sliders at 5, no age); the age rule is invented. Do not quote the
price as binding until the IT team has confirmed or replaced it (`web/src/offer/README.md`, German).

Done and verified:
- Formula module `web/src/offer/formula.ts`: one named constant per input (`BASE_CENTS`, a maximum discount
  per slider in `MAX_DISCOUNT_CENTS`, `AGE_MAX_DISCOUNT_CENTS`, `AGE_MIN`/`AGE_MAX`, `MONTHS`, `APR`) and
  `FORMULA_CONFIRMED` for the seller-only "not confirmed" note. Unit test (`cd web && npm test`, 4 tests
  pass): reproduces the screenshot's 1.199,00 €, 932,33 €, 266,67 €, 22,2 %, 83 and 107 €/month; slider
  ends and per-slider weights; age none / 35 / 18 / out of range / not a whole number; formatting.
- Protocol, additive (`docs/PROTOCOL.md`): client and server message `price` with the six computed figures
  only, `joined.price`, `welcome.features: ["price"]`. Unit tests: `price_is_bounded_and_round_trips`
  (proto), `price_is_host_only_broadcast_without_rev_and_in_snapshot_until_the_call_ends` and
  `welcome_announces_the_price_feature` (room), `host_sends_price_only_when_admitted_and_the_server_knows_it_guests_show_it`
  (engine; also: an older server without the feature never gets `price`). `cargo test --workspace` and
  `cargo test -p wtg-core --features ts` pass; fmt and clippy clean.
- Panel and slide: `web/src/offer/panel.ts` (created only when the page is not a guest link `/r/…`),
  `web/src/offer/slide.ts` (slide 16 rebuilt as a live price card for everyone, figures tween in 550 ms),
  styles at the end of `web/src/styles/app.css`, strings in `de.ts` under `offer`.
- e2e `e2e/offer.test.cjs` (media stubbed), 5 tests, all pass:
  - a guest page has no panel element (nor its labels); every `price` message has exactly the documented
    keys (since the explanation below: the six figures plus `why`);
  - the presenter moves a slider → the guest's slide 16 has the new figures after 4-5 ms and shows the
    settled numbers after ~550 ms (the tween), on loopback;
  - a late joiner gets the price in `joined`; a guest reload and a presenter reload keep it; the presenter
    keeps his age and slider values after reloading (localStorage) and the price stays live;
  - at 1440x900 the panel is 281 px, the stage 1159x652 to its right (16:9, nothing covered), the control
    bar centred under the stage; minimised: chip 123x40 at the bottom left, stage 1440x810, chip and
    control bar do not overlap; the state survives a reload; one click restores; Face to Face starts right
    of the panel; in a call the stage sits between panel and camera rail (1440x900: 295-1210 px);
  - arrow keys, Space, B, G, PageDown in a focused slider or the age field do not change the slide; a
    slider set with the mouse gives the keys back (the next ArrowRight pages, the slider stays);
  - the price slide has nothing outside its card or slide and nothing overflowing at 1920x1080 and
    800x450 (guest), and at 1440x900 and 960x600 with the panel (host), panel included; screenshots are
    written to the test scratch directory.
- Visual parity (`e2e/visual.test.cjs`) passes with the panel minimised (chip hidden as `data-v2`);
  slide 16 is not compared any more because it replaces the prototype's image (deviation 26).

Full suite, 2 runs in a row on 50702a7 (`cd e2e && NODE_PATH=/usr/local/lib/node_modules_global npm test`,
32 tests): **32/32, 32/32**, no failures. Price to the guest: figures after 3-4 ms, numbers settled after
548-554 ms. HD test 1 both times: guard left HD (720p at 19.6-19.8 fps). Noise filter added 13 and 21 ms.
A trial run before the commit (same code, panel open on the presenter's page in every test) was 31/32:
the HD test, verbatim `AssertionError [ERR_ASSERTION]: HD at >= 85 % of the 720p frame rate (guest
18.0/20.4, host 16.8/20.4)` (HD held, the guard did not fire); automatic HD ships off (`WTG_HD`).

Not verified: other browsers than Chromium; touch devices (a swipe on a slider is kept from paging the
slides by code, not tested); a real CRM price rule.

### Explanation on slide 16 ("So setzt sich dein Preis zusammen", 2026-12-15)

Owner's follow-up: the buyer sees why he gets this price. This reverses the earlier rule that age and
levels never leave the presenter's browser; the controls still exist only on his page. The panel is not
reset when a new call starts (owner's decision).

Done and verified:
- `price` gained the optional `why: {age, levels, amounts?}` (`docs/PROTOCOL.md`); the server checks
  levels 1–10, age null or 18–35, each amount and their sum `<= total`, no age amount without an age
  (not the exact sum, so a real rule with other rounding passes), stores and broadcasts it, `joined.price`
  carries it. Unit tests: `price_is_bounded_and_round_trips` (proto: valid and six invalid `why`s, `why`
  without amounts), the room price test with a `why`, the engine test without one.
- Formula: `discounts` gives raw per-factor cents, `splitCents` (largest remainder) makes them whole cents
  that add up to `total - offer`; `why.amounts` may be left out for a rule that is not a sum (README).
  `cd web && npm test`: 5 tests pass, one of them checks the sum to the cent over 56 inputs (default, all 1,
  all 10 with age 18, all 7 with 24, all 2 with 35, all 9 with 40 (out of range), and 50 mixed level
  combinations with no age and ages 18, 21, 29, 33), level 1 gives 0 €, all 10 + age 18 gives
  4 × 150 € + 60 €.
- Slide 16 (`web/src/offer/slide.ts`, CSS at the end of `app.css`): heading, one row per slider (inline
  SVG icon in one stroke style, label as in the panel, "n/10" and a level bar gliding in 0.55 s, the amount
  tweened with the price), an "Alter" row only with a valid age; a level-1 row shows "0,00 €" muted and an
  empty bar. Without `why` the old layout (card only) is used.
- e2e `e2e/offer.test.cjs`, 5 tests, all pass (`cd e2e && NODE_PATH=/usr/local/lib/node_modules_global node
  --experimental-strip-types --no-warnings --test --test-concurrency=1 offer.test.cjs`):
  - the guest page has no panel, chip, age field, range input or panel-only text, and the slide has no
    controls; every `price` and `joined.price` the guest receives, the host sends or receives has exactly
    the six figure keys plus `why` with keys `age`, `levels` (exactly the four), `amounts` (exactly the
    five), all in range; no other message carries `levels`, `why` or `amounts`;
  - default (4 rows, 5/10, −66,67/−66,67/−66,67/−66,66 €); after age 18 and sliders the guest's rows
    show the matching levels, bar widths and amounts (5 rows), the host's slide the same; removing the age
    removes the row on the guest; a level-1 row shows "0,00 €" and an empty bar; in every check the row
    amounts add up to "Du sparst" to the cent;
  - a late joiner and a reloaded guest show the rows;
  - layout with 4 rows and with 5 rows at maximum values (all 10, age 18): the block stays in the title
    column, clear of the lead, the card and the footer, rows do not overlap, nothing inside a row leaves
    it or overflows, label/level/amount do not collide; guest 1920x1080 and 800x450, host 1440x900 and
    960x600 with the panel.

Known and left at the time: at 800x450 the chip covered part of the "Alter" row; fixed in "Owner's
findings on the panel" below.

Full suite, 2 runs in a row on 3f0eac8 (`cd e2e && NODE_PATH=/usr/local/lib/node_modules_global npm test`,
32 tests): **32/32, 32/32**, no failures. Price to the guest: figures after 4-6 ms, numbers settled after
542-550 ms. HD test 1 both times: the guard left HD (720p at 19.4-20.0 fps). Also `cargo fmt --check`,
`cargo clippy --workspace --all-targets -- -D warnings`, `cargo test --workspace`, `cargo test -p wtg-core
--features ts`, `cd web && npm run build` (JS before call 65.7 kB gz of 120, WASM 111.1 of 150) and
`npm test` (5/5) pass; `e2e/visual.test.cjs` 3/3.

## Admin area: change the presentation at /admin (deviation 27, 2026-12-15)

Owner's request: log in as admin, replace a slide or add one between two (like Canva), crop it easily,
delete with a double confirmation. Design and simplifications: `docs/SPEC.md` deviation 27; endpoints and
the per-call deck version: `docs/PROTOCOL.md` "Deck versions and the admin API"; operation and backup:
`docs/OPERATIONS.md` 6a and 7; owner guide: `docs/LIES_MICH.md` "Präsentation ändern".

Done and verified:
- Unit tests (`cargo test --workspace`: core 43, proto 19, room 28, server 19, sfu 27 + 1 ignored, all
  pass; `cargo test -p wtg-core --features ts` 44):
  - deck store (`crates/server/src/deck.rs`): versions are kept and listed newest first, `current` points
    at the last save, a missing or broken `current`/version falls back to the built-in deck (with a log
    line), deck bounds (slide count, layers, titles, one price slide, sources only built-in or uploaded
    files that exist, finite numbers), uploads recognised by content (PNG, JPEG, WebP; SVG, HTML, text,
    truncated files refused), size and dimension limits, content-hash names;
  - admin tokens are their own kind (host and session tokens never verify as admin and vice versa),
    expiry; login attempts limited per IP; the shipped `wtg-live.toml.example` parses (admin off by
    default, `deck_dir` in the data volume);
  - room: a call is pinned to the starting host's deck version, a call re-formed after a restart takes it
    from the returning host, the pin is cleared at the end of the call; deck ids are bounded; engine:
    `hello.deck` is sent and a different `joined.deck` gives `Command::Deck`.
- e2e `e2e/admin.test.cjs`, 5 tests, all pass (`cd e2e && NODE_PATH=/usr/local/lib/node_modules_global
  node --experimental-strip-types --no-warnings --test --test-concurrency=1 admin.test.cjs`):
  - without admin codes `/api/admin*` answers 404 and the page says the area is not set up; wrong codes
    get 401, after 5 the IP gets 429 even with the right code; writes and uploads without a token, with
    a garbage token, a host token and a host code are refused; an SVG (sent as image/png), an HTML file
    and a 1280x720 slide are refused by content; a PNG sent as text/html is stored as `.png`; media answers
    carry a fixed type, `nosniff` and an immutable cache; `/media/..%2Fcurrent` is 404; a deck pointing at a
    file never uploaded, at another site or at `/etc/passwd` is refused;
  - editor: insert with the "+" between slides 2 and 3 → crop starts on "Füllen", centred; dragging far
    stops where the image edge meets the frame (no gap); arrow keys, "+" and the slider zoom; thirds grid
    only while moving; "Einpassen" bars are the blurred dark copy; Enter applies; the stored image is
    1920x1080 with the right content, the original is kept, order and titles are right, the server's
    current deck matches; replace ("Abbrechen" changes nothing; a 1000 px picture shows "Das Bild ist
    dafür recht klein und kann unscharf wirken."); change the crop later (opens where it was); reorder by
    buttons and by drag and drop; rename; delete: cancel at step 1, cancel at step 2, a double click on the
    first confirm does not pass the second, focus on "Abbrechen" in both, then delete for real; undo brings
    it back; "Frühere Fassungen" lists the versions and restores the original as a new version;
  - EXIF orientation 6: a 1600x900 JPEG is placed as 900x1600 (rotated as its EXIF says); in a one-slide
    deck "Löschen" is off with the reason; a save from an outdated base gets 409 (checked through the API;
    the editor's "reload" message for it is not driven by the test);
  - price slide: replace, delete and a dropped file are refused, it can be moved; moved to 14, the panel
    says "Folie 14" and the slide shows the live price; a deck without a price slide: the panel says so;
  - deck versions per call: host starts a call on version A; the deck changes to B and C while it runs;
    host, guest, a late joiner and a reloading guest all show A (same slide count and same slide), a new
    presentation without a call gets the latest; a guest page that loaded the newer deck reloads once
    into the call's version; after a server restart the current deck stays and old versions load.
- Screenshots, looked at: `/tmp/claude-0/s/088984215908/scratchpad/admin/` (login, editor, editor with a
  selected slide, "+" between slides, crop while placing, both delete dialogs, versions; 1440x900 and
  430x900). Fixed after looking: the narrow header had no backing when it wrapped; the versions list
  opened scrolled past its heading (now only the list scrolls).
- `cd web && npm run build`: JS before call 68.0 kB gz (budget 120; was 65.7, the deck loader and
  builtin list), WASM 111.9 kB gz (150), admin page 7.2 kB gz (own entry, not loaded by the presentation).
  `npm test` 5/5. `e2e/offer.test.cjs` 5/5 and `e2e/visual.test.cjs` 3/3 (parity on the built-in deck).
- `lokal-starten.sh` sets the admin code `wtg-admin` (or `ADMIN_CODE=...`) and `data/deck`, and prints the
  admin address and code.

Done, not verified here: Safari, Firefox and mobile browsers (touch "+" visibility, pinch zoom: the pinch
code exists, only Chromium with a mouse was driven); the Docker image with the deck volume (the image
build is out of scope here).

Full suite, 2 runs in a row on 381fe5e (`cd e2e && NODE_PATH=/usr/local/lib/node_modules_global npm test`,
37 tests including the 5 admin tests): **37/37, 37/37**, no failures. Price to the guest: figures after
21 ms and 3 ms, numbers settled after 562 and 551 ms. HD test 1 both times: the guard left HD (720p).
Also `cargo fmt --check`, `cargo clippy --workspace --all-targets -- -D warnings`, `cargo test
--workspace` and `cd web && npm run build` pass (numbers above).

Open: video upload (not offered, the UI says so); pruning old versions and unused media (nothing is
deleted automatically).

## Owner's findings on the panel: F2F ↔ slides transition, chip with total (2026-12-15)

Owner: switching Face to Face → slides shows a black moment; slides → Face to Face shows two logos
(probably only with the panel open). Chip: show the offer total above the monthly rate. Details and the
parity consequence: `docs/SPEC.md` deviation 26, "Owner's findings on the panel".

Done and verified:
- Cause of the two logos, reproduced frame by frame (seeked timeline, 1440x900, panel open): the flight was
  centred on the window (pin at x 720) while the stage area is right of the panel (centre 860), and Face to
  Face's pin-shaped hole was offset by the panel width, so a hole and the pin showed side by side. With the
  panel minimised the prototype itself shows the corner logo together with the dropping pin for a moment.
  Fixed: the transition runs in the area right of the panel, the masks are relative to each element's
  box, the corner logo fades out over the pin's drop.
- `e2e/transition.test.cjs` (new, 4 tests: panel open on slide 1, panel minimised, panel open on the price
  slide, the guest in a call): samples every 0.04 s through both directions (79 frames to Face to Face,
  62 to the slides); asserts that the pin and the destination's hole coincide (centres within 4 px, size
  within 4 %), the pin and Face to Face's corner logo are never both visible, the unscaled lockup is
  centred in the area within 3 px, every 5th frame and the end frame are not a near-uniform black stage
  (mean < 14 and SD < 6 fails). Against the old code it failed with "panel open: slides -> F2F at 0.12 s:
  logo centred next to the panel (720 vs 860)". `cd e2e && NODE_PATH=/usr/local/lib/node_modules_global
  node --experimental-strip-types --no-warnings --test --test-concurrency=1 transition.test.cjs`:
  4/4, three runs in a row.
- `e2e/visual.test.cjs` 3/3 (parity with the panel minimised; the corner logo is hidden in the three
  F2F→slides key frames, see the deviation). Once during the work slide-11 failed with "1.100 % differ,
  max delta 200" and passed at 0.000 % on the rerun: a flake, not changed.
- Chip: total ("932,33 €") above the monthly rate ("83 €/Monat"), the panel's figures; 114x42 px. No
  overlap with the control bar and the bar stays one row at 1440x900, 960x600, 860x600 and 800x450
  (800x450: compact chip 94x38 in the corner). On the price slide with 4 and 5 rows the chip covers no
  row and not the card at those sizes. `e2e/offer.test.cjs` 5/5.
- Minimise/restore in Face to Face: view transition (panel slides, the scene grows/shrinks as one
  picture; before: a one-frame snap, then the headline glided 0.9 s); screencast strips looked at.
- Slider focus ring no longer touches the end labels.
- `cargo fmt --check`, `cargo clippy --workspace --all-targets -- -D warnings`, `cargo test --workspace`,
  `cd web && npm run build` (JS before call 68.4 kB gz of 120, WASM 111.9 of 150), `npm test` 5/5.
- Strips and screenshots, looked at: `/tmp/claude-0/s/088984215908/scratchpad/f2f-fix/`
  (`strip-before-*`, `strip-after-*`, `test-strips/`, `tog3-*`, `chip/`, `chip-price/`).

Not reproduced, not verified: the black moment. Chromium showed none in seeked frames, a real-time
screencast, rAF timing (every 17 ms, no long tasks), with and without a call, panel open and minimised,
slides 1, 11 (video) and 16, host and guest; a 25 fps Playwright video showed a single-frame jump that the
screencast does not show (a recording artefact). In a call the guest's slide shrank at the end of the
flight when the camera rail came back: a jump, not black (removed by the next feature). Safari/macOS may
behave differently; not testable here.

Found (2026-12-15, from the owner's screen recording in Safari, 60 fps): the flight is right and its last
frame shows the slide; then for 0.9 s the whole area of Face to Face is one dark colour (the recording
shows #130b25, Face to Face's background #160c2c) with the control bar already back, then the slide is
there. Cause: `.say{transition:all .9s}` in `web/src/styles/app.css`. `all` includes `visibility`, so
when Face to Face is hidden its text block keeps the computed value `visible` for 0.9 s; Safari keeps the
hidden view's layer, with its background colour, on screen as long as a descendant is visible. Chromium
does not paint it, which is why nothing showed here. Fixed: the transition names `left`, `top` and
`max-width` only.
Verified in Chromium: `transition.test.cjs` now checks after every flight that nothing of the view that
was left is still visible (`checkVisibility`); it failed before the fix ("#f2f div.say", "#f2f p.eyebrow",
...) and passes after it. `transition`, `visual`, `spots`, `offer`: 17/17. Safari: the owner re-tested
on his Mac and confirmed that the dark moment is gone (2026-12-15); not tested here. The prototype in `legacy/app.css` has the same rule; not changed.
Full checks on the hand-over state (2026-12-15, after the fix and the new video spots): fmt and clippy
clean, `cargo test --workspace` 145 passed, web build within budgets, `npm test` 5/5, full e2e 47/47.
Hand-over page for the IT team: `UEBERGABE_IT.md`.
Two earlier guesses were taken out again, because the recording showed they were not the cause:
`decoding="sync"` with a kept stage layer on Safari, and a second way of running the flight on Safari
("hole in the cover"). Kept from that round: the fix of a test race in `offer.test.cjs` (the host's
count-up was read before it ended: "739,03 €" against "739,00 €").

Where the chip still lies on slide content: at 1440x900 it overlaps the stage's bottom 13 px, at
960x600 the bottom-left 28 px (empty on the tested slides); at 800x450 the stage fills the window and the
compact chip lies on the start of slide 16's footer line ("Einmalig · Kein Abo · Alles drin"), which the
control bar covers there anyway.

## Videos over the slides, no camera rail (deviation 28, 2026-12-15)

Owner: during the slides there is no camera rail. The stage keeps its size without a call. The other
person's video lies in the slide's free "video spot", and the own picture is a small circle at the
bottom left. On tight (full) slides the presenter sees and moves or resizes his own silhouette ("So
sieht dich der Kunde"), and the customer's screen follows. Details: `docs/SPEC.md` deviation 28, and
`docs/PROTOCOL.md` "Video place on tight slides".

Done and verified:
- Wire, server and engine:
  - `place` is presenter-only and feature-gated.
  - It is kept per slide for the call and goes out in `joined.places`.
  - It is cleared at call end; a guest's `place` gets `unauthorized`.
  - Deck `spot` with bounds.
  - Unit tests: `place_is_bounded_and_round_trips` (proto),
    `place_is_host_only_kept_per_slide_in_snapshot_and_reset_with_the_call` (room),
    `host_sends_place_only_when_admitted_and_the_server_knows_it_guests_follow_it` (core), and
    `decks_are_bounded` (server: valid and invalid spots, unknown field, old deck without spots).
  - `cargo test --workspace`: 145 passed, 0 failed.
  - `cargo test -p wtg-core --features ts`: 45 passed (engine-types.ts regenerated).
- `e2e/spots.test.cjs` (5 tests, each run in the full suite twice):
  - Test 1:
    - The stage has the same size with and without a call, panel open and minimised.
    - The customer is in the spot on the presenter page and the presenter in the spot on the guest page.
    - The own picture is bottom left.
    - With reduced motion, only opacity transitions.
  - Test 2, slide change 1 → 2:
    - 713 px in 533 ms over 19 frames; peak 3.64 px/ms against an average of 1.34.
    - The same element throughout, and `currentTime` advances.
    - Mid-glide luminance 82 (sd 38): no black frame.
    - Layer: a 400 px spot gets 360p; a 150 px spot gets 180p.
  - Test 3, Face to Face ↔ slides, both directions as a glide:
    - Peak 4.06 and 4.00 px/ms.
    - It ends 0.0 px from the spot.
    - Camera off shows the initial in the spot; camera on brings the picture back.
  - Test 4, price slide with 4 and 5 rows:
    - The spot covers no card, row, heading or text line at host 1440x900, 960x600 and 860x600, and at
      guest 1920x1080, 1280x720 and 800x450.
    - For the host, the own picture, the customer tile, the chip and the control bar do not overlap.
    - The bar stays in one row.
  - Test 5, tight slides:
    - Default place, hint once, the guest page has no silhouette.
    - A drag is sent throttled (3–30 messages).
    - The guest ends at the same slide-relative place and size within 6 slide px (presenter
      (1190, 454, 151), guest (1190, 454, 152)), and glides there.
    - The customer tile and the silhouette move independently; moving the tile sends nothing.
    - Size is clamped at 120 and 640 and at the edges, and never lies under the bar.
    - Leave and return, late joiner, guest reload and host reload keep the place.
    - Reset by double click and Escape.
    - A new call starts at the default.
    - Normal slides: a drag changes nothing and sends nothing.
- `e2e/admin.test.cjs` "video spot":
  - Move, resize, the edge clamp, "Automatisch" and keys.
  - The tight switch is saved in the deck version.
  - The server refuses out-of-bounds spots with 400.
  - A presentation started afterwards uses the new spot.
  - A replaced picture gets a detected spot.
- `e2e/offer.test.cjs`: the former rail test now asserts the stage is as wide as without a call.
  `visual.test.cjs` parity (no call) passes.
- Full suite: `cd e2e && NODE_PATH=/usr/local/lib/node_modules_global npm test` gave 47/47 and 47/47 in
  two runs in a row.
- `cargo fmt --all --check` and `cargo clippy --workspace --all-targets -- -D warnings` are clean.
- `cd web && npm run build`: JS before call is 73.4 kB gz (budget 120); WASM is 115.5 kB gz (budget 150).
- `npm test`: 5/5.
- Built-in spots:
  - `e2e/tools/find-spots.cjs` ran the detector on all 19 slides; every slide was looked at.
  - 10 slides were corrected by hand: 3, 4, 5, 6, 7, 8, 9, 15, 16, 17.
  - 8 slides are tight: 3, 4, 6, 7, 8, 9, 15, 16. (First 10; on 2026-12-15 the owner asked for fixed, larger
    spots on slides 2 and 12 and for the spots of 13 and 14 on the seam between the two halves.)
  - The smallest spot is 150 px, on slide 7.
- Fixed on the way:
  - The own picture stayed black when the own person was added by a later roster update: the stream
    was never attached.
  - The control bar wrapped its labels beside the open panel at 860 px; the labels now hide below 940 px
    there.

Test fixes made during the two full runs (not weakened; each still asserts the same end state):
- control scenario 2: the host's roster is awaited, because it can arrive just after the guest is in
  the call. Failure seen once: "actual: [ 'Tim' ], expected: [ 'Lena', 'Tim' ]".
- spots:
  - The rAF sampler uses the frame timestamp instead of `performance.now()`; a late callback made a
    normal step look like a jump. Failure seen once: "no jump (largest step 232.65… of 712.96…, peak
    9.79… vs average 1.32… px/ms)".
  - The glide time is measured up to 95 % of the way.
  - The F2F test now waits for the presenter's morph to end before pressing `b` again: the page
    ignores the key while busy, as the prototype does. Failure seen: "timeout waiting for guest back on
    the slides".
- One run before these fixes failed media scenario 3 with "video from … stalled: 260 -> 264", under the
  load of the full suite. It passed 3/3 when run alone, and in both final full runs. In that scenario
  the calls are in Face to Face, so the circles do not set the tile size.

Done but not verified by a test:
- The glide when the panel opens or closes. The code re-renders on resize and on the panel's class
  change; this was only seen in screenshots of the open and minimised states.
- Whether the silhouette is understood the first time. It is judged from screenshots only; no user
  has tried it.

Known limits:
- On tight slides, with the window too small for room below or above the slide, the customer tile and
  the own picture lie on the slide's bottom-left corner. With the panel minimised at 1440x900 this
  covers the start of slide 16's footer line; the card and the rows stay clear.
- At the far right edge the silhouette's label is clipped by the window.

Screenshots (looked at): `/tmp/claude-0/s/088984215908/scratchpad/video-spot/`:
- `set/`: seller at 1440x900 on slides 1, 3, 5, 7, 12, 16 and 19; minimised panel; 960x600 and 860x600;
  guest views.
- `shots/`: hint, silhouette at default, moved, large and small with the matching guest views, the
  dragged customer tile, camera off, and the price slide at 800x450.
- `admin/`: the Video-Platz editor.
- `contact-final.jpg` and `spots-auto-vs-hand.tsv`: all 19 spots, auto against hand.

## Animation into the price slide (deviation 29, 2026-12-16)

Owner: an animation before the price slide, "very artistic": what can go wrong without a guide (the grey of
the slides before) against calm, saving and earning with WTG, ending in "Spar mit uns!". Three rounds of his
feedback: (1) a first version with cards on a grey and a cream half was "not artistic enough": now one
scene, the coast in a storm, sunrise, a wave of light; (2) 7 s was "far too fast, one does not get what
is going on": now 17 s, one thing at a time, with pauses, and "no overlaps"; (3) the two labels "Ohne
Guide" / "Mit Work & Travel Guide" looked cramped in the corners: now one large title in the middle at
the top that changes with the light; (4) left and right should belong together: when a line comes in on
the right the red number on the left should go up, and the right should carry no amount or one that fits
the left: now six lines for the six weeks, a week of −500 € with every line, no amounts on the lines, and
in the second half the weeks of slide 13 come back with every line that flips; (5) six steps were too many
to read: now three lines, two weeks with each (−1.000, −2.000, −3.000 €; then +200, +1.600, +3.000 €), in
large two-line cards; (6) the tax line (45 % against 15 %) was "not something we bring": replaced by the
visa application filled in together. The three: job search from Germany, visa application, 24/7 guide;
(7) the pills behind the two titles were too narrow (cause: the reset `#intro p{padding:0}` outranked the
pill's padding, so it had none) and the counter dipped to −500 € at the start of the second half: the
pills have their padding (a test measures the room beside the text), and the counter takes a line's two
weeks together, 0, +200, +1.600, +3.000 €, never negative there (tested every 0.05 s); (8) three stickers
on "24/7 dein Guide an deiner Seite": "+ Anwälte", "+ 3 virtuelle Mitarbeiter", "+ die beste App auf dem
Markt" (his wording, "App" not "Software"), slapped on; a first placement in rows below the card, enlarged,
was wrong for him, and so was a card that grows to hold them: the cards keep their size, the stickers are
slapped onto the card and cover it, each has an icon for its subject, and in the end the card shakes them
off; (9) the stickers a second later and "much cooler, really likeable": each is now a little character
with a face (a smiling pair of scales, three robots, a happy phone with a star), die-cut with a white
edge, that sways and blinks; placed so that every label can be read. The animation is 20.5 s now.

Done and verified (Chromium, test camera):
- `web/src/ui/price-intro.ts`, styles at the end of `web/src/styles/app.css`, texts `intro` in
  `web/src/i18n/de.ts`, hook in `go()` (`web/src/ui/stage.ts`), skip for guests in `web/src/call/call.ts`.
- `e2e/intro.test.cjs`, 6 tests (the story test also: no sticker before the third line has flipped, then
  a second after it one every 0.7 s, each lying on the third card and a character with a face, no sticker
  over another one's text; after the shake they are gone and the three lines stand free; in a call both
  are on the price slide after 20.7 s):
  - the story in order: three lines; with line k the counter is at −1.000·k and 2k weeks stand, no
    amounts on the lines; the wave takes the counter up to 0 (never down) and empties the weeks while
    the lines wait; then with line k flipped the counter is at +200, +1.600, +3.000 and the weeks read
    −500, +700 …; all have left before the headline; it ends on the price slide with no styles left;
  - nothing lies on anything else: every 0.1 s the boxes of title, label, counter, caption, weeks, lines,
    headline, sun, island and birds are compared pairwise; the check found three overlaps while it was
    written (a line dropping across the one above, the counter swelling into its label, the island's box
    reaching the headline), all removed;
  - skip by key and by click, the skipping key press does not page on; it plays again next time;
  - none backwards, on a jump, with reduced motion;
  - in a call both play it (12–28 ms after the key press), both are on the price slide after 17.1 s,
    a skip reaches the guest in 11–33 ms, the video circles are hidden meanwhile.
- `intro` 6/6 on the final state. With `spots`, `offer`, `transition`, `visual` before the title and the
  coupling changes: 22/22. `npm test` 5/5. JS before the call 77.8 kB gz.
- Looked at: stills every 0.5 s and a 30 fps render (1920x1080, frames seeked on the timeline).

The owner accepted this version (2026-12-16, "Sticker passen").

Full checks on the final state (2026-12-16): fmt and clippy clean, `cargo test --workspace` 145 passed, web
build within budgets (JS before the call 79.5 kB gz), `npm test` 5/5, full e2e 52/53. The one failure:
"synced slide video (spec 13, M5)", "slide video in sync within 100 ms (42, 42, 43, 43, 43, 43, 64, 121)":
one of eight samples over the bound under full-suite load; run alone it passed 3/3. The animation does not
touch that path (slides 11 and 12).

Not verified: Safari and phones (frame rate with the canvas, the mask and the stickers' drop-shadow outline).
