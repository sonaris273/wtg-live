//! Engine tests: every state transition, every error code, backoff timing (spec 17).

use super::*;
use serde_json::{Value, json};
use wtg_proto::ErrorCode;

const ME: &str = "mmmmmmmmmmmm";
const HOST: &str = "hhhhhhhhhhhh";
const OTHER: &str = "gggggggggggg";
const ROOM: &str = "abcdefghjkmn";

fn b64url(bytes: &[u8]) -> String {
    const A: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::new();
    for chunk in bytes.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        let chars = chunk.len() + 1;
        for i in 0..chars {
            out.push(A[((n >> (18 - 6 * i)) & 63) as usize] as char);
        }
    }
    out
}

/// A token shaped like the server's (unsigned here; the engine never verifies).
fn tok(admitted: bool) -> String {
    let payload = json!({"kind":"session","room":ROOM,"pid":ME,"role":"guest","admitted":admitted,"iat":1,"exp":2});
    format!("{}.c2ln", b64url(payload.to_string().as_bytes()))
}

fn member(pid: &str, role: &str, name: &str) -> Value {
    json!({"pid":pid,"name":name,"role":role,"mic":true,"cam":true,"conn":"ok"})
}

struct H {
    e: Engine,
    now: f64,
}

impl H {
    fn new(media: bool, session: Option<String>, host: Option<&str>) -> H {
        let mut h = H { e: Engine::new(), now: 1000.0 };
        h.i(Input::Init {
            url: "ws://x/ws".into(),
            room: ROOM.into(),
            name: "Anna".into(),
            host_token: host.map(Into::into),
            session_token: session,
            build: "test".into(),
            media,
            seed: 7,
            red: true,
            simulcast: true,
            deck: "v1".into(),
        });
        h
    }

    fn i(&mut self, input: Input) -> Vec<Command> {
        self.e.handle(self.now, input)
    }

    fn srv(&mut self, v: Value) -> Vec<Command> {
        self.i(Input::WsMessage { text: v.to_string() })
    }

    fn at(&mut self, ms: f64) {
        self.now += ms;
    }

    fn timer(&mut self, id: &str) -> Vec<Command> {
        self.i(Input::Timer { id: id.into() })
    }

    /// Connect, open, welcome as `role` with `session` token.
    fn welcome(&mut self, role: &str, admitted: bool, media: bool) -> Vec<Command> {
        let mut c = self.i(Input::Connect);
        c.extend(self.i(Input::WsOpened));
        c.extend(self.srv(json!({"t":"welcome","pid":ME,"session":tok(admitted),"role":role,"iceServers":[],
            "serverTime":5000,"limits":{"maxParticipants":8,"media":media},"room":ROOM,"epoch":"e1"})));
        c
    }

    fn joined(&mut self, rev: u64, roster: Vec<Value>) -> Vec<Command> {
        self.srv(json!({"t":"joined","rev":rev,"call":"cccccccccccc","roster":roster,
            "presentation":{"slide":4,"mode":"deck","how":"step","at":123},"slots":[],"session":tok(true)}))
    }

    fn phase(&self) -> Phase {
        self.e.phase()
    }
}

fn sent(cmds: &[Command]) -> Vec<Value> {
    cmds.iter()
        .filter_map(|c| match c {
            Command::WsSend { text } => serde_json::from_str(text).ok(),
            _ => None,
        })
        .collect()
}

fn sent_types(cmds: &[Command]) -> Vec<String> {
    sent(cmds).iter().map(|v| v["t"].as_str().unwrap_or("").to_string()).collect()
}

fn timers(cmds: &[Command], id: &str) -> Vec<f64> {
    cmds.iter()
        .filter_map(|c| match c {
            Command::SetTimer { id: i, ms } if i == id => Some(*ms),
            _ => None,
        })
        .collect()
}

fn has(cmds: &[Command], f: impl Fn(&Command) -> bool) -> bool {
    cmds.iter().any(f)
}

fn view(cmds: &[Command]) -> Option<View> {
    cmds.iter().rev().find_map(|c| match c {
        Command::View { view } => Some(view.clone()),
        _ => None,
    })
}

#[test]
fn connect_sends_hello_with_session_token_first() {
    let mut h = H::new(false, Some(tok(false)), Some("HOSTTOKEN"));
    let c = h.i(Input::Connect);
    assert!(has(&c, |c| matches!(c, Command::WsOpen { url } if url == "ws://x/ws")));
    assert_eq!(h.phase(), Phase::Connecting);
    let c = h.i(Input::WsOpened);
    let s = sent(&c);
    assert_eq!(s[0]["t"], "hello");
    assert_eq!(s[0]["token"], tok(false));
    assert_eq!(s[0]["proto"], 1);
    assert_eq!(s[0]["caps"]["media"], false);
    assert_eq!(timers(&c, "ping"), vec![PING_MS]);
}

#[test]
fn green_room_then_knock_then_admitted() {
    let mut h = H::new(false, None, None);
    let c = h.welcome("guest", false, false);
    assert_eq!(h.phase(), Phase::GreenRoom);
    assert!(has(&c, |c| matches!(c, Command::Store { key, value: Some(_) } if key == "session")));
    assert!(sent_types(&c).contains(&"media".to_string()));
    h.srv(json!({"t":"waiting","hostOnline":false}));
    let c = h.i(Input::Knock);
    assert_eq!(sent_types(&c), vec!["knock"]);
    assert_eq!(h.phase(), Phase::Knocking);
    let v = view(&h.srv(json!({"t":"waiting","hostOnline":true}))).unwrap();
    assert!(v.host_online && v.wants_call);
    let c = h.joined(3, vec![member(HOST, "host", "Tim"), member(ME, "guest", "Anna")]);
    assert_eq!(h.phase(), Phase::InCall);
    assert!(has(&c, |c| matches!(c, Command::Joined { first: true })));
    assert!(has(&c, |c| matches!(c, Command::Present { slide: 4, how: How::Jump, .. })));
    assert!(has(&c, |c| matches!(c, Command::Slots { .. })));
    assert_eq!(timers(&c, "stats"), vec![STATS_REPORT_MS]);
    assert_eq!(h.e.roster().len(), 2);
}

