// 主机 CRUD、批量操作、字段归一化、跳板链环检测与 merge。
use super::{protocol_defaults, validate_jump_graph, Store};
use serde_json::{json, Value};

/// 归一 VNC 主机字段：输入给了值就按白名单归一，缺省时对 VNC 主机补默认值。
/// 非法枚举/类型回落到默认档，不把保存卡死；非 VNC 主机缺省时保持原样。
fn apply_vnc_fields(host: &mut Value, input: &Value) {
    let is_vnc = host["protocol"].as_str() == Some("vnc");
    let pick_enum = |host: &mut Value, key: &str, allowed: &[&str], default: &str| {
        let incoming = &input[key];
        if let Some(v) = incoming.as_str() {
            host[key] = json!(if allowed.contains(&v) { v } else { default });
        } else if !incoming.is_null() {
            host[key] = json!(default);
        } else if is_vnc && !host[key].as_str().is_some_and(|v| allowed.contains(&v)) {
            host[key] = json!(default);
        }
    };
    pick_enum(host, "vncAuth", &["ard", "vnc-password"], "ard");
    pick_enum(
        host,
        "vncQuality",
        &["auto", "high", "medium", "low"],
        "auto",
    );
    let incoming_depth = &input["vncColorDepth"];
    if !incoming_depth.is_null() {
        let depth = match incoming_depth.as_i64() {
            Some(v @ (24 | 16 | 8)) => v,
            _ => 24,
        };
        host["vncColorDepth"] = json!(depth);
    } else if is_vnc && !matches!(host["vncColorDepth"].as_i64(), Some(24 | 16 | 8)) {
        host["vncColorDepth"] = json!(24);
    }
    for (key, default) in [
        ("vncSshTunnel", false),
        ("vncClipboard", true),
        ("vncViewOnly", false),
        ("vncScaleFit", true),
        ("vncRetina", true),
    ] {
        if !input[key].is_null() {
            host[key] = json!(input[key].as_bool().unwrap_or(default));
        } else if is_vnc && !host[key].is_boolean() {
            host[key] = json!(default);
        }
    }
}

/// 云实例身份是否同一台:provider + instanceId 相同,且 accountId/region
/// 有一侧为空(旧配置)或完全一致。
pub(super) fn cloud_same_instance(old: &Value, cloud: &Value) -> bool {
    old["provider"] == cloud["provider"]
        && old["instanceId"] == cloud["instanceId"]
        && ["accountId", "region"].iter().all(|key| {
            let a = old[*key].as_str().unwrap_or("").trim();
            let b = cloud[*key].as_str().unwrap_or("").trim();
            a.is_empty() || b.is_empty() || a == b
        })
}

// Account + service + region + instance ID form the cloud-managed identity. Older
// configs may lack account/region; only upgrade an unambiguous legacy match.
fn cloud_match(hosts: &[Value], cloud: &Value) -> Result<Option<usize>, String> {
    if cloud["provider"].as_str().unwrap_or("").is_empty()
        || cloud["instanceId"].as_str().unwrap_or("").is_empty()
    {
        return Ok(None);
    }
    let matches: Vec<usize> = hosts
        .iter()
        .enumerate()
        .filter_map(|(i, h)| cloud_same_instance(&h["cloud"], cloud).then_some(i))
        .collect();
    match matches.as_slice() {
        [] => Ok(None),
        [i] => Ok(Some(*i)),
        _ => Err("云实例身份不明确，请指定账号、地域或主机 ID".into()),
    }
}

fn host_error_label(input: &Value) -> String {
    for key in ["name", "host"] {
        if let Some(s) = input[key].as_str().map(str::trim).filter(|s| !s.is_empty()) {
            return s.to_string();
        }
    }
    "未命名".to_string()
}

