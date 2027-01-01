//! SFTP 下载断点续传持久化台账、活跃预订锁与双向续传强校验。
//!
//! - 通过 `DownloadResumeStore::for_store(&Arc<Store>)` 按实例指针索引并借 `Weak<Store>`
//!   自动回收，零修改 `AppState` / `state.rs` / `lib.rs` 及全仓测试字面量；
//! - 落盘路径 `store.dir.join("download-checkpoints.json")`，短锁快照 + 唯一临时文件原子 rename；
//! - 续传双向校验 `hostSummary + remoteSize + remoteMtime + 64KiB tailSha256`，崩溃残留允许
//!   `local_len >= written_bytes`，经 `O_NOFOLLOW` + `fstat` 校验后 `set_len(written_bytes)` 截齐续写。

use crate::config::Store;
use crate::sftp::editor::sha256_of;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use tokio::io::AsyncSeekExt;

pub(crate) use super::resume_io::{
    is_pause_requested, is_safe_part_for_local, is_typed_transient_sftp_err, normalize_local_key,
    now_ms, open_regular_part_nofollow, read_remote_slice, record_stop_intent,
    remove_regular_part_checked, remove_regular_part_only, stop_intent_of,
    verify_open_part_ready_for_publish, verify_path_matches_identity,
    verify_published_path_identity, RemoteSliceError, RollingTail, StopIntent, StopIntentGuard,
    CHECKPOINT_FLUSH_BYTES, CHECKPOINT_FLUSH_INTERVAL, CHECKPOINT_TTL_MS,
};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DownloadCheckpoint {
    pub checkpoint_id: String,
    pub host_summary: String,
    pub remote_path: String,
    pub local_path: String,
    pub part_path: String,
    pub remote_size: u64,
    pub remote_mtime: Option<u32>,
    pub written_bytes: u64,
    pub tail_sha256: String,
    pub tail_len: u64,
    pub updated_at_ms: u64,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedCheckpoints {
    version: u32,
    items: HashMap<String, DownloadCheckpoint>,
}

pub(crate) struct ActiveResumeGuard {
    store: Arc<DownloadResumeStore>,
    checkpoint_id: Option<String>,
    local_key: String,
}

impl ActiveResumeGuard {
    pub(crate) fn bind_checkpoint(&mut self, checkpoint_id: String) {
        if self.checkpoint_id.as_deref() == Some(checkpoint_id.as_str()) {
            return;
        }
        let mut active = self
            .store
            .active_checkpoints
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(old) = self.checkpoint_id.take() {
            active.remove(&old);
        }
        active.insert(checkpoint_id.clone());
        self.checkpoint_id = Some(checkpoint_id);
    }
}

impl Drop for ActiveResumeGuard {
    fn drop(&mut self) {
        if let Some(id) = self.checkpoint_id.take() {
            self.store
                .active_checkpoints
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&id);
        }
        self.store
            .active_locals
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.local_key);
    }
}

