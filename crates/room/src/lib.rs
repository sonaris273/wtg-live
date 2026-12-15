//! Server room and admission logic (spec 8.5, 8.6, 12.2, 13), sans-IO.
//!
//! `Server::handle(now, rng, input) -> Vec<Output>`. No sockets, no clock, no randomness of its
//! own: time comes in as [`Now`], random bytes from the [`Rng`] the caller passes. The server
//! binary (`wtg-server`) and the simulation tests (`wtg-sim`) drive it.
#![cfg_attr(test, allow(clippy::unwrap_used, clippy::expect_used, clippy::panic))]

use std::collections::{BTreeMap, VecDeque};
use wtg_proto::token::{HOST_TOKEN_SECS, SESSION_TOKEN_SECS};
use wtg_proto::*;

mod summary;
pub use summary::{CallSummary, ParticipantSummary};

/// Connection handle chosen by the IO layer.
pub type ConnId = u64;

/// Time as seen by the room logic.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Now {
    /// Monotonic milliseconds, for timeouts.
    pub mono_ms: u64,
    /// Wall clock milliseconds since the Unix epoch, for tokens and `serverTime`.
    pub wall_ms: u64,
}

/// Source of randomness (ids).
pub trait Rng {
    fn fill(&mut self, buf: &mut [u8]);
}

#[derive(Debug, Clone)]
pub struct Config {
    pub max_participants: u32,
    pub max_waiting: u32,
    pub max_rooms: u32,
    pub knocks_per_minute: u32,
    /// Silence on a socket before it is closed.
    pub silence_ms: u64,
    /// An admitted participant without a socket is shown as reconnecting after this.
    pub reconnecting_after_ms: u64,
    /// ... and removed after this.
    pub remove_after_ms: u64,
    /// A call whose hosts are all away ends after this.
    pub host_absent_ms: u64,
    /// Grace period after a `leave{reason:"unload"}` (page reload) before removal.
    pub unload_grace_ms: u64,
    /// Rooms without any participant are dropped after this.
    pub empty_room_ms: u64,
    /// Rooms are dropped after this much inactivity.
    pub idle_room_ms: u64,
    /// Whether a media plane is attached (announced in `welcome.limits.media`).
    pub media: bool,
    /// Identifies this server process (sent in `welcome`); random per start.
    pub epoch: String,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            max_participants: 8,
            max_waiting: 10,
            max_rooms: 200,
            knocks_per_minute: 10,
            silence_ms: 15_000,
            reconnecting_after_ms: 15_000,
            remove_after_ms: 60_000,
            host_absent_ms: 10 * 60_000,
            unload_grace_ms: 4_000,
            empty_room_ms: 10 * 60_000,
            idle_room_ms: 12 * 3_600_000,
            media: true,
            epoch: String::new(),
        }
    }
}

/// Events from the media plane (SFU) that the control plane relays to clients.
#[derive(Debug, Clone, PartialEq)]
pub enum MediaEvent {
    Answer {
        pid: Pid,
        sdp: String,
        r#gen: u32,
    },
    Slots {
        pid: Pid,
        map: Vec<SlotBinding>,
    },
    Speakers {
        room: RoomId,
        list: Vec<Speaker>,
    },
    Publish {
        pid: Pid,
        layers: Vec<LayerCtl>,
        /// 1080p top layer (spec 9.4, HD mode).
        hd: bool,
    },
    /// Downlink health of a participant as judged by the SFU (`ok` or `weak`).
    Health {
        pid: Pid,
        state: ConnState,
    },
    /// Server-side numbers for the presenter overlay: which layer of `pid` each receiver gets.
    Quality {
        pid: Pid,
        layer_to: Vec<(Pid, String)>,
        est_kbps: Option<u32>,
    },
}

