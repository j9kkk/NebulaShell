// 远端元信息、权限格式化、stat/du 命令构造与输出解析、Windows 盘符探测。
use crate::session_meta::is_windows_drive_path;
use serde_json::{json, Value};

/// SFTP `FileAttributes.permissions`（完整 st_mode 位）→ `ls -l` 风格 10 字符权限串。
/// 例：`0o040755` → `drwxr-xr-x`，`0o100644` → `-rw-r--r--`，`0o120777` → `lrwxrwxrwx`。
pub fn format_perms(mode: u32) -> String {
    let mut out = String::with_capacity(10);
    out.push(match mode & 0o170000 {
        0o040000 => 'd',
        0o120000 => 'l',
        0o010000 => 'p',
        0o020000 => 'c',
        0o060000 => 'b',
        0o140000 => 's',
        _ => '-',
    });
    let rwx = |bits: u32, special: u32, special_chars: (char, char)| -> [char; 3] {
        let r = if bits & 0o4 != 0 { 'r' } else { '-' };
        let w = if bits & 0o2 != 0 { 'w' } else { '-' };
        let x = if special != 0 {
            if bits & 0o1 != 0 {
                special_chars.0
            } else {
                special_chars.1
            }
        } else if bits & 0o1 != 0 {
            'x'
        } else {
            '-'
        };
        [r, w, x]
    };
    for c in rwx((mode >> 6) & 0o7, mode & 0o4000, ('s', 'S')) {
        out.push(c);
    }
    for c in rwx((mode >> 3) & 0o7, mode & 0o2000, ('s', 'S')) {
        out.push(c);
    }
    for c in rwx(mode & 0o7, mode & 0o1000, ('t', 'T')) {
        out.push(c);
    }
    out
}

/// 元信息/大小统计只接受远端绝对路径（POSIX `/...` 或 Windows `/C:/...`），
/// 且不得含 NUL（shell 参数无法承载）。所有路径在拼命令前一律走严格单引号转义。
pub(super) fn valid_remote_meta_path(path: &str) -> bool {
    !path.is_empty()
        && !path.contains('\0')
        && (path.starts_with('/') || is_windows_drive_path(path))
}

fn quoted_paths(paths: &[String]) -> String {
    paths
        .iter()
        .map(|p| crate::ai_exec_guard::shell_quote(p))
        .collect::<Vec<_>>()
        .join(" ")
}

/// Linux/GNU 批量元信息命令：`%W` = 创建时间（birth time，秒；不支持时为 0）。
/// `stat -c` 不解释 `\t` 转义，格式串里必须是真实 TAB(0x09)，否则输出字面量 `\t` 导致解析全丢。
pub fn stat_meta_gnu_cmd(paths: &[String]) -> String {
    format!(
        "stat -c '%W\t%U:%G\t%n' -- {} 2>/dev/null",
        quoted_paths(paths)
    )
}

/// BSD/macOS 批量元信息兜底命令：`%B` = birth time，`%N` = 路径（同样使用真实 TAB）。
pub fn stat_meta_bsd_cmd(paths: &[String]) -> String {
    format!(
        "stat -f '%B\t%Su:%Sg\t%N' {} 2>/dev/null",
        quoted_paths(paths)
    )
}

