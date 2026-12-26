// 端口转发:本地(L)/远程(R)/动态 SOCKS5(D)
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use crate::ssh::AsyncReadWrite;

pub struct RunningEntry {
    pub session_id: String,
    pub kind: char,
    pub bind_host: String,
    pub bound_port: u32,
    pub task: tokio::task::JoinHandle<()>,
    pub remote_forward: Option<crate::ssh::RemoteForward>,
}

fn entry_is_running(entry: &RunningEntry) -> bool {
    // Remote forwarding is registered on the SSH channel, not the placeholder task.
    entry.kind == 'R' || !entry.task.is_finished()
}

fn entry_runtime_state(entry: &RunningEntry) -> Value {
    json!({
        "running": entry_is_running(entry), "bindHost": entry.bind_host,
        "port": entry.bound_port, "type": entry.kind.to_string(),
        "sessionId": entry.session_id,
    })
}

pub struct ForwardService {
    pub running: Mutex<HashMap<String, RunningEntry>>,
    pub remote_targets: crate::ssh::RemoteTargets, // "bindHost:port" -> (destHost, destPort, ruleId)
    /// ruleId -> 该规则已 accept/建立的转发连接任务；stop 时同步取消。
    conns: Mutex<HashMap<String, Arc<ConnTracker>>>,
    /// ruleId -> 在途 `start_checked` 的取消标记列表；统一与 `running` 锁线性化：
    /// `stop()` 在持 `running` 锁期间置位全部在途标记，`start_checked()` 登记前也在 `running` 锁内复核，
    /// 杜绝在途绑定与删除交错留下孤立活跃监听。
    starting: Mutex<HashMap<String, Vec<Arc<std::sync::atomic::AtomicBool>>>>,
}

struct StartingGuard<'a> {
    service: &'a ForwardService,
    rule_id: String,
    flag: Arc<std::sync::atomic::AtomicBool>,
}

impl Drop for StartingGuard<'_> {
    fn drop(&mut self) {
        let mut starting = self
            .service
            .starting
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(list) = starting.get_mut(&self.rule_id) {
            list.retain(|f| !Arc::ptr_eq(f, &self.flag));
            if list.is_empty() {
                starting.remove(&self.rule_id);
            }
        }
    }
}

/// 单条转发规则下所有活跃连接的任务句柄表；连接自然结束时自摘除。
/// `closed` 与 `handles` 同锁：`cancel_all` 置位后 `spawn_tracked` 直接拒绝新连接，
/// 且 `insert` 严格先于连接任务内 `ConnGuard::drop` 的 `remove`，杜绝孤儿句柄泄漏。
#[derive(Default)]
struct ConnTracker {
    next: std::sync::atomic::AtomicU64,
    state: Mutex<ConnState>,
}

#[derive(Default)]
struct ConnState {
    closed: bool,
    handles: HashMap<u64, tokio::task::AbortHandle>,
}

struct ConnGuard {
    tracker: Arc<ConnTracker>,
    id: u64,
}

impl Drop for ConnGuard {
    fn drop(&mut self) {
        self.tracker.state.lock().unwrap().handles.remove(&self.id);
    }
}

impl ConnTracker {
    fn spawn_tracked<F>(self: &Arc<Self>, fut: F)
    where
        F: std::future::Future<Output = ()> + Send + 'static,
    {
        let mut state = self.state.lock().unwrap();
        if state.closed {
            return;
        }
        let id = self.next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let tracker = self.clone();
        let handle = tokio::spawn(async move {
            let _guard = ConnGuard {
                tracker: tracker.clone(),
                id,
            };
            fut.await;
        });
        state.handles.insert(id, handle.abort_handle());
    }

    fn cancel_all(&self) {
        let handles: Vec<tokio::task::AbortHandle> = {
            let mut state = self.state.lock().unwrap();
            state.closed = true;
            state.handles.drain().map(|(_, h)| h).collect()
        };
        for h in handles {
            h.abort();
        }
    }

    #[cfg(test)]
    fn active(&self) -> usize {
        self.state.lock().unwrap().handles.len()
    }
}

#[cfg(test)]
mod runtime_state_tests {
    use super::*;

