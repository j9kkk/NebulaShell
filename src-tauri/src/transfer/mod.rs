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
use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use tokio::sync::{AcquireError, OwnedSemaphorePermit, Semaphore};

mod engine;
mod ledger;
mod task;
#[cfg(test)]
mod tests;

use ledger::{load_ledger, LedgerState};
use task::{FinalOutcome, StopReason, Task};

const MAX_DEPTH: usize = 128;
const MAX_ENTRIES: usize = 100_000;
const GLOBAL_CONCURRENCY: usize = 2;
const ENDPOINT_CONCURRENCY: usize = 1;
const ENDPOINT_SEM_SWEEP_INTERVAL: u64 = 64;
const ENDPOINT_MAP_SHRINK_THRESHOLD: usize = 64;
const RENAME_ATTEMPTS: usize = 1000;
/// 注册表里的终态历史上限:超出后按 FIFO 淘汰最早的终态任务,绝不淘汰活跃任务
const MAX_RETAINED: usize = 100;
/// 活跃(排队/传输中/待冲突/取消中)任务上限:满时在接收新任务前明确拒绝
const MAX_ACTIVE_TASKS: usize = 256;

#[derive(Default)]
struct TaskRegistry {
    active: Vec<Arc<Task>>,
    history: VecDeque<Arc<Task>>,
}

type EndpointSemMap = Arc<Mutex<HashMap<String, Weak<Semaphore>>>>;

/// 端点信号量的强引用租约:持有期间保证映射表中的 `Weak<Semaphore>` 可被同端点
/// 并发等待者升级复用;释放时先 drop 自身 `Arc<Semaphore>`,再在同一把锁下仅当
/// 对应表项 `strong_count() == 0` 时移除失效键,避免交接窗口误删活跃信号量。
pub(super) struct EndpointSem {
    sem: Option<Arc<Semaphore>>,
    session_id: String,
    table: EndpointSemMap,
}

/// 端点并发许可:按 Rust 字段声明顺序先释放 `_permit`(归还许可并释放其持有的
/// `Arc<Semaphore>`),再 drop `_guard` 回收已无强引用的表项。
pub(super) struct EndpointPermit {
    _permit: OwnedSemaphorePermit,
    _guard: EndpointSem,
}

impl EndpointSem {
    #[cfg(test)]
    pub(super) fn semaphore(&self) -> Arc<Semaphore> {
        Arc::clone(self.sem.as_ref().expect("EndpointSem active"))
    }

    pub(super) async fn acquire_owned(self) -> Result<EndpointPermit, AcquireError> {
        let sem = Arc::clone(self.sem.as_ref().expect("EndpointSem active"));
        let permit = sem.acquire_owned().await?;
        Ok(EndpointPermit {
            _permit: permit,
            _guard: self,
        })
    }
}

impl Drop for EndpointSem {
    fn drop(&mut self) {
        drop(self.sem.take());
        if let Ok(mut map) = self.table.lock() {
            if map
                .get(&self.session_id)
                .is_some_and(|w| w.strong_count() == 0)
            {
                map.remove(&self.session_id);
                TransferManager::maybe_shrink_endpoint_map(&mut map);
            }
        }
    }
}

impl EndpointPermit {
    #[cfg(test)]
    pub(super) fn semaphore(&self) -> &Arc<Semaphore> {
        self._permit.semaphore()
    }
}

