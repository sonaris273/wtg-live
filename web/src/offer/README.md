# Angebot und Preisfolie – für das IT-Team

**Wichtig: Die Preisformel ist vorläufig und muss noch an eure echte Regel angepasst werden.**
Sie wurde aus einem einzigen Screenshot eurer Seite „Angebot erstellen“ abgeleitet. Die Regel fürs Alter
ist ausgedacht. Bitte prüft beides und tragt eure Regel ein (Anleitung unten).

## Was es macht

- **Angebots-Leiste (nur Präsentator):** Links neben den Folien sieht nur der Verkäufer eine schmale Leiste
  mit „Alter (Jahre)“ und den vier Reglern (Arbeitserfahrung, Abschluss / Ausbildung, Kompetenzlevel,
  Englischlevel, je 1–10). Sie lässt sich klein machen (unten links bleibt ein Knopf mit dem Monatspreis).
  Die Eingaben bleiben im Browser des Verkäufers.
- **Preisfolie (Folie 16 „Individuelle Kalkulation“, alle sehen sie):** Die Karte „Dein Preis“ wie auf
  eurer Seite. Sie ändert sich live, sobald der Verkäufer einen Regler bewegt.
- **Was zum Kunden geht:** nur die fertig gerechneten Zahlen (Gesamtpreis, Angebot, Monatsrate, alter
  Monatspreis, Anzahl Raten, Zinssatz). Alter und Reglerwerte verlassen den Browser des Verkäufers nie.

## Die vorläufige Formel

Abgeleitet aus dem Screenshot (alle vier Regler auf 5, kein Alter eingetragen):

- Gesamtpreis 1.199,00 €.
- Rabatt: pro Regler bis 150 € bei Stufe 10, 0 € bei Stufe 1, dazwischen gleichmäßig.
  Bei Stufe 5 sind das je 150 € × 4/9 = 66,67 €, zusammen **266,67 €**.
- Angebot = 1.199,00 € − 266,67 € = **932,33 €**; gespart **22,2 %**.
- Monatsrate: 12 Raten bei effektiv 13 % Jahreszins (Annuität), auf ganze Euro gerundet:
  932,33 € → **83 €/Monat**, 1.199,00 € → **107 €/Monat** (durchgestrichen).

Diese fünf Zahlen stimmen mit dem Screenshot auf den Cent überein. Mehr wissen wir nicht: Ein einziger
Datenpunkt kann auch zu einer anderen Regel passen.

**Alter (ausgedacht, nicht von euch):** Ohne Alter kein Einfluss (deshalb stimmt der Screenshot weiter).
Mit einem Alter zwischen 18 und 35 gibt es zusätzlich Rabatt: 0 € mit 35, bis 60 € mit 18, dazwischen
gleichmäßig. Ein Alter außerhalb 18–35 zählt nicht (der Hinweis „Zwischen 18 und 35 Jahren“ wird rot).

## Was ihr ändern müsst

Alles steht in **einer Datei**: `web/src/offer/formula.ts`.

| Konstante | Bedeutung | jetzt |
|-----------|-----------|-------|
| `BASE_CENTS` | Gesamtpreis in Cent | `119_900` |
| `MAX_DISCOUNT_CENTS.work` | Rabatt Arbeitserfahrung bei Stufe 10, Cent | `15_000` |
| `MAX_DISCOUNT_CENTS.degree` | Rabatt Abschluss / Ausbildung bei Stufe 10 | `15_000` |
| `MAX_DISCOUNT_CENTS.skill` | Rabatt Kompetenzlevel bei Stufe 10 | `15_000` |
| `MAX_DISCOUNT_CENTS.english` | Rabatt Englischlevel bei Stufe 10 | `15_000` |
| `AGE_MAX_DISCOUNT_CENTS` | Alters-Rabatt mit 18 (ausgedacht) | `6_000` |
| `AGE_MIN`, `AGE_MAX` | gültiges Alter | `18`, `35` |
| `MONTHS`, `APR` | Anzahl Raten, effektiver Jahreszins | `12`, `0.13` |
| `FORMULA_CONFIRMED` | `true` blendet den Hinweis „Preisformel noch nicht bestätigt“ in der Leiste aus | `false` |

Ist eure Regel anders aufgebaut (nicht linear, Stufen, Tabellen), ersetzt den Inhalt der Funktion
`computePrice` in derselben Datei. Sie bekommt Alter und Reglerwerte und gibt die Zahlen zurück; der Rest
der App muss dafür nicht geändert werden. Die Texte der Leiste und der Folie stehen in
`web/src/i18n/de.ts` unter `offer`.

## Test laufen lassen

    cd web
    npm test

Der Test steht in `web/src/offer/formula.test.ts`. Er prüft die fünf Zahlen des Screenshots, die Enden
der Regler, die Alters-Regel (kein Alter, 18, 35, außerhalb) und die Schreibweise der Beträge. Wenn ihr
die Formel ändert, tragt dort die Zahlen ein, die eure Seite für dieselben Eingaben zeigt – am besten
mehrere Beispiele von eurer echten Seite, nicht nur alle Regler auf 5. Danach `npm run build` im Ordner
`web`.

## Was der Server prüft

Der Server rechnet nicht. Er prüft nur, dass die Zahlen in sinnvollen Grenzen liegen, speichert den
letzten Preis für den laufenden Call und schickt ihn an alle (auch an Gäste, die später kommen oder neu
laden). Die Grenzen stehen in `crates/proto/src/msg.rs`, Funktion `Price::valid`: Angebot höchstens
Gesamtpreis, Gesamtpreis höchstens 100.000 € (`10_000_000` Cent), Monatsraten höchstens 1.000.000 €,
1–120 Raten, Zinssatz höchstens 100 %. Liegen eure echten Preise außerhalb, dort anpassen (und in
`docs/PROTOCOL.md`, Abschnitt „Offer price“).
