use super::*;

pub(crate) struct CountRng(u64);
impl Rng for CountRng {
    fn fill(&mut self, buf: &mut [u8]) {
        for b in buf.iter_mut() {
            self.0 = self.0.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            *b = (self.0 >> 33) as u8;
        }
    }
}

struct H {
    s: Server,
    rng: CountRng,
    t: u64,
    log: Vec<Output>,
}

const WALL0: u64 = 1_800_000_000_000;

impl H {
    fn new() -> Self {
        Self::with(Config::default())
    }
    fn with(cfg: Config) -> Self {
        Self { s: Server::new(cfg, Keys::new([3u8; 32])), rng: CountRng(1), t: 0, log: vec![] }
    }
    fn now(&self) -> Now {
        Now { mono_ms: self.t, wall_ms: WALL0 + self.t }
    }
    fn go(&mut self, input: Input) -> Vec<Output> {
        let now = self.now();
        let out = self.s.handle(now, &mut self.rng, input);
        self.log.extend(out.clone());
        out
    }
    fn advance(&mut self, ms: u64) -> Vec<Output> {
        let mut all = vec![];
        let end = self.t + ms;
        while self.t < end {
            self.t = (self.t + 1000).min(end);
            all.extend(self.go(Input::Tick));
        }
        all
    }
    fn msg(&mut self, conn: ConnId, msg: ClientMsg) -> Vec<Output> {
        self.go(Input::Msg { conn, msg })
    }
    fn room(&mut self) -> (RoomId, String) {
        let now = self.now();
        self.s.create_room(now, &mut self.rng)
    }
    fn hello(&mut self, conn: ConnId, room: &RoomId, name: &str, token: Option<String>) -> Vec<Output> {
        self.hello_deck(conn, room, name, token, "")
    }
    fn hello_deck(
        &mut self,
        conn: ConnId,
        room: &RoomId,
        name: &str,
        token: Option<String>,
        deck: &str,
    ) -> Vec<Output> {
        self.go(Input::Open { conn });
        self.msg(
            conn,
            ClientMsg::Hello {
                proto: PROTO_VERSION,
                room: room.to_string(),
                name: name.into(),
                token,
                build: "t".into(),
                caps: Caps::default(),
                deck: deck.into(),
            },
        )
    }
}

fn sent(out: &[Output], conn: ConnId) -> Vec<ServerMsg> {
    out.iter()
        .filter_map(|o| match o {
            Output::Send { conn: c, msg } if *c == conn => Some(msg.clone()),
            _ => None,
        })
        .collect()
}
fn welcome(out: &[Output], conn: ConnId) -> (Pid, String) {
    sent(out, conn)
        .into_iter()
        .find_map(|m| match m {
            ServerMsg::Welcome { pid, session, .. } => Some((pid, session)),
            _ => None,
        })
        .expect("welcome")
}
fn joined_session(out: &[Output], conn: ConnId) -> Option<String> {
    sent(out, conn).into_iter().find_map(|m| match m {
        ServerMsg::Joined { session, .. } => Some(session),
        _ => None,
    })
}
fn closed(out: &[Output], conn: ConnId) -> bool {
    out.iter().any(|o| matches!(o, Output::Close { conn: c } if *c == conn))
}
fn error_code(out: &[Output], conn: ConnId) -> Option<ErrorCode> {
    sent(out, conn).into_iter().find_map(|m| match m {
        ServerMsg::Error { code, .. } => Some(code),
        _ => None,
    })
}

/// Host starts a call: returns (room, host token, host pid, host session).
fn host_live(h: &mut H, conn: ConnId) -> (RoomId, String, Pid, String) {
    let (room, tok) = h.room();
    let out = h.hello(conn, &room, "Tim", Some(tok.clone()));
    let (pid, _) = welcome(&out, conn);
    let out = h.msg(conn, ClientMsg::Knock);
    let session = joined_session(&out, conn).expect("host joined");
    (room, tok, pid, session)
}

