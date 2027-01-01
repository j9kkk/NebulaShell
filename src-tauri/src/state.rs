//! 后端共享状态底座：`AppState`、连接生命周期原语、会话日志记录桥接与 AI 工具取消表。
//!
//! 依赖方向单向：`commands` / `ssh` / `ai_tools` / `updater` → `state`；
//! 本模块不反向依赖 IPC 分发（`commands`）。

use crate::config::Store;
use crate::forward::ForwardService;
use crate::session_log::LogEntry;
use crate::ssh::SshService;
use serde_json::json;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::Manager;

/// 零轮询取消令牌：保留原子读接口供热路径同步检查，同时以 `watch::Sender<bool>`
/// 广播唤醒所有并发等待者（消除 50ms 轮询睡眠，先取消后等待也不会丢唤醒）。
#[derive(Debug)]
pub struct CancelToken {
    cancelled: AtomicBool,
    notify: tokio::sync::watch::Sender<bool>,
}

impl Default for CancelToken {
    fn default() -> Self {
        let (notify, _) = tokio::sync::watch::channel(false);
        Self {
            cancelled: AtomicBool::new(false),
            notify,
        }
    }
}

impl CancelToken {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    pub(crate) fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        self.notify.send_replace(true);
    }

    pub(crate) fn load(&self, order: Ordering) -> bool {
        self.cancelled.load(order)
    }

    pub(crate) fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }

    pub(crate) fn flag(&self) -> &AtomicBool {
        &self.cancelled
    }

    #[cfg(test)]
    pub(crate) fn watch_value(&self) -> bool {
        *self.notify.subscribe().borrow()
    }

    pub(crate) async fn cancelled(&self) {
        let mut rx = self.notify.subscribe();
        if self.is_cancelled() || *rx.borrow_and_update() {
            return;
        }
        while rx.changed().await.is_ok() {
            if self.is_cancelled() || *rx.borrow_and_update() {
                return;
            }
        }
    }
}

/// Command-side setup must be serialized with disconnect, not just SSH publication.
/// Weak entries keep closed session IDs from accumulating in the lifecycle registry.
#[derive(Default)]
pub(crate) struct ConnectionLifecycle {
    current: Mutex<Option<Arc<CancelToken>>>,
    pub(crate) activation: tokio::sync::Mutex<()>,
}

impl ConnectionLifecycle {
    pub(crate) fn begin(&self) -> Arc<CancelToken> {
        let token = Arc::new(CancelToken::new());
        if let Some(previous) = self
            .current
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .replace(token.clone())
        {
            previous.cancel();
        }
        token
    }

    pub(crate) fn cancel(&self) {
        if let Some(token) = self
            .current
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
        {
            token.cancel();
        }
    }
}

pub(crate) type CancelRegistry = Arc<Mutex<HashMap<String, Arc<CancelToken>>>>;

pub(crate) struct CancelRegistration {
    registry: CancelRegistry,
    id: String,
    pub(crate) token: Arc<CancelToken>,
}

impl CancelRegistration {
    pub(crate) fn new(
        registry: CancelRegistry,
        id: String,
        duplicate_error: &str,
    ) -> Result<Self, String> {
        let token = Arc::new(CancelToken::new());
        {
            let mut requests = registry.lock().unwrap_or_else(|e| e.into_inner());
            if requests.contains_key(&id) {
                return Err(duplicate_error.to_string());
            }
            requests.insert(id.clone(), token.clone());
        }
        Ok(Self {
            registry,
            id,
            token,
        })
    }
}

impl Drop for CancelRegistration {
    fn drop(&mut self) {
        self.token.cancel();
        let mut requests = self.registry.lock().unwrap_or_else(|e| e.into_inner());
        if requests
            .get(&self.id)
            .is_some_and(|token| Arc::ptr_eq(token, &self.token))
        {
            requests.remove(&self.id);
        }
    }
}

pub(crate) type AbortRegistry = Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>;

pub(crate) struct RequestRegistration {
    registry: AbortRegistry,
    id: String,
    pub(crate) flag: Arc<AtomicBool>,
}

impl RequestRegistration {
    pub(crate) fn new(
        registry: AbortRegistry,
        id: String,
        duplicate_error: &str,
    ) -> Result<Self, String> {
        let flag = Arc::new(AtomicBool::new(false));
        {
            let mut requests = registry.lock().unwrap_or_else(|e| e.into_inner());
            if requests.contains_key(&id) {
                return Err(duplicate_error.to_string());
            }
            requests.insert(id.clone(), flag.clone());
        }
        Ok(Self { registry, id, flag })
    }
}

