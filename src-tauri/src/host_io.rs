//! 主机导入文件的解析与校验。
//!
//! 导入失败必须可解释:用户要能看到「第 X 行、字段 Y、原因 Z」,而不是一句
//! 「导入失败」。这一层只做纯文本/JSON 处理,不碰 Store,方便单测。
//!
//! 三条硬规则:
//! 1. 编码:UTF-8(可带 BOM)/ UTF-16 LE / UTF-16 BE 都能读;其它编码给出明确提示。
//! 2. 上限:单文件 16 MiB、单次 10000 台。超限直接拒绝并说明大小/数量,不做半截导入。
//! 3. 全量回滚:任何一行不合法就整份文件不写盘,并一次性列出所有问题行。
use serde_json::{json, Value};
use std::collections::HashMap;

/// 单次导入文件字节上限(导出 5000 台主机约 2–3 MB,16 MiB 留足余量)。
pub const MAX_IMPORT_BYTES: usize = 16 * 1024 * 1024;
/// 单次导入主机数量上限(与界面方案 D9/F-16 的 5000 台一致)。
pub const MAX_IMPORT_HOSTS: usize = 5_000;

#[derive(Debug, Clone)]
pub struct ImportIssue {
    /// 1-based 记录序号;0 表示文件级问题(空文件、超限等)。
    pub record: usize,
    /// 1-based 行号;压缩成一行的 JSON 无法区分时退化为 None。
    pub line: Option<usize>,
    pub field: &'static str,
    pub reason: String,
}

impl ImportIssue {
    fn row(
        record: usize,
        line: Option<usize>,
        field: &'static str,
        reason: impl Into<String>,
    ) -> Self {
        Self {
            record,
            line,
            field,
            reason: reason.into(),
        }
    }

    fn file(field: &'static str, reason: impl Into<String>) -> Self {
        Self {
            record: 0,
            line: None,
            field,
            reason: reason.into(),
        }
    }

    fn locate(&self) -> String {
        match (self.record, self.line) {
            (0, _) => "文件级".to_string(),
            (r, Some(l)) => format!("第 {} 行（第 {} 台）", l, r),
            (r, None) => format!("第 {} 台", r),
        }
    }

    /// 错误码(设计 §9.4)。后端只发 `code + 中文文案`,前端按码定位;这里按
    /// 字段/原因做只读映射,不改变既有中文文案(那批断言已经在验收用例里)。
    pub fn code(&self) -> &'static str {
        let contains = |needle: &str| self.reason.contains(needle);
        match self.field {
            "hosts" => {
                if contains("没有主机记录") {
                    "E_NO_HOSTS"
                } else {
                    "E_ROW_LIMIT"
                }
            }
            "主机记录" => "E_ROW",
            "host" => {
                if contains("重复") {
                    "E_HOST_DUP"
                } else if contains("空格") || contains("控制字符") {
                    "E_HOST_SPACE"
                } else {
                    "E_HOST_EMPTY"
                }
            }
            "port" => "E_PORT",
            "username" => "E_USER",
            "name" => "E_NAME",
            "authType" => "E_AUTH",
            "protocol" | "sessionLog" | "aiAccess" | "vncAuth" | "vncQuality" | "vncColorDepth"
            | "vncSshTunnel" | "vncClipboard" | "vncViewOnly" | "vncScaleFit" | "vncRetina" => {
                "E_ENUM"
            }
            "domain" => "E_DOMAIN",
            "tags" => "E_TAGS",
            "opsNote" => "E_NOTE",
            "password" | "privateKey" | "passphrase" => "E_CRED",
            "cloud" => "E_CLOUD",
            "id" => {
                if contains("重复") {
                    "E_ID_DUP"
                } else {
                    "E_ID_MISSING"
                }
            }
            "jumpIds" => "E_JUMP_UNKNOWN",
            _ => "E_ROW",
        }
    }

    /// 前端可勾选/定位的结构化形态。`name` 取该行主机的显示名(没有就空串),
    /// 让问题区能直接写「第 8 行 · web-01 · 端口:…」。
    pub fn to_json(&self, name: &str) -> Value {
        serde_json::json!({
            "index": self.record,
            "line": self.line,
            "name": name,
            "field": self.field,
            "code": self.code(),
            "reason": self.reason,
        })
    }
}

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

