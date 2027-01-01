// 配置存储:与 Electron 版 nebulashell-config.json 同构;敏感字段经本机 AES-256-GCM 加密，
// 加密失败时拒绝降级写入明文/base64，仅保留历史 'plain:' 凭据的只读兼容解密。
//
// 原单文件 config.rs 已按职责拆为 config/ 目录:
// - mod.rs          Store 定义、默认值、加载/存档/异步快照原子落盘、备份清理与公共导出;
// - crypto.rs       本机 AES 与导出 scrypt / 内置密钥加解密(Store::enc / Store::dec);
// - history.rs      命令历史清洗与 CRUD;
// - bookmarks.rs    SFTP 书签 CRUD;
// - domain.rs       转发规则、主机指纹、会话日志/AI/升级/主机策略只读视图与受控写入;
// - hosts.rs        主机 CRUD、批量操作、字段归一化、跳板链环检测与 merge;
// - export.rs       主机导出(全量/子集导出,内置密钥或口令凭据块);
// - import.rs       导出文件解析、导入预览 diff 辅助与导入/预检入口;
// - import_apply.rs 导入落盘执行体(单份导入事务:备份→写盘→换内存);
// - import_match.rs 导入匹配索引 MatchIndex;
// - settings.rs     设置、云账号、终端主题、快捷键清洗与钳制校验;
// - tests.rs        原尾部内联单元测试。
mod batch_projection;
mod bookmarks;
mod crypto;
mod domain;
mod export;
mod history;
mod hosts;
mod import;
mod import_apply;
mod import_match;
mod settings;
#[cfg(test)]
mod tests;

pub use batch_projection::{
    extract_host_connection_identity, extract_jump_ids, BatchTargetProjection,
    HostConnectionIdentity, JumpHopProjection,
};
pub use crypto::encrypt_with_passphrase;
pub use history::{clean_command, clean_history, HISTORY_PER_HOST_CAP, HISTORY_TOTAL_CAP};

use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

/// `Store::record_known_host_if_unchanged` 的原子写入结果：
/// - `Persisted`：已落盘（或磁盘/内存已是相同指纹的幂等命中）；
/// - `SavedInMemoryOnly(String)`：已写入进程内存并置脏待重试，但本次写盘失败；
/// - `Conflict { current }`：并发期间已有另一条不同指纹先写入，拒绝覆盖。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KnownHostRecord {
    Persisted,
    SavedInMemoryOnly(String),
    Conflict { current: String },
}

pub struct Store {
    pub dir: PathBuf,
    pub(in crate::config) data: Arc<Mutex<Value>>,
    /// 持久化写串行闸：所有事务式提交与落盘路径（`commit` / `save` / `save_async` /
    /// `flush_*` / `apply_hosts_with` / `record_known_host*`）共享同一把写锁，
    /// 且锁序严格为 `write_lock` → `data`。
    pub(super) write_lock: Arc<Mutex<()>>,
    /// 启动加载失败（IO/权限/JSON 损坏）时的写入保护状态：非 `None` 时拒绝自动刷盘与覆盖写入，
    /// 保留磁盘原文件不被默认空配置覆写；需经 `backup_corrupt_and_unlock` 备份后才允许解锁。
    /// 锁序严格为 `write_lock` → `load_error`（叶子锁，持锁内不再取其它锁）。
    load_error: Arc<Mutex<Option<String>>>,
    /// 是否有未落盘的变更(由后台去抖任务消费)
    dirty: std::sync::atomic::AtomicBool,
    /// 脏位变更唤醒器：避免后台刷盘任务在空载时每 2 秒无条件唤醒。
    dirty_notify: tokio::sync::Notify,
    #[cfg(test)]
    pub(super) fail_encrypt: std::sync::atomic::AtomicBool,
    #[cfg(test)]
    before_write_lock_hook: Arc<Mutex<Option<Arc<dyn Fn() + Send + Sync>>>>,
    #[cfg(test)]
    pub(super) before_disk_write_hook: Arc<Mutex<Option<Arc<dyn Fn() + Send + Sync>>>>,
}

