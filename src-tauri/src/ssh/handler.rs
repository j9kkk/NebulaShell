// SSH 协议 handler:TOFU 主机指纹确认、连接错误归一、通道拒绝诊断与远端端口转发回调。
use russh::client::{self, Handle};
use tokio::sync::RwLock as AsyncRwLock;

use super::SshService;
use serde_json::json;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

pub type RemoteTargets = Arc<std::sync::Mutex<HashMap<String, (String, u32, String)>>>;
pub type PendingRemoteForwards = Arc<AtomicUsize>;

/// 远端端口转发启动在途守卫：在发起 `tcpip_forward` 前递增计数，
/// 直至 `remote_targets` 完成登记或启动失败/取消后释放，防止服务端紧随成功应答
/// 送来的首个回连被 `server_channel_open_forwarded_tcpip` 误判为孤儿监听而取消。
pub struct PendingRemoteForwardGuard {
    counter: PendingRemoteForwards,
}

impl Drop for PendingRemoteForwardGuard {
    fn drop(&mut self) {
        self.counter.fetch_sub(1, Ordering::SeqCst);
    }
}

/// 传输层断连原因快照(机器码对齐前端 `DROP_REASON_TEXT` + 不含凭据的诊断详情)。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DisconnectInfo {
    pub reason: &'static str,
    pub detail: String,
}

/// 传输层断连信号:由 `SshHandler::disconnected` 或本端超时重置写入(先写者胜出),
/// 同时立刻唤醒 `watch_internal_transport`,消除 500ms 轮询盲窗。
#[derive(Default)]
pub struct DisconnectSignal {
    fired: AtomicBool,
    info: std::sync::Mutex<Option<DisconnectInfo>>,
    notify: tokio::sync::Notify,
}

impl DisconnectSignal {
    pub fn record(&self, info: DisconnectInfo) {
        let mut slot = self.info.lock().unwrap_or_else(|p| p.into_inner());
        if slot.is_none() {
            *slot = Some(info);
        }
        drop(slot);
        self.fired.store(true, Ordering::Release);
        self.notify.notify_waiters();
    }

    pub fn is_fired(&self) -> bool {
        self.fired.load(Ordering::Acquire)
    }

    pub fn info(&self) -> Option<DisconnectInfo> {
        self.info.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }

    pub async fn wait_or_timeout(&self, timeout: std::time::Duration) {
        let notified = self.notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if self.is_fired() {
            return;
        }
        let _ = tokio::time::timeout(timeout, notified).await;
    }
}

pub(crate) fn disconnect_reason_label(reason: &str) -> &'static str {
    match reason {
        "keepalive" => "心跳超时",
        "timeout" => "连接超时",
        "eof" => "连接被对端关闭",
        "reset" => "连接被重置",
        "by_peer" => "对端主动断开",
        "protocol" => "协议错误",
        "closed" => "连接被关闭",
        _ => "网络中断",
    }
}

pub(super) fn disconnect_status_payload(
    session_id: &str,
    info: Option<DisconnectInfo>,
) -> serde_json::Value {
    match info {
        Some(info) if !info.detail.is_empty() => json!({
            "sessionId": session_id,
            "state": "disconnected",
            "reason": info.reason,
            "error": info.detail,
        }),
        Some(info) => json!({
            "sessionId": session_id,
            "state": "disconnected",
            "reason": info.reason,
        }),
        None => json!({
            "sessionId": session_id,
            "state": "disconnected",
            "reason": "network",
        }),
    }
}

pub(crate) fn post_connect_drop_message(info: Option<DisconnectInfo>) -> String {
    match info {
        Some(info) if !info.detail.is_empty() => format!("连接建立后立即断开：{}", info.detail),
        Some(info) => format!(
            "连接建立后立即断开：{}",
            disconnect_reason_label(info.reason)
        ),
        None => "连接建立后立即断开".into(),
    }
}