/// Guest joins and is admitted; returns (pid, admitted session token).
fn guest_in(h: &mut H, host: ConnId, conn: ConnId, room: &RoomId, name: &str) -> (Pid, String) {
    let out = h.hello(conn, room, name, None);
    let (pid, _) = welcome(&out, conn);
    let out = h.msg(conn, ClientMsg::Knock);
    assert!(sent(&out, host).iter().any(|m| matches!(m, ServerMsg::Knock { pid: p, .. } if *p == pid)));
    let out = h.msg(host, ClientMsg::Admit { pid: pid.clone() });
    let s = joined_session(&out, conn).expect("guest joined");
    (pid, s)
}

#[test]
fn unknown_and_malformed_rooms_are_rejected() {
    let mut h = H::new();
    h.go(Input::Open { conn: 1 });
    let out = h.msg(
        1,
        ClientMsg::Hello {
            proto: 1,
            room: "abcd-efgh-jkmn".into(),
            name: "x".into(),
            token: None,
            build: "".into(),
            caps: Caps::default(),
            deck: String::new(),
        },
    );
    assert_eq!(error_code(&out, 1), Some(ErrorCode::RoomNotFound));
    assert!(closed(&out, 1));
}

#[test]
fn old_client_is_told_to_reload() {
    let mut h = H::new();
    let (room, _) = h.room();
    h.go(Input::Open { conn: 1 });
    let out = h.msg(
        1,
        ClientMsg::Hello {
            proto: 0,
            room: room.to_string(),
            name: "x".into(),
            token: None,
            build: "".into(),
            caps: Caps::default(),
            deck: String::new(),
        },
    );
    assert_eq!(error_code(&out, 1), Some(ErrorCode::ProtoVersion));
}

#[test]
fn guest_waits_for_host_then_knock_appears() {
    let mut h = H::new();
    let (room, tok) = h.room();
    let out = h.hello(2, &room, "Anna", None);
    assert!(sent(&out, 2).contains(&ServerMsg::Waiting { host_online: false }));
    let out = h.msg(2, ClientMsg::Knock);
    assert!(sent(&out, 2).contains(&ServerMsg::Waiting { host_online: false }));
    // Host arrives: sees the knock, the guest learns the host is online.
    let out = h.hello(1, &room, "Tim", Some(tok));
    assert!(sent(&out, 1).iter().any(|m| matches!(m, ServerMsg::Knock { name, .. } if name == "Anna")));
    assert!(sent(&out, 2).contains(&ServerMsg::Waiting { host_online: true }));
}

#[test]
fn admit_flow_and_roster() {
    let mut h = H::new();
    let (room, _, hpid, _) = host_live(&mut h, 1);
    let (gpid, _) = guest_in(&mut h, 1, 2, &room, "Anna");
    let (_, roster, _, call) = h.s.debug_room(&room).unwrap();
    assert!(call.is_some());
    assert!(roster.contains(&hpid) && roster.contains(&gpid));
}

#[test]
fn deny_closes_and_guest_can_knock_again() {
    let mut h = H::new();
    let (room, _, _, _) = host_live(&mut h, 1);
    let out = h.hello(2, &room, "Anna", None);
    let (gpid, session) = welcome(&out, 2);
    h.msg(2, ClientMsg::Knock);
    let out = h.msg(1, ClientMsg::Deny { pid: gpid.clone() });
    assert!(sent(&out, 2).contains(&ServerMsg::Denied));
    assert!(closed(&out, 2));
    assert!(sent(&out, 1).contains(&ServerMsg::KnockGone { pid: gpid.clone() }));
    // Knock again on a new socket with the (not admitted) session token: same pid.
    let out = h.hello(3, &room, "Anna", Some(session));
    assert_eq!(welcome(&out, 3).0, gpid);
    let out = h.msg(3, ClientMsg::Knock);
    assert!(sent(&out, 1).iter().any(|m| matches!(m, ServerMsg::Knock { pid, .. } if *pid == gpid)));
}

#[test]
fn admitted_session_resumes_without_knock() {
    let mut h = H::new();
    let (room, _, _, _) = host_live(&mut h, 1);
    let (gpid, session) = guest_in(&mut h, 1, 2, &room, "Anna");
    h.go(Input::Closed { conn: 2 });
    let out = h.hello(3, &room, "Anna", Some(session));
    assert_eq!(welcome(&out, 3).0, gpid);
    assert!(joined_session(&out, 3).is_some(), "resumed straight into the call");
    assert!(!sent(&out, 1).iter().any(|m| matches!(m, ServerMsg::Knock { .. })), "no knock card");
}

