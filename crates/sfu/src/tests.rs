//! SFU integration tests: `str0m` clients that behave like the browser shell (fixed m-line layout,
//! client offers) are connected to the SFU logic in memory (spec 17, 9.6).

use super::*;
use std::time::Duration;
use str0m::change::SdpAnswer;
use str0m::media::{Direction, MediaKind};

const SFU_ADDR: &str = "10.0.0.100:3478";

fn crypto() -> Arc<CryptoProvider> {
    Arc::new(str0m::crypto::from_feature_flags())
}

struct Client {
    pid: Pid,
    addr: SocketAddr,
    rtc: Rtc,
    audio_out: Mid,
    video_out: Mid,
    slots: Vec<(Mid, Mid)>,
    /// Frames received per mid.
    got: BTreeMap<Mid, Vec<MediaData>>,
    timeout: Instant,
    pending: Option<str0m::change::SdpPendingOffer>,
    outbox: Vec<Transmit>,
}

struct World {
    now: Instant,
    sfu: Sfu,
    clients: Vec<Client>,
    events: Vec<MediaEvent>,
    room: RoomId,
    /// Drops the next RTP packet from this address with this payload type on its way to the SFU.
    drop_next: Option<(SocketAddr, u8)>,
    /// Wall time spent inside the SFU (load measurement).
    sfu_busy: Duration,
}

fn pid(n: u8) -> Pid {
    Pid::parse(&format!("pppppppppp{}{}", (b'a' + n) as char, (b'a' + n) as char)).unwrap()
}

impl World {
    fn new() -> Self {
        Self::with_hd(true)
    }

    fn with_hd(hd: bool) -> Self {
        let now = Instant::now();
        let sfu = Sfu::new(SfuConfig { candidates: vec![SFU_ADDR.parse().unwrap()], hd }, crypto());
        Self {
            now,
            sfu,
            clients: vec![],
            events: vec![],
            room: RoomId::parse("abcdefghjkmn").unwrap(),
            drop_next: None,
            sfu_busy: Duration::ZERO,
        }
    }

    /// A client with microphone, camera and `slots` receive slots; sends its offer.
    fn add_client(&mut self, n: u8, slots: usize) -> usize {
        self.add_client_with(n, slots, false)
    }

    /// Like `add_client`; with `simulcast` the camera offers the layers `q`, `h`, `f` like the browser.
    fn add_client_with(&mut self, n: u8, slots: usize, simulcast: bool) -> usize {
        let addr: SocketAddr = format!("10.0.0.{}:4000", n + 1).parse().unwrap();
        self.add_client_at(pid(n), addr, slots, simulcast)
    }

    fn add_client_at(&mut self, pid: Pid, addr: SocketAddr, slots: usize, simulcast: bool) -> usize {
        let mut rtc = Rtc::builder()
            .set_crypto_provider(crypto())
            .clear_codecs()
            .enable_opus(true, false)
            .enable_vp8(true)
            .build(self.now);
        rtc.add_local_candidate(Candidate::host(addr, "udp").unwrap());
        let mut api = rtc.sdp_api();
        let audio_out = api.add_media(MediaKind::Audio, Direction::SendOnly, None, None, None);
        let sim = simulcast.then(|| str0m::media::Simulcast {
            send: ["q", "h", "f"].map(str0m::media::SimulcastLayer::new).to_vec(),
            recv: vec![],
        });
        let video_out = api.add_media(MediaKind::Video, Direction::SendOnly, None, None, sim);
        let mut pairs = vec![];
        for _ in 0..slots {
            let a = api.add_media(MediaKind::Audio, Direction::RecvOnly, None, None, None);
            let v = api.add_media(MediaKind::Video, Direction::RecvOnly, None, None, None);
            pairs.push((a, v));
        }
        let (offer, pending) = api.apply().unwrap();
        let c = Client {
            pid,
            addr,
            rtc,
            audio_out,
            video_out,
            slots: pairs,
            got: BTreeMap::new(),
            timeout: self.now,
            pending: Some(pending),
            outbox: vec![],
        };
        self.clients.push(c);
        let i = self.clients.len() - 1;
        let p = self.clients[i].pid.clone();
        self.sfu.handle_cmd(
            self.now,
            MediaCmd::Offer {
                room: self.room.clone(),
                pid: p,
                sdp: offer.to_sdp_string(),
                r#gen: 1,
                ice_restart: false,
            },
        );
        self.pump();
        i
    }

    fn join(&mut self, i: usize) {
        let p = self.clients[i].pid.clone();
        self.sfu.handle_cmd(self.now, MediaCmd::Join { room: self.room.clone(), pid: p });
        self.pump();
    }