fn file_name(path: &str) -> String {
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

/// 把一批问题渲染成给用户看的错误串。最多列 12 条,其余折成计数。
pub fn format_issues(issues: &[ImportIssue]) -> String {
    const MAX_SHOW: usize = 12;
    let mut out = format!(
        "导入文件校验失败（共 {} 处问题），已全部回滚，未写入任何主机：",
        issues.len()
    );
    for (i, issue) in issues.iter().take(MAX_SHOW).enumerate() {
        out.push('\n');
        out.push_str(&format!(
            "{}. {} · 字段 {}：{}",
            i + 1,
            issue.locate(),
            issue.field,
            issue.reason
        ));
    }
    if issues.len() > MAX_SHOW {
        out.push_str(&format!(
            "\n…另有 {} 处问题未显示，请修正后再导入",
            issues.len() - MAX_SHOW
        ));
    }
    out
}

/// 校验主机列表。`text` 用于把记录序号映射回文件行号。
pub fn validate_items(text: &str, items: &[Value], version: u64) -> Vec<ImportIssue> {
    let lines = item_lines(text);
    let mut issues = Vec::new();

    if items.is_empty() {
        issues.push(ImportIssue::file(
            "hosts",
            "文件里没有主机记录（hosts 为空），没有可导入的内容",
        ));
        return issues;
    }
    if items.len() > MAX_IMPORT_HOSTS {
        issues.push(ImportIssue::file(
            "hosts",
            format!(
                "文件包含 {} 台主机，超过单次导入上限 {} 台，请拆分后分批导入",
                items.len(),
                MAX_IMPORT_HOSTS
            ),
        ));
        return issues;
    }

    let mut seen_ids: HashMap<String, (usize, Option<usize>)> = HashMap::new();
    let mut seen_endpoints: HashMap<String, (usize, Option<usize>, String)> = HashMap::new();
    let mut seen_clouds: HashMap<String, (usize, Option<usize>, String)> = HashMap::new();
    // 跳板机引用集合先算一次,避免每行都遍历全表(10000 台时是 O(n²))。
    let known_ids: std::collections::HashSet<&str> = items
        .iter()
        .filter_map(|it| it["id"].as_str().filter(|s| !s.is_empty()))
        .collect();

    for (i, item) in items.iter().enumerate() {
        let record = i + 1;
        let line = lines.get(i).copied();
        let mut push = |field: &'static str, reason: String| {
            issues.push(ImportIssue::row(record, line, field, reason));
        };

        if !item.is_object() {
            push(
                "主机记录",
                "必须是 JSON 对象（形如 {\"host\": \"10.0.0.1\"}）".to_string(),
            );
            continue;
        }

        // ---- 必填与格式 ----
        match item["host"].as_str() {
            None if item["host"].is_null() => push("host", "缺少主机地址".to_string()),
            None => push("host", "主机地址必须是字符串".to_string()),
            Some(raw) => {
                let host = raw.trim();
                if host.is_empty() {
                    push("host", "主机地址不能为空".to_string());
                } else if host.chars().any(|c| c.is_whitespace() || c.is_control()) {
                    push("host", format!("主机地址不能包含空格或控制字符：{:?}", raw));
                } else if host.chars().count() > 255 {
                    push("host", "主机地址过长（上限 255 个字符）".to_string());
                }
            }
        }

        if !item["port"].is_null() {
            match item["port"].as_i64() {
                Some(p) if (1..=65535).contains(&p) => {}
                Some(p) => push("port", format!("端口必须在 1–65535 之间，当前为 {}", p)),
                None => push("port", "端口必须是 1–65535 的整数".to_string()),
            }
        }

        if !item["username"].is_null() {
            match item["username"].as_str() {
                None => push("username", "用户名必须是字符串".to_string()),
                Some(u) if u.trim().is_empty() => push("username", "用户名不能为空".to_string()),
                Some(u) if u.chars().any(|c| c.is_whitespace() || c.is_control()) => {
                    push("username", "用户名不能包含空格或控制字符".to_string())
                }
                Some(u) if u.chars().count() > 64 => {
                    push("username", "用户名过长（上限 64 个字符）".to_string())
                }
                Some(_) => {}
            }
        }

        if !item["name"].is_null() {
            match item["name"].as_str() {
                None => push("name", "名称必须是字符串".to_string()),
                Some(n) if n.trim().is_empty() => {
                    push("name", "名称不能为空（留空会回退成主机地址）".to_string())
                }
                Some(n) if n.chars().count() > 128 => {
                    push("name", "名称过长（上限 128 个字符）".to_string())
                }
                Some(_) => {}
            }
        }

        if !item["authType"].is_null() {
            match item["authType"].as_str() {
                Some("password") | Some("key") => {}
                Some(other) => push(
                    "authType",
                    format!("认证方式只能是 password 或 key，当前为 {}", other),
                ),
                None => push("authType", "认证方式必须是字符串".to_string()),
            }
        }

        let protocol = if !item["protocol"].is_null() {
            match item["protocol"].as_str() {
                Some("ssh") | Some("") => "ssh",
                Some("rdp") => "rdp",
                Some("vnc") => "vnc",
                Some(other) => {
                    push(
                        "protocol",
                        format!("连接协议只能是 ssh、rdp 或 vnc，当前为 {}", other),
                    );
                    "ssh"
                }
                None => {
                    push("protocol", "连接协议必须是字符串".to_string());
                    "ssh"
                }
            }
        } else {
            "ssh"
        };
        let is_rdp = protocol == "rdp";
        let is_vnc = protocol == "vnc";

        if is_rdp {
            if let Some(auth) = item["authType"].as_str() {
                if !auth.is_empty() && auth != "password" {
                    push(
                        "authType",
                        format!("RDP 协议仅支持 password（密码）认证，当前为 {}", auth),
                    );
                }
            }
        }

        // ---- VNC/ARD 字段 ----
        match &item["vncAuth"] {
            Value::Null => {}
            Value::String(s) if s == "ard" || s == "vnc-password" => {}
            Value::String(other) => push(
                "vncAuth",
                format!("VNC 认证方式只能是 ard 或 vnc-password，当前为 {}", other),
            ),
            _ => push("vncAuth", "VNC 认证方式必须是字符串".to_string()),
        }
        match &item["vncQuality"] {
            Value::Null => {}
            Value::String(s) if matches!(s.as_str(), "auto" | "high" | "medium" | "low") => {}
            Value::String(other) => push(
                "vncQuality",
                format!(
                    "VNC 画质只能是 auto / high / medium / low，当前为 {}",
                    other
                ),
            ),
            _ => push("vncQuality", "VNC 画质必须是字符串".to_string()),
        }
        if !item["vncColorDepth"].is_null() {
            match item["vncColorDepth"].as_i64() {
                Some(24 | 16 | 8) => {}
                Some(v) => push(
                    "vncColorDepth",
                    format!("VNC 色深只能是 24 / 16 / 8，当前为 {}", v),
                ),
                None => push(
                    "vncColorDepth",
                    "VNC 色深必须是 24 / 16 / 8 的整数".to_string(),
                ),
            }
        }
        for key in [
            "vncSshTunnel",
            "vncClipboard",
            "vncViewOnly",
            "vncScaleFit",
            "vncRetina",
        ] {
            if !item[key].is_null() && !item[key].is_boolean() {
                push(key, "必须是布尔值".to_string());
            }
        }
        if is_vnc && item["vncAuth"].as_str().unwrap_or("ard") == "ard" {
            if let Some(user) = item["username"].as_str() {
                if user.len() > 64 {
                    push(
                        "username",
                        format!("ARD 用户名超过 64 字节上限（当前 {} 字节）", user.len()),
                    );
                }
            }
            if let Some(pass) = item["password"].as_str() {
                if pass.len() > 64 {
                    push(
                        "password",
                        format!("ARD 密码超过 64 字节上限（当前 {} 字节）", pass.len()),
                    );
                }
            }
        }

        if !item["domain"].is_null() {
            match item["domain"].as_str() {
                None => push("domain", "域（domain）必须是字符串".to_string()),
                Some(d) if d.chars().count() > 128 => {
                    push("domain", "域（domain）过长（上限 128 个字符）".to_string())
                }
                Some(d) if d.chars().any(char::is_control) => {
                    push("domain", "域（domain）不能包含不可见控制字符".to_string())
                }
                Some(_) => {}
            }
        }

        if !item["sessionLog"].is_null() {
            match item["sessionLog"].as_str() {
                Some("default") | Some("always") | Some("never") => {}
                Some(other) => push(
                    "sessionLog",
                    format!("会话日志只能是 default / always / never，当前为 {}", other),
                ),
                None => push("sessionLog", "会话日志设置必须是字符串".to_string()),
            }
        }

        if !item["aiAccess"].is_null() {
            match item["aiAccess"].as_str() {
                Some("default") | Some("manual") | Some("deny") => {}
                Some(other) => push(
                    "aiAccess",
                    format!(
                        "AI 访问策略只能是 default / manual / deny，当前为 {}",
                        other
                    ),
                ),
                None => push("aiAccess", "AI 访问策略必须是字符串".to_string()),
            }
        }

        if !item["tags"].is_null() {
            match item["tags"].as_array() {
                None => push("tags", "标签必须是字符串数组".to_string()),
                Some(tags) if tags.len() > 50 => {
                    push("tags", "标签数量过多（上限 50 个）".to_string())
                }
                Some(tags) => {
                    for (k, tag) in tags.iter().enumerate() {
                        match tag.as_str() {
                            Some(t) if !t.trim().is_empty() && t.chars().count() <= 64 => {}
                            _ => push(
                                "tags",
                                format!("第 {} 个标签为空、不是字符串或超过 64 个字符", k + 1),
                            ),
                        }
                    }
                }
            }
        }

        if !item["opsNote"].is_null() {
            match item["opsNote"].as_str() {
                None => push("opsNote", "运维备注必须是字符串".to_string()),
                Some(n) if n.chars().count() > 500 => {
                    push("opsNote", "运维备注过长（上限 500 个字符）".to_string())
                }
                Some(n)
                    if n.chars()
                        .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t')) =>
                {
                    push("opsNote", "运维备注不能包含不可见控制字符".to_string())
                }
                Some(_) => {}
            }
        }

        for field in ["password", "privateKey", "passphrase"] {
            if !item[field].is_null() && !item[field].is_string() {
                push(
                    if field == "password" {
                        "password"
                    } else if field == "privateKey" {
                        "privateKey"
                    } else {
                        "passphrase"
                    },
                    "凭据字段必须是字符串".to_string(),
                );
            }
        }

        if !item["cloud"].is_null() {
            if !item["cloud"].is_object() {
                push("cloud", "云主机身份必须是对象或 null".to_string());
            } else {
                let provider = item["cloud"]["provider"].as_str().unwrap_or("").trim();
                let instance = item["cloud"]["instanceId"].as_str().unwrap_or("").trim();
                if provider.is_empty() != instance.is_empty() {
                    push(
                        "cloud",
                        "云主机身份需要 provider 与 instanceId 同时提供".to_string(),
                    );
                }
            }
        }

        // ---- 主机 ID ----
        let id = item["id"].as_str().filter(|s| !s.is_empty());
        if version >= 3 && id.is_none() {
            push(
                "id",
                "缺少主机 ID（v3 及以上的导出文件必须带 id）".to_string(),
            );
        }
        if let Some(id) = id {
            if let Some((prev, prev_line)) = seen_ids.get(id) {
                push(
                    "id",
                    format!(
                        "与{}的主机 ID 重复：{}",
                        location_text(*prev, *prev_line),
                        id
                    ),
                );
            } else {
                seen_ids.insert(id.to_string(), (record, line));
            }
        }

        // ---- 文件内重复条目 ----
        // 只有「同一端点 + 可见配置完全一致」才算重复(同一台机器配两份不同用途的主机
        // 是合法的,v3 往返测试里就有 jump/target 共用端点)。不同 id 但配置一模一样的
        // 两行,基本只会来自两份导出文件相加,落库就是脏数据。
        if let Some(dup_key) = duplicate_key(item) {
            if let Some((prev, prev_line, display)) = seen_endpoints.get(&dup_key) {
                push(
                    "host",
                    format!(
                        "与{}重复：同一主机 {} 的同名同配置记录",
                        location_text(*prev, *prev_line),
                        display
                    ),
                );
            } else {
                seen_endpoints.insert(dup_key, (record, line, endpoint_display(item)));
            }
        }
        if let Some(cloud) = cloud_key(item) {
            if let Some((prev, prev_line, display)) = seen_clouds.get(&cloud) {
                push(
                    "cloud",
                    format!(
                        "与{}重复：同一云实例 {}",
                        location_text(*prev, *prev_line),
                        display
                    ),
                );
            } else {
                seen_clouds.insert(cloud, (record, line, cloud_display(item)));
            }
        }

        // ---- 跳板机引用 ----
        if !item["jumpIds"].is_null() {
            match item["jumpIds"].as_array() {
                None => push("jumpIds", "跳板机列表必须是字符串数组".to_string()),
                Some(jumps) if !jumps.is_empty() && version < 3 => push(
                    "jumpIds",
                    "旧版（v1/v2）文件没有主机 ID，无法解析跳板机引用".to_string(),
                ),
                Some(jumps) => {
                    for (k, jump) in jumps.iter().enumerate() {
                        match jump.as_str().filter(|s| !s.is_empty()) {
                            None => push(
                                "jumpIds",
                                format!("第 {} 个跳板机引用为空或不是字符串", k + 1),
                            ),
                            Some(j) if !known_ids.contains(j) => push(
                                "jumpIds",
                                format!("第 {} 个悬空跳板机引用：{} 不在导入文件中", k + 1, j),
                            ),
                            Some(_) => {}
                        }
                    }
                }
            }
        }
    }

    issues
}