#[test]
fn knock_before_connect_connects_and_knocks_after_welcome() {
    let mut h = H::new(false, None, None);
    let c = h.i(Input::Knock);
    assert!(has(&c, |c| matches!(c, Command::WsOpen { .. })));
    let c = h.welcome("guest", false, false);
    assert!(sent_types(&c).contains(&"knock".to_string()));
    assert_eq!(h.phase(), Phase::Knocking);
}

#[test]
fn roster_deltas_apply_in_order_and_gaps_request_sync() {
    let mut h = H::new(false, None, None);
    h.welcome("guest", false, false);
    h.i(Input::Knock);
    h.joined(10, vec![member(HOST, "host", "Tim"), member(ME, "guest", "Anna")]);
    let c = h.srv(json!({"t":"roster","rev":11,"joined":[member(OTHER,"guest","Ben")],"left":[],"updated":[]}));
    assert!(has(&c, |c| matches!(c, Command::Toast { key, name: Some(n) } if key == "joined" && n == "Ben")));
    assert_eq!(h.e.roster().len(), 3);
    // Stale delta is ignored.
    h.srv(json!({"t":"roster","rev":11,"joined":[],"left":[{"pid":OTHER,"reason":"leave"}],"updated":[]}));
    assert_eq!(h.e.roster().len(), 3);
    // Gap: request a snapshot once, do not apply.
    let c = h.srv(json!({"t":"roster","rev":13,"joined":[],"left":[{"pid":OTHER,"reason":"leave"}],"updated":[]}));
    assert_eq!(sent(&c), vec![json!({"t":"sync","rev":11})]);
    let c = h.srv(json!({"t":"presentation","rev":14,"slide":1,"mode":"deck","how":"step","at":1}));
    assert!(sent(&c).is_empty(), "sync is sent once per gap");
    assert!(!has(&c, |c| matches!(c, Command::Present { .. })));
    assert_eq!(h.e.roster().len(), 3);
    // The snapshot heals it.
    let c = h.joined(14, vec![member(HOST, "host", "Tim"), member(ME, "guest", "Anna")]);
    assert!(!has(&c, |c| matches!(c, Command::Joined { .. })), "a sync snapshot is not a new entry");
    assert_eq!(h.e.rev(), 14);
    let c = h.srv(json!({"t":"roster","rev":15,"joined":[],"left":[{"pid":HOST,"reason":"timeout"}],"updated":[]}));
    assert!(has(&c, |c| matches!(c, Command::Toast { key, .. } if key == "gone")));
}

#[test]
fn guest_applies_presentation_host_keeps_its_own() {
    let mut h = H::new(false, None, None);
    h.welcome("guest", false, false);
    h.i(Input::Knock);
    h.joined(1, vec![member(HOST, "host", "Tim"), member(ME, "guest", "Anna")]);
    let c = h.srv(json!({"t":"presentation","rev":2,"slide":7,"mode":"f2f","how":"jump","at":99}));
    assert!(has(&c, |c| matches!(c, Command::Present { slide: 7, mode: Mode::F2f, how: How::Jump, at: 99 })));
    // Guests cannot present.
    let c = h.i(Input::Present { slide: 3, mode: Mode::Deck, how: How::Step });
    assert!(sent(&c).is_empty());

    let mut h = H::new(false, None, Some("HT"));
    h.welcome("host", false, false);
    h.i(Input::Present { slide: 9, mode: Mode::Deck, how: How::Step });
    h.i(Input::Knock);
    let c = h.joined(1, vec![member(ME, "host", "Tim")]);
    assert_eq!(sent(&c).iter().filter(|m| m["t"] == "present").count(), 1, "host re-sends its state after joined");
    assert!(!has(&c, |c| matches!(c, Command::Present { .. })), "host does not adopt the server state");
    let c = h.i(Input::Present { slide: 10, mode: Mode::Deck, how: How::Step });
    assert_eq!(sent(&c), vec![json!({"t":"present","slide":10,"mode":"deck","how":"step"})]);
    let c = h.i(Input::Present { slide: 10, mode: Mode::Deck, how: How::Step });
    assert!(sent(&c).is_empty(), "unchanged state is not re-sent");
    let c = h.srv(json!({"t":"presentation","rev":2,"slide":10,"mode":"deck","how":"step","at":99}));
    assert!(!has(&c, |c| matches!(c, Command::Present { .. })));
}

