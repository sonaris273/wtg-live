# Angebot und Preisfolie – für das IT-Team

**Wichtig: Die Preisformel ist vorläufig und muss noch an eure echte Regel angepasst werden.**
Sie wurde aus einem einzigen Screenshot eurer Seite „Angebot erstellen“ abgeleitet. Die Regel fürs Alter
ist ausgedacht. Bitte prüft beides und tragt eure Regel ein (Anleitung unten).

## Was es macht

- **Angebots-Leiste (nur Präsentator):** Links neben den Folien sieht nur der Verkäufer eine schmale Leiste
  mit „Alter (Jahre)“ und den vier Reglern (Arbeitserfahrung, Abschluss / Ausbildung, Kompetenzlevel,
  Englischlevel, je 1–10). Sie lässt sich klein machen (unten links bleibt ein Knopf mit dem Angebotspreis und darunter der Monatsrate).
  Die Regler und das Eingabefeld gibt es nur auf der Seite des Verkäufers. Beim Start eines neuen Calls
  wird die Leiste **nicht** zurückgesetzt (Entscheidung des Auftraggebers); dafür gibt es „Zurücksetzen“.
- **Preisfolie (anfangs Folie 16 „Individuelle Kalkulation“, alle sehen sie; im Admin-Bereich verschiebbar, die Folie mit `kind: 'price'`):** Die Karte „Dein Preis“ wie auf
  eurer Seite, daneben die Erklärung „So setzt sich dein Preis zusammen“: eine Zeile pro Regler (Symbol,
  Name wie in der Leiste, Stufe „n/10“ mit kleinem Balken, Betrag, z. B. „−66,67 €“) und eine Zeile
  „Alter“ (z. B. „24 Jahre“), nur wenn ein gültiges Alter eingetragen ist. Die Beträge der Zeilen ergeben
  zusammen auf den Cent genau „Du sparst“. Alles ändert sich live, sobald der Verkäufer etwas ändert.
- **Was der Kunde sieht und bekommt:** die Preiskarte und die Erklärung auf der Preisfolie. Über die Leitung
  zum Kunden gehen die fertig gerechneten Zahlen (Gesamtpreis, Angebot, Monatsrate, alter Monatspreis,
  Anzahl Raten, Zinssatz) **und** die Erklärung: das Alter (oder „kein Alter“), die vier Stufen und der
  Betrag pro Zeile. Mehr nicht – keine Leiste, keine Regler, keine Formel. Wer im Browser des Kunden
  nachschaut, kann diese Werte also lesen; sie stehen ohnehin sichtbar auf der Folie.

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
der App muss dafür nicht geändert werden.

**Die Beträge pro Zeile** rechnet die Funktion `discounts` (ein Rohbetrag in Cent pro Regler und fürs
Alter). `computePrice` verteilt dann die tatsächliche Ersparnis (Gesamtpreis − Angebot) mit
`splitCents` so auf die Zeilen, dass ganze Cent herauskommen und die Summe genau „Du sparst“ ist
(Methode des größten Rests). Das Ergebnis steht in `why.amounts`.

**Ist eure Regel keine Summe** (z. B. eine Tabelle, in der sich die Regler gegenseitig beeinflussen), dann
gibt es keine ehrliche Aufteilung in Beträge pro Zeile. Dann lasst in `computePrice` das Feld `amounts`
weg: `why: { age, levels }`. Die Folie zeigt dann nur die Zeilen mit Stufe und Balken, ohne Beträge; die
Karte „Dein Preis“ bleibt gleich. Ganz ohne `why` zeigt die Folie nur die Karte. Die Texte der Leiste und der Folie stehen in
`web/src/i18n/de.ts` unter `offer`.

## Test laufen lassen

    cd web
    npm test

Der Test steht in `web/src/offer/formula.test.ts`. Er prüft die fünf Zahlen des Screenshots, die Enden
der Regler, die Alters-Regel (kein Alter, 18, 35, außerhalb), die Schreibweise der Beträge und dass die
Beträge pro Zeile für viele Eingaben genau „Du sparst“ ergeben. Wenn ihr
die Formel ändert, tragt dort die Zahlen ein, die eure Seite für dieselben Eingaben zeigt – am besten
mehrere Beispiele von eurer echten Seite, nicht nur alle Regler auf 5. Danach `npm run build` im Ordner
`web`.

## Was der Server prüft

Der Server rechnet nicht. Er prüft nur, dass die Zahlen in sinnvollen Grenzen liegen, speichert den
letzten Preis für den laufenden Call und schickt ihn an alle (auch an Gäste, die später kommen oder neu
laden). Die Grenzen stehen in `crates/proto/src/msg.rs`, Funktionen `Price::valid` und `PriceWhy::valid`:
Angebot höchstens Gesamtpreis, Gesamtpreis höchstens 100.000 € (`10_000_000` Cent), Monatsraten höchstens
1.000.000 €, 1–120 Raten, Zinssatz höchstens 100 %. Für die Erklärung: Alter leer oder 18–35, jede Stufe
1–10, jeder Betrag und die Summe der Beträge höchstens der Gesamtpreis, kein Alters-Betrag ohne Alter.
Dass die Beträge genau „Du sparst“ ergeben, prüft der Server nicht (das ist Sache der Formel und ihres
Tests), damit eine echte Regel mit anderer Rundung nicht abgelehnt wird. Liegen eure echten Preise außerhalb, dort anpassen (und in
`docs/PROTOCOL.md`, Abschnitt „Offer price“).