fn location_text(record: usize, line: Option<usize>) -> String {
    match line {
        Some(l) => format!("第 {} 行（第 {} 台）", l, record),
        None => format!("第 {} 台", record),
    }
}

fn default_port_of(item: &Value) -> i64 {
    match item["protocol"].as_str() {
        Some("rdp") => 3389,
        Some("vnc") => 5900,
        _ => 22,
    }
}

fn default_user_of(item: &Value) -> &'static str {
    match item["protocol"].as_str() {
        Some("rdp") => "Administrator",
        Some("vnc") => "macos",
        _ => "root",
    }
}

fn endpoint_key(item: &Value) -> Option<String> {
    let host = item["host"].as_str()?.trim().to_lowercase();
    if host.is_empty() {
        return None;
    }
    let port = item["port"]
        .as_i64()
        .unwrap_or_else(|| default_port_of(item));
    let user = item["username"]
        .as_str()
        .unwrap_or_else(|| default_user_of(item))
        .trim()
        .to_lowercase();
    Some(format!("{}:{}:{}", host, port, user))
}

fn endpoint_display(item: &Value) -> String {
    format!(
        "{}:{}/{}",
        item["host"].as_str().unwrap_or("").trim(),
        item["port"]
            .as_i64()
            .unwrap_or_else(|| default_port_of(item)),
        item["username"]
            .as_str()
            .unwrap_or_else(|| default_user_of(item))
            .trim()
    )
}

/// 重复判定键:端点 + 用户可见配置。名称/分组/标签不同视为有意保留的两份配置。
fn duplicate_key(item: &Value) -> Option<String> {
    let endpoint = endpoint_key(item)?;
    let list = |field: &str| -> String {
        let mut names: Vec<&str> = item[field]
            .as_array()
            .map(|items| items.iter().filter_map(|v| v.as_str()).collect())
            .unwrap_or_default();
        names.sort_unstable();
        names.join("\u{1f}")
    };
    Some(format!(
        "{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}",
        endpoint,
        item["protocol"].as_str().unwrap_or("ssh"),
        item["domain"].as_str().unwrap_or("").trim(),
        item["name"].as_str().unwrap_or("").trim(),
        item["group"].as_str().unwrap_or("").trim(),
        item["authType"].as_str().unwrap_or(""),
        item["keyPath"].as_str().unwrap_or(""),
        item["initcmd"].as_str().unwrap_or(""),
        list("tags"),
        item["sessionLog"].as_str().unwrap_or(""),
        item["aiAccess"].as_str().unwrap_or(""),
        item["opsNote"].as_str().unwrap_or(""),
        list("jumpIds"),
        cloud_key(item).unwrap_or_default(),
        item["vncAuth"].as_str().unwrap_or("ard"),
        item["vncQuality"].as_str().unwrap_or("auto"),
        item["vncColorDepth"].as_i64().unwrap_or(24),
        item["vncSshTunnel"].as_bool().unwrap_or(false),
        item["vncClipboard"].as_bool().unwrap_or(true),
        item["vncViewOnly"].as_bool().unwrap_or(false),
        item["vncScaleFit"].as_bool().unwrap_or(true),
        item["vncRetina"].as_bool().unwrap_or(true)
    ))
}

