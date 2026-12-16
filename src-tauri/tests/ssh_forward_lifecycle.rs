//! `forward.rs` + `ssh.rs` 生命周期集成测试:真实 SSH 协议 mock sshd,
//! 验证本地转发(L)、动态 SOCKS5(D) 的真实建连/转发/停止清理,以及
//! `ssh:disconnect` 之后转发、本地监听端口与会话状态的回收。
//!
//! 所有监听端口走 `127.0.0.1:0` 动态分配,无固定端口冲突。
#![cfg(not(windows))]

use nebulashell_lib::commands::{nebula_invoke_generic, AppState};
use nebulashell_lib::config::Store;
use nebulashell_lib::forward::ForwardService;
use nebulashell_lib::ssh::{RemoteTargets, SshService};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

static TEST_MUTEX: std::sync::Mutex<()> = std::sync::Mutex::new(());

struct MockSshd {
    child: Child,
    port: u16,
    dir: PathBuf,
}

impl Drop for MockSshd {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn start_mock_sshd(tag: &str, password: &str) -> MockSshd {
    let dir = std::env::temp_dir().join(format!(
        "nb-fwd-sshd-{tag}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let port_file = dir.join("port");
    let helper =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../e2e/helpers/sshd-standalone.mjs");
    let child = Command::new("node")
        .arg(&helper)
        .arg(&port_file)
        .arg(password)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("启动 node mock sshd 失败(需要 node)");
    let start = Instant::now();
    loop {
        if let Ok(p) = std::fs::read_to_string(&port_file) {
            if let Ok(port) = p.trim().parse::<u16>() {
                return MockSshd { child, port, dir };
            }
        }
        if start.elapsed() > Duration::from_secs(20) {
            panic!("mock sshd 启动超时");
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn mock_app() -> tauri::AppHandle<tauri::test::MockRuntime> {
    tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .expect("mock app")
        .handle()
        .clone()
}

/// 回环 echo 服务:mock sshd 的 direct-tcpip 会 net.connect 到这里。
async fn spawn_echo() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let (mut r, mut w) = sock.split();
                let _ = tokio::io::copy(&mut r, &mut w).await;
            });
        }
    });
    port
}

struct Harness {
    _mock: MockSshd,
    state: AppState,
    app: tauri::AppHandle<tauri::test::MockRuntime>,
    work: PathBuf,
    host_id: String,
}

impl Drop for Harness {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.work);
    }
}

const SID: &str = "fw-sess";

