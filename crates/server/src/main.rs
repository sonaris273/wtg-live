//! wtg-live-server: one binary with HTTP, signalling, room logic and the SFU.
#![cfg_attr(test, allow(clippy::unwrap_used, clippy::expect_used, clippy::panic))]

mod config;
mod http;

use std::sync::Arc;
use std::time::Instant;

struct App {
    started: Instant,
}

impl http::HealthSource for App {
    fn rooms(&self) -> u64 {
        0
    }
    fn participants(&self) -> u64 {
        0
    }
    fn uptime_secs(&self) -> u64 {
        self.started.elapsed().as_secs()
    }
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    let cfg_path = args.iter().position(|a| a == "--config").and_then(|i| args.get(i + 1)).map(String::as_str);
    let cfg = match config::Config::load(cfg_path) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("config error: {e}");
            std::process::exit(2);
        }
    };
    tracing_subscriber::fmt().with_env_filter(cfg.log_level.clone()).init();
    let app = Arc::new(App { started: Instant::now() });
    let router = http::health_route::<App>()
        .with_state(app)
        .merge(http::static_router(cfg.web_root.clone()))
        .layer(axum::middleware::from_fn(http::security_headers));
    let listener = match tokio::net::TcpListener::bind(&cfg.http_listen).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("cannot listen on {}: {e}", cfg.http_listen);
            std::process::exit(1);
        }
    };
    tracing::info!(listen = %cfg.http_listen, "wtg-live-server started");
    if let Err(e) = axum::serve(listener, router).await {
        eprintln!("server error: {e}");
    }
}
