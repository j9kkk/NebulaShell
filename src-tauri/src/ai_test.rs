// 复用原有测试与 mock_app Emitter,新增回归只放在本文件。
include!("ai_ux_test.rs");

async fn finish_reason_sse_events(
    protocol: &str,
    reason: Option<&str>,
    terminal_marker: bool,
) -> Vec<Value> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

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
        let mut request = [0; 4096];
        socket.read(&mut request).await.unwrap();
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
            Arc::new(AtomicBool::new(false)),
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
