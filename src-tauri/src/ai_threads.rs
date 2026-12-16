//! AI 会话历史的独立持久化（`ai-threads.json`）。
//!
//! 与 `store.rs`（主配置）分开落盘：会话历史增长速度与主配置完全不同量级，
//! 混在一起会让「敲一条命令更新历史」这种高频小写入带着整份会话重写一遍。
//!
//! 三条硬约束：
//! 1. **原子写**：先写 `ai-threads.json.tmp` 再 rename，避免半写文件被下次启动吞掉；
//! 2. **落盘前脱敏**：所有字符串字段过一遍 `ai_exec_guard::redact::redact`，
//!    绝不把明文私钥 / 令牌 / 口令写进磁盘；
//! 3. **上限可配**：`settings.ai.maxThreads`（默认 100，钳制 20..=500），
//!    超限时淘汰最旧的非置顶会话 —— 不看 busy 状态，前端负责把正在生成的会话置顶或延后保存。

use crate::ai_exec_guard::redact;
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
pub const FILE_NAME: &str = "ai-threads.json";
pub const DEFAULT_MAX_THREADS: usize = 100;
pub const MIN_MAX_THREADS: usize = 20;
pub const MAX_MAX_THREADS: usize = 500;

/// 把配置里的 `settings.ai.maxThreads` 钳到合法区间：缺省 100，越界夹到边界。
pub fn clamp_max_threads(raw: Option<i64>) -> usize {
    match raw {
        Some(v) => (v.clamp(MIN_MAX_THREADS as i64, MAX_MAX_THREADS as i64)) as usize,
        None => DEFAULT_MAX_THREADS,
    }
}

/// 从一份主配置快照里读出会话上限。
pub fn max_threads_from_settings(settings: &Value) -> usize {
    clamp_max_threads(settings["ai"]["maxThreads"].as_i64())
}

fn now_ms() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 递归脱敏所有字符串字段；返回替换次数（仅用于日志与测试断言）。
pub fn redact_value(value: &mut Value) -> usize {
    match value {
        Value::String(s) => {
            let (clean, n) = redact(s);
            if n > 0 {
                *s = clean;
            }
            n
        }
        Value::Array(items) => items.iter_mut().map(redact_value).sum(),
        Value::Object(map) => map.values_mut().map(redact_value).sum(),
        _ => 0,
    }
}

pub struct AiThreads {
    dir: PathBuf,
    threads: Mutex<Vec<Value>>,
    /// 未变更会话的已脱敏缓存（id → 脱敏后的会话）：写盘时直接复用，
    /// 避免每轮对 500 条历史全量重复脱敏。锁序固定 threads → clean_cache。
    clean_cache: Mutex<HashMap<String, Arc<Value>>>,
    /// 每次内存变更递增（在 clean_cache 锁内更新）：写盘期间若有变更则丢弃本次缓存回填。
    generation: AtomicU64,
    dirty: AtomicBool,
}

impl AiThreads {
    pub fn load(dir: PathBuf) -> AiThreads {
        std::fs::create_dir_all(&dir).ok();
        let file = dir.join(FILE_NAME);
        let threads = std::fs::read_to_string(&file)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .map(|v| {
                // 兼容两种历史格式：`{"threads":[...]}` 与裸数组。
                match v {
                    Value::Array(items) => items,
                    other => other["threads"].as_array().cloned().unwrap_or_default(),
                }
            })
            .unwrap_or_default();
        AiThreads {
            dir,
            threads: Mutex::new(threads),
            clean_cache: Mutex::new(HashMap::new()),
            generation: AtomicU64::new(0),
            dirty: AtomicBool::new(false),
        }
    }

    pub fn path(&self) -> PathBuf {
        self.dir.join(FILE_NAME)
    }

