//! The media-plane driver (spec 9.6): one task owns the shared UDP socket and the sans-IO SFU. The
//! control actor talks to it over bounded channels; no lock is taken on the packet path.

use crate::control::Req;
use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::net::UdpSocket;
use tokio::sync::mpsc;
use wtg_room::{MediaCmd, MediaEvent};
use wtg_sfu::{Out, Sfu, SfuConfig};

/// Test hook messages (`POST /debug/impair`); nothing in production builds.
#[cfg(feature = "test-hooks")]
pub type TestMsg = (wtg_proto::Pid, wtg_sfu::impair::Impairment);
#[cfg(not(feature = "test-hooks"))]
pub type TestMsg = ();

/// Capacity of the control → media command queue.
pub const MEDIA_QUEUE: usize = 4096;

pub struct Media {
    pub socket: UdpSocket,
    pub sfu: Sfu,
    /// Public addresses of the socket, per address family (what clients send to).
    pub public: Vec<SocketAddr>,
}

impl Media {
    pub async fn bind(bind: &str, port: u16, public_ips: &[IpAddr], hd: bool) -> Result<Self, String> {
        let addr: SocketAddr =
            format!("{}:{port}", if bind.contains(':') { format!("[{bind}]") } else { bind.to_string() })
                .parse()
                .map_err(|e| format!("udp_bind {bind}: {e}"))?;
        let socket = UdpSocket::bind(addr).await.map_err(|e| format!("cannot bind UDP {addr}: {e}"))?;
        let port = socket.local_addr().map_err(|e| e.to_string())?.port();
        let mut public: Vec<SocketAddr> = public_ips.iter().map(|ip| SocketAddr::new(*ip, port)).collect();
        if public.is_empty() && !addr.ip().is_unspecified() {
            public.push(SocketAddr::new(addr.ip(), port));
        }
        if public.is_empty() {
            return Err("public_ips is empty: clients would not know where to send media".into());
        }
        let crypto = Arc::new(str0m::crypto::from_feature_flags());
        let sfu = Sfu::new(SfuConfig { candidates: public.clone(), hd }, crypto);
        tracing::info!(udp = %addr, public = ?public, "media plane listening");
        Ok(Self { socket, sfu, public })
    }

    /// The address a datagram from `source` was sent to, as the SFU knows it.
    fn destination(&self, source: &SocketAddr) -> SocketAddr {
        self.public.iter().find(|a| a.is_ipv4() == source.is_ipv4()).or(self.public.first()).copied().unwrap_or(*source)
    }

    pub async fn run(
        mut self,
        mut cmds: mpsc::Receiver<MediaCmd>,
        ctl: mpsc::Sender<Req>,
        mut test: Option<mpsc::Receiver<TestMsg>>,
    ) {
        let mut buf = vec![0u8; 2048];
        loop {
            let deadline = self.sfu.next_timeout().unwrap_or_else(|| Instant::now() + Duration::from_millis(100));
            let sleep = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline));
            tokio::select! {
                biased;
                r = self.socket.recv_from(&mut buf) => match r {
                    Ok((n, source)) => {
                        let t0 = Instant::now();
                        let before = self.sfu.counters.frames_out;
                        let dest = self.destination(&source);
                        if let Some(data) = buf.get(..n) {
                            self.sfu.handle_packet(t0, source, dest, data);
                        }
                        self.flush(&ctl).await;
                        if self.sfu.counters.frames_out > before {
                            // Time from reading a packet to handing the forwarded packets to the kernel.
                            metrics::histogram!("wtg_sfu_forward_seconds").record(t0.elapsed().as_secs_f64());
                        }
                        metrics::counter!("wtg_udp_packets_in_total").increment(1);
                    }
                    Err(e) => {
                        // ICMP errors (port unreachable) show up here on some platforms; keep going.
                        tracing::debug!("udp recv: {e}");
                    }
                },
                cmd = cmds.recv() => match cmd {
                    Some(cmd) => {
                        self.sfu.handle_cmd(Instant::now(), cmd);
                        self.flush(&ctl).await;
                    }
                    None => return,
                },
                Some(msg) = async { match test.as_mut() { Some(rx) => rx.recv().await, None => std::future::pending().await } } => {
                    self.test(msg);
                }
                _ = sleep => {
                    self.sfu.handle_timeout(Instant::now());
                    self.flush(&ctl).await;
                    metrics::gauge!("wtg_media_transports").set(self.sfu.peer_count() as f64);
                    crate::observe::sfu(&self.sfu.counters);
                }
            }
        }
    }

    #[cfg(feature = "test-hooks")]
    fn test(&mut self, (pid, imp): TestMsg) {
        tracing::info!(%pid, ?imp, "impairment set");
        self.sfu.impair(pid, imp);
    }

    #[cfg(not(feature = "test-hooks"))]
    fn test(&mut self, _: TestMsg) {}

    async fn flush(&mut self, ctl: &mpsc::Sender<Req>) {
        while let Some(o) = self.sfu.poll() {
            match o {
                Out::Transmit(t) => match self.socket.try_send_to(&t.data, t.destination) {
                    Ok(_) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        let _ = self.socket.send_to(&t.data, t.destination).await;
                    }
                    Err(e) => tracing::debug!(dest = %t.destination, "udp send: {e}"),
                },
                Out::Event(ev) => {
                    // Answers must arrive; the rest may be dropped under overload (they are refreshed).
                    let must = matches!(ev, MediaEvent::Answer { .. } | MediaEvent::Slots { .. });
                    if must {
                        let _ = ctl.send(Req::Media(ev)).await;
                    } else if ctl.try_send(Req::Media(ev)).is_err() {
                        metrics::counter!("wtg_media_events_dropped_total").increment(1);
                    }
                }
            }
        }
    }
}
