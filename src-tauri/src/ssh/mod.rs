// SSH 会话服务(russh 实现):密码/私钥/键盘交互认证、跳板链、shell 数据泵、exec、resize、TOFU 指纹。
//
// 原单文件 ssh.rs 已按职责拆为 ssh/ 目录:
// - mod.rs         SshService 定义与公开门面、pub 类型转发导出;
// - handler.rs     SshHandler、TOFU 指纹确认、连接错误归一、通道拒绝诊断与远端端口转发回调;
// - session.rs     Session / SessionKind / PendingGuard、代次(epoch)与断开回收流程;
// - connect.rs     连接建立、认证、跳板链(JumpHost)、直连隧道与 shell 输出泵;
// - exec.rs        exec / ExecChannel / BoundedOutput、UTF-8 流式安全截断;
// - sftp_pool.rs   SFTP 通道缓存、协商去重与失效清理(先 sessions 后 sftp_sessions 锁序);
// - probe.rs       PingChannel、配额让路、延迟探活与 cwd 探测;
// - tests.rs       lifecycle_tests 内联单测;
// - tests_probe/   session_kind_tests 内联单测(fixtures.rs mock sshd + kind/probe/quota 三组用例)。
mod auth;
mod connect;
mod exec;
mod handler;
mod page;
mod probe;
mod session;
mod sftp_pool;
#[cfg(test)]
mod tests;
#[cfg(test)]
pub(crate) mod tests_probe;

#[cfg(test)]
pub(crate) use exec::{take_utf8, BoundedOutput};
pub use exec::{ExecChannel, ExecEvent};
pub(crate) use handler::post_connect_drop_message;
#[cfg(test)]
pub(crate) use handler::{
    classify_disconnect_reason, connect_err, fp_digest, fp_matches, fp_mismatch_error,
};
pub use handler::{
    AsyncReadWrite, BoxStream, DisconnectInfo, DisconnectSignal, FpMismatch, HandlerError,
    PendingRemoteForwardGuard, PendingRemoteForwards, RemoteForward, RemoteTargets, SshHandler,
    EXEC_TIMEOUT_MSG, OPEN_CHANNEL_TIMEOUT_MSG,
};
pub use page::{PageAuth, PageBinding};
pub(crate) use page::{RevokedPageConn, PAGE_AUTH_REQUIRED_MSG, PAGE_STALE_MSG};
pub use probe::{PingChannel, PING_ECHO_CMD};
#[cfg(test)]
pub(crate) use session::pump_exit_reason;
pub use session::{Session, SessionKind};

use russh::client::Handle;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tokio::sync::Mutex as AsyncMutex;

use crate::session_meta::Endpoint;

use session::{PendingConnection, PendingGuard};

/// 建连总预算(含跳板链:每跳握手+认证+直连,末跳再开 PTY/shell)。
/// 没有它,一条对端只接 TCP 不做握手的连接会把建连 IPC 永久挂住,
/// 后续同一 sessionId 的重连也拿不到结果。
pub const CONNECT_BUDGET: std::time::Duration = std::time::Duration::from_secs(30);
/// 关闭路径等 `handle` 读写锁的上限:关闭要读锁,转发要写锁。转发请求本身另有
/// `FORWARD_REQUEST_TIMEOUT`,这里防的是「某人把锁攥死」。
pub const HANDLE_LOCK_WAIT: std::time::Duration = std::time::Duration::from_secs(15);
/// 建连超时文案(与前端取消区分:它不是用户取消)。
pub const CONNECT_TIMEOUT_MSG: &str = "连接超时";
/// 打开 session 通道等待服务端确认的上限。超时意味着「请求已在途、确认可能迟到」,
/// 必须终止该代 transport(见 exec::open_session_channel)。
pub const OPEN_CHANNEL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);
/// `tcpip_forward` 需要 `&mut Handle`(持写锁),必须有界,否则关闭路径会排在它后面。
pub const FORWARD_REQUEST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);
/// 发完 SSH_MSG_DISCONNECT 后等对方收尾的上限。
pub const TRANSPORT_DISCONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(2);
/// 断开时「优雅收尾(发 DISCONNECT)」的**整段**预算:拿不到 Handle 锁(有转发
/// 请求正持写锁)或对端不回应时不再等,直接落到 fd 强制关闭。
/// 必须明显小于「断开要有界返回」的体感上限,否则一次被占死的写锁就会把断开放慢。
pub const GRACEFUL_CLOSE_BUDGET: std::time::Duration = std::time::Duration::from_millis(250);
/// SFTP 协商总预算(等协商锁 + 开通道 + 子系统 + SFTP 握手)。
pub const SFTP_NEGOTIATE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(20);
/// SFTP 会话 close 的等待上限。
pub const SFTP_CLOSE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(2);
/// `exec_open`(流式通道:开通道 + exec 请求 + stdin + EOF)的默认总预算。
pub const EXEC_OPEN_BUDGET: std::time::Duration = std::time::Duration::from_secs(15);