/// 解析 `stat` 三列输出（btime 秒 \t owner \t path）。
/// btime 用 i64 解析：`<= 0`（0 或 BSD 无创建时间时的 -1）映射为 `None` 但保留 owner；
/// 非数字（BusyBox 不认 `%W` 原样输出占位符）整行跳过，交由 BSD 兜底命令或前端优雅显示 `—`。
pub fn parse_stat_meta(out: &str) -> Vec<Value> {
    let mut entries = Vec::new();
    for line in out.lines() {
        let line = line.trim_end_matches('\r');
        let mut parts = line.splitn(3, '\t');
        let (Some(raw_btime), Some(owner), Some(path)) = (parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        let Ok(secs) = raw_btime.trim().parse::<i64>() else {
            continue;
        };
        if path.is_empty() {
            continue;
        }
        let btime = if secs > 0 {
            Some((secs as u64).saturating_mul(1000))
        } else {
            None
        };
        entries.push(json!({
            "path": path,
            "btime": btime,
            "owner": owner,
        }));
    }
    entries
}

/// `du -sb -- <path>`：GNU/BusyBox 的 apparent-size 字节数。
pub fn dir_size_gnu_cmd(path: &str) -> String {
    format!(
        "du -sb -- {} 2>/dev/null",
        crate::ai_exec_guard::shell_quote(path)
    )
}

/// BSD/macOS 兜底：`du -sk` 以 1024 字节块为单位。
pub fn dir_size_bsd_cmd(path: &str) -> String {
    format!(
        "du -sk {} 2>/dev/null",
        crate::ai_exec_guard::shell_quote(path)
    )
}

/// 取 `du` 输出首行首列数字（`<size>\t<path>`）。
pub fn parse_du_number(out: &str) -> Option<u64> {
    out.lines()
        .find_map(|line| line.split_whitespace().next()?.parse::<u64>().ok())
}

/// 单次 `du` 结果 → 字节数：只认 stdout 是否含有效数字，不要求退出码为 0
/// （目录内含无权限子目录时 du 仍打印有效总计但退出码为 1）；单位 factor：
/// `du -sb` = 1，`du -sk` = 1024。空/无输出返回 None 以触发下一档兜底。
pub fn du_bytes_from_run(_exit_code: i64, out: &str, factor: u64) -> Option<u64> {
    parse_du_number(out).map(|n| n.saturating_mul(factor))
}

const STAT_META_CHUNK: usize = 200;
const STAT_META_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(6);
const DIR_SIZE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

/// 批量回填创建时间与属主（Linux `stat -c`，失败/无输出时 BSD/macOS `stat -f` 兜底）。
/// 纯 SFTP 服务（无 exec 权限）或超时一律降级为「没有元信息」，绝不阻塞目录打开。
pub async fn stat_meta(
    ssh: &crate::ssh::SshService,
    session_id: &str,
    paths: &[String],
) -> Result<Value, String> {
    let mut entries: Vec<Value> = Vec::new();
    for chunk in paths.chunks(STAT_META_CHUNK) {
        let clean: Vec<String> = chunk
            .iter()
            .filter(|p| valid_remote_meta_path(p))
            .cloned()
            .collect();
        if clean.is_empty() {
            continue;
        }
        let mut parsed = match ssh
            .exec_limited_timeout(
                session_id,
                &stat_meta_gnu_cmd(&clean),
                512 * 1024,
                STAT_META_TIMEOUT,
            )
            .await
        {
            Ok((_, out, _, _)) => parse_stat_meta(&out),
            Err(e) if e == crate::ssh::EXEC_TIMEOUT_MSG => break,
            Err(_) => Vec::new(),
        };
        if parsed.is_empty() {
            match ssh
                .exec_limited_timeout(
                    session_id,
                    &stat_meta_bsd_cmd(&clean),
                    512 * 1024,
                    STAT_META_TIMEOUT,
                )
                .await
            {
                Ok((_, out, _, _)) => parsed = parse_stat_meta(&out),
                Err(e) if e == crate::ssh::EXEC_TIMEOUT_MSG => break,
                Err(_) => {}
            }
        }
        entries.extend(parsed);
    }
    Ok(json!({ "entries": entries }))
}

/// 统计单个远端目录总字节数（同会话限时 exec；GNU `du -sb --`，BSD/BusyBox `du -sk` 兜底）。
pub async fn dir_size(
    ssh: &crate::ssh::SshService,
    session_id: &str,
    path: &str,
) -> Result<u64, String> {
    if !valid_remote_meta_path(path) {
        return Err("路径必须是远端绝对路径".to_string());
    }
    match ssh
        .exec_limited_timeout(
            session_id,
            &dir_size_gnu_cmd(path),
            8 * 1024,
            DIR_SIZE_TIMEOUT,
        )
        .await
    {
        Ok((code, out, _, _)) => {
            if let Some(bytes) = du_bytes_from_run(code, &out, 1) {
                return Ok(bytes);
            }
        }
        Err(e) if e == crate::ssh::EXEC_TIMEOUT_MSG => {
            return Err("计算目录大小超时（目录可能过大）".to_string());
        }
        Err(e) => return Err(e),
    }
    match ssh
        .exec_limited_timeout(
            session_id,
            &dir_size_bsd_cmd(path),
            8 * 1024,
            DIR_SIZE_TIMEOUT,
        )
        .await
    {
        Ok((code, out, _, _)) => {
            if let Some(bytes) = du_bytes_from_run(code, &out, 1024) {
                return Ok(bytes);
            }
        }
        Err(e) if e == crate::ssh::EXEC_TIMEOUT_MSG => {
            return Err("计算目录大小超时（目录可能过大）".to_string());
        }
        Err(e) => return Err(e),
    }
    Err("无法计算目录大小（远端不支持 du 或目录不可访问）".to_string())
}

/// Windows 盘符探测命令：优先 PowerShell Get-PSDrive 输出 `C|total_bytes|free_bytes`，
/// 回退 wmic logicaldisk。非 Windows 主机不输出任何匹配行。
pub const DRIVES_PROBE_CMD: &str = "powershell -NoLogo -NoProfile -NonInteractive -Command \"Get-PSDrive -PSProvider FileSystem | Where-Object { $_.Used -ne $null -or $_.Free -ne $null } | ForEach-Object { $u=[int64]$_.Used; $f=[int64]$_.Free; Write-Output ('__NB_DRV__|' + $_.Name + '|' + ($u+$f) + '|' + $f) }\"";

/// 解析 `DRIVES_PROBE_CMD` 的输出为盘符数组：`[{ name: \"C:\", path: \"/C:/\", totalGB: 128.0, freeGB: 74.2, usedPct: 42.0 }]`。
pub fn parse_windows_drives(out: &str) -> Vec<Value> {
    let mut drives = Vec::new();
    for line in out.lines() {
        let Some(rest) = line.trim().strip_prefix("__NB_DRV__|") else {
            continue;
        };
        let cols: Vec<&str> = rest.split('|').collect();
        if cols.len() < 3 {
            continue;
        }
        let name = cols[0].trim().trim_end_matches(':').to_ascii_uppercase();
        if name.len() != 1 || !name.as_bytes()[0].is_ascii_alphabetic() {
            continue;
        }
        let total_bytes = cols[1].trim().parse::<u64>().unwrap_or(0);
        let free_bytes = cols[2].trim().parse::<u64>().unwrap_or(0);
        let used_bytes = total_bytes.saturating_sub(free_bytes);
        let total_gb = ((total_bytes as f64 / 1073741824.0) * 10.0).round() / 10.0;
        let free_gb = ((free_bytes as f64 / 1073741824.0) * 10.0).round() / 10.0;
        let used_pct = if total_bytes > 0 {
            ((used_bytes as f64 / total_bytes as f64) * 1000.0).round() / 10.0
        } else {
            0.0
        };
        drives.push(json!({
            "name": format!("{name}:"),
            "path": format!("/{name}:/"),
            "totalGB": total_gb,
            "freeGB": free_gb,
            "usedPct": used_pct,
        }));
    }
    drives
}

/// 远端路径的父目录（download_one 进度事件 remoteDir 归属与编辑器临时文件定位共用）。
pub(super) fn remote_dir_of(path: &str) -> &str {
    let t = path.trim_end_matches('/');
    match t.rfind('/') {
        Some(0) | None => "/",
        Some(i) => &t[..i],
    }
}
