//! AI 流式对话主流程：`ChatStreamRequest`、可取消等待、SSE 逐行解析与增量事件映射。
use super::config::{error_excerpt, http_client};
use super::deltas::{emit_deltas, FrameOutcome};
use super::usage::{collect_finish_reason, collect_usage, done_payload, Usage};
use crate::events::emit_evt;
use futures::StreamExt;
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// 服务端拒绝工具调用时 Err 文本的前缀；commands 据此给 ai:error 加 code。
pub const TOOLS_UNSUPPORTED: &str = "[tools_unsupported]";

/// 单行 SSE 字节缓冲上限（4 MiB），防止异常网关发送无换行无限流触发 OOM。
const MAX_SSE_LINE_BYTES: usize = 4 * 1024 * 1024;
/// 错误响应体读取上限（64 KiB），避免大错误页占满内存。
const MAX_ERROR_BODY_BYTES: usize = 64 * 1024;
/// 非 data 行（如 Anthropic `event:` 行或 keep-alive 注释）触发 `ai:progress` 的最小间隔。
const PROGRESS_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(1);
/// 禁止 `reasoning_params` 覆写的顶层核心请求键。
const RESERVED_CHAT_KEYS: &[&str] = &[
    "model",
    "messages",
    "system",
    "stream",
    "stream_options",
    "tools",
    "tool_choice",
];

fn merge_reasoning_params(body: &mut Value, reasoning_params: Option<&Value>) {
    if let Some(obj) = reasoning_params.and_then(Value::as_object) {
        for (k, v) in obj {
            if !RESERVED_CHAT_KEYS.contains(&k.as_str()) {
                body[k] = v.clone();
            }
        }
    }
}

