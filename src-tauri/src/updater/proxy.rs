/// 代理来源(写进错误详情,让用户一眼看出是直连还是走了哪一层代理)。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProxySource {
    Explicit,
    Env,
    System,
}

impl ProxySource {
    pub(super) fn id(self) -> &'static str {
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
pub(super) async fn resolve_proxy(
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

/// macOS `scutil --proxy` 外部命令探测超时上限，避免系统 configd 异常时卡死检查更新状态机。
#[cfg(target_os = "macos")]
const SCUTIL_PROXY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);

/// 带超时上限与输出读取线程执行只读探测子进程（最大读取 256 KiB）：
/// - 独立线程持续排空 stdout 并经 `sync_channel` 回传，避免输出超过管道缓冲区时互锁；
/// - 同一 `deadline` 同时约束子进程退出与 stdout EOF 读完，即使后代进程继承了 stdout 管道也不会绕过超时；
/// - 超时后立即 `kill()` 并 `wait()` 回收直接子进程，随后降级返回 `None`。
#[cfg(any(target_os = "macos", test))]
pub(crate) fn run_command_stdout_with_timeout(
    cmd: &mut std::process::Command,
    timeout: std::time::Duration,
) -> Option<String> {
    use std::io::Read;
    use std::process::Stdio;
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    const MAX_STDOUT_BYTES: u64 = 256 * 1024;
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let stdout = child.stdout.take()?;
    let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(1);
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout.take(MAX_STDOUT_BYTES).read_to_end(&mut buf);
        let _ = tx.send(buf);
    });

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {
                let Some(rem) = deadline.checked_duration_since(Instant::now()) else {
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                };
                std::thread::sleep(rem.min(Duration::from_millis(10)));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };

    let status = status?;
    if !status.success() {
        return None;
    }
    let bytes = rx.try_recv().ok().or_else(|| {
        deadline
            .checked_duration_since(Instant::now())
            .and_then(|rem| rx.recv_timeout(rem).ok())
    })?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

#[cfg(target_os = "macos")]
fn read_macos_system_proxy(target_host: &str) -> Option<String> {
    let mut cmd = std::process::Command::new("scutil");
    cmd.arg("--proxy");
    let stdout = run_command_stdout_with_timeout(&mut cmd, SCUTIL_PROXY_TIMEOUT)?;
    parse_scutil_proxy(&stdout, target_host)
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
