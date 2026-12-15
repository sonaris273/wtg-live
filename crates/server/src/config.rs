//! Server configuration: a TOML file plus `WTG_*` environment overrides (spec 16.3).

use serde::Deserialize;
use std::net::IpAddr;
use std::path::PathBuf;

#[derive(Debug, Clone, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Config {
    /// Public base URL, e.g. `https://live.example.org`. Used for guest links.
    pub public_url: String,
    /// HTTP listen address (behind Caddy in production).
    pub http_listen: String,
    /// UDP port of the SFU (one socket for all clients).
    pub udp_port: u16,
    /// UDP bind address of the SFU.
    pub udp_bind: String,
    /// Public addresses announced as ICE host candidates. Empty: the bind address (dev only).
    pub public_ips: Vec<IpAddr>,
    /// Salted hashes of host access codes (`salt$sha256hex`), see `wtg-live-server hash-code`.
    pub host_codes: Vec<String>,
    /// Salted hashes of admin codes for the deck editor at `/admin` (deviation 27), made like
    /// `host_codes`. Empty: the admin area is off.
    pub admin_codes: Vec<String>,
    /// Where edited decks (every version) and uploaded images are kept.
    pub deck_dir: PathBuf,
    /// File holding the 32-byte token secret. Created on first start.
    pub secret_file: PathBuf,
    /// Directory with the built web app.
    pub web_root: PathBuf,
    /// Where call summaries are appended (JSON lines). Empty: log only.
    pub summary_dir: Option<PathBuf>,
    pub log_level: String,
    pub log_json: bool,
    /// Metrics endpoint protection: bearer token. Without it /metrics only answers on localhost.
    pub metrics_token: Option<String>,
    pub relay: Relay,
    pub limits: Limits,
    /// Run the media plane (SFU). Off only for control-plane-only test runs.
    pub media: bool,
    /// Automatic 1080p in calls of two (spec 9.4, deviation 25). Off by default: not yet measured on
    /// real cameras and machines.
    pub hd: bool,
    /// Grace period for `going_away` on shutdown: clients reconnect after this many ms.
    pub shutdown_retry_ms: u32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Limits {
    pub participants_per_room: u32,
    pub waiting_per_room: u32,
    pub rooms: u32,
    pub sockets_per_ip: u32,
    pub rooms_created_per_ip_per_hour: u32,
    pub knocks_per_minute: u32,
    pub unadmitted_transport_secs: u64,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            participants_per_room: 8,
            waiting_per_room: 10,
            rooms: 200,
            sockets_per_ip: 30,
            rooms_created_per_ip_per_hour: 30,
            knocks_per_minute: 10,
            unadmitted_transport_secs: 600,
        }
    }
}

/// Relay (TURN) settings.
#[derive(Debug, Clone, Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
pub struct Relay {
    /// `none`, `static-secret` (coturn `use-auth-secret`) or `cloudflare`.
    pub mode: String,
    /// TURN URLs for `static-secret`, e.g. `turns:turn.example.org:443?transport=tcp`.
    pub urls: Vec<String>,
    /// Shared secret for `static-secret` (prefer `WTG_RELAY_SECRET`).
    pub secret: Option<String>,
    /// Cloudflare Realtime TURN key id and API token (prefer env).
    pub cloudflare_key_id: Option<String>,
    pub cloudflare_api_token: Option<String>,
    /// Base URL of Cloudflare's API (tests point this at a local server).
    pub cloudflare_api: Option<String>,
    /// Lifetime of generated relay credentials.
    pub ttl_secs: u64,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            public_url: "http://localhost:8080".into(),
            http_listen: "127.0.0.1:8080".into(),
            udp_port: 3478,
            udp_bind: "0.0.0.0".into(),
            public_ips: vec![],
            host_codes: vec![],
            admin_codes: vec![],
            deck_dir: PathBuf::from("data/deck"),
            secret_file: PathBuf::from("data/token.secret"),
            web_root: PathBuf::from("web/dist"),
            summary_dir: None,
            log_level: "info".into(),
            log_json: true,
            metrics_token: None,
            relay: Relay { mode: "none".into(), ttl_secs: 3600, ..Relay::default() },
            limits: Limits::default(),
            media: true,
            hd: false,
            shutdown_retry_ms: 1500,
        }
    }
}

impl Config {
    pub fn load(path: Option<&str>) -> Result<Self, String> {
        let mut cfg = match path {
            Some(p) => {
                let text = std::fs::read_to_string(p).map_err(|e| format!("cannot read {p}: {e}"))?;
                toml::from_str::<Config>(&text).map_err(|e| format!("invalid {p}: {e}"))?
            }
            None => Config::default(),
        };
        cfg.apply_env(|k| std::env::var(k).ok())?;
        if cfg.relay.ttl_secs == 0 {
            cfg.relay.ttl_secs = 3600;
        }
        Ok(cfg)
    }

