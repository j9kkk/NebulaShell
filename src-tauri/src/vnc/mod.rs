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

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU16, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tokio::sync::{mpsc, watch, Mutex as AsyncMutex, Notify};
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
/// 增量帧请求基线间隔：活跃期约 30fps 向服务端要脏区。
const REFRESH_INTERVAL: Duration = Duration::from_millis(33);
/// 空闲轮询退避档位（毫秒）：连续无帧时 2→8→20→50，有帧/事件/输入立即回到 2。
const IDLE_BACKOFF_MS: [u64; 4] = [2, 8, 20, 50];
/// 空闲增量刷新阶梯阈值（距最后一次有效画面变化或输入的时长）与对应刷新间隔：
/// 500ms 内维持 33ms（~30fps），避免服务端响应 30ms 即把活跃桌面误降为 3fps；
/// 仅在真正连续静止 0.5s / 2s / 5s 后逐步放缓到 66 / 150 / 350ms（F-004）。
const IDLE_REFRESH_STAGES: [(Duration, Duration); 3] = [
    (Duration::from_millis(500), Duration::from_millis(33)),
    (Duration::from_millis(2000), Duration::from_millis(66)),
    (Duration::from_millis(5000), Duration::from_millis(150)),
];
const IDLE_REFRESH_MAX: Duration = Duration::from_millis(350);
/// VNC 有界指令队列常规容量上限。
pub const VNC_CMD_QUEUE_CAP: usize = 256;
/// VNC 释放事件（按键抬起 / 鼠标松开）额外预留槽位，满队不丢失释放。
pub const VNC_RELEASE_RESERVE: usize = 64;

/// 会话空闲轮询退避器（纯状态机，便于单测）：
/// - 轮询 sleep 间隔按连续无事件次数快速从 2→8→20→50ms 退避，降低空闲 CPU 唤醒；
/// - 增量刷新间隔按距最后一次真实画面变化/输入的时间决定，保证活跃桌面稳定 30fps。
#[derive(Debug)]
pub(crate) struct IdleBackoff {
    step: usize,
    last_activity: Instant,
}

impl Default for IdleBackoff {
    fn default() -> Self {
        Self::new()
    }
}

impl IdleBackoff {
    pub(crate) fn new() -> Self {
        Self::with_now(Instant::now())
    }

    pub(crate) fn with_now(now: Instant) -> Self {
        Self {
            step: 0,
            last_activity: now,
        }
    }

    /// 有帧、有事件或有输入时回到最短间隔并刷新最后活跃时间。
    #[cfg(test)]
    pub(crate) fn reset(&mut self) {
        self.record_activity_at(Instant::now());
    }

    pub(crate) fn record_activity_at(&mut self, now: Instant) {
        self.step = 0;
        self.last_activity = now;
    }

    /// 记录一次无帧轮询，返回本轮应等待的时长；连续空闲逐档拉长并封顶。
    pub(crate) fn next_delay(&mut self) -> Duration {
        let idx = self.step.min(IDLE_BACKOFF_MS.len() - 1);
        self.step = (self.step + 1).min(IDLE_BACKOFF_MS.len() - 1);
        Duration::from_millis(IDLE_BACKOFF_MS[idx])
    }

    /// 按距最后一次真实活跃的时间计算增量刷新间隔（活跃期 33ms，连续静止 5s 后收敛至 350ms）。
    pub(crate) fn refresh_interval_at(&self, now: Instant) -> Duration {
        let idle = now.saturating_duration_since(self.last_activity);
        for (threshold, interval) in IDLE_REFRESH_STAGES {
            if idle < threshold {
                return interval.max(REFRESH_INTERVAL);
            }
        }
        IDLE_REFRESH_MAX.max(REFRESH_INTERVAL)
    }
}

/// VNC 极端过载时溢出的去重释放队列上限（覆盖全部物理按键 + 鼠标释放，超限诚实返回 Err 绝不静默吞掉）。
pub const VNC_OVERFLOW_RELEASE_CAP: usize = 256;
/// 同会话并发 IPC 按键乱序抵达时的有界保序等待上限：微秒级乱序自动还原原序，异常失踪不无限阻塞。
const VNC_KEY_SEQ_WAIT_TIMEOUT: Duration = Duration::from_millis(50);

