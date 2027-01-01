//! 自适应滑窗流水线顺序下载引擎（单远端句柄 + AIMD 滑窗 + SFTP v3 短读补齐 + 停滞观测）。
//!
//! 被 `download_orchestrator.rs`（`sftp:download`）、`transfer.rs`（兼容直调）与
//! `download_tree.rs`（目录递归下载）共同复用。

use super::resume::{
    now_ms, DownloadCheckpoint, DownloadResumeStore, RollingTail, CHECKPOINT_FLUSH_BYTES,
    CHECKPOINT_FLUSH_INTERVAL,
};
use super::transfer::ProgressThrottle;
use russh_sftp::client::PendingRead;
use russh_sftp::protocol::StatusCode;
use std::collections::{BTreeMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;

pub(crate) const PIPELINE_CHUNK_BYTES: usize = 64 * 1024;
const INITIAL_WINDOW: usize = 4;
const MAX_WINDOW: usize = 16;

#[derive(Debug, Clone)]
pub(crate) struct PipelineConfig {
    pub(crate) initial_window: usize,
    pub(crate) max_window: usize,
    pub(crate) stall_threshold: Option<Duration>,
    pub(crate) retry_backoffs_ms: [u64; 3],
}

impl Default for PipelineConfig {
    fn default() -> Self {
        Self {
            initial_window: INITIAL_WINDOW,
            max_window: MAX_WINDOW,
            stall_threshold: None,
            retry_backoffs_ms: [1_000, 2_000, 4_000],
        }
    }
}

pub(crate) enum PipelineEvent {
    Progress {
        bytes: u64,
        total: u64,
        pct: i64,
        recovered_from_stall: bool,
    },
    Stalled {
        stalled_ms: u64,
        bytes: u64,
        total: u64,
        pct: i64,
    },
    CheckpointConfirmed {
        checkpoint_id: String,
        bytes: u64,
    },
}

pub(crate) struct PeriodicCheckpointCtx {
    pub(crate) store: Arc<DownloadResumeStore>,
    pub(crate) checkpoint_id: String,
    pub(crate) host_summary: String,
    pub(crate) remote_path: String,
    pub(crate) local_path: String,
    pub(crate) part_path: String,
    pub(crate) remote_size: u64,
    pub(crate) remote_mtime: Option<u32>,
}

#[derive(Debug)]
pub(crate) enum PipelineError {
    Cancelled {
        committed: u64,
    },
    Recoverable {
        message: String,
        committed: u64,
    },
    /// 本地磁盘写入/刷盘/落盘错误：绝不可用已推进的内存尾窗保存新断点。
    LocalDisk {
        message: String,
        committed: u64,
    },
    Fatal {
        message: String,
        committed: u64,
    },
}

struct HandleGuard<'a> {
    sftp: &'a russh_sftp::client::SftpSession,
    handle: Option<String>,
}

impl<'a> HandleGuard<'a> {
    fn new(sftp: &'a russh_sftp::client::SftpSession, handle: String) -> Self {
        Self {
            sftp,
            handle: Some(handle),
        }
    }
    fn as_str(&self) -> &str {
        self.handle.as_deref().unwrap_or("")
    }
    async fn close_gracefully(mut self) {
        if let Some(h) = self.handle.take() {
            let _ = tokio::time::timeout(Duration::from_secs(2), self.sftp.close_handle(h)).await;
        }
    }
}

impl Drop for HandleGuard<'_> {
    fn drop(&mut self) {
        if let Some(h) = self.handle.take() {
            self.sftp.close_handle_nowait(h);
        }
    }
}

struct InFlight {
    offset: u64,
    requested: u32,
    is_growth_probe: bool,
    issued_at: Instant,
    pending: PendingRead,
}

pub(crate) fn calc_pct(bytes: u64, total: u64) -> i64 {
    if total > 0 {
        (bytes.min(total) * 100 / total) as i64
    } else {
        -1
    }
}

