//! VNC / macOS 屏幕共享（Apple ARD）远程桌面后端（#11）。
//!
//! 设计要点：
//! - 传输复用 [`SshService::open_target_stream`] 的 [`BoxStream`]：直连 `tcp:5900` 与
//!   多级 SSH `direct_tcpip` 隧道返回同一条抽象流，原样喂给 `vnc_rs` 的 `VncConnector`。
//!   由于 RFB 协议本身没有传输层加密，跨公网访问应配置 `jumpIds`（SSH 隧道）。
//! - 认证支持 Apple ARD（`RFB 003.889` / Security Type 30 / 4096-bit DH）与传统
//!   VNC 密码（Type 2 / DES 挑战）。ARD 凭据块每个字段上限 64 字节，连接前显式校验。
//! - 画面复用 [`crate::remote_frame`] 的 NBFR 帧通道：维护离屏 RGB24 framebuffer，
//!   把 `VncEvent::RawImage` 落进缓冲区并按 64×64 瓦片记账，同一 tick 内合并相邻脏
//!   瓦片，按 ~30fps 节流推送 `FRAME_KIND_DIRTY` 包；连接建立与分辨率变化时推整帧
//!   `FRAME_KIND_FULL`。首帧合帧避免 IPC 帧包风暴。
//! - 只读模式（`vncViewOnly=true`）在后端直接丢弃 `pointer`/`key` 输入；原生 RFB
//!   剪贴板（方案 A，仅 ASCII/Latin-1）由 `vncClipboard` 开关控制双向收发。

mod framebuffer;
mod input;
mod protocol;
mod session;

pub use framebuffer::FrameBuffer;
pub use input::VncInputPayload;
pub use protocol::{
    connector, map_vnc_error, start_client, validate_ard_credentials, AppleRfbVersionStream,
    CredFuture, VncAuth, VncSettings,
};

