// session_kind_tests 第二组:AiLink 延迟探活、代际隔离与远端断连探活句柄回收。
use super::super::*;
use super::fixtures::*;
use serde_json::{json, Value};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::sync::Mutex as StdMutex;
use tauri::Listener;

// ---------- AiLink 轻量延迟探活(ssh:latency 推送 / ssh:probeLatency 按需 IPC) ----------

/// 收集 ssh:latency 事件的测试监听器。
fn latency_sink(app: &tauri::AppHandle<tauri::test::MockRuntime>) -> Arc<StdMutex<Vec<Value>>> {
    let events: Arc<StdMutex<Vec<Value>>> = Default::default();
    let sink = events.clone();
    app.listen("ssh__latency", move |ev| {
        if let Ok(payload) = serde_json::from_str::<Value>(ev.payload()) {
            sink.lock().unwrap().push(payload);
        }
    });
    events
}

/// 建连即测:第一条 ssh:latency 在秒级内到达(不用等 15s 周期),且全程只用
/// exec echo 通道 —— AiLink 没有 shell,探测不许偷偷申请 PTY/shell。
#[tokio::test]
async fn ailink_connect_emits_first_latency_without_pty() {
    let (port, mock) = start_mock_sshd().await;
    let (ssh, dir) = service();
    let app = mock_app();
    let events = latency_sink(&app);
    let sid = "ailink-first";
    tokio::time::timeout(
        std::time::Duration::from_secs(10),
        ssh.connect(app.clone(), host_json(port, "h1"), sid.into()),
    )
    .await
    .expect("建连超时")
    .expect("建连失败");
    let first = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            if let Some(ev) = events
                .lock()
                .unwrap()
                .iter()
                .find(|e| e["sessionId"] == sid)
                .cloned()
            {
                break ev;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("建连成功应立即推送首次延迟");
    assert!(
        first["latencyMs"].is_u64(),
        "载荷必须是 {{sessionId, latencyMs:u64}},实际 {}",
        first
    );
    assert_eq!(
        (mock.pty(), mock.shell()),
        (0, 0),
        "延迟探测不许申请 PTY/shell"
    );
    assert_eq!(mock.channels(), 1, "整个探活只该开一条常驻回显通道");
    assert_eq!(
        mock.execs(),
        vec![PING_ECHO_CMD.to_string()],
        "探测只走 exec echo 通道"
    );
    ssh.disconnect(sid).await;
    assert!(ssh.sessions.lock().await.is_empty());
    assert!(
        ssh.latency_probes.lock().unwrap().is_empty(),
        "断开必须回收探活任务"
    );
    let _ = std::fs::remove_dir_all(dir);
}

/// 周期推送 + 代际回收:多轮探测持续推 ssh:latency;这一代 alive 置 false
/// (重连顶替 / 远端断连回收)后循环必须干净退出,退出后不得再推任何事件。
#[tokio::test]
async fn ailink_latency_loop_stops_after_generation_dies() {
    let (port, _mock) = start_mock_sshd().await;
    let (ssh, dir) = service();
    let app = mock_app();
    let events = latency_sink(&app);
    let sid = "ailink-loop";
    tokio::time::timeout(
        std::time::Duration::from_secs(10),
        ssh.connect(app.clone(), host_json(port, "h1"), sid.into()),
    )
    .await
    .expect("建连超时")
    .expect("建连失败");
    // 换掉自动任务,用 120ms 节奏在秒级内观察到多轮推送
    ssh.stop_latency_probe(sid);
    let session = ssh
        .sessions
        .lock()
        .await
        .get(sid)
        .cloned()
        .expect("会话应在表里");
    let handle = SshService::spawn_latency_loop(
        app.clone(),
        sid.to_string(),
        session.clone(),
        std::time::Duration::from_millis(120),
    );
    let count = |events: &Arc<StdMutex<Vec<Value>>>| {
        events
            .lock()
            .unwrap()
            .iter()
            .filter(|e| e["sessionId"] == sid)
            .count()
    };
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        while count(&events) < 4 {
            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        }
    })
    .await
    .expect("周期探活应持续推送 ssh:latency");
    // 这一代已死(与 connect 顶替旧会话、watch_internal_transport 回收同一标志)
    session.alive.store(false, Ordering::Relaxed);
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while !handle.inner().is_finished() {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("代际已死,探活循环必须干净退出(不泄漏后台任务)");
    let settled = count(&events);
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    assert_eq!(
        settled,
        count(&events),
        "退出后不得再向旧代际推送 ssh:latency"
    );
    // 恢复存活标记,走正常断开收尾
    session.alive.store(true, Ordering::Relaxed);
    ssh.disconnect(sid).await;
    let _ = std::fs::remove_dir_all(dir);
}

