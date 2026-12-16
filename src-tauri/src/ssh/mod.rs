// SSH 会话服务(russh 实现):密码/私钥/键盘交互认证、跳板链、shell 数据泵、exec、resize、TOFU 指纹。
//
// 原单文件 ssh.rs 已按职责拆为 ssh/ 目录:
// - mod.rs         SshService 定义与公开门面、pub 类型转发导出;
// - handler.rs     SshHandler、TOFU 指纹确认、连接错误归一、通道拒绝诊断与远端端口转发回调;
// - session.rs     Session / SessionKind / PendingGuard、代次(epoch)与断开回收流程;
// - connect.rs     连接建立、认证、跳板链(JumpHost)、直连隧道与 shell 输出泵;
// - exec.rs        exec / ExecChannel / BoundedOutput、UTF-8 流式安全截断;
// - sftp_pool.rs   SFTP 通道缓存、协商去重与失效清理(先 sessions 后 sftp_sessions 锁序);
// - probe.rs       PingChannel、配额让路、延迟探活与 cwd 探测;
// - tests.rs       lifecycle_tests 内联单测;
// - tests_probe/   session_kind_tests 内联单测(fixtures.rs mock sshd + kind/probe/quota 三组用例)。
mod connect;
mod exec;
mod handler;
mod probe;
mod session;
mod sftp_pool;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod tests_probe;

#[cfg(test)]
pub(crate) use exec::take_utf8;
pub use exec::{ExecChannel, ExecEvent};
#[cfg(test)]
pub(crate) use handler::{connect_err, fp_digest, fp_matches, fp_mismatch_error};
pub use handler::{
    AsyncReadWrite, BoxStream, FpMismatch, HandlerError, RemoteForward, RemoteTargets, SshHandler,
    EXEC_TIMEOUT_MSG, OPEN_CHANNEL_TIMEOUT_MSG,
};
pub use probe::{PingChannel, PING_ECHO_CMD};
#[cfg(test)]
pub(crate) use session::pump_exit_reason;
pub use session::{Session, SessionKind};

use russh::client::Handle;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tokio::sync::Mutex as AsyncMutex;

use crate::session_meta::Endpoint;

use session::PendingConnection;

// Dropping a setup future must close every already-open transport: russh Handle::drop
// does not disconnect. This guard also covers errors midway through a jump chain.
#[derive(Default)]
pub struct SetupHandles(pub Vec<Handle<SshHandler>>);
impl SetupHandles {
    pub fn take(&mut self) -> Vec<Handle<SshHandler>> {
        std::mem::take(&mut self.0)
    }
}
impl Drop for SetupHandles {
    fn drop(&mut self) {
        let handles = std::mem::take(&mut self.0);
        if !handles.is_empty() {
            tokio::spawn(async move {
                for handle in handles {
                    let _ = handle
                        .disconnect(russh::Disconnect::ByApplication, "", "en")
                        .await;
                }
            });
        }
    }
}

pub struct SshService {
    /// 值为 Arc<Session>:write/resize/exec 等热路径只从表里克隆句柄副本即放锁,
    /// 数据泵持有同代 Arc 做存活判断,均不长期占用这张表。
    pub sessions: AsyncMutex<std::collections::HashMap<String, Arc<Session>>>,
    pending: AsyncMutex<HashMap<String, Arc<PendingConnection>>>,
    /// 按 sessionId 缓存的 SFTP 会话(值含建立该通道时的连接代次)。
    ///
    /// 每次 SFTP 操作都新开一条通道要付"channel_open_session + sftp 子系统协商"
    /// 的往返成本;文件面板的每次列目录/上传/下载都会用到它。
    /// 连接被替换/回收/断开时必须清理,否则残留通道挂在已废弃的 SSH 连接上。
    pub sftp_sessions:
        AsyncMutex<std::collections::HashMap<String, (u64, Arc<russh_sftp::client::SftpSession>)>>,
    /// 按 sessionId 的协商互斥:open_sftp 缓存未命中后先取本会话的锁再协商。
    /// 连接预热(连接成功即后台 open_sftp)与首个 sftp:list 并发未命中时,
    /// 只有持锁者真正协商,其余等锁后直接命中缓存,不会各开一条通道。
    /// 外层 std Mutex 只保护表本身;内层锁跨 await 持有。
    sftp_open_locks: std::sync::Mutex<HashMap<String, Arc<AsyncMutex<()>>>>,
    /// AiLink 轻量延迟探活任务,按 sessionId 一台一条,值里带上登记时的连接代次。
    ///
    /// 与 `AppState::monitors` 同理:JoinHandle 被 drop 只是解绑、不取消,
    /// 自动重连时若直接覆盖,旧循环会继续跑满整轮(15s)才因为 alive=false 退出。
    /// 重连顶替必须先 abort 旧的,再挂新的。
    ///
    /// 代次不能省:旧代际的收尾(reclaim_session / PendingGuard)可能在重连建好
    /// 新代际之后才跑到这里,无条件 remove+abort 会杀掉新代际正在跑的循环。
    latency_probes: std::sync::Mutex<HashMap<String, (u64, tauri::async_runtime::JoinHandle<()>)>>,
    pub store: Arc<crate::config::Store>,
    pub remote_targets: RemoteTargets,
}