pub(crate) enum ResumeValidation {
    Valid {
        part_path: PathBuf,
        local_file: tokio::fs::File,
        offset: u64,
        tail: RollingTail,
    },
    /// 断点所属主机与当前连接主机不一致：严禁覆盖本地文件，也不删除无关断点。
    HostMismatch {
        reason: String,
        written_bytes: u64,
        remote_size: u64,
    },
    /// 断点路径/安全临时路径不匹配：绝不删除无关断点或 `.nbpart`。
    PathMismatch { reason: String },
    /// 同任务断点因远端内容变化或本地文件损坏失效：可安全清理本任务旧断点与普通 `.nbpart`。
    Invalid {
        reason: String,
        stale_part: Option<PathBuf>,
    },
    TransportError {
        message: String,
        written_bytes: u64,
        remote_size: u64,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum PersistOutcome {
    Synced,
    /// 磁盘 rename 已生效且内存与台账一致，仅父目录 `sync_all` 失败（可告警但不应回滚或回退旧偏移）。
    CommittedDirSyncFailed(String),
}

enum PersistError {
    PreRename(String),
    PostRenameSync(String),
}

pub struct DownloadResumeStore {
    ledger_path: PathBuf,
    items: Arc<Mutex<HashMap<String, DownloadCheckpoint>>>,
    active_checkpoints: Mutex<HashSet<String>>,
    active_locals: Mutex<HashSet<String>>,
    io_gate: Arc<tokio::sync::Mutex<()>>,
    tmp_seq: AtomicU64,
    #[cfg(test)]
    fail_post_rename_sync: std::sync::atomic::AtomicBool,
}

static RESUME_STORES: OnceLock<Mutex<HashMap<usize, (Weak<Store>, Arc<DownloadResumeStore>)>>> =
    OnceLock::new();

impl DownloadResumeStore {
    pub fn for_store(store: &Arc<Store>) -> Arc<Self> {
        let registry = RESUME_STORES.get_or_init(|| Mutex::new(HashMap::new()));
        let key = Arc::as_ptr(store) as usize;
        let mut map = registry.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((weak, existing)) = map.get(&key) {
            if weak.upgrade().is_some_and(|s| Arc::ptr_eq(&s, store)) {
                return Arc::clone(existing);
            }
        }
        map.retain(|_, (weak, _)| weak.strong_count() > 0);
        let created = Arc::new(Self::load(store.dir.join("download-checkpoints.json")));
        map.insert(key, (Arc::downgrade(store), Arc::clone(&created)));
        created
    }

    pub(crate) fn load(ledger_path: PathBuf) -> Self {
        let mut loaded = Self::read_from_disk(&ledger_path);
        let now = now_ms();
        let mut pruned = false;
        loaded.retain(|id, cp| {
            let expired = now.saturating_sub(cp.updated_at_ms) > CHECKPOINT_TTL_MS;
            let part = PathBuf::from(&cp.part_path);
            let local = PathBuf::from(&cp.local_path);
            let valid_file = is_safe_part_for_local(&part, &local)
                && std::fs::symlink_metadata(&part)
                    .map(|m| m.file_type().is_file())
                    .unwrap_or(false);
            let keep = !id.is_empty() && cp.checkpoint_id == *id && !expired && valid_file;
            if !keep {
                pruned = true;
                if expired && valid_file {
                    let _ = std::fs::remove_file(&part);
                }
            }
            keep
        });
        let store = Self {
            ledger_path,
            items: Arc::new(Mutex::new(loaded)),
            active_checkpoints: Mutex::new(HashSet::new()),
            active_locals: Mutex::new(HashSet::new()),
            io_gate: Arc::new(tokio::sync::Mutex::new(())),
            tmp_seq: AtomicU64::new(0),
            #[cfg(test)]
            fail_post_rename_sync: std::sync::atomic::AtomicBool::new(false),
        };
        if pruned {
            let snap = store
                .items
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone();
            let _ = Self::write_snapshot_sync(&store.ledger_path, &snap, 0, false);
        }
        store
    }

    #[cfg(test)]
    pub(crate) fn set_fail_post_rename_sync_for_test(&self, fail: bool) {
        self.fail_post_rename_sync.store(fail, Ordering::SeqCst);
    }

    fn read_from_disk(path: &Path) -> HashMap<String, DownloadCheckpoint> {
        let Ok(raw) = std::fs::read_to_string(path) else {
            return HashMap::new();
        };
        serde_json::from_str::<PersistedCheckpoints>(&raw)
            .map(|p| p.items)
            .unwrap_or_default()
    }

    fn write_snapshot_sync(
        ledger_path: &Path,
        items: &HashMap<String, DownloadCheckpoint>,
        seq: u64,
        inject_post_rename_sync_err: bool,
    ) -> Result<(), PersistError> {
        use std::io::Write;
        if let Some(parent) = ledger_path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| PersistError::PreRename(e.to_string()))?;
        }
        let body = serde_json::to_vec_pretty(&PersistedCheckpoints {
            version: 1,
            items: items.clone(),
        })
        .map_err(|e| PersistError::PreRename(e.to_string()))?;
        let tmp = ledger_path.with_extension(format!("json.tmp.{}.{seq}", std::process::id()));
        {
            let mut f =
                std::fs::File::create(&tmp).map_err(|e| PersistError::PreRename(e.to_string()))?;
            if let Err(e) = f.write_all(&body).and_then(|_| f.sync_all()) {
                drop(f);
                let _ = std::fs::remove_file(&tmp);
                return Err(PersistError::PreRename(e.to_string()));
            }
        }
        if let Err(e) = std::fs::rename(&tmp, ledger_path) {
            let _ = std::fs::remove_file(&tmp);
            return Err(PersistError::PreRename(e.to_string()));
        }
        if inject_post_rename_sync_err {
            return Err(PersistError::PostRenameSync(
                "同步断点台账父目录落盘失败: injected sync error".into(),
            ));
        }
        #[cfg(unix)]
        if let Some(parent) = ledger_path.parent() {
            let dir = std::fs::File::open(parent).map_err(|e| {
                PersistError::PostRenameSync(format!("打开断点台账父目录失败: {e}"))
            })?;
            dir.sync_all().map_err(|e| {
                PersistError::PostRenameSync(format!("同步断点台账父目录落盘失败: {e}"))
            })?;
        }
        Ok(())
    }

