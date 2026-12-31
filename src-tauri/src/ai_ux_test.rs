use super::*;
use std::sync::{Arc, Mutex};
use tauri::Listener;

fn saved() -> Value {
    json!({"protocol":"openai", "baseUrl":"https://saved.example/v1", "model":"saved-model"})
}

#[test]
fn saved_key_is_bound_to_full_endpoint_and_protocol_for_both_call_shapes() {
    for ov in [
        json!({"baseUrl":"https://other.example/v1"}),
        json!({"baseUrl":"http://saved.example/v1"}),
        json!({"baseUrl":"https://saved.example/v2"}),
        json!({"baseUrl":"https://saved.example/v1?route=other"}),
        json!({"protocol":"anthropic"}),
        json!({"baseUrl":""}),
    ] {
        // models passes the flat payload; chat passes the nested ai object.
        for payload in [ov.clone(), json!({"ai": ov})] {
            let draft = payload.get("ai").unwrap_or(&payload);
            let cfg = resolve_request_config(&saved(), Some(draft), "secret");
            assert!(cfg.api_key.is_empty());
        }
    }
    let ov = json!({"baseUrl":" https://saved.example/v1/// ", "apiKey":""});
    assert_eq!(
        resolve_request_config(&saved(), Some(&ov), "secret").api_key,
        "secret"
    );
    assert_eq!(
        resolve_request_config(&saved(), None, "secret").api_key,
        "secret"
    );
}

#[test]
fn explicit_credentials_and_blank_draft_fields_do_not_fallback() {
    let ov = json!({"baseUrl":"https://other.example/v1", "model":"", "apiKey":" fresh ", "useSavedApiKey":false});
    let cfg = resolve_request_config(&saved(), Some(&ov), "secret");
    assert_eq!(cfg.api_key, "fresh");
    assert_eq!(cfg.model, "");
    assert_eq!(cfg.base_url, "https://other.example/v1");
    assert_eq!(cfg.protocol, "openai");
    for ov in [json!({"useSavedApiKey":false}), json!({"clearApiKey":true})] {
        assert!(resolve_request_config(&saved(), Some(&ov), "secret")
            .api_key
            .is_empty());
    }
    assert!(!same_endpoint(&json!({}), &json!({})));
}

#[tokio::test]
async fn idle_wait_is_bounded_and_cancellation_interrupts_pending_operation() {
    let flag = AtomicBool::new(false);
    let result = wait_cancellable(
        std::future::pending::<()>(),
        &flag,
        Duration::from_millis(5),
    )
    .await;
    assert!(result.unwrap_err().contains("超时"));
    let started = Instant::now();
    let (result, _) = tokio::join!(
        wait_cancellable(std::future::pending::<()>(), &flag, Duration::from_secs(2)),
        async {
            tokio::time::sleep(Duration::from_millis(5)).await;
            flag.store(true, Ordering::Relaxed);
        }
    );
    assert!(result.unwrap().is_none());
    assert!(started.elapsed() < Duration::from_secs(1));
}

