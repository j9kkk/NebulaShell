use serde_json::Value;
use std::collections::HashMap;

use super::validate_keys::{
    cloud_display, cloud_key, duplicate_key, endpoint_display, location_text,
};
use super::{item_lines, MAX_IMPORT_HOSTS};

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
