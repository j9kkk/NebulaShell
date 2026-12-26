//! `log:*` 录制入口隔离回归：AiLink 临时会话不拥有终端录制元数据。
//!
//! 全部用例走真实 IPC 分发 `nebula_invoke_generic`（与 Wry 入口共用同一实现），
//! 不读源码、不直接调内部函数；覆盖迟到写入、同 SID 换代、伪报类型、无会话、
//! 100 个临时 SID 元数据归零，以及终端录制生命周期与 batch 行为保持。
use super::super::nebula_invoke_generic;
use crate::commands::AppState;
use crate::session_log::{LogEntry, LogFormat};
use crate::state::HostMeta;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex};
use tauri::Listener;

type MockApp = tauri::AppHandle<tauri::test::MockRuntime>;

fn mock_app() -> MockApp {
    tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .expect("mock app")
        .handle()
        .clone()
}

fn log_state_events(app: &MockApp) -> Arc<StdMutex<Vec<Value>>> {
    let events: Arc<StdMutex<Vec<Value>>> = Default::default();
    let sink = events.clone();
    app.listen("log__state", move |ev| {
        if let Ok(payload) = serde_json::from_str::<Value>(ev.payload()) {
            sink.lock().unwrap().push(payload);
        }
    });
    events
}

struct Harness {
    state: AppState,
    root: PathBuf,
    log_dir: PathBuf,
}