#[test]
fn duplicate_session_newest_wins() {
    let mut h = H::new();
    let (room, _, _, _) = host_live(&mut h, 1);
    let (_, session) = guest_in(&mut h, 1, 2, &room, "Anna");
    let out = h.hello(3, &room, "Anna", Some(session));
    assert_eq!(error_code(&out, 2), Some(ErrorCode::DuplicateSession));
    assert!(closed(&out, 2));
    assert!(joined_session(&out, 3).is_some());
}

#[test]
fn forged_token_is_unauthorized() {
    let mut h = H::new();
    let (room, _) = h.room();
    let other = Server::new(Config::default(), Keys::new([9u8; 32]));
    let (_, forged) = other.create_room(h.now(), &mut CountRng(5));
    let out = h.hello(1, &room, "Mallory", Some(forged));
    assert_eq!(error_code(&out, 1), Some(ErrorCode::Unauthorized));
}

#[test]
fn guest_cannot_do_host_actions() {
    let mut h = H::new();
    let (room, _, hpid, _) = host_live(&mut h, 1);
    let (_, _) = guest_in(&mut h, 1, 2, &room, "Anna");
    for m in [
        ClientMsg::Present { slide: 3, mode: Mode::Deck, how: How::Step },
        ClientMsg::End,
        ClientMsg::Deny { pid: hpid.clone() },
    ] {
        let out = h.msg(2, m);
        assert_eq!(error_code(&out, 2), Some(ErrorCode::Unauthorized));
    }
    let (_, _, pres, call) = h.s.debug_room(&room).unwrap();
    assert_eq!(pres.slide, 0);
    assert!(call.is_some());
}

#[test]
fn presentation_is_broadcast_with_rev_and_in_snapshot() {
    let mut h = H::new();
    let (room, _, _, _) = host_live(&mut h, 1);
    let (_, _) = guest_in(&mut h, 1, 2, &room, "Anna");
    let out = h.msg(1, ClientMsg::Present { slide: 4, mode: Mode::F2f, how: How::Step });
    let m = sent(&out, 2);
    assert!(matches!(m.as_slice(), [ServerMsg::Presentation { slide: 4, mode: Mode::F2f, .. }]), "{m:?}");
    // A late joiner gets it in the snapshot.
    let out = h.hello(3, &room, "Ben", None);
    let (bpid, _) = welcome(&out, 3);
    h.msg(3, ClientMsg::Knock);
    let out = h.msg(1, ClientMsg::Admit { pid: bpid });
    let snap = sent(&out, 3).into_iter().find_map(|m| match m {
        ServerMsg::Joined { presentation, .. } => Some(presentation),
        _ => None,
    });
    assert_eq!(snap.map(|p| (p.slide, p.mode)), Some((4, Mode::F2f)));
}

fn joined_price(out: &[Output], conn: ConnId) -> Option<Option<Price>> {
    sent(out, conn).into_iter().find_map(|m| match m {
        ServerMsg::Joined { price, .. } => Some(price),
        _ => None,
    })
}

#[test]
fn price_is_host_only_broadcast_without_rev_and_in_snapshot_until_the_call_ends() {
    let mut h = H::new();
    let (room, _, _, _) = host_live(&mut h, 1);
    let (_, _) = guest_in(&mut h, 1, 2, &room, "Anna");
    let why = PriceWhy {
        age: Some(24),
        levels: Levels { work: 5, degree: 5, skill: 5, english: 5 },
        amounts: Some(Amounts { work: 6667, degree: 6667, skill: 6667, english: 6666, age: 0 }),
    };
    // The explanation (levels, age, amounts) travels and is stored with the figures.
    let p = Price {
        total: 119_900,
        offer: 93_233,
        monthly: 83,
        list_monthly: 107,
        months: 12,
        apr_tenths: 130,
        why: Some(why),
    };
    // A guest cannot set it.
    let out = h.msg(2, ClientMsg::Price { price: p });
    assert_eq!(error_code(&out, 2), Some(ErrorCode::Unauthorized));
    let start = h.log.len();
    let out = h.msg(1, ClientMsg::Price { price: p });
    assert_eq!(sent(&out, 2), vec![ServerMsg::Price { price: p }]);
    // The same price again is not re-sent; prices carry no rev (no gap for older clients).
    let out = h.msg(1, ClientMsg::Price { price: p });
    assert!(sent(&out, 2).is_empty());
    h.msg(1, ClientMsg::Present { slide: 15, mode: Mode::Deck, how: How::Jump });
    let revs: Vec<u64> = sent(&h.log[start..], 2).iter().filter_map(|m| m.rev()).collect();
    assert_eq!(revs.len(), 1, "{revs:?}");
    // A late joiner gets it in the snapshot.
    let out = h.hello(3, &room, "Ben", None);
    let (bpid, _) = welcome(&out, 3);
    h.msg(3, ClientMsg::Knock);
    let out = h.msg(1, ClientMsg::Admit { pid: bpid });
    assert_eq!(joined_price(&out, 3), Some(Some(p)));
    // A new call starts without a price.
    h.msg(1, ClientMsg::End);
    let out = h.msg(1, ClientMsg::Knock);
    assert_eq!(joined_price(&out, 1), Some(None));
}

