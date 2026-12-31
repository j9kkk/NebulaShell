// 设置、云账号、终端主题与快捷键的配置清洗与钳制校验。
use super::{normalize_exec_mode, Store};
use serde_json::{json, Value};

impl Store {
    /// 读取已持久化的应用外观主题("light" / "nebula")，供主窗口首绘前装配原生主题与底色。
    pub fn app_theme(&self) -> String {
        let data = self.data.lock().unwrap();
        match data["settings"]["terminal"]["theme"].as_str() {
            Some("light") => "light".to_string(),
            _ => "nebula".to_string(),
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
        self.commit(|data| {
            let accounts = data["settings"]["cloudAccounts"]
                .as_array_mut()
                .ok_or("云账号存储损坏")?;
            let existing = if id.is_empty() {
                None
            } else {
                accounts.iter().position(|a| a["id"] == json!(id))
            };
            let result = match existing {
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
                        accounts[i]["secretEnc"] = json!(self.enc(secret)?);
                    }
                    json!({ "id": accounts[i]["id"] })
                }
                None => {
                    if secret.is_empty() {
                        return Err("请填写 Secret".into());
                    }
                    let new_id = uuid::Uuid::new_v4().to_string();
                    let secret_enc = self.enc(secret)?;
                    accounts.push(json!({
                        "id": new_id,
                        "label": label.chars().take(50).collect::<String>(),
                        "vendor": v,
                        "keyId": key_id.trim(),
                        "secretEnc": secret_enc,
                        "endpoint": endpoint.trim(),
                    }));
                    json!({ "id": new_id })
                }
            };
            Ok((result, true))
        })
    }

    pub fn delete_cloud_account(&self, id: &str) -> Result<i64, String> {
        self.commit(|data| {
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
                            if cloud
                                .get("accountId")
                                .and_then(|v| v.as_str())
                                .map(str::trim)
                                == Some(id)
                            {
                                cloud["accountId"] = json!(null);
                            }
                        }
                    }
                }
            }
            Ok((removed, removed > 0))
        })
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
        let secret = self
            .dec_checked(a["secretEnc"].as_str().unwrap_or(""))?
            .unwrap_or_default();
        Ok((
            a["keyId"].as_str().unwrap_or("").to_string(),
            secret,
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
        self.commit(|data| {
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
                    out["apiKeyEnc"] = json!(self.enc(plain)?);
                }
            }
        }
            Ok(((), true))
        })?;
        Ok(self.get_settings())
    }
}

#[cfg(test)]
mod app_theme_tests {
    use super::Store;
    use serde_json::json;

    #[test]
    fn app_theme_defaults_to_nebula_and_reads_persisted_light() {
        let dir = std::env::temp_dir().join(format!("nebula-app-theme-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::load_plain(dir.clone());
        assert_eq!(store.app_theme(), "nebula");

        store
            .save_settings(&json!({ "terminal": { "theme": "light" } }))
            .unwrap();
        assert_eq!(store.app_theme(), "light");

        store
            .save_settings(&json!({ "terminal": { "theme": "nebula" } }))
            .unwrap();
        assert_eq!(store.app_theme(), "nebula");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
