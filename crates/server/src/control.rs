//! The control actor: one task owns the room logic (`wtg-room`). WebSocket tasks and HTTP
//! handlers talk to it over a bounded channel; it never blocks on a client (spec 12.3).

use crate::relay::Relay;
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::{mpsc, oneshot};
use wtg_proto::{ClientMsg, ParseError, Pid, RoomId, ServerMsg};
use wtg_room::{CallSummary, ConnId, MediaCmd, MediaEvent, Now, Output, Server};

/// Frames queued for one WebSocket before the client counts as too slow and is dropped.
pub const CLIENT_QUEUE: usize = 256;
/// Requests queued for the actor.
pub const ACTOR_QUEUE: usize = 8192;

#[derive(Debug)]
pub enum Frame {
    Text(String),
    Close,
}

pub enum Req {
    Open {
        conn: ConnId,
        tx: mpsc::Sender<Frame>,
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
    /// Events from the SFU driver (attached in M2).
    #[allow(dead_code)]
    Media(MediaEvent),
    CreateRoom {
        reply: oneshot::Sender<(RoomId, String)>,
    },
    VerifyHost {
        token: String,
        reply: oneshot::Sender<bool>,
    },
    VerifySession {
        token: String,
        reply: oneshot::Sender<Option<Pid>>,
    },
    RoomInfo {
        room: RoomId,
        reply: oneshot::Sender<(bool, bool)>,
    },
    Shutdown {
        retry_ms: u32,
        reply: oneshot::Sender<()>,
    },
    /// Test hook: close the sockets of `pid` (all sockets if `None`) as if the network dropped them.
    #[cfg_attr(not(feature = "test-hooks"), allow(dead_code))]
    Kick {
        pid: Option<String>,
        reply: oneshot::Sender<usize>,
    },
}

/// Counters shared with `/healthz`.
#[derive(Default)]
pub struct Gauges {
    pub rooms: AtomicU64,
    pub participants: AtomicU64,
    pub sockets: AtomicU64,
}

pub struct OsRng;
impl wtg_room::Rng for OsRng {
    fn fill(&mut self, buf: &mut [u8]) {
        rand::fill(buf);
    }
}

pub fn now(start: Instant) -> Now {
    let wall_ms = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
    Now { mono_ms: start.elapsed().as_millis() as u64, wall_ms }
}

pub struct Actor {
    pub server: Server,
    pub started: Instant,
    pub conns: HashMap<ConnId, mpsc::Sender<Frame>>,
    pub gauges: Arc<Gauges>,
    pub relay: Arc<Relay>,
    /// Commands for the media plane (None while no SFU runs).
    pub media: Option<mpsc::Sender<MediaCmd>>,
    pub summary_dir: Option<std::path::PathBuf>,
    /// Participant behind each socket (from `welcome`), for test hooks and logs.
    pub conn_pid: HashMap<ConnId, String>,
}

impl Actor {
    pub async fn run(mut self, mut rx: mpsc::Receiver<Req>) {
        let mut tick = tokio::time::interval(Duration::from_secs(1));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                req = rx.recv() => {
                    let Some(req) = req else { break };
                    if self.req(req) {
                        break;
                    }
                }
                _ = tick.tick() => self.input(wtg_room::Input::Tick),
            }
        }
    }

    /// Handles one request; returns true when the actor should stop.
    fn req(&mut self, req: Req) -> bool {
        match req {
            Req::Open { conn, tx } => {
                self.conns.insert(conn, tx);
                self.input(wtg_room::Input::Open { conn });
            }
            Req::Msg { conn, msg } => self.input(wtg_room::Input::Msg { conn, msg }),
            Req::Bad { conn, err } => self.input(wtg_room::Input::Bad { conn, err }),
            Req::Closed { conn } => {
                self.conns.remove(&conn);
                self.conn_pid.remove(&conn);
                self.input(wtg_room::Input::Closed { conn });
            }
            Req::Media(ev) => self.input(wtg_room::Input::Media(ev)),
            Req::CreateRoom { reply } => {
                let r = self.server.create_room(now(self.started), &mut OsRng);
                metrics::counter!("wtg_rooms_issued_total").increment(1);
                let _ = reply.send(r);
            }
            Req::VerifyHost { token, reply } => {
                let _ = reply.send(self.server.verify_host_token(now(self.started), &token));
            }
            Req::VerifySession { token, reply } => {
                let n = now(self.started);
                let pid = self
                    .server
                    .keys()
                    .verify(&token, n.wall_ms / 1000)
                    .ok()
                    .filter(|p| p.kind == wtg_proto::TokenKind::Session)
                    .and_then(|p| p.pid);
                let _ = reply.send(pid);
            }
            Req::RoomInfo { room, reply } => {
                let _ = reply.send(self.server.room_info(&room));
            }
            Req::Kick { pid, reply } => {
                let victims: Vec<ConnId> = self
                    .conns
                    .keys()
                    .copied()
                    .filter(|c| pid.as_ref().is_none_or(|p| self.conn_pid.get(c) == Some(p)))
                    .collect();
                for c in &victims {
                    if let Some(tx) = self.conns.remove(c) {
                        let _ = tx.try_send(Frame::Close);
                    }
                    self.conn_pid.remove(c);
                    self.input(wtg_room::Input::Closed { conn: *c });
                }
                let _ = reply.send(victims.len());
            }
            Req::Shutdown { retry_ms, reply } => {
                self.input(wtg_room::Input::Shutdown { retry_ms });
                let _ = reply.send(());
                return true;
            }
        }
        false
    }

    fn input(&mut self, input: wtg_room::Input) {
        let outs = self.server.handle(now(self.started), &mut OsRng, input);
        for o in outs {
            self.output(o);
        }
        self.gauges.rooms.store(self.server.room_count() as u64, Ordering::Relaxed);
        self.gauges.participants.store(self.server.participant_count() as u64, Ordering::Relaxed);
    }

    fn output(&mut self, o: Output) {
        match o {
            Output::Send { conn, mut msg } => {
                if let ServerMsg::Welcome { pid, ice_servers, .. } = &mut msg {
                    *ice_servers = self.relay.ice_servers(pid.as_str());
                    self.conn_pid.insert(conn, pid.to_string());
                }
                let Some(tx) = self.conns.get(&conn) else { return };
                if tx.try_send(Frame::Text(msg.to_json())).is_err() {
                    // The client does not keep up (or is gone): drop it rather than queue.
                    metrics::counter!("wtg_slow_clients_total").increment(1);
                    tracing::info!(conn, "dropping slow websocket client");
                    let _ = tx.try_send(Frame::Close);
                    self.conns.remove(&conn);
                    self.conn_pid.remove(&conn);
                    self.input(wtg_room::Input::Closed { conn });
                }
            }
            Output::Close { conn } => {
                if let Some(tx) = self.conns.remove(&conn) {
                    let _ = tx.try_send(Frame::Close);
                }
            }
            Output::Media(cmd) => {
                if let Some(m) = &self.media
                    && m.try_send(cmd).is_err()
                {
                    metrics::counter!("wtg_media_queue_full_total").increment(1);
                }
            }
            Output::Summary(s) => self.summary(&s),
            Output::Count(name, label) => {
                metrics::counter!(format!("wtg_{name}_total"), "kind" => label).increment(1);
            }
        }
    }

    fn summary(&self, s: &CallSummary) {
        let line = serde_json::to_string(s).unwrap_or_default();
        tracing::info!(target: "wtg::summary", summary = %line, "call summary");
        if let Some(dir) = &self.summary_dir {
            let path = dir.join("summaries.jsonl");
            let res = std::fs::create_dir_all(dir).and_then(|_| {
                use std::io::Write;
                let mut f = std::fs::OpenOptions::new().create(true).append(true).open(&path)?;
                writeln!(f, "{line}")
            });
            if let Err(e) = res {
                tracing::warn!(error = %e, "cannot write call summary");
            }
        }
    }
}

static NEXT_CONN: AtomicU64 = AtomicU64::new(1);

pub fn next_conn() -> ConnId {
    NEXT_CONN.fetch_add(1, Ordering::Relaxed)
}
