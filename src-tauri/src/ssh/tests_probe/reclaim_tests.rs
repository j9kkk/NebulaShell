// session_kind_tests 第四组:P0 资源回收集合 —— 发布窗口取消、页面换代、通道无响应、
// 旧代迟到发布、跳板清理与 100 轮顺序重连的真实 TCP 连接计数。
use super::super::*;
use super::fixtures::*;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};
use tauri::Listener;

/// 本机到 `127.0.0.1:port` 处于 ESTABLISHED 的 socket 数(读 /proc/net/tcp,只看状态 01)。
/// TIME_WAIT(06)/FIN_WAIT 等关闭中的残留不计入活连接。
///
/// 仅 Linux 有 /proc/net/tcp;其他平台没有等价物,跨平台的真实连接证据由 mock
/// 服务端的 `clients()`/`active()` 承担(每个用例都成对断言),本机观测退化为跳过。
#[cfg(target_os = "linux")]
fn established_to(port: u16) -> usize {
    let want = format!("0100007F:{:04X}", port);
    let text = std::fs::read_to_string("/proc/net/tcp").expect("读取 Linux TCP 状态");
    text.lines()
        .skip(1)
        .filter_map(|line| {
            let mut cols = line.split_whitespace();
            let _sl = cols.next();
            let local = cols.next()?;
            let remote = cols.next()?;
            let state = cols.next()?;
            (remote == want && state == "01").then_some(local)
        })
        // /proc 是动态遍历，并行用例改动 TCP 表时同一行可能重复出现。
        // remote 已固定，按本地端点去重，仍会计入每条不同的活连接。
        .collect::<std::collections::HashSet<_>>()
        .len()
}

/// 断言本机到 mock 端口还有 `expect` 条活连接。
///
/// Linux 上读 /proc/net/tcp 精确核对;非 Linux 跳过本机观测 —— 但**不许因此变成
/// 空断言**:调用点必须同时断言 `mock.clients()`(服务端真实 TCP 计数),后者在所有
/// 平台都可用。
fn assert_local_tcp(port: u16, expect: usize, what: &str) {
    #[cfg(target_os = "linux")]
    assert_eq!(
        established_to(port),
        expect,
        "{}:本机 ESTABLISHED 应为 {}",
        what,
        expect
    );
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (port, expect, what);
    }
}

fn status_sink(app: &tauri::AppHandle<tauri::test::MockRuntime>) -> Arc<StdMutex<Vec<Value>>> {
    let events: Arc<StdMutex<Vec<Value>>> = Default::default();
    let sink = events.clone();
    app.listen("ssh__status", move |ev| {
        if let Ok(payload) = serde_json::from_str::<Value>(ev.payload()) {
            sink.lock().unwrap().push(payload);
        }
    });
    events
}

fn jump_host_json(port: u16, id: &str, jump_ids: Vec<String>) -> Value {
    let mut host = host_json(port, id);
    host["jumpIds"] = json!(jump_ids);
    host
}

async fn save_jump(ssh: &SshService, port: u16) -> String {
    ssh.store
        .save_host(&json!({
            "name": "jump", "host": "127.0.0.1", "port": port,
            "username": "test", "authType": "password", "password": "***"
        }))
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string()
}

/// 取出在途建连的取消令牌(不阻塞在建连自己持有的 pending 锁上)。
async fn pending_token(ssh: &SshService, sid: &str) -> Arc<PendingConnection> {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if let Ok(map) = ssh.pending.try_lock() {
            if let Some(token) = map.get(sid) {
                return token.clone();
            }
        }
        assert!(Instant::now() < deadline, "拿不到在途建连的取消令牌");
        tokio::task::yield_now().await;
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
}

