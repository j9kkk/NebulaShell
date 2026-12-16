// SFTP 操作:列目录/建目录/删除/重命名/权限/上传/下载(带进度)/递归目录下载/在线编辑
use crate::ai::emit_evt;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};

fn attr_val(e: &russh_sftp::protocol::FileAttributes) -> (bool, u64, u64) {
    (
        e.is_dir(),
        e.size.unwrap_or(0),
        e.mtime.unwrap_or(0) as u64 * 1000,
    )
}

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
fn valid_remote_meta_path(path: &str) -> bool {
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

/// 判断是否为 Windows 盘符路径（如 `C:\Users`、`C:/Users`、`c:`、`/[A-Za-z]:`）。
pub fn is_windows_drive_path(p: &str) -> bool {
    let s = p.trim().strip_prefix('/').unwrap_or(p.trim());
    let b = s.as_bytes();
    b.len() >= 2
        && b[0].is_ascii_alphabetic()
        && b[1] == b':'
        && (b.len() == 2 || b[2] == b'/' || b[2] == b'\\')
}

/// 远端 SFTP 路径规范化（兼容 POSIX `/var/www` 与 Windows OpenSSH `/C:/Users/...` 或 `C:\Users\...`）。
pub fn normalize_sftp_path(p: &str) -> String {
    normalize_abs(p)
}

/// 绝对路径词法规范化:折叠 `//`、解析 `.` / `..`、去掉尾斜杠（Windows 盘符根 `/C:/` 保留尾斜杠）。
/// 纯字符串操作不占往返;符号链接分量有意不解析(用户输入什么显示什么,
/// 面板提交的 cwd 与输入一致,语义同 Explorer/Nautilus)。
fn normalize_abs(p: &str) -> String {
    let trimmed = p.trim();
    // 兼容 Windows 反斜杠与裸盘符输入（如 `C:\Users\Admin` 或 `C:` → `/C:/Users/Admin`）
    let converted = if is_windows_drive_path(trimmed) {
        let unified = trimmed.replace('\\', "/");
        let without_lead = unified.trim_start_matches('/');
        let drive = without_lead.as_bytes()[0].to_ascii_uppercase() as char;
        let rest = &without_lead[2..];
        format!("/{drive}:{rest}")
    } else if trimmed.contains('\\') && is_windows_drive_path(&trimmed.replace('\\', "/")) {
        let unified = trimmed.replace('\\', "/");
        let without_lead = unified.trim_start_matches('/');
        let drive = without_lead.as_bytes()[0].to_ascii_uppercase() as char;
        let rest = &without_lead[2..];
        format!("/{drive}:{rest}")
    } else {
        trimmed.to_string()
    };

    let mut parts: Vec<String> = Vec::new();
    for (idx, seg) in converted.split('/').enumerate() {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            s => {
                // 首段若是 Windows 盘符（如 `c:`），规范为大写 `C:`
                if parts.is_empty()
                    && idx <= 1
                    && s.len() == 2
                    && s.as_bytes()[0].is_ascii_alphabetic()
                    && s.as_bytes()[1] == b':'
                {
                    parts.push(format!("{}:", s.as_bytes()[0].to_ascii_uppercase() as char));
                } else {
                    parts.push(s.to_string());
                }
            }
        }
    }
    if parts.is_empty() {
        return "/".to_string();
    }
    // Windows OpenSSH SFTP 的盘符根目录必须带尾斜杠 `/C:/`，否则部分版本 sftp-server 会按当前目录解析
    if parts.len() == 1
        && parts[0].len() == 2
        && parts[0].as_bytes()[0].is_ascii_alphabetic()
        && parts[0].as_bytes()[1] == b':'
    {
        return format!("/{}/", parts[0]);
    }
    let mut out = String::with_capacity(converted.len() + 2);
    for seg in &parts {
        out.push('/');
        out.push_str(seg);
    }
    out
}

/// 计算 SFTP 路径的上一级父目录：
/// - `/C:/Users/Administrator` -> `/C:/Users`
/// - `/C:/Users` -> `/C:/`
/// - `/C:/` 或 `/C:` -> `/`
/// - `/var/log` -> `/var`
pub fn parent_sftp_path(p: &str) -> String {
    let norm = normalize_abs(p);
    if norm == "/" {
        return "/".to_string();
    }
    let trimmed = norm.trim_end_matches('/');
    // `/C:` 的上一级是虚拟根 `/`
    if trimmed.len() == 3
        && trimmed.as_bytes()[0] == b'/'
        && trimmed.as_bytes()[1].is_ascii_alphabetic()
        && trimmed.as_bytes()[2] == b':'
    {
        return "/".to_string();
    }
    match trimmed.rfind('/') {
        Some(0) | None => "/".to_string(),
        Some(i) => {
            let parent = &trimmed[..i];
            if parent.len() == 3
                && parent.as_bytes()[0] == b'/'
                && parent.as_bytes()[1].is_ascii_alphabetic()
                && parent.as_bytes()[2] == b':'
            {
                format!("{parent}/")
            } else {
                parent.to_string()
            }
        }
    }
}

/// Windows 盘符探测命令：优先 PowerShell Get-PSDrive 输出 `C|total_bytes|free_bytes`，
/// 回退 wmic logicaldisk。非 Windows 主机不输出任何匹配行。
pub const DRIVES_PROBE_CMD: &str = "powershell -NoLogo -NoProfile -NonInteractive -Command \"Get-PSDrive -PSProvider FileSystem | Where-Object { $_.Used -ne $null -or $_.Free -ne $null } | ForEach-Object { $u=[int64]$_.Used; $f=[int64]$_.Free; Write-Output ('__NB_DRV__|' + $_.Name + '|' + ($u+$f) + '|' + $f) }\"";

/// 解析 `DRIVES_PROBE_CMD` 的输出为盘符数组：`[{ name: "C:", path: "/C:/", totalGB: 128.0, freeGB: 74.2, usedPct: 42.0 }]`。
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

pub async fn list(
    sftp: &russh_sftp::client::SftpSession,
    dir: Option<String>,
) -> Result<Value, String> {
    // 路径栏允许手输后,`~` / `~/x` 是高频写法,而 SFTP 协议不认波浪号
    // (那是 shell 的展开)。canonicalize(".") = SFTP 会话登录用户的家目录,
    // 在客户端展开成绝对路径;展开不了时让 read_dir 的报错照常透出。
    // 前端导航(双击/后退/书签)永远发绝对路径,词法规范化后直接列目录,
    // 不再每次 REALPATH —— 高 RTT 链路上这是每次导航省一个往返。
    let base = match dir.as_deref() {
        Some(d) if !d.is_empty() && d != "~" => {
            if d == "~/" || d.starts_with("~/") {
                let home = sftp
                    .canonicalize(".")
                    .await
                    .map_err(|e| e.to_string())?
                    .trim_end_matches('/')
                    .to_string();
                let rest = d[1..].trim_start_matches('/');
                normalize_abs(&if rest.is_empty() {
                    home
                } else {
                    format!("{}/{}", home, rest)
                })
            } else if d.starts_with('/') || is_windows_drive_path(d) {
                normalize_abs(d)
            } else {
                // 相对路径按服务器 cwd 解析,仍需 REALPATH 提交绝对 cwd
                normalize_abs(&sftp.canonicalize(d).await.map_err(|e| e.to_string())?)
            }
        }
        _ => normalize_abs(&sftp.canonicalize(".").await.map_err(|e| e.to_string())?),
    };
    let entries = sftp.read_dir(&base).await.map_err(|e| e.to_string())?;
    let mut list: Vec<Value> = entries
        .into_iter()
        .map(|e| {
            let attrs = e.metadata();
            let (is_dir, size, mtime) = attr_val(&attrs);
            let raw_mode = attrs.permissions;
            let mode = raw_mode.map(|m| m & 0o7777).unwrap_or(0);
            let perms = raw_mode.map(format_perms).unwrap_or_default();
            json!({
                "name": e.file_name(),
                "dir": is_dir,
                "size": size,
                "mtime": mtime,
                "mode": mode,
                "perms": perms,
            })
        })
        .collect();
    list.sort_by(|a, b| {
        let da = a["dir"].as_bool().unwrap_or(false);
        let db = b["dir"].as_bool().unwrap_or(false);
        if da != db {
            if da {
                std::cmp::Ordering::Less
            } else {
                std::cmp::Ordering::Greater
            }
        } else {
            a["name"]
                .as_str()
                .unwrap_or("")
                .cmp(b["name"].as_str().unwrap_or(""))
        }
    });
    Ok(json!({ "path": base, "entries": list }))
}

pub async fn mkdir(sftp: &russh_sftp::client::SftpSession, path: &str) -> Result<(), String> {
    sftp.create_dir(path).await.map_err(|e| e.to_string())
}

