use super::MAX_IMPORT_BYTES;

/// 去掉 UTF-8 BOM。BOM 会让 serde_json 在「第 1 行第 1 列」报错,
/// 而 Windows 记事本另存为 UTF-8 时默认带 BOM —— 必须兼容。
pub fn strip_bom(text: &str) -> &str {
    text.strip_prefix('\u{feff}').unwrap_or(text)
}

pub fn too_large_error(bytes: usize) -> String {
    format!(
        "导入文件过大（{:.1} MB），单次上限 {} MB，请拆分文件后分批导入",
        bytes as f64 / (1024.0 * 1024.0),
        MAX_IMPORT_BYTES / (1024 * 1024)
    )
}

/// 把读到的字节解码成文本,所有失败都带可执行的原因。
pub fn decode_import_bytes(path: &str, bytes: &[u8]) -> Result<String, String> {
    if bytes.len() > MAX_IMPORT_BYTES {
        return Err(too_large_error(bytes.len()));
    }
    if bytes.starts_with(&[0xFF, 0xFE]) {
        return decode_utf16(path, &bytes[2..], true);
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        return decode_utf16(path, &bytes[2..], false);
    }
    let text = match std::str::from_utf8(bytes) {
        Ok(t) => t,
        Err(e) => {
            // 无 BOM 的 UTF-16(Xshell 早期版本会这么存):只有 UTF-8 解不开、
            // 且 NUL 字节严格落在奇/偶位时按 UTF-16 重解码,否则照旧报错。
            if let Some(little_endian) = sniff_utf16_without_bom(bytes) {
                return decode_utf16(path, bytes, little_endian);
            }
            return Err(format!(
                "文件「{}」不是 UTF-8 编码（第 {} 字节无法解码），请另存为 UTF-8 或 UTF-16 后重试",
                file_name(path),
                e.valid_up_to() + 1
            ));
        }
    };
    Ok(strip_bom(text).to_string())
}

/// 无 BOM UTF-16 嗅探:ASCII 为主的文本在 UTF-16 里一半字节是 0。
/// 返回 `Some(true)` = LE,`Some(false)` = BE;不像 UTF-16 就返回 None。
fn sniff_utf16_without_bom(bytes: &[u8]) -> Option<bool> {
    if bytes.len() < 4 || bytes.len() % 2 != 0 {
        return None;
    }
    let pairs = bytes.len() / 2;
    let (mut odd_nul, mut even_nul) = (0usize, 0usize);
    for (i, byte) in bytes.iter().enumerate() {
        if *byte == 0 {
            if i % 2 == 0 {
                even_nul += 1;
            } else {
                odd_nul += 1;
            }
        }
    }
    // 只要 5% 以上的字符高位是 NUL 就够判断(Xshell 的 INI 里几乎全是 ASCII)。
    let threshold = (pairs / 20).max(1);
    if odd_nul >= threshold && even_nul * 10 < odd_nul {
        Some(true)
    } else if even_nul >= threshold && odd_nul * 10 < even_nul {
        Some(false)
    } else {
        None
    }
}

fn decode_utf16(path: &str, bytes: &[u8], little_endian: bool) -> Result<String, String> {
    if bytes.len() % 2 != 0 {
        return Err(format!(
            "文件「{}」是 UTF-16 编码但字节数为奇数，文件可能已损坏",
            file_name(path)
        ));
    }
    let units: Vec<u16> = bytes
        .chunks_exact(2)
        .map(|pair| {
            if little_endian {
                u16::from_le_bytes([pair[0], pair[1]])
            } else {
                u16::from_be_bytes([pair[0], pair[1]])
            }
        })
        .collect();
    String::from_utf16(&units)
        .map(|s| strip_bom(&s).to_string())
        .map_err(|_| {
            format!(
                "文件「{}」的 UTF-16 内容包含无效字符，文件可能已损坏",
                file_name(path)
            )
        })
}

pub(super) fn file_name(path: &str) -> String {
    std::path::Path::new(path)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| path.to_string())
}

/// 读一次导入文件得到的全部东西:解码后的文本、原始字节(算指纹用)、指纹。
/// `inspect` 与 `apply` 各自读一次文件,靠 `digest` 把两次读数钉在一起(F-04)。
pub struct ImportSource {
    /// 解码后的文本(已去 BOM),解析与校验都用它。
    pub text: String,
    /// 原始文件字节。指纹必须基于磁盘上的字节,不能基于解码结果。
    pub bytes: Vec<u8>,
    /// 内容指纹:`sha256:` + sha256 前 16 字节的十六进制。
    pub digest: String,
}

