//! 自动升级后端:检查 / 下载安装 / 会话保护重启 / 跳过版本 / 进度事件。
//!
//! 契约(与前端卡、CI 卡 1:1 锁定,见 t_5c964b0e):
//! - 5 条命令全部经 `nebula_invoke` 分发:`updater:status`、`updater:check`、
//!   `updater:download`、`updater:restart`、`updater:skip`;
//! - 进度事件名 `updater:progress`,经 `ai::emit_evt` 落成 `updater__progress`
//!   (`nebula-shim.js` 负责 `:` ↔ `__` 映射);
//! - 发布配置(pubkey/endpoints/createUpdaterArtifacts)只在
//!   `src-tauri/tauri.release.conf.json`,主配置与 capabilities 零改动 ——
//!   所以编译期配置里没有有效 pubkey 时,插件根本不注册,status 直接 disabled。
//!
//! 会话保护:下载(Windows NSIS 会在安装前自行退出进程,on_before_exit 取消不了)
//! 与重启都必须复用 lib.rs 里关窗用的同一个 `should_block_close`,否则活跃 SSH
//! 会话会被无声强杀。

use crate::commands::AppState;
use serde_json::{json, Value};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::Manager;
use tauri_plugin_updater::{Update, UpdaterExt};

/// macOS 首发保守策略:Gatekeeper / quarantine 未经真机验证前不做应用内热更新,
/// 一律引导到下载页手动安装。真机确认不拦后把这里改成 `true` 即可放开。
pub const MACOS_HOT_UPDATE_ENABLED: bool = false;

/// 仓库发布页根(具体 tag 链接由 `release_tag_url` 拼接)。
pub const RELEASE_PAGE_URL: &str = "https://github.com/j9kkk/NebulaShell/releases";

/// 「最新版本」下载页(status.releaseUrl;不支持应用内更新时的降级入口)。
pub const RELEASE_LATEST_URL: &str = "https://github.com/j9kkk/NebulaShell/releases/latest";

/// 某个版本的 release 页:契约固定 `.../releases/tag/v<X.Y.Z>`。
/// 版本号可能带 `v` 前缀(清单/用户输入都可能),统一归一化后再拼。
pub fn release_tag_url(version: &str) -> String {
    let version = version.trim().trim_start_matches('v');
    format!("{RELEASE_PAGE_URL}/tag/v{version}")
}

/// 不支持应用内更新时的统一文案(前端原样展示)。
pub const MANUAL_INSTALL_HINT: &str = "当前安装包不支持应用内自动更新，请前往下载页手动安装";

/// 进度事件最短间隔:下载 100MB 会产生上千个 chunk,不节流会把 webview 事件总线刷爆。
const PROGRESS_INTERVAL: Duration = Duration::from_millis(200);

/// 检查/下载的网络超时:卡住时宁可报错,也不要让 UI 永远停在 checking。
const NET_TIMEOUT: Duration = Duration::from_secs(30);

/// 安装包形态。首发只对 NSIS 与 AppImage 开放热更新:
/// - `.deb` / `.rpm` 由包管理器持有文件,应用自己替换会与 dpkg/rpm 数据库不一致;
/// - macOS 见 `MACOS_HOT_UPDATE_ENABLED`。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Installer {
    WindowsNsis,
    LinuxAppImage,
    LinuxPkg,
    MacosApp,
    Unknown,
}

impl Installer {
    pub fn id(self) -> &'static str {
        match self {
            Installer::WindowsNsis => "windows-nsis",
            Installer::LinuxAppImage => "linux-appimage",
            Installer::LinuxPkg => "linux-pkg",
            Installer::MacosApp => "macos-app",
            Installer::Unknown => "unknown",
        }
    }

    /// 是否支持"下载 → 替换包体 → 重启"的应用内更新。
    pub fn hot_update_supported(self) -> bool {
        match self {
            Installer::WindowsNsis | Installer::LinuxAppImage => true,
            Installer::MacosApp => MACOS_HOT_UPDATE_ENABLED,
            Installer::LinuxPkg | Installer::Unknown => false,
        }
    }
}

