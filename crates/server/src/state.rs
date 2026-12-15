//! Shared state of the HTTP side and per-IP abuse limits (spec 14.5).

use crate::config::Config;
use crate::control::{Gauges, Req};
use crate::relay::Relay;
use axum::http::HeaderMap;
use std::collections::{HashMap, VecDeque};
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;

pub struct AppState {
    /// Test hooks to the media driver (`/debug/impair`); unused in production builds.
    #[cfg_attr(not(feature = "test-hooks"), allow(dead_code))]
    pub media_test: Option<tokio::sync::mpsc::Sender<crate::media::TestMsg>>,
    pub cfg: Config,
    pub ctl: mpsc::Sender<Req>,
    pub gauges: Arc<Gauges>,
    pub relay: Arc<Relay>,
    pub limits: Limits,
    pub started: Instant,
    pub metrics: Option<metrics_exporter_prometheus::PrometheusHandle>,
    /// Token keys (admin tokens are checked here; room tokens in the control actor).
    pub keys: wtg_proto::Keys,
    /// Edited decks and uploads (deviation 27).
    pub deck: crate::deck::Store,
    /// One deck save at a time.
    pub deck_write: tokio::sync::Mutex<()>,
    pub admin_login: crate::admin::LoginLimit,
}

pub struct Limits {
    sockets_per_ip: u32,
    rooms_per_hour: u32,
    sockets: Mutex<HashMap<IpAddr, u32>>,
    created: Mutex<HashMap<IpAddr, VecDeque<Instant>>>,
}

impl Limits {
    pub fn new(cfg: &Config) -> Self {
        Limits {
            sockets_per_ip: cfg.limits.sockets_per_ip,
            rooms_per_hour: cfg.limits.rooms_created_per_ip_per_hour,
            sockets: Mutex::new(HashMap::new()),
            created: Mutex::new(HashMap::new()),
        }
    }

    pub fn socket_acquire(&self, ip: IpAddr) -> bool {
        let Ok(mut m) = self.sockets.lock() else { return false };
        let n = m.entry(ip).or_insert(0);
        if *n >= self.sockets_per_ip {
            return false;
        }
        *n += 1;
        true
    }

    pub fn socket_release(&self, ip: IpAddr) {
        if let Ok(mut m) = self.sockets.lock()
            && let Some(n) = m.get_mut(&ip)
        {
            *n = n.saturating_sub(1);
            if *n == 0 {
                m.remove(&ip);
            }
        }
    }

    /// Counts a room creation; false if the IP created too many rooms in the last hour.
    pub fn room_created(&self, ip: IpAddr) -> bool {
        let Ok(mut m) = self.created.lock() else { return false };
        let now = Instant::now();
        let q = m.entry(ip).or_default();
        while q.front().is_some_and(|t| now.duration_since(*t) > Duration::from_secs(3600)) {
            q.pop_front();
        }
        if q.len() as u32 >= self.rooms_per_hour {
            return false;
        }
        q.push_back(now);
        true
    }
}

/// The client address. Behind the reverse proxy (peer on loopback) the proxy's
/// `X-Forwarded-For` is used: its last entry is the address the proxy saw.
pub fn client_ip(peer: SocketAddr, headers: &HeaderMap) -> IpAddr {
    if peer.ip().is_loopback()
        && let Some(ip) = headers
            .get("x-forwarded-for")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.rsplit(',').next())
            .and_then(|v| v.trim().parse::<IpAddr>().ok())
    {
        return ip;
    }
    peer.ip()
}

/// A request reached us directly from this machine (not through the proxy).
pub fn is_local(peer: SocketAddr, headers: &HeaderMap) -> bool {
    peer.ip().is_loopback() && !headers.contains_key("x-forwarded-for")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn socket_limit_per_ip() {
        let cfg =
            Config { limits: crate::config::Limits { sockets_per_ip: 2, ..Default::default() }, ..Default::default() };
        let l = Limits::new(&cfg);
        let ip: IpAddr = "10.0.0.1".parse().unwrap();
        assert!(l.socket_acquire(ip) && l.socket_acquire(ip));
        assert!(!l.socket_acquire(ip));
        l.socket_release(ip);
        assert!(l.socket_acquire(ip));
        assert!(l.socket_acquire("10.0.0.2".parse().unwrap()));
    }

    #[test]
    fn forwarded_for_only_trusted_from_loopback() {
        let mut h = HeaderMap::new();
        h.insert("x-forwarded-for", "1.2.3.4, 5.6.7.8".parse().unwrap());
        assert_eq!(client_ip("127.0.0.1:9".parse().unwrap(), &h), "5.6.7.8".parse::<IpAddr>().unwrap());
        assert_eq!(client_ip("9.9.9.9:9".parse().unwrap(), &h), "9.9.9.9".parse::<IpAddr>().unwrap());
        assert!(!is_local("127.0.0.1:9".parse().unwrap(), &h));
    }

    #[test]
    fn room_creation_rate_limit() {
        let cfg = Config {
            limits: crate::config::Limits { rooms_created_per_ip_per_hour: 2, ..Default::default() },
            ..Default::default()
        };
        let l = Limits::new(&cfg);
        let ip: IpAddr = "10.0.0.1".parse().unwrap();
        assert!(l.room_created(ip) && l.room_created(ip));
        assert!(!l.room_created(ip));
    }
}
