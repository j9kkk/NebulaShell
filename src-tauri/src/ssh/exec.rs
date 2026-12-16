// SSH exec 通道:BoundedOutput、UTF-8 流式安全截断、exec / ExecChannel 与通道超时收口。
use std::sync::atomic::Ordering;
use std::sync::Arc;

use super::handler::{
    channel_open_error, is_admin_prohibited, CHANNEL_CLOSE_TIMEOUT, EXEC_TIMEOUT_MSG,
    OPEN_CHANNEL_TIMEOUT_MSG,
};
use super::session::Session;
use super::SshService;

/// 从跨消息缓冲中取出可完整解码的 UTF-8 前缀,把结尾不完整的多字节序列留在缓冲里。
///
/// 直接对每条 ChannelMsg 调 `from_utf8_lossy` 会在 SSH 分包切开多字节字符时
/// 产生 U+FFFD(中文/emoji 场景实测可见)。这里按"完整前缀"解码,残留尾部留待下一批。
pub(crate) fn take_utf8(pending: &mut Vec<u8>) -> String {
    if pending.is_empty() {
        return String::new();
    }
    // 从尾部最多回看 4 字节,定位最后一个"字符起始"位置:
    // ASCII 自身完整;多字节起始字节则需判断后继字节是否到齐。
    // 未到齐 -> 该字符整体留给下一批(而不是用 U+FFFD 顶替)。
    let mut split = pending.len();
    for back in 1..=pending.len().min(4) {
        let idx = pending.len() - back;
        let b = pending[idx];
        if b < 0x80 {
            break; // ASCII:边界在其后
        }
        if b >= 0xC0 {
            let need = if b >= 0xF0 {
                4
            } else if b >= 0xE0 {
                3
            } else {
                2
            };
            split = if back >= need { pending.len() } else { idx };
            break;
        }
        // 0x80..=0xBF:后继字节,继续往前找起始字节
    }
    let tail = pending.split_off(split);
    let head = std::mem::replace(pending, tail);
    String::from_utf8(head).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).to_string())
}

pub(super) struct BoundedOutput {
    prefix: Vec<u8>,
    limit: usize,
    original_bytes: usize,
}
impl BoundedOutput {
    pub(super) fn new(limit: usize) -> Self {
        Self {
            prefix: Vec::new(),
            limit,
            original_bytes: 0,
        }
    }
    pub(super) fn push(&mut self, bytes: &[u8]) {
        self.original_bytes = self.original_bytes.saturating_add(bytes.len());
        let take = bytes
            .len()
            .min(self.limit.saturating_sub(self.prefix.len()));
        self.prefix.extend_from_slice(&bytes[..take]);
    }
    pub(super) fn finish(mut self) -> (String, bool, usize) {
        let truncated = self.original_bytes > self.limit;
        let mut text = take_utf8(&mut self.prefix);
        // A truncation boundary may split a character: drop its incomplete tail.
        if !truncated {
            text.push_str(&String::from_utf8_lossy(&self.prefix));
        }
        (text, truncated, self.original_bytes)
    }
}

/// 显式关闭通道(吞掉 dead transport 上的错误)。
pub(super) async fn close_channel_quietly(channel: &russh::Channel<russh::client::Msg>) {
    let _ = tokio::time::timeout(CHANNEL_CLOSE_TIMEOUT, channel.close()).await;
}

/// 半开/异常通道的收尾:eof + close 都带短超时,错误一律吞掉。
pub(super) async fn shut_down_channel(channel: &russh::Channel<russh::client::Msg>) {
    let _ = tokio::time::timeout(CHANNEL_CLOSE_TIMEOUT, channel.eof()).await;
    close_channel_quietly(channel).await;
}

/// 有 deadline 时有界等待(deadline 为 `None` 表示调用方自己负责中止)。
///
/// 超时只表示"这一轮不等了":调用方必须自己把已经拿到的资源(通道)显式收尾,
/// 不能指望 future 被取消时替它发 `CHANNEL_CLOSE`(`russh::Channel` 没有 `Drop`)。
pub(super) async fn bounded<F: std::future::Future>(
    deadline: Option<tokio::time::Instant>,
    fut: F,
) -> Result<F::Output, ()> {
    match deadline {
        Some(d) => tokio::time::timeout_at(d, fut).await.map_err(|_| ()),
        None => Ok(fut.await),
    }
}

/// 打开 session 通道的失败原因:超时(等锁 / 等待服务端确认)或服务端拒绝。
enum OpenChannelError {
    Timeout,
    Failed(russh::Error),
}

impl OpenChannelError {
    /// 转成用户可见文案:超时给统一文案,行政拒绝给中文诊断,其余原样透出。
    fn message(self) -> String {
        match self {
            OpenChannelError::Timeout => OPEN_CHANNEL_TIMEOUT_MSG.to_string(),
            OpenChannelError::Failed(e) => channel_open_error(&e),
        }
    }
}

impl SshService {
    pub async fn exec(&self, session_id: &str, command: &str) -> Result<(i64, String), String> {
        self.exec_limited(session_id, command, usize::MAX)
            .await
            .map(|(code, output, _, _)| (code, output))
    }

