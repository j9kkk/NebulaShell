// 传输任务:跨主机复制(本机有界缓冲流式中继)、递归目录、冲突决策、
// 取消、.part 临时文件与安全发布、断连中断、遗留临时文件清理台账。
//
// 原单文件 transfer.rs 已按职责拆为 transfer/ 目录:
// - mod.rs     TransferManager 任务提交/取消/调度与公开门面(含 session_meta 兼容导出);
// - task.rs    Task / Counts / TaskState、状态跃迁、终态不可逆守卫与快照构建;
// - engine.rs  copy_top / copy_dir / copy_file、冲突决策与并发管道 stream_copy;
// - ledger.rs  残留 .nbpart-* 台账(短锁快照 + 唯一 tmp 文件名 + spawn_blocking 原子落盘)
//              与断连清理;
// - tests.rs   迁出的原内联单测 + 台账并发落盘与管道拷贝单测。
//
// 设计要点(见 multi-host-file-management-design.md):
// - 编排全在 Rust,文件字节不进 JS/IPC;源/目标各是一条 SFTP 通道。
// - 默认不覆盖:发布用 rename,目标已存在时回到冲突决策;覆盖也走
//   rename(OpenSSH 的 SSH_FXP_RENAME 是 POSIX 原子替换),服务端拒绝时
//   如实报错,绝不"先删旧文件再改名"。
// - 中间态写入目标目录下任务私有的 .nbpart-* 临时文件,失败/取消即清理;
//   清理不了的记入台账,下次连接同主机时再试(只删台账登记且仍匹配
//   .nbpart 命名的路径,绝不按后缀盲扫)。
// - 会话代次(epoch)校验:重连后旧任务不得悄悄挪到新连接上继续跑。
// - 并发:全局 2 个传输任务、每条连接同时只参与 1 个数据传输;锁按
//   sessionId 排序获取,防 A→B 与 B→A 死锁。

use crate::events::{emit_evt, EventSink};
pub use crate::session_meta::{host_summary_of, label_of, Endpoint};
use crate::ssh::SshService;
use russh_sftp::protocol::OpenFlags;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::Semaphore;

mod engine;
mod ledger;
mod task;
#[cfg(test)]
mod tests;

use ledger::load_ledger;
use task::Task;

const MAX_DEPTH: usize = 128;
const MAX_ENTRIES: usize = 100_000;
const GLOBAL_CONCURRENCY: usize = 2;
const RENAME_ATTEMPTS: usize = 1000;
/// 注册表里的终态任务上限:超出后先淘汰最早的终态任务(UI 自己留快照)
const MAX_RETAINED: usize = 100;

pub struct TransferManager {
    pub(super) ssh: Arc<SshService>,
    tasks: Mutex<Vec<Arc<Task>>>,
    schedule: Arc<Semaphore>,
    endpoint_sems: Mutex<HashMap<String, Arc<Semaphore>>>,
    ledger_path: PathBuf,
    /// 主机摘要 → 待清理的远端临时文件路径(跨重启持久化)
    ledger: Mutex<HashMap<String, Vec<String>>>,
    /// 台账落盘临时文件唯一序号(防并发写覆盖同一个 .tmp)
    ledger_seq: AtomicU64,
    /// 台账落盘串行闸:快照与 rename 在锁内推进,避免旧快照覆盖新快照
    ledger_io: tokio::sync::Mutex<()>,
}

pub(super) enum Kind {
    File,
    Dir,
    Symlink,
    Other,
}

/// 用 lstat 的权限位精确区分 REG/DIR/LNK/FIFO/CHR/BLK/SOCK。
/// 部分服务器不回传完整 st_mode(高 4 位为 0):此时退回 is_dir/is_symlink,
/// 其余按普通文件处理(与列目录口径一致,不能把可复制的文件误判成特殊文件)。
pub(super) fn classify(meta: &russh_sftp::protocol::FileAttributes) -> Kind {
    if meta.is_symlink() {
        return Kind::Symlink;
    }
    if meta.is_dir() {
        return Kind::Dir;
    }
    match meta.permissions.map(|p| (p >> 12) & 0xf) {
        Some(0x8) => Kind::File,
        Some(0x4) => Kind::Dir,
        Some(0xa) => Kind::Symlink,
        Some(0x1) | Some(0x2) | Some(0x5) | Some(0x6) | Some(0xc) => Kind::Other,
        _ => Kind::File,
    }
}

