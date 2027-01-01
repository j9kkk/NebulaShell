// SSH 会话模型与生命周期:Session / SessionKind / PendingGuard、代次(epoch)、断开回收。
use russh::client::Handle;
use serde_json::Value;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;

use crate::events::emit_evt;
use crate::state::record_session_event;

use super::handler::{
    disconnect_reason_label, disconnect_status_payload, post_connect_drop_message,
    DisconnectSignal, PendingRemoteForwards, SshHandler,
};
use super::page::PageBinding;
use super::probe::PingChannel;
use super::SshService;

/// 判断会话是否仍是当前代(旧泵退出前避免误动新会话)。
/// 只读会话自持的 alive 标记,不锁全局会话表 —— 这张表同时被 exec(监控探针
/// 全程持有)、write、resize 抢占,数据泵热路径上再排一次队会把高 RTT 链路上
/// 每 3 秒一次的探针放大成"输入/输出周期性冻结"。
pub(super) fn is_alive(session: &Session) -> bool {
    session.alive.load(Ordering::Relaxed)
}

/// 会话日志的断开原因文案(与 ssh:status 载荷对应)。
pub(crate) fn pump_exit_reason(st: &serde_json::Value) -> String {
    match st["state"].as_str() {
        Some("exited") => match st.get("code") {
            Some(code) => format!("远端会话已退出（退出码 {}）", code),
            None => "远端会话被信号终止".into(),
        },
        _ => disconnect_reason_label(st["reason"].as_str().unwrap_or("network")).into(),
    }
}

/// 彻底关闭一个会话(跳板链 + 主连接):先有界发 DISCONNECT,再同步强关 fd 兜底。
pub(super) async fn shut_down_session(session: Arc<Session>) {
    session.mark_dead();
    struct CloseOnDrop(Arc<Session>);
    impl Drop for CloseOnDrop {
        fn drop(&mut self) {
            self.0.kill_transport();
        }
    }
    let guard = CloseOnDrop(session);
    let _ = tokio::time::timeout(super::GRACEFUL_CLOSE_BUDGET, graceful_close(&guard.0)).await;
}

/// 尽力发一条 `SSH_MSG_DISCONNECT` 并等对端收尾。每一跳各带短超时。
async fn graceful_close(session: &Session) {
    for j in &session.jump_handles {
        let _ = tokio::time::timeout(
            super::TRANSPORT_DISCONNECT_TIMEOUT,
            j.disconnect(russh::Disconnect::ByApplication, "", "en"),
        )
        .await;
    }
    // 读锁:关闭只需要 &Handle,不该和「开通道」的读锁互斥,更不能因为有人在
    // 等 `tcpip_forward` 的写锁而永久排在后面。
    if let Ok(handle) = tokio::time::timeout(super::HANDLE_LOCK_WAIT, session.handle.read()).await {
        let _ = tokio::time::timeout(
            super::TRANSPORT_DISCONNECT_TIMEOUT,
            handle.disconnect(russh::Disconnect::ByApplication, "", "en"),
        )
        .await;
    }
}

/// 退役一代会话(同 SID 替换 / 断开 / 回收 / 页面换代共用收尾)：
/// 按需停本代探活、清主机缓存、有界关闭传输并按 epoch 回收 SFTP 缓存。
impl SshService {
    pub(super) async fn finalize_session_teardown(
        &self,
        session_id: &str,
        session: Arc<Session>,
        clear_hostinfo_cache: bool,
        stop_probe: bool,
    ) {
        let epoch = session.epoch;
        if stop_probe {
            self.stop_latency_probe_for(session_id, epoch);
        }
        if clear_hostinfo_cache {
            crate::ai_tools::hostinfo::clear_session_cache(session_id);
        }
        shut_down_session(session).await;
        self.forget_sftp_for(session_id, epoch).await;
    }

    pub(super) async fn retire_session(&self, session_id: String, session: Arc<Session>) {
        self.finalize_session_teardown(&session_id, session, false, false)
            .await;
    }
}

/// 从会话表回收"这一代"连接:表里仍是同一个 Arc 时才移除并显式断开。
/// 返回 false 表示已被重连替换或已被别的路径回收,调用方不要再推送断连状态。
pub(super) async fn reclaim_session(
    service: &SshService,
    session_id: &str,
    session: &Arc<Session>,
) -> bool {
    let removed = {
        let mut sessions = service.sessions.lock().await;
        match sessions.get(session_id) {
            Some(current) if Arc::ptr_eq(current, session) => sessions.remove(session_id),
            _ => None,
        }
    };
    let Some(removed) = removed else {
        return false;
    };
    removed.mark_dead();
    service
        .finalize_session_teardown(session_id, removed, true, true)
        .await;
    true
}

