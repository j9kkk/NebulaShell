//! Focused UX regressions. All persistence is confined to unique temporary stores;
//! no SSH/cloud connections, native dialogs, or user configuration are touched.
use nebulashell_lib::config::Store;
use serde_json::{json, Value};

struct Fixture(Store);
impl Fixture {
    fn new() -> Self {
        Self(Store::load_plain(
            std::env::temp_dir().join(format!("nebula-host-ux-{}", uuid::Uuid::new_v4())),
        ))
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0.dir);
    }
}
fn id(host: &Value) -> &str {
    host["id"].as_str().unwrap()
}
fn text(value: &Value) -> String {
    serde_json::to_string(value).unwrap()
}
fn cloud(account: &str, region: &str) -> Value {
    json!({"accountId":account,"provider":"cvm","region":region,"instanceId":"ins-same","os":"Linux"})
}
fn seed_cloud_accounts(store: &Store, ids: &[&str]) {
    store
        .commit(|data| {
            let arr = data["settings"]["cloudAccounts"]
                .as_array_mut()
                .ok_or("云账号存储损坏")?;
            for id in ids {
                if !arr.iter().any(|a| a["id"].as_str() == Some(*id)) {
                    arr.push(json!({
                        "id": id,
                        "label": id,
                        "vendor": "tencent",
                        "keyId": format!("AKID-{id}"),
                        "secretEnc": "",
                        "endpoint": "",
                    }));
                }
            }
            Ok(((), true))
        })
        .unwrap();
}

#[test]
fn cloud_refresh_preserves_user_fields_and_credentials_but_refreshes_metadata() {
    let f = Fixture::new();
    let s = &f.0;
    seed_cloud_accounts(s, &["a"]);
    let jump = s.save_host(&json!({"host":"jump.test"})).unwrap();
    let original = s
        .save_host(&json!({"host":"192.0.2.1","name":"discovered","cloud":cloud("a","r1")}))
        .unwrap();
    s.save_host(&json!({"id":id(&original),"host":"192.0.2.1","name":"my database","username":"alice","authType":"key","port":2222,"privateKey":"user-key","password":"user-password","passphrase":"user-phrase","keyPath":"/chosen/key","group":"production","tags":["owner"],"jumpIds":[id(&jump)],"initcmd":"tmux attach"})).unwrap();
    let mut metadata = cloud("a", "r1");
    metadata["os"] = json!("New Linux");
    metadata["status"] = json!("running");
    let refreshed = s.save_host(&json!({"host":"192.0.2.9","name":"cloud renamed","username":"root","authType":"password","port":22,"password":"cloud-password","privateKey":"cloud-key","passphrase":"cloud-phrase","group":"cloud","tags":["cvm"],"jumpIds":[],"initcmd":"","cloud":metadata})).unwrap();
    assert_eq!(original["id"], refreshed["id"]);
    let full = s.host_full(id(&original)).unwrap();
    for (field, expected) in [
        ("name", json!("my database")),
        ("username", json!("alice")),
        ("authType", json!("key")),
        ("port", json!(2222)),
        ("group", json!("production")),
        ("tags", json!(["owner"])),
        ("jumpIds", json!([id(&jump)])),
        ("initcmd", json!("tmux attach")),
        ("password", json!("user-password")),
        ("privateKey", json!("user-key")),
        ("passphrase", json!("user-phrase")),
        ("keyPath", json!("/chosen/key")),
    ] {
        assert_eq!(full[field], expected, "preserved {field}");
    }
    assert_eq!(full["host"], json!("192.0.2.9"));
    assert_eq!(full["cloud"]["os"], json!("New Linux"));
    assert_eq!(full["cloud"]["status"], json!("running"));
}

#[test]
fn cloud_identity_is_account_region_and_service_scoped_with_safe_legacy_upgrade() {
    let f = Fixture::new();
    let s = &f.0;
    seed_cloud_accounts(s, &["a", "b"]);
    for (account, region) in [("a", "r1"), ("b", "r1"), ("a", "r2")] {
        s.save_host(&json!({"host":"192.0.2.1","cloud":cloud(account,region)}))
            .unwrap();
    }
    assert_eq!(s.list_hosts().len(), 3);
    assert!(s
        .save_host(&json!({"host":"192.0.2.2","cloud":{"provider":"cvm","instanceId":"ins-same"}}))
        .is_err());
    let legacy = Fixture::new();
    seed_cloud_accounts(&legacy.0, &["a"]);
    let first = legacy
        .0
        .save_host(&json!({"host":"old.test","cloud":{"provider":"cvm","instanceId":"ins-same"}}))
        .unwrap();
    let second = legacy
        .0
        .save_host(&json!({"host":"new.test","cloud":cloud("a","r1")}))
        .unwrap();
    assert_eq!(first["id"], second["id"]);
    assert_eq!(second["cloud"]["accountId"], json!("a"));
}