/// 损坏文件备份（按给定基准前缀 `<stem>.bak` / `<stem>.<n>.bak`）：
/// 1. 使用 `std::fs::metadata` 严格区分 `ErrorKind::NotFound` 与权限/IO 错误（绝不用 `Path::exists()` 折叠权限错误）；
/// 2. 常规文件先用原子 `hard_link` 或 `OpenOptions::create_new(true)` 复制落盘再删除原文件，
///    绝不覆盖任何已存在的同名备份文件（冲突时自动递增后缀）；
/// 3. 目录占位等非常规路径检查目标 `symlink_metadata` 为 `NotFound` 后再原子 `rename`。
pub(crate) fn backup_corrupt_file_with_stem(
    dir: &std::path::Path,
    file_name: &str,
    stem: &str,
) -> Result<Option<PathBuf>, String> {
    let file = dir.join(file_name);
    let meta = match std::fs::metadata(&file) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => {
            return Err(format!(
                "无法访问待备份的损坏文件（{}）: {e}",
                file.display()
            ));
        }
    };

    for attempt in 0..1024usize {
        let candidate_name = if attempt == 0 {
            format!("{stem}.bak")
        } else {
            format!("{stem}.{attempt}.bak")
        };
        let backup = dir.join(&candidate_name);

        if meta.is_file() {
            // 优先原子 hard_link：目标若已存在必报 AlreadyExists，零拷贝且绝不覆盖已有备份。
            match std::fs::hard_link(&file, &backup) {
                Ok(()) => {
                    if let Err(e) = std::fs::remove_file(&file) {
                        let _ = std::fs::remove_file(&backup);
                        return Err(format!(
                            "备份损坏文件后清理原路径失败（{}）: {e}",
                            file.display()
                        ));
                    }
                    return Ok(Some(backup));
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(_) => {
                    // 跨文件系统或不支持 hard_link 时回退 create_new 独占创建 + 全量拷贝，同样绝不覆盖已有备份。
                    match std::fs::OpenOptions::new()
                        .write(true)
                        .create_new(true)
                        .open(&backup)
                    {
                        Ok(mut dst) => {
                            let copy_res = std::fs::File::open(&file).and_then(|mut src| {
                                std::io::copy(&mut src, &mut dst)?;
                                dst.sync_all()
                            });
                            drop(dst);
                            if let Err(e) = copy_res {
                                let _ = std::fs::remove_file(&backup);
                                return Err(format!(
                                    "复制损坏文件到备份失败（{} → {}）: {e}",
                                    file.display(),
                                    backup.display()
                                ));
                            }
                            if let Err(e) = std::fs::remove_file(&file) {
                                let _ = std::fs::remove_file(&backup);
                                return Err(format!(
                                    "备份损坏文件后清理原路径失败（{}）: {e}",
                                    file.display()
                                ));
                            }
                            return Ok(Some(backup));
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                        Err(e) => {
                            return Err(format!(
                                "创建损坏文件备份失败（{} → {}）: {e}",
                                file.display(),
                                backup.display()
                            ));
                        }
                    }
                }
            }
        } else {
            // 非常规文件（如目录占位）：先用原子 `create_dir` 创建唯一容器目录（Unix/Windows 均
            // 对已存在同名文件或空目录严格返回 AlreadyExists，彻底消除 rename 覆写已有空目录的竞态），
            // 成功后再把损坏目录移入该容器目录内 `<backup>/<file_name>`。
            match std::fs::create_dir(&backup) {
                Ok(()) => {
                    let dest = backup.join(file_name);
                    if let Err(e) = std::fs::rename(&file, &dest) {
                        let _ = std::fs::remove_dir(&backup);
                        return Err(format!(
                            "备份损坏路径失败（{} → {}）: {e}",
                            file.display(),
                            dest.display()
                        ));
                    }
                    return Ok(Some(backup));
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => {
                    return Err(format!(
                        "创建损坏目录备份容器失败（{}）: {e}",
                        backup.display()
                    ));
                }
            }
        }
    }
    Err(format!(
        "无法为损坏文件找到可用的备份文件名（已尝试 1024 个后缀）：{}",
        file.display()
    ))
}

/// 损坏文件备份：将 `<dir>/<file_name>` 原子转移至 `<file_name>.corrupt.<ts>[.<n>].bak`，
/// 保留原始损坏字节供用户排查或手工恢复。文件真正不存在（NotFound）时返回 `Ok(None)`。
pub(crate) fn backup_corrupt_file(
    dir: &std::path::Path,
    file_name: &str,
) -> Result<Option<PathBuf>, String> {
    let ts = chrono::Local::now().format("%Y%m%d-%H%M%S");
    let stem = format!("{file_name}.corrupt.{ts}");
    backup_corrupt_file_with_stem(dir, file_name, &stem)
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
    {
        use std::io::Write as _;
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            opts.mode(0o600);
        }
        let mut f = opts.open(&tmp).map_err(|e| e.to_string())?;
        if let Err(e) = f.write_all(body.as_bytes()).and_then(|_| f.sync_all()) {
            drop(f);
            let _ = std::fs::remove_file(&tmp);
            return Err(e.to_string());
        }
    }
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

/// 加载归一化前校验配置容器字段类型：缺失或 `null` 允许按默认值补齐，
/// 任意容器字段出现错误类型（如 `settings` 非对象、`hosts` 非数组等）立即返回错误进入保护态，
/// 彻底杜绝后续 `serde_json::Value` 索引赋值触发 panic。
fn validate_config_schema(data: &Value) -> Result<(), String> {
    let Some(root) = data.as_object() else {
        return Err("顶层必须为 JSON 对象".into());
    };
    for key in ["hosts", "snippets", "forwards", "bookmarks"] {
        if let Some(v) = root.get(key) {
            if !v.is_null() {
                let Some(arr) = v.as_array() else {
                    return Err(format!("字段 {key} 必须为数组"));
                };
                if arr.iter().any(|item| !item.is_object()) {
                    return Err(format!("字段 {key} 中包含非对象元素"));
                }
            }
        }
    }
    if let Some(v) = root.get("groups") {
        if !v.is_null() {
            let Some(arr) = v.as_array() else {
                return Err("字段 groups 必须为数组".into());
            };
            if arr
                .iter()
                .any(|item| !(item.is_string() || item.is_object()))
            {
                return Err("字段 groups 中包含非法元素".into());
            }
        }
    }
    if let Some(v) = root.get("history") {
        if !v.is_null() && !v.is_array() {
            return Err("字段 history 必须为数组".into());
        }
    }
    for key in ["knownHosts", "settings"] {
        if let Some(v) = root.get(key) {
            if !v.is_null() && !v.is_object() {
                return Err(format!("字段 {key} 必须为对象"));
            }
        }
    }
    if let Some(settings) = root.get("settings").and_then(Value::as_object) {
        for key in [
            "ai",
            "terminal",
            "sessionLog",
            "clouds",
            "keybindings",
            "ui",
        ] {
            if let Some(v) = settings.get(key) {
                if !v.is_null() && !v.is_object() {
                    return Err(format!("字段 settings.{key} 必须为对象"));
                }
            }
        }
        if let Some(v) = settings.get("cloudAccounts") {
            if !v.is_null() {
                let Some(arr) = v.as_array() else {
                    return Err("字段 settings.cloudAccounts 必须为数组".into());
                };
                if arr.iter().any(|item| !item.is_object()) {
                    return Err("字段 settings.cloudAccounts 中包含非对象元素".into());
                }
            }
        }
        if let Some(ai) = settings.get("ai").and_then(Value::as_object) {
            if let Some(v) = ai.get("models") {
                if !v.is_null() {
                    let Some(arr) = v.as_array() else {
                        return Err("字段 settings.ai.models 必须为数组".into());
                    };
                    if arr.iter().any(|item| !item.is_object()) {
                        return Err("字段 settings.ai.models 中包含非对象元素".into());
                    }
                }
            }
            if let Some(v) = ai.get("toolSupport") {
                if !v.is_null() && !v.is_object() {
                    return Err("字段 settings.ai.toolSupport 必须为对象".into());
                }
            }
        }
        if let Some(term) = settings.get("terminal").and_then(Value::as_object) {
            if let Some(v) = term.get("customThemes") {
                if !v.is_null() {
                    let Some(arr) = v.as_array() else {
                        return Err("字段 settings.terminal.customThemes 必须为数组".into());
                    };
                    if arr.iter().any(|item| !item.is_object()) {
                        return Err("字段 settings.terminal.customThemes 中包含非对象元素".into());
                    }
                }
            }
        }
        if let Some(ui) = settings.get("ui").and_then(Value::as_object) {
            for key in [
                "favoriteHostIds",
                "collapsedGroups",
                "customGroups",
                "groupOrder",
            ] {
                if let Some(v) = ui.get(key) {
                    if !v.is_null() {
                        let Some(arr) = v.as_array() else {
                            return Err(format!("字段 settings.ui.{key} 必须为数组"));
                        };
                        if arr.iter().any(|item| !item.is_string()) {
                            return Err(format!("字段 settings.ui.{key} 中包含非字符串元素"));
                        }
                    }
                }
            }
        }
        if let Some(kb) = settings.get("keybindings").and_then(Value::as_object) {
            for (action, v) in kb {
                if v.is_null() || v.is_string() {
                    continue;
                }
                let Some(arr) = v.as_array() else {
                    return Err(format!(
                        "字段 settings.keybindings.{action} 必须为字符串或字符串数组"
                    ));
                };
                if arr.iter().any(|item| !item.is_string()) {
                    return Err(format!(
                        "字段 settings.keybindings.{action} 中包含非字符串元素"
                    ));
                }
            }
        }
        if let Some(clouds) = settings.get("clouds").and_then(Value::as_object) {
            for p in ["tencent", "aliyun"] {
                if let Some(v) = clouds.get(p) {
                    if !v.is_null() && !v.is_object() {
                        return Err(format!("字段 settings.clouds.{p} 必须为对象"));
                    }
                }
            }
        }
    }
    Ok(())
}

impl Store {
    pub fn load(dir: PathBuf) -> Store {
        std::fs::create_dir_all(&dir).ok();
        let file = dir.join("nebulashell-config.json");
        let (mut data, load_err) = match std::fs::read_to_string(&file) {
            Ok(raw) => match serde_json::from_str::<Value>(&raw) {
                Ok(v) => match validate_config_schema(&v) {
                    Ok(()) => (v, None),
                    Err(detail) => {
                        let reason = format!(
                            "配置文件结构损坏（{detail}），已进入保护态禁止覆盖原文件：{}",
                            file.display()
                        );
                        eprintln!("[store] {reason}");
                        (defaults(), Some(reason))
                    }
                },
                Err(e) => {
                    let reason = format!(
                        "配置文件 JSON 解析失败（{e}），已进入保护态禁止覆盖原文件：{}",
                        file.display()
                    );
                    eprintln!("[store] {reason}");
                    (defaults(), Some(reason))
                }
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (defaults(), None),
            Err(e) => {
                let reason = format!(
                    "配置文件读取失败（{e}），已进入保护态禁止覆盖原文件：{}",
                    file.display()
                );
                eprintln!("[store] {reason}");
                (defaults(), Some(reason))
            }
        };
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
        let dirty_init = load_err.is_none() && history_changed;
        Store {
            dir,
            data: Arc::new(Mutex::new(data)),
            write_lock: Arc::new(Mutex::new(())),
            load_error: Arc::new(Mutex::new(load_err)),
            dirty: std::sync::atomic::AtomicBool::new(dirty_init),
            dirty_notify: tokio::sync::Notify::new(),
            #[cfg(test)]
            fail_encrypt: std::sync::atomic::AtomicBool::new(false),
            #[cfg(test)]
            before_write_lock_hook: Arc::new(Mutex::new(None)),
            #[cfg(test)]
            before_disk_write_hook: Arc::new(Mutex::new(None)),
        }
    }

    /// 测试便捷入口：历史上用于禁用系统 keyring；当前生产与测试已统一使用本机 AES-256-GCM
    /// 存储（不再依赖 keyring），行为与 `Store::load` 完全一致。
    pub fn load_plain(dir: PathBuf) -> Store {
        Store::load(dir)
    }

    /// 是否处于配置加载失败（IO/权限/JSON 损坏）导致的只读保护态。
    pub fn is_degraded(&self) -> bool {
        self.load_error
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some()
    }

    /// 返回加载失败保护态的错误原因；正常加载返回 `None`。
    pub fn load_error(&self) -> Option<String> {
        self.load_error
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// 供持有 `write_lock` 的写盘路径校验是否允许覆写磁盘原文件。
    pub(super) fn ensure_writable(&self) -> Result<(), String> {
        Self::check_writable(&self.load_error)
    }

    fn check_writable(load_error: &Mutex<Option<String>>) -> Result<(), String> {
        if let Some(reason) = load_error
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
        {
            return Err(reason.clone());
        }
        Ok(())
    }

    /// 显式恢复入口：在 `write_lock` 内先将损坏的原配置文件备份为
    /// `nebulashell-config.json.corrupt.<ts>.<seq>.bak`，成功后再解除保护态允许写入。
    pub fn backup_corrupt_and_unlock(&self) -> Result<Option<PathBuf>, String> {
        let _write = self.write_lock.lock().unwrap_or_else(|e| e.into_inner());
        let degraded = self
            .load_error
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some();
        if !degraded {
            return Ok(None);
        }
        let backup = backup_corrupt_file(&self.dir, "nebulashell-config.json")?;
        *self.load_error.lock().unwrap_or_else(|e| e.into_inner()) = None;
        Ok(backup)
    }

    #[cfg(test)]
    pub(crate) fn set_fail_encrypt_for_test(&self, fail: bool) {
        self.fail_encrypt
            .store(fail, std::sync::atomic::Ordering::SeqCst);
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
    pub(super) fn fire_hook(slot: &Mutex<Option<Arc<dyn Fn() + Send + Sync>>>) {
        let hook = slot.lock().unwrap_or_else(|e| e.into_inner()).clone();
        if let Some(cb) = hook {
            cb();
        }
    }

    /// 事务式原子提交：
    /// 1. 获取 `write_lock` 串行化全部持久化提交；
    /// 2. 短锁克隆当前 `self.data` 生成候选副本并执行 `mutate`；
    /// 3. 若需要落盘，先 `write_data_at` 写盘；仅写盘成功后再短锁把变更字段发布到 `self.data`。
    ///
    /// 写盘失败时共享内存从未被触碰，无需回滚，彻底消除先改内存后回滚带来的并发覆盖与脏读窗口。
    pub fn commit<T, F>(&self, mutate: F) -> Result<T, String>
    where
        F: FnOnce(&mut Value) -> Result<(T, bool), String>,
    {
        let _write = self.write_lock.lock().unwrap_or_else(|e| e.into_inner());
        let base = self.snapshot();
        let mut candidate = base.clone();
        let (result, persist) = mutate(&mut candidate)?;
        if persist {
            self.ensure_writable()?;
            #[cfg(test)]
            Self::fire_hook(&self.before_disk_write_hook);
            Self::write_data_at(&self.dir, &candidate)?;
            let mut data = self.data.lock().unwrap_or_else(|e| e.into_inner());
            if let (Some(dst), Some(orig), Some(next)) = (
                data.as_object_mut(),
                base.as_object(),
                candidate.as_object(),
            ) {
                for (k, v) in next {
                    if orig.get(k) != Some(v) {
                        dst.insert(k.clone(), v.clone());
                    }
                }
                for k in orig.keys() {
                    if !next.contains_key(k) {
                        dst.remove(k);
                    }
                }
            } else {
                *data = candidate;
            }
        }
        Ok(result)
    }

    /// 在 `write_lock` 串行协调下按期望前置值原子记录主机指纹（CAS 语义，SSH TOFU / RDP 证书共用）：
    /// - 若当前 `knownHosts[key]` 已等于 `new_fp`，视为幂等成功；
    /// - 若当前值与 `expected` 一致（首连 `None`，或旧格式升级传旧值 `Some(&stored)`），
    ///   写入 `new_fp` 并尝试 `write_data_at` 写盘（失败或处于保护态时保留进程内存并 `mark_dirty()`）；
    /// - 若当前值已被并发请求改写为其它指纹，返回 `KnownHostRecord::Conflict { current }`，绝不覆盖。
    pub fn record_known_host_if_unchanged(
        &self,
        key: &str,
        expected: Option<&str>,
        new_fp: &str,
    ) -> KnownHostRecord {
        let _write = self.write_lock.lock().unwrap_or_else(|e| e.into_inner());
        let degraded_err = self.load_error();
        let snapshot = {
            let mut data = self.data.lock().unwrap_or_else(|e| e.into_inner());
            if !data["knownHosts"].is_object() {
                data["knownHosts"] = json!({});
            }
            let current = data["knownHosts"][key].as_str().map(String::from);
            if current.as_deref() == Some(new_fp) {
                // 处于损坏保护态时从未落盘，即使再次命中同指纹也不得误报 Persisted。
                if let Some(err) = degraded_err {
                    return KnownHostRecord::SavedInMemoryOnly(err);
                }
                return KnownHostRecord::Persisted;
            }
            if current.as_deref() != expected {
                return KnownHostRecord::Conflict {
                    current: current.unwrap_or_default(),
                };
            }
            data["knownHosts"][key] = json!(new_fp);
            data.clone()
        };
        if let Some(err) = degraded_err {
            self.mark_dirty();
            return KnownHostRecord::SavedInMemoryOnly(err);
        }
        if let Err(e) = Self::write_data_at(&self.dir, &snapshot) {
            self.mark_dirty();
            return KnownHostRecord::SavedInMemoryOnly(e);
        }
        KnownHostRecord::Persisted
    }

    /// 在 `write_lock` 串行协调下记录主机指纹（无前置期望的便捷写入，供单测使用）。
    pub fn record_known_host(&self, key: &str, fingerprint: &str) -> Result<(), String> {
        let _write = self.write_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.ensure_writable()?;
        let snapshot = {
            let mut data = self.data.lock().unwrap_or_else(|e| e.into_inner());
            if !data["knownHosts"].is_object() {
                data["knownHosts"] = json!({});
            }
            data["knownHosts"][key] = json!(fingerprint);
            data.clone()
        };
        if let Err(e) = Self::write_data_at(&self.dir, &snapshot) {
            self.mark_dirty();
            return Err(e);
        }
        Ok(())
    }

    /// 检查指定端口转发规则是否仍存在于当前已提交配置中（供 `forward:start` 登记前复核）。
    pub fn has_forward_rule(&self, id: &str) -> bool {
        if id.is_empty() {
            return false;
        }
        let data = self.data.lock().unwrap_or_else(|e| e.into_inner());
        data["forwards"]
            .as_array()
            .is_some_and(|list| list.iter().any(|f| f["id"].as_str() == Some(id)))
    }

    /// 在 `write_lock` 串行协调下取快照并落盘（同步路径与退出路径使用）。
    pub fn save(&self) -> Result<(), String> {
        let _write = self.write_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.ensure_writable()?;
        let snapshot = self.snapshot();
        #[cfg(test)]
        Self::fire_hook(&self.before_disk_write_hook);
        Self::write_data_at(&self.dir, &snapshot)
    }

    /// 短锁取只读快照，供 `commit` / `save` 与外部只读校验使用。
    pub fn snapshot(&self) -> Value {
        self.data.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    #[cfg(test)]
    pub(crate) fn mutate_data_for_test<R>(&self, f: impl FnOnce(&mut Value) -> R) -> R {
        let mut data = self.data.lock().unwrap_or_else(|e| e.into_inner());
        f(&mut data)
    }

    /// 异步落盘：在阻塞线程池内先取 `write_lock` 再取快照并原子写盘，
    /// 不占用 tokio worker 且杜绝旧快照反超覆盖新提交。
    pub async fn save_async(&self) -> Result<(), String> {
        let write_lock = self.write_lock.clone();
        let data = self.data.clone();
        let load_error = self.load_error.clone();
        let dir = self.dir.clone();
        #[cfg(test)]
        let before_lock_hook = self.before_write_lock_hook.clone();
        #[cfg(test)]
        let before_write_hook = self.before_disk_write_hook.clone();
        tokio::task::spawn_blocking(move || {
            #[cfg(test)]
            Self::fire_hook(&before_lock_hook);
            let _write = write_lock.lock().unwrap_or_else(|e| e.into_inner());
            Self::check_writable(&load_error)?;
            let snapshot = data.lock().unwrap_or_else(|e| e.into_inner()).clone();
            #[cfg(test)]
            Self::fire_hook(&before_write_hook);
            Self::write_data_at(&dir, &snapshot)
        })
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
        self.dirty_notify.notify_one();
    }

    /// 等待直到配置变脏（零空闲轮询唤醒；若已有脏数据立即返回）。
    pub async fn wait_dirty(&self) {
        loop {
            let notified = self.dirty_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.dirty.load(std::sync::atomic::Ordering::SeqCst) {
                return;
            }
            notified.await;
        }
    }

    /// 若有未落盘的变更则立即写入;返回是否真的写了。(同步路径：退出事件/显式破坏性动作)
    /// 处于加载失败保护态时禁止自动覆写原文件。
    pub fn flush_if_dirty(&self) -> bool {
        if self.is_degraded() {
            return false;
        }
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
    /// 处于加载失败保护态时禁止自动覆写原文件。
    pub async fn flush_if_dirty_async(&self) -> bool {
        if self.is_degraded() {
            return false;
        }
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
    /// 若配置在启动时读取或解析失败，绝不以空默认状态覆盖磁盘原文件。
    pub fn flush_now(&self) {
        if let Some(reason) = self.load_error() {
            eprintln!("[store] 退出刷盘已跳过（{reason}）");
            return;
        }
        self.dirty.store(false, std::sync::atomic::Ordering::SeqCst);
        if self.save().is_err() {
            self.dirty.store(true, std::sync::atomic::Ordering::SeqCst);
        }
    }

    #[cfg(test)]
    pub fn list_fingerprints_for_test(&self) -> Vec<Value> {
        self.list_fingerprints()
    }
}