#[tokio::test]
async fn cancellation_polling_keeps_one_future_alive() {
    let flag = AtomicBool::new(false);
    let mut starts = 0;
    let op = async {
        starts += 1;
        tokio::time::sleep(Duration::from_millis(220)).await;
        42
    };
    assert_eq!(
        wait_cancellable(op, &flag, Duration::from_secs(2))
            .await
            .unwrap(),
        Some(42)
    );
    assert_eq!(starts, 1);
    flag.store(true, Ordering::Relaxed);
    assert!(wait_cancellable(
        async { panic!("cancelled operation must not run") },
        &flag,
        Duration::from_secs(1)
    )
    .await
    .unwrap()
    .is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn wait_cancellable_token_wakes_immediately_without_100ms_polling() {
    use crate::ai::wait_cancellable_token;
    use crate::state::CancelToken;
    use std::sync::Arc;

    // 1) 空闲超时正常返回中文超时错误
    let tok_timeout = CancelToken::new();
    let err = wait_cancellable_token(
        std::future::pending::<()>(),
        &tok_timeout,
        Duration::from_millis(8),
    )
    .await
    .unwrap_err();
    assert!(err.contains("超时"), "实际错误: {err}");

    // 2) 取消零 100ms 轮询延迟：通过首次 poll 信号确认 select! 已实际挂起（绝不走预取消分支），
    // 再触发 cancel()，60s 空闲等待下必须在 <35ms 内唤醒返回 Ok(None)
    struct SignalOnFirstPoll {
        tx: Option<tokio::sync::oneshot::Sender<()>>,
    }
    impl std::future::Future for SignalOnFirstPoll {
        type Output = ();
        fn poll(
            mut self: std::pin::Pin<&mut Self>,
            _cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<()> {
            if let Some(tx) = self.tx.take() {
                let _ = tx.send(());
            }
            std::task::Poll::Pending
        }
    }

    let tok = Arc::new(CancelToken::new());
    let waiter_tok = tok.clone();
    let (polled_tx, polled_rx) = tokio::sync::oneshot::channel();
    let handle = tokio::spawn(async move {
        wait_cancellable_token(
            SignalOnFirstPoll {
                tx: Some(polled_tx),
            },
            &waiter_tok,
            Duration::from_secs(60),
        )
        .await
    });
    // biased select! 先 poll abort.cancelled() 注册 waker，再 poll operation 触发 polled_tx
    polled_rx.await.unwrap();
    let started = Instant::now();
    tok.cancel();
    let res = tokio::time::timeout(Duration::from_millis(200), handle)
        .await
        .expect("wait_cancellable_token must wake immediately")
        .unwrap()
        .unwrap();
    assert!(res.is_none());
    assert!(
        started.elapsed() < Duration::from_millis(35),
        "AI 取消唤醒耗时过长（疑似残留 100ms 轮询）: {:?}",
        started.elapsed()
    );

    // 3) 预取消令牌绝不 poll operation
    assert!(wait_cancellable_token(
        async { panic!("cancelled operation must not run") },
        &tok,
        Duration::from_secs(1),
    )
    .await
    .unwrap()
    .is_none());

    // 4) 正常完成返回 Ok(Some(value))
    let tok_ok = CancelToken::new();
    let val = wait_cancellable_token(async { 99usize }, &tok_ok, Duration::from_secs(1))
        .await
        .unwrap();
    assert_eq!(val, Some(99));
}

#[tokio::test]
async fn trickling_stream_is_not_cut_by_the_total_elapsed_time() {
    // 空闲超时不是整请求上限:每 200ms 吐一帧、总共 1.2s(远大于 500ms 空闲阈值),
    // 只要间隔不超过阈值就必须正常收尾。
    use tokio::io::AsyncWriteExt;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/v1", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        if read_http_request(&mut socket).await.is_err() {
            return;
        }
        socket
            .write_all(
                b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n",
            )
            .await
            .unwrap();
        for i in 0..5 {
            tokio::time::sleep(Duration::from_millis(200)).await;
            let frame = format!(
                "data: {{\"choices\":[{{\"delta\":{{\"content\":\"{}\"}}}}]}}\n\n",
                i
            );
            if socket.write_all(frame.as_bytes()).await.is_err() {
                return;
            }
        }
        let _ = socket.write_all(b"data: [DONE]\n\n").await;
    });
    let app = mock_app();
    let done = Arc::new(Mutex::new(Vec::<Value>::new()));
    {
        let captured = done.clone();
        app.listen("ai__done", move |evt| {
            captured
                .lock()
                .unwrap()
                .push(serde_json::from_str(evt.payload()).unwrap())
        });
    }
    let flag = Arc::new(AtomicBool::new(false));
    chat_stream_with_tools(
        app,
        "req-trickle".into(),
        "openai".into(),
        endpoint,
        String::new(),
        "m".into(),
        json!([{ "role": "user", "content": "hi" }]),
        Value::Null,
        None,
        None,
        Duration::from_millis(500),
        flag,
    )
    .await
    .expect("interval under the idle timeout must not be killed");
    let events = done.lock().unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["finishReason"], "stop");
    drop(events);
    server.abort();
}

