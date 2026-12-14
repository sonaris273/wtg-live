//! Identifiers. Room ids use the prototype's unambiguous alphabet and are shown as `xxxx-xxxx-xxxx`.

use serde::{Deserialize, Serialize};
use std::fmt;

/// The prototype's unambiguous alphabet (no `i`, `l`, `o`, `0`, `1`).
pub const ALPHABET: &[u8; 31] = b"abcdefghjkmnpqrstuvwxyz23456789";

/// Maps random bytes to alphabet characters. Uses rejection sampling so every character is
/// equally likely; `bytes` must provide enough entropy (callers pass at least 2x `n` bytes).
pub fn chars_from_bytes(bytes: &[u8], n: usize) -> String {
    let mut out = String::with_capacity(n);
    for &b in bytes {
        if out.len() == n {
            break;
        }
        // 248 = 8 * 31: values above are rejected to avoid modulo bias.
        if b < 248 {
            out.push(ALPHABET[(b % 31) as usize] as char);
        }
    }
    // Extremely unlikely fallback when too many bytes were rejected: fill deterministically.
    let mut i = 0usize;
    while out.len() < n {
        out.push(ALPHABET[(bytes.get(i).copied().unwrap_or(0) % 31) as usize] as char);
        i += 1;
    }
    out
}

fn is_alpha(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|b| ALPHABET.contains(&b))
}

macro_rules! id_type {
    ($name:ident, $len:expr, $doc:expr) => {
        #[doc = $doc]
        #[derive(Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
        #[serde(try_from = "String", into = "String")]
        #[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(type = "string"))]
        pub struct $name(String);

        impl $name {
            pub const LEN: usize = $len;

            /// Parses and validates an id received from the network.
            pub fn parse(s: &str) -> Option<Self> {
                let s = s.trim().to_ascii_lowercase().replace('-', "");
                if is_alpha(&s, $len) { Some(Self(s)) } else { None }
            }

            /// Creates an id from random bytes (at least `2 * LEN` bytes recommended).
            pub fn from_random(bytes: &[u8]) -> Self {
                Self(chars_from_bytes(bytes, $len))
            }

            pub fn as_str(&self) -> &str {
                &self.0
            }
        }

        impl TryFrom<String> for $name {
            type Error = String;
            fn try_from(s: String) -> Result<Self, Self::Error> {
                Self::parse(&s).ok_or_else(|| format!("invalid {}", stringify!($name)))
            }
        }

        impl From<$name> for String {
            fn from(v: $name) -> String {
                v.0
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(&self.0)
            }
        }

        impl fmt::Debug for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                write!(f, "{}({})", stringify!($name), self.0)
            }
        }
    };
}

id_type!(RoomId, 12, "Room id: 8 random characters followed by 4 check characters (see `Keys::room_id`).");
id_type!(Pid, 12, "Participant id: server-assigned, random, stable for a session across reconnects.");
id_type!(CallId, 12, "Call id: random, created when the host starts a call.");

impl RoomId {
    /// Display form `xxxx-xxxx-xxxx`.
    pub fn display(&self) -> String {
        let s = &self.0;
        format!("{}-{}-{}", &s[0..4], &s[4..8], &s[8..12])
    }

    /// The random part (first 8 characters).
    pub fn random_part(&self) -> &str {
        &self.0[0..8]
    }

    /// Builds a room id from its two parts without checking the check characters.
    pub(crate) fn from_parts(random: &str, check: &str) -> Option<Self> {
        Self::parse(&format!("{random}{check}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_parse_and_display() {
        let r = RoomId::parse("abcd-efgh-jkmn").unwrap();
        assert_eq!(r.as_str(), "abcdefghjkmn");
        assert_eq!(r.display(), "abcd-efgh-jkmn");
        assert!(RoomId::parse("abcd-efgh-jkm").is_none());
        assert!(RoomId::parse("abcdefghjkm1").is_none(), "1 is not in the alphabet");
        assert!(Pid::parse("ABCDEFGHJKMN").is_some(), "case-insensitive");
    }

    #[test]
    fn random_ids_use_alphabet_only() {
        let bytes: Vec<u8> = (0..=255u8).cycle().take(64).collect();
        let p = Pid::from_random(&bytes);
        assert_eq!(p.as_str().len(), 12);
        assert!(Pid::parse(p.as_str()).is_some());
        let all_rejected = vec![255u8; 30];
        assert_eq!(Pid::from_random(&all_rejected).as_str().len(), 12);
    }

    #[test]
    fn serde_rejects_bad_ids() {
        assert!(serde_json::from_str::<Pid>("\"zzzzzzzzzzzz\"").is_ok());
        assert!(serde_json::from_str::<Pid>("\"<script>\"").is_err());
    }
}