    /// 带超时的 exec:超时收口在通道读循环**内部**,超时后显式关闭通道再返回。
    ///
    /// 外层 `tokio::time::timeout(..., ssh.exec(..))` 会在超时时取消整条 future,
    /// 已开的通道随之裸 drop —— 服务端那一侧的 session 通道永远不会收到
    /// `CHANNEL_CLOSE`,等于每条超时命令泄漏一个 `MaxSessions` 名额。短探测命令
    /// (cwd / 主机信息 / 资源监控)必须走这条,不能用外层 timeout 包 `exec`。
    pub async fn exec_timeout(
        &self,
        session_id: &str,
        command: &str,
        timeout: std::time::Duration,
    ) -> Result<(i64, String), String> {
        self.exec_limited_timeout(session_id, command, usize::MAX, timeout)
            .await
            .map(|(code, output, _, _)| (code, output))
    }

    /// Keep at most max_bytes of output while draining the entire channel. Returns
    /// (exit code, UTF-8 prefix, truncated, original byte count), including stderr.
    pub async fn exec_limited(
        &self,
        session_id: &str,
        command: &str,
        max_bytes: usize,
    ) -> Result<(i64, String, bool, usize), String> {
        self.exec_limited_inner(session_id, command, max_bytes, None)
            .await
    }

    /// `exec_limited` 的带超时变体:超时在通道读循环内部收口,超时前显式关通道。
    pub async fn exec_limited_timeout(
        &self,
        session_id: &str,
        command: &str,
        max_bytes: usize,
        timeout: std::time::Duration,
    ) -> Result<(i64, String, bool, usize), String> {
        self.exec_limited_inner(
            session_id,
            command,
            max_bytes,
            Some(tokio::time::Instant::now() + timeout),
        )
        .await
    }

    async fn exec_limited_inner(
        &self,
        session_id: &str,
        command: &str,
        max_bytes: usize,
        deadline: Option<tokio::time::Instant>,
    ) -> Result<(i64, String, bool, usize), String> {
        // exec 的执行期(开通道 + 远端跑完 + 读到 Close)在高 RTT 链路上可达
        // 数秒,旧实现全程持有全局会话锁,期间所有会话的输入/输出一并冻结。
        // 这里只克隆会话指针,通道打开即放锁,读输出期间不占任何锁。
        let session = self.session_arc(session_id).await?;
        let mut channel = Self::open_exec_channel(&session, deadline).await?;
        // `russh 0.46` 的 `Channel::exec` 只是把请求塞进本地无界发送队列(不在这里
        // 等 `CHANNEL_SUCCESS`,确认消息由下面的读循环消费),所以真正会挂住的是
        // 「开通道确认」与「读循环」;这里仍套一层 deadline 兜住发送队列异常阻塞,
        // 与读循环内的 deadline 形成双保险。
        match bounded(deadline, channel.exec(true, command)).await {
            Ok(Ok(())) => {}
            Ok(Err(e)) => {
                // 开通道成功但 exec 请求发不出去:显式关掉,别让它占着配额。
                shut_down_channel(&channel).await;
                return Err(format!("发送命令失败: {}", e));
            }
            Err(()) => {
                // 确认请求超时:通道已经开着,同样必须显式关掉再返回。
                shut_down_channel(&channel).await;
                return Err(EXEC_TIMEOUT_MSG.into());
            }
        }
        let mut output = BoundedOutput::new(max_bytes);
        let mut code: i64 = 0;
        loop {
            let msg = match deadline {
                Some(d) => match tokio::time::timeout_at(d, channel.wait()).await {
                    Ok(msg) => msg,
                    Err(_) => {
                        // 超时:必须显式关通道(裸 drop 会泄漏服务端 session 名额)。
                        shut_down_channel(&channel).await;
                        return Err(EXEC_TIMEOUT_MSG.into());
                    }
                },
                None => channel.wait().await,
            };
            match msg {
                Some(russh::ChannelMsg::Data { ref data })
                | Some(russh::ChannelMsg::ExtendedData { ref data, .. }) => {
                    output.push(data);
                }
                Some(russh::ChannelMsg::ExitStatus { exit_status }) => code = exit_status as i64,
                Some(russh::ChannelMsg::Close) | None => break,
                _ => {}
            }
        }
        let (text, truncated, original_bytes) = output.finish();
        Ok((code, text, truncated, original_bytes))
    }

    /// 取会话指针(热路径只克隆 Arc,不长期占会话表)。
    async fn session_arc(&self, session_id: &str) -> Result<Arc<Session>, String> {
        let sessions = self.sessions.lock().await;
        sessions
            .get(session_id)
            .cloned()
            .ok_or_else(|| "会话不存在或已断开".to_string())
    }

