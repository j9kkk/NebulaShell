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
    dirty: AtomicBool,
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
            dirty: AtomicBool::new(false),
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
        self.dirty.store(false, Ordering::SeqCst);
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

    pub fn mark_dirty(&self) {
        self.dirty.store(true, Ordering::SeqCst);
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

    /// 异步落盘别名（与 `Store::save_async` 对齐）。
    pub async fn save_async(&self) -> Result<usize, String> {
        self.save().await
    }

    /// 同步落盘：退出路径（`flush_now`）与同步单测使用，先拿 `write_lock` 再取最新快照原子写盘。
    pub fn save_blocking(&self) -> Result<usize, String> {
        Self::persist_serialized(
            &self.dir,
            &self.inner,
            &self.write_lock,
            #[cfg(test)]
            &self.before_disk_write_hook,
        )
    }

    /// 去抖周期到达时调用：有脏数据才写，写失败重新置脏等下轮。(同步路径：退出事件)
    /// 处于加载失败保护态时禁止自动覆写原文件。
    pub fn flush_if_dirty(&self) -> bool {
        if self.is_degraded() {
            return false;
        }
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
    /// 处于加载失败保护态时禁止自动覆写原文件。
    pub async fn flush_if_dirty_async(&self) -> bool {
        if self.is_degraded() {
            return false;
        }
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
    /// 若历史文件在启动时读取或解析失败，绝不以空列表覆盖磁盘原文件。
    pub fn flush_now(&self) {
        if let Some(reason) = self.load_error() {
            eprintln!("[ai_threads] 退出刷盘已跳过（{reason}）");
            return;
        }
        self.dirty.store(false, Ordering::SeqCst);
        if self.save_blocking().is_err() {
            self.dirty.store(true, Ordering::SeqCst);
        }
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
        // 事务式提交已直接落盘并清除脏位
        assert!(!store.flush_if_dirty(), "事务落盘后脏位应已清零");
        let reloaded = AiThreads::load(dir.clone());
        assert_eq!(reloaded.list()[0]["title"], json!("改名"));
        // 显式置脏仍可由去抖刷盘消费
        store.mark_dirty();
        assert!(store.flush_if_dirty());
        assert!(!store.flush_if_dirty(), "脏位清零后不再重复写");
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

    #[test]
    fn export_name_is_filesystem_safe() {
        assert_eq!(
            export_default_name("nginx / 503: 排查"),
            "nginx - 503- 排查.md"
        );
        assert_eq!(export_default_name("   "), "ai-thread.md");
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

        store.flush_now();
        store.mark_dirty();
        assert!(!store.flush_if_dirty(), "保护态下 flush_if_dirty 不得写盘");
        assert!(
            !store.flush_if_dirty_async().await,
            "保护态下 flush_if_dirty_async 不得写盘"
        );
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
        store2.flush_now();
        assert_eq!(std::fs::read(&file2).unwrap(), b"{\"version\":1}");
        std::fs::remove_dir_all(dir2).ok();
    }
}
