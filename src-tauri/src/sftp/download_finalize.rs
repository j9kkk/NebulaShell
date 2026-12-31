//! `sftp:download` 断点落盘、重试前远端校验与暂停/取消/失败原子收口。

use super::download_pipeline::{classify_error_code, is_resumable_failure};
use super::resume::{
    is_pause_requested, is_typed_transient_sftp_err, now_ms, read_remote_slice,
    remove_regular_part_only, ActiveResumeGuard, DownloadCheckpoint, DownloadResumeStore,
    RemoteSliceError, RollingTail,
};
use crate::sftp::editor::sha256_of;
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::sync::{oneshot, Notify};

#[derive(Debug, Clone)]
pub(crate) struct OrchestratedDownloadRequest {
    pub(crate) session_id: String,
    pub(crate) remote_path: String,
    pub(crate) local_path: String,
    pub(crate) conflict_policy: String,
    pub(crate) task_id: Option<String>,
    pub(crate) resumable: bool,
    pub(crate) checkpoint_id: Option<String>,
}

pub(crate) struct ActiveDownloadSftp {
    sftp: Arc<russh_sftp::client::SftpSession>,
    close_pair: Option<(Arc<Notify>, oneshot::Receiver<()>)>,
}

impl ActiveDownloadSftp {
    pub(crate) fn shared(sftp: Arc<russh_sftp::client::SftpSession>) -> Self {
        Self { sftp, close_pair: None }
    }
    pub(crate) fn from_dedicated(
        (sftp, close_pair): (
            Arc<russh_sftp::client::SftpSession>,
            Option<(Arc<Notify>, oneshot::Receiver<()>)>,
        ),
    ) -> Self {
        Self { sftp, close_pair }
    }
    pub(crate) fn session(&self) -> &Arc<russh_sftp::client::SftpSession> {
        &self.sftp
    }
    pub(crate) fn is_shared(&self) -> bool {
        self.close_pair.is_none()
    }
    pub(crate) async fn close(mut self) {
        if let Some((notify, done_rx)) = self.close_pair.take() {
            let _ = tokio::time::timeout(crate::ssh::SFTP_CLOSE_TIMEOUT, self.sftp.close()).await;
            notify.notify_one();
            let _ = tokio::time::timeout(Duration::from_millis(800), done_rx).await;
        }
    }
}

impl Drop for ActiveDownloadSftp {
    fn drop(&mut self) {
        if let Some((notify, _)) = self.close_pair.take() {
            notify.notify_one();
        }
    }
}

/// 与 `sftp:cancel` 共享 `transfer_aborts` 锁的终结门闩结果：
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TerminalGateOutcome {
    /// 允许保留失败断点或继续原终结动作（已原子摘除取消登记）。
    Allow,
    /// 暂停意图生效（包括失败落盘期间抵达的迟到 Pause），保留断点返回 `paused: true`（已原子摘除取消登记）。
    PauseRequested,
    /// 真正取消（`keepPart: false`）抢先抵达：必须回滚断点与 `.nbpart` 并返回 `cancelled: true`。
    Cancelled,
}

pub(crate) type PauseGate = Arc<dyn Fn(bool) -> TerminalGateOutcome + Send + Sync>;

pub(crate) enum RetryCheckOutcome {
    Unchanged,
    Mutated,
    TransientErr(String),
    FatalErr(String),
}

pub(crate) fn resumable_failed_envelope(
    local_path: &str,
    err: &str,
    cp_id: &str,
    bytes: u64,
    total: u64,
) -> Value {
    json!({
        "localPath": local_path, "failed": true, "error": err,
        "errorCode": classify_error_code(err), "resumable": true,
        "checkpointId": cp_id, "bytes": bytes, "total": total,
    })
}