#[test]
fn host_sends_place_only_when_admitted_and_the_server_knows_it_guests_follow_it() {
    let at = Some(wtg_proto::Place { x: 1500, y: 400, d: 300 });
    // A server without the feature: never sent.
    let mut h = H::new(false, None, Some("HT"));
    h.welcome("host", false, false);
    h.i(Input::Knock);
    h.joined(1, vec![member(ME, "host", "Tim")]);
    assert!(sent(&h.i(Input::Place { slide: 4, at })).is_empty(), "older server: no place message");

    let mut h = H::new(false, None, Some("HT"));
    h.i(Input::Connect);
    h.i(Input::WsOpened);
    h.srv(json!({"t":"welcome","pid":ME,"session":tok(false),"role":"host","iceServers":[],"serverTime":5000,
        "limits":{"maxParticipants":8,"media":false},"room":ROOM,"epoch":"e1","features":["price","place"]}));
    assert!(sent(&h.i(Input::Place { slide: 4, at })).is_empty(), "not in the call yet");
    h.i(Input::Knock);
    let c = h.joined(1, vec![member(ME, "host", "Tim")]);
    assert!(has(&c, |c| matches!(c, Command::Places { list } if list.is_empty())));
    let m = sent(&h.i(Input::Place { slide: 4, at }));
    assert_eq!(m.len(), 1);
    assert_eq!(m[0], json!({"t":"place","slide":4,"at":{"x":1500,"y":400,"d":300}}));
    assert_eq!(sent(&h.i(Input::Place { slide: 4, at: None }))[0], json!({"t":"place","slide":4}));
    // A host's snapshot (reload) carries the moved places back to the page.
    let c = h.srv(json!({"t":"joined","rev":3,"call":"cccccccccccc","roster":[member(ME, "host", "Tim")],
        "presentation":{"slide":4,"mode":"deck","how":"step","at":123},"slots":[],"session":tok(true),
        "places":[{"slide":4,"at":{"x":1500,"y":400,"d":300}}]}));
    assert!(has(&c, |c| matches!(c, Command::Places { list } if list.len() == 1 && list[0].slide == 4)));

    // Guest: follows; cannot send.
    let mut h = H::new(false, None, None);
    h.welcome("guest", false, false);
    h.i(Input::Knock);
    h.joined(1, vec![member(HOST, "host", "Tim"), member(ME, "guest", "Anna")]);
    let c = h.srv(json!({"t":"place","slide":4,"at":{"x":1500,"y":400,"d":300}}));
    assert!(has(&c, |c| matches!(c, Command::Place { slide: 4, at: Some(p) } if p.d == 300)));
    let c = h.srv(json!({"t":"place","slide":4}));
    assert!(has(&c, |c| matches!(c, Command::Place { slide: 4, at: None })));
    assert!(sent(&h.i(Input::Place { slide: 4, at })).is_empty());
}

fn price(offer: u32) -> wtg_proto::Price {
    wtg_proto::Price { total: 119_900, offer, monthly: 83, list_monthly: 107, months: 12, apr_tenths: 130, why: None }
}

#[test]
fn host_sends_price_only_when_admitted_and_the_server_knows_it_guests_show_it() {
    // A server without the feature (older): never sent.
    let mut h = H::new(false, None, Some("HT"));
    h.welcome("host", false, false);
    h.i(Input::Knock);
    h.joined(1, vec![member(ME, "host", "Tim")]);
    let c = h.i(Input::Price { price: price(93_233) });
    assert!(sent(&c).is_empty(), "older server: no price message");

    // With the feature: set before the call, sent after joined; changes sent once.
    let mut h = H::new(false, None, Some("HT"));
    h.i(Input::Connect);
    h.i(Input::WsOpened);
    h.srv(json!({"t":"welcome","pid":ME,"session":tok(false),"role":"host","iceServers":[],"serverTime":5000,
        "limits":{"maxParticipants":8,"media":false},"room":ROOM,"epoch":"e1","features":["price"]}));
    let c = h.i(Input::Price { price: price(93_233) });
    assert!(sent(&c).is_empty(), "not in the call yet");
    h.i(Input::Knock);
    let c = h.joined(1, vec![member(ME, "host", "Tim")]);
    assert_eq!(sent(&c).iter().filter(|m| m["t"] == "price").count(), 1, "host sends its price after joined");
    let c = h.i(Input::Price { price: price(90_000) });
    let m = sent(&c);
    assert_eq!(m.len(), 1);
    assert_eq!(m[0]["price"]["offer"], 90_000);
    assert_eq!(m[0]["price"].as_object().map(|o| o.len()), Some(6), "the six figures (no `why` given): {m:?}");
    assert!(sent(&h.i(Input::Price { price: price(90_000) })).is_empty(), "unchanged price not re-sent");
    // A snapshot that already has the host's price: nothing re-sent.
    let c = h.srv(json!({"t":"joined","rev":3,"call":"cccccccccccc","roster":[member(ME, "host", "Tim")],
        "presentation":{"slide":4,"mode":"deck","how":"step","at":123},"slots":[],"session":tok(true),
        "price":{"total":119900,"offer":90000,"monthly":83,"listMonthly":107,"months":12,"aprTenths":130}}));
    assert!(sent(&c).iter().all(|m| m["t"] != "price"));

    // Guest: snapshot without price means "default"; then live updates.
    let mut h = H::new(false, None, None);
    h.welcome("guest", false, false);
    h.i(Input::Knock);
    let c = h.joined(1, vec![member(HOST, "host", "Tim"), member(ME, "guest", "Anna")]);
    assert!(has(&c, |c| matches!(c, Command::Price { price: None })));
    let c = h.srv(json!({"t":"price","price":{"total":119900,"offer":93233,"monthly":83,"listMonthly":107,"months":12,"aprTenths":130}}));
    assert!(has(&c, |c| matches!(c, Command::Price { price: Some(p) } if p.offer == 93_233)));
    // Guests cannot set it.
    assert!(sent(&h.i(Input::Price { price: price(1) })).is_empty());
}