/// Batch 是一次性短命令通道:建连不启动周期探活,显式请求也必须被拒绝。
#[tokio::test]
async fn batch_sessions_never_start_a_periodic_latency_probe() {
    let (port, mock) = start_mock_sshd().await;
    let (ssh, dir) = service();
    let app = mock_app();
    let events = latency_sink(&app);
    let sid = "batch-nolat";
    tokio::time::timeout(
        std::time::Duration::from_secs(10),
        ssh.connect(app.clone(), host_json(port, "h1"), sid.into()),
    )
    .await
    .expect("建连超时")
    .expect("建连失败");
    assert!(
        ssh.latency_probes.lock().unwrap().is_empty(),
        "Batch 会话建连不应启动延迟探活"
    );
    let session = ssh.sessions.lock().await.get(sid).cloned().unwrap();
    ssh.start_ailink_latency_probe(&app, sid, &session);
    assert!(
        ssh.latency_probes.lock().unwrap().is_empty(),
        "显式请求也必须拒绝非 AiLink 会话"
    );
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert!(
        events.lock().unwrap().is_empty(),
        "Batch 会话不该出现 ssh:latency"
    );
    assert_eq!((mock.pty(), mock.shell(), mock.channels()), (0, 0, 0));
    ssh.disconnect(sid).await;
    let _ = std::fs::remove_dir_all(dir);
}

/// ssh:probeLatency:不存在/已断开的会话必须回明确错误(不许伪造 0ms),
/// 成功时推送一次 ssh:latency 并回传读数。
#[tokio::test]
async fn probe_latency_channel_errors_and_emits_on_success() {
    let (port, _mock) = start_mock_sshd().await;
    let (ssh, dir) = service();
    let app = mock_app();
    let err = ssh
        .probe_latency_and_emit(&app, "ailink-missing")
        .await
        .unwrap_err();
    assert!(
        err.contains("会话不存在或已断开"),
        "缺会话必须报错,实际: {}",
        err
    );
    let err = ssh.probe_latency_and_emit(&app, "").await.unwrap_err();
    assert!(err.contains("缺少会话 ID"), "空 sessionId 必须报错");

    let events = latency_sink(&app);
    let sid = "ailink-ipc";
    tokio::time::timeout(
        std::time::Duration::from_secs(10),
        ssh.connect(app.clone(), host_json(port, "h1"), sid.into()),
    )
    .await
    .expect("建连超时")
    .expect("建连失败");
    // 建连即测的首轮周期探活也会推事件,本地回环两轮读数还都是 0ms —— 先停掉
    // 周期任务并清空已有事件,否则按需探测漏推也会被首轮事件蒙混过关。
    ssh.stop_latency_probe(sid);
    tokio::time::sleep(std::time::Duration::from_millis(400)).await;
    events.lock().unwrap().clear();
    let ms = ssh
        .probe_latency_and_emit(&app, sid)
        .await
        .expect("按需探测应成功");
    assert!(ms < 5000, "读数应是毫秒量级的有效值,实际 {}", ms);
    let emitted = events.lock().unwrap().clone();
    assert_eq!(
        emitted.len(),
        1,
        "按需探测恰好推一条 ssh:latency,实际 {:?}",
        emitted
    );
    assert_eq!(emitted[0]["sessionId"], sid);
    assert_eq!(emitted[0]["latencyMs"], json!(ms));

    ssh.disconnect(sid).await;
    let err = ssh.probe_latency_and_emit(&app, sid).await.unwrap_err();
    assert!(
        err.contains("会话不存在或已断开"),
        "已断开的会话必须报错,实际: {}",
        err
    );
    let _ = std::fs::remove_dir_all(dir);
}

