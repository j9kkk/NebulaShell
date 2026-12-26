// SFTP 通道缓存:按会话代次复用连接、协商互斥去重与失效清理。
// 锁序严格为 `sessions` → `sftp_sessions`,且显式关闭通道在释放全部锁之后。
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::sync::Mutex as AsyncMutex;

use super::handler::{BoxStream, DisconnectInfo};
use super::session::is_alive;
use super::{Session, SshService};

/// 包一层 AsyncRead/AsyncWrite:观测对端是否已发 EOF 关闭 SFTP 子系统通道。
/// `russh-sftp` 读端遇到 EOF 退出后不会立即唤醒 `init()` 的 oneshot(会干等 10s 报
/// `Error::Timeout`),靠这个标记既能秒级失败,也能区分「对端已关通道」与「对端真卡死」。
struct EofTrackStream<S> {
    inner: S,
    eof: Arc<AtomicBool>,
    notify: Arc<tokio::sync::Notify>,
}

impl<S: tokio::io::AsyncRead + Unpin> tokio::io::AsyncRead for EofTrackStream<S> {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        let had_cap = buf.remaining() > 0;
        let before = buf.filled().len();
        let res = std::pin::Pin::new(&mut self.inner).poll_read(cx, buf);
        if let std::task::Poll::Ready(ref out) = res {
            if out.is_err() || (had_cap && buf.filled().len() == before) {
                self.eof.store(true, Ordering::Release);
                self.notify.notify_waiters();
            }
        }
        res
    }
}

impl<S: tokio::io::AsyncWrite + Unpin> tokio::io::AsyncWrite for EofTrackStream<S> {
    fn poll_write(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        std::pin::Pin::new(&mut self.inner).poll_write(cx, buf)
    }

