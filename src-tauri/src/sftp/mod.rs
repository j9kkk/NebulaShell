// SFTP 操作:列目录/建目录/删除/重命名/权限/上传/下载(带进度)/递归目录下载/在线编辑
//
// 原单文件 sftp.rs 已按职责拆为 sftp/ 目录:
// - mod.rs            基础 CRUD(list/mkdir/rename/remove/chmod)、路径上一级与公开门面导出;
// - meta.rs           权限格式化、stat_meta / dir_size 远端命令构造与输出解析、盘符探测;
// - transfer.rs       upload / download(含 ≥8 MiB 并发分段下载与 remote.seek(start))与进度节流;
// - download_tree.rs  download_tree / download_one 递归目录下载与 .nbpart 原子发布;
// - editor.rs         在线编辑 read_text / write_text、二进制探测、EOL 保留与 SHA-256 冲突检测;
// - local_open.rs     open_remote / reveal / 系统程序打开、本机临时打开文件清洗与回收;
// - tests.rs          原 sftp.rs 中 5 处内联测试块;
// 子模块仅向下依赖 ssh / session_meta / events，彼此无循环依赖。
mod download_tree;
mod editor;
mod local_open;
mod meta;
#[cfg(test)]
mod tests;
mod transfer;

pub(crate) use crate::session_meta::normalize_abs;
pub use crate::session_meta::{is_windows_drive_path, normalize_sftp_path};

pub use download_tree::download_tree;
pub use editor::{
    detect_eol, editor_err, editor_error_code, looks_binary, normalize_newlines, read_text,
    restore_newlines, sha256_of, write_text, EDIT_MAX_BYTES, EDIT_MAX_LIMIT_BYTES, E_BINARY,
    E_NOT_FILE, E_TOO_LARGE,
};
pub use local_open::{open_remote, open_with_default_app, reveal_in_file_manager};
pub use meta::{
    dir_size, dir_size_bsd_cmd, dir_size_gnu_cmd, du_bytes_from_run, format_perms, parse_du_number,
    parse_stat_meta, parse_windows_drives, stat_meta, stat_meta_bsd_cmd, stat_meta_gnu_cmd,
    DRIVES_PROBE_CMD,
};
pub use transfer::{download, upload, upload_with_policy};

use serde_json::{json, Value};

fn attr_val(e: &russh_sftp::protocol::FileAttributes) -> (bool, u64, u64) {
    (
        e.is_dir(),
        e.size.unwrap_or(0),
        e.mtime.unwrap_or(0) as u64 * 1000,
    )
}

/// 计算 SFTP 路径的上一级父目录:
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
