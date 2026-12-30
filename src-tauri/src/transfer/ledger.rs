// 临时文件台账与清理:跨重启持久化「主机摘要 → 待清理 .nbpart-* 路径」。
//
// 并发与所有权模型:
// - 内存态把 `active`(本进程在途任务正在写的 .nbpart)、`reclaimable`(上次进程遗留或
//   本进程任务结束未能删掉的可回收条目)与 `cleaning`(已由一次清理领走、正在远端删除)
//   严格区分:同主机新连接清理只领取 `reclaimable`,绝不删正在写入的活跃文件;
// - 落盘快照合并 `reclaimable ∪ cleaning ∪ active`,保证进程崩溃重启后全部自然转为
//   `reclaimable` 参与回收;
// - 清理按条目合并回写,保护并发清理期间新增的台账记录;只有确认删除成功或服务端明确
//   返回 NoSuchFile 才移出台账,权限/断链等失败保留台账并报告持久化失败;
// - 落盘在 `ledger_io` tokio::sync::Mutex 内取短锁快照,由唯一 tmp 文件名 +
//   `spawn_blocking` 原子 rename 写入,避免旧快照覆盖新快照。

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::Arc;

use super::task::Task;
use super::{
    classify_sftp_error, probe_path, Endpoint, ProbeOutcome, SftpErrKind, TransferManager,
};

