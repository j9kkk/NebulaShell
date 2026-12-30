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

/// 录制归属回归（审查 #10）：
/// 手动开始录制后，同一会话重连失败（无论自动录制关或开）都不得移除手动录制条目，
/// 后续真正重连成功时仍能续写同一个录像文件。
#[tokio::test]
async fn failed_reconnect_keeps_manual_recording_and_continues_same_file() {
    use crate::commands::{record_session_connected, record_session_log};
    use tauri::Manager;

    let root = std::env::temp_dir().join(format!(
        "nb-log-ownership-manual-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    let log_dir = root.join("logs");
    std::fs::create_dir_all(&log_dir).unwrap();
    let mut state = AppState::for_test(root.clone());
    state.test_mode = false;
    state
        .store
        .save_settings(&json!({ "sessionLog": { "dir": log_dir.to_string_lossy() } }))
        .unwrap();

    let app = tauri::test::mock_builder()
        .manage(state)
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .expect("mock app")
        .handle()
        .clone();
    let state_ref = app.state::<AppState>();
    let sid = "term-manual-reconnect";

    let started = invoke(
        &app,
        state_ref.inner(),
        "log:start",
        json!({ "sessionId": sid, "hostLabel": "web-01", "format": "cast" }),
    )
    .await;
    assert_eq!(started["ok"], json!(true), "手动录制应启动成功: {started}");
    let cast_file = started["data"]["file"].as_str().unwrap().to_string();
    let original = state_ref.logs.lock().unwrap().get(sid).cloned().unwrap();
    assert!(original.active());

    // 绑定临时端口并立即释放，保证本地连接被立即拒绝。
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let closed_port = listener.local_addr().unwrap().port();
    drop(listener);

    // 1. 自动录制关闭时重连失败：手动录制必须原样保留。
    let fail_never = invoke(
        &app,
        state_ref.inner(),
        "ssh:connectQuick",
        json!({
            "sessionId": sid,
            "host": { "host": "127.0.0.1", "port": closed_port, "username": "test", "sessionLog": "never" }
        }),
    )
    .await;
    assert_eq!(fail_never["ok"], json!(false), "预期连接失败: {fail_never}");
    assert!(
        state_ref
            .logs
            .lock()
            .unwrap()
            .get(sid)
            .is_some_and(|e| Arc::ptr_eq(e, &original) && e.active()),
        "自动录制关闭时连接失败不得移除手动录制"
    );

    // 2. 自动录制开启时重连失败：应复用手动录制且不新建文件、失败也不移除。
    let fail_always = invoke(
        &app,
        state_ref.inner(),
        "ssh:connectQuick",
        json!({
            "sessionId": sid,
            "host": { "host": "127.0.0.1", "port": closed_port, "username": "test", "sessionLog": "always" }
        }),
    )
    .await;
    assert_eq!(
        fail_always["ok"],
        json!(false),
        "预期连接失败: {fail_always}"
    );
    assert!(
        state_ref
            .logs
            .lock()
            .unwrap()
            .get(sid)
            .is_some_and(|e| Arc::ptr_eq(e, &original) && e.active()),
        "自动录制开启时重连失败同样不得移除复用的手动录制"
    );
    let cast_count = std::fs::read_dir(&log_dir).unwrap().count();
    assert_eq!(cast_count, 1, "复用手动录制期间不得额外新建第二个录像文件");

    // 3. 后续真正重连成功并产生输出：仍续写同一个文件。
    record_session_connected(&app, sid, "127.0.0.1:22");
    record_session_log(&app, sid, "continued-after-failed-reconnect\r\n");

    let stopped = invoke(
        &app,
        state_ref.inner(),
        "log:stop",
        json!({ "sessionId": sid }),
    )
    .await;
    assert_eq!(stopped["ok"], json!(true), "停止录制应成功: {stopped}");
    assert_eq!(stopped["data"]["file"], json!(cast_file));

    let content = std::fs::read_to_string(&cast_file).unwrap();
    assert!(
        content.contains("已重新连接"),
        "同一录制文件应包含重连标记: {content}"
    );
    assert!(
        content.contains("continued-after-failed-reconnect"),
        "同一录制文件应包含重连后的续写输出: {content}"
    );
    std::fs::remove_dir_all(&root).ok();
}

/// 录制归属回归（审查 #10 补充）：
/// 1) 首次自动建连失败会清理本次新建的空自动录制；
/// 2) 旧代建连失败的条件清理绝不误删新代建连或已提交的录制条目。
#[tokio::test]
async fn auto_log_conditional_cleanup_only_removes_owned_pending_handle() {
    use super::{start_auto_log, stop_auto_log_on_failure};
    use std::sync::atomic::AtomicBool;

    let app = mock_app();
    let h = Harness::new("auto-ownership");

    // 1. 首次自动录制连接失败 → 移除本次新建条目并删除空文件
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let closed_port = listener.local_addr().unwrap().port();
    drop(listener);
    let sid_initial = "term-initial-auto-fail";
    let fail = invoke(
        &app,
        &h.state,
        "ssh:connectQuick",
        json!({
            "sessionId": sid_initial,
            "host": { "host": "127.0.0.1", "port": closed_port, "username": "test", "sessionLog": "always" }
        }),
    )
    .await;
    assert_eq!(fail["ok"], json!(false));
    assert!(
        !h.state.logs.lock().unwrap().contains_key(sid_initial),
        "本次尝试新建且失败的自动录制应被清理"
    );
    assert!(
        h.log_files().is_empty(),
        "无内容的失败自动录制空文件应被删除"
    );

    // 2. 两代建连交替：新代替换未提交空句柄后，旧代迟到的失败清理不得伤及新代
    let sid_gen = "term-gen-race";
    let host = json!({ "name": "gen-host", "host": "10.0.0.1", "port": 22, "username": "root", "sessionLog": "always" });
    let token1 = AtomicBool::new(false);
    let token2 = AtomicBool::new(false);
    let handle1 = start_auto_log(&h.state, &app, sid_gen, &host, &token1)
        .await
        .unwrap()
        .expect("第 1 代应新建自动录制");
    let entry1 = h.state.logs.lock().unwrap().get(sid_gen).cloned().unwrap();

    let handle2 = start_auto_log(&h.state, &app, sid_gen, &host, &token2)
        .await
        .unwrap()
        .expect("第 2 代应替换尚未建连的空待决自动录制");
    let entry2 = h.state.logs.lock().unwrap().get(sid_gen).cloned().unwrap();
    assert!(!Arc::ptr_eq(&entry1, &entry2));

    // 第 1 代迟到失败收尾：不得移除第 2 代
    stop_auto_log_on_failure(&h.state, &app, sid_gen, Some(handle1)).await;
    assert!(
        h.state
            .logs
            .lock()
            .unwrap()
            .get(sid_gen)
            .is_some_and(|e| Arc::ptr_eq(e, &entry2) && e.active()),
        "旧代失败清理不得移除新代录制"
    );

    // 第 2 代建连成功提交后，第 3 代重连复用（返回 None），即使第 3 代失败也保留第 2 代录制
    handle2.commit();
    let token3 = AtomicBool::new(false);
    let handle3 = start_auto_log(&h.state, &app, sid_gen, &host, &token3)
        .await
        .unwrap();
    assert!(handle3.is_none(), "已提交的活跃自动录制应被重连复用");
    stop_auto_log_on_failure(&h.state, &app, sid_gen, handle3).await;
    assert!(
        h.state
            .logs
            .lock()
            .unwrap()
            .get(sid_gen)
            .is_some_and(|e| Arc::ptr_eq(e, &entry2) && e.active()),
        "复用的已提交录制在重连失败后必须保留"
    );
}

/// 时序回归 1（Sol review #10）：
/// 会话 A 已收到欢迎输出、但仍停留在自动端口转发激活前（自动录制尚未 commit），
/// 此时新连接 B 复用该已有内容的待决录制，复用与所有权移交在同一临界区完成；
/// 随后 A 的取消清理绝不得再按同一条目摘除或停掉 B 正在复用的录制。
#[tokio::test]
async fn reused_pending_auto_log_with_content_survives_old_connection_cancel() {
    use super::{start_auto_log, stop_auto_log_on_failure};
    use crate::commands::{record_session_connected, record_session_log};
    use std::sync::atomic::{AtomicBool, Ordering};
    use tauri::Manager;

    let root = std::env::temp_dir().join(format!(
        "nb-log-reuse-pending-race-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    let log_dir = root.join("logs");
    std::fs::create_dir_all(&log_dir).unwrap();
    let mut state = AppState::for_test(root.clone());
    state.test_mode = false;
    state
        .store
        .save_settings(&json!({ "sessionLog": { "dir": log_dir.to_string_lossy() } }))
        .unwrap();

    let app = tauri::test::mock_builder()
        .manage(state)
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .expect("mock app")
        .handle()
        .clone();
    let events = log_state_events(&app);
    let state_ref = app.state::<AppState>();

    let sid = "term-pending-reuse-race";
    let host = json!({
        "name": "reuse-host",
        "host": "10.0.0.9",
        "port": 22,
        "username": "root",
        "sessionLog": "always"
    });

    // 1. 连接 A 创建待决自动录制，收到欢迎输出但尚未 commit（模拟卡在自动转发激活前）。
    let token_a = AtomicBool::new(false);
    let handle_a = start_auto_log(state_ref.inner(), &app, sid, &host, &token_a)
        .await
        .unwrap()
        .expect("连接 A 应新建待决自动录制");
    let entry_a = state_ref.logs.lock().unwrap().get(sid).cloned().unwrap();
    let file_a = entry_a.file.clone();
    assert!(entry_a.is_pending_auto(), "建连未完成前条目应处于待决态");

    record_session_connected(&app, sid, "root@10.0.0.9");
    record_session_log(&app, sid, "welcome-from-conn-a\r\n");
    for _ in 0..200 {
        if entry_a.has_content() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    assert!(entry_a.has_content(), "欢迎输出应已被写线程落盘");
    assert!(entry_a.is_pending_auto(), "自动转发激活完成前仍应为待决态");

    // 已取消的候选建连不得误清 A 的待决归属。
    let cancelled_token = AtomicBool::new(true);
    let cancelled_handle = start_auto_log(state_ref.inner(), &app, sid, &host, &cancelled_token)
        .await
        .unwrap();
    assert!(cancelled_handle.is_none());
    assert!(
        entry_a.is_pending_auto(),
        "已取消的建连尝试不得提前清掉在途连接 A 的待决归属"
    );

    // 2. 新连接 B 到达，取消 A 并复用已有内容的待决录制（临界区内完成归属移交）。
    token_a.store(true, Ordering::Release);
    let token_b = AtomicBool::new(false);
    let handle_b = start_auto_log(state_ref.inner(), &app, sid, &host, &token_b)
        .await
        .unwrap();
    assert!(handle_b.is_none(), "B 应复用 A 已有内容的待决录制");
    assert!(
        !entry_a.is_pending_auto(),
        "B 复用后必须在同一临界区移交/清除 A 的待决归属"
    );
    assert_eq!(
        std::fs::read_dir(&log_dir).unwrap().count(),
        1,
        "复用待决录制期间不得新建第二个文件"
    );

    // 3. A 随后执行取消清理：不得摘除或停掉 B 正在复用的录制，也不得发 stopped/error 事件。
    events.lock().unwrap().clear();
    stop_auto_log_on_failure(state_ref.inner(), &app, sid, Some(handle_a)).await;
    assert!(
        state_ref
            .logs
            .lock()
            .unwrap()
            .get(sid)
            .is_some_and(|cur| Arc::ptr_eq(cur, &entry_a) && cur.active()),
        "A 的取消清理绝不得停掉或摘除 B 复用的自动录制"
    );
    assert!(
        events.lock().unwrap().is_empty(),
        "归属已移交后 A 的取消清理不得发射 log:state 事件: {:?}",
        events.lock().unwrap()
    );

    // 4. 即便 B 之后失败，复用来的已有内容录制仍保留；后续连接成功继续写入同一录像文件。
    stop_auto_log_on_failure(state_ref.inner(), &app, sid, handle_b).await;
    assert!(
        state_ref
            .logs
            .lock()
            .unwrap()
            .get(sid)
            .is_some_and(|cur| Arc::ptr_eq(cur, &entry_a) && cur.active()),
        "复用的已有内容录制在重连失败后仍须保留"
    );

    record_session_connected(&app, sid, "root@10.0.0.9");
    record_session_log(&app, sid, "continued-from-conn-b\r\n");

    let stopped = invoke(
        &app,
        state_ref.inner(),
        "log:stop",
        json!({ "sessionId": sid }),
    )
    .await;
    assert_eq!(stopped["ok"], json!(true), "最终手动停录应成功: {stopped}");
    assert!(file_a.exists(), "录像文件应保留在磁盘");
    let content = std::fs::read_to_string(&file_a).unwrap();
    assert!(
        content.contains("welcome-from-conn-a"),
        "同一录像应保留 A 的欢迎输出: {content}"
    );
    assert!(
        content.contains("已重新连接"),
        "同一录像应包含重连标记: {content}"
    );
    assert!(
        content.contains("continued-from-conn-b"),
        "同一录像应包含 B 续写的输出: {content}"
    );

    std::fs::remove_dir_all(&root).ok();
}

/// 时序回归 2（Sol review #10）：
/// 欢迎输出已排队进入日志通道但写线程尚未消费时：
/// 1) 新连接 B 重连必须按已入队内容严格复用原待决条目、续写同一个录像文件，绝不得拆成两份，
///    且放行写线程并停止后验证排空落盘；
/// 2) 失败清理路径 `stop_auto_log_on_failure` 同样在排空后判定，保留已排队输出；
/// 3) 真正无内容（既无已落盘也无已入队）的待决空录制被替换时，排空后仍会被正常清理删除。
#[tokio::test]
async fn queued_welcome_output_not_deleted_when_replaced_or_stopped_before_worker_consumes() {
    use super::{start_auto_log, stop_auto_log_on_failure};
    use crate::commands::{record_session_connected, record_session_log};
    use std::sync::atomic::AtomicBool;
    use std::time::Duration;
    use tauri::Manager;

    let root = std::env::temp_dir().join(format!(
        "nb-log-queued-drain-race-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    let log_dir = root.join("logs");
    std::fs::create_dir_all(&log_dir).unwrap();
    let mut state = AppState::for_test(root.clone());
    state.test_mode = false;
    state
        .store
        .save_settings(&json!({ "sessionLog": { "dir": log_dir.to_string_lossy() } }))
        .unwrap();

    let app = tauri::test::mock_builder()
        .manage(state)
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .expect("mock app")
        .handle()
        .clone();
    let events = log_state_events(&app);
    let state_ref = app.state::<AppState>();
    let host = json!({
        "name": "drain-host",
        "host": "10.0.0.10",
        "port": 22,
        "username": "root",
        "sessionLog": "always"
    });

    // === 场景 2A：欢迎输出已入队但写线程未消费 → 重连严格复用同一文件续写，并验证排空 ===
    let sid_reuse = "term-queued-reuse";
    let token_a = AtomicBool::new(false);
    let handle_a = start_auto_log(state_ref.inner(), &app, sid_reuse, &host, &token_a)
        .await
        .unwrap()
        .expect("A 应创建待决自动录制");
    let entry_a = state_ref
        .logs
        .lock()
        .unwrap()
        .get(sid_reuse)
        .cloned()
        .unwrap();
    let file_a = entry_a.file.clone();
    record_session_connected(&app, sid_reuse, "root@10.0.0.10");

    // 确定性暂停 A 的写线程，再把欢迎输出入队，保证写线程尚未消费。
    let (worker_paused, release_worker) = entry_a.pause_worker();
    worker_paused
        .recv_timeout(Duration::from_secs(2))
        .expect("写线程应停在测试屏障点");
    record_session_log(&app, sid_reuse, "queued-welcome-before-worker\r\n");
    assert!(
        !entry_a.has_content(),
        "写线程被暂停未消费前，has_content 必须仍为 false"
    );
    assert!(
        entry_a.has_content_or_queued(),
        "欢迎输出成功入队后，has_content_or_queued 必须立即为 true"
    );

    // 新连接 B 重连到达：即使 A 的写线程仍被暂停未消费，也必须严格复用同一条目，绝不得拆成两份录制。
    events.lock().unwrap().clear();
    let token_b = AtomicBool::new(false);
    let handle_b = start_auto_log(state_ref.inner(), &app, sid_reuse, &host, &token_b)
        .await
        .unwrap();
    assert!(
        handle_b.is_none(),
        "欢迎输出已入队时重连 B 必须复用原录制而非新建第二份"
    );
    assert!(
        !entry_a.is_pending_auto(),
        "复用后必须在同一临界区内清除 A 的待决归属"
    );
    assert!(
        state_ref
            .logs
            .lock()
            .unwrap()
            .get(sid_reuse)
            .is_some_and(|cur| Arc::ptr_eq(cur, &entry_a) && cur.active()),
        "state.logs 必须继续指向原录制条目 A"
    );
    assert!(
        !entry_a.has_content(),
        "复用决策应早于写线程消费完成（写线程此时仍停在屏障点）"
    );
    assert_eq!(
        std::fs::read_dir(&log_dir).unwrap().count(),
        1,
        "严格同一文件续写：目录内绝不得创建第二个录像文件"
    );
    assert!(
        events.lock().unwrap().is_empty(),
        "复用已有录制不应发射重复的 auto 事件: {:?}",
        events.lock().unwrap()
    );

    // A 迟到的取消/失败清理不得摘除或停掉 B 复用的录制，也不得发事件。
    stop_auto_log_on_failure(state_ref.inner(), &app, sid_reuse, Some(handle_a)).await;
    assert!(
        state_ref
            .logs
            .lock()
            .unwrap()
            .get(sid_reuse)
            .is_some_and(|cur| Arc::ptr_eq(cur, &entry_a) && cur.active()),
        "A 迟到清理不得停掉或摘除 B 复用的录制"
    );
    assert!(
        events.lock().unwrap().is_empty(),
        "归属已移交后 A 的清理不得发射 log:state 事件"
    );

    // B 建连并产生续写输出（仍在写线程排空前入队），随后放行写线程并通过 log:stop 彻底排空。
    record_session_connected(&app, sid_reuse, "root@10.0.0.10");
    record_session_log(&app, sid_reuse, "continued-from-conn-b\r\n");
    drop(release_worker);

    let stopped = invoke(
        &app,
        state_ref.inner(),
        "log:stop",
        json!({ "sessionId": sid_reuse }),
    )
    .await;
    assert_eq!(stopped["ok"], json!(true), "停录排空应成功: {stopped}");
    assert_eq!(
        stopped["data"]["file"],
        json!(file_a.to_string_lossy()),
        "停录返回文件必须仍是同一份录像"
    );
    assert!(
        entry_a.has_content(),
        "写线程排空完成后，has_content 必须为 true"
    );
    assert_eq!(
        std::fs::read_dir(&log_dir).unwrap().count(),
        1,
        "排空结束后目录内仍必须只有同一份录像文件"
    );
    let content_a = std::fs::read_to_string(&file_a).unwrap();
    assert!(
        content_a.contains("queued-welcome-before-worker"),
        "同一份录像必须包含排空落盘的 A 欢迎输出: {content_a}"
    );
    assert!(
        content_a.contains("已重新连接"),
        "同一份录像必须包含重连标记: {content_a}"
    );
    assert!(
        content_a.contains("continued-from-conn-b"),
        "同一份录像必须包含 B 的续写输出: {content_a}"
    );

    // === 场景 2B：失败清理路径同样在排空后判定，避免误删已排队输出 ===
    let sid_cancel = "term-queued-cancel";
    let token_c = AtomicBool::new(false);
    let handle_c = start_auto_log(state_ref.inner(), &app, sid_cancel, &host, &token_c)
        .await
        .unwrap()
        .expect("C 应创建待决自动录制");
    let entry_c = state_ref
        .logs
        .lock()
        .unwrap()
        .get(sid_cancel)
        .cloned()
        .unwrap();
    let file_c = entry_c.file.clone();

    let (paused_c, release_c) = entry_c.pause_worker();
    paused_c
        .recv_timeout(Duration::from_secs(2))
        .expect("写线程应停在测试屏障点");
    entry_c
        .record(chrono::Local::now(), "queued-welcome-on-cancel\r\n")
        .unwrap();
    assert!(!entry_c.has_content());

    let app_c = app.clone();
    let cancel_task = tokio::spawn(async move {
        let state_c = app_c.state::<AppState>();
        stop_auto_log_on_failure(state_c.inner(), &app_c, sid_cancel, Some(handle_c)).await;
    });
    for _ in 0..400 {
        if !state_ref.logs.lock().unwrap().contains_key(sid_cancel) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(
        !state_ref.logs.lock().unwrap().contains_key(sid_cancel),
        "取消清理应已摘表并等待写线程排空"
    );
    drop(release_c);
    cancel_task.await.unwrap();

    assert!(entry_c.has_content(), "排空后 has_content 应为 true");
    assert!(
        file_c.exists(),
        "排空落盘后取消清理不得删除含欢迎输出的录像"
    );
    let content_c = std::fs::read_to_string(&file_c).unwrap();
    assert!(
        content_c.contains("queued-welcome-on-cancel"),
        "取消清理保留的文件必须包含排空落盘的欢迎输出: {content_c}"
    );

    // === 场景 2C：真正无内容的待决录制被替换时，排空后仍应删除空文件 ===
    let sid_empty = "term-empty-replace";
    let token_e1 = AtomicBool::new(false);
    let handle_e1 = start_auto_log(state_ref.inner(), &app, sid_empty, &host, &token_e1)
        .await
        .unwrap()
        .expect("E1 应创建空待决录制");
    let file_e1 = state_ref
        .logs
        .lock()
        .unwrap()
        .get(sid_empty)
        .unwrap()
        .file
        .clone();

    let token_e2 = AtomicBool::new(false);
    let handle_e2 = start_auto_log(state_ref.inner(), &app, sid_empty, &host, &token_e2)
        .await
        .unwrap()
        .expect("E2 应替换无内容的待决录制");
    assert!(
        !file_e1.exists(),
        "真正无内容的被替换待决录制在排空后应删除空文件"
    );

    drop(handle_e1);
    stop_auto_log_on_failure(state_ref.inner(), &app, sid_empty, Some(handle_e2)).await;
    std::fs::remove_dir_all(&root).ok();
}

/// 时序回归 3（Sol review #10）：
/// 1) 每次状态迁移在 `state.logs` 临界区内分配严格单调的 `seq`（auto A < auto B < stopped < manual started），
///    且 IPC 响应与 `log:state` 事件携带同一 `seq`，供前端丢弃乱序迟到的旧 `auto` 事件；
/// 2) 当 A 在排空前一代空录制期间已被 B 替换，A 恢复后不得补发旧 `auto` 事件，也不得覆写 B 的 `log_hosts`。
#[tokio::test]
async fn auto_log_state_seq_is_monotonic_and_superseded_auto_skips_stale_emit() {
    use super::{start_auto_log, stop_auto_log_on_failure};
    use std::sync::atomic::AtomicBool;
    use std::time::Duration;
    use tauri::Manager;

    let root = std::env::temp_dir().join(format!(
        "nb-log-seq-order-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    let log_dir = root.join("logs");
    std::fs::create_dir_all(&log_dir).unwrap();
    let mut state = AppState::for_test(root.clone());
    state.test_mode = false;
    state
        .store
        .save_settings(&json!({ "sessionLog": { "dir": log_dir.to_string_lossy() } }))
        .unwrap();

    let app = tauri::test::mock_builder()
        .manage(state)
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .expect("mock app")
        .handle()
        .clone();
    let events = log_state_events(&app);
    let state_ref = app.state::<AppState>();

    // --- Part 1: 单调 seq 覆盖 auto A -> auto B -> log:stop -> manual log:start -> log:status ---
    let sid_seq = "term-seq-order";
    let host_a = json!({
        "name": "host-a",
        "host": "10.0.0.21",
        "port": 22,
        "username": "root",
        "sessionLog": "always"
    });
    let host_b = json!({
        "name": "host-b",
        "host": "10.0.0.22",
        "port": 22,
        "username": "root",
        "sessionLog": "always"
    });

    let tok_a = AtomicBool::new(false);
    let handle_a = start_auto_log(state_ref.inner(), &app, sid_seq, &host_a, &tok_a)
        .await
        .unwrap()
        .expect("A 应新建自动录制");
    let tok_b = AtomicBool::new(false);
    let handle_b = start_auto_log(state_ref.inner(), &app, sid_seq, &host_b, &tok_b)
        .await
        .unwrap()
        .expect("B 应替换空待决录制 A");
    let file_b = state_ref
        .logs
        .lock()
        .unwrap()
        .get(sid_seq)
        .unwrap()
        .file
        .clone();

    let stopped_b = invoke(
        &app,
        state_ref.inner(),
        "log:stop",
        json!({ "sessionId": sid_seq }),
    )
    .await;
    assert_eq!(stopped_b["ok"], json!(true));
    let started_c = invoke(
        &app,
        state_ref.inner(),
        "log:start",
        json!({ "sessionId": sid_seq, "hostLabel": "host-c", "format": "cast" }),
    )
    .await;
    assert_eq!(started_c["ok"], json!(true));
    let status_c = invoke(
        &app,
        state_ref.inner(),
        "log:status",
        json!({ "sessionId": sid_seq }),
    )
    .await;
    assert_eq!(status_c["ok"], json!(true));

    let evs: Vec<Value> = events.lock().unwrap().clone();
    assert_eq!(
        evs.len(),
        4,
        "预期 4 条状态事件(auto A/B, stopped B, started C): {evs:?}"
    );
    let seq_a = evs[0]["seq"].as_u64().expect("auto A 应携带 seq");
    let seq_b = evs[1]["seq"].as_u64().expect("auto B 应携带 seq");
    let seq_stop_b = evs[2]["seq"].as_u64().expect("stopped B 应携带 seq");
    let seq_start_c = evs[3]["seq"].as_u64().expect("started C 应携带 seq");
    assert_eq!(evs[0]["reason"], json!("auto"));
    assert_eq!(evs[1]["reason"], json!("auto"));
    assert_eq!(evs[1]["file"], json!(file_b.to_string_lossy()));
    assert_eq!(evs[2]["reason"], json!("stopped"));
    assert_eq!(evs[3]["reason"], json!("started"));
    assert!(
        seq_a < seq_b,
        "B 的 auto seq 必须严格大于 A: {seq_a} vs {seq_b}"
    );
    assert!(seq_b < seq_stop_b, "stopped B 的 seq 必须严格大于 auto B");
    assert!(
        seq_stop_b < seq_start_c,
        "manual started C 的 seq 必须严格大于 stopped B"
    );
    assert_eq!(stopped_b["data"]["seq"], json!(seq_stop_b));
    assert_eq!(started_c["data"]["seq"], json!(seq_start_c));
    assert_eq!(status_c["data"]["seq"], json!(seq_start_c));

    drop(handle_a);
    drop(handle_b);
    let _ = invoke(
        &app,
        state_ref.inner(),
        "log:stop",
        json!({ "sessionId": sid_seq }),
    )
    .await;

    // --- Part 2: A 停在排空前代空录制时已被 B 替换 → A 不得再发旧 auto 事件或覆写 log_hosts ---
    let sid_race = "term-superseded-before-emit";
    let tok_0 = AtomicBool::new(false);
    let handle_0 = start_auto_log(state_ref.inner(), &app, sid_race, &host_a, &tok_0)
        .await
        .unwrap()
        .expect("第 0 代应创建空待决录制");
    let entry_0 = state_ref
        .logs
        .lock()
        .unwrap()
        .get(sid_race)
        .cloned()
        .unwrap();
    let (paused_0, release_0) = entry_0.pause_worker();
    paused_0
        .recv_timeout(Duration::from_secs(2))
        .expect("第 0 代写线程应停在测试屏障点");

    events.lock().unwrap().clear();
    let app_a = app.clone();
    let host_a_clone = host_a.clone();
    let task_a = tokio::spawn(async move {
        let st = app_a.state::<AppState>();
        let tok = AtomicBool::new(false);
        start_auto_log(st.inner(), &app_a, sid_race, &host_a_clone, &tok).await
    });

    // 等 A 把 entry_0 替换成 entry_A 并阻塞在 entry_0.stop() 排空处。
    let mut entry_a_opt = None;
    for _ in 0..400 {
        let cur = state_ref.logs.lock().unwrap().get(sid_race).cloned();
        if let Some(cur) = cur {
            if !Arc::ptr_eq(&cur, &entry_0) {
                entry_a_opt = Some(cur);
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let entry_a = entry_a_opt.expect("A 应已入表并等待排空第 0 代");
    let file_a = entry_a.file.clone();

    // 在 A 尚未发射 auto 事件前，B 抢先替换空待决 A 并发射 B 的 auto 事件。
    let tok_b2 = AtomicBool::new(false);
    let handle_b2 = start_auto_log(state_ref.inner(), &app, sid_race, &host_b, &tok_b2)
        .await
        .unwrap()
        .expect("B 应替换空待决录制 A");
    let file_b2 = state_ref
        .logs
        .lock()
        .unwrap()
        .get(sid_race)
        .unwrap()
        .file
        .clone();

    // 放行第 0 代写线程，让 A 收尾返回。
    drop(release_0);
    let handle_a2 = task_a
        .await
        .unwrap()
        .unwrap()
        .expect("A 替换第 0 代后应返回自身句柄");

    let race_evs: Vec<Value> = events.lock().unwrap().clone();
    assert_eq!(
        race_evs.len(),
        1,
        "A 已被 B 替换，不得在 B 之后再补发旧 auto 事件: {race_evs:?}"
    );
    assert_eq!(race_evs[0]["reason"], json!("auto"));
    assert_eq!(race_evs[0]["file"], json!(file_b2.to_string_lossy()));
    assert_ne!(race_evs[0]["file"], json!(file_a.to_string_lossy()));
    assert_eq!(
        state_ref
            .log_hosts
            .lock()
            .unwrap()
            .get(sid_race)
            .map(|m| m.name.as_str()),
        Some("host-b"),
        "过期 A 收尾不得覆写新代 B 的 log_hosts"
    );

    drop(handle_0);
    stop_auto_log_on_failure(state_ref.inner(), &app, sid_race, Some(handle_a2)).await;
    stop_auto_log_on_failure(state_ref.inner(), &app, sid_race, Some(handle_b2)).await;
    std::fs::remove_dir_all(&root).ok();
}

/// 锁重入回归（Sol review #10）：
/// `log:state` 事件必须在释放 `state.logs` / `state.log_hosts` 之后发射；
/// 同步事件监听器在回调内立即重入读取 `state.logs` 与 `state.log_hosts` 绝不得死锁。
#[tokio::test]
async fn emit_log_state_allows_reentrant_state_access_without_deadlock() {
    use super::{log_error_callback, start_auto_log, stop_auto_log_on_failure};
    use std::sync::atomic::AtomicBool;
    use std::time::Duration;
    use tauri::Manager;

    let root = std::env::temp_dir().join(format!(
        "nb-log-no-reentrant-lock-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    let log_dir = root.join("logs");
    std::fs::create_dir_all(&log_dir).unwrap();
    let mut state = AppState::for_test(root.clone());
    state.test_mode = false;
    state
        .store
        .save_settings(&json!({ "sessionLog": { "dir": log_dir.to_string_lossy() } }))
        .unwrap();

    let app = tauri::test::mock_builder()
        .manage(state)
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .expect("mock app")
        .handle()
        .clone();

    // 注册同步重入监听器：每次收到 log:state 都立刻尝试获取 state.logs 与 state.log_hosts 锁。
    let observed_seqs: Arc<StdMutex<Vec<(String, u64)>>> = Default::default();
    let seqs_sink = observed_seqs.clone();
    let listener_app = app.clone();
    app.listen("log__state", move |ev| {
        let state = listener_app.state::<AppState>();
        let _logs = state.logs.lock().unwrap();
        let _hosts = state.log_hosts.lock().unwrap();
        if let Ok(payload) = serde_json::from_str::<Value>(ev.payload()) {
            let reason = payload["reason"].as_str().unwrap_or("").to_string();
            let seq = payload["seq"].as_u64().unwrap_or(0);
            seqs_sink.lock().unwrap().push((reason, seq));
        }
    });

    let run = async {
        let state_ref = app.state::<AppState>();
        let sid = "term-reentrant-lock-check";
        let host = json!({
            "name": "reentrant-host",
            "host": "10.0.0.30",
            "port": 22,
            "username": "root",
            "sessionLog": "always"
        });

        let tok = AtomicBool::new(false);
        let handle = start_auto_log(state_ref.inner(), &app, sid, &host, &tok)
            .await
            .unwrap()
            .expect("自动录制应创建");
        stop_auto_log_on_failure(state_ref.inner(), &app, sid, Some(handle)).await;

        let started = invoke(
            &app,
            state_ref.inner(),
            "log:start",
            json!({ "sessionId": sid, "hostLabel": "manual-host", "format": "cast" }),
        )
        .await;
        assert_eq!(started["ok"], json!(true));
        let manual_file = PathBuf::from(started["data"]["file"].as_str().unwrap());

        let cb = log_error_callback(app.clone(), sid.to_string(), manual_file, "cast");
        cb("模拟写入错误".to_string());

        let stopped = invoke(
            &app,
            state_ref.inner(),
            "log:stop",
            json!({ "sessionId": sid }),
        )
        .await;
        assert_eq!(stopped["ok"], json!(true));
    };

    tokio::time::timeout(Duration::from_secs(5), run)
        .await
        .expect("log:state 同步重入监听器绝不得因持锁发射而死锁");

    let seqs = observed_seqs.lock().unwrap().clone();
    let reasons: Vec<&str> = seqs.iter().map(|(r, _)| r.as_str()).collect();
    assert_eq!(
        reasons,
        vec!["auto", "stopped", "started", "error", "stopped"],
        "应依次观测到所有事件: {seqs:?}"
    );
    for pair in seqs.windows(2) {
        assert!(
            pair[0].1 > 0 && pair[0].1 < pair[1].1,
            "重入监听器观测到的事件 seq 必须严格递增: {seqs:?}"
        );
    }

    std::fs::remove_dir_all(&root).ok();
}
