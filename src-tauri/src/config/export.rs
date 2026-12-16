// 主机导出:全量/子集导出、跳板闭包、内置密钥或口令保护的凭据块。
use super::crypto::{encrypt_builtin, encrypt_with_passphrase, CRED_ALG_PASS};
use super::{validate_jump_graph, Store};
use serde_json::{json, Value};

impl Store {
    /// 导出主机(全量,密码与密钥路径都带)。测试与 CLI 用;界面走 `export_hosts_with`。
    pub fn export_hosts(&self) -> Result<Value, String> {
        self.export_hosts_scoped(&json!({ "mode": "all" }), None, true, true)
    }

    /// 导出主机。
    ///
    /// `scope` 两种形态:`{mode:"all"}` 全量、`{mode:"ids", ids:[...]}` 只导出指定主机。
    /// ids 模式会把被依赖的跳板机一并带进来(闭包)—— 子集导出首先得是一张自洽的图,
    /// 否则 `validate_jump_graph` 会因为引用不到跳板机而整批失败。
    ///
    /// `passphrase` 为 None 时只导出内置密钥保护的密码块;给出时走口令通道。
    /// `with_passwords` / `with_key_paths` 是界面上两个**互相独立**的开关。
    pub fn export_hosts_scoped(
        &self,
        scope: &Value,
        passphrase: Option<&str>,
        with_passwords: bool,
        with_key_paths: bool,
    ) -> Result<Value, String> {
        self.export_hosts_with(scope, passphrase, with_passwords, with_key_paths)
    }

