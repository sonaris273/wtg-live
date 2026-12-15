#!/usr/bin/env bash
# WTG Live auf dem eigenen Rechner ausprobieren (Mac oder Linux).
#
#   ./lokal-starten.sh
#   (eigene Codes: CODE=... ADMIN_CODE=... ./lokal-starten.sh)
#
# Baut die Seite und den Server und startet beides auf http://localhost:8080 (anderer Port: PORT=9000 ./lokal-starten.sh).
# Nur zum Ausprobieren auf diesem Rechner: von anderen Geräten aus ist die Seite so nicht erreichbar.
# Beim ersten Mal dauert der Bau einige Minuten, danach Sekunden. Beenden mit Ctrl+C.
set -euo pipefail
cd "$(dirname "$0")"

PORT="${PORT:-8080}"
CODE="${CODE:-wtg-test}"
ADMIN_CODE="${ADMIN_CODE:-wtg-admin}"
BINDGEN=0.2.130

sag() { printf '\n==> %s\n' "$*"; }
frag() { printf '%s [Enter = ja, Ctrl+C = abbrechen] ' "$*"; read -r _; }

# Rust, falls schon installiert, aber in diesem Fenster noch nicht im Pfad.
[ -f "$HOME/.cargo/env" ] && . "$HOME/.cargo/env"

if [ "$(uname)" = Darwin ] && ! xcode-select -p >/dev/null 2>&1; then
  sag "Es fehlen Apples Entwickler-Werkzeuge (kostenlos)."
  echo "Es öffnet sich gleich ein Fenster von Apple: dort auf 'Installieren' klicken."
  echo "Wenn das fertig ist, dieses Skript noch einmal starten."
  xcode-select --install || true
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  if command -v brew >/dev/null 2>&1; then
    frag "Node fehlt. Jetzt mit Homebrew installieren?"
    brew install node
  else
    sag "Node fehlt."
    echo "Bitte von https://nodejs.org die Version 'LTS' laden und installieren, dann dieses Skript noch einmal starten."
    exit 1
  fi
fi

if ! command -v cargo >/dev/null 2>&1; then
  frag "Rust fehlt. Jetzt mit dem offiziellen Installer (rustup.rs) in deinen Benutzerordner installieren?"
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
  . "$HOME/.cargo/env"
fi

if command -v rustup >/dev/null 2>&1; then
  rustup target list --installed | grep -q '^wasm32-unknown-unknown$' || {
    sag "Rust-Zusatz für den Browser wird geladen"
    rustup target add wasm32-unknown-unknown
  }
fi

if [ "$(wasm-bindgen --version 2>/dev/null | awk '{print $2}')" != "$BINDGEN" ]; then
  sag "Hilfswerkzeug wasm-bindgen $BINDGEN wird gebaut (einmalig, ein paar Minuten)"
  cargo install wasm-bindgen-cli --version "$BINDGEN" --locked
fi

sag "Seite wird gebaut"
(cd web && npm install --no-audit --no-fund && npm run build)

sag "Server wird gebaut (beim ersten Mal einige Minuten)"
cargo build -p wtg-server

mkdir -p data
SERVER=target/debug/wtg-live-server

export WTG_HTTP_LISTEN="127.0.0.1:$PORT"
export WTG_PUBLIC_URL="http://localhost:$PORT"
export WTG_UDP_BIND=127.0.0.1
export WTG_UDP_PORT="${UDP_PORT:-3478}"
export WTG_PUBLIC_IPS=127.0.0.1
export WTG_SECRET_FILE=data/token.secret
export WTG_SUMMARY_DIR=data
export WTG_WEB_ROOT=web/dist
export WTG_LOG_JSON=0
export WTG_LOG_LEVEL="${WTG_LOG_LEVEL:-warn}"
export WTG_HOST_CODES="$("$SERVER" hash-code "$CODE")"
export WTG_ADMIN_CODES="$("$SERVER" hash-code "$ADMIN_CODE")"
export WTG_DECK_DIR=data/deck

cat <<EOF

==> WTG Live läuft:  http://localhost:$PORT
    Zugangscode für den Präsentator:  $CODE

    So testest du:
    1. Die Adresse in Chrome öffnen, auf "Call" klicken, den Code eingeben, "Call starten".
    2. "Gast-Link kopieren" und den Link in einem zweiten Chrome-Fenster öffnen.
    3. Dort anklopfen, im ersten Fenster "Reinlassen".
    Tipp: Kopfhörer benutzen oder in einem Fenster das Mikrofon ausschalten, sonst pfeift es.

    Präsentation ändern (Folien austauschen, einfügen, zuschneiden, löschen):
    http://localhost:$PORT/admin  –  Admin-Code:  $ADMIN_CODE
    Die Änderungen liegen im Ordner data/deck und bleiben nach einem Neustart erhalten.

    Beenden: Ctrl+C in diesem Fenster.

EOF

if [ "${OPEN:-1}" = 1 ]; then
  (sleep 1; { command -v open >/dev/null 2>&1 && open "http://localhost:$PORT"; } || true) &
fi
exec "$SERVER"
