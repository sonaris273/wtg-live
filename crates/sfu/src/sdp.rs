//! The little SDP knowledge the SFU needs beyond str0m: the client's fixed m-line layout (spec 9.2) and
//! the msid rewrite that puts audio and video of one receive slot into one stream (lip sync).

use str0m::media::Mid;

/// The m-lines of a client offer, as the engine lays them out.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OfferLayout {
    /// m-line 0: microphone (client sends).
    pub audio_in: Option<Mid>,
    /// m-line 1: camera (client sends).
    pub video_in: Option<Mid>,
    /// m-lines 2+2i / 3+2i: receive slot i (client receives).
    pub slots: Vec<(Option<Mid>, Option<Mid>)>,
    pub fingerprint: String,
    /// Simulcast layers the camera offers (`a=rid:<id> send`), in offer order; empty = one layer.
    pub rids: Vec<String>,
    /// Payload type of RED on the microphone line, if offered.
    pub red_in: Option<u8>,
}

#[derive(Debug)]
struct Section {
    kind: String,
    mid: Option<String>,
    dir: String,
    rids: Vec<String>,
    red_pt: Option<u8>,
}

fn sections(sdp: &str) -> (Vec<Section>, String) {
    let mut out: Vec<Section> = vec![];
    let mut fingerprint = String::new();
    for line in sdp.lines() {
        let line = line.trim_end();
        if let Some(rest) = line.strip_prefix("m=") {
            let kind = rest.split(' ').next().unwrap_or("").to_string();
            out.push(Section { kind, mid: None, dir: "sendrecv".into(), rids: vec![], red_pt: None });
        } else if let Some(m) = line.strip_prefix("a=mid:") {
            if let Some(s) = out.last_mut() {
                s.mid = Some(m.to_string());
            }
        } else if let Some(r) = line.strip_prefix("a=rid:") {
            let mut it = r.split(' ');
            if let (Some(id), Some("send"), Some(s)) = (it.next(), it.next(), out.last_mut()) {
                s.rids.push(id.to_string());
            }
        } else if let Some(r) = line.strip_prefix("a=rtpmap:") {
            if let Some((pt, codec)) = r.split_once(' ')
                && codec.to_ascii_lowercase().starts_with("red/")
                && let Some(s) = out.last_mut()
            {
                s.red_pt = s.red_pt.or(pt.parse().ok());
            }
        } else if let Some(f) = line.strip_prefix("a=fingerprint:") {
            if fingerprint.is_empty() {
                fingerprint = f.to_string();
            }
        } else if matches!(line, "a=sendonly" | "a=recvonly" | "a=sendrecv" | "a=inactive")
            && let Some(s) = out.last_mut()
        {
            s.dir = line[2..].to_string();
        }
    }
    (out, fingerprint)
}

impl OfferLayout {
    pub fn parse(sdp: &str) -> Option<Self> {
        let (secs, fingerprint) = sections(sdp);
        if fingerprint.is_empty() {
            return None;
        }
        let sends = |s: &Section| s.dir == "sendonly" || s.dir == "sendrecv";
        let mid = |s: &Section| s.mid.as_deref().map(Mid::from);
        let audio_in = secs.first().filter(|s| s.kind == "audio" && sends(s)).and_then(mid);
        let video_in = secs.get(1).filter(|s| s.kind == "video" && sends(s)).and_then(mid);
        let mut slots = vec![];
        let mut i = 2;
        while i < secs.len() {
            let a = secs.get(i).filter(|s| s.kind == "audio").and_then(mid);
            let v = secs.get(i + 1).filter(|s| s.kind == "video").and_then(mid);
            slots.push((a, v));
            i += 2;
        }
        let rids = secs.get(1).map(|s| s.rids.clone()).unwrap_or_default();
        let red_in = secs.first().and_then(|s| s.red_pt);
        Some(Self { audio_in, video_in, slots, fingerprint, rids, red_in })
    }

    fn slot_of(&self, mid: &str) -> Option<usize> {
        let m = Mid::from(mid);
        self.slots.iter().position(|(a, v)| *a == Some(m) || *v == Some(m))
    }
}

