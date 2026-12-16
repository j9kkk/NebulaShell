// session_kind_tests 第三组:MaxSessions 通道配额泄漏回归(探活/exec 超时收口、让路降级、行政拒绝诊断)。
use super::super::*;
use super::fixtures::*;
use std::sync::atomic::Ordering;

// ---------- MaxSessions(通道配额)回归 ----------
//
// 线上故障:长连接下 AiLink 的常驻探活通道 + 超时的业务 exec 通道被裸 drop
// (russh 0.46 的 Channel 没有 Drop 实现,不会发 CHANNEL_CLOSE),远端 sshd
// 认为这些 session 通道还活着,`MaxSessions`(默认 10)被占满后所有新通道都被
// 拒成 AdministrativelyProhibited(服务端日志 `error: no more sessions`)。
// 下面三个用例用内置 russh mock sshd 强制 MaxSessions,直接观察服务端侧的
// 活跃通道数,而不是靠客户端自述。

/// 核心回归:探活超时 / exec 超时之后,服务端通道数必须回落,后续业务命令
/// 持续成功。服务端强制 MaxSessions = 3,并让回显通道不回显(制造探活超时)、
/// 让 `sleep-hang` 命令永不回应(制造 exec 超时)。
///
/// 旧实现:探活超时把 `PingChannel` 置 None(裸 drop)、exec 超时由外层
/// `tokio::time::timeout` 取消 —— 服务端各留一条永不关闭的通道,第 4 次探测
/// 起就撞上 `AdministrativelyProhibited`,本用例的断言全部失败。
#[tokio::test]
async fn timed_out_probes_and_execs_release_their_server_channels() {
    let (port, mock) = start_mock_sshd_opts(MockOpts {
        max_sessions: 3,
        reject_all: false,
        echo: false,
        hang_prefix: Some("sleep-hang"),
        ..Default::default()
    })
    .await;
    let (ssh, dir) = service();
    let app = mock_app();
    // Batch 会话没有常驻探活循环:探测由用例显式驱动,时序确定。
    let sid = "batch-quota";
    ssh.connect(app.clone(), host_json(port, "h1"), sid.into())
        .await
        .expect("建连失败");
    let session = ssh.sessions.lock().await.get(sid).cloned().unwrap();
    assert_eq!(mock.active(), 0, "Batch 建连不应占通道");

    // 1) 多次探活超时(回显通道不回显 → round_trip 到 deadline 超时)
    for round in 0..4 {
        let err =
            SshService::probe_session_latency(&session, std::time::Duration::from_millis(300))
                .await
                .expect_err("回显通道不回显时探测必须超时");
        assert!(
            !err.contains("AdministrativelyProhibited"),
            "第 {} 轮探测不该撞上配额拒绝(说明上一轮通道没释放): {}",
            round,
            err
        );
        // 超时后通道必须被显式关闭:服务端活跃通道数回落。
        wait_active(&mock, 0).await;
    }

    // 2) 多次 exec 超时(命令永不回应)
    for round in 0..4 {
        let err = ssh
            .exec_timeout(sid, "sleep-hang", std::time::Duration::from_millis(200))
            .await
            .expect_err("永不回应的命令必须超时");
        assert_eq!(err, crate::ssh::EXEC_TIMEOUT_MSG, "第 {} 轮超时文案", round);
        wait_active(&mock, 0).await;
    }

    // 3) 配额(3)远小于上面制造的失败次数:后续业务命令必须持续成功
    for round in 0..6 {
        let (code, out) = ssh
            .exec(sid, "id -u")
            .await
            .unwrap_or_else(|e| panic!("第 {} 条业务命令失败(通道配额已被泄漏打满): {}", round, e));
        assert_eq!((code, out.as_str()), (7, "ok:id -u\n"));
        wait_active(&mock, 0).await;
    }
    assert_eq!(mock.active(), 0, "全部命令结束后不该有残留通道");
    ssh.disconnect(sid).await;
    let _ = std::fs::remove_dir_all(dir);
}

