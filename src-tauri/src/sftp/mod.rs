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
mod download_finalize;
mod download_orchestrator;
mod download_pipeline;
mod download_tree;
mod editor;
#[cfg(test)]
mod editor_test;
mod local_open;
mod meta;
mod resume;
mod resume_io;
#[cfg(test)]
mod tests;
mod transfer;
mod upload;

pub(crate) use crate::session_meta::normalize_abs;
pub use crate::session_meta::{is_windows_drive_path, normalize_sftp_path};

#[cfg(test)]
pub(crate) use download_finalize::{
    finalize_cancelled_or_paused, finalize_failure, DownloadFinalizerCtx,
};
pub(crate) use download_finalize::{OrchestratedDownloadRequest, PauseGate, TerminalGateOutcome};
pub(crate) use download_orchestrator::download_orchestrated;
#[cfg(test)]
pub(crate) use download_orchestrator::download_orchestrated_for_test;
pub(crate) use download_pipeline::PipelineConfig;
pub(crate) use download_tree::download_tree_with_state_and_gate;
pub use download_tree::{download_tree, download_tree_with_state, DownloadTreeState};
#[cfg(test)]
pub(crate) use download_tree::{download_tree_for_test, DownloadTreeTestHooks};
pub use editor::{
    detect_eol, editor_err, editor_error_code, looks_binary, normalize_newlines, read_text,
    restore_newlines, sha256_of, write_text, write_text_with_options, WriteTextOptions,
    EDIT_MAX_BYTES, EDIT_MAX_LIMIT_BYTES, E_ATOMIC_UNSUPPORTED, E_BINARY, E_NOT_FILE, E_TOO_LARGE,
};
pub use local_open::{open_remote, open_with_default_app, reveal_in_file_manager};
pub use meta::{
    dir_size, dir_size_bsd_cmd, dir_size_gnu_cmd, du_bytes_from_run, format_perms, parse_du_number,
    parse_stat_meta, parse_windows_drives, stat_meta, stat_meta_bsd_cmd, stat_meta_gnu_cmd,
    DRIVES_PROBE_CMD,
};
#[cfg(test)]
pub(crate) use resume::{open_regular_part_nofollow, PersistOutcome, RollingTail, StopIntentGuard};
pub(crate) use resume::{record_stop_intent, stop_intent_of, StopIntent};
pub use resume::{DownloadCheckpoint, DownloadResumeStore};
#[cfg(test)]
pub(crate) use resume_io::stop_intents_len_for_test;
pub use transfer::{download, download_with_policy, upload, upload_with_policy};
#[cfg(test)]
pub(crate) use transfer::{
    download_with_policy_for_test, download_with_policy_inject_flush_error, DownloadTestHooks,
};
pub(crate) use transfer::{upload_with_policy_and_gate, PublishGate};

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

/// SFTP 通道死亡特征:缓存通道挂在已死/半死的子通道上时,russh-sftp 的
/// 每请求超时报 "Timeout",事件循环 EOF 后发送端仍开放则报 "session closed",
/// 底层写通道/发送通道关闭或发送端丢弃时报 "channel closed" / "write channel closed" / "sender dropped"。
pub fn is_channel_dead_error(e: &str) -> bool {
    let lower = e.to_ascii_lowercase();
    e.contains("Timeout")
        || e.contains("session closed")
        || e.contains("UnexpectedEof")
        || lower.contains("channel closed")
        || lower.contains("sender dropped")
}

/// 删除操作的结构化错误：保留对外展示文案，同时记录整个遍历/删除过程中
/// 是否曾命中通道死亡/超时特征，防止首个业务错误（如权限拒绝）掩盖后续超时。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoveError {
    pub message: String,
    pub channel_dead: bool,
}

impl std::fmt::Display for RemoveError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

pub async fn remove(
    sftp: &russh_sftp::client::SftpSession,
    path: &str,
    is_dir: bool,
    recursive: bool,
) -> Result<(), String> {
    remove_checked(sftp, path, is_dir, recursive)
        .await
        .map_err(|e| e.message)
}