#[test]
fn v3_full_roundtrip_remaps_forward_references_and_keeps_per_id_credentials() {
    let source = Fixture::new();
    let s = &source.0;
    seed_cloud_accounts(s, &["a"]);
    let jump = s
        .save_host(&json!({"host":"shared.test","name":"jump","password":"jump-secret"}))
        .unwrap();
    // Same endpoint/login, independent host configuration and credentials.
    let target = s.save_host(&json!({"host":"shared.test","name":"target","password":"target-secret","jumpIds":[id(&jump)],"initcmd":"echo ready","cloud":cloud("a","r1"),"tags":["ops"]})).unwrap();
    let mut exported = s
        .export_hosts_scoped(
            &json!({ "mode": "all" }),
            Some("migration pass"),
            true,
            true,
        )
        .unwrap();
    assert_eq!(exported["version"], json!(4));
    assert_eq!(exported["hosts"][1]["id"], target["id"]);
    assert!(!text(&exported).contains("target-secret"));
    exported["hosts"].as_array_mut().unwrap().reverse();
    let destination = Fixture::new();
    let r = destination
        .0
        .import_hosts(&text(&exported), Some("migration pass"))
        .unwrap();
    assert_eq!(r["added"], json!(2));
    assert_eq!(r["withCredentials"], json!(2));
    let hosts = destination.0.list_hosts();
    let imported_jump = hosts.iter().find(|h| h["name"] == "jump").unwrap();
    let imported_target = hosts.iter().find(|h| h["name"] == "target").unwrap();
    assert_ne!(jump["id"], imported_jump["id"]);
    assert_ne!(target["id"], imported_target["id"]);
    assert_eq!(imported_target["jumpIds"], json!([id(imported_jump)]));
    assert_eq!(imported_target["initcmd"], json!("echo ready"));
    assert_eq!(imported_target["cloud"], cloud("a", "r1"));
    assert_eq!(
        destination.0.host_full(id(imported_target)).unwrap()["password"],
        json!("target-secret")
    );
    assert_eq!(
        destination.0.host_full(id(imported_jump)).unwrap()["password"],
        json!("jump-secret")
    );
    assert_eq!(
        destination
            .0
            .import_hosts(&text(&exported), Some("migration pass"))
            .unwrap()["added"],
        json!(0)
    );
    assert_eq!(destination.0.list_hosts().len(), 2);
}

/// 模拟“只导主机信息”的文件:v4 默认已带凭据块,这里显式摘掉。
fn stripped(mut v: serde_json::Value) -> String {
    v.as_object_mut().unwrap().remove("credentials");
    v["credentialsIncluded"] = json!(false);
    serde_json::to_string(&v).unwrap()
}

#[test]
fn repeated_encrypted_import_fills_only_missing_credentials_and_preserves_edits() {
    let source = Fixture::new();
    source.0.save_host(&json!({"host":"example.test","password":"import-pw","name":"source","initcmd":"source command"})).unwrap();
    let public = source.0.export_hosts().unwrap();
    let encrypted = source
        .0
        .export_hosts_scoped(&json!({ "mode": "all" }), Some("pass"), true, true)
        .unwrap();
    let dest = Fixture::new();
    dest.0.import_hosts(&stripped(public), None).unwrap();
    let host = dest.0.list_hosts()[0].clone();
    dest.0.save_host(&json!({"id":id(&host),"host":"example.test","username":"custom-login","name":"custom","authType":"agent","group":"local","tags":["local"],"initcmd":"local command"})).unwrap();
    let r = dest
        .0
        .import_hosts(&text(&encrypted), Some("pass"))
        .unwrap();
    assert_eq!(r["added"], json!(0));
    assert_eq!(r["updated"], json!(1));
    assert_eq!(r["credentialsFilled"], json!(1));
    let full = dest.0.host_full(id(&host)).unwrap();
    assert_eq!(full["password"], json!("import-pw"));
    assert_eq!(full["username"], json!("custom-login"));
    assert_eq!(full["name"], json!("custom"));
    assert_eq!(full["authType"], json!("agent"));
    assert_eq!(full["initcmd"], json!("local command"));
    assert_eq!(full["group"], json!("local"));
    let again = dest
        .0
        .import_hosts(&text(&encrypted), Some("pass"))
        .unwrap();
    assert_eq!(again["updated"], json!(0));
    assert_eq!(again["credentialsFilled"], json!(0));
}

