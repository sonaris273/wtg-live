//! Deterministic simulation of the control plane (spec 17): N client engines (`wtg-core`)
//! against the room logic (`wtg-room`) over a simulated network with random delays,
//! dropped connections, offline periods, page reloads and server restarts.
//!
//! After the fault phase the network is healed and the users keep acting normally for a while;
//! then the invariants are checked:
//! - everyone in the call converges on the server's roster, revision and presentation;
//! - nobody is stuck connecting or knocking while the host is in the call;
//! - no admitted guest knocks again while its call is live;
//! - no page ends in a failure state without a reason that the scenario allows.
#![cfg_attr(test, allow(clippy::unwrap_used, clippy::expect_used, clippy::panic))]

use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet, BinaryHeap, HashMap};
use wtg_core::{Command, Engine, Input, Phase};
use wtg_proto::{How, Keys, Mode, Pid, RoomId, parse_client};
use wtg_room::{Config, ConnId, Now, Output, Server};

/// Small deterministic PRNG (SplitMix64).
#[derive(Debug, Clone)]
pub struct Rng(u64);

impl Rng {
    pub fn new(seed: u64) -> Self {
        Rng(seed ^ 0x5DEE_CE66_D1CE_4E5B)
    }
    pub fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    /// Uniform in `[lo, hi)`.
    pub fn range(&mut self, lo: u64, hi: u64) -> u64 {
        if hi <= lo { lo } else { lo + self.next_u64() % (hi - lo) }
    }
    pub fn chance(&mut self, p: f64) -> bool {
        (self.next_u64() >> 11) as f64 / (1u64 << 53) as f64 <= p
    }
}

impl wtg_room::Rng for Rng {
    fn fill(&mut self, buf: &mut [u8]) {
        for b in buf.iter_mut() {
            *b = self.next_u64() as u8;
        }
    }
}

#[derive(Debug, Clone)]
pub struct SimConfig {
    pub seed: u64,
    pub guests: usize,
    /// Duration of the phase with faults and random user actions (ms).
    pub chaos_ms: u64,
    /// Calm phase afterwards, before the invariants are checked (ms).
    pub calm_ms: u64,
    pub faults: bool,
}

impl SimConfig {
    pub fn seeded(seed: u64) -> Self {
        let mut r = Rng::new(seed);
        SimConfig {
            seed,
            guests: r.range(1, 6) as usize,
            chaos_ms: r.range(20_000, 90_000),
            calm_ms: 100_000,
            faults: true,
        }
    }
}

#[derive(Debug, Default, Clone)]
pub struct SimStats {
    pub events: u64,
    pub messages: u64,
    pub conn_drops: u64,
    pub restarts: u64,
    pub reloads: u64,
    pub denials: u64,
    pub ends: u64,
    pub admitted: usize,
}

#[derive(Debug)]
enum Ev {
    ClientTimer {
        c: usize,
        page: u32,
        id: String,
        generation: u64,
    },
    /// The socket of client `c` reaches the server (or is refused).
    Connect {
        c: usize,
        conn: ConnId,
    },
    ToServer {
        conn: ConnId,
        text: String,
    },
    ToClient {
        c: usize,
        conn: ConnId,
        text: String,
    },
    /// The client side of `conn` sees the socket close.
    ClientClosed {
        c: usize,
        conn: ConnId,
    },
    /// The server side of `conn` sees the socket close.
    ServerClosed {
        conn: ConnId,
        epoch: u32,
    },
    ServerTick,
    ServerUp,
    UserAct {
        c: usize,
    },
    Fault,
}

struct Client {
    host: bool,
    engine: Engine,
    page: u32,
    conn: Option<ConnId>,
    timers: HashMap<String, u64>,
    session: Option<String>,
    host_token: Option<String>,
    applied: Option<(u32, Mode)>,
    /// Host: local slide state.
    local: (u32, Mode),
    phase: Phase,
    notice: Option<String>,
    knocks: Vec<Pid>,
    pid: Option<Pid>,
    /// Call this guest was admitted to (by server state), for the double-knock invariant.
    admitted_call: Option<String>,
    offline_until: u64,
    /// The user wants to be in the call (keeps pressing the button).
    intent: bool,
}