#[test]
fn idle_timeout_defaults_and_clamps_between_30_and_900() {
    // 缺键 / null / 非正数 → 默认 180;越界夹到 30/900;合法值原样。
    assert_eq!(clamp_timeout_secs(None), 180);
    assert_eq!(clamp_timeout_secs(Some(0)), 180);
    assert_eq!(clamp_timeout_secs(Some(-5)), 180);
    assert_eq!(clamp_timeout_secs(Some(29)), 30);
    assert_eq!(clamp_timeout_secs(Some(30)), 30);
    assert_eq!(clamp_timeout_secs(Some(180)), 180);
    assert_eq!(clamp_timeout_secs(Some(900)), 900);
    assert_eq!(clamp_timeout_secs(Some(901)), 900);
    assert_eq!(timeout_duration(Some(240)).as_secs(), 240);
    assert_eq!(timeout_duration(None).as_secs(), 180);
}

#[test]
fn idle_timeout_reads_saved_settings_and_never_the_draft_override() {
    let saved = json!({
        "protocol": "openai", "baseUrl": "https://a.example/v1", "model": "m",
        "requestTimeoutSec": 240
    });
    // 设置页草稿里的值不生效:保存后才算数(与「对话只读已保存配置」同一不变量)。
    let draft = json!({ "requestTimeoutSec": 30, "baseUrl": "https://a.example/v1" });
    assert_eq!(
        resolve_request_config(&saved, Some(&draft), "").idle_timeout.as_secs(),
        240
    );
    // 旧配置没有该键 → 默认 180
    let legacy = json!({ "protocol": "openai", "baseUrl": "https://a.example/v1", "model": "m" });
    assert_eq!(
        resolve_request_config(&legacy, None, "").idle_timeout.as_secs(),
        180
    );
}

#[tokio::test]
async fn silent_upstream_uses_the_configured_timeout_not_a_constant() {
    // 服务端接住连接后一个字节都不发:必须按传入的超时失败,而不是某个写死的常量。
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/v1", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let _ = read_http_request(&mut socket).await;
        tokio::time::sleep(Duration::from_secs(5)).await;
    });
    let app = mock_app();
    let flag = Arc::new(AtomicBool::new(false));
    let started = std::time::Instant::now();
    let err = chat_stream_with_tools(
        app,
        "req-silent".into(),
        "openai".into(),
        endpoint,
        String::new(),
        "m".into(),
        json!([{ "role": "user", "content": "hi" }]),
        Value::Null,
        None,
        None,
        Duration::from_millis(300),
        flag,
    )
    .await
    .unwrap_err();
    assert!(err.contains("超时"), "{}", err);
    assert!(
        started.elapsed() < Duration::from_secs(3),
        "应按 300ms 而不是默认值失败,实际 {:?}",
        started.elapsed()
    );
    server.abort();
}

#[test]
fn usage_chains_and_unicode_errors_remain_intact() {
    let mut usage = Usage::default();
    collect_usage(
        "openai",
        &json!({"usage":{"prompt_tokens":12,"completion_tokens":3}}),
        &mut usage,
    );
    assert_eq!((usage.input, usage.output), (Some(12), Some(3)));
    collect_usage(
        "anthropic",
        &json!({"type":"message_start","message":{"usage":{"input_tokens":20}}}),
        &mut usage,
    );
    collect_usage(
        "anthropic",
        &json!({"type":"message_delta","usage":{"output_tokens":7}}),
        &mut usage,
    );
    assert_eq!((usage.input, usage.output), (Some(20), Some(7)));
    let done = done_payload("request", "aborted", usage, Instant::now());
    assert_eq!(done["requestId"], "request");
    assert_eq!(done["finishReason"], "aborted");
    assert_eq!(done["usage"]["completionTokens"], 7);
    // 没有任何缓存字段时透传 null,前端据此隐藏「缓存命中率」行
    assert!(done["usage"]["cacheReadTokens"].is_null());
    assert!(done["usage"]["cacheWriteTokens"].is_null());
    assert!(done["elapsedMs"].is_number());
    assert_eq!(error_excerpt(&"中".repeat(400), 200), "中".repeat(200));
}

