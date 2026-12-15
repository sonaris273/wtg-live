# WTG Live – Lies mich

Diese Anleitung ist für dich als Besitzer. Sie erklärt in einfachen Worten, wie du WTG Live startest,
aktualisierst und prüfst, und was du tust, wenn ein Gast nicht reinkommt. Die technische Fassung für
Fachleute steht in `OPERATIONS.md`.

## Was ist WTG Live?

Deine Live-Präsentation mit eingebautem Videoanruf. Du (der Präsentator) öffnest die Seite, startest den
Anruf und schickst dem Gast einen Link. Der Gast klopft an, du lässt ihn rein, und ihr seht und hört euch,
während du die Folien zeigst.

Anders als der alte Prototyp braucht WTG Live einen eigenen kleinen Server mit fester Internetadresse.
Darauf läuft ein einziges Programm, das die Seite ausliefert und Ton und Bild zwischen euch weiterreicht.
Aufgezeichnet wird nichts.

## Was du brauchst

1. Einen kleinen Server (VPS) in Deutschland, etwa 5–10 € im Monat, mit 2 Prozessorkernen und 4 GB
   Arbeitsspeicher. Darauf muss Docker installiert sein.
2. Eine Adresse (Domain), z. B. `live.deine-firma.de`, die auf die IP-Adresse des Servers zeigt.
3. Für Gäste in Firmennetzen: einen „Relay“-Dienst (empfohlen: Cloudflare, die Grundmenge ist kostenlos).
   Ohne Relay klappt der Anruf in manchen Firmen- und Hotelnetzen nicht.

## Zum ersten Mal starten

Am besten macht das einmal eine technisch versierte Person mit dir zusammen (Anleitung in
`OPERATIONS.md`). Kurz gesagt:

1. Das Projekt auf den Server kopieren.
2. Im Ordner `deploy` die Dateien `.env.example` nach `.env` und `wtg-live.toml.example` nach
   `wtg-live.toml` kopieren und ausfüllen (Adresse, IP, Relay).
3. Für jeden Präsentator einen Zugangscode festlegen. Der Code selbst wird nicht gespeichert, nur ein
   „Fingerabdruck“ davon:
   `docker compose run --rm wtg-live hash-code DEIN-CODE`
   Das Ergebnis kommt in `.env` bei `WTG_HOST_CODES` (mehrere mit Komma trennen).
4. Starten: `docker compose up -d --build`
5. Im Browser `https://deine-adresse/healthz` öffnen. Steht dort `"ok": true`, läuft alles.

## Jeden Tag

Nichts. Der Server startet nach einem Neustart von selbst wieder.

So präsentierst du:

1. `https://deine-adresse` öffnen, auf den Knopf „Call“ klicken.
2. Beim ersten Mal deinen Zugangscode eingeben (der Browser merkt ihn sich), dann „Call starten“.
3. Mit „Gast-Link kopieren“ den Link kopieren und dem Gast schicken.
4. Wenn der Gast anklopft, auf „Reinlassen“ klicken.

Mit Shift+D siehst du eine kleine Übersicht: wie gut die Verbindung zu jedem Gast ist.

## Das Angebot links (nur du siehst die Regler)

Links neben den Folien steht eine schmale Leiste „Angebot erstellen“. Dein Gast sieht die Leiste nie,
auch nicht im Call. Dort trägst du während des Gesprächs ein, was du über den Kunden erfährst: sein Alter und vier
Regler von 1 bis 10 (Arbeitserfahrung, Abschluss / Ausbildung, Kompetenzlevel, Englischlevel). Oben in der
Leiste siehst du sofort den Preis.

Auf Folie 16 „Individuelle Kalkulation“ sieht dann jeder die Preiskarte „Dein Preis“. Bewegst du einen
Regler, ändern sich die Zahlen dort live, auch beim Gast. Was du links einstellst, sieht dein Kunde auf
Folie 16 als Erklärung seines Preises: unter „So setzt sich dein Preis zusammen“ steht jede Stufe mit
ihrem Betrag, und das Alter, wenn du eins eingetragen hast.

- Mit dem Pfeil oben rechts machst du die Leiste klein. Unten links bleibt ein Knopf mit dem Monatspreis;
  ein Klick holt die Leiste zurück. Die Folien werden dabei wieder groß.
- Deine Einstellungen bleiben auch nach dem Neuladen und bei einem neuen Call erhalten. „Zurücksetzen“
  stellt alles auf 5 zurück – am besten vor jedem neuen Kunden.