    #[tokio::test]
    async fn runtime_state_reports_allocated_port_and_actual_bind_address() {
        let service = ForwardService::new(Arc::new(Mutex::new(HashMap::new())));
        service.running.lock().unwrap().insert(
            "rule".into(),
            RunningEntry {
                session_id: "session".into(),
                kind: 'L',
                bind_host: "127.0.0.1".into(),
                bound_port: 32145,
                task: tokio::spawn(std::future::pending()),
                remote_forward: None,
            },
        );
        let value = service.runtime_state("rule");
        assert_eq!(value["running"], true);
        assert_eq!(value["port"], 32145);
        assert_eq!(value["bindHost"], "127.0.0.1");
        assert_eq!(service.runtime_states(&["rule".into()])["rule"], value);
        assert_eq!(service.runtime_state("missing")["running"], false);
        service
            .running
            .lock()
            .unwrap()
            .remove("rule")
            .unwrap()
            .task
            .abort();
    }

    #[tokio::test]
    async fn finished_listener_is_stopped_but_remote_registration_is_running() {
        let task = tokio::spawn(async {});
        while !task.is_finished() {
            tokio::task::yield_now().await;
        }
        let mut entry = RunningEntry {
            session_id: "session".into(),
            kind: 'D',
            bind_host: "::1".into(),
            bound_port: 12345,
            task,
            remote_forward: None,
        };
        assert!(!entry_is_running(&entry));
        entry.kind = 'R';
        assert!(entry_is_running(&entry));
    }
}

pub fn emit_state<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    rule_id: &str,
    running: bool,
    port: u32,
) {
    crate::events::emit_evt(
        app,
        "forward:state",
        json!({ "ruleId": rule_id, "running": running, "port": port }),
    );
}

async fn pump<T1: AsyncReadWrite + 'static, T2: AsyncReadWrite + 'static>(a: T1, b: T2) {
    let (mut ra, mut wa) = tokio::io::split(a);
    let (mut rb, mut wb) = tokio::io::split(b);
    let ab = async move {
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            match ra.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if wb.write_all(&buf[..n]).await.is_err() {
                        break;
                    }
                }
            }
        }
        let _ = wb.shutdown().await;
    };
    let ba = async move {
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            match rb.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if wa.write_all(&buf[..n]).await.is_err() {
                        break;
                    }
                }
            }
        }
        let _ = wa.shutdown().await;
    };
    tokio::join!(ab, ba);
}

impl ForwardService {
    pub fn new(remote_targets: crate::ssh::RemoteTargets) -> Self {
        ForwardService {
            running: Mutex::new(HashMap::new()),
            remote_targets,
            conns: Mutex::new(HashMap::new()),
            starting: Mutex::new(HashMap::new()),
        }
    }

    pub fn is_running(&self, rule_id: &str) -> bool {
        self.running
            .lock()
            .unwrap()
            .get(rule_id)
            .map_or(false, entry_is_running)
    }

    pub fn states(&self, ids: &[String]) -> Value {
        let running = self.running.lock().unwrap();
        let mut out = serde_json::Map::new();
        for id in ids {
            out.insert(
                id.clone(),
                json!(running.get(id).map_or(false, entry_is_running)),
            );
        }
        Value::Object(out)
    }

    /// Rich state for commands/UI: configured port 0 is not the listening port.
    pub fn runtime_states(&self, ids: &[String]) -> Value {
        let running = self.running.lock().unwrap();
        let mut out = serde_json::Map::new();
        for id in ids {
            out.insert(
                id.clone(),
                running
                    .get(id)
                    .map_or_else(|| json!({ "running": false }), entry_runtime_state),
            );
        }
        Value::Object(out)
    }

    pub fn runtime_state(&self, id: &str) -> Value {
        self.running
            .lock()
            .unwrap()
            .get(id)
            .map_or_else(|| json!({ "running": false }), entry_runtime_state)
    }

    fn emit_runtime_state<R: tauri::Runtime>(&self, app: &tauri::AppHandle<R>, rule_id: &str) {
        let mut value = self.runtime_state(rule_id);
        value["ruleId"] = json!(rule_id);
        crate::events::emit_evt(app, "forward:state", value);
    }

    pub async fn start<R: tauri::Runtime>(
        &self,
        app: tauri::AppHandle<R>,
        ssh: Arc<crate::ssh::SshService>,
        rule: &Value,
    ) -> Result<u32, String> {
        self.start_checked(app, ssh, rule, || true).await
    }