pub async fn remove_checked(
    sftp: &russh_sftp::client::SftpSession,
    path: &str,
    is_dir: bool,
    recursive: bool,
) -> Result<(), RemoveError> {
    let single_err = |e: russh_sftp::client::error::Error| {
        let message = e.to_string();
        RemoveError {
            channel_dead: is_channel_dead_error(&message),
            message,
        }
    };
    if !is_dir {
        return sftp.remove_file(path).await.map_err(single_err);
    }
    if !recursive {
        return sftp.remove_dir(path).await.map_err(single_err);
    }
    // 递归删除:栈式遍历(download_tree 同款,避免 async 递归装箱)。
    // 条目一律 lstat 分型 —— 符号链接按文件删、绝不跟随,防止误删链接目标。
    // 失败不中断:记首个错误、跳过该子项继续删兄弟,最后统一报错(目录留残壳);
    // 同时跟踪全过程是否出现通道死亡/超时错误,确保不被先前的业务错误掩盖。
    let root = path.trim_end_matches('/').to_string();
    let mut pending: Vec<String> = vec![root.clone()];
    // 各目录按"处理完成"顺序收集;反转后子目录必在父目录之前,逐层 rmdir
    let mut to_rmdir: Vec<String> = Vec::new();
    let mut first_error: Option<(String, String)> = None; // (路径, 错误)
    let mut error_count: usize = 0;
    let mut channel_dead = false;
    let mut record_err = |p: String, e: russh_sftp::client::error::Error| {
        let msg = e.to_string();
        if is_channel_dead_error(&msg) {
            channel_dead = true;
        }
        error_count += 1;
        if first_error.is_none() {
            first_error = Some((p, msg));
        }
    };
    while let Some(dir) = pending.pop() {
        let rd = match sftp.read_dir(&dir).await {
            Ok(rd) => rd,
            Err(e) => {
                record_err(dir.clone(), e);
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
                    record_err(p, e);
                    continue;
                }
            };
            if meta.is_dir() {
                pending.push(p);
            } else if let Err(e) = sftp.remove_file(&p).await {
                record_err(p, e);
            }
        }
        to_rmdir.push(dir);
    }
    for dir in to_rmdir.into_iter().rev() {
        // 尽力清理后续目录,同时记录目录自身删除失败(不得静默吞掉导致虚假 Ok)
        if let Err(e) = sftp.remove_dir(&dir).await {
            record_err(dir, e);
        }
    }
    if let Some((p, e)) = first_error {
        let message = if error_count > 1 {
            format!("{p}: {e}（共 {error_count} 次操作失败）")
        } else {
            format!("{p}: {e}")
        };
        return Err(RemoveError {
            message,
            channel_dead,
        });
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

/// `publish_remote_file` 的发布结果：
/// - `Clean`：正式文件已发布且临时路径已移走或清理完毕；
/// - `TempLeftover`：正式文件已由 `hardlink@openssh.com` 原子发布成功（绝不可重试发布），
///   但清理临时链接失败，调用方应将临时路径保留至回收台账以便后续清理。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PublishRemoteOutcome {
    Clean,
    TempLeftover,
}

/// 远端文件发布（上传、另存与跨主机复制共用）：
/// - `overwrite = true`：`posix-rename@openssh.com` 原子替换；服务端不支持该扩展时
///   `russh-sftp` 仅回退普通 `RENAME`，不删除目标，并保留底层错误类型供调用方区分。
/// - `overwrite = false`：
///   1. 优先调用 `hardlink@openssh.com`（`sftp.hardlink(part, target)`）：
///      - 返回 `Ok(true)`：内核 `link(2)` 已将 `part` 原子发布到 `target`（目标已存在时
///        由内核原子拒绝，避免 OpenSSH 普通 `RENAME` 在不支持硬链接的磁盘上退化为
///        `stat + rename` 覆盖并发写入）。随后仅尽力清理临时链接 `part`，清理失败绝不
///        伪装成发布失败或触发上层重试，而是返回 `Ok(PublishRemoteOutcome::TempLeftover)`
///        指示存在残留以便跨机复制保留到台账回收。
///      - 返回 `Err(err)`：服务端已声明支持 `hardlink@openssh.com` 但本次调用失败（如目标
///        已存在冲突、底层文件系统不支持硬链接、权限不足或通道异常）。严禁回退普通
///        `RENAME`，直接向上返回原错误。
///      - 返回 `Ok(false)`：服务端在 `SSH_FXP_VERSION` 中未声明 `hardlink@openssh.com`
///        扩展。对这类标准 SFTP v3 服务仍按协议原约定走普通 `RENAME` 拒绝已存在目标以保持
///        兼容；该分支防覆盖语义依赖于服务端严格遵守 SFTP v3 协议边界。
pub(crate) async fn publish_remote_file(
    sftp: &russh_sftp::client::SftpSession,
    part: &str,
    target: &str,
    overwrite: bool,
) -> Result<PublishRemoteOutcome, russh_sftp::client::error::Error> {
    if overwrite {
        return sftp
            .posix_rename(part, target)
            .await
            .map(|()| PublishRemoteOutcome::Clean);
    }
    match sftp.hardlink(part, target).await {
        Ok(true) => {
            // 正式目标已由 hardlink 原子发布，只清理临时链接；清理失败不可假装发布失败或重试，
            // 通过 TempLeftover 明确指示存在残留，供跨机复制保留至回收台账。
            if let Err(err) = sftp.remove_file(part).await {
                eprintln!(
                    "[sftp] hardlink 发布 {target} 成功，但清理临时链接 {part} 失败（保留残留标记）: {err}"
                );
                return Ok(PublishRemoteOutcome::TempLeftover);
            }
            Ok(PublishRemoteOutcome::Clean)
        }
        Err(err) => Err(err),
        Ok(false) => sftp
            .rename(part, target)
            .await
            .map(|()| PublishRemoteOutcome::Clean),
    }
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
