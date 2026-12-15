//! Control messages (spec 8.4). JSON text frames, one message per frame, tagged by `t`.
//!
//! Field names on the wire are camelCase. Deviation from the spec table: `ping`/`pong` carry
//! their timestamp in `ts` because `t` is the message tag (recorded in SPEC.md, Deviations).

use crate::ids::{CallId, Pid, RoomId};
use crate::{ErrorCode, MAX_FRAME_BYTES, MAX_SDP_BYTES};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub enum Role {
    Host,
    Guest,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub enum Mode {
    #[default]
    Deck,
    F2f,
}

/// How a slide change is animated: the normal wipe or a cross-fade jump.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub enum How {
    #[default]
    #[serde(alias = "")]
    Step,
    Jump,
}

/// Per-participant connection state shown as a tile badge.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub enum ConnState {
    #[default]
    Ok,
    Weak,
    Reconnecting,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Caps {
    /// Client can send and receive media (false for stubbed tests).
    #[serde(default)]
    pub media: bool,
    /// Client offers RED for audio.
    #[serde(default)]
    pub red: bool,
    /// Client sends simulcast.
    #[serde(default)]
    pub simulcast: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Tile {
    pub pid: Pid,
    pub w: u32,
    pub h: u32,
}

/// One quality sample, sent every 5 s (spec 11.4). All fields optional.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct StatsSample {
    /// Round trip to the server, ms.
    pub rtt: Option<f32>,
    /// Fraction of packets lost, uplink (as reported by the server via RTCP).
    pub loss_up: Option<f32>,
    /// Fraction of packets lost, downlink.
    pub loss_down: Option<f32>,
    /// Audio jitter, ms.
    pub jitter: Option<f32>,
    /// Sending bitrate, kbit/s.
    pub kbps_up: Option<f32>,
    /// Receiving bitrate, kbit/s.
    pub kbps_down: Option<f32>,
    /// Available outgoing bitrate estimated by the browser, kbit/s.
    pub avail_out: Option<f32>,
    /// Frames decoded per second over all remote video.
    pub fps_down: Option<f32>,
    /// Freezes in the last interval.
    pub freezes: Option<u32>,
    /// Concealed audio samples / total samples in the interval.
    pub concealed: Option<f32>,
    /// Selected candidate type: host, srflx, prflx, relay.
    pub cand: Option<String>,
    /// Relay protocol if relayed: udp, tcp, tls.
    pub relay: Option<String>,
    /// qualityLimitationReason of the camera sender.
    pub qlr: Option<String>,
    /// Audio jitter buffer delay, ms.
    pub jb_audio: Option<f32>,
    /// Engine grade for up- and downlink.
    pub grade_up: Option<String>,
    pub grade_down: Option<String>,
    /// Browser family, e.g. "chrome".
    pub browser: Option<String>,
    /// Time from "Jetzt beitreten" to the first remote audio, ms (reported once).
    pub join_ms: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum ClientMsg {
    Hello {
        proto: u32,
        room: String,
        #[serde(default)]
        name: String,
        #[serde(default)]
        token: Option<String>,
        #[serde(default)]
        build: String,
        #[serde(default)]
        caps: Caps,
        /// The deck version this page shows (deviation 27); a host's pins the call to it. Empty from
        /// older clients.
        #[serde(default, skip_serializing_if = "String::is_empty")]
        deck: String,
    },
    /// Guest: ask to be admitted. Host: start (or rejoin) the call.
    Knock,
    Admit {
        pid: Pid,
    },
    Deny {
        pid: Pid,
    },
    Offer {
        sdp: String,
        r#gen: u32,
        #[serde(default)]
        ice_restart: bool,
    },
    Candidate {
        candidate: String,
        r#gen: u32,
    },
    Media {
        mic: bool,
        cam: bool,
    },
    Layout {
        tiles: Vec<Tile>,
    },
    Present {
        slide: u32,
        mode: Mode,
        #[serde(default)]
        how: How,
    },
    Stats {
        #[serde(default)]
        s: StatsSample,
    },
    Sync {
        rev: u64,
    },
    Leave {
        #[serde(default)]
        reason: String,
    },
    End,
    Ping {
        ts: f64,
    },
    /// Display name change in the green room or the call.
    Name {
        name: String,
    },
    /// Host: the offer price on the price slide changed.
    Price {
        price: Price,
    },
    /// Host: where his own video sits on the others' screens on a tight slide (deviation 28); without
    /// `at`, back to the slide's default place.
    Place {
        slide: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        at: Option<Place>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct IceServer {
    pub urls: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Limits {
    pub max_participants: u32,
    /// Whether the server runs a media plane (false only in control-plane-only test builds).
    pub media: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Member {
    pub pid: Pid,
    pub name: String,
    pub role: Role,
    pub mic: bool,
    pub cam: bool,
    #[serde(default)]
    pub conn: ConnState,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Presentation {
    pub slide: u32,
    pub mode: Mode,
    pub how: How,
    /// Server time in ms when the state was set.
    pub at: u64,
}

/// The offer price shown on the price slide (spec 13, deviation 26): the computed figures and, since the
/// owner wants the buyer to see why, the inputs behind them (`why`), shown on the slide as the explanation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Price {
    /// Full price incl. VAT, euro cents.
    pub total: u32,
    /// Offered price incl. VAT, euro cents (at most `total`).
    pub offer: u32,
    /// Monthly instalment for `offer`, whole euros.
    pub monthly: u32,
    /// Monthly instalment for `total`, whole euros (shown struck through).
    pub list_monthly: u32,
    /// Number of instalments.
    pub months: u32,
    /// Effective annual interest of the instalments, tenths of a percent.
    pub apr_tenths: u32,
    /// Why this price: the chosen levels, the age and what each takes off. Absent from older presenters:
    /// the slide then shows the card without the explanation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub why: Option<PriceWhy>,
}

/// The four qualification levels (1..=10), keyed as in the panel.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Levels {
    pub work: u32,
    pub degree: u32,
    pub skill: u32,
    pub english: u32,
}

/// What each factor takes off the price, euro cents (`age` is 0 without an age).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Amounts {
    pub work: u32,
    pub degree: u32,
    pub skill: u32,
    pub english: u32,
    pub age: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
/// The explanation shown to everyone on the price slide: what the presenter chose, and (when the price
/// rule is a sum) what each factor takes off. Unknown keys are dropped when parsing, so the server
/// forwards exactly these fields.
pub struct PriceWhy {
    /// Age in years (18..=35), or null when none (or no valid one) is entered.
    pub age: Option<u32>,
    pub levels: Levels,
    /// Per-factor amounts; absent when the price rule is not a sum of per-factor amounts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub amounts: Option<Amounts>,
}

impl PriceWhy {
    /// Levels 1..=10, age none or 18..=35, each amount and their sum at most `total`, no age amount
    /// without an age.
    pub fn valid(&self, total: u32) -> bool {
        let l = &self.levels;
        let levels_ok = [l.work, l.degree, l.skill, l.english].iter().all(|v| (1..=10).contains(v));
        let age_ok = self.age.is_none_or(|a| (18..=35).contains(&a));
        let amounts_ok = self.amounts.is_none_or(|a| {
            let all = [a.work, a.degree, a.skill, a.english, a.age];
            all.iter().all(|v| *v <= total)
                && all.iter().map(|v| u64::from(*v)).sum::<u64>() <= u64::from(total)
                && (self.age.is_some() || a.age == 0)
        });
        levels_ok && age_ok && amounts_ok
    }
}

impl Price {
    /// Bounds a client-sent price must meet.
    pub fn valid(&self) -> bool {
        self.total <= 10_000_000
            && self.offer <= self.total
            && self.monthly <= 1_000_000
            && self.list_monthly <= 1_000_000
            && (1..=120).contains(&self.months)
            && self.apr_tenths <= 1000
            && self.why.is_none_or(|w| w.valid(self.total))
    }
}

/// Smallest diameter of the presenter's video place on a slide, in slide pixels (1920x1080).
pub const PLACE_MIN_D: u32 = 120;
/// Largest diameter of the presenter's video place on a slide, in slide pixels.
pub const PLACE_MAX_D: u32 = 640;
/// Slide size the place is measured in.
pub const SLIDE_W: u32 = 1920;
pub const SLIDE_H: u32 = 1080;

/// Where the presenter's video sits on the others' screens on a tight slide (deviation 28): centre and
/// diameter in slide pixels (1920x1080), so every screen size shows it at the same slide-relative spot.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Place {
    pub x: u32,
    pub y: u32,
    pub d: u32,
}

impl Place {
    /// The circle lies inside the slide and its size is within the documented bounds.
    pub fn valid(&self) -> bool {
        (PLACE_MIN_D..=PLACE_MAX_D).contains(&self.d)
            && 2 * self.x >= self.d
            && 2 * self.x + self.d <= 2 * SLIDE_W
            && 2 * self.y >= self.d
            && 2 * self.y + self.d <= 2 * SLIDE_H
    }
}

/// A moved place of one slide, as carried in `joined`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct SlidePlace {
    pub slide: u32,
    pub at: Place,
}

/// Most slides a deck may have (the server's deck limit); a place for a higher index is refused.
pub const MAX_PLACE_SLIDE: u32 = 1000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct SlotBinding {
    pub slot: u32,
    pub pid: Pid,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Speaker {
    pub pid: Pid,
    /// 0..=100
    pub level: u8,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct LayerCtl {
    pub rid: String,
    pub active: bool,
    pub max_bitrate: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum ServerMsg {
    Welcome {
        pid: Pid,
        session: String,
        role: Role,
        ice_servers: Vec<IceServer>,
        server_time: u64,
        limits: Limits,
        room: RoomId,
        /// Identifies the server process. A client that sees it change rebuilds its media transport.
        #[serde(default)]
        epoch: String,
        /// Optional protocol features this server understands (`price`). Absent on older servers.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        features: Vec<String>,
    },
    Waiting {
        host_online: bool,
    },
    Knock {
        pid: Pid,
        name: String,
    },
    KnockGone {
        pid: Pid,
    },
    Denied,
    Joined {
        rev: u64,
        call: CallId,
        roster: Vec<Member>,
        presentation: Presentation,
        slots: Vec<SlotBinding>,
        session: String,
        /// The current offer price, once the host has set one in this call.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        price: Option<Price>,
        /// The deck version this call is pinned to (deviation 27), absent when unknown.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        deck: Option<String>,
        /// The presenter's moved video places in this call (deviation 28), by slide; absent when none.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        places: Vec<SlidePlace>,
    },
    Roster {
        rev: u64,
        joined: Vec<Member>,
        left: Vec<Left>,
        updated: Vec<Member>,
    },
    Slots {
        rev: u64,
        map: Vec<SlotBinding>,
    },
    Answer {
        sdp: String,
        r#gen: u32,
    },
    Presentation {
        rev: u64,
        slide: u32,
        mode: Mode,
        how: How,
        at: u64,
    },
    Speakers {
        list: Vec<Speaker>,
    },
    Publish {
        layers: Vec<LayerCtl>,
        /// Capture and send the top layer at 1920x1080 (spec 9.4, HD mode in a call of two).
        #[serde(default)]
        hd: bool,
    },
    Conn {
        pid: Pid,
        state: ConnState,
    },
    Error {
        code: ErrorCode,
        fatal: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        retry_ms: Option<u32>,
    },
    GoingAway {
        retry_ms: u32,
    },
    Ended {
        by: Option<Pid>,
    },
    Pong {
        ts: f64,
        server_time: u64,
    },
    /// Per-participant quality summary for the presenter overlay (host only, every 5 s).
    Quality {
        list: Vec<QualityRow>,
    },
    /// The offer price changed. Carries no `rev`: it is a full state on its own, so older clients
    /// that ignore it see no revision gap.
    Price {
        price: Price,
    },
    /// The presenter moved or resized his video on a tight slide (deviation 28); without `at`, back to the
    /// slide's default place. No `rev`, like `price`.
    Place {
        slide: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        at: Option<Place>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Left {
    pub pid: Pid,
    /// `leave` (hung up), `timeout`, `denied`, `ended`.
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct QualityRow {
    pub pid: Pid,
    pub s: StatsSample,
    /// Video layer the server currently sends of this participant to the host ("q","h","f","-").
    pub layer: String,
    /// Server-side downlink estimate for this participant, kbit/s.
    pub est: Option<u32>,
}

/// Every client message type, for the protocol document check.
pub const CLIENT_TYPES: &[&str] = &[
    "hello",
    "knock",
    "admit",
    "deny",
    "offer",
    "candidate",
    "media",
    "layout",
    "present",
    "stats",
    "sync",
    "leave",
    "end",
    "ping",
    "name",
    "price",
    "place",
];
/// Every server message type, for the protocol document check.
pub const SERVER_TYPES: &[&str] = &[
    "welcome",
    "waiting",
    "knock",
    "knock_gone",
    "denied",
    "joined",
    "roster",
    "slots",
    "answer",
    "presentation",
    "speakers",
    "publish",
    "conn",
    "error",
    "going_away",
    "ended",
    "pong",
    "quality",
    "price",
    "place",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ParseError {
    TooLarge,
    NotJson,
    UnknownType,
    Invalid,
}

impl ParseError {
    pub fn code(self) -> ErrorCode {
        ErrorCode::BadMessage
    }
}

/// Parses and validates one client frame.
pub fn parse_client(text: &str) -> Result<ClientMsg, ParseError> {
    if text.len() > MAX_FRAME_BYTES {
        return Err(ParseError::TooLarge);
    }
    let v: serde_json::Value = serde_json::from_str(text).map_err(|_| ParseError::NotJson)?;
    let t = v.get("t").and_then(|t| t.as_str()).ok_or(ParseError::Invalid)?;
    if !CLIENT_TYPES.contains(&t) {
        return Err(ParseError::UnknownType);
    }
    let m: ClientMsg = serde_json::from_value(v).map_err(|_| ParseError::Invalid)?;
    validate(&m)?;
    Ok(m)
}

fn validate(m: &ClientMsg) -> Result<(), ParseError> {
    let ok = match m {
        ClientMsg::Hello { room, name, token, build, deck, .. } => {
            room.len() <= 32
                && name.len() <= 400
                && build.len() <= 64
                && (deck.is_empty() || deck_id_ok(deck))
                && token.as_ref().is_none_or(|t| t.len() <= crate::token::MAX_TOKEN_BYTES)
        }
        ClientMsg::Offer { sdp, .. } => sdp.len() <= MAX_SDP_BYTES,
        ClientMsg::Candidate { candidate, .. } => candidate.len() <= 1024,
        ClientMsg::Layout { tiles } => tiles.len() <= 16 && tiles.iter().all(|t| t.w <= 16384 && t.h <= 16384),
        ClientMsg::Present { slide, .. } => *slide < 1000,
        ClientMsg::Leave { reason } => reason.len() <= 64,
        ClientMsg::Ping { ts } => ts.is_finite(),
        ClientMsg::Name { name } => name.len() <= 400,
        ClientMsg::Price { price } => price.valid(),
        ClientMsg::Place { slide, at } => *slide < MAX_PLACE_SLIDE && at.is_none_or(|p| p.valid()),
        ClientMsg::Stats { s } => [&s.cand, &s.relay, &s.qlr, &s.grade_up, &s.grade_down, &s.browser]
            .iter()
            .all(|f| f.as_ref().is_none_or(|v| v.len() <= 16)),
        _ => true,
    };
    if ok { Ok(()) } else { Err(ParseError::Invalid) }
}

/// Room id as given by a client; parsed separately so a malformed id yields `room_not_found`.
pub fn parse_room(s: &str) -> Option<RoomId> {
    RoomId::parse(s)
}

impl ServerMsg {
    pub fn to_json(&self) -> String {
        serde_json::to_string(self).unwrap_or_else(|_| "{\"t\":\"error\",\"code\":\"internal\",\"fatal\":false}".into())
    }

    pub fn error(code: ErrorCode) -> Self {
        ServerMsg::Error { code, fatal: code.fatal(), retry_ms: None }
    }

    /// The room revision this message carries, if it is state-changing.
    pub fn rev(&self) -> Option<u64> {
        match self {
            ServerMsg::Joined { rev, .. } | ServerMsg::Roster { rev, .. } | ServerMsg::Presentation { rev, .. } => {
                Some(*rev)
            }
            _ => None,
        }
    }
}

/// A deck version id: `builtin`, or 1..=40 characters of `a-z`, `0-9` and `-` (deviation 27).
pub fn deck_id_ok(id: &str) -> bool {
    !id.is_empty() && id.len() <= 40 && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

impl ClientMsg {
    pub fn to_json(&self) -> String {
        serde_json::to_string(self).unwrap_or_default()
    }
}

/// Helper for clients: the call id inside a `joined` message.
pub fn joined_call(m: &ServerMsg) -> Option<&CallId> {
    if let ServerMsg::Joined { call, .. } = m { Some(call) } else { None }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hello_round_trip_with_camel_case() {
        let m = ClientMsg::Offer { sdp: "v=0".into(), r#gen: 3, ice_restart: true };
        let j = m.to_json();
        assert!(j.contains("\"iceRestart\":true"), "{j}");
        assert!(j.contains("\"t\":\"offer\""));
        assert_eq!(parse_client(&j).unwrap(), m);
    }

    #[test]
    fn unknown_fields_are_ignored_unknown_types_rejected() {
        let m = parse_client(r#"{"t":"knock","extra":1}"#).unwrap();
        assert_eq!(m, ClientMsg::Knock);
        assert_eq!(parse_client(r#"{"t":"fly"}"#), Err(ParseError::UnknownType));
        assert_eq!(parse_client(r#"{"x":1}"#), Err(ParseError::Invalid));
        assert_eq!(parse_client("nope"), Err(ParseError::NotJson));
        assert_eq!(parse_client(r#"{"t":"admit","pid":"<b>"}"#), Err(ParseError::Invalid));
    }

    #[test]
    fn limits_are_enforced() {
        let big = format!(r#"{{"t":"offer","sdp":"{}","gen":1}}"#, "a".repeat(MAX_SDP_BYTES + 1));
        assert_eq!(parse_client(&big), Err(ParseError::Invalid));
        let huge = "x".repeat(MAX_FRAME_BYTES + 1);
        assert_eq!(parse_client(&huge), Err(ParseError::TooLarge));
        assert_eq!(parse_client(r#"{"t":"present","slide":5000,"mode":"deck"}"#), Err(ParseError::Invalid));
    }

    #[test]
    fn price_is_bounded_and_round_trips() {
        let j = r#"{"t":"price","price":{"total":119900,"offer":93233,"monthly":83,"listMonthly":107,"months":12,"aprTenths":130}}"#;
        let m = parse_client(j).unwrap();
        let ClientMsg::Price { price } = m else { panic!("{m:?}") };
        assert_eq!((price.total, price.offer, price.list_monthly, price.apr_tenths), (119900, 93233, 107, 130));
        let over =
            r#"{"t":"price","price":{"total":100,"offer":101,"monthly":1,"listMonthly":1,"months":12,"aprTenths":0}}"#;
        assert_eq!(parse_client(over), Err(ParseError::Invalid));
        let months =
            r#"{"t":"price","price":{"total":100,"offer":10,"monthly":1,"listMonthly":1,"months":0,"aprTenths":0}}"#;
        assert_eq!(parse_client(months), Err(ParseError::Invalid));
        assert_eq!(parse_client(r#"{"t":"price","price":{"total":-1}}"#), Err(ParseError::Invalid));
        assert_eq!(price.why, None, "without an explanation (older presenters)");
        let why = r#"{"t":"price","price":{"total":119900,"offer":87233,"monthly":78,"listMonthly":107,"months":12,"aprTenths":130,
            "why":{"age":18,"levels":{"work":5,"degree":5,"skill":5,"english":5},
            "amounts":{"work":6667,"degree":6667,"skill":6667,"english":6666,"age":6000}}}}"#;
        let ClientMsg::Price { price: p2 } = parse_client(why).unwrap() else { panic!() };
        assert_eq!(p2.why.and_then(|w| w.age), Some(18));
        let bad = [
            why.replace(r#""age":18"#, r#""age":17"#),
            why.replace(r#""work":5"#, r#""work":11"#),
            why.replace(r#""skill":5"#, r#""skill":0"#),
            why.replace(r#""age":6000"#, r#""age":200000"#),
            why.replace(r#""work":6667"#, r#""work":119900"#),
            why.replace(r#""age":18,"#, r#""age":null,"#),
        ];
        for b in &bad {
            assert_eq!(parse_client(b), Err(ParseError::Invalid), "{b}");
        }
        let no_amounts = r#"{"t":"price","price":{"total":119900,"offer":93233,"monthly":83,"listMonthly":107,"months":12,"aprTenths":130,
            "why":{"age":null,"levels":{"work":5,"degree":5,"skill":5,"english":5}}}}"#;
        let ClientMsg::Price { price: p3 } = parse_client(no_amounts).unwrap() else { panic!() };
        assert_eq!(p3.why.map(|w| w.amounts), Some(None), "levels without amounts are fine");
        let s = ServerMsg::Price { price }.to_json();
        assert!(s.starts_with(r#"{"t":"price","price":{"total":119900"#), "{s}");
        assert_eq!(ServerMsg::Price { price }.rev(), None);
    }

    #[test]
    fn place_is_bounded_and_round_trips() {
        let m = parse_client(r#"{"t":"place","slide":4,"at":{"x":1500,"y":400,"d":300}}"#).unwrap();
        assert_eq!(m, ClientMsg::Place { slide: 4, at: Some(Place { x: 1500, y: 400, d: 300 }) });
        assert_eq!(parse_client(r#"{"t":"place","slide":4}"#).unwrap(), ClientMsg::Place { slide: 4, at: None });
        // On the edges: still inside.
        for ok in [(60, 60, 120), (1860, 1020, 120), (320, 320, 640), (1600, 760, 640)] {
            assert!(Place { x: ok.0, y: ok.1, d: ok.2 }.valid(), "{ok:?}");
        }
        for bad in [
            r#"{"t":"place","slide":4,"at":{"x":59,"y":400,"d":120}}"#,
            r#"{"t":"place","slide":4,"at":{"x":1861,"y":400,"d":120}}"#,
            r#"{"t":"place","slide":4,"at":{"x":900,"y":59,"d":120}}"#,
            r#"{"t":"place","slide":4,"at":{"x":900,"y":1021,"d":120}}"#,
            r#"{"t":"place","slide":4,"at":{"x":900,"y":500,"d":119}}"#,
            r#"{"t":"place","slide":4,"at":{"x":900,"y":500,"d":641}}"#,
            r#"{"t":"place","slide":1000,"at":{"x":900,"y":500,"d":300}}"#,
            r#"{"t":"place","slide":4,"at":{"x":-5,"y":500,"d":300}}"#,
            r#"{"t":"place","slide":4,"at":{"x":900.5,"y":500,"d":300}}"#,
            r#"{"t":"place","slide":4,"at":{"x":900,"y":500}}"#,
            r#"{"t":"place","at":{"x":900,"y":500,"d":300}}"#,
        ] {
            assert_eq!(parse_client(bad), Err(ParseError::Invalid), "{bad}");
        }
        let s = ServerMsg::Place { slide: 4, at: Some(Place { x: 1500, y: 400, d: 300 }) }.to_json();
        assert_eq!(s, r#"{"t":"place","slide":4,"at":{"x":1500,"y":400,"d":300}}"#);
        assert_eq!(ServerMsg::Place { slide: 4, at: None }.to_json(), r#"{"t":"place","slide":4}"#);
        assert_eq!(ServerMsg::Place { slide: 4, at: None }.rev(), None);
    }

    #[test]
    fn how_accepts_empty_string_from_prototype() {
        let m = parse_client(r#"{"t":"present","slide":2,"mode":"deck","how":""}"#).unwrap();
        assert_eq!(m, ClientMsg::Present { slide: 2, mode: Mode::Deck, how: How::Step });
    }

    #[test]
    fn server_messages_serialize() {
        let m = ServerMsg::Error { code: ErrorCode::RoomFull, fatal: true, retry_ms: None };
        assert_eq!(m.to_json(), r#"{"t":"error","code":"room_full","fatal":true}"#);
        let g = ServerMsg::GoingAway { retry_ms: 500 };
        assert_eq!(g.to_json(), r#"{"t":"going_away","retryMs":500}"#);
        let back: ServerMsg = serde_json::from_str(&g.to_json()).unwrap();
        assert_eq!(back, g);
    }

    #[test]
    fn type_lists_match_enums() {
        for t in CLIENT_TYPES {
            let probe = format!(r#"{{"t":"{t}"}}"#);
            assert_ne!(parse_client(&probe), Err(ParseError::UnknownType), "{t}");
        }
    }

    #[test]
    fn protocol_doc_lists_every_message() {
        let doc = include_str!("../../../docs/PROTOCOL.md");
        for t in CLIENT_TYPES.iter().chain(SERVER_TYPES) {
            assert!(doc.contains(&format!("`{t}`")), "docs/PROTOCOL.md does not document `{t}`");
        }
        for c in ErrorCode::ALL {
            assert!(doc.contains(&format!("`{}`", c.as_str())), "PROTOCOL.md misses error code {}", c.as_str());
        }
    }
}