/// 无 PTY 会话的断连监控(内部通道专用):由 `DisconnectSignal` 即时唤醒,500ms 兜底轮询。
pub(super) fn watch_internal_transport<R: tauri::Runtime>(
    service: &Arc<SshService>,
    app: tauri::AppHandle<R>,
    session: Arc<Session>,
    session_id: String,
) {
    let service = Arc::clone(service);
    tokio::spawn(async move {
        loop {
            if !is_alive(&session) {
                return;
            }
            let closed = session.disconnect_signal.is_fired()
                || session
                    .handle
                    .try_read()
                    .map(|handle| handle.is_closed())
                    .unwrap_or(false);
            if closed {
                break;
            }
            tokio::select! {
                biased;
                _ = session.wait_dead() => return,
                _ = session
                    .disconnect_signal
                    .wait_or_timeout(std::time::Duration::from_millis(500)) => {}
            }
        }
        if !reclaim_session(&service, &session_id, &session).await {
            return;
        }
        let payload = session.disconnect_status_payload(&session_id);
        record_session_event(
            &app,
            &session_id,
            &format!("连接已断开：{}", pump_exit_reason(&payload)),
        );
        emit_evt(&app, "ssh:status", payload);
    });
}

#[derive(Default)]
pub(crate) struct PendingConnection {
    pub(super) cancelled: AtomicBool,
    pub(super) notify: tokio::sync::Notify,
    /// 已验签 AI 建连所属的主文档绑定;终端/Batch 无页面绑定(None)。
    pub(super) page: Option<PageBinding>,
    /// 命令层为该次建连登记的生命周期令牌:页面失效/定向断开/被替换时随
    /// `cancel()` 同步置位并零轮询唤醒等待者,只作用于这一代(新代有它自己的令牌)。
    pub(super) lifecycle: Option<Arc<crate::state::CancelToken>>,
}
impl PendingConnection {
    pub(super) fn new(
        page: Option<PageBinding>,
        lifecycle: Option<Arc<crate::state::CancelToken>>,
    ) -> Self {
        Self {
            cancelled: AtomicBool::new(false),
            notify: tokio::sync::Notify::new(),
            page,
            lifecycle,
        }
    }
    pub(super) fn page_binding(&self) -> Option<PageBinding> {
        self.page
    }
    pub(super) fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        if let Some(lifecycle) = &self.lifecycle {
            lifecycle.cancel();
        }
        self.notify.notify_one();
    }
    pub(super) fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }
    pub(super) async fn cancellation(&self) {
        // notify_one retains a permit when disconnect precedes this await.
        if !self.cancelled.load(Ordering::SeqCst) {
            self.notify.notified().await;
        }
    }
}

/// 会话类型:决定一条 SSH 连接占用哪些终端资源。
///
/// `AiLink`(AI 多主机链接)与 `Batch`(批量执行)在远端只跑 `exec`,没有交互
/// shell。它们与终端共用同一条建连路径,以前会白开一条 PTY + shell 通道:
/// 服务端多一个登录 shell 进程、多一个 100x30 的 pty,客户端多一条永远不会有人
/// 读输出的 `ssh:data` 泵。类型显式化之后,建连按它分流,端口转发按它只认终端。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionKind {
    Terminal,
    AiLink,
    Batch,
}

impl SessionKind {
    /// 唯一的判定来源:sessionId 前缀(`ailink-` 见 `src/modules/ai-links.js`,
    /// `batch-` 见批量执行;其余一律是终端)。
    pub fn from_session_id(sid: &str) -> Self {
        if sid.starts_with("ailink-") {
            Self::AiLink
        } else if sid.starts_with("batch-") {
            Self::Batch
        } else {
            Self::Terminal
        }
    }

    /// 内部通道:不申请 PTY/shell,不录日志、不采指标、不参与端口转发。
    pub fn is_internal(self) -> bool {
        matches!(self, Self::AiLink | Self::Batch)
    }

