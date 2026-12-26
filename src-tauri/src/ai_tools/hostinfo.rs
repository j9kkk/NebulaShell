//! 主机信息探测与按会话缓存：host_info 工具、命令分级上下文、默认工作目录。

use super::run::quick;
use crate::state::AppState;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct HostInfo {
    pub kernel: String,
    pub os: String,
    pub os_id: String,
    /// `"unix"` | `"windows"` | `""`
    pub os_family: String,
    pub user: String,
    pub uid: Option<u32>,
    pub is_root: bool,
    pub shell: String,
    pub systemd: bool,
    pub journald: bool,
    /// 识别出已知系统（Linux/BSD/macOS 或 Windows）；否则所有命令都要用户确认。
    pub os_known: bool,
}

const PROBE: &str = "uname -srm 2>/dev/null; echo __NB_SEP; cat /etc/os-release 2>/dev/null; echo __NB_SEP; id -un 2>/dev/null; id -u 2>/dev/null; echo \"$SHELL\"; echo __NB_SEP; command -v systemctl >/dev/null 2>&1 && echo systemd; command -v journalctl >/dev/null 2>&1 && echo journald";

/// Windows OpenSSH 探测命令（当 POSIX PROBE 失败或未识别出类 Unix 系统时回退）：
pub const WIN_PROBE: &str = "powershell -NoLogo -NoProfile -NonInteractive -Command \"$ErrorActionPreference='SilentlyContinue'; $os=Get-CimInstance Win32_OperatingSystem; $isAdmin=([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator); Write-Output '__NB_WIN_HOSTINFO__'; Write-Output ('Windows_NT ' + $os.Version + ' ' + $env:PROCESSOR_ARCHITECTURE); Write-Output $os.Caption; Write-Output $env:USERNAME; Write-Output ($(if($isAdmin){'admin'}else{'user'})); Write-Output 'PowerShell'\"";

pub(super) fn parse(out: &str) -> HostInfo {
    if let Some((_, win_body)) = out.split_once("__NB_WIN_HOSTINFO__") {
        let lines: Vec<&str> = win_body
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .collect();
        let kernel = lines.first().copied().unwrap_or("Windows_NT").to_string();
        let os = lines
            .get(1)
            .copied()
            .filter(|s| !s.is_empty())
            .unwrap_or("Microsoft Windows")
            .to_string();
        let user = lines.get(2).copied().unwrap_or("Administrator").to_string();
        let is_admin = lines.get(3).copied() == Some("admin");
        let shell = lines.get(4).copied().unwrap_or("PowerShell").to_string();
        return HostInfo {
            kernel,
            os,
            os_id: "windows".to_string(),
            os_family: "windows".to_string(),
            user,
            uid: if is_admin { Some(0) } else { Some(1000) },
            is_root: is_admin,
            shell,
            systemd: false,
            journald: false,
            os_known: true,
        };
    }
    let parts: Vec<&str> = out.split("__NB_SEP").collect();
    let last_line = |s: &str| {
        s.lines()
            .map(str::trim)
            .rfind(|l| !l.is_empty())
            .unwrap_or("")
            .to_string()
    };
    let mut info = HostInfo {
        kernel: parts.first().map(|s| last_line(s)).unwrap_or_default(),
        ..HostInfo::default()
    };
    if let Some(osr) = parts.get(1) {
        for line in osr.lines() {
            if let Some((k, v)) = line.split_once('=') {
                let v = v.trim().trim_matches('"').to_string();
                match k.trim() {
                    "PRETTY_NAME" => info.os = v,
                    "ID" => info.os_id = v,
                    _ => {}
                }
            }
        }
    }
    if let Some(ids) = parts.get(2) {
        let lines: Vec<&str> = ids
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .collect();
        info.user = lines.first().unwrap_or(&"").to_string();
        info.uid = lines.get(1).and_then(|s| s.parse().ok());
        info.shell = lines.get(2).unwrap_or(&"").to_string();
    }
    if let Some(flags) = parts.get(3) {
        info.systemd = flags.contains("systemd");
        info.journald = flags.contains("journald");
    }
    info.is_root = info.uid == Some(0);
    let k = info.kernel.to_ascii_lowercase();
    info.os_known = ["linux", "darwin", "freebsd", "openbsd", "netbsd"]
        .iter()
        .any(|p| k.starts_with(p));
    if info.os_known {
        info.os_family = "unix".to_string();
    }
    if info.os.is_empty() && info.os_known {
        info.os = info
            .kernel
            .split_whitespace()
            .next()
            .unwrap_or("")
            .to_string();
    }
    info
}