#[test]
fn collect_usage_normalises_cache_fields_across_protocols() {
    // Anthropic: cache_read_input_tokens / cache_creation_input_tokens
    let mut a = Usage::default();
    collect_usage(
        "anthropic",
        &json!({"type":"message_start","message":{"usage":{
            "input_tokens": 100,
            "cache_read_input_tokens": 800,
            "cache_creation_input_tokens": 50
        }}}),
        &mut a,
    );
    assert_eq!(a.input, Some(100));
    assert_eq!(a.cache_read, Some(800));
    assert_eq!(a.cache_write, Some(50));

    // DeepSeek: prompt_cache_hit_tokens / prompt_cache_miss_tokens
    let mut d = Usage::default();
    collect_usage(
        "openai",
        &json!({"usage":{
            "prompt_tokens": 1000,
            "completion_tokens": 20,
            "prompt_cache_hit_tokens": 750,
            "prompt_cache_miss_tokens": 250
        }}),
        &mut d,
    );
    assert_eq!(d.cache_read, Some(750));
    assert_eq!(d.cache_write, Some(250));

    // OpenAI: 只有 prompt_tokens_details.cached_tokens,没有写入侧
    let mut o = Usage::default();
    collect_usage(
        "openai",
        &json!({"usage":{
            "prompt_tokens": 500,
            "prompt_tokens_details": {"cached_tokens": 400}
        }}),
        &mut o,
    );
    assert_eq!(o.cache_read, Some(400));
    assert_eq!(o.cache_write, None);
}

#[test]
fn resolve_request_config_extracts_max_tokens_and_reasoning_params() {
    let saved = json!({
        "protocol": "openai",
        "baseUrl": "https://api.openai.com/v1",
        "model": "gpt-4o"
    });
    let override_ai = json!({
        "protocol": "openai",
        "baseUrl": "https://api.openai.com/v1",
        "model": "gpt-4o",
        "maxTokens": 8192,
        "reasoningParams": { "reasoning_effort": "high" }
    });
    let cfg = resolve_request_config(&saved, Some(&override_ai), "key123");
    assert_eq!(cfg.max_tokens, Some(8192));
    assert_eq!(
        cfg.reasoning_params,
        Some(json!({ "reasoning_effort": "high" }))
    );
}

const MOCK_HTTP_READ_TIMEOUT: Duration = Duration::from_secs(5);
const MOCK_HTTP_MAX_REQUEST_BYTES: usize = 64 * 1024;

fn chunked_body_complete(body: &[u8]) -> Result<bool, String> {
    let mut cursor = 0;
    loop {
        let Some(rel_end) = body[cursor..].windows(2).position(|w| w == b"\r\n") else {
            return Ok(false);
        };
        let size_line = std::str::from_utf8(&body[cursor..cursor + rel_end])
            .map_err(|e| format!("invalid chunk size line: {e}"))?;
        let size_hex = size_line.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(size_hex, 16)
            .map_err(|e| format!("invalid chunk size {size_hex:?}: {e}"))?;
        cursor += rel_end + 2;
        if size == 0 {
            let rest = &body[cursor..];
            return Ok(rest.starts_with(b"\r\n") || rest.windows(4).any(|w| w == b"\r\n\r\n"));
        }
        let next = cursor
            .checked_add(size)
            .and_then(|v| v.checked_add(2))
            .ok_or_else(|| "chunk size overflow".to_string())?;
        if body.len() < next {
            return Ok(false);
        }
        if &body[cursor + size..next] != b"\r\n" {
            return Err("missing CRLF after chunk data".to_string());
        }
        cursor = next;
    }
}