/// Deviation 27: `hello` names the page's deck version; a call pinned to another one makes the shell reload.
#[test]
fn deck_version_in_hello_and_mismatch_in_joined() {
    let mut h = H::new(false, None, None);
    let c = {
        let mut c = h.i(Input::Connect);
        c.extend(h.i(Input::WsOpened));
        c
    };
    let hello = sent(&c).into_iter().find(|m| m["t"] == "hello").expect("hello");
    assert_eq!(hello["deck"], "v1");
    h.srv(json!({"t":"welcome","pid":ME,"session":tok(false),"role":"guest","iceServers":[],
        "serverTime":5000,"limits":{"maxParticipants":8,"media":false},"room":ROOM,"epoch":"e1"}));
    h.i(Input::Knock);
    let roster = vec![member(HOST, "host", "Tim"), member(ME, "guest", "Anna")];
    let base = json!({"t":"joined","rev":1,"call":"cccccccccccc","roster":roster,
        "presentation":{"slide":4,"mode":"deck","how":"step","at":123},"slots":[],"session":tok(true)});
    let mut same = base.clone();
    same["deck"] = json!("v1");
    assert!(!has(&h.srv(same), |c| matches!(c, Command::Deck { .. })), "same version");
    assert!(!has(&h.srv(base.clone()), |c| matches!(c, Command::Deck { .. })), "unknown version: keep");
    let mut other = base;
    other["rev"] = json!(2);
    other["deck"] = json!("v2");
    assert!(has(&h.srv(other), |c| matches!(c, Command::Deck { deck } if deck == "v2")));
}

#[test]
fn host_after_reload_adopts_server_presentation() {
    let mut h = H::new(false, Some(tok(true)), Some("HT"));
    h.welcome("host", true, false);
    assert_eq!(h.phase(), Phase::Connecting, "waits for the resume snapshot");
    let c = h.joined(5, vec![member(ME, "host", "Tim")]);
    assert!(has(&c, |c| matches!(c, Command::Present { slide: 4, .. })));
    assert!(sent(&c).iter().all(|m| m["t"] != "present"));
}

#[test]
fn backoff_doubles_from_250ms_to_8s_with_jitter() {
    let mut h = H::new(false, None, None);
    h.welcome("guest", false, false);
    let mut delays = vec![];
    let c = h.i(Input::WsClosed);
    delays.extend(timers(&c, "reconnect"));
    for _ in 0..8 {
        h.timer("reconnect");
        let c = h.i(Input::WsClosed);
        delays.extend(timers(&c, "reconnect"));
    }
    let bases = [250.0, 500.0, 1000.0, 2000.0, 4000.0, 8000.0, 8000.0, 8000.0, 8000.0];
    for (d, b) in delays.iter().zip(bases) {
        assert!(*d >= b * 0.75 && *d <= (b * 1.25f64).min(BACKOFF_MAX_MS), "{delays:?}");
    }
    assert_eq!(delays.len(), 9);
    // A successful welcome resets the backoff.
    h.timer("reconnect");
    h.i(Input::WsOpened);
    h.srv(json!({"t":"welcome","pid":ME,"session":tok(false),"role":"guest","iceServers":[],
        "serverTime":5000,"limits":{"maxParticipants":8,"media":false},"room":ROOM}));
    let c = h.i(Input::WsClosed);
    let d = timers(&c, "reconnect")[0];
    assert!((187.5..=312.5).contains(&d), "{d}");
}

#[test]
fn ws_loss_in_call_resumes_without_knocking_and_banner_after_2s() {
    let mut h = H::new(false, None, None);
    h.welcome("guest", false, false);
    h.i(Input::Knock);
    h.joined(1, vec![member(HOST, "host", "Tim"), member(ME, "guest", "Anna")]);
    let c = h.i(Input::WsClosed);
    assert_eq!(h.phase(), Phase::Reconnecting);
    assert_eq!(view(&c).unwrap().banner, None, "silent for the first 2 s");
    assert_eq!(timers(&c, "quiet_ws"), vec![QUIET_MS]);
    h.at(2000.0);
    let c = h.timer("quiet_ws");
    assert_eq!(view(&c).unwrap().banner, Some(Banner::Restoring));
    let c = h.timer("reconnect");
    assert!(has(&c, |c| matches!(c, Command::WsOpen { .. })));
    let c = h.i(Input::WsOpened);
    assert_eq!(sent(&c)[0]["token"], tok(true), "resumes with the admitted session");
    let c = h.srv(json!({"t":"welcome","pid":ME,"session":tok(true),"role":"guest","iceServers":[],
        "serverTime":5000,"limits":{"maxParticipants":8,"media":false},"room":ROOM}));
    assert!(!sent_types(&c).contains(&"knock".to_string()), "admitted guests never knock again");
    let c = h.joined(4, vec![member(HOST, "host", "Tim"), member(ME, "guest", "Anna")]);
    assert!(has(&c, |c| matches!(c, Command::Joined { first: false })));
    assert_eq!(h.phase(), Phase::InCall);
    assert_eq!(view(&c).unwrap().banner, None);
}

#[test]
fn silent_server_is_detected_after_15s() {
    let mut h = H::new(false, None, None);
    h.welcome("guest", false, false);
    h.at(5000.0);
    let c = h.timer("ping");
    assert_eq!(sent(&c)[0]["t"], "ping");
    h.at(5000.0);
    h.srv(json!({"t":"pong","ts":6000.0,"serverTime":20000}));
    h.at(5000.0);
    let c = h.timer("ping");
    assert!(!has(&c, |c| matches!(c, Command::WsClose)));
    h.at(15000.0);
    let c = h.timer("ping");
    assert!(has(&c, |c| matches!(c, Command::WsClose)));
    assert!(!timers(&c, "reconnect").is_empty());
}

