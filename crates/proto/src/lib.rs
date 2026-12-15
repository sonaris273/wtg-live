//! Wire protocol of WTG Live: control messages, identifiers, error codes and signed tokens.
//!
//! Shared by the server (`wtg-room`, `wtg-server`) and the client engine (`wtg-core`).
//! Everything that arrives from the network is length-limited and validated here before it
//! reaches room logic (spec 12.3). `docs/PROTOCOL.md` is checked against these types by a test.
#![cfg_attr(test, allow(clippy::unwrap_used, clippy::expect_used, clippy::panic))]

pub mod ids;
pub mod msg;
pub mod token;

pub use ids::{ALPHABET, CallId, Pid, RoomId};
pub use msg::*;
pub use token::{AdminPayload, Keys, TokenError, TokenKind, TokenPayload};

/// Protocol version. A client announcing another version is told `proto_version`.
pub const PROTO_VERSION: u32 = 1;

/// Upper bound for one WebSocket text frame from a client.
pub const MAX_FRAME_BYTES: usize = 64 * 1024;
/// Upper bound for an SDP blob.
pub const MAX_SDP_BYTES: usize = 48 * 1024;
/// Upper bound for a display name, in characters.
pub const MAX_NAME_CHARS: usize = 40;
/// Number of receive slots in the first offer (a 4-person call).
pub const INITIAL_SLOTS: u32 = 3;
/// Maximum receive slots (8 participants).
pub const MAX_SLOTS: u32 = 7;

/// Error codes of spec 12.4. Every code maps to one German message and one engine transition.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub enum ErrorCode {
    RoomNotFound,
    RoomFull,
    LobbyFull,
    Denied,
    Unauthorized,
    ProtoVersion,
    RateLimited,
    DuplicateSession,
    BadMessage,
    CallEnded,
    ServerBusy,
    Internal,
}

impl ErrorCode {
    pub const ALL: [ErrorCode; 12] = [
        ErrorCode::RoomNotFound,
        ErrorCode::RoomFull,
        ErrorCode::LobbyFull,
        ErrorCode::Denied,
        ErrorCode::Unauthorized,
        ErrorCode::ProtoVersion,
        ErrorCode::RateLimited,
        ErrorCode::DuplicateSession,
        ErrorCode::BadMessage,
        ErrorCode::CallEnded,
        ErrorCode::ServerBusy,
        ErrorCode::Internal,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            ErrorCode::RoomNotFound => "room_not_found",
            ErrorCode::RoomFull => "room_full",
            ErrorCode::LobbyFull => "lobby_full",
            ErrorCode::Denied => "denied",
            ErrorCode::Unauthorized => "unauthorized",
            ErrorCode::ProtoVersion => "proto_version",
            ErrorCode::RateLimited => "rate_limited",
            ErrorCode::DuplicateSession => "duplicate_session",
            ErrorCode::BadMessage => "bad_message",
            ErrorCode::CallEnded => "call_ended",
            ErrorCode::ServerBusy => "server_busy",
            ErrorCode::Internal => "internal",
        }
    }

    /// Whether the server closes the connection after sending this error.
    pub fn fatal(self) -> bool {
        !matches!(self, ErrorCode::BadMessage | ErrorCode::RateLimited)
    }
}

/// Removes control characters, trims and limits a display name. Returns `None` if nothing is left.
pub fn clean_name(s: &str) -> Option<String> {
    let cleaned: String = s.chars().filter(|c| !c.is_control()).collect();
    let cleaned: String = cleaned.trim().chars().take(MAX_NAME_CHARS).collect();
    let cleaned = cleaned.trim().to_string();
    if cleaned.is_empty() { None } else { Some(cleaned) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_cleaned() {
        assert_eq!(clean_name("  Anna\u{0}\n "), Some("Anna".into()));
        assert_eq!(clean_name("\u{7}\t "), None);
        assert_eq!(clean_name(&"x".repeat(100)).map(|s| s.chars().count()), Some(40));
        assert_eq!(clean_name("<b>Tim</b>"), Some("<b>Tim</b>".into()), "names are text, never HTML");
    }

    #[test]
    fn error_codes_are_complete_and_stable() {
        let names: Vec<_> = ErrorCode::ALL.iter().map(|c| c.as_str()).collect();
        assert_eq!(names.len(), 12);
        for c in ErrorCode::ALL {
            let json = serde_json::to_string(&c).unwrap();
            assert_eq!(json, format!("\"{}\"", c.as_str()));
        }
    }
}