    /// Applies `WTG_*` overrides. Lists are comma-separated.
    pub fn apply_env(&mut self, get: impl Fn(&str) -> Option<String>) -> Result<(), String> {
        let list = |v: String| v.split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect::<Vec<_>>();
        if let Some(v) = get("WTG_PUBLIC_URL") {
            self.public_url = v;
        }
        if let Some(v) = get("WTG_HTTP_LISTEN") {
            self.http_listen = v;
        }
        if let Some(v) = get("WTG_UDP_PORT") {
            self.udp_port = v.parse().map_err(|_| "WTG_UDP_PORT")?;
        }
        if let Some(v) = get("WTG_UDP_BIND") {
            self.udp_bind = v;
        }
        if let Some(v) = get("WTG_PUBLIC_IPS") {
            self.public_ips = list(v)
                .iter()
                .map(|s| s.parse().map_err(|_| format!("WTG_PUBLIC_IPS: {s}")))
                .collect::<Result<_, _>>()?;
        }
        if let Some(v) = get("WTG_HOST_CODES") {
            self.host_codes = list(v);
        }
        if let Some(v) = get("WTG_ADMIN_CODES") {
            self.admin_codes = list(v);
        }
        if let Some(v) = get("WTG_DECK_DIR") {
            self.deck_dir = v.into();
        }
        if let Some(v) = get("WTG_SECRET_FILE") {
            self.secret_file = v.into();
        }
        if let Some(v) = get("WTG_WEB_ROOT") {
            self.web_root = v.into();
        }
        if let Some(v) = get("WTG_SUMMARY_DIR") {
            self.summary_dir = Some(v.into());
        }
        if let Some(v) = get("WTG_LOG_LEVEL") {
            self.log_level = v;
        }
        if let Some(v) = get("WTG_LOG_JSON") {
            self.log_json = v == "1" || v == "true";
        }
        if let Some(v) = get("WTG_METRICS_TOKEN") {
            self.metrics_token = Some(v);
        }
        if let Some(v) = get("WTG_RELAY_MODE") {
            self.relay.mode = v;
        }
        if let Some(v) = get("WTG_RELAY_URLS") {
            self.relay.urls = list(v);
        }
        if let Some(v) = get("WTG_RELAY_SECRET") {
            self.relay.secret = Some(v);
        }
        if let Some(v) = get("WTG_CLOUDFLARE_KEY_ID") {
            self.relay.cloudflare_key_id = Some(v);
        }
        if let Some(v) = get("WTG_CLOUDFLARE_API_TOKEN") {
            self.relay.cloudflare_api_token = Some(v);
        }
        if let Some(v) = get("WTG_CLOUDFLARE_API") {
            self.relay.cloudflare_api = Some(v);
        }
        if let Some(v) = get("WTG_MAX_PARTICIPANTS") {
            self.limits.participants_per_room = v.parse().map_err(|_| "WTG_MAX_PARTICIPANTS")?;
        }
        if let Some(v) = get("WTG_MAX_WAITING") {
            self.limits.waiting_per_room = v.parse().map_err(|_| "WTG_MAX_WAITING")?;
        }
        if let Some(v) = get("WTG_MAX_ROOMS") {
            self.limits.rooms = v.parse().map_err(|_| "WTG_MAX_ROOMS")?;
        }
        if let Some(v) = get("WTG_SOCKETS_PER_IP") {
            self.limits.sockets_per_ip = v.parse().map_err(|_| "WTG_SOCKETS_PER_IP")?;
        }
        if let Some(v) = get("WTG_MEDIA") {
            self.media = !(v == "0" || v == "false");
        }
        if let Some(v) = get("WTG_HD") {
            self.hd = v == "1" || v == "true";
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn env_overrides_toml() {
        let mut c: Config = toml::from_str("udp_port = 4000\nhost_codes = [\"a$b\"]\n[limits]\nrooms = 5\n").unwrap();
        assert_eq!(c.udp_port, 4000);
        assert_eq!(c.limits.rooms, 5);
        assert_eq!(c.limits.participants_per_room, 8);
        c.apply_env(|k| match k {
            "WTG_UDP_PORT" => Some("5000".into()),
            "WTG_PUBLIC_IPS" => Some("192.0.2.1, 2001:db8::1".into()),
            _ => None,
        })
        .unwrap();
        assert_eq!(c.udp_port, 5000);
        assert_eq!(c.public_ips.len(), 2);
    }

    #[test]
    fn the_shipped_example_parses() {
        let c: Config = toml::from_str(include_str!("../../../deploy/wtg-live.toml.example")).unwrap();
        assert!(c.admin_codes.is_empty(), "admin is off unless codes are configured");
        assert_eq!(c.deck_dir, PathBuf::from("/app/data/deck"));
    }

    #[test]
    fn unknown_keys_are_rejected() {
        assert!(toml::from_str::<Config>("udp_prot = 1").is_err());
    }
}