impl Harness {
    fn new(tag: &str) -> Self {
        let root = std::env::temp_dir().join(format!(
            "nb-ailink-log-guard-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let log_dir = root.join("logs");
        std::fs::create_dir_all(&log_dir).unwrap();
        let mut state = AppState::for_test(root.clone());
        // test_mode=false + 显式录像目录：让 log:* 真实读写这本临时目录，不碰用户目录
        state.test_mode = false;
        state
            .store
            .save_settings(&json!({ "sessionLog": { "dir": log_dir.to_string_lossy() } }))
            .unwrap();
        Self {
            state,
            root,
            log_dir,
        }
    }

    fn log_files(&self) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(&self.log_dir)
            .map(|it| {
                it.flatten()
                    .map(|e| e.file_name().to_string_lossy().to_string())
                    .collect()
            })
            .unwrap_or_default();
        names.sort();
        names
    }

    /// 在新一代名下种一条活跃录制哨兵（模拟新代已拥有的录制任务）。
    fn seed_active_recording(&self, sid: &str, file_name: &str) -> Arc<LogEntry> {
        let path = self.log_dir.join(file_name);
        std::fs::write(&path, "{\"version\": 2, \"width\": 80, \"height\": 24}\n").unwrap();
        let handle = std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap();
        let entry = LogEntry::new(path, handle, LogFormat::Cast, true, false, true, |_| {})
            .expect("种入哨兵录制");
        assert!(entry.active());
        self.state
            .logs
            .lock()
            .unwrap()
            .insert(sid.to_string(), entry.clone());
        entry
    }
}

impl Drop for Harness {
    fn drop(&mut self) {
        let entries: Vec<Arc<LogEntry>> = {
            self.state
                .logs
                .lock()
                .unwrap()
                .drain()
                .map(|(_, entry)| entry)
                .collect()
        };
        for entry in entries {
            let _ = entry.stop("test cleanup");
        }
        self.state.log_hosts.lock().unwrap().clear();
        std::fs::remove_dir_all(&self.root).ok();
    }
}

async fn invoke(app: &MockApp, state: &AppState, channel: &str, payload: Value) -> Value {
    nebula_invoke_generic(app.clone(), state, channel.to_string(), payload)
        .await
        .unwrap_or_else(|e| panic!("{channel} 不应走 Err 通道: {e}"))
}

/// 迟到写入 + 无会话：页面换代后旧页面带着已被回收的临时 SID 调 `log:start`，
/// 此时 `ssh.sessions` 里没有任何该 SID 的会话，后端也不得退化成「按 sid 建录制」。
#[tokio::test]
async fn ailink_log_guard_rejects_late_start_without_live_session() {
    let app = mock_app();
    let events = log_state_events(&app);
    let h = Harness::new("late-start");
    let sid = "ailink-7c1d0a2e-3b4f-4a91-8f60-2d5e9c1b7a44";
    assert!(h.state.ssh.sessions.lock().await.is_empty());

    let res = invoke(
        &app,
        &h.state,
        "log:start",
        json!({
            "sessionId": sid, "hostLabel": "ai-temp", "format": "cast",
            "cols": 80, "rows": 24, "preamble": ["old screen"]
        }),
    )
    .await;
    assert_eq!(
        res["ok"],
        json!(false),
        "AiLink 迟到 log:start 必须被隔离: {res}"
    );
    assert!(
        res["error"].as_str().unwrap_or("").contains("AI 临时会话"),
        "拒绝文案应说明 AI 临时会话不支持录制: {res}"
    );
    assert!(res.get("data").is_none(), "失败信封不得带 data: {res}");
    assert!(h.log_files().is_empty(), "被隔离调用不得创建录制文件");
    assert!(h.state.logs.lock().unwrap().is_empty(), "不得新增录制任务");
    assert!(
        h.state.log_hosts.lock().unwrap().is_empty(),
        "不得写入 log_hosts"
    );
    assert!(
        events.lock().unwrap().is_empty(),
        "被隔离调用不得发 log:state 事件: {:?}",
        events.lock().unwrap()
    );
}

/// 伪报类型：判型只认 `SessionKind::from_session_id`（sessionId 前缀），
/// payload 里声明的 `kind` / `sessionType` 一律不信。
#[tokio::test]
async fn ailink_log_guard_ignores_forged_type_declarations_in_payload() {
    let app = mock_app();
    let h = Harness::new("forged-kind");
    let sid = "ailink-0b9e4c7d-1a2b-4c3d-9e8f-7a6b5c4d3e2f";
    for payload in [
        json!({ "sessionId": sid, "kind": "terminal", "hostLabel": "fake" }),
        json!({ "sessionId": sid, "sessionType": "terminal", "hostLabel": "fake" }),
        json!({ "sessionId": sid, "kind": "ailink", "hostLabel": "fake" }),
    ] {
        let res = invoke(&app, &h.state, "log:start", payload).await;
        assert_eq!(
            res["ok"],
            json!(false),
            "伪报类型不得绕过 AiLink 隔离: {res}"
        );
    }
    assert!(h.log_files().is_empty());
    assert!(h.state.logs.lock().unwrap().is_empty());
    assert!(h.state.log_hosts.lock().unwrap().is_empty());

    // 反向同样只认前缀：终端 SID 即使伪报 kind=ailink 也按终端处理，行为不变。
    let terminal = "term-forged-kind";
    let started = invoke(
        &app,
        &h.state,
        "log:start",
        json!({ "sessionId": terminal, "kind": "ailink", "hostLabel": "web" }),
    )
    .await;
    assert_eq!(
        started["ok"],
        json!(true),
        "终端 SID 判型只看前缀，不受 payload 声明影响: {started}"
    );
    assert_eq!(h.log_files().len(), 1);
    assert!(h.state.log_hosts.lock().unwrap().contains_key(terminal));
    let stopped = invoke(&app, &h.state, "log:stop", json!({ "sessionId": terminal })).await;
    assert_eq!(stopped["ok"], json!(true), "终端停止不受影响: {stopped}");
}

/// 同 SID 换代（新代元数据侧）：旧代迟到的 `log:start` 不得靠查当前会话/epoch
/// 认领新代，也不得覆盖或删除新代已持有的 `log_hosts`。
#[tokio::test]
async fn ailink_log_guard_same_sid_generation_switch_cannot_claim_new_generation() {
    let app = mock_app();
    let h = Harness::new("same-sid-start");
    let sid = "ailink-same-sid-gen";
    h.state.log_hosts.lock().unwrap().insert(
        sid.to_string(),
        HostMeta {
            name: "new-gen".into(),
            userhost: "new@10.0.0.2:22".into(),
        },
    );

    let res = invoke(
        &app,
        &h.state,
        "log:start",
        json!({ "sessionId": sid, "hostLabel": "old-gen", "format": "cast" }),
    )
    .await;
    assert_eq!(
        res["ok"],
        json!(false),
        "旧代迟到 log:start 不得认领新代: {res}"
    );
    assert!(h.log_files().is_empty(), "旧代不得为新代 SID 新建录制文件");
    assert!(
        h.state.logs.lock().unwrap().is_empty(),
        "旧代不得为新代 SID 新建录制任务"
    );
    let hosts = h.state.log_hosts.lock().unwrap();
    let meta = hosts.get(sid).expect("新代 log_hosts 不得被删除");
    assert_eq!(meta.name, "new-gen", "新代 log_hosts 不得被覆盖");
    assert_eq!(meta.userhost, "new@10.0.0.2:22");
}

/// 同 SID 换代（新代录制侧）：旧代迟到的 `log:stop` / `log:status` 不得仅凭 sid
/// 删除或停掉新代录制任务，也不得删除新代 `log_hosts`（新代误删 = 0）。
#[tokio::test]
async fn ailink_log_guard_same_sid_generation_switch_cannot_delete_new_generation_recording() {
    let app = mock_app();
    let h = Harness::new("same-sid-stop");
    let sid = "ailink-same-sid-stop";
    h.state.log_hosts.lock().unwrap().insert(
        sid.to_string(),
        HostMeta {
            name: "new-gen".into(),
            userhost: "new@10.0.0.3:22".into(),
        },
    );
    let sentinel = h.seed_active_recording(sid, "newgen.cast");

    let stop = invoke(
        &app,
        &h.state,
        "log:stop",
        json!({ "sessionId": sid, "reason": "closed" }),
    )
    .await;
    assert_eq!(
        stop["ok"],
        json!(false),
        "旧代迟到 log:stop 不得删除新代录制: {stop}"
    );
    let status = invoke(&app, &h.state, "log:status", json!({ "sessionId": sid })).await;
    assert_eq!(
        status["ok"],
        json!(false),
        "AI 临时会话不返回终端录制状态: {status}"
    );

    let logs = h.state.logs.lock().unwrap();
    let kept = logs.get(sid).expect("新代录制任务不得被删除");
    assert!(Arc::ptr_eq(kept, &sentinel), "新代录制任务不得被替换");
    assert!(kept.active(), "新代录制不得被旧代 log:stop 停掉");
    drop(logs);
    assert_eq!(
        h.state
            .log_hosts
            .lock()
            .unwrap()
            .get(sid)
            .map(|m| m.name.clone()),
        Some("new-gen".to_string()),
        "新代 log_hosts 不得被删除或覆盖"
    );
    assert_eq!(
        h.log_files(),
        vec!["newgen.cast".to_string()],
        "只保留新代自己的文件，旧代不得新建或删除"
    );
}

/// 100 个临时 SID 连续迟到调用 start/stop/status 后：AI log_hosts / 录制文件 /
/// 录制任务都必须为 0。
#[tokio::test]
async fn ailink_log_guard_hundred_temp_sids_leave_zero_ai_metadata() {
    let app = mock_app();
    let h = Harness::new("hundred");
    for i in 0..100u32 {
        let sid = format!("ailink-temp-{i:03}");
        for (channel, payload) in [
            (
                "log:start",
                json!({
                    "sessionId": sid, "hostLabel": "temp", "format": "cast",
                    "cols": 80, "rows": 24
                }),
            ),
            ("log:stop", json!({ "sessionId": sid, "reason": "closed" })),
            ("log:status", json!({ "sessionId": sid })),
        ] {
            let res = invoke(&app, &h.state, channel, payload).await;
            assert_eq!(res["ok"], json!(false), "#{i} {channel} 必须被隔离: {res}");
        }
    }
    assert_eq!(h.log_files().len(), 0, "100 个临时 SID 后录制文件必须为 0");
    assert_eq!(h.state.logs.lock().unwrap().len(), 0, "录制任务必须为 0");
    assert_eq!(
        h.state.log_hosts.lock().unwrap().len(),
        0,
        "AI log_hosts 必须为 0"
    );
    assert_eq!(h.state.ssh.sessions.lock().await.len(), 0, "不得留下会话");
}

/// 终端与 batch 行为保持：终端正常启动/停止、断开不停录；batch 不纳入 AiLink 隔离。
#[tokio::test]
async fn ailink_log_guard_keeps_terminal_recording_lifecycle_and_batch() {
    let app = mock_app();
    let h = Harness::new("terminal");
    let sid = "term-3f0e1d2c";
    let started = invoke(
        &app,
        &h.state,
        "log:start",
        json!({
            "sessionId": sid, "hostLabel": "web-01", "format": "cast",
            "cols": 100, "rows": 30
        }),
    )
    .await;
    assert_eq!(
        started["ok"],
        json!(true),
        "终端 log:start 必须保持可用: {started}"
    );
    let file = started["data"]["file"].as_str().unwrap().to_string();
    assert!(Path::new(&file).exists(), "终端录制文件应已创建");
    assert_eq!(h.log_files().len(), 1);
    assert!(
        h.state.logs.lock().unwrap().contains_key(sid),
        "终端录制任务应入表"
    );
    assert_eq!(
        h.state
            .log_hosts
            .lock()
            .unwrap()
            .get(sid)
            .map(|m| m.name.clone()),
        Some("web-01".to_string()),
        "终端 log:start 仍缓存 log_hosts"
    );

    let status = invoke(&app, &h.state, "log:status", json!({ "sessionId": sid })).await;
    assert_eq!(status["ok"], json!(true));
    assert_eq!(
        status["data"]["active"],
        json!(true),
        "录制中状态应为 active: {status}"
    );

    // 断开不停录：真实 ssh:disconnect 分发后录制仍活跃、文件仍在。
    let disconnected = invoke(
        &app,
        &h.state,
        "ssh:disconnect",
        json!({ "sessionId": sid }),
    )
    .await;
    assert_eq!(
        disconnected["ok"],
        json!(true),
        "ssh:disconnect 应成功: {disconnected}"
    );
    assert!(Path::new(&file).exists(), "断开不得删除录制文件");
    let after_disconnect = invoke(&app, &h.state, "log:status", json!({ "sessionId": sid })).await;
    assert_eq!(
        after_disconnect["data"]["active"],
        json!(true),
        "断开后录制不得停止: {after_disconnect}"
    );

    let stopped = invoke(
        &app,
        &h.state,
        "log:stop",
        json!({ "sessionId": sid, "reason": "closed" }),
    )
    .await;
    assert_eq!(
        stopped["ok"],
        json!(true),
        "终端 log:stop 必须保持可用: {stopped}"
    );
    assert_eq!(stopped["data"]["active"], json!(false));
    assert_eq!(stopped["data"]["format"], json!("cast"));
    assert!(Path::new(&file).exists(), "停止后录制文件保留");
    assert!(
        h.state.logs.lock().unwrap().is_empty(),
        "停止后录制任务摘表"
    );

    // batch 保持：不纳入本次 AiLink 隔离，log:start/stop 行为与既有实现一致。
    let batch_sid = "batch-4d5c6b7a";
    let batch_start = invoke(
        &app,
        &h.state,
        "log:start",
        json!({ "sessionId": batch_sid, "hostLabel": "batch-target", "format": "cast" }),
    )
    .await;
    assert_eq!(
        batch_start["ok"],
        json!(true),
        "batch 行为必须保持不变: {batch_start}"
    );
    let batch_stop = invoke(
        &app,
        &h.state,
        "log:stop",
        json!({ "sessionId": batch_sid }),
    )
    .await;
    assert_eq!(
        batch_stop["ok"],
        json!(true),
        "batch log:stop 必须保持不变: {batch_stop}"
    );
    assert!(h.state.logs.lock().unwrap().is_empty());
}

/// 统一录像错误回调（自动录像与手动录像共用）：
/// 仅当 `state.logs[sid]` 仍指向本次录制文件时才发 `log:state` error 事件；
/// 已被替换、已停止或 AppHandle 未托管 AppState 时均静默跳过，不覆盖新录制状态。
#[test]
fn log_error_callback_emits_only_for_matching_active_file() {
    use super::log_error_callback;
    use tauri::Manager;

    let root = std::env::temp_dir().join(format!(
        "nb-log-error-cb-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    let log_dir = root.join("logs");
    std::fs::create_dir_all(&log_dir).unwrap();

    let state = AppState::for_test(root.clone());
    let file_a = log_dir.join("a.cast");
    let file_b = log_dir.join("b.cast");
    std::fs::write(&file_a, "{\"version\": 2}\n").unwrap();
    std::fs::write(&file_b, "{\"version\": 2}\n").unwrap();
    let entry_a = LogEntry::new(
        file_a.clone(),
        std::fs::OpenOptions::new()
            .append(true)
            .open(&file_a)
            .unwrap(),
        LogFormat::Cast,
        true,
        false,
        false,
        |_| {},
    )
    .unwrap();
    let entry_b = LogEntry::new(
        file_b.clone(),
        std::fs::OpenOptions::new()
            .append(true)
            .open(&file_b)
            .unwrap(),
        LogFormat::Cast,
        true,
        false,
        true,
        |_| {},
    )
    .unwrap();

    state
        .logs
        .lock()
        .unwrap()
        .insert("sid-1".into(), entry_a.clone());

    let app = tauri::test::mock_builder()
        .manage(state)
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .expect("mock app")
        .handle()
        .clone();
    let events = log_state_events(&app);

    let cb_a = log_error_callback(app.clone(), "sid-1".into(), file_a.clone(), "cast");

    // 1. 当前条目匹配 file_a → 必须发出 error 事件
    cb_a("磁盘已满".into());
    {
        let evs = events.lock().unwrap();
        assert_eq!(evs.len(), 1, "匹配的当前录制必须发射错误事件: {evs:?}");
        assert_eq!(evs[0]["sessionId"], json!("sid-1"));
        assert_eq!(evs[0]["file"], json!(file_a.to_string_lossy()));
        assert_eq!(evs[0]["format"], json!("cast"));
        assert_eq!(evs[0]["active"], json!(false));
        assert_eq!(evs[0]["reason"], json!("error"));
        assert_eq!(evs[0]["message"], json!("磁盘已满"));
        assert_eq!(evs[0]["name"], json!("a.cast"));
    }

    // 2. 同一 sid 被新录制 file_b 替换后，旧回调不得再发错误事件
    app.state::<AppState>()
        .logs
        .lock()
        .unwrap()
        .insert("sid-1".into(), entry_b.clone());
    cb_a("过期错误".into());
    assert_eq!(
        events.lock().unwrap().len(),
        1,
        "被新录制替换后，旧文件回调不得覆盖当前录制状态"
    );

    // 3. 录制已停止摘表后，旧回调不得再发错误事件
    app.state::<AppState>().logs.lock().unwrap().remove("sid-1");
    cb_a("摘表后错误".into());
    assert_eq!(
        events.lock().unwrap().len(),
        1,
        "摘表后回调不得发射错误事件"
    );

    // 4. AppHandle 未托管 AppState 时不 panic、不发事件
    let bare_app = mock_app();
    let bare_events = log_state_events(&bare_app);
    let bare_cb = log_error_callback(bare_app, "sid-1".into(), file_a.clone(), "cast");
    bare_cb("no state".into());
    assert!(bare_events.lock().unwrap().is_empty());

    let _ = entry_a.stop("test cleanup");
    let _ = entry_b.stop("test cleanup");
    std::fs::remove_dir_all(&root).ok();
}