async fn read_bounded_body(res: reqwest::Response, max_bytes: usize) -> String {
    let mut stream = res.bytes_stream();
    let mut out = Vec::new();
    while let Some(Ok(chunk)) = stream.next().await {
        let remaining = max_bytes.saturating_sub(out.len());
        if remaining == 0 {
            break;
        }
        let take = chunk.len().min(remaining);
        out.extend_from_slice(&chunk[..take]);
        if out.len() >= max_bytes {
            break;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// 流式对话请求参数。
pub struct ChatStreamRequest {
    pub request_id: String,
    pub protocol: String,
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    pub messages: Value,
    pub tools: Value,
    pub max_tokens: Option<i64>,
    pub reasoning_params: Option<Value>,
    /// 空闲超时：等响应头 / 等错误体 / 等每个流分片，每段各自独立计时。
    pub idle_timeout: Duration,
    /// 事件驱动取消令牌（消除 100ms 轮询切片）。
    pub abort_token: Arc<crate::state::CancelToken>,
}

impl ChatStreamRequest {
    fn is_aborted(&self) -> bool {
        self.abort_token.is_cancelled()
    }
}

/// 零轮询事件驱动可取消等待：`CancelToken::cancelled()` 与单次 `timeout(idle_timeout)` 竞速。
pub(super) async fn wait_cancellable_token<F: std::future::Future>(
    operation: F,
    abort: &crate::state::CancelToken,
    idle_timeout: Duration,
) -> Result<Option<F::Output>, String> {
    if abort.is_cancelled() {
        return Ok(None);
    }
    if idle_timeout.is_zero() {
        return Err(format!(
            "AI 响应超时（{} 秒未收到数据），请重试",
            idle_timeout.as_secs()
        ));
    }
    tokio::select! {
        biased;
        _ = abort.cancelled() => Ok(None),
        res = tokio::time::timeout(idle_timeout, operation) => match res {
            Ok(value) => {
                if abort.is_cancelled() {
                    Ok(None)
                } else {
                    Ok(Some(value))
                }
            }
            Err(_) => {
                if abort.is_cancelled() {
                    Ok(None)
                } else {
                    Err(format!(
                        "AI 响应超时（{} 秒未收到数据），请重试",
                        idle_timeout.as_secs()
                    ))
                }
            }
        }
    }
}

async fn wait_request_op<F: std::future::Future>(
    operation: F,
    req: &ChatStreamRequest,
) -> Result<Option<F::Output>, String> {
    wait_cancellable_token(operation, &req.abort_token, req.idle_timeout).await
}

/// 流式对话;每 250ms 一帧,SSE 逐行解析(与 Electron 版 ai.js 语义一致)。
/// 生产路径走 `chat_stream_request`;这里保留给不带工具的既有测试。
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub async fn chat_stream<
    R: tauri::Runtime,
    E: tauri::Emitter<R> + Clone + Send + Sync + 'static,
>(
    app: E,
    request_id: String,
    protocol: String,
    base_url: String,
    api_key: String,
    model: String,
    messages: Value,
    abort_token: Arc<crate::state::CancelToken>,
) -> Result<(), String> {
    chat_stream_request(
        app,
        ChatStreamRequest {
            request_id,
            protocol,
            base_url,
            api_key,
            model,
            messages,
            tools: Value::Null,
            max_tokens: None,
            reasoning_params: None,
            idle_timeout: super::config::timeout_duration(None),
            abort_token,
        },
    )
    .await
}

fn build_chat_endpoint_and_body(
    req: &ChatStreamRequest,
    wire_tools: Option<&Value>,
) -> (String, Value) {
    let with_tools = wire_tools.is_some();
    if req.protocol == "anthropic" {
        let url = format!("{}/messages", req.base_url.trim().trim_end_matches('/'));
        let (system, msgs) = crate::ai_wire::to_anthropic(&req.messages, with_tools);
        let max_tok = req.max_tokens.unwrap_or(4096);
        let mut body = json!({
            "model": req.model, "max_tokens": max_tok,
            "system": system,
            "messages": msgs, "stream": true
        });
        if let Some(t) = wire_tools {
            body["tools"] = t.clone();
        }
        merge_reasoning_params(&mut body, req.reasoning_params.as_ref());
        (url, body)
    } else {
        let url = format!(
            "{}/chat/completions",
            req.base_url.trim().trim_end_matches('/')
        );
        // include_usage:OpenAI 兼容流式默认不带 usage,显式请求后最后一帧会附带
        let mut body = json!({
            "model": req.model,
            "messages": crate::ai_wire::to_openai_messages(&req.messages, with_tools),
            "stream": true,
            "stream_options": { "include_usage": true }
        });
        if let Some(mt) = req.max_tokens {
            body["max_tokens"] = json!(mt);
        }
        // 不发 tool_choice:默认即 auto,部分兼容网关对显式 tool_choice 另有开关要求。
        if let Some(t) = wire_tools {
            body["tools"] = t.clone();
        }
        merge_reasoning_params(&mut body, req.reasoning_params.as_ref());
        (url, body)
    }
}

/// 流式对话主流程（可带工具定义；messages 为中立格式，见 `ai_wire`）。
/// 工具调用随 `ai:done` 的 `toolCalls` 字段返回，由前端执行后再发下一轮。
pub async fn chat_stream_request<
    R: tauri::Runtime,
    E: tauri::Emitter<R> + Clone + Send + Sync + 'static,
>(
    app: E,
    req: ChatStreamRequest,
) -> Result<(), String> {
    let started = Instant::now();
    let wire_tools = crate::ai_wire::tools_for(&req.protocol, &req.tools);
    let with_tools = wire_tools.is_some();
    if req.is_aborted() {
        emit_evt(
            &app,
            "ai:done",
            done_payload(&req.request_id, "aborted", Usage::default(), started),
        );
        return Ok(());
    }
    if req.base_url.trim().is_empty() {
        return Err("未配置 API Base URL,请先打开 AI 设置".into());
    }
    if req.model.trim().is_empty() {
        return Err("未配置模型名称,请先打开 AI 设置".into());
    }
    let client = http_client()?;
    let (url, body) = build_chat_endpoint_and_body(&req, wire_tools.as_ref());

    // 连接阶段的失败要能重发,而 RequestBuilder 只能 send 一次 —— 抽成闭包按需重建。
    let make_request = || {
        let mut r = client.post(&url).json(&body);
        if req.protocol == "anthropic" {
            r = r
                .header("x-api-key", &req.api_key)
                .header("anthropic-version", "2023-06-01");
        } else if !req.api_key.is_empty() {
            r = r.header("authorization", format!("Bearer {}", req.api_key));
        }
        r
    };

    // 连接阶段(DNS / TCP / TLS)失败自动重试一次:此刻请求体通常还没送达,重发不会重复计费。
    // 超时不重试 —— 服务端可能仍在生成并计费;收到响应头之后也不重试 —— 工具调用可能被执行两次。
    let mut retried = false;
    let res = loop {
        let Some(sent) = wait_request_op(make_request().send(), &req).await? else {
            emit_evt(
                &app,
                "ai:done",
                done_payload(&req.request_id, "aborted", Usage::default(), started),
            );
            return Ok(());
        };
        match sent {
            Ok(res) => break res,
            Err(e) if e.is_connect() && !retried && !req.is_aborted() => {
                retried = true;
                emit_evt(
                    &app,
                    "ai:progress",
                    json!({ "requestId": req.request_id, "retry": 1 }),
                );
                tokio::select! {
                    biased;
                    _ = req.abort_token.cancelled() => {
                        emit_evt(
                            &app,
                            "ai:done",
                            done_payload(&req.request_id, "aborted", Usage::default(), started),
                        );
                        return Ok(());
                    }
                    _ = tokio::time::sleep(Duration::from_millis(500)) => {}
                }
            }
            Err(e) => return Err(format!("AI 请求失败: {}", e)),
        }
    };
    // 响应头到达即发心跳:前端空闲计时只看"收没收到事件",不区分内容,
    // 慢网关下首帧 SSE 之前的这段时间也必须计入活跃。
    emit_evt(&app, "ai:progress", json!({ "requestId": req.request_id }));
    let mut last_activity_at = Instant::now();
    if !res.status().is_success() {
        let status = res.status();
        let Some(text) =
            wait_request_op(read_bounded_body(res, MAX_ERROR_BODY_BYTES), &req).await?
        else {
            emit_evt(
                &app,
                "ai:done",
                done_payload(&req.request_id, "aborted", Usage::default(), started),
            );
            return Ok(());
        };
        let prefix = if with_tools && crate::ai_wire::is_tools_unsupported(status.as_u16(), &text) {
            TOOLS_UNSUPPORTED
        } else {
            ""
        };
        return Err(format!(
            "{prefix}AI 请求失败 HTTP {}: {}",
            status,
            error_excerpt(&text, 300)
        ));
    }

    let mut stream = res.bytes_stream();
    // 未消费的 SSE 字节(以行为单位攒);用字节缓冲是为了让跨 chunk 的
    // 多字节字符在被解码前保持完整,见下方 decode 处的注释
    let mut buffer: Vec<u8> = Vec::new();
    // token 用量:OpenAI 兼容在最后一帧带 usage;Anthropic 分散在 message_start
    // (输入)与 message_delta(输出)里。拿不到就留 null,前端不展示。
    let mut usage = Usage::default();
    // 结束标记只说明传输完成;明确的截断原因必须跨帧保留,不能被 usage 帧覆盖。
    let mut finish_reason: Option<String> = None;
    let mut acc = crate::ai_wire::ToolAcc::default();
    let finished = |finish: &str, usage: Usage, acc: &crate::ai_wire::ToolAcc| {
        let mut payload = done_payload(&req.request_id, finish, usage, started);
        acc.attach(&mut payload);
        payload
    };
    let process_line = |line_bytes: &[u8],
                        usage: &mut Usage,
                        finish_reason: &mut Option<String>,
                        acc: &mut crate::ai_wire::ToolAcc,
                        last_activity_at: &mut Instant|
     -> Result<Option<String>, String> {
        let line = String::from_utf8_lossy(line_bytes);
        let trimmed = line.trim();
        if !trimmed.starts_with("data:") {
            // 显式 SSE 注释行（`: keepalive`）立即发心跳；`event:` 等高频帧前导行按 1s 节流，
            // 避免 Anthropic 每 token 伴随 `event: content_block_delta` 产生双倍 IPC。
            if trimmed.starts_with(':')
                || (!trimmed.is_empty()
                    && last_activity_at.elapsed() >= PROGRESS_HEARTBEAT_INTERVAL)
            {
                emit_evt(&app, "ai:progress", json!({ "requestId": req.request_id }));
                *last_activity_at = Instant::now();
            }
            return Ok(None);
        }
        let data = trimmed[5..].trim();
        if data.is_empty() {
            return Ok(None);
        }
        if data == "[DONE]" {
            return Ok(Some(finish_reason.as_deref().unwrap_or("stop").to_string()));
        }
        let evt: Value = match serde_json::from_str(data) {
            Ok(v) => v,
            Err(_) => return Ok(None),
        };
        collect_usage(req.protocol.as_str(), &evt, usage);
        collect_finish_reason(req.protocol.as_str(), &evt, finish_reason);
        if let Some(name) = acc.feed(&req.protocol, &evt) {
            emit_evt(
                &app,
                "ai:tool-delta",
                json!({ "requestId": req.request_id, "name": name }),
            );
            *last_activity_at = Instant::now();
        }
        match emit_deltas(&app, &req.request_id, req.protocol.as_str(), &evt) {
            Ok(FrameOutcome::Continue { emitted }) => {
                if emitted {
                    *last_activity_at = Instant::now();
                }
                Ok(None)
            }
            // Anthropic 用 message_stop 收尾,保留此前 message_delta 的明确原因
            Ok(FrameOutcome::Done) => {
                Ok(Some(finish_reason.as_deref().unwrap_or("stop").to_string()))
            }
            Err(e) => Err(e),
        }
    };
    loop {
        let Some(chunk) = wait_request_op(stream.next(), &req).await? else {
            emit_evt(
                &app,
                "ai:done",
                done_payload(&req.request_id, "aborted", usage, started),
            );
            return Ok(());
        };
        let bytes = match chunk {
            Some(b) => b.map_err(|e| e.to_string())?,
            None => break,
        };
        // 字节级缓冲,不能按 chunk 逐个 from_utf8_lossy:TCP 分块边界会把
        // 多字节汉字拦腰截断,两次"有损转换"正好把一个字变两个 (乱码)。
        // SSE 以 \n 分帧,攒到完整行再解码 —— 行内字符此时必然完整。
        buffer.extend_from_slice(&bytes);
        let mut start = 0usize;
        while let Some(pos) = buffer[start..].iter().position(|&b| b == b'\n') {
            if pos > MAX_SSE_LINE_BYTES {
                return Err("AI 流式响应单行超过 4 MiB 上限".into());
            }
            let line_bytes = &buffer[start..start + pos];
            start += pos + 1;
            if let Some(finish) = process_line(
                line_bytes,
                &mut usage,
                &mut finish_reason,
                &mut acc,
                &mut last_activity_at,
            )? {
                emit_evt(&app, "ai:done", finished(&finish, usage, &acc));
                return Ok(());
            }
        }
        buffer.drain(..start);
        if buffer.len() > MAX_SSE_LINE_BYTES {
            return Err("AI 流式响应单行超过 4 MiB 上限".into());
        }
    }
    // 冲刷流末尾缺少 `\n` 的最后一行，避免部分兼容网关的尾帧被丢弃。
    if !buffer.is_empty() {
        if let Some(finish) = process_line(
            &buffer,
            &mut usage,
            &mut finish_reason,
            &mut acc,
            &mut last_activity_at,
        )? {
            emit_evt(&app, "ai:done", finished(&finish, usage, &acc));
            return Ok(());
        }
    }
    emit_evt(&app, "ai:done", finished("end", usage, &acc));
    Ok(())
}