/// 连上 mock sshd 并装配完整 `AppState`(可直接驱动真实 IPC 分发)。
async fn harness(tag: &str) -> Harness {
    let password = "itest-pass";
    let mock = start_mock_sshd(tag, password);
    let work = std::env::temp_dir().join(format!(
        "nb-fwd-work-{tag}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&work).unwrap();
    let store = Arc::new(Store::load_plain(work.join("store")));
    let remote_targets = RemoteTargets::default();
    let ssh = Arc::new(SshService::new(store.clone(), remote_targets.clone()));
    let rdp = nebulashell_lib::rdp::RdpService::new(store.clone(), ssh.clone());
    let vnc = nebulashell_lib::vnc::VncService::new(store.clone(), ssh.clone());
    let app = mock_app();
    let host = store
        .save_host(&json!({
            "name": format!("fwd-{tag}"), "host": "127.0.0.1", "port": mock.port,
            "username": "root", "authType": "password", "password": password
        }))
        .unwrap();
    let host_id = host["id"].as_str().unwrap().to_string();
    let full = store.host_full(&host_id).unwrap();
    tokio::time::timeout(
        Duration::from_secs(25),
        ssh.connect(app.clone(), full, SID.into()),
    )
    .await
    .expect("连接 mock sshd 超时")
    .expect("连接 mock sshd 失败");
    let state = AppState {
        store: store.clone(),
        ssh: ssh.clone(),
        rdp,
        vnc,
        forwards: ForwardService::new(remote_targets),
        transfers: Arc::new(nebulashell_lib::transfer::TransferManager::new(
            ssh.clone(),
            work.join("ledger"),
        )),
        transfer_aborts: Arc::new(Mutex::new(HashMap::new())),
        force_exit: std::sync::atomic::AtomicBool::new(false),
        monitors: Mutex::new(HashMap::new()),
        logs: Mutex::new(HashMap::new()),
        log_hosts: Mutex::new(HashMap::new()),
        ai_aborts: Arc::new(Mutex::new(HashMap::new())),
        batch_aborts: Arc::new(Mutex::new(HashMap::new())),
        test_results: Arc::new(Mutex::new(HashMap::new())),
        test_mode: true,
        ai_threads: Arc::new(nebulashell_lib::ai_threads::AiThreads::load(
            work.join("threads"),
        )),
        updater: Default::default(),
    };
    Harness {
        _mock: mock,
        state,
        app,
        work,
        host_id,
    }
}

/// 确认监听端口已关闭(连接被拒,而不是挂着超时)。
async fn assert_port_closed(port: u32) {
    let res = tokio::time::timeout(
        Duration::from_secs(2),
        TcpStream::connect(("127.0.0.1", port as u16)),
    )
    .await
    .expect("已停止的转发端口不应悬挂连接");
    assert!(res.is_err(), "转发停止后端口 {port} 仍可建连");
}

async fn echo_roundtrip(stream: &mut TcpStream, size: usize) {
    let payload: Vec<u8> = (0..size).map(|i| (i % 251) as u8).collect();
    let (mut r, mut w) = stream.split();
    let expected = payload.clone();
    let writer = async move {
        w.write_all(&payload).await.unwrap();
        w.shutdown().await.unwrap();
    };
    let reader = async move {
        let mut got = vec![0u8; expected.len()];
        r.read_exact(&mut got).await.unwrap();
        assert_eq!(got, expected, "转发回来的字节必须与发送一致");
    };
    tokio::time::timeout(Duration::from_secs(15), async {
        tokio::join!(writer, reader);
    })
    .await
    .expect("echo 往返超时");
}

#[tokio::test]
async fn local_forward_relays_bytes_and_stops_cleanly() {
    let _guard = TEST_MUTEX.lock().unwrap_or_else(|p| p.into_inner());
    let h = harness("local").await;
    let echo_port = spawn_echo().await;
    let rule = json!({
        "id": "rule-l", "hostId": h.host_id, "type": "L",
        "bindHost": "127.0.0.1", "bindPort": 0,
        "destHost": "127.0.0.1", "destPort": echo_port
    });
    let port = h
        .state
        .forwards
        .start(h.app.clone(), h.state.ssh.clone(), &rule)
        .await
        .expect("启动本地转发");
    assert!(port > 0, "bindPort=0 必须回传系统分配的真实端口");
    assert!(h.state.forwards.is_running("rule-l"));
    let rt = h.state.forwards.runtime_state("rule-l");
    assert_eq!(rt["running"], json!(true), "{rt}");
    assert_eq!(rt["type"], json!("L"));
    assert_eq!(rt["port"], json!(port));
    assert_eq!(rt["bindHost"], json!("127.0.0.1"));
    assert_eq!(rt["sessionId"], json!(SID));

    // 小包与大包(256KB,多次 pump 循环)都必须字节一致地经 SSH direct-tcpip 回环
    for size in [7usize, 256 * 1024] {
        let mut stream = TcpStream::connect(("127.0.0.1", port as u16))
            .await
            .expect("连接本地转发端口");
        echo_roundtrip(&mut stream, size).await;
    }

    // 重复启动同一规则被拒绝
    let dup = h
        .state
        .forwards
        .start(h.app.clone(), h.state.ssh.clone(), &rule)
        .await
        .unwrap_err();
    assert_eq!(dup, "规则已在运行");

    // 停止:状态移除、监听关闭、再次 stop 返回 false
    assert!(h.state.forwards.stop(&h.app, h.state.ssh.clone(), "rule-l"));
    assert!(!h.state.forwards.is_running("rule-l"));
    assert_eq!(
        h.state.forwards.runtime_state("rule-l")["running"],
        json!(false)
    );
    assert_port_closed(port).await;
    assert!(!h.state.forwards.stop(&h.app, h.state.ssh.clone(), "rule-l"));
    assert!(
        h.state.ssh.session_epoch(SID).await.is_some(),
        "停止转发不应断开会话"
    );
}

async fn socks5_connect(proxy_port: u16, dest: SocksDest<'_>) -> (TcpStream, [u8; 10]) {
    let mut s = TcpStream::connect(("127.0.0.1", proxy_port))
        .await
        .expect("连接 SOCKS 端口");
    s.write_all(&[5, 1, 0]).await.unwrap();
    let mut resp = [0u8; 2];
    s.read_exact(&mut resp).await.unwrap();
    assert_eq!(resp, [5, 0], "SOCKS5 无认证协商应成功");
    let mut req = vec![5u8, 1, 0];
    match dest {
        SocksDest::Ipv4(ip, port) => {
            req.push(1);
            req.extend_from_slice(&ip);
            req.extend_from_slice(&port.to_be_bytes());
        }
        SocksDest::Domain(name, port) => {
            req.push(3);
            req.push(name.len() as u8);
            req.extend_from_slice(name.as_bytes());
            req.extend_from_slice(&port.to_be_bytes());
        }
    }
    s.write_all(&req).await.unwrap();
    let mut reply = [0u8; 10];
    s.read_exact(&mut reply)
        .await
        .expect("读取 SOCKS5 CONNECT 应答");
    (s, reply)
}

enum SocksDest<'a> {
    Ipv4([u8; 4], u16),
    Domain(&'a str, u16),
}

#[tokio::test]
async fn dynamic_socks5_forward_connects_ipv4_and_domain_and_stops() {
    let _guard = TEST_MUTEX.lock().unwrap_or_else(|p| p.into_inner());
    let h = harness("socks").await;
    let echo_port = spawn_echo().await;
    let rule = json!({
        "id": "rule-d", "hostId": h.host_id, "type": "D",
        "bindHost": "127.0.0.1", "bindPort": 0
    });
    let port = h
        .state
        .forwards
        .start(h.app.clone(), h.state.ssh.clone(), &rule)
        .await
        .expect("启动动态 SOCKS5 转发");
    assert!(port > 0);
    assert_eq!(h.state.forwards.runtime_state("rule-d")["type"], json!("D"));
    assert_eq!(
        h.state.forwards.runtime_state("rule-d")["port"],
        json!(port)
    );

    // ATYP=1(IPv4)
    let (mut s, reply) =
        socks5_connect(port as u16, SocksDest::Ipv4([127, 0, 0, 1], echo_port)).await;
    assert_eq!(reply[0], 5);
    assert_eq!(reply[1], 0, "SOCKS5 CONNECT 应成功");
    echo_roundtrip(&mut s, 4096).await;

    // ATYP=3(域名编码):由 mock sshd 侧 net.connect 按主机名解析
    // (用可直连的 127.0.0.1 作为主机名字面量,避免容器内 localhost → ::1 的解析差异)
    let (mut s, reply) =
        socks5_connect(port as u16, SocksDest::Domain("127.0.0.1", echo_port)).await;
    assert_eq!(reply[1], 0, "域名目标 SOCKS5 CONNECT 应成功");
    echo_roundtrip(&mut s, 1024).await;

    // 停止清理
    assert!(h.state.forwards.stop(&h.app, h.state.ssh.clone(), "rule-d"));
    assert!(!h.state.forwards.is_running("rule-d"));
    assert_port_closed(port).await;
    let unknown = h
        .state
        .forwards
        .start(
            h.app.clone(),
            h.state.ssh.clone(),
            &json!({ "id": "rule-x", "hostId": h.host_id, "type": "Z", "bindPort": 0 }),
        )
        .await
        .unwrap_err();
    assert_eq!(unknown, "未知转发类型: Z");
}

#[tokio::test]
async fn ssh_disconnect_reclaims_forwards_and_session_state() {
    let _guard = TEST_MUTEX.lock().unwrap_or_else(|p| p.into_inner());
    let h = harness("disconnect").await;
    let echo_port = spawn_echo().await;
    let l_rule = json!({
        "id": "rule-l2", "hostId": h.host_id, "type": "L",
        "bindHost": "127.0.0.1", "bindPort": 0,
        "destHost": "127.0.0.1", "destPort": echo_port
    });
    let d_rule = json!({
        "id": "rule-d2", "hostId": h.host_id, "type": "D",
        "bindHost": "127.0.0.1", "bindPort": 0
    });
    let l_port = h
        .state
        .forwards
        .start(h.app.clone(), h.state.ssh.clone(), &l_rule)
        .await
        .expect("L start");
    let d_port = h
        .state
        .forwards
        .start(h.app.clone(), h.state.ssh.clone(), &d_rule)
        .await
        .expect("D start");
    // 断开前两条转发都真实可用
    let mut s = TcpStream::connect(("127.0.0.1", l_port as u16))
        .await
        .unwrap();
    echo_roundtrip(&mut s, 64).await;
    let (mut s, reply) =
        socks5_connect(d_port as u16, SocksDest::Ipv4([127, 0, 0, 1], echo_port)).await;
    assert_eq!(reply[1], 0);
    echo_roundtrip(&mut s, 64).await;
    assert!(h.state.ssh.session_epoch(SID).await.is_some());
    assert!(h.state.ssh.session_endpoint(SID).await.is_some());

    // 走真实 IPC 分发断开:会话、转发、监听端口一并回收
    let res = nebula_invoke_generic(
        h.app.clone(),
        &h.state,
        "ssh:disconnect".into(),
        json!({ "sessionId": SID }),
    )
    .await
    .expect("ssh:disconnect 信封");
    assert_eq!(res, json!({ "ok": true, "data": null }));

    assert!(!h.state.forwards.is_running("rule-l2"));
    assert!(!h.state.forwards.is_running("rule-d2"));
    let states = h
        .state
        .forwards
        .runtime_states(&["rule-l2".into(), "rule-d2".into()]);
    assert_eq!(states["rule-l2"]["running"], json!(false));
    assert_eq!(states["rule-d2"]["running"], json!(false));
    assert_port_closed(l_port).await;
    assert_port_closed(d_port).await;

    // 会话状态回收:endpoint/epoch 消失、内部会话表清空、重连前无法再开转发
    assert!(h.state.ssh.session_epoch(SID).await.is_none());
    assert!(h.state.ssh.session_endpoint(SID).await.is_none());
    assert!(h.state.ssh.sessions.lock().await.is_empty());
    assert!(h.state.monitors.lock().unwrap().is_empty());
    let err = h
        .state
        .forwards
        .start(h.app.clone(), h.state.ssh.clone(), &l_rule)
        .await
        .unwrap_err();
    assert_eq!(err, "该主机会话未连接,无法建立转发");
    // 幂等:再次断开同会话不报错
    let again: Value = nebula_invoke_generic(
        h.app.clone(),
        &h.state,
        "ssh:disconnect".into(),
        json!({ "sessionId": SID }),
    )
    .await
    .unwrap();
    assert_eq!(again["ok"], json!(true));
}
