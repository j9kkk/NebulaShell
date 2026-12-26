use super::*;

#[test]
fn installer_detection_covers_every_shipped_form() {
    assert_eq!(detect_installer("windows", false), Installer::WindowsNsis);
    assert_eq!(detect_installer("linux", true), Installer::LinuxAppImage);
    assert_eq!(detect_installer("linux", false), Installer::LinuxPkg);
    assert_eq!(detect_installer("macos", false), Installer::MacosApp);
    assert_eq!(detect_installer("freebsd", false), Installer::Unknown);
    // 平台名与 installer id 一一对应,前端按字符串分支
    assert_eq!(Installer::WindowsNsis.id(), "windows-nsis");
    assert_eq!(Installer::LinuxAppImage.id(), "linux-appimage");
    assert_eq!(Installer::LinuxPkg.id(), "linux-pkg");
    assert_eq!(Installer::MacosApp.id(), "macos-app");
    assert_eq!(Installer::Unknown.id(), "unknown");
}

#[test]
fn hot_update_support_is_conservative_on_first_release() {
    assert!(Installer::WindowsNsis.hot_update_supported());
    assert!(Installer::LinuxAppImage.hot_update_supported());
    // 包管理器持有的安装包不能应用内替换
    assert!(!Installer::LinuxPkg.hot_update_supported());
    // macOS 首发保守:常量关闭,真机验证后可一行放开
    assert!(!MACOS_HOT_UPDATE_ENABLED);
    assert!(!Installer::MacosApp.hot_update_supported());
    assert!(!Installer::Unknown.hot_update_supported());
}

#[test]
fn pubkey_must_be_non_empty_to_enable_updater() {
    assert_eq!(
        pubkey_from_plugin_value(None),
        None,
        "主配置没有 plugins.updater"
    );
    assert_eq!(pubkey_from_plugin_value(Some(&json!({}))), None);
    assert_eq!(
        pubkey_from_plugin_value(Some(&json!({ "pubkey": "" }))),
        None,
        "发布配置的占位空串不能启用"
    );
    assert_eq!(
        pubkey_from_plugin_value(Some(&json!({ "pubkey": "   " }))),
        None,
        "纯空白视作未配置"
    );
    assert_eq!(
        pubkey_from_plugin_value(Some(&json!({ "pubkey": " RWQ...abc " }))),
        Some("RWQ...abc".to_string())
    );
}

#[test]
fn session_guard_reuses_the_close_confirmation_rule() {
    // 与关窗完全同一套语义:force 放行;有会话/传输拦截;空闲放行
    assert_eq!(session_guard(false, 0, 0), None);
    assert_eq!(
        session_guard(false, 0, 2),
        Some(Blocked {
            sessions: 2,
            transfers: 0
        })
    );
    assert_eq!(
        session_guard(false, 3, 0),
        Some(Blocked {
            sessions: 0,
            transfers: 3
        })
    );
    assert_eq!(session_guard(true, 3, 2), None, "用户确认后放行");
    // 逐格对齐 lib.rs 的判定函数,防止两处规则漂移
    for force in [false, true] {
        for transfers in [0usize, 1, 4] {
            for sessions in [0usize, 1, 3] {
                assert_eq!(
                    session_guard(force, transfers, sessions).is_some(),
                    crate::should_block_close(force, transfers, Some(sessions)),
                    "force={force} transfers={transfers} sessions={sessions}"
                );
            }
        }
    }
}

#[test]
fn blocked_payload_matches_frontend_contract() {
    let value = Blocked {
        sessions: 2,
        transfers: 1,
    }
    .to_json();
    assert_eq!(value["blocked"], json!(true));
    assert_eq!(value["sessions"], json!(2));
    assert_eq!(value["transfers"], json!(1));
}

