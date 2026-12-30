// SSH 连接建立:认证、跳板链(JumpHost)、直连隧道与终端 shell 输出泵。
use futures::FutureExt;
use russh::client::{self, Handle};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use crate::events::emit_evt;
use crate::state::{record_session_connected, record_session_event, record_session_log};

use super::exec::{has_decodable_utf8, shut_down_channel, take_utf8_up_to};
use super::handler::{
    channel_open_error, connect_err, BoxStream, DisconnectSignal, FpMismatch, SshHandler,
};
use super::page::{PageAuth, PAGE_STALE_MSG};
use super::session::{
    bounded_write_channel, coalesced_resize_channel, is_alive, next_epoch, pump_exit_reason,
    reclaim_session, watch_internal_transport, PendingConnection, QueuedWrite, ResizeReceiver,
    Session, SessionKind, WriteReceiver, MAX_PENDING_WRITE_BYTES, WRITE_CHUNK_BYTES,
};
use super::{SetupHandles, SshService, TransportKiller};

/// 数据泵每轮输出预算(条数 + 字节数)，防止持续洪泛独占单轮调度。
pub(super) const PUMP_OUTPUT_MAX_MSGS: usize = 32;
pub(super) const PUMP_OUTPUT_MAX_BYTES: usize = 64 * 1024;
/// 连续输出合帧时间窗（毫秒）：空闲首包立即发射保交互低延迟，连续刷屏按 10ms / 128 KiB
/// 合并后再跨进程 emit_evt，将高频 IPC 序列化频次压缩约 8x~20x。设为 0 可一键回切逐轮直发。
pub(super) const PUMP_COALESCE_MS: u64 = 10;
pub(super) const PUMP_COALESCE_MAX_BYTES: usize = 128 * 1024;
/// 距上次发射超过该阈值视为交互空闲态，下一批输出立即直发不进入合帧等待。
pub(super) const PUMP_IDLE_THRESHOLD: std::time::Duration = std::time::Duration::from_millis(24);
/// 数据泵每轮输入预算(条数 + 字节数)：每轮独立执行，确保持续输出下交互按键与 Ctrl+C 不饥饿。
pub(super) const PUMP_INPUT_MAX_MSGS: usize = 16;
pub(super) const PUMP_INPUT_MAX_BYTES: usize = 32 * 1024;

#[async_trait::async_trait]
pub(super) trait ShellPumpChannel: Send {
    async fn wait_msg(&mut self) -> Option<russh::ChannelMsg>;
    async fn send_data(&mut self, data: &[u8]) -> Result<(), String>;
    async fn send_window_change(&mut self, cols: u32, rows: u32) -> Result<(), String>;
}

#[async_trait::async_trait]
impl ShellPumpChannel for russh::Channel<client::Msg> {
    async fn wait_msg(&mut self) -> Option<russh::ChannelMsg> {
        self.wait().await
    }

    async fn send_data(&mut self, data: &[u8]) -> Result<(), String> {
        self.data(data).await.map_err(|e| e.to_string())
    }

    async fn send_window_change(&mut self, cols: u32, rows: u32) -> Result<(), String> {
        self.window_change(cols, rows, 0, 0)
            .await
            .map_err(|e| e.to_string())
    }
}

pub(super) trait ShellPumpSink: Send {
    fn on_data(&mut self, text: &str);
    fn on_exit(&mut self, status: Value);
    fn on_write_error(&mut self, error: &str);
}

struct TauriPumpSink<R: tauri::Runtime> {
    app: tauri::AppHandle<R>,
    session_id: String,
}

impl<R: tauri::Runtime> ShellPumpSink for TauriPumpSink<R> {
    fn on_data(&mut self, text: &str) {
        record_session_log(&self.app, &self.session_id, text);
        emit_evt(
            &self.app,
            "ssh:data",
            json!({ "sessionId": self.session_id, "data": text }),
        );
    }

    fn on_exit(&mut self, status: Value) {
        record_session_event(
            &self.app,
            &self.session_id,
            &format!("连接已断开：{}", pump_exit_reason(&status)),
        );
        emit_evt(&self.app, "ssh:status", status);
    }

