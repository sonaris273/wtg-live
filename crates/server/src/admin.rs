//! Deck HTTP API and the admin area (deviation 27).
//!
//! Public: `GET /api/deck[?v=<id>]` (the deck a page shows) and `GET /media/<name>` (uploaded images).
//! Admin only (an admin token from `POST /api/admin/login`): the versions list, saving a deck, uploads.
//! Without configured `admin_codes` every `/api/admin/*` answers 404 `admin_disabled`.

use crate::deck::{self, Slide};
use crate::state::{AppState, client_ip};
use axum::Json;
use axum::body::Bytes;
use axum::extract::{ConnectInfo, Path, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::json;
use std::collections::{HashMap, VecDeque};
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use wtg_proto::token::verify_code;

/// Failed admin logins allowed per IP in [`LOGIN_WINDOW`]; after that every attempt is refused until
/// the oldest failure leaves the window.
pub const LOGIN_FAILS: usize = 5;
pub const LOGIN_WINDOW: Duration = Duration::from_secs(15 * 60);

/// Failed login attempts per IP.
#[derive(Default)]
pub struct LoginLimit {
    fails: Mutex<HashMap<IpAddr, VecDeque<Instant>>>,
}

impl LoginLimit {
    /// Whether `ip` may try now.
    pub fn allowed(&self, ip: IpAddr, now: Instant) -> bool {
        let Ok(mut m) = self.fails.lock() else { return false };
        let q = m.entry(ip).or_default();
        while q.front().is_some_and(|t| now.duration_since(*t) > LOGIN_WINDOW) {
            q.pop_front();
        }
        let ok = q.len() < LOGIN_FAILS;
        if q.is_empty() {
            m.remove(&ip);
        }
        ok
    }

    pub fn failed(&self, ip: IpAddr, now: Instant) {
        if let Ok(mut m) = self.fails.lock() {
            if m.len() > 10_000 {
                m.retain(|_, q| q.back().is_some_and(|t| now.duration_since(*t) <= LOGIN_WINDOW));
            }
            m.entry(ip).or_default().push_back(now);
        }
    }
}

fn err(status: StatusCode, code: &str) -> Response {
    (status, [(header::CACHE_CONTROL, "no-store")], Json(json!({ "error": code }))).into_response()
}

fn wall_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn bearer(headers: &HeaderMap) -> Option<&str> {
    let v = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    let t = v.strip_prefix("Bearer ").or_else(|| v.strip_prefix("bearer "))?.trim();
    if t.is_empty() || t.len() > 1024 { None } else { Some(t) }
}

/// `None` if the request may go on; otherwise the answer (disabled, or no valid admin token).
fn guard(st: &AppState, headers: &HeaderMap) -> Option<Response> {
    if st.cfg.admin_codes.is_empty() {
        return Some(err(StatusCode::NOT_FOUND, "admin_disabled"));
    }
    let ok = bearer(headers).is_some_and(|t| st.keys.verify_admin(t, wall_ms() / 1000).is_ok());
    if ok { None } else { Some(err(StatusCode::UNAUTHORIZED, "unauthorized")) }
}

#[derive(Deserialize)]
pub struct DeckQuery {
    v: Option<String>,
}

/// `GET /api/deck[?v=<id>]`: `{id, at?, slides?}`; without `slides` the page uses its built-in deck.
pub async fn get_deck(State(st): State<Arc<AppState>>, Query(q): Query<DeckQuery>) -> Response {
    let st2 = st.clone();
    let v = tokio::task::spawn_blocking(move || match q.v.as_deref() {
        None => Ok(st2.deck.current()),
        Some(deck::BUILTIN) => Ok(None),
        Some(id) => st2.deck.load(id).map(Some).ok_or(()),
    })
    .await
    .unwrap_or(Err(()));
    let body = match v {
        Ok(Some(v)) => json!({ "id": v.id, "at": v.at, "slides": v.slides }),
        Ok(None) => json!({ "id": deck::BUILTIN }),
        Err(()) => return err(StatusCode::NOT_FOUND, "no_such_version"),
    };
    ([(header::CACHE_CONTROL, "no-store")], Json(body)).into_response()
}

/// `GET /media/<sha256>.<ext>`: an uploaded image with the content type of its stored kind.
pub async fn media(State(st): State<Arc<AppState>>, Path(name): Path<String>) -> Response {
    if deck::media_name_ok(&name).is_none() {
        return StatusCode::NOT_FOUND.into_response();
    }
    let st2 = st.clone();
    let got = tokio::task::spawn_blocking(move || st2.deck.media(&name)).await.ok().flatten();
    let Some((kind, bytes)) = got else { return StatusCode::NOT_FOUND.into_response() };
    let mut res = bytes.into_response();
    let h = res.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static(kind.content_type()));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("public, max-age=31536000, immutable"));
    h.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    res
}

/// `GET /api/admin`: 200 `{ok}` when the admin area is on, else 404 `admin_disabled` (for the login page).
pub async fn status(State(st): State<Arc<AppState>>) -> Response {
    if st.cfg.admin_codes.is_empty() {
        return err(StatusCode::NOT_FOUND, "admin_disabled");
    }
    ([(header::CACHE_CONTROL, "no-store")], Json(json!({ "ok": true }))).into_response()
}