pub(crate) fn classify_disconnect_reason(
    reason: &russh::client::DisconnectReason<HandlerError>,
) -> DisconnectInfo {
    match reason {
        russh::client::DisconnectReason::ReceivedDisconnect(info) => {
            let code = match info.reason_code {
                russh::Disconnect::ConnectionLost => "network",
                russh::Disconnect::ProtocolError
                | russh::Disconnect::KeyExchangeFailed
                | russh::Disconnect::MACError
                | russh::Disconnect::CompressionError => "protocol",
                _ => "by_peer",
            };
            let msg = info.message.trim();
            let detail = if msg.is_empty() {
                format!("对端断开({:?})", info.reason_code)
            } else {
                format!("对端断开({:?}): {}", info.reason_code, msg)
            };
            DisconnectInfo {
                reason: code,
                detail,
            }
        }
        russh::client::DisconnectReason::Error(err) => match err {
            HandlerError::russh(
                russh::Error::KeepaliveTimeout | russh::Error::InactivityTimeout,
            ) => DisconnectInfo {
                reason: "keepalive",
                detail: "心跳保活超时（远端无响应）".into(),
            },
            HandlerError::russh(russh::Error::Disconnect) => DisconnectInfo {
                reason: "closed",
                detail: "连接已关闭".into(),
            },
            HandlerError::russh(russh::Error::IO(io_err)) => match io_err.kind() {
                std::io::ErrorKind::UnexpectedEof => DisconnectInfo {
                    reason: "eof",
                    detail: format!("对端关闭了连接（{}）", io_err),
                },
                std::io::ErrorKind::ConnectionReset
                | std::io::ErrorKind::ConnectionAborted
                | std::io::ErrorKind::BrokenPipe => DisconnectInfo {
                    reason: "reset",
                    detail: format!("连接被重置（{}）", io_err),
                },
                std::io::ErrorKind::TimedOut => DisconnectInfo {
                    reason: "timeout",
                    detail: format!("网络超时（{}）", io_err),
                },
                _ => DisconnectInfo {
                    reason: "network",
                    detail: format!("网络异常（{}）", io_err),
                },
            },
            other => DisconnectInfo {
                reason: "network",
                detail: other.to_string(),
            },
        },
    }
}

/// 指纹校验失败时由 `check_server_key` 填入 (主机 host:port, 记录中的指纹, 服务器出示的指纹)。
/// Handler 会被 russh 的 connect 消费掉,失败后无法再访问,故与 remote_targets 同法:
/// 用共享句柄把详情带出来,供连接错误构造"重新信任"提示(跳板链上任一跳失败都能定位到那一跳)。
pub type FpMismatch = Arc<std::sync::Mutex<Option<(String, String, String)>>>;

pub trait AsyncReadWrite:
    tokio::io::AsyncRead + tokio::io::AsyncWrite + Send + Sync + Unpin
{
}
impl<T: tokio::io::AsyncRead + tokio::io::AsyncWrite + Send + Sync + Unpin> AsyncReadWrite for T {}
pub type BoxStream = Box<dyn AsyncReadWrite>;

pub struct SshHandler {
    pub host_id: String,
    pub key: String, // TOFU 键 host:port
    pub password: String,
    pub store: Arc<crate::config::Store>,
    pub remote_targets: RemoteTargets,
    pub pending_remote_forwards: PendingRemoteForwards, // 启动登记在途计数（避免误取消首包回连）
    pub remote_pump: Option<(String, u32)>,             // 回连目的地缓存
    pub fp_mismatch: FpMismatch, // 指纹不匹配时回填,供上层给出可操作的恢复提示
    pub disconnect_signal: Arc<DisconnectSignal>, // 传输断开原因与即时唤醒信号
}

#[derive(Debug)]
#[allow(non_camel_case_types)]
pub enum HandlerError {
    russh(russh::Error),
    Msg(String),
}

impl std::fmt::Display for HandlerError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            HandlerError::russh(e) => write!(f, "{}", e),
            HandlerError::Msg(m) => write!(f, "{}", m),
        }
    }
}
impl std::error::Error for HandlerError {}
impl From<russh::Error> for HandlerError {
    fn from(e: russh::Error) -> Self {
        HandlerError::russh(e)
    }
}

/// 指纹归一:把同一 SHA256 摘要的各种历史存法还原成字节。
/// - 现行 russh `fingerprint()`:`base64-nopad`(43 字符)
/// - 遗留记录:hex(64 字符,Electron 版写入,随配置文件原样迁移而来)
/// - "SHA256:xxx"(OpenSSH 展示格式)顺带兼容
/// 比较前必须归一,否则同一把服务器密钥会因为编码不同被误判为"指纹变更"。
pub(crate) fn fp_digest(s: &str) -> Option<Vec<u8>> {
    use data_encoding::{BASE64_NOPAD, HEXLOWER};
    let t = s.strip_prefix("SHA256:").unwrap_or(s).trim();
    if t.len() == 64 && t.chars().all(|c| c.is_ascii_hexdigit()) {
        return HEXLOWER.decode(t.as_bytes()).ok();
    }
    BASE64_NOPAD
        .decode(t.as_bytes())
        .ok()
        .filter(|b| b.len() == 32)
}