- Hast du einen Regler mit der Maus verstellt, blättert dein Klicker danach wie gewohnt die Folien. Nur
  solange du im Alters-Feld tippst (oder einen Regler mit der Tastatur bedienst), blättern die Pfeiltasten
  nicht.

**Achtung:** Die Preisformel ist noch vorläufig (aus einem Screenshot abgeleitet, die Alters-Regel ist
ausgedacht). Die Leiste zeigt dir das als roten Hinweis. Nenn den Preis noch nicht verbindlich, bis das
IT-Team die Formel geprüft hat. Anleitung für das IT-Team: `web/src/offer/README.md`.

## Aktualisieren

1. Neue Version auf den Server holen (z. B. `git pull`).
2. `docker compose up -d --build`

Läuft gerade ein Anruf, merken die Teilnehmer davon nur eine kurze Pause von wenigen Sekunden. Sie müssen
nichts anklicken. Besser trotzdem zwischen zwei Terminen aktualisieren.

## Prüfen, ob alles läuft

- `https://deine-adresse/healthz` zeigt `"ok": true`, die Version und wie viele Räume gerade offen sind.
- `docker compose ps` zeigt beide Dienste (`wtg-live` und `caddy`) als „running“.
- `docker compose logs --tail 100 wtg-live` zeigt die letzten Meldungen.

## Wenn ein Gast nicht reinkommt

Geh die Punkte der Reihe nach durch:

1. **Sieht der Gast die Seite überhaupt?** Wenn nicht: stimmt der Link? Läuft der Server (`/healthz`)?
2. **Kein Kamera- oder Mikrofonzugriff?** Der Gast muss im Browser „Erlauben“ wählen. Hat er einmal
   „Blockieren“ geklickt, muss er das in den Browser-Einstellungen der Seite ändern. Er kann auch ohne
   Kamera beitreten.
3. **Gast klopft, aber es passiert nichts?** Prüfe, ob bei dir die Anklopf-Karte erscheint. Wenn nicht,
   die Seite bei dir neu laden – du bleibst im Anruf.
4. **Gast ist drin, aber kein Ton und kein Bild?** Fast immer ein Firmen- oder Hotelnetz, das solche
   Verbindungen sperrt. Dafür ist der Relay-Dienst da. Prüfe in `.env`, ob `WTG_RELAY_MODE` gesetzt ist
   (`cloudflare` oder `static-secret`). Ohne Relay: Gast soll es über das Handy-Netz versuchen.
5. **Ton da, aber das Bild steht?** Dann ist die Verbindung des Gastes schwach. Er sieht „Bild pausiert –
   schwache Verbindung“. Das Bild kommt von selbst zurück, sobald die Verbindung besser wird. Der Ton hat
   immer Vorrang.
6. **Ton fehlt nur beim Gast?** Auf iPhones muss man manchmal einmal auf „Ton einschalten“ tippen.
7. **„Der Call ist gerade voll“?** Es passen höchstens 8 Personen in einen Call.
8. **Die Seite sagt, sie muss neu geladen werden?** Es gibt eine neue Version. Einmal neu laden.
9. **Was der Gast vor dem Beitreten sieht:** Die Seite prüft drei Sekunden lang seine Verbindung und
   schreibt dann „gut“, „schwach“ oder „über einen Umweg“. „Schwach“ heißt: Es kann ruckeln, der Ton hat
   trotzdem Vorrang. „Über einen Umweg“ heißt: Es läuft über den Relay-Dienst – das klappt, ist aber etwas
   träger.
10. **„Geräusche stärker filtern“** (vor dem Beitreten, unter den Geräten): filtert Lüfter, Tippen und
    Straßenlärm stärker heraus als der Browser selbst. Kostet etwa ein Hundertstel Sekunde Verzögerung.
    Gibt es nur in Chrome und Edge; in Firefox und Safari fehlt der Schalter.
11. **Gestochen scharfes Bild zu zweit:** Sind nur zwei im Call und ist die Leitung auf beiden Seiten
    schnell genug, schaltet das Bild nach etwa 20 Sekunden von selbst auf Full HD. Kommt eine dritte
    Person dazu oder wird die Leitung schwächer, geht es von selbst zurück.

Hilft das alles nicht: Uhrzeit des Anrufs notieren und der technischen Person geben. Zu jedem Anruf wird
eine kurze technische Zusammenfassung gespeichert (ohne Namen), mit der sich der Fehler finden lässt.

## Datenschutz in einem Satz

Keine Konten, keine Cookies, keine Aufzeichnung; die technischen Zusammenfassungen enthalten keine Namen und
werden nach 30 Tagen gelöscht.
