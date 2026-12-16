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

/// 代理来源(写进错误详情,让用户一眼看出是直连还是走了哪一层代理)。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProxySource {
    Explicit,
    Env,
    System,
}

impl ProxySource {
    fn id(self) -> &'static str {
        match self {
            ProxySource::Explicit => "explicit",
            ProxySource::Env => "env",
            ProxySource::System => "system",
        }
    }
}

/// 解析后的代理:`url` 已规范化(缺 scheme 时补 `http://`),`display()` 脱敏不含账号密码。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProxyChoice {
    pub url: String,
    pub source: ProxySource,
}

/// 代理地址不可用原因:非法地址 vs 协议不支持(例如 socks,reqwest 未启 socks feature)。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProxyUrlError {
    Invalid,
    UnsupportedScheme,
}

impl ProxyChoice {
    fn new(raw: &str, source: ProxySource) -> Result<Self, ProxyUrlError> {
        classify_proxy_url(raw).map(|url| Self { url, source })
    }

    /// `scheme://host:port`(剥掉 userinfo),只用于错误详情/日志。
    pub fn display(&self) -> String {
        proxy_display(&self.url)
    }
}

/// 规范化代理地址:缺 scheme 的裸 `host:port` 补 `http://`,并要求有 host。
/// 只接受 `http` / `https`:项目里的 `reqwest` 未启用 `socks` feature,
/// 传入 `socks*://` 会在运行期以 `unsupported scheme` 必败,这里直接拒绝。
pub fn normalize_proxy_url(raw: &str) -> Option<String> {
    classify_proxy_url(raw).ok()
}

fn classify_proxy_url(raw: &str) -> Result<String, ProxyUrlError> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err(ProxyUrlError::Invalid);
    }
    let candidate = if raw.contains("://") {
        raw.to_string()
    } else {
        format!("http://{raw}")
    };
    let url = tauri::Url::parse(&candidate).map_err(|_| ProxyUrlError::Invalid)?;
    let scheme = url.scheme().to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return Err(ProxyUrlError::UnsupportedScheme);
    }
    url.host_str()
        .filter(|host| !host.is_empty())
        .ok_or(ProxyUrlError::Invalid)?;
    Ok(url.to_string())
}

/// 脱敏展示:只保留 `scheme://host[:port]`,不含 `user:pass@`。
pub fn proxy_display(url: &str) -> String {
    let trimmed = url.trim();
    let (scheme, rest) = match trimmed.split_once("://") {
        Some((scheme, rest)) => (scheme, rest),
        None => ("http", trimmed),
    };
    let authority = rest
        .split(|ch| matches!(ch, '/' | '?' | '#'))
        .next()
        .unwrap_or("");
    let host_port = authority.rsplit_once('@').map_or(authority, |(_, hp)| hp);
    if host_port.is_empty() {
        scheme.to_string()
    } else {
        format!("{scheme}://{host_port}")
    }
}

/// 代理选择:显式入参 → 环境变量(`HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY` 及小写,
/// 遵循 `NO_PROXY`)→ OS 系统代理(Windows 注册表 / macOS `scutil --proxy`)。
/// `tauri-plugin-updater 2.9` 没有 2.11+ 的 system-proxy 特性,只能自己探测后透传。
/// 只接受 http/https 代理(reqwest 未启用 socks feature,socks URL 运行期必败):
/// 显式入参非法/协议不支持返回明确错误;环境变量/系统代理里不支持的条目跳过。
pub fn pick_proxy_choice(
    explicit: Option<&str>,
    target_host: &str,
    env: impl Fn(&str) -> Option<String>,
    system: impl FnOnce() -> Option<String>,
) -> Result<Option<ProxyChoice>, String> {
    if let Some(raw) = explicit.map(str::trim).filter(|proxy| !proxy.is_empty()) {
        return match ProxyChoice::new(raw, ProxySource::Explicit) {
            Ok(choice) => Ok(Some(choice)),
            Err(ProxyUrlError::UnsupportedScheme) => {
                Err(format!("不支持的代理协议（仅支持 http/https）:{raw}"))
            }
            Err(ProxyUrlError::Invalid) => Err(format!("代理地址无效:{raw}")),
        };
    }
    match env_proxy_decision(&env, target_host) {
        // 命中 NO_PROXY 明确要求直连:不得再回退到 OS 系统代理。
        EnvDecision::Bypass => return Ok(None),
        EnvDecision::Choice(choice) => return Ok(Some(choice)),
        EnvDecision::Absent => {}
    }
    Ok(system().and_then(|raw| ProxyChoice::new(&raw, ProxySource::System).ok()))
}

/// 环境变量探测结果:必须区分「命中 NO_PROXY 要求直连」与「未配置环境代理」,
/// 后者才允许继续回退 OS 系统代理。
enum EnvDecision {
    Bypass,
    Choice(ProxyChoice),
    Absent,
}

