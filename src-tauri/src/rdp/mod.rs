//! RDP（IronRDP 纯 Rust 协议栈）后端。
//!
//! 链路：`SshService::open_target_stream`（直连 TCP 或多级 SSH `direct_tcpip` 隧道）
//! → X.224/MCS 协商 → TLS 升级 + TOFU 证书指纹守卫 → CredSSP(NLA) → ActiveStage 帧泵。
//!
//! 对外事件（前端 `nebula-shim` 把 `:` 映射成 `__`）：
//! - `rdp:state` `{sessionId, state: connecting|cert-confirm|connected|resized|disconnected|error, ...}`
//! - `rdp:cert_confirm` `{requestId, sessionId, fingerprint, sha256Hex, subject, issuer, validFrom, validTo}`
//!
//! 画面帧不走 JSON：`rdp:connect` 由前端传入 `frameChannel`（Tauri Channel），后端按
//! [`encode_frame_packet`] 的二进制格式推送脏矩形，避免整帧 Base64 阻塞 IPC。

mod cert;
mod frame_out;
mod input;
mod session;
mod session_io;
mod settings;

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot, watch, Mutex as AsyncMutex, Notify};

// NBFR 帧协议与 FrameSink 由 remote_frame.rs 统一提供，RDP / VNC 共用同一份编码分支。
pub use crate::remote_frame::{
    decode_frame_packet, encode_frame_packet, encode_frame_packet_deflate,
    encode_frame_packet_rgb24, encode_frame_packet_rgb24_mode, force_opaque_rgba, rgba_to_rgb24,
    FramePacket, FrameSink, FRAME_HEADER_LEN, FRAME_KIND_DIRTY, FRAME_KIND_FULL, FRAME_MAGIC,
    FRAME_VERSION_DEFLATE, FRAME_VERSION_RAW, FRAME_VERSION_RGB24, FRAME_VERSION_RGB24_DEFLATE,
};

pub use cert::{
    compute_cert_sha256_fingerprints, extract_cert_summary_and_pubkey, fingerprint_mismatch_error,
    fingerprint_of_der, rdp_tofu_lookup_key, summary_of_der, tofu_verdict, RdpCertSummary,
    TofuVerdict,
};
pub use frame_out::{
    crop_rgb24, crop_rgba, encode_full_frame, extract_dirty_rect_rgb24, extract_dirty_rect_rgba,
    frame_interval_for, union_rect, PointerMode,
};
pub(crate) use frame_out::{poll_interval, FrameOut, PointerState, CLIPBOARD_TICK};
pub use input::{
    apply_input_payload, classify_rdp_error, expand_key_combo, sanitize_rdp_dimensions,
    RdpInputPayload,
};
pub use settings::{build_client_config, RdpSettings};

use crate::config::Store;
use crate::rdp_clipboard::{ClipState, SharedClip};
use crate::ssh::SshService;

/// 会话所用的具体流类型：TLS 包住的 SSH 隧道/直连流。
/// 写成具体类型而非泛型参数，是为了绕开 rustc 在 `tokio::spawn` 处的
/// higher-ranked lifetime 误报（泛型 S 的 `Send` 断言无法泛化）。
pub type RdpTlsStream = ironrdp_tls::TlsStream<crate::ssh::BoxStream>;

/// 会话事件发射器：把 `AppHandle` 收成具体类型，避免泛型 `Runtime` 参数
/// 让帧泵未来无法满足 `Send`（`tokio::spawn` 处会报 higher-ranked lifetime）。
pub type StateEmitter = Arc<dyn Fn(Value) + Send + Sync>;

// ───────────────────────────── 会话与命令 ─────────────────────────────

/// 发往会话主循环的控制指令。
#[derive(Debug)]
pub enum RdpCommand {
    Input(RdpInputPayload),
    Resize {
        width: u32,
        height: u32,
        scale_factor: Option<u32>,
    },
    Resync,
    Disconnect,
}

