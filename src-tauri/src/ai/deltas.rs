//! AI 流式 SSE 单帧事件解析与增量广播（OpenAI 兼容 / Anthropic 双协议归一）。
use super::config::error_excerpt;
use crate::events::emit_evt;
use serde_json::{json, Value};

/// 一帧 SSE 事件的解析结果
pub(super) enum FrameOutcome {
    /// 普通增量,继续读流；`emitted` 标明本帧是否真实向前端发射过事件（静默帧不得重置心跳节流计时）
    Continue { emitted: bool },
    /// 收到流结束标记(Anthropic 的 message_stop),不代表内容正常完成
    Done,
}

/// 解析一帧 SSE 事件并广播增量文本。OpenAI 与 Anthropic 的字段名不同,在这里
/// 归一;两种协议的流式错误都转成 Err(与旧的逐帧返回语义一致)。
/// 思考内容(reasoning/thinking)与 usage/finish 等非内容帧一律以 ai:progress
/// 心跳转发:前端空闲计时以"收到过事件"为准 —— 模型纯思考不产出正文时
/// 连接其实活跃,若不心跳会被前端误判超时并 abort(服务端侧表现为 HTTP 499)。
pub(super) fn emit_deltas<
    R: tauri::Runtime,
    E: tauri::Emitter<R> + Clone + Send + Sync + 'static,
>(
    app: &E,
    request_id: &str,
    protocol: &str,
    evt: &Value,
) -> Result<FrameOutcome, String> {
    if protocol == "anthropic" {
        let mut emitted = false;
        match evt["type"].as_str().unwrap_or("") {
            "content_block_delta" => {
                if let Some(text) = evt["delta"]["text"].as_str() {
                    emit_evt(
                        app,
                        "ai:delta",
                        json!({ "requestId": request_id, "text": text }),
                    );
                    emitted = true;
                } else if let Some(text) = evt["delta"]["thinking"].as_str() {
                    if !text.is_empty() {
                        emit_evt(
                            app,
                            "ai:thinking",
                            json!({ "requestId": request_id, "text": text }),
                        );
                        emitted = true;
                    }
                } else {
                    // 工具参数(input_json_delta)、签名等分片:不是正文,但流仍活跃。
                    emit_evt(app, "ai:progress", json!({ "requestId": request_id }));
                    emitted = true;
                }
            }
            "message_stop" => return Ok(FrameOutcome::Done),
            "error" => {
                return Err(format!(
                    "AI API 错误: {}",
                    error_excerpt(&evt.to_string(), 300)
                ));
            }
            _ => {
                emit_evt(app, "ai:progress", json!({ "requestId": request_id }));
                emitted = true;
            }
        }
        return Ok(FrameOutcome::Continue { emitted });
    }
    if !evt["error"].is_null() {
        return Err(format!(
            "AI API 错误: {}",
            error_excerpt(&evt["error"].to_string(), 300)
        ));
    }
    let delta = &evt["choices"][0]["delta"];
    let text = delta["content"]
        .as_str()
        .or_else(|| delta["text"].as_str())
        .or_else(|| evt["choices"][0]["message"]["content"].as_str())
        .unwrap_or("");
    let mut emitted = false;
    if !text.is_empty() {
        emit_evt(
            app,
            "ai:delta",
            json!({ "requestId": request_id, "text": text }),
        );
        emitted = true;
    } else if let Some(think) = delta["reasoning_content"]
        .as_str()
        .filter(|t| !t.is_empty())
        .or_else(|| delta["reasoning"].as_str().filter(|t| !t.is_empty()))
    {
        emit_evt(
            app,
            "ai:thinking",
            json!({ "requestId": request_id, "text": think }),
        );
        emitted = true;
    } else if !delta["role"].is_null()
        || !delta["tool_calls"].is_null()
        || !evt["choices"][0]["finish_reason"].is_null()
        || !evt["usage"].is_null()
    {
        // role 帧、收尾帧证明流仍活着,但不能作为正文转发。
        emit_evt(app, "ai:progress", json!({ "requestId": request_id }));
        emitted = true;
    }
    Ok(FrameOutcome::Continue { emitted })
}