/// `POST /api/admin/login` with `Authorization: Bearer <admin code>`: `{token}` (8 hours).
pub async fn login(
    State(st): State<Arc<AppState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    if st.cfg.admin_codes.is_empty() {
        return err(StatusCode::NOT_FOUND, "admin_disabled");
    }
    let ip = client_ip(addr, &headers);
    let now = Instant::now();
    if !st.admin_login.allowed(ip, now) {
        metrics::counter!("wtg_rejected_total", "kind" => "admin_rate").increment(1);
        return err(StatusCode::TOO_MANY_REQUESTS, "rate_limited");
    }
    let ok = bearer(&headers).is_some_and(|c| verify_code(&st.cfg.admin_codes, c));
    if !ok {
        st.admin_login.failed(ip, now);
        metrics::counter!("wtg_rejected_total", "kind" => "admin_code").increment(1);
        return err(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    let token = st.keys.sign_admin(wall_ms() / 1000);
    ([(header::CACHE_CONTROL, "no-store")], Json(json!({ "token": token }))).into_response()
}

/// `GET /api/admin/deck/versions`: `{current, versions: [{id, at, n}]}`, newest first.
pub async fn versions(State(st): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if let Some(r) = guard(&st, &headers) {
        return r;
    }
    let st2 = st.clone();
    let (current, list) =
        tokio::task::spawn_blocking(move || (st2.deck.current_id(), st2.deck.list())).await.unwrap_or_default();
    ([(header::CACHE_CONTROL, "no-store")], Json(json!({ "current": current, "versions": list }))).into_response()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SaveBody {
    /// The version the edit started from; must still be current (else 409).
    base: String,
    slides: Vec<Slide>,
}

/// `PUT /api/admin/deck` `{base, slides}`: saves a new version and makes it current: `{id, at, n}`.
pub async fn save(State(st): State<Arc<AppState>>, headers: HeaderMap, body: Bytes) -> Response {
    if let Some(r) = guard(&st, &headers) {
        return r;
    }
    let Ok(b) = serde_json::from_slice::<SaveBody>(&body) else { return err(StatusCode::BAD_REQUEST, "bad_deck") };
    let _lock = st.deck_write.lock().await;
    let st2 = st.clone();
    let res = tokio::task::spawn_blocking(move || {
        let current = st2.deck.current_id();
        if b.base != current {
            return Err((StatusCode::CONFLICT, "conflict".to_string()));
        }
        let mut r = [0u8; 4];
        rand::fill(&mut r);
        st2.deck.save(b.slides, wall_ms(), u32::from_le_bytes(r)).map_err(|e| (StatusCode::BAD_REQUEST, e))
    })
    .await;
    match res {
        Ok(Ok(v)) => {
            tracing::info!(id = %v.id, slides = v.slides.len(), "deck saved");
            Json(json!({ "id": v.id, "at": v.at, "n": v.slides.len() })).into_response()
        }
        Ok(Err((StatusCode::CONFLICT, _))) => {
            let current = st.deck.current_id();
            (StatusCode::CONFLICT, Json(json!({ "error": "conflict", "current": current }))).into_response()
        }
        Ok(Err((s, e))) => {
            tracing::warn!(error = %e, "deck refused");
            (s, Json(json!({ "error": "bad_deck", "detail": e }))).into_response()
        }
        Err(_) => err(StatusCode::INTERNAL_SERVER_ERROR, "internal"),
    }
}

#[derive(Deserialize)]
pub struct MediaQuery {
    /// `slide` (rendered 1920x1080) or `orig`.
    kind: String,
}

/// `POST /api/admin/media?kind=slide|orig`, the raw image as body: `{src}`.
pub async fn upload(
    State(st): State<Arc<AppState>>,
    Query(q): Query<MediaQuery>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Some(r) = guard(&st, &headers) {
        return r;
    }
    let slide = match q.kind.as_str() {
        "slide" => true,
        "orig" => false,
        _ => return err(StatusCode::BAD_REQUEST, "bad_kind"),
    };
    let st2 = st.clone();
    let res = tokio::task::spawn_blocking(move || st2.deck.put_media(&body, slide)).await;
    match res {
        Ok(Ok(src)) => Json(json!({ "src": src })).into_response(),
        Ok(Err(e)) if e == "too_large" => err(StatusCode::PAYLOAD_TOO_LARGE, "too_large"),
        Ok(Err(e)) if e == "not_an_image" || e == "wrong_size" => err(StatusCode::UNSUPPORTED_MEDIA_TYPE, &e),
        Ok(Err(e)) => {
            tracing::warn!(error = %e, "upload failed");
            err(StatusCode::INTERNAL_SERVER_ERROR, "internal")
        }
        Err(_) => err(StatusCode::INTERNAL_SERVER_ERROR, "internal"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn login_attempts_are_limited_per_ip() {
        let l = LoginLimit::default();
        let ip: IpAddr = "10.0.0.1".parse().unwrap();
        let t0 = Instant::now();
        for _ in 0..LOGIN_FAILS {
            assert!(l.allowed(ip, t0));
            l.failed(ip, t0);
        }
        assert!(!l.allowed(ip, t0), "locked after {LOGIN_FAILS} failures");
        assert!(l.allowed("10.0.0.2".parse().unwrap(), t0), "other addresses are not affected");
        assert!(l.allowed(ip, t0 + LOGIN_WINDOW + Duration::from_secs(1)), "free again after the window");
    }
}
