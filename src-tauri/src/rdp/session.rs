//! RDP 会话握手（X.224/TLS/TOFU/CredSSP）与 ActiveStage 帧泵主循环。

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use ironrdp_cliprdr::CliprdrClient;
use ironrdp_connector::connection_activation::ConnectionActivationFactory;
use ironrdp_connector::sspi::generator::NetworkRequest;
use ironrdp_connector::{
    ClientConnector, ConnectionResult, ConnectorError, ConnectorErrorExt, ConnectorResult,
    ServerName,
};
use ironrdp_displaycontrol::client::DisplayControlClient;
use ironrdp_dvc::DrdynvcClient;
use ironrdp_graphics::image_processing::PixelFormat;
use ironrdp_input::Database as InputDatabase;
use ironrdp_session::image::DecodedImage;
use ironrdp_session::ActiveStageBuilder;
use ironrdp_tokio::{
    connect_begin, connect_finalize, mark_as_upgraded, split_tokio_framed, FramedWrite,
    NetworkClient, TokioFramed,
};
use serde_json::json;
use tokio::sync::watch;

use crate::rdp_clipboard::{spawn_local_poller, ClipboardBridge, SharedClip};
use crate::remote_frame::FrameSink;

use super::session_io::{clipboard_tick, drive_reactivation, write_outputs, Flow};
use super::settings::attach_graphics_pipeline;
use super::{
    apply_input_payload, build_client_config, emit_state, extract_cert_summary_and_pubkey,
    poll_interval, sanitize_rdp_dimensions, wait_cancelled, FrameOut, PointerState, RdpCommand,
    RdpCommandQueue, RdpCommandReceiver, RdpService, RdpSession, RdpSettings, Ready, StateEmitter,
    CLIPBOARD_TICK,
};

/// 连续输入处理配额：每处理至多 8 条本地输入至少让路网络 PDU 读取一次，防止高频输入饿死远端画面。
const RDP_INPUT_BURST_BUDGET: usize = 8;

/// 单步握手（TCP/TLS/CredSSP 激活）超时。
const HANDSHAKE_STEP_TIMEOUT: Duration = Duration::from_secs(30);

/// 局域网/直连场景下的空 NetworkClient：Kerberos KDC 代理未配置时回落 NTLM。
struct NoopNetworkClient;

impl NetworkClient for NoopNetworkClient {
    fn send(
        &mut self,
        _request: &NetworkRequest,
    ) -> impl std::future::Future<Output = ConnectorResult<Vec<u8>>> {
        async {
            Err(ConnectorError::general(
                "Kerberos KDC network proxy is not configured; using NTLM over CredSSP",
            ))
        }
    }
}

