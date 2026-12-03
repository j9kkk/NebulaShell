// 主机「运维备注」(opsNote) 字段的导入/导出白名单与校验回归。
//
// 验收口径（P2 · D2-5）：
// - 主机保存时空缺 → 空字符串；显式写入的多行备注原样保留；
// - 导出白名单包含 opsNote，导入回来不丢字段（往返一致）；
// - 导入校验拒绝非字符串/超长/含不可见控制字符的备注。
use nebulashell_lib::config::Store;
use serde_json::{json, Value};
use std::path::PathBuf;

fn store(tag: &str) -> (Store, PathBuf) {
    let dir = std::env::temp_dir().join(format!("nbs-opsnote-{}-{}", tag, std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    (Store::load_plain(dir.clone()), dir)
}

const NOTE: &str = "生产主网关，修改 nginx 须先 nginx -t\n并避开 19:00 流量峰";

#[test]
fn ops_note_defaults_empty_and_persists() {
    let (s, dir) = store("save");
    let plain = s
        .save_host(&json!({ "name": "web-1", "host": "10.0.0.1", "password": "pw" }))
        .unwrap();
    assert_eq!(plain["opsNote"], json!(""), "新主机缺省必须是空字符串");

    let saved = s
        .save_host(&json!({
            "id": plain["id"], "name": "web-1", "host": "10.0.0.1", "opsNote": NOTE
        }))
        .unwrap();
    assert_eq!(saved["opsNote"], json!(NOTE));
    // 重新加载（落盘 → 读回）仍保留字段
    let reopened = Store::load_plain(dir.clone());
    let host = reopened
        .list_hosts()
        .into_iter()
        .find(|h| h["name"] == json!("web-1"))
        .expect("主机应已落盘");
    assert_eq!(host["opsNote"], json!(NOTE));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn ops_note_survives_export_import_roundtrip() {
    let (src, dsrc) = store("src");
    let saved = src
        .save_host(&json!({
            "name": "gw-prod", "host": "10.0.0.9", "tags": ["prod"], "opsNote": NOTE
        }))
        .unwrap();
    assert_eq!(saved["opsNote"], json!(NOTE));

    let export = src
        .export_hosts_scoped(&json!({ "mode": "all" }), None, false, false)
        .unwrap();
    let hosts = export["hosts"].as_array().unwrap();
    assert_eq!(hosts.len(), 1);
    assert_eq!(
        hosts[0]["opsNote"],
        json!(NOTE),
        "导出白名单必须带 opsNote，否则跨机迁移会丢运维备注"
    );

    let text = serde_json::to_string(&export).unwrap();
    let (dst, ddst) = store("dst");
    let applied = dst.apply_hosts(&text, None, &json!({})).unwrap();
    assert_eq!(applied["added"], json!(1));
    let host = dst.list_hosts().into_iter().next().unwrap();
    assert_eq!(host["opsNote"], json!(NOTE), "导入回来不能丢 opsNote");
    let _ = std::fs::remove_dir_all(&dsrc);
    let _ = std::fs::remove_dir_all(&ddst);
}

#[test]
fn ops_note_import_validation_is_structured() {
    let bad = vec![
        (json!(123), "必须是字符串"),
        (json!("x".repeat(501)), "过长"),
        (json!("bad\u{7}ctrl"), "控制字符"),
    ];
    for (value, needle) in bad {
        let item = json!({ "host": "10.0.0.1", "opsNote": value });
        let issues = nebulashell_lib::host_io::validate_items("", &[item], 4);
        let hit = issues
            .iter()
            .find(|i| i.field == "opsNote")
            .unwrap_or_else(|| panic!("opsNote 非法值必须报错：{value}"));
        assert!(hit.reason.contains(needle), "{}", hit.reason);
        assert_eq!(hit.code(), "E_NOTE");
    }
    let ok = json!({ "host": "10.0.0.1", "opsNote": NOTE });
    let issues: Vec<Value> = nebulashell_lib::host_io::validate_items("", &[ok], 4)
        .iter()
        .filter(|i| i.field == "opsNote")
        .map(|i| i.to_json(""))
        .collect();
    assert!(issues.is_empty(), "合法多行备注不应报错：{issues:?}");
}
