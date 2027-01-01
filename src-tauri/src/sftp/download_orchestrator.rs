//! `sftp:download` 独立编排器（脱离 `sftp_readonly_op` 消除双层重试放大）：
//! - `< 512 KiB` 直走预热缓存通道省 3 RTT，`>= 512 KiB` / 未知长度开专用通道（配额/子系统拒绝回退）；
//! - 任务内最多 3 次指数退避断点续读（退避/重连/校验全程遵循重试预算与连接代次监控）；
//! - 每次下载均要求完整 `OPEN` + EOF 生长探针通过后才发布；取消永远优先于暂停。

use super::download_finalize::{
    finalize_cancelled_or_paused, finalize_failure, finalize_publish, is_transient_retry_error,
    resumable_failed_envelope, verify_remote_unchanged_for_retry, ActiveDownloadSftp,
    DownloadFinalizerCtx, OrchestratedDownloadRequest, PauseGate, PublishTarget, RetryCheckOutcome,
};
use super::download_pipeline::{
    calc_pct, is_cancelled, pipelined_read_to_local, PeriodicCheckpointCtx, PipelineConfig,
    PipelineError, PipelineEvent,
};
use super::resume::{
    remove_regular_part_only, DownloadResumeStore, ResumeValidation, RollingTail, StopIntentGuard,
};
use super::transfer::{create_exclusive_local_temp, parse_download_policy, DownloadConflictPolicy};
use crate::config::Store;
use crate::events::emit_evt;
use crate::ssh::SshService;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncSeekExt, AsyncWriteExt};

const DEDICATED_CHANNEL_MIN_BYTES: u64 = 512 * 1024;
const MAX_AUTO_RETRIES: u32 = 3;

#[allow(clippy::too_many_arguments)]
pub(crate) async fn download_orchestrated<
    R: tauri::Runtime,
    E: tauri::Emitter<R> + Clone + Send + Sync + 'static,
