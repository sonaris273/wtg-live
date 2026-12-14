//! The SFU logic (spec 9), sans-IO: one `str0m::Rtc` per participant, receive-slot binding, frame-level
//! forwarding with timestamp continuity per slot, keyframe coalescing and speaker detection.
//!
//! The driver (`wtg-server`) feeds packets, timeouts and control commands in and sends the transmits
//! out. Nothing here touches a socket or reads the clock.
#![cfg_attr(test, allow(clippy::unwrap_used, clippy::expect_used, clippy::panic))]

mod sdp;
#[cfg(test)]
mod tests;

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};

use str0m::crypto::CryptoProvider;
use str0m::media::{Frequency, KeyframeRequestKind, MediaData, MediaTime, Mid};
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc};
use wtg_proto::{Pid, RoomId, SlotBinding, Speaker};
use wtg_room::{MediaCmd, MediaEvent};

pub use sdp::OfferLayout;

/// Minimum distance between two keyframe requests to the same publisher (spec 9.4).
const KEYFRAME_COALESCE: Duration = Duration::from_millis(500);
/// Speaker updates at most this often (spec 8.4: at most 5 Hz).
const SPEAKERS_EVERY: Duration = Duration::from_millis(200);
/// A transport that has not connected (or lost ICE) for this long is dropped.
const DEAD_AFTER: Duration = Duration::from_secs(60);

#[derive(Debug, Clone)]
pub struct SfuConfig {
    /// Host candidates announced to clients (public address and UDP port of the shared socket).
    pub candidates: Vec<SocketAddr>,
}

/// A datagram to send.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Transmit {
    pub source: SocketAddr,
    pub destination: SocketAddr,
    pub data: Vec<u8>,
}

#[derive(Debug)]
pub enum Out {
    Transmit(Transmit),
    Event(MediaEvent),
}

/// Counters for metrics and tests.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Counters {
    pub packets_in: u64,
    pub unmatched_in: u64,
    pub frames_in: u64,
    pub frames_out: u64,
    pub keyframe_requests: u64,
    pub transports: u64,
    pub transports_dropped: u64,
}

#[derive(Debug, Default)]
struct Slot {
    audio: Option<Mid>,
    video: Option<Mid>,
    source: Option<Pid>,
    /// Video of a newly bound source is held back until its first keyframe.
    wait_keyframe: bool,
    audio_ts: Continuity,
    video_ts: Continuity,
}

/// Keeps the outgoing RTP timestamps of one m-line continuous across source changes (spec 9.2).
#[derive(Debug, Default)]
struct Continuity {
    source: Option<Pid>,
    offset: i64,
    last_out: Option<(u64, Instant)>,
}

impl Continuity {
    fn map(&mut self, source: &Pid, t: MediaTime, now: Instant) -> MediaTime {
        let freq = t.frequency();
        if self.source.as_ref() != Some(source) {
            self.source = Some(source.clone());
            self.offset = match self.last_out {
                // Continue from the last timestamp sent, advanced by the wall-clock gap.
                Some((last, at)) => {
                    let gap = now.saturating_duration_since(at).as_micros() as i64 * i64::from(freq.get()) / 1_000_000;
                    (last as i64).wrapping_add(gap.max(1)).wrapping_sub(t.numer() as i64)
                }
                None => 0,
            };
        }
        let out = (t.numer() as i64).wrapping_add(self.offset) as u64;
        self.last_out = Some((out, now));
        MediaTime::new(out, freq)
    }
}

struct Peer {
    room: RoomId,
    rtc: Rtc,
    fingerprint: String,
    audio_in: Option<Mid>,
    video_in: Option<Mid>,
    slots: Vec<Slot>,
    timeout: Instant,
    created: Instant,
    connected: bool,
    lost_since: Option<Instant>,
    last_keyframe_req: Option<Instant>,
    /// Smoothed audio level in dBov (-127..0) for speaker detection.
    level: f32,
    level_at: Option<Instant>,
}

/// Per-room speaker state for change detection.
#[derive(Default)]
struct RoomState {
    last_speakers: Vec<Speaker>,
    last_sent: Option<Instant>,
}

pub struct Sfu {
    cfg: SfuConfig,
    crypto: Arc<CryptoProvider>,
    peers: BTreeMap<Pid, Peer>,
    /// Admitted participants per room (from `Join`/`Leave`), also for those without a transport yet.
    admitted: BTreeMap<RoomId, BTreeSet<Pid>>,
    rooms: BTreeMap<RoomId, RoomState>,
    /// Last source address per participant: the fast path of the demultiplexer.
    by_addr: BTreeMap<SocketAddr, Pid>,
    out: VecDeque<Out>,
    pub counters: Counters,
}

