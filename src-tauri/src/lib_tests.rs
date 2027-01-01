#[cfg(test)]
mod front_tests {
    use crate::{FrontStep, FRONT_STEPS};

    /// 「前置全部窗口」的核心不是聚焦,而是先把最小化到 Dock 的窗口还原:
    /// tao 的 set_focus 对仍最小化的窗口直接返回(不 orderFront、不激活应用),
    /// 所以顺序一旦被改成 focus-first,功能就静默退化成「没反应」。
    #[test]
    fn bring_all_to_front_unminimizes_and_shows_before_focus() {
        assert_eq!(
            FRONT_STEPS,
            [FrontStep::Unminimize, FrontStep::Show, FrontStep::Focus]
        );
    }
}

#[cfg(test)]
mod close_tests {
    use crate::{active_transfer_count, should_block_close};
    use serde_json::json;

    #[test]
    fn close_is_blocked_by_sessions_or_transfers_until_forced() {
        assert!(!should_block_close(false, 0, Some(0)), "空闲时直接关闭");
        assert!(
            should_block_close(false, 0, Some(2)),
            "有已建立的会话要确认"
        );
        assert!(
            should_block_close(false, 1, Some(0)),
            "有进行中的传输要确认"
        );
        assert!(
            should_block_close(false, 0, None),
            "会话表读不到时按有会话处理"
        );
        assert!(!should_block_close(true, 3, Some(4)), "确认退出后放行");
        assert!(!should_block_close(true, 0, None));
    }

    #[test]
    fn only_unfinished_transfers_count() {
        let list = vec![
            json!({ "stage": "running" }),
            json!({ "stage": "queued" }),
            json!({ "stage": "done" }),
            json!({ "stage": "failed" }),
            json!({ "stage": "cancelled" }),
            json!({ "stage": "interrupted" }),
            json!({ "stage": "partial" }),
            json!({ "stage": "done-partial" }),
        ];
        assert_eq!(active_transfer_count(&list), 2);
    }
}

#[cfg(test)]
mod test_mode_gating_tests {
    use crate::config::Store;
    use crate::state::AppState;
    use crate::{e2e_page_load_script, record_test_result};
    use std::collections::HashMap;
    use std::sync::atomic::AtomicBool;
    use std::sync::{Arc, Mutex};

    fn state_with_test_mode(test_mode: bool) -> (AppState, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("nb-gate-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = Arc::new(Store::load_plain(dir.clone()));
        let remote_targets = crate::ssh::RemoteTargets::default();
        let ssh = Arc::new(crate::ssh::SshService::new(
            store.clone(),
            remote_targets.clone(),
        ));
        let state = AppState {
            store: store.clone(),
            ssh: ssh.clone(),
            rdp: crate::rdp::RdpService::new(store.clone(), ssh.clone()),
            vnc: crate::vnc::VncService::new(store.clone(), ssh.clone()),
            forwards: crate::forward::ForwardService::new(remote_targets),
            transfers: Arc::new(crate::transfer::TransferManager::new(
                ssh.clone(),
                dir.join("ledger"),
            )),
            transfer_aborts: Arc::new(Mutex::new(HashMap::new())),
            force_exit: AtomicBool::new(false),
            monitors: Mutex::new(HashMap::new()),
            logs: Mutex::new(HashMap::new()),
            log_hosts: Mutex::new(HashMap::new()),
            ai_aborts: Arc::new(Mutex::new(HashMap::new())),
            batch_aborts: Arc::new(Mutex::new(HashMap::new())),
            test_results: Arc::new(Mutex::new(HashMap::new())),
            test_mode,
            ai_threads: Arc::new(crate::ai_threads::AiThreads::load(dir.join("threads"))),
            updater: Default::default(),
        };
        (state, dir)
    }

    #[test]
    fn nebula_test_result_is_rejected_outside_test_mode() {
        let (prod, dir_prod) = state_with_test_mode(false);
        let err = record_test_result(&prod, "e1".into(), "ok".into())
            .expect_err("非测试模式必须拒绝 nebula_test_result");
        assert_eq!(err, "仅测试模式可用");
        assert!(
            prod.test_results.lock().unwrap().is_empty(),
            "被拒绝后不得写入 test_results"
        );
        std::fs::remove_dir_all(&dir_prod).ok();

        let (test, dir_test) = state_with_test_mode(true);
        record_test_result(&test, "e2".into(), "42".into()).expect("测试模式应放行");
        assert_eq!(
            test.test_results
                .lock()
                .unwrap()
                .get("e2")
                .map(String::as_str),
            Some("42")
        );
        std::fs::remove_dir_all(&dir_test).ok();
    }

    #[test]
    fn e2e_page_load_injection_requires_test_mode() {
        assert!(
            e2e_page_load_script(false).is_none(),
            "非测试模式不得注入 window.__NB_E2E__"
        );
        let script = e2e_page_load_script(true).expect("测试模式应返回注入脚本");
        assert!(script.contains("window.__NB_E2E__ = true"));
        assert!(script.contains("nebula:e2e-enable"));
    }
}

#[cfg(test)]
mod monitor_payload_tests {
    use crate::monitor::runner::build_metrics_payload;
    use serde_json::json;