    fn on_write_error(&mut self, error: &str) {
        emit_evt(
            &self.app,
            "ssh:status",
            json!({
                "sessionId": self.session_id,
                "state": "disconnected",
                "reason": "network",
                "error": error
            }),
        );
        record_session_event(&self.app, &self.session_id, "连接已断开：网络中断");
    }
}

enum IdlePumpEvent {
    Resize(Result<Option<(u32, u32)>, ()>),
    Write(Option<QueuedWrite>),
    Channel(Option<russh::ChannelMsg>),
    CoalesceFlush,
}

/// 终端 shell 双向数据泵：每轮独立调度窗口尺寸合并、有界输入预算与有界输出合帧，
/// 即使远端持续满速输出，按键/Ctrl+C/resize 仍在每轮稳定前进。
pub(super) async fn run_shell_pump<C: ShellPumpChannel, S: ShellPumpSink>(
    channel: C,
    writer_rx: WriteReceiver,
    resize_rx: ResizeReceiver,
    pump_session: Arc<Session>,
    pump_sid: String,
    sink: S,
) {
    run_shell_pump_with_coalesce(
        channel,
        writer_rx,
        resize_rx,
        pump_session,
        pump_sid,
        sink,
        std::time::Duration::from_millis(PUMP_COALESCE_MS),
    )
    .await;
}