/// 自建 TCP 的 fd 副本强关器。
///
/// 关闭路径不能只依赖 `russh::client::Handle`:
/// - `tcpip_forward` 需要写锁,别人把写锁攥住时关闭连 `read()` 都拿不到;
/// - `Handle::drop` 什么都不做,`disconnect()` 只是「发一条消息再等」,对端不理就干等。
///
/// `shutdown(Both)` 只作用于 fd:不需要任何锁、不 await,写锁被占死/对端装死时
/// 也能立刻让对端看到连接关闭。这是「断开有界返回且 TCP 归零」唯一可靠的手段。
pub struct TransportKiller {
    socket: std::net::TcpStream,
    killed: std::sync::atomic::AtomicBool,
}

impl TransportKiller {
    /// 把一条已连接的 tokio socket 拆成「连接本体」+「它的 fd 副本」。
    /// 两个 fd 指向同一个 TCP 连接:副本上 shutdown 等于关掉这条连接。
    fn duplicate_of(
        sock: tokio::net::TcpStream,
    ) -> std::io::Result<(tokio::net::TcpStream, TransportKiller)> {
        let std_sock = sock.into_std()?;
        let dup = std_sock.try_clone()?;
        Ok((
            tokio::net::TcpStream::from_std(std_sock)?,
            TransportKiller {
                socket: dup,
                killed: std::sync::atomic::AtomicBool::new(false),
            },
        ))
    }

    /// 同步强关。幂等:重复调用只生效一次。
    pub fn kill(&self) {
        if !self.killed.swap(true, std::sync::atomic::Ordering::SeqCst) {
            let _ = self.socket.shutdown(std::net::Shutdown::Both);
        }
    }
}

impl Drop for TransportKiller {
    fn drop(&mut self) {
        self.kill();
    }
}

/// 建连过程中已建立的跳板/主连接句柄。
///
/// 每个句柄连同它那条自建 TCP 的强关器一起持有:Drop 时先同步 `shutdown` 全部
/// 连接(不等对端、不需要锁),再用**逐跳有界**的 DISCONNECT 收尾。
/// 以前这里是串行无超时 `disconnect()`:`tcpip_forward` 卡住或对端不回应时,
/// 整个 Drop 会一直挂住,连接也就一直活着。
#[derive(Default)]
pub struct SetupHandles(pub Vec<SetupHop>);
pub struct SetupHop {
    handle: Handle<SshHandler>,
    killer: Option<TransportKiller>,
    disconnect_signal: Arc<DisconnectSignal>,
    pending_remote_forwards: PendingRemoteForwards,
}

impl SetupHandles {
    pub fn push(
        &mut self,
        handle: Handle<SshHandler>,
        killer: Option<TransportKiller>,
        disconnect_signal: Arc<DisconnectSignal>,
        pending_remote_forwards: PendingRemoteForwards,
    ) {
        self.0.push(SetupHop {
            handle,
            killer,
            disconnect_signal,
            pending_remote_forwards,
        });
    }