#[test]
fn the_clock_is_measured_right_after_welcome() {
    let mut h = H::new(false, None, None);
    let c = h.welcome("guest", false, false);
    assert!(sent_types(&c).iter().any(|t| t == "ping"), "a ping right after welcome: {:?}", sent_types(&c));
}

#[test]
fn pong_gives_rtt_and_clock_offset() {
    let mut h = H::new(false, None, None);
    h.welcome("guest", false, false);
    let sent_at = h.now;
    h.at(40.0);
    let c = h.srv(json!({"t":"pong","ts":sent_at,"serverTime":100_000}));
    let v = view(&c).unwrap();
    assert_eq!(v.rtt, Some(40.0));
    assert_eq!(v.clock_offset, Some(100_000.0 + 20.0 - h.now));
}

#[test]
fn going_away_reconnects_after_retry_and_rebuilds_transport_on_new_epoch() {
    let mut h = H::new(true, None, None);
    let c = h.welcome("guest", false, true);
    assert!(has(&c, |c| matches!(c, Command::PcCreate { .. })));
    assert!(has(&c, |c| matches!(c, Command::PcSendActive { active: false })), "inactive in the green room");
    h.i(Input::Knock);
    let c = h.joined(1, vec![member(HOST, "host", "Tim"), member(ME, "guest", "Anna")]);
    assert!(has(&c, |c| matches!(c, Command::PcSendActive { active: true })));
    let c = h.srv(json!({"t":"going_away","retryMs":1000}));
    assert!(has(&c, |c| matches!(c, Command::WsClose)));
    let d = timers(&c, "reconnect")[0];
    assert!((1000.0..=1500.0).contains(&d));
    assert_eq!(h.phase(), Phase::Reconnecting);
    h.at(2000.0);
    let c = h.timer("quiet_ws");
    assert_eq!(view(&c).unwrap().banner, Some(Banner::Reconnecting));
    h.timer("reconnect");
    h.i(Input::WsOpened);
    let c = h.srv(json!({"t":"welcome","pid":ME,"session":tok(true),"role":"guest","iceServers":[],
        "serverTime":5000,"limits":{"maxParticipants":8,"media":true},"room":ROOM,"epoch":"e2"}));
    assert!(has(&c, |c| matches!(c, Command::PcClose)));
    assert!(has(&c, |c| matches!(c, Command::PcCreate { .. })));
    assert!(has(&c, |c| matches!(c, Command::PcOffer { ice_restart: false, .. })));
}

#[test]
fn denied_guest_can_knock_again_on_a_new_socket() {
    let mut h = H::new(false, None, None);
    h.welcome("guest", false, false);
    h.i(Input::Knock);
    let c = h.srv(json!({"t":"denied"}));
    assert_eq!(h.phase(), Phase::GreenRoom);
    let v = view(&c).unwrap();
    assert_eq!(v.notice.as_deref(), Some("denied"));
    assert!(!v.wants_call);
    assert!(has(&c, |c| matches!(c, Command::WsClose)));
    assert!(has(&c, |c| matches!(c, Command::WsOpen { .. })), "reconnects at once to the green room");
    h.i(Input::WsOpened);
    h.srv(json!({"t":"welcome","pid":ME,"session":tok(false),"role":"guest","iceServers":[],
        "serverTime":5000,"limits":{"maxParticipants":8,"media":false},"room":ROOM}));
    assert_eq!(h.phase(), Phase::GreenRoom);
    let c = h.i(Input::Knock);
    assert_eq!(sent_types(&c), vec!["knock"]);
    assert_eq!(view(&c).unwrap().notice, None);
}

#[test]
fn every_error_code_has_a_transition() {
    // (code, fatal, expected phase, expected notice, reconnects)
    use ErrorCode as E;
    let cases: Vec<(E, bool, Phase, Option<&str>, bool)> = vec![
        (E::RoomNotFound, true, Phase::Failed, Some("room_not_found"), false),
        (E::RoomFull, true, Phase::Failed, Some("room_full"), false),
        (E::RoomFull, false, Phase::GreenRoom, Some("room_full"), false),
        (E::LobbyFull, true, Phase::Failed, Some("lobby_full"), false),
        (E::Denied, true, Phase::Failed, Some("denied"), false),
        (E::Unauthorized, true, Phase::Connecting, None, true),
        (E::Unauthorized, false, Phase::Knocking, None, false),
        (E::ProtoVersion, true, Phase::Failed, Some("proto_version"), false),
        (E::RateLimited, false, Phase::GreenRoom, Some("rate_limited"), false),
        (E::DuplicateSession, true, Phase::Failed, Some("duplicate_session"), false),
        (E::BadMessage, false, Phase::Knocking, None, false),
        (E::CallEnded, true, Phase::Ended, Some("call_ended"), false),
        (E::ServerBusy, true, Phase::Knocking, Some("server_busy"), true),
        (E::Internal, true, Phase::Knocking, Some("internal"), true),
    ];
    let covered: std::collections::HashSet<_> = cases.iter().map(|c| c.0).collect();
    assert_eq!(covered.len(), ErrorCode::ALL.len(), "every code is tested");
    for (code, fatal, phase, notice, reconnects) in cases {
        let mut h = H::new(false, Some(tok(false)), None);
        h.welcome("guest", false, false);
        h.i(Input::Knock);
        let mut c = h.srv(json!({"t":"error","code":code.as_str(),"fatal":fatal}));
        if fatal && reconnects {
            // Session refused or server trouble: the engine closes and reconnects by itself.
            assert!(has(&c, |c| matches!(c, Command::WsClose)), "{code:?}");
            c.extend(h.i(Input::WsClosed));
        }
        let v = h.e.view();
        let expect_phase = if code == E::Unauthorized && fatal { Phase::Knocking } else { phase };
        assert_eq!(v.phase, expect_phase, "{code:?} fatal={fatal}");
        assert_eq!(v.notice.as_deref(), notice, "{code:?}");
        assert_eq!(!timers(&c, "reconnect").is_empty(), reconnects, "{code:?} reconnect");
        if code == E::Unauthorized && fatal {
            assert!(has(&c, |c| matches!(c, Command::Store { key, value: None } if key == "session")));
        }
    }
}

