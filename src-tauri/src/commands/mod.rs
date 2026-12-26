//! IPC 统一分发根模块：按 `前缀:` 把通道路由到各领域子模块，返回 {ok, data|error} 信封。
//!
//! 模块拆分与依赖方向（Batch 2B-1）：
//! - `mod.rs` 只做前缀路由 + 公开入口（`nebula_invoke` / `nebula_invoke_generic<R>`）+
//!   `ok` / `err_msg` 信封助手 + `AppState` 等兼容 re-export；
//! - 各领域子模块只向下调用 `state` / `events` / 各领域服务；子模块间单向 DAG，
//!   唯一横向边是 `ssh` → `logs`（连接即录辅助），不存在反向依赖。
use serde_json::{json, Value};
use std::sync::Arc;

#[cfg(test)]
pub(crate) use crate::state::log_dir_from_setting;
pub(crate) use crate::state::{emit_log_state, resolve_log_dir, RequestRegistration};
pub use crate::state::{
    host_meta_of, record_session_connected, record_session_event, record_session_log,
    record_session_resize, AppState, HostMeta,
};

mod ai;
mod app;
mod hosts;
mod logs;
mod remote_desktop;
mod sftp;
mod ssh;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod tests_page_lease;

pub use ai::ai_data_invoke;
pub use app::is_allowed_external_url;
pub use hosts::{import_apply_path, import_apply_paths, import_inspect_path, import_inspect_paths};

/// 成功信封。
pub(crate) fn ok(data: Value) -> Result<Value, String> {
    Ok(json!({ "ok": true, "data": data }))
}

/// 可预期失败信封。
pub(crate) fn err_msg(e: impl std::fmt::Display) -> Result<Value, String> {
    Ok(json!({ "ok": false, "error": e.to_string() }))
}

/// 新请求 / 转发规则 / 批处理会话标识统一走 uuid v4。
pub(crate) fn uid() -> String {
    uuid::Uuid::new_v4().to_string()
}

/// 从 IPC payload 中提取字符串数组字段（忽略非字符串元素，缺失或非数组返回空 Vec）。
pub(super) fn string_array(payload: &Value, key: &str) -> Vec<String> {
    payload[key]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default()
}

/// 将 IPC 请求载荷反序列化为强类型请求结构体；顶层非 JSON 对象或结构非法时返回可读中文错误（由外层 `err_msg` 包装）。
pub(super) fn parse_payload<T: serde::de::DeserializeOwned>(payload: Value) -> Result<T, String> {
    if !payload.is_object() {
        return Err("请求参数格式错误: 载荷必须是 JSON 对象".to_string());
    }
    serde_json::from_value(payload).map_err(|e| format!("请求参数格式错误: {e}"))
}

/// 兼容既有 `payload[k].as_str().unwrap_or("")` 语义：缺失、`null` 或非字符串平滑回退空串。
pub(super) fn de_string_default<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    use serde::Deserialize;
    let value = Value::deserialize(deserializer)?;
    Ok(value.as_str().unwrap_or("").to_string())
}

/// 兼容既有 `payload[k].as_str().map(String::from)` 语义：缺失、`null` 或非字符串平滑回退 `None`。
pub(super) fn de_opt_string<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    use serde::Deserialize;
    let value = Value::deserialize(deserializer)?;
    Ok(value.as_str().map(String::from))
}

/// 兼容既有 `payload[k].as_bool().unwrap_or(false)` 语义：缺失、`null` 或非布尔平滑回退 `false`。
pub(super) fn de_bool_default<'de, D>(deserializer: D) -> Result<bool, D::Error>
where
    D: serde::Deserializer<'de>,
{
    use serde::Deserialize;
    let value = Value::deserialize(deserializer)?;
    Ok(value.as_bool().unwrap_or(false))
}

/// 兼容既有 `payload[k].as_u64()` 语义：缺失、`null`、字符串、负数或小数平滑回退 `None`。
pub(super) fn de_opt_u64<'de, D>(deserializer: D) -> Result<Option<u64>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    use serde::Deserialize;
    let value = Value::deserialize(deserializer)?;
    Ok(value.as_u64())
}

/// 兼容既有 `string_array` 语义：混合数组按元素过滤保留字符串项，非数组/缺失/`null` 返回空 Vec。
pub(super) fn de_string_vec_default<'de, D>(deserializer: D) -> Result<Vec<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    use serde::Deserialize;
    let value = Value::deserialize(deserializer)?;
    Ok(value
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default())
}

