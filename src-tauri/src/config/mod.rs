// 配置存储:与 Electron 版 nebulashell-config.json 同构;敏感字段经 AES-256-GCM 加密,
// keyring 不可用时回退 base64 'plain:' 前缀(与 Electron 版 fallback 行为一致)。
//
// 原单文件 config.rs 已按职责拆为 config/ 目录:
// - mod.rs          Store 定义、默认值、加载/存档/异步快照原子落盘、备份清理与公共导出;
// - crypto.rs       本机 AES 与导出 scrypt / 内置密钥加解密(Store::enc / Store::dec);
// - history.rs      命令历史清洗与 CRUD;
// - bookmarks.rs    SFTP 书签 CRUD;
// - hosts.rs        主机 CRUD、批量操作、字段归一化、跳板链环检测与 merge;
// - export.rs       主机导出(全量/子集导出,内置密钥或口令凭据块);
// - import.rs       导出文件解析、导入预览 diff 辅助与导入/预检入口;
// - import_apply.rs 导入落盘执行体(单份导入事务:备份→写盘→换内存);
// - import_match.rs 导入匹配索引 MatchIndex;
// - settings.rs     设置、云账号、终端主题、快捷键清洗与钳制校验;
// - tests.rs        原尾部内联单元测试。
mod bookmarks;
mod crypto;
mod export;
mod history;
mod hosts;
mod import;
mod import_apply;
mod import_match;
mod settings;
#[cfg(test)]
mod tests;

pub use crypto::encrypt_with_passphrase;
pub use history::{clean_command, clean_history, HISTORY_PER_HOST_CAP, HISTORY_TOTAL_CAP};

use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Mutex;

pub struct Store {
    pub dir: PathBuf,
    pub data: Mutex<Value>,
    pub use_keyring: bool,
    /// 是否有未落盘的变更(由后台去抖任务消费)
    dirty: std::sync::atomic::AtomicBool,
}

/// 进程内单调递增序号：与 pid、纳秒时间戳一起拼进临时文件名，保证并发落盘
/// 各自持有唯一 `.tmp`，不会互相覆盖或在 rename 时抢同一个源文件。
static TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// 原子写：写入唯一临时文件后 rename 覆盖目标；失败时清理临时文件。
pub(crate) fn write_body_atomic(
    dir: &std::path::Path,
    file_name: &str,
    body: &str,
) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let seq = TMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = dir.join(format!(
        "{}.{}.{}.{}.tmp",
        file_name,
        std::process::id(),
        seq,
        nanos
    ));
    let file = dir.join(file_name);
    std::fs::write(&tmp, body).map_err(|e| e.to_string())?;
    match std::fs::rename(&tmp, &file) {
        Ok(()) => Ok(()),
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            Err(e.to_string())
        }
    }
}

fn defaults() -> Value {
    json!({
        "version": 1,
        "hosts": [],
        "snippets": [],
        "forwards": [],
        "bookmarks": [],
        "history": [],
        "settings": {
            // requestTimeoutSec:AI 请求空闲超时(秒);陈旧配置缺该键时由读取端补默认值
            // defaultExecMode:新建 AI 会话的默认执行档位 manual|auto|full,缺省 auto
            "ai": { "provider": "custom", "protocol": "openai", "baseUrl": "", "model": "", "models": [], "apiKey": "", "requestTimeoutSec": 180, "maxThreads": 100, "defaultExecMode": "auto" },
            "terminal": { "fontSize": 12, "theme": "nebula", "scrollback": 2000, "inlineSuggest": true, "palette": "follow", "fontFamily": "", "customThemes": [] },
            // 会话录制:自动录制默认关;dir 空 = 主目录下 NebulaShell-logs;
            // format: cast(Asciicast 录像,默认,可在回放器里暂停/倍速/跳转) |
            //         text(纯文本,可读可搜) | raw(原始终端流,保留颜色);时间戳仅对 text 生效;
            // includeScreen:手动开始录制时先写入屏幕上已有的内容。
            // 键名沿用 sessionLog:改键会作废已有用户的配置,不是本次重构的目标。
            "sessionLog": { "auto": false, "dir": "", "format": "cast", "timestamps": true, "includeScreen": true },
            // 文件「双击打开」临时副本的缓存根目录;空 = 默认(系统临时目录/NebulaShell-open)
            "openTempDir": "",
            // 自定义键位:动作名 → 键位 spec 数组;空对象 = 全部走内置默认。
            // 只存"覆盖项",设置页保存时整块替换。
            "keybindings": {},
            // 界面偏好:与主机数据无关的视图状态,单放一处避免污染 host 字段。
            // favoriteHostIds 存 id 而非写进 host —— 写进 host 要同步新建 shape /
            // merge_host 白名单 / 导出字段表 / 导入合并四处,漏任一处都是静默丢字段。
            "ui": { "favoriteHostIds": [], "collapsedGroups": [], "customGroups": [], "groupOrder": [], "hostDensity": "comfortable" },
            "clouds": {
                "tencent": { "key": "", "secret": "", "endpoint": "" },
                "aliyun": { "key": "", "secret": "", "endpoint": "" }
            }
        },
        "knownHosts": {}
    })
}

