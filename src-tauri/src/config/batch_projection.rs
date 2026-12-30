// 批量执行专用的主机与跳板链只读投影：在短锁内仅按引用抽取选中目标及其跳板链的
// 轻量连接身份字段，避免克隆完整 Store 或提前解密任何敏感凭据。
use super::Store;
use serde_json::Value;
use std::collections::HashMap;

/// 单台主机（目标或跳板）的连接身份字段，与 `ssh::connect` 实际建连取值保持同口径。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HostConnectionIdentity {
    pub protocol: String,
    pub host: String,
    pub port: i64,
    pub username: String,
}

/// 跳板链单跳冻结快照：保留跳板主机 ID 及其启动时的连接身份（缺失时为 `None`）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct JumpHopProjection {
    pub host_id: String,
    pub identity: Option<HostConnectionIdentity>,
}

/// 批量目标的冻结投影：目标自身连接身份 + 实际连接使用的有序跳板链快照。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BatchTargetProjection {
    pub identity: HostConnectionIdentity,
    pub jump_chain: Vec<JumpHopProjection>,
}

pub fn extract_host_connection_identity(host: &Value) -> HostConnectionIdentity {
    let protocol = host["protocol"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or("ssh")
        .to_string();
    let host_addr = host["host"].as_str().unwrap_or("").to_string();
    let port = host["port"].as_i64().unwrap_or(22);
    let username = host["username"].as_str().unwrap_or("root").to_string();
    HostConnectionIdentity {
        protocol,
        host: host_addr,
        port,
        username,
    }
}

pub fn extract_jump_ids(host: &Value) -> Vec<String> {
    host["jumpIds"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|item| item.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default()
}

impl Store {
    /// 仅从锁内按引用投影选中目标及其跳板链的连接身份字段：
    /// 不调用 `Store::snapshot()` 克隆整份配置，不读取无关主机/历史/设置，也不解密凭据。
    pub fn project_batch_targets(&self, host_ids: &[String]) -> Vec<Option<BatchTargetProjection>> {
        if host_ids.is_empty() {
            return Vec::new();
        }
        let data = self.data.lock().unwrap_or_else(|e| e.into_inner());
        let Some(hosts) = data["hosts"].as_array() else {
            return vec![None; host_ids.len()];
        };
        let mut by_id: HashMap<&str, &Value> = HashMap::with_capacity(hosts.len());
        for host in hosts {
            if let Some(id) = host["id"].as_str() {
                by_id.insert(id, host);
            }
        }
        host_ids
            .iter()
            .map(|host_id| {
                let host = *by_id.get(host_id.as_str())?;
                let identity = extract_host_connection_identity(host);
                let jump_chain = extract_jump_ids(host)
                    .into_iter()
                    .map(|jid| {
                        let hop_identity = by_id
                            .get(jid.as_str())
                            .map(|jump| extract_host_connection_identity(jump));
                        JumpHopProjection {
                            host_id: jid,
                            identity: hop_identity,
                        }
                    })
                    .collect();
                Some(BatchTargetProjection {
                    identity,
                    jump_chain,
                })
            })
            .collect()
    }
}