use std::collections::HashMap;
use std::sync::atomic::{AtomicU16, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tokio::sync::{mpsc, Mutex as AsyncMutex};
use vnc::{VncClient, VncEvent, X11Event};

use crate::config::Store;
use crate::remote_frame::FrameSink;
use crate::ssh::SshService;

use input::apply_input;

/// 单步握手/TCP 建连超时。
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(30);
/// 等待服务端 ServerInit 后首个 SetResolution 事件的上限。
const INIT_TIMEOUT: Duration = Duration::from_secs(10);
/// 帧包节流间隔：约 30fps。
const FRAME_INTERVAL: Duration = Duration::from_millis(33);
/// 增量帧请求间隔：约 30fps 向服务端要脏区。
const REFRESH_INTERVAL: Duration = Duration::from_millis(33);
/// 空闲轮询退避档位（毫秒）：连续无帧时 2→8→20→50，有帧/事件/输入立即回到 2。
const IDLE_BACKOFF_MS: [u64; 4] = [2, 8, 20, 50];

/// 会话空闲轮询退避器（纯状态机，便于单测）：
/// 旧实现空闲时固定 2ms（500 次/秒）忙轮询，改成按连续无帧次数渐进退避。
#[derive(Debug, Default)]
pub(crate) struct IdleBackoff {
    step: usize,
}

impl IdleBackoff {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// 有帧、有事件或有输入时回到最短间隔。
    pub(crate) fn reset(&mut self) {
        self.step = 0;
    }

    /// 记录一次无帧轮询，返回本轮应等待的时长；连续空闲逐档拉长并封顶。
    pub(crate) fn next_delay(&mut self) -> Duration {
        let idx = self.step.min(IDLE_BACKOFF_MS.len() - 1);
        self.step = (self.step + 1).min(IDLE_BACKOFF_MS.len() - 1);
        Duration::from_millis(IDLE_BACKOFF_MS[idx])
    }
}

/// 会话事件发射器：`(事件名, 载荷)`。生产环境映射到 `events::emit_evt`，测试收集到内存。
pub type VncEmitter = Arc<dyn Fn(&'static str, Value) + Send + Sync>;

/// VNC 会话表里的一项：输入命令队列 + 只读标记 + 代次。
struct VncSession {
    tx: mpsc::UnboundedSender<VncCommand>,
    view_only: bool,
    epoch: u64,
}

pub(crate) enum VncCommand {
    Input(VncInputPayload),
    Resync,
    Disconnect,
}

static NEXT_EPOCH: AtomicU64 = AtomicU64::new(1);

/// 单个会话的运行上下文：帧缓冲、设置、事件发射器。
struct SessionCtx {
    session_id: String,
    settings: VncSettings,
    tunneled: bool,
    auth_mode: String,
    desktop_name: String,
    fb: FrameBuffer,
    emit: VncEmitter,
    frame_sink: Option<FrameSink>,
}

impl SessionCtx {
    fn emit(&self, name: &'static str, payload: Value) {
        (self.emit)(name, payload);
    }

    fn emit_state(&self, state: &str, extra: Value) {
        let mut payload = json!({
            "sessionId": self.session_id.clone(),
            "state": state,
        });
        if let (Some(obj), Some(extra)) = (payload.as_object_mut(), extra.as_object()) {
            for (k, v) in extra {
                obj.insert(k.clone(), v.clone());
            }
        }
        self.emit("vnc:state", payload);
    }

    fn send_full(&self) {
        if let Some(sink) = self.frame_sink.as_ref() {
            sink(self.fb.full_packet());
        }
    }

    /// 把缓冲里的脏瓦片合帧推给前端；返回本次是否真的发出了帧。
    fn flush_frames(&mut self) -> bool {
        if !self.fb.has_dirty() || !self.fb.due(FRAME_INTERVAL) {
            return false;
        }
        let packets = self.fb.take_dirty_packets();
        if let Some(sink) = self.frame_sink.as_ref() {
            for packet in packets {
                sink(packet);
            }
        }
        true
    }

    /// 处理一个 `VncEvent`；返回 `true` 表示需要向服务端发 `FullRefresh`。
    fn handle_event(&mut self, event: VncEvent) -> Result<bool, String> {
        match event {
            VncEvent::SetResolution(screen) => {
                let (w, h) = (screen.width, screen.height);
                if w == 0 || h == 0 {
                    return Err("VNC 服务端返回了无效的桌面尺寸".to_string());
                }
                if self.fb.resize(w, h) {
                    self.emit_state(
                        "resized",
                        json!({
                            "width": w,
                            "height": h,
                            "desktopName": self.desktop_name.clone(),
                            "tunneled": self.tunneled,
                            "authMode": self.auth_mode.clone(),
                        }),
                    );
                    self.send_full();
                    return Ok(true);
                }
                Ok(false)
            }
            VncEvent::RawImage(rect, pixels) => {
                // 只落缓冲 + 记脏瓦片；合帧推送统一在事件批处理结束后由
                // `flush_frames` 做，同一 tick 内的多个 ZRLE tile 才能并成一块。
                self.fb.blit_rgba(rect, &pixels);
                Ok(false)
            }
            VncEvent::Copy(dst, src) => {
                // NBFR 没有 CopyRect op：在离屏缓冲就地重放并把目标区记为脏区。
                self.fb.copy_rect(dst, src);
                Ok(false)
            }
            VncEvent::Text(text) => {
                if self.settings.clipboard {
                    self.emit(
                        "vnc:clipboard",
                        json!({ "sessionId": self.session_id.clone(), "text": text }),
                    );
                }
                Ok(false)
            }
            VncEvent::Error(message) => Err(format!("VNC 服务端错误: {message}")),
            _ => Ok(false),
        }
    }
}

/// VNC 会话服务：连接串通 SSH 隧道 / 直连、注册会话、帧泵循环与输入分发。
pub struct VncService {
    store: Arc<Store>,
    ssh: Arc<SshService>,
    sessions: AsyncMutex<HashMap<String, VncSession>>,
    active: AtomicUsize,
    /// 同主机 SSH 隧道（`vncSshTunnel=true` 且无跳板机）连接的 SSH 端口。
    /// 生产恒为 22；单测注入 mock sshd 端口验证真实加密转发链路。
    ssh_tunnel_port: AtomicU16,
}

impl VncService {
    pub fn new(store: Arc<Store>, ssh: Arc<SshService>) -> Arc<Self> {
        Arc::new(Self {
            store,
            ssh,
            sessions: AsyncMutex::new(HashMap::new()),
            active: AtomicUsize::new(0),
            ssh_tunnel_port: AtomicU16::new(SshService::SAME_HOST_SSH_PORT),
        })
    }

    /// 单测注入同主机 SSH 隧道端口（生产路径不调用，保持 22）。
    #[cfg(test)]
    pub(crate) fn set_ssh_tunnel_port(&self, port: u16) {
        self.ssh_tunnel_port.store(port, Ordering::Relaxed);
    }

    /// 单测钩子：不跑真实 RFB 握手，直接在会话表登记一条「已连接」会话。
    /// 供升级守卫 / 退出清理这类跨模块回归验证 active_sessions 与 disconnect_all。
    #[cfg(test)]
    pub(crate) async fn install_test_session(
        &self,
        session_id: &str,
    ) -> mpsc::UnboundedReceiver<VncCommand> {
        let (tx, rx) = mpsc::unbounded_channel();
        let mut sessions = self.sessions.lock().await;
        let epoch = NEXT_EPOCH.fetch_add(1, Ordering::Relaxed);
        let replaced = sessions.insert(
            session_id.to_string(),
            VncSession {
                tx,
                view_only: false,
                epoch,
            },
        );
        if replaced.is_none() {
            self.active.fetch_add(1, Ordering::Relaxed);
        }
        rx
    }

    pub async fn session_ids(&self) -> Vec<String> {
        self.sessions.lock().await.keys().cloned().collect()
    }

    pub fn active_sessions(&self) -> usize {
        self.active.load(Ordering::Relaxed)
    }

    /// 生产入口：从 `Store` 取主机、按配置建流并启动会话，事件经 Tauri 发出。
    pub async fn connect<R: tauri::Runtime>(
        self: &Arc<Self>,
        app: tauri::AppHandle<R>,
        host_id: &str,
        session_id: Option<String>,
        compress_frames: bool,
        frame_sink: Option<FrameSink>,
    ) -> Result<Value, String> {
        let emit: VncEmitter = Arc::new(move |name, payload| {
            crate::events::emit_evt(&app, name, payload);
        });
        self.connect_with_emitter(host_id, session_id, compress_frames, frame_sink, emit)
            .await
    }

    /// 分发前端输入；只读模式下丢弃 pointer/key，剪贴板开关关闭时丢弃 clipboard。
    pub async fn send_input(&self, session_id: &str, input: VncInputPayload) -> Result<(), String> {
        let sessions = self.sessions.lock().await;
        let Some(session) = sessions.get(session_id) else {
            return Err(format!("VNC 会话不存在: {session_id}"));
        };
        if session.view_only && input.is_pointer_or_key() {
            return Ok(());
        }
        session
            .tx
            .send(VncCommand::Input(input))
            .map_err(|_| format!("VNC 会话已断开: {session_id}"))
    }

    /// 请求立即重推一帧整桌面（前端帧队列溢流恢复用）。
    pub async fn resync(&self, session_id: &str) -> Result<(), String> {
        let sessions = self.sessions.lock().await;
        let Some(session) = sessions.get(session_id) else {
            return Err(format!("VNC 会话不存在: {session_id}"));
        };
        session
            .tx
            .send(VncCommand::Resync)
            .map_err(|_| format!("VNC 会话已断开: {session_id}"))
    }

    pub async fn disconnect(&self, session_id: &str) -> Result<(), String> {
        let sessions = self.sessions.lock().await;
        let Some(session) = sessions.get(session_id) else {
            return Err(format!("VNC 会话不存在: {session_id}"));
        };
        // 会话从表里移除与 disconnected 事件由帧泵任务统一收尾，
        // 这样同 sessionId 重连接管（epoch 变化）时不会误报旧会话断开。
        let _ = session.tx.send(VncCommand::Disconnect);
        Ok(())
    }

    pub async fn disconnect_all(&self) {
        let sessions = self.sessions.lock().await;
        for session in sessions.values() {
            let _ = session.tx.send(VncCommand::Disconnect);
        }
    }
}

/// 会话主循环：轮询 VncEvent、合帧推送、节流请求增量、处理命令通道。
async fn run_session(
    client: &VncClient,
    ctx: &mut SessionCtx,
    pending_events: &mut Vec<VncEvent>,
    cmd_rx: &mut mpsc::UnboundedReceiver<VncCommand>,
) -> Result<String, String> {
    let mut need_full = false;
    for event in pending_events.drain(..) {
        if ctx.handle_event(event)? {
            need_full = true;
        }
    }
    if need_full {
        client
            .input(X11Event::FullRefresh)
            .await
            .map_err(map_vnc_error)?;
    }
    let mut last_refresh = Instant::now();
    let mut backoff = IdleBackoff::new();

    loop {
        let mut had_event = false;
        loop {
            match client.poll_event().await {
                Ok(Some(event)) => {
                    had_event = true;
                    if ctx.handle_event(event)? {
                        client
                            .input(X11Event::FullRefresh)
                            .await
                            .map_err(map_vnc_error)?;
                        last_refresh = Instant::now();
                    }
                }
                Ok(None) => break,
                Err(e) => return Err(map_vnc_error(e)),
            }
        }
        let flushed = ctx.flush_frames();
        if last_refresh.elapsed() >= REFRESH_INTERVAL {
            client
                .input(X11Event::Refresh)
                .await
                .map_err(map_vnc_error)?;
            last_refresh = Instant::now();
        }

        if had_event || flushed {
            // 有帧或有事件：保持 2ms 高响应节奏，并重置退避档位。
            backoff.reset();
            match cmd_rx.try_recv() {
                Ok(VncCommand::Disconnect) => return Ok("已手动断开".to_string()),
                Ok(VncCommand::Input(payload)) => apply_input(client, ctx, payload).await?,
                Ok(VncCommand::Resync) => {
                    ctx.fb.clear_dirty();
                    ctx.send_full();
                }
                Err(mpsc::error::TryRecvError::Empty) => {}
                Err(mpsc::error::TryRecvError::Disconnected) => return Ok("会话已关闭".to_string()),
            }
            tokio::task::yield_now().await;
        } else {
            // 空闲：按连续无帧次数渐进退避，输入/断连事件仍即时唤醒。
            let delay = backoff.next_delay();
            tokio::select! {
                cmd = cmd_rx.recv() => {
                    backoff.reset();
                    match cmd {
                        Some(VncCommand::Disconnect) => return Ok("已手动断开".to_string()),
                        Some(VncCommand::Input(payload)) => apply_input(client, ctx, payload).await?,
                        Some(VncCommand::Resync) => {
                            ctx.fb.clear_dirty();
                            ctx.send_full();
                        }
                        None => return Ok("会话已关闭".to_string()),
                    }
                }
                _ = tokio::time::sleep(delay) => {}
            }
        }
    }
}
