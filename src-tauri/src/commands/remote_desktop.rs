//! `rdp:*` 与 `vnc:*` 远程桌面会话路由。
use super::{err_msg, ok, AppState};
use serde_json::{json, Value};
use tauri::Manager;

/// RDP / VNC 共用的二进制帧通道协商结果：是否启用 deflate 压缩 + Tauri Channel 推帧闭包。
pub(super) struct FrameChannelConfig {
    pub(super) compress_frames: bool,
    pub(super) frame_sink: Option<crate::remote_frame::FrameSink>,
}

/// 统一构造 `rdp:connect` / `vnc:connect` 的压缩开关与二进制 `frameChannel` 推帧闭包：
/// - 前端显式声明 `compression == "deflate"` 时开启压缩（缺 `DecompressionStream` 的引擎走原样）；
/// - `frameChannel` 缺失、Channel ID 解析失败或 `main` 窗口不存在时降级为 `None`；
/// - 发送失败按原语义忽略，避免前端关闭窗口时反压或 panic。
pub(super) fn build_frame_channel<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    payload: &Value,
) -> FrameChannelConfig {
    let compress_frames = payload["compression"].as_str() == Some("deflate");
    let frame_sink = payload["frameChannel"]
        .as_str()
        .and_then(|spec| spec.parse::<tauri::ipc::JavaScriptChannelId>().ok())
        .and_then(|id| {
            let window = app.get_webview_window("main")?;
            let channel: tauri::ipc::Channel<tauri::ipc::InvokeResponseBody> =
                id.channel_on(window.as_ref().clone());
            let sink: crate::remote_frame::FrameSink = std::sync::Arc::new(move |bytes| {
                let _ = channel.send(tauri::ipc::InvokeResponseBody::Raw(bytes));
            });
            Some(sink)
        });
    FrameChannelConfig {
        compress_frames,
        frame_sink,
    }
}

pub(super) async fn dispatch<R: tauri::Runtime + 'static>(
    app: tauri::AppHandle<R>,
    state: &AppState,
    channel: &str,
    payload: Value,
) -> Result<Value, String> {
    match channel {
        // ── RDP(IronRDP)会话:连接/输入/分辨率/断开/证书确认 ──
        "rdp:connect" => {
            let host_id = payload["hostId"].as_str().unwrap_or("");
            let session_id = payload["sessionId"].as_str().map(String::from);
            let width = payload["width"].as_u64().map(|v| v as u32);
            let height = payload["height"].as_u64().map(|v| v as u32);
            let prompt_cert = payload["promptCert"].as_bool().unwrap_or(false);
            // 画面帧走 Tauri Channel(二进制),不占 JSON 事件通道
            let FrameChannelConfig {
                compress_frames,
                frame_sink,
            } = build_frame_channel(&app, &payload);
            // Box::pin:把未来收敛到具体生命周期后再 await。RdpService 的方法在
            // 泛型命令处理函数里直接 await 会触发 rustc 的
            // 「Send is not general enough」误报(&AppState)。
            let fut = state.rdp.connect(
                app.clone(),
                host_id,
                session_id,
                width,
                height,
                frame_sink,
                prompt_cert,
                compress_frames,
            );
            match Box::pin(fut).await {
                Ok(data) => ok(data),
                Err(e) => err_msg(e),
            }
        }
        "rdp:input" => {
            let session_id = payload["sessionId"].as_str().unwrap_or("");
            match serde_json::from_value::<crate::rdp::RdpInputPayload>(
                payload.get("input").cloned().unwrap_or(Value::Null),
            ) {
                Ok(input) => match Box::pin(state.rdp.send_input(session_id, input)).await {
                    Ok(()) => ok(json!(null)),
                    Err(e) => err_msg(e),
                },
                Err(e) => err_msg(format!("输入载荷格式错误: {e}")),
            }
        }
        "rdp:resize" => {
            let session_id = payload["sessionId"].as_str().unwrap_or("");
            let width = payload["width"].as_u64().unwrap_or(0) as u32;
            let height = payload["height"].as_u64().unwrap_or(0) as u32;
            let scale = payload["scaleFactor"].as_u64().map(|v| v as u32);
            match Box::pin(state.rdp.resize(session_id, width, height, scale)).await {
                Ok(()) => ok(json!(null)),
                Err(e) => err_msg(e),
            }
        }
        "rdp:resync" => {
            let session_id = payload["sessionId"].as_str().unwrap_or("");
            match Box::pin(state.rdp.resync(session_id)).await {
                Ok(()) => ok(json!(null)),
                Err(e) => err_msg(e),
            }
        }
        "rdp:disconnect" => {
            let session_id = payload["sessionId"].as_str().unwrap_or("");
            match Box::pin(state.rdp.disconnect(session_id)).await {
                Ok(()) => ok(json!(null)),
                Err(e) => err_msg(e),
            }
        }
        "rdp:cert_reply" => {
            let request_id = payload["requestId"].as_str().unwrap_or("");
            let accept = payload["accept"].as_bool().unwrap_or(false);
            if state.rdp.resolve_cert_decision(request_id, accept) {
                ok(json!(null))
            } else {
                err_msg("证书确认请求已失效")
            }
        }
        "rdp:sessions" => ok(json!(Box::pin(state.rdp.session_ids()).await)),
        // ── VNC / Apple ARD 远程桌面会话:连接/输入/断开/会话列表 ──
        "vnc:connect" => {
            let vnc = state.vnc.clone();
            let host_id = payload["hostId"].as_str().unwrap_or("");
            let session_id = payload["sessionId"].as_str().map(String::from);
            let FrameChannelConfig {
                compress_frames,
                frame_sink,
            } = build_frame_channel(&app, &payload);
            let fut = vnc.connect(
                app.clone(),
                host_id,
                session_id,
                compress_frames,
                frame_sink,
            );
            match Box::pin(fut).await {
                Ok(data) => ok(data),
                Err(e) => err_msg(e),
            }
        }
        "vnc:input" => {
            let vnc = state.vnc.clone();
            let session_id = payload["sessionId"].as_str().unwrap_or("");
            let key_seq = payload.get("keySeq").and_then(Value::as_u64);
            match serde_json::from_value::<crate::vnc::VncInputPayload>(
                payload.get("input").cloned().unwrap_or(Value::Null),
            ) {
                Ok(input) => {
                    match Box::pin(vnc.send_input_with_seq(session_id, input, key_seq)).await {
                        Ok(()) => ok(json!(null)),
                        Err(e) => err_msg(e),
                    }
                }
                Err(e) => err_msg(format!("输入载荷格式错误: {e}")),
            }
        }
        "vnc:resync" => {
            let vnc = state.vnc.clone();
            let session_id = payload["sessionId"].as_str().unwrap_or("");
            match Box::pin(vnc.resync(session_id)).await {
                Ok(()) => ok(json!(null)),
                Err(e) => err_msg(e),
            }
        }
        "vnc:disconnect" => {
            let vnc = state.vnc.clone();
            let session_id = payload["sessionId"].as_str().unwrap_or("");
            match Box::pin(vnc.disconnect(session_id)).await {
                Ok(()) => ok(json!(null)),
                Err(e) => err_msg(e),
            }
        }
        "vnc:sessions" => {
            let vnc = state.vnc.clone();
            ok(json!(Box::pin(vnc.session_ids()).await))
        }
        _ => err_msg(format!("IPC 通道未授权: {}", channel)),
    }
}