/// 由「平台名 + 是否由 AppImage 启动」判定安装包形态。
/// 平台名取 `std::env::consts::OS`,与 status.platform 同一来源,避免两处漂移。
pub fn detect_installer(platform: &str, appimage: bool) -> Installer {
    match platform {
        "windows" => Installer::WindowsNsis,
        "macos" => Installer::MacosApp,
        "linux" if appimage => Installer::LinuxAppImage,
        "linux" => Installer::LinuxPkg,
        _ => Installer::Unknown,
    }
}

/// 当前进程是否由 AppImage 启动(AppImage 运行时注入 `APPIMAGE` 绝对路径)。
/// `.deb` / `.rpm` 安装与开发环境都没有该变量。
fn launched_from_appimage() -> bool {
    std::env::var_os("APPIMAGE").is_some_and(|value| !value.is_empty())
}

pub fn current_installer() -> Installer {
    detect_installer(std::env::consts::OS, launched_from_appimage())
}

/// 编译期合并进 `Context` 的 `plugins.updater` 配置。
/// `--config src-tauri/tauri.release.conf.json` 经 `TAURI_CONFIG` 合并进 codegen,
/// 因此本地 build / `tauri dev` / fork PR 里这里是 `None`。
pub fn pubkey_from_plugin_value(value: Option<&Value>) -> Option<String> {
    value
        .and_then(|config| config.get("pubkey"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|key| !key.is_empty())
        .map(str::to_string)
}

/// 公钥唯一事实源:配置里的 `plugins.updater.pubkey`(空白视作未配置)。
pub fn configured_pubkey(config: &tauri::Config) -> Option<String> {
    pubkey_from_plugin_value(config.plugins.0.get("updater"))
}

/// 是否启用自动升级:有可用公钥才注册插件。
/// 没公钥时插件自身的配置反序列化会失败(Config.pubkey 必填),所以不是"注册后禁用",
/// 而是压根不注册 —— 本地构建与 fork PR 因此完全不碰升级链路。
pub fn enabled_for(config: &tauri::Config) -> bool {
    configured_pubkey(config).is_some()
}

/// 代理选择:显式入参优先,其次 `HTTPS_PROXY` / `HTTP_PROXY`(含小写)。
/// `tauri-plugin-updater 2.9` 没有 2.11+ 的 system-proxy 特性,只能这样透传。
pub fn pick_proxy(explicit: Option<&str>, env: impl Fn(&str) -> Option<String>) -> Option<String> {
    if let Some(proxy) = explicit.map(str::trim).filter(|p| !p.is_empty()) {
        return Some(proxy.to_string());
    }
    ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]
        .iter()
        .filter_map(|key| env(key))
        .map(|value| value.trim().to_string())
        .find(|value| !value.is_empty())
}

fn resolve_proxy(explicit: Option<&str>) -> Option<String> {
    pick_proxy(explicit, |key| std::env::var(key).ok())
}

/// 会话保护的统一判定:下载(Windows)与重启都走 lib.rs 的 `should_block_close`,
/// 与关窗确认完全同一套规则 —— 只有一套"什么算不能静默退出"的语义。
pub fn session_guard(force: bool, transfers: usize, sessions: usize) -> Option<Blocked> {
    if crate::should_block_close(force, transfers, Some(sessions)) {
        Some(Blocked {
            sessions: sessions as i64,
            transfers,
        })
    } else {
        None
    }
}

/// 命中会话保护时的返回体(前端据此弹确认框,再以 `force: true` 重试)。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Blocked {
    pub sessions: i64,
    pub transfers: usize,
}

