// 存储单元测试:主机 CRUD/凭据留空语义/设置校验/导入导出
use crate::config::{Store, HISTORY_PER_HOST_CAP, HISTORY_TOTAL_CAP};
use serde_json::{json, Value};

fn tmp_store(tag: &str) -> Store {
    let dir =
        std::env::temp_dir().join(format!("nebula-store-test-{}-{}", tag, std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    Store::load_plain(dir)
}

#[test]
fn save_and_list_host() {
    let store = tmp_store("save");
    let saved = store
        .save_host(&json!({ "name": "web-1", "host": "10.0.0.1", "port": 22, "username": "root", "password": "pw" }))
        .unwrap();
    assert!(!saved["id"].as_str().unwrap().is_empty());
    assert_eq!(saved["hasPassword"], json!(true));
    assert_eq!(saved["passwordLen"], json!(2));
    let list = store.list_hosts();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0]["name"], json!("web-1"));
    // 公开形态不泄漏明文
    assert!(list[0]["password"].is_null() || list[0]["password"] == json!(""));
    let _ = std::fs::remove_dir_all(&store.dir);
}

#[test]
fn edit_blank_password_keeps_old() {
    let store = tmp_store("edit");
    let saved = store
        .save_host(&json!({ "name": "db", "host": "10.0.0.2", "password": "old-pw" }))
        .unwrap();
    let id = saved["id"].as_str().unwrap().to_string();
    store
        .save_host(&json!({ "id": id, "name": "db", "host": "10.0.0.2", "password": "" }))
        .unwrap();
    let full = store.host_full(&id).unwrap();
    assert_eq!(full["password"], json!("old-pw"), "留空应保持原密码");
    let _ = std::fs::remove_dir_all(&store.dir);
}

#[test]
fn clone_host_copies_credentials() {
    let store = tmp_store("clone");
    let saved = store
        .save_host(&json!({ "name": "src", "host": "10.0.0.3", "password": "secret" }))
        .unwrap();
    let cloned = store.clone_host(saved["id"].as_str().unwrap()).unwrap();
    assert!(cloned["name"].as_str().unwrap().ends_with(" 副本"));
    let full = store.host_full(cloned["id"].as_str().unwrap()).unwrap();
    assert_eq!(full["password"], json!("secret"), "克隆应保留凭据");
    let _ = std::fs::remove_dir_all(&store.dir);
}

#[test]
fn cloud_import_idempotent() {
    let store = tmp_store("cloud");
    let cloud = json!({ "provider": "cvm", "region": "ap-gz", "instanceId": "ins-1" });
    let first = store
        .save_host(&json!({ "name": "cvm-1", "host": "1.1.1.1", "cloud": cloud.clone() }))
        .unwrap();
    let again = store
        .save_host(&json!({ "name": "cvm-1-renamed", "host": "1.1.1.1", "cloud": cloud }))
        .unwrap();
    assert_eq!(first["id"], again["id"], "重复导入只更新不新增");
    assert_eq!(store.list_hosts().len(), 1);
    assert_eq!(again["name"], json!("cvm-1-renamed"));
    let _ = std::fs::remove_dir_all(&store.dir);
}

#[test]
fn settings_roundtrip_and_clamp() {
    let store = tmp_store("settings");
    let s = store
        .save_settings(&json!({
            "terminal": { "fontSize": 99, "theme": "light", "scrollback": 1 },
            "ai": { "baseUrl": "http://x/v1", "model": "m1", "apiKey": "secret-token-1234" }
        }))
        .unwrap();
    assert_eq!(s["terminal"]["fontSize"], json!(20.0), "字号上限 20");
    assert_eq!(s["terminal"]["scrollback"], json!(1000.0), "回滚下限 1000");
    assert_eq!(s["terminal"]["theme"], json!("light"));
    assert_eq!(s["ai"]["baseUrl"], json!("http://x/v1"));
    assert_eq!(s["ai"]["apiKeySet"], json!(true));
    assert_eq!(s["ai"]["apiKeyLen"], json!(17));
}

/// v0.17.0:新用户默认终端字号 12;已保存用户的既有字号不受默认值调整影响。
#[test]
fn terminal_font_size_defaults_to_12_and_keeps_saved_value() {
    let store = tmp_store("term-fontsize-12");
    let s = store.get_settings();
    assert_eq!(s["terminal"]["fontSize"], json!(12), "默认字号 12");
    // 已有保存值(如 15)保存/读取后保持原值,不被新默认覆盖
    let s = store
        .save_settings(&json!({ "terminal": { "fontSize": 15 } }))
        .unwrap();
    assert_eq!(s["terminal"]["fontSize"], json!(15.0));
    let reloaded = Store::load_plain(store.dir.clone()).get_settings();
    assert_eq!(reloaded["terminal"]["fontSize"], json!(15.0));
    // 非法字号回落新默认 12(不是旧的 13)
    let s = store
        .save_settings(&json!({ "terminal": { "fontSize": "bad" } }))
        .unwrap();
    assert_eq!(s["terminal"]["fontSize"], json!(12.0));
    let _ = std::fs::remove_dir_all(&store.dir);
}

