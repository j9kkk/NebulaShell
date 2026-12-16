// 配置存储:与 Electron 版 nebulashell-config.json 同构;敏感字段经 keyring(macOS Keychain)加密,
// keyring 不可用时回退 base64 'plain:' 前缀(与 Electron 版 fallback 行为一致)。
use crate::term_text::skip_escape;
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

// ===== 命令历史清洗 =====

/// AI 新建会话的默认执行模式:只接受 manual|auto|full,缺键/未知值一律回落 auto。
fn normalize_exec_mode(value: Option<&Value>) -> &'static str {
    match value.and_then(Value::as_str) {
        Some("manual") => "manual",
        Some("full") => "full",
        _ => "auto",
    }
}

/// 清洗一条命令历史:去控制序列;旧版采集把整串按键原样存下,这里按行编辑语义
/// 重放 Ctrl+C / Ctrl+G / Ctrl+U(丢弃此前内容)、Ctrl+W(删前一个词)与退格,
/// 保留换行与制表符,其余控制字符丢弃,最后去首尾空白。
pub fn clean_command(raw: &str) -> String {
    let chars: Vec<char> = raw.chars().collect();
    let mut out: Vec<char> = Vec::with_capacity(chars.len());
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        match c {
            '\x1b' => {
                i = skip_escape(&chars, i);
                continue;
            }
            '\x03' | '\x07' | '\x15' => out.clear(),
            '\x17' => {
                while out.last().is_some_and(|c| c.is_whitespace()) {
                    out.pop();
                }
                while out.last().is_some_and(|c| !c.is_whitespace()) {
                    out.pop();
                }
            }
            '\x08' | '\x7f' => {
                out.pop();
            }
            '\t' | '\n' => out.push(c),
            c if c < ' ' || ('\u{80}'..='\u{9f}').contains(&c) => {}
            c => out.push(c),
        }
        i += 1;
    }
    out.into_iter().collect::<String>().trim().to_string()
}

/// 命令历史容量:单主机保留最近 500 条,全局 5000 条。
pub const HISTORY_PER_HOST_CAP: usize = 500;
pub const HISTORY_TOTAL_CAP: usize = 5000;

/// 历史条目的主机键:主机 id 缺失/为 null 时归入空主机(不会与任何真实 id 混排)。
fn history_host(item: &Value) -> String {
    match &item["hostId"] {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

/// 按容量裁剪命令历史(数组按写入顺序,通常即时间从旧到新):先按 `at` 从新到旧选出
/// 要保留的条目(同一主机最多 500 条、全局最多 5000 条),再按原顺序保留,淘汰最旧的。
/// 幂等;返回是否有改动。
fn trim_history(history: &mut Vec<Value>) -> bool {
    if history.is_empty() {
        return false;
    }
    // 新→旧:at 大的优先;at 相同按数组下标大的(后写入的)优先
    let mut order: Vec<(i64, usize)> = history
        .iter()
        .enumerate()
        .map(|(i, item)| (item["at"].as_i64().unwrap_or(0), i))
        .collect();
    order.sort_by(|a, b| b.0.cmp(&a.0).then(b.1.cmp(&a.1)));
    let mut per_host: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    let mut keep = vec![false; history.len()];
    let mut total = 0usize;
    for (_, index) in order {
        if total >= HISTORY_TOTAL_CAP {
            break;
        }
        let host = history_host(&history[index]);
        let used = per_host.entry(host).or_insert(0);
        if *used >= HISTORY_PER_HOST_CAP {
            continue;
        }
        *used += 1;
        total += 1;
        keep[index] = true;
    }
    if keep.iter().all(|k| *k) {
        return false;
    }
    let mut i = 0;
    history.retain(|_| {
        let k = keep[i];
        i += 1;
        k
    });
    true
}

/// 清洗整份命令历史(数组按时间从旧到新):逐条 clean_command,丢掉空条目与非对象,
/// 同一主机下的同一命令只保留最新一条(不同主机的同名命令互不挤占)。幂等;返回是否有改动。
pub fn clean_history(history: &mut Vec<Value>) -> bool {
    let mut seen = std::collections::HashSet::new();
    let mut kept: Vec<Value> = Vec::with_capacity(history.len());
    for item in history.iter().rev() {
        let Some(raw) = item["cmd"].as_str() else {
            continue;
        };
        let cmd = clean_command(raw);
        if cmd.is_empty() || !seen.insert((history_host(item), cmd.clone())) {
            continue;
        }
        let mut item = item.clone();
        item["cmd"] = json!(cmd);
        kept.push(item);
    }
    kept.reverse();
    trim_history(&mut kept);
    let changed = kept != *history;
    *history = kept;
    changed
}

// ===== 凭据加密 =====
// 设计取舍:不用 keyring 作为主存储。
// 原因:keyring 在未签名/无 entitlements 的 macOS 进程中 set_password+get_password 均返回 Ok,
// 但条目只存在于进程内的临时 keychain,进程结束即丢失 —— 表现为"密码保存成功却失效"。
// 改为:本地文件 AES-256-GCM 加密,密钥由 机器标识 + 用户 + 应用盐 经 HKDF 派生。
// 该方案无需系统授权、跨会话稳定、且密文与明文一样可随配置迁移(与 Electron 版 base64 回退同级,
// 但强度显著更高)。keyring 保留为可选增强:仅当显式设置 NEBULA_USE_KEYRING=1 时尝试。

// Unix 原生 gethostname:零子进程。此前用 `hostname` 子进程取值,GUI 应用拉起
// CLI 工具会在部分 macOS 版本上闪出命令行窗口,而首次派生恰好落在"打开云账号
// 分区/点测试/存账号"这类交互时刻,非常突兀。字节兼容:CLI stdout 是
// "<hostname>\n",原生取值后补 '\n',既有密文无需迁移即可继续解开。
#[cfg(unix)]
extern "C" {
    fn gethostname(name: *mut std::ffi::c_char, len: usize) -> i32;
}

#[cfg(unix)]
fn hostname_material() -> Vec<u8> {
    const CAP: usize = 256;
    let mut buf = [0u8; CAP];
    // POSIX:名字超长会被截断且不保证 NUL 结尾,失败时返回非 0(与旧版子进程
    // 失败时不追加任何字节的行为一致)
    if unsafe { gethostname(buf.as_mut_ptr().cast(), CAP) } != 0 {
        return Vec::new();
    }
    let end = buf.iter().position(|&b| b == 0).unwrap_or(CAP);
    let mut out = buf[..end].to_vec();
    out.push(b'\n');
    out
}

// Windows 维持 hostname 子进程:CREATE_NO_WINDOW 下不会闪控制台;且其 stdout
// 换行为平台格式,改用环境变量重写会让旧密文解不开。
#[cfg(windows)]
fn hostname_material() -> Vec<u8> {
    let mut hostname_cmd = std::process::Command::new("hostname");
    crate::win32::no_window(&mut hostname_cmd);
    hostname_cmd.output().map(|o| o.stdout).unwrap_or_default()
}

fn machine_key_material() -> Vec<u8> {
    let mut material = Vec::new();
    material.extend_from_slice(b"nebulashell-v1");
    material.extend_from_slice(&hostname_material());
    // 用户名
    if let Ok(u) = std::env::var("USER").or_else(|_| std::env::var("USERNAME")) {
        material.extend_from_slice(u.as_bytes());
    }
    // 稳定路径(用户主目录)
    if let Some(home) = dirs::home_dir() {
        material.extend_from_slice(home.to_string_lossy().as_bytes());
    }
    material
}

fn derive_key() -> [u8; 32] {
    static KEY: std::sync::OnceLock<[u8; 32]> = std::sync::OnceLock::new();
    *KEY.get_or_init(|| {
        use sha2::{Digest, Sha256};
        let mut hasher = Sha256::new();
        hasher.update(machine_key_material());
        hasher.update(b"credential-store-key");
        let d = hasher.finalize();
        let mut key = [0u8; 32];
        key.copy_from_slice(&d[..32]);
        key
    })
}

fn aes_encrypt(plain: &str) -> Result<String, String> {
    use aes_gcm::aead::{Aead, KeyInit};
    use aes_gcm::{Aes256Gcm, Nonce};
    let key = derive_key();
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|e| e.to_string())?;
    let mut nonce_bytes = [0u8; 12];
    use rand::RngCore;
    rand::thread_rng().fill_bytes(&mut nonce_bytes);
    let nonce = Nonce::from_slice(&nonce_bytes);
    let ct = cipher
        .encrypt(nonce, plain.as_bytes())
        .map_err(|e| format!("加密失败: {}", e))?;
    use base64::Engine;
    let mut blob = nonce_bytes.to_vec();
    blob.extend_from_slice(&ct);
    Ok(base64::engine::general_purpose::STANDARD.encode(&blob))
}

fn aes_decrypt(b64: &str) -> Result<String, String> {
    use aes_gcm::aead::{Aead, KeyInit};
    use aes_gcm::{Aes256Gcm, Nonce};
    use base64::Engine;
    let blob = base64::engine::general_purpose::STANDARD
        .decode(b64)
        .map_err(|e| e.to_string())?;
    if blob.len() < 13 {
        return Err("密文过短".into());
    }
    let key = derive_key();
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|e| e.to_string())?;
    let nonce = Nonce::from_slice(&blob[..12]);
    let pt = cipher
        .decrypt(nonce, &blob[12..])
        .map_err(|e| format!("解密失败: {}", e))?;
    String::from_utf8(pt).map_err(|e| e.to_string())
}

// ===== 导出文件的口令加密 =====
// 导出文件会被复制/同步/转发,凭据绝不能明文落盘。这里用 scrypt 从口令派生密钥
// (故意慢,抵御离线暴力破解),再用 AES-256-GCM 加密并附认证标签。
// 文件格式(单行 base64):magic(4) | log_n(1) | r(4) | p(4) | salt(16) | nonce(12) | ciphertext
const EXPORT_MAGIC: &[u8; 4] = b"NBS1";
const EXPORT_LOG_N: u8 = 15; // N = 2^15,约 32MB 内存开销,单次派生 ~50ms 量级
const EXPORT_R: u32 = 8;
const EXPORT_P: u32 = 1;

/// scrypt 派生:参数由调用方给定。
///
/// 收口成唯一实现,是因为加密与解密两侧必须用同一套参数调用 scrypt ——
/// 写端用固定强度(EXPORT_*),读端用文件头里记的强度;实现各写一份的话
/// 容易在改参数时只改一边,表现为"口令正确却解不开"。
fn scrypt_key_with(
    passphrase: &str,
    salt: &[u8],
    log_n: u8,
    r: u32,
    p: u32,
) -> Result<[u8; 32], String> {
    let params = scrypt::Params::new(log_n, r, p, 32).map_err(|e| e.to_string())?;
    let mut key = [0u8; 32];
    scrypt::scrypt(passphrase.as_bytes(), salt, &params, &mut key).map_err(|e| e.to_string())?;
    Ok(key)
}

/// 按当前默认强度派生(写端用)。
fn scrypt_key(passphrase: &str, salt: &[u8]) -> Result<[u8; 32], String> {
    scrypt_key_with(passphrase, salt, EXPORT_LOG_N, EXPORT_R, EXPORT_P)
}

pub fn encrypt_with_passphrase(passphrase: &str, plain: &[u8]) -> Result<String, String> {
    use aes_gcm::aead::{Aead, KeyInit};
    use aes_gcm::{Aes256Gcm, Nonce};
    use base64::Engine;
    use rand::RngCore;

    let mut salt = [0u8; 16];
    let mut nonce_bytes = [0u8; 12];
    {
        let mut rng = rand::thread_rng();
        rng.fill_bytes(&mut salt);
        rng.fill_bytes(&mut nonce_bytes);
    }
    let key = scrypt_key(passphrase, &salt)?;
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|e| e.to_string())?;
    let nonce = Nonce::from_slice(&nonce_bytes);
    let ct = cipher
        .encrypt(nonce, plain)
        .map_err(|e| format!("加密失败: {}", e))?;

    let mut blob = Vec::with_capacity(4 + 1 + 4 + 4 + 16 + 12 + ct.len());
    blob.extend_from_slice(EXPORT_MAGIC);
    blob.push(EXPORT_LOG_N);
    blob.extend_from_slice(&EXPORT_R.to_be_bytes());
    blob.extend_from_slice(&EXPORT_P.to_be_bytes());
    blob.extend_from_slice(&salt);
    blob.extend_from_slice(&nonce_bytes);
    blob.extend_from_slice(&ct);
    Ok(base64::engine::general_purpose::STANDARD.encode(&blob))
}

fn decrypt_with_passphrase(passphrase: &str, b64: &str) -> Result<Vec<u8>, String> {
    use aes_gcm::aead::{Aead, KeyInit};
    use aes_gcm::{Aes256Gcm, Nonce};
    use base64::Engine;

    let blob = base64::engine::general_purpose::STANDARD
        .decode(b64)
        .map_err(|e| e.to_string())?;
    // 先把头部参数读出来,再按文件里记录的 log_n/r/p 派生 ——
    // 这样以后调强参数也不会让旧文件失效。
    if blob.len() < 4 + 1 + 4 + 4 + 16 + 12 || &blob[..4] != EXPORT_MAGIC {
        return Err("凭据块格式不正确".into());
    }
    let log_n = blob[4];
    let r = u32::from_be_bytes([blob[5], blob[6], blob[7], blob[8]]);
    let p = u32::from_be_bytes([blob[9], blob[10], blob[11], blob[12]]);
    let salt = &blob[13..29];
    let nonce_bytes = &blob[29..41];
    let ct = &blob[41..];

    let key = scrypt_key_with(passphrase, salt, log_n, r, p)?;
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|e| e.to_string())?;
    cipher
        .decrypt(Nonce::from_slice(nonce_bytes), ct)
        .map_err(|_| "口令错误".to_string())
}

// ===== v4:内置密钥加密(不再让用户设口令)=====
// 文件里的密码/私钥用产品内置种子 + 每文件随机盐派生密钥加密。
// 这挡得住"文件被转发、丢网盘、被 grep 明文",挡不住拿到本程序二进制的人 ——
// 所以文案只承诺"防止误传",不承诺"对抗逆向"。alg 字符串是版本兼容的分派键:
// 未来要恢复口令或换算法,新增 alg,读端两套并存。
const CRED_ALG_V4: &str = "builtin-aes-256-gcm/v1";
/// 可选口令通道:alg 是版本兼容的分派键,写端选哪条,读端都各自有实现。
/// 口令丢失 = 文件里的凭据永久不可解(没有找回入口),这点必须在 UI 上讲清楚。
const CRED_ALG_PASS: &str = "passphrase-scrypt/v1";
const EXPORT_SEED: &[u8] = b"nebulashell/export-seed/2026-11";

fn builtin_key(salt: &[u8]) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(EXPORT_SEED);
    h.update(b"|");
    h.update(salt);
    h.update(b"|v4");
    let out = h.finalize();
    let mut key = [0u8; 32];
    key.copy_from_slice(&out[..32]);
    key
}

