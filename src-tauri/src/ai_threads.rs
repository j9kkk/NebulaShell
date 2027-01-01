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
use std::sync::atomic::{AtomicU64, Ordering};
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

struct AiThreadsInner {
    threads: Mutex<Vec<Value>>,
    /// 未变更会话的已脱敏缓存（id → 脱敏后的会话）：写盘时直接复用，
    /// 避免每轮对 500 条历史全量重复脱敏。锁序固定 write_lock → threads → clean_cache。
    clean_cache: Mutex<HashMap<String, Arc<Value>>>,
    /// 每次内存变更递增（在 clean_cache 锁内更新）：写盘期间若有变更则丢弃本次缓存回填。
    generation: AtomicU64,
    /// 启动加载失败（IO/权限/JSON 损坏）时的保护态错误说明；非 None 时拒绝覆写原文件。
    /// 锁序严格为 write_lock → load_error（叶子锁，持锁内不取其它锁）。
    load_error: Mutex<Option<String>>,
}

impl AiThreadsInner {
    /// 基于候选线程列表构造写盘脱敏快照：除 `invalid_ids`（或 `clear_all`）外，
    /// 其余未变更会话直接复用 `clean_cache` 里的 `Arc<Value>`，避免全量重复脱敏。
    fn build_save_items_for(
        &self,
        candidate: &[Value],
        invalid_ids: &[String],
        clear_all: bool,
    ) -> Vec<SaveItem> {
        let cache = self.clean_cache.lock().unwrap_or_else(|e| e.into_inner());
        candidate
            .iter()
            .map(|t| {
                let id = t["id"].as_str().unwrap_or("");
                let invalidated = clear_all || invalid_ids.iter().any(|x| x == id);
                if !invalidated {
                    if let Some(clean) = cache.get(id) {
                        return SaveItem::Clean(clean.clone());
                    }
                }
                SaveItem::Raw(t.clone())
            })
            .collect()
    }

    fn snapshot_for_save(&self) -> (Vec<SaveItem>, u64) {
        let list = self.threads.lock().unwrap_or_else(|e| e.into_inner());
        let cache = self.clean_cache.lock().unwrap_or_else(|e| e.into_inner());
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
        let mut cache = self.clean_cache.lock().unwrap_or_else(|e| e.into_inner());
        // 变更路径在同一把 cache 锁内推进代号并失效对应 id，这里代号不一致就整体放弃回填。
        if self.generation.load(Ordering::SeqCst) != gen {
            return;
        }
        for (id, value) in fresh {
            cache.insert(id, value);
        }
    }

    fn check_writable(&self) -> Result<(), String> {
        if let Some(reason) = self
            .load_error
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
        {
            return Err(reason.clone());
        }
        Ok(())
    }
}

pub struct AiThreads {
    dir: PathBuf,
    inner: Arc<AiThreadsInner>,
    /// 持久化写串行闸：所有落盘路径（`save` / `save_async` / `save_blocking` / `flush_*`）
    /// 共享同一把写锁，且锁序严格为 `write_lock` → `inner.threads` → `inner.clean_cache`。
    write_lock: Arc<Mutex<()>>,
    #[cfg(test)]
    before_write_lock_hook: Arc<Mutex<Option<Arc<dyn Fn() + Send + Sync>>>>,
    #[cfg(test)]
    before_disk_write_hook: Arc<Mutex<Option<Arc<dyn Fn() + Send + Sync>>>>,
}

