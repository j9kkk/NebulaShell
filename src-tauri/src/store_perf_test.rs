//! 存储层性能治理回归：并发异步落盘唯一临时文件 + history_list 锁内过滤截断一致性。
use crate::config::Store;
use serde_json::{json, Value};
use std::sync::Arc;

fn tmp_store(tag: &str) -> Store {
    let dir =
        std::env::temp_dir().join(format!("nebula-store-test-{}-{}", tag, std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    Store::load_plain(dir)
}

/// 锁内边过滤边截断（优化后的 history_list）必须与「先全量筛选再截断」结果一致。
#[test]
fn history_list_large_set_matches_reference_filter() {
    let store = tmp_store("history-list-large");
    let hosts = ["h1", "h2", "h3"];
    for i in 0..300 {
        let host = hosts[i % hosts.len()];
        let cmd = match i % 5 {
            0 => format!("echo token-{i}"),
            1 => format!("systemctl status svc-{i}"),
            2 => format!("df -h /mnt/{i}"),
            3 => format!("tail -n {i} /var/log/app.log"),
            _ => format!("git log --oneline -{i}"),
        };
        assert!(store.add_history(json!(host), json!(format!("root@{host}")), &cmd));
    }
    let reference = |host_id: &str, kw: &str, limit: usize| -> Vec<Value> {
        let kw_lower = kw.to_lowercase();
        let data = store.data.lock().unwrap();
        let mut list: Vec<Value> = data["history"].as_array().unwrap().clone();
        list.reverse();
        if !host_id.is_empty() {
            list.retain(|h| h["hostId"].as_str().unwrap_or("") == host_id);
        }
        if !kw_lower.is_empty() {
            list.retain(|h| {
                h["cmd"]
                    .as_str()
                    .unwrap_or("")
                    .to_lowercase()
                    .contains(&kw_lower)
                    || h["host"]
                        .as_str()
                        .unwrap_or("")
                        .to_lowercase()
                        .contains(&kw_lower)
            });
        }
        list.truncate(limit.max(1));
        list
    };
    for (host, kw, limit) in [
        ("", "", 500),
        ("", "", 7),
        ("h2", "", 50),
        ("", "SYSTEMCTL", 40),
        ("h1", "root@h1", 9),
        ("h3", "git log", 5000),
        ("nope", "df", 10),
        ("h2", "token", 1),
    ] {
        assert_eq!(
            store.history_list(host, kw, limit),
            reference(host, kw, limit),
            "host={host:?} kw={kw:?} limit={limit} 结果必须与全量筛选一致"
        );
    }
    let _ = std::fs::remove_dir_all(&store.dir);
}

/// AC1：并发 Store 异步落盘各用唯一 .tmp，无 rename 竞态，最终 JSON 完整可解析。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_store_saves_use_unique_tmp_and_land_complete_data() {
    let store = Arc::new(tmp_store("store-concurrent-save"));
    let mut writers = Vec::new();
    for i in 0..8 {
        let store = store.clone();
        writers.push(tokio::task::spawn_blocking(move || {
            store.save_host(&json!({
                "name": format!("h-{i}"),
                "host": format!("10.0.0.{i}"),
                "port": 22,
                "username": "root",
                "password": format!("pw-{i}"),
            }))
        }));
    }
    for writer in writers {
        writer.await.unwrap().unwrap();
    }
    let mut saves = Vec::new();
    for _ in 0..16 {
        let store = store.clone();
        saves.push(tokio::spawn(async move { store.save_async().await }));
    }
    for save in saves {
        save.await.unwrap().expect("并发异步落盘必须成功");
    }
    let leftovers: Vec<String> = std::fs::read_dir(&store.dir)
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().to_string())
        .filter(|n| n.ends_with(".tmp"))
        .collect();
    assert!(
        leftovers.is_empty(),
        "并发落盘不应残留临时文件: {leftovers:?}"
    );
    let raw = std::fs::read_to_string(store.dir.join("nebulashell-config.json")).unwrap();
    assert!(!raw.contains("pw-"), "明文口令不能落盘");
    let doc: Value = serde_json::from_str(&raw).expect("并发写盘后配置 JSON 必须完整可解析");
    let hosts = doc["hosts"].as_array().unwrap();
    assert_eq!(hosts.len(), 8, "8 台并发写入的主机全部落盘");
    let _ = std::fs::remove_dir_all(&store.dir);
}
