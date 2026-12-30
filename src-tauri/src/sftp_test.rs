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
