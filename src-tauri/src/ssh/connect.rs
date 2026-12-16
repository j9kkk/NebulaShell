// SSH 连接建立:认证、跳板链(JumpHost)、直连隧道与终端 shell 输出泵。
use futures::FutureExt;
use russh::client::{self, Handle};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use crate::events::emit_evt;
use crate::state::{record_session_connected, record_session_event, record_session_log};

use super::exec::{shut_down_channel, take_utf8};
use super::handler::{channel_open_error, connect_err, BoxStream, FpMismatch, SshHandler};
use super::session::{
    is_alive, next_epoch, pump_exit_reason, reclaim_session, shut_down_session,
    watch_internal_transport, PendingConnection, PendingGuard, Session, SessionKind,
};
use super::{SetupHandles, SshService};

impl SshService {
    pub(super) fn make_config() -> Arc<client::Config> {
        let mut config = client::Config::default();
        config.keepalive_interval = Some(std::time::Duration::from_secs(8));
        config.keepalive_max = 6;
        // 通道接收窗口:默认 2MB/通道。终端与 SFTP 的稳态吞吐远低于此,
        // 而窗口大小按"连接数 × 通道数"占用内存(分屏/批量/转发/SFTP 叠加)。
        // 512KB 足以维持高吞吐(受 maximum_packet_size=32KB 限制,吞吐主要取决于往返),
        // 同时把每条通道的接收缓冲从 2MB 降到 512KB。
        config.window_size = 512 * 1024;
        Arc::new(config)
    }

    async fn auth(handle: &mut Handle<SshHandler>, user: &str, host: &Value) -> Result<(), String> {
        let auth_type = host["authType"].as_str().unwrap_or("password");
        let password = host["password"].as_str().unwrap_or("");
        if auth_type == "key" {
            let pem = host["privateKey"].as_str().unwrap_or("");
            if pem.is_empty() {
                return Err("未配置私钥,请编辑主机补全".into());
            }
            let pem = if !pem.contains('\n') && pem.contains("\\n") {
                pem.replace("\\n", "\n")
            } else {
                pem.to_string()
            };
            let passphrase = host["passphrase"].as_str().filter(|s| !s.is_empty());
            let key = russh::keys::decode_secret_key(&pem, passphrase)
                .map_err(|e| format!("私钥解析失败: {}", e))?;
            let ok = handle
                .authenticate_publickey(user, Arc::new(key))
                .await
                .map_err(|e| e.to_string())?;
            if !ok {
                return Err("私钥认证失败".into());
            }
            Ok(())
        } else {
            if password.is_empty() {
                return Err("未配置密码,请编辑主机补全".into());
            }
            let ok = handle
                .authenticate_password(user, password)
                .await
                .map_err(|e| e.to_string())?;
            if !ok {
                // 退化到键盘交互(与 Electron 版 keyboard-interactive 自动应答一致)
                use russh::client::KeyboardInteractiveAuthResponse as Kir;
                let mut r = handle
                    .authenticate_keyboard_interactive_start(user, None)
                    .await
                    .map_err(|e| e.to_string())?;
                loop {
                    match r {
                        Kir::InfoRequest { .. } => {
                            r = handle
                                .authenticate_keyboard_interactive_respond(vec![
                                    password.to_string()
                                ])
                                .await
                                .map_err(|e| e.to_string())?;
                        }
                        Kir::Success => break,
                        Kir::Failure => {
                            return Err("All configured authentication methods failed".into())
                        }
                    }
                }
            }
            Ok(())
        }
    }