impl Drop for RequestRegistration {
    fn drop(&mut self) {
        self.flag.store(true, Ordering::Release);
        let mut requests = self.registry.lock().unwrap_or_else(|e| e.into_inner());
        if requests
            .get(&self.id)
            .is_some_and(|flag| Arc::ptr_eq(flag, &self.flag))
        {
            requests.remove(&self.id);
        }
    }
}

/// 日志目录:测试模式(NEBULA_TEST=1)下隔离到 NEBULA_USER_DATA/session-logs,
/// e2e 不再往真实主目录写文件。
pub(crate) fn default_log_dir(test_mode: bool) -> PathBuf {
    if test_mode {
        if let Ok(dir) = std::env::var("NEBULA_USER_DATA") {
            if !dir.trim().is_empty() {
                return PathBuf::from(dir).join("session-logs");
            }
        }
        return std::env::temp_dir().join("NebulaShell-test-logs");
    }
    dirs::home_dir()
        .unwrap_or_default()
        .join("NebulaShell-logs")
}

/// 会话日志目录解析的纯函数:非测试模式下 `settings.sessionLog.dir` 非空即用它,
/// 为空则回退默认目录;测试模式始终隔离到 `default_log_dir`(不读用户设置,保证 e2e)。
/// 抽成纯函数便于单测;运行时由 `resolve_log_dir(&state)` 读已保存设置调用它。
pub(crate) fn log_dir_from_setting(dir_setting: &str, test_mode: bool) -> PathBuf {
    if !test_mode {
        let dir = dir_setting.trim();
        if !dir.is_empty() {
            return PathBuf::from(dir);
        }
    }
    default_log_dir(test_mode)
}

/// 统一日志目录源:读取当前已保存的 `settings.sessionLog.dir` 后按 `log_dir_from_setting`
/// 解析。`sessionLog:list` / `log:dir` / `log:start` / `start_auto_log` 全部经由此函数,
/// 避免录制路径与扫描路径各走一套目录、用户改目录后录像列表扫不到的问题。
pub(crate) fn resolve_log_dir(state: &AppState) -> PathBuf {
    let dir = state.store.session_log_dir_setting();
    log_dir_from_setting(&dir, state.test_mode)
}

/// 会话录制状态事件全局单调序号：在 `state.logs` 临界区内分配，事件发射在锁外执行，
/// 避免持锁重入，同时供前端丢弃乱序迟到的旧 `auto`/`started`/`stopped` 事件。
pub(crate) fn next_log_state_seq() -> u64 {
    static NEXT_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    loop {
        let seq = NEXT_SEQ.fetch_add(1, Ordering::Relaxed);
        if seq != 0 {
            return seq;
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn emit_log_state<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    sid: &str,
    file: &Path,
    format: &str,
    bytes: u64,
    seq: u64,
    active: bool,
    reason: &str,
    message: &str,
) {
    let name = file
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    crate::events::emit_evt(
        app,
        "log:state",
        json!({
            "sessionId": sid,
            "active": active,
            "file": file.to_string_lossy(),
            "format": format,
            "name": name,
            "bytes": bytes,
            "seq": seq,
            "reason": reason,
            "message": message,
        }),
    );
}

pub fn record_session_log<R: tauri::Runtime>(app: &tauri::AppHandle<R>, sid: &str, data: &str) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    // 在 state.logs 锁内取条目并完成非阻塞 try_send 入队（锁序 logs -> sender -> error，无死锁），
    // 防止已取到旧 entry 但尚未置位 content_enqueued 时重连接管把它当空录制替换拆文件；
    // 事件发射严格留在锁外，避免同步监听器重入死锁。
    let outcome = {
        let logs = state.logs.lock().unwrap_or_else(|e| e.into_inner());
        let Some(entry) = logs.get(sid) else {
            return;
        };
        match entry.record(chrono::Local::now(), data) {
            Ok(()) => None,
            Err(err) => {
                let seq = next_log_state_seq();
                entry.set_seq(seq);
                Some((entry.file.clone(), entry.format, entry.bytes(), seq, err))
            }
        }
    };
    if let Some((file, format, bytes, seq, err)) = outcome {
        match err {
            // 积压超限被丢弃:提示一次(日志仍在录,追上后文件里也会标注)
            crate::session_log::RecordError::Dropped => {
                emit_log_state(
                    app,
                    sid,
                    &file,
                    format.as_str(),
                    bytes,
                    seq,
                    true,
                    "dropped",
                    "磁盘写入跟不上，部分输出被丢弃",
                );
            }
            crate::session_log::RecordError::Fatal(message) => {
                emit_log_state(
                    app,
                    sid,
                    &file,
                    format.as_str(),
                    bytes,
                    seq,
                    false,
                    "error",
                    &message,
                );
            }
        }
    }
}

/// 终端尺寸变化写入会话日志(cast 录像需要 `r` 事件;其余格式写线程内忽略)。
pub fn record_session_resize<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    sid: &str,
    cols: u32,
    rows: u32,
) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    let entry = state
        .logs
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(sid)
        .cloned();
    if let Some(entry) = entry {
        entry.record_resize(cols, rows);
    }
}