/// RDP 有界指令队列常规上限（含按序入队的移动/点击/滚轮/键盘/缩放）。
pub const RDP_CMD_QUEUE_CAP: usize = 256;
/// 释放事件（按键抬起 / 鼠标抬起 / ReleaseAll）额外预留槽位，满队时绝不静默丢弃释放。
pub const RDP_RELEASE_RESERVE: usize = 64;

fn is_release_input(payload: &RdpInputPayload) -> bool {
    matches!(
        payload,
        RdpInputPayload::MouseButton { pressed: false, .. }
            | RdpInputPayload::Scancode { pressed: false, .. }
            | RdpInputPayload::Unicode { pressed: false, .. }
            | RdpInputPayload::ReleaseAll
    )
}

#[derive(Default)]
struct RdpQueueState {
    items: VecDeque<RdpCommand>,
    resync: bool,
    last_popped_resync: bool,
    disconnect: bool,
    pending_release_all: bool,
    rx_closed: bool,
}

/// RDP 单一保序有界指令队列：
/// - 互斥锁仅在纳秒级入队/出队内持有，绝不跨 `.await`；
/// - 仅合并队列尾部相邻的 `MouseMove`，严格保持 `Move → Click → Wheel → Move` 时序；
/// - `Resync` 与 `Disconnect` 使用独立合并信号位，满队永不丢失；
/// - 释放事件享有预留容量，极端过载退化为 `ReleaseAll` 状态收敛，防止远端粘键。
pub(crate) struct RdpCommandQueue {
    state: StdMutex<RdpQueueState>,
    notify: Notify,
}

pub(crate) struct RdpCommandReceiver {
    queue: Arc<RdpCommandQueue>,
}

impl Drop for RdpCommandReceiver {
    fn drop(&mut self) {
        let mut st = self.queue.state.lock().unwrap_or_else(|e| e.into_inner());
        st.rx_closed = true;
    }
}

impl RdpQueueState {
    /// 一旦主队列腾出预留槽位，立刻把挂起的 `ReleaseAll` 落进 FIFO 尾部，
    /// 确保它严格排在所有后续新输入之前且绝不被持续入队饿死。
    fn materialize_pending_release(&mut self) {
        if self.pending_release_all && self.items.len() < RDP_CMD_QUEUE_CAP + RDP_RELEASE_RESERVE {
            self.items
                .push_back(RdpCommand::Input(RdpInputPayload::ReleaseAll));
            self.pending_release_all = false;
        }
    }
}

impl RdpCommandQueue {
    pub(crate) fn new_pair() -> (Arc<Self>, RdpCommandReceiver) {
        let queue = Arc::new(Self {
            state: StdMutex::new(RdpQueueState::default()),
            notify: Notify::new(),
        });
        let rx = RdpCommandReceiver {
            queue: queue.clone(),
        };
        (queue, rx)
    }

    pub(crate) fn push_input(&self, payload: RdpInputPayload) -> Result<(), String> {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.rx_closed {
            return Err("RDP 会话已结束".to_string());
        }
        st.materialize_pending_release();
        // 仅合并相邻尾部 MouseMove（且不跨越未落队的 pending_release_all 屏障），保持严格先后顺序。
        if let RdpInputPayload::MouseMove { x, y } = payload {
            if !st.pending_release_all {
                if let Some(RdpCommand::Input(RdpInputPayload::MouseMove { x: px, y: py })) =
                    st.items.back_mut()
                {
                    *px = x;
                    *py = y;
                    drop(st);
                    self.notify.notify_one();
                    return Ok(());
                }
            }
            if st.pending_release_all || st.items.len() >= RDP_CMD_QUEUE_CAP {
                return Err("RDP 输入队列繁忙，请稍候".to_string());
            }
            st.items.push_back(RdpCommand::Input(payload));
            drop(st);
            self.notify.notify_one();
            return Ok(());
        }
        if is_release_input(&payload) {
            if !st.pending_release_all && st.items.len() < RDP_CMD_QUEUE_CAP + RDP_RELEASE_RESERVE {
                st.items.push_back(RdpCommand::Input(payload));
            } else {
                // 极端过载连预留槽也耗尽时，记录待执行 ReleaseAll 确保远端不会粘键。
                st.pending_release_all = true;
            }
            drop(st);
            self.notify.notify_one();
            return Ok(());
        }
        if st.pending_release_all || st.items.len() >= RDP_CMD_QUEUE_CAP {
            return Err("RDP 输入队列繁忙，请稍候".to_string());
        }
        st.items.push_back(RdpCommand::Input(payload));
        drop(st);
        self.notify.notify_one();
        Ok(())
    }

