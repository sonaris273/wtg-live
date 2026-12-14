//! Relay (TURN) credentials for the `welcome` message and `GET /api/ice` (spec 9.1, 16).
//!
//! - `none`: no relay; clients reach the SFU directly over UDP only.
//! - `static-secret`: coturn's `use-auth-secret` scheme (time-limited HMAC-SHA1 credentials).
//! - `cloudflare`: credentials fetched from Cloudflare's TURN service, cached, and refreshed in the
//!   background at half their lifetime (`spawn_refresh`).

use base64::Engine as _;
use hmac::{Hmac, Mac};
use std::sync::{Arc, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use wtg_proto::IceServer;

pub struct Relay {
    mode: String,
    urls: Vec<String>,
    secret: Option<String>,
    ttl_secs: u64,
    cloudflare: Option<Cloudflare>,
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
            cloudflare: match (&cfg.cloudflare_key_id, &cfg.cloudflare_api_token) {
                (Some(key_id), Some(token)) if !key_id.is_empty() && !token.is_empty() => Some(Cloudflare {
                    api: cfg.cloudflare_api.clone().unwrap_or_else(|| CLOUDFLARE_API.to_string()),
                    key_id: key_id.clone(),
                    token: token.clone(),
                }),
                _ => None,
            },
            cached: RwLock::new(vec![]),
        }
    }

    /// Keeps the Cloudflare credentials fresh: fetched at start, then at half their lifetime; after a
    /// failure again in 30 s (the old credentials stay in use until they are replaced).
    pub fn spawn_refresh(self: &Arc<Self>) {
        if self.mode != "cloudflare" {
            return;
        }
        let Some(cf) = self.cloudflare.clone() else {
            tracing::warn!("relay mode cloudflare without key id and API token: no relay");
            return;
        };
        let relay = self.clone();
        let ttl = self.ttl_secs;
        tokio::spawn(async move {
            loop {
                let cf2 = cf.clone();
                let res = tokio::task::spawn_blocking(move || cf2.fetch(ttl)).await.map_err(|e| e.to_string());
                let wait = match res.and_then(|r| r) {
                    Ok(list) => {
                        tracing::info!(servers = list.len(), "relay credentials refreshed");
                        metrics::counter!("wtg_relay_refresh_total", "result" => "ok").increment(1);
                        if let Ok(mut c) = relay.cached.write() {
                            *c = list;
                        }
                        Duration::from_secs((ttl / 2).max(60))
                    }
                    Err(e) => {
                        tracing::warn!(error = %e, "relay credentials refresh failed");
                        metrics::counter!("wtg_relay_refresh_total", "result" => "error").increment(1);
                        Duration::from_secs(30)
                    }
                };
                tokio::time::sleep(wait).await;
            }
        });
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

const CLOUDFLARE_API: &str = "https://rtc.live.cloudflare.com/v1";

#[derive(Clone)]
struct Cloudflare {
    api: String,
    key_id: String,
    token: String,
}

impl Cloudflare {
    /// One request to Cloudflare's TURN service (blocking; run off the async runtime).
    fn fetch(&self, ttl: u64) -> Result<Vec<IceServer>, String> {
        let url =
            format!("{}/turn/keys/{}/credentials/generate-ice-servers", self.api.trim_end_matches('/'), self.key_id);
        let agent: ureq::Agent =
            ureq::Agent::config_builder().timeout_global(Some(Duration::from_secs(10))).build().into();
        let mut res = agent
            .post(&url)
            .header("Authorization", &format!("Bearer {}", self.token))
            .content_type("application/json")
            .send(format!("{{\"ttl\":{ttl}}}"))
            .map_err(|e| format!("request: {e}"))?;
        let body = res.body_mut().read_to_string().map_err(|e| format!("body: {e}"))?;
        parse_cloudflare(&body)
    }
}

/// Reads Cloudflare's answer: `{"iceServers": [...]}` (or a single object in the older format). Only
/// TURN URLs are kept: the server is reachable directly, STUN adds nothing.
pub fn parse_cloudflare(body: &str) -> Result<Vec<IceServer>, String> {
    #[derive(serde::Deserialize)]
    #[serde(untagged)]
    enum Urls {
        One(String),
        Many(Vec<String>),
    }
    #[derive(serde::Deserialize)]
    struct Entry {
        urls: Urls,
        username: Option<String>,
        credential: Option<String>,
    }
    #[derive(serde::Deserialize)]
    #[serde(untagged)]
    enum Servers {
        Many(Vec<Entry>),
        One(Entry),
    }
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Answer {
        ice_servers: Servers,
    }
    let a: Answer = serde_json::from_str(body).map_err(|e| format!("unexpected answer: {e}"))?;
    let entries = match a.ice_servers {
        Servers::Many(v) => v,
        Servers::One(e) => vec![e],
    };
    let out: Vec<IceServer> = entries
        .into_iter()
        .filter_map(|e| {
            let urls: Vec<String> = match e.urls {
                Urls::One(u) => vec![u],
                Urls::Many(v) => v,
            };
            let urls: Vec<String> =
                urls.into_iter().filter(|u| u.starts_with("turn:") || u.starts_with("turns:")).collect();
            (!urls.is_empty() && e.username.is_some() && e.credential.is_some()).then_some(IceServer {
                urls,
                username: e.username,
                credential: e.credential,
            })
        })
        .collect();
    if out.is_empty() {
        return Err("answer without TURN servers".into());
    }
    Ok(out)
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
    fn cloudflare_answers_are_parsed_in_both_formats() {
        let new = r#"{"iceServers":[{"urls":["stun:stun.cloudflare.com:3478","stun:stun.cloudflare.com:53"]},
            {"urls":["turn:turn.cloudflare.com:3478?transport=udp","turns:turn.cloudflare.com:443?transport=tcp"],
             "username":"u1","credential":"c1"}]}"#;
        let v = parse_cloudflare(new).unwrap();
        assert_eq!(v.len(), 1);
        assert_eq!(
            v[0].urls,
            vec!["turn:turn.cloudflare.com:3478?transport=udp", "turns:turn.cloudflare.com:443?transport=tcp"]
        );
        assert_eq!(v[0].username.as_deref(), Some("u1"));
        let old = r#"{"iceServers":{"urls":["turn:turn.cloudflare.com:3478?transport=udp"],"username":"u2","credential":"c2"}}"#;
        assert_eq!(parse_cloudflare(old).unwrap()[0].credential.as_deref(), Some("c2"));
        assert!(parse_cloudflare(r#"{"iceServers":[{"urls":"stun:x"}]}"#).is_err());
        assert!(parse_cloudflare("<html>").is_err());
    }

    #[test]
    fn cloudflare_fetch_sends_the_token_and_reads_the_answer() {
        use std::io::{Read, Write};
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut s, _) = l.accept().unwrap();
            let mut buf = vec![0u8; 4096];
            let mut req = String::new();
            // Read until the JSON body has arrived.
            while !req.contains("\"ttl\"") {
                let n = s.read(&mut buf).unwrap();
                if n == 0 {
                    break;
                }
                req.push_str(&String::from_utf8_lossy(&buf[..n]));
            }
            let body = r#"{"iceServers":[{"urls":["turns:turn.example.test:443?transport=tcp"],"username":"u","credential":"c"}]}"#;
            write!(s, "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len()).unwrap();
            req
        });
        let cf = Cloudflare {
            api: format!("http://{addr}/v1"),
            key_id: "key-test".into(),
            token: "fake-token-for-test".into(),
        };
        let v = cf.fetch(600).unwrap();
        let req = server.join().unwrap();
        assert!(req.starts_with("POST /v1/turn/keys/key-test/credentials/generate-ice-servers "), "{req}");
        assert!(req.to_ascii_lowercase().contains("authorization: bearer fake-token-for-test"));
        assert!(req.contains(r#"{"ttl":600}"#));
        assert_eq!(v[0].urls, vec!["turns:turn.example.test:443?transport=tcp"]);
    }

    #[test]
    fn none_mode_gives_no_servers() {
        let r = Relay::new(&crate::config::Relay { mode: "none".into(), ..Default::default() });
        assert!(r.ice_servers("p").is_empty());
    }
}
