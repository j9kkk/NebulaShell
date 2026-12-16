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