    /// `ssh:connect` 可显式声明类型(payload `"kind"`)。声明是**断言**,不是第二个
    /// 真值来源:与前缀不一致直接拒绝连接 —— 否则会出现"按终端建连、按内部通道
    /// 登记"的分裂状态(有 shell 泵却按内部处理,或者相反)。
    pub fn resolve(sid: &str, declared: Option<&str>) -> Result<Self, String> {
        let kind = Self::from_session_id(sid);
        let Some(declared) = declared else {
            return Ok(kind);
        };
        let wanted = match declared {
            "terminal" => Self::Terminal,
            "ailink" => Self::AiLink,
            "batch" => Self::Batch,
            other => return Err(format!("未知的会话类型: {}", other)),
        };
        if wanted != kind {
            return Err(format!("会话类型 {} 与 sessionId 前缀不一致", declared));
        }
        Ok(kind)
    }
}

/// 单会话待写输入队列字节上限(256 KiB):覆盖交互按键与中大型粘贴，同时防慢链路/持续输出期无界积压。
pub const MAX_PENDING_WRITE_BYTES: usize = 256 * 1024;
/// 单次分片写入上限(32 KiB，对齐 SSH maximum_packet_size)，确保超大粘贴按片申请字节许可而不死锁。
pub const WRITE_CHUNK_BYTES: usize = 32 * 1024;

async fn wait_closed(rx: &mut tokio::sync::watch::Receiver<bool>) {
    if *rx.borrow_and_update() {
        return;
    }
    while rx.changed().await.is_ok() {
        if *rx.borrow_and_update() {
            return;
        }
    }
}

/// 携带字节许可与队列计数守卫的待写分片：Drop 时先扣减 `queued_bytes` 再归还信号量许可，
/// 确保并发观测到的 `queued_bytes` 永不瞬时越过 `max_bytes`。
#[derive(Debug)]
pub(super) struct QueuedWrite {
    bytes: Vec<u8>,
    _permit: tokio::sync::OwnedSemaphorePermit,
    queued_bytes: Arc<AtomicUsize>,
}

impl QueuedWrite {
    pub(super) fn as_slice(&self) -> &[u8] {
        &self.bytes
    }

    pub(super) fn len(&self) -> usize {
        self.bytes.len()
    }
}

impl Drop for QueuedWrite {
    fn drop(&mut self) {
        self.queued_bytes
            .fetch_sub(self.bytes.len(), Ordering::AcqRel);
    }
}

/// 按字节有界、支持断开即时唤醒的会话写入端。
#[derive(Clone)]
pub struct WriteSender {
    tx: tokio::sync::mpsc::UnboundedSender<QueuedWrite>,
    permits: Arc<tokio::sync::Semaphore>,
    order_lock: Arc<tokio::sync::Mutex<()>>,
    closed: tokio::sync::watch::Sender<bool>,
    max_bytes: usize,
    chunk_bytes: usize,
    queued_bytes: Arc<AtomicUsize>,
    peak_bytes: Arc<AtomicUsize>,
}

pub(super) struct WriteReceiver {
    rx: tokio::sync::mpsc::UnboundedReceiver<QueuedWrite>,
    permits: Arc<tokio::sync::Semaphore>,
    closed_tx: tokio::sync::watch::Sender<bool>,
    closed_rx: tokio::sync::watch::Receiver<bool>,
}

pub(super) fn bounded_write_channel(
    max_bytes: usize,
    chunk_bytes: usize,
) -> (WriteSender, WriteReceiver) {
    let max_bytes = max_bytes.max(1);
    let chunk_bytes = chunk_bytes.clamp(1, max_bytes);
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    let permits = Arc::new(tokio::sync::Semaphore::new(max_bytes));
    let (closed_tx, closed_rx) = tokio::sync::watch::channel(false);
    let queued_bytes = Arc::new(AtomicUsize::new(0));
    let peak_bytes = Arc::new(AtomicUsize::new(0));
    (
        WriteSender {
            tx,
            permits: permits.clone(),
            order_lock: Arc::new(tokio::sync::Mutex::new(())),
            closed: closed_tx.clone(),
            max_bytes,
            chunk_bytes,
            queued_bytes,
            peak_bytes,
        },
        WriteReceiver {
            rx,
            permits,
            closed_tx,
            closed_rx,
        },
    )
}

impl WriteSender {
    /// 同步关闭写入队列：立即唤醒全部等待容量或排队的调用方与消费泵（无锁、幂等）。
    pub fn close(&self) {
        let _ = self.closed.send(true);
        self.permits.close();
    }

