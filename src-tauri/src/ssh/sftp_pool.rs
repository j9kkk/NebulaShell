// SFTP 通道缓存:按会话代次复用连接、协商互斥去重与失效清理。
// 锁序严格为 `sessions` → `sftp_sessions`,且显式关闭通道在释放全部锁之后。
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tokio::sync::Mutex as AsyncMutex;

use super::exec::shut_down_channel;
use super::handler::BoxStream;
use super::SshService;

impl SshService {
    /// 丢弃指定会话的 SFTP 缓存(连接被替换/回收/断开时调用)
    pub async fn forget_sftp(&self, session_id: &str) {
        self.sftp_sessions.lock().await.remove(session_id);
        self.sftp_open_locks.lock().unwrap().remove(session_id);
    }

    /// 命中且代次仍一致的缓存通道;不一致(被重连/替换)视为未命中。
    pub(crate) async fn cached_sftp(
        &self,
        session_id: &str,
    ) -> Option<Arc<russh_sftp::client::SftpSession>> {
        // 统一锁顺序:先 `sessions` 后 `sftp_sessions`(与 open_sftp 的入缓存路径
        // 和 disconnect 一致),绝不能用 join! 同时拿两把锁 —— 两处顺序相反会 AB-BA 死锁。
        let sessions = self.sessions.lock().await;
        let current = sessions
            .get(session_id)
            .filter(|s| s.alive.load(Ordering::Relaxed))
            .map(|s| s.epoch)?;
        let cache = self.sftp_sessions.lock().await;
        let (epoch, s) = cache.get(session_id)?;
        (current == *epoch).then(|| s.clone())
    }

    /// 取该会话的 SFTP 通道(优先复用缓存)。
    ///
    /// 旧实现每次调用都新开通道 + 子系统协商;文件面板的每次列目录/上传/下载
    /// 都走这里,按 sessionId 复用可省掉反复协商的往返与通道开销。
    /// 缓存携带连接代次:命中时校验会话仍存活且代次一致(协商期间连接被
    /// 重连/替换的旧通道不得重新入缓存),不一致即丢弃重建。
    /// 连接失效时缓存由 forget_sftp 清理。
    /// 同会话并发未命中由协商锁去重:连接预热与首次列目录同时到达时,
    /// 只有持锁者真正协商,其余等锁后直接命中缓存。
    pub async fn open_sftp(
        &self,
        session_id: &str,
    ) -> Result<Arc<russh_sftp::client::SftpSession>, String> {
        if let Some(s) = self.cached_sftp(session_id).await {
            return Ok(s);
        }
        let lock = {
            let mut locks = self.sftp_open_locks.lock().unwrap();
            locks
                .entry(session_id.to_string())
                .or_insert_with(|| Arc::new(AsyncMutex::new(())))
                .clone()
        };
        let _negotiating = lock.lock().await;
        if let Some(s) = self.cached_sftp(session_id).await {
            return Ok(s);
        }
        // 通道协商(channel_open + 子系统 + SFTP 握手)在高 RTT 下要好几个往返,
        // 与 exec 同理:取 Handle 副本后立刻放锁,不阻塞终端输入/输出。
        // epoch 必须在取 Handle 的同一临界区内捕获,后续校验才有意义。
        let (session, epoch) = {
            let sessions = self.sessions.lock().await;
            let s = sessions.get(session_id).ok_or("会话不存在或已断开")?;
            if !s.alive.load(Ordering::Relaxed) {
                return Err("会话不存在或已断开".into());
            }
            (s.clone(), s.epoch)
        };
        let sftp = {
            // 与业务 exec 同一条开通道路径:配额打满时让路(关掉常驻探活)再试一次。
            let channel = Self::open_exec_channel(&session, None).await?;
            if let Err(e) = channel.request_subsystem(true, "sftp").await {
                // 通道已开成功,子系统被拒:显式关掉,别把名额留在服务端。
                shut_down_channel(&channel).await;
                return Err(format!("请求 sftp 子系统失败: {}", e));
            }
            let stream: BoxStream = Box::new(channel.into_stream());
            // 握手阶段通道已经交给 stream 持有,失败时无法再单独 close(见
            // Channel::into_stream 消费语义);SFTP 握手失败极少见,且调用方会
            // 重连重建会话。
            Arc::new(
                russh_sftp::client::SftpSession::new(stream)
                    .await
                    .map_err(|e| format!("打开 SFTP 通道失败: {}", e))?,
            )
        };
        // 库默认单请求 10s 超时,对高 RTT 链路(新加坡等)偏紧:一次网络抖动
        // 即报 "Timeout"。放宽到 30s,大文件并发分段下载(见 sftp::download)
        // 已保证单点慢不拖垮整体。
        sftp.set_timeout(30);
        // 入缓存前校验代次:先拿 sessions 再拿 sftp_sessions(统一锁顺序)。
        // 协商期间连接被替换/断开:这条通道挂在废弃的 SSH 连接上,直接报错,
        // 让调用方(及下一轮调用)重建,绝不入缓存;关闭动作必须在释放全部锁之后。
        let mut cache = {
            let sessions = self.sessions.lock().await;
            let current = sessions
                .get(session_id)
                .filter(|s| s.alive.load(Ordering::Relaxed))
                .map(|s| s.epoch);
            if current != Some(epoch) {
                drop(sessions);
                let _ = sftp.close().await;
                return Err("会话连接已变化,请重试".into());
            }
            let cache = self.sftp_sessions.lock().await;
            // sessions 先于 sftp_sessions 获取,drop 顺序随意;这里显式释放 sessions
            // 避免持锁进入后续逻辑。
            drop(sessions);
            cache
        };
        Ok(cache
            .entry(session_id.to_string())
            .and_modify(|(e, _)| *e = epoch)
            .or_insert((epoch, sftp))
            .1
            .clone())
    }
}
