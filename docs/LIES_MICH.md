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
   Wenn du die Präsentation selbst ändern willst (siehe „Präsentation ändern“), leg genauso einen
   Admin-Code fest; sein Ergebnis kommt bei `WTG_ADMIN_CODES` hinein. Nimm dafür einen anderen Code.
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

## Wo dein Kunde im Call erscheint

Im Call bleiben die Folien so groß wie ohne Call. Dein Kunde erscheint als runder Kreis direkt auf der
Folie, an einer freien Stelle, wo nichts Wichtiges steht (dem „Video-Platz“ der Folie). Beim Blättern
gleitet sein Bild zur freien Stelle der nächsten Folie. Du selbst bist ein kleiner Kreis unten links;
mit dem Kamera-Knopf schaltest du dein Bild wie gewohnt aus und an. Dein Kunde sieht es genau
umgekehrt: dich auf dem Video-Platz, sich selbst klein unten links. Sind mehrere Gäste da, bekommt der
den Platz, der zuletzt gesprochen hat.

**Volle Folien:** Manche Folien haben kaum Platz (zum Beispiel Folie 7 mit den Handys). Dort siehst du
dich selbst als durchsichtigen, schimmernden Umriss mit „So sieht dich der Kunde“ – genau da und so
groß, wie dein Kunde dich gerade sieht. Verdeckt dein Bild etwas, das du gerade erklärst, zieh den
Umriss einfach woanders hin oder mach ihn mit dem kleinen Griff am Rand kleiner. Der Bildschirm deines
Kunden macht das sofort mit. Doppelklick auf den Umriss (oder die Esc-Taste) stellt ihn zurück. Das
Bild deines Kunden liegt auf solchen Folien unten links neben deinem; du kannst es für dich allein
verschieben, beim Kunden ändert sich dadurch nichts. Auf allen anderen Folien bleibt alles fest an
seinem Platz.

## Das Angebot links (nur du siehst die Regler)

Links neben den Folien steht eine schmale Leiste „Angebot erstellen“. Dein Gast sieht die Leiste nie,
auch nicht im Call. Dort trägst du während des Gesprächs ein, was du über den Kunden erfährst: sein Alter und vier
Regler von 1 bis 10 (Arbeitserfahrung, Abschluss / Ausbildung, Kompetenzlevel, Englischlevel). Oben in der
Leiste siehst du sofort den Preis.

Auf der Preisfolie (Folie 16 „Individuelle Kalkulation“, solange du sie nicht verschiebst) sieht dann jeder die Preiskarte „Dein Preis“. Bewegst du einen
Regler, ändern sich die Zahlen dort live, auch beim Gast. Was du links einstellst, sieht dein Kunde auf
der Preisfolie als Erklärung seines Preises: unter „So setzt sich dein Preis zusammen“ steht jede Stufe mit
ihrem Betrag, und das Alter, wenn du eins eingetragen hast.

- Mit dem Pfeil oben rechts machst du die Leiste klein. Unten links bleibt ein kleiner Knopf: oben der Gesamtpreis
  des Angebots, darunter die Monatsrate;
  ein Klick holt die Leiste zurück. Die Folien werden dabei wieder groß.
- Deine Einstellungen bleiben auch nach dem Neuladen und bei einem neuen Call erhalten. „Zurücksetzen“
  stellt alles auf 5 zurück – am besten vor jedem neuen Kunden.
- Hast du einen Regler mit der Maus verstellt, blättert dein Klicker danach wie gewohnt die Folien. Nur
  solange du im Alters-Feld tippst (oder einen Regler mit der Tastatur bedienst), blättern die Pfeiltasten
  nicht.

**Achtung:** Die Preisformel ist noch vorläufig (aus einem Screenshot abgeleitet, die Alters-Regel ist
ausgedacht). Die Leiste zeigt dir das als roten Hinweis. Nenn den Preis noch nicht verbindlich, bis das
IT-Team die Formel geprüft hat. Anleitung für das IT-Team: `web/src/offer/README.md`.

## Die Animation vor der Preisfolie

Wenn du von der Folie davor einen Schritt weiter auf die Preisfolie gehst, läuft zuerst 20,5 Sekunden eine
Animation: erst der Sturm „Ohne Guide“ – rechts drei Zeilen, was schiefgehen kann (Jobsuche, Visum, keine
Hilfe), und mit jeder Zeile vergehen links zwei Wochen: −1.000 €, −2.000 €, −3.000 €. Dann geht die Sonne
auf und stellt den Zähler auf 0. Die drei Zeilen klappen einzeln ins Gute um, und links zählt es mit hoch:
+200 €, +1.600 €, +3.000 €, wie auf Folie 13. Auf die dritte Karte („24/7 dein Guide an deiner Seite“)
werden danach drei Sticker geklatscht: „+ Anwälte“, „+ 3 virtuelle Mitarbeiter“, „+ die beste App auf dem
Markt“. Kurz darauf schüttelt sich die Karte und wirft sie wieder ab. Am Ende steht „Spar mit uns!“, und die Sonne öffnet sich zur Preisfolie. Dein Kunde
sieht sie gleichzeitig; die Kamerakreise sind solange ausgeblendet.

