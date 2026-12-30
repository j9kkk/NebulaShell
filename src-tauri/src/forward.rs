// 端口转发:本地(L)/远程(R)/动态 SOCKS5(D)
use serde_json::{json, Value};
use std::cell::RefCell;
use std::collections::HashMap;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::{Notify, OwnedSemaphorePermit, Semaphore};

#[cfg(test)]
use crate::ssh::AsyncReadWrite;

/// 动态 SOCKS5 握手（方法协商 + CONNECT 请求解析）的整体截止时间。
/// 仅作用于握手阶段，绝不套用到 SSH 开通道或建连后的正常数据转发。
pub const DEFAULT_SOCKS5_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
/// SOCKS5 响应回写上限（本地回环 10 字节写包，避免对端不读导致任务长期悬挂）。
const SOCKS5_REPLY_WRITE_TIMEOUT: Duration = Duration::from_secs(2);
/// 单条转发规则的默认并发连接上限（覆盖建连阶段与完整转发生命周期）。
pub const DEFAULT_MAX_CONNS_PER_RULE: usize = 256;
/// 远程转发收到 `forwarded-tcpip` 回连后，连接本机目标端口的超时上限。
pub(crate) const REMOTE_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// 结束/中止转发通道时发送 `SSH_MSG_CHANNEL_CLOSE` 的短超时上限。
const FORWARD_CHANNEL_CLOSE_TIMEOUT: Duration = Duration::from_secs(1);

static NEXT_RULE_GENERATION: AtomicU64 = AtomicU64::new(1);

fn next_rule_generation() -> u64 {
    NEXT_RULE_GENERATION.fetch_add(1, Ordering::Relaxed)
}

/// 远程转发目标项：按规则代次登记在 `RemoteTargets` 中，
/// 使 `SshHandler::server_channel_open_forwarded_tcpip` 与 `ForwardService::stop`
/// 共享同一个每规则代次的连接跟踪器与并发配额。
#[derive(Clone)]
pub struct RemoteTarget {
    pub dest_host: String,
    pub dest_port: u32,
    pub rule_id: String,
    pub generation: u64,
    pub(crate) tracker: Arc<ConnTracker>,
}

/// 远端转发 `stop()` 异步发 `cancel_tcpip_forward` 的完成等待器：
/// 立即重启同规则或同固定端口时先等待旧代取消完成（受超时与取消标记约束），
/// 防止旧代异步 `cancel_tcpip_forward` 晚到误杀新代监听。
#[derive(Default)]
struct CancelWaiter {
    done: AtomicBool,
    notify: Notify,
}

impl CancelWaiter {
    fn mark_done(&self) {
        self.done.store(true, Ordering::Release);
        self.notify.notify_waiters();
    }

    fn is_done(&self) -> bool {
        self.done.load(Ordering::Acquire)
    }

    async fn wait(&self) {
        let notified = self.notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if self.done.load(Ordering::Acquire) {
            return;
        }
        notified.await;
    }
}

struct PendingRemoteCancel {
    generation: u64,
    rule_id: String,
    session_id: String,
    bind_host: String,
    bound_port: u32,
    waiter: Arc<CancelWaiter>,
}

/// 对 `russh::Channel` 的 RAII 关闭守卫：
/// `russh 0.46` 的 `Channel` / `ChannelStream` 在 Drop 时不会发送 `SSH_MSG_CHANNEL_CLOSE`。
/// 正常结束显式 `close().await`；被规则停止 abort 时 `Drop` 在当前 runtime 补发有界 `close()`，
/// 确保对端流在主 SSH 保持在线的前提下迅速收到 EOF/关闭。
pub(crate) struct AutoCloseChannel(Option<russh::Channel<russh::client::Msg>>);

impl AutoCloseChannel {
    pub(crate) fn new(ch: russh::Channel<russh::client::Msg>) -> Self {
        Self(Some(ch))
    }

    pub(crate) fn as_mut(&mut self) -> &mut russh::Channel<russh::client::Msg> {
        self.0.as_mut().expect("channel already closed")
    }

    pub(crate) async fn close(mut self) {
        if let Some(ch) = self.0.take() {
            let _ = tokio::time::timeout(FORWARD_CHANNEL_CLOSE_TIMEOUT, ch.close()).await;
        }
    }
}

impl Drop for AutoCloseChannel {
    fn drop(&mut self) {
        if let Some(ch) = self.0.take() {
            if let Ok(rt) = tokio::runtime::Handle::try_current() {
                rt.spawn(async move {
                    let _ = tokio::time::timeout(FORWARD_CHANNEL_CLOSE_TIMEOUT, ch.close()).await;
                });
            }
        }
    }
}

pub struct RunningEntry {
    pub session_id: String,
    pub kind: char,
    pub bind_host: String,
    pub bound_port: u32,
    pub task: tokio::task::JoinHandle<()>,
    pub remote_forward: Option<crate::ssh::RemoteForward>,
}

fn entry_is_running(entry: &RunningEntry) -> bool {
    // Remote forwarding is registered on the SSH channel, not the placeholder task.
    entry.kind == 'R' || !entry.task.is_finished()
}

fn entry_runtime_state(entry: &RunningEntry) -> Value {
    json!({
        "running": entry_is_running(entry), "bindHost": entry.bind_host,
        "port": entry.bound_port, "type": entry.kind.to_string(),
        "sessionId": entry.session_id,
    })
}

pub struct ForwardService {
    pub running: Mutex<HashMap<String, RunningEntry>>,
    pub remote_targets: crate::ssh::RemoteTargets, // "bindHost:port" -> RemoteTarget
    /// ruleId -> 该规则当前代次的连接跟踪器与并发限流器；与 `running` 同锁线性化。
    conns: Mutex<HashMap<String, Arc<ConnTracker>>>,
    /// ruleId -> 在途 `start_checked` 的取消信号列表；统一与 `running` 锁线性化：
    /// `stop()` 在持 `running` 锁期间置位全部在途标记，`start_checked()` 登记前也在 `running` 锁内复核，
    /// 杜绝在途绑定与删除交错留下孤立活跃监听。
    starting: Mutex<HashMap<String, Vec<Arc<CancelWaiter>>>>,
    /// 远端转发 `stop()` 异步取消在途表（按 generation 隔离，用于立即重启前序列化旧 cancel）。
    pending_remote_cancels: Arc<Mutex<Vec<PendingRemoteCancel>>>,
    /// SOCKS5 握手整体超时（毫秒）；默认 [`DEFAULT_SOCKS5_HANDSHAKE_TIMEOUT`]。
    socks5_handshake_timeout_ms: AtomicU64,
    /// 单条规则最大并发连接数；默认 [`DEFAULT_MAX_CONNS_PER_RULE`]。
    max_conns_per_rule: AtomicUsize,
}

struct StartingGuard<'a> {
    service: &'a ForwardService,
    rule_id: String,
    flag: Arc<CancelWaiter>,
}

impl Drop for StartingGuard<'_> {
    fn drop(&mut self) {
        let mut starting = self
            .service
            .starting
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(list) = starting.get_mut(&self.rule_id) {
            list.retain(|f| !Arc::ptr_eq(f, &self.flag));
            if list.is_empty() {
                starting.remove(&self.rule_id);
            }
        }
    }
}

thread_local! {
    /// 当前线程正在执行业务 future 首次 poll 的 `ConnTracker` 地址栈，
    /// 供 `cancel_all()` 在首次 poll 内重入调用时仅标记关闭与 abort、跳过同步排空等待，
    /// 避免单线程自等或双线程各自首次 poll 同时重入 `cancel_all()` 互锁。
    static ACTIVE_FIRST_POLL_TRACKERS: RefCell<Vec<usize>> = const { RefCell::new(Vec::new()) };
}

/// 单条转发规则（单一代次）下所有活跃连接的任务句柄表、取消信号与并发限流器。
/// - `closed` 与 `handles` 同锁：`cancel_all` 置位后拒绝任何新连接，
///   且 `insert` 严格先于连接任务内 `ConnGuard::drop` 的 `remove`，杜绝孤儿句柄泄漏。
/// - `first_poll` / `first_poll_drained` 仅同步关闭与业务 future 的首次 poll：
///   不与 `state` 嵌套持锁，也不在 `fut.poll()` 或跨 `.await` 期间持有任何互斥锁；
///   `cancel_all()` 返回前确保既无新的首次 poll 能进入，也无其他线程的首次 poll 仍在途。
/// - `permits` 覆盖建连（TCP/SOCKS5 握手/SSH 开通道）到双向转发结束的完整生命周期；
///   `ConnGuard::drop` 释放许可并扣减 `live_tasks`。
pub(crate) struct ConnTracker {
    generation: u64,
    #[cfg(test)]
    max_conns: usize,
    next: AtomicU64,
    live_tasks: AtomicUsize,
    closed_flag: AtomicBool,
    cancelled: Notify,
    permits: Arc<Semaphore>,
    state: Mutex<ConnState>,
    first_poll: Mutex<FirstPollState>,
    first_poll_drained: Condvar,
    #[cfg(test)]
    before_first_poll_hook: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
}

impl Default for ConnTracker {
    fn default() -> Self {
        Self::new(next_rule_generation(), DEFAULT_MAX_CONNS_PER_RULE)
    }
}

#[derive(Default)]
struct ConnState {
    closed: bool,
    handles: HashMap<u64, tokio::task::AbortHandle>,
}

#[derive(Default)]
struct FirstPollState {
    closed: bool,
    in_flight: usize,
}

struct FirstPollGuard<'a> {
    tracker: &'a ConnTracker,
    key: usize,
    tracked: bool,
}

impl Drop for FirstPollGuard<'_> {
    fn drop(&mut self) {
        if self.tracked {
            let _ = ACTIVE_FIRST_POLL_TRACKERS.try_with(|active| {
                let mut active = active.borrow_mut();
                if let Some(pos) = active.iter().rposition(|&k| k == self.key) {
                    active.swap_remove(pos);
                }
            });
        }
        let mut fp = self
            .tracker
            .first_poll
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        fp.in_flight -= 1;
        if fp.in_flight == 0 {
            self.tracker.first_poll_drained.notify_all();
        }
    }
}

/// 仅对业务 future 的首次 poll 施加关闭同步闸门；后续 poll 零额外开销。
/// `fut` 在本函数退出、取消或 panic 时先于外层 `ConnGuard` 析构，且全程不持互斥锁运行业务或跨 `.await`。
async fn run_with_first_poll_gate<Fut>(tracker: Arc<ConnTracker>, fut: Fut)
where
    Fut: std::future::Future<Output = ()>,
{
    tokio::pin!(fut);
    let mut started = false;
    std::future::poll_fn(|cx| {
        if !started {
            #[cfg(test)]
            tracker.run_before_first_poll_hook();
            let Some(gate) = tracker.try_enter_first_poll() else {
                return std::task::Poll::Ready(());
            };
            if tracker.is_closed() {
                drop(gate);
                return std::task::Poll::Ready(());
            }
            started = true;
            let res = fut.as_mut().poll(cx);
            drop(gate);
            return res;
        }
        fut.as_mut().poll(cx)
    })
    .await;
}

struct ConnGuard {
    tracker: Arc<ConnTracker>,
    id: u64,
    _permit: Option<OwnedSemaphorePermit>,
}

impl Drop for ConnGuard {
    fn drop(&mut self) {
        self.tracker
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .handles
            .remove(&self.id);
        self.tracker.live_tasks.fetch_sub(1, Ordering::Release);
        // `_permit` 紧随其后自动 drop，归还信号量许可。
    }
}

impl ConnTracker {
    pub(crate) fn new(generation: u64, max_conns: usize) -> Self {
        let cap = max_conns.max(1);
        Self {
            generation,
            #[cfg(test)]
            max_conns: cap,
            next: AtomicU64::new(0),
            live_tasks: AtomicUsize::new(0),
            closed_flag: AtomicBool::new(false),
            cancelled: Notify::new(),
            permits: Arc::new(Semaphore::new(cap)),
            state: Mutex::new(ConnState::default()),
            first_poll: Mutex::new(FirstPollState::default()),
            first_poll_drained: Condvar::new(),
            #[cfg(test)]
            before_first_poll_hook: Mutex::new(None),
        }
    }

