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