    #[test]
    fn metrics_payload_tags_session_and_connection_epochs_when_present() {
        let supported = json!({
            "supported": true,
            "os": "linux",
            "cpuPct": 12.5,
            "memPct": 45.0,
            "memUsedMB": 2048,
            "memTotalMB": 4096,
            "rxBps": 1024.0,
            "txBps": 512.0,
            "diskPct": 50.0,
            "diskUsedGB": 50.0,
            "diskTotalGB": 100.0,
            "diskReadBps": 0.0,
            "diskWriteBps": 0.0,
            "drives": [],
        });
        let tagged = build_metrics_payload("s1", &supported, Some(23), Some(101), Some(3));
        assert_eq!(tagged["sessionId"], json!("s1"));
        assert_eq!(tagged["supported"], json!(true));
        assert_eq!(tagged["epoch"], json!(101));
        assert_eq!(tagged["connectionEpoch"], json!(3));
        assert_eq!(tagged["latencyMs"], json!(23));

        let unsupported = json!({ "supported": false });
        let tagged_unsup = build_metrics_payload("s1", &unsupported, Some(40), Some(102), Some(5));
        assert_eq!(tagged_unsup["supported"], json!(false));
        assert_eq!(tagged_unsup["epoch"], json!(102));
        assert_eq!(tagged_unsup["connectionEpoch"], json!(5));
        assert_eq!(tagged_unsup["latencyMs"], json!(40));

        let untagged = build_metrics_payload("s1", &supported, None, None, None);
        assert!(untagged.get("epoch").is_none());
        assert!(untagged.get("connectionEpoch").is_none());
    }

    #[test]
    fn monitor_schedule_scales_by_focus_drawer_and_os() {
        use crate::monitor::runner::monitor_schedule_for;
        use crate::ssh::MonitorFocus;
        use std::time::Duration;

        // 未收到前端焦点同步前保持默认 3s 活动语义（兼容纯后端测试与旧前端）
        let unconfigured = MonitorFocus::default();
        assert_eq!(
            monitor_schedule_for(&unconfigured, "s1", false, None),
            (Duration::from_secs(3), Duration::from_secs(6))
        );
        // Windows 活动会话放宽至 12s / 10s 超时，避免每 3s 冷启 PowerShell
        assert_eq!(
            monitor_schedule_for(&unconfigured, "s1", true, None),
            (Duration::from_secs(12), Duration::from_secs(10))
        );

        // 抽屉关闭：活动会话 3s，后台会话降频至 30s（10x 节省）
        let hidden = MonitorFocus {
            active_session_id: Some("s1".into()),
            drawer_open: false,
            configured: true,
        };
        assert_eq!(
            monitor_schedule_for(&hidden, "s1", false, None),
            (Duration::from_secs(3), Duration::from_secs(6))
        );
        assert_eq!(
            monitor_schedule_for(&hidden, "s2", false, None),
            (Duration::from_secs(30), Duration::from_secs(6))
        );
        // 回滚开关 NEBULA_MONITOR_BG_INTERVAL_SECS=3 可一键回退
        assert_eq!(
            monitor_schedule_for(&hidden, "s2", false, Some(3)),
            (Duration::from_secs(3), Duration::from_secs(6))
        );

        // 抽屉展开：后台 POSIX 10s / Windows 15s
        let open = MonitorFocus {
            active_session_id: Some("s1".into()),
            drawer_open: true,
            configured: true,
        };
        assert_eq!(
            monitor_schedule_for(&open, "s2", false, None),
            (Duration::from_secs(10), Duration::from_secs(6))
        );
        assert_eq!(
            monitor_schedule_for(&open, "s2", true, None),
            (Duration::from_secs(15), Duration::from_secs(10))
        );
    }

