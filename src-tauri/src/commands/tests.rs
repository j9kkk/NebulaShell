//! 原 `commands.rs` 内联单元的迁移：信封/剪贴板/外链/批量导出/取消注册/录制护栏契约。
use super::app::{clipboard_body, is_allowed_external_url};
use super::logs::{
    already_recording_message, cast_busy_reason, duplicate_start_reason, log_state_body,
    resolve_start_format, settings_log_format, CAST_RECORDING_BUSY,
};
use super::remote_desktop::build_frame_channel;
use super::sftp::register_transfer_abort;
use super::ssh::{
    batch_output_result, batch_output_result_with_limit, batch_per_host_output_limit,
    batch_progress_summary, batch_test_export_path, export_batch_results, load_target_host,
    run_batch_pool, snapshot_batch_targets, wait_for_cancel, BATCH_PROGRESS_PREVIEW_CHARS,
    BATCH_TOTAL_OUTPUT_BUDGET_BYTES,
};
use super::*;
use crate::session_log::LogEntry;
use crate::state::ConnectionLifecycle;
use serde_json::json;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

// ---- 终端粘贴:原生剪贴板读取通道的返回体契约 ----

#[test]
fn clipboard_body_separates_platform_support_from_clipboard_content() {
    // 有原生通道 + 有文本
    assert_eq!(
        clipboard_body(true, Some("pwd\n")),
        json!({ "supported": true, "text": "pwd\n" })
    );
    // 有原生通道但剪贴板里没有文本:仍然是 supported,前端不得据此降级到
    // navigator.clipboard.readText()(那条路才会弹系统「Paste」气泡)
    assert_eq!(
        clipboard_body(true, None),
        json!({ "supported": true, "text": null })
    );
    // 没有原生通道:前端降级到浏览器剪贴板
    assert_eq!(
        clipboard_body(false, None),
        json!({ "supported": false, "text": null })
    );
}

// 原生读取只在 macOS 提供;其余平台由前端 navigator.clipboard 兜底。
// 只断言非 macOS 的缺省行为:macOS 上有没有文本取决于用户剪贴板内容(可能为空或非文本),
// 那种断言会在真机上随机红。
#[cfg(not(target_os = "macos"))]
#[test]
fn clipboard_native_read_is_absent_off_macos() {
    assert!(
        crate::win32::read_clipboard_text().is_none(),
        "非 macOS 平台不得声称有原生剪贴板通道"
    );
}

#[test]
fn external_url_allowlist_accepts_any_http_site_and_rejects_other_schemes() {
    // 终端/AI 里的链接是任意站点,不能按域名收敛
    assert!(is_allowed_external_url(
        "https://platform.deepseek.com/api_keys"
    ));
    assert!(is_allowed_external_url(
        "http://example.invalid/path?a=1&b=2"
    ));
    assert!(is_allowed_external_url(
        "https://console.cloud.tencent.com/cam/capi"
    ));
    // 非 http(s) 一律拒绝:会让系统交给别的处理程序或就地执行
    for bad in [
        "file:///etc/passwd",
        "javascript:alert(1)",
        "data:text/html,<script>alert(1)</script>",
        "vbscript:msgbox(1)",
        "not a url",
        "",
        " https://example.invalid/",
        "https://",
        "https://example.invalid/\n",
    ] {
        assert!(!is_allowed_external_url(bad), "应拒绝: {bad:?}");
    }
}

struct BatchExportTempDir(std::path::PathBuf);

impl BatchExportTempDir {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("nebula-batch-export-{}", uid()));
        std::fs::create_dir(&path).unwrap();
        Self(path)
    }
}

impl Drop for BatchExportTempDir {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).ok();
    }
}