    /// 只在测试里用（断言原子写不留残片），生产路径不需要这个探针。
    #[cfg(test)]
    fn has_tmp_files(&self) -> bool {
        std::fs::read_dir(&self.dir)
            .map(|entries| {
                entries
                    .flatten()
                    .any(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            })
            .unwrap_or(false)
    }

    pub fn list(&self) -> Vec<Value> {
        self.threads.lock().unwrap().clone()
    }

    pub fn len(&self) -> usize {
        self.threads.lock().unwrap().len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// 插入或按 id 覆盖一条会话，并按上限淘汰最旧的非置顶会话。
    /// 返回被淘汰的 id 列表，供前端同步内存态（否则会出现"磁盘没了但界面还在"）。
    pub fn upsert(&self, thread: Value, max_threads: usize) -> Vec<String> {
        let id = thread["id"].as_str().unwrap_or("").to_string();
        if id.is_empty() {
            return Vec::new();
        }
        let mut list = self.threads.lock().unwrap();
        if let Some(slot) = list
            .iter_mut()
            .find(|t| t["id"].as_str().unwrap_or("") == id)
        {
            *slot = thread;
        } else {
            list.push(thread);
        }
        let evicted = enforce_limit(&mut list, max_threads);
        let mut invalid: Vec<String> = Vec::with_capacity(evicted.len() + 1);
        invalid.push(id);
        invalid.extend(evicted.iter().cloned());
        self.invalidate_locked(&invalid, false);
        drop(list);
        self.mark_dirty();
        evicted
    }

    pub fn remove(&self, ids: &[String]) -> usize {
        if ids.is_empty() {
            return 0;
        }
        let mut list = self.threads.lock().unwrap();
        let before = list.len();
        let mut removed_ids = Vec::new();
        list.retain(|t| {
            let id = t["id"].as_str().unwrap_or("");
            if ids.iter().any(|x| x == id) {
                removed_ids.push(id.to_string());
                false
            } else {
                true
            }
        });
        let removed = before - list.len();
        if removed > 0 {
            self.invalidate_locked(&removed_ids, false);
        }
        drop(list);
        if removed > 0 {
            self.mark_dirty();
        }
        removed
    }

    /// `mode`：`all` 清空全部 / `unpinned` 清空非置顶 / `empty` 清空无历史的会话。
    /// `keep` 指定永不清理的会话 id（通常是当前活动会话）。
    pub fn clear(&self, mode: &str, keep: Option<&str>) -> usize {
        let mut list = self.threads.lock().unwrap();
        let before = list.len();
        list.retain(|t| {
            let id = t["id"].as_str().unwrap_or("");
            if Some(id) == keep {
                return true;
            }
            match mode {
                "all" => false,
                "unpinned" => t["pinned"].as_bool().unwrap_or(false),
                "empty" => {
                    let history = t["history"].as_array().map(|a| a.len()).unwrap_or(0);
                    let entries = t["entries"].as_array().map(|a| a.len()).unwrap_or(0);
                    history > 0 || entries > 0
                }
                _ => true,
            }
        });
        let removed = before - list.len();
        if removed > 0 {
            // 批量清理是低频动作，直接整表失效脱敏缓存，避免漏删。
            self.invalidate_locked(&[], true);
        }
        drop(list);
        if removed > 0 {
            self.mark_dirty();
        }
        removed
    }

    /// 调用方须持有 `threads` 锁：清掉受影响会话的脱敏缓存并推进代号。
    fn invalidate_locked(&self, ids: &[String], clear_all: bool) {
        let mut cache = self.clean_cache.lock().unwrap();
        if clear_all {
            cache.clear();
        } else {
            for id in ids {
                cache.remove(id);
            }
        }
        self.generation.fetch_add(1, Ordering::SeqCst);
    }

    pub fn mark_dirty(&self) {
        self.dirty.store(true, Ordering::SeqCst);
    }

    /// 写盘用快照：命中脱敏缓存的会话直接复用 Arc，只有未命中的才拷原始值待脱敏。
    /// 锁序 threads → clean_cache，与变更路径一致，保证三者（线程列表/缓存/代号）同一时刻一致。
    fn snapshot_for_save(&self) -> (Vec<SaveItem>, u64) {
        let list = self.threads.lock().unwrap();
        let cache = self.clean_cache.lock().unwrap();
        let gen = self.generation.load(Ordering::SeqCst);
        let items = list
            .iter()
            .map(|t| {
                let id = t["id"].as_str().unwrap_or("");
                match cache.get(id) {
                    Some(clean) => SaveItem::Clean(clean.clone()),
                    None => SaveItem::Raw(t.clone()),
                }
            })
            .collect();
        (items, gen)
    }

    fn remember_fresh(&self, gen: u64, fresh: Vec<(String, Arc<Value>)>) {
        if fresh.is_empty() {
            return;
        }
        let mut cache = self.clean_cache.lock().unwrap();
        // 变更路径在同一把 cache 锁内推进代号并失效对应 id，这里代号不一致就整体放弃回填。
        if self.generation.load(Ordering::SeqCst) != gen {
            return;
        }
        for (id, value) in fresh {
            cache.insert(id, value);
        }
    }

    /// 落盘：短锁取快照（未变更会话复用脱敏缓存）→ 序列化与原子写在阻塞线程池执行。
    /// 返回写入的会话数。
    pub async fn save(&self) -> Result<usize, String> {
        let (items, gen) = self.snapshot_for_save();
        let count = items.len();
        let dir = self.dir.clone();
        let fresh = tokio::task::spawn_blocking(move || -> Result<_, String> {
            let (clean, fresh) = prepare_clean(items);
            write_clean(&dir, &clean)?;
            Ok(fresh)
        })
        .await
        .map_err(|e| format!("保存会话历史失败: {e}"))??;
        self.remember_fresh(gen, fresh);
        Ok(count)
    }

    /// 同步落盘：退出路径（`flush_now`）与同步单测使用，复用同一套唯一临时文件原子写。
    pub fn save_blocking(&self) -> Result<usize, String> {
        let (items, gen) = self.snapshot_for_save();
        let count = items.len();
        let (clean, fresh) = prepare_clean(items);
        write_clean(&self.dir, &clean)?;
        self.remember_fresh(gen, fresh);
        Ok(count)
    }

    /// 去抖周期到达时调用：有脏数据才写，写失败重新置脏等下轮。(同步路径：退出事件)
    pub fn flush_if_dirty(&self) -> bool {
        if !self.dirty.swap(false, Ordering::SeqCst) {
            return false;
        }
        if self.save_blocking().is_err() {
            self.dirty.store(true, Ordering::SeqCst);
            return false;
        }
        true
    }

    /// 后台去抖任务的异步版本：写盘下放阻塞线程池，不占用 tokio worker。
    pub async fn flush_if_dirty_async(&self) -> bool {
        if !self.dirty.swap(false, Ordering::SeqCst) {
            return false;
        }
        if self.save().await.is_err() {
            self.dirty.store(true, Ordering::SeqCst);
            return false;
        }
        true
    }

    /// 退出路径上的兜底刷盘：无论脏位如何都写一次（同步收尾）。
    pub fn flush_now(&self) {
        self.dirty.store(false, Ordering::SeqCst);
        self.save_blocking().ok();
    }
}

/// 落盘快照项：命中脱敏缓存直接复用，未命中才拷贝原始会话待脱敏。
enum SaveItem {
    Clean(Arc<Value>),
    Raw(Value),
}

/// 把快照整理为脱敏后的会话列表，并返回本次新脱敏的条目供回填缓存。
fn prepare_clean(items: Vec<SaveItem>) -> (Vec<Arc<Value>>, Vec<(String, Arc<Value>)>) {
    let mut clean = Vec::with_capacity(items.len());
    let mut fresh = Vec::new();
    for item in items {
        match item {
            SaveItem::Clean(value) => clean.push(value),
            SaveItem::Raw(mut thread) => {
                let id = thread["id"].as_str().unwrap_or("").to_string();
                redact_value(&mut thread);
                let arc = Arc::new(thread);
                if !id.is_empty() {
                    fresh.push((id, arc.clone()));
                }
                clean.push(arc);
            }
        }
    }
    (clean, fresh)
}

/// 只按引用序列化，避免为了拼文档再做一次深拷贝。
struct CleanThreads<'a>(&'a [Arc<Value>]);

impl serde::Serialize for CleanThreads<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeSeq;
        let mut seq = serializer.serialize_seq(Some(self.0.len()))?;
        for thread in self.0 {
            seq.serialize_element(&**thread)?;
        }
        seq.end()
    }
}