/// AI 新建会话的默认执行模式:只接受 manual|auto|full,缺键/未知值一律回落 auto。
fn normalize_exec_mode(value: Option<&Value>) -> &'static str {
    match value.and_then(Value::as_str) {
        Some("manual") => "manual",
        Some("full") => "full",
        _ => "auto",
    }
}

/// 协议默认端口与默认用户名:ssh / rdp / vnc 三套口径统一从这里取。
fn protocol_defaults(protocol: &str) -> (i64, &'static str) {
    match protocol {
        "rdp" => (3389, "Administrator"),
        "vnc" => (5900, "macos"),
        _ => (22, "root"),
    }
}

fn validate_jump_graph(hosts: &[Value]) -> Result<(), String> {
    use std::collections::{HashMap, HashSet};
    let mut graph = HashMap::new();
    for host in hosts {
        let id = host["id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or("主机 ID 无效")?;
        if graph.insert(id, host).is_some() {
            return Err(format!("主机 ID 重复: {}", id));
        }
    }
    fn visit<'a>(
        id: &'a str,
        graph: &HashMap<&'a str, &'a Value>,
        active: &mut HashSet<&'a str>,
        done: &mut HashSet<&'a str>,
    ) -> Result<(), String> {
        if done.contains(id) {
            return Ok(());
        }
        if !active.insert(id) {
            return Err("跳板机链包含循环".into());
        }
        let host = graph
            .get(id)
            .ok_or_else(|| format!("跳板机不存在: {}", id))?;
        if !host["jumpIds"].is_null() {
            for jump in host["jumpIds"].as_array().ok_or("跳板机列表格式不正确")? {
                let jump = jump
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .ok_or("跳板机 ID 无效")?;
                visit(jump, graph, active, done)?;
            }
        }
        active.remove(id);
        done.insert(id);
        Ok(())
    }
    let mut active = HashSet::new();
    let mut done = HashSet::new();
    for id in graph.keys() {
        visit(id, &graph, &mut active, &mut done)?;
    }
    Ok(())
}

