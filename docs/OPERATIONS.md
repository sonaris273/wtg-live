# WTG Live v2 — Operations

For the engineer who runs the server. The owner's plain-language guide is `docs/LIES_MICH.md`; the design is
`docs/SPEC.md`; what has been verified is in `docs/STATUS.md`.

## 1. What runs

One binary, `wtg-live-server`, serves the web app, the API (`/api/*`), the control WebSocket (`/ws`),
`/healthz` and `/metrics` on TCP (default `127.0.0.1:8080`), and the SFU on one UDP port (default 3478).
Caddy in front terminates TLS and proxies HTTP and WebSocket. All media (UDP) goes straight to the server.

Ports to open in the firewall: TCP 80 and 443 (Caddy), UDP 3478 (media). With the optional coturn relay
also UDP and TCP 3479 and its relay port range (coturn default 49152–65535).

Sizing (spec 16.4): a 2-vCPU, 4 GB VPS in the EU. A 1:1 call at 720p is about 4 Mbit/s through the server.
Server capacity has **not** been measured yet (see `docs/STATUS.md`).

## 2. First installation (Docker Compose)

Requires Docker with the Compose plugin and a DNS name pointing at the server.

    git clone <repo> wtg-live && cd wtg-live/deploy
    cp .env.example .env
    cp wtg-live.toml.example wtg-live.toml
    # edit .env: WTG_DOMAIN, WTG_PUBLIC_URL, WTG_PUBLIC_IPS (the server's public address)
    docker compose build
    docker compose run --rm wtg-live hash-code '<access code for the presenter>'
    # put the printed hash into WTG_HOST_CODES in .env (comma-separated for several codes)
    docker compose run --rm wtg-live hash-code '<admin code>'      # optional: the admin area /admin
    # put that hash into WTG_ADMIN_CODES in .env; leave it empty to keep the admin area off
    docker compose up -d
    docker compose ps                 # wtg-live should become "healthy"
    curl -s https://<domain>/healthz

The token secret is created on first start in the `wtg-data` volume (`/app/data/token.secret`). Keep it:
replacing it signs every presenter out and invalidates open guest links.

Configuration: every key in `wtg-live.toml` can be overridden by an environment variable in `.env`
(`WTG_PUBLIC_URL`, `WTG_HTTP_LISTEN`, `WTG_UDP_PORT`, `WTG_UDP_BIND`, `WTG_PUBLIC_IPS`, `WTG_HOST_CODES`,
`WTG_ADMIN_CODES`, `WTG_SECRET_FILE`, `WTG_WEB_ROOT`, `WTG_SUMMARY_DIR`, `WTG_DECK_DIR`, `WTG_LOG_LEVEL`, `WTG_LOG_JSON`, `WTG_METRICS_TOKEN`,
`WTG_RELAY_MODE`, `WTG_RELAY_URLS`, `WTG_RELAY_SECRET`, `WTG_CLOUDFLARE_KEY_ID`, `WTG_CLOUDFLARE_API_TOKEN`,
`WTG_CLOUDFLARE_API`, `WTG_MAX_PARTICIPANTS`, `WTG_MAX_WAITING`, `WTG_MAX_ROOMS`, `WTG_SOCKETS_PER_IP`, `WTG_HD`).

Automatic 1080p in calls of two is **off by default** (`hd = false`, `WTG_HD=1` switches it on): it has only
been measured with a test camera on a machine without hardware video support, where it often cost frame
rate. Switch it on after trying it with real cameras; with it on, the server goes back to 720p by itself
when 1080p makes the picture less smooth (see `docs/STATUS.md`, M5).
Secrets go into `.env` only; neither `.env` nor `wtg-live.toml` is committed (`.gitignore`).

Without Docker: `cd web && npm ci && npm run build`, `cargo build --release -p wtg-server`, then run
`target/release/wtg-live-server --config wtg-live.toml` with `web_root` pointing at `web/dist`.

## 3. Relay (TURN)

Without a relay, calls fail for participants behind networks that block UDP (spec 9.1). Modes (`[relay]
mode` or `WTG_RELAY_MODE`):

- `none`: no relay. Only for testing.
- `static-secret`: self-hosted coturn. `docker compose --profile coturn up -d`, set `WTG_RELAY_SECRET` to a
  long random string and `urls` to the coturn URLs. The server hands out short-lived credentials derived
  from the secret (TURN REST scheme), valid for `ttl_secs`.
- `cloudflare`: Cloudflare Realtime TURN. Set `WTG_CLOUDFLARE_KEY_ID` and `WTG_CLOUDFLARE_API_TOKEN`. The
  server fetches ICE servers from the Cloudflare API at start and refreshes them at half their lifetime
  (retry every 30 s on errors; `wtg_relay_refresh_total{result}`). All clients share the current set of
  credentials until the next refresh.

Check: in a call, the presenter overlay (Shift+D) shows "Weg: Umweg" for a relayed participant;
`wtg_client_samples_total{candidate=~"relay.*"}` counts relayed samples.

## 4. Updating

    cd wtg-live && git pull
    cd deploy && docker compose build && docker compose up -d

A restart ends no call: clients see "Verbindung wird wiederhergestellt", reconnect and resume within a few
seconds (scenario 8; measured ~1.7 s until media is back). Clients with an older build are asked to reload
(error `proto_version`). Avoid restarting during an important call anyway.

Rollback: check out the previous commit and run the same two commands.

## 5. Monitoring