    /// 最近一跳的句柄(在它上面开 direct-tcpip 通道)。
    pub fn last_mut(&mut self) -> &mut Handle<SshHandler> {
        &mut self.0.last_mut().expect("setup 里至少已有一跳").handle
    }

    /// 拆成「主连接句柄、跳板句柄、整条链路的强关器、主连接断连信号、主连接远端转发在途计数」。
    ///
    /// 链路上只有第一跳自建了 TCP socket,其余跳都是它之上的 direct-tcpip 通道,
    /// 因此整条链只有一个强关器;把它交给 Session,断开时才不受句柄锁影响。
    pub fn into_session_parts(
        mut self,
    ) -> (
        Handle<SshHandler>,
        Vec<Handle<SshHandler>>,
        Option<TransportKiller>,
        Arc<DisconnectSignal>,
        PendingRemoteForwards,
    ) {
        let hops = std::mem::take(&mut self.0);
        let mut killer = None;
        let mut last_signal = None;
        let mut last_pending_remote = None;
        let mut handles = Vec::with_capacity(hops.len());
        for hop in hops {
            if killer.is_none() && hop.killer.is_some() {
                killer = hop.killer;
            }
            last_signal = Some(hop.disconnect_signal);
            last_pending_remote = Some(hop.pending_remote_forwards);
            handles.push(hop.handle);
        }
        let main = handles.pop().expect("建连成功后必有主句柄");
        let signal = last_signal.expect("建连成功后必有主连接断连信号");
        let pending_remote = last_pending_remote.expect("建连成功后必有主连接远端转发在途计数");
        (main, handles, killer, signal, pending_remote)
    }
}

impl Drop for SetupHandles {
    fn drop(&mut self) {
        let hops = std::mem::take(&mut self.0);
        if hops.is_empty() {
            return;
        }
        // Drop 不能 await:先同步强关(零锁依赖),再把优雅收尾交给运行时分片 ——
        // 每一跳各有自己的上限,不会因为某一跳不回应而无限挂住。
        for hop in &hops {
            if let Some(killer) = &hop.killer {
                killer.kill();
            }
        }
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        runtime.spawn(async move {
            for hop in hops {
                let _ = tokio::time::timeout(
                    TRANSPORT_DISCONNECT_TIMEOUT,
                    hop.handle
                        .disconnect(russh::Disconnect::ByApplication, "", "en"),
                )
                .await;
            }
        });
    }
}

/// 前端监控焦点状态：记录当前活动终端会话与右侧监控抽屉显隐，供后端监控循环按可见性分级调频。
/// `configured == false` 表示尚未收到前端焦点同步（含纯后端集成测试与旧前端），维持活动态 3s 默认语义。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MonitorFocus {
    pub active_session_id: Option<String>,
    pub drawer_open: bool,
    pub configured: bool,
}