    pub(crate) fn generation(&self) -> u64 {
        self.generation
    }

    pub(crate) fn is_closed(&self) -> bool {
        self.closed_flag.load(Ordering::Acquire)
    }

    fn try_enter_first_poll(&self) -> Option<FirstPollGuard<'_>> {
        let mut fp = self.first_poll.lock().unwrap_or_else(|e| e.into_inner());
        if fp.closed || self.is_closed() {
            return None;
        }
        fp.in_flight += 1;
        drop(fp);
        let key = self as *const Self as usize;
        let mut guard = FirstPollGuard {
            tracker: self,
            key,
            tracked: false,
        };
        if ACTIVE_FIRST_POLL_TRACKERS
            .try_with(|active| active.borrow_mut().push(key))
            .is_ok()
        {
            guard.tracked = true;
        }
        Some(guard)
    }

    fn wait_first_polls_drained(&self) {
        let key = self as *const Self as usize;
        let in_self_first_poll = ACTIVE_FIRST_POLL_TRACKERS
            .try_with(|active| active.borrow().iter().any(|&k| k == key))
            .unwrap_or(false);
        let mut fp = self.first_poll.lock().unwrap_or_else(|e| e.into_inner());
        fp.closed = true;
        if in_self_first_poll {
            return;
        }
        while fp.in_flight > 0 {
            fp = self
                .first_poll_drained
                .wait(fp)
                .unwrap_or_else(|e| e.into_inner());
        }
    }

    #[cfg(test)]
    fn set_before_first_poll_hook<F>(&self, hook: F)
    where
        F: Fn() + Send + Sync + 'static,
    {
        *self
            .before_first_poll_hook
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(Arc::new(hook));
    }

    #[cfg(test)]
    fn run_before_first_poll_hook(&self) {
        let hook = self
            .before_first_poll_hook
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if let Some(hook) = hook {
            hook();
        }
    }

    pub(crate) async fn cancelled(&self) {
        let notified = self.cancelled.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if self.is_closed() {
            return;
        }
        notified.await;
    }

    /// 等待一个可用并发许可；若规则已停止则立即返回 `None`。
    pub(crate) async fn acquire_permit(&self) -> Option<OwnedSemaphorePermit> {
        if self.is_closed() {
            return None;
        }
        match self.permits.clone().acquire_owned().await {
            Ok(permit) => {
                if self.is_closed() {
                    drop(permit);
                    None
                } else {
                    Some(permit)
                }
            }
            Err(_) => None,
        }
    }

    /// 在已持 `state` 锁且确认未关闭的前提下登记并启动受跟踪任务。
    /// 调用方须在同一临界区内先校验 `state.closed` 并已持有 `permit`：
    /// 1. 持锁期间仅 spawn 轻量启动闸门（只持有 `oneshot::Receiver`，不持有 `ConnGuard`，
    ///    即便 runtime 关闭/panic 同步 Drop 也绝不重入 `state` 锁），并原子完成 `live_tasks`
    ///    递增与 `AbortHandle` 登记；
    /// 2. 释放 `state` 锁后再构造 `ConnGuard` 与业务 future，并通过 `oneshot` 投递 `(fut, guard)`：
    ///    - 启动闸门在 `run_with_first_poll_gate` 内通过 `try_enter_first_poll` 与 `cancel_all` 的
    ///      `wait_first_polls_drained` 同步：关闭返回后绝不会再进入业务 future 的首次 poll；
    ///    - 无论投递失败、关闭跳过还是任务在首次 poll 前被取消，均先析构 `fut` 再由
    ///      `ConnGuard::drop` 回收 `handles` / `live_tasks` / `permit`，零泄漏。
    fn spawn_registered_locked<F, Fut>(
        self: &Arc<Self>,
        mut state: std::sync::MutexGuard<'_, ConnState>,
        permit: OwnedSemaphorePermit,
        make_fut: F,
    ) where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = ()> + Send + 'static,
    {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (start_tx, start_rx) = tokio::sync::oneshot::channel::<(Fut, ConnGuard)>();
        let tracker_for_gate = self.clone();
        let handle = tokio::spawn(async move {
            let Ok((fut, guard)) = start_rx.await else {
                return;
            };
            run_with_first_poll_gate(tracker_for_gate, fut).await;
            drop(guard);
        });
        self.live_tasks.fetch_add(1, Ordering::AcqRel);
        state.handles.insert(id, handle.abort_handle());
        drop(state);

        let guard = ConnGuard {
            tracker: self.clone(),
            id,
            _permit: Some(permit),
        };
        let fut = make_fut();
        if let Err((fut, guard)) = start_tx.send((fut, guard)) {
            drop(fut);
            drop(guard);
        }
    }

    /// 持已有并发许可启动受跟踪任务；若 tracker 已关闭则丢弃任务与许可并返回 `false`。
    pub(crate) fn spawn_tracked_with_permit<F>(
        self: &Arc<Self>,
        permit: OwnedSemaphorePermit,
        fut: F,
    ) -> bool
    where
        F: std::future::Future<Output = ()> + Send + 'static,
    {
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.closed {
            drop(state);
            drop(fut);
            drop(permit);
            return false;
        }
        self.spawn_registered_locked(state, permit, move || fut);
        true
    }

    /// 非阻塞尝试占用一个并发许可并原子登记+启动任务（供 SSH 事件循环中的远程转发回调使用，
    /// 绝不阻塞 `server_channel_open_forwarded_tcpip`）。
    /// 当 tracker 已关闭或并发已满时返回 `false`，不调用 `make_fut`。
    pub(crate) fn try_spawn_with<F, Fut>(self: &Arc<Self>, make_fut: F) -> bool
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = ()> + Send + 'static,
    {
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.closed {
            return false;
        }
        let Ok(permit) = self.permits.clone().try_acquire_owned() else {
            return false;
        };
        self.spawn_registered_locked(state, permit, make_fut);
        true
    }

    #[cfg(test)]
    fn spawn_tracked<F>(self: &Arc<Self>, fut: F)
    where
        F: std::future::Future<Output = ()> + Send + 'static,
    {
        let _ = self.try_spawn_with(|| fut);
    }

    pub(crate) fn cancel_all(&self) {
        let handles: Vec<tokio::task::AbortHandle> = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            state.closed = true;
            self.closed_flag.store(true, Ordering::Release);
            state.handles.drain().map(|(_, h)| h).collect()
        };
        self.permits.close();
        self.cancelled.notify_waiters();
        for h in handles {
            h.abort();
        }
        self.wait_first_polls_drained();
    }

    pub(crate) fn active(&self) -> usize {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .handles
            .len()
    }

    pub(crate) fn available_permits(&self) -> usize {
        self.permits.available_permits()
    }

    #[cfg(test)]
    fn live_tasks(&self) -> usize {
        self.live_tasks.load(Ordering::Acquire)
    }

    #[cfg(test)]
    fn max_conns(&self) -> usize {
        self.max_conns
    }
}

/// 远程转发收到 `forwarded-tcpip` 回连通道后的统一受控入口：
/// - 走规则代次对应的 `ConnTracker::try_spawn_with`（非阻塞检查关闭状态与并发上限）；
/// - 将本机目标 `TcpStream::connect` 与双向复制放入**同一个**可取消任务（无内层孤儿 `tokio::spawn`）；
/// - 通道由 `AutoCloseChannel` 守卫，无论正常退出、建连失败/超时还是规则停止 abort，
///   均向 SSH 对端发送 `SSH_MSG_CHANNEL_CLOSE`。
/// 若规则已停止或并发已满，返回 `false`（调用方立即通过 `session.close(channel_id)` 非阻塞拒收）。
pub(crate) fn spawn_remote_forward_channel(
    target: &RemoteTarget,
    channel: russh::Channel<russh::client::Msg>,
) -> bool {
    let mut channel_opt = Some(channel);
    let dest_host = target.dest_host.clone();
    let dest_port = target.dest_port;
    target.tracker.try_spawn_with(|| {
        // 必须在 `async move` 之前构造 `AutoCloseChannel` 并移入 future，
        // 保证任务在首次 poll 前就被取消时仍会触发 Drop 发送 `SSH_MSG_CHANNEL_CLOSE`；
        // 若 `try_spawn_with` 拒绝登记，则闭包不执行，保留调用方 `session.close(channel_id)` 路径。
        let auto_ch = AutoCloseChannel::new(channel_opt.take().expect("channel present"));
        async move {
            let Ok(Ok(sock)) = tokio::time::timeout(
                REMOTE_CONNECT_TIMEOUT,
                tokio::net::TcpStream::connect((dest_host.as_str(), dest_port as u16)),
            )
            .await
            else {
                auto_ch.close().await;
                return;
            };
            let _ = sock.set_nodelay(true);
            pump_channel(sock, auto_ch).await;
        }
    })
}

#[cfg(test)]
mod runtime_state_tests {
    use super::*;

    #[tokio::test]
    async fn runtime_state_reports_allocated_port_and_actual_bind_address() {
        let service = ForwardService::new(Arc::new(Mutex::new(HashMap::new())));
        service.running.lock().unwrap().insert(
            "rule".into(),
            RunningEntry {
                session_id: "session".into(),
                kind: 'L',
                bind_host: "127.0.0.1".into(),
                bound_port: 32145,
                task: tokio::spawn(std::future::pending()),
                remote_forward: None,
            },
        );
        let value = service.runtime_state("rule");
        assert_eq!(value["running"], true);
        assert_eq!(value["port"], 32145);
        assert_eq!(value["bindHost"], "127.0.0.1");
        assert_eq!(service.runtime_states(&["rule".into()])["rule"], value);
        assert_eq!(service.runtime_state("missing")["running"], false);
        service
            .running
            .lock()
            .unwrap()
            .remove("rule")
            .unwrap()
            .task
            .abort();
    }

    #[tokio::test]
    async fn finished_listener_is_stopped_but_remote_registration_is_running() {
        let task = tokio::spawn(async {});
        while !task.is_finished() {
            tokio::task::yield_now().await;
        }
        let mut entry = RunningEntry {
            session_id: "session".into(),
            kind: 'D',
            bind_host: "::1".into(),
            bound_port: 12345,
            task,
            remote_forward: None,
        };
        assert!(!entry_is_running(&entry));
        entry.kind = 'R';
        assert!(entry_is_running(&entry));
    }
}

pub fn emit_state<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    rule_id: &str,
    running: bool,
    port: u32,
) {
    crate::events::emit_evt(
        app,
        "forward:state",
        json!({ "ruleId": rule_id, "running": running, "port": port }),
    );
}

pub(crate) async fn pump_halves<R1, W1, R2, W2>(mut ra: R1, mut wa: W1, mut rb: R2, mut wb: W2)
where
    R1: tokio::io::AsyncRead + Unpin,
    W1: tokio::io::AsyncWrite + Unpin,
    R2: tokio::io::AsyncRead + Unpin,
    W2: tokio::io::AsyncWrite + Unpin,
{
    let ab = async {
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            match ra.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if wb.write_all(&buf[..n]).await.is_err() {
                        break;
                    }
                }
            }
        }
        let _ = wb.shutdown().await;
    };
    let ba = async {
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            match rb.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if wa.write_all(&buf[..n]).await.is_err() {
                        break;
                    }
                }
            }
        }
        let _ = wa.shutdown().await;
    };
    tokio::join!(ab, ba);
}

async fn pump_channel(sock: tokio::net::TcpStream, mut auto_ch: AutoCloseChannel) {
    {
        let ch = auto_ch.as_mut();
        let ch_tx = ch.make_writer();
        let ch_rx = ch.make_reader();
        let (sock_rx, sock_tx) = tokio::io::split(sock);
        pump_halves(sock_rx, sock_tx, ch_rx, ch_tx).await;
    }
    auto_ch.close().await;
}