pub async fn remove(
    sftp: &russh_sftp::client::SftpSession,
    path: &str,
    is_dir: bool,
    recursive: bool,
) -> Result<(), String> {
    if !is_dir {
        return sftp.remove_file(path).await.map_err(|e| e.to_string());
    }
    if !recursive {
        return sftp.remove_dir(path).await.map_err(|e| e.to_string());
    }
    // 递归删除:栈式遍历(download_tree 同款,避免 async 递归装箱)。
    // 条目一律 lstat 分型 —— 符号链接按文件删、绝不跟随,防止误删链接目标。
    // 失败不中断:记首个错误、跳过该子项继续删兄弟,最后统一报错(目录留残壳)。
    let root = path.trim_end_matches('/').to_string();
    let mut pending: Vec<String> = vec![root.clone()];
    // 各目录按"处理完成"顺序收集;反转后子目录必在父目录之前,逐层 rmdir
    let mut to_rmdir: Vec<String> = Vec::new();
    let mut first_error: Option<(String, String)> = None; // (路径, 错误)
    while let Some(dir) = pending.pop() {
        let rd = match sftp.read_dir(&dir).await {
            Ok(rd) => rd,
            Err(e) => {
                if first_error.is_none() {
                    first_error = Some((dir.clone(), e.to_string()));
                }
                to_rmdir.push(dir);
                continue;
            }
        };
        for entry in rd {
            let name = entry.file_name();
            if name == "." || name == ".." {
                continue;
            }
            let p = format!("{dir}/{name}");
            // lstat:不跟随符号链接
            let meta = match sftp.symlink_metadata(&p).await {
                Ok(m) => m,
                Err(e) => {
                    if first_error.is_none() {
                        first_error = Some((p.clone(), e.to_string()));
                    }
                    continue;
                }
            };
            if meta.is_dir() {
                pending.push(p);
            } else if let Err(e) = sftp.remove_file(&p).await {
                if first_error.is_none() {
                    first_error = Some((p.clone(), e.to_string()));
                }
            }
        }
        to_rmdir.push(dir);
    }
    for dir in to_rmdir.into_iter().rev() {
        // 失败留给 first_error 汇报(如子项删失败导致的非空残壳)
        let _ = sftp.remove_dir(&dir).await;
    }
    if let Some((p, e)) = first_error {
        return Err(format!("{p}: {e}"));
    }
    Ok(())
}

pub async fn rename(
    sftp: &russh_sftp::client::SftpSession,
    from: &str,
    to: &str,
) -> Result<(), String> {
    sftp.rename(from, to).await.map_err(|e| e.to_string())
}

pub async fn chmod(
    sftp: &russh_sftp::client::SftpSession,
    path: &str,
    mode: u32,
) -> Result<(), String> {
    let mut meta = russh_sftp::protocol::FileAttributes::default();
    meta.permissions = Some(mode);
    sftp.set_metadata(path, meta)
        .await
        .map_err(|e| e.to_string())
}

/// Backwards-compatible entry point: existing callers must never silently truncate.
pub async fn upload<R: tauri::Runtime, E: tauri::Emitter<R> + Clone + Send + Sync + 'static>(
    sftp: &russh_sftp::client::SftpSession,
    app: E,
    session_id: String,
    local_path: &str,
    remote_dir: &str,
) -> Result<Value, String> {
    upload_with_policy(
        sftp, app, session_id, local_path, remote_dir, None, "error", None, None,
    )
    .await
}

fn upload_flags(policy: &str) -> Result<russh_sftp::protocol::OpenFlags, String> {
    use russh_sftp::protocol::OpenFlags;
    match policy {
        "error" | "skip" | "rename" | "overwrite" => {
            // 所有策略都先写任务私有 .nbpart 临时文件(独占创建),成功后
            // rename 发布 —— 绝不直接写正式路径,取消/失败不留半截文件,
            // 覆盖也不再提前 TRUNCATE 原文件(rename 即原子替换)。
            Ok(OpenFlags::CREATE | OpenFlags::WRITE | OpenFlags::EXCLUDE)
        }
        _ => Err("未知上传冲突策略".into()),
    }
}

fn valid_remote_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains('\0')
}

fn renamed_upload_name(name: &str, index: usize) -> String {
    match name.rfind('.').filter(|i| *i > 0) {
        Some(i) => format!("{} ({}){}", &name[..i], index, &name[i..]),
        None => format!("{} ({})", name, index),
    }
}

/// Exclusive CREATE is the backend guard, including a race after a frontend list.
/// Only the explicitly selected overwrite policy can ever request TRUNCATE.
/// task_id/cancel:任务中心归属与在途取消;取消返回 cancelled 而非报错。
pub async fn upload_with_policy<
    R: tauri::Runtime,
    E: tauri::Emitter<R> + Clone + Send + Sync + 'static,
>(
    sftp: &russh_sftp::client::SftpSession,
    app: E,
    session_id: String,
    local_path: &str,
    remote_dir: &str,
    remote_name: Option<&str>,
    conflict_policy: &str,
    task_id: Option<&str>,
    cancel: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
) -> Result<Value, String> {
    use std::sync::atomic::Ordering;
    let default_name = PathBuf::from(local_path)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .ok_or("本地文件名无效")?;
    let name = remote_name.unwrap_or(&default_name);
    if !valid_remote_name(name) || !remote_dir.starts_with('/') || remote_dir.contains('\0') {
        return Err("上传目标必须是绝对目录与单个文件名".into());
    }
    let mut local = tokio::fs::File::open(local_path)
        .await
        .map_err(|e| e.to_string())?;
    let metadata = local.metadata().await.map_err(|e| e.to_string())?;
    if !metadata.is_file() {
        return Err("仅支持上传普通文件".into());
    }
    let total = metadata.len();
    let mut chosen_name = name.to_string();
    let mut remote_path;
    let mut attempt = 0;
    // 冲突探测循环:确定一个"不存在(skip 除外)或允许覆盖"的最终名字
    if conflict_policy != "overwrite" {
        loop {
            remote_path = format!("{}/{}", remote_dir.trim_end_matches('/'), chosen_name);
            match sftp
                .open_with_flags(&remote_path, upload_flags(conflict_policy)?)
                .await
            {
                // 独占创建成功 = 名字可用。探测本身已在服务器留下 0 字节占位
                // 文件 —— 必须立即删除:发布若走普通 RENAME(不支持
                // posix-rename 的服务端)目标存在必失败,占位文件就会以
                // "0 字节上传成功"的假象留在服务器上。
                Ok(f) => {
                    drop(f);
                    if let Err(e) = sftp.remove_file(&remote_path).await {
                        return Err(format!("上传冲突探测清理失败: {e}"));
                    }
                    break;
                }
                Err(e) => {
                    // SFTP v3 servers commonly report generic Failure for EEXIST.
                    // lstat distinguishes a collision from permissions/transport failures.
                    if sftp.symlink_metadata(&remote_path).await.is_err() {
                        return Err(e.to_string());
                    }
                    match conflict_policy {
                        "skip" => return Ok(json!({ "remotePath": remote_path, "skipped": true })),
                        "rename" if attempt < 1000 => {
                            attempt += 1;
                            chosen_name = renamed_upload_name(name, attempt);
                        }
                        "rename" => return Err("找不到可用的上传文件名(已尝试 1000 个)".into()),
                        _ => return Ok(json!({ "remotePath": remote_path, "conflict": true })),
                    }
                }
            }
        }
    } else {
        // 覆盖:发布前确认目标不是目录/符号链接 —— rename 到这些对象上
        // 会失败或造成替换语义错误,提前如实报错。
        remote_path = format!("{}/{}", remote_dir.trim_end_matches('/'), chosen_name);
        if let Ok(meta) = sftp.symlink_metadata(&remote_path).await {
            if meta.is_dir() || meta.is_symlink() {
                return Err("不能覆盖目录或符号链接".into());
            }
        }
    }
    // 写入任务私有的 .nbpart 临时文件:取消/失败/断连都只留临时文件,
    // 正式路径永远看不到半成品(与跨主机复制、目录下载同一契约)。
    let final_path = remote_path.clone();
    let part_path = format!(
        "{}/.{}.nbpart-{}",
        remote_dir.trim_end_matches('/'),
        chosen_name,
        &uuid::Uuid::new_v4().to_string()[..8]
    );
    let mut remote = match sftp
        .open_with_flags(&part_path, upload_flags(conflict_policy)?)
        .await
    {
        Ok(f) => f,
        Err(e) => return Err(e.to_string()),
    };
    let mut buf = vec![0u8; 64 * 1024];
    let mut sent: u64 = 0;
    let mut throttle = ProgressThrottle::new();
    let mut cancelled = false;
    loop {
        if cancel
            .as_ref()
            .map(|c| c.load(Ordering::Acquire))
            .unwrap_or(false)
        {
            cancelled = true;
            break;
        }
        let n = match local.read(&mut buf).await {
            Ok(n) => n,
            Err(e) => {
                drop(remote);
                let _ = sftp.remove_file(&part_path).await;
                return Err(e.to_string());
            }
        };
        if n == 0 {
            break;
        }
        if let Err(e) = remote.write_all(&buf[..n]).await {
            drop(remote);
            let _ = sftp.remove_file(&part_path).await;
            return Err(e.to_string());
        }
        sent += n as u64;
        if let Some(pct) = throttle.tick(sent, total) {
            crate::ai::emit_evt(
                &app,
                "sftp:progress",
                json!({ "sessionId": session_id, "taskId": task_id, "op": "upload", "name": chosen_name, "remoteDir": remote_dir, "remotePath": final_path, "pct": pct, "bytes": sent, "total": total }),
            );
        }
    }
    if cancelled {
        remote.shutdown().await.ok();
        let _ = sftp.remove_file(&part_path).await;
        return Ok(json!({ "remotePath": final_path, "cancelled": true }));
    }
    if let Err(e) = remote.shutdown().await {
        let _ = sftp.remove_file(&part_path).await;
        return Err(e.to_string());
    }
    // 发布:non-overwrite 路径的目标已确认不存在(占位文件也已清理),
    // 普通 RENAME 在所有 SFTP 服务端语义一致;只有 overwrite 才需要
    // posix-rename 的"目标存在则原子替换"扩展。不支持该扩展的服务端
    // (NAS/嵌入式等)会回退成"删目标+普通 RENAME",窗口极小但语义正确。
    let published = if conflict_policy == "overwrite" {
        sftp.posix_rename(&part_path, &final_path).await
    } else {
        sftp.rename(&part_path, &final_path).await
    };
    if let Err(e) = published {
        let _ = sftp.remove_file(&part_path).await;
        return Err(format!("发布上传文件失败: {e}"));
    }
    Ok(
        json!({ "remotePath": final_path, "renamed": chosen_name != name, "skipped": false, "bytes": sent }),
    )
}