fn cloud_key(item: &Value) -> Option<String> {
    let c = &item["cloud"];
    if !c.is_object() {
        return None;
    }
    let instance = c["instanceId"].as_str()?.trim();
    if instance.is_empty() {
        return None;
    }
    Some(format!(
        "{}|{}|{}|{}",
        c["provider"].as_str().unwrap_or("").trim().to_lowercase(),
        instance.to_lowercase(),
        c["accountId"].as_str().unwrap_or("").trim().to_lowercase(),
        c["region"].as_str().unwrap_or("").trim().to_lowercase()
    ))
}

fn cloud_display(item: &Value) -> String {
    let c = &item["cloud"];
    format!(
        "{} / {}",
        c["provider"].as_str().unwrap_or(""),
        c["instanceId"].as_str().unwrap_or("")
    )
}

// ===========================================================================
// 第三方配置适配器:~/.ssh/config(OpenSSH)与 Xshell .xsh
//
// 适配器只做「第三方格式 → Nebula v4 主机文档」的转换,转换结果再走同一条
// 预检/落盘管线(validate_items、冲突决策、整批原子回滚全部复用)。因此这里
// 绝不自己写盘、也不自己判断冲突,只负责把配置读成标准主机数组 + 非阻塞提示。
// ===========================================================================

/// 导入来源格式。`format` 会随预检响应回给前端做来源提示。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImportFormat {
    Nebula,
    SshConfig,
    Xshell,
}

impl ImportFormat {
    pub fn as_str(self) -> &'static str {
        match self {
            ImportFormat::Nebula => "nebula",
            ImportFormat::SshConfig => "ssh_config",
            ImportFormat::Xshell => "xshell",
        }
    }
}

/// 一次适配的产物:交回给 `inspect_hosts_detailed` / `apply_hosts_with` 的文本、
/// 来源格式、非阻塞提示,以及把预检与落盘钉在一起的指纹。
pub struct AdaptedSource {
    /// 待解析文本:Nebula 备份原样透传;第三方配置是转换后的 v4 文档 JSON。
    pub text: String,
    pub format: ImportFormat,
    pub warnings: Vec<String>,
    pub digest: String,
    pub bytes: usize,
    pub paths: Vec<String>,
    /// 透传(Nebula 备份):口令块与凭据只存在于原始文件里,不能重新序列化。
    pub passthrough: bool,
}

/// 本机 `~/.ssh/config` 的绝对路径;没有这个文件就给出可执行的提示。
pub fn default_ssh_config_path() -> Result<String, String> {
    let home = dirs::home_dir().ok_or("找不到用户主目录,请手动选择 OpenSSH 配置文件")?;
    let p = home.join(".ssh").join("config");
    if !p.is_file() {
        return Err(format!(
            "没有找到本机 OpenSSH 配置:{}(可以用「选择文件」手动指定)",
            p.display()
        ));
    }
    Ok(p.to_string_lossy().to_string())
}

/// 按扩展名 + 内容嗅探判定格式(第三方配置没有统一扩展名)。
pub fn import_format_of(path: &str, text: &str) -> ImportFormat {
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".xsh") || lower.ends_with(".xshx") {
        return ImportFormat::Xshell;
    }
    if lower.ends_with(".json") {
        return ImportFormat::Nebula;
    }
    let head = strip_bom(text).trim_start();
    if head.starts_with('{') || head.starts_with('[') {
        ImportFormat::Nebula
    } else {
        ImportFormat::SshConfig
    }
}