#[cfg(test)]
async fn pump<T1: AsyncReadWrite + 'static, T2: AsyncReadWrite + 'static>(a: T1, b: T2) {
    let (ra, wa) = tokio::io::split(a);
    let (rb, wb) = tokio::io::split(b);
    pump_halves(ra, wa, rb, wb).await;
}

/// 读取并完成 SOCKS5 握手（方法协商 + CONNECT 目标地址解析），不发送最终 CONNECT 应答。
/// 整体由外层套单个 `tokio::time::timeout(handshake_timeout, ...)`，防止慢速/半握手占用任务与套接字。
async fn socks5_read_connect_request(
    sock: &mut tokio::net::TcpStream,
) -> Result<(String, u16), ()> {
    let mut head = [0u8; 2];
    if sock.read_exact(&mut head).await.is_err() {
        return Err(());
    }
    if head[0] != 5 || head[1] < 1 {
        return Err(());
    }
    let mut methods = vec![0u8; head[1] as usize];
    if sock.read_exact(&mut methods).await.is_err() {
        return Err(());
    }
    if !methods.contains(&0) {
        let _ = sock.write_all(&[5, 0xff]).await;
        let _ = sock.shutdown().await;
        return Err(());
    }
    if sock.write_all(&[5, 0]).await.is_err() {
        return Err(());
    }

    let mut req = [0u8; 4];
    if sock.read_exact(&mut req).await.is_err() {
        return Err(());
    }
    if req[0] != 5 {
        return Err(());
    }
    if req[1] != 1 {
        // 仅支持 CONNECT (0x01)
        let _ = sock.write_all(&[5, 0x07, 0, 1, 0, 0, 0, 0, 0, 0]).await;
        let _ = sock.shutdown().await;
        return Err(());
    }
    match req[3] {
        1 => {
            let mut ip = [0u8; 4];
            if sock.read_exact(&mut ip).await.is_err() {
                return Err(());
            }
            let mut p = [0u8; 2];
            if sock.read_exact(&mut p).await.is_err() {
                return Err(());
            }
            Ok((Ipv4Addr::from(ip).to_string(), u16::from_be_bytes(p)))
        }
        3 => {
            let mut l = [0u8; 1];
            if sock.read_exact(&mut l).await.is_err() {
                return Err(());
            }
            if l[0] == 0 {
                let _ = sock.write_all(&[5, 0x01, 0, 1, 0, 0, 0, 0, 0, 0]).await;
                let _ = sock.shutdown().await;
                return Err(());
            }
            let mut name = vec![0u8; l[0] as usize];
            if sock.read_exact(&mut name).await.is_err() {
                return Err(());
            }
            let mut p = [0u8; 2];
            if sock.read_exact(&mut p).await.is_err() {
                return Err(());
            }
            Ok((
                String::from_utf8_lossy(&name).to_string(),
                u16::from_be_bytes(p),
            ))
        }
        4 => {
            let mut ip = [0u8; 16];
            if sock.read_exact(&mut ip).await.is_err() {
                return Err(());
            }
            let mut p = [0u8; 2];
            if sock.read_exact(&mut p).await.is_err() {
                return Err(());
            }
            Ok((Ipv6Addr::from(ip).to_string(), u16::from_be_bytes(p)))
        }
        _ => {
            // Address type not supported (0x08)
            let _ = sock.write_all(&[5, 0x08, 0, 1, 0, 0, 0, 0, 0, 0]).await;
            let _ = sock.shutdown().await;
            Err(())
        }
    }
}

fn socks5_error_reply_code(err: &str) -> u8 {
    let lower = err.to_ascii_lowercase();
    if lower.contains("administrativelyprohibited") || lower.contains("prohibited") {
        0x02 // connection not allowed by ruleset
    } else if lower.contains("refused") || lower.contains("connectfailed") {
        0x05 // connection refused
    } else if lower.contains("unreachable") {
        0x04 // host unreachable
    } else {
        0x01 // general SOCKS server failure
    }
}

async fn write_socks5_reply(sock: &mut tokio::net::TcpStream, rep: u8) -> bool {
    tokio::time::timeout(
        SOCKS5_REPLY_WRITE_TIMEOUT,
        sock.write_all(&[5, rep, 0, 1, 0, 0, 0, 0, 0, 0]),
    )
    .await
    .is_ok_and(|r| r.is_ok())
}

/// 本地(L)/动态(D)转发共用的受限并发 accept 循环：
/// - 并发打满时在 `acquire_permit()` 处暂停 accept，避免堆积无界任务或泄漏 FD；
/// - 空闲等待 `listener.accept()` 前归还探测许可，使空闲规则可用许可保持满额；
/// - 每次 accept 后将建连与数据转发整体交给 `tracker.spawn_tracked_with_permit`，
///   确保慢建连不阻塞其他连接，且 `stop()` 能立即唤醒并取消所有在途/活跃连接。
fn spawn_accept_loop<F, Fut>(
    listener: TcpListener,
    tracker: Arc<ConnTracker>,
    on_accept: F,
) -> tokio::task::JoinHandle<()>
where
    F: Fn(tokio::net::TcpStream) -> Fut + Send + Sync + 'static,
    Fut: std::future::Future<Output = ()> + Send + 'static,
{
    tokio::spawn(async move {
        loop {
            let Some(ready_permit) = tracker.acquire_permit().await else {
                break;
            };
            drop(ready_permit);
            let sock = tokio::select! {
                biased;
                _ = tracker.cancelled() => break,
                res = listener.accept() => match res {
                    Ok((sock, _)) => sock,
                    Err(_) => break,
                },
            };
            let Some(permit) = tracker.acquire_permit().await else {
                drop(sock);
                break;
            };
            let _ = sock.set_nodelay(true);
            let fut = on_accept(sock);
            tracker.spawn_tracked_with_permit(permit, fut);
        }
    })
}

impl ForwardService {
    pub fn new(remote_targets: crate::ssh::RemoteTargets) -> Self {
        ForwardService {
            running: Mutex::new(HashMap::new()),
            remote_targets,
            conns: Mutex::new(HashMap::new()),
            starting: Mutex::new(HashMap::new()),
            pending_remote_cancels: Arc::new(Mutex::new(Vec::new())),
            socks5_handshake_timeout_ms: AtomicU64::new(
                DEFAULT_SOCKS5_HANDSHAKE_TIMEOUT.as_millis() as u64,
            ),
            max_conns_per_rule: AtomicUsize::new(DEFAULT_MAX_CONNS_PER_RULE),
        }
    }

    pub fn socks5_handshake_timeout(&self) -> Duration {
        Duration::from_millis(
            self.socks5_handshake_timeout_ms
                .load(Ordering::Relaxed)
                .max(1),
        )
    }

    pub fn set_socks5_handshake_timeout(&self, timeout: Duration) {
        let ms = (timeout.as_millis() as u64).max(1);
        self.socks5_handshake_timeout_ms
            .store(ms, Ordering::Relaxed);
    }

    pub fn max_conns_per_rule(&self) -> usize {
        self.max_conns_per_rule.load(Ordering::Relaxed).max(1)
    }

    pub fn set_max_conns_per_rule(&self, limit: usize) {
        self.max_conns_per_rule
            .store(limit.max(1), Ordering::Relaxed);
    }

    /// 只读脱敏诊断计数：返回 `(running_rules, active_connections)`，不暴露任何规则名、主机地址或端口。
    pub fn diagnostics_counts(&self) -> (usize, usize) {
        let running_rules = self
            .running
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .filter(|entry| entry_is_running(entry))
            .count();
        let active_connections = self
            .conns
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .map(|t| t.active())
            .sum();
        (running_rules, active_connections)
    }

    /// 返回该规则当前登记中的活跃连接数（未运行返回 0）。
    pub fn active_connections(&self, rule_id: &str) -> usize {
        self.conns
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(rule_id)
            .map_or(0, |t| t.active())
    }

    /// 返回该规则当前剩余可用并发许可数（未运行返回 `None`）。
    pub fn available_permits(&self, rule_id: &str) -> Option<usize> {
        self.conns
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(rule_id)
            .map(|t| t.available_permits())
    }

    #[cfg(test)]
    fn tracker_for(&self, rule_id: &str) -> Option<Arc<ConnTracker>> {
        self.conns
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(rule_id)
            .cloned()
    }

    pub fn is_running(&self, rule_id: &str) -> bool {
        self.running
            .lock()
            .unwrap()
            .get(rule_id)
            .map_or(false, entry_is_running)
    }

    pub fn states(&self, ids: &[String]) -> Value {
        let running = self.running.lock().unwrap();
        let mut out = serde_json::Map::new();
        for id in ids {
            out.insert(
                id.clone(),
                json!(running.get(id).map_or(false, entry_is_running)),
            );
        }
        Value::Object(out)
    }

    /// Rich state for commands/UI: configured port 0 is not the listening port.
    pub fn runtime_states(&self, ids: &[String]) -> Value {
        let running = self.running.lock().unwrap();
        let mut out = serde_json::Map::new();
        for id in ids {
            out.insert(
                id.clone(),
                running
                    .get(id)
                    .map_or_else(|| json!({ "running": false }), entry_runtime_state),
            );
        }
        Value::Object(out)
    }

    pub fn runtime_state(&self, id: &str) -> Value {
        self.running
            .lock()
            .unwrap()
            .get(id)
            .map_or_else(|| json!({ "running": false }), entry_runtime_state)
    }

    fn emit_runtime_state<R: tauri::Runtime>(&self, app: &tauri::AppHandle<R>, rule_id: &str) {
        let mut value = self.runtime_state(rule_id);
        value["ruleId"] = json!(rule_id);
        crate::events::emit_evt(app, "forward:state", value);
    }

    pub async fn start<R: tauri::Runtime>(
        &self,
        app: tauri::AppHandle<R>,
        ssh: Arc<crate::ssh::SshService>,
        rule: &Value,
    ) -> Result<u32, String> {
        self.start_checked(app, ssh, rule, || true).await
    }