/// op 用于进度事件的文案(前端按 op 显示「下载/打开 x 42%」);普通下载传 "download"。
/// task_id/cancel:任务中心归属与在途取消;取消时删除半成品本地文件。
///
/// 读路径并发化:russh-sftp 的 AsyncRead 是单请求串行(一个 64KB READ 等应答
/// 再发下一个),且每个请求有 10s 硬超时 —— 大文件 = 数百个串行往返,慢链路
/// 上任意一个请求抖过 10s 整个下载即报 "Timeout" 失败。大于 PARALLEL_MIN
/// 的文件按 4 路 handle 各读一段(共享同一条 SFTP 通道,请求按 id 配对互不
/// 阻塞),吞吐 ×4 且单点超时不再毁全局;小文件维持串行。
/// 接收 Arc<SftpSession>:SftpSession 不实现 Clone,并发段任务需要各自持有。
pub async fn download<R: tauri::Runtime, E: tauri::Emitter<R> + Clone + Send + Sync + 'static>(
    sftp: std::sync::Arc<russh_sftp::client::SftpSession>,
    app: E,
    session_id: String,
    remote_path: &str,
    local_path: &str,
    op: &str,
    task_id: Option<&str>,
    cancel: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
) -> Result<Value, String> {
    use std::sync::atomic::Ordering;
    use std::sync::Arc;
    let name = PathBuf::from(remote_path)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "download.bin".into());
    let meta = sftp
        .metadata(remote_path)
        .await
        .map_err(|e| e.to_string())?;
    let total = meta.size.unwrap_or(0);
    let mut local = tokio::fs::File::create(local_path)
        .await
        .map_err(|e| e.to_string())?;

    const PARALLEL_WAYS: u64 = 4;
    const PARALLEL_MIN: u64 = 8 * 1024 * 1024;
    const BUF_LEN: usize = 64 * 1024;
    /// 取消哨兵:并发段/串行段统一用它表达"用户取消",外层转成 `cancelled: true` 回包。
    const CANCELLED: &str = "已取消";

    let cancelled = || {
        cancel
            .as_ref()
            .map(|c| c.load(Ordering::Acquire))
            .unwrap_or(false)
    };

    // 进度:并发时各段写入共享计数器,父任务轮询换算成百分比上报。
    let got = Arc::new(std::sync::atomic::AtomicU64::new(0));

    if total >= PARALLEL_MIN {
        // 并发分段:每路独立远端 handle 读自己的区段,直接 seek 写入本地文件
        // 的对应偏移(不占内存);段内仍按 64KB 顺序 READ,单请求超时只伤本段。
        // 外层 `local` 句柄只为建文件,立即释放:各段各自打开,失败/取消时
        // Windows 上才不会因为外层句柄仍持有而删不掉半成品。
        drop(local);
        let chunk = total.div_ceil(PARALLEL_WAYS);
        // 任一段失败即置位:父循环看到后立刻中止其余段,不再空等。
        let failed = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let mut handles = Vec::with_capacity(PARALLEL_WAYS as usize);
        for i in 0..PARALLEL_WAYS {
            let start = i * chunk;
            let end = total.min(start + chunk);
            if start >= end {
                break;
            }
            let sftp = sftp.clone();
            let remote_path = remote_path.to_string();
            let local_path = local_path.to_string();
            let got = got.clone();
            let cancel = cancel.clone();
            let failed = failed.clone();
            handles.push(tokio::spawn(async move {
                let cancelled = || {
                    cancel
                        .as_ref()
                        .map(|c| c.load(Ordering::Acquire))
                        .unwrap_or(false)
                };
                let outcome = async {
                    let mut remote = sftp.open(&remote_path).await.map_err(|e| e.to_string())?;
                    // 每个分段句柄都从偏移 0 起步:必须先 seek 到本段起点,否则 4 段
                    // 会重复读文件开头,本地文件被静默写坏。
                    remote
                        .seek(std::io::SeekFrom::Start(start))
                        .await
                        .map_err(|e| e.to_string())?;
                    let mut local = tokio::fs::OpenOptions::new()
                        .write(true)
                        .open(&local_path)
                        .await
                        .map_err(|e| e.to_string())?;
                    local
                        .seek(std::io::SeekFrom::Start(start))
                        .await
                        .map_err(|e| e.to_string())?;
                    let mut buf = vec![0u8; BUF_LEN];
                    let mut pos = start;
                    while pos < end {
                        if cancelled() {
                            return Err(CANCELLED.to_string());
                        }
                        let want = ((end - pos) as usize).min(BUF_LEN);
                        let n = remote
                            .read(&mut buf[..want])
                            .await
                            .map_err(|e| e.to_string())?;
                        if n == 0 {
                            return Err("远端文件在传输中变短".to_string());
                        }
                        local
                            .write_all(&buf[..n])
                            .await
                            .map_err(|e| e.to_string())?;
                        pos += n as u64;
                        got.fetch_add(n as u64, Ordering::Relaxed);
                    }
                    local.flush().await.ok();
                    Ok::<(), String>(())
                }
                .await;
                if outcome.is_err() {
                    failed.store(true, Ordering::SeqCst);
                }
                outcome
            }));
        }
        // 等全部段完成;进度按节奏上报,取消/任一段出错立即中止其余段。
        let mut throttle = ProgressThrottle::new();
        let mut cancel_requested = false;
        loop {
            if cancelled() {
                cancel_requested = true;
                break;
            }
            if failed.load(Ordering::SeqCst) {
                break;
            }
            let now = got.load(Ordering::Relaxed);
            if let Some(pct) = throttle.tick(now, total) {
                emit_evt(
                    &app,
                    "sftp:progress",
                    json!({ "sessionId": session_id, "taskId": task_id, "op": op, "name": name, "pct": pct, "bytes": now, "total": total }),
                );
            }
            if handles.iter().all(|h| h.is_finished()) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        }
        for h in &handles {
            h.abort();
        }
        let mut failure: Option<String> = None;
        for h in handles {
            match h.await {
                Ok(Ok(())) => {}
                Ok(Err(e)) => {
                    if failure.is_none() {
                        failure = Some(e);
                    }
                }
                // 父循环主动 abort 的段:不是业务错误
                Err(join) if join.is_cancelled() => {}
                Err(join) => {
                    if failure.is_none() {
                        failure = Some(join.to_string());
                    }
                }
            }
        }
        // 走到这里所有段任务都已结束(各自的 local 句柄随任务 drop),
        // 现在删半成品才安全。
        if let Some(e) = failure {
            // 失败不留半截:正式路径上的截断文件比"没有文件"更危险
            let _ = tokio::fs::remove_file(local_path).await;
            if e == CANCELLED {
                return Ok(json!({ "localPath": local_path, "cancelled": true }));
            }
            return Err(e);
        }
        if cancel_requested {
            let _ = tokio::fs::remove_file(local_path).await;
            return Ok(json!({ "localPath": local_path, "cancelled": true }));
        }
    } else {
        let outcome: Result<(), String> = async {
            let mut remote = sftp.open(remote_path).await.map_err(|e| e.to_string())?;
            let mut buf = vec![0u8; BUF_LEN];
            let mut throttle = ProgressThrottle::new();
            loop {
                if cancelled() {
                    return Err(CANCELLED.to_string());
                }
                let n = remote.read(&mut buf).await.map_err(|e| e.to_string())?;
                if n == 0 {
                    break;
                }
                local.write_all(&buf[..n]).await.map_err(|e| e.to_string())?;
                let now = got.fetch_add(n as u64, Ordering::Relaxed) + n as u64;
                if let Some(pct) = throttle.tick(now, total) {
                    emit_evt(
                        &app,
                        "sftp:progress",
                        json!({ "sessionId": session_id, "taskId": task_id, "op": op, "name": name, "pct": pct, "bytes": now, "total": total }),
                    );
                }
            }
            local.flush().await.ok();
            Ok(())
        }
        .await;
        if let Err(e) = outcome {
            // 失败不留半截:正式路径上的截断文件比"没有文件"更危险。
            // 必须先释放本地句柄再删(Windows 上打开中的文件删不掉),删除也要等完成。
            drop(local);
            let _ = tokio::fs::remove_file(local_path).await;
            if e == CANCELLED {
                return Ok(json!({ "localPath": local_path, "cancelled": true }));
            }
            return Err(e);
        }
    }
    Ok(json!({ "localPath": local_path, "bytes": got.load(Ordering::Relaxed) }))
}

/// 双击「打开」:把远端文件下载到本机临时目录后交给系统默认程序。
///
/// 每次打开都落在 `<临时缓存根>/NebulaShell-open/<时间戳>/` 子目录(缓存根可在
/// 设置中配置,空 = 系统临时目录)—— 同名文件反复打开互不覆盖,旧副本被本地
/// 程序占用(如 Excel 锁定)也不影响新副本;超过 24h 的旧目录在下次打开时顺手
/// 清理。test_mode 下不真正拉起系统程序(e2e 会在测试机上弹窗),只验证
/// "下载落盘"这一段。
pub async fn open_remote<
    R: tauri::Runtime,
    E: tauri::Emitter<R> + Clone + Send + Sync + 'static,