impl ImportSource {
    pub fn bytes_len(&self) -> usize {
        self.bytes.len()
    }
}

/// 读取并解码导入文件。先看文件大小,避免把超大文件整个读进内存。
pub fn read_import_source(path: &str) -> Result<ImportSource, String> {
    let resolved = match path.strip_prefix("~/") {
        Some(rest) => dirs::home_dir()
            .map(|home| home.join(rest))
            .unwrap_or_else(|| std::path::PathBuf::from(path)),
        None => std::path::PathBuf::from(path),
    };
    let meta = std::fs::metadata(&resolved).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => format!("导入文件不存在：{}", path),
        std::io::ErrorKind::PermissionDenied => format!("没有读取该文件的权限：{}", path),
        _ => format!("无法读取导入文件「{}」：{}", path, e),
    })?;
    if meta.is_dir() {
        return Err(format!("选择的路径是文件夹，不是导入文件：{}", path));
    }
    if meta.len() > MAX_IMPORT_BYTES as u64 {
        return Err(too_large_error(meta.len() as usize));
    }
    let bytes =
        std::fs::read(&resolved).map_err(|e| format!("读取导入文件「{}」失败：{}", path, e))?;
    let digest = digest_of(&bytes);
    let text = decode_import_bytes(path, &bytes)?;
    Ok(ImportSource {
        text,
        bytes,
        digest,
    })
}

/// 测试专用的薄封装:只要文本,不做指纹。
///
/// 生产通道(预检/落盘)一律走 `read_import_source` —— 它同时给出 `bytes` 与 `digest`,
/// 供 `importInspect` 指纹核对用。「只吃文本、不带指纹」的旧导入通道已随 F-14 删除,
/// 不要再往这里加调用方。
#[cfg(test)]
pub fn read_import_file(path: &str) -> Result<String, String> {
    read_import_source(path).map(|s| s.text)
}

/// 文件内容指纹:sha256 前 16 字节,前缀标明算法。
///
/// 只用于「用户确认过的这份 == 落盘时这份」,不是安全边界(16 字节足够防替换,
/// 32 字节也没必要把指纹文本框塞满)。`apply` 仍要真的读文件、重新解析 ——
/// 前端缓存的内容永远不被信任。
pub fn digest_of(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let full = Sha256::digest(bytes);
    let mut out = String::with_capacity(7 + 32);
    out.push_str("sha256:");
    for byte in &full[..16] {
        out.push_str(&format!("{:02x}", byte));
    }
    out
}

/// 文件指纹不符/缺失时的错误串。命令层是纯字符串错误通道,所以把错误码放在
/// 前缀里(`E_FILE_CHANGED:`),前端据此把卡片退回步骤 1 并保留路径。
pub fn file_changed_error() -> String {
    format!(
        "{}:文件在确认后被修改或无法确认是同一份,请重新校验后再导入（已保留文件路径）",
        E_FILE_CHANGED
    )
}

pub const E_FILE_CHANGED: &str = "E_FILE_CHANGED";

/// 写前校验:确认「现在这份」就是预检时用户确认的那份。
/// 缺少指纹也拒绝 —— 允许省略就等于给 TOCTOU 留了后门。
pub fn verify_digest(expected: Option<&str>, bytes: &[u8]) -> Result<(), String> {
    verify_digest_value(expected, &digest_of(bytes))
}

/// 同 `verify_digest`,但直接比对已经算好的指纹(多文件适配时指纹由各文件
/// 指纹再哈希得到,不来自单份字节)。
pub fn verify_digest_value(expected: Option<&str>, actual: &str) -> Result<(), String> {
    let want = expected.map(str::trim).filter(|s| !s.is_empty());
    match want {
        Some(d) if d == actual => Ok(()),
        _ => Err(file_changed_error()),
    }
}

/// JSON 语法错误:serde 自带行列,之前被整句丢掉,用户只看到「文件不是合法 JSON」。
pub fn json_error_message(err: &serde_json::Error) -> String {
    let raw = err.to_string();
    // serde 的 message 末尾带「 at line L column C」,外层已经给了中文行列,去掉避免重复。
    let detail = raw.split(" at line ").next().unwrap_or(&raw).trim();
    format!(
        "文件不是合法 JSON：第 {} 行第 {} 列：{}",
        err.line(),
        err.column(),
        detail
    )
}