pub struct TransferManager {
    pub(super) ssh: Arc<SshService>,
    tasks: Mutex<TaskRegistry>,
    max_active_tasks: usize,
    schedule: Arc<Semaphore>,
    endpoint_sems: EndpointSemMap,
    /// 端点信号量获取计数:周期性清扫可能残留的失效 Weak 项
    endpoint_sem_ops: AtomicU64,
    ledger_path: PathBuf,
    /// 主机摘要 → 活跃/清理中/可回收的远端临时文件路径(跨重启持久化)
    ledger: Mutex<LedgerState>,
    /// 台账落盘临时文件唯一序号(防并发写覆盖同一个 .tmp)
    ledger_seq: AtomicU64,
    /// 台账落盘串行闸:快照与 rename 在锁内推进,避免旧快照覆盖新快照
    ledger_io: tokio::sync::Mutex<()>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum SftpErrKind {
    NotFound,
    PermissionDenied,
    Disconnected,
    Other,
}

pub(super) fn classify_sftp_error(err: &russh_sftp::client::error::Error) -> SftpErrKind {
    use russh_sftp::client::error::Error as SftpError;
    use russh_sftp::protocol::StatusCode;
    match err {
        SftpError::Status(s) => match s.status_code {
            StatusCode::NoSuchFile => SftpErrKind::NotFound,
            StatusCode::PermissionDenied => SftpErrKind::PermissionDenied,
            StatusCode::NoConnection | StatusCode::ConnectionLost => SftpErrKind::Disconnected,
            _ => SftpErrKind::Other,
        },
        SftpError::Timeout | SftpError::IO(_) => SftpErrKind::Disconnected,
        other => {
            if crate::sftp::is_channel_dead_error(&other.to_string()) {
                SftpErrKind::Disconnected
            } else {
                SftpErrKind::Other
            }
        }
    }
}

pub(super) enum ProbeOutcome {
    Exists(russh_sftp::protocol::FileAttributes),
    NotFound,
    PermissionDenied(String),
    Disconnected(String),
    Other(String),
}

pub(super) async fn probe_path(sftp: &russh_sftp::client::SftpSession, path: &str) -> ProbeOutcome {
    match sftp.symlink_metadata(path).await {
        Ok(meta) => ProbeOutcome::Exists(meta),
        Err(err) => {
            let msg = err.to_string();
            match classify_sftp_error(&err) {
                SftpErrKind::NotFound => ProbeOutcome::NotFound,
                SftpErrKind::PermissionDenied => ProbeOutcome::PermissionDenied(msg),
                SftpErrKind::Disconnected => ProbeOutcome::Disconnected(msg),
                SftpErrKind::Other => ProbeOutcome::Other(msg),
            }
        }
    }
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

#[derive(Debug, PartialEq, Eq)]
pub(super) enum FreeNameOutcome {
    Found(String),
    Exhausted,
    PermissionDenied(String),
    Disconnected(String),
    Other(String),
}

/// 在 parent 下从 `*next_index` 起为 base 找一个明确不存在(NotFound)的名字:
/// base → "base (1)" → "base (2)"… 并推进游标避免重选时从 0 重复探测。
/// 权限拒绝、断链与其他探测错误直接回传,绝不把出错误判为不存在。
/// 与上传自动重命名同规则(扩展名保留、点文件整体加后缀)。
pub(super) async fn free_name(
    sftp: &Arc<russh_sftp::client::SftpSession>,
    parent: &str,
    base: &str,
    next_index: &mut usize,
) -> FreeNameOutcome {
    while *next_index < RENAME_ATTEMPTS {
        let i = *next_index;
        *next_index += 1;
        let candidate = crate::session_meta::numbered_name(base, i);
        let full = join_remote(parent, &candidate);
        match probe_path(sftp, &full).await {
            ProbeOutcome::NotFound => return FreeNameOutcome::Found(candidate),
            ProbeOutcome::Exists(_) => continue,
            ProbeOutcome::PermissionDenied(e) => return FreeNameOutcome::PermissionDenied(e),
            ProbeOutcome::Disconnected(e) => return FreeNameOutcome::Disconnected(e),
            ProbeOutcome::Other(e) => return FreeNameOutcome::Other(e),
        }
    }
    FreeNameOutcome::Exhausted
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
        let candidate = join_remote(dir, &format!(".{name}.nbpart-{tag}-{i}"));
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
        Self::new_with_limits(ssh, ledger_dir, MAX_ACTIVE_TASKS)
    }

    pub(super) fn new_with_limits(
        ssh: Arc<SshService>,
        ledger_dir: PathBuf,
        max_active_tasks: usize,
    ) -> Self {
        let ledger_path = ledger_dir.join("transfer-cleanup.json");
        let ledger = load_ledger(&ledger_path);
        TransferManager {
            ssh,
            tasks: Mutex::new(TaskRegistry::default()),
            max_active_tasks: max_active_tasks.max(1),
            schedule: Arc::new(Semaphore::new(GLOBAL_CONCURRENCY)),
            endpoint_sems: Arc::new(Mutex::new(HashMap::new())),
            endpoint_sem_ops: AtomicU64::new(0),
            ledger_path,
            ledger: Mutex::new(ledger),
            ledger_seq: AtomicU64::new(0),
            ledger_io: tokio::sync::Mutex::new(()),
        }
    }

    fn maybe_shrink_endpoint_map(map: &mut HashMap<String, Weak<Semaphore>>) {
        if map.capacity() > ENDPOINT_MAP_SHRINK_THRESHOLD && map.len() * 4 < map.capacity() {
            map.shrink_to(map.len().max(16));
        }
    }

    fn prune_endpoint_map(map: &mut HashMap<String, Weak<Semaphore>>) {
        map.retain(|_, w| w.strong_count() > 0);
        Self::maybe_shrink_endpoint_map(map);
    }

    pub(super) fn endpoint_sem(&self, session_id: &str) -> EndpointSem {
        let mut map = self.endpoint_sems.lock().unwrap();
        if self.endpoint_sem_ops.fetch_add(1, Ordering::Relaxed) % ENDPOINT_SEM_SWEEP_INTERVAL == 0
        {
            Self::prune_endpoint_map(&mut map);
        }
        let sem = match map.get(session_id).and_then(Weak::upgrade) {
            Some(existing) => existing,
            None => {
                let fresh = Arc::new(Semaphore::new(ENDPOINT_CONCURRENCY));
                map.insert(session_id.to_string(), Arc::downgrade(&fresh));
                fresh
            }
        };
        EndpointSem {
            sem: Some(sem),
            session_id: session_id.to_string(),
            table: Arc::clone(&self.endpoint_sems),
        }
    }

    pub(super) async fn acquire_endpoint_permits(
        &self,
        src_session: &str,
        dst_session: &str,
    ) -> Result<Vec<EndpointPermit>, AcquireError> {
        if src_session == dst_session {
            let sem = self.endpoint_sem(src_session);
            return Ok(vec![sem.acquire_owned().await?]);
        }
        let (first_id, second_id) = if src_session <= dst_session {
            (src_session, dst_session)
        } else {
            (dst_session, src_session)
        };
        let first_permit = self.endpoint_sem(first_id).acquire_owned().await?;
        let second_permit = self.endpoint_sem(second_id).acquire_owned().await?;
        Ok(vec![first_permit, second_permit])
    }

    #[cfg(test)]
    pub(super) fn endpoint_sem_count(&self) -> usize {
        self.endpoint_sems.lock().unwrap().len()
    }

    #[cfg(test)]
    pub(super) fn sweep_endpoint_sems(&self) {
        let mut map = self.endpoint_sems.lock().unwrap();
        Self::prune_endpoint_map(&mut map);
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
        if self.tasks.lock().unwrap().active.len() >= self.max_active_tasks {
            return Err(format!(
                "传输队列已满(最多 {} 个活跃任务),请等待或取消部分任务后重试",
                self.max_active_tasks
            ));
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
            let sftp = self
                .ssh
                .open_sftp_for_epoch(&src.session_id, src.epoch)
                .await
                .map_err(|e| {
                    if e.contains("换代") {
                        "源连接已变化,请重新操作".to_string()
                    } else {
                        e
                    }
                })?;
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
            let mut reg = self.tasks.lock().unwrap();
            if reg.active.len() >= self.max_active_tasks {
                return Err(format!(
                    "传输队列已满(最多 {} 个活跃任务),请等待或取消部分任务后重试",
                    self.max_active_tasks
                ));
            }
            reg.active.push(task.clone());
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
        task.request_cancel();
        // 冲突等待中以"取消剩余"结算,执行循环尽快退出
        {
            let mut slot = task.conflict_slot.lock().unwrap();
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
        if task.is_terminal() {
            return Err("冲突已失效或已被处理".into());
        }
        let mut slot = task.conflict_slot.lock().unwrap();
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
        let reg = self.tasks.lock().unwrap();
        reg.history
            .iter()
            .chain(reg.active.iter())
            .map(|t| t.snapshot())
            .collect()
    }

    /// 未终态任务中涉及这些会话的任务列表 —— 关闭连接前的确认提示
    pub fn active_for_sessions(&self, session_ids: &[String]) -> Vec<Value> {
        self.tasks
            .lock()
            .unwrap()
            .active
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
        let reg = self.tasks.lock().unwrap();
        reg.active
            .iter()
            .find(|t| t.id == task_id)
            .or_else(|| reg.history.iter().find(|t| t.id == task_id))
            .cloned()
    }

    fn archive_in_reg(reg: &mut TaskRegistry, task_id: &str) {
        if let Some(idx) = reg.active.iter().position(|t| t.id == task_id) {
            let done = reg.active.remove(idx);
            reg.history.push_back(done);
            while reg.history.len() > MAX_RETAINED {
                reg.history.pop_front();
            }
        }
    }

    #[cfg(test)]
    fn archive_task(&self, task: &Arc<Task>) {
        if !task.is_terminal() {
            return;
        }
        let mut reg = self.tasks.lock().unwrap();
        Self::archive_in_reg(&mut reg, &task.id);
    }

    fn settle_and_archive(&self, task: &Arc<Task>, settle: impl FnOnce() -> bool) {
        let changed = {
            let mut reg = self.tasks.lock().unwrap();
            let changed = settle();
            Self::archive_in_reg(&mut reg, &task.id);
            changed
        };
        if changed {
            task.emit_task();
        }
    }

    #[cfg(test)]
    pub(super) fn register_active_for_test(&self, task: Arc<Task>) -> Result<(), String> {
        let mut reg = self.tasks.lock().unwrap();
        if reg.active.len() >= self.max_active_tasks {
            return Err(format!(
                "传输队列已满(最多 {} 个活跃任务),请等待或取消部分任务后重试",
                self.max_active_tasks
            ));
        }
        reg.active.push(task);
        Ok(())
    }

    #[cfg(test)]
    pub(super) fn archive_for_test(&self, task: &Arc<Task>) {
        self.archive_task(task);
    }

    /// 只读脱敏诊断计数：返回当前未终结的活跃跨主机复制任务数（含等待冲突确认中的任务）。
    pub fn active_count(&self) -> usize {
        self.tasks
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .active
            .iter()
            .filter(|t| !t.is_terminal())
            .count()
    }

    #[cfg(test)]
    pub(crate) fn insert_dummy_active_task_for_test(
        &self,
        task_id: &str,
        src_dir: &str,
        dst_dir: &str,
    ) {
        let endpoint = |sid: &str| crate::session_meta::Endpoint {
            session_id: sid.to_string(),
            epoch: 1,
            label: "secret-relay-host".to_string(),
            summary: "root@secret-relay-host:22".to_string(),
        };
        let task = Arc::new(Task::new(
            task_id.to_string(),
            "batch-dummy".to_string(),
            endpoint("sess-src-secret"),
            endpoint("sess-dst-secret"),
            src_dir.to_string(),
            dst_dir.to_string(),
            vec!["secret-file.pem".to_string()],
            false,
            Arc::new(|_, _| {}),
        ));
        let mut reg = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
        reg.active.push(task);
    }

    #[cfg(test)]
    pub(crate) fn clear_active_for_test(&self) {
        self.tasks
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .active
            .clear();
    }

    #[cfg(test)]
    pub(super) fn registry_counts(&self) -> (usize, usize) {
        let reg = self.tasks.lock().unwrap();
        (reg.active.len(), reg.history.len())
    }

    #[cfg(test)]
    pub(super) fn schedule_available_permits(&self) -> usize {
        self.schedule.available_permits()
    }

    async fn run(self: Arc<Self>, task: Arc<Task>) {
        if task.cancelled() {
            return self.finish(&task, FinalOutcome::Cancelled).await;
        }
        let global_permit = tokio::select! {
            biased;
            _ = task.wait_cancelled() => {
                return self.finish(&task, FinalOutcome::Cancelled).await;
            }
            permit = self.schedule.clone().acquire_owned() => {
                permit.expect("semaphore closed")
            }
        };
        if task.cancelled() {
            drop(global_permit);
            return self.finish(&task, FinalOutcome::Cancelled).await;
        }
        // 每连接同时只跑 1 个数据传输;按 sessionId 排序顺序获取防死锁。
        // 同端点复制(src/dst 同 sessionId)只 acquire 一次,避免同一容量 1 信号量自锁。
        let endpoint_permits = tokio::select! {
            biased;
            _ = task.wait_cancelled() => {
                drop(global_permit);
                return self.finish(&task, FinalOutcome::Cancelled).await;
            }
            permits = self.acquire_endpoint_permits(&task.src.session_id, &task.dst.session_id) => {
                match permits {
                    Ok(p) => p,
                    Err(_) => {
                        drop(global_permit);
                        return self.fail(&task, "传输调度失败".into()).await;
                    }
                }
            }
        };
        if task.cancelled() {
            drop(endpoint_permits);
            drop(global_permit);
            return self.finish(&task, FinalOutcome::Cancelled).await;
        }
        // 已拿到调度许可并进入 SFTP 协商:禁止用 select! 丢弃 open_sftp_for_epoch future,
        // 否则其内部 UnpublishedSftp 析构会强杀整条 SSH 传输、连带断开终端会话。
        // 改在协商前后与源/目标之间及时检查取消,既不伤终端又不开启多余协商。
        let sf = match self
            .ssh
            .open_sftp_for_epoch(&task.src.session_id, task.src.epoch)
            .await
        {
            Ok(s) => s,
            Err(e) => {
                drop(endpoint_permits);
                drop(global_permit);
                if task.cancelled() {
                    return self.finish(&task, FinalOutcome::Cancelled).await;
                }
                if !self.endpoints_valid(&task).await {
                    return self
                        .interrupt(&task, "连接已断开或已重连,任务中断".into())
                        .await;
                }
                return self.fail(&task, format!("源连接不可用: {e}")).await;
            }
        };
        if task.cancelled() {
            drop(endpoint_permits);
            drop(global_permit);
            return self.finish(&task, FinalOutcome::Cancelled).await;
        }
        let df = if task.dst.session_id == task.src.session_id && task.dst.epoch == task.src.epoch {
            sf.clone()
        } else {
            match self
                .ssh
                .open_sftp_for_epoch(&task.dst.session_id, task.dst.epoch)
                .await
            {
                Ok(d) => d,
                Err(e) => {
                    drop(endpoint_permits);
                    drop(global_permit);
                    if task.cancelled() {
                        return self.finish(&task, FinalOutcome::Cancelled).await;
                    }
                    if !self.endpoints_valid(&task).await {
                        return self
                            .interrupt(&task, "连接已断开或已重连,任务中断".into())
                            .await;
                    }
                    return self.fail(&task, format!("目标连接不可用: {e}")).await;
                }
            }
        };
        if task.cancelled() {
            drop(endpoint_permits);
            drop(global_permit);
            return self.finish(&task, FinalOutcome::Cancelled).await;
        }
        if !self.endpoints_valid(&task).await {
            drop(endpoint_permits);
            drop(global_permit);
            return self
                .interrupt(&task, "连接已断开或已重连,任务中断".into())
                .await;
        }
        if task.cancelled() {
            drop(endpoint_permits);
            drop(global_permit);
            return self.finish(&task, FinalOutcome::Cancelled).await;
        }
        task.set_stage("transferring");
        let mut outcome = FinalOutcome::Completed;
        for name in task.items.clone() {
            if task.cancelled() {
                outcome = FinalOutcome::Cancelled;
                break;
            }
            match self
                .copy_top(
                    &task,
                    &sf,
                    &df,
                    &task.src_dir.clone(),
                    &task.dst_dir.clone(),
                    &name,
                    0,
                )
                .await
            {
                Ok(()) => {}
                Err(StopReason::Cancelled) => {
                    outcome = FinalOutcome::Cancelled;
                    break;
                }
                Err(StopReason::Interrupted(msg)) => {
                    return self
                        .interrupt_with_permits(
                            &task,
                            msg,
                            Some(global_permit),
                            Some(endpoint_permits),
                        )
                        .await;
                }
                Err(StopReason::Truncated) => {
                    outcome = FinalOutcome::Truncated;
                    break;
                }
            }
        }
        if outcome == FinalOutcome::Completed && task.cancelled() {
            outcome = FinalOutcome::Cancelled;
        }
        self.finish_with_permits(&task, outcome, Some(global_permit), Some(endpoint_permits))
            .await;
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
        self.settle_and_archive(task, || task.settle_state("failed", Some(error)));
    }

    async fn interrupt_with_permits(
        &self,
        task: &Arc<Task>,
        msg: String,
        global: Option<OwnedSemaphorePermit>,
        endpoints: Option<Vec<EndpointPermit>>,
    ) {
        self.cleanup_temps(task).await;
        drop(endpoints);
        drop(global);
        self.settle_and_archive(task, || task.settle_state("interrupted", Some(msg)));
    }

    async fn interrupt(&self, task: &Arc<Task>, msg: String) {
        self.interrupt_with_permits(task, msg, None, None).await;
    }

    async fn finish_with_permits(
        &self,
        task: &Arc<Task>,
        outcome: FinalOutcome,
        global: Option<OwnedSemaphorePermit>,
        endpoints: Option<Vec<EndpointPermit>>,
    ) {
        self.cleanup_temps(task).await;
        drop(endpoints);
        drop(global);
        self.settle_and_archive(task, || task.settle_final_state(outcome));
    }

    async fn finish(&self, task: &Arc<Task>, outcome: FinalOutcome) {
        self.finish_with_permits(task, outcome, None, None).await;
    }
}