    pub(crate) fn push_resize(
        &self,
        width: u32,
        height: u32,
        scale_factor: Option<u32>,
    ) -> Result<(), String> {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.rx_closed {
            return Err("RDP 会话已结束".to_string());
        }
        if let Some(RdpCommand::Resize {
            width: pw,
            height: ph,
            scale_factor: ps,
        }) = st.items.back_mut()
        {
            *pw = width;
            *ph = height;
            *ps = scale_factor;
            drop(st);
            self.notify.notify_one();
            return Ok(());
        }
        if st.items.len() >= RDP_CMD_QUEUE_CAP {
            return Err("RDP 指令队列繁忙，请稍候".to_string());
        }
        st.items.push_back(RdpCommand::Resize {
            width,
            height,
            scale_factor,
        });
        drop(st);
        self.notify.notify_one();
        Ok(())
    }

    pub(crate) fn request_resync(&self) -> Result<(), String> {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.rx_closed {
            return Err("RDP 会话已结束".to_string());
        }
        st.resync = true;
        drop(st);
        self.notify.notify_one();
        Ok(())
    }

    pub(crate) fn request_disconnect(&self) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.disconnect = true;
        drop(st);
        self.notify.notify_one();
    }

    fn pop_next(&self) -> Option<RdpCommand> {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.disconnect {
            st.disconnect = false;
            return Some(RdpCommand::Disconnect);
        }
        let has_work = !st.items.is_empty() || st.pending_release_all;
        // 连续高频 Resync 与输入/补偿释放交替公平出队，绝不饿死主队列或 ReleaseAll。
        if st.resync && (!st.last_popped_resync || !has_work) {
            st.resync = false;
            st.last_popped_resync = true;
            return Some(RdpCommand::Resync);
        }
        st.last_popped_resync = false;
        if let Some(cmd) = st.items.pop_front() {
            // 腾出槽位后立即把溢出登记的 ReleaseAll 落入队尾，使其永远先于后续新输入出队。
            st.materialize_pending_release();
            return Some(cmd);
        }
        if st.pending_release_all {
            st.pending_release_all = false;
            return Some(RdpCommand::Input(RdpInputPayload::ReleaseAll));
        }
        if st.resync {
            st.resync = false;
            st.last_popped_resync = true;
            return Some(RdpCommand::Resync);
        }
        None
    }
}

impl RdpCommandReceiver {
    /// 取消安全的异步出队：先注册 Notify waiter 再检查队列，避免丢唤醒且不跨 await 持锁。
    pub(crate) async fn recv(&self) -> Option<RdpCommand> {
        loop {
            let notified = self.queue.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if let Some(cmd) = self.queue.pop_next() {
                return Some(cmd);
            }
            if Arc::strong_count(&self.queue) == 1 {
                return None;
            }
            notified.await;
        }
    }

    #[cfg(test)]
    pub(crate) fn try_recv(&self) -> Result<RdpCommand, mpsc::error::TryRecvError> {
        if let Some(cmd) = self.queue.pop_next() {
            return Ok(cmd);
        }
        if Arc::strong_count(&self.queue) == 1 {
            return Err(mpsc::error::TryRecvError::Disconnected);
        }
        Err(mpsc::error::TryRecvError::Empty)
    }
}

/// 在线 RDP 会话句柄。
pub struct RdpSession {
    pub session_id: String,
    pub host: Value,
    pub desktop_size: (u16, u16),
    pub hops: usize,
    pub epoch: u64,
    pub alive: Arc<AtomicBool>,
    queue: Arc<RdpCommandQueue>,
}