#[tokio::test]
async fn batch_export_uses_safe_test_filename_and_preserves_retained_json() {
    let directory = BatchExportTempDir::new();
    let unselected = directory.0.join("unselected.json");
    std::fs::write(&unselected, "do not overwrite").unwrap();
    let snapshot = serde_json::to_string_pretty(&json!([{
        "hostId": "a", "output": format!("中🙂\n{}", "x".repeat(5000)),
        "truncated": true, "originalBytes": 2_000_000,
        "retainedChars": 5003, "outputLimitBytes": 1_048_576,
        "detail": "[输出已截断]", "code": 2, "error": "failed"
    }]))
    .unwrap();
    let payload = json!({
        "json": snapshot, "path": unselected, "defaultName": "../unselected.json"
    });
    let result = export_batch_results(&payload, |name| {
        assert!(name.starts_with("NebulaShell-batch-20"));
        assert!(name.ends_with(".json"));
        assert!(name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.'));
        std::future::ready(batch_test_export_path(
            Some(directory.0.clone().into_os_string()),
            &name,
        ))
    })
    .await
    .unwrap();
    let path = std::path::PathBuf::from(result["path"].as_str().unwrap());
    assert_eq!(path.parent(), Some(directory.0.as_path()));
    assert_eq!(result["count"], 1);
    assert_eq!(std::fs::read_to_string(path).unwrap(), snapshot);
    assert_eq!(
        std::fs::read_to_string(unselected).unwrap(),
        "do not overwrite"
    );
}

#[tokio::test]
async fn batch_export_cancellation_is_null_and_writes_nothing() {
    let directory = BatchExportTempDir::new();
    let result = export_batch_results(&json!({ "json": "[]" }), |_| async { None })
        .await
        .unwrap();
    assert!(result.is_null());
    assert_eq!(std::fs::read_dir(&directory.0).unwrap().count(), 0);
    assert!(batch_test_export_path(None, "NebulaShell-batch.json").is_none());
    assert!(batch_test_export_path(Some("".into()), "NebulaShell-batch.json").is_none());
}

#[tokio::test]
async fn batch_export_write_failure_is_reported() {
    let directory = BatchExportTempDir::new();
    let error = export_batch_results(&json!({ "json": "[]" }), |_| async {
        // A directory cannot be overwritten with JSON; only temporary paths are touched.
        Some(directory.0.clone())
    })
    .await
    .unwrap_err();
    assert!(error.contains("写入批量结果失败"));
    assert_eq!(std::fs::read_dir(&directory.0).unwrap().count(), 0);
}

#[tokio::test]
async fn batch_export_invalid_snapshot_never_opens_picker() {
    for payload in [
        json!({}),
        json!({ "json": "not JSON" }),
        json!({ "json": "{}" }),
        json!({ "json": "[1]" }),
    ] {
        let result = export_batch_results(&payload, |_| async {
            panic!("invalid results must not open the picker")
        })
        .await;
        assert!(result.is_err());
    }
}

#[test]
fn batch_metadata_distinguishes_retained_characters_from_total_bytes() {
    let result = batch_output_result(0, "中🙂".into(), true, 2_000_000);
    assert_eq!(result["retainedChars"], 2);
    assert_eq!(result["originalBytes"], 2_000_000);
    assert_eq!(result["outputLimitBytes"], 1_048_576);
    assert_eq!(result["truncated"], true);
    assert!(result.get("originalChars").is_none());
}

#[test]
fn duplicate_request_ids_do_not_replace_original_abort_flag() {
    let registry = Arc::new(Mutex::new(HashMap::new()));
    let first = RequestRegistration::new(registry.clone(), "same".into(), "duplicate").unwrap();
    assert!(RequestRegistration::new(registry.clone(), "same".into(), "duplicate").is_err());
    assert!(Arc::ptr_eq(
        registry.lock().unwrap().get("same").unwrap(),
        &first.flag
    ));
    registry
        .lock()
        .unwrap()
        .get("same")
        .unwrap()
        .store(true, Ordering::Release);
    assert!(first.flag.load(Ordering::Acquire));
    drop(first);
    assert!(registry.lock().unwrap().is_empty());
    let next = RequestRegistration::new(registry.clone(), "same".into(), "duplicate").unwrap();
    assert!(!next.flag.load(Ordering::Acquire));
}

#[test]
fn concurrent_duplicate_requests_have_exactly_one_owner() {
    let registry = Arc::new(Mutex::new(HashMap::new()));
    let barrier = Arc::new(std::sync::Barrier::new(8));
    let threads: Vec<_> = (0..8)
        .map(|_| {
            let registry = registry.clone();
            let barrier = barrier.clone();
            std::thread::spawn(move || {
                barrier.wait();
                let registration = RequestRegistration::new(registry, "same".into(), "duplicate");
                barrier.wait(); // Keep the winner registered until every attempt has completed.
                registration.is_ok()
            })
        })
        .collect();
    let owners = threads
        .into_iter()
        .map(|thread| thread.join().unwrap())
        .filter(|owner| *owner)
        .count();
    assert_eq!(owners, 1);
    assert!(registry.lock().unwrap().is_empty());
}

#[test]
fn request_cleanup_never_removes_a_replacement_and_cancels_dropped_work() {
    let registry = Arc::new(Mutex::new(HashMap::new()));
    let first = RequestRegistration::new(registry.clone(), "same".into(), "duplicate").unwrap();
    let first_flag = first.flag.clone();
    let replacement = Arc::new(AtomicBool::new(false));
    registry
        .lock()
        .unwrap()
        .insert("same".into(), replacement.clone());
    drop(first);
    assert!(first_flag.load(Ordering::Acquire));
    assert!(Arc::ptr_eq(
        registry.lock().unwrap().get("same").unwrap(),
        &replacement
    ));
}

#[tokio::test]
async fn new_connection_generation_cancels_only_previous_attempt() {
    let lifecycle = ConnectionLifecycle::default();
    let old = lifecycle.begin();
    let new = lifecycle.begin();
    assert!(old.load(Ordering::Acquire));
    assert!(!new.load(Ordering::Acquire));
    lifecycle.cancel();
    tokio::time::timeout(std::time::Duration::from_secs(1), wait_for_cancel(&new))
        .await
        .unwrap();
    assert!(new.load(Ordering::Acquire));
}

#[tokio::test]
async fn cancellation_interrupts_a_pending_forward_activation() {
    let lifecycle = Arc::new(ConnectionLifecycle::default());
    let token = lifecycle.begin();
    let activation = lifecycle.clone();
    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    let task = tokio::spawn(async move {
        let _activation = activation.activation.lock().await;
        started_tx.send(()).unwrap();
        tokio::select! {
            biased;
            _ = wait_for_cancel(&token) => {},
            _ = std::future::pending::<()>() => panic!("forward must not complete"),
        }
    });
    started_rx.await.unwrap();
    lifecycle.cancel();
    tokio::time::timeout(std::time::Duration::from_secs(1), task)
        .await
        .unwrap()
        .unwrap();
    assert!(lifecycle.activation.try_lock().is_ok());
}

#[tokio::test]
async fn disconnect_invalidates_in_flight_activation_before_cleanup_lock() {
    let lifecycle = Arc::new(ConnectionLifecycle::default());
    let token = lifecycle.begin();
    let activating = lifecycle.activation.lock().await;
    let disconnecting = lifecycle.clone();
    let (cancelled_tx, cancelled_rx) = tokio::sync::oneshot::channel();
    let cleanup = tokio::spawn(async move {
        disconnecting.cancel();
        cancelled_tx.send(()).unwrap();
        let _activation = disconnecting.activation.lock().await;
    });
    cancelled_rx.await.unwrap();
    assert!(token.load(Ordering::Acquire));
    assert!(!cleanup.is_finished());
    drop(activating);
    cleanup.await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn wait_for_cancel_wakes_immediately_without_polling_delay() {
    let lifecycle = Arc::new(ConnectionLifecycle::default());
    let token = lifecycle.begin();

    // 多个并发等待者必须零轮询同步被唤醒（远小于原 50ms 轮询切片）
    let t1 = token.clone();
    let t2 = token.clone();
    let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
    let w1 = tokio::spawn(async move {
        let _ = ready_tx.send(());
        wait_for_cancel(&t1).await;
    });
    let w2 = tokio::spawn(async move {
        wait_for_cancel(&t2).await;
    });
    ready_rx.await.unwrap();
    tokio::task::yield_now().await;

    let started = std::time::Instant::now();
    lifecycle.cancel();
    tokio::time::timeout(std::time::Duration::from_millis(200), async {
        w1.await.unwrap();
        w2.await.unwrap();
    })
    .await
    .expect("wait_for_cancel must wake immediately");
    assert!(
        started.elapsed() < std::time::Duration::from_millis(35),
        "取消唤醒耗时过长（疑似残留 50ms 轮询）: {:?}",
        started.elapsed()
    );

    // 已经取消的令牌再次等待必须立即返回，不丢唤醒
    let pre = std::time::Instant::now();
    wait_for_cancel(&token).await;
    assert!(pre.elapsed() < std::time::Duration::from_millis(10));

    // 先 cancel() 后首次 subscribe()：send_replace(true) 必须持久化事件，绝不因 0 订阅者跳过写入
    let pre_token = Arc::new(crate::state::CancelToken::new());
    pre_token.cancel();
    assert!(
        pre_token.watch_value(),
        "0 订阅者时 cancel() 必须通过 send_replace(true) 持久化 watch 值"
    );
    tokio::time::timeout(
        std::time::Duration::from_millis(50),
        wait_for_cancel(&pre_token),
    )
    .await
    .expect("pre-cancelled token must resolve immediately on first subscribe");

    // 并发压力：cancel() 与多等待者首次 subscribe() 交错不得丢唤醒
    for _ in 0..200 {
        let tok = Arc::new(crate::state::CancelToken::new());
        let a = tok.clone();
        let b = tok.clone();
        let c = tok.clone();
        let h1 = tokio::spawn(async move { wait_for_cancel(&a).await });
        let h2 = tokio::spawn(async move { wait_for_cancel(&b).await });
        let h3 = tokio::spawn(async move { c.cancel() });
        tokio::time::timeout(std::time::Duration::from_millis(500), async {
            h1.await.unwrap();
            h2.await.unwrap();
            h3.await.unwrap();
        })
        .await
        .expect("concurrent cancel + first subscribe must never lose wakeup");
    }
}

#[tokio::test]
async fn diagnostics_snapshot_returns_complete_fields_and_leaks_zero_secrets() {
    let dir = std::env::temp_dir().join(format!("nb-diag-snap-{}", uuid::Uuid::new_v4()));
    let state = AppState::for_test(dir.clone());
    let app = tauri::test::mock_builder()
        .build(tauri::generate_context!())
        .expect("mock app");

    // 注入含敏感凭据/地址/私钥/API Key 的配置与活跃任务登记
    let secret_ip = "198.51.100.42";
    let secret_user = "sec-admin-user";
    let secret_pass = "SUPER_SECRET_PASSWORD_999";
    let secret_key = "-----BEGIN OPENSSH PRIVATE KEY-----\nSECRET_KEY_BODY_XYZ\n-----END OPENSSH PRIVATE KEY-----";
    let secret_passphrase = "TOP_SECRET_PASSPHRASE_777";
    let secret_api_key = "sk-secret-ai-token-123456";
    let secret_req_id = "req-secret-id-abc";

    state
        .store
        .save_host(&json!({
            "name": "prod-secret-box",
            "host": secret_ip,
            "port": 2222,
            "username": secret_user,
            "authType": "key",
            "password": secret_pass,
            "privateKey": secret_key,
            "passphrase": secret_passphrase,
        }))
        .unwrap();
    let mut settings = state.store.get_settings();
    settings["ai"]["apiKey"] = json!(secret_api_key);
    let _ = state.store.save_settings(&settings);

    let ai_reg =
        crate::state::CancelRegistration::new(state.ai_aborts.clone(), secret_req_id.into(), "dup")
            .unwrap();
    assert!(crate::state::CancelRegistration::new(
        state.ai_aborts.clone(),
        secret_req_id.into(),
        "dup"
    )
    .is_err());
    let batch_reg =
        RequestRegistration::new(state.batch_aborts.clone(), "batch-secret-1".into(), "dup")
            .unwrap();
    let transfer_reg =
        RequestRegistration::new(state.transfer_aborts.clone(), "xfer-secret-1".into(), "dup")
            .unwrap();
    state.transfers.insert_dummy_active_task_for_test(
        "relay-secret-task",
        "/secret/src/dir",
        "/secret/dst/dir",
    );
    let mon_task = tauri::async_runtime::spawn(async {
        std::future::pending::<()>().await;
    });
    state
        .monitors
        .lock()
        .unwrap()
        .insert("sess-secret-mon".into(), mon_task);

    let started = std::time::Instant::now();
    let res = nebula_invoke_generic(
        app.handle().clone(),
        &state,
        "app:diagnosticsSnapshot".into(),
        json!({}),
    )
    .await
    .unwrap();
    let elapsed = started.elapsed();

    assert_eq!(res["ok"], true, "app:diagnosticsSnapshot 必须返回 ok=true");
    assert!(
        elapsed < std::time::Duration::from_millis(20),
        "诊断快照采集耗时过长: {:?}",
        elapsed
    );
    let data = &res["data"];
    assert_eq!(data["schemaVersion"], 1);
    assert!(data["capturedAtMs"].as_u64().unwrap_or(0) > 0);
    assert_eq!(data["app"]["version"], env!("CARGO_PKG_VERSION"));
    assert_eq!(data["app"]["platform"], std::env::consts::OS);
    assert_eq!(data["app"]["arch"], std::env::consts::ARCH);
    assert_eq!(data["sessions"]["aiStreamsActive"], 1);
    assert_eq!(data["sessions"]["batchTasksActive"], 1);
    assert_eq!(data["sessions"]["transfersActive"], 2);
    assert_eq!(data["sessions"]["relayTransfersActive"], 1);
    assert_eq!(data["sessions"]["monitorsActive"], 1);
    assert_eq!(data["sessions"]["sshTotal"], 0);
    assert_eq!(data["sessions"]["rdpActive"], 0);
    assert_eq!(data["sessions"]["vncActive"], 0);
    assert_eq!(data["forwards"]["runningRules"], 0);
    assert_eq!(data["forwards"]["activeConnections"], 0);
    assert!(data["sshWriteBacklog"]["perSession"].is_array());
    assert_eq!(data["sshWriteBacklog"]["maxPeakBytes"], 0);
    assert_eq!(data["sshWriteBacklog"]["partial"], false);

    // 严格零泄露断言：序列化后的完整 JSON 不得包含任何敏感字段
    let serialized = serde_json::to_string(&res).unwrap();
    for forbidden in [
        secret_ip,
        secret_user,
        secret_pass,
        "OPENSSH PRIVATE KEY",
        "SECRET_KEY_BODY_XYZ",
        secret_passphrase,
        secret_api_key,
        secret_req_id,
        "prod-secret-box",
        "batch-secret-1",
        "xfer-secret-1",
        "relay-secret-task",
        "/secret/src/dir",
        "/secret/dst/dir",
        "secret-relay-host",
        "secret-file.pem",
        "sess-src-secret",
        "sess-dst-secret",
        "sess-secret-mon",
    ] {
        assert!(
            !serialized.contains(forbidden),
            "诊断快照发生敏感信息泄露（命中 {:?}）: {}",
            forbidden,
            serialized
        );
    }

    // 验证 ai:abort IPC 唤醒「已经挂起等待」的 CancelToken 等待者（绝非预取消快路径）
    let ai_tok = ai_reg.token.clone();
    assert!(!ai_tok.is_cancelled());
    let waiter_tok = ai_tok.clone();
    let (parked_tx, parked_rx) = tokio::sync::oneshot::channel();
    let waiter = tokio::spawn(async move {
        use std::future::Future;
        let mut parked_tx = Some(parked_tx);
        let fut = waiter_tok.cancelled();
        tokio::pin!(fut);
        std::future::poll_fn(|cx| {
            let poll = fut.as_mut().poll(cx);
            if poll.is_pending() {
                if let Some(tx) = parked_tx.take() {
                    let _ = tx.send(());
                }
            }
            poll
        })
        .await;
    });
    parked_rx.await.unwrap();
    let abort_started = std::time::Instant::now();
    let abort_res = nebula_invoke_generic(
        app.handle().clone(),
        &state,
        "ai:abort".into(),
        json!({ "requestId": secret_req_id }),
    )
    .await
    .unwrap();
    assert_eq!(abort_res["ok"], true);
    assert!(ai_tok.is_cancelled());
    tokio::time::timeout(std::time::Duration::from_millis(50), waiter)
        .await
        .expect("ai:abort must wake parked CancelToken waiter immediately")
        .unwrap();
    assert!(
        abort_started.elapsed() < std::time::Duration::from_millis(35),
        "ai:abort 唤醒挂起等待者耗时过长: {:?}",
        abort_started.elapsed()
    );

    // 验证 SSH 会话锁长期被占用时，诊断快照在有界超时内降级返回 partial=true（不永久卡死）
    let held_guard = state.ssh.sessions.lock().await;
    let lock_started = std::time::Instant::now();
    let partial_diag = state
        .ssh
        .diagnostics_snapshot_with_timeout(std::time::Duration::from_millis(15))
        .await;
    drop(held_guard);
    assert_eq!(partial_diag["writeBacklog"]["partial"], true);
    assert!(
        lock_started.elapsed() < std::time::Duration::from_millis(150),
        "SSH 锁争用时诊断采集未按超时上限返回: {:?}",
        lock_started.elapsed()
    );

    // 清理任务与 CancelRegistration Drop 校验
    if let Some(handle) = state.monitors.lock().unwrap().remove("sess-secret-mon") {
        handle.abort();
    }
    state.transfers.clear_active_for_test();
    drop(ai_reg);
    assert!(state.ai_aborts.lock().unwrap().is_empty());
    drop(batch_reg);
    drop(transfer_reg);
    let _ = std::fs::remove_dir_all(dir);
}

// ---- 会话录制契约:log:start 的 format 优先级 / 三段返回体的 format / 重复开始 ----

#[test]
fn log_start_format_prefers_payload_then_falls_back_to_settings() {
    use crate::session_log::LogFormat;
    // payload 显式传值优先(快捷键/命令面板可带 format)
    assert_eq!(resolve_start_format(Some("cast"), "text"), LogFormat::Cast);
    assert_eq!(resolve_start_format(Some("text"), "cast"), LogFormat::Text);
    assert_eq!(resolve_start_format(Some("raw"), "cast"), LogFormat::Raw);
    // 未传时沿用全局 settings.sessionLog.format
    assert_eq!(resolve_start_format(None, "cast"), LogFormat::Cast);
    assert_eq!(resolve_start_format(None, "raw"), LogFormat::Raw);
    assert_eq!(resolve_start_format(None, "text"), LogFormat::Text);
    // 未知值回落默认 cast(与设置页显示、config 默认值同口径),不 panic
    assert_eq!(resolve_start_format(None, "weird"), LogFormat::Cast);
}

#[test]
fn log_start_settings_without_format_falls_back_to_cast() {
    use crate::session_log::LogFormat;
    // 老配置文件可能整个 sessionLog 对象缺 format 键:设置页显示 cast,
    // 手动录制就必须落 .cast,不能悄悄退回 .log 纯文本。
    assert_eq!(crate::session_log::DEFAULT_FORMAT, "cast");
    assert_eq!(settings_log_format(&serde_json::json!({})), "cast");
    assert_eq!(
        settings_log_format(&serde_json::json!({ "format": null })),
        "cast"
    );
    assert_eq!(
        settings_log_format(&serde_json::json!({ "sessionLog": { "timestamps": true } })),
        "cast"
    );
    assert_eq!(
        resolve_start_format(None, settings_log_format(&serde_json::json!({}))),
        LogFormat::Cast
    );
    // 显式选了 text / raw 的用户仍按自己的选择走
    assert_eq!(
        resolve_start_format(
            None,
            settings_log_format(&serde_json::json!({ "format": "text" }))
        ),
        LogFormat::Text
    );
    assert_eq!(
        settings_log_format(&serde_json::json!({ "format": "raw" })),
        "raw"
    );
}

// ---- 会话录像重命名 / 删除:活跃录制护栏 ----

/// 建一个临时目录里的空文件,返回 canonical 路径(canonicalize 是护栏的比较基础)。
fn touch_cast(tag: &str) -> (std::path::PathBuf, std::path::PathBuf) {
    let dir = std::env::temp_dir().join(format!("nebula-cast-guard-{tag}-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join(format!("{tag}.cast"));
    std::fs::write(&file, "{\"version\": 2}\n").unwrap();
    let canonical = file.canonicalize().unwrap();
    (dir, canonical)
}

#[test]
fn cast_guard_rejects_rename_and_delete_while_recording() {
    let (dir, playing) = touch_cast("playing");
    let (_, other) = touch_cast("other");
    // 活跃条目指向目标 → 两个命令共用的护栏给出同一句中文理由
    let reason = cast_busy_reason([(playing.as_path(), true)], &playing);
    assert_eq!(reason.as_deref(), Some(CAST_RECORDING_BUSY));
    assert_eq!(reason.as_deref(), Some("该录像正在录制中，请先停止录制"));
    // 非活跃条目(已停止录制)放行
    assert_eq!(
        cast_busy_reason([(playing.as_path(), false)], &playing),
        None
    );
    // 活跃的是别的文件,目标不受牵连
    assert_eq!(cast_busy_reason([(other.as_path(), true)], &playing), None);
    // 空日志表(没在录)放行
    let empty: [(&std::path::Path, bool); 0] = [];
    assert_eq!(cast_busy_reason(empty, &playing), None);
    std::fs::remove_file(&playing).ok();
    std::fs::remove_file(&other).ok();
    std::fs::remove_dir_all(&dir).ok();
}

/// 真实行为断言(取代旧的源码文本自读):活跃录制状态下经真实 IPC 分发调用
/// `sessionLog:renameCast` / `deleteCast` 必须被拒绝,文件原样保留;停止录制后放行。
#[tokio::test]
async fn active_recording_rejects_rename_and_delete_through_ipc() {
    let dir = std::env::temp_dir().join(format!("nebula-cast-guard-ipc-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let mut state = AppState::for_test(dir.clone());
    // test_mode=false + 显式录像目录:让 sessionLog:* 真实扫描/操作这本临时目录
    state.test_mode = false;
    state
        .store
        .save_settings(&json!({ "sessionLog": { "dir": dir.to_string_lossy() } }))
        .unwrap();
    let live = dir.join("live.cast");
    std::fs::write(&live, "{\"version\": 2}\n").unwrap();
    let handle = std::fs::OpenOptions::new()
        .append(true)
        .open(&live)
        .unwrap();
    let entry = LogEntry::new(
        live.clone(),
        handle,
        crate::session_log::LogFormat::Cast,
        true,
        false,
        false,
        |_| {},
    )
    .unwrap();
    assert!(entry.active());
    state
        .logs
        .lock()
        .unwrap()
        .insert("sid-1".into(), entry.clone());
    let app = tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap()
        .handle()
        .clone();
    let raw = live.to_string_lossy().to_string();

    let renamed = nebula_invoke_generic(
        app.clone(),
        &state,
        "sessionLog:renameCast".into(),
        json!({ "path": raw, "newName": "moved.cast" }),
    )
    .await
    .unwrap();
    assert_eq!(renamed["ok"], json!(false), "录制中重命名必须被拒绝");
    assert_eq!(renamed["error"], json!(CAST_RECORDING_BUSY));
    assert!(live.exists(), "被拒绝时不得动文件");

    let deleted = nebula_invoke_generic(
        app.clone(),
        &state,
        "sessionLog:deleteCast".into(),
        json!({ "path": raw }),
    )
    .await
    .unwrap();
    assert_eq!(deleted["ok"], json!(false), "录制中删除必须被拒绝");
    assert_eq!(deleted["error"], json!(CAST_RECORDING_BUSY));
    assert!(live.exists(), "被拒绝时不得删文件");

    // 停止录制后护栏放行:重命名真实生效
    entry.stop("test").unwrap();
    assert!(!entry.active());
    let ok = nebula_invoke_generic(
        app,
        &state,
        "sessionLog:renameCast".into(),
        json!({ "path": raw, "newName": "moved.cast" }),
    )
    .await
    .unwrap();
    assert_eq!(ok["ok"], json!(true), "停止录制后应允许重命名: {ok}");
    assert!(dir.join("moved.cast").exists());
    assert!(!live.exists());
    std::fs::remove_dir_all(&dir).ok();
}

#[test]
fn log_state_body_always_carries_format() {
    use crate::session_log::LogFormat;
    let cases = [
        (LogFormat::Cast, "cast"),
        (LogFormat::Text, "text"),
        (LogFormat::Raw, "raw"),
    ];
    for (format, text) in cases {
        let body = log_state_body(format, true, Some("/tmp/web_1.cast"), "web_1.cast", 42);
        assert_eq!(body["format"], text, "log:status 返回体缺 format");
        assert_eq!(body["active"], true);
        assert_eq!(body["file"], "/tmp/web_1.cast");
        assert_eq!(body["name"], "web_1.cast");
        assert_eq!(body["bytes"], 42);
        let stopped = log_state_body(format, false, Some("/tmp/web_1.cast"), "web_1.cast", 42);
        assert_eq!(stopped["format"], text, "log:stop 返回体缺 format");
        assert_eq!(stopped["active"], false);
    }
}

#[test]
fn duplicate_start_message_names_the_running_file() {
    let msg = already_recording_message("web_2026-12-12_10-00-00.cast");
    assert!(msg.contains("正在录制中"), "错误文案没说明已在录制:{msg}");
    assert!(
        msg.contains("web_2026-12-12_10-00-00.cast"),
        "错误文案没带上正在写的文件:{msg}"
    );
    assert!(msg.contains("先停止"), "错误文案没给出下一步:{msg}");
}

// ---- log:start 查重:只拒绝「仍活跃」的条目,失活残留允许清理重建 ----

#[test]
fn duplicate_start_rejects_only_an_active_entry() {
    // 活跃条目(writer 还在写)→ 拒绝,并带上正在写的文件名
    let active = duplicate_start_reason(Some(("web_1.cast".to_string(), true)));
    let message = active.expect("活跃条目必须拒绝重复 log:start");
    assert!(message.contains("正在录制中"), "拒绝文案缺说明:{message}");
    assert!(message.contains("web_1.cast"), "拒绝文案缺文件名:{message}");

    // 失活残留(写错/收尾后条目没摘表)→ 放行,交给调用方清理后重建,
    // 否则该会话会被永久拒录(前端已无停止入口)。
    assert_eq!(
        duplicate_start_reason(Some(("web_1.cast".to_string(), false))),
        None,
        "失活残留被当成活跃条目拒绝,会话会被永久锁死"
    );

    // 表里没有条目 → 放行
    assert_eq!(duplicate_start_reason(None), None);
}

// ---- 远程桌面二进制帧通道构造（RDP / VNC 共用）----

#[test]
fn build_frame_channel_negotiates_compression_and_handles_missing_or_invalid_channel() {
    let app = tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap()
        .handle()
        .clone();

    // 仅显式 "deflate" 开启压缩；缺失 / 其它值 / 非字符串一律关闭
    for (payload, expected_compress) in [
        (json!({ "compression": "deflate" }), true),
        (json!({ "compression": "none" }), false),
        (json!({ "compression": "gzip" }), false),
        (json!({ "compression": true }), false),
        (json!({}), false),
    ] {
        let cfg = build_frame_channel(&app, &payload);
        assert_eq!(
            cfg.compress_frames, expected_compress,
            "compression 解析不符: {payload}"
        );
        assert!(cfg.frame_sink.is_none(), "未传 frameChannel 应降级为 None");
    }

    // 非法 Channel ID 降级为 None
    let bad_id = build_frame_channel(
        &app,
        &json!({ "compression": "deflate", "frameChannel": "not-a-channel" }),
    );
    assert!(bad_id.compress_frames);
    assert!(bad_id.frame_sink.is_none());

    // 合法 Channel ID 但无 "main" 窗口时降级为 None（不 panic）
    let no_window = build_frame_channel(
        &app,
        &json!({ "compression": "deflate", "frameChannel": "__CHANNEL__:42" }),
    );
    assert!(no_window.compress_frames);
    assert!(no_window.frame_sink.is_none());
}

#[test]
fn build_frame_channel_binds_main_window_and_sends_raw_bytes() {
    let app = tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap();
    let _main = tauri::WebviewWindowBuilder::new(&app, "main", tauri::WebviewUrl::default())
        .build()
        .expect("创建 mock main 窗口");

    let cfg = build_frame_channel(
        app.handle(),
        &json!({ "compression": "deflate", "frameChannel": "__CHANNEL__:7" }),
    );
    assert!(cfg.compress_frames);
    let sink = cfg
        .frame_sink
        .expect("存在 main 窗口且 Channel ID 合法时必须构造推帧闭包");
    // 推送二进制帧包不应 panic（底层 channel.send 失败按原语义静默忽略）
    sink(vec![0x4E, 0x42, 0x46, 0x52, 0, 1, 2, 3]);
}

#[test]
fn string_array_filters_non_strings_and_handles_missing_key() {
    assert_eq!(
        string_array(&json!({ "ids": ["a", 1, null, "b"] }), "ids"),
        vec!["a".to_string(), "b".to_string()]
    );
    assert!(string_array(&json!({ "ids": "not-array" }), "ids").is_empty());
    assert!(string_array(&json!({}), "ids").is_empty());
}

#[test]
fn register_transfer_abort_skips_empty_task_id_and_rejects_duplicate() {
    let dir = std::env::temp_dir().join(format!("nb-sftp-abort-{}", uid()));
    std::fs::create_dir_all(&dir).unwrap();
    let state = AppState::for_test(dir.clone());

    assert!(register_transfer_abort(&state, &json!({}))
        .unwrap()
        .is_none());
    assert!(register_transfer_abort(&state, &json!({ "taskId": "" }))
        .unwrap()
        .is_none());

    let reg = register_transfer_abort(&state, &json!({ "taskId": "t-1" }))
        .unwrap()
        .expect("非空 taskId 应登记取消标记");
    let dup = register_transfer_abort(&state, &json!({ "taskId": "t-1" }));
    assert_eq!(dup.err().as_deref(), Some("任务正在执行"));
    drop(reg);
    // 释放后同 taskId 可重新登记
    assert!(register_transfer_abort(&state, &json!({ "taskId": "t-1" }))
        .unwrap()
        .is_some());
    std::fs::remove_dir_all(&dir).ok();
}

#[test]
fn parse_payload_preserves_loose_compat_defaults_and_rejects_non_object_payloads() {
    #[derive(serde::Deserialize, Debug, PartialEq)]
    #[serde(rename_all = "camelCase")]
    struct SampleReq {
        #[serde(default, deserialize_with = "de_string_default")]
        session_id: String,
        #[serde(default, deserialize_with = "de_opt_string")]
        kind: Option<String>,
        #[serde(default, deserialize_with = "de_bool_default")]
        recursive: bool,
        #[serde(default, deserialize_with = "de_string_vec_default")]
        paths: Vec<String>,
        #[serde(default, deserialize_with = "de_opt_u64")]
        cols: Option<u64>,
    }

    // 缺省与显式 null 均兼容既有默认值语义
    let empty: SampleReq = parse_payload(json!({})).unwrap();
    assert_eq!(
        empty,
        SampleReq {
            session_id: String::new(),
            kind: None,
            recursive: false,
            paths: Vec::new(),
            cols: None,
        }
    );
    let nulls: SampleReq = parse_payload(json!({
        "sessionId": null,
        "kind": null,
        "recursive": null,
        "paths": null,
        "cols": null,
    }))
    .unwrap();
    assert_eq!(nulls, empty);

    // 非匹配标量 / 负数 / 小数平滑回退默认，混合数组过滤保留字符串元素
    let loose: SampleReq = parse_payload(json!({
        "sessionId": 12345,
        "kind": false,
        "recursive": "yes",
        "paths": ["/ok-a", 42, null, "/ok-b", true],
        "cols": "wide",
    }))
    .unwrap();
    assert_eq!(
        loose,
        SampleReq {
            session_id: String::new(),
            kind: None,
            recursive: false,
            paths: vec!["/ok-a".to_string(), "/ok-b".to_string()],
            cols: None,
        }
    );
    for malformed_u64 in [json!(-1), json!(12.5), json!("0755"), json!(null)] {
        let parsed: SampleReq = parse_payload(json!({ "cols": malformed_u64 })).unwrap();
        assert_eq!(parsed.cols, None);
    }
    let non_array: SampleReq = parse_payload(json!({ "paths": "/var/log" })).unwrap();
    assert!(non_array.paths.is_empty());

    // 顶层非对象载荷仍返回可读中文错误
    for bad_root in [json!("not-an-object"), json!([1, 2, 3]), json!(42)] {
        let err = parse_payload::<SampleReq>(bad_root).unwrap_err();
        assert!(err.starts_with("请求参数格式错误:"), "意外错误: {err}");
    }
}

#[tokio::test]
async fn typed_ipc_dispatch_preserves_legacy_fallbacks_and_business_envelopes() {
    let app = tauri::test::mock_app();
    let dir = std::env::temp_dir().join(format!("nb-typed-ipc-{}", uid()));
    std::fs::create_dir_all(&dir).unwrap();
    let state = AppState::for_test(dir.clone());

    // 1. ssh:resize：缺失 / null / 字符串 / 负数 / 小数平滑回退默认（100/30），不得报“请求参数格式错误”
    for payload in [
        json!({ "sessionId": "missing-sid" }),
        json!({ "sessionId": "missing-sid", "cols": null, "rows": null }),
        json!({ "sessionId": "missing-sid", "cols": "wide", "rows": "tall" }),
        json!({ "sessionId": "missing-sid", "cols": -10, "rows": 24.5 }),
    ] {
        let res = nebula_invoke_generic(app.handle().clone(), &state, "ssh:resize".into(), payload)
            .await
            .unwrap();
        assert_eq!(res["ok"], json!(false));
        assert!(
            !res["error"]
                .as_str()
                .unwrap_or("")
                .starts_with("请求参数格式错误:"),
            "ssh:resize 不得因畸形尺寸报参数格式错误: {res}"
        );
    }

    // 2. sftp:chmod：缺失 / null / 字符串 / 负数 / 小数平滑回退默认 0o644，不得报“请求参数格式错误”
    for payload in [
        json!({ "sessionId": "missing-sid", "path": "/tmp/a" }),
        json!({ "sessionId": "missing-sid", "path": "/tmp/a", "mode": null }),
        json!({ "sessionId": "missing-sid", "path": "/tmp/a", "mode": "0755" }),
        json!({ "sessionId": "missing-sid", "path": "/tmp/a", "mode": -1 }),
        json!({ "sessionId": "missing-sid", "path": "/tmp/a", "mode": 644.5 }),
    ] {
        let res = nebula_invoke_generic(app.handle().clone(), &state, "sftp:chmod".into(), payload)
            .await
            .unwrap();
        assert_eq!(res["ok"], json!(false));
        assert!(
            !res["error"]
                .as_str()
                .unwrap_or("")
                .starts_with("请求参数格式错误:"),
            "sftp:chmod 不得因畸形 mode 报参数格式错误: {res}"
        );
    }

    // 3. sftp:statMeta：混合数组按既有 string_array 语义过滤保留字符串元素；非数组退空数组；缺 sessionId 保留原业务文案
    let stat_mixed = nebula_invoke_generic(
        app.handle().clone(),
        &state,
        "sftp:statMeta".into(),
        json!({ "sessionId": "ghost-sid", "paths": ["/var/log/a.log", 123, null, false] }),
    )
    .await
    .unwrap();
    assert_eq!(
        stat_mixed["ok"],
        json!(true),
        "混合 paths 不得拒收: {stat_mixed}"
    );
    assert_eq!(stat_mixed["data"]["entries"], json!([]));

    let stat_non_array = nebula_invoke_generic(
        app.handle().clone(),
        &state,
        "sftp:statMeta".into(),
        json!({ "sessionId": "ghost-sid", "paths": "/var/log/a.log" }),
    )
    .await
    .unwrap();
    assert_eq!(stat_non_array["ok"], json!(true));
    assert_eq!(stat_non_array["data"]["entries"], json!([]));

    let stat_no_sid = nebula_invoke_generic(
        app.handle().clone(),
        &state,
        "sftp:statMeta".into(),
        json!({ "sessionId": 42, "paths": ["/var/log/a.log"] }),
    )
    .await
    .unwrap();
    assert_eq!(stat_no_sid["ok"], json!(false));
    assert_eq!(stat_no_sid["error"], json!("缺少会话 ID"));

    // 4. 顶层非对象载荷仍返回统一错误信封
    let bad_root = nebula_invoke_generic(
        app.handle().clone(),
        &state,
        "ssh:write".into(),
        json!(["not-an-object"]),
    )
    .await
    .unwrap();
    assert_eq!(bad_root["ok"], json!(false));
    assert!(bad_root["error"]
        .as_str()
        .unwrap_or("")
        .starts_with("请求参数格式错误:"));

    // 5. Store 领域方法：转发规则与指纹 CRUD 完整闭环
    let saved = state
        .store
        .save_forward(json!({ "hostId": "h1", "type": "local", "localPort": 8080 }))
        .unwrap();
    let fw_id = saved["id"].as_str().unwrap().to_string();
    assert!(!fw_id.is_empty());
    assert_eq!(state.store.forward_rules().len(), 1);
    assert!(state.store.has_forward_rule(&fw_id));
    state.store.delete_forward(&fw_id).unwrap();
    assert!(state.store.forward_rules().is_empty());

    state
        .store
        .record_known_host("10.0.0.8:22", "SHA256:test-fp")
        .unwrap();
    assert_eq!(
        state.store.known_host_fingerprint("10.0.0.8:22").as_deref(),
        Some("SHA256:test-fp")
    );
    assert_eq!(state.store.list_fingerprints().len(), 1);
    state.store.delete_fingerprint("10.0.0.8:22").unwrap();
    assert!(state.store.list_fingerprints().is_empty());

    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn forwards_ipc_preserves_explicit_nulls_legacy_autostart_and_mixed_state_ids() {
    let app = tauri::test::mock_app();
    let dir = std::env::temp_dir().join(format!("nb-forwards-compat-{}", uid()));
    std::fs::create_dir_all(&dir).unwrap();
    let state = AppState::for_test(dir.clone());

    // 1. forwards:save 显式 null 字段与扩展字段往返原样保留（不因结构体 skip_serializing_if 丢失）
    let saved = nebula_invoke_generic(
        app.handle().clone(),
        &state,
        "forwards:save".into(),
        json!({
            "id": "fw-nulls",
            "hostId": null,
            "autoStart": null,
            "type": "local",
            "localPort": 8080,
            "customMeta": "keep-me",
        }),
    )
    .await
    .unwrap();
    assert_eq!(saved["ok"], json!(true), "forwards:save 应成功: {saved}");
    assert_eq!(saved["data"].get("hostId"), Some(&Value::Null));
    assert_eq!(saved["data"].get("autoStart"), Some(&Value::Null));
    assert_eq!(saved["data"]["customMeta"], json!("keep-me"));

    let listed = nebula_invoke_generic(
        app.handle().clone(),
        &state,
        "forwards:list".into(),
        json!({}),
    )
    .await
    .unwrap();
    assert_eq!(listed["ok"], json!(true));
    let item = listed["data"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == "fw-nulls")
        .expect("应找到保存的转发规则");
    assert_eq!(item.get("hostId"), Some(&Value::Null));
    assert_eq!(item.get("autoStart"), Some(&Value::Null));
    assert_eq!(item["customMeta"], json!("keep-me"));

    // 2. forward:start 存量规则含非布尔 autoStart 时不得被反序列化拒绝，应正常进入业务启动校验
    let legacy_rule = json!({
        "id": "fw-legacy-autostart",
        "hostId": "h-offline",
        "autoStart": "yes",
        "type": "local",
        "localPort": 18081,
        "remoteHost": "127.0.0.1",
        "remotePort": 80,
    });
    let saved_legacy = nebula_invoke_generic(
        app.handle().clone(),
        &state,
        "forwards:save".into(),
        legacy_rule.clone(),
    )
    .await
    .unwrap();
    assert_eq!(saved_legacy["ok"], json!(true));
    let started = nebula_invoke_generic(
        app.handle().clone(),
        &state,
        "forward:start".into(),
        legacy_rule,
    )
    .await
    .unwrap();
    assert_eq!(started["ok"], json!(false));
    assert!(
        !started["error"]
            .as_str()
            .unwrap_or("")
            .starts_with("请求参数格式错误:"),
        "非布尔 autoStart 不得触发参数反序列化拒绝: {started}"
    );

    // 3. forward:states 混合 ids 数组逐项过滤字符串 ID，仍正确返回同批活跃转发状态
    let task = tokio::spawn(std::future::pending::<()>());
    let abort = task.abort_handle();
    state.forwards.running.lock().unwrap().insert(
        "fw-active".to_string(),
        crate::forward::RunningEntry {
            session_id: "sid-live".to_string(),
            kind: 'L',
            bind_host: "127.0.0.1".to_string(),
            bound_port: 18080,
            task,
            remote_forward: None,
        },
    );
    let states = nebula_invoke_generic(
        app.handle().clone(),
        &state,
        "forward:states".into(),
        json!({ "ids": ["fw-active", 42, null, { "bad": true }, "fw-stopped"] }),
    )
    .await
    .unwrap();
    abort.abort();
    assert_eq!(
        states["ok"],
        json!(true),
        "混合 ids 不得拒绝整批查询: {states}"
    );
    assert_eq!(states["data"]["fw-active"]["running"], json!(true));
    assert_eq!(states["data"]["fw-active"]["port"], json!(18080));
    assert_eq!(states["data"]["fw-stopped"]["running"], json!(false));

    std::fs::remove_dir_all(&dir).ok();
}

// ---- 批量 SSH 固定并发消费、输出预算、摘要事件、按需配置与取消延迟（审查后续优化 #2 / #12）----

#[test]
fn batch_output_budget_scales_with_target_count_and_preserves_small_batch_limit() {
    for count in [1usize, 2, 5, 16] {
        assert_eq!(
            batch_per_host_output_limit(count),
            1_048_576,
            "16 台以内保持单机 1 MiB 上限: count={count}"
        );
    }
    for count in [32usize, 100, 500, 2048, 20_000, 50_000] {
        let per_host = batch_per_host_output_limit(count);
        assert!(
            per_host * count <= BATCH_TOTAL_OUTPUT_BUDGET_BYTES,
            "大批量总输出预算不得超过 16 MiB: count={count}, per_host={per_host}"
        );
    }
    assert_eq!(
        batch_per_host_output_limit(20_000),
        BATCH_TOTAL_OUTPUT_BUDGET_BYTES / 20_000
    );
    assert_eq!(
        batch_per_host_output_limit(50_000),
        BATCH_TOTAL_OUTPUT_BUDGET_BYTES / 50_000
    );
}

#[tokio::test]
async fn batch_output_budget_enforces_16_mib_hard_cap_for_invalid_utf8_and_20k_hosts() {
    use std::sync::atomic::AtomicUsize;

    // 1. 16 台每台输出 1 MiB 无效 UTF-8（0xFF）：若按原始字节截断后再 lossy 解码，会膨胀到 48 MiB；
    //    必须按解码后 UTF-8 字节硬封顶 <= 16 MiB 并每台标注 truncated=true。
    let targets_16: Vec<super::ssh::BatchTarget> = (0..16)
        .map(|index| super::ssh::BatchTarget {
            index,
            host_id: format!("inv-{index}"),
            label: format!("root@10.0.0.{index}"),
            projection: None,
        })
        .collect();
    let limit_16 = batch_per_host_output_limit(targets_16.len());
    assert_eq!(limit_16, 1_048_576);

    let results_16 = run_batch_pool(
        targets_16.clone(),
        4,
        "req-invalid-utf8".into(),
        Arc::new(AtomicBool::new(false)),
        Arc::new(tokio::sync::Notify::new()),
        limit_16,
        |_| {},
        |target, _cancelled, _notify, output_limit| async move {
            let mut bounded = crate::ssh::BoundedOutput::new(output_limit);
            bounded.push(&vec![0xFFu8; output_limit]);
            let (text, truncated, original_bytes) = bounded.finish();
            let mut out =
                batch_output_result_with_limit(0, text, truncated, original_bytes, output_limit);
            out["requestId"] = json!("req-invalid-utf8");
            out["hostId"] = json!(target.host_id);
            out["host"] = json!(target.label);
            out["ms"] = json!(1);
            out
        },
    )
    .await;

    assert_eq!(results_16.len(), 16);
    let mut total_decoded_16 = 0usize;
    for row in &results_16 {
        let output = row["output"].as_str().unwrap();
        assert!(
            output.len() <= limit_16,
            "单机解码后字节超限: {} > {}",
            output.len(),
            limit_16
        );
        assert_eq!(row["retainedBytes"], json!(output.len()));
        assert_eq!(
            row["truncated"],
            json!(true),
            "UTF-8 膨胀截断必须标 truncated"
        );
        assert_eq!(row["originalBytes"], json!(limit_16));
        total_decoded_16 += output.len();
    }
    assert!(
        total_decoded_16 <= BATCH_TOTAL_OUTPUT_BUDGET_BYTES,
        "16 台无效 UTF-8 总保留解码字节超 16 MiB: {total_decoded_16}"
    );

    // 兜底验证：即便单机执行体绕过 BoundedOutput 直接返回超额解码字符串，pool 仍按解码字节硬封顶 <= 16 MiB
    let results_16_raw = run_batch_pool(
        targets_16,
        4,
        "req-invalid-raw".into(),
        Arc::new(AtomicBool::new(false)),
        Arc::new(tokio::sync::Notify::new()),
        limit_16,
        |_| {},
        |target, _cancelled, _notify, output_limit| async move {
            let expanded = "\u{FFFD}".repeat(output_limit); // 3 MiB decoded
            json!({
                "requestId": "req-invalid-raw",
                "hostId": target.host_id,
                "host": target.label,
                "ms": 1,
                "ok": true,
                "code": 0,
                "output": expanded,
                "retainedChars": output_limit,
                "originalBytes": output_limit,
                "outputLimitBytes": output_limit,
                "truncated": false,
                "cancelled": false,
                "error": null,
            })
        },
    )
    .await;
    let total_raw: usize = results_16_raw
        .iter()
        .map(|row| {
            assert_eq!(row["truncated"], json!(true));
            row["output"].as_str().unwrap().len()
        })
        .sum();
    assert!(
        total_raw <= BATCH_TOTAL_OUTPUT_BUDGET_BYTES,
        "pool 兜底总解码字节超 16 MiB: {total_raw}"
    );

    // 2. 2 万台每台产生 2 KiB 输出：不得被 1 KiB 下限绕过（20000 * 1024 = 20 MiB > 16 MiB）
    const HOST_COUNT_20K: usize = 20_000;
    let targets_20k: Vec<super::ssh::BatchTarget> = (0..HOST_COUNT_20K)
        .map(|index| super::ssh::BatchTarget {
            index,
            host_id: format!("m-{index}"),
            label: format!("root@10.2.{}.{}", index / 256, index % 256),
            projection: None,
        })
        .collect();
    let limit_20k = batch_per_host_output_limit(targets_20k.len());
    assert_eq!(limit_20k, BATCH_TOTAL_OUTPUT_BUDGET_BYTES / HOST_COUNT_20K);
    assert!(limit_20k < 1024);

    let progress_count = Arc::new(AtomicUsize::new(0));
    let progress_sink = progress_count.clone();
    let results_20k = run_batch_pool(
        targets_20k,
        10,
        "req-20k".into(),
        Arc::new(AtomicBool::new(false)),
        Arc::new(tokio::sync::Notify::new()),
        limit_20k,
        move |_| {
            progress_sink.fetch_add(1, Ordering::Relaxed);
        },
        |target, _cancelled, _notify, output_limit| async move {
            let mut bounded = crate::ssh::BoundedOutput::new(output_limit);
            bounded.push(&[b'X'; 2048]);
            let (text, truncated, original_bytes) = bounded.finish();
            let mut out =
                batch_output_result_with_limit(0, text, truncated, original_bytes, output_limit);
            out["requestId"] = json!("req-20k");
            out["hostId"] = json!(target.host_id);
            out["host"] = json!(target.label);
            out["ms"] = json!(1);
            out
        },
    )
    .await;

    assert_eq!(results_20k.len(), HOST_COUNT_20K);
    assert_eq!(progress_count.load(Ordering::Relaxed), HOST_COUNT_20K);
    let mut total_decoded_20k = 0usize;
    for row in &results_20k {
        let output = row["output"].as_str().unwrap();
        assert!(output.len() <= limit_20k);
        assert_eq!(row["truncated"], json!(true));
        assert_eq!(row["originalBytes"], json!(2048));
        total_decoded_20k += output.len();
    }
    assert!(
        total_decoded_20k <= BATCH_TOTAL_OUTPUT_BUDGET_BYTES,
        "2 万台总保留解码字节超 16 MiB: {total_decoded_20k}"
    );
}

#[test]
fn batch_progress_summary_strips_full_output_and_preserves_utf8_preview() {
    let huge = "中🙂".repeat(50_000);
    let mut full = batch_output_result_with_limit(0, huge.clone(), true, 900_000, 167_772);
    full["requestId"] = json!("req-sum");
    full["hostId"] = json!("h1");
    full["host"] = json!("root@10.0.0.1");
    full["ms"] = json!(42);

    let summary = batch_progress_summary(&full);
    assert!(
        summary.get("output").is_none(),
        "batch:progress 摘要不得携带完整 output: {summary}"
    );
    assert_eq!(summary["summaryOnly"], json!(true));
    assert_eq!(summary["previewTruncated"], json!(true));
    assert_eq!(
        summary["outputPreview"].as_str().unwrap().chars().count(),
        BATCH_PROGRESS_PREVIEW_CHARS
    );
    assert_eq!(summary["requestId"], json!("req-sum"));
    assert_eq!(summary["hostId"], json!("h1"));
    assert_eq!(summary["host"], json!("root@10.0.0.1"));
    assert_eq!(summary["ms"], json!(42));
    assert_eq!(summary["retainedChars"], json!(full["retainedChars"]));
    assert!(
        full["output"].as_str().unwrap().len() <= 167_772,
        "超过 output_limit_bytes 的解码文本必须被裁剪到上限内"
    );
    assert_eq!(
        summary["retainedBytes"],
        json!(full["output"].as_str().unwrap().len())
    );
    assert_eq!(summary["originalBytes"], json!(900_000));
    assert_eq!(summary["outputLimitBytes"], json!(167_772));
    assert_eq!(summary["truncated"], json!(true));

    // 短输出不标 previewTruncated
    let mut short = batch_output_result(0, "ok\n".into(), false, 3);
    short["requestId"] = json!("req-sum");
    short["hostId"] = json!("h2");
    short["host"] = json!("root@10.0.0.2");
    short["ms"] = json!(5);
    let short_summary = batch_progress_summary(&short);
    assert!(short_summary.get("output").is_none());
    assert_eq!(short_summary["summaryOnly"], json!(true));
    assert_eq!(short_summary["previewTruncated"], json!(false));
    assert_eq!(short_summary["outputPreview"], json!("ok\n"));
}

#[tokio::test]
async fn batch_pool_uses_fixed_concurrency_preserves_order_and_emits_summary_only() {
    use std::sync::atomic::AtomicUsize;

    let dir = std::env::temp_dir().join(format!("nb-batch-pool-{}", uid()));
    std::fs::create_dir_all(&dir).unwrap();
    let state = AppState::for_test(dir.clone());
    let mut host_ids = Vec::new();
    for i in 0..48 {
        let saved = state
            .store
            .save_host(&json!({
                "name": format!("n-{i}"),
                "host": format!("10.0.0.{i}"),
                "port": 22,
                "username": "ops",
            }))
            .unwrap();
        host_ids.push(saved["id"].as_str().unwrap().to_string());
    }

    let targets = snapshot_batch_targets(&state.store, &host_ids);
    let limit = batch_per_host_output_limit(targets.len());
    let active = Arc::new(AtomicUsize::new(0));
    let peak = Arc::new(AtomicUsize::new(0));
    let progress_events = Arc::new(Mutex::new(Vec::<Value>::new()));
    let progress_sink = progress_events.clone();
    let active_w = active.clone();
    let peak_w = peak.clone();

    let results = run_batch_pool(
        targets,
        4,
        "req-pool".into(),
        Arc::new(AtomicBool::new(false)),
        Arc::new(tokio::sync::Notify::new()),
        limit,
        move |summary| {
            progress_sink.lock().unwrap().push(summary);
        },
        move |target, _cancelled, _notify, output_limit| {
            let active = active_w.clone();
            let peak = peak_w.clone();
            async move {
                let now = active.fetch_add(1, Ordering::AcqRel) + 1;
                peak.fetch_max(now, Ordering::AcqRel);
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
                active.fetch_sub(1, Ordering::AcqRel);
                let body = format!("{}:{}", target.host_id, "A".repeat(2048));
                let mut out = batch_output_result_with_limit(
                    0,
                    body.clone(),
                    false,
                    body.len(),
                    output_limit,
                );
                out["requestId"] = json!("req-pool");
                out["hostId"] = json!(target.host_id);
                out["host"] = json!(target.label);
                out["ms"] = json!(5);
                out
            }
        },
    )
    .await;

    let observed_peak = peak.load(Ordering::Acquire);
    assert!(
        (2..=4).contains(&observed_peak),
        "固定并发度应受 maxParallel=4 约束且真实并发: peak={observed_peak}"
    );
    assert_eq!(results.len(), 48);
    for (i, row) in results.iter().enumerate() {
        assert_eq!(row["hostId"], json!(host_ids[i]), "最终结果必须保序");
        assert_eq!(row["host"], json!(format!("ops@10.0.0.{i}")));
        assert!(row.get("summaryOnly").is_none(), "最终结果是权威完整体");
        assert!(row["output"].as_str().unwrap().len() > 2048);
    }

    let summaries = progress_events.lock().unwrap();
    assert_eq!(summaries.len(), 48);
    for ev in summaries.iter() {
        assert_eq!(ev["summaryOnly"], json!(true));
        assert_eq!(ev["previewTruncated"], json!(true));
        assert!(ev.get("output").is_none());
        assert_eq!(
            ev["outputPreview"].as_str().unwrap().chars().count(),
            BATCH_PROGRESS_PREVIEW_CHARS
        );
    }
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn batch_pool_cancellation_is_prompt_and_skips_unstarted_targets() {
    use std::sync::atomic::AtomicUsize;

    let dir = std::env::temp_dir().join(format!("nb-batch-cancel-{}", uid()));
    std::fs::create_dir_all(&dir).unwrap();
    let state = AppState::for_test(dir.clone());
    let mut host_ids = Vec::new();
    for i in 0..120 {
        let saved = state
            .store
            .save_host(&json!({
                "name": format!("c-{i}"),
                "host": format!("10.1.0.{}", i % 250),
                "port": 22,
                "username": "admin",
            }))
            .unwrap();
        host_ids.push(saved["id"].as_str().unwrap().to_string());
    }

    let targets = snapshot_batch_targets(&state.store, &host_ids);
    let cancelled = Arc::new(AtomicBool::new(false));
    let cancel_notify = Arc::new(tokio::sync::Notify::new());
    let started_count = Arc::new(AtomicUsize::new(0));
    let all_workers_busy = Arc::new(tokio::sync::Notify::new());
    let summaries = Arc::new(Mutex::new(Vec::<Value>::new()));

    let started_w = started_count.clone();
    let busy_w = all_workers_busy.clone();
    let summaries_sink = summaries.clone();
    let limit = batch_per_host_output_limit(targets.len());

    let pool_task = tokio::spawn(run_batch_pool(
        targets,
        3,
        "req-cancel".into(),
        cancelled.clone(),
        cancel_notify.clone(),
        limit,
        move |summary| {
            summaries_sink.lock().unwrap().push(summary);
        },
        move |target, cancelled, notify, output_limit| {
            let started = started_w.clone();
            let busy = busy_w.clone();
            async move {
                if started.fetch_add(1, Ordering::AcqRel) + 1 >= 3 {
                    busy.notify_waiters();
                }
                while !cancelled.load(Ordering::Acquire) {
                    notify.notified().await;
                }
                json!({
                    "requestId": "req-cancel",
                    "hostId": target.host_id,
                    "host": target.label,
                    "ms": 1,
                    "ok": false,
                    "code": null,
                    "output": "",
                    "retainedChars": 0,
                    "originalBytes": null,
                    "outputLimitBytes": output_limit,
                    "truncated": false,
                    "cancelled": true,
                    "error": "已取消",
                })
            }
        },
    ));

    tokio::time::timeout(
        std::time::Duration::from_secs(2),
        all_workers_busy.notified(),
    )
    .await
    .expect("3 个 worker 应迅速启动");

    let cancel_started = std::time::Instant::now();
    cancelled.store(true, Ordering::Release);
    cancel_notify.notify_waiters();
    let results = tokio::time::timeout(std::time::Duration::from_secs(2), pool_task)
        .await
        .expect("取消后必须迅速收敛")
        .unwrap();
    let cancel_elapsed = cancel_started.elapsed();

    assert!(
        cancel_elapsed < std::time::Duration::from_millis(250),
        "取消延迟过高: {cancel_elapsed:?}"
    );
    let started = started_count.load(Ordering::Acquire);
    assert!(
        started <= 3,
        "未启动目标不得进入执行或按需解密: started={started}"
    );
    assert_eq!(results.len(), 120);
    for (i, row) in results.iter().enumerate() {
        assert_eq!(row["hostId"], json!(host_ids[i]));
        assert_eq!(row["host"], json!(format!("admin@10.1.0.{}", i % 250)));
        assert_eq!(row["cancelled"], json!(true));
        assert_eq!(row["error"], json!("已取消"));
    }
    assert_eq!(summaries.lock().unwrap().len(), 120);
    std::fs::remove_dir_all(&dir).ok();
}

#[test]
fn batch_target_snapshot_loads_config_on_demand_and_detects_identity_drift() {
    let dir = std::env::temp_dir().join(format!("nb-batch-id-{}", uid()));
    std::fs::create_dir_all(&dir).unwrap();
    let state = AppState::for_test(dir.clone());

    let h1 = state
        .store
        .save_host(&json!({
            "name": "web-1", "host": "10.0.0.1", "port": 22, "username": "u1", "password": "pw1"
        }))
        .unwrap();
    let h2 = state
        .store
        .save_host(&json!({
            "name": "web-2", "host": "10.0.0.2", "port": 22, "username": "u2", "password": "pw2"
        }))
        .unwrap();
    let h3 = state
        .store
        .save_host(&json!({
            "name": "web-3", "host": "10.0.0.3", "port": 2222, "username": "u3", "password": "pw3"
        }))
        .unwrap();

    let id1 = h1["id"].as_str().unwrap().to_string();
    let id2 = h2["id"].as_str().unwrap().to_string();
    let id3 = h3["id"].as_str().unwrap().to_string();
    let targets = snapshot_batch_targets(
        &state.store,
        &[id1.clone(), id2.clone(), id3.clone(), "missing-id".into()],
    );
    assert_eq!(targets[0].label, "u1@10.0.0.1");
    assert_eq!(targets[1].label, "u2@10.0.0.2");
    assert_eq!(targets[2].label, "u3@10.0.0.3");
    assert_eq!(targets[3].label, "missing-id");

    // 仅改非身份展示名（h1）仍放行；改地址（h2）必须拒绝防误打错主机；删除（h3）保留快照标签但报不存在。
    state
        .store
        .save_host(&json!({
            "id": id1, "name": "web-1-renamed", "host": "10.0.0.1", "port": 22, "username": "u1"
        }))
        .unwrap();
    state
        .store
        .save_host(&json!({
            "id": id2, "name": "web-2", "host": "10.0.0.99", "port": 22, "username": "u2"
        }))
        .unwrap();
    state.store.delete_host(&id3).unwrap();

    let loaded1 = load_target_host(&state.store, &targets[0]).expect("未改连接身份应按需读取成功");
    assert_eq!(loaded1.host["password"], json!("pw1"));
    assert!(loaded1.jumps.is_empty());

    let err2 = load_target_host(&state.store, &targets[1]).unwrap_err();
    assert!(err2.contains("配置已变更"), "身份漂移应拒绝执行: {err2}");

    let err3 = load_target_host(&state.store, &targets[2]).unwrap_err();
    assert!(err3.contains("主机不存在"), "已删除目标应报不存在: {err3}");
    assert_eq!(targets[2].label, "u3@10.0.0.3", "快照展示身份保持不变");

    let err4 = load_target_host(&state.store, &targets[3]).unwrap_err();
    assert!(err4.contains("主机不存在"), "不存在目标应报不存在: {err4}");

    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn batch_jump_chain_freezes_all_hops_rejects_drift_and_avoids_connect_time_reread() {
    use std::sync::atomic::AtomicUsize;

    let dir = std::env::temp_dir().join(format!("nb-batch-jump-{}", uid()));
    std::fs::create_dir_all(&dir).unwrap();
    let state = AppState::for_test(dir.clone());

    // 启动两个本地监听端口：frozen_listener 代表批量启动时冻结的跳板，drifted_listener 代表后续被篡改的跳板。
    let frozen_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let frozen_port = frozen_listener.local_addr().unwrap().port();
    let drifted_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let drifted_port = drifted_listener.local_addr().unwrap().port();

    let frozen_hits = Arc::new(AtomicUsize::new(0));
    let drifted_hits = Arc::new(AtomicUsize::new(0));
    let fh = frozen_hits.clone();
    let frozen_accept = tokio::spawn(async move {
        while let Ok((sock, _)) = frozen_listener.accept().await {
            fh.fetch_add(1, Ordering::SeqCst);
            drop(sock); // 立即断开，让 connect_one 快速失败返回
        }
    });
    let dh = drifted_hits.clone();
    let drifted_accept = tokio::spawn(async move {
        while let Ok((sock, _)) = drifted_listener.accept().await {
            dh.fetch_add(1, Ordering::SeqCst);
            drop(sock);
        }
    });

    let j1 = state
        .store
        .save_host(&json!({
            "name": "bastion-a",
            "host": "127.0.0.1",
            "port": frozen_port,
            "username": "jump1",
            "password": "jpw1",
        }))
        .unwrap();
    let j2 = state
        .store
        .save_host(&json!({
            "name": "bastion-b",
            "host": "10.10.0.2",
            "port": 2202,
            "username": "jump2",
            "password": "jpw2",
        }))
        .unwrap();
    let j3 = state
        .store
        .save_host(&json!({
            "name": "bastion-c",
            "host": "10.10.0.3",
            "port": 2203,
            "username": "jump3",
            "password": "jpw3",
        }))
        .unwrap();
    let j1_id = j1["id"].as_str().unwrap().to_string();
    let j2_id = j2["id"].as_str().unwrap().to_string();
    let j3_id = j3["id"].as_str().unwrap().to_string();

    // 目标私网 IP 相同，经两跳跳板链访问
    let target = state
        .store
        .save_host(&json!({
            "name": "priv-app",
            "host": "10.0.0.5",
            "port": 22,
            "username": "app",
            "password": "tpw",
            "jumpIds": [j1_id, j2_id],
        }))
        .unwrap();
    let target_id = target["id"].as_str().unwrap().to_string();

    // 1. 投影冻结整条跳板链（只投影选中目标及跳板字段）
    let snapshot = snapshot_batch_targets(&state.store, &[target_id.clone()]);
    let proj = snapshot[0].projection.as_ref().expect("应成功投影目标");
    assert_eq!(proj.jump_chain.len(), 2);
    assert_eq!(proj.jump_chain[0].host_id, j1_id);
    assert_eq!(
        proj.jump_chain[0].identity.as_ref().unwrap().port,
        i64::from(frozen_port)
    );
    assert_eq!(proj.jump_chain[1].host_id, j2_id);
    assert_eq!(
        proj.jump_chain[1].identity.as_ref().unwrap().host,
        "10.10.0.2"
    );

    // 2. 仅改跳板展示名不改变身份：仍允许按需加载并解密目标与两跳跳板
    state
        .store
        .save_host(&json!({
            "id": j2_id,
            "name": "bastion-b-renamed",
            "host": "10.10.0.2",
            "port": 2202,
            "username": "jump2",
        }))
        .unwrap();
    let loaded_ok = load_target_host(&state.store, &snapshot[0]).expect("仅重命名跳板应放行");
    assert_eq!(loaded_ok.host["password"], json!("tpw"));
    assert_eq!(loaded_ok.jumps.len(), 2);
    assert_eq!(loaded_ok.jumps[0]["password"], json!("jpw1"));
    assert_eq!(loaded_ok.jumps[1]["password"], json!("jpw2"));

    // 3. 排队期间修改跳板链第 2 跳身份（地址/端口/用户任一变更）：目标自身私网 IP 未变也必须拒绝
    state
        .store
        .save_host(&json!({
            "id": j2_id,
            "name": "bastion-b-renamed",
            "host": "10.20.0.2",
            "port": 2202,
            "username": "jump2",
        }))
        .unwrap();
    let err_hop2 = load_target_host(&state.store, &snapshot[0]).unwrap_err();
    assert!(
        err_hop2.contains("配置已变更"),
        "跳板链任意一环漂移必须拒绝: {err_hop2}"
    );
    // 恢复 j2 后改用户名/端口同样拒绝
    state
        .store
        .save_host(&json!({
            "id": j2_id,
            "name": "bastion-b-renamed",
            "host": "10.10.0.2",
            "port": 2202,
            "username": "other-user",
        }))
        .unwrap();
    assert!(load_target_host(&state.store, &snapshot[0])
        .unwrap_err()
        .contains("配置已变更"));
    state
        .store
        .save_host(&json!({
            "id": j2_id,
            "name": "bastion-b-renamed",
            "host": "10.10.0.2",
            "port": 2202,
            "username": "jump2",
        }))
        .unwrap();

    // 4. 排队期间修改目标的 jumpIds（重排 / 替换 / 清空）：必须拒绝
    state
        .store
        .save_host(&json!({
            "id": target_id,
            "name": "priv-app",
            "host": "10.0.0.5",
            "port": 22,
            "username": "app",
            "jumpIds": [j2_id, j1_id],
        }))
        .unwrap();
    assert!(load_target_host(&state.store, &snapshot[0])
        .unwrap_err()
        .contains("配置已变更"));
    state
        .store
        .save_host(&json!({
            "id": target_id,
            "name": "priv-app",
            "host": "10.0.0.5",
            "port": 22,
            "username": "app",
            "jumpIds": [j1_id, j3_id],
        }))
        .unwrap();
    assert!(load_target_host(&state.store, &snapshot[0])
        .unwrap_err()
        .contains("配置已变更"));
    state
        .store
        .save_host(&json!({
            "id": target_id,
            "name": "priv-app",
            "host": "10.0.0.5",
            "port": 22,
            "username": "app",
            "jumpIds": [],
        }))
        .unwrap();
    assert!(load_target_host(&state.store, &snapshot[0])
        .unwrap_err()
        .contains("配置已变更"));

    // 恢复目标 jumpIds=[j1_id, j2_id]
    state
        .store
        .save_host(&json!({
            "id": target_id,
            "name": "priv-app",
            "host": "10.0.0.5",
            "port": 22,
            "username": "app",
            "jumpIds": [j1_id, j2_id],
        }))
        .unwrap();

    // 5. 检查 ssh/connect.rs:448 的真正取值时机：
    //    在 load_target_host 读取并核验完后、真正 connect_with_jumps 之前篡改 store 里的 j1 端口，
    //    connect_with_jumps 必须使用冻结的跳板（连 frozen_port），绝不再从 store 重读漂移后的 drifted_port。
    let loaded_before_drift = load_target_host(&state.store, &snapshot[0]).unwrap();
    state
        .store
        .save_host(&json!({
            "id": j1_id,
            "name": "bastion-a",
            "host": "127.0.0.1",
            "port": drifted_port,
            "username": "jump1",
        }))
        .unwrap();
    // 若此时再次按需读取，必须拒绝漂移
    assert!(load_target_host(&state.store, &snapshot[0])
        .unwrap_err()
        .contains("配置已变更"));

    let app = tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap()
        .handle()
        .clone();
    let _ = state
        .ssh
        .connect_with_jumps(
            app.clone(),
            loaded_before_drift.host.clone(),
            loaded_before_drift.jumps.clone(),
            "batch-freeze-connect".into(),
        )
        .await;
    // 稍微让 accept 任务记账
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    assert!(
        frozen_hits.load(Ordering::SeqCst) >= 1,
        "connect_with_jumps 必须连接已核验冻结的跳板端口"
    );
    assert_eq!(
        drifted_hits.load(Ordering::SeqCst),
        0,
        "connect_with_jumps 绝不得在 connect.rs 重读 store 中被篡改的跳板端口"
    );

    // 6. connect_with_jumps 对与 host.jumpIds 不匹配的跳板快照直接拒绝
    let mismatch_err = state
        .ssh
        .connect_with_jumps(
            app,
            loaded_before_drift.host,
            vec![],
            "batch-freeze-mismatch".into(),
        )
        .await
        .unwrap_err();
    assert!(
        mismatch_err.contains("跳板链快照不一致"),
        "不匹配的跳板链快照必须被拒绝: {mismatch_err}"
    );

    frozen_accept.abort();
    drifted_accept.abort();
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn batch_exec_ipc_emits_summaries_and_cancels_promptly() {
    use tauri::Listener;

    let app = tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap()
        .handle()
        .clone();
    let dir = std::env::temp_dir().join(format!("nb-batch-ipc-{}", uid()));
    std::fs::create_dir_all(&dir).unwrap();
    let state = Arc::new(AppState::for_test(dir.clone()));

    // 启动一个 accept 后静默挂起的本地监听端口，模拟慢建连以验证真实 IPC 取消延迟与摘要事件。
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let blackhole_port = listener.local_addr().unwrap().port();
    let accept_task = tokio::spawn(async move {
        let mut sockets = Vec::new();
        while let Ok((sock, _)) = listener.accept().await {
            sockets.push(sock);
        }
    });

    let mut host_ids = Vec::new();
    for i in 0..24 {
        let saved = state
            .store
            .save_host(&json!({
                "name": format!("slow-{i}"),
                "host": "127.0.0.1",
                "port": blackhole_port,
                "username": "root",
                "password": "secret",
            }))
            .unwrap();
        host_ids.push(saved["id"].as_str().unwrap().to_string());
    }

    let events = Arc::new(Mutex::new(Vec::<Value>::new()));
    let sink = events.clone();
    app.listen("batch__progress", move |ev| {
        if let Ok(v) = serde_json::from_str::<Value>(ev.payload()) {
            sink.lock().unwrap().push(v);
        }
    });

    let exec_app = app.clone();
    let exec_state = state.clone();
    let exec_ids = host_ids.clone();
    let exec_task = tokio::spawn(async move {
        nebula_invoke_generic(
            exec_app,
            &exec_state,
            "batch:exec".into(),
            json!({
                "requestId": "req-ipc-cancel",
                "hostIds": exec_ids,
                "command": "uname -a",
                "timeoutMs": 30000,
                "maxParallel": 2,
            }),
        )
        .await
    });

    // 等 batch:exec 完成注册后再通过真实 batch:cancel IPC 取消。
    for _ in 0..100 {
        if state
            .batch_aborts
            .lock()
            .unwrap()
            .contains_key("req-ipc-cancel")
        {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }

    let cancel_started = std::time::Instant::now();
    let cancel_res = nebula_invoke_generic(
        app.clone(),
        &state,
        "batch:cancel".into(),
        json!({ "requestId": "req-ipc-cancel" }),
    )
    .await
    .unwrap();
    assert_eq!(cancel_res["ok"], json!(true));

    let exec_res = tokio::time::timeout(std::time::Duration::from_secs(3), exec_task)
        .await
        .expect("batch:cancel 后 batch:exec 必须快速返回")
        .unwrap()
        .unwrap();
    let cancel_elapsed = cancel_started.elapsed();
    accept_task.abort();

    assert!(
        cancel_elapsed < std::time::Duration::from_secs(1),
        "IPC 取消收敛过慢: {cancel_elapsed:?}"
    );
    assert_eq!(exec_res["ok"], json!(true));
    let rows = exec_res["data"].as_array().unwrap();
    assert_eq!(rows.len(), 24);
    for (i, row) in rows.iter().enumerate() {
        assert_eq!(row["hostId"], json!(host_ids[i]));
        assert_eq!(row["host"], json!("root@127.0.0.1"));
        assert_eq!(row["cancelled"], json!(true));
        assert_eq!(
            row["outputLimitBytes"],
            json!(batch_per_host_output_limit(24))
        );
    }

    let progress = events.lock().unwrap();
    assert_eq!(progress.len(), 24);
    for ev in progress.iter() {
        assert_eq!(ev["summaryOnly"], json!(true));
        assert!(ev.get("output").is_none());
        assert_eq!(ev["cancelled"], json!(true));
    }

    std::fs::remove_dir_all(&dir).ok();
}