/// 严格刷盘 `flush + sync_data` 并原子持久化台账；任一步失败均向上传播，绝不虚报可续传 `checkpointId`。
#[allow(clippy::too_many_arguments)]
pub(crate) async fn save_checkpoint_durable(
    store: &Arc<DownloadResumeStore>,
    active_guard: &mut ActiveResumeGuard,
    active_cp_id: &mut Option<String>,
    host_summary: &str,
    req: &OrchestratedDownloadRequest,
    part_path: &Path,
    local: &mut tokio::fs::File,
    remote_size: u64,
    remote_mtime: Option<u32>,
    committed: u64,
    tail: &RollingTail,
) -> Result<String, String> {
    local
        .flush()
        .await
        .map_err(|e| format!("刷新断点临时文件缓冲失败: {e}"))?;
    local
        .sync_data()
        .await
        .map_err(|e| format!("同步断点临时文件落盘失败: {e}"))?;
    let (sha, tlen) = tail.digest();
    let cp_id = active_cp_id
        .get_or_insert_with(|| format!("cp-{}", uuid::Uuid::new_v4()))
        .clone();
    active_guard.bind_checkpoint(cp_id.clone());
    if let super::resume::PersistOutcome::CommittedDirSyncFailed(warn) = store
        .upsert(DownloadCheckpoint {
            checkpoint_id: cp_id.clone(),
            host_summary: host_summary.to_string(),
            remote_path: req.remote_path.clone(),
            local_path: req.local_path.clone(),
            part_path: part_path.to_string_lossy().to_string(),
            remote_size,
            remote_mtime,
            written_bytes: committed,
            tail_sha256: sha,
            tail_len: tlen,
            updated_at_ms: now_ms(),
        })
        .await
        .map_err(|e| format!("保存下载断点台账失败: {e}"))?
    {
        eprintln!("[sftp:resume] {warn}");
    }
    Ok(cp_id)
}

async fn discard_superseded(
    resume_store: &Arc<DownloadResumeStore>,
    superseded_cp: Option<(String, std::path::PathBuf)>,
) {
    if let Some((old_id, old_part)) = superseded_cp {
        if resume_store.remove_entry(&old_id).await.is_ok() {
            remove_regular_part_only(&old_part).await;
        }
    }
}

/// 自动重试前验证远端文件未发生变更（类型化区分瞬时传输错与确认内容变更，兼容 SFTP EOF 短切片）：
pub(crate) async fn verify_remote_unchanged_for_retry(
    sftp: &russh_sftp::client::SftpSession,
    remote_path: &str,
    expected_len: Option<u64>,
    remote_mtime: Option<u32>,
    committed: u64,
    tail: &RollingTail,
) -> RetryCheckOutcome {
    let m = match sftp.metadata(remote_path).await {
        Ok(m) => m,
        Err(e) => {
            return if is_typed_transient_sftp_err(&e) {
                RetryCheckOutcome::TransientErr(e.to_string())
            } else {
                RetryCheckOutcome::FatalErr(e.to_string())
            };
        }
    };
    if let Some(exp) = expected_len {
        if m.size != Some(exp) {
            return RetryCheckOutcome::Mutated;
        }
    } else if m.size.is_some_and(|s| s < committed) {
        return RetryCheckOutcome::Mutated;
    }
    if remote_mtime.is_some() && m.mtime != remote_mtime {
        return RetryCheckOutcome::Mutated;
    }
    let (local_sha, tlen) = tail.digest();
    if tlen == 0 {
        return RetryCheckOutcome::Unchanged;
    }
    match read_remote_slice(sftp, remote_path, committed - tlen, tlen as usize).await {
        Ok(b) if b.len() as u64 == tlen && sha256_of(&b) == local_sha => {
            RetryCheckOutcome::Unchanged
        }
        Ok(_) => RetryCheckOutcome::Mutated,
        Err(RemoteSliceError::Transient(msg)) => RetryCheckOutcome::TransientErr(msg),
        Err(RemoteSliceError::Other(msg)) => RetryCheckOutcome::FatalErr(msg),
    }
}

pub(crate) fn is_transient_retry_error(msg: &str) -> bool {
    super::is_channel_dead_error(msg) || super::download_pipeline::is_transient_transport_error(msg)
}

