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

## M1 — Control plane

Not done yet.

## M2 — Media plane

Not started.

## M3 — Quality and recovery

Not started.

## M4 — Production

Not started.

## M5 — Beyond Meet

Not started.