pub struct SshService {
    /// 值为 Arc<Session>:write/resize/exec 等热路径只从表里克隆句柄副本即放锁,
    /// 数据泵持有同代 Arc 做存活判断,均不长期占用这张表。
    pub sessions: AsyncMutex<std::collections::HashMap<String, Arc<Session>>>,
    pub(crate) pending: AsyncMutex<HashMap<String, Arc<PendingConnection>>>,
    /// 按 sessionId 缓存的 SFTP 会话(值含建立该通道时的连接代次)。
    ///
    /// 每次 SFTP 操作都新开一条通道要付"channel_open_session + sftp 子系统协商"
    /// 的往返成本;文件面板的每次列目录/上传/下载都会用到它。
    /// 连接被替换/回收/断开时必须清理,否则残留通道挂在已废弃的 SSH 连接上。
    pub sftp_sessions:
        AsyncMutex<std::collections::HashMap<String, (u64, Arc<russh_sftp::client::SftpSession>)>>,
    /// 按 sessionId 的协商互斥:open_sftp 缓存未命中后先取本会话的锁再协商。
    /// 连接预热(连接成功即后台 open_sftp)与首个 sftp:list 并发未命中时,
    /// 只有持锁者真正协商,其余等锁后直接命中缓存,不会各开一条通道。
    /// 外层 std Mutex 只保护表本身;内层锁跨 await 持有。
    ///
    /// 值是 `(连接代次, 闸门)`:登记**按代次**建立与回收。上一代的慢握手不能把
    /// 新一代排在它后面(换代即换闸门),而回收也不需要「等最后一个持有者」——
    /// 旧实现只在 strong_count==1 时删除,一旦回收时有人正在持锁/排队就永远删不掉,
    /// 登记随唯一 SID 无界积累。
    sftp_open_locks: std::sync::Mutex<HashMap<String, (u64, Arc<AsyncMutex<()>>)>>,
    /// AiLink 轻量延迟探活任务,按 sessionId 一台一条,值里带上登记时的连接代次。
    ///
    /// 与 `AppState::monitors` 同理:JoinHandle 被 drop 只是解绑、不取消,
    /// 自动重连时若直接覆盖,旧循环会继续跑满整轮(15s)才因为 alive=false 退出。
    /// 重连顶替必须先 abort 旧的,再挂新的。
    ///
    /// 代次不能省:旧代际的收尾(reclaim_session / PendingGuard)可能在重连建好
    /// 新代际之后才跑到这里,无条件 remove+abort 会杀掉新代际正在跑的循环。
    pub(crate) latency_probes:
        std::sync::Mutex<HashMap<String, (u64, tauri::async_runtime::JoinHandle<()>)>>,
    /// 主文档绑定:已验签 AI 建连的弱引用登记(视图实例 + 代次),供文档租约
    /// 失效回调同步撤销在途令牌 / 已发布会话(强关 TCP),不依赖异步锁。
    pub(in crate::ssh) page_bindings: std::sync::Mutex<page::PageRegistry>,
    /// 前端监控可见性焦点与唤醒通知（分级调频与切标签即时补采）。
    monitor_focus: std::sync::Mutex<MonitorFocus>,
    monitor_focus_notify: Arc<tokio::sync::Notify>,
    /// 建连总预算(毫秒)。生产固定 [`CONNECT_BUDGET`];单测可调小以便观察超时收口。
    connect_budget_ms: AtomicU64,
    /// 开通道确认总超时(毫秒)。生产固定 [`OPEN_CHANNEL_TIMEOUT`];单测可调小观察强关。
    open_channel_timeout_ms: AtomicU64,
    pub store: Arc<crate::config::Store>,
    pub remote_targets: RemoteTargets,
}

impl SshService {
    pub fn new(store: Arc<crate::config::Store>, remote_targets: RemoteTargets) -> Self {
        SshService {
            sessions: AsyncMutex::new(std::collections::HashMap::new()),
            pending: AsyncMutex::new(HashMap::new()),
            sftp_sessions: AsyncMutex::new(std::collections::HashMap::new()),
            sftp_open_locks: std::sync::Mutex::new(HashMap::new()),
            latency_probes: std::sync::Mutex::new(HashMap::new()),
            page_bindings: std::sync::Mutex::new(page::PageRegistry::default()),
            monitor_focus: std::sync::Mutex::new(MonitorFocus::default()),
            monitor_focus_notify: Arc::new(tokio::sync::Notify::new()),
            connect_budget_ms: AtomicU64::new(CONNECT_BUDGET.as_millis() as u64),
            open_channel_timeout_ms: AtomicU64::new(OPEN_CHANNEL_TIMEOUT.as_millis() as u64),
            store,
            remote_targets,
        }
    }

