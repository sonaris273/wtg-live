//! Test hooks, compiled only with `--features test-hooks` (spec 9.6). Never enable in production.

use crate::control::Req;
use crate::state::AppState;
use axum::Json;
use axum::extract::State;
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use std::sync::Arc;
use tokio::sync::oneshot;

#[derive(Deserialize)]
pub struct KickReq {
    pub pid: Option<String>,
}

/// `POST /debug/kick {"pid": "..."}`: drops the control sockets of one participant (or all).
pub async fn kick(State(st): State<Arc<AppState>>, Json(req): Json<KickReq>) -> Response {
    let (tx, rx) = oneshot::channel();
    if st.ctl.send(Req::Kick { pid: req.pid, reply: tx }).await.is_err() {
        return Json(serde_json::json!({"kicked": 0})).into_response();
    }
    let n = rx.await.unwrap_or(0);
    Json(serde_json::json!({ "kicked": n })).into_response()
}

#[derive(Deserialize)]
pub struct ImpairReq {
    pub pid: String,
    #[serde(flatten)]
    pub imp: wtg_sfu::impair::Impairment,
}

/// `POST /debug/impair {"pid", "up": {...}, "down": {...}}`: network impairment for one participant
/// (spec 9.6). An empty rule clears that direction.
pub async fn impair(State(st): State<Arc<AppState>>, Json(req): Json<ImpairReq>) -> Response {
    let Some(pid) = wtg_proto::Pid::parse(&req.pid) else {
        return (axum::http::StatusCode::BAD_REQUEST, "bad pid").into_response();
    };
    let Some(tx) = &st.media_test else {
        return (axum::http::StatusCode::CONFLICT, "no media plane").into_response();
    };
    let ok = tx.send((pid, req.imp)).await.is_ok();
    Json(serde_json::json!({ "ok": ok })).into_response()
}

pub fn routes() -> axum::Router<Arc<AppState>> {
    axum::Router::new()
        .route("/debug/kick", axum::routing::post(kick))
        .route("/debug/impair", axum::routing::post(impair))
}