#[test]
fn welcome_announces_the_price_feature() {
    let mut h = H::new();
    let (room, _) = h.room();
    let out = h.hello(1, &room, "Anna", None);
    let f = sent(&out, 1).into_iter().find_map(|m| match m {
        ServerMsg::Welcome { features, .. } => Some(features),
        _ => None,
    });
    assert_eq!(f, Some(vec!["price".to_string(), "place".to_string()]));
}

fn joined_places(out: &[Output], conn: ConnId) -> Option<Vec<SlidePlace>> {
    sent(out, conn).into_iter().find_map(|m| match m {
        ServerMsg::Joined { places, .. } => Some(places),
        _ => None,
    })
}

#[test]
fn place_is_host_only_kept_per_slide_in_snapshot_and_reset_with_the_call() {
    let mut h = H::new();
    let (room, _, _, _) = host_live(&mut h, 1);
    let (_, _) = guest_in(&mut h, 1, 2, &room, "Anna");
    let a = Place { x: 1500, y: 400, d: 300 };
    let b = Place { x: 300, y: 800, d: 160 };
    // A guest cannot move it.
    let out = h.msg(2, ClientMsg::Place { slide: 4, at: Some(a) });
    assert_eq!(error_code(&out, 2), Some(ErrorCode::Unauthorized));
    assert!(sent(&out, 1).iter().all(|m| !matches!(m, ServerMsg::Place { .. })));
    let start = h.log.len();
    // The host moves it: the guest gets it, the host is not echoed; no rev.
    let out = h.msg(1, ClientMsg::Place { slide: 4, at: Some(a) });
    assert_eq!(sent(&out, 2), vec![ServerMsg::Place { slide: 4, at: Some(a) }]);
    assert!(sent(&out, 1).is_empty());
    let out = h.msg(1, ClientMsg::Place { slide: 4, at: Some(a) });
    assert!(sent(&out, 2).is_empty(), "the same place is not re-sent");
    h.msg(1, ClientMsg::Place { slide: 9, at: Some(b) });
    assert!(sent(&h.log[start..], 2).iter().all(|m| m.rev().is_none()));
    // A late joiner gets every moved slide.
    let out = h.hello(3, &room, "Ben", None);
    let (bpid, _) = welcome(&out, 3);
    h.msg(3, ClientMsg::Knock);
    let out = h.msg(1, ClientMsg::Admit { pid: bpid });
    assert_eq!(joined_places(&out, 3), Some(vec![SlidePlace { slide: 4, at: a }, SlidePlace { slide: 9, at: b }]));
    // Back to the default: removed, and broadcast without `at`.
    let out = h.msg(1, ClientMsg::Place { slide: 9, at: None });
    assert_eq!(sent(&out, 2), vec![ServerMsg::Place { slide: 9, at: None }]);
    let out = h.msg(1, ClientMsg::Sync { rev: 0 });
    assert_eq!(joined_places(&out, 1), Some(vec![SlidePlace { slide: 4, at: a }]), "a host reload keeps it");
    // A new call starts with every slide at its default place.
    h.msg(1, ClientMsg::End);
    let out = h.msg(1, ClientMsg::Knock);
    assert_eq!(joined_places(&out, 1), Some(vec![]));
}