    pub(super) async fn connect_one(
        &self,
        store: Arc<crate::config::Store>,
        host: &Value,
        sock: Option<BoxStream>,
    ) -> Result<Handle<SshHandler>, String> {
        let host_addr = host["host"].as_str().unwrap_or("");
        let port = host["port"].as_i64().unwrap_or(22);
        let user = host["username"].as_str().unwrap_or("root");
        let key = format!("{}:{}", host_addr, port);
        // 每一跳各持一个槽:check_server_key 填入后由 connect_err 读出,
        // 这样跳板链上"哪一跳换钥"能定位到具体主机,而不是笼统报最终目标失败。
        let fp_mismatch: FpMismatch = Arc::new(std::sync::Mutex::new(None));
        let handler = SshHandler {
            host_id: host["id"].as_str().unwrap_or("").to_string(),
            key,
            password: host["password"].as_str().unwrap_or("").to_string(),
            store: store.clone(),
            remote_targets: self.remote_targets.clone(),
            remote_pump: None,
            fp_mismatch: fp_mismatch.clone(),
        };
        let handle = match sock {
            Some(stream) => client::connect_stream(Self::make_config(), stream, handler)
                .await
                .map_err(|e| connect_err(host_addr, e, &fp_mismatch))?,
            None => {
                let addr = format!("{}:{}", host_addr, port);
                // 不用 client::connect:russh 不代设 socket 选项,默认 Nagle 会把
                // 快速打字的小包扣到上一个包 ACK(≈1 个 RTT)之后才发出,高延迟
                // 国际链路上回显明显成坨。OpenSSH/MobaXterm 均在认证后关 Nagle,
                // 这里自建 socket 补齐(TCP_NODELAY 在已连接的 TCP 上不会失败,尽力而为)。
                let sock = tokio::net::TcpStream::connect(&addr)
                    .await
                    .map_err(|e| format!("{}:连接失败: {}", host_addr, e))?;
                let _ = sock.set_nodelay(true);
                client::connect_stream(Self::make_config(), sock, handler)
                    .await
                    .map_err(|e| connect_err(host_addr, e, &fp_mismatch))?
            }
        };
        let mut guard = SetupHandles(vec![handle]);
        Self::auth(&mut guard.0[0], user, host).await?;
        Ok(guard.0.pop().unwrap())
    }