/// 读一批文件并适配成统一文档。单文件 Nebula 备份原样透传(与旧行为逐字节一致),
/// 第三方配置可以多选并在一次预检里合并(跳板链跨文件也能接上)。
pub fn adapt_paths(paths: &[String]) -> Result<AdaptedSource, String> {
    if paths.is_empty() {
        return Err("请选择要导入的文件".to_string());
    }
    let mut sources = Vec::new();
    for p in paths {
        sources.push((p.clone(), read_import_source(p)?));
    }
    let formats: Vec<ImportFormat> = sources
        .iter()
        .map(|(p, s)| import_format_of(p, &s.text))
        .collect();
    let bytes: usize = sources.iter().map(|(_, s)| s.bytes_len()).sum();
    let single_digest = if sources.len() == 1 {
        sources[0].1.digest.clone()
    } else {
        let joined: String = sources
            .iter()
            .map(|(p, s)| format!("{}\n{}\n", p, s.digest))
            .collect();
        digest_of(joined.as_bytes())
    };

    // Nebula 备份带加密凭据块,合并不了 —— 也不该悄悄丢掉别人的凭据。
    if formats.contains(&ImportFormat::Nebula) {
        if sources.len() > 1 {
            return Err(
                "Nebula JSON 备份一次只能导入一个文件(凭据块无法合并),请分开导入".to_string(),
            );
        }
        let (path, src) = sources.pop().unwrap();
        return Ok(AdaptedSource {
            text: src.text,
            format: ImportFormat::Nebula,
            warnings: Vec::new(),
            digest: single_digest,
            bytes,
            paths: vec![path],
            passthrough: true,
        });
    }

    let prefix_ids = sources.len() > 1;
    let mut items: Vec<Value> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();
    // format 取第一个文件的格式(混合多选时前端只按它显示来源标签,文件名/行级
    // 提示仍然逐文件给出)。
    let format = formats[0];
    let push_warn = |w: Vec<String>, warnings: &mut Vec<String>| {
        for line in w {
            if !warnings.iter().any(|x| x == &line) {
                warnings.push(line);
            }
        }
    };

    // Xshell 的 group 来自目录层级:先算所有文件的公共根目录,再取相对目录。
    let xsh_dirs: Vec<std::path::PathBuf> = sources
        .iter()
        .zip(formats.iter())
        .filter(|(_, f)| **f == ImportFormat::Xshell)
        .map(|((p, _), _)| {
            std::path::Path::new(p)
                .parent()
                .map(|d| d.to_path_buf())
                .unwrap_or_default()
        })
        .collect();
    let common = common_dir(&xsh_dirs);
    // 单文件或同目录多选:取直接父目录名(排除 Sessions/Desktop/tmp 等顶层目录);
    // 跨目录多选:取相对公共父目录的层级路径。
    let mut distinct_xsh_dirs: Vec<std::path::PathBuf> = Vec::new();
    for d in xsh_dirs.iter().filter(|d| !d.as_os_str().is_empty()) {
        if !distinct_xsh_dirs.contains(d) {
            distinct_xsh_dirs.push(d.clone());
        }
    }
    let single_xsh_dir = distinct_xsh_dirs.len() <= 1;
    let mut any_xsh = false;

    // 多选 OpenSSH 配置时先把所有文件的 alias → importSourceId 汇总,这样
    // ProxyJump 的跳板引用可以跨文件接上(单文件时就是本文件的映射)。
    let mut ssh_global_ids: HashMap<String, String> = HashMap::new();
    let mut ssh_pre: HashMap<
        usize,
        (
            Vec<SshBlock>,
            Vec<String>,
            Vec<String>,
            HashMap<String, String>,
        ),
    > = HashMap::new();
    for (idx, (path, src)) in sources.iter().enumerate() {
        if import_format_of(path, &src.text) != ImportFormat::SshConfig {
            continue;
        }
        let id_prefix = if prefix_ids {
            format!("f{}-", idx + 1)
        } else {
            String::new()
        };
        let (blocks, parse_w) = parse_ssh_blocks(&src.text);
        let aliases = collect_ssh_aliases(&blocks);
        let id_of = assign_ssh_ids(&aliases, &id_prefix);
        for (alias, id) in &id_of {
            ssh_global_ids
                .entry(alias.clone())
                .or_insert_with(|| id.clone());
        }
        ssh_pre.insert(idx, (blocks, parse_w, aliases, id_of));
    }

    for (idx, (path, src)) in sources.iter().enumerate() {
        let fmt = import_format_of(path, &src.text);
        let id_prefix = if prefix_ids {
            format!("f{}-", idx + 1)
        } else {
            String::new()
        };
        match fmt {
            ImportFormat::Nebula => unreachable!("Nebula 备份已在上面单独处理"),
            ImportFormat::SshConfig => {
                let (blocks, parse_w, aliases, id_of) =
                    ssh_pre.remove(&idx).expect("SshConfig 已在预计算阶段解析");
                let (mut got, gen_w) =
                    ssh_blocks_to_hosts(&blocks, &aliases, &id_of, &ssh_global_ids);
                let mut w = parse_w;
                w.extend(gen_w);
                if got.is_empty() {
                    w.push(format!(
                        "「{}」里没有可直接导入的主机(只含通配符/空块),已跳过",
                        file_name(path)
                    ));
                }
                items.append(&mut got);
                push_warn(w, &mut warnings);
            }
            ImportFormat::Xshell => {
                any_xsh = true;
                let dir = std::path::Path::new(path)
                    .parent()
                    .map(|d| d.to_path_buf())
                    .unwrap_or_default();
                let group = if single_xsh_dir {
                    dir_group_name(&dir)
                } else {
                    group_of(&dir, common.as_deref())
                };
                let (mut got, w) = xsh_hosts(path, &src.text, group.as_deref(), &id_prefix);
                items.append(&mut got);
                push_warn(w, &mut warnings);
            }
        }
    }

    if any_xsh {
        // 需求里点名要有的提示:离线解不开 Xshell 的加密口令。
        warnings.push("Xshell 加密密码与私钥口令无法离线解密，导入后请补填凭据".to_string());
    }
    if items.is_empty() {
        let detail = if warnings.is_empty() {
            String::new()
        } else {
            format!(":{}", warnings.join(";"))
        };
        return Err(format!("没有可导入的主机{}", detail));
    }
    let doc = json!({ "version": 4, "hosts": items });
    Ok(AdaptedSource {
        text: serde_json::to_string(&doc).map_err(|e| format!("生成导入文档失败:{}", e))?,
        format,
        warnings,
        digest: single_digest,
        bytes,
        paths: paths.to_vec(),
        passthrough: false,
    })
}

fn common_dir(dirs: &[std::path::PathBuf]) -> Option<std::path::PathBuf> {
    let mut iter = dirs.iter().filter(|d| !d.as_os_str().is_empty());
    let first = iter.next()?.clone();
    let mut common: Vec<std::ffi::OsString> = first
        .components()
        .map(|c| c.as_os_str().to_os_string())
        .collect();
    for dir in iter {
        let parts: Vec<std::ffi::OsString> = dir
            .components()
            .map(|c| c.as_os_str().to_os_string())
            .collect();
        let keep = common
            .iter()
            .zip(parts.iter())
            .take_while(|(a, b)| a == b)
            .count();
        common.truncate(keep);
    }
    if common.is_empty() {
        return None;
    }
    let mut out = std::path::PathBuf::new();
    for part in common {
        out.push(part);
    }
    Some(out)
}

/// 目录相对公共根的那一段就是分组(顶层文件没有分组 → None)。
fn group_of(dir: &std::path::Path, common: Option<&std::path::Path>) -> Option<String> {
    let base = common?;
    let rel = dir.strip_prefix(base).ok()?;
    let text = rel.to_string_lossy().replace('\\', "/");
    let text = text.trim_matches('/').to_string();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

/// 单文件/同目录多选 Xshell 导入时的分组:取直接父目录名,
/// 但 Sessions/Desktop/Downloads/tmp 这类顶层/临时/盘根目录不算分组。
fn dir_group_name(dir: &std::path::Path) -> Option<String> {
    let name = dir.file_name()?.to_string_lossy().to_string();
    let lower = name.to_ascii_lowercase();
    const EXCLUDED: &[&str] = &["sessions", "desktop", "downloads", "tmp", "temp"];
    if name.is_empty() || EXCLUDED.contains(&lower.as_str()) {
        None
    } else {
        Some(name)
    }
}

/// `IdentityFile ~/.ssh/id_x` 这类值:导入期做一次 `~` 展开校验。
pub fn expand_home(value: &str) -> String {
    if let Some(rest) = value.strip_prefix("~/") {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest).to_string_lossy().to_string();
        }
    }
    value.to_string()
}

fn unquote(value: &str) -> String {
    let v = value.trim();
    if v.len() >= 2 && v.starts_with('"') && v.ends_with('"') {
        v[1..v.len() - 1].to_string()
    } else {
        v.to_string()
    }
}

/// 去掉 `#` 注释,但保留引号内的 `#`。
fn strip_comment(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut quoted = false;
    for ch in line.chars() {
        match ch {
            '"' => {
                quoted = !quoted;
                out.push(ch);
            }
            '#' if !quoted => break,
            _ => out.push(ch),
        }
    }
    out
}

/// `Key value` 与 `Key=value` 两种写法都要吃。
fn split_kv(line: &str) -> (String, String) {
    let idx = line
        .find(|c: char| c.is_whitespace() || c == '=')
        .unwrap_or(line.len());
    let key = line[..idx].to_string();
    let rest = line[idx..].trim_start();
    let value = rest.strip_prefix('=').unwrap_or(rest).trim().to_string();
    (key, value)
}