    pub fn is_closed(&self) -> bool {
        *self.closed.borrow() || self.permits.is_closed() || self.tx.is_closed()
    }

    pub fn queued_bytes(&self) -> usize {
        self.queued_bytes.load(Ordering::Acquire)
    }

    pub fn peak_bytes(&self) -> usize {
        self.peak_bytes.load(Ordering::Acquire)
    }

    pub fn max_bytes(&self) -> usize {
        self.max_bytes
    }

    /// 写入字节切片：在 `sessions` 锁之外按分片等待字节许可，保持同会话严格顺序；
    /// 会话断开或泵退出时立即中断等待并返回错误。
    pub(super) async fn enqueue(
        &self,
        data: &[u8],
        is_alive: impl Fn() -> bool,
        is_read_only: impl Fn() -> bool,
    ) -> Result<(), String> {
        if !is_alive() || self.is_closed() {
            return Err("会话已断开".into());
        }
        if is_read_only() {
            return Err("会话为只读模式".into());
        }
        if data.is_empty() {
            return Ok(());
        }
        let mut closed_rx = self.closed.subscribe();
        let _order = tokio::select! {
            biased;
            _ = wait_closed(&mut closed_rx) => return Err("会话已断开".into()),
            guard = self.order_lock.lock() => guard,
        };
        for chunk in data.chunks(self.chunk_bytes) {
            if !is_alive() || self.is_closed() {
                return Err("会话已断开".into());
            }
            if is_read_only() {
                return Err("会话为只读模式".into());
            }
            let len_u32 = u32::try_from(chunk.len()).unwrap_or(u32::MAX);
            let permit = tokio::select! {
                biased;
                _ = wait_closed(&mut closed_rx) => return Err("会话已断开".into()),
                res = self.permits.clone().acquire_many_owned(len_u32) => {
                    res.map_err(|_| "会话已断开".to_string())?
                }
            };
            if !is_alive() || self.is_closed() {
                return Err("会话已断开".into());
            }
            if is_read_only() {
                return Err("会话为只读模式".into());
            }
            let len = chunk.len();
            let queued = self.queued_bytes.fetch_add(len, Ordering::AcqRel) + len;
            self.peak_bytes.fetch_max(queued, Ordering::AcqRel);
            let item = QueuedWrite {
                bytes: chunk.to_vec(),
                _permit: permit,
                queued_bytes: self.queued_bytes.clone(),
            };
            if self.tx.send(item).is_err() {
                return Err("会话已断开".into());
            }
        }
        Ok(())
    }
}

impl WriteReceiver {
    pub(super) fn try_recv(
        &mut self,
    ) -> Result<QueuedWrite, tokio::sync::mpsc::error::TryRecvError> {
        if *self.closed_rx.borrow() {
            return Err(tokio::sync::mpsc::error::TryRecvError::Disconnected);
        }
        self.rx.try_recv()
    }

    pub(super) async fn recv(&mut self) -> Option<QueuedWrite> {
        tokio::select! {
            biased;
            _ = wait_closed(&mut self.closed_rx) => None,
            item = self.rx.recv() => item,
        }
    }
}

impl Drop for WriteReceiver {
    fn drop(&mut self) {
        let _ = self.closed_tx.send(true);
        self.permits.close();
    }
}

/// 仅保留最新 `(cols, rows)` 的 O(1) 窗口尺寸合并通道，消除无界 resize 队列。
#[derive(Clone)]
pub struct ResizeSender {
    tx: tokio::sync::watch::Sender<Option<(u32, u32)>>,
}

pub(super) struct ResizeReceiver {
    rx: tokio::sync::watch::Receiver<Option<(u32, u32)>>,
}

pub(super) fn coalesced_resize_channel() -> (ResizeSender, ResizeReceiver) {
    let (tx, rx) = tokio::sync::watch::channel(None);
    (ResizeSender { tx }, ResizeReceiver { rx })
}

impl ResizeSender {
    pub fn send(&self, cols: u32, rows: u32) -> Result<(), String> {
        self.tx
            .send(Some((cols, rows)))
            .map_err(|_| "会话已断开".to_string())
    }
}