/// 原子终结取消或暂停：
/// - `local_disk_error == true` 时绝不用未确认 `RollingTail` 保存新断点，仅保留上一次已确认断点；
/// - 若在保存断点期间收到升级后的 `Cancel`，立即回滚删除断点与 `.nbpart`。
#[allow(clippy::too_many_arguments)]
pub(crate) async fn finalize_cancelled_or_paused(
    resume_store: &Arc<DownloadResumeStore>,
    active_guard: &mut ActiveResumeGuard,
    active_cp_id: &mut Option<String>,
    superseded_cp: Option<(String, std::path::PathBuf)>,
    last_confirmed_cp: Option<(String, u64)>,
    host_summary: &str,
    req: &OrchestratedDownloadRequest,
    part_path: &Path,
    mut local: tokio::fs::File,
    expected_len: Option<u64>,
    remote_mtime: Option<u32>,
    committed: u64,
    tail: &RollingTail,
    local_disk_error: bool,
    pause_gate: Option<&PauseGate>,
    #[cfg(test)] on_before_pause_finalize: Option<Box<dyn FnOnce() + Send>>,
) -> Result<Value, String> {
    let resolve_pause_gate = || match pause_gate {
        Some(gate) => gate(true),
        None => {
            if is_pause_requested(req.task_id.as_deref()) {
                TerminalGateOutcome::PauseRequested
            } else {
                TerminalGateOutcome::Cancelled
            }
        }
    };
    let user_paused = is_pause_requested(req.task_id.as_deref());
    if local_disk_error {
        drop(local);
        #[cfg(test)]
        if let Some(hook) = on_before_pause_finalize {
            hook();
        }
        let pause_confirmed = user_paused && resolve_pause_gate() == TerminalGateOutcome::PauseRequested;
        if pause_confirmed {
            if let (Some((prev_id, prev_bytes)), Some(remote_size)) = (last_confirmed_cp, expected_len) {
                if req.resumable {
                    return Ok(json!({
                        "localPath": req.local_path, "cancelled": true, "paused": true, "resumable": true,
                        "checkpointId": prev_id, "bytes": prev_bytes, "total": remote_size,
                    }));
                }
            }
        }
        if let Some(id) = active_cp_id.as_deref() {
            let _ = resume_store.remove_entry(id).await;
        }
        if !pause_confirmed {
            discard_superseded(resume_store, superseded_cp).await;
        }
        remove_regular_part_only(part_path).await;
        return Ok(json!({ "localPath": req.local_path, "cancelled": true }));
    }
    let can_save_pause = req.resumable && expected_len.is_some() && committed > 0 && user_paused;
    if can_save_pause {
        if let Some(remote_size) = expected_len {
            let saved = save_checkpoint_durable(
                resume_store, active_guard, active_cp_id, host_summary, req,
                part_path, &mut local, remote_size, remote_mtime, committed, tail,
            )
            .await;
            drop(local);
            #[cfg(test)]
            if let Some(hook) = on_before_pause_finalize {
                hook();
            }
            if resolve_pause_gate() == TerminalGateOutcome::Cancelled {
                if let Ok(ref id) = saved {
                    let _ = resume_store.remove_entry(id).await;
                }
                if let Some(id) = active_cp_id.as_deref() {
                    let _ = resume_store.remove_entry(id).await;
                }
                discard_superseded(resume_store, superseded_cp).await;
                remove_regular_part_only(part_path).await;
                return Ok(json!({ "localPath": req.local_path, "cancelled": true }));
            }
            return match saved {
                Ok(cp_id) => Ok(json!({
                    "localPath": req.local_path, "cancelled": true, "paused": true, "resumable": true,
                    "checkpointId": cp_id, "bytes": committed, "total": remote_size,
                })),
                Err(save_err) => {
                    if let Some((prev_id, prev_bytes)) = last_confirmed_cp {
                        Ok(resumable_failed_envelope(
                            &req.local_path, &save_err, &prev_id, prev_bytes, remote_size,
                        ))
                    } else {
                        if let Some(id) = active_cp_id.as_deref() {
                            let _ = resume_store.remove_entry(id).await;
                        }
                        remove_regular_part_only(part_path).await;
                        Err(save_err)
                    }
                }
            };
        }
    }
    drop(local);
    remove_regular_part_only(part_path).await;
    if let Some(id) = active_cp_id.as_deref() {
        let _ = resume_store.remove_entry(id).await;
    }
    // 区分停止意图与断点保存能力：仅显式 Cancel 才清理 `superseded_cp`，Pause（如未知长度）绝不误删旧断点。
    let pause_intent_only = user_paused && resolve_pause_gate() == TerminalGateOutcome::PauseRequested;
    if !pause_intent_only {
        discard_superseded(resume_store, superseded_cp).await;
    }
    Ok(json!({ "localPath": req.local_path, "cancelled": true }))
}

