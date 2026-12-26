//! AI 流式 SSE 的 token 用量、缓存命中统计、结束原因归一与 `ai:done` 载荷构造。
use serde_json::{json, Value};

/// SSE 累计的 token 用量。缓存相关字段各家命名不同,统一归一到这两个:
/// cache_read(命中缓存、按低价计费的输入)与 cache_write(写入缓存)。
/// 前端据此算命中率;拿不到就保持 None,界面隐藏该行而不是显示 0。
#[derive(Default, Clone, Copy)]
pub(super) struct Usage {
    pub(super) input: Option<i64>,
    pub(super) output: Option<i64>,
    pub(super) cache_read: Option<i64>,
    pub(super) cache_write: Option<i64>,
}

/// 结束事件附带耗时(毫秒)与 token 用量,缺省字段以 null 透传
pub(super) fn done_payload(
    request_id: &str,
    finish: &str,
    usage: Usage,
    started: std::time::Instant,
) -> Value {
    json!({
        "requestId": request_id,
        "finishReason": finish,
        "elapsedMs": started.elapsed().as_millis() as u64,
        "usage": {
            "promptTokens": usage.input,
            "completionTokens": usage.output,
            "cacheReadTokens": usage.cache_read,
            "cacheWriteTokens": usage.cache_write,
        },
    })
}

/// 从一帧 SSE 里提取 token 用量,其余字段忽略
pub(super) fn collect_usage(protocol: &str, evt: &Value, usage: &mut Usage) {
    let u = if protocol == "anthropic" {
        match evt["type"].as_str().unwrap_or("") {
            // message_start 的 message.usage 只有输入;输出计数后续由 message_delta 累加
            "message_start" => Some(evt["message"]["usage"].clone()),
            "message_delta" => Some(evt["usage"].clone()),
            _ => None,
        }
    } else {
        evt["usage"].as_object().map(|_| evt["usage"].clone())
    };
    let Some(u) = u else { return };
    if let Some(v) = u["prompt_tokens"]
        .as_i64()
        .or_else(|| u["input_tokens"].as_i64())
    {
        usage.input = Some(v);
    }
    if let Some(v) = u["completion_tokens"]
        .as_i64()
        .or_else(|| u["output_tokens"].as_i64())
    {
        usage.output = Some(v);
    }
    // 缓存字段按协议取,顺序覆盖为"后到的帧更新":
    //   Anthropic: message.usage.cache_read_input_tokens / cache_creation_input_tokens
    //   DeepSeek:  usage.prompt_cache_hit_tokens / prompt_cache_miss_tokens
    //   OpenAI:    usage.prompt_tokens_details.cached_tokens(只报命中,不报写入)
    if protocol == "anthropic" {
        if let Some(v) = u["cache_read_input_tokens"].as_i64() {
            usage.cache_read = Some(v);
        }
        if let Some(v) = u["cache_creation_input_tokens"].as_i64() {
            usage.cache_write = Some(v);
        }
    } else {
        if let Some(v) = u["prompt_cache_hit_tokens"]
            .as_i64()
            .or_else(|| u["prompt_tokens_details"]["cached_tokens"].as_i64())
        {
            usage.cache_read = Some(v);
        }
        if let Some(v) = u["prompt_cache_miss_tokens"].as_i64() {
            // miss 是"未命中"的那部分,换算成写入侧仅供展示参考;
            // 命中率分母用 命中+未命中。
            usage.cache_write = Some(v);
        }
    }
}

/// 仅供应商明确的正常结束归一为 stop;其余原因原样传播,由前端 incomplete 兜底。
/// stop_sequence 可能截断命令块,保守不视为正常完成。缺省/null/空原因不覆盖已保存值。
pub(super) fn collect_finish_reason(
    protocol: &str,
    evt: &Value,
    finish_reason: &mut Option<String>,
) {
    let reason = if protocol == "anthropic" {
        if evt["type"] != "message_delta" {
            return;
        }
        evt["delta"]["stop_reason"].as_str()
    } else {
        evt["choices"][0]["finish_reason"].as_str()
    };
    if let Some(reason) = reason.filter(|reason| !reason.is_empty()) {
        let normalized = match (protocol, reason) {
            ("anthropic", "end_turn") => "stop",
            _ => reason,
        };
        *finish_reason = Some(normalized.to_string());
    }
}