fn env_proxy_decision(env: &impl Fn(&str) -> Option<String>, target_host: &str) -> EnvDecision {
    let no_proxy = ["NO_PROXY", "no_proxy"]
        .iter()
        .filter_map(|key| env(key))
        .find(|value| !value.trim().is_empty());
    if let Some(no_proxy) = no_proxy {
        if bypass_matches(target_host, &no_proxy, &[',']) {
            return EnvDecision::Bypass;
        }
    }
    [
        "HTTPS_PROXY",
        "https_proxy",
        "HTTP_PROXY",
        "http_proxy",
        "ALL_PROXY",
        "all_proxy",
    ]
    .iter()
    .filter_map(|key| env(key))
    .find_map(|value| ProxyChoice::new(&value, ProxySource::Env).ok())
    .map_or(EnvDecision::Absent, EnvDecision::Choice)
}

/// 解析代理选择：探测环境变量与 OS 系统代理（macOS 的 `scutil` 子进程 /
/// Windows 注册表）全部下放阻塞线程池，避免卡住 tokio worker。
async fn resolve_proxy(
    explicit: Option<&str>,
    target_host: &str,
) -> Result<Option<ProxyChoice>, String> {
    let explicit = explicit.map(str::to_string);
    let target_host = target_host.to_string();
    tokio::task::spawn_blocking(move || {
        pick_proxy_choice(
            explicit.as_deref(),
            &target_host,
            |key| std::env::var(key).ok(),
            || system_proxy(&target_host),
        )
    })
    .await
    .map_err(|e| format!("代理探测失败: {e}"))?
}

/// 目标主机是否命中绕过规则(大小写不敏感,忽略末尾点号)。
/// `separators` 区分来源:NO_PROXY 用逗号,Windows ProxyOverride 用分号。
pub fn bypass_matches(target_host: &str, rules: &str, separators: &[char]) -> bool {
    let host = target_host
        .trim()
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if host.is_empty() {
        return false;
    }
    rules
        .split(|ch: char| separators.contains(&ch) || ch.is_whitespace())
        .any(|entry| bypass_rule_matches(&host, entry))
}

/// 单条绕过规则:`*` 全匹配;`<local>` 匹配无点号的本地主机名;
/// `example.com` / `.example.com` / `*.example.com` 均匹配该域与其子域;
/// 支持 IPv4 CIDR(如 `169.254/16`)、带方括号的 IPv6、`scheme://`、`:port` 或路径后缀。
fn bypass_rule_matches(host: &str, raw_entry: &str) -> bool {
    let host = host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    let entry = raw_entry.trim().to_ascii_lowercase();
    if host.is_empty() || entry.is_empty() {
        return false;
    }
    if entry == "<local>" {
        return !host.contains('.');
    }
    if entry == "*" {
        return true;
    }
    let entry = entry
        .split_once("://")
        .map_or(entry.as_str(), |(_, rest)| rest);
    // CIDR 在剥 `/路径` 之前判定,否则 `169.254/16` 会被当成路径截断。
    if let Some(matched) = ipv4_cidr_matches(&host, entry) {
        return matched;
    }
    let entry = entry.split(['/', '?', '#']).next().unwrap_or(entry).trim();
    let entry = entry.trim_start_matches('[').trim_end_matches(']');
    let entry = if entry.matches(':').count() == 1 {
        match entry.split_once(':') {
            Some((name, port)) if !name.is_empty() && port.chars().all(|c| c.is_ascii_digit()) => {
                name
            }
            _ => entry,
        }
    } else {
        entry
    };
    let suffix = entry.trim_start_matches("*.").trim_start_matches('.');
    if suffix.is_empty() {
        return false;
    }
    host == suffix || host.ends_with(&format!(".{suffix}"))
}

/// IPv4 CIDR 绕过规则(如 `169.254/16`、`192.168.0.0/16`);不是合法 CIDR 返回 None。
fn ipv4_cidr_matches(host: &str, entry: &str) -> Option<bool> {
    let (network, prefix) = entry.split_once('/')?;
    let prefix: u32 = prefix.parse().ok()?;
    if prefix > 32 {
        return None;
    }
    let network = parse_ipv4_prefix(network)?;
    let host: std::net::Ipv4Addr = host.parse().ok()?;
    let mask = if prefix == 0 {
        0
    } else {
        u32::MAX << (32 - prefix)
    };
    Some(u32::from(network) & mask == u32::from(host) & mask)
}

/// 允许缩写网段(`169.254` → `169.254.0.0`);完整 IPv4 原样解析。
fn parse_ipv4_prefix(text: &str) -> Option<std::net::Ipv4Addr> {
    let mut parts: Vec<&str> = text.split('.').collect();
    if parts.is_empty() || parts.len() > 4 {
        return None;
    }
    parts.resize(4, "0");
    parts.join(".").parse().ok()
}

/// 解析 Windows 注册表 `Internet Settings` 三项值:
/// `ProxyEnable=0` 视作未启用系统代理;`ProxyServer` 支持裸 `host:port` 与
/// `https=host:port;http=host:port;socks=host:port`;`ProxyOverride` 分号分隔,
/// 命中目标主机时直连。返回规范代理 URL 交给 `builder.proxy(url)`。
pub fn windows_system_proxy(
    proxy_enable: bool,
    proxy_server: &str,
    proxy_override: &str,
    target_host: &str,
) -> Option<String> {
    if !proxy_enable {
        return None;
    }
    if bypass_matches(target_host, proxy_override, &[';']) {
        return None;
    }
    parse_windows_proxy_server(proxy_server)
}

