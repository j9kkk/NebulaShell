// 复用原有测试与 mock_app Emitter,新增回归只放在本文件。
include!("ai_ux_test.rs");

async fn finish_reason_sse_events(
    protocol: &str,
    reason: Option<&str>,
    terminal_marker: bool,
) -> Vec<Value> {
    use tokio::io::AsyncWriteExt;

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/v1", listener.local_addr().unwrap());
    let (frames, terminal) = if protocol == "anthropic" {
        (
            vec![
                json!({"type":"message_start","message":{"stop_reason":null,"usage":{"input_tokens":10}}}),
                json!({"type":"content_block_delta","delta":{"text":"中文"}}),
                json!({"type":"message_delta","delta":{"stop_reason":reason},"usage":{"output_tokens":2}}),
                // 后续缺省原因的 usage 帧不得覆盖明确原因,仍应解析最新用量。
                json!({"type":"message_delta","delta":{"stop_reason":null},"usage":{"output_tokens":9}}),
            ],
            "data: {\"type\":\"message_stop\"}\n\n",
        )
    } else {
        (
            vec![
                json!({"choices":[{"delta":{"content":"中文"},"finish_reason":null}]}),
                json!({"choices":[{"delta":{},"finish_reason":reason}]}),
                json!({"choices":[{"delta":{},"finish_reason":null}]}),
                // OpenAI usage-only 帧通常在 finish_reason 后、[DONE] 前到达。
                json!({"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":9}}),
            ],
            "data: [DONE]\n\n",
        )
    };
    let reason_frame = frames[if protocol == "anthropic" { 2 } else { 1 }].to_string();
    let mut body: String = frames
        .iter()
        .map(|frame| format!("data: {frame}\n\n"))
        .collect();
    if terminal_marker {
        body.push_str(terminal);
    }
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        read_http_request(&mut socket).await.unwrap();
        let headers = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        socket.write_all(headers.as_bytes()).await.unwrap();
        // 与现有 HTTP SSE 测试一样跨 TCP 写入拆开 UTF-8,同时拆开原因字段。
        let utf8_split = body.find('中').unwrap() + 1;
        let reason_field = if body.contains("finish_reason") {
            "finish_reason"
        } else {
            "stop_reason"
        };
        let reason_split = body.find(&reason_frame).unwrap()
            + reason_frame.find(reason_field).unwrap()
            + reason_field.len()
            + 4;
        for part in [
            &body.as_bytes()[..utf8_split],
            &body.as_bytes()[utf8_split..reason_split],
            &body.as_bytes()[reason_split..],
        ] {
            socket.write_all(part).await.unwrap();
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    });
    let app = mock_app();
    let events = Arc::new(Mutex::new(Vec::<Value>::new()));
    for name in ["ai__delta", "ai__done"] {
        let captured = events.clone();
        app.listen(name, move |evt| {
            captured
                .lock()
                .unwrap()
                .push(serde_json::from_str(evt.payload()).unwrap());
        });
    }
    tokio::time::timeout(
        Duration::from_secs(5),
        chat_stream(
            app,
            "finish-reason".into(),
            protocol.into(),
            endpoint,
            "".into(),
            "manual-model".into(),
            json!([{"role":"user","content":"test"}]),
            Arc::new(crate::state::CancelToken::new()),
        ),
    )
    .await
    .unwrap()
    .unwrap();
    server.await.unwrap();
    let events = events.lock().unwrap().clone();
    assert_eq!(
        events.len(),
        2,
        "one delta and exactly one done: {events:?}"
    );
    assert_eq!(events[0]["requestId"], "finish-reason");
    assert_eq!(events[0]["text"], "中文");
    assert_eq!(events[1]["requestId"], "finish-reason");
    assert_eq!(events[1]["usage"]["promptTokens"], 10);
    assert_eq!(events[1]["usage"]["completionTokens"], 9);
    assert!(events[1]["elapsedMs"].is_number());
    events
}

#[tokio::test]
async fn http_sse_openai_normal_stop() {
    let events = finish_reason_sse_events("openai", Some("stop"), true).await;
    assert_eq!(events[1]["finishReason"], "stop");
}

#[tokio::test]
async fn http_sse_openai_length_is_incomplete() {
    let events = finish_reason_sse_events("openai", Some("length"), true).await;
    assert_eq!(events[1]["finishReason"], "length");
}

#[tokio::test]
async fn http_sse_openai_content_filter_is_incomplete() {
    let events = finish_reason_sse_events("openai", Some("content_filter"), true).await;
    assert_eq!(events[1]["finishReason"], "content_filter");
}

