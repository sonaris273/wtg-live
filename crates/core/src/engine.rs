//! The session state machine. See `lib.rs` for the boundary types.

use crate::quality::Controller;
use crate::*;
use wtg_proto::{ClientMsg, ConnState, ErrorCode, INITIAL_SLOTS, MAX_SLOTS, PROTO_VERSION, ServerMsg};

#[derive(Debug, Clone)]
struct Cfg {
    url: String,
    room: String,
    name: String,
    build: String,
    media: bool,
    red: bool,
    simulcast: bool,
    deck: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Ws {
    Closed,
    Opening,
    /// Open, `hello` sent, waiting for `welcome`.
    Open,
    Welcomed,
}

#[derive(Debug, Clone)]
struct PendingOffer {
    r#gen: u32,
    ice_restart: bool,
    sdp: Option<String>,
}

/// Timer ids.
const T_RECONNECT: &str = "reconnect";
const T_PING: &str = "ping";
const T_QUIET_WS: &str = "quiet_ws";
const T_QUIET_MEDIA: &str = "quiet_media";
const T_ICE_WAIT: &str = "ice_wait";
const T_ICE_RESTART: &str = "ice_restart";
const T_GIVE_UP: &str = "give_up";
const T_STATS: &str = "stats";

/// Negotiation failures in a row before the media transport is given up.
const MAX_REBUILDS: u32 = 3;

pub struct Engine {
    cfg: Option<Cfg>,
    rng: u64,
    now: f64,
    out: Vec<Command>,
    last_view: Option<View>,

    phase: Phase,
    role: Option<Role>,
    pid: Option<Pid>,
    roster: Vec<Member>,
    knocks: Vec<KnockCard>,
    host_online: bool,
    notice: Option<String>,
    wants_call: bool,
    joined_once: bool,
    /// Holds a `joined` snapshot that is current (in the call).
    admitted: bool,
    rev: u64,
    sync_sent_for: Option<u64>,
    /// Host: the local presentation (source of truth).
    presentation: Option<(u32, Mode, How)>,
    /// Host: the local offer price (source of truth; the inputs behind it stay in the page).
    price: Option<wtg_proto::Price>,
    /// The server understands `price` (`welcome.features`).
    server_price: bool,
    /// The server understands `place` (`welcome.features`, deviation 28).
    server_place: bool,
    mic: bool,
    cam: bool,
    layout: Option<Vec<Tile>>,

    ws: Ws,
    ws_attempts: u32,
    ws_down_since: Option<f64>,
    going_away: bool,
    last_rx: f64,
    /// No automatic reconnect (terminal error or the call ended for a guest).
    terminal: bool,
    session_token: Option<String>,
    host_token: Option<String>,
    used_session: bool,
    epoch: Option<String>,

    ice_servers: Vec<IceServer>,
    server_media: bool,
    pc: bool,
    media: MediaPhase,
    r#gen: u32,
    pending: Option<PendingOffer>,
    renegotiate: bool,
    slots: u32,
    restarting: bool,
    restart_fails: u32,
    rebuilds: u32,
    media_down_since: Option<f64>,
    media_failed: bool,
    rebuild_on_welcome: bool,
    video_paused: bool,

    quality: Controller,
    stats_running: bool,
    rtt: Option<f64>,
    best_rtt: Option<f64>,
    clock_offset: Option<f64>,
}

impl Default for Engine {
    fn default() -> Self {
        Self::new()
    }
}

impl Engine {
    pub fn new() -> Self {
        Engine {
            cfg: None,
            rng: 0x9E37_79B9_7F4A_7C15,
            now: 0.0,
            out: vec![],
            last_view: None,
            phase: Phase::Idle,
            role: None,
            pid: None,
            roster: vec![],
            knocks: vec![],
            host_online: false,
            notice: None,
            wants_call: false,
            joined_once: false,
            admitted: false,
            rev: 0,
            sync_sent_for: None,
            presentation: None,
            price: None,
            server_price: false,
            server_place: false,
            mic: false,
            cam: false,
            layout: None,
            ws: Ws::Closed,
            ws_attempts: 0,
            ws_down_since: None,
            going_away: false,
            last_rx: 0.0,
            terminal: false,
            session_token: None,
            host_token: None,
            used_session: false,
            epoch: None,
            ice_servers: vec![],
            server_media: false,
            pc: false,
            media: MediaPhase::Off,
            r#gen: 0,
            pending: None,
            renegotiate: false,
            slots: INITIAL_SLOTS,
            restarting: false,
            restart_fails: 0,
            rebuilds: 0,
            media_down_since: None,
            media_failed: false,
            rebuild_on_welcome: false,
            video_paused: false,
            quality: Controller::default(),
            stats_running: false,
            rtt: None,
            best_rtt: None,
            clock_offset: None,
        }
    }

    /// JSON boundary used by the WASM build: one input in, an array of commands out.
    pub fn handle_json(&mut self, now: f64, input: &str) -> String {
        let cmds = match serde_json::from_str::<Input>(input) {
            Ok(i) => self.handle(now, i),
            Err(e) => vec![Command::Log { msg: format!("engine: bad input: {e}") }],
        };
        serde_json::to_string(&cmds).unwrap_or_else(|_| "[]".into())
    }