    fn poll_flush(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

// into_stream 消费通道句柄；握手超时或被取消(无法确认对端关闭)时强关这一代,防 MaxSessions 泄漏。
struct UnpublishedSftp(Option<Arc<Session>>);
impl Drop for UnpublishedSftp {
    fn drop(&mut self) {
        if let Some(session) = self.0.take() {
            if is_alive(&session) {
                eprintln!("[ssh] sftp handshake timed out or aborted, killing transport");
                session.disconnect_signal.record(DisconnectInfo {
                    reason: "timeout",
                    detail: "SFTP 握手超时，已重置连接".into(),
                });
            }
            session.kill_transport();
        }
    }
}

impl SshService {
    /// 无条件丢弃指定会话的 SFTP 缓存(显式失效:用户在文件面板触发重建)。
    /// 生命周期回收(替换/断开/页面换代)一律走 `forget_sftp_for`,按代次保护。
    pub async fn forget_sftp(&self, session_id: &str) {
        let removed = self.sftp_sessions.lock().await.remove(session_id);
        // 显式失效保留本代协商闸门，避免与在途协商并发开两条通道。
        if let Some((_, sftp)) = removed {
            let _ = tokio::time::timeout(super::SFTP_CLOSE_TIMEOUT, sftp.close()).await;
        }
    }

    /// 按连接代次条件失效 SFTP 缓存的语义别名（供变更操作在通道异常时只清理原代次通道）。
    pub async fn forget_sftp_if_epoch(&self, session_id: &str, epoch: u64) {
        self.forget_sftp_for(session_id, epoch).await;
    }

    /// 仅当缓存条目仍属于 `epoch` 且指向同一个 `SftpSession` 实例（`Arc::ptr_eq`）时移除并关闭。
    /// 防止同连接代次内其他请求已重建新 SFTP 通道后，旧请求的迟到超时/报错误删新通道。
    pub async fn forget_sftp_if_match(
        &self,
        session_id: &str,
        epoch: u64,
        target: &Arc<russh_sftp::client::SftpSession>,
    ) {
        let removed = {
            let mut cache = self.sftp_sessions.lock().await;
            match cache.get(session_id) {
                Some((cached_epoch, cached_sftp))
                    if *cached_epoch == epoch && Arc::ptr_eq(cached_sftp, target) =>
                {
                    let sftp = cached_sftp.clone();
                    cache.remove(session_id);
                    Some(sftp)
                }
                _ => None,
            }
        };
        if let Some(sftp) = removed {
            let _ = tokio::time::timeout(super::SFTP_CLOSE_TIMEOUT, sftp.close()).await;
        }
    }

    /// 丢弃指定会话的 SFTP 缓存,但只当它仍属于 `epoch` 这一代时。
    ///
    /// 代次校验不能省:回收旧会话与新一代建连/预热可以并发,无条件 remove 会把
    /// 新代刚协商好的通道从缓存里抹掉(下一位用户再协商一次,旧 Arc 还被别人用着),
    /// 既浪费一个通道也不再有统一收口。
    pub async fn forget_sftp_for(&self, session_id: &str, epoch: u64) {
        self.reclaim_open_lock_for(session_id, epoch);
        let removed = {
            let mut cache = self.sftp_sessions.lock().await;
            match cache.get(session_id) {
                Some((cached, sftp)) if *cached == epoch => {
                    let sftp = sftp.clone();
                    cache.remove(session_id);
                    Some(sftp)
                }
                _ => None,
            }
        };
        // 关闭在锁外做:SFTP close 要等对端确认,不能持缓存锁。
        if let Some(sftp) = removed {
            let _ = tokio::time::timeout(super::SFTP_CLOSE_TIMEOUT, sftp.close()).await;
        }
    }

    /// 按代次移除协商闸门登记。
    ///
    /// 不再设「只有最后一个持有者才删」的条件:回收那一刻正有人在协商/排队是
    /// 常态,旧实现因此几乎总是删不掉,登记随每条唯一 SID(AI 每轮重连都是新
    /// SID)无界积累。按代次判归属就够了 —— 在途持有者手里的 Arc 继续有效(它
    /// 自己会在代次校验处失败退出),后来者拿到的是新一代的闸门。
    fn reclaim_open_lock_for(&self, session_id: &str, epoch: u64) {
        let mut locks = self.sftp_open_locks.lock().unwrap();
        if matches!(locks.get(session_id), Some((cached, _)) if *cached == epoch) {
            locks.remove(session_id);
        }
    }

    /// 取/建该会话在**当前代次**上的协商闸门。
    ///
    /// 代次变了就换闸门:上一代可能还卡在慢握手上,新一代不该排在它后面。
    fn open_lock_for(&self, session_id: &str, epoch: u64) -> Arc<AsyncMutex<()>> {
        let mut locks = self.sftp_open_locks.lock().unwrap();
        if let Some((cached, lock)) = locks.get(session_id) {
            if *cached == epoch {
                return lock.clone();
            }
        }
        let lock = Arc::new(AsyncMutex::new(()));
        locks.insert(session_id.to_string(), (epoch, lock.clone()));
        lock
    }

    /// 测试用:当前协商闸门登记数(按 SID 计)。
    #[cfg(test)]
    pub(super) fn open_lock_registrations(&self) -> usize {
        self.sftp_open_locks.lock().unwrap().len()
    }

    /// 测试用:模拟「有人正持有本代闸门」,返回该 Arc。
    #[cfg(test)]
    pub(super) fn hold_open_lock_for_test(
        &self,
        session_id: &str,
        epoch: u64,
    ) -> Arc<AsyncMutex<()>> {
        self.open_lock_for(session_id, epoch)
    }

    /// 会话当前代次(不存在/已断开 → None)。
    async fn live_epoch(&self, session_id: &str) -> Option<u64> {
        let sessions = self.sessions.lock().await;
        sessions
            .get(session_id)
            .filter(|s| s.alive.load(Ordering::Relaxed))
            .map(|s| s.epoch)
    }

    /// 命中且代次仍一致的缓存通道及其连接代次;不一致(被重连/替换)视为未命中。
    pub(crate) async fn cached_sftp_with_epoch(
        &self,
        session_id: &str,
    ) -> Option<(u64, Arc<russh_sftp::client::SftpSession>)> {
        // 统一锁顺序:先 `sessions` 后 `sftp_sessions`(与 open_sftp 的入缓存路径
        // 和 disconnect 一致),绝不能用 join! 同时拿两把锁 —— 两处顺序相反会 AB-BA 死锁。
        let sessions = self.sessions.lock().await;
        let current = sessions
            .get(session_id)
            .filter(|s| s.is_transport_alive())
            .map(|s| s.epoch)?;
        let cache = self.sftp_sessions.lock().await;
        let (epoch, s) = cache.get(session_id)?;
        (current == *epoch).then(|| (current, s.clone()))
    }

    /// 命中且代次仍一致的缓存通道;不一致(被重连/替换)视为未命中（供单测断言使用）。
    #[cfg(test)]
    pub(crate) async fn cached_sftp(
        &self,
        session_id: &str,
    ) -> Option<Arc<russh_sftp::client::SftpSession>> {
        self.cached_sftp_with_epoch(session_id)
            .await
            .map(|(_, s)| s)
    }

    /// 取该会话的 SFTP 通道(优先复用缓存)。
    pub async fn open_sftp(
        &self,
        session_id: &str,
    ) -> Result<Arc<russh_sftp::client::SftpSession>, String> {
        self.open_sftp_with_epoch(session_id).await.map(|(_, s)| s)
    }

    /// 取该会话的 SFTP 通道及其绑定的连接代次 `epoch`（优先复用缓存）。
    ///
    /// 旧实现每次调用都新开通道 + 子系统协商;文件面板的每次列目录/上传/下载
    /// 都走这里,按 sessionId 复用可省掉反复协商的往返与通道开销。
    /// 缓存携带连接代次:命中时校验会话仍存活且代次一致(协商期间连接被
    /// 重连/替换的旧通道不得重新入缓存),不一致即丢弃重建。
    /// 同会话并发未命中由协商闸门去重:连接预热与首次列目录同时到达时,
    /// 只有持锁者真正协商,其余等锁后直接命中缓存。
    ///
    /// 整段协商共用一个总预算(等协商锁 + 开通道 + 子系统 + SFTP 握手):
    /// 服务端卡在任一步时不能让文件面板永远转圈;超时按「迟到确认会在服务端留下
    /// 无主通道」处理 —— 已拿到的通道显式关,握手阶段的通道由 stream 持有,
    /// 只能结束本代 transport 收口。调用方被取消时由开通道任务接管迟到确认。
    pub async fn open_sftp_with_epoch(
        &self,
        session_id: &str,
    ) -> Result<(u64, Arc<russh_sftp::client::SftpSession>), String> {
        self.open_sftp_inner(session_id, None).await
    }

    /// 仅在会话仍处于 `expected_epoch` 代次时取/重开 SFTP 通道（供只读操作断线自愈重试使用）。
    /// 若会话已重连换代或已断开，直接返回错误，绝不把旧请求误重试到新连接上。
    pub async fn open_sftp_for_epoch(
        &self,
        session_id: &str,
        expected_epoch: u64,
    ) -> Result<Arc<russh_sftp::client::SftpSession>, String> {
        self.open_sftp_inner(session_id, Some(expected_epoch))
            .await
            .map(|(_, s)| s)
    }

    async fn open_sftp_inner(
        &self,
        session_id: &str,
        expected_epoch: Option<u64>,
    ) -> Result<(u64, Arc<russh_sftp::client::SftpSession>), String> {
        if let Some((cached_epoch, s)) = self.cached_sftp_with_epoch(session_id).await {
            if expected_epoch.is_some_and(|want| cached_epoch != want) {
                return Err("会话连接已换代，取消重试".into());
            }
            return Ok((cached_epoch, s));
        }
        let deadline = tokio::time::Instant::now() + super::SFTP_NEGOTIATE_TIMEOUT;
        // 会话指针与代次必须在同一临界区取:后面的每一条校验都以这个 epoch 为准。
        let (session, epoch, lock) = {
            let sessions = self.sessions.lock().await;
            let s = sessions
                .get(session_id)
                .filter(|s| s.is_transport_alive())
                .ok_or("会话不存在或已断开")?;
            if expected_epoch.is_some_and(|want| s.epoch != want) {
                return Err("会话连接已换代，取消重试".into());
            }
            (s.clone(), s.epoch, self.open_lock_for(session_id, s.epoch))
        };
        let _negotiating = tokio::time::timeout_at(deadline, lock.lock())
            .await
            .map_err(|_| "打开 SFTP 通道超时".to_string())?;
        if let Some((cached_epoch, s)) = self.cached_sftp_with_epoch(session_id).await {
            if expected_epoch.is_some_and(|want| cached_epoch != want) {
                return Err("会话连接已换代，取消重试".into());
            }
            return Ok((cached_epoch, s));
        }
        // 等闸门期间连接可能被替换/断开:旧句柄上协商出来的通道只会挂在废弃连接上。
        if self.live_epoch(session_id).await != Some(epoch) {
            return Err("会话连接已变化,请重试".into());
        }
        // 通道协商(channel_open + 子系统 + SFTP 握手)在高 RTT 下要好几个往返,
        // 与 exec 同理:取 Handle 副本后立刻放锁,不阻塞终端输入/输出。
        let mut channel = Self::open_exec_channel(&session, Some(deadline)).await?;
        match tokio::time::timeout_at(
            deadline,
            channel.channel_mut().request_subsystem(true, "sftp"),
        )
        .await
        {
            Ok(Ok(())) => {}
            Ok(Err(e)) => return Err(format!("请求 sftp 子系统失败: {}", e)),
            Err(_) => return Err("打开 SFTP 通道超时".into()),
        }
        let mut unpublished = UnpublishedSftp(Some(session.clone()));
        let peer_eof = Arc::new(AtomicBool::new(false));
        let eof_notify = Arc::new(tokio::sync::Notify::new());
        let stream: BoxStream = Box::new(EofTrackStream {
            inner: channel.take().into_stream(),
            eof: peer_eof.clone(),
            notify: eof_notify.clone(),
        });
        let eof_wait = async {
            let notified = eof_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if !peer_eof.load(Ordering::Acquire) {
                notified.await;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        };
        let sftp = tokio::select! {
            biased;
            res = tokio::time::timeout_at(deadline, russh_sftp::client::SftpSession::new(stream)) => match res {
                Ok(Ok(sftp)) => Arc::new(sftp),
                Ok(Err(e)) => {
                    // 非超时(或对端已发 EOF 关通道)的握手失败:不得连带杀掉整条 SSH 连接；
                    // 仅保留对端既不回应也不发 EOF 的超时继续强关,防 MaxSessions 泄漏。
                    if peer_eof.load(Ordering::Acquire)
                        || !matches!(e, russh_sftp::client::error::Error::Timeout)
                    {
                        unpublished.0 = None;
                    }
                    return Err(format!("打开 SFTP 通道失败: {}", e));
                }
                Err(_) => {
                    if peer_eof.load(Ordering::Acquire) {
                        unpublished.0 = None;
                    }
                    return Err("打开 SFTP 通道超时".into());
                }
            },
            _ = eof_wait => {
                unpublished.0 = None;
                return Err("打开 SFTP 通道失败: 对端关闭了 SFTP 通道".into());
            }
        };
        // 库默认单请求 10s 超时,对高 RTT 链路(新加坡等)偏紧:一次网络抖动
        // 即报 "Timeout"。放宽到 30s,大文件并发分段下载(见 sftp::download)
        // 已保证单点慢不拖垮整体。
        sftp.set_timeout(30);
        // 入缓存前再校验一次代次:先拿 sessions 再拿 sftp_sessions(统一锁顺序)。
        // 协商期间连接被替换/断开:这条通道挂在废弃的 SSH 连接上,直接报错,
        // 让调用方(及下一轮调用)重建,绝不入缓存;关闭动作必须在释放全部锁之后。
        let mut stale: Option<Arc<russh_sftp::client::SftpSession>> = None;
        {
            let sessions = self.sessions.lock().await;
            let current = sessions
                .get(session_id)
                .filter(|s| s.is_transport_alive())
                .map(|s| s.epoch);
            if current != Some(epoch) {
                drop(sessions);
                if matches!(
                    tokio::time::timeout(super::SFTP_CLOSE_TIMEOUT, sftp.close()).await,
                    Ok(Ok(()))
                ) {
                    // SFTP 的关闭任务已接管该 stream，不再强关其 transport。
                    unpublished.0 = None;
                }
                return Err("会话连接已变化,请重试".into());
            }
            let mut cache = self.sftp_sessions.lock().await;
            // sessions 先于 sftp_sessions 获取,drop 顺序随意;这里显式释放 sessions
            // 避免持锁进入后续逻辑。
            drop(sessions);
            // 缓存里若躺着别的代次的旧通道(上一代回收漏掉/并发竞态),显式关掉再
            // 覆盖 —— 直接 and_modify 覆盖会把它裸 drop,服务端通道就没人关了。
            if let Some((cached, _)) = cache.get(session_id) {
                if *cached != epoch {
                    stale = cache.remove(session_id).map(|(_, s)| s);
                }
            }
            cache.insert(session_id.to_string(), (epoch, sftp.clone()));
            unpublished.0 = None;
        }
        if let Some(old) = stale {
            let _ = tokio::time::timeout(super::SFTP_CLOSE_TIMEOUT, old.close()).await;
        }
        Ok((epoch, sftp))
    }
}