    /// 导出主机。两个开关各自决定一件事,互不依赖:
    ///
    /// - `with_passwords`:写 `credentials` 块(只含 password),内置密钥或口令加密;
    /// - `with_key_paths`:`hosts[].keyPath` 原样写出,否则写空串。
    ///
    /// 私钥正文(pasted key / passphrase)不在任何开关的覆盖范围内 —— 界面上只承诺
    /// 「导出密钥文件路径」,要连正文一起备份得等第三个开关,这里不偷偷带。
    pub fn export_hosts_with(
        &self,
        scope: &Value,
        passphrase: Option<&str>,
        with_passwords: bool,
        with_key_paths: bool,
    ) -> Result<Value, String> {
        let wanted: Option<std::collections::HashSet<String>> =
            match scope["mode"].as_str().unwrap_or("all") {
                "all" => None,
                "ids" => {
                    let ids: Vec<String> = scope["ids"]
                        .as_array()
                        .map(|a| {
                            a.iter()
                                .filter_map(|v| v.as_str())
                                .filter(|s| !s.is_empty())
                                .map(String::from)
                                .collect()
                        })
                        .unwrap_or_default();
                    if ids.is_empty() {
                        return Err("请先选择要导出的主机".into());
                    }
                    Some(ids.into_iter().collect())
                }
                other => return Err(format!("未知的导出范围: {}", other)),
            };

        // 读锁只取数据,scrypt 派生在锁外 —— 与旧实现同样的理由:派生是秒级 CPU 操作,
        // 持锁会把其它所有命令一起卡住。
        let (hosts, creds, included_jumps) = {
            let data = self.data.lock().unwrap();
            let all: Vec<Value> = data["hosts"].as_array().cloned().unwrap_or_default();

            let mut keep: std::collections::HashSet<String> = match &wanted {
                None => all
                    .iter()
                    .filter_map(|h| h["id"].as_str().map(String::from))
                    .collect(),
                Some(ids) => ids.clone(),
            };
            if wanted.is_some() {
                // 跳板闭包:图是有限的,每一轮把"被选中主机引用到、但还没在集合里"的
                // 跳板机补进来,直到不再增长。
                loop {
                    let mut grew = false;
                    for h in &all {
                        let Some(id) = h["id"].as_str() else { continue };
                        if !keep.contains(id) {
                            continue;
                        }
                        if let Some(jumps) = h["jumpIds"].as_array() {
                            for jump in jumps {
                                if let Some(jid) = jump.as_str() {
                                    if !jid.is_empty() && keep.insert(jid.to_string()) {
                                        grew = true;
                                    }
                                }
                            }
                        }
                    }
                    if !grew {
                        break;
                    }
                }
            }
            let included_jumps = match &wanted {
                None => 0usize,
                Some(ids) => keep.len().saturating_sub(ids.len()),
            };

            let picked: Vec<&Value> = all
                .iter()
                .filter(|h| {
                    h["id"]
                        .as_str()
                        .map(|id| keep.contains(id))
                        .unwrap_or(false)
                })
                .collect();
            if picked.is_empty() {
                return Err("所选主机已不存在,请刷新主机库".into());
            }

            // 密钥路径:开关关着就写空串,不给「反正只是路径」这种默认。
            // keyPath 在新机大概率失效,却会让导进来的主机看起来配好了 keys —— 只在用户明确要时才带。
            let hosts: Vec<Value> = picked
                .iter()
                .map(|h| {
                    let key_path = if with_key_paths {
                        h["keyPath"].clone()
                    } else {
                        json!("")
                    };
                    let is_vnc = h["protocol"].as_str() == Some("vnc");
                    let mut out = json!({
                        "id": h["id"], "name": h["name"], "host": h["host"],
                        "protocol": h["protocol"].as_str().filter(|s| !s.is_empty()).unwrap_or("ssh"),
                        "port": h["port"], "username": h["username"],
                        "domain": h["domain"].as_str().unwrap_or(""),
                        "authType": h["authType"], "keyPath": key_path, "group": h["group"], "tags": h["tags"],
                        "opsNote": h["opsNote"].as_str().unwrap_or(""),
                        "jumpIds": h["jumpIds"], "initcmd": h["initcmd"], "cloud": h["cloud"],
                        "sessionLog": h["sessionLog"].as_str().unwrap_or("default"),
                        "aiAccess": h["aiAccess"].as_str().unwrap_or("default"),
                    });
                    // VNC 主机导出全部 vnc* 字段；SSH/RDP 导出结构保持原样零回归
                    if is_vnc {
                        out["vncAuth"] = h["vncAuth"].as_str().unwrap_or("ard").into();
                        out["vncSshTunnel"] = h["vncSshTunnel"].as_bool().unwrap_or(false).into();
                        out["vncQuality"] = h["vncQuality"].as_str().unwrap_or("auto").into();
                        out["vncColorDepth"] = h["vncColorDepth"].as_i64().unwrap_or(24).into();
                        out["vncClipboard"] = h["vncClipboard"].as_bool().unwrap_or(true).into();
                        out["vncViewOnly"] = h["vncViewOnly"].as_bool().unwrap_or(false).into();
                        out["vncScaleFit"] = h["vncScaleFit"].as_bool().unwrap_or(true).into();
                        out["vncRetina"] = h["vncRetina"].as_bool().unwrap_or(true).into();
                    }
                    out
                })
                .collect();
            // 凭据块只装密码:私钥正文与 passphrase 不归任何开关管,一律不写。
            let creds: Vec<Value> = if with_passwords {
                picked
                    .iter()
                    .map(|h| {
                        json!({
                            "id": h["id"], "host": h["host"], "port": h["port"], "username": h["username"],
                            "password": self.dec(h["passwordEnc"].as_str().unwrap_or("")),
                        })
                    })
                    .collect()
            } else {
                Vec::new()
            };
            (hosts, creds, included_jumps)
        };

        validate_jump_graph(&hosts)?;
        let (block, passwords_included) = if with_passwords {
            let plain = serde_json::to_string(&creds).map_err(|e| e.to_string())?;
            // 默认内置密钥(零输入);用户显式开了「用口令加密」才走口令通道。
            let block = match passphrase.filter(|p| !p.trim().is_empty()) {
                Some(pass) => json!({
                    "alg": CRED_ALG_PASS,
                    "blob": encrypt_with_passphrase(pass, plain.as_bytes())?,
                }),
                None => encrypt_builtin(plain.as_bytes())?,
            };
            (json!(block), true)
        } else {
            (Value::Null, false)
        };
        let out = json!({
            "app": "nebulashell", "version": 4,
            "exportedAt": chrono::Utc::now().to_rfc3339(),
            "hosts": hosts,
            // 非敏感字段明文;密码只在 credentials 里(内置密钥或口令加密)
            "passwordsIncluded": passwords_included,
            "keyPathsIncluded": with_key_paths,
            "credentials": block,
            // 只给调用方提示用,导入端忽略该字段
            "includedJumps": included_jumps,
        });
        Ok(out)
    }
}