    pub fn phase(&self) -> Phase {
        self.phase
    }
    pub fn pid(&self) -> Option<&Pid> {
        self.pid.as_ref()
    }
    pub fn roster(&self) -> &[Member] {
        &self.roster
    }
    pub fn rev(&self) -> u64 {
        self.rev
    }
    pub fn view(&self) -> View {
        self.make_view()
    }

    pub fn handle(&mut self, now: f64, input: Input) -> Vec<Command> {
        self.now = now;
        self.input(input);
        let v = self.make_view();
        if self.last_view.as_ref() != Some(&v) {
            self.last_view = Some(v.clone());
            self.out.push(Command::View { view: v });
        }
        std::mem::take(&mut self.out)
    }

    // ---------------------------------------------------------------- helpers

    fn rand(&mut self) -> f64 {
        // xorshift64*
        let mut x = self.rng;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.rng = x;
        (x.wrapping_mul(0x2545_F491_4F6C_DD1D) >> 11) as f64 / (1u64 << 53) as f64
    }

    fn timer(&mut self, id: &str, ms: f64) {
        self.out.push(Command::SetTimer { id: id.into(), ms });
    }
    fn cancel(&mut self, id: &str) {
        self.out.push(Command::CancelTimer { id: id.into() });
    }
    fn log(&mut self, msg: String) {
        self.out.push(Command::Log { msg });
    }
    fn toast(&mut self, key: &str, name: Option<String>) {
        self.out.push(Command::Toast { key: key.into(), name });
    }

    fn send(&mut self, m: ClientMsg) -> bool {
        if self.ws != Ws::Welcomed && !matches!(m, ClientMsg::Hello { .. }) {
            return false;
        }
        self.out.push(Command::WsSend { text: m.to_json() });
        true
    }

    fn store_session(&mut self, tok: Option<String>) {
        if self.session_token != tok {
            self.session_token = tok.clone();
            self.out.push(Command::Store { key: "session".into(), value: tok });
        }
    }

    fn is_host(&self) -> bool {
        self.role == Some(Role::Host)
    }

    fn media_wanted(&self) -> bool {
        self.cfg.as_ref().is_some_and(|c| c.media) && self.server_media
    }

    /// Exponential backoff 0.25 → 8 s with ±25 % jitter (spec 12.2).
    pub fn backoff_ms(&mut self) -> f64 {
        let base = (BACKOFF_MIN_MS * 2f64.powi(self.ws_attempts.min(16) as i32)).min(BACKOFF_MAX_MS);
        let j = 0.75 + 0.5 * self.rand();
        (base * j).min(BACKOFF_MAX_MS)
    }

    fn make_view(&self) -> View {
        let now = self.now;
        let in_call = matches!(self.phase, Phase::InCall | Phase::Reconnecting);
        let ws_quiet = self.ws_down_since.is_some_and(|t| now - t >= QUIET_MS);
        let media_quiet = self.restarting && self.media_down_since.is_some_and(|t| now - t >= QUIET_MS);
        let host_away = in_call
            && !self.is_host()
            && !self.roster.iter().any(|m| m.role == Role::Host && m.conn != ConnState::Reconnecting);
        let banner = if self.media_failed && in_call {
            Some(Banner::Failed)
        } else if ws_quiet && self.going_away {
            Some(Banner::Reconnecting)
        } else if ws_quiet && !matches!(self.phase, Phase::Ended | Phase::Failed | Phase::Idle) {
            Some(Banner::Restoring)
        } else if media_quiet && in_call {
            Some(Banner::Reconnecting)
        } else if host_away {
            Some(Banner::HostAway)
        } else if in_call && self.pc && self.quality.uplink_paused() {
            Some(Banner::UplinkPaused)
        } else {
            None
        };
        View {
            phase: self.phase,
            role: self.role,
            pid: self.pid.clone(),
            roster: self.roster.clone(),
            knocks: self.knocks.clone(),
            host_online: self.host_online,
            banner,
            notice: self.notice.clone(),
            wants_call: self.wants_call,
            media: self.media,
            grade_up: self.quality.up.grade,
            grade_down: self.quality.down.grade,
            video_paused: self.video_paused,
            rtt: self.rtt,
            clock_offset: self.clock_offset,
        }
    }

    // ---------------------------------------------------------------- inputs

