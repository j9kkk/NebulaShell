use super::Store;
use serde_json::json;
use std::path::PathBuf;

fn tmp_dir(tag: &str) -> PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let dir = std::env::temp_dir().join(format!(
        "nebula-config-test-{}-{}-{}",
        tag,
        std::process::id(),
        nanos
    ));
    let _ = std::fs::remove_dir_all(&dir);
    dir
}

#[test]
fn ai_default_exec_mode_defaults_to_auto_and_roundtrips() {
    let store = Store::load_plain(tmp_dir("exec-default"));
    let s = store.get_settings();
    assert_eq!(s["ai"]["defaultExecMode"], json!("auto"), "缺省必须为 auto");
    for mode in ["manual", "auto", "full"] {
        let s = store
            .save_settings(&json!({ "ai": { "defaultExecMode": mode } }))
            .unwrap();
        assert_eq!(
            s["ai"]["defaultExecMode"],
            json!(mode),
            "白名单必须落盘 {mode}"
        );
        let reloaded = Store::load_plain(store.dir.clone()).get_settings();
        assert_eq!(
            reloaded["ai"]["defaultExecMode"],
            json!(mode),
            "重启读回 {mode}"
        );
    }
    // 非法值写端归一为 auto,不能静默保留脏字符串
    let s = store
        .save_settings(&json!({ "ai": { "defaultExecMode": "yolo" } }))
        .unwrap();
    assert_eq!(s["ai"]["defaultExecMode"], json!("auto"));
    let _ = std::fs::remove_dir_all(&store.dir);
}

#[test]
fn ai_default_exec_mode_load_normalizes_legacy_and_invalid_values() {
    let dir = tmp_dir("exec-legacy");
    std::fs::create_dir_all(&dir).unwrap();
    let legacy = json!({
        "version": 1, "hosts": [], "snippets": [], "forwards": [], "bookmarks": [], "history": [],
        "knownHosts": {},
        "settings": { "ai": { "provider": "custom", "protocol": "openai", "baseUrl": "", "model": "m1", "models": [] } }
    });
    std::fs::write(
        dir.join("nebulashell-config.json"),
        serde_json::to_string_pretty(&legacy).unwrap(),
    )
    .unwrap();
    let s = Store::load_plain(dir.clone()).get_settings();
    assert_eq!(
        s["ai"]["defaultExecMode"],
        json!("auto"),
        "老配置缺键补 auto"
    );

    let mut bogus = legacy.clone();
    bogus["settings"]["ai"]["defaultExecMode"] = json!("bogus");
    std::fs::write(
        dir.join("nebulashell-config.json"),
        serde_json::to_string_pretty(&bogus).unwrap(),
    )
    .unwrap();
    let s = Store::load_plain(dir.clone()).get_settings();
    assert_eq!(s["ai"]["defaultExecMode"], json!("auto"), "未知值回落 auto");

    let mut manual = legacy;
    manual["settings"]["ai"]["defaultExecMode"] = json!("manual");
    std::fs::write(
        dir.join("nebulashell-config.json"),
        serde_json::to_string_pretty(&manual).unwrap(),
    )
    .unwrap();
    let s = Store::load_plain(dir.clone()).get_settings();
    assert_eq!(s["ai"]["defaultExecMode"], json!("manual"), "合法老值保留");
    let _ = std::fs::remove_dir_all(&dir);
}