fn is_vnc_release_input(payload: &VncInputPayload, last_button_mask: u8) -> bool {
    match payload {
        VncInputPayload::Key { down: false, .. } => true,
        // 含全松开 (0) 与多键同按时的部分松开（如 button_mask: 3 → 1）
        VncInputPayload::Pointer { button_mask, .. } => {
            *button_mask == 0 || (last_button_mask & !*button_mask) != 0
        }
        _ => false,
    }
}

struct VncQueueState {
    items: VecDeque<VncCommand>,
    resync: bool,
    last_popped_resync: bool,
    disconnect: bool,
    last_button_mask: u8,
    /// 同会话保序门期望的下一个前端按键线序号（仅用于 `wait_key_seq_turn` 还原跨键乱序，不用于丢弃其它键事件）。
    next_key_seq: u64,
    /// 按 keysym 记录已成功入队的最新前端按键线序号：
    /// 仅当同一 keysym 已有更新序号成功入队（`seq <= last_key_seq[keysym]`）时才视为过时并丢弃；
    /// 其它键的超时/拒绝绝不会导致本键迟到的 `keyup` 被误丢。
    last_key_seq: HashMap<u32, u64>,
    overflow_releases: VecDeque<VncCommand>,
    rx_closed: bool,
}

impl Default for VncQueueState {
    fn default() -> Self {
        Self {
            items: VecDeque::new(),
            resync: false,
            last_popped_resync: false,
            disconnect: false,
            last_button_mask: 0,
            next_key_seq: 1,
            last_key_seq: HashMap::new(),
            overflow_releases: VecDeque::new(),
            rx_closed: false,
        }
    }
}

impl VncQueueState {
    /// 主队列腾出预留槽位后，立刻按 FIFO 把溢出释放搬入主队列尾部，
    /// 确保补偿释放严格先于所有后续接受的新输入出队且绝不饥饿。
    fn materialize_overflow_releases(&mut self) {
        while self.items.len() < VNC_CMD_QUEUE_CAP + VNC_RELEASE_RESERVE {
            let Some(cmd) = self.overflow_releases.pop_front() else {
                break;
            };
            self.items.push_back(cmd);
        }
    }
}

/// VNC 单一保序有界指令队列：
/// - 合并相邻同按键掩码的 `Pointer` 移动，严格保留按键/点击顺序；
/// - `Resync` 与 `Disconnect` 使用独立合并信号位，满队永不丢失；
/// - 按键释放与鼠标全松开/部分松开（如 3→1）均享有预留槽位，极端过载进入有序溢出释放队列并在腾槽时先于新输入落队，超限诚实报错绝不静默丢失。
pub(crate) struct VncCommandQueue {
    state: StdMutex<VncQueueState>,
    notify: Notify,
    seq_notify: Notify,
}

pub(crate) struct VncCommandReceiver {
    queue: Arc<VncCommandQueue>,
}

impl Drop for VncCommandReceiver {
    fn drop(&mut self) {
        let mut st = self.queue.state.lock().unwrap_or_else(|e| e.into_inner());
        st.rx_closed = true;
        drop(st);
        self.queue.seq_notify.notify_waiters();
    }
}

impl VncCommandQueue {
    pub(crate) fn new_pair() -> (Arc<Self>, VncCommandReceiver) {
        let queue = Arc::new(Self {
            state: StdMutex::new(VncQueueState::default()),
            notify: Notify::new(),
            seq_notify: Notify::new(),
        });
        let rx = VncCommandReceiver {
            queue: queue.clone(),
        };
        (queue, rx)
    }

