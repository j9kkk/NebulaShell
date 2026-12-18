//! 录制入口隔离：AiLink 临时会话不拥有终端录制元数据。
//!
//! `log:start` 曾经只看 `sessionId` 就建录制文件、入 `state.logs` 并写
//! `state.log_hosts`（原 `logs.rs:364–371`）。AiLink 是页面级临时无 PTY 会话：
//! 旧页面迟到的日志 IPC 会在页面换代/会话回收之后把这些元数据写回，同一 SID
//! 的新一代也会被旧调用认领、覆盖或误删。
//!
//! 判型只认 `SessionKind::from_session_id`（sessionId 前缀）：
//! - 不信 payload 里的 `kind` / `sessionType` 等类型声明；
//! - 不查 `state.ssh.sessions` 的当前 epoch —— payload 不携带 epoch，
//!   查当前 epoch 只会让旧调用匹配上新代。
use crate::ssh::SessionKind;
use serde_json::Value;

/// 受录制入口隔离约束的按会话日志通道。
const GUARDED_CHANNELS: [&str; 3] = ["log:start", "log:stop", "log:status"];

/// 被隔离的 AiLink 目标统一拒绝文案。
pub(super) const AILINK_LOG_ISOLATED: &str = "AI 临时会话不支持终端录制";

/// 该 SID 是否属于不拥有终端录制元数据的 AiLink 临时会话。
pub(super) fn target_isolated(sid: &str) -> bool {
    SessionKind::from_session_id(sid) == SessionKind::AiLink
}

/// 本次日志 IPC 是否命中隔离：只对按会话操作的 `log:*` 通道生效；
/// 判型只看 sessionId 前缀，忽略 payload 里的任何类型声明。
pub(super) fn isolates_channel(channel: &str, payload: &Value) -> bool {
    GUARDED_CHANNELS.contains(&channel)
        && target_isolated(payload["sessionId"].as_str().unwrap_or(""))
}

/// 隔离拒绝信封（`{ok:false,error}` 形状不变）。
pub(super) fn isolated_target_error() -> Result<Value, String> {
    super::err_msg(AILINK_LOG_ISOLATED)
}