pub(crate) fn fp_matches(stored: &str, current: &str) -> bool {
    match (fp_digest(stored), fp_digest(current)) {
        (Some(a), Some(b)) => a == b,
        // 双方都归一失败(理论不可能:两侧都是程序写入的摘要)时退回字符串比较
        _ => stored == current,
    }
}

/// 连接错误转人话:UnknownKey 只说明"指纹与记录不一致",直接甩 russh 原文
/// ("Unknown server key")用户既不知道原因也不知道怎么恢复。
fn humanize_connect_error(e: HandlerError) -> String {
    match e {
        HandlerError::russh(russh::Error::UnknownKey) => "服务器主机指纹与已保存记录不一致(该服务器可能更换过 SSH 主机密钥)。若非本人操作,请警惕中间人风险".into(),
        HandlerError::russh(e) => e.to_string(),
        HandlerError::Msg(m) => m,
    }
}

/// 指纹变更的错误文案,末尾附可机读标记 `[NB-FP key|stored|current]`。
/// 前端据此把"可一键恢复的指纹变更"与普通连接失败区分开:错误通道全程是纯
/// 字符串(见 commands.rs err_msg),跳板链还会再套一层"跳板 X 失败:"前缀,
/// 所以标记放在句中任意位置都可被检索,前端按标记解析后再剥掉它显示。
/// key/stored/current 分别取自 host:port 与两种指纹编码(base64-nopad 或 hex),
/// 均不含 `]` 与 `|`,不会与分隔符冲突。
pub(crate) fn fp_mismatch_error(key: &str, stored: &str, current: &str) -> String {
    format!(
        "服务器主机指纹与已保存记录不一致(该服务器可能更换过 SSH 主机密钥)。若非本人操作,请警惕中间人风险。[NB-FP {}|{}|{}]",
        key, stored, current
    )
}

/// 连接失败的错误串。指纹变更优先于通用文案:此时 UnknownKey 只是表象,
/// 用户需要的是"哪台、怎么恢复",而这些只存在于 fp_mismatch(Handler 已被消费)。
pub(crate) fn connect_err(host_addr: &str, e: HandlerError, fp_mismatch: &FpMismatch) -> String {
    if let Ok(m) = fp_mismatch.lock() {
        if let Some((key, stored, current)) = m.as_ref() {
            return format!("{}:{}", host_addr, fp_mismatch_error(key, stored, current));
        }
    }
    format!("{}:{}", host_addr, humanize_connect_error(e))
}

#[async_trait::async_trait]
impl client::Handler for SshHandler {
    type Error = HandlerError;

    async fn check_server_key(
        &mut self,
        key: &russh::keys::key::PublicKey,
    ) -> Result<bool, Self::Error> {
        let fp = key.fingerprint(); // russh_keys::key::PublicKey 自带 SHA256 指纹(base64-nopad)
        let known = self.store.known_host_fingerprint(&self.key);
        match known {
            None => match self
                .store
                .record_known_host_if_unchanged(&self.key, None, &fp)
            {
                crate::config::KnownHostRecord::Persisted => Ok(true),
                crate::config::KnownHostRecord::SavedInMemoryOnly(e) => {
                    eprintln!(
                        "[ssh] 保存主机指纹失败（已在本进程中信任，写盘失败，将稍后重试） host={}: {}",
                        self.key, e
                    );
                    Ok(true)
                }
                crate::config::KnownHostRecord::Conflict { current } => {
                    // 并发首连期间已有另一条指纹先入库：仅摘要等价时放行，否则按指纹冲突拒绝
                    if fp_matches(&current, &fp) {
                        Ok(true)
                    } else {
                        if let Ok(mut m) = self.fp_mismatch.lock() {
                            *m = Some((self.key.clone(), current, fp));
                        }
                        Ok(false)
                    }
                }
            },
            Some(stored) => {
                if stored == fp {
                    return Ok(true);
                }
                if !fp_matches(&stored, &fp) {
                    // 记下这一跳的主机与双方指纹:Handler 随后被 russh 消费,
                    // 这是把"是谁、旧指纹、新指纹"带出连接流程的唯一时机。
                    if let Ok(mut m) = self.fp_mismatch.lock() {
                        *m = Some((self.key.clone(), stored.clone(), fp.clone()));
                    }
                    return Ok(false); // 摘要真的不同:服务器换钥,拒绝连接
                }
                // 同一把密钥、仅编码不同(hex 遗留):原子升级为现行格式,绝不覆盖并发写入的新指纹。
                match self.store.record_known_host_if_unchanged(
                    &self.key,
                    Some(stored.as_str()),
                    &fp,
                ) {
                    crate::config::KnownHostRecord::Persisted => Ok(true),
                    crate::config::KnownHostRecord::SavedInMemoryOnly(e) => {
                        eprintln!(
                            "[ssh] 升级主机指纹格式落盘失败（已在本进程中信任，写盘失败，将稍后重试） host={}: {}",
                            self.key, e
                        );
                        Ok(true)
                    }
                    crate::config::KnownHostRecord::Conflict { current } => {
                        if fp_matches(&current, &fp) {
                            Ok(true)
                        } else {
                            if let Ok(mut m) = self.fp_mismatch.lock() {
                                *m = Some((self.key.clone(), current, fp));
                            }
                            Ok(false)
                        }
                    }
                }
            }
        }
    }

