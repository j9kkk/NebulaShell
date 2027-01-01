// SSH exec 通道:BoundedOutput、UTF-8 流式安全截断、exec / ExecChannel 与通道超时收口。
use std::sync::Arc;

use super::handler::{
    channel_open_error, is_admin_prohibited, DisconnectInfo, CHANNEL_CLOSE_TIMEOUT,
    CHANNEL_EOF_TIMEOUT, EXEC_TIMEOUT_MSG, OPEN_CHANNEL_TIMEOUT_MSG, PENDING_CHANNEL_CLOSE_TIMEOUT,
};
use super::session::{is_alive, Session};
use super::SshService;

/// 从跨消息缓冲中取出可完整解码的 UTF-8 前缀,把结尾不完整的多字节序列留在缓冲里。
///
/// 直接对每条 ChannelMsg 调 `from_utf8_lossy` 会在 SSH 分包切开多字节字符时
/// 产生 U+FFFD(中文/emoji 场景实测可见)。这里按"完整前缀"解码,残留尾部留待下一批。
pub(crate) fn take_utf8(pending: &mut Vec<u8>) -> String {
    take_utf8_up_to(pending, usize::MAX)
}

/// 判断缓冲中是否存在可立即解码的完整字符或确定非法字节（用于区分「待刷残余」与「仅剩半个多字节 UTF-8 字符」）。
pub(crate) fn has_decodable_utf8(buf: &[u8]) -> bool {
    if buf.is_empty() {
        return false;
    }
    match std::str::from_utf8(buf) {
        Ok(_) => true,
        Err(err) => err.valid_up_to() > 0 || err.error_len().is_some(),
    }
}

/// 从跨消息缓冲中取出**解码后不超过 `max_bytes` UTF-8 字节**的完整前缀：
/// - 合法 UTF-8 严格在完整字符边界切分，绝不把多字节字符切出 U+FFFD；
/// - 确定非法字节按 3 字节 U+FFFD 计入输出上限，防止异常字节流经 lossy 扩张越过 128 KiB；
/// - 尾部不完整多字节序列保留在 `pending` 中等待下一包。
pub(crate) fn take_utf8_up_to(pending: &mut Vec<u8>, max_bytes: usize) -> String {
    if pending.is_empty() || max_bytes == 0 {
        return String::new();
    }
    let mut out = String::with_capacity(pending.len().min(max_bytes));
    let mut consumed = 0usize;
    while consumed < pending.len() {
        match std::str::from_utf8(&pending[consumed..]) {
            Ok(valid) => {
                let remain = max_bytes.saturating_sub(out.len());
                if valid.len() <= remain {
                    out.push_str(valid);
                    consumed = pending.len();
                } else {
                    let mut cut = remain;
                    while cut > 0 && !valid.is_char_boundary(cut) {
                        cut -= 1;
                    }
                    out.push_str(&valid[..cut]);
                    consumed += cut;
                }
                break;
            }
            Err(err) => {
                let valid_len = err.valid_up_to();
                if valid_len > 0 {
                    let valid = std::str::from_utf8(&pending[consumed..consumed + valid_len])
                        .expect("valid_up_to prefix must be valid utf-8");
                    let remain = max_bytes.saturating_sub(out.len());
                    if valid.len() <= remain {
                        out.push_str(valid);
                        consumed += valid_len;
                    } else {
                        let mut cut = remain;
                        while cut > 0 && !valid.is_char_boundary(cut) {
                            cut -= 1;
                        }
                        out.push_str(&valid[..cut]);
                        consumed += cut;
                        break;
                    }
                }
                match err.error_len() {
                    None => {
                        // 尾部不完整多字节序列：留给下一包（不产生 U+FFFD）
                        break;
                    }
                    Some(bad_len) => {
                        // 每个非法字节段替换为 3 字节 U+FFFD，按解码后总字节数严守上限
                        if out.len().saturating_add(3) > max_bytes {
                            break;
                        }
                        out.push('\u{FFFD}');
                        consumed += bad_len;
                    }
                }
            }
        }
    }
    if consumed > 0 {
        pending.drain(..consumed);
    }
    out
}

