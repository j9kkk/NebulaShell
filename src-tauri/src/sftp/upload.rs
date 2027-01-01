// SFTP 单文件上传：独占临时文件 `.nbpart-*` 写入、冲突策略探测与原子发布。
use super::transfer::{ProgressThrottle, PublishGate};
use serde_json::{json, Value};
use std::path::PathBuf;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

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

pub(super) fn upload_flags(policy: &str) -> Result<russh_sftp::protocol::OpenFlags, String> {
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

pub(super) fn valid_remote_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains('\0')
}

pub(super) fn renamed_upload_name(name: &str, index: usize) -> String {
    crate::session_meta::numbered_name(name, index)
}

/// Exclusive CREATE is the backend guard, including a race after a frontend list.
/// Only the explicitly selected overwrite policy can ever request TRUNCATE.
/// task_id/cancel:任务中心归属与在途取消;取消返回 cancelled 而非报错。
#[allow(clippy::too_many_arguments)]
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
    upload_with_policy_and_gate(
        sftp,
        app,
        session_id,
        local_path,
        remote_dir,
        remote_name,
        conflict_policy,
        task_id,
        cancel,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn upload_with_policy_and_gate<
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
    publish_gate: Option<PublishGate>,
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
            crate::events::emit_evt(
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
    // 紧挨发布前检查取消/提交门闩，避免在 shutdown 期间被接受的取消仍发起发布。
    let can_publish = match &publish_gate {
        Some(gate) => gate(),
        None => !cancel
            .as_ref()
            .map(|c| c.load(Ordering::Acquire))
            .unwrap_or(false),
    };
    if !can_publish {
        let _ = sftp.remove_file(&part_path).await;
        return Ok(json!({ "remotePath": final_path, "cancelled": true }));
    }
    // 发布:non-overwrite 优先走 hardlink@openssh.com(未声明扩展的标准 SFTP v3 回退普通 RENAME);
    // 仅显式 overwrite 走 posix-rename 原子替换。若服务端不支持 posix-rename,
    // russh-sftp 仅回退普通 RENAME 而不会删除目标,确保不会误删原件。
    let published = super::publish_remote_file(
        sftp,
        &part_path,
        &final_path,
        conflict_policy == "overwrite",
    )
    .await;
    if let Err(e) = published {
        let _ = sftp.remove_file(&part_path).await;
        return Err(format!("发布上传文件失败: {e}"));
    }
    Ok(
        json!({ "remotePath": final_path, "renamed": chosen_name != name, "skipped": false, "bytes": sent }),
    )
}