/// 终端主题系统(2026-12-14):配色/字体/自定义主题写读全链路 + 非法输入清洗。
#[test]
fn terminal_theme_roundtrip_and_validation() {
    let store = tmp_store("term-theme");
    // 默认:跟随应用外观、系统等宽、无自定义主题
    let s = store.get_settings();
    assert_eq!(s["terminal"]["palette"], json!("follow"));
    assert_eq!(s["terminal"]["fontFamily"], json!(""));
    assert_eq!(s["terminal"]["customThemes"], json!([]));
    // 一份完整的自定义主题(选区带 alpha,必须原样保留)
    let theme = json!({
        "id": "custom-ab12cd", "name": "夜航", "kind": "dark",
        "colors": {
            "background": "#16161E", "foreground": "#C8D3F5",
            "cursor": "#82AAFF", "cursorAccent": "#282A36",
            "selectionBackground": "rgba(130,170,255,0.32)",
            "black": "#1F2335", "red": "#FF757F", "green": "#C3E88D", "yellow": "#FFC777",
            "blue": "#82AAFF", "magenta": "#C099FF", "cyan": "#86E1FC", "white": "#828BB8",
            "brightBlack": "#444A73", "brightRed": "#FF966C", "brightGreen": "#C3E88D",
            "brightYellow": "#FFC777", "brightBlue": "#82AAFF", "brightMagenta": "#C099FF",
            "brightCyan": "#86E1FC", "brightWhite": "#C8D3F5"
        }
    });
    let s = store
        .save_settings(&json!({
            "terminal": {
                "palette": "custom-ab12cd",
                "fontFamily": "\"JetBrainsMono Nerd Font\", Menlo, monospace",
                "customThemes": [theme.clone(), theme.clone()],
            }
        }))
        .unwrap();
    assert_eq!(s["terminal"]["palette"], json!("custom-ab12cd"));
    assert_eq!(
        s["terminal"]["fontFamily"],
        json!("\"JetBrainsMono Nerd Font\", Menlo, monospace")
    );
    let kept = s["terminal"]["customThemes"].as_array().unwrap();
    assert_eq!(kept.len(), 1, "同 id 的自定义主题只留一条");
    // 色值统一小写,rgba 选区保留原样(不能被 hex 化丢掉 alpha)
    assert_eq!(kept[0]["colors"]["background"], json!("#16161e"));
    assert_eq!(
        kept[0]["colors"]["selectionBackground"],
        json!("rgba(130,170,255,0.32)")
    );
    // 落盘后重新加载仍在:重启应用不丢主题
    let reloaded = Store::load_plain(store.dir.clone()).get_settings();
    assert_eq!(reloaded["terminal"]["palette"], json!("custom-ab12cd"));
    assert_eq!(
        reloaded["terminal"]["customThemes"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    // 汉字主题名按「字符数」限长:11 个汉字(33 UTF-8 字节)仍是合法 32 字符内名称,
    // 必须保存后原样回读(按字节数校验会在这里静默丢弃整条主题)。
    let cjk_name = "我的自定义终端主题测试";
    assert_eq!(cjk_name.chars().count(), 11);
    assert!(cjk_name.len() > 32, "前提:字节数已超 32");
    let s = store
        .save_settings(&json!({
            "terminal": { "customThemes": [{
                "id": "custom-cjk", "name": cjk_name, "kind": "dark",
                "colors": { "background": "#101010", "foreground": "#EEEEEE" }
            }]}
        }))
        .unwrap();
    let kept = s["terminal"]["customThemes"].as_array().unwrap();
    assert_eq!(kept.len(), 1, "11 个汉字的主题名不能被丢弃");
    assert_eq!(kept[0]["name"], json!(cjk_name));
    // id 与 palette 同口径:带引号的 id 会让属性位跳出,整条丢弃
    let s = store
        .save_settings(&json!({
            "terminal": { "customThemes": [{
                "id": "bad\"id", "name": "注入", "kind": "dark",
                "colors": { "background": "#101010", "foreground": "#EEEEEE" }
            }]}
        }))
        .unwrap();
    assert_eq!(s["terminal"]["customThemes"], json!([]));
    // 非法 palette 字符整条忽略(保留上一份);字体栈去控制字符并 trim
    let s = store
        .save_settings(&json!({
            "terminal": { "palette": "drop table; --", "fontFamily": "  \"MesloLGS NF\"\n, monospace  " }
        }))
        .unwrap();
    assert_eq!(
        s["terminal"]["palette"],
        json!("custom-ab12cd"),
        "非法字符不进配置"
    );
    assert_eq!(
        s["terminal"]["fontFamily"],
        json!("\"MesloLGS NF\", monospace")
    );
    // 坏主题:缺前景、前景是 CSS 注入 → 整条丢弃;个别非法色格被剔除但主题保留
    let s = store
        .save_settings(&json!({
            "terminal": { "customThemes": [
                { "id": "broken", "name": "缺前景", "colors": { "background": "#000000" } },
                { "id": "inject", "name": "注入", "colors": { "background": "#000000", "foreground": "url(javascript:1)" } },
                { "id": "half", "name": "半份", "colors": { "background": "#111111", "foreground": "#EEEEEE", "red": "not-a-color" } }
            ]}
        }))
        .unwrap();
    let kept = s["terminal"]["customThemes"].as_array().unwrap();
    assert_eq!(kept.len(), 1, "缺前景与非法前景都丢弃");
    assert_eq!(kept[0]["id"], json!("half"));
    assert!(
        kept[0]["colors"].get("red").is_none(),
        "非法色格被剔除,不能把原串留给前端"
    );
    // 空数组是合法值:用户把自定义主题删光了
    let s = store
        .save_settings(&json!({ "terminal": { "customThemes": [] } }))
        .unwrap();
    assert_eq!(s["terminal"]["customThemes"], json!([]));
    let _ = std::fs::remove_dir_all(&store.dir);
}

/// 老配置文件(只有 fontSize/theme/scrollback/inlineSuggest)升级后要补齐主题三键。
#[test]
fn legacy_terminal_settings_get_theme_fields_backfilled() {
    let dir = std::env::temp_dir().join(format!("nb-legacy-term-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let legacy = json!({
        "version": 1, "hosts": [], "snippets": [], "forwards": [], "bookmarks": [], "history": [],
        "knownHosts": {},
        "settings": { "terminal": { "fontSize": 15, "theme": "light", "scrollback": 4000, "inlineSuggest": false } }
    });
    std::fs::write(
        dir.join("nebulashell-config.json"),
        serde_json::to_string_pretty(&legacy).unwrap(),
    )
    .unwrap();
    let s = Store::load_plain(dir.clone()).get_settings();
    assert_eq!(s["terminal"]["fontSize"].as_f64(), Some(15.0), "老值保留");
    assert_eq!(s["terminal"]["theme"], json!("light"));
    assert_eq!(
        s["terminal"]["palette"],
        json!("follow"),
        "缺 palette 补 follow"
    );
    assert_eq!(s["terminal"]["fontFamily"], json!(""));
    assert_eq!(s["terminal"]["customThemes"], json!([]));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn ai_request_timeout_is_whitelisted_defaulted_and_clamped() {
    let store = tmp_store("ai-timeout");
    // 缺键 → 默认 180(旧配置迁移不需要脚本,读取端兜底)
    let s = store
        .save_settings(&json!({ "ai": { "model": "m1" } }))
        .unwrap();
    assert_eq!(s["ai"]["requestTimeoutSec"], json!(180));
    // 合法值原样保存
    let s = store
        .save_settings(&json!({ "ai": { "requestTimeoutSec": 240 } }))
        .unwrap();
    assert_eq!(s["ai"]["requestTimeoutSec"], json!(240));
    // 越界夹取;白名单外的键仍被丢弃
    let s = store
        .save_settings(&json!({ "ai": { "requestTimeoutSec": 5000, "nope": 1 } }))
        .unwrap();
    assert_eq!(s["ai"]["requestTimeoutSec"], json!(900));
    assert!(s["ai"]["nope"].is_null(), "未登记字段不得落盘");
    let s = store
        .save_settings(&json!({ "ai": { "requestTimeoutSec": 5 } }))
        .unwrap();
    assert_eq!(s["ai"]["requestTimeoutSec"], json!(30));
    let _ = std::fs::remove_dir_all(&store.dir);
}

#[test]
fn ai_max_threads_is_whitelisted_defaulted_and_clamped() {
    let store = tmp_store("ai-maxthreads");
    // 缺键 → 默认 100
    let s = store
        .save_settings(&json!({ "ai": { "model": "m1" } }))
        .unwrap();
    assert_eq!(s["ai"]["maxThreads"], json!(100));
    // 合法值原样保存（白名单不能再把这个键丢掉）
    let s = store
        .save_settings(&json!({ "ai": { "maxThreads": 250 } }))
        .unwrap();
    assert_eq!(s["ai"]["maxThreads"], json!(250));
    // 越界钳到 20..=500
    let s = store
        .save_settings(&json!({ "ai": { "maxThreads": 5 } }))
        .unwrap();
    assert_eq!(s["ai"]["maxThreads"], json!(20));
    let s = store
        .save_settings(&json!({ "ai": { "maxThreads": 5000 } }))
        .unwrap();
    assert_eq!(s["ai"]["maxThreads"], json!(500));
    // 非数字按缺省处理
    let s = store
        .save_settings(&json!({ "ai": { "maxThreads": "lots" } }))
        .unwrap();
    assert_eq!(s["ai"]["maxThreads"], json!(100));
    let _ = std::fs::remove_dir_all(&store.dir);
}

#[test]
fn snippets_persist() {
    let store = tmp_store("snips");
    store
        .save_settings(&json!({
            "snippets": [
                { "name": "df", "cmd": "df -h" },
                { "name": "tail", "cmd": "tail -n {{lines:100}} {{file}}", "parameterized": true },
                { "name": "stats", "cmd": "docker stats --format \"{{.Name}}\"", "parameterized": false },
                { "name": "bad-type", "cmd": "echo hi", "parameterized": "yes" },
                { "name": "", "cmd": "bad" }
            ]
        }))
        .unwrap();
    let s = store.get_settings();
    let arr = s["snippets"].as_array().unwrap();
    assert_eq!(arr.len(), 4, "空名片段被过滤");
    assert_eq!(arr[0]["name"], json!("df"));
    assert!(
        arr[0].get("parameterized").is_none(),
        "未提供 parameterized 时不得凭空补字段"
    );
    assert_eq!(
        arr[1]["parameterized"],
        json!(true),
        "显式开启参数模板要持久化"
    );
    assert_eq!(
        arr[2]["parameterized"],
        json!(false),
        "显式关闭参数模板要持久化 false"
    );
    assert!(
        arr[3].get("parameterized").is_none(),
        "非布尔 parameterized 视为未提供"
    );
}

#[test]
fn import_export_roundtrip() {
    let store = tmp_store("io");
    store
        .save_host(&json!({ "name": "a", "host": "10.0.0.1", "password": "pa" }))
        .unwrap();
    // 带凭据导出必须提供口令
    let exported = store.export_hosts().unwrap();
    let text = serde_json::to_string(&exported).unwrap();
    let store2 = tmp_store("io2");
    let r = store2.import_hosts(&text, None).unwrap();
    assert_eq!(r["added"], json!(1));
    assert_eq!(r["withCredentials"], json!(1), "应恢复凭据");
    let list = store2.list_hosts();
    assert_eq!(list.len(), 1);
    let full = store2.host_full(list[0]["id"].as_str().unwrap()).unwrap();
    assert_eq!(full["password"], json!("pa"));
    // 重复导入去重
    let r2 = store2.import_hosts(&text, None).unwrap();
    assert_eq!(r2["added"], json!(0));
    let _ = std::fs::remove_dir_all(&store.dir);
    let _ = std::fs::remove_dir_all(&store2.dir);
}

/// 安全回归:导出文件里**不得出现任何明文凭据**,且导入后能自动恢复。
#[test]
fn export_never_contains_plaintext_credentials() {
    let store = tmp_store("io-nocred");
    store
        .save_host(&json!({
            "name": "a", "host": "10.0.0.1", "username": "root",
            "password": "SuperSecret123", "privateKey": "-----BEGIN OPENSSH PRIVATE KEY-----"
        }))
        .unwrap();
    let exported = store.export_hosts().unwrap();
    let text = serde_json::to_string(&exported).unwrap();

    assert!(
        !text.contains("SuperSecret123"),
        "导出文件泄漏了明文密码: {}",
        text
    );
    assert!(
        !text.contains("BEGIN OPENSSH PRIVATE KEY"),
        "导出文件泄漏了明文私钥"
    );
    assert_eq!(exported["passwordsIncluded"], json!(true));
    assert_eq!(
        exported["credentials"]["alg"],
        json!("builtin-aes-256-gcm/v1")
    );
    // 主机信息本身仍应明文可读
    assert_eq!(exported["hosts"].as_array().unwrap().len(), 1);
    assert_eq!(exported["hosts"][0]["host"], json!("10.0.0.1"));

    // 导入该文件:主机与凭据都到位,不需要口令
    let store2 = tmp_store("io-nocred2");
    let r = store2.import_hosts(&text, None).unwrap();
    assert_eq!(r["added"], json!(1));
    assert_eq!(r["withCredentials"], json!(1));
    let full = store2
        .host_full(store2.list_hosts()[0]["id"].as_str().unwrap())
        .unwrap();
    assert_eq!(full["password"], json!("SuperSecret123"));
    let _ = std::fs::remove_dir_all(&store.dir);
    let _ = std::fs::remove_dir_all(&store2.dir);
}

/// v4:凭据自动加密(内置密钥),导入不需要口令;旧版 v3 口令文件仍走口令通道。
#[test]
fn v4_export_needs_no_passphrase_and_legacy_still_does() {
    let store = tmp_store("io-enc");
    store
        .save_host(&json!({ "name": "b", "host": "10.0.0.2", "password": "TopSecret!" }))
        .unwrap();
    let exported = store.export_hosts().unwrap();
    let text = serde_json::to_string(&exported).unwrap();
    assert_eq!(exported["version"], json!(4));
    assert_eq!(
        exported["credentials"]["alg"],
        json!("builtin-aes-256-gcm/v1")
    );
    assert!(!text.contains("TopSecret!"), "加密导出不应含明文");

    // 同一台机器:新库不需要口令即可导入并恢复凭据
    let fresh = tmp_store("io-enc-fresh");
    let r = fresh.import_hosts(&text, None).unwrap();
    assert_eq!(r["added"], json!(1));
    let full = fresh
        .host_full(fresh.list_hosts()[0]["id"].as_str().unwrap())
        .unwrap();
    assert_eq!(full["password"], json!("TopSecret!"));

    // 旧版 v3 文件(口令加密的字符串凭据)必须仍然可用:没有口令要报特定错误
    let legacy = json!({
        "app": "nebulashell", "version": 3,
        "hosts": [{ "id": "src-1", "name": "old", "host": "10.0.0.77", "port": 22, "username": "root" }],
        "credentials": crate::config::encrypt_with_passphrase(
            "old-pass",
            br#"[{"id":"src-1","password":"legacy-secret"}]"#,
        ).unwrap()
    });
    let legacy_text = serde_json::to_string(&legacy).unwrap();
    let needs = tmp_store("io-legacy-needs");
    assert_eq!(
        needs.import_hosts(&legacy_text, None).unwrap_err(),
        "NEEDS_PASSPHRASE"
    );
    let ok = tmp_store("io-legacy-ok");
    let r = ok.import_hosts(&legacy_text, Some("old-pass")).unwrap();
    assert_eq!(r["added"], json!(1));
    let full = ok
        .host_full(ok.list_hosts()[0]["id"].as_str().unwrap())
        .unwrap();
    assert_eq!(full["password"], json!("legacy-secret"));

    let _ = std::fs::remove_dir_all(&store.dir);
    let _ = std::fs::remove_dir_all(&fresh.dir);
    let _ = std::fs::remove_dir_all(&needs.dir);
    let _ = std::fs::remove_dir_all(&ok.dir);
}

/// 向后兼容:旧版(v1)明文导出仍可导入,并标记 legacyPlaintext 以便提示用户。
#[test]
fn legacy_plaintext_export_still_imports() {
    let legacy = json!({
        "app": "nebulashell", "version": 1,
        "hosts": [{
            "name": "old", "host": "10.0.0.9", "port": 22, "username": "root",
            "authType": "password", "password": "legacy-plain-pw"
        }]
    });
    let store = tmp_store("io-legacy");
    let r = store
        .import_hosts(&serde_json::to_string(&legacy).unwrap(), None)
        .unwrap();
    assert_eq!(r["added"], json!(1));
    assert_eq!(r["legacyPlaintext"], json!(true), "应识别并提示旧格式");
    let full = store
        .host_full(store.list_hosts()[0]["id"].as_str().unwrap())
        .unwrap();
    assert_eq!(full["password"], json!("legacy-plain-pw"));
    let _ = std::fs::remove_dir_all(&store.dir);
}

/// 同一口令/内容两次导出应产生不同密文(随机 salt+nonce,避免可被比对)。
#[test]
fn export_ciphertext_is_nondeterministic() {
    let store = tmp_store("io-rand");
    store
        .save_host(&json!({ "name": "c", "host": "10.0.0.3", "password": "pw" }))
        .unwrap();
    let a = store.export_hosts().unwrap();
    let b = store.export_hosts().unwrap();
    assert_ne!(
        a["credentials"], b["credentials"],
        "两次导出的密文不应相同(salt/nonce 必须随机)"
    );
    let _ = std::fs::remove_dir_all(&store.dir);
}

#[test]
fn fingerprint_tofu_store() {
    let store = tmp_store("fp");
    store.mutate_data_for_test(|data| {
        data["knownHosts"]["127.0.0.1:22"] = json!("fp-abc");
    });
    store.save().unwrap();
    let store2 = Store::load_plain(store.dir.clone());
    let list = store2.list_fingerprints_for_test();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0]["fp"], json!("fp-abc"));
    let _ = std::fs::remove_dir_all(&store.dir);
}

#[test]
fn dirty_flag_debounces_persistence() {
    let store = tmp_store("dirty");
    // 初始不脏:flush_if_dirty 不应写盘
    assert!(!store.flush_if_dirty(), "无变更时不应写盘");

    // 模拟 history:add —— 只改内存 + 标脏,不立即落盘
    store.mutate_data_for_test(|data| {
        data["history"] = json!([{ "cmd": "ls -la", "at": 1 }]);
    });
    store.mark_dirty();

    // 磁盘上此刻还没有该变更(去抖生效)
    let file = store.dir.join("nebulashell-config.json");
    let on_disk = std::fs::read_to_string(&file).unwrap_or_default();
    assert!(
        !on_disk.contains("ls -la"),
        "标记脏位后不应立即落盘(去抖未生效)"
    );

    // 触发一次去抖周期:应写入且脏位被清除
    assert!(store.flush_if_dirty(), "有变更时应写盘");
    let on_disk = std::fs::read_to_string(&file).unwrap();
    assert!(on_disk.contains("ls -la"), "落盘后应包含历史命令");
    assert!(!store.flush_if_dirty(), "写盘后脏位应被清除");

    // flush_now 无论脏否都写盘(退出路径),且不丢数据
    store.mutate_data_for_test(|data| {
        data["history"] = json!([{ "cmd": "whoami", "at": 2 }]);
    });
    store.flush_now();
    let on_disk = std::fs::read_to_string(&file).unwrap();
    assert!(
        on_disk.contains("whoami"),
        "flush_now 应无条件写盘,避免退出时丢最后一次变更"
    );

    // 重启后仍能读到(真实持久化)
    let store2 = Store::load_plain(store.dir.clone());
    let data = store2.snapshot();
    assert_eq!(data["history"][0]["cmd"], json!("whoami"));

    let _ = std::fs::remove_dir_all(&store.dir);
}

#[test]
fn diag_plain_enc() {
    let store = tmp_store("diag");
    let c = store.enc("pw").unwrap();
    eprintln!("cipher={}", c);
    let d = store.dec(&c);
    eprintln!("dec={}", d);
    assert_eq!(d, "pw");
}

/// 多账号云凭据:从旧的单密钥结构(settings.clouds.*)自动迁移,
/// secretEnc 直接搬移(已是加密串,无需解密再加密)。
#[test]
fn cloud_accounts_migrate_from_legacy_single_key() {
    let dir = std::env::temp_dir().join(format!("nb-legacy-cloud-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    // 模拟"旧版应用留下的配置文件":直接写盘(含旧结构、无 cloudAccounts 标志),
    // 再用新版 load —— 与真实升级路径一致。secretEnc 用当前实现加密,
    // 保证格式与旧版兼容(同一段代码自 v1.0 起未变)。
    {
        let probe = Store::load_plain(dir.clone());
        let secret_enc = probe.enc("legacy-secret-1").unwrap();
        let legacy = json!({
            "version": 1, "hosts": [], "snippets": [], "forwards": [], "bookmarks": [], "history": [],
            "knownHosts": {},
            "settings": {
                "clouds": { "tencent": { "key": "AKID-legacy-1", "secretEnc": secret_enc, "endpoint": "" },
                            "aliyun": { "key": "", "secret": "", "endpoint": "" } }
            }
        });
        std::fs::write(
            dir.join("nebulashell-config.json"),
            serde_json::to_string_pretty(&legacy).unwrap(),
        )
        .unwrap();
    }
    let s2 = Store::load_plain(dir.clone());
    // 迁移发生(load 时 cloudAccounts 为空 → 从旧结构搬移)
    let accounts = s2.snapshot()["settings"]["cloudAccounts"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    assert_eq!(accounts.len(), 1, "应迁移出 1 个腾讯云账号");
    assert_eq!(accounts[0]["vendor"], json!("tencent"));
    assert_eq!(accounts[0]["keyId"], json!("AKID-legacy-1"));
    // 迁移后凭据应可解密回原值
    let (key, secret, _, vendor) = s2
        .cloud_account_creds(accounts[0]["id"].as_str().unwrap())
        .unwrap();
    assert_eq!(key, "AKID-legacy-1");
    assert_eq!(secret, "legacy-secret-1");
    assert_eq!(vendor, "tencent");
    let _ = std::fs::remove_dir_all(&dir);
}

/// 多账号 CRUD:保存(新增/编辑)、删除、凭据读取。
#[test]
fn cloud_accounts_crud() {
    let store = tmp_store("cloud-acct");
    // 新增腾讯云账号
    let r1 = store
        .save_cloud_account("", "公司主账号", "tencent", "AKID-aaa", "secret-one", "")
        .unwrap();
    let id1 = r1["id"].as_str().unwrap().to_string();
    // 新增阿里云账号
    let r2 = store
        .save_cloud_account(
            "",
            "测试账号",
            "aliyun",
            "LTAI-bbb",
            "secret-two",
            "https://ecs.example.com",
        )
        .unwrap();
    let id2 = r2["id"].as_str().unwrap().to_string();
    assert_ne!(id1, id2);

    let accounts = store.get_settings()["cloudAccounts"]
        .as_array()
        .cloned()
        .unwrap();
    assert_eq!(accounts.len(), 2);
    // 公开形态不得包含密文
    for a in &accounts {
        assert!(a["secretEnc"].is_null(), "公开形态泄漏了 secretEnc");
        assert_eq!(a["secretSet"], json!(true));
    }
    // 凭据可读回
    let (k, s, ep, v) = store.cloud_account_creds(&id2).unwrap();
    assert_eq!(
        (k.as_str(), s.as_str(), v.as_str()),
        ("LTAI-bbb", "secret-two", "aliyun")
    );
    assert_eq!(ep, "https://ecs.example.com");
    // 编辑:留空 secret 保持不变
    store
        .save_cloud_account(&id1, "改名了", "tencent", "AKID-aaa", "", "")
        .unwrap();
    let (_, s1, _, _) = store.cloud_account_creds(&id1).unwrap();
    assert_eq!(s1, "secret-one", "编辑时留空 Secret 不应清掉原密钥");
    // 删除
    let removed = store.delete_cloud_account(&id1).unwrap();
    assert_eq!(removed, 1);
    assert!(store.cloud_account_creds(&id1).is_err());
    // 非法输入
    assert!(
        store
            .save_cloud_account("", "x", "tencent", "", "s", "")
            .is_err(),
        "空 KeyId 应拒绝"
    );
    assert!(
        store
            .save_cloud_account("", "x", "tencent", "K", "", "")
            .is_err(),
        "新增缺 Secret 应拒绝"
    );
    // 编辑时改厂商:留空 Secret 必须被拒绝(否则旧厂商的密钥会被静默沿用)
    assert!(
        store
            .save_cloud_account(&id2, "改成腾讯", "tencent", "LTAI-bbb", "", "")
            .is_err(),
        "换厂商留空 Secret 应拒绝"
    );
    let (_, s2, _, v2) = store.cloud_account_creds(&id2).unwrap();
    assert_eq!(v2, "aliyun", "被拒的换厂商保存不应改动原账号");
    assert_eq!(s2, "secret-two");
    // 换厂商且重输了 Secret 则允许
    store
        .save_cloud_account(&id2, "改成腾讯", "tencent", "AKID-ccc", "secret-new", "")
        .unwrap();
    let (k2, s2b, _, v2b) = store.cloud_account_creds(&id2).unwrap();
    assert_eq!(
        (k2.as_str(), s2b.as_str(), v2b.as_str()),
        ("AKID-ccc", "secret-new", "tencent")
    );

    // P2: 删除账号时，关联主机上的 cloud.accountId 应自动解绑置空
    store
        .save_host(&json!({
            "name": "云主机A",
            "host": "10.0.0.1",
            "cloud": { "accountId": id2, "provider": "cvm", "region": "ap-guangzhou", "instanceId": "ins-101" }
        }))
        .unwrap();
    store.delete_cloud_account(&id2).unwrap();
    let hosts = store.list_hosts();
    let target_host = hosts.iter().find(|h| h["host"] == "10.0.0.1").unwrap();
    assert!(
        target_host["cloud"]["accountId"].is_null(),
        "删除账号后主机的 cloud.accountId 必须被置空，实际为: {:?}",
        target_host["cloud"]["accountId"]
    );

    let _ = std::fs::remove_dir_all(&store.dir);
}

/// 命令历史条目清洗:去控制序列,并按行编辑语义重放旧版采集原样存下的按键。
#[test]
fn clean_command_strips_sequences_and_replays_line_edits() {
    use crate::config::clean_command;
    assert_eq!(
        clean_command("\u{1b}[200~ss -tulnp | grep -E '80|443'\u{1b}[201~"),
        "ss -tulnp | grep -E '80|443'"
    );
    assert_eq!(clean_command("\u{1b}[A"), "");
    assert_eq!(clean_command("\u{1b}[31mls\u{1b}[0m"), "ls");
    assert_eq!(clean_command("a\u{1b}OAb\u{1b}(Bc\u{1b}=d"), "abcd");
    assert_eq!(
        clean_command("x\u{1b}]0;title\u{7}y\u{1b}Pq\u{1b}\\z"),
        "xyz"
    );
    assert_eq!(clean_command("rm -rf /tmp/x\u{3}pwd"), "pwd");
    assert_eq!(clean_command("whoami\u{15}id"), "id");
    assert_eq!(clean_command("echo hello world\u{17}"), "echo hello");
    assert_eq!(clean_command("lss\u{7f} -la"), "ls -la");
    assert_eq!(clean_command("  echo a\r\n\techo b  "), "echo a\n\techo b");
    assert_eq!(clean_command("a\u{9b}b"), "ab");
    assert_eq!(clean_command("\u{1b}"), "");
    assert_eq!(clean_command("echo 你好"), "echo 你好");
}

/// 旧版命令历史在加载时清洗:删空条目与非对象、同一命令只留最新一条,并置脏落盘;
/// 清洗是幂等的,再次加载不再置脏。
#[test]
fn history_is_cleaned_on_load() {
    let dir = std::env::temp_dir().join(format!("nb-legacy-history-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let entry =
        |cmd: &str, at: i64| json!({ "hostId": "h1", "host": "root@a", "cmd": cmd, "at": at });
    let legacy = json!({
        "version": 1, "hosts": [], "snippets": [], "forwards": [], "bookmarks": [], "knownHosts": {},
        "history": [
            entry("ls -la", 1),
            entry("\u{1b}[200~ss -tulnp | grep -E '80|443'\u{1b}[201~", 2),
            entry("\u{1b}[A", 3),
            entry("rm -rf /tmp/x\u{3}pwd", 4),
            "not an object",
            entry("  ls -la  ", 5),
        ]
    });
    std::fs::write(
        dir.join("nebulashell-config.json"),
        serde_json::to_string_pretty(&legacy).unwrap(),
    )
    .unwrap();
    let store = Store::load_plain(dir.clone());
    {
        let data = store.snapshot();
        let history = data["history"].as_array().unwrap();
        let cmds: Vec<&str> = history.iter().map(|h| h["cmd"].as_str().unwrap()).collect();
        assert_eq!(cmds, vec!["ss -tulnp | grep -E '80|443'", "pwd", "ls -la"]);
        assert_eq!(history[2]["at"], json!(5), "重复命令保留最新一条");
        assert_eq!(history[0]["host"], json!("root@a"), "其余字段原样保留");
    }
    assert!(store.flush_if_dirty(), "清洗有改动应置脏落盘");
    let again = Store::load_plain(dir.clone());
    assert!(!again.flush_if_dirty(), "已清洗的历史再次加载不应置脏");
    let _ = std::fs::remove_dir_all(&dir);
}

/// history:add:入库前清洗,清洗后为空不记;同一命令只留最新;history 字段被
/// 写坏(非数组)时重置而不是 panic。
#[test]
fn add_history_cleans_dedups_and_survives_corrupt_field() {
    let store = tmp_store("add-history");
    assert!(!store.add_history(json!("h1"), json!("root@a"), "\u{1b}[A"));
    assert!(!store.flush_if_dirty(), "没记录就不置脏");
    store.mutate_data_for_test(|data| {
        data["history"] = json!({ "broken": true });
    });
    assert!(store.add_history(json!("h1"), json!("root@a"), "\u{1b}[200~uptime\u{1b}[201~"));
    assert!(store.add_history(json!("h1"), json!("root@a"), "df -h"));
    assert!(store.add_history(json!("h1"), json!("root@a"), " uptime "));
    {
        let data = store.snapshot();
        let cmds: Vec<&str> = data["history"]
            .as_array()
            .unwrap()
            .iter()
            .map(|h| h["cmd"].as_str().unwrap())
            .collect();
        assert_eq!(cmds, vec!["df -h", "uptime"]);
    }
    assert!(store.flush_if_dirty());
    let _ = std::fs::remove_dir_all(&store.dir);
}

/// 命令历史按主机隔离:不同主机同名命令各留一条(不再跨主机互相挤掉),
/// 同一主机同名命令仍只留最新一条。
#[test]
fn history_dedupes_per_host_not_globally() {
    let store = tmp_store("history-per-host");
    assert!(store.add_history(json!("h1"), json!("root@a"), "uptime"));
    assert!(store.add_history(json!("h2"), json!("root@b"), "uptime"));
    {
        let data = store.snapshot();
        let items = data["history"].as_array().unwrap();
        assert_eq!(items.len(), 2, "两台主机的同名命令各留一份");
        assert_eq!(items[0]["hostId"], json!("h1"));
        assert_eq!(items[1]["hostId"], json!("h2"));
    }
    // 同主机重复:原地更新为最新一条,总数不变
    assert!(store.add_history(json!("h1"), json!("root@a"), " uptime "));
    {
        let data = store.snapshot();
        let items = data["history"].as_array().unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[1]["hostId"], json!("h1"), "重复命令移到队尾(最新)");
        assert_eq!(items[0]["hostId"], json!("h2"));
    }
    // 主机 id 缺失(null)与真实 id 不互相挤占
    assert!(store.add_history(Value::Null, json!("localhost"), "uptime"));
    assert_eq!(store.snapshot()["history"].as_array().unwrap().len(), 3);
    let _ = std::fs::remove_dir_all(&store.dir);
}

/// 容量裁剪:单主机保留最近 500 条,全局 5000 条,淘汰最旧 `at`。
#[test]
fn history_caps_are_per_host_and_global() {
    let store = tmp_store("history-caps");
    store.mutate_data_for_test(|data| {
        let mut items = Vec::new();
        for i in 0..520 {
            items.push(
                json!({ "hostId": "h1", "host": "root@a", "cmd": format!("cmd-{i}"), "at": i }),
            );
        }
        data["history"] = json!(items);
    });
    assert!(store.add_history(json!("h1"), json!("root@a"), "newest"));
    {
        let data = store.snapshot();
        let items = data["history"].as_array().unwrap();
        assert_eq!(items.len(), HISTORY_PER_HOST_CAP, "单主机最多 500 条");
        assert_eq!(items.last().unwrap()["cmd"], json!("newest"));
        assert_eq!(
            items[0]["cmd"],
            json!("cmd-21"),
            "最旧的 21 条被淘汰(at 最小)"
        );
        assert_eq!(items[0]["at"], json!(21));
    }
    // 全局上限:12 台主机各 480 条 = 5760 条 → 裁到 5000 条,每台都还在
    store.mutate_data_for_test(|data| {
        let mut items = Vec::new();
        for host in 0..12 {
            for i in 0..480 {
                items.push(json!({
                    "hostId": format!("g{host}"), "host": "root@g",
                    "cmd": format!("h{host}-{i}"), "at": host * 1000 + i,
                }));
            }
        }
        data["history"] = json!(items);
    });
    assert!(store.add_history(json!("g0"), json!("root@g"), "global-newest"));
    {
        let data = store.snapshot();
        let items = data["history"].as_array().unwrap();
        assert_eq!(items.len(), HISTORY_TOTAL_CAP, "全局最多 5000 条");
        assert_eq!(items.last().unwrap()["cmd"], json!("global-newest"));
        let hosts: std::collections::HashSet<String> = items
            .iter()
            .map(|h| h["hostId"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(hosts.len(), 12, "全局裁剪按最旧 at 淘汰,不整台主机丢光");
        assert!(
            items[0]["at"].as_i64().unwrap() >= 760,
            "at 小于阈值的旧条目先被淘汰"
        );
    }
    let _ = std::fs::remove_dir_all(&store.dir);
}

/// history:list 按主机过滤 + 关键词过滤 + limit 截断,最新在前。
#[test]
fn history_list_filters_by_host_keyword_and_limit() {
    let store = tmp_store("history-list");
    assert!(store.add_history(json!("h1"), json!("root@a"), "df -h"));
    assert!(store.add_history(json!("h2"), json!("root@b"), "df -h"));
    assert!(store.add_history(json!("h1"), json!("root@a"), "ls -la"));
    assert!(store.add_history(json!("h1"), json!("root@a"), "systemctl restart nginx"));
    let cmds = |host: &str, kw: &str, limit: usize| -> Vec<String> {
        store
            .history_list(host, kw, limit)
            .iter()
            .map(|h| h["cmd"].as_str().unwrap().to_string())
            .collect()
    };
    assert_eq!(
        cmds("", "", 200),
        vec!["systemctl restart nginx", "ls -la", "df -h", "df -h"],
        "缺省 hostId = 全部主机,最新在前"
    );
    assert_eq!(
        cmds("h1", "", 200),
        vec!["systemctl restart nginx", "ls -la", "df -h"],
        "hostId 精准过滤"
    );
    assert_eq!(cmds("h2", "", 200), vec!["df -h"]);
    assert_eq!(
        cmds("", "DF", 200),
        vec!["df -h", "df -h"],
        "关键词不区分大小写"
    );
    assert_eq!(cmds("h1", "ls", 200), vec!["ls -la"]);
    // 关键词也匹配主机名(弹窗占位文案承诺了「命令内容与主机名」)
    assert_eq!(cmds("", "root@b", 200), vec!["df -h"]);
    assert_eq!(cmds("h1", "ROOT@A", 200).len(), 3);
    assert_eq!(
        cmds("", "", 2),
        vec!["systemctl restart nginx", "ls -la"],
        "limit 截断最新的 N 条"
    );
    assert!(cmds("nope", "", 200).is_empty(), "未知主机无历史");
    let _ = std::fs::remove_dir_all(&store.dir);
}

/// history:clear 按主机清空;缺省清空全部;无命中不落盘(不置脏)。
#[test]
fn history_clear_is_host_scoped() {
    let store = tmp_store("history-clear");
    assert!(store.add_history(json!("h1"), json!("root@a"), "uptime"));
    assert!(store.add_history(json!("h2"), json!("root@b"), "free -m"));
    assert!(store.add_history(json!("h1"), json!("root@a"), "whoami"));
    assert!(store.history_clear("h1"));
    let left = store.history_list("", "", 200);
    assert_eq!(left.len(), 1);
    assert_eq!(left[0]["cmd"], json!("free -m"));
    assert!(!store.history_clear("h1"), "该主机已无历史,不重复落盘");
    assert!(!store.flush_if_dirty(), "无改动不置脏");
    assert!(store.history_clear(""));
    assert!(store.history_list("", "", 200).is_empty(), "缺省清空全部");
    let _ = std::fs::remove_dir_all(&store.dir);
}

#[test]
fn bookmarks_add_alias_reorder_are_host_scoped() {
    let store = tmp_store("bookmarks");
    let paths = |store: &Store| -> Vec<(String, String, String)> {
        let data = store.snapshot();
        data["bookmarks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|b| {
                (
                    b["hostId"].as_str().unwrap().to_string(),
                    b["path"].as_str().unwrap().to_string(),
                    b["name"].as_str().unwrap_or("").to_string(),
                )
            })
            .collect()
    };
    assert!(store.add_bookmark("h1", "/etc/nginx").unwrap());
    assert!(store.add_bookmark("h2", "/srv").unwrap());
    assert!(store.add_bookmark("h1", "/var/log").unwrap());
    assert!(store.add_bookmark("h1", "/opt/app").unwrap());
    assert!(
        !store.add_bookmark("h1", "/var/log").unwrap(),
        "重复收藏不新增"
    );
    assert!(
        !store.add_bookmark("h1", "relative/dir").unwrap(),
        "只收藏绝对路径"
    );
    assert!(!store.add_bookmark("", "/tmp").unwrap(), "没有主机不收藏");

    assert!(store.update_bookmark("h1", "/var/log", "  日志  ").unwrap());
    assert!(
        !store.update_bookmark("h1", "/nope", "x").unwrap(),
        "找不到的书签返回 false"
    );
    assert_eq!(paths(&store)[2].2, "日志", "别名去首尾空白");
    let long = "长".repeat(80);
    assert!(store.update_bookmark("h1", "/etc/nginx", &long).unwrap());
    assert_eq!(paths(&store)[0].2.chars().count(), 64, "别名最长 64 字符");
    assert!(store.update_bookmark("h1", "/etc/nginx", "   ").unwrap());
    assert_eq!(paths(&store)[0].2, "", "空别名清除");

    // h1 的三条按新顺序填回原位置(0、2、3),h2 的 /srv 仍在第 1 位;
    // 未列出的 /etc/nginx 排在列出的之后,未知路径忽略
    store
        .reorder_bookmarks(
            "h1",
            &[
                "/opt/app".to_string(),
                "/var/log".to_string(),
                "/unknown".to_string(),
            ],
        )
        .unwrap();
    let after: Vec<(String, String)> = paths(&store).into_iter().map(|(h, p, _)| (h, p)).collect();
    assert_eq!(
        after,
        vec![
            ("h1".to_string(), "/opt/app".to_string()),
            ("h2".to_string(), "/srv".to_string()),
            ("h1".to_string(), "/var/log".to_string()),
            ("h1".to_string(), "/etc/nginx".to_string()),
        ]
    );
    assert_eq!(paths(&store)[2].2, "日志", "重排保留别名");

    assert!(store.remove_bookmark("h1", "/var/log").unwrap());
    assert!(!store.remove_bookmark("h1", "/var/log").unwrap());
    // 重启后顺序与别名仍在
    let reloaded = Store::load_plain(store.dir.clone());
    assert_eq!(paths(&reloaded).len(), 3);
    reloaded.mutate_data_for_test(|data| {
        data["bookmarks"] = json!({ "broken": true });
    });
    assert!(
        reloaded.add_bookmark("h1", "/tmp").unwrap(),
        "字段被写坏时重置为空数组再收藏"
    );
    assert_eq!(paths(&reloaded).len(), 1);
    let _ = std::fs::remove_dir_all(&store.dir);
}

// ---------- 会话录制设置(0.5.0 引入,0.16 起默认 cast):默认值、校验、持久化、主机覆盖归一 ----------

#[test]
fn session_log_settings_validate_and_persist() {
    let store = tmp_store("sessionlog");
    // 默认值:不自动录制、默认目录、cast 录像(可直接在回放器里播)、带时间戳、写入已有内容
    let s = store.get_settings();
    assert_eq!(s["sessionLog"]["auto"], json!(false));
    assert_eq!(s["sessionLog"]["dir"], json!(""));
    assert_eq!(
        s["sessionLog"]["format"],
        json!("cast"),
        "默认格式必须是 cast:文本日志没法在回放器里播"
    );
    assert_eq!(s["sessionLog"]["timestamps"], json!(true));
    assert_eq!(s["sessionLog"]["includeScreen"], json!(true));
    // 相对路径被拒绝
    assert!(store
        .save_settings(&json!({ "sessionLog": { "dir": "relative/path" } }))
        .is_err());
    // ~/ 展开为主目录
    let s = store
        .save_settings(&json!({ "sessionLog": { "dir": "~/logs" } }))
        .unwrap();
    assert!(
        s["sessionLog"]["dir"].as_str().unwrap().starts_with('/'),
        "unix 上展开为主目录: {}",
        s["sessionLog"]["dir"]
    );
    // 非法格式被拒绝
    assert!(store
        .save_settings(&json!({ "sessionLog": { "format": "xml" } }))
        .is_err());
    // 合法修改持久化,未传的键保持原值
    let s = store
        .save_settings(&json!({ "sessionLog": { "auto": true, "format": "raw", "timestamps": false, "includeScreen": false } }))
        .unwrap();
    assert_eq!(s["sessionLog"]["auto"], json!(true));
    assert_eq!(s["sessionLog"]["format"], json!("raw"));
    assert_eq!(s["sessionLog"]["timestamps"], json!(false));
    assert_eq!(s["sessionLog"]["includeScreen"], json!(false));
    assert!(s["sessionLog"]["dir"].as_str().unwrap().ends_with("/logs"));
    // cast 格式被接受并持久化
    let s = store
        .save_settings(&json!({ "sessionLog": { "format": "cast" } }))
        .unwrap();
    assert_eq!(s["sessionLog"]["format"], json!("cast"));
}

#[test]
fn host_session_log_override_is_normalized() {
    let store = tmp_store("host-sessionlog");
    let h = store
        .save_host(&json!({ "name": "h", "host": "1.2.3.4", "sessionLog": "always" }))
        .unwrap();
    assert_eq!(h["sessionLog"], json!("always"));
    let h2 = store
        .save_host(&json!({ "id": h["id"], "host": "1.2.3.4", "sessionLog": "bogus" }))
        .unwrap();
    assert_eq!(h2["sessionLog"], json!("default"), "非法值归一为 default");
    // 老配置缺该字段:按 default 处理
    let h3 = store
        .save_host(&json!({ "name": "legacy", "host": "2.3.4.5" }))
        .unwrap();
    assert_eq!(h3["sessionLog"], json!("default"));
    // 导出包含该字段
    let exported = store.export_hosts().unwrap();
    assert_eq!(exported["hosts"][0]["sessionLog"], json!("default"));
}

#[test]
fn keybindings_roundtrip_and_sanitize() {
    let store = tmp_store("keybindings");
    // 未设置时为空对象:前端据此判断"全部走默认"
    let s = store.save_settings(&json!({})).unwrap();
    assert_eq!(s["keybindings"], json!({}));

    let s = store
        .save_settings(&json!({ "keybindings": {
            "tab.new": "cmd+shift+Y",
            "pane.split": ["ctrl+alt+D", "ctrl+shift+E"],
            // 非法动作名:大写、含空格、超长一律丢弃
            "Bad.Action": "cmd+1",
            "with space": "cmd+2",
            // 非法键位:空串、超长、非白名单字符丢弃;合法项保留
            "tab.close": ["", "   ", "a".repeat(41), "cmd+\u{4e2d}"],
            "session.log": "cmd+shift+J",
            // 重复项去重
            "pane.zoom": ["cmd+Z", "cmd+z"]
        } }))
        .unwrap();
    assert_eq!(
        s["keybindings"]["tab.new"],
        json!(["cmd+shift+y"]),
        "单值归并为数组并小写"
    );
    assert_eq!(
        s["keybindings"]["pane.split"],
        json!(["ctrl+alt+d", "ctrl+shift+e"])
    );
    assert!(s["keybindings"]["Bad.Action"].is_null(), "非法动作名不落盘");
    assert!(s["keybindings"]["with space"].is_null());
    assert!(
        s["keybindings"]["tab.close"].is_null(),
        "全是非法键位时不留空数组"
    );
    assert_eq!(
        s["keybindings"]["pane.zoom"],
        json!(["cmd+z"]),
        "重复键位去重"
    );

    // 空对象补丁 = 没提及任何动作,已有覆盖项保持(恢复默认要逐项传 null,
    // 设置页的「恢复全部默认」就是把每一项都写成 null)
    let s = store.save_settings(&json!({ "keybindings": {} })).unwrap();
    assert_eq!(s["keybindings"]["tab.new"], json!(["cmd+shift+y"]));

    // 不含该分区的补丁不应该清掉已存的自定义键位
    store
        .save_settings(&json!({ "keybindings": { "tab.new": "cmd+shift+Y" } }))
        .unwrap();
    let s = store
        .save_settings(&json!({ "terminal": { "fontSize": 15 } }))
        .unwrap();
    assert_eq!(s["keybindings"]["tab.new"], json!(["cmd+shift+y"]));
    assert_eq!(s["terminal"]["fontSize"], json!(15.0));

    // 落盘后重新加载仍在(验证真的写进配置文件,不只是内存)
    let reloaded = Store::load_plain(store.dir.clone());
    assert_eq!(
        reloaded.get_settings()["keybindings"]["tab.new"],
        json!(["cmd+shift+y"])
    );
    let _ = std::fs::remove_dir_all(&store.dir);
}

#[test]
fn keybindings_null_value_removes_override() {
    let store = tmp_store("keybindings-null");
    store
        .save_settings(
            &json!({ "keybindings": { "tab.new": "cmd+shift+Y", "pane.split": "cmd+D" } }),
        )
        .unwrap();
    let s = store
        .save_settings(&json!({ "keybindings": { "tab.new": null } }))
        .unwrap();
    assert_eq!(
        s["keybindings"]["pane.split"],
        json!(["cmd+d"]),
        "未提及的覆盖项保留"
    );
    assert!(
        s["keybindings"]
            .as_object()
            .unwrap()
            .get("tab.new")
            .is_none(),
        "null = 删除该项覆盖"
    );
    let _ = std::fs::remove_dir_all(&store.dir);
}

/// 排序:顺序就是 hosts 数组本身,重排后 list_hosts 的返回次序同步改变,
/// 且未出现在 orderedIds 里的主机不丢失(追加到末尾)。
#[test]
fn reorder_hosts_rewrites_array_order_without_loss() {
    let store = tmp_store("reorder");
    let mut ids = Vec::new();
    for name in ["a", "b", "c"] {
        let h = store
            .save_host(&json!({ "name": name, "host": format!("10.0.0.{}", ids.len() + 1), "port": 22, "username": "root" }))
            .unwrap();
        ids.push(h["id"].as_str().unwrap().to_owned());
    }
    // 只给出 c、a(省略 b):b 必须仍在,且追加到末尾
    store
        .reorder_hosts(&[ids[2].clone(), ids[0].clone()])
        .unwrap();
    let names: Vec<String> = store
        .list_hosts()
        .iter()
        .map(|h| h["name"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(names, vec!["c", "a", "b"], "显式顺序生效且未提及的主机保留");

    // 未知 id 被忽略,不产生空条目
    store
        .reorder_hosts(&["no-such-id".into(), ids[1].clone()])
        .unwrap();
    assert_eq!(store.list_hosts().len(), 3, "未知 id 不会增删主机");
    assert_eq!(
        store.list_hosts()[0]["name"],
        json!("b"),
        "未知 id 被跳过,合法 id 仍生效"
    );
    let _ = std::fs::remove_dir_all(&store.dir);
}

/// 批量移动分组 / 批量删除:一次完成,且删除会摘掉跳板链里的悬空引用。
#[test]
fn bulk_update_and_delete_are_single_shot() {
    let store = tmp_store("bulk");
    let jump = store
        .save_host(&json!({ "name": "jump", "host": "10.0.0.9", "port": 22, "username": "root" }))
        .unwrap();
    let jump_id = jump["id"].as_str().unwrap().to_owned();
    let mut ids = Vec::new();
    for name in ["h1", "h2"] {
        let h = store
            .save_host(&json!({ "name": name, "host": "10.0.1.1", "port": 22, "username": "root", "jumpIds": [jump_id] }))
            .unwrap();
        ids.push(h["id"].as_str().unwrap().to_owned());
    }

    let r = store
        .bulk_update_hosts(
            &ids,
            &json!({ "group": "生产 · 上海", "addTags": ["prod", "db"] }),
        )
        .unwrap();
    assert_eq!(r["updated"], json!(2));
    let host = store
        .list_hosts()
        .into_iter()
        .find(|h| h["name"] == json!("h1"))
        .unwrap();
    assert_eq!(host["group"], json!("生产 · 上海"));
    assert_eq!(host["tags"], json!(["prod", "db"]));

    // 摘标签
    store
        .bulk_update_hosts(&ids, &json!({ "removeTags": ["db"] }))
        .unwrap();
    let host = store
        .list_hosts()
        .into_iter()
        .find(|h| h["name"] == json!("h2"))
        .unwrap();
    assert_eq!(host["tags"], json!(["prod"]));

    // 批量删除跳板机:主机上的 jumpIds 必须被清空,否则留下悬空引用
    let d = store.delete_hosts(&[jump_id.clone()]).unwrap();
    assert_eq!(d["deleted"], json!(1));
    for h in store.list_hosts() {
        assert_eq!(h["jumpIds"], json!([]), "悬空跳板引用必须被摘掉");
    }

    // 删除不存在的 id 走 skipped 而不是整体失败
    let d = store.delete_hosts(&["ghost".into()]).unwrap();
    assert_eq!(d["deleted"], json!(0));
    assert_eq!(d["skipped"].as_array().unwrap().len(), 1);
    let _ = std::fs::remove_dir_all(&store.dir);
}

/// 克隆插在原主机之后,而不是列表末尾。
#[test]
fn clone_inserts_after_source() {
    let store = tmp_store("clone-pos");
    let mut ids = Vec::new();
    for name in ["a", "b", "c"] {
        let h = store
            .save_host(&json!({ "name": name, "host": format!("10.0.2.{}", ids.len() + 1), "port": 22, "username": "root" }))
            .unwrap();
        ids.push(h["id"].as_str().unwrap().to_owned());
    }
    store.clone_host(&ids[0]).unwrap();
    let names: Vec<String> = store
        .list_hosts()
        .iter()
        .map(|h| h["name"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(names, vec!["a", "a 副本", "b", "c"], "副本紧跟原主机");
    let _ = std::fs::remove_dir_all(&store.dir);
}

/// settings.ui 必须真的落盘:save_settings 对未知 key 是静默丢弃的,
/// 若白名单漏了 ui,接口会返回成功、重启后全丢。
#[test]
fn settings_ui_roundtrip_and_sanitize() {
    let store = tmp_store("ui");
    let s = store
        .save_settings(&json!({ "ui": {
            "favoriteHostIds": ["a", "a", "", "b"],
            "collapsedGroups": ["生产 · 上海"],
            "customGroups": ["group1", "group1", "group2"],
            "groupOrder": ["g2", "g2", "g1", ""],
            "hostDensity": "compact"
        }}))
        .unwrap();
    assert_eq!(
        s["ui"]["favoriteHostIds"],
        json!(["a", "b"]),
        "去重并丢弃空串"
    );
    assert_eq!(s["ui"]["customGroups"], json!(["group1", "group2"]));
    assert_eq!(
        s["ui"]["groupOrder"],
        json!(["g2", "g1"]),
        "分组拖拽次序同样去重、丢空串并落盘(白名单漏键会静默丢序)"
    );
    assert_eq!(s["ui"]["hostDensity"], json!("compact"));

    // 非法密度归一为 comfortable,不报错(手改配置不该卡住保存)
    let s = store
        .save_settings(&json!({ "ui": { "hostDensity": "huge" } }))
        .unwrap();
    assert_eq!(s["ui"]["hostDensity"], json!("comfortable"));
    assert_eq!(
        s["ui"]["collapsedGroups"],
        json!(["生产 · 上海"]),
        "未提及的键保留"
    );

    // 重新读一次,确认是真的写进了 data 而不是仅存在于返回值
    let again = store.get_settings();
    assert_eq!(again["ui"]["hostDensity"], json!("comfortable"));
    let _ = std::fs::remove_dir_all(&store.dir);
}

/// 密码 / 密钥路径两个开关**互相独立**:四种组合各自只影响自己那一项。
/// 这是 v7 界面「包含密码」「包含密钥路径」的落点 —— 以前是一个「包含凭据」管密码+私钥,
/// 关掉连密钥路径一起丢,开着又必须有口令。
#[test]
fn export_password_and_key_path_switches_are_independent() {
    let store = tmp_store("split-switches");
    let key = store.dir.join("id_split");
    std::fs::write(&key, "KEYBODY-SHOULD-NEVER-LEAVE\n").unwrap();
    store
        .save_host(&json!({
            "name": "a", "host": "10.0.0.1", "username": "root", "authType": "key",
            "keyPath": key.to_string_lossy(), "password": "SuperSecret123"
        }))
        .unwrap();
    let scope = json!({ "mode": "all" });

    let none = store.export_hosts_with(&scope, None, false, false).unwrap();
    assert_eq!(none["passwordsIncluded"], json!(false));
    assert_eq!(none["keyPathsIncluded"], json!(false));
    assert!(none["credentials"].is_null(), "不开密码就不写凭据块");
    assert_eq!(
        none["hosts"][0]["keyPath"],
        json!(""),
        "不开密钥路径就写空串"
    );
    let text = serde_json::to_string(&none).unwrap();
    assert!(!text.contains("SuperSecret123"), "明文密码不能出现在文件里");
    assert!(
        !text.contains("KEYBODY-SHOULD-NEVER-LEAVE"),
        "私钥正文一律不导出"
    );

    let pass_only = store.export_hosts_with(&scope, None, true, false).unwrap();
    assert_eq!(pass_only["passwordsIncluded"], json!(true));
    assert!(pass_only["credentials"]["data"].as_str().is_some());
    assert_eq!(
        pass_only["hosts"][0]["keyPath"],
        json!(""),
        "密码开关不碰密钥路径"
    );

    let key_only = store.export_hosts_with(&scope, None, false, true).unwrap();
    assert_eq!(key_only["keyPathsIncluded"], json!(true));
    assert!(key_only["credentials"].is_null(), "密钥路径开关不碰密码");
    assert_eq!(
        key_only["hosts"][0]["keyPath"],
        json!(key.to_string_lossy()),
        "开了就原样写出路径"
    );
    let text_key = serde_json::to_string(&key_only).unwrap();
    assert!(
        !text_key.contains("KEYBODY-SHOULD-NEVER-LEAVE"),
        "只带路径,不带私钥正文"
    );
    assert!(!text_key.contains("SuperSecret123"));

    let both = store.export_hosts_with(&scope, None, true, true).unwrap();
    assert_eq!(both["passwordsIncluded"], json!(true));
    assert_eq!(both["keyPathsIncluded"], json!(true));
    // 主机结构在任何组合下都完整导出
    assert_eq!(both["hosts"].as_array().unwrap().len(), 1);

    let _ = std::fs::remove_dir_all(&store.dir);
}

/// 逐行排除(设计 D7):预览里取消勾选的新主机必须真的不写入。
/// 这是最容易"界面看起来跳过了、其实已经建了"的地方 —— 规划阶段就得拦下。
#[test]
fn apply_skip_excludes_new_host() {
    let store = tmp_store("row-skip");
    store
        .save_host(&json!({ "name": "keep-me", "host": "10.0.0.1", "password": "p" }))
        .unwrap();
    let file = json!({
        "app": "nebulashell", "version": 4,
        "hosts": [
            { "id": "src-a", "name": "new-a", "host": "10.0.0.10", "username": "root", "port": 22 },
            { "id": "src-b", "name": "new-b", "host": "10.0.0.11", "username": "root", "port": 22 }
        ]
    })
    .to_string();

    let decisions = json!({ "src-a": "skip" });
    let out = store.apply_hosts(&file, None, &decisions).unwrap();
    assert_eq!(out["added"], json!(1), "只应写入未排除的那台");
    let names: Vec<String> = store
        .list_hosts()
        .iter()
        .map(|h| h["name"].as_str().unwrap_or("").to_string())
        .collect();
    assert!(names.contains(&"new-b".to_string()));
    assert!(
        !names.contains(&"new-a".to_string()),
        "被排除的新主机不能出现在库里"
    );
    let skipped: Vec<&serde_json::Value> = out["rows"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| r["result"] == "skipped")
        .collect();
    assert_eq!(skipped.len(), 1, "结果里要能看出被排除的那台");
    assert_eq!(skipped[0]["name"], json!("new-a"));

    let _ = std::fs::remove_dir_all(&store.dir);
}

/// 范围导出:只导出指定主机,并自动带上被依赖的跳板机(闭包)。
/// 如果只导 a 而不带它的跳板机,导入端 validate_jump_graph 会报"跳板机不存在"。
#[test]
fn export_scope_ids_carries_jump_closure() {
    let store = tmp_store("scope-ids");
    let jump = store
        .save_host(
            &json!({ "name": "jump-1", "host": "10.9.0.1", "username": "root", "password": "j" }),
        )
        .unwrap();
    let jump_id = jump["id"].as_str().unwrap().to_string();
    let a = store
        .save_host(&json!({ "name": "a", "host": "10.0.0.1", "jumpIds": [jump_id.clone()], "password": "pa" }))
        .unwrap();
    store
        .save_host(&json!({ "name": "b", "host": "10.0.0.2", "password": "pb" }))
        .unwrap();

    let scope = json!({ "mode": "ids", "ids": [a["id"]] });
    let out = store
        .export_hosts_scoped(&scope, None, true, false)
        .unwrap();
    let names: Vec<String> = out["hosts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|h| h["name"].as_str().unwrap_or("").to_string())
        .collect();
    assert_eq!(names.len(), 2, "选中 1 台 + 被依赖的跳板机 1 台,不应带 b");
    assert!(names.contains(&"a".to_string()) && names.contains(&"jump-1".to_string()));
    assert_eq!(out["includedJumps"], json!(1), "提示层要知道带了几台跳板机");
    assert!(
        !out["credentials"]["data"].as_str().unwrap_or("").is_empty(),
        "凭据应自动打包"
    );

    // v4:凭据始终打包(内置密钥加密),不再取决于是否给口令
    assert_eq!(out["passwordsIncluded"], json!(true));
    assert_eq!(out["credentials"]["alg"], json!("builtin-aes-256-gcm/v1"));
    assert!(out["credentials"]["data"].as_str().unwrap().len() > 10);
}

#[test]
fn export_scope_ids_rejects_empty_and_missing() {
    let store = tmp_store("scope-bad");
    store
        .save_host(&json!({ "name": "a", "host": "10.0.0.1" }))
        .unwrap();
    let empty = store.export_hosts_scoped(&json!({ "mode": "ids", "ids": [] }), None, false, false);
    assert!(empty.is_err(), "空选择应报错而不是悄悄导出全量");
    let missing = store.export_hosts_scoped(
        &json!({ "mode": "ids", "ids": ["nope"] }),
        None,
        false,
        false,
    );
    assert!(missing.unwrap_err().contains("不存在"));
    let bad_mode = store.export_hosts_scoped(&json!({ "mode": "group" }), None, false, false);
    assert!(bad_mode.is_err(), "未知范围必须报错,不能退化成全量");
}

/// 预检 + 冲突决策:inspect 不写盘;apply 按 skip/overwrite 落盘,并留下备份。
#[test]
fn inspect_then_apply_conflict_decisions() {
    let src = tmp_store("ui-src");
    src.save_host(&json!({ "name": "cache", "host": "10.0.0.5", "port": 22, "username": "admin", "password": "pw-cache" }))
        .unwrap();
    src.save_host(&json!({ "name": "db", "host": "10.0.0.6", "port": 22, "username": "root", "password": "pw-db" }))
        .unwrap();
    let text = serde_json::to_string(&src.export_hosts().unwrap()).unwrap();

    // 先整份导进另一个库(建立 importSourceId 关联)
    let dst = tmp_store("ui-dst");
    dst.import_hosts(&text, None).unwrap();
    let cache_id = dst
        .list_hosts()
        .iter()
        .find(|h| h["name"] == json!("cache"))
        .map(|h| h["id"].as_str().unwrap().to_string())
        .unwrap();
    // 用户手动把端口改成了 2222 —— 再导入时源 id 仍能匹配上,字段不同 = 冲突
    dst.save_host(&json!({ "id": cache_id, "name": "cache", "host": "10.0.0.5", "port": 2222, "username": "admin" }))
        .unwrap();

    let before = dst.list_hosts().len();
    let plan = dst.inspect_hosts(&text, None).unwrap();
    assert_eq!(plan["counts"]["conflict"], json!(1), "端口不同应判为冲突");
    assert_eq!(plan["counts"]["identical"], json!(1), "另一台完全一致");
    assert_eq!(plan["counts"]["add"], json!(0));
    assert_eq!(dst.list_hosts().len(), before, "预检不得写盘");
    let rows = plan["rows"].as_array().unwrap();
    let conflict_row = rows
        .iter()
        .find(|r| r["kind"] == json!("conflict"))
        .unwrap();
    assert!(conflict_row["diff"]
        .as_array()
        .unwrap()
        .iter()
        .any(|d| d.as_str().unwrap_or("").contains("端口")));
    let key = conflict_row["key"].as_str().unwrap().to_string();

    // 跳过:端口保持用户改后的 2222
    let skipped = dst
        .apply_hosts(&text, None, &json!({ key.clone(): "skip" }))
        .unwrap();
    assert_eq!(skipped["overwritten"], json!(0));
    let after_skip = dst.host_full(&cache_id).unwrap();
    assert_eq!(after_skip["port"], json!(2222), "跳过时本地配置不动");
    assert!(skipped["backup"]
        .as_str()
        .unwrap()
        .contains("nebulashell-backup-"));

    // 覆盖:把端口和凭据恢复成文件里的值
    let applied = dst
        .apply_hosts(&text, None, &json!({ key: "overwrite" }))
        .unwrap();
    assert_eq!(applied["overwritten"], json!(1));
    let after_over = dst.host_full(&cache_id).unwrap();
    assert_eq!(after_over["port"], json!(22));
    assert_eq!(after_over["password"], json!("pw-cache"));

    let _ = std::fs::remove_dir_all(&src.dir);
    let _ = std::fs::remove_dir_all(&dst.dir);
}

/// 备份保留策略:只留最近 N 份,最旧的先走;同目录里别人的文件一律不碰。
#[test]
fn backup_retention_keeps_newest_and_leaves_foreign_files() {
    let store = tmp_store("backup-retain");
    let dir = store.dir.join("backup");
    std::fs::create_dir_all(&dir).unwrap();
    for i in 0..25 {
        std::fs::write(
            dir.join(format!("nebulashell-backup-20240101-0000{:02}.json", i)),
            "{}",
        )
        .unwrap();
    }
    std::fs::write(dir.join("notes.json"), "keep me").unwrap();
    std::fs::write(dir.join("nebulashell-backup-manual.txt"), "keep me too").unwrap();

    let pruned = store.prune_backups(20);
    assert_eq!(pruned, 5, "25 份留 20 份,应删 5 份");

    let left: Vec<String> = std::fs::read_dir(&dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().to_string())
        .collect();
    assert_eq!(left.len(), 22, "20 份快照 + 2 个外来文件");
    assert!(
        !left.contains(&"nebulashell-backup-20240101-000000.json".to_string()),
        "最旧的先删"
    );
    assert!(
        left.contains(&"nebulashell-backup-20240101-000024.json".to_string()),
        "最新的必须留着"
    );
    assert!(
        left.contains(&"notes.json".to_string())
            && left.contains(&"nebulashell-backup-manual.txt".to_string()),
        "非本程序快照的文件不该被清理"
    );
    let _ = std::fs::remove_dir_all(&store.dir);
}

/// 导入链路自带收敛:备份攒到 30 份时导入一次,回到 20 份,且刚写的那份不会被删。
#[test]
fn import_prunes_old_backups() {
    let store = tmp_store("backup-import");
    let dir = store.dir.join("backup");
    std::fs::create_dir_all(&dir).unwrap();
    for i in 0..30 {
        std::fs::write(
            dir.join(format!("nebulashell-backup-20200101-0000{:02}.json", i)),
            "{}",
        )
        .unwrap();
    }
    let text = serde_json::to_string(&json!({
        "app": "nebulashell",
        "version": 4,
        "hosts": [{ "id": "11111111-1111-1111-1111-111111111111", "name": "n1", "host": "10.1.0.1", "port": 22 }],
    }))
    .unwrap();

    let out = store.apply_hosts(&text, None, &json!({})).unwrap();
    let backup_path = out["backup"].as_str().unwrap().to_string();
    assert!(
        std::path::Path::new(&backup_path).exists(),
        "新备份照常落盘"
    );
    assert_eq!(out["backupPruned"], json!(11), "30 旧 + 1 新 = 31,删到 20");
    assert!(
        !backup_path.contains("20200101"),
        "刚写的备份不能被自己清掉"
    );

    let count = std::fs::read_dir(&dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| {
            let n = e.file_name().to_string_lossy().to_string();
            n.starts_with("nebulashell-backup-") && n.ends_with(".json")
        })
        .count();
    assert_eq!(count, 20, "导入后备份目录封顶 20 份");
    let _ = std::fs::remove_dir_all(&store.dir);
}

/// 可选口令通道:同一个 v4 结构里,alg 决定用内置密钥还是用户口令。
#[test]
fn optional_passphrase_channel_roundtrip() {
    let store = tmp_store("io-pass");
    store
        .save_host(&json!({ "name": "p", "host": "10.9.0.1", "password": "PassSecret!" }))
        .unwrap();
    let exported = store
        .export_hosts_scoped(
            &json!({ "mode": "all" }),
            Some("correct horse battery"),
            true,
            false,
        )
        .unwrap();
    let text = serde_json::to_string(&exported).unwrap();
    assert_eq!(exported["version"], json!(4));
    assert_eq!(
        exported["credentials"]["alg"],
        json!("passphrase-scrypt/v1")
    );
    assert!(!text.contains("PassSecret!"), "口令导出也不得含明文");

    let fresh = tmp_store("io-pass-fresh");
    assert_eq!(
        fresh.import_hosts(&text, None).unwrap_err(),
        "NEEDS_PASSPHRASE",
        "口令文件不缺口令就该要口令"
    );
    assert!(fresh
        .import_hosts(&text, Some("wrong password"))
        .unwrap_err()
        .contains("口令错误"));
    let r = fresh
        .import_hosts(&text, Some("correct horse battery"))
        .unwrap();
    assert_eq!(r["added"], json!(1));
    let full = fresh
        .host_full(fresh.list_hosts()[0]["id"].as_str().unwrap())
        .unwrap();
    assert_eq!(full["password"], json!("PassSecret!"));

    // 同一个库里,无口令导出仍走内置通道(开关默认关)
    let plain = store.export_hosts().unwrap();
    assert_eq!(plain["credentials"]["alg"], json!("builtin-aes-256-gcm/v1"));

    let _ = std::fs::remove_dir_all(&store.dir);
    let _ = std::fs::remove_dir_all(&fresh.dir);
}

#[test]
fn import_diff_covers_every_field_overwrite_would_change() {
    // F-07:merge_host 会连带覆盖认证方式/标签/初始命令/私钥路径/跳板机,
    // 预检的 diff 必须把这些都摆出来,否则「覆盖」等于让用户签一张看不见内容的单。
    let store = tmp_store("diff-fields");
    store
        .save_host(&json!({
            "name": "web", "host": "10.9.0.1", "port": 22, "username": "root",
            "authType": "password", "tags": ["prod"], "initcmd": "echo old",
            "keyPath": "/tmp/old-key", "password": "pw"
        }))
        .unwrap();
    let id = store.list_hosts()[0]["id"].as_str().unwrap().to_string();
    let file = json!({ "app": "nebulashell", "version": 4, "hosts": [{
        "id": id, "name": "web", "host": "10.9.0.1", "port": 22, "username": "root",
        "authType": "key", "tags": ["prod", "new"], "initcmd": "echo new",
        "keyPath": "/tmp/new-key"
    }]});
    let plan = store
        .inspect_hosts(&serde_json::to_string(&file).unwrap(), None)
        .unwrap();
    assert_eq!(plan["counts"]["conflict"], json!(1));
    let diff: Vec<String> = plan["rows"][0]["diff"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d.as_str().unwrap_or("").to_string())
        .collect();
    for needle in ["认证方式", "标签", "初始命令", "私钥路径"] {
        assert!(
            diff.iter().any(|d| d.contains(needle)),
            "diff 缺少 {}: {:?}",
            needle,
            diff
        );
    }
    let _ = std::fs::remove_dir_all(&store.dir);
}

#[test]
fn session_log_custom_dir_resolution_and_scan_consistency() {
    // 用户改过日志目录后,录制/扫描必须走同一目录源(评审 P1)。
    // 这里验证:非测试模式下非空 settings.sessionLog.dir 被解析采用,空则回退默认,
    // 测试模式恒隔离;并在解析出的自定义目录写入录像后,扫描能发现它。
    use crate::commands::log_dir_from_setting;
    use crate::session_log::scan_cast_dir;

    let custom = std::env::temp_dir().join(format!("nebula-castcustom-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&custom);
    std::fs::create_dir_all(&custom).unwrap();

    let resolved = log_dir_from_setting(custom.to_string_lossy().as_ref(), false);
    assert_eq!(resolved, custom, "非测试模式应采用已保存的自定义目录");

    assert!(
        log_dir_from_setting("", false).ends_with("NebulaShell-logs"),
        "空目录应回退默认主目录"
    );
    assert_ne!(
        log_dir_from_setting(custom.to_string_lossy().as_ref(), true),
        custom,
        "测试模式不应读取用户自定义目录(隔离)"
    );

    let cast = custom.join("rec.cast");
    std::fs::write(
        &cast,
        "{\"version\":2,\"width\":80,\"height\":24,\"timestamp\":1,\"title\":\"t\"}\n[2.0,\"o\",\"hi\"]\n",
    )
    .unwrap();
    let list = scan_cast_dir(&resolved);
    assert_eq!(
        list.iter().filter(|c| c.name == "rec.cast").count(),
        1,
        "自定义目录下的录像应被扫描到(录制目录与扫描目录一致)"
    );

    std::fs::remove_dir_all(&custom).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_transactional_commits_and_async_saves_never_lose_updates() {
    let store = std::sync::Arc::new(tmp_store("tx-concurrent"));
    let mut tasks = Vec::new();
    for i in 0..8usize {
        let s = store.clone();
        tasks.push(tokio::task::spawn_blocking(move || {
            s.save_host(&json!({
                "name": format!("host-{i}"),
                "host": format!("10.0.1.{i}"),
                "username": "root",
            }))
            .unwrap();
            s.add_bookmark("h-shared", &format!("/srv/dir-{i}"))
                .unwrap();
        }));
    }
    // 同步/异步刷盘穿插并发执行，不得用旧快照覆盖新提交
    for _ in 0..6 {
        let s = store.clone();
        tasks.push(tokio::spawn(async move {
            s.save_async().await.unwrap();
        }));
    }
    {
        let s = store.clone();
        tasks.push(tokio::task::spawn_blocking(move || {
            s.save_settings(&json!({ "terminal": { "fontSize": 17 } }))
                .unwrap();
        }));
    }

    for t in tasks {
        t.await.expect("并发提交任务不应 panic");
    }

    // 内存与落盘文件都必须完整保留全部 8 台主机、8 条书签和最新设置
    let reloaded = Store::load_plain(store.dir.clone());
    assert_eq!(store.list_hosts().len(), 8);
    assert_eq!(reloaded.list_hosts().len(), 8);
    assert_eq!(reloaded.list_bookmarks().as_array().unwrap().len(), 8);
    assert_eq!(reloaded.get_settings()["terminal"]["fontSize"], json!(17.0));
    let _ = std::fs::remove_dir_all(&store.dir);
}

#[test]
fn failed_transactional_commit_never_contaminates_memory_or_disk() {
    let store = tmp_store("tx-fail-clean");
    let h1 = store
        .save_host(&json!({ "name": "alpha", "host": "10.0.0.1", "username": "root" }))
        .unwrap();
    let h1_id = h1["id"].as_str().unwrap().to_string();
    store
        .save_settings(&json!({ "terminal": { "fontSize": 13 } }))
        .unwrap();

    // 临时破坏存储目录，触发写盘失败
    let backup_cfg = std::fs::read(store.dir.join("nebulashell-config.json")).unwrap();
    std::fs::remove_dir_all(&store.dir).unwrap();
    std::fs::write(&store.dir, b"blocker").unwrap();

    assert!(store
        .save_host(&json!({ "name": "ghost", "host": "10.0.0.99", "username": "root" }))
        .is_err());
    assert!(store.delete_host(&h1_id).is_err());
    assert!(store.clone_host(&h1_id).is_err());
    assert!(store
        .bulk_update_hosts(&[h1_id.clone()], &json!({ "group": "broken" }))
        .is_err());
    assert!(store
        .save_settings(&json!({ "terminal": { "fontSize": 19 } }))
        .is_err());

    // 内存中完全没有残留任何失败变更
    assert_eq!(store.list_hosts().len(), 1);
    assert_eq!(store.list_hosts()[0]["id"], json!(h1_id));
    assert_eq!(store.list_hosts()[0]["group"], json!(""));
    assert_eq!(store.get_settings()["terminal"]["fontSize"], json!(13.0));

    // 目录恢复后，后续正常 save() 写出的仍是干净状态，不包含之前失败的修改
    std::fs::remove_file(&store.dir).unwrap();
    std::fs::create_dir_all(&store.dir).unwrap();
    std::fs::write(store.dir.join("nebulashell-config.json"), &backup_cfg).unwrap();
    store.save().unwrap();
    let reloaded = Store::load_plain(store.dir.clone());
    assert_eq!(reloaded.list_hosts().len(), 1);
    assert_eq!(reloaded.list_hosts()[0]["id"], json!(h1_id));
    assert_eq!(reloaded.get_settings()["terminal"]["fontSize"], json!(13.0));
    let _ = std::fs::remove_dir_all(&store.dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_fingerprint_delete_and_record_known_host_never_clobber_each_other() {
    let store = std::sync::Arc::new(tmp_store("fp-concurrent"));
    for i in 0..8 {
        store
            .record_known_host(&format!("old-{i}:22"), &format!("SHA256:old-{i}"))
            .unwrap();
    }

    let mut tasks = Vec::new();
    for i in 0..8 {
        let s = store.clone();
        tasks.push(tokio::task::spawn_blocking(move || {
            s.commit(|data| {
                if let Some(m) = data["knownHosts"].as_object_mut() {
                    m.remove(&format!("old-{i}:22"));
                }
                Ok(((), true))
            })
            .unwrap();
        }));
        let s2 = store.clone();
        tasks.push(tokio::task::spawn_blocking(move || {
            s2.record_known_host(&format!("new-{i}:22"), &format!("SHA256:new-{i}"))
                .unwrap();
        }));
    }
    for t in tasks {
        t.await.expect("指纹并发读写任务不应 panic");
    }

    let reloaded = Store::load_plain(store.dir.clone());
    let map = reloaded.snapshot()["knownHosts"]
        .as_object()
        .cloned()
        .unwrap();
    assert_eq!(
        map.len(),
        8,
        "应精确保留 8 条新增指纹并删除 8 条旧指纹: {map:?}"
    );
    for i in 0..8 {
        assert!(!map.contains_key(&format!("old-{i}:22")));
        assert_eq!(
            map.get(&format!("new-{i}:22")),
            Some(&json!(format!("SHA256:new-{i}")))
        );
    }
    let _ = std::fs::remove_dir_all(&store.dir);
}

#[test]
fn save_host_rejects_deleted_cloud_account_reference() {
    let store = tmp_store("cloud-ref-guard");
    let created = store
        .save_cloud_account("", "主账号", "tencent", "AKID-1", "SEC-1", "")
        .unwrap();
    let acc_id = created["id"].as_str().unwrap().to_string();

    // 账号存在时可以保存关联云主机
    let saved = store
        .save_host(&json!({
            "name": "cvm-1",
            "host": "10.0.10.1",
            "cloud": { "accountId": acc_id, "provider": "cvm", "region": "ap-guangzhou", "instanceId": "ins-1" }
        }))
        .unwrap();
    assert_eq!(saved["cloud"]["accountId"], json!(acc_id));

    // 删除该云账号后，尝试保存携带旧 accountId 的新/旧云主机必须被事务拒绝
    assert_eq!(store.delete_cloud_account(&acc_id).unwrap(), 1);
    let err = store
        .save_host(&json!({
            "name": "cvm-stale",
            "host": "10.0.10.2",
            "cloud": { "accountId": acc_id, "provider": "cvm", "region": "ap-guangzhou", "instanceId": "ins-2" }
        }))
        .expect_err("已删除云账号的悬空引用必须被拒绝");
    assert_eq!(err, "关联的云账号已删除，请刷新云主机列表");
    assert_eq!(
        store.list_hosts().len(),
        1,
        "被拒绝的主机不得写入内存或磁盘"
    );

    // 普通主机编辑（不带 cloud 或 cloud.accountId 为 null）不受影响
    store
        .save_host(&json!({
            "id": saved["id"],
            "name": "cvm-1-renamed",
            "host": "10.0.10.1",
        }))
        .expect("未传 cloud 字段的普通编辑应正常放行");

    let _ = std::fs::remove_dir_all(&store.dir);
}

#[test]
fn save_host_trims_cloud_account_id_so_delete_cloud_account_unbinds_cleanly() {
    let store = tmp_store("cloud-id-trim");
    let created = store
        .save_cloud_account("", "主账号", "tencent", "AKID-trim", "SEC-trim", "")
        .unwrap();
    let acc_id = created["id"].as_str().unwrap().to_string();

    // 带首尾空白的 accountId 应通过校验并规范化去空白后落盘
    let saved = store
        .save_host(&json!({
            "name": "cvm-trimmed",
            "host": "10.0.11.1",
            "cloud": {
                "accountId": format!("  {acc_id}  "),
                "provider": "cvm",
                "region": "ap-guangzhou",
                "instanceId": "ins-trim"
            }
        }))
        .unwrap();
    assert_eq!(
        saved["cloud"]["accountId"],
        json!(acc_id),
        "落盘前应将 cloud.accountId 规范化去首尾空格"
    );

    // 删除该云账号时能够精确匹配并解绑置空
    assert_eq!(store.delete_cloud_account(&acc_id).unwrap(), 1);
    let reloaded = Store::load_plain(store.dir.clone());
    let host = reloaded.list_hosts().into_iter().next().unwrap();
    assert!(
        host["cloud"]["accountId"].is_null(),
        "规范化保存后的 cloud.accountId 必须在删除账号后成功解绑: {:?}",
        host["cloud"]
    );
    let _ = std::fs::remove_dir_all(&store.dir);
}

#[test]
fn save_host_deduplicates_cloud_instance_with_untrimmed_account_id() {
    let store = tmp_store("cloud-id-dedup");
    let created = store
        .save_cloud_account("", "主账号", "tencent", "AKID-dedup", "SEC-dedup", "")
        .unwrap();
    let acc_id = created["id"].as_str().unwrap().to_string();
    let padded = format!("  {acc_id}  ");

    let first = store
        .save_host(&json!({
            "name": "cvm-dup",
            "host": "10.0.12.1",
            "cloud": {
                "accountId": padded,
                "provider": "cvm",
                "region": "ap-guangzhou",
                "instanceId": "ins-same-1"
            }
        }))
        .unwrap();
    let second = store
        .save_host(&json!({
            "name": "cvm-dup",
            "host": "10.0.12.2",
            "cloud": {
                "accountId": format!("  {acc_id}  "),
                "provider": "cvm",
                "region": "ap-guangzhou",
                "instanceId": "ins-same-1"
            }
        }))
        .unwrap();

    assert_eq!(
        first["id"], second["id"],
        "带首尾空格的相同云实例重试保存必须命中已有主机，不得新建重复条目"
    );
    assert_eq!(store.list_hosts().len(), 1);
    assert_eq!(second["host"], json!("10.0.12.2"));
    assert_eq!(second["cloud"]["accountId"], json!(acc_id));
    let _ = std::fs::remove_dir_all(&store.dir);
}

#[test]
fn record_known_host_if_unchanged_prevents_concurrent_first_connect_overwrite() {
    use crate::config::KnownHostRecord;
    let store = std::sync::Arc::new(tmp_store("fp-cas-race"));
    let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));

    let s1 = store.clone();
    let b1 = barrier.clone();
    let t1 = std::thread::spawn(move || {
        b1.wait();
        s1.record_known_host_if_unchanged("10.0.0.9:22", None, "SHA256:fp-alpha")
    });
    let s2 = store.clone();
    let b2 = barrier.clone();
    let t2 = std::thread::spawn(move || {
        b2.wait();
        s2.record_known_host_if_unchanged("10.0.0.9:22", None, "SHA256:fp-beta")
    });

    let r1 = t1.join().unwrap();
    let r2 = t2.join().unwrap();
    let winner = match (&r1, &r2) {
        (KnownHostRecord::Persisted, KnownHostRecord::Conflict { current }) => {
            assert_eq!(current, "SHA256:fp-alpha");
            "SHA256:fp-alpha"
        }
        (KnownHostRecord::Conflict { current }, KnownHostRecord::Persisted) => {
            assert_eq!(current, "SHA256:fp-beta");
            "SHA256:fp-beta"
        }
        other => panic!("并发首连不同指纹必须一胜一冲突，绝不互相覆盖: {other:?}"),
    };

    // 幂等重复写入相同指纹应放行；写入另一不同指纹应继续冲突
    assert_eq!(
        store.record_known_host_if_unchanged("10.0.0.9:22", None, winner),
        KnownHostRecord::Persisted
    );
    let reloaded = Store::load_plain(store.dir.clone());
    assert_eq!(
        reloaded.known_host_fingerprint("10.0.0.9:22").as_deref(),
        Some(winner)
    );
    let _ = std::fs::remove_dir_all(&store.dir);
}