pub(crate) fn is_cancelled(cancel: Option<&Arc<AtomicBool>>) -> bool {
    cancel.map(|c| c.load(Ordering::Acquire)).unwrap_or(false)
}

/// 单句柄自适应滑窗流水线读取到已定位好的本地文件。
/// 严格按连续前缀 `committed` 顺序落盘，兼容 SFTP v3 短读与生长探测。
#[allow(clippy::too_many_arguments)]
pub(crate) async fn pipelined_read_to_local<F>(
    sftp: &russh_sftp::client::SftpSession,
    remote_path: &str,
    local: &mut tokio::fs::File,
    start_offset: u64,
    expected_len: Option<u64>,
    mut tail: Option<&mut RollingTail>,
    checkpoint_ctx: Option<&PeriodicCheckpointCtx>,
    cancel: Option<&Arc<AtomicBool>>,
    cfg: &PipelineConfig,
    mut on_event: F,
) -> Result<u64, PipelineError>
where
    F: FnMut(PipelineEvent),
{
    if is_cancelled(cancel) {
        return Err(PipelineError::Cancelled {
            committed: start_offset,
        });
    }
    let open_started = Instant::now();
    let handle_str = sftp
        .open_read_handle(remote_path)
        .await
        .map_err(|e| classify_pipeline_err(e.to_string(), start_offset))?;
    let mut ewma_rtt_ms = (open_started.elapsed().as_millis() as u64).max(20);
    let handle = HandleGuard::new(sftp, handle_str);

    let timeout_secs = sftp.timeout_secs().max(1);
    let max_chunk = sftp.max_read_len().min(PIPELINE_CHUNK_BYTES).max(1);
    let min_chunk = 4096usize.min(max_chunk).max(1);
    let mut chunk_size = max_chunk;
    let remaining_est = expected_len.map(|n| n.saturating_sub(start_offset));
    let mut window = if remaining_est.is_some_and(|r| r < 128 * 1024) {
        1
    } else {
        cfg.initial_window.clamp(1, cfg.max_window.max(1))
    };
    let max_window = cfg.max_window.max(1);
    let max_reorder_entries = max_window * 2;
    let max_reorder_bytes = max_window * PIPELINE_CHUNK_BYTES * 2;

    let mut next_issue = start_offset;
    let mut committed = start_offset;
    let mut growth_probe_issued = false;
    let mut eof_offset: Option<u64> = None;
    let mut retry_queue: BTreeMap<u64, u32> = BTreeMap::new();
    let mut in_flight: VecDeque<InFlight> = VecDeque::with_capacity(max_window);
    let mut in_flight_bytes: usize = 0;
    let mut reorder: BTreeMap<u64, Vec<u8>> = BTreeMap::new();
    let mut reorder_bytes: usize = 0;
    let mut good_reads: usize = 0;

    let mut throttle = ProgressThrottle::new();
    let total = expected_len.unwrap_or(0);
    let mut last_data_at = Instant::now();
    let mut stalled = false;
    let mut last_stall_emit = Instant::now();
    let mut last_cp_bytes = start_offset;
    let mut last_cp_at = Instant::now();

    let poll_interval = cfg
        .stall_threshold
        .map(|d| (d / 4).clamp(Duration::from_millis(25), Duration::from_millis(250)))
        .unwrap_or(Duration::from_millis(200));

    loop {
        if is_cancelled(cancel) {
            return Err(PipelineError::Cancelled { committed });
        }

        // 填充滑窗：发包即把在途条目与字节计入重排预算，始终为最低缺失偏移保留空间，防止内存膨胀或饥饿。
        while in_flight.len() < window {
            let reserved_entries = reorder.len().saturating_add(in_flight.len());
            let reserved_bytes = reorder_bytes.saturating_add(in_flight_bytes);
            let next_req = if let Some((&first_off, &first_len)) = retry_queue.first_key_value() {
                let is_blocking_gap = first_off <= committed || in_flight.is_empty();
                let fits_budget = reserved_entries < max_reorder_entries
                    && reserved_bytes.saturating_add(first_len as usize) <= max_reorder_bytes;
                if is_blocking_gap || fits_budget {
                    retry_queue.pop_first().map(|(off, len)| (off, len, false))
                } else {
                    None
                }
            } else if eof_offset.is_some() {
                None
            } else {
                // 预留至少 1 条目与 1 块字节空间给潜在短读补缺，避免前向读占满预算饿死最低偏移。
                let forward_room = (reserved_entries + 1 < max_reorder_entries
                    && reserved_bytes.saturating_add(chunk_size) < max_reorder_bytes)
                    || (reorder.is_empty() && in_flight.is_empty());
                if !forward_room {
                    None
                } else if let Some(exp) = expected_len {
                    if next_issue < exp {
                        let want = ((exp - next_issue).min(chunk_size as u64)) as u32;
                        let off = next_issue;
                        next_issue += want as u64;
                        Some((off, want, false))
                    } else if !growth_probe_issued {
                        growth_probe_issued = true;
                        Some((exp, 1, true))
                    } else {
                        None
                    }
                } else {
                    let off = next_issue;
                    next_issue += chunk_size as u64;
                    Some((off, chunk_size as u32, false))
                }
            };

            let Some((off, len, is_probe)) = next_req else {
                break;
            };
            let pending = sftp
                .read_nowait(handle.as_str(), off, len)
                .map_err(|e| classify_pipeline_err(e.to_string(), committed))?;
            in_flight_bytes = in_flight_bytes.saturating_add(len as usize);
            in_flight.push_back(InFlight {
                offset: off,
                requested: len,
                is_growth_probe: is_probe,
                issued_at: Instant::now(),
                pending,
            });
        }

        let Some(front) = in_flight.pop_front() else {
            break;
        };
        let InFlight {
            offset,
            requested,
            is_growth_probe,
            issued_at,
            pending,
        } = front;
        in_flight_bytes = in_flight_bytes.saturating_sub(requested as usize);

        let recv_fut = pending.recv(timeout_secs);
        tokio::pin!(recv_fut);

        let reply = loop {
            tokio::select! {
                biased;
                res = &mut recv_fut => break res,
                _ = tokio::time::sleep(poll_interval) => {
                    if is_cancelled(cancel) {
                        return Err(PipelineError::Cancelled { committed });
                    }
                    let threshold = cfg.stall_threshold.unwrap_or_else(|| {
                        Duration::from_millis((ewma_rtt_ms.saturating_mul(4)).clamp(6_000, 15_000))
                    });
                    let silent = last_data_at.elapsed();
                    if silent >= threshold
                        && (!stalled || last_stall_emit.elapsed() >= Duration::from_secs(1))
                    {
                        stalled = true;
                        last_stall_emit = Instant::now();
                        on_event(PipelineEvent::Stalled {
                            stalled_ms: silent.as_millis() as u64,
                            bytes: committed,
                            total,
                            pct: calc_pct(committed, total),
                        });
                    }
                }
            }
        };

        match reply {
            Ok(data) => {
                let sample_ms = (issued_at.elapsed().as_millis() as u64).max(1);
                ewma_rtt_ms = (ewma_rtt_ms.saturating_mul(3) + sample_ms) / 4;
                let recovered = stalled;
                stalled = false;
                last_data_at = Instant::now();

                if is_growth_probe {
                    if !data.data.is_empty() {
                        let exp = expected_len.unwrap_or(offset);
                        return Err(PipelineError::Fatal {
                            message: format!(
                                "远端文件长度在传输中发生变化（预期 {exp} 字节，实际超过预期长度）"
                            ),
                            committed,
                        });
                    }
                    eof_offset = Some(eof_offset.map_or(offset, |c| c.min(offset)));
                    continue;
                }

                if data.data.is_empty() {
                    eof_offset = Some(eof_offset.map_or(offset, |c| c.min(offset)));
                    in_flight.retain(|req| req.offset < offset);
                    in_flight_bytes = in_flight.iter().map(|r| r.requested as usize).sum();
                    retry_queue.retain(|&off, _| off < offset);
                    continue;
                }

                // 严格拒绝超长回包（恶意或异常服务端返回超过请求字节数会破坏偏移对齐与重排预算）。
                if data.data.len() > requested as usize {
                    return Err(PipelineError::Fatal {
                        message: format!(
                            "服务端返回超出请求长度的数据包（请求 {requested} 字节，收到 {} 字节）",
                            data.data.len()
                        ),
                        committed,
                    });
                }

                let got = data.data.len() as u32;
                let full_reply = got == requested;
                if got < requested {
                    // SFTP v3 允许合法短读：按 min(4096, max_chunk) 下界安全收缩，避免 max_read_len<4096 越界 panic。
                    chunk_size = (got as usize).clamp(min_chunk, chunk_size.max(min_chunk));
                    let mut rem_off = offset + got as u64;
                    let mut rem_len = requested - got;
                    while rem_len > 0 {
                        if eof_offset.is_some_and(|eof| rem_off >= eof) {
                            break;
                        }
                        let part = rem_len.min(chunk_size as u32);
                        retry_queue
                            .entry(rem_off)
                            .and_modify(|cur| *cur = (*cur).max(part))
                            .or_insert(part);
                        rem_off += part as u64;
                        rem_len -= part;
                    }
                }

                let inserted_len = data.data.len();
                if let Some(prev) = reorder.insert(offset, data.data) {
                    reorder_bytes = reorder_bytes.saturating_sub(prev.len());
                }
                reorder_bytes = reorder_bytes.saturating_add(inserted_len);

                // 仅在满块回包时线性扩张 AIMD 窗口，防止短读碎片把窗口虚高撑爆重排缓冲。
                if full_reply {
                    good_reads += 1;
                    if good_reads >= window && window < max_window {
                        window += 1;
                        good_reads = 0;
                    }
                }

                let mut wrote_any = false;
                while let Some(buf) = reorder.remove(&committed) {
                    reorder_bytes = reorder_bytes.saturating_sub(buf.len());
                    let next_committed = committed + buf.len() as u64;
                    if let Some(exp) = expected_len {
                        if next_committed > exp {
                            return Err(PipelineError::Fatal {
                                message: format!(
                                    "远端文件长度在传输中发生变化（预期 {exp} 字节，实际已超过）"
                                ),
                                committed,
                            });
                        }
                    }
                    local
                        .write_all(&buf)
                        .await
                        .map_err(|e| PipelineError::LocalDisk {
                            message: e.to_string(),
                            committed: last_cp_bytes,
                        })?;
                    if let Some(t) = tail.as_deref_mut() {
                        t.push(&buf);
                    }
                    committed = next_committed;
                    wrote_any = true;
                }

                if wrote_any {
                    let pct = throttle.tick(committed, total);
                    if recovered || pct.is_some() {
                        on_event(PipelineEvent::Progress {
                            bytes: committed,
                            total,
                            pct: pct.unwrap_or_else(|| calc_pct(committed, total)),
                            recovered_from_stall: recovered,
                        });
                    }
                    if let (Some(t), Some(ctx)) = (tail.as_deref(), checkpoint_ctx) {
                        if committed.saturating_sub(last_cp_bytes) >= CHECKPOINT_FLUSH_BYTES
                            || last_cp_at.elapsed() >= CHECKPOINT_FLUSH_INTERVAL
                        {
                            local.flush().await.map_err(|e| PipelineError::LocalDisk {
                                message: format!("刷新本地临时文件失败: {e}"),
                                committed: last_cp_bytes,
                            })?;
                            local
                                .sync_data()
                                .await
                                .map_err(|e| PipelineError::LocalDisk {
                                    message: format!("同步本地临时文件落盘失败: {e}"),
                                    committed: last_cp_bytes,
                                })?;
                            let (sha, tlen) = t.digest();
                            let saved = ctx
                                .store
                                .upsert(DownloadCheckpoint {
                                    checkpoint_id: ctx.checkpoint_id.clone(),
                                    host_summary: ctx.host_summary.clone(),
                                    remote_path: ctx.remote_path.clone(),
                                    local_path: ctx.local_path.clone(),
                                    part_path: ctx.part_path.clone(),
                                    remote_size: ctx.remote_size,
                                    remote_mtime: ctx.remote_mtime,
                                    written_bytes: committed,
                                    tail_sha256: sha,
                                    tail_len: tlen,
                                    updated_at_ms: now_ms(),
                                })
                                .await;
                            if let Ok(outcome) = saved {
                                if let super::resume::PersistOutcome::CommittedDirSyncFailed(w) =
                                    outcome
                                {
                                    eprintln!("[sftp:resume] {w}");
                                }
                                last_cp_bytes = committed;
                                last_cp_at = Instant::now();
                                on_event(PipelineEvent::CheckpointConfirmed {
                                    checkpoint_id: ctx.checkpoint_id.clone(),
                                    bytes: committed,
                                });
                            }
                        }
                    }
                }
            }
            Err(russh_sftp::client::error::Error::Status(s))
                if s.status_code == StatusCode::Eof =>
            {
                eof_offset = Some(eof_offset.map_or(offset, |c| c.min(offset)));
                in_flight.retain(|req| req.offset < offset);
                in_flight_bytes = in_flight.iter().map(|r| r.requested as usize).sum();
                retry_queue.retain(|&off, _| off < offset);
            }
            Err(err) => {
                return Err(classify_pipeline_err(err.to_string(), committed));
            }
        }
    }

    handle.close_gracefully().await;
    Ok(committed)
}