    /// 启动转发并在正式登记到 `running` 前执行存活复核 `still_valid`：
    /// 若在途期间收到 `stop()`（如 `forwards:delete`）或 `still_valid()` 返回 false，
    /// 立刻关闭刚绑定的本地监听 / 取消远端转发并报错，绝不留下孤立活跃监听。
    pub async fn start_checked<R: tauri::Runtime, F>(
        &self,
        app: tauri::AppHandle<R>,
        ssh: Arc<crate::ssh::SshService>,
        rule: &Value,
        still_valid: F,
    ) -> Result<u32, String>
    where
        F: Fn() -> bool,
    {
        let rule_id = rule["id"].as_str().unwrap_or("").to_string();
        if self.is_running(&rule_id) {
            return Err("规则已在运行".into());
        }
        if !still_valid() {
            return Err("转发规则已删除".into());
        }
        let cancel = Arc::new(std::sync::atomic::AtomicBool::new(false));
        {
            let mut starting = self.starting.lock().unwrap_or_else(|e| e.into_inner());
            starting
                .entry(rule_id.clone())
                .or_default()
                .push(cancel.clone());
        }
        let _starting_guard = StartingGuard {
            service: self,
            rule_id: rule_id.clone(),
            flag: cancel.clone(),
        };

        let kind = rule["type"].as_str().unwrap_or("L").to_string();
        let session_id = match rule["hostId"].as_str() {
            Some(hid) => ssh.find_by_host(hid).await,
            None => None,
        }
        .ok_or("该主机会话未连接,无法建立转发")?;
        if cancel.load(std::sync::atomic::Ordering::Acquire) || !still_valid() {
            return Err("转发规则已删除或已停止".into());
        }
        let bind_host = rule["bindHost"].as_str().unwrap_or("127.0.0.1").to_string();
        let bind_port = rule["bindPort"].as_u64().unwrap_or(0) as u32;

        match kind.as_str() {
            "L" => {
                let dest_host = rule["destHost"].as_str().unwrap_or("").to_string();
                let dest_port = rule["destPort"].as_u64().unwrap_or(0) as u32;
                let listener = TcpListener::bind((bind_host.as_str(), bind_port as u16))
                    .await
                    .map_err(|e| format!("本地监听失败: {}", e))?;
                let bound_addr = listener.local_addr().map_err(|e| e.to_string())?;
                let bound_port = bound_addr.port() as u32;
                let bind_host = bound_addr.ip().to_string();
                let mut running = self.running.lock().unwrap();
                if cancel.load(std::sync::atomic::Ordering::Acquire) || !still_valid() {
                    drop(running);
                    drop(listener);
                    return Err("转发规则已删除或已停止".into());
                }
                if running.get(&rule_id).is_some_and(entry_is_running) {
                    drop(running);
                    drop(listener);
                    return Err("规则已在运行".into());
                }
                let sid = session_id.clone();
                let rid = rule_id.clone();
                let tracker = Arc::new(ConnTracker::default());
                let task_tracker = tracker.clone();
                let task = tokio::spawn(async move {
                    loop {
                        let (sock, _) = match listener.accept().await {
                            Ok(v) => v,
                            Err(_) => break,
                        };
                        let stream = match ssh
                            .direct_tcpip(&sid, &dest_host, dest_port, "127.0.0.1", 0)
                            .await
                        {
                            Ok(s) => s,
                            Err(_) => continue,
                        };
                        task_tracker.spawn_tracked(pump(sock, stream));
                    }
                    let _ = rid;
                });
                self.conns.lock().unwrap().insert(rule_id.clone(), tracker);
                running.insert(
                    rule_id.clone(),
                    RunningEntry {
                        session_id,
                        kind: 'L',
                        bind_host,
                        bound_port,
                        task,
                        remote_forward: None,
                    },
                );
                drop(running);
                self.emit_runtime_state(&app, &rule_id);
                Ok(bound_port)
            }
            "D" => {
                let listener = TcpListener::bind((bind_host.as_str(), bind_port as u16))
                    .await
                    .map_err(|e| format!("SOCKS 监听失败: {}", e))?;
                let bound_addr = listener.local_addr().map_err(|e| e.to_string())?;
                let bound_port = bound_addr.port() as u32;
                let bind_host = bound_addr.ip().to_string();
                let mut running = self.running.lock().unwrap();
                if cancel.load(std::sync::atomic::Ordering::Acquire) || !still_valid() {
                    drop(running);
                    drop(listener);
                    return Err("转发规则已删除或已停止".into());
                }
                if running.get(&rule_id).is_some_and(entry_is_running) {
                    drop(running);
                    drop(listener);
                    return Err("规则已在运行".into());
                }
                let ssh2 = ssh.clone();
                let sid = session_id.clone();
                let rid = rule_id.clone();
                let tracker = Arc::new(ConnTracker::default());
                let task_tracker = tracker.clone();
                let task = tokio::spawn(async move {
                    loop {
                        let (mut sock, _) = match listener.accept().await {
                            Ok(v) => v,
                            Err(_) => break,
                        };
                        let ssh = ssh2.clone();
                        let sid2 = sid.clone();
                        task_tracker.spawn_tracked(async move {
                            // SOCKS5 握手:无认证 + CONNECT
                            let mut head = [0u8; 2];
                            if sock.read_exact(&mut head).await.is_err() {
                                return;
                            }
                            if head[1] < 1 {
                                return;
                            }
                            let mut methods = vec![0u8; head[1] as usize];
                            if sock.read_exact(&mut methods).await.is_err() {
                                return;
                            }
                            if !methods.contains(&0) {
                                let _ = sock.write_all(&[5, 0xff]).await;
                                return;
                            }
                            let _ = sock.write_all(&[5, 0]).await;
                            let mut req = [0u8; 4];
                            if sock.read_exact(&mut req).await.is_err() {
                                return;
                            }
                            let (host, port) = match req[3] {
                                1 => {
                                    let mut ip = [0u8; 4];
                                    if sock.read_exact(&mut ip).await.is_err() {
                                        return;
                                    }
                                    let mut p = [0u8; 2];
                                    if sock.read_exact(&mut p).await.is_err() {
                                        return;
                                    }
                                    (
                                        format!("{}.{}.{}.{}", ip[0], ip[1], ip[2], ip[3]),
                                        u16::from_be_bytes(p),
                                    )
                                }
                                3 => {
                                    let mut l = [0u8; 1];
                                    if sock.read_exact(&mut l).await.is_err() {
                                        return;
                                    }
                                    let mut name = vec![0u8; l[0] as usize];
                                    if sock.read_exact(&mut name).await.is_err() {
                                        return;
                                    }
                                    let mut p = [0u8; 2];
                                    if sock.read_exact(&mut p).await.is_err() {
                                        return;
                                    }
                                    (
                                        String::from_utf8_lossy(&name).to_string(),
                                        u16::from_be_bytes(p),
                                    )
                                }
                                _ => return,
                            };
                            let _ = sock.write_all(&[5, 0, 0, 1, 0, 0, 0, 0, 0, 0]).await;
                            if let Ok(stream) = ssh
                                .direct_tcpip(&sid2, &host, port as u32, "127.0.0.1", 0)
                                .await
                            {
                                pump(sock, stream).await;
                            }
                        });
                    }
                    let _ = rid;
                });
                self.conns.lock().unwrap().insert(rule_id.clone(), tracker);
                running.insert(
                    rule_id.clone(),
                    RunningEntry {
                        session_id,
                        kind: 'D',
                        bind_host,
                        bound_port,
                        task,
                        remote_forward: None,
                    },
                );
                drop(running);
                self.emit_runtime_state(&app, &rule_id);
                Ok(bound_port)
            }
            "R" => {
                let dest_host = rule["destHost"].as_str().unwrap_or("").to_string();
                let dest_port = rule["destPort"].as_u64().unwrap_or(0) as u32;
                // 同一次 sessions 查表内原子绑定 handle 与该会话的在途登记守卫，
                // 守卫一直持有到 remote_targets 写入完成或失败/取消回收后才释放，
                // 避免服务端紧随绑定成功送来首包回连时被误判为孤儿取消，也杜绝同 sid 换代错位。
                let (bound_port, remote_forward, _pending_remote_guard) = ssh
                    .remote_forward_listen(&session_id, &bind_host, bind_port)
                    .await?;
                let reject_reason: Option<(&'static str, crate::ssh::RemoteForward)> = {
                    let mut running = self.running.lock().unwrap();
                    if cancel.load(std::sync::atomic::Ordering::Acquire) || !still_valid() {
                        Some(("转发规则已删除或已停止", remote_forward))
                    } else if running.get(&rule_id).is_some_and(entry_is_running) {
                        Some(("规则已在运行", remote_forward))
                    } else {
                        self.remote_targets.lock().unwrap().insert(
                            format!("{}:{}", bind_host, bound_port),
                            (dest_host.clone(), dest_port, rule_id.clone()),
                        );
                        running.insert(
                            rule_id.clone(),
                            RunningEntry {
                                session_id,
                                kind: 'R',
                                bind_host,
                                bound_port,
                                task: tokio::spawn(async {}),
                                remote_forward: Some(remote_forward),
                            },
                        );
                        None
                    }
                };
                if let Some((reason, rf)) = reject_reason {
                    rf.cancel().await;
                    return Err(reason.into());
                }
                drop(_pending_remote_guard);
                self.emit_runtime_state(&app, &rule_id);
                Ok(bound_port)
            }
            other => Err(format!("未知转发类型: {}", other)),
        }
    }