    /// 将 `OwnedMutexGuard` 与回滚逻辑一并移入 `spawn_blocking` 闭包内：
    /// - 仅在 rename 前失败时在释放 `io_gate` 前同步回滚内存 `items`，杜绝等待中的并发写者快照到未落盘变更；
    /// - rename 已成功但父目录 `sync_all` 失败时，磁盘台账已生效，保留内存 `items` 与磁盘一致并向上返回持久性错误。
    async fn persist_owned(
        &self,
        gate: tokio::sync::OwnedMutexGuard<()>,
        snapshot: HashMap<String, DownloadCheckpoint>,
        rollback_key: String,
        rollback_prev: Option<DownloadCheckpoint>,
    ) -> Result<PersistOutcome, String> {
        let path = self.ledger_path.clone();
        let items = Arc::clone(&self.items);
        let seq = self.tmp_seq.fetch_add(1, Ordering::Relaxed);
        #[cfg(test)]
        let inject_post_sync = self.fail_post_rename_sync.load(Ordering::SeqCst);
        #[cfg(not(test))]
        let inject_post_sync = false;
        tokio::task::spawn_blocking(move || {
            let _hold_until_done = gate;
            match Self::write_snapshot_sync(&path, &snapshot, seq, inject_post_sync) {
                Ok(()) => Ok(PersistOutcome::Synced),
                Err(PersistError::PreRename(msg)) => {
                    let mut map = items.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(old) = rollback_prev {
                        map.insert(rollback_key, old);
                    } else {
                        map.remove(&rollback_key);
                    }
                    Err(msg)
                }
                Err(PersistError::PostRenameSync(msg)) => {
                    Ok(PersistOutcome::CommittedDirSyncFailed(msg))
                }
            }
        })
        .await
        .map_err(|e| e.to_string())?
    }

    pub(crate) fn try_acquire_active(
        self: &Arc<Self>,
        checkpoint_id: Option<&str>,
        local_path: &Path,
    ) -> Result<ActiveResumeGuard, String> {
        let local_key = normalize_local_key(local_path);
        let mut locals = self.active_locals.lock().unwrap_or_else(|e| e.into_inner());
        let mut cps = self
            .active_checkpoints
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(id) = checkpoint_id.filter(|s| !s.is_empty()) {
            if cps.contains(id) {
                return Err("该下载断点正在恢复或清理中，请勿重复启动".into());
            }
        }
        if locals.contains(&local_key) {
            return Err("同一本地目标路径已有下载任务正在写入".into());
        }
        locals.insert(local_key.clone());
        let bound = checkpoint_id.filter(|s| !s.is_empty()).map(|id| {
            cps.insert(id.to_string());
            id.to_string()
        });
        Ok(ActiveResumeGuard {
            store: Arc::clone(self),
            checkpoint_id: bound,
            local_key,
        })
    }

    pub(crate) fn get(&self, checkpoint_id: &str) -> Option<DownloadCheckpoint> {
        self.items
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(checkpoint_id)
            .cloned()
    }

    /// 列出所有尚未过期、本地 `.nbpart` 普通文件仍存在且当前不在活跃下载中的断点（供重启后恢复发现）。
    pub fn list_checkpoints(&self) -> Vec<DownloadCheckpoint> {
        let now = now_ms();
        let active_cps = self
            .active_checkpoints
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let active_locals = self
            .active_locals
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let snapshot: Vec<DownloadCheckpoint> = self
            .items
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .cloned()
            .collect();
        let mut out: Vec<DownloadCheckpoint> = snapshot
            .into_iter()
            .filter(|cp| {
                if cp.checkpoint_id.is_empty()
                    || active_cps.contains(&cp.checkpoint_id)
                    || now.saturating_sub(cp.updated_at_ms) > CHECKPOINT_TTL_MS
                {
                    return false;
                }
                let local = PathBuf::from(&cp.local_path);
                if active_locals.contains(&normalize_local_key(&local)) {
                    return false;
                }
                let part = PathBuf::from(&cp.part_path);
                is_safe_part_for_local(&part, &local)
                    && std::fs::symlink_metadata(&part)
                        .map(|m| m.file_type().is_file() && m.len() >= cp.written_bytes)
                        .unwrap_or(false)
            })
            .collect();
        out.sort_by(|a, b| b.updated_at_ms.cmp(&a.updated_at_ms));
        out
    }

