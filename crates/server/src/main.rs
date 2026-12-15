//! wtg-live-server: one binary with HTTP, signalling, room logic and the SFU.
//!
//! Usage:
//!   wtg-live-server [--config wtg-live.toml]
//!   wtg-live-server hash-code <code>     prints a salted hash for `host_codes` or `admin_codes`
//!   wtg-live-server healthcheck          exit code 0 if /healthz answers ok
#![cfg_attr(test, allow(clippy::unwrap_used, clippy::expect_used, clippy::panic))]

mod admin;
mod api;
mod config;
mod control;
#[cfg(feature = "test-hooks")]
mod debug;
mod deck;
mod http;
mod media;
mod observe;
mod relay;
mod secret;
mod state;
mod summaries;
mod ws;

use axum::routing::{get, post};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, oneshot};

impl http::HealthSource for state::AppState {
    fn rooms(&self) -> u64 {
        self.gauges.rooms.load(std::sync::atomic::Ordering::Relaxed)
    }
    fn participants(&self) -> u64 {
        self.gauges.participants.load(std::sync::atomic::Ordering::Relaxed)
    }
    fn uptime_secs(&self) -> u64 {
        self.started.elapsed().as_secs()
    }
}

fn hash_code_cmd(code: &str) {
    let mut salt = [0u8; 9];
    rand::fill(&mut salt);
    let salt = wtg_proto::ids::chars_from_bytes(&salt.repeat(2), 12);
    println!("{}", wtg_proto::token::hash_code(&salt, code));
}

/// `wtg-live-server healthcheck`: exit 0 if `/healthz` on `WTG_HTTP_LISTEN` answers ok (for the container's
/// health check; the image has no curl).
fn healthcheck() -> i32 {
    use std::io::{Read, Write};
    let listen = std::env::var("WTG_HTTP_LISTEN").unwrap_or_else(|_| "127.0.0.1:8080".into());
    let addr = listen.replace("0.0.0.0", "127.0.0.1");
    let Ok(mut s) = std::net::TcpStream::connect(&addr) else { return 1 };
    let _ = s.set_read_timeout(Some(Duration::from_secs(3)));
    if write!(s, "GET /healthz HTTP/1.0\r\nHost: localhost\r\n\r\n").is_err() {
        return 1;
    }
    let mut out = String::new();
    let _ = s.read_to_string(&mut out);
    let ok = out.split_whitespace().nth(1) == Some("200") && out.contains("\"ok\":true");
    if ok { 0 } else { 1 }
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("healthcheck") {
        std::process::exit(healthcheck());
    }
    if args.get(1).map(String::as_str) == Some("hash-code") {
        match args.get(2) {
            Some(code) => hash_code_cmd(code),
            None => eprintln!("usage: wtg-live-server hash-code <code>"),
        }
        return;
    }
    let cfg_path = args.iter().position(|a| a == "--config").and_then(|i| args.get(i + 1)).map(String::as_str);
    let cfg = match config::Config::load(cfg_path) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("config error: {e}");
            std::process::exit(2);
        }
    };
    let filter = tracing_subscriber::EnvFilter::try_new(&cfg.log_level)
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info"));
    if cfg.log_json {
        tracing_subscriber::fmt().json().with_env_filter(filter).init();
    } else {
        tracing_subscriber::fmt().with_env_filter(filter).init();
    }
    if let Err(e) = run(cfg).await {
        tracing::error!(error = %e, "fatal");
        std::process::exit(1);
    }
    // Do not wait for lingering socket tasks.
    std::process::exit(0);
}

