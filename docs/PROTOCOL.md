# WTG Live control protocol (v1)

Normative reference for the WebSocket protocol at `/ws`. The Rust types in `crates/proto/src/msg.rs`
are the source of truth; a unit test (`protocol_doc_lists_every_message`) fails if a message type or
error code is missing here.

- JSON text frames, one message per frame, at most 64 KiB. Every message has a `t` field (type).
- Field names are camelCase. Unknown fields are ignored. Unknown types and invalid messages are
  answered with a non-fatal `error{code:"bad_message"}`; repeated abuse closes the socket.
- The first client message must be `hello`. Application-level `ping`/`pong` every 5 s; either side
  closes after 15 s of silence.
- Every state-changing server message carries `rev`, a per-room counter. A client that sees a gap
  sends `sync` and receives a fresh `joined` snapshot. Snapshots are idempotent.

## Identifiers and tokens

- Room id: 12 characters from `abcdefghjkmnpqrstuvwxyz23456789`, shown as `xxxx-xxxx-xxxx`. The first 8
  are random, the last 4 are check characters derived from the server key, so a server can recognise
  its own room ids after a restart without a database.
- `pid`: 12 characters, server-assigned, stable for one session across reconnects.
- Tokens: `base64url(json) "." base64url(HMAC-SHA256)`. Payload `{kind, room, pid?, role, call?, admitted, iat, exp}`.
  `host` tokens (90 days) come from `POST /api/rooms`; `session` tokens (12 h) come in `welcome` and
  `joined`. A session token with `admitted: true` for the current call lets a client skip the knock.

## Client → server

| `t` | Fields | Notes |
|-----|--------|-------|
| `hello` | `proto`, `room`, `name`, `token?`, `build`, `caps{media, red, simulcast}`, `deck?` | `token` is a session token if the client has one for this room, else the host token; `deck`: the slide deck version the page loaded (see "Deck versions" below) |
| `knock` | — | guest: ask to be admitted; host: start or rejoin the call |
| `admit` | `pid` | host only |
| `deny` | `pid` | host only |
| `offer` | `sdp`, `gen`, `iceRestart` | `gen` increases per offer; answers for older `gen` are dropped by the client |
| `candidate` | `candidate`, `gen` | trickle ICE (the server is ICE-lite and ignores client candidates it does not need) |
| `media` | `mic`, `cam` | device state for tile badges |
| `layout` | `tiles: [{pid, w, h}]` | rendered tile size in device pixels; drives layer selection |
| `present` | `slide`, `mode` (`deck`/`f2f`), `how` (`step`/`jump`) | host only |
| `stats` | `s: {rtt, lossUp, lossDown, jitter, kbpsUp, kbpsDown, availOut, fpsDown, freezes, concealed, cand, relay, qlr, jbAudio, gradeUp, gradeDown, browser}` | every 5 s, all fields optional |
| `sync` | `rev` | request a fresh snapshot after a gap |
| `leave` | `reason` | deliberate hang-up |
| `end` | — | host ends the call for everyone |
| `ping` | `ts` | client clock in ms |
| `name` | `name` | display name change |
| `price` | `price: {total, offer, monthly, listMonthly, months, aprTenths, why?}` | host only, admitted; the offer price on the price slide (see "Offer price" below). Sent only to servers whose `welcome.features` contains `price` |
| `place` | `slide`, `at?: {x, y, d}` | host only, admitted; where the host's own video sits on the others' screens on a tight slide, without `at` back to the default (see "Video place" below). Sent only to servers whose `welcome.features` contains `place` |

## Server → client

| `t` | Fields | Notes |
|-----|--------|-------|
| `welcome` | `pid`, `session`, `role`, `iceServers`, `serverTime`, `limits{maxParticipants, media}`, `room`, `epoch`, `features?` | first answer to `hello`; `epoch` identifies the server process: a client that sees a new epoch rebuilds its media transport; `features`: optional protocol features this server understands (currently `price` and `place`), absent on older servers |
| `waiting` | `hostOnline` | the guest is in the green room or has knocked |
| `knock` | `pid`, `name` | to the host: someone wants in |
| `knock_gone` | `pid` | to the host: the knock card can go |
| `denied` | — | to the guest; the socket stays open so the guest can knock again |
| `joined` | `rev`, `call`, `roster[]`, `presentation`, `slots[]`, `session`, `price?`, `deck?`, `places?` | full snapshot; also on resume and after `sync`; `price` only once the host has set one in this call; `deck`: the deck version the call is pinned to; `places`: `[{slide, at}]`, the host's moved video places in this call, absent when none |
| `roster` | `rev`, `joined[]`, `left[{pid, reason}]`, `updated[]` | delta; members are `{pid, name, role, mic, cam, conn}` |
| `slots` | `rev`, `map: [{slot, pid}]` | per receiver: which participant is on which receive slot; full map, not a delta |
| `answer` | `sdp`, `gen` | SDP answer from the SFU |
| `presentation` | `rev`, `slide`, `mode`, `how`, `at` | `at` = server time in ms |
| `speakers` | `list: [{pid, level}]` | at most 5 Hz, only on change |
| `publish` | `layers: [{rid, active, maxBitrate}]` | which simulcast layers this client should send |
| `conn` | `pid`, `state` (`ok`, `weak`, `reconnecting`) | tile badges |
| `error` | `code`, `fatal`, `retryMs?` | codes below |
| `going_away` | `retryMs` | server restarts; reconnect after `retryMs` |
| `ended` | `by` | the call is over |
| `pong` | `ts`, `serverTime` | echo of `ping.ts`; used for the clock offset |
| `quality` | `list: [{pid, s, layer, est}]` | host only, every 5 s, for the presenter overlay (Shift+D) |
| `price` | `price: {total, offer, monthly, listMonthly, months, aprTenths, why?}` | to everyone in the call when the host changes the offer price; no `rev` |
| `place` | `slide`, `at?: {x, y, d}` | to everyone in the call except the host when the host moves or resizes his video on a tight slide; without `at`: back to the slide's default place; no `rev` (see "Video place" below) |