impl ResizeReceiver {
    pub(super) fn take_pending(&mut self) -> Result<Option<(u32, u32)>, ()> {
        match self.rx.has_changed() {
            Ok(true) => Ok(*self.rx.borrow_and_update()),
            Ok(false) => Ok(None),
            Err(_) => Err(()),
        }
    }

    pub(super) async fn changed(&mut self) -> Result<Option<(u32, u32)>, ()> {
        self.rx.changed().await.map_err(|_| ())?;
        Ok(*self.rx.borrow_and_update())
    }
}

pub struct Session {
    /// 读写锁共享 Handle:开通道/exec/子系统/PING 走读锁,仅 `tcpip_forward` 走写锁。
    pub handle: Arc<tokio::sync::RwLock<Handle<SshHandler>>>,
    pub writer: WriteSender,
    pub resize_tx: ResizeSender,
    pub host: Value,
    pub kind: SessionKind,
    pub jump_handles: Vec<Handle<SshHandler>>,
    /// 本代传输的强关器(链路根 TCP fd 副本,零锁同步 `shutdown(Both)` 兜底)。
    pub transport: Option<super::TransportKiller>,
    pub(super) disconnect_signal: Arc<DisconnectSignal>,
    /// 本会话独立的远端转发启动登记在途计数（与该会话的 `SshHandler` 共享，不同会话间完全隔离）。
    pub(super) pending_remote_forwards: PendingRemoteForwards,
    pub(super) open_channel_timeout: std::time::Duration,
    /// 存活标记(代际身份):被替换/主动断开/远端回收时置 false。
    pub alive: AtomicBool,
    /// 会话判死事件广播(`mark_dead()` 置位 true),供探活休眠与内部断连监控零轮询即时唤醒。
    pub(super) dead_tx: tokio::sync::watch::Sender<bool>,
    pub read_only: AtomicBool,
    /// 单调连接代次:同 sessionId 重连/换端点后必然 +1。
    pub epoch: u64,
    /// 延迟探测常驻回显通道(`exec("cat")`),会话销毁时随 Arc 释放。
    pub(super) ping: tokio::sync::Mutex<Option<PingChannel>>,
    /// 会话级「探活让路」粘性降级开关(建连时 false,撞 MaxSessions 后置 true)。
    pub(super) ping_disabled: AtomicBool,
    /// 「正在关闭探活通道」串行闸门,锁序固定 `ping` → `ping_release`,不与 `handle` 交叉。
    pub(super) ping_release: tokio::sync::Mutex<()>,
    pub(super) generation: Arc<PendingConnection>,
    /// 建连时所属主文档绑定(仅经租约验签的 AiLink 有值;终端/Batch 为 None)。
    pub page: Option<PageBinding>,
}

impl Session {
    /// 等 `ping_release` 闸门 + 关闭动作全流程的上限:要覆盖
    /// `PingChannel::shutdown` 自带的 eof/close/drain 三段短超时,再加排队余量。
    const PING_RELEASE_WAIT: std::time::Duration = std::time::Duration::from_secs(3);

    /// 关闭一条**已从 `ping` 槽位移出**的探活通道,整个过程持有 `ping_release`
    /// 闸门。
    ///
    /// 调用方必须先把通道摘出槽位再调用(不许持 `ping` 锁进来):闸门存在的意义
    /// 只是让并发的「让路」等到这次关闭真正落地,而不是保护槽位本身。
    pub(super) async fn release_ping(&self, stale: Option<PingChannel>) {
        // 等闸门也要有界:正常情况毫秒级就能拿到(每个关闭动作自带短超时),
        // 拿不到说明链路已经僵死,此时宁可继续 —— 通道已从槽位移除,不会再用。
        let _gate = tokio::time::timeout(Self::PING_RELEASE_WAIT, self.ping_release.lock()).await;
        if let Some(mut p) = stale {
            p.shutdown().await;
        }
    }

