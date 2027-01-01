use super::*;
use crate::ai_exec_guard::MASK;
use serde_json::json;
use std::sync::atomic::AtomicBool;

fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "nebula-ai-threads-{}-{}-{}",
        tag,
        std::process::id(),
        now_ms()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn thread(id: &str, updated_at: i64, pinned: bool) -> Value {
    json!({
        "id": id,
        "title": id,
        "pinned": pinned,
        "updatedAt": updated_at,
        "history": [],
        "entries": [],
    })
}

#[test]
fn max_threads_clamped_to_documented_range() {
    assert_eq!(clamp_max_threads(None), DEFAULT_MAX_THREADS);
    assert_eq!(clamp_max_threads(Some(0)), MIN_MAX_THREADS);
    assert_eq!(clamp_max_threads(Some(19)), MIN_MAX_THREADS);
    assert_eq!(clamp_max_threads(Some(20)), 20);
    assert_eq!(clamp_max_threads(Some(50)), 50);
    assert_eq!(clamp_max_threads(Some(500)), 500);
    assert_eq!(clamp_max_threads(Some(501)), MAX_MAX_THREADS);
    assert_eq!(clamp_max_threads(Some(10_000)), MAX_MAX_THREADS);
    assert_eq!(
        max_threads_from_settings(&json!({ "ai": {} })),
        DEFAULT_MAX_THREADS
    );
    assert_eq!(
        max_threads_from_settings(&json!({ "ai": { "maxThreads": 64 } })),
        64
    );
}

#[test]
fn eviction_drops_oldest_unpinned_and_protects_pinned() {
    let mut list: Vec<Value> = (0..25)
        .map(|i| thread(&format!("t{i}"), 1000 + i as i64, false))
        .collect();
    list[0]["pinned"] = json!(true);
    list[1]["pinned"] = json!(true);
    let evicted = enforce_limit(&mut list, 20);
    assert_eq!(list.len(), 20);
    assert_eq!(evicted.len(), 5);
    // 两条置顶都还在
    assert!(list.iter().any(|t| t["id"] == json!("t0")));
    assert!(list.iter().any(|t| t["id"] == json!("t1")));
    // 最旧的未置顶 t2..t6 被淘汰
    for i in 2..7 {
        assert!(!list.iter().any(|t| t["id"] == json!(format!("t{i}"))));
    }
    // 全部置顶时不硬删
    let mut pinned_only: Vec<Value> = (0..25)
        .map(|i| thread(&format!("p{i}"), i as i64, true))
        .collect();
    let none = enforce_limit(&mut pinned_only, 20);
    assert!(none.is_empty());
    assert_eq!(pinned_only.len(), 25);
}

#[tokio::test]
async fn save_is_atomic_redacted_and_reloadable() {
    let dir = temp_dir("save");
    let store = AiThreads::load(dir.clone());
    let mut t = thread("t1", 1, false);
    t["history"] = json!([
        { "role": "user", "content": "export PASSWORD=\"hunter2\" && echo ok" },
        { "role": "assistant", "content": "Authorization: Bearer abcdefghijklmnop" }
    ]);
    t["entries"] = json!([
        { "kind": "text", "text": "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAAB3Nza\n-----END OPENSSH PRIVATE KEY-----" }
    ]);
    store.upsert(t, 100).unwrap();
    let written = store.save().await.unwrap();
    assert_eq!(written, 1);
    let raw = std::fs::read_to_string(store.path()).unwrap();
    assert!(!raw.contains("hunter2"), "口令不能落盘: {raw}");
    assert!(!raw.contains("abcdefghijklmnop"), "Bearer token 不能落盘");
    assert!(!raw.contains("AAAAB3Nza"), "PEM 私钥不能落盘");
    assert!(raw.contains(MASK));
    assert!(!store.has_tmp_files(), "原子写不应留下 .tmp");

    let reload = AiThreads::load(dir.clone());
    assert_eq!(reload.len(), 1);
    assert_eq!(reload.list()[0]["id"], json!("t1"));
    std::fs::remove_dir_all(dir).ok();
}