#[test]
fn revs_are_contiguous_for_each_member() {
    let mut h = H::new();
    let (room, _, _, _) = host_live(&mut h, 1);
    let (_, _) = guest_in(&mut h, 1, 2, &room, "Anna");
    let start = h.log.len();
    h.msg(1, ClientMsg::Present { slide: 1, mode: Mode::Deck, how: How::Step });
    h.msg(2, ClientMsg::Media { mic: true, cam: false });
    h.msg(1, ClientMsg::Present { slide: 2, mode: Mode::Deck, how: How::Step });
    for conn in [1, 2] {
        let revs: Vec<u64> = sent(&h.log[start..], conn).iter().filter_map(|m| m.rev()).collect();
        assert_eq!(revs.len(), 3, "conn {conn}: {revs:?}");
        assert!(revs.windows(2).all(|w| w[1] == w[0] + 1), "conn {conn}: {revs:?}");
    }
}

#[test]
fn guest_socket_loss_marks_reconnecting_then_removes() {
    let mut h = H::new();
    let (room, _, _, _) = host_live(&mut h, 1);
    let (gpid, _) = guest_in(&mut h, 1, 2, &room, "Anna");
    h.go(Input::Closed { conn: 2 });
    // keep the host socket alive
    let mut out = vec![];
    for _ in 0..16 {
        h.msg(1, ClientMsg::Ping { ts: 0.0 });
        out.extend(h.advance(1000));
    }
    assert!(sent(&out, 1).contains(&ServerMsg::Conn { pid: gpid.clone(), state: ConnState::Reconnecting }));
    let mut out = vec![];
    for _ in 0..50 {
        h.msg(1, ClientMsg::Ping { ts: 0.0 });
        out.extend(h.advance(1000));
    }
    assert!(sent(&out, 1).iter().any(
        |m| matches!(m, ServerMsg::Roster { left, .. } if left.iter().any(|l| l.pid == gpid && l.reason == "timeout"))
    ));
}

#[test]
fn host_absence_keeps_room_then_ends_after_ten_minutes() {
    let mut h = H::new();
    let (room, _, _, _) = host_live(&mut h, 1);
    let (_, _) = guest_in(&mut h, 1, 2, &room, "Anna");
    h.go(Input::Closed { conn: 1 });
    let mut out = vec![];
    for _ in 0..(9 * 60) {
        h.msg(2, ClientMsg::Ping { ts: 0.0 });
        out.extend(h.advance(1000));
    }
    assert!(h.s.debug_room(&room).unwrap().3.is_some(), "still live after 9 minutes");
    assert!(!sent(&out, 2).iter().any(|m| matches!(m, ServerMsg::Ended { .. })));
    for _ in 0..70 {
        h.msg(2, ClientMsg::Ping { ts: 0.0 });
        out.extend(h.advance(1000));
    }
    assert!(sent(&out, 2).iter().any(|m| matches!(m, ServerMsg::Ended { by: None })));
    assert!(out.iter().any(|o| matches!(o, Output::Summary(s) if s.reason == "host_absent")));
}

#[test]
fn room_reforms_from_tokens_after_restart() {
    let mut h = H::new();
    let (room, _, hpid, hsession) = host_live(&mut h, 1);
    let (gpid, gsession) = guest_in(&mut h, 1, 2, &room, "Anna");
    let call = h.s.debug_room(&room).unwrap().3;
    // "Restart": a new server with the same key.
    h.s = Server::new(Config::default(), Keys::new([3u8; 32]));
    let out = h.hello(12, &room, "Anna", Some(gsession));
    assert_eq!(welcome(&out, 12).0, gpid);
    assert!(joined_session(&out, 12).is_some());
    let out = h.hello(11, &room, "Tim", Some(hsession));
    assert_eq!(welcome(&out, 11).0, hpid);
    assert!(joined_session(&out, 11).is_some());
    let (_, roster, _, call2) = h.s.debug_room(&room).unwrap();
    assert_eq!(call2, call);
    assert_eq!(roster.len(), 2);
}