## Offer price (additive, deviation 26)

The presenter sets the buyer's qualifications in a panel only his page has (the controls never exist on
a guest page); his browser computes the price and sends the figures: `total` and `offer` in euro cents,
`monthly` and `listMonthly` in whole euros, `months` (instalments) and `aprTenths` (effective annual
interest in tenths of a percent). Since the owner asked for the price slide to explain the price, it also
sends the optional explanation `why`, which every participant receives and slide 16 shows:

    why: { age: null | 18..35,
           levels:  { work, degree, skill, english },          // each 1..10
           amounts?: { work, degree, skill, english, age } }    // euro cents taken off per factor

`amounts` is absent when the price rule is not a sum of per-factor amounts (the slide then shows levels
and bars only); without `why` the slide shows the price card alone (older presenters). The web client's
amounts add up to `total - offer` to the cent. The server checks the bounds (`offer <= total <=
10,000,000`, `monthly`, `listMonthly <= 1,000,000`, `1 <= months <= 120`, `aprTenths <= 1000`; in `why`:
levels `1..=10`, age null or `18..=35`, each amount `<= total`, the sum of the amounts `<= total`, `age`
amount `0` when `age` is null; else `bad_message`). It does not require the amounts to equal
`total - offer`, so a real rule with different rounding is not rejected. Unknown keys are dropped when
parsing, so exactly the fields above are forwarded. The server stores the last price for the call (reset when the call ends) and forwards it to every
admitted participant, including the host. `joined` carries it, so late joiners and reloading guests see
the current price; a host whose own price differs from the snapshot re-sends it after `joined` (as with
`present`), which also restores it after a server restart.

Compatibility: `price` carries no `rev`, so an older client that ignores the unknown type sees no
revision gap; it ignores the unknown `joined.price` and `welcome.features` fields. A newer client sends
`price` only when `welcome.features` contains `price`, so an older server never sees it (it would answer
`bad_message`, and repeated bad messages close the socket).

## Video place on tight slides (additive, deviation 28)

During the slides the other person's video lies on the slide, at the slide's "video spot" (deck data,
`spot`). On slides marked `tight` (too little free space) the presenter sees where the others see him, as
a translucent outline, and can move and resize it; `place` carries the result to everyone else.

- `at` is `{x, y, d}`: the centre and the diameter of the circle in slide pixels (1920x1080, integers),
  so every screen size shows it at the same slide-relative place. `d` is 120..=640; the circle must lie
  inside the slide (`d/2 <= x <= 1920 - d/2`, `d/2 <= y <= 1080 - d/2`); `slide` is below 1000. A message
  outside these bounds is `bad_message`; from a guest (or a host not admitted) it is `unauthorized`.
- The server does not check that the slide is tight: the built-in deck, and so its spots, live in the web
  bundle and the server cannot know them cheaply. The page sends `place` only for tight slides.
- The server keeps the last place per slide for the call (a missing `at` removes it), sends a change to
  everyone admitted except the host, and lists all of them in `joined.places` (late joiners, reloads of
  guests and of the host). They are cleared when the call ends and never stored on disk.
- The page sends at most about 16 per second while the presenter drags or resizes, plus the final value
  on release; receivers glide between updates. A client sends `place` only if `welcome.features` lists
  `place`; older servers and clients are unaffected.

## Deck versions and the admin API (additive, deviation 27)

The slides are server data. A deck is `{id, at, slides: [{title, kind?, layers[], edit?}]}`; `id` is
`builtin` or `v<ms>-<4 hex>` (1–40 characters of `a-z0-9-`, else `hello` is `bad_message`). Every saved
deck is kept as its own version; the built-in deck in the web bundle is the fallback and the first version.