#[test]
fn invalid_import_graph_and_malformed_files_are_atomic_errors() {
    let f = Fixture::new();
    f.0.save_host(&json!({"host":"existing.test"})).unwrap();
    let before = f.0.list_hosts();
    let cases = [
        json!({"version":3,"hosts":[{"id":"a","host":"a.test","jumpIds":["missing"]}]}),
        json!({"version":3,"hosts":[{"id":"a","host":"a.test","jumpIds":["b"]},{"id":"b","host":"b.test","jumpIds":["a"]}]}),
        json!({"version":3,"hosts":[{"id":"a","host":"a.test","jumpIds":["a"]}]}),
        json!({"version":3,"hosts":[{"id":"a","host":"a.test"},{"id":"a","host":"b.test"}]}),
        json!({"version":3,"hosts":[{"host":"a.test"}]}),
        json!({"hosts":{}}),
        json!({"version":99,"hosts":[]}),
        json!({"hosts":[{"host":""}]}),
    ];
    for file in cases {
        assert!(f.0.import_hosts(&text(&file), None).is_err(), "{file}");
        assert_eq!(f.0.list_hosts(), before, "no partial write: {file}");
        assert_eq!(Store::load_plain(f.0.dir.clone()).list_hosts(), before);
    }
}

#[test]
fn explicit_secret_clear_is_persistent_independent_and_takes_precedence() {
    let f = Fixture::new();
    let host = f.0.save_host(&json!({"host":"clear.test","password":"pw","privateKey":"key","passphrase":"phrase","keyPath":"/key"})).unwrap();
    f.0.save_host(
        &json!({"id":id(&host),"host":"clear.test","password":"","privateKey":"","passphrase":""}),
    )
    .unwrap();
    assert_eq!(f.0.host_full(id(&host)).unwrap()["password"], json!("pw"));
    f.0.save_host(&json!({"id":id(&host),"host":"clear.test","clearSecrets":["password"],"password":"replacement"})).unwrap();
    let full = f.0.host_full(id(&host)).unwrap();
    assert_eq!(full["password"], json!(""));
    assert_eq!(full["privateKey"], json!("key"));
    assert_eq!(full["passphrase"], json!("phrase"));
    f.0.save_host(
        &json!({"id":id(&host),"host":"clear.test","clearSecrets":["privateKey","passphrase"]}),
    )
    .unwrap();
    let reloaded = Store::load_plain(f.0.dir.clone());
    let full = reloaded.host_full(id(&host)).unwrap();
    assert_eq!(full["privateKey"], json!(""));
    assert_eq!(full["passphrase"], json!(""));
    assert_eq!(full["keyPath"], json!(""));
    let public = reloaded.public_host(id(&host)).unwrap();
    assert_eq!(public["hasPassword"], json!(false));
    assert_eq!(public["hasKey"], json!(false));
    assert_eq!(public["hasPassphrase"], json!(false));
    assert!(f
        .0
        .save_host(&json!({"id":id(&host),"host":"clear.test","clearSecrets":["unknown"]}))
        .is_err());
}

#[test]
fn v1_and_v2_duplicate_imports_fill_missing_credentials_without_overwrite() {
    let f = Fixture::new();
    let h =
        f.0.save_host(&json!({"host":"LEGACY.test","password":"local"}))
            .unwrap();
    let legacy = json!({"version":1,"hosts":[{"host":"legacy.test","name":"source","password":"imported","privateKey":"legacy-key"}]});
    let r = f.0.import_hosts(&text(&legacy), None).unwrap();
    assert_eq!(r["added"], json!(0));
    assert_eq!(r["updated"], json!(1));
    assert_eq!(r["legacyPlaintext"], json!(true));
    assert_eq!(f.0.host_full(id(&h)).unwrap()["password"], json!("local"));
    assert_eq!(
        f.0.host_full(id(&h)).unwrap()["privateKey"],
        json!("legacy-key")
    );
    assert_eq!(
        f.0.import_hosts(
            &text(&json!({"version":2,"hosts":[{"host":"legacy.test"}]})),
            None
        )
        .unwrap()["skipped"],
        json!(1)
    );
}

