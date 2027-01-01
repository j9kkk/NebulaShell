// 原 transfer.rs 内联单测迁出 + 台账并发落盘、并发管道拷贝与终态守卫单测。

use super::engine::{stream_pipe, StreamError};
use super::task::{is_terminal_stage, FinalOutcome, Task};
use super::{
    classify, classify_sftp_error, free_name, join_base, join_remote, parent_of, FreeNameOutcome,
    Kind, SftpErrKind, TransferManager, ENDPOINT_SEM_SWEEP_INTERVAL, GLOBAL_CONCURRENCY,
};
use crate::config::Store;
use crate::ssh::SshService;
use russh::server::{Auth, Msg as ServerMsg, Session as ServerSession};
use russh::{Channel as ServerChannel, ChannelId};
use russh_sftp::protocol::{
    Attrs, Data, File, FileAttributes, FileMode, Handle, Name, OpenFlags, Packet, Status,
    StatusCode,
};
use russh_sftp::server::{Handler as SftpHandler, StatusReply};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::future::Future;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::sync::Notify;

fn attrs(perms: Option<u32>) -> FileAttributes {
    let mut m = FileAttributes::default();
    m.permissions = perms;
    m
}

fn test_manager(root: &Path) -> Arc<TransferManager> {
    let store = Arc::new(Store::load_plain(root.join("store")));
    let ssh = Arc::new(SshService::new(store, Default::default()));
    Arc::new(TransferManager::new(ssh, root.join("ledger")))
}

#[test]
fn classify_uses_mode_type_bits_and_falls_back_safely() {
    // 完整 st_mode:REG/DIR/LNK/特殊文件
    assert!(matches!(classify(&attrs(Some(0o100_644))), Kind::File));
    assert!(matches!(classify(&attrs(Some(0o040_755))), Kind::Dir));
    assert!(matches!(classify(&attrs(Some(0o120_777))), Kind::Symlink));
    assert!(matches!(classify(&attrs(Some(0o010_644))), Kind::Other));
    assert!(matches!(classify(&attrs(Some(0o020_600))), Kind::Other));
    // 无类型位(部分服务器只回权限位):按普通文件兜底,可复制
    assert!(matches!(classify(&attrs(Some(0o644))), Kind::File));
    assert!(matches!(classify(&attrs(None)), Kind::File));
}

#[test]
fn remote_path_helpers_use_server_semantics() {
    assert_eq!(parent_of("/a/b"), "/a");
    assert_eq!(parent_of("/a"), "/");
    assert_eq!(parent_of("/"), "/");
    assert_eq!(join_remote("/a", "b"), "/a/b");
    assert_eq!(join_remote("/a/", "b"), "/a/b");
    assert_eq!(join_base("assets/sub"), "sub");
    assert_eq!(join_base("assets"), "assets");
}

