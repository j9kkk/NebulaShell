//! SFTP 分段下载与 SSH→SFTP 通道缓存并发的回归测试。
//!
//! 夹具（进程内 mock sshd + `russh_sftp` 服务端）在 `sftp_mock.rs`，覆盖：
//! - ≥8 MiB 并发分段下载按偏移逐字节一致（4 段各自 seek 到本段起点）；
//! - 并发段失败 / 取消立即中止其余段，且不残留半成品本地文件；
//! - 串行下载失败分支同样清理本地文件（`.await` 删除）；
//! - `cached_sftp` / `open_sftp` 并发无死锁，epoch 变更时旧通道被关闭且不入缓存。
use crate::sftp_mock::*;
use serde_json::json;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

// ───────────────────────── AC1：分段下载 ─────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn large_download_reads_every_chunk_at_its_own_offset() {
    // 8 MiB + 777 字节：跨过并发阈值，且段边界不落在 64 KiB 读缓冲的整数倍上，
    // 能同时检验首/末段的偏移与边界截断。旧实现 4 段都从偏移 0 读，
    // 本地文件每个区段都是文件开头，逐字节比对必然失败。
    let len = 8 * MIB + 777;
    let data = Arc::new(pattern(len));
    let fx = Fixture::start(MockSftpOpts {
        data: data.clone(),
        ..Default::default()
    })
    .await;
    let sftp = fx.open_sftp().await;
    let local = fx.local("big.bin");

    let result = tokio::time::timeout(
        Duration::from_secs(30),
        crate::sftp::download(
            sftp,
            fx.app.clone(),
            fx.sid.clone(),
            "/remote/big.bin",
            local.to_str().unwrap(),
            "download",
            None,
            None,
        ),
    )
    .await
    .expect("下载超时")
    .expect("下载失败");

    assert_eq!(result["bytes"], json!(len));
    assert_eq!(result["localPath"], json!(local.to_string_lossy()));
    let written = std::fs::read(&local).expect("本地文件");
    assert_eq!(written.len(), data.len() as usize, "本地文件长度");
    assert!(written == *data, "多段远端内容必须按偏移字节级 100% 一致");
    // 确实走了并发分段（每段各自打开句柄 => 4 次 open 不会多出整文件读）
    let reads = fx.observed.reads.load(Ordering::SeqCst);
    assert!(
        reads >= (len as usize).div_ceil(64 * 1024),
        "读取次数 {reads}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn parallel_download_failure_aborts_other_chunks_and_removes_partial_file() {
    let len = 8 * MIB;
    let fx = Fixture::start(MockSftpOpts {
        data: Arc::new(pattern(len)),
        // 最后一段（偏移 6 MiB 起）第一个 READ 就失败
        fail_from: Some(6 * MIB),
        read_delay: Duration::from_millis(10),
        ..Default::default()
    })
    .await;
    let sftp = fx.open_sftp().await;
    let local = fx.local("broken.bin");

    let result = tokio::time::timeout(
        Duration::from_secs(20),
        crate::sftp::download(
            sftp,
            fx.app.clone(),
            fx.sid.clone(),
            "/remote/broken.bin",
            local.to_str().unwrap(),
            "download",
            None,
            None,
        ),
    )
    .await
    .expect("下载超时（失败分段没有立刻中止其余段）");
    assert!(result.is_err(), "分段失败必须报错,实际: {result:?}");
    assert!(
        !local.exists(),
        "分段失败后不能残留半成品本地文件: {}",
        local.display()
    );
    let reads = fx.observed.reads.load(Ordering::SeqCst);
    assert!(
        reads < (len as usize).div_ceil(64 * 1024),
        "失败后其余分段必须被中止,不应把整文件读完(reads={reads})"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn parallel_download_cancel_stops_remaining_chunks_and_removes_partial_file() {
    let len = 8 * MIB;
    let fx = Fixture::start(MockSftpOpts {
        data: Arc::new(pattern(len)),
        read_delay: Duration::from_millis(10),
        ..Default::default()
    })
    .await;
    let sftp = fx.open_sftp().await;
    let local = fx.local("cancelled.bin");

    let cancel = Arc::new(AtomicBool::new(false));
    let cancel_flag = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(120)).await;
        cancel_flag.store(true, Ordering::Release);
    });

    let result = tokio::time::timeout(
        Duration::from_secs(20),
        crate::sftp::download(
            sftp,
            fx.app.clone(),
            fx.sid.clone(),
            "/remote/cancelled.bin",
            local.to_str().unwrap(),
            "download",
            None,
            Some(cancel.clone()),
        ),
    )
    .await
    .expect("取消后下载没有及时返回");
    let value = result.expect("取消应返回 cancelled 回包而不是错误");
    assert_eq!(value["cancelled"], json!(true));
    assert!(!local.exists(), "取消后不能残留半成品本地文件");
    let reads = fx.observed.reads.load(Ordering::SeqCst);
    assert!(
        reads < (len as usize).div_ceil(64 * 1024),
        "取消后其余分段必须被中止(reads={reads})"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn serial_download_failure_removes_partial_file() {
    // < 8 MiB 走串行路径：旧实现失败分支的 remove_file 没 .await(future 根本没跑),
    // 半成品会留在本地。
    let len = 1 * MIB;
    let fx = Fixture::start(MockSftpOpts {
        data: Arc::new(pattern(len)),
        fail_from: Some(512 * 1024),
        ..Default::default()
    })
    .await;
    let sftp = fx.open_sftp().await;
    let local = fx.local("serial-broken.bin");

    let result = tokio::time::timeout(
        Duration::from_secs(20),
        crate::sftp::download(
            sftp,
            fx.app.clone(),
            fx.sid.clone(),
            "/remote/serial.bin",
            local.to_str().unwrap(),
            "download",
            None,
            None,
        ),
    )
    .await
    .expect("串行下载超时");
    assert!(result.is_err(), "串行读失败必须报错,实际: {result:?}");
    assert!(
        !local.exists(),
        "串行下载失败后不能残留半成品本地文件: {}",
        local.display()
    );
}

// ───────────────────────── AC2：SFTP 通道缓存并发 ─────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_cached_and_open_sftp_never_deadlock_and_share_one_channel() {
    let fx = Fixture::start(MockSftpOpts::default()).await;
    let ssh = fx.ssh.clone();
    let sid = fx.sid.clone();

    // 交错并发：一半任务 open_sftp、一半任务走 cached_sftp（缓存校验路径）。
    // 旧实现 cached_sftp 用 join!(sftp_sessions, sessions) 同时拿两把锁，
    // 与 open_sftp 的「持 sftp_sessions 再取 sessions」构成 AB-BA 死锁。
    let mut tasks = Vec::new();
    for i in 0..12 {
        let ssh = ssh.clone();
        let sid = sid.clone();
        tasks.push(tokio::spawn(async move {
            if i % 2 == 0 {
                ssh.open_sftp(&sid).await.map_err(|e| e.to_string())
            } else {
                ssh.cached_sftp(&sid)
                    .await
                    .ok_or_else(|| "缓存未命中".to_string())
            }
        }));
    }

    let joined = tokio::time::timeout(Duration::from_secs(8), async {
        let mut out = Vec::new();
        for t in tasks {
            out.push(t.await.expect("任务 panic"));
        }
        out
    })
    .await
    .expect("cached_sftp / open_sftp 并发死锁（超时）");

    let mut first: Option<Arc<russh_sftp::client::SftpSession>> = None;
    for (i, r) in joined.into_iter().enumerate() {
        // 奇数任务是 cached_sftp：缓存尚未预热时可能未命中，属正常；
        // 但偶数任务的 open_sftp 必须全部成功。
        match r {
            Ok(ch) => {
                if let Some(prev) = &first {
                    assert!(
                        Arc::ptr_eq(prev, &ch),
                        "第 {i} 个任务拿到的不是同一条缓存通道"
                    );
                } else {
                    first = Some(ch);
                }
            }
            Err(e) => assert!(i % 2 == 1, "open_sftp 不应失败: {e}"),
        }
    }
    assert_eq!(
        fx.observed.subsystems.load(Ordering::SeqCst),
        1,
        "同一会话并发未命中只应协商一次 sftp 子系统"
    );
    assert!(ssh.cached_sftp(&sid).await.is_some(), "通道应已入缓存");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn epoch_change_during_negotiation_closes_old_channel_and_skips_cache() {
    let fx = Fixture::start(MockSftpOpts {
        // 协商期间连接代次被替换：epoch 不一致时旧通道必须关闭且不入缓存
        subsystem_delay: Duration::from_millis(500),
        ..Default::default()
    })
    .await;
    let ssh = fx.ssh.clone();
    let sid = fx.sid.clone();

    let stale = {
        let ssh = ssh.clone();
        let sid = sid.clone();
        tokio::spawn(async move { ssh.open_sftp(&sid).await })
    };
    // 等在途协商真的发出 sftp 子系统请求（服务端已开始 500ms 延迟）
    assert!(
        wait_until(Duration::from_secs(3), || {
            fx.observed.subsystems.load(Ordering::SeqCst) == 1
        })
        .await,
        "陈旧的 open_sftp 没有发出子系统请求"
    );
    // 协商中途同 sessionId 被新一代连接接管（旧连接仍在，只换代次）
    let old_epoch = ssh.session_epoch(&sid).await.expect("会话应仍在");
    let new_epoch = ssh
        .replace_session_epoch_for_test(&sid, old_epoch + 1000)
        .await
        .expect("会话应存在");
    assert_eq!(new_epoch, old_epoch);
    assert_eq!(ssh.session_epoch(&sid).await, Some(old_epoch + 1000));

    let stale_result = tokio::time::timeout(Duration::from_secs(10), stale)
        .await
        .expect("旧的 open_sftp 一直不返回（疑似持锁等待/死锁）")
        .expect("任务 panic");
    assert_eq!(
        stale_result.err().as_deref(),
        Some("会话连接已变化,请重试"),
        "epoch 不一致必须报错而不是把旧通道交给调用方"
    );
    assert!(
        !ssh.sftp_sessions.lock().await.contains_key(&sid),
        "epoch 变更时旧通道绝不能入缓存"
    );
    assert!(
        ssh.cached_sftp(&sid).await.is_none(),
        "缓存读取也必须认为未命中"
    );
    // 旧通道真的被关掉（客户端 close → 子系统通道 EOF），不是只丢进缓存占位
    assert!(
        wait_until(Duration::from_secs(3), || {
            fx.observed.subsystem_eofs.load(Ordering::SeqCst) >= 1
        })
        .await,
        "epoch 不一致时旧 sftp 通道必须被关闭"
    );

    // 新代次下同一会话重新协商成功并入缓存
    let fresh = tokio::time::timeout(Duration::from_secs(10), ssh.open_sftp(&sid))
        .await
        .expect("新代次 open_sftp 超时")
        .expect("新代次 open_sftp 失败");
    assert!(ssh.cached_sftp(&sid).await.is_some());
    assert!(Arc::ptr_eq(&fresh, &ssh.cached_sftp(&sid).await.unwrap()));
    assert_eq!(fx.observed.subsystems.load(Ordering::SeqCst), 2);

    // 缓存条目的代次与会话不一致时 cached_sftp 必须视为未命中（丢弃重建）
    drop(fresh);
    {
        let mut cache = ssh.sftp_sessions.lock().await;
        cache.get_mut(&sid).unwrap().0 = old_epoch;
    }
    assert!(
        ssh.cached_sftp(&sid).await.is_none(),
        "缓存代次与会话不一致必须判为未命中"
    );
}

// ───────────────────────── 递归删除目录错误处理 ─────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn recursive_remove_returns_error_when_rmdir_fails_after_contents_deleted() {
    use std::collections::{HashMap, HashSet};
    let mut dirs = HashMap::new();
    dirs.insert(
        "/root".to_string(),
        vec![("a.txt".to_string(), false), ("sub".to_string(), true)],
    );
    dirs.insert("/root/sub".to_string(), vec![]);
    let mut fail_rmdir = HashSet::new();
    fail_rmdir.insert("/root".to_string());

    let fx = Fixture::start(MockSftpOpts {
        dirs,
        fail_rmdir,
        ..Default::default()
    })
    .await;
    let sftp = fx.open_sftp().await;

    let res = crate::sftp::remove(&sftp, "/root", true, true).await;
    let err = res.expect_err("目录内容删完但 remove_dir 失败时绝不能返回 Ok(())");
    assert!(
        err.contains("/root"),
        "错误信息应包含失败的目录路径，实际: {err}"
    );
    assert_eq!(
        *fx.observed.removed_files.lock().unwrap(),
        vec!["/root/a.txt".to_string()]
    );
    assert_eq!(
        *fx.observed.removed_dirs.lock().unwrap(),
        vec!["/root/sub".to_string()]
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn recursive_remove_continues_best_effort_cleanup_after_rmdir_failure() {
    use std::collections::{HashMap, HashSet};
    // 栈式遍历先 pop sub_ok 再 pop sub_fail → to_rmdir = [/root, /root/sub_ok, /root/sub_fail]
    // 反转执行顺序为 /root/sub_fail（先失败）→ /root/sub_ok（失败后仍继续清理）→ /root。
    let mut dirs = HashMap::new();
    dirs.insert(
        "/root".to_string(),
        vec![("sub_fail".to_string(), true), ("sub_ok".to_string(), true)],
    );
    dirs.insert("/root/sub_ok".to_string(), vec![]);
    dirs.insert("/root/sub_fail".to_string(), vec![]);
    let mut fail_rmdir = HashSet::new();
    fail_rmdir.insert("/root/sub_fail".to_string());
    fail_rmdir.insert("/root".to_string());

    let fx = Fixture::start(MockSftpOpts {
        dirs,
        fail_rmdir,
        ..Default::default()
    })
    .await;
    let sftp = fx.open_sftp().await;

    let err = crate::sftp::remove(&sftp, "/root", true, true)
        .await
        .expect_err("存在目录删除失败必须返回 Err");
    assert!(
        err.contains("共 2 次操作失败"),
        "多处失败应汇总失败计数，实际: {err}"
    );
    let attempts = fx.observed.rmdir_attempts.lock().unwrap().clone();
    assert_eq!(
        attempts,
        vec![
            "/root/sub_fail".to_string(),
            "/root/sub_ok".to_string(),
            "/root".to_string(),
        ],
        "必须先触发 sub_fail 失败，再继续尝试删除兄弟目录 sub_ok 与父目录 /root"
    );
    let removed_dirs = fx.observed.removed_dirs.lock().unwrap().clone();
    assert_eq!(
        removed_dirs,
        vec!["/root/sub_ok".to_string()],
        "单个目录 rmdir 失败后仍应尽力清理兄弟目录"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn recursive_remove_succeeds_when_all_files_and_dirs_removed() {
    use std::collections::HashMap;
    let mut dirs = HashMap::new();
    dirs.insert(
        "/root".to_string(),
        vec![("a.txt".to_string(), false), ("sub".to_string(), true)],
    );
    dirs.insert("/root/sub".to_string(), vec![("b.txt".to_string(), false)]);

    let fx = Fixture::start(MockSftpOpts {
        dirs,
        ..Default::default()
    })
    .await;
    let sftp = fx.open_sftp().await;

    crate::sftp::remove(&sftp, "/root", true, true)
        .await
        .expect("全部内容与目录均删除成功应返回 Ok(())");
    assert_eq!(
        *fx.observed.removed_files.lock().unwrap(),
        vec!["/root/a.txt".to_string(), "/root/sub/b.txt".to_string()]
    );
    assert_eq!(
        *fx.observed.removed_dirs.lock().unwrap(),
        vec!["/root/sub".to_string(), "/root".to_string()]
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sftp_remove_timeout_does_not_replay_and_invalidates_only_original_epoch() {
    use std::collections::HashMap;
    use std::sync::Mutex as StdMutex;
    let mut dirs = HashMap::new();
    dirs.insert("/root".to_string(), vec![]);

    let fx = Fixture::start(MockSftpOpts {
        dirs,
        // 服务端 3s 后才响应 rmdir，而客户端 SFTP 超时设为 1s → 稳定触发 Timeout
        rmdir_delay: Duration::from_secs(3),
        ..Default::default()
    })
    .await;
    let sftp = fx.open_sftp().await;
    sftp.set_timeout(1);
    let orig_epoch = fx.ssh.session_epoch(&fx.sid).await.expect("会话应存在");

    let store = Arc::new(crate::config::Store::load_plain(fx.dir.clone()));
    let remote_targets = crate::ssh::RemoteTargets::default();
    let state = crate::state::AppState {
        store: store.clone(),
        ssh: fx.ssh.clone(),
        rdp: crate::rdp::RdpService::new(store.clone(), fx.ssh.clone()),
        vnc: crate::vnc::VncService::new(store.clone(), fx.ssh.clone()),
        forwards: crate::forward::ForwardService::new(remote_targets),
        transfers: Arc::new(crate::transfer::TransferManager::new(
            fx.ssh.clone(),
            fx.dir.join("ledger"),
        )),
        transfer_aborts: Arc::new(StdMutex::new(HashMap::new())),
        force_exit: AtomicBool::new(false),
        monitors: StdMutex::new(HashMap::new()),
        logs: StdMutex::new(HashMap::new()),
        log_hosts: StdMutex::new(HashMap::new()),
        ai_aborts: Arc::new(StdMutex::new(HashMap::new())),
        batch_aborts: Arc::new(StdMutex::new(HashMap::new())),
        test_results: Arc::new(StdMutex::new(HashMap::new())),
        test_mode: true,
        ai_threads: Arc::new(crate::ai_threads::AiThreads::load(fx.dir.join("threads"))),
        updater: Default::default(),
    };

    let res = crate::commands::nebula_invoke_generic(
        fx.app.clone(),
        &state,
        "sftp:remove".to_string(),
        json!({
            "sessionId": fx.sid,
            "path": "/root",
            "isDir": true,
            "recursive": true,
        }),
    )
    .await
    .expect("sftp:remove 应返回失败信封");

    assert_eq!(res["ok"], json!(false), "rmdir 超时必须返回失败信封: {res}");
    assert!(
        res["error"].as_str().unwrap_or("").contains("Timeout"),
        "错误应保留 Timeout 原因: {res}"
    );
    assert_eq!(
        fx.observed.rmdir_attempts.lock().unwrap().len(),
        1,
        "rmdir 响应超时后绝不能自动重放第二次删除"
    );
    assert_eq!(
        fx.observed.subsystems.load(Ordering::SeqCst),
        1,
        "超时后不应立即重连子系统重放删除"
    );
    assert!(
        fx.ssh.cached_sftp(&fx.sid).await.is_none(),
        "超时后原 epoch 的僵死 SFTP 缓存应被按代次清理"
    );

    // 验证按代次清理不会误伤新一代连接的 SFTP 缓存
    fx.ssh
        .replace_session_epoch_for_test(&fx.sid, orig_epoch + 10)
        .await
        .expect("会话应存在");
    let fresh = fx.open_sftp().await;
    fx.ssh.forget_sftp_if_epoch(&fx.sid, orig_epoch).await;
    let still_cached = fx
        .ssh
        .cached_sftp(&fx.sid)
        .await
        .expect("旧 epoch 的 forget_sftp_if_epoch 不得清理新代次缓存");
    assert!(Arc::ptr_eq(&fresh, &still_cached));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sftp_remove_still_invalidates_epoch_when_timeout_follows_permission_error() {
    use std::collections::{HashMap, HashSet};
    use std::sync::Mutex as StdMutex;
    // 栈式遍历反转后 rmdir 顺序: /root/sub_perm（先权限拒绝）→ /root/sub_slow（后超时）→ /root
    let mut dirs = HashMap::new();
    dirs.insert(
        "/root".to_string(),
        vec![
            ("sub_perm".to_string(), true),
            ("sub_slow".to_string(), true),
        ],
    );
    dirs.insert("/root/sub_perm".to_string(), vec![]);
    dirs.insert("/root/sub_slow".to_string(), vec![]);
    let mut fail_rmdir = HashSet::new();
    fail_rmdir.insert("/root/sub_perm".to_string());
    let mut delay_rmdir_paths = HashMap::new();
    delay_rmdir_paths.insert("/root/sub_slow".to_string(), Duration::from_secs(3));

    let fx = Fixture::start(MockSftpOpts {
        dirs,
        fail_rmdir,
        delay_rmdir_paths,
        ..Default::default()
    })
    .await;
    let sftp = fx.open_sftp().await;
    sftp.set_timeout(1);

    let store = Arc::new(crate::config::Store::load_plain(fx.dir.clone()));
    let state = crate::state::AppState {
        store: store.clone(),
        ssh: fx.ssh.clone(),
        rdp: crate::rdp::RdpService::new(store.clone(), fx.ssh.clone()),
        vnc: crate::vnc::VncService::new(store.clone(), fx.ssh.clone()),
        forwards: crate::forward::ForwardService::new(crate::ssh::RemoteTargets::default()),
        transfers: Arc::new(crate::transfer::TransferManager::new(
            fx.ssh.clone(),
            fx.dir.join("ledger"),
        )),
        transfer_aborts: Arc::new(StdMutex::new(HashMap::new())),
        force_exit: AtomicBool::new(false),
        monitors: StdMutex::new(HashMap::new()),
        logs: StdMutex::new(HashMap::new()),
        log_hosts: StdMutex::new(HashMap::new()),
        ai_aborts: Arc::new(StdMutex::new(HashMap::new())),
        batch_aborts: Arc::new(StdMutex::new(HashMap::new())),
        test_results: Arc::new(StdMutex::new(HashMap::new())),
        test_mode: true,
        ai_threads: Arc::new(crate::ai_threads::AiThreads::load(fx.dir.join("threads"))),
        updater: Default::default(),
    };

    let res = crate::commands::nebula_invoke_generic(
        fx.app.clone(),
        &state,
        "sftp:remove".to_string(),
        json!({
            "sessionId": fx.sid,
            "path": "/root",
            "isDir": true,
            "recursive": true,
        }),
    )
    .await
    .expect("应返回失败信封");

    assert_eq!(res["ok"], json!(false), "组合失败应返回失败信封: {res}");
    let err = res["error"].as_str().unwrap_or("");
    assert!(
        err.contains("/root/sub_perm"),
        "首个错误应保留先发生的权限错误，实际: {err}"
    );
    assert!(
        fx.ssh.cached_sftp(&fx.sid).await.is_none(),
        "即使首错是权限拒绝，后续命中 Timeout 后也必须按原 epoch 失效 SFTP 缓存"
    );
    assert_eq!(
        fx.observed.subsystems.load(Ordering::SeqCst),
        1,
        "不得自动重连子系统重放删除"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sftp_remove_does_not_replay_when_remote_deleted_before_response_timeout() {
    use std::collections::HashMap;
    use std::sync::Mutex as StdMutex;
    let mut dirs = HashMap::new();
    dirs.insert("/root".to_string(), vec![]);

    let fx = Fixture::start(MockSftpOpts {
        dirs,
        rmdir_delay: Duration::from_secs(3),
        // 服务端实际已完成删除后再延迟回包，客户端 1s 超时未收到确认
        rmdir_apply_before_delay: true,
        ..Default::default()
    })
    .await;
    let sftp = fx.open_sftp().await;
    sftp.set_timeout(1);

    let store = Arc::new(crate::config::Store::load_plain(fx.dir.clone()));
    let state = crate::state::AppState {
        store: store.clone(),
        ssh: fx.ssh.clone(),
        rdp: crate::rdp::RdpService::new(store.clone(), fx.ssh.clone()),
        vnc: crate::vnc::VncService::new(store.clone(), fx.ssh.clone()),
        forwards: crate::forward::ForwardService::new(crate::ssh::RemoteTargets::default()),
        transfers: Arc::new(crate::transfer::TransferManager::new(
            fx.ssh.clone(),
            fx.dir.join("ledger"),
        )),
        transfer_aborts: Arc::new(StdMutex::new(HashMap::new())),
        force_exit: AtomicBool::new(false),
        monitors: StdMutex::new(HashMap::new()),
        logs: StdMutex::new(HashMap::new()),
        log_hosts: StdMutex::new(HashMap::new()),
        ai_aborts: Arc::new(StdMutex::new(HashMap::new())),
        batch_aborts: Arc::new(StdMutex::new(HashMap::new())),
        test_results: Arc::new(StdMutex::new(HashMap::new())),
        test_mode: true,
        ai_threads: Arc::new(crate::ai_threads::AiThreads::load(fx.dir.join("threads"))),
        updater: Default::default(),
    };

    let res = crate::commands::nebula_invoke_generic(
        fx.app.clone(),
        &state,
        "sftp:remove".to_string(),
        json!({
            "sessionId": fx.sid,
            "path": "/root",
            "isDir": true,
            "recursive": true,
        }),
    )
    .await
    .expect("应返回失败信封");

    assert_eq!(res["ok"], json!(false));
    assert!(res["error"].as_str().unwrap_or("").contains("Timeout"));
    assert_eq!(
        *fx.observed.removed_dirs.lock().unwrap(),
        vec!["/root".to_string()],
        "远端实际已执行删除"
    );
    assert_eq!(
        fx.observed.rmdir_attempts.lock().unwrap().len(),
        1,
        "远端已删但确认超时时，客户端只允许发出 1 次删除请求，绝不得重放"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sftp_remove_failure_does_not_evict_rebuilt_sftp_instance_in_same_epoch() {
    use std::collections::HashMap;
    use std::sync::Mutex as StdMutex;
    let mut dirs = HashMap::new();
    dirs.insert("/root".to_string(), vec![]);

    let fx = Fixture::start(MockSftpOpts {
        dirs,
        rmdir_delay: Duration::from_secs(3),
        ..Default::default()
    })
    .await;
    let sftp_old = fx.open_sftp().await;
    sftp_old.set_timeout(1);

    let store = Arc::new(crate::config::Store::load_plain(fx.dir.clone()));
    let state = Arc::new(crate::state::AppState {
        store: store.clone(),
        ssh: fx.ssh.clone(),
        rdp: crate::rdp::RdpService::new(store.clone(), fx.ssh.clone()),
        vnc: crate::vnc::VncService::new(store.clone(), fx.ssh.clone()),
        forwards: crate::forward::ForwardService::new(crate::ssh::RemoteTargets::default()),
        transfers: Arc::new(crate::transfer::TransferManager::new(
            fx.ssh.clone(),
            fx.dir.join("ledger"),
        )),
        transfer_aborts: Arc::new(StdMutex::new(HashMap::new())),
        force_exit: AtomicBool::new(false),
        monitors: StdMutex::new(HashMap::new()),
        logs: StdMutex::new(HashMap::new()),
        log_hosts: StdMutex::new(HashMap::new()),
        ai_aborts: Arc::new(StdMutex::new(HashMap::new())),
        batch_aborts: Arc::new(StdMutex::new(HashMap::new())),
        test_results: Arc::new(StdMutex::new(HashMap::new())),
        test_mode: true,
        ai_threads: Arc::new(crate::ai_threads::AiThreads::load(fx.dir.join("threads"))),
        updater: Default::default(),
    });

    // 在途发起旧通道的 sftp:remove（将于 ~1s 后超时）
    let rm_app = fx.app.clone();
    let rm_state = state.clone();
    let rm_sid = fx.sid.clone();
    let rm_task = tokio::spawn(async move {
        crate::commands::nebula_invoke_generic(
            rm_app,
            &rm_state,
            "sftp:remove".to_string(),
            json!({
                "sessionId": rm_sid,
                "path": "/root",
                "isDir": true,
                "recursive": true,
            }),
        )
        .await
        .expect("应返回失败信封")
    });

    assert!(
        wait_until(Duration::from_secs(3), || {
            fx.observed.rmdir_attempts.lock().unwrap().len() == 1
        })
        .await,
        "旧删除请求应已发出 rmdir"
    );

    // 同一连接 epoch 内，其他请求重建了全新的 SFTP 通道实例
    fx.ssh.forget_sftp(&fx.sid).await;
    let sftp_new = fx.open_sftp().await;
    assert!(!Arc::ptr_eq(&sftp_old, &sftp_new));

    // 等待旧删除请求超时返回：forget_sftp_if_match 不得误删同 epoch 的新实例
    let res = rm_task.await.expect("任务不应 panic");
    assert_eq!(res["ok"], json!(false));
    assert!(res["error"].as_str().unwrap_or("").contains("Timeout"));

    let cached = fx
        .ssh
        .cached_sftp(&fx.sid)
        .await
        .expect("同 epoch 已重建的新 SFTP 实例绝不能被旧删除的超时报错误删");
    assert!(Arc::ptr_eq(&cached, &sftp_new));
}

fn app_state_for_sftp_fx(fx: &Fixture) -> Arc<crate::state::AppState> {
    use std::collections::HashMap;
    use std::sync::Mutex as StdMutex;
    let store = Arc::new(crate::config::Store::load_plain(fx.dir.clone()));
    Arc::new(crate::state::AppState {
        store: store.clone(),
        ssh: fx.ssh.clone(),
        rdp: crate::rdp::RdpService::new(store.clone(), fx.ssh.clone()),
        vnc: crate::vnc::VncService::new(store.clone(), fx.ssh.clone()),
        forwards: crate::forward::ForwardService::new(crate::ssh::RemoteTargets::default()),
        transfers: Arc::new(crate::transfer::TransferManager::new(
            fx.ssh.clone(),
            fx.dir.join("ledger"),
        )),
        transfer_aborts: Arc::new(StdMutex::new(HashMap::new())),
        force_exit: AtomicBool::new(false),
        monitors: StdMutex::new(HashMap::new()),
        logs: StdMutex::new(HashMap::new()),
        log_hosts: StdMutex::new(HashMap::new()),
        ai_aborts: Arc::new(StdMutex::new(HashMap::new())),
        batch_aborts: Arc::new(StdMutex::new(HashMap::new())),
        test_results: Arc::new(StdMutex::new(HashMap::new())),
        test_mode: true,
        ai_threads: Arc::new(crate::ai_threads::AiThreads::load(fx.dir.join("threads"))),
        updater: Default::default(),
    })
}

/// 任务 4：只读操作（sftp:list）在同 epoch 下命中通道死亡特征时自动清理并重试 1 次；
/// 若重试仍失败，错误信息必须同时保留首次失败原因与重试失败原因，绝不吞掉真实二次错误。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sftp_readonly_retry_preserves_both_initial_and_retry_error_reasons() {
    use std::collections::HashMap;
    let mut dirs = HashMap::new();
    dirs.insert("/root".to_string(), vec![]);

    let fx = Fixture::start(MockSftpOpts {
        dirs,
        opendir_first_delay: Duration::from_secs(3),
        fail_opendir_after_first: true,
        ..Default::default()
    })
    .await;
    let sftp = fx.open_sftp().await;
    sftp.set_timeout(1);
    let state = app_state_for_sftp_fx(&fx);

    let res = crate::commands::nebula_invoke_generic(
        fx.app.clone(),
        &state,
        "sftp:list".to_string(),
        json!({ "sessionId": fx.sid, "path": "/root" }),
    )
    .await
    .expect("应返回失败信封");

    assert_eq!(res["ok"], json!(false), "二次失败应返回失败信封: {res}");
    let err = res["error"].as_str().unwrap_or("");
    assert!(
        err.contains("首次失败:") && err.contains("Timeout"),
        "错误信息必须保留首次超时原因: {err}"
    );
    assert!(
        err.contains("重试失败:") && (err.contains("Permission") || err.contains("permission")),
        "错误信息必须保留二次真实失败原因，不得覆盖为首次错误: {err}"
    );
    assert_eq!(
        fx.observed.opendir_attempts.lock().unwrap().len(),
        2,
        "只读操作在同 epoch 下应精确重试 1 次"
    );
    assert_eq!(
        fx.observed.subsystems.load(Ordering::SeqCst),
        2,
        "应在同 epoch 下重开一次 SFTP 子系统"
    );
}

/// 任务 4：只读操作（sftp:list）在途超时期间发生同 SID 换代（epoch 变化），
/// 不得误清理新连接缓存，也不得把旧请求重试到新一代连接上，且错误保留两次失败原因。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sftp_readonly_retry_does_not_retry_across_epoch_replacement() {
    use std::collections::HashMap;
    let mut dirs = HashMap::new();
    dirs.insert("/root".to_string(), vec![]);

    let fx = Fixture::start(MockSftpOpts {
        dirs,
        opendir_first_delay: Duration::from_secs(3),
        ..Default::default()
    })
    .await;
    let sftp_old = fx.open_sftp().await;
    sftp_old.set_timeout(1);
    let orig_epoch = fx.ssh.session_epoch(&fx.sid).await.expect("会话应存在");
    let state = app_state_for_sftp_fx(&fx);

    let notified = fx.observed.op_entered.notified();
    tokio::pin!(notified);
    notified.as_mut().enable();

    let list_app = fx.app.clone();
    let list_state = state.clone();
    let list_sid = fx.sid.clone();
    let list_task = tokio::spawn(async move {
        crate::commands::nebula_invoke_generic(
            list_app,
            &list_state,
            "sftp:list".to_string(),
            json!({ "sessionId": list_sid, "path": "/root" }),
        )
        .await
        .expect("应返回失败信封")
    });

    tokio::time::timeout(Duration::from_secs(3), notified)
        .await
        .expect("旧只读请求应已发出 opendir");

    // 同 SID 换代为新 epoch 并建立新一代 SFTP 缓存
    fx.ssh
        .replace_session_epoch_for_test(&fx.sid, orig_epoch + 10)
        .await
        .expect("换代应成功");
    let sftp_new = fx.open_sftp().await;
    assert!(!Arc::ptr_eq(&sftp_old, &sftp_new));

    let res = list_task.await.expect("任务不应 panic");
    assert_eq!(res["ok"], json!(false), "换代后不得误重试成功: {res}");
    let err = res["error"].as_str().unwrap_or("");
    assert!(
        err.contains("首次失败:") && err.contains("Timeout"),
        "应保留首次失败原因: {err}"
    );
    assert!(
        err.contains("重试建连失败:") && err.contains("换代"),
        "应明确指出会话已换代取消重试: {err}"
    );
    assert_eq!(
        fx.observed.opendir_attempts.lock().unwrap().len(),
        1,
        "同 SID 换代后绝不得在新连接上重试旧只读请求"
    );
    let cached = fx
        .ssh
        .cached_sftp(&fx.sid)
        .await
        .expect("新 epoch 的 SFTP 缓存不得被旧请求误删");
    assert!(Arc::ptr_eq(&cached, &sftp_new));
}

/// 任务 4：非幂等变更操作（mkdir / rename / writeText）超时绝不自动重放，
/// 且按 `(epoch, Arc::ptr_eq)` 条件清理缓存，不误伤同 epoch 已重建的新实例。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sftp_mutations_never_replay_on_timeout_and_evict_only_matching_instance() {
    // 1) sftp:mkdir 超时不重放 + 不误删同 epoch 新重建实例
    {
        let fx = Fixture::start(MockSftpOpts {
            mkdir_delay: Duration::from_secs(3),
            ..Default::default()
        })
        .await;
        let sftp_old = fx.open_sftp().await;
        sftp_old.set_timeout(1);
        let state = app_state_for_sftp_fx(&fx);

        let notified = fx.observed.op_entered.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();

        let app = fx.app.clone();
        let st = state.clone();
        let sid = fx.sid.clone();
        let task = tokio::spawn(async move {
            crate::commands::nebula_invoke_generic(
                app,
                &st,
                "sftp:mkdir".to_string(),
                json!({ "sessionId": sid, "path": "/tmp/newdir" }),
            )
            .await
            .expect("应返回失败信封")
        });

        tokio::time::timeout(Duration::from_secs(3), notified)
            .await
            .expect("mkdir 请求应已发出");

        // 同 epoch 下其他请求重建了新实例
        fx.ssh.forget_sftp(&fx.sid).await;
        let sftp_new = fx.open_sftp().await;
        assert!(!Arc::ptr_eq(&sftp_old, &sftp_new));

        let res = task.await.expect("任务不应 panic");
        assert_eq!(res["ok"], json!(false));
        assert!(res["error"].as_str().unwrap_or("").contains("Timeout"));
        assert_eq!(
            fx.observed.mkdir_attempts.lock().unwrap().len(),
            1,
            "sftp:mkdir 超时绝不得自动重放"
        );
        let cached = fx
            .ssh
            .cached_sftp(&fx.sid)
            .await
            .expect("旧 mkdir 超时不得误删同 epoch 新建的 SFTP 实例");
        assert!(Arc::ptr_eq(&cached, &sftp_new));
    }

    // 2) sftp:rename 超时不重放且清理当前僵死缓存
    {
        let fx = Fixture::start(MockSftpOpts {
            rename_delay: Duration::from_secs(3),
            ..Default::default()
        })
        .await;
        let sftp = fx.open_sftp().await;
        sftp.set_timeout(1);
        let state = app_state_for_sftp_fx(&fx);

        let res = crate::commands::nebula_invoke_generic(
            fx.app.clone(),
            &state,
            "sftp:rename".to_string(),
            json!({ "sessionId": fx.sid, "from": "/a", "to": "/b" }),
        )
        .await
        .expect("应返回失败信封");

        assert_eq!(res["ok"], json!(false));
        assert!(res["error"].as_str().unwrap_or("").contains("Timeout"));
        assert_eq!(
            fx.observed.rename_attempts.lock().unwrap().len(),
            1,
            "sftp:rename 超时绝不得自动重放"
        );
        assert_eq!(fx.observed.subsystems.load(Ordering::SeqCst), 1);
        assert!(
            fx.ssh.cached_sftp(&fx.sid).await.is_none(),
            "sftp:rename 超时后应按匹配实例清理僵死缓存"
        );
    }

    // 3) sftp:writeText 超时不重放（既不走 sftp 通道重放，也不回退二次原位覆写）
    {
        let fx = Fixture::start(MockSftpOpts {
            data: Arc::new(b"hello".to_vec()),
            write_open_delay: Duration::from_secs(3),
            ..Default::default()
        })
        .await;
        let sftp = fx.open_sftp().await;
        sftp.set_timeout(1);
        let state = app_state_for_sftp_fx(&fx);

        let res = crate::commands::nebula_invoke_generic(
            fx.app.clone(),
            &state,
            "sftp:writeText".to_string(),
            json!({
                "sessionId": fx.sid,
                "remotePath": "/tmp/app.conf",
                "content": "updated",
                "force": true,
            }),
        )
        .await
        .expect("应返回失败信封");

        assert_eq!(res["ok"], json!(false));
        assert!(res["error"].as_str().unwrap_or("").contains("Timeout"));
        assert_eq!(
            fx.observed.write_open_attempts.lock().unwrap().len(),
            1,
            "sftp:writeText 超时绝不得重放或触发第二次写入"
        );
        assert_eq!(fx.observed.subsystems.load(Ordering::SeqCst), 1);
        assert!(
            fx.ssh.cached_sftp(&fx.sid).await.is_none(),
            "sftp:writeText 超时后应清理原僵死缓存"
        );
    }
}

/// Sol P2 回归：`is_channel_dead_error` 必须识别 `write channel closed` 与 `sender dropped`，
/// 且 `write_text` 遇到此类通道死亡错误（服务端提前关闭通道）时不得回退二次原位覆写。
#[test]
fn channel_dead_error_recognizes_write_channel_closed_and_sender_dropped() {
    for dead in [
        "Timeout",
        "session closed",
        "UnexpectedEof",
        "SendError: channel closed",
        "channel closed",
        "write channel closed",
        "Write channel closed unexpectedly",
        "sender dropped",
        "SFTP error: Sender dropped",
    ] {
        assert!(
            crate::sftp::is_channel_dead_error(dead),
            "应识别为 SFTP 通道死亡错误: {dead}"
        );
    }
    for non_dead in ["Permission denied", "No such file", "File already exists"] {
        assert!(
            !crate::sftp::is_channel_dead_error(non_dead),
            "普通业务错误不得误判为通道死亡: {non_dead}"
        );
    }
}

/// Sol P2 回归：`sftp:downloadTree` 中途遭遇通道死亡（第 1 个文件已落盘，第 2 个文件超时）时：
/// 1. 不得把通道死亡吞进成功信封的 `failed`，必须触发外层同 `epoch` 自愈重试；
/// 2. 重试恢复时跳过已完成的第 1 个文件（绝不重复下载、绝不生成 `a (1).txt` 重复副本）；
/// 3. 最终两个文件完整落盘一次且计数精确。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sftp_download_tree_recovers_mid_tree_channel_death_without_duplicating_done_files() {
    use std::collections::HashMap;
    let payload = b"nebula-tree-file-body".to_vec();
    let mut dirs = HashMap::new();
    dirs.insert(
        "/tree".to_string(),
        vec![("a.txt".to_string(), false), ("b.txt".to_string(), false)],
    );
    let mut delay_first_read_open_paths = HashMap::new();
    delay_first_read_open_paths.insert("/tree/b.txt".to_string(), Duration::from_secs(3));

    let fx = Fixture::start(MockSftpOpts {
        data: Arc::new(payload.clone()),
        dirs,
        delay_first_read_open_paths,
        ..Default::default()
    })
    .await;
    let sftp = fx.open_sftp().await;
    sftp.set_timeout(1);
    let state = app_state_for_sftp_fx(&fx);
    let local_root = fx.local("dl-root");
    std::fs::create_dir_all(&local_root).unwrap();

    let res = crate::commands::nebula_invoke_generic(
        fx.app.clone(),
        &state,
        "sftp:downloadTree".to_string(),
        json!({
            "sessionId": fx.sid,
            "remotePath": "/tree",
            "localPath": local_root.to_string_lossy(),
        }),
    )
    .await
    .expect("应返回响应信封");

    assert_eq!(res["ok"], json!(true), "同 epoch 自愈恢复应成功: {res}");
    assert_eq!(res["data"]["done"], json!(2), "两份文件都应计入 done");
    assert_eq!(
        res["data"]["failed"],
        json!(0),
        "通道死亡恢复后 failed 应为 0"
    );
    assert_eq!(
        fx.observed.subsystems.load(Ordering::SeqCst),
        2,
        "中途通道死亡必须中断并触发同 epoch 重建 SFTP 子系统"
    );

    let read_opens = fx.observed.read_open_attempts.lock().unwrap().clone();
    let a_opens = read_opens
        .iter()
        .filter(|p| p.as_str() == "/tree/a.txt")
        .count();
    let b_opens = read_opens
        .iter()
        .filter(|p| p.as_str() == "/tree/b.txt")
        .count();
    assert_eq!(
        a_opens, 1,
        "已完成的 a.txt 在重试时绝不得重新下载: {read_opens:?}"
    );
    assert_eq!(
        b_opens, 2,
        "失败的 b.txt 应在重试时补齐下载: {read_opens:?}"
    );

    let out_dir = local_root.join("tree");
    let mut files: Vec<String> = std::fs::read_dir(&out_dir)
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().to_string())
        .collect();
    files.sort();
    assert_eq!(
        files,
        vec!["a.txt".to_string(), "b.txt".to_string()],
        "不得生成 a (1).txt 重复文件"
    );
    assert_eq!(std::fs::read(out_dir.join("a.txt")).unwrap(), payload);
    assert_eq!(std::fs::read(out_dir.join("b.txt")).unwrap(), payload);
}

/// Sol P2 回归：`sftp:downloadTree` 在目录遍历 `read_dir` 命中通道死亡且重试仍失败时，
/// 不得吞错为 `ok:true / failed:1`，必须返回失败信封且同时保留首次与重试两次失败原因。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sftp_download_tree_propagates_dual_error_when_readdir_channel_dies_and_retry_fails() {
    use std::collections::HashMap;
    let mut dirs = HashMap::new();
    dirs.insert("/tree".to_string(), vec![("a.txt".to_string(), false)]);

    let fx = Fixture::start(MockSftpOpts {
        dirs,
        opendir_first_delay: Duration::from_secs(3),
        fail_opendir_after_first: true,
        ..Default::default()
    })
    .await;
    let sftp = fx.open_sftp().await;
    sftp.set_timeout(1);
    let state = app_state_for_sftp_fx(&fx);
    let local_root = fx.local("dl-fail-root");
    std::fs::create_dir_all(&local_root).unwrap();

    let res = crate::commands::nebula_invoke_generic(
        fx.app.clone(),
        &state,
        "sftp:downloadTree".to_string(),
        json!({
            "sessionId": fx.sid,
            "remotePath": "/tree",
            "localPath": local_root.to_string_lossy(),
        }),
    )
    .await
    .expect("应返回失败信封");

    assert_eq!(res["ok"], json!(false), "通道死亡不得吞成 ok:true: {res}");
    let err = res["error"].as_str().unwrap_or("");
    assert!(
        err.contains("首次失败:") && err.contains("Timeout") && err.contains("重试失败:"),
        "必须保留首次超时与重试失败两次原因: {err}"
    );
}

/// Sol P2 回归：`write_text` 遇到已关闭 SFTP 通道（触发 `write channel closed` / `session closed`）时，
/// 不得回退执行原位覆写，且外层 `sftp_mutate_op` 必须按匹配实例清理坏缓存。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sftp_write_text_on_closed_channel_never_falls_back_and_evicts_dead_cache() {
    let fx = Fixture::start(MockSftpOpts {
        data: Arc::new(b"hello".to_vec()),
        ..Default::default()
    })
    .await;
    let sftp = fx.open_sftp().await;
    // 主动关闭底层 SFTP 通道但保留在缓存中，模拟「通道半死/写通道关闭」
    let _ = sftp.close().await;
    assert!(fx.ssh.cached_sftp(&fx.sid).await.is_some());
    let state = app_state_for_sftp_fx(&fx);

    let res = crate::commands::nebula_invoke_generic(
        fx.app.clone(),
        &state,
        "sftp:writeText".to_string(),
        json!({
            "sessionId": fx.sid,
            "remotePath": "/tmp/app.conf",
            "content": "updated",
            "force": true,
        }),
    )
    .await
    .expect("应返回失败信封");

    assert_eq!(res["ok"], json!(false), "死通道写入必须失败: {res}");
    let err = res["error"].as_str().unwrap_or("");
    assert!(
        crate::sftp::is_channel_dead_error(err),
        "底层关闭通道错误必须被识别为通道死亡: {err}"
    );
    assert!(
        fx.observed.write_open_attempts.lock().unwrap().is_empty(),
        "死通道不得触发原位覆写"
    );
    assert!(
        fx.ssh.cached_sftp(&fx.sid).await.is_none(),
        "命中通道死亡特征后外层必须清理该僵死缓存"
    );
}

/// Sol P2 回归：`sftp:downloadTree` 在文件**读取期**遭遇远端关闭通道（触发 `channel closed` / EOF）时：
/// 1. 失败分支正确 `.await` 删除 `.nbpart-*` 临时文件（零残留）；
/// 2. 通道死亡错误向上透传触发同 `epoch` 自愈重试，跳过已完成的 `a.txt`、补齐 `b.txt`。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sftp_download_tree_cleans_nbpart_and_recovers_on_read_phase_channel_closed() {
    use std::collections::HashMap;
    let payload = b"read-phase-channel-closed-payload".to_vec();
    let mut dirs = HashMap::new();
    dirs.insert(
        "/tree".to_string(),
        vec![("a.txt".to_string(), false), ("b.txt".to_string(), false)],
    );

    let fx = Fixture::start(MockSftpOpts {
        data: Arc::new(payload.clone()),
        dirs,
        drop_stream_on_first_read_path: Some("/tree/b.txt".to_string()),
        ..Default::default()
    })
    .await;
    let _ = fx.open_sftp().await;
    let state = app_state_for_sftp_fx(&fx);
    let local_root = fx.local("dl-read-close-root");
    std::fs::create_dir_all(&local_root).unwrap();

    let res = crate::commands::nebula_invoke_generic(
        fx.app.clone(),
        &state,
        "sftp:downloadTree".to_string(),
        json!({
            "sessionId": fx.sid,
            "remotePath": "/tree",
            "localPath": local_root.to_string_lossy(),
        }),
    )
    .await
    .expect("应返回响应信封");

    assert_eq!(
        res["ok"],
        json!(true),
        "读期断链应在同 epoch 重试恢复: {res}"
    );
    assert_eq!(res["data"]["done"], json!(2));
    assert_eq!(res["data"]["failed"], json!(0));
    assert_eq!(
        fx.observed.subsystems.load(Ordering::SeqCst),
        2,
        "读期通道关闭必须重建 SFTP 子系统"
    );

    let out_dir = local_root.join("tree");
    let mut entries: Vec<String> = std::fs::read_dir(&out_dir)
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().to_string())
        .collect();
    entries.sort();
    assert_eq!(
        entries,
        vec!["a.txt".to_string(), "b.txt".to_string()],
        "不得残留任何 .nbpart-* 临时文件或重复副本: {entries:?}"
    );
    assert_eq!(std::fs::read(out_dir.join("a.txt")).unwrap(), payload);
    assert_eq!(std::fs::read(out_dir.join("b.txt")).unwrap(), payload);

    let read_opens = fx.observed.read_open_attempts.lock().unwrap().clone();
    assert_eq!(
        read_opens
            .iter()
            .filter(|p| p.as_str() == "/tree/a.txt")
            .count(),
        1,
        "已完成的 a.txt 不得重复下载"
    );
}

// ───────────────────────── Review 01：单文件下载取消/失败/写盘保护 ─────────────────────────

fn list_dir_names(dir: &std::path::Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().to_string())
        .collect();
    names.sort();
    names
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn download_cancel_preserves_existing_small_file_and_cleans_only_temp() {
    let orig = b"pre-existing small local contents\n".to_vec();
    let fx = Fixture::start(MockSftpOpts {
        data: Arc::new(pattern(256 * 1024)),
        read_delay: Duration::from_millis(20),
        ..Default::default()
    })
    .await;
    let sftp = fx.open_sftp().await;
    let sub = fx.local("dl-small");
    std::fs::create_dir_all(&sub).unwrap();
    let local = sub.join("existing.txt");
    std::fs::write(&local, &orig).unwrap();

    // 1) 启动前即处于取消状态：不触碰原文件，也不残留临时文件
    let pre_cancel = Arc::new(AtomicBool::new(true));
    let r = crate::sftp::download(
        sftp.clone(),
        fx.app.clone(),
        fx.sid.clone(),
        "/remote/small.bin",
        local.to_str().unwrap(),
        "download",
        None,
        Some(pre_cancel),
    )
    .await
    .expect("预取消应返回 cancelled 回包");
    assert_eq!(r["cancelled"], json!(true));
    assert_eq!(
        std::fs::read(&local).unwrap(),
        orig,
        "预取消绝不能破坏原文件"
    );
    assert_eq!(list_dir_names(&sub), vec!["existing.txt".to_string()]);

    // 2) 下载中途取消：原文件逐字节不变，且临时 .nbpart-* 彻底清理
    let mid_cancel = Arc::new(AtomicBool::new(false));
    let flag = mid_cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(35)).await;
        flag.store(true, Ordering::Release);
    });
    let r2 = crate::sftp::download(
        sftp,
        fx.app.clone(),
        fx.sid.clone(),
        "/remote/small.bin",
        local.to_str().unwrap(),
        "download",
        None,
        Some(mid_cancel),
    )
    .await
    .expect("中途取消应返回 cancelled 回包");
    assert_eq!(r2["cancelled"], json!(true));
    assert_eq!(
        std::fs::read(&local).unwrap(),
        orig,
        "中途取消绝不能破坏原文件"
    );
    assert_eq!(
        list_dir_names(&sub),
        vec!["existing.txt".to_string()],
        "取消后不得残留本次私有临时文件"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn download_cancel_and_failure_preserve_existing_parallel_file() {
    let orig = b"pre-existing large local target bytes".to_vec();
    let len = 8 * MIB;

    // 1) 分段下载中途取消：原文件逐字节不变，无临时文件残留
    {
        let fx = Fixture::start(MockSftpOpts {
            data: Arc::new(pattern(len)),
            read_delay: Duration::from_millis(10),
            ..Default::default()
        })
        .await;
        let sftp = fx.open_sftp().await;
        let sub = fx.local("dl-par-cancel");
        std::fs::create_dir_all(&sub).unwrap();
        let local = sub.join("existing-big.bin");
        std::fs::write(&local, &orig).unwrap();

        let cancel = Arc::new(AtomicBool::new(false));
        let flag = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(80)).await;
            flag.store(true, Ordering::Release);
        });
        let r = crate::sftp::download(
            sftp,
            fx.app.clone(),
            fx.sid.clone(),
            "/remote/big.bin",
            local.to_str().unwrap(),
            "download",
            None,
            Some(cancel),
        )
        .await
        .expect("分段取消应返回 cancelled");
        assert_eq!(r["cancelled"], json!(true));
        assert_eq!(std::fs::read(&local).unwrap(), orig);
        assert_eq!(list_dir_names(&sub), vec!["existing-big.bin".to_string()]);
    }

    // 2) 分段下载读失败：原文件逐字节不变，无临时文件残留
    {
        let fx = Fixture::start(MockSftpOpts {
            data: Arc::new(pattern(len)),
            fail_from: Some(6 * MIB),
            read_delay: Duration::from_millis(5),
            ..Default::default()
        })
        .await;
        let sftp = fx.open_sftp().await;
        let sub = fx.local("dl-par-fail");
        std::fs::create_dir_all(&sub).unwrap();
        let local = sub.join("existing-big.bin");
        std::fs::write(&local, &orig).unwrap();

        let r = crate::sftp::download(
            sftp,
            fx.app.clone(),
            fx.sid.clone(),
            "/remote/big.bin",
            local.to_str().unwrap(),
            "download",
            None,
            None,
        )
        .await;
        assert!(r.is_err(), "分段读失败应返回 Err");
        assert_eq!(std::fs::read(&local).unwrap(), orig);
        assert_eq!(list_dir_names(&sub), vec!["existing-big.bin".to_string()]);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn download_flush_failure_preserves_existing_file_on_serial_and_parallel() {
    let orig = b"untouched original bytes before flush failure".to_vec();

    // 1) 串行路径 flush 失败：必须返回 Err，不覆盖原文件，清理私有临时文件
    {
        let fx = Fixture::start(MockSftpOpts {
            data: Arc::new(pattern(128 * 1024)),
            ..Default::default()
        })
        .await;
        let sftp = fx.open_sftp().await;
        let sub = fx.local("dl-flush-serial");
        std::fs::create_dir_all(&sub).unwrap();
        let local = sub.join("keep.dat");
        std::fs::write(&local, &orig).unwrap();

        let err = crate::sftp::download_with_policy_inject_flush_error(
            sftp,
            fx.app.clone(),
            fx.sid.clone(),
            "/remote/small.dat",
            local.to_str().unwrap(),
            "download",
            "overwrite",
            None,
            None,
        )
        .await
        .expect_err("串行路径 flush 失败绝不能被静默吞掉");
        assert!(err.contains("刷新本地临时文件失败"), "{err}");
        assert_eq!(std::fs::read(&local).unwrap(), orig);
        assert_eq!(list_dir_names(&sub), vec!["keep.dat".to_string()]);
    }

    // 2) 分段路径 flush 失败：必须返回 Err，不覆盖原文件，清理私有临时文件
    {
        let fx = Fixture::start(MockSftpOpts {
            data: Arc::new(pattern(8 * MIB)),
            ..Default::default()
        })
        .await;
        let sftp = fx.open_sftp().await;
        let sub = fx.local("dl-flush-parallel");
        std::fs::create_dir_all(&sub).unwrap();
        let local = sub.join("keep-big.dat");
        std::fs::write(&local, &orig).unwrap();

        let err = crate::sftp::download_with_policy_inject_flush_error(
            sftp,
            fx.app.clone(),
            fx.sid.clone(),
            "/remote/big.dat",
            local.to_str().unwrap(),
            "download",
            "overwrite",
            None,
            None,
        )
        .await
        .expect_err("分段路径 flush 失败绝不能被静默吞掉");
        assert!(err.contains("刷新本地临时文件失败"), "{err}");
        assert_eq!(std::fs::read(&local).unwrap(), orig);
        assert_eq!(list_dir_names(&sub), vec!["keep-big.dat".to_string()]);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn download_policies_enforce_error_skip_rename_overwrite_and_reject_dir() {
    let remote_data = b"fresh remote payload".to_vec();
    let orig = b"local old bytes".to_vec();
    let fx = Fixture::start(MockSftpOpts {
        data: Arc::new(remote_data.clone()),
        ..Default::default()
    })
    .await;
    let sftp = fx.open_sftp().await;
    let state = app_state_for_sftp_fx(&fx);
    let sub = fx.local("dl-policies");
    std::fs::create_dir_all(&sub).unwrap();
    let target = sub.join("note.txt");
    std::fs::write(&target, &orig).unwrap();

    // IPC 默认策略为 error：不传 conflictPolicy 时遇到已有文件返回 conflict 且保留原件
    let ipc_conflict = crate::commands::nebula_invoke_generic(
        fx.app.clone(),
        &state,
        "sftp:download".to_string(),
        json!({
            "sessionId": fx.sid,
            "remotePath": "/remote/note.txt",
            "localPath": target.to_string_lossy(),
        }),
    )
    .await
    .unwrap();
    assert_eq!(ipc_conflict["ok"], json!(true));
    assert_eq!(ipc_conflict["data"]["conflict"], json!(true));
    assert_eq!(std::fs::read(&target).unwrap(), orig);

    // skip：跳过并保留原件
    let skipped = crate::sftp::download_with_policy(
        sftp.clone(),
        fx.app.clone(),
        fx.sid.clone(),
        "/remote/note.txt",
        target.to_str().unwrap(),
        "download",
        "skip",
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(skipped["skipped"], json!(true));
    assert_eq!(std::fs::read(&target).unwrap(), orig);

    // rename：保留原件，生成 note (1).txt
    let renamed = crate::sftp::download_with_policy(
        sftp.clone(),
        fx.app.clone(),
        fx.sid.clone(),
        "/remote/note.txt",
        target.to_str().unwrap(),
        "download",
        "rename",
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(renamed["renamed"], json!(true));
    assert_eq!(std::fs::read(&target).unwrap(), orig);
    let renamed_path = sub.join("note (1).txt");
    assert_eq!(renamed["localPath"], json!(renamed_path.to_string_lossy()));
    assert_eq!(std::fs::read(&renamed_path).unwrap(), remote_data);

    // overwrite：全部写入和 flush 成功后才原子替换
    let overwritten = crate::sftp::download_with_policy(
        sftp.clone(),
        fx.app.clone(),
        fx.sid.clone(),
        "/remote/note.txt",
        target.to_str().unwrap(),
        "download",
        "overwrite",
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(overwritten["bytes"], json!(remote_data.len()));
    assert_eq!(std::fs::read(&target).unwrap(), remote_data);

    // 目标是已存在目录：即使 overwrite 也必须拒绝
    let existing_dir = sub.join("adir");
    std::fs::create_dir_all(&existing_dir).unwrap();
    let dir_err = crate::sftp::download_with_policy(
        sftp,
        fx.app.clone(),
        fx.sid.clone(),
        "/remote/note.txt",
        existing_dir.to_str().unwrap(),
        "download",
        "overwrite",
        None,
        None,
    )
    .await
    .expect_err("目标为目录时必须拒绝覆盖");
    assert!(dir_err.contains("目录"), "{dir_err}");
    assert!(existing_dir.is_dir());
}

// ───────────────────────── Review 02：远程编辑保存保护 ─────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn write_text_write_failure_never_truncates_original_and_cleans_only_created_temp() {
    use russh_sftp::protocol::OpenFlags;
    use std::collections::HashMap;
    use std::sync::Mutex as StdMutex;

    let path = "/home/user/edit-review.txt";
    let mut initial = HashMap::new();
    initial.insert(path.to_string(), (b"original".to_vec(), 0o600));
    let files = Arc::new(StdMutex::new(initial));

    let fx = Fixture::start(MockSftpOpts {
        use_file_store: true,
        files: files.clone(),
        fail_writes_from_temp: true,
        ..Default::default()
    })
    .await;
    let sftp = fx.open_sftp().await;
    let read = crate::sftp::read_text(&sftp, path, None).await.unwrap();
    let sha = read["sha256"].as_str();

    // 即使显式传 allow_in_place_fallback=true，写入失败(WriteFailure)也绝不允许回退 TRUNCATE
    let err = crate::sftp::write_text_with_options(
        &sftp,
        path,
        "new",
        sha,
        None,
        false,
        crate::sftp::WriteTextOptions {
            allow_in_place_fallback: true,
            save_as_path: None,
        },
    )
    .await
    .expect_err("服务端拒绝 WRITE 必须返回保存失败");
    assert_ne!(
        crate::sftp::editor_error_code(&err),
        Some(crate::sftp::E_ATOMIC_UNSUPPORTED),
        "写入失败不得误分类为能力不支持: {err}"
    );

    let map = files.lock().unwrap();
    assert_eq!(
        map.get(path).map(|(b, m)| (b.as_slice(), *m)),
        Some((b"original".as_slice(), 0o600)),
        "写入失败后原文件必须保持 8 字节与原权限不变"
    );
    assert_eq!(map.len(), 1, "本次创建的临时文件必须已清理，不得残留");

    let trunc_opens: Vec<_> = fx
        .observed
        .write_open_flags
        .lock()
        .unwrap()
        .iter()
        .filter(|(p, f)| p == path && f.contains(OpenFlags::TRUNCATE))
        .cloned()
        .collect();
    assert!(
        trunc_opens.is_empty(),
        "写入失败绝不能对原文件发起 TRUNCATE: {trunc_opens:?}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn write_text_temp_open_failure_does_not_remove_uncreated_temp() {
    use russh_sftp::protocol::StatusCode;
    use std::collections::HashMap;
    use std::sync::Mutex as StdMutex;

    let path = "/etc/app.conf";
    let mut initial = HashMap::new();
    initial.insert(path.to_string(), (b"keep=1\n".to_vec(), 0o644));
    let files = Arc::new(StdMutex::new(initial));

    let fx = Fixture::start(MockSftpOpts {
        use_file_store: true,
        files: files.clone(),
        fail_temp_open: Some(StatusCode::PermissionDenied),
        ..Default::default()
    })
    .await;
    let sftp = fx.open_sftp().await;
    let read = crate::sftp::read_text(&sftp, path, None).await.unwrap();

    let err = crate::sftp::write_text(
        &sftp,
        path,
        "keep=2\n",
        read["sha256"].as_str(),
        None,
        false,
    )
    .await
    .expect_err("同目录无权建临时文件时不得静默截断原件");
    assert_eq!(
        crate::sftp::editor_error_code(&err),
        Some(crate::sftp::E_ATOMIC_UNSUPPORTED),
        "{err}"
    );
    assert!(
        fx.observed.remove_attempts.lock().unwrap().is_empty(),
        "临时文件创建未成功时绝不得调用 remove_file 清理未创建路径"
    );
    assert_eq!(files.lock().unwrap()[path].0, b"keep=1\n");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn write_text_atomic_unsupported_requires_explicit_fallback_or_save_as() {
    use russh_sftp::protocol::StatusCode;
    use std::collections::HashMap;
    use std::sync::Mutex as StdMutex;

    let path = "/home/user/no-posix-rename.conf";
    let mut initial = HashMap::new();
    initial.insert(path.to_string(), (b"v1\n".to_vec(), 0o600));
    initial.insert(
        "/home/user/occupied.conf".to_string(),
        (b"busy\n".to_vec(), 0o644),
    );
    let files = Arc::new(StdMutex::new(initial));

    // 1) 服务端不支持 posix-rename，普通 RENAME 遇目标存在返回 Failure
    let fx = Fixture::start(MockSftpOpts {
        use_file_store: true,
        files: files.clone(),
        support_posix_rename: false,
        rename_reject_existing: true,
        ..Default::default()
    })
    .await;
    let sftp = fx.open_sftp().await;
    let read = crate::sftp::read_text(&sftp, path, None).await.unwrap();
    let sha = read["sha256"].as_str();

    // 默认保存：返回 E_ATOMIC_UNSUPPORTED，清理本次临时文件，原文件不变
    let err = crate::sftp::write_text(&sftp, path, "v2\n", sha, None, false)
        .await
        .expect_err("不支持 posix-rename 时默认不得静默截断");
    assert_eq!(
        crate::sftp::editor_error_code(&err),
        Some(crate::sftp::E_ATOMIC_UNSUPPORTED),
        "{err}"
    );
    assert_eq!(files.lock().unwrap()[path].0, b"v1\n");
    assert!(
        !files
            .lock()
            .unwrap()
            .keys()
            .any(|k| k.contains(".nebula-edit-")),
        "失败后本次创建的临时文件必须已清理"
    );

    // 另存为已存在路径：拒绝覆盖且不删除已存在文件
    let collide_err = crate::sftp::write_text_with_options(
        &sftp,
        path,
        "v2\n",
        sha,
        None,
        false,
        crate::sftp::WriteTextOptions {
            allow_in_place_fallback: false,
            save_as_path: Some("/home/user/occupied.conf".to_string()),
        },
    )
    .await
    .expect_err("另存目标已存在必须拒绝");
    assert!(collide_err.contains("已存在"), "{collide_err}");
    assert_eq!(
        files.lock().unwrap()["/home/user/occupied.conf"].0,
        b"busy\n"
    );

    // 另存为全新路径：成功写入且原文件保持不变
    let saved_as = crate::sftp::write_text_with_options(
        &sftp,
        path,
        "v2-copy\n",
        sha,
        None,
        false,
        crate::sftp::WriteTextOptions {
            allow_in_place_fallback: false,
            save_as_path: Some("/home/user/copy.conf".to_string()),
        },
    )
    .await
    .expect("另存为新路径应成功");
    assert_eq!(saved_as["saved"], json!(true));
    assert_eq!(saved_as["savedAs"], json!(true));
    assert_eq!(saved_as["path"], json!("/home/user/copy.conf"));
    assert_eq!(
        files.lock().unwrap()["/home/user/copy.conf"].0,
        b"v2-copy\n"
    );
    assert_eq!(files.lock().unwrap()[path].0, b"v1\n");

    // 显式确认降级(allow_in_place_fallback=true)：通过原位覆写成功保存，并保留原权限
    let in_place = crate::sftp::write_text_with_options(
        &sftp,
        path,
        "v2-inplace\n",
        sha,
        None,
        false,
        crate::sftp::WriteTextOptions {
            allow_in_place_fallback: true,
            save_as_path: None,
        },
    )
    .await
    .expect("显式确认降级应成功");
    assert_eq!(in_place["saved"], json!(true));
    assert_eq!(in_place["fallbackInPlace"], json!(true));
    assert_eq!(
        files
            .lock()
            .unwrap()
            .get(path)
            .map(|(b, m)| (b.as_slice(), *m)),
        Some((b"v2-inplace\n".as_slice(), 0o600))
    );

    // 2) setstat 不支持同样归类为 E_ATOMIC_UNSUPPORTED，绝不静默截断
    let mut initial2 = HashMap::new();
    initial2.insert(path.to_string(), (b"secret\n".to_vec(), 0o600));
    let files2 = Arc::new(StdMutex::new(initial2));
    let fx2 = Fixture::start(MockSftpOpts {
        use_file_store: true,
        files: files2.clone(),
        fail_setstat: Some(StatusCode::OpUnsupported),
        ..Default::default()
    })
    .await;
    let sftp2 = fx2.open_sftp().await;
    let read2 = crate::sftp::read_text(&sftp2, path, None).await.unwrap();
    let err2 =
        crate::sftp::write_text(&sftp2, path, "new\n", read2["sha256"].as_str(), None, false)
            .await
            .expect_err("setstat 不支持时不得静默截断");
    assert_eq!(
        crate::sftp::editor_error_code(&err2),
        Some(crate::sftp::E_ATOMIC_UNSUPPORTED),
        "{err2}"
    );
    assert_eq!(files2.lock().unwrap()[path].0, b"secret\n");
}

// ───────────────────────── Review 03 共用发布函数 ─────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn publish_remote_file_respects_overwrite_flag_and_preserves_error_type() {
    use russh_sftp::client::error::Error as SftpErr;
    use russh_sftp::protocol::StatusCode;
    use std::collections::HashMap;
    use std::sync::Mutex as StdMutex;

    // 1) 支持 posix-rename：overwrite=false 拒绝覆盖已有目标，overwrite=true 原子替换
    {
        let mut initial = HashMap::new();
        initial.insert("/dir/.a.nbpart".to_string(), (b"new".to_vec(), 0o644));
        initial.insert("/dir/a.txt".to_string(), (b"existing".to_vec(), 0o644));
        let files = Arc::new(StdMutex::new(initial));
        let fx = Fixture::start(MockSftpOpts {
            use_file_store: true,
            files: files.clone(),
            support_posix_rename: true,
            rename_reject_existing: true,
            ..Default::default()
        })
        .await;
        let sftp = fx.open_sftp().await;

        let err = crate::sftp::publish_remote_file(&sftp, "/dir/.a.nbpart", "/dir/a.txt", false)
            .await
            .expect_err("overwrite=false 遇已存在目标必须失败");
        assert!(matches!(
            err,
            SftpErr::Status(ref s) if s.status_code == StatusCode::Failure
        ));
        assert_eq!(files.lock().unwrap()["/dir/a.txt"].0, b"existing");
        assert!(fx.observed.posix_rename_attempts.lock().unwrap().is_empty());

        crate::sftp::publish_remote_file(&sftp, "/dir/.a.nbpart", "/dir/a.txt", true)
            .await
            .expect("overwrite=true 应通过 posix-rename 替换");
        assert_eq!(files.lock().unwrap()["/dir/a.txt"].0, b"new");
        assert_eq!(fx.observed.posix_rename_attempts.lock().unwrap().len(), 1);
    }

    // 2) 不支持 posix-rename：overwrite=true 仅回退普通 RENAME，不会删除既有目标并保留底层错误
    {
        let mut initial = HashMap::new();
        initial.insert("/dir/.b.nbpart".to_string(), (b"new".to_vec(), 0o644));
        initial.insert("/dir/b.txt".to_string(), (b"keep".to_vec(), 0o644));
        let files = Arc::new(StdMutex::new(initial));
        let fx = Fixture::start(MockSftpOpts {
            use_file_store: true,
            files: files.clone(),
            support_posix_rename: false,
            rename_reject_existing: true,
            ..Default::default()
        })
        .await;
        let sftp = fx.open_sftp().await;

        let err = crate::sftp::publish_remote_file(&sftp, "/dir/.b.nbpart", "/dir/b.txt", true)
            .await
            .expect_err("不支持 posix-rename 且目标存在时应报错");
        assert!(matches!(
            err,
            SftpErr::Status(ref s) if s.status_code == StatusCode::Failure
        ));
        assert_eq!(
            files.lock().unwrap()["/dir/b.txt"].0,
            b"keep",
            "不支持 posix-rename 时不得删除原目标"
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn publish_remote_file_prefers_hardlink_when_advertised_and_never_falls_back_on_error() {
    use russh_sftp::client::error::Error as SftpErr;
    use russh_sftp::protocol::StatusCode;
    use std::collections::{HashMap, HashSet};
    use std::sync::Mutex as StdMutex;

    // 1) 服务端声明 hardlink@openssh.com 且目标不存在：
    //    走 hardlink 成功 -> 仅清理临时链接 part，绝不调用 rename / posix-rename。
    {
        let mut initial = HashMap::new();
        initial.insert("/dir/.a.nbpart".to_string(), (b"fresh".to_vec(), 0o600));
        let files = Arc::new(StdMutex::new(initial));
        let fx = Fixture::start(MockSftpOpts {
            use_file_store: true,
            files: files.clone(),
            advertise_hardlink: true,
            rename_reject_existing: false,
            ..Default::default()
        })
        .await;
        let sftp = fx.open_sftp().await;

        let outcome =
            crate::sftp::publish_remote_file(&sftp, "/dir/.a.nbpart", "/dir/a.txt", false)
                .await
                .expect("声明 hardlink 且目标不存在应发布成功");
        assert_eq!(outcome, crate::sftp::PublishRemoteOutcome::Clean);

        assert_eq!(
            fx.observed.hardlink_attempts.lock().unwrap().as_slice(),
            &[("/dir/.a.nbpart".to_string(), "/dir/a.txt".to_string())]
        );
        assert!(fx.observed.rename_attempts.lock().unwrap().is_empty());
        assert!(fx.observed.posix_rename_attempts.lock().unwrap().is_empty());
        assert_eq!(
            fx.observed.remove_attempts.lock().unwrap().as_slice(),
            &["/dir/.a.nbpart".to_string()],
            "发布成功后只能清理临时链接，绝不能触碰正式目标"
        );
        let map = files.lock().unwrap();
        assert_eq!(map["/dir/a.txt"], (b"fresh".to_vec(), 0o600));
        assert!(!map.contains_key("/dir/.a.nbpart"));
    }

    // 2) hardlink Ok(true) 后清理临时链接失败：
    //    仍必须返回 Ok(())（不可假装发布失败或触发重试），且只尝试清理临时链接。
    {
        let mut initial = HashMap::new();
        initial.insert("/dir/.b.nbpart".to_string(), (b"published".to_vec(), 0o600));
        let files = Arc::new(StdMutex::new(initial));
        let mut fail_remove = HashSet::new();
        fail_remove.insert("/dir/.b.nbpart".to_string());
        let fx = Fixture::start(MockSftpOpts {
            use_file_store: true,
            files: files.clone(),
            advertise_hardlink: true,
            fail_remove,
            ..Default::default()
        })
        .await;
        let sftp = fx.open_sftp().await;

        let outcome =
            crate::sftp::publish_remote_file(&sftp, "/dir/.b.nbpart", "/dir/b.txt", false)
                .await
                .expect("hardlink 已发布成功时临时链接清理失败绝不能假装发布失败");
        assert_eq!(
            outcome,
            crate::sftp::PublishRemoteOutcome::TempLeftover,
            "临时链接清理失败必须通过返回值明确指示存在残留"
        );

        assert_eq!(
            fx.observed.hardlink_attempts.lock().unwrap().len(),
            1,
            "不得重试 hardlink"
        );
        assert!(fx.observed.rename_attempts.lock().unwrap().is_empty());
        assert_eq!(
            fx.observed.remove_attempts.lock().unwrap().as_slice(),
            &["/dir/.b.nbpart".to_string()]
        );
        assert_eq!(files.lock().unwrap()["/dir/b.txt"].0, b"published");
    }

    // 3) 服务端声明 hardlink 且目标已存在（冲突）：
    //    即使模拟普通 RENAME 会覆盖（rename_reject_existing=false），也绝不退回 rename，
    //    保留既有目标并透传底层错误。
    {
        let mut initial = HashMap::new();
        initial.insert("/dir/.c.nbpart".to_string(), (b"loser".to_vec(), 0o600));
        initial.insert(
            "/dir/c.txt".to_string(),
            (b"concurrent-winner".to_vec(), 0o644),
        );
        let files = Arc::new(StdMutex::new(initial));
        let fx = Fixture::start(MockSftpOpts {
            use_file_store: true,
            files: files.clone(),
            advertise_hardlink: true,
            rename_reject_existing: false,
            ..Default::default()
        })
        .await;
        let sftp = fx.open_sftp().await;

        let err = crate::sftp::publish_remote_file(&sftp, "/dir/.c.nbpart", "/dir/c.txt", false)
            .await
            .expect_err("目标已存在时 hardlink 必须拒绝覆盖");
        assert!(matches!(
            err,
            SftpErr::Status(ref s) if s.status_code == StatusCode::Failure
        ));
        assert_eq!(fx.observed.hardlink_attempts.lock().unwrap().len(), 1);
        assert!(
            fx.observed.rename_attempts.lock().unwrap().is_empty(),
            "已声明 hardlink 冲突失败时严禁退回普通 RENAME"
        );
        assert!(fx.observed.remove_attempts.lock().unwrap().is_empty());
        assert_eq!(
            files.lock().unwrap()["/dir/c.txt"],
            (b"concurrent-winner".to_vec(), 0o644)
        );
    }

    // 4) 服务端声明 hardlink 但底层盘不支持/权限失败/泛化失败（目标不存在）：
    //    严禁退回普通 RENAME（避免 OpenSSH 退化为 stat+rename 竞态覆盖）。
    for code in [
        StatusCode::OpUnsupported,
        StatusCode::PermissionDenied,
        StatusCode::Failure,
    ] {
        let mut initial = HashMap::new();
        initial.insert("/dir/.d.nbpart".to_string(), (b"data".to_vec(), 0o600));
        let files = Arc::new(StdMutex::new(initial));
        let fx = Fixture::start(MockSftpOpts {
            use_file_store: true,
            files: files.clone(),
            advertise_hardlink: true,
            fail_hardlink: Some(code),
            ..Default::default()
        })
        .await;
        let sftp = fx.open_sftp().await;

        let err = crate::sftp::publish_remote_file(&sftp, "/dir/.d.nbpart", "/dir/d.txt", false)
            .await
            .expect_err("已声明 hardlink 调用失败必须报错");
        assert!(
            matches!(err, SftpErr::Status(ref s) if s.status_code == code),
            "应原样保留状态码 {code:?}，实际: {err:?}"
        );
        assert_eq!(fx.observed.hardlink_attempts.lock().unwrap().len(), 1);
        assert!(
            fx.observed.rename_attempts.lock().unwrap().is_empty(),
            "已声明 hardlink 失败({code:?})严禁回退普通 RENAME"
        );
        assert!(!files.lock().unwrap().contains_key("/dir/d.txt"));
        assert!(files.lock().unwrap().contains_key("/dir/.d.nbpart"));
    }

    // 5) 未声明 hardlink 扩展的标准 SFTP v3 服务（Ok(false)）：
    //    保持兼容走普通 RENAME，空闲目标成功、已存在目标按协议拒绝。
    {
        let mut initial = HashMap::new();
        initial.insert("/dir/.e.nbpart".to_string(), (b"v3-new".to_vec(), 0o644));
        initial.insert("/dir/.f.nbpart".to_string(), (b"v3-clash".to_vec(), 0o644));
        initial.insert("/dir/f.txt".to_string(), (b"v3-existing".to_vec(), 0o644));
        let files = Arc::new(StdMutex::new(initial));
        let fx = Fixture::start(MockSftpOpts {
            use_file_store: true,
            files: files.clone(),
            advertise_hardlink: false,
            rename_reject_existing: true,
            ..Default::default()
        })
        .await;
        let sftp = fx.open_sftp().await;

        crate::sftp::publish_remote_file(&sftp, "/dir/.e.nbpart", "/dir/e.txt", false)
            .await
            .expect("未声明 hardlink 的标准 SFTP v3 空闲目标应走普通 RENAME 成功");
        assert!(fx.observed.hardlink_attempts.lock().unwrap().is_empty());
        assert_eq!(files.lock().unwrap()["/dir/e.txt"].0, b"v3-new");

        let clash = crate::sftp::publish_remote_file(&sftp, "/dir/.f.nbpart", "/dir/f.txt", false)
            .await
            .expect_err("未声明 hardlink 的标准 SFTP v3 已存在目标应由普通 RENAME 拒绝");
        assert!(matches!(
            clash,
            SftpErr::Status(ref s) if s.status_code == StatusCode::Failure
        ));
        assert!(fx.observed.hardlink_attempts.lock().unwrap().is_empty());
        assert_eq!(files.lock().unwrap()["/dir/f.txt"].0, b"v3-existing");
    }
}

// ───────────────────────── Issue #6：高抖动稳定性与断点续传回归测试 ─────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn russh_sftp_stream_drop_fails_fast_without_waiting_30s_timeout() {
    let fx = Fixture::start(MockSftpOpts {
        data: Arc::new(pattern(512 * 1024)),
        drop_stream_on_first_read_path: Some("/remote/drop.bin".to_string()),
        ..Default::default()
    })
    .await;
    let sftp = fx.open_sftp().await;
    // 刻意保留默认 30s 超时：远端主动断流时必须在毫秒级唤醒失败，绝不能干等 30s。
    sftp.set_timeout(30);
    let handle = sftp.open_read_handle("/remote/drop.bin").await.unwrap();
    let started = std::time::Instant::now();
    let err = sftp
        .read_nowait(&handle, 0, 65536)
        .unwrap()
        .recv(30)
        .await
        .expect_err("远端关闭 SFTP 流后在途 READ 必须立即报错");
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_secs(2),
        "断流应秒级唤醒而非等 30s 超时（实际 {:?}，err={}）",
        elapsed,
        err
    );
    assert!(
        crate::sftp::is_channel_dead_error(&err.to_string()),
        "{err}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn pipelined_download_handles_non_power_of_two_short_reads_cleanly() {
    let len = 1 * MIB + 333;
    let data = Arc::new(pattern(len));
    let fx = Fixture::start(MockSftpOpts {
        data: data.clone(),
        // 模拟老式/自定义 SFTP 服务端每次 READ 最多返回 19_000 字节（非 2 的幂短读）
        max_read_len_cap: Some(19_000),
        ..Default::default()
    })
    .await;
    let sftp = fx.open_sftp().await;
    let local = fx.local("short-read.bin");

    let r = tokio::time::timeout(
        Duration::from_secs(20),
        crate::sftp::download(
            sftp,
            fx.app.clone(),
            fx.sid.clone(),
            "/remote/short-read.bin",
            local.to_str().unwrap(),
            "download",
            None,
            None,
        ),
    )
    .await
    .expect("短读流水线下载超时")
    .expect("短读流水线下载失败");

    assert_eq!(r["bytes"], json!(len));
    let written = std::fs::read(&local).unwrap();
    assert_eq!(written.len(), data.len());
    assert!(
        written == *data,
        "非对齐短读补齐后必须与远端逐字节 100% 一致"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dedicated_sftp_channel_isolates_large_download_and_falls_back_on_max_sessions() {
    // 1) >= 512 KiB 大文件下载开独立专用通道，不占用/不驱逐已缓存的控制 SFTP 通道
    {
        let len = 1 * MIB;
        let data = Arc::new(pattern(len));
        let fx = Fixture::start(MockSftpOpts {
            data: data.clone(),
            ..Default::default()
        })
        .await;
        let cached_before = fx.open_sftp().await;
        assert_eq!(fx.observed.subsystems.load(Ordering::SeqCst), 1);

        let state = app_state_for_sftp_fx(&fx);
        let local = fx.local("dedicated.bin");
        let res = crate::commands::nebula_invoke_generic(
            fx.app.clone(),
            &state,
            "sftp:download".to_string(),
            json!({
                "sessionId": fx.sid,
                "remotePath": "/remote/dedicated.bin",
                "localPath": local.to_string_lossy(),
                "conflictPolicy": "overwrite",
                "taskId": "dl-dedicated-1",
                "resumable": true,
            }),
        )
        .await
        .expect("IPC 应成功");
        assert_eq!(res["ok"], json!(true), "{res}");
        assert_eq!(std::fs::read(&local).unwrap(), *data);
        assert!(
            fx.observed.subsystems.load(Ordering::SeqCst) >= 2,
            "大文件下载应开启独立专用 SFTP 通道"
        );
        let cached_after = fx.ssh.cached_sftp(&fx.sid).await.expect("控制通道应保留");
        assert!(Arc::ptr_eq(&cached_before, &cached_after));
    }

    // 2) 当服务端限制最大并发 SFTP 通道数为 1（模拟 MaxSessions）时优雅回退共享缓存通道
    {
        let len = 768 * 1024;
        let data = Arc::new(pattern(len));
        let fx = Fixture::start(MockSftpOpts {
            data: data.clone(),
            max_sftp_channels: Some(1),
            ..Default::default()
        })
        .await;
        let cached_before = fx.open_sftp().await;
        let state = app_state_for_sftp_fx(&fx);
        let local = fx.local("fallback-shared.bin");
        let res = crate::commands::nebula_invoke_generic(
            fx.app.clone(),
            &state,
            "sftp:download".to_string(),
            json!({
                "sessionId": fx.sid,
                "remotePath": "/remote/fallback.bin",
                "localPath": local.to_string_lossy(),
                "conflictPolicy": "overwrite",
                "taskId": "dl-fallback-1",
                "resumable": true,
            }),
        )
        .await
        .expect("MaxSessions 受限时应回退共享通道成功");
        assert_eq!(res["ok"], json!(true), "{res}");
        assert_eq!(std::fs::read(&local).unwrap(), *data);
        assert_eq!(
            fx.observed.subsystems.load(Ordering::SeqCst),
            1,
            "MaxSessions=1 限制下应真正回退共享通道而非开出第 2 个子系统"
        );
        let cached_after = fx.ssh.cached_sftp(&fx.sid).await.expect("共享缓存仍在");
        assert!(Arc::ptr_eq(&cached_before, &cached_after));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn pipelined_download_emits_stalled_event_and_recovers_without_abort() {
    use tauri::Listener;
    let len = 640 * 1024;
    let data = Arc::new(pattern(len));
    let fx = Fixture::start(MockSftpOpts {
        data: data.clone(),
        stall_once_at_offset: Some((128 * 1024, Duration::from_millis(320))),
        ..Default::default()
    })
    .await;
    let store = Arc::new(crate::config::Store::load_plain(fx.dir.clone()));
    let phases = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let phases_cb = phases.clone();
    let _unlisten = fx.app.listen("sftp__progress", move |ev| {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(ev.payload()) {
            if let Some(p) = v["phase"].as_str() {
                phases_cb.lock().unwrap().push(p.to_string());
            }
        }
    });

    let local = fx.local("stalled-recover.bin");
    let cfg = crate::sftp::PipelineConfig {
        initial_window: 2,
        max_window: 4,
        stall_threshold: Some(Duration::from_millis(100)),
        retry_backoffs_ms: [50, 100, 150],
    };
    let req = crate::sftp::OrchestratedDownloadRequest {
        session_id: fx.sid.clone(),
        remote_path: "/remote/stalled.bin".into(),
        local_path: local.to_string_lossy().to_string(),
        conflict_policy: "overwrite".into(),
        task_id: Some("dl-stall-1".into()),
        resumable: true,
        checkpoint_id: None,
    };
    let r = crate::sftp::download_orchestrated(
        &fx.ssh,
        &store,
        fx.app.clone(),
        req,
        None,
        None,
        None,
        cfg,
    )
    .await
    .expect("停滞恢复后应成功下载");
    assert_eq!(r["bytes"], json!(len));
    assert_eq!(std::fs::read(&local).unwrap(), *data);
    let recorded = phases.lock().unwrap().clone();
    assert!(
        recorded.iter().any(|p| p == "stalled"),
        "停滞期间必须发射 phase=stalled 事件: {recorded:?}"
    );
    assert!(
        recorded.iter().any(|p| p == "transferring"),
        "恢复数据后应发射 transferring 事件: {recorded:?}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn orchestrated_download_auto_retries_in_task_and_resumes_from_committed_offset() {
    use std::sync::atomic::AtomicUsize;
    use tauri::Listener;
    let len = 1 * MIB;
    let data = Arc::new(pattern(len));
    let drops_remaining = Arc::new(AtomicUsize::new(1));
    let fx = Fixture::start(MockSftpOpts {
        data: data.clone(),
        drop_stream_after_offset: Some((512 * 1024, drops_remaining)),
        ..Default::default()
    })
    .await;
    let store = Arc::new(crate::config::Store::load_plain(fx.dir.clone()));
    let phases = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let phases_cb = phases.clone();
    let _unlisten = fx.app.listen("sftp__progress", move |ev| {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(ev.payload()) {
            if let Some(p) = v["phase"].as_str() {
                phases_cb.lock().unwrap().push(p.to_string());
            }
        }
    });

    let local = fx.local("auto-retry.bin");
    let cfg = crate::sftp::PipelineConfig {
        initial_window: 2,
        max_window: 4,
        stall_threshold: None,
        retry_backoffs_ms: [40, 80, 120],
    };
    let req = crate::sftp::OrchestratedDownloadRequest {
        session_id: fx.sid.clone(),
        remote_path: "/remote/auto-retry.bin".into(),
        local_path: local.to_string_lossy().to_string(),
        conflict_policy: "overwrite".into(),
        task_id: Some("dl-autoretry-1".into()),
        resumable: true,
        checkpoint_id: None,
    };
    let r = crate::sftp::download_orchestrated(
        &fx.ssh,
        &store,
        fx.app.clone(),
        req,
        None,
        None,
        None,
        cfg,
    )
    .await
    .expect("单次断流后任务内自动重试应无缝续传完成");
    assert_eq!(r["bytes"], json!(len));
    assert_eq!(std::fs::read(&local).unwrap(), *data);
    let recorded = phases.lock().unwrap().clone();
    assert!(
        recorded.iter().any(|p| p == "retrying"),
        "自动重试应发射 phase=retrying: {recorded:?}"
    );
    // 校验偏移 0 只被读过 1 次（任务内自动重试从断点续读，没有从 0 字节重下）
    let zero_reads = fx
        .observed
        .read_offsets
        .lock()
        .unwrap()
        .iter()
        .filter(|&&off| off == 0)
        .count();
    assert_eq!(zero_reads, 1, "断点自动重试不得从 0 字节重复下载");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn resumable_download_preserves_checkpoint_after_exhausted_retries_and_resumes_manually() {
    use std::sync::atomic::AtomicUsize;
    let len = 1 * MIB;
    let data = Arc::new(pattern(len));
    // 触发 4 次断流（1 次首试 + 3 次自动重试全部耗尽）
    let drops_remaining = Arc::new(AtomicUsize::new(4));
    let fx = Fixture::start(MockSftpOpts {
        data: data.clone(),
        drop_stream_after_offset: Some((512 * 1024, drops_remaining.clone())),
        ..Default::default()
    })
    .await;
    let store = Arc::new(crate::config::Store::load_plain(fx.dir.clone()));
    let sub = fx.local("manual-resume-dir");
    std::fs::create_dir_all(&sub).unwrap();
    let local = sub.join("movie.bin");
    let orig = b"untouched-existing-file".to_vec();
    std::fs::write(&local, &orig).unwrap();

    let cfg = crate::sftp::PipelineConfig {
        initial_window: 2,
        max_window: 4,
        stall_threshold: None,
        retry_backoffs_ms: [20, 40, 60],
    };
    let req1 = crate::sftp::OrchestratedDownloadRequest {
        session_id: fx.sid.clone(),
        remote_path: "/remote/movie.bin".into(),
        local_path: local.to_string_lossy().to_string(),
        conflict_policy: "overwrite".into(),
        task_id: Some("dl-manual-1".into()),
        resumable: true,
        checkpoint_id: None,
    };
    let r1 = crate::sftp::download_orchestrated(
        &fx.ssh,
        &store,
        fx.app.clone(),
        req1,
        None,
        None,
        None,
        cfg.clone(),
    )
    .await
    .expect("resumable 耗尽重试后应返回结构化断点失败信封");
    assert_eq!(r1["failed"], json!(true), "{r1}");
    assert_eq!(r1["resumable"], json!(true), "{r1}");
    let cp_id = r1["checkpointId"]
        .as_str()
        .expect("应返回 checkpointId")
        .to_string();
    let saved_bytes = r1["bytes"].as_u64().unwrap();
    assert!(
        saved_bytes >= 256 * 1024 && saved_bytes < len,
        "断点偏移应有效: {saved_bytes}"
    );
    assert_eq!(
        std::fs::read(&local).unwrap(),
        orig,
        "失败期间原正式文件绝不被触碰"
    );

    // 清除故障后带 checkpointId 手动继续下载
    fx.observed.read_offsets.lock().unwrap().clear();
    let req2 = crate::sftp::OrchestratedDownloadRequest {
        session_id: fx.sid.clone(),
        remote_path: "/remote/movie.bin".into(),
        local_path: local.to_string_lossy().to_string(),
        conflict_policy: "overwrite".into(),
        task_id: Some("dl-manual-1".into()),
        resumable: true,
        checkpoint_id: Some(cp_id.clone()),
    };
    let r2 = crate::sftp::download_orchestrated(
        &fx.ssh,
        &store,
        fx.app.clone(),
        req2,
        None,
        None,
        None,
        cfg,
    )
    .await
    .expect("手动续传应成功完成并原子发布");
    assert_eq!(r2["bytes"], json!(len));
    assert_eq!(std::fs::read(&local).unwrap(), *data);
    assert_eq!(
        list_dir_names(&sub),
        vec!["movie.bin".to_string()],
        "发布后无残留 .nbpart"
    );
    let offsets = fx.observed.read_offsets.lock().unwrap().clone();
    assert!(
        !offsets.contains(&0),
        "手动续传应直接校验尾窗并从断点继续，不应从 0 重读: {offsets:?}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn resume_validation_restarts_cleanly_when_remote_size_or_content_mutates() {
    use std::collections::HashMap;
    use std::sync::atomic::AtomicUsize;
    use std::sync::Mutex as StdMutex;
    let len = 768 * 1024;
    let v1 = pattern(len);
    let mut initial = HashMap::new();
    initial.insert("/remote/mut.bin".to_string(), (v1.clone(), 0o644));
    let files = Arc::new(StdMutex::new(initial));
    let drops = Arc::new(AtomicUsize::new(4));

    let fx = Fixture::start(MockSftpOpts {
        use_file_store: true,
        files: files.clone(),
        drop_stream_after_offset: Some((384 * 1024, drops)),
        ..Default::default()
    })
    .await;
    let store = Arc::new(crate::config::Store::load_plain(fx.dir.clone()));
    let sub = fx.local("mut-dir");
    std::fs::create_dir_all(&sub).unwrap();
    let local = sub.join("mut.bin");

    let cfg = crate::sftp::PipelineConfig {
        initial_window: 2,
        max_window: 4,
        stall_threshold: None,
        retry_backoffs_ms: [10, 20, 30],
    };
    let r1 = crate::sftp::download_orchestrated(
        &fx.ssh,
        &store,
        fx.app.clone(),
        crate::sftp::OrchestratedDownloadRequest {
            session_id: fx.sid.clone(),
            remote_path: "/remote/mut.bin".into(),
            local_path: local.to_string_lossy().to_string(),
            conflict_policy: "overwrite".into(),
            task_id: Some("dl-mut-1".into()),
            resumable: true,
            checkpoint_id: None,
        },
        None,
        None,
        None,
        cfg.clone(),
    )
    .await
    .unwrap();
    let cp_id = r1["checkpointId"].as_str().unwrap().to_string();

    // 同大小、同 mtime，但篡改断点前的字节 -> 尾窗 tailSha256 必须捕获并自动从头重下，绝不静默拼坏文件！
    let mut v2 = v1.clone();
    let saved_bytes = r1["bytes"].as_u64().unwrap() as usize;
    v2[saved_bytes - 1024] ^= 0xFF;
    v2[10] ^= 0xAA;
    files
        .lock()
        .unwrap()
        .insert("/remote/mut.bin".to_string(), (v2.clone(), 0o644));

    let r2 = crate::sftp::download_orchestrated(
        &fx.ssh,
        &store,
        fx.app.clone(),
        crate::sftp::OrchestratedDownloadRequest {
            session_id: fx.sid.clone(),
            remote_path: "/remote/mut.bin".into(),
            local_path: local.to_string_lossy().to_string(),
            conflict_policy: "overwrite".into(),
            task_id: Some("dl-mut-1".into()),
            resumable: true,
            checkpoint_id: Some(cp_id),
        },
        None,
        None,
        None,
        cfg,
    )
    .await
    .expect("远端内容变化时应自动放弃旧断点并从头下载新文件");
    assert_eq!(r2["bytes"], json!(len));
    assert_eq!(
        std::fs::read(&local).unwrap(),
        v2,
        "绝不可拼接旧半段与新半段"
    );
    assert_eq!(list_dir_names(&sub), vec!["mut.bin".to_string()]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn resume_crash_recovery_truncates_unconfirmed_trailing_bytes_after_bidirectional_tail_check()
{
    use std::sync::atomic::AtomicUsize;
    let len = 768 * 1024;
    let data = Arc::new(pattern(len));
    let drops = Arc::new(AtomicUsize::new(4));
    let fx = Fixture::start(MockSftpOpts {
        data: data.clone(),
        drop_stream_after_offset: Some((384 * 1024, drops)),
        ..Default::default()
    })
    .await;
    let store = Arc::new(crate::config::Store::load_plain(fx.dir.clone()));
    let sub = fx.local("crash-dir");
    std::fs::create_dir_all(&sub).unwrap();
    let local = sub.join("crash.bin");

    let cfg = crate::sftp::PipelineConfig {
        initial_window: 2,
        max_window: 4,
        stall_threshold: None,
        retry_backoffs_ms: [10, 20, 30],
    };
    let r1 = crate::sftp::download_orchestrated(
        &fx.ssh,
        &store,
        fx.app.clone(),
        crate::sftp::OrchestratedDownloadRequest {
            session_id: fx.sid.clone(),
            remote_path: "/remote/crash.bin".into(),
            local_path: local.to_string_lossy().to_string(),
            conflict_policy: "overwrite".into(),
            task_id: Some("dl-crash-1".into()),
            resumable: true,
            checkpoint_id: None,
        },
        None,
        None,
        None,
        cfg.clone(),
    )
    .await
    .unwrap();
    let cp_id = r1["checkpointId"].as_str().unwrap().to_string();

    // 模拟崩溃现场：本地 .nbpart 比台账记录的 writtenBytes 多出 8 KiB 未确认尾部脏字节
    let part_entry = std::fs::read_dir(&sub)
        .unwrap()
        .flatten()
        .find(|e| e.file_name().to_string_lossy().contains(".nbpart-"))
        .expect("应存在 .nbpart 临时文件")
        .path();
    {
        use std::io::Write;
        let mut f = std::fs::OpenOptions::new()
            .append(true)
            .open(&part_entry)
            .unwrap();
        f.write_all(&vec![0xDEu8; 8192]).unwrap();
    }

    let r2 = crate::sftp::download_orchestrated(
        &fx.ssh,
        &store,
        fx.app.clone(),
        crate::sftp::OrchestratedDownloadRequest {
            session_id: fx.sid.clone(),
            remote_path: "/remote/crash.bin".into(),
            local_path: local.to_string_lossy().to_string(),
            conflict_policy: "overwrite".into(),
            task_id: Some("dl-crash-1".into()),
            resumable: true,
            checkpoint_id: Some(cp_id),
        },
        None,
        None,
        None,
        cfg,
    )
    .await
    .expect("崩溃残留多出尾部字节时双向校验通过后应截齐并续传成功");
    assert_eq!(r2["bytes"], json!(len));
    assert_eq!(std::fs::read(&local).unwrap(), *data);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn resume_store_rejects_symlink_part_and_pause_vs_cancel_semantics() {
    let len = 1 * MIB;
    let data = Arc::new(pattern(len));
    let fx = Fixture::start(MockSftpOpts {
        data: data.clone(),
        read_delay: Duration::from_millis(8),
        ..Default::default()
    })
    .await;
    let state = app_state_for_sftp_fx(&fx);
    let sub = fx.local("pause-cancel-dir");
    std::fs::create_dir_all(&sub).unwrap();
    let local = sub.join("paused.bin");

    // 1) 暂停（keepPart=true）-> 返回 paused:true + checkpointId，保留 .nbpart；再 discardCheckpoint 清理
    let dl_app = fx.app.clone();
    let dl_state = state.clone();
    let dl_sid = fx.sid.clone();
    let dl_local = local.to_string_lossy().to_string();
    let dl_task = tokio::spawn(async move {
        crate::commands::nebula_invoke_generic(
            dl_app,
            &dl_state,
            "sftp:download".to_string(),
            json!({
                "sessionId": dl_sid,
                "remotePath": "/remote/paused.bin",
                "localPath": dl_local,
                "conflictPolicy": "overwrite",
                "taskId": "dl-pause-test",
                "resumable": true,
            }),
        )
        .await
        .unwrap()
    });
    assert!(
        wait_until(Duration::from_secs(3), || {
            fx.observed.reads.load(Ordering::SeqCst) >= 4
        })
        .await
    );
    let pause_ack = crate::commands::nebula_invoke_generic(
        fx.app.clone(),
        &state,
        "sftp:cancel".to_string(),
        json!({ "taskId": "dl-pause-test", "keepPart": true }),
    )
    .await
    .unwrap();
    assert_eq!(pause_ack["data"]["ok"], json!(true));
    let pause_res = dl_task.await.unwrap();
    assert_eq!(pause_res["ok"], json!(true), "{pause_res}");
    assert_eq!(pause_res["data"]["paused"], json!(true), "{pause_res}");
    assert_eq!(pause_res["data"]["resumable"], json!(true), "{pause_res}");
    let cp_id = pause_res["data"]["checkpointId"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(
        list_dir_names(&sub).iter().any(|n| n.contains(".nbpart-")),
        "暂停后必须保留 .nbpart"
    );

    // discardCheckpoint 清理 .nbpart
    let disc = crate::commands::nebula_invoke_generic(
        fx.app.clone(),
        &state,
        "sftp:discardCheckpoint".to_string(),
        json!({ "checkpointId": cp_id }),
    )
    .await
    .unwrap();
    assert_eq!(disc["data"]["removed"], json!(true));
    assert!(
        list_dir_names(&sub).is_empty(),
        "discardCheckpoint 后不得残留 .nbpart"
    );

    // 2) 取消优先于暂停：先发 keepPart=true 再发 keepPart=false -> 最终按取消清理 .nbpart
    crate::sftp::record_stop_intent("intent-priority-test", true);
    crate::sftp::record_stop_intent("intent-priority-test", false);
    // 再次 keepPart=true 不得覆盖已登记的 Cancel
    crate::sftp::record_stop_intent("intent-priority-test", true);

    let local2 = sub.join("cancel-beats-pause.bin");
    let cancel = Arc::new(AtomicBool::new(true));
    let r = crate::sftp::download_orchestrated(
        &fx.ssh,
        &state.store,
        fx.app.clone(),
        crate::sftp::OrchestratedDownloadRequest {
            session_id: fx.sid.clone(),
            remote_path: "/remote/paused.bin".into(),
            local_path: local2.to_string_lossy().to_string(),
            conflict_policy: "overwrite".into(),
            task_id: Some("intent-priority-test".into()),
            resumable: true,
            checkpoint_id: None,
        },
        Some(cancel),
        None,
        None,
        crate::sftp::PipelineConfig::default(),
    )
    .await
    .unwrap();
    assert_eq!(r["cancelled"], json!(true));
    assert!(r.get("paused").is_none());
    assert!(list_dir_names(&sub).is_empty());

    // 3) Unix 符号链接防护：若已登记断点的 .nbpart 被篡改为 symlink，续传与 discard 均绝不跟随或删除链接目标
    #[cfg(unix)]
    {
        let victim = fx.local("victim-secret.txt");
        std::fs::write(&victim, b"do-not-delete").unwrap();
        let fake_part = sub.join(".evil.nbpart-12345678");
        std::os::unix::fs::symlink(&victim, &fake_part).unwrap();
        let rstore = crate::sftp::DownloadResumeStore::for_store(&state.store);
        rstore
            .upsert(crate::sftp::DownloadCheckpoint {
                checkpoint_id: "cp-symlink-test".into(),
                host_summary: "test@127.0.0.1:22".into(),
                remote_path: "/remote/paused.bin".into(),
                local_path: sub.join("evil.bin").to_string_lossy().to_string(),
                part_path: fake_part.to_string_lossy().to_string(),
                remote_size: len,
                remote_mtime: Some(1_700_000_000),
                written_bytes: 13,
                tail_sha256: crate::sftp::sha256_of(b"do-not-delete"),
                tail_len: 13,
                updated_at_ms: u64::MAX / 2,
            })
            .await
            .unwrap();
        let removed = rstore.discard_checkpoint("cp-symlink-test").await.unwrap();
        assert!(removed, "应从台账移除符号链接断点");
        assert!(
            fake_part.symlink_metadata().is_ok(),
            "不得删除符号链接本身或跟随删除目标"
        );
        assert_eq!(std::fs::read(&victim).unwrap(), b"do-not-delete");
        let _ = std::fs::remove_file(&fake_part);
    }
}

// ───────────────────────── Sol Review Round 1 专项回归测试 ─────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn zero_byte_download_requires_open_and_eof_probe_before_publishing() {
    use std::collections::HashSet;
    let mut fail_open = HashSet::new();
    fail_open.insert("/remote/empty-denied.bin".to_string());
    let fx = Fixture::start(MockSftpOpts {
        data: Arc::new(Vec::new()),
        fail_read_open_paths: fail_open,
        ..Default::default()
    })
    .await;
    let state = app_state_for_sftp_fx(&fx);
    let local = fx.local("keep-existing.bin");
    std::fs::write(&local, b"original-must-survive").unwrap();

    // P1 #1: 0 字节文件若 OPEN 失败绝不可跳过校验直接覆盖本地文件
    let res = crate::commands::nebula_invoke_generic(
        fx.app.clone(),
        &state,
        "sftp:download".to_string(),
        json!({
            "sessionId": fx.sid,
            "remotePath": "/remote/empty-denied.bin",
            "localPath": local.to_string_lossy(),
            "conflictPolicy": "overwrite",
            "resumable": true,
        }),
    )
    .await
    .unwrap();
    assert_eq!(
        res["ok"],
        json!(false),
        "OPEN 失败的 0 字节文件绝不可返回成功: {res}"
    );
    assert_eq!(std::fs::read(&local).unwrap(), b"original-must-survive");

    // 正常可读的 0 字节文件应完成 OPEN + EOF 探针并成功覆盖
    let ok_res = crate::commands::nebula_invoke_generic(
        fx.app.clone(),
        &state,
        "sftp:download".to_string(),
        json!({
            "sessionId": fx.sid,
            "remotePath": "/remote/empty-ok.bin",
            "localPath": local.to_string_lossy(),
            "conflictPolicy": "overwrite",
            "resumable": true,
        }),
    )
    .await
    .unwrap();
    assert_eq!(ok_res["ok"], json!(true), "{ok_res}");
    assert_eq!(std::fs::read(&local).unwrap(), b"");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn non_resumable_auto_retry_tracks_tail_and_restarts_cleanly_on_mutation() {
    use std::collections::HashMap;
    use std::sync::atomic::AtomicUsize;
    use std::sync::Mutex as StdMutex;
    let len = 512 * 1024;
    let v1 = pattern(len);
    let mut v2 = v1.clone();
    for b in &mut v2 {
        *b ^= 0x5A;
    }
    let mut initial = HashMap::new();
    initial.insert("/remote/nonresumable.bin".to_string(), (v1.clone(), 0o644));
    let files = Arc::new(StdMutex::new(initial));
    let drops = Arc::new(AtomicUsize::new(1));
    let fx = Fixture::start(MockSftpOpts {
        use_file_store: true,
        files: files.clone(),
        drop_stream_after_offset: Some((256 * 1024, drops)),
        ..Default::default()
    })
    .await;
    let store = Arc::new(crate::config::Store::load_plain(fx.dir.clone()));
    let local = fx.local("nonresumable.bin");

    // 在首次断流后立即原地篡改远端文件内容（同大小同 mtime），验证 resumable=false 任务内重试绝不拼出混合内容
    let files_bg = files.clone();
    let observed_bg = fx.observed.clone();
    let v2_bg = v2.clone();
    tokio::spawn(async move {
        let _ = wait_until(Duration::from_secs(3), || {
            observed_bg
                .read_offsets
                .lock()
                .unwrap()
                .iter()
                .any(|&o| o >= 256 * 1024)
        })
        .await;
        files_bg
            .lock()
            .unwrap()
            .insert("/remote/nonresumable.bin".to_string(), (v2_bg, 0o644));
    });

    let cfg = crate::sftp::PipelineConfig {
        initial_window: 2,
        max_window: 4,
        stall_threshold: None,
        retry_backoffs_ms: [80, 120, 160],
    };
    let r = crate::sftp::download_orchestrated(
        &fx.ssh,
        &store,
        fx.app.clone(),
        crate::sftp::OrchestratedDownloadRequest {
            session_id: fx.sid.clone(),
            remote_path: "/remote/nonresumable.bin".into(),
            local_path: local.to_string_lossy().to_string(),
            conflict_policy: "overwrite".into(),
            task_id: Some("dl-nonresumable-mut".into()),
            resumable: false,
            checkpoint_id: None,
        },
        None,
        None,
        None,
        cfg,
    )
    .await
    .expect("resumable=false 在远端变更时应截断重来并下载完整 v2");
    assert_eq!(r["bytes"], json!(len));
    assert_eq!(std::fs::read(&local).unwrap(), v2, "绝不可混入旧半段字节");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn short_read_under_small_max_read_len_and_tiny_replies_never_panics_or_bloats() {
    // P1 #3 + P2 #12: 服务端声明 max_read_len=1024 (< 4096) 且每次仅返 300B 短读，不得 clamp panic 且逐字节一致
    let len = 32 * 1024 + 111;
    let data = Arc::new(pattern(len));
    let fx = Fixture::start(MockSftpOpts {
        data: data.clone(),
        advertised_limits: Some((1024, 64)),
        max_read_len_cap: Some(300),
        ..Default::default()
    })
    .await;
    let sftp = fx.open_sftp().await;
    assert_eq!(sftp.max_read_len(), 1024);
    let local = fx.local("small-limit.bin");
    let r = crate::sftp::download(
        sftp,
        fx.app.clone(),
        fx.sid.clone(),
        "/remote/small-limit.bin",
        local.to_str().unwrap(),
        "download",
        None,
        None,
    )
    .await
    .expect("max_read_len < 4096 下的短读下载应无 panic 完成");
    assert_eq!(r["bytes"], json!(len));
    assert_eq!(std::fs::read(&local).unwrap(), *data);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancel_arriving_during_pause_save_atomically_cleans_checkpoint_and_part() {
    // P1 #4: 暂停保存期间收到 sftp:cancel { keepPart: false } 必须立即回滚并清理断点 + .nbpart
    let len = 1 * MIB;
    let data = Arc::new(pattern(len));
    let fx = Fixture::start(MockSftpOpts {
        data: data.clone(),
        read_delay: Duration::from_millis(6),
        ..Default::default()
    })
    .await;
    let state = app_state_for_sftp_fx(&fx);
    let sub = fx.local("pause-to-cancel-race");
    std::fs::create_dir_all(&sub).unwrap();
    let local = sub.join("race.bin");
    let task_id = "dl-pause-upgrade-cancel";

    let cancel_flag = Arc::new(AtomicBool::new(false));
    state
        .transfer_aborts
        .lock()
        .unwrap()
        .insert(task_id.to_string(), cancel_flag.clone());

    let aborts_for_gate = state.transfer_aborts.clone();
    let flag_for_gate = cancel_flag.clone();
    let pause_gate: crate::sftp::PauseGate = Arc::new(move |want_pause: bool| {
        let mut aborts = aborts_for_gate.lock().unwrap();
        let intent = crate::sftp::stop_intent_of(Some(task_id));
        let cancelled = flag_for_gate.load(Ordering::Acquire);
        let outcome = if want_pause {
            if intent == Some(crate::sftp::StopIntent::Pause) {
                crate::sftp::TerminalGateOutcome::PauseRequested
            } else {
                crate::sftp::TerminalGateOutcome::Cancelled
            }
        } else if !cancelled {
            crate::sftp::TerminalGateOutcome::Allow
        } else if intent == Some(crate::sftp::StopIntent::Pause) {
            crate::sftp::TerminalGateOutcome::PauseRequested
        } else {
            crate::sftp::TerminalGateOutcome::Cancelled
        };
        if outcome != crate::sftp::TerminalGateOutcome::Cancelled
            && aborts
                .get(task_id)
                .is_some_and(|c| Arc::ptr_eq(c, &flag_for_gate))
        {
            aborts.remove(task_id);
        }
        outcome
    });

    let (entered_tx, entered_rx) = std::sync::mpsc::channel::<()>();
    let (resume_tx, resume_rx) = std::sync::mpsc::channel::<()>();
    let hook = Box::new(move || {
        let _ = entered_tx.send(());
        let _ = resume_rx.recv();
    });

    let dl_ssh = fx.ssh.clone();
    let dl_store = state.store.clone();
    let dl_app = fx.app.clone();
    let dl_sid = fx.sid.clone();
    let dl_local = local.to_string_lossy().to_string();
    let dl_cancel = cancel_flag.clone();
    let dl_task = tokio::spawn(async move {
        crate::sftp::download_orchestrated_for_test(
            &dl_ssh,
            &dl_store,
            dl_app,
            crate::sftp::OrchestratedDownloadRequest {
                session_id: dl_sid,
                remote_path: "/remote/race.bin".into(),
                local_path: dl_local,
                conflict_policy: "overwrite".into(),
                task_id: Some(task_id.into()),
                resumable: true,
                checkpoint_id: None,
            },
            Some(dl_cancel),
            None,
            Some(pause_gate),
            crate::sftp::PipelineConfig::default(),
            Some(hook),
        )
        .await
    });

    assert!(
        wait_until(Duration::from_secs(3), || {
            fx.observed.reads.load(Ordering::SeqCst) >= 4
        })
        .await
    );
    // 先发暂停（keepPart: true），等编排器落盘完成停在 pause_gate 之前
    let ack1 = crate::commands::nebula_invoke_generic(
        fx.app.clone(),
        &state,
        "sftp:cancel".to_string(),
        json!({ "taskId": task_id, "keepPart": true }),
    )
    .await
    .unwrap();
    assert_eq!(ack1["data"]["ok"], json!(true));
    tokio::task::spawn_blocking(move || entered_rx.recv().unwrap())
        .await
        .unwrap();

    // 在 pause_gate 之前注入真正取消（keepPart: false）
    let ack2 = crate::commands::nebula_invoke_generic(
        fx.app.clone(),
        &state,
        "sftp:cancel".to_string(),
        json!({ "taskId": task_id, "keepPart": false }),
    )
    .await
    .unwrap();
    assert_eq!(ack2["data"]["ok"], json!(true));
    resume_tx.send(()).unwrap();

    let res = dl_task.await.unwrap().expect("应返回 cancelled 信封");
    assert_eq!(res["cancelled"], json!(true), "{res}");
    assert!(
        res.get("paused").is_none(),
        "升级为取消后绝不可返回 paused:true: {res}"
    );
    assert!(
        list_dir_names(&sub).is_empty(),
        "升级为取消后必须删除 .nbpart"
    );
    assert!(
        crate::sftp::DownloadResumeStore::for_store(&state.store)
            .list_checkpoints()
            .is_empty(),
        "升级为取消后必须清理台账断点"
    );
    state.transfer_aborts.lock().unwrap().remove(task_id);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn list_checkpoints_discovers_after_restart_and_mismatch_never_deletes_unrelated_checkpoint()
{
    // P1 #5 + P1 #6 + P1 #7: 持久化重启发现、规范化路径别名防重锁、身份不匹配不删无关断点、缺 mtime 拒续传
    use std::sync::atomic::AtomicUsize;
    let len = 768 * 1024;
    let data = Arc::new(pattern(len));
    let drops = Arc::new(AtomicUsize::new(4));
    let omit_mtime = Arc::new(AtomicBool::new(false));
    let fx = Fixture::start(MockSftpOpts {
        data: data.clone(),
        drop_stream_after_offset: Some((384 * 1024, drops)),
        omit_mtime: omit_mtime.clone(),
        ..Default::default()
    })
    .await;
    let state = app_state_for_sftp_fx(&fx);
    let sub = fx.local("cp-discover-dir");
    std::fs::create_dir_all(&sub).unwrap();
    let local = sub.join("alpha.bin");

    let cfg = crate::sftp::PipelineConfig {
        initial_window: 2,
        max_window: 4,
        stall_threshold: None,
        retry_backoffs_ms: [10, 20, 30],
    };
    let r1 = crate::sftp::download_orchestrated(
        &fx.ssh,
        &state.store,
        fx.app.clone(),
        crate::sftp::OrchestratedDownloadRequest {
            session_id: fx.sid.clone(),
            remote_path: "/remote/alpha.bin".into(),
            local_path: local.to_string_lossy().to_string(),
            conflict_policy: "overwrite".into(),
            task_id: Some("dl-discover-1".into()),
            resumable: true,
            checkpoint_id: None,
        },
        None,
        None,
        None,
        cfg.clone(),
    )
    .await
    .unwrap();
    let cp_id = r1["checkpointId"].as_str().unwrap().to_string();

    // 1) sftp:listCheckpoints IPC 与全新 Store（模拟应用重启）均能发现该断点
    let listed = crate::commands::nebula_invoke_generic(
        fx.app.clone(),
        &state,
        "sftp:listCheckpoints".to_string(),
        json!({}),
    )
    .await
    .unwrap();
    assert_eq!(listed["ok"], json!(true));
    assert_eq!(listed["data"]["checkpoints"].as_array().unwrap().len(), 1);
    assert_eq!(
        listed["data"]["checkpoints"][0]["checkpointId"],
        json!(cp_id)
    );
    let restarted_store = Arc::new(crate::config::Store::load_plain(fx.dir.clone()));
    let restarted_cps =
        crate::sftp::DownloadResumeStore::for_store(&restarted_store).list_checkpoints();
    assert_eq!(restarted_cps.len(), 1);
    assert_eq!(restarted_cps[0].checkpoint_id, cp_id);

    // 2) 用无关 remotePath/localPath 携带该 cp_id 启动下载（Mismatch）绝不能删除原断点与原 .nbpart！
    let other_local = sub.join("beta.bin");
    let part_before: Vec<String> = list_dir_names(&sub)
        .into_iter()
        .filter(|n| n.contains(".nbpart-"))
        .collect();
    assert_eq!(part_before.len(), 1);
    let r_other = crate::sftp::download_orchestrated(
        &fx.ssh,
        &state.store,
        fx.app.clone(),
        crate::sftp::OrchestratedDownloadRequest {
            session_id: fx.sid.clone(),
            remote_path: "/remote/other.bin".into(),
            local_path: other_local.to_string_lossy().to_string(),
            conflict_policy: "overwrite".into(),
            task_id: Some("dl-other-1".into()),
            resumable: true,
            checkpoint_id: Some(cp_id.clone()),
        },
        None,
        None,
        None,
        cfg.clone(),
    )
    .await
    .unwrap();
    assert_eq!(r_other["bytes"], json!(len));
    assert_eq!(
        crate::sftp::DownloadResumeStore::for_store(&state.store)
            .list_checkpoints()
            .len(),
        1,
        "任务身份不匹配时绝不可删除无关断点"
    );
    assert!(
        sub.join(&part_before[0]).exists(),
        "无关断点的 .nbpart 必须保留"
    );

    // 3) 远端 stat 丢失 mtime 时（cp 记录了 Some(mtime)）严格判定失效并从头重下，不静默续拼
    omit_mtime.store(true, Ordering::SeqCst);
    fx.observed.read_offsets.lock().unwrap().clear();
    let r_nomtime = crate::sftp::download_orchestrated(
        &fx.ssh,
        &state.store,
        fx.app.clone(),
        crate::sftp::OrchestratedDownloadRequest {
            session_id: fx.sid.clone(),
            remote_path: "/remote/alpha.bin".into(),
            local_path: local.to_string_lossy().to_string(),
            conflict_policy: "overwrite".into(),
            task_id: Some("dl-nomtime-1".into()),
            resumable: true,
            checkpoint_id: Some(cp_id.clone()),
        },
        None,
        None,
        None,
        cfg,
    )
    .await
    .unwrap();
    assert_eq!(r_nomtime["bytes"], json!(len));
    assert!(
        fx.observed.read_offsets.lock().unwrap().contains(&0),
        "远端 mtime 缺失时应拒绝复用断点并从 0 字节重下"
    );

    // 4) 规范化本地锁键：`.` / 符号链接父目录别名指向同一文件应被活跃锁互斥拦截
    #[cfg(unix)]
    {
        let alias_dir = fx.local("alias-parent");
        std::os::unix::fs::symlink(&sub, &alias_dir).unwrap();
        let rstore = crate::sftp::DownloadResumeStore::for_store(&state.store);
        let _g1 = rstore
            .try_acquire_active(None, &sub.join("./same.bin"))
            .expect("首次锁定应成功");
        let err = rstore
            .try_acquire_active(None, &alias_dir.join("same.bin"))
            .err()
            .expect("符号链接父目录别名指向同一文件应被互斥拦截");
        assert!(err.contains("正在写入"), "{err}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn repeated_dedicated_downloads_explicitly_close_ssh_channels_under_quota_and_fallback_on_subsystem_failure(
) {
    // P1 #8: 严格 max_sftp_channels=2（1 条控制通道 + 1 条专用通道），连续执行 4 次大文件下载，
    // 若专用通道未显式发 SSH CHANNEL_CLOSE 释放名额，第 2 次起就会耗尽配额。
    {
        let len = 640 * 1024;
        let data = Arc::new(pattern(len));
        let fx = Fixture::start(MockSftpOpts {
            data: data.clone(),
            max_sftp_channels: Some(2),
            ..Default::default()
        })
        .await;
        let _cached = fx.open_sftp().await;
        let state = app_state_for_sftp_fx(&fx);
        for i in 0..4 {
            let local = fx.local(&format!("seq-dedicated-{i}.bin"));
            let res = crate::commands::nebula_invoke_generic(
                fx.app.clone(),
                &state,
                "sftp:download".to_string(),
                json!({
                    "sessionId": fx.sid,
                    "remotePath": format!("/remote/seq-{i}.bin"),
                    "localPath": local.to_string_lossy(),
                    "conflictPolicy": "overwrite",
                    "taskId": format!("dl-seq-ded-{i}"),
                    "resumable": true,
                }),
            )
            .await
            .unwrap();
            assert_eq!(res["ok"], json!(true), "第 {i} 次专用下载应成功: {res}");
            assert_eq!(std::fs::read(&local).unwrap(), *data);
        }
        assert!(
            fx.observed.subsystems.load(Ordering::SeqCst) >= 5,
            "4 次连续大文件下载均应成功开启并释放独立专用通道（1 控制 + 4 专用）"
        );
    }

    // P1 #10: 第 2 条子系统请求返回 CHANNEL_FAILURE 时优雅回退共享缓存通道，且控制通道保持健康可用
    {
        let len = 640 * 1024;
        let data = Arc::new(pattern(len));
        let fx = Fixture::start(MockSftpOpts {
            data: data.clone(),
            reject_sftp_subsystem_after: Some(1),
            ..Default::default()
        })
        .await;
        let cached_before = fx.open_sftp().await;
        let state = app_state_for_sftp_fx(&fx);
        let local = fx.local("subsystem-fallback.bin");
        let res = crate::commands::nebula_invoke_generic(
            fx.app.clone(),
            &state,
            "sftp:download".to_string(),
            json!({
                "sessionId": fx.sid,
                "remotePath": "/remote/sub-fb.bin",
                "localPath": local.to_string_lossy(),
                "conflictPolicy": "overwrite",
                "taskId": "dl-sub-fb",
                "resumable": true,
            }),
        )
        .await
        .unwrap();
        assert_eq!(
            res["ok"],
            json!(true),
            "子系统拒绝应回退共享通道成功: {res}"
        );
        assert_eq!(std::fs::read(&local).unwrap(), *data);
        let cached_after = fx
            .ssh
            .cached_sftp(&fx.sid)
            .await
            .expect("控制通道应保持可用");
        assert!(Arc::ptr_eq(&cached_before, &cached_after));
        assert!(cached_after.metadata("/remote/sub-fb.bin").await.is_ok());
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn shared_channel_close_nowait_and_timed_out_close_never_leak_handle_accounting() {
    // P1 #9: 服务端声明 max_open_handles=2，反复执行 close_handle_nowait 及外部超时取消的 close_handle，
    // 绝不触发 `handle limit reached`。
    let fx = Fixture::start(MockSftpOpts {
        data: Arc::new(pattern(128 * 1024)),
        advertised_limits: Some((65536, 2)),
        close_delay: Duration::from_millis(120),
        ..Default::default()
    })
    .await;
    let sftp = fx.open_sftp().await;

    for i in 0..8 {
        let h = sftp
            .open_read_handle("/remote/handles.bin")
            .await
            .unwrap_or_else(|e| {
                panic!("第 {i} 次 close_nowait 后打开句柄不应触发 handle limit: {e}")
            });
        let d = sftp
            .read_nowait(&h, 0, 1024)
            .unwrap()
            .recv(5)
            .await
            .unwrap();
        assert_eq!(d.data.len(), 1024);
        sftp.close_handle_nowait(h);
    }

    for i in 0..6 {
        let h = sftp
            .open_read_handle("/remote/handles.bin")
            .await
            .unwrap_or_else(|e| panic!("第 {i} 次超时 close 后打开句柄不应触发 handle limit: {e}"));
        // 刻意 20ms 超时短于服务端 120ms CLOSE 延迟，验证外部 drop future 时释放句柄计数与 requests 登记
        let _ = tokio::time::timeout(Duration::from_millis(20), sftp.close_handle(h)).await;
    }

    let final_h = sftp
        .open_read_handle("/remote/handles.bin")
        .await
        .expect("最终仍可正常打开句柄");
    sftp.close_handle_nowait(final_h);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn retry_backoff_aborts_promptly_when_ssh_session_disconnects() {
    // P2 #13: 退避等待期间 SSH 连接断开必须立即唤醒退出，绝不傻等 10s 退避窗口
    use std::sync::atomic::AtomicUsize;
    let len = 640 * 1024;
    let drops = Arc::new(AtomicUsize::new(2));
    let fx = Fixture::start(MockSftpOpts {
        data: Arc::new(pattern(len)),
        drop_stream_after_offset: Some((256 * 1024, drops)),
        ..Default::default()
    })
    .await;
    let store = Arc::new(crate::config::Store::load_plain(fx.dir.clone()));
    let local = fx.local("backoff-disc.bin");

    let ssh_bg = fx.ssh.clone();
    let sid_bg = fx.sid.clone();
    let obs_bg = fx.observed.clone();
    tokio::spawn(async move {
        let _ = wait_until(Duration::from_secs(3), || {
            obs_bg
                .read_offsets
                .lock()
                .unwrap()
                .iter()
                .any(|&o| o >= 256 * 1024)
        })
        .await;
        tokio::time::sleep(Duration::from_millis(80)).await;
        ssh_bg.disconnect(&sid_bg).await;
    });

    let started = std::time::Instant::now();
    let cfg = crate::sftp::PipelineConfig {
        initial_window: 2,
        max_window: 4,
        stall_threshold: None,
        retry_backoffs_ms: [10_000, 10_000, 10_000],
    };
    let res = crate::sftp::download_orchestrated(
        &fx.ssh,
        &store,
        fx.app.clone(),
        crate::sftp::OrchestratedDownloadRequest {
            session_id: fx.sid.clone(),
            remote_path: "/remote/backoff-disc.bin".into(),
            local_path: local.to_string_lossy().to_string(),
            conflict_policy: "overwrite".into(),
            task_id: Some("dl-backoff-disc".into()),
            resumable: true,
            checkpoint_id: None,
        },
        None,
        None,
        None,
        cfg,
    )
    .await
    .expect("连接断开后应立即保留断点并返回失败信封");
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_secs(3),
        "退避期间断连应秒级唤醒退出而非等待 10s 退避（实际 {:?}）",
        elapsed
    );
    assert_eq!(res["failed"], json!(true), "{res}");
    assert_eq!(res["resumable"], json!(true), "{res}");
}

// ───────────────────────── Sol Review Round 2 专项回归测试 ─────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn file_drop_during_pending_shutdown_does_not_double_decrement_shared_handle_count() {
    // P1 #6: 服务端限制 max_open_handles=2，同时持有 f1 与 f2；
    // f1 进入 pending shutdown 后被直接 drop，句柄计数只能扣减 1 次（f2 仍占 1 个名额）。
    use tokio::io::AsyncWriteExt;
    let fx = Fixture::start(MockSftpOpts {
        data: Arc::new(pattern(64 * 1024)),
        advertised_limits: Some((65536, 2)),
        close_delay: Duration::from_millis(200),
        ..Default::default()
    })
    .await;
    let sftp = fx.open_sftp().await;
    let mut f1 = sftp.open("/remote/h1.bin").await.unwrap();
    let f2 = sftp.open("/remote/h2.bin").await.unwrap();
    // 此时已占 2/2，再开第 3 个应触发 handle limit reached
    let limit_err = sftp
        .open("/remote/h3.bin")
        .await
        .err()
        .expect("应触发 handle limit");
    assert!(
        limit_err.to_string().contains("handle limit"),
        "{limit_err}"
    );

    // 让 f1 进入 pending shutdown，然后在完成前强行 drop f1
    let _ = tokio::time::timeout(Duration::from_millis(15), f1.shutdown()).await;
    drop(f1);

    // 应恰好腾出 1 个名额（可开 f3），但绝不能把 f2 的名额一并扣成 0（开 f4 仍必须被限流）
    let f3 = sftp
        .open("/remote/h3.bin")
        .await
        .ok()
        .expect("释放 f1 后应腾出 1 个名额");
    let still_limited = sftp
        .open("/remote/h4.bin")
        .await
        .err()
        .expect("f2 与 f3 均仍存活，计数不得被双扣到允许第 3 个并发句柄");
    assert!(
        still_limited.to_string().contains("handle limit"),
        "{still_limited}"
    );
    drop(f3);
    drop(f2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn shared_sftp_cache_eviction_explicitly_closes_ssh_channel_under_strict_quota() {
    // P1 #5: 严格 max_sftp_channels=1 下反复 forget_sftp + open_sftp，
    // 若缓存驱逐未触发显式 SSH CHANNEL_CLOSE，第 2 次建连就会因配额耗尽失败。
    let fx = Fixture::start(MockSftpOpts {
        data: Arc::new(pattern(8 * 1024)),
        max_sftp_channels: Some(1),
        ..Default::default()
    })
    .await;
    for i in 0..4 {
        let sftp =
            fx.ssh.open_sftp(&fx.sid).await.unwrap_or_else(|e| {
                panic!("第 {i} 次重建共享 SFTP 通道不应被旧半开通道占满配额: {e}")
            });
        assert!(sftp.metadata("/remote/f.bin").await.is_ok());
        drop(sftp);
        fx.ssh.forget_sftp(&fx.sid).await;
    }
    assert!(fx.observed.subsystems.load(Ordering::SeqCst) >= 4);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancel_during_failure_checkpoint_save_rolls_back_and_non_download_cancel_never_leaks_stop_intents(
) {
    // P1 #3a: 上传/目录等非单文件下载任务的 sftp:cancel 不得向 STOP_INTENTS 泄漏条目
    let before = crate::sftp::stop_intents_len_for_test();
    crate::sftp::record_stop_intent("upload-task-no-leak-1", true);
    crate::sftp::record_stop_intent("tree-task-no-leak-2", false);
    assert_eq!(
        crate::sftp::stop_intents_len_for_test(),
        before,
        "非支持暂停的任务调用 record_stop_intent 不得泄漏全局映射"
    );

    // P1 #3b: finalize_failure 保存断点期间收到 sftp:cancel 必须原子回滚断点与 .nbpart 并返回 cancelled:true
    use std::sync::atomic::AtomicUsize;
    let len = 768 * 1024;
    let drops = Arc::new(AtomicUsize::new(4));
    let fx = Fixture::start(MockSftpOpts {
        data: Arc::new(pattern(len)),
        drop_stream_after_offset: Some((384 * 1024, drops)),
        ..Default::default()
    })
    .await;
    let state = app_state_for_sftp_fx(&fx);
    let sub = fx.local("fail-cancel-race");
    std::fs::create_dir_all(&sub).unwrap();
    let local = sub.join("fail-race.bin");
    let task_id = "dl-fail-cancel-race";

    let cancel_flag = Arc::new(AtomicBool::new(false));
    state
        .transfer_aborts
        .lock()
        .unwrap()
        .insert(task_id.to_string(), cancel_flag.clone());
    let aborts_for_gate = state.transfer_aborts.clone();
    let flag_for_gate = cancel_flag.clone();
    let gate: crate::sftp::PauseGate = Arc::new(move |want_pause: bool| {
        let mut aborts = aborts_for_gate.lock().unwrap();
        let intent = crate::sftp::stop_intent_of(Some(task_id));
        let cancelled = flag_for_gate.load(Ordering::Acquire);
        let outcome = if want_pause {
            if intent == Some(crate::sftp::StopIntent::Pause) {
                crate::sftp::TerminalGateOutcome::PauseRequested
            } else {
                crate::sftp::TerminalGateOutcome::Cancelled
            }
        } else if !cancelled {
            crate::sftp::TerminalGateOutcome::Allow
        } else if intent == Some(crate::sftp::StopIntent::Pause) {
            crate::sftp::TerminalGateOutcome::PauseRequested
        } else {
            crate::sftp::TerminalGateOutcome::Cancelled
        };
        if outcome != crate::sftp::TerminalGateOutcome::Cancelled
            && aborts
                .get(task_id)
                .is_some_and(|c| Arc::ptr_eq(c, &flag_for_gate))
        {
            aborts.remove(task_id);
        }
        outcome
    });

    let (entered_tx, entered_rx) = std::sync::mpsc::channel::<()>();
    let (resume_tx, resume_rx) = std::sync::mpsc::channel::<()>();
    let hook = Box::new(move || {
        let _ = entered_tx.send(());
        let _ = resume_rx.recv();
    });

    let dl_ssh = fx.ssh.clone();
    let dl_store = state.store.clone();
    let dl_app = fx.app.clone();
    let dl_sid = fx.sid.clone();
    let dl_local = local.to_string_lossy().to_string();
    let dl_cancel = cancel_flag.clone();
    let dl_task = tokio::spawn(async move {
        crate::sftp::download_orchestrated_for_test(
            &dl_ssh,
            &dl_store,
            dl_app,
            crate::sftp::OrchestratedDownloadRequest {
                session_id: dl_sid,
                remote_path: "/remote/fail-race.bin".into(),
                local_path: dl_local,
                conflict_policy: "overwrite".into(),
                task_id: Some(task_id.into()),
                resumable: true,
                checkpoint_id: None,
            },
            Some(dl_cancel),
            None,
            Some(gate),
            crate::sftp::PipelineConfig {
                initial_window: 2,
                max_window: 4,
                stall_threshold: None,
                retry_backoffs_ms: [10, 20, 30],
            },
            Some(hook),
        )
        .await
    });

    tokio::task::spawn_blocking(move || entered_rx.recv().unwrap())
        .await
        .unwrap();
    let cancel_ack = crate::commands::nebula_invoke_generic(
        fx.app.clone(),
        &state,
        "sftp:cancel".to_string(),
        json!({ "taskId": task_id, "keepPart": false }),
    )
    .await
    .unwrap();
    assert_eq!(cancel_ack["data"]["ok"], json!(true));
    resume_tx.send(()).unwrap();

    let res = dl_task
        .await
        .unwrap()
        .expect("失败保存期间收到取消应返回 cancelled");
    assert_eq!(res["cancelled"], json!(true), "{res}");
    assert!(res.get("failed").is_none(), "取消优先于失败断点保留: {res}");
    assert!(list_dir_names(&sub).is_empty(), "必须清理 .nbpart");
    assert!(crate::sftp::DownloadResumeStore::for_store(&state.store)
        .list_checkpoints()
        .is_empty());
    state.transfer_aborts.lock().unwrap().remove(task_id);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn host_mismatch_checkpoint_refuses_overwrite_and_oversized_reply_and_eof_tail_are_handled() {
    // P1 #7: checkpoint 属于另一台主机时返回明确 host_mismatch，绝不覆盖本地文件且保留原断点
    let len = 256 * 1024;
    let fx = Fixture::start(MockSftpOpts {
        data: Arc::new(pattern(len)),
        ..Default::default()
    })
    .await;
    let state = app_state_for_sftp_fx(&fx);
    let sub = fx.local("host-mismatch-dir");
    std::fs::create_dir_all(&sub).unwrap();
    let local = sub.join("protected.bin");
    std::fs::write(&local, b"keep-local-intact").unwrap();
    let part = sub.join(".protected.bin.nbpart-deadbeef");
    std::fs::write(&part, &pattern(64 * 1024)).unwrap();

    let rstore = crate::sftp::DownloadResumeStore::for_store(&state.store);
    rstore
        .upsert(crate::sftp::DownloadCheckpoint {
            checkpoint_id: "cp-other-host".into(),
            host_summary: "otheruser@192.0.2.99:2222".into(),
            remote_path: "/remote/protected.bin".into(),
            local_path: local.to_string_lossy().to_string(),
            part_path: part.to_string_lossy().to_string(),
            remote_size: len,
            remote_mtime: Some(1_700_000_000),
            written_bytes: 64 * 1024,
            tail_sha256: crate::sftp::sha256_of(&pattern(64 * 1024)),
            tail_len: 64 * 1024,
            updated_at_ms: u64::MAX / 2,
        })
        .await
        .unwrap();

    let res = crate::commands::nebula_invoke_generic(
        fx.app.clone(),
        &state,
        "sftp:download".to_string(),
        json!({
            "sessionId": fx.sid,
            "remotePath": "/remote/protected.bin",
            "localPath": local.to_string_lossy(),
            "conflictPolicy": "overwrite",
            "taskId": "dl-host-mismatch",
            "resumable": true,
            "checkpointId": "cp-other-host",
        }),
    )
    .await
    .unwrap();
    assert_eq!(res["ok"], json!(true), "{res}");
    assert_eq!(res["data"]["failed"], json!(true), "{res}");
    assert_eq!(res["data"]["errorCode"], json!("host_mismatch"), "{res}");
    assert_eq!(
        std::fs::read(&local).unwrap(),
        b"keep-local-intact",
        "跨主机断点不匹配时绝不可覆盖本地目标文件"
    );
    assert!(
        part.exists(),
        "跨主机断点不匹配时绝不可删除原主机断点的 .nbpart"
    );
    assert_eq!(rstore.list_checkpoints().len(), 1);

    // P2 #10: 远端文件被截短（尾窗读遇到 SFTP EOF）应作为短切片不匹配从头重下，而非误报 TransportError
    {
        use std::collections::HashMap;
        use std::sync::Mutex as StdMutex;
        let full_len = 256 * 1024;
        let mut init_files = HashMap::new();
        // 远端实际只有 32 KiB，而 stat 尚未刷新或断点偏移在 128 KiB -> 读尾窗必遇 StatusCode::Eof
        init_files.insert("/remote/trunc.bin".to_string(), (pattern(32 * 1024), 0o644));
        let fx_eof = Fixture::start(MockSftpOpts {
            use_file_store: true,
            files: Arc::new(StdMutex::new(init_files)),
            ..Default::default()
        })
        .await;
        let sftp_eof = fx_eof.open_sftp().await;
        let part2 = sub.join(".trunc.bin.nbpart-11223344");
        let local2 = sub.join("trunc.bin");
        let saved_chunk = pattern(128 * 1024);
        std::fs::write(&part2, &saved_chunk).unwrap();
        let host_sum = fx_eof.ssh.session_summary(&fx_eof.sid).await.unwrap();
        let store_eof = Arc::new(crate::config::Store::load_plain(fx_eof.dir.clone()));
        let rstore_eof = crate::sftp::DownloadResumeStore::for_store(&store_eof);
        rstore_eof
            .upsert(crate::sftp::DownloadCheckpoint {
                checkpoint_id: "cp-eof-tail".into(),
                host_summary: host_sum,
                remote_path: "/remote/trunc.bin".into(),
                local_path: local2.to_string_lossy().to_string(),
                part_path: part2.to_string_lossy().to_string(),
                remote_size: full_len,
                remote_mtime: None,
                written_bytes: 128 * 1024,
                tail_sha256: crate::sftp::sha256_of(&saved_chunk[64 * 1024..]),
                tail_len: 64 * 1024,
                updated_at_ms: u64::MAX / 2,
            })
            .await
            .unwrap();
        let r_eof = crate::sftp::download_orchestrated(
            &fx_eof.ssh,
            &store_eof,
            fx_eof.app.clone(),
            crate::sftp::OrchestratedDownloadRequest {
                session_id: fx_eof.sid.clone(),
                remote_path: "/remote/trunc.bin".into(),
                local_path: local2.to_string_lossy().to_string(),
                conflict_policy: "overwrite".into(),
                task_id: Some("dl-eof-tail".into()),
                resumable: true,
                checkpoint_id: Some("cp-eof-tail".into()),
            },
            None,
            None,
            None,
            crate::sftp::PipelineConfig::default(),
        )
        .await
        .expect("远端截短遇 EOF 应判定失效并从头重下成功");
        assert_eq!(r_eof["bytes"], json!(32 * 1024));
        assert_eq!(std::fs::read(&local2).unwrap(), pattern(32 * 1024));
        drop(sftp_eof);
    }

    // P2 #9: 服务端返回超出请求长度的数据包必须立即报错拒绝
    {
        let fx_over = Fixture::start(MockSftpOpts {
            data: Arc::new(pattern(128 * 1024)),
            oversize_read_reply: true,
            ..Default::default()
        })
        .await;
        let sftp_over = fx_over.open_sftp().await;
        let over_local = fx_over.local("oversize.bin");
        let err = crate::sftp::download(
            sftp_over,
            fx_over.app.clone(),
            fx_over.sid.clone(),
            "/remote/oversize.bin",
            over_local.to_str().unwrap(),
            "download",
            None,
            None,
        )
        .await
        .expect_err("超长 READ 回包必须被严格拒绝");
        assert!(err.contains("超出请求长度"), "{err}");
        assert!(!over_local.exists());
    }

    // P1 #4: discard_checkpoint 在 unlink 失败时必须返回 Err 且保留台账条目
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let ro_dir = fx.local("ro-discard-dir");
        std::fs::create_dir_all(&ro_dir).unwrap();
        let ro_local = ro_dir.join("locked.bin");
        let ro_part = ro_dir.join(".locked.bin.nbpart-aabbccdd");
        std::fs::write(&ro_part, b"part-bytes").unwrap();
        rstore
            .upsert(crate::sftp::DownloadCheckpoint {
                checkpoint_id: "cp-ro-unlink".into(),
                host_summary: "u@h:22".into(),
                remote_path: "/remote/locked.bin".into(),
                local_path: ro_local.to_string_lossy().to_string(),
                part_path: ro_part.to_string_lossy().to_string(),
                remote_size: 100,
                remote_mtime: None,
                written_bytes: 10,
                tail_sha256: crate::sftp::sha256_of(b"part-bytes"),
                tail_len: 10,
                updated_at_ms: u64::MAX / 2,
            })
            .await
            .unwrap();
        // 将父目录设为只读（仅非 root 生效；若是 root 跳过该断言）
        std::fs::set_permissions(&ro_dir, std::fs::Permissions::from_mode(0o555)).unwrap();
        let probe_unlink = std::fs::remove_file(ro_dir.join(".probe-ro-check"));
        let is_enforced = probe_unlink.is_err()
            && std::fs::File::create(ro_dir.join(".probe-ro-create")).is_err();
        if is_enforced {
            let err = rstore
                .discard_checkpoint("cp-ro-unlink")
                .await
                .expect_err("只读目录 unlink 失败时 discard_checkpoint 必须返回错误");
            assert!(err.contains("删除断点临时文件失败"), "{err}");
            assert!(
                rstore
                    .list_checkpoints()
                    .iter()
                    .any(|c| c.checkpoint_id == "cp-ro-unlink"),
                "unlink 失败时绝不可删除台账记录"
            );
        }
        std::fs::set_permissions(&ro_dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        let _ = rstore.discard_checkpoint("cp-ro-unlink").await;
    }
}

// ───────────────────────── Sol Review Round 3 专项回归测试 ─────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn opendir_handles_are_tracked_and_released_under_handle_limit() {
    // P1 #2: opendir() 必须在 open_handles_set 登记，重复 read_dir 超过 max_open_handles 不得泄漏触发限流
    use std::collections::HashMap;
    let mut dirs = HashMap::new();
    dirs.insert(
        "/dir".to_string(),
        vec![("a.txt".to_string(), false), ("b.txt".to_string(), false)],
    );
    let fx = Fixture::start(MockSftpOpts {
        dirs,
        advertised_limits: Some((65536, 2)),
        ..Default::default()
    })
    .await;
    let sftp = fx.open_sftp().await;
    for i in 0..8 {
        let entries: Vec<_> = sftp
            .read_dir("/dir")
            .await
            .unwrap_or_else(|e| panic!("第 {i} 次 read_dir 不应触发目录句柄限流泄漏: {e}"))
            .collect();
        assert_eq!(entries.len(), 2);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn host_mismatch_is_enforced_even_when_remote_meta_size_is_none() {
    // P1 #1: 远端 stat 返回 size=None 时仍必须先校验断点主机归属，绝不可跳过检查覆盖本地文件
    let fx = Fixture::start(MockSftpOpts {
        data: Arc::new(pattern(64 * 1024)),
        stat_size_override: Some(None),
        ..Default::default()
    })
    .await;
    let state = app_state_for_sftp_fx(&fx);
    let sub = fx.local("sizeless-host-mismatch");
    std::fs::create_dir_all(&sub).unwrap();
    let local = sub.join("keep.bin");
    std::fs::write(&local, b"original-content").unwrap();
    let part = sub.join(".keep.bin.nbpart-feedface");
    std::fs::write(&part, &pattern(16 * 1024)).unwrap();

    let rstore = crate::sftp::DownloadResumeStore::for_store(&state.store);
    rstore
        .upsert(crate::sftp::DownloadCheckpoint {
            checkpoint_id: "cp-sizeless-other".into(),
            host_summary: "alice@198.51.100.7:22".into(),
            remote_path: "/remote/keep.bin".into(),
            local_path: local.to_string_lossy().to_string(),
            part_path: part.to_string_lossy().to_string(),
            remote_size: 64 * 1024,
            remote_mtime: None,
            written_bytes: 16 * 1024,
            tail_sha256: crate::sftp::sha256_of(&pattern(16 * 1024)),
            tail_len: 16 * 1024,
            updated_at_ms: u64::MAX / 2,
        })
        .await
        .unwrap();

    let res = crate::commands::nebula_invoke_generic(
        fx.app.clone(),
        &state,
        "sftp:download".to_string(),
        json!({
            "sessionId": fx.sid,
            "remotePath": "/remote/keep.bin",
            "localPath": local.to_string_lossy(),
            "conflictPolicy": "overwrite",
            "taskId": "dl-sizeless-mismatch",
            "resumable": true,
            "checkpointId": "cp-sizeless-other",
        }),
    )
    .await
    .unwrap();
    assert_eq!(res["data"]["failed"], json!(true), "{res}");
    assert_eq!(res["data"]["errorCode"], json!("host_mismatch"), "{res}");
    assert_eq!(std::fs::read(&local).unwrap(), b"original-content");
    assert!(part.exists());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn forget_sftp_if_match_immediately_closes_channel_even_while_caller_holds_arc() {
    // P1 #6: 调用方仍持着旧 Arc<SftpSession> 调 forget_sftp_if_match 后立刻 open_sftp_for_epoch，
    // 在严格 1-channel 配额下也必须立即发 CHANNEL_CLOSE 释放名额并重连成功。
    let fx = Fixture::start(MockSftpOpts {
        data: Arc::new(pattern(8 * 1024)),
        max_sftp_channels: Some(1),
        ..Default::default()
    })
    .await;
    let (epoch, old_sftp) = fx.ssh.open_sftp_with_epoch(&fx.sid).await.unwrap();
    // 刻意保持 old_sftp 存活不 drop，模拟 sftp_readonly_op / download_orchestrator 持局部 Arc 调 forget_sftp_if_match
    fx.ssh.forget_sftp_if_match(&fx.sid, epoch, &old_sftp).await;
    let new_sftp = fx
        .ssh
        .open_sftp_for_epoch(&fx.sid, epoch)
        .await
        .expect("1-channel 配额下 forget_sftp_if_match 应立即显式关闭旧通道，使重建立刻成功");
    assert!(!Arc::ptr_eq(&old_sftp, &new_sftp));
    assert!(new_sftp.metadata("/remote/ok.bin").await.is_ok());
    drop(old_sftp);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn late_pause_during_failure_checkpoint_save_preserves_checkpoint_as_paused() {
    // P1 #7: finalize_failure 保存断点期间收到迟到 Pause（keepPart: true），
    // 必须保留断点并返回 paused:true，绝不可像 Cancel 一样删除断点。
    use std::sync::atomic::AtomicUsize;
    let len = 768 * 1024;
    let drops = Arc::new(AtomicUsize::new(4));
    let fx = Fixture::start(MockSftpOpts {
        data: Arc::new(pattern(len)),
        drop_stream_after_offset: Some((384 * 1024, drops)),
        ..Default::default()
    })
    .await;
    let state = app_state_for_sftp_fx(&fx);
    let sub = fx.local("fail-late-pause");
    std::fs::create_dir_all(&sub).unwrap();
    let local = sub.join("late-pause.bin");
    let task_id = "dl-fail-late-pause";

    let cancel_flag = Arc::new(AtomicBool::new(false));
    state
        .transfer_aborts
        .lock()
        .unwrap()
        .insert(task_id.to_string(), cancel_flag.clone());
    let aborts_for_gate = state.transfer_aborts.clone();
    let flag_for_gate = cancel_flag.clone();
    let gate: crate::sftp::PauseGate = Arc::new(move |want_pause: bool| {
        let mut aborts = aborts_for_gate.lock().unwrap();
        let intent = crate::sftp::stop_intent_of(Some(task_id));
        let cancelled = flag_for_gate.load(Ordering::Acquire);
        let outcome = if want_pause {
            if intent == Some(crate::sftp::StopIntent::Pause) {
                crate::sftp::TerminalGateOutcome::PauseRequested
            } else {
                crate::sftp::TerminalGateOutcome::Cancelled
            }
        } else if !cancelled {
            crate::sftp::TerminalGateOutcome::Allow
        } else if intent == Some(crate::sftp::StopIntent::Pause) {
            crate::sftp::TerminalGateOutcome::PauseRequested
        } else {
            crate::sftp::TerminalGateOutcome::Cancelled
        };
        if outcome != crate::sftp::TerminalGateOutcome::Cancelled
            && aborts
                .get(task_id)
                .is_some_and(|c| Arc::ptr_eq(c, &flag_for_gate))
        {
            aborts.remove(task_id);
        }
        outcome
    });

    let (entered_tx, entered_rx) = std::sync::mpsc::channel::<()>();
    let (resume_tx, resume_rx) = std::sync::mpsc::channel::<()>();
    let hook = Box::new(move || {
        let _ = entered_tx.send(());
        let _ = resume_rx.recv();
    });

    let dl_ssh = fx.ssh.clone();
    let dl_store = state.store.clone();
    let dl_app = fx.app.clone();
    let dl_sid = fx.sid.clone();
    let dl_local = local.to_string_lossy().to_string();
    let dl_cancel = cancel_flag.clone();
    let dl_task = tokio::spawn(async move {
        crate::sftp::download_orchestrated_for_test(
            &dl_ssh,
            &dl_store,
            dl_app,
            crate::sftp::OrchestratedDownloadRequest {
                session_id: dl_sid,
                remote_path: "/remote/late-pause.bin".into(),
                local_path: dl_local,
                conflict_policy: "overwrite".into(),
                task_id: Some(task_id.into()),
                resumable: true,
                checkpoint_id: None,
            },
            Some(dl_cancel),
            None,
            Some(gate),
            crate::sftp::PipelineConfig {
                initial_window: 2,
                max_window: 4,
                stall_threshold: None,
                retry_backoffs_ms: [10, 20, 30],
            },
            Some(hook),
        )
        .await
    });

    tokio::task::spawn_blocking(move || entered_rx.recv().unwrap())
        .await
        .unwrap();
    let pause_ack = crate::commands::nebula_invoke_generic(
        fx.app.clone(),
        &state,
        "sftp:cancel".to_string(),
        json!({ "taskId": task_id, "keepPart": true }),
    )
    .await
    .unwrap();
    assert_eq!(pause_ack["data"]["ok"], json!(true));
    resume_tx.send(()).unwrap();

    let res = dl_task
        .await
        .unwrap()
        .expect("失败落盘期间迟到 Pause 应保留断点并返回 paused:true");
    assert_eq!(res["paused"], json!(true), "{res}");
    assert_eq!(res["resumable"], json!(true), "{res}");
    assert!(res["checkpointId"].as_str().is_some_and(|s| !s.is_empty()));
    assert!(list_dir_names(&sub).iter().any(|n| n.contains(".nbpart-")));
    assert_eq!(
        crate::sftp::DownloadResumeStore::for_store(&state.store)
            .list_checkpoints()
            .len(),
        1
    );
    state.transfer_aborts.lock().unwrap().remove(task_id);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn incoming_sftp_frame_exceeding_cap_is_rejected_before_allocation_and_no_overwrite_policies_verify_fd(
) {
    // P2 #9: 恶意/畸形对端声明超过 MAX_INCOMING_FRAME_LEN 的帧长必须在分配前拒绝并立刻唤醒等待者
    use tokio::io::AsyncWriteExt;
    let (client_io, mut server_io) = tokio::io::duplex(4096);
    let huge_len = russh_sftp::client::MAX_INCOMING_FRAME_LEN + 1024;
    let srv = tokio::spawn(async move {
        // 先写一个超过上限的 4 字节大端长度头（不写体数据，若客户端尝试分配必 OOM 或挂起）
        let _ = server_io.write_all(&huge_len.to_be_bytes()).await;
        let _ = server_io.flush().await;
        tokio::time::sleep(Duration::from_secs(2)).await;
    });
    let started = std::time::Instant::now();
    let err = russh_sftp::client::SftpSession::new(client_io)
        .await
        .err()
        .expect("超限 SFTP 帧长必须被立刻拒绝");
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "应毫秒级失败而非超时: {err}"
    );
    srv.abort();

    // P1 #5: 非覆盖策略（error / rename）均经由已打开 FD 身份+长度校验安全提交
    let len = 32 * 1024;
    let data = Arc::new(pattern(len));
    let fx = Fixture::start(MockSftpOpts {
        data: data.clone(),
        ..Default::default()
    })
    .await;
    let state = app_state_for_sftp_fx(&fx);
    let sub = fx.local("no-overwrite-fd-check");
    std::fs::create_dir_all(&sub).unwrap();
    let target = sub.join("file.bin");
    std::fs::write(&target, b"existing").unwrap();

    // rename 策略不覆盖已有目标并发布到 file (1).bin
    let r_ren = crate::commands::nebula_invoke_generic(
        fx.app.clone(),
        &state,
        "sftp:download".to_string(),
        json!({
            "sessionId": fx.sid,
            "remotePath": "/remote/file.bin",
            "localPath": target.to_string_lossy(),
            "conflictPolicy": "rename",
            "resumable": true,
        }),
    )
    .await
    .unwrap();
    assert_eq!(r_ren["ok"], json!(true), "{r_ren}");
    let renamed_path = r_ren["data"]["localPath"].as_str().unwrap();
    assert_ne!(renamed_path, target.to_string_lossy());
    assert_eq!(std::fs::read(&target).unwrap(), b"existing");
    assert_eq!(std::fs::read(renamed_path).unwrap(), *data);

    // error 策略命中新目标成功发布
    let fresh = sub.join("fresh.bin");
    let r_err = crate::commands::nebula_invoke_generic(
        fx.app.clone(),
        &state,
        "sftp:download".to_string(),
        json!({
            "sessionId": fx.sid,
            "remotePath": "/remote/file.bin",
            "localPath": fresh.to_string_lossy(),
            "conflictPolicy": "error",
            "resumable": true,
        }),
    )
    .await
    .unwrap();
    assert_eq!(r_err["ok"], json!(true), "{r_err}");
    assert_eq!(std::fs::read(&fresh).unwrap(), *data);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn local_disk_error_never_saves_unconfirmed_checkpoint_and_ledger_io_is_serialized() {
    // P1 #3: 本地磁盘 write/flush/sync 报错时，绝不可用未确认的 RollingTail 覆写断点，
    // 有旧已确认断点时仅回退保留旧断点，无旧断点时清理 .nbpart 并返回 Err。
    let dir = std::env::temp_dir().join(format!(
        "nb-disk-err-ledger-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    let store = Arc::new(crate::config::Store::load_plain(dir.clone()));
    let resume_store = crate::sftp::DownloadResumeStore::for_store(&store);
    let local_path = dir.join("disk-err.bin");
    let part_path = dir.join(".disk-err.bin.nbpart-test");
    let confirmed_bytes = 64 * 1024u64;
    let payload = pattern(confirmed_bytes);
    std::fs::write(&part_path, &payload).unwrap();

    let prev_cp = crate::sftp::DownloadCheckpoint {
        checkpoint_id: "cp-confirmed-1".into(),
        host_summary: "root@10.0.0.1:22".into(),
        remote_path: "/remote/disk-err.bin".into(),
        local_path: local_path.to_string_lossy().to_string(),
        part_path: part_path.to_string_lossy().to_string(),
        remote_size: 256 * 1024,
        remote_mtime: Some(12345),
        written_bytes: confirmed_bytes,
        tail_sha256: crate::sftp::sha256_of(&payload),
        tail_len: confirmed_bytes,
        updated_at_ms: now_ms,
    };
    resume_store.upsert(prev_cp.clone()).await.unwrap();

    let req = crate::sftp::OrchestratedDownloadRequest {
        session_id: "s1".into(),
        remote_path: "/remote/disk-err.bin".into(),
        local_path: local_path.to_string_lossy().to_string(),
        conflict_policy: "overwrite".into(),
        task_id: Some("t-disk-1".into()),
        resumable: true,
        checkpoint_id: Some("cp-confirmed-1".into()),
    };
    let mut guard = resume_store
        .try_acquire_active(Some("cp-confirmed-1"), &local_path)
        .unwrap();
    let mut active_cp_id = Some("cp-confirmed-1".to_string());
    let (local_file, _) = crate::sftp::open_regular_part_nofollow(&part_path)
        .await
        .unwrap();
    // 构造一个已推进到 128 KiB 但尚未落盘确认的 RollingTail，验证 local_disk_error=true 不会覆盖 cp-confirmed-1
    let mut advanced_tail = crate::sftp::RollingTail::new();
    advanced_tail.push(&pattern(128 * 1024));
    let mut ctx = crate::sftp::DownloadFinalizerCtx {
        resume_store: &resume_store,
        active_guard: &mut guard,
        active_cp_id: &mut active_cp_id,
        superseded_cp: None,
        last_confirmed_cp: Some(("cp-confirmed-1".into(), confirmed_bytes)),
        host_summary: "root@10.0.0.1:22",
        req: &req,
        part_path: &part_path,
        expected_len: Some(256 * 1024),
        remote_mtime: Some(12345),
        committed: 128 * 1024,
        tail: &advanced_tail,
    };
    let res = crate::sftp::finalize_failure(
        &mut ctx,
        local_file,
        "写入本地临时文件失败: No space left on device".into(),
        true,
        None,
        None,
        None,
    )
    .await
    .expect("有旧已确认断点时应安全回退保留旧断点");
    assert_eq!(res["failed"], json!(true), "{res}");
    assert_eq!(res["checkpointId"], json!("cp-confirmed-1"), "{res}");
    assert_eq!(res["bytes"], json!(confirmed_bytes), "{res}");
    let kept = resume_store.get("cp-confirmed-1").expect("旧断点必须保留");
    assert_eq!(
        kept.written_bytes, confirmed_bytes,
        "绝不可被未确认的 128 KiB 覆盖"
    );
    assert_eq!(
        kept.tail_sha256, prev_cp.tail_sha256,
        "旧断点 tail_sha256 必须原样保留"
    );
    drop(guard);

    // 无旧断点时发生 local_disk_error=true 必须清理 .nbpart 并返回 Err（绝不保存新断点）
    let local2 = dir.join("disk-err2.bin");
    let part2 = dir.join(".disk-err2.bin.nbpart-test");
    std::fs::write(&part2, &payload).unwrap();
    let req2 = crate::sftp::OrchestratedDownloadRequest {
        local_path: local2.to_string_lossy().to_string(),
        checkpoint_id: None,
        ..req.clone()
    };
    let mut guard2 = resume_store.try_acquire_active(None, &local2).unwrap();
    let mut active_cp2 = None;
    let (f2, _) = crate::sftp::open_regular_part_nofollow(&part2)
        .await
        .unwrap();
    let mut ctx2 = crate::sftp::DownloadFinalizerCtx {
        resume_store: &resume_store,
        active_guard: &mut guard2,
        active_cp_id: &mut active_cp2,
        superseded_cp: None,
        last_confirmed_cp: None,
        host_summary: "root@10.0.0.1:22",
        req: &req2,
        part_path: &part2,
        expected_len: Some(256 * 1024),
        remote_mtime: Some(12345),
        committed: confirmed_bytes,
        tail: &advanced_tail,
    };
    let err = crate::sftp::finalize_failure(
        &mut ctx2,
        f2,
        "刷新本地临时文件失败: I/O error".into(),
        true,
        None,
        None,
        None,
    )
    .await
    .expect_err("无旧断点时本地磁盘错误不得伪造断点，必须返回 Err");
    assert!(err.contains("刷新本地临时文件失败"), "{err}");
    assert!(!part2.exists(), "无旧断点时必须清理残留 .nbpart");
    drop(guard2);

    // P1 #4: 并发 upsert / remove_entry 经 OwnedMutexGuard 在 spawn_blocking 内全程串行落盘，重载后与内存严格一致
    let mut tasks = Vec::new();
    for i in 0..16u64 {
        let rs = resume_store.clone();
        let lp_path = dir.join(format!("c-{i}.bin"));
        let pp_path = dir.join(format!(".c-{i}.bin.nbpart-test"));
        std::fs::write(&pp_path, b"part-bytes").unwrap();
        let lp = lp_path.to_string_lossy().to_string();
        let pp = pp_path.to_string_lossy().to_string();
        tasks.push(tokio::spawn(async move {
            let cp = crate::sftp::DownloadCheckpoint {
                checkpoint_id: format!("cp-conc-{i}"),
                host_summary: "root@10.0.0.1:22".into(),
                remote_path: format!("/remote/c-{i}.bin"),
                local_path: lp,
                part_path: pp,
                remote_size: 4096,
                remote_mtime: Some(1),
                written_bytes: 10,
                tail_sha256: "abc".into(),
                tail_len: 10,
                updated_at_ms: now_ms,
            };
            rs.upsert(cp).await.unwrap();
            if i % 2 == 0 {
                rs.remove_entry(&format!("cp-conc-{i}")).await.unwrap();
            }
        }));
    }
    for t in tasks {
        t.await.unwrap();
    }
    let reloaded = crate::sftp::DownloadResumeStore::load(dir.join("download-checkpoints.json"));
    let mem_ids: std::collections::BTreeSet<String> = resume_store
        .list_checkpoints()
        .into_iter()
        .map(|c| c.checkpoint_id)
        .collect();
    let disk_ids: std::collections::BTreeSet<String> = reloaded
        .list_checkpoints()
        .into_iter()
        .map(|c| c.checkpoint_id)
        .collect();
    assert_eq!(mem_ids, disk_ids, "并发持久化后磁盘台账必须与内存完全一致");
    assert_eq!(disk_ids.len(), 9, "应保留 cp-confirmed-1 与 8 个奇数断点");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn pause_after_local_disk_error_retains_only_last_confirmed_checkpoint() {
    // Round 4 P1 #1: LocalDisk 错误后触发 Pause 收口时，绝不可用未确认 RollingTail 覆写断点；
    // 有已确认旧断点时仅保留旧断点并返回 paused:true；无旧断点时清理 .nbpart 且不建新断点。
    let dir = std::env::temp_dir().join(format!(
        "nb-r4-pause-disk-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    let store = Arc::new(crate::config::Store::load_plain(dir.clone()));
    let resume_store = crate::sftp::DownloadResumeStore::for_store(&store);
    let local_path = dir.join("pause-disk.bin");
    let part_path = dir.join(".pause-disk.bin.nbpart-r4");
    let confirmed_bytes = 64 * 1024u64;
    let payload = pattern(confirmed_bytes);
    std::fs::write(&part_path, &payload).unwrap();

    let prev_cp = crate::sftp::DownloadCheckpoint {
        checkpoint_id: "cp-r4-prev".into(),
        host_summary: "root@10.0.0.1:22".into(),
        remote_path: "/remote/pause-disk.bin".into(),
        local_path: local_path.to_string_lossy().to_string(),
        part_path: part_path.to_string_lossy().to_string(),
        remote_size: 256 * 1024,
        remote_mtime: Some(12345),
        written_bytes: confirmed_bytes,
        tail_sha256: crate::sftp::sha256_of(&payload),
        tail_len: confirmed_bytes,
        updated_at_ms: now_ms,
    };
    resume_store.upsert(prev_cp.clone()).await.unwrap();

    let task_id = "t-r4-pause-disk";
    let _intent_guard = crate::sftp::StopIntentGuard::new(Some(task_id));
    crate::sftp::record_stop_intent(task_id, true);

    let req = crate::sftp::OrchestratedDownloadRequest {
        session_id: "s1".into(),
        remote_path: "/remote/pause-disk.bin".into(),
        local_path: local_path.to_string_lossy().to_string(),
        conflict_policy: "overwrite".into(),
        task_id: Some(task_id.into()),
        resumable: true,
        checkpoint_id: Some("cp-r4-prev".into()),
    };
    let mut guard = resume_store
        .try_acquire_active(Some("cp-r4-prev"), &local_path)
        .unwrap();
    let mut active_cp = Some("cp-r4-prev".to_string());
    let (local_file, _) = crate::sftp::open_regular_part_nofollow(&part_path)
        .await
        .unwrap();
    let mut advanced_tail = crate::sftp::RollingTail::new();
    advanced_tail.push(&pattern(128 * 1024));
    let mut ctx = crate::sftp::DownloadFinalizerCtx {
        resume_store: &resume_store,
        active_guard: &mut guard,
        active_cp_id: &mut active_cp,
        superseded_cp: None,
        last_confirmed_cp: Some(("cp-r4-prev".into(), confirmed_bytes)),
        host_summary: "root@10.0.0.1:22",
        req: &req,
        part_path: &part_path,
        expected_len: Some(256 * 1024),
        remote_mtime: Some(12345),
        committed: 128 * 1024,
        tail: &advanced_tail,
    };
    let res = crate::sftp::finalize_cancelled_or_paused(&mut ctx, local_file, true, None, None)
        .await
        .expect("LocalDisk 后 Pause 应仅保留旧已确认断点");
    assert_eq!(res["paused"], json!(true), "{res}");
    assert_eq!(res["checkpointId"], json!("cp-r4-prev"), "{res}");
    assert_eq!(res["bytes"], json!(confirmed_bytes), "{res}");
    let kept = resume_store.get("cp-r4-prev").unwrap();
    assert_eq!(kept.written_bytes, confirmed_bytes);
    assert_eq!(kept.tail_sha256, prev_cp.tail_sha256);
    drop(guard);

    // 无旧已确认断点时，LocalDisk 后 Pause 绝不保存错位断点并清理 .nbpart
    let local2 = dir.join("pause-disk-none.bin");
    let part2 = dir.join(".pause-disk-none.bin.nbpart-r4");
    std::fs::write(&part2, &payload).unwrap();
    let req2 = crate::sftp::OrchestratedDownloadRequest {
        local_path: local2.to_string_lossy().to_string(),
        checkpoint_id: None,
        ..req.clone()
    };
    let mut guard2 = resume_store.try_acquire_active(None, &local2).unwrap();
    let mut active_cp2 = None;
    let (f2, _) = crate::sftp::open_regular_part_nofollow(&part2)
        .await
        .unwrap();
    let mut ctx2 = crate::sftp::DownloadFinalizerCtx {
        resume_store: &resume_store,
        active_guard: &mut guard2,
        active_cp_id: &mut active_cp2,
        superseded_cp: None,
        last_confirmed_cp: None,
        host_summary: "root@10.0.0.1:22",
        req: &req2,
        part_path: &part2,
        expected_len: Some(256 * 1024),
        remote_mtime: Some(12345),
        committed: 128 * 1024,
        tail: &advanced_tail,
    };
    let res2 = crate::sftp::finalize_cancelled_or_paused(&mut ctx2, f2, true, None, None)
        .await
        .unwrap();
    assert_eq!(res2["cancelled"], json!(true), "{res2}");
    assert!(res2.get("paused").is_none());
    assert!(!part2.exists());
    drop(guard2);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ledger_pre_rename_rollback_holds_io_gate_and_post_rename_sync_keeps_memory_aligned() {
    // Round 4 P1 #2:
    // 1) rename 前失败在释放 io_gate 前同步回滚内存，随后写入者绝不会快照到失败变更；
    // 2) rename 已生效但父目录 sync_all 失败时返回 Err 且内存与已落盘文件保持一致。
    let dir = std::env::temp_dir().join(format!(
        "nb-r4-ledger-rollback-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    let part = dir.join(".ok.bin.nbpart-r4");
    std::fs::write(&part, b"hello").unwrap();

    // Case A: ledger_path 指向已存在目录触发 rename 失败（PreRename），必须回滚内存
    let bad_ledger_dir = dir.join("ledger-is-dir");
    std::fs::create_dir_all(&bad_ledger_dir).unwrap();
    let bad_store = crate::sftp::DownloadResumeStore::load(bad_ledger_dir.clone());
    let cp_a = crate::sftp::DownloadCheckpoint {
        checkpoint_id: "cp-pre-fail".into(),
        host_summary: "root@10.0.0.1:22".into(),
        remote_path: "/remote/ok.bin".into(),
        local_path: dir.join("ok.bin").to_string_lossy().to_string(),
        part_path: part.to_string_lossy().to_string(),
        remote_size: 100,
        remote_mtime: Some(1),
        written_bytes: 5,
        tail_sha256: "abc".into(),
        tail_len: 5,
        updated_at_ms: now_ms,
    };
    assert!(bad_store.upsert(cp_a.clone()).await.is_err());
    assert!(
        bad_store.get("cp-pre-fail").is_none(),
        "rename 前失败必须在释放 io_gate 前回滚内存"
    );

    // Case B: rename 成功但父目录 sync_all 失败（PostRenameSync）：
    // 返回 Ok(CommittedDirSyncFailed)，内存与磁盘台账保持一致，且 finalize_failure 返回新偏移而非旧偏移。
    let good_ledger = dir.join("download-checkpoints.json");
    let good_store = Arc::new(crate::sftp::DownloadResumeStore::load(good_ledger.clone()));
    good_store.set_fail_post_rename_sync_for_test(true);
    let outcome = good_store
        .upsert(cp_a.clone())
        .await
        .expect("rename 已在磁盘生效时 upsert 应返回 CommittedDirSyncFailed 而非回滚");
    assert!(
        matches!(outcome, crate::sftp::PersistOutcome::CommittedDirSyncFailed(ref m) if m.contains("同步断点台账父目录落盘失败")),
        "应明确携带目录同步告警，实际: {outcome:?}"
    );
    assert!(
        good_store.get("cp-pre-fail").is_some(),
        "rename 已在磁盘生效，内存不得回滚至与磁盘不一致状态"
    );
    let reloaded = crate::sftp::DownloadResumeStore::load(good_ledger);
    assert!(
        reloaded.get("cp-pre-fail").is_some(),
        "磁盘台账确实包含已 rename 条目"
    );

    // 验证 finalize_failure 遇到 PostRenameSync 时对外返回的 bytes 与磁盘新断点一致（不回退到旧 last_confirmed_cp）
    let local_sync = dir.join("sync-agree.bin");
    let part_sync = dir.join(".sync-agree.bin.nbpart-r5");
    let new_payload = pattern(128 * 1024);
    std::fs::write(&part_sync, &new_payload).unwrap();
    let req_sync = crate::sftp::OrchestratedDownloadRequest {
        session_id: "s1".into(),
        remote_path: "/remote/sync-agree.bin".into(),
        local_path: local_sync.to_string_lossy().to_string(),
        conflict_policy: "overwrite".into(),
        task_id: Some("t-r5-sync".into()),
        resumable: true,
        checkpoint_id: Some("cp-sync-agree".into()),
    };
    let mut guard_sync = good_store
        .try_acquire_active(Some("cp-sync-agree"), &local_sync)
        .unwrap();
    let mut active_sync = Some("cp-sync-agree".to_string());
    let (f_sync, _) = crate::sftp::open_regular_part_nofollow(&part_sync)
        .await
        .unwrap();
    let mut tail_sync = crate::sftp::RollingTail::new();
    tail_sync.push(&new_payload);
    let mut ctx_sync = crate::sftp::DownloadFinalizerCtx {
        resume_store: &good_store,
        active_guard: &mut guard_sync,
        active_cp_id: &mut active_sync,
        superseded_cp: None,
        last_confirmed_cp: Some(("cp-sync-agree".into(), 64 * 1024)),
        host_summary: "root@10.0.0.1:22",
        req: &req_sync,
        part_path: &part_sync,
        expected_len: Some(256 * 1024),
        remote_mtime: Some(12345),
        committed: 128 * 1024,
        tail: &tail_sync,
    };
    let sync_res = crate::sftp::finalize_failure(
        &mut ctx_sync,
        f_sync,
        "channel closed".into(),
        false,
        None,
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(
        sync_res["bytes"],
        json!(128 * 1024),
        "返回偏移必须与已 rename 磁盘台账一致"
    );
    assert_eq!(
        good_store.get("cp-sync-agree").unwrap().written_bytes,
        128 * 1024
    );
    drop(guard_sync);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn post_publish_identity_check_detects_part_replacement_across_overwrite_and_hardlink() {
    // Round 4 P1 #3: 在 pre-check 之后、rename/hard_link 之前外部替换 `.nbpart`，
    // 发布后通过 lstat/句柄身份复核必须捕获不一致并报错，绝不把被替换文件报告为成功。
    let data = Arc::new(pattern(16 * 1024));
    let fx = Fixture::start(MockSftpOpts {
        data: data.clone(),
        ..Default::default()
    })
    .await;
    let sftp = fx.open_sftp().await;
    let sub = fx.local("post-publish-swap");
    std::fs::create_dir_all(&sub).unwrap();

    for policy in ["overwrite", "error", "rename"] {
        let target = sub.join(format!("target-{policy}.bin"));
        if policy == "overwrite" {
            std::fs::write(&target, b"original-destination-must-survive").unwrap();
        }
        let err = crate::sftp::download_with_policy_for_test(
            sftp.clone(),
            fx.app.clone(),
            fx.sid.clone(),
            "/remote/swap.bin",
            target.to_str().unwrap(),
            "download",
            policy,
            None,
            None,
            None,
            crate::sftp::DownloadTestHooks {
                before_commit_link_or_rename: Some(Box::new(|part: &std::path::Path| {
                    // 模拟外部进程在 pre-check 与 rename/hard_link 之间用新 inode 替换 `.nbpart`
                    let rogue = part.with_extension("rogue");
                    std::fs::write(&rogue, b"tampered-content").unwrap();
                    std::fs::rename(&rogue, part).unwrap();
                })),
                ..Default::default()
            },
        )
        .await
        .expect_err(&format!(
            "策略 {policy} 在发布窗口被替换 .nbpart 时必须报身份校验失败"
        ));
        assert!(
            err.contains("发布后的目标文件身份校验失败"),
            "策略 {policy} 应明确报身份校验失败，实际: {err}"
        );
        if policy == "overwrite" {
            assert_eq!(
                std::fs::read(&target).unwrap(),
                b"original-destination-must-survive",
                "Overwrite 身份校验失败时绝不可破坏原有目标文件内容"
            );
        } else if policy == "error" {
            assert!(
                !target.exists(),
                "Error 策略身份校验失败后绝不可残留未校验目标文件"
            );
        } else {
            assert!(
                !list_dir_names(&sub)
                    .iter()
                    .any(|n| n.starts_with("target-rename") && n.ends_with(".bin")),
                "Rename 策略身份校验失败后绝不可残留未校验目标文件"
            );
        }
        assert!(
            !list_dir_names(&sub)
                .iter()
                .any(|n| n.starts_with(".nbstage-")),
            "策略 {policy} 失败后不得残留私有暂存目录 .nbstage-*"
        );
    }

    // Round 6 P1 #2: Error 策略在发布窗口内同时发生「.nbpart 被替换 + 他人创建了 final_path」时，
    // 由于先在私有暂存目录校验失败、绝不触碰 final_path，他人创建的 final_path 必须完好保留不被误删！
    let foreign_target = sub.join("foreign-owner.bin");
    let foreign_in_hook = foreign_target.clone();
    let err = crate::sftp::download_with_policy_for_test(
        sftp.clone(),
        fx.app.clone(),
        fx.sid.clone(),
        "/remote/swap.bin",
        foreign_target.to_str().unwrap(),
        "download",
        "error",
        None,
        None,
        None,
        crate::sftp::DownloadTestHooks {
            before_commit_link_or_rename: Some(Box::new(move |part: &std::path::Path| {
                let rogue = part.with_extension("rogue2");
                std::fs::write(&rogue, b"tampered").unwrap();
                std::fs::rename(&rogue, part).unwrap();
                std::fs::write(&foreign_in_hook, b"foreign-process-file").unwrap();
            })),
            ..Default::default()
        },
    )
    .await
    .expect_err("替换 .nbpart 时 Error 策略必须在暂存阶段报错");
    assert!(err.contains("发布后的目标文件身份校验失败"), "{err}");
    assert_eq!(
        std::fs::read(&foreign_target).unwrap(),
        b"foreign-process-file",
        "身份校验失败绝不可删除并发创建的外部 final_path 文件"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn concurrent_reopen_waits_for_forget_sftp_if_match_channel_close_under_quota() {
    // Round 4 P1 #4: 严格 1-channel 配额下，并发调用 forget_sftp_if_match 与 open_sftp_for_epoch，
    // 重连者必须等待旧通道显式 CHANNEL_CLOSE 完成后再协商，绝不撞上配额拒绝。
    let fx = Fixture::start(MockSftpOpts {
        data: Arc::new(pattern(4096)),
        max_sftp_channels: Some(1),
        close_delay: Duration::from_millis(60),
        ..Default::default()
    })
    .await;
    let (epoch, old_sftp) = fx.ssh.open_sftp_with_epoch(&fx.sid).await.unwrap();
    let ssh_evict = fx.ssh.clone();
    let sid_evict = fx.sid.clone();
    let old_for_evict = old_sftp.clone();
    let evict_task = tokio::spawn(async move {
        ssh_evict
            .forget_sftp_if_match(&sid_evict, epoch, &old_for_evict)
            .await;
    });
    // 让 evict_task 先抢到同代协商闸门并进入关闭阶段，再并发重连
    tokio::time::sleep(Duration::from_millis(10)).await;
    let reopen_task = tokio::spawn({
        let ssh = fx.ssh.clone();
        let sid = fx.sid.clone();
        async move { ssh.open_sftp_for_epoch(&sid, epoch).await }
    });
    evict_task.await.unwrap();
    let new_sftp = reopen_task
        .await
        .unwrap()
        .expect("并发重连者应等待 forget_sftp_if_match 完成关闭并在 1-channel 配额下成功建连");
    assert!(!Arc::ptr_eq(&old_sftp, &new_sftp));
    assert!(new_sftp.metadata("/remote/ok.bin").await.is_ok());
    drop(old_sftp);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn failed_readdir_windowed_still_closes_opendir_handle_under_handle_limit() {
    // Round 4 P2 #6: readdir_windowed 报错时 read_dir 必须显式 close opendir 句柄，不泄漏句柄配额。
    let mut dirs = std::collections::HashMap::new();
    dirs.insert("/restricted".to_string(), vec![("a.txt".into(), false)]);
    let fx = Fixture::start(MockSftpOpts {
        data: Arc::new(b"ok".to_vec()),
        dirs,
        advertised_limits: Some((65536, 1)),
        fail_readdir: Some(russh_sftp::protocol::StatusCode::PermissionDenied),
        ..Default::default()
    })
    .await;
    let sftp = fx.open_sftp().await;
    let err = sftp
        .read_dir("/restricted")
        .await
        .err()
        .expect("mock readdir 返回 PermissionDenied 应报错");
    assert!(
        matches!(
            err,
            russh_sftp::client::error::Error::Status(ref s)
                if s.status_code == russh_sftp::protocol::StatusCode::PermissionDenied
        ),
        "预期 PermissionDenied 状态错，实际: {err:?}"
    );
    // 若 opendir 句柄未释放，在 max_open_handles=1 下紧接着的 open 必将超限失败/阻塞
    let fh = tokio::time::timeout(
        Duration::from_secs(2),
        sftp.open_read_handle("/remote/ok.bin"),
    )
    .await
    .expect("readdir 失败后不应阻塞后续 open")
    .expect("readdir 失败后已释放 opendir 句柄，后续 open 必须成功");
    sftp.close_handle(fh).await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn same_host_restart_with_unknown_remote_size_discards_superseded_checkpoint_on_publish() {
    // Round 4 P2 #7: 同主机旧断点在远端 meta.size==None 场景下回退全新下载并发布成功后，
    // 必须清理被替代的旧断点台账与旧 `.nbpart`，防止重启后再次浮现为已暂停任务。
    let payload = pattern(12 * 1024);
    let fx = Fixture::start(MockSftpOpts {
        data: Arc::new(payload.clone()),
        stat_size_override: Some(None),
        ..Default::default()
    })
    .await;
    let state = app_state_for_sftp_fx(&fx);
    let resume_store = crate::sftp::DownloadResumeStore::for_store(&state.store);
    let sub = fx.local("unknown-size-supersede");
    std::fs::create_dir_all(&sub).unwrap();
    let local = sub.join("stream.bin");
    let old_part = sub.join(".stream.bin.nbpart-old");
    std::fs::write(&old_part, &payload[..4096]).unwrap();

    let (epoch, _) = fx.ssh.open_sftp_with_epoch(&fx.sid).await.unwrap();
    let host_summary = fx
        .ssh
        .session_summary_for_epoch(&fx.sid, epoch)
        .await
        .unwrap();
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    resume_store
        .upsert(crate::sftp::DownloadCheckpoint {
            checkpoint_id: "cp-old-same-host".into(),
            host_summary,
            remote_path: "/remote/stream.bin".into(),
            local_path: local.to_string_lossy().to_string(),
            part_path: old_part.to_string_lossy().to_string(),
            remote_size: payload.len() as u64,
            remote_mtime: Some(1_700_000_000),
            written_bytes: 4096,
            tail_sha256: crate::sftp::sha256_of(&payload[..4096]),
            tail_len: 4096,
            updated_at_ms: now_ms,
        })
        .await
        .unwrap();

    let res = crate::commands::nebula_invoke_generic(
        fx.app.clone(),
        &state,
        "sftp:download".to_string(),
        json!({
            "sessionId": fx.sid,
            "remotePath": "/remote/stream.bin",
            "localPath": local.to_string_lossy(),
            "conflictPolicy": "overwrite",
            "resumable": true,
            "checkpointId": "cp-old-same-host",
        }),
    )
    .await
    .unwrap();
    assert_eq!(res["ok"], json!(true), "{res}");
    assert_eq!(std::fs::read(&local).unwrap(), payload);
    assert!(
        resume_store.get("cp-old-same-host").is_none(),
        "发布成功后必须移除被替代的同主机旧断点"
    );
    assert!(
        !old_part.exists(),
        "发布成功后必须清理被替代旧断点遗留的 .nbpart"
    );
    assert!(resume_store.list_checkpoints().is_empty());

    // Round 5 P2 #5: 未知长度同主机重启期间显式 Cancel，同样必须清理 superseded_cp 及其旧 `.nbpart`
    let local_cancel = sub.join("stream-cancel.bin");
    let old_part_cancel = sub.join(".stream-cancel.bin.nbpart-old");
    std::fs::write(&old_part_cancel, &payload[..4096]).unwrap();
    let host_summary2 = fx
        .ssh
        .session_summary_for_epoch(&fx.sid, epoch)
        .await
        .unwrap();
    resume_store
        .upsert(crate::sftp::DownloadCheckpoint {
            checkpoint_id: "cp-old-cancel".into(),
            host_summary: host_summary2,
            remote_path: "/remote/stream-cancel.bin".into(),
            local_path: local_cancel.to_string_lossy().to_string(),
            part_path: old_part_cancel.to_string_lossy().to_string(),
            remote_size: payload.len() as u64,
            remote_mtime: Some(1_700_000_000),
            written_bytes: 4096,
            tail_sha256: crate::sftp::sha256_of(&payload[..4096]),
            tail_len: 4096,
            updated_at_ms: now_ms,
        })
        .await
        .unwrap();
    let cancel_flag = Arc::new(AtomicBool::new(false));
    let cancel_trigger = cancel_flag.clone();
    let dl_res = crate::sftp::download_orchestrated_for_test(
        &fx.ssh,
        &state.store,
        fx.app.clone(),
        crate::sftp::OrchestratedDownloadRequest {
            session_id: fx.sid.clone(),
            remote_path: "/remote/stream-cancel.bin".into(),
            local_path: local_cancel.to_string_lossy().to_string(),
            conflict_policy: "overwrite".into(),
            task_id: Some("dl-unknown-cancel".into()),
            resumable: true,
            checkpoint_id: Some("cp-old-cancel".into()),
        },
        Some(cancel_flag),
        Some(Arc::new(move || {
            cancel_trigger.store(true, Ordering::Release);
            false
        })),
        None,
        crate::sftp::PipelineConfig::default(),
        None,
    )
    .await
    .unwrap();
    assert_eq!(dl_res["cancelled"], json!(true), "{dl_res}");
    assert!(
        resume_store.get("cp-old-cancel").is_none(),
        "显式 Cancel 后必须移除被替代的同主机旧断点"
    );
    assert!(
        !old_part_cancel.exists(),
        "显式 Cancel 后必须清理被替代旧断点遗留的 .nbpart"
    );

    // Round 6 P2 #2: 未知长度同主机重启期间用户点击 Pause（keepPart: true），绝不可误删 superseded_cp！
    let local_pause = sub.join("stream-pause.bin");
    let old_part_pause = sub.join(".stream-pause.bin.nbpart-old");
    std::fs::write(&old_part_pause, &payload[..4096]).unwrap();
    let host_summary3 = fx
        .ssh
        .session_summary_for_epoch(&fx.sid, epoch)
        .await
        .unwrap();
    resume_store
        .upsert(crate::sftp::DownloadCheckpoint {
            checkpoint_id: "cp-old-pause".into(),
            host_summary: host_summary3,
            remote_path: "/remote/stream-pause.bin".into(),
            local_path: local_pause.to_string_lossy().to_string(),
            part_path: old_part_pause.to_string_lossy().to_string(),
            remote_size: payload.len() as u64,
            remote_mtime: Some(1_700_000_000),
            written_bytes: 4096,
            tail_sha256: crate::sftp::sha256_of(&payload[..4096]),
            tail_len: 4096,
            updated_at_ms: now_ms,
        })
        .await
        .unwrap();
    let pause_task_id = "dl-unknown-pause";
    let pause_cancel = Arc::new(AtomicBool::new(false));
    let pause_trigger = pause_cancel.clone();
    let pause_res = crate::sftp::download_orchestrated_for_test(
        &fx.ssh,
        &state.store,
        fx.app.clone(),
        crate::sftp::OrchestratedDownloadRequest {
            session_id: fx.sid.clone(),
            remote_path: "/remote/stream-pause.bin".into(),
            local_path: local_pause.to_string_lossy().to_string(),
            conflict_policy: "overwrite".into(),
            task_id: Some(pause_task_id.into()),
            resumable: true,
            checkpoint_id: Some("cp-old-pause".into()),
        },
        Some(pause_cancel),
        Some(Arc::new(move || {
            crate::sftp::record_stop_intent(pause_task_id, true);
            pause_trigger.store(true, Ordering::Release);
            false
        })),
        None,
        crate::sftp::PipelineConfig::default(),
        None,
    )
    .await
    .unwrap();
    assert_eq!(pause_res["cancelled"], json!(true), "{pause_res}");
    assert!(
        resume_store.get("cp-old-pause").is_some(),
        "未知长度场景下用户点 Pause 不得误删旧 superseded_cp"
    );
    assert!(old_part_pause.exists(), "Pause 意图下旧 .nbpart 必须保留");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancelled_read_dir_future_releases_opendir_handle_and_in_flight_requests() {
    // Round 5 P2 #6: 在途 read_dir future 被外部 timeout/select 取消并 drop 时，
    // DirHandleGuard + InFlightReaddirGuard 必须立刻发 close_nowait 释放句柄计数并清空 requests 表。
    let mut dirs = std::collections::HashMap::new();
    dirs.insert("/slow-dir".to_string(), vec![("a.txt".into(), false)]);
    let fx = Fixture::start(MockSftpOpts {
        data: Arc::new(b"ok".to_vec()),
        dirs,
        advertised_limits: Some((65536, 1)),
        readdir_delay: Duration::from_millis(80),
        ..Default::default()
    })
    .await;
    let sftp = fx.open_sftp().await;
    let timed_out =
        tokio::time::timeout(Duration::from_millis(40), sftp.read_dir("/slow-dir")).await;
    assert!(
        timed_out.is_err(),
        "外层 80ms 超时应先取消并 drop 在途 read_dir future"
    );
    // 若 opendir 句柄未通过 Drop close_nowait 释放，在 max_open_handles=1 下紧接着的 open 必受阻/失败
    let fh = tokio::time::timeout(
        Duration::from_secs(2),
        sftp.open_read_handle("/remote/ok.bin"),
    )
    .await
    .expect("取消 read_dir 后不应阻塞后续 open")
    .expect("取消 read_dir 后已释放 opendir 句柄，后续 open 必须成功");
    sftp.close_handle(fh).await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dropped_open_future_auto_closes_orphan_handle_in_reader_loop() {
    // Round 6 P2 #3: OPEN future 在收到服务端 HANDLE 回包前被取消 drop 后，
    // 客户端读循环收到无人认领的 Packet::Handle 必须立刻自动回发 CLOSE，不泄漏服务端句柄。
    let mut slow_opens = std::collections::HashMap::new();
    slow_opens.insert(
        "/remote/slow-open.bin".to_string(),
        Duration::from_millis(120),
    );
    let fx = Fixture::start(MockSftpOpts {
        data: Arc::new(b"ok".to_vec()),
        delay_first_read_open_paths: slow_opens,
        advertised_limits: Some((65536, 1)),
        ..Default::default()
    })
    .await;
    let sftp = fx.open_sftp().await;
    let timed_out = tokio::time::timeout(
        Duration::from_millis(30),
        sftp.open_read_handle("/remote/slow-open.bin"),
    )
    .await;
    assert!(
        timed_out.is_err(),
        "OPEN future 应在服务端回包前被取消 drop"
    );
    // 等待迟到的 HANDLE 到达并由 SessionInner::close_orphan_handle 自动回发 CLOSE
    let deadline = std::time::Instant::now() + Duration::from_secs(2);
    while fx.observed.closed_handles.load(Ordering::SeqCst) == 0
        && std::time::Instant::now() < deadline
    {
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    assert_eq!(
        fx.observed.closed_handles.load(Ordering::SeqCst),
        1,
        "迟到且无人认领的 HANDLE 必须被读循环自动 CLOSE"
    );
    // 客户端本地句柄计数亦未泄漏，在 max_open_handles=1 下可立即再次打开文件
    let fh = sftp
        .open_read_handle("/remote/ok.bin")
        .await
        .expect("孤儿 HANDLE 回收后后续 open 必须正常成功");
    sftp.close_handle(fh).await.unwrap();
}
