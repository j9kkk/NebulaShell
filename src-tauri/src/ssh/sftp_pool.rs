// SFTP 通道缓存:按会话代次复用连接、协商互斥去重与失效清理。
// 锁序严格为 `sessions` → `sftp_sessions`,且显式关闭通道在释放全部锁之后。
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex, OnceLock, Weak};
use std::time::Duration;
use tokio::io::{AsyncWrite, AsyncWriteExt};
use tokio::sync::{oneshot, Mutex as AsyncMutex};

use super::exec::OpenChannelError;
use super::handler::{
    channel_open_error, is_admin_prohibited, DisconnectInfo, OPEN_CHANNEL_TIMEOUT_MSG,
};
use super::session::is_alive;
use super::{Session, SshService};

/// 专用/共享 SFTP 通道显式关闭原语：`(触发显式 CHANNEL_CLOSE 的 Notify, 等待关闭完成的 oneshot)`。
pub(crate) type SftpClosePair = (Arc<tokio::sync::Notify>, oneshot::Receiver<()>);

/// 缓存共享 SFTP 通道的显式关闭句柄表（按 `Arc::as_ptr` 索引，零侵入 `ssh/mod.rs`）：
/// 缓存被驱逐或连接断开时同步触发有界排空 + 显式 SSH `CHANNEL_CLOSE`，防止半开通道占满 `MaxSessions`。
static SHARED_SFTP_CLOSERS: OnceLock<StdMutex<HashMap<usize, SftpClosePair>>> = OnceLock::new();

/// 旧代次迟到回收专用协商闸门表（按 `(service_ptr, session_id, epoch)` 索引 + `Weak` 自动回收），
/// 确保迟到的 `forget_sftp_if_match(old_epoch)` 绝不覆写 `sftp_open_locks` 中新一代已登记的闸门。
type StaleEpochLockMap = HashMap<(usize, String, u64), Weak<AsyncMutex<()>>>;
static STALE_EPOCH_LOCKS: OnceLock<StdMutex<StaleEpochLockMap>> = OnceLock::new();

fn stale_epoch_locks() -> &'static StdMutex<StaleEpochLockMap> {
    STALE_EPOCH_LOCKS.get_or_init(|| StdMutex::new(HashMap::new()))
}

fn shared_sftp_closers() -> &'static StdMutex<HashMap<usize, SftpClosePair>> {
    SHARED_SFTP_CLOSERS.get_or_init(|| StdMutex::new(HashMap::new()))
}

fn register_shared_sftp_closer(
    sftp: &Arc<russh_sftp::client::SftpSession>,
    pair: SftpClosePair,
) {
    let key = Arc::as_ptr(sftp) as usize;
    shared_sftp_closers()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(key, pair);
}

async fn close_cached_sftp_with_channel(
    sftp: Arc<russh_sftp::client::SftpSession>,
    immediate: bool,
) {
    let _ = tokio::time::timeout(super::SFTP_CLOSE_TIMEOUT, sftp.close()).await;
    let key = Arc::as_ptr(&sftp) as usize;
    let pair = shared_sftp_closers()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&key);
    if let Some(pair) = pair {
        // 死通道自愈（forget_sftp_if_match）与换代回收（forget_sftp_for）必须立即显式发
        // CHANNEL_CLOSE 释放服务端 1-channel 配额，即使调用方局部仍持有只读 `Arc` 副本。
        if immediate || Arc::strong_count(&sftp) <= 1 {
            close_sftp_channel_pair(pair).await;
        } else {
            let weak = Arc::downgrade(&sftp);
            tokio::spawn(async move {
                let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
                while weak.strong_count() > 0 && tokio::time::Instant::now() < deadline {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
                close_sftp_channel_pair(pair).await;
            });
        }
    }
}

/// 带显式 SSH `CHANNEL_CLOSE` 能力的 SFTP 通道流：
/// - 写方向直连 `Channel::make_writer()`（零拷贝，遵循 SSH 流控窗口）；
/// - 读方向由独立任务持有 `russh::Channel` 泵入 `duplex(256 KiB)`，观测对端 EOF/Close；
/// - 收到显式关闭信号或流被 drop 时，执行有界排空并显式调用 `channel.close().await`。
struct SftpChannelStream {
    reader: tokio::io::DuplexStream,
    writer: PinBoxWriter,
    _drop_guard: oneshot::Sender<()>,
}