/// 解析 `ProxyServer`:分协议条目按 https → http → 裸地址 取一条。
/// 只返回 http/https 规范 URL;socks 条目(以及任何非 http/https scheme)跳过,
/// 因为 `reqwest` 未启用 `socks` feature,交给 `builder.proxy` 会在运行期必败。
pub fn parse_windows_proxy_server(server: &str) -> Option<String> {
    let entries: Vec<(String, String)> = server
        .split(';')
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .map(|part| match part.split_once('=') {
            Some((proto, addr)) => (proto.trim().to_ascii_lowercase(), addr.trim().to_string()),
            None => (String::new(), part.to_string()),
        })
        .collect();
    if entries.is_empty() {
        return None;
    }
    let find = |proto: &str| {
        entries
            .iter()
            .find(|(name, addr)| name == proto && !addr.is_empty())
            .map(|(_, addr)| addr.as_str())
    };
    let (addr, scheme) = if let Some(addr) = find("https") {
        (addr, "http")
    } else if let Some(addr) = find("http") {
        (addr, "http")
    } else if let Some(addr) = find("") {
        (addr, "http")
    } else {
        return None;
    };
    if addr.contains("://") {
        normalize_proxy_url(addr)
    } else {
        normalize_proxy_url(&format!("{scheme}://{addr}"))
    }
}

fn scutil_value<'a>(output: &'a str, key: &str) -> Option<&'a str> {
    output.lines().find_map(|line| {
        let (name, value) = line.split_once(':')?;
        (name.trim() == key).then(|| value.trim())
    })
}

/// 解析 `scutil --proxy` 输出里的 `ExceptionsList` 数组条目。
/// 形如:
/// ```text
///   ExceptionsList : <array> {
///     0 : *.local
///     1 : 169.254/16
///   }
/// ```
fn scutil_exceptions(output: &str) -> Vec<String> {
    let mut items = Vec::new();
    let mut in_list = false;
    for line in output.lines() {
        let trimmed = line.trim();
        if !in_list {
            if let Some(rest) = trimmed.strip_prefix("ExceptionsList") {
                let rest = rest.trim_start_matches([':', ' ']).trim();
                if rest.starts_with("<array>") && rest.contains('{') && !rest.contains('}') {
                    in_list = true;
                }
            }
            continue;
        }
        if trimmed.starts_with('}') {
            in_list = false;
            continue;
        }
        if let Some((key, value)) = trimmed.split_once(':') {
            if key.trim().chars().all(|ch| ch.is_ascii_digit()) {
                let value = value.trim().trim_matches('"');
                if !value.is_empty() {
                    items.push(value.to_string());
                }
            }
        }
    }
    items
}

/// 目标主机是否命中系统代理例外列表(命中即直连)。
fn scutil_bypasses(output: &str, target_host: &str) -> bool {
    let exceptions = scutil_exceptions(output);
    if exceptions.is_empty() {
        return false;
    }
    bypass_matches(target_host, &exceptions.join(","), &[','])
}

/// 拼 `host[:port]`,IPv6 字面量补方括号(`::1` → `[::1]:7890`)。
fn host_with_port(host: &str, port: Option<u16>) -> String {
    let host = host.trim();
    let host = if host.contains(':') && !(host.starts_with('[') && host.ends_with(']')) {
        format!("[{host}]")
    } else {
        host.to_string()
    };
    match port {
        Some(port) => format!("{host}:{port}"),
        None => host,
    }
}

/// 解析 `scutil --proxy` 输出:先看 `ExceptionsList` 是否要求直连,
/// 再按 HTTPS → HTTP 优先级取已启用的一项。
/// SOCKS 条目跳过:reqwest 未启用 socks feature,传出 `socks5://` 运行期必败。
pub fn parse_scutil_proxy(output: &str, target_host: &str) -> Option<String> {
    if scutil_bypasses(output, target_host) {
        return None;
    }
    let build =
        |enable_key: &str, host_key: &str, port_key: &str, scheme: &str| -> Option<String> {
            if scutil_value(output, enable_key) != Some("1") {
                return None;
            }
            let host = scutil_value(output, host_key)?;
            if host.is_empty() {
                return None;
            }
            let port = scutil_value(output, port_key).and_then(|port| port.parse::<u16>().ok());
            normalize_proxy_url(&format!("{scheme}://{}", host_with_port(host, port)))
        };
    build("HTTPSEnable", "HTTPSProxy", "HTTPSPort", "http")
        .or_else(|| build("HTTPEnable", "HTTPProxy", "HTTPPort", "http"))
}

/// 读取当前 OS 的系统代理(仅 Windows / macOS;其它平台没有统一的系统代理源)。
fn system_proxy(target_host: &str) -> Option<String> {
    #[cfg(target_os = "windows")]
    {
        read_windows_system_proxy(target_host)
    }
    #[cfg(target_os = "macos")]
    {
        read_macos_system_proxy(target_host)
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = target_host;
        None
    }
}

