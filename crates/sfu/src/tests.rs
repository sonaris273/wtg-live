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
}

fn pid(n: u8) -> Pid {
    Pid::parse(&format!("pppppppppp{}{}", (b'a' + n) as char, (b'a' + n) as char)).unwrap()
}

impl World {
    fn new() -> Self {
        let now = Instant::now();
        let sfu = Sfu::new(SfuConfig { candidates: vec![SFU_ADDR.parse().unwrap()] }, crypto());
        Self {
            now,
            sfu,
            clients: vec![],
            events: vec![],
            room: RoomId::parse("abcdefghjkmn").unwrap(),
            drop_next: None,
        }
    }

    /// A client with microphone, camera and `slots` receive slots; sends its offer.
    fn add_client(&mut self, n: u8, slots: usize) -> usize {
        self.add_client_with(n, slots, false)
    }

    /// Like `add_client`; with `simulcast` the camera offers the layers `q`, `h`, `f` like the browser.
    fn add_client_with(&mut self, n: u8, slots: usize, simulcast: bool) -> usize {
        let addr: SocketAddr = format!("10.0.0.{}:4000", n + 1).parse().unwrap();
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
            pid: pid(n),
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
            while let Some(o) = self.sfu.poll() {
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
                self.sfu.handle_packet(self.now, t.source, t.destination, &t.data);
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
                self.sfu.handle_timeout(self.now);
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
        MediaEvent::Publish { pid, layers } if *pid == w.clients[a].pid => Some(layers.clone()),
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
    // 6 frames (120 ms) after the loss.
    for _ in 0..6 {
        w.write_audio(a, k, -20);
        k += 1;
        w.advance(Duration::from_millis(20));
    }
    assert!(w.drop_next.is_none(), "a packet was dropped");
    let after = w.clients[b].got.get(&slot).map_or(0, Vec::len);
    assert!(after - before >= 2, "frames after the gap reach b within 120 ms: got {}", after - before);
}
