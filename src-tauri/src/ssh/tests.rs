// 原 ssh.rs 内联单测(lifecycle_tests):端口转发取消、pending 取消、代次守卫、UTF-8 截断、cwd 提取。

#[cfg(test)]
mod lifecycle_tests {
    use super::super::exec::BoundedOutput;
    use super::super::session::{
        bounded_write_channel, coalesced_resize_channel, next_epoch, shut_down_session,
        PendingConnection, PendingGuard, MAX_PENDING_WRITE_BYTES, WRITE_CHUNK_BYTES,
    };
    use super::super::*;
    use russh::client;
    use serde_json::json;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::time::Duration;
    use tokio::io::AsyncReadExt;

    type ForwardRequests = Arc<std::sync::Mutex<Vec<(bool, String, u32)>>>;

    struct ForwardServer(ForwardRequests);
    #[async_trait::async_trait]
    impl russh::server::Handler for ForwardServer {
        type Error = russh::Error;

        async fn auth_none(&mut self, _: &str) -> Result<russh::server::Auth, Self::Error> {
            Ok(russh::server::Auth::Accept)
        }

        async fn tcpip_forward(
            &mut self,
            address: &str,
            port: &mut u32,
            _: &mut russh::server::Session,
        ) -> Result<bool, Self::Error> {
            if *port == 0 {
                *port = 41234;
            }
            self.0.lock().unwrap().push((false, address.into(), *port));
            Ok(true)
        }

        async fn cancel_tcpip_forward(
            &mut self,
            address: &str,
            port: u32,
            _: &mut russh::server::Session,
        ) -> Result<bool, Self::Error> {
            self.0.lock().unwrap().push((true, address.into(), port));
            Ok(true)
        }
    }

    // Entire SSH exchange runs through in-memory duplex streams, never a host/socket.
    async fn forward_session(
        ssh: &SshService,
        key: &str,
        requests: ForwardRequests,
    ) -> Arc<Session> {
        let (client_stream, server_stream) = tokio::io::duplex(65536);
        let config = russh::server::Config {
            keys: vec![russh::keys::key::KeyPair::generate_ed25519()],
            ..Default::default()
        };
        let server = tokio::spawn(russh::server::run_stream(
            Arc::new(config),
            server_stream,
            ForwardServer(requests),
        ));
        let pending_remote_forwards = crate::ssh::PendingRemoteForwards::default();
        let handler = SshHandler {
            key: key.into(),
            store: ssh.store.clone(),
            remote_targets: ssh.remote_targets.clone(),
            pending_remote_forwards: pending_remote_forwards.clone(),
            fp_mismatch: Default::default(),
            disconnect_signal: Default::default(),
        };
        let mut handle = client::connect_stream(SshService::make_config(), client_stream, handler)
            .await
            .unwrap();
        assert!(handle.authenticate_none("test").await.unwrap());
        server.await.unwrap().unwrap();
        let (writer, _writer_rx) =
            bounded_write_channel(MAX_PENDING_WRITE_BYTES, WRITE_CHUNK_BYTES);
        let (resize_tx, _resize_rx) = coalesced_resize_channel();
        Arc::new(Session {
            handle: Arc::new(tokio::sync::RwLock::new(handle)),
            writer,
            resize_tx,
            host: json!({"id": "host"}),
            kind: SessionKind::Terminal,
            jump_handles: Vec::new(),
            transport: None,
            disconnect_signal: Default::default(),
            pending_remote_forwards,
            open_channel_timeout: OPEN_CHANNEL_TIMEOUT,
            alive: AtomicBool::new(true),
            dead_tx: tokio::sync::watch::channel(false).0,
            read_only: AtomicBool::new(false),
            epoch: next_epoch(),
            ping: tokio::sync::Mutex::new(None),
            ping_disabled: AtomicBool::new(false),
            ping_release: tokio::sync::Mutex::new(()),
            generation: Arc::new(PendingConnection::default()),
            page: None,
        })
    }