async fn run(cfg: config::Config) -> Result<(), String> {
    let secret = secret::load_or_create(&cfg.secret_file)?;
    let keys = wtg_proto::Keys::new(secret);
    if cfg.host_codes.is_empty() {
        tracing::warn!("no host_codes configured: nobody can create rooms (see `wtg-live-server hash-code`)");
    }
    if cfg.admin_codes.is_empty() {
        tracing::info!("no admin_codes configured: the deck editor at /admin is off");
    }
    let deck = deck::Store::new(cfg.deck_dir.clone());
    tracing::info!(deck = %deck.current_id(), dir = %cfg.deck_dir.display(), "deck");
    let metrics = observe::buckets(metrics_exporter_prometheus::PrometheusBuilder::new())
        .and_then(|b| b.install_recorder())
        .map_err(|e| tracing::warn!(error = %e, "metrics disabled"))
        .ok();
    let mut epoch = [0u8; 16];
    rand::fill(&mut epoch);
    let epoch = wtg_proto::ids::chars_from_bytes(&epoch, 8);
    let media = if cfg.media {
        Some(media::Media::bind(&cfg.udp_bind, cfg.udp_port, &cfg.public_ips, cfg.hd).await?)
    } else {
        None
    };
    let media_plane = media.is_some();
    let room_cfg = wtg_room::Config {
        max_participants: cfg.limits.participants_per_room,
        max_waiting: cfg.limits.waiting_per_room,
        max_rooms: cfg.limits.rooms,
        knocks_per_minute: cfg.limits.knocks_per_minute,
        media: cfg.media && media_plane,
        epoch: epoch.clone(),
        ..wtg_room::Config::default()
    };
    let started = Instant::now();
    let gauges = Arc::new(control::Gauges::default());
    let relay = Arc::new(relay::Relay::new(&cfg.relay));
    relay.spawn_refresh();
    let relay_mode = relay.mode().to_string();
    let (ctl_tx, ctl_rx) = mpsc::channel(control::ACTOR_QUEUE);
    let actor = control::Actor {
        server: wtg_room::Server::new(room_cfg, keys.clone()),
        started,
        conns: HashMap::new(),
        gauges: gauges.clone(),
        relay: relay.clone(),
        media: None,
        summary_dir: cfg.summary_dir.clone(),
        conn_pid: HashMap::new(),
    };
    let mut actor = actor;
    let mut media_test = None;
    if let Some(m) = media {
        let (media_tx, media_rx) = mpsc::channel(media::MEDIA_QUEUE);
        actor.media = Some(media_tx);
        let (test_tx, test_rx) = mpsc::channel::<media::TestMsg>(64);
        media_test = Some(test_tx);
        tokio::spawn(m.run(media_rx, ctl_tx.clone(), Some(test_rx)));
    }
    let actor_task = tokio::spawn(actor.run(ctl_rx));

    let st = Arc::new(state::AppState {
        limits: state::Limits::new(&cfg),
        cfg: cfg.clone(),
        ctl: ctl_tx.clone(),
        gauges,
        relay,
        started,
        metrics: metrics.clone(),
        media_test,
        keys,
        deck,
        deck_write: tokio::sync::Mutex::new(()),
        admin_login: admin::LoginLimit::default(),
    });
    if let Some(m) = metrics {
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(10)).await;
                m.run_upkeep();
            }
        });
    }

    let api = axum::Router::new()
        .route("/ws", get(ws::handler))
        .route("/api/rooms", post(api::create_room))
        .route("/api/rooms/{room}", get(api::room_info))
        .route("/api/ice", get(api::ice))
        .route("/api/deck", get(admin::get_deck))
        .route("/media/{name}", get(admin::media))
        .route("/api/admin", get(admin::status))
        .route("/api/admin/login", post(admin::login))
        .route("/api/admin/deck/versions", get(admin::versions))
        .route("/api/admin/deck", axum::routing::put(admin::save))
        .route(
            "/api/admin/media",
            post(admin::upload).layer(axum::extract::DefaultBodyLimit::max(deck::MAX_ORIG_BYTES + 1024)),
        )
        .route("/metrics", get(api::metrics))
        .route("/healthz", get(http::healthz::<state::AppState>));
    #[cfg(feature = "test-hooks")]
    let api = {
        tracing::warn!("test hooks are compiled in: never run this build in production");
        api.merge(debug::routes())
    };
    let router = api
        .with_state(st)
        .merge(http::static_router(cfg.web_root.clone()))
        .layer(axum::middleware::from_fn(http::security_headers));

    let listener = tokio::net::TcpListener::bind(&cfg.http_listen)
        .await
        .map_err(|e| format!("cannot listen on {}: {e}", cfg.http_listen))?;
    tracing::info!(listen = %cfg.http_listen, epoch = %epoch, build = http::BUILD, relay = relay_mode, "wtg-live-server started");

    let retry_ms = cfg.shutdown_retry_ms;
    let shutdown = async move {
        wait_for_signal().await;
        tracing::info!("shutting down: telling clients to come back");
        let (tx, rx) = oneshot::channel();
        if ctl_tx.send(control::Req::Shutdown { retry_ms, reply: tx }).await.is_ok() {
            let _ = rx.await;
        }
        // Give the socket tasks a moment to flush `going_away`.
        tokio::time::sleep(Duration::from_millis(200)).await;
    };
    let serve = axum::serve(listener, router.into_make_service_with_connect_info::<SocketAddr>())
        .with_graceful_shutdown(shutdown);
    // Open WebSockets would keep graceful shutdown waiting forever: stop after a short grace.
    tokio::select! {
        r = serve => r.map_err(|e| format!("server error: {e}"))?,
        _ = async {
            let _ = actor_task.await;
            tokio::time::sleep(Duration::from_millis(500)).await;
        } => {}
    }
    tracing::info!("stopped");
    Ok(())
}

async fn wait_for_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        match signal(SignalKind::terminate()) {
            Ok(mut term) => {
                tokio::select! {
                    _ = term.recv() => {}
                    _ = tokio::signal::ctrl_c() => {}
                }
            }
            Err(_) => {
                let _ = tokio::signal::ctrl_c().await;
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}