pub(super) fn join_remote(dir: &str, name: &str) -> String {
    format!("{}/{}", dir.trim_end_matches('/'), name)
}

pub(super) fn parent_of(path: &str) -> String {
    let t = path.trim_end_matches('/');
    match t.rfind('/') {
        Some(0) | None => "/".into(),
        Some(i) => t[..i].to_string(),
    }
}

pub(super) fn join_base(display: &str) -> String {
    // 目录冲突改名时按源条目自身的名字(不含路径)生成候选
    display.rsplit('/').next().unwrap_or(display).to_string()
}

/// 在 parent 下为 base 找一个不存在的名字:base → "base (1)" → "base (2)"…
/// 与上传自动重命名同规则(扩展名保留、点文件整体加后缀)。
pub(super) async fn free_name(
    sftp: &Arc<russh_sftp::client::SftpSession>,
    parent: &str,
    base: &str,
) -> Option<String> {
    for i in 0..RENAME_ATTEMPTS {
        let candidate = if i == 0 {
            base.to_string()
        } else {
            match base.rfind('.').filter(|i| *i > 0) {
                Some(dot) => format!("{} ({}){}", &base[..dot], i, &base[dot..]),
                None => format!("{} ({})", base, i),
            }
        };
        let full = format!("{parent}/{candidate}");
        if sftp.symlink_metadata(&full).await.is_err() {
            return Some(candidate);
        }
    }
    None
}

/// 在目标目录下以独占创建分配任务私有的 .part 临时文件
pub(super) async fn alloc_part(
    sftp: &Arc<russh_sftp::client::SftpSession>,
    dir: &str,
    name: &str,
    task_id: &str,
) -> Option<String> {
    let tag = &task_id[..8.min(task_id.len())];
    for i in 0..8 {
        let candidate = format!("{dir}/.{name}.nbpart-{tag}-{i}");
        let flags = OpenFlags::CREATE | OpenFlags::WRITE | OpenFlags::EXCLUDE;
        if let Ok(f) = sftp.open_with_flags(&candidate, flags).await {
            let _ = f.close().await;
            return Some(candidate);
        }
    }
    None
}

impl TransferManager {
    pub fn new(ssh: Arc<SshService>, ledger_dir: PathBuf) -> Self {
        let ledger_path = ledger_dir.join("transfer-cleanup.json");
        let ledger = load_ledger(&ledger_path);
        TransferManager {
            ssh,
            tasks: Mutex::new(Vec::new()),
            schedule: Arc::new(Semaphore::new(GLOBAL_CONCURRENCY)),
            endpoint_sems: Mutex::new(HashMap::new()),
            ledger_path,
            ledger: Mutex::new(ledger),
            ledger_seq: AtomicU64::new(0),
            ledger_io: tokio::sync::Mutex::new(()),
        }
    }

    fn endpoint_sem(&self, session_id: &str) -> Arc<Semaphore> {
        let mut map = self.endpoint_sems.lock().unwrap();
        map.entry(session_id.to_string())
            .or_insert_with(|| Arc::new(Semaphore::new(1)))
            .clone()
    }