/// 按空白切参数,支持 `"a b"` 引号值。
fn split_args(value: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quoted = false;
    for ch in value.chars() {
        match ch {
            '"' => {
                quoted = !quoted;
                cur.push(ch);
            }
            c if c.is_whitespace() && !quoted => {
                if !cur.is_empty() {
                    out.push(unquote(&cur));
                    cur.clear();
                }
            }
            c => cur.push(c),
        }
    }
    if !cur.is_empty() {
        out.push(unquote(&cur));
    }
    out
}

fn is_pattern(alias: &str) -> bool {
    alias.contains('*') || alias.contains('?') || alias.starts_with('!')
}

/// OpenSSH 通配符(`*` `?`)匹配,只用于把通配符块的默认值套到具体主机上。
fn glob_match(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    fn walk(p: &[char], t: &[char]) -> bool {
        match (p.first(), t.first()) {
            (None, None) => true,
            (Some('*'), _) => walk(&p[1..], t) || (!t.is_empty() && walk(p, &t[1..])),
            (Some('?'), Some(_)) => walk(&p[1..], &t[1..]),
            (Some(a), Some(b)) if a == b => walk(&p[1..], &t[1..]),
            _ => false,
        }
    }
    walk(&p, &t)
}

struct SshBlock {
    patterns: Vec<String>,
    opts: Vec<(String, String)>,
}

/// 私钥文件超过这个大小就不内联读入(正常私钥只有几 KB)。
const MAX_KEY_BYTES: u64 = 64 * 1024;

/// 解析 OpenSSH config 文本成块(不生成主机)。
fn parse_ssh_blocks(text: &str) -> (Vec<SshBlock>, Vec<String>) {
    let mut warnings: Vec<String> = Vec::new();
    let mut blocks: Vec<SshBlock> = Vec::new();
    let mut current: Option<SshBlock> = None;
    let mut in_match = false;

    for raw in text.lines() {
        let line = strip_comment(raw);
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let (key, value) = split_kv(line);
        let lower = key.to_ascii_lowercase();
        match lower.as_str() {
            "host" => {
                if let Some(b) = current.take() {
                    blocks.push(b);
                }
                in_match = false;
                let patterns = split_args(&value);
                if patterns.is_empty() {
                    warnings.push("有一行 Host 没有写别名,该块已跳过".to_string());
                    continue;
                }
                current = Some(SshBlock {
                    patterns,
                    opts: Vec::new(),
                });
            }
            "match" => {
                if let Some(b) = current.take() {
                    blocks.push(b);
                }
                in_match = true;
                warnings.push(format!(
                    "Match 条件块(「{}」)只对满足条件的主机生效,导入时已跳过",
                    value.trim()
                ));
            }
            _ if in_match => {}
            _ => match current.as_mut() {
                Some(b) => b.opts.push((lower, value)),
                // 首个 Host 之前的指令等效于 `Host *`。
                None => blocks.push(SshBlock {
                    patterns: vec!["*".to_string()],
                    opts: vec![(lower, value)],
                }),
            },
        }
    }
    if let Some(b) = current.take() {
        blocks.push(b);
    }
    (blocks, warnings)
}

/// 按出现顺序收集具体别名(通配符/否定块不算),用于分配 id。
fn collect_ssh_aliases(blocks: &[SshBlock]) -> Vec<String> {
    let mut aliases: Vec<String> = Vec::new();
    for block in blocks {
        for alias in block.patterns.iter().filter(|p| !is_pattern(p)) {
            if !aliases.iter().any(|a| a == alias) {
                aliases.push(alias.clone());
            }
        }
    }
    aliases
}

/// 给别名分配稳定 id(`id_prefix` 在多文件时区分来源)。
fn assign_ssh_ids(aliases: &[String], id_prefix: &str) -> HashMap<String, String> {
    let mut id_of: HashMap<String, String> = HashMap::new();
    for (i, alias) in aliases.iter().enumerate() {
        let slug: String = alias
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' {
                    c
                } else {
                    '-'
                }
            })
            .collect();
        let slug = slug.trim_matches('-').to_string();
        let mut id = format!(
            "{}{}",
            id_prefix,
            if slug.is_empty() {
                format!("host{}", i + 1)
            } else {
                slug
            }
        );
        if id_of.values().any(|v| v == &id) {
            id = format!("{}-{}", id, i + 1);
        }
        id_of.insert(alias.clone(), id);
    }
    id_of
}

/// 通配符块被跳过时的非阻塞提示(每个含 `*`/`?` 的模式一条;`!pat` 不算通配符主机)。
fn ssh_block_warnings(blocks: &[SshBlock]) -> Vec<String> {
    let mut warnings = Vec::new();
    for block in blocks {
        for pattern in block
            .patterns
            .iter()
            .filter(|p| p.contains('*') || p.contains('?'))
        {
            warnings.push(format!(
                "通配符块 Host {} 不会作为独立主机导入(其中的 User/Port/IdentityFile 会在匹配主机未指定时继承)",
                pattern
            ));
        }
    }
    warnings
}

/// 单个通配符块是否套用到某个具体别名:任一 `!pat` 命中即整块不匹配,
/// 否则任一正向模式命中即匹配(OpenSSH 语义:first-match-wins 由外层顺序保证)。
fn block_applies(block: &SshBlock, alias: &str) -> bool {
    let mut positive = false;
    for pattern in &block.patterns {
        if let Some(neg) = pattern.strip_prefix('!') {
            if glob_match(neg, alias) {
                return false;
            }
        } else if is_pattern(pattern) && glob_match(pattern, alias) {
            positive = true;
        }
    }
    positive
}