/// RDP 专用运行时：current-thread runtime + LocalSet，跑在独立线程上。
///
/// 存在的原因是 ironrdp 的握手链路里有 `!Send` 的未来：
/// - `ironrdp_async::NetworkClient::send` 返回的 `impl Future` 没有 `Send` 约束，
///   于是 `connect_finalize` 的整体未来不可证明为 `Send`；
/// - `Framed::read_by_hint(&dyn PduHint)` 同样把 trait object 跨 await 持有。
///
/// 把这些未来丢进 `tokio::spawn` 会直接编译不过，而它们又必须在同一个运行时里
/// 创建并驱动自己的 IO（tokio 的 IO 资源绑定运行时）。所以整个 RDP 链路独占一个
/// LocalSet，Tauri 侧只通过 channel 拿结果。
struct LocalRuntime {
    tx: mpsc::UnboundedSender<Box<dyn FnOnce() + Send + 'static>>,
}

impl LocalRuntime {
    fn new() -> Self {
        let (tx, mut rx) = mpsc::unbounded_channel::<Box<dyn FnOnce() + Send + 'static>>();
        std::thread::Builder::new()
            .name("rdp-runtime".to_string())
            .spawn(move || {
                let rt = match tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                {
                    Ok(rt) => rt,
                    Err(e) => {
                        eprintln!("[rdp] 启动专用运行时失败: {e}");
                        return;
                    }
                };
                let local = tokio::task::LocalSet::new();
                local.block_on(&rt, async move {
                    while let Some(job) = rx.recv().await {
                        job();
                        tokio::task::yield_now().await;
                    }
                });
            })
            .ok();
        Self { tx }
    }

    /// 在 RDP 运行时里派生一个本地任务（未来不必是 `Send`）。
    fn spawn_local<F>(&self, make: F)
    where
        F: FnOnce() -> std::pin::Pin<Box<dyn std::future::Future<Output = ()>>> + Send + 'static,
    {
        let job: Box<dyn FnOnce() + Send> = Box::new(move || {
            tokio::task::spawn_local(make());
        });
        let _ = self.tx.send(job);
    }
}

/// RDP 服务：持有会话表、取消信号与证书确认等待者。
pub struct RdpService {
    pub store: Arc<Store>,
    pub ssh: Arc<SshService>,
    sessions: AsyncMutex<HashMap<String, Arc<RdpSession>>>,
    /// 按连接代次记录取消发送端：只有代次匹配的清理才会移除条目，防止旧代迟到清理误删新代。
    cancels: AsyncMutex<HashMap<String, (u64, watch::Sender<bool>)>>,
    cert_waiters: StdMutex<HashMap<String, oneshot::Sender<bool>>>,
    epoch: AtomicU64,
    /// 同步可读的在线会话计数（窗口关闭守卫在同步回调里，拿不到 tokio 锁）。
    live: AtomicU64,
    runtime: LocalRuntime,
}

struct Ready {
    desktop_size: (u16, u16),
    hops: usize,
}

impl RdpService {
    pub fn new(store: Arc<Store>, ssh: Arc<SshService>) -> Arc<Self> {
        Arc::new(Self {
            store,
            ssh,
            sessions: AsyncMutex::new(HashMap::new()),
            cancels: AsyncMutex::new(HashMap::new()),
            cert_waiters: StdMutex::new(HashMap::new()),
            epoch: AtomicU64::new(1),
            live: AtomicU64::new(0),
            runtime: LocalRuntime::new(),
        })
    }

    /// 在线会话数（同步、无锁；窗口关闭守卫用）。
    pub fn active_sessions(&self) -> usize {
        self.live.load(Ordering::SeqCst) as usize
    }