    #[test]
    fn scale_monitor_probe_timeout_adapts_to_high_rtt_and_failures() {
        use crate::monitor::runner::scale_monitor_probe_timeout;
        use std::time::Duration;

        let posix_base = Duration::from_secs(6);
        let win_base = Duration::from_secs(10);

        // 低 RTT 保持基线 6s
        assert_eq!(
            scale_monitor_probe_timeout(posix_base, Some(50), 0, false),
            Duration::from_secs(6)
        );
        // ~549ms RTT 放宽至 549 * 8 + 4000 = 8392ms
        assert_eq!(
            scale_monitor_probe_timeout(posix_base, Some(549), 0, false),
            Duration::from_millis(8_392)
        );
        // 1200ms RTT -> 13.6s，未超 POSIX 15s 上限
        assert_eq!(
            scale_monitor_probe_timeout(posix_base, Some(1_200), 0, false),
            Duration::from_millis(13_600)
        );
        // 失败重试额外 +3s 且封顶于 POSIX 15s / Windows 18s
        assert_eq!(
            scale_monitor_probe_timeout(posix_base, Some(1_200), 1, false),
            Duration::from_secs(15)
        );
        assert_eq!(
            scale_monitor_probe_timeout(win_base, Some(1_500), 2, true),
            Duration::from_secs(18)
        );
        // 无 RTT 样本时失败重试也放宽 +3s
        assert_eq!(
            scale_monitor_probe_timeout(posix_base, None, 1, false),
            Duration::from_secs(9)
        );
    }

    #[test]
    fn monitor_latency_tracker_tolerates_one_miss_and_clears_on_two_or_disabled() {
        use crate::monitor::runner::MonitorLatencyTracker;
        use crate::ssh::SshService;

        let mut tracker = MonitorLatencyTracker::default();
        assert_eq!(tracker.update(Ok(549)), Some(549));
        assert_eq!(tracker.last_rtt_ms(), Some(549));

        // 偶发 1 次失败宽容沿用上次 RTT
        assert_eq!(tracker.update(Err("timeout".into())), Some(549));
        assert_eq!(tracker.last_rtt_ms(), Some(549));

        // 连续第 2 次失败必须清零，不再永久卡在 549ms
        assert_eq!(tracker.update(Err("timeout".into())), None);
        assert_eq!(tracker.last_rtt_ms(), None);

        // 恢复成功后重新记录，并重置 miss_streak
        assert_eq!(tracker.update(Ok(120)), Some(120));
        assert_eq!(tracker.update(Err("transient".into())), Some(120));
        assert_eq!(tracker.update(Ok(115)), Some(115));

        // ping_disabled 立即清空，不等待第 2 次失败
        assert_eq!(
            tracker.update(Err(SshService::PING_DISABLED_MSG.into())),
            None
        );
        assert_eq!(tracker.last_rtt_ms(), None);
    }