    /// 串行化「台账修改 + 落盘同步」，确保并发任务绝不把其他任务尚未提交的修改快照写盘。
    pub(crate) async fn upsert(&self, cp: DownloadCheckpoint) -> Result<PersistOutcome, String> {
        let gate = Arc::clone(&self.io_gate).lock_owned().await;
        let key = cp.checkpoint_id.clone();
        let (prev, snapshot) = {
            let mut items = self.items.lock().unwrap_or_else(|e| e.into_inner());
            let prev = items.insert(key.clone(), cp);
            (prev, items.clone())
        };
        self.persist_owned(gate, snapshot, key, prev).await
    }

    pub(crate) async fn remove_entry(
        &self,
        checkpoint_id: &str,
    ) -> Result<Option<DownloadCheckpoint>, String> {
        let gate = Arc::clone(&self.io_gate).lock_owned().await;
        let (removed, snapshot) = {
            let mut items = self.items.lock().unwrap_or_else(|e| e.into_inner());
            let removed = items.remove(checkpoint_id);
            (removed, items.clone())
        };
        if let Some(old) = removed {
            if let PersistOutcome::CommittedDirSyncFailed(warn) = self
                .persist_owned(gate, snapshot, old.checkpoint_id.clone(), Some(old.clone()))
                .await?
            {
                eprintln!("[sftp:resume] {warn}");
            }
            return Ok(Some(old));
        }
        Ok(None)
    }

    /// 显式废弃断点并安全清理 `.nbpart-*`：
    /// 1. 持独占活跃预订与串行持久化锁，消除并发 resume 与 discard 竞态；
    /// 2. 先校验并删除 `.nbpart`（仅忽略 NotFound），unlink 失败时返回错误并完整保留台账条目；
    /// 3. 删除成功后再从台账移除并同步刷盘。
    pub async fn discard_checkpoint(self: &Arc<Self>, checkpoint_id: &str) -> Result<bool, String> {
        if checkpoint_id.trim().is_empty() {
            return Err("缺少 checkpointId".into());
        }
        let (cp, _guard) = {
            let mut locals = self.active_locals.lock().unwrap_or_else(|e| e.into_inner());
            let mut cps = self
                .active_checkpoints
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if cps.contains(checkpoint_id) {
                return Err("该下载任务正在进行中，无法清理断点".into());
            }
            let items = self.items.lock().unwrap_or_else(|e| e.into_inner());
            let Some(cp) = items.get(checkpoint_id).cloned() else {
                return Ok(false);
            };
            let local_key = normalize_local_key(Path::new(&cp.local_path));
            if locals.contains(&local_key) {
                return Err("同一本地目标路径正在下载中，无法清理断点".into());
            }
            cps.insert(checkpoint_id.to_string());
            locals.insert(local_key.clone());
            (
                cp,
                ActiveResumeGuard {
                    store: Arc::clone(self),
                    checkpoint_id: Some(checkpoint_id.to_string()),
                    local_key,
                },
            )
        };
        let gate = Arc::clone(&self.io_gate).lock_owned().await;
        let part = PathBuf::from(&cp.part_path);
        let local = PathBuf::from(&cp.local_path);
        if is_safe_part_for_local(&part, &local) {
            remove_regular_part_checked(&part).await?;
        }
        let (removed, snapshot) = {
            let mut items = self.items.lock().unwrap_or_else(|e| e.into_inner());
            let removed = items.remove(checkpoint_id);
            (removed, items.clone())
        };
        let Some(old) = removed else {
            return Ok(false);
        };
        if let PersistOutcome::CommittedDirSyncFailed(warn) = self
            .persist_owned(gate, snapshot, old.checkpoint_id.clone(), Some(old))
            .await?
        {
            eprintln!("[sftp:resume] {warn}");
        }
        Ok(true)
    }

