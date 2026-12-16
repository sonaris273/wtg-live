# WTG Live v2 – Übergabe an das IT-Team

Stand: 15.12.2026. Diese Seite sagt, was im Paket ist, wie ihr es startet und was ihr noch tun müsst.
Alles Weitere steht in den verlinkten Dateien.

## Was das ist

Die Verkaufspräsentation von Work and Travel Guide mit eingebautem Videocall, neu gebaut:

- ein Server (Rust, eine Datei) für Webseite, Anmeldung und Bild/Ton-Verteilung,
- die Webseite (TypeScript, ohne Framework) mit Folien, Face to Face, Call, Angebots-Leiste und Admin-Bereich,
- der alte Prototyp liegt nur zum Vergleich in `legacy/`.

## Zuerst lesen

| Datei | Wofür |
|---|---|
| `README.md` | Überblick, Schnellstart, alle Prüfbefehle |
| `docs/OPERATIONS.md` | Server aufsetzen, aktualisieren, überwachen, Fehler suchen |
| `docs/SPEC.md` | Aufbau und alle Entscheidungen (Abweichungen 1–29) |
| `docs/PROTOCOL.md` | Nachrichten zwischen Browser und Server |
| `docs/STATUS.md` | Was geprüft ist und was nicht, mit Befehlen und Ergebnissen |
| `docs/MANUAL_TESTS.md` | Liste für Tests von Hand (Browser, Geräte, Netze) |
| `docs/LIES_MICH.md` | Anleitung für Tim, ohne Fachbegriffe |
| `web/src/offer/README.md` | Preisformel: was vorläufig ist und wo ihr eure Regel eintragt |

## Lokal starten

    ./lokal-starten.sh

Das Skript fragt, bevor es Fehlendes installiert (Rust, Node), baut alles und startet auf
http://localhost:8080. Präsentator-Code `wtg-test`, Admin-Bereich http://localhost:8080/admin mit `wtg-admin`.
Beide Codes gelten nur für diesen Probelauf.

## Auf den Server bringen

Schritt für Schritt in `docs/OPERATIONS.md`, Abschnitt 2. Kurz:

1. Server mit Docker und eine Adresse, die auf ihn zeigt.
2. In `deploy/`: `.env` und `wtg-live.toml` aus den Beispielen anlegen und ausfüllen.
3. Zugangscodes als Fingerabdruck eintragen (`hash-code`), für Präsentatoren und, wenn gewünscht, für den Admin-Bereich.
4. `docker compose up -d`, dann `https://<adresse>/healthz` prüfen.

In der Firewall offen sein müssen TCP 80 und 443 (Webseite) und UDP 3478 (Bild und Ton). Für Gäste in
Firmennetzen braucht es zusätzlich ein Relay (Abschnitt 3).

**Wichtig:** Die Dateien in `deploy/` (Dockerfile, Compose, Caddy) sind geschrieben, aber noch nie gelaufen.
In der Entwicklungsumgebung gab es kein Docker. Rechnet beim ersten Aufsetzen mit Nacharbeit.

## Was ihr noch tun müsst

1. **Preisformel eintragen.** Die Formel in `web/src/offer/formula.ts` ist aus einem einzigen Screenshot eurer
   Seite „Angebot erstellen“ abgeleitet; die Regel fürs Alter ist ausgedacht. Tragt eure echte Regel ein,
   passt den Test an (`cd web && npm test`) und setzt `FORMULA_CONFIRMED = true`. Erst dann verschwindet
   beim Verkäufer der Hinweis „Preisformel noch nicht bestätigt“. Die Grenzen, die der Server prüft, stehen
   in `crates/proto/src/msg.rs` (`Price::valid`).
2. **Anbindung an das CRM entscheiden.** Die Angebots-Leiste rechnet heute selbst und kennt das CRM nicht.
   Ob Preis und Eingaben aus dem CRM kommen oder dorthin zurückgehen sollen, ist offen.
3. **Hosting festlegen:** Server, Adresse, Relay-Dienst.
4. **Von Hand testen** nach `docs/MANUAL_TESTS.md`: iPhone, Android, Firefox, echte Kameras, Firmennetz.
   Geprüft ist bisher automatisch in Chromium mit Testkamera. In Safari auf dem Mac hat Tim die Folien,
   Face to Face und die Angebots-Leiste ausprobiert. Ein Call auf echten Geräten ist nirgends als getestet
   festgehalten.
5. **1080p** ist ausgeschaltet (`WTG_HD`). Erst nach einem Versuch mit echten Kameras einschalten.

## Bekannte Grenzen

- Die Animation vor der Preisfolie (Abweichung 29) zitiert feste Sätze und Zahlen der eingebauten Folien
  (`intro` in `web/src/i18n/de.ts`). Ändert ihr diese Folien, ändert die Texte dort mit. In Safari und auf
  Handys ist sie noch nicht getestet.

- Admin-Bereich: neue Folien sind Bilder (PNG, JPEG, WebP). Video und PDF lassen sich dort nicht hochladen.
- Wie viele Calls ein Server gleichzeitig schafft, ist nicht gemessen (`docs/OPERATIONS.md`, Abschnitt 1).
- Auf vollen Folien können bei minimierter Leiste das eigene Bild und der Kundenkreis den Anfang der
  Fußzeile der Preisfolie verdecken.
- Der alte Prototyp in `legacy/` zeigt in Safari nach Face to Face kurz eine dunkle Fläche
  (`.say{transition:all .9s}` in `legacy/app.css`). In v2 ist das behoben, im Prototyp nicht.

## Prüfstand dieses Pakets

Am 15.12.2026 gelaufen, auf dem Stand vor der Animation zur Preisfolie (Entwicklungsumgebung: Linux, Chromium,
Testkamera):

| Prüfung | Ergebnis |
|---|---|
| `cargo fmt --all --check` | sauber |
| `cargo clippy --workspace --all-targets -- -D warnings` | sauber |
| `cargo test --workspace` | 145 bestanden, 0 fehlgeschlagen |
| `cd web && npm run build` | gebaut, Größen im Rahmen |
| `cd web && npm test` (Preisformel) | 5 von 5 |
| `cd e2e && npm test` (Browser-Tests, komplett) | 47 von 47 |

Am 16.12.2026 kam die Animation vor der Preisfolie dazu. Danach gelaufen: ihre 4 neuen Tests und die
betroffenen Gruppen (zusammen 21 von 21), `npm test` 5 von 5. Der komplette Browser-Lauf wurde danach nicht
wiederholt.

Zwei der Browser-Tests messen Zeiten (Verzögerung des Rauschfilters, 1080p) und sind auf einer ausgelasteten
Maschine schon einmal durchgefallen; einzeln wiederholt liefen sie durch. Details in `docs/STATUS.md`.