type PinBoxWriter = std::pin::Pin<Box<dyn AsyncWrite + Send + Unpin + 'static>>;

impl tokio::io::AsyncRead for SftpChannelStream {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.reader).poll_read(cx, buf)
    }
}

impl tokio::io::AsyncWrite for SftpChannelStream {
    fn poll_write(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        self.writer.as_mut().poll_write(cx, buf)
    }

    fn poll_flush(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        self.writer.as_mut().poll_flush(cx)
    }

    fn poll_shutdown(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        self.writer.as_mut().poll_shutdown(cx)
    }
}

fn build_sftp_channel_bridge(
    mut channel: russh::Channel<russh::client::Msg>,
    peer_eof: Arc<AtomicBool>,
    eof_notify: Arc<tokio::sync::Notify>,
) -> (SftpChannelStream, SftpClosePair) {
    let writer: PinBoxWriter = Box::pin(channel.make_writer());
    let (reader, mut rx_write) = tokio::io::duplex(256 * 1024);
    let close_notify = Arc::new(tokio::sync::Notify::new());
    let close_notify_task = close_notify.clone();
    let (done_tx, done_rx) = oneshot::channel::<()>();
    let (drop_tx, mut drop_rx) = oneshot::channel::<()>();

    tokio::spawn(async move {
        let mut peer_closed = false;
        let mut explicit_close = false;
        let close_wait = close_notify_task.notified();
        tokio::pin!(close_wait);
        close_wait.as_mut().enable();
        loop {
            tokio::select! {
                biased;
                _ = &mut close_wait => {
                    explicit_close = true;
                    break;
                }
                _ = &mut drop_rx => {
                    break;
                }
                msg = channel.wait() => {
                    match msg {
                        Some(russh::ChannelMsg::Data { data }) => {
                            let write_res = tokio::select! {
                                biased;
                                _ = &mut close_wait => {
                                    explicit_close = true;
                                    break;
                                }
                                _ = &mut drop_rx => break,
                                r = rx_write.write_all(&data) => r,
                            };
                            if write_res.is_err() {
                                break;
                            }
                        }
                        Some(russh::ChannelMsg::Eof) => {
                            peer_eof.store(true, Ordering::Release);
                            eof_notify.notify_waiters();
                            break;
                        }
                        Some(russh::ChannelMsg::Close) | None => {
                            peer_closed = true;
                            peer_eof.store(true, Ordering::Release);
                            eof_notify.notify_waiters();
                            break;
                        }
                        _ => {}
                    }
                }
            }
        }
        drop(rx_write);
        if !peer_closed {
            let _ = tokio::time::timeout(Duration::from_millis(200), channel.eof()).await;
            if explicit_close {
                // 短暂有界排空对端 Close，若对端保留半开则立即显式发送 CHANNEL_CLOSE 释放名额。
                let drain_deadline = tokio::time::Instant::now() + Duration::from_millis(120);
                while let Ok(Some(msg)) = tokio::time::timeout_at(drain_deadline, channel.wait()).await {
                    if matches!(msg, russh::ChannelMsg::Close) {
                        peer_closed = true;
                        break;
                    }
                }
            }
            if !peer_closed {
                match tokio::time::timeout(Duration::from_millis(500), channel.close()).await {
                    Ok(Ok(())) | Ok(Err(_)) | Err(_) => {}
                }
            }
        }
        let _ = done_tx.send(());
    });

    (
        SftpChannelStream {
            reader,
            writer,
            _drop_guard: drop_tx,
        },
        (close_notify, done_rx),
    )
}

async fn close_sftp_channel_pair(pair: SftpClosePair) {
    let (notify, done_rx) = pair;
    notify.notify_one();
    let _ = tokio::time::timeout(Duration::from_millis(800), done_rx).await;
}

enum SftpNegotiateError {
    QuotaRejected(String),
    SubsystemRejected(String),
    Other(String),
}