    async fn data(
        &mut self,
        _channel: russh::ChannelId,
        _data: &[u8],
        _session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        // shell 数据泵在专用任务里读取,这里不处理
        Ok(())
    }

    // 远程转发:服务端回连的通道 → 泵到本机目标(R 转发的客户端侧)
    async fn server_channel_open_forwarded_tcpip(
        &mut self,
        channel: russh::Channel<client::Msg>,
        connected_address: &str,
        connected_port: u32,
        _originator_address: &str,
        _originator_port: u32,
        session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        let key = format!("{}:{}", connected_address, connected_port);
        // 必须在查 remote_targets 之前读取在途计数（与 forward.rs 的 fetch_add -> insert -> fetch_sub 配对）：
        // 若此处 target 为 None 且 pending_before == 0，由于 insert 严格先于 fetch_sub，
        // 可彻底排除“服务端刚接受 tcpip_forward、客户端尚未写入 remote_targets”的竞态。
        let pending_before = self.pending_remote_forwards.load(Ordering::SeqCst);
        let target = self.remote_targets.lock().unwrap().get(&key).cloned();
        match target {
            Some((dest_host, dest_port, rule_id)) => {
                let stream = channel.into_stream();
                void_rule(&rule_id);
                tokio::spawn(async move {
                    match tokio::net::TcpStream::connect((dest_host.as_str(), dest_port as u16))
                        .await
                    {
                        Ok(sock) => {
                            let _ = sock.set_nodelay(true); // 同 connect_one:转发的交互流量也不该吃 Nagle
                            let (mut ra, mut wa) = tokio::io::split(sock);
                            let (mut rb, mut wb) = tokio::io::split(stream);
                            let t1 = tokio::spawn(async move {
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
                            });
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
                            t1.abort();
                        }
                        Err(_) => {}
                    }
                });
                Ok(())
            }
            None if pending_before > 0 => {
                // 有远端转发正在启动登记途中：绝不误调用 cancel_tcpip_forward 破坏有效监听，
                // 仅通过 session.close 直接非阻塞关闭该过早到达的子通道（避免在回调内 await channel.close 死锁）。
                eprintln!(
                    "[ssh] 远端转发尚在登记途中，仅关闭过早到达的回连通道（不取消监听）: {}",
                    key
                );
                session.close(channel.id());
                Ok(())
            }
            None => {
                // 未注册/已超时的孤立远端转发（例如 port=0 超出宽限期后才绑定成功）：
                // 主动发 cancel-tcpip-forward 回收远端监听并直接非阻塞关闭子通道，不中断主 SSH 会话。
                eprintln!("[ssh] 收到未注册的远端转发回连，主动取消远端监听: {}", key);
                session.cancel_tcpip_forward(None, connected_address, connected_port);
                session.close(channel.id());
                Ok(())
            }
        }
    }