    pub fn clone_shared(&self) -> Arc<Self> {
        Arc::new(SshService {
            sessions: AsyncMutex::new(std::collections::HashMap::new()),
            pending: AsyncMutex::new(HashMap::new()),
            sftp_sessions: AsyncMutex::new(std::collections::HashMap::new()),
            sftp_open_locks: std::sync::Mutex::new(HashMap::new()),
            latency_probes: std::sync::Mutex::new(HashMap::new()),
            page_bindings: std::sync::Mutex::new(page::PageRegistry::default()),
            monitor_focus: std::sync::Mutex::new(MonitorFocus::default()),
            monitor_focus_notify: Arc::new(tokio::sync::Notify::new()),
            connect_budget_ms: AtomicU64::new(CONNECT_BUDGET.as_millis() as u64),
            open_channel_timeout_ms: AtomicU64::new(OPEN_CHANNEL_TIMEOUT.as_millis() as u64),
            store: self.store.clone(),
            remote_targets: self.remote_targets.clone(),
        })
    }

    /// 文件面板/传输任务使用的端点描述:代次 + 展示名 + 主机摘要。
    pub async fn session_endpoint(&self, session_id: &str) -> Option<Endpoint> {
        let sessions = self.sessions.lock().await;
        let s = sessions.get(session_id)?;
        if !s.alive.load(Ordering::Relaxed) {
            return None;
        }
        Some(Endpoint {
            session_id: session_id.to_string(),
            epoch: s.epoch,
            label: crate::session_meta::label_of(&s.host),
            summary: crate::session_meta::host_summary_of(&s.host),
        })
    }

    /// 已连接会话的主机摘要(user@host:port),清理台账按它配对。
    pub async fn session_summary(&self, session_id: &str) -> Option<String> {
        let sessions = self.sessions.lock().await;
        sessions
            .get(session_id)
            .filter(|s| s.alive.load(Ordering::Relaxed))
            .map(|s| crate::session_meta::host_summary_of(&s.host))
    }

    /// 同主机 SSH 隧道的默认 SSH 端口（目标主机自身监听 22）。
    pub const SAME_HOST_SSH_PORT: u16 = 22;

    /// 经目标主机自身 SSH（默认 22 端口）建立到其本机 `dest_port` 的
    /// `direct_tcpip` 加密隧道。
    ///
    /// 用于 VNC 勾选 `vncSshTunnel` 但未配跳板机的场景（RFB 协议无传输层加密）：
    /// 用同一主机凭据完成 SSH 认证后直连 `127.0.0.1:dest_port`；SSH 不可达或
    /// 认证失败直接返回错误，绝不降级明文 TCP。
    pub async fn open_same_host_tunnel(
        &self,
        host_full: &Value,
        dest_port: u16,
    ) -> Result<(BoxStream, SetupHandles), String> {
        self.open_same_host_tunnel_on(host_full, dest_port, Self::SAME_HOST_SSH_PORT)
            .await
    }

    /// 同 [`open_same_host_tunnel`](Self::open_same_host_tunnel)，可指定 SSH 端口
    ///（单测注入 mock sshd 端口；生产一律走 22）。
    pub async fn open_same_host_tunnel_on(
        &self,
        host_full: &Value,
        dest_port: u16,
        ssh_port: u16,
    ) -> Result<(BoxStream, SetupHandles), String> {
        let host_addr = host_full["host"].as_str().unwrap_or("").trim();
        if host_addr.is_empty() {
            return Err("未配置目标主机地址".into());
        }
        // connect_one 以 host["port"] 作为 SSH 端口；这里不能改原主机配置里的
        // VNC 端口，构造一份只替换端口的副本。
        let mut ssh_host = host_full.clone();
        ssh_host["port"] = json!(ssh_port);
        let (handle, killer, signal, pending_remote) = self
            .connect_one(self.store.clone(), &ssh_host, None)
            .await
            .map_err(|e| format!("同主机 SSH 隧道 {}:{} 失败: {}", host_addr, ssh_port, e))?;
        let mut setup = SetupHandles::default();
        setup.push(handle, killer, signal, pending_remote);
        let ch = setup
            .last_mut()
            .channel_open_direct_tcpip("127.0.0.1", u32::from(dest_port), "127.0.0.1", 0)
            .await
            .map_err(|e| format!("同主机 SSH 隧道建立直连失败: {}", e))?;
        Ok((Box::new(ch.into_stream()), setup))
    }

