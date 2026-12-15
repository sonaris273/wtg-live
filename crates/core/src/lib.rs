//! Client session engine of WTG Live (spec 10.1, 10.2, 11.4, 12), sans-IO.
//!
//! `Engine::handle(now, input) -> Vec<Command>`. The browser shell (TypeScript) executes the
//! commands (WebSocket, RTCPeerConnection, timers, storage, view updates) and feeds events back.
//! The engine performs no IO and never reads the clock: `now` is passed in (milliseconds from
//! a monotonic clock). It is compiled natively for tests and simulation, and to WASM for the
//! browser (`--features wasm`). Inputs and commands are exported as TypeScript types (`--features ts`).
#![cfg_attr(test, allow(clippy::unwrap_used, clippy::expect_used, clippy::panic))]

mod engine;
pub mod quality;
#[cfg(feature = "wasm")]
mod wasm;

pub use engine::Engine;
pub use quality::Grade;

use serde::{Deserialize, Serialize};
use wtg_proto::{
    How, IceServer, LayerCtl, Member, Mode, Pid, Place, Price, QualityRow, Role, SlotBinding, Speaker, StatsSample,
    Tile,
};

/// Reconnect backoff bounds (spec 12.2).
pub const BACKOFF_MIN_MS: f64 = 250.0;
pub const BACKOFF_MAX_MS: f64 = 8000.0;
/// Application-level ping interval and the silence after which the socket counts as dead (spec 8.1).
pub const PING_MS: f64 = 5000.0;
pub const SILENCE_MS: f64 = 15000.0;
/// Recovery is silent for this long; afterwards the UI says what is happening (spec 12.1).
pub const QUIET_MS: f64 = 2000.0;
/// ICE `disconnected` is given this long before an ICE restart.
pub const ICE_WAIT_MS: f64 = 2000.0;
/// An ICE restart that does not connect within this time counts as failed.
pub const ICE_RESTART_TIMEOUT_MS: f64 = 6000.0;
/// After this long without media the user gets a "Nochmal versuchen" button.
pub const MEDIA_GIVE_UP_MS: f64 = 60000.0;
/// Interval of the `stats` report to the server (spec 8.4).
pub const STATS_REPORT_MS: f64 = 5000.0;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case", rename_all_fields = "camelCase")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub enum Input {
    /// Configuration from the page. Does not connect yet.
    Init {
        url: String,
        room: String,
        name: String,
        host_token: Option<String>,
        session_token: Option<String>,
        build: String,
        /// The browser can do WebRTC and the shell will run media.
        media: bool,
        /// Random seed for backoff jitter.
        seed: u32,
        red: bool,
        simulcast: bool,
        /// The deck version this page shows (deviation 27); sent in `hello`. Empty: unknown.
        #[serde(default)]
        deck: String,
    },
    /// Open the control connection (green room opens; transport pre-warms).
    Connect,
    /// The user wants in: guest knocks, host starts the call.
    Knock,
    Admit {
        pid: Pid,
    },
    Deny {
        pid: Pid,
    },
    /// Host: the local presentation changed.
    Present {
        slide: u32,
        mode: Mode,
        how: How,
    },
    MediaState {
        mic: bool,
        cam: bool,
    },
    Name {
        name: String,
    },
    /// Host: the offer price changed (only the computed figures, deviation 26).
    Price {
        price: Price,
    },
    /// Host: his video's place on the others' screens on a tight slide (deviation 28); `None`: the default.
    Place {
        slide: u32,
        at: Option<Place>,
    },
    Layout {
        tiles: Vec<Tile>,
    },
    /// Deliberate hang-up (host: ends the call for everyone).
    Hangup,
    /// Page is being unloaded (reload or close).
    Unload,
    /// "Nochmal versuchen".
    Retry,
    WsOpened,
    WsMessage {
        text: String,
    },
    /// The socket closed without the engine asking for it.
    WsClosed,
    Timer {
        id: String,
    },
    /// The browser reports that the network is back (`online` event, connection change).
    Online,
    Visibility {
        visible: bool,
    },
    /// The shell created an offer for `gen`.
    OfferReady {
        r#gen: u32,
        sdp: String,
    },
    /// Applying the answer or creating the offer failed.
    NegotiationFailed {
        r#gen: u32,
    },
    /// RTCPeerConnection.connectionState.
    PcState {
        state: String,
    },
    /// One `getStats` sample per second.
    Stats {
        s: StatsSample,
        local: LocalStats,
    },
    /// First remote audio arrived; `ms` since the user pressed "Jetzt beitreten".
    FirstAudio {
        ms: u32,
    },
}

