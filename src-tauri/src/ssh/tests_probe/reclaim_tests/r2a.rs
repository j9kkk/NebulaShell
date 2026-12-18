use super::*;

// ---------------------------------------------------------------------------
// 评审反例 #2 / #3 / #4 的回环回归(先红后绿)
// 共同前提:连接存活期间，mock 服务端 `active()` 只在收到 CHANNEL_CLOSE 时减一,
// 所以「活跃通道数不变」就等于「迟到确认的通道被显式关掉了」。
// ---------------------------------------------------------------------------

/// 评审 #3(exec):开通道确认迟到期间调用方被取消(`tokio::timeout` 丢掉 future,
/// 等价于 AI 工具 abort / 页面换代 / 外层 abort)。
///
/// 旧实现:请求在途、无人在意结果 → 服务端迟到确认后留下一条无主通道,
/// `active()` 永久 +1,`MaxSessions` 名额泄漏。
/// 现在:独立任务接管迟到确认并立刻 `eof+close`,活跃通道数不得增加;会话本身
/// 仍保持可用(不是靠拆连接兜底)。
#[tokio::test]
async fn cancelled_exec_open_leaves_no_orphan_channel() {
    let (port, mock) = start_mock_sshd_opts(MockOpts {
        echo: true,
        stall_channel_after: 1, // 第 1 条是 shell;之后的开通道确认拖 800ms
        stall_channel_ms: 800,
        ..Default::default()
    })
    .await;
    let (ssh, dir) = service();
    let app = mock_app();
    let sid = "term-cancel-exec-open";
    ssh.connect(app.clone(), host_json(port, "h1"), sid.into())
        .await
        .unwrap();
    mock.wait_shell(1, 3000).await;
    let baseline = mock.active();
    let opens_before = mock.opens();
    let cancelled = tokio::time::timeout(Duration::from_millis(150), async {
        let _ = ssh.exec_open(sid, "echo hi", None).await;
    })
    .await;
    assert!(cancelled.is_err(), "开通道应在确认前被取消");
    // 服务端 ~800ms 后才确认;给足时间让独立任务接管并关闭
    tokio::time::sleep(Duration::from_millis(1200)).await;
    assert!(mock.opens() > opens_before, "确实发出过开通道请求");
    assert_eq!(
        mock.active(),
        baseline,
        "迟到确认的通道必须已关闭:活跃通道不得增加(否则服务端 MaxSessions 名额泄漏)"
    );
    assert_eq!(mock.clients(), 1, "会话本身仍然存活,不是拆连接兜底");
    assert_local_tcp(port, 1, "取消后会话 TCP 仍在");
    ssh.disconnect(sid).await;
    mock.wait_clients(0, 3000).await;
    assert_eq!(mock.active(), 0);
    assert_local_tcp(port, 0, "断开后无残留 TCP");
    let _ = std::fs::remove_dir_all(dir);
}

/// 评审 #3(SFTP):`open_sftp` 在通道确认迟到时被取消,泄漏机理与 exec 完全相同。
#[tokio::test]
async fn cancelled_sftp_negotiation_leaves_no_orphan_channel() {
    let (port, mock) = start_mock_sshd_opts(MockOpts {
        echo: true,
        stall_channel_after: 1,
        stall_channel_ms: 800,
        ..Default::default()
    })
    .await;
    let (ssh, dir) = service();
    let app = mock_app();
    let sid = "term-cancel-sftp";
    ssh.connect(app.clone(), host_json(port, "h1"), sid.into())
        .await
        .unwrap();
    mock.wait_shell(1, 3000).await;
    let baseline = mock.active();
    let opens_before = mock.opens();
    let cancelled = tokio::time::timeout(Duration::from_millis(150), ssh.open_sftp(sid)).await;
    assert!(cancelled.is_err(), "SFTP 协商应在确认前被取消");
    tokio::time::sleep(Duration::from_millis(1200)).await;
    assert!(mock.opens() > opens_before);
    assert_eq!(
        mock.active(),
        baseline,
        "SFTP 迟到确认的通道必须已关闭:活跃通道不得增加"
    );
    assert_eq!(mock.clients(), 1);
    ssh.disconnect(sid).await;
    mock.wait_clients(0, 3000).await;
    assert_eq!(mock.active(), 0);
    assert_local_tcp(port, 0, "断开后无残留 TCP");
    let _ = std::fs::remove_dir_all(dir);
}

