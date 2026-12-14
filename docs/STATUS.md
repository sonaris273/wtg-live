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

## M2 — Media plane

Not started.

## M3 — Quality and recovery

Not started.

## M4 — Production

Not started.

## M5 — Beyond Meet

Not started.