>(
    ssh: &Arc<SshService>,
    store: &Arc<Store>,
    app: E,
    req: OrchestratedDownloadRequest,
    cancel: Option<Arc<AtomicBool>>,
    publish_gate: Option<super::PublishGate>,
    pause_gate: Option<PauseGate>,
    cfg: PipelineConfig,
) -> Result<Value, String> {
    download_orchestrated_inner(
        ssh,
        store,
        app,
        req,
        cancel,
        publish_gate,
        pause_gate,
        cfg,
        #[cfg(test)]
        None,
    )
    .await
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn download_orchestrated_for_test<
    R: tauri::Runtime,
    E: tauri::Emitter<R> + Clone + Send + Sync + 'static,
>(
    ssh: &Arc<SshService>,
    store: &Arc<Store>,
    app: E,
    req: OrchestratedDownloadRequest,
    cancel: Option<Arc<AtomicBool>>,
    publish_gate: Option<super::PublishGate>,
    pause_gate: Option<PauseGate>,
    cfg: PipelineConfig,
    on_before_pause_finalize: Option<Box<dyn FnOnce() + Send>>,
) -> Result<Value, String> {
    download_orchestrated_inner(
        ssh,
        store,
        app,
        req,
        cancel,
        publish_gate,
        pause_gate,
        cfg,
        on_before_pause_finalize,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn download_orchestrated_inner<
    R: tauri::Runtime,
    E: tauri::Emitter<R> + Clone + Send + Sync + 'static,
>(
    ssh: &Arc<SshService>,
    store: &Arc<Store>,
    app: E,
    req: OrchestratedDownloadRequest,
    cancel: Option<Arc<AtomicBool>>,
    publish_gate: Option<super::PublishGate>,
    pause_gate: Option<PauseGate>,
    cfg: PipelineConfig,
    #[cfg(test)] on_before_pause_finalize: Option<Box<dyn FnOnce() + Send>>,
) -> Result<Value, String> {
    let _stop_guard = StopIntentGuard::new(req.task_id.as_deref());
    let policy = parse_download_policy(&req.conflict_policy)?;
    if req.local_path.is_empty() || req.local_path.contains('\0') {
        return Err("本地目标路径无效".into());
    }
    let final_path = PathBuf::from(&req.local_path);
    let file_name = final_path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .filter(|n| !n.is_empty() && n != "." && n != "..")
        .ok_or_else(|| "本地目标路径无效".to_string())?;
    let parent_dir = match final_path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p.to_path_buf(),
        _ => PathBuf::from("."),
    };
    if is_cancelled(cancel.as_ref()) {
        return Ok(json!({ "localPath": req.local_path, "cancelled": true }));
    }

    match tokio::fs::symlink_metadata(&final_path).await {
        Ok(m) => {
            if m.is_dir()
                && matches!(
                    policy,
                    DownloadConflictPolicy::Overwrite | DownloadConflictPolicy::Error
                )
            {
                return Err("不能覆盖本地目录".into());
            }
            match policy {
                DownloadConflictPolicy::Error => {
                    return Ok(json!({ "localPath": req.local_path, "conflict": true }));
                }
                DownloadConflictPolicy::Skip => {
                    return Ok(json!({ "localPath": req.local_path, "skipped": true }));
                }
                DownloadConflictPolicy::Overwrite | DownloadConflictPolicy::Rename => {}
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.to_string()),
    }

    let resume_store = DownloadResumeStore::for_store(store);
    let mut active_guard =
        resume_store.try_acquire_active(req.checkpoint_id.as_deref(), &final_path)?;

    let name = PathBuf::from(&req.remote_path)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "download.bin".into());

    emit_evt(
        &app,
        "sftp:progress",
        json!({
            "sessionId": req.session_id, "taskId": req.task_id,
            "op": "download", "name": name, "phase": "preparing",
            "bytes": 0, "total": 0, "pct": -1,
        }),
    );

    // 初始 metadata 复用预热缓存通道；首次命中通道死亡则同 epoch 清理并重建一次。
    let (epoch, cached_sftp) = ssh.open_sftp_with_epoch(&req.session_id).await?;
    let host_summary = ssh
        .session_summary_for_epoch(&req.session_id, epoch)
        .await?;
    let (meta, cached_sftp) = match cached_sftp.metadata(&req.remote_path).await {
        Ok(m) => (m, cached_sftp),
        Err(e) if super::is_channel_dead_error(&e.to_string()) => {
            let first_err = e.to_string();
            ssh.forget_sftp_if_match(&req.session_id, epoch, &cached_sftp)
                .await;
            let sftp2 = ssh
                .open_sftp_for_epoch(&req.session_id, epoch)
                .await
                .map_err(|reopen_err| {
                    format!("首次失败: {first_err}；重试建连失败: {reopen_err}")
                })?;
            let m = sftp2
                .metadata(&req.remote_path)
                .await
                .map_err(|retry_err| format!("首次失败: {first_err}；重试失败: {retry_err}"))?;
            (m, sftp2)
        }
        Err(e) => return Err(e.to_string()),
    };

    if is_cancelled(cancel.as_ref()) {
        if !super::resume::is_pause_requested(req.task_id.as_deref()) {
            if let Some(cp_id) = req.checkpoint_id.as_deref() {
                if let Ok(cp) = resume_store.check_checkpoint_ownership(
                    cp_id,
                    &host_summary,
                    &req.remote_path,
                    &final_path,
                ) {
                    if resume_store.remove_entry(&cp.checkpoint_id).await.is_ok() {
                        remove_regular_part_only(Path::new(&cp.part_path)).await;
                    }
                }
            }
        }
        return Ok(json!({ "localPath": req.local_path, "cancelled": true }));
    }

    let mut expected_len = meta.size;
    let mut remote_mtime = meta.mtime;
    let mut active_cp_id: Option<String> = None;
    let mut superseded_cp: Option<(String, std::path::PathBuf)> = None;
    let mut last_confirmed_cp: Option<(String, u64)> = None;

    if let Some(cp_id) = req.checkpoint_id.as_deref() {
        match resume_store.check_checkpoint_ownership(
            cp_id,
            &host_summary,
            &req.remote_path,
            &final_path,
        ) {
            Ok(cp) if expected_len.is_none() => {
                superseded_cp = Some((cp.checkpoint_id, std::path::PathBuf::from(cp.part_path)));
            }
            Err(ResumeValidation::HostMismatch {
                reason,
                written_bytes,
                remote_size: cp_total,
            }) => {
                if req.resumable {
                    return Ok(json!({
                        "localPath": req.local_path, "failed": true, "error": reason, "errorCode": "host_mismatch",
                        "resumable": true, "checkpointId": cp_id, "bytes": written_bytes, "total": cp_total,
                    }));
                }
                return Err(format!("host_mismatch: {reason}"));
            }
            _ => {}
        }
    }

    let (mut part_path, mut local, mut committed, mut tail) = if let (
        Some(cp_id),
        Some(remote_size),
    ) =
        (req.checkpoint_id.as_deref(), expected_len)
    {
        match resume_store
            .validate_for_resume(
                &cached_sftp,
                cp_id,
                &host_summary,
                &req.remote_path,
                &final_path,
                remote_size,
                remote_mtime,
            )
            .await
        {
            ResumeValidation::Valid {
                part_path,
                local_file,
                offset,
                tail,
            } => {
                active_cp_id = Some(cp_id.to_string());
                last_confirmed_cp = Some((cp_id.to_string(), offset));
                emit_evt(
                    &app,
                    "sftp:progress",
                    json!({
                        "sessionId": req.session_id, "taskId": req.task_id, "op": "download", "name": name,
                        "phase": "transferring", "resumedFrom": offset, "bytes": offset,
                        "total": remote_size, "pct": calc_pct(offset, remote_size),
                    }),
                );
                (part_path, local_file, offset, tail)
            }
            ResumeValidation::HostMismatch {
                reason,
                written_bytes,
                remote_size: cp_total,
            } => {
                if req.resumable {
                    return Ok(json!({
                        "localPath": req.local_path, "failed": true, "error": reason, "errorCode": "host_mismatch",
                        "resumable": true, "checkpointId": cp_id, "bytes": written_bytes, "total": cp_total,
                    }));
                }
                return Err(format!("host_mismatch: {reason}"));
            }
            ResumeValidation::PathMismatch { reason } => {
                emit_evt(
                    &app,
                    "sftp:progress",
                    json!({
                        "sessionId": req.session_id, "taskId": req.task_id,
                        "op": "download", "name": name, "phase": "restarting",
                        "note": reason, "bytes": 0, "total": remote_size, "pct": 0,
                    }),
                );
                let (p, f) = create_exclusive_local_temp(&parent_dir, &file_name).await?;
                (p, f, 0u64, RollingTail::new())
            }
            ResumeValidation::Invalid { reason, stale_part } => {
                let removed = resume_store.remove_entry(cp_id).await;
                if removed.is_ok() {
                    if let Some(stale) = stale_part {
                        remove_regular_part_only(&stale).await;
                    }
                }
                emit_evt(
                    &app,
                    "sftp:progress",
                    json!({
                        "sessionId": req.session_id, "taskId": req.task_id,
                        "op": "download", "name": name, "phase": "restarting",
                        "note": reason, "bytes": 0, "total": remote_size, "pct": 0,
                    }),
                );
                let (p, f) = create_exclusive_local_temp(&parent_dir, &file_name).await?;
                (p, f, 0u64, RollingTail::new())
            }
            ResumeValidation::TransportError {
                message,
                written_bytes,
                remote_size,
            } => {
                if req.resumable {
                    return Ok(resumable_failed_envelope(
                        &req.local_path,
                        &message,
                        cp_id,
                        written_bytes,
                        remote_size,
                    ));
                }
                return Err(message);
            }
        }
    } else {
        let (p, f) = create_exclusive_local_temp(&parent_dir, &file_name).await?;
        (p, f, 0u64, RollingTail::new())
    };

    // 小文件（< 512 KiB）直走已预热的共享缓存通道省 3 RTT；大文件/未知长度开专用通道（配额/子系统拒绝回退）。
    let mut active_sftp: Option<ActiveDownloadSftp> =
        if expected_len.is_some_and(|n| n < DEDICATED_CHANNEL_MIN_BYTES) {
            Some(ActiveDownloadSftp::shared(cached_sftp))
        } else {
            match ssh
                .open_dedicated_sftp_for_epoch(&req.session_id, epoch)
                .await
            {
                Ok(pair) => Some(ActiveDownloadSftp::from_dedicated(pair)),
                Err(e) => {
                    drop(local);
                    if let Some((cp_id, prev_bytes)) =
                        last_confirmed_cp.as_ref().filter(|_| req.resumable)
                    {
                        return Ok(resumable_failed_envelope(
                            &req.local_path,
                            &e,
                            cp_id,
                            *prev_bytes,
                            expected_len.unwrap_or(0),
                        ));
                    }
                    remove_regular_part_only(&part_path).await;
                    return Err(e);
                }
            }
        };

    let mut attempt: u32 = 0;
    let mut cur_cfg = cfg;
    let mut final_failure: Option<String> = None;
    let mut local_disk_error = false;
    let mut was_cancelled = false;

    loop {
        let total = expected_len.unwrap_or(0);
        // 绝不跳过 pipelined_read_to_local：0 字节文件与续传至预期末偏移也必须通过 OPEN + 1B EOF 探针校验。
        let cp_ctx = if req.resumable {
            expected_len.map(|remote_size| {
                let cp_id = active_cp_id
                    .get_or_insert_with(|| format!("cp-{}", uuid::Uuid::new_v4()))
                    .clone();
                active_guard.bind_checkpoint(cp_id.clone());
                PeriodicCheckpointCtx {
                    store: resume_store.clone(),
                    checkpoint_id: cp_id,
                    host_summary: host_summary.clone(),
                    remote_path: req.remote_path.clone(),
                    local_path: req.local_path.clone(),
                    part_path: part_path.to_string_lossy().to_string(),
                    remote_size,
                    remote_mtime,
                }
            })
        } else {
            None
        };
        let sftp_ref = active_sftp
            .as_ref()
            .expect("active_sftp present in download loop");
        let run_res = pipelined_read_to_local(
            sftp_ref.session(),
            &req.remote_path,
            &mut local,
            committed,
            expected_len,
            // 始终维护 64 KiB 滚动尾窗，确保即使 `!resumable` 或未知长度在任务内重试时也强校验远端内容一致。
            Some(&mut tail),
            cp_ctx.as_ref(),
            cancel.as_ref(),
            &cur_cfg,
            |ev| match ev {
                PipelineEvent::Progress { bytes, total, pct, recovered_from_stall } => {
                    emit_evt(
                        &app,
                        "sftp:progress",
                        json!({
                            "sessionId": req.session_id, "taskId": req.task_id,
                            "op": "download", "name": name, "phase": "transferring",
                            "recovered": recovered_from_stall, "pct": pct, "bytes": bytes, "total": total,
                        }),
                    );
                }
                PipelineEvent::Stalled { stalled_ms, bytes, total, pct } => {
                    emit_evt(
                        &app,
                        "sftp:progress",
                        json!({
                            "sessionId": req.session_id, "taskId": req.task_id,
                            "op": "download", "name": name, "phase": "stalled",
                            "stalledMs": stalled_ms, "pct": pct, "bytes": bytes, "total": total,
                        }),
                    );
                }
                PipelineEvent::CheckpointConfirmed { checkpoint_id, bytes } => {
                    last_confirmed_cp = Some((checkpoint_id, bytes));
                }
            },
        )
        .await;

        let mut retry_err = match run_res {
            Ok(new_committed) => {
                committed = new_committed;
                break;
            }
            Err(PipelineError::Cancelled { committed: c }) => {
                committed = c;
                was_cancelled = true;
                break;
            }
            Err(PipelineError::LocalDisk {
                message,
                committed: c,
            }) => {
                committed = c;
                local_disk_error = true;
                final_failure = Some(message);
                break;
            }
            Err(PipelineError::Fatal {
                message,
                committed: c,
            }) => {
                committed = c;
                final_failure = Some(message);
                break;
            }
            Err(PipelineError::Recoverable {
                message,
                committed: c,
            }) => {
                committed = c;
                if let Err(e) = local.flush().await {
                    local_disk_error = true;
                    final_failure = Some(format!("刷新本地临时文件失败: {e}"));
                    break;
                }
                message
            }
        };

        // 任务内退避重连与远端校验循环：若重连或校验期再次遇到瞬时传输错误且尚有重试配额，继续按配额退避。
        let recovered = loop {
            if let Some(prev) = active_sftp.take() {
                if prev.is_shared() {
                    ssh.forget_sftp_if_match(&req.session_id, epoch, prev.session())
                        .await;
                } else {
                    prev.close().await;
                }
            }
            if !ssh.is_session_epoch_alive(&req.session_id, epoch).await
                || attempt >= MAX_AUTO_RETRIES
            {
                final_failure = Some(retry_err);
                break false;
            }
            attempt += 1;
            cur_cfg.initial_window = (cur_cfg.initial_window / 2).max(1);
            let backoff_ms = cur_cfg.retry_backoffs_ms[(attempt as usize - 1).min(2)];
            emit_evt(
                &app,
                "sftp:progress",
                json!({
                    "sessionId": req.session_id, "taskId": req.task_id,
                    "op": "download", "name": name, "phase": "retrying",
                    "attempt": attempt, "maxAttempts": MAX_AUTO_RETRIES,
                    "retryInMs": backoff_ms, "reason": retry_err,
                    "pct": calc_pct(committed, total), "bytes": committed, "total": total,
                }),
            );
            match ssh
                .wait_backoff_or_disconnect(
                    &req.session_id,
                    epoch,
                    Duration::from_millis(backoff_ms),
                    cancel.as_ref(),
                )
                .await
            {
                Ok(false) => {
                    was_cancelled = true;
                    break false;
                }
                Err(()) => {
                    final_failure = Some(format!("{retry_err}（会话连接已断开）"));
                    break false;
                }
                Ok(true) => {}
            }
            let reopened = if expected_len.is_some_and(|n| n < DEDICATED_CHANNEL_MIN_BYTES) {
                ssh.open_sftp_for_epoch(&req.session_id, epoch)
                    .await
                    .map(ActiveDownloadSftp::shared)
            } else {
                ssh.open_dedicated_sftp_for_epoch(&req.session_id, epoch)
                    .await
                    .map(ActiveDownloadSftp::from_dedicated)
            };
            match reopened {
                Ok(ch) => active_sftp = Some(ch),
                Err(reopen_err) => {
                    let combined = format!("首次失败: {retry_err}；重试建连失败: {reopen_err}");
                    if is_transient_retry_error(&reopen_err) && attempt < MAX_AUTO_RETRIES {
                        retry_err = combined;
                        continue;
                    }
                    final_failure = Some(combined);
                    break false;
                }
            }
            if committed > 0 {
                let sftp_check = active_sftp.as_ref().expect("active_sftp reopened");
                match verify_remote_unchanged_for_retry(
                    sftp_check.session(),
                    &req.remote_path,
                    expected_len,
                    remote_mtime,
                    committed,
                    &tail,
                )
                .await
                {
                    RetryCheckOutcome::Unchanged => break true,
                    RetryCheckOutcome::Mutated => {
                        if let Ok(m) = sftp_check.session().metadata(&req.remote_path).await {
                            expected_len = m.size;
                            remote_mtime = m.mtime;
                        }
                        // 先使旧台账失效；若旧台账删除失败则绝不截断旧 `.nbpart`，改开全新 `.nbpart`。
                        let need_fresh_part = match active_cp_id.take() {
                            Some(old_id) => resume_store.remove_entry(&old_id).await.is_err(),
                            None => false,
                        };
                        last_confirmed_cp = None;
                        if need_fresh_part {
                            match create_exclusive_local_temp(&parent_dir, &file_name).await {
                                Ok((new_part, new_file)) => {
                                    part_path = new_part;
                                    local = new_file;
                                }
                                Err(e) => {
                                    final_failure =
                                        Some(format!("远端文件已变化，创建新临时文件失败: {e}"));
                                    break false;
                                }
                            }
                        } else {
                            if let Err(e) = local.set_len(0).await {
                                final_failure =
                                    Some(format!("远端文件已变化，截断本地临时文件失败: {e}"));
                                break false;
                            }
                            if let Err(e) = local.seek(std::io::SeekFrom::Start(0)).await {
                                final_failure =
                                    Some(format!("远端文件已变化，重置本地临时文件偏移失败: {e}"));
                                break false;
                            }
                        }
                        committed = 0;
                        tail.clear();
                        emit_evt(
                            &app,
                            "sftp:progress",
                            json!({
                                "sessionId": req.session_id, "taskId": req.task_id,
                                "op": "download", "name": name, "phase": "restarting",
                                "note": "远端文件已变化，从头重新下载",
                                "pct": 0, "bytes": 0, "total": expected_len.unwrap_or(0),
                            }),
                        );
                        break true;
                    }
                    RetryCheckOutcome::TransientErr(verify_err) => {
                        let combined = format!("重连后校验断点失败: {verify_err}");
                        if attempt < MAX_AUTO_RETRIES {
                            retry_err = combined;
                            continue;
                        }
                        final_failure = Some(combined);
                        break false;
                    }
                    RetryCheckOutcome::FatalErr(verify_err) => {
                        final_failure = Some(format!("重连后校验断点失败: {verify_err}"));
                        break false;
                    }
                }
            }
            break true;
        };

        if !recovered {
            break;
        }
    }

    if let Some(ch) = active_sftp.take() {
        ch.close().await;
    }

    let mut finalizer = DownloadFinalizerCtx {
        resume_store: &resume_store,
        active_guard: &mut active_guard,
        active_cp_id: &mut active_cp_id,
        superseded_cp,
        last_confirmed_cp,
        host_summary: &host_summary,
        req: &req,
        part_path: &part_path,
        expected_len,
        remote_mtime,
        committed,
        tail: &tail,
    };

    if was_cancelled || is_cancelled(cancel.as_ref()) {
        return finalize_cancelled_or_paused(
            &mut finalizer,
            local,
            local_disk_error,
            pause_gate.as_ref(),
            #[cfg(test)]
            on_before_pause_finalize,
        )
        .await;
    }

    if let Some(err_msg) = final_failure {
        return finalize_failure(
            &mut finalizer,
            local,
            err_msg,
            local_disk_error,
            cancel.as_ref(),
            pause_gate.as_ref(),
            #[cfg(test)]
            on_before_pause_finalize,
        )
        .await;
    }

    finalize_publish(
        &mut finalizer,
        local,
        PublishTarget {
            final_path: &final_path,
            file_name: &file_name,
            policy,
        },
        cancel.as_ref(),
        publish_gate.as_ref(),
        pause_gate.as_ref(),
        #[cfg(test)]
        on_before_pause_finalize,
    )
    .await
}