#[cfg(target_os = "windows")]
fn read_windows_system_proxy(target_host: &str) -> Option<String> {
    use winreg::enums::{HKEY_CURRENT_USER, KEY_READ};
    use winreg::RegKey;
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let key = hkcu
        .open_subkey_with_flags(
            r"Software\Microsoft\Windows\CurrentVersion\Internet Settings",
            KEY_READ,
        )
        .ok()?;
    let enable: u32 = key.get_value("ProxyEnable").unwrap_or(0);
    let server: String = key.get_value("ProxyServer").unwrap_or_default();
    let override_list: String = key.get_value("ProxyOverride").unwrap_or_default();
    windows_system_proxy(enable != 0, &server, &override_list, target_host)
}

#[cfg(target_os = "macos")]
fn read_macos_system_proxy(target_host: &str) -> Option<String> {
    let output = std::process::Command::new("scutil")
        .arg("--proxy")
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    parse_scutil_proxy(&String::from_utf8_lossy(&output.stdout), target_host)
}

/// 去掉文本里所有 `scheme://userinfo@host` 的 userinfo 段,避免代理账号密码进错误详情。
pub fn redact_credentials(text: &str) -> String {
    const ENDS: [char; 7] = ['/', ' ', '\n', '\t', ')', '"', '?'];
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(index) = rest.find("://") {
        out.push_str(&rest[..index + 3]);
        rest = &rest[index + 3..];
        let end = rest
            .find(|ch: char| ENDS.contains(&ch) || ch == '#' || ch == '\'')
            .unwrap_or(rest.len());
        let authority = &rest[..end];
        let host_port = authority.rsplit_once('@').map_or(authority, |(_, hp)| hp);
        out.push_str(host_port);
        rest = &rest[end..];
    }
    out.push_str(rest);
    out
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
    /// `check()` 时选中的代理:插件把它缓存在 `Update` 里,下载走的是同一条代理,
    /// 所以错误详情必须复用这份记录(与 `pending` 同生命周期),不能到 download 再重算。
    pending_proxy: Option<ProxyChoice>,
    last_checked_at: Option<String>,
    error: Option<ErrorInfo>,
}