pub struct Sim {
    cfg: SimConfig,
    rng: Rng,
    now: u64,
    seq: u64,
    queue: BinaryHeap<Reverse<(u64, u64)>>,
    events: HashMap<u64, Ev>,
    server: Server,
    keys: Keys,
    server_up: bool,
    epoch: u32,
    room: RoomId,
    /// conn → (client, server epoch)
    conns: HashMap<ConnId, (usize, u32)>,
    server_conns: BTreeSet<ConnId>,
    /// Connections whose network path is cut.
    cut: BTreeSet<ConnId>,
    next_conn: ConnId,
    /// Per-direction FIFO: last scheduled delivery time.
    fifo: HashMap<(ConnId, bool), u64>,
    clients: Vec<Client>,
    pub stats: SimStats,
    violations: Vec<String>,
    /// Print every frame and engine input (set `WTG_SIM_TRACE=<seed>`).
    trace: bool,
}

const WALL0: u64 = 1_780_000_000_000;
/// No user actions in the last part of the calm phase.
const QUIET_TAIL_MS: u64 = 20_000;

impl Sim {
    pub fn new(cfg: SimConfig) -> Self {
        let mut rng = Rng::new(cfg.seed);
        let mut secret = [0u8; 32];
        wtg_room::Rng::fill(&mut rng, &mut secret);
        let keys = Keys::new(secret);
        let server = Server::new(Self::room_cfg(1), keys.clone());
        let mut s = Sim {
            room: keys.room_id(&[0; 16]),
            cfg,
            rng,
            now: 0,
            seq: 0,
            queue: BinaryHeap::new(),
            events: HashMap::new(),
            server,
            keys,
            server_up: true,
            epoch: 1,
            conns: HashMap::new(),
            server_conns: BTreeSet::new(),
            cut: BTreeSet::new(),
            next_conn: 1,
            fifo: HashMap::new(),
            clients: vec![],
            stats: SimStats::default(),
            violations: vec![],
            trace: false,
        };
        s.trace = std::env::var("WTG_SIM_TRACE").ok().and_then(|v| v.parse::<u64>().ok()) == Some(s.cfg.seed);
        let mut r = s.rng.clone();
        let (room, host_token) = s.server.create_room(s.server_now(), &mut r);
        s.rng = r;
        s.room = room;
        let n = s.cfg.guests + 1;
        for i in 0..n {
            s.clients.push(Client {
                host: i == 0,
                engine: Engine::new(),
                page: 0,
                conn: None,
                timers: HashMap::new(),
                session: None,
                host_token: if i == 0 { Some(host_token.clone()) } else { None },
                applied: None,
                local: (0, Mode::Deck),
                phase: Phase::Idle,
                notice: None,
                knocks: vec![],
                pid: None,
                admitted_call: None,
                offline_until: 0,
                intent: true,
            });
        }
        s
    }

    fn room_cfg(epoch: u32) -> Config {
        Config { media: false, epoch: format!("e{epoch}"), ..Config::default() }
    }

    fn server_now(&self) -> Now {
        Now { mono_ms: self.now + u64::from(self.epoch) * 7, wall_ms: WALL0 + self.now }
    }

    fn at(&mut self, t: u64, ev: Ev) {
        self.seq += 1;
        self.queue.push(Reverse((t, self.seq)));
        self.events.insert(self.seq, ev);
    }

    fn latency(&mut self) -> u64 {
        if self.cfg.faults && self.in_chaos() && self.rng.chance(0.05) {
            self.rng.range(200, 3000)
        } else {
            self.rng.range(1, 60)
        }
    }