    /// 打开一条 session 通道(只做 open,失败原样返回类型化错误)。
    ///
    /// 等 `handle` 锁与 `channel_open_session()` 都可能无界:另一条探测/业务命令
    /// 正持锁做往返,或远端 sshd 卡在开通道确认阶段。调用方给了 `deadline` 时
    /// 两段都有界,超期返回 `Timeout` —— 否则 `probe_cwd` / `batch_exec` /
    /// 资源监控的超时参数会被这一步吃掉。
    async fn try_open_session_channel(
        session: &Session,
        deadline: Option<tokio::time::Instant>,
    ) -> Result<russh::Channel<russh::client::Msg>, OpenChannelError> {
        let h = bounded(deadline, session.handle.lock())
            .await
            .map_err(|_| OpenChannelError::Timeout)?;
        bounded(deadline, h.channel_open_session())
            .await
            .map_err(|_| OpenChannelError::Timeout)?
            .map_err(OpenChannelError::Failed)
    }

    /// 开一条业务通道,配额打满时先让路再重试一次。
    ///
    /// 服务端回 `AdministrativelyProhibited`(原因码 1)通常意味着这条连接上的
    /// 通道数已达 `MaxSessions`。此时唯一还能让出来的是常驻探活通道:显式关闭它、
    /// 置会话级降级(`ping_disabled`),然后**只重试一次**业务命令 —— 断线检测仍由
    /// 传输层 keepalive(8s × 6)保障,不需要靠反复开通道来探活。
    /// 第二次仍被拒(真策略限制:ForceCommand/PermitOpen/堡垒机)就带着中文诊断
    /// 返回,绝不进入重试循环。
    pub(super) async fn open_exec_channel(
        session: &Session,
        deadline: Option<tokio::time::Instant>,
    ) -> Result<russh::Channel<russh::client::Msg>, String> {
        match Self::try_open_session_channel(session, deadline).await {
            Ok(channel) => Ok(channel),
            Err(OpenChannelError::Timeout) => Err(OPEN_CHANNEL_TIMEOUT_MSG.into()),
            Err(OpenChannelError::Failed(e)) if is_admin_prohibited(&e) => {
                if !session.yield_ping_quota().await {
                    return Err(channel_open_error(&e));
                }
                Self::try_open_session_channel(session, deadline)
                    .await
                    .map_err(OpenChannelError::message)
            }
            Err(OpenChannelError::Failed(e)) => Err(channel_open_error(&e)),
        }
    }

    /// 开一条 exec 通道并交给调用方逐事件读取（AI 工具：流式输出、可中止）。
    ///
    /// 不分配 PTY；stdin 写完（或没有）立即发 EOF，等待交互输入的命令会读到
    /// EOF 而不是永久挂起。超时与中止由调用方驱动，远端进程的清理也由调用方负责
    /// —— 只关通道不会结束远端进程。
    pub async fn exec_open(
        &self,
        session_id: &str,
        command: &str,
        stdin: Option<&[u8]>,
    ) -> Result<ExecChannel, String> {
        let session = self.session_arc(session_id).await?;
        if !session.alive.load(Ordering::Relaxed) {
            return Err("会话不存在或已断开".to_string());
        }
        let channel = Self::open_exec_channel(&session, None).await?;
        // 开通道之后的每一步失败都必须显式关通道:裸 drop 会把一个 session
        // 名额永久留在服务端(MaxSessions 打满的直接成因)。
        if let Err(e) = channel.exec(true, command).await {
            shut_down_channel(&channel).await;
            return Err(format!("发送命令失败: {}", e));
        }
        if let Some(bytes) = stdin {
            if let Err(e) = channel.data(bytes).await {
                shut_down_channel(&channel).await;
                return Err(format!("发送 stdin 失败: {}", e));
            }
        }
        if let Err(e) = channel.eof().await {
            shut_down_channel(&channel).await;
            return Err(format!("关闭 stdin 失败: {}", e));
        }
        Ok(ExecChannel { channel })
    }
}

pub enum ExecEvent {
    Data(Vec<u8>),
    Exit(i64),
    Signal(String),
}

pub struct ExecChannel {
    channel: russh::Channel<russh::client::Msg>,
}

impl ExecChannel {
    /// 下一条有意义的事件；None 表示通道已关闭。可安全地放在 select! 里取消。
    pub async fn next(&mut self) -> Option<ExecEvent> {
        loop {
            match self.channel.wait().await? {
                russh::ChannelMsg::Data { data } | russh::ChannelMsg::ExtendedData { data, .. } => {
                    return Some(ExecEvent::Data(data.to_vec()))
                }
                russh::ChannelMsg::ExitStatus { exit_status } => {
                    return Some(ExecEvent::Exit(exit_status as i64))
                }
                russh::ChannelMsg::ExitSignal { signal_name, .. } => {
                    return Some(ExecEvent::Signal(format!("{signal_name:?}")))
                }
                russh::ChannelMsg::Close => return None,
                _ => {}
            }
        }
    }

    pub async fn close(self) {
        // 收尾统一 1s 上限:连接僵死时 close 会一直等发送队列,不能卡住工具调用。
        // 超时即放弃 —— 连接已经不可用,服务端通道随之作废。
        let _ = tokio::time::timeout(CHANNEL_CLOSE_TIMEOUT, self.channel.close()).await;
    }
}