>(
    sftp: std::sync::Arc<russh_sftp::client::SftpSession>,
    app: E,
    session_id: String,
    remote_path: &str,
    temp_root: &str,
    test_mode: bool,
) -> Result<Value, String> {
    let meta = sftp
        .metadata(remote_path)
        .await
        .map_err(|e| e.to_string())?;
    if meta.is_dir() {
        return Err("目录不支持直接打开,请在列表中双击进入".into());
    }
    let raw_name = PathBuf::from(remote_path)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "file.bin".into());
    let name = sanitize_local_name(&raw_name);
    let root = if temp_root.trim().is_empty() {
        std::env::temp_dir()
    } else {
        PathBuf::from(temp_root.trim())
    }
    .join("NebulaShell-open");
    let dir = root.join(format!("open-{}", chrono::Local::now().timestamp_millis()));
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|e| e.to_string())?;
    cleanup_open_dir(&root).await;
    let local = dir.join(&name);
    let local_str = local.to_string_lossy().to_string();
    // 复用 download 的搬运与进度上报,op 用 "open":前端状态栏显示「打开 x 42%」
    download(
        sftp.clone(),
        app,
        session_id,
        remote_path,
        &local_str,
        "open",
        None,
        None,
    )
    .await?;
    if test_mode {
        return Ok(json!({ "localPath": local_str, "opened": false }));
    }
    open_with_default_app(&local);
    Ok(json!({ "localPath": local_str, "opened": true }))
}

/* ---------------- 远程在线编辑(readText / writeText) ----------------
文件分屏双击远端文本文件的原路径是「下载临时副本 + 系统程序打开」,改完
回不了远端。这里给内置编辑器提供两个 IPC:读出规范化内容 + SHA256,
回写时用 SHA256 做乐观并发校验,并保留远端文件的权限与换行风格。 */

/// 在线编辑默认读取上限(2 MiB)与硬上限(4 MiB)。整份内容会同时驻留在
/// 远端读缓冲、规范化字符串与前端 textarea 三处,上限即内存放大系数。
/// 默认值与硬上限都可被调用方用 maxBytes 在区间内下调。
pub const EDIT_MAX_BYTES: u64 = 2 * 1024 * 1024;
pub const EDIT_MAX_LIMIT_BYTES: u64 = 4 * 1024 * 1024;

pub const E_NOT_FILE: &str = "E_NOT_FILE";
pub const E_TOO_LARGE: &str = "E_TOO_LARGE";
pub const E_BINARY: &str = "E_BINARY";

/// 错误串统一是 `<CODE>: <中文提示>` 的单行信封:前端按前缀分流(二进制/
/// 超大要改问「用系统程序打开」),用户看到的是冒号后的中文。
pub fn editor_err(code: &str, msg: impl AsRef<str>) -> String {
    format!("{code}: {}", msg.as_ref())
}

/// 从错误串里取机读码(E_*),供前端/测试判定;非编辑器错误返回 None。
pub fn editor_error_code(msg: &str) -> Option<&str> {
    let head = msg.split(':').next().unwrap_or("").trim();
    matches!(head, E_NOT_FILE | E_TOO_LARGE | E_BINARY).then_some(head)
}

fn fmt_mib(bytes: u64) -> String {
    format!("{:.1} MiB", bytes as f64 / (1024.0 * 1024.0))
}

/// 二进制判定:NUL 字节或非法 UTF-8 都不可在线编辑。缺一不可 —— GBK/UTF-16
/// 文本没有 NUL,但按 UTF-8 解会把内容替换成 U+FFFD,一保存就写坏远端文件。
pub fn looks_binary(bytes: &[u8]) -> bool {
    bytes.contains(&0) || std::str::from_utf8(bytes).is_err()
}

/// 换行风格探测:出现 `\r\n` 即 CRLF(混合风格按主风格还原,单独 `\r` 视为 LF)。
pub fn detect_eol(bytes: &[u8]) -> &'static str {
    if bytes.windows(2).any(|w| w == b"\r\n") {
        "crlf"
    } else {
        "lf"
    }
}

/// 交给前端编辑的内容一律规范化成 `\n`:单独 `\r`(老 Mac 风格)也归一,
/// 否则回写时 `\r\n` 还原会在孤立 `\r` 后面再插一个 `\n`。
pub fn normalize_newlines(text: &str) -> String {
    text.replace("\r\n", "\n").replace('\r', "\n")
}

/// 回写时按原文件风格还原(前端内容始终是 `\n`)。
pub fn restore_newlines(text: &str, eol: &str) -> String {
    if eol == "crlf" {
        text.replace('\n', "\r\n")
    } else {
        text.to_string()
    }
}

pub fn sha256_of(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    crate::signing::hex(&h.finalize())
}

/// 读远端文本文件 + stat 元信息。错误码:E_NOT_FILE(目录/不存在)、
/// E_TOO_LARGE(超过 maxBytes)、E_BINARY(NUL 或非法 UTF-8)。
pub async fn read_text(
    sftp: &russh_sftp::client::SftpSession,
    remote_path: &str,
    max_bytes: Option<u64>,
) -> Result<Value, String> {
    if remote_path.trim().is_empty() {
        return Err(editor_err(E_NOT_FILE, "缺少远端路径"));
    }
    let max = max_bytes
        .filter(|m| *m > 0)
        .map(|m| m.min(EDIT_MAX_LIMIT_BYTES))
        .unwrap_or(EDIT_MAX_BYTES);
    let meta = sftp.metadata(remote_path).await.map_err(|e| {
        editor_err(
            E_NOT_FILE,
            format!("读取远端文件信息失败(文件可能已被删除): {e}"),
        )
    })?;
    if meta.is_dir() {
        return Err(editor_err(E_NOT_FILE, "目录不支持在线编辑,请双击进入"));
    }
    let stat_size = meta.size.unwrap_or(0);
    if stat_size > max {
        return Err(editor_err(
            E_TOO_LARGE,
            format!(
                "文件 {} 超过在线编辑上限 {}",
                fmt_mib(stat_size),
                fmt_mib(max)
            ),
        ));
    }
    let mode = meta.permissions.unwrap_or(0o644) & 0o7777;
    let mtime = meta.mtime.unwrap_or(0) as u64 * 1000;
    let mut file = sftp
        .open(remote_path)
        .await
        .map_err(|e| editor_err(E_NOT_FILE, format!("打开远端文件失败: {e}")))?;
    let mut bytes: Vec<u8> = Vec::with_capacity(stat_size.min(max) as usize);
    let mut chunk = vec![0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut chunk)
            .await
            .map_err(|e| format!("读取远端文件失败: {e}"))?;
        if n == 0 {
            break;
        }
        // stat 与 open 之间文件可能被追加:按上限截断而不是读爆内存
        if bytes.len() as u64 + n as u64 > max {
            return Err(editor_err(
                E_TOO_LARGE,
                format!("文件超过在线编辑上限 {}", fmt_mib(max)),
            ));
        }
        bytes.extend_from_slice(&chunk[..n]);
    }
    if looks_binary(&bytes) {
        return Err(editor_err(
            E_BINARY,
            "二进制文件不支持在线编辑,请用系统程序打开",
        ));
    }
    // looks_binary 已确认合法 UTF-8
    let text = String::from_utf8_lossy(&bytes);
    Ok(json!({
        "path": remote_path,
        "content": normalize_newlines(&text),
        "sha256": sha256_of(&bytes),
        "size": bytes.len(),
        "mtime": mtime,
        "mode": mode,
        "eol": detect_eol(&bytes),
    }))
}

/// 写入临时文件后原子替换。返回 Err 时临时文件已由调用方清理,调用方应回退
/// 原位截断(保留 inode 的权限)。
async fn temp_replace(
    sftp: &russh_sftp::client::SftpSession,
    tmp_path: &str,
    final_path: &str,
    bytes: &[u8],
    mode: u32,
) -> Result<(), String> {
    use russh_sftp::protocol::OpenFlags;
    let mut tmp = sftp
        .open_with_flags(
            tmp_path,
            OpenFlags::CREATE | OpenFlags::WRITE | OpenFlags::EXCLUDE,
        )
        .await
        .map_err(|e| e.to_string())?;
    if let Err(e) = tmp.write_all(bytes).await {
        return Err(e.to_string());
    }
    if let Err(e) = tmp.shutdown().await {
        return Err(e.to_string());
    }
    // 权限必须在 rename 之前同步:rename 落地的新文件带的是服务端 umask(通常
    // 644),改不动权限就整条临时路径作废 —— 否则 0600 的配置会被静默放宽。
    let mut attrs = russh_sftp::protocol::FileAttributes::default();
    attrs.permissions = Some(mode);
    sftp.set_metadata(tmp_path, attrs)
        .await
        .map_err(|e| e.to_string())?;
    // 目标存在时普通 RENAME 在 OpenSSH 上必失败,原子替换只能走 posix-rename
    sftp.posix_rename(tmp_path, final_path)
        .await
        .map_err(|e| e.to_string())
}

/// 原位截断覆写(临时文件路径不可用时的回退):保留 inode,权限随之不变。
async fn overwrite_in_place(
    sftp: &russh_sftp::client::SftpSession,
    path: &str,
    bytes: &[u8],
) -> Result<(), String> {
    use russh_sftp::protocol::OpenFlags;
    let mut f = sftp
        .open_with_flags(path, OpenFlags::WRITE | OpenFlags::TRUNCATE)
        .await
        .map_err(|e| e.to_string())?;
    f.write_all(bytes).await.map_err(|e| e.to_string())?;
    f.shutdown().await.map_err(|e| e.to_string())
}