    fn in_chaos(&self) -> bool {
        self.now < self.cfg.chaos_ms
    }

    /// Schedules a frame on a connection, keeping per-direction order (TCP).
    fn deliver(&mut self, conn: ConnId, to_server: bool, ev: Ev) {
        let d = self.latency();
        let last = self.fifo.get(&(conn, to_server)).copied().unwrap_or(0);
        let t = (self.now + d).max(last);
        self.fifo.insert((conn, to_server), t);
        self.at(t, ev);
    }

    pub fn run(mut self) -> Result<SimStats, String> {
        // Host opens the page first or later; guests arrive at random times.
        for c in 0..self.clients.len() {
            let t = if c == 0 { self.rng.range(0, 5000) } else { self.rng.range(0, 20_000) };
            self.at(t, Ev::UserAct { c });
            self.init_page(c);
        }
        self.at(1000, Ev::ServerTick);
        if self.cfg.faults {
            let t = self.rng.range(1000, 5000);
            self.at(t, Ev::Fault);
        }
        let end = self.cfg.chaos_ms + self.cfg.calm_ms;
        while let Some(Reverse((t, id))) = self.queue.pop() {
            if t > end {
                break;
            }
            self.now = t;
            let Some(ev) = self.events.remove(&id) else { continue };
            self.stats.events += 1;
            if self.stats.events > 2_000_000 {
                return Err(format!("seed {}: event storm (livelock?)", self.cfg.seed));
            }
            self.event(ev);
            if !self.violations.is_empty() {
                break;
            }
        }
        self.check_end();
        if self.violations.is_empty() {
            Ok(self.stats)
        } else {
            Err(format!("seed {} ({} guests): {}", self.cfg.seed, self.cfg.guests, self.violations.join("; ")))
        }
    }

    fn init_page(&mut self, c: usize) {
        let seed = self.rng.next_u64() as u32;
        let cl = &mut self.clients[c];
        cl.engine = Engine::new();
        cl.page += 1;
        cl.timers.clear();
        cl.applied = None;
        cl.knocks.clear();
        let input = Input::Init {
            url: "ws://sim/ws".into(),
            room: self.room.to_string(),
            name: if cl.host { "Tim".into() } else { format!("Gast {c}") },
            host_token: cl.host_token.clone(),
            session_token: cl.session.clone(),
            build: "sim".into(),
            media: false,
            seed,
            red: false,
            simulcast: false,
            deck: String::new(),
        };
        self.feed(c, input);
        self.feed(c, Input::Connect);
    }

    fn feed(&mut self, c: usize, input: Input) {
        if self.trace {
            eprintln!("{:>7} c{c} <- {}", self.now, serde_json::to_string(&input).unwrap_or_default());
        }
        let now = self.now as f64;
        let cmds = self.clients[c].engine.handle(now, input);
        for cmd in cmds {
            self.command(c, cmd);
        }
    }

