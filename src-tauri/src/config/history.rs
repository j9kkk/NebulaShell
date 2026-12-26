// 命令历史清洗与 CRUD(含 Batch 0C 锁内过滤提前截断优化)。
use super::Store;
use crate::term_text::skip_escape;
use serde_json::{json, Value};

// ===== 命令历史清洗 =====

/// 清洗一条命令历史:去控制序列;旧版采集把整串按键原样存下,这里按行编辑语义
/// 重放 Ctrl+C / Ctrl+G / Ctrl+U(丢弃此前内容)、Ctrl+W(删前一个词)与退格,
/// 保留换行与制表符,其余控制字符丢弃,最后去首尾空白。
pub fn clean_command(raw: &str) -> String {
    let chars: Vec<char> = raw.chars().collect();
    let mut out: Vec<char> = Vec::with_capacity(chars.len());
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        match c {
            '\x1b' => {
                i = skip_escape(&chars, i);
                continue;
            }
            '\x03' | '\x07' | '\x15' => out.clear(),
            '\x17' => {
                while out.last().is_some_and(|c| c.is_whitespace()) {
                    out.pop();
                }
                while out.last().is_some_and(|c| !c.is_whitespace()) {
                    out.pop();
                }
            }
            '\x08' | '\x7f' => {
                out.pop();
            }
            '\t' | '\n' => out.push(c),
            c if c < ' ' || ('\u{80}'..='\u{9f}').contains(&c) => {}
            c => out.push(c),
        }
        i += 1;
    }
    out.into_iter().collect::<String>().trim().to_string()
}

/// 命令历史容量:单主机保留最近 500 条,全局 5000 条。
pub const HISTORY_PER_HOST_CAP: usize = 500;
pub const HISTORY_TOTAL_CAP: usize = 5000;