#[tokio::test]
async fn http_sse_anthropic_max_tokens_is_incomplete() {
    let events = finish_reason_sse_events("anthropic", Some("max_tokens"), true).await;
    assert_eq!(events[1]["finishReason"], "max_tokens");
}

#[tokio::test]
async fn http_sse_anthropic_end_turn_is_normal_stop() {
    let events = finish_reason_sse_events("anthropic", Some("end_turn"), true).await;
    assert_eq!(events[1]["finishReason"], "stop");
}

#[tokio::test]
async fn http_sse_anthropic_stop_sequence_is_conservatively_incomplete() {
    let events = finish_reason_sse_events("anthropic", Some("stop_sequence"), true).await;
    assert_eq!(events[1]["finishReason"], "stop_sequence");
}

#[tokio::test]
async fn http_sse_other_explicit_reasons_remain_incomplete() {
    for (protocol, reason) in [
        ("openai", "tool_calls"),
        ("openai", "vendor_limit"),
        ("anthropic", "tool_use"),
        ("anthropic", "refusal"),
    ] {
        let events = finish_reason_sse_events(protocol, Some(reason), true).await;
        assert_eq!(events[1]["finishReason"], reason);
    }
}

#[tokio::test]
async fn http_sse_terminal_without_explicit_reason_defaults_to_stop() {
    for protocol in ["openai", "anthropic"] {
        for reason in [None, Some("")] {
            let events = finish_reason_sse_events(protocol, reason, true).await;
            assert_eq!(events[1]["finishReason"], "stop");
        }
    }
}

#[tokio::test]
async fn http_sse_eof_stays_end_even_with_explicit_reason() {
    for (protocol, reason) in [
        ("openai", None),
        ("openai", Some("stop")),
        ("openai", Some("length")),
        ("anthropic", None),
        ("anthropic", Some("end_turn")),
        ("anthropic", Some("max_tokens")),
    ] {
        let events = finish_reason_sse_events(protocol, reason, false).await;
        assert_eq!(events[1]["finishReason"], "end");
    }
}