    pub(super) fn open_channel_timeout(&self) -> std::time::Duration {
        std::time::Duration::from_millis(self.open_channel_timeout_ms.load(Ordering::Relaxed))
    }

    #[cfg(test)]
    pub(crate) fn set_open_channel_timeout_for_test(&self, timeout: std::time::Duration) {
        self.open_channel_timeout_ms
            .store(timeout.as_millis() as u64, Ordering::Relaxed);
    }

    pub fn set_monitor_focus(&self, active_session_id: Option<String>, drawer_open: bool) {
        let active_session_id = active_session_id.filter(|s| !s.trim().is_empty());
        let changed = {
            let mut focus = self.monitor_focus.lock().unwrap_or_else(|e| e.into_inner());
            let next = MonitorFocus {
                active_session_id,
                drawer_open,
                configured: true,
            };
            if *focus == next {
                false
            } else {
                *focus = next;
                true
            }
        };
        if changed {
            self.monitor_focus_notify.notify_waiters();
        }
    }

    pub fn monitor_focus(&self) -> MonitorFocus {
        self.monitor_focus
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn monitor_focus_notify(&self) -> Arc<tokio::sync::Notify> {
        Arc::clone(&self.monitor_focus_notify)
    }

    pub async fn session_host_id(&self, session_id: &str) -> Option<String> {
        let sessions = self.sessions.lock().await;
        sessions
            .get(session_id)
            .map(|s| s.host["id"].as_str().unwrap_or("").to_string())
    }
}

// 建连入口(门面)与页面绑定登记:具体握手/发布点在 `connect` 模块。
impl SshService {
    /// 连接(支持跳板链 host.jumpIds):返回跳板连接数。
    ///
    /// 终端与批量任务走这里(不绑定主文档租约);AI 链接必须走
    /// [`Self::connect_verified`] 携带当前主文档凭据。
    pub async fn connect<R: tauri::Runtime>(
        self: &Arc<Self>,
        app: tauri::AppHandle<R>,
        host_full: Value,
        session_id: String,
    ) -> Result<usize, String> {
        self.connect_inner(app, host_full, None, session_id, None, None)
            .await
    }

    /// 使用调用方已按需读取并核验过的有序跳板配置建连（批量执行使用），
    /// 避免建连阶段再次从 `Store` 读取跳板配置导致跳板链 TOCTOU 漂移。
    pub async fn connect_with_jumps<R: tauri::Runtime>(
        self: &Arc<Self>,
        app: tauri::AppHandle<R>,
        host_full: Value,
        resolved_jumps: Vec<Value>,
        session_id: String,
    ) -> Result<usize, String> {
        self.connect_inner(app, host_full, Some(resolved_jumps), session_id, None, None)
            .await
    }

    /// 在已验签的主文档租约下建连(AiLink):首个 await 前登记 pending 与页面
    /// 绑定,换代失效回调同步撤销;发布点在会话表锁的同一临界区内复验租约。
    pub async fn connect_verified<R: tauri::Runtime>(
        self: &Arc<Self>,
        app: tauri::AppHandle<R>,
        host_full: Value,
        session_id: String,
        auth: PageAuth,
        lifecycle: Option<Arc<crate::state::CancelToken>>,
    ) -> Result<usize, String> {
        if SessionKind::from_session_id(&session_id) != SessionKind::AiLink {
            return Err("只有 AI 临时会话需要主文档租约".to_string());
        }
        self.connect_inner(app, host_full, None, session_id, Some(auth), lifecycle)
            .await
    }

