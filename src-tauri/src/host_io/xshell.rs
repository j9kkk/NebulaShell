use serde_json::{json, Value};
use std::collections::HashMap;

use super::decode::{file_name, strip_bom};
use super::ssh_config::unquote;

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