- Überspringen: einfach noch einmal weiterklicken (oder auf die Folie klicken). Du landest dann direkt auf
  der Preisfolie, nicht eine Folie weiter.
- Sie läuft nicht, wenn du rückwärts gehst oder über die Übersicht direkt auf die Preisfolie springst.
- Alle Zahlen und Sätze darin stammen von euren Folien. Wenn ihr diese Folien ändert, muss die IT die
  Texte der Animation mit ändern.

## Präsentation ändern

Du kannst die Folien selbst austauschen, ohne jemanden aus der Technik. Öffne
`https://deine-adresse/admin` und melde dich mit deinem Admin-Code an. (Ist dort kein Anmeldefeld,
sondern ein Hinweis, ist noch kein Admin-Code eingerichtet: siehe „Zum ersten Mal starten“.)

Du siehst alle Folien nebeneinander, mit Nummer und Titel. Klick auf eine Folie, dann erscheinen unten
die Knöpfe:

- **Ersetzen:** ein neues Bild für diese Folie wählen (PNG, JPG oder WebP). Du kannst ein Bild auch
  einfach aus einem Ordner auf die Folie ziehen.
- **Zuschnitt ändern:** den Ausschnitt eines Bildes, das du hochgeladen hast, neu wählen.
- **Titel ändern:** den Namen der Folie (den sieht nur ihr in der Übersicht).
- **Nach vorn / Nach hinten:** die Folie einen Platz verschieben. Ziehen mit der Maus geht auch.
- **Löschen:** du wirst zweimal gefragt. Beim zweiten Mal steht der Knopf an einer anderen Stelle,
  damit nichts aus Versehen passiert.

**Neue Folie einfügen:** zwischen zwei Folien (und vor der ersten, hinter der letzten) ist ein runder
„+“-Knopf. Am Computer erscheint er, wenn du mit der Maus dorthin fährst. Klick darauf und wähl ein Bild.

**Bild zuschneiden:** Danach öffnet sich ein Rahmen im Folienformat. Zieh das Bild an die richtige
Stelle, zoom mit dem Mausrad, zwei Fingern oder dem Regler. „Füllen“ füllt die ganze Folie (es bleiben
nie Ränder). „Einpassen“ zeigt das ganze Bild; die Ränder werden mit einer unscharfen Kopie des Bildes
gefüllt. Unten siehst du, wie die Folie aussehen wird. Dann „Übernehmen“. Ist das Bild recht klein,
sagt dir das ein Hinweis: es kann dann unscharf wirken.

Gut zu wissen:

- Jede Änderung wird sofort gespeichert (oben steht „Gespeichert“). Klappt das nicht, steht dort ein
  Hinweis mit dem Knopf „Nochmal versuchen“.
- **Rückgängig** macht die letzte Änderung rückgängig. Unter **Frühere Fassungen** findest du jeden
  früheren Stand, auch die ursprüngliche Präsentation, und holst ihn mit „Wiederherstellen“ zurück.
  Auch gelöschte Folien bekommst du so wieder. Es geht nichts verloren.
- Die Änderungen gelten für Präsentationen, die du ab jetzt öffnest. Ein Call, der gerade läuft,
  behält seine Folien. Lade die Seite neu, bevor du den nächsten Call startest.
- Die Preisfolie („Preisfolie, live“) kannst du verschieben, aber nicht ersetzen oder löschen: sie zeigt
  den Preis live. Die Videofolien behalten ihre Videos; du kannst sie verschieben, umbenennen, löschen
  oder durch ein Bild ersetzen. Videos und PDFs kann man nicht hochladen.
- Die letzte übrige Folie kann man nicht löschen.

**Video-Platz:** Unter den Knöpfen siehst du die Folie mit einem Kreis. Dort erscheint im Call dein
Gesprächspartner. Zieh den Kreis an eine freie Stelle, wo kein Text und kein Gesicht ist; mit dem Griff
unten rechts am Kreis änderst du die Größe. „Automatisch“ sucht die freie Stelle selbst (bei einem neuen
Bild passiert das von allein). Ist die Folie so voll, dass nur ein kleiner Kreis passt, setz den Haken bei
„Wenig Platz: Video im Call verschiebbar“: dann kannst du im Call dein Bild auf dieser Folie verschieben
(siehe „Wo dein Kunde im Call erscheint“).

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