/// 失败收口：
/// - `local_disk_error == true` 时绝不用未确认的 `RollingTail` 保存新断点，仅保留上一次已确认断点；
/// - 通过与 `sftp:cancel` 共享的原子终结门闩：迟到 `Pause` 保留断点并返回 `paused: true`，
///   迟到 `Cancel` 立即回滚删除断点与 `.nbpart` 并返回 `cancelled: true`。
#[allow(clippy::too_many_arguments)]
pub(crate) async fn finalize_failure(
    resume_store: &Arc<DownloadResumeStore>,
    active_guard: &mut ActiveResumeGuard,
    active_cp_id: &mut Option<String>,
    last_confirmed_cp: Option<(String, u64)>,
    host_summary: &str,
    req: &OrchestratedDownloadRequest,
    part_path: &Path,
    mut local: tokio::fs::File,
    expected_len: Option<u64>,
    remote_mtime: Option<u32>,
    committed: u64,
    tail: &RollingTail,
    err_msg: String,
    local_disk_error: bool,
    cancel: Option<&std::sync::Arc<std::sync::atomic::AtomicBool>>,
    finalize_gate: Option<&PauseGate>,
    #[cfg(test)] on_before_failure_finalize: Option<Box<dyn FnOnce() + Send>>,
) -> Result<Value, String> {
    let resolve_gate = || match finalize_gate {
        Some(gate) => gate(false),
        None => {
            if !cancel
                .map(|c| c.load(std::sync::atomic::Ordering::Acquire))
                .unwrap_or(false)
            {
                TerminalGateOutcome::Allow
            } else if is_pause_requested(req.task_id.as_deref()) {
                TerminalGateOutcome::PauseRequested
            } else {
                TerminalGateOutcome::Cancelled
            }
        }
    };

    if local_disk_error {
        drop(local);
        #[cfg(test)]
        if let Some(hook) = on_before_failure_finalize {
            hook();
        }
        let outcome = resolve_gate();
        if outcome == TerminalGateOutcome::Cancelled {
            if let Some((prev_id, _)) = last_confirmed_cp {
                let _ = resume_store.remove_entry(&prev_id).await;
            }
            if let Some(id) = active_cp_id.as_deref() {
                let _ = resume_store.remove_entry(id).await;
            }
            remove_regular_part_only(part_path).await;
            return Ok(json!({ "localPath": req.local_path, "cancelled": true }));
        }
        if let (Some((prev_id, prev_bytes)), Some(remote_size)) = (last_confirmed_cp, expected_len) {
            if req.resumable {
                if outcome == TerminalGateOutcome::PauseRequested {
                    return Ok(json!({
                        "localPath": req.local_path, "cancelled": true, "paused": true,
                        "resumable": true, "checkpointId": prev_id,
                        "bytes": prev_bytes, "total": remote_size,
                    }));
                }
                return Ok(resumable_failed_envelope(
                    &req.local_path,
                    &err_msg,
                    &prev_id,
                    prev_bytes,
                    remote_size,
                ));
            }
        }
        if let Some(id) = active_cp_id.as_deref() {
            let _ = resume_store.remove_entry(id).await;
        }
        remove_regular_part_only(part_path).await;
        return Err(err_msg);
    }

    if req.resumable && committed > 0 && is_resumable_failure(&err_msg) {
        if let Some(remote_size) = expected_len {
            let saved = save_checkpoint_durable(
                resume_store,
                active_guard,
                active_cp_id,
                host_summary,
                req,
                part_path,
                &mut local,
                remote_size,
                remote_mtime,
                committed,
                tail,
            )
            .await;
            drop(local);
            #[cfg(test)]
            if let Some(hook) = on_before_failure_finalize {
                hook();
            }
            let outcome = resolve_gate();
            if outcome == TerminalGateOutcome::Cancelled {
                if let Ok(ref id) = saved {
                    let _ = resume_store.remove_entry(id).await;
                }
                if let Some(id) = active_cp_id.as_deref() {
                    let _ = resume_store.remove_entry(id).await;
                }
                remove_regular_part_only(part_path).await;
                return Ok(json!({ "localPath": req.local_path, "cancelled": true }));
            }
            return match saved {
                Ok(cp_id) if outcome == TerminalGateOutcome::PauseRequested => Ok(json!({
                    "localPath": req.local_path, "cancelled": true, "paused": true,
                    "resumable": true, "checkpointId": cp_id,
                    "bytes": committed, "total": remote_size,
                })),
                Ok(cp_id) => Ok(resumable_failed_envelope(
                    &req.local_path,
                    &err_msg,
                    &cp_id,
                    committed,
                    remote_size,
                )),
                Err(save_err) => {
                    if let Some((prev_id, prev_bytes)) = last_confirmed_cp {
                        if outcome == TerminalGateOutcome::PauseRequested {
                            return Ok(json!({
                                "localPath": req.local_path, "cancelled": true, "paused": true,
                                "resumable": true, "checkpointId": prev_id,
                                "bytes": prev_bytes, "total": remote_size,
                            }));
                        }
                        Ok(resumable_failed_envelope(
                            &req.local_path,
                            &format!("{err_msg}（最新断点落盘失败，已回退保留旧断点: {save_err}）"),
                            &prev_id,
                            prev_bytes,
                            remote_size,
                        ))
                    } else {
                        if let Some(id) = active_cp_id.as_deref() {
                            let _ = resume_store.remove_entry(id).await;
                        }
                        remove_regular_part_only(part_path).await;
                        Err(format!("{err_msg}（且断点保存失败: {save_err}）"))
                    }
                }
            };
        }
    }
    drop(local);
    remove_regular_part_only(part_path).await;
    if let Some(id) = active_cp_id.as_deref() {
        let _ = resume_store.remove_entry(id).await;
    }
    Err(err_msg)
}