/// 读取单条完整的 HTTP/1.1 请求（请求头 + 按 `Content-Length` / `chunked` 界定的请求体）。
/// 正确处理 TCP 短读与提前 EOF，并以超时和字节上限避免无界等待。
async fn read_http_request<S>(socket: &mut S) -> Result<Vec<u8>, String>
where
    S: tokio::io::AsyncRead + Unpin,
{
    read_http_request_with_timeout(socket, MOCK_HTTP_READ_TIMEOUT).await
}

async fn read_http_request_with_timeout<S>(
    socket: &mut S,
    timeout: Duration,
) -> Result<Vec<u8>, String>
where
    S: tokio::io::AsyncRead + Unpin,
{
    use tokio::io::AsyncReadExt;

    tokio::time::timeout(timeout, async {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        let mut head_end: Option<usize> = None;
        let mut content_length: Option<usize> = None;
        let mut chunked = false;

        loop {
            let n = socket
                .read(&mut chunk)
                .await
                .map_err(|e| format!("read http request failed: {e}"))?;
            if n == 0 {
                return Err(format!(
                    "unexpected EOF after {} bytes before complete HTTP request",
                    buf.len()
                ));
            }
            buf.extend_from_slice(&chunk[..n]);
            if buf.len() > MOCK_HTTP_MAX_REQUEST_BYTES {
                return Err(format!(
                    "HTTP request exceeded {MOCK_HTTP_MAX_REQUEST_BYTES} bytes"
                ));
            }

            let start = if let Some(start) = head_end {
                start
            } else {
                let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") else {
                    continue;
                };
                let headers = String::from_utf8_lossy(&buf[..pos]);
                for line in headers.lines().skip(1) {
                    if let Some((name, value)) = line.split_once(':') {
                        if name.eq_ignore_ascii_case("content-length") {
                            let cl = value
                                .trim()
                                .parse::<usize>()
                                .map_err(|e| format!("invalid content-length: {e}"))?;
                            if cl > MOCK_HTTP_MAX_REQUEST_BYTES {
                                return Err(format!(
                                    "HTTP Content-Length {cl} exceeded {MOCK_HTTP_MAX_REQUEST_BYTES} bytes"
                                ));
                            }
                            content_length = Some(cl);
                        } else if name.eq_ignore_ascii_case("transfer-encoding")
                            && value.to_ascii_lowercase().contains("chunked")
                        {
                            chunked = true;
                        }
                    }
                }
                let start = pos + 4;
                head_end = Some(start);
                start
            };

            let body = &buf[start..];
            let complete = if chunked {
                chunked_body_complete(body)?
            } else if let Some(cl) = content_length {
                body.len() >= cl
            } else {
                true
            };
            if complete {
                return Ok(buf);
            }
        }
    })
    .await
    .map_err(|_| format!("timed out waiting for HTTP request after {timeout:?}"))?
}

fn mock_app() -> tauri::AppHandle<tauri::test::MockRuntime> {
    tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap()
        .handle()
        .clone()
}

