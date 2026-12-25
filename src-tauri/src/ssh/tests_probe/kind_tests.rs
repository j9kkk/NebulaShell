// session_kind_tests 第一组:会话类型判定、无 PTY 内部通道、find_by_host 与断连回收。
use super::super::*;
use super::fixtures::*;
use serde_json::Value;
use std::sync::Arc;
use std::sync::Mutex as StdMutex;
use tauri::Listener;

#[test]
fn session_kind_covers_every_id_shape() {
    assert_eq!(
        SessionKind::from_session_id("ailink-1a2b"),
        SessionKind::AiLink
    );
    assert_eq!(SessionKind::from_session_id("batch-7"), SessionKind::Batch);
    assert_eq!(
        SessionKind::from_session_id("term-1"),
        SessionKind::Terminal
    );
    assert_eq!(SessionKind::from_session_id(""), SessionKind::Terminal);
    // 前缀必须从头开始,不能是子串命中
    assert_eq!(
        SessionKind::from_session_id("panel-ailink-1"),
        SessionKind::Terminal
    );
    assert!(SessionKind::AiLink.is_internal());
    assert!(SessionKind::Batch.is_internal());
    assert!(!SessionKind::Terminal.is_internal());
}

#[test]
fn session_kind_declaration_must_match_the_id_prefix() {
    assert_eq!(
        SessionKind::resolve("ailink-1", None).unwrap(),
        SessionKind::AiLink
    );
    assert_eq!(
        SessionKind::resolve("ailink-1", Some("ailink")).unwrap(),
        SessionKind::AiLink
    );
    assert_eq!(
        SessionKind::resolve("term-1", None).unwrap(),
        SessionKind::Terminal
    );
    assert_eq!(
        SessionKind::resolve("term-1", Some("terminal")).unwrap(),
        SessionKind::Terminal
    );
    // 声明与前缀不一致 / 未知类型:拒绝,避免"按终端建连、按内部通道登记"
    assert!(SessionKind::resolve("ailink-1", Some("terminal")).is_err());
    assert!(SessionKind::resolve("term-1", Some("batch")).is_err());
    assert!(SessionKind::resolve("term-1", Some("sftp")).is_err());
}

