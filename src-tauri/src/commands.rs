// IPC 统一分发:channel → 处理器,返回 {ok, data|error} 信封(与 Electron 版 IPC 契约一致)
use crate::config::Store;
use crate::forward::ForwardService;
use crate::host_io;
use crate::ssh::SshService;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tauri::Manager;

use crate::session_log::LogEntry;
use std::sync::atomic::{AtomicBool, Ordering};

/// Command-side setup must be serialized with disconnect, not just SSH publication.
/// Weak entries keep closed session IDs from accumulating in the lifecycle registry.
#[derive(Default)]
struct ConnectionLifecycle {
    current: Mutex<Option<Arc<AtomicBool>>>,
    activation: tokio::sync::Mutex<()>,
}

impl ConnectionLifecycle {
    fn begin(&self) -> Arc<AtomicBool> {
        let token = Arc::new(AtomicBool::new(false));
        if let Some(previous) = self.current.lock().unwrap().replace(token.clone()) {
            previous.store(true, Ordering::Release);
        }
        token
    }

    fn cancel(&self) {
        if let Some(token) = self.current.lock().unwrap().as_ref() {
            token.store(true, Ordering::Release);
        }
    }
}

type AbortRegistry = Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>;

struct RequestRegistration {
    registry: AbortRegistry,
    id: String,
    flag: Arc<AtomicBool>,
}