    /// 通道配额打满时让路:取出并**显式关闭**常驻探活通道,并置会话级降级。
    ///
    /// 返回 true 表示这次真的让了路(此前探活仍启用),调用方据此重试一次业务命令。
    ///
    /// 锁序:只取 `ping` 锁,绝不取 `handle` 锁 —— 调用方(业务 exec)此时刚放掉
    /// `handle` 锁;持 `handle` 锁等 `ping` 锁会与「探活持 ping 锁去开通道」形成环。
    /// `slot.take()` 之后立刻放锁,网络收尾(eof/close/等对端 CHANNEL_CLOSE)全在
    /// 锁外做,避免持锁等网络。
    pub(super) async fn yield_ping_quota(&self) -> bool {
        // 已经降级:探活本来就没占配额,重试没有意义(避免业务命令反复重试)。
        if self.ping_disabled.swap(true, Ordering::SeqCst) {
            return false;
        }
        let stale = {
            let mut slot = self.ping.lock().await;
            slot.take()
        };
        // 槽位为空**不代表**服务端已经归还名额:探活线程可能刚在锁外摘走通道、
        // 正在 shutdown。闸门上等到那次关闭完成(或短超时)再返回,唯一一次业务
        // 重试才有意义 —— 真实 sshd 上提前撞墙就是在这里丢的。
        self.release_ping(stale).await;
        true
    }

    /// 有界地终止本代 transport。
    ///
    /// 用于「请求已在途、确认可能迟到」的失败:`russh 0.46` 的 `Channel` 没有 `Drop`,
    /// `channel_open_session` 超时后即使本地丢弃 future,服务端一旦确认就会留下一条
    /// 谁也不认领的 session 通道(MaxSessions 名额泄漏)。此时唯一能保证回收的动作
    /// 是结束整条连接 —— 服务端随之清掉它的全部通道。
    ///
    /// 先做 fd 强关:连接一旦关掉,`disconnect()` 那句消息发不发得出去都不再影响
    /// 「TCP 是否还活着」,而 `disconnect` 自己可能被写锁/对端拖住。
    pub(super) async fn disconnect_transport(&self, reason: &str) {
        self.kill_transport();
        let handle = tokio::time::timeout(super::HANDLE_LOCK_WAIT, self.handle.read()).await;
        if let Ok(handle) = handle {
            let _ = tokio::time::timeout(
                super::TRANSPORT_DISCONNECT_TIMEOUT,
                handle.disconnect(russh::Disconnect::ByApplication, reason, "en"),
            )
            .await;
        }
    }

    /// 同步标记本代会话已失效、广播判死信号并关闭输入写入队列，立即唤醒探活休眠与阻塞写者。
    pub(super) fn mark_dead(&self) {
        self.alive.store(false, Ordering::SeqCst);
        self.dead_tx.send_replace(true);
        self.writer.close();
    }

    /// 零轮询等待本代会话被标记失效（先订阅后检查，避免竞态丢唤醒）。
    pub(crate) async fn wait_dead(&self) {
        let mut rx = self.dead_tx.subscribe();
        if !self.alive.load(Ordering::SeqCst) || *rx.borrow_and_update() {
            return;
        }
        while rx.changed().await.is_ok() {
            if !self.alive.load(Ordering::SeqCst) || *rx.borrow_and_update() {
                return;
            }
        }
    }

    /// 同步强关本代传输(fd 副本 `shutdown(Both)`):不加锁、不 await、不可被取消。
    pub fn kill_transport(&self) {
        if let Some(transport) = &self.transport {
            transport.kill();
        }
    }

    /// 会话与底层 SSH 传输是否同时存活(热路径无锁检查 `alive`/`disconnect_signal`)。
    pub fn is_transport_alive(&self) -> bool {
        if !self.alive.load(Ordering::Acquire) || self.disconnect_signal.is_fired() {
            return false;
        }
        self.handle
            .try_read()
            .map(|h| !h.is_closed())
            .unwrap_or(true)
    }

    pub(super) fn disconnect_status_payload(&self, session_id: &str) -> Value {
        disconnect_status_payload(session_id, self.disconnect_signal.info())
    }

    pub fn post_connect_drop_message(&self) -> String {
        post_connect_drop_message(self.disconnect_signal.info())
    }
}

static EPOCH_SEQ: AtomicU64 = AtomicU64::new(1);

pub(super) fn next_epoch() -> u64 {
    EPOCH_SEQ.fetch_add(1, Ordering::Relaxed)
}

