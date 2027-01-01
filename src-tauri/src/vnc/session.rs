//! VNC 连接建立与会话注册：按主机配置建流（SSH 隧道 / 直连）、握手拿到桌面尺寸、
//! 登记会话表并启动帧泵任务。

use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tokio::net::TcpStream;
use tokio::sync::watch;
use vnc::VncEvent;

use crate::remote_frame::FrameSink;
use crate::ssh::{BoxStream, SetupHandles};

use super::{
    map_vnc_error, prune_expired_pre_cancelled, run_session, start_client,
    validate_ard_credentials, FrameBuffer, PendingConnect, SessionCtx, VncAuth, VncEmitter,
    VncService, VncSession, VncSettings, HANDSHAKE_TIMEOUT, INIT_TIMEOUT, NEXT_EPOCH,
    PRE_CANCEL_TTL,
};

/// 建连期 pending 注册的 RAII 守卫：即使外部 abort/drop 建连 future，也能同步只移除自身槽位。
struct PendingConnectGuard {
    service: Arc<VncService>,
    session_id: String,
    tx: watch::Sender<bool>,
}

impl Drop for PendingConnectGuard {
    fn drop(&mut self) {
        let mut pending = self
            .service
            .pending
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if matches!(
            pending.get(&self.session_id),
            Some(PendingConnect::Active(cur)) if cur.same_channel(&self.tx)
        ) {
            pending.remove(&self.session_id);
        }
    }
}

impl VncService {
    /// 测试与生产共用的连接主流程：校验凭据 → 建流 → 握手 → 注册会话 → 起帧泵。
    pub async fn connect_with_emitter(
        self: &Arc<Self>,
        host_id: &str,
        session_id: Option<String>,
        compress_frames: bool,
        frame_sink: Option<FrameSink>,
        emit: VncEmitter,
    ) -> Result<Value, String> {
        let session_id = session_id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("vnc-{}", uuid::Uuid::new_v4()));
        let (pending_tx, mut pending_rx) = watch::channel(false);
        let pre_cancelled = {
            let now = Instant::now();
            let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            prune_expired_pre_cancelled(&mut pending, now);
            match pending.remove(&session_id) {
                Some(PendingConnect::PreCancelled(at))
                    if now.saturating_duration_since(at) < PRE_CANCEL_TTL =>
                {
                    true
                }
                Some(PendingConnect::Active(prev)) => {
                    let _ = prev.send(true);
                    pending.insert(
                        session_id.clone(),
                        PendingConnect::Active(pending_tx.clone()),
                    );
                    false
                }
                _ => {
                    pending.insert(
                        session_id.clone(),
                        PendingConnect::Active(pending_tx.clone()),
                    );
                    false
                }
            }
        };
        if pre_cancelled {
            let message = "已手动断开".to_string();
            emit(
                "vnc:state",
                json!({
                    "sessionId": session_id,
                    "state": "error",
                    "message": message,
                }),
            );
            return Err(message);
        }
        let _pending_guard = PendingConnectGuard {
            service: self.clone(),
            session_id: session_id.clone(),
            tx: pending_tx.clone(),
        };
        emit(
            "vnc:state",
            json!({ "sessionId": session_id, "state": "connecting" }),
        );