/// 建连停在「句柄已离开 SetupHandles、正等会话表发布锁」这个窗口时取消:
/// 主连接必须有人断开,不能因为句柄已被 pop 出去就裸 drop(russh Handle::drop 不关连接)。
#[tokio::test]
async fn cancel_before_publish_disconnects_the_popped_main_transport() {
    let (port, mock) = start_mock_sshd().await;
    let (ssh, dir) = service();
    let app = mock_app();
    let sid = "ailink-cancel-window";
    // 占住会话表:建连会在发布点挂起,而句柄的移交正发生在这个 await 之前/之上。
    let sessions = ssh.sessions.lock().await;
    let svc = ssh.clone();
    let attempt =
        tokio::spawn(async move { svc.connect(app, host_json(port, "h1"), sid.into()).await });
    let token = pending_token(&ssh, sid).await;
    mock.wait_auths(1, 5000).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    token.cancel();
    let result = tokio::time::timeout(Duration::from_secs(3), attempt)
        .await
        .expect("取消后建连必须立即返回")
        .unwrap();
    assert_eq!(result.unwrap_err(), "连接已取消");
    drop(sessions);
    mock.wait_clients(0, 3000).await;
    assert!(ssh.pending.lock().await.is_empty());
    assert!(ssh.sessions.lock().await.is_empty());
    let _ = std::fs::remove_dir_all(dir);
}

/// 新建一个带当前文档(已 deliver + ready)的视图,返回 (view, 已验签凭据, 文档代次)。
fn current_page(
    lease: &Arc<crate::document_lease::DocumentLease>,
    label: &str,
) -> (crate::document_lease::ViewRef, PageAuth, u64) {
    use crate::document_lease::Delivery;
    let view = lease.register_view(label);
    assert!(lease.begin_navigation(&view, true));
    let nonce = match lease.deliver_document(&view) {
        Delivery::Issued { nonce, .. } => nonce,
        other => panic!("入口文档必须签发凭据: {other:?}"),
    };
    let page = lease.verify(&view, &nonce).expect("新文档凭据必须通过");
    let generation = page.generation();
    (view, PageAuth::new(lease.clone(), page), generation)
}

/// 页面换代(旧文档失效)只回收上一代 AI 会话,终端连接不动;旧代页面迟到的
/// 建连请求(即使零前置业务 IPC)在入口被拒,新代文档仍可建连。
#[tokio::test]
async fn page_reload_reclaims_previous_ai_links_but_keeps_terminal() {
    use crate::document_lease::{Delivery, DocumentLease, Invalidation};
    let (port, mock) = start_mock_sshd().await;
    let (ssh, dir) = service();
    let app = mock_app();
    let lease = Arc::new(DocumentLease::new());
    let (view, auth, old_gen) = current_page(&lease, "main");
    let ai = "ailink-page-1";
    let term = "term-page-1";
    ssh.connect_verified(
        app.clone(),
        host_json(port, "h1"),
        ai.into(),
        auth.clone(),
        None,
    )
    .await
    .unwrap();
    ssh.connect(app.clone(), host_json(port, "h1"), term.into())
        .await
        .unwrap();
    mock.wait_clients(2, 3000).await;
    assert_eq!(ssh.latency_probes.lock().unwrap().len(), 1);

    // 新一代导航(同 URL 重载):旧文档同步失效并通知订阅者,与 state.rs 的收口一致。
    let seen = Arc::new(StdMutex::new(Vec::<Invalidation>::new()));
    let sink = seen.clone();
    let sub = lease.subscribe(move |inv| sink.lock().unwrap().push(inv.clone()));
    assert!(lease.begin_navigation(&view, true));
    let inv = seen.lock().unwrap().pop().expect("旧文档必须触发失效通知");
    assert_eq!(inv.generation, old_gen, "失效通知绑定的是旧文档代次");
    lease.unsubscribe(sub);
    let revoked = ssh.revoke_page(view.instance(), inv.generation);
    assert_eq!(revoked.len(), 1, "只回收上一代 AI 会话");
    for conn in revoked {
        ssh.cleanup_revoked(conn).await;
    }
    mock.wait_clients(1, 3000).await;
    {
        let sessions = ssh.sessions.lock().await;
        assert!(!sessions.contains_key(ai), "上一代 AI 会话必须被回收");
        assert!(sessions.contains_key(term), "终端连接不得被页面换代误杀");
    }
    assert!(ssh.latency_probes.lock().unwrap().is_empty());
    assert_local_tcp(port, 1, "只剩终端的 1 条活 socket");

    // 新文档(同 URL)签发新 nonce:旧凭据被拒,新凭据可正常建连。
    let nonce = match lease.deliver_document(&view) {
        Delivery::Issued { nonce, .. } => nonce,
        other => panic!("新文档必须签发新凭据: {other:?}"),
    };
    let fresh = PageAuth::new(lease.clone(), lease.verify(&view, &nonce).unwrap());
    let late = ssh
        .connect_verified(
            app.clone(),
            host_json(port, "h1"),
            "ailink-late".into(),
            auth,
            None,
        )
        .await;
    assert_eq!(late.unwrap_err(), PAGE_STALE_MSG);
    assert_eq!(mock.clients(), 1, "旧文档迟到建连不得产生 TCP");
    ssh.connect_verified(
        app.clone(),
        host_json(port, "h1"),
        "ailink-new".into(),
        fresh,
        None,
    )
    .await
    .unwrap();
    mock.wait_clients(2, 3000).await;
    ssh.disconnect("ailink-new").await;
    ssh.disconnect(term).await;
    mock.wait_clients(0, 3000).await;
    assert_local_tcp(port, 0, "断开后无残留 TCP");
    let _ = std::fs::remove_dir_all(dir);
}