/// 让路与粘性降级:服务端 MaxSessions = 1,常驻探活先占住唯一名额,业务 exec
/// 被拒 → 释放探活通道 + 置 `ping_disabled` → 业务重试一次成功 → 探活循环
/// 不再重开通道。
#[tokio::test]
async fn ailink_business_exec_yields_the_ping_channel_and_stays_degraded() {
    let (port, mock) = start_mock_sshd_opts(MockOpts {
        max_sessions: 1,
        reject_all: false,
        echo: true,
        hang_prefix: None,
        ..Default::default()
    })
    .await;
    let (ssh, dir) = service();
    let app = mock_app();
    let sid = "ailink-quota";
    ssh.connect(app.clone(), host_json(port, "h1"), sid.into())
        .await
        .expect("建连失败");
    // 建连即测:常驻回显通道占掉唯一的名额。
    wait_active(&mock, 1).await;
    let session = ssh.sessions.lock().await.get(sid).cloned().unwrap();
    assert!(
        !session.ping_disabled.load(Ordering::SeqCst),
        "初始不应降级"
    );

    // 换成 120ms 节奏的探活循环:降级后若还去重开通道,下面的 opens 计数会变。
    ssh.stop_latency_probe(sid);
    let loop_handle = SshService::spawn_latency_loop(
        app.clone(),
        sid.to_string(),
        session.clone(),
        std::time::Duration::from_millis(120),
    );

    // 业务命令:第一次被拒(唯一名额被探活占着)→ 让路 → 重试成功。
    let (code, out) = ssh
        .exec(sid, "id -u")
        .await
        .expect("让路后业务命令必须成功");
    assert_eq!((code, out.as_str()), (7, "ok:id -u\n"));
    assert!(
        session.ping_disabled.load(Ordering::SeqCst),
        "撞上通道配额拒绝后必须会话级降级(探活让路)"
    );
    assert!(
        session.ping.lock().await.is_none(),
        "让路必须把常驻回显通道摘下来并显式关闭"
    );
    wait_active(&mock, 0).await;

    // 探活循环必须自己退出,且不再开新通道。
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while !loop_handle.inner().is_finished() {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("降级后探活循环必须退出");
    let opens = mock.opens();
    tokio::time::sleep(std::time::Duration::from_millis(600)).await;
    assert_eq!(opens, mock.opens(), "降级后探活不得再重开通道抢占配额");
    assert_eq!(mock.active(), 0, "探活让路后不该残留通道");

    // 降级是粘性的:按需探测也直接拒绝,不再尝试开通道。
    let err = ssh.probe_latency_and_emit(&app, sid).await.unwrap_err();
    assert!(
        err.contains("已停止延迟探活"),
        "降级后按需探测应直接拒绝,实际: {}",
        err
    );
    assert_eq!(opens, mock.opens(), "按需探测在降级后不得再开通道");

    ssh.disconnect(sid).await;
    let _ = std::fs::remove_dir_all(dir);
}

/// 真策略拒绝(不是配额问题)的诊断回归:服务端始终拒绝 `channel_open_session`
/// → 业务命令只重试一次、不死循环,返回含中文根因与排查建议的错误文本,
/// 且明确带 `AdministrativelyProhibited` 便于检索。
#[tokio::test]
async fn administrative_channel_rejection_reports_actionable_diagnosis() {
    let (port, mock) = start_mock_sshd_opts(MockOpts {
        max_sessions: 0,
        reject_all: true,
        echo: true,
        hang_prefix: None,
        ..Default::default()
    })
    .await;
    let (ssh, dir) = service();
    let app = mock_app();
    let sid = "batch-reject";
    ssh.connect(app.clone(), host_json(port, "h1"), sid.into())
        .await
        .expect("建连失败");

    let err = ssh.exec(sid, "id -u").await.expect_err("通道被拒必须报错");
    assert!(
        err.contains("AdministrativelyProhibited"),
        "错误文本必须带上原因码便于检索,实际: {}",
        err
    );
    assert!(
        err.contains("MaxSessions"),
        "必须点出 MaxSessions 上限: {}",
        err
    );
    assert!(err.contains("sshd"), "必须点出是远端 sshd 拒绝: {}", err);
    assert!(
        err.contains("断开") && err.contains("排查"),
        "必须给出可执行的排查建议,实际: {}",
        err
    );
    assert!(
        !err.contains("权限"),
        "不能被误读成「没有权限执行命令」,实际: {}",
        err
    );
    // 只重试一次(首次 + 让路后重试),绝不进入重试循环。
    assert_eq!(
        mock.opens(),
        2,
        "业务命令只允许在让路后重试一次,实际开了 {} 次",
        mock.opens()
    );

    // AiLink 的常驻探活遇到同样的拒绝:置降级、不重试,循环退出。
    let sid = "ailink-reject";
    ssh.connect(app.clone(), host_json(port, "h1"), sid.into())
        .await
        .expect("建连失败");
    let session = ssh.sessions.lock().await.get(sid).cloned().unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while !session.ping_disabled.load(Ordering::SeqCst) {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("探活通道被拒后必须立即降级");
    let opens = mock.opens();
    tokio::time::sleep(std::time::Duration::from_millis(400)).await;
    assert_eq!(opens, mock.opens(), "探活被拒后不得重试");
    assert_eq!(mock.active(), 0, "被拒的通道不该占用配额");

    ssh.disconnect("batch-reject").await;
    ssh.disconnect(sid).await;
    let _ = std::fs::remove_dir_all(dir);
}

/// `exec` 确认阶段挂起(通道已开、服务端既不回 `CHANNEL_SUCCESS` 也不回数据)
/// 时,deadline 必须生效:超时显式关通道、服务端活跃通道数回落,后续业务命令
/// 还能在 MaxSessions = 1 下成功。
///
/// `russh 0.46` 客户端不在 `channel.exec()` 里等确认(只看读循环),所以这里
/// 断言的正是「确认阶段挂起后超时收口 + 通道显式关闭」这条端到端行为:旧实现
/// 若在读循环超时时不关通道,服务端名额会一直被占着,后面的业务命令直接撞
/// `AdministrativelyProhibited`。
#[tokio::test]
async fn stalled_exec_confirmation_times_out_and_releases_the_channel() {
    let (port, mock) = start_mock_sshd_opts(MockOpts {
        max_sessions: 1,
        stall_exec_prefix: Some("exec-stall"),
        ..Default::default()
    })
    .await;
    let (ssh, dir) = service();
    let app = mock_app();
    let sid = "batch-exec-stall";
    ssh.connect(app.clone(), host_json(port, "h1"), sid.into())
        .await
        .expect("建连失败");

    let started = std::time::Instant::now();
    let err = ssh
        .exec_timeout(sid, "exec-stall", std::time::Duration::from_millis(400))
        .await
        .expect_err("exec 确认阶段挂起必须超时");
    assert_eq!(err, crate::ssh::EXEC_TIMEOUT_MSG);
    assert!(
        started.elapsed() < std::time::Duration::from_secs(3),
        "超时必须收口在 deadline 上,实际耗时 {:?}",
        started.elapsed()
    );
    // 通道已开成功但确认没回来:超时后必须显式关闭,服务端名额回落。
    wait_active(&mock, 0).await;
    // MaxSessions = 1:上一条通道只要没真关掉,这条业务命令立刻撞墙。
    let (code, out) = ssh
        .exec(sid, "id -u")
        .await
        .expect("超时通道释放后业务命令必须成功");
    assert_eq!((code, out.as_str()), (7, "ok:id -u\n"));
    wait_active(&mock, 0).await;
    assert_eq!(mock.active(), 0, "全部命令结束后不该有残留通道");
    ssh.disconnect(sid).await;
    let _ = std::fs::remove_dir_all(dir);
}

/// 真实 sshd 收到 `CHANNEL_CLOSE` 后还要关掉 session 进程,之后才归还
/// `MaxSessions` 名额并回发 `CHANNEL_CLOSE`。让路必须等到那一步,否则唯一
/// 一次业务重试会抢在名额归还之前再次被拒。`exec` 与 `exec_open` 两条业务
/// 路径都要覆盖。
///
/// 判别力:mock 收到 CLOSE 后延迟 60ms 才释放配额并回 CLOSE —— 客户端若不
/// drain 到对端 CLOSE 就重试,重试必然再撞 `AdministrativelyProhibited`。
#[tokio::test]
async fn yielding_waits_for_the_server_close_before_retrying() {
    for use_exec_open in [false, true] {
        let (port, mock) = start_mock_sshd_opts(MockOpts {
            max_sessions: 1,
            echo: true,
            close_delay: Some(std::time::Duration::from_millis(60)),
            ..Default::default()
        })
        .await;
        let (ssh, dir) = service();
        let app = mock_app();
        let sid = "ailink-slow-release";
        ssh.connect(app.clone(), host_json(port, "h1"), sid.into())
            .await
            .expect("建连失败");
        // 建连即测的常驻回显通道先占掉唯一名额。
        wait_active(&mock, 1).await;

        if use_exec_open {
            let mut ch = ssh
                .exec_open(sid, "id -u", None)
                .await
                .expect("让路后 exec_open 必须成功");
            let mut out = String::new();
            let mut code = None;
            while let Some(ev) = ch.next().await {
                match ev {
                    ExecEvent::Data(d) => out.push_str(&String::from_utf8_lossy(&d)),
                    ExecEvent::Exit(c) => code = Some(c),
                    ExecEvent::Signal(_) => {}
                }
            }
            ch.close().await;
            assert_eq!(code, Some(7), "exec_open 应读到退出码");
            assert_eq!(out, "ok:id -u\n");
        } else {
            let (code, out) = ssh
                .exec(sid, "id -u")
                .await
                .expect("让路后业务 exec 必须成功");
            assert_eq!((code, out.as_str()), (7, "ok:id -u\n"));
        }

        let session = ssh.sessions.lock().await.get(sid).cloned().unwrap();
        assert!(
            session.ping_disabled.load(Ordering::SeqCst),
            "撞上配额拒绝后必须会话级降级(用例:exec_open={})",
            use_exec_open
        );
        assert!(
            session.ping.lock().await.is_none(),
            "让路必须把常驻回显通道摘下来并显式关闭"
        );
        ssh.disconnect(sid).await;
        let _ = std::fs::remove_dir_all(dir);
    }
}