    /// 启动转发并在正式登记到 `running` 前执行存活复核 `still_valid`：
    /// 若在途期间收到 `stop()`（如 `forwards:delete`）或 `still_valid()` 返回 false，
    /// 立刻关闭刚绑定的本地监听 / 取消远端转发并报错，绝不留下孤立活跃监听。
    pub async fn start_checked<R: tauri::Runtime, F>(
        &self,
        app: tauri::AppHandle<R>,
        ssh: Arc<crate::ssh::SshService>,
        rule: &Value,
        still_valid: F,
    ) -> Result<u32, String>
    where
        F: Fn() -> bool,
    {
        let rule_id = rule["id"].as_str().unwrap_or("").to_string();
        if self.is_running(&rule_id) {
            return Err("规则已在运行".into());
        }
        if !still_valid() {
            return Err("转发规则已删除".into());
        }
        let cancel = Arc::new(CancelWaiter::default());
        {
            let mut starting = self.starting.lock().unwrap_or_else(|e| e.into_inner());
            starting
                .entry(rule_id.clone())
                .or_default()
                .push(cancel.clone());
        }
        let _starting_guard = StartingGuard {
            service: self,
            rule_id: rule_id.clone(),
            flag: cancel.clone(),
        };

        let kind = rule["type"].as_str().unwrap_or("L").to_string();
        let session_id = match rule["hostId"].as_str() {
            Some(hid) => ssh.find_by_host(hid).await,
            None => None,
        }
        .ok_or("该主机会话未连接,无法建立转发")?;
        if cancel.is_done() || !still_valid() {
            return Err("转发规则已删除或已停止".into());
        }
        let bind_host = rule["bindHost"].as_str().unwrap_or("127.0.0.1").to_string();
        let bind_port = rule["bindPort"].as_u64().unwrap_or(0) as u32;

        match kind.as_str() {
            "L" => {
                let dest_host = rule["destHost"].as_str().unwrap_or("").to_string();
                let dest_port = rule["destPort"].as_u64().unwrap_or(0) as u32;
                let listener = TcpListener::bind((bind_host.as_str(), bind_port as u16))
                    .await
                    .map_err(|e| format!("本地监听失败: {}", e))?;
                let bound_addr = listener.local_addr().map_err(|e| e.to_string())?;
                let bound_port = bound_addr.port() as u32;
                let bind_host = bound_addr.ip().to_string();
                let mut running = self.running.lock().unwrap();
                if cancel.is_done() || !still_valid() {
                    drop(running);
                    drop(listener);
                    return Err("转发规则已删除或已停止".into());
                }
                if running.get(&rule_id).is_some_and(entry_is_running) {
                    drop(running);
                    drop(listener);
                    return Err("规则已在运行".into());
                }
                let sid = session_id.clone();
                let generation = next_rule_generation();
                let tracker = Arc::new(ConnTracker::new(generation, self.max_conns_per_rule()));
                let task_tracker = tracker.clone();
                let ssh = ssh.clone();
                let task = spawn_accept_loop(listener, task_tracker, move |sock| {
                    let ssh = ssh.clone();
                    let sid = sid.clone();
                    let dest_host = dest_host.clone();
                    async move {
                        if let Ok(ch) = ssh
                            .direct_tcpip_channel(&sid, &dest_host, dest_port, "127.0.0.1", 0)
                            .await
                        {
                            pump_channel(sock, AutoCloseChannel::new(ch)).await;
                        }
                    }
                });
                self.conns.lock().unwrap().insert(rule_id.clone(), tracker);
                running.insert(
                    rule_id.clone(),
                    RunningEntry {
                        session_id,
                        kind: 'L',
                        bind_host,
                        bound_port,
                        task,
                        remote_forward: None,
                    },
                );
                drop(running);
                self.emit_runtime_state(&app, &rule_id);
                Ok(bound_port)
            }
            "D" => {
                let listener = TcpListener::bind((bind_host.as_str(), bind_port as u16))
                    .await
                    .map_err(|e| format!("SOCKS 监听失败: {}", e))?;
                let bound_addr = listener.local_addr().map_err(|e| e.to_string())?;
                let bound_port = bound_addr.port() as u32;
                let bind_host = bound_addr.ip().to_string();
                let mut running = self.running.lock().unwrap();
                if cancel.is_done() || !still_valid() {
                    drop(running);
                    drop(listener);
                    return Err("转发规则已删除或已停止".into());
                }
                if running.get(&rule_id).is_some_and(entry_is_running) {
                    drop(running);
                    drop(listener);
                    return Err("规则已在运行".into());
                }
                let ssh2 = ssh.clone();
                let sid = session_id.clone();
                let handshake_timeout = self.socks5_handshake_timeout();
                let generation = next_rule_generation();
                let tracker = Arc::new(ConnTracker::new(generation, self.max_conns_per_rule()));
                let task_tracker = tracker.clone();
                let task = spawn_accept_loop(listener, task_tracker, move |mut sock| {
                    let ssh = ssh2.clone();
                    let sid2 = sid.clone();
                    async move {
                        // 1. 仅对整个 SOCKS5 握手（方法协商 + 请求解析）施加统一截止时间。
                        let Ok(Ok((host, port))) = tokio::time::timeout(
                            handshake_timeout,
                            socks5_read_connect_request(&mut sock),
                        )
                        .await
                        else {
                            return;
                        };
                        // 2. SSH 开通道保留自身的 OPEN_CHANNEL_TIMEOUT，成功后再回 SOCKS5 成功应答。
                        match ssh
                            .direct_tcpip_channel(&sid2, &host, port as u32, "127.0.0.1", 0)
                            .await
                        {
                            Ok(ch) => {
                                let auto_ch = AutoCloseChannel::new(ch);
                                if !write_socks5_reply(&mut sock, 0x00).await {
                                    auto_ch.close().await;
                                    return;
                                }
                                // 3. 建连后的正常数据转发不套握手超时（空闲连接保持可用）。
                                pump_channel(sock, auto_ch).await;
                            }
                            Err(err) => {
                                let code = socks5_error_reply_code(&err);
                                let _ = write_socks5_reply(&mut sock, code).await;
                                let _ = sock.shutdown().await;
                            }
                        }
                    }
                });
                self.conns.lock().unwrap().insert(rule_id.clone(), tracker);
                running.insert(
                    rule_id.clone(),
                    RunningEntry {
                        session_id,
                        kind: 'D',
                        bind_host,
                        bound_port,
                        task,
                        remote_forward: None,
                    },
                );
                drop(running);
                self.emit_runtime_state(&app, &rule_id);
                Ok(bound_port)
            }
            "R" => {
                let dest_host = rule["destHost"].as_str().unwrap_or("").to_string();
                let dest_port = rule["destPort"].as_u64().unwrap_or(0) as u32;
                // 若同规则或同 (session, bind_host, fixed_port) 尚有上一代 stop() 发起的
                // 异步 cancel_tcpip_forward 在途，先有界等待其完成，确保旧代清理绝不误杀新代监听。
                let prev_cancels: Vec<Arc<CancelWaiter>> = {
                    let map = self.pending_remote_cancels.lock().unwrap();
                    map.iter()
                        .filter(|p| {
                            p.rule_id == rule_id
                                || (bind_port > 0
                                    && p.session_id == session_id
                                    && p.bind_host == bind_host
                                    && p.bound_port == bind_port)
                        })
                        .map(|p| p.waiter.clone())
                        .collect()
                };
                for waiter in prev_cancels {
                    tokio::select! {
                        biased;
                        _ = cancel.wait() => return Err("转发规则已删除或已停止".into()),
                        _ = tokio::time::timeout(
                            crate::ssh::FORWARD_REQUEST_TIMEOUT,
                            waiter.wait(),
                        ) => {}
                    }
                    if cancel.is_done() || !still_valid() {
                        return Err("转发规则已删除或已停止".into());
                    }
                }
                // 同一次 sessions 查表内原子绑定 handle 与该会话的在途登记守卫，
                // 守卫一直持有到 remote_targets 写入完成或失败/取消回收后才释放，
                // 避免服务端紧随绑定成功送来首包回连时被误判为孤儿取消，也杜绝同 sid 换代错位。
                let (bound_port, remote_forward, _pending_remote_guard) = ssh
                    .remote_forward_listen(&session_id, &bind_host, bind_port)
                    .await?;
                let reject_reason: Option<(&'static str, crate::ssh::RemoteForward)> = {
                    let mut running = self.running.lock().unwrap();
                    if cancel.is_done() || !still_valid() {
                        Some(("转发规则已删除或已停止", remote_forward))
                    } else if running.get(&rule_id).is_some_and(entry_is_running) {
                        Some(("规则已在运行", remote_forward))
                    } else {
                        let generation = next_rule_generation();
                        let tracker =
                            Arc::new(ConnTracker::new(generation, self.max_conns_per_rule()));
                        self.conns
                            .lock()
                            .unwrap()
                            .insert(rule_id.clone(), tracker.clone());
                        self.remote_targets.lock().unwrap().insert(
                            format!("{}:{}", bind_host, bound_port),
                            RemoteTarget {
                                dest_host: dest_host.clone(),
                                dest_port,
                                rule_id: rule_id.clone(),
                                generation,
                                tracker,
                            },
                        );
                        running.insert(
                            rule_id.clone(),
                            RunningEntry {
                                session_id,
                                kind: 'R',
                                bind_host,
                                bound_port,
                                task: tokio::spawn(async {}),
                                remote_forward: Some(remote_forward),
                            },
                        );
                        None
                    }
                };
                if let Some((reason, rf)) = reject_reason {
                    rf.cancel().await;
                    return Err(reason.into());
                }
                drop(_pending_remote_guard);
                self.emit_runtime_state(&app, &rule_id);
                Ok(bound_port)
            }
            other => Err(format!("未知转发类型: {}", other)),
        }
    }

    pub fn stop<R: tauri::Runtime>(
        &self,
        app: &tauri::AppHandle<R>,
        _ssh: Arc<crate::ssh::SshService>,
        rule_id: &str,
    ) -> bool {
        let (entry, conns, cancel_meta) = {
            let mut running = self.running.lock().unwrap();
            // 与 start_checked() 的登记临界区共用 running 锁线性化：
            // 置位全部在途启动的取消标记，确保即使此时尚未入 running，绑定完成后也会立刻回收。
            if let Some(list) = self
                .starting
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(rule_id)
            {
                for flag in list {
                    flag.mark_done();
                }
            }
            let entry = running.remove(rule_id);
            let conns = self.conns.lock().unwrap().remove(rule_id);
            let cancel_meta = if let Some(ref e) = entry {
                if e.kind == 'R' {
                    let key = format!("{}:{}", e.bind_host, e.bound_port);
                    let expected_gen = conns.as_ref().map(|t| t.generation());
                    let mut targets = self.remote_targets.lock().unwrap();
                    let matches = targets.get(&key).is_some_and(|t| {
                        t.rule_id == rule_id && expected_gen.map_or(true, |g| t.generation == g)
                    });
                    if matches {
                        targets.remove(&key);
                    }
                    drop(targets);
                    if e.remote_forward.is_some() {
                        let gen = expected_gen.unwrap_or_else(next_rule_generation);
                        let waiter = Arc::new(CancelWaiter::default());
                        self.pending_remote_cancels
                            .lock()
                            .unwrap()
                            .push(PendingRemoteCancel {
                                generation: gen,
                                rule_id: rule_id.to_string(),
                                session_id: e.session_id.clone(),
                                bind_host: e.bind_host.clone(),
                                bound_port: e.bound_port,
                                waiter: waiter.clone(),
                            });
                        Some((gen, waiter))
                    } else {
                        None
                    }
                } else {
                    None
                }
            } else {
                None
            };
            (entry, conns, cancel_meta)
        };
        match entry {
            Some(e) => {
                // 先停监听循环，再置 closed 并取消既有连接：abort 后循环若仍抢到
                // spawn_tracked，也会落入本次 cancel_all 的 drain 被一并终止。
                e.task.abort();
                if let Some(conns) = conns {
                    conns.cancel_all();
                }
                if e.kind == 'R' {
                    if let Some(remote_forward) = e.remote_forward {
                        let pending_cancels = self.pending_remote_cancels.clone();
                        let cancel_meta = cancel_meta;
                        if let Ok(rt) = tokio::runtime::Handle::try_current() {
                            rt.spawn(async move {
                                remote_forward.cancel().await;
                                if let Some((gen, waiter)) = cancel_meta {
                                    waiter.mark_done();
                                    let mut list = pending_cancels.lock().unwrap();
                                    list.retain(|p| p.generation != gen);
                                }
                            });
                        } else if let Some((gen, waiter)) = cancel_meta {
                            waiter.mark_done();
                            let mut list = pending_cancels.lock().unwrap();
                            list.retain(|p| p.generation != gen);
                        }
                    } else if let Some((gen, waiter)) = cancel_meta {
                        waiter.mark_done();
                        let mut list = self.pending_remote_cancels.lock().unwrap();
                        list.retain(|p| p.generation != gen);
                    }
                }
                emit_state(app, rule_id, false, e.bound_port);
                true
            }
            None => {
                if let Some(conns) = conns {
                    conns.cancel_all();
                }
                false
            }
        }
    }

    pub fn stop_by_session<R: tauri::Runtime>(
        &self,
        app: &tauri::AppHandle<R>,
        ssh: Arc<crate::ssh::SshService>,
        session_id: &str,
    ) {
        let ids: Vec<String> = self
            .running
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, e)| e.session_id == session_id)
            .map(|(k, _)| k.clone())
            .collect();
        for id in ids {
            self.stop(app, ssh.clone(), &id);
        }
    }
}

