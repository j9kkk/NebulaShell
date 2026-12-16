// 原 transfer.rs 内联单测迁出 + 台账并发落盘、并发管道拷贝与终态守卫单测。

use super::engine::stream_pipe;
use super::task::{is_terminal_stage, Task};
use super::{classify, join_base, join_remote, parent_of, Kind, TransferManager};
use crate::config::Store;
use crate::ssh::SshService;
use russh_sftp::protocol::FileAttributes;
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::AsyncWriteExt;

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