/// 取走待安装更新与本次检查实际使用的代理记录;两者同生共死。
fn take_pending_slot<T>(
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

    fn settle_available(&self, update: Update, proxy: Option<ProxyChoice>) {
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

    fn settle_up_to_date(&self) {
        self.with(|inner| {
            inner.phase = Phase::UpToDate;
            inner.update = None;
            inner.pending = None;
            inner.pending_proxy = None;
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

    /// 取走待安装的更新与其实际使用的代理记录。安装失败后用户可以重新检查,所以这里不保留副本。
    fn take_pending(&self) -> Option<(Update, Option<ProxyChoice>)> {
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

    #[tokio::test]
    async fn live_counts_and_cleanup_cover_active_vnc_sessions() {
        let dir = std::env::temp_dir().join(format!("nb-updater-vnc-{}", uuid::Uuid::new_v4()));
        let state = crate::state::AppState::for_test(dir.clone());
        assert_eq!(live_counts(&state).await, (0, 0), "空闲时无会话/传输");

        let mut rx = state.vnc.install_test_session("vnc-guard").await;
        assert_eq!(state.vnc.active_sessions(), 1);
        let (sessions, transfers) = live_counts(&state).await;
        assert_eq!(
            (sessions, transfers),
            (1, 0),
            "活跃 VNC 会话必须计入升级/退出守卫的会话数"
        );
        assert!(
            session_guard(false, transfers, sessions).is_some(),
            "存在活跃 VNC 会话时升级重启必须先拦一道确认"
        );

        cleanup_before_exit(&state).await;
        assert!(
            matches!(rx.try_recv(), Ok(crate::vnc::VncCommand::Disconnect)),
            "退出清理必须向 VNC 会话发出断开指令"
        );
        let _ = std::fs::remove_dir_all(dir);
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
    fn proxy_priority_is_explicit_then_env_then_system() {
        let env = |key: &str| match key {
            "HTTPS_PROXY" => Some("  http://127.0.0.1:7890 ".to_string()),
            "http_proxy" => Some("http://127.0.0.1:1080".to_string()),
            "ALL_PROXY" => Some("socks5://127.0.0.1:1081".to_string()),
            _ => None,
        };
        let system = || Some("10.0.0.9:3128".to_string());

        // 显式入参优先,且规范化掉首尾空白
        let explicit = pick_proxy_choice(Some(" 10.0.0.1:3128 "), "github.com", env, system)
            .unwrap()
            .unwrap();
        assert_eq!(explicit.source, ProxySource::Explicit);
        assert_eq!(explicit.url, "http://10.0.0.1:3128/");

        // 显式入参非法必须报错,不能静默回退到环境变量/系统代理
        let invalid = pick_proxy_choice(Some("http://"), "github.com", env, system);
        assert_eq!(invalid, Err("代理地址无效:http://".to_string()));
        // 显式传入 socks*(reqwest 未启 socks feature,运行期必败) → 明确不支持错误
        let socks = pick_proxy_choice(Some("socks5://127.0.0.1:1080"), "github.com", env, system);
        assert_eq!(
            socks,
            Err("不支持的代理协议（仅支持 http/https）:socks5://127.0.0.1:1080".to_string())
        );

        // 空白显式入参回退环境变量:HTTPS_PROXY 优先于 HTTP_PROXY / ALL_PROXY
        let from_env = pick_proxy_choice(Some("   "), "github.com", env, system)
            .unwrap()
            .unwrap();
        assert_eq!(from_env.source, ProxySource::Env);
        assert_eq!(from_env.url, "http://127.0.0.1:7890/");

        // 小写 http_proxy 与 ALL_PROXY 依次兜底
        let lower = |key: &str| match key {
            "http_proxy" => Some("http://127.0.0.1:1080".to_string()),
            "ALL_PROXY" => Some("socks5://127.0.0.1:1081".to_string()),
            _ => None,
        };
        assert_eq!(
            pick_proxy_choice(None, "github.com", lower, system)
                .unwrap()
                .unwrap()
                .url,
            "http://127.0.0.1:1080/"
        );
        let all_only = |key: &str| (key == "all_proxy").then(|| "127.0.0.1:1081".to_string());
        let all = pick_proxy_choice(None, "github.com", all_only, system)
            .unwrap()
            .unwrap();
        assert_eq!(all.source, ProxySource::Env);
        assert_eq!(all.url, "http://127.0.0.1:1081/");

        // 没有任何环境变量时回退 OS 系统代理
        let from_system = pick_proxy_choice(None, "github.com", |_| None, system)
            .unwrap()
            .unwrap();
        assert_eq!(from_system.source, ProxySource::System);
        assert_eq!(from_system.url, "http://10.0.0.9:3128/");
        assert_eq!(
            pick_proxy_choice(None, "github.com", |_| None, || None).unwrap(),
            None
        );

        // 环境变量值非法时跳过,继续看系统代理
        let bad_env = |key: &str| (key == "HTTPS_PROXY").then(|| "http://".to_string());
        let fallback = pick_proxy_choice(None, "github.com", bad_env, system)
            .unwrap()
            .unwrap();
        assert_eq!(fallback.source, ProxySource::System);
    }

    #[test]
    fn no_proxy_bypasses_environment_proxy() {
        let env = |key: &str| match key {
            "HTTPS_PROXY" => Some("http://127.0.0.1:7890".to_string()),
            "NO_PROXY" => Some("localhost, .internal.example.com,*.github.com".to_string()),
            _ => None,
        };
        // 命中 *.github.com → 不走环境代理(这里系统代理也未配置 → 直连)
        assert_eq!(
            pick_proxy_choice(None, "github.com", env, || None).unwrap(),
            None
        );
        assert_eq!(
            pick_proxy_choice(None, "api.github.com", env, || None).unwrap(),
            None
        );
        // 未命中的目标主机仍走环境代理
        assert_eq!(
            pick_proxy_choice(None, "example.org", env, || None)
                .unwrap()
                .unwrap()
                .url,
            "http://127.0.0.1:7890/"
        );
        // 命中 NO_PROXY 时直接直连,即使 OS 系统代理开着也不得回退挂上
        let system =
            pick_proxy_choice(None, "github.com", env, || Some("10.0.0.2:8080".into())).unwrap();
        assert_eq!(system, None, "NO_PROXY 命中 = 用户明确要求直连");
        // 未命中 NO_PROXY 且没有环境代理 → 才回退 OS 系统代理
        let outside: &dyn Fn(&str) -> Option<String> =
            &|key| (key == "NO_PROXY").then(|| "*.internal.example.com".to_string());
        let fallback =
            pick_proxy_choice(None, "github.com", outside, || Some("10.0.0.2:8080".into()))
                .unwrap()
                .unwrap();
        assert_eq!(fallback.source, ProxySource::System);
        // 小写 no_proxy 与 `*` 全绕过
        let all_bypass = |key: &str| match key {
            "HTTPS_PROXY" => Some("http://127.0.0.1:7890".to_string()),
            "no_proxy" => Some("*".to_string()),
            _ => None,
        };
        assert_eq!(
            pick_proxy_choice(None, "github.com", all_bypass, || None).unwrap(),
            None
        );
        assert!(bypass_matches("intranet", "<local>", &[',']));
        assert!(!bypass_matches("github.com", "<local>", &[',']));
    }

    #[test]
    fn windows_registry_proxy_server_formats() {
        // 裸 host:port → http://host:port
        assert_eq!(
            windows_system_proxy(true, "127.0.0.1:7890", "", "github.com").as_deref(),
            Some("http://127.0.0.1:7890/")
        );
        // 分协议:https 优先于 http / socks
        assert_eq!(
            windows_system_proxy(
                true,
                "https=10.0.0.1:8443;http=10.0.0.1:8080;socks=10.0.0.1:1080",
                "",
                "github.com",
            )
            .as_deref(),
            Some("http://10.0.0.1:8443/")
        );
        // 没有 https 条目时取 http
        assert_eq!(
            windows_system_proxy(
                true,
                "http=10.0.0.1:8080;socks=10.0.0.1:1080",
                "",
                "github.com",
            )
            .as_deref(),
            Some("http://10.0.0.1:8080/")
        );
        // 只有 socks 条目 → reqwest 未启 socks feature,跳过(返回 None 直连,绝不产出必炸的 socks5://)
        assert_eq!(
            windows_system_proxy(true, "socks=10.0.0.1:1080", "", "github.com"),
            None
        );
        assert_eq!(
            parse_windows_proxy_server("socks5=10.0.0.1:1080;socks4=10.0.0.1:1081"),
            None
        );
        // http 与 socks 并存时取 http, socks 条目不参与
        assert_eq!(
            windows_system_proxy(
                true,
                "http=10.0.0.1:8080;socks=10.0.0.1:1080",
                "",
                "github.com"
            )
            .as_deref(),
            Some("http://10.0.0.1:8080/")
        );
        // socks 条目里即使内嵌 socks scheme 也不会透传
        assert_eq!(
            parse_windows_proxy_server("https=socks5://10.0.0.1:1080"),
            None
        );
        // 空白 / 只有空条目 → None
        assert_eq!(windows_system_proxy(true, "  ", "", "github.com"), None);
        assert_eq!(
            windows_system_proxy(true, "https=;http=", "", "github.com"),
            None
        );
        // 大小写协议名与多余空白都认
        assert_eq!(
            parse_windows_proxy_server(" HTTPS = 10.0.0.1:8443 ; HTTP=10.0.0.1:8080 ").as_deref(),
            Some("http://10.0.0.1:8443/")
        );
    }

    #[test]
    fn windows_registry_proxy_enable_and_override() {
        // ProxyEnable=0:系统代理未启用,即使有 ProxyServer 也直连
        assert_eq!(
            windows_system_proxy(false, "127.0.0.1:7890", "", "github.com"),
            None
        );
        let overrides = "*.github.com;localhost;<local>;10.0.0.1:443";
        // 命中绕过规则 → 直连
        assert_eq!(
            windows_system_proxy(true, "127.0.0.1:7890", overrides, "github.com"),
            None
        );
        assert_eq!(
            windows_system_proxy(
                true,
                "127.0.0.1:7890",
                overrides,
                "objects.githubusercontent.com"
            ),
            Some("http://127.0.0.1:7890/".to_string()),
            "通配符只匹配对应域及其子域"
        );
        assert_eq!(
            windows_system_proxy(true, "127.0.0.1:7890", overrides, "localhost"),
            None
        );
        assert_eq!(
            windows_system_proxy(true, "127.0.0.1:7890", overrides, "printer"),
            None,
            "<local> 匹配无点号的本地主机名"
        );
        assert_eq!(
            windows_system_proxy(true, "127.0.0.1:7890", "github.com:443", "github.com"),
            None,
            "带端口的绕过条目按主机匹配"
        );
        assert_eq!(
            windows_system_proxy(true, "127.0.0.1:7890", "example.com", "github.com"),
            Some("http://127.0.0.1:7890/".to_string()),
            "未命中绕过规则时走系统代理"
        );
    }

    #[test]
    fn macos_scutil_proxy_priority() {
        let scutil = |https: bool, http: bool, socks: bool| {
            format!(
                "<dictionary> {{\n  ExceptionsList : <array> {{\n    0 : *.local\n  }}\n  HTTPEnable : {}\n  HTTPPort : 8080\n  HTTPProxy : 10.0.0.1\n  HTTPSEnable : {}\n  HTTPSPort : 7890\n  HTTPSProxy : 127.0.0.1\n  SOCKSEnable : {}\n  SOCKSPort : 1080\n  SOCKSProxy : 127.0.0.1\n}}\n",
                u8::from(http),
                u8::from(https),
                u8::from(socks),
            )
        };
        assert_eq!(
            parse_scutil_proxy(&scutil(true, true, false), "github.com").as_deref(),
            Some("http://127.0.0.1:7890/"),
            "HTTPS 优先"
        );
        assert_eq!(
            parse_scutil_proxy(&scutil(false, true, false), "github.com").as_deref(),
            Some("http://10.0.0.1:8080/"),
            "HTTPS 关闭时用 HTTP"
        );
        // SOCKS 条目跳过(reqwest 未启 socks feature,不能传出 socks5://)
        assert_eq!(
            parse_scutil_proxy(&scutil(false, false, true), "github.com"),
            None
        );
        assert_eq!(
            parse_scutil_proxy(&scutil(false, false, false), "github.com"),
            None
        );
        assert_eq!(parse_scutil_proxy("", "github.com"), None);

        // IPv6 代理地址必须补方括号才能拼出合法 URL
        let ipv6 = "HTTPEnable : 1\nHTTPProxy : ::1\nHTTPPort : 8080\nHTTPSEnable : 0\n";
        assert_eq!(
            parse_scutil_proxy(ipv6, "github.com").as_deref(),
            Some("http://[::1]:8080/")
        );
        let ipv6_https = "HTTPSEnable : 1\nHTTPSProxy : 2001:db8::1\nHTTPSPort : 7890\n";
        assert_eq!(
            parse_scutil_proxy(ipv6_https, "github.com").as_deref(),
            Some("http://[2001:db8::1]:7890/")
        );
        // 已带方括号的不重复包
        let bracketed = "HTTPSEnable : 1\nHTTPSProxy : [::1]\nHTTPSPort : 7890\n";
        assert_eq!(
            parse_scutil_proxy(bracketed, "github.com").as_deref(),
            Some("http://[::1]:7890/")
        );
    }

    #[test]
    fn macos_scutil_exceptions_list_bypasses_system_proxy() {
        let output = "HTTPEnable : 1\nHTTPProxy : 10.0.0.1\nHTTPPort : 8080\n\
            HTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort : 7890\n\
            ExceptionsList : <array> {\n    0 : *.local\n    1 : *.github.com\n    2 : 169.254/16\n  }\n";
        assert_eq!(
            parse_scutil_proxy(output, "github.com"),
            None,
            "命中 ExceptionsList 通配域 → 直连"
        );
        assert_eq!(
            parse_scutil_proxy(output, "api.github.com"),
            None,
            "子域命中 *.github.com → 直连"
        );
        assert_eq!(
            parse_scutil_proxy(output, "169.254.1.5"),
            None,
            "IPv4 CIDR 例外命中 → 直连"
        );
        assert_eq!(
            parse_scutil_proxy(output, "example.org").as_deref(),
            Some("http://127.0.0.1:7890/"),
            "未命中例外列表 → 走系统 HTTPS 代理"
        );
        // 空数组/无 ExceptionsList 不影响代理选取
        let no_list = "HTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort : 7890\n";
        assert_eq!(
            parse_scutil_proxy(no_list, "github.com").as_deref(),
            Some("http://127.0.0.1:7890/")
        );
    }

    #[test]
    fn socks_proxies_are_skipped_or_rejected_and_never_reach_reqwest() {
        // 显式 socks → 明确不支持错误
        let explicit = pick_proxy_choice(
            Some("socks5://127.0.0.1:1080"),
            "github.com",
            |_| None,
            || None,
        );
        assert!(explicit
            .unwrap_err()
            .contains("不支持的代理协议（仅支持 http/https）"));
        for raw in ["socks4://127.0.0.1:1080", "socks5h://127.0.0.1:1080"] {
            assert_eq!(
                normalize_proxy_url(raw),
                None,
                "socks scheme 不得规范化成可透传 URL: {raw}"
            );
        }
        // 环境变量只有 socks:ALL_PROXY=socks5 被跳过,无其它来源 → 直连
        let socks_only =
            |key: &str| (key == "ALL_PROXY").then(|| "socks5://127.0.0.1:1080".to_string());
        assert_eq!(
            pick_proxy_choice(None, "github.com", socks_only, || None).unwrap(),
            None
        );
        // HTTPS_PROXY=socks5 被跳过,降级到 HTTP_PROXY=http
        let mixed = |key: &str| match key {
            "HTTPS_PROXY" => Some("socks5://127.0.0.1:1080".to_string()),
            "HTTP_PROXY" => Some("http://127.0.0.1:7890".to_string()),
            _ => None,
        };
        let picked = pick_proxy_choice(None, "github.com", mixed, || None)
            .unwrap()
            .unwrap();
        assert_eq!(picked.url, "http://127.0.0.1:7890/");
        // 系统代理若回传 socks(异常实现)也会被拒绝,不会透传
        let weird_system = pick_proxy_choice(
            None,
            "github.com",
            |_| None,
            || Some("socks5://127.0.0.1:1080".into()),
        );
        assert_eq!(weird_system.unwrap(), None);
    }

    #[test]
    fn reqwest_without_socks_feature_rejects_socks_proxy_at_runtime() {
        // 回归依据:当前 reqwest 未启 socks feature,把 socks5:// 交给 builder.proxy
        // 会在运行期直接失败(unsupported scheme socks5),所以上面必须在上游拒绝。
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let error = runtime.block_on(async {
            let client = reqwest::Client::builder()
                .proxy(reqwest::Proxy::all("socks5://127.0.0.1:1").unwrap())
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap();
            client
                .get("http://127.0.0.1:1/latest.json")
                .send()
                .await
                .unwrap_err()
        });
        let mut chain = format!("{error}");
        let mut source = std::error::Error::source(&error);
        while let Some(cause) = source {
            chain.push_str("\n  caused by: ");
            chain.push_str(&cause.to_string());
            source = cause.source();
        }
        assert!(
            chain.contains("unsupported scheme") || chain.contains("socks"),
            "reqwest 当前配置无法使用 socks5 代理: {chain}"
        );
    }

    #[test]
    fn pending_proxy_lives_and_dies_with_the_pending_update() {
        let choice = ProxyChoice {
            url: "http://127.0.0.1:7890/".to_string(),
            source: ProxySource::Env,
        };
        // 取走更新时一并取出并清空代理记录
        let mut pending = Some("update");
        let mut proxy = Some(choice.clone());
        let (taken, taken_proxy) = take_pending_slot(&mut pending, &mut proxy).unwrap();
        assert_eq!(taken, "update");
        assert_eq!(taken_proxy, Some(choice.clone()));
        assert!(pending.is_none() && proxy.is_none());

        // 没有待安装更新时也清掉残留记录,不把旧代理带到下一次失败日志
        let mut pending: Option<&str> = None;
        let mut proxy = Some(choice.clone());
        assert!(take_pending_slot(&mut pending, &mut proxy).is_none());
        assert!(proxy.is_none());

        // up-to-date 结算清空代理缓存
        let updater = UpdaterState::default();
        updater.with(|inner| inner.pending_proxy = Some(choice));
        updater.settle_up_to_date();
        assert_eq!(updater.with(|inner| inner.pending_proxy.clone()), None);
    }

    #[derive(Debug)]
    struct ChainError {
        message: &'static str,
        source: Option<Box<dyn std::error::Error>>,
    }

    impl std::fmt::Display for ChainError {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str(self.message)
        }
    }

    impl std::error::Error for ChainError {
        fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
            self.source
                .as_deref()
                .map(|err| err as &(dyn std::error::Error + 'static))
        }
    }

    #[test]
    fn error_detail_expands_source_chain_and_redacts_proxy_credentials() {
        let top = ChainError {
            message: "error sending request for url (https://github.com/j9kkk/NebulaShell/releases/latest/download/latest.json)",
            source: Some(Box::new(ChainError {
                message: "client error (Connect)",
                source: Some(Box::new(ChainError {
                    message: "tcp connect error: Connection refused (os error 111)",
                    source: None,
                })),
            })),
        };
        let proxy = ProxyChoice {
            url: "http://alice:s3cr3t@127.0.0.1:7890/".to_string(),
            source: ProxySource::System,
        };
        let detail = error_detail(&top, Some(&proxy));
        assert!(detail.contains("error sending request for url"), "{detail}");
        assert!(
            detail.contains("caused by: client error (Connect)"),
            "{detail}"
        );
        assert!(
            detail.contains("caused by: tcp connect error: Connection refused (os error 111)"),
            "{detail}"
        );
        assert!(
            detail.contains("代理: http://127.0.0.1:7890 (system)"),
            "{detail}"
        );
        assert!(!detail.contains("alice"), "不得泄露代理账号: {detail}");
        assert!(!detail.contains("s3cr3t"), "不得泄露代理密码: {detail}");

        let direct = error_detail(&top, None);
        assert!(direct.contains("代理: 直连"), "{direct}");

        // 错误原文里若自带带凭据的代理 URL,同样会被脱敏
        let leaked = "proxy connect http://bob:hunter2@proxy.corp:8080/ failed";
        assert_eq!(
            redact_credentials(leaked),
            "proxy connect http://proxy.corp:8080/ failed"
        );
        assert_eq!(
            proxy_display("socks5://user:pass@10.0.0.1:1080"),
            "socks5://10.0.0.1:1080"
        );
    }

    #[test]
    fn network_failure_detail_keeps_reqwest_cause_chain_and_proxy_mode() {
        // 离线可复现的真实网络失败:代理指向 127.0.0.1:1(立即 ECONNREFUSED),
        // 断言 reqwest 的底层 cause 链与代理命中状态都进了 detail。
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let request_error = runtime.block_on(async {
            let client = reqwest::Client::builder()
                .proxy(reqwest::Proxy::all("http://127.0.0.1:1").unwrap())
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap();
            client
                .get("https://github.com/j9kkk/NebulaShell/releases/latest/download/latest.json")
                .send()
                .await
                .unwrap_err()
        });
        let error = tauri_plugin_updater::Error::Reqwest(request_error);
        let proxy = ProxyChoice {
            url: "http://127.0.0.1:1/".to_string(),
            source: ProxySource::System,
        };
        let (summary, detail) = describe(&error, Some(&proxy));
        assert_eq!(summary, "无法连接更新服务器（请检查网络或代理设置）");
        assert!(
            detail.contains("caused by:"),
            "必须展开底层 cause 链: {detail}"
        );
        assert!(
            detail.contains("代理: http://127.0.0.1:1 (system)"),
            "必须附带代理命中状态: {detail}"
        );
    }

    #[test]
    fn release_date_is_injected_from_changelog() {
        let date = env!("NEBULA_RELEASE_DATE");
        let bytes = date.as_bytes();
        assert!(
            bytes.len() == 10 && bytes[4] == b'-' && bytes[7] == b'-',
            "build.rs 应从 CHANGELOG 注入 YYYY-MM-DD,实际: {date:?}"
        );
        let changelog = std::fs::read_to_string("../CHANGELOG.md").expect("读 CHANGELOG.md");
        let heading = format!("## [{}]", env!("CARGO_PKG_VERSION"));
        let line = changelog
            .lines()
            .find(|line| line.trim().starts_with(&heading))
            .expect("CHANGELOG 缺少当前版本条目");
        assert!(
            line.contains(date),
            "注入的发布日期应与 CHANGELOG 对应版本一致: {line}"
        );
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
