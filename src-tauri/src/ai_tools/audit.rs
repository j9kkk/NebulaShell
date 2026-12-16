//! AI 工具审计：命令执行与编辑留痕，写盘走阻塞线程池。

use super::now_ms;
use crate::state::AppState;
use serde_json::{json, Value};
use std::io::Write;

/// 审计：AI 经 exec 通道执行的命令不进终端也不进命令历史，必须单独留痕。
/// 写盘下放阻塞线程池，避免文件 IO 卡住 tokio worker。
pub(super) async fn audit(state: &AppState, entry: Value) {
    let dir = crate::state::default_log_dir(state.test_mode);
    let _ = tokio::task::spawn_blocking(move || write_audit_entry(&dir, entry)).await;
}

fn write_audit_entry(dir: &std::path::Path, entry: Value) {
    if std::fs::create_dir_all(dir).is_err() {
        return;
    }
    let path = dir.join("ai-audit.log");
    if std::fs::metadata(&path).is_ok_and(|m| m.len() > 10 * 1024 * 1024) {
        let _ = std::fs::rename(&path, dir.join("ai-audit.log.1"));
    }
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
    {
        let _ = writeln!(f, "{entry}");
    }
}

/// 前端记录用户的跳过/拒绝决定（这些命令没有到达后端执行）。
pub async fn tool_audit(state: &AppState, p: &Value) -> Value {
    audit(
        state,
        json!({
            "ts": now_ms(),
            "sessionId": p["sessionId"],
            "host": p["host"],
            "cmd": p["cmd"],
            "tier": p["tier"],
            "decision": p["decision"],
            "reason": p["reason"],
        }),
    )
    .await;
    json!(null)
}