/// 可配置合帧窗口的双向数据泵实现（`coalesce_window == 0` 时退化为逐轮立即发射，
/// 既作为回滚开关，也供单测验证不同合帧预算）。
pub(super) async fn run_shell_pump_with_coalesce<C: ShellPumpChannel, S: ShellPumpSink>(
    mut channel: C,
    mut writer_rx: WriteReceiver,
    mut resize_rx: ResizeReceiver,
    pump_session: Arc<Session>,
    pump_sid: String,
    mut sink: S,
    coalesce_window: std::time::Duration,
) {
    let mut pending: Vec<u8> = Vec::new(); // 跨消息未拼完的多字节序列 + 时间窗内累积输出
    let mut batch: Vec<u8> = Vec::new(); // 本轮收干的数据
    let mut exit: Option<Value> = None;
    let mut coalesce_deadline: Option<tokio::time::Instant> = None;
    let mut last_emit_at: Option<tokio::time::Instant> = None;

    // 发射完整 UTF-8 前缀；单次绝不超过 PUMP_COALESCE_MAX_BYTES（128 KiB）。
    // `drain_all = true` 用于退出/写失败/定时到期/0ms 回滚，循环排干全部可解码字节；
    // 常规路径发射一个有界块，并在原始 `pending` 仍 >= 128 KiB 时继续按 128 KiB 上限分片排干至 < 128 KiB，
    // 防止持续非法字节流（单字节扩张为 3 字节 U+FFFD）因消耗慢于读取而持续积压。
    let flush_pending = |pending: &mut Vec<u8>,
                         coalesce_deadline: &mut Option<tokio::time::Instant>,
                         last_emit_at: &mut Option<tokio::time::Instant>,
                         pump_session: &Arc<Session>,
                         sink: &mut S,
                         drain_all: bool| {
        *coalesce_deadline = None;
        loop {
            if pending.is_empty() {
                break;
            }
            let text = take_utf8_up_to(pending, PUMP_COALESCE_MAX_BYTES);
            if text.is_empty() {
                break;
            }
            if is_alive(pump_session) {
                sink.on_data(&text);
                *last_emit_at = Some(tokio::time::Instant::now());
            }
            if !drain_all && pending.len() < PUMP_COALESCE_MAX_BYTES {
                break;
            }
        }
    };

    'pump: loop {
        if !is_alive(&pump_session) {
            break 'pump;
        }
        let mut did_control_or_input = false;

        // 1) 每轮优先处理最新合并后的窗口尺寸(O(1) 覆盖槽)，不因持续输出而饥饿。
        match resize_rx.take_pending() {
            Ok(Some((cols, rows))) => {
                let _ = channel.send_window_change(cols, rows).await;
                did_control_or_input = true;
            }
            Ok(None) => {}
            Err(()) => break 'pump,
        }

        // 2) 每轮独立输入预算(条数 + 字节数)：确保交互输入(含 Ctrl+C)按序前进，
        //    单条超大包(<= 32 KiB)也可在 input_msgs == 0 时前进一次，既不饥饿也不独占泵。
        let mut input_msgs = 0usize;
        let mut input_bytes = 0usize;
        while input_msgs < PUMP_INPUT_MAX_MSGS
            && (input_msgs == 0 || input_bytes < PUMP_INPUT_MAX_BYTES)
        {
            match writer_rx.try_recv() {
                Ok(item) => {
                    input_msgs += 1;
                    input_bytes += item.len();
                    did_control_or_input = true;
                    if !pump_session.read_only.load(Ordering::SeqCst) && is_alive(&pump_session) {
                        if let Err(error) = channel.send_data(item.as_slice()).await {
                            // 写失败退出前先冲刷合帧窗口内已收到的完整 UTF-8 尾包，保证 data → status 顺序。
                            flush_pending(
                                &mut pending,
                                &mut coalesce_deadline,
                                &mut last_emit_at,
                                &pump_session,
                                &mut sink,
                                true,
                            );
                            if is_alive(&pump_session) {
                                sink.on_write_error(&error);
                            }
                            break 'pump;
                        }
                    }
                    // `item` 在此处 drop：归还字节许可并扣减 queued_bytes。
                }
                Err(tokio::sync::mpsc::error::TryRecvError::Empty) => break,
                Err(tokio::sync::mpsc::error::TryRecvError::Disconnected) => break 'pump,
            }
        }

        if !is_alive(&pump_session) {
            break 'pump;
        }

        // 3) 有界收干已就绪输出(条数 + 字节数上限)，避免单轮积压抬高输入延迟。
        batch.clear();
        let mut output_msgs = 0usize;
        while output_msgs < PUMP_OUTPUT_MAX_MSGS && batch.len() < PUMP_OUTPUT_MAX_BYTES {
            match channel.wait_msg().now_or_never() {
                Some(Some(russh::ChannelMsg::Data { ref data }))
                | Some(Some(russh::ChannelMsg::ExtendedData { ref data, .. })) => {
                    batch.extend_from_slice(data);
                    output_msgs += 1;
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
                    exit = Some(pump_session.disconnect_status_payload(&pump_sid));
                    break;
                }
                Some(Some(_)) => {
                    output_msgs += 1;
                }
                None => break,
            }
        }

        // 4) 仅当本轮无输入、无尺寸变化、无输出且未退出时才阻塞等待事件；
        //    若合帧窗口内尚有待刷字节，同时监听窗口截止时刻保证尾包在窗口内必刷出。
        let mut blocked_in_idle = false;
        let mut force_flush = false;
        if !did_control_or_input && batch.is_empty() && exit.is_none() {
            blocked_in_idle = true;
            let flush_at = coalesce_deadline;
            let ev = tokio::select! {
                r = resize_rx.changed() => IdlePumpEvent::Resize(r),
                d = writer_rx.recv() => IdlePumpEvent::Write(d),
                m = channel.wait_msg() => IdlePumpEvent::Channel(m),
                _ = async {
                    if let Some(at) = flush_at {
                        tokio::time::sleep_until(at).await;
                    }
                }, if flush_at.is_some() => IdlePumpEvent::CoalesceFlush,
            };
            match ev {
                IdlePumpEvent::Resize(Ok(Some((cols, rows)))) => {
                    let _ = channel.send_window_change(cols, rows).await;
                    continue 'pump;
                }
                IdlePumpEvent::Resize(Ok(None)) => continue 'pump,
                IdlePumpEvent::Resize(Err(())) => break 'pump,
                IdlePumpEvent::Write(Some(item)) => {
                    if !pump_session.read_only.load(Ordering::SeqCst) && is_alive(&pump_session) {
                        if let Err(error) = channel.send_data(item.as_slice()).await {
                            flush_pending(
                                &mut pending,
                                &mut coalesce_deadline,
                                &mut last_emit_at,
                                &pump_session,
                                &mut sink,
                                true,
                            );
                            if is_alive(&pump_session) {
                                sink.on_write_error(&error);
                            }
                            break 'pump;
                        }
                    }
                    continue 'pump;
                }
                IdlePumpEvent::Write(None) => break 'pump,
                IdlePumpEvent::CoalesceFlush => {
                    force_flush = true;
                }
                IdlePumpEvent::Channel(msg) => match msg {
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
                        exit = Some(pump_session.disconnect_status_payload(&pump_sid));
                    }
                    Some(_) => continue 'pump,
                },
            }
        }

        // 5) 输出合帧与发射(仅当仍是该会话的主人,避免旧泵污染新会话):
        //    空闲首包立即直发(零额外打字回显延迟);连续输出按 coalesce_window / 128 KiB 合帧。
        if !batch.is_empty() {
            pending.extend_from_slice(&batch);
        }
        if !pending.is_empty() {
            if !has_decodable_utf8(&pending) {
                // 仅剩尾部不完整 UTF-8 多字节残片：取消定时器，静候远端下一包补齐（绝不 10ms 空转唤醒）。
                coalesce_deadline = None;
            } else {
                let now = tokio::time::Instant::now();
                let idle_first_packet = coalesce_deadline.is_none()
                    && last_emit_at
                        .map(|t| now.saturating_duration_since(t) >= PUMP_IDLE_THRESHOLD)
                        .unwrap_or(true);
                let should_flush = force_flush
                    || exit.is_some()
                    || coalesce_window.is_zero()
                    || idle_first_packet
                    || pending.len() >= PUMP_COALESCE_MAX_BYTES
                    || coalesce_deadline.is_some_and(|at| now >= at);
                if should_flush {
                    let drain_all = force_flush
                        || exit.is_some()
                        || coalesce_window.is_zero()
                        || coalesce_deadline.is_some_and(|at| now >= at);
                    flush_pending(
                        &mut pending,
                        &mut coalesce_deadline,
                        &mut last_emit_at,
                        &pump_session,
                        &mut sink,
                        drain_all,
                    );
                    // 按 128 KiB 切出前缀后仅在仍有可解码字节时补挂下一次合帧截止时间。
                    if has_decodable_utf8(&pending) && !coalesce_window.is_zero() && exit.is_none()
                    {
                        coalesce_deadline = Some(tokio::time::Instant::now() + coalesce_window);
                    }
                } else if coalesce_deadline.is_none() {
                    coalesce_deadline = Some(now + coalesce_window);
                }
            }
        } else if force_flush {
            coalesce_deadline = None;
        }

        // 6) 通道结束:发退出状态后退出泵。日志同步写"连接已断开"标记,
        //    只在仍是该会话主人时写(避免旧泵污染重连后的新日志)。
        if let Some(st) = exit {
            flush_pending(
                &mut pending,
                &mut coalesce_deadline,
                &mut last_emit_at,
                &pump_session,
                &mut sink,
                true,
            );
            if is_alive(&pump_session) {
                sink.on_exit(st);
            }
            break 'pump;
        }

        // 7) 持续洪泛下(未在空闲 select 挂起时)每轮主动让出执行权，
        //    确保同运行时上的 write/resize/disconnect 及时调度。
        if !blocked_in_idle && (did_control_or_input || !batch.is_empty()) {
            tokio::task::yield_now().await;
        }
    }
}