    fn add_session(
        &self,
        session: Arc<RdpSession>,
    ) -> impl std::future::Future<Output = ()> + Send + '_ {
        async move {
            let mut map = self.sessions.lock().await;
            if map.insert(session.session_id.clone(), session).is_none() {
                self.live.fetch_add(1, Ordering::SeqCst);
            }
        }
    }

    fn drop_session<'a>(
        &'a self,
        session_id: &'a str,
    ) -> impl std::future::Future<Output = Option<Arc<RdpSession>>> + Send + 'a {
        async move {
            let removed = self.sessions.lock().await.remove(session_id);
            if removed.is_some() {
                self.live.fetch_sub(1, Ordering::SeqCst);
            }
            removed
        }
    }

    /// 仅当会话表当前条目的代次与 `epoch` 一致时移除，避免旧代任务退出误删新代会话。
    pub(super) fn drop_session_if_epoch<'a>(
        &'a self,
        session_id: &'a str,
        epoch: u64,
    ) -> impl std::future::Future<Output = Option<Arc<RdpSession>>> + Send + 'a {
        async move {
            let mut map = self.sessions.lock().await;
            if map.get(session_id).is_some_and(|s| s.epoch == epoch) {
                let removed = map.remove(session_id);
                if removed.is_some() {
                    self.live.fetch_sub(1, Ordering::SeqCst);
                }
                return removed;
            }
            None
        }
    }

    /// 仅当取消表当前条目的代次与 `epoch` 一致时移除，避免旧代失败/退出误删新代取消发送端。
    pub(super) fn remove_cancel_if_epoch<'a>(
        &'a self,
        session_id: &'a str,
        epoch: u64,
    ) -> impl std::future::Future<Output = bool> + Send + 'a {
        async move {
            let mut cancels = self.cancels.lock().await;
            if cancels.get(session_id).is_some_and(|(e, _)| *e == epoch) {
                cancels.remove(session_id);
                return true;
            }
            false
        }
    }

    #[cfg(test)]
    pub async fn cancel_count(&self) -> usize {
        self.cancels.lock().await.len()
    }

    #[cfg(test)]
    pub async fn has_cancel(&self, session_id: &str) -> bool {
        self.cancels.lock().await.contains_key(session_id)
    }

    #[cfg(test)]
    pub fn cert_waiter_count(&self) -> usize {
        self.cert_waiters
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .len()
    }

    #[cfg(test)]
    pub(crate) async fn register_cancel_for_test(
        &self,
        session_id: &str,
        epoch: u64,
    ) -> watch::Receiver<bool> {
        let (tx, rx) = watch::channel(false);
        self.cancels
            .lock()
            .await
            .insert(session_id.to_string(), (epoch, tx));
        rx
    }

    #[cfg(test)]
    pub(crate) async fn remove_cancel_if_epoch_for_test(
        &self,
        session_id: &str,
        epoch: u64,
    ) -> bool {
        self.remove_cancel_if_epoch(session_id, epoch).await
    }

    #[cfg(test)]
    pub(crate) async fn install_test_session(
        &self,
        session_id: &str,
        epoch: u64,
    ) -> RdpCommandReceiver {
        let (queue, rx) = RdpCommandQueue::new_pair();
        self.add_session(Arc::new(RdpSession {
            session_id: session_id.to_string(),
            host: json!({}),
            desktop_size: (1280, 800),
            hops: 0,
            epoch,
            alive: Arc::new(AtomicBool::new(true)),
            queue,
        }))
        .await;
        rx
    }

    /// 在线会话数（关窗守卫用）。
    pub async fn session_count(&self) -> usize {
        self.sessions.lock().await.len()
    }

    pub async fn session_ids(&self) -> Vec<String> {
        self.sessions.lock().await.keys().cloned().collect()
    }

    /// 证书确认回调：`rdp:cert_reply` 命中挂起请求时返回 true。
    pub fn resolve_cert_decision(&self, request_id: &str, accept: bool) -> bool {
        let waiter = self
            .cert_waiters
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(request_id);
        match waiter {
            Some(tx) => tx.send(accept).is_ok(),
            None => false,
        }
    }

    /// 建立 RDP 会话：返回协商后的桌面尺寸；帧泵在后台任务里跑。
    ///
    /// 握手与帧泵都在 [`LocalRuntime`] 的 LocalSet 上执行，这里只等一个
    /// `oneshot` 结果——命令处理函数的未来因此保持 `Send`。
    pub async fn connect<R: tauri::Runtime>(
        self: &Arc<Self>,
        app: tauri::AppHandle<R>,
        host_id: &str,
        session_id: Option<String>,
        width: Option<u32>,
        height: Option<u32>,
        frame_sink: Option<FrameSink>,
        prompt_cert: bool,
        compress_frames: bool,
    ) -> Result<Value, String> {
        let host = self.store.host_full(host_id)?;
        // 主机级显示/体验/网络设置(对标 mstsc)
        let settings = RdpSettings::from_host(&host);
        let frame_interval = match settings.frame_rate {
            None => FrameOut::AUTO_START, // 自适应档:从 60fps 起步,再按实测调
            Some(0) => Duration::ZERO,
            Some(fps) => frame_interval_for(fps),
        };
        let session_id = session_id
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("rdp_{host_id}_{}", unix_millis()));
        let epoch = self.epoch.fetch_add(1, Ordering::SeqCst);

        // 同 sessionId 重连：旧代次先终止
        self.retire(&session_id).await;
        let (cancel_tx, cancel_rx) = watch::channel(false);
        self.cancels
            .lock()
            .await
            .insert(session_id.clone(), (epoch, cancel_tx));

        // 固定分辨率优先于「跟随窗口」;用户选了固定档就不要再被窗格尺寸改回去
        let (req_w, req_h) = match settings.resolution {
            Some((w, h)) => sanitize_rdp_dimensions(u32::from(w), u32::from(h)),
            None => sanitize_rdp_dimensions(width.unwrap_or(1280), height.unwrap_or(800)),
        };
        emit_state(
            &app,
            json!({
                "sessionId": session_id,
                "state": "connecting",
                "host": host["host"],
                "port": host["port"],
                "width": req_w,
                "height": req_h,
            }),
        );

        // 剪贴板共享状态：连接期与整个会话期共用，开关关掉就整条通道不注册
        let clip: Option<SharedClip> = settings
            .clipboard
            .then(|| Arc::new(StdMutex::new(ClipState::default())));

        let (ready_tx, ready_rx) = oneshot::channel::<Result<Value, String>>();
        let service = self.clone();
        let sid = session_id.clone();
        self.runtime.spawn_local(move || {
            Box::pin(async move {
                let mut cancel = cancel_rx.clone();
                let handshake = service.handshake(
                    app.clone(),
                    host,
                    sid.clone(),
                    epoch,
                    (req_w, req_h),
                    frame_sink,
                    prompt_cert,
                    cancel_rx,
                    compress_frames,
                    frame_interval,
                    settings,
                    clip,
                );
                tokio::pin!(handshake);
                let result = tokio::select! {
                    res = &mut handshake => res,
                    _ = wait_cancelled(&mut cancel) => Err("连接已取消".to_string()),
                };
                // 注意：握手**成功**时不能把 cancels 里的发送端移除。
                // 握手成功后 run_session 仍然持有 cancel_rx，发送端被丢掉会让
                // `Receiver::changed()` 立刻返回 Err，帧泵以为「已手动断开」当场退出。
                // 握手**失败/取消**则必须按代次回收，否则失败连接会持续滞留在 cancels 表中。

                let out = match result {
                    Ok(ready) => Ok(json!({
                        "sessionId": sid,
                        "width": ready.desktop_size.0,
                        "height": ready.desktop_size.1,
                        "hops": ready.hops,
                        "epoch": epoch,
                    })),
                    Err(err) => {
                        service.remove_cancel_if_epoch(&sid, epoch).await;
                        service.drop_session_if_epoch(&sid, epoch).await;
                        let (code, message) = classify_rdp_error(&err);
                        emit_state(
                            &app,
                            json!({
                                "sessionId": sid,
                                "state": "error",
                                "code": code,
                                "message": message,
                                "rawError": err,
                            }),
                        );
                        Err(message)
                    }
                };
                let _ = ready_tx.send(out);
            })
        });

        match ready_rx.await {
            Ok(result) => result,
            Err(_) => {
                self.remove_cancel_if_epoch(&session_id, epoch).await;
                self.drop_session_if_epoch(&session_id, epoch).await;
                Err("RDP 会话任务异常退出".to_string())
            }
        }
    }

    /// 发送键盘/鼠标输入（IPC 入口）。统一保序有界队列：合并相邻 MouseMove，永不丢释放。
    pub async fn send_input(
        &self,
        session_id: &str,
        payload: RdpInputPayload,
    ) -> Result<(), String> {
        let session = self.session_handle(session_id).await?;
        session.queue.push_input(payload)
    }

    /// 调整远端分辨率。
    pub async fn resize(
        &self,
        session_id: &str,
        width: u32,
        height: u32,
        scale_factor: Option<u32>,
    ) -> Result<(), String> {
        let session = self.session_handle(session_id).await?;
        session.queue.push_resize(width, height, scale_factor)
    }

    /// 请求立即重推一帧整桌面（前端帧队列溢流恢复用）；使用独立合并信号位，满队不丢失。
    pub async fn resync(&self, session_id: &str) -> Result<(), String> {
        let session = self.session_handle(session_id).await?;
        session.queue.request_resync()
    }

    async fn session_handle(&self, session_id: &str) -> Result<Arc<RdpSession>, String> {
        self.sessions
            .lock()
            .await
            .get(session_id)
            .cloned()
            .ok_or_else(|| format!("RDP 会话不存在: {session_id}"))
    }

    /// 断开一个会话（连接中或已连接都适用）。
    pub async fn disconnect(&self, session_id: &str) -> Result<(), String> {
        let canceled = match self.cancels.lock().await.remove(session_id) {
            Some((_, tx)) => tx.send(true).is_ok(),
            None => false,
        };
        let session = self.sessions.lock().await.get(session_id).cloned();
        if let Some(session) = session {
            session.alive.store(false, Ordering::SeqCst);
            session.queue.request_disconnect();
            return Ok(());
        }
        if canceled {
            return Ok(());
        }
        Err(format!("RDP 会话不存在: {session_id}"))
    }

    /// 退出前置：断开全部会话。
    pub async fn disconnect_all(&self) {
        for id in self.session_ids().await {
            let _ = self.disconnect(&id).await;
        }
        let mut cancels = self.cancels.lock().await;
        for (_, (_, tx)) in cancels.drain() {
            let _ = tx.send(true);
        }
    }

    /// 旧代次回收：同 sessionId 重连时先终止上一代。
    async fn retire(&self, session_id: &str) {
        if let Some((_, tx)) = self.cancels.lock().await.remove(session_id) {
            let _ = tx.send(true);
        }
        if let Some(session) = self.drop_session(session_id).await {
            session.alive.store(false, Ordering::SeqCst);
            session.queue.request_disconnect();
        }
    }
}

pub(crate) fn unix_millis() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

/// 等待取消信号（只关心「变成 true」）。
///
/// 显式写出 `impl Future + Send`：`watch::Receiver::changed()` 直接写在泛型 async fn 里
/// 会触发 rustc 的「Send is not general enough」误报，tokio::spawn 就装不下它。
pub(crate) fn wait_cancelled<'a>(
    cancel: &'a mut watch::Receiver<bool>,
) -> impl std::future::Future<Output = ()> + Send + 'a {
    async move {
        if *cancel.borrow_and_update() {
            return;
        }
        loop {
            if cancel.changed().await.is_err() {
                return;
            }
            if *cancel.borrow_and_update() {
                return;
            }
        }
    }
}

pub(crate) fn emit_state<R: tauri::Runtime>(app: &tauri::AppHandle<R>, payload: Value) {
    crate::events::emit_evt(app, "rdp:state", payload);
}