#[test]
fn repeat_import_into_local_duplicate_remembers_source_after_user_changes_login() {
    let source = Fixture::new();
    seed_cloud_accounts(&source.0, &["a"]);
    source
        .0
        .save_host(&json!({"host":"local.test","password":"imported","cloud":cloud("a","r1")}))
        .unwrap();
    let public = source.0.export_hosts().unwrap();
    let encrypted = source
        .0
        .export_hosts_scoped(&json!({ "mode": "all" }), Some("pass"), true, true)
        .unwrap();
    let dest = Fixture::new();
    let local = dest
        .0
        .save_host(&json!({"host":"local.test","name":"mine"}))
        .unwrap();
    assert_eq!(
        dest.0.import_hosts(&stripped(public), None).unwrap()["added"],
        json!(0)
    );
    dest.0
        .save_host(&json!({"id":id(&local),"host":"moved.test","username":"alice"}))
        .unwrap();
    let result = dest
        .0
        .import_hosts(&text(&encrypted), Some("pass"))
        .unwrap();
    assert_eq!(result["added"], json!(0));
    assert_eq!(result["credentialsFilled"], json!(1));
    let full = dest.0.host_full(id(&local)).unwrap();
    assert_eq!(full["host"], json!("moved.test"));
    assert_eq!(full["username"], json!("alice"));
    assert_eq!(full["name"], json!("mine"));
    assert_eq!(full["password"], json!("imported"));
    assert_eq!(dest.0.list_hosts().len(), 1);
}

#[test]
fn jump_validation_on_save_and_delete_cleans_references() {
    let f = Fixture::new();
    let jump = f.0.save_host(&json!({"host":"jump.test"})).unwrap();
    let target =
        f.0.save_host(&json!({"host":"target.test","jumpIds":[id(&jump)]}))
            .unwrap();
    assert!(f
        .0
        .save_host(&json!({"id":id(&jump),"host":"jump.test","jumpIds":[id(&target)]}))
        .is_err());
    assert!(f
        .0
        .save_host(&json!({"host":"invalid.test","jumpIds":["missing"]}))
        .is_err());
    f.0.delete_host(id(&jump)).unwrap();
    assert_eq!(f.0.public_host(id(&target)).unwrap()["jumpIds"], json!([]));
    assert!(f.0.export_hosts().is_ok());
}

#[test]
fn ai_credentials_are_endpoint_and_protocol_scoped_and_explicitly_clearable() {
    let f = Fixture::new();
    let s = &f.0;
    s.save_settings(
        &json!({"ai":{"baseUrl":"https://one.test/v1/","protocol":"openai","apiKey":"one-key"}}),
    )
    .unwrap();
    let unchanged = s
        .save_settings(&json!({
            "ai":{"baseUrl":" https://one.test/v1 ","protocol":"openai","apiKey":""}
        }))
        .unwrap();
    assert_eq!(unchanged["ai"]["apiKeySet"], json!(true));
    assert_eq!(
        s.save_settings(&json!({"ai":{"baseUrl":"https://two.test/v1","apiKey":""}}))
            .unwrap()["ai"]["apiKeySet"],
        json!(false)
    );
    assert_eq!(
        s.save_settings(&json!({"ai":{"apiKey":"two-key"}}))
            .unwrap()["ai"]["apiKeySet"],
        json!(true)
    );
    assert_eq!(
        s.save_settings(&json!({"ai":{"protocol":"anthropic"}}))
            .unwrap()["ai"]["apiKeySet"],
        json!(false)
    );
    assert_eq!(
        s.save_settings(&json!({"ai":{"baseUrl":"https://three.test","apiKey":"three-key"}}))
            .unwrap()["ai"]["apiKeySet"],
        json!(true)
    );
    assert_eq!(
        s.save_settings(&json!({"ai":{"clearApiKey":true,"apiKey":"must-not-win"}}))
            .unwrap()["ai"]["apiKeySet"],
        json!(false)
    );
    assert_eq!(
        Store::load_plain(s.dir.clone()).get_settings()["ai"]["apiKeySet"],
        json!(false)
    );
}