    fn command(&mut self, c: usize, cmd: Command) {
        if self.trace && !matches!(cmd, Command::View { .. }) {
            eprintln!("{:>7} c{c} -> {}", self.now, serde_json::to_string(&cmd).unwrap_or_default());
        }
        if self.trace
            && let Command::View { view } = &cmd
        {
            eprintln!(
                "{:>7} c{c} view {:?} pid {:?} knocks {:?} notice {:?}",
                self.now,
                view.phase,
                view.pid,
                view.knocks.len(),
                view.notice
            );
        }
        match cmd {
            Command::WsOpen { .. } => {
                let conn = self.next_conn;
                self.next_conn += 1;
                self.clients[c].conn = Some(conn);
                let d = self.latency();
                self.at(self.now + d, Ev::Connect { c, conn });
            }
            Command::WsSend { text } => {
                if let Some(conn) = self.clients[c].conn {
                    if !self.clients[c].host {
                        self.check_knock(c, &text);
                    }
                    self.stats.messages += 1;
                    self.deliver(conn, true, Ev::ToServer { conn, text });
                }
            }
            Command::WsClose => {
                if let Some(conn) = self.clients[c].conn.take() {
                    let epoch = self.conns.get(&conn).map(|x| x.1).unwrap_or(0);
                    self.deliver(conn, true, Ev::ServerClosed { conn, epoch });
                }
            }
            Command::SetTimer { id, ms } => {
                let cl = &mut self.clients[c];
                let g = cl.timers.entry(id.clone()).or_insert(0);
                *g += 1;
                let (generation, page) = (*g, cl.page);
                let t = self.now + ms.max(0.0).round() as u64;
                self.at(t, Ev::ClientTimer { c, page, id, generation });
            }
            Command::CancelTimer { id } => {
                *self.clients[c].timers.entry(id).or_insert(0) += 1;
            }
            Command::Store { key, value } => {
                let cl = &mut self.clients[c];
                if key == "session" {
                    cl.session = value;
                } else if key == "host" {
                    cl.host_token = value;
                }
            }
            Command::View { view } => {
                let cl = &mut self.clients[c];
                cl.phase = view.phase;
                cl.notice = view.notice.clone();
                cl.knocks = view.knocks.iter().map(|k| k.pid.clone()).collect();
                cl.pid = view.pid.clone();
            }
            Command::Present { slide, mode, .. } => {
                let cl = &mut self.clients[c];
                cl.applied = Some((slide, mode));
                if cl.host {
                    cl.local = (slide, mode);
                }
            }
            Command::Joined { .. } => {
                if !self.clients[c].host {
                    let call = self.server.debug_room(&self.room).and_then(|r| r.3).map(|c| c.to_string());
                    self.clients[c].admitted_call = call;
                }
            }
            Command::Reload => self.violations.push(format!("client {c} asked to reload")),
            _ => {}
        }
    }

    /// No admitted guest knocks twice while its call is live.
    fn check_knock(&mut self, c: usize, text: &str) {
        if !text.contains("\"t\":\"knock\"") {
            return;
        }
        let live = self.server.debug_room(&self.room).and_then(|r| r.3).map(|c| c.to_string());
        let cl = &self.clients[c];
        let still_member =
            cl.pid.as_ref().is_some_and(|p| self.server.debug_room(&self.room).is_some_and(|r| r.1.contains(p)));
        if cl.admitted_call.is_some() && cl.admitted_call == live && still_member {
            self.violations.push(format!("t={} client {c} knocked again while admitted to the live call", self.now));
        }
    }

    fn event(&mut self, ev: Ev) {
        match ev {
            Ev::ClientTimer { c, page, id, generation } => {
                let cl = &self.clients[c];
                if cl.page == page && cl.timers.get(&id) == Some(&generation) {
                    self.feed(c, Input::Timer { id });
                }
            }
            Ev::Connect { c, conn } => {
                if self.clients[c].conn != Some(conn) {
                    return;
                }
                if !self.server_up || self.now < self.clients[c].offline_until {
                    self.clients[c].conn = None;
                    self.feed(c, Input::WsClosed);
                    return;
                }
                self.conns.insert(conn, (c, self.epoch));
                self.server_conns.insert(conn);
                self.server_input(wtg_room::Input::Open { conn });
                self.feed(c, Input::WsOpened);
            }
            Ev::ToServer { conn, text } => {
                if !self.server_up || !self.server_conns.contains(&conn) || self.cut.contains(&conn) {
                    return;
                }
                let input = match parse_client(&text) {
                    Ok(msg) => wtg_room::Input::Msg { conn, msg },
                    Err(err) => wtg_room::Input::Bad { conn, err },
                };
                self.server_input(input);
            }
            Ev::ToClient { c, conn, text } => {
                if self.clients[c].conn == Some(conn) && !self.cut.contains(&conn) {
                    self.feed(c, Input::WsMessage { text });
                }
            }
            Ev::ClientClosed { c, conn } => {
                if self.clients[c].conn == Some(conn) {
                    self.clients[c].conn = None;
                    self.feed(c, Input::WsClosed);
                }
            }
            Ev::ServerClosed { conn, epoch } => {
                if self.server_up && epoch == self.epoch && self.server_conns.remove(&conn) {
                    self.server_input(wtg_room::Input::Closed { conn });
                }
            }
            Ev::ServerTick => {
                if self.server_up {
                    self.server_input(wtg_room::Input::Tick);
                }
                self.at(self.now + 1000, Ev::ServerTick);
            }
            Ev::ServerUp => {
                self.server_up = true;
            }
            Ev::UserAct { c } => {
                // Users stop acting shortly before the end so that the system can settle.
                if self.now + QUIET_TAIL_MS > self.cfg.chaos_ms + self.cfg.calm_ms {
                    return;
                }
                self.user(c);
                let d = self.rng.range(300, 2500);
                self.at(self.now + d, Ev::UserAct { c });
            }
            Ev::Fault => {
                if self.in_chaos() {
                    self.fault();
                    let d = self.rng.range(500, 6000);
                    self.at(self.now + d, Ev::Fault);
                }
            }
        }
    }