    pub fn stop<R: tauri::Runtime>(
        &self,
        app: &tauri::AppHandle<R>,
        _ssh: Arc<crate::ssh::SshService>,
        rule_id: &str,
    ) -> bool {
        let entry = {
            let mut running = self.running.lock().unwrap();
            // 与 start_checked() 的登记临界区共用 running 锁线性化：
            // 置位全部在途启动的取消标记，确保即使此时尚未入 running，绑定完成后也会立刻回收。
            if let Some(list) = self
                .starting
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(rule_id)
            {
                for flag in list {
                    flag.store(true, std::sync::atomic::Ordering::Release);
                }
            }
            running.remove(rule_id)
        };
        let conns = self.conns.lock().unwrap().remove(rule_id);
        match entry {
            Some(e) => {
                // 先停监听循环，再置 closed 并取消既有连接：abort 后循环若仍抢到
                // spawn_tracked，也会落入本次 cancel_all 的 drain 被一并终止。
                e.task.abort();
                if let Some(conns) = conns {
                    conns.cancel_all();
                }
                if e.kind == 'R' {
                    self.remote_targets
                        .lock()
                        .unwrap()
                        .remove(&format!("{}:{}", e.bind_host, e.bound_port));
                    if let Some(remote_forward) = e.remote_forward {
                        tokio::spawn(remote_forward.cancel());
                    }
                }
                emit_state(app, rule_id, false, e.bound_port);
                true
            }
            None => {
                if let Some(conns) = conns {
                    conns.cancel_all();
                }
                false
            }
        }
    }

