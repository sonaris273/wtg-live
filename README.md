# WTG Live v2

Live sales presentation of Work and Travel Guide with a built-in video call: slides and the
"Face to Face" view render natively in every browser, the call runs through a Rust SFU.

- Architecture and plan: `docs/SPEC.md`. Progress: `docs/STATUS.md`. Protocol: `docs/PROTOCOL.md`.
- Owner guide in German: `docs/LIES_MICH.md`. Operations: `docs/OPERATIONS.md`.
- The prototype (served from `main` via GitHub Pages) is kept for reference in `legacy/`.

Quick start (development):

    cd web && npm install && npm run build && cd ..
    cargo run -p wtg-server            # http://localhost:8080