#[tokio::test]
async fn http_sse_throttles_anthropic_progress_guards_reasoning_params_and_caps_line() {
    use tokio::io::AsyncWriteExt;

    // 1. Anthropic 连续 50 帧 event: content_block_delta + data: 仅发射 <= 2 次 ai:progress，
    //    且 reasoning_params 中的 model/stream 不得覆盖核心请求字段
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/v1", listener.local_addr().unwrap());
    let captured_req = Arc::new(Mutex::new(String::new()));
    let captured_req_srv = captured_req.clone();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let req_raw = read_http_request(&mut socket).await.unwrap();
        *captured_req_srv.lock().unwrap() = String::from_utf8_lossy(&req_raw).into_owned();
        let mut body = String::new();
        for i in 0..50 {
            body.push_str("event: content_block_delta\n");
            body.push_str(&format!(
                "data: {{\"type\":\"content_block_delta\",\"delta\":{{\"text\":\"{i}\"}}}}\n\n"
            ));
        }
        body.push_str("event: message_stop\ndata: {\"type\":\"message_stop\"}");
        let headers = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        socket.write_all(headers.as_bytes()).await.unwrap();
        socket.write_all(body.as_bytes()).await.unwrap();
    });

    let app = mock_app();
    let progress_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let delta_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let pc = progress_count.clone();
    app.listen("ai__progress", move |_| {
        pc.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    });
    let dc = delta_count.clone();
    app.listen("ai__delta", move |_| {
        dc.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    });

    crate::ai::chat_stream_request(
        app,
        crate::ai::ChatStreamRequest {
            request_id: "throttle-test".into(),
            protocol: "anthropic".into(),
            base_url: endpoint,
            api_key: "k".into(),
            model: "claude-real".into(),
            messages: json!([{"role":"user","content":"hi"}]),
            tools: json!([]),
            max_tokens: Some(128),
            reasoning_params: Some(json!({
                "model": "hijacked-model",
                "stream": false,
                "thinking": { "type": "enabled", "budget_tokens": 1024 }
            })),
            idle_timeout: Duration::from_secs(5),
            abort_token: Arc::new(crate::state::CancelToken::new()),
        },
    )
    .await
    .unwrap();
    server.await.unwrap();

    assert_eq!(
        delta_count.load(std::sync::atomic::Ordering::SeqCst),
        50,
        "全部 50 个增量帧均应送达"
    );
    assert!(
        progress_count.load(std::sync::atomic::Ordering::SeqCst) <= 2,
        "Anthropic 50 个 event 行不应放大为 50 次 ai:progress，实际: {}",
        progress_count.load(std::sync::atomic::Ordering::SeqCst)
    );
    let req_body = captured_req.lock().unwrap().clone();
    assert!(
        req_body.contains("\"model\":\"claude-real\""),
        "reasoning_params 不得覆盖 model: {req_body}"
    );
    assert!(
        req_body.contains("\"stream\":true"),
        "reasoning_params 不得覆盖 stream: {req_body}"
    );
    assert!(
        req_body.contains("\"thinking\""),
        "合法 reasoning_params 应保留透传: {req_body}"
    );

    // 2. 超过 4 MiB 无换行 SSE 行必须报错退出而非无限扩张内存
    let listener2 = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint2 = format!("http://{}/v1", listener2.local_addr().unwrap());
    let server2 = tokio::spawn(async move {
        let (mut socket, _) = listener2.accept().await.unwrap();
        let _ = read_http_request(&mut socket).await;
        let big_len = 4 * 1024 * 1024 + 1024;
        let headers = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {big_len}\r\nConnection: close\r\n\r\n"
        );
        let _ = socket.write_all(headers.as_bytes()).await;
        let chunk = vec![b'a'; 64 * 1024];
        let mut sent = 0;
        while sent < big_len {
            let n = chunk.len().min(big_len - sent);
            if socket.write_all(&chunk[..n]).await.is_err() {
                break;
            }
            sent += n;
        }
    });
    let err = crate::ai::chat_stream_request(
        mock_app(),
        crate::ai::ChatStreamRequest {
            request_id: "oversize-test".into(),
            protocol: "openai".into(),
            base_url: endpoint2,
            api_key: String::new(),
            model: "m".into(),
            messages: json!([{"role":"user","content":"hi"}]),
            tools: json!([]),
            max_tokens: None,
            reasoning_params: None,
            idle_timeout: Duration::from_secs(5),
            abort_token: Arc::new(crate::state::CancelToken::new()),
        },
    )
    .await
    .expect_err("超过 4 MiB 无换行流必须报错");
    server2.abort();
    assert!(err.contains("4 MiB"), "期望单行上限报错，实际: {err}");

    // 3. 静默 data 帧（不产生任何前端事件）与 event: 行交替时，不得压制 1s ai:progress 心跳
    let listener3 = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint3 = format!("http://{}/v1", listener3.local_addr().unwrap());
    let server3 = tokio::spawn(async move {
        let (mut socket, _) = listener3.accept().await.unwrap();
        let _ = read_http_request(&mut socket).await;
        let headers = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
        let _ = socket.write_all(headers.as_bytes()).await;
        for _ in 0..4 {
            // 每 350ms 发一帧静默空 delta + event 行，总计 >1.05s，应至少发出 1 次 ai:progress
            let chunk = "event: ping\ndata: {\"choices\":[{\"delta\":{}}]}\n\n";
            let frame = format!("{:x}\r\n{chunk}\r\n", chunk.len());
            if socket.write_all(frame.as_bytes()).await.is_err() {
                return;
            }
            let _ = socket.flush().await;
            tokio::time::sleep(Duration::from_millis(350)).await;
        }
        let done = "data: [DONE]\n\n";
        let frame = format!("{:x}\r\n{done}\r\n0\r\n\r\n", done.len());
        let _ = socket.write_all(frame.as_bytes()).await;
    });
    let app3 = mock_app();
    let progress3 = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let p3 = progress3.clone();
    app3.listen("ai__progress", move |_| {
        p3.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    });
    crate::ai::chat_stream_request(
        app3,
        crate::ai::ChatStreamRequest {
            request_id: "silent-frame-heartbeat".into(),
            protocol: "openai".into(),
            base_url: endpoint3,
            api_key: String::new(),
            model: "m".into(),
            messages: json!([{"role":"user","content":"hi"}]),
            tools: json!([]),
            max_tokens: None,
            reasoning_params: None,
            idle_timeout: Duration::from_secs(5),
            abort_token: Arc::new(crate::state::CancelToken::new()),
        },
    )
    .await
    .unwrap();
    server3.await.unwrap();
    assert!(
        progress3.load(std::sync::atomic::Ordering::SeqCst) >= 2,
        "除响应头心跳外，静默 data 帧不得重置节流计时导致 1s 后的 event 行心跳被压制，实际: {}",
        progress3.load(std::sync::atomic::Ordering::SeqCst)
    );
}
