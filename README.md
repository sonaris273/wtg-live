# WTG Live v2

Live sales presentation of Work and Travel Guide with a built-in video call: slides and the
"Face to Face" view render natively in every browser, the call runs through a Rust SFU.

- Hand-over to the IT team, in German (what is in here, what is still to do): `UEBERGABE_IT.md`.
- Architecture and plan: `docs/SPEC.md`. Progress: `docs/STATUS.md`. Protocol: `docs/PROTOCOL.md`.
- Owner guide in German: `docs/LIES_MICH.md`. Operations: `docs/OPERATIONS.md`.
- Offer panel and price slide (provisional price formula, to be adjusted by the IT team):
  `web/src/offer/README.md` (German). Formula test: `cd web && npm test`.
- Admin area `/admin` (change the slides for good; off unless `admin_codes` is set): spec deviation 27,
  `docs/OPERATIONS.md` 6a, editor in `web/src/admin/`.
- The prototype (served from `main` via GitHub Pages) is kept for reference in `legacy/`.

Quick start (development):

    cd web && npm install && npm run build && cd ..
    cargo run -p wtg-server            # http://localhost:8080

Try it on your own machine (Mac or Linux; installs what is missing after asking, builds, starts on
http://localhost:8080 with the presenter code `wtg-test` and the admin code `wtg-admin` for
http://localhost:8080/admin):

    ./lokal-starten.sh

Production: `deploy/` (Docker Compose with Caddy, optional coturn); see `docs/OPERATIONS.md`.

Checks:

    cargo fmt --check && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace
    cd web && npm test                                   # price formula (provisional) unit test
    cargo build -p wtg-server --features test-hooks      # the browser tests need the test hooks
    cd e2e && NODE_PATH=<playwright install> npm test    # Chromium end-to-end suite
    cd e2e && node soak.cjs                              # 30-minute soak (WTG_SOAK_MIN to change)
    cargo deny check                                     # advisories, bans, licenses, sources