fn cache() -> &'static Mutex<HashMap<(String, u64), HostInfo>> {
    static C: OnceLock<Mutex<HashMap<(String, u64), HostInfo>>> = OnceLock::new();
    C.get_or_init(Default::default)
}

fn cwd_cache() -> &'static Mutex<HashMap<(String, u64), (Instant, String)>> {
    static C: OnceLock<Mutex<HashMap<(String, u64), (Instant, String)>>> = OnceLock::new();
    C.get_or_init(Default::default)
}

/// 会话断开时清理该会话在两张全局缓存里的条目，避免无限累积。
pub(crate) fn clear_session_cache(session_id: &str) {
    cache()
        .lock()
        .unwrap()
        .retain(|(sid, _), _| sid != session_id);
    cwd_cache()
        .lock()
        .unwrap()
        .retain(|(sid, _), _| sid != session_id);
}

/// 查询某会话当前连接代次是否已被识别为 Windows 主机（供 run::quick / run::run 选择包装器）。
pub(super) fn is_windows_cached(sid: &str, epoch: u64) -> bool {
    let c = cache().lock().unwrap();
    c.get(&(sid.to_string(), epoch))
        .is_some_and(|info| info.os_family == "windows")
}

/// 按 (会话, 连接代次) 缓存；重连后代次变化自然重新探测。
pub(super) async fn get(state: &AppState, sid: &str, epoch: u64, refresh: bool) -> HostInfo {
    let key = (sid.to_string(), epoch);
    if !refresh {
        if let Some(info) = cache().lock().unwrap().get(&key) {
            return info.clone();
        }
    }
    let mut info = match quick(state, sid, epoch, PROBE, None, Duration::from_secs(6)).await {
        Ok((_, out)) => parse(&out),
        Err(_) => HostInfo::default(),
    };
    if !info.os_known {
        // POSIX 探测失败（Windows OpenSSH 默认 cmd.exe 或 PowerShell 不支持 `exec sh -c`），
        // 直接走代次绑定的原始 SSH exec 探测 Windows 主机信息。
        if let Ok((_, win_out)) = state
            .ssh
            .exec_timeout_for_epoch(sid, epoch, WIN_PROBE, Duration::from_secs(6))
            .await
        {
            let win_info = parse(&win_out);
            if win_info.os_known {
                info = win_info;
            }
        }
    }
    if info.os_known || state.ssh.is_session_epoch_alive(sid, epoch).await {
        let mut c = cache().lock().unwrap();
        if !c.keys().any(|(s, e)| s == sid && *e > epoch) {
            c.retain(|(s, e), _| s != sid || *e > epoch);
            c.insert(key, info.clone());
        }
    }
    info
}

pub(super) fn summary(i: &HostInfo) -> String {
    if !i.os_known {
        let k = if i.kernel.is_empty() {
            "无输出"
        } else {
            &i.kernel
        };
        return format!(
            "无法识别的系统（uname：{k}）。该主机可能不是 Linux/Unix，所有命令都需要用户确认。"
        );
    }
    if i.os_family == "windows" {
        let admin = if i.is_root { "（管理员）" } else { "" };
        return format!(
            "系统：{}；内核：{}；用户：{}{admin}；Shell：{}（Windows OpenSSH）",
            i.os, i.kernel, i.user, i.shell
        );
    }
    let root = if i.is_root { "（root）" } else { "" };
    let yes = |b: bool| if b { "有" } else { "无" };
    format!(
        "系统：{}；内核：{}；用户：{}{root}；Shell：{}；systemd：{}；journald：{}",
        i.os,
        i.kernel,
        i.user,
        i.shell,
        yes(i.systemd),
        yes(i.journald)
    )
}