/// 代次隔离:旧代际迟到的收尾(`stop_latency_probe_for(old_epoch)`,也就是
/// reclaim_session / PendingGuard 走的那条路)不得 abort 新代际的探活循环;
/// 按本代回收才生效,表里也不留被顶替代际的句柄。
#[tokio::test]
async fn latency_probe_reclaim_is_scoped_to_the_dead_generation() {
    let (port, _mock) = start_mock_sshd().await;
    let (ssh, dir) = service();
    let app = mock_app();
    let sid = "ailink-gen";
    ssh.connect(app.clone(), host_json(port, "h1"), sid.into())
        .await
        .expect("建连失败");
    let old = ssh
        .sessions
        .lock()
        .await
        .get(sid)
        .cloned()
        .expect("会话应在表里");
    let old_epoch = {
        let probes = ssh.latency_probes.lock().unwrap();
        assert_eq!(probes.len(), 1, "同一 sessionId 只登记一台探活");
        probes.get(sid).expect("AiLink 建连即注册探活").0
    };
    assert_eq!(old_epoch, old.epoch);

    // 重连顶替(与自动重连同一条路径)
    ssh.connect(app.clone(), host_json(port, "h1"), sid.into())
        .await
        .expect("重连失败");
    let new = ssh
        .sessions
        .lock()
        .await
        .get(sid)
        .cloned()
        .expect("会话应在表里");
    assert!(!old.alive.load(Ordering::Relaxed), "被顶替的旧代际必须置死");
    let new_epoch = ssh
        .latency_probes
        .lock()
        .unwrap()
        .get(sid)
        .expect("新代际必须挂上探活")
        .0;
    assert_eq!(new_epoch, new.epoch);
    assert_ne!(new_epoch, old_epoch);
    assert_eq!(
        ssh.latency_probes.lock().unwrap().len(),
        1,
        "顶替不得留下旧代际的句柄"
    );

    // 旧代际迟到的回收:epoch 不匹配,新代际的循环必须原封不动
    ssh.stop_latency_probe_for(sid, old_epoch);
    assert_eq!(
        ssh.latency_probes.lock().unwrap().get(sid).map(|(e, _)| *e),
        Some(new_epoch),
        "旧代际的收尾不得误杀新代际探活"
    );
    // 按本代回收才真正摘掉
    ssh.stop_latency_probe_for(sid, new_epoch);
    assert!(
        ssh.latency_probes.lock().unwrap().get(sid).is_none(),
        "本代回收必须摘掉句柄"
    );
    ssh.disconnect(sid).await;
    assert!(ssh.latency_probes.lock().unwrap().is_empty());
    let _ = std::fs::remove_dir_all(dir);
}