    fn server_input(&mut self, input: wtg_room::Input) {
        if self.trace {
            eprintln!("{:>7} server <- {input:?}", self.now);
        }
        let now = self.server_now();
        let mut rng = self.rng.clone();
        let outs = self.server.handle(now, &mut rng, input);
        self.rng = rng;
        for o in outs {
            match o {
                Output::Send { conn, msg } => {
                    if let Some(&(c, _)) = self.conns.get(&conn)
                        && self.server_conns.contains(&conn)
                    {
                        self.deliver(conn, false, Ev::ToClient { c, conn, text: msg.to_json() });
                    }
                }
                Output::Close { conn } => {
                    if self.server_conns.remove(&conn)
                        && let Some(&(c, _)) = self.conns.get(&conn)
                    {
                        self.deliver(conn, false, Ev::ClientClosed { c, conn });
                    }
                }
                _ => {}
            }
        }
    }

    /// What a person at each page does.
    fn user(&mut self, c: usize) {
        let chaos = self.in_chaos() && self.cfg.faults;
        let cl = &self.clients[c];
        let phase = cl.phase;
        if cl.host {
            match phase {
                Phase::GreenRoom if cl.intent => self.feed(c, Input::Knock),
                Phase::InCall => {
                    if let Some(k) = self.clients[c].knocks.first().cloned() {
                        // Deny a knock now and then (the guest may knock again).
                        if chaos && self.rng.chance(0.2) {
                            self.stats.denials += 1;
                            self.feed(c, Input::Deny { pid: k });
                        } else {
                            self.feed(c, Input::Admit { pid: k });
                        }
                    }
                    if self.rng.chance(0.5) {
                        let (slide, mode) = self.clients[c].local;
                        let (slide, mode) = match self.rng.range(0, 4) {
                            0 => (slide.saturating_sub(1), mode),
                            1 => (slide, if mode == Mode::Deck { Mode::F2f } else { Mode::Deck }),
                            _ => ((slide + 1) % 19, mode),
                        };
                        let how = if self.rng.chance(0.2) { How::Jump } else { How::Step };
                        self.clients[c].local = (slide, mode);
                        self.feed(c, Input::Present { slide, mode, how });
                    }
                    if chaos && self.rng.chance(0.01) {
                        self.stats.ends += 1;
                        self.feed(c, Input::Hangup);
                    }
                }
                Phase::Failed => self.feed(c, Input::Retry),
                _ => {}
            }
        } else {
            match phase {
                Phase::GreenRoom if cl.intent => {
                    // After a denial, the guest sometimes waits a while before knocking again.
                    if cl.notice.as_deref() == Some("denied") && self.rng.chance(0.5) {
                        return;
                    }
                    self.feed(c, Input::Knock);
                }
                Phase::Ended if cl.intent => {
                    if self.rng.chance(0.3) {
                        self.clients[c].admitted_call = None;
                        self.feed(c, Input::Retry);
                    }
                }
                Phase::InCall if chaos && self.rng.chance(0.004) => {
                    // A guest hangs up and later comes back through the link.
                    self.clients[c].admitted_call = None;
                    self.feed(c, Input::Hangup);
                }
                Phase::Failed => self.feed(c, Input::Retry),
                _ => {}
            }
        }
    }