    async fn connect_inner<R: tauri::Runtime>(
        self: &Arc<Self>,
        app: tauri::AppHandle<R>,
        host_full: Value,
        resolved_jumps: Option<Vec<Value>>,
        session_id: String,
        page: Option<PageAuth>,
        lifecycle: Option<Arc<crate::state::CancelToken>>,
    ) -> Result<usize, String> {
        // 类型在建连之前定死:后续所有分流(PTY/shell、断连监控、转发)都以它为准。
        let kind = SessionKind::from_session_id(&session_id);
        let binding = page.as_ref().map(PageAuth::binding);
        // 入口复验(首个 await 前):页面已换代立即拒绝,不登记任何令牌/连接。
        if let Some(auth) = &page {
            if auth.check_current().is_err() {
                return Err(PAGE_STALE_MSG.to_string());
            }
        }
        let token = Arc::new(PendingConnection::new(binding, lifecycle));
        {
            let mut pending = self.pending.lock().await;
            if let Some(previous) = pending.insert(session_id.clone(), token.clone()) {
                previous.cancel();
            }
        }
        // 首次登记与租约换代同一同步临界区:换代回调要么看到本令牌并取消,要么
        // 这里的 with_current 已失败(此时撤掉刚登记的 pending,零残留)。
        let registration = match (&page, binding) {
            (Some(auth), Some(binding)) => {
                match auth
                    .with_current(|_| self.register_page_connect(binding, &session_id, &token))
                {
                    Ok(id) => Some(id),
                    Err(_) => {
                        let mut pending = self.pending.lock().await;
                        if pending
                            .get(&session_id)
                            .is_some_and(|current| Arc::ptr_eq(current, &token))
                        {
                            pending.remove(&session_id);
                        }
                        drop(pending);
                        return Err(PAGE_STALE_MSG.to_string());
                    }
                }
            }
            _ => None,
        };
        let mut pending_guard = PendingGuard {
            service: Arc::downgrade(self),
            session_id: session_id.clone(),
            token: token.clone(),
            completed: false,
        };
        // 建连总预算:对端只接 TCP 不做握手 / 跳板链某一跳不返回时,必须有界收口。
        // 超时直接返回,由 PendingGuard 的 Drop 回收已建立的跳板与主连接句柄。
        let budget =
            std::time::Duration::from_millis(self.connect_budget_ms.load(Ordering::Relaxed));
        let outcome = tokio::select! {
            biased;
            _ = token.cancellation() => Ok(Err("连接已取消".to_string())),
            result = tokio::time::timeout(
                budget,
                self.connect_pending(
                    app,
                    host_full,
                    resolved_jumps,
                    session_id.clone(),
                    token.clone(),
                    kind,
                    page.as_ref(),
                    registration,
                ),
            ) => result.map_err(|_| ()),
        };
        let result = match outcome {
            Ok(result) => result,
            Err(()) => return Err(CONNECT_TIMEOUT_MSG.to_string()),
        };
        let mut pending = self.pending.lock().await;
        if pending
            .get(&session_id)
            .map(|current| Arc::ptr_eq(current, &token))
            .unwrap_or(false)
        {
            pending.remove(&session_id);
        }
        pending_guard.completed = true;
        result
    }

    /// 只读脱敏诊断快照：仅聚合会话类型计数、待建连/SFTP 缓存/探活数量与各会话匿名写队列峰值，
    /// 绝不导出 sessionId、主机地址、用户名、凭据或命令文本。
    pub async fn diagnostics_snapshot(&self) -> Value {
        self.diagnostics_snapshot_with_timeout(std::time::Duration::from_millis(150))
            .await
    }