**Pinning.** The page loads its deck before it connects and sends the version as `hello.deck`. When a host
`knock` starts a new call, the call is pinned to that host's `deck`; after a server restart the re-formed
call takes it from the returning host's `hello`. The pin is cleared when the call ends. `joined.deck`
carries it; a client whose own deck differs (a guest page opened before the call started, or before an
edit) reloads once and loads exactly that version, so host and guests always show the same slides. A
running call keeps its version when the deck is edited; the next call gets the new one. Without `deck`
(older clients) nothing is pinned and nothing is compared.

HTTP endpoints (all JSON, `Cache-Control: no-store` unless noted):

| Endpoint | Who | Answer |
|---|---|---|
| `GET /api/deck[?v=<id>]` | anyone | `{id, at, slides}`; `{id:"builtin"}` (no `slides`: use the built-in deck) when nothing was saved or `v=builtin`; 404 `no_such_version` |
| `GET /api/rooms/{room}` | anyone | as before, plus `deck` while a call is pinned |
| `GET /media/<sha256>.<png\|jpg\|webp>` | anyone | the image, fixed `Content-Type` from the extension, `X-Content-Type-Options: nosniff`, `Cache-Control: public, max-age=31536000, immutable`; 404 otherwise |
| `GET /api/admin` | anyone | `{ok:true}`, or 404 `admin_disabled` when no `admin_codes` are configured |
| `POST /api/admin/login` | `Authorization: Bearer <admin code>` | `{token}` (admin token, 8 h); 401 `unauthorized`; 429 `rate_limited` after 5 failures per IP in 15 minutes (then even the right code waits) |
| `GET /api/admin/deck/versions` | admin token | `{current, versions:[{id, at, n}]}`, newest first |
| `PUT /api/admin/deck` | admin token | body `{base, slides}`: saves a new version and makes it current: `{id, at, n}`; 409 `{error:"conflict", current}` when `base` is not the current version; 400 `{error:"bad_deck", detail}` |
| `POST /api/admin/media?kind=slide\|orig` | admin token | raw image body: `{src:"/media/…"}`; 413 `too_large`; 415 `not_an_image` / `wrong_size` |

Admin endpoints answer 404 `admin_disabled` without configured codes and 401 `unauthorized` for anything
but a valid admin token (host and session tokens are a different kind and are refused). The admin token
is `base64url(json) "." base64url(HMAC)` like the others but with its own MAC domain, payload
`{role:"admin", iat, exp}`.

Saved decks are checked: 1–200 slides, 1–8 layers each, titles up to 200 characters without control
characters, at most one slide of `kind:"price"` (the live price slide), image sources only built-in
`/folien/…` files or uploaded `/media/…` files that exist, video sources built-in only, all numbers
finite. Uploads are recognised by their bytes (PNG, JPEG, WebP; never SVG or HTML) and stored under the
SHA-256 of their content: `kind=slide` must be exactly 1920x1080 and at most 6 MB, `kind=orig` (the
uncropped original, kept so the crop can be changed later) at most 20 MB and 12000 px a side. `edit` on a
slide is `{orig, mode:"fill"|"fit", zoom 1..8, cx, cy}`.

## Error codes

| Code | Fatal | Meaning |
|------|-------|---------|
| `room_not_found` | yes | malformed room id or one this server never issued |
| `room_full` | yes / no | fatal when an admitted session resumes into a full call; non-fatal (`retryMs` 30000) when a guest knocks or is admitted while the call is full |
| `lobby_full` | yes | too many guests are waiting |
| `denied` | yes | admission refused (the `denied` message is the normal path) |
| `unauthorized` | yes | host action without host rights, or an invalid host token |
| `proto_version` | yes | client protocol version unsupported: reload |
| `rate_limited` | no | too many knocks or connections; `retryMs` says when to retry |
| `duplicate_session` | yes | the same session connected again elsewhere; the older one is closed |
| `bad_message` | no | malformed or unknown message |
| `call_ended` | yes | the session token belongs to a call that has ended |
| `server_busy` | yes | room or connection limit reached |
| `internal` | yes | unexpected server failure |

## Sequences

Guest join: `hello` → `welcome` → (`offer` → `answer`, transport pre-warms) → `knock` → `waiting` →
host gets `knock` → host `admit` → guest `joined` (+ `slots`), everyone else `roster`.

Resume: `hello{token: admitted session}` → `welcome` → `joined`. No knock. After a server restart the
room is re-created from the first valid token presented for it.

Host start: `hello{token: host token}` → `welcome{role: host}` → `knock` → `joined`. After every
`joined` the host re-sends `present` if its own state differs from the snapshot, so the room's
presentation state is restored after a server restart. A host page without a state of its own (after a
reload) adopts the snapshot instead. When the host starts a new call, knocks that arrived while no call was
running are shown again.

Deny: the guest gets `denied`, shows the message and stays in the green room. The client then reconnects
with a fresh socket (and a fresh green-room session) so that a second knock starts clean.