fn classify_pipeline_err(message: String, committed: u64) -> PipelineError {
    if super::is_channel_dead_error(&message) || is_transient_transport_error(&message) {
        PipelineError::Recoverable { message, committed }
    } else {
        PipelineError::Fatal { message, committed }
    }
}

pub(crate) fn is_transient_transport_error(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    lower.contains("broken pipe")
        || lower.contains("connection reset")
        || lower.contains("connection aborted")
        || lower.contains("timed out")
        || lower.contains("timeout")
        || lower.contains("i/o:")
        || msg.contains("超时")
        || msg.contains("对端关闭了 SFTP 通道")
}

pub(crate) fn classify_error_code(msg: &str) -> &'static str {
    let lower = msg.to_ascii_lowercase();
    if msg.contains("Timeout") || msg.contains("超时") || lower.contains("timed out") {
        "timeout"
    } else if msg.contains("会话不存在或已断开") || msg.contains("会话连接已") {
        "session_disconnected"
    } else if super::is_channel_dead_error(msg) || is_transient_transport_error(msg) {
        "channel_closed"
    } else if lower.contains("permission denied") || msg.contains("权限不足") {
        "permission_denied"
    } else if lower.contains("no such file") || msg.contains("不存在") {
        "not_found"
    } else if lower.contains("no space") || lower.contains("enospc") || msg.contains("磁盘空间")
    {
        "disk_full"
    } else if msg.contains("长度在传输中发生变化") || msg.contains("提前 EOF") {
        "remote_changed"
    } else {
        "io_error"
    }
}

pub(crate) fn is_resumable_failure(msg: &str) -> bool {
    !matches!(
        classify_error_code(msg),
        "remote_changed" | "not_found" | "permission_denied" | "disk_full"
    )
}