/// AiLink 建连/断开的主文档入口校验:只有 `ssh:connect*` / `ssh:disconnect` 的
/// ailink 请求查租约(缺证/过时/未知视图 → Err,由调用方返回有界失败信封);其它
/// 通道 `Ok(None)`(零查证、零等待),终端与 batch 不受影响。
pub(crate) fn authorize_page(
    lease: &Arc<crate::document_lease::DocumentLease>,
    label: &str,
    page_nonce: Option<&str>,
    channel: &str,
    payload: &Value,
) -> Result<Option<crate::ssh::PageAuth>, crate::document_lease::LeaseError> {
    if !crate::document_lease::is_ai_link_request(channel, payload) {
        return Ok(None);
    }
    let view = lease
        .view_for_label(label)
        .ok_or(crate::document_lease::LeaseError::UnknownView)?;
    let nonce = page_nonce.ok_or(crate::document_lease::LeaseError::MissingNonce)?;
    let page_lease = lease.verify(&view, nonce)?;
    Ok(Some(crate::ssh::PageAuth::new(lease.clone(), page_lease)))
}

/// Wry 运行时专属分支（`ai:tool-exec` 与 `updater:*`，分别依赖 ai_tools / updater 的
/// 具体 `tauri::AppHandle` 签名）由 `ai::dispatch_wry` 先行分发；其余通道统一委托给
/// `nebula_invoke_generic`。信封、参数归一与业务行为与原实现逐分支一致。
pub async fn nebula_invoke(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    channel: String,
    payload: Value,
    page: Option<crate::ssh::PageAuth>,
) -> Result<Value, String> {
    let payload = if payload.is_null() {
        json!({})
    } else {
        payload
    };
    if let Some(result) = ai::dispatch_wry(&app, state.inner(), &channel, &payload).await {
        return result;
    }
    nebula_invoke_with_page(app, state.inner(), channel, payload, page).await
}

/// IPC 统一分发主体：按 channel 前缀路由到各领域子模块，返回 `{ok, data|error}` 信封。
///
/// 与 `nebula_invoke` 共用同一份分发实现，但不绑定具体 Tauri runtime ——
/// 集成测试用 `tauri::test::MockRuntime` 的 `AppHandle` 直接调用
/// `nebula_invoke_generic(handle, &state, channel, payload)` 即可黑盒覆盖真实分发。
/// 已知前缀内的未知通道与未知前缀一样，都返回「IPC 通道未授权」信封。
pub async fn nebula_invoke_generic<R: tauri::Runtime + 'static>(
    app: tauri::AppHandle<R>,
    state: &AppState,
    channel: String,
    payload: Value,
) -> Result<Value, String> {
    nebula_invoke_with_page(app, state, channel, payload, None).await
}

/// 与 `nebula_invoke_generic` 相同，但可携带已验签的主文档租约（AI 建连/断开
/// 的页面归属屏障）；终端、batch 与其他通道忽略它。
pub async fn nebula_invoke_with_page<R: tauri::Runtime + 'static>(
    app: tauri::AppHandle<R>,
    state: &AppState,
    channel: String,
    payload: Value,
    page: Option<crate::ssh::PageAuth>,
) -> Result<Value, String> {
    let payload = if payload.is_null() {
        json!({})
    } else {
        payload
    };
    let prefix = channel.split(':').next().unwrap_or("");
    match prefix {
        "app" | "clipboard" | "local" | "dialog" | "plugins" | "settings" => {
            app::dispatch(app, state, &channel, payload).await
        }
        "hosts" | "bookmarks" | "history" | "fingerprints" => {
            hosts::dispatch(app, state, &channel, payload).await
        }
        "ssh" | "session" | "forward" | "forwards" | "batch" => {
            ssh::dispatch(app, state, &channel, payload, page).await
        }
        "sftp" | "transfer" => sftp::dispatch(app, state, &channel, payload).await,
        "rdp" | "vnc" => remote_desktop::dispatch(app, state, &channel, payload).await,
        "log" | "sessionLog" => logs::dispatch(app, state, &channel, payload).await,
        "ai" | "cloud" | "updater" => ai::dispatch(app, state, &channel, payload).await,
        _ => err_msg(format!("IPC 通道未授权: {}", channel)),
    }
}