/// AC1：并发 save 各用唯一 .tmp，不出现 rename 竞态；最终磁盘文件完整可解析。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_saves_use_unique_tmp_and_land_complete_data() {
    let dir = temp_dir("concurrent-save");
    let store = Arc::new(AiThreads::load(dir.clone()));
    let mut tasks = Vec::new();
    for i in 0..8 {
        let store = store.clone();
        tasks.push(tokio::spawn(async move {
            for round in 0..4 {
                let id = format!("t{i}-{round}");
                let mut t = thread(&id, 1000 + i as i64 * 10 + round, false);
                t["history"] = json!([{
                    "role": "user",
                    "content": format!("run {} PASSWORD=\"secret-{i}-{round}\"", "x".repeat(120)),
                }]);
                store.upsert(t, 100)?;
                store.save().await?;
            }
            Ok::<(), String>(())
        }));
    }
    for task in tasks {
        task.await.unwrap().unwrap();
    }
    // 收尾再写一次，保证最终快照包含全部并发 upsert。
    store.save().await.unwrap();
    assert!(!store.has_tmp_files(), "并发落盘不应残留 .tmp");
    let raw = std::fs::read_to_string(store.path()).unwrap();
    assert!(!raw.contains("secret-"), "口令不能落盘");
    let doc: Value = serde_json::from_str(&raw).expect("并发 rename 后磁盘 JSON 必须完整可解析");
    let threads = doc["threads"].as_array().unwrap();
    assert_eq!(threads.len(), 32, "8×4 条会话必须完整落盘");
    for i in 0..8 {
        for round in 0..4 {
            let id = format!("t{i}-{round}");
            assert!(
                threads.iter().any(|t| t["id"] == json!(id)),
                "缺少会话 {id}"
            );
        }
    }
    std::fs::remove_dir_all(dir).ok();
}

/// 脱敏缓存命中后不会把旧内容写回：更新过的会话必须重新脱敏并落盘新值。
#[tokio::test]
async fn save_reuses_redaction_cache_without_stale_values() {
    let dir = temp_dir("cache");
    let store = AiThreads::load(dir.clone());
    let mut a = thread("a", 1, false);
    a["history"] = json!([{ "role": "user", "content": "PASSWORD=\"first-secret\"" }]);
    store.upsert(a, 100).unwrap();
    store.upsert(thread("b", 2, false), 100).unwrap();
    store.save().await.unwrap();

    let mut a2 = thread("a", 3, false);
    a2["history"] = json!([{ "role": "user", "content": "PASSWORD=\"second-secret\"" }]);
    store.upsert(a2, 100).unwrap();
    store.save().await.unwrap();

    let raw = std::fs::read_to_string(store.path()).unwrap();
    assert!(!raw.contains("first-secret"));
    assert!(!raw.contains("second-secret"));
    let doc: Value = serde_json::from_str(&raw).unwrap();
    let threads = doc["threads"].as_array().unwrap();
    assert_eq!(threads.len(), 2);
    let a_doc = threads.iter().find(|t| t["id"] == json!("a")).unwrap();
    assert_eq!(a_doc["updatedAt"], json!(3), "更新后的会话必须落盘新版本");
    assert!(
        a_doc["history"][0]["content"]
            .as_str()
            .unwrap()
            .contains(MASK),
        "新内容已脱敏"
    );
    std::fs::remove_dir_all(dir).ok();
}

#[test]
fn upsert_replaces_by_id_and_persists_atomically() {
    let dir = temp_dir("upsert");
    let store = AiThreads::load(dir.clone());
    store.upsert(thread("a", 1, false), 100).unwrap();
    let mut next = thread("a", 2, false);
    next["title"] = json!("改名");
    store.upsert(next, 100).unwrap();
    assert_eq!(store.len(), 1);
    assert_eq!(store.list()[0]["title"], json!("改名"));
    let reloaded = AiThreads::load(dir.clone());
    assert_eq!(reloaded.list()[0]["title"], json!("改名"));
    std::fs::remove_dir_all(dir).ok();
}

#[test]
fn upsert_reports_evicted_ids() {
    let dir = temp_dir("evict");
    let store = AiThreads::load(dir.clone());
    for i in 0..20 {
        store
            .upsert(thread(&format!("t{i}"), 1000 + i as i64, false), 20)
            .unwrap();
    }
    let evicted = store.upsert(thread("t20", 9999, false), 20).unwrap();
    assert_eq!(evicted, vec!["t0".to_string()]);
    assert_eq!(store.len(), 20);
    std::fs::remove_dir_all(dir).ok();
}