/// Gives both m-lines of each receive slot the same stream id in the answer, so the browser puts the
/// slot's audio and video into one `MediaStream` and keeps them in sync (spec 9.2).
pub fn group_slots(answer: &str, layout: &OfferLayout) -> String {
    // First pass: which section belongs to which slot.
    let mut slot_per_section: Vec<Option<usize>> = vec![];
    for line in answer.lines() {
        if line.starts_with("m=") {
            slot_per_section.push(None);
        } else if let Some(m) = line.trim_end().strip_prefix("a=mid:")
            && let Some(last) = slot_per_section.last_mut()
        {
            *last = layout.slot_of(m);
        }
    }
    let mut out = String::with_capacity(answer.len() + 64);
    let mut sec: Option<usize> = None;
    for line in answer.split_inclusive('\n') {
        if line.starts_with("m=") {
            sec = Some(sec.map_or(0, |s| s + 1));
        }
        let slot = sec.and_then(|s| slot_per_section.get(s).copied().flatten());
        let body = line.trim_end_matches(['\r', '\n']);
        let eol = &line[body.len()..];
        match slot {
            Some(n) => {
                if let Some(rest) = body.strip_prefix("a=msid:") {
                    let track = rest.split(' ').nth(1).unwrap_or("-");
                    out.push_str(&format!("a=msid:wtg-slot{n} {track}{eol}"));
                    continue;
                }
                if let Some(rest) = body.strip_prefix("a=ssrc:")
                    && let Some((ssrc, attr)) = rest.split_once(' ')
                    && let Some(msid) = attr.strip_prefix("msid:")
                {
                    let track = msid.split(' ').nth(1).unwrap_or("-");
                    out.push_str(&format!("a=ssrc:{ssrc} msid:wtg-slot{n} {track}{eol}"));
                    continue;
                }
                out.push_str(line);
            }
            None => out.push_str(line),
        }
    }
    out
}

/// Lists RED first on the microphone m-line of the answer. The browser sends with the first codec of the
/// answer, so its uplink audio then carries the previous frame as redundancy, and the SFU recovers
/// uplink losses before forwarding (spec 9.3). Without RED in the answer nothing changes.
pub fn prefer_red_uplink(answer: &str, layout: &OfferLayout) -> String {
    let Some(mic) = layout.audio_in else { return answer.to_string() };
    // Find the microphone section and its RED payload type.
    let mut sec_of_mic = None;
    let mut red_pt = None;
    let mut sec: Option<usize> = None;
    for line in answer.lines() {
        let line = line.trim_end();
        if line.starts_with("m=") {
            sec = Some(sec.map_or(0, |s| s + 1));
        } else if let Some(m) = line.strip_prefix("a=mid:")
            && Mid::from(m) == mic
        {
            sec_of_mic = sec;
        } else if let Some(r) = line.strip_prefix("a=rtpmap:")
            && sec.is_some()
            && sec == sec_of_mic
            && let Some((pt, codec)) = r.split_once(' ')
            && codec.to_ascii_lowercase().starts_with("red/")
        {
            red_pt = Some(pt.to_string());
        }
    }
    let (Some(target), Some(red)) = (sec_of_mic, red_pt) else { return answer.to_string() };
    let mut out = String::with_capacity(answer.len());
    let mut sec: Option<usize> = None;
    for line in answer.split_inclusive('\n') {
        if line.starts_with("m=") {
            sec = Some(sec.map_or(0, |s| s + 1));
            if sec == Some(target) {
                let body = line.trim_end_matches(['\r', '\n']);
                let eol = &line[body.len()..];
                let parts: Vec<&str> = body.split(' ').collect();
                if parts.len() > 3 {
                    let mut fmts: Vec<&str> = parts[3..].to_vec();
                    if let Some(i) = fmts.iter().position(|f| *f == red) {
                        let r = fmts.remove(i);
                        fmts.insert(0, r);
                    }
                    out.push_str(&format!("{} {}{eol}", parts[..3].join(" "), fmts.join(" ")));
                    continue;
                }
            }
        }
        out.push_str(line);
    }
    out
}