    fn fault(&mut self) {
        let n = self.clients.len();
        let kind = self.rng.range(0, 100);
        if self.trace {
            eprintln!("{:>7} FAULT {kind}", self.now);
        }
        match kind {
            0..=34 => {
                // A connection drops (both sides notice at different times).
                let c = self.rng.range(0, n as u64) as usize;
                if let Some(conn) = self.clients[c].conn {
                    self.stats.conn_drops += 1;
                    let epoch = self.conns.get(&conn).map(|x| x.1).unwrap_or(0);
                    let d1 = self.rng.range(0, 3000);
                    let d2 = self.rng.range(0, 20_000);
                    self.at(self.now + d1, Ev::ClientClosed { c, conn });
                    // The server may only notice through silence (no close frame).
                    if self.rng.chance(0.7) {
                        self.at(self.now + d2, Ev::ServerClosed { conn, epoch });
                    }
                    // Messages in flight are lost with the connection.
                    self.server_conns_drop_later(conn);
                }
            }
            35..=54 => {
                // A page reload.
                let c = self.rng.range(0, n as u64) as usize;
                if self.clients[c].phase != Phase::Idle {
                    self.stats.reloads += 1;
                    self.feed(c, Input::Unload);
                    if let Some(conn) = self.clients[c].conn.take() {
                        let epoch = self.conns.get(&conn).map(|x| x.1).unwrap_or(0);
                        self.deliver(conn, true, Ev::ServerClosed { conn, epoch });
                    }
                    self.init_page(c);
                }
            }
            55..=69 => {
                // A client goes offline for up to 12 s.
                let c = self.rng.range(0, n as u64) as usize;
                let d = self.rng.range(1000, 12_000);
                self.clients[c].offline_until = self.now + d;
                if let Some(conn) = self.clients[c].conn {
                    self.at(self.now + 1, Ev::ClientClosed { c, conn });
                    self.server_conns_drop_later(conn);
                }
                self.at(self.now + d, Ev::UserAct { c });
            }
            70..=79 => self.restart_server(),
            _ => {
                // An online event or the tab coming back.
                let c = self.rng.range(0, n as u64) as usize;
                if self.rng.chance(0.5) {
                    self.feed(c, Input::Online);
                } else {
                    self.feed(c, Input::Visibility { visible: true });
                }
            }
        }
    }

    /// The network path of `conn` is cut: frames in flight and later frames are lost in both
    /// directions. The server learns about it through a close event or its silence timeout.
    fn server_conns_drop_later(&mut self, conn: ConnId) {
        self.cut.insert(conn);
    }

    fn restart_server(&mut self) {
        self.stats.restarts += 1;
        let graceful = self.rng.chance(0.6);
        if graceful && self.server_up {
            self.server_input(wtg_room::Input::Shutdown { retry_ms: 1500 });
        }
        // The process exits: every socket closes, the room state is gone.
        let conns: Vec<ConnId> = std::mem::take(&mut self.server_conns).into_iter().collect();
        for conn in conns {
            if let Some(&(c, _)) = self.conns.get(&conn) {
                self.deliver(conn, false, Ev::ClientClosed { c, conn });
            }
        }
        self.server_up = false;
        self.epoch += 1;
        self.server = Server::new(Self::room_cfg(self.epoch), self.keys.clone());
        let d = self.rng.range(200, 3000);
        self.at(self.now + d, Ev::ServerUp);
    }