    #[test]
    fn monitor_backoff_and_interval_sec_unbounded_above_120s() {
        use crate::monitor::runner::{compute_monitor_interval_sec, monitor_exec_backoff};
        use std::time::Duration;

        assert_eq!(monitor_exec_backoff(0), Duration::ZERO);
        assert_eq!(monitor_exec_backoff(1), Duration::from_secs(3));
        assert_eq!(monitor_exec_backoff(2), Duration::from_secs(6));
        assert_eq!(monitor_exec_backoff(3), Duration::from_secs(12));
        assert_eq!(monitor_exec_backoff(4), Duration::from_secs(24));
        assert_eq!(monitor_exec_backoff(5), Duration::from_secs(30));
        assert_eq!(monitor_exec_backoff(9), Duration::from_secs(30));

        // 首次采样无 last_sample_at 退回 3.0s；极短时间保底 0.5s
        assert_eq!(compute_monitor_interval_sec(None), 3.0);
        assert_eq!(
            compute_monitor_interval_sec(Some(Duration::from_millis(100))),
            0.5
        );
        // 超过 120s（如长退避恢复或 300s 后台周期）必须如实保留，绝不截断为 120s
        assert_eq!(
            compute_monitor_interval_sec(Some(Duration::from_secs(300))),
            300.0
        );
    }

    #[test]
    fn windows_fallback_classification_and_counter_advance_guard() {
        use crate::monitor::runner::{
            classify_windows_fallback, is_windows_probe_transient_failure,
            should_advance_monitor_counters, MonitorFallbackAction,
        };

        // Windows PowerShell 超时/失败始终是瞬时故障，绝不误判为 ConfirmedUnsupported
        assert_eq!(
            classify_windows_fallback(Err(()), 0),
            MonitorFallbackAction::TransientFailure
        );
        assert_eq!(
            classify_windows_fallback(Err(()), 5),
            MonitorFallbackAction::TransientFailure
        );
        // POSIX 主机无 powershell（127/126）或退出码 0 明确不支持：立落 ConfirmedUnsupported，不无限重试
        let unsup = json!({ "supported": false });
        assert_eq!(
            classify_windows_fallback(Ok((127, &unsup)), 0),
            MonitorFallbackAction::ConfirmedUnsupported
        );
        assert_eq!(
            classify_windows_fallback(Ok((126, &unsup)), 0),
            MonitorFallbackAction::ConfirmedUnsupported
        );
        assert_eq!(
            classify_windows_fallback(Ok((0, &unsup)), 0),
            MonitorFallbackAction::ConfirmedUnsupported
        );
        // 其余非零退出码在初次探测阶段按有界次数（< 2）视为瞬时故障，持续失败后落入不支持
        assert_eq!(
            classify_windows_fallback(Ok((1, &unsup)), 0),
            MonitorFallbackAction::TransientFailure
        );
        assert_eq!(
            classify_windows_fallback(Ok((1, &unsup)), 1),
            MonitorFallbackAction::TransientFailure
        );
        assert_eq!(
            classify_windows_fallback(Ok((1, &unsup)), 2),
            MonitorFallbackAction::ConfirmedUnsupported
        );
        // 远端正常返回受支持的 Windows 指标
        let win_ok = json!({ "supported": true, "raw": { "rx": 100, "tx": null } });
        assert_eq!(
            classify_windows_fallback(Ok((0, &win_ok)), 0),
            MonitorFallbackAction::SwitchToWindows
        );

        // 已切到 Windows 探针后的常规轮询：非零退出码且未解析出指标必须视为瞬时故障重试
        assert!(is_windows_probe_transient_failure(true, 1, &unsup));
        assert!(is_windows_probe_transient_failure(true, 127, &unsup));
        assert!(!is_windows_probe_transient_failure(true, 0, &unsup));
        assert!(!is_windows_probe_transient_failure(true, 1, &win_ok));
        assert!(!is_windows_probe_transient_failure(false, 1, &unsup));

        // 仅在 supported=true 且 raw 至少含一个数值计数器时才允许推进 last_sample_at / prev
        assert!(should_advance_monitor_counters(&win_ok));
        assert!(!should_advance_monitor_counters(&unsup));
        assert!(!should_advance_monitor_counters(
            &json!({ "supported": true })
        ));
        assert!(!should_advance_monitor_counters(
            &json!({ "supported": true, "raw": null })
        ));
        // Windows 仅解析出内存但网卡/磁盘计数器全为 null：绝不覆写 prev 或推进 last_sample_at
        let win_mem_only_null_counters = json!({
            "supported": true,
            "os": "windows",
            "memPct": 45.0,
            "raw": {
                "rx": null,
                "tx": null,
                "diskRBytes": null,
                "diskWBytes": null
            }
        });
        assert!(!should_advance_monitor_counters(
            &win_mem_only_null_counters
        ));
    }