// A caller-side timeout or task abort can drop connect() without calling disconnect.
// Cancel synchronously, then remove only this generation from the pending registry.
pub(super) struct PendingGuard {
    pub(super) service: std::sync::Weak<SshService>,
    pub(super) session_id: String,
    pub(super) token: Arc<PendingConnection>,
    pub(super) completed: bool,
}
impl Drop for PendingGuard {
    fn drop(&mut self) {
        if self.completed {
            return;
        }
        self.token.cancel();
        if let Some(service) = self.service.upgrade() {
            let sid = self.session_id.clone();
            let token = self.token.clone();
            tokio::spawn(async move {
                let mut pending = service.pending.lock().await;
                if pending
                    .get(&sid)
                    .map(|p| Arc::ptr_eq(p, &token))
                    .unwrap_or(false)
                {
                    pending.remove(&sid);
                }
                let mut sessions = service.sessions.lock().await;
                let owned = sessions
                    .get(&sid)
                    .map(|s| Arc::ptr_eq(&s.generation, &token))
                    .unwrap_or(false);
                let removed = if owned { sessions.remove(&sid) } else { None };
                if let Some(session) = removed.as_ref() {
                    session.mark_dead();
                    // 只回收这一代的探活:并发重连若已登记新代际,epoch 不匹配
                    // 就不会动它的循环。
                    service.stop_latency_probe_for(&sid, session.epoch);
                }
                drop(sessions);
                drop(pending);
                if let Some(session) = removed {
                    service
                        .finalize_session_teardown(&sid, session, true, false)
                        .await;
                }
            });
        }
    }
}

impl SshService {
    /// 会话当前连接代次;会话不存在/已断开返回 None。
    pub async fn session_epoch(&self, session_id: &str) -> Option<u64> {
        let sessions = self.sessions.lock().await;
        sessions
            .get(session_id)
            .filter(|s| s.is_transport_alive())
            .map(|s| s.epoch)
    }

    /// 会话(且底层传输)是否仍存活。
    pub async fn is_session_alive(&self, session_id: &str) -> bool {
        let sessions = self.sessions.lock().await;
        sessions
            .get(session_id)
            .is_some_and(|s| s.is_transport_alive())
    }

    /// 指定代次的会话与底层传输是否仍存活。
    pub async fn is_session_epoch_alive(&self, session_id: &str, epoch: u64) -> bool {
        let sessions = self.sessions.lock().await;
        sessions
            .get(session_id)
            .is_some_and(|s| s.epoch == epoch && s.is_transport_alive())
    }

    /// 返回指定会话（且匹配可选代次、底层传输仍存活）的 `Arc<Session>` 句柄。
    pub(crate) async fn monitor_session(
        &self,
        session_id: &str,
        expected_epoch: Option<u64>,
    ) -> Option<Arc<Session>> {
        let sessions = self.sessions.lock().await;
        sessions
            .get(session_id)
            .filter(|s| s.is_transport_alive() && expected_epoch.is_none_or(|e| s.epoch == e))
            .cloned()
    }

    /// 单测钩子：模拟「同 sessionId 被新一代连接接管」——只替换会话表里的代次，
    /// 不触碰旧连接，用于确定性覆盖「协商期间 epoch 变更」的竞态窗口。
    #[cfg(test)]
    pub(crate) async fn replace_session_epoch_for_test(
        &self,
        session_id: &str,
        epoch: u64,
    ) -> Option<u64> {
        let mut sessions = self.sessions.lock().await;
        let old = sessions.get(session_id)?.clone();
        let old_epoch = old.epoch;
        let fresh = Arc::new(Session {
            handle: old.handle.clone(),
            writer: old.writer.clone(),
            resize_tx: old.resize_tx.clone(),
            host: old.host.clone(),
            kind: old.kind,
            // 夹具是直连主机没有跳板;Handle 不可 Clone,测试钩子不带跳板句柄
            jump_handles: Vec::new(),
            // 强关器不可复制:测试钩子只模拟"代次被接管",真连接仍归旧 Arc 所有
            transport: None,
            disconnect_signal: old.disconnect_signal.clone(),
            pending_remote_forwards: old.pending_remote_forwards.clone(),
            open_channel_timeout: old.open_channel_timeout,
            alive: AtomicBool::new(old.alive.load(Ordering::Relaxed)),
            dead_tx: tokio::sync::watch::channel(!old.alive.load(Ordering::Relaxed)).0,
            read_only: AtomicBool::new(old.read_only.load(Ordering::Relaxed)),
            epoch,
            ping: tokio::sync::Mutex::new(None),
            ping_disabled: AtomicBool::new(old.ping_disabled.load(Ordering::Relaxed)),
            ping_release: tokio::sync::Mutex::new(()),
            generation: old.generation.clone(),
            page: old.page,
        });
        sessions.insert(session_id.to_string(), fresh);
        Some(old_epoch)
    }