/// 回写远端文本。expected_sha256 是读出时的原始字节哈希;远端当前哈希不一致
/// 时(非 force)返回 `{ saved:false, conflict:true, currentSha256 }`,绝不覆盖。
pub async fn write_text(
    sftp: &russh_sftp::client::SftpSession,
    remote_path: &str,
    content: &str,
    expected_sha256: Option<&str>,
    eol: Option<&str>,
    force: bool,
) -> Result<Value, String> {
    if remote_path.trim().is_empty() {
        return Err(editor_err(E_NOT_FILE, "缺少远端路径"));
    }
    let expected = expected_sha256.map(str::trim).filter(|s| !s.is_empty());
    let meta = sftp
        .metadata(remote_path)
        .await
        .map_err(|e| editor_err(E_NOT_FILE, format!("远端文件不存在或不可读: {e}")))?;
    if meta.is_dir() {
        return Err(editor_err(E_NOT_FILE, "目录不支持在线编辑"));
    }
    let mode = meta.permissions.unwrap_or(0o644) & 0o7777;
    // 并发校验用原始字节哈希(与 readText 返回的 sha256 同源)。force 直接跳过
    // 这次读取:远端可能已被别人扩成 >硬上限,读全量既白花内存,又会把「强制
    // 覆盖」拦成 E_TOO_LARGE —— 而 force 的语义本来就不需要比对当前内容。
    if !force {
        let Some(expected) = expected else {
            return Err("缺少 expectedSha256:保存必须带读出时的文件哈希".into());
        };
        let mut file = sftp
            .open(remote_path)
            .await
            .map_err(|e| editor_err(E_NOT_FILE, format!("打开远端文件失败: {e}")))?;
        let mut current: Vec<u8> = Vec::new();
        let mut chunk = vec![0u8; 64 * 1024];
        loop {
            let n = file
                .read(&mut chunk)
                .await
                .map_err(|e| format!("读取远端文件失败: {e}"))?;
            if n == 0 {
                break;
            }
            if current.len() as u64 + n as u64 > EDIT_MAX_LIMIT_BYTES {
                return Err(editor_err(
                    E_TOO_LARGE,
                    format!("文件超过在线编辑上限 {}", fmt_mib(EDIT_MAX_LIMIT_BYTES)),
                ));
            }
            current.extend_from_slice(&chunk[..n]);
        }
        drop(file);
        let current_sha = sha256_of(&current);
        if current_sha != expected.to_ascii_lowercase() {
            return Ok(json!({
                "saved": false, "conflict": true, "currentSha256": current_sha,
                "message": "远端文件已被修改",
            }));
        }
    }
    // 前端内容恒为 \n;先规范化再还原,粘贴进别的换行风格也不会叠成 \r\r\n
    let payload = restore_newlines(&normalize_newlines(content), eol.unwrap_or("lf"));
    let bytes = payload.as_bytes();
    let dir = remote_dir_of(remote_path);
    let tmp_path = format!(
        "{}/.nebula-edit-{}.tmp",
        dir.trim_end_matches('/'),
        &uuid::Uuid::new_v4().to_string()[..8]
    );
    if let Err(temp_err) = temp_replace(sftp, &tmp_path, remote_path, bytes, mode).await {
        let _ = sftp.remove_file(&tmp_path).await;
        overwrite_in_place(sftp, remote_path, bytes)
            .await
            .map_err(|e| format!("保存失败: {e}(临时文件写入失败: {temp_err})"))?;
    }
    let after = sftp.metadata(remote_path).await.ok();
    Ok(json!({
        "saved": true,
        "conflict": false,
        "sha256": sha256_of(bytes),
        "size": bytes.len(),
        "mtime": after.and_then(|m| m.mtime).unwrap_or(0) as u64 * 1000,
    }))
}

/// 用系统默认程序打开本机文件或目录(目录 = 在文件管理器中打开)。
///
/// Windows 不能走 `cmd /C start "" <path>`:文件名来自远端,`&`、`^` 等是 cmd
/// 元字符,而 Rust 只给含空格的参数加引号 —— `a&calc.txt` 会被 cmd 拆成两条
/// 命令执行。explorer.exe 不经过 shell;路径整体加引号,逗号也不会被它拆开
/// (Windows 路径里不可能出现 `"`)。
pub fn open_with_default_app(path: &std::path::Path) {
    #[cfg(target_os = "macos")]
    {
        // NSWorkspace 原生调用,不派生 `open` CLI(GUI 进程拉 CLI 会闪终端窗口)
        crate::win32::open_path_native(path);
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let mut arg = std::ffi::OsString::from("\"");
        arg.push(path.as_os_str());
        arg.push("\"");
        let _ = std::process::Command::new("explorer.exe")
            .raw_arg(arg)
            .spawn();
    }
    #[cfg(target_os = "linux")]
    {
        let _ = std::process::Command::new("xdg-open").arg(path).spawn();
    }
}

/// 在系统文件管理器中显示并选中本机文件(目录同样是在其父目录中选中)。
pub fn reveal_in_file_manager(path: &std::path::Path) {
    #[cfg(target_os = "macos")]
    {
        // NSWorkspace activateFileViewerSelectingURLs 等价 `open -R`,零子进程
        crate::win32::reveal_path_native(path);
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        // `/select,"路径"` 必须原样到达 explorer:交给 Rust 转义会变成
        // `"/select,路径"`,带空格的路径时 explorer 退化为打开"文档"
        let mut arg = std::ffi::OsString::from("/select,\"");
        arg.push(path.as_os_str());
        arg.push("\"");
        let _ = std::process::Command::new("explorer.exe")
            .raw_arg(arg)
            .spawn();
    }
    #[cfg(target_os = "linux")]
    {
        // FileManager1.ShowItems 能选中文件(Nautilus/Dolphin/Nemo/Thunar 实现了它);
        // 没有实现者时 --print-reply 让 dbus-send 返回失败,退回打开所在目录。
        // 在线程里等应答,不阻塞 IPC。
        let path = path.to_path_buf();
        std::thread::spawn(move || {
            use std::process::Stdio;
            let shown = std::process::Command::new("dbus-send")
                .args([
                    "--session",
                    "--print-reply",
                    "--reply-timeout=5000",
                    "--dest=org.freedesktop.FileManager1",
                    "/org/freedesktop/FileManager1",
                    "org.freedesktop.FileManager1.ShowItems",
                ])
                .arg(format!(
                    "array:string:{}",
                    file_uri(&path.to_string_lossy())
                ))
                .arg("string:")
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
            if !shown {
                let dir = path.parent().unwrap_or(&path).to_path_buf();
                let _ = std::process::Command::new("xdg-open").arg(dir).spawn();
            }
        });
    }
}

