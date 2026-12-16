//! `commands.rs` IPC 黑盒契约测试:直接驱动真实分发 `nebula_invoke_generic`
//! (与 Wry 入口 `nebula_invoke` 共用同一份 match 实现),不碰窗口/对话框/真实网络。
//!
//! 覆盖:
//! - 未知 channel 的错误信封(`{ok:false,error:"IPC 通道未授权: …"}`);
//! - `hosts:*` / `settings:*` / `sessionLog:*` 核心分发契约、参数校验失败信封;
//! - 只读调用不改状态、活跃录制护栏、本地路径与外链协议守卫。
#![cfg(not(windows))]

use nebulashell_lib::commands::{nebula_invoke_generic, AppState};
use nebulashell_lib::config::Store;
use nebulashell_lib::forward::ForwardService;
use nebulashell_lib::session_log::{LogEntry, LogFormat};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

const BUSY_TEXT: &str = "该录像正在录制中，请先停止录制";

fn mock_app() -> tauri::AppHandle<tauri::test::MockRuntime> {
    tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .expect("mock app")
        .handle()
        .clone()
}

fn mock_state(tag: &str) -> (AppState, PathBuf) {
    let dir = std::env::temp_dir().join(format!(
        "nb-ipc-{tag}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let store = Arc::new(Store::load_plain(dir.clone()));
    let remote_targets = nebulashell_lib::ssh::RemoteTargets::default();
    let ssh = Arc::new(nebulashell_lib::ssh::SshService::new(
        store.clone(),
        remote_targets.clone(),
    ));
    let state = AppState {
        store: store.clone(),
        ssh: ssh.clone(),
        rdp: nebulashell_lib::rdp::RdpService::new(store.clone(), ssh.clone()),
        vnc: nebulashell_lib::vnc::VncService::new(store.clone(), ssh.clone()),
        forwards: ForwardService::new(remote_targets),
        transfers: Arc::new(nebulashell_lib::transfer::TransferManager::new(
            ssh.clone(),
            dir.join("ledger"),
        )),
        transfer_aborts: Arc::new(Mutex::new(HashMap::new())),
        force_exit: std::sync::atomic::AtomicBool::new(false),
        monitors: Mutex::new(HashMap::new()),
        logs: Mutex::new(HashMap::new()),
        log_hosts: Mutex::new(HashMap::new()),
        ai_aborts: Arc::new(Mutex::new(HashMap::new())),
        batch_aborts: Arc::new(Mutex::new(HashMap::new())),
        test_results: Arc::new(Mutex::new(HashMap::new())),
        test_mode: true,
        ai_threads: Arc::new(nebulashell_lib::ai_threads::AiThreads::load(
            dir.join("threads"),
        )),
        updater: Default::default(),
    };
    (state, dir)
}

/// 把录像目录钉到临时目录(必须 test_mode=false:test_mode 下目录强制隔离到
/// 进程级临时目录,并发用例会互相踩)。
fn pin_log_dir(state: &mut AppState, dir: &Path) {
    state.test_mode = false;
    let r = state
        .store
        .save_settings(&json!({ "sessionLog": { "dir": dir.to_string_lossy() } }))
        .unwrap();
    assert_eq!(r["sessionLog"]["dir"], json!(dir.to_string_lossy()));
}

async fn invoke(
    app: &tauri::AppHandle<tauri::test::MockRuntime>,
    state: &AppState,
    channel: &str,
    payload: Value,
) -> Value {
    nebula_invoke_generic(app.clone(), state, channel.to_string(), payload)
        .await
        .unwrap_or_else(|e| panic!("{channel} 不应走 Err 通道: {e}"))
}

async fn invoke_result(
    app: &tauri::AppHandle<tauri::test::MockRuntime>,
    state: &AppState,
    channel: &str,
    payload: Value,
) -> Result<Value, String> {
    nebula_invoke_generic(app.clone(), state, channel.to_string(), payload).await
}

#[tokio::test]
async fn unknown_channel_returns_unauthorized_envelope() {
    let app = mock_app();
    let (state, dir) = mock_state("unknown");
    let res = invoke(&app, &state, "definitely:not-a-channel", json!({})).await;
    assert_eq!(res["ok"], json!(false));
    assert_eq!(
        res["error"],
        json!("IPC 通道未授权: definitely:not-a-channel")
    );
    assert!(res.get("data").is_none(), "失败信封不得带 data");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn null_payload_is_normalized_to_empty_object() {
    let app = mock_app();
    let (state, dir) = mock_state("null-payload");
    let res = invoke(&app, &state, "settings:get", Value::Null).await;
    assert_eq!(res["ok"], json!(true));
    assert!(res["data"]["terminal"].is_object());
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn hosts_dispatch_crud_contract() {
    let app = mock_app();
    let (state, dir) = mock_state("hosts");

    let empty = invoke(&app, &state, "hosts:list", json!({})).await;
    assert_eq!(empty["ok"], json!(true));
    assert_eq!(empty["data"].as_array().unwrap().len(), 0);

    let a = invoke(
        &app,
        &state,
        "hosts:save",
        json!({
            "name": "alpha", "host": "10.0.0.1", "port": 2222,
            "username": "root", "authType": "password", "password": "pw-alpha"
        }),
    )
    .await;
    assert_eq!(a["ok"], json!(true), "hosts:save: {a}");
    let id_a = a["data"]["id"].as_str().unwrap().to_string();
    assert!(
        a["data"]["password"].is_null(),
        "公共形态不得回传明文口令: {a}"
    );
    let b = invoke(
        &app,
        &state,
        "hosts:save",
        json!({ "name": "beta", "host": "10.0.0.2", "username": "ops" }),
    )
    .await;
    let id_b = b["data"]["id"].as_str().unwrap().to_string();

    let listed = invoke(&app, &state, "hosts:list", json!({})).await;
    assert_eq!(listed["data"].as_array().unwrap().len(), 2);

    // clone:副本紧随原主机之后
    let cloned = invoke(&app, &state, "hosts:clone", json!({ "id": id_a })).await;
    assert_eq!(cloned["ok"], json!(true), "hosts:clone: {cloned}");
    assert_eq!(cloned["data"]["name"], json!("alpha 副本"));
    let id_c = cloned["data"]["id"].as_str().unwrap().to_string();
    assert_ne!(id_c, id_a);
    let order: Vec<String> = {
        let r = invoke(&app, &state, "hosts:list", json!({})).await;
        r["data"]
            .as_array()
            .unwrap()
            .iter()
            .map(|h| h["id"].as_str().unwrap().to_string())
            .collect()
    };
    assert_eq!(order, vec![id_a.clone(), id_c.clone(), id_b.clone()]);

    // reorder:按 orderedIds 落盘
    let reordered = invoke(
        &app,
        &state,
        "hosts:reorder",
        json!({ "orderedIds": [id_b, id_a, id_c] }),
    )
    .await;
    assert_eq!(reordered["ok"], json!(true), "hosts:reorder: {reordered}");
    assert_eq!(reordered["data"]["count"], json!(3));
    let order: Vec<String> = {
        let r = invoke(&app, &state, "hosts:list", json!({})).await;
        r["data"]
            .as_array()
            .unwrap()
            .iter()
            .map(|h| h["id"].as_str().unwrap().to_string())
            .collect()
    };
    assert_eq!(order, vec![id_b.clone(), id_a.clone(), id_c.clone()]);

    // bulkUpdate:分组 + 标签;CDN 主机返回 skipped
    let updated = invoke(
        &app,
        &state,
        "hosts:bulkUpdate",
        json!({
            "ids": [id_a, "ghost"],
            "patch": { "group": "prod", "addTags": ["web", "web", " "] }
        }),
    )
    .await;
    assert_eq!(updated["ok"], json!(true), "hosts:bulkUpdate: {updated}");
    assert_eq!(updated["data"]["updated"], json!(1));
    assert_eq!(updated["data"]["skipped"][0]["id"], json!("ghost"));
    let row = invoke(
        &app,
        &state,
        "hosts:revealSecret",
        json!({ "id": id_a, "field": "password" }),
    )
    .await;
    assert_eq!(row["ok"], json!(true));
    assert_eq!(
        row["data"]["value"],
        json!("pw-alpha"),
        "凭据按需揭示应取回明文"
    );
    let detail = state.store.host_full(&id_a).unwrap();
    assert_eq!(detail["group"], json!("prod"));
    assert_eq!(detail["tags"], json!(["web"]));

    // bulkDelete + delete
    let bulk = invoke(
        &app,
        &state,
        "hosts:bulkDelete",
        json!({ "ids": [id_a, id_c, "ghost"] }),
    )
    .await;
    assert_eq!(bulk["ok"], json!(true), "hosts:bulkDelete: {bulk}");
    assert_eq!(bulk["data"]["deleted"], json!(2));
    let one = invoke(&app, &state, "hosts:delete", json!({ "id": id_b })).await;
    assert_eq!(one["ok"], json!(true));
    assert_eq!(one["data"], json!(1));
    let left = invoke(&app, &state, "hosts:list", json!({})).await;
    assert_eq!(left["data"].as_array().unwrap().len(), 0);
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn hosts_validation_failure_envelopes() {
    let app = mock_app();
    let (state, dir) = mock_state("hosts-val");

    let bad_save = invoke(&app, &state, "hosts:save", json!({ "name": "x" })).await;
    assert_eq!(bad_save["ok"], json!(false));
    assert_eq!(bad_save["error"], json!("主机地址不能为空"));

    let bad_reorder = invoke(&app, &state, "hosts:reorder", json!({})).await;
    assert_eq!(bad_reorder["ok"], json!(false));
    assert_eq!(bad_reorder["error"], json!("orderedIds 不能为空"));

    for channel in ["hosts:bulkUpdate", "hosts:bulkDelete"] {
        let bad = invoke(&app, &state, channel, json!({ "ids": [] })).await;
        assert_eq!(bad["ok"], json!(false), "{channel}");
        assert_eq!(bad["error"], json!("请先选择主机"), "{channel}");
    }

    let bad_field = invoke(
        &app,
        &state,
        "hosts:revealSecret",
        json!({ "id": "x", "field": "privateKey" }),
    )
    .await;
    assert_eq!(bad_field["ok"], json!(false));
    assert_eq!(bad_field["error"], json!("不支持的凭据字段"));

    let no_such = invoke(&app, &state, "hosts:clone", json!({ "id": "nope" })).await;
    assert_eq!(no_such["ok"], json!(false));
    assert!(
        no_such["error"].as_str().unwrap().contains("主机不存在"),
        "clone 不存在主机应返回失败信封: {no_such}"
    );

    // 删除不存在的主机是幂等的:返回删除条数 0 而不是报错
    let deleted = invoke(&app, &state, "hosts:delete", json!({ "id": "nope" })).await;
    assert_eq!(deleted["ok"], json!(true));
    assert_eq!(deleted["data"], json!(0));
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn settings_get_save_roundtrip_and_validation_envelopes() {
    let app = mock_app();
    let (state, dir) = mock_state("settings");

    // 只读:get 不改配置
    let before = state.store.data.lock().unwrap().clone();
    let got = invoke(&app, &state, "settings:get", json!({})).await;
    assert_eq!(got["ok"], json!(true));
    assert_eq!(
        *state.store.data.lock().unwrap(),
        before,
        "settings:get 不得改状态"
    );

    // 写入并被写端钳制
    let saved = invoke(
        &app,
        &state,
        "settings:save",
        json!({
            "terminal": { "fontSize": 999, "scrollback": 5, "theme": "light" },
            "sessionLog": { "format": "raw", "timestamps": true }
        }),
    )
    .await;
    assert_eq!(saved["ok"], json!(true), "settings:save: {saved}");
    assert_eq!(saved["data"]["terminal"]["fontSize"], json!(20.0));
    assert_eq!(saved["data"]["terminal"]["scrollback"], json!(1000.0));
    assert_eq!(saved["data"]["sessionLog"]["format"], json!("raw"));

    let reread = invoke(&app, &state, "settings:get", json!({})).await;
    assert_eq!(reread["data"]["terminal"]["fontSize"], json!(20.0));
    assert_eq!(reread["data"]["terminal"]["theme"], json!("light"));
    assert_eq!(reread["data"]["sessionLog"]["format"], json!("raw"));

    // 参数校验失败:一律 {ok:false, error}
    let rel_dir = invoke(
        &app,
        &state,
        "settings:save",
        json!({ "sessionLog": { "dir": "relative/path" } }),
    )
    .await;
    assert_eq!(rel_dir["ok"], json!(false));
    assert_eq!(rel_dir["error"], json!("录像目录必须是绝对路径"));

    let bad_format = invoke(
        &app,
        &state,
        "settings:save",
        json!({ "sessionLog": { "format": "mp4" } }),
    )
    .await;
    assert_eq!(bad_format["ok"], json!(false));
    assert!(
        bad_format["error"]
            .as_str()
            .unwrap()
            .contains("录制格式只支持"),
        "非法 format 应被拒: {bad_format}"
    );
    // 失败写入不破坏已保存值
    let still = invoke(&app, &state, "settings:get", json!({})).await;
    assert_eq!(still["data"]["sessionLog"]["format"], json!("raw"));
    std::fs::remove_dir_all(&dir).ok();
}

fn write_cast(path: &Path) {
    std::fs::write(
        path,
        "{\"version\": 2, \"width\": 80, \"height\": 24}\n[0.1, \"o\", \"hi\"]\n",
    )
    .unwrap();
}

#[tokio::test]
async fn session_log_dispatch_list_read_rename_delete() {
    let app = mock_app();
    let (mut state, dir) = mock_state("session-log");
    let logs = dir.join("logs");
    std::fs::create_dir_all(&logs).unwrap();
    pin_log_dir(&mut state, &logs);
    let cast = logs.join("web_1.cast");
    write_cast(&cast);

    // list:返回目录 + 扫描条目
    let listed = invoke(&app, &state, "sessionLog:list", json!({})).await;
    assert_eq!(listed["ok"], json!(true), "sessionLog:list: {listed}");
    assert_eq!(listed["data"]["dir"], json!(logs.to_string_lossy()));
    assert_eq!(listed["data"]["items"][0]["name"], json!("web_1.cast"));

    // readCast 校验
    let empty = invoke(&app, &state, "sessionLog:readCast", json!({})).await;
    assert_eq!(empty["ok"], json!(false));
    assert_eq!(empty["error"], json!("缺少录像路径"));
    let wrong_ext = invoke(
        &app,
        &state,
        "sessionLog:readCast",
        json!({ "path": logs.join("not.txt").to_string_lossy() }),
    )
    .await;
    assert_eq!(wrong_ext["ok"], json!(false));
    assert_eq!(wrong_ext["error"], json!("只能打开 .cast 录像文件"));
    let read = invoke(
        &app,
        &state,
        "sessionLog:readCast",
        json!({ "path": cast.to_string_lossy() }),
    )
    .await;
    assert_eq!(read["ok"], json!(true), "sessionLog:readCast: {read}");
    assert_eq!(read["data"]["header"]["version"], json!(2));

    // renameCast:成功 → 新路径回传、旧名消失
    let renamed = invoke(
        &app,
        &state,
        "sessionLog:renameCast",
        json!({ "path": cast.to_string_lossy(), "newName": "web_renamed.cast" }),
    )
    .await;
    assert_eq!(
        renamed["ok"],
        json!(true),
        "sessionLog:renameCast: {renamed}"
    );
    assert_eq!(renamed["data"]["name"], json!("web_renamed.cast"));
    let moved = logs.join("web_renamed.cast");
    assert!(moved.exists() && !cast.exists());

    // renameCast:同名与已存在同名都拒绝
    let same = invoke(
        &app,
        &state,
        "sessionLog:renameCast",
        json!({ "path": moved.to_string_lossy(), "newName": "web_renamed.cast" }),
    )
    .await;
    assert_eq!(same["ok"], json!(false));
    assert_eq!(same["error"], json!("新文件名与原名相同"));
    write_cast(&logs.join("other.cast"));
    let clash = invoke(
        &app,
        &state,
        "sessionLog:renameCast",
        json!({ "path": moved.to_string_lossy(), "newName": "other.cast" }),
    )
    .await;
    assert_eq!(clash["ok"], json!(false));
    assert_eq!(clash["error"], json!("同名录像已存在：other.cast"));
    assert!(moved.exists() && logs.join("other.cast").exists());

    // 目录外路径:硬拒绝(Entry 校验走 ? → Err 通道)
    let outside = dir.join("outside.cast");
    write_cast(&outside);
    let escaped = invoke_result(
        &app,
        &state,
        "sessionLog:renameCast",
        json!({ "path": outside.to_string_lossy(), "newName": "x.cast" }),
    )
    .await;
    assert_eq!(escaped.unwrap_err(), "只能操作录像目录内的文件");
    assert!(outside.exists(), "目录外文件不得被触碰");

    // deleteCast:目录内删除成功,再删同一文件报不存在
    let deleted = invoke(
        &app,
        &state,
        "sessionLog:deleteCast",
        json!({ "path": moved.to_string_lossy() }),
    )
    .await;
    assert_eq!(deleted["ok"], json!(true));
    assert_eq!(deleted["data"], json!({ "deleted": true }));
    assert!(!moved.exists());
    let again = invoke_result(
        &app,
        &state,
        "sessionLog:deleteCast",
        json!({ "path": moved.to_string_lossy() }),
    )
    .await;
    assert_eq!(again.unwrap_err(), "录像文件不存在");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn session_log_guard_rejects_mutations_while_recording() {
    let app = mock_app();
    let (mut state, dir) = mock_state("session-log-guard");
    let logs = dir.join("logs");
    std::fs::create_dir_all(&logs).unwrap();
    pin_log_dir(&mut state, &logs);
    let live = logs.join("live.cast");
    write_cast(&live);
    let handle = std::fs::OpenOptions::new()
        .append(true)
        .open(&live)
        .unwrap();
    let entry = LogEntry::new(
        live.clone(),
        handle,
        LogFormat::Cast,
        true,
        false,
        false,
        |_| {},
    )
    .unwrap();
    state
        .logs
        .lock()
        .unwrap()
        .insert("sid-live".into(), entry.clone());

    let raw = json!(live.to_string_lossy());
    let renamed = invoke(
        &app,
        &state,
        "sessionLog:renameCast",
        json!({ "path": raw, "newName": "moved.cast" }),
    )
    .await;
    assert_eq!(renamed["ok"], json!(false));
    assert_eq!(renamed["error"], json!(BUSY_TEXT));
    let deleted = invoke(
        &app,
        &state,
        "sessionLog:deleteCast",
        json!({ "path": raw }),
    )
    .await;
    assert_eq!(deleted["ok"], json!(false));
    assert_eq!(deleted["error"], json!(BUSY_TEXT));
    assert!(live.exists(), "活跃录制期间文件不得被改名/删除");

    // 停止录制后放行
    entry.stop("done").unwrap();
    assert!(!entry.active());
    let deleted = invoke(
        &app,
        &state,
        "sessionLog:deleteCast",
        json!({ "path": raw }),
    )
    .await;
    assert_eq!(deleted["ok"], json!(true), "停止录制后应放行: {deleted}");
    assert!(!live.exists());
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn readonly_channels_do_not_mutate_state() {
    let app = mock_app();
    let (mut state, dir) = mock_state("readonly");
    let logs = dir.join("logs");
    std::fs::create_dir_all(&logs).unwrap();
    pin_log_dir(&mut state, &logs);
    let snapshot = state.store.data.lock().unwrap().clone();
    let dir_listing = |p: &Path| {
        let mut v: Vec<String> = std::fs::read_dir(p)
            .map(|it| {
                it.flatten()
                    .map(|e| e.file_name().to_string_lossy().to_string())
                    .collect()
            })
            .unwrap_or_default();
        v.sort();
        v
    };
    let before_logs = dir_listing(&logs);

    for (channel, payload) in [
        ("hosts:list", json!({})),
        ("settings:get", json!({})),
        ("sessionLog:list", json!({})),
        ("plugins:info", json!({})),
        ("app:info", json!({})),
    ] {
        let res = invoke(&app, &state, channel, payload).await;
        assert_eq!(res["ok"], json!(true), "{channel} 应成功: {res}");
    }
    assert_eq!(
        *state.store.data.lock().unwrap(),
        snapshot,
        "只读通道不得修改配置状态"
    );
    assert_eq!(dir_listing(&logs), before_logs, "只读通道不得散落文件");
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn local_path_and_external_url_guards_reject_bad_input() {
    let app = mock_app();
    let (state, dir) = mock_state("guards");

    // 外链协议守卫:非 http/https 一律拒绝,不派生进程
    for bad in [
        "file:///etc/passwd",
        "javascript:alert(1)",
        "data:text/html,x",
    ] {
        let res = invoke(&app, &state, "app:openExternal", json!({ "url": bad })).await;
        assert_eq!(res["ok"], json!(false), "{bad} 应被拒绝: {res}");
        assert!(
            res["error"]
                .as_str()
                .unwrap()
                .contains("不允许打开外部链接"),
            "{bad}: {res}"
        );
    }

    // 本地路径守卫:相对路径/不存在/空串一律拒绝;test_mode 下合法路径只回显动作
    for bad in ["", "relative/file.txt", "/definitely/not/here.txt"] {
        let res = invoke(&app, &state, "local:reveal", json!({ "path": bad })).await;
        assert_eq!(res["ok"], json!(false), "{bad} 应被拒绝: {res}");
        assert!(res["error"].as_str().unwrap().contains("本地文件不存在"));
    }
    let real = dir.join("artifact.txt");
    std::fs::write(&real, "x").unwrap();
    let ok = invoke(
        &app,
        &state,
        "local:open",
        json!({ "path": real.to_string_lossy() }),
    )
    .await;
    assert_eq!(ok["ok"], json!(true), "合法本地路径: {ok}");
    assert_eq!(ok["data"]["action"], json!("open"));
    assert_eq!(ok["data"]["path"], json!(real.to_string_lossy()));
    std::fs::remove_dir_all(&dir).ok();
}
