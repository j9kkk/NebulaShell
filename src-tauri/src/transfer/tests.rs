// 原 transfer.rs 内联单测迁出 + 台账并发落盘、并发管道拷贝与终态守卫单测。

use super::engine::stream_pipe;
use super::task::{is_terminal_stage, Task};
use super::{
    classify, join_base, join_remote, parent_of, Kind, TransferManager, ENDPOINT_SEM_SWEEP_INTERVAL,
};
use crate::config::Store;
use crate::ssh::SshService;
use russh_sftp::protocol::FileAttributes;
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::AsyncWriteExt;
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
    task.settle_final(true);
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
                manager.ledger_add(&summary, &path).await;
                if i % 2 == 1 {
                    manager.ledger_remove(&summary, &path).await;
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
    let in_memory = manager.ledger.lock().unwrap().clone();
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
        stream_pipe(data.as_slice(), &mut out, data.len() as u64, &task),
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
        stream_pipe(reader, &mut out, 16 * 1024 * 1024, &task),
    )
    .await
    .expect("取消后 stream_pipe 未及时退出(疑似管道死锁)");
    assert_eq!(res, Err("__cancelled__".to_string()));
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