- `GET /healthz`: `{"ok":true, "version", "build", "rooms", "participants", "uptimeSecs"}`. Docker's health
  check runs `wtg-live-server healthcheck` against it.
- `GET /metrics` (Prometheus): only from the machine itself (not through Caddy), or from anywhere with
  `Authorization: Bearer <WTG_METRICS_TOKEN>` when that token is set. Main series:
  - `wtg_rooms`, `wtg_participants`, `wtg_sockets`, `wtg_media_transports` (gauges);
  - `wtg_join_seconds` (histogram: click on join to first remote audio, reported by the client; for the
    presenter this includes waiting for the first guest, so read it mainly for guests);
  - `wtg_client_samples_total{candidate}` (direct, relay_udp, relay_tcp, relay_tls): candidate type in use;
  - `wtg_client_rtt_seconds`, `wtg_client_loss_ratio{dir}`, `wtg_client_bitrate_kbps{dir}`,
    `wtg_client_estimate_kbps{dir}` (up: browser estimate; down: SFU estimate),
    `wtg_client_concealment_ratio` (histograms over the 5-second client samples);
  - `wtg_layer_samples_total{layer}` (q, h, f, paused, wait): which layer receivers get, sampled every 2 s;
  - `wtg_health_total{state}`: downlink judged weak or ok again;
  - `wtg_keyframe_requests_total`, `wtg_sfu_forward_seconds` (forwarding delay, summary);
  - `wtg_errors_total{kind}` (setup failures by error code), `wtg_ice_restarts_total`, `wtg_resumes_total{kind}`,
    `wtg_rejected_total{kind}`, `wtg_slow_clients_total`, `wtg_media_queue_full_total`,
    `wtg_media_events_dropped_total`.
- Logs: JSON lines on stdout (`docker compose logs wtg-live`). No names and no full IP addresses.

Alert suggestions: `/healthz` failing; `wtg_errors_total` rising fast; the share of
`wtg_client_loss_ratio` samples above 0.05 or of `wtg_health_total{state="weak"}` rising; relay refresh
errors.

## 6. Call summaries

One JSON line per ended call in `summary_dir` (`/app/data/summaries` in the example config; no files are
written when it is unset, the summary is then only logged), one file per UTC
day: `summaries-YYYY-MM-DD.jsonl`. Content: duration, end reason and per participant browser family,
candidate type, join time, round trip, loss, bitrate, freezes, concealment, reconnects and an estimated
audio score (MOS). No names, no IP addresses; the room id is shortened to 4 characters. Files older than
30 days are deleted automatically (checked when the first summary of a day is written).

Answering "why was that call bad": find the line by time, look at `candidate` (relay?), `rttMaxMs`,
`lossMax`, `freezes`, `concealment` and `reconnects` per participant.

## 6a. The presentation (admin area)

`https://<domain>/admin` lets the owner replace, insert, crop, reorder, rename and delete slides
(spec deviation 27). It is off until `admin_codes` / `WTG_ADMIN_CODES` holds at least one hash from
`hash-code` (comma-separated for several); these codes are separate from the presenters' codes. A login
lasts 8 hours; 5 wrong codes from one IP block it for 15 minutes (`wtg_rejected_total{kind="admin_code"}`
and `{kind="admin_rate"}`).

The slides live in `deck_dir` (`/app/data/deck` in the example config, so inside the `wtg-data` volume;
env `WTG_DECK_DIR`):

    deck/current               id of the live version
    deck/versions/<id>.json    every saved version (never deleted)
    deck/media/<sha256>.<ext>  uploaded pictures: the 1920x1080 slide and the uncropped original

Without the directory, or with a broken `current`, the server serves the built-in presentation and logs
a warning ("deck: ... using the built-in deck"); the start log names the deck in use. Every save is a
new version; "Frühere Fassungen" in the editor restores any of them. A running call keeps the version it
started with; presentations opened later get the new one. Size: an uploaded picture pair is at most 26 MB
(6 MB slide, 20 MB original), usually a few MB; versions are a few kB each. Nothing is pruned automatically.

## 7. Backups

`/app/data/token.secret` and `/app/data/deck` matter (both in the `wtg-data` volume). Without the deck
directory the presentation falls back to the built-in slides and every change made in `/admin` is lost.
A copy of the volume, for example
`docker run --rm -v deploy_wtg-data:/d -v "$PWD":/b alpine tar czf /b/wtg-data.tgz -C /d .` (the volume
name is `<compose project>_wtg-data`, see `docker volume ls`), is enough; restore by unpacking into the
volume while the service is stopped. Summaries are optional. Caddy's certificates are re-issued
automatically if lost.

## 8. Troubleshooting

| Symptom | Check |
|---|---|
| Nobody can start a call | `WTG_HOST_CODES` set? The log warns "no host_codes configured" at start. |
| `/admin` says the admin area is off | `WTG_ADMIN_CODES` empty; the start log says "no admin_codes configured". |
| Slides are back to the original after an update | `deck_dir` not on the `wtg-data` volume, or the volume was recreated; the start log names the deck in use (`builtin`). |
| Call connects, no audio/video | UDP 3478 open? `WTG_PUBLIC_IPS` the real public address? `wtg_sfu_packets_in_total` rising? |
| Some participants never connect | Relay configured? Company networks often block UDP. |
| `/metrics` answers 403 | Request through Caddy or from another host: use the token. |
| Container not healthy | `docker compose logs wtg-live`; a "fatal" line names the missing setting. |