/// Commands to the media plane.
#[derive(Debug, Clone, PartialEq)]
pub enum MediaCmd {
    Offer {
        room: RoomId,
        pid: Pid,
        sdp: String,
        r#gen: u32,
        ice_restart: bool,
    },
    /// Participant is admitted to the call: forward media to and from them.
    Join {
        room: RoomId,
        pid: Pid,
    },
    /// Participant is no longer in the call (left, removed, call ended): stop forwarding.
    Leave {
        pid: Pid,
    },
    /// The session is over: close the transport.
    Drop {
        pid: Pid,
    },
    Layout {
        pid: Pid,
        tiles: Vec<Tile>,
    },
    /// From the participant's statistics report (every 5 s): frames decoded per second, and whether its
    /// camera sender is limited by CPU (the 1080p frame-rate guard, spec 9.4).
    Received {
        pid: Pid,
        fps: Option<f32>,
        cpu: bool,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub enum Input {
    Open {
        conn: ConnId,
    },
    Msg {
        conn: ConnId,
        msg: ClientMsg,
    },
    Bad {
        conn: ConnId,
        err: ParseError,
    },
    Closed {
        conn: ConnId,
    },
    Tick,
    Media(MediaEvent),
    /// Server shutdown: tell everyone to come back after `retry_ms`.
    Shutdown {
        retry_ms: u32,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub enum Output {
    Send {
        conn: ConnId,
        msg: ServerMsg,
    },
    Close {
        conn: ConnId,
    },
    Media(MediaCmd),
    /// One summary per ended call (spec 15).
    Summary(CallSummary),
    /// Countable events for metrics: `(name, label)`.
    Count(&'static str, &'static str),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Status {
    Green,
    Knocking,
    Admitted,
}

#[derive(Debug, Clone)]
struct Participant {
    pid: Pid,
    name: String,
    role: Role,
    conn: Option<ConnId>,
    status: Status,
    mic: bool,
    cam: bool,
    /// Shown as reconnecting to others (socket away for a while).
    away_shown: bool,
    /// Media health from the SFU.
    health: ConnState,
    away_since: Option<u64>,
    unload_at: Option<u64>,
    slots: Vec<SlotBinding>,
    stats: summary::Acc,
    /// Set once the participant was announced to the room in this call.
    joined_at: Option<u64>,
    reconnects: u32,
    /// The deck version the participant's page shows (from `hello`, deviation 27); empty if unknown.
    deck: String,
}

impl Participant {
    fn member(&self) -> Member {
        let conn = if self.away_shown { ConnState::Reconnecting } else { self.health };
        Member { pid: self.pid.clone(), name: self.name.clone(), role: self.role, mic: self.mic, cam: self.cam, conn }
    }

    fn summary(&self, now: Now) -> ParticipantSummary {
        self.stats.summary(&self.pid, self.role, self.joined_at.map(|j| now.mono_ms.saturating_sub(j)), self.reconnects)
    }
}

#[derive(Debug)]
struct Room {
    id: RoomId,
    call: Option<CallId>,
    call_started: u64,
    ended_calls: Vec<CallId>,
    rev: u64,
    presentation: Presentation,
    /// The offer price the host last set in this call (deviation 26); `None` until then.
    price: Option<Price>,
    /// The deck version the call is pinned to: the starting host's (deviation 27). `None` without a call.
    deck: Option<String>,
    /// The presenter's moved video places in this call, by slide (deviation 28). Cleared when it ends.
    places: BTreeMap<u32, Place>,
    members: BTreeMap<Pid, Participant>,
    last_activity: u64,
    empty_since: Option<u64>,
    hosts_away_since: Option<u64>,
    summaries: Vec<ParticipantSummary>,
}

#[derive(Debug)]
struct Conn {
    hello: Option<(RoomId, Pid)>,
    last_seen: u64,
    bad: u32,
    knocks: VecDeque<u64>,
}

pub struct Server {
    cfg: Config,
    keys: Keys,
    rooms: BTreeMap<RoomId, Room>,
    conns: BTreeMap<ConnId, Conn>,
    out: Vec<Output>,
}

impl Server {
    pub fn new(cfg: Config, keys: Keys) -> Self {
        Self { cfg, keys, rooms: BTreeMap::new(), conns: BTreeMap::new(), out: Vec::new() }
    }

    pub fn keys(&self) -> &Keys {
        &self.keys
    }

    pub fn room_count(&self) -> usize {
        self.rooms.len()
    }

    pub fn participant_count(&self) -> usize {
        self.rooms.values().map(|r| r.members.values().filter(|p| p.status == Status::Admitted).count()).sum()
    }

    /// `(exists, live, deck)` for `GET /api/rooms/:room`; `deck` is the live call's deck version.
    pub fn room_info(&self, room: &RoomId) -> (bool, bool, Option<String>) {
        let exists = self.keys.room_valid(room);
        let r = self.rooms.get(room).filter(|r| r.call.is_some());
        (exists, r.is_some(), r.and_then(|r| r.deck.clone()))
    }

    /// Issues a new room and its host token (`POST /api/rooms`).
    pub fn create_room(&self, now: Now, rng: &mut dyn Rng) -> (RoomId, String) {
        let room = self.keys.room_id(&Self::new_id(rng));
        let secs = now.wall_ms / 1000;
        let token = self.keys.sign(&TokenPayload {
            kind: TokenKind::Host,
            room: room.clone(),
            pid: None,
            role: Role::Host,
            call: None,
            admitted: false,
            iat: secs,
            exp: secs + HOST_TOKEN_SECS,
        });
        (room, token)
    }

    /// Verifies a host token (for rotating the room with `POST /api/rooms`).
    pub fn verify_host_token(&self, now: Now, token: &str) -> bool {
        self.keys.verify(token, now.wall_ms / 1000).is_ok_and(|p| p.kind == TokenKind::Host && p.role == Role::Host)
    }

    /// Verifies a session token for `GET /api/ice`.
    pub fn verify_session_token(&self, now: Now, token: &str) -> bool {
        self.keys.verify(token, now.wall_ms / 1000).is_ok()
    }

    pub fn handle(&mut self, now: Now, rng: &mut dyn Rng, input: Input) -> Vec<Output> {
        match input {
            Input::Open { conn } => {
                self.conns.insert(conn, Conn { hello: None, last_seen: now.mono_ms, bad: 0, knocks: VecDeque::new() });
            }
            Input::Msg { conn, msg } => {
                if let Some(c) = self.conns.get_mut(&conn) {
                    c.last_seen = now.mono_ms;
                    self.on_msg(now, rng, conn, msg);
                }
            }
            Input::Bad { conn, err: _ } => {
                if let Some(c) = self.conns.get_mut(&conn) {
                    c.last_seen = now.mono_ms;
                    c.bad += 1;
                    let bad = c.bad;
                    self.send(conn, ServerMsg::error(ErrorCode::BadMessage));
                    self.out.push(Output::Count("bad_messages", "parse"));
                    if bad > 20 {
                        self.out.push(Output::Close { conn });
                        self.on_closed(now, conn);
                    }
                }
            }
            Input::Closed { conn } => self.on_closed(now, conn),
            Input::Tick => self.tick(now),
            Input::Media(ev) => self.on_media(ev),
            Input::Shutdown { retry_ms } => {
                let conns: Vec<ConnId> = self.conns.keys().copied().collect();
                for c in conns {
                    self.send(c, ServerMsg::GoingAway { retry_ms });
                }
                let rooms: Vec<RoomId> = self.rooms.keys().cloned().collect();
                for r in rooms {
                    self.flush_summaries(now, &r, "shutdown");
                }
            }
        }
        std::mem::take(&mut self.out)
    }

    fn send(&mut self, conn: ConnId, msg: ServerMsg) {
        self.out.push(Output::Send { conn, msg });
    }

    fn fatal(&mut self, conn: ConnId, code: ErrorCode) {
        self.send(conn, ServerMsg::Error { code, fatal: true, retry_ms: None });
        self.out.push(Output::Count("errors", code.as_str()));
        self.out.push(Output::Close { conn });
        self.conns.remove(&conn);
    }

    fn nonfatal(&mut self, conn: ConnId, code: ErrorCode, retry_ms: Option<u32>) {
        self.send(conn, ServerMsg::Error { code, fatal: false, retry_ms });
        self.out.push(Output::Count("errors", code.as_str()));
    }

    fn session_token(&self, now: Now, room: &RoomId, p: &Participant, call: Option<&CallId>) -> String {
        let secs = now.wall_ms / 1000;
        self.keys.sign(&TokenPayload {
            kind: TokenKind::Session,
            room: room.clone(),
            pid: Some(p.pid.clone()),
            role: p.role,
            call: call.cloned(),
            admitted: p.status == Status::Admitted,
            iat: secs,
            exp: secs + SESSION_TOKEN_SECS,
        })
    }

    fn new_id(rng: &mut dyn Rng) -> [u8; 32] {
        let mut b = [0u8; 32];
        rng.fill(&mut b);
        b
    }

    fn hosts(&self, room_id: &RoomId) -> Vec<ConnId> {
        self.rooms
            .get(room_id)
            .map(|r| r.members.values().filter(|h| h.role == Role::Host).filter_map(|h| h.conn).collect())
            .unwrap_or_default()
    }

    fn host_online(&self, room: &RoomId) -> bool {
        !self.hosts(room).is_empty()
    }

    fn on_msg(&mut self, now: Now, rng: &mut dyn Rng, conn: ConnId, msg: ClientMsg) {
        if let ClientMsg::Hello { proto, room, name, token, build: _, caps: _, deck } = &msg {
            self.on_hello(now, rng, conn, *proto, room, name, token.as_deref(), deck);
            return;
        }
        if let ClientMsg::Ping { ts } = msg {
            self.send(conn, ServerMsg::Pong { ts, server_time: now.wall_ms });
            return;
        }
        let Some((room_id, pid)) = self.conns.get(&conn).and_then(|c| c.hello.clone()) else {
            self.nonfatal(conn, ErrorCode::BadMessage, None);
            return;
        };
        let media = self.cfg.media;
        let Some(room) = self.rooms.get_mut(&room_id) else { return };
        room.last_activity = now.mono_ms;
        let Some(me) = room.members.get_mut(&pid) else { return };
        if me.conn != Some(conn) {
            return;
        }
        let (role, status) = (me.role, me.status);
        match msg {
            ClientMsg::Hello { .. } | ClientMsg::Ping { .. } | ClientMsg::Candidate { .. } => {}
            ClientMsg::Knock => self.on_knock(now, rng, conn, &room_id, &pid),
            ClientMsg::Admit { pid: target } => {
                if role != Role::Host || status != Status::Admitted {
                    return self.nonfatal(conn, ErrorCode::Unauthorized, None);
                }
                self.admit(now, &room_id, &target);
            }
            ClientMsg::Deny { pid: target } => {
                if role != Role::Host {
                    return self.nonfatal(conn, ErrorCode::Unauthorized, None);
                }
                self.deny(now, &room_id, &target);
            }
            ClientMsg::Offer { sdp, r#gen, ice_restart } => {
                if media {
                    self.out.push(Output::Media(MediaCmd::Offer { room: room_id, pid, sdp, r#gen, ice_restart }));
                    if ice_restart {
                        self.out.push(Output::Count("ice_restarts", "client"));
                    }
                }
            }
            ClientMsg::Media { mic, cam } => {
                me.mic = mic;
                me.cam = cam;
                if me.status == Status::Admitted {
                    let m = me.member();
                    self.roster_delta(&room_id, vec![], vec![], vec![m]);
                }
            }
            ClientMsg::Name { name } => {
                if let Some(n) = clean_name(&name) {
                    me.name = n;
                    if me.status == Status::Admitted {
                        let m = me.member();
                        self.roster_delta(&room_id, vec![], vec![], vec![m]);
                    }
                }
            }
            ClientMsg::Layout { tiles } => {
                if media && status == Status::Admitted {
                    self.out.push(Output::Media(MediaCmd::Layout { pid, tiles }));
                }
            }
            ClientMsg::Present { slide, mode, how } => {
                if role != Role::Host || status != Status::Admitted {
                    return self.nonfatal(conn, ErrorCode::Unauthorized, None);
                }
                room.rev += 1;
                room.presentation = Presentation { slide, mode, how, at: now.wall_ms };
                let msg = ServerMsg::Presentation { rev: room.rev, slide, mode, how, at: now.wall_ms };
                self.broadcast(&room_id, msg);
            }
            ClientMsg::Stats { s } => {
                me.stats.add(&s);
                if media && status == Status::Admitted {
                    let cpu = s.qlr.as_deref() == Some("cpu");
                    self.out.push(Output::Media(MediaCmd::Received { pid, fps: s.fps_down, cpu }));
                }
            }
            ClientMsg::Sync { rev: _ } => {
                if status == Status::Admitted {
                    self.send_joined(now, &room_id, &pid);
                }
            }
            ClientMsg::Leave { reason } => {
                if reason == "unload" {
                    me.unload_at = Some(now.mono_ms + self.cfg.unload_grace_ms);
                } else {
                    self.remove(now, &room_id, &pid, "leave");
                    if let Some(c) = self.conns.get_mut(&conn) {
                        c.hello = None;
                    }
                }
            }
            ClientMsg::End => {
                if role != Role::Host {
                    return self.nonfatal(conn, ErrorCode::Unauthorized, None);
                }
                self.end_call(now, &room_id, Some(pid));
            }
            ClientMsg::Price { price } => {
                if role != Role::Host || status != Status::Admitted {
                    return self.nonfatal(conn, ErrorCode::Unauthorized, None);
                }
                if room.price == Some(price) {
                    return;
                }
                room.price = Some(price);
                self.broadcast(&room_id, ServerMsg::Price { price });
            }
            ClientMsg::Place { slide, at } => {
                // Bounds are checked by the parser. Whether the slide is a tight one is not known here (the
                // built-in deck lives in the web bundle), so any slide is accepted; the page sends only for
                // tight slides.
                if role != Role::Host || status != Status::Admitted {
                    return self.nonfatal(conn, ErrorCode::Unauthorized, None);
                }
                let before = match at {
                    Some(p) => room.places.insert(slide, p),
                    None => room.places.remove(&slide),
                };
                if before == at {
                    return;
                }
                self.broadcast_except(&room_id, &pid, ServerMsg::Place { slide, at });
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn on_hello(
        &mut self,
        now: Now,
        rng: &mut dyn Rng,
        conn: ConnId,
        proto: u32,
        room: &str,
        name: &str,
        token: Option<&str>,
        deck: &str,
    ) {
        if self.conns.get(&conn).is_some_and(|c| c.hello.is_some()) {
            return self.nonfatal(conn, ErrorCode::BadMessage, None);
        }
        if proto != PROTO_VERSION {
            return self.fatal(conn, ErrorCode::ProtoVersion);
        }
        let Some(room_id) = parse_room(room).filter(|r| self.keys.room_valid(r)) else {
            return self.fatal(conn, ErrorCode::RoomNotFound);
        };
        let claims = match token {
            None => None,
            Some(t) => match self.keys.verify(t, now.wall_ms / 1000) {
                Ok(p) if p.room == room_id => Some(p),
                _ => return self.fatal(conn, ErrorCode::Unauthorized),
            },
        };
        let (role, pid, admitted_call) = match &claims {
            None => (Role::Guest, Pid::from_random(&Self::new_id(rng)), None),
            Some(c) if c.kind == TokenKind::Host => (Role::Host, Pid::from_random(&Self::new_id(rng)), None),
            Some(c) => match c.pid.clone() {
                Some(pid) => (c.role, pid, if c.admitted { c.call.clone() } else { None }),
                None => return self.fatal(conn, ErrorCode::Unauthorized),
            },
        };
        let name = clean_name(name)
            .unwrap_or_else(|| if role == Role::Host { "Work and Travel Guide".into() } else { "Gast".into() });

        if !self.rooms.contains_key(&room_id) {
            if self.rooms.len() as u32 >= self.cfg.max_rooms {
                return self.fatal(conn, ErrorCode::ServerBusy);
            }
            self.rooms.insert(
                room_id.clone(),
                Room {
                    id: room_id.clone(),
                    call: None,
                    call_started: now.mono_ms,
                    ended_calls: vec![],
                    rev: 0,
                    presentation: Presentation::default(),
                    price: None,
                    deck: None,
                    places: BTreeMap::new(),
                    members: BTreeMap::new(),
                    last_activity: now.mono_ms,
                    empty_since: None,
                    hosts_away_since: None,
                    summaries: vec![],
                },
            );
            self.out.push(Output::Count("rooms_created", if claims.is_some() { "token" } else { "guest" }));
        }
        let (max_participants, max_waiting) = (self.cfg.max_participants, self.cfg.max_waiting);
        let Some(room) = self.rooms.get_mut(&room_id) else { return };
        room.last_activity = now.mono_ms;
        room.empty_since = None;

        // Resume into the call with an admitted session token?
        let mut resume = false;
        if let Some(call) = &admitted_call {
            if room.call.as_ref() == Some(call) {
                resume = true;
            } else if room.call.is_none() && !room.ended_calls.contains(call) {
                // The room re-forms from tokens after a server restart.
                room.call = Some(call.clone());
                room.call_started = now.mono_ms;
                room.hosts_away_since = None;
                resume = true;
                self.out.push(Output::Count("calls_reformed", "token"));
            } else {
                return self.fatal(conn, ErrorCode::CallEnded);
            }
        }

        let others_admitted =
            room.members.values().filter(|p| p.status == Status::Admitted && p.pid != pid).count() as u32;
        let others_waiting = room
            .members
            .values()
            .filter(|p| p.status != Status::Admitted && p.role == Role::Guest && p.pid != pid)
            .count() as u32;
        if resume && others_admitted >= max_participants {
            return self.fatal(conn, ErrorCode::RoomFull);
        }
        if !resume && role == Role::Guest && others_waiting >= max_waiting {
            return self.fatal(conn, ErrorCode::LobbyFull);
        }

        let was_present = room.members.contains_key(&pid);
        let p = room.members.entry(pid.clone()).or_insert_with(|| Participant {
            pid: pid.clone(),
            name: name.clone(),
            role,
            conn: None,
            status: Status::Green,
            mic: false,
            cam: false,
            away_shown: false,
            health: ConnState::Ok,
            away_since: None,
            unload_at: None,
            slots: vec![],
            stats: summary::Acc::default(),
            joined_at: None,
            reconnects: 0,
            deck: String::new(),
        });
        let old_conn = p.conn.filter(|c| *c != conn);
        if was_present {
            p.reconnects += 1;
        }
        p.conn = Some(conn);
        p.name = name;
        p.deck = deck.to_string();
        p.away_since = None;
        p.unload_at = None;
        if resume {
            p.status = Status::Admitted;
        } else if p.status == Status::Admitted && room.call.is_none() {
            p.status = Status::Green;
        }
        let was_away_shown = p.away_shown;
        p.away_shown = false;
        let announced = p.joined_at.is_some();
        if p.status == Status::Admitted {
            p.joined_at.get_or_insert(now.mono_ms);
        }
        let status = p.status;
        let snapshot = p.clone();
        let call = room.call.clone();
        if role == Role::Host {
            room.hosts_away_since = None;
            // A call re-formed after a server restart takes its deck back from the returning host.
            if room.call.is_some() && room.deck.is_none() && !deck.is_empty() {
                room.deck = Some(deck.to_string());
            }
        }

        if let Some(old) = old_conn {
            self.send(old, ServerMsg::Error { code: ErrorCode::DuplicateSession, fatal: true, retry_ms: None });
            self.out.push(Output::Count("errors", "duplicate_session"));
            self.out.push(Output::Close { conn: old });
            self.conns.remove(&old);
        }
        if let Some(c) = self.conns.get_mut(&conn) {
            c.hello = Some((room_id.clone(), pid.clone()));
        }
        let session = self.session_token(now, &room_id, &snapshot, call.as_ref());
        self.send(
            conn,
            ServerMsg::Welcome {
                pid: pid.clone(),
                session,
                role,
                ice_servers: vec![],
                server_time: now.wall_ms,
                limits: Limits { max_participants, media: self.cfg.media },
                room: room_id.clone(),
                epoch: self.cfg.epoch.clone(),
                features: vec!["price".into(), "place".into()],
            },
        );
        if was_present {
            self.out.push(Output::Count(
                "resumes",
                if resume || status == Status::Admitted { "admitted" } else { "waiting" },
            ));
        }

        if status == Status::Admitted {
            self.send_joined(now, &room_id, &pid);
            if self.cfg.media {
                self.out.push(Output::Media(MediaCmd::Join { room: room_id.clone(), pid: pid.clone() }));
            }
            let m = snapshot.member();
            if !announced {
                self.roster_delta(&room_id, vec![m], vec![], vec![]);
            } else if was_away_shown || old_conn.is_none() {
                self.roster_delta(&room_id, vec![], vec![], vec![m]);
            }
        }
        if role == Role::Host {
            self.host_came(&room_id);
        } else if status != Status::Admitted {
            let host_online = self.host_online(&room_id);
            self.send(conn, ServerMsg::Waiting { host_online });
            if status == Status::Knocking && host_online {
                self.notify_hosts_knock(&room_id, &pid);
            }
        }
    }

    /// A host connected: show pending knocks and tell waiting guests.
    fn host_came(&mut self, room_id: &RoomId) {
        let Some(room) = self.rooms.get(room_id) else { return };
        let waiting: Vec<ConnId> = room
            .members
            .values()
            .filter(|p| p.role == Role::Guest && p.status != Status::Admitted)
            .filter_map(|p| p.conn)
            .collect();
        let knocks: Vec<Pid> =
            room.members.values().filter(|p| p.status == Status::Knocking).map(|p| p.pid.clone()).collect();
        for c in waiting {
            self.send(c, ServerMsg::Waiting { host_online: true });
        }
        for k in knocks {
            self.notify_hosts_knock(room_id, &k);
        }
    }

    fn notify_hosts_knock(&mut self, room_id: &RoomId, pid: &Pid) {
        let Some(name) = self.rooms.get(room_id).and_then(|r| r.members.get(pid)).map(|p| p.name.clone()) else {
            return;
        };
        for h in self.hosts(room_id) {
            self.send(h, ServerMsg::Knock { pid: pid.clone(), name: name.clone() });
        }
    }

    fn notify_hosts_knock_gone(&mut self, room_id: &RoomId, pid: &Pid) {
        for h in self.hosts(room_id) {
            self.send(h, ServerMsg::KnockGone { pid: pid.clone() });
        }
    }

    fn on_knock(&mut self, now: Now, rng: &mut dyn Rng, conn: ConnId, room_id: &RoomId, pid: &Pid) {
        let limit = self.cfg.knocks_per_minute as usize;
        if let Some(c) = self.conns.get_mut(&conn) {
            while c.knocks.front().is_some_and(|t| now.mono_ms.saturating_sub(*t) > 60_000) {
                c.knocks.pop_front();
            }
            if c.knocks.len() >= limit {
                return self.nonfatal(conn, ErrorCode::RateLimited, Some(10_000));
            }
            c.knocks.push_back(now.mono_ms);
        }
        let max = self.cfg.max_participants;
        let Some(room) = self.rooms.get_mut(room_id) else { return };
        let Some(p) = room.members.get(pid) else { return };
        let (role, status) = (p.role, p.status);
        if status == Status::Admitted {
            self.send_joined(now, room_id, pid);
            return;
        }
        if role == Role::Host {
            let new_call = room.call.is_none();
            if new_call {
                // The call shows the deck the starting host's page shows, for everyone, to the end.
                room.deck = Some(p.deck.clone()).filter(|d| !d.is_empty());
                room.call = Some(CallId::from_random(&Self::new_id(rng)));
                room.call_started = now.mono_ms;
                room.presentation.at = now.wall_ms;
                self.out.push(Output::Count("calls_started", "host"));
            }
            self.admit_member(now, room_id, pid);
            if new_call {
                // Knocks that arrived while no call was running (or that the host tried to
                // admit just as the previous call ended) are shown again.
                self.host_came(room_id);
            }
            return;
        }
        let admitted = room.members.values().filter(|p| p.status == Status::Admitted).count() as u32;
        if admitted >= max {
            return self.nonfatal(conn, ErrorCode::RoomFull, Some(30_000));
        }
        if let Some(p) = room.members.get_mut(pid) {
            p.status = Status::Knocking;
        }
        let host_online = self.host_online(room_id);
        self.send(conn, ServerMsg::Waiting { host_online });
        if host_online {
            self.notify_hosts_knock(room_id, pid);
        }
        self.out.push(Output::Count("knocks", "guest"));
    }

    fn admit(&mut self, now: Now, room_id: &RoomId, target: &Pid) {
        let max = self.cfg.max_participants;
        let Some(room) = self.rooms.get(room_id) else { return };
        let Some(p) = room.members.get(target) else {
            self.notify_hosts_knock_gone(room_id, target);
            return;
        };
        if p.status == Status::Admitted || room.call.is_none() {
            return;
        }
        let admitted = room.members.values().filter(|p| p.status == Status::Admitted).count() as u32;
        if admitted >= max {
            if let Some(c) = p.conn {
                self.nonfatal(c, ErrorCode::RoomFull, Some(30_000));
            }
            return;
        }
        self.notify_hosts_knock_gone(room_id, target);
        self.admit_member(now, room_id, target);
        self.out.push(Output::Count("admissions", "host"));
    }

    fn admit_member(&mut self, now: Now, room_id: &RoomId, pid: &Pid) {
        let Some(room) = self.rooms.get_mut(room_id) else { return };
        let Some(p) = room.members.get_mut(pid) else { return };
        p.status = Status::Admitted;
        p.away_shown = false;
        p.joined_at = Some(now.mono_ms);
        let m = p.member();
        self.send_joined(now, room_id, pid);
        if self.cfg.media {
            self.out.push(Output::Media(MediaCmd::Join { room: room_id.clone(), pid: pid.clone() }));
        }
        self.roster_delta(room_id, vec![m], vec![], vec![]);
    }

    fn deny(&mut self, now: Now, room_id: &RoomId, target: &Pid) {
        let Some(room) = self.rooms.get_mut(room_id) else { return };
        let Some(p) = room.members.get(target) else { return };
        if p.status == Status::Admitted || p.role == Role::Host {
            return;
        }
        let conn = p.conn;
        room.members.remove(target);
        if room.members.is_empty() {
            room.empty_since = Some(now.mono_ms);
        }
        self.notify_hosts_knock_gone(room_id, target);
        if let Some(c) = conn {
            // Spec 8.6: deliver `denied`, then close. The guest can knock again with a new socket.
            self.send(c, ServerMsg::Denied);
            self.out.push(Output::Close { conn: c });
            self.conns.remove(&c);
        }
        self.out.push(Output::Media(MediaCmd::Drop { pid: target.clone() }));
        self.out.push(Output::Count("denials", "host"));
    }

    fn send_joined(&mut self, now: Now, room_id: &RoomId, pid: &Pid) {
        let Some(room) = self.rooms.get(room_id) else { return };
        let Some(p) = room.members.get(pid) else { return };
        let (Some(conn), Some(call)) = (p.conn, room.call.clone()) else { return };
        let roster: Vec<Member> =
            room.members.values().filter(|m| m.status == Status::Admitted).map(|m| m.member()).collect();
        let session = self.session_token(now, room_id, p, Some(&call));
        let msg = ServerMsg::Joined {
            rev: room.rev,
            call,
            roster,
            presentation: room.presentation,
            slots: p.slots.clone(),
            session,
            price: room.price,
            deck: room.deck.clone(),
            places: room.places.iter().map(|(slide, at)| SlidePlace { slide: *slide, at: *at }).collect(),
        };
        self.send(conn, msg);
    }

    fn roster_delta(&mut self, room_id: &RoomId, joined: Vec<Member>, left: Vec<Left>, updated: Vec<Member>) {
        let Some(room) = self.rooms.get_mut(room_id) else { return };
        room.rev += 1;
        let msg = ServerMsg::Roster { rev: room.rev, joined, left, updated };
        self.broadcast(room_id, msg);
    }

    /// Sends to every admitted participant with a socket except `skip`.
    fn broadcast_except(&mut self, room_id: &RoomId, skip: &Pid, msg: ServerMsg) {
        let Some(room) = self.rooms.get(room_id) else { return };
        let conns: Vec<ConnId> = room
            .members
            .values()
            .filter(|p| p.status == Status::Admitted && &p.pid != skip)
            .filter_map(|p| p.conn)
            .collect();
        for c in conns {
            self.send(c, msg.clone());
        }
    }

    /// Sends to every admitted participant with a socket.
    fn broadcast(&mut self, room_id: &RoomId, msg: ServerMsg) {
        let Some(room) = self.rooms.get(room_id) else { return };
        let conns: Vec<ConnId> =
            room.members.values().filter(|p| p.status == Status::Admitted).filter_map(|p| p.conn).collect();
        for c in conns {
            self.send(c, msg.clone());
        }
    }

    fn remove(&mut self, now: Now, room_id: &RoomId, pid: &Pid, reason: &str) {
        let Some(room) = self.rooms.get_mut(room_id) else { return };
        let Some(p) = room.members.remove(pid) else { return };
        if room.members.is_empty() {
            room.empty_since = Some(now.mono_ms);
        }
        if p.status == Status::Admitted {
            room.summaries.push(p.summary(now));
            self.out.push(Output::Media(MediaCmd::Leave { pid: pid.clone() }));
            self.roster_delta(room_id, vec![], vec![Left { pid: pid.clone(), reason: reason.into() }], vec![]);
        } else if p.status == Status::Knocking {
            self.notify_hosts_knock_gone(room_id, pid);
        }
        self.out.push(Output::Media(MediaCmd::Drop { pid: pid.clone() }));
    }

    fn end_call(&mut self, now: Now, room_id: &RoomId, by: Option<Pid>) {
        let Some(room) = self.rooms.get_mut(room_id) else { return };
        let Some(call) = room.call.take() else { return };
        room.ended_calls.push(call);
        if room.ended_calls.len() > 32 {
            room.ended_calls.remove(0);
        }
        room.rev += 1;
        room.presentation = Presentation::default();
        room.price = None;
        room.deck = None;
        room.places.clear();
        let mut sends = vec![];
        let mut guests = vec![];
        for p in room.members.values_mut().filter(|p| p.status == Status::Admitted) {
            room.summaries.push(p.summary(now));
            p.status = Status::Green;
            p.joined_at = None;
            p.slots.clear();
            p.stats = summary::Acc::default();
            if let Some(c) = p.conn {
                sends.push(c);
            }
            if p.role == Role::Guest {
                guests.push(p.pid.clone());
            }
            self.out.push(Output::Media(MediaCmd::Leave { pid: p.pid.clone() }));
        }
        for c in sends {
            self.out.push(Output::Send { conn: c, msg: ServerMsg::Ended { by: by.clone() } });
        }
        // Guests of the ended call leave the room; their sockets close after `ended`.
        for pid in guests {
            if let Some(p) = room.members.remove(&pid) {
                if let Some(c) = p.conn {
                    self.out.push(Output::Close { conn: c });
                    self.conns.remove(&c);
                }
                self.out.push(Output::Media(MediaCmd::Drop { pid }));
            }
        }
        if room.members.is_empty() {
            room.empty_since = Some(now.mono_ms);
        }
        self.out.push(Output::Count("calls_ended", if by.is_some() { "host" } else { "host_absent" }));
        self.flush_summaries(now, room_id, if by.is_some() { "ended" } else { "host_absent" });
    }

    fn flush_summaries(&mut self, now: Now, room_id: &RoomId, reason: &str) {
        let Some(room) = self.rooms.get_mut(room_id) else { return };
        let mut parts = std::mem::take(&mut room.summaries);
        if reason == "shutdown" || reason == "idle" {
            parts.extend(room.members.values().filter(|p| p.status == Status::Admitted).map(|p| p.summary(now)));
        }
        if parts.is_empty() {
            return;
        }
        let s = CallSummary {
            room: room.id.as_str()[..4].to_string(),
            duration_secs: now.mono_ms.saturating_sub(room.call_started) / 1000,
            ended_at: now.wall_ms / 1000,
            reason: reason.into(),
            participants: parts,
        };
        self.out.push(Output::Summary(s));
    }

    fn on_closed(&mut self, now: Now, conn: ConnId) {
        let Some(c) = self.conns.remove(&conn) else { return };
        let Some((room_id, pid)) = c.hello else { return };
        let Some(room) = self.rooms.get_mut(&room_id) else { return };
        let Some(p) = room.members.get_mut(&pid) else { return };
        if p.conn != Some(conn) {
            return;
        }
        p.conn = None;
        if p.status != Status::Admitted && p.role == Role::Guest {
            self.remove(now, &room_id, &pid, "gone");
        } else {
            p.away_since = Some(now.mono_ms);
        }
        if !self.host_online(&room_id) {
            let Some(room) = self.rooms.get_mut(&room_id) else { return };
            if room.call.is_some() && room.hosts_away_since.is_none() {
                room.hosts_away_since = Some(now.mono_ms);
            }
            let waiting: Vec<ConnId> = room
                .members
                .values()
                .filter(|p| p.role == Role::Guest && p.status != Status::Admitted)
                .filter_map(|p| p.conn)
                .collect();
            for w in waiting {
                self.send(w, ServerMsg::Waiting { host_online: false });
            }
        }
    }

    fn tick(&mut self, now: Now) {
        let silent: Vec<ConnId> = self
            .conns
            .iter()
            .filter(|(_, c)| now.mono_ms.saturating_sub(c.last_seen) > self.cfg.silence_ms)
            .map(|(id, _)| *id)
            .collect();
        for c in silent {
            self.out.push(Output::Close { conn: c });
            self.out.push(Output::Count("ws_timeouts", "silence"));
            self.on_closed(now, c);
        }

        let room_ids: Vec<RoomId> = self.rooms.keys().cloned().collect();
        for room_id in room_ids {
            let (mut mark, mut remove, mut unload) = (vec![], vec![], vec![]);
            let Some(room) = self.rooms.get_mut(&room_id) else { continue };
            for p in room.members.values_mut() {
                if p.unload_at.is_some_and(|at| now.mono_ms >= at) && p.role == Role::Guest {
                    unload.push(p.pid.clone());
                    continue;
                }
                let Some(away) = p.away_since else { continue };
                let gone = now.mono_ms.saturating_sub(away);
                if p.status == Status::Admitted && !p.away_shown && gone >= self.cfg.reconnecting_after_ms {
                    p.away_shown = true;
                    mark.push(p.pid.clone());
                }
                if p.role == Role::Guest && gone >= self.cfg.remove_after_ms {
                    remove.push(p.pid.clone());
                }
            }
            if room.call.is_some()
                && room.hosts_away_since.is_none()
                && !room.members.values().any(|p| p.role == Role::Host && p.conn.is_some())
            {
                // A re-formed call that no host has joined yet also counts as host-absent.
                room.hosts_away_since = Some(now.mono_ms);
            }
            for pid in mark {
                self.broadcast(&room_id, ServerMsg::Conn { pid, state: ConnState::Reconnecting });
            }
            for pid in unload {
                self.remove(now, &room_id, &pid, "leave");
            }
            for pid in remove {
                self.remove(now, &room_id, &pid, "timeout");
            }
            let host_absent = self.rooms.get(&room_id).is_some_and(|room| {
                room.call.is_some()
                    && !room.members.values().any(|p| p.role == Role::Host && p.conn.is_some())
                    && room.hosts_away_since.is_some_and(|t| now.mono_ms.saturating_sub(t) >= self.cfg.host_absent_ms)
            });
            if host_absent {
                self.end_call(now, &room_id, None);
            }
            let drop_room = self.rooms.get(&room_id).is_some_and(|r| {
                (r.members.is_empty()
                    && r.empty_since.is_some_and(|t| now.mono_ms.saturating_sub(t) >= self.cfg.empty_room_ms))
                    || now.mono_ms.saturating_sub(r.last_activity) >= self.cfg.idle_room_ms
            });
            if drop_room {
                self.flush_summaries(now, &room_id, "idle");
                if let Some(r) = self.rooms.remove(&room_id) {
                    for p in r.members.values() {
                        if let Some(c) = p.conn {
                            self.out.push(Output::Close { conn: c });
                            self.conns.remove(&c);
                        }
                        self.out.push(Output::Media(MediaCmd::Drop { pid: p.pid.clone() }));
                    }
                }
            }
        }
    }

    fn on_media(&mut self, ev: MediaEvent) {
        match ev {
            MediaEvent::Answer { pid, sdp, r#gen } => {
                if let Some((_, Some(c), _)) = self.locate(&pid) {
                    self.send(c, ServerMsg::Answer { sdp, r#gen });
                }
            }
            MediaEvent::Slots { pid, map } => {
                let Some((room_id, conn, rev)) = self.locate(&pid) else { return };
                if let Some(p) = self.rooms.get_mut(&room_id).and_then(|r| r.members.get_mut(&pid)) {
                    p.slots = map.clone();
                }
                if let Some(c) = conn {
                    self.send(c, ServerMsg::Slots { rev, map });
                }
            }
            MediaEvent::Speakers { room, list } => self.broadcast(&room, ServerMsg::Speakers { list }),
            MediaEvent::Publish { pid, layers, hd } => {
                if let Some((_, Some(c), _)) = self.locate(&pid) {
                    self.send(c, ServerMsg::Publish { layers, hd });
                }
            }
            MediaEvent::Health { pid, state } => {
                let Some((room_id, _, _)) = self.locate(&pid) else { return };
                let changed = self.rooms.get_mut(&room_id).and_then(|r| r.members.get_mut(&pid)).is_some_and(|p| {
                    let changed = p.health != state;
                    p.health = state;
                    changed && p.status == Status::Admitted && !p.away_shown
                });
                if changed {
                    self.broadcast(&room_id, ServerMsg::Conn { pid, state });
                }
            }
            MediaEvent::Quality { pid, layer_to, est_kbps } => {
                let Some((room_id, _, _)) = self.locate(&pid) else { return };
                let Some(room) = self.rooms.get(&room_id) else { return };
                let Some(p) = room.members.get(&pid) else { return };
                let hosts: Vec<(Pid, ConnId)> = room
                    .members
                    .values()
                    .filter(|h| h.role == Role::Host && h.status == Status::Admitted)
                    .filter_map(|h| h.conn.map(|c| (h.pid.clone(), c)))
                    .collect();
                let last = p.stats.last.clone();
                for (hpid, hc) in hosts {
                    let layer = layer_to
                        .iter()
                        .find(|(to, _)| *to == hpid)
                        .map(|(_, l)| l.clone())
                        .unwrap_or_else(|| "-".into());
                    let row = QualityRow { pid: pid.clone(), s: last.clone(), layer, est: est_kbps };
                    self.send(hc, ServerMsg::Quality { list: vec![row] });
                }
            }
        }
    }

    fn locate(&self, pid: &Pid) -> Option<(RoomId, Option<ConnId>, u64)> {
        self.rooms.values().find_map(|r| r.members.get(pid).map(|p| (r.id.clone(), p.conn, r.rev)))
    }

    /// Room of an admitted participant (used by the server to route media-plane events).
    pub fn room_of(&self, pid: &Pid) -> Option<RoomId> {
        self.locate(pid).map(|(r, _, _)| r)
    }

    /// Debug view for tests: `(rev, admitted pids, presentation, call)` of a room.
    pub fn debug_room(&self, room: &RoomId) -> Option<(u64, Vec<Pid>, Presentation, Option<CallId>)> {
        self.rooms.get(room).map(|r| {
            (
                r.rev,
                r.members.values().filter(|p| p.status == Status::Admitted).map(|p| p.pid.clone()).collect(),
                r.presentation,
                r.call.clone(),
            )
        })
    }

    /// Pids currently knocking in a room (for tests and invariants).
    pub fn debug_knocking(&self, room: &RoomId) -> Vec<Pid> {
        self.rooms
            .get(room)
            .map(|r| r.members.values().filter(|p| p.status == Status::Knocking).map(|p| p.pid.clone()).collect())
            .unwrap_or_default()
    }
}

#[cfg(test)]
mod tests;
