// 目录/批量递归下载引擎：.nbpart 原子发布、取消与逐项失败隔离。
use super::meta::remote_dir_of;
use super::transfer::ProgressThrottle;
use crate::events::emit_evt;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// 本地下载目标必须是本平台的绝对路径:Windows 是 `C:\…` / `\\server\share\…`,
/// 不能按 `/` 开头判断(那样 Windows 上多选/目录下载必然被拒)。
pub(super) fn valid_local_root(path: &str) -> bool {
    !path.contains('\0') && std::path::Path::new(path).is_absolute()
}

/// 跨同代次只读重试共享的递归下载进度与已完成远端路径集合：
/// 若中途遭遇 SFTP 通道死亡并在同 epoch 重试，跳过已成功落盘的远端文件，
/// 避免重复下载、重复覆写或生成 `foo (1).txt` 重复副本。
#[derive(Default)]
pub struct DownloadTreeState {
    completed_remote: std::collections::HashSet<String>,
    recorded_skips: std::collections::HashSet<String>,
    recorded_failures: std::collections::HashSet<String>,
    done: u64,
    skipped: u64,
    failed: u64,
    task_bytes: u64,
    last_error: Option<String>,
}

/// 目录/批量递归下载引擎(任务中心编排,文件字节不进 JS)。
/// - local_root 必须已存在:多选/目录下载共用,逐项写入其下;
/// - 单文件/空目录逐项执行,普通单文件业务错误不中断其它项;
/// - 遇通道死亡/超时错误立即中止并向上返回 Err,由外层按同 epoch 自愈恢复;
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
    let mut state = DownloadTreeState::default();
    download_tree_with_state(
        sftp,
        app,
        session_id,
        remote_root,
        local_root,
        task_id,
        cancel,
        &mut state,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn download_tree_with_state<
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
    state: &mut DownloadTreeState,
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
        if state.completed_remote.contains(&root_path) {
            return Ok(json!({
                "cancelled": false, "done": state.done, "skipped": state.skipped,
                "failed": state.failed, "bytes": state.task_bytes, "lastError": None::<String>
            }));
        }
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
            (state.task_bytes, state.done),
            cancel.as_ref(),
        )
        .await
        {
            Ok(bytes) => {
                state.completed_remote.insert(root_path);
                state.done += 1;
                state.task_bytes += bytes;
                Ok(json!({
                    "cancelled": false, "done": state.done, "skipped": 0,
                    "failed": 0, "bytes": state.task_bytes, "lastError": None::<String>
                }))
            }
            Err(e) if e == "__cancelled__" => Ok(
                json!({ "cancelled": true, "done": 0, "skipped": 0, "failed": 0, "lastError": None::<String> }),
            ),
            Err(e) if super::is_channel_dead_error(&e) => Err(e),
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
            return Ok(json!({
                "cancelled": true, "done": state.done, "skipped": state.skipped,
                "failed": state.failed, "bytes": state.task_bytes
            }));
        }
        if let Err(e) = tokio::fs::create_dir_all(&local_dir).await {
            if state
                .recorded_failures
                .insert(format!("mkdir:{remote_dir}"))
            {
                state.failed += 1;
            }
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
                let msg = e.to_string();
                // 通道死亡或根目录自身无法列举时直接返回 Err，避免把致命失败吞成 ok:true / failed:1，
                // 同时让外层只读自愈逻辑在同代次重试失败时完整保留双错原因。
                if display.is_empty() || super::is_channel_dead_error(&msg) {
                    return Err(msg);
                }
                if state
                    .recorded_failures
                    .insert(format!("readdir:{remote_dir}"))
                {
                    state.failed += 1;
                    state.last_error = Some(format!("{display}: {msg}"));
                }
                emit_evt(
                    &app,
                    "sftp:progress",
                    json!({
                        "sessionId": session_id, "taskId": task_id, "op": "download",
                        "name": display.clone(),
                        "stage": "readdir-failed", "error": msg,
                    }),
                );
                continue;
            }
        };
        for entry in entries {
            if cancelled() {
                return Ok(json!({
                    "cancelled": true, "done": state.done, "skipped": state.skipped,
                    "failed": state.failed, "bytes": state.task_bytes
                }));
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
                if state.recorded_skips.insert(remote_path) {
                    state.skipped += 1;
                    emit_evt(
                        &app,
                        "sftp:progress",
                        json!({
                            "sessionId": session_id, "taskId": task_id, "op": "download",
                            "name": display, "stage": "skip", "why": "symlink",
                        }),
                    );
                }
                continue;
            }
            if is_dir {
                stack.push((remote_path, local_dir.join(&child), display));
                continue;
            }
            // 同代次重试恢复：已成功落盘的远端文件跳过，绝不重复下载或生成 `(1)` 重复文件。
            if state.completed_remote.contains(&remote_path) {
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
                (state.task_bytes, state.done),
                cancel.as_ref(),
            )
            .await
            {
                Ok(bytes) => {
                    state.completed_remote.insert(remote_path);
                    state.done += 1;
                    state.task_bytes += bytes;
                }
                Err(e) if e == "__cancelled__" => {
                    return Ok(json!({
                        "cancelled": true, "done": state.done, "skipped": state.skipped,
                        "failed": state.failed, "bytes": state.task_bytes
                    }));
                }
                Err(e) if super::is_channel_dead_error(&e) => {
                    return Err(e);
                }
                Err(e) => {
                    if state.recorded_failures.insert(remote_path) {
                        state.failed += 1;
                        state.last_error = Some(format!("{display}: {e}"));
                    }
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
    Ok(json!({
        "cancelled": false, "done": state.done, "skipped": state.skipped,
        "failed": state.failed, "bytes": state.task_bytes, "lastError": state.last_error
    }))
}

/// 单文件下载(带 .part 原子发布):download 的原子化变体,进度事件带 display。
/// 事件补 remoteDir(源文件父目录),前端按 (sessionId, cwd) 归属,不再串台。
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
        let n = match remote.read(&mut buf).await {
            Ok(n) => n,
            Err(e) => {
                drop(local);
                let _ = tokio::fs::remove_file(&part_path).await;
                return Err(e.to_string());
            }
        };
        if n == 0 {
            break;
        }
        if let Err(e) = local.write_all(&buf[..n]).await {
            drop(local);
            let _ = tokio::fs::remove_file(&part_path).await;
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
        drop(local);
        let _ = tokio::fs::remove_file(&part_path).await;
        return Err(e.to_string());
    }
    drop(local);
    if let Err(e) = tokio::fs::rename(&part_path, &final_path).await {
        let _ = tokio::fs::remove_file(&part_path).await;
        return Err(e.to_string());
    }
    Ok(got)
}