        let connect_fut = async {
            let host = self.store.host_full(host_id)?;
            let settings = VncSettings::from_host(&host);
            let host_addr = host["host"].as_str().unwrap_or("").trim().to_string();
            if host_addr.is_empty() {
                return Err("未配置目标主机地址".to_string());
            }
            let port = host["port"]
                .as_i64()
                .filter(|p| (1..=65535).contains(p))
                .map(|p| p as u16)
                .unwrap_or(5900);
            let has_jumps = host["jumpIds"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .any(|x| x.as_str().is_some_and(|s| !s.trim().is_empty()))
                })
                .unwrap_or(false);
            // 隧道策略：
            // - 配置了 jumpIds：经跳板机 SSH direct_tcpip 加密转发（open_target_stream）；
            // - 仅勾选 vncSshTunnel：经目标主机自身 SSH 22 端口 direct_tcpip 到本机 VNC 端口，
            //   SSH 不可达/认证失败直接报错，绝不降级明文；
            // - 否则直连 5900。
            // tunneled 一律按真实建立的 SSH 句柄判断，绝不按配置项谎报。
            let ssh_tunnel_port = self
                .ssh_tunnel_port
                .load(std::sync::atomic::Ordering::Relaxed);
            let (stream, setup_handles) = if has_jumps {
                tokio::time::timeout(HANDSHAKE_TIMEOUT, self.ssh.open_target_stream(&host, 5900))
                    .await
                    .map_err(|_| format!("{host_addr}:{port} 连接超时"))??
            } else if settings.ssh_tunnel {
                tokio::time::timeout(
                    HANDSHAKE_TIMEOUT,
                    self.ssh
                        .open_same_host_tunnel_on(&host, port, ssh_tunnel_port),
                )
                .await
                .map_err(|_| format!("同主机 SSH 隧道 {host_addr}:{ssh_tunnel_port} 连接超时"))?
                .map_err(|e| format!("{host_addr} 无法建立同主机 SSH 隧道: {e}"))?
            } else {
                let addr = format!("{host_addr}:{port}");
                let sock = tokio::time::timeout(HANDSHAKE_TIMEOUT, TcpStream::connect(&addr))
                    .await
                    .map_err(|_| format!("{addr} 连接超时"))?
                    .map_err(|e| format!("{addr} 连接失败: {e}"))?;
                let _ = sock.set_nodelay(true);
                (Box::new(sock) as BoxStream, SetupHandles::default())
            };
            let tunneled = !setup_handles.0.is_empty();
            self.start_session_inner(
                host,
                session_id.clone(),
                stream,
                setup_handles,
                settings,
                compress_frames,
                frame_sink,
                emit.clone(),
                tunneled,
                Some(&pending_tx),
            )
            .await
        };

        let result = tokio::select! {
            biased;
            _ = super::wait_vnc_disconnect(&mut pending_rx) => Err("已手动断开".to_string()),
            res = connect_fut => res,
        };
        drop(_pending_guard);

        if let Err(message) = &result {
            emit(
                "vnc:state",
                json!({
                    "sessionId": session_id,
                    "state": "error",
                    "message": message,
                }),
            );
        }
        result
    }

    /// 在已建立的流上完成 VNC 握手并把会话登记进表、起帧泵任务。
    /// 测试直接传入 duplex 流，绕开真实 TCP/SSH 建连。
    #[allow(clippy::too_many_arguments)]
    pub async fn start_session(
        self: &Arc<Self>,
        host: Value,
        session_id: String,
        stream: BoxStream,
        setup_handles: SetupHandles,
        settings: VncSettings,
        compress_frames: bool,
        frame_sink: Option<FrameSink>,
        emit: VncEmitter,
        tunneled: bool,
    ) -> Result<Value, String> {
        self.start_session_inner(
            host,
            session_id,
            stream,
            setup_handles,
            settings,
            compress_frames,
            frame_sink,
            emit,
            tunneled,
            None,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn start_session_inner(
        self: &Arc<Self>,
        host: Value,
        session_id: String,
        stream: BoxStream,
        setup_handles: SetupHandles,
        settings: VncSettings,
        compress_frames: bool,
        frame_sink: Option<FrameSink>,
        emit: VncEmitter,
        tunneled: bool,
        pending_tx: Option<&watch::Sender<bool>>,
    ) -> Result<Value, String> {
        let username = host["username"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("macos")
            .to_string();
        let password = host["password"].as_str().unwrap_or("").to_string();
        if password.is_empty() {
            return Err("VNC 密码未配置，请先在主机配置中填写密码".to_string());
        }
        let auth_mode = settings.auth_mode.clone();
        let auth = if auth_mode == "vnc-password" {
            VncAuth::Password {
                password: password.clone(),
            }
        } else {
            validate_ard_credentials(&username, &password)?;
            VncAuth::Ard {
                username: username.clone(),
                password: password.clone(),
            }
        };

        let client = tokio::time::timeout(HANDSHAKE_TIMEOUT, start_client(stream, &auth))
            .await
            .map_err(|_| "VNC 握手超时".to_string())?
            .map_err(map_vnc_error)?;

        // 握手后服务端的第一条事件固定是 SetResolution；沿途其它事件留到帧泵里处理。
        let mut pending_events: Vec<VncEvent> = Vec::new();
        let resolution = {
            let wait = async {
                loop {
                    match client.poll_event().await {
                        Ok(Some(VncEvent::SetResolution(screen))) => {
                            break Ok((screen.width, screen.height));
                        }
                        Ok(Some(event)) => pending_events.push(event),
                        Ok(None) => tokio::time::sleep(Duration::from_millis(2)).await,
                        Err(e) => break Err(map_vnc_error(e)),
                    }
                }
            };
            tokio::time::timeout(INIT_TIMEOUT, wait)
                .await
                .map_err(|_| "等待 VNC 桌面尺寸超时".to_string())?
        };
        let (width, height) = resolution?;
        if width == 0 || height == 0 {
            return Err("VNC 服务端返回了无效的桌面尺寸".to_string());
        }
        let desktop_name = client.server_name().to_string();

        let mut fb = FrameBuffer::new(width, height);
        // 前端声明支持 deflate 才压缩（v4）；否则固定发未压缩 v3 裸 RGB24。
        fb.set_compression(compress_frames);
        let mut ctx = SessionCtx {
            session_id: session_id.clone(),
            settings: settings.clone(),
            tunneled,
            auth_mode: auth_mode.clone(),
            desktop_name: desktop_name.clone(),
            fb,
            emit: emit.clone(),
            frame_sink,
        };

        let epoch = NEXT_EPOCH.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let (queue, mut rx) = super::VncCommandQueue::new_pair();
        let (disconnect_tx, mut disconnect_rx) = watch::channel(false);
        {
            let mut sessions = self.sessions.lock().await;
            if let Some(ptx) = pending_tx {
                let still_pending = {
                    let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
                    let ok = matches!(
                        pending.get(&session_id),
                        Some(PendingConnect::Active(cur)) if cur.same_channel(ptx)
                    ) && !*ptx.borrow();
                    if ok {
                        pending.remove(&session_id);
                    }
                    ok
                };
                if !still_pending {
                    drop(sessions);
                    let _ = client.close().await;
                    return Err("已手动断开".to_string());
                }
            }
            if let Some(old) = sessions.insert(
                session_id.clone(),
                VncSession {
                    queue,
                    disconnect_tx,
                    view_only: settings.view_only,
                    epoch,
                },
            ) {
                let _ = old.disconnect_tx.send(true);
                old.queue.request_disconnect();
            } else {
                self.active
                    .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            }
        }

        ctx.emit_state(
            "connected",
            json!({
                "width": width,
                "height": height,
                "desktopName": desktop_name.clone(),
                "tunneled": tunneled,
                "authMode": auth_mode.clone(),
            }),
        );
        ctx.send_full();

        let service = self.clone();
        let task_session_id = session_id.clone();
        tokio::spawn(async move {
            let _setup_handles = setup_handles;
            let mut abort_rx = disconnect_rx.clone();
            // 断开信号与整个 run_session 竞争，可立即打断阻塞中的 client.input().await 并统一关闭客户端。
            let outcome = tokio::select! {
                biased;
                _ = super::wait_vnc_disconnect(&mut abort_rx) => Ok("已手动断开".to_string()),
                res = run_session(
                    &client,
                    &mut ctx,
                    &mut pending_events,
                    &mut rx,
                    &mut disconnect_rx,
                ) => res,
            };
            let _ = client.close().await;

            let mut sessions = service.sessions.lock().await;
            let current = sessions
                .get(&task_session_id)
                .is_some_and(|s| s.epoch == epoch);
            if current {
                sessions.remove(&task_session_id);
                service
                    .active
                    .fetch_sub(1, std::sync::atomic::Ordering::Relaxed);
            }
            drop(sessions);
            if !current {
                return; // 同 sessionId 已被新会话接管，不再覆盖前端状态
            }
            match outcome {
                Ok(reason) => ctx.emit_state("disconnected", json!({ "reason": reason })),
                Err(message) => {
                    ctx.emit_state("error", json!({ "message": message, "reason": message }));
                    ctx.emit_state("disconnected", json!({ "reason": message }));
                }
            }
        });

        Ok(json!({
            "sessionId": session_id,
            "width": width,
            "height": height,
            "desktopName": desktop_name,
            "authMode": auth_mode,
            "tunneled": tunneled,
        }))
    }
}