#[derive(serde::Serialize)]
struct PersistDoc<'a> {
    version: u32,
    #[serde(rename = "updatedAt")]
    updated_at: i64,
    threads: CleanThreads<'a>,
}

fn write_clean(dir: &Path, clean: &[Arc<Value>]) -> Result<(), String> {
    let doc = PersistDoc {
        version: 1,
        updated_at: now_ms(),
        threads: CleanThreads(clean),
    };
    let body = serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?;
    crate::config::write_body_atomic(dir, FILE_NAME, &body)
}

/// 淘汰最旧的非置顶会话直到长度不超过 `max_threads`。
/// 返回被淘汰的 id。全部置顶时不再淘汰（置顶是用户显式意图，宁可超一点）。
fn enforce_limit(list: &mut Vec<Value>, max_threads: usize) -> Vec<String> {
    let max = max_threads.max(MIN_MAX_THREADS);
    if list.len() <= max {
        return Vec::new();
    }
    let mut evicted = Vec::new();
    loop {
        if list.len() <= max {
            break;
        }
        let victim = list
            .iter()
            .enumerate()
            .filter(|(_, t)| !t["pinned"].as_bool().unwrap_or(false))
            .min_by_key(|(_, t)| {
                t["updatedAt"]
                    .as_i64()
                    .or_else(|| t["createdAt"].as_i64())
                    .unwrap_or(0)
            })
            .map(|(i, _)| i);
        let Some(idx) = victim else { break };
        let id = list[idx]["id"].as_str().unwrap_or("").to_string();
        list.remove(idx);
        if !id.is_empty() {
            evicted.push(id);
        }
    }
    evicted
}

