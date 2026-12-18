// 静态缺口 1b:SFTP 协商闸门登记必须按代次终态回收。
//
// 泄漏机理:旧实现只在 `Arc::strong_count(闸门) == 1` 时删除登记。回收那一刻
// 正有人在协商/排队是常态(AI 每轮重连都是新 SID,连接预热与首次列目录并发),
// 条件永远不成立 → 登记随 SID 无界积累;而「等最后一个持有者」也永远等不到
// 回收动作的第二次机会。
use super::*;

/// 断开时仍有人持有该代次的协商闸门:登记照样必须被移除。
#[tokio::test]
async fn sftp_negotiation_lock_registration_is_reclaimed_per_generation() {
    let (port, mock) = start_mock_sshd().await;
    let (ssh, dir) = service();
    let app = mock_app();
    let sid = "term-lock-epoch";
    ssh.connect(app.clone(), host_json(port, "h1"), sid.into())
        .await
        .unwrap();
    mock.wait_shell(1, 3000).await;
    let session = ssh.sessions.lock().await.get(sid).cloned().unwrap();
    // 有人正在协商:持有本代闸门的 Arc(模拟 in-flight 的 open_sftp)
    let held = ssh.hold_open_lock_for_test(sid, session.epoch);
    assert_eq!(ssh.open_lock_registrations(), 1, "协商登记应已建立");
    ssh.disconnect(sid).await;
    mock.wait_clients(0, 3000).await;
    assert_eq!(
        ssh.open_lock_registrations(),
        0,
        "回收不得依赖『最后一个持有者』:断开时登记必须清掉"
    );
    drop(held);
    assert_eq!(ssh.open_lock_registrations(), 0);
    let _ = std::fs::remove_dir_all(dir);
}