#[tokio::test]
async fn live_counts_and_cleanup_cover_active_vnc_sessions() {
    let dir = std::env::temp_dir().join(format!("nb-updater-vnc-{}", uuid::Uuid::new_v4()));
    let state = crate::state::AppState::for_test(dir.clone());
    assert_eq!(live_counts(&state).await, (0, 0), "空闲时无会话/传输");

    let mut rx = state.vnc.install_test_session("vnc-guard").await;
    assert_eq!(state.vnc.active_sessions(), 1);
    let (sessions, transfers) = live_counts(&state).await;
    assert_eq!(
        (sessions, transfers),
        (1, 0),
        "活跃 VNC 会话必须计入升级/退出守卫的会话数"
    );
    assert!(
        session_guard(false, transfers, sessions).is_some(),
        "存在活跃 VNC 会话时升级重启必须先拦一道确认"
    );

    cleanup_before_exit(&state).await;
    assert!(
        matches!(rx.try_recv(), Ok(crate::vnc::VncCommand::Disconnect)),
        "退出清理必须向 VNC 会话发出断开指令"
    );
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn release_tag_url_matches_the_contract() {
    // 契约:update.releaseUrl = .../releases/tag/v<X.Y.Z>(不能是 /latest/tag/...)
    assert_eq!(
        release_tag_url("0.12.3"),
        "https://github.com/j9kkk/NebulaShell/releases/tag/v0.12.3"
    );
    // 清单里带 v 前缀时不能拼出 /tag/vv0.12.3
    assert_eq!(
        release_tag_url("v0.12.3"),
        "https://github.com/j9kkk/NebulaShell/releases/tag/v0.12.3"
    );
    assert_eq!(
        release_tag_url("  0.12.3  "),
        "https://github.com/j9kkk/NebulaShell/releases/tag/v0.12.3"
    );
    // 状态快照里的降级入口仍是 /latest
    assert_eq!(
        RELEASE_LATEST_URL,
        "https://github.com/j9kkk/NebulaShell/releases/latest"
    );
}

#[test]
fn check_never_overwrites_an_in_flight_download() {
    let updater = UpdaterState::default();
    // 空闲时可占位,并进入 checking
    assert!(updater.begin_check_if_idle());
    assert_eq!(updater.with(|inner| inner.phase), Phase::Checking);
    // 检查中重入必须被拒,状态保持 checking
    assert!(!updater.begin_check_if_idle());
    assert_eq!(updater.with(|inner| inner.phase), Phase::Checking);

    for busy in [Phase::Downloading, Phase::Installing] {
        updater.with(|inner| inner.phase = busy);
        assert!(
            !updater.begin_check_if_idle(),
            "{busy:?} 期间不得重入 check"
        );
        assert_eq!(
            updater.with(|inner| inner.phase),
            busy,
            "进行中的 {busy:?} 不能被 check 覆写成 checking"
        );
    }

    // 终态(以及 idle)之后允许重新检查
    for settled in [
        Phase::Idle,
        Phase::Available,
        Phase::UpToDate,
        Phase::Ready,
        Phase::Error,
    ] {
        updater.with(|inner| inner.phase = settled);
        assert!(updater.begin_check_if_idle(), "{settled:?} 之后应允许检查");
        assert_eq!(updater.with(|inner| inner.phase), Phase::Checking);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn set_skipped_version_reports_disk_error_and_preserves_concurrent_settings() {
    let dir = std::env::temp_dir().join(format!("nb-updater-skip-{}", uuid::Uuid::new_v4()));
    let store = std::sync::Arc::new(crate::config::Store::load_plain(dir.clone()));

    // 1. 不可写目录：set_skipped_version 必须返回 Err 且不污染内存
    std::fs::remove_dir_all(&dir).unwrap();
    std::fs::write(&dir, b"blocker").unwrap();
    let err = set_skipped_version(&store, Some("9.9.9"))
        .expect_err("写盘失败时 updater:skip / set_skipped_version 不得静默成功");
    assert!(!err.is_empty());
    assert_eq!(
        skipped_version(&store),
        None,
        "写盘失败后内存不得残留未落盘的 skippedUpdateVersion"
    );

    // 2. 恢复目录后：与 save_settings 并发交错，两侧更新都必须完整落盘
    std::fs::remove_file(&dir).unwrap();
    std::fs::create_dir_all(&dir).unwrap();

    let mut tasks = Vec::new();
    for sz in 11..=18 {
        let s = store.clone();
        tasks.push(tokio::task::spawn_blocking(move || {
            s.save_settings(&json!({ "terminal": { "fontSize": sz } }))
                .unwrap();
        }));
    }
    {
        let s = store.clone();
        tasks.push(tokio::task::spawn_blocking(move || {
            set_skipped_version(&s, Some("2.3.4")).unwrap();
        }));
    }
    for t in tasks {
        t.await.expect("并发任务不应 panic");
    }

    assert_eq!(skipped_version(&store).as_deref(), Some("2.3.4"));
    let reloaded = crate::config::Store::load_plain(dir.clone());
    assert_eq!(
        skipped_version(&reloaded).as_deref(),
        Some("2.3.4"),
        "与 save_settings 并发后 skippedUpdateVersion 不得丢失"
    );
    let _ = std::fs::remove_dir_all(&dir);
}