impl AiThreads {
    pub fn load(dir: PathBuf) -> AiThreads {
        std::fs::create_dir_all(&dir).ok();
        let file = dir.join(FILE_NAME);
        let (threads, load_err) = match std::fs::read_to_string(&file) {
            Ok(raw) => match serde_json::from_str::<Value>(&raw) {
                // 兼容两种历史格式：`{"threads":[...]}` 与裸数组。
                Ok(Value::Array(items)) => (items, None),
                Ok(Value::Object(map)) => match map.get("threads").and_then(Value::as_array) {
                    Some(items) => (items.clone(), None),
                    None => {
                        let reason = format!(
                            "AI 会话历史文件格式非法（缺少 threads 数组），已进入保护态禁止覆盖原文件：{}",
                            file.display()
                        );
                        eprintln!("[ai_threads] {reason}");
                        (Vec::new(), Some(reason))
                    }
                },
                Ok(_) => {
                    let reason = format!(
                        "AI 会话历史文件顶层格式非法，已进入保护态禁止覆盖原文件：{}",
                        file.display()
                    );
                    eprintln!("[ai_threads] {reason}");
                    (Vec::new(), Some(reason))
                }
                Err(e) => {
                    let reason = format!(
                        "AI 会话历史文件 JSON 解析失败（{e}），已进入保护态禁止覆盖原文件：{}",
                        file.display()
                    );
                    eprintln!("[ai_threads] {reason}");
                    (Vec::new(), Some(reason))
                }
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (Vec::new(), None),
            Err(e) => {
                let reason = format!(
                    "AI 会话历史文件读取失败（{e}），已进入保护态禁止覆盖原文件：{}",
                    file.display()
                );
                eprintln!("[ai_threads] {reason}");
                (Vec::new(), Some(reason))
            }
        };
        AiThreads {
            dir,
            inner: Arc::new(AiThreadsInner {
                threads: Mutex::new(threads),
                clean_cache: Mutex::new(HashMap::new()),
                generation: AtomicU64::new(0),
                load_error: Mutex::new(load_err),
            }),
            write_lock: Arc::new(Mutex::new(())),
            #[cfg(test)]
            before_write_lock_hook: Arc::new(Mutex::new(None)),
            #[cfg(test)]
            before_disk_write_hook: Arc::new(Mutex::new(None)),
        }
    }

    /// 是否处于加载失败（IO/权限/JSON 损坏）导致的只读保护态。
    pub fn is_degraded(&self) -> bool {
        self.inner
            .load_error
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some()
    }

    /// 返回保护态错误说明；正常加载返回 `None`。
    pub fn load_error(&self) -> Option<String> {
        self.inner
            .load_error
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// 显式恢复入口：在 `write_lock` 内先将损坏的 `ai-threads.json` 备份为
    /// `ai-threads.json.corrupt.<ts>.<seq>.bak`，成功后再解除保护态允许写入。
    pub fn backup_corrupt_and_unlock(&self) -> Result<Option<PathBuf>, String> {
        let _write = self.write_lock.lock().unwrap_or_else(|e| e.into_inner());
        let degraded = self
            .inner
            .load_error
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some();
        if !degraded {
            return Ok(None);
        }
        let backup = crate::config::backup_corrupt_file(&self.dir, FILE_NAME)?;
        *self
            .inner
            .load_error
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = None;
        Ok(backup)
    }

    #[cfg(test)]
    pub(crate) fn set_before_write_lock_hook_for_test(
        &self,
        hook: Option<Arc<dyn Fn() + Send + Sync>>,
    ) {
        *self
            .before_write_lock_hook
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = hook;
    }

    #[cfg(test)]
    pub(crate) fn set_before_disk_write_hook_for_test(
        &self,
        hook: Option<Arc<dyn Fn() + Send + Sync>>,
    ) {
        *self
            .before_disk_write_hook
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = hook;
    }

    #[cfg(test)]
    fn fire_hook(slot: &Mutex<Option<Arc<dyn Fn() + Send + Sync>>>) {
        let hook = slot.lock().unwrap_or_else(|e| e.into_inner()).clone();
        if let Some(cb) = hook {
            cb();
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
        self.inner
            .threads
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn len(&self) -> usize {
        self.inner
            .threads
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// 事务式原子提交（锁序 `write_lock` → `inner.threads` → `inner.clean_cache`）：
    /// 1. 持 `write_lock` 校验保护态；
    /// 2. 短锁克隆当前 `threads` 生成候选副本并执行 `mutate`；
    /// 3. 如需持久化，先基于候选副本脱敏并原子写盘；
    /// 4. 仅在写盘成功后才发布候选副本到内存、更新脱敏缓存并清除脏标；
    ///    写盘失败时共享内存丝毫不动，返回 `Err` 给调用方，彻底消除前后端状态分叉。
    fn commit_serialized<T, F>(&self, mutate: F) -> Result<T, String>
    where
        F: FnOnce(&mut Vec<Value>) -> (T, Vec<String>, bool, bool),
    {
        let _write = self.write_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.inner.check_writable()?;
        let mut candidate = self
            .inner
            .threads
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let (result, invalid_ids, clear_all, persist) = mutate(&mut candidate);
        if !persist {
            return Ok(result);
        }
        let items = self
            .inner
            .build_save_items_for(&candidate, &invalid_ids, clear_all);
        let (clean, fresh) = prepare_clean(items);
        #[cfg(test)]
        Self::fire_hook(&self.before_disk_write_hook);
        write_clean(&self.dir, &clean)?;
        {
            let mut list = self.inner.threads.lock().unwrap_or_else(|e| e.into_inner());
            *list = candidate;
            let mut cache = self
                .inner
                .clean_cache
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if clear_all {
                cache.clear();
            } else {
                for id in &invalid_ids {
                    cache.remove(id);
                }
            }
            for (id, value) in fresh {
                cache.insert(id, value);
            }
            self.inner.generation.fetch_add(1, Ordering::SeqCst);
        }
        Ok(result)
    }

    /// 插入或按 id 覆盖一条会话，并按上限淘汰最旧的非置顶会话。
    /// 事务式先落盘再发布内存：处于保护态或写盘失败时返回 `Err` 且不修改内存态；
    /// 落盘成功后返回被淘汰的 id 列表，供前端同步内存态。
    pub fn upsert(&self, thread: Value, max_threads: usize) -> Result<Vec<String>, String> {
        let id = thread["id"].as_str().unwrap_or("").to_string();
        self.commit_serialized(|list| {
            if id.is_empty() {
                return (Vec::new(), Vec::new(), false, false);
            }
            if let Some(slot) = list
                .iter_mut()
                .find(|t| t["id"].as_str().unwrap_or("") == id)
            {
                *slot = thread;
            } else {
                list.push(thread);
            }
            let evicted = enforce_limit(list, max_threads);
            let mut invalid: Vec<String> = Vec::with_capacity(evicted.len() + 1);
            invalid.push(id);
            invalid.extend(evicted.iter().cloned());
            (evicted, invalid, false, true)
        })
    }

    /// 删除指定 id 的会话（事务式先落盘再发布内存）；保护态或写盘失败时拒绝修改并返回 `Err`。
    pub fn remove(&self, ids: &[String]) -> Result<usize, String> {
        self.commit_serialized(|list| {
            if ids.is_empty() {
                return (0, Vec::new(), false, false);
            }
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
            (removed, removed_ids, false, removed > 0)
        })
    }

    /// `mode`：`all` 清空全部 / `unpinned` 清空非置顶 / `empty` 清空无历史的会话。
    /// `keep` 指定永不清理的会话 id（通常是当前活动会话）；事务式先落盘再发布内存。
    pub fn clear(&self, mode: &str, keep: Option<&str>) -> Result<usize, String> {
        self.commit_serialized(|list| {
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
            (removed, Vec::new(), removed > 0, removed > 0)
        })
    }

    /// 串行落盘核心：先取 `write_lock` 再校验保护态、取最新快照、脱敏、原子写盘、回填缓存。
    /// 严格锁序 `write_lock` → `inner.threads` → `inner.clean_cache`，杜绝旧快照反超覆盖新快照。
    fn persist_serialized(
        dir: &Path,
        inner: &AiThreadsInner,
        write_lock: &Mutex<()>,
        #[cfg(test)] before_disk_write_hook: &Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
    ) -> Result<usize, String> {
        let _write = write_lock.lock().unwrap_or_else(|e| e.into_inner());
        inner.check_writable()?;
        let (items, gen) = inner.snapshot_for_save();
        let count = items.len();
        let (clean, fresh) = prepare_clean(items);
        #[cfg(test)]
        Self::fire_hook(before_disk_write_hook);
        write_clean(dir, &clean)?;
        inner.remember_fresh(gen, fresh);
        Ok(count)
    }

    /// 异步落盘：在阻塞线程池内先取 `write_lock` 再取最新快照并原子写盘，
    /// 不占用 tokio worker 且杜绝旧快照反超覆盖新快照。返回写入的会话数。
    pub async fn save(&self) -> Result<usize, String> {
        let dir = self.dir.clone();
        let inner = self.inner.clone();
        let write_lock = self.write_lock.clone();
        #[cfg(test)]
        let before_lock_hook = self.before_write_lock_hook.clone();
        #[cfg(test)]
        let before_write_hook = self.before_disk_write_hook.clone();
        tokio::task::spawn_blocking(move || -> Result<usize, String> {
            #[cfg(test)]
            Self::fire_hook(&before_lock_hook);
            Self::persist_serialized(
                &dir,
                &inner,
                &write_lock,
                #[cfg(test)]
                &before_write_hook,
            )
        })
        .await
        .map_err(|e| format!("保存会话历史失败: {e}"))?
    }

    /// 同步落盘：同步单测与保护态验证使用，先拿 `write_lock` 再取最新快照原子写盘。
    pub fn save_blocking(&self) -> Result<usize, String> {
        Self::persist_serialized(
            &self.dir,
            &self.inner,
            &self.write_lock,
            #[cfg(test)]
            &self.before_disk_write_hook,
        )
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

#[cfg(test)]
#[path = "ai_threads_test.rs"]
mod tests;