    /// 打开到 `host_full` 的底层字节流（支持无跳板 TCP 直连，或多跳 SSH `direct_tcpip` 隧道）。
    ///
    /// 返回 `(stream, setup_handles)`：
    /// - `stream`：直连 `TcpStream`（已设置 `TCP_NODELAY`）或最后一跳跳板机的 `direct_tcpip` 通道流；
    /// - `setup_handles`：沿途已建立的跳板机 SSH 会话句柄守卫（Drop 时自动断开全部跳板，调用方在会话存活期应保留它）。
    pub async fn open_target_stream(
        &self,
        host_full: &Value,
        default_port: u16,
    ) -> Result<(BoxStream, SetupHandles), String> {
        let host_addr = host_full["host"].as_str().unwrap_or("").trim();
        if host_addr.is_empty() {
            return Err("未配置目标主机地址".into());
        }
        let port = host_full["port"]
            .as_i64()
            .filter(|&p| (1..=65535).contains(&p))
            .map(|p| p as u16)
            .unwrap_or(default_port);
        let jump_ids: Vec<String> = host_full["jumpIds"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default();

        let mut setup = SetupHandles::default();
        if jump_ids.is_empty() {
            let addr = format!("{}:{}", host_addr, port);
            let sock = tokio::net::TcpStream::connect(&addr)
                .await
                .map_err(|e| format!("{}:连接失败: {}", host_addr, e))?;
            let _ = sock.set_nodelay(true);
            return Ok((Box::new(sock), setup));
        }

        let mut prev_sock: Option<BoxStream> = None;
        for (i, jid) in jump_ids.iter().enumerate() {
            let jump = self
                .store
                .host_full(jid)
                .map_err(|e| format!("跳板: {}", e))?;
            let jhost = jump["host"].as_str().unwrap_or("").to_string();
            let (target_host, target_port) = if i + 1 < jump_ids.len() {
                let next = self
                    .store
                    .host_full(&jump_ids[i + 1])
                    .map_err(|e| format!("跳板: {}", e))?;
                (
                    next["host"].as_str().unwrap_or("").to_string(),
                    next["port"].as_i64().unwrap_or(22) as u32,
                )
            } else {
                (host_addr.to_string(), port as u32)
            };
            let jh = self
                .connect_one(self.store.clone(), &jump, prev_sock.take())
                .await
                .map_err(|e| format!("跳板 {} 失败: {}", jhost, e))?;
            setup.0.push(jh);
            let ch = setup
                .0
                .last()
                .unwrap()
                .channel_open_direct_tcpip(&target_host, target_port, "127.0.0.1", 0)
                .await
                .map_err(|e| format!("跳板 {} 建立直连失败: {}", jhost, e))?;
            prev_sock = Some(Box::new(ch.into_stream()));
        }
        Ok((prev_sock.expect("jump_ids non-empty"), setup))
    }

    /// 连接(支持跳板链 host.jumpIds):返回 (sessionId, 跳板连接数)
    pub async fn connect<R: tauri::Runtime>(
        self: &Arc<Self>,
        app: tauri::AppHandle<R>,
        host_full: Value,
        session_id: String,
    ) -> Result<usize, String> {
        // 类型在建连之前定死:后续所有分流(PTY/shell、断连监控、转发)都以它为准。
        let kind = SessionKind::from_session_id(&session_id);
        let token = Arc::new(PendingConnection::default());
        {
            let mut pending = self.pending.lock().await;
            if let Some(previous) = pending.insert(session_id.clone(), token.clone()) {
                previous.cancel();
            }
        }
        let mut pending_guard = PendingGuard {
            service: Arc::downgrade(self),
            session_id: session_id.clone(),
            token: token.clone(),
            completed: false,
        };
        let result = tokio::select! {
            biased;
            _ = token.cancellation() => Err("连接已取消".to_string()),
            result = self.connect_pending(app, host_full, session_id.clone(), token.clone(), kind) => result,
        };
        let mut pending = self.pending.lock().await;
        if pending
            .get(&session_id)
            .map(|current| Arc::ptr_eq(current, &token))
            .unwrap_or(false)
        {
            pending.remove(&session_id);
        }
        pending_guard.completed = true;
        result
    }

    async fn connect_pending<R: tauri::Runtime>(
        self: &Arc<Self>,
        app: tauri::AppHandle<R>,
        host_full: Value,
        session_id: String,
        token: Arc<PendingConnection>,
        kind: SessionKind,
    ) -> Result<usize, String> {
        let host_addr = host_full["host"].as_str().unwrap_or("").to_string();
        let user = host_full["username"].as_str().unwrap_or("root").to_string();
        let jump_ids: Vec<String> = host_full["jumpIds"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default();

        // 跳板链:逐级 forwardOut 直通流到最终目标
        let mut setup = SetupHandles::default();
        let mut prev_sock: Option<BoxStream> = None;
        let chain_len = jump_ids.len();
        for (i, jid) in jump_ids.iter().enumerate() {
            let jump = self
                .store
                .host_full(jid)
                .map_err(|e| format!("跳板: {}", e))?;
            let jhost = jump["host"].as_str().unwrap_or("").to_string();
            let target = if i + 1 < jump_ids.len() {
                self.store
                    .host_full(&jump_ids[i + 1])
                    .map_err(|e| format!("跳板: {}", e))?
            } else {
                host_full.clone()
            };
            let jh = self
                .connect_one(self.store.clone(), &jump, prev_sock.take())
                .await
                .map_err(|e| format!("跳板 {} 失败: {}", jhost, e))?;
            setup.0.push(jh);
            let ch = setup
                .0
                .last()
                .unwrap()
                .channel_open_direct_tcpip(
                    target["host"].as_str().unwrap_or(""),
                    target["port"].as_i64().unwrap_or(22) as u32,
                    "127.0.0.1",
                    0,
                )
                .await
                .map_err(|e| format!("跳板 {} 建立直连失败: {}", jhost, e))?;
            let stream: BoxStream = Box::new(ch.into_stream());
            prev_sock = Some(stream);
        }

        let handle = self
            .connect_one(self.store.clone(), &host_full, prev_sock)
            .await
            .map_err(|e| {
                if chain_len > 0 {
                    format!("经跳板连接 {} 失败: {}", host_addr, e)
                } else {
                    e
                }
            })?;

        setup.0.push(handle);
        // 终端会话:开 PTY + shell,之后由数据泵接管读写。
        // 内部通道(AiLink/Batch)只在远端跑 exec:申请 PTY 会白开一个登录 shell
        // 进程 + 100x30 的 pty,再挂一条永远没人读的 ssh:data 泵。
        let shell = if kind.is_internal() {
            None
        } else {
            let channel = setup
                .0
                .last()
                .unwrap()
                .channel_open_session()
                .await
                .map_err(|e| channel_open_error(&e))?;
            // 开通道成功之后每一步失败都要显式关掉:裸 drop 会在服务端留下一个
            // 永远收不到 CHANNEL_CLOSE 的 session 通道(MaxSessions 名额泄漏)。
            if let Err(e) = channel
                .request_pty(true, "xterm-256color", 100, 30, 0, 0, &[])
                .await
            {
                shut_down_channel(&channel).await;
                return Err(format!("申请 PTY 失败: {}", e));
            }
            // 真彩色:COLORTERM=truecolor 配合 xterm-256color,远端程序才知道能按 24bit 上色
            // (否则多数 CLI 只敢用 256 色)。服务端没开 AcceptEnv 时这条请求会被拒绝,
            // 属于正常情况:失败直接忽略,会话仍按 256 色建立,不因此中断连接。
            let _ = channel.set_env(false, "COLORTERM", "truecolor").await;
            if let Err(e) = channel.request_shell(true).await {
                shut_down_channel(&channel).await;
                return Err(format!("申请 shell 失败: {}", e));
            }
            Some(channel)
        };
        let (writer_tx, mut writer_rx) = tokio::sync::mpsc::unbounded_channel::<Vec<u8>>();
        let (resize_tx, mut resize_rx) = tokio::sync::mpsc::unbounded_channel::<(u32, u32)>();

        // 先登记会话再启动数据泵:数据泵靠 session.alive 判断自己是否仍是该
        // 会话的主人,登记与否不影响首批输出(Arc 克隆自持),但保持先登记的
        // 顺序能让"会话不存在"类查询(write/resize)在泵启动前就拿到正确结果。
        //
        // 原子替换:若该 sessionId 已有旧会话(自动重连走的就是这条路径),
        // 必须先显式断开,否则旧 TCP 连接与 shell 通道会永久泄漏
        // (russh 的 Handle::drop 不做任何关闭动作)。
        // Keep pending locked through publication and connected emit. A disconnect
        // either cancels setup or removes this published generation, never misses it.
        let pending = self.pending.lock().await;
        let current = pending
            .get(&session_id)
            .map(|p| Arc::ptr_eq(p, &token))
            .unwrap_or(false);
        if !current || token.cancelled.load(Ordering::SeqCst) {
            return Err("连接已取消".into());
        }
        self.forget_sftp(&session_id).await;
        let handle = setup.0.pop().unwrap();
        let session = Arc::new(Session {
            handle: Arc::new(tokio::sync::Mutex::new(handle)),
            writer: writer_tx,
            resize_tx,
            host: host_full,
            kind,
            jump_handles: std::mem::take(&mut setup.0),
            alive: AtomicBool::new(true),
            read_only: AtomicBool::new(false),
            epoch: next_epoch(),
            ping: tokio::sync::Mutex::new(None),
            ping_disabled: AtomicBool::new(false),
            ping_release: tokio::sync::Mutex::new(()),
            generation: token.clone(),
        });
        let replaced = {
            let mut sessions = self.sessions.lock().await;
            let old = sessions.insert(session_id.clone(), session.clone());
            if let Some(old) = old.as_ref() {
                old.alive.store(false, Ordering::Relaxed);
            }
            old
        };
        emit_evt(
            &app,
            "ssh:status",
            json!({ "sessionId": session_id.clone(), "state": "connected", "label": format!("{}@{}", user, host_addr) }),
        );
        // 重连续录:先写标记再启动数据泵,保证标记排在新连接的第一个字节之前
        record_session_connected(&app, &session_id, &format!("{}@{}", user, host_addr));
        // AiLink 内部通道建连即开轻量延迟探活(终端走 start_monitor 的指标采样,
        // Batch 是一次性通道,两者都不在这里启动)。
        //
        // 必须在 `drop(pending)` 之前登记:并发的 disconnect 要么取消这次建连
        // (此时 start 根本不会跑),要么等这把锁、在我们的登记之后把这一代连同
        // 探活一起清掉;放到锁外就会出现「disconnect 已扫完、探活才登记」的泄漏。
        if kind == SessionKind::AiLink {
            self.start_ailink_latency_probe(&app, &session_id, &session);
        }
        drop(pending);
        if let Some(old) = replaced {
            crate::ai_tools::hostinfo::clear_session_cache(&session_id);
            tokio::spawn(shut_down_session(old));
        }

        // 终端会话才有 shell 通道;内部通道到这儿就收工 —— 它没有可泵的通道,
        // 收尾改由 transport 关闭信号监控负责(见 watch_internal_transport)。
        let mut channel = match shell {
            Some(channel) => channel,
            None => {
                drop(writer_rx);
                drop(resize_rx);
                watch_internal_transport(self, app.clone(), session.clone(), session_id.clone());
                return Ok(chain_len);
            }
        };

        // 数据泵:channel → ssh:data / ssh:status 事件。
        // session.alive 标识"这一代"连接:同一 sessionId 重连时旧泵可能还在
        // 退出途中,靠它区分自己是否仍是该会话的主人(否则会误删/误报新会话)。
        let pump_app = app.clone();
        let pump_sid = session_id.clone();
        let pump_svc = Arc::clone(self);
        let pump_session = session.clone();
        tokio::spawn(async move {
            let mut pending: Vec<u8> = Vec::new(); // 跨消息未拼完的多字节序列
            let mut batch: Vec<u8> = Vec::new(); // 本轮累积的数据(合帧)
            let mut exit: Option<Value> = None;
            'pump: loop {
                if !is_alive(&pump_session) {
                    break 'pump;
                }
                batch.clear();
                // 1) 先收干"已就绪"的数据消息,合成单个事件(降低 IPC 次数与 GC 压力)。
                //    设上限 64 条,避免持续洪泛把写入/尺寸变化饿死。
                for _ in 0..64 {
                    match channel.wait().now_or_never() {
                        Some(Some(russh::ChannelMsg::Data { ref data }))
                        | Some(Some(russh::ChannelMsg::ExtendedData { ref data, .. })) => {
                            batch.extend_from_slice(data);
                        }
                        Some(Some(russh::ChannelMsg::ExitStatus { exit_status })) => {
                            exit = Some(json!({
                                "sessionId": pump_sid,
                                "state": "exited",
                                "code": exit_status
                            }));
                            break;
                        }
                        Some(Some(russh::ChannelMsg::ExitSignal { .. })) => {
                            exit = Some(
                                json!({ "sessionId": pump_sid, "state": "exited", "reason": "exit-signal" }),
                            );
                            break;
                        }
                        Some(Some(russh::ChannelMsg::Close)) | Some(None) => {
                            exit = Some(
                                json!({ "sessionId": pump_sid, "state": "disconnected", "reason": "network" }),
                            );
                            break;
                        }
                        Some(Some(_)) => {}
                        None => break, // 没有更多就绪数据
                    }
                }

                // 2) 空闲时阻塞等待数据 / 输入 / 尺寸变化
                if batch.is_empty() && exit.is_none() {
                    let msg = tokio::select! {
                        m = channel.wait() => m,
                        r = resize_rx.recv() => {
                            // None = Session 已从会话表移除(发送端随之 drop)。
                            // 此时必须退出,否则 recv() 会持续立即返回 None 形成忙等。
                            match r {
                                Some((cols, rows)) => {
                                    let _ = channel.window_change(cols, rows, 0, 0).await;
                                    continue;
                                }
                                None => break 'pump,
                            }
                        }
                        d = writer_rx.recv() => {
                            match d {
                                Some(bytes) => {
                                    if !pump_session.read_only.load(Ordering::SeqCst) && is_alive(&pump_session) {
                                        if let Err(error) = channel.data(&bytes[..]).await {
                                            if is_alive(&pump_session) {
                                                emit_evt(&pump_app, "ssh:status", json!({ "sessionId": pump_sid, "state": "disconnected", "reason": "network", "error": error.to_string() }));
                                                record_session_event(&pump_app, &pump_sid, "连接已断开：网络中断");
                                            }
                                            break 'pump;
                                        }
                                    }
                                    continue;
                                }
                                None => break 'pump,
                            }
                        }
                    };
                    match msg {
                        Some(russh::ChannelMsg::Data { ref data })
                        | Some(russh::ChannelMsg::ExtendedData { ref data, .. }) => {
                            batch.extend_from_slice(data);
                        }
                        Some(russh::ChannelMsg::ExitStatus { exit_status }) => {
                            exit = Some(json!({
                                "sessionId": pump_sid,
                                "state": "exited",
                                "code": exit_status
                            }));
                        }
                        Some(russh::ChannelMsg::ExitSignal { .. }) => {
                            exit = Some(
                                json!({ "sessionId": pump_sid, "state": "exited", "reason": "exit-signal" }),
                            );
                        }
                        Some(russh::ChannelMsg::Close) | None => {
                            exit = Some(
                                json!({ "sessionId": pump_sid, "state": "disconnected", "reason": "network" }),
                            );
                        }
                        Some(_) => continue,
                    }
                }

                // 3) 发射数据(仅当仍是该会话的主人,避免旧泵污染新会话)
                if !batch.is_empty() {
                    pending.extend_from_slice(&batch);
                    let text = take_utf8(&mut pending);
                    if !text.is_empty() && is_alive(&pump_session) {
                        record_session_log(&pump_app, &pump_sid, &text);
                        emit_evt(
                            &pump_app,
                            "ssh:data",
                            json!({ "sessionId": pump_sid, "data": text }),
                        );
                    }
                }

                // 4) 通道结束:发退出状态后退出泵。日志同步写"连接已断开"标记,
                //    只在仍是该会话主人时写(避免旧泵污染重连后的新日志)。
                if let Some(st) = exit {
                    if is_alive(&pump_session) {
                        record_session_event(
                            &pump_app,
                            &pump_sid,
                            &format!("连接已断开：{}", pump_exit_reason(&st)),
                        );
                        emit_evt(&pump_app, "ssh:status", st);
                    }
                    break 'pump;
                }
            }

            // 5) 自回收:远端主动断开时,会话必须从 sessions 移除,
            //    否则连接(含跳板链)与通道会一直留在 map 里。
            //    Arc 指针不一致说明本会话已被重连替换,不能动新会话。
            reclaim_session(&pump_svc, &pump_sid, &pump_session).await;
        });
        Ok(chain_len)
    }
}
