// `ai:threads*` / `ai:guard-path` / `ai:redact` 命令层的黑盒测试。
//
// 这些 IPC 是 P1「历史双轨持久化 + 主机文件引用守卫」的唯一入口：
// - 命令分支写错（少字段 / 少钳制 / 把 redact 抄成另一套规则）不会被前端单测发现；
// - `settings:save` 的 ai 白名单漏掉 maxThreads 会让上限静默回到默认值，
//   这里从设置写入到 `ai:threads` 回报的生效上限整条链路一起断言。
//
// 走 `commands::ai_data_invoke(&AppState, …)`：与 `nebula_invoke` 里同一条实现，
// 但不需要构造 Tauri runtime（这几条分支本来也不碰窗口 / 对话框）。
#![cfg(not(windows))]

use nebulashell_lib::commands::{ai_data_invoke, AppState};
use nebulashell_lib::config::Store;
use nebulashell_lib::forward::ForwardService;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

fn mock_state(tag: &str) -> (AppState, PathBuf) {
    let dir = std::env::temp_dir().join(format!("nb-ai-ipc-{}-{}", tag, std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let store = Arc::new(Store::load_plain(dir.clone()));
    let remote_targets = nebulashell_lib::ssh::RemoteTargets::default();
    let ssh = Arc::new(nebulashell_lib::ssh::SshService::new(
        store.clone(),
        remote_targets.clone(),
    ));
    let threads_dir = dir.join("threads");
    let state = AppState {
        store: store.clone(),
        ssh: ssh.clone(),
        rdp: nebulashell_lib::rdp::RdpService::new(store.clone(), ssh.clone()),
        vnc: nebulashell_lib::vnc::VncService::new(store.clone(), ssh.clone()),
        forwards: ForwardService::new(remote_targets),
        transfers: Arc::new(nebulashell_lib::transfer::TransferManager::new(
            ssh.clone(),
            dir.clone(),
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
        ai_threads: Arc::new(nebulashell_lib::ai_threads::AiThreads::load(threads_dir)),
        updater: Default::default(),
    };
    (state, dir)
}

fn invoke(state: &AppState, channel: &str, payload: Value) -> Value {
    ai_data_invoke(state, channel, &payload)
        .unwrap_or_else(|| panic!("{channel} 应该由 ai_data_invoke 处理"))
        .unwrap_or_else(|e| panic!("{channel} 调用失败: {e}"))
}

fn thread(id: &str, title: &str) -> Value {
    json!({
        "id": id,
        "title": title,
        "pinned": false,
        "updatedAt": 1000,
        "history": [{ "role": "user", "content": "export PASSWORD=\"hunter2\"" }],
        "entries": [{ "kind": "message", "role": "user", "text": "hi" }],
    })
}

#[test]
fn threads_ipc_saves_lists_deletes_and_clears() {
    let (state, dir) = mock_state("threads");
    let data = invoke(&state, "ai:threads", json!({}));
    assert_eq!(data["ok"], json!(true));
    assert_eq!(data["data"]["threads"].as_array().unwrap().len(), 0);
    assert_eq!(data["data"]["maxThreads"], json!(100), "缺省上限 100");

    let saved = invoke(
        &state,
        "ai:threadsSave",
        json!({ "thread": thread("t1", "排查 502") }),
    );
    assert_eq!(saved["data"]["saved"], json!(true));
    assert_eq!(saved["data"]["evicted"].as_array().unwrap().len(), 0);

    let listed = invoke(&state, "ai:threads", json!({}));
    let arr = listed["data"]["threads"].as_array().unwrap();
    assert_eq!(arr.len(), 1);
    assert_eq!(arr[0]["id"], json!("t1"));
    assert_eq!(arr[0]["title"], json!("排查 502"));

    // 缺 thread 字段要被拒绝（不能把空对象写进磁盘）
    let bad = invoke(&state, "ai:threadsSave", json!({ "thread": "nope" }));
    assert_eq!(bad["ok"], json!(false));

    // 删除：ids 为空不动数据
    let none = invoke(&state, "ai:threadsDelete", json!({ "ids": [] }));
    assert_eq!(none["data"]["removed"], json!(0));
    let removed = invoke(&state, "ai:threadsDelete", json!({ "ids": ["t1"] }));
    assert_eq!(removed["data"]["removed"], json!(1));
    assert_eq!(
        invoke(&state, "ai:threads", json!({}))["data"]["threads"]
            .as_array()
            .unwrap()
            .len(),
        0
    );

    // clear 的三种模式：empty 保留有历史的会话，unpinned 保留置顶
    let mut pinned = thread("pin", "置顶");
    pinned["pinned"] = json!(true);
    let mut with_hist = thread("hist", "有历史");
    with_hist["history"] = json!([{ "role": "user", "content": "hi" }]);
    with_hist["entries"] = json!([{ "kind": "message", "role": "user", "text": "hi" }]);
    let mut empty = thread("empty", "空");
    empty["history"] = json!([]);
    empty["entries"] = json!([]);
    for t in [pinned, with_hist, empty] {
        invoke(&state, "ai:threadsSave", json!({ "thread": t }));
    }
    let cleared = invoke(
        &state,
        "ai:threadsClear",
        json!({ "mode": "empty", "keepId": "hist" }),
    );
    assert_eq!(cleared["data"]["removed"], json!(1), "只清理空会话");
    let after = invoke(&state, "ai:threads", json!({}));
    let ids: Vec<String> = after["data"]["threads"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["id"].as_str().unwrap().to_string())
        .collect();
    assert!(ids.contains(&"pin".to_string()));
    assert!(ids.contains(&"hist".to_string()));
    assert!(!ids.contains(&"empty".to_string()));

    let unpinned = invoke(
        &state,
        "ai:threadsClear",
        json!({ "mode": "unpinned", "keepId": "pin" }),
    );
    assert_eq!(unpinned["data"]["removed"], json!(1), "非置顶被清掉");
    let all = invoke(&state, "ai:threadsClear", json!({ "mode": "all" }));
    assert_eq!(all["data"]["removed"], json!(1));

    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn threads_save_redacts_secrets_on_disk() {
    let (state, dir) = mock_state("redact");
    invoke(
        &state,
        "ai:threadsSave",
        json!({ "thread": thread("t1", "口令") }),
    );
    // 队列是去抖落盘的：这里直接触发一次同步刷盘，断言真正写进磁盘的内容。
    state.ai_threads.flush_now();
    let path = state.ai_threads.path();
    let raw = std::fs::read_to_string(&path).unwrap();
    assert!(!raw.contains("hunter2"), "明文口令不得落盘: {raw}");
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn settings_save_persists_max_threads_and_threads_reports_it() {
    let (state, dir) = mock_state("maxthreads");
    // 白名单必须接受合法值
    let saved = state
        .store
        .save_settings(&json!({ "ai": { "maxThreads": 64 } }))
        .unwrap();
    assert_eq!(saved["ai"]["maxThreads"], json!(64));
    let listed = invoke(&state, "ai:threads", json!({}));
    assert_eq!(
        listed["data"]["maxThreads"],
        json!(64),
        "生效上限跟设置一致"
    );

    // 越界钳制：低于 20 / 高于 500
    let low = state
        .store
        .save_settings(&json!({ "ai": { "maxThreads": 3 } }))
        .unwrap();
    assert_eq!(low["ai"]["maxThreads"], json!(20));
    let high = state
        .store
        .save_settings(&json!({ "ai": { "maxThreads": 9000 } }))
        .unwrap();
    assert_eq!(high["ai"]["maxThreads"], json!(500));
    assert_eq!(
        invoke(&state, "ai:threads", json!({}))["data"]["maxThreads"],
        json!(500)
    );

    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn guard_path_and_redact_ipc_share_the_rust_policy() {
    let (state, dir) = mock_state("guard");
    let single = invoke(&state, "ai:guard-path", json!({ "path": "/etc/shadow" }));
    assert_eq!(single["data"]["policy"], json!("deny"));
    let home_key = invoke(&state, "ai:guard-path", json!({ "path": "~/.ssh/id_rsa" }));
    assert_eq!(
        home_key["data"]["policy"],
        json!("deny"),
        "~ 开头的私钥同样是 Deny"
    );

    let batch = invoke(
        &state,
        "ai:guard-path",
        json!({ "paths": ["/etc/nginx/nginx.conf", ".env.production", "/etc/shadow", "~/.ssh/id_ed25519"] }),
    );
    assert_eq!(
        batch["data"]["policies"],
        json!(["allow", "redact", "deny", "deny"])
    );

    let redacted = invoke(
        &state,
        "ai:redact",
        json!({ "text": "export PASSWORD=\"hunter2\" && curl -H 'Authorization: Bearer abcdefghijklmnop'" }),
    );
    assert_eq!(redacted["data"]["count"], json!(2));
    let text = redacted["data"]["text"].as_str().unwrap();
    assert!(!text.contains("hunter2"));
    assert!(!text.contains("abcdefghijklmnop"));

    let clean = invoke(&state, "ai:redact", json!({ "text": "ls -lh /var/log" }));
    assert_eq!(clean["data"]["count"], json!(0), "未命中时零变故");
    assert_eq!(clean["data"]["text"], json!("ls -lh /var/log"));

    // 未登记的命令交给调用方（不能在这里假装处理了）
    assert!(ai_data_invoke(&state, "ai:chat", &json!({})).is_none());

    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn threads_export_writes_markdown_through_test_hook() {
    let (state, dir) = mock_state("export");
    let out = dir.join("thread.md");
    std::env::set_var("NEBULA_TEST_SAVE_PATH", &out);
    let res = invoke(
        &state,
        "ai:threadsExport",
        json!({ "markdown": "# 排查记录\n\n- nginx 502", "defaultName": "排查.md" }),
    );
    std::env::remove_var("NEBULA_TEST_SAVE_PATH");
    assert_eq!(
        res["data"]["path"],
        json!(out.to_string_lossy().to_string())
    );
    assert!(std::fs::read_to_string(&out).unwrap().contains("nginx 502"));

    let empty = invoke(&state, "ai:threadsExport", json!({ "markdown": "" }));
    assert_eq!(empty["ok"], json!(false), "空内容不落盘");

    let _ = std::fs::remove_dir_all(dir);
}