impl SshService {
    pub fn new(store: Arc<crate::config::Store>, remote_targets: RemoteTargets) -> Self {
        SshService {
            sessions: AsyncMutex::new(std::collections::HashMap::new()),
            pending: AsyncMutex::new(HashMap::new()),
            sftp_sessions: AsyncMutex::new(std::collections::HashMap::new()),
            sftp_open_locks: std::sync::Mutex::new(HashMap::new()),
            latency_probes: std::sync::Mutex::new(HashMap::new()),
            store,
            remote_targets,
        }
    }

    pub fn clone_shared(&self) -> Arc<Self> {
        Arc::new(SshService {
            sessions: AsyncMutex::new(std::collections::HashMap::new()),
            pending: AsyncMutex::new(HashMap::new()),
            sftp_sessions: AsyncMutex::new(std::collections::HashMap::new()),
            sftp_open_locks: std::sync::Mutex::new(HashMap::new()),
            latency_probes: std::sync::Mutex::new(HashMap::new()),
            store: self.store.clone(),
            remote_targets: self.remote_targets.clone(),
        })
    }

    /// 文件面板/传输任务使用的端点描述:代次 + 展示名 + 主机摘要。
    pub async fn session_endpoint(&self, session_id: &str) -> Option<Endpoint> {
        let sessions = self.sessions.lock().await;
        let s = sessions.get(session_id)?;
        if !s.alive.load(Ordering::Relaxed) {
            return None;
        }
        Some(Endpoint {
            session_id: session_id.to_string(),
            epoch: s.epoch,
            label: crate::session_meta::label_of(&s.host),
            summary: crate::session_meta::host_summary_of(&s.host),
        })
    }

    /// 已连接会话的主机摘要(user@host:port),清理台账按它配对。
    pub async fn session_summary(&self, session_id: &str) -> Option<String> {
        let sessions = self.sessions.lock().await;
        sessions
            .get(session_id)
            .filter(|s| s.alive.load(Ordering::Relaxed))
            .map(|s| crate::session_meta::host_summary_of(&s.host))
    }

    /// 同主机 SSH 隧道的默认 SSH 端口（目标主机自身监听 22）。
    pub const SAME_HOST_SSH_PORT: u16 = 22;

    /// 经目标主机自身 SSH（默认 22 端口）建立到其本机 `dest_port` 的
    /// `direct_tcpip` 加密隧道。
    ///
    /// 用于 VNC 勾选 `vncSshTunnel` 但未配跳板机的场景（RFB 协议无传输层加密）：
    /// 用同一主机凭据完成 SSH 认证后直连 `127.0.0.1:dest_port`；SSH 不可达或
    /// 认证失败直接返回错误，绝不降级明文 TCP。
    pub async fn open_same_host_tunnel(
        &self,
        host_full: &Value,
        dest_port: u16,
    ) -> Result<(BoxStream, SetupHandles), String> {
        self.open_same_host_tunnel_on(host_full, dest_port, Self::SAME_HOST_SSH_PORT)
            .await
    }

    /// 同 [`open_same_host_tunnel`](Self::open_same_host_tunnel)，可指定 SSH 端口
    ///（单测注入 mock sshd 端口；生产一律走 22）。
    pub async fn open_same_host_tunnel_on(
        &self,
        host_full: &Value,
        dest_port: u16,
        ssh_port: u16,
    ) -> Result<(BoxStream, SetupHandles), String> {
        let host_addr = host_full["host"].as_str().unwrap_or("").trim();
        if host_addr.is_empty() {
            return Err("未配置目标主机地址".into());
        }
        // connect_one 以 host["port"] 作为 SSH 端口；这里不能改原主机配置里的
        // VNC 端口，构造一份只替换端口的副本。
        let mut ssh_host = host_full.clone();
        ssh_host["port"] = json!(ssh_port);
        let handle = self
            .connect_one(self.store.clone(), &ssh_host, None)
            .await
            .map_err(|e| format!("同主机 SSH 隧道 {}:{} 失败: {}", host_addr, ssh_port, e))?;
        let mut setup = SetupHandles::default();
        setup.0.push(handle);
        let ch = setup
            .0
            .last()
            .unwrap()
            .channel_open_direct_tcpip("127.0.0.1", u32::from(dest_port), "127.0.0.1", 0)
            .await
            .map_err(|e| format!("同主机 SSH 隧道建立直连失败: {}", e))?;
        Ok((Box::new(ch.into_stream()), setup))
    }

    pub async fn session_host_id(&self, session_id: &str) -> Option<String> {
        let sessions = self.sessions.lock().await;
        sessions
            .get(session_id)
            .map(|s| s.host["id"].as_str().unwrap_or("").to_string())
    }
}