impl RequestRegistration {
    fn new(registry: AbortRegistry, id: String, duplicate_error: &str) -> Result<Self, String> {
        let flag = Arc::new(AtomicBool::new(false));
        {
            let mut requests = registry.lock().unwrap();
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
        let mut requests = self.registry.lock().unwrap();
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
    let dir = state
        .store
        .data
        .lock()
        .unwrap()
        .get("settings")
        .and_then(|s| s.get("sessionLog"))
        .and_then(|sl| sl.get("dir"))
        .and_then(|d| d.as_str())
        .unwrap_or("")
        .to_string();
    log_dir_from_setting(&dir, state.test_mode)
}

/// 改名前/删除前的活跃录制护栏文案。
const CAST_RECORDING_BUSY: &str = "该录像正在录制中，请先停止录制";

/// 活跃录制判定(纯函数,便于单测):日志表里仍有**在写**的条目,其文件
/// canonical 后等于 `path` 时即为正在录制。`path` 由 `cast_in_log_dir`
/// 规范化过(目标文件必须存在),条目一侧现做 canonicalize 才能可靠比较。
fn active_recording_of<'a, I>(entries: I, path: &Path) -> bool
where
    I: IntoIterator<Item = (&'a Path, bool)>,
{
    entries
        .into_iter()
        .any(|(file, active)| active && file.canonicalize().map(|p| p == path).unwrap_or(false))
}

/// 重命名 / 删除共用的护栏:命中活跃录制时返回中文拒绝理由,否则 None。
/// 两个命令都必须先过这一关再动文件 —— 录制继续写旧句柄而列表已换名,
/// 是最难解释的一种数据丢失。
fn cast_busy_reason<'a, I>(entries: I, path: &Path) -> Option<String>
where
    I: IntoIterator<Item = (&'a Path, bool)>,
{
    active_recording_of(entries, path).then(|| CAST_RECORDING_BUSY.to_string())
}

fn open_log_file_checked(
    dir: &Path,
    label: &str,
    stamp: &str,
    ext: &str,
) -> Result<(PathBuf, std::fs::File), String> {
    crate::session_log::open_log_file_ext(dir, label, stamp, ext).map_err(|e| {
        format!(
            "无法创建录制文件 {}_{}.{}：{}",
            label,
            stamp,
            ext,
            crate::session_log::friendly_io_error(&e)
        )
    })
}

fn file_name_of(path: &str) -> String {
    std::path::Path::new(path)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default()
}

fn emit_log_state<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    sid: &str,
    file: &Path,
    format: &str,
    active: bool,
    reason: &str,
    message: &str,
) {
    let bytes = app
        .try_state::<AppState>()
        .and_then(|state| state.logs.lock().unwrap().get(sid).cloned())
        .map(|entry| entry.bytes())
        .unwrap_or(0);
    let name = file
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    crate::ai::emit_evt(
        app,
        "log:state",
        json!({
            "sessionId": sid,
            "active": active,
            "file": file.to_string_lossy(),
            "format": format,
            "name": name,
            "bytes": bytes,
            "reason": reason,
            "message": message,
        }),
    );
}

/// `log:start` 的格式决策:payload 显式传 `format` 时优先(测试与脚本用),
/// 正常入口一律不传,沿用全局 `settings.sessionLog.format`(缺省 cast 录像)。
fn resolve_start_format(requested: Option<&str>, global: &str) -> crate::session_log::LogFormat {
    crate::session_log::LogFormat::parse(requested.unwrap_or(global))
}

/// `settings.sessionLog.format` 的读取口径:缺失/非字符串时回落默认 cast。
/// 设置页显示的也是 cast(见 settings.js),两边必须同口径,否则手动录制
/// 会在用户看来"设置是录像、落盘却是纯文本"。
fn settings_log_format(sl: &Value) -> &str {
    sl["format"]
        .as_str()
        .unwrap_or(crate::session_log::DEFAULT_FORMAT)
}

/// `log:start|stop|status` 三段共用的录制状态体:`format` 必须在内,前端据此决定
/// 停止后是否给「立即回放」入口(只有 cast 能回放);状态栏徽标文案不随格式分叉,
/// 统一是「录制中」。返回体里 `active` 之外只有展示用字段,不影响写入路径。
fn log_state_body(
    format: crate::session_log::LogFormat,
    active: bool,
    file: Option<&str>,
    name: &str,
    bytes: u64,
) -> Value {
    json!({
        "active": active,
        "format": format.as_str(),
        "file": file,
        "name": name,
        "bytes": bytes,
    })
}

/// 同一会话已有录制在跑时的错误文案(不静默顶掉旧文件,让用户先停)。
/// 文案与状态栏徽标、回放器拒绝理由统一用「录制」口径(不再有「记录中」)。
fn already_recording_message(name: &str) -> String {
    format!("该会话正在录制中（{}），请先停止当前录制再试", name)
}

/// `log:start` 的查重决策:只有**仍然活跃**(没写错、writer 还在)的条目才拒绝新录制。
/// 写错后 `LogEntry::active()` 为 false 但条目仍留在 `state.logs` 里(前端此时已无
/// 停止入口),若只看「表里有条目」就拒绝,该会话会被永久锁死;这种残留必须允许
/// 清理后重建。(参数取 `(name, active)`,纯函数便于单测)
fn duplicate_start_reason(existing: Option<(String, bool)>) -> Option<String> {
    match existing {
        Some((name, true)) => Some(already_recording_message(&name)),
        _ => None,
    }
}

fn log_entry_bytes<R: tauri::Runtime>(app: &tauri::AppHandle<R>, sid: &str) -> u64 {
    app.try_state::<AppState>()
        .and_then(|state| state.logs.lock().unwrap().get(sid).cloned())
        .map(|entry| entry.bytes())
        .unwrap_or(0)
}

pub fn record_session_log<R: tauri::Runtime>(app: &tauri::AppHandle<R>, sid: &str, data: &str) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    let entry = state.logs.lock().unwrap().get(sid).cloned();
    if let Some(entry) = entry {
        let result = entry.record(chrono::Local::now(), data);
        match result {
            Ok(()) => {}
            // 积压超限被丢弃:提示一次(日志仍在录,追上后文件里也会标注)
            Err(crate::session_log::RecordError::Dropped) => {
                let current = state
                    .logs
                    .lock()
                    .unwrap()
                    .get(sid)
                    .is_some_and(|current| Arc::ptr_eq(current, &entry));
                if current {
                    emit_log_state(
                        app,
                        sid,
                        &entry.file,
                        entry.format.as_str(),
                        true,
                        "dropped",
                        "磁盘写入跟不上，部分输出被丢弃",
                    );
                }
            }
            Err(crate::session_log::RecordError::Fatal(message)) => {
                let current = state
                    .logs
                    .lock()
                    .unwrap()
                    .get(sid)
                    .is_some_and(|current| Arc::ptr_eq(current, &entry));
                if current {
                    emit_log_state(
                        app,
                        sid,
                        &entry.file,
                        entry.format.as_str(),
                        false,
                        "error",
                        &message,
                    );
                }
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
    let entry = state.logs.lock().unwrap().get(sid).cloned();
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
    let entry = state.logs.lock().unwrap().get(sid).cloned();
    let Some(entry) = entry else { return };
    if let Err(crate::session_log::RecordError::Fatal(message)) = entry.event_marker(text) {
        let current = state
            .logs
            .lock()
            .unwrap()
            .get(sid)
            .is_some_and(|current| Arc::ptr_eq(current, &entry));
        if current {
            emit_log_state(
                app,
                sid,
                &entry.file,
                entry.format.as_str(),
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
    let entry = state.logs.lock().unwrap().get(sid).cloned();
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

/// 是否自动记录:批量执行等内部连接不参与;主机单独设置优先于全局开关。
/// 「什么算内部会话」只有 SSH 传输层一个来源(`SessionKind`),此处不再自判前缀。
fn should_auto_log(store: &Store, host: &serde_json::Value, sid: &str) -> bool {
    if crate::ssh::SessionKind::from_session_id(sid).is_internal() {
        return false;
    }
    match host["sessionLog"].as_str() {
        Some("always") => true,
        Some("never") => false,
        _ => {
            let data = store.data.lock().unwrap();
            data["settings"]["sessionLog"]["auto"]
                .as_bool()
                .unwrap_or(false)
        }
    }
}

/// 连接即录(J1"自动记录"):在连接之前建好日志文件,欢迎信息也能录到。
/// 目录/文件建不了只记错误,不影响连接本身。返回日志文件路径。
async fn start_auto_log<R: tauri::Runtime>(
    state: &AppState,
    app: &tauri::AppHandle<R>,
    sid: &str,
    host: &serde_json::Value,
) -> Result<String, String> {
    let meta = host_meta_of(host);
    let (format, timestamps) = {
        let data = state.store.data.lock().unwrap();
        let sl = &data["settings"]["sessionLog"];
        (
            crate::session_log::LogFormat::parse(settings_log_format(sl)),
            sl["timestamps"].as_bool().unwrap_or(true),
        )
    };
    let dir = resolve_log_dir(state);
    std::fs::create_dir_all(&dir).map_err(|e| {
        format!(
            "无法创建日志目录 {}：{}",
            dir.display(),
            crate::session_log::friendly_io_error(&e)
        )
    })?;
    let label = crate::session_log::sanitize_label(&meta.name);
    let stamp = chrono::Local::now().format("%Y-%m-%d_%H-%M-%S").to_string();
    let (file, handle) = open_log_file_checked(&dir, &label, &stamp, format.extension())?;
    let file_str = file.to_string_lossy().to_string();
    let app_log = app.clone();
    let sid_log = sid.to_string();
    let log_file = file.clone();
    let log_format_str = format.as_str();
    let entry = LogEntry::new(
        file,
        handle,
        format,
        timestamps,
        false,
        false, // 开在连接之前:首次连接成功不算重连
        move |message| {
            let current = app_log.try_state::<AppState>().is_some_and(|state| {
                state
                    .logs
                    .lock()
                    .unwrap()
                    .get(&sid_log)
                    .is_some_and(|entry| entry.file == log_file)
            });
            if current {
                emit_log_state(
                    &app_log,
                    &sid_log,
                    &log_file,
                    log_format_str,
                    false,
                    "error",
                    &message,
                );
            }
        },
    )?;
    entry.push_header(&meta.name, &meta.userhost, 80, 24);
    let previous = state.logs.lock().unwrap().insert(sid.to_string(), entry);
    if let Some(previous) = previous {
        let previous_file = previous.file.clone();
        let previous_format = previous.format.as_str();
        let failure: Option<String> =
            match tokio::task::spawn_blocking(move || previous.stop("手动停止")).await {
                Ok(Ok(())) => None,
                Ok(Err(error)) => Some(error),
                Err(error) => Some(error.to_string()),
            };
        if let Some(message) = failure {
            emit_log_state(
                app,
                sid,
                &previous_file,
                previous_format,
                false,
                "error",
                &message,
            );
        }
    }
    state
        .log_hosts
        .lock()
        .unwrap()
        .insert(sid.to_string(), meta);
    emit_log_state(
        app,
        sid,
        std::path::Path::new(&file_str),
        log_format_str,
        true,
        "auto",
        "",
    );
    Ok(file_str)
}

/// 连接失败/取消时收尾自动日志:无内容则删掉空文件,有内容(重连场景)则保留。
async fn stop_auto_log_on_failure<R: tauri::Runtime>(
    state: &AppState,
    app: &tauri::AppHandle<R>,
    sid: &str,
) {
    let entry = state.logs.lock().unwrap().remove(sid);
    let Some(entry) = entry else { return };
    let file = entry.file.clone();
    let format_str = entry.format.as_str();
    let had_content = entry.has_content();
    let closer: Arc<LogEntry> = entry;
    let result = tokio::task::spawn_blocking(move || closer.stop("连接未完成")).await;
    if !had_content {
        std::fs::remove_file(&file).ok();
    }
    if let Ok(Err(message)) = result {
        emit_log_state(app, sid, &file, format_str, false, "error", &message);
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
    pub ai_aborts: Arc<Mutex<HashMap<String, Arc<std::sync::atomic::AtomicBool>>>>,
    pub batch_aborts: Arc<Mutex<HashMap<String, Arc<std::sync::atomic::AtomicBool>>>>,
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
    fn connection_lifecycle(&self, sid: &str) -> Arc<ConnectionLifecycle> {
        type Lifecycles = Mutex<HashMap<(usize, String), std::sync::Weak<ConnectionLifecycle>>>;
        static LIFECYCLES: std::sync::OnceLock<Lifecycles> = std::sync::OnceLock::new();
        let key = (Arc::as_ptr(&self.ssh) as usize, sid.to_string());
        let mut lifecycles = LIFECYCLES.get_or_init(Mutex::default).lock().unwrap();
        lifecycles.retain(|_, lifecycle| lifecycle.strong_count() > 0);
        if let Some(lifecycle) = lifecycles.get(&key).and_then(std::sync::Weak::upgrade) {
            return lifecycle;
        }
        let lifecycle = Arc::new(ConnectionLifecycle::default());
        lifecycles.insert(key, Arc::downgrade(&lifecycle));
        lifecycle
    }
}

fn ok(data: Value) -> Result<Value, String> {
    Ok(json!({ "ok": true, "data": data }))
}

/// `clipboard:readText` 的返回体。
///
/// supported 说的是「这个平台有没有原生读取通道」,与剪贴板里有没有文本无关:
/// 空剪贴板(macOS 上是 supported=true / text=null)不该让前端去降级 —— 降级到
/// navigator.clipboard.readText() 才是会弹系统「Paste」气泡的那条路。
pub(crate) fn clipboard_body(supported: bool, text: Option<&str>) -> Value {
    json!({ "supported": supported, "text": text })
}

/// AI 会话历史 / 路径守卫 / 凭据脱敏这几条纯数据 IPC 的实现。
///
/// 与 `nebula_invoke` 里的分支一一对应，但不依赖 `AppHandle`：单元测试可以直接
/// 传 `&AppState` 覆盖「写盘/淘汰/清理/脱敏/策略映射」的真实语义，而不必构造
/// Tauri runtime。返回 `None` 表示该命令需要 UI（系统保存对话框），由调用方继续。
pub fn ai_data_invoke(
    state: &AppState,
    channel: &str,
    payload: &Value,
) -> Option<Result<Value, String>> {
    Some(match channel {
        // 列表:顺带把生效上限一起给前端,避免两边各读一份配置算出不同结果。
        "ai:threads" => {
            let max = {
                let data = state.store.data.lock().unwrap();
                crate::ai_threads::max_threads_from_settings(&data["settings"])
            };
            ok(json!({ "threads": state.ai_threads.list(), "maxThreads": max }))
        }
        // 保存/更新单条脏会话。evicted 是被上限挤掉的会话 id,前端据此同步内存态。
        "ai:threadsSave" => {
            let thread = payload["thread"].clone();
            if !thread.is_object() {
                return Some(err_msg("缺少会话数据"));
            }
            let max = {
                let data = state.store.data.lock().unwrap();
                crate::ai_threads::max_threads_from_settings(&data["settings"])
            };
            let evicted = state.ai_threads.upsert(thread, max);
            ok(json!({ "saved": true, "evicted": evicted, "maxThreads": max }))
        }
        // 删除单条或批量:ids 为空时不动任何数据(防误清)。
        "ai:threadsDelete" => {
            let ids: Vec<String> = payload["ids"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            ok(json!({ "removed": state.ai_threads.remove(&ids) }))
        }
        // 批量清理:all / unpinned / empty;keepId 为当前活动会话,永不清理。
        "ai:threadsClear" => {
            let mode = payload["mode"].as_str().unwrap_or("all");
            let keep = payload["keepId"].as_str().filter(|s| !s.is_empty());
            ok(json!({ "removed": state.ai_threads.clear(mode, keep) }))
        }
        // 导出:空内容直接拒绝;测试模式落 NEBULA_TEST_SAVE_PATH,否则交给调用方弹对话框。
        "ai:threadsExport" => {
            let markdown = payload["markdown"].as_str().unwrap_or("");
            if markdown.is_empty() {
                return Some(err_msg("没有可导出的内容"));
            }
            if state.test_mode {
                if let Ok(p) = std::env::var("NEBULA_TEST_SAVE_PATH") {
                    if let Err(e) = std::fs::write(&p, markdown) {
                        return Some(Err(e.to_string()));
                    }
                    return Some(ok(json!({ "path": p })));
                }
            }
            return None;
        }
        // 路径守卫:与工具侧共用 paths::path_policy,前端不再自带一份正则副本。
        // 支持单条 (`path`) 与批量 (`paths`: `@` 补全一次判一屏)。
        "ai:guard-path" => {
            let policy_of = |p: &str| match crate::ai_exec_guard::path_policy(p) {
                crate::ai_exec_guard::PathPolicy::Deny => "deny",
                crate::ai_exec_guard::PathPolicy::Redact => "redact",
                crate::ai_exec_guard::PathPolicy::Allow => "allow",
            };
            if let Some(paths) = payload["paths"].as_array() {
                let out: Vec<Value> = paths
                    .iter()
                    .map(|p| json!(policy_of(p.as_str().unwrap_or(""))))
                    .collect();
                return Some(ok(json!({ "policies": out })));
            }
            let path = payload["path"].as_str().unwrap_or("");
            ok(json!({ "policy": policy_of(path) }))
        }
        // 输入侧凭据检测/脱敏:同一套 redact 规则,count = 0 即未命中。
        "ai:redact" => {
            let text = payload["text"].as_str().unwrap_or("");
            let (clean, count) = crate::ai_exec_guard::redact(text);
            ok(json!({ "text": clean, "count": count }))
        }
        _ => return None,
    })
}

fn err_msg(e: impl std::fmt::Display) -> Result<Value, String> {
    Ok(json!({ "ok": false, "error": e.to_string() }))
}

/// 导出文件一律 0600:里面即使是加密过的凭据,也不该让同机其它用户读到。
fn write_export_file(path: &Path, data: &Value) -> std::io::Result<()> {
    std::fs::write(path, serde_json::to_string_pretty(data).unwrap_or_default())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

fn uid() -> String {
    uuid::Uuid::new_v4().to_string()
}

pub async fn notify<R: tauri::Runtime>(app: &tauri::AppHandle<R>, title: &str, body: &str) {
    if let Some(win) = app.get_webview_window("main") {
        // 使用原生通知的轻量途径:macOS 通知中心
        let script = format!(
            "new Notification({}, {});",
            serde_json::to_string(title).unwrap_or_default(),
            serde_json::to_string(body).unwrap_or_default()
        );
        win.eval(&script).ok();
    }
}

/// Wry 运行时专属分支（`ai:tool-exec` 与 `updater:*`，分别依赖 ai_tools / updater 的
/// 具体 `tauri::AppHandle` 签名）在这里先行分发；其余通道统一委托给
/// `nebula_invoke_generic`。信封、参数归一与业务行为与原实现逐分支一致。
pub async fn nebula_invoke(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    channel: String,
    payload: Value,
) -> Result<Value, String> {
    let payload = if payload.is_null() {
        json!({})
    } else {
        payload
    };
    match channel.as_str() {
        // AI 主机工具：结果统一放在 data 里，status 字段区分完成/待确认/出错。
        "ai:tool-exec" => ok(crate::ai_tools::tool_exec(&app, &state, &payload).await),
        // 自动升级:状态 / 检查 / 下载安装 / 会话保护重启 / 跳过版本。
        // 业务逻辑全在 updater.rs,这里只做信封包装。
        "updater:status" | "updater:check" | "updater:download" | "updater:restart"
        | "updater:skip" => {
            match crate::updater::handle(&app, state.inner(), &channel, &payload).await {
                Ok(data) => ok(data),
                Err(e) => err_msg(e),
            }
        }
        _ => nebula_invoke_generic(app, state.inner(), channel, payload).await,
    }
}

/// IPC 统一分发主体：`channel → 处理器`，返回 `{ok, data|error}` 信封。
///
/// 与 `nebula_invoke` 共用同一份 match 实现，但不绑定具体 Tauri runtime ——
/// 集成测试用 `tauri::test::MockRuntime` 的 `AppHandle` 直接调用
/// `nebula_invoke_generic(handle, &state, channel, payload)` 即可黑盒覆盖真实分发。
pub async fn nebula_invoke_generic<R: tauri::Runtime + 'static>(
    app: tauri::AppHandle<R>,
    state: &AppState,
    channel: String,
    payload: Value,
) -> Result<Value, String> {
    let payload = if payload.is_null() {
        json!({})
    } else {
        payload
    };
    match channel.as_str() {
        // 版本与发布日期取自 Cargo.toml / CHANGELOG.md(编译期注入),避免与手写值漂移
        "app:info" => ok(json!({
            "version": env!("CARGO_PKG_VERSION"),
            "releaseDate": env!("NEBULA_RELEASE_DATE"),
            "platform": std::env::consts::OS
        })),
        // 导出卡的默认路径要显示完整绝对路径(而不是"下载文件夹"这种占位),
        // 所以把下载目录交给前端,由它拼文件名。
        "app:paths" => {
            let home = dirs::home_dir();
            ok(json!({
                "home": home.as_ref().map(|p| p.to_string_lossy().to_string()),
                "downloads": dirs::download_dir().or_else(|| home.clone())
                    .map(|p| p.to_string_lossy().to_string()),
            }))
        }

        "app:openExternal" => {
            let url = payload["url"].as_str().unwrap_or("");
            let allow = is_allowed_external_url(url);
            if !allow {
                return err_msg(format!("不允许打开外部链接: {}", url));
            }
            // 三平台统一走 win32::open_url:Windows 不经 shell(URL 的 & 不会被 cmd 拆开)
            crate::win32::open_url(url);
            ok(json!(null))
        }

        // 终端粘贴读取:macOS 由 Rust 直接读 NSPasteboard,避免 WKWebView 对跨应用
        // 读取弹出的系统悬浮「Paste」确认按钮。supported=false 时前端降级到浏览器剪贴板。
        "clipboard:readText" => ok(clipboard_body(
            cfg!(target_os = "macos"),
            crate::win32::read_clipboard_text().as_deref(),
        )),

        // 下载完成后的「在文件夹中显示」/「打开」:只接受已存在的本机绝对路径;
        // test_mode 不派生进程(e2e 机器上会真弹窗),回显动作供断言
        "local:reveal" | "local:open" => {
            let path = payload["path"].as_str().unwrap_or("");
            let p = std::path::Path::new(path);
            if path.contains('\0') || !p.is_absolute() || !p.exists() {
                return err_msg(format!("本地文件不存在: {}", path));
            }
            let action = if channel == "local:reveal" {
                "reveal"
            } else {
                "open"
            };
            if !state.test_mode {
                if action == "reveal" {
                    crate::sftp::reveal_in_file_manager(p);
                } else {
                    crate::sftp::open_with_default_app(p);
                }
            }
            ok(json!({ "action": action, "path": path }))
        }

        "hosts:list" => ok(json!(state.store.list_hosts())),
        "hosts:save" => match state.store.save_host(&payload) {
            Ok(h) => ok(h),
            Err(e) => err_msg(e),
        },
        "hosts:delete" => match state
            .store
            .delete_host(payload["id"].as_str().unwrap_or(""))
        {
            Ok(n) => ok(json!(n)),
            Err(e) => err_msg(e),
        },
        "hosts:clone" => match state.store.clone_host(payload["id"].as_str().unwrap_or("")) {
            Ok(h) => ok(h),
            Err(e) => err_msg(e),
        },
        // 批量与排序:一次加锁一次落盘。循环调 hosts:save 会为每台主机全量重写
        // 整份配置(含全部加密凭据),100 台即 100 次全量写。
        "hosts:reorder" => {
            let ids: Vec<String> = payload["orderedIds"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_str())
                        .map(String::from)
                        .collect()
                })
                .unwrap_or_default();
            if ids.is_empty() {
                return err_msg("orderedIds 不能为空");
            }
            match state.store.reorder_hosts(&ids) {
                Ok(n) => ok(json!({ "count": n })),
                Err(e) => err_msg(e),
            }
        }
        "hosts:bulkUpdate" => {
            let ids: Vec<String> = payload["ids"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_str())
                        .map(String::from)
                        .collect()
                })
                .unwrap_or_default();
            if ids.is_empty() {
                return err_msg("请先选择主机");
            }
            match state.store.bulk_update_hosts(&ids, &payload["patch"]) {
                Ok(v) => ok(v),
                Err(e) => err_msg(e),
            }
        }
        "hosts:bulkDelete" => {
            let ids: Vec<String> = payload["ids"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_str())
                        .map(String::from)
                        .collect()
                })
                .unwrap_or_default();
            if ids.is_empty() {
                return err_msg("请先选择主机");
            }
            match state.store.delete_hosts(&ids) {
                Ok(v) => ok(v),
                Err(e) => err_msg(e),
            }
        }
        "hosts:revealSecret" => {
            let id = payload["id"].as_str().unwrap_or("");
            let field = payload["field"].as_str().unwrap_or("password");
            if !matches!(field, "password" | "passphrase") {
                return err_msg("不支持的凭据字段");
            }
            match state.store.host_full(id) {
                Ok(h) => {
                    let secret = h[field].as_str().unwrap_or("");
                    ok(json!({ "field": field, "value": secret }))
                }
                Err(e) => err_msg(e),
            }
        }
        // 云账号 SecretKey 明文按需揭示:编辑器默认只显示实际长度的 • 掩码,
        // 用户点眼睛才单取明文(与主机弹窗 hosts:revealSecret 同一语义)
        "cloud:revealSecret" => match state
            .store
            .cloud_account_creds(payload["id"].as_str().unwrap_or(""))
        {
            Ok((_key, secret, _endpoint, _vendor)) => ok(json!({ "value": secret })),
            Err(e) => err_msg(e),
        },
        "hosts:exportFile" => {
            // v4:凭据由内置密钥自动加密,不再需要用户口令。
            // scope 缺省 = 全量;主机库的两个导出按钮只决定传 all 还是 ids。
            let scope = if payload["scope"].is_null() {
                json!({ "mode": "all" })
            } else {
                payload["scope"].clone()
            };
            // 两个开关互相独立:密码进 credentials 块,密钥路径进 hosts[].keyPath。
            // 缺省都是关 —— 老前端不传这两个键时得到的是"纯结构备份",不是"悄悄带上密码"。
            let with_passwords = payload["withPasswords"] == json!(true);
            let with_key_paths = payload["withKeyPaths"] == json!(true);
            let pass = if with_passwords {
                payload["passphrase"]
                    .as_str()
                    .filter(|p| !p.trim().is_empty())
            } else {
                None
            };
            let store = state.store.clone();
            let scope_for_export = scope.clone();
            let pass_owned = pass.map(str::to_string);
            let data = match tokio::task::spawn_blocking(move || {
                store.export_hosts_with(
                    &scope_for_export,
                    pass_owned.as_deref(),
                    with_passwords,
                    with_key_paths,
                )
            })
            .await
            {
                Ok(Ok(d)) => d,
                Ok(Err(e)) => return err_msg(e),
                Err(e) => return err_msg(format!("导出失败：{e}")),
            };
            let included_jumps = data["includedJumps"].as_u64().unwrap_or(0);
            let count = data["hosts"].as_array().map(|a| a.len()).unwrap_or(0);
            let default_name = payload["filename"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .unwrap_or_else(|| {
                    format!(
                        "nebulashell-hosts-{}.json",
                        chrono::Local::now().format("%Y-%m-%d")
                    )
                });
            // 新界面:dir 字段存在(可为空串)= 直接写到该目录(空串 = 下载文件夹),
            // 不再弹系统保存框 —— 用户要确认的"数量与路径"已经在那张小卡片里确认过了。
            if state.test_mode {
                if let Ok(p) = std::env::var("NEBULA_TEST_SAVE_PATH") {
                    let body = serde_json::to_string_pretty(&data).unwrap_or_default();
                    let write_path = p.clone();
                    let _ = tokio::task::spawn_blocking(move || std::fs::write(&write_path, body))
                        .await;
                    return ok(
                        json!({ "path": p, "count": count, "includedJumps": included_jumps,
                             "passwordsIncluded": with_passwords, "keyPathsIncluded": with_key_paths }),
                    );
                }
            }
            if let Some(dir) = payload.get("dir").and_then(|v| v.as_str()) {
                let raw = dir.trim().to_string();
                let write_name = default_name.clone();
                let write_data = data.clone();
                let written = tokio::task::spawn_blocking(move || -> Result<String, String> {
                    let base = if raw.is_empty() {
                        dirs::download_dir()
                            .or_else(dirs::home_dir)
                            .unwrap_or_else(|| std::path::PathBuf::from("."))
                    } else if let Some(rest) = raw.strip_prefix("~/") {
                        // 用户手打的 ~/... 也要能用
                        dirs::home_dir()
                            .unwrap_or_else(|| std::path::PathBuf::from("."))
                            .join(rest)
                    } else {
                        std::path::PathBuf::from(&raw)
                    };
                    std::fs::create_dir_all(&base).map_err(|e| e.to_string())?;
                    let (stem, ext) = match write_name.rsplit_once('.') {
                        Some((a, b)) => (a.to_string(), b.to_string()),
                        None => (write_name.clone(), "json".to_string()),
                    };
                    let mut path = base.join(&write_name);
                    let mut n = 2;
                    while path.exists() {
                        path = base.join(format!("{}-{}.{}", stem, n, ext));
                        n += 1;
                    }
                    let path_str = path.to_string_lossy().to_string();
                    write_export_file(&path, &write_data).map_err(|e| e.to_string())?;
                    Ok(path_str)
                })
                .await;
                return match written {
                    Ok(Ok(path_str)) => ok(
                        json!({ "path": path_str, "count": count, "includedJumps": included_jumps,
                             "passwordsIncluded": with_passwords, "keyPathsIncluded": with_key_paths }),
                    ),
                    Ok(Err(e)) => err_msg(e),
                    Err(e) => err_msg(format!("导出失败：{e}")),
                };
            }
            let file = rfd::AsyncFileDialog::new()
                .set_file_name(&default_name)
                .add_filter("JSON", &["json"])
                .save_file()
                .await;
            match file {
                Some(f) => {
                    let path = f.path().to_string_lossy().to_string();
                    let write_path = path.clone();
                    let write_data = data.clone();
                    let write_res = tokio::task::spawn_blocking(move || {
                        write_export_file(std::path::Path::new(&write_path), &write_data)
                    })
                    .await;
                    match write_res {
                        Ok(Ok(())) => {}
                        Ok(Err(e)) => return err_msg(e.to_string()),
                        Err(e) => return err_msg(format!("导出失败：{e}")),
                    }
                    ok(
                        json!({ "path": path, "count": count, "includedJumps": included_jumps,
                             "passwordsIncluded": with_passwords, "keyPathsIncluded": with_key_paths }),
                    )
                }
                None => ok(json!(null)),
            }
        }
        // 预检:选文件 + 解析 + 分类,不写盘。v4 不需要口令;v2/v3 需要。
        // 来源三选一:path(单文件)/ paths(多文件)/ source="ssh_config"(本机 ~/.ssh/config)。
        // 第三方配置(.xsh / OpenSSH config)由 host_io 适配器转成 v4 文档后再走同一条管线。
        "hosts:importInspect" => {
            let pass = payload["passphrase"].as_str().filter(|s| !s.is_empty());
            let mut paths = match configured_import_paths(&payload) {
                Ok(p) => p,
                Err(e) => return err_msg(e),
            };
            // 没有指定路径时:测试模式读环境变量,否则弹系统选择框(单选/多选)。
            if paths.is_empty() {
                if state.test_mode {
                    if let Ok(p) = std::env::var("NEBULA_TEST_IMPORT_PATH") {
                        paths = vec![p];
                    }
                } else if payload["multi"] == json!(true) {
                    let picked = rfd::AsyncFileDialog::new()
                        .add_filter(
                            "主机配置",
                            &["json", "xsh", "xshx", "ini", "config", "conf", "txt"],
                        )
                        .add_filter("全部文件", &["*"])
                        .pick_files()
                        .await
                        .unwrap_or_default();
                    paths = picked
                        .iter()
                        .map(|f| f.path().to_string_lossy().to_string())
                        .collect();
                } else {
                    paths = rfd::AsyncFileDialog::new()
                        .add_filter(
                            "主机配置",
                            &["json", "xsh", "xshx", "ini", "config", "conf", "txt"],
                        )
                        .add_filter("全部文件", &["*"])
                        .pick_file()
                        .await
                        .map(|f| vec![f.path().to_string_lossy().to_string()])
                        .unwrap_or_default();
                }
            }
            if paths.is_empty() {
                return ok(json!(null));
            }
            let store = state.store.clone();
            let paths_for_import = paths.clone();
            let pass_owned = pass.map(str::to_string);
            let inspect_result = tokio::task::spawn_blocking(move || {
                import_inspect_paths(&store, &paths_for_import, pass_owned.as_deref())
            })
            .await;
            match inspect_result {
                Ok(Ok(v)) => ok(v),
                Ok(Err(e)) => err_msg(e),
                Err(e) => err_msg(format!("导入预检失败：{e}")),
            }
        }
        // 按决策落盘:decisions = { "<row key>": "skip" | "overwrite" }
        // digest 必填:预检时用户确认的那份文件必须就是这里读到的那份(F-04)。
        "hosts:importApply" => {
            let paths = match configured_import_paths(&payload) {
                Ok(p) => p,
                Err(e) => return err_msg(e),
            };
            if paths.is_empty() {
                return err_msg("缺少文件路径");
            }
            let pass = payload["passphrase"].as_str().filter(|s| !s.is_empty());
            let decisions = if payload["decisions"].is_null() {
                json!({})
            } else {
                payload["decisions"].clone()
            };
            let allow_partial = payload["allowPartial"] == json!(true);
            let digest = payload["digest"].as_str();
            let store = state.store.clone();
            let paths_for_import = paths.clone();
            let pass_owned = pass.map(str::to_string);
            let decisions_for_import = decisions.clone();
            let digest_owned = digest.map(str::to_string);
            let apply_result = tokio::task::spawn_blocking(move || {
                import_apply_paths(
                    &store,
                    &paths_for_import,
                    pass_owned.as_deref(),
                    &decisions_for_import,
                    allow_partial,
                    digest_owned.as_deref(),
                )
            })
            .await;
            match apply_result {
                Ok(Ok(v)) => ok(v),
                Ok(Err(e)) => err_msg(e),
                Err(e) => err_msg(format!("导入落盘失败：{e}")),
            }
        }

        "ssh:connect" | "ssh:connectQuick" => {
            let host = if channel == "ssh:connect" {
                match state
                    .store
                    .host_full(payload["hostId"].as_str().unwrap_or(""))
                {
                    Ok(h) => h,
                    Err(e) => return err_msg(e),
                }
            } else {
                payload["host"].clone()
            };
            let session_id = payload["sessionId"]
                .as_str()
                .map(String::from)
                .unwrap_or_else(uid);
            // 会话类型由 sessionId 前缀定,payload 可选传 "kind" 做断言(声明与
            // 前缀不一致就拒绝连接,避免"按终端建连、按内部通道登记"的分裂)。
            let kind = match crate::ssh::SessionKind::resolve(&session_id, payload["kind"].as_str())
            {
                Ok(kind) => kind,
                Err(e) => return err_msg(e),
            };
            // 会话日志"连接即录"(J1 自动记录):建在连接之前,登录欢迎信息也能录到。
            // 目录/文件建不了只把错误带给前端(logError),不影响连接本身。
            // 主机元信息在连接成功后缓存(手动开始日志时文件头/文件名要用)
            let host_meta = host_meta_of(&host);
            let auto_log_error = if should_auto_log(&state.store, &host, &session_id)
                && !state.logs.lock().unwrap().contains_key(&session_id)
            {
                match start_auto_log(&state, &app, &session_id, &host).await {
                    Ok(_) => None,
                    Err(e) => Some(e),
                }
            } else {
                None
            };
            let lifecycle = state.connection_lifecycle(&session_id);
            let token = {
                let _activation = lifecycle.activation.lock().await;
                lifecycle.begin()
            };
            let result = tokio::select! {
                biased;
                _ = wait_for_cancel(&token) => Err("连接已取消".to_string()),
                result = state.ssh.connect(app.clone(), host, session_id.clone()) => result,
            };
            let _activation = lifecycle.activation.lock().await;
            // Cancellation is not a connection failure. A stale invoke error must not
            // make the frontend overwrite the status of a newer connection generation.
            if token.load(Ordering::Acquire) {
                stop_auto_log_on_failure(&state, &app, &session_id).await;
                return ok(json!({ "sessionId": session_id, "cancelled": true }));
            }
            match result {
                Ok(_) => {
                    let session = state.ssh.sessions.lock().await.get(&session_id).cloned();
                    let Some(session) = session.filter(|session| {
                        !token.load(Ordering::Acquire) && session.alive.load(Ordering::Acquire)
                    }) else {
                        return ok(json!({ "sessionId": session_id, "cancelled": true }));
                    };
                    // 监控任务随连接启动(内部会话除外:它们没有终端,不采指标)
                    if !kind.is_internal() {
                        state.start_monitor(&app, &session_id);
                        // 清理台账:该主机上可能还挂着上次传输任务的临时文件
                        state
                            .transfers
                            .clone()
                            .on_session_connected(session_id.clone());
                        // 后台预热 SFTP 通道:把 channel_open + 子系统协商 + INIT
                        // 的往返挪出文件面板首次列目录的关键路径。失败静默
                        //(服务器禁 sftp 子系统不影响终端连接);与首个
                        // sftp:list 的并发由 open_sftp 的按会话协商锁去重。
                        {
                            let ssh = state.ssh.clone();
                            let sid = session_id.clone();
                            tokio::spawn(async move {
                                let _ = ssh.open_sftp(&sid).await;
                            });
                        }
                        let rules: Vec<Value> = {
                            let data = state.store.data.lock().unwrap();
                            data["forwards"].as_array().cloned().unwrap_or_default()
                        };
                        let host_id = session.host["id"].as_str().unwrap_or("");
                        for rule in rules {
                            if token.load(Ordering::Acquire)
                                || !session.alive.load(Ordering::Acquire)
                            {
                                break;
                            }
                            if rule["autoStart"].as_bool().unwrap_or(false)
                                && rule["hostId"].as_str() == Some(host_id)
                            {
                                tokio::select! {
                                    biased;
                                    _ = wait_for_cancel(&token) => break,
                                    _ = state.forwards.start(app.clone(), state.ssh.clone(), &rule) => {},
                                }
                            }
                        }
                        // Disconnect may have arrived while an async forward was
                        // binding. It takes the same activation lock before cleanup.
                        if token.load(Ordering::Acquire) || !session.alive.load(Ordering::Acquire) {
                            state.stop_monitor(&session_id);
                            state
                                .forwards
                                .stop_by_session(&app, state.ssh.clone(), &session_id);
                            stop_auto_log_on_failure(&state, &app, &session_id).await;
                            return ok(json!({ "sessionId": session_id, "cancelled": true }));
                        }
                    }
                    state
                        .log_hosts
                        .lock()
                        .unwrap()
                        .insert(session_id.clone(), host_meta);
                    ok(json!({ "sessionId": session_id, "logError": auto_log_error }))
                }
                Err(e) if e == "连接已取消" => {
                    stop_auto_log_on_failure(&state, &app, &session_id).await;
                    ok(json!({ "sessionId": session_id, "cancelled": true }))
                }
                Err(e) => {
                    stop_auto_log_on_failure(&state, &app, &session_id).await;
                    err_msg(e)
                }
            }
        }
        "ssh:write" => match state
            .ssh
            .write(
                payload["sessionId"].as_str().unwrap_or(""),
                payload["data"].as_str().unwrap_or(""),
            )
            .await
        {
            // 日志只记录服务器输出;输入靠回显进入日志,原始按键(含密码)永不落盘。
            Ok(_) => ok(json!(null)),
            Err(e) => err_msg(e),
        },
        "ssh:setReadonly" => {
            let sid = payload["sessionId"].as_str().unwrap_or("");
            match state
                .ssh
                .set_readonly(sid, payload["readOnly"].as_bool().unwrap_or(false))
                .await
            {
                Ok(_) => ok(json!(null)),
                Err(e) => err_msg(e),
            }
        }
        "ssh:resize" => {
            let sid = payload["sessionId"].as_str().unwrap_or("").to_string();
            let cols = payload["cols"].as_u64().unwrap_or(100) as u32;
            let rows = payload["rows"].as_u64().unwrap_or(30) as u32;
            match state.ssh.resize(&sid, cols, rows).await {
                Ok(_) => {
                    record_session_resize(&app, &sid, cols, rows);
                    ok(json!(null))
                }
                Err(e) => err_msg(e),
            }
        }
        "ssh:disconnect" => {
            let sid = payload["sessionId"].as_str().unwrap_or("").to_string();
            // 日志跟会话走,断开不停录(前端显示"已暂停",重连后继续写同一个文件);
            // 但要在连接还活着时留下"已手动断开"标记:数据泵随后不会再发状态。
            let was_alive = state
                .ssh
                .sessions
                .lock()
                .await
                .get(&sid)
                .map(|s| s.alive.load(Ordering::Acquire))
                .unwrap_or(false);
            if was_alive {
                record_session_event(&app, &sid, "已手动断开");
            }
            // 主机元信息缓存随会话一并清理(重连会重新写入)
            state.log_hosts.lock().unwrap().remove(&sid);
            let lifecycle = state.connection_lifecycle(&sid);
            lifecycle.cancel();
            let _activation = lifecycle.activation.lock().await;
            state.ssh.disconnect(&sid).await;
            state.stop_monitor(&sid);
            state
                .forwards
                .stop_by_session(&app, state.ssh.clone(), &sid);
            ok(json!(null))
        }

        // 列出 Windows OpenSSH 远端文件系统的逻辑盘符（非 Windows 主机返回空数组）
        "sftp:drives" => {
            let sid = payload["sessionId"].as_str().unwrap_or("").to_string();
            const PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(4);
            // 超时走 exec_timeout:外层 timeout 取消 exec 会把已开通道裸 drop,
            // 服务端的 MaxSessions 名额就永久少一个。
            match state
                .ssh
                .exec_timeout(&sid, crate::sftp::DRIVES_PROBE_CMD, PROBE_TIMEOUT)
                .await
            {
                Ok((_, out)) => ok(json!({ "drives": crate::sftp::parse_windows_drives(&out) })),
                // 超时沿用旧行为:盘符列表按空处理(非 Windows 主机/慢链路都不该
                // 让文件面板弹错)。
                Err(e) if e == crate::ssh::EXEC_TIMEOUT_MSG => ok(json!({ "drives": [] })),
                Err(e) => err_msg(e),
            }
        }
        "sftp:list" => {
            sftp_op(
                &state,
                app.clone(),
                &payload,
                |sftp, _app, _sid, p| async move {
                    crate::sftp::list(&sftp, p["path"].as_str().map(String::from)).await
                },
            )
            .await
        }
        "sftp:statMeta" => {
            let sid = payload["sessionId"].as_str().unwrap_or("").to_string();
            if sid.is_empty() {
                return err_msg("缺少会话 ID");
            }
            let paths: Vec<String> = payload["paths"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            if paths.is_empty() {
                return ok(json!({ "entries": [] }));
            }
            crate::sftp::stat_meta(&state.ssh, &sid, &paths).await
        }
        "sftp:dirSize" => {
            let sid = payload["sessionId"].as_str().unwrap_or("").to_string();
            if sid.is_empty() {
                return err_msg("缺少会话 ID");
            }
            let path = payload["path"].as_str().unwrap_or("");
            crate::sftp::dir_size(&state.ssh, &sid, path)
                .await
                .map(|bytes| json!({ "bytes": bytes }))
        }
        "sftp:mkdir" => {
            sftp_op(
                &state,
                app.clone(),
                &payload,
                |sftp, _app, _sid, p| async move {
                    crate::sftp::mkdir(&sftp, p["path"].as_str().unwrap_or(""))
                        .await
                        .map(|_| json!(null))
                },
            )
            .await
        }
        "sftp:remove" => {
            sftp_op(
                &state,
                app.clone(),
                &payload,
                |sftp, _app, _sid, p| async move {
                    crate::sftp::remove(
                        &sftp,
                        p["path"].as_str().unwrap_or(""),
                        p["isDir"].as_bool().unwrap_or(false),
                        p["recursive"].as_bool().unwrap_or(false),
                    )
                    .await
                    .map(|_| json!(null))
                },
            )
            .await
        }
        "sftp:rename" => {
            sftp_op(
                &state,
                app.clone(),
                &payload,
                |sftp, _app, _sid, p| async move {
                    crate::sftp::rename(
                        &sftp,
                        p["from"].as_str().unwrap_or(""),
                        p["to"].as_str().unwrap_or(""),
                    )
                    .await
                    .map(|_| json!(null))
                },
            )
            .await
        }
        "sftp:chmod" => {
            sftp_op(
                &state,
                app.clone(),
                &payload,
                |sftp, _app, _sid, p| async move {
                    crate::sftp::chmod(
                        &sftp,
                        p["path"].as_str().unwrap_or(""),
                        p["mode"].as_u64().unwrap_or(0o644) as u32,
                    )
                    .await
                    .map(|_| json!(null))
                },
            )
            .await
        }
        "sftp:upload" => {
            // taskId 存在时登记取消标记:任务中心的「取消」在数据块间生效;
            // Registration 存活到上传结束,重复 taskId 的并发提交会被拒绝。
            let reg = match payload["taskId"].as_str() {
                Some(id) if !id.is_empty() => Some(RequestRegistration::new(
                    state.transfer_aborts.clone(),
                    id.to_string(),
                    "任务正在执行",
                )?),
                _ => None,
            };
            let cancel = reg.as_ref().map(|r| r.flag.clone());
            let cancel_c = cancel.clone();
            let r = sftp_op(&state, app.clone(), &payload, |sftp, app, sid, p| {
                let cancel = cancel_c.clone();
                async move {
                    crate::sftp::upload_with_policy(
                        &sftp,
                        app,
                        sid,
                        p["localPath"].as_str().unwrap_or(""),
                        p["remoteDir"].as_str().unwrap_or(""),
                        p["remoteName"].as_str(),
                        p["conflictPolicy"].as_str().unwrap_or("error"),
                        p["taskId"].as_str(),
                        cancel,
                    )
                    .await
                }
            })
            .await;
            drop(reg);
            r
        }
        "sftp:download" => {
            let reg = match payload["taskId"].as_str() {
                Some(id) if !id.is_empty() => Some(RequestRegistration::new(
                    state.transfer_aborts.clone(),
                    id.to_string(),
                    "任务正在执行",
                )?),
                _ => None,
            };
            let cancel = reg.as_ref().map(|r| r.flag.clone());
            let cancel_c = cancel.clone();
            let r = sftp_op(&state, app.clone(), &payload, |sftp, app, sid, p| {
                let cancel = cancel_c.clone();
                async move {
                    crate::sftp::download(
                        sftp.clone(),
                        app,
                        sid,
                        p["remotePath"].as_str().unwrap_or(""),
                        p["localPath"].as_str().unwrap_or(""),
                        "download",
                        p["taskId"].as_str(),
                        cancel,
                    )
                    .await
                }
            })
            .await;
            drop(reg);
            r
        }
        // 目录/批量递归下载:编排与字节都在后端,进度经 sftp:progress 归属任务
        "sftp:downloadTree" => {
            let reg = match payload["taskId"].as_str() {
                Some(id) if !id.is_empty() => Some(RequestRegistration::new(
                    state.transfer_aborts.clone(),
                    id.to_string(),
                    "任务正在执行",
                )?),
                _ => None,
            };
            let cancel = reg.as_ref().map(|r| r.flag.clone());
            let cancel_c = cancel.clone();
            let r = sftp_op(&state, app.clone(), &payload, |sftp, app, sid, p| {
                let cancel = cancel_c.clone();
                async move {
                    crate::sftp::download_tree(
                        &sftp,
                        app,
                        sid,
                        p["remotePath"].as_str().unwrap_or(""),
                        p["localPath"].as_str().unwrap_or(""),
                        p["taskId"].as_str(),
                        cancel,
                    )
                    .await
                }
            })
            .await;
            drop(reg);
            r
        }
        // 双击「打开」:下载到临时目录后交系统默认程序(test_mode 只落盘不拉起)
        "sftp:openRemote" => {
            let test_mode = state.test_mode;
            // 打开前读一次设置(data 锁只握到返回,不跨网络/IO)
            let temp_root = state.store.open_temp_dir();
            sftp_op(&state, app.clone(), &payload, move |sftp, app, sid, p| {
                let temp_root = temp_root.clone();
                async move {
                    crate::sftp::open_remote(
                        sftp.clone(),
                        app,
                        sid,
                        p["remotePath"].as_str().unwrap_or(""),
                        &temp_root,
                        test_mode,
                    )
                    .await
                }
            })
            .await
        }
        // 在线编辑读:stat → 上限/类型校验 → 读全量 → 二进制判定 + SHA256 + eol
        "sftp:readText" => {
            sftp_op(
                &state,
                app.clone(),
                &payload,
                |sftp, _app, _sid, p| async move {
                    crate::sftp::read_text(
                        &sftp,
                        p["remotePath"].as_str().unwrap_or(""),
                        p["maxBytes"].as_u64(),
                    )
                    .await
                },
            )
            .await
        }
        // 在线编辑写:SHA256 乐观并发校验 + 临时文件原子替换(失败回退原位覆写)
        "sftp:writeText" => {
            sftp_op(
                &state,
                app.clone(),
                &payload,
                |sftp, _app, _sid, p| async move {
                    crate::sftp::write_text(
                        &sftp,
                        p["remotePath"].as_str().unwrap_or(""),
                        p["content"].as_str().unwrap_or(""),
                        p["expectedSha256"].as_str(),
                        p["eol"].as_str(),
                        p["force"].as_bool().unwrap_or(false),
                    )
                    .await
                },
            )
            .await
        }
        // 会话端点(代次 + 展示名 + 主机摘要):文件面板/传输任务锁定真实连接
        "session:endpoint" => {
            let sid = payload["sessionId"].as_str().unwrap_or("").to_string();
            match state.ssh.session_endpoint(&sid).await {
                Some(e) => ok(json!({
                    "sessionId": e.session_id, "epoch": e.epoch, "label": e.label, "summary": e.summary,
                })),
                None => ok(json!(null)),
            }
        }
        // 跨主机复制:提交即返回任务号,编排与进度在后端
        "transfer:copy" => {
            let items: Vec<String> = payload["items"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            match state
                .transfers
                .submit_copy(
                    app,
                    payload["srcSessionId"].as_str().unwrap_or(""),
                    payload["srcDir"].as_str().unwrap_or(""),
                    payload["srcEpoch"].as_u64(),
                    payload["dstSessionId"].as_str().unwrap_or(""),
                    payload["dstDir"].as_str().unwrap_or(""),
                    payload["dstEpoch"].as_u64(),
                    items,
                    payload["batchId"].as_str().unwrap_or(""),
                    payload["autoRename"].as_bool().unwrap_or(false),
                )
                .await
            {
                Ok(v) => ok(v),
                Err(e) => err_msg(e),
            }
        }
        "transfer:cancel" => ok(state
            .transfers
            .cancel(payload["taskId"].as_str().unwrap_or(""))?),
        "transfer:resolve" => {
            let r = state
                .transfers
                .resolve_conflict(
                    payload["taskId"].as_str().unwrap_or(""),
                    payload["conflictId"].as_str().unwrap_or(""),
                    payload["decision"].clone(),
                )
                .await;
            ok(r?)
        }
        "transfer:list" => ok(json!(state.transfers.list())),
        "transfer:activeFor" => {
            let sids: Vec<String> = payload["sessionIds"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            ok(json!(state.transfers.active_for_sessions(&sids)))
        }
        // 取消在途上传/下载(按 taskId)
        "sftp:cancel" => {
            let id = payload["taskId"].as_str().unwrap_or("");
            if id.is_empty() {
                return err_msg("缺少 taskId");
            }
            let flag = state.transfer_aborts.lock().unwrap().get(id).cloned();
            match flag {
                Some(flag) => {
                    flag.store(true, Ordering::Release);
                    ok(json!({ "ok": true }))
                }
                None => ok(json!({ "ok": false, "gone": true })),
            }
        }
        // 传输任务存在时的退出确认链路:前端确认后置 force_exit 再退
        "app:exit" => {
            state.force_exit.store(true, Ordering::SeqCst);
            app.exit(0);
            ok(json!(null))
        }

        // 文件面板首次打开的初始目录:探测交互 shell 的实时 cwd(见 ssh.rs probe_cwd)
        "ssh:probeCwd" => {
            let sid = payload["sessionId"].as_str().unwrap_or("").to_string();
            match state.ssh.probe_cwd(&sid).await {
                Ok(cwd) => ok(json!({ "cwd": cwd })),
                Err(e) => err_msg(e),
            }
        }

        // 按需延迟探测(AiLink 弹框打开时触发):带 4s 超时测一次 RTT,
        // 成功后推一次 ssh:latency 并回传读数,与 15s 周期探活共用同一把
        // 按会话探测锁(见 ssh.rs probe_latency_and_emit)。
        "ssh:probeLatency" => {
            let sid = payload["sessionId"].as_str().unwrap_or("").to_string();
            match state.ssh.probe_latency_and_emit(&app, &sid).await {
                Ok(ms) => ok(json!({ "sessionId": sid, "latencyMs": ms })),
                Err(e) => err_msg(e),
            }
        }

        "forwards:list" => {
            let data = state.store.data.lock().unwrap();
            ok(data["forwards"].clone())
        }
        "forwards:save" => {
            let mut rule = payload.clone();
            if rule["id"].as_str().unwrap_or("").is_empty() {
                rule["id"] = json!(uid());
            }
            {
                let mut data = state.store.data.lock().unwrap();
                let list = data["forwards"].as_array_mut().unwrap();
                match list.iter().position(|f| f["id"] == rule["id"]) {
                    Some(i) => list[i] = rule.clone(),
                    None => list.push(rule.clone()),
                }
            }
            state.store.save().ok();
            ok(rule)
        }
        "forwards:delete" => {
            let id = payload["id"].as_str().unwrap_or("").to_string();
            state.forwards.stop(&app, state.ssh.clone(), &id);
            {
                let mut data = state.store.data.lock().unwrap();
                data["forwards"]
                    .as_array_mut()
                    .unwrap()
                    .retain(|f| f["id"] != json!(id));
            }
            state.store.save().ok();
            ok(json!(null))
        }
        "forward:start" => match state
            .forwards
            .start(app.clone(), state.ssh.clone(), &payload)
            .await
        {
            Ok(_port) => ok(state
                .forwards
                .runtime_state(payload["id"].as_str().unwrap_or(""))),
            Err(e) => err_msg(e),
        },
        "forward:stop" => {
            state.forwards.stop(
                &app,
                state.ssh.clone(),
                payload["id"].as_str().unwrap_or(""),
            );
            ok(json!(null))
        }
        "forward:states" => {
            let ids: Vec<String> = payload["ids"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|x| x.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            ok(state.forwards.runtime_states(&ids))
        }

        "batch:exec" => batch_exec(app.clone(), &state, &payload).await,
        "batch:exportResults" => {
            let result = export_batch_results(&payload, |default_name| async move {
                // Test hosts opt in via an environment-owned directory, never an IPC path.
                // With no directory configured, test mode cancels without showing a dialog.
                if state.test_mode {
                    return batch_test_export_path(
                        std::env::var_os("NEBULA_TEST_EXPORT_DIR"),
                        &default_name,
                    );
                }
                rfd::AsyncFileDialog::new()
                    .set_title("导出批量执行结果")
                    .add_filter("JSON", &["json"])
                    .set_file_name(&default_name)
                    .save_file()
                    .await
                    .map(|file| file.path().to_path_buf())
            })
            .await;
            match result {
                Ok(data) => ok(data),
                Err(error) => err_msg(error),
            }
        }
        "batch:cancel" => {
            if let Some(flag) = state
                .batch_aborts
                .lock()
                .unwrap()
                .get(payload["requestId"].as_str().unwrap_or(""))
            {
                flag.store(true, std::sync::atomic::Ordering::Release);
            }
            ok(json!(null))
        }

        "history:add" => {
            // 入库前清洗(去控制序列);每敲一条命令都全量重写配置文件的代价过高
            // (含加密凭据的整份 JSON),只改内存并标记脏位,由后台去抖任务合并落盘。
            state.store.add_history(
                payload["hostId"].clone(),
                payload["host"].clone(),
                payload["cmd"].as_str().unwrap_or(""),
            );
            ok(json!(null))
        }
        "history:list" => {
            // hostId 非空 = 只看该主机(命令历史按主机隔离);limit 默认 200,上限 500。
            let kw = payload["kw"].as_str().unwrap_or("").to_lowercase();
            let host_id = payload["hostId"].as_str().unwrap_or("");
            let limit = payload["limit"].as_u64().unwrap_or(200).clamp(1, 500) as usize;
            let list = state.store.history_list(host_id, &kw, limit);
            ok(json!(list))
        }
        "history:clear" => {
            // hostId 非空时只清该主机;缺省清空全部。
            state
                .store
                .history_clear(payload["hostId"].as_str().unwrap_or(""));
            ok(json!(null))
        }

        "fingerprints:list" => {
            let data = state.store.data.lock().unwrap();
            let list: Vec<Value> = data["knownHosts"]
                .as_object()
                .map(|m| m.iter().map(|(k, v)| json!({ "id": k, "fp": v })).collect())
                .unwrap_or_default();
            ok(json!(list))
        }
        "fingerprints:delete" => {
            {
                let mut data = state.store.data.lock().unwrap();
                if let Some(m) = data["knownHosts"].as_object_mut() {
                    m.remove(payload["id"].as_str().unwrap_or(""));
                }
            }
            state.store.save().ok();
            ok(json!(null))
        }

        // ── RDP(IronRDP)会话:连接/输入/分辨率/断开/证书确认 ──
        "rdp:connect" => {
            let host_id = payload["hostId"].as_str().unwrap_or("");
            let session_id = payload["sessionId"].as_str().map(String::from);
            let width = payload["width"].as_u64().map(|v| v as u32);
            let height = payload["height"].as_u64().map(|v| v as u32);
            let prompt_cert = payload["promptCert"].as_bool().unwrap_or(false);
            // 前端声明支持 deflate 才压缩帧（DecompressionStream 不可用的引擎走原样）
            let compress_frames = payload["compression"]
                .as_str()
                .map(|c| c == "deflate")
                .unwrap_or(false);
            // 画面帧走 Tauri Channel(二进制),不占 JSON 事件通道
            let frame_sink: Option<crate::rdp::FrameSink> = payload["frameChannel"]
                .as_str()
                .and_then(|spec| spec.parse::<tauri::ipc::JavaScriptChannelId>().ok())
                .and_then(|id| {
                    let window = app.get_webview_window("main")?;
                    let channel: tauri::ipc::Channel<tauri::ipc::InvokeResponseBody> =
                        id.channel_on(window.as_ref().clone());
                    let sink: crate::rdp::FrameSink = std::sync::Arc::new(move |bytes| {
                        let _ = channel.send(tauri::ipc::InvokeResponseBody::Raw(bytes));
                    });
                    Some(sink)
                });
            // Box::pin:把未来收敛到具体生命周期后再 await。RdpService 的方法在
            // 泛型命令处理函数里直接 await 会触发 rustc 的
            // 「Send is not general enough」误报(&AppState)。
            let fut = state.rdp.connect(
                app.clone(),
                host_id,
                session_id,
                width,
                height,
                frame_sink,
                prompt_cert,
                compress_frames,
            );
            match Box::pin(fut).await {
                Ok(data) => ok(data),
                Err(e) => err_msg(e),
            }
        }
        "rdp:input" => {
            let session_id = payload["sessionId"].as_str().unwrap_or("");
            match serde_json::from_value::<crate::rdp::RdpInputPayload>(
                payload.get("input").cloned().unwrap_or(Value::Null),
            ) {
                Ok(input) => match Box::pin(state.rdp.send_input(session_id, input)).await {
                    Ok(()) => ok(json!(null)),
                    Err(e) => err_msg(e),
                },
                Err(e) => err_msg(format!("输入载荷格式错误: {e}")),
            }
        }
        "rdp:resize" => {
            let session_id = payload["sessionId"].as_str().unwrap_or("");
            let width = payload["width"].as_u64().unwrap_or(0) as u32;
            let height = payload["height"].as_u64().unwrap_or(0) as u32;
            let scale = payload["scaleFactor"].as_u64().map(|v| v as u32);
            match Box::pin(state.rdp.resize(session_id, width, height, scale)).await {
                Ok(()) => ok(json!(null)),
                Err(e) => err_msg(e),
            }
        }
        "rdp:disconnect" => {
            let session_id = payload["sessionId"].as_str().unwrap_or("");
            match Box::pin(state.rdp.disconnect(session_id)).await {
                Ok(()) => ok(json!(null)),
                Err(e) => err_msg(e),
            }
        }
        "rdp:cert_reply" => {
            let request_id = payload["requestId"].as_str().unwrap_or("");
            let accept = payload["accept"].as_bool().unwrap_or(false);
            if state.rdp.resolve_cert_decision(request_id, accept) {
                ok(json!(null))
            } else {
                err_msg("证书确认请求已失效")
            }
        }
        "rdp:sessions" => ok(json!(Box::pin(state.rdp.session_ids()).await)),

        // ── VNC / Apple ARD 远程桌面会话:连接/输入/断开/会话列表 ──
        "vnc:connect" => {
            let vnc = state.vnc.clone();
            let host_id = payload["hostId"].as_str().unwrap_or("");
            let session_id = payload["sessionId"].as_str().map(String::from);
            let compress_frames = payload["compression"]
                .as_str()
                .map(|c| c == "deflate")
                .unwrap_or(false);
            let frame_sink: Option<crate::remote_frame::FrameSink> = payload["frameChannel"]
                .as_str()
                .and_then(|spec| spec.parse::<tauri::ipc::JavaScriptChannelId>().ok())
                .and_then(|id| {
                    let window = app.get_webview_window("main")?;
                    let channel: tauri::ipc::Channel<tauri::ipc::InvokeResponseBody> =
                        id.channel_on(window.as_ref().clone());
                    let sink: crate::remote_frame::FrameSink = std::sync::Arc::new(move |bytes| {
                        let _ = channel.send(tauri::ipc::InvokeResponseBody::Raw(bytes));
                    });
                    Some(sink)
                });
            let fut = vnc.connect(
                app.clone(),
                host_id,
                session_id,
                compress_frames,
                frame_sink,
            );
            match Box::pin(fut).await {
                Ok(data) => ok(data),
                Err(e) => err_msg(e),
            }
        }
        "vnc:input" => {
            let vnc = state.vnc.clone();
            let session_id = payload["sessionId"].as_str().unwrap_or("");
            match serde_json::from_value::<crate::vnc::VncInputPayload>(
                payload.get("input").cloned().unwrap_or(Value::Null),
            ) {
                Ok(input) => match Box::pin(vnc.send_input(session_id, input)).await {
                    Ok(()) => ok(json!(null)),
                    Err(e) => err_msg(e),
                },
                Err(e) => err_msg(format!("输入载荷格式错误: {e}")),
            }
        }
        "vnc:disconnect" => {
            let vnc = state.vnc.clone();
            let session_id = payload["sessionId"].as_str().unwrap_or("");
            match Box::pin(vnc.disconnect(session_id)).await {
                Ok(()) => ok(json!(null)),
                Err(e) => err_msg(e),
            }
        }
        "vnc:sessions" => {
            let vnc = state.vnc.clone();
            ok(json!(Box::pin(vnc.session_ids()).await))
        }

        "bookmarks:list" => {
            let data = state.store.data.lock().unwrap();
            ok(data["bookmarks"].clone())
        }
        "bookmarks:add" => {
            state.store.add_bookmark(
                payload["hostId"].as_str().unwrap_or(""),
                payload["path"].as_str().unwrap_or(""),
            );
            ok(json!(null))
        }
        "bookmarks:remove" => {
            state.store.remove_bookmark(
                payload["hostId"].as_str().unwrap_or(""),
                payload["path"].as_str().unwrap_or(""),
            );
            ok(json!(null))
        }
        // 书签别名(空串清除);返回是否找到该书签
        "bookmarks:update" => ok(json!(state.store.update_bookmark(
            payload["hostId"].as_str().unwrap_or(""),
            payload["path"].as_str().unwrap_or(""),
            payload["name"].as_str().unwrap_or(""),
        ))),
        // 重排某主机的书签(只动该主机的条目)
        "bookmarks:reorder" => {
            let paths: Vec<String> = payload["paths"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|p| p.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            state
                .store
                .reorder_bookmarks(payload["hostId"].as_str().unwrap_or(""), &paths);
            ok(json!(null))
        }

        "log:start" => {
            let sid = payload["sessionId"].as_str().unwrap_or("").to_string();
            let dir = resolve_log_dir(state);
            std::fs::create_dir_all(&dir).map_err(|e| {
                format!(
                    "无法创建录像目录 {}：{}",
                    dir.display(),
                    crate::session_log::friendly_io_error(&e)
                )
            })?;
            // 主机元信息来自连接时缓存的 log_hosts;快速连接等场景缺缓存时退回 hostLabel
            let meta = state.log_hosts.lock().unwrap().get(&sid).cloned();
            let meta = meta.unwrap_or_else(|| HostMeta {
                name: payload["hostLabel"]
                    .as_str()
                    .unwrap_or("session")
                    .to_string(),
                userhost: String::new(),
            });
            // 录制格式:payload 显式指定优先,未指定时沿用全局 settings.sessionLog.format;
            // 两者都缺失时回落默认 cast(config 默认值与设置页显示同口径)。
            let (format, timestamps, include_screen) = {
                let data = state.store.data.lock().unwrap();
                let sl = &data["settings"]["sessionLog"];
                (
                    resolve_start_format(payload["format"].as_str(), settings_log_format(sl)),
                    sl["timestamps"].as_bool().unwrap_or(true),
                    sl["includeScreen"].as_bool().unwrap_or(true),
                )
            };
            let log_format_str = format.as_str();
            // 同一会话只允许一路录制:已有一份**仍在写**时明确报错,绝不静默顶掉旧文件。
            // 失活残留(写错/收尾后 sender 已放掉但条目没摘表)允许清理重建,否则该
            // 会话会被永久拒录 —— 前端此时已经没有停止入口了。
            // 查重→建文件→入表全程无 await,持锁完成,不给并发 IPC 留插队窗口。
            let mut logs = state.logs.lock().unwrap();
            let existing = logs.get(&sid).map(|entry| (entry.name(), entry.active()));
            if let Some(message) = duplicate_start_reason(existing) {
                return err_msg(message);
            }
            if logs.contains_key(&sid) {
                logs.remove(&sid);
            }
            let stamp = chrono::Local::now().format("%Y-%m-%d_%H-%M-%S").to_string();
            let (file, handle) = open_log_file_checked(
                &dir,
                &crate::session_log::sanitize_label(&meta.name),
                &stamp,
                format.extension(),
            )?;
            let file_str = file.to_string_lossy().to_string();
            let alt_screen = payload["altScreen"].as_bool().unwrap_or(false);
            let app_log = app.clone();
            let sid_log = sid.clone();
            let log_file = file.clone();
            let entry = match LogEntry::new(
                file,
                handle,
                format,
                timestamps,
                alt_screen,
                true, // 手动开始时会话已连接:下一次连接成功必是重连
                move |message| {
                    let current = app_log.try_state::<AppState>().is_some_and(|state| {
                        state
                            .logs
                            .lock()
                            .unwrap()
                            .get(&sid_log)
                            .is_some_and(|entry| entry.file == log_file)
                    });
                    if current {
                        emit_log_state(
                            &app_log,
                            &sid_log,
                            &log_file,
                            log_format_str,
                            false,
                            "error",
                            &message,
                        );
                    }
                },
            ) {
                Ok(entry) => entry,
                Err(error) => return err_msg(error),
            };
            let cols = payload["cols"].as_u64().unwrap_or(80) as u32;
            let rows = payload["rows"].as_u64().unwrap_or(24) as u32;
            // 文件头必须先于一切数据入队:先发 Header/Preamble,再插入会话表
            entry.push_header(&meta.name, &meta.userhost, cols, rows);
            if include_screen && !alt_screen {
                let lines: Vec<String> = payload["preamble"]
                    .as_array()
                    .map(|a| {
                        a.iter()
                            .filter_map(|l| l.as_str().map(str::to_string))
                            .take(5000)
                            .collect()
                    })
                    .unwrap_or_default();
                entry.set_preamble(lines);
            }
            logs.insert(sid.clone(), entry);
            drop(logs);
            state
                .log_hosts
                .lock()
                .unwrap()
                .entry(sid.clone())
                .or_insert(meta);
            emit_log_state(
                &app,
                &sid,
                std::path::Path::new(&file_str),
                log_format_str,
                true,
                "started",
                "",
            );
            ok(json!({
                "file": file_str,
                "name": file_name_of(&file_str),
                "format": log_format_str,
            }))
        }
        "log:stop" => {
            let sid = payload["sessionId"].as_str().unwrap_or("").to_string();
            let reason = match payload["reason"].as_str() {
                Some("closed") => "会话已关闭",
                _ => "手动停止",
            };
            let entry = state.logs.lock().unwrap().remove(&sid);
            match entry {
                Some(entry) => {
                    let file = entry.file.to_string_lossy().to_string();
                    let name = entry.name();
                    let bytes = entry.bytes();
                    let format = entry.format;
                    match tokio::task::spawn_blocking(move || entry.stop(reason)).await {
                        Ok(Ok(())) => {
                            emit_log_state(
                                &app,
                                &sid,
                                std::path::Path::new(&file),
                                format.as_str(),
                                false,
                                "stopped",
                                "",
                            );
                            ok(log_state_body(format, false, Some(&file), &name, bytes))
                        }
                        Ok(Err(error)) => {
                            emit_log_state(
                                &app,
                                &sid,
                                std::path::Path::new(&file),
                                format.as_str(),
                                false,
                                "error",
                                &error,
                            );
                            err_msg(error)
                        }
                        Err(error) => {
                            emit_log_state(
                                &app,
                                &sid,
                                std::path::Path::new(&file),
                                format.as_str(),
                                false,
                                "error",
                                &error.to_string(),
                            );
                            err_msg(error.to_string())
                        }
                    }
                }
                // 没有在跑的录制:file/format 都为 null,前端按「未在记录」处理
                None => ok(json!({ "active": false, "file": null, "format": null })),
            }
        }
        "log:status" => {
            let sid = payload["sessionId"].as_str().unwrap_or("").to_string();
            let logs = state.logs.lock().unwrap();
            match logs.get(&sid) {
                Some(e) => ok(log_state_body(
                    e.format,
                    e.active(),
                    Some(&e.file.to_string_lossy()),
                    &e.name(),
                    e.bytes(),
                )),
                None => ok(json!({ "active": false, "file": null, "format": null })),
            }
        }
        // 解析日志目录(不存在则创建):「打开日志文件夹」与设置页共用
        "log:dir" => {
            let dir = resolve_log_dir(state);
            std::fs::create_dir_all(&dir).map_err(|e| {
                format!(
                    "无法创建日志目录 {}：{}",
                    dir.display(),
                    crate::session_log::friendly_io_error(&e)
                )
            })?;
            ok(json!({
                "dir": dir.to_string_lossy(),
            }))
        }
        // 列出日志目录内的 .cast 录像(按修改时间倒序,只读头尾估时长)
        "sessionLog:list" => {
            let dir = resolve_log_dir(state);
            let scan_dir = dir.clone();
            let items: Vec<serde_json::Value> = match tokio::task::spawn_blocking(move || {
                crate::session_log::scan_cast_dir(&scan_dir)
                    .iter()
                    .map(|info| info.to_json())
                    .collect::<Vec<_>>()
            })
            .await
            {
                Ok(v) => v,
                Err(e) => return Err(format!("扫描录像目录失败：{e}")),
            };
            ok(json!({ "dir": dir.to_string_lossy(), "items": items }))
        }
        // 读取指定 .cast 录像(日志目录内路径,或文件选择器选中的 .cast)
        "sessionLog:readCast" => {
            let raw = payload["path"].as_str().unwrap_or("");
            if raw.is_empty() {
                return err_msg("缺少录像路径".to_string());
            }
            let path = Path::new(raw);
            let ext_ok = path
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.eq_ignore_ascii_case("cast"))
                .unwrap_or(false);
            if !ext_ok {
                return err_msg("只能打开 .cast 录像文件".to_string());
            }
            let cast_path = path.to_path_buf();
            match tokio::task::spawn_blocking(move || crate::session_log::read_cast(&cast_path))
                .await
            {
                Ok(Ok(v)) => ok(v),
                Ok(Err(e)) => err_msg(e),
                Err(e) => err_msg(format!("读取录像失败：{e}")),
            }
        }

        // 重命名录像:只动录像目录内的 .cast,录制中拒绝,同名不覆盖。
        // 名字清洗与目录校验都在 session_log 里,前端只负责给新名。
        "sessionLog:renameCast" => {
            let dir = resolve_log_dir(state);
            let raw = payload["path"].as_str().unwrap_or("");
            let new_name = payload["newName"].as_str().unwrap_or("");
            let path = crate::session_log::cast_in_log_dir(&dir, raw)?;
            let busy = {
                let logs = state.logs.lock().unwrap();
                cast_busy_reason(logs.values().map(|e| (e.file.as_path(), e.active())), &path)
            };
            if let Some(message) = busy {
                return err_msg(message);
            }
            match crate::session_log::rename_cast(&dir, &path.to_string_lossy(), new_name) {
                Ok((to, name)) => ok(json!({
                    "path": to.to_string_lossy(),
                    "name": name,
                })),
                Err(e) => err_msg(e),
            }
        }
        // 删除录像:同样只限录像目录内的 .cast,录制中拒绝。
        "sessionLog:deleteCast" => {
            let dir = resolve_log_dir(state);
            let raw = payload["path"].as_str().unwrap_or("");
            let path = crate::session_log::cast_in_log_dir(&dir, raw)?;
            let busy = {
                let logs = state.logs.lock().unwrap();
                cast_busy_reason(logs.values().map(|e| (e.file.as_path(), e.active())), &path)
            };
            if let Some(message) = busy {
                return err_msg(message);
            }
            crate::session_log::delete_cast(&dir, &path.to_string_lossy())?;
            ok(json!({ "deleted": true }))
        }

        "plugins:info" => ok(json!({
            "points": [
                { "id": "connection.middleware", "desc": "连接建立前后的中间件(审计、跳板策略、自动命令)", "stable": false },
                { "id": "panel", "desc": "右侧面板注册(与 AI/文件/Agent 同级容器)", "stable": false },
                { "id": "ai.provider", "desc": "自定义 AI 供应商与模型发现", "stable": false },
                { "id": "command.palette", "desc": "命令面板动作注入", "stable": false },
                { "id": "snippet.source", "desc": "片段数据源", "stable": false },
                { "id": "theme", "desc": "终端配色主题(JSON 配色)", "stable": false }
            ],
            "registered": []
        })),

        "cloud:accounts" => ok(json!({
            "accounts": state.store.get_settings()["cloudAccounts"]
        })),

        "cloud:saveAccount" => {
            let r = state.store.save_cloud_account(
                payload["id"].as_str().unwrap_or(""),
                payload["label"].as_str().unwrap_or(""),
                payload["vendor"].as_str().unwrap_or("tencent"),
                payload["keyId"].as_str().unwrap_or(""),
                payload["secret"].as_str().unwrap_or(""),
                payload["endpoint"].as_str().unwrap_or(""),
            );
            match r {
                Ok(id) => ok(id),
                Err(e) => err_msg(e),
            }
        }
        "cloud:deleteAccount" => match state
            .store
            .delete_cloud_account(payload["id"].as_str().unwrap_or(""))
        {
            Ok(n) => ok(json!({ "removed": n })),
            Err(e) => err_msg(e),
        },

        // 凭据校验:保存前做一次与"拉取全部"同路径的全量只读扫描(不落库),
        // 报出的地域数/实例数即真实拉取结果;个别地域失败不阻断,附 errorCount。
        // keyId/secret 留空时回退到已保存账号的值(编辑场景无需重输密钥)。
        "cloud:testAccount" => {
            let id = payload["id"].as_str().unwrap_or("");
            let mut vendor = payload["vendor"].as_str().unwrap_or("tencent").to_string();
            let mut key = payload["keyId"].as_str().unwrap_or("").trim().to_string();
            let mut secret = payload["secret"].as_str().unwrap_or("").trim().to_string();
            let mut endpoint = payload["endpoint"]
                .as_str()
                .unwrap_or("")
                .trim()
                .to_string();
            if !id.is_empty() && (key.is_empty() || secret.is_empty()) {
                match state.store.cloud_account_creds(id) {
                    Ok((k, s, ep, v)) => {
                        if key.is_empty() {
                            key = k;
                        }
                        if secret.is_empty() {
                            secret = s;
                        }
                        if endpoint.is_empty() {
                            endpoint = ep;
                        }
                        if payload["vendor"].as_str().unwrap_or("").is_empty() {
                            vendor = v;
                        }
                    }
                    Err(e) => return err_msg(e),
                }
            }
            let r = if vendor == "aliyun" {
                crate::cloud::aliyun_probe(&key, &secret, &endpoint).await
            } else {
                crate::cloud::tencent_probe(&key, &secret, &endpoint).await
            };
            match r {
                Ok((regions, instances, services, error_count)) => ok(json!({
                    "regionCount": regions,
                    "instanceCount": instances,
                    "services": services,
                    "errorCount": error_count,
                })),
                Err(e) => err_msg(e),
            }
        }

        // 一键拉取:按账号(可多个)全区域探测并拉取实例。
        // 腾讯云一次拉 CVM+轻量;单账号/单区域失败不阻断,错误汇总返回。
        "cloud:fetchAll" => {
            let ids: Vec<String> = payload["accountIds"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|x| x.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            if ids.is_empty() {
                return err_msg("请先添加云账号");
            }
            let mut instances: Vec<Value> = Vec::new();
            let mut errors: Vec<String> = Vec::new();
            for id in &ids {
                let (key, secret, endpoint, vendor) = match state.store.cloud_account_creds(id) {
                    Ok(c) => c,
                    Err(e) => {
                        errors.push(e);
                        continue;
                    }
                };
                let r = if vendor == "aliyun" {
                    crate::cloud::aliyun_fetch_all(&key, &secret, &endpoint).await
                } else {
                    crate::cloud::tencent_fetch_all(&key, &secret, &endpoint).await
                };
                match r {
                    Ok((mut list, mut errs)) => {
                        // 默认名 {云}-{区域}-{IP};已命名的实例保留原名
                        for it in list.iter_mut() {
                            it["cloud"]["accountId"] = json!(id);
                            if it["name"]
                                .as_str()
                                .map(|s| s.trim().is_empty())
                                .unwrap_or(true)
                            {
                                it["name"] = default_cloud_name(it);
                            }
                        }
                        instances.append(&mut list);
                        errors.append(&mut errs);
                    }
                    Err(e) => errors.push(e),
                }
            }
            ok(json!({ "instances": instances, "errors": errors }))
        }

        "settings:get" => ok(state.store.get_settings()),
        "settings:save" => match state.store.save_settings(&payload) {
            Ok(s) => ok(s),
            Err(e) => err_msg(e),
        },
        "ai:revealApiKey" => {
            let key = {
                let data = state.store.data.lock().unwrap();
                let saved = &data["settings"]["ai"];
                state.store.dec(saved["apiKeyEnc"].as_str().unwrap_or(""))
            };
            ok(json!({ "apiKey": key }))
        }

        "ai:models" => {
            let (saved, saved_key) = {
                let data = state.store.data.lock().unwrap();
                let saved = data["settings"]["ai"].clone();
                let key = state.store.dec(saved["apiKeyEnc"].as_str().unwrap_or(""));
                (saved, key)
            };
            let config = crate::ai::resolve_request_config(&saved, Some(&payload), &saved_key);
            match crate::ai::list_models(
                &config.protocol,
                &config.base_url,
                &config.api_key,
                config.idle_timeout,
            )
            .await
            {
                Ok(ids) => ok(json!(ids)),
                Err(e) => err_msg(e),
            }
        }
        "ai:chat" => {
            let request_id = payload["requestId"].as_str().unwrap_or("").to_string();
            if request_id.is_empty() {
                return err_msg("缺少 AI 请求标识");
            }
            let (saved, saved_key) = {
                let data = state.store.data.lock().unwrap();
                let saved = data["settings"]["ai"].clone();
                let key = state.store.dec(saved["apiKeyEnc"].as_str().unwrap_or(""));
                (saved, key)
            };
            let config = crate::ai::resolve_request_config(
                &saved,
                payload.get("ai").filter(|value| value.is_object()),
                &saved_key,
            );
            if config.base_url.is_empty() {
                return err_msg("未配置 API Base URL,请先在 AI 设置中填写");
            }
            let registration = match RequestRegistration::new(
                state.ai_aborts.clone(),
                request_id.clone(),
                "AI 请求标识已存在",
            ) {
                Ok(registration) => registration,
                Err(error) => return err_msg(error),
            };
            let flag = registration.flag.clone();
            let request_id2 = request_id.clone();
            let app_err = app.clone();
            tokio::spawn(async move {
                // 流式任务与前端之间只有事件一条通道:Err 若在这里被吞掉,
                // 前端会永远停在"生成中…"(表现为"配置后对话无响应"),必须转成 ai:error。
                if let Err(e) = crate::ai::chat_stream_with_tools(
                    app.clone(),
                    request_id2.clone(),
                    config.protocol,
                    config.base_url,
                    config.api_key,
                    config.model,
                    payload["messages"].clone(),
                    payload["tools"].clone(),
                    config.max_tokens,
                    config.reasoning_params,
                    config.idle_timeout,
                    flag,
                )
                .await
                {
                    let (code, message) = match e.strip_prefix(crate::ai::TOOLS_UNSUPPORTED) {
                        Some(rest) => (json!("tools_unsupported"), rest.to_string()),
                        None => (Value::Null, e),
                    };
                    crate::ai::emit_evt(
                        &app_err,
                        "ai:error",
                        json!({ "requestId": request_id2.clone(), "message": message, "code": code }),
                    );
                }
                drop(registration);
            });
            ok(json!({ "requestId": request_id }))
        }
        "ai:abort" => {
            let rid = payload["requestId"].as_str().unwrap_or("").to_string();
            if let Some(flag) = state.ai_aborts.lock().unwrap().get(&rid) {
                flag.store(true, std::sync::atomic::Ordering::Relaxed);
            }
            ok(json!(null))
        }
        // AI 主机工具：结果统一放在 data 里，status 字段区分完成/待确认/出错。
        // (`ai:tool-exec` 需要具体 runtime 的 AppHandle,在 nebula_invoke 包装层分发)
        "ai:tool-cancel" => ok(crate::ai_tools::tool_cancel(&payload)),
        "ai:tool-audit" => ok(crate::ai_tools::tool_audit(&state, &payload).await),
        "ai:rollback-edit" => ok(crate::ai_tools::rollback_edit(&state, &payload).await),
        "ai:guard-classify" => ok(crate::ai_tools::guard_classify(&payload)),

        // ---- AI 会话历史 / 路径守卫 / 凭据脱敏 ----
        // 这几条是纯数据分支（不碰 app / 窗口 / 对话框），统一走 ai_data_invoke ——
        // 单元测试可以直接传 &AppState 覆盖，不必构造 Tauri runtime。
        "ai:threads" | "ai:threadsSave" | "ai:threadsDelete" | "ai:threadsClear"
        | "ai:guard-path" | "ai:redact" => ai_data_invoke(state, channel.as_str(), &payload)
            .unwrap_or_else(|| err_msg("未知的 AI 数据命令")),
        // 导出 Markdown:测试模式落 NEBULA_TEST_SAVE_PATH(由 ai_data_invoke 处理)，
        // 否则走系统保存对话框。
        "ai:threadsExport" => {
            if let Some(res) = ai_data_invoke(state, channel.as_str(), &payload) {
                return res;
            }
            let markdown = payload["markdown"].as_str().unwrap_or("");
            let name = payload["defaultName"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| "ai-thread.md".to_string());
            match rfd::AsyncFileDialog::new()
                .set_file_name(&name)
                .add_filter("Markdown", &["md"])
                .save_file()
                .await
            {
                Some(f) => {
                    let path = f.path().to_string_lossy().to_string();
                    std::fs::write(&path, markdown).map_err(|e| e.to_string())?;
                    ok(json!({ "path": path }))
                }
                None => ok(json!(null)),
            }
        }

        "dialog:pickKey" => {
            if state.test_mode {
                if let Ok(p) = std::env::var("NEBULA_TEST_PICK_KEY") {
                    let content = std::fs::read_to_string(&p).unwrap_or_default();
                    return ok(json!({ "path": p, "content": content }));
                }
            }
            match rfd::AsyncFileDialog::new()
                .set_title("选择私钥文件")
                .pick_file()
                .await
            {
                Some(f) => {
                    let path = f.path().to_string_lossy().to_string();
                    match std::fs::read_to_string(&path) {
                        Ok(content) => ok(json!({ "path": path, "content": content })),
                        Err(e) => err_msg(e),
                    }
                }
                None => ok(json!(null)),
            }
        }
        "dialog:pickAnyFile" => {
            if state.test_mode {
                if let Ok(paths) = std::env::var("NEBULA_TEST_PICK_PATHS") {
                    return ok(json!(paths
                        .split(':')
                        .filter(|s| !s.is_empty())
                        .collect::<Vec<_>>()));
                }
            }
            match rfd::AsyncFileDialog::new()
                .set_title("选择要上传的文件")
                .pick_files()
                .await
            {
                Some(files) => ok(json!(files
                    .iter()
                    .map(|f| f.path().to_string_lossy().to_string())
                    .collect::<Vec<_>>())),
                None => ok(json!(null)),
            }
        }
        // 选择单个 .cast 录像文件(回放器「打开本地文件」用)
        "dialog:pickCast" => {
            if state.test_mode {
                if let Ok(p) = std::env::var("NEBULA_TEST_PICK_CAST") {
                    return ok(json!(p));
                }
            }
            match rfd::AsyncFileDialog::new()
                .set_title("选择 .cast 录像文件")
                .add_filter("Asciicast 录像", &["cast"])
                .pick_file()
                .await
            {
                Some(f) => ok(json!(f.path().to_string_lossy().to_string())),
                None => ok(json!(null)),
            }
        }
        "dialog:saveFile" => {
            let default_name = payload["defaultName"].as_str().unwrap_or("");
            if state.test_mode {
                if let Ok(p) = std::env::var("NEBULA_TEST_SAVE_PATH") {
                    return ok(json!(p));
                }
            }
            match rfd::AsyncFileDialog::new()
                .set_file_name(default_name)
                .save_file()
                .await
            {
                Some(f) => ok(json!(f.path().to_string_lossy().to_string())),
                None => ok(json!(null)),
            }
        }
        // 选择目录(文件夹下载/批量下载的目标根目录/设置目录等)
        "dialog:pickDirectory" => {
            if state.test_mode {
                if let Ok(p) = std::env::var("NEBULA_TEST_PICK_DIR") {
                    return ok(json!(p));
                }
            }
            let mut dialog = rfd::AsyncFileDialog::new().set_title("选择目标文件夹");
            if let Some(default_dir) = payload["defaultPath"]
                .as_str()
                .or_else(|| payload["path"].as_str())
            {
                let p = std::path::Path::new(default_dir.trim());
                if p.is_dir() {
                    dialog = dialog.set_directory(p);
                } else if let Some(parent) = p.parent() {
                    if parent.is_dir() {
                        dialog = dialog.set_directory(parent);
                    }
                }
            }
            match dialog.pick_folder().await {
                Some(f) => ok(json!(f.path().to_string_lossy().to_string())),
                None => ok(json!(null)),
            }
        }

        // 自动升级 5 条通道需要具体 runtime 的 AppHandle,在 nebula_invoke 包装层分发。
        _ => err_msg(format!("IPC 通道未授权: {}", channel)),
    }
}

/// 从 IPC payload 里取本次要读的文件路径集合:
/// `source: "ssh_config"` → 本机 `~/.ssh/config`;否则 `paths` 数组优先,其次单个 `path`。
fn configured_import_paths(payload: &Value) -> Result<Vec<String>, String> {
    if payload["source"].as_str() == Some("ssh_config") {
        return crate::host_io::default_ssh_config_path().map(|p| vec![p]);
    }
    let mut out: Vec<String> = Vec::new();
    if let Some(list) = payload["paths"].as_array() {
        for p in list {
            if let Some(s) = p.as_str().filter(|s| !s.is_empty()) {
                out.push(s.to_string());
            }
        }
    }
    if out.is_empty() {
        if let Some(p) = payload["path"].as_str().filter(|s| !s.is_empty()) {
            out.push(p.to_string());
        }
    }
    Ok(out)
}

/// 适配后给导入弹框显示的元信息。第三方配置没有 Nebula 的 version/credentials,
/// 用转换后的主机数替代,`encryption` 恒为 none(离线解不开的凭据在 warnings 里说)。
fn import_file_meta_adapted(src: &host_io::AdaptedSource, first_path: &str) -> Value {
    if src.passthrough {
        return import_file_meta(first_path, &src.text);
    }
    let count = serde_json::from_str::<Value>(&src.text)
        .ok()
        .and_then(|v| v["hosts"].as_array().map(|a| a.len()))
        .unwrap_or(0);
    let name = if src.paths.len() > 1 {
        format!("{} 个配置文件", src.paths.len())
    } else {
        std::path::Path::new(first_path)
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| first_path.to_string())
    };
    json!({
        "name": name,
        "bytes": src.bytes,
        "exportedAt": Value::Null,
        "version": 4,
        "encryption": "none",
        "count": count,
    })
}

/// `hosts:importInspect` 的数据层时序:读一次文件 → 适配 → 算指纹 → 预检。
///
/// 抽成函数只是为了让验收用例能驱动真实时序(预检之后文件被换掉),而不是只测
/// 读文件/算指纹两个纯函数 —— TOCTOU 的现场就在这条命令里。
pub fn import_inspect_paths(
    store: &Store,
    paths: &[String],
    passphrase: Option<&str>,
) -> Result<Value, String> {
    let src = host_io::adapt_paths(paths)?;
    let first = paths.first().cloned().unwrap_or_default();
    let base = json!({
        "path": first,
        "paths": src.paths,
        // F-04:落盘时要把这个指纹原样带回来,不一致就拒绝写入。
        "digest": src.digest,
        "bytes": src.bytes,
        // 来源格式与预检提示:nebula | ssh_config | xshell
        "format": src.format.as_str(),
        "warnings": src.warnings,
        "file": import_file_meta_adapted(&src, &first),
    });
    match store.inspect_hosts_detailed(&src.text, passphrase) {
        Ok(inspect) => {
            let mut out = base;
            out["inspect"] = inspect;
            Ok(out)
        }
        // 旧版口令文件:先回信号,让前端在同一张卡里补口令,不要当错误
        Err(e) if e == "NEEDS_PASSPHRASE" => {
            let mut out = base;
            out["needsPassphrase"] = json!(true);
            Ok(out)
        }
        Err(e) => Err(e),
    }
}

/// `hosts:importApply` 的数据层时序(设计 §10.3 第 1 步):
/// 先真的再读一次文件(前端缓存的内容永远不信任),再核对指纹,
/// 最后在 Store 里按决策落盘。指纹不符 → `E_FILE_CHANGED`,库一个字节都不动。
pub fn import_apply_paths(
    store: &Store,
    paths: &[String],
    passphrase: Option<&str>,
    decisions: &Value,
    allow_partial: bool,
    digest: Option<&str>,
) -> Result<Value, String> {
    let src = host_io::adapt_paths(paths)?;
    host_io::verify_digest_value(digest, &src.digest)?;
    let first = paths.first().cloned().unwrap_or_default();
    match store.apply_hosts_with(&src.text, passphrase, decisions, allow_partial) {
        Ok(r) => Ok(json!({
            "path": first,
            "paths": src.paths,
            "format": src.format.as_str(),
            "warnings": src.warnings,
            "result": r,
        })),
        Err(e) if e == "NEEDS_PASSPHRASE" => Ok(json!({ "needsPassphrase": true, "path": first })),
        Err(e) => Err(e),
    }
}

/// 单文件入口(保持既有验收用例与调用方签名不变)。
pub fn import_inspect_path(
    store: &Store,
    path: &str,
    passphrase: Option<&str>,
) -> Result<Value, String> {
    import_inspect_paths(store, &[path.to_string()], passphrase)
}

/// 单文件落盘入口(同上)。
pub fn import_apply_path(
    store: &Store,
    path: &str,
    passphrase: Option<&str>,
    decisions: &Value,
    allow_partial: bool,
    digest: Option<&str>,
) -> Result<Value, String> {
    import_apply_paths(
        store,
        &[path.to_string()],
        passphrase,
        decisions,
        allow_partial,
        digest,
    )
}

/// 导入弹框显示用的文件元信息(不读进内存之外的东西)。
fn import_file_meta(path: &str, text: &str) -> Value {
    let parsed: Value =
        serde_json::from_str(host_io::strip_bom(text)).unwrap_or_else(|_| json!({}));
    let encrypted = if parsed["credentials"]["alg"].as_str() == Some("passphrase-scrypt/v1") {
        "passphrase"
    } else if parsed["credentials"]["alg"].as_str().is_some() {
        "builtin"
    } else if parsed["credentials"].as_str().is_some() {
        "passphrase"
    } else {
        "none"
    };
    json!({
        "name": std::path::Path::new(path)
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default(),
        "bytes": text.len(),
        "exportedAt": parsed["exportedAt"],
        "version": parsed["version"].as_u64().unwrap_or(1),
        "encryption": encrypted,
        "count": parsed["hosts"]
            .as_array()
            .or_else(|| parsed.as_array())
            .map(|a| a.len())
            .unwrap_or(0),
    })
}

/// SFTP 通道死亡特征:缓存通道挂在已死/半死的子通道上时,russh-sftp 的
/// 每请求 10s(现为 30s)超时报 "Timeout",事件循环 EOF 后发送端仍开放则报
/// "session closed"。命中即丢缓存重试一次,新请求自动重新协商通道。
fn sftp_channel_dead(e: &str) -> bool {
    e.contains("Timeout") || e.contains("session closed") || e.contains("UnexpectedEof")
}

async fn sftp_op<R, F, Fut>(
    state: &AppState,
    app: tauri::AppHandle<R>,
    payload: &Value,
    f: F,
) -> Result<Value, String>
where
    R: tauri::Runtime + 'static,
    F: Fn(Arc<russh_sftp::client::SftpSession>, tauri::AppHandle<R>, String, Value) -> Fut + Clone,
    Fut: std::future::Future<Output = Result<Value, String>>,
{
    let sid = payload["sessionId"].as_str().unwrap_or("").to_string();
    let payload = payload.clone();
    // 统一信封:前端 api() 要求 {ok:true,data:...},失败时要求 {ok:false,error}。
    // 此前这里直接返回裸数据,导致文件面板所有操作都被判为失败(报"调用失败")。
    let sftp = match state.ssh.open_sftp(&sid).await {
        Ok(s) => s,
        Err(e) => return err_msg(e),
    };
    match f(sftp, app.clone(), sid.clone(), payload.clone()).await {
        Ok(data) => ok(data),
        Err(e) if sftp_channel_dead(&e) => {
            // 自愈:通道僵死(连接本身正常)→ 丢缓存重建后重试一次;
            // 重试仍失败才报给前端。各操作均幂等:下载/打开重建本地临时文件,
            // 上传走 .part + rename,列目录/stat 只读。
            state.ssh.forget_sftp(&sid).await;
            let sftp = match state.ssh.open_sftp(&sid).await {
                Ok(s) => s,
                Err(e2) => return err_msg(e2),
            };
            match f(sftp, app, sid, payload).await {
                Ok(data) => ok(data),
                Err(_) => err_msg(e),
            }
        }
        Err(e) => err_msg(e),
    }
}

/// 外链白名单:只放行 http/https。
/// 这里**不能**按域名收敛:终端输出里的链接、AI 回复里的链接都是用户自己要打开的
/// 任意站点(此前只放行三个云控制台域名,导致终端里点链接一律被拒)。
/// 真正的防线是协议:拒绝 file:/javascript:/data: 等会让系统用其它处理程序
/// 或内联执行的协议,以及带控制字符/首尾空白的畸形输入。
pub fn is_allowed_external_url(url: &str) -> bool {
    if url.is_empty() || url.trim() != url || url.chars().any(|c| c.is_control()) {
        return false;
    }
    match tauri::Url::parse(url) {
        Ok(u) => matches!(u.scheme(), "http" | "https") && u.host_str().is_some(),
        Err(_) => false,
    }
}

/// 云实例默认名:{云}-{区域}-{IP}。仅在实例没有名字时使用。
fn default_cloud_name(it: &Value) -> Value {
    let provider = it["cloud"]["provider"].as_str().unwrap_or("");
    let vendor = match provider {
        "lighthouse" => "腾讯轻量",
        "tencent" | "cvm" => "腾讯云",
        "aliyun" => "阿里云",
        other => other,
    };
    let region = it["cloud"]["region"].as_str().unwrap_or("");
    let ip = it["host"].as_str().unwrap_or("");
    json!(format!("{}-{}-{}", vendor, region, ip))
}

async fn wait_for_cancel(flag: &std::sync::atomic::AtomicBool) {
    while !flag.load(std::sync::atomic::Ordering::Acquire) {
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
}

fn batch_test_export_path(
    directory: Option<std::ffi::OsString>,
    default_name: &str,
) -> Option<std::path::PathBuf> {
    directory
        .filter(|dir| !dir.is_empty())
        .map(|dir| std::path::PathBuf::from(dir).join(default_name))
}

/// The picker is the only authority for the destination; payload paths/names are ignored.
/// Taking owned JSON before awaiting the picker also preserves the frontend snapshot.
async fn export_batch_results<F, Fut>(payload: &Value, pick_path: F) -> Result<Value, String>
where
    F: FnOnce(String) -> Fut,
    Fut: std::future::Future<Output = Option<std::path::PathBuf>>,
{
    let snapshot = payload["json"]
        .as_str()
        .ok_or_else(|| "缺少批量结果 JSON".to_string())?
        .to_string();
    let results: Value =
        serde_json::from_str(&snapshot).map_err(|e| format!("批量结果 JSON 无效: {e}"))?;
    let rows = results
        .as_array()
        .filter(|rows| rows.iter().all(Value::is_object))
        .ok_or_else(|| "批量结果必须是 JSON 对象数组".to_string())?;
    let count = rows.len();
    let default_name = format!(
        "NebulaShell-batch-{}.json",
        chrono::Local::now().format("%Y-%m-%dT%H-%M-%S-%3f")
    );
    let Some(path) = pick_path(default_name).await else {
        return Ok(Value::Null);
    };
    tokio::fs::write(&path, snapshot)
        .await
        .map_err(|e| format!("写入批量结果失败 ({}): {e}", path.display()))?;
    Ok(json!({ "path": path.to_string_lossy(), "count": count }))
}

fn batch_output_result(code: i64, output: String, truncated: bool, original_bytes: usize) -> Value {
    json!({
        "ok": code == 0, "code": code, "retainedChars": output.chars().count(),
        "originalBytes": original_bytes, "output": output, "truncated": truncated,
        "outputLimitBytes": 1048576, "cancelled": false, "error": null,
    })
}

fn batch_exec<R: tauri::Runtime + 'static>(
    app: tauri::AppHandle<R>,
    state: &AppState,
    payload: &Value,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value, String>> + Send>> {
    let ssh = state.ssh.clone();
    let store = state.store.clone();
    let aborts = state.batch_aborts.clone();
    let payload = payload.clone();
    Box::pin(async move {
        let mut host_ids: Vec<String> = payload["hostIds"]
            .as_array()
            .map(|ids| {
                ids.iter()
                    .filter_map(|id| id.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        let mut seen = std::collections::HashSet::new();
        host_ids.retain(|id| seen.insert(id.clone()));
        if host_ids.is_empty() {
            return err_msg("请选择目标主机");
        }
        let command = payload["command"].as_str().unwrap_or("").trim().to_string();
        if command.is_empty() {
            return err_msg("请输入命令");
        }
        let request_id = payload["requestId"]
            .as_str()
            .filter(|id| !id.is_empty())
            .map(String::from)
            .unwrap_or_else(uid);
        let registration =
            match RequestRegistration::new(aborts, request_id.clone(), "批量任务标识已存在")
            {
                Ok(registration) => registration,
                Err(error) => return err_msg(error),
            };
        let cancelled = registration.flag.clone();
        let targets: Vec<_> = host_ids
            .into_iter()
            .map(|id| {
                let full = store.host_full(&id);
                (id, full)
            })
            .collect();
        let timeout_ms = payload["timeoutMs"]
            .as_u64()
            .unwrap_or(30000)
            .clamp(1000, 600000);
        let parallel = payload["maxParallel"].as_u64().unwrap_or(5).clamp(1, 10) as usize;
        let semaphore = Arc::new(tokio::sync::Semaphore::new(parallel));
        let mut tasks = Vec::new();
        for (host_id, full) in targets {
            let app = app.clone();
            let ssh = ssh.clone();
            let semaphore = semaphore.clone();
            let cancelled = cancelled.clone();
            let command = command.clone();
            let request_id = request_id.clone();
            tasks.push(tokio::spawn(async move {
                let session_id = format!("batch-{}", uid());
                let started = std::time::Instant::now();
                let label = full.as_ref().map(|host| format!("{}@{}", host["username"].as_str().unwrap_or("root"), host["host"].as_str().unwrap_or(""))).unwrap_or_else(|_| host_id.clone());
                let work = async {
                    let _permit = semaphore.acquire_owned().await.map_err(|e| e.to_string())?;
                    if cancelled.load(std::sync::atomic::Ordering::Acquire) { return Err("已取消".to_string()); }
                    let host = full?;
                    // `timeout_ms` 是这台主机的**总**预算(连接 + 执行):两段共用
                    // 同一个 deadline,连接耗时已吃满时不再继续执行命令。
                    // 连接阶段用外层超时(此时还没有任何通道);执行阶段走
                    // exec_limited_timeout —— 外层 timeout 取消 exec 会把已开通道
                    // 裸 drop,服务端的 MaxSessions 名额就永久少一个。
                    let deadline = tokio::time::Instant::now()
                        + std::time::Duration::from_millis(timeout_ms);
                    tokio::time::timeout_at(
                        deadline,
                        ssh.connect(app.clone(), host, session_id.clone()),
                    )
                    .await
                    .map_err(|_| "连接或执行超时".to_string())??;
                    let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                    if remaining.is_zero() {
                        return Err("连接或执行超时".to_string());
                    }
                    ssh.exec_limited_timeout(&session_id, &command, 1024 * 1024, remaining)
                        .await
                };
                let result = tokio::select! {
                    biased;
                    _ = wait_for_cancel(&cancelled) => Err("已取消".to_string()),
                    result = work => result,
                };
                ssh.disconnect(&session_id).await;
                let ms = started.elapsed().as_millis() as u64;
                let mut out = match result {
                    Ok((code, output, truncated, original_bytes)) => batch_output_result(code, output, truncated, original_bytes),
                    Err(error) => json!({ "ok": false, "code": null, "output": "", "retainedChars": 0, "originalBytes": null, "outputLimitBytes": 1048576, "truncated": false, "cancelled": error == "已取消", "error": error }),
                };
                out["requestId"] = json!(request_id);
                out["hostId"] = json!(host_id);
                out["host"] = json!(label);
                out["ms"] = json!(ms);
                crate::ai::emit_evt(&app, "batch:progress", out.clone());
                out
            }));
        }
        let mut results = Vec::new();
        for task in tasks {
            match task.await {
                Ok(result) => results.push(result),
                Err(error) => results.push(json!({ "requestId": request_id, "ok": false, "error": format!("任务异常：{}", error) })),
            }
        }
        drop(registration);
        ok(json!(results))
    })
}

#[cfg(test)]
mod integration_tests {
    use super::*;

    // ---- 终端粘贴:原生剪贴板读取通道的返回体契约 ----

    #[test]
    fn clipboard_body_separates_platform_support_from_clipboard_content() {
        // 有原生通道 + 有文本
        assert_eq!(
            clipboard_body(true, Some("pwd\n")),
            json!({ "supported": true, "text": "pwd\n" })
        );
        // 有原生通道但剪贴板里没有文本:仍然是 supported,前端不得据此降级到
        // navigator.clipboard.readText()(那条路才会弹系统「Paste」气泡)
        assert_eq!(
            clipboard_body(true, None),
            json!({ "supported": true, "text": null })
        );
        // 没有原生通道:前端降级到浏览器剪贴板
        assert_eq!(
            clipboard_body(false, None),
            json!({ "supported": false, "text": null })
        );
    }

    // 原生读取只在 macOS 提供;其余平台由前端 navigator.clipboard 兜底。
    // 只断言非 macOS 的缺省行为:macOS 上有没有文本取决于用户剪贴板内容(可能为空或非文本),
    // 那种断言会在真机上随机红。
    #[cfg(not(target_os = "macos"))]
    #[test]
    fn clipboard_native_read_is_absent_off_macos() {
        assert!(
            crate::win32::read_clipboard_text().is_none(),
            "非 macOS 平台不得声称有原生剪贴板通道"
        );
    }

    #[test]
    fn external_url_allowlist_accepts_any_http_site_and_rejects_other_schemes() {
        // 终端/AI 里的链接是任意站点,不能按域名收敛
        assert!(is_allowed_external_url(
            "https://platform.deepseek.com/api_keys"
        ));
        assert!(is_allowed_external_url(
            "http://example.invalid/path?a=1&b=2"
        ));
        assert!(is_allowed_external_url(
            "https://console.cloud.tencent.com/cam/capi"
        ));
        // 非 http(s) 一律拒绝:会让系统交给别的处理程序或就地执行
        for bad in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "vbscript:msgbox(1)",
            "not a url",
            "",
            " https://example.invalid/",
            "https://",
            "https://example.invalid/\n",
        ] {
            assert!(!is_allowed_external_url(bad), "应拒绝: {bad:?}");
        }
    }

    struct BatchExportTempDir(std::path::PathBuf);

    impl BatchExportTempDir {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("nebula-batch-export-{}", uid()));
            std::fs::create_dir(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for BatchExportTempDir {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.0).ok();
        }
    }

    #[tokio::test]
    async fn batch_export_uses_safe_test_filename_and_preserves_retained_json() {
        let directory = BatchExportTempDir::new();
        let unselected = directory.0.join("unselected.json");
        std::fs::write(&unselected, "do not overwrite").unwrap();
        let snapshot = serde_json::to_string_pretty(&json!([{
            "hostId": "a", "output": format!("中🙂\n{}", "x".repeat(5000)),
            "truncated": true, "originalBytes": 2_000_000,
            "retainedChars": 5003, "outputLimitBytes": 1_048_576,
            "detail": "[输出已截断]", "code": 2, "error": "failed"
        }]))
        .unwrap();
        let payload = json!({
            "json": snapshot, "path": unselected, "defaultName": "../unselected.json"
        });
        let result = export_batch_results(&payload, |name| {
            assert!(name.starts_with("NebulaShell-batch-20"));
            assert!(name.ends_with(".json"));
            assert!(name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.'));
            std::future::ready(batch_test_export_path(
                Some(directory.0.clone().into_os_string()),
                &name,
            ))
        })
        .await
        .unwrap();
        let path = std::path::PathBuf::from(result["path"].as_str().unwrap());
        assert_eq!(path.parent(), Some(directory.0.as_path()));
        assert_eq!(result["count"], 1);
        assert_eq!(std::fs::read_to_string(path).unwrap(), snapshot);
        assert_eq!(
            std::fs::read_to_string(unselected).unwrap(),
            "do not overwrite"
        );
    }

    #[tokio::test]
    async fn batch_export_cancellation_is_null_and_writes_nothing() {
        let directory = BatchExportTempDir::new();
        let result = export_batch_results(&json!({ "json": "[]" }), |_| async { None })
            .await
            .unwrap();
        assert!(result.is_null());
        assert_eq!(std::fs::read_dir(&directory.0).unwrap().count(), 0);
        assert!(batch_test_export_path(None, "NebulaShell-batch.json").is_none());
        assert!(batch_test_export_path(Some("".into()), "NebulaShell-batch.json").is_none());
    }

    #[tokio::test]
    async fn batch_export_write_failure_is_reported() {
        let directory = BatchExportTempDir::new();
        let error = export_batch_results(&json!({ "json": "[]" }), |_| async {
            // A directory cannot be overwritten with JSON; only temporary paths are touched.
            Some(directory.0.clone())
        })
        .await
        .unwrap_err();
        assert!(error.contains("写入批量结果失败"));
        assert_eq!(std::fs::read_dir(&directory.0).unwrap().count(), 0);
    }

    #[tokio::test]
    async fn batch_export_invalid_snapshot_never_opens_picker() {
        for payload in [
            json!({}),
            json!({ "json": "not JSON" }),
            json!({ "json": "{}" }),
            json!({ "json": "[1]" }),
        ] {
            let result = export_batch_results(&payload, |_| async {
                panic!("invalid results must not open the picker")
            })
            .await;
            assert!(result.is_err());
        }
    }

    #[test]
    fn batch_metadata_distinguishes_retained_characters_from_total_bytes() {
        let result = batch_output_result(0, "中🙂".into(), true, 2_000_000);
        assert_eq!(result["retainedChars"], 2);
        assert_eq!(result["originalBytes"], 2_000_000);
        assert_eq!(result["outputLimitBytes"], 1_048_576);
        assert_eq!(result["truncated"], true);
        assert!(result.get("originalChars").is_none());
    }

    #[test]
    fn duplicate_request_ids_do_not_replace_original_abort_flag() {
        let registry = Arc::new(Mutex::new(HashMap::new()));
        let first = RequestRegistration::new(registry.clone(), "same".into(), "duplicate").unwrap();
        assert!(RequestRegistration::new(registry.clone(), "same".into(), "duplicate").is_err());
        assert!(Arc::ptr_eq(
            registry.lock().unwrap().get("same").unwrap(),
            &first.flag
        ));
        registry
            .lock()
            .unwrap()
            .get("same")
            .unwrap()
            .store(true, Ordering::Release);
        assert!(first.flag.load(Ordering::Acquire));
        drop(first);
        assert!(registry.lock().unwrap().is_empty());
        let next = RequestRegistration::new(registry.clone(), "same".into(), "duplicate").unwrap();
        assert!(!next.flag.load(Ordering::Acquire));
    }

    #[test]
    fn concurrent_duplicate_requests_have_exactly_one_owner() {
        let registry = Arc::new(Mutex::new(HashMap::new()));
        let barrier = Arc::new(std::sync::Barrier::new(8));
        let threads: Vec<_> = (0..8)
            .map(|_| {
                let registry = registry.clone();
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    let registration =
                        RequestRegistration::new(registry, "same".into(), "duplicate");
                    barrier.wait(); // Keep the winner registered until every attempt has completed.
                    registration.is_ok()
                })
            })
            .collect();
        let owners = threads
            .into_iter()
            .map(|thread| thread.join().unwrap())
            .filter(|owner| *owner)
            .count();
        assert_eq!(owners, 1);
        assert!(registry.lock().unwrap().is_empty());
    }

    #[test]
    fn request_cleanup_never_removes_a_replacement_and_cancels_dropped_work() {
        let registry = Arc::new(Mutex::new(HashMap::new()));
        let first = RequestRegistration::new(registry.clone(), "same".into(), "duplicate").unwrap();
        let first_flag = first.flag.clone();
        let replacement = Arc::new(AtomicBool::new(false));
        registry
            .lock()
            .unwrap()
            .insert("same".into(), replacement.clone());
        drop(first);
        assert!(first_flag.load(Ordering::Acquire));
        assert!(Arc::ptr_eq(
            registry.lock().unwrap().get("same").unwrap(),
            &replacement
        ));
    }

    #[tokio::test]
    async fn new_connection_generation_cancels_only_previous_attempt() {
        let lifecycle = ConnectionLifecycle::default();
        let old = lifecycle.begin();
        let new = lifecycle.begin();
        assert!(old.load(Ordering::Acquire));
        assert!(!new.load(Ordering::Acquire));
        lifecycle.cancel();
        tokio::time::timeout(std::time::Duration::from_secs(1), wait_for_cancel(&new))
            .await
            .unwrap();
        assert!(new.load(Ordering::Acquire));
    }

    #[tokio::test]
    async fn cancellation_interrupts_a_pending_forward_activation() {
        let lifecycle = Arc::new(ConnectionLifecycle::default());
        let token = lifecycle.begin();
        let activation = lifecycle.clone();
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let task = tokio::spawn(async move {
            let _activation = activation.activation.lock().await;
            started_tx.send(()).unwrap();
            tokio::select! {
                biased;
                _ = wait_for_cancel(&token) => {},
                _ = std::future::pending::<()>() => panic!("forward must not complete"),
            }
        });
        started_rx.await.unwrap();
        lifecycle.cancel();
        tokio::time::timeout(std::time::Duration::from_secs(1), task)
            .await
            .unwrap()
            .unwrap();
        assert!(lifecycle.activation.try_lock().is_ok());
    }

    #[tokio::test]
    async fn disconnect_invalidates_in_flight_activation_before_cleanup_lock() {
        let lifecycle = Arc::new(ConnectionLifecycle::default());
        let token = lifecycle.begin();
        let activating = lifecycle.activation.lock().await;
        let disconnecting = lifecycle.clone();
        let (cancelled_tx, cancelled_rx) = tokio::sync::oneshot::channel();
        let cleanup = tokio::spawn(async move {
            disconnecting.cancel();
            cancelled_tx.send(()).unwrap();
            let _activation = disconnecting.activation.lock().await;
        });
        cancelled_rx.await.unwrap();
        assert!(token.load(Ordering::Acquire));
        assert!(!cleanup.is_finished());
        drop(activating);
        cleanup.await.unwrap();
    }

    // ---- 会话录制契约:log:start 的 format 优先级 / 三段返回体的 format / 重复开始 ----

    #[test]
    fn log_start_format_prefers_payload_then_falls_back_to_settings() {
        use crate::session_log::LogFormat;
        // payload 显式传值优先(快捷键/命令面板可带 format)
        assert_eq!(resolve_start_format(Some("cast"), "text"), LogFormat::Cast);
        assert_eq!(resolve_start_format(Some("text"), "cast"), LogFormat::Text);
        assert_eq!(resolve_start_format(Some("raw"), "cast"), LogFormat::Raw);
        // 未传时沿用全局 settings.sessionLog.format
        assert_eq!(resolve_start_format(None, "cast"), LogFormat::Cast);
        assert_eq!(resolve_start_format(None, "raw"), LogFormat::Raw);
        assert_eq!(resolve_start_format(None, "text"), LogFormat::Text);
        // 未知值回落默认 cast(与设置页显示、config 默认值同口径),不 panic
        assert_eq!(resolve_start_format(None, "weird"), LogFormat::Cast);
    }

    #[test]
    fn log_start_settings_without_format_falls_back_to_cast() {
        use crate::session_log::LogFormat;
        // 老配置文件可能整个 sessionLog 对象缺 format 键:设置页显示 cast,
        // 手动录制就必须落 .cast,不能悄悄退回 .log 纯文本。
        assert_eq!(crate::session_log::DEFAULT_FORMAT, "cast");
        assert_eq!(settings_log_format(&serde_json::json!({})), "cast");
        assert_eq!(
            settings_log_format(&serde_json::json!({ "format": null })),
            "cast"
        );
        assert_eq!(
            settings_log_format(&serde_json::json!({ "sessionLog": { "timestamps": true } })),
            "cast"
        );
        assert_eq!(
            resolve_start_format(None, settings_log_format(&serde_json::json!({}))),
            LogFormat::Cast
        );
        // 显式选了 text / raw 的用户仍按自己的选择走
        assert_eq!(
            resolve_start_format(
                None,
                settings_log_format(&serde_json::json!({ "format": "text" }))
            ),
            LogFormat::Text
        );
        assert_eq!(
            settings_log_format(&serde_json::json!({ "format": "raw" })),
            "raw"
        );
    }

    // ---- 会话录像重命名 / 删除:活跃录制护栏 ----

    /// 建一个临时目录里的空文件,返回 canonical 路径(canonicalize 是护栏的比较基础)。
    fn touch_cast(tag: &str) -> (std::path::PathBuf, std::path::PathBuf) {
        let dir =
            std::env::temp_dir().join(format!("nebula-cast-guard-{tag}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join(format!("{tag}.cast"));
        std::fs::write(&file, "{\"version\": 2}\n").unwrap();
        let canonical = file.canonicalize().unwrap();
        (dir, canonical)
    }

    #[test]
    fn cast_guard_rejects_rename_and_delete_while_recording() {
        let (dir, playing) = touch_cast("playing");
        let (_, other) = touch_cast("other");
        // 活跃条目指向目标 → 两个命令共用的护栏给出同一句中文理由
        let reason = cast_busy_reason([(playing.as_path(), true)], &playing);
        assert_eq!(reason.as_deref(), Some(CAST_RECORDING_BUSY));
        assert_eq!(reason.as_deref(), Some("该录像正在录制中，请先停止录制"));
        // 非活跃条目(已停止录制)放行
        assert_eq!(
            cast_busy_reason([(playing.as_path(), false)], &playing),
            None
        );
        // 活跃的是别的文件,目标不受牵连
        assert_eq!(cast_busy_reason([(other.as_path(), true)], &playing), None);
        // 空日志表(没在录)放行
        let empty: [(&std::path::Path, bool); 0] = [];
        assert_eq!(cast_busy_reason(empty, &playing), None);
        std::fs::remove_file(&playing).ok();
        std::fs::remove_file(&other).ok();
        std::fs::remove_dir_all(&dir).ok();
    }

    /// 真实行为断言(取代旧的源码文本自读):活跃录制状态下经真实 IPC 分发调用
    /// `sessionLog:renameCast` / `deleteCast` 必须被拒绝,文件原样保留;停止录制后放行。
    #[tokio::test]
    async fn active_recording_rejects_rename_and_delete_through_ipc() {
        let dir =
            std::env::temp_dir().join(format!("nebula-cast-guard-ipc-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut state = AppState::for_test(dir.clone());
        // test_mode=false + 显式录像目录:让 sessionLog:* 真实扫描/操作这本临时目录
        state.test_mode = false;
        state
            .store
            .save_settings(&json!({ "sessionLog": { "dir": dir.to_string_lossy() } }))
            .unwrap();
        let live = dir.join("live.cast");
        std::fs::write(&live, "{\"version\": 2}\n").unwrap();
        let handle = std::fs::OpenOptions::new()
            .append(true)
            .open(&live)
            .unwrap();
        let entry = LogEntry::new(
            live.clone(),
            handle,
            crate::session_log::LogFormat::Cast,
            true,
            false,
            false,
            |_| {},
        )
        .unwrap();
        assert!(entry.active());
        state
            .logs
            .lock()
            .unwrap()
            .insert("sid-1".into(), entry.clone());
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap()
            .handle()
            .clone();
        let raw = live.to_string_lossy().to_string();

        let renamed = nebula_invoke_generic(
            app.clone(),
            &state,
            "sessionLog:renameCast".into(),
            json!({ "path": raw, "newName": "moved.cast" }),
        )
        .await
        .unwrap();
        assert_eq!(renamed["ok"], json!(false), "录制中重命名必须被拒绝");
        assert_eq!(renamed["error"], json!(CAST_RECORDING_BUSY));
        assert!(live.exists(), "被拒绝时不得动文件");

        let deleted = nebula_invoke_generic(
            app.clone(),
            &state,
            "sessionLog:deleteCast".into(),
            json!({ "path": raw }),
        )
        .await
        .unwrap();
        assert_eq!(deleted["ok"], json!(false), "录制中删除必须被拒绝");
        assert_eq!(deleted["error"], json!(CAST_RECORDING_BUSY));
        assert!(live.exists(), "被拒绝时不得删文件");

        // 停止录制后护栏放行:重命名真实生效
        entry.stop("test").unwrap();
        assert!(!entry.active());
        let ok = nebula_invoke_generic(
            app,
            &state,
            "sessionLog:renameCast".into(),
            json!({ "path": raw, "newName": "moved.cast" }),
        )
        .await
        .unwrap();
        assert_eq!(ok["ok"], json!(true), "停止录制后应允许重命名: {ok}");
        assert!(dir.join("moved.cast").exists());
        assert!(!live.exists());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn log_state_body_always_carries_format() {
        use crate::session_log::LogFormat;
        let cases = [
            (LogFormat::Cast, "cast"),
            (LogFormat::Text, "text"),
            (LogFormat::Raw, "raw"),
        ];
        for (format, text) in cases {
            let body = log_state_body(format, true, Some("/tmp/web_1.cast"), "web_1.cast", 42);
            assert_eq!(body["format"], text, "log:status 返回体缺 format");
            assert_eq!(body["active"], true);
            assert_eq!(body["file"], "/tmp/web_1.cast");
            assert_eq!(body["name"], "web_1.cast");
            assert_eq!(body["bytes"], 42);
            let stopped = log_state_body(format, false, Some("/tmp/web_1.cast"), "web_1.cast", 42);
            assert_eq!(stopped["format"], text, "log:stop 返回体缺 format");
            assert_eq!(stopped["active"], false);
        }
    }

    #[test]
    fn duplicate_start_message_names_the_running_file() {
        let msg = already_recording_message("web_2026-12-12_10-00-00.cast");
        assert!(msg.contains("正在录制中"), "错误文案没说明已在录制:{msg}");
        assert!(
            msg.contains("web_2026-12-12_10-00-00.cast"),
            "错误文案没带上正在写的文件:{msg}"
        );
        assert!(msg.contains("先停止"), "错误文案没给出下一步:{msg}");
    }

    // ---- log:start 查重:只拒绝「仍活跃」的条目,失活残留允许清理重建 ----

    #[test]
    fn duplicate_start_rejects_only_an_active_entry() {
        // 活跃条目(writer 还在写)→ 拒绝,并带上正在写的文件名
        let active = duplicate_start_reason(Some(("web_1.cast".to_string(), true)));
        let message = active.expect("活跃条目必须拒绝重复 log:start");
        assert!(message.contains("正在录制中"), "拒绝文案缺说明:{message}");
        assert!(message.contains("web_1.cast"), "拒绝文案缺文件名:{message}");

        // 失活残留(写错/收尾后条目没摘表)→ 放行,交给调用方清理后重建,
        // 否则该会话会被永久拒录(前端已无停止入口)。
        assert_eq!(
            duplicate_start_reason(Some(("web_1.cast".to_string(), false))),
            None,
            "失活残留被当成活跃条目拒绝,会话会被永久锁死"
        );

        // 表里没有条目 → 放行
        assert_eq!(duplicate_start_reason(None), None);
    }
}