    /// 提交跨主机复制任务。expected_src_epoch/expected_dst_epoch 由前端在
    /// 拖放/菜单点击时捕获:提交时连接已重连或换绑(代次变化)则拒绝,
    /// 防止"看着 A 拖的、落到重连后的 A′"。
    #[allow(clippy::too_many_arguments)]
    pub async fn submit_copy<R: tauri::Runtime + 'static>(
        self: &Arc<Self>,
        app: tauri::AppHandle<R>,
        src_session: &str,
        src_dir: &str,
        expected_src_epoch: Option<u64>,
        dst_session: &str,
        dst_dir: &str,
        expected_dst_epoch: Option<u64>,
        items: Vec<String>,
        batch_id: &str,
        auto_rename: bool,
    ) -> Result<Value, String> {
        if items.is_empty() {
            return Err("没有可复制的条目".into());
        }
        if !src_dir.starts_with('/') || !dst_dir.starts_with('/') || dst_dir.contains('\0') {
            return Err("复制源与目标必须是绝对目录".into());
        }
        for name in &items {
            if name.is_empty()
                || name == "."
                || name == ".."
                || name.contains('/')
                || name.contains('\\')
                || name.contains('\0')
            {
                return Err(format!("无效的条目名称: {name:?}"));
            }
        }
        let (src, dst) = tokio::join!(
            self.ssh.session_endpoint(src_session),
            self.ssh.session_endpoint(dst_session)
        );
        let src = src.ok_or("源会话不存在或已断开")?;
        let dst = dst.ok_or("目标会话不存在或已断开")?;
        if let Some(want) = expected_src_epoch {
            if want != src.epoch {
                return Err("源连接已变化,请重新操作".into());
            }
        }
        if let Some(want) = expected_dst_epoch {
            if want != dst.epoch {
                return Err("目标连接已变化,请重新操作".into());
            }
        }
        // 同连接自复制防护:同目录拒绝(「创建副本」场景除外,其冲突走
        // 自动重命名);目录复制进自身子树一律拒绝。
        // 规范化路径后按 '/' 边界比较,不用字符串前缀。
        if src.session_id == dst.session_id {
            let sftp = self.ssh.open_sftp(&src.session_id).await?;
            let cwd = sftp
                .canonicalize(src_dir)
                .await
                .map_err(|e| e.to_string())?;
            let target = sftp
                .canonicalize(dst_dir)
                .await
                .map_err(|e| e.to_string())?;
            let target = target.trim_end_matches('/');
            if !auto_rename && target == cwd.trim_end_matches('/') {
                return Err("源与目标目录相同;需要副本请用「创建副本」".into());
            }
            for name in &items {
                let src_root = format!("{}/{}", cwd.trim_end_matches('/'), name);
                if target == src_root || target.starts_with(&format!("{src_root}/")) {
                    return Err(format!("不能把 {name} 复制进它自己的子目录"));
                }
            }
        }
        let id = uuid::Uuid::new_v4().to_string();
        let emitter: EventSink = Arc::new(move |evt, payload| emit_evt(&app, evt, payload));
        let task = Arc::new(Task::new(
            id.clone(),
            batch_id.to_string(),
            src,
            dst,
            src_dir.to_string(),
            dst_dir.to_string(),
            items,
            auto_rename,
            emitter,
        ));
        {
            let mut tasks = self.tasks.lock().unwrap();
            tasks.push(task.clone());
            while tasks.len() > MAX_RETAINED {
                // 先淘汰最早的终态任务;全是活跃任务时按 FIFO 兜底
                if let Some(idx) = tasks.iter().position(|t| t.is_terminal()) {
                    tasks.remove(idx);
                } else {
                    tasks.remove(0);
                }
            }
        }
        task.emit_task();
        let manager = self.clone();
        tauri::async_runtime::spawn(async move {
            manager.run(task).await;
        });
        Ok(json!({ "taskId": id, "batchId": batch_id }))
    }

    pub fn cancel(&self, task_id: &str) -> Result<Value, String> {
        let task = self.find(task_id).ok_or("任务不存在")?;
        task.cancel.store(true, Ordering::SeqCst);
        // 冲突等待中以"取消剩余"结算,执行循环尽快退出
        if let Ok(mut slot) = task.conflict_slot.try_lock() {
            if let Some((_, sender)) = slot.take() {
                let _ = sender.send(json!({ "policy": "cancelRest" }));
            }
        }
        if !task.is_terminal() {
            task.set_stage("cancelling");
        }
        Ok(json!({ "ok": true }))
    }

    pub async fn resolve_conflict(
        &self,
        task_id: &str,
        conflict_id: &str,
        decision: Value,
    ) -> Result<Value, String> {
        let task = self.find(task_id).ok_or("任务不存在")?;
        let mut slot = task.conflict_slot.lock().await;
        match slot.take() {
            Some((pending_id, sender)) if pending_id == conflict_id => {
                let _ = sender.send(decision);
                Ok(json!({ "ok": true }))
            }
            other => {
                if other.is_some() {
                    *slot = other;
                }
                Err("冲突已失效或已被处理".into())
            }
        }
    }

    pub fn list(&self) -> Vec<Value> {
        self.tasks
            .lock()
            .unwrap()
            .iter()
            .map(|t| t.snapshot())
            .collect()
    }

    /// 未终态任务中涉及这些会话的任务列表 —— 关闭连接前的确认提示
    pub fn active_for_sessions(&self, session_ids: &[String]) -> Vec<Value> {
        self.tasks
            .lock()
            .unwrap()
            .iter()
            .filter(|t| {
                !t.is_terminal()
                    && (session_ids.contains(&t.src.session_id)
                        || session_ids.contains(&t.dst.session_id))
            })
            .map(|t| t.snapshot())
            .collect()
    }

    fn find(&self, task_id: &str) -> Option<Arc<Task>> {
        self.tasks
            .lock()
            .unwrap()
            .iter()
            .find(|t| t.id == task_id)
            .cloned()
    }

    async fn run(self: Arc<Self>, task: Arc<Task>) {
        let _global = self
            .schedule
            .clone()
            .acquire_owned()
            .await
            .expect("semaphore closed");
        // 每连接同时只跑 1 个数据传输;按 sessionId 排序获取防死锁。
        // 同端点复制(src/dst 同 sessionId)时,两个"端点信号量"是同一个
        // 容量 1 的许可 —— join! 里双 acquire,第一个 future 把唯一许可握在
        // 自己的输出里,第二个永远 Pending,任务会永久卡在排队中。
        // 同端点只 acquire 一次:本来只占这一条连接,一个许可同时覆盖两端。
        let same_endpoint = task.src.session_id == task.dst.session_id;
        let sems = [
            self.endpoint_sem(&task.src.session_id),
            self.endpoint_sem(&task.dst.session_id),
        ];
        let (first, second) = if task.src.session_id <= task.dst.session_id {
            (sems[0].clone(), sems[1].clone())
        } else {
            (sems[1].clone(), sems[0].clone())
        };
        let (permits, sf, df) = if same_endpoint {
            let (p, sf, df) = tokio::join!(
                first.acquire_owned(),
                self.ssh.open_sftp(&task.src.session_id),
                self.ssh.open_sftp(&task.dst.session_id)
            );
            (vec![p], sf, df)
        } else {
            let (a, b, sf, df) = tokio::join!(
                first.acquire_owned(),
                second.acquire_owned(),
                self.ssh.open_sftp(&task.src.session_id),
                self.ssh.open_sftp(&task.dst.session_id)
            );
            (vec![a, b], sf, df)
        };
        let _endpoint_permits = match permits.into_iter().collect::<Result<Vec<_>, _>>() {
            Ok(p) => p,
            Err(_) => return self.fail(&task, "传输调度失败".into()).await,
        };
        let (sf, df) = match (sf, df) {
            (Ok(s), Ok(d)) => (s, d),
            (Err(e), _) => return self.fail(&task, format!("源连接不可用: {e}")).await,
            (_, Err(e)) => return self.fail(&task, format!("目标连接不可用: {e}")).await,
        };
        if !self.endpoints_valid(&task).await {
            return self
                .interrupt(&task, "连接已断开或已重连,任务中断".into())
                .await;
        }
        task.set_stage("transferring");
        for name in task.items.clone() {
            if task.cancel.load(Ordering::SeqCst) {
                break;
            }
            let r = self
                .copy_top(
                    &task,
                    &sf,
                    &df,
                    &task.src_dir.clone(),
                    &task.dst_dir.clone(),
                    &name,
                    0,
                )
                .await;
            if let Err(e) = r {
                if e == "__cancelled__" {
                    break;
                }
                if e == "__interrupted__" {
                    return self
                        .interrupt(&task, "连接已断开或已重连,任务中断".into())
                        .await;
                }
                if e == "__truncated__" {
                    break;
                }
            }
        }
        self.finish(&task).await;
    }

    pub(super) async fn endpoints_valid(&self, task: &Arc<Task>) -> bool {
        let (a, b) = tokio::join!(
            self.ssh.session_epoch(&task.src.session_id),
            self.ssh.session_epoch(&task.dst.session_id)
        );
        a == Some(task.src.epoch) && b == Some(task.dst.epoch)
    }

    async fn fail(&self, task: &Arc<Task>, error: String) {
        self.cleanup_temps(task).await;
        task.settle("failed", Some(error));
    }

    async fn interrupt(&self, task: &Arc<Task>, msg: String) {
        self.cleanup_temps(task).await;
        task.settle("interrupted", Some(msg));
    }

    async fn finish(&self, task: &Arc<Task>) {
        self.cleanup_temps(task).await;
        let cancelled = task.cancel.load(Ordering::SeqCst);
        task.settle_final(cancelled);
    }
}