impl Store {
    fn apply_host_to_candidate(
        &self,
        input: &Value,
        cloud_accounts: Option<&Vec<Value>>,
        candidate: &mut Vec<Value>,
    ) -> Result<String, String> {
        if !input.is_object() {
            return Err("主机参数必须是对象".into());
        }
        let host_field = input["host"].as_str().unwrap_or("");
        if host_field.trim().is_empty() {
            return Err("主机地址不能为空".into());
        }
        // 若本次保存显式携带非空云账号引用，必须在事务内复核该账号仍存在于 cloudAccounts，
        // 防止云账号刚被删除后旧发现列表把悬空 accountId 重新写回主机库。
        if let Some(account_id) = input
            .get("cloud")
            .and_then(|c| c.get("accountId"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let exists = cloud_accounts
                .is_some_and(|list| list.iter().any(|a| a["id"].as_str() == Some(account_id)));
            if !exists {
                return Err("关联的云账号已删除，请刷新云主机列表".into());
            }
        }
        let by_id = input["id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .and_then(|id| candidate.iter().position(|h| h["id"] == *id));
        let idx = if by_id.is_some() {
            by_id
        } else {
            cloud_match(candidate, &input["cloud"])?
        };
        // A cloud refresh owns IP/cloud metadata, not the user's login/preferences.
        let preserve = idx.is_some() && by_id.is_none() && !input["cloud"].is_null();
        let host = self.merge_host(input, idx.map(|i| &candidate[i]), preserve)?;
        let id = host["id"].as_str().unwrap_or("").to_string();
        match idx {
            Some(i) => candidate[i] = host,
            None => candidate.push(host),
        }
        Ok(id)
    }

    /// 运行时解密后的主机完整对象(含 password/privateKey/passphrase 明文)
    pub fn host_full(&self, id: &str) -> Result<Value, String> {
        let data = self.data.lock().unwrap();
        let hosts = data["hosts"].as_array().ok_or("主机列表损坏")?;
        let h = hosts
            .iter()
            .find(|h| h["id"] == *id)
            .cloned()
            .ok_or_else(|| {
                format!(
                    "主机不存在: 查询 {} 在 {:?} (store={:p})",
                    id,
                    hosts
                        .iter()
                        .map(|x| x["id"].as_str().unwrap_or(""))
                        .collect::<Vec<_>>(),
                    self
                )
            })?;
        let mut out = h.clone();
        if out["protocol"].as_str().filter(|s| !s.is_empty()).is_none() {
            out["protocol"] = json!("ssh");
        }
        if out["domain"].is_null() {
            out["domain"] = json!("");
        }
        for field in ["password", "privateKey", "passphrase"] {
            let cipher = h[format!("{}Enc", field)].as_str().unwrap_or("");
            out[field] = json!(self.dec(cipher));
        }
        Ok(out)
    }

    /// 显式按需揭示单台主机的敏感凭据（`hosts:revealSecret`）：
    /// 区分「未设置密码（返回空串）」与「密文损坏/不可解密（返回明确错误）」。
    pub fn reveal_host_secret(&self, id: &str, field: &str) -> Result<String, String> {
        let cipher = {
            let data = self.data.lock().unwrap();
            let hosts = data["hosts"].as_array().ok_or("主机列表损坏")?;
            let h = hosts
                .iter()
                .find(|h| h["id"] == *id)
                .ok_or_else(|| format!("主机不存在: {id}"))?;
            h[format!("{field}Enc")].as_str().unwrap_or("").to_string()
        };
        Ok(self.dec_checked(&cipher)?.unwrap_or_default())
    }

    /// 保存主机:敏感字段仅在显式提供非空值时更新(编辑留空保持不变,与 Electron 版一致)
    pub fn save_host(&self, input: &Value) -> Result<Value, String> {
        let host_field = input["host"].as_str().unwrap_or("");
        if host_field.trim().is_empty() {
            return Err("主机地址不能为空".into());
        }
        let host_id = self.commit(|data| {
            let cloud_accounts = data["settings"]["cloudAccounts"].as_array().cloned();
            let hosts = data["hosts"].as_array_mut().ok_or("主机列表损坏")?;
            let mut candidate = hosts.clone();
            let id =
                self.apply_host_to_candidate(input, cloud_accounts.as_ref(), &mut candidate)?;
            validate_jump_graph(&candidate)?;
            *hosts = candidate;
            Ok((id, true))
        })?;
        self.public_host(&host_id)
            .ok_or_else(|| "保存后读取失败".into())
    }

    /// 批量保存主机:全部校验合并通过后一次加锁、一次原子落盘(100 台 = 1 次写盘而非 100 次)。
    /// 任一台校验、云账号核验、云实例匹配、凭据加密、跳板图校验或写盘失败时整批回滚,不留半截提交。
    pub fn save_hosts(&self, inputs: &[Value]) -> Result<Vec<Value>, String> {
        if inputs.is_empty() {
            return Ok(Vec::new());
        }
        let saved_raw = self.commit(|data| {
            let cloud_accounts = data["settings"]["cloudAccounts"].as_array().cloned();
            let hosts = data["hosts"].as_array_mut().ok_or("主机列表损坏")?;
            let mut candidate = hosts.clone();
            let mut saved_ids = Vec::with_capacity(inputs.len());
            for (i, input) in inputs.iter().enumerate() {
                let id = self
                    .apply_host_to_candidate(input, cloud_accounts.as_ref(), &mut candidate)
                    .map_err(|e| {
                        format!("第 {} 台主机（{}）：{}", i + 1, host_error_label(input), e)
                    })?;
                saved_ids.push(id);
            }
            validate_jump_graph(&candidate)?;
            let index_by_id: std::collections::HashMap<&str, usize> = candidate
                .iter()
                .enumerate()
                .filter_map(|(idx, h)| h["id"].as_str().map(|id| (id, idx)))
                .collect();
            let mut committed = Vec::with_capacity(saved_ids.len());
            for id in &saved_ids {
                let &idx = index_by_id
                    .get(id.as_str())
                    .ok_or_else(|| "保存后读取失败".to_string())?;
                committed.push(candidate[idx].clone());
            }
            *hosts = candidate;
            Ok((committed, true))
        })?;
        Ok(saved_raw
            .iter()
            .map(|h| self.public_host_value(h))
            .collect())
    }

    pub(super) fn merge_host(
        &self,
        input: &Value,
        existing: Option<&Value>,
        preserve: bool,
    ) -> Result<Value, String> {
        let host_field = input["host"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .ok_or("主机地址不能为空")?;
        let (host, is_new) = match existing {
            Some(host) => (host.clone(), false),
            None => {
                let id = input["id"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .map(String::from)
                    .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
                let proto = match input["protocol"].as_str() {
                    Some("rdp") => "rdp",
                    Some("vnc") => "vnc",
                    _ => "ssh",
                };
                let (default_port, default_user) = protocol_defaults(proto);
                let domain = input["domain"].as_str().unwrap_or("").trim();
                (
                    json!({
                        "id": id,
                        "name": input["name"].as_str().unwrap_or(host_field),
                        "host": host_field,
                        "protocol": proto,
                        "port": input["port"].as_i64().unwrap_or(default_port),
                        "username": input["username"].as_str().unwrap_or(default_user),
                        "domain": domain,
                        "authType": input["authType"].as_str().unwrap_or("password"),
                        "keyPath": "", "group": "", "tags": [], "opsNote": "",
                        "jumpIds": [], "initcmd": "", "sessionLog": "default",
                        "cloud": null, "createdAt": chrono::Utc::now().timestamp_millis(),
                        "password": "", "privateKey": "", "passphrase": ""
                    }),
                    true,
                )
            }
        };
        let mut host = host;
        if host["protocol"]
            .as_str()
            .filter(|s| !s.is_empty())
            .is_none()
        {
            host["protocol"] = json!("ssh");
        }
        if host["domain"].is_null() {
            host["domain"] = json!("");
        }
        // 运维备注是可选短文本字段：没有历史兼容包袱，缺省统一成空串。
        if host["opsNote"].is_null() {
            host["opsNote"] = json!("");
        }
        // Track a discovered name until the user edits it. Legacy/file-imported
        // names have no baseline and are always preserved on cloud refresh.
        if is_new
            && input["id"].as_str().filter(|id| !id.is_empty()).is_none()
            && !input["cloud"].is_null()
        {
            host["cloudImportedName"] = host["name"].clone();
        } else if preserve
            && host["cloudNameEdited"] != json!(true)
            && !host["cloudImportedName"].is_null()
            && host["name"] == host["cloudImportedName"]
            && !input["name"].is_null()
        {
            host["name"] = input["name"].clone();
            host["cloudImportedName"] = input["name"].clone();
        } else if !is_new && !preserve && !host["cloud"].is_null() && !input["name"].is_null() {
            host["cloudNameEdited"] = json!(true);
        }
        host["host"] = json!(host_field);
        if !preserve {
            for field in [
                "name", "port", "username", "authType", "group", "tags", "opsNote", "keyPath",
                "jumpIds", "initcmd",
            ] {
                if !input[field].is_null() {
                    host[field] = input[field].clone();
                }
            }
            if let Some(p) = input["protocol"].as_str() {
                host["protocol"] = json!(match p {
                    "rdp" => "rdp",
                    "vnc" => "vnc",
                    _ => "ssh",
                });
            }
            // VNC 主机的全部 vnc* 字段：白名单归一，缺省补默认值
            apply_vnc_fields(&mut host, input);
            if let Some(d) = input["domain"].as_str() {
                host["domain"] = json!(d.trim());
            }
            // 远程桌面帧率:0 = 不限,其余只接受 15/24/30/60 这几档,非法值按默认 30
            // 远程桌面显示/体验/网络三段:整对象透传,字段校验在 rdp.rs 解析时做
            for key in ["rdpDisplay", "rdpExperience", "rdpNetwork", "rdpLaunch"] {
                if input[key].is_object() {
                    host[key] = input[key].clone();
                }
            }
            if let Some(fps) = input["rdpFrameRate"].as_u64() {
                host["rdpFrameRate"] = json!(match fps {
                    0 | 15 | 24 | 30 | 60 => fps,
                    _ => 30,
                });
            }
            // 会话日志覆盖:default(跟随全局)/ always(总是自动记录)/ never(从不);
            // 非法值归一为 default,不报错 —— 编辑器之外的手改配置不该把保存卡死
            match input["sessionLog"].as_str() {
                Some("always") | Some("never") => {
                    host["sessionLog"] = input["sessionLog"].clone();
                }
                Some(_) | None => host["sessionLog"] = json!("default"),
            }
            // AI 访问策略:default / manual(只允许手动确认)/ deny(禁止);
            // 未传则保留原值,旧版编辑器保存时不会把策略冲掉
            match input["aiAccess"].as_str() {
                Some("manual") | Some("deny") => host["aiAccess"] = input["aiAccess"].clone(),
                Some(_) => host["aiAccess"] = json!("default"),
                None => {}
            }
        }
        if !input["cloud"].is_null() {
            let mut cloud = input["cloud"].clone();
            if let Some(obj) = cloud.as_object_mut() {
                if let Some(raw_id) = obj.get("accountId").and_then(Value::as_str) {
                    let trimmed = raw_id.trim();
                    obj.insert(
                        "accountId".into(),
                        if trimmed.is_empty() {
                            Value::Null
                        } else {
                            json!(trimmed)
                        },
                    );
                }
            }
            host["cloud"] = cloud;
        }
        let clear = input["clearSecrets"].as_array();
        if !input["clearSecrets"].is_null() && clear.is_none() {
            return Err("clearSecrets 必须是凭据字段数组".into());
        }
        if let Some(fields) = clear {
            if fields
                .iter()
                .any(|f| !matches!(f.as_str(), Some("password" | "privateKey" | "passphrase")))
            {
                return Err("不能清除未知凭据字段".into());
            }
        }
        // 敏感字段:仅在提供非空值时更新
        for field in ["password", "privateKey", "passphrase"] {
            let plain = input[field].as_str().unwrap_or("");
            let cipher_field = format!("{}Enc", field);
            if clear
                .map(|fields| fields.iter().any(|f| f == field))
                .unwrap_or(false)
            {
                host[&cipher_field] = json!("");
                host.as_object_mut().unwrap().remove(field);
                if field == "privateKey" {
                    host["keyPath"] = json!("");
                }
            } else if !plain.is_empty()
                && (!preserve
                    || matches!(
                        self.dec_checked(host[&cipher_field].as_str().unwrap_or("")),
                        Ok(None)
                    ))
            {
                host[&cipher_field] = json!(self.enc(plain)?);
            } else if is_new {
                host[format!("{}Enc", field)] = json!("");
            }
        }
        Ok(host)
    }

    fn public_host_value(&self, h: &Value) -> Value {
        let dec_stat = |f: &str| {
            let s = self.dec(h[format!("{}Enc", f)].as_str().unwrap_or(""));
            (!s.is_empty(), s.chars().count())
        };
        let (has_pw, pw_len) = dec_stat("password");
        let (has_key, _) = dec_stat("privateKey");
        let (has_pp, pp_len) = dec_stat("passphrase");
        let mut out = h.clone();
        if out["protocol"].as_str().filter(|s| !s.is_empty()).is_none() {
            out["protocol"] = json!("ssh");
        }
        if out["domain"].is_null() {
            out["domain"] = json!("");
        }
        out["hasPassword"] = json!(has_pw);
        out["passwordLen"] = json!(pw_len);
        out["hasKey"] = json!(has_key);
        out["hasPassphrase"] = json!(has_pp);
        out["passphraseLen"] = json!(pp_len);
        // Never leak either encrypted or legacy plaintext credentials over IPC.
        for f in [
            "password",
            "privateKey",
            "passphrase",
            "passwordEnc",
            "privateKeyEnc",
            "passphraseEnc",
        ] {
            out.as_object_mut().unwrap().remove(f);
        }
        out
    }

    /// 公开形态(不含明文凭据,带 hasPassword/passwordLen 等)
    pub fn public_host(&self, id: &str) -> Option<Value> {
        let h = {
            let data = self.data.lock().unwrap();
            data["hosts"]
                .as_array()?
                .iter()
                .find(|h| h["id"] == *id)?
                .clone()
        };
        Some(self.public_host_value(&h))
    }

    pub fn list_hosts(&self) -> Vec<Value> {
        // 先克隆再算公开形态:public_host 会再拿锁,std Mutex 不可重入
        let hosts: Vec<Value> = {
            let data = self.data.lock().unwrap();
            data["hosts"].as_array().cloned().unwrap_or_default()
        };
        hosts
            .iter()
            .map(|h| {
                self.public_host(h["id"].as_str().unwrap_or(""))
                    .unwrap_or_else(|| h.clone())
            })
            .collect()
    }

    pub fn delete_host(&self, id: &str) -> Result<i64, String> {
        self.commit(|data| {
            let hosts = data["hosts"].as_array_mut().ok_or("主机列表损坏")?;
            let before = hosts.len() as i64;
            hosts.retain(|h| h["id"] != *id);
            let removed = before - hosts.len() as i64;
            for host in hosts {
                if let Some(jumps) = host["jumpIds"].as_array_mut() {
                    jumps.retain(|jump| jump != id);
                }
            }
            Ok((removed, true))
        })
    }

    /// 批量删除:一次加锁、一次落盘,并清理跳板机对这种主机的悬空引用。
    /// 与 delete_host 的区别只是不重复写盘(100 台 = 1 次全量写而非 100 次)。
    pub fn delete_hosts(&self, ids: &[String]) -> Result<Value, String> {
        if ids.is_empty() {
            return Ok(json!({ "deleted": 0, "skipped": [] }));
        }
        let wanted: std::collections::HashSet<&str> = ids.iter().map(|s| s.as_str()).collect();
        self.commit(|data| {
            let hosts = data["hosts"].as_array_mut().ok_or("主机列表损坏")?;
            let before = hosts.len();
            let found: std::collections::HashSet<String> = hosts
                .iter()
                .filter_map(|h| h["id"].as_str())
                .filter(|id| wanted.contains(id))
                .map(String::from)
                .collect();
            hosts.retain(|h| {
                h["id"]
                    .as_str()
                    .map(|id| !wanted.contains(id))
                    .unwrap_or(true)
            });
            let deleted = before - hosts.len();
            // 被删的主机可能还挂在别人的跳板链上:一并摘掉,且保持跳板图无环。
            if !found.is_empty() {
                for host in hosts.iter_mut() {
                    if let Some(jumps) = host["jumpIds"].as_array_mut() {
                        jumps.retain(|jump| {
                            jump.as_str().map(|id| !found.contains(id)).unwrap_or(true)
                        });
                    }
                }
            }
            let skipped: Vec<Value> = ids
                .iter()
                .filter(|id| !found.contains(*id))
                .map(|id| json!({ "id": id, "reason": "主机不存在" }))
                .collect();
            Ok((json!({ "deleted": deleted, "skipped": skipped }), true))
        })
    }

    /// 重排主机顺序。顺序没有独立字段 —— 它就是 hosts 数组本身的次序
    /// (list_hosts 直接返回该数组,且没有任何逻辑依赖下标做持久化引用:
    /// 云端实例匹配用 provider+instanceId,跳板机引用用 id 字符串)。
    /// `ordered_ids` 里未出现的主机保持相对次序追加到末尾,保证不丢主机。
    pub fn reorder_hosts(&self, ordered_ids: &[String]) -> Result<usize, String> {
        self.commit(|data| {
            let hosts = data["hosts"].as_array().ok_or("主机列表损坏")?.clone();
            let mut by_id: std::collections::HashMap<&str, &Value> =
                std::collections::HashMap::new();
            for h in &hosts {
                if let Some(id) = h["id"].as_str() {
                    by_id.insert(id, h);
                }
            }
            let mut out: Vec<Value> = Vec::with_capacity(hosts.len());
            let mut used: std::collections::HashSet<&str> = std::collections::HashSet::new();
            for id in ordered_ids {
                if let Some(host) = by_id.get(id.as_str()) {
                    if used.insert(id.as_str()) {
                        out.push((*host).clone());
                    }
                }
            }
            for h in &hosts {
                let keep = match h["id"].as_str() {
                    Some(id) => !used.contains(id),
                    None => true,
                };
                if keep {
                    out.push(h.clone());
                }
            }
            let changed = out.len() == hosts.len()
                && out
                    .iter()
                    .zip(hosts.iter())
                    .any(|(a, b)| a["id"] != b["id"]);
            let count = if changed { out.len() } else { 0 };
            if changed {
                data["hosts"] = json!(out);
            }
            Ok((count, changed))
        })
    }

    /// 批量更新分组 / 标签。一次加锁一次落盘 —— 循环调 save_host 会为每台主机
    /// 全量重写整份配置(含全部加密凭据),100 台即 100 次全量落盘。
    /// patch: { group?: string, addTags?: [string], removeTags?: [string] }
    /// 同一次调用里 add 先于 remove 应用,便于"打新标签并摘旧标签"。
    pub fn bulk_update_hosts(&self, ids: &[String], patch: &Value) -> Result<Value, String> {
        let group = patch["group"].as_str();
        let add_tags: Vec<String> = patch["addTags"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|t| t.as_str())
                    .map(str::trim)
                    .filter(|t| !t.is_empty())
                    .map(String::from)
                    .collect()
            })
            .unwrap_or_default();
        let remove_tags: Vec<String> = patch["removeTags"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|t| t.as_str())
                    .map(str::trim)
                    .filter(|t| !t.is_empty())
                    .map(String::from)
                    .collect()
            })
            .unwrap_or_default();
        if group.is_none() && add_tags.is_empty() && remove_tags.is_empty() {
            return Err("没有要更新的字段".into());
        }
        let wanted: std::collections::HashSet<&str> = ids.iter().map(|s| s.as_str()).collect();
        self.commit(|data| {
            let hosts = data["hosts"].as_array_mut().ok_or("主机列表损坏")?;
            let mut updated = 0;
            let mut found: std::collections::HashSet<String> = std::collections::HashSet::new();
            for host in hosts.iter_mut() {
                let id = match host["id"].as_str() {
                    Some(id) if wanted.contains(id) => id.to_owned(),
                    _ => continue,
                };
                found.insert(id);
                if let Some(g) = group {
                    host["group"] = json!(g.trim());
                }
                if !add_tags.is_empty() || !remove_tags.is_empty() {
                    let mut tags: Vec<String> = host["tags"]
                        .as_array()
                        .map(|a| {
                            a.iter()
                                .filter_map(|t| t.as_str())
                                .map(String::from)
                                .collect()
                        })
                        .unwrap_or_default();
                    for t in &add_tags {
                        if !tags.iter().any(|x| x == t) {
                            tags.push(t.clone());
                        }
                    }
                    tags.retain(|t| !remove_tags.iter().any(|r| r == t));
                    host["tags"] = json!(tags);
                }
                updated += 1;
            }
            let skipped: Vec<Value> = ids
                .iter()
                .filter(|id| !found.contains(*id))
                .map(|id| json!({ "id": id, "reason": "主机不存在" }))
                .collect();
            Ok((
                json!({ "updated": updated, "skipped": skipped }),
                updated > 0,
            ))
        })
    }

