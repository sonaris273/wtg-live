//! HTTP surface: static web app, `/healthz`, security headers (spec 8.3, 14.6).

use axum::Router;
use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderName, HeaderValue, Request, Response, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::IntoResponse;
use std::path::PathBuf;
use std::sync::Arc;
use tower_http::services::{ServeDir, ServeFile};

pub const BUILD: &str = match option_env!("WTG_BUILD") {
    Some(b) => b,
    None => "dev",
};

pub fn static_router<S: Clone + Send + Sync + 'static>(web_root: PathBuf) -> Router<S> {
    let index = web_root.join("index.html");
    let admin = web_root.join("admin.html");
    let serve = ServeDir::new(&web_root).fallback(ServeFile::new(&index));
    Router::new()
        .route_service("/r/{room}", ServeFile::new(&index))
        // The deck editor (deviation 27); its API refuses everything without an admin token.
        .route_service("/admin", ServeFile::new(&admin))
        .fallback_service(serve)
        .layer(middleware::from_fn(cache_headers))
}

async fn cache_headers(req: Request<Body>, next: Next) -> Response<Body> {
    let path = req.uri().path().to_string();
    let mut res = next.run(req).await;
    let value = if path.starts_with("/assets/") {
        "public, max-age=31536000, immutable"
    } else if path.starts_with("/folien/") || path.starts_with("/video/") || path.starts_with("/schrift/") {
        "public, max-age=86400"
    } else {
        "no-cache"
    };
    if res.status().is_success() || res.status() == StatusCode::NOT_MODIFIED {
        res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static(value));
    }
    res
}

const CSP: &str = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; \
img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self'; connect-src 'self'; worker-src 'self' blob:; \
object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

pub async fn security_headers(req: Request<Body>, next: Next) -> Response<Body> {
    let mut res = next.run(req).await;
    let h = res.headers_mut();
    let set = |h: &mut axum::http::HeaderMap, k: &'static str, v: &'static str| {
        h.insert(HeaderName::from_static(k), HeaderValue::from_static(v));
    };
    set(h, "content-security-policy", CSP);
    set(
        h,
        "permissions-policy",
        "camera=(self), microphone=(self), fullscreen=(self), screen-wake-lock=(self), autoplay=(self), speaker-selection=(self), geolocation=(), payment=(), usb=()",
    );
    set(h, "x-robots-tag", "noindex, nofollow");
    set(h, "x-content-type-options", "nosniff");
    set(h, "referrer-policy", "no-referrer");
    set(h, "strict-transport-security", "max-age=31536000");
    set(h, "cross-origin-opener-policy", "same-origin");
    res
}

pub async fn healthz<S: HealthSource>(State(s): State<Arc<S>>) -> impl IntoResponse {
    let body = serde_json::json!({
        "ok": true,
        "version": env!("CARGO_PKG_VERSION"),
        "build": BUILD,
        "rooms": s.rooms(),
        "participants": s.participants(),
        "uptimeSecs": s.uptime_secs(),
    });
    ([(header::CACHE_CONTROL, "no-store")], axum::Json(body))
}

pub trait HealthSource: Send + Sync + 'static {
    fn rooms(&self) -> u64;
    fn participants(&self) -> u64;
    fn uptime_secs(&self) -> u64;
}