/// 把已解析的块转成标准主机记录。
///
/// `jump_ids` 是本次导入里所有别名的 `alias → id` 汇总表:单文件时就是本文件映射,
/// 多选 OpenSSH 配置时是跨文件全集,因此 `ProxyJump` 的跳板引用可以跨文件接上。
fn ssh_blocks_to_hosts(
    blocks: &[SshBlock],
    aliases: &[String],
    id_of: &HashMap<String, String>,
    jump_ids: &HashMap<String, String>,
) -> (Vec<Value>, Vec<String>) {
    let mut warnings = ssh_block_warnings(blocks);

    // 别名 → 它自己的指令(同一别名多次定义按先到先得合并)。
    let mut own: HashMap<String, Vec<(String, String)>> = HashMap::new();
    for block in blocks {
        for alias in block.patterns.iter().filter(|p| !is_pattern(p)) {
            own.entry(alias.clone())
                .or_default()
                .extend(block.opts.iter().cloned());
        }
    }

    let empty: Vec<(String, String)> = Vec::new();
    let mut items: Vec<Value> = Vec::new();
    for alias in aliases {
        let opts = own.get(alias).unwrap_or(&empty);
        let get = |name: &str| -> Option<String> {
            if let Some((_, v)) = opts.iter().find(|(k, _)| k == name) {
                return Some(v.clone());
            }
            // 通配符块按文件顺序第一个命中的生效(OpenSSH 的 first-match-wins)。
            for block in blocks {
                if !block.patterns.iter().any(|p| is_pattern(p)) {
                    continue;
                }
                if !block_applies(block, alias) {
                    continue;
                }
                if let Some((_, v)) = block.opts.iter().find(|(k, _)| k == name) {
                    return Some(v.clone());
                }
            }
            None
        };

        let host_name = get("hostname")
            .map(|v| unquote(&v))
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| alias.clone());
        let port_raw = get("port").map(|v| unquote(&v));
        let port = port_raw
            .as_deref()
            .and_then(|v| v.trim().parse::<i64>().ok())
            .filter(|p| (1..=65535).contains(p));
        if let Some(raw) = port_raw.as_deref() {
            if port.is_none() {
                warnings.push(format!(
                    "主机 {} 的 Port「{}」不是合法端口,已按默认端口导入",
                    alias,
                    raw.trim()
                ));
            }
        }
        let username = get("user")
            .map(|v| unquote(&v))
            .filter(|v| !v.is_empty() && !v.contains(char::is_whitespace));
        let key_path = get("identityfile")
            .map(|v| unquote(&v))
            .filter(|v| !v.is_empty() && !v.eq_ignore_ascii_case("none"));

        // OpenSSH 的认证只认 `privateKey`(见 ssh.rs 的 auth),不按 keyPath 读盘;
        // 因此导入期把本地私钥安全内联进来,`keyPath` 仍保留作为备用定位。
        let mut private_key: Option<String> = None;
        if let Some(kp) = key_path.as_deref() {
            if kp.contains('%') {
                // %d/%h/%r 之类的 token 只有 OpenSSH 自己能展开。
                warnings.push(format!(
                    "主机 {} 的私钥路径 {} 含 OpenSSH 展开标记(%…),导入后请改成绝对路径",
                    alias, kp
                ));
            } else {
                let resolved = expand_home(kp);
                match std::fs::metadata(&resolved) {
                    Ok(meta) if !meta.is_file() => warnings.push(format!(
                        "主机 {} 的私钥 {} 不是一个文件,导入后请确认路径并补填私钥",
                        alias, kp
                    )),
                    Ok(meta) if meta.len() > MAX_KEY_BYTES => warnings.push(format!(
                        "主机 {} 的私钥 {} 超过 {} KiB,已跳过内联导入,请导入后手动补填私钥内容",
                        alias,
                        kp,
                        MAX_KEY_BYTES / 1024
                    )),
                    Ok(_) => match std::fs::read(&resolved) {
                        Ok(bytes) => match String::from_utf8(bytes) {
                            Ok(pem) if !pem.trim().is_empty() => private_key = Some(pem),
                            Ok(_) => warnings.push(format!(
                                "主机 {} 的私钥 {} 是空文件,导入后请补填私钥内容",
                                alias, kp
                            )),
                            Err(_) => warnings.push(format!(
                                "主机 {} 的私钥 {} 不是 UTF-8 文本,导入后请补填私钥内容",
                                alias, kp
                            )),
                        },
                        Err(e) => warnings.push(format!(
                            "主机 {} 的私钥 {} 读取失败({}),导入后请补填私钥内容",
                            alias, kp, e
                        )),
                    },
                    Err(_) => warnings.push(format!(
                        "主机 {} 的私钥 {} 在本机不存在,导入后请确认路径并补填私钥内容",
                        alias, kp
                    )),
                }
            }
        }

        let mut item_jumps: Vec<Value> = Vec::new();
        if let Some(raw_jump) = get("proxyjump") {
            let raw_jump = unquote(&raw_jump);
            if !raw_jump.eq_ignore_ascii_case("none") {
                for hop in raw_jump.split(',') {
                    let hop = hop.trim();
                    if hop.is_empty() {
                        continue;
                    }
                    let host_part = hop.rsplit('@').next().unwrap_or(hop);
                    let alias_part = if host_part.starts_with('[') {
                        host_part
                            .trim_start_matches('[')
                            .split(']')
                            .next()
                            .unwrap_or(host_part)
                    } else {
                        host_part.split(':').next().unwrap_or(host_part)
                    };
                    match jump_ids.get(alias_part) {
                        Some(id) if alias_part != alias => item_jumps.push(json!(id)),
                        _ => warnings.push(format!(
                            "主机 {} 的 ProxyJump 跳板「{}」不在已选配置文件里,导入后请手动补选跳板",
                            alias, hop
                        )),
                    }
                }
            }
        }

        let mut item = json!({
            "id": id_of[alias],
            "name": alias,
            "host": host_name,
            "protocol": "ssh",
        });
        if let Some(p) = port {
            item["port"] = json!(p);
        }
        if let Some(u) = username {
            item["username"] = json!(u);
        }
        if let Some(kp) = key_path {
            item["keyPath"] = json!(kp);
            item["authType"] = json!("key");
        }
        if let Some(pem) = private_key {
            item["privateKey"] = json!(pem);
        }
        if !item_jumps.is_empty() {
            item["jumpIds"] = json!(item_jumps);
        }
        items.push(item);
    }
    (items, warnings)
}

/// OpenSSH config → 标准主机记录。
///
/// 规则:
/// - 具体别名一别名一台主机;同一别名出现多次按 OpenSSH 语义「先到先得」合并。
/// - 通配符块(`Host *`、`*.prod`)不生成主机(记一条非阻塞提示),只在具体主机
///   未指定 User/Port/IdentityFile 时作为默认值继承(按文件顺序第一个匹配的块胜出)。
/// - `Host * !bastion` 这类否定模式命中时整块不套用。
/// - `ProxyJump` 的跳板别名在已选文件里存在时转成 `jumpIds` 链,缺失则提示手动补选。
pub fn ssh_config_hosts(text: &str, id_prefix: &str) -> (Vec<Value>, Vec<String>) {
    let (blocks, mut warnings) = parse_ssh_blocks(text);
    let aliases = collect_ssh_aliases(&blocks);
    let id_of = assign_ssh_ids(&aliases, id_prefix);
    let (items, gen_warnings) = ssh_blocks_to_hosts(&blocks, &aliases, &id_of, &id_of);
    warnings.extend(gen_warnings);
    (items, warnings)
}
fn ini_value(map: &HashMap<String, String>, key: &str) -> Option<String> {
    map.get(&key.to_ascii_lowercase())
        .map(|v| unquote(v))
        .filter(|v| !v.is_empty())
}

