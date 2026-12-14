//! `GET /ws`: one task per WebSocket. Frames are parsed and validated here (`wtg-proto`), then
//! handed to the control actor. Outgoing frames come from a bounded queue per client.

use crate::control::{CLIENT_QUEUE, Frame, Req, next_conn};
use crate::state::AppState;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use futures_util::{SinkExt, StreamExt};
use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use tokio::sync::mpsc;
use wtg_proto::{MAX_FRAME_BYTES, ParseError, parse_client};

pub async fn handler(
    State(st): State<Arc<AppState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let ip = crate::state::client_ip(addr, &headers);
    if !st.limits.socket_acquire(ip) {
        metrics::counter!("wtg_rejected_total", "kind" => "sockets_per_ip").increment(1);
        return (StatusCode::TOO_MANY_REQUESTS, "too many connections").into_response();
    }
    ws.max_message_size(MAX_FRAME_BYTES).max_frame_size(MAX_FRAME_BYTES).on_upgrade(move |socket| run(st, socket, ip))
}

async fn run(st: Arc<AppState>, socket: WebSocket, ip: IpAddr) {
    let conn = next_conn();
    let (tx, mut rx) = mpsc::channel::<Frame>(CLIENT_QUEUE);
    st.gauges.sockets.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    if st.ctl.send(Req::Open { conn, tx }).await.is_ok() {
        let (mut sink, mut stream) = socket.split();
        let mut writer = tokio::spawn(async move {
            while let Some(f) = rx.recv().await {
                match f {
                    Frame::Text(t) => {
                        if sink.send(Message::Text(t.into())).await.is_err() {
                            break;
                        }
                    }
                    Frame::Close => {
                        let _ = sink.send(Message::Close(None)).await;
                        break;
                    }
                }
            }
            let _ = sink.close().await;
        });
        loop {
            tokio::select! {
                _ = &mut writer => break,
                m = stream.next() => {
                    let req = match m {
                        Some(Ok(Message::Text(t))) => match parse_client(t.as_str()) {
                            Ok(msg) => Req::Msg { conn, msg },
                            Err(err) => Req::Bad { conn, err },
                        },
                        Some(Ok(Message::Binary(_))) => Req::Bad { conn, err: ParseError::NotJson },
                        Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                        Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                    };
                    if st.ctl.send(req).await.is_err() {
                        break;
                    }
                }
            }
        }
        writer.abort();
        let _ = st.ctl.send(Req::Closed { conn }).await;
    }
    st.gauges.sockets.fetch_sub(1, std::sync::atomic::Ordering::Relaxed);
    st.limits.socket_release(ip);
}