#[tokio::test]
async fn read_http_request_handles_short_reads_eof_and_timeout() {
    use tokio::io::AsyncWriteExt;

    // 1. 分片短读（头与体跨多次写入，且写端保持打开等待响应，不应阻塞到 EOF）
    let (mut client, mut server) = tokio::io::duplex(256);
    let writer = tokio::spawn(async move {
        for part in [
            &b"POST /v1/chat/completions HTTP/1.1\r\n"[..],
            &b"Content-Length: 11\r\n\r\n"[..],
            &b"{\"ok\":"[..],
            &b"true}"[..],
        ] {
            client.write_all(part).await.unwrap();
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        client
    });
    let req = read_http_request(&mut server).await.unwrap();
    assert!(req.ends_with(b"\r\n\r\n{\"ok\":true}"));
    let _keep_open = writer.await.unwrap();

    // 2. chunked 请求分片到达，收到终结块即返回
    let (mut client, mut server) = tokio::io::duplex(256);
    let writer = tokio::spawn(async move {
        for part in [
            &b"POST /v1 HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n"[..],
            &b"5\r\nhe"[..],
            &b"llo\r\n0\r\n\r\n"[..],
        ] {
            client.write_all(part).await.unwrap();
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        client
    });
    let req = read_http_request(&mut server).await.unwrap();
    assert!(req.ends_with(b"5\r\nhello\r\n0\r\n\r\n"));
    let _keep_open = writer.await.unwrap();

    // 3. 对端提前 EOF（请求体未发齐）返回明确错误而非死循环
    let (mut client, mut server) = tokio::io::duplex(256);
    client
        .write_all(b"POST /v1 HTTP/1.1\r\nContent-Length: 10\r\n\r\nabc")
        .await
        .unwrap();
    drop(client);
    let err = read_http_request(&mut server).await.unwrap_err();
    assert!(err.contains("EOF"), "{err}");

    // 4. 对端静默不补齐数据时按上限超时，不引入无界等待
    let (_client, mut server) = tokio::io::duplex(256);
    let err = read_http_request_with_timeout(&mut server, Duration::from_millis(30))
        .await
        .unwrap_err();
    assert!(err.contains("timed out"), "{err}");
}

#[tokio::test]
async fn local_sse_preserves_split_utf8_usage_and_finish_events() {
    use tokio::io::AsyncWriteExt;
    for protocol in ["openai", "anthropic"] {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/v1", listener.local_addr().unwrap());
        let body = if protocol == "openai" {
            "data: {\"choices\":[{\"delta\":{\"content\":\"中文\"}}]}\n\ndata: {\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":2},\"choices\":[]}\n\ndata: [DONE]\n\n"
        } else {
            "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":10}}}\n\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"text\":\"中文\"}}\n\ndata: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":2}}\n\ndata: {\"type\":\"message_stop\"}\n\n"
        };
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            read_http_request(&mut socket).await.unwrap();
            let headers = format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
            socket.write_all(headers.as_bytes()).await.unwrap();
            let split = body.find('中').unwrap() + 1;
            socket.write_all(&body.as_bytes()[..split]).await.unwrap();
            tokio::time::sleep(Duration::from_millis(5)).await;
            socket.write_all(&body.as_bytes()[split..]).await.unwrap();
        });
        let app = mock_app();
        let events = Arc::new(Mutex::new(Vec::<Value>::new()));
        let captured = events.clone();
        app.listen("ai__delta", move |evt| {
            captured
                .lock()
                .unwrap()
                .push(serde_json::from_str(evt.payload()).unwrap())
        });
        let captured = events.clone();
        app.listen("ai__done", move |evt| {
            captured
                .lock()
                .unwrap()
                .push(serde_json::from_str(evt.payload()).unwrap())
        });
        chat_stream(
            app,
            "request".into(),
            protocol.into(),
            endpoint,
            "".into(),
            "manual-model".into(),
            json!([{"role":"user","content":"test"}]),
            Arc::new(AtomicBool::new(false)),
        )
        .await
        .unwrap();
        server.await.unwrap();
        let events = events.lock().unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0]["text"], "中文");
        assert_eq!(events[1]["finishReason"], "stop");
        assert_eq!(events[1]["usage"]["promptTokens"], 10);
        assert_eq!(events[1]["usage"]["completionTokens"], 2);
    }
}