/// 会话导出 Markdown 的默认文件名（前端也有一份同口径实现，用于剪贴板/导出提示）。
pub fn export_default_name(title: &str) -> String {
    let clean: String = title
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\n' | '\r' | '\t' => '-',
            _ => c,
        })
        .collect();
    let trimmed = clean.trim().trim_matches('-').trim();
    if trimmed.is_empty() {
        "ai-thread.md".to_string()
    } else {
        format!("{}.md", trimmed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai_exec_guard::MASK;
    use serde_json::json;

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
        store.upsert(t, 100);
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
                    store.upsert(t, 100);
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
        let doc: Value =
            serde_json::from_str(&raw).expect("并发 rename 后磁盘 JSON 必须完整可解析");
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
        store.upsert(a, 100);
        store.upsert(thread("b", 2, false), 100);
        store.save().await.unwrap();

        let mut a2 = thread("a", 3, false);
        a2["history"] = json!([{ "role": "user", "content": "PASSWORD=\"second-secret\"" }]);
        store.upsert(a2, 100);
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
    fn upsert_replaces_by_id_and_marks_dirty() {
        let dir = temp_dir("upsert");
        let store = AiThreads::load(dir.clone());
        store.upsert(thread("a", 1, false), 100);
        let mut next = thread("a", 2, false);
        next["title"] = json!("改名");
        store.upsert(next, 100);
        assert_eq!(store.len(), 1);
        assert_eq!(store.list()[0]["title"], json!("改名"));
        assert!(store.flush_if_dirty());
        assert!(!store.flush_if_dirty(), "脏位清零后不再重复写");
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn upsert_reports_evicted_ids() {
        let dir = temp_dir("evict");
        let store = AiThreads::load(dir.clone());
        for i in 0..20 {
            store.upsert(thread(&format!("t{i}"), 1000 + i as i64, false), 20);
        }
        let evicted = store.upsert(thread("t20", 9999, false), 20);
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
        store.upsert(pinned, 100);
        store.upsert(with_history, 100);
        store.upsert(empty, 100);

        assert_eq!(store.clear("empty", Some("empty")), 0, "活动会话不清理");
        assert_eq!(store.clear("empty", Some("pin")), 1);
        assert_eq!(store.len(), 2);
        assert_eq!(store.clear("unpinned", Some("pin")), 1);
        assert_eq!(store.list().len(), 1);
        assert_eq!(store.remove(&["pin".to_string()]), 1);
        assert!(store.is_empty());
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn export_name_is_filesystem_safe() {
        assert_eq!(
            export_default_name("nginx / 503: 排查"),
            "nginx - 503- 排查.md"
        );
        assert_eq!(export_default_name("   "), "ai-thread.md");
    }
}
