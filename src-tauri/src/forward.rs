// 端口转发:本地(L)/远程(R)/动态 SOCKS5(D)
mod socks5;
mod tracker;

pub use socks5::DEFAULT_SOCKS5_HANDSHAKE_TIMEOUT;
use socks5::{socks5_error_reply_code, socks5_read_connect_request, write_socks5_reply};
pub(crate) use tracker::ConnTracker;

use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::Notify;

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
    pub task: Option<tokio::task::JoinHandle<()>>,
    pub remote_forward: Option<crate::ssh::RemoteForward>,
}

fn entry_is_running(entry: &RunningEntry) -> bool {
    // Remote forwarding is registered on the SSH channel, not a local accept loop.
    entry.kind == 'R' || entry.task.as_ref().is_some_and(|t| !t.is_finished())
}

fn entry_runtime_state(entry: &RunningEntry) -> Value {
    json!({
        "running": entry_is_running(entry), "bindHost": entry.bind_host,
        "port": entry.bound_port, "type": entry.kind.to_string(),
        "sessionId": entry.session_id,
    })
}

struct DrainingTracker {
    session_id: Option<String>,
    tracker: Arc<ConnTracker>,
}

struct StopPlan {
    rule_id: String,
    stopped: bool,
    bound_port: Option<u32>,
    stopped_gen: Option<u64>,
    drain_targets: Vec<Arc<ConnTracker>>,
}

pub struct ForwardService {
    pub running: Mutex<HashMap<String, RunningEntry>>,
    pub remote_targets: crate::ssh::RemoteTargets, // "bindHost:port" -> RemoteTarget
    /// ruleId -> 该规则当前代次的连接跟踪器与并发限流器；与 `running` 同锁线性化。
    conns: Mutex<HashMap<String, Arc<ConnTracker>>>,
    /// ruleId -> 正在异步排空首次 poll 的历史代次跟踪器；保证并发 `stop_async`/`forwards:delete`
    /// 与会话级清理都能发现并等待在途首次 poll 退出后才应答。
    draining_conns: Mutex<HashMap<String, Vec<DrainingTracker>>>,
    /// ruleId -> 最近一次启动登记的代次号，用于阻止旧代异步排空完成后误发过期的 `running: false` 事件。
    latest_gen: Mutex<HashMap<String, u64>>,
    /// 序列化“代次登记 + `running: true` 发布”与“停止核验 + `running: false` 发布”，
    /// 杜绝 `should_emit_stopped` 放锁与 `emit_state` 之间插入新代启动导致事件乱序 `[true, false]`；
    /// 锁序严格保持 `state_publish -> running -> latest_gen`，且绝不持 `running` 锁触发 `app.emit`。
    state_publish: Mutex<()>,
    #[cfg(test)]
    before_emit_stopped_hook: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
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
            draining_conns: Mutex::new(HashMap::new()),
            latest_gen: Mutex::new(HashMap::new()),
            state_publish: Mutex::new(()),
            #[cfg(test)]
            before_emit_stopped_hook: Mutex::new(None),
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