#[derive(Default)]
pub(super) struct LedgerState {
    pub(super) reclaimable: HashMap<String, Vec<String>>,
    pub(super) active: HashMap<String, Vec<String>>,
    pub(super) cleaning: HashMap<String, Vec<String>>,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct CleanupOutcome {
    pub(super) removed: Vec<String>,
    pub(super) retained: Vec<String>,
}

fn push_unique(map: &mut HashMap<String, Vec<String>>, summary: &str, path: String) {
    let list = map.entry(summary.to_string()).or_default();
    if !list.contains(&path) {
        list.push(path);
    }
}

fn remove_entry(map: &mut HashMap<String, Vec<String>>, summary: &str, path: &str) {
    if let Some(list) = map.get_mut(summary) {
        list.retain(|p| p != path);
        if list.is_empty() {
            map.remove(summary);
        }
    }
}

fn is_nbpart_path(path: &str) -> bool {
    path.rsplit('/')
        .next()
        .map(|n| n.contains(".nbpart-"))
        .unwrap_or(false)
}

impl LedgerState {
    /// 构建落盘快照:合并 reclaimable / cleaning / active,确保崩溃后全部可被下次启动回收。
    pub(super) fn disk_snapshot(&self) -> HashMap<String, Vec<String>> {
        let mut merged: HashMap<String, Vec<String>> = HashMap::new();
        for source in [&self.reclaimable, &self.cleaning, &self.active] {
            for (summary, paths) in source {
                for p in paths {
                    push_unique(&mut merged, summary, p.clone());
                }
            }
        }
        merged
    }
}

/// 启动时读取上次进程留下的台账;旧进程残留条目全部归入 `reclaimable`。
pub(super) fn load_ledger(path: &Path) -> LedgerState {
    let reclaimable = std::fs::read_to_string(path)
        .ok()
        .and_then(|t| serde_json::from_str::<HashMap<String, Vec<String>>>(&t).ok())
        .unwrap_or_default();
    LedgerState {
        reclaimable,
        active: HashMap::new(),
        cleaning: HashMap::new(),
    }
}

/// 原子落盘:唯一临时文件写入后 rename 覆盖正式台账。只在阻塞线程池里调用。
fn write_ledger_atomic(
    path: &Path,
    ledger: &HashMap<String, Vec<String>>,
    seq: u64,
) -> Result<(), String> {
    let dir = path.parent().unwrap_or(path);
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("transfer-cleanup.json");
    let tmp = dir.join(format!("{file_name}.{}.{}.tmp", std::process::id(), seq));
    let body = serde_json::to_string(ledger).map_err(|e| e.to_string())?;
    let result = std::fs::write(&tmp, body)
        .and_then(|_| std::fs::rename(&tmp, path))
        .map_err(|e| e.to_string());
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

/// 仅当远端删除成功或服务端明确报告目标不存在(NoSuchFile)时返回 true;
/// 权限错误、断链、超时或其他不确定错误一律返回 false,保留台账待下次重试。
pub(super) async fn confirmed_removed_or_not_found(
    sftp: &russh_sftp::client::SftpSession,
    path: &str,
) -> bool {
    match sftp.remove_file(path).await {
        Ok(()) => true,
        Err(err) => {
            if classify_sftp_error(&err) == SftpErrKind::NotFound {
                return true;
            }
            matches!(probe_path(sftp, path).await, ProbeOutcome::NotFound)
        }
    }
}

impl TransferManager {
    /// 登记当前任务正在使用的活跃 .nbpart 文件(落盘保崩溃恢复,但内存标记为 active 防误删)。
    pub(super) async fn ledger_mark_active(&self, summary: &str, path: &str) -> Result<(), String> {
        {
            let mut ledger = self.ledger.lock().unwrap();
            remove_entry(&mut ledger.reclaimable, summary, path);
            push_unique(&mut ledger.active, summary, path.to_string());
        }
        self.persist_ledger().await
    }

    /// 活跃 .nbpart 已发布成功或已确认删除:移出活跃表并更新落盘。
    pub(super) async fn ledger_finish_active(
        &self,
        summary: &str,
        path: &str,
    ) -> Result<(), String> {
        {
            let mut ledger = self.ledger.lock().unwrap();
            remove_entry(&mut ledger.active, summary, path);
            remove_entry(&mut ledger.reclaimable, summary, path);
        }
        self.persist_ledger().await
    }

    /// 活跃 .nbpart 立即清理失败:降级为可回收遗留条目,保留在台账中待下次连接重试。
    pub(super) async fn ledger_demote_to_reclaimable(
        &self,
        summary: &str,
        path: &str,
    ) -> Result<(), String> {
        {
            let mut ledger = self.ledger.lock().unwrap();
            remove_entry(&mut ledger.active, summary, path);
            push_unique(&mut ledger.reclaimable, summary, path.to_string());
        }
        self.persist_ledger().await
    }

    #[cfg(test)]
    pub(super) async fn ledger_add(&self, summary: &str, path: &str) -> Result<(), String> {
        {
            let mut ledger = self.ledger.lock().unwrap();
            push_unique(&mut ledger.reclaimable, summary, path.to_string());
        }
        self.persist_ledger().await
    }

    #[cfg(test)]
    pub(super) async fn ledger_remove(&self, summary: &str, path: &str) -> Result<(), String> {
        {
            let mut ledger = self.ledger.lock().unwrap();
            remove_entry(&mut ledger.reclaimable, summary, path);
            remove_entry(&mut ledger.active, summary, path);
        }
        self.persist_ledger().await
    }

    /// 串行化落盘:在 `ledger_io` 闸内取短锁快照,再 spawn_blocking 原子写入。
    pub(super) async fn persist_ledger(&self) -> Result<(), String> {
        let _io = self.ledger_io.lock().await;
        let snapshot = { self.ledger.lock().unwrap().disk_snapshot() };
        let path = self.ledger_path.clone();
        let seq = self.ledger_seq.fetch_add(1, Ordering::SeqCst);
        let res = tokio::task::spawn_blocking(move || write_ledger_atomic(&path, &snapshot, seq))
            .await
            .map_err(|e| format!("台账落盘任务异常: {e}"))
            .and_then(|inner| inner);
        if let Err(ref e) = res {
            eprintln!(
                "[transfer] 清理台账持久化失败 ({}): {e}",
                self.ledger_path.display()
            );
        }
        res
    }

    /// 任务收尾:清理还挂在自己名下的临时文件;只移除确认删除或明确不存在的路径,
    /// 清理不掉的降级为可回收台账条目,下次连接同一主机时重试。绝不冒充"已清理"。
    pub(super) async fn cleanup_temps(&self, task: &Arc<Task>) {
        let temps = {
            let mut guard = task.temps.lock().unwrap();
            std::mem::take(&mut *guard)
        };
        if temps.is_empty() {
            return;
        }
        let mut removed = Vec::new();
        let mut stuck = Vec::new();
        if let Ok(df) = self
            .ssh
            .open_sftp_for_epoch(&task.dst.session_id, task.dst.epoch)
            .await
        {
            for p in &temps {
                if confirmed_removed_or_not_found(&df, p).await {
                    removed.push(p.clone());
                } else {
                    stuck.push(p.clone());
                }
            }
        } else {
            stuck = temps;
        }
        {
            let mut ledger = self.ledger.lock().unwrap();
            for p in &removed {
                remove_entry(&mut ledger.active, &task.dst.summary, p);
                remove_entry(&mut ledger.reclaimable, &task.dst.summary, p);
            }
            for p in &stuck {
                remove_entry(&mut ledger.active, &task.dst.summary, p);
                push_unique(&mut ledger.reclaimable, &task.dst.summary, p.clone());
            }
        }
        if let Err(e) = self.persist_ledger().await {
            task.append_error(format!("临时文件台账持久化失败: {e}"));
        }
        if !stuck.is_empty() {
            task.append_error(format!(
                "有 {} 个临时文件未能清理,将在下次连接时重试",
                stuck.len()
            ));
        }
    }

    /// 原子领取该主机当前可回收(reclaimable 且非 active/cleaning)的 .nbpart 条目。
    pub(super) fn claim_reclaimable(&self, summary: &str) -> Vec<String> {
        let mut ledger = self.ledger.lock().unwrap();
        let Some(entries) = ledger.reclaimable.remove(summary) else {
            return Vec::new();
        };
        let mut keep = Vec::new();
        let mut claimed = Vec::new();
        for p in entries {
            let is_active = ledger
                .active
                .get(summary)
                .is_some_and(|list| list.contains(&p));
            let is_cleaning = ledger
                .cleaning
                .get(summary)
                .is_some_and(|list| list.contains(&p));
            if !is_nbpart_path(&p) || is_active || is_cleaning {
                keep.push(p);
            } else {
                claimed.push(p);
            }
        }
        if !keep.is_empty() {
            ledger.reclaimable.insert(summary.to_string(), keep);
        }
        for p in &claimed {
            push_unique(&mut ledger.cleaning, summary, p.clone());
        }
        claimed
    }

    /// 按条目合并清理结果:释放 cleaning 标记,仅将删除失败的条目回填到 reclaimable,
    /// 完整保留清理期间并发新增到 reclaimable/active 的其他记录。
    pub(super) fn finish_cleanup_claim(
        &self,
        summary: &str,
        claimed: &[String],
        failed: &[String],
    ) {
        let mut ledger = self.ledger.lock().unwrap();
        for p in claimed {
            remove_entry(&mut ledger.cleaning, summary, p);
        }
        for p in failed {
            let is_active = ledger
                .active
                .get(summary)
                .is_some_and(|list| list.contains(p));
            if !is_active {
                push_unique(&mut ledger.reclaimable, summary, p.clone());
            }
        }
    }

    /// 针对已捕获的同一代端点 `(session_id, epoch, summary)` 清理可回收临时文件:
    /// 领取该主机台账后严格按 `open_sftp_for_epoch` 打开通道;若期间该 session_id
    /// 已断开或换绑到其他主机(代次变化),立刻把已领取项归还给原主机的 `reclaimable`,
    /// 绝不拿新主机的 NoSuchFile 误删旧主机遗留记录。
    pub(super) async fn cleanup_reclaimable_for_endpoint(
        &self,
        endpoint: &Endpoint,
    ) -> Result<CleanupOutcome, String> {
        let claimed = self.claim_reclaimable(&endpoint.summary);
        if claimed.is_empty() {
            return Ok(CleanupOutcome::default());
        }
        let sftp = match self
            .ssh
            .open_sftp_for_epoch(&endpoint.session_id, endpoint.epoch)
            .await
        {
            Ok(sftp) => sftp,
            Err(e) => {
                // 打开 SFTP 失败或会话已换代:全部退回可回收台账,保留期间新增条目
                self.finish_cleanup_claim(&endpoint.summary, &claimed, &claimed);
                return Err(e);
            }
        };
        let mut outcome = CleanupOutcome::default();
        for p in &claimed {
            if confirmed_removed_or_not_found(&sftp, p).await {
                outcome.removed.push(p.clone());
            } else {
                outcome.retained.push(p.clone());
            }
        }
        self.finish_cleanup_claim(&endpoint.summary, &claimed, &outcome.retained);
        self.persist_ledger().await?;
        Ok(outcome)
    }

    /// 执行一次针对指定会话的可回收临时文件清理,用于连接回调与单测直接验证。
    pub(super) async fn cleanup_reclaimable_for_session(
        &self,
        session_id: &str,
    ) -> Result<CleanupOutcome, String> {
        let Some(endpoint) = self.ssh.session_endpoint(session_id).await else {
            return Ok(CleanupOutcome::default());
        };
        self.cleanup_reclaimable_for_endpoint(&endpoint).await
    }

    /// 会话建立后调用:清理该主机上次任务遗留的可回收临时文件。
    /// 只领取 reclaimable 中匹配 .nbpart- 命名的路径,绝不触碰在途任务的活跃文件。
    pub fn on_session_connected(self: Arc<Self>, session_id: String) {
        tauri::async_runtime::spawn(async move {
            if let Err(err) = self.cleanup_reclaimable_for_session(&session_id).await {
                eprintln!("[transfer] 会话 {session_id} 遗留临时文件清理异常: {err}");
            }
        });
    }
}