/// 会话事件(已连接/连接已断开/已手动断开)写入日志:独立一行,只在日志仍归属
/// 该会话时写入。写失败同样只报一次。
pub fn record_session_event<R: tauri::Runtime>(app: &tauri::AppHandle<R>, sid: &str, text: &str) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    let entry = state
        .logs
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(sid)
        .cloned();
    let Some(entry) = entry else { return };
    if let Err(crate::session_log::RecordError::Fatal(message)) = entry.event_marker(text) {
        let current = {
            let logs = state.logs.lock().unwrap_or_else(|e| e.into_inner());
            logs.get(sid)
                .filter(|current| Arc::ptr_eq(current, &entry))
                .map(|current| {
                    let seq = next_log_state_seq();
                    current.set_seq(seq);
                    (current.bytes(), seq)
                })
        };
        if let Some((bytes, seq)) = current {
            emit_log_state(
                app,
                sid,
                &entry.file,
                entry.format.as_str(),
                bytes,
                seq,
                false,
                "error",
                &message,
            );
        }
    }
}

/// 连接成功:置位 ever_connected;重连续录时写"已重新连接"标记。
pub fn record_session_connected<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    sid: &str,
    label: &str,
) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    let entry = state
        .logs
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(sid)
        .cloned();
    let Some(entry) = entry else { return };
    let reconnected = entry.mark_connected();
    if reconnected {
        record_session_event(app, sid, &format!("已重新连接 {}", label));
    }
}

/// 日志文件头/文件名用的主机元信息(连接时从 host JSON 提取)。
#[derive(Clone)]
pub struct HostMeta {
    pub name: String,
    pub userhost: String,
}