    /// 并发 IPC 乱序保序门：若 `seq > next_key_seq`，短暂等待前序事件落地（最长 50ms），
    /// 让同一会话的物理击键、Ctrl+V 粘贴补发和 ⌘+C 快捷键即使在 Tauri 并发任务间乱序抵达也能严格按序入队。
    pub(crate) async fn wait_key_seq_turn(&self, seq: u64) {
        if seq == 0 {
            return;
        }
        {
            let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if st.rx_closed || st.disconnect || seq <= st.next_key_seq {
                return;
            }
        }
        let deadline = tokio::time::Instant::now() + VNC_KEY_SEQ_WAIT_TIMEOUT;
        loop {
            let notified = self.seq_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                if st.rx_closed || st.disconnect || seq <= st.next_key_seq {
                    return;
                }
            }
            let now = tokio::time::Instant::now();
            if now >= deadline {
                return;
            }
            let remain = deadline.saturating_duration_since(now);
            if tokio::time::timeout(remain, notified).await.is_err() {
                return;
            }
        }
    }

    pub(crate) fn push_input(
        &self,
        session_id: &str,
        payload: VncInputPayload,
        key_seq: Option<u64>,
    ) -> Result<(), String> {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.rx_closed {
            return Err(format!("VNC 会话已断开: {session_id}"));
        }
        // 1) 同会话保序门推进：`next_key_seq` 仅用于唤醒等待更晚序号的并发 IPC，不跨键丢弃任何事件；
        // 2) 同键过时保护：仅比较**同一 keysym**已成功入队的 `last_key_seq[keysym]`，
        //    确保已释放键的迟到旧 keydown 被丢弃，同时其它键超时/满队绝不误丢本键迟到的 keyup。
        let mut seq_advanced = false;
        let incoming_key_seq = match (&payload, key_seq) {
            (VncInputPayload::Key { keysym, .. }, Some(seq)) if seq > 0 => {
                if seq >= st.next_key_seq {
                    st.next_key_seq = seq.saturating_add(1);
                    seq_advanced = true;
                }
                let prev_for_key = st.last_key_seq.get(keysym).copied().unwrap_or(0);
                if seq <= prev_for_key {
                    drop(st);
                    if seq_advanced {
                        self.seq_notify.notify_waiters();
                    }
                    return Ok(());
                }
                Some((*keysym, seq))
            }
            _ => None,
        };
        let finish = |notify_seq: bool, res: Result<(), String>| {
            if notify_seq {
                self.seq_notify.notify_waiters();
            }
            res
        };
        st.materialize_overflow_releases();
        // 逻辑队尾（优先 overflow_releases 尾部，否则主队列尾部）若是同按键掩码的 Pointer，
        // 直接原地更新坐标：不跨任何状态屏障、不覆盖不同掩码，也不因溢出队尾为非零掩码而误拒同掩码移动。
        if let VncInputPayload::Pointer { x, y, button_mask } = payload {
            let logical_tail = if !st.overflow_releases.is_empty() {
                st.overflow_releases.back_mut()
            } else {
                st.items.back_mut()
            };
            if let Some(VncCommand::Input(VncInputPayload::Pointer {
                x: px,
                y: py,
                button_mask: pm,
            })) = logical_tail
            {
                if *pm == button_mask {
                    *px = x;
                    *py = y;
                    st.last_button_mask = button_mask;
                    drop(st);
                    self.notify.notify_one();
                    return finish(seq_advanced, Ok(()));
                }
            }
        }
        if is_vnc_release_input(&payload, st.last_button_mask) {
            if st.overflow_releases.is_empty()
                && st.items.len() < VNC_CMD_QUEUE_CAP + VNC_RELEASE_RESERVE
            {
                if let VncInputPayload::Pointer { button_mask, .. } = payload {
                    st.last_button_mask = button_mask;
                }
                st.items.push_back(VncCommand::Input(payload));
            } else {
                match payload {
                    VncInputPayload::Key { keysym, .. } => {
                        let dup = st.overflow_releases.iter().any(|c| {
                            matches!(
                                c,
                                VncCommand::Input(VncInputPayload::Key {
                                    keysym: k,
                                    down: false
                                }) if *k == keysym
                            )
                        });
                        if !dup {
                            if st.overflow_releases.len() >= VNC_OVERFLOW_RELEASE_CAP {
                                drop(st);
                                return finish(
                                    seq_advanced,
                                    Err(format!("VNC 释放队列繁忙: {session_id}")),
                                );
                            }
                            st.overflow_releases.push_back(VncCommand::Input(
                                VncInputPayload::Key {
                                    keysym,
                                    down: false,
                                },
                            ));
                        }
                    }
                    VncInputPayload::Pointer { x, y, button_mask } => {
                        // 仅当溢出尾部 Pointer 与本次按键掩码完全相同时原地合并坐标；
                        // 掩码变化（如 3 → 1 → 2）必须保留独立过渡事件，绝不覆盖吞掉中间释放。
                        let merged = if let Some(VncCommand::Input(VncInputPayload::Pointer {
                            x: px,
                            y: py,
                            button_mask: pm,
                        })) = st.overflow_releases.back_mut()
                        {
                            if *pm == button_mask {
                                *px = x;
                                *py = y;
                                true
                            } else {
                                false
                            }
                        } else {
                            false
                        };
                        if !merged {
                            if st.overflow_releases.len() >= VNC_OVERFLOW_RELEASE_CAP {
                                drop(st);
                                return finish(
                                    seq_advanced,
                                    Err(format!("VNC 释放队列繁忙: {session_id}")),
                                );
                            }
                            st.overflow_releases.push_back(VncCommand::Input(
                                VncInputPayload::Pointer { x, y, button_mask },
                            ));
                        }
                        st.last_button_mask = button_mask;
                    }
                    _ => {}
                }
            }
            if let Some((keysym, seq)) = incoming_key_seq {
                st.last_key_seq.insert(keysym, seq);
            }
            drop(st);
            self.notify.notify_one();
            return finish(seq_advanced, Ok(()));
        }
        if !st.overflow_releases.is_empty() || st.items.len() >= VNC_CMD_QUEUE_CAP {
            drop(st);
            return finish(seq_advanced, Err(format!("VNC 输入队列繁忙: {session_id}")));
        }
        if let VncInputPayload::Pointer { button_mask, .. } = payload {
            st.last_button_mask = button_mask;
        }
        if let Some((keysym, seq)) = incoming_key_seq {
            st.last_key_seq.insert(keysym, seq);
        }
        st.items.push_back(VncCommand::Input(payload));
        drop(st);
        self.notify.notify_one();
        finish(seq_advanced, Ok(()))
    }

    pub(crate) fn request_resync(&self, session_id: &str) -> Result<(), String> {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.rx_closed {
            return Err(format!("VNC 会话已断开: {session_id}"));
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
        self.seq_notify.notify_waiters();
    }

    fn pop_next(&self) -> Option<VncCommand> {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.disconnect {
            st.disconnect = false;
            return Some(VncCommand::Disconnect);
        }
        let has_work = !st.items.is_empty() || !st.overflow_releases.is_empty();
        // 连续高频 Resync 与输入/溢出释放交替公平出队，绝不饿死主队列或补偿释放。
        if st.resync && (!st.last_popped_resync || !has_work) {
            st.resync = false;
            st.last_popped_resync = true;
            return Some(VncCommand::Resync);
        }
        st.last_popped_resync = false;
        if let Some(cmd) = st.items.pop_front() {
            st.materialize_overflow_releases();
            return Some(cmd);
        }
        if let Some(cmd) = st.overflow_releases.pop_front() {
            return Some(cmd);
        }
        if st.resync {
            st.resync = false;
            st.last_popped_resync = true;
            return Some(VncCommand::Resync);
        }
        None
    }
}