fn joined_deck(out: &[Output], conn: ConnId) -> Option<Option<String>> {
    sent(out, conn).into_iter().find_map(|m| match m {
        ServerMsg::Joined { deck, .. } => Some(deck),
        _ => None,
    })
}

/// Deviation 27: a call is pinned to the deck version of the host page that started it.
#[test]
fn call_is_pinned_to_the_starting_hosts_deck() {
    let mut h = H::new();
    let (room, tok) = h.room();
    assert_eq!(h.s.room_info(&room), (true, false, None));
    let out = h.hello_deck(1, &room, "Tim", Some(tok.clone()), "v2");
    welcome(&out, 1);
    let out = h.msg(1, ClientMsg::Knock);
    assert_eq!(joined_deck(&out, 1), Some(Some("v2".into())));
    assert_eq!(h.s.room_info(&room), (true, true, Some("v2".into())));
    // A guest whose page shows another version still learns the call's version.
    let out = h.hello_deck(2, &room, "Anna", None, "v3");
    let (gpid, gsession) = welcome(&out, 2);
    h.msg(2, ClientMsg::Knock);
    let out = h.msg(1, ClientMsg::Admit { pid: gpid });
    assert_eq!(joined_deck(&out, 2), Some(Some("v2".into())));
    let gsession = joined_session(&out, 2).unwrap_or(gsession);
    // A host reconnecting with a page of another version does not move the running call.
    let out = h.hello_deck(3, &room, "Tim", Some(tok), "v9");
    welcome(&out, 3);
    assert_eq!(h.s.room_info(&room).2, Some("v2".into()));
    // After a server restart a guest coming back first learns no version until the host is back.
    h.s = Server::new(Config::default(), Keys::new([3u8; 32]));
    let out = h.hello_deck(12, &room, "Anna", Some(gsession), "v2");
    assert_eq!(joined_deck(&out, 12), Some(None), "unknown until the host is back");
    // The call ends: no deck; the next call takes the host's (new) page version.
    let mut h = H::new();
    let (room, tok) = h.room();
    h.hello_deck(1, &room, "Tim", Some(tok), "v2");
    h.msg(1, ClientMsg::Knock);
    h.msg(1, ClientMsg::End);
    assert_eq!(h.s.room_info(&room), (true, false, None));
}

#[test]
fn call_reformed_after_restart_takes_the_deck_from_the_host() {
    let mut h = H::new();
    let (room, tok) = h.room();
    h.hello_deck(1, &room, "Tim", Some(tok), "v7");
    let out = h.msg(1, ClientMsg::Knock);
    let hsession = joined_session(&out, 1).unwrap();
    h.s = Server::new(Config::default(), Keys::new([3u8; 32]));
    let out = h.hello_deck(11, &room, "Tim", Some(hsession), "v7");
    assert_eq!(joined_deck(&out, 11), Some(Some("v7".into())));
    assert_eq!(h.s.room_info(&room).2, Some("v7".into()));
}

#[test]
fn deck_ids_are_bounded() {
    assert!(deck_id_ok("builtin") && deck_id_ok("v1734270000000-ab"));
    assert!(!deck_id_ok("") && !deck_id_ok("../x") && !deck_id_ok("V1") && !deck_id_ok(&"a".repeat(41)));
    let m = ClientMsg::Hello {
        proto: PROTO_VERSION,
        room: "x".into(),
        name: String::new(),
        token: None,
        build: String::new(),
        caps: Caps::default(),
        deck: "../etc".into(),
    };
    assert_eq!(parse_client(&m.to_json()), Err(ParseError::Invalid));
}

#[test]
fn end_call_invalidates_admissions() {
    let mut h = H::new();
    let (room, _, _, _) = host_live(&mut h, 1);
    let (_, gsession) = guest_in(&mut h, 1, 2, &room, "Anna");
    let out = h.msg(1, ClientMsg::End);
    assert!(sent(&out, 2).iter().any(|m| matches!(m, ServerMsg::Ended { .. })));
    assert!(closed(&out, 2));
    assert!(out.iter().any(|o| matches!(o, Output::Summary(_))));
    let out = h.hello(3, &room, "Anna", Some(gsession));
    assert_eq!(error_code(&out, 3), Some(ErrorCode::CallEnded));
}