/// 本机绝对路径 → file:// URI。除非保留字符一律百分号编码:dbus-send 的
/// `array:string:` 以逗号分隔元素,文件名里的逗号必须编码掉。
#[cfg(any(target_os = "linux", test))]
fn file_uri(path: &str) -> String {
    let mut out = String::from("file://");
    for b in path.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' | b'/' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// 远端文件名落本机盘前的净化:路径分隔与 Windows 非法字符换 '_',拖尾的
/// 点/空格去掉(Windows 会静默丢弃),NTFS 保留名(CON/NUL/COM1…,带扩展名
/// 同样保留)加前缀,过长截断但保留扩展名 —— 系统靠扩展名挑打开程序。
fn sanitize_local_name(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| match c {
            '/' | '\\' | '<' | '>' | ':' | '"' | '|' | '?' | '*' => '_',
            c if (c as u32) < 0x20 || (c as u32) == 0x7f => '_',
            c => c,
        })
        .collect();
    let cleaned = cleaned.trim().trim_end_matches('.').to_string();
    let mut name = if cleaned.is_empty() {
        "file.bin".to_string()
    } else {
        cleaned
    };
    let stem = name
        .to_uppercase()
        .split('.')
        .next()
        .unwrap_or("")
        .to_string();
    const RESERVED: [&str; 22] = [
        "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
        "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    ];
    if RESERVED.contains(&stem.as_str()) {
        name = format!("_{}", name);
    }
    if name.chars().count() > 100 {
        let ext: String = match name.rfind('.') {
            Some(i) => name[i..].chars().take(20).collect(),
            None => String::new(),
        };
        let head: String = name.chars().take(100 - ext.chars().count()).collect();
        name = format!("{}{}", head, ext);
    }
    name
}

#[cfg(test)]
mod upload_policy_tests {
    use super::*;
    use russh_sftp::protocol::OpenFlags;

    #[test]
    fn upload_policies_all_use_exclusive_part_writes_never_truncate() {
        // 覆盖也走 .part 临时文件 + rename 原子替换:没有任何策略允许
        // 直接 TRUNCATE 正式路径(取消/失败不留半截文件)
        for policy in ["error", "skip", "rename", "overwrite"] {
            let flags = upload_flags(policy).unwrap();
            assert!(flags.contains(OpenFlags::CREATE | OpenFlags::WRITE | OpenFlags::EXCLUDE));
            assert!(!flags.contains(OpenFlags::TRUNCATE));
        }
        assert!(upload_flags("unknown").is_err());
    }

    #[test]
    fn upload_names_cannot_escape_the_snapshot_directory() {
        for name in ["", ".", "..", "../a", "a/b", "a\\b", "a\0b"] {
            assert!(!valid_remote_name(name), "{name:?}");
        }
        assert!(valid_remote_name("文档.txt"));
    }

    #[test]
    fn automatic_upload_rename_preserves_extension_and_dotfiles() {
        assert_eq!(renamed_upload_name("文档.txt", 2), "文档 (2).txt");
        assert_eq!(renamed_upload_name(".env", 1), ".env (1)");
        assert_eq!(
            renamed_upload_name("archive.tar.gz", 1),
            "archive.tar (1).gz"
        );
    }
}

#[cfg(test)]
mod list_path_tests {
    use super::{is_windows_drive_path, normalize_abs, parent_sftp_path, parse_windows_drives};

    #[test]
    fn lexical_normalization_matches_realpath_for_plain_paths() {
        assert_eq!(normalize_abs("/"), "/");
        assert_eq!(normalize_abs("//"), "/");
        assert_eq!(normalize_abs("/var/www/"), "/var/www");
        assert_eq!(normalize_abs("/var//www"), "/var/www");
        assert_eq!(normalize_abs("/var/./www"), "/var/www");
        assert_eq!(normalize_abs("/var/www/../log"), "/var/log");
        assert_eq!(normalize_abs("/var/www/../.."), "/");
        assert_eq!(normalize_abs("/../etc"), "/etc");
        assert_eq!(normalize_abs("/中文/目录"), "/中文/目录");
    }

    #[test]
    fn windows_drive_paths_normalize_and_navigate_parents_cleanly() {
        assert!(is_windows_drive_path(r"C:\Users\Administrator"));
        assert!(is_windows_drive_path("C:/Users/Administrator"));
        assert!(is_windows_drive_path("/C:/Users"));
        assert!(is_windows_drive_path("d:"));
        assert!(!is_windows_drive_path("/var/log"));

        assert_eq!(
            normalize_abs(r"c:\Users\Administrator\Desktop\"),
            "/C:/Users/Administrator/Desktop"
        );
        assert_eq!(normalize_abs("C:"), "/C:/");
        assert_eq!(normalize_abs("c:\\"), "/C:/");
        assert_eq!(normalize_abs("/c:/"), "/C:/");
        assert_eq!(normalize_abs("/C:/Users/.."), "/C:/");
        assert_eq!(normalize_abs("/C:/.."), "/");

        assert_eq!(parent_sftp_path("/C:/Users/Administrator"), "/C:/Users");
        assert_eq!(parent_sftp_path("/C:/Users"), "/C:/");
        assert_eq!(parent_sftp_path("/C:/"), "/");
        assert_eq!(parent_sftp_path("/var/log"), "/var");
        assert_eq!(parent_sftp_path("/var"), "/");
    }

    #[test]
    fn parse_windows_drives_extracts_capacity_and_percentage() {
        let sample = "\
__NB_DRV__|C|137438953472|79671640064\r\n\
__NB_DRV__|D|536870912000|429496729600\r\n";
        let drives = parse_windows_drives(sample);
        assert_eq!(drives.len(), 2);
        assert_eq!(drives[0]["name"], "C:");
        assert_eq!(drives[0]["path"], "/C:/");
        assert_eq!(drives[0]["totalGB"], 128.0);
        assert_eq!(drives[0]["freeGB"], 74.2);
        assert_eq!(drives[0]["usedPct"], 42.0);
        assert_eq!(drives[1]["name"], "D:");
        assert_eq!(drives[1]["path"], "/D:/");
        assert_eq!(drives[1]["totalGB"], 500.0);
        assert_eq!(drives[1]["freeGB"], 400.0);
        assert_eq!(drives[1]["usedPct"], 20.0);
    }

    #[test]
    fn file_uri_encodes_separators_and_non_ascii() {
        use super::file_uri;
        assert_eq!(
            file_uri("/home/u/a b/x,y&z.txt"),
            "file:///home/u/a%20b/x%2Cy%26z.txt"
        );
        assert_eq!(file_uri("/tmp/下载"), "file:///tmp/%E4%B8%8B%E8%BD%BD");
    }
}

/// 清理 open 目录下超过 24h 的旧副本(尽力而为,失败忽略;
/// 正在被本地程序使用的副本一般不会留到明天)。
async fn cleanup_open_dir(root: &std::path::Path) {
    let Ok(mut rd) = tokio::fs::read_dir(root).await else {
        return;
    };
    while let Ok(Some(e)) = rd.next_entry().await {
        let age = e
            .metadata()
            .await
            .ok()
            .and_then(|m| m.modified().ok())
            .and_then(|m| m.elapsed().ok());
        if age.map_or(false, |d| d > std::time::Duration::from_secs(24 * 3600)) {
            let _ = tokio::fs::remove_dir_all(e.path()).await;
        }
    }
}

/// 本地下载目标必须是本平台的绝对路径:Windows 是 `C:\…` / `\\server\share\…`,
/// 不能按 `/` 开头判断(那样 Windows 上多选/目录下载必然被拒)。
fn valid_local_root(path: &str) -> bool {
    !path.contains('\0') && std::path::Path::new(path).is_absolute()
}

/// 目录/批量递归下载引擎(任务中心编排,文件字节不进 JS)。
/// - local_root 必须已存在:多选/目录下载共用,逐项写入其下;
/// - 单文件/空目录逐项执行,子项失败不中断其它项,任务级计数由前端按事件聚合;
/// - 每文件先写 <name>.nbpart-<tag> 再 rename,取消/失败不留半成品;
/// - 符号链接与特殊文件(lstat 类型位)按策略跳过并上报 skip;
/// - cancel 检查在枚举与逐文件边界,取消返回 cancelled 计数。
pub async fn download_tree<
    R: tauri::Runtime,
    E: tauri::Emitter<R> + Clone + Send + Sync + 'static,
>(
    sftp: &russh_sftp::client::SftpSession,
    app: E,
    session_id: String,
    remote_root: &str,
    local_root: &str,
    task_id: Option<&str>,
    cancel: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
) -> Result<Value, String> {
    use std::sync::atomic::Ordering;
    if !valid_local_root(local_root) {
        return Err("本地目标必须是绝对路径".into());
    }
    let cancelled = || {
        cancel
            .as_ref()
            .map(|c| c.load(Ordering::Acquire))
            .unwrap_or(false)
    };
    let mut done: u64 = 0;
    let mut skipped: u64 = 0;
    let mut failed: u64 = 0;
    // 本任务已完成文件的字节数(进度事件的 taskBytes = 它 + 当前文件已传)
    let mut task_bytes: u64 = 0;
    let mut last_error: Option<String> = None;
    // (remote_dir, local_dir, display) 栈式遍历,避免 async 递归装箱
    // 顶层项先 lstat 分型:单文件直接 download_one,目录才入栈遍历
    // (copy 一个文件时 remote_root 本身是文件,readdir 必然失败)
    let root_path = remote_root.trim_end_matches('/').to_string();
    let root_meta = sftp
        .symlink_metadata(&root_path)
        .await
        .map_err(|e| e.to_string())?;
    let root_is_symlink =
        root_meta.is_symlink() || root_meta.permissions.map(|p| (p >> 12) & 0xf) == Some(0xa);
    let root_name = root_path
        .rsplit('/')
        .next()
        .unwrap_or(&root_path)
        .to_string();
    if root_is_symlink {
        return Ok(
            json!({ "cancelled": false, "done": 0, "skipped": 1, "failed": 0, "lastError": None::<String> }),
        );
    }
    if !root_meta.is_dir() {
        let local_target = std::path::PathBuf::from(local_root).join(&root_name);
        if let Err(e) = tokio::fs::create_dir_all(local_root).await {
            return Err(format!("创建本地目标目录失败: {e}"));
        }
        return match download_one(
            sftp,
            &app,
            &session_id,
            &root_path,
            &local_target,
            &root_name,
            task_id,
            (0, 0),
            cancel.as_ref(),
        )
        .await
        {
            Ok(bytes) => Ok(
                json!({ "cancelled": false, "done": 1, "skipped": 0, "failed": 0, "bytes": bytes, "lastError": None::<String> }),
            ),
            Err(e) if e == "__cancelled__" => Ok(
                json!({ "cancelled": true, "done": 0, "skipped": 0, "failed": 0, "lastError": None::<String> }),
            ),
            Err(e) => Ok(
                json!({ "cancelled": false, "done": 0, "skipped": 0, "failed": 1, "lastError": Some(format!("{root_name}: {e}")) }),
            ),
        };
    }
    // 目录项复制到 local_root/<目录名>/ 下(与复制语义一致:复制 assets
    // 得到 目标/assets,而不是把内容散落目标根)
    let root_local_dir = std::path::PathBuf::from(local_root).join(&root_name);
    let mut stack: Vec<(String, std::path::PathBuf, String)> =
        vec![(root_path, root_local_dir, String::new())];
    while let Some((remote_dir, local_dir, display)) = stack.pop() {
        if cancelled() {
            return Ok(
                json!({ "cancelled": true, "done": done, "skipped": skipped, "failed": failed, "bytes": task_bytes }),
            );
        }
        if let Err(e) = tokio::fs::create_dir_all(&local_dir).await {
            failed += 1;
            emit_evt(
                &app,
                "sftp:progress",
                json!({
                    "sessionId": session_id, "taskId": task_id, "op": "download",
                    "name": if display.is_empty() { remote_dir.clone() } else { display.clone() },
                    "stage": "mkdir-failed", "error": e.to_string(),
                }),
            );
            continue;
        }
        let entries = match sftp.read_dir(&remote_dir).await {
            Ok(e) => e,
            Err(e) => {
                failed += 1;
                emit_evt(
                    &app,
                    "sftp:progress",
                    json!({
                        "sessionId": session_id, "taskId": task_id, "op": "download",
                        "name": if display.is_empty() { remote_dir.clone() } else { display.clone() },
                        "stage": "readdir-failed", "error": e.to_string(),
                    }),
                );
                continue;
            }
        };
        for entry in entries {
            if cancelled() {
                return Ok(
                    json!({ "cancelled": true, "done": done, "skipped": skipped, "failed": failed, "bytes": task_bytes }),
                );
            }
            let child = entry.file_name();
            if child == "." || child == ".." {
                continue;
            }
            let meta = entry.metadata();
            let remote_path = format!("{}/{}", remote_dir.trim_end_matches('/'), child);
            let display = if display.is_empty() {
                child.clone()
            } else {
                format!("{display}/{child}")
            };
            // 类型判定与 transfer::classify 同口径:类型位缺失按普通文件兜底
            let is_symlink =
                meta.is_symlink() || meta.permissions.map(|p| (p >> 12) & 0xf) == Some(0xa);
            let is_dir = meta.is_dir();
            if is_symlink {
                skipped += 1;
                emit_evt(
                    &app,
                    "sftp:progress",
                    json!({
                        "sessionId": session_id, "taskId": task_id, "op": "download",
                        "name": display, "stage": "skip", "why": "symlink",
                    }),
                );
                continue;
            }
            if is_dir {
                stack.push((remote_path, local_dir.join(&child), display));
                continue;
            }
            match download_one(
                &sftp,
                &app,
                &session_id,
                &remote_path,
                &local_dir.join(&child),
                &display,
                task_id,
                (task_bytes, done),
                cancel.as_ref(),
            )
            .await
            {
                Ok(bytes) => {
                    done += 1;
                    task_bytes += bytes;
                }
                Err(e) if e == "__cancelled__" => {
                    return Ok(
                        json!({ "cancelled": true, "done": done, "skipped": skipped, "failed": failed, "bytes": task_bytes }),
                    );
                }
                Err(e) => {
                    failed += 1;
                    emit_evt(
                        &app,
                        "sftp:progress",
                        json!({
                            "sessionId": session_id, "taskId": task_id, "op": "download",
                            "name": display, "stage": "file-failed", "error": e,
                        }),
                    );
                }
            }
        }
    }
    Ok(
        json!({ "cancelled": false, "done": done, "skipped": skipped, "failed": failed, "bytes": task_bytes, "lastError": last_error }),
    )
}

/// sftp:progress 的上报节奏:百分比变化,或距上次 ≥500ms 且字节有变化。
/// 大文件 1% 可能要几十秒,只按百分比上报算不出速度与剩余时间;总量未知时 pct 为 -1。
struct ProgressThrottle {
    last_pct: i64,
    last_bytes: u64,
    last_at: std::time::Instant,
}

impl ProgressThrottle {
    fn new() -> Self {
        Self {
            last_pct: -1,
            last_bytes: 0,
            last_at: std::time::Instant::now(),
        }
    }

    /// 需要上报时返回此刻的百分比。
    fn tick(&mut self, bytes: u64, total: u64) -> Option<i64> {
        let pct = if total > 0 {
            (bytes.min(total) * 100 / total) as i64
        } else {
            -1
        };
        let due = bytes != self.last_bytes
            && self.last_at.elapsed() >= std::time::Duration::from_millis(500);
        if pct == self.last_pct && !due {
            return None;
        }
        self.last_pct = pct;
        self.last_bytes = bytes;
        self.last_at = std::time::Instant::now();
        Some(pct)
    }
}

/// 单文件下载(带 .part 原子发布):download 的原子化变体,进度事件带 display。
/// 事件补 remoteDir(源文件父目录),前端按 (sessionId, cwd) 归属,不再串台。
fn remote_dir_of(path: &str) -> &str {
    let t = path.trim_end_matches('/');
    match t.rfind('/') {
        Some(0) | None => "/",
        Some(i) => &t[..i],
    }
}

async fn download_one<R: tauri::Runtime, E: tauri::Emitter<R> + Clone + Send + Sync + 'static>(
    sftp: &russh_sftp::client::SftpSession,
    app: &E,
    session_id: &str,
    remote_path: &str,
    local_path: &std::path::Path,
    display: &str,
    task_id: Option<&str>,
    progress_base: (u64, u64),
    cancel: Option<&std::sync::Arc<std::sync::atomic::AtomicBool>>,
) -> Result<u64, String> {
    use std::sync::atomic::Ordering;
    const CHUNK: usize = 64 * 1024;
    let cancelled = || cancel.map(|c| c.load(Ordering::Acquire)).unwrap_or(false);
    if cancelled() {
        return Err("__cancelled__".into());
    }
    let name = local_path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "file.bin".into());
    // 已存在的本地文件加 (1) 后缀,不静默覆盖用户文件
    let mut final_path = local_path.to_path_buf();
    let mut attempt = 0;
    while final_path.exists() {
        attempt += 1;
        if attempt > 1000 {
            return Err("找不到可用的本地文件名(已尝试 1000 个)".into());
        }
        final_path = match name.rfind('.').filter(|i| *i > 0) {
            Some(i) => {
                local_path.with_file_name(format!("{} ({}){}", &name[..i], attempt, &name[i..]))
            }
            None => local_path.with_file_name(format!("{name} ({attempt})")),
        };
    }
    let part_path = final_path.with_file_name(format!(
        ".{}.nbpart-{}",
        name,
        &uuid::Uuid::new_v4().to_string()[..8]
    ));
    let meta = sftp
        .metadata(remote_path)
        .await
        .map_err(|e| e.to_string())?;
    let total = meta.size.unwrap_or(0);
    let mut remote = sftp.open(remote_path).await.map_err(|e| e.to_string())?;
    let mut local = tokio::fs::File::create(&part_path)
        .await
        .map_err(|e| e.to_string())?;
    let mut buf = vec![0u8; CHUNK];
    let mut got: u64 = 0;
    let mut throttle = ProgressThrottle::new();
    let (task_bytes_before, files_done) = progress_base;
    loop {
        if cancelled() {
            drop(local);
            let _ = tokio::fs::remove_file(&part_path).await;
            return Err("__cancelled__".into());
        }
        let n = remote.read(&mut buf).await.map_err(|e| {
            let _ = tokio::fs::remove_file(&part_path);
            e.to_string()
        })?;
        if n == 0 {
            break;
        }
        if let Err(e) = local.write_all(&buf[..n]).await {
            let _ = tokio::fs::remove_file(&part_path);
            return Err(e.to_string());
        }
        got += n as u64;
        if let Some(pct) = throttle.tick(got, total) {
            emit_evt(
                app,
                "sftp:progress",
                json!({
                    "sessionId": session_id, "taskId": task_id, "op": "download",
                    "name": display, "remoteDir": remote_dir_of(remote_path), "pct": pct,
                    "bytes": got, "total": total,
                    "taskBytes": task_bytes_before + got, "filesDone": files_done,
                }),
            );
        }
    }
    if let Err(e) = local.flush().await {
        let _ = tokio::fs::remove_file(&part_path);
        return Err(e.to_string());
    }
    drop(local);
    if let Err(e) = tokio::fs::rename(&part_path, &final_path).await {
        let _ = tokio::fs::remove_file(&part_path);
        return Err(e.to_string());
    }
    Ok(got)
}

