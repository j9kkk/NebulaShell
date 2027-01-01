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
        Self {
            sftp,
            close_pair: None,
        }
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

/// 编排下载终结器共享上下文：收拢原 16~20 个位置参数，统一断点持久、回滚与信封构造。
pub(crate) struct DownloadFinalizerCtx<'a> {
    pub(crate) resume_store: &'a Arc<DownloadResumeStore>,
    pub(crate) active_guard: &'a mut ActiveResumeGuard,
    pub(crate) active_cp_id: &'a mut Option<String>,
    pub(crate) superseded_cp: Option<(String, std::path::PathBuf)>,
    pub(crate) last_confirmed_cp: Option<(String, u64)>,
    pub(crate) host_summary: &'a str,
    pub(crate) req: &'a OrchestratedDownloadRequest,
    pub(crate) part_path: &'a Path,
    pub(crate) expected_len: Option<u64>,
    pub(crate) remote_mtime: Option<u32>,
    pub(crate) committed: u64,
    pub(crate) tail: &'a RollingTail,
}

pub(crate) struct PublishTarget<'a> {
    pub(crate) final_path: &'a Path,
    pub(crate) file_name: &'a str,
    pub(crate) policy: super::transfer::DownloadConflictPolicy,
}

impl DownloadFinalizerCtx<'_> {
    fn paused_envelope(&self, cp_id: &str, bytes: u64, total: u64) -> Value {
        json!({
            "localPath": self.req.local_path, "cancelled": true, "paused": true,
            "resumable": true, "checkpointId": cp_id, "bytes": bytes, "total": total,
        })
    }

    fn cancelled_envelope(&self) -> Value {
        json!({ "localPath": self.req.local_path, "cancelled": true })
    }

    async fn discard_superseded(&mut self) {
        if let Some((old_id, old_part)) = self.superseded_cp.take() {
            if self.resume_store.remove_entry(&old_id).await.is_ok() {
                remove_regular_part_only(&old_part).await;
            }
        }
    }

    async fn rollback_active_and_part(&self, extra_cp_id: Option<&str>) {
        if let Some(id) = extra_cp_id {
            let _ = self.resume_store.remove_entry(id).await;
        }
        if let Some(id) = self.active_cp_id.as_deref() {
            let _ = self.resume_store.remove_entry(id).await;
        }
        remove_regular_part_only(self.part_path).await;
    }

    /// 严格刷盘 `flush + sync_data` 并原子持久化台账；任一步失败均向上传播，绝不虚报可续传 `checkpointId`。
    async fn save_checkpoint_durable(
        &mut self,
        local: &mut tokio::fs::File,
        remote_size: u64,
    ) -> Result<String, String> {
        local
            .flush()
            .await
            .map_err(|e| format!("刷新断点临时文件缓冲失败: {e}"))?;
        local
            .sync_data()
            .await
            .map_err(|e| format!("同步断点临时文件落盘失败: {e}"))?;
        let (sha, tlen) = self.tail.digest();
        let cp_id = self
            .active_cp_id
            .get_or_insert_with(|| format!("cp-{}", uuid::Uuid::new_v4()))
            .clone();
        self.active_guard.bind_checkpoint(cp_id.clone());
        if let super::resume::PersistOutcome::CommittedDirSyncFailed(warn) = self
            .resume_store
            .upsert(DownloadCheckpoint {
                checkpoint_id: cp_id.clone(),
                host_summary: self.host_summary.to_string(),
                remote_path: self.req.remote_path.clone(),
                local_path: self.req.local_path.clone(),
                part_path: self.part_path.to_string_lossy().to_string(),
                remote_size,
                remote_mtime: self.remote_mtime,
                written_bytes: self.committed,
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
pub(crate) async fn finalize_cancelled_or_paused(
    ctx: &mut DownloadFinalizerCtx<'_>,
    mut local: tokio::fs::File,
    local_disk_error: bool,
    pause_gate: Option<&PauseGate>,
    #[cfg(test)] on_before_pause_finalize: Option<Box<dyn FnOnce() + Send>>,
) -> Result<Value, String> {
    let resolve_pause_gate = |task_id: Option<&str>| match pause_gate {
        Some(gate) => gate(true),
        None => {
            if is_pause_requested(task_id) {
                TerminalGateOutcome::PauseRequested
            } else {
                TerminalGateOutcome::Cancelled
            }
        }
    };
    let user_paused = is_pause_requested(ctx.req.task_id.as_deref());
    if local_disk_error {
        drop(local);
        #[cfg(test)]
        if let Some(hook) = on_before_pause_finalize {
            hook();
        }
        let pause_confirmed = user_paused
            && resolve_pause_gate(ctx.req.task_id.as_deref())
                == TerminalGateOutcome::PauseRequested;
        if pause_confirmed {
            if let (Some((prev_id, prev_bytes)), Some(remote_size)) =
                (ctx.last_confirmed_cp.as_ref(), ctx.expected_len)
            {
                if ctx.req.resumable {
                    return Ok(ctx.paused_envelope(prev_id, *prev_bytes, remote_size));
                }
            }
        }
        ctx.rollback_active_and_part(None).await;
        if !pause_confirmed {
            ctx.discard_superseded().await;
        }
        return Ok(ctx.cancelled_envelope());
    }
    if ctx.req.resumable && ctx.committed > 0 && user_paused {
        if let Some(remote_size) = ctx.expected_len {
            let saved = ctx.save_checkpoint_durable(&mut local, remote_size).await;
            drop(local);
            #[cfg(test)]
            if let Some(hook) = on_before_pause_finalize {
                hook();
            }
            if resolve_pause_gate(ctx.req.task_id.as_deref()) == TerminalGateOutcome::Cancelled {
                ctx.rollback_active_and_part(saved.as_deref().ok()).await;
                ctx.discard_superseded().await;
                return Ok(ctx.cancelled_envelope());
            }
            return match saved {
                Ok(cp_id) => Ok(ctx.paused_envelope(&cp_id, ctx.committed, remote_size)),
                Err(save_err) => {
                    if let Some((prev_id, prev_bytes)) = ctx.last_confirmed_cp.as_ref() {
                        Ok(resumable_failed_envelope(
                            &ctx.req.local_path,
                            &save_err,
                            prev_id,
                            *prev_bytes,
                            remote_size,
                        ))
                    } else {
                        ctx.rollback_active_and_part(None).await;
                        Err(save_err)
                    }
                }
            };
        }
    }
    drop(local);
    ctx.rollback_active_and_part(None).await;
    // 区分停止意图与断点保存能力：仅显式 Cancel 才清理 `superseded_cp`，Pause（如未知长度）绝不误删旧断点。
    let pause_intent_only = user_paused
        && resolve_pause_gate(ctx.req.task_id.as_deref()) == TerminalGateOutcome::PauseRequested;
    if !pause_intent_only {
        ctx.discard_superseded().await;
    }
    Ok(ctx.cancelled_envelope())
}

/// 失败收口：
/// - `local_disk_error == true` 时绝不用未确认的 `RollingTail` 保存新断点，仅保留上一次已确认断点；
/// - 通过与 `sftp:cancel` 共享的原子终结门闩：迟到 `Pause` 保留断点并返回 `paused: true`，
///   迟到 `Cancel` 立即回滚删除断点与 `.nbpart` 并返回 `cancelled: true`。
pub(crate) async fn finalize_failure(
    ctx: &mut DownloadFinalizerCtx<'_>,
    mut local: tokio::fs::File,
    err_msg: String,
    local_disk_error: bool,
    cancel: Option<&std::sync::Arc<std::sync::atomic::AtomicBool>>,
    finalize_gate: Option<&PauseGate>,
    #[cfg(test)] on_before_failure_finalize: Option<Box<dyn FnOnce() + Send>>,
) -> Result<Value, String> {
    let resolve_gate = |task_id: Option<&str>| match finalize_gate {
        Some(gate) => gate(false),
        None => {
            if !cancel
                .map(|c| c.load(std::sync::atomic::Ordering::Acquire))
                .unwrap_or(false)
            {
                TerminalGateOutcome::Allow
            } else if is_pause_requested(task_id) {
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
        let outcome = resolve_gate(ctx.req.task_id.as_deref());
        if outcome == TerminalGateOutcome::Cancelled {
            let prev_id = ctx.last_confirmed_cp.as_ref().map(|(id, _)| id.as_str());
            ctx.rollback_active_and_part(prev_id).await;
            return Ok(ctx.cancelled_envelope());
        }
        if let (Some((prev_id, prev_bytes)), Some(remote_size)) =
            (ctx.last_confirmed_cp.as_ref(), ctx.expected_len)
        {
            if ctx.req.resumable {
                return Ok(if outcome == TerminalGateOutcome::PauseRequested {
                    ctx.paused_envelope(prev_id, *prev_bytes, remote_size)
                } else {
                    resumable_failed_envelope(
                        &ctx.req.local_path,
                        &err_msg,
                        prev_id,
                        *prev_bytes,
                        remote_size,
                    )
                });
            }
        }
        ctx.rollback_active_and_part(None).await;
        return Err(err_msg);
    }

    if ctx.req.resumable && ctx.committed > 0 && is_resumable_failure(&err_msg) {
        if let Some(remote_size) = ctx.expected_len {
            let saved = ctx.save_checkpoint_durable(&mut local, remote_size).await;
            drop(local);
            #[cfg(test)]
            if let Some(hook) = on_before_failure_finalize {
                hook();
            }
            let outcome = resolve_gate(ctx.req.task_id.as_deref());
            if outcome == TerminalGateOutcome::Cancelled {
                ctx.rollback_active_and_part(saved.as_deref().ok()).await;
                return Ok(ctx.cancelled_envelope());
            }
            return match saved {
                Ok(cp_id) if outcome == TerminalGateOutcome::PauseRequested => {
                    Ok(ctx.paused_envelope(&cp_id, ctx.committed, remote_size))
                }
                Ok(cp_id) => Ok(resumable_failed_envelope(
                    &ctx.req.local_path,
                    &err_msg,
                    &cp_id,
                    ctx.committed,
                    remote_size,
                )),
                Err(save_err) => {
                    if let Some((prev_id, prev_bytes)) = ctx.last_confirmed_cp.as_ref() {
                        if outcome == TerminalGateOutcome::PauseRequested {
                            return Ok(ctx.paused_envelope(prev_id, *prev_bytes, remote_size));
                        }
                        Ok(resumable_failed_envelope(
                            &ctx.req.local_path,
                            &format!("{err_msg}（最新断点落盘失败，已回退保留旧断点: {save_err}）"),
                            prev_id,
                            *prev_bytes,
                            remote_size,
                        ))
                    } else {
                        ctx.rollback_active_and_part(None).await;
                        Err(format!("{err_msg}（且断点保存失败: {save_err}）"))
                    }
                }
            };
        }
    }
    drop(local);
    ctx.rollback_active_and_part(None).await;
    Err(err_msg)
}

/// 验证本地落盘长度、保持已验证文件句柄进入原子发布，并处理发布边界上的延迟暂停与台账收口。
pub(crate) async fn finalize_publish(
    ctx: &mut DownloadFinalizerCtx<'_>,
    mut local: tokio::fs::File,
    target: PublishTarget<'_>,
    cancel: Option<&std::sync::Arc<std::sync::atomic::AtomicBool>>,
    publish_gate: Option<&super::PublishGate>,
    pause_gate: Option<&PauseGate>,
    #[cfg(test)] on_before_pause_finalize: Option<Box<dyn FnOnce() + Send>>,
) -> Result<Value, String> {
    if let Err(e) = super::transfer::verify_downloaded_len(ctx.expected_len, ctx.committed) {
        drop(local);
        ctx.rollback_active_and_part(None).await;
        return Err(e);
    }
    if let Err(e) = local.flush().await {
        drop(local);
        ctx.rollback_active_and_part(None).await;
        return Err(format!("刷新本地临时文件失败: {e}"));
    }
    let actual_len = match local.metadata().await {
        Ok(m) => m.len(),
        Err(e) => {
            drop(local);
            ctx.rollback_active_and_part(None).await;
            return Err(format!("读取本地临时文件长度失败: {e}"));
        }
    };
    if actual_len != ctx.committed {
        drop(local);
        ctx.rollback_active_and_part(None).await;
        return Err(format!(
            "本地临时文件长度校验失败（预期 {} 字节，实际 {actual_len} 字节）",
            ctx.committed
        ));
    }
    let open_part = local.into_std().await;
    let pause_task = ctx
        .req
        .resumable
        .then(|| ctx.req.task_id.as_deref())
        .flatten();
    let res = super::transfer::publish_downloaded_part(
        ctx.part_path,
        target.final_path,
        &ctx.req.local_path,
        target.file_name,
        target.policy,
        ctx.committed,
        cancel,
        publish_gate,
        pause_task,
        Some(open_part),
        #[cfg(test)]
        super::transfer::DownloadTestHooks::default(),
    )
    .await;
    if let Ok(ref v) = res {
        if v.get("__pausePending").and_then(Value::as_bool) == Some(true) {
            if let Ok((f, _)) = super::resume::open_regular_part_nofollow(ctx.part_path).await {
                return finalize_cancelled_or_paused(
                    ctx,
                    f,
                    false,
                    pause_gate,
                    #[cfg(test)]
                    on_before_pause_finalize,
                )
                .await;
            }
            ctx.rollback_active_and_part(None).await;
            ctx.discard_superseded().await;
            return Ok(ctx.cancelled_envelope());
        }
        // 成功发布正式文件或显式取消后，清理同主机因未知长度重下而替代掉的旧断点及其 `.nbpart`，防重启后复现。
        let published_or_cancelled = v.get("skipped").and_then(Value::as_bool) != Some(true)
            && v.get("conflict").and_then(Value::as_bool) != Some(true);
        if published_or_cancelled {
            ctx.discard_superseded().await;
        }
    }
    if let Some(id) = ctx.active_cp_id.as_deref() {
        let _ = ctx.resume_store.remove_entry(id).await;
    }
    res
}