    async fn check_remote_cancellation(remove_replacement: bool) {
        let dir =
            std::env::temp_dir().join(format!("nb-forward-generation-{}", uuid::Uuid::new_v4()));
        let ssh = SshService::new(
            Arc::new(crate::config::Store::load_plain(dir.clone())),
            Default::default(),
        );
        let old_requests: ForwardRequests = Default::default();
        let new_requests: ForwardRequests = Default::default();
        let old = forward_session(&ssh, "old", old_requests.clone()).await;
        let new = forward_session(&ssh, "new", new_requests.clone()).await;
        ssh.sessions
            .lock()
            .await
            .insert("same-id".into(), old.clone());
        let (port, registration, _guard) = ssh
            .remote_forward_listen("same-id", "127.0.0.1", 0)
            .await
            .unwrap();
        assert_eq!(port, 41234);
        let (release, ready) = tokio::sync::oneshot::channel();
        let cancellation = tokio::spawn(async move {
            ready.await.unwrap();
            registration.cancel().await;
        });
        old.alive.store(false, Ordering::Relaxed);
        ssh.sessions
            .lock()
            .await
            .insert("same-id".into(), new.clone());
        let (_, replacement, _guard2) = ssh
            .remote_forward_listen("same-id", "127.0.0.1", port)
            .await
            .unwrap();
        if remove_replacement {
            ssh.sessions.lock().await.remove("same-id");
        }
        release.send(()).unwrap();
        cancellation.await.unwrap();
        assert_eq!(
            *old_requests.lock().unwrap(),
            vec![
                (false, "127.0.0.1".into(), port),
                (true, "127.0.0.1".into(), port)
            ]
        );
        assert_eq!(
            *new_requests.lock().unwrap(),
            vec![(false, "127.0.0.1".into(), port)]
        );
        // Stopping a current registration still sends its own cancellation.
        replacement.cancel().await;
        assert_eq!(
            new_requests.lock().unwrap().last().unwrap(),
            &(true, "127.0.0.1".into(), port)
        );
        shut_down_session(old).await;
        shut_down_session(new).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn remote_forward_cancellation_keeps_handle_after_same_id_replacement() {
        tokio::time::timeout(Duration::from_secs(5), check_remote_cancellation(false))
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn remote_forward_cancellation_keeps_handle_after_session_removal() {
        tokio::time::timeout(Duration::from_secs(5), check_remote_cancellation(true))
            .await
            .unwrap();
    }

    #[test]
    fn bounded_exec_prefix_drains_counts_and_keeps_utf8_boundary() {
        let mut output = BoundedOutput::new(5);
        output.push("ab中".as_bytes());
        output.push("文tail".as_bytes());
        assert_eq!(output.finish(), ("ab中".into(), true, 12));
        let mut split = BoundedOutput::new(4);
        split.push("ab中文".as_bytes());
        assert_eq!(split.finish(), ("ab".into(), true, 8));
        let mut chunks = BoundedOutput::new(100);
        for byte in "中文".as_bytes() {
            chunks.push(&[*byte]);
        }
        assert_eq!(chunks.finish(), ("中文".into(), false, 6));
        let mut empty = BoundedOutput::new(0);
        empty.push(b"stderr");
        assert_eq!(empty.finish(), ("".into(), true, 6));

        // 无效 UTF-8 单字节经 lossy 解码会膨胀为 3 字节 U+FFFD：必须按解码后字节硬封顶并标记 truncated
        let mut invalid = BoundedOutput::new(10);
        invalid.push(&[0xFF; 10]);
        let (text, truncated, original) = invalid.finish();
        assert_eq!(text, "\u{FFFD}\u{FFFD}\u{FFFD}");
        assert_eq!(text.len(), 9);
        assert!(text.len() <= 10);
        assert!(truncated);
        assert_eq!(original, 10);

        let mut tiny_invalid = BoundedOutput::new(2);
        tiny_invalid.push(&[0xFF]);
        assert_eq!(tiny_invalid.finish(), ("".into(), true, 1));
    }

    #[tokio::test]
    async fn cancellation_retains_notification_before_wait() {
        let token = PendingConnection::default();
        token.cancel();
        tokio::time::timeout(Duration::from_millis(100), token.cancellation())
            .await
            .unwrap();
        assert!(token.cancelled.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn disconnect_cancels_pending_even_without_established_session() {
        let dir = std::env::temp_dir().join(format!("nb-pending-unit-{}", uuid::Uuid::new_v4()));
        let store = Arc::new(crate::config::Store::load_plain(dir.clone()));
        let ssh = SshService::new(store, Default::default());
        let token = Arc::new(PendingConnection::default());
        ssh.pending
            .lock()
            .await
            .insert("pending".into(), token.clone());
        ssh.disconnect("pending").await;
        assert!(token.cancelled.load(Ordering::SeqCst));
        assert!(ssh.pending.lock().await.is_empty());
        assert!(ssh.sessions.lock().await.is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn dropped_attempt_guard_removes_only_its_own_pending_generation() {
        let dir = std::env::temp_dir().join(format!("nb-drop-guard-{}", uuid::Uuid::new_v4()));
        let store = Arc::new(crate::config::Store::load_plain(dir.clone()));
        let ssh = Arc::new(SshService::new(store, Default::default()));
        let old = Arc::new(PendingConnection::default());
        let new = Arc::new(PendingConnection::default());
        ssh.pending
            .lock()
            .await
            .insert("superseded".into(), new.clone());
        ssh.pending
            .lock()
            .await
            .insert("aborted".into(), old.clone());
        let guard = |sid: &str| PendingGuard {
            service: Arc::downgrade(&ssh),
            session_id: sid.into(),
            token: old.clone(),
            completed: false,
        };
        drop(guard("superseded"));
        drop(guard("aborted"));
        tokio::time::timeout(Duration::from_secs(1), async {
            while ssh.pending.lock().await.contains_key("aborted") {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert!(old.cancelled.load(Ordering::SeqCst));
        assert!(!new.cancelled.load(Ordering::SeqCst));
        assert!(Arc::ptr_eq(
            ssh.pending.lock().await.get("superseded").unwrap(),
            &new
        ));
        let _ = std::fs::remove_dir_all(dir);
    }

    // Synthetic loopback socket never completes SSH handshake; no credentials/real host.
    #[tokio::test]
    async fn cancelled_handshake_returns_promptly_and_releases_socket() {
        let dir = std::env::temp_dir().join(format!("nb-cancel-socket-{}", uuid::Uuid::new_v4()));
        let store = Arc::new(crate::config::Store::load_plain(dir.clone()));
        let ssh = Arc::new(SshService::new(store, Default::default()));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap()
            .handle()
            .clone();
        let service = ssh.clone();
        let attempt = tokio::spawn(async move {
            service.connect(app, json!({"host":"127.0.0.1", "port":port, "username":"test", "password":"unused"}), "cancel-unit".into()).await
        });
        let (mut socket, _) = tokio::time::timeout(Duration::from_secs(3), listener.accept())
            .await
            .unwrap()
            .unwrap();
        ssh.disconnect("cancel-unit").await;
        let result = tokio::time::timeout(Duration::from_secs(3), attempt)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result.unwrap_err(), "连接已取消");
        assert!(ssh.pending.lock().await.is_empty());
        assert!(ssh.sessions.lock().await.is_empty());
        tokio::time::timeout(Duration::from_secs(3), async {
            let mut buf = [0u8; 1024];
            loop {
                match socket.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
            }
        })
        .await
        .expect("cancelled handshake leaked its TCP socket");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn extract_probed_cwd_supports_posix_and_windows_drive_outputs() {
        assert_eq!(
            SshService::extract_probed_cwd("NB_CWD /var/www/html\n", true),
            Some("/var/www/html".to_string())
        );
        assert_eq!(
            SshService::extract_probed_cwd("C:\\Users\\Administrator\r\n", false),
            Some("/C:/Users/Administrator".to_string())
        );
        assert_eq!(
            SshService::extract_probed_cwd(
                "\r\nPath\r\n----\r\nD:\\Projects\\Nebula\r\n\r\n",
                false
            ),
            Some("/D:/Projects/Nebula".to_string())
        );
    }

    /// 持续就绪输出洪泛桩通道：每次 `wait_msg()` 均立即就绪返回 1 KiB 数据，
    /// 用于确定性复现原泵“输出永不为空导致输入与 resize 永久饥饿”的故障模式。
    struct FloodShellChannel {
        stop_flood: Arc<AtomicBool>,
        chunk: russh::CryptoVec,
        sent_inputs: Arc<std::sync::Mutex<Vec<(Vec<u8>, std::time::Instant)>>>,
        resizes: Arc<std::sync::Mutex<Vec<(u32, u32)>>>,
        input_notify: Arc<tokio::sync::Notify>,
        resize_notify: Arc<tokio::sync::Notify>,
    }

    impl super::super::connect::ShellPumpChannel for FloodShellChannel {
        async fn wait_msg(&mut self) -> Option<russh::ChannelMsg> {
            if self.stop_flood.load(Ordering::Acquire) {
                return Some(russh::ChannelMsg::Close);
            }
            Some(russh::ChannelMsg::Data {
                data: self.chunk.clone(),
            })
        }

        async fn send_data(&mut self, data: &[u8]) -> Result<(), String> {
            self.sent_inputs
                .lock()
                .unwrap()
                .push((data.to_vec(), std::time::Instant::now()));
            self.input_notify.notify_waiters();
            Ok(())
        }

        async fn send_window_change(&mut self, cols: u32, rows: u32) -> Result<(), String> {
            self.resizes.lock().unwrap().push((cols, rows));
            self.resize_notify.notify_waiters();
            Ok(())
        }
    }

    struct CountingPumpSink {
        output_bytes: Arc<std::sync::atomic::AtomicUsize>,
        exits: Arc<std::sync::Mutex<Vec<Value>>>,
    }

    impl super::super::connect::ShellPumpSink for CountingPumpSink {
        fn on_data(&mut self, text: &str) {
            self.output_bytes.fetch_add(text.len(), Ordering::Relaxed);
        }

        fn on_exit(&mut self, status: Value) {
            self.exits.lock().unwrap().push(status);
        }

        fn on_write_error(&mut self, _error: &str) {}
    }

    async fn synthetic_terminal_session(
        ssh: &SshService,
        key: &str,
        writer: super::super::session::WriteSender,
        resize_tx: super::super::session::ResizeSender,
    ) -> Arc<Session> {
        let base = forward_session(ssh, key, Default::default()).await;
        Arc::new(Session {
            handle: base.handle.clone(),
            writer,
            resize_tx,
            host: json!({"id": "pump-host"}),
            kind: SessionKind::Terminal,
            jump_handles: Vec::new(),
            transport: None,
            disconnect_signal: Default::default(),
            pending_remote_forwards: base.pending_remote_forwards.clone(),
            open_channel_timeout: OPEN_CHANNEL_TIMEOUT,
            alive: AtomicBool::new(true),
            dead_tx: tokio::sync::watch::channel(false).0,
            read_only: AtomicBool::new(false),
            epoch: next_epoch(),
            ping: tokio::sync::Mutex::new(None),
            ping_disabled: AtomicBool::new(false),
            ping_release: tokio::sync::Mutex::new(()),
            generation: Arc::new(PendingConnection::default()),
            page: None,
        })
    }

    #[tokio::test]
    async fn pump_schedules_sequenced_input_and_ctrl_c_under_continuous_output_flood() {
        let dir = std::env::temp_dir().join(format!("nb-pump-flood-{}", uuid::Uuid::new_v4()));
        let ssh = SshService::new(
            Arc::new(crate::config::Store::load_plain(dir.clone())),
            Default::default(),
        );
        let (writer_tx, writer_rx) =
            bounded_write_channel(MAX_PENDING_WRITE_BYTES, WRITE_CHUNK_BYTES);
        let (resize_tx, resize_rx) = coalesced_resize_channel();
        let session =
            synthetic_terminal_session(&ssh, "flood-host", writer_tx.clone(), resize_tx.clone())
                .await;
        ssh.sessions
            .lock()
            .await
            .insert("flood-sid".into(), session.clone());

        let stop_flood = Arc::new(AtomicBool::new(false));
        let sent_inputs = Arc::new(std::sync::Mutex::new(Vec::new()));
        let resizes = Arc::new(std::sync::Mutex::new(Vec::new()));
        let input_notify = Arc::new(tokio::sync::Notify::new());
        let resize_notify = Arc::new(tokio::sync::Notify::new());
        let output_bytes = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let exits = Arc::new(std::sync::Mutex::new(Vec::new()));

        let channel = FloodShellChannel {
            stop_flood: stop_flood.clone(),
            chunk: russh::CryptoVec::from(vec![b'A'; 1024]),
            sent_inputs: sent_inputs.clone(),
            resizes: resizes.clone(),
            input_notify: input_notify.clone(),
            resize_notify: resize_notify.clone(),
        };
        let sink = CountingPumpSink {
            output_bytes: output_bytes.clone(),
            exits: exits.clone(),
        };

        let started = std::time::Instant::now();
        let pump_session = session.clone();
        let pump = tokio::spawn(async move {
            super::super::connect::run_shell_pump(
                channel,
                writer_rx,
                resize_rx,
                pump_session,
                "flood-sid".into(),
                sink,
            )
            .await;
        });

        // 等输出洪泛先跑起来，再在持续洪泛中依次发送 100 条有序输入与 20 次 Ctrl+C。
        tokio::time::timeout(Duration::from_secs(2), async {
            while output_bytes.load(Ordering::Relaxed) < 64 * 1024 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("output flood should emit data");

        let mut expected_inputs: Vec<Vec<u8>> = Vec::with_capacity(120);
        let mut submit_times: Vec<std::time::Instant> = Vec::with_capacity(120);
        for i in 0..120usize {
            let payload = if i % 6 == 5 {
                "\x03".to_string()
            } else {
                format!("cmd-{:03}\n", i)
            };
            expected_inputs.push(payload.as_bytes().to_vec());
            let t0 = std::time::Instant::now();
            submit_times.push(t0);
            ssh.write("flood-sid", &payload).await.unwrap();
            // 同时交错发送 resize，验证不会饥饿
            if i % 10 == 0 {
                ssh.resize("flood-sid", 100 + i as u32, 30 + (i / 10) as u32)
                    .await
                    .unwrap();
            }
            // 等待该条输入被泵消费，精确测量端到端输入延迟
            let want = i + 1;
            tokio::time::timeout(Duration::from_secs(2), async {
                loop {
                    if sent_inputs.lock().unwrap().len() >= want {
                        break;
                    }
                    input_notify.notified().await;
                }
            })
            .await
            .expect("input must not starve under continuous output flood");
        }

        // 阶段 2：在持续洪泛中突发批量提交 64 KiB 输入，观测队列峰值受控且全部按序送达
        let burst_chunk = "B".repeat(4096);
        for _ in 0..16 {
            expected_inputs.push(burst_chunk.as_bytes().to_vec());
            ssh.write("flood-sid", &burst_chunk).await.unwrap();
        }
        let total_expected_inputs = expected_inputs.len();
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if sent_inputs.lock().unwrap().len() >= total_expected_inputs {
                    break;
                }
                input_notify.notified().await;
            }
        })
        .await
        .expect("burst input must drain under continuous output flood");

        // 确保最后一次 resize 也最终送达
        ssh.resize("flood-sid", 188, 52).await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if resizes.lock().unwrap().last().copied() == Some((188, 52)) {
                    break;
                }
                resize_notify.notified().await;
            }
        })
        .await
        .expect("resize must converge under continuous output flood");

        let elapsed = started.elapsed();
        let total_output = output_bytes.load(Ordering::Relaxed);
        stop_flood.store(true, Ordering::Release);
        tokio::time::timeout(Duration::from_secs(2), pump)
            .await
            .unwrap()
            .unwrap();

        let delivered = sent_inputs.lock().unwrap();
        assert_eq!(delivered.len(), expected_inputs.len());
        let mut latencies_us: Vec<u128> = Vec::with_capacity(submit_times.len());
        for (idx, (bytes, arrived_at)) in delivered.iter().enumerate() {
            assert_eq!(bytes, &expected_inputs[idx], "input #{idx} out of order");
            if idx < submit_times.len() {
                latencies_us.push(
                    arrived_at
                        .saturating_duration_since(submit_times[idx])
                        .as_micros(),
                );
            }
        }
        latencies_us.sort_unstable();
        let p95_us = latencies_us[(latencies_us.len() * 95 / 100).min(latencies_us.len() - 1)];
        let p99_us = latencies_us[(latencies_us.len() * 99 / 100).min(latencies_us.len() - 1)];
        let peak_bytes = writer_tx.peak_bytes();
        let throughput_mib_s =
            (total_output as f64 / (1024.0 * 1024.0)) / elapsed.as_secs_f64().max(1e-6);
        eprintln!(
            "[ssh-pump-metrics] inputs={} p95={}us p99={}us peak_queue_bytes={} total_output_bytes={} elapsed_ms={:.2} throughput={:.2}MiB/s",
            delivered.len(),
            p95_us,
            p99_us,
            peak_bytes,
            total_output,
            elapsed.as_secs_f64() * 1000.0,
            throughput_mib_s
        );
        assert!(
            p99_us < 100_000,
            "p99 input latency too high under flood: {p99_us}us"
        );
        assert!(
            peak_bytes <= MAX_PENDING_WRITE_BYTES,
            "peak queue bytes {peak_bytes} exceeded bound {MAX_PENDING_WRITE_BYTES}"
        );
        assert_eq!(writer_tx.queued_bytes(), 0);
        assert!(
            total_output >= 256 * 1024,
            "output throughput starved: only {total_output} bytes emitted"
        );
        assert_eq!(exits.lock().unwrap().len(), 1);
        shut_down_session(session).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn rapid_resizes_coalesce_to_latest_dimensions_in_o1_memory() {
        let dir = std::env::temp_dir().join(format!("nb-resize-coalesce-{}", uuid::Uuid::new_v4()));
        let ssh = SshService::new(
            Arc::new(crate::config::Store::load_plain(dir.clone())),
            Default::default(),
        );
        let (writer_tx, writer_rx) =
            bounded_write_channel(MAX_PENDING_WRITE_BYTES, WRITE_CHUNK_BYTES);
        let (resize_tx, resize_rx) = coalesced_resize_channel();
        let session = synthetic_terminal_session(&ssh, "resize-host", writer_tx, resize_tx).await;
        ssh.sessions
            .lock()
            .await
            .insert("resize-sid".into(), session.clone());

        // 泵尚未开始消费前，突发 5000 次连续 resize：只应覆盖同一个 O(1) 槽位。
        for i in 0..4999u32 {
            ssh.resize("resize-sid", 80 + (i % 120), 24 + (i % 40))
                .await
                .unwrap();
        }
        ssh.resize("resize-sid", 197, 53).await.unwrap();

        let stop_flood = Arc::new(AtomicBool::new(false));
        let resizes = Arc::new(std::sync::Mutex::new(Vec::new()));
        let resize_notify = Arc::new(tokio::sync::Notify::new());
        let channel = FloodShellChannel {
            stop_flood: stop_flood.clone(),
            chunk: russh::CryptoVec::from(vec![b'B'; 512]),
            sent_inputs: Arc::new(std::sync::Mutex::new(Vec::new())),
            resizes: resizes.clone(),
            input_notify: Arc::new(tokio::sync::Notify::new()),
            resize_notify: resize_notify.clone(),
        };
        let sink = CountingPumpSink {
            output_bytes: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            exits: Arc::new(std::sync::Mutex::new(Vec::new())),
        };

        let pump = tokio::spawn(super::super::connect::run_shell_pump(
            channel,
            writer_rx,
            resize_rx,
            session.clone(),
            "resize-sid".into(),
            sink,
        ));

        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if resizes.lock().unwrap().last().copied() == Some((197, 53)) {
                    break;
                }
                resize_notify.notified().await;
            }
        })
        .await
        .expect("latest resize should be applied");

        // 5000 次突击 resize 被合并为 1 次最终尺寸
        assert_eq!(*resizes.lock().unwrap(), vec![(197, 53)]);

        stop_flood.store(true, Ordering::Release);
        tokio::time::timeout(Duration::from_secs(2), pump)
            .await
            .unwrap()
            .unwrap();
        shut_down_session(session).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn bounded_write_queue_releases_sessions_lock_and_unblocks_on_disconnect() {
        let dir = std::env::temp_dir().join(format!("nb-write-bound-{}", uuid::Uuid::new_v4()));
        let ssh = Arc::new(SshService::new(
            Arc::new(crate::config::Store::load_plain(dir.clone())),
            Default::default(),
        ));
        let (congested_tx, congested_rx) = bounded_write_channel(256, 64);
        let (congested_resize_tx, mut congested_resize_rx) = coalesced_resize_channel();
        let congested = synthetic_terminal_session(
            &ssh,
            "congested-host",
            congested_tx.clone(),
            congested_resize_tx,
        )
        .await;

        let (healthy_tx, mut healthy_rx) = bounded_write_channel(256, 64);
        let (healthy_resize_tx, _healthy_resize_rx) = coalesced_resize_channel();
        let healthy =
            synthetic_terminal_session(&ssh, "healthy-host", healthy_tx.clone(), healthy_resize_tx)
                .await;

        {
            let mut map = ssh.sessions.lock().await;
            map.insert("congested".into(), congested.clone());
            map.insert("healthy".into(), healthy.clone());
        }

        // 先填满 congested 会话的 256 字节待写上限
        ssh.write("congested", &"x".repeat(256)).await.unwrap();
        assert_eq!(congested_tx.queued_bytes(), 256);
        assert_eq!(congested_tx.peak_bytes(), 256);

        // 下一次写入必须阻塞在容量上，且绝不越过 256 字节上限
        let ssh_blocked = ssh.clone();
        let mut blocked_write =
            tokio::spawn(async move { ssh_blocked.write("congested", "blocked-tail").await });
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(
            !blocked_write.is_finished(),
            "write past byte limit must wait for capacity"
        );
        assert_eq!(congested_tx.queued_bytes(), 256);
        assert_eq!(congested_tx.peak_bytes(), 256);

        // 关键验收：congested 阻塞等待容量期间，sessions 锁已释放！
        // 1) 其它会话 healthy 可立即写入
        tokio::time::timeout(Duration::from_millis(200), ssh.write("healthy", "ping"))
            .await
            .expect("other session must not be blocked by congested session")
            .unwrap();
        let got = healthy_rx.try_recv().unwrap();
        assert_eq!(got.as_slice(), b"ping");
        drop(got);
        assert_eq!(healthy_tx.queued_bytes(), 0);

        // 2) congested 自身的 resize 也不受阻
        tokio::time::timeout(Duration::from_millis(200), ssh.resize("congested", 132, 43))
            .await
            .expect("resize must not be blocked by congested write")
            .unwrap();
        assert_eq!(congested_resize_rx.take_pending().unwrap(), Some((132, 43)));

        // 3) disconnect 立即执行且瞬间中断阻塞的写入等待者
        tokio::time::timeout(Duration::from_secs(2), ssh.disconnect("congested"))
            .await
            .expect("disconnect must not be blocked by waiting writer");
        let err = tokio::time::timeout(Duration::from_millis(500), &mut blocked_write)
            .await
            .expect("disconnect must immediately wake blocked writer")
            .unwrap()
            .unwrap_err();
        assert_eq!(err, "会话已断开");

        drop(congested_rx);
        assert_eq!(congested_tx.queued_bytes(), 0);
        ssh.disconnect("healthy").await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn large_write_exceeding_queue_capacity_chunks_in_order_without_deadlock() {
        let (tx, mut rx) = bounded_write_channel(256, 64);
        let payload: Vec<u8> = (0..1024usize).map(|i| b'a' + (i % 26) as u8).collect();
        let expected = payload.clone();
        let tx_bg = tx.clone();
        let writer = tokio::spawn(async move { tx_bg.enqueue(&payload, || true, || false).await });

        let mut received = Vec::with_capacity(1024);
        tokio::time::timeout(Duration::from_secs(2), async {
            while received.len() < 1024 {
                let item = rx.recv().await.expect("chunk");
                assert!(
                    tx.queued_bytes() <= 256,
                    "queued bytes {} exceeded max 256",
                    tx.queued_bytes()
                );
                received.extend_from_slice(item.as_slice());
            }
        })
        .await
        .expect("chunked write must complete without deadlock");

        writer.await.unwrap().unwrap();
        assert_eq!(received, expected);
        assert!(tx.peak_bytes() <= 256);
        assert_eq!(tx.queued_bytes(), 0);
    }

    #[tokio::test]
    async fn remote_channel_close_immediately_unblocks_blocked_writer() {
        let dir = std::env::temp_dir().join(format!("nb-remote-close-{}", uuid::Uuid::new_v4()));
        let ssh = Arc::new(SshService::new(
            Arc::new(crate::config::Store::load_plain(dir.clone())),
            Default::default(),
        ));
        let (writer_tx, writer_rx) = bounded_write_channel(128, 64);
        let (resize_tx, resize_rx) = coalesced_resize_channel();
        let session =
            synthetic_terminal_session(&ssh, "remote-close-host", writer_tx.clone(), resize_tx)
                .await;
        ssh.sessions
            .lock()
            .await
            .insert("rc-sid".into(), session.clone());

        // 填满 128 字节待写队列（泵尚未启动消费）
        ssh.write("rc-sid", &"z".repeat(128)).await.unwrap();
        let ssh_bg = ssh.clone();
        let mut blocked = tokio::spawn(async move { ssh_bg.write("rc-sid", "more").await });
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert!(!blocked.is_finished());

        // 模拟远端立即关闭通道：泵退出并丢弃 WriteReceiver，必须立刻唤醒阻塞写者
        let stop_flood = Arc::new(AtomicBool::new(true));
        let channel = FloodShellChannel {
            stop_flood,
            chunk: russh::CryptoVec::from(vec![b'C'; 64]),
            sent_inputs: Arc::new(std::sync::Mutex::new(Vec::new())),
            resizes: Arc::new(std::sync::Mutex::new(Vec::new())),
            input_notify: Arc::new(tokio::sync::Notify::new()),
            resize_notify: Arc::new(tokio::sync::Notify::new()),
        };
        let sink = CountingPumpSink {
            output_bytes: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            exits: Arc::new(std::sync::Mutex::new(Vec::new())),
        };
        // 将只读置 true 避免泵消费第一批数据时把容量释放给 blocked，而是直接因 Close 退出
        // 即使被 Close 退出，先 drop receiver 同样必须立刻报错
        struct ImmediateCloseChannel;
        impl super::super::connect::ShellPumpChannel for ImmediateCloseChannel {
            async fn wait_msg(&mut self) -> Option<russh::ChannelMsg> {
                Some(russh::ChannelMsg::Close)
            }
            async fn send_data(&mut self, _data: &[u8]) -> Result<(), String> {
                Err("channel closed".into())
            }
            async fn send_window_change(&mut self, _cols: u32, _rows: u32) -> Result<(), String> {
                Ok(())
            }
        }
        drop(channel);
        super::super::connect::run_shell_pump(
            ImmediateCloseChannel,
            writer_rx,
            resize_rx,
            session.clone(),
            "rc-sid".into(),
            sink,
        )
        .await;

        let err = tokio::time::timeout(Duration::from_millis(500), &mut blocked)
            .await
            .expect("remote channel close must unblock waiting writer")
            .unwrap()
            .unwrap_err();
        assert_eq!(err, "会话已断开");
        assert_eq!(writer_tx.queued_bytes(), 0);
        shut_down_session(session).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 端到端真实 russh TCP 终端会话测试：服务端持续向 shell 通道洪泛输出，
    /// 验证 `SshService::write`（含 Ctrl+C）按序到达、`SshService::resize` 最终一致收敛。
    #[tokio::test]
    async fn real_russh_shell_flood_delivers_sequenced_input_and_latest_resize() {
        struct FloodServer {
            received_data: Arc<std::sync::Mutex<Vec<u8>>>,
            received_resizes: Arc<std::sync::Mutex<Vec<(u32, u32)>>>,
            data_notify: Arc<tokio::sync::Notify>,
            resize_notify: Arc<tokio::sync::Notify>,
            stop_flood: Arc<AtomicBool>,
        }

        #[async_trait::async_trait]
        impl russh::server::Handler for FloodServer {
            type Error = russh::Error;

            async fn auth_password(
                &mut self,
                _user: &str,
                _password: &str,
            ) -> Result<russh::server::Auth, Self::Error> {
                Ok(russh::server::Auth::Accept)
            }

            async fn channel_open_session(
                &mut self,
                _channel: russh::Channel<russh::server::Msg>,
                _session: &mut russh::server::Session,
            ) -> Result<bool, Self::Error> {
                Ok(true)
            }

            async fn pty_request(
                &mut self,
                channel: russh::ChannelId,
                _term: &str,
                _col_width: u32,
                _row_height: u32,
                _pix_width: u32,
                _pix_height: u32,
                _modes: &[(russh::Pty, u32)],
                session: &mut russh::server::Session,
            ) -> Result<(), Self::Error> {
                session.channel_success(channel);
                Ok(())
            }

            async fn shell_request(
                &mut self,
                channel: russh::ChannelId,
                session: &mut russh::server::Session,
            ) -> Result<(), Self::Error> {
                session.channel_success(channel);
                let handle = session.handle();
                let stop = self.stop_flood.clone();
                tokio::spawn(async move {
                    let payload = russh::CryptoVec::from(vec![b'O'; 2048]);
                    while !stop.load(Ordering::Acquire) {
                        if handle.data(channel, payload.clone()).await.is_err() {
                            break;
                        }
                        tokio::task::yield_now().await;
                    }
                });
                Ok(())
            }

            async fn data(
                &mut self,
                _channel: russh::ChannelId,
                data: &[u8],
                _session: &mut russh::server::Session,
            ) -> Result<(), Self::Error> {
                self.received_data.lock().unwrap().extend_from_slice(data);
                self.data_notify.notify_waiters();
                Ok(())
            }

            async fn window_change_request(
                &mut self,
                _channel: russh::ChannelId,
                col_width: u32,
                row_height: u32,
                _pix_width: u32,
                _pix_height: u32,
                _session: &mut russh::server::Session,
            ) -> Result<(), Self::Error> {
                self.received_resizes
                    .lock()
                    .unwrap()
                    .push((col_width, row_height));
                self.resize_notify.notify_waiters();
                Ok(())
            }
        }

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let received_data = Arc::new(std::sync::Mutex::new(Vec::new()));
        let received_resizes = Arc::new(std::sync::Mutex::new(Vec::new()));
        let data_notify = Arc::new(tokio::sync::Notify::new());
        let resize_notify = Arc::new(tokio::sync::Notify::new());
        let stop_flood = Arc::new(AtomicBool::new(false));

        let srv_data = received_data.clone();
        let srv_resizes = received_resizes.clone();
        let srv_data_notify = data_notify.clone();
        let srv_resize_notify = resize_notify.clone();
        let srv_stop = stop_flood.clone();
        let server_cfg = Arc::new(russh::server::Config {
            keys: vec![russh::keys::key::KeyPair::generate_ed25519()],
            auth_rejection_time: Duration::from_millis(0),
            auth_rejection_time_initial: Some(Duration::from_millis(0)),
            ..Default::default()
        });
        tokio::spawn(async move {
            if let Ok((sock, _)) = listener.accept().await {
                let handler = FloodServer {
                    received_data: srv_data,
                    received_resizes: srv_resizes,
                    data_notify: srv_data_notify,
                    resize_notify: srv_resize_notify,
                    stop_flood: srv_stop,
                };
                if let Ok(running) = russh::server::run_stream(server_cfg, sock, handler).await {
                    let _ = running.await;
                }
            }
        });

        let dir = std::env::temp_dir().join(format!("nb-real-flood-{}", uuid::Uuid::new_v4()));
        let store = Arc::new(crate::config::Store::load_plain(dir.clone()));
        let ssh = Arc::new(SshService::new(store, Default::default()));
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap()
            .handle()
            .clone();
        let host = json!({
            "id": "real-flood",
            "name": "real-flood",
            "host": "127.0.0.1",
            "port": port,
            "username": "test",
            "password": "***",
            "authType": "password"
        });
        ssh.connect(app, host, "term-flood".into()).await.unwrap();

        // 在服务端持续输出洪泛下发送多条有序输入 + Ctrl+C + 连续 resize
        let mut expected = Vec::new();
        for i in 0..30u32 {
            let s = format!("line-{i:02}\n");
            expected.extend_from_slice(s.as_bytes());
            ssh.write("term-flood", &s).await.unwrap();
        }
        expected.push(0x03);
        ssh.write("term-flood", "\x03").await.unwrap();

        for i in 0..50u32 {
            ssh.resize("term-flood", 80 + i, 24 + (i % 15))
                .await
                .unwrap();
        }
        ssh.resize("term-flood", 160, 48).await.unwrap();

        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if received_data.lock().unwrap().len() >= expected.len() {
                    break;
                }
                data_notify.notified().await;
            }
        })
        .await
        .expect("real russh session must deliver all inputs under flood");

        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if received_resizes.lock().unwrap().last().copied() == Some((160, 48)) {
                    break;
                }
                resize_notify.notified().await;
            }
        })
        .await
        .expect("real russh session must converge to latest resize under flood");

        assert_eq!(*received_data.lock().unwrap(), expected);
        assert_eq!(
            received_resizes.lock().unwrap().last().copied(),
            Some((160, 48))
        );

        stop_flood.store(true, Ordering::Release);
        ssh.disconnect("term-flood").await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// F-001 回归：10 MiB 连续洪泛输出经 10ms / 128 KiB 合帧，跨进程 emit 次数 <= 120 次、
    /// 无字节丢失，且洪泛期间 Ctrl+C 输入延迟保持低位。
    #[tokio::test]
    async fn shell_pump_coalesces_10mb_flood_and_keeps_ctrl_c_responsive() {
        struct TenMbFloodChannel {
            remaining_chunks: usize,
            chunk: russh::CryptoVec,
            sent_inputs: Arc<std::sync::Mutex<Vec<Vec<u8>>>>,
            input_notify: Arc<tokio::sync::Notify>,
        }

        impl super::super::connect::ShellPumpChannel for TenMbFloodChannel {
            async fn wait_msg(&mut self) -> Option<russh::ChannelMsg> {
                if self.remaining_chunks == 0 {
                    return Some(russh::ChannelMsg::Close);
                }
                self.remaining_chunks -= 1;
                Some(russh::ChannelMsg::Data {
                    data: self.chunk.clone(),
                })
            }

            async fn send_data(&mut self, data: &[u8]) -> Result<(), String> {
                self.sent_inputs.lock().unwrap().push(data.to_vec());
                self.input_notify.notify_one();
                Ok(())
            }

            async fn send_window_change(&mut self, _cols: u32, _rows: u32) -> Result<(), String> {
                Ok(())
            }
        }

        struct CoalesceCountingSink {
            emit_count: Arc<std::sync::atomic::AtomicUsize>,
            total_bytes: Arc<std::sync::atomic::AtomicUsize>,
            exits: Arc<std::sync::Mutex<Vec<serde_json::Value>>>,
        }

        impl super::super::connect::ShellPumpSink for CoalesceCountingSink {
            fn on_data(&mut self, text: &str) {
                self.emit_count.fetch_add(1, Ordering::Relaxed);
                self.total_bytes.fetch_add(text.len(), Ordering::Relaxed);
            }
            fn on_exit(&mut self, status: serde_json::Value) {
                self.exits.lock().unwrap().push(status);
            }
            fn on_write_error(&mut self, _error: &str) {}
        }

        let dir = std::env::temp_dir().join(format!("nb-coalesce-{}", uuid::Uuid::new_v4()));
        let ssh = Arc::new(SshService::new(
            Arc::new(crate::config::Store::load_plain(dir.clone())),
            Default::default(),
        ));
        let (writer_tx, writer_rx) =
            bounded_write_channel(MAX_PENDING_WRITE_BYTES, WRITE_CHUNK_BYTES);
        let (resize_tx, resize_rx) = coalesced_resize_channel();
        let session = synthetic_terminal_session(&ssh, "coalesce-host", writer_tx, resize_tx).await;
        ssh.sessions
            .lock()
            .await
            .insert("coalesce-sid".into(), session.clone());

        let emit_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let total_bytes = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let sent_inputs = Arc::new(std::sync::Mutex::new(Vec::new()));
        let input_notify = Arc::new(tokio::sync::Notify::new());
        let exits = Arc::new(std::sync::Mutex::new(Vec::new()));

        // 10 MiB = 2560 × 4 KiB
        let total_expected = 10 * 1024 * 1024;
        let channel = TenMbFloodChannel {
            remaining_chunks: total_expected / 4096,
            chunk: russh::CryptoVec::from(vec![b'Z'; 4096]),
            sent_inputs: sent_inputs.clone(),
            input_notify: input_notify.clone(),
        };
        let sink = CoalesceCountingSink {
            emit_count: emit_count.clone(),
            total_bytes: total_bytes.clone(),
            exits: exits.clone(),
        };

        let pump = tokio::spawn(super::super::connect::run_shell_pump(
            channel,
            writer_rx,
            resize_rx,
            session.clone(),
            "coalesce-sid".into(),
            sink,
        ));

        let t0 = std::time::Instant::now();
        ssh.write("coalesce-sid", "\x03").await.unwrap();
        tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                if !sent_inputs.lock().unwrap().is_empty() {
                    break;
                }
                input_notify.notified().await;
            }
        })
        .await
        .expect("Ctrl+C must not starve during 10 MiB output flood");
        let ctrl_c_latency = t0.elapsed();
        assert!(
            ctrl_c_latency < Duration::from_millis(200),
            "Ctrl+C 延迟应远低于 200ms, 实际 {:?}",
            ctrl_c_latency
        );

        tokio::time::timeout(Duration::from_secs(5), pump)
            .await
            .expect("pump should finish 10 MiB flood promptly")
            .unwrap();

        assert_eq!(
            total_bytes.load(Ordering::Relaxed),
            total_expected,
            "合帧不得丢失任何字节"
        );
        let emits = emit_count.load(Ordering::Relaxed);
        assert!(
            emits <= 120,
            "10 MiB 连续输出经 128 KiB 合帧后 emit 次数应 <= 120, 实际 {}",
            emits
        );
        assert_eq!(exits.lock().unwrap().len(), 1, "结束时应准确发射退出状态");

        shut_down_session(session).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// F-001 回归（Sol R1 Major #8 + Minor #3）：
    /// 1. 写失败时必须先冲刷合帧窗口内已收到的完整 UTF-8 尾包，再发断开状态（严格 data → status）；
    /// 2. 可控时钟下 10ms 截止时间必刷出尾包；
    /// 3. 128 KiB 块边界切到多字节 UTF-8（中文/emoji）时不产生 U+FFFD 且单次发射绝不超 128 KiB。
    #[tokio::test]
    async fn shell_pump_write_error_flushes_tail_and_respects_128k_utf8_cap() {
        #[derive(Debug, PartialEq, Eq)]
        enum Ev {
            Data(String),
            WriteError(String),
            Exit,
        }

        struct ScriptedChannel {
            rx: tokio::sync::mpsc::UnboundedReceiver<russh::ChannelMsg>,
            fail_write: bool,
        }

        impl super::super::connect::ShellPumpChannel for ScriptedChannel {
            async fn wait_msg(&mut self) -> Option<russh::ChannelMsg> {
                self.rx.recv().await
            }
            async fn send_data(&mut self, _data: &[u8]) -> Result<(), String> {
                if self.fail_write {
                    Err("broken pipe".to_string())
                } else {
                    Ok(())
                }
            }
            async fn send_window_change(&mut self, _cols: u32, _rows: u32) -> Result<(), String> {
                Ok(())
            }
        }

        struct RecordingSink {
            events: Arc<std::sync::Mutex<Vec<Ev>>>,
        }

        impl super::super::connect::ShellPumpSink for RecordingSink {
            fn on_data(&mut self, text: &str) {
                self.events.lock().unwrap().push(Ev::Data(text.to_string()));
            }
            fn on_exit(&mut self, _status: serde_json::Value) {
                self.events.lock().unwrap().push(Ev::Exit);
            }
            fn on_write_error(&mut self, error: &str) {
                self.events
                    .lock()
                    .unwrap()
                    .push(Ev::WriteError(error.to_string()));
            }
        }

        // --- 场景 A：合帧窗口内写失败先发 data 再发 WriteError ---
        let dir = std::env::temp_dir().join(format!("nb-pump-werr-{}", uuid::Uuid::new_v4()));
        let ssh = Arc::new(SshService::new(
            Arc::new(crate::config::Store::load_plain(dir.clone())),
            Default::default(),
        ));
        let (writer_tx, writer_rx) =
            bounded_write_channel(MAX_PENDING_WRITE_BYTES, WRITE_CHUNK_BYTES);
        let (resize_tx, resize_rx) = coalesced_resize_channel();
        let session = synthetic_terminal_session(&ssh, "werr-host", writer_tx, resize_tx).await;
        ssh.sessions
            .lock()
            .await
            .insert("werr-sid".into(), session.clone());

        let (msg_tx, msg_rx) = tokio::sync::mpsc::unbounded_channel();
        let events = Arc::new(std::sync::Mutex::new(Vec::new()));
        let pump = tokio::spawn(super::super::connect::run_shell_pump_with_coalesce(
            ScriptedChannel {
                rx: msg_rx,
                fail_write: true,
            },
            writer_rx,
            resize_rx,
            session.clone(),
            "werr-sid".into(),
            RecordingSink {
                events: events.clone(),
            },
            Duration::from_millis(120),
        ));

        // 首包处于空闲态立即发出；紧接着 5ms 内发第二包留在 120ms 合帧窗口的 pending 中
        msg_tx
            .send(russh::ChannelMsg::Data {
                data: russh::CryptoVec::from(b"first-".to_vec()),
            })
            .unwrap();
        tokio::time::sleep(Duration::from_millis(5)).await;
        msg_tx
            .send(russh::ChannelMsg::Data {
                data: russh::CryptoVec::from("tail-中文".as_bytes().to_vec()),
            })
            .unwrap();
        tokio::time::sleep(Duration::from_millis(5)).await;
        // 确认尾包此时仍在合帧窗口中尚未提前刷出，再触发写失败
        assert_eq!(events.lock().unwrap().len(), 1);
        // 触发写失败：必须先把 "tail-中文" 冲刷出来，再发射 WriteError
        ssh.write("werr-sid", "x").await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), pump)
            .await
            .expect("pump should exit on write error")
            .unwrap();

        let recorded = events.lock().unwrap();
        assert_eq!(
            *recorded,
            vec![
                Ev::Data("first-".to_string()),
                Ev::Data("tail-中文".to_string()),
                Ev::WriteError("broken pipe".to_string()),
            ],
            "写失败退出必须保持 data → status 顺序且不丢失窗口内尾包"
        );
        drop(recorded);
        shut_down_session(session).await;

        // --- 场景 B：20ms 合帧截止刷出尾包 + 128 KiB 多字节 UTF-8 切分不超上限、不乱码 ---
        let (writer_tx2, writer_rx2) =
            bounded_write_channel(MAX_PENDING_WRITE_BYTES, WRITE_CHUNK_BYTES);
        let (resize_tx2, resize_rx2) = coalesced_resize_channel();
        let session2 = synthetic_terminal_session(&ssh, "utf8-host", writer_tx2, resize_tx2).await;
        ssh.sessions
            .lock()
            .await
            .insert("utf8-sid".into(), session2.clone());

        let (msg_tx2, msg_rx2) = tokio::sync::mpsc::unbounded_channel();
        let events2 = Arc::new(std::sync::Mutex::new(Vec::new()));
        let pump2 = tokio::spawn(super::super::connect::run_shell_pump_with_coalesce(
            ScriptedChannel {
                rx: msg_rx2,
                fail_write: false,
            },
            writer_rx2,
            resize_rx2,
            session2.clone(),
            "utf8-sid".into(),
            RecordingSink {
                events: events2.clone(),
            },
            Duration::from_millis(20),
        ));

        // 空闲首包直发，进入连续合帧态
        msg_tx2
            .send(russh::ChannelMsg::Data {
                data: russh::CryptoVec::from(b"!".to_vec()),
            })
            .unwrap();
        tokio::time::sleep(Duration::from_millis(5)).await;

        // 连续喂入约 180 KiB 的 3 字节中文字符（必然跨过 128 KiB 边界），按 60 KiB × 3 分片
        let unit = "汉".repeat(20 * 1024); // 60 KiB
        let expected_body = format!("{unit}{unit}{unit}");
        for part in [unit.as_bytes(), unit.as_bytes(), unit.as_bytes()] {
            msg_tx2
                .send(russh::ChannelMsg::Data {
                    data: russh::CryptoVec::from(part.to_vec()),
                })
                .unwrap();
        }
        // 等待 20ms 合帧截止到期（通道尚未关闭），剩余尾包应由定时截止自动刷出
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        let expected_total = 1 + expected_body.len();
        loop {
            let emitted_bytes: usize = events2
                .lock()
                .unwrap()
                .iter()
                .filter_map(|e| match e {
                    Ev::Data(s) => Some(s.len()),
                    _ => None,
                })
                .sum();
            if emitted_bytes >= expected_total {
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "合帧截止窗口到期后必须在关闭通道前刷出全部尾包，已收到 {emitted_bytes}/{expected_total}"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        msg_tx2.send(russh::ChannelMsg::Close).unwrap();
        tokio::time::timeout(Duration::from_secs(2), pump2)
            .await
            .expect("pump2 should finish")
            .unwrap();

        let rec2 = events2.lock().unwrap();
        let mut combined = String::new();
        for ev in rec2.iter() {
            if let Ev::Data(s) = ev {
                assert!(
                    s.len() <= super::super::connect::PUMP_COALESCE_MAX_BYTES,
                    "单次合帧发射不得超过 128 KiB，实际 {}",
                    s.len()
                );
                assert!(!s.contains('\u{FFFD}'), "UTF-8 边界切分不得出现替换符");
                combined.push_str(s);
            }
        }
        assert_eq!(
            combined,
            format!("!{expected_body}"),
            "多字节输出应完整无损"
        );
        drop(rec2);
        shut_down_session(session2).await;

        // --- 场景 C（Sol R2 Major #3 + Minor #2）：
        // 1) 128 KiB 非法 0xFF 经 U+FFFD 替换扩张后单次发射仍严格 <= 128 KiB（绝不 393 KiB）；
        // 2) 仅含半个 UTF-8 字符时 has_decodable_utf8=false（不挂 10ms 空转定时器），补齐字节后无损输出。
        let mut bad_buf = vec![0xFFu8; super::super::connect::PUMP_COALESCE_MAX_BYTES];
        let mut total_replacements = 0usize;
        while !bad_buf.is_empty() {
            let chunk = super::super::exec::take_utf8_up_to(
                &mut bad_buf,
                super::super::connect::PUMP_COALESCE_MAX_BYTES,
            );
            assert!(
                !chunk.is_empty() && chunk.len() <= super::super::connect::PUMP_COALESCE_MAX_BYTES,
                "非法字节经 U+FFFD 替换后单次返回必须严格 <= 128 KiB，实际 {}",
                chunk.len()
            );
            total_replacements += chunk.chars().filter(|&c| c == '\u{FFFD}').count();
        }
        assert_eq!(
            total_replacements,
            super::super::connect::PUMP_COALESCE_MAX_BYTES,
            "128 KiB 非法字节应无损分片产出对应数量 U+FFFD"
        );

        let han = "汉".as_bytes();
        let mut partial = vec![han[0], han[1]];
        assert!(
            !super::super::exec::has_decodable_utf8(&partial),
            "仅含半个多字节 UTF-8 字符时不得判定为可刷状态，避免 10ms 空转唤醒"
        );
        assert_eq!(super::super::exec::take_utf8_up_to(&mut partial, 1024), "");
        assert_eq!(partial.len(), 2);
        partial.push(han[2]);
        assert!(super::super::exec::has_decodable_utf8(&partial));
        assert_eq!(
            super::super::exec::take_utf8_up_to(&mut partial, 1024),
            "汉"
        );
        assert!(partial.is_empty());

        // --- 场景 D（Sol R3 Major #3）：持续 2 MiB 非法 0xFF 流经完整数据泵，
        // 确认单次发射 <= 128 KiB 且通道未关闭前已实时排干（不积压数百 KiB/MiB 原始字节）。
        let (writer_tx3, writer_rx3) =
            bounded_write_channel(MAX_PENDING_WRITE_BYTES, WRITE_CHUNK_BYTES);
        let (resize_tx3, resize_rx3) = coalesced_resize_channel();
        let session3 =
            synthetic_terminal_session(&ssh, "badstream-host", writer_tx3, resize_tx3).await;
        ssh.sessions
            .lock()
            .await
            .insert("badstream-sid".into(), session3.clone());
        let (msg_tx3, msg_rx3) = tokio::sync::mpsc::unbounded_channel();
        let events3 = Arc::new(std::sync::Mutex::new(Vec::new()));
        let pump3 = tokio::spawn(super::super::connect::run_shell_pump(
            ScriptedChannel {
                rx: msg_rx3,
                fail_write: false,
            },
            writer_rx3,
            resize_rx3,
            session3.clone(),
            "badstream-sid".into(),
            RecordingSink {
                events: events3.clone(),
            },
        ));
        let bad_total = 2 * 1024 * 1024;
        let bad_chunk = russh::CryptoVec::from(vec![0xFFu8; 4096]);
        for _ in 0..(bad_total / 4096) {
            msg_tx3
                .send(russh::ChannelMsg::Data {
                    data: bad_chunk.clone(),
                })
                .unwrap();
        }
        // 在关闭通道前等待实时排干（若每轮只消耗 42.7 KiB/64 KiB，关闭前会积压 ~680 KiB 远低于 2 MiB）
        let drain_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        let expected_decoded_bytes = bad_total * 3;
        loop {
            let emitted_bytes: usize = events3
                .lock()
                .unwrap()
                .iter()
                .filter_map(|e| match e {
                    Ev::Data(s) => Some(s.len()),
                    _ => None,
                })
                .sum();
            if emitted_bytes >= expected_decoded_bytes {
                break;
            }
            assert!(
                tokio::time::Instant::now() < drain_deadline,
                "持续非法字节流必须在关闭前实时排干，仅发出 {emitted_bytes}/{expected_decoded_bytes} 字节"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        msg_tx3.send(russh::ChannelMsg::Close).unwrap();
        tokio::time::timeout(Duration::from_secs(2), pump3)
            .await
            .expect("pump3 should finish")
            .unwrap();
        for ev in events3.lock().unwrap().iter() {
            if let Ev::Data(s) = ev {
                assert!(
                    s.len() <= super::super::connect::PUMP_COALESCE_MAX_BYTES,
                    "非法流每次发射不得超过 128 KiB，实际 {}",
                    s.len()
                );
            }
        }
        shut_down_session(session3).await;

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn sleep_while_alive_wakes_immediately_on_mark_dead_and_pending_cancels_lifecycle_token()
    {
        let dir = std::env::temp_dir().join(format!("nb-f006-wake-{}", uuid::Uuid::new_v4()));
        let ssh = SshService::new(
            Arc::new(crate::config::Store::load_plain(dir.clone())),
            Default::default(),
        );
        let session = forward_session(&ssh, "f006-dead", Default::default()).await;

        let sleeper = {
            let s = session.clone();
            tokio::spawn(
                async move { SshService::sleep_while_alive(&s, Duration::from_secs(60)).await },
            )
        };
        tokio::task::yield_now().await;

        let started = std::time::Instant::now();
        session.mark_dead();
        let alive = tokio::time::timeout(Duration::from_millis(200), sleeper)
            .await
            .expect("sleep_while_alive must wake immediately on mark_dead")
            .unwrap();
        assert!(!alive, "会话判死后 sleep_while_alive 必须返回 false");
        assert!(
            started.elapsed() < Duration::from_millis(50),
            "mark_dead 唤醒探活休眠耗时过长（疑似残留 250ms 切片轮询）: {:?}",
            started.elapsed()
        );

        // PendingConnection::cancel 必须零轮询唤醒绑定的 CancelToken
        let lifecycle = Arc::new(crate::state::CancelToken::new());
        let pending = PendingConnection::new(None, Some(lifecycle.clone()));
        let lc_waiter = {
            let tok = lifecycle.clone();
            tokio::spawn(async move { tok.cancelled().await })
        };
        tokio::task::yield_now().await;
        let t0 = std::time::Instant::now();
        pending.cancel();
        tokio::time::timeout(Duration::from_millis(200), lc_waiter)
            .await
            .expect("PendingConnection::cancel must wake CancelToken")
            .unwrap();
        assert!(t0.elapsed() < Duration::from_millis(35));

        // 先 mark_dead() 后首次 wait_dead() / sleep_while_alive()：send_replace(true) 持久化事件不丢唤醒
        let dead_first = forward_session(&ssh, "f006-dead-first", Default::default()).await;
        dead_first.mark_dead();
        assert!(
            *dead_first.dead_tx.subscribe().borrow(),
            "0 订阅者时 mark_dead() 必须通过 send_replace(true) 持久化 watch 值"
        );
        let alive_after = tokio::time::timeout(
            Duration::from_millis(50),
            SshService::sleep_while_alive(&dead_first, Duration::from_secs(60)),
        )
        .await
        .expect("pre-dead session must exit sleep_while_alive immediately");
        assert!(!alive_after);

        // 并发压力：mark_dead() 与多等待者首次订阅并发不得丢唤醒
        for i in 0..64 {
            let s = forward_session(&ssh, &format!("f006-race-{i}"), Default::default()).await;
            let s1 = s.clone();
            let s2 = s.clone();
            let s3 = s.clone();
            let w1 = tokio::spawn(async move {
                SshService::sleep_while_alive(&s1, Duration::from_secs(60)).await
            });
            let w2 = tokio::spawn(async move {
                SshService::sleep_while_alive(&s2, Duration::from_secs(60)).await
            });
            let killer = tokio::spawn(async move { s3.mark_dead() });
            let (r1, r2) = tokio::time::timeout(Duration::from_millis(500), async {
                killer.await.unwrap();
                (w1.await.unwrap(), w2.await.unwrap())
            })
            .await
            .expect("concurrent mark_dead + wait_dead must never lose wakeup");
            assert!(!r1 && !r2);
        }

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn parse_ssh_port_rejects_malformed_values_instead_of_defaulting_to_22() {
        assert_eq!(
            crate::ssh::connect::parse_ssh_port(&json!(null), "SSH 端口").unwrap(),
            22
        );
        assert_eq!(
            crate::ssh::connect::parse_ssh_port_or(&json!(null), 5900, "目标端口").unwrap(),
            5900
        );
        assert_eq!(
            crate::ssh::connect::parse_ssh_port(&json!(2222), "SSH 端口").unwrap(),
            2222
        );
        for bad in [
            json!(22.5),
            json!("22"),
            json!("abc"),
            json!(true),
            json!(0),
            json!(-1),
            json!(65536),
        ] {
            assert!(
                crate::ssh::connect::parse_ssh_port(&bad, "SSH 端口").is_err(),
                "畸形端口 {bad} 必须被拒绝而非静默回落 22"
            );
            assert!(
                crate::ssh::connect::parse_ssh_port_or(&bad, 5900, "目标端口").is_err(),
                "目标流畸形端口 {bad} 必须被拒绝而非静默回落默认端口"
            );
        }
    }

    #[tokio::test]
    async fn open_target_stream_rejects_malformed_intermediate_jump_port_before_dial() {
        let j1_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let j1_port = j1_listener.local_addr().unwrap().port();
        let j1_dialed = Arc::new(AtomicBool::new(false));
        let j1_dialed_c = j1_dialed.clone();
        let j1_srv = tokio::spawn(async move {
            if let Ok((_sock, _)) = j1_listener.accept().await {
                j1_dialed_c.store(true, Ordering::SeqCst);
            }
        });

        let dir = std::env::temp_dir().join(format!("nb-jump-port-{}", uuid::Uuid::new_v4()));
        let store = Arc::new(crate::config::Store::load_plain(dir.clone()));
        let j1 = store
            .save_host(&json!({ "name": "j1", "host": "127.0.0.1", "port": j1_port }))
            .unwrap();
        let j2 = store
            .save_host(&json!({ "name": "j2", "host": "127.0.0.1", "port": 22 }))
            .unwrap();
        let j3 = store
            .save_host(&json!({ "name": "j3", "host": "127.0.0.1", "port": 22 }))
            .unwrap();
        let j1_id = j1["id"].as_str().unwrap().to_string();
        let j2_id = j2["id"].as_str().unwrap().to_string();
        let j3_id = j3["id"].as_str().unwrap().to_string();
        // 三跳链中仅第三跳端口为畸形浮点 22.5：整条链必须在向第一跳拨号前就全部拒绝
        {
            let mut raw: serde_json::Value = serde_json::from_str(
                &std::fs::read_to_string(dir.join("nebulashell-config.json")).unwrap(),
            )
            .unwrap();
            for h in raw["hosts"].as_array_mut().unwrap() {
                if h["id"] == j3_id {
                    h["port"] = json!(22.5);
                }
            }
            std::fs::write(
                dir.join("nebulashell-config.json"),
                serde_json::to_string(&raw).unwrap(),
            )
            .unwrap();
        }
        let store = Arc::new(crate::config::Store::load_plain(dir.clone()));
        let ssh = crate::ssh::SshService::new(store, Default::default());
        let target = json!({
            "host": "10.0.0.9",
            "port": 5900,
            "jumpIds": [j1_id, j2_id, j3_id]
        });
        let err = match ssh.open_target_stream(&target, 5900).await {
            Ok(_) => panic!("三跳链中第三跳畸形端口 22.5 必须在向第一跳拨号前被拒绝"),
            Err(e) => e,
        };
        assert!(err.contains("无效的跳板目标端口"), "实际错误: {err}");
        assert!(
            !j1_dialed.load(Ordering::SeqCst),
            "后跳端口畸形时绝不可先向第一跳发起 TCP 拨号"
        );
        j1_srv.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