#[test]
fn remove_and_clear_modes() {
    let dir = temp_dir("clear");
    let store = AiThreads::load(dir.clone());
    let mut pinned = thread("pin", 1, true);
    pinned["history"] = json!([{ "role": "user", "content": "keep" }]);
    let mut with_history = thread("hist", 2, false);
    with_history["history"] = json!([{ "role": "user", "content": "hi" }]);
    let empty = thread("empty", 3, false);
    store.upsert(pinned, 100).unwrap();
    store.upsert(with_history, 100).unwrap();
    store.upsert(empty, 100).unwrap();

    assert_eq!(
        store.clear("empty", Some("empty")).unwrap(),
        0,
        "活动会话不清理"
    );
    assert_eq!(store.clear("empty", Some("pin")).unwrap(), 1);
    assert_eq!(store.len(), 2);
    assert_eq!(store.clear("unpinned", Some("pin")).unwrap(), 1);
    assert_eq!(store.list().len(), 1);
    assert_eq!(store.remove(&["pin".to_string()]).unwrap(), 1);
    assert!(store.is_empty());
    std::fs::remove_dir_all(dir).ok();
}

/// 任务 1：先发起的异步 `save` 被阻塞在获取 `write_lock` 之前，期间新状态完成同步落盘，
/// 放行后旧任务拿到 `write_lock` 再取最新快照，绝不会用旧状态覆盖新状态。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn concurrent_save_never_overwrites_newer_state_with_stale_snapshot() {
    use std::sync::mpsc;

    let dir = temp_dir("ordered-before-lock");
    let store = Arc::new(AiThreads::load(dir.clone()));
    let mut v1 = thread("t1", 10, false);
    v1["title"] = json!("v1");
    store.upsert(v1, 100).unwrap();

    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let release_rx = Arc::new(Mutex::new(release_rx));
    let armed = Arc::new(AtomicBool::new(true));
    store.set_before_write_lock_hook_for_test(Some(Arc::new(move || {
        if armed.swap(false, Ordering::SeqCst) {
            entered_tx.send(()).unwrap();
            release_rx.lock().unwrap().recv().unwrap();
        }
    })));

    // 1. V1 时先发起异步落盘 Task A，在拿 write_lock 前确定性停住
    let store_a = store.clone();
    let task_a = tokio::spawn(async move { store_a.save().await });
    entered_rx
        .recv()
        .expect("Task A 应确定性停在 write_lock 之前");

    // 2. 更新到 V2 并同步写盘完成
    let mut v2 = thread("t1", 20, false);
    v2["title"] = json!("v2");
    store.upsert(v2, 100).unwrap();
    store.upsert(thread("t2", 21, false), 100).unwrap();
    store.save_blocking().unwrap();

    // 3. 放行先发起的 Task A，验证最终磁盘仍为 V2（2 条会话，t1=v2）
    release_tx.send(()).unwrap();
    task_a.await.unwrap().unwrap();

    let reloaded = AiThreads::load(dir.clone());
    assert_eq!(reloaded.len(), 2, "旧保存不得覆盖新增的 t2");
    let t1 = reloaded
        .list()
        .into_iter()
        .find(|t| t["id"] == json!("t1"))
        .unwrap();
    assert_eq!(t1["title"], json!("v2"), "旧保存不得把 t1 回退为 v1");
    std::fs::remove_dir_all(dir).ok();
}