    // write/resize 是按键与窗口变化的热路径:锁只用来查表取句柄副本,
    // 发送在锁外完成 —— 否则监控探针(3s 一次,高 RTT 下全程持锁)会把
    // 每次敲键卡出可感知的停顿。
    pub async fn set_readonly(&self, session_id: &str, read_only: bool) -> Result<(), String> {
        let sessions = self.sessions.lock().await;
        let session = sessions.get(session_id).ok_or("会话不存在或已断开")?;
        session.read_only.store(read_only, Ordering::SeqCst);
        Ok(())
    }

    pub async fn write(&self, session_id: &str, data: &str) -> Result<(), String> {
        // 关键约束：仅在查表取 Arc<Session> 时短持 sessions 锁，立即释放后再等待写容量，
        // 避免某条拥塞会话阻塞其它会话、resize 或 ssh:disconnect。
        let session = {
            let sessions = self.sessions.lock().await;
            let session = sessions
                .get(session_id)
                .ok_or("会话不存在或已断开")?
                .clone();
            if session.kind.is_internal() {
                // 内部通道没有 shell 通道,落进来的按键没有去处:明确报错,
                // 不要伪装成"会话已断开"。
                return Err("内部通道会话不支持终端输入".into());
            }
            session
        };
        if !is_alive(&session) {
            return Err("会话已断开".into());
        }
        if session.read_only.load(Ordering::SeqCst) {
            return Err("会话为只读模式".into());
        }
        session
            .writer
            .enqueue(
                data.as_bytes(),
                || is_alive(&session),
                || session.read_only.load(Ordering::SeqCst),
            )
            .await
    }

    pub async fn resize(&self, session_id: &str, cols: u32, rows: u32) -> Result<(), String> {
        let resize_tx = {
            let sessions = self.sessions.lock().await;
            let session = sessions.get(session_id).ok_or("会话不存在或已断开")?;
            if session.kind.is_internal() {
                // 内部通道没有 PTY,窗口尺寸无处安放(也无害):静默成功,
                // 免得前端因为一条无害的 resize 弹错误。
                return Ok(());
            }
            if !is_alive(session) {
                return Err("会话已断开".into());
            }
            session.resize_tx.clone()
        };
        resize_tx.send(cols, rows)
    }

    pub async fn disconnect(&self, session_id: &str) {
        // 与 connect_pending 的发布屏障共用 pending 锁:先在临界区内摘掉令牌、
        // 摘除会话并置 alive=false(同步关闭写入队列中断阻塞写者),再停延迟探活。顺序反过来
        // (先在锁外停探活)会让并发建连在两者之间登记新任务,既泄漏句柄又可能被后续 abort 误杀。
        let mut pending = self.pending.lock().await;
        if let Some(token) = pending.remove(session_id) {
            token.cancel();
        }
        let mut sessions = self.sessions.lock().await;
        let removed = sessions.remove(session_id);
        if let Some(s) = removed.as_ref() {
            s.mark_dead();
        }
        // 本卡已摘除且 alive=false,任何 connect_pending 都拿不到这把 pending
        // 锁,不可能在 stop 与 drop(pending) 之间登记新代际 —— 这里可以无条件停。
        self.stop_latency_probe(session_id);
        drop(pending);
        crate::ai_tools::hostinfo::clear_session_cache(session_id);
        if let Some(s) = removed {
            drop(sessions);
            self.finalize_session_teardown(session_id, s, false, false)
                .await;
        }
    }

    /// 按主机找**终端**会话(端口转发等按主机挂载的能力都用它)。
    ///
    /// 只认 `SessionKind::Terminal`:内部通道(`ailink-`/`batch-`)虽然也是到该主机
    /// 的连接,但它们没有 shell、生命周期由 AI/批量任务单独管理,转发挂上去会
    /// 出现"转发跟着一条隐藏 AI 链接活着"的串台,而且那条链接被回收时转发会
    /// 静默失效 —— 所以有终端会话才返回,只存在内部通道时视为未连接。
    pub async fn find_by_host(&self, host_id: &str) -> Option<String> {
        let sessions = self.sessions.lock().await;
        sessions
            .iter()
            .find(|(_, s)| {
                s.kind == SessionKind::Terminal
                    && is_alive(s)
                    && s.host["id"].as_str() == Some(host_id)
            })
            .map(|(k, _)| k.clone())
    }
}
