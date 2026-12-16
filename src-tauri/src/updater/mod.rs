//! 自动升级后端:检查 / 下载安装 / 会话保护重启 / 跳过版本 / 进度事件。
//!
//! 契约(与前端卡、CI 卡 1:1 锁定,见 t_5c964b0e):
//! - 5 条命令全部经 `nebula_invoke` 分发:`updater:status`、`updater:check`、
//!   `updater:download`、`updater:restart`、`updater:skip`;
//! - 进度事件名 `updater:progress`,经 `events::emit_evt` 落成 `updater__progress`
//!   (`nebula-shim.js` 负责 `:` ↔ `__` 映射);
//! - 发布配置(pubkey/endpoints/createUpdaterArtifacts)只在
//!   `src-tauri/tauri.release.conf.json`,主配置与 capabilities 零改动 ——
//!   所以编译期配置里没有有效 pubkey 时,插件根本不注册,status 直接 disabled。
//!
//! 会话保护:下载(Windows NSIS 会在安装前自行退出进程,on_before_exit 取消不了)
//! 与重启都必须复用 lib.rs 里关窗用的同一个 `should_block_close`,否则活跃 SSH
//! 会话会被无声强杀。

use crate::state::AppState;
use serde_json::{json, Value};
use std::time::Duration;
use tauri::Manager;
use tauri_plugin_updater::UpdaterExt;

mod proxy;
mod state;

#[cfg(test)]
mod tests;
#[cfg(test)]
mod tests_proxy;

pub use proxy::*;
pub use state::*;

use proxy::resolve_proxy;
#[cfg(test)]
use state::take_pending_slot;
use state::{Phase, ProgressEmitter};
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

/// 检查/下载的网络超时:卡住时宁可报错,也不要让 UI 永远停在 checking。
const NET_TIMEOUT: Duration = Duration::from_secs(30);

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

/// 把插件错误翻译成「可读中文摘要 + 原始详情」。摘要只按大类给,详情永远带原文。
/// 详情展开 `source()` 根因链并附上本次请求的代理命中状态(脱敏,不含账号密码)。
fn describe(error: &tauri_plugin_updater::Error, proxy: Option<&ProxyChoice>) -> (String, String) {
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
    (summary.to_string(), error_detail(error, proxy))
}

/// 错误详情:错误原文 + `source()` 根因链 + 代理命中状态(直连 / `scheme://host:port`)。
/// 所有 `scheme://userinfo@host` 一律脱敏,代理账号密码绝不进 UI/日志。
fn error_detail(error: &dyn std::error::Error, proxy: Option<&ProxyChoice>) -> String {
    let mut detail = error.to_string();
    let mut source = error.source();
    while let Some(cause) = source {
        let text = cause.to_string();
        if !text.is_empty() && !detail.contains(&text) {
            detail.push_str("\n  caused by: ");
            detail.push_str(&text);
        }
        source = cause.source();
    }
    detail.push_str("\n代理: ");
    match proxy {
        Some(choice) => detail.push_str(&format!("{} ({})", choice.display(), choice.source.id())),
        None => detail.push_str("直连"),
    }
    redact_credentials(&detail)
}