/// 旧代清理任务迟到执行时,同 SID 的新代会话不得被误删/误停探活(按代次+SID+epoch)。
#[tokio::test]
async fn late_cleanup_of_old_page_does_not_touch_new_generation_same_sid() {
    use crate::document_lease::{Delivery, DocumentLease};
    let (port, mock) = start_mock_sshd().await;
    let (ssh, dir) = service();
    let app = mock_app();
    let lease = Arc::new(DocumentLease::new());
    let (view, auth, old_gen) = current_page(&lease, "main");
    let sid = "ailink-shared-sid";
    ssh.connect_verified(app.clone(), host_json(port, "h1"), sid.into(), auth, None)
        .await
        .unwrap();
    mock.wait_clients(1, 3000).await;
    let old_epoch = ssh.sessions.lock().await.get(sid).unwrap().epoch;

    // 换代:旧文档失效并同步撤销旧代会话,但旧代清理任务先挂起。
    assert!(lease.begin_navigation(&view, true));
    let revoked = ssh.revoke_page(view.instance(), old_gen);
    assert_eq!(revoked.len(), 1);
    // 新文档签发同址同 SID 新代并发布成功。
    let nonce = match lease.deliver_document(&view) {
        Delivery::Issued { nonce, .. } => nonce,
        other => panic!("新文档必须签发新凭据: {other:?}"),
    };
    let fresh = PageAuth::new(lease.clone(), lease.verify(&view, &nonce).unwrap());
    ssh.connect_verified(app.clone(), host_json(port, "h1"), sid.into(), fresh, None)
        .await
        .unwrap();
    let new_epoch = ssh.sessions.lock().await.get(sid).unwrap().epoch;
    assert_ne!(new_epoch, old_epoch, "新代必须使用新的 epoch");

    // 旧代清理现在才运行:不得移除新代会话、不得停新代探活。
    for conn in revoked {
        ssh.cleanup_revoked(conn).await;
    }
    {
        let sessions = ssh.sessions.lock().await;
        let session = sessions
            .get(sid)
            .expect("新代同 SID 会话不得被旧代清理误删");
        assert_eq!(session.epoch, new_epoch);
        assert!(session.alive.load(Ordering::Acquire));
    }
    mock.wait_clients(1, 3000).await;
    assert_eq!(
        ssh.latency_probes.lock().unwrap().len(),
        1,
        "新代探活不得被旧代回收停掉"
    );
    ssh.disconnect(sid).await;
    mock.wait_clients(0, 3000).await;
    let _ = std::fs::remove_dir_all(dir);
}