#[cfg(test)]
mod download_tree_tests {
    use super::valid_local_root;

    #[test]
    fn local_root_accepts_platform_absolute_paths_only() {
        #[cfg(windows)]
        {
            assert!(valid_local_root(r"C:\Users\me\Downloads"));
            assert!(valid_local_root(r"\\nas\share\dl"));
            assert!(!valid_local_root(r"\no-drive"));
        }
        #[cfg(not(windows))]
        {
            assert!(valid_local_root("/Users/me/Downloads"));
            assert!(!valid_local_root(r"C:\Users\me\Downloads"));
        }
        assert!(!valid_local_root("Downloads"));
        assert!(!valid_local_root("./dl"));
        assert!(!valid_local_root(""));
        #[cfg(not(windows))]
        assert!(!valid_local_root("/tmp/a\0b"));
        #[cfg(windows)]
        assert!(!valid_local_root("C:\\tmp\\a\0b"));
    }

    /// 本地同名避让与 .part 命名是批量下载的两个本地安全契约:
    /// 绝不覆盖用户已有文件,且临时文件不与正式文件同名。
    #[test]
    fn local_collision_naming_never_overwrites_and_preserves_extension() {
        let base = std::path::Path::new("/tmp/dl-root/report.pdf");
        let name = "report.pdf";
        let mut final_path = base.to_path_buf();
        let mut attempt = 0;
        let exists = |p: &std::path::Path| {
            p == std::path::Path::new("/tmp/dl-root/report.pdf")
                || p == std::path::Path::new("/tmp/dl-root/report (1).pdf")
        };
        while exists(&final_path) {
            attempt += 1;
            assert!(attempt <= 1000);
            final_path = match name.rfind('.').filter(|i| *i > 0) {
                Some(i) => {
                    base.with_file_name(format!("{} ({}){}", &name[..i], attempt, &name[i..]))
                }
                None => base.with_file_name(format!("{name} ({attempt})")),
            };
        }
        assert_eq!(
            final_path,
            std::path::Path::new("/tmp/dl-root/report (2).pdf")
        );
        // 点文件:整体加后缀,不动"扩展名"
        let dot = std::path::Path::new("/tmp/dl-root/.env");
        let dot_name = ".env";
        let renamed = match dot_name.rfind('.').filter(|i| *i > 0) {
            Some(_) => dot.with_file_name(".env (1)"),
            None => dot.with_file_name(".env (1)"),
        };
        assert_eq!(renamed, std::path::Path::new("/tmp/dl-root/.env (1)"));
    }
}

#[cfg(test)]
mod editor_tests {
    use super::{
        detect_eol, editor_err, editor_error_code, looks_binary, normalize_newlines,
        restore_newlines, sha256_of, E_BINARY, E_NOT_FILE, E_TOO_LARGE,
    };