fn encrypt_builtin(plain: &[u8]) -> Result<Value, String> {
    use aes_gcm::aead::{Aead, KeyInit};
    use aes_gcm::{Aes256Gcm, Nonce};
    use base64::Engine;
    use rand::RngCore;

    let mut salt = [0u8; 16];
    let mut nonce_bytes = [0u8; 12];
    {
        let mut rng = rand::thread_rng();
        rng.fill_bytes(&mut salt);
        rng.fill_bytes(&mut nonce_bytes);
    }
    let cipher = Aes256Gcm::new_from_slice(&builtin_key(&salt)).map_err(|e| e.to_string())?;
    let ct = cipher
        .encrypt(Nonce::from_slice(&nonce_bytes), plain)
        .map_err(|e| format!("加密失败: {}", e))?;
    let b64 = base64::engine::general_purpose::STANDARD;
    Ok(json!({
        "alg": CRED_ALG_V4,
        "salt": b64.encode(salt),
        "nonce": b64.encode(nonce_bytes),
        "data": b64.encode(ct),
    }))
}

fn decrypt_builtin(block: &Value) -> Result<Vec<u8>, String> {
    use aes_gcm::aead::{Aead, KeyInit};
    use aes_gcm::{Aes256Gcm, Nonce};
    use base64::Engine;

    let alg = block["alg"].as_str().unwrap_or("");
    if alg != CRED_ALG_V4 {
        return Err(format!(
            "该文件使用了更新的加密方式({}),请升级 NebulaShell",
            alg
        ));
    }
    let b64 = base64::engine::general_purpose::STANDARD;
    let salt = b64
        .decode(block["salt"].as_str().unwrap_or(""))
        .map_err(|_| "凭据块损坏".to_string())?;
    let nonce_bytes = b64
        .decode(block["nonce"].as_str().unwrap_or(""))
        .map_err(|_| "凭据块损坏".to_string())?;
    let ct = b64
        .decode(block["data"].as_str().unwrap_or(""))
        .map_err(|_| "凭据块损坏".to_string())?;
    if salt.len() != 16 || nonce_bytes.len() != 12 {
        return Err("凭据块损坏".into());
    }
    let cipher = Aes256Gcm::new_from_slice(&builtin_key(&salt)).map_err(|e| e.to_string())?;
    cipher
        .decrypt(Nonce::from_slice(&nonce_bytes), ct.as_ref())
        .map_err(|_| "凭据解密失败,文件可能已损坏".to_string())
}

/// 导入分类用:item 没给的字段视为"未提供",不参与差异判定。
fn same_str(local: &Value, item: &Value, key: &str) -> bool {
    match item[key].as_str() {
        Some(v) => v == local[key].as_str().unwrap_or(""),
        None => true,
    }
}

fn same_i64(local: &Value, item: &Value, key: &str, default: i64) -> bool {
    match item[key].as_i64() {
        Some(v) => v == local[key].as_i64().unwrap_or(default),
        None => true,
    }
}

/// 布尔枚举比较:文件没给 = 不参与;本地缺失按默认值算。
fn same_bool(local: &Value, item: &Value, key: &str, default: bool) -> bool {
    match item[key].as_bool() {
        Some(v) => v == local[key].as_bool().unwrap_or(default),
        None => true,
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

/// 归一 VNC 主机字段：输入给了值就按白名单归一，缺省时对 VNC 主机补默认值。
/// 非法枚举/类型回落到默认档，不把保存卡死；非 VNC 主机缺省时保持原样。
fn apply_vnc_fields(host: &mut Value, input: &Value) {
    let is_vnc = host["protocol"].as_str() == Some("vnc");
    let pick_enum = |host: &mut Value, key: &str, allowed: &[&str], default: &str| {
        let incoming = &input[key];
        if let Some(v) = incoming.as_str() {
            host[key] = json!(if allowed.contains(&v) { v } else { default });
        } else if !incoming.is_null() {
            host[key] = json!(default);
        } else if is_vnc && !host[key].as_str().is_some_and(|v| allowed.contains(&v)) {
            host[key] = json!(default);
        }
    };
    pick_enum(host, "vncAuth", &["ard", "vnc-password"], "ard");
    pick_enum(
        host,
        "vncQuality",
        &["auto", "high", "medium", "low"],
        "auto",
    );
    let incoming_depth = &input["vncColorDepth"];
    if !incoming_depth.is_null() {
        let depth = match incoming_depth.as_i64() {
            Some(v @ (24 | 16 | 8)) => v,
            _ => 24,
        };
        host["vncColorDepth"] = json!(depth);
    } else if is_vnc && !matches!(host["vncColorDepth"].as_i64(), Some(24 | 16 | 8)) {
        host["vncColorDepth"] = json!(24);
    }
    for (key, default) in [
        ("vncSshTunnel", false),
        ("vncClipboard", true),
        ("vncViewOnly", false),
        ("vncScaleFit", true),
        ("vncRetina", true),
    ] {
        if !input[key].is_null() {
            host[key] = json!(input[key].as_bool().unwrap_or(default));
        } else if is_vnc && !host[key].is_boolean() {
            host[key] = json!(default);
        }
    }
}

/// 枚举字段比较:文件没给 = 不参与;本地缺失/空串按默认值算,避免旧配置一导入就全变冲突。
fn same_enum(local: &Value, item: &Value, key: &str, default: &str) -> bool {
    let Some(value) = item[key].as_str() else {
        return true;
    };
    let local_value = local[key]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or(default);
    value == local_value
}

/// 数组字段的中文摘要(标签/跳板用):空数组与缺失都当「（空）」,避免 diff 里出现 []。
fn list_summary(value: &Value, unit: &str) -> String {
    let items: Vec<String> = value
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str())
                .map(String::from)
                .collect()
        })
        .unwrap_or_default();
    if items.is_empty() {
        "（空）".to_string()
    } else if unit.is_empty() {
        items.join("、")
    } else {
        format!("{} {}", items.len(), unit)
    }
}

/// 空串/缺失显示成「（无）」,避免 diff 里出现 `私钥路径  → /x`。
fn text_or_none(value: &Value) -> String {
    match value.as_str() {
        Some(s) if !s.is_empty() => s.to_string(),
        _ => "（无）".to_string(),
    }
}

/// 认证方式的 diff 文案:存的是枚举,用户看的是中文。
fn auth_label(value: &Value) -> &'static str {
    match value.as_str().unwrap_or("") {
        "key" => "私钥",
        "password" => "密码",
        "none" | "" => "无",
        _ => "自定义",
    }
}

/// VNC 认证方式 diff 文案（存枚举，给用户看中文）。
fn vnc_auth_label(value: &Value) -> &'static str {
    match value.as_str() {
        Some("vnc-password") => "VNC 密码",
        Some("ard") | None | Some("") => "ARD",
        _ => "未知",
    }
}

/// VNC 画质档位 diff 文案。
fn vnc_quality_label(value: &Value) -> &'static str {
    match value.as_str() {
        Some("high") => "高",
        Some("medium") => "中",
        Some("low") => "低",
        _ => "自动",
    }
}

fn bool_label(value: bool) -> &'static str {
    if value {
        "开"
    } else {
        "关"
    }
}

/// 云身份比较:文件没给 cloud = 不参与;provider/instanceId 必须一致,
/// accountId/region 为空视为通配(与 cloud_match 的语义一致)。
fn cloud_identity_same(local: &Value, item: &Value) -> bool {
    let cloud = &item["cloud"];
    if cloud.is_null() {
        return true;
    }
    if !cloud.is_object() {
        return false;
    }
    ["provider", "instanceId", "accountId", "region"]
        .iter()
        .all(|key| {
            let wanted = cloud[*key].as_str().unwrap_or("");
            wanted.is_empty() || local["cloud"][*key].as_str().unwrap_or("") == wanted
        })
}

/// 只比较"用户能看见的主机属性";跳板引用与源 ID 不参与(前者是源 id,后者有单独匹配规则)。
fn fields_identical(local: &Value, item: &Value) -> bool {
    let tags_same = match item["tags"].as_array() {
        None => true,
        Some(tags) => {
            let local_tags = local["tags"].as_array().cloned().unwrap_or_default();
            tags.len() == local_tags.len() && tags.iter().all(|t| local_tags.contains(t))
        }
    };
    let proto = item["protocol"]
        .as_str()
        .or_else(|| local["protocol"].as_str())
        .unwrap_or("ssh");
    let default_port = protocol_defaults(proto).0;
    same_str(local, item, "name")
        && same_str(local, item, "host")
        && same_enum(local, item, "protocol", "ssh")
        && same_i64(local, item, "port", default_port)
        && same_str(local, item, "username")
        && same_str(local, item, "domain")
        && same_str(local, item, "authType")
        && same_str(local, item, "group")
        && same_str(local, item, "keyPath")
        && same_str(local, item, "initcmd")
        && same_enum(local, item, "sessionLog", "default")
        && same_enum(local, item, "aiAccess", "default")
        && same_str(local, item, "opsNote")
        && same_enum(local, item, "vncAuth", "ard")
        && same_enum(local, item, "vncQuality", "auto")
        && same_i64(local, item, "vncColorDepth", 24)
        && same_bool(local, item, "vncSshTunnel", false)
        && same_bool(local, item, "vncClipboard", true)
        && same_bool(local, item, "vncViewOnly", false)
        && same_bool(local, item, "vncScaleFit", true)
        && same_bool(local, item, "vncRetina", true)
        && cloud_identity_same(local, item)
        && tags_same
}

/// 凭据与主机的对应键(导出/导入两侧必须一致)
fn cred_key(v: &Value) -> String {
    let proto = v["protocol"].as_str().unwrap_or("ssh");
    let (default_port, default_user) = protocol_defaults(proto);
    format!(
        "{}:{}:{}",
        v["host"].as_str().unwrap_or("").to_lowercase(),
        v["port"].as_i64().unwrap_or(default_port),
        v["username"]
            .as_str()
            .unwrap_or(default_user)
            .to_lowercase()
    )
}

/// 行的显示名:名称优先,没有就用地址(与预览列表一致)。
fn row_display_name(v: &Value) -> String {
    v["name"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| v["host"].as_str().filter(|s| !s.trim().is_empty()))
        .unwrap_or("")
        .to_string()
}

/// 云实例身份是否同一台:provider + instanceId 相同,且 accountId/region
/// 有一侧为空(旧配置)或完全一致。
fn cloud_same_instance(old: &Value, cloud: &Value) -> bool {
    old["provider"] == cloud["provider"]
        && old["instanceId"] == cloud["instanceId"]
        && ["accountId", "region"].iter().all(|key| {
            let a = old[*key].as_str().unwrap_or("");
            let b = cloud[*key].as_str().unwrap_or("");
            a.is_empty() || b.is_empty() || a == b
        })
}

// Account + service + region + instance ID form the cloud-managed identity. Older
// configs may lack account/region; only upgrade an unambiguous legacy match.
fn cloud_match(hosts: &[Value], cloud: &Value) -> Result<Option<usize>, String> {
    if cloud["provider"].as_str().unwrap_or("").is_empty()
        || cloud["instanceId"].as_str().unwrap_or("").is_empty()
    {
        return Ok(None);
    }
    let matches: Vec<usize> = hosts
        .iter()
        .enumerate()
        .filter_map(|(i, h)| cloud_same_instance(&h["cloud"], cloud).then_some(i))
        .collect();
    match matches.as_slice() {
        [] => Ok(None),
        [i] => Ok(Some(*i)),
        _ => Err("云实例身份不明确，请指定账号、地域或主机 ID".into()),
    }
}

/// 导入匹配索引:身份 token / 端点 / 云实例各建一次,匹配从「每台主机扫全表」
/// 变成 O(1) 查表。
///
/// 为什么需要它(F-16):落盘路径会边建边扫 —— 新主机进 `staged` 后,下一条又要
/// 全量扫一遍(且为每台主机现算一次 `cred_key`),5000 台约 3×5000²/2 次扫描,
/// debug 实测 apply 10.4s / inspect 118ms 的差就差在这里(dry_run 不往 staged 加
/// 主机,所以预检没露馅)。预检与落盘共用同一份索引,语义与全表扫描完全等价。
struct MatchIndex {
    /// importSourceId / id / importSourceIds 里出现过的 token → 首次出现的主机下标
    identity: std::collections::HashMap<String, usize>,
    /// cred_key(host/port/username) → 主机下标列表(按 staged 顺序)
    endpoints: std::collections::HashMap<String, Vec<usize>>,
    /// (cloud.provider, cloud.instanceId) → 主机下标列表
    cloud: std::collections::HashMap<(String, String), Vec<usize>>,
}

impl MatchIndex {
    fn build(hosts: &[Value]) -> Self {
        let mut idx = Self {
            identity: std::collections::HashMap::new(),
            endpoints: std::collections::HashMap::new(),
            cloud: std::collections::HashMap::new(),
        };
        for (i, h) in hosts.iter().enumerate() {
            idx.add(i, h);
        }
        idx
    }

    /// 登记一台主机。新主机 push 进 staged 后必须调用,否则后续行匹配不到它
    /// (旧实现靠全表扫描天然看见)。
    fn add(&mut self, i: usize, h: &Value) {
        for token in ["importSourceId", "id"]
            .iter()
            .filter_map(|f| h[*f].as_str())
            .filter(|s| !s.is_empty())
        {
            self.identity.entry(token.to_owned()).or_insert(i);
        }
        if let Some(ids) = h["importSourceIds"].as_array() {
            for id in ids
                .iter()
                .filter_map(|v| v.as_str())
                .filter(|s| !s.is_empty())
            {
                self.identity.entry(id.to_owned()).or_insert(i);
            }
        }
        self.endpoints.entry(cred_key(h)).or_default().push(i);
        let c = &h["cloud"];
        if let (Some(p), Some(inst)) = (c["provider"].as_str(), c["instanceId"].as_str()) {
            // 与 cloud_match 口径一致:provider/instanceId 任一为空即不参与云身份匹配
            if !p.is_empty() && !inst.is_empty() {
                self.cloud
                    .entry((p.to_owned(), inst.to_owned()))
                    .or_default()
                    .push(i);
            }
        }
    }

    fn by_source(&self, id: &str) -> Option<usize> {
        self.identity.get(id).copied()
    }

    /// 端点兜底:只有「未被认领的同端点主机恰好 1 台」才算匹配,
    /// 所以见到第二台就能收工(同端点上千台时仍是 O(1))。
    fn by_endpoint(
        &self,
        item: &Value,
        hosts: &[Value],
        claimed: &std::collections::HashSet<usize>,
    ) -> Option<usize> {
        let cands = self.endpoints.get(&cred_key(item))?;
        let mut found = None;
        for &i in cands {
            if claimed.contains(&i) {
                continue;
            }
            // 文件里带云身份时,只跟本地没有云身份的机器做端点匹配
            if !item["cloud"].is_null() && !hosts[i]["cloud"].is_null() {
                continue;
            }
            if found.is_some() {
                return None; // 不止一台 → 不唯一,不做端点兜底
            }
            found = Some(i);
        }
        found
    }