/// 终端当前目录（exec 的默认工作目录），按 (会话, 代次) 缓存 30 秒。
/// 缓存命中分支与探测完成分支均复核 `(sid, epoch)` 是否仍为当前活跃代次，
/// 一旦已换代或断开则立即淘汰缓存并返回空串，绝不返回过时目录。
pub(super) async fn cwd(state: &AppState, sid: &str, epoch: u64) -> String {
    cwd_with_probe(state, sid, epoch, || {
        state.ssh.probe_cwd_for_epoch(sid, epoch)
    })
    .await
}

/// 仅在缓存中不存在更高代次 `(sid, e > epoch)` 时写入当前 `(sid, epoch)` 并清理 `e <= epoch` 的旧项；
/// 若更高代次已入缓存则直接放弃写入且绝不驱逐/覆盖新条目，返回 `false`。
pub(super) fn store_cwd_cache_monotonic(sid: &str, epoch: u64, dir: &str) -> bool {
    let mut guard = cwd_cache().lock().unwrap();
    if guard.keys().any(|(s, e)| s == sid && *e > epoch) {
        return false;
    }
    guard.retain(|(s, e), _| s != sid || *e > epoch);
    guard.insert((sid.to_string(), epoch), (Instant::now(), dir.to_string()));
    true
}

async fn cwd_with_probe<F, Fut>(state: &AppState, sid: &str, epoch: u64, probe: F) -> String
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<Option<String>, String>>,
{
    let key = (sid.to_string(), epoch);
    let c = cwd_cache();
    let cached = {
        let guard = c.lock().unwrap();
        guard
            .get(&key)
            .filter(|(at, _)| at.elapsed() < Duration::from_secs(30))
            .map(|(_, dir)| dir.clone())
    };
    if let Some(dir) = cached {
        if state.ssh.is_session_epoch_alive(sid, epoch).await {
            return dir;
        }
        c.lock().unwrap().remove(&key);
        return String::new();
    }
    if !state.ssh.is_session_epoch_alive(sid, epoch).await {
        return String::new();
    }
    let dir = probe().await.ok().flatten().unwrap_or_default();
    if !state.ssh.is_session_epoch_alive(sid, epoch).await {
        c.lock().unwrap().remove(&key);
        return String::new();
    }
    if !dir.is_empty() && !store_cwd_cache_monotonic(sid, epoch, &dir) {
        return String::new();
    }
    dir
}

#[cfg(test)]
pub(super) fn seed_cwd_cache_for_test(sid: &str, epoch: u64, dir: &str) {
    cwd_cache()
        .lock()
        .unwrap()
        .insert((sid.to_string(), epoch), (Instant::now(), dir.to_string()));
}

#[cfg(test)]
pub(super) fn has_cwd_cache_for_test(sid: &str, epoch: u64) -> bool {
    cwd_cache()
        .lock()
        .unwrap()
        .contains_key(&(sid.to_string(), epoch))
}

#[cfg(test)]
pub(super) fn get_cwd_cache_for_test(sid: &str, epoch: u64) -> Option<String> {
    cwd_cache()
        .lock()
        .unwrap()
        .get(&(sid.to_string(), epoch))
        .map(|(_, dir)| dir.clone())
}

#[cfg(test)]
pub(super) async fn cwd_with_probe_for_test<F, Fut>(
    state: &AppState,
    sid: &str,
    epoch: u64,
    probe: F,
) -> String
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<Option<String>, String>>,
{
    cwd_with_probe(state, sid, epoch, probe).await
}

#[cfg(test)]
#[path = "hostinfo_tests.rs"]
mod tests;
