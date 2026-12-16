// 导出文件解析、预览 diff 辅助与导入/预检入口。
use super::crypto::{decrypt_builtin, decrypt_with_passphrase, CRED_ALG_PASS, CRED_ALG_V4};
use super::{protocol_defaults, Store};
use serde_json::{json, Value};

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
pub(super) fn fields_identical(local: &Value, item: &Value) -> bool {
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
pub(super) fn cred_key(v: &Value) -> String {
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
pub(super) fn row_display_name(v: &Value) -> String {
    v["name"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| v["host"].as_str().filter(|s| !s.trim().is_empty()))
        .unwrap_or("")
        .to_string()
}

/// 解析结果。`issues` 非空表示有坏行;`invalid` 是「0-based 记录下标 → 该行问题」
/// 的索引,`allow_invalid` 时才带出来(预检/用户勾了「只导有效行」)。
/// 文件级问题(空文件、超上限)永远整份拒绝,不进 `invalid`。
pub(super) struct ParsedExport {
    pub(super) version: u64,
    pub(super) items: Vec<Value>,
    pub(super) creds: std::collections::HashMap<String, Value>,
    pub(super) legacy_plaintext: bool,
    pub(super) issues: Vec<crate::host_io::ImportIssue>,
    pub(super) invalid: std::collections::HashMap<usize, Vec<crate::host_io::ImportIssue>>,
}

/// 预检行:与本地命中主机逐字段对比并生成 diff,供前端展示「覆盖后会发生什么」。
pub(super) fn preview_row(
    key: &str,
    item: &Value,
    kind: &str,
    file_cred: bool,
    matched: Option<usize>,
    staged: &[Value],
) -> Value {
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
    json!({
        "key": key,
        "name": item["name"].as_str().unwrap_or(item["host"].as_str().unwrap_or("")),
        "host": item["host"], "port": item["port"], "username": item["username"],
        "group": item["group"],
        "kind": kind,
        "local": local,
        "diff": diff,
        "hasCredentials": file_cred,
    })
}

impl Store {
    /// 解析导出文件:v1(明文内联)/ v2、v3(口令加密)/ v4(内置密钥加密)。
    ///
    /// 返回 (version, items, creds, legacy_plaintext)。v4 不需要口令;v2/v3 的
    /// credentials 是字符串,必须提供口令 —— 这条旧通道保留,否则老文件就废了。
    ///
    /// `allow_invalid` = 有坏行时不整份拒绝,而是把坏行挑出来交给调用方决定
    /// (预检要展示问题行;显式「只导有效行」时跳过它们)。默认 false 保持
    /// 「安全默认:整份拒绝」。
    pub(super) fn parse_export(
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
}