    /// Moves every pending datagram and event until nothing is left.
    fn pump(&mut self) {
        for _ in 0..10_000 {
            let mut moved = false;
            loop {
                let t0 = Instant::now();
                let o = self.sfu.poll();
                self.sfu_busy += t0.elapsed();
                let Some(o) = o else { break };
                moved = true;
                match o {
                    Out::Transmit(t) => {
                        if let Some(c) = self.clients.iter_mut().find(|c| c.addr == t.destination) {
                            let input = Input::Receive(
                                self.now,
                                Receive {
                                    proto: Protocol::Udp,
                                    source: t.source,
                                    destination: t.destination,
                                    contents: t.data.as_slice().try_into().unwrap(),
                                },
                            );
                            c.rtc.handle_input(input).unwrap();
                            drain_client(c, self.now);
                        }
                    }
                    Out::Event(MediaEvent::Answer { pid, sdp, .. }) => {
                        let c = self.clients.iter_mut().find(|c| c.pid == pid).unwrap();
                        let answer = SdpAnswer::from_sdp_string(&sdp).unwrap();
                        c.rtc.sdp_api().accept_answer(c.pending.take().unwrap(), answer).unwrap();
                        drain_client(c, self.now);
                        self.events.push(MediaEvent::Answer { pid, sdp, r#gen: 0 });
                    }
                    Out::Event(e) => self.events.push(e),
                }
            }
            let mut to_sfu = vec![];
            for c in &mut self.clients {
                drain_client(c, self.now);
                to_sfu.append(&mut c.outbox);
            }
            for t in to_sfu {
                moved = true;
                if let Some((addr, pt)) = self.drop_next
                    && t.source == addr
                    && t.data.len() > 12
                    && t.data[0] >> 6 == 2
                    && !(192..=223).contains(&t.data[1])
                    && t.data[1] & 0x7f == pt
                {
                    self.drop_next = None;
                    continue;
                }
                let t0 = Instant::now();
                self.sfu.handle_packet(self.now, t.source, t.destination, &t.data);
                self.sfu_busy += t0.elapsed();
            }
            if !moved {
                return;
            }
        }
        panic!("pump did not settle");
    }

    /// Moves the clock forward by `d`, serving every client and SFU deadline at its own time (the SFU
    /// paces its output, so deadlines inside the step matter).
    fn advance(&mut self, d: Duration) {
        let end = self.now + d;
        for _ in 0..10_000 {
            let next = self.clients.iter().map(|c| c.timeout).chain(self.sfu.next_timeout()).min();
            let Some(next) = next.filter(|t| *t <= end) else { break };
            self.now = self.now.max(next);
            for c in &mut self.clients {
                if c.timeout <= self.now {
                    c.rtc.handle_input(Input::Timeout(self.now)).unwrap();
                    drain_client(c, self.now);
                }
            }
            if self.sfu.next_timeout().is_some_and(|t| t <= self.now) {
                let t0 = Instant::now();
                self.sfu.handle_timeout(self.now);
                self.sfu_busy += t0.elapsed();
            }
            self.pump();
            if self.now == end {
                break;
            }
        }
        self.now = end;
        self.pump();
    }

    fn run_for(&mut self, d: Duration, step: Duration, mut each: impl FnMut(&mut World)) {
        let end = self.now + d;
        while self.now < end {
            each(self);
            self.advance(step);
        }
    }

    fn connected(&self) -> bool {
        self.clients.iter().all(|c| self.sfu.is_connected(&c.pid))
    }

    fn connect(&mut self) {
        self.run_for(Duration::from_secs(5), Duration::from_millis(10), |_| {});
        assert!(self.connected(), "transports connected");
    }

    fn write_audio(&mut self, i: usize, k: u64, level: i8) {
        let c = &mut self.clients[i];
        let now = self.now;
        let w = c.rtc.writer(c.audio_out).unwrap();
        let pt = w.payload_params().next().unwrap().pt();
        w.audio_level(level, true)
            .write(pt, now, MediaTime::new(k * 960, Frequency::FORTY_EIGHT_KHZ), vec![0xfc, 0xff, 0xfe])
            .unwrap();
        drain_client(c, now);
    }

    fn write_video(&mut self, i: usize, k: u64, key: bool) {
        let c = &mut self.clients[i];
        let now = self.now;
        let w = c.rtc.writer(c.video_out).unwrap();
        let pt = w.payload_params().next().unwrap().pt();
        w.write(pt, now, MediaTime::new(k * 3000, Frequency::NINETY_KHZ), vp8_frame(key)).unwrap();
        drain_client(c, now);
    }
}

impl World {
    /// One frame of simulcast layer `rid`; the filler byte marks the layer, each layer has its own clock.
    fn write_layer(&mut self, i: usize, rid: &str, k: u64, key: bool) {
        let c = &mut self.clients[i];
        let now = self.now;
        let w = c.rtc.writer(c.video_out).unwrap();
        let pt = w.payload_params().next().unwrap().pt();
        // Sizes give roughly 100, 300 and 900 kbit/s at 30 fps.
        let (mark, base, size) = match rid {
            "q" => (0x41, 1_000_000, 400),
            "h" => (0x42, 50_000_000, 1_200),
            _ => (0x43, 900_000_000, 3_600),
        };
        let mut f = vp8_frame(key);
        f.resize(size, 0x42);
        f[size - 1] = mark;
        w.rid(Rid::from(rid)).write(pt, now, MediaTime::new(base + k * 3000, Frequency::NINETY_KHZ), f).unwrap();
        drain_client(c, now);
    }

    /// One frame of simulcast layer `rid` with `size` bytes.
    fn write_sized(&mut self, i: usize, rid: &str, k: u64, key: bool, size: usize) {
        let c = &mut self.clients[i];
        let now = self.now;
        let w = c.rtc.writer(c.video_out).unwrap();
        let pt = w.payload_params().next().unwrap().pt();
        let base = match rid {
            "q" => 1_000_000,
            "h" => 50_000_000,
            _ => 900_000_000,
        };
        let mut f = vp8_frame(key);
        f.resize(size, 0x42);
        w.rid(Rid::from(rid)).write(pt, now, MediaTime::new(base + k * 3000, Frequency::NINETY_KHZ), f).unwrap();
    }

    fn layout(&mut self, i: usize, of: usize, h: u32) {
        let pid = self.clients[i].pid.clone();
        let tiles = vec![Tile { pid: self.clients[of].pid.clone(), w: h * 16 / 9, h }];
        self.sfu.handle_cmd(self.now, MediaCmd::Layout { pid, tiles });
        self.pump();
    }

    /// The layer marks of the last `n` video frames `i` received on slot 0.
    fn last_marks(&self, i: usize, n: usize) -> Vec<u8> {
        let v = self.clients[i].slots[0].1;
        let got = self.clients[i].got.get(&v).map(Vec::as_slice).unwrap_or_default();
        got.iter().rev().take(n).map(|d| d.data.last().copied().unwrap_or(0)).collect()
    }
}

/// A syntactically valid VP8 frame header (keyframe or interframe) with filler.
fn vp8_frame(key: bool) -> Vec<u8> {
    let mut f = if key {
        // frame tag (keyframe, version 0, show_frame, partition size), start code, 320x180
        vec![0x50, 0x02, 0x00, 0x9d, 0x01, 0x2a, 0x40, 0x01, 0xb4, 0x00]
    } else {
        vec![0x51, 0x02, 0x00]
    };
    f.extend(std::iter::repeat_n(0x42, 1800));
    f
}

fn drain_client(c: &mut Client, now: Instant) {
    loop {
        match c.rtc.poll_output().unwrap() {
            Output::Timeout(t) => {
                c.timeout = t;
                return;
            }
            Output::Transmit(t) => {
                c.outbox.push(Transmit { source: t.source, destination: t.destination, data: t.contents.to_vec() })
            }
            Output::Event(Event::MediaData(d)) => c.got.entry(d.mid).or_default().push(d),
            Output::Event(Event::KeyframeRequest(r)) => {
                // Answer keyframe requests like a browser: next frame is a keyframe.
                let _ = (r, now);
            }
            Output::Event(_) => {}
        }
    }
}

#[test]
fn offer_layout_parses_the_fixed_mline_order() {
    let mut w = World::new();
    let i = w.add_client(0, 3);
    let c = &w.clients[i];
    let ans = w.events.iter().find_map(|e| match e {
        MediaEvent::Answer { sdp, .. } => Some(sdp.clone()),
        _ => None,
    });
    let ans = ans.expect("answer");
    assert_eq!(ans.matches("m=").count(), 8);
    // Audio and video of each receive slot share one stream id.
    for n in 0..3 {
        assert_eq!(ans.matches(&format!("a=msid:wtg-slot{n} ")).count(), 2, "slot {n} grouped:\n{ans}");
    }
    assert_eq!(c.slots.len(), 3);
}

#[test]
fn audio_and_video_are_forwarded_between_two_admitted_clients() {
    let mut w = World::new();
    let a = w.add_client(0, 3);
    let b = w.add_client(1, 3);
    w.connect();
    w.join(a);
    w.join(b);
    // Slot 0 of each shows the other.
    assert_eq!(w.sfu.slots_of(&w.clients[a].pid)[0], Some(w.clients[b].pid.clone()));
    assert_eq!(w.sfu.slots_of(&w.clients[b].pid)[0], Some(w.clients[a].pid.clone()));
    assert!(
        w.events
            .iter()
            .any(|e| matches!(e, MediaEvent::Slots { pid, map } if *pid == w.clients[a].pid && map.len() == 1))
    );
    let mut k = 0;
    w.run_for(Duration::from_secs(2), Duration::from_millis(20), |w| {
        w.write_audio(a, k, -20);
        w.write_audio(b, k, -90);
        if k % 2 == 0 {
            w.write_video(a, k / 2, k % 60 == 0);
        }
        k += 1;
    });
    let (sa, sv) = w.clients[b].slots[0];
    let audio = w.clients[b].got.get(&sa).map_or(0, Vec::len);
    let video = w.clients[b].got.get(&sv).map_or(0, Vec::len);
    assert!(audio > 80, "b received audio of a: {audio}");
    assert!(video > 10, "b received video of a: {video}");
    let back = w.clients[a].got.get(&w.clients[a].slots[0].0).map_or(0, Vec::len);
    assert!(back > 80, "a received audio of b: {back}");
    // Nothing on unbound slots.
    assert_eq!(w.clients[b].got.get(&w.clients[b].slots[1].0).map_or(0, Vec::len), 0);
    // a is loud, b is quiet: speakers lists a only.
    let last = w.events.iter().rev().find_map(|e| match e {
        MediaEvent::Speakers { list, .. } => Some(list.clone()),
        _ => None,
    });
    let last = last.expect("speakers");
    assert_eq!(last.iter().map(|s| s.pid.clone()).collect::<Vec<_>>(), vec![w.clients[a].pid.clone()]);
}

#[test]
fn nothing_is_forwarded_before_admission_and_after_leave() {
    let mut w = World::new();
    let a = w.add_client(0, 3);
    let b = w.add_client(1, 3);
    w.connect();
    w.join(a);
    // b is in the green room (transport pre-warmed, not admitted).
    let mut k = 0;
    w.run_for(Duration::from_millis(500), Duration::from_millis(20), |w| {
        w.write_audio(a, k, -20);
        k += 1;
    });
    assert!(w.clients[b].got.values().all(Vec::is_empty), "green room receives nothing");
    w.join(b);
    w.run_for(Duration::from_millis(500), Duration::from_millis(20), |w| {
        w.write_audio(a, k, -20);
        k += 1;
    });
    let sa = w.clients[b].slots[0].0;
    let n = w.clients[b].got.get(&sa).map_or(0, Vec::len);
    assert!(n > 15, "after admission: {n}");
    let p = w.clients[a].pid.clone();
    w.sfu.handle_cmd(w.now, MediaCmd::Leave { pid: p });
    w.pump();
    assert_eq!(w.sfu.slots_of(&w.clients[b].pid)[0], None);
    let sent = w.sfu.counters.frames_out;
    let got = w.clients[b].got.get(&sa).map_or(0, Vec::len);
    w.run_for(Duration::from_millis(500), Duration::from_millis(20), |w| {
        w.write_audio(a, k, -20);
        k += 1;
    });
    assert_eq!(w.sfu.counters.frames_out, sent, "the SFU forwards nothing after leave");
    // At most the one frame the receiver's reorder buffer still held when the source left.
    assert!(w.clients[b].got.get(&sa).map_or(0, Vec::len) <= got + 1, "nothing new arrives after leave");
}

#[test]
fn rebound_slot_keeps_timestamps_continuous() {
    let mut w = World::new();
    let a = w.add_client(0, 1);
    let b = w.add_client(1, 1);
    let c = w.add_client(2, 1);
    w.connect();
    w.join(a);
    w.join(b);
    w.join(c);
    // a has one slot: the lowest pid of the others (b) is bound; c waits.
    assert_eq!(w.sfu.slots_of(&w.clients[a].pid), vec![Some(w.clients[b].pid.clone())]);
    let mut k = 0u64;
    w.run_for(Duration::from_millis(400), Duration::from_millis(20), |w| {
        w.write_audio(b, k, -20);
        // c's clock is far away from b's.
        w.write_audio(c, k + 5_000_000, -20);
        k += 1;
    });
    let p = w.clients[b].pid.clone();
    w.sfu.handle_cmd(w.now, MediaCmd::Leave { pid: p });
    w.pump();
    assert_eq!(w.sfu.slots_of(&w.clients[a].pid), vec![Some(w.clients[c].pid.clone())]);
    w.run_for(Duration::from_millis(400), Duration::from_millis(20), |w| {
        w.write_audio(c, k + 5_000_000, -20);
        k += 1;
    });
    let got = &w.clients[a].got[&w.clients[a].slots[0].0];
    let ts: Vec<u64> = got.iter().map(|d| d.time.numer()).collect();
    let max_step = ts.windows(2).map(|p| p[1].wrapping_sub(p[0])).max().unwrap();
    assert!(max_step < 48_000, "no timestamp jump across the source change (max step {max_step})");
    assert!(ts.len() > 30);
}

#[test]
fn keyframes_are_requested_on_admission_and_coalesced() {
    let mut w = World::new();
    let a = w.add_client(0, 3);
    let b = w.add_client(1, 3);
    w.connect();
    let before = w.sfu.counters.keyframe_requests;
    w.join(a);
    w.join(b);
    let after_join = w.sfu.counters.keyframe_requests;
    assert!(after_join > before, "keyframe requested for the new participants");
    // Many immediate requests (e.g. several viewers at once) collapse into one per 500 ms.
    let p = w.clients[a].pid.clone();
    for _ in 0..10 {
        w.sfu.request_keyframe(w.now, &p, None, false);
    }
    assert!(w.sfu.counters.keyframe_requests <= after_join + 1);
}

#[test]
fn a_new_offer_with_more_slots_binds_the_new_sources() {
    let mut w = World::new();
    let a = w.add_client(0, 1);
    let b = w.add_client(1, 3);
    let c = w.add_client(2, 3);
    w.connect();
    for i in [a, b, c] {
        w.join(i);
    }
    assert_eq!(w.sfu.slots_of(&w.clients[a].pid).iter().flatten().count(), 1);
    // The client adds two slots and re-offers on the same transport.
    let cl = &mut w.clients[a];
    let mut api = cl.rtc.sdp_api();
    for _ in 0..2 {
        let x = api.add_media(MediaKind::Audio, Direction::RecvOnly, None, None, None);
        let y = api.add_media(MediaKind::Video, Direction::RecvOnly, None, None, None);
        cl.slots.push((x, y));
    }
    let (offer, pending) = api.apply().unwrap();
    cl.pending = Some(pending);
    let p = cl.pid.clone();
    w.sfu.handle_cmd(
        w.now,
        MediaCmd::Offer { room: w.room.clone(), pid: p, sdp: offer.to_sdp_string(), r#gen: 2, ice_restart: false },
    );
    w.pump();
    let s = w.sfu.slots_of(&w.clients[a].pid);
    assert_eq!(s.len(), 3);
    assert_eq!(s.iter().flatten().count(), 2, "both others bound: {s:?}");
    assert_eq!(w.sfu.counters.transports, 3, "same transport reused");
}

#[test]
fn simulcast_layer_follows_the_tile_size_and_publish_pauses_unused_layers() {
    let mut w = World::new();
    let a = w.add_client_with(0, 1, true);
    let b = w.add_client(1, 1);
    w.connect();
    w.join(a);
    w.join(b);
    let mut k = 0u64;
    let mut send = |w: &mut World, secs: u64| {
        w.run_for(Duration::from_secs(secs), Duration::from_millis(33), |w| {
            w.write_audio(a, k, -20);
            for rid in ["q", "h", "f"] {
                w.write_layer(a, rid, k, k.is_multiple_of(30));
            }
            k += 1;
        });
    };
    // A large tile: the top layer.
    w.layout(b, a, 720);
    send(&mut w, 3);
    // The estimate ramps up by probing; then the top layer, from its next keyframe on.
    for _ in 0..5 {
        if w.sfu.layers_of(&w.clients[b].pid)[0].0 == Some(2) {
            break;
        }
        send(&mut w, 1);
    }
    send(&mut w, 1);
    assert_eq!(
        w.sfu.layers_of(&w.clients[b].pid)[0].0,
        Some(2),
        "{:?} est {:?}",
        w.sfu.layers_of(&w.clients[b].pid),
        w.sfu.estimate_of(&w.clients[b].pid)
    );
    assert!(w.last_marks(b, 10).iter().all(|m| *m == 0x43), "f frames: {:x?}", w.last_marks(b, 10));
    // A small tile (a bubble): the lowest layer, switched at its keyframe.
    w.layout(b, a, 150);
    send(&mut w, 3);
    assert_eq!(w.sfu.layers_of(&w.clients[b].pid)[0].0, Some(0));
    assert!(w.last_marks(b, 10).iter().all(|m| *m == 0x41), "q frames: {:x?}", w.last_marks(b, 10));
    // The publisher was told to send only what is watched.
    let last_publish = w.events.iter().rev().find_map(|e| match e {
        MediaEvent::Publish { pid, layers, .. } if *pid == w.clients[a].pid => Some(layers.clone()),
        _ => None,
    });
    let layers = last_publish.expect("publish sent");
    let active: Vec<&str> = layers.iter().filter(|l| l.active).map(|l| l.rid.as_str()).collect();
    assert_eq!(active, vec!["q"]);
    // Timestamps stay continuous across the layer switch although each layer has its own clock.
    let v = w.clients[b].slots[0].1;
    let ts: Vec<u64> = w.clients[b].got[&v].iter().map(|d| d.time.numer()).collect();
    let max_step = ts.windows(2).map(|p| p[1].wrapping_sub(p[0])).max().unwrap();
    assert!(max_step < 90_000, "no timestamp jump across the layer switch (max step {max_step})");
}

#[test]
fn a_call_of_two_goes_hd_and_back_to_720p_when_a_third_joins() {
    let mut w = World::new();
    let a = w.add_client_with(0, 2, true);
    let b = w.add_client_with(1, 2, true);
    w.connect();
    w.join(a);
    w.join(b);
    // Tiles taller than 720p covers (a large screen in Face to Face).
    w.layout(a, b, 1000);
    w.layout(b, a, 1000);
    let hd_of = |w: &World, i: usize| {
        w.events.iter().rev().find_map(|e| match e {
            MediaEvent::Publish { pid, hd, .. } if *pid == w.clients[i].pid => Some(*hd),
            _ => None,
        })
    };
    let mut k = 0u64;
    let mut send = |w: &mut World, who: &[usize], secs: u64| {
        w.run_for(Duration::from_secs(secs), Duration::from_millis(33), |w| {
            for &i in who {
                w.write_audio(i, k, -20);
                for rid in ["q", "h", "f"] {
                    w.write_layer(i, rid, k, k.is_multiple_of(30));
                }
                drain_client(&mut w.clients[i], w.now);
            }
            k += 1;
        });
    };
    // A clean link: after 15 good seconds with the top layers flowing, both sides are padded and the
    // estimates show room for HD.
    let mut on_after = None;
    for s in 1..=30 {
        send(&mut w, &[a, b], 1);
        if hd_of(&w, a) == Some(true) && hd_of(&w, b) == Some(true) {
            on_after = Some(s);
            break;
        }
    }
    let ests = (w.sfu.estimate_of(&w.clients[a].pid), w.sfu.estimate_of(&w.clients[b].pid));
    assert!(on_after.is_some_and(|s| s >= 15), "HD after 15 to 30 s ({on_after:?}); estimates {ests:?}");
    let top = w.events.iter().rev().find_map(|e| match e {
        MediaEvent::Publish { pid, layers, .. } if *pid == w.clients[a].pid => {
            layers.iter().find(|l| l.rid == "f").map(|l| l.max_bitrate)
        }
        _ => None,
    });
    assert_eq!(top, Some(3_000_000));
    // A third participant: both go back to 720p at the next check.
    let c = w.add_client_with(2, 2, true);
    w.connect();
    w.join(c);
    send(&mut w, &[a, b, c], 2);
    assert_eq!((hd_of(&w, a), hd_of(&w, b)), (Some(false), Some(false)));
}

/// Runs a call of two with large tiles until both are in HD; returns the frame counter.
fn hd_pair(w: &mut World) -> (usize, usize, u64) {
    let a = w.add_client_with(0, 2, true);
    let b = w.add_client_with(1, 2, true);
    w.connect();
    w.join(a);
    w.join(b);
    w.layout(a, b, 1000);
    w.layout(b, a, 1000);
    let mut k = 0u64;
    for _ in 0..30 {
        w.run_for(Duration::from_secs(1), Duration::from_millis(33), |w| {
            for i in [a, b] {
                w.write_audio(i, k, -20);
                for rid in ["q", "h", "f"] {
                    w.write_layer(i, rid, k, k.is_multiple_of(30));
                }
            }
            k += 1;
        });
        if hd_events(w).last() == Some(&true) {
            return (a, b, k);
        }
    }
    panic!("no HD within 30 s");
}

/// Every `hd` value sent in `publish`, in order.
fn hd_events(w: &World) -> Vec<bool> {
    w.events.iter().filter_map(|e| if let MediaEvent::Publish { hd, .. } = e { Some(*hd) } else { None }).collect()
}

#[test]
fn hd_that_costs_frame_rate_is_left_for_the_rest_of_the_call() {
    let mut w = World::new();
    let (a, b, mut k) = hd_pair(&mut w);
    let on_at = w.now;
    // In HD, `a`'s top layer comes at half the frame rate it had at 720p (an encoder that cannot keep up).
    let mut off_after = None;
    for s in 1..=60 {
        w.run_for(Duration::from_secs(1), Duration::from_millis(33), |w| {
            for i in [a, b] {
                w.write_audio(i, k, -20);
                for rid in ["q", "h", "f"] {
                    if rid == "f" && i == a && !k.is_multiple_of(2) {
                        continue;
                    }
                    w.write_layer(i, rid, k, k.is_multiple_of(30));
                }
            }
            k += 1;
        });
        if off_after.is_none() && hd_events(&w).last() == Some(&false) {
            off_after = Some(s);
        }
    }
    let off = off_after.expect("HD left");
    // Grace 4 s, then 3 s below the bar (the 1 s average needs a moment to fall).
    assert!((6..=10).contains(&off), "left after {off} s");
    let ev = hd_events(&w);
    let last_on = ev.iter().rposition(|h| *h).unwrap();
    assert!(ev[last_on + 1..].iter().all(|h| !h), "HD not tried again in this call: {ev:?}");
    assert!(w.now.saturating_duration_since(on_at) >= Duration::from_secs(60));
}

#[test]
fn hd_at_the_frame_rate_of_720p_holds() {
    let mut w = World::new();
    let (a, b, mut k) = hd_pair(&mut w);
    w.run_for(Duration::from_secs(40), Duration::from_millis(33), |w| {
        for i in [a, b] {
            w.write_audio(i, k, -20);
            for rid in ["q", "h", "f"] {
                w.write_layer(i, rid, k, k.is_multiple_of(30));
            }
        }
        k += 1;
    });
    assert_eq!(hd_events(&w).last(), Some(&true), "{:?}", hd_events(&w));
}

#[test]
fn hd_switched_off_in_the_configuration_never_starts() {
    let mut w = World::with_hd(false);
    let a = w.add_client_with(0, 2, true);
    let b = w.add_client_with(1, 2, true);
    w.connect();
    w.join(a);
    w.join(b);
    w.layout(a, b, 1000);
    w.layout(b, a, 1000);
    let mut k = 0u64;
    // The same call goes HD within 30 s when the switch is on (`hd_pair`).
    w.run_for(Duration::from_secs(60), Duration::from_millis(33), |w| {
        for i in [a, b] {
            w.write_audio(i, k, -20);
            for rid in ["q", "h", "f"] {
                w.write_layer(i, rid, k, k.is_multiple_of(30));
            }
        }
        k += 1;
    });
    assert!(!hd_events(&w).contains(&true), "{:?}", hd_events(&w));
}

#[test]
fn hd_is_left_when_a_browser_decodes_slower_than_at_720p() {
    let mut w = World::new();
    let a = w.add_client_with(0, 2, true);
    let b = w.add_client_with(1, 2, true);
    w.connect();
    w.join(a);
    w.join(b);
    w.layout(a, b, 1000);
    w.layout(b, a, 1000);
    let pb = w.clients[b].pid.clone();
    let mut k = 0u64;
    let mut reported = 0u64;
    let mut hd_since: Option<Instant> = None;
    let mut off = None;
    for _ in 0..80 {
        w.run_for(Duration::from_secs(1), Duration::from_millis(33), |w| {
            for i in [a, b] {
                w.write_audio(i, k, -20);
                for rid in ["q", "h", "f"] {
                    w.write_layer(i, rid, k, k.is_multiple_of(30));
                }
            }
            k += 1;
        });
        let hd = hd_events(&w).last() == Some(&true);
        if hd && hd_since.is_none() {
            hd_since = Some(w.now);
        }
        // `b`'s browser reports every 5 s: 30 fps decoded at 720p, 18 in HD.
        reported += 1;
        if reported.is_multiple_of(5) {
            let fps = if hd_since.is_some() { 18.0 } else { 30.0 };
            w.sfu.handle_cmd(w.now, MediaCmd::Received { pid: pb.clone(), fps: Some(fps), cpu: false });
        }
        if hd_since.is_some() && !hd && off.is_none() {
            off = hd_since.map(|t| w.now.saturating_duration_since(t));
        }
    }
    let off = off.expect("HD left");
    // The first report taken wholly in HD comes 9-15 s after the switch (grace, then one full report).
    assert!(off <= Duration::from_secs(16), "left {off:?} after the switch");
    let ev = hd_events(&w);
    let last_on = ev.iter().rposition(|h| *h).unwrap();
    assert!(ev[last_on + 1..].iter().all(|h| !h), "not tried again: {ev:?}");
}

#[test]
fn a_call_of_two_with_tiles_720p_covers_stays_at_720p() {
    let mut w = World::new();
    let a = w.add_client_with(0, 2, true);
    let b = w.add_client_with(1, 2, true);
    w.connect();
    w.join(a);
    w.join(b);
    w.layout(a, b, 720);
    w.layout(b, a, 720);
    let mut k = 0u64;
    w.run_for(Duration::from_secs(30), Duration::from_millis(33), |w| {
        for i in [a, b] {
            w.write_audio(i, k, -20);
            for rid in ["q", "h", "f"] {
                w.write_layer(i, rid, k, k.is_multiple_of(30));
            }
        }
        k += 1;
    });
    assert_eq!(w.sfu.layers_of(&w.clients[b].pid)[0].0, Some(2), "the top layer flows");
    assert!(!w.events.iter().any(|e| matches!(e, MediaEvent::Publish { hd: true, .. })), "no HD for a 720-pixel tile");
}

#[test]
fn a_hidden_tile_gets_no_video_but_keeps_audio() {
    let mut w = World::new();
    let a = w.add_client_with(0, 1, true);
    let b = w.add_client(1, 1);
    w.connect();
    w.join(a);
    w.join(b);
    w.layout(b, a, 0);
    let mut k = 0u64;
    w.run_for(Duration::from_secs(2), Duration::from_millis(33), |w| {
        w.write_audio(a, k, -20);
        w.write_layer(a, "q", k, k.is_multiple_of(30));
        k += 1;
    });
    let (sa, sv) = w.clients[b].slots[0];
    assert!(w.clients[b].got.get(&sa).map_or(0, Vec::len) > 40);
    assert_eq!(w.clients[b].got.get(&sv).map_or(0, Vec::len), 0);
    assert!(!w.events.iter().any(|e| matches!(e, MediaEvent::Health { state: ConnState::Weak, .. })));
}

#[test]
fn red_is_listed_first_on_the_microphone_line_of_the_answer() {
    let layout = OfferLayout {
        audio_in: Some(Mid::from("0")),
        video_in: None,
        slots: vec![(Some(Mid::from("2")), None)],
        fingerprint: "x".into(),
        rids: vec![],
        red_in: Some(63),
    };
    let ans = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111 63\r\na=mid:0\r\na=rtpmap:111 opus/48000/2\r\n\
               a=rtpmap:63 red/48000/2\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111 63\r\na=mid:2\r\n\
               a=rtpmap:111 opus/48000/2\r\na=rtpmap:63 red/48000/2\r\n";
    let out = sdp::prefer_red_uplink(ans, &layout);
    assert!(out.contains("m=audio 9 UDP/TLS/RTP/SAVPF 63 111\r\na=mid:0\r\n"), "{out}");
    assert_eq!(out.matches("SAVPF 111 63").count(), 1, "receive slots unchanged");
    assert_eq!(out.len(), ans.len());
}

#[test]
fn the_red_payload_type_of_the_microphone_line_is_read_from_the_offer() {
    let offer = "v=0\r\na=fingerprint:sha-256 AA\r\nm=audio 9 UDP/TLS/RTP/SAVPF 63 111\r\na=mid:0\r\na=sendonly\r\n\
                 a=rtpmap:63 red/48000/2\r\na=rtpmap:111 opus/48000/2\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:1\r\n\
                 a=sendonly\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111 64\r\na=mid:2\r\na=recvonly\r\na=rtpmap:64 RED/48000/2\r\n";
    let l = OfferLayout::parse(offer).unwrap();
    assert_eq!(l.red_in, Some(63));
    let without = offer.replace("a=rtpmap:63 red/48000/2\r\n", "");
    assert_eq!(OfferLayout::parse(&without).unwrap().red_in, None);
}

#[test]
fn a_lost_audio_packet_holds_later_frames_back_for_at_most_a_few_packets() {
    let mut w = World::new();
    let a = w.add_client(0, 1);
    let b = w.add_client(1, 1);
    w.connect();
    w.join(a);
    w.join(b);
    let pt = {
        let c = &mut w.clients[a];
        *c.rtc.writer(c.audio_out).unwrap().payload_params().next().unwrap().pt()
    };
    let slot = w.clients[b].slots[0].0;
    let mut k = 0;
    w.run_for(Duration::from_secs(1), Duration::from_millis(20), |w| {
        w.write_audio(a, k, -20);
        k += 1;
    });
    // One packet of a's microphone is lost on the way to the SFU (no RED from this client: not
    // recoverable). The frames after it must reach b within AUDIO_REORDER packets, not after
    // str0m's default hold of 15 packets (300 ms).
    w.drop_next = Some((w.clients[a].addr, pt));
    let before = w.clients[b].got.get(&slot).map_or(0, Vec::len);
    // 8 frames (160 ms) after the loss.
    for _ in 0..8 {
        w.write_audio(a, k, -20);
        k += 1;
        w.advance(Duration::from_millis(20));
    }
    assert!(w.drop_next.is_none(), "a packet was dropped");
    let after = w.clients[b].got.get(&slot).map_or(0, Vec::len);
    assert!(after - before >= 2, "frames after the gap reach b within 160 ms: got {}", after - before);
}

#[test]
fn the_answer_asks_for_nack_on_the_microphone() {
    let mut w = World::new();
    w.add_client(0, 1);
    let sdp = w
        .events
        .iter()
        .find_map(|e| match e {
            MediaEvent::Answer { sdp, .. } => Some(sdp.clone()),
            _ => None,
        })
        .unwrap();
    let opus = sdp.lines().find_map(|l| l.strip_prefix("a=rtpmap:").filter(|r| r.contains("opus/48000"))).unwrap();
    let pt = opus.split(' ').next().unwrap();
    assert!(sdp.lines().any(|l| l == format!("a=rtcp-fb:{pt} nack")), "nack for Opus in the answer:\n{sdp}");
}

/// Server capacity (spec 3.3: at least 50 concurrent 1:1 calls on one vCPU). Every participant is an
/// in-memory `str0m` client that publishes audio (50 packets/s) and three simulcast layers at 30 fps
/// (about 150, 480 and 1700 kbit/s) and receives the other one at the top layer. Only the time spent
/// inside the SFU is counted; it must stay below the simulated time. Run with
/// `cargo test --release -p wtg-sfu capacity -- --ignored --nocapture` (`WTG_LOAD_CALLS` sets the number).
#[test]
#[ignore = "load measurement, run in release mode"]
fn capacity_of_one_to_one_calls() {
    let calls: usize = std::env::var("WTG_LOAD_CALLS").ok().and_then(|v| v.parse().ok()).unwrap_or(50);
    let secs: u64 = std::env::var("WTG_LOAD_SECS").ok().and_then(|v| v.parse().ok()).unwrap_or(10);
    let a = |i: usize| wtg_proto::ALPHABET[i % 31] as char;
    let id = |prefix: &str, i: usize| format!("{prefix}{}{}", a(i / 31), a(i));
    let mut w = World::new();
    for k in 0..calls {
        w.room = RoomId::parse(&id("rrrrrrrrrr", k)).unwrap();
        let mut pair = vec![];
        for j in 0..2 {
            let n = 2 * k + j;
            let addr: SocketAddr = format!("10.{}.{}.1:4000", 1 + n / 250, 1 + n % 250).parse().unwrap();
            pair.push(w.add_client_at(Pid::parse(&id("ssssssssss", n)).unwrap(), addr, 1, true));
        }
        for &i in &pair {
            w.join(i);
        }
    }
    w.connect();
    for k in 0..calls {
        w.layout(2 * k, 2 * k + 1, 720);
        w.layout(2 * k + 1, 2 * k, 720);
    }
    let layers = [("q", 600usize), ("h", 2_000), ("f", 7_000)];
    let mut frame = 0u64;
    let mut received = vec![0usize; w.clients.len()];
    let mut run = |w: &mut World, d: Duration, received: &mut Vec<usize>| {
        w.run_for(d, Duration::from_millis(10), |w| {
            for i in 0..w.clients.len() {
                if frame.is_multiple_of(2) {
                    w.write_audio(i, frame / 2, -30);
                }
                if frame.is_multiple_of(3) {
                    for (rid, size) in layers {
                        w.write_sized(i, rid, frame / 3, frame.is_multiple_of(300), size);
                    }
                }
            }
            for (c, r) in w.clients.iter_mut().zip(received.iter_mut()) {
                *r += c.got.get(&c.slots[0].1).map_or(0, Vec::len);
                c.got.clear();
            }
            frame += 1;
        });
    };
    run(&mut w, Duration::from_secs(3), &mut received);
    w.sfu_busy = Duration::ZERO;
    received.iter_mut().for_each(|r| *r = 0);
    let wall = Instant::now();
    run(&mut w, Duration::from_secs(secs), &mut received);
    let busy = w.sfu_busy.as_secs_f64() / secs as f64;
    let fps_min = *received.iter().min().unwrap() as f64 / secs as f64;
    println!(
        "capacity: {calls} calls, {} clients, SFU busy {:.3} s per simulated second ({:.0} % of one core); run took {:.1} s",
        w.clients.len(),
        busy,
        busy * 100.0,
        wall.elapsed().as_secs_f64()
    );
    println!("capacity: lowest received video frame rate {fps_min:.1} fps");
    assert!(fps_min >= 25.0, "every participant receives the other's video");
    assert!(busy < 1.0, "the SFU keeps up with {calls} calls on one core ({busy:.3} s per second)");
}