/// 同 SID 替换时,调用方等旧代收口(缓存/登记/优雅断开)的上限。
/// 旧代 TCP 在发布点已经被同步强关,这里只是「等清理跑完」的体面等待 ——
/// 超过上限就由独立任务继续跑,绝不把它变成重连或断开的阻塞点。
const REPLACED_CLEANUP_WAIT: std::time::Duration = std::time::Duration::from_secs(3);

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

    /// 建一条 SSH 连接(认证完成),连同它那条自建 TCP 的强关器一起返回。
    /// 跳板链上每一跳都可能复用上一跳的通道流(此时没有自己的 socket,强关器为 None),
    /// 只有**根**连接自建 TCP —— 关掉它就等于结束整条链。
    pub(super) async fn connect_one(
        &self,
        store: Arc<crate::config::Store>,
        host: &Value,
        sock: Option<BoxStream>,
    ) -> Result<
        (
            Handle<SshHandler>,
            Option<TransportKiller>,
            Arc<DisconnectSignal>,
            super::PendingRemoteForwards,
        ),
        String,
    > {
        let host_addr = host["host"].as_str().unwrap_or("");
        let port = host["port"].as_i64().unwrap_or(22);
        let user = host["username"].as_str().unwrap_or("root");
        let key = format!("{}:{}", host_addr, port);
        // 每一跳各持一个槽:check_server_key 填入后由 connect_err 读出,
        // 这样跳板链上"哪一跳换钥"能定位到具体主机,而不是笼统报最终目标失败。
        let fp_mismatch: FpMismatch = Arc::new(std::sync::Mutex::new(None));
        let disconnect_signal = Arc::new(DisconnectSignal::default());
        // 每个 SSH 会话各自独立的远端转发启动在途计数，避免会话 A 的启动窗口掩盖会话 B 的孤儿监听。
        let pending_remote_forwards = super::PendingRemoteForwards::default();
        let handler = SshHandler {
            host_id: host["id"].as_str().unwrap_or("").to_string(),
            key,
            password: host["password"].as_str().unwrap_or("").to_string(),
            store: store.clone(),
            remote_targets: self.remote_targets.clone(),
            pending_remote_forwards: pending_remote_forwards.clone(),
            remote_pump: None,
            fp_mismatch: fp_mismatch.clone(),
            disconnect_signal: disconnect_signal.clone(),
        };
        let (stream, killer) = match sock {
            Some(stream) => (stream, None),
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
                // 这里复制一份 fd 作为强关器:russh 的 Handle 不暴露底层 socket,
                // 一旦句柄锁被攥住或对端不理会 DISCONNECT,就只有这个副本能保证
                // 「断开后 TCP 归零」。
                let (sock, killer) = TransportKiller::duplicate_of(sock)
                    .map_err(|e| format!("{}:初始化传输强关失败: {}", host_addr, e))?;
                (Box::new(sock) as BoxStream, Some(killer))
            }
        };
        let handle = client::connect_stream(Self::make_config(), stream, handler)
            .await
            .map_err(|e| connect_err(host_addr, e, &fp_mismatch))?;
        let mut guard = SetupHandles::default();
        guard.push(handle, killer, disconnect_signal, pending_remote_forwards);
        Self::auth(guard.last_mut(), user, host).await?;
        let (handle, _, killer, signal, pending_remote) = guard.into_session_parts();
        Ok((handle, killer, signal, pending_remote))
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
            setup.push(jh.0, jh.1, jh.2, jh.3);
            let ch = setup
                .last_mut()
                .channel_open_direct_tcpip(&target_host, target_port, "127.0.0.1", 0)
                .await
                .map_err(|e| format!("跳板 {} 建立直连失败: {}", jhost, e))?;
            prev_sock = Some(Box::new(ch.into_stream()));
        }
        Ok((prev_sock.expect("jump_ids non-empty"), setup))
    }

    pub(super) async fn connect_pending<R: tauri::Runtime>(
        self: &Arc<Self>,
        app: tauri::AppHandle<R>,
        host_full: Value,
        resolved_jumps: Option<Vec<Value>>,
        session_id: String,
        token: Arc<PendingConnection>,
        kind: SessionKind,
        page: Option<&PageAuth>,
        registration: Option<u64>,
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

        if let Some(jumps) = resolved_jumps.as_ref() {
            if jumps.len() != jump_ids.len()
                || jumps
                    .iter()
                    .zip(jump_ids.iter())
                    .any(|(j, jid)| j["id"].as_str() != Some(jid.as_str()))
            {
                return Err("目标主机跳板链快照不一致，已拒绝连接".to_string());
            }
        }

        // 跳板链:逐级 forwardOut 直通流到最终目标
        let mut setup = SetupHandles::default();
        let mut prev_sock: Option<BoxStream> = None;
        let chain_len = jump_ids.len();
        for (i, jid) in jump_ids.iter().enumerate() {
            let jump = match resolved_jumps.as_ref() {
                Some(jumps) => jumps[i].clone(),
                None => self
                    .store
                    .host_full(jid)
                    .map_err(|e| format!("跳板: {}", e))?,
            };
            let jhost = jump["host"].as_str().unwrap_or("").to_string();
            let target = if i + 1 < jump_ids.len() {
                match resolved_jumps.as_ref() {
                    Some(jumps) => jumps[i + 1].clone(),
                    None => self
                        .store
                        .host_full(&jump_ids[i + 1])
                        .map_err(|e| format!("跳板: {}", e))?,
                }
            } else {
                host_full.clone()
            };
            let jh = self
                .connect_one(self.store.clone(), &jump, prev_sock.take())
                .await
                .map_err(|e| format!("跳板 {} 失败: {}", jhost, e))?;
            setup.push(jh.0, jh.1, jh.2, jh.3);
            let ch = setup
                .last_mut()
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

        let (handle, killer, signal, pending_remote) = self
            .connect_one(self.store.clone(), &host_full, prev_sock)
            .await
            .map_err(|e| {
                if chain_len > 0 {
                    format!("经跳板连接 {} 失败: {}", host_addr, e)
                } else {
                    e
                }
            })?;

        setup.push(handle, killer, signal, pending_remote);
        // 终端会话:开 PTY + shell,之后由数据泵接管读写。
        // 内部通道(AiLink/Batch)只在远端跑 exec:申请 PTY 会白开一个登录 shell
        // 进程 + 100x30 的 pty,再挂一条永远没人读的 ssh:data 泵。
        let shell = if kind.is_internal() {
            None
        } else {
            let channel = setup
                .last_mut()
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
        let (writer_tx, writer_rx) =
            bounded_write_channel(MAX_PENDING_WRITE_BYTES, WRITE_CHUNK_BYTES);
        let (resize_tx, resize_rx) = coalesced_resize_channel();

        // 先登记会话再启动数据泵:数据泵靠 session.alive 判断自己是否仍是该
        // 会话的主人,登记与否不影响首批输出(Arc 克隆自持),但保持先登记的
        // 顺序能让"会话不存在"类查询(write/resize)在泵启动前就拿到正确结果。
        //
        // 原子替换:若该 sessionId 已有旧会话(自动重连走的就是这条路径),
        // 必须先显式断开,否则旧 TCP 连接与 shell 通道会永久泄漏
        // (russh 的 Handle::drop 不做任何关闭动作)。
        // Keep pending locked through publication and connected emit. A disconnect
        // either cancels setup or removes this published generation, never misses it.
        let binding = page.map(PageAuth::binding);
        let pending = self.pending.lock().await;
        let current = pending
            .get(&session_id)
            .map(|p| Arc::ptr_eq(p, &token))
            .unwrap_or(false);
        if !current || token.is_cancelled() {
            return Err("连接已取消".into());
        }
        // 发布屏障:句柄移交、会话入表、connected 通知、探活登记与旧代退休全部落在
        // 与租约换代互斥的同步临界区(持 pending/sessions 两把锁,闭包内零 await):
        // - 租约已换代时闭包不执行,闭包(连同 setup 句柄)随 `with_current` drop →
        //   同步强关 fd + 有界断开,绝不入表、不发 connected、不登记探活;
        // - 换代回调在本闭包释放租约后同步触发,看到的就是已发布的这一代(强关它),
        //   或尚未发布(令牌已被取消,在闭包外直接拒绝)。
        let mut sessions = self.sessions.lock().await;
        let (pub_app, pub_sid) = (app.clone(), session_id.clone());
        let open_channel_timeout = self.open_channel_timeout();
        let publish = move |sessions: &mut std::collections::HashMap<String, Arc<Session>>| {
            let (handle, jump_handles, transport, disconnect_signal, pending_remote_forwards) =
                setup.into_session_parts();
            let session = Arc::new(Session {
                handle: Arc::new(tokio::sync::RwLock::new(handle)),
                writer: writer_tx,
                resize_tx,
                host: host_full,
                kind,
                jump_handles,
                transport,
                disconnect_signal,
                pending_remote_forwards,
                open_channel_timeout,
                alive: AtomicBool::new(true),
                dead_tx: tokio::sync::watch::channel(false).0,
                read_only: AtomicBool::new(false),
                epoch: next_epoch(),
                ping: tokio::sync::Mutex::new(None),
                ping_disabled: AtomicBool::new(false),
                ping_release: tokio::sync::Mutex::new(()),
                generation: token.clone(),
                page: binding,
            });
            let old = sessions.insert(pub_sid.clone(), session.clone());
            if let Some(registration) = registration {
                self.bind_page_session(registration, &session);
            }
            if let Some(old) = old.as_ref() {
                old.mark_dead();
            }
            // 同 SID 替换:旧代必须在**发布的同时**被强关,而不是等清理 future 跑完。
            // 旧实现的清理(`forget_sftp_for` 的 await)一旦被调用方取消(重连/页面
            // 换代/外层 abort),`shut_down_session` 就永远不会被执行 —— 会话表已经
            // 换成新代,旧 TCP 却一直活着。这里同步 shutdown 旧代 fd,再用独立任务
            // 做缓存/协商登记与优雅断开(JoinHandle 被 drop 只是解绑,不取消任务)。
            let retired = old.map(|old| {
                old.kill_transport();
                self.stop_latency_probe_for(&pub_sid, old.epoch);
                crate::ai_tools::hostinfo::clear_session_cache(&pub_sid);
                let svc = Arc::clone(self);
                let sid = pub_sid.clone();
                tokio::spawn(async move { svc.retire_session(sid, old).await })
            });
            emit_evt(
                &pub_app,
                "ssh:status",
                json!({ "sessionId": pub_sid.clone(), "state": "connected", "label": format!("{}@{}", user, host_addr) }),
            );
            // 重连续录:先写标记再启动数据泵,保证标记排在新连接的第一个字节之前
            record_session_connected(&pub_app, &pub_sid, &format!("{}@{}", user, host_addr));
            // AiLink 内部通道建连即开轻量延迟探活(终端走 start_monitor,Batch 不开)。
            // 在发布临界区内登记:页面失效回调要么在它之前取消令牌(不发布),
            // 要么在租约释放后看到这一代(连同探活一起回收)。
            if kind == SessionKind::AiLink {
                self.start_ailink_latency_probe(&pub_app, &pub_sid, &session);
            }
            (session, retired)
        };
        let (session, retired) = match page {
            Some(auth) => {
                let mut published = None;
                let verdict = auth.with_current(|_| {
                    published = Some(publish(&mut sessions));
                });
                match (verdict, published) {
                    (Ok(()), Some(published)) => published,
                    _ => {
                        // 闭包与其中的 setup 句柄已在 with_current 内 drop(同步强关 +
                        // 有界断开);过时连接绝不返回 Ok。
                        drop(sessions);
                        drop(pending);
                        return Err(PAGE_STALE_MSG.to_string());
                    }
                }
            }
            None => publish(&mut sessions),
        };
        drop(sessions);
        drop(pending);
        // 有界等待旧代收口(缓存/协商登记/优雅断开)。放在 pending 锁之外:
        // 卡住的 SFTP 回收不能连带阻塞同 SID 的断开或下一次重连;而等待本身
        // 被取消也不影响清理 —— 它跑在独立任务里。
        if let Some(retired) = retired {
            let _ = tokio::time::timeout(REPLACED_CLEANUP_WAIT, retired).await;
        }

        // 终端会话才有 shell 通道;内部通道到这儿就收工 —— 它没有可泵的通道,
        // 收尾改由 transport 关闭信号监控负责(见 watch_internal_transport)。
        let channel = match shell {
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
            let sink = TauriPumpSink {
                app: pump_app,
                session_id: pump_sid.clone(),
            };
            run_shell_pump(
                channel,
                writer_rx,
                resize_rx,
                pump_session.clone(),
                pump_sid.clone(),
                sink,
            )
            .await;

            // 自回收:远端主动断开时,会话必须从 sessions 移除,
            // 否则连接(含跳板链)与通道会一直留在 map 里。
            // Arc 指针不一致说明本会话已被重连替换,不能动新会话。
            reclaim_session(&pump_svc, &pump_sid, &pump_session).await;
        });
        Ok(chain_len)
    }
}