/// 历史条目的主机键:主机 id 缺失/为 null 时归入空主机(不会与任何真实 id 混排)。
fn history_host(item: &Value) -> String {
    match &item["hostId"] {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

/// 按容量裁剪命令历史(数组按写入顺序,通常即时间从旧到新):先按 `at` 从新到旧选出
/// 要保留的条目(同一主机最多 500 条、全局最多 5000 条),再按原顺序保留,淘汰最旧的。
/// 幂等;返回是否有改动。
fn trim_history(history: &mut Vec<Value>) -> bool {
    if history.is_empty() {
        return false;
    }
    // 新→旧:at 大的优先;at 相同按数组下标大的(后写入的)优先
    let mut order: Vec<(i64, usize)> = history
        .iter()
        .enumerate()
        .map(|(i, item)| (item["at"].as_i64().unwrap_or(0), i))
        .collect();
    order.sort_by(|a, b| b.0.cmp(&a.0).then(b.1.cmp(&a.1)));
    let mut per_host: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    let mut keep = vec![false; history.len()];
    let mut total = 0usize;
    for (_, index) in order {
        if total >= HISTORY_TOTAL_CAP {
            break;
        }
        let host = history_host(&history[index]);
        let used = per_host.entry(host).or_insert(0);
        if *used >= HISTORY_PER_HOST_CAP {
            continue;
        }
        *used += 1;
        total += 1;
        keep[index] = true;
    }
    if keep.iter().all(|k| *k) {
        return false;
    }
    let mut i = 0;
    history.retain(|_| {
        let k = keep[i];
        i += 1;
        k
    });
    true
}

/// 清洗整份命令历史(数组按时间从旧到新):逐条 clean_command,丢掉空条目与非对象,
/// 同一主机下的同一命令只保留最新一条(不同主机的同名命令互不挤占)。幂等;返回是否有改动。
pub fn clean_history(history: &mut Vec<Value>) -> bool {
    let mut seen = std::collections::HashSet::new();
    let mut kept: Vec<Value> = Vec::with_capacity(history.len());
    for item in history.iter().rev() {
        let Some(raw) = item["cmd"].as_str() else {
            continue;
        };
        let cmd = clean_command(raw);
        if cmd.is_empty() || !seen.insert((history_host(item), cmd.clone())) {
            continue;
        }
        let mut item = item.clone();
        item["cmd"] = json!(cmd);
        kept.push(item);
    }
    kept.reverse();
    trim_history(&mut kept);
    let changed = kept != *history;
    *history = kept;
    changed
}

impl Store {
    /// 记一条命令历史（带保护态检查，IPC 入口使用）：
    /// 处于配置损坏保护态时拒绝修改内存与置脏，直接返回明确错误。
    pub fn try_add_history(&self, host_id: Value, host: Value, raw: &str) -> Result<bool, String> {
        self.ensure_writable()?;
        let cmd = clean_command(raw);
        if cmd.is_empty() {
            return Ok(false);
        }
        let key = match &host_id {
            Value::String(s) => s.clone(),
            Value::Null => String::new(),
            other => other.to_string(),
        };
        {
            let mut data = self.data.lock().unwrap();
            if !data["history"].is_array() {
                data["history"] = json!([]);
            }
            if let Some(history) = data["history"].as_array_mut() {
                history.retain(|h| {
                    !(history_host(h) == key && h["cmd"].as_str() == Some(cmd.as_str()))
                });
                history.push(json!({ "hostId": host_id, "host": host, "cmd": cmd, "at": chrono::Utc::now().timestamp_millis() }));
                trim_history(history);
            }
        }
        self.mark_dirty();
        Ok(true)
    }

    /// 记一条命令历史:清洗后为空不记;同一主机下的同一命令只保留最新一条
    /// (不同主机的同名命令各留一份);单主机最多 500 条,全局最多 5000 条。
    /// 返回是否记录了。处于配置保护态时静默拒绝不修改内存。
    pub fn add_history(&self, host_id: Value, host: Value, raw: &str) -> bool {
        self.try_add_history(host_id, host, raw).unwrap_or(false)
    }

    /// 命令历史列表(最新在前):host_id 非空时只看该主机;kw 按命令内容模糊过滤;
    /// 截断到 limit 条。直接在锁内从新到旧过滤并提前截断，不再先全量 clone 再筛选。
    pub fn history_list(&self, host_id: &str, kw: &str, limit: usize) -> Vec<Value> {
        let kw = kw.to_lowercase();
        let kw = kw.as_str();
        let limit = limit.max(1);
        let data = self.data.lock().unwrap();
        let Some(items) = data["history"].as_array() else {
            return Vec::new();
        };
        let mut out = Vec::with_capacity(limit.min(items.len()));
        for h in items.iter().rev() {
            if !host_id.is_empty() && history_host(h) != host_id {
                continue;
            }
            if !kw.is_empty() {
                // 弹窗占位文案承诺「命令内容与主机名」:两者任一命中即保留
                let hit = h["cmd"].as_str().unwrap_or("").to_lowercase().contains(kw)
                    || h["host"].as_str().unwrap_or("").to_lowercase().contains(kw);
                if !hit {
                    continue;
                }
            }
            out.push(h.clone());
            if out.len() >= limit {
                break;
            }
        }
        out
    }

    /// 清空命令历史（带保护态检查，IPC 入口使用）：保护态直接返回明确错误，不修改内存。
    pub fn try_history_clear(&self, host_id: &str) -> Result<bool, String> {
        self.ensure_writable()?;
        let removed = {
            let mut data = self.data.lock().unwrap();
            if !data["history"].is_array() {
                return Ok(false);
            }
            let before = data["history"].as_array().map(|a| a.len()).unwrap_or(0);
            if host_id.is_empty() {
                data["history"] = json!([]);
            } else if let Some(history) = data["history"].as_array_mut() {
                history.retain(|h| history_host(h) != host_id);
            }
            before != data["history"].as_array().map(|a| a.len()).unwrap_or(0)
        };
        if removed {
            // 清空是显式破坏性动作,立即落盘(置脏 + flush 走同一条去抖路径,状态不会打架)
            self.mark_dirty();
            self.flush_if_dirty();
        }
        Ok(removed)
    }

    /// 清空命令历史:host_id 非空时只清该主机。返回是否真的删除了条目(无命中或保护态不落盘)。
    pub fn history_clear(&self, host_id: &str) -> bool {
        self.try_history_clear(host_id).unwrap_or(false)
    }
}