#[test]
fn stage1_protocol_and_domain_contract_roundtrip_and_validation() {
    // A1: Legacy config without protocol/domain normalizes to ssh/22/""
    let f = Fixture::new();
    let s = &f.0;
    let ssh_host = s.save_host(&json!({ "host": "10.10.0.1" })).unwrap();
    assert_eq!(ssh_host["protocol"], json!("ssh"));
    assert_eq!(ssh_host["port"], json!(22));
    assert_eq!(ssh_host["username"], json!("root"));
    assert_eq!(ssh_host["domain"], json!(""));

    // RDP defaults: port=3389, username="Administrator", domain trimmed
    let rdp_host = s
        .save_host(&json!({
            "name": "win-dc",
            "host": "10.10.0.2",
            "protocol": "rdp",
            "domain": "  CORP  ",
            "password": "win-secret"
        }))
        .unwrap();
    assert_eq!(rdp_host["protocol"], json!("rdp"));
    assert_eq!(rdp_host["port"], json!(3389));
    assert_eq!(rdp_host["username"], json!("Administrator"));
    assert_eq!(rdp_host["domain"], json!("CORP"));
    assert_eq!(rdp_host["hasPassword"], json!(true));

    let full_rdp = s.host_full(id(&rdp_host)).unwrap();
    assert_eq!(full_rdp["protocol"], json!("rdp"));
    assert_eq!(full_rdp["domain"], json!("CORP"));
    assert_eq!(full_rdp["password"], json!("win-secret"));

    // A2: v4 export & import roundtrip preserves protocol, port=3389, domain, and credentials
    let exported = s
        .export_hosts_scoped(&json!({ "mode": "all" }), None, true, true)
        .unwrap();
    let exported_text = text(&exported);
    let insp_same = s.inspect_hosts(&exported_text, None).unwrap();
    assert_eq!(
        insp_same["counts"]["identical"],
        json!(2),
        "re-inspecting same store with ssh+rdp must be identical: {}",
        insp_same
    );

    let dest = Fixture::new();
    let applied = dest
        .0
        .apply_hosts(&exported_text, None, &json!({}))
        .unwrap();
    assert_eq!(applied["added"], json!(2));
    let dest_hosts = dest.0.list_hosts();
    let imported_rdp = dest_hosts
        .iter()
        .find(|h| h["host"] == "10.10.0.2")
        .unwrap();
    assert_eq!(imported_rdp["protocol"], json!("rdp"));
    assert_eq!(imported_rdp["port"], json!(3389));
    assert_eq!(imported_rdp["username"], json!("Administrator"));
    assert_eq!(imported_rdp["domain"], json!("CORP"));
    assert_eq!(
        dest.0.host_full(id(imported_rdp)).unwrap()["password"],
        json!("win-secret")
    );

    // Conflict detection when protocol or domain changes
    let mut modified_export = exported.clone();
    modified_export["hosts"][1]["domain"] = json!("SUBCORP");
    let insp_diff = dest.0.inspect_hosts(&text(&modified_export), None).unwrap();
    assert_eq!(insp_diff["counts"]["conflict"], json!(1));
    let diff_list = insp_diff["rows"][1]["diff"].as_array().unwrap();
    assert!(
        diff_list
            .iter()
            .any(|d| d.as_str().unwrap_or("").contains("域 CORP → SUBCORP")),
        "expected domain diff in {:?}",
        diff_list
    );

    // A3: Invalid protocol or RDP with key auth is rejected with E_ENUM / E_AUTH
    let bad_proto = json!({
        "version": 4,
        "hosts": [{ "id": "h1", "host": "10.0.0.9", "protocol": "telnet" }]
    });
    let detail = dest
        .0
        .inspect_hosts_detailed(&text(&bad_proto), None)
        .unwrap();
    assert_eq!(detail["rejected"], json!(true));
    assert_eq!(detail["invalidRows"][0]["field"], json!("protocol"));
    assert_eq!(detail["invalidRows"][0]["code"], json!("E_ENUM"));
    assert!(dest
        .0
        .apply_hosts(&text(&bad_proto), None, &json!({}))
        .is_err());

    let bad_rdp_auth = json!({
        "version": 4,
        "hosts": [{ "id": "h2", "host": "10.0.0.9", "protocol": "rdp", "authType": "key" }]
    });
    let detail_auth = dest
        .0
        .inspect_hosts_detailed(&text(&bad_rdp_auth), None)
        .unwrap();
    assert_eq!(detail_auth["rejected"], json!(true));
    assert_eq!(detail_auth["invalidRows"][0]["field"], json!("authType"));
    assert_eq!(detail_auth["invalidRows"][0]["code"], json!("E_AUTH"));
}