/// 评审 #2(同 SID 替换):新代发布时旧代必须**立即**被强关。
///
/// 复现条件:退役清理(SFTP 缓存回收)卡在别人持有的缓存锁上,调用方随后被取消
/// (页面换代 / AI 中止)。旧实现把 `shut_down_session` 排在 `forget_sftp_for`
/// 之后并 spawn:清理被取消 → 旧连接永远不会被断开,会话表里已是新代,TCP 却多一条。
#[tokio::test]
async fn replaced_generation_is_disconnected_even_when_cleanup_is_cancelled() {
    let (port, mock) = start_mock_sshd().await;
    let (ssh, dir) = service();
    let app = mock_app();
    let sid = "term-replace";
    let host = host_json(port, "h1");
    ssh.connect(app.clone(), host.clone(), sid.into())
        .await
        .unwrap();
    mock.wait_shell(1, 3000).await;
    assert_eq!(mock.clients(), 1);
    // 拖住退役清理:持着 SFTP 缓存锁不放
    let old = ssh.sessions.lock().await.get(sid).cloned().unwrap();
    let cache_lock = ssh.sftp_sessions.lock().await;
    let svc = ssh.clone();
    let app2 = app.clone();
    let attempt = tokio::spawn(async move { svc.connect(app2, host, sid.into()).await });
    mock.wait_auths(2, 5000).await;
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if ssh
                .session_epoch(sid)
                .await
                .is_some_and(|epoch| epoch != old.epoch)
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert!(!attempt.is_finished(), "缓存锁应阻塞退役收尾");
    // 先记录旧代退役时只剩新代；再取消发布者，PendingGuard 负责新代。
    let early = tokio::time::timeout(Duration::from_millis(500), mock.wait_clients(1, 3000)).await;
    attempt.abort();
    assert!(attempt.await.unwrap_err().is_cancelled());
    drop(cache_lock);
    mock.wait_clients(0, 3000).await;
    assert!(early.is_ok(), "旧代必须在缓存锁释放前关闭");
    assert_eq!(mock.active(), 0);
    assert_local_tcp(port, 0, "取消替换后无残留 TCP");
    let _ = std::fs::remove_dir_all(dir);
}

/// 评审 #4(写锁被占死):`tcpip_forward` 长持 handle 写锁时,断开仍须有界返回,
/// 并且必须真的把 TCP 关掉(旧实现 15s 后放弃、连接一直活着)。
#[tokio::test]
async fn disconnect_kills_transport_when_handle_write_lock_is_held() {
    let (port, mock) = start_mock_sshd().await;
    let (ssh, dir) = service();
    let app = mock_app();
    let sid = "term-write-lock";
    ssh.connect(app.clone(), host_json(port, "h1"), sid.into())
        .await
        .unwrap();
    mock.wait_shell(1, 3000).await;
    let session = ssh.sessions.lock().await.get(sid).cloned().unwrap();
    // 模拟远端转发请求长期持有写锁(远超 HANDLE_LOCK_WAIT 的 15s 量级)
    let guard = session.handle.clone().write_owned().await;
    let started = Instant::now();
    let done = tokio::time::timeout(Duration::from_secs(18), ssh.disconnect(sid)).await;
    let elapsed = started.elapsed();
    assert!(done.is_ok(), "写锁被占死时断开仍须有界返回");
    eprintln!(
        "[write-lock] elapsed_ms={} clients={}",
        elapsed.as_millis(),
        mock.clients()
    );
    assert!(ssh.sessions.lock().await.is_empty());
    mock.wait_clients(0, 3000).await;
    assert_eq!(mock.active(), 0);
    assert_local_tcp(port, 0, "写锁被占死时断开后 TCP 必须归零");
    assert!(elapsed < Duration::from_millis(1500));
    drop(guard);
    let _ = std::fs::remove_dir_all(dir);
}