impl SftpNegotiateError {
    fn into_message(self) -> String {
        match self {
            Self::QuotaRejected(m) | Self::SubsystemRejected(m) | Self::Other(m) => m,
        }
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
            close_cached_sftp_with_channel(sftp, false).await;
        }
    }

    /// 按连接代次条件失效 SFTP 缓存的语义别名（供变更操作在通道异常时只清理原代次通道）。
    pub async fn forget_sftp_if_epoch(&self, session_id: &str, epoch: u64) {
        self.forget_sftp_for(session_id, epoch).await;
    }

    /// 仅当缓存条目仍属于 `epoch` 且指向同一个 `SftpSession` 实例（`Arc::ptr_eq`）时移除并关闭。
    /// 防止同连接代次内其他请求已重建新 SFTP 通道后，旧请求的迟到超时/报错误删新通道；
    /// 并持同代协商闸门直到显式 `CHANNEL_CLOSE` 完成，确保并发重连者不会抢在旧通道关闭前撞上 1-channel 配额。
    pub async fn forget_sftp_if_match(
        &self,
        session_id: &str,
        epoch: u64,
        target: &Arc<russh_sftp::client::SftpSession>,
    ) {
        let matches = {
            let cache = self.sftp_sessions.lock().await;
            matches!(
                cache.get(session_id),
                Some((cached_epoch, cached_sftp))
                    if *cached_epoch == epoch && Arc::ptr_eq(cached_sftp, target)
            )
        };
        if !matches {
            return;
        }
        let lock = self.open_lock_for(session_id, epoch);
        let _evicting = lock.lock().await;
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
            close_cached_sftp_with_channel(sftp, true).await;
        }
    }

    /// 丢弃指定会话的 SFTP 缓存,但只当它仍属于 `epoch` 这一代时。
    ///
    /// 代次校验不能省:回收旧会话与新一代建连/预热可以并发,无条件 remove 会把
    /// 新代刚协商好的通道从缓存里抹掉(下一位用户再协商一次,旧 Arc 还被别人用着),
    /// 既浪费一个通道也不再有统一收口。
    pub async fn forget_sftp_for(&self, session_id: &str, epoch: u64) {
        // 先移出缓存通道，再回收协商闸门，避免并发 `forget_sftp_if_match` 读到旧缓存后为已断开会话重建强锁。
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
        self.reclaim_open_lock_for(session_id, epoch);
        // 关闭在锁外做:SFTP close 要等对端确认,不能持缓存锁。
        if let Some(sftp) = removed {
            close_cached_sftp_with_channel(sftp, true).await;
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
        drop(locks);
        let service_key = self as *const Self as usize;
        let mut stale = stale_epoch_locks().lock().unwrap_or_else(|e| e.into_inner());
        stale.remove(&(service_key, session_id.to_string(), epoch));
        stale.retain(|_, w| w.strong_count() > 0);
    }

    /// 取/建该会话在指定代次上的协商闸门。
    ///
    /// 代次前进时换新闸门（避免新一代排在旧代慢握手后面）；
    /// 若表里已登记更新代次（`*cached > epoch`），绝不覆写新代闸门，转由按 `(sid, epoch)`
    /// 隔离的弱引用表提供旧代独立闸门，杜绝迟到 `forget_sftp_if_match(old_epoch)` 挤掉新代锁。
    fn open_lock_for(&self, session_id: &str, epoch: u64) -> Arc<AsyncMutex<()>> {
        let mut locks = self.sftp_open_locks.lock().unwrap();
        if let Some((cached, lock)) = locks.get(session_id) {
            if *cached == epoch {
                return lock.clone();
            }
            if *cached > epoch {
                drop(locks);
                let key = (self as *const Self as usize, session_id.to_string(), epoch);
                let mut stale = stale_epoch_locks().lock().unwrap_or_else(|e| e.into_inner());
                stale.retain(|_, w| w.strong_count() > 0);
                if let Some(existing) = stale.get(&key).and_then(Weak::upgrade) {
                    return existing;
                }
                let fresh = Arc::new(AsyncMutex::new(()));
                stale.insert(key, Arc::downgrade(&fresh));
                return fresh;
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

    /// 绑定指定连接代次 `expected_epoch` 查询主机摘要（user@host:port），
    /// 消除断点续传校验中 `session_summary` 跨重连换代的竞态窗口。
    pub async fn session_summary_for_epoch(
        &self,
        session_id: &str,
        expected_epoch: u64,
    ) -> Result<String, String> {
        let sessions = self.sessions.lock().await;
        let s = sessions
            .get(session_id)
            .filter(|s| s.is_transport_alive())
            .ok_or_else(|| "会话不存在或已断开".to_string())?;
        if s.epoch != expected_epoch {
            return Err("会话连接已换代，取消续传".into());
        }
        let summary = crate::session_meta::host_summary_of(&s.host);
        if summary.is_empty() {
            return Err("会话主机摘要缺失，无法校验断点".into());
        }
        Ok(summary)
    }

    /// 退避等待：同时监听取消标志与本代 SSH 连接断开/换代信号，连接已死时立即中止退避。
    /// 返回 `Ok(true)` = 退避完成，`Ok(false)` = 收到取消，`Err(())` = 会话断开或换代。
    pub(crate) async fn wait_backoff_or_disconnect(
        &self,
        session_id: &str,
        expected_epoch: u64,
        duration: Duration,
        cancel: Option<&Arc<AtomicBool>>,
    ) -> Result<bool, ()> {
        let session = {
            let sessions = self.sessions.lock().await;
            sessions
                .get(session_id)
                .filter(|s| s.is_transport_alive() && s.epoch == expected_epoch)
                .cloned()
        };
        let Some(session) = session else {
            return Err(());
        };
        let deadline = tokio::time::Instant::now() + duration;
        loop {
            if cancel.is_some_and(|c| c.load(Ordering::Acquire)) {
                return Ok(false);
            }
            if !session.is_transport_alive()
                || self.live_epoch(session_id).await != Some(expected_epoch)
            {
                return Err(());
            }
            let now = tokio::time::Instant::now();
            if now >= deadline {
                return Ok(true);
            }
            let step = (deadline - now).min(Duration::from_millis(50));
            session.disconnect_signal.wait_or_timeout(step).await;
        }
    }

    /// 为大文件下载开启独立的专用 SFTP 通道（不入控制缓存、不阻塞列目录/编辑）。
    /// 返回 `(sftp, close_pair)`：`close_pair == Some(...)` 为专用通道（收尾需显式触发 `CHANNEL_CLOSE`）；
    /// `None` 表示服务端因 `AdministrativelyProhibited`/`ResourceShortage`/子系统拒绝已回退至共享缓存通道。
    pub(crate) async fn open_dedicated_sftp_for_epoch(
        &self,
        session_id: &str,
        expected_epoch: u64,
    ) -> Result<(Arc<russh_sftp::client::SftpSession>, Option<SftpClosePair>), String> {
        let deadline = tokio::time::Instant::now() + super::SFTP_NEGOTIATE_TIMEOUT;
        let session = {
            let sessions = self.sessions.lock().await;
            let s = sessions
                .get(session_id)
                .filter(|s| s.is_transport_alive())
                .ok_or("会话不存在或已断开")?;
            if s.epoch != expected_epoch {
                return Err("会话连接已换代，取消重试".into());
            }
            s.clone()
        };
        match self.negotiate_sftp_channel(&session, deadline).await {
            Ok((sftp, close_pair, mut unpublished)) => {
                if self.live_epoch(session_id).await != Some(expected_epoch) {
                    let _ = tokio::time::timeout(super::SFTP_CLOSE_TIMEOUT, sftp.close()).await;
                    close_sftp_channel_pair(close_pair).await;
                    unpublished.0 = None;
                    return Err("会话连接已变化,请重试".into());
                }
                unpublished.0 = None;
                Ok((sftp, Some(close_pair)))
            }
            Err(SftpNegotiateError::QuotaRejected(_))
            | Err(SftpNegotiateError::SubsystemRejected(_)) => {
                let shared = self.open_sftp_for_epoch(session_id, expected_epoch).await?;
                Ok((shared, None))
            }
            Err(e) => Err(e.into_message()),
        }
    }

    async fn open_sftp_channel_typed(
        session: &Arc<Session>,
        deadline: tokio::time::Instant,
    ) -> Result<super::exec::PendingChannel, SftpNegotiateError> {
        let open_res = match Self::open_session_channel(session, Some(deadline)).await {
            Ok(ch) => Ok(ch),
            Err(OpenChannelError::Failed(e)) if is_admin_prohibited(&e) => {
                if session.yield_ping_quota().await {
                    Self::open_session_channel(session, Some(deadline)).await
                } else {
                    Err(OpenChannelError::Failed(e))
                }
            }
            Err(e) => Err(e),
        };
        match open_res {
            Ok(ch) => Ok(ch),
            Err(
                OpenChannelError::CallerTimeout
                | OpenChannelError::TransportTimeout
                | OpenChannelError::LockTimeout,
            ) => Err(SftpNegotiateError::Other(OPEN_CHANNEL_TIMEOUT_MSG.to_string())),
            Err(OpenChannelError::Failed(e)) => {
                let is_quota = matches!(
                    e,
                    russh::Error::ChannelOpenFailure(
                        russh::ChannelOpenFailure::AdministrativelyProhibited
                            | russh::ChannelOpenFailure::ResourceShortage
                    )
                );
                let msg = channel_open_error(&e);
                if is_quota {
                    Err(SftpNegotiateError::QuotaRejected(msg))
                } else {
                    Err(SftpNegotiateError::Other(msg))
                }
            }
        }
    }

    async fn negotiate_sftp_channel(
        &self,
        session: &Arc<Session>,
        deadline: tokio::time::Instant,
    ) -> Result<
        (
            Arc<russh_sftp::client::SftpSession>,
            SftpClosePair,
            UnpublishedSftp,
        ),
        SftpNegotiateError,
    > {
        // 通道协商(channel_open + 子系统确认 + SFTP 握手)在高 RTT 下要好几个往返,
        // 与 exec 同理:取 Handle 副本后立刻放锁,不阻塞终端输入/输出。
        let mut channel = Self::open_sftp_channel_typed(session, deadline).await?;
        match tokio::time::timeout_at(
            deadline,
            channel.channel_mut().request_subsystem(true, "sftp"),
        )
        .await
        {
            Ok(Ok(())) => {}
            Ok(Err(e)) => {
                return Err(SftpNegotiateError::Other(format!(
                    "请求 sftp 子系统失败: {}",
                    e
                )));
            }
            Err(_) => return Err(SftpNegotiateError::Other("打开 SFTP 通道超时".into())),
        }
        // 显式等待远端 CHANNEL_SUCCESS / CHANNEL_FAILURE，避免子系统拒绝被静默吞掉。
        loop {
            match tokio::time::timeout_at(deadline, channel.channel_mut().wait()).await {
                Ok(Some(russh::ChannelMsg::Success)) => break,
                Ok(Some(russh::ChannelMsg::Failure)) => {
                    // PendingChannel drop 会异步发送 eof + close 释放该 SSH 通道名额。
                    return Err(SftpNegotiateError::SubsystemRejected(
                        "远端拒绝启动 sftp 子系统".into(),
                    ));
                }
                Ok(Some(russh::ChannelMsg::Eof))
                | Ok(Some(russh::ChannelMsg::Close))
                | Ok(None) => {
                    return Err(SftpNegotiateError::Other(
                        "打开 SFTP 通道失败: 对端关闭了 SFTP 通道".into(),
                    ));
                }
                Ok(Some(_)) => continue,
                Err(_) => return Err(SftpNegotiateError::Other("打开 SFTP 通道超时".into())),
            }
        }
        let mut unpublished = UnpublishedSftp(Some(session.clone()));
        let peer_eof = Arc::new(AtomicBool::new(false));
        let eof_notify = Arc::new(tokio::sync::Notify::new());
        let (stream, close_pair) =
            build_sftp_channel_bridge(channel.take(), peer_eof.clone(), eof_notify.clone());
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
                    if peer_eof.load(Ordering::Acquire)
                        || !matches!(e, russh_sftp::client::error::Error::Timeout)
                    {
                        unpublished.0 = None;
                    }
                    close_sftp_channel_pair(close_pair).await;
                    return Err(SftpNegotiateError::Other(format!("打开 SFTP 通道失败: {}", e)));
                }
                Err(_) => {
                    if peer_eof.load(Ordering::Acquire) {
                        unpublished.0 = None;
                    }
                    close_sftp_channel_pair(close_pair).await;
                    return Err(SftpNegotiateError::Other("打开 SFTP 通道超时".into()));
                }
            },
            _ = eof_wait => {
                unpublished.0 = None;
                close_sftp_channel_pair(close_pair).await;
                return Err(SftpNegotiateError::Other("打开 SFTP 通道失败: 对端关闭了 SFTP 通道".into()));
            }
        };
        // 库默认单请求 10s 超时,对高 RTT 链路(新加坡等)偏紧:放宽到 30s。
        sftp.set_timeout(30);
        Ok((sftp, close_pair, unpublished))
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
        let (sftp, close_pair, mut unpublished) = self
            .negotiate_sftp_channel(&session, deadline)
            .await
            .map_err(SftpNegotiateError::into_message)?;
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
                let _ = tokio::time::timeout(super::SFTP_CLOSE_TIMEOUT, sftp.close()).await;
                close_sftp_channel_pair(close_pair).await;
                unpublished.0 = None;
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
            register_shared_sftp_closer(&sftp, close_pair);
            cache.insert(session_id.to_string(), (epoch, sftp.clone()));
            unpublished.0 = None;
        }
        if let Some(old) = stale {
            close_cached_sftp_with_channel(old, false).await;
        }
        Ok((epoch, sftp))
    }
}