#[tokio::test]
async fn reasoning_only_stream_emits_progress_and_thinking_not_idle_timeout() {
    // 回归:思考型模型纯推理期不产出正文,曾经一个事件都不转发,
    // 前端空闲计时误判超时并 abort(服务端侧表现为 HTTP 499)。
    // 现在思考增量走 ai:thinking、role/usage/finish 帧走 ai:progress。
    use tokio::io::AsyncWriteExt;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/v1", listener.local_addr().unwrap());
    let body = "data: {\"choices\":[{\"delta\":{\"role\":\"assistant\",\"reasoning_content\":\"我想想\"}}]}\n\n\
                : keepalive\n\n\
                data: {\"choices\":[{\"delta\":{\"content\":\"答案\"}}]}\n\n\
                data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":5,\"completion_tokens\":9}}\n\n\
                data: [DONE]\n\n";
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        read_http_request(&mut socket).await.unwrap();
        let headers = format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
        socket.write_all(headers.as_bytes()).await.unwrap();
        socket.write_all(body.as_bytes()).await.unwrap();
    });
    let app = mock_app();
    let events = Arc::new(Mutex::new(Vec::<(String, Value)>::new()));
    for name in ["ai__progress", "ai__thinking", "ai__delta", "ai__done"] {
        let captured = events.clone();
        let name = name.to_string();
        let event_name = name.clone();
        app.listen(&event_name, move |evt| {
            captured
                .lock()
                .unwrap()
                .push((name.clone(), serde_json::from_str(evt.payload()).unwrap()))
        });
    }
    chat_stream(
        app,
        "think".into(),
        "openai".into(),
        endpoint,
        "".into(),
        "reasoner".into(),
        json!([{"role":"user","content":"test"}]),
        Arc::new(AtomicBool::new(false)),
    )
    .await
    .unwrap();
    server.await.unwrap();
    let events = events.lock().unwrap();
    let kinds: Vec<&str> = events.iter().map(|(k, _)| k.as_str()).collect();
    assert_eq!(
        kinds,
        vec![
            "ai__progress", // 响应头到达
            "ai__thinking", // role + reasoning 帧(思考增量)
            "ai__progress", // keep-alive 注释行
            "ai__delta",    // 正文
            "ai__progress", // finish_reason + usage 帧
            "ai__done",     // [DONE]
        ]
    );
}

#[tokio::test]
async fn anthropic_thinking_blocks_forward_as_thinking_events() {
    use tokio::io::AsyncWriteExt;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/v1", listener.local_addr().unwrap());
    let body = "data: {\"type\":\"content_block_delta\",\"delta\":{\"thinking\":\"推演中\"}}\n\n\
                data: {\"type\":\"content_block_delta\",\"delta\":{\"text\":\"结论\"}}\n\n\
                data: {\"type\":\"message_stop\"}\n\n";
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        read_http_request(&mut socket).await.unwrap();
        let headers = format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
        socket.write_all(headers.as_bytes()).await.unwrap();
        socket.write_all(body.as_bytes()).await.unwrap();
    });
    let app = mock_app();
    let events = Arc::new(Mutex::new(Vec::<(String, Value)>::new()));
    for name in ["ai__thinking", "ai__delta", "ai__done"] {
        let captured = events.clone();
        let name = name.to_string();
        let event_name = name.clone();
        app.listen(&event_name, move |evt| {
            captured
                .lock()
                .unwrap()
                .push((name.clone(), serde_json::from_str(evt.payload()).unwrap()))
        });
    }
    chat_stream(
        app,
        "think".into(),
        "anthropic".into(),
        endpoint,
        "".into(),
        "claude".into(),
        json!([{"role":"user","content":"test"}]),
        Arc::new(AtomicBool::new(false)),
    )
    .await
    .unwrap();
    server.await.unwrap();
    let events = events.lock().unwrap();
    let kinds: Vec<&str> = events.iter().map(|(k, _)| k.as_str()).collect();
    assert_eq!(kinds, vec!["ai__thinking", "ai__delta", "ai__done"]);
    assert_eq!(events[0].1["text"], "推演中");
    assert_eq!(events[1].1["text"], "结论");
}

