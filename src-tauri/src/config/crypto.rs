// 凭据加密:本机 AES-256-GCM 与导出文件的 scrypt / 内置密钥加解密。
use super::Store;
use serde_json::{json, Value};

// ===== 凭据加密 =====
// 设计取舍:不用 keyring 作为主存储。
// 原因:keyring 在未签名/无 entitlements 的 macOS 进程中 set_password+get_password 均返回 Ok,
// 但条目只存在于进程内的临时 keychain,进程结束即丢失 —— 表现为"密码保存成功却失效"。
// 改为:本地文件 AES-256-GCM 加密,密钥由 机器标识 + 用户 + 应用盐 经 SHA-256 派生。
// 该方案无需系统授权、跨会话稳定；写入失败时直接返回错误阻止降级为可逆编码，
// 仅在读取侧保留历史 'plain:' 格式的只读兼容解密能力。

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

pub(super) fn decrypt_with_passphrase(passphrase: &str, b64: &str) -> Result<Vec<u8>, String> {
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
    // 防止恶意/损坏导入文件的超大 scrypt 成本因子触发 OOM 或长时间阻塞（合法导出默认 log_n=15, r=8, p=1 => 32 MiB）。
    const MAX_SCRYPT_LOG_N: u8 = 18;
    const MAX_SCRYPT_R: u32 = 32;
    const MAX_SCRYPT_P: u32 = 16;
    const MAX_SCRYPT_MEM_BYTES: u64 = 256 * 1024 * 1024;
    let mem_bytes = 128u64
        .checked_mul(u64::from(r))
        .and_then(|v| v.checked_shl(u32::from(log_n)));
    if log_n == 0
        || log_n > MAX_SCRYPT_LOG_N
        || r == 0
        || r > MAX_SCRYPT_R
        || p == 0
        || p > MAX_SCRYPT_P
        || mem_bytes.map_or(true, |m| m > MAX_SCRYPT_MEM_BYTES)
    {
        return Err("凭据块加密参数超出安全范围".into());
    }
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
pub(super) const CRED_ALG_V4: &str = "builtin-aes-256-gcm/v1";
/// 可选口令通道:alg 是版本兼容的分派键,写端选哪条,读端都各自有实现。
/// 口令丢失 = 文件里的凭据永久不可解(没有找回入口),这点必须在 UI 上讲清楚。
pub(super) const CRED_ALG_PASS: &str = "passphrase-scrypt/v1";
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

pub(super) fn encrypt_builtin(plain: &[u8]) -> Result<Value, String> {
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

pub(super) fn decrypt_builtin(block: &Value) -> Result<Vec<u8>, String> {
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

fn enc_with<F>(plain: &str, encrypt_fn: F) -> Result<String, String>
where
    F: FnOnce(&str) -> Result<String, String>,
{
    if plain.is_empty() {
        return Ok(String::new());
    }
    let b64 = encrypt_fn(plain).map_err(|e| format!("凭据加密失败，已拒绝降级保存: {e}"))?;
    Ok(format!("aes:{}", b64))
}

impl Store {
    /// 加密凭据并产出 `aes:` 密文；空串返回空串（合法无密码主机）。
    /// 加密失败时直接返回 `Err`，绝不静默降级写入可逆 `plain:` 编码。
    pub fn enc(&self, plain: &str) -> Result<String, String> {
        #[cfg(test)]
        if self.fail_encrypt.load(std::sync::atomic::Ordering::SeqCst) {
            return enc_with(plain, |_| Err("模拟加密器不可用".into()));
        }
        enc_with(plain, aes_encrypt)
    }

    /// 严格解密：明确区分「凭据为空/不存在（`Ok(None)`）」、「解密成功（`Ok(Some(plain))`）」
    /// 与「密文损坏/旧格式不可读（`Err(reason)`）」。
    /// 保留对历史 `plain:` 格式的只读兼容解密能力，不再新写入 `plain:`。
    pub fn dec_checked(&self, cipher: &str) -> Result<Option<String>, String> {
        if cipher.is_empty() {
            return Ok(None);
        }
        // aes: 主格式
        if let Some(b64) = cipher.strip_prefix("aes:") {
            return aes_decrypt(b64)
                .map(Some)
                .map_err(|e| format!("凭据解密失败（密文损坏或本机密钥不匹配）: {e}"));
        }
        // plain: 历史版本只读兼容格式
        if let Some(b64) = cipher.strip_prefix("plain:") {
            use base64::Engine;
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(b64)
                .map_err(|e| format!("历史 plain: 凭据解码失败: {e}"))?;
            let plain = String::from_utf8(bytes)
                .map_err(|e| format!("历史 plain: 凭据 UTF-8 损坏: {e}"))?;
            return Ok(Some(plain));
        }
        // enc: 旧版系统钥匙串格式（已不再支持）
        if cipher.starts_with("enc:") {
            return Err("旧版系统钥匙串凭据（enc:）已无法读取，请重新输入并保存凭据".into());
        }
        Err("凭据密文格式损坏或不受支持".into())
    }

    /// 解密凭据供列表/展示路径使用：空凭据返回空串；损坏或无法解密时记录明确错误日志并返回空串，
    /// 避免单台主机凭据损坏阻断整个主机列表或设置页加载。
    pub fn dec(&self, cipher: &str) -> String {
        match self.dec_checked(cipher) {
            Ok(Some(plain)) => plain,
            Ok(None) => String::new(),
            Err(e) => {
                eprintln!("[store] {e}");
                String::new()
            }
        }
    }
}
