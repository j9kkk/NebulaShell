use serde_json::Value;

pub(super) fn location_text(record: usize, line: Option<usize>) -> String {
    match line {
        Some(l) => format!("第 {} 行（第 {} 台）", l, record),
        None => format!("第 {} 台", record),
    }
}

pub(super) fn default_port_of(item: &Value) -> i64 {
    match item["protocol"].as_str() {
        Some("rdp") => 3389,
        Some("vnc") => 5900,
        _ => 22,
    }
}

pub(super) fn default_user_of(item: &Value) -> &'static str {
    match item["protocol"].as_str() {
        Some("rdp") => "Administrator",
        Some("vnc") => "macos",
        _ => "root",
    }
}

pub(super) fn endpoint_key(item: &Value) -> Option<String> {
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

pub(super) fn endpoint_display(item: &Value) -> String {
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
pub(super) fn duplicate_key(item: &Value) -> Option<String> {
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

pub(super) fn cloud_key(item: &Value) -> Option<String> {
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

pub(super) fn cloud_display(item: &Value) -> String {
    let c = &item["cloud"];
    format!(
        "{} / {}",
        c["provider"].as_str().unwrap_or(""),
        c["instanceId"].as_str().unwrap_or("")
    )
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
