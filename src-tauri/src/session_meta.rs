//! 会话元数据与远端路径纯工具：`ssh` / `transfer` / `sftp` 共享的底座。
//!
//! 把 `Endpoint` / `label_of` / `host_summary_of` 与 SFTP 路径规范化工具从
//! 业务模块下沉到这里，保证依赖单向：`ssh → session_meta`，
//! `transfer → session_meta`，`sftp → session_meta`。

use serde_json::Value;

/// 传输端点:会话 + 连接代次。epoch 不匹配 = 连接已重连/更换,任务失效。
#[derive(Clone)]
pub struct Endpoint {
    pub session_id: String,
    pub epoch: u64,
    pub label: String,
    pub summary: String,
}

pub fn host_summary_of(host: &Value) -> String {
    format!(
        "{}@{}:{}",
        host["username"].as_str().unwrap_or(""),
        host["host"].as_str().unwrap_or(""),
        host["port"].as_u64().unwrap_or(22)
    )
}

pub fn label_of(host: &Value) -> String {
    let name = host["name"].as_str().unwrap_or("");
    let summary = host_summary_of(host);
    if name.is_empty() {
        summary
    } else {
        format!("{name}({summary})")
    }
}

/// 判断是否为 Windows 盘符路径（如 `C:\Users`、`C:/Users`、`c:`、`/[A-Za-z]:`）。
pub fn is_windows_drive_path(p: &str) -> bool {
    let s = p.trim().strip_prefix('/').unwrap_or(p.trim());
    let b = s.as_bytes();
    b.len() >= 2
        && b[0].is_ascii_alphabetic()
        && b[1] == b':'
        && (b.len() == 2 || b[2] == b'/' || b[2] == b'\\')
}

/// 远端 SFTP 路径规范化（兼容 POSIX `/var/www` 与 Windows OpenSSH `/C:/Users/...` 或 `C:\Users\...`）。
pub fn normalize_sftp_path(p: &str) -> String {
    normalize_abs(p)
}

/// 绝对路径词法规范化:折叠 `//`、解析 `.` / `..`、去掉尾斜杠（Windows 盘符根 `/C:/` 保留尾斜杠）。
/// 纯字符串操作不占往返;符号链接分量有意不解析(用户输入什么显示什么,
/// 面板提交的 cwd 与输入一致,语义同 Explorer/Nautilus)。
pub(crate) fn normalize_abs(p: &str) -> String {
    let trimmed = p.trim();
    // 兼容 Windows 反斜杠与裸盘符输入（如 `C:\Users\Admin` 或 `C:` → `/C:/Users/Admin`）
    let converted = if is_windows_drive_path(trimmed) {
        let unified = trimmed.replace('\\', "/");
        let without_lead = unified.trim_start_matches('/');
        let drive = without_lead.as_bytes()[0].to_ascii_uppercase() as char;
        let rest = &without_lead[2..];
        format!("/{drive}:{rest}")
    } else if trimmed.contains('\\') && is_windows_drive_path(&trimmed.replace('\\', "/")) {
        let unified = trimmed.replace('\\', "/");
        let without_lead = unified.trim_start_matches('/');
        let drive = without_lead.as_bytes()[0].to_ascii_uppercase() as char;
        let rest = &without_lead[2..];
        format!("/{drive}:{rest}")
    } else {
        trimmed.to_string()
    };

    let mut parts: Vec<String> = Vec::new();
    for (idx, seg) in converted.split('/').enumerate() {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            s => {
                // 首段若是 Windows 盘符（如 `c:`），规范为大写 `C:`
                if parts.is_empty()
                    && idx <= 1
                    && s.len() == 2
                    && s.as_bytes()[0].is_ascii_alphabetic()
                    && s.as_bytes()[1] == b':'
                {
                    parts.push(format!("{}:", s.as_bytes()[0].to_ascii_uppercase() as char));
                } else {
                    parts.push(s.to_string());
                }
            }
        }
    }
    if parts.is_empty() {
        return "/".to_string();
    }
    // Windows OpenSSH SFTP 的盘符根目录必须带尾斜杠 `/C:/`，否则部分版本 sftp-server 会按当前目录解析
    if parts.len() == 1
        && parts[0].len() == 2
        && parts[0].as_bytes()[0].is_ascii_alphabetic()
        && parts[0].as_bytes()[1] == b':'
    {
        return format!("/{}/", parts[0]);
    }
    let mut out = String::with_capacity(converted.len() + 2);
    for seg in &parts {
        out.push('/');
        out.push_str(seg);
    }
    out
}

/// 生成冲突避让候选名：`index == 0` 返回原名；`index > 0` 在最后一个扩展名前插入 ` (index)`，
/// 点文件（如 `.env`）与无扩展名文件在末尾追加 ` (index)`。
pub(crate) fn numbered_name(name: &str, index: usize) -> String {
    if index == 0 {
        return name.to_string();
    }
    match name.rfind('.').filter(|i| *i > 0) {
        Some(dot) => format!("{} ({}){}", &name[..dot], index, &name[dot..]),
        None => format!("{name} ({index})"),
    }
}
