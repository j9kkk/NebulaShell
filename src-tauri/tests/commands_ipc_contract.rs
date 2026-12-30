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

fn mock_state_in_dir(dir: PathBuf) -> AppState {
    std::fs::create_dir_all(&dir).unwrap();
    let store = Arc::new(Store::load_plain(dir.clone()));
    let remote_targets = nebulashell_lib::ssh::RemoteTargets::default();
    let ssh = Arc::new(nebulashell_lib::ssh::SshService::new(
        store.clone(),
        remote_targets.clone(),
    ));
    AppState {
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
    }
}

fn mock_state(tag: &str) -> (AppState, PathBuf) {
    let dir = std::env::temp_dir().join(format!(
        "nb-ipc-{tag}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    let state = mock_state_in_dir(dir.clone());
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
    let before = state.store.snapshot();
    let got = invoke(&app, &state, "settings:get", json!({})).await;
    assert_eq!(got["ok"], json!(true));
    assert_eq!(state.store.snapshot(), before, "settings:get 不得改状态");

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
    let snapshot = state.store.snapshot();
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
    assert_eq!(state.store.snapshot(), snapshot, "只读通道不得修改配置状态");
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

// ───────────────────── SFTP statMeta / dirSize 信封契约 ─────────────────────

struct MetaExecSshd;

#[async_trait::async_trait]
impl russh::server::Handler for MetaExecSshd {
    type Error = russh::Error;

    async fn auth_password(
        &mut self,
        _user: &str,
        _password: &str,
    ) -> Result<russh::server::Auth, Self::Error> {
        Ok(russh::server::Auth::Accept)
    }

    async fn channel_open_session(
        &mut self,
        _channel: russh::Channel<russh::server::Msg>,
        _session: &mut russh::server::Session,
    ) -> Result<bool, Self::Error> {
        Ok(true)
    }

    async fn pty_request(
        &mut self,
        channel: russh::ChannelId,
        _term: &str,
        _col_width: u32,
        _row_height: u32,
        _pix_width: u32,
        _pix_height: u32,
        _modes: &[(russh::Pty, u32)],
        session: &mut russh::server::Session,
    ) -> Result<(), Self::Error> {
        session.channel_success(channel);
        Ok(())
    }

    async fn shell_request(
        &mut self,
        channel: russh::ChannelId,
        session: &mut russh::server::Session,
    ) -> Result<(), Self::Error> {
        session.channel_success(channel);
        Ok(())
    }

    async fn exec_request(
        &mut self,
        channel: russh::ChannelId,
        data: &[u8],
        session: &mut russh::server::Session,
    ) -> Result<(), Self::Error> {
        let cmd = String::from_utf8_lossy(data);
        session.channel_success(channel);
        if cmd.starts_with("stat -c") {
            let line = "1700000000\troot:root\t/var/log/a.log\n";
            session.data(channel, russh::CryptoVec::from_slice(line.as_bytes()));
            session.exit_status_request(channel, 0);
        } else if cmd.starts_with("du -sb") && cmd.contains("/var/log") {
            let line = "4096\t/var/log\n";
            session.data(channel, russh::CryptoVec::from_slice(line.as_bytes()));
            session.exit_status_request(channel, 0);
        } else {
            session.exit_status_request(channel, 1);
        }
        session.eof(channel);
        session.close(channel);
        Ok(())
    }
}

async fn start_meta_exec_sshd() -> u16 {
    let config = Arc::new(russh::server::Config {
        keys: vec![russh::keys::key::KeyPair::generate_ed25519()],
        auth_rejection_time: std::time::Duration::from_millis(0),
        auth_rejection_time_initial: Some(std::time::Duration::from_millis(0)),
        ..Default::default()
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let Ok((socket, _)) = listener.accept().await else {
                break;
            };
            tokio::spawn(russh::server::run_stream(
                config.clone(),
                socket,
                MetaExecSshd,
            ));
        }
    });
    port
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sftp_stat_meta_and_dir_size_return_standard_ipc_envelopes() {
    let app = mock_app();
    let (state, dir) = mock_state("sftp-meta-envelope");
    let port = start_meta_exec_sshd().await;
    let sid = "sid-meta-1".to_string();
    state
        .ssh
        .connect(
            app.clone(),
            json!({
                "id": "h-meta",
                "name": "meta",
                "host": "127.0.0.1",
                "port": port,
                "username": "test",
                "password": "***",
                "authType": "password"
            }),
            sid.clone(),
        )
        .await
        .expect("连接 mock sshd 失败");

    // 1. sftp:statMeta 成功路径必须包 { ok: true, data: { entries: [...] } }
    let meta_ok = invoke(
        &app,
        &state,
        "sftp:statMeta",
        json!({ "sessionId": sid, "paths": ["/var/log/a.log"] }),
    )
    .await;
    assert_eq!(meta_ok["ok"], json!(true), "statMeta 成功信封: {meta_ok}");
    assert_eq!(
        meta_ok["data"]["entries"][0]["path"],
        json!("/var/log/a.log")
    );
    assert_eq!(meta_ok["data"]["entries"][0]["owner"], json!("root:root"));
    assert_eq!(
        meta_ok["data"]["entries"][0]["btime"],
        json!(1700000000000u64)
    );

    // 2. sftp:statMeta 空路径 / 缺少 sessionId / 无效会话
    let meta_empty = invoke(
        &app,
        &state,
        "sftp:statMeta",
        json!({ "sessionId": sid, "paths": [] }),
    )
    .await;
    assert_eq!(meta_empty["ok"], json!(true));
    assert_eq!(meta_empty["data"]["entries"], json!([]));

    let meta_no_sid = invoke(
        &app,
        &state,
        "sftp:statMeta",
        json!({ "paths": ["/var/log/a.log"] }),
    )
    .await;
    assert_eq!(meta_no_sid["ok"], json!(false));
    assert_eq!(meta_no_sid["error"], json!("缺少会话 ID"));
    assert!(meta_no_sid.get("data").is_none());

    let meta_unknown_sid = invoke(
        &app,
        &state,
        "sftp:statMeta",
        json!({ "sessionId": "ghost-sid", "paths": ["/var/log/a.log"] }),
    )
    .await;
    assert_eq!(
        meta_unknown_sid["ok"],
        json!(true),
        "无 exec/无会话时 statMeta 降级空数组，也必须带统一信封: {meta_unknown_sid}"
    );
    assert_eq!(meta_unknown_sid["data"]["entries"], json!([]));

    // 3. sftp:dirSize 成功路径必须包 { ok: true, data: { bytes } }
    let size_ok = invoke(
        &app,
        &state,
        "sftp:dirSize",
        json!({ "sessionId": sid, "path": "/var/log" }),
    )
    .await;
    assert_eq!(size_ok["ok"], json!(true), "dirSize 成功信封: {size_ok}");
    assert_eq!(size_ok["data"]["bytes"], json!(4096));

    // 4. sftp:dirSize 缺少 sessionId / 空路径 / 相对路径 / 远端失败一律返回 { ok: false, error }
    let size_no_sid = invoke(&app, &state, "sftp:dirSize", json!({ "path": "/var/log" })).await;
    assert_eq!(size_no_sid["ok"], json!(false));
    assert_eq!(size_no_sid["error"], json!("缺少会话 ID"));

    for bad_path in ["", "relative/dir"] {
        let size_bad = invoke(
            &app,
            &state,
            "sftp:dirSize",
            json!({ "sessionId": sid, "path": bad_path }),
        )
        .await;
        assert_eq!(
            size_bad["ok"],
            json!(false),
            "非法路径 {bad_path:?} 必须返回失败信封而非 Err: {size_bad}"
        );
        assert_eq!(size_bad["error"], json!("路径必须是远端绝对路径"));
    }

    let size_denied = invoke(
        &app,
        &state,
        "sftp:dirSize",
        json!({ "sessionId": sid, "path": "/forbidden" }),
    )
    .await;
    assert_eq!(
        size_denied["ok"],
        json!(false),
        "远端 du 失败: {size_denied}"
    );
    assert!(size_denied["error"]
        .as_str()
        .unwrap()
        .contains("无法计算目录大小"));

    state.ssh.disconnect(&sid).await;
    std::fs::remove_dir_all(&dir).ok();
}

// ───────────────────── 显式保存写盘失败回归（不得吞错） ─────────────────────

#[tokio::test]
async fn explicit_save_operations_return_error_and_rollback_when_store_unwritable() {
    let app = mock_app();
    let (state, dir) = mock_state("unwritable-save");

    // 先写入初始基线数据（目录仍可写）
    assert_eq!(
        invoke(
            &app,
            &state,
            "settings:save",
            json!({ "terminal": { "fontSize": 14 } }),
        )
        .await["ok"],
        json!(true)
    );
    assert_eq!(
        invoke(
            &app,
            &state,
            "bookmarks:add",
            json!({ "hostId": "h1", "path": "/var/log" }),
        )
        .await["ok"],
        json!(true)
    );
    assert_eq!(
        invoke(
            &app,
            &state,
            "bookmarks:add",
            json!({ "hostId": "h1", "path": "/etc" }),
        )
        .await["ok"],
        json!(true)
    );
    let saved_fw = invoke(
        &app,
        &state,
        "forwards:save",
        json!({ "id": "fw-1", "hostId": "h1", "type": "local", "localPort": 8080 }),
    )
    .await;
    assert_eq!(saved_fw["ok"], json!(true));
    state
        .store
        .record_known_host("10.0.0.1:22", "SHA256:existing")
        .unwrap();

    // 把 store.dir 替换为普通文件，使所有平台的 create_dir_all / 原子写盘稳定失败（含 root 环境）
    std::fs::remove_dir_all(&dir).unwrap();
    std::fs::write(&dir, b"not-a-directory").unwrap();

    // 1. settings:save 失败且回滚内存
    let set_fail = invoke(
        &app,
        &state,
        "settings:save",
        json!({ "terminal": { "fontSize": 18 } }),
    )
    .await;
    assert_eq!(
        set_fail["ok"],
        json!(false),
        "settings:save 不得吞错: {set_fail}"
    );
    assert!(!set_fail["error"].as_str().unwrap_or("").is_empty());
    let set_after = invoke(&app, &state, "settings:get", json!({})).await;
    assert_eq!(set_after["data"]["terminal"]["fontSize"], json!(14.0));

    // 2. bookmarks:add / update / reorder / remove 失败且回滚内存
    let bm_add = invoke(
        &app,
        &state,
        "bookmarks:add",
        json!({ "hostId": "h1", "path": "/tmp" }),
    )
    .await;
    assert_eq!(
        bm_add["ok"],
        json!(false),
        "bookmarks:add 不得吞错: {bm_add}"
    );

    let bm_upd = invoke(
        &app,
        &state,
        "bookmarks:update",
        json!({ "hostId": "h1", "path": "/var/log", "name": "日志" }),
    )
    .await;
    assert_eq!(
        bm_upd["ok"],
        json!(false),
        "bookmarks:update 不得吞错: {bm_upd}"
    );

    let bm_reorder = invoke(
        &app,
        &state,
        "bookmarks:reorder",
        json!({ "hostId": "h1", "paths": ["/etc", "/var/log"] }),
    )
    .await;
    assert_eq!(
        bm_reorder["ok"],
        json!(false),
        "bookmarks:reorder 不得吞错: {bm_reorder}"
    );

    let bm_rm = invoke(
        &app,
        &state,
        "bookmarks:remove",
        json!({ "hostId": "h1", "path": "/var/log" }),
    )
    .await;
    assert_eq!(
        bm_rm["ok"],
        json!(false),
        "bookmarks:remove 不得吞错: {bm_rm}"
    );
    let bm_list = invoke(&app, &state, "bookmarks:list", json!({})).await;
    let bm_paths: Vec<&str> = bm_list["data"]
        .as_array()
        .unwrap()
        .iter()
        .map(|b| b["path"].as_str().unwrap())
        .collect();
    assert_eq!(
        bm_paths,
        vec!["/var/log", "/etc"],
        "书签写盘失败后内存应保持一致"
    );

    // 3. forwards:save / forwards:delete 失败且回滚内存
    let fw_add = invoke(
        &app,
        &state,
        "forwards:save",
        json!({ "id": "fw-2", "hostId": "h1", "type": "local", "localPort": 9090 }),
    )
    .await;
    assert_eq!(
        fw_add["ok"],
        json!(false),
        "forwards:save 不得吞错: {fw_add}"
    );

    let fw_del = invoke(&app, &state, "forwards:delete", json!({ "id": "fw-1" })).await;
    assert_eq!(
        fw_del["ok"],
        json!(false),
        "forwards:delete 不得吞错: {fw_del}"
    );
    let fw_list = invoke(&app, &state, "forwards:list", json!({})).await;
    assert_eq!(fw_list["data"].as_array().unwrap().len(), 1);
    assert_eq!(fw_list["data"][0]["id"], json!("fw-1"));

    // 4. fingerprints:delete 失败且回滚内存
    let fp_del = invoke(
        &app,
        &state,
        "fingerprints:delete",
        json!({ "id": "10.0.0.1:22" }),
    )
    .await;
    assert_eq!(
        fp_del["ok"],
        json!(false),
        "fingerprints:delete 不得吞错: {fp_del}"
    );
    let fp_list = invoke(&app, &state, "fingerprints:list", json!({})).await;
    assert_eq!(fp_list["data"].as_array().unwrap().len(), 1);
    assert_eq!(fp_list["data"][0]["id"], json!("10.0.0.1:22"));

    // 5. cloud:saveAccount 失败且不污染内存
    let cloud_fail = invoke(
        &app,
        &state,
        "cloud:saveAccount",
        json!({ "label": "test", "vendor": "tencent", "keyId": "AKID", "secret": "SEC" }),
    )
    .await;
    assert_eq!(
        cloud_fail["ok"],
        json!(false),
        "cloud:saveAccount 不得吞错: {cloud_fail}"
    );
    let cloud_list = invoke(&app, &state, "cloud:accounts", json!({})).await;
    assert_eq!(cloud_list["data"]["accounts"].as_array().unwrap().len(), 0);

    // 6. hosts:save 失败且不污染内存
    let host_fail = invoke(
        &app,
        &state,
        "hosts:save",
        json!({ "name": "unpersisted", "host": "10.0.9.9", "username": "root" }),
    )
    .await;
    assert_eq!(
        host_fail["ok"],
        json!(false),
        "hosts:save 不得吞错: {host_fail}"
    );
    let host_list = invoke(&app, &state, "hosts:list", json!({})).await;
    assert_eq!(host_list["data"].as_array().unwrap().len(), 0);

    std::fs::remove_file(&dir).ok();
}

#[tokio::test]
async fn forwards_delete_keeps_active_forward_running_when_store_unwritable() {
    let app = mock_app();
    let (state, dir) = mock_state("fw-delete-order");

    let saved = invoke(
        &app,
        &state,
        "forwards:save",
        json!({ "id": "fw-active", "hostId": "h1", "type": "local", "localPort": 18080 }),
    )
    .await;
    assert_eq!(saved["ok"], json!(true));

    // 注册一条活跃运行中的转发监听任务
    state.forwards.running.lock().unwrap().insert(
        "fw-active".to_string(),
        nebulashell_lib::forward::RunningEntry {
            session_id: "sid-fw".to_string(),
            kind: 'L',
            bind_host: "127.0.0.1".to_string(),
            bound_port: 18080,
            task: tokio::spawn(std::future::pending()),
            remote_forward: None,
        },
    );
    assert!(state.forwards.is_running("fw-active"));

    // 目录不可写 → forwards:delete 失败，且规则与活跃转发必须保持原样运行
    std::fs::remove_dir_all(&dir).unwrap();
    std::fs::write(&dir, b"not-a-directory").unwrap();

    let del_fail = invoke(
        &app,
        &state,
        "forwards:delete",
        json!({ "id": "fw-active" }),
    )
    .await;
    assert_eq!(del_fail["ok"], json!(false), "写盘失败必须报错: {del_fail}");
    assert!(
        state.forwards.is_running("fw-active"),
        "写盘失败时不得提前停止活跃转发"
    );
    let fw_list = invoke(&app, &state, "forwards:list", json!({})).await;
    assert_eq!(fw_list["data"].as_array().unwrap().len(), 1);
    assert_eq!(fw_list["data"][0]["id"], json!("fw-active"));

    // 恢复目录后删除成功 → 规则移除且活跃转发被停止
    std::fs::remove_file(&dir).unwrap();
    std::fs::create_dir_all(&dir).unwrap();
    let del_ok = invoke(
        &app,
        &state,
        "forwards:delete",
        json!({ "id": "fw-active" }),
    )
    .await;
    assert_eq!(del_ok["ok"], json!(true), "恢复后删除应成功: {del_ok}");
    assert!(
        !state.forwards.is_running("fw-active"),
        "规则删除写盘成功后应停止对应活跃转发"
    );
    let fw_after = invoke(&app, &state, "forwards:list", json!({})).await;
    assert_eq!(fw_after["data"].as_array().unwrap().len(), 0);

    std::fs::remove_dir_all(&dir).ok();
}

struct BlockingForwardSshd {
    entered: Arc<Mutex<Option<tokio::sync::oneshot::Sender<()>>>>,
    release: Arc<tokio::sync::Notify>,
    cancels: Arc<std::sync::atomic::AtomicUsize>,
}

#[async_trait::async_trait]
impl russh::server::Handler for BlockingForwardSshd {
    type Error = russh::Error;

    async fn auth_password(
        &mut self,
        _user: &str,
        _password: &str,
    ) -> Result<russh::server::Auth, Self::Error> {
        Ok(russh::server::Auth::Accept)
    }

    async fn channel_open_session(
        &mut self,
        _channel: russh::Channel<russh::server::Msg>,
        _session: &mut russh::server::Session,
    ) -> Result<bool, Self::Error> {
        Ok(true)
    }

    async fn pty_request(
        &mut self,
        channel: russh::ChannelId,
        _term: &str,
        _col_width: u32,
        _row_height: u32,
        _pix_width: u32,
        _pix_height: u32,
        _modes: &[(russh::Pty, u32)],
        session: &mut russh::server::Session,
    ) -> Result<(), Self::Error> {
        session.channel_success(channel);
        Ok(())
    }

    async fn shell_request(
        &mut self,
        channel: russh::ChannelId,
        session: &mut russh::server::Session,
    ) -> Result<(), Self::Error> {
        session.channel_success(channel);
        Ok(())
    }

    async fn exec_request(
        &mut self,
        channel: russh::ChannelId,
        _data: &[u8],
        session: &mut russh::server::Session,
    ) -> Result<(), Self::Error> {
        session.channel_success(channel);
        session.data(channel, russh::CryptoVec::from_slice(b"ok\n"));
        session.exit_status_request(channel, 0);
        session.eof(channel);
        session.close(channel);
        Ok(())
    }

    async fn tcpip_forward(
        &mut self,
        _address: &str,
        port: &mut u32,
        _session: &mut russh::server::Session,
    ) -> Result<bool, Self::Error> {
        if *port == 0 {
            *port = 28080;
        }
        // 必须先注册 notified 再发 entered，避免 notify_waiters() 发生在 notified().await 之前丢信号。
        let notified = self.release.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if let Some(tx) = self.entered.lock().unwrap().take() {
            let _ = tx.send(());
        }
        notified.await;
        Ok(true)
    }

    async fn cancel_tcpip_forward(
        &mut self,
        _address: &str,
        _port: u32,
        _session: &mut russh::server::Session,
    ) -> Result<bool, Self::Error> {
        self.cancels
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Ok(true)
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn forwards_delete_cancels_in_flight_forward_start_without_orphaned_listener() {
    let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
    let entered = Arc::new(Mutex::new(Some(entered_tx)));
    let release = Arc::new(tokio::sync::Notify::new());
    let cancels = Arc::new(std::sync::atomic::AtomicUsize::new(0));

    let config = Arc::new(russh::server::Config {
        keys: vec![russh::keys::key::KeyPair::generate_ed25519()],
        auth_rejection_time: std::time::Duration::from_millis(0),
        auth_rejection_time_initial: Some(std::time::Duration::from_millis(0)),
        ..Default::default()
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    {
        let entered = entered.clone();
        let release = release.clone();
        let cancels = cancels.clone();
        tokio::spawn(async move {
            loop {
                let Ok((socket, _)) = listener.accept().await else {
                    break;
                };
                let handler = BlockingForwardSshd {
                    entered: entered.clone(),
                    release: release.clone(),
                    cancels: cancels.clone(),
                };
                tokio::spawn(russh::server::run_stream(config.clone(), socket, handler));
            }
        });
    }

    let app = mock_app();
    let (state, dir) = mock_state("fw-inflight-race");
    let state = Arc::new(state);
    let sid = "sid-fw-race".to_string();
    state
        .ssh
        .connect(
            app.clone(),
            json!({
                "id": "h-fw-race",
                "name": "fw-race",
                "host": "127.0.0.1",
                "port": port,
                "username": "test",
                "password": "***",
                "authType": "password"
            }),
            sid.clone(),
        )
        .await
        .expect("连接 mock sshd 失败");

    let rule = json!({
        "id": "fw-race",
        "hostId": "h-fw-race",
        "type": "R",
        "bindHost": "127.0.0.1",
        "bindPort": 0,
        "destHost": "127.0.0.1",
        "destPort": 8080,
    });
    assert_eq!(
        invoke(&app, &state, "forwards:save", rule.clone()).await["ok"],
        json!(true)
    );

    // 1. 发起 forward:start（将在 tcpip_forward 处挂起，尚未进入 running 表）
    let start_app = app.clone();
    let start_state = state.clone();
    let start_rule = rule.clone();
    let start_task =
        tokio::spawn(
            async move { invoke(&start_app, &start_state, "forward:start", start_rule).await },
        );

    tokio::time::timeout(std::time::Duration::from_secs(5), entered_rx)
        .await
        .expect("等待 tcpip_forward 进入超时")
        .expect("entered 通道关闭");
    assert!(
        !state.forwards.is_running("fw-race"),
        "此时 forward:start 仍在途，尚未登记到 running 表"
    );

    // 2. 在途期间执行 forwards:delete
    let deleted = invoke(&app, &state, "forwards:delete", json!({ "id": "fw-race" })).await;
    assert_eq!(
        deleted["ok"],
        json!(true),
        "forwards:delete 应成功: {deleted}"
    );

    // 3. 放行远端 tcpip_forward 成功回包
    release.notify_waiters();

    let start_res = tokio::time::timeout(std::time::Duration::from_secs(5), start_task)
        .await
        .expect("等待 forward:start 结束超时")
        .expect("forward:start 任务不应 panic");
    assert_eq!(
        start_res["ok"],
        json!(false),
        "规则已被删除，在途 forward:start 必须失败回收而非登记: {start_res}"
    );
    assert!(
        !state.forwards.is_running("fw-race"),
        "绝不能留下孤立的活跃转发"
    );
    assert!(
        state.forwards.remote_targets.lock().unwrap().is_empty(),
        "绝不能留下孤立的 remote_targets 映射"
    );
    // 给服务端异步接收 cancel_tcpip_forward 留一点窗口
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    while cancels.load(std::sync::atomic::Ordering::SeqCst) == 0
        && std::time::Instant::now() < deadline
    {
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(
        cancels.load(std::sync::atomic::Ordering::SeqCst) >= 1,
        "刚绑定成功的远端转发必须立即发 cancel_tcpip_forward 回收"
    );

    state.ssh.disconnect(&sid).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn remote_forward_late_reply_after_timeout_automatically_cancels_remote_listener() {
    let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
    let entered = Arc::new(Mutex::new(Some(entered_tx)));
    let release = Arc::new(tokio::sync::Notify::new());
    let cancels = Arc::new(std::sync::atomic::AtomicUsize::new(0));

    let config = Arc::new(russh::server::Config {
        keys: vec![russh::keys::key::KeyPair::generate_ed25519()],
        auth_rejection_time: std::time::Duration::from_millis(0),
        auth_rejection_time_initial: Some(std::time::Duration::from_millis(0)),
        ..Default::default()
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    {
        let entered = entered.clone();
        let release = release.clone();
        let cancels = cancels.clone();
        tokio::spawn(async move {
            loop {
                let Ok((socket, _)) = listener.accept().await else {
                    break;
                };
                let handler = BlockingForwardSshd {
                    entered: entered.clone(),
                    release: release.clone(),
                    cancels: cancels.clone(),
                };
                tokio::spawn(russh::server::run_stream(config.clone(), socket, handler));
            }
        });
    }

    let app = mock_app();
    let (state, dir) = mock_state("fw-late-timeout");
    let sid = "sid-fw-late".to_string();
    state
        .ssh
        .connect(
            app.clone(),
            json!({
                "id": "h-fw-late",
                "name": "fw-late",
                "host": "127.0.0.1",
                "port": port,
                "username": "test",
                "password": "***",
                "authType": "password"
            }),
            sid.clone(),
        )
        .await
        .expect("连接 mock sshd 失败");

    // 1. 发起远端转发（port=0 由服务端动态分配 28080），客户端 200ms 超时返回
    let listen_fut = state.ssh.remote_forward_listen_with_timeout(
        &sid,
        "127.0.0.1",
        0,
        std::time::Duration::from_millis(200),
    );
    let (entered_res, listen_res) = tokio::join!(entered_rx, listen_fut);
    entered_res.expect("服务端应收到 tcpip_forward 请求");
    let err = listen_res.err().expect("客户端应先命中超时返回 Err");
    assert_eq!(err, "开始远端转发超时");
    assert_eq!(cancels.load(std::sync::atomic::Ordering::SeqCst), 0);

    // 2. 服务端在超时之后才发回迟到的绑定成功应答 → 后台任务必须自动发 cancel_tcpip_forward 回收
    release.notify_waiters();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    while cancels.load(std::sync::atomic::Ordering::SeqCst) == 0
        && std::time::Instant::now() < deadline
    {
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(
        cancels.load(std::sync::atomic::Ordering::SeqCst) >= 1,
        "tcpip_forward 超时后收到迟到绑定响应必须自动发起 cancel_tcpip_forward 回收孤立监听"
    );

    state.ssh.disconnect(&sid).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn remote_forward_dropped_after_oneshot_send_still_cancels_remote_listener() {
    let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
    let entered = Arc::new(Mutex::new(Some(entered_tx)));
    let release = Arc::new(tokio::sync::Notify::new());
    let cancels = Arc::new(std::sync::atomic::AtomicUsize::new(0));

    let config = Arc::new(russh::server::Config {
        keys: vec![russh::keys::key::KeyPair::generate_ed25519()],
        auth_rejection_time: std::time::Duration::from_millis(0),
        auth_rejection_time_initial: Some(std::time::Duration::from_millis(0)),
        ..Default::default()
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    {
        let entered = entered.clone();
        let release = release.clone();
        let cancels = cancels.clone();
        tokio::spawn(async move {
            loop {
                let Ok((socket, _)) = listener.accept().await else {
                    break;
                };
                let handler = BlockingForwardSshd {
                    entered: entered.clone(),
                    release: release.clone(),
                    cancels: cancels.clone(),
                };
                tokio::spawn(russh::server::run_stream(config.clone(), socket, handler));
            }
        });
    }

    let app = mock_app();
    let (state, dir) = mock_state("fw-drop-after-send");
    let sid = "sid-fw-drop".to_string();
    state
        .ssh
        .connect(
            app.clone(),
            json!({
                "id": "h-fw-drop",
                "name": "fw-drop",
                "host": "127.0.0.1",
                "port": port,
                "username": "test",
                "password": "***",
                "authType": "password"
            }),
            sid.clone(),
        )
        .await
        .expect("连接 mock sshd 失败");

    // 放行 tcpip_forward 并拿到 RemoteForward，随后模拟 oneshot::send 成功后接收端在消费前被取消（直接 drop rx）
    let listen_task = {
        let ssh = state.ssh.clone();
        let sid = sid.clone();
        tokio::spawn(async move { ssh.remote_forward_listen(&sid, "127.0.0.1", 0).await })
    };
    entered_rx.await.expect("服务端应收到 tcpip_forward");
    release.notify_waiters();
    let (bound_port, rf, _guard) = listen_task.await.unwrap().expect("远端绑定应成功");
    assert_eq!(bound_port, 28080);

    let (tx, rx) = tokio::sync::oneshot::channel();
    assert!(tx.send(rf).is_ok(), "oneshot::send 成功");
    // 接收方在消费前被取消（drop rx）→ RemoteForward::drop 必须自动发 cancel_tcpip_forward
    drop(rx);

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    while cancels.load(std::sync::atomic::Ordering::SeqCst) == 0
        && std::time::Instant::now() < deadline
    {
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(
        cancels.load(std::sync::atomic::Ordering::SeqCst) >= 1,
        "oneshot::send 成功后接收端在消费前被取消，RemoteForward::drop 必须自动回收远端监听"
    );

    state.ssh.disconnect(&sid).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn remote_forward_never_replying_peer_releases_handle_lock_after_bounded_grace() {
    let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
    let entered = Arc::new(Mutex::new(Some(entered_tx)));
    // 永不 notify，模拟对端永远不回包
    let release = Arc::new(tokio::sync::Notify::new());
    let cancels = Arc::new(std::sync::atomic::AtomicUsize::new(0));

    let config = Arc::new(russh::server::Config {
        keys: vec![russh::keys::key::KeyPair::generate_ed25519()],
        auth_rejection_time: std::time::Duration::from_millis(0),
        auth_rejection_time_initial: Some(std::time::Duration::from_millis(0)),
        ..Default::default()
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    {
        let entered = entered.clone();
        let release = release.clone();
        let cancels = cancels.clone();
        tokio::spawn(async move {
            loop {
                let Ok((socket, _)) = listener.accept().await else {
                    break;
                };
                let handler = BlockingForwardSshd {
                    entered: entered.clone(),
                    release: release.clone(),
                    cancels: cancels.clone(),
                };
                tokio::spawn(russh::server::run_stream(config.clone(), socket, handler));
            }
        });
    }

    let app = mock_app();
    let (state, dir) = mock_state("fw-never-reply");
    let sid = "sid-fw-hang".to_string();
    state
        .ssh
        .connect(
            app.clone(),
            json!({
                "id": "h-fw-hang",
                "name": "fw-hang",
                "host": "127.0.0.1",
                "port": port,
                "username": "test",
                "password": "***",
                "authType": "password"
            }),
            sid.clone(),
        )
        .await
        .expect("连接 mock sshd 失败");

    let listen_fut = state.ssh.remote_forward_listen_with_timeout(
        &sid,
        "127.0.0.1",
        0,
        std::time::Duration::from_millis(150),
    );
    let (entered_res, listen_res) = tokio::join!(entered_rx, listen_fut);
    entered_res.expect("服务端应收到 tcpip_forward");
    assert_eq!(listen_res.err().as_deref(), Some("开始远端转发超时"));

    // 后台任务在有界宽限期（~650ms）后必须退出并释放 SSH Handle 写锁，绝不永久阻塞同连接后续操作
    let session = state
        .ssh
        .sessions
        .lock()
        .await
        .get(&sid)
        .cloned()
        .expect("会话应仍存在");
    let guard = tokio::time::timeout(std::time::Duration::from_secs(2), session.handle.write())
        .await
        .expect("对端永不回包时后台任务应在有界时间内释放 Handle 写锁");
    drop(guard);
    assert!(
        session.handle.try_read().is_ok(),
        "释放写锁后同连接应可立即获取读锁执行后续操作"
    );

    state.ssh.disconnect(&sid).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn remote_forward_fixed_port_past_grace_period_proactively_sends_cancel() {
    let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
    let entered = Arc::new(Mutex::new(Some(entered_tx)));
    let release = Arc::new(tokio::sync::Notify::new());
    let cancels = Arc::new(std::sync::atomic::AtomicUsize::new(0));

    let config = Arc::new(russh::server::Config {
        keys: vec![russh::keys::key::KeyPair::generate_ed25519()],
        auth_rejection_time: std::time::Duration::from_millis(0),
        auth_rejection_time_initial: Some(std::time::Duration::from_millis(0)),
        ..Default::default()
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    {
        let entered = entered.clone();
        let release = release.clone();
        let cancels = cancels.clone();
        tokio::spawn(async move {
            loop {
                let Ok((socket, _)) = listener.accept().await else {
                    break;
                };
                let handler = BlockingForwardSshd {
                    entered: entered.clone(),
                    release: release.clone(),
                    cancels: cancels.clone(),
                };
                tokio::spawn(russh::server::run_stream(config.clone(), socket, handler));
            }
        });
    }

    let app = mock_app();
    let (state, dir) = mock_state("fw-fixed-past-grace");
    let sid = "sid-fw-fixed".to_string();
    state
        .ssh
        .connect(
            app.clone(),
            json!({
                "id": "h-fw-fixed",
                "name": "fw-fixed",
                "host": "127.0.0.1",
                "port": port,
                "username": "test",
                "password": "***",
                "authType": "password"
            }),
            sid.clone(),
        )
        .await
        .expect("连接 mock sshd 失败");

    // 固定端口 29090，客户端超时 100ms、后台宽限总计 ~600ms
    let listen_fut = state.ssh.remote_forward_listen_with_timeout(
        &sid,
        "127.0.0.1",
        29090,
        std::time::Duration::from_millis(100),
    );
    let (entered_res, listen_res) = tokio::join!(entered_rx, listen_fut);
    entered_res.expect("服务端应收到 tcpip_forward");
    assert_eq!(listen_res.err().as_deref(), Some("开始远端转发超时"));

    // 等到超过后台宽限期（~600ms）后，后台任务已释放写锁并主动排队发送 cancel_tcpip_forward(29090)
    tokio::time::sleep(std::time::Duration::from_millis(800)).await;
    // 此时服务端才晚于宽限期放行 tcpip_forward，紧随其后的 cancel_tcpip_forward 必须立即生效回收
    release.notify_waiters();

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    while cancels.load(std::sync::atomic::Ordering::SeqCst) == 0
        && std::time::Instant::now() < deadline
    {
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(
        cancels.load(std::sync::atomic::Ordering::SeqCst) >= 1,
        "固定端口在宽限期满后应主动补发 cancel_tcpip_forward，防止超宽限迟到绑定遗留监听"
    );

    state.ssh.disconnect(&sid).await;
    std::fs::remove_dir_all(&dir).ok();
}

struct SequencedForwardSshd {
    first_entered: Arc<Mutex<Option<tokio::sync::oneshot::Sender<()>>>>,
    release_first: Arc<tokio::sync::Notify>,
    bind_calls: Arc<std::sync::atomic::AtomicUsize>,
    active: Arc<std::sync::atomic::AtomicBool>,
    events: Arc<Mutex<Vec<(&'static str, u32)>>>,
    server_handle: Arc<Mutex<Option<russh::server::Handle>>>,
}

#[async_trait::async_trait]
impl russh::server::Handler for SequencedForwardSshd {
    type Error = russh::Error;

    async fn auth_password(
        &mut self,
        _user: &str,
        _password: &str,
    ) -> Result<russh::server::Auth, Self::Error> {
        Ok(russh::server::Auth::Accept)
    }

    async fn channel_open_session(
        &mut self,
        _channel: russh::Channel<russh::server::Msg>,
        session: &mut russh::server::Session,
    ) -> Result<bool, Self::Error> {
        *self.server_handle.lock().unwrap() = Some(session.handle());
        Ok(true)
    }

    async fn pty_request(
        &mut self,
        channel: russh::ChannelId,
        _term: &str,
        _col_width: u32,
        _row_height: u32,
        _pix_width: u32,
        _pix_height: u32,
        _modes: &[(russh::Pty, u32)],
        session: &mut russh::server::Session,
    ) -> Result<(), Self::Error> {
        session.channel_success(channel);
        Ok(())
    }

    async fn shell_request(
        &mut self,
        channel: russh::ChannelId,
        session: &mut russh::server::Session,
    ) -> Result<(), Self::Error> {
        session.channel_success(channel);
        Ok(())
    }

    async fn exec_request(
        &mut self,
        channel: russh::ChannelId,
        _data: &[u8],
        session: &mut russh::server::Session,
    ) -> Result<(), Self::Error> {
        session.channel_success(channel);
        session.data(channel, russh::CryptoVec::from_slice(b"ok\n"));
        session.exit_status_request(channel, 0);
        session.eof(channel);
        session.close(channel);
        Ok(())
    }

    async fn tcpip_forward(
        &mut self,
        _address: &str,
        port: &mut u32,
        _session: &mut russh::server::Session,
    ) -> Result<bool, Self::Error> {
        let seq = self
            .bind_calls
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        if seq == 0 {
            // 先注册 notified 再发 first_entered，杜绝 notify_waiters() 丢唤醒竞态。
            let notified = self.release_first.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if let Some(tx) = self.first_entered.lock().unwrap().take() {
                let _ = tx.send(());
            }
            notified.await;
        }
        self.active.store(true, std::sync::atomic::Ordering::SeqCst);
        self.events.lock().unwrap().push(("bind", *port));
        Ok(true)
    }

    async fn cancel_tcpip_forward(
        &mut self,
        _address: &str,
        port: u32,
        _session: &mut russh::server::Session,
    ) -> Result<bool, Self::Error> {
        self.active
            .store(false, std::sync::atomic::Ordering::SeqCst);
        self.events.lock().unwrap().push(("cancel", port));
        Ok(true)
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn remote_forward_fixed_port_retry_after_grace_not_killed_by_stale_cancel() {
    let (first_tx, first_rx) = tokio::sync::oneshot::channel();
    let first_entered = Arc::new(Mutex::new(Some(first_tx)));
    let release_first = Arc::new(tokio::sync::Notify::new());
    let bind_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let active = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let events = Arc::new(Mutex::new(Vec::<(&'static str, u32)>::new()));
    let server_handle = Arc::new(Mutex::new(None));

    let config = Arc::new(russh::server::Config {
        keys: vec![russh::keys::key::KeyPair::generate_ed25519()],
        auth_rejection_time: std::time::Duration::from_millis(0),
        auth_rejection_time_initial: Some(std::time::Duration::from_millis(0)),
        ..Default::default()
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    {
        let first_entered = first_entered.clone();
        let release_first = release_first.clone();
        let bind_calls = bind_calls.clone();
        let active = active.clone();
        let events = events.clone();
        let server_handle = server_handle.clone();
        tokio::spawn(async move {
            loop {
                let Ok((socket, _)) = listener.accept().await else {
                    break;
                };
                let handler = SequencedForwardSshd {
                    first_entered: first_entered.clone(),
                    release_first: release_first.clone(),
                    bind_calls: bind_calls.clone(),
                    active: active.clone(),
                    events: events.clone(),
                    server_handle: server_handle.clone(),
                };
                tokio::spawn(russh::server::run_stream(config.clone(), socket, handler));
            }
        });
    }

    let app = mock_app();
    let (state, dir) = mock_state("fw-fixed-retry-order");
    let sid = "sid-fw-retry".to_string();
    state
        .ssh
        .connect(
            app.clone(),
            json!({
                "id": "h-fw-retry",
                "name": "fw-retry",
                "host": "127.0.0.1",
                "port": port,
                "username": "test",
                "password": "***",
                "authType": "password"
            }),
            sid.clone(),
        )
        .await
        .expect("连接 mock sshd 失败");

    // 1. 首次固定端口 29091 请求超时（客户端 100ms、后台宽限 ~600ms、写锁内撤销超时 500ms）
    let first_fut = state.ssh.remote_forward_listen_with_timeout(
        &sid,
        "127.0.0.1",
        29091,
        std::time::Duration::from_millis(100),
    );
    let (entered_res, first_res) = tokio::join!(first_rx, first_fut);
    entered_res.expect("服务端应收到首次 tcpip_forward");
    assert_eq!(first_res.err().as_deref(), Some("开始远端转发超时"));

    // 2. 紧接着立刻发起同端口 29091 第二次重试（排队等待同一把 &mut Handle 写锁）
    let retry_ssh = state.ssh.clone();
    let retry_sid = sid.clone();
    let retry_task = tokio::spawn(async move {
        retry_ssh
            .remote_forward_listen_with_timeout(
                &retry_sid,
                "127.0.0.1",
                29091,
                std::time::Duration::from_secs(5),
            )
            .await
    });

    // 等到首次后台任务的宽限期（~600ms）+ 写锁内短超时撤销（500ms）均结束并释放写锁后，
    // 第二次重试已排在旧 cancel_tcpip_forward 之后发出 tcpip_forward；此时放行首次阻塞。
    tokio::time::sleep(std::time::Duration::from_millis(1300)).await;
    release_first.notify_waiters();

    let (bound_port, rf2, _guard2) =
        tokio::time::timeout(std::time::Duration::from_secs(5), retry_task)
            .await
            .expect("等待同端口重试结束超时")
            .expect("重试任务不应 panic")
            .expect("同端口第二次重试必须成功");
    assert_eq!(bound_port, 29091);

    // 稍等确认不会有迟到的旧 cancel_tcpip_forward 误杀新监听
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    assert_eq!(
        *events.lock().unwrap(),
        vec![("bind", 29091), ("cancel", 29091), ("bind", 29091)],
        "旧清理必须在释放写锁前发出，确保线序严格为 [旧bind, 旧cancel, 新bind]"
    );
    assert!(
        active.load(std::sync::atomic::Ordering::SeqCst),
        "新建立的同端口监听必须保持活跃，绝不能被旧清理误杀"
    );

    // 清理新监听
    rf2.cancel().await;
    assert!(!active.load(std::sync::atomic::Ordering::SeqCst));

    state.ssh.disconnect(&sid).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn remote_forward_inbound_connection_distinguishes_in_flight_registration_from_orphan() {
    let first_entered = Arc::new(Mutex::new(None));
    let release_first = Arc::new(tokio::sync::Notify::new());
    let bind_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let active = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let events = Arc::new(Mutex::new(Vec::<(&'static str, u32)>::new()));
    let server_handle = Arc::new(Mutex::new(None));

    let config = Arc::new(russh::server::Config {
        keys: vec![russh::keys::key::KeyPair::generate_ed25519()],
        auth_rejection_time: std::time::Duration::from_millis(0),
        auth_rejection_time_initial: Some(std::time::Duration::from_millis(0)),
        ..Default::default()
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    {
        let first_entered = first_entered.clone();
        let release_first = release_first.clone();
        let bind_calls = bind_calls.clone();
        let active = active.clone();
        let events = events.clone();
        let server_handle = server_handle.clone();
        tokio::spawn(async move {
            loop {
                let Ok((socket, _)) = listener.accept().await else {
                    break;
                };
                let handler = SequencedForwardSshd {
                    first_entered: first_entered.clone(),
                    release_first: release_first.clone(),
                    bind_calls: bind_calls.clone(),
                    active: active.clone(),
                    events: events.clone(),
                    server_handle: server_handle.clone(),
                };
                tokio::spawn(russh::server::run_stream(config.clone(), socket, handler));
            }
        });
    }

    let app = mock_app();
    let (state, dir) = mock_state("fw-pending-vs-orphan");
    let sid = "sid-fw-pending".to_string();
    state
        .ssh
        .connect(
            app.clone(),
            json!({
                "id": "h-fw-pending",
                "name": "fw-pending",
                "host": "127.0.0.1",
                "port": port,
                "username": "test",
                "password": "***",
                "authType": "password"
            }),
            sid.clone(),
        )
        .await
        .expect("连接 mock sshd 失败");

    let srv = server_handle
        .lock()
        .unwrap()
        .clone()
        .expect("服务端应已捕获 session handle");

    // 1. 经 remote_forward_listen 原子获取 (port, rf, guard)，模拟“刚绑定成功、尚未写入 remote_targets”的在途窗口：
    //    服务端立刻送来首个 forwarded-tcpip 回连 → 客户端仅非阻塞关闭该子通道，绝不取消远端监听。
    //    （本测试将 bind_calls 预置为 1 使首条 tcpip_forward 立即返回）
    bind_calls.store(1, std::sync::atomic::Ordering::SeqCst);
    let (bound_port, rf, guard) = state
        .ssh
        .remote_forward_listen(&sid, "127.0.0.1", 29092)
        .await
        .expect("发起远端转发应原子返回在途登记守卫");
    assert_eq!(bound_port, 29092);
    assert_eq!(*events.lock().unwrap(), vec![("bind", 29092)]);

    let ch1 = tokio::time::timeout(
        std::time::Duration::from_secs(3),
        srv.channel_open_forwarded_tcpip("127.0.0.1", 29092, "127.0.0.1", 50001),
    )
    .await
    .expect("回调内 session.close 必须非阻塞，不能死锁")
    .expect("服务端打开 forwarded-tcpip 应成功");
    drop(ch1);
    tokio::time::sleep(std::time::Duration::from_millis(120)).await;
    assert_eq!(
        *events.lock().unwrap(),
        vec![("bind", 29092)],
        "在途登记窗口内收到未登记回连绝不能发 cancel_tcpip_forward"
    );

    // 2. 释放登记守卫后且 remote_targets 仍无对应记录（真正的孤儿监听）：
    //    服务端再送来 forwarded-tcpip → 客户端必须主动发 cancel_tcpip_forward 并无死锁关闭子通道。
    drop(guard);
    let ch2 = tokio::time::timeout(
        std::time::Duration::from_secs(3),
        srv.channel_open_forwarded_tcpip("127.0.0.1", 29092, "127.0.0.1", 50002),
    )
    .await
    .expect("孤儿监听处理必须非阻塞，不能死锁")
    .expect("服务端打开 forwarded-tcpip 应成功");
    drop(ch2);

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    while events.lock().unwrap().len() < 2 && std::time::Instant::now() < deadline {
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(
        *events.lock().unwrap(),
        vec![("bind", 29092), ("cancel", 29092)],
        "无在途登记且未注册的孤儿回连必须触发 cancel_tcpip_forward"
    );

    // 3. 确认主 SSH 会话未被断开，exec 仍正常
    let (code, out) = state
        .ssh
        .exec(&sid, "echo alive")
        .await
        .expect("处理未注册回连后主 SSH 会话必须保持健康");
    assert_eq!(code, 0);
    assert_eq!(out.trim(), "ok");

    rf.cancel().await;
    state.ssh.disconnect(&sid).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn remote_forward_pending_registration_is_isolated_per_session() {
    let spawn_sshd = || async {
        let events = Arc::new(Mutex::new(Vec::<(&'static str, u32)>::new()));
        let server_handle = Arc::new(Mutex::new(None));
        let config = Arc::new(russh::server::Config {
            keys: vec![russh::keys::key::KeyPair::generate_ed25519()],
            auth_rejection_time: std::time::Duration::from_millis(0),
            auth_rejection_time_initial: Some(std::time::Duration::from_millis(0)),
            ..Default::default()
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        {
            let events = events.clone();
            let server_handle = server_handle.clone();
            tokio::spawn(async move {
                loop {
                    let Ok((socket, _)) = listener.accept().await else {
                        break;
                    };
                    let handler = SequencedForwardSshd {
                        first_entered: Arc::new(Mutex::new(None)),
                        release_first: Arc::new(tokio::sync::Notify::new()),
                        bind_calls: Arc::new(std::sync::atomic::AtomicUsize::new(1)),
                        active: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                        events: events.clone(),
                        server_handle: server_handle.clone(),
                    };
                    tokio::spawn(russh::server::run_stream(config.clone(), socket, handler));
                }
            });
        }
        (port, events, server_handle)
    };

    let (port_a, events_a, handle_a) = spawn_sshd().await;
    let (port_b, events_b, handle_b) = spawn_sshd().await;

    let app = mock_app();
    let (state, dir) = mock_state("fw-per-session-pending");
    let sid_a = "sid-fw-iso-a".to_string();
    let sid_b = "sid-fw-iso-b".to_string();

    state
        .ssh
        .connect(
            app.clone(),
            json!({
                "id": "h-fw-iso-a",
                "name": "fw-iso-a",
                "host": "127.0.0.1",
                "port": port_a,
                "username": "test",
                "password": "***",
                "authType": "password"
            }),
            sid_a.clone(),
        )
        .await
        .expect("连接会话 A 失败");
    state
        .ssh
        .connect(
            app.clone(),
            json!({
                "id": "h-fw-iso-b",
                "name": "fw-iso-b",
                "host": "127.0.0.1",
                "port": port_b,
                "username": "test",
                "password": "***",
                "authType": "password"
            }),
            sid_b.clone(),
        )
        .await
        .expect("连接会话 B 失败");

    let srv_a = handle_a.lock().unwrap().clone().expect("会话 A handle");
    let srv_b = handle_b.lock().unwrap().clone().expect("会话 B handle");

    // 会话 A 经 remote_forward_listen 原子获取并持有在途登记守卫期间：
    let (_pa, rf_a, _guard_a) = state
        .ssh
        .remote_forward_listen(&sid_a, "127.0.0.1", 29094)
        .await
        .expect("获取会话 A 远端转发与登记守卫应成功");

    // 1. 会话 B 收到未注册孤儿回连，不得被会话 A 的在途计数掩盖，必须立即触发会话 B 的 cancel_tcpip_forward
    let ch_b = tokio::time::timeout(
        std::time::Duration::from_secs(3),
        srv_b.channel_open_forwarded_tcpip("127.0.0.1", 29093, "127.0.0.1", 50003),
    )
    .await
    .expect("会话 B 孤儿回连处理不得阻塞")
    .expect("服务端打开会话 B forwarded-tcpip 应成功");
    drop(ch_b);

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    while events_b.lock().unwrap().is_empty() && std::time::Instant::now() < deadline {
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(
        *events_b.lock().unwrap(),
        vec![("cancel", 29093)],
        "会话 A 的在途登记绝不能掩盖会话 B 的孤儿监听清理"
    );

    // 2. 同时会话 A 自身处于在途窗口内的回连仍被保护（不发 cancel_tcpip_forward）
    let ch_a = tokio::time::timeout(
        std::time::Duration::from_secs(3),
        srv_a.channel_open_forwarded_tcpip("127.0.0.1", 29094, "127.0.0.1", 50004),
    )
    .await
    .expect("会话 A 在途回连处理不得阻塞")
    .expect("服务端打开会话 A forwarded-tcpip 应成功");
    drop(ch_a);
    tokio::time::sleep(std::time::Duration::from_millis(120)).await;
    assert_eq!(
        *events_a.lock().unwrap(),
        vec![("bind", 29094)],
        "会话 A 自身持有在途登记守卫期间不得误取消会话 A 的远端监听"
    );

    // 3. 双会话均保持健康
    assert_eq!(state.ssh.exec(&sid_a, "echo ok").await.unwrap().0, 0);
    assert_eq!(state.ssh.exec(&sid_b, "echo ok").await.unwrap().0, 0);

    drop(_guard_a);
    rf_a.cancel().await;
    state.ssh.disconnect(&sid_a).await;
    state.ssh.disconnect(&sid_b).await;
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn remote_forward_listen_binds_guard_and_forward_atomically_across_sid_reconnect() {
    let spawn_blocking_sshd = |block_first: bool| async move {
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let first_entered = Arc::new(Mutex::new(Some(entered_tx)));
        let release_first = Arc::new(tokio::sync::Notify::new());
        let bind_calls = Arc::new(std::sync::atomic::AtomicUsize::new(if block_first {
            0
        } else {
            1
        }));
        let events = Arc::new(Mutex::new(Vec::<(&'static str, u32)>::new()));
        let server_handle = Arc::new(Mutex::new(None));
        let config = Arc::new(russh::server::Config {
            keys: vec![russh::keys::key::KeyPair::generate_ed25519()],
            auth_rejection_time: std::time::Duration::from_millis(0),
            auth_rejection_time_initial: Some(std::time::Duration::from_millis(0)),
            ..Default::default()
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        {
            let first_entered = first_entered.clone();
            let release_first = release_first.clone();
            let bind_calls = bind_calls.clone();
            let events = events.clone();
            let server_handle = server_handle.clone();
            tokio::spawn(async move {
                loop {
                    let Ok((socket, _)) = listener.accept().await else {
                        break;
                    };
                    let handler = SequencedForwardSshd {
                        first_entered: first_entered.clone(),
                        release_first: release_first.clone(),
                        bind_calls: bind_calls.clone(),
                        active: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                        events: events.clone(),
                        server_handle: server_handle.clone(),
                    };
                    tokio::spawn(russh::server::run_stream(config.clone(), socket, handler));
                }
            });
        }
        (port, entered_rx, release_first, events, server_handle)
    };

    let (port_gen1, entered_gen1, release_gen1, events_gen1, handle_gen1) =
        spawn_blocking_sshd(true).await;
    let (port_gen2, _entered_gen2, _release_gen2, events_gen2, handle_gen2) =
        spawn_blocking_sshd(false).await;

    let app = mock_app();
    let (state, dir) = mock_state("fw-sid-gen-atomic");
    let sid = "sid-same-gen".to_string();
    let tmp_sid = "sid-gen2-staging".to_string();

    state
        .ssh
        .connect(
            app.clone(),
            json!({
                "id": "h-gen1",
                "name": "gen1",
                "host": "127.0.0.1",
                "port": port_gen1,
                "username": "test",
                "password": "***",
                "authType": "password"
            }),
            sid.clone(),
        )
        .await
        .expect("连接第 1 代会话失败");
    state
        .ssh
        .connect(
            app.clone(),
            json!({
                "id": "h-gen2",
                "name": "gen2",
                "host": "127.0.0.1",
                "port": port_gen2,
                "username": "test",
                "password": "***",
                "authType": "password"
            }),
            tmp_sid.clone(),
        )
        .await
        .expect("连接第 2 代会话失败");

    let srv1 = handle_gen1.lock().unwrap().clone().expect("gen1 handle");
    let srv2 = handle_gen2.lock().unwrap().clone().expect("gen2 handle");

    // 1. 利用 Tokio Mutex 的严格 FIFO 排队特性与显式 poll_fn 构造零 sleep 的确定性换代夹逼窗口：
    //    在持住 ssh.sessions 锁期间，用真实 Context 依次 poll listen_fut 与 swap_fut，
    //    100% 确定性地将 listen_fut 排入 Mutex FIFO 第 1 位、swap_fut 排入第 2 位，再立刻释放锁。
    //    若未来有人把原子查表误拆回两次独立加锁，swap_fut 会确定性插在两次查表之间触发失败；
    //    在当前单次加锁原子实现下，listen_fut 拿锁即同步绑定 gen1 的 handle 与 guard，swap_fut 紧随其后换代。
    use std::future::Future;
    let mut gate = Some(state.ssh.sessions.lock().await);
    let mut listen_fut = Box::pin(state.ssh.remote_forward_listen(&sid, "127.0.0.1", 29095));
    let mut swap_fut = Box::pin(async {
        let mut sessions = state.ssh.sessions.lock().await;
        let gen2 = sessions.remove(&tmp_sid).expect("gen2 session");
        sessions.insert(sid.clone(), gen2).expect("gen1 session")
    });
    // 使用 tokio::task::unconstrained 绕开 Tokio coop 预算检查，确保持锁期间两次 poll 确定性进入 batch_semaphore FIFO 队列。
    let gen1_session = tokio::task::unconstrained(std::future::poll_fn(|cx| {
        if let Some(g) = gate.take() {
            assert!(
                listen_fut.as_mut().poll(cx).is_pending(),
                "持锁期间 listen_fut 必须挂起并排入 Tokio Mutex FIFO 第 1 位"
            );
            assert!(
                swap_fut.as_mut().poll(cx).is_pending(),
                "持锁期间 swap_fut 必须挂起并排入 Tokio Mutex FIFO 第 2 位"
            );
            drop(g);
        }
        assert!(
            listen_fut.as_mut().poll(cx).is_pending(),
            "release_gen1 放行前 listen_fut 应在 gen1 tcpip_forward 处挂起"
        );
        swap_fut.as_mut().poll(cx)
    }))
    .await;

    tokio::time::timeout(std::time::Duration::from_secs(5), entered_gen1)
        .await
        .expect("listen_task 的 tcpip_forward 必须确定性落在 gen1（若拆成两次查表会错发往 gen2 导致此处超时）")
        .expect("entered_gen1 通道关闭");

    // 3. 此时 gen1 的在途守卫不得影响同 sid 换代后的 gen2：gen2 收到孤儿回连必须立刻触发 cancel
    let ch2 = tokio::time::timeout(
        std::time::Duration::from_secs(3),
        srv2.channel_open_forwarded_tcpip("127.0.0.1", 29096, "127.0.0.1", 50006),
    )
    .await
    .expect("gen2 孤儿处理不得阻塞")
    .expect("gen2 打开 forwarded-tcpip 应成功");
    drop(ch2);
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    while events_gen2.lock().unwrap().is_empty() && std::time::Instant::now() < deadline {
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(
        *events_gen2.lock().unwrap(),
        vec![("cancel", 29096)],
        "同 sid 换代后的新连接 gen2 不得被旧连接 gen1 的在途守卫掩盖"
    );

    // 4. 放行 gen1 绑定返回 (29095, rf1, guard1)；即使 sid 已指向 gen2，guard1 仍精确保护 gen1
    release_gen1.notify_waiters();
    let (bound_port, rf1, guard1) =
        tokio::time::timeout(std::time::Duration::from_secs(5), listen_fut)
            .await
            .expect("等待 gen1 remote_forward_listen 超时")
            .expect("gen1 远端绑定应成功");
    assert_eq!(bound_port, 29095);

    let ch1_early = tokio::time::timeout(
        std::time::Duration::from_secs(3),
        srv1.channel_open_forwarded_tcpip("127.0.0.1", 29095, "127.0.0.1", 50007),
    )
    .await
    .expect("gen1 在途回连处理不得阻塞")
    .expect("gen1 打开 forwarded-tcpip 应成功");
    drop(ch1_early);
    tokio::time::sleep(std::time::Duration::from_millis(120)).await;
    assert_eq!(
        *events_gen1.lock().unwrap(),
        vec![("bind", 29095)],
        "即使同 sid 已换代，guard1 仍必须严格绑定并保护 gen1，不误发 cancel"
    );

    // 5. 释放 guard1 后，gen1 的独立计数归零，随后未登记回连立即在 gen1 触发 cancel；
    //    且 rf1.cancel() 同样只作用于 gen1，不干扰 gen2。
    drop(guard1);
    let ch1_orphan = tokio::time::timeout(
        std::time::Duration::from_secs(3),
        srv1.channel_open_forwarded_tcpip("127.0.0.1", 29095, "127.0.0.1", 50008),
    )
    .await
    .expect("gen1 孤儿处理不得阻塞")
    .expect("gen1 打开 forwarded-tcpip 应成功");
    drop(ch1_orphan);
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    while events_gen1.lock().unwrap().len() < 2 && std::time::Instant::now() < deadline {
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(
        *events_gen1.lock().unwrap(),
        vec![("bind", 29095), ("cancel", 29095)],
        "释放 guard1 后 gen1 计数应精确归零并恢复孤儿清理"
    );
    assert_eq!(
        *events_gen2.lock().unwrap(),
        vec![("cancel", 29096)],
        "gen1 的清理全程不得影响同 sid 新代连接 gen2"
    );

    rf1.cancel().await;
    drop(gen1_session);
    state.ssh.disconnect(&sid).await;
    std::fs::remove_dir_all(&dir).ok();
}

// ───────────────────── 实连 mock SSH/SFTP 宽松兼容契约（ssh:resize / sftp:chmod / sftp:statMeta） ─────────────────────

struct CompatSftpHandler {
    chmod_calls: Arc<std::sync::Mutex<Vec<(String, Option<u32>)>>>,
}

impl russh_sftp::server::Handler for CompatSftpHandler {
    type Error = russh_sftp::protocol::StatusCode;

    fn unimplemented(&self) -> Self::Error {
        russh_sftp::protocol::StatusCode::OpUnsupported
    }

    async fn setstat(
        &mut self,
        id: u32,
        path: String,
        attrs: russh_sftp::protocol::FileAttributes,
    ) -> Result<russh_sftp::protocol::Status, Self::Error> {
        self.chmod_calls
            .lock()
            .unwrap()
            .push((path, attrs.permissions));
        Ok(russh_sftp::protocol::Status {
            id,
            status_code: russh_sftp::protocol::StatusCode::Ok,
            error_message: "Ok".to_string(),
            language_tag: "en-US".to_string(),
        })
    }
}

struct CompatMockSshd {
    channels: std::sync::Mutex<
        std::collections::HashMap<russh::ChannelId, russh::Channel<russh::server::Msg>>,
    >,
    resizes: Arc<std::sync::Mutex<Vec<(u32, u32)>>>,
    resize_notify: Arc<tokio::sync::Notify>,
    chmod_calls: Arc<std::sync::Mutex<Vec<(String, Option<u32>)>>>,
}

#[async_trait::async_trait]
impl russh::server::Handler for CompatMockSshd {
    type Error = russh::Error;

    async fn auth_password(
        &mut self,
        _user: &str,
        _password: &str,
    ) -> Result<russh::server::Auth, Self::Error> {
        Ok(russh::server::Auth::Accept)
    }

    async fn channel_open_session(
        &mut self,
        channel: russh::Channel<russh::server::Msg>,
        _session: &mut russh::server::Session,
    ) -> Result<bool, Self::Error> {
        self.channels.lock().unwrap().insert(channel.id(), channel);
        Ok(true)
    }

    async fn pty_request(
        &mut self,
        channel: russh::ChannelId,
        _term: &str,
        _col_width: u32,
        _row_height: u32,
        _pix_width: u32,
        _pix_height: u32,
        _modes: &[(russh::Pty, u32)],
        session: &mut russh::server::Session,
    ) -> Result<(), Self::Error> {
        session.channel_success(channel);
        Ok(())
    }

    async fn shell_request(
        &mut self,
        channel: russh::ChannelId,
        session: &mut russh::server::Session,
    ) -> Result<(), Self::Error> {
        session.channel_success(channel);
        Ok(())
    }

    async fn window_change_request(
        &mut self,
        _channel: russh::ChannelId,
        col_width: u32,
        row_height: u32,
        _pix_width: u32,
        _pix_height: u32,
        _session: &mut russh::server::Session,
    ) -> Result<(), Self::Error> {
        self.resizes.lock().unwrap().push((col_width, row_height));
        self.resize_notify.notify_waiters();
        Ok(())
    }

    async fn subsystem_request(
        &mut self,
        channel: russh::ChannelId,
        name: &str,
        session: &mut russh::server::Session,
    ) -> Result<(), Self::Error> {
        let Some(chan) = self.channels.lock().unwrap().remove(&channel) else {
            session.channel_failure(channel);
            return Ok(());
        };
        if name != "sftp" {
            session.channel_failure(channel);
            return Ok(());
        }
        session.channel_success(channel);
        let handler = CompatSftpHandler {
            chmod_calls: self.chmod_calls.clone(),
        };
        tokio::spawn(async move {
            let _ = russh_sftp::server::run(chan.into_stream(), handler).await;
        });
        Ok(())
    }

    async fn exec_request(
        &mut self,
        channel: russh::ChannelId,
        data: &[u8],
        session: &mut russh::server::Session,
    ) -> Result<(), Self::Error> {
        let cmd = String::from_utf8_lossy(data);
        session.channel_success(channel);
        if cmd.starts_with("stat -c") && cmd.contains("/real/path") {
            let line = "1700000000\troot:root\t/real/path\n";
            session.data(channel, russh::CryptoVec::from_slice(line.as_bytes()));
            session.exit_status_request(channel, 0);
        } else {
            session.exit_status_request(channel, 1);
        }
        session.eof(channel);
        session.close(channel);
        Ok(())
    }
}

async fn start_compat_mock_sshd() -> (
    u16,
    Arc<std::sync::Mutex<Vec<(u32, u32)>>>,
    Arc<tokio::sync::Notify>,
    Arc<std::sync::Mutex<Vec<(String, Option<u32>)>>>,
) {
    let config = Arc::new(russh::server::Config {
        keys: vec![russh::keys::key::KeyPair::generate_ed25519()],
        auth_rejection_time: std::time::Duration::from_millis(0),
        auth_rejection_time_initial: Some(std::time::Duration::from_millis(0)),
        ..Default::default()
    });
    let resizes = Arc::new(std::sync::Mutex::new(Vec::new()));
    let resize_notify = Arc::new(tokio::sync::Notify::new());
    let chmod_calls = Arc::new(std::sync::Mutex::new(Vec::new()));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let resizes_srv = resizes.clone();
    let notify_srv = resize_notify.clone();
    let chmod_srv = chmod_calls.clone();
    tokio::spawn(async move {
        loop {
            let Ok((socket, _)) = listener.accept().await else {
                break;
            };
            tokio::spawn(russh::server::run_stream(
                config.clone(),
                socket,
                CompatMockSshd {
                    channels: std::sync::Mutex::new(std::collections::HashMap::new()),
                    resizes: resizes_srv.clone(),
                    resize_notify: notify_srv.clone(),
                    chmod_calls: chmod_srv.clone(),
                },
            ));
        }
    });
    (port, resizes, resize_notify, chmod_calls)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn live_mock_session_loose_compat_for_resize_chmod_and_stat_meta() {
    let app = mock_app();
    let (state, dir) = mock_state("live-loose-compat");
    let (port, resizes, resize_notify, chmod_calls) = start_compat_mock_sshd().await;
    let sid = "sid-compat-live".to_string();
    state
        .ssh
        .connect(
            app.clone(),
            json!({
                "id": "h-compat",
                "name": "compat",
                "host": "127.0.0.1",
                "port": port,
                "username": "test",
                "password": "***",
                "authType": "password"
            }),
            sid.clone(),
        )
        .await
        .expect("连接 compat mock sshd 失败");

    // 1. ssh:resize 传畸形 cols/rows（字符串 / 负数 / 小数 / null），mock sshd 实际收到默认 100×30
    for (idx, payload) in [
        json!({ "sessionId": sid, "cols": "wide", "rows": -10 }),
        json!({ "sessionId": sid, "cols": 120.5, "rows": null }),
    ]
    .into_iter()
    .enumerate()
    {
        let notified = resize_notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        let res = invoke(&app, &state, "ssh:resize", payload).await;
        assert_eq!(res["ok"], json!(true), "ssh:resize 应成功回退默认值: {res}");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        while resizes.lock().unwrap().len() <= idx {
            let rem = deadline.saturating_duration_since(std::time::Instant::now());
            assert!(
                !rem.is_zero(),
                "等待 mock sshd 收到 window_change_request 超时"
            );
            let _ = tokio::time::timeout(rem, &mut notified).await;
            notified.set(resize_notify.notified());
            notified.as_mut().enable();
        }
    }
    assert_eq!(
        *resizes.lock().unwrap(),
        vec![(100, 30), (100, 30)],
        "畸形 cols/rows 必须真实回退为 100×30 发送到 sshd"
    );

    // 2. sftp:chmod 传畸形 mode（字符串 / 负数 / 小数），mock SFTP 实际收到权限 0o644
    for payload in [
        json!({ "sessionId": sid, "path": "/real/path", "mode": "0755" }),
        json!({ "sessionId": sid, "path": "/real/path", "mode": -1 }),
        json!({ "sessionId": sid, "path": "/real/path", "mode": 644.5 }),
    ] {
        let res = invoke(&app, &state, "sftp:chmod", payload).await;
        assert_eq!(res["ok"], json!(true), "sftp:chmod 应成功回退 0o644: {res}");
    }
    assert_eq!(
        *chmod_calls.lock().unwrap(),
        vec![
            ("/real/path".to_string(), Some(0o644)),
            ("/real/path".to_string(), Some(0o644)),
            ("/real/path".to_string(), Some(0o644)),
        ],
        "畸形 mode 必须真实回退为 0o644 发送到 SFTP setstat"
    );

    // 3. sftp:statMeta 传混合数组 [123, null, "/real/path", true]，返回真实 /real/path 元信息
    let meta = invoke(
        &app,
        &state,
        "sftp:statMeta",
        json!({ "sessionId": sid, "paths": [123, null, "/real/path", true] }),
    )
    .await;
    assert_eq!(
        meta["ok"],
        json!(true),
        "混合 paths statMeta 应成功: {meta}"
    );
    let entries = meta["data"]["entries"]
        .as_array()
        .expect("entries 应为数组");
    assert_eq!(entries.len(), 1, "应过滤非字符串项并返回真实元信息: {meta}");
    assert_eq!(entries[0]["path"], json!("/real/path"));
    assert_eq!(entries[0]["owner"], json!("root:root"));
    assert_eq!(entries[0]["btime"], json!(1700000000000u64));

    state.ssh.disconnect(&sid).await;
    std::fs::remove_dir_all(&dir).ok();
}

/// review.md #10: 手动开始录制后，同一会话重连失败(即使关闭自动录制)不得移除或停止手动录制，
/// 且后续再次成功重连应继续复用同一录制句柄与同一录像文件。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn review_failed_reconnect_keeps_manual_recording() {
    let app = mock_app();
    let (mut state, dir) = mock_state("review-failed-reconnect");
    let logs = dir.join("logs");
    std::fs::create_dir_all(&logs).unwrap();
    pin_log_dir(&mut state, &logs);

    let sid = "record-me";
    let start = invoke(&app, &state, "log:start", json!({ "sessionId": sid })).await;
    assert_eq!(start["ok"], json!(true), "{start}");
    let log_file = start["data"]["file"]
        .as_str()
        .expect("log:start 应返回录制文件路径")
        .to_string();
    let original = state
        .logs
        .lock()
        .unwrap()
        .get(sid)
        .cloned()
        .expect("state.logs 应登记手动录制句柄");

    // 绑定临时端口后立即释放，确保本次 connectQuick 触发确定性的本地连接拒绝
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let closed_port = listener.local_addr().unwrap().port();
    drop(listener);
    let reconnect = invoke(
        &app,
        &state,
        "ssh:connectQuick",
        json!({
            "sessionId": sid,
            "host": {
                "host": "127.0.0.1",
                "port": closed_port,
                "username": "test",
                "sessionLog": "never"
            }
        }),
    )
    .await;
    assert_eq!(reconnect["ok"], json!(false), "{reconnect}");
    assert!(
        state
            .logs
            .lock()
            .unwrap()
            .get(sid)
            .is_some_and(|e| Arc::ptr_eq(e, &original)),
        "recording gone after {reconnect}"
    );
    assert!(original.active(), "失败重连后手动录制必须保持活跃");
    assert!(
        Path::new(&log_file).exists(),
        "失败重连不得删除已有手动录制文件: {log_file}"
    );

    let status_after_fail = invoke(&app, &state, "log:status", json!({ "sessionId": sid })).await;
    assert_eq!(status_after_fail["ok"], json!(true), "{status_after_fail}");
    assert_eq!(status_after_fail["data"]["active"], json!(true));
    assert_eq!(status_after_fail["data"]["file"], json!(log_file));

    // 失败后再次成功重连到可达 SSH 服务，应继续持有并续写同一个录制文件
    let live_port = start_meta_exec_sshd().await;
    let reconnected = invoke(
        &app,
        &state,
        "ssh:connectQuick",
        json!({
            "sessionId": sid,
            "host": {
                "host": "127.0.0.1",
                "port": live_port,
                "username": "test",
                "password": "***",
                "authType": "password",
                "sessionLog": "never"
            }
        }),
    )
    .await;
    assert_eq!(reconnected["ok"], json!(true), "{reconnected}");
    assert!(
        state
            .logs
            .lock()
            .unwrap()
            .get(sid)
            .is_some_and(|e| Arc::ptr_eq(e, &original)),
        "成功重连后应继续复用原手动录制句柄"
    );
    assert!(original.active(), "成功重连后手动录制仍应保持活跃");

    let stopped = invoke(&app, &state, "log:stop", json!({ "sessionId": sid })).await;
    assert_eq!(stopped["ok"], json!(true), "{stopped}");
    assert_eq!(stopped["data"]["file"], json!(log_file));
    let cast = invoke(
        &app,
        &state,
        "sessionLog:readCast",
        json!({ "path": log_file }),
    )
    .await;
    assert_eq!(
        cast["ok"],
        json!(true),
        "重连续写后的录像文件应可正常回放: {cast}"
    );

    state.ssh.disconnect(sid).await;
    std::fs::remove_dir_all(&dir).ok();
}

/// review.md 后续优化 #1：`hosts:bulkSave` 真实 IPC 信封契约回归，覆盖参数校验、
/// 成功响应脱敏、原子失败（校验/悬空云账号/真实写盘失败）零半提交及重启读取恢复。
#[tokio::test]
async fn hosts_bulk_save_ipc_envelope_sanitization_atomicity_and_restart_read() {
    let app = mock_app();
    let (state, dir) = mock_state("hosts-bulk-save");

    // 1. 参数校验失败信封
    for bad_payload in [json!({}), json!({ "hosts": "not-an-array" })] {
        let bad = invoke(&app, &state, "hosts:bulkSave", bad_payload).await;
        assert_eq!(bad["ok"], json!(false), "非法 hosts 载荷应失败: {bad}");
        assert_eq!(bad["error"], json!("hosts 必须是主机对象数组"));
        assert!(bad.get("data").is_none(), "失败信封不得带 data");
    }
    let empty = invoke(&app, &state, "hosts:bulkSave", json!({ "hosts": [] })).await;
    assert_eq!(empty["ok"], json!(false));
    assert_eq!(empty["error"], json!("请先选择主机"));
    assert!(empty.get("data").is_none(), "失败信封不得带 data");

    // 2. 创建有效云账号并批量导入带凭据主机：成功信封必须脱敏
    let acc = invoke(
        &app,
        &state,
        "cloud:saveAccount",
        json!({
            "label": "主账号",
            "vendor": "tencent",
            "keyId": "AKIDBULKTEST",
            "secret": "cloud-secret-never-leak"
        }),
    )
    .await;
    assert_eq!(acc["ok"], json!(true), "cloud:saveAccount: {acc}");
    let acc_id = acc["data"]["id"].as_str().unwrap().to_string();

    let pw = "BulkP@ss-秘密-123";
    let pem =
        "-----BEGIN OPENSSH PRIVATE KEY-----\nBULK-SECRET-KEY\n-----END OPENSSH PRIVATE KEY-----";
    let pp = "BulkPhrase-口令";

    let ok_res = invoke(
        &app,
        &state,
        "hosts:bulkSave",
        json!({
            "hosts": [
                {
                    "name": "cloud-web-1",
                    "host": "10.30.0.1",
                    "port": 2222,
                    "username": "ops",
                    "authType": "key",
                    "password": pw,
                    "privateKey": pem,
                    "passphrase": pp,
                    "group": "腾讯云",
                    "tags": ["腾讯云", "ap-shanghai"],
                    "cloud": {
                        "accountId": acc_id,
                        "provider": "cvm",
                        "region": "ap-shanghai",
                        "instanceId": "ins-bulk-1"
                    }
                },
                {
                    "name": "cloud-web-2",
                    "host": "10.30.0.2",
                    "port": 22,
                    "username": "root",
                    "authType": "password",
                    "group": "腾讯云",
                    "tags": ["腾讯云", "ap-guangzhou"],
                    "cloud": {
                        "accountId": acc_id,
                        "provider": "lighthouse",
                        "region": "ap-guangzhou",
                        "instanceId": "lhins-bulk-2"
                    }
                }
            ]
        }),
    )
    .await;
    assert_eq!(ok_res["ok"], json!(true), "hosts:bulkSave 应成功: {ok_res}");
    assert_eq!(ok_res["data"]["saved"], json!(2));
    let saved_hosts = ok_res["data"]["hosts"]
        .as_array()
        .expect("data.hosts 应为数组");
    assert_eq!(saved_hosts.len(), 2);

    // 脱敏校验：响应体绝不含明文或密文字段
    let serialized = serde_json::to_string(&ok_res).unwrap();
    for secret in [pw, pem, pp] {
        assert!(
            !serialized.contains(secret),
            "hosts:bulkSave 响应不得泄露凭据明文"
        );
    }
    for h in saved_hosts {
        for forbidden in [
            "password",
            "privateKey",
            "passphrase",
            "passwordEnc",
            "privateKeyEnc",
            "passphraseEnc",
        ] {
            assert!(
                h.get(forbidden).is_none(),
                "hosts:bulkSave 返回主机不得含敏感键 {forbidden}: {h}"
            );
        }
    }
    assert_eq!(saved_hosts[0]["hasPassword"], json!(true));
    assert_eq!(saved_hosts[0]["passwordLen"], json!(pw.chars().count()));
    assert_eq!(saved_hosts[0]["hasKey"], json!(true));
    assert_eq!(saved_hosts[0]["hasPassphrase"], json!(true));
    assert_eq!(saved_hosts[0]["passphraseLen"], json!(pp.chars().count()));
    assert_eq!(saved_hosts[1]["hasPassword"], json!(false));
    assert_eq!(saved_hosts[1]["hasKey"], json!(false));
    let id1 = saved_hosts[0]["id"].as_str().unwrap().to_string();
    let id2 = saved_hosts[1]["id"].as_str().unwrap().to_string();

    // 3. 失败原子性：中途引用已删账号 / 空地址 / 真实写盘失败均不得产生半截提交
    let fail_deleted_acc = invoke(
        &app,
        &state,
        "hosts:bulkSave",
        json!({
            "hosts": [
                {
                    "name": "partial-should-rollback-1",
                    "host": "10.30.1.1",
                    "cloud": {
                        "accountId": acc_id,
                        "provider": "cvm",
                        "region": "ap-shanghai",
                        "instanceId": "ins-rollback-1"
                    }
                },
                {
                    "name": "bad-deleted-acc",
                    "host": "10.30.1.2",
                    "cloud": {
                        "accountId": "deleted-account-id",
                        "provider": "cvm",
                        "region": "ap-shanghai",
                        "instanceId": "ins-rollback-2"
                    }
                }
            ]
        }),
    )
    .await;
    assert_eq!(fail_deleted_acc["ok"], json!(false));
    assert!(fail_deleted_acc.get("data").is_none());
    let err_acc = fail_deleted_acc["error"].as_str().unwrap();
    assert!(err_acc.contains("第 2 台主机"), "{err_acc}");
    assert!(err_acc.contains("云账号已删除"), "{err_acc}");

    let fail_blank_host = invoke(
        &app,
        &state,
        "hosts:bulkSave",
        json!({
            "hosts": [
                { "name": "partial-should-rollback-2", "host": "10.30.2.1" },
                { "name": "blank-ip", "host": "   " }
            ]
        }),
    )
    .await;
    assert_eq!(fail_blank_host["ok"], json!(false));
    assert!(fail_blank_host.get("data").is_none());
    let err_blank = fail_blank_host["error"].as_str().unwrap();
    assert!(err_blank.contains("第 2 台主机"), "{err_blank}");
    assert!(err_blank.contains("主机地址不能为空"), "{err_blank}");

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o500)).unwrap();
        let fail_disk = invoke(
            &app,
            &state,
            "hosts:bulkSave",
            json!({
                "hosts": [
                    { "name": "disk-fail-1", "host": "10.30.3.1" },
                    { "name": "disk-fail-2", "host": "10.30.3.2" }
                ]
            }),
        )
        .await;
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(
            fail_disk["ok"],
            json!(false),
            "只读目录写盘失败应返回失败信封: {fail_disk}"
        );
        assert!(fail_disk.get("data").is_none());
    }

    let list_before_restart = invoke(&app, &state, "hosts:list", json!({})).await;
    assert_eq!(list_before_restart["ok"], json!(true));
    let ids_before: Vec<String> = list_before_restart["data"]
        .as_array()
        .unwrap()
        .iter()
        .map(|h| h["id"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(
        ids_before,
        vec![id1.clone(), id2.clone()],
        "任何失败批量提交都不得留下半截记录"
    );

    // 4. 模拟应用重启：在同一数据目录重建全新 AppState/Store，经真实 IPC 验证读取与凭据恢复
    drop(state);
    let raw_disk = std::fs::read_to_string(dir.join("nebulashell-config.json")).unwrap();
    for secret in [pw, pem, pp] {
        assert!(!raw_disk.contains(secret), "磁盘配置文件不得包含明文凭据");
    }

    let restarted = mock_state_in_dir(dir.clone());
    let listed = invoke(&app, &restarted, "hosts:list", json!({})).await;
    assert_eq!(listed["ok"], json!(true), "重启后 hosts:list: {listed}");
    let after_hosts = listed["data"].as_array().unwrap();
    assert_eq!(after_hosts.len(), 2, "重启后主机数量必须保持 2 台");
    assert_eq!(after_hosts[0]["id"], json!(id1));
    assert_eq!(after_hosts[0]["host"], json!("10.30.0.1"));
    assert_eq!(after_hosts[0]["hasPassword"], json!(true));
    assert_eq!(after_hosts[0]["passwordLen"], json!(pw.chars().count()));
    assert_eq!(after_hosts[0]["hasKey"], json!(true));
    assert_eq!(after_hosts[0]["hasPassphrase"], json!(true));
    assert_eq!(after_hosts[1]["id"], json!(id2));
    assert_eq!(after_hosts[1]["host"], json!("10.30.0.2"));
    for h in after_hosts {
        for forbidden in [
            "password",
            "privateKey",
            "passphrase",
            "passwordEnc",
            "privateKeyEnc",
            "passphraseEnc",
        ] {
            assert!(
                h.get(forbidden).is_none(),
                "重启后 hosts:list 不得泄露敏感键 {forbidden}: {h}"
            );
        }
    }

    let revealed_pw = invoke(
        &app,
        &restarted,
        "hosts:revealSecret",
        json!({ "id": id1, "field": "password" }),
    )
    .await;
    assert_eq!(revealed_pw["ok"], json!(true));
    assert_eq!(revealed_pw["data"]["value"], json!(pw));

    let revealed_pp = invoke(
        &app,
        &restarted,
        "hosts:revealSecret",
        json!({ "id": id1, "field": "passphrase" }),
    )
    .await;
    assert_eq!(revealed_pp["ok"], json!(true));
    assert_eq!(revealed_pp["data"]["value"], json!(pp));

    let full = restarted.store.host_full(&id1).unwrap();
    assert_eq!(full["password"], json!(pw));
    assert_eq!(full["privateKey"], json!(pem));
    assert_eq!(full["passphrase"], json!(pp));

    std::fs::remove_dir_all(&dir).ok();
}