/// 更新源主机(取 `plugins.updater.endpoints` 第一条的 host),用于 NO_PROXY / 系统代理绕过匹配。
fn update_target_host(config: &tauri::Config) -> String {
    config
        .plugins
        .0
        .get("updater")
        .and_then(|updater| updater.get("endpoints"))
        .and_then(Value::as_array)
        .and_then(|endpoints| endpoints.first())
        .and_then(Value::as_str)
        .and_then(|endpoint| tauri::Url::parse(endpoint).ok())
        .and_then(|url| url.host_str().map(str::to_string))
        .unwrap_or_else(|| "github.com".to_string())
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

async fn build_updater(
    app: &tauri::AppHandle,
    proxy: Option<&str>,
) -> Result<(tauri_plugin_updater::Updater, Option<ProxyChoice>), String> {
    let mut builder = app.updater_builder().timeout(NET_TIMEOUT);
    // Windows 上 `download_and_install` 由插件自己 `std::process::exit(0)` 退出进程,
    // 取消不了,所以 on_before_exit 是唯一能落盘的时机;会话拦截必须更早(见 download)。
    let handle = app.clone();
    builder = builder.on_before_exit(move || flush_before_plugin_exit(&handle));
    let target_host = update_target_host(app.config());
    // resolve_proxy 返回的错误已含「代理地址无效 / 不支持的代理协议」前缀。
    let choice = resolve_proxy(proxy, &target_host).await?;
    if let Some(choice) = &choice {
        let url =
            tauri::Url::parse(&choice.url).map_err(|error| format!("代理地址无效:{error}"))?;
        builder = builder.proxy(url);
    }
    let updater = builder
        .build()
        .map_err(|error| describe(&error, choice.as_ref()).1)?;
    Ok((updater, choice))
}

/// 当前活跃会话数(SSH 已建立 + RDP + VNC)与进行中传输数。
async fn live_counts(state: &AppState) -> (usize, usize) {
    let transfers = crate::active_transfer_count(&state.transfers.list());
    let sessions = state.ssh.sessions.lock().await.len()
        + state.rdp.active_sessions()
        + state.vnc.active_sessions();
    (sessions, transfers)
}

/// 重启/安装前的落盘收尾:日志排空、RDP/VNC 断开、配置与会话历史写盘。
/// 调用后不得再持有任何锁 —— `app.restart()` 会直接退出进程。
pub async fn cleanup_before_exit(state: &AppState) {
    crate::stop_session_logs(state);
    state.rdp.disconnect_all().await;
    state.vnc.disconnect_all().await;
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
    let (updater, proxy_choice) = match build_updater(app, payload["proxy"].as_str()).await {
        Ok(built) => built,
        Err(detail) => {
            // 代理地址非法 / 插件构建失败:仍以快照回给前端(state=error),
            // check 的返回结构与 status 保持一致,前端不必为这类失败单独分支。
            state.updater.fail("无法初始化更新器".to_string(), detail);
            return Ok(snapshot(app, state));
        }
    };
    match updater.check().await {
        Ok(Some(update)) => {
            // 本次 check 实际选中的代理随 Update 一起缓存,download 报错复用同一份记录。
            state.updater.settle_available(update, proxy_choice);
            Ok(snapshot(app, state))
        }
        Ok(None) => {
            state.updater.settle_up_to_date();
            Ok(snapshot(app, state))
        }
        Err(error) => {
            let (summary, detail) = describe(&error, proxy_choice.as_ref());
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
    let Some((update, proxy_choice)) = state.updater.take_pending() else {
        return Err("没有待安装的更新，请先检查更新".to_string());
    };
    state.updater.set_phase(Phase::Downloading);
    // 代理记录直接复用 check() 时的选择:插件缓存在 update.proxy 里,下载走同一条代理;
    // 这里再 resolve_proxy(None) 会丢掉显式代理/重定向域,导致错误详情的「代理」失真。
    let mut progress = ProgressEmitter::new(app, update.version.clone());
    let bytes = match update
        .download(|len, total| progress.chunk(len, total), || {})
        .await
    {
        Ok(bytes) => bytes,
        Err(error) => {
            let (summary, detail) = describe(&error, proxy_choice.as_ref());
            state.updater.fail(summary, detail.clone());
            progress.emit("error");
            return Err(detail);
        }
    };
    progress.emit("installing");
    state.updater.set_phase(Phase::Installing);
    // Windows:install 拉起 NSIS 后进程即退出(不返回);Linux AppImage:替换包体后返回。
    // 解压/写盘是同步阻塞 IO，下放阻塞线程池。
    let install_version = update.version.clone();
    let install_result = tokio::task::spawn_blocking(move || update.install(&bytes)).await;
    let install = match install_result {
        Ok(result) => result,
        Err(join_error) => {
            // 阻塞任务 panic/取消：按安装失败上报，避免静默卡在 installing。
            let detail = format!("安装任务失败：{join_error}");
            state
                .updater
                .fail("更新安装失败".to_string(), detail.clone());
            progress.emit("error");
            return Err(detail);
        }
    };
    if let Err(error) = install {
        let (summary, detail) = describe(&error, proxy_choice.as_ref());
        state.updater.fail(summary, detail.clone());
        progress.emit("error");
        return Err(detail);
    }
    state.updater.set_phase(Phase::Ready);
    progress.emit("ready");
    Ok(json!({
        "blocked": false,
        "state": Phase::Ready.id(),
        "version": install_version,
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