    pub fn stop_by_session<R: tauri::Runtime>(
        &self,
        app: &tauri::AppHandle<R>,
        ssh: Arc<crate::ssh::SshService>,
        session_id: &str,
    ) {
        let ids: Vec<String> = self
            .running
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, e)| e.session_id == session_id)
            .map(|(k, _)| k.clone())
            .collect();
        for id in ids {
            self.stop(app, ssh.clone(), &id);
        }
    }
}

#[cfg(test)]
mod connection_cleanup_tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    fn mock_app() -> tauri::AppHandle<tauri::test::MockRuntime> {
        tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap()
            .handle()
            .clone()
    }

    async fn install_tracked_rule(
        service: &ForwardService,
        rule_id: &str,
        session_id: &str,
    ) -> (TcpStream, Arc<ConnTracker>) {
        // 模拟远端目标：回显服务
        let echo = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let echo_addr = echo.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                let Ok((mut s, _)) = echo.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = [0u8; 1024];
                    loop {
                        match s.read(&mut buf).await {
                            Ok(0) | Err(_) => break,
                            Ok(n) => {
                                if s.write_all(&buf[..n]).await.is_err() {
                                    break;
                                }
                            }
                        }
                    }
                });
            }
        });
        // 模拟本地监听器已 accept 的一条连接，经 pump 与远端目标相连
        let fwd = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let fwd_addr = fwd.local_addr().unwrap();
        let client = TcpStream::connect(fwd_addr).await.unwrap();
        let (sock, _) = fwd.accept().await.unwrap();
        let remote = TcpStream::connect(echo_addr).await.unwrap();
        let tracker = Arc::new(ConnTracker::default());
        tracker.spawn_tracked(pump(sock, remote));
        service
            .conns
            .lock()
            .unwrap()
            .insert(rule_id.into(), tracker.clone());
        service.running.lock().unwrap().insert(
            rule_id.into(),
            RunningEntry {
                session_id: session_id.into(),
                kind: 'L',
                bind_host: "127.0.0.1".into(),
                bound_port: fwd_addr.port() as u32,
                task: tokio::spawn(std::future::pending()),
                remote_forward: None,
            },
        );
        (client, tracker)
    }

    fn dummy_ssh() -> (Arc<crate::ssh::SshService>, std::path::PathBuf) {
        let dir =
            std::env::temp_dir().join(format!("nebula-forward-cleanup-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = Arc::new(crate::config::Store::load_plain(dir.clone()));
        (
            Arc::new(crate::ssh::SshService::new(store, Default::default())),
            dir,
        )
    }

    async fn assert_relay_then_closed(
        client: TcpStream,
        tracker: &Arc<ConnTracker>,
        trigger: impl FnOnce(),
    ) {
        let (mut r, mut w) = client.into_split();
        w.write_all(b"ping").await.unwrap();
        let mut buf = [0u8; 4];
        tokio::time::timeout(std::time::Duration::from_secs(2), r.read_exact(&mut buf))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(&buf, b"ping");
        assert_eq!(tracker.active(), 1);
        trigger();
        assert_eq!(tracker.active(), 0);
        let _ = w.write_all(b"x").await;
        let mut rest = [0u8; 8];
        let closed =
            tokio::time::timeout(std::time::Duration::from_secs(2), r.read(&mut rest)).await;
        match closed {
            Ok(Ok(0)) | Ok(Err(_)) => {}
            other => panic!("停止后既有连接必须断开释放, got {:?}", other),
        }
    }

    #[tokio::test]
    async fn stop_cancels_existing_forward_connections() {
        let service = ForwardService::new(Arc::new(Mutex::new(HashMap::new())));
        let app = mock_app();
        let (ssh, dir) = dummy_ssh();
        let (client, tracker) = install_tracked_rule(&service, "rule-l", "sess-l").await;
        assert_relay_then_closed(client, &tracker, || {
            assert!(service.stop(&app, ssh.clone(), "rule-l"));
        })
        .await;
        assert!(!service.running.lock().unwrap().contains_key("rule-l"));
        assert!(!service.conns.lock().unwrap().contains_key("rule-l"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn stop_by_session_cancels_existing_forward_connections() {
        let service = ForwardService::new(Arc::new(Mutex::new(HashMap::new())));
        let app = mock_app();
        let (ssh, dir) = dummy_ssh();
        let (client, tracker) = install_tracked_rule(&service, "rule-d", "sess-d").await;
        assert_relay_then_closed(client, &tracker, || {
            service.stop_by_session(&app, ssh.clone(), "sess-d");
        })
        .await;
        assert!(!service.running.lock().unwrap().contains_key("rule-d"));
        assert!(!service.conns.lock().unwrap().contains_key("rule-d"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn cancel_all_rejects_new_connections() {
        let tracker = Arc::new(ConnTracker::default());
        tracker.spawn_tracked(std::future::pending::<()>());
        assert_eq!(tracker.active(), 1);
        tracker.cancel_all();
        assert_eq!(tracker.active(), 0);

        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        tracker.spawn_tracked(async move {
            let _ = tx.send(());
        });
        tokio::task::yield_now().await;
        assert!(rx.await.is_err(), "closed tracker 必须拒绝并丢弃新连接任务");
        assert_eq!(tracker.active(), 0);
        assert!(tracker.state.lock().unwrap().closed);
    }

    #[tokio::test]
    async fn finished_connection_is_removed_automatically() {
        let tracker = Arc::new(ConnTracker::default());
        for _ in 0..64 {
            tracker.spawn_tracked(async {});
        }
        let drained = tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while tracker.active() != 0 {
                tokio::task::yield_now().await;
            }
        })
        .await;
        assert!(
            drained.is_ok(),
            "连接自然结束后必须自动摘除句柄，残留={}",
            tracker.active()
        );
    }
}