/// Local-only numbers from `getStats` used by the quality controller (not sent to the server).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct LocalStats {
    /// Concealed audio samples / total samples in the last second.
    pub concealed1s: Option<f32>,
    /// Packets lost / expected, downlink, last second.
    pub loss_down1s: Option<f32>,
    /// Packets lost / expected, uplink (remote-inbound-rtp), last second.
    pub loss_up1s: Option<f32>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub enum Phase {
    Idle,
    Connecting,
    GreenRoom,
    Knocking,
    InCall,
    Reconnecting,
    Ended,
    Failed,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub enum MediaPhase {
    Off,
    New,
    Connecting,
    Connected,
    Restarting,
    Failed,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub enum Banner {
    /// Control connection lost for more than 2 s.
    Restoring,
    /// Media transport re-establishing for more than 2 s.
    Reconnecting,
    /// The presenter's connection is gone (guests).
    HostAway,
    /// Media failed for a long time: offer "Nochmal versuchen".
    Failed,
    /// Own camera upload paused by the audio-first policy.
    UplinkPaused,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct KnockCard {
    pub pid: Pid,
    pub name: String,
}

/// Everything the UI shows about the session. Sent whenever it changes; idempotent.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct View {
    pub phase: Phase,
    pub role: Option<Role>,
    pub pid: Option<Pid>,
    /// Admitted participants including oneself, in server order.
    pub roster: Vec<Member>,
    pub knocks: Vec<KnockCard>,
    pub host_online: bool,
    pub banner: Option<Banner>,
    /// A message key: an error code (`room_full`, …), `denied`, `ended`, `call_ended`.
    pub notice: Option<String>,
    /// Whether the user asked to join (guest knocked / host started) and has not left.
    pub wants_call: bool,
    pub media: MediaPhase,
    pub grade_up: Grade,
    pub grade_down: Grade,
    /// All incoming video paused by the audio-first policy.
    pub video_paused: bool,
    /// Round trip to the server (ms), from ping/pong.
    pub rtt: Option<f64>,
    /// Estimated server clock minus local clock (ms).
    pub clock_offset: Option<f64>,
}

/// Parameters for the camera and microphone senders, set by the quality controller.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct SendParams {
    /// Whether the camera upload is active at all.
    pub video: bool,
    /// Cap on the total video bitrate, bit/s.
    pub max_bitrate: u32,
    /// Max frame rate.
    pub max_fps: u32,
    /// Capture height to request (CPU limitation lowers this).
    pub capture_height: u32,
    /// Opus target bitrate, bit/s.
    pub audio_bitrate: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "cmd", rename_all = "snake_case", rename_all_fields = "camelCase")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub enum Command {
    WsOpen {
        url: String,
    },
    WsSend {
        text: String,
    },
    /// Close the socket. The shell must not report `WsClosed` for a close the engine asked for.
    WsClose,
    SetTimer {
        id: String,
        ms: f64,
    },
    CancelTimer {
        id: String,
    },
    /// Persist (`Some`) or forget (`None`) a token: `session` (sessionStorage) or `host` (localStorage).
    Store {
        key: String,
        value: Option<String>,
    },
    View {
        view: View,
    },
    /// Apply this presentation state (guests always; the host after a reload).
    Present {
        slide: u32,
        mode: Mode,
        how: How,
        at: u64,
    },
    /// Show this offer price on the price slide (guests; `None`: the host has not set one in this call).
    Price {
        price: Option<Price>,
    },
    /// Every moved place of this call (deviation 28), on entering it; slides not listed use their default.
    Places {
        list: Vec<wtg_proto::SlidePlace>,
    },
    /// The presenter moved his video on a tight slide (guests); `None`: back to the slide's default.
    Place {
        slide: u32,
        at: Option<Place>,
    },
    /// The call is pinned to another deck version than this page shows (deviation 27): load that one.
    Deck {
        deck: String,
    },
    /// Entered the call (`first`: for the first time on this page).
    Joined {
        first: bool,
    },
    /// A short message; `key` names a text in `de.toast`.
    Toast {
        key: String,
        name: Option<String>,
    },
    Slots {
        map: Vec<SlotBinding>,
    },
    Speakers {
        list: Vec<Speaker>,
    },
    Quality {
        list: Vec<QualityRow>,
    },
    /// Create the RTCPeerConnection with all transceivers (send audio, send video, `slots` receive pairs).
    PcCreate {
        ice_servers: Vec<IceServer>,
        red: bool,
        simulcast: bool,
    },
    /// Create an offer (adding receive slots up to `slots` first); report it with `OfferReady`.
    PcOffer {
        r#gen: u32,
        ice_restart: bool,
        slots: u32,
    },
    PcAnswer {
        sdp: String,
        r#gen: u32,
    },
    PcClose,
    /// Activate or deactivate the send encodings (inactive in the green room).
    PcSendActive {
        active: bool,
    },
    /// Simulcast layers to send (from the server's `publish`).
    PcPublish {
        layers: Vec<LayerCtl>,
        /// Send the top layer at 1080p (spec 9.4, HD mode).
        hd: bool,
    },
    /// Uplink parameters from the quality controller.
    PcSendParams {
        params: SendParams,
    },
    /// Audio jitter buffer target for all receivers, ms (0 = browser default).
    PcJitterTarget {
        ms: u32,
    },
    /// Reload the page (old client).
    Reload,
    Log {
        msg: String,
    },
}

#[cfg(feature = "ts")]
pub fn typescript() -> String {
    use ts_rs::{Config, TS};
    let cfg = Config::default();
    let decls = [
        Input::decl(&cfg),
        LocalStats::decl(&cfg),
        Phase::decl(&cfg),
        MediaPhase::decl(&cfg),
        Banner::decl(&cfg),
        Grade::decl(&cfg),
        KnockCard::decl(&cfg),
        View::decl(&cfg),
        SendParams::decl(&cfg),
        Command::decl(&cfg),
        <wtg_proto::Role as TS>::decl(&cfg),
        <wtg_proto::Mode as TS>::decl(&cfg),
        <wtg_proto::How as TS>::decl(&cfg),
        <wtg_proto::ConnState as TS>::decl(&cfg),
        <wtg_proto::Tile as TS>::decl(&cfg),
        <wtg_proto::StatsSample as TS>::decl(&cfg),
        <wtg_proto::IceServer as TS>::decl(&cfg),
        <wtg_proto::Member as TS>::decl(&cfg),
        <wtg_proto::SlotBinding as TS>::decl(&cfg),
        <wtg_proto::Speaker as TS>::decl(&cfg),
        <wtg_proto::LayerCtl as TS>::decl(&cfg),
        <wtg_proto::QualityRow as TS>::decl(&cfg),
        <wtg_proto::Price as TS>::decl(&cfg),
        <wtg_proto::Place as TS>::decl(&cfg),
        <wtg_proto::SlidePlace as TS>::decl(&cfg),
        <wtg_proto::PriceWhy as TS>::decl(&cfg),
        <wtg_proto::Levels as TS>::decl(&cfg),
        <wtg_proto::Amounts as TS>::decl(&cfg),
        <wtg_proto::ErrorCode as TS>::decl(&cfg),
    ];
    let mut out = String::from(
        "// Generated from crates/core by `cargo test -p wtg-core --features ts`. Do not edit by hand.\n\n",
    );
    out.push_str("export type Pid = string;\n\n");
    for d in decls {
        out.push_str("export ");
        out.push_str(&d);
        out.push_str("\n\n");
    }
    out
}

#[cfg(test)]
mod tests;