/// 任务 1：先发起的异步落盘即使被阻塞在写锁之前，待新状态提交后再执行时，
/// 必须在获取 `write_lock` 之后重新取最新快照，绝不能用旧快照覆盖磁盘上的新状态。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn concurrent_store_save_async_never_overwrites_newer_state_with_stale_snapshot() {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{mpsc, Arc};

    let dir = tmp_dir("ordered-save-before-lock");
    let store = Arc::new(Store::load(dir.clone()));
    store
        .save_host(&json!({ "name": "v1-host", "host": "10.0.0.1" }))
        .unwrap();

    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let release_rx = Arc::new(std::sync::Mutex::new(release_rx));
    let armed = Arc::new(AtomicBool::new(true));
    store.set_before_write_lock_hook_for_test(Some(Arc::new(move || {
        if armed.swap(false, Ordering::SeqCst) {
            entered_tx.send(()).unwrap();
            release_rx.lock().unwrap().recv().unwrap();
        }
    })));

    // 1. 状态处于 V1 时先发起异步写盘 Task A，并在获取 write_lock 前被确定性阻塞
    let store_a = store.clone();
    let task_a = tokio::spawn(async move { store_a.save_async().await });
    entered_rx
        .recv()
        .expect("Task A 应确定性停在 write_lock 之前");

    // 2. 主线程更新为 V2 并完成落盘
    store
        .save_host(&json!({ "name": "v2-host", "host": "10.0.0.2" }))
        .unwrap();
    let mid_raw = std::fs::read_to_string(dir.join("nebulashell-config.json")).unwrap();
    assert!(mid_raw.contains("v2-host"), "V2 应已落盘");

    // 3. 放行先发起的 Task A，验证其拿锁后写的是最新快照而非 V1
    release_tx.send(()).unwrap();
    task_a.await.unwrap().unwrap();

    let final_raw = std::fs::read_to_string(dir.join("nebulashell-config.json")).unwrap();
    let doc: serde_json::Value = serde_json::from_str(&final_raw).unwrap();
    let names: Vec<&str> = doc["hosts"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|h| h["name"].as_str())
        .collect();
    assert_eq!(
        names,
        vec!["v1-host", "v2-host"],
        "先发起的旧保存绝不能覆盖较新的提交"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// 任务 1：在途写盘持有 `write_lock` 写旧快照 V1 期间发生新变更并触发第二次落盘，
/// 两次落盘严格串行，最终磁盘文件恒为最新状态 V2。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn concurrent_store_in_flight_disk_write_serializes_before_newer_save() {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{mpsc, Arc};

    let dir = tmp_dir("ordered-save-in-lock");
    let store = Arc::new(Store::load(dir.clone()));
    assert!(store.add_history(json!("h1"), json!("root@h1"), "echo v1"));

    let (in_write_tx, in_write_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let release_rx = Arc::new(std::sync::Mutex::new(release_rx));
    let armed = Arc::new(AtomicBool::new(true));
    store.set_before_disk_write_hook_for_test(Some(Arc::new(move || {
        if armed.swap(false, Ordering::SeqCst) {
            in_write_tx.send(()).unwrap();
            release_rx.lock().unwrap().recv().unwrap();
        }
    })));

    // 1. Task A 持有 write_lock 且已拍下 V1 快照，在真正落盘前被阻塞
    let store_a = store.clone();
    let task_a = tokio::spawn(async move { store_a.save_async().await });
    in_write_rx
        .recv()
        .expect("Task A 应确定性持 write_lock 停在写盘前");

    // 2. 在 Task A 持锁写盘期间，内存推进到 V2，随后发起 Task B 并确认其已进入阻塞线程池争抢 write_lock
    assert!(store.add_history(json!("h1"), json!("root@h1"), "echo v2"));
    let (b_entered_tx, b_entered_rx) = mpsc::channel();
    let b_armed = Arc::new(AtomicBool::new(true));
    store.set_before_write_lock_hook_for_test(Some(Arc::new(move || {
        if b_armed.swap(false, Ordering::SeqCst) {
            b_entered_tx.send(()).unwrap();
        }
    })));
    let store_b = store.clone();
    let task_b = tokio::spawn(async move { store_b.save_async().await });
    b_entered_rx
        .recv()
        .expect("Task B 应在放行 Task A 前已到达 write_lock 争抢点");

    // 3. 放行 Task A，等待两轮串行写盘全部完成
    release_tx.send(()).unwrap();
    task_a.await.unwrap().unwrap();
    task_b.await.unwrap().unwrap();

    let final_raw = std::fs::read_to_string(dir.join("nebulashell-config.json")).unwrap();
    let doc: serde_json::Value = serde_json::from_str(&final_raw).unwrap();
    let cmds: Vec<&str> = doc["history"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|h| h["cmd"].as_str())
        .collect();
    assert_eq!(
        cmds,
        vec!["echo v1", "echo v2"],
        "最终磁盘文件必须保留最新状态 V2"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// 任务 2：磁盘配置文件损坏或不可读时进入保护态，退出 `flush_now()` 与自动/显式写盘均不得覆盖原文件；
/// 只有显式 `backup_corrupt_and_unlock` 将损坏文件备份为 `*.corrupt.*.bak` 后才允许写入。
#[tokio::test]
async fn corrupt_config_file_is_protected_from_flush_and_writes_until_backed_up() {
    let dir = tmp_dir("corrupt-protect");
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("nebulashell-config.json");
    let raw_corrupt = b"{ \"hosts\": [ broken json !!!";
    std::fs::write(&file, raw_corrupt).unwrap();

    let store = Store::load(dir.clone());
    assert!(store.is_degraded(), "损坏 JSON 必须进入保护态");
    assert!(store.load_error().is_some());

    // 自动刷盘与退出 flush_now 均不得覆盖损坏原文件
    store.flush_now();
    store.mark_dirty();
    assert!(!store.flush_if_dirty(), "保护态下 flush_if_dirty 不得写盘");
    assert!(
        !store.flush_if_dirty_async().await,
        "保护态下 flush_if_dirty_async 不得写盘"
    );

    // 显式保存/写操作也必须拒绝，不覆盖原文件
    assert!(store.save().is_err());
    assert!(store.save_async().await.is_err());
    assert!(store
        .save_host(&json!({ "name": "new", "host": "10.0.0.9" }))
        .is_err());
    assert!(store
        .save_settings(&json!({ "terminal": { "fontSize": 14 } }))
        .is_err());
    assert!(store
        .save_cloud_account("", "acc", "tencent", "ak", "sk", "")
        .is_err());
    assert!(store.record_known_host("10.0.0.1:22", "fp1").is_err());

    assert_eq!(
        std::fs::read(&file).unwrap(),
        raw_corrupt,
        "原损坏文件字节必须原封不动，不得被默认空配置覆盖"
    );

    // 显式备份恢复：损坏原文件转移为 *.corrupt.*.bak，随后允许正常写入
    let bak = store
        .backup_corrupt_and_unlock()
        .expect("备份恢复应成功")
        .expect("应返回备份路径");
    let bak_name = bak.file_name().unwrap().to_string_lossy().to_string();
    assert!(
        bak_name.starts_with("nebulashell-config.json.corrupt.") && bak_name.ends_with(".bak"),
        "备份文件名应符合 *.corrupt.<ts>.bak 约定: {bak_name}"
    );
    assert_eq!(
        std::fs::read(&bak).unwrap(),
        raw_corrupt,
        "备份文件必须完整保留原始损坏字节"
    );
    assert!(!store.is_degraded(), "备份后保护态应解除");
    store
        .save_host(&json!({ "name": "recovered", "host": "10.0.0.10" }))
        .expect("解除保护态后应允许显式写入");
    let reloaded = Store::load(dir.clone());
    assert!(!reloaded.is_degraded());
    assert_eq!(reloaded.list_hosts().len(), 1);
    let _ = std::fs::remove_dir_all(&dir);

    // 非对象顶层 JSON 与 IO 读取失败（路径为目录）同样触发保护态且不覆写
    let dir2 = tmp_dir("corrupt-non-object");
    std::fs::create_dir_all(&dir2).unwrap();
    let file2 = dir2.join("nebulashell-config.json");
    std::fs::write(&file2, b"[1, 2, 3]").unwrap();
    let store2 = Store::load(dir2.clone());
    assert!(store2.is_degraded());
    store2.flush_now();
    assert_eq!(std::fs::read(&file2).unwrap(), b"[1, 2, 3]");
    let _ = std::fs::remove_dir_all(&dir2);

    let dir3 = tmp_dir("corrupt-io-err");
    let file3 = dir3.join("nebulashell-config.json");
    std::fs::create_dir_all(&file3).unwrap(); // 目录占位 → read_to_string 触发 IsADirectory IO 错误
    let store3 = Store::load(dir3.clone());
    assert!(store3.is_degraded(), "IO 读取失败必须进入保护态");
    store3.flush_now();
    assert!(file3.is_dir(), "保护态不得破坏原路径");
    let _ = std::fs::remove_dir_all(&dir3);
}

/// 任务 3：凭据加密失败时禁止静默降级写入 `plain:`，同时保留对历史 `plain:` 的兼容只读解密，
/// 且 `dec_checked` 严格区分空凭据与损坏/旧格式密文。
#[test]
fn credential_enc_fails_closed_without_plain_fallback_and_dec_handles_legacy_and_corrupt() {
    use base64::Engine;

    let dir = tmp_dir("cred-fail-closed");
    let store = Store::load(dir.clone());

    // 1. 加密失败 → enc() 返回 Err，绝不降级输出 plain:
    store.set_fail_encrypt_for_test(true);
    let err = store
        .enc("top-secret-pw")
        .expect_err("加密失败必须报错，绝不得降级为 plain:");
    assert!(!err.contains("plain:"), "错误信息不得包含降级编码: {err}");
    // 空密码仍合法放行
    assert_eq!(store.enc("").unwrap(), "");

    // 写主机/设置/云账号均阻断且不污染内存或磁盘
    assert!(store
        .save_host(&json!({ "name": "s1", "host": "10.1.1.1", "password": "pw1" }))
        .is_err());
    assert!(store.list_hosts().is_empty(), "加密失败不得把主机写入内存");
    assert!(
        !dir.join("nebulashell-config.json").exists(),
        "加密失败不得写盘"
    );
    assert!(store
        .save_settings(&json!({ "ai": { "apiKey": "sk-secret" } }))
        .is_err());
    assert!(store
        .save_cloud_account("", "tc", "tencent", "ak1", "sk1", "")
        .is_err());

    // 2. 正常加密走 aes:，绝不生成 plain:
    store.set_fail_encrypt_for_test(false);
    let cipher = store.enc("real-pw-123").unwrap();
    assert!(cipher.starts_with("aes:"), "新凭据必须走 aes: 加密");
    assert_eq!(
        store.dec_checked(&cipher).unwrap(),
        Some("real-pw-123".into())
    );

    // 3. 历史 plain: 格式保持只读兼容解密
    let legacy_plain = format!(
        "plain:{}",
        base64::engine::general_purpose::STANDARD.encode("legacy-中文-pw".as_bytes())
    );
    assert_eq!(
        store.dec_checked(&legacy_plain).unwrap(),
        Some("legacy-中文-pw".into())
    );
    assert_eq!(store.dec(&legacy_plain), "legacy-中文-pw");

    // 4. dec_checked 严格区分「空凭据」与「损坏/不可读密文」
    assert_eq!(
        store.dec_checked("").unwrap(),
        None,
        "空凭据应返回 Ok(None)"
    );
    assert!(store.dec_checked("aes:!!!not-base64!!!").is_err());
    assert!(store.dec_checked("aes:AAAA").is_err());
    assert!(store.dec_checked("plain:!!!bad!!!").is_err());
    assert!(store.dec_checked("enc:legacy-keyring").is_err());
    assert!(store.dec_checked("unknown-garbage").is_err());

    // 空密码主机 reveal_host_secret 正常返回空串，损坏密文返回明确错误
    let empty_host = store
        .save_host(&json!({ "name": "no-pw", "host": "10.2.2.2" }))
        .unwrap();
    let hid = empty_host["id"].as_str().unwrap();
    assert_eq!(store.reveal_host_secret(hid, "password").unwrap(), "");
    {
        let mut data = store.data.lock().unwrap();
        data["hosts"][0]["passwordEnc"] = json!("aes:corrupt-cipher");
    }
    assert!(
        store.reveal_host_secret(hid, "password").is_err(),
        "损坏密文在显式揭示时必须返回错误"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

/// Sol P1 回归：容器字段类型损坏（如 `{"settings": "bad"}`、`{"settings": {"ai": [1,2]}}` 等）
/// 启动时绝不触发 serde_json panic，必须进入保护态且 `flush_now()` 原封不动保留原文件。
#[test]
fn corrupt_container_types_never_panic_and_enter_degraded_protection() {
    let cases = [
        ("settings-str", r#"{"settings": "bad"}"#),
        ("settings-ai-arr", r#"{"settings": {"ai": [1, 2]}}"#),
        ("settings-clouds-str", r#"{"settings": {"clouds": "bad"}}"#),
        (
            "settings-clouds-tc-num",
            r#"{"settings": {"clouds": {"tencent": 123}}}"#,
        ),
        ("settings-term-num", r#"{"settings": {"terminal": 42}}"#),
        (
            "settings-accounts-obj",
            r#"{"settings": {"cloudAccounts": {}}}"#,
        ),
        ("hosts-str", r#"{"hosts": "bad"}"#),
        ("hosts-null-item", r#"{"hosts": [null]}"#),
        ("forwards-str-item", r#"{"forwards": ["bad"]}"#),
        ("bookmarks-num-item", r#"{"bookmarks": [1]}"#),
        ("snippets-null-item", r#"{"snippets": [null]}"#),
        (
            "cloud-accounts-null-item",
            r#"{"settings": {"cloudAccounts": [null]}}"#,
        ),
        (
            "settings-ai-models-null-item",
            r#"{"settings": {"ai": {"models": [null]}}}"#,
        ),
        (
            "settings-ai-models-str-item",
            r#"{"settings": {"ai": {"models": ["gpt-4"]}}}"#,
        ),
        (
            "settings-ai-tool-support-arr",
            r#"{"settings": {"ai": {"toolSupport": []}}}"#,
        ),
        (
            "settings-term-themes-null-item",
            r#"{"settings": {"terminal": {"customThemes": [null]}}}"#,
        ),
        (
            "settings-ui-fav-null-item",
            r#"{"settings": {"ui": {"favoriteHostIds": [null]}}}"#,
        ),
        (
            "settings-ui-collapsed-num-item",
            r#"{"settings": {"ui": {"collapsedGroups": [123]}}}"#,
        ),
        (
            "settings-kb-null-item",
            r#"{"settings": {"keybindings": {"tab.new": [null]}}}"#,
        ),
        ("groups-num", r#"{"groups": 123}"#),
        ("groups-bad-item", r#"{"groups": [123]}"#),
        ("known-hosts-arr", r#"{"knownHosts": []}"#),
        ("bookmarks-obj", r#"{"bookmarks": {}}"#),
        ("forwards-bool", r#"{"forwards": true}"#),
        ("history-str", r#"{"history": "bad"}"#),
    ];
    for (tag, raw) in cases {
        let dir = tmp_dir(&format!("schema-{tag}"));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("nebulashell-config.json");
        std::fs::write(&file, raw.as_bytes()).unwrap();
        let store = Store::load(dir.clone());
        assert!(
            store.is_degraded(),
            "损坏容器类型 {tag} 必须进入保护态: {raw}"
        );
        store.flush_now();
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            raw,
            "保护态 flush_now 不得覆写 {tag}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // 缺失字段的空对象 {} 应正常补齐默认值，不误判损坏
    let ok_dir = tmp_dir("schema-empty-obj");
    std::fs::create_dir_all(&ok_dir).unwrap();
    std::fs::write(ok_dir.join("nebulashell-config.json"), b"{}").unwrap();
    let ok_store = Store::load(ok_dir.clone());
    assert!(!ok_store.is_degraded(), "缺失字段的空对象应正常补齐默认值");
    let _ = std::fs::remove_dir_all(&ok_dir);
}

/// Sol P2 回归：保护态下 `history:add` / `history:clear` 拒绝修改且返回错误；
/// `record_known_host_if_unchanged` 重复提交同一指纹也绝不得误报 `Persisted`。
#[tokio::test]
async fn degraded_store_blocks_history_mutations_and_never_reports_known_host_persisted() {
    use super::KnownHostRecord;

    let dir = tmp_dir("degraded-bypasses");
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("nebulashell-config.json");
    std::fs::write(&file, b"{ bad json").unwrap();

    let state = crate::state::AppState::for_test(dir.clone());
    assert!(state.store.is_degraded());

    // 1. Store 层 & IPC 层 history:add / history:clear 均拒绝
    assert!(state
        .store
        .try_add_history(json!("h1"), json!("root@h1"), "ls")
        .is_err());
    assert!(!state.store.add_history(json!("h1"), json!("root@h1"), "ls"));
    assert!(state.store.try_history_clear("").is_err());

    let app = tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap()
        .handle()
        .clone();
    let add_res = crate::commands::nebula_invoke_generic(
        app.clone(),
        &state,
        "history:add".into(),
        json!({ "hostId": "h1", "host": "root@h1", "cmd": "whoami" }),
    )
    .await
    .unwrap();
    assert_eq!(add_res["ok"], json!(false), "保护态 history:add 必须拒绝");
    let clear_res = crate::commands::nebula_invoke_generic(
        app,
        &state,
        "history:clear".into(),
        json!({ "hostId": "h1" }),
    )
    .await
    .unwrap();
    assert_eq!(
        clear_res["ok"],
        json!(false),
        "保护态 history:clear 必须拒绝"
    );
    assert!(
        state.store.history_list("", "", 50).is_empty(),
        "保护态不得修改内存历史"
    );

    // 2. record_known_host_if_unchanged 首次与再次命中同指纹均必须返回 SavedInMemoryOnly
    let first = state
        .store
        .record_known_host_if_unchanged("10.0.0.1:22", None, "SHA256:aaa");
    assert!(
        matches!(first, KnownHostRecord::SavedInMemoryOnly(_)),
        "保护态首次记录应返回 SavedInMemoryOnly，实际: {first:?}"
    );
    let second = state
        .store
        .record_known_host_if_unchanged("10.0.0.1:22", None, "SHA256:aaa");
    assert!(
        matches!(second, KnownHostRecord::SavedInMemoryOnly(_)),
        "保护态再次提交同一指纹仍必须返回 SavedInMemoryOnly，绝不得误报 Persisted，实际: {second:?}"
    );
    assert_eq!(std::fs::read(&file).unwrap(), b"{ bad json");
    let _ = std::fs::remove_dir_all(&dir);
}

/// Sol P2 回归：损坏文件备份绝不覆盖已有同名备份文件，且不可访问路径（权限错误）不折叠为 NotFound、不误解除保护态。
#[test]
fn backup_corrupt_file_preserves_existing_backups_and_respects_permission_errors() {
    let dir = tmp_dir("backup-no-clobber");
    std::fs::create_dir_all(&dir).unwrap();
    let existing_bak = dir.join("nebulashell-config.json.corrupt.fixed.bak");
    std::fs::write(&existing_bak, b"earlier-backup-content").unwrap();
    let corrupt_file = dir.join("nebulashell-config.json");
    std::fs::write(&corrupt_file, b"{ newly-corrupt").unwrap();

    let created = super::backup_corrupt_file_with_stem(
        &dir,
        "nebulashell-config.json",
        "nebulashell-config.json.corrupt.fixed",
    )
    .expect("遇到已有备份应自动递增后缀而非失败或覆盖")
    .expect("应返回新备份路径");
    assert_eq!(
        created.file_name().unwrap().to_string_lossy(),
        "nebulashell-config.json.corrupt.fixed.1.bak"
    );
    assert_eq!(
        std::fs::read(&existing_bak).unwrap(),
        b"earlier-backup-content",
        "已有同名备份文件必须原封不动"
    );
    assert_eq!(std::fs::read(&created).unwrap(), b"{ newly-corrupt");
    let _ = std::fs::remove_dir_all(&dir);

    // 损坏路径为目录且目标位置已存在同名空目录时，create_dir 必须跳过已有空目录绝不覆盖
    let dir_case = tmp_dir("backup-dir-no-clobber");
    std::fs::create_dir_all(&dir_case).unwrap();
    let existing_empty_dir = dir_case.join("nebulashell-config.json.corrupt.dirtest.bak");
    std::fs::create_dir(&existing_empty_dir).unwrap();
    let corrupt_dir = dir_case.join("nebulashell-config.json");
    std::fs::create_dir(&corrupt_dir).unwrap();
    std::fs::write(corrupt_dir.join("marker.txt"), b"keep-dir-data").unwrap();

    let dir_bak = super::backup_corrupt_file_with_stem(
        &dir_case,
        "nebulashell-config.json",
        "nebulashell-config.json.corrupt.dirtest",
    )
    .expect("遇到已有同名空目录应自动递增后缀而非覆盖")
    .expect("应返回新容器目录路径");
    assert_eq!(
        dir_bak.file_name().unwrap().to_string_lossy(),
        "nebulashell-config.json.corrupt.dirtest.1.bak"
    );
    assert!(
        std::fs::read_dir(&existing_empty_dir)
            .unwrap()
            .next()
            .is_none(),
        "已有的同名空备份目录必须保持原样不被覆盖"
    );
    assert_eq!(
        std::fs::read(dir_bak.join("nebulashell-config.json").join("marker.txt")).unwrap(),
        b"keep-dir-data",
        "损坏目录应完整移入新建唯一容器目录内"
    );
    let _ = std::fs::remove_dir_all(&dir_case);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let dir2 = tmp_dir("backup-perm-err");
        std::fs::create_dir_all(&dir2).unwrap();
        let file2 = dir2.join("nebulashell-config.json");
        std::fs::write(&file2, b"{ bad").unwrap();
        let store = Store::load(dir2.clone());
        assert!(store.is_degraded());

        // 剥夺父目录遍历权限，模拟 metadata 报 PermissionDenied（非 root 生效）
        std::fs::set_permissions(&dir2, std::fs::Permissions::from_mode(0o000)).unwrap();
        let is_perm_denied = std::fs::metadata(&file2)
            .is_err_and(|e| e.kind() == std::io::ErrorKind::PermissionDenied);
        if is_perm_denied {
            let res = store.backup_corrupt_and_unlock();
            assert!(res.is_err(), "权限错误绝不能折叠为 NotFound 误解锁");
            assert!(store.is_degraded(), "备份失败后必须保持保护态");
        }
        std::fs::set_permissions(&dir2, std::fs::Permissions::from_mode(0o700)).unwrap();
        let _ = std::fs::remove_dir_all(&dir2);
    }
}

/// Sol P2 回归：保留式合并（云刷新）与非覆盖导入遇到本地坏密文时绝不静默当作空凭据替换；
/// 且批量导入若后项加密失败，前项不得在 `keys/` 目录留下孤儿私钥文件。
#[test]
fn corrupt_ciphertext_preserved_on_merge_import_and_failed_import_leaves_no_orphan_keys() {
    let dir = tmp_dir("corrupt-merge-import");
    let store = Store::load(dir.clone());
    let saved = store
        .save_host(&json!({
            "name": "cloud-a",
            "host": "10.9.9.1",
            "port": 22,
            "username": "root",
            "password": "orig-pw",
            "cloud": { "provider": "tencent", "instanceId": "ins-1", "region": "ap-guangzhou" }
        }))
        .unwrap();
    let hid = saved["id"].as_str().unwrap().to_string();

    // 模拟原主机的 passwordEnc 密文损坏
    {
        let mut data = store.data.lock().unwrap();
        data["hosts"][0]["passwordEnc"] = json!("aes:corrupt-bad-cipher");
    }
    store.save().unwrap();

    // 1. 云刷新（不带 id、匹配 cloud 实例 → preserve=true）携带新密码：不得覆盖坏密文
    store
        .save_host(&json!({
            "name": "cloud-a",
            "host": "10.9.9.1",
            "port": 22,
            "username": "root",
            "password": "cloud-new-pw",
            "cloud": { "provider": "tencent", "instanceId": "ins-1", "region": "ap-guangzhou" }
        }))
        .unwrap();
    {
        let data = store.data.lock().unwrap();
        assert_eq!(
            data["hosts"][0]["passwordEnc"],
            json!("aes:corrupt-bad-cipher"),
            "保留式合并不得把坏密文当空凭据静默替换"
        );
    }

    // 2. 非覆盖导入同名端点带新密码：不得误判为 credOnly，也不得覆盖坏密文
    let import_doc = json!({
        "app": "nebulashell",
        "version": 1,
        "hosts": [{
            "name": "cloud-a",
            "host": "10.9.9.1",
            "port": 22,
            "username": "root",
            "password": "import-new-pw"
        }]
    });
    let text = serde_json::to_string(&import_doc).unwrap();
    let preview = store.inspect_hosts_detailed(&text, None).unwrap();
    assert_eq!(
        preview["counts"]["credOnly"],
        json!(0),
        "含坏密文的主机不得误判为 credOnly"
    );
    store
        .apply_hosts_with(&text, None, &json!({}), false)
        .unwrap();
    {
        let data = store.data.lock().unwrap();
        assert_eq!(
            data["hosts"][0]["passwordEnc"],
            json!("aes:corrupt-bad-cipher"),
            "非覆盖导入不得把坏密文当空凭据静默替换"
        );
    }

    // 显式编辑覆盖（带 id，preserve=false）允许用户修复密码
    store
        .save_host(&json!({
            "id": hid,
            "name": "cloud-a",
            "host": "10.9.9.1",
            "port": 22,
            "username": "root",
            "password": "fixed-pw"
        }))
        .unwrap();
    assert_eq!(
        store.reveal_host_secret(&hid, "password").unwrap(),
        "fixed-pw"
    );

    // 3. 批量导入：第 1 台带私钥文件，第 2 台加密失败 → 整批失败且 keys/ 下不得残留第 1 台私钥
    let dir2 = tmp_dir("import-orphan-key");
    let store2 = Store::load(dir2.clone());
    let creds_plain = serde_json::to_string(&json!([
        {
            "id": "src-1",
            "keyFile": { "name": "id_host1", "content": "-----BEGIN OPENSSH PRIVATE KEY-----\nTEST\n-----END OPENSSH PRIVATE KEY-----" }
        },
        {
            "id": "src-2",
            "password": "will-fail-encrypt"
        }
    ]))
    .unwrap();
    let creds_block = super::crypto::encrypt_builtin(creds_plain.as_bytes()).unwrap();
    let batch_doc = json!({
        "app": "nebulashell",
        "version": 4,
        "hosts": [
            { "id": "src-1", "name": "k-host", "host": "10.8.8.1", "port": 22, "username": "root" },
            { "id": "src-2", "name": "p-host", "host": "10.8.8.2", "port": 22, "username": "root" }
        ],
        "passwordsIncluded": true,
        "credentials": creds_block
    });
    let batch_text = serde_json::to_string(&batch_doc).unwrap();
    store2.set_fail_encrypt_for_test(true);
    assert!(
        store2
            .apply_hosts_with(&batch_text, None, &json!({}), false)
            .is_err(),
        "第 2 台主机加密失败必须中止整批导入"
    );
    let keys_dir = dir2.join("keys");
    let leaked: Vec<_> = std::fs::read_dir(&keys_dir)
        .ok()
        .map(|rd| rd.flatten().collect())
        .unwrap_or_default();
    assert!(
        leaked.is_empty(),
        "后项加密失败时不得残留前项私钥文件: {leaked:?}"
    );
    assert!(
        store2.list_hosts().is_empty(),
        "失败导入不得污染内存主机列表"
    );

    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&dir2);
}

/// Sol P2 回归：覆盖导入命中已有私钥文件且后续配置写盘失败时，
/// 原有私钥文件内容必须完整恢复，不得被删掉或留下半写临时文件。
#[test]
fn overwrite_import_restores_existing_key_file_when_config_write_fails() {
    let dir = tmp_dir("import-restore-key");
    let store = Store::load(dir.clone());

    let saved = store
        .save_host(&json!({
            "name": "key-host",
            "host": "10.7.7.1",
            "port": 22,
            "username": "root",
            "authType": "key"
        }))
        .unwrap();
    let hid = saved["id"].as_str().unwrap().to_string();
    let keys_dir = dir.join("keys");
    std::fs::create_dir_all(&keys_dir).unwrap();
    let key_file = keys_dir.join(format!("{hid}-id_rsa"));
    let orig_key_bytes =
        b"-----BEGIN OPENSSH PRIVATE KEY-----\nORIGINAL-SECRET\n-----END OPENSSH PRIVATE KEY-----";
    std::fs::write(&key_file, orig_key_bytes).unwrap();
    #[cfg(unix)]
    let orig_ino = {
        use std::os::unix::fs::MetadataExt;
        std::fs::metadata(&key_file).unwrap().ino()
    };
    store
        .save_host(&json!({
            "id": hid,
            "name": "key-host",
            "host": "10.7.7.1",
            "port": 22,
            "username": "root",
            "authType": "key",
            "keyPath": key_file.to_string_lossy()
        }))
        .unwrap();

    // 制造配置落盘必然失败（将 nebulashell-config.json 替换为目录占位，但 keys/ 仍可写）
    let cfg_file = dir.join("nebulashell-config.json");
    std::fs::remove_file(&cfg_file).unwrap();
    std::fs::create_dir(&cfg_file).unwrap();

    let creds_plain = serde_json::to_string(&json!([
        {
            "id": "src-key-1",
            "keyFile": {
                "name": "id_rsa",
                "content": "-----BEGIN OPENSSH PRIVATE KEY-----\nNEW-OVERWRITE\n-----END OPENSSH PRIVATE KEY-----"
            }
        }
    ]))
    .unwrap();
    let creds_block = super::crypto::encrypt_builtin(creds_plain.as_bytes()).unwrap();
    let doc = json!({
        "app": "nebulashell",
        "version": 4,
        "hosts": [{
            "id": "src-key-1",
            "name": "key-host-renamed",
            "host": "10.7.7.1",
            "port": 22,
            "username": "root",
            "authType": "key"
        }],
        "passwordsIncluded": true,
        "credentials": creds_block
    });
    let text = serde_json::to_string(&doc).unwrap();
    let err = store
        .apply_hosts_with(&text, None, &json!({ "src-key-1": "overwrite" }), false)
        .expect_err("配置写盘失败时导入必须返回错误");
    assert!(!err.is_empty());

    assert_eq!(
        std::fs::read(&key_file).unwrap(),
        orig_key_bytes,
        "配置写盘失败回滚后，原有私钥文件必须完整恢复为原字节"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        assert_eq!(
            std::fs::metadata(&key_file).unwrap().ino(),
            orig_ino,
            "覆盖导入回滚必须走同目录 rename 零拷贝恢复，保持原文件 inode 不变"
        );
    }
    let leftovers: Vec<_> = std::fs::read_dir(&keys_dir)
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().to_string())
        .filter(|n| n.ends_with(".tmp") || n.ends_with(".bak"))
        .collect();
    assert!(
        leftovers.is_empty(),
        "原子私钥写入失败回滚后不得残留 .tmp/.bak 文件: {leftovers:?}"
    );

    // 2. 若回滚阶段 rename 也发生失败（如目标位置被非空目录占位导致无法 rename 归位），
    // 错误必须附加进最终返回的 Err，绝不静默丢弃。
    let hook_key_file = key_file.clone();
    store.set_before_disk_write_hook_for_test(Some(std::sync::Arc::new(move || {
        let _ = std::fs::remove_file(&hook_key_file);
        let _ = std::fs::create_dir(&hook_key_file);
        let _ = std::fs::write(hook_key_file.join("blocker"), b"x");
    })));
    let err_with_rb = store
        .apply_hosts_with(&text, None, &json!({ "src-key-1": "overwrite" }), false)
        .expect_err("配置写盘与私钥回滚同时失败时必须返回错误");
    store.set_before_disk_write_hook_for_test(None);
    assert!(
        err_with_rb.contains("私钥回滚失败") && err_with_rb.contains("恢复原私钥"),
        "回滚错误必须附加到最终返回错误中，实际: {err_with_rb}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// Sol P2 回归：私钥目标路径为目录（或非普通文件）时，必须立即拒绝覆盖，
/// 绝不 `rename` 搬走原目录，原目录与内部文件完好不动且零 `.tmp`/`.bak` 残留。
#[test]
fn import_key_install_rejects_directory_target_and_preserves_directory() {
    let dir = tmp_dir("import-key-dir-target");
    let store = Store::load(dir.clone());
    let saved = store
        .save_host(&json!({
            "name": "dir-target-host",
            "host": "10.7.7.9",
            "port": 22,
            "username": "root",
            "authType": "key"
        }))
        .unwrap();
    let hid = saved["id"].as_str().unwrap().to_string();
    let keys_dir = dir.join("keys");
    let key_dir_target = keys_dir.join(format!("{hid}-id_rsa"));
    std::fs::create_dir_all(&key_dir_target).unwrap();
    let marker = key_dir_target.join("keep.txt");
    std::fs::write(&marker, b"do-not-move-dir").unwrap();

    // 1. 底层安装原语直接返回明确错误，绝不 rename 搬走目录
    let direct_err = super::import_apply::install_key_file_with_backup(
        &keys_dir,
        &key_dir_target,
        b"NEW-KEY-BYTES",
    )
    .err()
    .expect("私钥目标为目录时 install_key_file_with_backup 必须拒绝");
    assert!(
        direct_err.to_string().contains("私钥目标路径不是普通文件"),
        "应返回非普通文件错误，实际: {direct_err}"
    );
    assert!(key_dir_target.is_dir(), "原目录必须留在原位");
    assert_eq!(std::fs::read(&marker).unwrap(), b"do-not-move-dir");

    // 2. 经 apply_hosts_with 覆盖导入同样拒绝该私钥安装并记录告警，目录完好无临时/备份残留
    let creds_plain = serde_json::to_string(&json!([
        {
            "id": "src-dir-1",
            "keyFile": {
                "name": "id_rsa",
                "content": "-----BEGIN OPENSSH PRIVATE KEY-----\nSHOULD-NOT-OVERWRITE-DIR\n-----END OPENSSH PRIVATE KEY-----"
            }
        }
    ]))
    .unwrap();
    let creds_block = super::crypto::encrypt_builtin(creds_plain.as_bytes()).unwrap();
    let doc = json!({
        "app": "nebulashell",
        "version": 4,
        "hosts": [{
            "id": "src-dir-1",
            "name": "dir-target-host",
            "host": "10.7.7.9",
            "port": 22,
            "username": "root",
            "authType": "key"
        }],
        "passwordsIncluded": true,
        "credentials": creds_block
    });
    let res = store
        .apply_hosts_with(
            &serde_json::to_string(&doc).unwrap(),
            None,
            &json!({ "src-dir-1": "overwrite" }),
            false,
        )
        .unwrap();
    let warn = res["rows"][0]["warnings"][0].as_str().unwrap_or("");
    assert!(
        warn.contains("私钥目标路径不是普通文件"),
        "覆盖导入遇到目录占位必须上报非普通文件错误，实际: {}",
        res["rows"][0]
    );
    assert!(key_dir_target.is_dir(), "导入后原目录必须依然完好在原路径");
    assert_eq!(std::fs::read(&marker).unwrap(), b"do-not-move-dir");
    let leftovers: Vec<_> = std::fs::read_dir(&keys_dir)
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().to_string())
        .filter(|n| n.ends_with(".tmp") || n.ends_with(".bak"))
        .collect();
    assert!(
        leftovers.is_empty(),
        "拒绝目录目标后不得残留 .tmp/.bak 文件: {leftovers:?}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

fn bulk_cloud_payload(idx: usize, account_id: &str, ip: &str) -> serde_json::Value {
    json!({
        "name": format!("cvm-{idx}"),
        "host": ip,
        "port": 22,
        "username": "root",
        "authType": "password",
        "group": "腾讯云",
        "tags": ["腾讯云", "ap-shanghai"],
        "cloud": {
            "accountId": account_id,
            "provider": "cvm",
            "region": "ap-shanghai",
            "instanceId": format!("ins-{idx:03}")
        }
    })
}

#[test]
fn save_hosts_commits_100_cloud_hosts_in_single_disk_write_and_preserves_on_reimport() {
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };

    let dir = tmp_dir("bulk-save-100-hosts");
    std::fs::create_dir_all(&dir).unwrap();
    let store = Store::load_plain(dir.clone());
    let acc = store
        .save_cloud_account("", "主账号", "tencent", "AKIDTEST", "mock-secret", "")
        .unwrap();
    let acc_id = acc["id"].as_str().unwrap().to_string();

    let writes = Arc::new(AtomicUsize::new(0));
    let writes_hook = writes.clone();
    store.set_before_disk_write_hook_for_test(Some(Arc::new(move || {
        writes_hook.fetch_add(1, Ordering::SeqCst);
    })));

    let batch: Vec<serde_json::Value> = (0..100)
        .map(|i| bulk_cloud_payload(i, &acc_id, &format!("10.0.1.{}", i + 1)))
        .collect();
    let saved = store.save_hosts(&batch).unwrap();
    assert_eq!(saved.len(), 100);
    assert_eq!(
        writes.load(Ordering::SeqCst),
        1,
        "100 台批量导入必须只写盘 1 次"
    );
    assert_eq!(store.list_hosts().len(), 100);

    // 重载磁盘确认全部 100 台已落盘
    let reloaded = Store::load_plain(dir.clone());
    assert_eq!(reloaded.list_hosts().len(), 100);

    // 给第 1 台补密码后，批量重新拉取更新全部 100 台 IP：仍为 1 次写盘且保留密码与数量
    let first_id = saved[0]["id"].as_str().unwrap().to_string();
    store
        .save_host(&json!({
            "id": first_id,
            "name": "custom-web-0",
            "host": "10.0.1.1",
            "password": "keep-my-password"
        }))
        .unwrap();
    writes.store(0, Ordering::SeqCst);

    let refreshed: Vec<serde_json::Value> = (0..100)
        .map(|i| bulk_cloud_payload(i, &acc_id, &format!("10.0.2.{}", i + 1)))
        .collect();
    let updated = store.save_hosts(&refreshed).unwrap();
    assert_eq!(updated.len(), 100);
    assert_eq!(
        writes.load(Ordering::SeqCst),
        1,
        "100 台批量刷新同样必须只写盘 1 次"
    );
    assert_eq!(store.list_hosts().len(), 100);
    let full0 = store.host_full(&first_id).unwrap();
    assert_eq!(full0["host"], "10.0.2.1");
    assert_eq!(full0["name"], "custom-web-0");
    assert_eq!(full0["password"], "keep-my-password");

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn save_hosts_mid_batch_failure_is_atomic_with_zero_disk_writes() {
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };

    let dir = tmp_dir("bulk-save-mid-fail");
    std::fs::create_dir_all(&dir).unwrap();
    let store = Store::load_plain(dir.clone());
    let acc = store
        .save_cloud_account("", "有效账号", "tencent", "AKIDTEST", "mock-secret", "")
        .unwrap();
    let acc_id = acc["id"].as_str().unwrap().to_string();
    let existing = store
        .save_host(&json!({ "name": "keep-existing", "host": "192.0.2.1" }))
        .unwrap();

    let writes = Arc::new(AtomicUsize::new(0));
    let writes_hook = writes.clone();
    store.set_before_disk_write_hook_for_test(Some(Arc::new(move || {
        writes_hook.fetch_add(1, Ordering::SeqCst);
    })));

    // 第 50 台引用已删除账号
    let mut batch: Vec<serde_json::Value> = (0..100)
        .map(|i| bulk_cloud_payload(i, &acc_id, &format!("10.1.0.{}", i + 1)))
        .collect();
    batch[49]["cloud"]["accountId"] = json!("deleted-account-id");

    let err = store.save_hosts(&batch).unwrap_err();
    assert!(err.contains("第 50 台主机"), "应指出失败序号: {err}");
    assert!(err.contains("云账号已删除"), "应透出根因: {err}");
    assert_eq!(writes.load(Ordering::SeqCst), 0, "校验失败不得写盘");
    assert_eq!(store.list_hosts().len(), 1, "内存不得留下前 49 台半截提交");
    assert_eq!(store.list_hosts()[0]["id"], existing["id"]);

    // 第 30 台缺少 host 地址
    let mut batch2: Vec<serde_json::Value> = (0..60)
        .map(|i| bulk_cloud_payload(i, &acc_id, &format!("10.2.0.{}", i + 1)))
        .collect();
    batch2[29]["host"] = json!("   ");

    let err2 = store.save_hosts(&batch2).unwrap_err();
    assert!(err2.contains("第 30 台主机"), "应指出失败序号: {err2}");
    assert!(err2.contains("主机地址不能为空"), "应透出根因: {err2}");
    assert_eq!(writes.load(Ordering::SeqCst), 0, "校验失败不得写盘");
    assert_eq!(store.list_hosts().len(), 1);

    // 重载磁盘确认文件同样只有原主机
    let reloaded = Store::load_plain(dir.clone());
    assert_eq!(reloaded.list_hosts().len(), 1);
    assert_eq!(reloaded.list_hosts()[0]["id"], existing["id"]);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn save_hosts_encrypt_failure_leaves_store_unchanged() {
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };

    let dir = tmp_dir("bulk-save-enc-fail");
    std::fs::create_dir_all(&dir).unwrap();
    let store = Store::load_plain(dir.clone());
    store.set_fail_encrypt_for_test(true);

    let writes = Arc::new(AtomicUsize::new(0));
    let writes_hook = writes.clone();
    store.set_before_disk_write_hook_for_test(Some(Arc::new(move || {
        writes_hook.fetch_add(1, Ordering::SeqCst);
    })));

    let batch = vec![
        json!({ "name": "h1", "host": "10.0.0.1" }),
        json!({ "name": "h2", "host": "10.0.0.2", "password": "secret" }),
    ];
    let err = store.save_hosts(&batch).unwrap_err();
    assert!(err.contains("第 2 台主机"), "{err}");
    assert_eq!(writes.load(Ordering::SeqCst), 0);
    assert!(store.list_hosts().is_empty());

    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[test]
fn save_hosts_disk_write_failure_keeps_memory_and_reload_unchanged() {
    use std::os::unix::fs::PermissionsExt;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };

    let dir = tmp_dir("bulk-save-disk-fail");
    std::fs::create_dir_all(&dir).unwrap();
    let store = Store::load_plain(dir.clone());
    let acc = store
        .save_cloud_account("", "主账号", "tencent", "AKIDTEST", "mock-secret", "")
        .unwrap();
    let acc_id = acc["id"].as_str().unwrap().to_string();
    let existing = store
        .save_host(&json!({
            "name": "keep-before-disk-fail",
            "host": "192.0.2.10",
            "password": "orig-password"
        }))
        .unwrap();
    let existing_id = existing["id"].as_str().unwrap().to_string();
    let cfg_path = dir.join("nebulashell-config.json");
    let before_raw = std::fs::read_to_string(&cfg_path).unwrap();

    let writes = Arc::new(AtomicUsize::new(0));
    let writes_hook = writes.clone();
    store.set_before_disk_write_hook_for_test(Some(Arc::new(move || {
        writes_hook.fetch_add(1, Ordering::SeqCst);
    })));

    // 真实文件系统不可写：校验/加密全部通过并进入写盘，落盘因权限拒绝失败
    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o500)).unwrap();
    let batch = vec![
        bulk_cloud_payload(1, &acc_id, "10.9.0.1"),
        bulk_cloud_payload(2, &acc_id, "10.9.0.2"),
    ];
    let res = store.save_hosts(&batch);
    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();

    assert!(res.is_err(), "只读目录写盘失败时 save_hosts 必须返回 Err");
    assert_eq!(
        writes.load(Ordering::SeqCst),
        1,
        "应确实进入真实写盘阶段而非提前校验失败"
    );

    // 内存中主机列表、原主机凭据必须保持原样
    let mem_hosts = store.list_hosts();
    assert_eq!(mem_hosts.len(), 1, "真实写盘失败不得污染内存主机列表");
    assert_eq!(mem_hosts[0]["id"], json!(existing_id));
    assert_eq!(mem_hosts[0]["host"], json!("192.0.2.10"));
    assert_eq!(
        store.host_full(&existing_id).unwrap()["password"],
        json!("orig-password")
    );

    // 磁盘原文件字节完全不变且无 .tmp 残留，重载后也保持原样
    assert_eq!(
        std::fs::read_to_string(&cfg_path).unwrap(),
        before_raw,
        "写盘失败后配置文件内容必须原样保留"
    );
    let tmp_leftovers: Vec<String> = std::fs::read_dir(&dir)
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().to_string())
        .filter(|n| n.ends_with(".tmp"))
        .collect();
    assert!(
        tmp_leftovers.is_empty(),
        "写盘失败后不得残留 .tmp 文件: {tmp_leftovers:?}"
    );

    let reloaded = Store::load_plain(dir.clone());
    let reloaded_hosts = reloaded.list_hosts();
    assert_eq!(reloaded_hosts.len(), 1, "重启重载后只能看到原有主机");
    assert_eq!(reloaded_hosts[0]["id"], json!(existing_id));
    assert_eq!(
        reloaded.host_full(&existing_id).unwrap()["password"],
        json!("orig-password")
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn list_hosts_strips_encrypted_creds_and_host_full_hides_pointer() {
    let dir = std::env::temp_dir().join(format!("nb-cfg-f001-{}", uuid::Uuid::new_v4()));
    let store = Store::load_plain(dir.clone());
    let saved = store
        .save_host(&json!({
            "name": "sec-host",
            "host": "192.0.2.55",
            "username": "root",
            "authType": "password",
            "password": "s3cr3t-value"
        }))
        .unwrap();
    let saved_id = saved["id"].as_str().unwrap().to_string();

    let listed = store.list_hosts();
    assert_eq!(listed.len(), 1);
    for forbidden in [
        "password",
        "privateKey",
        "passphrase",
        "passwordEnc",
        "privateKeyEnc",
        "passphraseEnc",
    ] {
        assert!(
            listed[0].get(forbidden).is_none(),
            "list_hosts 返回不得含敏感字段 {forbidden}"
        );
    }
    assert_eq!(listed[0]["hasPassword"], json!(true));

    let err = store.host_full("non-existent-id").unwrap_err();
    assert!(
        !err.contains("0x") && !err.contains(&saved_id) && !err.contains("non-existent-id"),
        "host_full 错误不得泄漏堆指针、其它主机 ID 或请求 ID: {err}"
    );

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let mode = std::fs::metadata(dir.join("nebulashell-config.json"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600, "配置文件权限应为 0o600");
    }

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn decrypt_with_passphrase_rejects_excessive_scrypt_params() {
    use base64::Engine as _;
    let build_blob = |log_n: u8, r: u32, p: u32| {
        let mut blob = Vec::new();
        blob.extend_from_slice(b"NBS1");
        blob.push(log_n);
        blob.extend_from_slice(&r.to_be_bytes());
        blob.extend_from_slice(&p.to_be_bytes());
        blob.extend_from_slice(&[0u8; 16 + 12 + 16]);
        base64::engine::general_purpose::STANDARD.encode(&blob)
    };
    for (log_n, r, p) in [(24, 8, 1), (15, 64, 1), (15, 8, 32), (0, 8, 1), (18, 16, 1)] {
        let err = super::crypto::decrypt_with_passphrase("pass", &build_blob(log_n, r, p))
            .expect_err("超大或零 scrypt 参数必须被立即拒绝");
        assert!(
            err.contains("超出安全范围"),
            "期望安全范围错误，实际: {err}"
        );
    }
}