/// 任务 1：在途写盘持有 `write_lock` 写 V1 期间内存推进到 V2 并发起第二次保存，
/// 两次落盘严格串行，最终磁盘文件恒为 V2。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn concurrent_in_flight_disk_write_serializes_before_newer_save() {
    use std::sync::mpsc;

    let dir = temp_dir("ordered-in-lock");
    let store = Arc::new(AiThreads::load(dir.clone()));
    let mut v1 = thread("t1", 10, false);
    v1["title"] = json!("v1");
    store.upsert(v1, 100).unwrap();

    let (in_write_tx, in_write_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let release_rx = Arc::new(Mutex::new(release_rx));
    let armed = Arc::new(AtomicBool::new(true));
    store.set_before_disk_write_hook_for_test(Some(Arc::new(move || {
        if armed.swap(false, Ordering::SeqCst) {
            in_write_tx.send(()).unwrap();
            release_rx.lock().unwrap().recv().unwrap();
        }
    })));

    let store_a = store.clone();
    let task_a = tokio::spawn(async move { store_a.save().await });
    in_write_rx
        .recv()
        .expect("Task A 应确定性持 write_lock 停在写盘前");

    let mut v2 = thread("t1", 30, false);
    v2["title"] = json!("v2");
    let (b_entered_tx, b_entered_rx) = mpsc::channel();
    let store_b = store.clone();
    let task_b = tokio::task::spawn_blocking(move || {
        b_entered_tx.send(()).unwrap();
        store_b.upsert(v2, 100)
    });
    b_entered_rx
        .recv()
        .expect("Task B 应在放行 Task A 前已到达 write_lock 争抢点");

    release_tx.send(()).unwrap();
    task_a.await.unwrap().unwrap();
    task_b.await.unwrap().unwrap();

    let reloaded = AiThreads::load(dir.clone());
    assert_eq!(reloaded.len(), 1);
    assert_eq!(reloaded.list()[0]["title"], json!("v2"));
    std::fs::remove_dir_all(dir).ok();
}

/// 任务 2：磁盘 `ai-threads.json` 损坏时启动进入保护态，调用 `flush_now()` / 自动刷盘 / 显式写操作
/// 均不得用空列表覆盖原损坏文件；仅在显式备份为 `*.corrupt.*.bak` 解锁后才允许写入。
#[tokio::test]
async fn corrupt_ai_threads_file_is_protected_from_flush_and_writes_until_backed_up() {
    let dir = temp_dir("corrupt-protect");
    let file = dir.join(FILE_NAME);
    let raw_corrupt = b"{ \"threads\": [ corrupt json !";
    std::fs::write(&file, raw_corrupt).unwrap();

    let store = AiThreads::load(dir.clone());
    assert!(store.is_degraded(), "损坏文件必须进入保护态");
    assert!(store.load_error().is_some());

    assert!(store.save().await.is_err());
    assert!(store.save_blocking().is_err());
    assert!(store.upsert(thread("t1", 1, false), 100).is_err());
    assert!(store.remove(&["t1".into()]).is_err());
    assert!(store.clear("all", None).is_err());
    assert!(store.is_empty(), "保护态拒绝写入后内存列表不得被修改");

    assert_eq!(
        std::fs::read(&file).unwrap(),
        raw_corrupt,
        "原损坏文件字节必须原封不动，不得被空会话列表覆盖"
    );

    let bak = store
        .backup_corrupt_and_unlock()
        .expect("备份恢复应成功")
        .expect("应返回备份路径");
    let bak_name = bak.file_name().unwrap().to_string_lossy().to_string();
    assert!(
        bak_name.starts_with("ai-threads.json.corrupt.") && bak_name.ends_with(".bak"),
        "备份文件名应符合 *.corrupt.<ts>.bak 约定: {bak_name}"
    );
    assert_eq!(std::fs::read(&bak).unwrap(), raw_corrupt);
    assert!(!store.is_degraded());

    store.upsert(thread("t-ok", 2, false), 100).unwrap();
    store.save_blocking().unwrap();
    let reloaded = AiThreads::load(dir.clone());
    assert!(!reloaded.is_degraded());
    assert_eq!(reloaded.len(), 1);
    assert_eq!(reloaded.list()[0]["id"], json!("t-ok"));
    std::fs::remove_dir_all(dir).ok();

    // 缺少 threads 数组的对象同样视为格式损坏，不得被 flush_now 覆写
    let dir2 = temp_dir("corrupt-shape");
    let file2 = dir2.join(FILE_NAME);
    std::fs::write(&file2, b"{\"version\":1}").unwrap();
    let store2 = AiThreads::load(dir2.clone());
    assert!(store2.is_degraded());
    assert!(
        store2.save_blocking().is_err(),
        "保护态下 save_blocking 必须拒绝覆写"
    );
    assert_eq!(std::fs::read(&file2).unwrap(), b"{\"version\":1}");
    std::fs::remove_dir_all(dir2).ok();
}