#[test]
fn unauthorized_host_token_is_forgotten() {
    let mut h = H::new(false, None, Some("HT"));
    h.i(Input::Connect);
    h.i(Input::WsOpened);
    let c = h.srv(json!({"t":"error","code":"unauthorized","fatal":true}));
    assert!(has(&c, |c| matches!(c, Command::Store { key, value: None } if key == "host")));
    assert_eq!(h.phase(), Phase::Failed);
    assert!(timers(&c, "reconnect").is_empty());
}

#[test]
fn proto_version_retry_reloads_and_failed_retry_reconnects() {
    let mut h = H::new(false, None, None);
    h.i(Input::Connect);
    h.i(Input::WsOpened);
    h.srv(json!({"t":"error","code":"proto_version","fatal":true}));
    let c = h.i(Input::Retry);
    assert!(has(&c, |c| matches!(c, Command::Reload)));

    let mut h = H::new(false, None, None);
    h.i(Input::Connect);
    h.i(Input::WsOpened);
    h.srv(json!({"t":"error","code":"lobby_full","fatal":true}));
    let c = h.i(Input::WsClosed);
    assert!(c.iter().all(|c| !matches!(c, Command::SetTimer { .. })), "no reconnect after a terminal error");
    let c = h.i(Input::Retry);
    assert!(has(&c, |c| matches!(c, Command::WsOpen { .. })));
    assert_eq!(h.phase(), Phase::Connecting);
}

#[test]
fn duplicate_session_stops_everything() {
    let mut h = H::new(true, None, None);
    h.welcome("guest", false, true);
    h.i(Input::Knock);
    h.joined(1, vec![member(ME, "guest", "Anna")]);
    let c = h.srv(json!({"t":"error","code":"duplicate_session","fatal":true}));
    assert!(has(&c, |c| matches!(c, Command::PcClose)));
    assert!(has(&c, |c| matches!(c, Command::WsClose)));
    let c = h.i(Input::Online);
    assert!(!has(&c, |c| matches!(c, Command::WsOpen { .. })));
}

#[test]
fn call_ended_for_host_returns_to_green_room_with_host_token() {
    let mut h = H::new(false, Some(tok(true)), Some("HT"));
    h.i(Input::Connect);
    h.i(Input::WsOpened);
    let c = h.srv(json!({"t":"error","code":"call_ended","fatal":true}));
    assert!(has(&c, |c| matches!(c, Command::Store { key, value: None } if key == "session")));
    assert!(!timers(&c, "reconnect").is_empty());
    h.timer("reconnect");
    let c = h.i(Input::WsOpened);
    assert_eq!(sent(&c)[0]["token"], "HT");
}

#[test]
fn ended_guest_stays_ended_host_prewarms_again() {
    let mut h = H::new(true, None, None);
    h.welcome("guest", false, true);
    h.i(Input::Knock);
    h.joined(1, vec![member(HOST, "host", "Tim"), member(ME, "guest", "Anna")]);
    let c = h.srv(json!({"t":"ended","by":HOST}));
    assert_eq!(h.phase(), Phase::Ended);
    assert!(has(&c, |c| matches!(c, Command::PcClose)));
    assert!(has(&c, |c| matches!(c, Command::Store { key, value: None } if key == "session")));
    let c = h.i(Input::WsClosed);
    assert!(timers(&c, "reconnect").is_empty());

    let mut h = H::new(true, None, Some("HT"));
    h.welcome("host", false, true);
    h.i(Input::Knock);
    h.joined(1, vec![member(ME, "host", "Tim")]);
    let c = h.i(Input::Hangup);
    assert_eq!(sent_types(&c), vec!["end"]);
    let c = h.srv(json!({"t":"ended","by":ME}));
    assert_eq!(h.phase(), Phase::GreenRoom);
    assert!(has(&c, |c| matches!(c, Command::PcCreate { .. })));
    let c = h.i(Input::Knock);
    assert_eq!(sent_types(&c), vec!["knock"], "the host can start a new call");
}

#[test]
fn guest_hangup_leaves_and_closes() {
    let mut h = H::new(true, None, None);
    h.welcome("guest", false, true);
    h.i(Input::Knock);
    h.joined(1, vec![member(HOST, "host", "Tim"), member(ME, "guest", "Anna")]);
    let c = h.i(Input::Hangup);
    assert_eq!(sent(&c)[0], json!({"t":"leave","reason":"leave"}));
    assert!(has(&c, |c| matches!(c, Command::WsClose)));
    assert!(has(&c, |c| matches!(c, Command::PcClose)));
    assert_eq!(h.phase(), Phase::Ended);
}

