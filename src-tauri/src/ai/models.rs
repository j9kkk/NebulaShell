//! AI 模型列表发现：兼容 OpenAI / Anthropic / OpenRouter / DeepSeek 的 `/models` 响应归一。
use super::config::{error_excerpt, http_client};
use futures::StreamExt;
use serde_json::{json, Value};
use std::time::Duration;

const MAX_MODELS_ERROR_BYTES: usize = 64 * 1024;
const MAX_MODELS_JSON_BYTES: usize = 8 * 1024 * 1024;

async fn read_body_limited(res: reqwest::Response, max_bytes: usize) -> Result<Vec<u8>, String> {
    let mut stream = res.bytes_stream();
    let mut out = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("读取模型列表响应失败: {e}"))?;
        if out.len().saturating_add(chunk.len()) > max_bytes {
            return Err("模型列表响应体超过大小上限".into());
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

/// 拉取可用模型。返回归一化后的对象数组,而非纯 id:
/// 不同协议的属性名不同(OpenAI 用 id/owned_by/created,Anthropic 用
/// display_name/type/created_at),前端要展示"名称 + 属性"就必须在这里统一成
/// 一套字段,否则选择框只能显示一串 id,用户无从判断该勾哪个。
pub async fn list_models(
    protocol: &str,
    base_url: &str,
    api_key: &str,
    idle_timeout: Duration,
) -> Result<Vec<Value>, String> {
    if base_url.trim().is_empty() {
        return Err("未配置 API Base URL,请先填写".into());
    }
    let url = format!("{}/models", base_url.trim().trim_end_matches('/'));
    let client = http_client()?;
    // 一次性 GET:把用户配置收敛到 20–60s —— 慢网关下不至于比对话先失败,
    // 也不让一个挂死的端点把设置页拖住。
    let total = idle_timeout.clamp(Duration::from_secs(20), Duration::from_secs(60));
    let mut req = client.get(&url).timeout(total);
    if protocol == "anthropic" {
        req = req
            .header("x-api-key", api_key)
            .header("anthropic-version", "2023-06-01");
    } else if !api_key.is_empty() {
        req = req.header("authorization", format!("Bearer {}", api_key));
    }
    let res = req
        .send()
        .await
        .map_err(|e| format!("获取模型列表失败: {}", e))?;
    if !res.status().is_success() {
        let status = res.status();
        let mut stream = res.bytes_stream();
        let mut err_buf = Vec::new();
        while let Some(Ok(chunk)) = stream.next().await {
            let take = chunk
                .len()
                .min(MAX_MODELS_ERROR_BYTES.saturating_sub(err_buf.len()));
            if take == 0 {
                break;
            }
            err_buf.extend_from_slice(&chunk[..take]);
            if err_buf.len() >= MAX_MODELS_ERROR_BYTES {
                break;
            }
        }
        let t = String::from_utf8_lossy(&err_buf);
        return Err(format!(
            "获取模型列表失败 HTTP {}: {}",
            status,
            error_excerpt(&t, 200)
        ));
    }
    let body = read_body_limited(res, MAX_MODELS_JSON_BYTES).await?;
    let j: Value = serde_json::from_slice(&body).map_err(|e| e.to_string())?;
    let list = j["data"].as_array().cloned().unwrap_or_default();
    let out = parse_model_entries(&list);
    if out.is_empty() {
        return Err("端点未返回任何模型,请确认 Base URL 是否到 /v1 级别".into());
    }
    Ok(out)
}

/// 把各家 /models 的条目归一成前端用的结构。
/// 抽成纯函数以便单测:上游字段的别名覆盖(OpenAI / Anthropic / OpenRouter /
/// DeepSeek)是这里最容易出错、也最需要固定下来的部分。
pub fn parse_model_entries(list: &[Value]) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for m in list {
        let id = m["id"]
            .as_str()
            .or_else(|| m["name"].as_str())
            .unwrap_or("")
            .to_string();
        if id.is_empty() || !seen.insert(id.clone()) {
            continue;
        }
        // display_name(Anthropic)优先于 name;两者都缺时回落 id
        let name = m["display_name"]
            .as_str()
            .or_else(|| m["name"].as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(&id)
            .to_string();
        let owned_by = m["owned_by"]
            .as_str()
            .or_else(|| m["type"].as_str())
            .unwrap_or("")
            .to_string();
        // created 是 unix 秒(OpenAI)或 RFC3339 串(Anthropic),原样透传给前端格式化
        let created = if m["created"].is_null() {
            m["created_at"].clone()
        } else {
            m["created"].clone()
        };
        // 上下文窗口:OpenRouter 用 context_length,DeepSeek 用 context_window,
        // 其余是各家常见别名。拿不到就传 null,由前端按模型 ID 推导兜底。
        let context = m["context_length"]
            .as_i64()
            .or_else(|| m["context_window"].as_i64())
            .or_else(|| m["max_input_tokens"].as_i64())
            .or_else(|| m["max_model_len"].as_i64())
            .or_else(|| m["top_provider"]["context_length"].as_i64());
        // 最大输出同理由上游给(DeepSeek 用 max_output_tokens)。
        let max_output = m["max_output_tokens"]
            .as_i64()
            .or_else(|| m["max_completion_tokens"].as_i64())
            .or_else(|| m["max_tokens"].as_i64());
        // 推理档位:DeepSeek 新版 /models 直接给 effort.supported_levels,
        // 这是"上游权威值",优先于前端按 ID 猜的那套。
        let effort_levels = m["effort"]["supported_levels"].as_array().map(|a| {
            a.iter()
                .filter_map(|v| v.as_str())
                .map(|s| s.to_string())
                .collect::<Vec<_>>()
        });
        let effort_default = m["effort"]["default_level"].as_str().map(|s| s.to_string());
        // 视觉能力:OpenRouter 走 architecture.input_modalities,
        // DeepSeek / 其余用扁平的 input_modalities。
        let vision = m["architecture"]["input_modalities"]
            .as_array()
            .or_else(|| m["input_modalities"].as_array())
            .map(|a| a.iter().any(|v| v.as_str() == Some("image")))
            .unwrap_or(false);
        out.push(json!({
            "id": id,
            "name": name,
            "ownedBy": owned_by,
            "created": created,
            "context": context,
            "maxOutput": max_output,
            "effortLevels": effort_levels,
            "effortDefault": effort_default,
            "vision": vision,
        }));
    }
    out
}