    fn check_end(&mut self) {
        let Some((rev, members, pres, call)) = self.server.debug_room(&self.room) else {
            if self.clients.iter().any(|c| c.phase == Phase::InCall) {
                self.violations.push("clients in a call that the server does not know".into());
            }
            return;
        };
        let members: BTreeMap<String, ()> = members.iter().map(|p| (p.to_string(), ())).collect();
        self.stats.admitted = members.len();
        let host = &self.clients[0];
        let host_in_call = host.phase == Phase::InCall;
        let knocking = self.server.debug_knocking(&self.room);
        for (i, cl) in self.clients.iter().enumerate() {
            let who = if cl.host { "host".to_string() } else { format!("guest {i}") };
            match cl.phase {
                Phase::Connecting | Phase::Reconnecting | Phase::Idle => {
                    self.violations.push(format!("{who} stuck in {:?}", cl.phase));
                }
                Phase::Failed => self.violations.push(format!("{who} failed: {:?}", cl.notice)),
                Phase::Knocking if host_in_call => {
                    self.violations.push(format!("{who} still knocking (server knocking: {})", knocking.len()))
                }
                Phase::GreenRoom if cl.intent && host_in_call && !cl.host => {
                    self.violations.push(format!("{who} still in the green room ({:?})", cl.notice));
                }
                _ => {}
            }
            if cl.phase == Phase::InCall {
                let mine: BTreeMap<String, ()> = cl.engine.roster().iter().map(|m| (m.pid.to_string(), ())).collect();
                if mine != members {
                    self.violations.push(format!("{who} roster {:?} != server {:?}", mine.keys(), members.keys()));
                }
                if cl.engine.rev() != rev {
                    self.violations.push(format!("{who} rev {} != server {rev}", cl.engine.rev()));
                }
                if call.is_none() {
                    self.violations.push(format!("{who} in a call that ended"));
                }
                if !cl.host && cl.applied != Some((pres.slide, pres.mode)) {
                    self.violations.push(format!("{who} shows {:?}, server {:?}", cl.applied, (pres.slide, pres.mode)));
                }
                if cl.host && cl.local != (pres.slide, pres.mode) {
                    self.violations.push(format!("host shows {:?}, server {:?}", cl.local, (pres.slide, pres.mode)));
                }
                if let Some(p) = &cl.pid
                    && !members.contains_key(&p.to_string())
                {
                    self.violations.push(format!("{who} thinks it is in the call but is not a member"));
                }
            }
        }
        if host_in_call {
            for (i, cl) in self.clients.iter().enumerate().skip(1) {
                if cl.intent && cl.phase != Phase::InCall && cl.phase != Phase::Ended {
                    self.violations.push(format!("guest {i} wants in but is {:?}", cl.phase));
                }
            }
        }
    }
}

/// Runs one seeded simulation.
pub fn run_seed(seed: u64) -> Result<SimStats, String> {
    Sim::new(SimConfig::seeded(seed)).run()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn calm_run_converges() {
        let cfg = SimConfig { seed: 1, guests: 3, chaos_ms: 30_000, calm_ms: 60_000, faults: false };
        let s = Sim::new(cfg).run().unwrap();
        assert_eq!(s.admitted, 4);
    }

    #[test]
    fn seeded_runs_hold_invariants() {
        let n: u64 = std::env::var("WTG_SIM_RUNS").ok().and_then(|v| v.parse().ok()).unwrap_or(300);
        let mut failures = vec![];
        for seed in 0..n {
            if let Err(e) = run_seed(seed) {
                failures.push(e);
            }
        }
        assert!(failures.is_empty(), "{} of {n} runs failed:\n{}", failures.len(), failures.join("\n"));
    }

    #[test]
    fn runs_are_deterministic() {
        let a = run_seed(42).map(|s| (s.events, s.messages));
        let b = run_seed(42).map(|s| (s.events, s.messages));
        assert_eq!(a, b);
    }
}