    /// 克隆主机:副本**紧跟在原主机之后**,而不是追加到列表末尾 ——
    /// 侧栏与主机库里点「复制」后,新行应该就出现在眼皮底下。
    /// 单次事务原子落盘：写盘失败时不污染内存、不留半截副本。
    pub fn clone_host(&self, id: &str) -> Result<Value, String> {
        let full = self.host_full(id)?;
        let mut payload = full.clone();
        payload["id"] = json!(null);
        payload["name"] = json!(format!(
            "{} 副本",
            full["name"]
                .as_str()
                .unwrap_or_else(|| full["host"].as_str().unwrap_or(""))
        ));
        payload["cloud"] = json!(null);
        let new_id = self.commit(|data| {
            let hosts = data["hosts"].as_array_mut().ok_or("主机列表损坏")?;
            let host = self.merge_host(&payload, None, false)?;
            let new_id = host["id"].as_str().unwrap_or("").to_owned();
            let mut candidate = hosts.clone();
            let at = candidate
                .iter()
                .position(|h| h["id"] == json!(id))
                .map(|i| i + 1)
                .unwrap_or(candidate.len());
            candidate.insert(at, host);
            validate_jump_graph(&candidate)?;
            *hosts = candidate;
            Ok((new_id, true))
        })?;
        self.public_host(&new_id)
            .ok_or_else(|| "克隆后读取失败".to_string())
    }
}