impl Blocked {
    fn to_json(self) -> Value {
        json!({ "blocked": true, "sessions": self.sessions, "transfers": self.transfers })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum Phase {
    #[default]
    Idle,
    Checking,
    UpToDate,
    Available,
    Downloading,
    Installing,
    Ready,
    Error,
}

impl Phase {
    fn id(self) -> &'static str {
        match self {
            Phase::Idle => "idle",
            Phase::Checking => "checking",
            Phase::UpToDate => "up-to-date",
            Phase::Available => "available",
            Phase::Downloading => "downloading",
            Phase::Installing => "installing",
            Phase::Ready => "ready",
            Phase::Error => "error",
        }
    }
}

#[derive(Debug, Clone)]
struct UpdateInfo {
    version: String,
    notes: Option<String>,
    pub_date: Option<String>,
    release_url: String,
}

impl UpdateInfo {
    fn from_update(update: &Update) -> Self {
        Self {
            version: update.version.clone(),
            notes: update.body.clone(),
            // 清单里的原始 pub_date 优先(ISO 8601);插件解析出的时间兜底。
            pub_date: update
                .raw_json
                .get("pub_date")
                .and_then(Value::as_str)
                .map(str::to_string)
                .or_else(|| update.date.map(|date| date.to_string())),
            release_url: release_tag_url(&update.version),
        }
    }

    fn to_json(&self) -> Value {
        json!({
            "version": self.version,
            "notes": self.notes,
            "pubDate": self.pub_date,
            "releaseUrl": self.release_url,
        })
    }
}

#[derive(Debug, Clone)]
struct ErrorInfo {
    summary: String,
    detail: String,
}

impl ErrorInfo {
    fn to_json(&self) -> Value {
        json!({ "summary": self.summary, "detail": self.detail })
    }
}

#[derive(Default)]
struct Inner {
    phase: Phase,
    update: Option<UpdateInfo>,
    /// 插件返回的 `Update` 缓存:下载时直接复用,不再拉一次 manifest。
    pending: Option<Update>,
    last_checked_at: Option<String>,
    error: Option<ErrorInfo>,
}

/// 更新器运行态。放进 `AppState`(进程级单例),由 `Mutex` 串行化。
#[derive(Default)]
pub struct UpdaterState {
    inner: Mutex<Inner>,
}

impl UpdaterState {
    fn with<R>(&self, f: impl FnOnce(&mut Inner) -> R) -> R {
        let mut inner = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        f(&mut inner)
    }

    /// 检查前占位:检查中/下载中/安装中一律不重入。
    /// 否则 `updater:check` 会把进行中的 `phase` 与 `pending` 覆写成新的检查结果,
    /// 下载线程与状态快照就会各说各话。返回 false 表示这次调用应当直接回当前快照。
    fn begin_check_if_idle(&self) -> bool {
        self.with(|inner| match inner.phase {
            Phase::Checking | Phase::Downloading | Phase::Installing => false,
            _ => {
                inner.phase = Phase::Checking;
                inner.error = None;
                true
            }
        })
    }

    fn settle_available(&self, update: Update) {
        let info = UpdateInfo::from_update(&update);
        self.with(|inner| {
            inner.phase = Phase::Available;
            inner.update = Some(info);
            inner.pending = Some(update);
            inner.last_checked_at = Some(now_rfc3339());
            inner.error = None;
        });
    }

    fn settle_up_to_date(&self) {
        self.with(|inner| {
            inner.phase = Phase::UpToDate;
            inner.update = None;
            inner.pending = None;
            inner.last_checked_at = Some(now_rfc3339());
            inner.error = None;
        });
    }

    fn fail(&self, summary: String, detail: String) {
        self.with(|inner| {
            inner.phase = Phase::Error;
            inner.error = Some(ErrorInfo { summary, detail });
            inner.last_checked_at = Some(now_rfc3339());
        });
    }

    fn set_phase(&self, phase: Phase) {
        self.with(|inner| inner.phase = phase);
    }