    /// 云身份匹配:等价于 cloud_match(含「多台命中 → 身份不明确」),但走索引。
    fn by_cloud(&self, hosts: &[Value], cloud: &Value) -> Result<Option<usize>, String> {
        let (Some(p), Some(inst)) = (cloud["provider"].as_str(), cloud["instanceId"].as_str())
        else {
            return Ok(None);
        };
        if p.is_empty() || inst.is_empty() {
            return Ok(None);
        }
        let Some(cands) = self.cloud.get(&(p.to_owned(), inst.to_owned())) else {
            return Ok(None);
        };
        let matches: Vec<usize> = cands
            .iter()
            .copied()
            .filter(|&i| cloud_same_instance(&hosts[i]["cloud"], cloud))
            .collect();
        match matches.as_slice() {
            [] => Ok(None),
            [i] => Ok(Some(*i)),
            _ => Err("云实例身份不明确，请指定账号、地域或主机 ID".into()),
        }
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

/// 解析结果。`issues` 非空表示有坏行;`invalid` 是「0-based 记录下标 → 该行问题」
/// 的索引,`allow_invalid` 时才带出来(预检/用户勾了「只导有效行」)。
/// 文件级问题(空文件、超上限)永远整份拒绝,不进 `invalid`。
struct ParsedExport {
    version: u64,
    items: Vec<Value>,
    creds: std::collections::HashMap<String, Value>,
    legacy_plaintext: bool,
    issues: Vec<crate::host_io::ImportIssue>,
    invalid: std::collections::HashMap<usize, Vec<crate::host_io::ImportIssue>>,
}

impl Store {
    pub fn enc(&self, plain: &str, path: &str) -> String {
        if plain.is_empty() {
            return String::new();
        }
        match aes_encrypt(plain) {
            Ok(b64) => format!("aes:{}", b64),
            Err(_) => {
                // 极端回退:加密不可用时保留可读性(base64),保证功能不丢
                use base64::Engine;
                format!(
                    "plain:{}",
                    base64::engine::general_purpose::STANDARD.encode(plain.as_bytes())
                )
            }
        }
    }

    /// 双击打开临时副本的缓存根目录;空 = 系统临时目录(默认)。
    /// 仅做内存读取(data 锁很短),不做路径校验 —— 目录由 open_remote 兜底创建。
    pub fn open_temp_dir(&self) -> String {
        let data = self.data.lock().unwrap();
        data["settings"]["openTempDir"]
            .as_str()
            .unwrap_or("")
            .to_string()
    }

    /// 解密:enc: → keyring;plain: → base64;失败返回空串(与 Electron 版一致)
    pub fn dec(&self, cipher: &str) -> String {
        if cipher.is_empty() {
            return String::new();
        }
        // aes: 主格式
        if let Some(b64) = cipher.strip_prefix("aes:") {
            return aes_decrypt(b64).unwrap_or_default();
        }
        // plain: 兼容(旧版回退格式)
        if let Some(b64) = cipher.strip_prefix("plain:") {
            use base64::Engine;
            return String::from_utf8(
                base64::engine::general_purpose::STANDARD
                    .decode(b64)
                    .unwrap_or_default(),
            )
            .unwrap_or_default();
        }
        // enc: 旧版 keyring 格式:无法再读(条目已随进程消失),返回空并按需重新设置
        String::new()
    }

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

    /// 记一条命令历史:清洗后为空不记;同一主机下的同一命令只保留最新一条
    /// (不同主机的同名命令各留一份);单主机最多 500 条,全局最多 5000 条。
    /// 返回是否记录了。只改内存并置脏,由去抖任务落盘。
    pub fn add_history(&self, host_id: Value, host: Value, raw: &str) -> bool {
        let cmd = clean_command(raw);
        if cmd.is_empty() {
            return false;
        }
        let key = match &host_id {
            Value::String(s) => s.clone(),
            Value::Null => String::new(),
            other => other.to_string(),
        };
        {
            let mut data = self.data.lock().unwrap();
            if !data["history"].is_array() {
                data["history"] = json!([]);
            }
            if let Some(history) = data["history"].as_array_mut() {
                history.retain(|h| {
                    !(history_host(h) == key && h["cmd"].as_str() == Some(cmd.as_str()))
                });
                history.push(json!({ "hostId": host_id, "host": host, "cmd": cmd, "at": chrono::Utc::now().timestamp_millis() }));
                trim_history(history);
            }
        }
        self.mark_dirty();
        true
    }

    /// 命令历史列表(最新在前):host_id 非空时只看该主机;kw 按命令内容模糊过滤;
    /// 截断到 limit 条。直接在锁内从新到旧过滤并提前截断，不再先全量 clone 再筛选。
    pub fn history_list(&self, host_id: &str, kw: &str, limit: usize) -> Vec<Value> {
        let kw = kw.to_lowercase();
        let kw = kw.as_str();
        let limit = limit.max(1);
        let data = self.data.lock().unwrap();
        let Some(items) = data["history"].as_array() else {
            return Vec::new();
        };
        let mut out = Vec::with_capacity(limit.min(items.len()));
        for h in items.iter().rev() {
            if !host_id.is_empty() && history_host(h) != host_id {
                continue;
            }
            if !kw.is_empty() {
                // 弹窗占位文案承诺「命令内容与主机名」:两者任一命中即保留
                let hit = h["cmd"].as_str().unwrap_or("").to_lowercase().contains(kw)
                    || h["host"].as_str().unwrap_or("").to_lowercase().contains(kw);
                if !hit {
                    continue;
                }
            }
            out.push(h.clone());
            if out.len() >= limit {
                break;
            }
        }
        out
    }

    /// 清空命令历史:host_id 非空时只清该主机。返回是否真的删除了条目(无命中不落盘)。
    pub fn history_clear(&self, host_id: &str) -> bool {
        let removed = {
            let mut data = self.data.lock().unwrap();
            if !data["history"].is_array() {
                return false;
            }
            let before = data["history"].as_array().map(|a| a.len()).unwrap_or(0);
            if host_id.is_empty() {
                data["history"] = json!([]);
            } else if let Some(history) = data["history"].as_array_mut() {
                history.retain(|h| history_host(h) != host_id);
            }
            before != data["history"].as_array().map(|a| a.len()).unwrap_or(0)
        };
        if removed {
            // 清空是显式破坏性动作,立即落盘(置脏 + flush 走同一条去抖路径,状态不会打架)
            self.mark_dirty();
            self.flush_if_dirty();
        }
        removed
    }

    // ===== 文件分屏书签:{ hostId, path, name?, at },按 hostId 共享,数组顺序即显示顺序 =====

    /// 书签数组;字段被写坏(非数组)时重置为空数组,而不是 panic。
    fn bookmarks_mut(data: &mut Value) -> &mut Vec<Value> {
        if !data["bookmarks"].is_array() {
            data["bookmarks"] = json!([]);
        }
        match data["bookmarks"].as_array_mut() {
            Some(list) => list,
            None => unreachable!("bookmarks was just reset to an array"),
        }
    }

    fn same_bookmark(b: &Value, host_id: &str, path: &str) -> bool {
        b["hostId"].as_str() == Some(host_id) && b["path"].as_str() == Some(path)
    }

    /// 收藏目录;已收藏则不重复。返回是否新增。
    pub fn add_bookmark(&self, host_id: &str, path: &str) -> bool {
        if host_id.is_empty() || !path.starts_with('/') {
            return false;
        }
        let added = {
            let mut data = self.data.lock().unwrap();
            let list = Self::bookmarks_mut(&mut data);
            let exists = list.iter().any(|b| Self::same_bookmark(b, host_id, path));
            if !exists {
                list.push(json!({ "hostId": host_id, "path": path, "at": chrono::Utc::now().timestamp_millis() }));
            }
            !exists
        };
        if added {
            self.save().ok();
        }
        added
    }

    /// 取消收藏。返回是否删除了。
    pub fn remove_bookmark(&self, host_id: &str, path: &str) -> bool {
        let removed = {
            let mut data = self.data.lock().unwrap();
            let list = Self::bookmarks_mut(&mut data);
            let before = list.len();
            list.retain(|b| !Self::same_bookmark(b, host_id, path));
            list.len() != before
        };
        if removed {
            self.save().ok();
        }
        removed
    }

    /// 设置书签别名(去首尾空白,最长 64 字符);空串清除别名。返回是否找到该书签。
    pub fn update_bookmark(&self, host_id: &str, path: &str, name: &str) -> bool {
        let found = {
            let mut data = self.data.lock().unwrap();
            let list = Self::bookmarks_mut(&mut data);
            match list
                .iter_mut()
                .find(|b| Self::same_bookmark(b, host_id, path))
            {
                Some(b) => {
                    let name: String = name.trim().chars().take(64).collect();
                    match b.as_object_mut() {
                        Some(obj) if name.is_empty() => {
                            obj.remove("name");
                        }
                        Some(obj) => {
                            obj.insert("name".into(), json!(name));
                        }
                        None => {}
                    }
                    true
                }
                None => false,
            }
        };
        if found {
            self.save().ok();
        }
        found
    }

    /// 按 paths 的顺序重排某主机的书签。只动该主机的条目:它们依次填回自己原来占的
    /// 位置,其他主机的条目位置不变;paths 里没有的书签保持原相对顺序排在后面。
    pub fn reorder_bookmarks(&self, host_id: &str, paths: &[String]) {
        {
            let mut data = self.data.lock().unwrap();
            let list = Self::bookmarks_mut(&mut data);
            let slots: Vec<usize> = list
                .iter()
                .enumerate()
                .filter(|(_, b)| b["hostId"].as_str() == Some(host_id))
                .map(|(i, _)| i)
                .collect();
            let mut mine: Vec<Value> = slots.iter().map(|&i| list[i].clone()).collect();
            // 稳定排序:不在 paths 里的条目同为 usize::MAX,保持原相对顺序
            mine.sort_by_key(|b| {
                paths
                    .iter()
                    .position(|p| b["path"].as_str() == Some(p.as_str()))
                    .unwrap_or(usize::MAX)
            });
            for (slot, b) in slots.into_iter().zip(mine) {
                list[slot] = b;
            }
        }
        self.save().ok();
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

    /// 运行时解密后的主机完整对象(含 password/privateKey/passphrase 明文)
    pub fn host_full(&self, id: &str) -> Result<Value, String> {
        let data = self.data.lock().unwrap();
        let hosts = data["hosts"].as_array().ok_or("主机列表损坏")?;
        let h = hosts
            .iter()
            .find(|h| h["id"] == *id)
            .cloned()
            .ok_or_else(|| {
                format!(
                    "主机不存在: 查询 {} 在 {:?} (store={:p}, use_keyring={})",
                    id,
                    hosts
                        .iter()
                        .map(|x| x["id"].as_str().unwrap_or(""))
                        .collect::<Vec<_>>(),
                    self,
                    self.use_keyring
                )
            })?;
        let mut out = h.clone();
        if out["protocol"].as_str().filter(|s| !s.is_empty()).is_none() {
            out["protocol"] = json!("ssh");
        }
        if out["domain"].is_null() {
            out["domain"] = json!("");
        }
        for field in ["password", "privateKey", "passphrase"] {
            let cipher = h[format!("{}Enc", field)].as_str().unwrap_or("");
            out[field] = json!(self.dec(cipher));
        }
        Ok(out)
    }

    /// 保存主机:敏感字段仅在显式提供非空值时更新(编辑留空保持不变,与 Electron 版一致)
    pub fn save_host(&self, input: &Value) -> Result<Value, String> {
        let mut data = self.data.lock().unwrap();
        let host_field = input["host"].as_str().unwrap_or("");
        if host_field.is_empty() {
            return Err("主机地址不能为空".into());
        }
        let hosts = data["hosts"].as_array_mut().unwrap();
        let by_id = input["id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .and_then(|id| hosts.iter().position(|h| h["id"] == *id));
        let idx = if by_id.is_some() {
            by_id
        } else {
            cloud_match(hosts, &input["cloud"])?
        };
        // A cloud refresh owns IP/cloud metadata, not the user's login/preferences.
        let preserve = idx.is_some() && by_id.is_none() && !input["cloud"].is_null();
        let host = self.merge_host(input, idx.map(|i| &hosts[i]), preserve)?;
        let mut candidate = hosts.clone();
        match idx {
            Some(i) => candidate[i] = host.clone(),
            None => candidate.push(host.clone()),
        }
        validate_jump_graph(&candidate)?;
        *hosts = candidate;
        drop(data);
        self.save()?;
        self.public_host(host["id"].as_str().unwrap_or(""))
            .ok_or_else(|| "保存后读取失败".into())
    }

    fn merge_host(
        &self,
        input: &Value,
        existing: Option<&Value>,
        preserve: bool,
    ) -> Result<Value, String> {
        let host_field = input["host"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .ok_or("主机地址不能为空")?;
        let (host, is_new) = match existing {
            Some(host) => (host.clone(), false),
            None => {
                let id = input["id"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .map(String::from)
                    .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
                let proto = match input["protocol"].as_str() {
                    Some("rdp") => "rdp",
                    Some("vnc") => "vnc",
                    _ => "ssh",
                };
                let (default_port, default_user) = protocol_defaults(proto);
                let domain = input["domain"].as_str().unwrap_or("").trim();
                (
                    json!({
                        "id": id,
                        "name": input["name"].as_str().unwrap_or(host_field),
                        "host": host_field,
                        "protocol": proto,
                        "port": input["port"].as_i64().unwrap_or(default_port),
                        "username": input["username"].as_str().unwrap_or(default_user),
                        "domain": domain,
                        "authType": input["authType"].as_str().unwrap_or("password"),
                        "keyPath": "", "group": "", "tags": [], "opsNote": "",
                        "jumpIds": [], "initcmd": "", "sessionLog": "default",
                        "cloud": null, "createdAt": chrono::Utc::now().timestamp_millis(),
                        "password": "", "privateKey": "", "passphrase": ""
                    }),
                    true,
                )
            }
        };
        let mut host = host;
        if host["protocol"]
            .as_str()
            .filter(|s| !s.is_empty())
            .is_none()
        {
            host["protocol"] = json!("ssh");
        }
        if host["domain"].is_null() {
            host["domain"] = json!("");
        }
        // 运维备注是可选短文本字段：没有历史兼容包袱，缺省统一成空串。
        if host["opsNote"].is_null() {
            host["opsNote"] = json!("");
        }
        // Track a discovered name until the user edits it. Legacy/file-imported
        // names have no baseline and are always preserved on cloud refresh.
        if is_new
            && input["id"].as_str().filter(|id| !id.is_empty()).is_none()
            && !input["cloud"].is_null()
        {
            host["cloudImportedName"] = host["name"].clone();
        } else if preserve
            && host["cloudNameEdited"] != json!(true)
            && !host["cloudImportedName"].is_null()
            && host["name"] == host["cloudImportedName"]
            && !input["name"].is_null()
        {
            host["name"] = input["name"].clone();
            host["cloudImportedName"] = input["name"].clone();
        } else if !is_new && !preserve && !host["cloud"].is_null() && !input["name"].is_null() {
            host["cloudNameEdited"] = json!(true);
        }
        host["host"] = json!(host_field);
        if !preserve {
            for field in [
                "name", "port", "username", "authType", "group", "tags", "opsNote", "keyPath",
                "jumpIds", "initcmd",
            ] {
                if !input[field].is_null() {
                    host[field] = input[field].clone();
                }
            }
            if let Some(p) = input["protocol"].as_str() {
                host["protocol"] = json!(match p {
                    "rdp" => "rdp",
                    "vnc" => "vnc",
                    _ => "ssh",
                });
            }
            // VNC 主机的全部 vnc* 字段：白名单归一，缺省补默认值
            apply_vnc_fields(&mut host, input);
            if let Some(d) = input["domain"].as_str() {
                host["domain"] = json!(d.trim());
            }
            // 远程桌面帧率:0 = 不限,其余只接受 15/24/30/60 这几档,非法值按默认 30
            // 远程桌面显示/体验/网络三段:整对象透传,字段校验在 rdp.rs 解析时做
            for key in ["rdpDisplay", "rdpExperience", "rdpNetwork", "rdpLaunch"] {
                if input[key].is_object() {
                    host[key] = input[key].clone();
                }
            }
            if let Some(fps) = input["rdpFrameRate"].as_u64() {
                host["rdpFrameRate"] = json!(match fps {
                    0 | 15 | 24 | 30 | 60 => fps,
                    _ => 30,
                });
            }
            // 会话日志覆盖:default(跟随全局)/ always(总是自动记录)/ never(从不);
            // 非法值归一为 default,不报错 —— 编辑器之外的手改配置不该把保存卡死
            match input["sessionLog"].as_str() {
                Some("always") | Some("never") => {
                    host["sessionLog"] = input["sessionLog"].clone();
                }
                Some(_) | None => host["sessionLog"] = json!("default"),
            }
            // AI 访问策略:default / manual(只允许手动确认)/ deny(禁止);
            // 未传则保留原值,旧版编辑器保存时不会把策略冲掉
            match input["aiAccess"].as_str() {
                Some("manual") | Some("deny") => host["aiAccess"] = input["aiAccess"].clone(),
                Some(_) => host["aiAccess"] = json!("default"),
                None => {}
            }
        }
        if !input["cloud"].is_null() {
            host["cloud"] = input["cloud"].clone();
        }
        let clear = input["clearSecrets"].as_array();
        if !input["clearSecrets"].is_null() && clear.is_none() {
            return Err("clearSecrets 必须是凭据字段数组".into());
        }
        if let Some(fields) = clear {
            if fields
                .iter()
                .any(|f| !matches!(f.as_str(), Some("password" | "privateKey" | "passphrase")))
            {
                return Err("不能清除未知凭据字段".into());
            }
        }
        // 敏感字段:仅在提供非空值时更新
        for field in ["password", "privateKey", "passphrase"] {
            let plain = input[field].as_str().unwrap_or("");
            let cipher_field = format!("{}Enc", field);
            if clear
                .map(|fields| fields.iter().any(|f| f == field))
                .unwrap_or(false)
            {
                host[&cipher_field] = json!("");
                host.as_object_mut().unwrap().remove(field);
                if field == "privateKey" {
                    host["keyPath"] = json!("");
                }
            } else if !plain.is_empty()
                && (!preserve
                    || self
                        .dec(host[&cipher_field].as_str().unwrap_or(""))
                        .is_empty())
            {
                let path = format!("hosts.{}.{}", host["id"].as_str().unwrap_or(""), field);
                host[&cipher_field] = json!(self.enc(plain, &path));
            } else if is_new {
                host[format!("{}Enc", field)] = json!("");
            }
        }
        Ok(host)
    }

    /// 公开形态(不含明文凭据,带 hasPassword/passwordLen 等)
    pub fn public_host(&self, id: &str) -> Option<Value> {
        let data = self.data.lock().unwrap();
        let h = data["hosts"]
            .as_array()?
            .iter()
            .find(|h| h["id"] == *id)?
            .clone();
        let dec_stat = |f: &str| {
            let s = self.dec(h[format!("{}Enc", f)].as_str().unwrap_or(""));
            (!s.is_empty(), s.chars().count())
        };
        let (has_pw, pw_len) = dec_stat("password");
        let (has_key, _) = dec_stat("privateKey");
        let (has_pp, pp_len) = dec_stat("passphrase");
        let mut out = h.clone();
        if out["protocol"].as_str().filter(|s| !s.is_empty()).is_none() {
            out["protocol"] = json!("ssh");
        }
        if out["domain"].is_null() {
            out["domain"] = json!("");
        }
        out["hasPassword"] = json!(has_pw);
        out["passwordLen"] = json!(pw_len);
        out["hasKey"] = json!(has_key);
        out["hasPassphrase"] = json!(has_pp);
        out["passphraseLen"] = json!(pp_len);
        // Never leak either encrypted or legacy plaintext credentials over IPC.
        for f in [
            "password",
            "privateKey",
            "passphrase",
            "passwordEnc",
            "privateKeyEnc",
            "passphraseEnc",
        ] {
            out.as_object_mut().unwrap().remove(f);
        }
        Some(out)
    }

    pub fn list_hosts(&self) -> Vec<Value> {
        // 先克隆再算公开形态:public_host 会再拿锁,std Mutex 不可重入
        let hosts: Vec<Value> = {
            let data = self.data.lock().unwrap();
            data["hosts"].as_array().cloned().unwrap_or_default()
        };
        hosts
            .iter()
            .map(|h| {
                self.public_host(h["id"].as_str().unwrap_or(""))
                    .unwrap_or_else(|| h.clone())
            })
            .collect()
    }

    pub fn delete_host(&self, id: &str) -> Result<i64, String> {
        let mut data = self.data.lock().unwrap();
        let hosts = data["hosts"].as_array_mut().unwrap();
        let before = hosts.len() as i64;
        hosts.retain(|h| h["id"] != *id);
        let removed = before - hosts.len() as i64;
        for host in hosts {
            if let Some(jumps) = host["jumpIds"].as_array_mut() {
                jumps.retain(|jump| jump != id);
            }
        }
        drop(data);
        self.save()?;
        Ok(removed)
    }

    /// 批量删除:一次加锁、一次落盘,并清理跳板机对这种主机的悬空引用。
    /// 与 delete_host 的区别只是不重复写盘(100 台 = 1 次全量写而非 100 次)。
    pub fn delete_hosts(&self, ids: &[String]) -> Result<Value, String> {
        if ids.is_empty() {
            return Ok(json!({ "deleted": 0, "skipped": [] }));
        }
        let wanted: std::collections::HashSet<&str> = ids.iter().map(|s| s.as_str()).collect();
        let mut data = self.data.lock().unwrap();
        let hosts = data["hosts"].as_array_mut().ok_or("主机列表损坏")?;
        let before = hosts.len();
        let found: std::collections::HashSet<String> = hosts
            .iter()
            .filter_map(|h| h["id"].as_str())
            .filter(|id| wanted.contains(id))
            .map(String::from)
            .collect();
        hosts.retain(|h| {
            h["id"]
                .as_str()
                .map(|id| !wanted.contains(id))
                .unwrap_or(true)
        });
        let deleted = before - hosts.len();
        // 被删的主机可能还挂在别人的跳板链上:一并摘掉,且保持跳板图无环。
        if !found.is_empty() {
            for host in hosts.iter_mut() {
                if let Some(jumps) = host["jumpIds"].as_array_mut() {
                    jumps
                        .retain(|jump| jump.as_str().map(|id| !found.contains(id)).unwrap_or(true));
                }
            }
        }
        let skipped: Vec<Value> = ids
            .iter()
            .filter(|id| !found.contains(*id))
            .map(|id| json!({ "id": id, "reason": "主机不存在" }))
            .collect();
        drop(data);
        self.save()?;
        Ok(json!({ "deleted": deleted, "skipped": skipped }))
    }

    /// 重排主机顺序。顺序没有独立字段 —— 它就是 hosts 数组本身的次序
    /// (list_hosts 直接返回该数组,且没有任何逻辑依赖下标做持久化引用:
    /// 云端实例匹配用 provider+instanceId,跳板机引用用 id 字符串)。
    /// `ordered_ids` 里未出现的主机保持相对次序追加到末尾,保证不丢主机。
    pub fn reorder_hosts(&self, ordered_ids: &[String]) -> Result<usize, String> {
        let mut data = self.data.lock().unwrap();
        let hosts = data["hosts"].as_array().ok_or("主机列表损坏")?.clone();
        let mut by_id: std::collections::HashMap<&str, &Value> = std::collections::HashMap::new();
        for h in &hosts {
            if let Some(id) = h["id"].as_str() {
                by_id.insert(id, h);
            }
        }
        let mut out: Vec<Value> = Vec::with_capacity(hosts.len());
        let mut used: std::collections::HashSet<&str> = std::collections::HashSet::new();
        for id in ordered_ids {
            if let Some(host) = by_id.get(id.as_str()) {
                if used.insert(id.as_str()) {
                    out.push((*host).clone());
                }
            }
        }
        for h in &hosts {
            let keep = match h["id"].as_str() {
                Some(id) => !used.contains(id),
                None => true,
            };
            if keep {
                out.push(h.clone());
            }
        }
        let changed = out.len() == hosts.len()
            && out
                .iter()
                .zip(hosts.iter())
                .any(|(a, b)| a["id"] != b["id"]);
        data["hosts"] = json!(out);
        drop(data);
        if changed {
            self.save()?;
        }
        Ok(if changed { out.len() } else { 0 })
    }

    /// 批量更新分组 / 标签。一次加锁一次落盘 —— 循环调 save_host 会为每台主机
    /// 全量重写整份配置(含全部加密凭据),100 台即 100 次全量落盘。
    /// patch: { group?: string, addTags?: [string], removeTags?: [string] }
    /// 同一次调用里 add 先于 remove 应用,便于"打新标签并摘旧标签"。
    pub fn bulk_update_hosts(&self, ids: &[String], patch: &Value) -> Result<Value, String> {
        let group = patch["group"].as_str();
        let add_tags: Vec<String> = patch["addTags"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|t| t.as_str())
                    .map(str::trim)
                    .filter(|t| !t.is_empty())
                    .map(String::from)
                    .collect()
            })
            .unwrap_or_default();
        let remove_tags: Vec<String> = patch["removeTags"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|t| t.as_str())
                    .map(str::trim)
                    .filter(|t| !t.is_empty())
                    .map(String::from)
                    .collect()
            })
            .unwrap_or_default();
        if group.is_none() && add_tags.is_empty() && remove_tags.is_empty() {
            return Err("没有要更新的字段".into());
        }
        let wanted: std::collections::HashSet<&str> = ids.iter().map(|s| s.as_str()).collect();
        let mut data = self.data.lock().unwrap();
        let hosts = data["hosts"].as_array_mut().ok_or("主机列表损坏")?;
        let mut updated = 0;
        let mut found: std::collections::HashSet<String> = std::collections::HashSet::new();
        for host in hosts.iter_mut() {
            let id = match host["id"].as_str() {
                Some(id) if wanted.contains(id) => id.to_owned(),
                _ => continue,
            };
            found.insert(id);
            if let Some(g) = group {
                host["group"] = json!(g.trim());
            }
            if !add_tags.is_empty() || !remove_tags.is_empty() {
                let mut tags: Vec<String> = host["tags"]
                    .as_array()
                    .map(|a| {
                        a.iter()
                            .filter_map(|t| t.as_str())
                            .map(String::from)
                            .collect()
                    })
                    .unwrap_or_default();
                for t in &add_tags {
                    if !tags.iter().any(|x| x == t) {
                        tags.push(t.clone());
                    }
                }
                tags.retain(|t| !remove_tags.iter().any(|r| r == t));
                host["tags"] = json!(tags);
            }
            updated += 1;
        }
        let skipped: Vec<Value> = ids
            .iter()
            .filter(|id| !found.contains(*id))
            .map(|id| json!({ "id": id, "reason": "主机不存在" }))
            .collect();
        drop(data);
        if updated > 0 {
            self.save()?;
        }
        Ok(json!({ "updated": updated, "skipped": skipped }))
    }

    /// 克隆主机:副本**紧跟在原主机之后**,而不是追加到列表末尾 ——
    /// 侧栏与主机库里点「复制」后,新行应该就出现在眼皮底下。
    pub fn clone_host(&self, id: &str) -> Result<Value, String> {
        let full = self.host_full(id)?;
        let mut payload = full.clone();
        payload["id"] = json!(null);
        payload["name"] = json!(format!(
            "{} 副本",
            full["name"]
                .as_str()
                .unwrap_or_else(|| full["host"].as_str().unwrap_or(""))
        ));
        payload["cloud"] = json!(null);
        let created = self.save_host(&payload)?;
        // save_host 已 append 到末尾;这里把它挪到原主机身后。
        let new_id = created["id"].as_str().unwrap_or("").to_owned();
        if !new_id.is_empty() {
            let mut data = self.data.lock().unwrap();
            if let Some(hosts) = data["hosts"].as_array_mut() {
                if let Some(from) = hosts.iter().position(|h| h["id"] == json!(new_id)) {
                    let host = hosts.remove(from);
                    let at = hosts
                        .iter()
                        .position(|h| h["id"] == json!(id))
                        .map(|i| i + 1)
                        .unwrap_or(hosts.len());
                    hosts.insert(at, host);
                }
            }
            drop(data);
            self.save()?;
        }
        self.public_host(&new_id)
            .ok_or_else(|| "克隆后读取失败".to_string())
    }

    /// 导出主机(全量,密码与密钥路径都带)。测试与 CLI 用;界面走 `export_hosts_with`。
    pub fn export_hosts(&self) -> Result<Value, String> {
        self.export_hosts_scoped(&json!({ "mode": "all" }), None, true, true)
    }

    /// 导出主机。
    ///
    /// `scope` 两种形态:`{mode:"all"}` 全量、`{mode:"ids", ids:[...]}` 只导出指定主机。
    /// ids 模式会把被依赖的跳板机一并带进来(闭包)—— 子集导出首先得是一张自洽的图,
    /// 否则 `validate_jump_graph` 会因为引用不到跳板机而整批失败。
    ///
    /// `passphrase` 为 None 时只导出内置密钥保护的密码块;给出时走口令通道。
    /// `with_passwords` / `with_key_paths` 是界面上两个**互相独立**的开关。
    pub fn export_hosts_scoped(
        &self,
        scope: &Value,
        passphrase: Option<&str>,
        with_passwords: bool,
        with_key_paths: bool,
    ) -> Result<Value, String> {
        self.export_hosts_with(scope, passphrase, with_passwords, with_key_paths)
    }

    /// 导出主机。两个开关各自决定一件事,互不依赖:
    ///
    /// - `with_passwords`:写 `credentials` 块(只含 password),内置密钥或口令加密;
    /// - `with_key_paths`:`hosts[].keyPath` 原样写出,否则写空串。
    ///
    /// 私钥正文(pasted key / passphrase)不在任何开关的覆盖范围内 —— 界面上只承诺
    /// 「导出密钥文件路径」,要连正文一起备份得等第三个开关,这里不偷偷带。
    pub fn export_hosts_with(
        &self,
        scope: &Value,
        passphrase: Option<&str>,
        with_passwords: bool,
        with_key_paths: bool,
    ) -> Result<Value, String> {
        let wanted: Option<std::collections::HashSet<String>> =
            match scope["mode"].as_str().unwrap_or("all") {
                "all" => None,
                "ids" => {
                    let ids: Vec<String> = scope["ids"]
                        .as_array()
                        .map(|a| {
                            a.iter()
                                .filter_map(|v| v.as_str())
                                .filter(|s| !s.is_empty())
                                .map(String::from)
                                .collect()
                        })
                        .unwrap_or_default();
                    if ids.is_empty() {
                        return Err("请先选择要导出的主机".into());
                    }
                    Some(ids.into_iter().collect())
                }
                other => return Err(format!("未知的导出范围: {}", other)),
            };

        // 读锁只取数据,scrypt 派生在锁外 —— 与旧实现同样的理由:派生是秒级 CPU 操作,
        // 持锁会把其它所有命令一起卡住。
        let (hosts, creds, included_jumps) = {
            let data = self.data.lock().unwrap();
            let all: Vec<Value> = data["hosts"].as_array().cloned().unwrap_or_default();

            let mut keep: std::collections::HashSet<String> = match &wanted {
                None => all
                    .iter()
                    .filter_map(|h| h["id"].as_str().map(String::from))
                    .collect(),
                Some(ids) => ids.clone(),
            };
            if wanted.is_some() {
                // 跳板闭包:图是有限的,每一轮把"被选中主机引用到、但还没在集合里"的
                // 跳板机补进来,直到不再增长。
                loop {
                    let mut grew = false;
                    for h in &all {
                        let Some(id) = h["id"].as_str() else { continue };
                        if !keep.contains(id) {
                            continue;
                        }
                        if let Some(jumps) = h["jumpIds"].as_array() {
                            for jump in jumps {
                                if let Some(jid) = jump.as_str() {
                                    if !jid.is_empty() && keep.insert(jid.to_string()) {
                                        grew = true;
                                    }
                                }
                            }
                        }
                    }
                    if !grew {
                        break;
                    }
                }
            }
            let included_jumps = match &wanted {
                None => 0usize,
                Some(ids) => keep.len().saturating_sub(ids.len()),
            };

            let picked: Vec<&Value> = all
                .iter()
                .filter(|h| {
                    h["id"]
                        .as_str()
                        .map(|id| keep.contains(id))
                        .unwrap_or(false)
                })
                .collect();
            if picked.is_empty() {
                return Err("所选主机已不存在,请刷新主机库".into());
            }

            // 密钥路径:开关关着就写空串,不给「反正只是路径」这种默认。
            // keyPath 在新机大概率失效,却会让导进来的主机看起来配好了 keys —— 只在用户明确要时才带。
            let hosts: Vec<Value> = picked
                .iter()
                .map(|h| {
                    let key_path = if with_key_paths {
                        h["keyPath"].clone()
                    } else {
                        json!("")
                    };
                    let is_vnc = h["protocol"].as_str() == Some("vnc");
                    let mut out = json!({
                        "id": h["id"], "name": h["name"], "host": h["host"],
                        "protocol": h["protocol"].as_str().filter(|s| !s.is_empty()).unwrap_or("ssh"),
                        "port": h["port"], "username": h["username"],
                        "domain": h["domain"].as_str().unwrap_or(""),
                        "authType": h["authType"], "keyPath": key_path, "group": h["group"], "tags": h["tags"],
                        "opsNote": h["opsNote"].as_str().unwrap_or(""),
                        "jumpIds": h["jumpIds"], "initcmd": h["initcmd"], "cloud": h["cloud"],
                        "sessionLog": h["sessionLog"].as_str().unwrap_or("default"),
                        "aiAccess": h["aiAccess"].as_str().unwrap_or("default"),
                    });
                    // VNC 主机导出全部 vnc* 字段；SSH/RDP 导出结构保持原样零回归
                    if is_vnc {
                        out["vncAuth"] = h["vncAuth"].as_str().unwrap_or("ard").into();
                        out["vncSshTunnel"] = h["vncSshTunnel"].as_bool().unwrap_or(false).into();
                        out["vncQuality"] = h["vncQuality"].as_str().unwrap_or("auto").into();
                        out["vncColorDepth"] = h["vncColorDepth"].as_i64().unwrap_or(24).into();
                        out["vncClipboard"] = h["vncClipboard"].as_bool().unwrap_or(true).into();
                        out["vncViewOnly"] = h["vncViewOnly"].as_bool().unwrap_or(false).into();
                        out["vncScaleFit"] = h["vncScaleFit"].as_bool().unwrap_or(true).into();
                        out["vncRetina"] = h["vncRetina"].as_bool().unwrap_or(true).into();
                    }
                    out
                })
                .collect();
            // 凭据块只装密码:私钥正文与 passphrase 不归任何开关管,一律不写。
            let creds: Vec<Value> = if with_passwords {
                picked
                    .iter()
                    .map(|h| {
                        json!({
                            "id": h["id"], "host": h["host"], "port": h["port"], "username": h["username"],
                            "password": self.dec(h["passwordEnc"].as_str().unwrap_or("")),
                        })
                    })
                    .collect()
            } else {
                Vec::new()
            };
            (hosts, creds, included_jumps)
        };

        validate_jump_graph(&hosts)?;
        let (block, passwords_included) = if with_passwords {
            let plain = serde_json::to_string(&creds).map_err(|e| e.to_string())?;
            // 默认内置密钥(零输入);用户显式开了「用口令加密」才走口令通道。
            let block = match passphrase.filter(|p| !p.trim().is_empty()) {
                Some(pass) => json!({
                    "alg": CRED_ALG_PASS,
                    "blob": encrypt_with_passphrase(pass, plain.as_bytes())?,
                }),
                None => encrypt_builtin(plain.as_bytes())?,
            };
            (json!(block), true)
        } else {
            (Value::Null, false)
        };
        let out = json!({
            "app": "nebulashell", "version": 4,
            "exportedAt": chrono::Utc::now().to_rfc3339(),
            "hosts": hosts,
            // 非敏感字段明文;密码只在 credentials 里(内置密钥或口令加密)
            "passwordsIncluded": passwords_included,
            "keyPathsIncluded": with_key_paths,
            "credentials": block,
            // 只给调用方提示用,导入端忽略该字段
            "includedJumps": included_jumps,
        });
        Ok(out)
    }

    /// 解析导出文件:v1(明文内联)/ v2、v3(口令加密)/ v4(内置密钥加密)。
    ///
    /// 返回 (version, items, creds, legacy_plaintext)。v4 不需要口令;v2/v3 的
    /// credentials 是字符串,必须提供口令 —— 这条旧通道保留,否则老文件就废了。
    ///
    /// `allow_invalid` = 有坏行时不整份拒绝,而是把坏行挑出来交给调用方决定
    /// (预检要展示问题行;显式「只导有效行」时跳过它们)。默认 false 保持
    /// 「安全默认:整份拒绝」。
    fn parse_export(
        &self,
        text: &str,
        passphrase: Option<&str>,
        allow_invalid: bool,
    ) -> Result<ParsedExport, String> {
        let text = crate::host_io::strip_bom(text);
        if text.len() > crate::host_io::MAX_IMPORT_BYTES {
            return Err(crate::host_io::too_large_error(text.len()));
        }
        let parsed: Value =
            serde_json::from_str(text).map_err(|e| crate::host_io::json_error_message(&e))?;
        let version = parsed["version"].as_u64().unwrap_or(1);
        if version > 4 {
            return Err(format!(
                "该文件由更新版本导出(v{}),请升级 NebulaShell",
                version
            ));
        }
        let items = if parsed.is_array() {
            parsed.as_array().unwrap().clone()
        } else {
            parsed["hosts"]
                .as_array()
                .ok_or("文件格式不对:需要 { hosts: [...] } 或主机数组")?
                .clone()
        };
        // 逐行校验:必填/格式/文件内重复主机/跳板机引用。
        // 有任何问题就整份拒绝(全量回滚),并一次列出「第 X 行、字段 Y、原因 Z」。
        // 例外:`allow_invalid`(预检/用户已明确「只导有效行」)时把坏行挑出来,
        // 文件级问题(record == 0:空文件、超上限)仍然无条件整份拒绝。
        let issues = crate::host_io::validate_items(text, &items, version);
        let file_level = issues.iter().any(|i| i.record == 0);
        let mut invalid: std::collections::HashMap<usize, Vec<crate::host_io::ImportIssue>> =
            std::collections::HashMap::new();
        if !issues.is_empty() {
            if !allow_invalid || file_level {
                return Err(crate::host_io::format_issues(&issues));
            }
            for issue in &issues {
                invalid
                    .entry(issue.record.saturating_sub(1))
                    .or_default()
                    .push(issue.clone());
            }
        }

        let mut creds: std::collections::HashMap<String, Value> = std::collections::HashMap::new();
        let mut legacy_plaintext = false;
        let cred_value = &parsed["credentials"];
        if !cred_value.is_null() {
            let list: Vec<Value> = if let Some(alg) = cred_value["alg"].as_str() {
                match alg {
                    // 默认通道:内置密钥,零输入
                    CRED_ALG_V4 => {
                        let plain = decrypt_builtin(cred_value)?;
                        serde_json::from_slice(&plain)
                            .map_err(|_| "凭据内容解析失败".to_string())?
                    }
                    // 可选通道:用户口令(v4 里的口令块,结构与内置通道并存)
                    CRED_ALG_PASS => {
                        let pass = passphrase
                            .filter(|p| !p.is_empty())
                            .ok_or("NEEDS_PASSPHRASE")?;
                        let blob = cred_value["blob"].as_str().ok_or("凭据块损坏")?;
                        let plain = decrypt_with_passphrase(pass, blob)
                            .map_err(|_| "口令错误,或文件已损坏".to_string())?;
                        serde_json::from_slice(&plain)
                            .map_err(|_| "凭据内容解析失败(口令是否正确?)".to_string())?
                    }
                    other => {
                        return Err(format!(
                            "该文件使用了更新的加密方式({}),请升级 NebulaShell",
                            other
                        ))
                    }
                }
            } else if let Some(blob) = cred_value.as_str() {
                // v2/v3:旧口令通道
                let pass = passphrase
                    .filter(|p| !p.is_empty())
                    .ok_or("NEEDS_PASSPHRASE")?;
                let plain = decrypt_with_passphrase(pass, blob)
                    .map_err(|_| "口令错误,或文件已损坏".to_string())?;
                serde_json::from_slice(&plain)
                    .map_err(|_| "凭据内容解析失败(口令是否正确?)".to_string())?
            } else {
                return Err("凭据字段格式不正确".into());
            };
            for c in &list {
                let key = if version >= 3 {
                    c["id"].as_str().ok_or("凭据缺少主机 ID")?.to_owned()
                } else {
                    cred_key(c)
                };
                if creds.insert(key, c.clone()).is_some() {
                    return Err("凭据身份重复".into());
                }
            }
        }
        for item in &items {
            for f in ["password", "privateKey", "passphrase"] {
                if item[f].as_str().filter(|s| !s.is_empty()).is_some() {
                    legacy_plaintext = true;
                }
            }
        }
        Ok(ParsedExport {
            version,
            items,
            creds,
            legacy_plaintext,
            issues,
            invalid,
        })
    }

    /// 本地这台主机是否完全没有凭据(三个字段都为空)。
    fn local_creds_empty(&self, host: &Value) -> bool {
        ["password", "privateKey", "passphrase"].iter().all(|f| {
            self.dec(host[format!("{}Enc", f)].as_str().unwrap_or(""))
                .is_empty()
        })
    }

    /// 导入执行体。dry_run = 只分类、不落盘(预检)。
    /// `allow_partial` = 用户已明确「跳过问题行,只导入有效行」;默认 false 整份拒绝。
    fn import_run(
        &self,
        text: &str,
        passphrase: Option<&str>,
        decisions: Option<&Value>,
        dry_run: bool,
        allow_partial: bool,
    ) -> Result<Value, String> {
        // 预检必须能看见问题行,所以 dry_run 一律按「允许坏行」解析;写盘时才看
        // allow_partial。文件级错误(空文件/超上限)在两条路径上都会 Err。
        let parsed = self.parse_export(text, passphrase, dry_run || allow_partial)?;
        let ParsedExport {
            version,
            items,
            creds,
            legacy_plaintext,
            issues,
            invalid,
        } = parsed;
        let invalid_rows: Vec<Value> = issues
            .iter()
            .map(|issue| {
                let name = invalid
                    .get(&issue.record.saturating_sub(1))
                    .and_then(|_| items.get(issue.record.saturating_sub(1)))
                    .map(row_display_name)
                    .unwrap_or_default();
                issue.to_json(&name)
            })
            .collect();

        let mut data = self.data.lock().unwrap();
        let mut staged = data["hosts"].as_array().ok_or("主机列表损坏")?.clone();
        let mut remap: std::collections::HashMap<String, Value> = std::collections::HashMap::new();
        let mut claimed = std::collections::HashSet::new();
        let mut plans: Vec<(usize, usize, bool, String, String, bool)> = Vec::new(); // item_idx, idx, is_new, key, kind, overwrite
        let mut rows = Vec::new();
        let mut added = 0usize;
        // 结果行在循环里按文件顺序累积(含 result=invalid 的坏行),所以先声明。
        let mut result_rows: Vec<Value> = Vec::new();
        let mut invalid_count = 0usize;
        // 匹配索引建一次:预检(dry_run)与落盘共用同一套语义,不再每台扫全表(F-16)。
        let mut match_idx = MatchIndex::build(&staged);

        let decision_of = |key: &str| -> String {
            decisions
                .and_then(|d| d.get(key))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string()
        };

        for (item_idx, item) in items.iter().enumerate() {
            // 坏行:预检里作为「问题行」展示(kind=invalid,不可勾选),写盘时跳过并
            // 在结果行里记 result=invalid。跳板/凭据都不碰它。
            if let Some(errs) = invalid.get(&item_idx) {
                let key = item["id"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| cred_key(item));
                let name = row_display_name(item);
                if dry_run {
                    rows.push(json!({
                        "key": key,
                        "name": name,
                        "host": item["host"], "port": item["port"], "username": item["username"],
                        "group": item["group"],
                        "kind": "invalid",
                        "local": null,
                        "diff": [],
                        "hasCredentials": false,
                        "errors": errs.iter().map(|e| e.to_json(&row_display_name(item))).collect::<Vec<_>>(),
                    }));
                } else {
                    invalid_count += 1;
                    result_rows.push(json!({
                        "key": key,
                        "name": name,
                        "result": "invalid",
                        "reason": errs.first().map(|e| e.reason.clone()).unwrap_or_default(),
                    }));
                }
                continue;
            }

            let source = item["id"].as_str().filter(|id| !id.is_empty());
            let key = source
                .map(|s| s.to_string())
                .unwrap_or_else(|| cred_key(item));

            let by_source = source.and_then(|id| match_idx.by_source(id));
            let by_cloud = if by_source.is_some() {
                None
            } else {
                match_idx.by_cloud(&staged, &item["cloud"])?
            };
            let by_endpoint = if claimed.len() < staged.len() {
                match_idx.by_endpoint(item, &staged, &claimed)
            } else {
                None
            };
            let matched = if claimed.len() < staged.len() {
                by_source.or(by_cloud).or(by_endpoint)
            } else {
                by_source.or(by_cloud)
            };
            let matched = match matched {
                Some(i) if claimed.contains(&i) => None,
                other => other,
            };

            // 文件里这台主机是否带凭据
            let file_cred = {
                let ckey = if version >= 3 {
                    source.unwrap_or("").to_string()
                } else {
                    cred_key(item)
                };
                let block = creds.get(&ckey);
                let inline = ["password", "privateKey", "passphrase"]
                    .iter()
                    .any(|f| item[f].as_str().filter(|s| !s.is_empty()).is_some());
                inline
                    || block
                        .map(|c| {
                            ["password", "privateKey", "passphrase"]
                                .iter()
                                .any(|f| c[f].as_str().filter(|s| !s.is_empty()).is_some())
                        })
                        .unwrap_or(false)
            };

            let kind = match matched {
                None => "add",
                Some(i) => {
                    if !fields_identical(&staged[i], item) {
                        "conflict"
                    } else if self.local_creds_empty(&staged[i]) && file_cred {
                        "credOnly"
                    } else {
                        "identical"
                    }
                }
            };
            let decision = decision_of(&key);
            let overwrite = kind == "conflict" && decision == "overwrite";

            // 逐行排除(设计 D7):预览里取消勾选的新主机不创建。
            // 已存在的主机在写循环里按 decision == "skip" 跳过;新主机必须在建之前拦下,
            // 否则它已经被 push 进 staged,再 skip 也删不掉。
            if !dry_run && matched.is_none() && decision == "skip" {
                plans.push((item_idx, usize::MAX, true, key, kind.to_string(), false));
                continue;
            }

            let (idx, is_new) = match matched {
                Some(i) => {
                    claimed.insert(i);
                    (i, false)
                }
                None => {
                    if dry_run {
                        (usize::MAX, true)
                    } else {
                        let i = staged.len();
                        let mut payload = item.clone();
                        payload["id"] = json!(uuid::Uuid::new_v4().to_string());
                        payload["jumpIds"] = json!([]);
                        payload.as_object_mut().unwrap().remove("clearSecrets");
                        for f in ["password", "privateKey", "passphrase"] {
                            payload.as_object_mut().unwrap().remove(f);
                        }
                        let mut host = self.merge_host(&payload, None, false)?;
                        if let Some(src) = source {
                            host["importSourceId"] = json!(src);
                        }
                        staged.push(host);
                        // 新主机也要登记进索引:同一份文件里后续行可能要靠身份/端点
                        // 匹配到它(旧实现靠全表扫描天然看见)。
                        match_idx.add(i, &staged[i]);
                        added += 1;
                        (i, true)
                    }
                }
            };

            // 新主机也要占住 idx:同端点/同凭据的第二条不能被端点兜底误判成同一台,
            // 否则 plans 里两行指向同一个 staged 索引 → 导入图重复 ID。
            if !dry_run {
                claimed.insert(idx);
            }

            if dry_run {
                let local = matched.map(|i| {
                    json!({
                        "name": staged[i]["name"], "port": staged[i]["port"],
                        "username": staged[i]["username"], "group": staged[i]["group"],
                    })
                });
                let mut diff = Vec::new();
                if let Some(i) = matched {
                    if !same_str(&staged[i], item, "name") {
                        diff.push(format!(
                            "名称 {} / {}",
                            staged[i]["name"].as_str().unwrap_or(""),
                            item["name"].as_str().unwrap_or("")
                        ));
                    }
                    if !same_str(&staged[i], item, "host") {
                        diff.push(format!(
                            "地址 {} → {}",
                            staged[i]["host"].as_str().unwrap_or(""),
                            item["host"].as_str().unwrap_or("")
                        ));
                    }
                    if !same_enum(&staged[i], item, "protocol", "ssh") {
                        diff.push(format!(
                            "协议 {} → {}",
                            staged[i]["protocol"]
                                .as_str()
                                .unwrap_or("ssh")
                                .to_uppercase(),
                            item["protocol"].as_str().unwrap_or("ssh").to_uppercase()
                        ));
                    }
                    let def_port = {
                        let proto = item["protocol"]
                            .as_str()
                            .or_else(|| staged[i]["protocol"].as_str())
                            .unwrap_or("ssh");
                        protocol_defaults(proto).0
                    };
                    if !same_i64(&staged[i], item, "port", def_port) {
                        diff.push(format!(
                            "端口 {} → {}",
                            staged[i]["port"].as_i64().unwrap_or(def_port),
                            item["port"].as_i64().unwrap_or(def_port)
                        ));
                    }
                    if !same_str(&staged[i], item, "username") {
                        diff.push(format!(
                            "用户 {} → {}",
                            staged[i]["username"].as_str().unwrap_or(""),
                            item["username"].as_str().unwrap_or("")
                        ));
                    }
                    if !same_str(&staged[i], item, "domain") {
                        diff.push(format!(
                            "域 {} → {}",
                            text_or_none(&staged[i]["domain"]),
                            text_or_none(&item["domain"])
                        ));
                    }
                    if !same_str(&staged[i], item, "group") {
                        diff.push(format!(
                            "分组 {} → {}",
                            staged[i]["group"].as_str().unwrap_or("（空）"),
                            item["group"].as_str().unwrap_or("（空）")
                        ));
                    }
                    if !same_enum(&staged[i], item, "sessionLog", "default") {
                        diff.push(format!(
                            "会话日志 {} → {}",
                            staged[i]["sessionLog"].as_str().unwrap_or("default"),
                            item["sessionLog"].as_str().unwrap_or("default")
                        ));
                    }
                    if !same_enum(&staged[i], item, "aiAccess", "default") {
                        diff.push(format!(
                            "AI 访问 {} → {}",
                            staged[i]["aiAccess"].as_str().unwrap_or("default"),
                            item["aiAccess"].as_str().unwrap_or("default")
                        ));
                    }
                    // VNC 字段（与 fields_identical 一一对应）：仅改 VNC 参数也必须
                    // 让用户看到覆盖会改什么，否则 conflict 的 diff 会是空列表。
                    if !same_enum(&staged[i], item, "vncAuth", "ard") {
                        diff.push(format!(
                            "VNC 认证 {} → {}",
                            vnc_auth_label(&staged[i]["vncAuth"]),
                            vnc_auth_label(&item["vncAuth"])
                        ));
                    }
                    if !same_enum(&staged[i], item, "vncQuality", "auto") {
                        diff.push(format!(
                            "VNC 画质 {} → {}",
                            vnc_quality_label(&staged[i]["vncQuality"]),
                            vnc_quality_label(&item["vncQuality"])
                        ));
                    }
                    if !same_i64(&staged[i], item, "vncColorDepth", 24) {
                        diff.push(format!(
                            "VNC 色深 {} → {}",
                            staged[i]["vncColorDepth"].as_i64().unwrap_or(24),
                            item["vncColorDepth"].as_i64().unwrap_or(24)
                        ));
                    }
                    for (key, label, default) in [
                        ("vncSshTunnel", "VNC SSH 隧道", false),
                        ("vncClipboard", "VNC 剪贴板", true),
                        ("vncViewOnly", "VNC 只读", false),
                        ("vncScaleFit", "VNC 适应窗口", true),
                        ("vncRetina", "VNC Retina", true),
                    ] {
                        if !same_bool(&staged[i], item, key, default) {
                            diff.push(format!(
                                "{} {} → {}",
                                label,
                                bool_label(staged[i][key].as_bool().unwrap_or(default)),
                                bool_label(item[key].as_bool().unwrap_or(default))
                            ));
                        }
                    }
                    // F-07:merge_host 会连带覆盖认证方式/私钥路径/初始化命令/标签/跳板,
                    // 这些也必须出现在「覆盖后会发生什么」里,否则用户看不见。
                    if !same_str(&staged[i], item, "authType") {
                        diff.push(format!(
                            "认证方式 {} → {}",
                            auth_label(&staged[i]["authType"]),
                            auth_label(&item["authType"])
                        ));
                    }
                    if !same_str(&staged[i], item, "keyPath") {
                        diff.push(format!(
                            "私钥路径 {} → {}",
                            text_or_none(&staged[i]["keyPath"]),
                            text_or_none(&item["keyPath"])
                        ));
                    }
                    if !same_str(&staged[i], item, "initcmd") {
                        diff.push(format!(
                            "初始命令 {} → {}",
                            text_or_none(&staged[i]["initcmd"]),
                            text_or_none(&item["initcmd"])
                        ));
                    }
                    if !same_str(&staged[i], item, "opsNote") {
                        diff.push(format!(
                            "运维备注 {} → {}",
                            text_or_none(&staged[i]["opsNote"]),
                            text_or_none(&item["opsNote"])
                        ));
                    }
                    if item["tags"].is_array() && item["tags"] != staged[i]["tags"] {
                        diff.push(format!(
                            "标签 {} → {}",
                            list_summary(&staged[i]["tags"], ""),
                            list_summary(&item["tags"], "")
                        ));
                    }
                    if item["jumpIds"].is_array() && item["jumpIds"] != staged[i]["jumpIds"] {
                        diff.push(format!(
                            "跳板机 {} → {}",
                            list_summary(&staged[i]["jumpIds"], "台"),
                            list_summary(&item["jumpIds"], "台")
                        ));
                    }
                    if kind == "credOnly" {
                        diff.push("本地缺凭据,文件里带".into());
                    }
                }
                rows.push(json!({
                    "key": key,
                    "name": item["name"].as_str().unwrap_or(item["host"].as_str().unwrap_or("")),
                    "host": item["host"], "port": item["port"], "username": item["username"],
                    "group": item["group"],
                    "kind": kind,
                    "local": local,
                    "diff": diff,
                    "hasCredentials": file_cred,
                }));
                continue;
            }

            // 来源身份记录:即使第一次导入匹配到本地主机,也要记住文件里的 id,
            // 以后用户改 IP/用户名再导入凭据时不会再建一台新主机。
            if let Some(src) = source {
                remap.insert(src.to_owned(), staged[idx]["id"].clone());
                if staged[idx]["importSourceIds"].is_null() {
                    staged[idx]["importSourceIds"] = json!([]);
                }
                let ids = staged[idx]["importSourceIds"]
                    .as_array_mut()
                    .ok_or("导入身份记录损坏")?;
                if !ids.iter().any(|id| id == src) {
                    ids.push(json!(src));
                }
            }
            plans.push((item_idx, idx, is_new, key, kind.to_string(), overwrite));
        }

        if dry_run {
            let count = |k: &str| rows.iter().filter(|r| r["kind"] == k).count();
            return Ok(json!({
                "version": version,
                "legacyPlaintext": legacy_plaintext,
                "counts": {
                    "add": count("add"),
                    "credOnly": count("credOnly"),
                    "conflict": count("conflict"),
                    "identical": count("identical"),
                    "invalid": count("invalid"),
                },
                "rows": rows,
                // F-04/F-09:整份拒绝时调用方仍要能拿到结构化问题行,前端才可
                // 勾选「只导有效行」;没有问题时这两个字段分别是 false / []。
                "rejected": !issues.is_empty(),
                "code": if issues.is_empty() { Value::Null } else { json!("E_INVALID_PRESENT") },
                "message": if issues.is_empty() { Value::Null } else { json!(crate::host_io::format_issues(&issues)) },
                "invalidRows": invalid_rows,
            }));
        }

        let mut updated_hosts = std::collections::HashSet::new();
        let mut credential_hosts = std::collections::HashSet::new();
        let mut credentials_filled = 0;
        let mut overwritten = 0usize;
        let mut imported_graph = Vec::new();
        // allowPartial 时,坏行里的 id 不在 remap 里;被别的行当跳板引用时要给出
        // 「那一行本身校验失败」,而不是含糊的「悬空跳板机」。
        let invalid_ids: std::collections::HashSet<&str> = invalid
            .keys()
            .filter_map(|i| items.get(*i)?.get("id")?.as_str())
            .collect();

        for (item_idx, idx, is_new, key, kind, overwrite) in plans {
            let item = &items[item_idx];
            let decision = decision_of(&key);
            let skip = decision == "skip";
            // 本行在落盘阶段的告警(目前只有私钥写失败),随行进结果(F-15)。
            let mut warnings: Vec<String> = Vec::new();

            // 预览里被取消勾选的新主机:规划阶段就没有建,这里只记一条「跳过」
            if is_new && idx == usize::MAX {
                result_rows.push(json!({
                    "key": key,
                    "name": item["name"],
                    "result": "skipped",
                }));
                continue;
            }

            let mut jumps = Vec::new();
            if !item["jumpIds"].is_null() {
                for jump in item["jumpIds"].as_array().ok_or("跳板机列表格式不正确")? {
                    let src = jump.as_str().ok_or("跳板机 ID 无效")?;
                    let id = match remap.get(src) {
                        Some(id) => id.clone(),
                        None if invalid_ids.contains(src) => {
                            return Err(format!("跳板机 {} 所在的行校验失败,不能作为跳板导入", src))
                        }
                        None => return Err(format!("导入文件含悬空跳板机: {}", src)),
                    };
                    jumps.push(id);
                }
            }

            if overwrite {
                let merged = self.merge_host(item, Some(&staged[idx]), false)?;
                staged[idx] = merged;
                overwritten += 1;
            }
            if is_new || overwrite || kind == "conflict" {
                if !skip {
                    staged[idx]["jumpIds"] = json!(jumps);
                }
            } else if is_new {
                staged[idx]["jumpIds"] = json!(jumps);
            }

            let mut graph_host = staged[idx].clone();
            graph_host["jumpIds"] = json!(jumps);
            imported_graph.push(graph_host);

            let ckey = if version >= 3 {
                item["id"].as_str().unwrap_or("").to_owned()
            } else {
                cred_key(item)
            };
            let block = creds.get(&ckey);
            let mut wrote_cred = false;
            for field in ["password", "privateKey", "passphrase"] {
                let inline = item[field].as_str().filter(|s| !s.is_empty());
                let plain = inline
                    .or_else(|| block.and_then(|c| c[field].as_str()))
                    .unwrap_or("");
                if plain.is_empty() || skip {
                    continue;
                }
                let cipher = format!("{}Enc", field);
                let local_empty = self
                    .dec(staged[idx][&cipher].as_str().unwrap_or(""))
                    .is_empty();
                if is_new || overwrite || local_empty {
                    staged[idx][&cipher] = json!(self.enc(
                        plain,
                        &format!(
                            "hosts.{}.{}",
                            staged[idx]["id"].as_str().unwrap_or(""),
                            field
                        )
                    ));
                    wrote_cred = true;
                    credential_hosts.insert(idx);
                    if !is_new {
                        // 计数口径沿用旧版:按「补齐的字段数」而不是主机数
                        credentials_filled += 1;
                    }
                }
            }
            // 私钥文件:写入应用数据目录(0600),keyPath 指过去。
            // 只在新增/覆盖/本地没配 keyPath 时安装,避免把用户自己的路径顶掉。
            if !skip {
                if let Some(kf) = block.and_then(|c| c.get("keyFile")) {
                    let local_key_empty = staged[idx]["keyPath"]
                        .as_str()
                        .unwrap_or("")
                        .trim()
                        .is_empty();
                    if is_new || overwrite || local_key_empty {
                        if let Some(content) = kf["content"].as_str() {
                            let dir = self.dir.join("keys");
                            let raw = kf["name"].as_str().unwrap_or("id_key");
                            let name: String = raw.replace(['/', '\\'], "_");
                            let file = dir.join(format!(
                                "{}-{}",
                                staged[idx]["id"].as_str().unwrap_or("key"),
                                name
                            ));
                            // F-15:写私钥失败以前是静默的(`if write(...).is_ok()` 无 else),
                            // 结果行照样说「已导入」,用户以为私钥也带上了。现在按行记一条
                            // 告警(设计 §9.4 E_KEY_INSTALL),结果态与报告都能看见。
                            match std::fs::create_dir_all(&dir)
                                .and_then(|()| std::fs::write(&file, content))
                            {
                                Ok(()) => {
                                    #[cfg(unix)]
                                    {
                                        use std::os::unix::fs::PermissionsExt;
                                        let _ = std::fs::set_permissions(
                                            &file,
                                            std::fs::Permissions::from_mode(0o600),
                                        );
                                    }
                                    staged[idx]["keyPath"] = json!(file.to_string_lossy());
                                }
                                Err(e) => warnings.push(format!("私钥写入失败：{}({})", e, name)),
                            }
                        }
                    }
                }
            }
            if wrote_cred && !is_new {
                updated_hosts.insert(idx);
            }

            result_rows.push(json!({
                "key": key,
                "name": staged[idx]["name"],
                "result": if skip { "skipped" }
                          else if is_new { "written" }
                          else if overwrite { "overwritten" }
                          else if wrote_cred { "filled" }
                          else { "unchanged" },
                "warnings": warnings,
            }));
        }

        validate_jump_graph(&imported_graph)?;
        validate_jump_graph(&staged)?;

        // 写盘前备份当前主机库(明文密码/私钥/口令置空,但保留 *Enc 密文——恢复时凭据还能用)。
        let backup = {
            let dir = self.dir.join("backup");
            let _ = std::fs::create_dir_all(&dir);
            let path = dir.join(format!(
                "nebulashell-backup-{}.json",
                chrono::Local::now().format("%Y%m%d-%H%M%S")
            ));
            let snapshot = json!({
                "app": "nebulashell", "version": 4,
                "exportedAt": chrono::Utc::now().to_rfc3339(),
                "hosts": data["hosts"],
            });
            std::fs::write(
                &path,
                serde_json::to_string_pretty(&snapshot).unwrap_or_default(),
            )
            .ok()
            .map(|_| path.to_string_lossy().to_string())
        };
        // 备份不封顶会一直涨:本次备份确实落盘了,再删最旧的几份,只留最近 20 份。
        // 备份写失败时不清理——那正是最需要旧备份兜底的时候。
        let pruned = if backup.is_some() {
            self.prune_backups(Self::BACKUP_KEEP)
        } else {
            0
        };

        // F-05:先写盘成功再换内存。此前是「改内存 → save()?」,save 失败时
        // 磁盘没变但进程内已是导入后的状态,下一次任何 save() 都会把它落盘 -
        // 界面说的「本次没有写入任何主机」就不成立了。
        // 写盘与换内存都留在锁内:否则两个并发导入会各自基于同一旧快照规划,
        // 后写的一方把先写的一方覆盖掉(concurrent_import_of_same_file_creates_no_duplicates)。
        let next = {
            let mut d = (*data).clone();
            d["hosts"] = json!(staged);
            d
        };
        Self::write_data_at(&self.dir, &next)?;
        *data = next;

        Ok(json!({
            "added": added,
            "updated": updated_hosts.len(),
            "invalid": invalid_count,
            "skipped": items
                .len()
                .saturating_sub(added + updated_hosts.len() + overwritten.saturating_sub(updated_hosts.len()) + invalid_count),
            "withCredentials": credential_hosts.len(),
            "credentialsFilled": credentials_filled,
            "overwritten": overwritten,
            "legacyPlaintext": legacy_plaintext,
            "backup": backup,
            "backupPruned": pruned,
            "rows": result_rows,
        }))
    }

    /// 导入(默认策略:保留本地,只补缺失凭据)。保留旧签名:既有测试在用。
    pub fn import_hosts(&self, text: &str, passphrase: Option<&str>) -> Result<Value, String> {
        self.import_run(text, passphrase, None, false, false)
    }

    /// 预检:只分类,不写盘。
    ///
    /// 有坏行时**不**返回 Err,而是给出 `rejected: true` + 结构化的 `invalidRows`
    /// 和可预览的 `rows`(坏行 kind=invalid)。这样前端才能把问题行列出来,并让
    /// 用户明确选择「只导有效行」—— 默认仍是整份拒绝。
    pub fn inspect_hosts_detailed(
        &self,
        text: &str,
        passphrase: Option<&str>,
    ) -> Result<Value, String> {
        self.import_run(text, passphrase, None, true, false)
    }

    /// 旧签名:有坏行时把整段中文问题串作为错误返回(只给既有测试用;界面走 detailed 版本)。
    pub fn inspect_hosts(&self, text: &str, passphrase: Option<&str>) -> Result<Value, String> {
        let out = self.inspect_hosts_detailed(text, passphrase)?;
        if out["rejected"] == json!(true) {
            return Err(out["message"]
                .as_str()
                .unwrap_or("导入文件校验失败")
                .to_string());
        }
        Ok(out)
    }

    /// 按决策落盘。decisions = { "<row key>": "skip" | "overwrite" }
    pub fn apply_hosts(
        &self,
        text: &str,
        passphrase: Option<&str>,
        decisions: &Value,
    ) -> Result<Value, String> {
        self.apply_hosts_with(text, passphrase, decisions, false)
    }

    /// 按决策落盘,`allow_partial` 时跳过校验失败的行(结果行里记 result=invalid)。
    /// 默认 false:有坏行一律整份拒绝(安全默认)。
    pub fn apply_hosts_with(
        &self,
        text: &str,
        passphrase: Option<&str>,
        decisions: &Value,
        allow_partial: bool,
    ) -> Result<Value, String> {
        self.import_run(text, passphrase, Some(decisions), false, allow_partial)
    }

    pub fn get_settings(&self) -> Value {
        let data = self.data.lock().unwrap();
        let ai = &data["settings"]["ai"];
        let api_key = self.dec(ai["apiKeyEnc"].as_str().unwrap_or(""));
        let api_key_set = !api_key.is_empty();
        let api_key_len = api_key.chars().count();
        json!({
            "ai": {
                "provider": ai["provider"], "protocol": ai["protocol"], "baseUrl": ai["baseUrl"],
                "model": ai["model"], "models": ai["models"], "toolSupport": ai["toolSupport"],
                // 缺键/越界在这里收敛一次:手改配置文件也逃不掉(写端同样 clamp)
                "requestTimeoutSec": crate::ai::clamp_timeout_secs(ai["requestTimeoutSec"].as_i64()),
                // 会话历史上限同样是「读端兜底 + 写端钳制」：不在这里回传的话，
                // 设置页保存后前端读回 undefined，看起来就像没存上。
                "maxThreads": crate::ai_threads::clamp_max_threads(ai["maxThreads"].as_i64()),
                // 默认执行模式:读端同样兜底(手改配置/老配置也稳落 auto)
                "defaultExecMode": normalize_exec_mode(ai.get("defaultExecMode")),
                "apiKeySet": api_key_set,
                "apiKeyLen": api_key_len
            },
            "terminal": data["settings"]["terminal"].clone(),
            "openTempDir": data["settings"]["openTempDir"].clone(),
            // 设置页默认目录提示用(空 = 系统临时目录,与 open_temp_dir 的兜底一致)
            "openTempDirDefaultDir": std::env::temp_dir().to_string_lossy().to_string(),
            "sessionLog": data["settings"]["sessionLog"].clone(),
            // 自定义键位(动作名 → 键位数组);空对象 = 全部走内置默认
            "keybindings": data["settings"]["keybindings"].clone(),
            // 界面偏好(收藏主机 / 折叠的分组 / 列表密度)。旧配置文件没有该键时
            // 给默认值,避免前端拿到 null 后各处判空。
            "ui": if data["settings"]["ui"].is_object() {
                data["settings"]["ui"].clone()
            } else {
                json!({ "favoriteHostIds": [], "collapsedGroups": [], "hostDensity": "comfortable", "groupOrder": [] })
            },
            // 设置页默认目录提示用(实际取目录走 commands 的 default_log_dir,
            // 那里还要考虑测试模式隔离)
            "sessionLogDefaultDir": dirs::home_dir()
                .map(|h| h.join("NebulaShell-logs").to_string_lossy().to_string())
                .unwrap_or_default(),
            "snippets": data["snippets"].clone(),
            // 多账号云凭据:公开形态不回传 Secret,只给 keyId/是否已存/长度
            // (前端按实际长度渲染 • 掩码,与主机弹窗密钥显示规范一致;
            // 明文只在用户点眼睛时经 cloud:revealSecret 按需单取)
            "cloudAccounts": data["settings"]["cloudAccounts"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .iter()
                .map(|a| {
                    let secret_len = self.dec(a["secretEnc"].as_str().unwrap_or("")).len();
                    json!({
                        "id": a["id"], "label": a["label"], "vendor": a["vendor"],
                        "keyId": a["keyId"], "endpoint": a["endpoint"],
                        "secretSet": secret_len > 0,
                        "secretLen": secret_len,
                    })
                })
                .collect::<Vec<_>>(),
        })
    }

    /// 保存一个云账号(多 API Key)。带 id 即更新,否则新建。
    /// secret 为空表示保持原值不变(编辑但不重输密钥)。
    pub fn save_cloud_account(
        &self,
        id: &str,
        label: &str,
        vendor: &str,
        key_id: &str,
        secret: &str,
        endpoint: &str,
    ) -> Result<Value, String> {
        if key_id.trim().is_empty() {
            return Err("Key ID 不能为空".into());
        }
        let v = match vendor {
            "aliyun" => "aliyun",
            _ => "tencent",
        };
        let mut data = self.data.lock().unwrap();
        let accounts = data["settings"]["cloudAccounts"]
            .as_array_mut()
            .ok_or("云账号存储损坏")?;
        let existing = if id.is_empty() {
            None
        } else {
            accounts.iter().position(|a| a["id"] == json!(id))
        };
        match existing {
            Some(i) => {
                // 换厂商时必须重输 Secret:留空会沿用上一家的密钥,但那把密钥
                // 对新厂商必然无效(签名算法与凭据体系都不同),静默保留只会
                // 让"保存成功"变成下一次拉取的鉴权失败。
                if secret.is_empty() && accounts[i]["vendor"] != json!(v) {
                    return Err("更换厂商需重新填写 Secret".into());
                }
                accounts[i]["label"] = json!(label.chars().take(50).collect::<String>());
                accounts[i]["vendor"] = json!(v);
                accounts[i]["keyId"] = json!(key_id.trim());
                accounts[i]["endpoint"] = json!(endpoint.trim());
                if !secret.is_empty() {
                    accounts[i]["secretEnc"] = json!(self.enc(secret, "cloudAccounts.secret"));
                }
                Ok(json!({ "id": accounts[i]["id"] }))
            }
            None => {
                if secret.is_empty() {
                    return Err("请填写 Secret".into());
                }
                let new_id = uuid::Uuid::new_v4().to_string();
                accounts.push(json!({
                    "id": new_id,
                    "label": label.chars().take(50).collect::<String>(),
                    "vendor": v,
                    "keyId": key_id.trim(),
                    "secretEnc": self.enc(secret, "cloudAccounts.secret"),
                    "endpoint": endpoint.trim(),
                }));
                Ok(json!({ "id": new_id }))
            }
        }
    }

    pub fn delete_cloud_account(&self, id: &str) -> Result<i64, String> {
        let mut data = self.data.lock().unwrap();
        let accounts = data["settings"]["cloudAccounts"]
            .as_array_mut()
            .ok_or("云账号存储损坏")?;
        let before = accounts.len();
        accounts.retain(|a| a["id"] != json!(id));
        let removed = (before - accounts.len()) as i64;
        if removed > 0 {
            // P2: 清理主机对已删除账号的绑定引用，避免换号重新导入时因旧 accountId 导致实例被当成不同机器而重复创建
            if let Some(hosts) = data["hosts"].as_array_mut() {
                for h in hosts.iter_mut() {
                    if let Some(cloud) = h.get_mut("cloud") {
                        if cloud.get("accountId").and_then(|v| v.as_str()) == Some(id) {
                            cloud["accountId"] = json!(null);
                        }
                    }
                }
            }
        }
        Ok(removed)
    }

    /// 取某账号的明文凭据(仅后端内部使用,不经过 IPC 返回)
    pub fn cloud_account_creds(
        &self,
        id: &str,
    ) -> Result<(String, String, String, String), String> {
        let data = self.data.lock().unwrap();
        let a = data["settings"]["cloudAccounts"]
            .as_array()
            .ok_or("云账号存储损坏")?
            .iter()
            .find(|a| a["id"] == json!(id))
            .ok_or_else(|| "云账号不存在".to_string())?;
        Ok((
            a["keyId"].as_str().unwrap_or("").to_string(),
            self.dec(a["secretEnc"].as_str().unwrap_or("")),
            a["endpoint"].as_str().unwrap_or("").to_string(),
            a["vendor"].as_str().unwrap_or("tencent").to_string(),
        ))
    }

    /// 校验并规范化 sessionLog 设置里需要先验证的字段:
    /// 目录展开 `~` 并要求绝对路径,format 只接受 cast/text/raw。
    /// 返回可安全合并的键值(其余布尔键原样放行)。
    fn sanitize_session_log_patch(patch: &Value) -> Result<Value, String> {
        let Some(sl) = patch["sessionLog"].as_object() else {
            return Ok(json!(null));
        };
        let mut out = serde_json::Map::new();
        for key in ["auto", "timestamps", "includeScreen"] {
            if let Some(v) = sl.get(key) {
                if !v.is_null() {
                    out.insert(key.to_string(), json!(v.as_bool().unwrap_or(false)));
                }
            }
        }
        if let Some(v) = sl.get("dir") {
            if !v.is_null() {
                let raw = v.as_str().unwrap_or("").trim().to_string();
                let dir = if raw == "~" {
                    dirs::home_dir()
                        .map(|h| h.to_string_lossy().to_string())
                        .unwrap_or_default()
                } else if let Some(rest) = raw.strip_prefix("~/") {
                    match dirs::home_dir() {
                        Some(h) => h.join(rest).to_string_lossy().to_string(),
                        None => raw,
                    }
                } else {
                    raw
                };
                if !dir.is_empty() && !std::path::Path::new(&dir).is_absolute() {
                    return Err("录像目录必须是绝对路径".into());
                }
                out.insert("dir".to_string(), json!(dir));
            }
        }
        if let Some(v) = sl.get("format") {
            if !v.is_null() {
                match v.as_str() {
                    Some("text") | Some("raw") | Some("cast") => {
                        out.insert("format".to_string(), v.clone())
                    }
                    _ => return Err(
                        "录制格式只支持 cast（Asciicast 录像）、text（纯文本）或 raw（原始终端流）"
                            .into(),
                    ),
                };
            }
        }
        Ok(json!(out))
    }

    /// 校验并规范化 keybindings 补丁:动作名 → 键位 spec(单个字符串或数组)。
    /// 按项合并:有合法键位的项写入覆盖,null / 空数组 / 全是非法键位表示
    /// 恢复该项默认(从存储里删掉)。未提及的动作保持原样,避免其它调用方
    /// 传局部补丁时误清数据。
    /// 这里只做字符与长度层面的白名单——动作名是否有效、键位是否冲突属于
    /// 前端的语义校验(后端不认识命令注册表),只保证坏数据进不了磁盘。
    /// 返回 None 表示补丁里没有该分区。
    fn sanitize_keybindings_patch(patch: &Value) -> Option<Vec<(String, Option<Value>)>> {
        let kb = patch.get("keybindings")?.as_object()?;
        let mut out: Vec<(String, Option<Value>)> = Vec::new();
        for (action, raw) in kb.iter().take(200) {
            // 动作名形如 'tab.new' / 'session.log.folder'
            let valid_id = action.len() <= 64
                && action.starts_with(|c: char| c.is_ascii_lowercase())
                && action
                    .chars()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '.' || c == '-');
            if !valid_id {
                continue;
            }
            let list: Vec<&Value> = match raw {
                Value::Array(a) => a.iter().collect(),
                Value::Null => vec![],
                other => vec![other],
            };
            let mut specs: Vec<String> = Vec::new();
            for item in list {
                let Some(text) = item.as_str() else { continue };
                let spec = text.trim().to_lowercase();
                let ok = !spec.is_empty()
                    && spec.len() <= 40
                    && spec.chars().all(|c| {
                        c.is_ascii_lowercase() || c.is_ascii_digit() || "+-.,;'[]/=\\` ".contains(c)
                    });
                if ok && !specs.contains(&spec) {
                    specs.push(spec);
                }
                if specs.len() == 3 {
                    break;
                }
            }
            // 空结果 = 恢复默认(删除该覆盖项)
            out.push((action.clone(), (!specs.is_empty()).then(|| json!(specs))));
        }
        Some(out)
    }

    /// 终端调色板里合法的一格颜色:`#rgb`/`#rrggbb`/`#rrggbbaa` 或 `rgb(...)`/`rgba(...)`。
    /// 这些值会被前端原样交给 xterm(options.theme) 再写进 canvas 与内联样式,
    /// 所以后端只放行这两种形态,并且一律小写、去掉首尾空白。
    fn clean_term_color(raw: &str) -> Option<String> {
        let s = raw.trim();
        if let Some(hex) = s.strip_prefix('#') {
            let ok =
                matches!(hex.len(), 3 | 4 | 6 | 8) && hex.chars().all(|c| c.is_ascii_hexdigit());
            return ok.then(|| s.to_ascii_lowercase());
        }
        let lower = s.to_ascii_lowercase();
        let call = lower.starts_with("rgba(") || lower.starts_with("rgb(");
        if call && lower.ends_with(')') && lower.len() <= 40 {
            let open = lower.find('(')?;
            let inner = &lower[open + 1..lower.len() - 1];
            let ok = !inner.is_empty()
                && inner
                    .chars()
                    .all(|c| c.is_ascii_digit() || c == '.' || c == ',' || c == ' ' || c == '%');
            return ok.then(|| lower);
        }
        None
    }

    /// 自定义终端主题:白名单色键 + 每格颜色校验,背景/前景缺一不可。
    /// 非法项整条丢弃(返回 None),由调用方过滤,避免半个主题进配置。
    fn sanitize_custom_theme(item: &Value) -> Option<Value> {
        const COLOR_KEYS: [&str; 21] = [
            "background",
            "foreground",
            "cursor",
            "cursorAccent",
            "selectionBackground",
            "black",
            "red",
            "green",
            "yellow",
            "blue",
            "magenta",
            "cyan",
            "white",
            "brightBlack",
            "brightRed",
            "brightGreen",
            "brightYellow",
            "brightBlue",
            "brightMagenta",
            "brightCyan",
            "brightWhite",
        ];
        let id = item.get("id")?.as_str()?.trim();
        let name = item.get("name")?.as_str()?.trim();
        // 名称按字符数限长:前端 maxlength=32 也是字符数。按 UTF-8 字节数算会把
        // 11 个汉字以上(33 字节)但仍在 32 字符内的合法主题名整条静默丢弃。
        // id 与 palette 同口径(字母数字与 -/_),避免带引号的 id 混进属性位。
        if id.is_empty()
            || id.chars().count() > 48
            || !id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
            || name.is_empty()
            || name.chars().count() > 32
        {
            return None;
        }
        let colors = item.get("colors")?.as_object()?;
        let mut cleaned = serde_json::Map::new();
        for key in COLOR_KEYS {
            if let Some(raw) = colors.get(key).and_then(Value::as_str) {
                if let Some(token) = Self::clean_term_color(raw) {
                    cleaned.insert(key.to_string(), json!(token));
                }
            }
        }
        if !cleaned.contains_key("background") || !cleaned.contains_key("foreground") {
            return None;
        }
        let kind = match item.get("kind").and_then(Value::as_str) {
            Some("light") => "light",
            _ => "dark",
        };
        Some(json!({ "id": id, "name": name, "kind": kind, "colors": cleaned }))
    }

    pub fn save_settings(&self, patch: &Value) -> Result<Value, String> {
        let session_log = Self::sanitize_session_log_patch(patch)?;
        let keybindings = Self::sanitize_keybindings_patch(patch);
        let mut data = self.data.lock().unwrap();
        if let Some(snips) = patch["snippets"].as_array() {
            let cleaned: Vec<Value> = snips
                .iter()
                .filter(|s| !s["name"].as_str().unwrap_or("").trim().is_empty())
                .map(|s| {
                    let mut item = json!({
                        "name": s["name"].as_str().unwrap_or("").trim().chars().take(50).collect::<String>(),
                        "cmd": s["cmd"].as_str().unwrap_or("").chars().take(2000).collect::<String>()
                    });
                    // 参数模板开关按条显式持久化;旧数据缺字段时前端按命令内容推断,
                    // 因此只有调用方明确给了布尔值才写入该字段。
                    if let Some(p) = s.get("parameterized").and_then(Value::as_bool) {
                        item["parameterized"] = json!(p);
                    }
                    item
                })
                .collect();
            data["snippets"] = json!(cleaned);
        }
        if let Some(t) = patch["terminal"].as_object() {
            let term = &mut data["settings"]["terminal"];
            if let Some(v) = t.get("fontSize") {
                let n = v.as_f64().unwrap_or(12.0).clamp(10.0, 20.0);
                term["fontSize"] = json!(n);
            }
            if let Some(v) = t.get("scrollback") {
                // 上限 20000:回滚缓冲是终端侧内存的主要可调项(实测 5k→50k
                // 让 WebContent footprint 增加约 105MB),上限收窄避免一键拉满。
                let n = v.as_f64().unwrap_or(2000.0).clamp(1000.0, 20000.0);
                term["scrollback"] = json!(n);
            }
            if let Some(v) = t.get("theme") {
                if ["nebula", "light"].contains(&v.as_str().unwrap_or("")) {
                    term["theme"] = v.clone();
                }
            }
            // 行内 Ghost Text 补全(默认开):只有一个布尔,不做额外校验
            if let Some(v) = t.get("inlineSuggest").and_then(|v| v.as_bool()) {
                term["inlineSuggest"] = json!(v);
            }
            // 终端配色:follow / 内置预设 id / 自定义主题 id。后端不认识预设表
            // (它属于前端注册表),这里只卡字符集与长度;未知 id 前端会回落 follow。
            if let Some(v) = t.get("palette").and_then(Value::as_str) {
                let id = v.trim();
                let ok = !id.is_empty()
                    && id.len() <= 48
                    && id
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
                if ok {
                    term["palette"] = json!(id);
                }
            }
            // 字体栈:去掉控制字符、限 200 字符。空串 = 系统默认等宽(前端自己兜底)。
            if let Some(v) = t.get("fontFamily").and_then(Value::as_str) {
                let stack: String = v.chars().filter(|c| !c.is_control()).take(200).collect();
                term["fontFamily"] = json!(stack.trim());
            }
            // 自定义主题:逐条校验,坏条目丢弃;空数组是合法值(用户删光了自定义主题)。
            if let Some(arr) = t.get("customThemes").and_then(Value::as_array) {
                let mut kept: Vec<Value> = Vec::new();
                for item in arr.iter().take(32) {
                    if let Some(theme) = Self::sanitize_custom_theme(item) {
                        if kept.iter().all(|e| e["id"] != theme["id"]) {
                            kept.push(theme);
                        }
                    }
                }
                term["customThemes"] = json!(kept);
            }
        }
        // 双击打开临时目录:trim 后存;留空表示恢复默认(系统临时目录)
        if let Some(v) = patch["openTempDir"].as_str() {
            data["settings"]["openTempDir"] = json!(v.trim());
        }
        // 会话日志:先经 sanitize(见上),null 表示未传该分区
        if !session_log.is_null() {
            for (key, value) in session_log.as_object().unwrap() {
                data["settings"]["sessionLog"][key] = value.clone();
            }
        }
        // 自定义键位:按项合并,null/空 = 恢复该项默认(删掉覆盖项)。
        if let Some(kb) = keybindings {
            for (action, value) in kb {
                match value {
                    Some(specs) => data["settings"]["keybindings"][&action] = specs,
                    None => {
                        if let Some(map) = data["settings"]["keybindings"].as_object_mut() {
                            map.remove(&action);
                        }
                    }
                }
            }
        }
        // 界面偏好:逐键按白名单清洗后合并。数组去重并限长(收藏/折叠都是 UI 状态,
        // 无限增长只会让配置变大);hostDensity 只接受两个合法值,其余归一为默认。
        if let Some(ui) = patch["ui"].as_object() {
            if data["settings"]["ui"].is_null() || !data["settings"]["ui"].is_object() {
                data["settings"]["ui"] = json!({ "favoriteHostIds": [], "collapsedGroups": [], "customGroups": [], "groupOrder": [], "hostDensity": "comfortable" });
            }
            for key in [
                "favoriteHostIds",
                "collapsedGroups",
                "customGroups",
                "groupOrder",
            ] {
                if let Some(arr) = ui.get(key).and_then(Value::as_array) {
                    let mut seen = std::collections::HashSet::new();
                    let cleaned: Vec<Value> = arr
                        .iter()
                        .filter_map(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .filter(|s| seen.insert((*s).to_owned()))
                        .take(2000)
                        .map(|s| json!(s))
                        .collect();
                    data["settings"]["ui"][key] = json!(cleaned);
                }
            }
            if let Some(v) = ui.get("hostDensity") {
                let density = match v.as_str() {
                    Some("compact") => "compact",
                    _ => "comfortable",
                };
                data["settings"]["ui"]["hostDensity"] = json!(density);
            }
        }
        if let Some(ai) = patch["ai"].as_object() {
            let out = &mut data["settings"]["ai"];
            let normalize = |value: &Value| {
                value
                    .as_str()
                    .unwrap_or("")
                    .trim()
                    .trim_end_matches('/')
                    .to_owned()
            };
            let endpoint_changed = ai
                .get("baseUrl")
                .filter(|v| !v.is_null())
                .map(|url| normalize(url) != normalize(&out["baseUrl"]))
                .unwrap_or(false)
                || ai
                    .get("protocol")
                    .filter(|v| !v.is_null())
                    .map(|protocol| {
                        protocol.as_str().unwrap_or("openai")
                            != out["protocol"].as_str().unwrap_or("openai")
                    })
                    .unwrap_or(false);
            if ai
                .get("clearApiKey")
                .and_then(Value::as_bool)
                .unwrap_or(false)
                || endpoint_changed
            {
                out["apiKeyEnc"] = json!("");
                out.as_object_mut().unwrap().remove("apiKey");
            }
            for k in ["provider", "protocol", "baseUrl", "model"] {
                if let Some(v) = ai.get(k) {
                    if !v.is_null() {
                        out[k] = v.clone();
                    }
                }
            }
            // 已勾选的可用模型(对象数组,含 name/ownedBy/created)。空数组是合法值,
            // 表示"用户把勾选全取消了",不能用 is_null 判断后跳过。
            if let Some(v) = ai.get("models") {
                if let Some(arr) = v.as_array() {
                    out["models"] = json!(arr);
                }
            }
            // 各模型是否支持工具调用(键为 "baseUrl::model"),由前端探测后回写。
            if let Some(v) = ai.get("toolSupport").filter(|v| v.is_object()) {
                out["toolSupport"] = v.clone();
            }
            // 请求空闲超时(秒):白名单里没登记的字段会被静默丢弃,这个键必须显式处理。
            if let Some(n) = ai.get("requestTimeoutSec").and_then(Value::as_i64) {
                out["requestTimeoutSec"] = json!(crate::ai::clamp_timeout_secs(Some(n)));
            }
            // 会话历史上限:同样走白名单,并在写入时钳到 20..=500(缺省 100)。
            // 漏掉这个键会让设置页改了 maxThreads 也被静默丢弃,前后端上限各自为政。
            if let Some(v) = ai.get("maxThreads") {
                let raw = v.as_i64();
                out["maxThreads"] = json!(crate::ai_threads::clamp_max_threads(raw));
            }
            // 默认执行模式:白名单必须显式登记,否则设置页保存后静默丢弃。
            if let Some(v) = ai.get("defaultExecMode").filter(|v| !v.is_null()) {
                out["defaultExecMode"] = json!(normalize_exec_mode(Some(v)));
            }
            if let Some(v) = ai.get("apiKey") {
                let plain = v.as_str().unwrap_or("");
                if !plain.is_empty()
                    && !ai
                        .get("clearApiKey")
                        .and_then(Value::as_bool)
                        .unwrap_or(false)
                {
                    out["apiKeyEnc"] = json!(self.enc(plain, "settings.ai.apiKey"));
                }
            }
        }
        drop(data);
        self.save().ok();
        Ok(self.get_settings())
    }

    pub fn list_fingerprints_for_test(&self) -> Vec<Value> {
        let data = self.data.lock().unwrap();
        data["knownHosts"]
            .as_object()
            .map(|m| m.iter().map(|(k, v)| json!({ "id": k, "fp": v })).collect())
            .unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_dir(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "nebula-config-test-{}-{}-{}",
            tag,
            std::process::id(),
            nanos
        ));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn ai_default_exec_mode_defaults_to_auto_and_roundtrips() {
        let store = Store::load_plain(tmp_dir("exec-default"));
        let s = store.get_settings();
        assert_eq!(s["ai"]["defaultExecMode"], json!("auto"), "缺省必须为 auto");
        for mode in ["manual", "auto", "full"] {
            let s = store
                .save_settings(&json!({ "ai": { "defaultExecMode": mode } }))
                .unwrap();
            assert_eq!(
                s["ai"]["defaultExecMode"],
                json!(mode),
                "白名单必须落盘 {mode}"
            );
            let reloaded = Store::load_plain(store.dir.clone()).get_settings();
            assert_eq!(
                reloaded["ai"]["defaultExecMode"],
                json!(mode),
                "重启读回 {mode}"
            );
        }
        // 非法值写端归一为 auto,不能静默保留脏字符串
        let s = store
            .save_settings(&json!({ "ai": { "defaultExecMode": "yolo" } }))
            .unwrap();
        assert_eq!(s["ai"]["defaultExecMode"], json!("auto"));
        let _ = std::fs::remove_dir_all(&store.dir);
    }

    #[test]
    fn ai_default_exec_mode_load_normalizes_legacy_and_invalid_values() {
        let dir = tmp_dir("exec-legacy");
        std::fs::create_dir_all(&dir).unwrap();
        let legacy = json!({
            "version": 1, "hosts": [], "snippets": [], "forwards": [], "bookmarks": [], "history": [],
            "knownHosts": {},
            "settings": { "ai": { "provider": "custom", "protocol": "openai", "baseUrl": "", "model": "m1", "models": [] } }
        });
        std::fs::write(
            dir.join("nebulashell-config.json"),
            serde_json::to_string_pretty(&legacy).unwrap(),
        )
        .unwrap();
        let s = Store::load_plain(dir.clone()).get_settings();
        assert_eq!(
            s["ai"]["defaultExecMode"],
            json!("auto"),
            "老配置缺键补 auto"
        );

        let mut bogus = legacy.clone();
        bogus["settings"]["ai"]["defaultExecMode"] = json!("bogus");
        std::fs::write(
            dir.join("nebulashell-config.json"),
            serde_json::to_string_pretty(&bogus).unwrap(),
        )
        .unwrap();
        let s = Store::load_plain(dir.clone()).get_settings();
        assert_eq!(s["ai"]["defaultExecMode"], json!("auto"), "未知值回落 auto");

        let mut manual = legacy;
        manual["settings"]["ai"]["defaultExecMode"] = json!("manual");
        std::fs::write(
            dir.join("nebulashell-config.json"),
            serde_json::to_string_pretty(&manual).unwrap(),
        )
        .unwrap();
        let s = Store::load_plain(dir.clone()).get_settings();
        assert_eq!(s["ai"]["defaultExecMode"], json!("manual"), "合法老值保留");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