/// 从 host JSON 提取元信息;缺失字段给可读的占位。
pub fn host_meta_of(host: &serde_json::Value) -> HostMeta {
    let host_field = host["host"].as_str().unwrap_or("");
    let port = host["port"].as_i64().unwrap_or(22);
    let name = host["name"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(host_field)
        .to_string();
    let username = host["username"].as_str().unwrap_or("root");
    HostMeta {
        name,
        userhost: format!("{}@{}:{}", username, host_field, port),
    }
}

pub struct AppState {
    pub store: Arc<Store>,
    pub ssh: Arc<SshService>,
    pub rdp: Arc<crate::rdp::RdpService>,
    /// VNC / Apple ARD 会话服务(取代进程级 OnceLock:升级守卫与退出清理要能看到它)
    pub vnc: Arc<crate::vnc::VncService>,
    pub forwards: ForwardService,
    pub transfers: Arc<crate::transfer::TransferManager>,
    /// 上传/下载按 taskId 的取消标记(任务中心可取消在途传输)
    pub transfer_aborts: AbortRegistry,
    /// 「强制退出」标记:窗口关闭请求被传输任务拦截后,用户确认退出即置位
    pub force_exit: AtomicBool,
    pub monitors: Mutex<HashMap<String, tauri::async_runtime::JoinHandle<()>>>,
    pub logs: Mutex<HashMap<String, Arc<LogEntry>>>,
    /// 会话的主机元信息(文件头/文件名/手动开始时使用),连接时写入
    pub log_hosts: Mutex<HashMap<String, HostMeta>>,
    pub ai_aborts: CancelRegistry,
    pub batch_aborts: CancelRegistry,
    pub test_results: Arc<Mutex<HashMap<String, String>>>,
    pub test_mode: bool,
    /// AI 会话历史(独立 ai-threads.json,与主配置分开落盘)
    pub ai_threads: Arc<crate::ai_threads::AiThreads>,
    /// 自动升级运行态(状态快照 / 缓存的待装更新 / 上次错误)
    pub updater: crate::updater::UpdaterState,
}

#[cfg(test)]
impl AppState {
    /// 单测用的最小 AppState（升级守卫 / 退出清理等跨模块回归用，不触碰真实网络）。
    pub(crate) fn for_test(dir: PathBuf) -> Self {
        let store = Arc::new(Store::load_plain(dir.clone()));
        let ssh = Arc::new(SshService::new(store.clone(), Default::default()));
        let rdp = crate::rdp::RdpService::new(store.clone(), ssh.clone());
        let vnc = crate::vnc::VncService::new(store.clone(), ssh.clone());
        let ai_threads = Arc::new(crate::ai_threads::AiThreads::load(dir.clone()));
        let transfers = Arc::new(crate::transfer::TransferManager::new(ssh.clone(), dir));
        Self {
            store,
            ssh,
            rdp,
            vnc,
            forwards: ForwardService::new(Default::default()),
            transfers,
            transfer_aborts: Arc::new(Mutex::new(HashMap::new())),
            force_exit: AtomicBool::new(false),
            monitors: Mutex::new(HashMap::new()),
            logs: Mutex::new(HashMap::new()),
            log_hosts: Mutex::new(HashMap::new()),
            ai_aborts: Arc::new(Mutex::new(HashMap::new())),
            batch_aborts: Arc::new(Mutex::new(HashMap::new())),
            test_results: Arc::new(Mutex::new(HashMap::new())),
            test_mode: true,
            ai_threads,
            updater: crate::updater::UpdaterState::default(),
        }
    }
}

impl AppState {
    pub(crate) fn connection_lifecycle(&self, sid: &str) -> Arc<ConnectionLifecycle> {
        type Lifecycles = Mutex<HashMap<(usize, String), std::sync::Weak<ConnectionLifecycle>>>;
        static LIFECYCLES: std::sync::OnceLock<Lifecycles> = std::sync::OnceLock::new();
        let key = (Arc::as_ptr(&self.ssh) as usize, sid.to_string());
        let mut lifecycles = LIFECYCLES
            .get_or_init(Mutex::default)
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        lifecycles.retain(|_, lifecycle| lifecycle.strong_count() > 0);
        if let Some(lifecycle) = lifecycles.get(&key).and_then(std::sync::Weak::upgrade) {
            return lifecycle;
        }
        let lifecycle = Arc::new(ConnectionLifecycle::default());
        lifecycles.insert(key, Arc::downgrade(&lifecycle));
        lifecycle
    }
}

/// 订阅主文档租约失效:同步撤销该视图代次的 AI 连接(取消在途令牌、判死会话、
/// 强关 fd),再异步收口会话表、探活/SFTP 缓存与 AppState 元数据(log_hosts/
/// monitor/forward)。租约在释放其锁之后才回调,回调内不重入租约。
pub(crate) fn install_document_reclaimer<R: tauri::Runtime + 'static>(
    app: &tauri::AppHandle<R>,
    lease: &crate::document_lease::DocumentLease,
) {
    let handle = app.clone();
    lease.subscribe(move |inv| {
        let Some(state) = handle.try_state::<AppState>() else {
            return;
        };
        let revoked = state.ssh.revoke_page(inv.view.instance(), inv.generation);
        if revoked.is_empty() {
            return;
        }
        let app = handle.clone();
        tauri::async_runtime::spawn(async move {
            finish_document_reclaim(&app, revoked).await;
        });
    });
}

async fn finish_document_reclaim<R: tauri::Runtime + 'static>(
    app: &tauri::AppHandle<R>,
    revoked: Vec<crate::ssh::RevokedPageConn>,
) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    let state = state.inner();
    for conn in revoked {
        let sid = conn.session_id.clone();
        state.ssh.cleanup_revoked(conn).await;
        // 同 SID 的新代(新会话或新在途建连)已存在时不碰全局元数据,避免误伤。
        if !state.ssh.has_live_or_pending(&sid).await {
            state
                .log_hosts
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&sid);
            state.stop_monitor(&sid);
            state
                .forwards
                .stop_by_session_async(app, state.ssh.clone(), &sid)
                .await;
        }
    }
}

/// 正在执行的 AI 工具调用的取消标记（toolRunId → flag）。
pub(crate) fn ai_tool_runs() -> &'static Mutex<HashMap<String, Arc<AtomicBool>>> {
    static R: std::sync::OnceLock<Mutex<HashMap<String, Arc<AtomicBool>>>> =
        std::sync::OnceLock::new();
    R.get_or_init(Default::default)
}