#[tokio::test]
async fn abort_before_headers_emits_done_without_waiting_for_server() {
    use tokio::io::AsyncReadExt;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/v1", listener.local_addr().unwrap());
    let flag = Arc::new(AtomicBool::new(false));
    let server_flag = flag.clone();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        read_http_request(&mut socket).await.unwrap();
        server_flag.store(true, Ordering::Relaxed);
        // Keep socket open without headers until chat cancels it.
        let mut eof = [0u8; 1];
        let n = tokio::time::timeout(Duration::from_secs(5), socket.read(&mut eof))
            .await
            .expect("client should close socket after cancel")
            .unwrap_or(0);
        assert_eq!(n, 0);
    });
    let app = mock_app();
    let events = Arc::new(Mutex::new(Vec::<Value>::new()));
    let captured = events.clone();
    app.listen("ai__done", move |evt| {
        captured
            .lock()
            .unwrap()
            .push(serde_json::from_str(evt.payload()).unwrap())
    });
    tokio::time::timeout(
        Duration::from_secs(2),
        chat_stream(
            app,
            "cancel".into(),
            "openai".into(),
            endpoint,
            "".into(),
            "model".into(),
            json!([]),
            flag,
        ),
    )
    .await
    .unwrap()
    .unwrap();
    server.await.unwrap();
    assert_eq!(events.lock().unwrap()[0]["finishReason"], "aborted");
}

// ---- /models 上游能力字段解析 ----

// DeepSeek 新版 /models 直给 context_window / max_output_tokens / effort,
// 这些是供应商权威值,必须原样透传给前端(不能被按模型 ID 推导的默认值覆盖)。
#[test]
fn model_entries_carry_upstream_context_output_and_effort() {
    let list = vec![json!({
        "id": "deepseek-flash",
        "name": "deepseek-flash",
        "owned_by": "deepseek",
        "context_window": 1000000,
        "max_output_tokens": 384000,
        "effort": { "supported_levels": ["low", "medium", "high"], "default_level": "medium" },
        "input_modalities": ["text"]
    })];
    let out = crate::ai::parse_model_entries(&list);
    assert_eq!(out.len(), 1);
    let m = &out[0];
    assert_eq!(m["context"], json!(1000000));
    assert_eq!(m["maxOutput"], json!(384000));
    assert_eq!(m["effortLevels"], json!(["low", "medium", "high"]));
    assert_eq!(m["effortDefault"], json!("medium"));
    assert_eq!(m["vision"], json!(false));
}

// OpenRouter 用 context_length + architecture.input_modalities;
// 缺 max_output_tokens 时该字段必须是 null,让前端回落到本地推荐值。
#[test]
fn model_entries_fall_back_to_openrouter_aliases_and_null_output() {
    let list = vec![json!({
        "id": "openrouter/model",
        "name": "Model",
        "context_length": 128000,
        "architecture": { "input_modalities": ["text", "image"] }
    })];
    let out = crate::ai::parse_model_entries(&list);
    let m = &out[0];
    assert_eq!(m["context"], json!(128000));
    assert_eq!(m["maxOutput"], Value::Null);
    assert_eq!(m["effortLevels"], Value::Null);
    assert_eq!(m["vision"], json!(true));
}

// 重复 id 只保留一条;display_name 优先于 name。
#[test]
fn model_entries_dedupe_and_prefer_display_name() {
    let list = vec![
        json!({ "id": "dup", "display_name": "First", "name": "raw" }),
        json!({ "id": "dup", "name": "Second" }),
    ];
    let out = crate::ai::parse_model_entries(&list);
    assert_eq!(out.len(), 1);
    assert_eq!(out[0]["name"], json!("First"));
}