#[tokio::test]
async fn internal_sessions_open_no_pty_but_exec_normally() {
    for sid in ["ailink-a1", "batch-b1"] {
        let (port, mock) = start_mock_sshd().await;
        let (ssh, dir) = service();
        let app = mock_app();
        tokio::time::timeout(
            std::time::Duration::from_secs(10),
            ssh.connect(app.clone(), host_json(port, "h1"), sid.into()),
        )
        .await
        .expect("建连超时")
        .expect("建连失败");
        assert_eq!(mock.pty(), 0, "{} 不应申请 PTY", sid);
        assert_eq!(mock.shell(), 0, "{} 不应申请 shell", sid);
        // AiLink 建连会立刻起一条延迟探活的常驻回显通道(exec `cat`),
        // Batch 是一次性通道、没有周期探测,所以只有 Batch 建连后仍是零通道。
        if sid.starts_with("batch-") {
            assert_eq!(mock.channels(), 0, "{} 建连不应开任何通道", sid);
        }
        // exec / exec_limited 照常工作
        let (code, out) = ssh.exec(sid, "id -u").await.unwrap();
        assert_eq!((code, out.as_str()), (7, "ok:id -u\n"));
        let (code, out, truncated, origin) = ssh.exec_limited(sid, "ls -l /tmp", 4).await.unwrap();
        assert_eq!(code, 7);
        assert_eq!(out, "ok:l");
        assert!(truncated);
        assert_eq!(origin, "ok:ls -l /tmp\n".len());
        // 终端输入/尺寸落到内部通道:安全返回,不 panic
        assert!(ssh.write(sid, "x").await.is_err());
        assert!(ssh.resize(sid, 120, 40).await.is_ok());
        // exec_open:流式通道(ai:tool-exec / 回滚预览走的路径)照常可用
        let mut ch = ssh.exec_open(sid, "whoami", Some(b"stdin")).await.unwrap();
        let (mut text, mut code) = (String::new(), None);
        while let Some(ev) = ch.next().await {
            match ev {
                ExecEvent::Data(d) => text.push_str(&String::from_utf8_lossy(&d)),
                ExecEvent::Exit(c) => code = Some(c),
                _ => {}
            }
        }
        assert_eq!(code, Some(7));
        assert_eq!(text, "ok:whoami\n");
        // 全程仍未申请过 PTY/shell;exec 确实到达服务端
        // (AiLink 的延迟探活会额外发一条 exec `cat` 开回显通道,这里只核对业务 exec)
        assert_eq!((mock.pty(), mock.shell()), (0, 0));
        let business_execs: Vec<String> = mock
            .execs()
            .into_iter()
            .filter(|c| c != PING_ECHO_CMD)
            .collect();
        assert_eq!(
            business_execs,
            vec![
                "id -u".to_string(),
                "ls -l /tmp".to_string(),
                "whoami".to_string()
            ]
        );
        ssh.disconnect(sid).await;
        assert!(ssh.sessions.lock().await.is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }
}

#[tokio::test]
async fn find_by_host_only_matches_terminal_sessions() {
    let (port, _mock) = start_mock_sshd().await;
    let (ssh, dir) = service();
    let app = mock_app();
    for sid in ["ailink-1", "batch-1"] {
        tokio::time::timeout(
            std::time::Duration::from_secs(10),
            ssh.connect(app.clone(), host_json(port, "h1"), sid.into()),
        )
        .await
        .expect("建连超时")
        .expect("建连失败");
    }
    assert_eq!(
        ssh.find_by_host("h1").await,
        None,
        "只有 AI 链接/批量通道时,主机必须视为未连接(端口转发不能串台)"
    );
    tokio::time::timeout(
        std::time::Duration::from_secs(10),
        ssh.connect(app.clone(), host_json(port, "h1"), "term-1".into()),
    )
    .await
    .expect("建连超时")
    .expect("建连失败");
    assert_eq!(ssh.find_by_host("h1").await.as_deref(), Some("term-1"));
    // 「还在表里但已断」的终端会话也必须视为未连接:数据泵收尾到记录回收之间、
    // 或被新代际顶替的旧会话都会短暂处于这个状态。直接把 alive 置 false,
    // 记录留在表里,若 find_by_host 漏掉 is_alive 判定这里就会串台。
    {
        let sessions = ssh.sessions.lock().await;
        let term = sessions.get("term-1").expect("终端会话应仍在表里");
        term.alive.store(false, Ordering::Relaxed);
    }
    assert!(
        ssh.sessions.lock().await.contains_key("term-1"),
        "本用例要验证的是 alive=false 而记录仍在表中的分支"
    );
    assert_eq!(
        ssh.find_by_host("h1").await,
        None,
        "终端会话 alive=false 时不能算作该主机已连接"
    );
    // 恢复存活标记:过滤条件只该看 alive,不看别的副作用
    {
        let sessions = ssh.sessions.lock().await;
        sessions
            .get("term-1")
            .expect("终端会话应仍在表里")
            .alive
            .store(true, Ordering::Relaxed);
    }
    assert_eq!(ssh.find_by_host("h1").await.as_deref(), Some("term-1"));
    // 终端断开后,残留的内部通道不能把它"顶"成已连接
    ssh.disconnect("term-1").await;
    assert_eq!(ssh.find_by_host("h1").await, None);
    assert_eq!(ssh.find_by_host("h2").await, None);
    ssh.disconnect("ailink-1").await;
    ssh.disconnect("batch-1").await;
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn server_side_kick_reclaims_internal_session_and_reports_disconnect() {
    let (port, mock) = start_mock_sshd().await;
    let (ssh, dir) = service();
    let app = mock_app();
    let events: Arc<StdMutex<Vec<Value>>> = Default::default();
    let sink = events.clone();
    app.listen("ssh__status", move |ev| {
        if let Ok(payload) = serde_json::from_str::<Value>(ev.payload()) {
            sink.lock().unwrap().push(payload);
        }
    });
    let sid = "ailink-kick";
    tokio::time::timeout(
        std::time::Duration::from_secs(10),
        ssh.connect(app.clone(), host_json(port, "h1"), sid.into()),
    )
    .await
    .expect("建连超时")
    .expect("建连失败");
    assert!(
        events
            .lock()
            .unwrap()
            .iter()
            .any(|e| e["sessionId"] == sid && e["state"] == "connected"),
        "内部通道建连也要推送 ssh:status connected"
    );
    // 跑一条 exec:内部通道没有 shell 通道,通道句柄在 exec 时才落到 mock
    assert_eq!(ssh.exec(sid, "echo hi").await.unwrap().0, 7);
    let kicked_at = std::time::Instant::now();
    mock.kick().await;
    // DisconnectSignal 即时唤醒 watch_internal_transport(无需等满 500ms 轮询)
    tokio::time::timeout(std::time::Duration::from_secs(6), async {
        while ssh.sessions.lock().await.contains_key(sid) {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("服务端踢断后内部通道会话应被回收");
    let disconnected = tokio::time::timeout(std::time::Duration::from_secs(3), async {
        loop {
            if let Some(ev) = events
                .lock()
                .unwrap()
                .iter()
                .find(|e| e["sessionId"] == sid && e["state"] == "disconnected")
                .cloned()
            {
                break ev;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("断连必须推送 ssh:status disconnected");
    assert!(
        kicked_at.elapsed() < std::time::Duration::from_millis(450),
        "DisconnectSignal 应即时唤醒回收,实际耗时 {:?}",
        kicked_at.elapsed()
    );
    assert_eq!(disconnected["reason"], "by_peer");
    assert!(
        disconnected["error"]
            .as_str()
            .unwrap_or("")
            .contains("kicked"),
        "断连详情应透出服务端断开信息,实际: {disconnected}"
    );
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn explicit_disconnect_does_not_report_a_network_error() {
    let (port, _mock) = start_mock_sshd().await;
    let (ssh, dir) = service();
    let app = mock_app();
    let events: Arc<StdMutex<Vec<Value>>> = Default::default();
    let sink = events.clone();
    app.listen("ssh__status", move |ev| {
        if let Ok(payload) = serde_json::from_str::<Value>(ev.payload()) {
            sink.lock().unwrap().push(payload);
        }
    });
    let sid = "batch-manual";
    tokio::time::timeout(
        std::time::Duration::from_secs(10),
        ssh.connect(app.clone(), host_json(port, "h1"), sid.into()),
    )
    .await
    .expect("建连超时")
    .expect("建连失败");
    assert_eq!(ssh.exec(sid, "echo hi").await.unwrap().0, 7);
    ssh.disconnect(sid).await;
    // 主动断开的收尾由 disconnect 自己负责;监控任务不能跟着再报一次网络中断
    tokio::time::sleep(std::time::Duration::from_millis(1200)).await;
    assert!(ssh.sessions.lock().await.is_empty());
    assert!(
        !events
            .lock()
            .unwrap()
            .iter()
            .any(|e| e["sessionId"] == sid && e["state"] == "disconnected"),
        "主动断开不应推送网络中断的 disconnected 状态"
    );
    let _ = std::fs::remove_dir_all(dir);
}