    pub(crate) async fn diagnostics_snapshot_with_timeout(
        &self,
        lock_timeout: std::time::Duration,
    ) -> Value {
        const MAX_PER_SESSION: usize = 64;
        let mut partial = false;
        let (
            ssh_total,
            ssh_terminal,
            ssh_ailink,
            ssh_batch,
            total_queued_bytes,
            max_queued_bytes,
            max_peak_bytes,
            per_session,
            truncated,
        ) = match tokio::time::timeout(lock_timeout, self.sessions.lock()).await {
            Ok(sessions) => {
                let mut ssh_terminal = 0usize;
                let mut ssh_ailink = 0usize;
                let mut ssh_batch = 0usize;
                let mut total_queued = 0usize;
                let mut max_queued = 0usize;
                let mut max_peak = 0usize;
                let mut items: Vec<(&'static str, bool, bool, usize, usize, usize)> =
                    Vec::with_capacity(sessions.len());
                for s in sessions.values() {
                    let kind_str = match s.kind {
                        SessionKind::Terminal => {
                            ssh_terminal += 1;
                            "terminal"
                        }
                        SessionKind::AiLink => {
                            ssh_ailink += 1;
                            "ailink"
                        }
                        SessionKind::Batch => {
                            ssh_batch += 1;
                            "batch"
                        }
                    };
                    let queued = s.writer.queued_bytes();
                    let peak = s.writer.peak_bytes();
                    let max_b = s.writer.max_bytes();
                    total_queued = total_queued.saturating_add(queued);
                    max_queued = max_queued.max(queued);
                    max_peak = max_peak.max(peak);
                    items.push((
                        kind_str,
                        s.alive.load(Ordering::Acquire),
                        s.read_only.load(Ordering::Acquire),
                        queued,
                        peak,
                        max_b,
                    ));
                }
                let ssh_total = sessions.len();
                drop(sessions);
                items.sort_by(|a, b| {
                    b.4.cmp(&a.4)
                        .then_with(|| b.3.cmp(&a.3))
                        .then_with(|| a.0.cmp(b.0))
                });
                let truncated = items.len() > MAX_PER_SESSION;
                items.truncate(MAX_PER_SESSION);
                let per_session: Vec<Value> = items
                    .into_iter()
                    .map(
                        |(kind, alive, read_only, queued_bytes, peak_bytes, max_bytes)| {
                            json!({
                                "kind": kind,
                                "alive": alive,
                                "readOnly": read_only,
                                "queuedBytes": queued_bytes,
                                "peakBytes": peak_bytes,
                                "maxBytes": max_bytes,
                            })
                        },
                    )
                    .collect();
                (
                    ssh_total,
                    ssh_terminal,
                    ssh_ailink,
                    ssh_batch,
                    total_queued,
                    max_queued,
                    max_peak,
                    per_session,
                    truncated,
                )
            }
            Err(_) => {
                partial = true;
                (0, 0, 0, 0, 0, 0, 0, Vec::new(), false)
            }
        };
        let ssh_pending = match tokio::time::timeout(lock_timeout, self.pending.lock()).await {
            Ok(guard) => guard.len(),
            Err(_) => {
                partial = true;
                0
            }
        };
        let sftp_cached = match tokio::time::timeout(lock_timeout, self.sftp_sessions.lock()).await
        {
            Ok(guard) => guard.len(),
            Err(_) => {
                partial = true;
                0
            }
        };
        let latency_probes_active = self
            .latency_probes
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .len();
        json!({
            "sshTotal": ssh_total,
            "sshTerminal": ssh_terminal,
            "sshAiLink": ssh_ailink,
            "sshBatch": ssh_batch,
            "sshPending": ssh_pending,
            "sftpCached": sftp_cached,
            "latencyProbesActive": latency_probes_active,
            "writeBacklog": {
                "sessionCount": ssh_total,
                "totalQueuedBytes": total_queued_bytes,
                "maxQueuedBytes": max_queued_bytes,
                "maxPeakBytes": max_peak_bytes,
                "truncated": truncated,
                "partial": partial,
                "perSession": per_session,
            }
        })
    }
}