    /// 取走待安装的更新。安装失败后用户可以重新检查,所以这里不保留副本。
    fn take_pending(&self) -> Option<Update> {
        self.with(|inner| inner.pending.take())
    }
}

fn now_rfc3339() -> String {
    chrono::Local::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

/// 状态快照(updater:status 与 updater:check 同构)。
pub fn snapshot(app: &tauri::AppHandle, state: &AppState) -> Value {
    let enabled = enabled_for(app.config());
    let installer = current_installer();
    let (phase, update, last_checked_at, error) = state.updater.with(|inner| {
        (
            inner.phase,
            inner.update.clone(),
            inner.last_checked_at.clone(),
            inner.error.clone(),
        )
    });
    json!({
        "enabled": enabled,
        // 未启用时对外只报 disabled,不暴露内部残留状态(例如上次启用时的 available)
        "state": if enabled { phase.id() } else { "disabled" },
        "platform": std::env::consts::OS,
        "installer": installer.id(),
        "hotUpdateSupported": installer.hot_update_supported(),
        "currentVersion": env!("CARGO_PKG_VERSION"),
        "releaseUrl": RELEASE_LATEST_URL,
        "update": update.map(|info| info.to_json()),
        "skippedVersion": skipped_version(&state.store),
        "lastCheckedAt": last_checked_at,
        "error": error.map(|info| info.to_json()),
    })
}

/// 持久化的"跳过此版本"(存 `settings.skippedUpdateVersion`)。
pub fn skipped_version(store: &crate::config::Store) -> Option<String> {
    let data = store.data.lock().unwrap();
    data["settings"]["skippedUpdateVersion"]
        .as_str()
        .map(str::trim)
        .filter(|version| !version.is_empty())
        .map(str::to_string)
}

/// 写入 / 清除跳过版本并立即落盘(低频操作,不值得走去抖)。
pub fn set_skipped_version(store: &crate::config::Store, version: Option<&str>) {
    {
        let mut data = store.data.lock().unwrap();
        data["settings"]["skippedUpdateVersion"] = match version {
            Some(version) => json!(version),
            None => Value::Null,
        };
    }
    store.flush_now();
}

/// 进度事件(下载 chunk → webview)。节流:距上次发射不足 `PROGRESS_INTERVAL`
/// 且进度未到 100% 的 chunk 直接丢弃,只保留"定时刷新"与"最后一帧"。
struct ProgressEmitter {
    app: tauri::AppHandle,
    version: String,
    downloaded: u64,
    total: Option<u64>,
    started: Instant,
    last_emit: Option<Instant>,
}

impl ProgressEmitter {
    fn new(app: &tauri::AppHandle, version: String) -> Self {
        Self {
            app: app.clone(),
            version,
            downloaded: 0,
            total: None,
            started: Instant::now(),
            last_emit: None,
        }
    }

    fn chunk(&mut self, len: usize, total: Option<u64>) {
        self.downloaded += len as u64;
        if total.is_some() {
            self.total = total;
        }
        if self.due() {
            self.emit("downloading");
        }
    }

    fn due(&self) -> bool {
        match self.last_emit {
            None => true,
            Some(at) => at.elapsed() >= PROGRESS_INTERVAL || self.percent() == Some(100.0),
        }
    }

    fn percent(&self) -> Option<f64> {
        percent_of(self.downloaded, self.total)
    }

    fn bytes_per_sec(&self) -> f64 {
        let elapsed = self.started.elapsed().as_secs_f64();
        if elapsed < 0.05 {
            0.0
        } else {
            self.downloaded as f64 / elapsed
        }
    }

    fn emit(&mut self, phase: &str) {
        self.last_emit = Some(Instant::now());
        crate::ai::emit_evt(
            &self.app,
            "updater:progress",
            json!({
                "phase": phase,
                "downloaded": self.downloaded,
                "total": self.total,
                "percent": self.percent(),
                "bytesPerSec": self.bytes_per_sec(),
                "version": self.version,
            }),
        );
    }
}

/// 百分比:总长度未知(服务端没给 Content-Length)时为 None,前端显示不确定进度条。
pub fn percent_of(downloaded: u64, total: Option<u64>) -> Option<f64> {
    total
        .filter(|total| *total > 0)
        .map(|total| (downloaded as f64 / total as f64 * 100.0).clamp(0.0, 100.0))
}

/// 把插件错误翻译成「可读中文摘要 + 原始详情」。摘要只按大类给,详情永远带原文。
fn describe(error: &tauri_plugin_updater::Error) -> (String, String) {
    use tauri_plugin_updater::Error as E;
    let summary = match error {
        E::Minisign(_) | E::Base64(_) | E::SignatureUtf8(_) => "更新包签名校验失败",
        E::Reqwest(_) | E::Network(_) => "无法连接更新服务器（请检查网络或代理设置）",
        E::ReleaseNotFound | E::TargetNotFound(_) => "更新清单里没有当前平台的安装包",
        E::Serialization(_) => "更新清单解析失败",
        E::EmptyEndpoints => "未配置更新源地址",
        E::InsecureTransportProtocol => "更新源必须使用 https",
        E::UnsupportedArch | E::UnsupportedOs => "当前平台不支持自动更新",
        _ => "检查更新失败",
    };
    (summary.to_string(), error.to_string())
}

/// Windows 安装器拉起前的最后落盘。`on_before_exit` 是同步钩子,只能做不 await 的收尾:
/// 日志排空 + 配置/会话历史写盘。
///
/// 插件在 `updater_builder()` 里默认注册的就是 `app.cleanup_before_exit()`,而
/// `.on_before_exit(..)` 是 **replace** 语义,所以覆盖默认钩子后必须自己补回
/// `cleanup_before_exit()`,否则窗口/webview/资源表不会被清理(Windows 下还包括隐藏窗口)。
pub fn flush_before_plugin_exit(app: &tauri::AppHandle) {
    if let Some(state) = app.try_state::<AppState>() {
        crate::stop_session_logs(&state);
        state.store.flush_now();
        state.ai_threads.flush_now();
    }
    app.cleanup_before_exit();
}

fn build_updater(
    app: &tauri::AppHandle,
    proxy: Option<&str>,
) -> Result<tauri_plugin_updater::Updater, String> {
    let mut builder = app.updater_builder().timeout(NET_TIMEOUT);
    // Windows 上 `download_and_install` 由插件自己 `std::process::exit(0)` 退出进程,
    // 取消不了,所以 on_before_exit 是唯一能落盘的时机;会话拦截必须更早(见 download)。
    let handle = app.clone();
    builder = builder.on_before_exit(move || flush_before_plugin_exit(&handle));
    if let Some(proxy) = resolve_proxy(proxy) {
        let url = tauri::Url::parse(&proxy).map_err(|error| format!("代理地址无效:{error}"))?;
        builder = builder.proxy(url);
    }
    builder.build().map_err(|error| describe(&error).1)
}

/// 当前活跃会话数(SSH 已建立 + RDP)与进行中传输数。
async fn live_counts(state: &AppState) -> (usize, usize) {
    let transfers = crate::active_transfer_count(&state.transfers.list());
    let sessions = state.ssh.sessions.lock().await.len() + state.rdp.active_sessions();
    (sessions, transfers)
}

/// 重启/安装前的落盘收尾:日志排空、RDP 断开、配置与会话历史写盘。
/// 调用后不得再持有任何锁 —— `app.restart()` 会直接退出进程。
pub async fn cleanup_before_exit(state: &AppState) {
    crate::stop_session_logs(state);
    state.rdp.disconnect_all().await;
    state.store.flush_now();
    state.ai_threads.flush_now();
}

/// IPC 入口:commands.rs 只做信封包装,业务全在这里。
pub async fn handle(
    app: &tauri::AppHandle,
    state: &AppState,
    channel: &str,
    payload: &Value,
) -> Result<Value, String> {
    match channel {
        "updater:status" => Ok(snapshot(app, state)),
        "updater:check" => check(app, state, payload).await,
        "updater:download" => download(app, state, payload).await,
        "updater:restart" => restart(app, state, payload).await,
        "updater:skip" => skip(state, payload),
        other => Err(format!("未知的升级通道: {other}")),
    }
}

async fn check(app: &tauri::AppHandle, state: &AppState, payload: &Value) -> Result<Value, String> {
    // 开发/无 pubkey 构建:静默 disabled,绝不让 `tauri dev` 或本地 build 报红
    if !enabled_for(app.config()) {
        return Ok(snapshot(app, state));
    }
    // 检查中/下载中/安装中不重入:直接回当前快照,绝不覆写进行中的 phase 与 pending
    if !state.updater.begin_check_if_idle() {
        return Ok(snapshot(app, state));
    }
    let updater = match build_updater(app, payload["proxy"].as_str()) {
        Ok(updater) => updater,
        Err(detail) => {
            // 代理地址非法 / 插件构建失败:仍以快照回给前端(state=error),
            // check 的返回结构与 status 保持一致,前端不必为这类失败单独分支。
            state.updater.fail("无法初始化更新器".to_string(), detail);
            return Ok(snapshot(app, state));
        }
    };
    match updater.check().await {
        Ok(Some(update)) => {
            state.updater.settle_available(update);
            Ok(snapshot(app, state))
        }
        Ok(None) => {
            state.updater.settle_up_to_date();
            Ok(snapshot(app, state))
        }
        Err(error) => {
            let (summary, detail) = describe(&error);
            state.updater.fail(summary, detail);
            // 检查失败以快照形式回给前端(状态栏/设置页都要能显示 error 态),
            // 只有真正无法继续的操作才用业务错误。
            Ok(snapshot(app, state))
        }
    }
}

async fn download(
    app: &tauri::AppHandle,
    state: &AppState,
    payload: &Value,
) -> Result<Value, String> {
    let installer = current_installer();
    if !installer.hot_update_supported() {
        // 先判定再下载:绝不为了"发现不支持"先拉 100MB
        return Err(MANUAL_INSTALL_HINT.to_string());
    }
    let force = payload["force"].as_bool().unwrap_or(false);
    // Windows:插件在安装前自行退出进程,on_before_exit 无法取消退出,
    // 所以会话保护必须放在"开始下载之前"。
    if installer == Installer::WindowsNsis {
        let (sessions, transfers) = live_counts(state).await;
        if let Some(blocked) = session_guard(force, transfers, sessions) {
            return Ok(blocked.to_json());
        }
    }
    let Some(update) = state.updater.take_pending() else {
        return Err("没有待安装的更新，请先检查更新".to_string());
    };
    state.updater.set_phase(Phase::Downloading);
    let mut progress = ProgressEmitter::new(app, update.version.clone());
    let bytes = match update
        .download(|len, total| progress.chunk(len, total), || {})
        .await
    {
        Ok(bytes) => bytes,
        Err(error) => {
            let (summary, detail) = describe(&error);
            state.updater.fail(summary, detail.clone());
            progress.emit("error");
            return Err(detail);
        }
    };
    progress.emit("installing");
    state.updater.set_phase(Phase::Installing);
    // Windows:install 拉起 NSIS 后进程即退出(不返回);Linux AppImage:替换包体后返回。
    if let Err(error) = update.install(&bytes) {
        let (summary, detail) = describe(&error);
        state.updater.fail(summary, detail.clone());
        progress.emit("error");
        return Err(detail);
    }
    state.updater.set_phase(Phase::Ready);
    progress.emit("ready");
    Ok(json!({
        "blocked": false,
        "state": Phase::Ready.id(),
        "version": update.version,
    }))
}

async fn restart(
    app: &tauri::AppHandle,
    state: &AppState,
    payload: &Value,
) -> Result<Value, String> {
    let force = payload["force"].as_bool().unwrap_or(false);
    let (sessions, transfers) = live_counts(state).await;
    if let Some(blocked) = session_guard(force, transfers, sessions) {
        return Ok(blocked.to_json());
    }
    cleanup_before_exit(state).await;
    // 命令最末尾才重启:此时已无任何锁与未落盘数据。
    app.restart()
}

fn skip(state: &AppState, payload: &Value) -> Result<Value, String> {
    let version = payload["version"]
        .as_str()
        .map(str::trim)
        .filter(|version| !version.is_empty())
        .map(str::to_string);
    set_skipped_version(&state.store, version.as_deref());
    Ok(json!({ "skippedVersion": version }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn installer_detection_covers_every_shipped_form() {
        assert_eq!(detect_installer("windows", false), Installer::WindowsNsis);
        assert_eq!(detect_installer("linux", true), Installer::LinuxAppImage);
        assert_eq!(detect_installer("linux", false), Installer::LinuxPkg);
        assert_eq!(detect_installer("macos", false), Installer::MacosApp);
        assert_eq!(detect_installer("freebsd", false), Installer::Unknown);
        // 平台名与 installer id 一一对应,前端按字符串分支
        assert_eq!(Installer::WindowsNsis.id(), "windows-nsis");
        assert_eq!(Installer::LinuxAppImage.id(), "linux-appimage");
        assert_eq!(Installer::LinuxPkg.id(), "linux-pkg");
        assert_eq!(Installer::MacosApp.id(), "macos-app");
        assert_eq!(Installer::Unknown.id(), "unknown");
    }

    #[test]
    fn hot_update_support_is_conservative_on_first_release() {
        assert!(Installer::WindowsNsis.hot_update_supported());
        assert!(Installer::LinuxAppImage.hot_update_supported());
        // 包管理器持有的安装包不能应用内替换
        assert!(!Installer::LinuxPkg.hot_update_supported());
        // macOS 首发保守:常量关闭,真机验证后可一行放开
        assert!(!MACOS_HOT_UPDATE_ENABLED);
        assert!(!Installer::MacosApp.hot_update_supported());
        assert!(!Installer::Unknown.hot_update_supported());
    }

    #[test]
    fn pubkey_must_be_non_empty_to_enable_updater() {
        assert_eq!(
            pubkey_from_plugin_value(None),
            None,
            "主配置没有 plugins.updater"
        );
        assert_eq!(pubkey_from_plugin_value(Some(&json!({}))), None);
        assert_eq!(
            pubkey_from_plugin_value(Some(&json!({ "pubkey": "" }))),
            None,
            "发布配置的占位空串不能启用"
        );
        assert_eq!(
            pubkey_from_plugin_value(Some(&json!({ "pubkey": "   " }))),
            None,
            "纯空白视作未配置"
        );
        assert_eq!(
            pubkey_from_plugin_value(Some(&json!({ "pubkey": " RWQ...abc " }))),
            Some("RWQ...abc".to_string())
        );
    }

    #[test]
    fn session_guard_reuses_the_close_confirmation_rule() {
        // 与关窗完全同一套语义:force 放行;有会话/传输拦截;空闲放行
        assert_eq!(session_guard(false, 0, 0), None);
        assert_eq!(
            session_guard(false, 0, 2),
            Some(Blocked {
                sessions: 2,
                transfers: 0
            })
        );
        assert_eq!(
            session_guard(false, 3, 0),
            Some(Blocked {
                sessions: 0,
                transfers: 3
            })
        );
        assert_eq!(session_guard(true, 3, 2), None, "用户确认后放行");
        // 逐格对齐 lib.rs 的判定函数,防止两处规则漂移
        for force in [false, true] {
            for transfers in [0usize, 1, 4] {
                for sessions in [0usize, 1, 3] {
                    assert_eq!(
                        session_guard(force, transfers, sessions).is_some(),
                        crate::should_block_close(force, transfers, Some(sessions)),
                        "force={force} transfers={transfers} sessions={sessions}"
                    );
                }
            }
        }
    }

    #[test]
    fn blocked_payload_matches_frontend_contract() {
        let value = Blocked {
            sessions: 2,
            transfers: 1,
        }
        .to_json();
        assert_eq!(value["blocked"], json!(true));
        assert_eq!(value["sessions"], json!(2));
        assert_eq!(value["transfers"], json!(1));
    }

    #[test]
    fn release_tag_url_matches_the_contract() {
        // 契约:update.releaseUrl = .../releases/tag/v<X.Y.Z>(不能是 /latest/tag/...)
        assert_eq!(
            release_tag_url("0.12.3"),
            "https://github.com/j9kkk/NebulaShell/releases/tag/v0.12.3"
        );
        // 清单里带 v 前缀时不能拼出 /tag/vv0.12.3
        assert_eq!(
            release_tag_url("v0.12.3"),
            "https://github.com/j9kkk/NebulaShell/releases/tag/v0.12.3"
        );
        assert_eq!(
            release_tag_url("  0.12.3  "),
            "https://github.com/j9kkk/NebulaShell/releases/tag/v0.12.3"
        );
        // 状态快照里的降级入口仍是 /latest
        assert_eq!(
            RELEASE_LATEST_URL,
            "https://github.com/j9kkk/NebulaShell/releases/latest"
        );
    }

    #[test]
    fn check_never_overwrites_an_in_flight_download() {
        let updater = UpdaterState::default();
        // 空闲时可占位,并进入 checking
        assert!(updater.begin_check_if_idle());
        assert_eq!(updater.with(|inner| inner.phase), Phase::Checking);
        // 检查中重入必须被拒,状态保持 checking
        assert!(!updater.begin_check_if_idle());
        assert_eq!(updater.with(|inner| inner.phase), Phase::Checking);

        for busy in [Phase::Downloading, Phase::Installing] {
            updater.with(|inner| inner.phase = busy);
            assert!(
                !updater.begin_check_if_idle(),
                "{busy:?} 期间不得重入 check"
            );
            assert_eq!(
                updater.with(|inner| inner.phase),
                busy,
                "进行中的 {busy:?} 不能被 check 覆写成 checking"
            );
        }

        // 终态(以及 idle)之后允许重新检查
        for settled in [
            Phase::Idle,
            Phase::Available,
            Phase::UpToDate,
            Phase::Ready,
            Phase::Error,
        ] {
            updater.with(|inner| inner.phase = settled);
            assert!(updater.begin_check_if_idle(), "{settled:?} 之后应允许检查");
            assert_eq!(updater.with(|inner| inner.phase), Phase::Checking);
        }
    }

    #[test]
    fn proxy_prefers_explicit_then_environment() {
        let env = |key: &str| match key {
            "HTTPS_PROXY" => Some("  http://127.0.0.1:7890 ".to_string()),
            "http_proxy" => Some("http://127.0.0.1:1080".to_string()),
            _ => None,
        };
        assert_eq!(
            pick_proxy(Some("http://10.0.0.1:3128"), env).as_deref(),
            Some("http://10.0.0.1:3128"),
            "显式入参优先"
        );
        assert_eq!(
            pick_proxy(Some("   "), env).as_deref(),
            Some("http://127.0.0.1:7890"),
            "空白入参回退到环境变量,并去掉首尾空白"
        );
        assert_eq!(pick_proxy(None, |_| None), None);
    }

    #[test]
    fn percent_is_none_without_content_length() {
        assert_eq!(percent_of(0, None), None);
        assert_eq!(percent_of(5, Some(0)), None);
        assert_eq!(percent_of(0, Some(200)), Some(0.0));
        assert_eq!(percent_of(50, Some(200)), Some(25.0));
        assert_eq!(percent_of(400, Some(200)), Some(100.0), "越界收敛到 100");
    }

    #[test]
    fn skipped_version_round_trips_through_store() {
        let dir = std::env::temp_dir().join(format!(
            "nebula-updater-skip-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let store = crate::config::Store::load_plain(dir.clone());
        assert_eq!(skipped_version(&store), None);

        set_skipped_version(&store, Some("0.12.3"));
        assert_eq!(skipped_version(&store).as_deref(), Some("0.12.3"));
        // 已落盘:重新读一遍配置文件
        let reloaded = crate::config::Store::load_plain(dir.clone());
        assert_eq!(
            skipped_version(&reloaded).as_deref(),
            Some("0.12.3"),
            "skip 必须立即落盘"
        );

        set_skipped_version(&store, None);
        assert_eq!(skipped_version(&store), None);
        let cleared = crate::config::Store::load_plain(dir.clone());
        assert_eq!(skipped_version(&cleared), None, "清除也要落盘");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