impl Store {
    pub fn load(dir: PathBuf) -> Store {
        std::fs::create_dir_all(&dir).ok();
        let file = dir.join("nebulashell-config.json");
        let mut data = std::fs::read_to_string(&file)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .unwrap_or_else(defaults);
        // 归一化默认值(镜像 JS _load)
        if data["settings"].is_null() {
            data["settings"] = defaults()["settings"].clone();
        }
        if data["settings"]["ai"].is_null() {
            data["settings"]["ai"] = defaults()["settings"]["ai"].clone();
        }
        // 老配置里没有 models 字段(2026-10-01 引入):补空数组。
        // 旧的 temperature 字段一并清掉 —— 设置项已移除,留着只会让导出文件
        // 带一个界面上再也改不了的死字段。
        if data["settings"]["ai"]["models"].is_null() {
            data["settings"]["ai"]["models"] = json!([]);
        }
        // 会话历史上限(2026-12,P1):老配置补默认 100,越界值夹到 20..=500。
        // 写入端也钳一次,配置被手改成 5 时前后端仍按 20 走。
        let raw_max = data["settings"]["ai"]["maxThreads"].as_i64();
        let clamped = crate::ai_threads::clamp_max_threads(raw_max);
        data["settings"]["ai"]["maxThreads"] = json!(clamped);
        // AI 默认执行模式(2026-12-16):老配置缺键/手改成未知值一律归一为 auto,
        // 显式写回以便导出/整份读回不丢字段,读端 get_settings 同口径兜底。
        let exec_mode = normalize_exec_mode(data["settings"]["ai"].get("defaultExecMode"));
        data["settings"]["ai"]["defaultExecMode"] = json!(exec_mode);
        if let Some(obj) = data["settings"]["ai"].as_object_mut() {
            obj.remove("temperature");
        }
        if data["settings"]["terminal"].is_null() {
            data["settings"]["terminal"] = defaults()["settings"]["terminal"].clone();
        }
        // 终端主题系统(2026-12-14):老配置只有 fontSize/theme/scrollback/inlineSuggest。
        // 缺 palette 时按 follow 补(跟随应用外观),fontFamily 空 = 系统默认等宽,
        // customThemes 空数组。显式补键而不是靠读取端兜底:导出/合并/整份读回时才不丢字段。
        if let Some(t) = data["settings"]["terminal"].as_object_mut() {
            for (key, fallback) in [
                ("palette", json!("follow")),
                ("fontFamily", json!("")),
                ("customThemes", json!([])),
            ] {
                if t.get(key).is_none() {
                    t.insert(key.to_string(), fallback);
                }
            }
        }
        // 双击打开临时目录(2026-10-08):老配置补默认空值 = 用系统临时目录
        if data["settings"]["openTempDir"].is_null() {
            data["settings"]["openTempDir"] = json!("");
        }
        // 会话录制(2026-10-11,2026-12-13 合流为「会话录制」):老配置补默认值 ——
        // 不自动记录、默认目录、cast 录像(回放器可直接播放)、带时间戳、
        // 手动开始时写入屏幕已有内容。缺 format 键的旧对象按 cast 解释(见
        // commands.rs 的 settings_log_format 与设置页 fillLogSettings 同口径)。
        if data["settings"]["sessionLog"].is_null() || !data["settings"]["sessionLog"].is_object() {
            data["settings"]["sessionLog"] = defaults()["settings"]["sessionLog"].clone();
        }
        for p in ["tencent", "aliyun"] {
            if data["settings"]["clouds"][p].is_null() {
                data["settings"]["clouds"][p] = defaults()["settings"]["clouds"][p].clone();
            }
        }
        // 云账号多密钥(2026-09-28):settings.cloudAccounts = [{id,label,vendor,keyId,secretEnc,endpoint}]
        // 从旧的单密钥结构(settings.clouds.{tencent,aliyun})一次性迁移。
        // 旧 secretEnc 已是加密串,直接搬移即可,无需解密再加密。
        // 迁移标志:防止"用户删光所有账号"后,下次启动又从残留旧字段里复活。
        if data["settings"]["cloudAccountsMigrated"].is_null()
            && (data["settings"]["cloudAccounts"].is_null()
                || data["settings"]["cloudAccounts"]
                    .as_array()
                    .map(|a| a.is_empty())
                    .unwrap_or(false))
        {
            let mut migrated: Vec<Value> = Vec::new();
            for (vendor, label) in [("tencent", "腾讯云账号"), ("aliyun", "阿里云账号")] {
                let old = &data["settings"]["clouds"][vendor];
                let key = old["key"].as_str().unwrap_or("");
                let secret_enc = old["secretEnc"].as_str().unwrap_or("");
                if !key.is_empty() && !secret_enc.is_empty() {
                    migrated.push(json!({
                        "id": uuid::Uuid::new_v4().to_string(),
                        "label": label,
                        "vendor": vendor,
                        "keyId": key,
                        "secretEnc": secret_enc,
                        "endpoint": old["endpoint"].as_str().unwrap_or(""),
                    }));
                }
            }
            data["settings"]["cloudAccounts"] = json!(migrated);
            data["settings"]["cloudAccountsMigrated"] = json!(true);
        }
        for k in ["hosts", "snippets", "forwards", "bookmarks", "history"] {
            if data[k].is_null() {
                data[k] = json!([]);
            }
        }
        if data["knownHosts"].is_null() {
            data["knownHosts"] = json!({});
        }
        // 旧版命令历史把按键原样入库(bracketed paste 标记、方向键、Ctrl+C 拼接、
        // 甚至密码提示下的输入),每次加载都清洗一遍;有改动则置脏,由去抖任务落盘。
        let history_changed = match data["history"].as_array_mut() {
            Some(history) => clean_history(history),
            None => {
                data["history"] = json!([]);
                true
            }
        };
        Store {
            dir,
            data: Mutex::new(data),
            use_keyring: true,
            dirty: std::sync::atomic::AtomicBool::new(history_changed),
        }
    }

    /// 测试用:禁用 keyring,凭据走 base64 回退
    pub fn load_plain(dir: PathBuf) -> Store {
        let mut s = Store::load(dir);
        s.use_keyring = false;
        s
    }

    /// 短锁取一份快照，写盘在调用线程完成（同步变更接口与退出路径使用）。
    /// 写盘失败不影响内存态；需要异步落盘的后台路径走 `save_async`。
    pub fn save(&self) -> Result<(), String> {
        let snapshot = self.snapshot();
        Self::write_data_at(&self.dir, &snapshot)
    }

    /// 短锁取快照，供异步落盘（`save_async` / `flush_if_dirty_async`）使用。
    fn snapshot(&self) -> Value {
        self.data.lock().unwrap().clone()
    }