impl VncCommandReceiver {
    pub(crate) async fn recv(&self) -> Option<VncCommand> {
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

    pub(crate) fn try_recv(&self) -> Result<VncCommand, mpsc::error::TryRecvError> {
        if let Some(cmd) = self.queue.pop_next() {
            return Ok(cmd);
        }
        if Arc::strong_count(&self.queue) == 1 {
            return Err(mpsc::error::TryRecvError::Disconnected);
        }
        Err(mpsc::error::TryRecvError::Empty)
    }
}

/// 会话事件发射器：`(事件名, 载荷)`。生产环境映射到 `events::emit_evt`，测试收集到内存。
pub type VncEmitter = Arc<dyn Fn(&'static str, Value) + Send + Sync>;

/// VNC 会话表里的一项：有界保序队列 + 独立断开信号 + 只读标记 + 代次。
struct VncSession {
    queue: Arc<VncCommandQueue>,
    disconnect_tx: watch::Sender<bool>,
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

pub(super) const PRE_CANCEL_TTL: Duration = Duration::from_secs(60);
pub(crate) const MAX_PRE_CANCEL: usize = 256;

/// 握手期注册表条目：活跃握手取消句柄，或 `vnc:disconnect` 抢跑于 `vnc:connect` 之前的短 TTL 预取消墓碑。
pub(super) enum PendingConnect {
    Active(watch::Sender<bool>),
    PreCancelled(Instant),
}

/// 仅淘汰已过期的预取消墓碑，绝不在查询阶段误驱逐仍在 TTL 内的有效取消记录。
pub(super) fn prune_expired_pre_cancelled(
    pending: &mut HashMap<String, PendingConnect>,
    now: Instant,
) {
    pending.retain(|_, slot| match slot {
        PendingConnect::Active(_) => true,
        PendingConnect::PreCancelled(at) => now.saturating_duration_since(*at) < PRE_CANCEL_TTL,
    });
}

/// 仅在准备写入新预取消墓碑且已达容量上限时，淘汰最旧的一条墓碑以保持表有界。
pub(super) fn evict_oldest_pre_cancelled_if_full(pending: &mut HashMap<String, PendingConnect>) {
    let pre_count = pending
        .values()
        .filter(|slot| matches!(slot, PendingConnect::PreCancelled(_)))
        .count();
    if pre_count >= MAX_PRE_CANCEL {
        if let Some(oldest_key) = pending
            .iter()
            .filter_map(|(k, slot)| match slot {
                PendingConnect::PreCancelled(at) => Some((k.clone(), *at)),
                PendingConnect::Active(_) => None,
            })
            .min_by_key(|(_, at)| *at)
            .map(|(k, _)| k)
        {
            pending.remove(&oldest_key);
        }
    }
}

/// VNC 会话服务：连接串通 SSH 隧道 / 直连、注册会话、帧泵循环与输入分发。
pub struct VncService {
    store: Arc<Store>,
    ssh: Arc<SshService>,
    sessions: AsyncMutex<HashMap<String, VncSession>>,
    /// 握手与隧道建立期间的取消表（同步短锁，供 RAII Drop 守卫在建连 future 被取消/丢弃时同步回收）。
    pending: StdMutex<HashMap<String, PendingConnect>>,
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
            pending: StdMutex::new(HashMap::new()),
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
    pub(crate) async fn install_test_session(&self, session_id: &str) -> VncCommandReceiver {
        let (rx, _disconnect_rx) = self.install_test_session_with_disconnect(session_id).await;
        rx
    }

    #[cfg(test)]
    pub(crate) async fn install_test_session_with_disconnect(
        &self,
        session_id: &str,
    ) -> (VncCommandReceiver, watch::Receiver<bool>) {
        let (queue, rx) = VncCommandQueue::new_pair();
        let (disconnect_tx, disconnect_rx) = watch::channel(false);
        let mut sessions = self.sessions.lock().await;
        let epoch = NEXT_EPOCH.fetch_add(1, Ordering::Relaxed);
        let replaced = sessions.insert(
            session_id.to_string(),
            VncSession {
                queue,
                disconnect_tx,
                view_only: false,
                epoch,
            },
        );
        if replaced.is_none() {
            self.active.fetch_add(1, Ordering::Relaxed);
        }
        (rx, disconnect_rx)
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
        self.send_input_with_seq(session_id, input, None).await
    }

    /// 带可选单调按键序号的输入分发：
    /// 先释放会话表锁，再通过有界保序门还原 Tauri 并发 IPC 乱序抵达的同会话按键事件，防止吞键或卡键。
    pub async fn send_input_with_seq(
        &self,
        session_id: &str,
        input: VncInputPayload,
        key_seq: Option<u64>,
    ) -> Result<(), String> {
        let (queue, view_only) = {
            let sessions = self.sessions.lock().await;
            let Some(session) = sessions.get(session_id) else {
                return Err(format!("VNC 会话不存在: {session_id}"));
            };
            (session.queue.clone(), session.view_only)
        };
        if view_only && input.is_pointer_or_key() {
            return Ok(());
        }
        if let (VncInputPayload::Key { .. }, Some(seq)) = (&input, key_seq) {
            queue.wait_key_seq_turn(seq).await;
        }
        queue.push_input(session_id, input, key_seq)
    }

    /// 请求立即重推一帧整桌面（前端帧队列溢流恢复用）；独立合并信号位，满队不丢失。
    pub async fn resync(&self, session_id: &str) -> Result<(), String> {
        let sessions = self.sessions.lock().await;
        let Some(session) = sessions.get(session_id) else {
            return Err(format!("VNC 会话不存在: {session_id}"));
        };
        session.queue.request_resync(session_id)
    }

    pub async fn disconnect(&self, session_id: &str) -> Result<(), String> {
        let sessions = self.sessions.lock().await;
        let has_session = sessions.contains_key(session_id);
        let cancelled_pending = {
            let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            let hit = match pending.remove(session_id) {
                Some(PendingConnect::Active(tx)) => {
                    let _ = tx.send(true);
                    true
                }
                Some(PendingConnect::PreCancelled(_)) => false,
                None => false,
            };
            if !hit && !has_session {
                let now = Instant::now();
                prune_expired_pre_cancelled(&mut pending, now);
                evict_oldest_pre_cancelled_if_full(&mut pending);
                pending.insert(session_id.to_string(), PendingConnect::PreCancelled(now));
            }
            hit
        };
        if let Some(session) = sessions.get(session_id) {
            // 同步置位断开信号 + 置位队列断开标志，确保满载队列与阻塞发送下均能即时断开。
            let _ = session.disconnect_tx.send(true);
            session.queue.request_disconnect();
            return Ok(());
        }
        if cancelled_pending {
            return Ok(());
        }
        Err(format!("VNC 会话不存在: {session_id}"))
    }

    pub async fn disconnect_all(&self) {
        let sessions = self.sessions.lock().await;
        {
            let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            for (_, slot) in pending.drain() {
                if let PendingConnect::Active(tx) = slot {
                    let _ = tx.send(true);
                }
            }
        }
        for session in sessions.values() {
            let _ = session.disconnect_tx.send(true);
            session.queue.request_disconnect();
        }
    }
}

/// 等待外部断开信号变为 true（或发送端因会话替换被回收）。
pub(crate) async fn wait_vnc_disconnect(disconnect_rx: &mut watch::Receiver<bool>) {
    loop {
        if *disconnect_rx.borrow() {
            return;
        }
        if disconnect_rx.changed().await.is_err() {
            return;
        }
    }
}

/// 会话主循环：轮询 VncEvent、合帧推送、按空闲时长节流请求增量、处理命令通道。
async fn run_session(
    client: &VncClient,
    ctx: &mut SessionCtx,
    pending_events: &mut Vec<VncEvent>,
    cmd_rx: &mut VncCommandReceiver,
    disconnect_rx: &mut watch::Receiver<bool>,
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
    let now = Instant::now();
    let mut backoff = IdleBackoff::with_now(now);
    let mut next_refresh_at = now + backoff.refresh_interval_at(now);

    loop {
        if *disconnect_rx.borrow() {
            return Ok("已手动断开".to_string());
        }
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
                        let t = Instant::now();
                        backoff.record_activity_at(t);
                        next_refresh_at = t + backoff.refresh_interval_at(t);
                    }
                }
                Ok(None) => break,
                Err(e) => return Err(map_vnc_error(e)),
            }
        }
        let flushed = ctx.flush_frames();
        let now = Instant::now();
        if had_event || flushed {
            backoff.record_activity_at(now);
            let active_deadline = now + REFRESH_INTERVAL;
            if next_refresh_at > active_deadline {
                next_refresh_at = active_deadline;
            }
        }
        if now >= next_refresh_at {
            client
                .input(X11Event::Refresh)
                .await
                .map_err(map_vnc_error)?;
            let after = Instant::now();
            next_refresh_at = after + backoff.refresh_interval_at(after);
        }