/// Found by `wtg-sim`: a guest knocking while the host ends the call must not be lost.
#[test]
fn knock_survives_end_of_call_and_shows_in_the_next_call() {
    let mut h = H::new();
    let (room, _, _, _) = host_live(&mut h, 1);
    let out = h.hello(2, &room, "Anna", None);
    let (gpid, _) = welcome(&out, 2);
    h.msg(2, ClientMsg::Knock);
    h.msg(1, ClientMsg::End);
    // The admit arrives after the end: nothing happens, the guest keeps knocking.
    h.msg(1, ClientMsg::Admit { pid: gpid.clone() });
    assert_eq!(h.s.debug_knocking(&room), vec![gpid.clone()]);
    // The host starts the next call: the knock is shown again.
    let out = h.msg(1, ClientMsg::Knock);
    assert!(sent(&out, 1).iter().any(|m| matches!(m, ServerMsg::Knock { pid, .. } if *pid == gpid)));
}

#[test]
fn limits_room_full_and_lobby_full() {
    let mut h = H::with(Config { max_participants: 2, max_waiting: 1, ..Config::default() });
    let (room, _, _, _) = host_live(&mut h, 1);
    let (_, _) = guest_in(&mut h, 1, 2, &room, "Anna");
    let out = h.hello(3, &room, "Ben", None);
    welcome(&out, 3);
    let out = h.msg(3, ClientMsg::Knock);
    assert_eq!(error_code(&out, 3), Some(ErrorCode::RoomFull));
    let out = h.hello(4, &room, "Cleo", None);
    assert_eq!(error_code(&out, 4), Some(ErrorCode::LobbyFull));
}

#[test]
fn knock_rate_limit() {
    let mut h = H::with(Config { knocks_per_minute: 3, ..Config::default() });
    let (room, _) = h.room();
    h.hello(2, &room, "Anna", None);
    for _ in 0..3 {
        let out = h.msg(2, ClientMsg::Knock);
        assert_eq!(error_code(&out, 2), None);
    }
    let out = h.msg(2, ClientMsg::Knock);
    assert_eq!(error_code(&out, 2), Some(ErrorCode::RateLimited));
}

#[test]
fn silent_sockets_are_closed() {
    let mut h = H::new();
    let (room, _) = h.room();
    h.hello(2, &room, "Anna", None);
    let out = h.advance(17_000);
    assert!(closed(&out, 2));
}

#[test]
fn bad_messages_are_answered_then_abuse_closes() {
    let mut h = H::new();
    h.go(Input::Open { conn: 1 });
    let out = h.go(Input::Bad { conn: 1, err: ParseError::Invalid });
    assert_eq!(error_code(&out, 1), Some(ErrorCode::BadMessage));
    assert!(!closed(&out, 1));
    let mut out = vec![];
    for _ in 0..25 {
        out.extend(h.go(Input::Bad { conn: 1, err: ParseError::Invalid }));
    }
    assert!(closed(&out, 1));
}

#[test]
fn unload_leave_has_grace_for_reload() {
    let mut h = H::new();
    let (room, _, _, _) = host_live(&mut h, 1);
    let (gpid, session) = guest_in(&mut h, 1, 2, &room, "Anna");
    h.msg(2, ClientMsg::Leave { reason: "unload".into() });
    h.go(Input::Closed { conn: 2 });
    h.msg(1, ClientMsg::Ping { ts: 0.0 });
    let out1 = h.advance(1000);
    let out2 = h.hello(3, &room, "Anna", Some(session));
    assert!(joined_session(&out2, 3).is_some());
    let mut out3 = h.advance(6000);
    out3.extend(out1);
    assert!(
        !sent(&out3, 1)
            .iter()
            .any(|m| matches!(m, ServerMsg::Roster { left, .. } if left.iter().any(|l| l.pid == gpid))),
        "reload within grace keeps the guest"
    );
}

#[test]
fn going_away_on_shutdown() {
    let mut h = H::new();
    let (room, _, _, _) = host_live(&mut h, 1);
    guest_in(&mut h, 1, 2, &room, "Anna");
    let out = h.go(Input::Shutdown { retry_ms: 300 });
    for c in [1, 2] {
        assert!(sent(&out, c).contains(&ServerMsg::GoingAway { retry_ms: 300 }));
    }
}
