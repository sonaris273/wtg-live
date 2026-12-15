//! HTTP API (spec 8.3): rooms, ICE servers, metrics.

use crate::control::Req;
use crate::state::{AppState, client_ip, is_local};
use axum::Json;
use axum::extract::{ConnectInfo, Path, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde_json::json;
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::sync::oneshot;
use wtg_proto::RoomId;
use wtg_proto::token::{ct_eq, verify_code};

fn bearer(headers: &HeaderMap) -> Option<String> {
    let v = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    let t = v.strip_prefix("Bearer ").or_else(|| v.strip_prefix("bearer "))?;
    let t = t.trim();
    if t.is_empty() || t.len() > 1024 { None } else { Some(t.to_string()) }
}

fn err(status: StatusCode, code: &str) -> Response {
    (status, Json(json!({ "error": code }))).into_response()
}

async fn ask<T>(st: &AppState, make: impl FnOnce(oneshot::Sender<T>) -> Req) -> Option<T> {
    let (tx, rx) = oneshot::channel();
    st.ctl.send(make(tx)).await.ok()?;
    rx.await.ok()
}

/// `POST /api/rooms`: a host access code, or an existing host token (rotation), gives a new room.
pub async fn create_room(
    State(st): State<Arc<AppState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    let Some(secret) = bearer(&headers) else { return err(StatusCode::UNAUTHORIZED, "unauthorized") };
    let ok = if verify_code(&st.cfg.host_codes, &secret) {
        true
    } else {
        ask(&st, |reply| Req::VerifyHost { token: secret.clone(), reply }).await.unwrap_or(false)
    };
    if !ok {
        metrics::counter!("wtg_rejected_total", "kind" => "host_code").increment(1);
        return err(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    if !st.limits.room_created(client_ip(addr, &headers)) {
        return err(StatusCode::TOO_MANY_REQUESTS, "rate_limited");
    }
    let Some((room, host_token)) = ask(&st, |reply| Req::CreateRoom { reply }).await else {
        return err(StatusCode::SERVICE_UNAVAILABLE, "server_busy");
    };
    let base = st.cfg.public_url.trim_end_matches('/');
    let display = room.display();
    Json(json!({
        "room": room.as_str(),
        "roomDisplay": display,
        "hostToken": host_token,
        "guestUrl": format!("{base}/r/{display}"),
    }))
    .into_response()
}

/// `GET /api/rooms/{room}`: whether the room exists and has a live call (and its deck version). No roster,
/// no names.
pub async fn room_info(State(st): State<Arc<AppState>>, Path(room): Path<String>) -> Response {
    let Some(room) = RoomId::parse(&room) else { return Json(json!({"exists": false, "live": false})).into_response() };
    let (exists, live, deck) = ask(&st, |reply| Req::RoomInfo { room, reply }).await.unwrap_or((false, false, None));
    // `deck`: the version a live call is pinned to, so a page opened for this room shows the same slides.
    let mut body = json!({ "exists": exists, "live": live });
    if let Some(d) = deck {
        body["deck"] = json!(d);
    }
    Json(body).into_response()
}

/// `GET /api/ice`: a fresh ICE server list for a valid session token.
pub async fn ice(State(st): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let Some(token) = bearer(&headers) else { return err(StatusCode::UNAUTHORIZED, "unauthorized") };
    let Some(Some(pid)) = ask(&st, |reply| Req::VerifySession { token, reply }).await else {
        return err(StatusCode::UNAUTHORIZED, "unauthorized");
    };
    Json(json!({ "iceServers": st.relay.ice_servers(pid.as_str()) })).into_response()
}

/// `GET /metrics`: Prometheus text. With a configured token it requires `Bearer <token>`;
/// without one it only answers requests from this machine that did not come through the proxy.
pub async fn metrics(
    State(st): State<Arc<AppState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    let allowed = match &st.cfg.metrics_token {
        Some(t) => bearer(&headers).is_some_and(|b| ct_eq(b.as_bytes(), t.as_bytes())),
        None => is_local(addr, &headers),
    };
    if !allowed {
        return err(StatusCode::FORBIDDEN, "forbidden");
    }
    let Some(h) = &st.metrics else { return err(StatusCode::NOT_FOUND, "disabled") };
    let mut body = h.render();
    let g = &st.gauges;
    use std::sync::atomic::Ordering::Relaxed;
    body.push_str(&format!(
        "# TYPE wtg_rooms gauge\nwtg_rooms {}\n# TYPE wtg_participants gauge\nwtg_participants {}\n# TYPE wtg_sockets gauge\nwtg_sockets {}\n",
        g.rooms.load(Relaxed),
        g.participants.load(Relaxed),
        g.sockets.load(Relaxed)
    ));
    ([(header::CONTENT_TYPE, "text/plain; version=0.0.4")], body).into_response()
}