    async fn disconnected(
        &mut self,
        reason: russh::client::DisconnectReason<Self::Error>,
    ) -> Result<(), Self::Error> {
        let info = classify_disconnect_reason(&reason);
        eprintln!(
            "[ssh] disconnected host={} reason={} detail={}",
            self.key, info.reason, info.detail
        );
        self.disconnect_signal.record(info);
        match reason {
            russh::client::DisconnectReason::ReceivedDisconnect(_) => Ok(()),
            russh::client::DisconnectReason::Error(e) => Err(e),
        }
    }
}

fn void_rule(_: &str) {}

/// 关闭一条已开通道的短超时。
///
/// `russh 0.46` 的 `Channel` 没有 `Drop` 实现:直接丢弃**不会**给服务端发
/// `CHANNEL_CLOSE`,远端 sshd 会一直认为这条 session 通道还活着,永久占掉一个
/// `MaxSessions`(默认 10)名额 —— 攒够就再也开不出新通道,业务 exec 全部报
/// `AdministrativelyProhibited`(服务端日志 `error: no more sessions`)。
/// 所以任何失败/超时路径都必须显式 `close()`;而僵死连接上的 `close()` 会一直
/// 等发送队列,故统一套 1s 上限,超时即放弃(连接本身已经不可用了)。
pub(super) const CHANNEL_CLOSE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(1);
/// `PendingChannel::drop` 后台收尾发 `CHANNEL_CLOSE` 的上限:跑在独立任务不阻塞调用方,
/// 避免瞬时发送队列背压(>1s)误杀整条 SSH 传输。
pub(super) const PENDING_CHANNEL_CLOSE_TIMEOUT: std::time::Duration =
    std::time::Duration::from_secs(5);

/// 关闭通道前先发 `CHANNEL_EOF` 的上限。
///
/// 远端回显进程(`cat`)/ 命令进程读到 stdin 结束才会退出,而 EOF 只是往发送
/// 队列塞一条消息,正常毫秒级返回;僵死链路上快速失败即可,把余下时间留给
/// `close` 与等服务端确认关闭。
pub(super) const CHANNEL_EOF_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(250);

/// 打开 session 通道超时的统一错误文本(等 `handle` 锁或等服务端确认阶段)。
pub const OPEN_CHANNEL_TIMEOUT_MSG: &str = "远端打开会话通道超时";

/// `exec_limited_timeout` / `exec_timeout` 超时时的统一错误文本。
pub const EXEC_TIMEOUT_MSG: &str = "远端命令超时";

/// 是否被服务端以「行政原因」拒绝打开通道(SSH_OPEN_ADMINISTRATIVELY_PROHIBITED,
/// 原因码 1)。sshd 在单连接通道数打满 `MaxSessions` 时回的就是这个码
/// (日志 `error: no more sessions`),`ForceCommand` / `PermitOpen` / 堡垒机规则
/// 同样回它。
///
/// 核心分支认类型不看文案;末尾的字符串兜底只用于把已被 `format!` 包过的错误
/// (跳板链、上层 `map_err`)重新归到同一条诊断上。
pub(super) fn is_admin_prohibited(err: &russh::Error) -> bool {
    matches!(
        err,
        russh::Error::ChannelOpenFailure(russh::ChannelOpenFailure::AdministrativelyProhibited)
    ) || err.to_string().contains("AdministrativelyProhibited")
}

/// 通道被拒时的用户可见错误。
///
/// `AdministrativelyProhibited` 极易被读成「没有权限执行命令」,而真实原因通常
/// 是通道配额打满:这里直接给出中文根因与可执行的排查方向。
pub(super) const ADMIN_PROHIBITED_MSG: &str = "远端 sshd 拒绝打开新的会话通道(原因码 AdministrativelyProhibited)。\
常见原因:这条连接上同时打开的通道数已达到 sshd 的 MaxSessions 上限(默认 10,服务端日志 error: no more sessions),\
或服务端策略限制(ForceCommand / PermitOpen / 堡垒机规则)。\
建议断开后重连,或排查服务端 sshd 的 MaxSessions 与相关策略配置。";

/// 打开通道失败时的错误文本:行政拒绝给中文诊断,其余原样透出。
pub(super) fn channel_open_error(err: &russh::Error) -> String {
    if is_admin_prohibited(err) {
        ADMIN_PROHIBITED_MSG.to_string()
    } else {
        err.to_string()
    }
}

