//! Relay (TURN) credentials for the `welcome` message and `GET /api/ice` (spec 9.1, 16).
//!
//! - `none`: no relay; clients reach the SFU directly over UDP only.
//! - `static-secret`: coturn's `use-auth-secret` scheme (time-limited HMAC-SHA1 credentials).
//! - `cloudflare`: credentials fetched from Cloudflare's TURN service and cached; see `cloudflare.rs`.

use base64::Engine as _;
use hmac::{Hmac, Mac};
use std::sync::RwLock;
use std::time::{SystemTime, UNIX_EPOCH};
use wtg_proto::IceServer;

pub struct Relay {
    mode: String,
    urls: Vec<String>,
    secret: Option<String>,
    ttl_secs: u64,
    /// Cached list for `cloudflare` mode, refreshed in the background.
    pub cached: RwLock<Vec<IceServer>>,
}

impl Relay {
    pub fn new(cfg: &crate::config::Relay) -> Self {
        Relay {
            mode: cfg.mode.clone(),
            urls: cfg.urls.clone(),
            secret: cfg.secret.clone(),
            ttl_secs: cfg.ttl_secs.max(60),
            cached: RwLock::new(vec![]),
        }
    }

    pub fn mode(&self) -> &str {
        &self.mode
    }

    pub fn ice_servers(&self, pid: &str) -> Vec<IceServer> {
        match self.mode.as_str() {
            "static-secret" => {
                let Some(secret) = &self.secret else { return vec![] };
                if self.urls.is_empty() {
                    return vec![];
                }
                let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
                let (username, credential) = coturn_credentials(secret, pid, now + self.ttl_secs);
                vec![IceServer { urls: self.urls.clone(), username: Some(username), credential: Some(credential) }]
            }
            "cloudflare" => self.cached.read().map(|c| c.clone()).unwrap_or_default(),
            _ => vec![],
        }
    }
}

/// coturn REST API credentials: `username = "<expiry>:<id>"`, `credential = base64(HMAC-SHA1(secret, username))`.
pub fn coturn_credentials(secret: &str, id: &str, expiry: u64) -> (String, String) {
    let username = format!("{expiry}:{id}");
    let credential = match Hmac::<sha1::Sha1>::new_from_slice(secret.as_bytes()) {
        Ok(mut mac) => {
            mac.update(username.as_bytes());
            base64::engine::general_purpose::STANDARD.encode(mac.finalize().into_bytes())
        }
        Err(_) => String::new(),
    };
    (username, credential)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coturn_credentials_match_reference() {
        // Reference computed with: printf '%s' '1700000000:abc' | openssl dgst -sha1 -hmac 'secret' -binary | base64
        let (u, c) = coturn_credentials("secret", "abc", 1_700_000_000);
        assert_eq!(u, "1700000000:abc");
        assert_eq!(c, "JHgegmW+/B84iarkT5SFAOC1Iqw=");
    }

    #[test]
    fn none_mode_gives_no_servers() {
        let r = Relay::new(&crate::config::Relay { mode: "none".into(), ..Default::default() });
        assert!(r.ice_servers("p").is_empty());
    }
}