impl RdpService {
    /// 握手 → 注册会话 → 起帧泵。
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn handshake<R: tauri::Runtime>(
        self: &Arc<Self>,
        app: tauri::AppHandle<R>,
        host: serde_json::Value,
        session_id: String,
        epoch: u64,
        requested: (u16, u16),
        frame_sink: Option<FrameSink>,
        prompt_cert: bool,
        cancel_rx: watch::Receiver<bool>,
        compress_frames: bool,
        frame_interval: Duration,
        settings: RdpSettings,
        clip: Option<SharedClip>,
    ) -> Result<Ready, String> {
        let host_addr = host["host"].as_str().unwrap_or("").trim().to_string();
        if host_addr.is_empty() {
            return Err("未配置目标主机地址".to_string());
        }
        let port = host["port"]
            .as_i64()
            .filter(|p| (1..=65535).contains(p))
            .map(|p| p as u16)
            .unwrap_or(3389);
        let username = host["username"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Administrator")
            .to_string();
        let password = host["password"].as_str().unwrap_or("").to_string();
        let domain = host["domain"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);

        // 1. 底层流：直连 TCP 或多级 SSH 隧道（跳板句柄必须活到会话结束）
        let (stream, setup_handles) = tokio::time::timeout(
            HANDSHAKE_STEP_TIMEOUT,
            self.ssh.open_target_stream(&host, 3389),
        )
        .await
        .map_err(|_| format!("{host_addr}:{port} 连接超时"))??;
        let hops = setup_handles.0.len();

        // 2. X.224 / MCS 协商
        let config = build_client_config(
            username,
            password,
            domain,
            requested.0,
            requested.1,
            &settings,
        );
        let client_addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)), 0);
        let drdynvc = DrdynvcClient::new()
            .with_dynamic_channel(DisplayControlClient::new(|_| Ok(Vec::new())));
        // 剪贴板共享：CLIPRDR 静态通道，只广告 UTF-16 文本
        let mut connector = ClientConnector::new(config, client_addr).with_static_channel(drdynvc);
        if let Some(shared) = clip.as_ref() {
            connector = connector.with_static_channel(CliprdrClient::new(Box::new(
                ClipboardBridge::new(shared.clone()),
            )));
        }
        let mut framed = TokioFramed::new(stream);
        let should_upgrade = tokio::time::timeout(
            HANDSHAKE_STEP_TIMEOUT,
            connect_begin(&mut framed, &mut connector),
        )
        .await
        .map_err(|_| "RDP 协议协商超时".to_string())?
        .map_err(|e| format!("RDP 协议协商失败: {e}"))?;

        let raw = framed.into_inner_no_leftover();

        // 3. TLS 升级 + TOFU
        let (tls_stream, tls_cert) = tokio::time::timeout(
            HANDSHAKE_STEP_TIMEOUT,
            ironrdp_tls::upgrade_with_certificate_validation(
                raw,
                &host_addr,
                ironrdp_tls::CertificateValidation::DangerouslyAcceptInvalidCertificate,
            ),
        )
        .await
        .map_err(|_| "RDP TLS 握手超时".to_string())?
        .map_err(|e| format!("RDP TLS 握手失败: {e}"))?;

        let (summary, server_public_key) =
            extract_cert_summary_and_pubkey(&tls_cert, &host_addr, port)?;
        self.verify_certificate(&app, &session_id, &summary, prompt_cert, cancel_rx.clone())
            .await?;

        // 4. CredSSP (NLA) + 连接激活
        let upgraded = mark_as_upgraded(should_upgrade, &mut connector);
        let mut tls_framed = TokioFramed::new(tls_stream);
        let mut network_client = NoopNetworkClient;
        let outcome = tokio::time::timeout(
            HANDSHAKE_STEP_TIMEOUT,
            connect_finalize(
                upgraded,
                connector,
                &mut tls_framed,
                &mut network_client,
                ServerName::new(host_addr.clone()),
                server_public_key,
                None,
            ),
        )
        .await
        .map_err(|_| "RDP 认证/激活阶段超时".to_string())?
        .map_err(|e| format!("RDP 认证/激活失败: {e}"))?;
        let connection = outcome.into_connected().map_err(|e| e.to_string())?;

        if *cancel_rx.borrow() {
            return Err("连接已取消".to_string());
        }

        let desktop = (
            connection.desktop_size.width,
            connection.desktop_size.height,
        );
        let (queue, rx) = RdpCommandQueue::new_pair();
        let alive = Arc::new(AtomicBool::new(true));
        self.add_session(Arc::new(RdpSession {
            session_id: session_id.clone(),
            host: host.clone(),
            desktop_size: desktop,
            hops,
            epoch,
            alive: alive.clone(),
            queue,
        }))
        .await;

        emit_state(
            &app,
            json!({
                "sessionId": session_id,
                "state": "connected",
                "width": desktop.0,
                "height": desktop.1,
                "hops": hops,
            }),
        );

        let service = self.clone();
        let sid = session_id.clone();
        let emit: StateEmitter = {
            let app = app.clone();
            Arc::new(move |payload| emit_state(&app, payload))
        };
        // 帧泵同样跑在 RDP 专用 LocalSet 上（未来不必是 Send）。
        tokio::task::spawn_local(async move {
            let reason = Self::run_session(
                service.clone(),
                emit.clone(),
                sid.clone(),
                connection,
                tls_framed,
                rx,
                alive,
                setup_handles,
                frame_sink,
                cancel_rx,
                compress_frames,
                frame_interval,
                settings.clone(),
                clip,
            )
            .await;
            let was_current = service.drop_session_if_epoch(&sid, epoch).await.is_some();
            // 会话自然结束：仅回收本代取消发送端，避免误删同 sessionId 新一代条目
            service.remove_cancel_if_epoch(&sid, epoch).await;
            if was_current {
                emit(json!({
                    "sessionId": sid,
                    "state": "disconnected",
                    "reason": reason,
                }));
            }
        });

        Ok(Ready {
            desktop_size: desktop,
            hops,
        })
    }

    /// 帧泵：读 PDU + 处理控制指令；返回断开原因。
    #[allow(clippy::too_many_arguments)]
    async fn run_session(
        self: Arc<Self>,
        emit: StateEmitter,
        session_id: String,
        connection: ConnectionResult,
        framed: TokioFramed<super::RdpTlsStream>,
        rx: RdpCommandReceiver,
        alive: Arc<AtomicBool>,
        _setup_handles: crate::ssh::SetupHandles,
        frame_sink: Option<FrameSink>,
        cancel_rx: watch::Receiver<bool>,
        compress_frames: bool,
        frame_interval: Duration,
        settings: RdpSettings,
        clip: Option<SharedClip>,
    ) -> String {
        let (mut reader, mut writer) = split_tokio_framed(framed);
        let mut image = DecodedImage::new(
            PixelFormat::RgbA32,
            connection.desktop_size.width,
            connection.desktop_size.height,
        );
        let activation_factory: ConnectionActivationFactory = connection.activation_factory.clone();
        let io_channel_id = connection.io_channel_id;
        let user_channel_id = connection.user_channel_id;
        let mut input_db = InputDatabase::new();
        let mut static_channels = connection.static_channels;
        let gfx = attach_graphics_pipeline(&mut static_channels, settings.egfx);
        if gfx {
            eprintln!("[rdp] EGFX 图形管线已启用（服务端将发送压缩帧）");
        }
        let mut stage = ActiveStageBuilder {
            static_channels,
            user_channel_id,
            io_channel_id,
            message_channel_id: connection.message_channel_id,
            share_id: connection.share_id,
            compression_type: connection.compression_type,
            enable_server_pointer: connection.enable_server_pointer,
            pointer_software_rendering: connection.pointer_software_rendering,
        }
        .build();

        let mut cancel = cancel_rx;
        #[allow(unused_assignments)]
        let mut reason = String::from("网络断开");

        let mut frames = FrameOut::new(
            frame_sink,
            compress_frames && settings.compress,
            frame_interval,
        )
        .with_bandwidth_limit(settings.bandwidth_bps)
        .with_auto(settings.frame_rate.is_none());
        let clip_alive = Arc::new(AtomicBool::new(true));
        if let Some(shared) = clip.as_ref() {
            spawn_local_poller(shared.clone(), clip_alive.clone());
        }
        // 会话建立后先推一帧整桌面：服务端的首帧常常只是登录后重绘的某个脏矩形，
        // 前端需要它来建立/重建离屏缓冲区。
        frames.send_full(&image);

        // 光标由谁画：默认跟随服务端指示，变化时才通知前端一次
        let mut pointer = PointerState::default();
        // 剪贴板轮询定时器固定在循环外：旧实现每次循环重建 `sleep(CLIPBOARD_TICK)`，
        // 高频 PDU/鼠标输入下其它分支不断就绪会把新 sleep 重置掉，剪贴板轮询长期饥饿。
        let mut clip_tick = poll_interval(CLIPBOARD_TICK);
        clip_tick.tick().await;
        // 脏块补发定时器同样固定在循环外，按首块到达时间装弹，避免高频输入/PDU 重置计时器导致尾帧滞留（F-004）。
        let flush_sleep = tokio::time::sleep(Duration::from_secs(3600));
        tokio::pin!(flush_sleep);
        let mut flush_armed = false;
        let mut input_streak: usize = 0;

        enum LoopStep<P> {
            Cancelled,
            FlushDue,
            ClipboardDue,
            Command(Option<RdpCommand>),
            Pdu(P),
        }

        loop {
            pointer.emit_if_changed(&emit, &session_id, None);
            if frames.has_pending() {
                if !flush_armed {
                    flush_sleep
                        .as_mut()
                        .reset(tokio::time::Instant::now() + frames.interval());
                    flush_armed = true;
                }
            } else {
                flush_armed = false;
            }
            // 到期补帧与剪贴板始终优先于输入；连续输入达到配额后把网络读取提到输入之前，
            // 确保高频输入既不压过补帧截止时间，也不饿死远端 PDU 接收。
            let step = if input_streak < RDP_INPUT_BURST_BUDGET {
                tokio::select! {
                    biased;
                    _ = wait_cancelled(&mut cancel) => LoopStep::Cancelled,
                    _ = &mut flush_sleep, if flush_armed => LoopStep::FlushDue,
                    _ = clip_tick.tick(), if clip.is_some() => LoopStep::ClipboardDue,
                    cmd = rx.recv() => LoopStep::Command(cmd),
                    read = reader.read_pdu() => LoopStep::Pdu(read),
                }
            } else {
                tokio::select! {
                    biased;
                    _ = wait_cancelled(&mut cancel) => LoopStep::Cancelled,
                    _ = &mut flush_sleep, if flush_armed => LoopStep::FlushDue,
                    _ = clip_tick.tick(), if clip.is_some() => LoopStep::ClipboardDue,
                    read = reader.read_pdu() => LoopStep::Pdu(read),
                    cmd = rx.recv() => LoopStep::Command(cmd),
                }
            };

            match step {
                LoopStep::Cancelled => {
                    reason = "已手动断开".to_string();
                    break;
                }
                LoopStep::FlushDue => {
                    flush_armed = false;
                    frames.flush(&image, true);
                }
                LoopStep::ClipboardDue => {
                    if let Some(shared) = clip.as_ref() {
                        clipboard_tick(&mut stage, &mut writer, shared).await;
                    }
                }
                LoopStep::Command(cmd) => {
                    if input_streak >= RDP_INPUT_BURST_BUDGET {
                        input_streak = 0;
                    } else {
                        input_streak += 1;
                    }
                    match cmd {
                        None => {
                            reason = "会话已关闭".to_string();
                            break;
                        }
                        Some(RdpCommand::Disconnect) => {
                            let outs = stage.graceful_shutdown().unwrap_or_default();
                            let _ =
                                write_outputs(&mut writer, &image, outs, &mut frames, &mut pointer)
                                    .await;
                            reason = "已手动断开".to_string();
                            break;
                        }
                        Some(RdpCommand::Resync) => {
                            frames.clear_pending();
                            frames.send_full(&image);
                        }
                        // 用户在主机里钉死了分辨率时,窗格拖拽不再改远端
                        Some(RdpCommand::Resize { .. }) if settings.resolution.is_some() => {}
                        Some(RdpCommand::Resize {
                            width,
                            height,
                            scale_factor,
                        }) => {
                            let (w, h) = sanitize_rdp_dimensions(width, height);
                            let encoded = stage.encode_resize(
                                u32::from(w),
                                u32::from(h),
                                scale_factor
                                    .filter(|s| (100..=500).contains(s))
                                    .or(Some(settings.scale_factor)),
                                Some((u32::from(w), u32::from(h))),
                            );
                            match encoded {
                                Some(Ok(bytes)) if !bytes.is_empty() => {
                                    if let Err(e) = writer.write_all(&bytes).await {
                                        reason = format!("发送分辨率调整失败: {e}");
                                        break;
                                    }
                                }
                                Some(Ok(_)) | None => {}
                                Some(Err(e)) => {
                                    reason = format!("编码分辨率调整失败: {e}");
                                    break;
                                }
                            }
                        }
                        Some(RdpCommand::Input(payload)) => {
                            match apply_input_payload(&mut input_db, &payload) {
                                Ok(events) if !events.is_empty() => {
                                    match stage.process_fastpath_input(&mut image, &events) {
                                        Ok(outs) => {
                                            match write_outputs(
                                                &mut writer,
                                                &image,
                                                outs,
                                                &mut frames,
                                                &mut pointer,
                                            )
                                            .await
                                            {
                                                Flow::Continue => {}
                                                Flow::DeactivateAll => {}
                                                Flow::Terminate(why) => {
                                                    reason = why;
                                                    break;
                                                }
                                            }
                                        }
                                        Err(e) => {
                                            reason = format!("输入处理失败: {e}");
                                            break;
                                        }
                                    }
                                }
                                Ok(_) => {}
                                Err(e) => {
                                    reason = e;
                                    break;
                                }
                            }
                        }
                    }
                }
                LoopStep::Pdu(read) => {
                    input_streak = 0;
                    let (action, payload) = match read {
                        Ok(v) => v,
                        Err(e) => {
                            reason = format!("网络读取失败: {e}");
                            break;
                        }
                    };
                    let received_at = reader.last_read_at();
                    let outs = match stage.process(&mut image, action, &payload, received_at) {
                        Ok(v) => v,
                        Err(e) => {
                            reason = format!("协议解码失败: {e}");
                            break;
                        }
                    };
                    match write_outputs(&mut writer, &image, outs, &mut frames, &mut pointer).await
                    {
                        Flow::Continue => {}
                        Flow::Terminate(why) => {
                            reason = why;
                            break;
                        }
                        Flow::DeactivateAll => {
                            match drive_reactivation(
                                &mut reader,
                                &mut writer,
                                &activation_factory,
                                &mut cancel,
                            )
                            .await
                            {
                                Ok(next) => {
                                    stage.reactivate(
                                        io_channel_id,
                                        user_channel_id,
                                        next.share_id,
                                        next.enable_server_pointer,
                                        next.pointer_software_rendering,
                                        next.static_channel_chunk_size,
                                    );
                                    if (next.desktop_size.width, next.desktop_size.height)
                                        != (image.width(), image.height())
                                    {
                                        image = DecodedImage::new(
                                            PixelFormat::RgbA32,
                                            next.desktop_size.width,
                                            next.desktop_size.height,
                                        );
                                        frames.send_full(&image);
                                    }
                                    emit(json!({
                                        "sessionId": session_id,
                                        "state": "resized",
                                        "width": image.width(),
                                        "height": image.height(),
                                    }));
                                }
                                Err(e) => {
                                    reason = e;
                                    break;
                                }
                            }
                        }
                    }
                }
            }
        }

        clip_alive.store(false, Ordering::SeqCst);
        alive.store(false, Ordering::SeqCst);
        reason
    }
}