/// 验证本地落盘长度、保持已验证文件句柄进入原子发布，并处理发布边界上的延迟暂停与台账收口。
#[allow(clippy::too_many_arguments)]
pub(crate) async fn finalize_publish(
    resume_store: &Arc<DownloadResumeStore>,
    active_guard: &mut ActiveResumeGuard,
    active_cp_id: &mut Option<String>,
    superseded_cp: Option<(String, std::path::PathBuf)>,
    last_confirmed_cp: Option<(String, u64)>,
    host_summary: &str,
    req: &OrchestratedDownloadRequest,
    part_path: &Path,
    final_path: &Path,
    file_name: &str,
    policy: super::transfer::DownloadConflictPolicy,
    mut local: tokio::fs::File,
    expected_len: Option<u64>,
    remote_mtime: Option<u32>,
    committed: u64,
    tail: &RollingTail,
    cancel: Option<&std::sync::Arc<std::sync::atomic::AtomicBool>>,
    publish_gate: Option<&super::PublishGate>,
    pause_gate: Option<&PauseGate>,
    #[cfg(test)] on_before_pause_finalize: Option<Box<dyn FnOnce() + Send>>,
) -> Result<Value, String> {
    let cleanup = |cp_id: Option<&str>| {
        let part = part_path.to_path_buf();
        let store = resume_store.clone();
        let cp = cp_id.map(ToString::to_string);
        async move {
            remove_regular_part_only(&part).await;
            if let Some(id) = cp.as_deref() {
                let _ = store.remove_entry(id).await;
            }
        }
    };
    if let Err(e) = super::transfer::verify_downloaded_len(expected_len, committed) {
        drop(local);
        cleanup(active_cp_id.as_deref()).await;
        return Err(e);
    }
    if let Err(e) = local.flush().await {
        drop(local);
        cleanup(active_cp_id.as_deref()).await;
        return Err(format!("刷新本地临时文件失败: {e}"));
    }
    let actual_len = match local.metadata().await {
        Ok(m) => m.len(),
        Err(e) => {
            drop(local);
            cleanup(active_cp_id.as_deref()).await;
            return Err(format!("读取本地临时文件长度失败: {e}"));
        }
    };
    if actual_len != committed {
        drop(local);
        cleanup(active_cp_id.as_deref()).await;
        return Err(format!("本地临时文件长度校验失败（预期 {committed} 字节，实际 {actual_len} 字节）"));
    }
    let open_part = local.into_std().await;
    let pause_task = req.resumable.then(|| req.task_id.as_deref()).flatten();
    let res = super::transfer::publish_downloaded_part(
        part_path, final_path, &req.local_path, file_name, policy, committed,
        cancel, publish_gate, pause_task, Some(open_part),
        super::transfer::PublishNoReplaceMode::Native,
        #[cfg(test)] super::transfer::DownloadTestHooks::default(),
    )
    .await;
    if let Ok(ref v) = res {
        if v.get("__pausePending").and_then(Value::as_bool) == Some(true) {
            if let Ok((f, _)) = super::resume::open_regular_part_nofollow(part_path).await {
                return finalize_cancelled_or_paused(
                    resume_store, active_guard, active_cp_id, superseded_cp, last_confirmed_cp,
                    host_summary, req, part_path, f, expected_len, remote_mtime, committed,
                    tail, false, pause_gate,
                    #[cfg(test)] on_before_pause_finalize,
                ).await;
            }
            cleanup(active_cp_id.as_deref()).await;
            discard_superseded(resume_store, superseded_cp).await;
            return Ok(json!({ "localPath": req.local_path, "cancelled": true }));
        }
        // 成功发布正式文件或显式取消后，清理同主机因未知长度重下而替代掉的旧断点及其 `.nbpart`，防重启后复现。
        let published_or_cancelled = v.get("skipped").and_then(Value::as_bool) != Some(true)
            && v.get("conflict").and_then(Value::as_bool) != Some(true);
        if published_or_cancelled {
            discard_superseded(resume_store, superseded_cp).await;
        }
    }
    if let Some(id) = active_cp_id.as_deref() {
        let _ = resume_store.remove_entry(id).await;
    }
    res
}
