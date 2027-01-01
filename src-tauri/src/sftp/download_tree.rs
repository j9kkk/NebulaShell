// 目录/批量递归下载引擎：.nbpart 原子发布、取消与逐项失败隔离。
use super::meta::remote_dir_of;
use crate::events::emit_evt;
use serde_json::{json, Value};
use tokio::io::AsyncWriteExt;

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
/// - 每文件先写 .<name>.nbpart-<tag> 再原子非覆盖发布(已有文件按共享规则避让重命名),取消/失败不留半成品;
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
    download_tree_with_state_and_gate(
        sftp,
        app,
        session_id,
        remote_root,
        local_root,
        task_id,
        cancel,
        None,
        state,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn download_tree_with_state_and_gate<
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
    finish_gate: Option<super::PublishGate>,
    state: &mut DownloadTreeState,
) -> Result<Value, String> {
    download_tree_with_state_and_mode(
        sftp,
        app,
        session_id,
        remote_root,
        local_root,
        task_id,
        cancel,
        finish_gate,
        state,
        #[cfg(test)]
        super::transfer::PublishNoReplaceMode::Native,
        #[cfg(test)]
        DownloadTreeTestHooks::default(),
    )
    .await
}

#[cfg(test)]
#[derive(Default)]
pub(crate) struct DownloadTreeTestHooks {
    /// 每个文件在每次同步 hard_link 尝试前调用（参数为当前文件名与 attempt 序号）
    pub(crate) before_hard_link: Option<std::sync::Arc<dyn Fn(&str, usize) + Send + Sync>>,
    /// 每个文件同步 hard_link 提交成功后调用（参数为当前文件名与 attempt 序号）
    pub(crate) after_hard_link_commit: Option<std::sync::Arc<dyn Fn(&str, usize) + Send + Sync>>,
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn download_tree_for_test<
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
    finish_gate: Option<super::PublishGate>,
    hooks: DownloadTreeTestHooks,
) -> Result<Value, String> {
    let mut state = DownloadTreeState::default();
    download_tree_with_state_and_mode(
        sftp,
        app,
        session_id,
        remote_root,
        local_root,
        task_id,
        cancel,
        finish_gate,
        &mut state,
        super::transfer::PublishNoReplaceMode::Native,
        hooks,
    )
    .await
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(super) async fn download_tree_with_publish_mode<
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
    publish_mode: super::transfer::PublishNoReplaceMode,
) -> Result<Value, String> {
    let mut state = DownloadTreeState::default();
    download_tree_with_state_and_mode(
        sftp,
        app,
        session_id,
        remote_root,
        local_root,
        task_id,
        cancel,
        None,
        &mut state,
        publish_mode,
        DownloadTreeTestHooks::default(),
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn download_tree_with_state_and_mode<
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
    finish_gate: Option<super::PublishGate>,
    state: &mut DownloadTreeState,
    #[cfg(test)] publish_mode: super::transfer::PublishNoReplaceMode,
    #[cfg(test)] test_hooks: DownloadTreeTestHooks,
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
    let finish_cancelled = || match &finish_gate {
        Some(gate) => !gate(),
        None => cancelled(),
    };
    if cancelled() {
        return Ok(json!({
            "cancelled": true, "done": state.done, "skipped": state.skipped,
            "failed": state.failed, "bytes": state.task_bytes, "lastError": state.last_error
        }));
    }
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
        return Ok(json!({
            "cancelled": finish_cancelled(), "done": 0, "skipped": 1, "failed": 0, "lastError": None::<String>
        }));
    }
    if !root_meta.is_dir() {
        if state.completed_remote.contains(&root_path) {
            return Ok(json!({
                "cancelled": finish_cancelled(), "done": state.done, "skipped": state.skipped,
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
            #[cfg(test)]
            publish_mode,
            #[cfg(test)]
            &test_hooks,
        )
        .await
        {
            Ok(bytes) => {
                state.completed_remote.insert(root_path);
                state.done += 1;
                state.task_bytes += bytes;
                // 最后一项提交后仍复查取消：已提交文件不回滚，若取消已到达则返回 cancelled: true。
                Ok(json!({
                    "cancelled": finish_cancelled(), "done": state.done, "skipped": 0,
                    "failed": 0, "bytes": state.task_bytes, "lastError": None::<String>
                }))
            }
            Err(e) if e == "__cancelled__" => Ok(
                json!({ "cancelled": true, "done": state.done, "skipped": state.skipped, "failed": state.failed, "bytes": state.task_bytes, "lastError": None::<String> }),
            ),
            Err(e) if super::is_channel_dead_error(&e) => Err(e),
            Err(e) => Ok(
                json!({ "cancelled": finish_cancelled(), "done": 0, "skipped": 0, "failed": 1, "lastError": Some(format!("{root_name}: {e}")) }),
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
                #[cfg(test)]
                publish_mode,
                #[cfg(test)]
                &test_hooks,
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
    // 整批最后一项结束后复查取消（并经 finish_gate 原子收口）：已提交文件不回滚，
    // 若最后一项提交期间或之后已触发取消，必须返回 cancelled: true。
    Ok(json!({
        "cancelled": finish_cancelled(), "done": state.done, "skipped": state.skipped,
        "failed": state.failed, "bytes": state.task_bytes, "lastError": state.last_error
    }))
}

enum TreePublishOutcome {
    Published,
    Cancelled,
    Err(String),
}

/// 单文件下载(带 .part 原子非覆盖发布):download 的原子化变体,进度事件带 display。
/// 事件补 remoteDir(源文件父目录),前端按 (sessionId, cwd) 归属,不再串台。
#[allow(clippy::too_many_arguments)]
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
    #[cfg(test)] publish_mode: super::transfer::PublishNoReplaceMode,
    #[cfg(test)] test_hooks: &DownloadTreeTestHooks,
) -> Result<u64, String> {
    use std::sync::atomic::Ordering;
    let cancelled = || cancel.map(|c| c.load(Ordering::Acquire)).unwrap_or(false);
    if cancelled() {
        return Err("__cancelled__".into());
    }
    let name = local_path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "file.bin".into());
    let parent_dir = match local_path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p,
        _ => std::path::Path::new("."),
    };
    let meta = sftp
        .metadata(remote_path)
        .await
        .map_err(|e| e.to_string())?;
    let expected_len = meta.size;
    let (part_path, mut local) =
        super::transfer::create_exclusive_local_temp(parent_dir, &name).await?;
    let (task_bytes_before, files_done) = progress_base;
    let cfg = super::download_pipeline::PipelineConfig::default();
    let got = match super::download_pipeline::pipelined_read_to_local(
        sftp,
        remote_path,
        &mut local,
        0,
        expected_len,
        None,
        None,
        cancel,
        &cfg,
        |ev| match ev {
            super::download_pipeline::PipelineEvent::Progress {
                bytes,
                total,
                pct,
                recovered_from_stall,
            } => {
                emit_evt(
                    app,
                    "sftp:progress",
                    json!({
                        "sessionId": session_id, "taskId": task_id, "op": "download",
                        "name": display, "remoteDir": remote_dir_of(remote_path),
                        "phase": "transferring", "recovered": recovered_from_stall,
                        "pct": pct, "bytes": bytes, "total": total,
                        "taskBytes": task_bytes_before + bytes, "filesDone": files_done,
                    }),
                );
            }
            super::download_pipeline::PipelineEvent::Stalled {
                stalled_ms,
                bytes,
                total,
                pct,
            } => {
                emit_evt(
                    app,
                    "sftp:progress",
                    json!({
                        "sessionId": session_id, "taskId": task_id, "op": "download",
                        "name": display, "remoteDir": remote_dir_of(remote_path),
                        "phase": "stalled", "stalledMs": stalled_ms,
                        "pct": pct, "bytes": bytes, "total": total,
                        "taskBytes": task_bytes_before + bytes, "filesDone": files_done,
                    }),
                );
            }
            super::download_pipeline::PipelineEvent::CheckpointConfirmed { .. } => {}
        },
    )
    .await
    {
        Ok(n) => n,
        Err(super::download_pipeline::PipelineError::Cancelled { .. }) => {
            drop(local);
            super::transfer::remove_temp_file(&part_path).await;
            return Err("__cancelled__".into());
        }
        Err(
            super::download_pipeline::PipelineError::Recoverable { message, .. }
            | super::download_pipeline::PipelineError::LocalDisk { message, .. }
            | super::download_pipeline::PipelineError::Fatal { message, .. },
        ) => {
            drop(local);
            super::transfer::remove_temp_file(&part_path).await;
            return Err(message);
        }
    };
    if let Err(e) = super::transfer::verify_downloaded_len(expected_len, got) {
        drop(local);
        super::transfer::remove_temp_file(&part_path).await;
        return Err(e);
    }
    if let Err(e) = local.flush().await {
        drop(local);
        super::transfer::remove_temp_file(&part_path).await;
        return Err(e.to_string());
    }
    drop(local);
    if cancelled() {
        super::transfer::remove_temp_file(&part_path).await;
        return Err("__cancelled__".into());
    }
    // 已存在的本地文件按共享命名规则加 (n) 后缀,绝不静默覆盖用户文件。
    // 将同步 hard_link 与取消复查放在同一次 spawn_blocking 内（不跨 await 持锁、不阻塞全局注册表）：
    // 每次提交与重命名避让重试前都紧挨同步 hard_link 复查取消，避免异步窗口内误发布；
    // 一旦 hard_link 成功即已提交，不回滚已落盘文件，仅清理本次临时链接。
    let part_for_publish = part_path.clone();
    let base_target = local_path.to_path_buf();
    let file_name = name.clone();
    let cancel_for_publish = cancel.cloned();
    #[cfg(test)]
    let before_hook = test_hooks.before_hard_link.clone();
    #[cfg(test)]
    let after_hook = test_hooks.after_hard_link_commit.clone();
    let publish_outcome = tokio::task::spawn_blocking(move || {
        let is_cancelled = || {
            cancel_for_publish
                .as_ref()
                .map(|c| c.load(Ordering::Acquire))
                .unwrap_or(false)
        };
        for attempt in 0..=1000 {
            if is_cancelled() {
                return TreePublishOutcome::Cancelled;
            }
            let candidate = base_target
                .with_file_name(crate::session_meta::numbered_name(&file_name, attempt));
            #[cfg(test)]
            if let Some(ref hook) = before_hook {
                hook(&file_name, attempt);
            }
            // 不可撤销点：此处 `cancel.load(Ordering::Acquire)` 通过即视为该单文件确定进入
            // 同步 `std::fs::hard_link` 系统调用提交（attempt=0 为原名，冲突后逐次递增编号并
            // 在每次重试前复查）。一旦越过此检查进入内核系统调用，不再承诺撤销该单文件本身；
            // 此后到达的取消仅阻止后续文件提交，并确保整批返回值（含最后一项后）上报 `cancelled: true`，
            // 已提交落盘的文件不回滚。
            if is_cancelled() {
                return TreePublishOutcome::Cancelled;
            }
            #[cfg(test)]
            let link_res = match publish_mode {
                super::transfer::PublishNoReplaceMode::Native => {
                    std::fs::hard_link(&part_for_publish, &candidate)
                }
                super::transfer::PublishNoReplaceMode::SimulateUnsupported => {
                    Err(std::io::Error::new(
                        std::io::ErrorKind::Unsupported,
                        "simulated hard_link unsupported",
                    ))
                }
            };
            #[cfg(not(test))]
            let link_res = std::fs::hard_link(&part_for_publish, &candidate);
            match link_res {
                Ok(()) => {
                    #[cfg(test)]
                    if let Some(ref hook) = after_hook {
                        hook(&file_name, attempt);
                    }
                    return TreePublishOutcome::Published;
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e)
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::Unsupported
                            | std::io::ErrorKind::CrossesDevices
                            | std::io::ErrorKind::InvalidInput
                    ) =>
                {
                    return TreePublishOutcome::Err(format!(
                        "发布下载文件失败: 当前文件系统不支持原子非覆盖发布（硬链接不可用: {e}），为避免覆盖已有文件已安全中止，未修改或删除目标文件"
                    ));
                }
                Err(e) => {
                    return TreePublishOutcome::Err(format!(
                        "发布下载文件失败: 原子非覆盖发布失败（硬链接失败且未回退普通重命名，未修改或删除目标文件）: {e}"
                    ));
                }
            }
        }
        TreePublishOutcome::Err("找不到可用的本地文件名(已尝试 1000 个)".into())
    })
    .await
    .map_err(|e| format!("发布下载文件失败: {e}"))?;

    super::transfer::remove_temp_file(&part_path).await;
    match publish_outcome {
        TreePublishOutcome::Published => Ok(got),
        TreePublishOutcome::Cancelled => Err("__cancelled__".into()),
        TreePublishOutcome::Err(e) => Err(e),
    }
}
