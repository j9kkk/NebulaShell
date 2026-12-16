use crate::state::AppState;
use serde_json::{json, Value};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri_plugin_updater::Update;

use super::proxy::ProxyChoice;
use super::{release_tag_url, skipped_version, RELEASE_LATEST_URL};

/// macOS 首发保守策略:Gatekeeper / quarantine 未经真机验证前不做应用内热更新,
/// 一律引导到下载页手动安装。真机确认不拦后把这里改成 `true` 即可放开。
pub const MACOS_HOT_UPDATE_ENABLED: bool = false;

/// 进度事件最短间隔:下载 100MB 会产生上千个 chunk,不节流会把 webview 事件总线刷爆。
const PROGRESS_INTERVAL: Duration = Duration::from_millis(200);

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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(super) enum Phase {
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
    pub(super) fn id(self) -> &'static str {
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
pub(super) struct Inner {
    pub(super) phase: Phase,
    update: Option<UpdateInfo>,
    /// 插件返回的 `Update` 缓存:下载时直接复用,不再拉一次 manifest。
    pending: Option<Update>,
    /// `check()` 时选中的代理:插件把它缓存在 `Update` 里,下载走的是同一条代理,
    /// 所以错误详情必须复用这份记录(与 `pending` 同生命周期),不能到 download 再重算。
    pub(super) pending_proxy: Option<ProxyChoice>,
    last_checked_at: Option<String>,
    error: Option<ErrorInfo>,
}

/// 取走待安装更新与本次检查实际使用的代理记录;两者同生共死。
pub(super) fn take_pending_slot<T>(
    pending: &mut Option<T>,
    proxy: &mut Option<ProxyChoice>,
) -> Option<(T, Option<ProxyChoice>)> {
    let proxy = proxy.take();
    pending.take().map(|item| (item, proxy))
}

/// 更新器运行态。放进 `AppState`(进程级单例),由 `Mutex` 串行化。
#[derive(Default)]
pub struct UpdaterState {
    inner: Mutex<Inner>,
}

impl UpdaterState {
    pub(super) fn with<R>(&self, f: impl FnOnce(&mut Inner) -> R) -> R {
        let mut inner = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        f(&mut inner)
    }

    /// 检查前占位:检查中/下载中/安装中一律不重入。
    /// 否则 `updater:check` 会把进行中的 `phase` 与 `pending` 覆写成新的检查结果,
    /// 下载线程与状态快照就会各说各话。返回 false 表示这次调用应当直接回当前快照。
    pub(super) fn begin_check_if_idle(&self) -> bool {
        self.with(|inner| match inner.phase {
            Phase::Checking | Phase::Downloading | Phase::Installing => false,
            _ => {
                inner.phase = Phase::Checking;
                inner.error = None;
                true
            }
        })
    }

    pub(super) fn settle_available(&self, update: Update, proxy: Option<ProxyChoice>) {
        let info = UpdateInfo::from_update(&update);
        self.with(|inner| {
            inner.phase = Phase::Available;
            inner.update = Some(info);
            inner.pending = Some(update);
            inner.pending_proxy = proxy;
            inner.last_checked_at = Some(now_rfc3339());
            inner.error = None;
        });
    }

    pub(super) fn settle_up_to_date(&self) {
        self.with(|inner| {
            inner.phase = Phase::UpToDate;
            inner.update = None;
            inner.pending = None;
            inner.pending_proxy = None;
            inner.last_checked_at = Some(now_rfc3339());
            inner.error = None;
        });
    }

    pub(super) fn fail(&self, summary: String, detail: String) {
        self.with(|inner| {
            inner.phase = Phase::Error;
            inner.error = Some(ErrorInfo { summary, detail });
            inner.last_checked_at = Some(now_rfc3339());
        });
    }

    pub(super) fn set_phase(&self, phase: Phase) {
        self.with(|inner| inner.phase = phase);
    }

    /// 取走待安装的更新与其实际使用的代理记录。安装失败后用户可以重新检查,所以这里不保留副本。
    pub(super) fn take_pending(&self) -> Option<(Update, Option<ProxyChoice>)> {
        self.with(|inner| take_pending_slot(&mut inner.pending, &mut inner.pending_proxy))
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
        "releaseDate": env!("NEBULA_RELEASE_DATE"),
        "releaseUrl": RELEASE_LATEST_URL,
        "update": update.map(|info| info.to_json()),
        "skippedVersion": skipped_version(&state.store),
        "lastCheckedAt": last_checked_at,
        "error": error.map(|info| info.to_json()),
    })
}

/// 进度事件(下载 chunk → webview)。节流:距上次发射不足 `PROGRESS_INTERVAL`
/// 且进度未到 100% 的 chunk 直接丢弃,只保留"定时刷新"与"最后一帧"。
pub(super) struct ProgressEmitter {
    app: tauri::AppHandle,
    version: String,
    downloaded: u64,
    total: Option<u64>,
    started: Instant,
    last_emit: Option<Instant>,
}

impl ProgressEmitter {
    pub(super) fn new(app: &tauri::AppHandle, version: String) -> Self {
        Self {
            app: app.clone(),
            version,
            downloaded: 0,
            total: None,
            started: Instant::now(),
            last_emit: None,
        }
    }

    pub(super) fn chunk(&mut self, len: usize, total: Option<u64>) {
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

    pub(super) fn emit(&mut self, phase: &str) {
        self.last_emit = Some(Instant::now());
        crate::events::emit_evt(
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