#[cfg(test)]
mod connection_cleanup_tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    fn mock_app() -> tauri::AppHandle<tauri::test::MockRuntime> {
        tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap()
            .handle()
            .clone()
    }

    async fn install_tracked_rule(
        service: &ForwardService,
        rule_id: &str,
        session_id: &str,
    ) -> (TcpStream, Arc<ConnTracker>) {
        // 模拟远端目标：回显服务
        let echo = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let echo_addr = echo.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                let Ok((mut s, _)) = echo.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = [0u8; 1024];
                    loop {
                        match s.read(&mut buf).await {
                            Ok(0) | Err(_) => break,
                            Ok(n) => {
                                if s.write_all(&buf[..n]).await.is_err() {
                                    break;
                                }
                            }
                        }
                    }
                });
            }
        });
        // 模拟本地监听器已 accept 的一条连接，经 pump 与远端目标相连
        let fwd = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let fwd_addr = fwd.local_addr().unwrap();
        let client = TcpStream::connect(fwd_addr).await.unwrap();
        let (sock, _) = fwd.accept().await.unwrap();
        let remote = TcpStream::connect(echo_addr).await.unwrap();
        let tracker = Arc::new(ConnTracker::default());
        tracker.spawn_tracked(pump(sock, remote));
        service
            .conns
            .lock()
            .unwrap()
            .insert(rule_id.into(), tracker.clone());
        service.running.lock().unwrap().insert(
            rule_id.into(),
            RunningEntry {
                session_id: session_id.into(),
                kind: 'L',
                bind_host: "127.0.0.1".into(),
                bound_port: fwd_addr.port() as u32,
                task: tokio::spawn(std::future::pending()),
                remote_forward: None,
            },
        );
        (client, tracker)
    }

    fn dummy_ssh() -> (Arc<crate::ssh::SshService>, std::path::PathBuf) {
        let dir =
            std::env::temp_dir().join(format!("nebula-forward-cleanup-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = Arc::new(crate::config::Store::load_plain(dir.clone()));
        (
            Arc::new(crate::ssh::SshService::new(store, Default::default())),
            dir,
        )
    }

    async fn assert_relay_then_closed(
        client: TcpStream,
        tracker: &Arc<ConnTracker>,
        trigger: impl FnOnce(),
    ) {
        let (mut r, mut w) = client.into_split();
        w.write_all(b"ping").await.unwrap();
        let mut buf = [0u8; 4];
        tokio::time::timeout(std::time::Duration::from_secs(2), r.read_exact(&mut buf))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(&buf, b"ping");
        assert_eq!(tracker.active(), 1);
        trigger();
        assert_eq!(tracker.active(), 0);
        let _ = w.write_all(b"x").await;
        let mut rest = [0u8; 8];
        let closed =
            tokio::time::timeout(std::time::Duration::from_secs(2), r.read(&mut rest)).await;
        match closed {
            Ok(Ok(0)) | Ok(Err(_)) => {}
            other => panic!("停止后既有连接必须断开释放, got {:?}", other),
        }
    }

    #[tokio::test]
    async fn stop_cancels_existing_forward_connections() {
        let service = ForwardService::new(Arc::new(Mutex::new(HashMap::new())));
        let app = mock_app();
        let (ssh, dir) = dummy_ssh();
        let (client, tracker) = install_tracked_rule(&service, "rule-l", "sess-l").await;
        assert_relay_then_closed(client, &tracker, || {
            assert!(service.stop(&app, ssh.clone(), "rule-l"));
        })
        .await;
        assert!(!service.running.lock().unwrap().contains_key("rule-l"));
        assert!(!service.conns.lock().unwrap().contains_key("rule-l"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn stop_by_session_cancels_existing_forward_connections() {
        let service = ForwardService::new(Arc::new(Mutex::new(HashMap::new())));
        let app = mock_app();
        let (ssh, dir) = dummy_ssh();
        let (client, tracker) = install_tracked_rule(&service, "rule-d", "sess-d").await;
        assert_relay_then_closed(client, &tracker, || {
            service.stop_by_session(&app, ssh.clone(), "sess-d");
        })
        .await;
        assert!(!service.running.lock().unwrap().contains_key("rule-d"));
        assert!(!service.conns.lock().unwrap().contains_key("rule-d"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn cancel_all_rejects_new_connections() {
        let tracker = Arc::new(ConnTracker::default());
        tracker.spawn_tracked(std::future::pending::<()>());
        assert_eq!(tracker.active(), 1);
        tracker.cancel_all();
        assert_eq!(tracker.active(), 0);

        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        tracker.spawn_tracked(async move {
            let _ = tx.send(());
        });
        tokio::task::yield_now().await;
        assert!(rx.await.is_err(), "closed tracker 必须拒绝并丢弃新连接任务");
        assert_eq!(tracker.active(), 0);
        assert!(tracker.state.lock().unwrap().closed);
    }

    #[tokio::test]
    async fn finished_connection_is_removed_automatically() {
        let tracker = Arc::new(ConnTracker::default());
        for _ in 0..64 {
            tracker.spawn_tracked(async {});
        }
        let drained = tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while tracker.active() != 0 {
                tokio::task::yield_now().await;
            }
        })
        .await;
        assert!(
            drained.is_ok(),
            "连接自然结束后必须自动摘除句柄，残留={}",
            tracker.active()
        );
    }
}

#[cfg(test)]
mod phase1_forward_tests {
    use super::*;
    use std::collections::HashSet;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    fn mock_app() -> tauri::AppHandle<tauri::test::MockRuntime> {
        tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap()
            .handle()
            .clone()
    }

    async fn wait_for(timeout: Duration, mut pred: impl FnMut() -> bool) -> bool {
        let deadline = tokio::time::Instant::now() + timeout;
        while tokio::time::Instant::now() < deadline {
            if pred() {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        pred()
    }

    /// 本地 TCP 回显服务，并记录活跃连接数（用于断言对端 TCP socket 已被彻底关闭）。
    async fn spawn_counting_echo() -> (u16, Arc<AtomicUsize>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let active = Arc::new(AtomicUsize::new(0));
        let active_bg = active.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut s, _)) = listener.accept().await else {
                    break;
                };
                let active_conn = active_bg.clone();
                active_conn.fetch_add(1, Ordering::SeqCst);
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    loop {
                        match s.read(&mut buf).await {
                            Ok(0) | Err(_) => break,
                            Ok(n) => {
                                if s.write_all(&buf[..n]).await.is_err() {
                                    break;
                                }
                            }
                        }
                    }
                    active_conn.fetch_sub(1, Ordering::SeqCst);
                });
            }
        });
        (port, active)
    }

    #[derive(Default)]
    struct MockSshdControl {
        server_handle: Mutex<Option<russh::server::Handle>>,
        forward_events: Mutex<Vec<(&'static str, u32)>>,
        cancel_delay: Mutex<Duration>,
        next_dynamic_port: AtomicU64,
        direct_open_entered: Notify,
        direct_open_release: Notify,
        direct_open_count: AtomicUsize,
        closed_channels: Mutex<Vec<russh::ChannelId>>,
    }

    struct TestForwardSshd {
        ctrl: Arc<MockSshdControl>,
        echo_channels: HashSet<russh::ChannelId>,
    }

    #[async_trait::async_trait]
    impl russh::server::Handler for TestForwardSshd {
        type Error = russh::Error;

        async fn auth_password(
            &mut self,
            _user: &str,
            _password: &str,
        ) -> Result<russh::server::Auth, Self::Error> {
            Ok(russh::server::Auth::Accept)
        }

        async fn channel_open_session(
            &mut self,
            _channel: russh::Channel<russh::server::Msg>,
            session: &mut russh::server::Session,
        ) -> Result<bool, Self::Error> {
            *self.ctrl.server_handle.lock().unwrap() = Some(session.handle());
            Ok(true)
        }

        async fn shell_request(
            &mut self,
            channel: russh::ChannelId,
            session: &mut russh::server::Session,
        ) -> Result<(), Self::Error> {
            session.channel_success(channel);
            Ok(())
        }

        async fn exec_request(
            &mut self,
            channel: russh::ChannelId,
            _data: &[u8],
            session: &mut russh::server::Session,
        ) -> Result<(), Self::Error> {
            session.channel_success(channel);
            session.data(channel, russh::CryptoVec::from_slice(b"pong\n"));
            session.exit_status_request(channel, 0);
            session.eof(channel);
            session.close(channel);
            Ok(())
        }

        async fn channel_open_direct_tcpip(
            &mut self,
            channel: russh::Channel<russh::server::Msg>,
            host_to_connect: &str,
            _port_to_connect: u32,
            _originator_address: &str,
            _originator_port: u32,
            _session: &mut russh::server::Session,
        ) -> Result<bool, Self::Error> {
            self.ctrl.direct_open_count.fetch_add(1, Ordering::SeqCst);
            if host_to_connect == "reject.test" {
                return Ok(false);
            }
            if host_to_connect == "delayed.test" {
                let release = self.ctrl.direct_open_release.notified();
                tokio::pin!(release);
                release.as_mut().enable();
                self.ctrl.direct_open_entered.notify_waiters();
                release.await;
            }
            self.echo_channels.insert(channel.id());
            Ok(true)
        }

        async fn data(
            &mut self,
            channel: russh::ChannelId,
            data: &[u8],
            session: &mut russh::server::Session,
        ) -> Result<(), Self::Error> {
            if self.echo_channels.contains(&channel) {
                session.data(channel, russh::CryptoVec::from_slice(data));
            }
            Ok(())
        }

        async fn channel_eof(
            &mut self,
            channel: russh::ChannelId,
            session: &mut russh::server::Session,
        ) -> Result<(), Self::Error> {
            if self.echo_channels.remove(&channel) {
                session.eof(channel);
                session.close(channel);
            }
            Ok(())
        }

        async fn channel_close(
            &mut self,
            channel: russh::ChannelId,
            _session: &mut russh::server::Session,
        ) -> Result<(), Self::Error> {
            self.echo_channels.remove(&channel);
            self.ctrl.closed_channels.lock().unwrap().push(channel);
            Ok(())
        }

        async fn tcpip_forward(
            &mut self,
            _address: &str,
            port: &mut u32,
            session: &mut russh::server::Session,
        ) -> Result<bool, Self::Error> {
            *self.ctrl.server_handle.lock().unwrap() = Some(session.handle());
            if *port == 0 {
                *port = self.ctrl.next_dynamic_port.fetch_add(1, Ordering::SeqCst) as u32;
            }
            self.ctrl
                .forward_events
                .lock()
                .unwrap()
                .push(("bind", *port));
            Ok(true)
        }

        async fn cancel_tcpip_forward(
            &mut self,
            _address: &str,
            port: u32,
            _session: &mut russh::server::Session,
        ) -> Result<bool, Self::Error> {
            let delay = *self.ctrl.cancel_delay.lock().unwrap();
            if !delay.is_zero() {
                tokio::time::sleep(delay).await;
            }
            self.ctrl
                .forward_events
                .lock()
                .unwrap()
                .push(("cancel", port));
            Ok(true)
        }
    }

    struct ForwardHarness {
        app: tauri::AppHandle<tauri::test::MockRuntime>,
        ssh: Arc<crate::ssh::SshService>,
        forwards: ForwardService,
        ctrl: Arc<MockSshdControl>,
        host_id: String,
        sid: String,
        dir: std::path::PathBuf,
    }

    impl ForwardHarness {
        async fn new(tag: &str) -> Self {
            let ctrl = Arc::new(MockSshdControl::default());
            ctrl.next_dynamic_port.store(29100, Ordering::SeqCst);
            let config = Arc::new(russh::server::Config {
                keys: vec![russh::keys::key::KeyPair::generate_ed25519()],
                auth_rejection_time: Duration::from_millis(0),
                auth_rejection_time_initial: Some(Duration::from_millis(0)),
                ..Default::default()
            });
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            {
                let ctrl = ctrl.clone();
                tokio::spawn(async move {
                    loop {
                        let Ok((socket, _)) = listener.accept().await else {
                            break;
                        };
                        let handler = TestForwardSshd {
                            ctrl: ctrl.clone(),
                            echo_channels: HashSet::new(),
                        };
                        tokio::spawn(russh::server::run_stream(config.clone(), socket, handler));
                    }
                });
            }

            let dir =
                std::env::temp_dir().join(format!("nebula-fwd-p1-{tag}-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            let store = Arc::new(crate::config::Store::load_plain(dir.clone()));
            let remote_targets = crate::ssh::RemoteTargets::default();
            let ssh = Arc::new(crate::ssh::SshService::new(
                store.clone(),
                remote_targets.clone(),
            ));
            let forwards = ForwardService::new(remote_targets);
            let app = mock_app();
            let host_id = format!("h-{tag}");
            let sid = format!("sid-{tag}");
            ssh.connect(
                app.clone(),
                json!({
                    "id": host_id,
                    "name": tag,
                    "host": "127.0.0.1",
                    "port": port,
                    "username": "test",
                    "password": "pw",
                    "authType": "password"
                }),
                sid.clone(),
            )
            .await
            .expect("连接测试 mock sshd 失败");

            let ready = wait_for(Duration::from_secs(2), || {
                ctrl.server_handle.lock().unwrap().is_some()
            })
            .await;
            assert!(ready, "mock sshd 应捕获 server handle");

            Self {
                app,
                ssh,
                forwards,
                ctrl,
                host_id,
                sid,
                dir,
            }
        }

        fn server_handle(&self) -> russh::server::Handle {
            self.ctrl
                .server_handle
                .lock()
                .unwrap()
                .clone()
                .expect("server handle present")
        }

        async fn teardown(self) {
            self.ssh.disconnect(&self.sid).await;
            std::fs::remove_dir_all(&self.dir).ok();
        }
    }

    async fn socks5_handshake_only(stream: &mut TcpStream, host: &str, port: u16) {
        stream.write_all(&[5, 1, 0]).await.unwrap();
        let mut resp = [0u8; 2];
        stream.read_exact(&mut resp).await.unwrap();
        assert_eq!(resp, [5, 0]);
        let mut req = vec![5u8, 1, 0, 3, host.len() as u8];
        req.extend_from_slice(host.as_bytes());
        req.extend_from_slice(&port.to_be_bytes());
        stream.write_all(&req).await.unwrap();
    }

    /// 第一优先：停止 R 规则时，在主 SSH 保持在线的前提下，既有活跃流必须迅速 EOF/报错，
    /// 任务数、许可数与本机目标 socket 全部归零。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn remote_forward_stop_cancels_active_stream_while_ssh_stays_alive() {
        let h = ForwardHarness::new("r-stop").await;
        h.forwards.set_max_conns_per_rule(4);
        let (echo_port, echo_active) = spawn_counting_echo().await;
        let rule = json!({
            "id": "rule-r-active",
            "hostId": h.host_id,
            "type": "R",
            "bindHost": "127.0.0.1",
            "bindPort": 0,
            "destHost": "127.0.0.1",
            "destPort": echo_port,
        });
        let bound_port = h
            .forwards
            .start(h.app.clone(), h.ssh.clone(), &rule)
            .await
            .expect("启动 R 转发");
        let tracker = h.forwards.tracker_for("rule-r-active").unwrap();
        assert_eq!(tracker.max_conns(), 4);
        assert_eq!(tracker.available_permits(), 4);

        // 服务端打开一条 forwarded-tcpip 流并完成真实双向回显
        let srv = h.server_handle();
        let ch = srv
            .channel_open_forwarded_tcpip("127.0.0.1", bound_port, "127.0.0.1", 51001)
            .await
            .expect("打开 forwarded-tcpip");
        let mut remote_stream = ch.into_stream();
        remote_stream.write_all(b"hello-r").await.unwrap();
        let mut got = [0u8; 7];
        tokio::time::timeout(Duration::from_secs(2), remote_stream.read_exact(&mut got))
            .await
            .expect("R 转发回显超时")
            .expect("R 转发回显失败");
        assert_eq!(&got, b"hello-r");
        assert_eq!(h.forwards.active_connections("rule-r-active"), 1);
        assert_eq!(tracker.live_tasks(), 1);
        assert_eq!(h.forwards.available_permits("rule-r-active"), Some(3));
        assert_eq!(echo_active.load(Ordering::SeqCst), 1);

        // 保持主 SSH 在线，仅停止 R 规则
        assert!(h.forwards.stop(&h.app, h.ssh.clone(), "rule-r-active"));
        assert_eq!(tracker.active(), 0);
        assert_eq!(h.forwards.active_connections("rule-r-active"), 0);
        assert!(h.forwards.remote_targets.lock().unwrap().is_empty());

        // 1. 远端 SSH 流必须在期限内收到 EOF 或错误（不再继续传输）
        let mut buf = [0u8; 16];
        let remote_closed =
            tokio::time::timeout(Duration::from_secs(2), remote_stream.read(&mut buf)).await;
        match remote_closed {
            Ok(Ok(0)) | Ok(Err(_)) => {}
            other => panic!("停止 R 规则后远端流必须立即关闭/EOF, got {:?}", other),
        }

        // 2. 本机目标 TCP 连接、受跟踪任务与并发许可全部回落归零
        let drained = wait_for(Duration::from_secs(2), || {
            tracker.live_tasks() == 0
                && tracker.available_permits() == 4
                && echo_active.load(Ordering::SeqCst) == 0
        })
        .await;
        assert!(
            drained,
            "停止 R 规则后任务/许可/本地连接必须归零: live={} permits={} echo={}",
            tracker.live_tasks(),
            tracker.available_permits(),
            echo_active.load(Ordering::SeqCst)
        );

        // 3. 主 SSH 会话必须保持在线且可正常 exec
        let (code, out) = h
            .ssh
            .exec(&h.sid, "ping")
            .await
            .expect("停止 R 规则后主 SSH 会话必须保持可用");
        assert_eq!(code, 0);
        assert_eq!(out.trim(), "pong");

        h.teardown().await;
    }

    /// 第一优先：立即重启同规则/同固定端口的 R 转发，旧代延迟 cancel_tcpip_forward 与旧流清理
    /// 绝不影响新代监听与新流转发。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn remote_forward_immediate_restart_isolated_from_old_generation_cleanup() {
        let h = ForwardHarness::new("r-restart").await;
        // 故意给旧代 cancel_tcpip_forward 加 80ms 延迟，放大 stop -> 立即 start 的竞态窗口
        *h.ctrl.cancel_delay.lock().unwrap() = Duration::from_millis(80);
        let (echo_port, echo_active) = spawn_counting_echo().await;
        let rule = json!({
            "id": "rule-r-same",
            "hostId": h.host_id,
            "type": "R",
            "bindHost": "127.0.0.1",
            "bindPort": 29222,
            "destHost": "127.0.0.1",
            "destPort": echo_port,
        });

        // 代次 1：建立并激活一条流
        let port1 = h
            .forwards
            .start(h.app.clone(), h.ssh.clone(), &rule)
            .await
            .expect("代次 1 启动失败");
        assert_eq!(port1, 29222);
        let tracker1 = h.forwards.tracker_for("rule-r-same").unwrap();
        let gen1 = tracker1.generation();

        let srv = h.server_handle();
        let mut s1 = srv
            .channel_open_forwarded_tcpip("127.0.0.1", 29222, "127.0.0.1", 52001)
            .await
            .unwrap()
            .into_stream();
        s1.write_all(b"gen1").await.unwrap();
        let mut b1 = [0u8; 4];
        s1.read_exact(&mut b1).await.unwrap();
        assert_eq!(&b1, b"gen1");

        // 停止代次 1 后不等待，立即重启同一条 R 规则（同 ID、同固定端口）
        assert!(h.forwards.stop(&h.app, h.ssh.clone(), "rule-r-same"));
        let port2 = h
            .forwards
            .start(h.app.clone(), h.ssh.clone(), &rule)
            .await
            .expect("立即重启代次 2 应成功");
        assert_eq!(port2, 29222);
        let tracker2 = h.forwards.tracker_for("rule-r-same").unwrap();
        let gen2 = tracker2.generation();
        assert!(gen2 > gen1, "新代必须分配严格递增的 generation");

        // 服务端事件必须严格先 cancel 旧代、再 bind 新代，杜绝旧 cancel 晚到误杀新代
        assert_eq!(
            *h.ctrl.forward_events.lock().unwrap(),
            vec![("bind", 29222), ("cancel", 29222), ("bind", 29222)]
        );

        // 旧流必须已关闭，且旧 tracker 任务归零
        let mut tail = [0u8; 8];
        let old_closed = tokio::time::timeout(Duration::from_secs(2), s1.read(&mut tail)).await;
        assert!(matches!(old_closed, Ok(Ok(0)) | Ok(Err(_))));
        assert!(wait_for(Duration::from_secs(2), || tracker1.live_tasks() == 0).await);

        // 代次 2 的新流必须正常转发，不受旧代清理影响
        let mut s2 = srv
            .channel_open_forwarded_tcpip("127.0.0.1", 29222, "127.0.0.1", 52002)
            .await
            .unwrap()
            .into_stream();
        s2.write_all(b"gen2-ok").await.unwrap();
        let mut b2 = [0u8; 7];
        tokio::time::timeout(Duration::from_secs(2), s2.read_exact(&mut b2))
            .await
            .expect("代次 2 流超时")
            .expect("代次 2 流读取失败");
        assert_eq!(&b2, b"gen2-ok");
        assert_eq!(tracker2.active(), 1);
        assert_eq!(tracker2.live_tasks(), 1);

        // 停止代次 2 后全部归零
        assert!(h.forwards.stop(&h.app, h.ssh.clone(), "rule-r-same"));
        assert!(
            wait_for(Duration::from_secs(2), || {
                tracker2.live_tasks() == 0 && echo_active.load(Ordering::SeqCst) == 0
            })
            .await
        );
        h.teardown().await;
    }

    /// 远程转发并发上限：满额时立即非阻塞拒收多余回连（不卡 SSH 会话），旧流释放后归还许可。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn remote_forward_concurrency_cap_enforced_and_permits_returned() {
        let h = ForwardHarness::new("r-cap").await;
        h.forwards.set_max_conns_per_rule(2);
        let (echo_port, echo_active) = spawn_counting_echo().await;
        let rule = json!({
            "id": "rule-r-cap",
            "hostId": h.host_id,
            "type": "R",
            "bindHost": "127.0.0.1",
            "bindPort": 0,
            "destHost": "127.0.0.1",
            "destPort": echo_port,
        });
        let bound_port = h
            .forwards
            .start(h.app.clone(), h.ssh.clone(), &rule)
            .await
            .unwrap();
        let tracker = h.forwards.tracker_for("rule-r-cap").unwrap();
        let srv = h.server_handle();

        // 占满 2 个并发许可
        let mut s1 = srv
            .channel_open_forwarded_tcpip("127.0.0.1", bound_port, "127.0.0.1", 53001)
            .await
            .unwrap()
            .into_stream();
        s1.write_all(b"a").await.unwrap();
        let mut b = [0u8; 1];
        s1.read_exact(&mut b).await.unwrap();

        let mut s2 = srv
            .channel_open_forwarded_tcpip("127.0.0.1", bound_port, "127.0.0.1", 53002)
            .await
            .unwrap()
            .into_stream();
        s2.write_all(b"b").await.unwrap();
        s2.read_exact(&mut b).await.unwrap();

        assert_eq!(tracker.active(), 2);
        assert_eq!(tracker.available_permits(), 0);

        // 第 3 条回连超出上限：必须非阻塞关闭，绝不阻塞 SSH 会话
        let mut s3 = tokio::time::timeout(
            Duration::from_secs(2),
            srv.channel_open_forwarded_tcpip("127.0.0.1", bound_port, "127.0.0.1", 53003),
        )
        .await
        .expect("满额拒收绝不能阻塞 SSH 回调")
        .unwrap()
        .into_stream();
        let mut extra = [0u8; 8];
        let s3_res = tokio::time::timeout(Duration::from_secs(2), s3.read(&mut extra)).await;
        assert!(
            matches!(s3_res, Ok(Ok(0)) | Ok(Err(_))),
            "超额回连必须立刻关闭, got {:?}",
            s3_res
        );
        assert_eq!(tracker.active(), 2);

        // 正常关闭 s1 → 归还 1 个许可，随后第 4 条回连可成功建立
        s1.shutdown().await.unwrap();
        drop(s1);
        assert!(
            wait_for(Duration::from_secs(2), || tracker.available_permits() == 1).await,
            "旧流退出后必须归还并发许可"
        );
        let mut s4 = srv
            .channel_open_forwarded_tcpip("127.0.0.1", bound_port, "127.0.0.1", 53004)
            .await
            .unwrap()
            .into_stream();
        s4.write_all(b"c").await.unwrap();
        s4.read_exact(&mut b).await.unwrap();
        assert_eq!(&b, b"c");

        assert!(h.forwards.stop(&h.app, h.ssh.clone(), "rule-r-cap"));
        assert!(
            wait_for(Duration::from_secs(2), || {
                tracker.live_tasks() == 0
                    && tracker.available_permits() == 2
                    && echo_active.load(Ordering::SeqCst) == 0
            })
            .await
        );
        h.teardown().await;
    }

    /// P1：SOCKS5 半握手（0 字节、发完方法协商停顿、慢速滴灌）必须在整体截止时间内超时释放，
    /// 任务数、许可数与进程 FD 数全部回落。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn socks5_partial_handshake_times_out_and_reclaims_resources() {
        let h = ForwardHarness::new("d-timeout").await;
        h.forwards
            .set_socks5_handshake_timeout(Duration::from_millis(120));
        h.forwards.set_max_conns_per_rule(8);
        let rule = json!({
            "id": "rule-d-to",
            "hostId": h.host_id,
            "type": "D",
            "bindHost": "127.0.0.1",
            "bindPort": 0,
        });
        let port = h
            .forwards
            .start(h.app.clone(), h.ssh.clone(), &rule)
            .await
            .unwrap();
        let tracker = h.forwards.tracker_for("rule-d-to").unwrap();

        // 1. 0 字节静默挂起
        let mut silent = TcpStream::connect(("127.0.0.1", port as u16))
            .await
            .unwrap();
        let mut buf = [0u8; 16];
        let r = tokio::time::timeout(Duration::from_secs(2), silent.read(&mut buf)).await;
        assert!(
            matches!(r, Ok(Ok(0)) | Ok(Err(_))),
            "0 字节半握手必须超时断开, got {:?}",
            r
        );
        drop(silent);

        // 2. 完成方法协商后只发半个 IPv4 请求并挂起
        let mut half = TcpStream::connect(("127.0.0.1", port as u16))
            .await
            .unwrap();
        half.write_all(&[5, 1, 0]).await.unwrap();
        let mut meth = [0u8; 2];
        half.read_exact(&mut meth).await.unwrap();
        assert_eq!(meth, [5, 0]);
        half.write_all(&[5, 1, 0, 1, 127, 0]).await.unwrap();
        let r2 = tokio::time::timeout(Duration::from_secs(2), half.read(&mut buf)).await;
        assert!(
            matches!(r2, Ok(Ok(0)) | Ok(Err(_))),
            "不完整 CONNECT 请求必须超时断开, got {:?}",
            r2
        );
        drop(half);

        // 3. 慢速滴灌（每 50ms 发 1 字节）仍受整体 120ms 截止时间约束，不能靠缓慢喂字节续命
        let mut drip = TcpStream::connect(("127.0.0.1", port as u16))
            .await
            .unwrap();
        let drip_started = tokio::time::Instant::now();
        let drip_bytes = [5u8, 1, 0, 5, 1, 0, 1, 127, 0, 0, 1, 0, 80];
        let mut timed_out = false;
        for &byte in &drip_bytes {
            tokio::time::sleep(Duration::from_millis(50)).await;
            if drip.write_all(&[byte]).await.is_err() {
                timed_out = true;
                break;
            }
            if drip_started.elapsed() > Duration::from_millis(350) {
                break;
            }
        }
        if !timed_out {
            let mut rest = [0u8; 16];
            // 读掉可能已回的 [5, 0] 后，连接必须已被服务端关闭
            loop {
                match tokio::time::timeout(Duration::from_secs(1), drip.read(&mut rest)).await {
                    Ok(Ok(0)) | Ok(Err(_)) => {
                        timed_out = true;
                        break;
                    }
                    Ok(Ok(_)) => continue,
                    Err(_) => break,
                }
            }
        }
        assert!(timed_out, "慢速滴灌必须命中整体握手截止时间");
        drop(drip);

        // 4. 多轮并发与串行半握手后，每条客户端均收到对端关闭（证明服务端 socket FD 已关闭），
        //    且受跟踪任务数、活跃计数与并发许可全部归零回落。
        let mut stalled = Vec::new();
        for _ in 0..8 {
            let mut s = TcpStream::connect(("127.0.0.1", port as u16))
                .await
                .unwrap();
            let _ = s.write_all(&[5, 1]).await;
            stalled.push(s);
        }
        for mut s in stalled {
            let r = tokio::time::timeout(Duration::from_secs(2), s.read(&mut buf)).await;
            assert!(
                matches!(r, Ok(Ok(0)) | Ok(Err(_))),
                "批量半握手必须全部超时关闭（释放服务端 socket FD）, got {:?}",
                r
            );
            drop(s);
        }

        let reclaimed = wait_for(Duration::from_secs(2), || {
            tracker.active() == 0 && tracker.live_tasks() == 0 && tracker.available_permits() == 8
        })
        .await;
        assert!(
            reclaimed,
            "半握手超时后任务与许可必须全部归零: active={} live={} permits={}",
            tracker.active(),
            tracker.live_tasks(),
            tracker.available_permits()
        );

        assert!(h.forwards.stop(&h.app, h.ssh.clone(), "rule-d-to"));
        h.teardown().await;
    }

    /// P1：SOCKS5 必须在 SSH direct-tcpip 成功之后才回成功应答；
    /// 建连阶段不受握手超时影响；通道失败时返回非 0 SOCKS5 错误应答并干净关闭。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn socks5_reply_ordering_and_channel_open_failure_error_reply() {
        let h = ForwardHarness::new("d-order").await;
        h.forwards
            .set_socks5_handshake_timeout(Duration::from_millis(120));
        let rule = json!({
            "id": "rule-d-order",
            "hostId": h.host_id,
            "type": "D",
            "bindHost": "127.0.0.1",
            "bindPort": 0,
        });
        let port = h
            .forwards
            .start(h.app.clone(), h.ssh.clone(), &rule)
            .await
            .unwrap();
        let tracker = h.forwards.tracker_for("rule-d-order").unwrap();

        // A. SSH 开通道被卡住 220ms（大于 120ms 握手超时）：
        //    期间客户端绝不能提前收到成功应答，放行后才收到 [5, 0, ...] 且可正常转发。
        let mut s_ok = TcpStream::connect(("127.0.0.1", port as u16))
            .await
            .unwrap();
        {
            let entered = h.ctrl.direct_open_entered.notified();
            tokio::pin!(entered);
            entered.as_mut().enable();
            socks5_handshake_only(&mut s_ok, "delayed.test", 80).await;
            tokio::time::timeout(Duration::from_secs(2), entered)
                .await
                .expect("服务端应收到 delayed.test 的 direct-tcpip 请求");
        }

        let mut probe = [0u8; 10];
        let early = tokio::time::timeout(Duration::from_millis(220), s_ok.read(&mut probe)).await;
        assert!(
            early.is_err(),
            "SSH direct-tcpip 尚未成功前绝不能回发 SOCKS5 应答, got {:?}",
            early
        );
        assert_eq!(tracker.active(), 1, "开通道期间不应被 120ms 握手超时误杀");

        // 放行 SSH 通道打开 → 现在收到成功应答并可正常双向通信
        h.ctrl.direct_open_release.notify_waiters();
        let mut reply = [0u8; 10];
        tokio::time::timeout(Duration::from_secs(2), s_ok.read_exact(&mut reply))
            .await
            .expect("放行后应尽快收到 SOCKS5 成功应答")
            .expect("读取 SOCKS5 成功应答失败");
        assert_eq!(reply[0], 5);
        assert_eq!(reply[1], 0x00);
        s_ok.write_all(b"after-open").await.unwrap();
        let mut echo = [0u8; 10];
        s_ok.read_exact(&mut echo).await.unwrap();
        assert_eq!(&echo, b"after-open");
        drop(s_ok);

        // B. SSH 开通道失败（reject.test）→ 客户端必须收到非 0 错误应答并干净关闭
        let mut s_err = TcpStream::connect(("127.0.0.1", port as u16))
            .await
            .unwrap();
        socks5_handshake_only(&mut s_err, "reject.test", 80).await;
        let mut err_reply = [0u8; 10];
        tokio::time::timeout(Duration::from_secs(2), s_err.read_exact(&mut err_reply))
            .await
            .expect("通道失败应返回 SOCKS5 错误应答")
            .expect("读取 SOCKS5 错误应答失败");
        assert_eq!(err_reply[0], 5);
        assert_ne!(
            err_reply[1], 0x00,
            "通道失败绝不能回复成功 (0x00), got {:?}",
            err_reply
        );
        let mut eof_buf = [0u8; 8];
        let closed = tokio::time::timeout(Duration::from_secs(2), s_err.read(&mut eof_buf)).await;
        assert!(matches!(closed, Ok(Ok(0)) | Ok(Err(_))));
        drop(s_err);

        // 校验常见错误码映射
        assert_eq!(socks5_error_reply_code("ConnectFailed"), 0x05);
        assert_eq!(socks5_error_reply_code("AdministrativelyProhibited"), 0x02);
        assert_eq!(socks5_error_reply_code("HostUnreachable"), 0x04);
        assert_eq!(socks5_error_reply_code("远端打开会话通道超时"), 0x01);

        assert!(
            wait_for(Duration::from_secs(2), || {
                tracker.active() == 0 && tracker.live_tasks() == 0
            })
            .await
        );
        assert!(h.forwards.stop(&h.app, h.ssh.clone(), "rule-d-order"));
        h.teardown().await;
    }

    /// P1：已建立的空闲 SOCKS5 连接在超过握手超时之后依然存活可用，且停止规则后被取消归零。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn socks5_established_idle_connection_survives_past_handshake_timeout() {
        let h = ForwardHarness::new("d-idle").await;
        h.forwards
            .set_socks5_handshake_timeout(Duration::from_millis(100));
        let rule = json!({
            "id": "rule-d-idle",
            "hostId": h.host_id,
            "type": "D",
            "bindHost": "127.0.0.1",
            "bindPort": 0,
        });
        let port = h
            .forwards
            .start(h.app.clone(), h.ssh.clone(), &rule)
            .await
            .unwrap();
        let tracker = h.forwards.tracker_for("rule-d-idle").unwrap();

        let mut s = TcpStream::connect(("127.0.0.1", port as u16))
            .await
            .unwrap();
        socks5_handshake_only(&mut s, "ok.test", 8080).await;
        let mut reply = [0u8; 10];
        s.read_exact(&mut reply).await.unwrap();
        assert_eq!(reply[1], 0x00);

        s.write_all(b"first").await.unwrap();
        let mut got = [0u8; 5];
        s.read_exact(&mut got).await.unwrap();
        assert_eq!(&got, b"first");

        // 空闲静置远超 100ms 握手超时
        tokio::time::sleep(Duration::from_millis(280)).await;
        s.write_all(b"alive").await.unwrap();
        s.read_exact(&mut got).await.unwrap();
        assert_eq!(&got, b"alive");
        assert_eq!(tracker.active(), 1);

        // 停止 D 规则后既有连接立即断开，且远端通道收到 Close、计数归零
        assert!(h.forwards.stop(&h.app, h.ssh.clone(), "rule-d-idle"));
        let mut rest = [0u8; 8];
        let closed = tokio::time::timeout(Duration::from_secs(2), s.read(&mut rest)).await;
        assert!(matches!(closed, Ok(Ok(0)) | Ok(Err(_))));
        assert!(
            wait_for(Duration::from_secs(2), || {
                tracker.active() == 0
                    && tracker.live_tasks() == 0
                    && !h.ctrl.closed_channels.lock().unwrap().is_empty()
            })
            .await
        );
        h.teardown().await;
    }

    /// P1：本地转发(L)中，一条慢 SSH 开通道绝不能阻塞后续并发本地连接的 accept 与建连转发。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn local_forward_slow_channel_open_does_not_block_concurrent_connections() {
        let (echo_port, _echo_active) = spawn_counting_echo().await;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let fwd_port = listener.local_addr().unwrap().port();
        let tracker = Arc::new(ConnTracker::new(next_rule_generation(), 4));

        let call_seq = Arc::new(AtomicUsize::new(0));
        let first_entered = Arc::new(Notify::new());
        let first_release = Arc::new(Notify::new());

        let loop_task = {
            let call_seq = call_seq.clone();
            let first_entered = first_entered.clone();
            let first_release = first_release.clone();
            spawn_accept_loop(listener, tracker.clone(), move |sock| {
                let seq = call_seq.fetch_add(1, Ordering::SeqCst);
                let first_entered = first_entered.clone();
                let first_release = first_release.clone();
                async move {
                    if seq == 0 {
                        let wait = first_release.notified();
                        tokio::pin!(wait);
                        wait.as_mut().enable();
                        first_entered.notify_waiters();
                        wait.await;
                    }
                    if let Ok(remote) = TcpStream::connect(("127.0.0.1", echo_port)).await {
                        pump(sock, remote).await;
                    }
                }
            })
        };

        // 连接 #1 触发慢开通道并停在等待处
        let entered = first_entered.notified();
        tokio::pin!(entered);
        entered.as_mut().enable();
        let mut slow_client = TcpStream::connect(("127.0.0.1", fwd_port)).await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), entered)
            .await
            .expect("第 1 条连接应进入建连阶段");
        assert_eq!(tracker.active(), 1);
        assert_eq!(tracker.available_permits(), 3);

        // 连接 #1 仍阻塞在建连阶段时，连接 #2 必须立即被 accept 并完成完整回显
        let mut fast_client = TcpStream::connect(("127.0.0.1", fwd_port)).await.unwrap();
        fast_client.write_all(b"fast-path").await.unwrap();
        let mut buf = [0u8; 9];
        tokio::time::timeout(Duration::from_secs(2), fast_client.read_exact(&mut buf))
            .await
            .expect("慢建连绝不能阻塞后续并发连接")
            .expect("连接 #2 回显失败");
        assert_eq!(&buf, b"fast-path");
        assert_eq!(tracker.active(), 2);

        // 放行连接 #1 后也能正常完成回显
        first_release.notify_waiters();
        slow_client.write_all(b"slow-path").await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), slow_client.read_exact(&mut buf))
            .await
            .expect("放行后连接 #1 回显超时")
            .expect("连接 #1 回显失败");
        assert_eq!(&buf, b"slow-path");

        drop(fast_client);
        drop(slow_client);
        assert!(
            wait_for(Duration::from_secs(2), || {
                tracker.active() == 0
                    && tracker.live_tasks() == 0
                    && tracker.available_permits() == 4
            })
            .await
        );
        loop_task.abort();
        tracker.cancel_all();
    }

    /// P1：每规则并发上限生效（L 与 D 均受限），满额时暂停接收，关闭连接归还许可，
    /// 且满额状态下 stop() 仍能立刻取消并清零全部计数。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn local_and_dynamic_per_rule_concurrency_cap_and_stop_cleanup() {
        let h = ForwardHarness::new("ld-cap").await;
        h.forwards.set_max_conns_per_rule(2);
        h.forwards
            .set_socks5_handshake_timeout(Duration::from_millis(120));

        // --- 本地转发 L 并发上限 ---
        let l_rule = json!({
            "id": "rule-l-cap",
            "hostId": h.host_id,
            "type": "L",
            "bindHost": "127.0.0.1",
            "bindPort": 0,
            "destHost": "127.0.0.1",
            "destPort": 8080,
        });
        let l_port = h
            .forwards
            .start(h.app.clone(), h.ssh.clone(), &l_rule)
            .await
            .unwrap();
        let l_tracker = h.forwards.tracker_for("rule-l-cap").unwrap();
        assert_eq!(l_tracker.available_permits(), 2);

        let mut c1 = TcpStream::connect(("127.0.0.1", l_port as u16))
            .await
            .unwrap();
        c1.write_all(b"11").await.unwrap();
        let mut b = [0u8; 2];
        c1.read_exact(&mut b).await.unwrap();
        assert_eq!(&b, b"11");

        let mut c2 = TcpStream::connect(("127.0.0.1", l_port as u16))
            .await
            .unwrap();
        c2.write_all(b"22").await.unwrap();
        c2.read_exact(&mut b).await.unwrap();
        assert_eq!(&b, b"22");
        assert_eq!(l_tracker.active(), 2);
        assert_eq!(l_tracker.available_permits(), 0);

        // 第 3 条连接在满额期间不得被 accept/转发（active 严格 <= 2）
        let mut c3 = TcpStream::connect(("127.0.0.1", l_port as u16))
            .await
            .unwrap();
        c3.write_all(b"33").await.unwrap();
        let blocked = tokio::time::timeout(Duration::from_millis(150), c3.read_exact(&mut b)).await;
        assert!(blocked.is_err(), "满额时第 3 条连接应等待并发许可");
        assert_eq!(l_tracker.active(), 2);

        // 释放 c1 → 归还许可 → c3 立即被 accept 并完成回显
        drop(c1);
        tokio::time::timeout(Duration::from_secs(2), c3.read_exact(&mut b))
            .await
            .expect("释放许可后第 3 条连接应立即获得服务")
            .expect("c3 回显失败");
        assert_eq!(&b, b"33");
        assert_eq!(l_tracker.active(), 2);
        assert_eq!(l_tracker.available_permits(), 0);

        // 满额状态下停止 L 规则：必须立刻取消，c2/c3 均断开且计数归零
        assert!(h.forwards.stop(&h.app, h.ssh.clone(), "rule-l-cap"));
        assert_eq!(l_tracker.active(), 0);
        let mut rest = [0u8; 8];
        assert!(matches!(
            tokio::time::timeout(Duration::from_secs(2), c2.read(&mut rest)).await,
            Ok(Ok(0)) | Ok(Err(_))
        ));
        assert!(matches!(
            tokio::time::timeout(Duration::from_secs(2), c3.read(&mut rest)).await,
            Ok(Ok(0)) | Ok(Err(_))
        ));
        assert!(
            wait_for(Duration::from_secs(2), || {
                l_tracker.live_tasks() == 0 && l_tracker.available_permits() == 2
            })
            .await
        );

        // --- 动态转发 D 并发上限（许可覆盖半握手与活跃转发全周期）---
        let d_rule = json!({
            "id": "rule-d-cap",
            "hostId": h.host_id,
            "type": "D",
            "bindHost": "127.0.0.1",
            "bindPort": 0,
        });
        let d_port = h
            .forwards
            .start(h.app.clone(), h.ssh.clone(), &d_rule)
            .await
            .unwrap();
        let d_tracker = h.forwards.tracker_for("rule-d-cap").unwrap();

        // 1 条已建连 + 1 条半握手挂起，占满 2 个许可
        let mut d1 = TcpStream::connect(("127.0.0.1", d_port as u16))
            .await
            .unwrap();
        socks5_handshake_only(&mut d1, "ok.test", 80).await;
        let mut rep = [0u8; 10];
        d1.read_exact(&mut rep).await.unwrap();
        assert_eq!(rep[1], 0x00);

        let mut d_stall = TcpStream::connect(("127.0.0.1", d_port as u16))
            .await
            .unwrap();
        d_stall.write_all(&[5, 1]).await.unwrap();
        assert!(
            wait_for(Duration::from_secs(1), || d_tracker.active() == 2).await,
            "半握手也必须计入每规则并发配额"
        );
        assert_eq!(d_tracker.available_permits(), 0);

        // 半握手 120ms 超时释放后，第 3 条合法 SOCKS5 连接立即获得许可并成功建连
        let mut d3 = TcpStream::connect(("127.0.0.1", d_port as u16))
            .await
            .unwrap();
        socks5_handshake_only(&mut d3, "ok.test", 80).await;
        tokio::time::timeout(Duration::from_secs(2), d3.read_exact(&mut rep))
            .await
            .expect("半握手超时释放许可后，排队客户端应成功完成握手")
            .expect("d3 应答读取失败");
        assert_eq!(rep[1], 0x00);
        drop(d_stall);

        assert!(h.forwards.stop(&h.app, h.ssh.clone(), "rule-d-cap"));
        assert!(
            wait_for(Duration::from_secs(2), || {
                d_tracker.active() == 0
                    && d_tracker.live_tasks() == 0
                    && d_tracker.available_permits() == 2
            })
            .await
        );
        drop(d1);
        drop(d3);

        h.teardown().await;
    }

    /// 回归：在 `current_thread` 运行时下，`spawn_remote_forward_channel` 在任务首次 poll 前
    /// 即被 `cancel_all()` 取消时，`AutoCloseChannel` 必须在未 poll 的 Drop 路径上发送
    /// `SSH_MSG_CHANNEL_CLOSE`，同时 `live_tasks` 与并发许可全部归零；
    /// 而当 tracker 已关闭或满载拒绝时，不构造 `AutoCloseChannel`（保留调用方原关闭路径）。
    #[tokio::test(flavor = "current_thread")]
    async fn remote_forward_channel_cancelled_before_first_poll_closes_ssh_channel_and_reclaims_counts(
    ) {
        let h = ForwardHarness::new("r-unpolled").await;

        // 1. 获取真实 russh::Channel 并登记到独立 RemoteTarget（指向不可达端口无需实际建连）
        let ch = h
            .ssh
            .direct_tcpip_channel(&h.sid, "ok.test", 8080, "127.0.0.1", 0)
            .await
            .expect("打开测试 SSH 通道");
        let tracker = Arc::new(ConnTracker::new(next_rule_generation(), 2));
        let target = RemoteTarget {
            dest_host: "127.0.0.1".into(),
            dest_port: 1,
            rule_id: "rule-r-unpolled".into(),
            generation: tracker.generation(),
            tracker: tracker.clone(),
        };

        assert!(h.ctrl.closed_channels.lock().unwrap().is_empty());

        // current_thread 下连续调用 spawn 与 cancel_all，不经过任何 .await，
        // 确定性保证被 spawn 的任务在首次 poll 之前就被取消。
        assert!(spawn_remote_forward_channel(&target, ch));
        assert_eq!(tracker.active(), 1);
        assert_eq!(tracker.live_tasks(), 1);
        assert_eq!(tracker.available_permits(), 1);

        tracker.cancel_all();
        assert_eq!(tracker.active(), 0);

        let reclaimed = wait_for(Duration::from_secs(2), || {
            tracker.live_tasks() == 0
                && tracker.available_permits() == 2
                && !h.ctrl.closed_channels.lock().unwrap().is_empty()
        })
        .await;
        assert!(
            reclaimed,
            "未 poll 即取消时必须关闭 SSH 通道并回收计数与许可: live={} permits={} closed={}",
            tracker.live_tasks(),
            tracker.available_permits(),
            h.ctrl.closed_channels.lock().unwrap().len()
        );

        // 2. 已关闭 tracker 拒绝登记时，不构造 AutoCloseChannel（不自行发送 SSH_MSG_CHANNEL_CLOSE），
        //    由调用方（handler.rs）按原路径 session.close(channel_id) 处理。
        let closed_before = h.ctrl.closed_channels.lock().unwrap().len();
        let ch_rejected = h
            .ssh
            .direct_tcpip_channel(&h.sid, "ok.test", 8080, "127.0.0.1", 0)
            .await
            .expect("打开拒绝路径测试 SSH 通道");
        assert!(!spawn_remote_forward_channel(&target, ch_rejected));
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert_eq!(
            h.ctrl.closed_channels.lock().unwrap().len(),
            closed_before,
            "拒绝登记时不得构造 AutoCloseChannel 触发重复关闭"
        );
        assert_eq!(tracker.live_tasks(), 0);
        assert_eq!(tracker.available_permits(), 2);

        h.teardown().await;
    }
}

#[cfg(test)]
#[path = "forward_test.rs"]
mod forward_test;
