// 导入匹配索引:身份 token / 端点 / 云实例各建一次,匹配 O(1) 查表。
use super::hosts::cloud_same_instance;
use super::import::cred_key;
use serde_json::Value;

/// 导入匹配索引:身份 token / 端点 / 云实例各建一次,匹配从「每台主机扫全表」
/// 变成 O(1) 查表。
///
/// 为什么需要它(F-16):落盘路径会边建边扫 —— 新主机进 `staged` 后,下一条又要
/// 全量扫一遍(且为每台主机现算一次 `cred_key`),5000 台约 3×5000²/2 次扫描,
/// debug 实测 apply 10.4s / inspect 118ms 的差就差在这里(dry_run 不往 staged 加
/// 主机,所以预检没露馅)。预检与落盘共用同一份索引,语义与全表扫描完全等价。
pub(super) struct MatchIndex {
    /// importSourceId / id / importSourceIds 里出现过的 token → 首次出现的主机下标
    identity: std::collections::HashMap<String, usize>,
    /// cred_key(host/port/username) → 主机下标列表(按 staged 顺序)
    endpoints: std::collections::HashMap<String, Vec<usize>>,
    /// (cloud.provider, cloud.instanceId) → 主机下标列表
    cloud: std::collections::HashMap<(String, String), Vec<usize>>,
}

impl MatchIndex {
    pub(super) fn build(hosts: &[Value]) -> Self {
        let mut idx = Self {
            identity: std::collections::HashMap::new(),
            endpoints: std::collections::HashMap::new(),
            cloud: std::collections::HashMap::new(),
        };
        for (i, h) in hosts.iter().enumerate() {
            idx.add(i, h);
        }
        idx
    }

    /// 登记一台主机。新主机 push 进 staged 后必须调用,否则后续行匹配不到它
    /// (旧实现靠全表扫描天然看见)。
    pub(super) fn add(&mut self, i: usize, h: &Value) {
        for token in ["importSourceId", "id"]
            .iter()
            .filter_map(|f| h[*f].as_str())
            .filter(|s| !s.is_empty())
        {
            self.identity.entry(token.to_owned()).or_insert(i);
        }
        if let Some(ids) = h["importSourceIds"].as_array() {
            for id in ids
                .iter()
                .filter_map(|v| v.as_str())
                .filter(|s| !s.is_empty())
            {
                self.identity.entry(id.to_owned()).or_insert(i);
            }
        }
        self.endpoints.entry(cred_key(h)).or_default().push(i);
        let c = &h["cloud"];
        if let (Some(p), Some(inst)) = (c["provider"].as_str(), c["instanceId"].as_str()) {
            // 与 cloud_match 口径一致:provider/instanceId 任一为空即不参与云身份匹配
            if !p.is_empty() && !inst.is_empty() {
                self.cloud
                    .entry((p.to_owned(), inst.to_owned()))
                    .or_default()
                    .push(i);
            }
        }
    }

    pub(super) fn by_source(&self, id: &str) -> Option<usize> {
        self.identity.get(id).copied()
    }

    /// 端点兜底:只有「未被认领的同端点主机恰好 1 台」才算匹配,
    /// 所以见到第二台就能收工(同端点上千台时仍是 O(1))。
    pub(super) fn by_endpoint(
        &self,
        item: &Value,
        hosts: &[Value],
        claimed: &std::collections::HashSet<usize>,
    ) -> Option<usize> {
        let cands = self.endpoints.get(&cred_key(item))?;
        let mut found = None;
        for &i in cands {
            if claimed.contains(&i) {
                continue;
            }
            // 文件里带云身份时,只跟本地没有云身份的机器做端点匹配
            if !item["cloud"].is_null() && !hosts[i]["cloud"].is_null() {
                continue;
            }
            if found.is_some() {
                return None; // 不止一台 → 不唯一,不做端点兜底
            }
            found = Some(i);
        }
        found
    }

    /// 云身份匹配:等价于 cloud_match(含「多台命中 → 身份不明确」),但走索引。
    pub(super) fn by_cloud(&self, hosts: &[Value], cloud: &Value) -> Result<Option<usize>, String> {
        let (Some(p), Some(inst)) = (cloud["provider"].as_str(), cloud["instanceId"].as_str())
        else {
            return Ok(None);
        };
        if p.is_empty() || inst.is_empty() {
            return Ok(None);
        }
        let Some(cands) = self.cloud.get(&(p.to_owned(), inst.to_owned())) else {
            return Ok(None);
        };
        let matches: Vec<usize> = cands
            .iter()
            .copied()
            .filter(|&i| cloud_same_instance(&hosts[i]["cloud"], cloud))
            .collect();
        match matches.as_slice() {
            [] => Ok(None),
            [i] => Ok(Some(*i)),
            _ => Err("云实例身份不明确，请指定账号、地域或主机 ID".into()),
        }
    }
}
