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
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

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
            dirty: AtomicBool::new(false),
        }
    }

    pub fn path(&self) -> PathBuf {
        self.dir.join(FILE_NAME)
    }

    /// 只在测试里用（断言原子写不留残片），生产路径不需要这个探针。
    #[cfg(test)]
    fn tmp_path(&self) -> PathBuf {
        self.dir.join(format!("{}.tmp", FILE_NAME))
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
        list.retain(|t| {
            let id = t["id"].as_str().unwrap_or("");
            !ids.iter().any(|x| x == id)
        });
        let removed = before - list.len();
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
        drop(list);
        if removed > 0 {
            self.mark_dirty();
        }
        removed
    }

    pub fn mark_dirty(&self) {
        self.dirty.store(true, Ordering::SeqCst);
    }

    /// 落盘：整表脱敏 → 原子写。返回写入的会话数。
    pub fn save(&self) -> Result<usize, String> {
        let snapshot = {
            let list = self.threads.lock().unwrap();
            list.clone()
        };
        Self::write_at(&self.dir, &snapshot)?;
        Ok(snapshot.len())
    }

    fn write_at(dir: &Path, threads: &[Value]) -> Result<(), String> {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        let mut clean = threads.to_vec();
        for t in &mut clean {
            redact_value(t);
        }
        let body = serde_json::to_string_pretty(&json!({
            "version": 1,
            "updatedAt": now_ms(),
            "threads": clean,
        }))
        .map_err(|e| e.to_string())?;
        let tmp = dir.join(format!("{}.tmp", FILE_NAME));
        let file = dir.join(FILE_NAME);
        std::fs::write(&tmp, body).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, &file).map_err(|e| e.to_string())
    }

    /// 去抖周期到达时调用：有脏数据才写，写失败重新置脏等下轮。
    pub fn flush_if_dirty(&self) -> bool {
        if !self.dirty.swap(false, Ordering::SeqCst) {
            return false;
        }
        if self.save().is_err() {
            self.dirty.store(true, Ordering::SeqCst);
            return false;
        }
        true
    }

    /// 退出路径上的兜底刷盘：无论脏位如何都写一次。
    pub fn flush_now(&self) {
        self.dirty.store(false, Ordering::SeqCst);
        self.save().ok();
    }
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

    #[test]
    fn save_is_atomic_redacted_and_reloadable() {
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
        let written = store.save().unwrap();
        assert_eq!(written, 1);
        let raw = std::fs::read_to_string(store.path()).unwrap();
        assert!(!raw.contains("hunter2"), "口令不能落盘: {raw}");
        assert!(!raw.contains("abcdefghijklmnop"), "Bearer token 不能落盘");
        assert!(!raw.contains("AAAAB3Nza"), "PEM 私钥不能落盘");
        assert!(raw.contains(MASK));
        assert!(!store.tmp_path().exists(), "原子写不应留下 .tmp");

        let reload = AiThreads::load(dir.clone());
        assert_eq!(reload.len(), 1);
        assert_eq!(reload.list()[0]["id"], json!("t1"));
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