/// A remote registration owns the exact transport that accepted it. Session IDs
/// can be reused before asynchronous stop cleanup gets a chance to run.
/// 若未显式调用 `cancel().await` 即被 drop（例如 `oneshot::send` 成功后调用方在消费前被取消），
/// `Drop` 会在当前 tokio runtime 内异步补发 `cancel_tcpip_forward` 兜底回收，杜绝孤立远端监听泄漏。
pub struct RemoteForward {
    handle: Arc<AsyncRwLock<Handle<SshHandler>>>,
    bind_host: String,
    bound_port: u32,
    cancelled: bool,
}
impl RemoteForward {
    pub async fn cancel(mut self) {
        self.cancelled = true;
        Self::send_cancel(self.handle.clone(), self.bind_host.clone(), self.bound_port).await;
    }

    async fn send_cancel(
        handle: Arc<AsyncRwLock<Handle<SshHandler>>>,
        bind_host: String,
        bound_port: u32,
    ) {
        // 读锁即可发 cancel_tcpip_forward(&self);两段都要有界,否则关闭路径会
        // 排在一条卡住的转发请求后面。
        let Ok(handle) = tokio::time::timeout(super::HANDLE_LOCK_WAIT, handle.read()).await else {
            return;
        };
        let _ = tokio::time::timeout(
            super::FORWARD_REQUEST_TIMEOUT,
            handle.cancel_tcpip_forward(&bind_host, bound_port),
        )
        .await;
    }
}
impl Drop for RemoteForward {
    fn drop(&mut self) {
        if self.cancelled {
            return;
        }
        self.cancelled = true;
        if let Ok(rt) = tokio::runtime::Handle::try_current() {
            let handle = self.handle.clone();
            let bind_host = self.bind_host.clone();
            let bound_port = self.bound_port;
            rt.spawn(async move {
                Self::send_cancel(handle, bind_host, bound_port).await;
            });
        }
    }
}

/// 远端转发迟到回收的后台最大宽限期：客户端超时后后台任务最多再等待有界宽限期接收迟到应答；
/// 若对端永不回包，到期立即释放 SSH 句柄写锁，避免永久阻塞同一连接的后续操作。
const LATE_FORWARD_GRACE_MAX: std::time::Duration = std::time::Duration::from_secs(5);
const LATE_FORWARD_GRACE_MIN: std::time::Duration = std::time::Duration::from_millis(500);
/// 固定端口在后台宽限期满后、释放 `&mut Handle` 写锁前原地发起 `cancel_tcpip_forward` 的短超时上限：
/// 既保证取消包在写锁释放前严格排入发送队列（先于任何排队中的同端口重试），又不会因对端无响应而长久占锁。
const FIXED_PORT_GRACE_CANCEL_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(500);

impl SshService {
    pub async fn direct_tcpip(
        &self,
        session_id: &str,
        dest_host: &str,
        dest_port: u32,
        src_ip: &str,
        src_port: u32,
    ) -> Result<BoxStream, String> {
        let session = {
            let sessions = self.sessions.lock().await;
            sessions
                .get(session_id)
                .cloned()
                .ok_or("会话不存在或已断开")?
        };
        let ch = {
            let h = tokio::time::timeout(super::HANDLE_LOCK_WAIT, session.handle.read())
                .await
                .map_err(|_| OPEN_CHANNEL_TIMEOUT_MSG.to_string())?;
            match tokio::time::timeout(
                super::OPEN_CHANNEL_TIMEOUT,
                h.channel_open_direct_tcpip(dest_host, dest_port, src_ip, src_port),
            )
            .await
            {
                Ok(Ok(ch)) => ch,
                Ok(Err(e)) => return Err(e.to_string()),
                Err(_) => {
                    // 迟到确认会留下无主通道:结束本代 transport 兜底回收。
                    drop(h);
                    session.disconnect_transport(OPEN_CHANNEL_TIMEOUT_MSG).await;
                    return Err(OPEN_CHANNEL_TIMEOUT_MSG.into());
                }
            }
        };
        Ok(Box::new(ch.into_stream()) as BoxStream)
    }

    pub async fn remote_forward_listen(
        &self,
        session_id: &str,
        bind_host: &str,
        bind_port: u32,
    ) -> Result<(u32, RemoteForward, PendingRemoteForwardGuard), String> {
        self.remote_forward_listen_with_timeout(
            session_id,
            bind_host,
            bind_port,
            super::FORWARD_REQUEST_TIMEOUT,
        )
        .await
    }

