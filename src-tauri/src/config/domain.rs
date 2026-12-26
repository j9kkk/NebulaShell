// 端口转发、主机指纹、会话日志/AI/升级/主机策略等跨模块只读视图与事务写方法。
// 所有写入均经由 `Store::commit` 串行事务保护，彻底收拢 `Store.data` 的直接访问权限。
use super::Store;
use serde_json::{json, Value};

impl Store {
    // ===== 端口转发规则 =====

    /// 返回当前配置的全部端口转发规则原样 JSON（供 `forwards:list` 使用）。
    pub fn list_forwards(&self) -> Value {
        let data = self.data.lock().unwrap_or_else(|e| e.into_inner());
        data["forwards"].clone()
    }

    /// 返回当前已提交的端口转发规则列表（供建连后自动启动过滤使用）。
    pub fn forward_rules(&self) -> Vec<Value> {
        let data = self.data.lock().unwrap_or_else(|e| e.into_inner());
        data["forwards"].as_array().cloned().unwrap_or_default()
    }

    /// 新增或更新端口转发规则（缺省 `id` 时自动分配 uuid v4）；先事务落盘再更新内存。
    pub fn save_forward(&self, mut rule: Value) -> Result<Value, String> {
        if rule["id"].as_str().unwrap_or("").is_empty() {
            rule["id"] = json!(uuid::Uuid::new_v4().to_string());
        }
        self.commit(|data| {
            if !data["forwards"].is_array() {
                data["forwards"] = json!([]);
            }
            let list = data["forwards"].as_array_mut().unwrap();
            match list.iter().position(|f| f["id"] == rule["id"]) {
                Some(i) => list[i] = rule.clone(),
                None => list.push(rule.clone()),
            }
            Ok((rule.clone(), true))
        })
    }

    /// 删除指定 `id` 的端口转发规则；先事务落盘再更新内存。
    pub fn delete_forward(&self, id: &str) -> Result<(), String> {
        self.commit(|data| {
            if let Some(list) = data["forwards"].as_array_mut() {
                list.retain(|f| f["id"] != json!(id));
            }
            Ok(((), true))
        })
    }

    // ===== 主机指纹 / knownHosts =====

    /// 列出已保存的主机指纹（SSH / RDP 共用）。
    pub fn list_fingerprints(&self) -> Vec<Value> {
        let data = self.data.lock().unwrap_or_else(|e| e.into_inner());
        data["knownHosts"]
            .as_object()
            .map(|m| m.iter().map(|(k, v)| json!({ "id": k, "fp": v })).collect())
            .unwrap_or_default()
    }

    /// 查询单个主机键对应的已保存指纹（无记录或非字符串时返回 `None`）。
    pub fn known_host_fingerprint(&self, key: &str) -> Option<String> {
        let data = self.data.lock().unwrap_or_else(|e| e.into_inner());
        data["knownHosts"][key].as_str().map(String::from)
    }

    /// 删除指定主机的已保存指纹；先事务落盘再更新内存。
    pub fn delete_fingerprint(&self, id: &str) -> Result<(), String> {
        self.commit(|data| {
            if let Some(m) = data["knownHosts"].as_object_mut() {
                m.remove(id);
            }
            Ok(((), true))
        })
    }

    // ===== 会话录制 / AI / 升级 / 主机策略只读视图与受控写入 =====

    /// 读取 `settings.sessionLog` 快照。
    pub fn session_log_settings(&self) -> Value {
        let data = self.data.lock().unwrap_or_else(|e| e.into_inner());
        data["settings"]["sessionLog"].clone()
    }

    /// 读取全局会话录制目录配置（原始字符串，缺省为空）。
    pub fn session_log_dir_setting(&self) -> String {
        let data = self.data.lock().unwrap_or_else(|e| e.into_inner());
        data.get("settings")
            .and_then(|s| s.get("sessionLog"))
            .and_then(|sl| sl.get("dir"))
            .and_then(|d| d.as_str())
            .unwrap_or("")
            .to_string()
    }

    /// 读取全局自动录制开关 `settings.sessionLog.auto`。
    pub fn session_log_auto(&self) -> bool {
        let data = self.data.lock().unwrap_or_else(|e| e.into_inner());
        data["settings"]["sessionLog"]["auto"]
            .as_bool()
            .unwrap_or(false)
    }

    /// 读取当前生效的 AI 会话历史条数上限。
    pub fn ai_max_threads(&self) -> usize {
        let data = self.data.lock().unwrap_or_else(|e| e.into_inner());
        crate::ai_threads::max_threads_from_settings(&data["settings"])
    }

    /// 按需解密并揭示已保存的 AI API Key（区分不存在与解密失败）。
    pub fn reveal_ai_api_key(&self) -> Result<Option<String>, String> {
        let cipher = {
            let data = self.data.lock().unwrap_or_else(|e| e.into_inner());
            data["settings"]["ai"]["apiKeyEnc"]
                .as_str()
                .unwrap_or("")
                .to_string()
        };
        self.dec_checked(&cipher)
    }

    /// 读取已保存的 `settings.ai` 与解密后的 API Key（供 `ai:models` / `ai:chat` 共用）。
    pub fn ai_saved_config_and_key(&self) -> (Value, String) {
        let data = self.data.lock().unwrap_or_else(|e| e.into_inner());
        let saved = data["settings"]["ai"].clone();
        let key = self.dec(saved["apiKeyEnc"].as_str().unwrap_or(""));
        (saved, key)
    }

    /// 读取持久化的“跳过更新版本”（`settings.skippedUpdateVersion`）。
    pub fn skipped_update_version(&self) -> Option<String> {
        let data = self.data.lock().unwrap_or_else(|e| e.into_inner());
        data["settings"]["skippedUpdateVersion"]
            .as_str()
            .map(str::trim)
            .filter(|version| !version.is_empty())
            .map(str::to_string)
    }

    /// 写入或清除“跳过更新版本”并经 `Store::commit` 事务落盘。
    pub fn set_skipped_update_version(&self, version: Option<&str>) -> Result<(), String> {
        self.commit(|data| {
            if !data["settings"].is_object() {
                data["settings"] = json!({});
            }
            data["settings"]["skippedUpdateVersion"] = match version {
                Some(version) => json!(version),
                None => Value::Null,
            };
            Ok(((), true))
        })
    }

    /// 读取指定主机的 AI 访问策略（`default` / `manual` / `deny`）。
    pub fn host_ai_access(&self, host_id: &str) -> String {
        let data = self.data.lock().unwrap_or_else(|e| e.into_inner());
        data["hosts"]
            .as_array()
            .and_then(|hs| hs.iter().find(|h| h["id"] == host_id))
            .and_then(|h| h["aiAccess"].as_str())
            .unwrap_or("default")
            .to_string()
    }
}