        if had_event || flushed {
            // 有帧或有事件：保持高响应节奏，先顺手消费一条待发指令。
            match cmd_rx.try_recv() {
                Ok(VncCommand::Disconnect) => return Ok("已手动断开".to_string()),
                Ok(VncCommand::Input(payload)) => {
                    let t = Instant::now();
                    backoff.record_activity_at(t);
                    let active_deadline = t + REFRESH_INTERVAL;
                    if next_refresh_at > active_deadline {
                        next_refresh_at = active_deadline;
                    }
                    apply_input(client, ctx, payload).await?;
                }
                Ok(VncCommand::Resync) => {
                    ctx.fb.clear_dirty();
                    ctx.send_full();
                }
                Err(mpsc::error::TryRecvError::Empty) => {}
                Err(mpsc::error::TryRecvError::Disconnected) => return Ok("会话已关闭".to_string()),
            }
            tokio::task::yield_now().await;
        } else {
            // 空闲：轮询 sleep 快速退避降 CPU，同时严格不越过下一次刷新截止时刻；输入/断连即时唤醒。
            let poll_delay = backoff.next_delay();
            let until_refresh = next_refresh_at.saturating_duration_since(Instant::now());
            let sleep_for = poll_delay.min(until_refresh);
            tokio::select! {
                biased;
                _ = wait_vnc_disconnect(disconnect_rx) => {
                    return Ok("已手动断开".to_string());
                }
                cmd = cmd_rx.recv() => {
                    let t = Instant::now();
                    backoff.record_activity_at(t);
                    let active_deadline = t + REFRESH_INTERVAL;
                    if next_refresh_at > active_deadline {
                        next_refresh_at = active_deadline;
                    }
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
                _ = tokio::time::sleep(sleep_for) => {}
            }
        }
    }
}