/// 页面换代时仍在途的 AI 建连(无论落在发布前还是刚发布)都必须被回收。
#[tokio::test]
async fn page_reload_reclaims_in_flight_ai_connect() {
    use crate::document_lease::DocumentLease;
    let (port, mock) = start_mock_sshd().await;
    let (ssh, dir) = service();
    let app = mock_app();
    let lease = Arc::new(DocumentLease::new());
    let (view, auth, old_gen) = current_page(&lease, "main");
    let sid = "ailink-inflight";
    // 占住会话表:建连已通过认证并在发布点等待,此时页面换代 → 必须被撤销
    // 且绝不返回成功(闭包未执行,setup 句柄随 future drop 同步强关)。
    let sessions = ssh.sessions.lock().await;
    let svc = ssh.clone();
    let app2 = app.clone();
    let attempt = tokio::spawn(async move {
        svc.connect_verified(app2, host_json(port, "h1"), sid.into(), auth, None)
            .await
    });
    mock.wait_auths(1, 5000).await;
    assert!(lease.begin_navigation(&view, true));
    let revoked = ssh.revoke_page(view.instance(), old_gen);
    assert_eq!(revoked.len(), 1, "在途 AI 建连必须被同步撤销");
    drop(sessions);
    for conn in revoked {
        ssh.cleanup_revoked(conn).await;
    }
    let result = tokio::time::timeout(Duration::from_secs(3), attempt)
        .await
        .expect("页面换代后在建连必须尽快结束")
        .unwrap();
    assert_eq!(result.unwrap_err(), "连接已取消");
    mock.wait_clients(0, 3000).await;
    assert!(ssh.sessions.lock().await.is_empty());
    assert!(ssh.pending.lock().await.is_empty());
    assert!(ssh.latency_probes.lock().unwrap().is_empty());
    let _ = std::fs::remove_dir_all(dir);
}