    /// 异步落盘：短锁取快照 → 序列化与原子写在阻塞线程池执行，不占用 tokio worker。
    pub async fn save_async(&self) -> Result<(), String> {
        let snapshot = self.snapshot();
        let dir = self.dir.clone();
        tokio::task::spawn_blocking(move || Self::write_data_at(&dir, &snapshot))
            .await
            .map_err(|e| format!("保存配置失败: {e}"))?
    }

    /// 把给定快照写到磁盘(先写唯一 tmp 再 rename,避免半写与并发 rename 竞态)。
    /// 与 `save()` 分离,是为了让「先写盘成功、再换内存」的路径复用同一份序列化逻辑(F-05)。
    fn write_data_at(dir: &std::path::Path, data: &Value) -> Result<(), String> {
        let body = serde_json::to_string_pretty(data).map_err(|e| e.to_string())?;
        write_body_atomic(dir, "nebulashell-config.json", &body)
    }

    /// backup/ 里最多留多少份导入前快照。导入是低频动作,20 份足够回滚,
    /// 单份几十 KB 也就几 MB;再往前翻基本都是没人会看的旧备份。
    pub const BACKUP_KEEP: usize = 20;

    /// 清理 backup/ 里的旧快照,只保留最近 `keep` 份,返回删掉的份数。
    ///
    /// 只碰自己写的那种文件名(`nebulashell-backup-<时间戳>.json`),目录里
    /// 用户自己放的文件一律不动;清理失败也算成功——备份本身已落盘,
    /// 删旧备份不该让整次导入失败。
    pub(crate) fn prune_backups(&self, keep: usize) -> usize {
        let dir = self.dir.join("backup");
        let Ok(entries) = std::fs::read_dir(&dir) else {
            return 0;
        };
        let mut files: Vec<(String, PathBuf)> = entries
            .filter_map(|e| e.ok())
            .filter(|e| e.file_type().map(|t| t.is_file()).unwrap_or(false))
            .filter_map(|e| {
                let name = e.file_name().to_string_lossy().to_string();
                let ours = name.starts_with("nebulashell-backup-") && name.ends_with(".json");
                ours.then(|| (name, e.path()))
            })
            .collect();
        if files.len() <= keep {
            return 0;
        }
        // 文件名里就是 %Y%m%d-%H%M%S,字典序即时间序,不用再 stat 一次。
        files.sort_by(|a, b| a.0.cmp(&b.0));
        let stale = files.len() - keep;
        files
            .into_iter()
            .take(stale)
            .filter(|(_, path)| std::fs::remove_file(path).is_ok())
            .count()
    }

    /// 标记配置已变更,交由后台去抖任务延迟落盘。
    ///
    /// 用于高频小写入(典型是命令历史:每敲一条命令都要更新)。旧实现每写一条
    /// 都 `to_string_pretty` 整份配置 + 临时文件 + rename,含加密凭据在内全量重写。
    /// 真正的持久化由 `flush_if_dirty` 在去抖周期到达时执行。
    pub fn mark_dirty(&self) {
        self.dirty.store(true, std::sync::atomic::Ordering::SeqCst);
    }

    /// 若有未落盘的变更则立即写入;返回是否真的写了。(同步路径：退出事件/显式破坏性动作)
    pub fn flush_if_dirty(&self) -> bool {
        if !self.dirty.swap(false, std::sync::atomic::Ordering::SeqCst) {
            return false;
        }
        if self.save().is_err() {
            // 写失败则重新置脏,下个周期重试(避免静默丢数据)
            self.dirty.store(true, std::sync::atomic::Ordering::SeqCst);
            return false;
        }
        true
    }

    /// 后台去抖任务的异步版本：脏位有值才快照并把写盘下放阻塞线程池。
    pub async fn flush_if_dirty_async(&self) -> bool {
        if !self.dirty.swap(false, std::sync::atomic::Ordering::SeqCst) {
            return false;
        }
        if self.save_async().await.is_err() {
            self.dirty.store(true, std::sync::atomic::Ordering::SeqCst);
            return false;
        }
        true
    }

    /// 无论是否标记为脏都落盘一次(退出时调用,确保不丢数据)。
    pub fn flush_now(&self) {
        self.dirty.store(false, std::sync::atomic::Ordering::SeqCst);
        self.save().ok();
    }

    pub fn list_fingerprints_for_test(&self) -> Vec<Value> {
        let data = self.data.lock().unwrap();
        data["knownHosts"]
            .as_object()
            .map(|m| m.iter().map(|(k, v)| json!({ "id": k, "fp": v })).collect())
            .unwrap_or_default()
    }
}