    /// 发起 SSH 远端端口转发监听，支持显式超时预算。
    /// 在同一次 `sessions` 锁内原子取出该会话的 `handle` 与独立 `pending_remote_forwards` 计数器并
    /// 立即创建 RAII 守卫返回给调用方（由调用方持有至 `remote_targets` 登记完成或失败回收后释放），
    /// 确保即使期间同 `session_id` 重连换代，守卫与 `RemoteForward` 也严格绑定到同一个连接实例。
    /// 请求在后台可观察任务中执行：若调用方超时或被取消导致 oneshot 接收端已释放，
    /// 后台任务收到对端迟到的成功应答（含 port=0 动态分配端口）后会立刻调用
    /// `cancel_tcpip_forward` 回收远端监听，杜绝孤立远端端口。
    pub async fn remote_forward_listen_with_timeout(
        &self,
        session_id: &str,
        bind_host: &str,
        bind_port: u32,
        timeout: std::time::Duration,
    ) -> Result<(u32, RemoteForward, PendingRemoteForwardGuard), String> {
        let (handle, pending_guard) = {
            let sessions = self.sessions.lock().await;
            let session = sessions.get(session_id).ok_or("会话不存在或已断开")?;
            let counter = session.pending_remote_forwards.clone();
            counter.fetch_add(1, Ordering::SeqCst);
            (
                session.handle.clone(),
                PendingRemoteForwardGuard { counter },
            )
        };
        let (tx, rx) = tokio::sync::oneshot::channel::<Result<(u32, RemoteForward), String>>();
        let bg_handle = handle.clone();
        let bg_host = bind_host.to_string();
        let bg_wait =
            timeout.saturating_add(timeout.clamp(LATE_FORWARD_GRACE_MIN, LATE_FORWARD_GRACE_MAX));
        tokio::spawn(async move {
            let res: Result<(u32, RemoteForward), String> = async {
                // `russh 0.46` 的 `Handle::tcpip_forward` 硬性要求 `&mut self`（sender 私有），
                // 因此必须持有写锁并施加有界宽限 `bg_wait`，防止对端永不回包无限期占锁；
                // 写锁在离开本块时释放，确保后续 `cancel()` 读锁绝不自死锁。
                let mut h = tokio::time::timeout(super::HANDLE_LOCK_WAIT, bg_handle.write())
                    .await
                    .map_err(|_| "开始远端转发超时".to_string())?;
                let allocated_port =
                    match tokio::time::timeout(bg_wait, h.tcpip_forward(&bg_host, bind_port)).await
                    {
                        Ok(Ok(p)) => p,
                        Ok(Err(e)) => return Err(e.to_string()),
                        Err(_) => {
                            // 宽限期满仍未收到应答且属于固定端口（port > 0）：
                            // 趁仍持有同一个 `&mut Handle` 写锁直接执行短超时 `cancel_tcpip_forward`，
                            // 之后再释放写锁；这样任何排队等待写锁的同端口重试必然排在旧取消之后发出，
                            // 绝不会被旧请求的延迟清理误杀。
                            if bind_port > 0 {
                                let _ = tokio::time::timeout(
                                    FIXED_PORT_GRACE_CANCEL_TIMEOUT,
                                    h.cancel_tcpip_forward(&bg_host, bind_port),
                                )
                                .await;
                            }
                            return Err("开始远端转发超时".to_string());
                        }
                    };
                // SSH replies include an allocated port only for a port-0 request;
                // russh returns 0 on successful fixed-port registrations.
                let bound_port = if bind_port == 0 {
                    allocated_port
                } else {
                    bind_port
                };
                Ok((
                    bound_port,
                    RemoteForward {
                        handle: bg_handle.clone(),
                        bind_host: bg_host.clone(),
                        bound_port,
                        cancelled: false,
                    },
                ))
            }
            .await;
            // 若调用方已提前 drop rx（超时/取消），显式立即回收；若 tx.send 成功但 rx 随后在消费前被 drop，
            // RemoteForward::drop 也会在 tokio runtime 内自动补发 cancel_tcpip_forward 兜底回收。
            if let Err(Ok((_, late_forward))) = tx.send(res) {
                late_forward.cancel().await;
            }
        });
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(Ok((bound_port, remote_forward)))) => {
                Ok((bound_port, remote_forward, pending_guard))
            }
            Ok(Ok(Err(e))) => Err(e),
            Ok(Err(_)) => Err("开始远端转发任务异常终止".to_string()),
            Err(_) => Err("开始远端转发超时".to_string()),
        }
    }
}