/// 开通道确认超时:迟到确认在服务端会留下一条无主 session 通道(russh 0.46 没有句柄
/// 可关),必须终止该代 transport,而不是把请求丢在外层 timeout 里。
#[tokio::test]
async fn channel_open_timeout_terminates_the_generation_transport() {
    let (port, mock) = start_mock_sshd_opts(MockOpts {
        echo: true,
        stall_channel_ms: 700,
        ..Default::default()
    })
    .await;
    let (ssh, dir) = service();
    ssh.set_open_channel_timeout_for_test(Duration::from_millis(250));
    let app = mock_app();
    let events = status_sink(&app);
    let sid = "batch-open-timeout";
    ssh.connect(app.clone(), host_json(port, "h1"), sid.into())
        .await
        .unwrap();
    mock.wait_clients(1, 3000).await;
    let err = ssh
        .exec_limited_timeout(sid, "sleep-hang", 1024, Duration::from_millis(250))
        .await
        .unwrap_err();
    assert_eq!(err, OPEN_CHANNEL_TIMEOUT_MSG);
    // 客户端主动断开这条连接:服务端必须看到连接关闭,而不是留一条无主通道
    mock.wait_clients(0, 3000).await;
    assert_local_tcp(port, 0, "断开后无残留 TCP");
    // 内部通道的 transport 监控随连接关闭回收会话并推 disconnected
    tokio::time::timeout(Duration::from_secs(3), async {
        while !ssh.sessions.lock().await.is_empty() {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("transport 终止后会话应被回收");
    assert!(events
        .lock()
        .unwrap()
        .iter()
        .any(|e| e["sessionId"] == sid && e["state"] == "disconnected"));
    let _ = std::fs::remove_dir_all(dir);
}

/// B1.1 回归:调用方短超时(如 150ms)早于 `OPEN_CHANNEL_TIMEOUT`(15s) 到期时,
/// 只中止调用方等待、绝不杀掉 SSH TCP 连接;迟到确认由后台任务显式关闭(零 MaxSessions 泄漏)。
#[tokio::test]
async fn short_caller_timeout_does_not_kill_transport_and_reclaims_late_channel() {
    let (port, mock) = start_mock_sshd_opts(MockOpts {
        echo: true,
        stall_channel_after: 0,
        stall_channel_ms: 450,
        ..Default::default()
    })
    .await;
    let (ssh, dir) = service();
    let app = mock_app();
    let sid = "batch-short-caller";
    ssh.connect(app.clone(), host_json(port, "h1"), sid.into())
        .await
        .unwrap();
    mock.wait_clients(1, 3000).await;
    let err = ssh
        .exec_limited_timeout(sid, "echo hi", 1024, Duration::from_millis(150))
        .await
        .unwrap_err();
    assert_eq!(err, OPEN_CHANNEL_TIMEOUT_MSG);
    tokio::time::sleep(Duration::from_millis(700)).await;
    assert_eq!(mock.clients(), 1, "短调用超时绝不能杀掉 SSH 连接");
    assert_local_tcp(port, 1, "短调用超时后 TCP 必须保持存活");
    assert_eq!(mock.active(), 0, "迟到确认的通道必须已被显式关闭");
    let (code, out) = ssh.exec(sid, "id -u").await.expect("连接应保持可用");
    assert_eq!((code, out.as_str()), (7, "ok:id -u\n"));
    ssh.disconnect(sid).await;
    mock.wait_clients(0, 3000).await;
    let _ = std::fs::remove_dir_all(dir);
}

/// B1.3 回归:服务端禁 SFTP / `sftp-server` 握手失败(`Ok(Err)`)不得杀掉整条 SSH 连接,
/// 且不泄漏服务端 session 通道。
#[tokio::test]
async fn sftp_handshake_error_does_not_kill_ssh_transport() {
    let (port, mock) = start_mock_sshd_opts(MockOpts {
        echo: true,
        fail_sftp_init: true,
        ..Default::default()
    })
    .await;
    let (ssh, dir) = service();
    let app = mock_app();
    let sid = "batch-sftp-fail";
    ssh.connect(app.clone(), host_json(port, "h1"), sid.into())
        .await
        .unwrap();
    mock.wait_clients(1, 3000).await;
    let err = ssh
        .open_sftp(sid)
        .await
        .err()
        .expect("SFTP 握手失败必须返回 Err");
    assert!(err.contains("SFTP"), "实际错误: {err}");
    assert_eq!(mock.clients(), 1, "SFTP 握手失败不得杀掉 SSH TCP 传输");
    assert_local_tcp(port, 1, "SFTP 握手失败后 TCP 仍应存活");
    wait_active(&mock, 0).await;
    let (code, out) = ssh.exec(sid, "whoami").await.expect("SSH exec 仍应可用");
    assert_eq!((code, out.as_str()), (7, "ok:whoami\n"));
    ssh.disconnect(sid).await;
    mock.wait_clients(0, 3000).await;
    let _ = std::fs::remove_dir_all(dir);
}

/// 开通道挂着等确认时断开:关闭路径不得被 handle 锁永久阻塞,且必须及时返回。
#[tokio::test]
async fn disconnect_during_stalled_channel_open_returns_promptly() {
    let (port, mock) = start_mock_sshd_opts(MockOpts {
        echo: true,
        stall_channel_after: 1,
        stall_channel_ms: 900,
        ..Default::default()
    })
    .await;
    let (ssh, dir) = service();
    let app = mock_app();
    let sid = "term-stall-open";
    ssh.connect(app.clone(), host_json(port, "h1"), sid.into())
        .await
        .unwrap();
    mock.wait_shell(1, 3000).await;
    let svc = ssh.clone();
    let exec = tokio::spawn(async move { svc.exec_open(sid, "stalled-cmd", None).await });
    mock.wait_opens(2, 3000).await;
    let started = Instant::now();
    ssh.disconnect(sid).await;
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_millis(400),
        "断开被在途通道打开阻塞了 {:?}",
        elapsed
    );
    assert!(ssh.sessions.lock().await.is_empty());
    mock.wait_clients(0, 3000).await;
    let opened = tokio::time::timeout(Duration::from_secs(3), exec)
        .await
        .expect("在途 exec_open 必须随断开结束")
        .unwrap();
    assert!(opened.is_err(), "断开后 exec_open 必须失败");
    let _ = std::fs::remove_dir_all(dir);
}

/// 慢握手中取消:建连在预算内返回,真实 socket 被释放。见 cancel_handshake_releases。
#[tokio::test]
async fn slow_handshake_cancel_releases_the_socket() {
    let (port, mock) = start_mock_sshd_opts(MockOpts {
        echo: true,
        handshake_delay: Some(Duration::from_millis(600)),
        ..Default::default()
    })
    .await;
    let (ssh, dir) = service();
    let app = mock_app();
    let sid = "ailink-slow-handshake";
    let svc = ssh.clone();
    let attempt =
        tokio::spawn(async move { svc.connect(app, host_json(port, "h1"), sid.into()).await });
    mock.wait_clients(1, 3000).await;
    let started = Instant::now();
    ssh.disconnect(sid).await;
    let result = tokio::time::timeout(Duration::from_secs(3), attempt)
        .await
        .expect("慢握手中取消必须立即返回")
        .unwrap();
    assert_eq!(result.unwrap_err(), "连接已取消");
    assert!(started.elapsed() < Duration::from_millis(400));
    mock.wait_clients(0, 3000).await;
    assert_local_tcp(port, 0, "断开后无残留 TCP");
    assert!(ssh.pending.lock().await.is_empty());
    assert!(ssh.sessions.lock().await.is_empty());
    let _ = std::fs::remove_dir_all(dir);
}

/// 建连总等待有界:对端只接 TCP 不做握手时,建连必须在预算内失败并释放 socket。
#[tokio::test]
async fn connect_has_a_finite_total_budget() {
    let (port, mock) = start_mock_sshd_opts(MockOpts {
        echo: true,
        handshake_delay: Some(Duration::from_millis(1200)),
        ..Default::default()
    })
    .await;
    let (ssh, dir) = service();
    let app = mock_app();
    ssh.set_connect_budget_for_test(Duration::from_millis(300));
    let started = Instant::now();
    let err = tokio::time::timeout(
        Duration::from_secs(5),
        ssh.connect(app, host_json(port, "h1"), "ailink-budget".into()),
    )
    .await
    .expect("建连超出总预算仍未返回")
    .unwrap_err();
    assert_eq!(err, CONNECT_TIMEOUT_MSG);
    assert!(started.elapsed() < Duration::from_millis(1200));
    mock.wait_clients(0, 3000).await;
    assert!(ssh.pending.lock().await.is_empty());
    assert!(ssh.sessions.lock().await.is_empty());
    let _ = std::fs::remove_dir_all(dir);
}

/// 跳板链:连接经跳板落地,断开时两跳都释放;目标不可达时只装上了跳板,
/// 那次失败的建连也必须把跳板连接断干净。
#[tokio::test]
async fn jump_chain_cleanup_covers_success_and_failed_target() {
    let (jump_port, jump) = start_mock_sshd().await;
    let (target_port, target) = start_mock_sshd().await;
    let (ssh, dir) = service();
    let app = mock_app();
    let jump_id = save_jump(&ssh, jump_port).await;
    let sid = "ailink-jump-ok";
    ssh.connect(
        app.clone(),
        jump_host_json(target_port, "h-target", vec![jump_id.clone()]),
        sid.into(),
    )
    .await
    .unwrap();
    jump.wait_clients(1, 3000).await;
    target.wait_clients(1, 3000).await;
    ssh.disconnect(sid).await;
    jump.wait_clients(0, 3000).await;
    target.wait_clients(0, 3000).await;

    // 目标端口没人听:跳板认证成功、direct-tcpip 被拒 → 失败清理必须断开跳板
    let dead = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dead_port = dead.local_addr().unwrap().port();
    drop(dead);
    let err = ssh
        .connect(
            app,
            jump_host_json(dead_port, "h-dead", vec![jump_id]),
            "ailink-jump-dead".into(),
        )
        .await
        .unwrap_err();
    assert!(
        err.contains("跳板") || err.contains("直连"),
        "错误: {}",
        err
    );
    jump.wait_clients(0, 3000).await;
    assert!(ssh.sessions.lock().await.is_empty());
    assert!(ssh.pending.lock().await.is_empty());
    let _ = std::fs::remove_dir_all(dir);
}

/// AC3 主回归:同一目标、每轮独立 AI SID 顺序重连 100 轮。
/// 逐轮稳定态服务端活跃 TCP=1、本机 ESTABLISHED=1、sessions=1、pending=0、探活任务=1;
/// 每轮断开后全部归零。日志输出峰值/稳定值/释放耗时。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn hundred_sequential_ai_reconnects_leave_zero_live_connection_state() {
    let (port, mock) = start_mock_sshd().await;
    let (ssh, dir) = service();
    let app = mock_app();
    let _events = status_sink(&app);
    let host = host_json(port, "h1");
    let mut release_max = Duration::ZERO;
    let mut release_total = Duration::ZERO;
    for round in 0..100 {
        let sid = format!("ailink-{}", uuid::Uuid::new_v4());
        ssh.connect(app.clone(), host.clone(), sid.clone())
            .await
            .unwrap_or_else(|e| panic!("第 {} 轮建连失败: {}", round, e));
        mock.wait_clients(1, 3000).await;
        assert_local_tcp(port, 1, &format!("第 {} 轮稳定态", round));
        assert_eq!(
            ssh.sessions.lock().await.len(),
            1,
            "第 {} 轮 sessions",
            round
        );
        assert!(
            ssh.pending.lock().await.is_empty(),
            "第 {} 轮 pending",
            round
        );
        assert_eq!(
            ssh.latency_probes.lock().unwrap().len(),
            1,
            "第 {} 轮探活任务",
            round
        );
        assert_eq!(mock.peak_clients(), 1, "顺序重连不应出现并发连接");
        let started = Instant::now();
        ssh.disconnect(&sid).await;
        mock.wait_clients(0, 3000).await;
        let release = started.elapsed();
        release_max = release_max.max(release);
        release_total += release;
        assert_local_tcp(port, 0, &format!("第 {} 轮断开后", round));
        assert!(
            ssh.sessions.lock().await.is_empty(),
            "第 {} 轮断开后 sessions",
            round
        );
        assert!(
            ssh.pending.lock().await.is_empty(),
            "第 {} 轮断开后 pending",
            round
        );
        assert!(
            ssh.latency_probes.lock().unwrap().is_empty(),
            "第 {} 轮断开后探活任务",
            round
        );
    }
    assert_eq!(mock.peak_clients(), 1);
    assert_eq!(mock.clients(), 0);
    eprintln!(
        "[reclaim-100] rounds=100 peak_clients={} stable_clients=1 release_max_ms={} release_avg_ms={}",
        mock.peak_clients(),
        release_max.as_millis(),
        release_total.as_millis() / 100
    );
    let _ = std::fs::remove_dir_all(dir);
}

mod r2a;
#[path = "reclaim_lock_tests.rs"]
mod reclaim_lock_tests;