#[test]
fn terminal_stages_cannot_be_regressed() {
    for stage in [
        "done",
        "done-partial",
        "partial",
        "failed",
        "cancelled",
        "interrupted",
    ] {
        assert!(is_terminal_stage(stage));
    }
    for stage in ["queued", "transferring", "waiting", "cancelling"] {
        assert!(!is_terminal_stage(stage));
    }
    // 终态不可逆守卫:落定终态后 set_stage/settle 都不再改写
    let task = Task::for_test("terminal-guard");
    task.set_stage("transferring");
    assert!(task.settle("failed", Some("boom".into())));
    task.set_stage("transferring");
    assert!(!task.settle("done", None));
    task.settle_final(FinalOutcome::Cancelled);
    assert_eq!(task.stage(), "failed");
    assert_eq!(task.state.lock().unwrap().error.as_deref(), Some("boom"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_ledger_writes_are_atomic_without_tmp_race() {
    let root = std::env::temp_dir().join(format!(
        "nb-transfer-ledger-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&root).unwrap();
    let manager = test_manager(&root);
    // 模拟 GLOBAL_CONCURRENCY=2 的两个任务并发登记/撤销各自 .nbpart 临时文件
    let mut workers = Vec::new();
    for worker in 0..2 {
        let manager = manager.clone();
        workers.push(tokio::spawn(async move {
            let summary = format!("root@host-{worker}:22");
            for i in 0..48 {
                let path = format!("/data/.f-{worker}-{i}.nbpart-{worker}0abcdef-0");
                manager.ledger_add(&summary, &path).await.unwrap();
                if i % 2 == 1 {
                    manager.ledger_remove(&summary, &path).await.unwrap();
                }
            }
        }));
    }
    for w in workers {
        w.await.unwrap();
    }
    let ledger_dir = root.join("ledger");
    let body = std::fs::read_to_string(ledger_dir.join("transfer-cleanup.json")).unwrap();
    let on_disk: HashMap<String, Vec<String>> = serde_json::from_str(&body).unwrap();
    let in_memory = manager.ledger.lock().unwrap().disk_snapshot();
    assert_eq!(
        on_disk, in_memory,
        "落盘台账与内存台账不一致(疑似旧快照覆盖)"
    );
    for worker in 0..2 {
        let summary = format!("root@host-{worker}:22");
        let expected: Vec<String> = (0..48)
            .filter(|i| i % 2 == 0)
            .map(|i| format!("/data/.f-{worker}-{i}.nbpart-{worker}0abcdef-0"))
            .collect();
        assert_eq!(
            on_disk.get(&summary),
            Some(&expected),
            "worker {worker} 台账不完整"
        );
    }
    let leftovers: Vec<String> = std::fs::read_dir(&ledger_dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().to_string())
        .filter(|n| n.ends_with(".tmp"))
        .collect();
    assert!(leftovers.is_empty(), "残留临时文件: {leftovers:?}");
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn stream_pipe_copies_large_stream_byte_for_byte() {
    let task = Arc::new(Task::for_test("pipe-bytes"));
    let data: Vec<u8> = (0..1_500_000u32)
        .map(|i| (i.wrapping_mul(31) ^ (i >> 8)) as u8)
        .collect();
    let mut out: Vec<u8> = Vec::new();
    let res = tokio::time::timeout(
        Duration::from_secs(10),
        stream_pipe(data.as_slice(), &mut out, Some(data.len() as u64), &task),
    )
    .await
    .expect("stream_pipe 拷贝超时(疑似管道背压死锁)");
    assert_eq!(res, Ok(()));
    assert_eq!(out.len(), data.len());
    assert_eq!(out, data, "大流字节必须 100% 一致");
    assert_eq!(task.state.lock().unwrap().bytes, data.len() as u64);
}

#[tokio::test]
async fn stream_pipe_cancels_mid_stream_without_deadlock() {
    let task = Arc::new(Task::for_test("pipe-cancel"));
    // 慢源:每 64KB 间隔 5ms,确保拷贝中途触发取消
    let (mut feeder, reader) = tokio::io::duplex(128 * 1024);
    let feed_task = tokio::spawn(async move {
        let chunk = vec![7u8; 64 * 1024];
        for _ in 0..256 {
            if feeder.write_all(&chunk).await.is_err() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    });
    let flag = task.clone();
    let cancel_task = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(40)).await;
        flag.cancel.store(true, Ordering::SeqCst);
    });
    let mut out: Vec<u8> = Vec::new();
    let res = tokio::time::timeout(
        Duration::from_secs(5),
        stream_pipe(reader, &mut out, Some(16 * 1024 * 1024), &task),
    )
    .await
    .expect("取消后 stream_pipe 未及时退出(疑似管道死锁)");
    assert_eq!(res, Err(StreamError::Cancelled));
    assert!(out.len() < 16 * 1024 * 1024, "取消后不应写完整个流");
    assert_eq!(task.state.lock().unwrap().bytes, out.len() as u64);
    cancel_task.abort();
    feed_task.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn endpoint_sem_shares_instance_and_enforces_concurrency_cap() {
    let root = std::env::temp_dir().join(format!(
        "nb-transfer-sem-share-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&root).unwrap();
    let manager = test_manager(&root);

    // 并发等待者必须复用同一个 Arc<Semaphore> 实例且表项只有 1 条
    let lease_a = manager.endpoint_sem("sess-shared");
    let lease_b = manager.endpoint_sem("sess-shared");
    let sem_a = lease_a.semaphore();
    let sem_b = lease_b.semaphore();
    assert!(
        Arc::ptr_eq(&sem_a, &sem_b),
        "同一端点的并发租约必须共用同一 Semaphore 实例"
    );
    assert_eq!(manager.endpoint_sem_count(), 1);
    drop(sem_a);
    drop(sem_b);

    let entered = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let second_acquired = Arc::new(Notify::new());
    let second_release = Arc::new(Notify::new());

    let permit_a = lease_a.acquire_owned().await.unwrap();
    let permit_a_sem = Arc::clone(permit_a.semaphore());

    let waiter_entered = entered.clone();
    let waiter_acquired = second_acquired.clone();
    let waiter_release = second_release.clone();
    let expected_sem = Arc::clone(&permit_a_sem);
    let waiter = tokio::spawn(async move {
        waiter_entered.notify_one();
        let permit_b = lease_b.acquire_owned().await.unwrap();
        assert!(
            Arc::ptr_eq(&expected_sem, permit_b.semaphore()),
            "前后任务应共用同一 Semaphore"
        );
        // 释放测试侧额外克隆的 Arc,确保 permit_b 是最后的强引用持有者
        drop(expected_sem);
        waiter_acquired.notify_one();
        waiter_release.notified().await;
        drop(permit_b);
    });

    entered.notified().await;
    // permit_a 尚未释放时,waiter 必须被每端点并发上限 1 阻塞
    assert!(
        tokio::time::timeout(Duration::from_millis(60), second_acquired.notified())
            .await
            .is_err(),
        "持锁期间同端点第二个任务不应获取许可"
    );

    drop(permit_a_sem);
    drop(permit_a);
    tokio::time::timeout(Duration::from_secs(2), second_acquired.notified())
        .await
        .expect("释放许可后等待者应立即推进");
    assert_eq!(manager.endpoint_sem_count(), 1);
    second_release.notify_one();
    tokio::time::timeout(Duration::from_secs(2), waiter)
        .await
        .expect("等待者释放许可后应结束")
        .unwrap();
    // 所有强引用释放后表项应立即回落到 0
    assert_eq!(manager.endpoint_sem_count(), 0);

    // 高并发波次下验证同端点严格串行(最大并发 = 1)
    let active = Arc::new(AtomicUsize::new(0));
    let peak = Arc::new(AtomicUsize::new(0));
    let mut handles = Vec::new();
    for _ in 0..16 {
        let mgr = manager.clone();
        let active = active.clone();
        let peak = peak.clone();
        let rel = release.clone();
        handles.push(tokio::spawn(async move {
            let _permits = mgr
                .acquire_endpoint_permits("sess-cap", "sess-cap")
                .await
                .unwrap();
            let now = active.fetch_add(1, Ordering::SeqCst) + 1;
            peak.fetch_max(now, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(2)).await;
            active.fetch_sub(1, Ordering::SeqCst);
            rel.notify_one();
        }));
    }
    for h in handles {
        h.await.unwrap();
    }
    assert_eq!(peak.load(Ordering::SeqCst), 1, "单端点并发峰值必须为 1");
    assert_eq!(manager.endpoint_sem_count(), 0);

    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn endpoint_sem_reuses_same_semaphore_across_overlapping_handoff() {
    let root = std::env::temp_dir().join(format!(
        "nb-transfer-sem-handoff-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&root).unwrap();
    let manager = test_manager(&root);

    // 交接窗口验证:Task 1 持锁,Task 2 排队,Task 1 释放时不得删掉仍被 Task 2 持有的表项;
    // Task 3 随后到达必须升级复用同一 Semaphore,不能新建第二个信号量破坏互斥。
    let p1 = manager
        .endpoint_sem("sess-handoff")
        .acquire_owned()
        .await
        .unwrap();
    let sem1 = Arc::clone(p1.semaphore());

    let t2_got_permit = Arc::new(Notify::new());
    let t2_release = Arc::new(Notify::new());
    let t2_got_clone = t2_got_permit.clone();
    let t2_rel_clone = t2_release.clone();
    let mgr2 = manager.clone();
    let lease2 = mgr2.endpoint_sem("sess-handoff");
    assert!(Arc::ptr_eq(&sem1, &lease2.semaphore()));
    let expected_sem2 = Arc::clone(&sem1);
    let t2 = tokio::spawn(async move {
        let p2 = lease2.acquire_owned().await.unwrap();
        assert!(Arc::ptr_eq(&expected_sem2, p2.semaphore()));
        drop(expected_sem2);
        t2_got_clone.notify_one();
        t2_rel_clone.notified().await;
        drop(p2);
    });

    // 释放 Task 1,Task 2 接棒
    drop(p1);
    tokio::time::timeout(Duration::from_secs(2), t2_got_permit.notified())
        .await
        .expect("Task 2 应接棒获取许可");
    assert_eq!(manager.endpoint_sem_count(), 1);

    // Task 3 在 Task 2 持锁期间到达:必须拿到与 Task 1/2 相同的 Semaphore 并被阻塞
    let lease3 = manager.endpoint_sem("sess-handoff");
    assert!(
        Arc::ptr_eq(&sem1, &lease3.semaphore()),
        "交接后新到达的任务必须复用活跃 Semaphore"
    );
    let t3_got_permit = Arc::new(Notify::new());
    let t3_got_clone = t3_got_permit.clone();
    let expected_sem3 = Arc::clone(&sem1);
    // 释放主线程侧额外克隆的 sem1,避免遮蔽最后一次 EndpointPermit::drop 的自动清理
    drop(sem1);
    let t3 = tokio::spawn(async move {
        let p3 = lease3.acquire_owned().await.unwrap();
        assert!(Arc::ptr_eq(&expected_sem3, p3.semaphore()));
        drop(expected_sem3);
        t3_got_clone.notify_one();
        drop(p3);
    });

    assert!(
        tokio::time::timeout(Duration::from_millis(60), t3_got_permit.notified())
            .await
            .is_err(),
        "Task 2 持锁期间 Task 3 不得并发进入"
    );

    t2_release.notify_one();
    let (r2, r3) = tokio::join!(t2, t3);
    r2.unwrap();
    r3.unwrap();
    assert_eq!(manager.endpoint_sem_count(), 0);

    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn endpoint_sem_table_reclaims_entries_after_many_distinct_endpoints() {
    let root = std::env::temp_dir().join(format!(
        "nb-transfer-sem-reclaim-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&root).unwrap();
    let manager = test_manager(&root);

    // 1) 批量跨大量不同端点(含异端点与同端点)执行并释放
    let mut wave = Vec::new();
    for i in 0..250usize {
        let mgr = manager.clone();
        wave.push(tokio::spawn(async move {
            let src = format!("sess-src-{i}");
            let dst = format!("sess-dst-{i}");
            let _permits = mgr.acquire_endpoint_permits(&src, &dst).await.unwrap();
            tokio::task::yield_now().await;
        }));
    }
    for h in wave {
        h.await.unwrap();
    }
    assert_eq!(
        manager.endpoint_sem_count(),
        0,
        "250 对不同端点任务结束后表规模应回落到 0"
    );

    // 2) A->B 与 B->A 反向并发不死锁且结束后表归零
    let active = Arc::new(AtomicUsize::new(0));
    let peak = Arc::new(AtomicUsize::new(0));
    let mut cross = Vec::new();
    for i in 0..12 {
        let mgr = manager.clone();
        let active = active.clone();
        let peak = peak.clone();
        cross.push(tokio::spawn(async move {
            let (s, d) = if i % 2 == 0 {
                ("sess-alpha", "sess-beta")
            } else {
                ("sess-beta", "sess-alpha")
            };
            let _permits = mgr.acquire_endpoint_permits(s, d).await.unwrap();
            let now = active.fetch_add(1, Ordering::SeqCst) + 1;
            peak.fetch_max(now, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(2)).await;
            active.fetch_sub(1, Ordering::SeqCst);
        }));
    }
    for h in cross {
        tokio::time::timeout(Duration::from_secs(5), h)
            .await
            .expect("反向跨端点任务不应死锁")
            .unwrap();
    }
    assert_eq!(peak.load(Ordering::SeqCst), 1);
    assert_eq!(manager.endpoint_sem_count(), 0);

    // 3) 排队中的等待者被取消时正确清理,不影响持锁者且最终回落到 0
    let holder = manager
        .acquire_endpoint_permits("sess-cancel", "sess-cancel")
        .await
        .unwrap();
    let waiter_started = Arc::new(Notify::new());
    let ws = waiter_started.clone();
    let mgr_c = manager.clone();
    let cancelled = tokio::spawn(async move {
        ws.notify_one();
        let _p = mgr_c
            .acquire_endpoint_permits("sess-cancel", "sess-cancel")
            .await;
    });
    waiter_started.notified().await;
    tokio::time::sleep(Duration::from_millis(20)).await;
    cancelled.abort();
    let _ = cancelled.await;
    assert_eq!(manager.endpoint_sem_count(), 1);
    drop(holder);
    assert_eq!(manager.endpoint_sem_count(), 0);

    // 4) 若外部意外延迟持有原始 Arc<Semaphore> 导致残留死 Weak,周期清扫与显式清扫都能回收
    let mut leaked_arcs = Vec::new();
    for i in 0..80usize {
        let lease = manager.endpoint_sem(&format!("sess-stray-{i}"));
        leaked_arcs.push(lease.semaphore());
        // lease 先于 raw Arc 释放,模拟 Drop 时 strong_count > 0 留下的条目
        drop(lease);
    }
    assert_eq!(manager.endpoint_sem_count(), 80);
    // 现在释放所有 raw Arc,此时 80 条全部成为失效 Weak
    drop(leaked_arcs);
    assert_eq!(manager.endpoint_sem_count(), 80);

    // 触发周期性清扫(最多 ENDPOINT_SEM_SWEEP_INTERVAL 次调用内必然触发一次 prune)
    for i in 0..ENDPOINT_SEM_SWEEP_INTERVAL {
        let _lease = manager.endpoint_sem(&format!("sess-trigger-{i}"));
    }
    assert_eq!(
        manager.endpoint_sem_count(),
        0,
        "周期清扫应清除所有残留的失效 Weak 条目"
    );

    // 再验证显式 sweep_endpoint_sems 也能立即清零
    let lease = manager.endpoint_sem("sess-explicit-sweep");
    let raw = lease.semaphore();
    drop(lease);
    drop(raw);
    assert_eq!(manager.endpoint_sem_count(), 1);
    manager.sweep_endpoint_sems();
    assert_eq!(manager.endpoint_sem_count(), 0);

    let _ = std::fs::remove_dir_all(&root);
}

// ───────────────────────── 进程内内存 SFTP 夹具(覆盖 03/05/06/07/08/09) ─────────────────────────

#[derive(Clone)]
enum MemNode {
    File(Vec<u8>),
    Dir,
    Symlink,
}

#[derive(Default)]
struct MemFsState {
    nodes: BTreeMap<String, MemNode>,
    /// 首次 RENAME 到指定目标路径时自动注入另一写入者的文件内容(模拟 03 发布竞争)
    race_file_on_rename: HashMap<String, Vec<u8>>,
    /// 首次 MKDIR 到指定目标路径时自动注入已存在目录(模拟 05 目录改名竞争)
    race_dir_on_mkdir: HashSet<String>,
    deny_lstat: HashSet<String>,
    disconnect_lstat: HashSet<String>,
    deny_mkdir: HashSet<String>,
    deny_remove: HashSet<String>,
    deny_remove_nbpart: bool,
    deny_rename: HashSet<String>,
    advertise_hardlink: bool,
    /// 模拟远端文件读到指定偏移即提前返回 EOF(lstat 仍报告原始总长度)
    truncate_read: HashMap<String, usize>,
    /// 模拟远端 lstat 不返回 size(None)
    omit_size: HashSet<String>,
    /// 可选 SFTP 握手门闸:服务端首次准备写回 SSH_FXP_VERSION 时触发 entered 并阻塞到 release
    sftp_handshake_gate: Option<(Arc<Notify>, Arc<Notify>)>,
    read_delay: Duration,
    lstat_calls: Vec<String>,
    remove_calls: Vec<String>,
    rename_calls: Vec<(String, String)>,
    posix_rename_calls: Vec<(String, String)>,
    hardlink_calls: Vec<(String, String)>,
    mkdir_calls: Vec<String>,
    sftp_subsystem_opens: usize,
}

impl MemFsState {
    fn new_with_home() -> Self {
        let mut st = Self::default();
        st.nodes.insert("/".into(), MemNode::Dir);
        st.nodes.insert("/home".into(), MemNode::Dir);
        st.nodes.insert("/home/user".into(), MemNode::Dir);
        st
    }
}

fn norm_mem_path(p: &str) -> String {
    let trimmed = p.trim_end_matches('/');
    if trimmed.is_empty() {
        "/".into()
    } else {
        trimmed.to_string()
    }
}

fn mem_attrs(node: &MemNode) -> FileAttributes {
    match node {
        MemNode::Dir => FileAttributes {
            size: Some(0),
            permissions: Some(FileMode::DIR.bits() | 0o755),
            ..Default::default()
        },
        MemNode::File(data) => FileAttributes {
            size: Some(data.len() as u64),
            permissions: Some(FileMode::REG.bits() | 0o644),
            ..Default::default()
        },
        MemNode::Symlink => FileAttributes {
            size: Some(0),
            permissions: Some(0o120_777),
            ..Default::default()
        },
    }
}

fn ok_status(id: u32) -> Status {
    Status {
        id,
        status_code: StatusCode::Ok,
        error_message: String::new(),
        language_tag: String::new(),
    }
}

struct MemSftpHandler {
    fs: Arc<StdMutex<MemFsState>>,
    next_handle: usize,
    file_handles: HashMap<String, (String, bool)>,
    dir_handles: HashMap<String, Option<Vec<(String, FileAttributes)>>>,
}

impl SftpHandler for MemSftpHandler {
    type Error = StatusReply;

    fn unimplemented(&self) -> Self::Error {
        StatusReply::new(StatusCode::OpUnsupported)
    }

    fn init(
        &mut self,
        _version: u32,
        _extensions: HashMap<String, String>,
    ) -> impl Future<Output = Result<russh_sftp::protocol::Version, Self::Error>> + Send {
        let mut version = russh_sftp::protocol::Version::new();
        if self.fs.lock().unwrap().advertise_hardlink {
            version.extensions.insert(
                russh_sftp::extensions::HARDLINK.to_string(),
                "1".to_string(),
            );
        }
        std::future::ready(Ok(version))
    }

    fn open(
        &mut self,
        id: u32,
        filename: String,
        pflags: OpenFlags,
        _attrs: FileAttributes,
    ) -> impl Future<Output = Result<Handle, Self::Error>> + Send {
        let path = norm_mem_path(&filename);
        let mut st = self.fs.lock().unwrap();
        let is_write = pflags.contains(OpenFlags::WRITE);
        let res = if is_write {
            if pflags.contains(OpenFlags::CREATE) && pflags.contains(OpenFlags::EXCLUDE) {
                if st.nodes.contains_key(&path) {
                    Err(StatusReply::new(StatusCode::Failure))
                } else {
                    st.nodes.insert(path.clone(), MemNode::File(Vec::new()));
                    Ok(())
                }
            } else if pflags.contains(OpenFlags::CREATE) {
                if pflags.contains(OpenFlags::TRUNCATE) || !st.nodes.contains_key(&path) {
                    st.nodes.insert(path.clone(), MemNode::File(Vec::new()));
                }
                Ok(())
            } else if matches!(st.nodes.get(&path), Some(MemNode::File(_))) {
                if pflags.contains(OpenFlags::TRUNCATE) {
                    st.nodes.insert(path.clone(), MemNode::File(Vec::new()));
                }
                Ok(())
            } else {
                Err(StatusReply::new(StatusCode::NoSuchFile))
            }
        } else if matches!(st.nodes.get(&path), Some(MemNode::File(_))) {
            Ok(())
        } else {
            Err(StatusReply::new(StatusCode::NoSuchFile))
        };
        drop(st);
        let out = res.map(|()| {
            let h = format!("f{}", self.next_handle);
            self.next_handle += 1;
            self.file_handles.insert(h.clone(), (path, is_write));
            Handle { id, handle: h }
        });
        std::future::ready(out)
    }

    fn close(
        &mut self,
        id: u32,
        handle: String,
    ) -> impl Future<Output = Result<Status, Self::Error>> + Send {
        self.file_handles.remove(&handle);
        self.dir_handles.remove(&handle);
        std::future::ready(Ok(ok_status(id)))
    }

    fn read(
        &mut self,
        id: u32,
        handle: String,
        offset: u64,
        len: u32,
    ) -> impl Future<Output = Result<Data, Self::Error>> + Send {
        let info = self.file_handles.get(&handle).cloned();
        let fs = self.fs.clone();
        async move {
            let Some((path, _)) = info else {
                return Err(StatusReply::new(StatusCode::Failure));
            };
            let delay = fs.lock().unwrap().read_delay;
            if !delay.is_zero() {
                tokio::time::sleep(delay).await;
            }
            let st = fs.lock().unwrap();
            let Some(MemNode::File(data)) = st.nodes.get(&path) else {
                return Err(StatusReply::new(StatusCode::NoSuchFile));
            };
            let limit = st
                .truncate_read
                .get(&path)
                .copied()
                .map(|n| n.min(data.len()))
                .unwrap_or(data.len());
            let off = offset as usize;
            if off >= limit {
                return Err(StatusReply::new(StatusCode::Eof));
            }
            let end = (off + len as usize).min(limit);
            Ok(Data {
                id,
                data: data[off..end].to_vec(),
            })
        }
    }

    fn write(
        &mut self,
        id: u32,
        handle: String,
        offset: u64,
        data: Vec<u8>,
    ) -> impl Future<Output = Result<Status, Self::Error>> + Send {
        let res = match self.file_handles.get(&handle) {
            Some((path, true)) => {
                let mut st = self.fs.lock().unwrap();
                match st.nodes.get_mut(path) {
                    Some(MemNode::File(buf)) => {
                        let off = offset as usize;
                        if off + data.len() > buf.len() {
                            buf.resize(off + data.len(), 0);
                        }
                        buf[off..off + data.len()].copy_from_slice(&data);
                        Ok(ok_status(id))
                    }
                    _ => Err(StatusReply::new(StatusCode::NoSuchFile)),
                }
            }
            _ => Err(StatusReply::new(StatusCode::Failure)),
        };
        std::future::ready(res)
    }

    fn lstat(
        &mut self,
        id: u32,
        path: String,
    ) -> impl Future<Output = Result<Attrs, Self::Error>> + Send {
        let path = norm_mem_path(&path);
        let mut st = self.fs.lock().unwrap();
        st.lstat_calls.push(path.clone());
        let res = if st.disconnect_lstat.contains(&path) {
            Err(StatusReply::new(StatusCode::ConnectionLost))
        } else if st.deny_lstat.contains(&path) {
            Err(StatusReply::new(StatusCode::PermissionDenied))
        } else if let Some(node) = st.nodes.get(&path) {
            let mut attrs = mem_attrs(node);
            if st.omit_size.contains(&path) {
                attrs.size = None;
            }
            Ok(Attrs { id, attrs })
        } else {
            Err(StatusReply::new(StatusCode::NoSuchFile))
        };
        std::future::ready(res)
    }

    fn stat(
        &mut self,
        id: u32,
        path: String,
    ) -> impl Future<Output = Result<Attrs, Self::Error>> + Send {
        self.lstat(id, path)
    }

    fn opendir(
        &mut self,
        id: u32,
        path: String,
    ) -> impl Future<Output = Result<Handle, Self::Error>> + Send {
        let dir = norm_mem_path(&path);
        let st = self.fs.lock().unwrap();
        if !matches!(st.nodes.get(&dir), Some(MemNode::Dir)) {
            return std::future::ready(Err(StatusReply::new(StatusCode::NoSuchFile)));
        }
        let prefix = if dir == "/" {
            "/".to_string()
        } else {
            format!("{dir}/")
        };
        let mut children = Vec::new();
        for (p, node) in &st.nodes {
            if let Some(rest) = p.strip_prefix(&prefix) {
                if !rest.is_empty() && !rest.contains('/') {
                    children.push((rest.to_string(), mem_attrs(node)));
                }
            }
        }
        drop(st);
        let h = format!("d{}", self.next_handle);
        self.next_handle += 1;
        self.dir_handles.insert(h.clone(), Some(children));
        std::future::ready(Ok(Handle { id, handle: h }))
    }

    fn readdir(
        &mut self,
        id: u32,
        handle: String,
    ) -> impl Future<Output = Result<Name, Self::Error>> + Send {
        let res = match self.dir_handles.get_mut(&handle) {
            Some(Some(entries)) => {
                let items = std::mem::take(entries);
                self.dir_handles.insert(handle, None);
                if items.is_empty() {
                    Err(StatusReply::new(StatusCode::Eof))
                } else {
                    Ok(Name {
                        id,
                        files: items
                            .into_iter()
                            .map(|(name, attrs)| File::new(name, attrs))
                            .collect(),
                    })
                }
            }
            Some(None) => Err(StatusReply::new(StatusCode::Eof)),
            None => Err(StatusReply::new(StatusCode::Failure)),
        };
        std::future::ready(res)
    }

    fn mkdir(
        &mut self,
        id: u32,
        path: String,
        _attrs: FileAttributes,
    ) -> impl Future<Output = Result<Status, Self::Error>> + Send {
        let path = norm_mem_path(&path);
        let mut st = self.fs.lock().unwrap();
        st.mkdir_calls.push(path.clone());
        if st.deny_mkdir.contains(&path) {
            return std::future::ready(Err(StatusReply::new(StatusCode::PermissionDenied)));
        }
        if st.race_dir_on_mkdir.remove(&path) {
            st.nodes.insert(path.clone(), MemNode::Dir);
        }
        if st.nodes.contains_key(&path) {
            return std::future::ready(Err(StatusReply::new(StatusCode::Failure)));
        }
        st.nodes.insert(path, MemNode::Dir);
        std::future::ready(Ok(ok_status(id)))
    }

    fn remove(
        &mut self,
        id: u32,
        filename: String,
    ) -> impl Future<Output = Result<Status, Self::Error>> + Send {
        let path = norm_mem_path(&filename);
        let mut st = self.fs.lock().unwrap();
        st.remove_calls.push(path.clone());
        if st.deny_remove.contains(&path) || (st.deny_remove_nbpart && path.contains(".nbpart-")) {
            return std::future::ready(Err(StatusReply::new(StatusCode::PermissionDenied)));
        }
        match st.nodes.get(&path) {
            Some(MemNode::File(_)) | Some(MemNode::Symlink) => {
                st.nodes.remove(&path);
                std::future::ready(Ok(ok_status(id)))
            }
            Some(MemNode::Dir) => std::future::ready(Err(StatusReply::new(StatusCode::Failure))),
            None => std::future::ready(Err(StatusReply::new(StatusCode::NoSuchFile))),
        }
    }

    fn rename(
        &mut self,
        id: u32,
        oldpath: String,
        newpath: String,
    ) -> impl Future<Output = Result<Status, Self::Error>> + Send {
        let from = norm_mem_path(&oldpath);
        let to = norm_mem_path(&newpath);
        let mut st = self.fs.lock().unwrap();
        st.rename_calls.push((from.clone(), to.clone()));
        if st.deny_rename.contains(&to) {
            return std::future::ready(Err(StatusReply::new(StatusCode::PermissionDenied)));
        }
        if let Some(other_data) = st.race_file_on_rename.remove(&to) {
            st.nodes.insert(to.clone(), MemNode::File(other_data));
        }
        if !st.nodes.contains_key(&from) {
            return std::future::ready(Err(StatusReply::new(StatusCode::NoSuchFile)));
        }
        // 标准 SFTP RENAME:目标已存在即拒绝(Failure,同 OpenSSH 行为)
        if st.nodes.contains_key(&to) {
            return std::future::ready(Err(StatusReply::new(StatusCode::Failure)));
        }
        let node = st.nodes.remove(&from).unwrap();
        st.nodes.insert(to, node);
        std::future::ready(Ok(ok_status(id)))
    }

    fn extended(
        &mut self,
        id: u32,
        request: String,
        data: Vec<u8>,
    ) -> impl Future<Output = Result<Packet, Self::Error>> + Send {
        let parse_str = |buf: &[u8], off: usize| -> Option<(String, usize)> {
            let len = u32::from_be_bytes(buf.get(off..off + 4)?.try_into().ok()?) as usize;
            let s = std::str::from_utf8(buf.get(off + 4..off + 4 + len)?).ok()?;
            Some((s.to_string(), off + 4 + len))
        };
        if request == russh_sftp::extensions::HARDLINK {
            let Some((oldpath, next)) = parse_str(&data, 0) else {
                return std::future::ready(Err(StatusReply::new(StatusCode::BadMessage)));
            };
            let Some((newpath, _)) = parse_str(&data, next) else {
                return std::future::ready(Err(StatusReply::new(StatusCode::BadMessage)));
            };
            let from = norm_mem_path(&oldpath);
            let to = norm_mem_path(&newpath);
            let mut st = self.fs.lock().unwrap();
            st.hardlink_calls.push((from.clone(), to.clone()));
            if let Some(other_data) = st.race_file_on_rename.remove(&to) {
                st.nodes.insert(to.clone(), MemNode::File(other_data));
            }
            let Some(node) = st.nodes.get(&from).cloned() else {
                return std::future::ready(Err(StatusReply::new(StatusCode::NoSuchFile)));
            };
            if st.nodes.contains_key(&to) {
                return std::future::ready(Err(StatusReply::new(StatusCode::Failure)));
            }
            st.nodes.insert(to, node);
            return std::future::ready(Ok(Packet::Status(ok_status(id))));
        }
        if request != "posix-rename@openssh.com" {
            return std::future::ready(Err(StatusReply::new(StatusCode::OpUnsupported)));
        }
        let Some((oldpath, next)) = parse_str(&data, 0) else {
            return std::future::ready(Err(StatusReply::new(StatusCode::BadMessage)));
        };
        let Some((newpath, _)) = parse_str(&data, next) else {
            return std::future::ready(Err(StatusReply::new(StatusCode::BadMessage)));
        };
        let from = norm_mem_path(&oldpath);
        let to = norm_mem_path(&newpath);
        let mut st = self.fs.lock().unwrap();
        st.posix_rename_calls.push((from.clone(), to.clone()));
        if st.deny_rename.contains(&to) {
            return std::future::ready(Err(StatusReply::new(StatusCode::PermissionDenied)));
        }
        if let Some(other_data) = st.race_file_on_rename.remove(&to) {
            st.nodes.insert(to.clone(), MemNode::File(other_data));
        }
        let Some(node) = st.nodes.remove(&from) else {
            return std::future::ready(Err(StatusReply::new(StatusCode::NoSuchFile)));
        };
        st.nodes.insert(to, node);
        std::future::ready(Ok(Packet::Status(ok_status(id))))
    }

    fn realpath(
        &mut self,
        id: u32,
        path: String,
    ) -> impl Future<Output = Result<Name, Self::Error>> + Send {
        let p = norm_mem_path(&path);
        std::future::ready(Ok(Name {
            id,
            files: vec![File::dummy(p)],
        }))
    }
}

struct HandshakeGateStream<S> {
    inner: S,
    entered: Option<Arc<Notify>>,
    release_fut: Option<std::pin::Pin<Box<dyn Future<Output = ()> + Send>>>,
}

impl<S: AsyncRead + Unpin> AsyncRead for HandshakeGateStream<S> {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for HandshakeGateStream<S> {
    fn poll_write(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        if let Some(entered) = self.entered.take() {
            entered.notify_one();
        }
        if let Some(fut) = self.release_fut.as_mut() {
            if fut.as_mut().poll(cx).is_pending() {
                return std::task::Poll::Pending;
            }
            self.release_fut = None;
        }
        std::pin::Pin::new(&mut self.inner).poll_write(cx, buf)
    }

    fn poll_flush(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

struct MemSshd {
    fs: Arc<StdMutex<MemFsState>>,
    channels: StdMutex<HashMap<ChannelId, ServerChannel<ServerMsg>>>,
}

#[async_trait::async_trait]
impl russh::server::Handler for MemSshd {
    type Error = russh::Error;

    async fn auth_password(&mut self, _user: &str, _pw: &str) -> Result<Auth, Self::Error> {
        Ok(Auth::Accept)
    }

    async fn channel_open_session(
        &mut self,
        channel: ServerChannel<ServerMsg>,
        _session: &mut ServerSession,
    ) -> Result<bool, Self::Error> {
        self.channels.lock().unwrap().insert(channel.id(), channel);
        Ok(true)
    }

    async fn subsystem_request(
        &mut self,
        channel: ChannelId,
        name: &str,
        session: &mut ServerSession,
    ) -> Result<(), Self::Error> {
        if name != "sftp" {
            session.channel_failure(channel);
            return Ok(());
        }
        let Some(chan) = self.channels.lock().unwrap().remove(&channel) else {
            session.channel_failure(channel);
            return Ok(());
        };
        let gate = {
            let mut st = self.fs.lock().unwrap();
            st.sftp_subsystem_opens += 1;
            st.sftp_handshake_gate.take()
        };
        session.channel_success(channel);
        let handler = MemSftpHandler {
            fs: self.fs.clone(),
            next_handle: 0,
            file_handles: HashMap::new(),
            dir_handles: HashMap::new(),
        };
        if let Some((entered, release)) = gate {
            let release_fut: std::pin::Pin<Box<dyn Future<Output = ()> + Send>> =
                Box::pin(async move {
                    release.notified().await;
                });
            let stream = HandshakeGateStream {
                inner: chan.into_stream(),
                entered: Some(entered),
                release_fut: Some(release_fut),
            };
            tokio::spawn(async move {
                russh_sftp::server::run(stream, handler).await;
            });
        } else {
            russh_sftp::server::run(chan.into_stream(), handler).await;
        }
        Ok(())
    }
}

async fn start_mem_sshd(fs: Arc<StdMutex<MemFsState>>) -> u16 {
    let config = Arc::new(russh::server::Config {
        keys: vec![russh::keys::key::KeyPair::generate_ed25519()],
        auth_rejection_time: Duration::ZERO,
        auth_rejection_time_initial: Some(Duration::ZERO),
        ..Default::default()
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let h = MemSshd {
                fs: fs.clone(),
                channels: StdMutex::new(HashMap::new()),
            };
            tokio::spawn(russh::server::run_stream(config.clone(), socket, h));
        }
    });
    port
}

struct RelayHarness {
    src_fs: Arc<StdMutex<MemFsState>>,
    dst_fs: Arc<StdMutex<MemFsState>>,
    ssh: Arc<SshService>,
    manager: Arc<TransferManager>,
    app: tauri::AppHandle<tauri::test::MockRuntime>,
    root: std::path::PathBuf,
}

impl Drop for RelayHarness {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

impl RelayHarness {
    async fn start(tag: &str, max_active: usize) -> Self {
        let src_fs = Arc::new(StdMutex::new(MemFsState::new_with_home()));
        let dst_fs = Arc::new(StdMutex::new(MemFsState::new_with_home()));
        let src_port = start_mem_sshd(src_fs.clone()).await;
        let dst_port = start_mem_sshd(dst_fs.clone()).await;
        let root = std::env::temp_dir().join(format!(
            "nb-transfer-ut-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let store = Arc::new(Store::load_plain(root.join("store")));
        let ssh = Arc::new(SshService::new(store, Default::default()));
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap()
            .handle()
            .clone();
        for (id, port, sid) in [("src", src_port, "src-s"), ("dst", dst_port, "dst-s")] {
            let host = json!({
                "id": id,
                "name": id,
                "host": "127.0.0.1",
                "port": port,
                "username": "test",
                "password": "***",
                "authType": "password"
            });
            tokio::time::timeout(
                Duration::from_secs(10),
                ssh.connect(app.clone(), host, sid.into()),
            )
            .await
            .unwrap()
            .unwrap();
        }
        let manager = Arc::new(TransferManager::new_with_limits(
            ssh.clone(),
            root.join("ledger"),
            max_active,
        ));
        Self {
            src_fs,
            dst_fs,
            ssh,
            manager,
            app,
            root,
        }
    }

    async fn submit(&self, items: Vec<&str>, dst_dir: &str, auto_rename: bool) -> String {
        self.manager
            .submit_copy(
                self.app.clone(),
                "src-s",
                "/home/user",
                None,
                "dst-s",
                dst_dir,
                None,
                items.into_iter().map(String::from).collect(),
                "b-ut",
                auto_rename,
            )
            .await
            .expect("submit_copy")["taskId"]
            .as_str()
            .unwrap()
            .to_string()
    }

    fn snap(&self, id: &str) -> Option<Value> {
        self.manager
            .list()
            .into_iter()
            .find(|t| t["taskId"] == json!(id))
    }

    async fn wait_for<F: Fn(&Value) -> bool>(&self, id: &str, pred: F) -> Value {
        let start = Instant::now();
        loop {
            if let Some(s) = self.snap(id) {
                if pred(&s) {
                    return s;
                }
            }
            assert!(
                start.elapsed() < Duration::from_secs(10),
                "timeout waiting for {id}, last={:?}",
                self.snap(id)
            );
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    }

    async fn wait_terminal(&self, id: &str) -> Value {
        self.wait_for(id, |s| is_terminal_stage(s["stage"].as_str().unwrap_or("")))
            .await
    }

    async fn resolve(&self, id: &str, conflict_id: &str, decision: Value) {
        self.wait_for(id, |s| s["stage"] == json!("waiting")).await;
        self.manager
            .resolve_conflict(id, conflict_id, decision)
            .await
            .expect("resolve_conflict");
    }
}

#[test]
fn sftp_error_classification_distinguishes_not_found_permission_and_disconnect() {
    use russh_sftp::client::error::Error as SftpError;
    let status = |code| {
        SftpError::Status(Status {
            id: 1,
            status_code: code,
            error_message: String::new(),
            language_tag: String::new(),
        })
    };
    assert_eq!(
        classify_sftp_error(&status(StatusCode::NoSuchFile)),
        SftpErrKind::NotFound
    );
    assert_eq!(
        classify_sftp_error(&status(StatusCode::PermissionDenied)),
        SftpErrKind::PermissionDenied
    );
    assert_eq!(
        classify_sftp_error(&status(StatusCode::ConnectionLost)),
        SftpErrKind::Disconnected
    );
    assert_eq!(
        classify_sftp_error(&SftpError::Timeout),
        SftpErrKind::Disconnected
    );
    assert_eq!(
        classify_sftp_error(&SftpError::IO("broken pipe".into())),
        SftpErrKind::Disconnected
    );
    assert_eq!(
        classify_sftp_error(&status(StatusCode::Failure)),
        SftpErrKind::Other
    );
}

#[test]
fn settle_final_derives_stage_from_structured_outcome() {
    let t_cancel = Task::for_test("cancel");
    t_cancel.settle_final(FinalOutcome::Cancelled);
    assert_eq!(t_cancel.stage(), "cancelled");

    let t_trunc = Task::for_test("trunc");
    t_trunc.settle_final(FinalOutcome::Truncated);
    assert_eq!(t_trunc.stage(), "done-partial");
    assert!(t_trunc.state.lock().unwrap().truncated);

    let t_trunc_fail = Task::for_test("trunc-fail");
    t_trunc_fail.state.lock().unwrap().files.failed = 1;
    t_trunc_fail.settle_final(FinalOutcome::Truncated);
    assert_eq!(t_trunc_fail.stage(), "partial");

    let t_done = Task::for_test("done");
    t_done.settle_final(FinalOutcome::Completed);
    assert_eq!(t_done.stage(), "done");
}

#[tokio::test]
async fn publish_race_protects_other_writer_and_supports_skip_rename_overwrite_and_perm_err() {
    let h = RelayHarness::start("publish-race", 256).await;

    // 1) 并发新建目标 + skip:使用普通 rename 拒绝覆盖,重新询问,保留 other writer
    {
        let mut s = h.src_fs.lock().unwrap();
        s.nodes.insert(
            "/home/user/race-skip.txt".into(),
            MemNode::File(b"my copy".to_vec()),
        );
        let mut d = h.dst_fs.lock().unwrap();
        d.race_file_on_rename
            .insert("/home/user/race-skip.txt".into(), b"other writer".to_vec());
    }
    let id_skip = h.submit(vec!["race-skip.txt"], "/home/user", false).await;
    h.resolve(&id_skip, "c-0", json!({ "policy": "skip" }))
        .await;
    let snap = h.wait_terminal(&id_skip).await;
    assert_eq!(snap["stage"], json!("done-partial"), "{snap}");
    assert_eq!(snap["files"]["skipped"], json!(1), "{snap}");
    {
        let d = h.dst_fs.lock().unwrap();
        assert!(matches!(
            d.nodes.get("/home/user/race-skip.txt"),
            Some(MemNode::File(b)) if b == b"other writer"
        ));
        assert!(d.posix_rename_calls.is_empty());
        assert!(d.nodes.keys().all(|k| !k.contains(".nbpart-")));
    }

    // 2) 并发新建目标 + 自动重命名(auto_rename=true):保留原文件,新文件落 "race-ren (1).txt"
    {
        let mut s = h.src_fs.lock().unwrap();
        s.nodes.insert(
            "/home/user/race-ren.txt".into(),
            MemNode::File(b"my copy".to_vec()),
        );
        let mut d = h.dst_fs.lock().unwrap();
        d.race_file_on_rename
            .insert("/home/user/race-ren.txt".into(), b"other writer".to_vec());
    }
    let id_ren = h.submit(vec!["race-ren.txt"], "/home/user", true).await;
    let snap = h.wait_terminal(&id_ren).await;
    assert_eq!(snap["stage"], json!("done"), "{snap}");
    {
        let d = h.dst_fs.lock().unwrap();
        assert!(matches!(
            d.nodes.get("/home/user/race-ren.txt"),
            Some(MemNode::File(b)) if b == b"other writer"
        ));
        assert!(matches!(
            d.nodes.get("/home/user/race-ren (1).txt"),
            Some(MemNode::File(b)) if b == b"my copy"
        ));
    }

    // 3) 并发新建目标 + 显式覆盖:仅在用户选 overwrite 后才走 posix_rename
    {
        let mut s = h.src_fs.lock().unwrap();
        s.nodes.insert(
            "/home/user/race-ow.txt".into(),
            MemNode::File(b"my copy".to_vec()),
        );
        let mut d = h.dst_fs.lock().unwrap();
        d.race_file_on_rename
            .insert("/home/user/race-ow.txt".into(), b"other writer".to_vec());
    }
    let id_ow = h.submit(vec!["race-ow.txt"], "/home/user", false).await;
    h.resolve(&id_ow, "c-0", json!({ "policy": "overwrite" }))
        .await;
    let snap = h.wait_terminal(&id_ow).await;
    assert_eq!(snap["stage"], json!("done"), "{snap}");
    {
        let d = h.dst_fs.lock().unwrap();
        assert!(matches!(
            d.nodes.get("/home/user/race-ow.txt"),
            Some(MemNode::File(b)) if b == b"my copy"
        ));
        assert_eq!(d.posix_rename_calls.len(), 1);
    }

    // 4) 查询权限错误不被归为不存在:直接报失败,不误写入
    {
        let mut s = h.src_fs.lock().unwrap();
        s.nodes.insert(
            "/home/user/denied.txt".into(),
            MemNode::File(b"secret".to_vec()),
        );
        let mut d = h.dst_fs.lock().unwrap();
        d.deny_lstat.insert("/home/user/denied.txt".into());
    }
    let id_denied = h.submit(vec!["denied.txt"], "/home/user", false).await;
    let snap = h.wait_terminal(&id_denied).await;
    assert_eq!(snap["stage"], json!("partial"), "{snap}");
    assert_eq!(snap["files"]["failed"], json!(1), "{snap}");
    assert!(
        snap["error"]
            .as_str()
            .unwrap_or("")
            .contains("无权访问目标"),
        "{snap}"
    );
}

#[tokio::test]
async fn dir_rename_creates_empty_and_nested_dirs_retries_race_and_reports_errors() {
    let h = RelayHarness::start("dir-rename", 256).await;

    // 1) 空目录重命名:实际 mkdir "empty-dir (1)" 且计数为 1
    {
        let mut s = h.src_fs.lock().unwrap();
        s.nodes.insert("/home/user/empty-dir".into(), MemNode::Dir);
        let mut d = h.dst_fs.lock().unwrap();
        d.nodes.insert("/home/user/empty-dir".into(), MemNode::Dir);
    }
    let id_empty = h.submit(vec!["empty-dir"], "/home/user", false).await;
    h.resolve(&id_empty, "c-0", json!({ "policy": "rename" }))
        .await;
    let snap = h.wait_terminal(&id_empty).await;
    assert_eq!(snap["stage"], json!("done"), "{snap}");
    assert_eq!(snap["dirs"]["done"], json!(1), "{snap}");
    assert!(matches!(
        h.dst_fs
            .lock()
            .unwrap()
            .nodes
            .get("/home/user/empty-dir (1)"),
        Some(MemNode::Dir)
    ));

    // 2) 嵌套目录重命名 + 同名竞争: "(1)" 被竞争占用时自动重选 "(2)" 并完整复制子内容
    {
        let mut s = h.src_fs.lock().unwrap();
        s.nodes.insert("/home/user/nested".into(), MemNode::Dir);
        s.nodes.insert("/home/user/nested/sub".into(), MemNode::Dir);
        s.nodes.insert(
            "/home/user/nested/sub/a.txt".into(),
            MemNode::File(b"hello".to_vec()),
        );
        let mut d = h.dst_fs.lock().unwrap();
        d.nodes.insert("/home/user/nested".into(), MemNode::Dir);
        d.race_dir_on_mkdir.insert("/home/user/nested (1)".into());
    }
    let id_nested = h.submit(vec!["nested"], "/home/user", false).await;
    h.resolve(&id_nested, "c-0", json!({ "policy": "rename" }))
        .await;
    let snap = h.wait_terminal(&id_nested).await;
    assert_eq!(snap["stage"], json!("done"), "{snap}");
    assert_eq!(snap["dirs"]["done"], json!(2), "{snap}");
    assert_eq!(snap["files"]["done"], json!(1), "{snap}");
    {
        let d = h.dst_fs.lock().unwrap();
        assert!(matches!(
            d.nodes.get("/home/user/nested (2)/sub/a.txt"),
            Some(MemNode::File(b)) if b == b"hello"
        ));
    }

    // 3) 非冲突 mkdir 错误(PermissionDenied):不计数、直接报告失败
    {
        let mut s = h.src_fs.lock().unwrap();
        s.nodes
            .insert("/home/user/no-perm-dir".into(), MemNode::Dir);
        let mut d = h.dst_fs.lock().unwrap();
        d.nodes
            .insert("/home/user/no-perm-dir".into(), MemNode::Dir);
        d.deny_mkdir.insert("/home/user/no-perm-dir (1)".into());
    }
    let id_err = h.submit(vec!["no-perm-dir"], "/home/user", false).await;
    h.resolve(&id_err, "c-0", json!({ "policy": "rename" }))
        .await;
    let snap = h.wait_terminal(&id_err).await;
    assert_eq!(snap["stage"], json!("partial"), "{snap}");
    assert_eq!(snap["dirs"]["done"], json!(0), "{snap}");
    assert_eq!(snap["dirs"]["failed"], json!(1), "{snap}");
}

#[tokio::test]
async fn dir_conflict_cancel_rest_sets_cancelled_stage_and_skips_following_items() {
    let h = RelayHarness::start("dir-cancel", 256).await;
    {
        let mut s = h.src_fs.lock().unwrap();
        s.nodes.insert("/home/user/d1".into(), MemNode::Dir);
        s.nodes.insert(
            "/home/user/after.txt".into(),
            MemNode::File(b"should not copy".to_vec()),
        );
        let mut d = h.dst_fs.lock().unwrap();
        d.nodes.insert("/home/user/d1".into(), MemNode::Dir);
    }
    let id = h.submit(vec!["d1", "after.txt"], "/home/user", false).await;
    h.resolve(&id, "c-0", json!({ "policy": "cancelRest" }))
        .await;
    let snap = h.wait_terminal(&id).await;
    assert_eq!(snap["stage"], json!("cancelled"), "{snap}");
    assert!(
        !h.dst_fs
            .lock()
            .unwrap()
            .nodes
            .contains_key("/home/user/after.txt"),
        "cancelRest 后后续条目不得被复制"
    );
}

#[tokio::test]
async fn ledger_protects_live_parts_merges_concurrent_entries_retains_failures_and_reports_persist_err(
) {
    let h = RelayHarness::start("ledger-live", 256).await;
    let summary = h.ssh.session_summary("dst-s").await.unwrap();
    let live_part = "/home/user/.live.bin.nbpart-11111111-0";
    let orphan_ok = "/home/user/.orphan-ok.nbpart-22222222-0";
    let orphan_absent = "/home/user/.orphan-gone.nbpart-33333333-0";
    let orphan_denied = "/home/user/.orphan-denied.nbpart-44444444-0";
    let concurrent_new = "/home/user/.new-orphan.nbpart-55555555-0";

    {
        let mut d = h.dst_fs.lock().unwrap();
        d.nodes
            .insert(live_part.into(), MemNode::File(b"live".to_vec()));
        d.nodes
            .insert(orphan_ok.into(), MemNode::File(b"old".to_vec()));
        d.nodes
            .insert(orphan_denied.into(), MemNode::File(b"locked".to_vec()));
        d.deny_remove.insert(orphan_denied.into());
        d.deny_lstat.insert(orphan_denied.into());
    }

    h.manager
        .ledger_mark_active(&summary, live_part)
        .await
        .unwrap();
    h.manager.ledger_add(&summary, orphan_ok).await.unwrap();
    h.manager.ledger_add(&summary, orphan_absent).await.unwrap();
    h.manager.ledger_add(&summary, orphan_denied).await.unwrap();

    // 磁盘快照必须包含 active(保崩溃恢复)和 reclaimable
    let disk = h.manager.ledger.lock().unwrap().disk_snapshot();
    assert!(disk[&summary].contains(&live_part.to_string()));

    // 清理只领取 reclaimable: live_part 不得被删除; orphan_ok 与 orphan_absent 被移除;
    // orphan_denied 删除与 lstat 均报 PermissionDenied -> 必须保留在台账中
    let outcome = h
        .manager
        .cleanup_reclaimable_for_session("dst-s")
        .await
        .unwrap();
    assert!(outcome.removed.contains(&orphan_ok.to_string()));
    assert!(outcome.removed.contains(&orphan_absent.to_string()));
    assert_eq!(outcome.retained, vec![orphan_denied.to_string()]);
    {
        let d = h.dst_fs.lock().unwrap();
        assert!(
            d.nodes.contains_key(live_part),
            "活跃 .nbpart 不得被连接清理删除"
        );
        assert!(!d.nodes.contains_key(orphan_ok));
        assert!(d.nodes.contains_key(orphan_denied));
    }

    // 并发新增保护:claim 期间新增到 reclaimable 的条目必须被按条目合并保留
    let claimed = h.manager.claim_reclaimable(&summary);
    assert_eq!(claimed, vec![orphan_denied.to_string()]);
    h.manager
        .ledger_add(&summary, concurrent_new)
        .await
        .unwrap();
    h.manager
        .finish_cleanup_claim(&summary, &claimed, &[orphan_denied.to_string()]);
    {
        let st = h.manager.ledger.lock().unwrap();
        let rec = st.reclaimable.get(&summary).unwrap();
        assert!(rec.contains(&orphan_denied.to_string()));
        assert!(rec.contains(&concurrent_new.to_string()));
        assert!(st
            .active
            .get(&summary)
            .unwrap()
            .contains(&live_part.to_string()));
    }

    // 持久化失败必须返回错误而非静默吞掉
    let bad_root = h.root.join("bad-ledger");
    std::fs::create_dir_all(bad_root.join("transfer-cleanup.json")).unwrap();
    let bad_mgr = TransferManager::new(h.ssh.clone(), bad_root);
    let err = bad_mgr.ledger_add(&summary, orphan_ok).await;
    assert!(err.is_err(), "台账路径为目录时持久化必须报错");
}

#[tokio::test]
async fn live_transfer_survives_same_host_reconnect_cleanup_end_to_end() {
    let h = RelayHarness::start("live-reconnect", 256).await;
    let payload: Vec<u8> = (0..256 * 1024).map(|i| (i % 251) as u8).collect();
    {
        let mut s = h.src_fs.lock().unwrap();
        s.read_delay = Duration::from_millis(60);
        s.nodes.insert(
            "/home/user/stream.bin".into(),
            MemNode::File(payload.clone()),
        );
        let mut d = h.dst_fs.lock().unwrap();
        d.nodes.insert("/home/user/out".into(), MemNode::Dir);
    }
    let id = h.submit(vec!["stream.bin"], "/home/user/out", false).await;
    h.wait_for(&id, |s| s["bytes"].as_u64().unwrap_or(0) > 0)
        .await;
    let before: Vec<String> = h
        .dst_fs
        .lock()
        .unwrap()
        .nodes
        .keys()
        .filter(|k| k.starts_with("/home/user/out/"))
        .cloned()
        .collect();
    assert!(
        before.iter().any(|p| p.contains(".nbpart-")),
        "expected live .nbpart in {before:?}"
    );
    h.manager.clone().on_session_connected("dst-s".to_string());
    tokio::time::sleep(Duration::from_millis(120)).await;
    // 在途 .nbpart 仍受保护，最终完成且字节一致
    let snap = h.wait_terminal(&id).await;
    assert_eq!(snap["stage"], json!("done"), "{snap}");
    let d = h.dst_fs.lock().unwrap();
    assert!(matches!(
        d.nodes.get("/home/user/out/stream.bin"),
        Some(MemNode::File(b)) if b == &payload
    ));
}

#[tokio::test]
async fn registry_preserves_waiting_task_after_100_submissions_caps_history_and_rejects_full_queue()
{
    let root = std::env::temp_dir().join(format!(
        "nb-transfer-reg-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&root).unwrap();
    let store = Arc::new(Store::load_plain(root.join("store")));
    let ssh = Arc::new(SshService::new(store, Default::default()));

    // 1) 首任务挂冲突后提交 100 项新活跃任务(共 101 项):首任务仍可取消和决策
    let mgr = Arc::new(TransferManager::new(ssh.clone(), root.join("ledger1")));
    let first = Arc::new(Task::for_test("first-waiting"));
    first.set_stage("waiting");
    let (tx, rx) = tokio::sync::oneshot::channel();
    *first.conflict_slot.lock().unwrap() = Some(("c-0".into(), tx));
    mgr.register_active_for_test(first.clone()).unwrap();

    for i in 0..100 {
        let t = Arc::new(Task::for_test(&format!("active-{i}")));
        mgr.register_active_for_test(t).unwrap();
    }
    assert_eq!(mgr.registry_counts(), (101, 0));
    mgr.resolve_conflict("first-waiting", "c-0", json!({ "policy": "skip" }))
        .await
        .expect("第 101 个任务到达后首任务仍可决策");
    assert_eq!(rx.await.unwrap()["policy"], json!("skip"));
    assert!(
        mgr.cancel("first-waiting").is_ok(),
        "第 101 个任务到达后首任务仍可取消"
    );

    // 2) 终态历史独立于活跃表且上限为 100
    for i in 0..120 {
        let t = Arc::new(Task::for_test(&format!("done-{i}")));
        mgr.register_active_for_test(t.clone()).unwrap();
        t.settle_final(FinalOutcome::Completed);
        mgr.archive_for_test(&t);
    }
    assert_eq!(mgr.registry_counts(), (101, 100));
    assert!(mgr
        .list()
        .iter()
        .any(|s| s["taskId"] == json!("first-waiting")));
    assert!(!mgr.list().iter().any(|s| s["taskId"] == json!("done-0")));
    assert!(mgr.list().iter().any(|s| s["taskId"] == json!("done-119")));

    // 3) 队列满时在接受新任务前明确拒绝
    let h = RelayHarness::start("queue-full", 2).await;
    {
        let mut s = h.src_fs.lock().unwrap();
        s.nodes.insert("/home/user/d1".into(), MemNode::Dir);
        let mut d = h.dst_fs.lock().unwrap();
        d.nodes.insert("/home/user/d1".into(), MemNode::Dir);
    }
    let id1 = h.submit(vec!["d1"], "/home/user", false).await;
    h.wait_for(&id1, |s| s["stage"] == json!("waiting")).await;
    let _id2 = h.submit(vec!["d1"], "/home/user", false).await;
    let err = h
        .manager
        .submit_copy(
            h.app.clone(),
            "src-s",
            "/home/user",
            None,
            "dst-s",
            "/home/user",
            None,
            vec!["d1".into()],
            "b-overflow",
            false,
        )
        .await
        .unwrap_err();
    assert!(err.contains("队列已满"), "unexpected err: {err}");
    assert_eq!(h.manager.registry_counts().0, 2);
    h.manager.cancel(&id1).unwrap();

    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn free_name_reuses_probe_path_only_accepts_not_found_and_advances_cursor() {
    let h = RelayHarness::start("free-name-probe", 256).await;
    let df = h.ssh.open_sftp("dst-s").await.unwrap();

    // 1) 跳过已有文件与断链符号链接,只把明确 NotFound 作为候选,并单调推进游标
    {
        let mut d = h.dst_fs.lock().unwrap();
        d.nodes
            .insert("/home/user/doc.txt".into(), MemNode::File(b"0".to_vec()));
        d.nodes.insert(
            "/home/user/doc (1).txt".into(),
            MemNode::File(b"1".to_vec()),
        );
        d.nodes
            .insert("/home/user/doc (2).txt".into(), MemNode::Symlink);
        d.lstat_calls.clear();
    }
    let mut cursor = 1usize;
    let found = free_name(&df, "/home/user", "doc.txt", &mut cursor).await;
    assert_eq!(found, FreeNameOutcome::Found("doc (3).txt".into()));
    assert_eq!(cursor, 4);
    {
        let d = h.dst_fs.lock().unwrap();
        assert_eq!(
            d.lstat_calls,
            vec![
                "/home/user/doc (1).txt",
                "/home/user/doc (2).txt",
                "/home/user/doc (3).txt",
            ],
            "从游标 1 起不应重复探测 0"
        );
    }

    // 2) 再次调用沿用游标 4,直接探测 (4) 不从 0 重探
    h.dst_fs.lock().unwrap().lstat_calls.clear();
    let found2 = free_name(&df, "/home/user", "doc.txt", &mut cursor).await;
    assert_eq!(found2, FreeNameOutcome::Found("doc (4).txt".into()));
    assert_eq!(cursor, 5);
    assert_eq!(
        h.dst_fs.lock().unwrap().lstat_calls,
        vec!["/home/user/doc (4).txt"]
    );

    // 3) PermissionDenied 不得误判为不存在
    h.dst_fs
        .lock()
        .unwrap()
        .deny_lstat
        .insert("/home/user/doc (5).txt".into());
    let perm = free_name(&df, "/home/user", "doc.txt", &mut cursor).await;
    assert!(
        matches!(perm, FreeNameOutcome::PermissionDenied(_)),
        "权限拒绝不得返回 Found: {perm:?}"
    );

    // 4) ConnectionLost(断链)不得误判为不存在
    h.dst_fs
        .lock()
        .unwrap()
        .disconnect_lstat
        .insert("/home/user/doc (6).txt".into());
    let disc = free_name(&df, "/home/user", "doc.txt", &mut cursor).await;
    assert!(
        matches!(disc, FreeNameOutcome::Disconnected(_)),
        "断链不得返回 Found: {disc:?}"
    );
}

#[tokio::test]
async fn free_name_errors_during_copy_report_permission_and_disconnect_without_false_candidate() {
    let h = RelayHarness::start("free-name-copy-err", 256).await;

    // 1) 文件自动改名探测遇到 PermissionDenied: 明确报权限不足,不写目标
    {
        let mut s = h.src_fs.lock().unwrap();
        s.nodes
            .insert("/home/user/perm.txt".into(), MemNode::File(b"new".to_vec()));
        let mut d = h.dst_fs.lock().unwrap();
        d.nodes
            .insert("/home/user/perm.txt".into(), MemNode::File(b"old".to_vec()));
        d.deny_lstat.insert("/home/user/perm (1).txt".into());
    }
    let id_perm = h.submit(vec!["perm.txt"], "/home/user", true).await;
    let snap = h.wait_terminal(&id_perm).await;
    assert_eq!(snap["stage"], json!("partial"), "{snap}");
    assert_eq!(snap["files"]["failed"], json!(1), "{snap}");
    assert!(
        snap["error"].as_str().unwrap_or("").contains("权限不足"),
        "应明确报告权限不足而非无可名: {snap}"
    );
    assert!(
        !h.dst_fs
            .lock()
            .unwrap()
            .nodes
            .contains_key("/home/user/perm (1).txt"),
        "权限不足的候选名不得被写入"
    );

    // 2) 目录冲突改名探测遇到 ConnectionLost: 明确报连接中断,不建目录也不报无可名
    {
        let mut s = h.src_fs.lock().unwrap();
        s.nodes.insert("/home/user/disc-dir".into(), MemNode::Dir);
        let mut d = h.dst_fs.lock().unwrap();
        d.nodes.insert("/home/user/disc-dir".into(), MemNode::Dir);
        d.disconnect_lstat.insert("/home/user/disc-dir (1)".into());
    }
    let id_disc = h.submit(vec!["disc-dir"], "/home/user", true).await;
    let snap = h.wait_terminal(&id_disc).await;
    assert_eq!(snap["stage"], json!("partial"), "{snap}");
    assert_eq!(snap["dirs"]["failed"], json!(1), "{snap}");
    assert!(
        snap["error"].as_str().unwrap_or("").contains("连接中断"),
        "断链探测错误应明确报告连接中断: {snap}"
    );
    assert!(
        !h.dst_fs
            .lock()
            .unwrap()
            .nodes
            .contains_key("/home/user/disc-dir (1)"),
        "断链候选目录不得被创建"
    );
}

#[tokio::test]
async fn publish_rename_race_advances_cursor_linearly_and_supports_cancel() {
    let h = RelayHarness::start("publish-linear", 256).await;

    // 1) 连续 4 次发布竞争:游标单调递进 (1)->(2)->(3)->(4)->(5),不从 0 重探(无二次方探测)
    {
        let mut s = h.src_fs.lock().unwrap();
        s.nodes
            .insert("/home/user/seq.txt".into(), MemNode::File(b"mine".to_vec()));
        let mut d = h.dst_fs.lock().unwrap();
        d.nodes
            .insert("/home/user/seq.txt".into(), MemNode::File(b"orig".to_vec()));
        for i in 1..=4 {
            d.race_file_on_rename.insert(
                format!("/home/user/seq ({i}).txt"),
                format!("racer-{i}").into_bytes(),
            );
        }
        d.lstat_calls.clear();
    }
    let id = h.submit(vec!["seq.txt"], "/home/user", true).await;
    let snap = h.wait_terminal(&id).await;
    assert_eq!(snap["stage"], json!("done"), "{snap}");
    {
        let d = h.dst_fs.lock().unwrap();
        assert!(matches!(
            d.nodes.get("/home/user/seq.txt"),
            Some(MemNode::File(b)) if b == b"orig"
        ));
        for i in 1..=4 {
            assert!(matches!(
                d.nodes.get(&format!("/home/user/seq ({i}).txt")),
                Some(MemNode::File(b)) if b == format!("racer-{i}").as_bytes()
            ));
        }
        assert!(matches!(
            d.nodes.get("/home/user/seq (5).txt"),
            Some(MemNode::File(b)) if b == b"mine"
        ));
        // 统计对原名 seq.txt 的 lstat 次数:仅复制前预检 1 次,绝不在重命名重试里从 0 反复探测
        let zero_probes = d
            .lstat_calls
            .iter()
            .filter(|p| p.as_str() == "/home/user/seq.txt")
            .count();
        assert_eq!(zero_probes, 1, "不应从 0 重探原名: {:?}", d.lstat_calls);
        // 每个被竞争的候选 (1)..(4) 最多 2 次 lstat(free_name 1 次 + 失败后确认冲突 1 次)
        for i in 1..=4 {
            let p = format!("/home/user/seq ({i}).txt");
            let count = d.lstat_calls.iter().filter(|x| **x == p).count();
            assert_eq!(
                count, 2,
                "候选 {p} 应严格线性探测而非二次方重探: {:?}",
                d.lstat_calls
            );
        }
    }

    // 2) 发布竞争时选择 cancelRest:清理临时文件、保留原件、取消后续条目
    {
        let mut s = h.src_fs.lock().unwrap();
        s.nodes.insert(
            "/home/user/rc-cancel.txt".into(),
            MemNode::File(b"mine".to_vec()),
        );
        s.nodes.insert(
            "/home/user/rc-after.txt".into(),
            MemNode::File(b"after".to_vec()),
        );
        let mut d = h.dst_fs.lock().unwrap();
        d.race_file_on_rename
            .insert("/home/user/rc-cancel.txt".into(), b"other".to_vec());
    }
    let id_cancel = h
        .submit(vec!["rc-cancel.txt", "rc-after.txt"], "/home/user", false)
        .await;
    h.resolve(&id_cancel, "c-0", json!({ "policy": "cancelRest" }))
        .await;
    let snap = h.wait_terminal(&id_cancel).await;
    assert_eq!(snap["stage"], json!("cancelled"), "{snap}");
    {
        let d = h.dst_fs.lock().unwrap();
        assert!(matches!(
            d.nodes.get("/home/user/rc-cancel.txt"),
            Some(MemNode::File(b)) if b == b"other"
        ));
        assert!(!d.nodes.contains_key("/home/user/rc-after.txt"));
        assert!(d.nodes.keys().all(|k| !k.contains(".nbpart-")));
    }

    // 3) 目录改名连续 mkdir 竞争同样单调推进不从 0 重探
    {
        let mut s = h.src_fs.lock().unwrap();
        s.nodes.insert("/home/user/dseq".into(), MemNode::Dir);
        let mut d = h.dst_fs.lock().unwrap();
        d.nodes.insert("/home/user/dseq".into(), MemNode::Dir);
        for i in 1..=3 {
            d.race_dir_on_mkdir.insert(format!("/home/user/dseq ({i})"));
        }
        d.lstat_calls.clear();
    }
    let id_dir = h.submit(vec!["dseq"], "/home/user", true).await;
    let snap = h.wait_terminal(&id_dir).await;
    assert_eq!(snap["stage"], json!("done"), "{snap}");
    {
        let d = h.dst_fs.lock().unwrap();
        assert!(matches!(
            d.nodes.get("/home/user/dseq (4)"),
            Some(MemNode::Dir)
        ));
        let zero_probes = d
            .lstat_calls
            .iter()
            .filter(|p| p.as_str() == "/home/user/dseq")
            .count();
        assert_eq!(
            zero_probes, 1,
            "目录重命名不应从 0 重探: {:?}",
            d.lstat_calls
        );
    }
}

#[tokio::test]
async fn queued_task_cancel_converges_immediately_without_waiting_for_conflict_and_leaves_no_waiters(
) {
    let h = RelayHarness::start("queue-cancel", 2).await;

    // 额外连一对独立端点 src2-s / dst2-s,用于验证全局并发槽(2)占满与释放
    let src2_fs = Arc::new(StdMutex::new(MemFsState::new_with_home()));
    let dst2_fs = Arc::new(StdMutex::new(MemFsState::new_with_home()));
    let src2_port = start_mem_sshd(src2_fs.clone()).await;
    let dst2_port = start_mem_sshd(dst2_fs.clone()).await;
    for (id, port, sid) in [("src2", src2_port, "src2-s"), ("dst2", dst2_port, "dst2-s")] {
        let host = json!({
            "id": id,
            "name": id,
            "host": "127.0.0.1",
            "port": port,
            "username": "test",
            "password": "***",
            "authType": "password"
        });
        h.ssh
            .connect(h.app.clone(), host, sid.into())
            .await
            .unwrap();
    }

    {
        let mut s = h.src_fs.lock().unwrap();
        s.nodes.insert("/home/user/d1".into(), MemNode::Dir);
        let mut d = h.dst_fs.lock().unwrap();
        d.nodes.insert("/home/user/d1".into(), MemNode::Dir);
        let mut s2 = src2_fs.lock().unwrap();
        s2.nodes
            .insert("/home/user/free.txt".into(), MemNode::File(b"ok".to_vec()));
        s2.nodes.insert("/home/user/c2".into(), MemNode::Dir);
        let mut d2 = dst2_fs.lock().unwrap();
        d2.nodes.insert("/home/user/c2".into(), MemNode::Dir);
    }

    // 1) 端点信号量等待时取消(且满队列 max_active=2):
    //    t1 停在冲突等待 -> t2 排在同端点信号量上 -> 队列满(2/2) -> 取消 t2
    //    必须不等 t1 解决即收敛 cancelled、移出活跃表、释放全局槽并可接收新任务。
    let t1 = h.submit(vec!["d1"], "/home/user", false).await;
    h.wait_for(&t1, |s| s["stage"] == json!("waiting")).await;

    let t2 = h.submit(vec!["d1"], "/home/user", false).await;
    // 等 t2 拿到全局槽并卡在端点信号量上
    let wait_start = Instant::now();
    while h.manager.schedule_available_permits() > 0
        && wait_start.elapsed() < Duration::from_secs(2)
    {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(h.manager.registry_counts().0, 2);

    // 满队列时拒绝提交第 3 个任务
    let overflow = h
        .manager
        .submit_copy(
            h.app.clone(),
            "src2-s",
            "/home/user",
            None,
            "dst2-s",
            "/home/user",
            None,
            vec!["free.txt".into()],
            "b-over",
            false,
        )
        .await;
    assert!(overflow.is_err(), "满队列应拒绝新任务");

    // 取消 t2: 不解决 t1 冲突,t2 必须立刻收敛到 cancelled 终态
    h.manager.cancel(&t2).unwrap();
    let snap2 = tokio::time::timeout(Duration::from_secs(2), h.wait_terminal(&t2))
        .await
        .expect("排队取消任务滞留 cancelling 未收敛");
    assert_eq!(snap2["stage"], json!("cancelled"), "{snap2}");
    // 幂等再次 cancel 不重入不改写终态
    h.manager.cancel(&t2).unwrap();
    assert_eq!(h.snap(&t2).unwrap()["stage"], json!("cancelled"));
    assert_eq!(
        h.manager.registry_counts().0,
        1,
        "取消后应立即释放活跃队列名额"
    );
    assert_eq!(
        h.manager.schedule_available_permits(),
        1,
        "取消端点等待任务后全局槽必须立即归还"
    );

    // t1 仍挂在冲突等待时,独立端点的新任务 t_free 可立即提交并完成
    let t_free = h
        .manager
        .submit_copy(
            h.app.clone(),
            "src2-s",
            "/home/user",
            None,
            "dst2-s",
            "/home/user",
            None,
            vec!["free.txt".into()],
            "b-free",
            false,
        )
        .await
        .expect("取消释放槽位后应可提交")["taskId"]
        .as_str()
        .unwrap()
        .to_string();
    let snap_free = tokio::time::timeout(Duration::from_secs(3), h.wait_terminal(&t_free))
        .await
        .expect("独立端点任务应不受已取消排队任务阻塞");
    assert_eq!(snap_free["stage"], json!("done"), "{snap_free}");

    // 2) 全局调度信号量等待时取消(GLOBAL_CONCURRENCY=2 全被冲突占用):
    //    建一个限额充足的 manager,让 g1(src/dst) 与 g2(src2/dst2) 占满 2 个全局槽,
    //    g3 排队在 schedule.acquire_owned() 上 -> 取消 g3 必须不等 g1/g2 即收敛终态。
    h.manager.cancel(&t1).unwrap();
    h.wait_terminal(&t1).await;
    assert_eq!(h.manager.endpoint_sem_count(), 0);
    assert_eq!(h.manager.schedule_available_permits(), GLOBAL_CONCURRENCY);

    let mgr_sched = Arc::new(TransferManager::new_with_limits(
        h.ssh.clone(),
        h.root.join("ledger-sched"),
        16,
    ));
    let submit_on = |src_sid: &'static str, dst_sid: &'static str, item: &'static str| {
        let mgr = mgr_sched.clone();
        let app = h.app.clone();
        async move {
            mgr.submit_copy(
                app,
                src_sid,
                "/home/user",
                None,
                dst_sid,
                "/home/user",
                None,
                vec![item.into()],
                "b-sched",
                false,
            )
            .await
            .unwrap()["taskId"]
                .as_str()
                .unwrap()
                .to_string()
        }
    };
    let wait_stage = |id: String, want: &'static str| {
        let mgr = mgr_sched.clone();
        async move {
            let start = Instant::now();
            loop {
                if let Some(s) = mgr.list().into_iter().find(|t| t["taskId"] == json!(id)) {
                    if s["stage"] == json!(want) {
                        return s;
                    }
                }
                assert!(
                    start.elapsed() < Duration::from_secs(3),
                    "timeout {id}->{want}"
                );
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
        }
    };

    let g1 = submit_on("src-s", "dst-s", "d1").await;
    let g2 = submit_on("src2-s", "dst2-s", "c2").await;
    wait_stage(g1.clone(), "waiting").await;
    wait_stage(g2.clone(), "waiting").await;
    assert_eq!(mgr_sched.schedule_available_permits(), 0);

    let g3 = submit_on("src-s", "dst-s", "d1").await;
    tokio::time::sleep(Duration::from_millis(40)).await;
    assert_eq!(
        mgr_sched
            .list()
            .into_iter()
            .find(|t| t["taskId"] == json!(g3))
            .unwrap()["stage"],
        json!("queued")
    );

    mgr_sched.cancel(&g3).unwrap();
    let snap_g3 = wait_stage(g3.clone(), "cancelled").await;
    assert_eq!(snap_g3["stage"], json!("cancelled"));
    assert_eq!(mgr_sched.registry_counts().0, 2);

    // 清理 g1/g2 后,全局槽与端点信号量表必须全部归位(无残留等待者/无泄漏)
    mgr_sched.cancel(&g1).unwrap();
    mgr_sched.cancel(&g2).unwrap();
    wait_stage(g1, "cancelled").await;
    wait_stage(g2, "cancelled").await;
    assert_eq!(mgr_sched.registry_counts().0, 0);
    assert_eq!(mgr_sched.schedule_available_permits(), GLOBAL_CONCURRENCY);
    assert_eq!(mgr_sched.endpoint_sem_count(), 0);
}

#[tokio::test]
async fn stream_pipe_enforces_option_expected_len_and_copy_aborts_publish_on_short_read() {
    // 1) stream_pipe 单元测试: None(未知长度) / Some(0)(空文件) / Some(n)(早 EOF 与超长)
    let task = Arc::new(Task::for_test("len-semantics"));

    let mut out = Vec::new();
    assert_eq!(
        stream_pipe(&b"unknown-len"[..], &mut out, None, &task).await,
        Ok(())
    );
    assert_eq!(out, b"unknown-len");

    let mut out_zero = Vec::new();
    assert_eq!(
        stream_pipe(&b""[..], &mut out_zero, Some(0), &task).await,
        Ok(())
    );
    assert!(out_zero.is_empty());

    let mut out_zero_over = Vec::new();
    let err_zero_over = stream_pipe(&b"x"[..], &mut out_zero_over, Some(0), &task).await;
    assert!(
        matches!(err_zero_over, Err(StreamError::Io(ref m)) if m.contains("传输长度异常")),
        "预期 0 字节却读到数据应报异常: {err_zero_over:?}"
    );

    let mut out_short = Vec::new();
    let err_short = stream_pipe(&b"short"[..], &mut out_short, Some(100), &task).await;
    assert!(
        matches!(err_short, Err(StreamError::Io(ref m)) if m.contains("传输长度异常")),
        "已知长度提前 EOF 必须报错: {err_short:?}"
    );

    let mut out_over = Vec::new();
    let err_over = stream_pipe(&b"too-many-bytes"[..], &mut out_over, Some(4), &task).await;
    assert!(
        matches!(err_over, Err(StreamError::Io(ref m)) if m.contains("传输长度异常")),
        "超过预期长度必须报错: {err_over:?}"
    );

    // 2) 端到端跨主机复制: 已知长度提前 EOF + overwrite 决策 -> 必须阻止发布,旧目标逐字节不变
    let h = RelayHarness::start("short-read-e2e", 256).await;
    let sentinel = b"ORIGINAL-TARGET-BYTES-MUST-STAY-INTACT-0123456789".to_vec();
    let full_src = vec![0xABu8; 128 * 1024];
    {
        let mut s = h.src_fs.lock().unwrap();
        s.nodes
            .insert("/home/user/trunc.bin".into(), MemNode::File(full_src));
        // lstat 报告 128KiB,但 read 到 32KiB 即返回 EOF
        s.truncate_read
            .insert("/home/user/trunc.bin".into(), 32 * 1024);
        // 同时验证 0 字节文件与未知长度(size=None)文件可正常复制发布
        s.nodes
            .insert("/home/user/zero.bin".into(), MemNode::File(Vec::new()));
        s.nodes.insert(
            "/home/user/nosize.bin".into(),
            MemNode::File(b"size-omitted".to_vec()),
        );
        s.omit_size.insert("/home/user/nosize.bin".into());

        let mut d = h.dst_fs.lock().unwrap();
        d.nodes.insert(
            "/home/user/trunc.bin".into(),
            MemNode::File(sentinel.clone()),
        );
    }

    let id = h
        .submit(
            vec!["trunc.bin", "zero.bin", "nosize.bin"],
            "/home/user",
            false,
        )
        .await;
    h.resolve(&id, "c-0", json!({ "policy": "overwrite" }))
        .await;
    let snap = h.wait_terminal(&id).await;
    assert_eq!(snap["stage"], json!("partial"), "{snap}");
    assert_eq!(snap["files"]["failed"], json!(1), "{snap}");
    assert_eq!(snap["files"]["done"], json!(2), "{snap}");
    assert!(
        snap["error"]
            .as_str()
            .unwrap_or("")
            .contains("传输长度异常"),
        "{snap}"
    );
    {
        let d = h.dst_fs.lock().unwrap();
        assert!(
            matches!(d.nodes.get("/home/user/trunc.bin"), Some(MemNode::File(b)) if b == &sentinel),
            "提前 EOF 绝不得覆盖旧目标"
        );
        assert!(
            d.posix_rename_calls.is_empty(),
            "长度异常时不得发起覆盖发布: {:?}",
            d.posix_rename_calls
        );
        assert!(
            d.nodes.keys().all(|k| !k.contains(".nbpart-")),
            "失败后不得残留 .nbpart 临时文件"
        );
        assert!(matches!(
            d.nodes.get("/home/user/zero.bin"),
            Some(MemNode::File(b)) if b.is_empty()
        ));
        assert!(matches!(
            d.nodes.get("/home/user/nosize.bin"),
            Some(MemNode::File(b)) if b == b"size-omitted"
        ));
    }
}

#[tokio::test]
async fn ledger_cleanup_handles_session_rebind_for_reclaimable_and_task_teardown() {
    let root = std::env::temp_dir().join(format!(
        "nb-transfer-rebind-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&root).unwrap();
    let store = Arc::new(Store::load_plain(root.join("store")));
    let ssh = Arc::new(SshService::new(store, Default::default()));
    let app = tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap()
        .handle()
        .clone();
    let manager = Arc::new(TransferManager::new(ssh.clone(), root.join("ledger")));

    let host_a_fs = Arc::new(StdMutex::new(MemFsState::new_with_home()));
    let host_b_fs = Arc::new(StdMutex::new(MemFsState::new_with_home()));
    let port_a = start_mem_sshd(host_a_fs.clone()).await;
    let port_b = start_mem_sshd(host_b_fs.clone()).await;

    let connect_host = |id: &'static str, port: u16| {
        let ssh = ssh.clone();
        let app = app.clone();
        async move {
            let host = json!({
                "id": id,
                "name": id,
                "host": "127.0.0.1",
                "port": port,
                "username": "test",
                "password": "***",
                "authType": "password"
            });
            ssh.connect(app, host, "rebind-s".into()).await.unwrap();
        }
    };

    // 1) 会话 rebind-s 先连接到主机 A,记录 A 的遗留临时文件与捕获同一代 endpoint_a
    connect_host("host-a", port_a).await;
    let endpoint_a = ssh.session_endpoint("rebind-s").await.unwrap();
    let orphan_a = "/home/user/.orphan-a.nbpart-aaaaaaaa-0";
    let task_part_a = "/home/user/.task-a.nbpart-bbbbbbbb-0";
    {
        let mut a = host_a_fs.lock().unwrap();
        a.nodes
            .insert(orphan_a.into(), MemNode::File(b"orphan-a".to_vec()));
        a.nodes
            .insert(task_part_a.into(), MemNode::File(b"task-a".to_vec()));
    }
    manager
        .ledger_add(&endpoint_a.summary, orphan_a)
        .await
        .unwrap();

    // 2) 同一 session_id 换绑到主机 B(不同端口/摘要与新 epoch;B 上没有这些路径,若误连会返回 NoSuchFile)
    connect_host("host-b", port_b).await;
    let endpoint_b = ssh.session_endpoint("rebind-s").await.unwrap();
    assert_ne!(endpoint_a.epoch, endpoint_b.epoch);
    assert_ne!(endpoint_a.summary, endpoint_b.summary);
    {
        let mut b = host_b_fs.lock().unwrap();
        b.remove_calls.clear();
        b.lstat_calls.clear();
    }

    // 2a) 领取 A 台账后遇换代:cleanup_reclaimable_for_endpoint 必须拒绝并把 A 的领取项归还给 reclaimable
    let err = manager
        .cleanup_reclaimable_for_endpoint(&endpoint_a)
        .await
        .unwrap_err();
    assert!(err.contains("换代"), "unexpected err: {err}");
    {
        let b = host_b_fs.lock().unwrap();
        assert!(b.remove_calls.is_empty(), "不得在主机 B 上执行 remove");
        assert!(b.lstat_calls.is_empty(), "不得在主机 B 上执行 lstat");
    }
    {
        let st = manager.ledger.lock().unwrap();
        assert!(st.cleaning.is_empty(), "换代失败后 cleaning 必须归零");
        assert!(
            st.reclaimable
                .get(&endpoint_a.summary)
                .is_some_and(|v| v.contains(&orphan_a.to_string())),
            "A 的遗留记录必须完整归还到 reclaimable"
        );
    }

    // 2b) 任务收尾 cleanup_temps 遇同 session_id 换绑到 B:
    //     open_sftp_for_epoch 拒绝换代连接,不得把 B 的 NoSuchFile 当已清理,必须保留在 A 的 reclaimable 并落盘
    manager
        .ledger_mark_active(&endpoint_a.summary, task_part_a)
        .await
        .unwrap();
    let task = Arc::new(Task::new(
        "rebind-task".into(),
        "b-rebind".into(),
        endpoint_a.clone(),
        endpoint_a.clone(),
        "/home/user".into(),
        "/home/user".into(),
        vec!["x".into()],
        false,
        Arc::new(|_, _| {}),
    ));
    task.temps.lock().unwrap().push(task_part_a.to_string());
    manager.cleanup_temps(&task).await;
    {
        let b = host_b_fs.lock().unwrap();
        assert!(
            b.remove_calls.is_empty(),
            "任务收尾不得在主机 B 上执行 remove"
        );
        assert!(
            b.lstat_calls.is_empty(),
            "任务收尾不得在主机 B 上执行 lstat"
        );
    }
    {
        let st = manager.ledger.lock().unwrap();
        assert!(
            st.active.get(&endpoint_a.summary).is_none(),
            "任务结束后 active 应降级"
        );
        let rec = st.reclaimable.get(&endpoint_a.summary).unwrap();
        assert!(rec.contains(&orphan_a.to_string()));
        assert!(rec.contains(&task_part_a.to_string()));
    }
    assert!(
        host_a_fs.lock().unwrap().nodes.contains_key(task_part_a),
        "主机 A 上的真实临时文件仍在"
    );

    // 3) 再次切回主机 A 时,先前保留的两条遗留记录才真正被清理
    connect_host("host-a", port_a).await;
    let outcome = manager
        .cleanup_reclaimable_for_session("rebind-s")
        .await
        .unwrap();
    assert!(outcome.retained.is_empty(), "{outcome:?}");
    assert!(outcome.removed.contains(&orphan_a.to_string()));
    assert!(outcome.removed.contains(&task_part_a.to_string()));
    {
        let a = host_a_fs.lock().unwrap();
        assert!(!a.nodes.contains_key(orphan_a));
        assert!(!a.nodes.contains_key(task_part_a));
    }
    assert!(manager
        .ledger
        .lock()
        .unwrap()
        .reclaimable
        .get(&endpoint_a.summary)
        .is_none());

    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn nested_conflicts_emit_actual_full_paths_for_files_dirs_and_publish_races() {
    use tauri::Listener;

    let h = RelayHarness::start("nested-conflict-paths", 16).await;
    let conflicts: Arc<StdMutex<Vec<Value>>> = Arc::new(StdMutex::new(Vec::new()));
    let conflicts_sink = conflicts.clone();
    let _listener = h.app.listen("transfer__event", move |ev| {
        if let Ok(v) = serde_json::from_str::<Value>(ev.payload()) {
            if v["kind"] == json!("conflict") {
                conflicts_sink.lock().unwrap().push(v);
            }
        }
    });

    {
        let mut s = h.src_fs.lock().unwrap();
        s.nodes.insert("/home/user/a".into(), MemNode::Dir);
        s.nodes.insert(
            "/home/user/a/report.txt".into(),
            MemNode::File(b"src-a".to_vec()),
        );
        s.nodes.insert("/home/user/a/sub".into(), MemNode::Dir);
        s.nodes.insert(
            "/home/user/a/sub/inner.txt".into(),
            MemNode::File(b"inner".to_vec()),
        );
        s.nodes.insert("/home/user/b".into(), MemNode::Dir);
        s.nodes.insert(
            "/home/user/b/report.txt".into(),
            MemNode::File(b"src-b".to_vec()),
        );
        s.nodes.insert(
            "/home/user/b/race.txt".into(),
            MemNode::File(b"src-race".to_vec()),
        );

        let mut d = h.dst_fs.lock().unwrap();
        d.nodes.insert("/home/user/a".into(), MemNode::Dir);
        d.nodes.insert(
            "/home/user/a/report.txt".into(),
            MemNode::File(b"dst-a".to_vec()),
        );
        d.nodes.insert("/home/user/a/sub".into(), MemNode::Dir);
        d.nodes.insert("/home/user/b".into(), MemNode::Dir);
        d.nodes.insert(
            "/home/user/b/report.txt".into(),
            MemNode::File(b"dst-b".to_vec()),
        );
        d.race_file_on_rename
            .insert("/home/user/b/race.txt".into(), b"racer".to_vec());
    }

    let id = h.submit(vec!["a", "b"], "/home/user", false).await;

    let wait_conflict_at = |idx: usize| {
        let conflicts = conflicts.clone();
        async move {
            let start = Instant::now();
            loop {
                if let Some(ev) = conflicts.lock().unwrap().get(idx).cloned() {
                    return ev;
                }
                assert!(
                    start.elapsed() < Duration::from_secs(5),
                    "timeout waiting for conflict #{idx}, seen={:?}",
                    *conflicts.lock().unwrap()
                );
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }
    };

    // 预期 6 个冲突: a(dir) -> a/report.txt(file) -> a/sub(dir) -> b(dir) -> b/race.txt(publish race) -> b/report.txt(file)
    for idx in 0..6 {
        let ev = wait_conflict_at(idx).await;
        let cid = ev["conflictId"].as_str().unwrap().to_string();
        let policy = if ev["srcKind"] == json!("dir") {
            "merge"
        } else {
            "skip"
        };
        h.manager
            .resolve_conflict(&id, &cid, json!({ "policy": policy, "applyToAll": false }))
            .await
            .unwrap();
    }

    let snap = h.wait_terminal(&id).await;
    assert_eq!(snap["stage"], json!("done-partial"), "{snap}");
    assert!(matches!(
        h.dst_fs.lock().unwrap().nodes.get("/home/user/a/sub/inner.txt"),
        Some(MemNode::File(b)) if b == b"inner"
    ));

    let seen = conflicts.lock().unwrap().clone();
    assert_eq!(seen.len(), 6, "conflict events: {seen:?}");

    let by_dst = |dst: &str| {
        seen.iter()
            .find(|e| e["dstPath"] == json!(dst))
            .unwrap_or_else(|| panic!("missing conflict for dstPath={dst}, seen={seen:?}"))
            .clone()
    };

    let c_a_report = by_dst("/home/user/a/report.txt");
    assert_eq!(c_a_report["srcPath"], json!("/home/user/a/report.txt"));
    assert_eq!(c_a_report["dstDir"], json!("/home/user/a"));
    assert_eq!(c_a_report["name"], json!("report.txt"));
    assert_eq!(c_a_report["srcKind"], json!("file"));

    let c_b_report = by_dst("/home/user/b/report.txt");
    assert_eq!(c_b_report["srcPath"], json!("/home/user/b/report.txt"));
    assert_eq!(c_b_report["dstDir"], json!("/home/user/b"));
    assert_eq!(c_b_report["name"], json!("report.txt"));
    assert_ne!(
        c_a_report["dstPath"], c_b_report["dstPath"],
        "不同子目录的同名文件冲突路径必须可区分"
    );

    let c_a_sub = by_dst("/home/user/a/sub");
    assert_eq!(c_a_sub["srcPath"], json!("/home/user/a/sub"));
    assert_eq!(c_a_sub["dstDir"], json!("/home/user/a"));
    assert_eq!(c_a_sub["name"], json!("sub"));
    assert_eq!(c_a_sub["srcKind"], json!("dir"));

    let c_b_race = by_dst("/home/user/b/race.txt");
    assert_eq!(c_b_race["srcPath"], json!("/home/user/b/race.txt"));
    assert_eq!(c_b_race["dstDir"], json!("/home/user/b"));
    assert_eq!(c_b_race["name"], json!("race.txt"));
}

#[tokio::test]
async fn cancel_during_sftp_negotiation_preserves_ssh_connection_and_checks_cancel_promptly() {
    let h = RelayHarness::start("sftp-negotiate-cancel", 8).await;
    let src_epoch = h.ssh.session_epoch("src-s").await.unwrap();
    let dst_epoch = h.ssh.session_epoch("dst-s").await.unwrap();

    {
        let mut s = h.src_fs.lock().unwrap();
        s.nodes.insert(
            "/home/user/payload.bin".into(),
            MemNode::File(b"hello-world".to_vec()),
        );
    }

    // 1) 取消发生在源端 SFTP 握手期(UnpublishedSftp 已构造):
    //    不得丢弃握手 future、不得断开 SSH、不得继续开启目标端 SFTP 或复制文件。
    h.ssh.forget_sftp("src-s").await;
    h.ssh.forget_sftp("dst-s").await;
    let entered_src = Arc::new(Notify::new());
    let release_src = Arc::new(Notify::new());
    {
        h.src_fs.lock().unwrap().sftp_handshake_gate =
            Some((entered_src.clone(), release_src.clone()));
        let mut d = h.dst_fs.lock().unwrap();
        d.sftp_subsystem_opens = 0;
        d.lstat_calls.clear();
    }

    let t1 = h.submit(vec!["payload.bin"], "/home/user", false).await;
    tokio::time::timeout(Duration::from_secs(5), entered_src.notified())
        .await
        .expect("源端未进入 SFTP 握手门闸");

    h.manager.cancel(&t1).unwrap();
    tokio::time::sleep(Duration::from_millis(60)).await;
    assert_eq!(
        h.snap(&t1).unwrap()["stage"],
        json!("cancelling"),
        "进入协商后不应提前丢弃握手 future"
    );
    assert_eq!(
        h.ssh.session_epoch("src-s").await,
        Some(src_epoch),
        "取消协商中任务绝不得杀掉源端 SSH 连接"
    );

    release_src.notify_waiters();
    let snap1 = tokio::time::timeout(Duration::from_secs(3), h.wait_terminal(&t1))
        .await
        .expect("握手完成后应及时检查取消并收敛");
    assert_eq!(snap1["stage"], json!("cancelled"), "{snap1}");
    assert_eq!(h.ssh.session_epoch("src-s").await, Some(src_epoch));
    assert_eq!(h.ssh.session_epoch("dst-s").await, Some(dst_epoch));
    {
        let d = h.dst_fs.lock().unwrap();
        assert_eq!(
            d.sftp_subsystem_opens, 0,
            "源端协商完成后已取消,不应再开启多余的目标端 SFTP 协商"
        );
        assert!(d.lstat_calls.is_empty(), "已取消任务不得开始文件操作");
        assert!(!d.nodes.contains_key("/home/user/payload.bin"));
    }
    assert_eq!(h.manager.registry_counts().0, 0);
    assert_eq!(h.manager.schedule_available_permits(), GLOBAL_CONCURRENCY);
    assert_eq!(h.manager.endpoint_sem_count(), 0);

    // 2) 取消发生在目标端 SFTP 握手期(源端命中缓存,目标端正在握手):
    //    同样不得断开目标端 SSH,握手完成后及时收敛 cancelled 且不复制文件。
    let entered_dst = Arc::new(Notify::new());
    let release_dst = Arc::new(Notify::new());
    h.dst_fs.lock().unwrap().sftp_handshake_gate = Some((entered_dst.clone(), release_dst.clone()));

    let t2 = h.submit(vec!["payload.bin"], "/home/user", false).await;
    tokio::time::timeout(Duration::from_secs(5), entered_dst.notified())
        .await
        .expect("目标端未进入 SFTP 握手门闸");

    h.manager.cancel(&t2).unwrap();
    tokio::time::sleep(Duration::from_millis(60)).await;
    assert_eq!(h.snap(&t2).unwrap()["stage"], json!("cancelling"));
    assert_eq!(
        h.ssh.session_epoch("dst-s").await,
        Some(dst_epoch),
        "取消协商中任务绝不得杀掉目标端 SSH 连接"
    );

    release_dst.notify_waiters();
    let snap2 = tokio::time::timeout(Duration::from_secs(3), h.wait_terminal(&t2))
        .await
        .expect("目标端握手完成后应及时检查取消并收敛");
    assert_eq!(snap2["stage"], json!("cancelled"), "{snap2}");
    assert_eq!(h.ssh.session_epoch("src-s").await, Some(src_epoch));
    assert_eq!(h.ssh.session_epoch("dst-s").await, Some(dst_epoch));
    assert!(
        !h.dst_fs
            .lock()
            .unwrap()
            .nodes
            .contains_key("/home/user/payload.bin"),
        "取消后不得复制文件"
    );

    // 3) 验证原代次 SSH 连接与 SFTP 通道完好无损:同一代次可直接成功完成后续复制
    let t3 = h.submit(vec!["payload.bin"], "/home/user", false).await;
    let snap3 = tokio::time::timeout(Duration::from_secs(5), h.wait_terminal(&t3))
        .await
        .expect("同代次后续复制应正常完成");
    assert_eq!(snap3["stage"], json!("done"), "{snap3}");
    assert_eq!(h.ssh.session_epoch("src-s").await, Some(src_epoch));
    assert_eq!(h.ssh.session_epoch("dst-s").await, Some(dst_epoch));
    assert!(matches!(
        h.dst_fs.lock().unwrap().nodes.get("/home/user/payload.bin"),
        Some(MemNode::File(b)) if b == b"hello-world"
    ));
}

#[tokio::test]
async fn hardlink_publish_with_temp_remove_failure_retains_ledger_reclaimable_without_retrying_final_file(
) {
    let h = RelayHarness::start("hardlink-leftover-ledger", 16).await;
    // 清空缓存以便按新配置重新协商 SSH_FXP_VERSION(声明 hardlink@openssh.com)
    h.ssh.forget_sftp("dst-s").await;
    {
        let mut s = h.src_fs.lock().unwrap();
        s.nodes.insert(
            "/home/user/report.bin".into(),
            MemNode::File(b"final-report-bytes".to_vec()),
        );
        let mut d = h.dst_fs.lock().unwrap();
        d.advertise_hardlink = true;
        d.deny_remove_nbpart = true;
    }

    let id = h.submit(vec!["report.bin"], "/home/user", false).await;
    let snap = h.wait_terminal(&id).await;
    assert_eq!(snap["stage"], json!("done"), "{snap}");
    assert_eq!(snap["files"]["done"], json!(1), "{snap}");
    assert_eq!(snap["files"]["failed"], json!(0), "{snap}");

    let leftover_part = {
        let d = h.dst_fs.lock().unwrap();
        assert!(
            matches!(
                d.nodes.get("/home/user/report.bin"),
                Some(MemNode::File(b)) if b == b"final-report-bytes"
            ),
            "正式文件必须已原子发布"
        );
        assert_eq!(
            d.hardlink_calls.len(),
            1,
            "hardlink 成功后绝不可重试发布最终文件: {:?}",
            d.hardlink_calls
        );
        assert!(d.rename_calls.is_empty(), "不得退回普通 rename");
        assert!(d.posix_rename_calls.is_empty());
        let part = d.hardlink_calls[0].0.clone();
        assert!(
            d.nodes.contains_key(&part),
            "模拟清理失败时远端确实仍存在临时链接残留: {part}"
        );
        part
    };

    // 残留临时链接必须降级保留在 reclaimable 台账并持久化到磁盘（且不在 active 中）
    let dst_summary = h
        .manager
        .ledger
        .lock()
        .unwrap()
        .reclaimable
        .keys()
        .next()
        .cloned()
        .expect("残留临时链接必须进入 reclaimable 台账");
    {
        let st = h.manager.ledger.lock().unwrap();
        assert!(
            st.active.get(&dst_summary).is_none(),
            "已完成任务的残留条目不应留在 active"
        );
        assert!(
            st.reclaimable
                .get(&dst_summary)
                .is_some_and(|v| v.contains(&leftover_part)),
            "reclaimable 应包含残留临时链接 {leftover_part}, 实际: {:?}",
            st.reclaimable
        );
    }
    let disk_body =
        std::fs::read_to_string(h.root.join("ledger").join("transfer-cleanup.json")).unwrap();
    let on_disk: HashMap<String, Vec<String>> = serde_json::from_str(&disk_body).unwrap();
    assert!(
        on_disk
            .get(&dst_summary)
            .is_some_and(|v| v.contains(&leftover_part)),
        "落盘台账必须持久化残留临时链接: {on_disk:?}"
    );

    // 后续解除删除限制并执行台账回收：仅清理临时链接，正式文件完好无损
    h.dst_fs.lock().unwrap().deny_remove_nbpart = false;
    let outcome = h
        .manager
        .cleanup_reclaimable_for_session("dst-s")
        .await
        .unwrap();
    assert_eq!(outcome.removed, vec![leftover_part.clone()]);
    assert!(outcome.retained.is_empty(), "{outcome:?}");
    {
        let d = h.dst_fs.lock().unwrap();
        assert!(!d.nodes.contains_key(&leftover_part));
        assert!(matches!(
            d.nodes.get("/home/user/report.bin"),
            Some(MemNode::File(b)) if b == b"final-report-bytes"
        ));
    }
}

#[tokio::test]
async fn alloc_part_in_root_dir_avoids_double_slash() {
    let h = RelayHarness::start("alloc-part-root", 16).await;
    let sftp = h.ssh.open_sftp("dst-s").await.unwrap();
    let part = super::alloc_part(&sftp, "/", "rootfile.bin", "task-12345678")
        .await
        .expect("root alloc_part should succeed");
    assert!(
        part.starts_with("/.rootfile.bin.nbpart-"),
        "根目录临时文件路径不得包含双斜杠: {part}"
    );
    assert!(!part.starts_with("//"), "不得出现双斜杠: {part}");
}

#[tokio::test]
async fn stream_pipe_wakes_immediately_on_cancel_during_stalled_read() {
    use tokio::io::{AsyncRead, ReadBuf};

    struct StalledReader;
    impl AsyncRead for StalledReader {
        fn poll_read(
            self: std::pin::Pin<&mut Self>,
            _cx: &mut std::task::Context<'_>,
            _buf: &mut ReadBuf<'_>,
        ) -> std::task::Poll<std::io::Result<()>> {
            std::task::Poll::Pending
        }
    }

    let task = Arc::new(Task::for_test("cancel-stalled-read"));
    let task_cancel = task.clone();
    let cancel_driver = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(25)).await;
        task_cancel.request_cancel();
    });

    let started = std::time::Instant::now();
    let res = tokio::time::timeout(
        Duration::from_secs(1),
        super::engine::stream_pipe(StalledReader, Vec::<u8>::new(), Some(1024), &task),
    )
    .await
    .expect("stream_pipe 必须在阻塞读期间立即响应取消");
    cancel_driver.await.unwrap();
    assert_eq!(res, Err(super::engine::StreamError::Cancelled));
    assert!(started.elapsed() < Duration::from_millis(300));
}