/// Xshell `.xsh`(INI)→ 标准主机记录。
///
/// 一个文件 = 一台主机;名字取文件名(去 `.xsh`),`SessionInfo.Description`
/// 写进 `opsNote`,`group` 由调用方按目录层级给出。非 SSH 会话(串口/SFTP/RDP…)
/// 明确跳过并说明原因,不静默丢弃。
pub fn xsh_hosts(
    path: &str,
    text: &str,
    group: Option<&str>,
    id_prefix: &str,
) -> (Vec<Value>, Vec<String>) {
    let mut warnings: Vec<String> = Vec::new();
    let mut conn: HashMap<String, String> = HashMap::new();
    let mut auth: HashMap<String, String> = HashMap::new();
    let mut info: HashMap<String, String> = HashMap::new();
    let mut section = String::new();

    for raw in text.lines() {
        let line = strip_bom(raw).trim();
        if line.is_empty() || line.starts_with(';') || line.starts_with('#') {
            continue;
        }
        if line.starts_with('[') {
            section = line
                .trim_matches(|c| c == '[' || c == ']')
                .trim()
                .to_ascii_lowercase();
            continue;
        }
        let Some((k, v)) = line.split_once('=') else {
            continue;
        };
        let key = k.trim().to_ascii_lowercase();
        let val = v.trim().to_string();
        match section.as_str() {
            "connection" => {
                conn.insert(key, val);
            }
            "connection:authentication" => {
                auth.insert(key, val);
            }
            "sessioninfo" => {
                info.insert(key, val);
            }
            _ => {}
        }
    }

    let stem = std::path::Path::new(path)
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| file_name(path));
    let protocol = ini_value(&conn, "protocol").unwrap_or_else(|| "SSH".to_string());
    if !protocol.eq_ignore_ascii_case("ssh") {
        warnings.push(format!(
            "「{}」不是 SSH 会话(Protocol={}),已跳过",
            stem,
            protocol.to_uppercase()
        ));
        return (Vec::new(), warnings);
    }
    let host = match ini_value(&conn, "host") {
        Some(h) => h,
        None => {
            warnings.push(format!("「{}」没有 [CONNECTION] Host,已跳过", stem));
            return (Vec::new(), warnings);
        }
    };
    let port = match ini_value(&conn, "port") {
        None => 22i64,
        Some(raw) => match raw.parse::<i64>() {
            Ok(p) if (1..=65535).contains(&p) => p,
            _ => {
                warnings.push(format!(
                    "「{}」的 Port「{}」不是合法端口,已按 22 导入",
                    stem, raw
                ));
                22
            }
        },
    };

    let mut item = json!({
        "id": format!(
            "{}{}",
            id_prefix,
            {
                let slug: String = stem
                    .chars()
                    .map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' { c } else { '-' })
                    .collect();
                let slug = slug.trim_matches('-').to_string();
                if slug.is_empty() { "xsh".to_string() } else { slug }
            }
        ),
        "name": stem,
        "host": host,
        "port": port,
        "protocol": "ssh",
    });
    if let Some(user) = ini_value(&auth, "username") {
        if user.contains(char::is_whitespace) {
            warnings.push(format!("「{}」的用户名含空白字符,已跳过该字段", stem));
        } else {
            item["username"] = json!(user);
        }
    }
    match ini_value(&auth, "method").map(|m| m.to_ascii_lowercase()) {
        Some(m) if m == "password" => item["authType"] = json!("password"),
        Some(m) if m == "publickey" => item["authType"] = json!("key"),
        Some(other) => warnings.push(format!(
            "「{}」的认证方式 {} 无对应类型,导入后请补选认证方式",
            stem,
            other.to_uppercase()
        )),
        None => {}
    }
    if let Some(note) = ini_value(&info, "description") {
        let clean: String = note.chars().filter(|c| !c.is_control()).take(500).collect();
        let clean = clean.trim().to_string();
        if note.chars().count() > 500 {
            warnings.push(format!(
                "「{}」的会话描述超过 500 字,已截断写入运维备注",
                stem
            ));
        }
        if !clean.is_empty() {
            item["opsNote"] = json!(clean);
        }
    }
    if let Some(g) = group.filter(|g| !g.is_empty()) {
        item["group"] = json!(g);
    }
    (vec![item], warnings)
}

/// 定位 `hosts` 数组(或根数组)里每条记录起始行,用于「第 X 行」反馈。
/// 找不到/数量对不上时返回空 Vec,调用方退化成「第 N 台」。
pub fn item_lines(text: &str) -> Vec<usize> {
    let Some(start) = hosts_array_start(text) else {
        return Vec::new();
    };
    let mut line = text[..start].matches('\n').count() + 1;
    let mut depth = 0i32;
    let mut in_str = false;
    let mut escaped = false;
    let mut expect_element = true;
    let mut lines = Vec::new();

    for ch in text[start..].chars() {
        if in_str {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_str = false;
            }
            if ch == '\n' {
                line += 1;
            }
            continue;
        }
        match ch {
            '"' => {
                if depth == 1 && expect_element {
                    lines.push(line);
                    expect_element = false;
                }
                in_str = true;
            }
            '{' | '[' => {
                if depth == 1 && expect_element {
                    lines.push(line);
                    expect_element = false;
                }
                depth += 1;
            }
            '}' => {
                if depth > 0 {
                    depth -= 1;
                }
            }
            ']' => {
                depth -= 1;
                if depth <= 0 {
                    break;
                }
            }
            ',' => {
                if depth == 1 {
                    expect_element = true;
                }
            }
            '\n' => line += 1,
            _ => {
                if depth == 1 && expect_element && !ch.is_whitespace() {
                    lines.push(line);
                    expect_element = false;
                }
            }
        }
    }
    lines
}

/// 返回 `hosts` 数组 `[` 的字节偏移:根数组直接返回,根对象则找顶层 "hosts" 键。
/// 按字节扫描(JSON 结构字符都是 ASCII,UTF-8 多字节序列里不会出现),避免为
/// 16 MiB 文件建一份 `Vec<(usize, char)>`。
fn hosts_array_start(text: &str) -> Option<usize> {
    let bytes = text.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    if i >= bytes.len() {
        return None;
    }
    if bytes[i] == b'[' {
        return Some(i);
    }
    if bytes[i] != b'{' {
        return None;
    }

    let mut depth = 1i32;
    i += 1;
    while i < bytes.len() {
        let byte = bytes[i];
        if byte == b'"' {
            // 整段跳过字符串,避免把字符串里的 { } [ ] 当成结构。
            let open = i;
            let mut j = i + 1;
            let mut escaped = false;
            while j < bytes.len() {
                let c = bytes[j];
                if escaped {
                    escaped = false;
                } else if c == b'\\' {
                    escaped = true;
                } else if c == b'"' {
                    break;
                }
                j += 1;
            }
            if j >= bytes.len() {
                return None;
            }
            if depth == 1 && &text[open + 1..j] == "hosts" {
                let mut k = j + 1;
                while k < bytes.len() && bytes[k].is_ascii_whitespace() {
                    k += 1;
                }
                if k < bytes.len() && bytes[k] == b':' {
                    k += 1;
                    while k < bytes.len() && bytes[k].is_ascii_whitespace() {
                        k += 1;
                    }
                    if k < bytes.len() && bytes[k] == b'[' {
                        return Some(k);
                    }
                }
            }
            i = j + 1;
            continue;
        }
        match byte {
            b'{' | b'[' => depth += 1,
            b'}' | b']' => depth -= 1,
            _ => {}
        }
        i += 1;
    }
    None
}