    /// 本地(L)/动态(D)共用的监听绑定、取消/重复复核与登记逻辑。
    #[allow(clippy::too_many_arguments)]
    async fn start_local_listener<R, F, Fut, B>(
        &self,
        app: &tauri::AppHandle<R>,
        rule_id: &str,
        session_id: String,
        kind: char,
        bind_host: &str,
        bind_port: u32,
        bind_err_prefix: &str,
        cancel: &CancelWaiter,
        still_valid: &B,
        on_accept: F,
    ) -> Result<u32, String>
    where
        R: tauri::Runtime,
        B: Fn() -> bool,
        F: Fn(tokio::net::TcpStream) -> Fut + Send + Sync + 'static,
        Fut: std::future::Future<Output = ()> + Send + 'static,
    {
        let listener = TcpListener::bind((bind_host, bind_port as u16))
            .await
            .map_err(|e| format!("{bind_err_prefix}: {e}"))?;
        let bound_addr = listener.local_addr().map_err(|e| e.to_string())?;
        let bound_port = bound_addr.port() as u32;
        let actual_bind_host = bound_addr.ip().to_string();
        let _pub_guard = self.state_publish.lock().unwrap_or_else(|e| e.into_inner());
        let mut running = self.running.lock().unwrap_or_else(|e| e.into_inner());
        if cancel.is_done() || !still_valid() {
            drop(running);
            drop(listener);
            return Err("转发规则已删除或已停止".into());
        }
        if running.get(rule_id).is_some_and(entry_is_running) {
            drop(running);
            drop(listener);
            return Err("规则已在运行".into());
        }
        let generation = next_rule_generation();
        let tracker = Arc::new(ConnTracker::new(generation, self.max_conns_per_rule()));
        let task = spawn_accept_loop(listener, tracker.clone(), on_accept);
        self.conns
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(rule_id.to_string(), tracker);
        self.latest_gen
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(rule_id.to_string(), generation);
        running.insert(
            rule_id.to_string(),
            RunningEntry {
                session_id,
                kind,
                bind_host: actual_bind_host,
                bound_port,
                task: Some(task),
                remote_forward: None,
            },
        );
        drop(running);
        self.emit_runtime_state(app, rule_id);
        drop(_pub_guard);
        Ok(bound_port)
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
        let bind_host = rule["bindHost"].as_str().unwrap_or("127.0.0.1").to_string();
        let parse_port = |field: &str, allow_zero: bool, label: &str| -> Result<u32, String> {
            match rule.get(field) {
                None | Some(Value::Null) if allow_zero => Ok(0),
                Some(v) => {
                    let Some(p) = v.as_i64() else {
                        return Err(format!("无效的{label}: {v}"));
                    };
                    let min = if allow_zero { 0 } else { 1 };
                    if !(min..=65535).contains(&p) {
                        return Err(format!("无效的{label}: {p}"));
                    }
                    Ok(p as u32)
                }
                _ => Err(format!("缺少有效的{label}")),
            }
        };
        let bind_port = parse_port("bindPort", true, "绑定端口")?;
        let dest_port_checked = if kind == "L" || kind == "R" {
            Some(parse_port("destPort", false, "目标端口")?)
        } else {
            None
        };
        let session_id = match rule["hostId"].as_str() {
            Some(hid) => ssh.find_by_host(hid).await,
            None => None,
        }
        .ok_or("该主机会话未连接,无法建立转发")?;
        if cancel.is_done() || !still_valid() {
            return Err("转发规则已删除或已停止".into());
        }

        match kind.as_str() {
            "L" => {
                let dest_host = rule["destHost"].as_str().unwrap_or("").to_string();
                let dest_port = dest_port_checked.unwrap_or(0);
                let sid = session_id.clone();
                let ssh = ssh.clone();
                self.start_local_listener(
                    &app,
                    &rule_id,
                    session_id,
                    'L',
                    &bind_host,
                    bind_port,
                    "本地监听失败",
                    &cancel,
                    &still_valid,
                    move |sock| {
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
                    },
                )
                .await
            }
            "D" => {
                let ssh2 = ssh.clone();
                let sid = session_id.clone();
                let handshake_timeout = self.socks5_handshake_timeout();
                self.start_local_listener(
                    &app,
                    &rule_id,
                    session_id,
                    'D',
                    &bind_host,
                    bind_port,
                    "SOCKS 监听失败",
                    &cancel,
                    &still_valid,
                    move |mut sock| {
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
                    },
                )
                .await
            }
            "R" => {
                let dest_host = rule["destHost"].as_str().unwrap_or("").to_string();
                let dest_port = dest_port_checked.unwrap_or(0);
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
                let _pub_guard = self.state_publish.lock().unwrap_or_else(|e| e.into_inner());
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
                        self.latest_gen
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .insert(rule_id.clone(), generation);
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
                                task: None,
                                remote_forward: Some(remote_forward),
                            },
                        );
                        None
                    }
                };
                if let Some((reason, rf)) = reject_reason {
                    drop(_pub_guard);
                    rf.cancel().await;
                    return Err(reason.into());
                }
                drop(_pending_remote_guard);
                self.emit_runtime_state(&app, &rule_id);
                drop(_pub_guard);
                Ok(bound_port)
            }
            other => Err(format!("未知转发类型: {}", other)),
        }
    }

    fn stop_one_locked(
        &self,
        running: &mut HashMap<String, RunningEntry>,
        rule_id: &str,
    ) -> (
        StopPlan,
        Option<RunningEntry>,
        Option<Arc<ConnTracker>>,
        Option<(u64, Arc<CancelWaiter>)>,
    ) {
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
        let conns = self
            .conns
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(rule_id);
        let stopped_gen = conns.as_ref().map(|t| t.generation());
        let drain_targets = {
            let mut draining = self
                .draining_conns
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let list = draining.entry(rule_id.to_string()).or_default();
            list.retain(|d| !d.tracker.is_closed() || d.tracker.has_in_flight_first_polls());
            if let Some(ref tracker) = conns {
                list.push(DrainingTracker {
                    session_id: entry.as_ref().map(|e| e.session_id.clone()),
                    tracker: tracker.clone(),
                });
            }
            let targets: Vec<Arc<ConnTracker>> = list.iter().map(|d| d.tracker.clone()).collect();
            if list.is_empty() {
                draining.remove(rule_id);
            }
            targets
        };
        let cancel_meta = if let Some(ref e) = entry {
            if e.kind == 'R' {
                let key = format!("{}:{}", e.bind_host, e.bound_port);
                let mut targets = self
                    .remote_targets
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                let matches = targets.get(&key).is_some_and(|t| {
                    t.rule_id == rule_id && stopped_gen.map_or(true, |g| t.generation == g)
                });
                if matches {
                    targets.remove(&key);
                }
                drop(targets);
                if e.remote_forward.is_some() {
                    let gen = stopped_gen.unwrap_or_else(next_rule_generation);
                    let waiter = Arc::new(CancelWaiter::default());
                    self.pending_remote_cancels
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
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
        let plan = StopPlan {
            rule_id: rule_id.to_string(),
            stopped: entry.is_some(),
            bound_port: entry.as_ref().map(|e| e.bound_port),
            stopped_gen,
            drain_targets,
        };
        (plan, entry, conns, cancel_meta)
    }

    fn cancel_stopped_entry(
        &self,
        entry: Option<RunningEntry>,
        conns: Option<Arc<ConnTracker>>,
        cancel_meta: Option<(u64, Arc<CancelWaiter>)>,
    ) {
        let finish_remote_cancel =
            |pending_cancels: &Mutex<Vec<PendingRemoteCancel>>,
             meta: Option<(u64, Arc<CancelWaiter>)>| {
                if let Some((gen, waiter)) = meta {
                    waiter.mark_done();
                    pending_cancels
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .retain(|p| p.generation != gen);
                }
            };
        match entry {
            Some(e) => {
                // 先停监听循环，再置 closed 并取消既有连接：abort 后循环若仍抢到
                // spawn_tracked，也会落入本次 cancel_all 的 drain 被一并终止。
                if let Some(task) = e.task {
                    task.abort();
                }
                if let Some(ref conns) = conns {
                    conns.cancel_all();
                }
                if e.kind == 'R' {
                    if let (Some(remote_forward), Ok(rt)) =
                        (e.remote_forward, tokio::runtime::Handle::try_current())
                    {
                        let pending_cancels = self.pending_remote_cancels.clone();
                        rt.spawn(async move {
                            remote_forward.cancel().await;
                            finish_remote_cancel(&pending_cancels, cancel_meta);
                        });
                    } else {
                        finish_remote_cancel(&self.pending_remote_cancels, cancel_meta);
                    }
                }
            }
            None => {
                if let Some(ref conns) = conns {
                    conns.cancel_all();
                }
            }
        }
    }

    fn prune_drained(&self, rule_id: &str) {
        let mut draining = self
            .draining_conns
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(list) = draining.get_mut(rule_id) {
            list.retain(|d| !d.tracker.is_closed() || d.tracker.has_in_flight_first_polls());
            if list.is_empty() {
                draining.remove(rule_id);
            }
        }
    }

    fn should_emit_stopped(&self, rule_id: &str, stopped_gen: Option<u64>) -> bool {
        let running = self.running.lock().unwrap_or_else(|e| e.into_inner());
        if running.contains_key(rule_id) {
            return false;
        }
        match stopped_gen {
            Some(gen) => self
                .latest_gen
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(rule_id)
                .copied()
                .is_none_or(|latest| latest == gen),
            None => true,
        }
    }

    #[cfg(test)]
    fn set_before_emit_stopped_hook<F>(&self, hook: F)
    where
        F: Fn() + Send + Sync + 'static,
    {
        *self
            .before_emit_stopped_hook
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(Arc::new(hook));
    }

    fn emit_stopped_if_current<R: tauri::Runtime>(
        &self,
        app: &tauri::AppHandle<R>,
        rule_id: &str,
        bound_port: u32,
        stopped_gen: Option<u64>,
    ) {
        let _pub_guard = self.state_publish.lock().unwrap_or_else(|e| e.into_inner());
        if !self.should_emit_stopped(rule_id, stopped_gen) {
            return;
        }
        #[cfg(test)]
        {
            let hook = self
                .before_emit_stopped_hook
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone();
            if let Some(hook) = hook {
                hook();
            }
        }
        emit_state(app, rule_id, false, bound_port);
    }

    fn stop_inner(&self, rule_id: &str) -> StopPlan {
        let (plan, entry, conns, cancel_meta) = {
            let mut running = self.running.lock().unwrap_or_else(|e| e.into_inner());
            self.stop_one_locked(&mut running, rule_id)
        };
        self.cancel_stopped_entry(entry, conns, cancel_meta);
        plan
    }

    pub fn stop<R: tauri::Runtime>(
        &self,
        app: &tauri::AppHandle<R>,
        _ssh: Arc<crate::ssh::SshService>,
        rule_id: &str,
    ) -> bool {
        let plan = self.stop_inner(rule_id);
        self.prune_drained(rule_id);
        if let Some(port) = plan.bound_port {
            self.emit_stopped_if_current(app, rule_id, port, plan.stopped_gen);
        }
        plan.stopped
    }

    /// 异步停止转发并在应答前等待所有已放行的首次 poll 排空（无阻塞 Tokio worker 线程），
    /// 保证 `forward:stop` / `forwards:delete` 返回后不再有新连接发起；
    /// 重叠调用同样可见并等待在途排空，且状态发布与新代次登记受 `state_publish` 串行化，
    /// 彻底杜绝旧代排空结束后在检查与发事件间隙向新代补发 `running: false`。
    pub async fn stop_async<R: tauri::Runtime>(
        &self,
        app: &tauri::AppHandle<R>,
        _ssh: Arc<crate::ssh::SshService>,
        rule_id: &str,
    ) -> bool {
        let plan = self.stop_inner(rule_id);
        for tracker in &plan.drain_targets {
            tracker.wait_first_polls_drained().await;
        }
        self.prune_drained(rule_id);
        if let Some(port) = plan.bound_port {
            self.emit_stopped_if_current(app, rule_id, port, plan.stopped_gen);
        }
        plan.stopped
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

    /// 原子捕获并取消属于 `session_id` 的全部转发代次后再统一等待首次 poll 排空，
    /// 杜绝等待首条规则排空期间另一条规则在其他会话上重启后被旧清理按 rule_id 误杀。
    pub async fn stop_by_session_async<R: tauri::Runtime>(
        &self,
        app: &tauri::AppHandle<R>,
        _ssh: Arc<crate::ssh::SshService>,
        session_id: &str,
    ) {
        let (captured, extra_drains) = {
            let mut running = self.running.lock().unwrap_or_else(|e| e.into_inner());
            let ids: Vec<String> = running
                .iter()
                .filter(|(_, e)| e.session_id == session_id)
                .map(|(k, _)| k.clone())
                .collect();
            let mut captured = Vec::with_capacity(ids.len());
            for id in ids {
                captured.push(self.stop_one_locked(&mut running, &id));
            }
            let extra_drains: Vec<(String, Arc<ConnTracker>)> = {
                let mut draining = self
                    .draining_conns
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                let mut out = Vec::new();
                draining.retain(|rule_id, list| {
                    list.retain(|d| {
                        !d.tracker.is_closed() || d.tracker.has_in_flight_first_polls()
                    });
                    for d in list.iter() {
                        if d.session_id.as_deref() == Some(session_id) {
                            out.push((rule_id.clone(), d.tracker.clone()));
                        }
                    }
                    !list.is_empty()
                });
                out
            };
            (captured, extra_drains)
        };
        let mut plans = Vec::with_capacity(captured.len());
        for (plan, entry, conns, cancel_meta) in captured {
            self.cancel_stopped_entry(entry, conns, cancel_meta);
            plans.push(plan);
        }
        for plan in &plans {
            for tracker in &plan.drain_targets {
                tracker.wait_first_polls_drained().await;
            }
        }
        for (_, tracker) in &extra_drains {
            tracker.wait_first_polls_drained().await;
        }
        for plan in &plans {
            self.prune_drained(&plan.rule_id);
            if let Some(port) = plan.bound_port {
                self.emit_stopped_if_current(app, &plan.rule_id, port, plan.stopped_gen);
            }
        }
        for (rule_id, _) in &extra_drains {
            self.prune_drained(rule_id);
        }
    }
}

#[cfg(test)]
#[path = "forward_test.rs"]
mod forward_test;
