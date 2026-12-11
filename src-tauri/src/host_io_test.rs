//! 导入/导出回归:解析、校验、行号反馈、幂等与字段对齐。
use crate::config::Store;
use crate::host_io::{
    decode_import_bytes, item_lines, read_import_file, MAX_IMPORT_BYTES, MAX_IMPORT_HOSTS,
};
use serde_json::{json, Value};

fn tmp_store(tag: &str) -> Store {
    let dir = std::env::temp_dir().join(format!(
        "nebula-host-io-test-{}-{}",
        tag,
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    Store::load_plain(dir)
}

fn pretty(value: &Value) -> String {
    serde_json::to_string_pretty(value).unwrap()
}

fn line_of(text: &str, needle: &str) -> usize {
    text.lines()
        .position(|l| l.contains(needle))
        .map(|i| i + 1)
        .unwrap_or_else(|| panic!("找不到 {}:\n{}", needle, text))
}

// ---------------- 解析:编码 / BOM / 超限 ----------------

#[test]
fn import_accepts_utf8_bom_utf16_and_rejects_non_utf8() {
    let plain = "{\n  \"version\": 4,\n  \"hosts\": [{\"id\": \"a\", \"host\": \"10.0.0.1\"}]\n}";

    let mut utf8_bom = vec![0xEF, 0xBB, 0xBF];
    utf8_bom.extend_from_slice(plain.as_bytes());
    assert_eq!(decode_import_bytes("bom.json", &utf8_bom).unwrap(), plain);

    let mut utf16_le = vec![0xFF, 0xFE];
    for unit in plain.encode_utf16() {
        utf16_le.extend_from_slice(&unit.to_le_bytes());
    }
    assert_eq!(decode_import_bytes("le.json", &utf16_le).unwrap(), plain);

    let mut utf16_be = vec![0xFE, 0xFF];
    for unit in plain.encode_utf16() {
        utf16_be.extend_from_slice(&unit.to_be_bytes());
    }
    assert_eq!(decode_import_bytes("be.json", &utf16_be).unwrap(), plain);

    let err = decode_import_bytes("gbk.json", &[0x7B, 0xFF, 0x00]).unwrap_err();
    assert!(err.contains("不是 UTF-8"), "错误应说明编码问题: {}", err);
    assert!(err.contains("gbk.json"), "错误应带文件名: {}", err);

    let huge = vec![b' '; MAX_IMPORT_BYTES + 1];
    let err = decode_import_bytes("huge.json", &huge).unwrap_err();
    assert!(err.contains("导入文件过大"), "{}", err);
}

#[test]
fn import_read_file_reports_missing_and_oversized() {
    let err = read_import_file("/definitely/not/here.json").unwrap_err();
    assert!(err.contains("不存在"), "{}", err);

    let dir = std::env::temp_dir().join(format!("nebula-host-io-big-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("big.json");
    std::fs::write(&path, vec![b' '; MAX_IMPORT_BYTES + 1]).unwrap();
    let err = read_import_file(path.to_str().unwrap()).unwrap_err();
    assert!(err.contains("过大"), "{}", err);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn item_lines_maps_records_to_real_lines() {
    let text = pretty(&json!({
        "app": "nebulashell", "version": 4,
        "hosts": [
            { "id": "a", "host": "10.0.0.1" },
            { "id": "b", "host": "10.0.0.2" }
        ],
        "credentials": null
    }));
    let lines = item_lines(&text);
    assert_eq!(lines.len(), 2, "{:?}", lines);
    assert_eq!(lines[0], record_line(&text, "a"));
    assert_eq!(lines[1], record_line(&text, "b"));

    // 根数组(旧格式)也要能定位
    let root = pretty(&json!([{ "host": "a" }, { "host": "b" }]));
    let lines = item_lines(&root);
    assert_eq!(lines.len(), 2);
    assert_eq!(root.lines().nth(lines[0] - 1).unwrap().trim(), "{");
    assert_eq!(root.lines().nth(lines[1] - 1).unwrap().trim(), "{");
}

/// 记录起始行 = 该记录 `{` 所在行(serde 会把对象按键排序,不能假设 id 在第一行)。
fn record_line(text: &str, id: &str) -> usize {
    let id_line = line_of(text, &format!("\"id\": \"{}\"", id));
    let lines: Vec<&str> = text.lines().collect();
    for i in (0..id_line.saturating_sub(1)).rev() {
        if lines[i].trim() == "{" {
            return i + 1;
        }
    }
    id_line
}

#[test]
fn json_syntax_error_keeps_line_and_column() {
    let store = tmp_store("syntax");
    let text = "{\n  \"hosts\": [\n    {\"id\": \"a\",}\n  ]\n}";
    let err = store.import_hosts(text, None).unwrap_err();
    assert!(err.contains("第 3 行"), "{}", err);
    assert!(err.contains("列"), "{}", err);
    assert!(
        !err.contains(" at line "),
        "不应重复 serde 的英文位置: {}",
        err
    );
}

#[test]
fn import_accepts_bom_prefixed_text_directly() {
    let store = tmp_store("bom-import");
    let text = format!(
        "\u{feff}{}",
        pretty(&json!({
            "version": 4,
            "hosts": [{ "id": "a", "name": "a", "host": "10.0.0.1" }]
        }))
    );
    let r = store.import_hosts(&text, None).unwrap();
    assert_eq!(r["added"], json!(1));
    assert_eq!(store.list_hosts().len(), 1);
}

// ---------------- 校验:行号 + 字段 + 原因 ----------------

#[test]
fn invalid_rows_report_line_field_reason_and_rollback_everything() {
    let store = tmp_store("invalid-rows");
    let text = pretty(&json!({
        "version": 4,
        "hosts": [
            { "id": "ok", "name": "ok", "host": "10.0.0.1" },
            { "id": "blank", "name": "blank", "host": "   " },
            { "id": "port", "name": "port", "host": "10.0.0.2", "port": 70000 }
        ]
    }));
    let err = store.import_hosts(&text, None).unwrap_err();
    let bad_line = record_line(&text, "blank");
    let port_line = record_line(&text, "port");
    assert!(err.contains(&format!("第 {} 行", bad_line)), "{}", err);
    assert!(err.contains("字段 host"), "{}", err);
    assert!(err.contains("主机地址不能为空"), "{}", err);
    assert!(err.contains(&format!("第 {} 行", port_line)), "{}", err);
    assert!(err.contains("字段 port"), "{}", err);
    assert!(err.contains("70000"), "{}", err);
    assert!(err.contains("共 2 处问题"), "{}", err);
    assert!(err.contains("已全部回滚"), "{}", err);
    assert_eq!(store.list_hosts().len(), 0, "校验失败必须整份回滚");
}

#[test]
fn duplicate_host_and_duplicate_id_are_rejected_with_both_lines() {
    let store = tmp_store("dupes");
    let text = pretty(&json!({
        "version": 4,
        "hosts": [
            { "id": "a", "name": "a", "host": "10.0.0.1", "port": 22, "username": "root" },
            { "id": "a", "name": "b", "host": "10.0.0.2" },
            { "id": "c", "name": "a", "host": "10.0.0.1", "port": 22, "username": "root" }
        ]
    }));
    let err = store.import_hosts(&text, None).unwrap_err();
    let first = record_line(&text, "a");
    let third = record_line(&text, "c");
    assert!(err.contains("字段 id"), "{}", err);
    assert!(err.contains("主机 ID 重复"), "{}", err);
    assert!(err.contains(&format!("第 {} 行", first)), "{}", err);
    assert!(err.contains("字段 host"), "{}", err);
    assert!(err.contains("同一主机"), "{}", err);
    assert!(err.contains(&format!("第 {} 行", third)), "{}", err);
    assert_eq!(store.list_hosts().len(), 0);
}

#[test]
fn same_endpoint_with_different_config_is_allowed() {
    // 同一台机器上的跳板机与目标机可以是两条独立配置(名称/标签/跳板不同)。
    let store = tmp_store("same-endpoint");
    let text = pretty(&json!({
        "version": 4,
        "hosts": [
            { "id": "a", "name": "jump", "host": "10.9.9.9", "username": "root" },
            { "id": "b", "name": "target", "host": "10.9.9.9", "username": "root",
              "jumpIds": ["a"], "initcmd": "echo ready", "tags": ["ops"] }
        ]
    }));
    let r = store.import_hosts(&text, None).unwrap();
    assert_eq!(r["added"], json!(2));
    assert_eq!(store.list_hosts().len(), 2);
}

#[test]
fn dangling_jump_reference_is_rejected_per_line() {
    let store = tmp_store("jump-dangling");
    let text = pretty(&json!({
        "version": 4,
        "hosts": [
            { "id": "a", "name": "a", "host": "10.0.0.1", "jumpIds": ["ghost"] }
        ]
    }));
    let err = store.import_hosts(&text, None).unwrap_err();
    assert!(err.contains("字段 jumpIds"), "{}", err);
    assert!(err.contains("ghost"), "{}", err);
    assert!(
        err.contains(&format!("第 {} 行", record_line(&text, "a"))),
        "{}",
        err
    );
}

#[test]
fn field_level_validation_covers_name_auth_session_ai_tags_cloud() {
    let store = tmp_store("fields");
    let text = pretty(&json!({
        "version": 4,
        "hosts": [{
            "id": "a", "host": "10.0.0.1", "name": "",
            "authType": "telnet", "sessionLog": "sometimes", "aiAccess": "always",
            "tags": [""],
            "cloud": { "provider": "tencent" }
        }]
    }));
    let err = store.import_hosts(&text, None).unwrap_err();
    for field in [
        "name",
        "authType",
        "sessionLog",
        "aiAccess",
        "tags",
        "cloud",
    ] {
        assert!(
            err.contains(&format!("字段 {}", field)),
            "缺少 {}: {}",
            field,
            err
        );
    }
}

#[test]
fn empty_and_oversized_host_lists_are_rejected() {
    let store = tmp_store("empty");
    let err = store
        .import_hosts(&pretty(&json!({ "version": 4, "hosts": [] })), None)
        .unwrap_err();
    assert!(err.contains("没有主机记录"), "{}", err);

    let hosts: Vec<Value> = (0..=MAX_IMPORT_HOSTS)
        .map(|i| json!({ "id": format!("h{}", i), "host": "10.0.0.1" }))
        .collect();
    let err = store
        .import_hosts(&pretty(&json!({ "version": 4, "hosts": hosts })), None)
        .unwrap_err();
    assert!(err.contains("超过单次导入上限"), "{}", err);
}

/// 问题很多时只列前 12 条,其余给计数 —— 错误串不能被 100 行坏数据撑爆。
#[test]
fn issue_list_is_capped() {
    let store = tmp_store("cap");
    let hosts: Vec<Value> = (0..20)
        .map(|i| json!({ "id": format!("h{}", i), "host": "" }))
        .collect();
    let err = store
        .import_hosts(&pretty(&json!({ "version": 4, "hosts": hosts })), None)
        .unwrap_err();
    assert!(err.contains("共 20 处问题"), "{}", err);
    assert!(err.contains("另有 8 处"), "{}", err);
}

// ---------------- 字段对齐:导出 → 导入 ----------------

#[test]
fn export_fields_roundtrip_through_import() {
    let store = tmp_store("parity");
    let jump = store
        .save_host(&json!({ "name": "jump", "host": "10.0.0.9", "port": 2200, "username": "ops" }))
        .unwrap();
    let jump_id = jump["id"].as_str().unwrap().to_string();
    store
        .save_host(&json!({
            "name": "web", "host": "10.0.0.10", "port": 2222, "username": "admin",
            "authType": "key", "keyPath": "/tmp/id_ed25519", "group": "prod",
            "tags": ["a", "b"], "jumpIds": [jump_id], "initcmd": "uptime",
            "sessionLog": "always", "aiAccess": "deny"
        }))
        .unwrap();

    let exported = store.export_hosts().unwrap();
    let expected_keys: std::collections::BTreeSet<&str> = [
        "id",
        "name",
        "host",
        "protocol",
        "port",
        "username",
        "domain",
        "authType",
        "keyPath",
        "group",
        "tags",
        "jumpIds",
        "initcmd",
        "cloud",
        "sessionLog",
        "aiAccess",
        "opsNote",
    ]
    .into_iter()
    .collect();
    for host in exported["hosts"].as_array().unwrap() {
        let keys: std::collections::BTreeSet<&str> = host
            .as_object()
            .unwrap()
            .keys()
            .map(|k| k.as_str())
            .collect();
        assert_eq!(keys, expected_keys, "导出字段集合漂移: {:?}", keys);
    }

    let text = pretty(&exported);
    let fresh = tmp_store("parity-2");
    let r = fresh.import_hosts(&text, None).unwrap();
    assert_eq!(r["added"], json!(2));
    let web = fresh
        .list_hosts()
        .into_iter()
        .find(|h| h["name"] == json!("web"))
        .unwrap();
    let full = fresh.host_full(web["id"].as_str().unwrap()).unwrap();
    let source = exported["hosts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|h| h["name"] == json!("web"))
        .unwrap();
    for field in [
        "name",
        "host",
        "protocol",
        "port",
        "username",
        "domain",
        "authType",
        "keyPath",
        "group",
        "tags",
        "initcmd",
        "sessionLog",
        "aiAccess",
        "opsNote",
    ] {
        assert_eq!(full[field], source[field], "字段 {} 导入后不一致", field);
    }
    assert_eq!(
        full["jumpIds"].as_array().unwrap().len(),
        1,
        "跳板引用应保留"
    );
    let jump_new = fresh
        .list_hosts()
        .into_iter()
        .find(|h| h["name"] == json!("jump"))
        .unwrap();
    assert_eq!(
        full["jumpIds"][0], jump_new["id"],
        "跳板应重新映射到新库的 ID"
    );
}

/// 导出后手改地址再导入:必须被识别成冲突(而不是「一致」被静默忽略),
/// 选 overwrite 后地址要真的更新。
#[test]
fn address_change_is_detected_and_overwritten() {
    let source = tmp_store("addr-src");
    source
        .save_host(&json!({ "name": "web", "host": "10.0.0.10", "port": 22, "username": "root" }))
        .unwrap();
    let exported = source.export_hosts().unwrap();
    let text = pretty(&exported);

    let target = tmp_store("addr-dst");
    target.import_hosts(&text, None).unwrap();

    let mut changed = exported.clone();
    changed["hosts"][0]["host"] = json!("10.0.0.11");
    let changed_text = pretty(&changed);
    let inspect = target.inspect_hosts(&changed_text, None).unwrap();
    let row = &inspect["rows"][0];
    assert_eq!(
        row["kind"],
        json!("conflict"),
        "改地址应识别为冲突: {}",
        row
    );
    let diff = row["diff"].as_array().unwrap();
    assert!(
        diff.iter()
            .any(|d| d.as_str().unwrap_or("").contains("10.0.0.10 → 10.0.0.11")),
        "diff 应显示地址变化: {:?}",
        diff
    );

    let key = row["key"].as_str().unwrap();
    let decisions = json!({ key: "overwrite" });
    target.apply_hosts(&changed_text, None, &decisions).unwrap();
    let host = target
        .list_hosts()
        .into_iter()
        .find(|h| h["name"] == json!("web"))
        .unwrap();
    let full = target.host_full(host["id"].as_str().unwrap()).unwrap();
    assert_eq!(full["host"], json!("10.0.0.11"));
}

// ---------------- 幂等与并发 ----------------

#[test]
fn importing_same_file_twice_adds_nothing_and_keeps_credentials() {
    let source = tmp_store("idem-src");
    source
        .save_host(&json!({ "name": "a", "host": "10.0.0.1", "password": "pw-a" }))
        .unwrap();
    let text = pretty(&source.export_hosts().unwrap());

    let target = tmp_store("idem-dst");
    let first = target.import_hosts(&text, None).unwrap();
    assert_eq!(first["added"], json!(1));
    let second = target.import_hosts(&text, None).unwrap();
    assert_eq!(second["added"], json!(0), "重复导入不应新增: {}", second);
    assert_eq!(target.list_hosts().len(), 1);
    let full = target
        .host_full(target.list_hosts()[0]["id"].as_str().unwrap())
        .unwrap();
    assert_eq!(full["password"], json!("pw-a"));
}

#[test]
fn concurrent_import_of_same_file_creates_no_duplicates() {
    let source = tmp_store("conc-src");
    source
        .save_host(&json!({ "name": "a", "host": "10.0.0.1", "username": "root" }))
        .unwrap();
    source
        .save_host(&json!({ "name": "b", "host": "10.0.0.2", "username": "root" }))
        .unwrap();
    let text = pretty(&source.export_hosts().unwrap());

    let target = tmp_store("conc-dst");
    let added = std::thread::scope(|scope| {
        let a = scope.spawn(|| {
            target.import_hosts(&text, None).unwrap()["added"]
                .as_u64()
                .unwrap_or(0)
        });
        let b = scope.spawn(|| {
            target.import_hosts(&text, None).unwrap()["added"]
                .as_u64()
                .unwrap_or(0)
        });
        a.join().unwrap() + b.join().unwrap()
    });

    assert_eq!(added, 2, "两线程重复导入同一文件,总新增应等于文件主机数");
    assert_eq!(target.list_hosts().len(), 2, "并发导入产生了重复主机");
}

// ===== 第三方配置适配器:OpenSSH config 与 Xshell .xsh =====

fn tmp_dir(tag: &str) -> std::path::PathBuf {
    let dir =
        std::env::temp_dir().join(format!("nebula-adapt-test-{}-{}", tag, std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn names(items: &[Value]) -> Vec<String> {
    items
        .iter()
        .map(|i| i["name"].as_str().unwrap_or("").to_string())
        .collect()
}

#[test]
fn ssh_config_parses_hosts_with_equals_and_quotes() {
    let cfg = r#"
# 生产环境
Host prod-db
    HostName=db.prod.example.com
    Port 2222
    User "deploy"
    IdentityFile ~/.ssh/id_prod

Host staging
    hostname staging.example.com
"#;
    let (items, _) = super::host_io::ssh_config_hosts(cfg, "");
    assert_eq!(names(&items), vec!["prod-db", "staging"]);
    let prod = &items[0];
    assert_eq!(prod["host"], json!("db.prod.example.com"));
    assert_eq!(prod["port"], json!(2222));
    assert_eq!(prod["username"], json!("deploy"));
    assert_eq!(prod["keyPath"], json!("~/.ssh/id_prod"));
    assert_eq!(prod["authType"], json!("key"));
    assert_eq!(prod["id"], json!("prod-db"));
    let staging = &items[1];
    assert_eq!(staging["host"], json!("staging.example.com"));
    assert_eq!(staging["port"], Value::Null, "没写 Port 就不该凭空造一个");
}

#[test]
fn ssh_config_wildcard_block_only_supplies_defaults() {
    let cfg = r#"
Host *.prod
    User root

Host *
    User ops
    Port 2200

Host web1.prod
    HostName 10.0.0.11

Host bastion
    HostName 10.0.0.9
"#;
    let (items, warnings) = super::host_io::ssh_config_hosts(cfg, "");
    assert_eq!(
        names(&items),
        vec!["web1.prod", "bastion"],
        "通配符块不能变成主机"
    );
    let web = &items[0];
    assert_eq!(
        web["username"],
        json!("root"),
        "OpenSSH 是「先到先得」:更靠前的 *.prod 块先给出 User"
    );
    assert_eq!(web["port"], json!(2200), "Host * 的 Port 应被继承");
    let bastion = &items[1];
    assert_eq!(bastion["username"], json!("ops"));
    assert!(
        warnings.iter().any(|w| w.contains("通配符块 Host *")),
        "必须提示通配符块被跳过:{:?}",
        warnings
    );
}

#[test]
fn ssh_config_proxyjump_links_known_hops_and_warns_unknown() {
    let cfg = r#"
Host bastion1
    HostName 10.0.0.1

Host bastion2
    HostName 10.0.0.2

Host target
    HostName 10.0.0.3
    ProxyJump ops@bastion1,bastion2

Host orphan
    HostName 10.0.0.4
    ProxyJump missing-hop
"#;
    let (items, warnings) = super::host_io::ssh_config_hosts(cfg, "");
    let target = items.iter().find(|i| i["name"] == json!("target")).unwrap();
    assert_eq!(target["jumpIds"], json!(["bastion1", "bastion2"]));
    let orphan = items.iter().find(|i| i["name"] == json!("orphan")).unwrap();
    assert!(orphan["jumpIds"].is_null(), "缺失跳板不能静默绑定");
    assert!(
        warnings
            .iter()
            .any(|w| w.contains("missing-hop") && w.contains("手动补选")),
        "缺失跳板必须提示:{:?}",
        warnings
    );
}

#[test]
fn ssh_config_skips_invalid_and_match_blocks() {
    let cfg = r#"
Host
    User nobody

Match host *.corp exec "true"
    User corp

Host ok
    HostName 10.1.1.1
"#;
    let (items, warnings) = super::host_io::ssh_config_hosts(cfg, "");
    assert_eq!(names(&items), vec!["ok"]);
    assert!(warnings.iter().any(|w| w.contains("没有写别名")));
    assert!(warnings.iter().any(|w| w.contains("Match")));
}

fn xsh_text(host: &str, port: &str, protocol: &str, method: &str) -> String {
    format!(
        "[CONNECTION]\r\nHost={}\r\nPort={}\r\nProtocol={}\r\n\r\n[CONNECTION:AUTHENTICATION]\r\nUserName=root\r\nMethod={}\r\n\r\n[SessionInfo]\r\nDescription=线上应用服务器\r\n",
        host, port, protocol, method
    )
}

#[test]
fn xsh_utf8_and_utf16le_parse_the_same() {
    let path = "/tmp/xsh/prod-app.xsh";
    let text = xsh_text("10.2.2.2", "2202", "SSH", "Password");
    let (items, _) = super::host_io::xsh_hosts(path, &text, Some("prod"), "");
    assert_eq!(items.len(), 1);
    let item = &items[0];
    assert_eq!(item["name"], json!("prod-app"), "主机名取文件名(去 .xsh)");
    assert_eq!(item["host"], json!("10.2.2.2"));
    assert_eq!(item["port"], json!(2202));
    assert_eq!(item["username"], json!("root"));
    assert_eq!(item["authType"], json!("password"));
    assert_eq!(item["opsNote"], json!("线上应用服务器"));
    assert_eq!(item["group"], json!("prod"));

    // Xshell 默认的 UTF-16 LE + BOM 走同一条解码路径
    let mut bytes = vec![0xFF, 0xFE];
    for unit in text.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    let decoded = decode_import_bytes(path, &bytes).unwrap();
    let (from_utf16, _) = super::host_io::xsh_hosts(path, &decoded, Some("prod"), "");
    assert_eq!(from_utf16, items);
}

#[test]
fn xsh_utf16_without_bom_is_detected() {
    let text = xsh_text("10.3.3.3", "22", "SSH", "PublicKey");
    let mut bytes = Vec::new();
    for unit in text.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    let decoded = decode_import_bytes("/tmp/no-bom.xsh", &bytes).unwrap();
    assert!(
        decoded.contains("Host=10.3.3.3"),
        "无 BOM 的 UTF-16LE 也要能读"
    );
}

#[test]
fn xsh_skips_non_ssh_sessions_with_reason() {
    let text = xsh_text("COM3", "0", "Serial", "Password");
    let (items, warnings) = super::host_io::xsh_hosts("/tmp/com3.xsh", &text, None, "");
    assert!(items.is_empty());
    assert!(
        warnings.iter().any(|w| w.contains("不是 SSH 会话")),
        "非 SSH 会话必须给出跳过原因:{:?}",
        warnings
    );
}

#[test]
fn adapt_paths_batches_multi_xsh_and_maps_group_dirs() {
    let root = tmp_dir("xsh-batch");
    let prod = root.join("prod");
    std::fs::create_dir_all(&prod).unwrap();
    let a = prod.join("app.xsh");
    std::fs::write(&a, xsh_text("10.4.4.1", "22", "SSH", "Password")).unwrap();
    let b = root.join("db.xsh");
    std::fs::write(&b, xsh_text("10.4.4.2", "22", "SSH", "Password")).unwrap();

    let paths = vec![
        a.to_string_lossy().to_string(),
        b.to_string_lossy().to_string(),
    ];
    let adapted = super::host_io::adapt_paths(&paths).unwrap();
    assert_eq!(adapted.format, super::host_io::ImportFormat::Xshell);
    assert!(!adapted.passthrough);
    assert!(
        adapted
            .warnings
            .iter()
            .any(|w| w.contains("加密密码与私钥口令无法离线解密")),
        "缺少 Xshell 凭据提示:{:?}",
        adapted.warnings
    );
    let doc: Value = serde_json::from_str(&adapted.text).unwrap();
    let hosts = doc["hosts"].as_array().unwrap();
    assert_eq!(hosts.len(), 2, "多选文件要合并成一次预检");
    let app = hosts.iter().find(|h| h["name"] == json!("app")).unwrap();
    assert_eq!(app["group"], json!("prod"), "目录层级映射为分组");
    let db = hosts.iter().find(|h| h["name"] == json!("db")).unwrap();
    assert!(db["group"].is_null(), "公共根目录下的文件没有分组");
    let ids: Vec<&str> = hosts.iter().map(|h| h["id"].as_str().unwrap()).collect();
    assert_ne!(ids[0], ids[1], "多文件的主机 id 必须唯一");
}

#[test]
fn adapt_paths_ssh_config_round_trips_through_import_pipeline() {
    let root = tmp_dir("sshcfg-pipeline");
    let cfg = root.join("config");
    std::fs::write(
        &cfg,
        "Host prod\n  HostName 10.9.9.9\n  Port 2222\n  User root\n  ProxyJump bastion\n\nHost bastion\n  HostName 10.9.9.1\n",
    )
    .unwrap();
    let store = Store::load_plain(root.join("store"));
    let path = cfg.to_string_lossy().to_string();

    let inspect = super::commands::import_inspect_path(&store, &path, None).unwrap();
    assert_eq!(inspect["format"], json!("ssh_config"));
    assert!(inspect["warnings"].is_array());
    let digest = inspect["digest"].as_str().unwrap().to_string();
    assert_eq!(inspect["file"]["count"], json!(2));

    // 指纹不符必须整批拒绝,库一个字节不动
    let err = super::commands::import_apply_path(
        &store,
        &path,
        None,
        &json!({}),
        false,
        Some("deadbeef"),
    )
    .unwrap_err();
    assert!(err.starts_with(super::host_io::E_FILE_CHANGED), "{}", err);
    assert!(store.list_hosts().is_empty());

    let applied =
        super::commands::import_apply_path(&store, &path, None, &json!({}), false, Some(&digest))
            .unwrap();
    assert_eq!(applied["result"]["added"], json!(2));
    let hosts = store.list_hosts();
    assert_eq!(hosts.len(), 2);
    let prod = hosts.iter().find(|h| h["name"] == json!("prod")).unwrap();
    assert_eq!(prod["port"], json!(2222));
    let jump = prod["jumpIds"].as_array().unwrap();
    assert_eq!(jump.len(), 1, "ProxyJump 应绑定到同文件里的跳板 id");
    let bastion_id = hosts
        .iter()
        .find(|h| h["name"] == json!("bastion"))
        .unwrap()["id"]
        .clone();
    assert_eq!(jump[0], bastion_id);
}

// -------- 第 2 轮返修:IdentityFile → privateKey 内联(P0-1) --------

#[test]
fn ssh_config_inlines_identity_file_into_private_key() {
    let dir = tmp_dir("ssh-key-inline");
    let key = dir.join("id_test");
    let pem =
        "-----BEGIN OPENSSH PRIVATE KEY-----\nfakekeymaterial\n-----END OPENSSH PRIVATE KEY-----\n";
    std::fs::write(&key, pem).unwrap();
    let cfg = format!(
        "Host prod\n  HostName 10.0.0.1\n  IdentityFile {}\n",
        key.to_string_lossy()
    );
    let (items, warnings) = super::host_io::ssh_config_hosts(&cfg, "");
    assert_eq!(items.len(), 1);
    let prod = &items[0];
    assert_eq!(prod["authType"], json!("key"));
    assert_eq!(
        prod["keyPath"],
        json!(key.to_string_lossy().to_string()),
        "keyPath 仍要保留作为备用定位"
    );
    assert_eq!(
        prod["privateKey"],
        json!(pem),
        "私钥内容需内联,ssh.rs 只认 privateKey"
    );
    assert!(
        !warnings.iter().any(|w| w.contains("补填私钥")),
        "能读到私钥时不该再提示补填:{:?}",
        warnings
    );
}

#[test]
fn ssh_config_missing_identity_file_warns_and_keeps_keypath() {
    let cfg = "Host prod\n  HostName 10.0.0.1\n  IdentityFile /nonexistent/xyz/id_ed25519\n";
    let (items, warnings) = super::host_io::ssh_config_hosts(cfg, "");
    let prod = &items[0];
    assert!(prod["privateKey"].is_null(), "读不到私钥时不能凭空造内容");
    assert_eq!(prod["keyPath"], json!("/nonexistent/xyz/id_ed25519"));
    assert_eq!(prod["authType"], json!("key"));
    assert!(
        warnings.iter().any(|w| w.contains("在本机不存在")),
        "缺失私钥必须以非阻塞提示说明:{:?}",
        warnings
    );
}

// -------- 第 2 轮返修:否定模式 !pat(P0-2a) --------

#[test]
fn ssh_config_negated_pattern_excludes_matching_host_from_block() {
    let cfg = r#"
Host * !bastion
    User ops
    Port 2200

Host web
    HostName 10.0.0.2

Host bastion
    HostName 10.0.0.9
    User root
"#;
    let (items, _) = super::host_io::ssh_config_hosts(cfg, "");
    let web = items.iter().find(|i| i["name"] == json!("web")).unwrap();
    assert_eq!(
        web["username"],
        json!("ops"),
        "未命中否定模式的主机应正常继承该块"
    );
    assert_eq!(web["port"], json!(2200));
    let bastion = items
        .iter()
        .find(|i| i["name"] == json!("bastion"))
        .unwrap();
    assert_eq!(
        bastion["username"],
        json!("root"),
        "命中 !bastion 的主机整块不套用,必须用自己的 User"
    );
    assert!(
        bastion["port"].is_null(),
        "命中否定模式的主机不能继承该块的 Port"
    );
}

// -------- 第 2 轮返修:跨文件 ProxyJump(P0-2b) --------

#[test]
fn adapt_paths_ssh_config_links_proxyjump_across_files() {
    let root = tmp_dir("sshcfg-crossjump");
    let f1 = root.join("a_config");
    std::fs::write(
        &f1,
        "Host target\n  HostName 10.5.5.5\n  ProxyJump bastion\n",
    )
    .unwrap();
    let f2 = root.join("b_config");
    std::fs::write(&f2, "Host bastion\n  HostName 10.5.5.1\n").unwrap();
    let paths = vec![
        f1.to_string_lossy().to_string(),
        f2.to_string_lossy().to_string(),
    ];
    let adapted = super::host_io::adapt_paths(&paths).unwrap();
    assert_eq!(adapted.format, super::host_io::ImportFormat::SshConfig);
    let doc: Value = serde_json::from_str(&adapted.text).unwrap();
    let hosts = doc["hosts"].as_array().unwrap();
    let target = hosts.iter().find(|h| h["name"] == json!("target")).unwrap();
    let bastion = hosts
        .iter()
        .find(|h| h["name"] == json!("bastion"))
        .unwrap();
    let jump = target["jumpIds"]
        .as_array()
        .expect("跨文件 ProxyJump 必须接上跳板 id");
    assert_eq!(
        jump[0], bastion["id"],
        "同一批导入里的跳板别名必须解析到另一文件的 importSourceId"
    );
    assert!(
        !adapted
            .warnings
            .iter()
            .any(|w| w.contains("不在已选配置文件里")),
        "跨文件跳板能找到时不该提示缺失:{:?}",
        adapted.warnings
    );
}

// -------- 第 2 轮返修:Xshell 单文件/同目录分组规则(P1-4) --------

#[test]
fn adapt_paths_single_xsh_uses_parent_dir_but_skips_top_dirs() {
    let root = tmp_dir("xsh-single-group");
    let folder = root.join("MyFolder");
    std::fs::create_dir_all(&folder).unwrap();
    let f = folder.join("one.xsh");
    std::fs::write(&f, xsh_text("10.6.6.1", "22", "SSH", "Password")).unwrap();
    let adapted = super::host_io::adapt_paths(&[f.to_string_lossy().to_string()]).unwrap();
    let doc: Value = serde_json::from_str(&adapted.text).unwrap();
    assert_eq!(
        doc["hosts"][0]["group"],
        json!("MyFolder"),
        "单文件取直接父目录名作分组"
    );

    let top = root.join("tmp");
    std::fs::create_dir_all(&top).unwrap();
    let g = top.join("two.xsh");
    std::fs::write(&g, xsh_text("10.6.6.2", "22", "SSH", "Password")).unwrap();
    let adapted2 = super::host_io::adapt_paths(&[g.to_string_lossy().to_string()]).unwrap();
    let doc2: Value = serde_json::from_str(&adapted2.text).unwrap();
    assert!(
        doc2["hosts"][0]["group"].is_null(),
        "Sessions/Desktop/tmp 这类顶层或临时目录名不作分组"
    );
}

#[test]
fn imported_private_key_reaches_store_for_ssh_auth() {
    let dir = tmp_dir("ssh-key-store");
    let key = dir.join("id_store");
    let pem = "[REDACTED PRIVATE KEY]\n";
    std::fs::write(&key, pem).unwrap();
    let cfg = dir.join("config");
    std::fs::write(
        &cfg,
        format!(
            "Host db\n  HostName 10.7.7.7\n  User admin\n  IdentityFile {}\n",
            key.to_string_lossy()
        ),
    )
    .unwrap();
    let store = Store::load_plain(dir.join("store"));
    let path = cfg.to_string_lossy().to_string();

    let inspect = super::commands::import_inspect_path(&store, &path, None).unwrap();
    let digest = inspect["digest"].as_str().unwrap().to_string();
    let applied =
        super::commands::import_apply_path(&store, &path, None, &json!({}), false, Some(&digest))
            .unwrap();
    assert_eq!(applied["result"]["added"], json!(1));

    let hosts = store.list_hosts();
    let full = store.host_full(hosts[0]["id"].as_str().unwrap()).unwrap();
    assert_eq!(full["authType"], json!("key"));
    assert_eq!(
        full["privateKey"],
        json!(pem),
        "导入落库后 ssh.rs 直接读 privateKey,不能为空"
    );
}
