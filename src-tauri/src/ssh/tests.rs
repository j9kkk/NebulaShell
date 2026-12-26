// 原 ssh.rs 内联单测(lifecycle_tests):端口转发取消、pending 取消、代次守卫、UTF-8 截断、cwd 提取。

#[cfg(test)]
mod lifecycle_tests {
    use super::super::exec::BoundedOutput;
    use super::super::session::{next_epoch, shut_down_session, PendingConnection, PendingGuard};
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
            host_id: "host".into(),
            key: key.into(),
            password: String::new(),
            store: ssh.store.clone(),
            remote_targets: ssh.remote_targets.clone(),
            pending_remote_forwards: pending_remote_forwards.clone(),
            remote_pump: None,
            fp_mismatch: Default::default(),
            disconnect_signal: Default::default(),
        };
        let mut handle = client::connect_stream(SshService::make_config(), client_stream, handler)
            .await
            .unwrap();
        assert!(handle.authenticate_none("test").await.unwrap());
        server.await.unwrap().unwrap();
        Arc::new(Session {
            handle: Arc::new(tokio::sync::RwLock::new(handle)),
            writer: tokio::sync::mpsc::unbounded_channel().0,
            resize_tx: tokio::sync::mpsc::unbounded_channel().0,
            host: json!({"id": "host"}),
            kind: SessionKind::Terminal,
            jump_handles: Vec::new(),
            transport: None,
            disconnect_signal: Default::default(),
            pending_remote_forwards,
            open_channel_timeout: OPEN_CHANNEL_TIMEOUT,
            alive: AtomicBool::new(true),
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
}