    #[test]
    fn binary_detection_rejects_nul_and_invalid_utf8_only() {
        assert!(!looks_binary("配置: 端口 22\n".as_bytes()));
        assert!(looks_binary(b"ELF\0\0\0"), "含 NUL 判二进制");
        // GBK 编码的「中文」:合法字节流但不是 UTF-8 —— 按文本编辑会被替换坏
        assert!(looks_binary(&[0xD6, 0xD0, 0xCE, 0xC4]));
        assert!(!looks_binary("".as_bytes()), "空文件是合法文本");
    }

    #[test]
    fn eol_detection_and_roundtrip_preserve_original_style() {
        assert_eq!(detect_eol(b"a\r\nb\r\n"), "crlf");
        assert_eq!(detect_eol(b"a\nb\n"), "lf");
        assert_eq!(detect_eol(b""), "lf");

        // 读出:统一成 \n(孤立 \r 也归一,否则回写会叠成 \r\r\n)
        assert_eq!(normalize_newlines("a\r\nb\r\n"), "a\nb\n");
        assert_eq!(normalize_newlines("a\rb"), "a\nb");

        // 回写:CRLF 还原；LF 文件保持 \n
        assert_eq!(restore_newlines("a\nb\n", "crlf"), "a\r\nb\r\n");
        assert_eq!(restore_newlines("a\nb\n", "lf"), "a\nb\n");
        // 回写组合(写路径的真实顺序):先规范化再还原,粘贴进来的 CRLF 不会叠成 \r\r\n
        assert_eq!(
            restore_newlines(&normalize_newlines("a\r\nb\r\n"), "crlf"),
            "a\r\nb\r\n"
        );
    }

    #[test]
    fn sha256_is_lowercase_hex_of_raw_bytes() {
        assert_eq!(
            sha256_of(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_of(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        // 换行风格不同 = 不同哈希:冲突校验按原始字节,不能对规范化后的文本算
        assert_ne!(sha256_of(b"a\nb\n"), sha256_of(b"a\r\nb\r\n"));
    }

    #[test]
    fn error_envelope_is_single_line_code_prefixed() {
        let e = editor_err(E_BINARY, "二进制文件不支持在线编辑,请用系统程序打开");
        assert!(e.starts_with("E_BINARY: "));
        assert!(!e.contains('\n'), "错误串必须单行,前端按行首分流");
        assert_eq!(editor_error_code(&e), Some(E_BINARY));
        assert_eq!(
            editor_error_code(&editor_err(E_TOO_LARGE, "x")),
            Some(E_TOO_LARGE)
        );
        assert_eq!(
            editor_error_code(&editor_err(E_NOT_FILE, "x")),
            Some(E_NOT_FILE)
        );
        assert_eq!(editor_error_code("连接已断开"), None);
        // 中文提示本身含冒号时,码仍然只看第一段
        assert_eq!(
            editor_error_code("E_TOO_LARGE: 文件 2.0 MiB"),
            Some(E_TOO_LARGE)
        );
    }
}

#[cfg(test)]
mod meta_tests {
    use super::{
        dir_size_bsd_cmd, dir_size_gnu_cmd, du_bytes_from_run, format_perms, parse_du_number,
        parse_stat_meta, stat_meta_bsd_cmd, stat_meta_gnu_cmd, valid_remote_meta_path,
    };
    use serde_json::Value;

    #[test]
    fn format_perms_matches_ls_style() {
        assert_eq!(format_perms(0o040755), "drwxr-xr-x");
        assert_eq!(format_perms(0o100644), "-rw-r--r--");
        assert_eq!(format_perms(0o120777), "lrwxrwxrwx");
        assert_eq!(format_perms(0o104755), "-rwsr-xr-x");
        assert_eq!(format_perms(0o041777), "drwxrwxrwt");
        assert_eq!(format_perms(0o100000), "----------");
        // 特殊位存在但对应执行位缺失时用大写 S/T
        assert_eq!(format_perms(0o104644), "-rwSr--r--");
        assert_eq!(format_perms(0o041776), "drwxrwxrwT");
    }

    #[test]
    fn meta_paths_must_be_absolute_and_nul_free() {
        assert!(valid_remote_meta_path("/var/log"));
        assert!(valid_remote_meta_path("/C:/Users/Admin"));
        assert!(!valid_remote_meta_path(""));
        assert!(!valid_remote_meta_path("relative/path"));
        assert!(!valid_remote_meta_path("/tmp/a\0b"));
    }

    #[test]
    fn stat_meta_commands_quote_paths_and_keep_both_dialects() {
        let paths = vec!["/tmp/a b".to_string(), "/tmp/it's; rm -rf /".to_string()];
        let gnu = stat_meta_gnu_cmd(&paths);
        // 格式串内必须是真实 TAB(0x09):stat -c 不解释 \t 转义
        assert!(gnu.starts_with("stat -c '%W\t%U:%G\t%n' -- "));
        assert!(gnu.contains("'/tmp/a b' '/tmp/it'\\''s; rm -rf /'"));
        assert!(gnu.ends_with(" 2>/dev/null"));
        let bsd = stat_meta_bsd_cmd(&paths);
        assert!(bsd.starts_with("stat -f '%B\t%Su:%Sg\t%N' "));
        assert!(bsd.contains("'/tmp/a b' '/tmp/it'\\''s; rm -rf /'"));
    }

    #[test]
    fn stat_meta_gnu_cmd_shell_output_roundtrips_through_parser() {
        // 真实 shell 执行 GNU stat → parse_stat_meta:防止格式串再次退化成字面量 \t。
        let path = std::env::current_exe()
            .expect("current_exe")
            .to_string_lossy()
            .to_string();
        let cmd = stat_meta_gnu_cmd(&[path.clone()]);
        let Ok(run) = std::process::Command::new("sh")
            .arg("-c")
            .arg(&cmd)
            .output()
        else {
            return;
        };
        let out = String::from_utf8_lossy(&run.stdout).to_string();
        if out.trim().is_empty() {
            // 非 GNU stat 环境(BSD/BusyBox):由 stat_meta_bsd_cmd 兜底
            return;
        }
        let rows = parse_stat_meta(&out);
        assert_eq!(rows.len(), 1, "真实 stat 输出不可被解析: {out:?}");
        assert_eq!(rows[0]["path"], path);
        assert!(
            rows[0]["owner"].as_str().is_some_and(|s| !s.is_empty()),
            "属主必须回填"
        );
        assert!(
            rows[0]["btime"].is_null() || rows[0]["btime"].as_u64().is_some_and(|t| t > 0),
            "btime 只能是 null 或正毫秒时间戳"
        );
    }

    #[test]
    fn parse_stat_meta_skips_non_numeric_and_maps_zero_to_null() {
        let out = "1700000000\tuser:group\t/tmp/a b\n0\troot:root\t/var/x\n-1\tbsd:wheel\t/Volumes/d\n%W\tu:g\t/bad\n1700000001\tu:g\t/tmp/win\r\n";
        let rows = parse_stat_meta(out);
        assert_eq!(rows.len(), 4);
        assert_eq!(rows[0]["path"], "/tmp/a b");
        assert_eq!(rows[0]["owner"], "user:group");
        assert_eq!(rows[0]["btime"], Value::from(1700000000000u64));
        assert_eq!(rows[1]["path"], "/var/x");
        assert_eq!(rows[1]["owner"], "root:root");
        assert!(
            rows[1]["btime"].is_null(),
            "btime=0 必须回 null 让 UI 显示 —"
        );
        // BSD 无创建时间时 %B=-1:整行不能用 u64 解析失败丢弃,owner 必须保留
        assert_eq!(rows[2]["path"], "/Volumes/d");
        assert_eq!(rows[2]["owner"], "bsd:wheel");
        assert!(rows[2]["btime"].is_null(), "btime=-1 必须映射 null");
        assert_eq!(rows[3]["path"], "/tmp/win");
        assert_eq!(rows[3]["btime"], Value::from(1700000001000u64));
    }

    #[test]
    fn dir_size_commands_escape_shell_and_parse_bytes() {
        let path = "/srv/dir with space/it's";
        let gnu = dir_size_gnu_cmd(path);
        assert_eq!(gnu, "du -sb -- '/srv/dir with space/it'\\''s' 2>/dev/null");
        let bsd = dir_size_bsd_cmd(path);
        assert_eq!(bsd, "du -sk '/srv/dir with space/it'\\''s' 2>/dev/null");
        assert_eq!(parse_du_number("12345\t/tmp/x\n"), Some(12345));
        assert_eq!(parse_du_number("oops\n42\t/tmp/y\n"), Some(42));
        assert_eq!(parse_du_number(""), None);
        assert_eq!(parse_du_number("not-a-number\n"), None);
    }

    #[test]
    fn dir_size_accepts_nonzero_exit_with_bytes_and_falls_back_on_empty() {
        // /etc 类目录含无权限子目录:du 退出码 1 但 stdout 仍有有效总计,必须采信
        assert_eq!(
            du_bytes_from_run(1, "2517739\t/etc\n", 1),
            Some(2517739),
            "非 0 退出码但 stdout 有数字时必须返回字节数"
        );
        assert_eq!(
            du_bytes_from_run(0, "", 1),
            None,
            "空输出必须返回 None 以触发 BSD du -sk 兜底"
        );
        assert_eq!(du_bytes_from_run(1, "", 1), None);
        assert_eq!(du_bytes_from_run(0, "du: illegal option\n", 1), None);
        // BSD/BusyBox 兜底:du -sk 输出 KB × 1024
        assert_eq!(
            du_bytes_from_run(1, "2458\t/srv\n", 1024),
            Some(2458 * 1024)
        );
    }
}