    fn input(&mut self, input: Input) {
        match input {
            Input::Init { url, room, name, host_token, session_token, build, media, seed, red, simulcast, deck } => {
                let deck = if wtg_proto::deck_id_ok(&deck) { deck } else { String::new() };
                self.cfg = Some(Cfg { url, room, name, build, media, red, simulcast, deck });
                self.host_token = host_token.filter(|t| !t.is_empty());
                self.session_token = session_token.filter(|t| !t.is_empty());
                self.rng = 0x9E37_79B9_7F4A_7C15 ^ (u64::from(seed) << 17 | u64::from(seed));
                if self.rng == 0 {
                    self.rng = 1;
                }
            }
            Input::Connect => {
                if self.phase == Phase::Idle {
                    self.phase = Phase::Connecting;
                }
                self.connect();
            }
            Input::Knock => self.knock(),
            Input::Admit { pid } => {
                if self.is_host() {
                    self.knocks.retain(|k| k.pid != pid);
                    self.send(ClientMsg::Admit { pid });
                }
            }
            Input::Deny { pid } => {
                if self.is_host() {
                    self.knocks.retain(|k| k.pid != pid);
                    self.send(ClientMsg::Deny { pid });
                }
            }
            Input::Present { slide, mode, how } => {
                if self.presentation == Some((slide, mode, how)) {
                    return;
                }
                self.presentation = Some((slide, mode, how));
                if self.is_host() && self.admitted {
                    self.send(ClientMsg::Present { slide, mode, how });
                }
            }
            Input::Price { price } => {
                if self.price == Some(price) {
                    return;
                }
                self.price = Some(price);
                if self.is_host() && self.admitted && self.server_price {
                    self.send(ClientMsg::Price { price });
                }
            }
            Input::Place { slide, at } => {
                if self.is_host() && self.admitted && self.server_place {
                    self.send(ClientMsg::Place { slide, at });
                }
            }
            Input::MediaState { mic, cam } => {
                self.mic = mic;
                self.cam = cam;
                self.send(ClientMsg::Media { mic, cam });
            }
            Input::Name { name } => {
                if let Some(c) = self.cfg.as_mut() {
                    c.name = name.clone();
                }
                self.send(ClientMsg::Name { name });
            }
            Input::Layout { tiles } => {
                if self.layout.as_ref() != Some(&tiles) {
                    self.layout = Some(tiles.clone());
                    if self.admitted {
                        self.send(ClientMsg::Layout { tiles });
                    }
                }
            }
            Input::Hangup => self.hangup(),
            Input::Unload => {
                self.send(ClientMsg::Leave { reason: "unload".into() });
            }
            Input::Retry => self.retry(),
            Input::WsOpened => self.ws_opened(),
            Input::WsMessage { text } => {
                if self.ws == Ws::Closed || self.ws == Ws::Opening {
                    return;
                }
                self.last_rx = self.now;
                match serde_json::from_str::<ServerMsg>(&text) {
                    Ok(m) => self.server(m),
                    Err(e) => self.log(format!("engine: unreadable server message: {e}")),
                }
            }
            Input::WsClosed => {
                if self.ws != Ws::Closed {
                    self.ws_lost();
                }
            }
            Input::Timer { id } => self.on_timer(&id),
            Input::Online => {
                if self.ws == Ws::Closed && !self.terminal && self.phase != Phase::Idle {
                    self.cancel(T_RECONNECT);
                    self.connect();
                }
                if self.pc && self.admitted && !self.media_failed {
                    // Network change: restart ICE at once (spec 12.2).
                    self.ice_restart();
                }
            }
            Input::Visibility { visible } => {
                if visible && self.ws == Ws::Closed && !self.terminal && self.phase != Phase::Idle {
                    self.cancel(T_RECONNECT);
                    self.connect();
                }
            }
            Input::OfferReady { r#gen, sdp } => {
                let Some(p) = self.pending.as_mut().filter(|p| p.r#gen == r#gen) else {
                    return self.log(format!("engine: stale offer gen {gen}"));
                };
                p.sdp = Some(sdp.clone());
                let ice_restart = p.ice_restart;
                self.send(ClientMsg::Offer { sdp, r#gen, ice_restart });
            }
            Input::NegotiationFailed { r#gen } => {
                if self.pending.as_ref().is_some_and(|p| p.r#gen == r#gen) || r#gen == self.r#gen {
                    self.pending = None;
                    self.rebuild_media();
                }
            }
            Input::PcState { state } => self.pc_state(&state),
            Input::Stats { mut s, local } => {
                if s.rtt.is_none() {
                    s.rtt = self.rtt.map(|r| r as f32);
                }
                let ch = self.quality.sample(&s, &local);
                if self.pc {
                    if let Some(p) = ch.params {
                        self.out.push(Command::PcSendParams { params: p });
                    }
                    if let Some(ms) = ch.jitter_target {
                        self.out.push(Command::PcJitterTarget { ms });
                    }
                }
            }
            Input::FirstAudio { ms } => self.quality.set_join_ms(ms),
        }
    }

    fn connect(&mut self) {
        if self.terminal || self.ws != Ws::Closed {
            return;
        }
        let Some(url) = self.cfg.as_ref().map(|c| c.url.clone()) else {
            return self.log("engine: connect before init".into());
        };
        self.ws = Ws::Opening;
        self.out.push(Command::WsOpen { url });
    }

    fn ws_opened(&mut self) {
        if self.ws != Ws::Opening {
            return;
        }
        let Some(c) = self.cfg.clone() else { return };
        self.ws = Ws::Open;
        self.last_rx = self.now;
        let token = self.session_token.clone().or_else(|| self.host_token.clone());
        self.used_session = self.session_token.is_some();
        self.send(ClientMsg::Hello {
            proto: PROTO_VERSION,
            room: c.room,
            name: c.name,
            token,
            build: c.build,
            caps: wtg_proto::Caps { media: c.media, red: c.red, simulcast: c.simulcast },
            deck: c.deck,
        });
        self.timer(T_PING, PING_MS);
    }

    /// The socket is gone (closed by the peer, silent, or closed by us). Schedules a reconnect.
    fn ws_lost(&mut self) {
        self.ws = Ws::Closed;
        self.cancel(T_PING);
        if self.terminal {
            return;
        }
        if self.phase == Phase::InCall {
            self.phase = Phase::Reconnecting;
        }
        if !self.admitted {
            // An unadmitted participant is dropped by the server with its socket: its media
            // transport goes with it.
            self.rebuild_on_welcome = self.pc;
        }
        if self.ws_down_since.is_none() {
            self.ws_down_since = Some(self.now);
            self.timer(T_QUIET_WS, QUIET_MS);
        }
        let d = self.backoff_ms();
        self.ws_attempts += 1;
        self.timer(T_RECONNECT, d);
    }

    /// Closes the socket on purpose and opens a new one at once (after `denied` or a cancelled knock).
    fn reopen(&mut self) {
        if self.ws != Ws::Closed {
            self.out.push(Command::WsClose);
            self.ws = Ws::Closed;
            self.cancel(T_PING);
        }
        self.rebuild_on_welcome = self.pc;
        self.connect();
    }

    fn knock(&mut self) {
        if self.phase == Phase::InCall || self.phase == Phase::Reconnecting {
            return;
        }
        if self.terminal {
            let retryable = (self.phase == Phase::Failed && self.notice.as_deref() != Some("proto_version"))
                || self.phase == Phase::Ended;
            if !retryable {
                return;
            }
            self.terminal = false;
        }
        self.wants_call = true;
        self.notice = None;
        if self.phase != Phase::Knocking {
            self.phase = Phase::Knocking;
        }
        if self.ws == Ws::Welcomed {
            self.send(ClientMsg::Knock);
        } else {
            self.connect();
        }
    }

    fn hangup(&mut self) {
        if self.is_host() {
            if self.admitted {
                self.send(ClientMsg::End);
            }
            self.wants_call = false;
            if self.phase == Phase::Knocking {
                self.phase = Phase::GreenRoom;
            }
            return;
        }
        if self.admitted || self.phase == Phase::Reconnecting {
            self.send(ClientMsg::Leave { reason: "leave".into() });
            self.leave_call(Phase::Ended, Some("left".into()));
            if self.ws != Ws::Closed {
                self.out.push(Command::WsClose);
                self.ws = Ws::Closed;
            }
            self.cancel(T_PING);
            self.cancel(T_RECONNECT);
            self.terminal = true;
            self.close_media();
        } else if self.wants_call {
            // Cancel a knock: the server forgets the guest with `leave`; continue on a new socket.
            self.wants_call = false;
            self.phase = Phase::GreenRoom;
            if self.ws == Ws::Welcomed {
                self.send(ClientMsg::Leave { reason: "leave".into() });
                self.reopen();
            }
        }
    }

    fn retry(&mut self) {
        if self.phase == Phase::Failed && self.notice.as_deref() == Some("proto_version") {
            self.out.push(Command::Reload);
            return;
        }
        if self.terminal && matches!(self.phase, Phase::Failed | Phase::Ended) {
            self.terminal = false;
            self.notice = None;
            self.phase = Phase::Connecting;
            self.ws_attempts = 0;
            self.connect();
            return;
        }
        if self.ws == Ws::Closed && !self.terminal {
            self.cancel(T_RECONNECT);
            self.connect();
        }
        if self.media_failed || (self.pc && self.media != MediaPhase::Connected) {
            self.media_failed = false;
            self.rebuilds = 0;
            self.media_down_since = Some(self.now);
            self.timer(T_GIVE_UP, MEDIA_GIVE_UP_MS);
            self.rebuild_media();
        }
    }

    /// Leaves the call state (roster, slots) and moves to `phase`.
    fn leave_call(&mut self, phase: Phase, notice: Option<String>) {
        self.admitted = false;
        self.wants_call = false;
        self.roster.clear();
        self.phase = phase;
        self.notice = notice;
        self.video_paused = false;
        self.stats_running = false;
        self.cancel(T_STATS);
        self.store_session(None);
    }

    fn fail(&mut self, code: &str) {
        self.terminal = true;
        self.admitted = false;
        self.roster.clear();
        self.phase = Phase::Failed;
        self.notice = Some(code.into());
        if self.ws != Ws::Closed {
            self.out.push(Command::WsClose);
            self.ws = Ws::Closed;
        }
        self.ws_down_since = None;
        self.cancel(T_PING);
        self.cancel(T_RECONNECT);
        self.close_media();
    }

    fn on_timer(&mut self, id: &str) {
        match id {
            T_RECONNECT => self.connect(),
            T_PING => {
                if self.ws == Ws::Open || self.ws == Ws::Welcomed {
                    if self.now - self.last_rx >= SILENCE_MS {
                        self.log("engine: server silent, reconnecting".into());
                        self.out.push(Command::WsClose);
                        self.ws_lost();
                        return;
                    }
                    if self.ws == Ws::Welcomed {
                        let ts = self.now;
                        self.send(ClientMsg::Ping { ts });
                    }
                    self.timer(T_PING, PING_MS);
                }
            }
            T_QUIET_WS | T_QUIET_MEDIA => {} // the view is recomputed with the new time
            T_ICE_WAIT => {
                if self.pc && self.media != MediaPhase::Connected && !self.restarting {
                    self.ice_restart();
                }
            }
            T_ICE_RESTART => {
                if self.pc && self.restarting && self.media != MediaPhase::Connected {
                    self.ice_restart();
                }
            }
            T_GIVE_UP => {
                if self.media_down_since.is_some_and(|t| self.now - t >= MEDIA_GIVE_UP_MS - 1.0) {
                    self.media_failed = true;
                    self.media = MediaPhase::Failed;
                }
            }
            T_STATS => {
                if !self.admitted {
                    self.stats_running = false;
                    return;
                }
                if let Some(s) = self.quality.take_report() {
                    self.send(ClientMsg::Stats { s });
                }
                self.timer(T_STATS, STATS_REPORT_MS);
            }
            _ => {}
        }
    }

    // ---------------------------------------------------------------- media transport

    fn create_media(&mut self) {
        let Some(c) = self.cfg.clone() else { return };
        self.out.push(Command::PcCreate { ice_servers: self.ice_servers.clone(), red: c.red, simulcast: c.simulcast });
        self.pc = true;
        self.media = MediaPhase::New;
        let params = self.quality.initial_params();
        self.out.push(Command::PcSendParams { params });
        self.out.push(Command::PcSendActive { active: self.admitted });
        self.new_offer(false);
    }

    fn close_media(&mut self) {
        if self.pc {
            self.out.push(Command::PcClose);
        }
        self.pc = false;
        self.media = MediaPhase::Off;
        self.pending = None;
        self.renegotiate = false;
        self.restarting = false;
        self.restart_fails = 0;
        self.media_down_since = None;
        self.cancel(T_ICE_WAIT);
        self.cancel(T_ICE_RESTART);
        self.cancel(T_GIVE_UP);
    }

    fn rebuild_media(&mut self) {
        if !self.media_wanted() {
            return;
        }
        self.rebuilds += 1;
        if self.rebuilds > MAX_REBUILDS {
            self.media_failed = true;
            self.media = MediaPhase::Failed;
            return self.log("engine: media transport given up after repeated failures".into());
        }
        let down = self.media_down_since;
        if self.pc {
            self.out.push(Command::PcClose);
        }
        self.pending = None;
        self.renegotiate = false;
        self.restart_fails = 0;
        self.create_media();
        self.restarting = true;
        self.media_down_since = down.or(Some(self.now));
    }

    fn new_offer(&mut self, ice_restart: bool) {
        self.r#gen += 1;
        self.pending = Some(PendingOffer { r#gen: self.r#gen, ice_restart, sdp: None });
        self.renegotiate = false;
        self.out.push(Command::PcOffer { r#gen: self.r#gen, ice_restart, slots: self.slots });
    }

    fn ice_restart(&mut self) {
        if !self.pc {
            return;
        }
        if self.restarting {
            self.restart_fails += 1;
            if self.restart_fails >= 2 {
                return self.rebuild_media();
            }
        }
        self.restarting = true;
        self.media = MediaPhase::Restarting;
        self.mark_media_down();
        self.new_offer(true);
        self.timer(T_ICE_RESTART, ICE_RESTART_TIMEOUT_MS);
    }

    fn mark_media_down(&mut self) {
        if self.media_down_since.is_none() {
            self.media_down_since = Some(self.now);
            self.timer(T_QUIET_MEDIA, QUIET_MS);
            self.timer(T_GIVE_UP, MEDIA_GIVE_UP_MS);
        }
    }

    fn pc_state(&mut self, state: &str) {
        if !self.pc {
            return;
        }
        match state {
            "connected" => {
                self.media = MediaPhase::Connected;
                self.restarting = false;
                self.restart_fails = 0;
                self.rebuilds = 0;
                self.media_down_since = None;
                self.media_failed = false;
                self.cancel(T_ICE_WAIT);
                self.cancel(T_ICE_RESTART);
                self.cancel(T_GIVE_UP);
            }
            "connecting" | "new" => {
                if self.media == MediaPhase::New {
                    self.media = MediaPhase::Connecting;
                }
            }
            "disconnected" => {
                if !self.restarting {
                    self.media = MediaPhase::Connecting;
                    self.mark_media_down();
                    self.timer(T_ICE_WAIT, ICE_WAIT_MS);
                }
            }
            "failed" => self.ice_restart(),
            _ => {}
        }
    }

    /// Adds receive slots when the roster would exceed them (spec 9.2). Slots are never removed.
    fn check_slots(&mut self) {
        let need = (self.roster.len().saturating_sub(1) as u32).min(MAX_SLOTS);
        if need > self.slots {
            self.slots = need;
            if self.pc {
                if self.pending.is_some() {
                    self.renegotiate = true;
                } else {
                    self.new_offer(false);
                }
            }
        }
    }

    // ---------------------------------------------------------------- server messages

    fn server(&mut self, m: ServerMsg) {
        match m {
            ServerMsg::Welcome {
                pid,
                session,
                role,
                ice_servers,
                server_time: _,
                limits,
                room: _,
                epoch,
                features,
            } => {
                self.server_price = features.iter().any(|f| f == "price");
                self.server_place = features.iter().any(|f| f == "place");
                self.on_welcome(pid, session, role, ice_servers, limits.media, epoch)
            }
            ServerMsg::Waiting { host_online } => {
                self.host_online = host_online;
                if self.phase == Phase::Reconnecting || self.phase == Phase::Connecting {
                    // The call we were in is gone (or we were never in one).
                    if self.admitted {
                        self.admitted = false;
                        self.roster.clear();
                    }
                    self.phase = if self.wants_call { Phase::Knocking } else { Phase::GreenRoom };
                }
            }
            ServerMsg::Knock { pid, name } => {
                if !self.knocks.iter().any(|k| k.pid == pid) {
                    self.knocks.push(KnockCard { pid, name });
                }
            }
            ServerMsg::KnockGone { pid } => self.knocks.retain(|k| k.pid != pid),
            ServerMsg::Denied => {
                self.wants_call = false;
                self.phase = Phase::GreenRoom;
                self.notice = Some("denied".into());
                // The server closes this socket; continue in the green room on a new one.
                self.reopen();
            }
            ServerMsg::Joined { rev, call: _, roster, presentation, slots, session, price, deck, places } => {
                self.on_joined(rev, roster, presentation, slots, session);
                self.out.push(Command::Places { list: places });
                // The call shows another deck version than this page (deviation 27): the shell reloads
                // (after the admitted session above is stored, so the page comes straight back in).
                let mine = self.cfg.as_ref().map(|c| c.deck.clone()).unwrap_or_default();
                if let Some(d) = deck.filter(|d| *d != mine && !mine.is_empty()) {
                    self.out.push(Command::Deck { deck: d });
                }
                if self.is_host() {
                    if let Some(mine) = self.price.filter(|p| Some(*p) != price && self.server_price) {
                        self.send(ClientMsg::Price { price: mine });
                    }
                } else {
                    self.out.push(Command::Price { price });
                }
            }
            ServerMsg::Price { price } => {
                if self.admitted && !self.is_host() {
                    self.out.push(Command::Price { price: Some(price) });
                }
            }
            ServerMsg::Place { slide, at } => {
                if self.admitted && !self.is_host() {
                    self.out.push(Command::Place { slide, at });
                }
            }
            ServerMsg::Roster { rev, joined, left, updated } => {
                if !self.accept_rev(rev) {
                    return;
                }
                let me = self.pid.clone();
                for m in joined {
                    if Some(&m.pid) != me.as_ref() && !self.roster.iter().any(|x| x.pid == m.pid) {
                        self.toast("joined", Some(m.name.clone()));
                    }
                    self.upsert(m);
                }
                for m in updated {
                    self.upsert(m);
                }
                for l in left {
                    if Some(&l.pid) == me.as_ref() {
                        // We were removed (timeout while away). Ask for a fresh snapshot.
                        self.send(ClientMsg::Sync { rev: self.rev });
                        continue;
                    }
                    if let Some(pos) = self.roster.iter().position(|x| x.pid == l.pid) {
                        let gone = self.roster.remove(pos);
                        let key = if l.reason == "leave" { "hungUp" } else { "gone" };
                        self.toast(key, Some(gone.name));
                    }
                }
                self.check_slots();
            }
            ServerMsg::Slots { rev: _, map } => {
                if self.admitted {
                    self.out.push(Command::Slots { map });
                }
            }
            ServerMsg::Answer { sdp, r#gen } => {
                if self.pending.as_ref().is_some_and(|p| p.r#gen == r#gen) {
                    self.pending = None;
                    self.out.push(Command::PcAnswer { sdp, r#gen });
                    if self.renegotiate {
                        self.new_offer(false);
                    }
                } else {
                    self.log(format!("engine: stale answer gen {gen}"));
                }
            }
            ServerMsg::Presentation { rev, slide, mode, how, at } => {
                if !self.accept_rev(rev) {
                    return;
                }
                if self.is_host() {
                    if self.presentation.is_none() {
                        self.presentation = Some((slide, mode, how));
                        self.out.push(Command::Present { slide, mode, how, at });
                    }
                } else {
                    self.out.push(Command::Present { slide, mode, how, at });
                }
            }
            ServerMsg::Speakers { list } => {
                if self.admitted {
                    self.out.push(Command::Speakers { list });
                }
            }
            ServerMsg::Publish { layers, hd } => {
                if self.pc {
                    self.out.push(Command::PcPublish { layers, hd });
                }
            }
            ServerMsg::Conn { pid, state } => {
                if Some(&pid) == self.pid.as_ref() {
                    self.video_paused = state == ConnState::Weak;
                }
                if let Some(m) = self.roster.iter_mut().find(|m| m.pid == pid) {
                    m.conn = state;
                }
            }
            ServerMsg::Error { code, fatal, retry_ms } => self.on_error(code, fatal, retry_ms),
            ServerMsg::GoingAway { retry_ms } => {
                self.going_away = true;
                if self.ws != Ws::Closed {
                    self.out.push(Command::WsClose);
                }
                self.ws = Ws::Closed;
                self.cancel(T_PING);
                if self.phase == Phase::InCall {
                    self.phase = Phase::Reconnecting;
                }
                if self.ws_down_since.is_none() {
                    self.ws_down_since = Some(self.now);
                    self.timer(T_QUIET_WS, QUIET_MS);
                }
                let d = f64::from(retry_ms) + 500.0 * self.rand();
                self.timer(T_RECONNECT, d);
            }
            ServerMsg::Ended { by: _ } => {
                if self.is_host() {
                    self.leave_call(Phase::GreenRoom, Some("ended".into()));
                    self.close_media();
                    if self.media_wanted() {
                        // Pre-warm again for the next call.
                        self.create_media();
                    }
                } else {
                    self.leave_call(Phase::Ended, Some("ended".into()));
                    self.terminal = true;
                    if self.ws != Ws::Closed {
                        self.out.push(Command::WsClose);
                        self.ws = Ws::Closed;
                    }
                    self.cancel(T_PING);
                    self.cancel(T_RECONNECT);
                    self.close_media();
                }
            }
            ServerMsg::Pong { ts, server_time } => {
                let rtt = self.now - ts;
                if rtt >= 0.0 && rtt.is_finite() {
                    self.rtt = Some(rtt.round());
                    // Keep the offset from the fastest round trips (least queueing error).
                    if self.best_rtt.is_none_or(|b| rtt <= b * 1.2 + 2.0) {
                        self.best_rtt = Some(self.best_rtt.map_or(rtt, |b| b.min(rtt)));
                        self.clock_offset = Some((server_time as f64 + rtt / 2.0 - self.now).round());
                    }
                }
            }
            ServerMsg::Quality { list } => {
                if self.is_host() {
                    self.out.push(Command::Quality { list });
                }
            }
        }
    }

    /// Revision bookkeeping (spec 8.4): returns whether a delta can be applied.
    fn accept_rev(&mut self, rev: u64) -> bool {
        if !self.admitted {
            return false;
        }
        if rev <= self.rev {
            return false;
        }
        if rev > self.rev + 1 {
            if self.sync_sent_for != Some(self.rev) {
                self.sync_sent_for = Some(self.rev);
                self.send(ClientMsg::Sync { rev: self.rev });
            }
            return false;
        }
        self.rev = rev;
        true
    }

    fn upsert(&mut self, m: Member) {
        if let Some(x) = self.roster.iter_mut().find(|x| x.pid == m.pid) {
            *x = m;
        } else {
            self.roster.push(m);
        }
    }

    fn on_welcome(
        &mut self,
        pid: Pid,
        session: String,
        role: Role,
        ice: Vec<IceServer>,
        server_media: bool,
        epoch: String,
    ) {
        if self.ws != Ws::Open {
            return;
        }
        self.ws = Ws::Welcomed;
        self.ws_attempts = 0;
        self.ws_down_since = None;
        self.cancel(T_QUIET_WS);
        self.cancel(T_RECONNECT);
        // The clock offset is needed early (synced slide video for late joiners, spec 13): measure it now
        // instead of at the first regular ping.
        if self.clock_offset.is_none() {
            let ts = self.now;
            self.send(ClientMsg::Ping { ts });
        }
        if self.pid.as_ref() != Some(&pid) && self.pid.is_some() {
            // A new identity (the old session was not accepted): nothing from before applies.
            self.admitted = false;
            self.roster.clear();
            self.rebuild_on_welcome = self.pc;
        }
        self.pid = Some(pid);
        self.role = Some(role);
        let resume = token_admitted(&session);
        self.store_session(Some(session));
        self.ice_servers = ice;
        self.server_media = server_media;
        if role == Role::Host {
            // The server re-sends every pending knock.
            self.knocks.clear();
        }
        if self.notice.as_deref().is_some_and(|n| n == "server_busy" || n == "internal") {
            self.notice = None;
        }
        let new_epoch = !epoch.is_empty() && self.epoch.as_ref().is_some_and(|e| *e != epoch);
        if !epoch.is_empty() {
            self.epoch = Some(epoch);
        }
        let rebuild = self.pc && (new_epoch || self.rebuild_on_welcome || (self.going_away && self.epoch.is_none()));
        self.going_away = false;
        self.rebuild_on_welcome = false;

        if !resume {
            if self.admitted {
                self.admitted = false;
                self.roster.clear();
            }
            self.phase = if self.wants_call { Phase::Knocking } else { Phase::GreenRoom };
            if self.wants_call {
                self.send(ClientMsg::Knock);
            }
        }
        self.send(ClientMsg::Media { mic: self.mic, cam: self.cam });
        if self.media_wanted() {
            if !self.pc {
                self.create_media();
            } else if rebuild {
                self.rebuilds = 0;
                self.rebuild_media();
            } else if let Some(p) = self.pending.clone() {
                // The offer may not have reached the server before the socket dropped.
                if let Some(sdp) = p.sdp {
                    self.send(ClientMsg::Offer { sdp, r#gen: p.r#gen, ice_restart: p.ice_restart });
                }
            }
        } else if self.pc {
            self.close_media();
        }
    }

    fn on_joined(
        &mut self,
        rev: u64,
        roster: Vec<Member>,
        p: wtg_proto::Presentation,
        slots: Vec<SlotBinding>,
        session: String,
    ) {
        let entering = !self.admitted || self.phase != Phase::InCall;
        let first = !self.joined_once;
        self.admitted = true;
        self.joined_once = true;
        self.wants_call = true;
        self.rev = rev;
        self.sync_sent_for = None;
        self.roster = roster;
        self.phase = Phase::InCall;
        self.notice = None;
        self.store_session(Some(session));
        if !self.is_host() {
            self.knocks.clear();
        }
        if entering {
            self.out.push(Command::Joined { first });
        }
        if self.is_host() {
            match self.presentation {
                Some((slide, mode, how)) => {
                    if (slide, mode, how) != (p.slide, p.mode, p.how) {
                        self.send(ClientMsg::Present { slide, mode, how });
                    }
                }
                None => {
                    self.presentation = Some((p.slide, p.mode, p.how));
                    self.out.push(Command::Present { slide: p.slide, mode: p.mode, how: How::Jump, at: p.at });
                }
            }
        } else {
            self.out.push(Command::Present { slide: p.slide, mode: p.mode, how: How::Jump, at: p.at });
        }
        self.out.push(Command::Slots { map: slots });
        if self.pc {
            self.out.push(Command::PcSendActive { active: true });
        }
        if let Some(tiles) = self.layout.clone() {
            self.send(ClientMsg::Layout { tiles });
        }
        if !self.stats_running {
            self.stats_running = true;
            self.timer(T_STATS, STATS_REPORT_MS);
        }
        self.check_slots();
    }

    fn on_error(&mut self, code: ErrorCode, fatal: bool, _retry_ms: Option<u32>) {
        self.log(format!("engine: server error {} (fatal {fatal})", code.as_str()));
        match code {
            ErrorCode::BadMessage => {}
            ErrorCode::RateLimited | ErrorCode::RoomFull | ErrorCode::LobbyFull | ErrorCode::Denied if !fatal => {
                self.notice = Some(code.as_str().into());
                if self.phase == Phase::Knocking {
                    self.phase = Phase::GreenRoom;
                    self.wants_call = false;
                }
            }
            ErrorCode::Unauthorized if !fatal => {}
            ErrorCode::Unauthorized => {
                if self.used_session {
                    // The session is not valid (expired, other room): continue without it.
                    self.store_session(None);
                    self.close_and_reconnect();
                } else {
                    self.host_token = None;
                    self.out.push(Command::Store { key: "host".into(), value: None });
                    self.fail("unauthorized");
                }
            }
            ErrorCode::CallEnded => {
                self.store_session(None);
                if self.is_host() || self.host_token.is_some() {
                    self.leave_call(Phase::Connecting, Some("call_ended".into()));
                    self.close_and_reconnect();
                } else {
                    self.leave_call(Phase::Ended, Some("call_ended".into()));
                    self.fail_keep_phase();
                }
            }
            ErrorCode::ServerBusy | ErrorCode::Internal => {
                self.notice = Some(code.as_str().into());
                if fatal {
                    self.close_and_reconnect();
                }
            }
            ErrorCode::RoomNotFound
            | ErrorCode::RoomFull
            | ErrorCode::LobbyFull
            | ErrorCode::Denied
            | ErrorCode::ProtoVersion
            | ErrorCode::DuplicateSession
            | ErrorCode::RateLimited => self.fail(code.as_str()),
        }
    }

    fn close_and_reconnect(&mut self) {
        if self.ws != Ws::Closed {
            self.out.push(Command::WsClose);
        }
        self.ws_lost();
    }

    /// Terminal without changing the phase set just before (used for `Ended`).
    fn fail_keep_phase(&mut self) {
        self.terminal = true;
        if self.ws != Ws::Closed {
            self.out.push(Command::WsClose);
            self.ws = Ws::Closed;
        }
        self.cancel(T_PING);
        self.cancel(T_RECONNECT);
        self.close_media();
    }
}

/// Reads the `admitted` claim of a session token without verifying it (the server verifies).
pub fn token_admitted(token: &str) -> bool {
    let Some(payload) = token.split('.').next() else { return false };
    let Some(bytes) = b64url_decode(payload) else { return false };
    serde_json::from_slice::<serde_json::Value>(&bytes)
        .ok()
        .and_then(|v| v.get("admitted").and_then(|a| a.as_bool()))
        .unwrap_or(false)
}

fn b64url_decode(s: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let mut acc: u32 = 0;
    let mut bits = 0u32;
    for c in s.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'-' => 62,
            b'_' => 63,
            b'=' => continue,
            _ => return None,
        };
        acc = (acc << 6) | u32::from(v);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    Some(out)
}