    /// 在不依赖远端 `meta.size` 的前提下先行校验断点归属（主机/路径/安全临时路径），
    /// 防止服务端返回 `size == None` 时绕过跨主机保护误覆盖本地文件。
    pub(crate) fn check_checkpoint_ownership(
        &self,
        checkpoint_id: &str,
        host_summary: &str,
        remote_path: &str,
        local_path: &Path,
    ) -> Result<DownloadCheckpoint, ResumeValidation> {
        let Some(cp) = self.get(checkpoint_id) else {
            return Err(ResumeValidation::PathMismatch {
                reason: "断点记录已失效，已从头重新下载".into(),
            });
        };
        if host_summary.is_empty() || cp.host_summary.is_empty() || cp.host_summary != host_summary
        {
            return Err(ResumeValidation::HostMismatch {
                reason: format!(
                    "目标主机与断点记录不匹配（断点属于 {}，当前连接为 {}），已拒绝跨主机覆盖",
                    cp.host_summary, host_summary
                ),
                written_bytes: cp.written_bytes,
                remote_size: cp.remote_size,
            });
        }
        let cp_local = PathBuf::from(&cp.local_path);
        if cp.remote_path != remote_path
            || normalize_local_key(&cp_local) != normalize_local_key(local_path)
        {
            return Err(ResumeValidation::PathMismatch {
                reason: "断点路径与当前任务不匹配，已从头重新下载".into(),
            });
        }
        let part_path = PathBuf::from(&cp.part_path);
        if !is_safe_part_for_local(&part_path, local_path)
            || !is_safe_part_for_local(&part_path, &cp_local)
        {
            return Err(ResumeValidation::PathMismatch {
                reason: "断点临时文件路径校验未通过，已从头重新下载".into(),
            });
        }
        Ok(cp)
    }

    /// 续传前双向强校验；崩溃残留允许 `local_len >= written_bytes`，`O_NOFOLLOW` 打开并双向 `tailSha256` 通过后截齐续写。
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn validate_for_resume(
        &self,
        sftp: &russh_sftp::client::SftpSession,
        checkpoint_id: &str,
        host_summary: &str,
        remote_path: &str,
        local_path: &Path,
        remote_size: u64,
        remote_mtime: Option<u32>,
    ) -> ResumeValidation {
        let invalid = |reason: &str, stale_part: Option<PathBuf>| ResumeValidation::Invalid {
            reason: reason.into(),
            stale_part,
        };
        let cp = match self.check_checkpoint_ownership(
            checkpoint_id,
            host_summary,
            remote_path,
            local_path,
        ) {
            Ok(cp) => cp,
            Err(mismatch) => return mismatch,
        };
        let part_path = PathBuf::from(&cp.part_path);
        let stale = Some(part_path.clone());
        if cp.remote_size != remote_size {
            return invalid("远端文件大小已变化，已从头重新下载", stale);
        }
        if cp.remote_mtime.is_some() && remote_mtime != cp.remote_mtime {
            return invalid("远端文件修改时间缺失或已变化，已从头重新下载", stale);
        }
        if cp.written_bytes == 0 || cp.written_bytes > remote_size {
            return invalid("断点偏移无效，已从头重新下载", stale);
        }
        let (mut local_file, local_len) = match open_regular_part_nofollow(&part_path).await {
            Ok(pair) => pair,
            Err(reason) => return invalid(&reason, None),
        };
        if local_len < cp.written_bytes {
            return invalid("本地断点文件已被截断，已从头重新下载", stale);
        }
        let Ok(tail) = RollingTail::from_file_prefix(&mut local_file, cp.written_bytes).await
        else {
            return invalid("读取本地断点尾窗失败，已从头重新下载", stale);
        };
        let (local_sha, local_tail_len) = tail.digest();
        if local_tail_len != cp.tail_len || local_sha != cp.tail_sha256 {
            return invalid("本地断点校验不匹配，已从头重新下载", stale);
        }
        let tail_start = cp.written_bytes - cp.tail_len;
        let remote_tail =
            match read_remote_slice(sftp, remote_path, tail_start, cp.tail_len as usize).await {
                Ok(b) => b,
                Err(e) => {
                    // 传输/网络错误期间绝不能误删已有 `.nbpart` 断点，交由调用方保留断点并报错。
                    return ResumeValidation::TransportError {
                        message: format!("校验远端断点尾窗失败: {}", e.message()),
                        written_bytes: cp.written_bytes,
                        remote_size: cp.remote_size,
                    };
                }
            };
        if remote_tail.len() as u64 != cp.tail_len || sha256_of(&remote_tail) != cp.tail_sha256 {
            return invalid("远端文件内容已变化，已从头重新下载", stale);
        }
        if local_len > cp.written_bytes && local_file.set_len(cp.written_bytes).await.is_err() {
            return invalid("截齐本地断点文件失败，已从头重新下载", stale);
        }
        if local_file
            .seek(std::io::SeekFrom::Start(cp.written_bytes))
            .await
            .is_err()
        {
            return invalid("定位本地断点偏移失败，已从头重新下载", stale);
        }
        ResumeValidation::Valid {
            part_path,
            local_file,
            offset: cp.written_bytes,
            tail,
        }
    }
}
