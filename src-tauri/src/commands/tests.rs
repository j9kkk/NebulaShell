//! 原 `commands.rs` 内联单元的迁移：信封/剪贴板/外链/批量导出/取消注册/录制护栏契约。
use super::app::{clipboard_body, is_allowed_external_url};
use super::logs::{
    already_recording_message, cast_busy_reason, duplicate_start_reason, log_state_body,
    resolve_start_format, settings_log_format, CAST_RECORDING_BUSY,
};
use super::remote_desktop::build_frame_channel;
use super::sftp::register_transfer_abort;
use super::ssh::{
    batch_output_result, batch_test_export_path, export_batch_results, wait_for_cancel,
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