#[cfg(test)]
mod sftp_pool_tests {
    #[test]
    fn typed_channel_open_failure_classifies_resource_shortage_and_admin_prohibited() {
        let classify = |err: russh::Error| {
            matches!(
                err,
                russh::Error::ChannelOpenFailure(
                    russh::ChannelOpenFailure::AdministrativelyProhibited
                        | russh::ChannelOpenFailure::ResourceShortage
                )
            )
        };
        assert!(classify(russh::Error::ChannelOpenFailure(
            russh::ChannelOpenFailure::ResourceShortage
        )));
        assert!(classify(russh::Error::ChannelOpenFailure(
            russh::ChannelOpenFailure::AdministrativelyProhibited
        )));
        assert!(!classify(russh::Error::ChannelOpenFailure(
            russh::ChannelOpenFailure::ConnectFailed
        )));
    }

    #[test]
    fn late_old_epoch_open_lock_never_clobbers_new_epoch_lock() {
        let dir = std::env::temp_dir().join(format!(
            "nb-open-lock-epoch-{}",
            std::process::id()
        ));
        let store = std::sync::Arc::new(crate::config::Store::load_plain(dir));
        let ssh = super::SshService::new(store, Default::default());
        let lock_new = ssh.open_lock_for("sid-epoch-race", 20);
        let lock_old_a = ssh.open_lock_for("sid-epoch-race", 10);
        let lock_old_b = ssh.open_lock_for("sid-epoch-race", 10);
        assert!(
            !std::sync::Arc::ptr_eq(&lock_new, &lock_old_a),
            "旧代次闸门必须与新代次闸门隔离"
        );
        assert!(
            std::sync::Arc::ptr_eq(&lock_old_a, &lock_old_b),
            "同旧代次的并发回收应复用同一把隔离锁"
        );
        let lock_new_again = ssh.open_lock_for("sid-epoch-race", 20);
        assert!(
            std::sync::Arc::ptr_eq(&lock_new, &lock_new_again),
            "迟到旧代次调用绝不可覆写新代次已登记的协商闸门"
        );
        ssh.reclaim_open_lock_for("sid-epoch-race", 10);
        assert!(std::sync::Arc::ptr_eq(
            &lock_new,
            &ssh.open_lock_for("sid-epoch-race", 20)
        ));
    }
}