#[test]
fn cancelling_a_knock_reopens_the_socket() {
    let mut h = H::new(false, None, None);
    h.welcome("guest", false, false);
    h.i(Input::Knock);
    let c = h.i(Input::Hangup);
    assert_eq!(sent(&c)[0]["t"], "leave");
    assert!(has(&c, |c| matches!(c, Command::WsClose)));
    assert!(has(&c, |c| matches!(c, Command::WsOpen { .. })));
    assert_eq!(h.phase(), Phase::GreenRoom);
}

#[test]
fn unload_announces_a_reload() {
    let mut h = H::new(false, None, None);
    h.welcome("guest", false, false);
    let c = h.i(Input::Unload);
    assert_eq!(sent(&c), vec![json!({"t":"leave","reason":"unload"})]);
}

fn offers(c: &[Command]) -> Vec<(u32, bool, u32)> {
    c.iter()
        .filter_map(|c| match c {
            Command::PcOffer { r#gen, ice_restart, slots } => Some((*r#gen, *ice_restart, *slots)),
            _ => None,
        })
        .collect()
}

fn media_call() -> H {
    let mut h = H::new(true, None, None);
    let c = h.welcome("guest", false, true);
    assert_eq!(offers(&c), vec![(1, false, 3)]);
    let c = h.i(Input::OfferReady { r#gen: 1, sdp: "v=0 offer".into() });
    assert_eq!(sent(&c)[0], json!({"t":"offer","sdp":"v=0 offer","gen":1,"iceRestart":false}));
    let c = h.srv(json!({"t":"answer","sdp":"v=0 answer","gen":1}));
    assert!(has(&c, |c| matches!(c, Command::PcAnswer { r#gen: 1, .. })));
    h.i(Input::PcState { state: "connected".into() });
    h.i(Input::Knock);
    h.joined(1, vec![member(HOST, "host", "Tim"), member(ME, "guest", "Anna")]);
    h
}

#[test]
fn stale_answers_are_dropped() {
    let mut h = media_call();
    let c = h.srv(json!({"t":"answer","sdp":"old","gen":1}));
    assert!(!has(&c, |c| matches!(c, Command::PcAnswer { .. })));
}

#[test]
fn ice_disconnected_waits_2s_then_restarts_then_rebuilds() {
    let mut h = media_call();
    let c = h.i(Input::PcState { state: "disconnected".into() });
    assert_eq!(timers(&c, "ice_wait"), vec![ICE_WAIT_MS]);
    assert!(offers(&c).is_empty());
    h.at(2000.0);
    let c = h.timer("ice_wait");
    assert_eq!(offers(&c), vec![(2, true, 3)]);
    assert_eq!(h.e.view().media, MediaPhase::Restarting);
    h.timer("quiet_media");
    assert_eq!(h.e.view().banner, Some(Banner::Reconnecting));
    // First restart times out: second restart.
    h.at(6000.0);
    let c = h.timer("ice_restart");
    assert_eq!(offers(&c), vec![(3, true, 3)]);
    // Second one fails as well: rebuild the peer connection.
    let c = h.i(Input::PcState { state: "failed".into() });
    assert!(has(&c, |c| matches!(c, Command::PcClose)));
    assert!(has(&c, |c| matches!(c, Command::PcCreate { .. })));
    assert!(has(&c, |c| matches!(c, Command::PcSendActive { active: true })));
    assert_eq!(offers(&c), vec![(4, false, 3)]);
    let c = h.i(Input::PcState { state: "connected".into() });
    let v = view(&c).unwrap();
    assert_eq!(v.media, MediaPhase::Connected);
    assert_eq!(v.banner, None);
}

#[test]
fn media_gives_up_after_60s_and_retry_rebuilds() {
    let mut h = media_call();
    let c = h.i(Input::PcState { state: "failed".into() });
    assert_eq!(timers(&c, "give_up"), vec![MEDIA_GIVE_UP_MS]);
    h.at(60_000.0);
    let c = h.timer("give_up");
    let v = view(&c).unwrap();
    assert_eq!(v.banner, Some(Banner::Failed));
    let c = h.i(Input::Retry);
    assert!(has(&c, |c| matches!(c, Command::PcCreate { .. })));
    assert_ne!(h.e.view().banner, Some(Banner::Failed));
}

#[test]
fn online_event_restarts_ice_at_once() {
    let mut h = media_call();
    let c = h.i(Input::Online);
    assert_eq!(offers(&c), vec![(2, true, 3)]);
}

#[test]
fn slots_grow_when_the_roster_exceeds_them() {
    let mut h = media_call();
    let mut members = vec![member(HOST, "host", "Tim"), member(ME, "guest", "Anna")];
    let names = ["aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc"];
    let mut rev = 1;
    let mut all = vec![];
    for p in names {
        rev += 1;
        members.push(member(p, "guest", p));
        all.extend(h.srv(json!({"t":"roster","rev":rev,"joined":[member(p,"guest","X")],"left":[],"updated":[]})));
    }
    assert_eq!(offers(&all), vec![(2, false, 4)], "4 others need 4 slots");
    // A further joiner while the offer is pending waits for the answer.
    let c = h.srv(json!({"t":"roster","rev":5,"joined":[member("dddddddddddd","guest","Y")],"left":[],"updated":[]}));
    assert!(offers(&c).is_empty());
    h.i(Input::OfferReady { r#gen: 2, sdp: "o2".into() });
    let c = h.srv(json!({"t":"answer","sdp":"a2","gen":2}));
    assert_eq!(offers(&c), vec![(3, false, 5)]);
}

#[test]
fn pending_offer_is_resent_after_reconnect() {
    let mut h = H::new(true, None, None);
    h.welcome("guest", false, true);
    h.i(Input::OfferReady { r#gen: 1, sdp: "o1".into() });
    h.i(Input::Knock);
    h.joined(1, vec![member(HOST, "host", "Tim"), member(ME, "guest", "Anna")]);
    h.i(Input::WsClosed);
    h.timer("reconnect");
    h.i(Input::WsOpened);
    let c = h.srv(json!({"t":"welcome","pid":ME,"session":tok(true),"role":"guest","iceServers":[],
        "serverTime":5000,"limits":{"maxParticipants":8,"media":true},"room":ROOM,"epoch":"e1"}));
    assert!(sent(&c).iter().any(|m| m["t"] == "offer" && m["gen"] == 1));
    assert!(!has(&c, |c| matches!(c, Command::PcClose)), "same server: transport kept");
}

#[test]
fn guest_sees_host_away_banner() {
    let mut h = H::new(false, None, None);
    h.welcome("guest", false, false);
    h.i(Input::Knock);
    h.joined(1, vec![member(HOST, "host", "Tim"), member(ME, "guest", "Anna")]);
    let c = h.srv(json!({"t":"conn","pid":HOST,"state":"reconnecting"}));
    assert_eq!(view(&c).unwrap().banner, Some(Banner::HostAway));
    let c = h.srv(json!({"t":"roster","rev":2,"joined":[],"left":[],"updated":[member(HOST,"host","Tim")]}));
    assert_eq!(view(&c).unwrap().banner, None);
    let c = h.srv(json!({"t":"conn","pid":ME,"state":"weak"}));
    assert!(view(&c).unwrap().video_paused);
}

#[test]
fn host_sees_knocks_and_admits() {
    let mut h = H::new(false, None, Some("HT"));
    h.welcome("host", false, false);
    h.i(Input::Knock);
    h.joined(1, vec![member(ME, "host", "Tim")]);
    let c = h.srv(json!({"t":"knock","pid":OTHER,"name":"Ben"}));
    assert_eq!(view(&c).unwrap().knocks.len(), 1);
    h.srv(json!({"t":"knock","pid":OTHER,"name":"Ben"}));
    assert_eq!(h.e.view().knocks.len(), 1, "deduplicated");
    let c = h.i(Input::Admit { pid: wtg_proto::Pid::parse(OTHER).unwrap() });
    assert_eq!(sent(&c), vec![json!({"t":"admit","pid":OTHER})]);
    assert!(view(&c).unwrap().knocks.is_empty());
}

#[test]
fn stats_are_reported_every_5s_with_grades() {
    let mut h = media_call();
    for _ in 0..5 {
        h.i(Input::Stats { s: StatsSample { rtt: Some(30.0), ..Default::default() }, local: LocalStats::default() });
    }
    h.i(Input::FirstAudio { ms: 700 });
    let c = h.timer("stats");
    let s = sent(&c);
    assert_eq!(s[0]["t"], "stats");
    assert_eq!(s[0]["s"]["gradeUp"], "good");
    assert_eq!(s[0]["s"]["joinMs"], 700);
    assert_eq!(timers(&c, "stats"), vec![STATS_REPORT_MS]);
}

#[test]
fn uplink_pressure_pauses_camera_upload_with_banner() {
    let mut h = media_call();
    let low = StatsSample { avail_out: Some(60.0), rtt: Some(30.0), ..Default::default() };
    h.i(Input::Stats { s: low.clone(), local: LocalStats::default() });
    let c = h.i(Input::Stats { s: low, local: LocalStats::default() });
    assert!(has(&c, |c| matches!(c, Command::PcSendParams { params } if !params.video)));
    assert_eq!(view(&c).unwrap().banner, Some(Banner::UplinkPaused));
}

#[test]
fn json_boundary_round_trips() {
    let mut e = Engine::new();
    let out = e.handle_json(0.0, r#"{"type":"init","url":"ws://h/ws","room":"abcdefghjkmn","name":"A","hostToken":null,"sessionToken":null,"build":"b","media":false,"seed":1,"red":false,"simulcast":false}"#);
    let v: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(v[0]["cmd"], "view");
    assert_eq!(v[0]["view"]["phase"], "idle");
    let out = e.handle_json(1.0, r#"{"type":"connect"}"#);
    assert!(out.contains(r#""cmd":"ws_open""#), "{out}");
    let out = e.handle_json(1.0, "{nonsense");
    assert!(out.contains(r#""cmd":"log""#));
}

#[test]
fn token_claim_is_read() {
    assert!(engine::token_admitted(&tok(true)));
    assert!(!engine::token_admitted(&tok(false)));
    assert!(!engine::token_admitted("garbage!"));
}

/// The TypeScript types in `web/src/call/engine-types.ts` are generated from the Rust types.
/// Run with `WTG_UPDATE_TS=1` to rewrite the file; otherwise the test fails if it is stale.
#[cfg(feature = "ts")]
#[test]
fn typescript_types_are_current() {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../web/src/call/engine-types.ts");
    let want = typescript();
    if std::env::var("WTG_UPDATE_TS").is_ok() {
        std::fs::write(path, &want).unwrap();
    }
    let have = std::fs::read_to_string(path).unwrap_or_default();
    assert!(
        have == want,
        "web/src/call/engine-types.ts is stale: run WTG_UPDATE_TS=1 cargo test -p wtg-core --features ts"
    );
}