enum Work {
    Forward(Pid, Box<MediaData>),
    Keyframe(Pid),
}

impl Sfu {
    pub fn new(cfg: SfuConfig, crypto: Arc<CryptoProvider>) -> Self {
        Self {
            cfg,
            crypto,
            peers: BTreeMap::new(),
            admitted: BTreeMap::new(),
            rooms: BTreeMap::new(),
            by_addr: BTreeMap::new(),
            out: VecDeque::new(),
            counters: Counters::default(),
        }
    }

    /// The next output, if any. Call until `None` after every `handle_*`.
    pub fn poll(&mut self) -> Option<Out> {
        self.out.pop_front()
    }

    /// Earliest time `handle_timeout` must be called.
    pub fn next_timeout(&self) -> Option<Instant> {
        self.peers.values().map(|p| p.timeout).min()
    }

    pub fn peer_count(&self) -> usize {
        self.peers.len()
    }

    /// A control-plane command.
    pub fn handle_cmd(&mut self, now: Instant, cmd: MediaCmd) {
        match cmd {
            MediaCmd::Offer { room, pid, sdp, r#gen, ice_restart: _ } => self.offer(now, room, pid, &sdp, r#gen),
            MediaCmd::Join { room, pid } => {
                self.admitted.entry(room.clone()).or_default().insert(pid.clone());
                self.rebind_room(now, &room);
                self.request_keyframe(now, &pid, true);
            }
            MediaCmd::Leave { pid } => {
                if let Some(room) = self.room_of_admitted(&pid) {
                    if let Some(set) = self.admitted.get_mut(&room) {
                        set.remove(&pid);
                    }
                    self.rebind_room(now, &room);
                }
            }
            MediaCmd::Drop { pid } => self.drop_peer(now, &pid),
            MediaCmd::Layout { .. } => {
                // Layer selection uses the tile sizes from M3 on (simulcast); single-layer video ignores them.
            }
        }
    }

    /// A datagram from the shared socket.
    pub fn handle_packet(&mut self, now: Instant, source: SocketAddr, destination: SocketAddr, data: &[u8]) {
        self.counters.packets_in += 1;
        let Ok(contents) = data.try_into() else {
            self.counters.unmatched_in += 1;
            return;
        };
        let input = Input::Receive(now, Receive { proto: Protocol::Udp, source, destination, contents });
        // Fast path: the address seen last for a participant; else ask every transport (STUN username).
        let pid = match self.by_addr.get(&source) {
            Some(pid) if self.peers.get(pid).is_some_and(|p| p.rtc.accepts(&input)) => Some(pid.clone()),
            _ => {
                let found = self.peers.iter().find(|(_, p)| p.rtc.accepts(&input)).map(|(pid, _)| pid.clone());
                if let Some(pid) = &found {
                    self.by_addr.insert(source, pid.clone());
                }
                found
            }
        };
        let Some(pid) = pid else {
            self.counters.unmatched_in += 1;
            return;
        };
        if let Some(p) = self.peers.get_mut(&pid)
            && let Err(e) = p.rtc.handle_input(input)
        {
            tracing::debug!(%pid, "rtc input error: {e}");
        }
        let mut work = VecDeque::new();
        self.drain(now, &pid, &mut work);
        self.run(now, work);
    }

    /// Timers: drives every transport whose deadline has passed, publishes speakers, drops dead peers.
    pub fn handle_timeout(&mut self, now: Instant) {
        let due: Vec<Pid> = self.peers.iter().filter(|(_, p)| p.timeout <= now).map(|(k, _)| k.clone()).collect();
        let mut work = VecDeque::new();
        for pid in due {
            if let Some(p) = self.peers.get_mut(&pid)
                && let Err(e) = p.rtc.handle_input(Input::Timeout(now))
            {
                tracing::debug!(%pid, "rtc timeout error: {e}");
            }
            self.drain(now, &pid, &mut work);
        }
        self.run(now, work);
        self.speakers(now);
        let dead: Vec<Pid> = self
            .peers
            .iter()
            .filter(|(_, p)| {
                !p.rtc.is_alive()
                    || p.lost_since.is_some_and(|t| now.saturating_duration_since(t) > DEAD_AFTER)
                    || (!p.connected && now.saturating_duration_since(p.created) > DEAD_AFTER)
            })
            .map(|(k, _)| k.clone())
            .collect();
        for pid in dead {
            tracing::info!(%pid, "media transport dropped (dead)");
            self.drop_transport(&pid);
        }
    }

    fn offer(&mut self, now: Instant, room: RoomId, pid: Pid, sdp: &str, r#gen: u32) {
        let Some(layout) = OfferLayout::parse(sdp) else {
            tracing::warn!(%pid, "unusable offer");
            return;
        };
        // A different DTLS fingerprint means a new peer connection on the client: new transport.
        let replace = self.peers.get(&pid).is_some_and(|p| p.fingerprint != layout.fingerprint || p.room != room);
        if replace {
            self.drop_transport(&pid);
        }
        if !self.peers.contains_key(&pid) {
            let mut rtc = Rtc::builder()
                .set_ice_lite(true)
                .set_crypto_provider(self.crypto.clone())
                .clear_codecs()
                .enable_opus(true, false)
                .enable_vp8(true)
                .build(now);
            for addr in &self.cfg.candidates {
                if let Ok(c) = Candidate::host(*addr, "udp") {
                    rtc.add_local_candidate(c);
                }
            }
            self.counters.transports += 1;
            self.peers.insert(
                pid.clone(),
                Peer {
                    room: room.clone(),
                    rtc,
                    fingerprint: layout.fingerprint.clone(),
                    audio_in: None,
                    video_in: None,
                    slots: vec![],
                    timeout: now,
                    created: now,
                    connected: false,
                    lost_since: None,
                    last_keyframe_req: None,
                    level: -127.0,
                    level_at: None,
                },
            );
        }
        let Some(p) = self.peers.get_mut(&pid) else { return };
        let offer = match str0m::change::SdpOffer::from_sdp_string(sdp) {
            Ok(o) => o,
            Err(e) => {
                tracing::warn!(%pid, "offer does not parse: {e}");
                return;
            }
        };
        let answer = match p.rtc.sdp_api().accept_offer(offer) {
            Ok(a) => a,
            Err(e) => {
                tracing::warn!(%pid, "offer rejected: {e}");
                return;
            }
        };
        // The m-line layout is fixed by the client (spec 9.2).
        p.audio_in = layout.audio_in;
        p.video_in = layout.video_in;
        for (i, (a, v)) in layout.slots.iter().enumerate() {
            if p.slots.len() <= i {
                p.slots.push(Slot::default());
            }
            if let Some(s) = p.slots.get_mut(i) {
                s.audio = *a;
                s.video = *v;
            }
        }
        let text = sdp::group_slots(&answer.to_sdp_string(), &layout);
        self.out.push_back(Out::Event(MediaEvent::Answer { pid: pid.clone(), sdp: text, r#gen }));
        let mut work = VecDeque::new();
        self.drain(now, &pid, &mut work);
        self.run(now, work);
        self.rebind(now, &pid);
    }

    /// Drains one transport after a mutation (str0m's single-mutation invariant).
    fn drain(&mut self, now: Instant, pid: &Pid, work: &mut VecDeque<Work>) {
        let Some(p) = self.peers.get_mut(pid) else { return };
        loop {
            match p.rtc.poll_output() {
                Ok(Output::Timeout(t)) => {
                    p.timeout = t;
                    break;
                }
                Ok(Output::Transmit(t)) => self.out.push_back(Out::Transmit(Transmit {
                    source: t.source,
                    destination: t.destination,
                    data: t.contents.to_vec(),
                })),
                Ok(Output::Event(e)) => match e {
                    Event::IceConnectionStateChange(s) => {
                        tracing::debug!(%pid, "ice {s:?}");
                        match s {
                            IceConnectionState::Disconnected => {
                                p.lost_since.get_or_insert(now);
                            }
                            IceConnectionState::Connected | IceConnectionState::Completed => p.lost_since = None,
                            _ => {}
                        }
                    }
                    Event::Connected => {
                        p.connected = true;
                        p.lost_since = None;
                        tracing::info!(%pid, "media transport connected");
                        work.push_back(Work::Keyframe(pid.clone()));
                    }
                    Event::MediaData(d) => {
                        self.counters.frames_in += 1;
                        if Some(d.mid) == p.audio_in
                            && let Some(db) = d.ext_vals.audio_level
                        {
                            // Fast attack, slow release.
                            let db = f32::from(db).clamp(-127.0, 0.0);
                            p.level = if db > p.level { 0.5 * p.level + 0.5 * db } else { 0.9 * p.level + 0.1 * db };
                            p.level_at = Some(now);
                        }
                        if Some(d.mid) == p.video_in && !d.contiguous {
                            work.push_back(Work::Keyframe(pid.clone()));
                        }
                        work.push_back(Work::Forward(pid.clone(), Box::new(d)));
                    }
                    Event::KeyframeRequest(r) => {
                        // A receiver asks for a keyframe on one of its slots: ask the source.
                        if let Some(src) =
                            p.slots.iter().find(|s| s.video == Some(r.mid)).and_then(|s| s.source.clone())
                        {
                            work.push_back(Work::Keyframe(src));
                        }
                    }
                    _ => {}
                },
                Err(e) => {
                    tracing::debug!(%pid, "rtc poll error: {e}");
                    p.rtc.disconnect();
                    break;
                }
            }
        }
    }

    fn run(&mut self, now: Instant, mut work: VecDeque<Work>) {
        while let Some(w) = work.pop_front() {
            match w {
                Work::Forward(src, d) => self.forward(now, &src, &d, &mut work),
                Work::Keyframe(src) => self.request_keyframe(now, &src, false),
            }
        }
    }

    /// Sends one frame of `src` to every admitted receiver that has `src` on a slot.
    fn forward(&mut self, now: Instant, src: &Pid, d: &MediaData, work: &mut VecDeque<Work>) {
        let Some(sp) = self.peers.get(src) else { return };
        let is_audio = Some(d.mid) == sp.audio_in;
        let is_video = Some(d.mid) == sp.video_in;
        if !is_audio && !is_video {
            return;
        }
        let room = sp.room.clone();
        if !self.is_admitted(&room, src) {
            return;
        }
        let receivers: Vec<Pid> = self
            .peers
            .iter()
            .filter(|(k, p)| *k != src && p.room == room && p.connected)
            .filter(|(_, p)| p.slots.iter().any(|s| s.source.as_ref() == Some(src)))
            .map(|(k, _)| k.clone())
            .collect();
        let keyframe = is_video && d.is_keyframe();
        for r in receivers {
            if !self.is_admitted(&room, &r) {
                continue;
            }
            let Some(p) = self.peers.get_mut(&r) else { continue };
            let Some(slot) = p.slots.iter_mut().find(|s| s.source.as_ref() == Some(src)) else { continue };
            let (mid, time) = if is_audio {
                let Some(mid) = slot.audio else { continue };
                (mid, slot.audio_ts.map(src, d.time, now))
            } else {
                let Some(mid) = slot.video else { continue };
                if slot.wait_keyframe && !keyframe {
                    continue;
                }
                slot.wait_keyframe = false;
                (mid, slot.video_ts.map(src, d.time, now))
            };
            let Some(writer) = p.rtc.writer(mid) else { continue };
            let Some(pt) = writer.match_params(d.params) else { continue };
            let mut writer = writer;
            if is_audio && let Some(level) = d.ext_vals.audio_level {
                writer = writer.audio_level(level, d.ext_vals.voice_activity.unwrap_or(false));
            }
            if is_video {
                // Render as soon as decodable (spec 11.2).
                let zero = MediaTime::new(0, Frequency::HUNDREDTHS);
                writer = writer.playout_delay(zero, zero);
            }
            match writer.write(pt, d.network_time, time, d.data.clone()) {
                Ok(()) => self.counters.frames_out += 1,
                Err(e) => tracing::debug!(%r, "write failed: {e}"),
            }
            self.drain(now, &r, work);
        }
    }

    fn request_keyframe(&mut self, now: Instant, src: &Pid, force: bool) {
        let Some(p) = self.peers.get_mut(src) else { return };
        let Some(mid) = p.video_in else { return };
        if !p.connected {
            return;
        }
        if !force && p.last_keyframe_req.is_some_and(|t| now.saturating_duration_since(t) < KEYFRAME_COALESCE) {
            return;
        }
        let Some(mut w) = p.rtc.writer(mid) else { return };
        if w.request_keyframe(None, KeyframeRequestKind::Pli).is_ok() {
            p.last_keyframe_req = Some(now);
            self.counters.keyframe_requests += 1;
        }
        // A keyframe request produces only RTCP output.
        let mut work = VecDeque::new();
        self.drain(now, src, &mut work);
        self.run(now, work);
    }

    fn is_admitted(&self, room: &RoomId, pid: &Pid) -> bool {
        self.admitted.get(room).is_some_and(|s| s.contains(pid))
    }

    fn room_of_admitted(&self, pid: &Pid) -> Option<RoomId> {
        self.admitted.iter().find(|(_, s)| s.contains(pid)).map(|(r, _)| r.clone())
    }

    fn rebind_room(&mut self, now: Instant, room: &RoomId) {
        let pids: Vec<Pid> = self.peers.iter().filter(|(_, p)| &p.room == room).map(|(k, _)| k.clone()).collect();
        for pid in pids {
            self.rebind(now, &pid);
        }
    }

    /// Binds the other admitted participants of the room to this receiver's slots. Existing bindings
    /// stay; new sources take the lowest free slot (spec 9.2).
    fn rebind(&mut self, now: Instant, pid: &Pid) {
        let Some(p) = self.peers.get(pid) else { return };
        let room = p.room.clone();
        let sources: Vec<Pid> = if self.is_admitted(&room, pid) {
            self.admitted.get(&room).map(|s| s.iter().filter(|x| *x != pid).cloned().collect()).unwrap_or_default()
        } else {
            vec![]
        };
        let Some(p) = self.peers.get_mut(pid) else { return };
        let before: Vec<Option<Pid>> = p.slots.iter().map(|s| s.source.clone()).collect();
        for s in p.slots.iter_mut() {
            if s.source.as_ref().is_some_and(|x| !sources.contains(x)) {
                s.source = None;
            }
        }
        let mut newly = vec![];
        for src in &sources {
            if p.slots.iter().any(|s| s.source.as_ref() == Some(src)) {
                continue;
            }
            if let Some(s) = p.slots.iter_mut().find(|s| s.source.is_none() && s.audio.is_some()) {
                s.source = Some(src.clone());
                s.wait_keyframe = true;
                newly.push(src.clone());
            }
        }
        let after: Vec<Option<Pid>> = p.slots.iter().map(|s| s.source.clone()).collect();
        if before != after {
            let map = p
                .slots
                .iter()
                .enumerate()
                .filter_map(|(i, s)| s.source.clone().map(|pid| SlotBinding { slot: i as u32, pid }))
                .collect();
            self.out.push_back(Out::Event(MediaEvent::Slots { pid: pid.clone(), map }));
        }
        for src in newly {
            // A new viewer needs a keyframe of the source right away (coalesced).
            self.request_keyframe(now, &src, false);
        }
    }

    fn speakers(&mut self, now: Instant) {
        let rooms: Vec<RoomId> = self.admitted.keys().cloned().collect();
        for room in rooms {
            let st = self.rooms.entry(room.clone()).or_default();
            if st.last_sent.is_some_and(|t| now.saturating_duration_since(t) < SPEAKERS_EVERY) {
                continue;
            }
            let Some(members) = self.admitted.get(&room) else { continue };
            let mut list: Vec<Speaker> = members
                .iter()
                .filter_map(|pid| self.peers.get(pid).map(|p| (pid, p)))
                .filter_map(|(pid, p)| {
                    // Stale levels (no audio for 500 ms, e.g. DTX silence) count as silent.
                    let fresh =
                        p.level_at.is_some_and(|t| now.saturating_duration_since(t) < Duration::from_millis(500));
                    let level = if fresh { ((p.level + 60.0) / 60.0 * 100.0).clamp(0.0, 100.0) } else { 0.0 };
                    // Quantised so tiny changes do not cause traffic.
                    let level = ((level / 10.0).round() * 10.0) as u8;
                    (level >= 30).then(|| Speaker { pid: pid.clone(), level })
                })
                .collect();
            list.sort_by(|a, b| b.level.cmp(&a.level).then(a.pid.cmp(&b.pid)));
            let st = self.rooms.entry(room.clone()).or_default();
            if list != st.last_speakers {
                st.last_speakers = list.clone();
                st.last_sent = Some(now);
                self.out.push_back(Out::Event(MediaEvent::Speakers { room, list }));
            }
        }
    }

    fn drop_transport(&mut self, pid: &Pid) {
        if let Some(mut p) = self.peers.remove(pid) {
            p.rtc.disconnect();
            self.counters.transports_dropped += 1;
        }
        self.by_addr.retain(|_, v| v != pid);
    }

    fn drop_peer(&mut self, now: Instant, pid: &Pid) {
        let room = self.peers.get(pid).map(|p| p.room.clone()).or_else(|| self.room_of_admitted(pid));
        self.drop_transport(pid);
        if let Some(room) = room {
            if let Some(set) = self.admitted.get_mut(&room) {
                set.remove(pid);
                if set.is_empty() {
                    self.admitted.remove(&room);
                    self.rooms.remove(&room);
                }
            }
            self.rebind_room(now, &room);
        }
    }

    /// For tests and the overlay: which source each slot of `pid` shows.
    pub fn slots_of(&self, pid: &Pid) -> Vec<Option<Pid>> {
        self.peers.get(pid).map(|p| p.slots.iter().map(|s| s.source.clone()).collect()).unwrap_or_default()
    }

    pub fn is_connected(&self, pid: &Pid) -> bool {
        self.peers.get(pid).is_some_and(|p| p.connected)
    }
}