    #[test]
    fn windows_fallback_exhausted_stays_sticky_after_confirmed_unsupported() {
        use crate::monitor::runner::{MonitorFallbackAction, MonitorFallbackState};

        let unsup = json!({ "supported": false });
        let win_ok = json!({ "supported": true, "raw": { "rx": 100 } });

        // 1) POSIX 无 PowerShell（exit 127 / 126）：立即落 ConfirmedUnsupported 且粘性置 win_fallback_exhausted=true
        let mut st_posix = MonitorFallbackState::default();
        assert!(st_posix.should_try_windows_fallback(&unsup));
        assert_eq!(
            st_posix.record_fallback_result(Ok((127, &unsup)), 0),
            MonitorFallbackAction::ConfirmedUnsupported
        );
        assert!(st_posix.win_fallback_exhausted);
        assert!(!st_posix.use_win_probe);
        // 后续轮询即使 exec_fail_streak 重置为 0，也绝不再重跑 WIN_PROBE
        assert!(!st_posix.should_try_windows_fallback(&unsup));

        // 2) 持续非零退出码（exit 1）：前 2 次允许重试，第 3 次落入 ConfirmedUnsupported 并粘性锁死
        let mut st_retry = MonitorFallbackState::default();
        assert!(st_retry.should_try_windows_fallback(&unsup));
        assert_eq!(
            st_retry.record_fallback_result(Ok((1, &unsup)), 0),
            MonitorFallbackAction::TransientFailure
        );
        assert!(!st_retry.win_fallback_exhausted);
        assert!(st_retry.should_try_windows_fallback(&unsup));
        assert_eq!(
            st_retry.record_fallback_result(Ok((1, &unsup)), 1),
            MonitorFallbackAction::TransientFailure
        );
        assert!(!st_retry.win_fallback_exhausted);
        assert!(st_retry.should_try_windows_fallback(&unsup));
        assert_eq!(
            st_retry.record_fallback_result(Ok((1, &unsup)), 2),
            MonitorFallbackAction::ConfirmedUnsupported
        );
        assert!(st_retry.win_fallback_exhausted);
        assert!(!st_retry.should_try_windows_fallback(&unsup));

        // 3) 成功切 Windows：use_win_probe=true，后续直接走主路径不再进 fallback
        let mut st_win = MonitorFallbackState::default();
        assert_eq!(
            st_win.record_fallback_result(Ok((0, &win_ok)), 0),
            MonitorFallbackAction::SwitchToWindows
        );
        assert!(st_win.use_win_probe);
        assert!(!st_win.win_fallback_exhausted);
        assert!(!st_win.should_try_windows_fallback(&unsup));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn disconnect_desktop_sessions_bounded_enforces_timeout_on_single_worker_blocking_disconnect(
    ) {
        use std::sync::{Arc, Mutex};
        use std::time::{Duration, Instant};

        // 即使在单 worker Tokio 运行时上，RDP 断开在 poll 内阻塞等待同步互斥锁，
        // 也不得阻塞超时定时器或拖死 VNC 断开
        let held_lock = Arc::new(Mutex::new(()));
        let guard = held_lock.lock().unwrap();
        let lock_for_rdp = held_lock.clone();

        let start = Instant::now();
        let (rdp_ok, vnc_ok) = crate::disconnect_desktop_sessions_bounded(
            async move {
                let _g = lock_for_rdp.lock().unwrap();
            },
            async {},
            Duration::from_millis(60),
        )
        .await;
        drop(guard);
        assert_eq!((rdp_ok, vnc_ok), (false, true));
        assert!(
            start.elapsed() < Duration::from_millis(400),
            "单 worker 运行时下同步锁阻塞也必须在 60ms 超时附近返回，实际耗时 {:?}",
            start.elapsed()
        );

        let (rdp_ok2, vnc_ok2) = crate::disconnect_desktop_sessions_bounded(
            async {},
            async {},
            Duration::from_millis(200),
        )
        .await;
        assert_eq!((rdp_ok2, vnc_ok2), (true, true));
    }
}
