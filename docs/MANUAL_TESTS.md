# Manual test checklist

The automated suite runs Chromium only (spec 17). Everything below is checked by hand before a cutover and
after changes to the call layer. Record the date, versions and result of each run at the end of this file.

Setup: the server under test with a relay configured (`cloudflare` or `static-secret`), a presenter on a
desktop with Chrome, and the devices listed per section. Press Shift+D on the presenter page to see round
trip, loss, bitrate, layer and candidate type per participant.

## A. Every browser (repeat per row of section B)

| # | Step | Expected |
|---|------|----------|
| A1 | Open the guest link, allow camera and microphone | Green room shows own camera; microphone meter moves; name field works |
| A2 | Knock; presenter admits | Guest is in the call within about 1 s of admission; both hear and see each other; lips in sync |
| A3 | Presenter changes slides, opens Face to Face, plays a slide video | Guest follows within a blink; video slides play in sync |
| A4 | Guest toggles microphone and camera | Presenter sees the muted symbol / "camera off" tile at once; toggling back restores audio and picture without a reconnect |
| A5 | Guest switches microphone and camera in the device menu | No interruption longer than a moment; the other side keeps hearing and seeing |
| A6 | Unplug the active headset (or switch Bluetooth off) | The call falls back to the built-in device and a toast says so |
| A7 | Reload the guest page | Back in the call without knocking; presenter sees no "left/joined" flicker |
| A8 | Put the guest page in the background for 30 s, return | Call continues; on mobile the camera resumes on return |
| A9 | Switch network (Wi-Fi off, mobile data on) during a sentence | Audio gap at most about 3 s; no rejoin needed; banner "Verbindung wird wiederhergestellt" only during the gap |
| A10 | Guest leaves with the red button | Presenter sees the toast; the tile disappears |
| A11 | Speaker selection (where offered) | Sound moves to the chosen output |
| A12 | Autoplay blocked (open the link without prior interaction, e.g. iOS) | "Ton einschalten" card appears; one tap brings sound |

## B. Browsers and devices

| # | Device / browser | Notes to check in addition to section A |
|---|------------------|-----------------------------------------|
| B1 | Firefox (current), Windows or macOS | Simulcast layers arrive (Shift+D shows `q`/`h`); no H.264 needed |
| B2 | Safari (current), macOS | Camera permission prompt; audio output device; VP8 works |
| B3 | Safari, iOS (current and one version back) | Autoplay card; camera after backgrounding; orientation change keeps the layout; screen stays on |
| B4 | Chrome, Android | Camera after backgrounding; Bluetooth headset switch; data-saver on |
| B5 | Edge, Windows | Same as Chrome; device names shown correctly |

## C. Networks

| # | Network | Expected |
|---|---------|----------|
| C1 | Home broadband | Shift+D shows candidate type `host` or `srflx`; round trip to the server below 50 ms in Germany |
| C2 | Mobile LTE/5G | Call holds; layer may drop to `h` or `q`; audio stays clear |
| C3 | Company or hotel network that blocks UDP | Call connects through the relay (`relay`, TLS 443); join takes at most a few seconds longer |
| C4 | Very weak link (phone with one bar, or a throttled hotspot at about 100 kbit/s) | Picture pauses with "Bild pausiert – schwache Verbindung", audio continues; picture returns by itself when the link recovers |
| C5 | Guest more than 150 ms away (e.g. VPN to another continent) | Call works; overlay shows the round trip honestly |

## D. Server operations

| # | Step | Expected |
|---|------|----------|
| D1 | `docker compose up -d --build` on a clean machine | `https://<domain>/healthz` answers `"ok": true` within a minute |
| D2 | Restart the server during a call (`docker compose restart wtg-live`) | Everyone is back within about 5 s without clicking; the slide stays |
| D3 | Deploy a new image during a call (`docker compose up -d --build`) | Same as D2 |
| D4 | `/metrics` with the bearer token | Prometheus text with `wtg_` metrics |
| D5 | After a call: newest file in the summaries directory | One JSON line per ended call, no names, no full IP addresses |

## Results

| Date | Version | Tester | Sections run | Result / notes |
|------|---------|--------|--------------|----------------|
| | | | | |