/// 远端断连回收:watch_internal_transport 走 reclaim_session 时按代次摘掉
/// 探活句柄,表里不留死会话的 JoinHandle,也不再向旧代际推事件。
#[tokio::test]
async fn remote_close_reclaims_the_latency_probe_handle() {
    let (port, mock) = start_mock_sshd().await;
    let (ssh, dir) = service();
    let app = mock_app();
    let events = latency_sink(&app);
    let sid = "ailink-kick";
    ssh.connect(app.clone(), host_json(port, "h1"), sid.into())
        .await
        .expect("建连失败");
    // 建连即测先落地一条,确认探活任务确实在跑
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        while events.lock().unwrap().is_empty() {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("建连即测应推送 ssh:latency");
    assert_eq!(ssh.latency_probes.lock().unwrap().len(), 1);
    mock.kick().await;
    // 没有 channel.wait() 收尾的会话,靠 transport 关闭监控回收(500ms 轮询)
    tokio::time::timeout(std::time::Duration::from_secs(6), async {
        while ssh.sessions.lock().await.contains_key(sid) {
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("服务端踢断后内部通道会话应被回收");
    assert!(
        ssh.latency_probes.lock().unwrap().is_empty(),
        "远端断连回收必须摘掉探活句柄(不泄漏后台任务)"
    );
    let settled = events.lock().unwrap().len();
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    assert_eq!(
        settled,
        events.lock().unwrap().len(),
        "回收后不得再向旧代际推送 ssh:latency"
    );
    let _ = std::fs::remove_dir_all(dir);
}

/// B1.2 回归:AiLink 没有交互 PTY shell,`probe_cwd` 必须跳过 `CWD_PROBE`(`ps`/`lsof`),
/// 直接走轻量 `pwd 2>/dev/null || cd`；终端会话仍保留 `CWD_PROBE`。
#[tokio::test]
async fn probe_cwd_skips_pty_probe_on_ailink() {
    let (port, mock) = start_mock_sshd().await;
    let (ssh, dir) = service();
    let app = mock_app();
    let ai_sid = "ailink-cwd";
    ssh.connect(app.clone(), host_json(port, "h1"), ai_sid.into())
        .await
        .expect("AiLink 建连失败");
    ssh.stop_latency_probe(ai_sid);
    let _ = ssh.probe_cwd(ai_sid).await.unwrap();
    let ai_execs: Vec<String> = mock
        .execs()
        .into_iter()
        .filter(|c| c != PING_ECHO_CMD)
        .collect();
    assert!(
        !ai_execs.iter().any(|c| c == SshService::CWD_PROBE),
        "AiLink 不应执行 PTY CWD_PROBE: {ai_execs:?}"
    );
    assert!(
        ai_execs.iter().any(|c| c == "pwd 2>/dev/null || cd"),
        "AiLink 应直接走轻量 pwd||cd: {ai_execs:?}"
    );
    ssh.disconnect(ai_sid).await;

    let term_sid = "term-cwd";
    ssh.connect(app.clone(), host_json(port, "h1"), term_sid.into())
        .await
        .expect("Terminal 建连失败");
    let _ = ssh.probe_cwd(term_sid).await.unwrap();
    assert!(
        mock.execs().iter().any(|c| c == SshService::CWD_PROBE),
        "终端会话仍应执行 CWD_PROBE"
    );
    ssh.disconnect(term_sid).await;
    let _ = std::fs::remove_dir_all(dir);
}

/// B1.2 回归:探活开通道遭遇调用方短超时,不得杀掉 SSH 连接,也不得永久置 `ping_disabled`。
#[tokio::test]
async fn short_probe_open_timeout_does_not_kill_session_or_disable_ping() {
    let (port, mock) = start_mock_sshd_opts(MockOpts {
        echo: true,
        stall_channel_after: 0,
        stall_channel_ms: 450,
        ..Default::default()
    })
    .await;
    let (ssh, dir) = service();
    let app = mock_app();
    let sid = "batch-probe-slow";
    ssh.connect(app.clone(), host_json(port, "h1"), sid.into())
        .await
        .expect("建连失败");
    let session = ssh.sessions.lock().await.get(sid).cloned().unwrap();
    let err = SshService::probe_session_latency(&session, std::time::Duration::from_millis(150))
        .await
        .expect_err("短预算探测应超时");
    assert_eq!(err, "延迟探测超时");
    assert!(
        !session.ping_disabled.load(Ordering::SeqCst),
        "调用方短超时不应永久禁用探活"
    );
    tokio::time::sleep(std::time::Duration::from_millis(700)).await;
    assert_eq!(mock.clients(), 1, "探测短超时不得杀掉 SSH 连接");
    wait_active(&mock, 0).await;
    let (code, _) = ssh.exec(sid, "id -u").await.expect("后续业务命令应正常");
    assert_eq!(code, 7);
    ssh.disconnect(sid).await;
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn extract_probed_cwd_ignores_trailing_output_lines() {
    let out = "banner line\nNB_CWD /srv/app\nwarning: motd trailing\n\n";
    assert_eq!(
        SshService::extract_probed_cwd(out, true).as_deref(),
        Some("/srv/app")
    );
    assert_eq!(SshService::extract_probed_cwd("warning only\n", true), None);
}
