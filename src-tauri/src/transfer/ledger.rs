// 临时文件台账与清理:跨重启持久化「主机摘要 → 待清理 .nbpart-* 路径」。
//
// 并发模型:
// - `ledger_add` / `ledger_remove` 只在 std::sync::Mutex 内做内存改动(短锁);
// - 落盘在 `ledger_io` tokio::sync::Mutex 内取快照,并把序列化/写文件/rename
//   交给 `tokio::task::spawn_blocking`,不阻塞 Tokio worker 线程;
// - 每次落盘使用唯一临时文件名(pid + 单调 seq),避免 GLOBAL_CONCURRENCY=2 的
//   两个任务共用同一个 `.tmp` 相互覆盖或 ENOENT;rename 原子替换正式文件,
//   且快照在落盘闸内获取,后写者一定看到更新的内存状态,不会用旧快照覆盖新快照。

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::Arc;

use super::task::Task;
use super::TransferManager;

/// 启动时读取上次进程留下的台账;文件缺失/损坏按空台账处理。
pub(super) fn load_ledger(path: &Path) -> HashMap<String, Vec<String>> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|t| serde_json::from_str::<HashMap<String, Vec<String>>>(&t).ok())
        .unwrap_or_default()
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

impl TransferManager {
    pub(super) async fn ledger_add(&self, summary: &str, path: &str) {
        {
            let mut ledger = self.ledger.lock().unwrap();
            ledger
                .entry(summary.to_string())
                .or_default()
                .push(path.to_string());
        }
        self.persist_ledger().await;
    }

    pub(super) async fn ledger_remove(&self, summary: &str, path: &str) {
        {
            let mut ledger = self.ledger.lock().unwrap();
            if let Some(list) = ledger.get_mut(summary) {
                list.retain(|p| p != path);
                if list.is_empty() {
                    ledger.remove(summary);
                }
            }
        }
        self.persist_ledger().await;
    }

    /// 串行化落盘:在 `ledger_io` 闸内取短锁快照,再 spawn_blocking 原子写入。
    pub(super) async fn persist_ledger(&self) {
        let _io = self.ledger_io.lock().await;
        let snapshot = { self.ledger.lock().unwrap().clone() };
        let path = self.ledger_path.clone();
        let seq = self.ledger_seq.fetch_add(1, Ordering::SeqCst);
        let _ =
            tokio::task::spawn_blocking(move || write_ledger_atomic(&path, &snapshot, seq)).await;
    }

    /// 任务收尾:清理还挂在自己名下的临时文件;清理不掉的记入台账,
    /// 下次连接同一主机时重试。绝不冒充"已清理"。
    pub(super) async fn cleanup_temps(&self, task: &Arc<Task>) {
        let temps = task.temps.lock().unwrap().clone();
        task.temps.lock().unwrap().clear();
        if temps.is_empty() {
            return;
        }
        let mut stuck = Vec::new();
        if self.endpoints_valid(task).await {
            if let Ok(df) = self.ssh.open_sftp(&task.dst.session_id).await {
                for p in &temps {
                    if df.remove_file(p).await.is_err() && df.symlink_metadata(p).await.is_ok() {
                        stuck.push(p.clone());
                    }
                }
            } else {
                stuck = temps.clone();
            }
        } else {
            stuck = temps.clone();
        }
        for p in &stuck {
            self.ledger_add(&task.dst.summary, p).await;
        }
        for p in temps.iter().filter(|p| !stuck.contains(p)) {
            self.ledger_remove(&task.dst.summary, p).await;
        }
        if !stuck.is_empty() {
            let mut st = task.state.lock().unwrap();
            st.error = Some(format!(
                "有 {} 个临时文件未能清理,将在下次连接时重试",
                stuck.len()
            ));
        }
    }

    /// 会话建立后调用:清理该主机上次任务遗留的临时文件。
    /// 只处理台账登记、且仍匹配 .nbpart 命名的路径。
    pub fn on_session_connected(self: Arc<Self>, session_id: String) {
        let ssh = self.ssh.clone();
        tauri::async_runtime::spawn(async move {
            let Some(summary) = ssh.session_summary(&session_id).await else {
                return;
            };
            let paths = self
                .ledger
                .lock()
                .unwrap()
                .get(&summary)
                .cloned()
                .unwrap_or_default();
            if paths.is_empty() {
                return;
            }
            let Ok(sftp) = ssh.open_sftp(&session_id).await else {
                return;
            };
            let mut remaining = Vec::new();
            for p in paths {
                let name_ok = p
                    .rsplit('/')
                    .next()
                    .map(|n| n.contains(".nbpart-"))
                    .unwrap_or(false);
                if !name_ok {
                    remaining.push(p);
                    continue;
                }
                let gone =
                    sftp.remove_file(&p).await.is_ok() || sftp.symlink_metadata(&p).await.is_err();
                if !gone {
                    remaining.push(p);
                }
            }
            {
                let mut ledger = self.ledger.lock().unwrap();
                if remaining.is_empty() {
                    ledger.remove(&summary);
                } else {
                    ledger.insert(summary.clone(), remaining);
                }
            }
            self.persist_ledger().await;
        });
    }
}