pub(crate) struct BoundedOutput {
    prefix: Vec<u8>,
    limit: usize,
    original_bytes: usize,
}
impl BoundedOutput {
    pub(crate) fn new(limit: usize) -> Self {
        Self {
            prefix: Vec::new(),
            limit,
            original_bytes: 0,
        }
    }
    pub(crate) fn push(&mut self, bytes: &[u8]) {
        self.original_bytes = self.original_bytes.saturating_add(bytes.len());
        let take = bytes
            .len()
            .min(self.limit.saturating_sub(self.prefix.len()));
        self.prefix.extend_from_slice(&bytes[..take]);
    }
    pub(crate) fn finish(mut self) -> (String, bool, usize) {
        let mut truncated = self.original_bytes > self.limit;
        let mut text = take_utf8(&mut self.prefix);
        // A truncation boundary may split a character: drop its incomplete tail.
        if !truncated {
            text.push_str(&String::from_utf8_lossy(&self.prefix));
        }
        // 无效 UTF-8 单字节经 lossy 解码会膨胀为 3 字节 U+FFFD，按解码后字节执行硬上限并回收多余容量。
        if text.len() > self.limit {
            let mut cut = self.limit;
            while cut > 0 && !text.is_char_boundary(cut) {
                cut -= 1;
            }
            text.truncate(cut);
            text.shrink_to_fit();
            truncated = true;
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

/// 打开 session 通道的失败原因:等锁超时 / 调用方短预算超时 / 传输级确认超时 / 服务端拒绝。
pub(super) enum OpenChannelError {
    /// 等 `handle` 读锁超时(有人在发 `tcpip_forward` 写请求):没开通道,无副作用。
    LockTimeout,
    /// 调用方传入的短 deadline 先于 `open_channel_timeout` 到期:不杀 transport,
    /// 后台任务继续等到 `open_channel_timeout` 接管迟到确认并显式关闭通道。
    CallerTimeout,
    /// 通道打开请求在途超过整段 `open_channel_timeout`:迟到确认可能留下无主通道,
    /// 后台任务已终止本代 transport。
    TransportTimeout,
    Failed(russh::Error),
}

impl OpenChannelError {
    /// 转成用户可见文案:超时给统一文案,行政拒绝给中文诊断,其余原样透出。
    fn message(self) -> String {
        match self {
            OpenChannelError::LockTimeout
            | OpenChannelError::CallerTimeout
            | OpenChannelError::TransportTimeout => OPEN_CHANNEL_TIMEOUT_MSG.to_string(),
            OpenChannelError::Failed(e) => channel_open_error(&e),
        }
    }
}

/// 等锁时取消不会发请求；发出后由独立任务按 `session.open_channel_timeout` 持有到确认或截止。
/// 调用方的短 deadline 只中止本地等待(返回 `CallerTimeout`),绝不提前杀掉整条 SSH 传输；
/// 迟到确认由独立任务落到 `PendingChannel::drop` 显式关闭,不泄漏 `MaxSessions`。
async fn open_channel_detached(
    session: &Arc<Session>,
    caller_deadline: Option<tokio::time::Instant>,
) -> Result<PendingChannel, OpenChannelError> {
    let (mut tx, rx) = tokio::sync::oneshot::channel();
    let session = session.clone();
    let transport_deadline = {
        let base = tokio::time::Instant::now() + session.open_channel_timeout;
        match caller_deadline {
            Some(c) if c > base => c,
            _ => base,
        }
    };
    let lock_deadline = caller_deadline.unwrap_or(transport_deadline);
    tokio::spawn(async move {
        let handle = tokio::select! {
            biased;
            _ = tx.closed() => return,
            result = bounded(Some(lock_deadline), session.handle.read()) => match result {
                Ok(handle) if tokio::time::Instant::now() < lock_deadline => handle,
                _ => { let _ = tx.send(Err(OpenChannelError::LockTimeout)); return; }
            }
        };
        let opened = bounded(Some(transport_deadline), handle.channel_open_session()).await;
        drop(handle);
        let result = match opened {
            Ok(Ok(channel)) => Ok(PendingChannel::new(channel, session.clone())),
            Ok(Err(error)) => Err(OpenChannelError::Failed(error)),
            Err(()) => {
                if is_alive(&session) {
                    eprintln!("[ssh] channel_open_session timed out past open_channel_timeout, killing transport");
                    session.disconnect_signal.record(DisconnectInfo {
                        reason: "timeout",
                        detail: "远端打开会话通道超时，已重置连接".into(),
                    });
                }
                session.kill_transport();
                Err(OpenChannelError::TransportTimeout)
            }
        };
        let _ = tx.send(result);
    });
    match bounded(caller_deadline, rx).await {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => Err(OpenChannelError::TransportTimeout),
        Err(()) => Err(OpenChannelError::CallerTimeout),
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

    /// 带超时的 exec（绑定连接 `epoch`）：若当前会话已断开或换代直接返回错误，
    /// 绝不把校验于旧连接的命令误发到新连接上。
    pub async fn exec_timeout_for_epoch(
        &self,
        session_id: &str,
        expected_epoch: u64,
        command: &str,
        timeout: std::time::Duration,
    ) -> Result<(i64, String), String> {
        self.exec_limited_inner(
            session_id,
            Some(expected_epoch),
            command,
            usize::MAX,
            Some(tokio::time::Instant::now() + timeout),
        )
        .await
        .map(|(code, output, _, _)| (code, output))
    }

    /// 绑定连接 `epoch` 且带输出上限与超时的 exec：用于按需监控扩展探针（磁盘占比/监听端口），
    /// 同时防跨代串台与海量输出撑爆内存/IPC。
    pub async fn exec_limited_timeout_for_epoch(
        &self,
        session_id: &str,
        expected_epoch: u64,
        command: &str,
        max_bytes: usize,
        timeout: std::time::Duration,
    ) -> Result<(i64, String, bool, usize), String> {
        self.exec_limited_inner(
            session_id,
            Some(expected_epoch),
            command,
            max_bytes,
            Some(tokio::time::Instant::now() + timeout),
        )
        .await
    }

    /// Keep at most max_bytes of output while draining the entire channel. Returns
    /// (exit code, UTF-8 prefix, truncated, original byte count), including stderr.
    pub async fn exec_limited(
        &self,
        session_id: &str,
        command: &str,
        max_bytes: usize,
    ) -> Result<(i64, String, bool, usize), String> {
        self.exec_limited_inner(session_id, None, command, max_bytes, None)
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
            None,
            command,
            max_bytes,
            Some(tokio::time::Instant::now() + timeout),
        )
        .await
    }

    async fn exec_limited_inner(
        &self,
        session_id: &str,
        expected_epoch: Option<u64>,
        command: &str,
        max_bytes: usize,
        deadline: Option<tokio::time::Instant>,
    ) -> Result<(i64, String, bool, usize), String> {
        // exec 的执行期(开通道 + 远端跑完 + 读到 Close)在高 RTT 链路上可达
        // 数秒,旧实现全程持有全局会话锁,期间所有会话的输入/输出一并冻结。
        // 这里只克隆会话指针,通道打开即放锁,读输出期间不占任何锁。
        let session = match expected_epoch {
            Some(epoch) => self.session_arc_for_epoch(session_id, epoch).await?,
            None => self.session_arc(session_id).await?,
        };
        let mut guard = Self::open_exec_channel(&session, deadline).await?;
        let channel = guard.channel_mut();
        // `russh 0.46` 的 `Channel::exec` 只是把请求塞进本地无界发送队列(不在这里
        // 等 `CHANNEL_SUCCESS`,确认消息由下面的读循环消费),所以真正会挂住的是
        // 「开通道确认」与「读循环」;这里仍套一层 deadline 兜住发送队列异常阻塞,
        // 与读循环内的 deadline 形成双保险。
        match bounded(deadline, channel.exec(true, command)).await {
            Ok(Ok(())) => {}
            Ok(Err(e)) => {
                // 开通道成功但 exec 请求发不出去:显式关掉,别让它占着配额。
                return Err(format!("发送命令失败: {}", e));
            }
            Err(()) => {
                // 确认请求超时:通道已经开着,同样必须显式关掉再返回。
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
        let _ = guard.take(); // 已收到 CLOSE 或 transport 已结束。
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

    /// 按连接代次取存活会话指针：若会话已断开或已换代（epoch 不一致）立即拒绝。
    async fn session_arc_for_epoch(
        &self,
        session_id: &str,
        expected_epoch: u64,
    ) -> Result<Arc<Session>, String> {
        let sessions = self.sessions.lock().await;
        let session = sessions
            .get(session_id)
            .filter(|s| s.is_transport_alive())
            .cloned()
            .ok_or_else(|| "会话不存在或已断开".to_string())?;
        if session.epoch != expected_epoch {
            return Err("会话连接已换代，已拒绝执行".to_string());
        }
        Ok(session)
    }

    /// 打开 session 通道，确认超时由独立任务强关本代连接。
    pub(super) async fn open_session_channel(
        session: &Arc<Session>,
        deadline: Option<tokio::time::Instant>,
    ) -> Result<PendingChannel, OpenChannelError> {
        open_channel_detached(session, deadline).await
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
        session: &Arc<Session>,
        deadline: Option<tokio::time::Instant>,
    ) -> Result<PendingChannel, String> {
        match Self::open_session_channel(session, deadline).await {
            Ok(channel) => Ok(channel),
            Err(
                e @ (OpenChannelError::CallerTimeout
                | OpenChannelError::TransportTimeout
                | OpenChannelError::LockTimeout),
            ) => Err(e.message()),
            Err(OpenChannelError::Failed(e)) if is_admin_prohibited(&e) => {
                if !session.yield_ping_quota().await {
                    return Err(channel_open_error(&e));
                }
                Self::open_session_channel(session, deadline)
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
        let deadline = tokio::time::Instant::now() + super::EXEC_OPEN_BUDGET;
        self.exec_open_bounded(session_id, command, stdin, deadline)
            .await
    }

    /// `exec_open` 的代次绑定版本：仅在当前会话仍存活且处于 `expected_epoch` 时开通道执行，
    /// 彻底消除范围校验与实际执行之间同 `sid` 换代的 TOCTOU 窗口。
    pub async fn exec_open_for_epoch(
        &self,
        session_id: &str,
        expected_epoch: u64,
        command: &str,
        stdin: Option<&[u8]>,
    ) -> Result<ExecChannel, String> {
        let deadline = tokio::time::Instant::now() + super::EXEC_OPEN_BUDGET;
        self.exec_open_inner(session_id, Some(expected_epoch), command, stdin, deadline)
            .await
    }

    /// `exec_open` 的有界 + 可取消版本:整个「开通道 → exec → stdin → EOF」共用
    /// 一个 deadline,且本函数在任意 await 点被丢弃时由 `PendingChannel` 补发
    /// 有界的 `CHANNEL_CLOSE`(AI 中止 / 页面换代都会直接丢 future)。
    pub async fn exec_open_bounded(
        &self,
        session_id: &str,
        command: &str,
        stdin: Option<&[u8]>,
        deadline: tokio::time::Instant,
    ) -> Result<ExecChannel, String> {
        self.exec_open_inner(session_id, None, command, stdin, deadline)
            .await
    }

    async fn exec_open_inner(
        &self,
        session_id: &str,
        expected_epoch: Option<u64>,
        command: &str,
        stdin: Option<&[u8]>,
        deadline: tokio::time::Instant,
    ) -> Result<ExecChannel, String> {
        let session = match expected_epoch {
            Some(epoch) => self.session_arc_for_epoch(session_id, epoch).await?,
            None => {
                let s = self.session_arc(session_id).await?;
                if !s.is_transport_alive() {
                    return Err("会话不存在或已断开".to_string());
                }
                s
            }
        };
        let mut guard = Self::open_exec_channel(&session, Some(deadline)).await?;
        // `russh 0.46` 的 `Channel::exec` 只把请求塞进本地无界发送队列(确认由
        // 读循环消费),这里仍套 deadline 兜住发送队列异常阻塞。
        match bounded(Some(deadline), guard.channel_mut().exec(true, command)).await {
            Ok(Ok(())) => {}
            Ok(Err(e)) => return Err(format!("发送命令失败: {}", e)),
            Err(()) => return Err(EXEC_TIMEOUT_MSG.into()),
        }
        if let Some(bytes) = stdin {
            match bounded(Some(deadline), guard.channel_mut().data(bytes)).await {
                Ok(Ok(())) => {}
                Ok(Err(e)) => return Err(format!("发送 stdin 失败: {}", e)),
                Err(()) => return Err(EXEC_TIMEOUT_MSG.into()),
            }
        }
        match bounded(Some(deadline), guard.channel_mut().eof()).await {
            Ok(Ok(())) => {}
            Ok(Err(e)) => return Err(format!("关闭 stdin 失败: {}", e)),
            Err(()) => return Err(EXEC_TIMEOUT_MSG.into()),
        }
        Ok(ExecChannel {
            channel: Some(guard.take()),
        })
    }
}

pub enum ExecEvent {
    Data(Vec<u8>),
    Exit(i64),
    Signal(String),
}

pub struct ExecChannel {
    channel: Option<russh::Channel<russh::client::Msg>>,
}

impl ExecChannel {
    /// 下一条有意义的事件；None 表示通道已关闭。可安全地放在 select! 里取消。
    pub async fn next(&mut self) -> Option<ExecEvent> {
        let ch = self.channel.as_mut()?;
        loop {
            match ch.wait().await? {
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

    pub async fn close(mut self) {
        // 收尾统一 1s 上限:连接僵死时 close 会一直等发送队列,不能卡住工具调用。
        // 超时即放弃 —— 连接已经不可用,服务端通道随之作废。
        if let Some(ch) = self.channel.take() {
            let _ = tokio::time::timeout(CHANNEL_CLOSE_TIMEOUT, ch.close()).await;
        }
    }
}

impl Drop for ExecChannel {
    fn drop(&mut self) {
        if let Some(ch) = self.channel.take() {
            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                runtime.spawn(async move {
                    let _ = tokio::time::timeout(CHANNEL_EOF_TIMEOUT, ch.eof()).await;
                    let _ = tokio::time::timeout(CHANNEL_CLOSE_TIMEOUT, ch.close()).await;
                });
            }
        }
    }
}

/// exec 通道「开完但还没交出去」期间的守卫。
///
/// `exec_open_bounded` 会在开通道之后还有 exec / stdin / EOF 三个 await 点,
/// 而它自己可能被调用方(中止、页面换代)直接丢弃。`russh::Channel` 没有 `Drop`,
/// 裸丢一个已开通道 = 服务端留下一条收不到 `CHANNEL_CLOSE` 的 session 通道。
/// 这里在 drop 时补一次有界 `eof + close`,把「打开中被打断」的通道收掉。
pub(super) struct PendingChannel {
    session: Arc<Session>,
    channel: Option<russh::Channel<russh::client::Msg>>,
}

impl PendingChannel {
    fn new(channel: russh::Channel<russh::client::Msg>, session: Arc<Session>) -> Self {
        Self {
            session,
            channel: Some(channel),
        }
    }

    pub(super) fn channel_mut(&mut self) -> &mut russh::Channel<russh::client::Msg> {
        self.channel.as_mut().expect("通道只在 take 之前存在")
    }

    pub(super) fn take(mut self) -> russh::Channel<russh::client::Msg> {
        self.channel.take().expect("通道只在 take 之前存在")
    }
}

impl Drop for PendingChannel {
    fn drop(&mut self) {
        if let Some(channel) = self.channel.take() {
            let session = self.session.clone();
            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                runtime.spawn(async move {
                    let _ = tokio::time::timeout(CHANNEL_EOF_TIMEOUT, channel.eof()).await;
                    match tokio::time::timeout(PENDING_CHANNEL_CLOSE_TIMEOUT, channel.close()).await
                    {
                        Ok(Ok(())) => {}
                        // `Channel::close` 只往 russh 会话任务发送队列投递；SendError 表示
                        // 会话任务已退出,不误杀传输(由监控按真实断连原因回收)。
                        Ok(Err(e)) => {
                            eprintln!("[ssh] pending channel close skipped (session ended): {e}");
                        }
                        Err(_) => {
                            if is_alive(&session) {
                                eprintln!(
                                    "[ssh] pending channel close timed out, killing transport"
                                );
                                session.disconnect_signal.record(DisconnectInfo {
                                    reason: "timeout",
                                    detail: "通道关闭超时，已重置连接".into(),
                                });
                                session.kill_transport();
                            }
                        }
                    }
                });
            } else if is_alive(&session) {
                session.kill_transport();
            }
        }
    }
}
