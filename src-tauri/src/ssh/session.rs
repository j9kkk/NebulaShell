// SSH 会话模型与生命周期:Session / SessionKind / PendingGuard、代次(epoch)、断开回收。
use russh::client::Handle;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use crate::events::emit_evt;
use crate::state::record_session_event;

use super::handler::SshHandler;
use super::page::PageBinding;
use super::probe::PingChannel;
use super::SshService;

/// 判断会话是否仍是当前代(旧泵退出前避免误动新会话)。
/// 只读会话自持的 alive 标记,不锁全局会话表 —— 这张表同时被 exec(监控探针
/// 全程持有)、write、resize 抢占,数据泵热路径上再排一次队会把高 RTT 链路上
/// 每 3 秒一次的探针放大成"输入/输出周期性冻结"。
pub(super) fn is_alive(session: &Session) -> bool {
    session.alive.load(Ordering::Relaxed)
}

/// 会话日志的断开原因文案(与 ssh:status 载荷对应)。
pub(crate) fn pump_exit_reason(st: &serde_json::Value) -> String {
    match st["state"].as_str() {
        Some("exited") => match st.get("code") {
            Some(code) => format!("远端会话已退出（退出码 {}）", code),
            None => "远端会话被信号终止".into(),
        },
        _ => "网络中断".into(),
    }
}

/// 彻底关闭一个会话:断开跳板链与主连接。
///
/// 必须显式调用:russh 的 `Handle::drop` 只打一条 debug 日志,**不会**关闭连接。
/// 被替换或被遗弃的会话若只靠 drop,会一直占着 TCP 连接与通道接收窗口。
///
/// 分两步,顺序不能反:
/// 1. **有界优雅**:整段(含跳板)只给 [`super::GRACEFUL_CLOSE_BUDGET`]。拿不到
///    Handle 的读锁(有 `tcpip_forward` 正持写锁)或对端不回应就立刻放弃;
/// 2. **无条件强关**:fd 副本 `shutdown(Both)`。评审 #4 的复现正是「第 1 步超时后
///    什么都没发生」—— 会话表已摘除、断开了 ~15s,服务端 TCP 还活着。
pub(super) async fn shut_down_session(session: Arc<Session>) {
    struct CloseOnDrop(Arc<Session>);
    impl Drop for CloseOnDrop {
        fn drop(&mut self) {
            self.0.kill_transport();
        }
    }
    let guard = CloseOnDrop(session);
    let _ = tokio::time::timeout(super::GRACEFUL_CLOSE_BUDGET, graceful_close(&guard.0)).await;
}

/// 尽力发一条 `SSH_MSG_DISCONNECT` 并等对端收尾。每一跳各带短超时。
async fn graceful_close(session: &Session) {
    for j in &session.jump_handles {
        let _ = tokio::time::timeout(
            super::TRANSPORT_DISCONNECT_TIMEOUT,
            j.disconnect(russh::Disconnect::ByApplication, "", "en"),
        )
        .await;
    }
    // 读锁:关闭只需要 &Handle,不该和「开通道」的读锁互斥,更不能因为有人在
    // 等 `tcpip_forward` 的写锁而永久排在后面。
    if let Ok(handle) = tokio::time::timeout(super::HANDLE_LOCK_WAIT, session.handle.read()).await {
        let _ = tokio::time::timeout(
            super::TRANSPORT_DISCONNECT_TIMEOUT,
            handle.disconnect(russh::Disconnect::ByApplication, "", "en"),
        )
        .await;
    }
}

/// 退役一代会话(同 SID 替换):缓存与协商登记按代次回收 + 有界断开。
///
/// 调用点必须**先**同步强关旧代传输(见 connect::connect_pending),这里负责
/// 剩下的收尾 —— 它跑在独立任务里,调用方被取消也不会漏。
impl SshService {
    pub(super) async fn retire_session(&self, session_id: String, session: Arc<Session>) {
        let epoch = session.epoch;
        shut_down_session(session).await;
        self.forget_sftp_for(&session_id, epoch).await;
    }
}

/// 从会话表回收"这一代"连接:表里仍是同一个 Arc 时才移除并显式断开。
/// 返回 false 表示已被重连替换或已被别的路径回收,调用方不要再推送断连状态。
pub(super) async fn reclaim_session(
    service: &SshService,
    session_id: &str,
    session: &Arc<Session>,
) -> bool {
    let removed = {
        let mut sessions = service.sessions.lock().await;
        match sessions.get(session_id) {
            Some(current) if Arc::ptr_eq(current, session) => sessions.remove(session_id),
            _ => None,
        }
    };
    let Some(removed) = removed else {
        return false;
    };
    removed.alive.store(false, Ordering::Relaxed);
    crate::ai_tools::hostinfo::clear_session_cache(session_id);
    // 只回收这一代的探活:`.await` 期间同 sessionId 可能已经重连出新一代并挂上
    // 自己的循环,按 epoch 匹配才不会误杀新代际、也不留下死会话的句柄。
    service.stop_latency_probe_for(session_id, removed.epoch);
    let epoch = removed.epoch;
    shut_down_session(removed).await;
    service.forget_sftp_for(session_id, epoch).await;
    true
}

/// 无 PTY 会话的断连监控(内部通道专用)。
///
/// 终端会话的收尾挂在数据泵的 `channel.wait()` 上:通道关闭/连接断开时由它清表
/// 并推送 `ssh:status`。内部通道没有 shell 通道,也就没有这条收尾路径 —— 远端
/// 踢断、网络中断、keepalive 超时(8s × 6)都只表现为 russh 会话任务结束;没人
/// 盯着的话,会话会一直留在表里被 `exec`/`find_by_host` 命中,AiLink 也永远显示
/// 已连接。
///
/// 这里轮询 `Handle::is_closed()`(russh 会话任务结束时接收端关闭),500ms 一轮。
/// 用 try_lock:exec/转发经常正持着 Handle 开通道,监控不该和它们抢锁。
pub(super) fn watch_internal_transport<R: tauri::Runtime>(
    service: &Arc<SshService>,
    app: tauri::AppHandle<R>,
    session: Arc<Session>,
    session_id: String,
) {
    let service = Arc::clone(service);
    tokio::spawn(async move {
        loop {
            // 主动断开/被重连替换时 alive 已置 false,那条路径自己会清表并推送
            // 状态;这里退出,避免重复误报"网络中断"。
            if !is_alive(&session) {
                return;
            }
            let closed = session
                .handle
                .try_read()
                .map(|handle| handle.is_closed())
                .unwrap_or(false);
            if closed {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        }
        if !reclaim_session(&service, &session_id, &session).await {
            return;
        }
        // 探活任务的回收已经在 reclaim_session 里按代次做掉了(不能再在这里
        // 无条件停一次:那会杀掉重连后新代际的循环)。
        record_session_event(&app, &session_id, "连接已断开：网络中断");
        emit_evt(
            &app,
            "ssh:status",
            json!({ "sessionId": session_id, "state": "disconnected", "reason": "network" }),
        );
    });
}

#[derive(Default)]
pub(crate) struct PendingConnection {
    pub(super) cancelled: AtomicBool,
    pub(super) notify: tokio::sync::Notify,
    /// 已验签 AI 建连所属的主文档绑定;终端/Batch 无页面绑定(None)。
    pub(super) page: Option<PageBinding>,
    /// 命令层为该次建连登记的生命周期令牌:页面失效/定向断开/被替换时随
    /// `cancel()` 同步置位,只作用于这一代(新代有它自己的令牌)。
    pub(super) lifecycle: Option<Arc<AtomicBool>>,
}
impl PendingConnection {
    pub(super) fn new(page: Option<PageBinding>, lifecycle: Option<Arc<AtomicBool>>) -> Self {
        Self {
            cancelled: AtomicBool::new(false),
            notify: tokio::sync::Notify::new(),
            page,
            lifecycle,
        }
    }
    pub(super) fn page_binding(&self) -> Option<PageBinding> {
        self.page
    }
    pub(super) fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        if let Some(lifecycle) = &self.lifecycle {
            lifecycle.store(true, Ordering::Release);
        }
        self.notify.notify_one();
    }
    pub(super) fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }
    pub(super) async fn cancellation(&self) {
        // notify_one retains a permit when disconnect precedes this await.
        if !self.cancelled.load(Ordering::SeqCst) {
            self.notify.notified().await;
        }
    }
}

/// 会话类型:决定一条 SSH 连接占用哪些终端资源。
///
/// `AiLink`(AI 多主机链接)与 `Batch`(批量执行)在远端只跑 `exec`,没有交互
/// shell。它们与终端共用同一条建连路径,以前会白开一条 PTY + shell 通道:
/// 服务端多一个登录 shell 进程、多一个 100x30 的 pty,客户端多一条永远不会有人
/// 读输出的 `ssh:data` 泵。类型显式化之后,建连按它分流,端口转发按它只认终端。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionKind {
    Terminal,
    AiLink,
    Batch,
}

impl SessionKind {
    /// 唯一的判定来源:sessionId 前缀(`ailink-` 见 `src/modules/ai-links.js`,
    /// `batch-` 见批量执行;其余一律是终端)。
    pub fn from_session_id(sid: &str) -> Self {
        if sid.starts_with("ailink-") {
            Self::AiLink
        } else if sid.starts_with("batch-") {
            Self::Batch
        } else {
            Self::Terminal
        }
    }

    /// 内部通道:不申请 PTY/shell,不录日志、不采指标、不参与端口转发。
    pub fn is_internal(self) -> bool {
        matches!(self, Self::AiLink | Self::Batch)
    }

    /// `ssh:connect` 可显式声明类型(payload `"kind"`)。声明是**断言**,不是第二个
    /// 真值来源:与前缀不一致直接拒绝连接 —— 否则会出现"按终端建连、按内部通道
    /// 登记"的分裂状态(有 shell 泵却按内部处理,或者相反)。
    pub fn resolve(sid: &str, declared: Option<&str>) -> Result<Self, String> {
        let kind = Self::from_session_id(sid);
        let Some(declared) = declared else {
            return Ok(kind);
        };
        let wanted = match declared {
            "terminal" => Self::Terminal,
            "ailink" => Self::AiLink,
            "batch" => Self::Batch,
            other => return Err(format!("未知的会话类型: {}", other)),
        };
        if wanted != kind {
            return Err(format!("会话类型 {} 与 sessionId 前缀不一致", declared));
        }
        Ok(kind)
    }
}

pub struct Session {
    /// Handle 不可 Clone(内含 receiver);`tcpip_forward` 需要 `&mut`,其余方法
    /// 只要 `&self`(多个 AI exec 并发开通道是常态),故用 **读写锁** 共享:
    /// 开通道/exec/子系统/PING 全部走读锁,只有 `tcpip_forward` 走写锁。
    /// 以前用互斥锁,一条在途的 `channel_open_session`(服务端卡住不确认)会把
    /// 关闭路径、其他页面的 exec 以及探活一起堵死 —— 这就是「断开被在途开通道
    /// 阻塞近 1s」的根因。数据读写不经由此锁,终端热路径不受影响。
    pub handle: Arc<tokio::sync::RwLock<Handle<SshHandler>>>,
    pub writer: tokio::sync::mpsc::UnboundedSender<Vec<u8>>,
    pub resize_tx: tokio::sync::mpsc::UnboundedSender<(u32, u32)>,
    pub host: Value,
    /// 会话类型(终端 / 内部通道)。建连时定下,存活期不变:
    /// `find_by_host`、`write`/`resize` 都按它分流。
    pub kind: SessionKind,
    pub jump_handles: Vec<Handle<SshHandler>>,
    /// 本代传输的强关器(链路根 TCP 的 fd 副本)。
    ///
    /// `russh` 不暴露底层 socket,而关闭路径随时可能撞上被占死的 `handle` 写锁
    /// (`tcpip_forward`)或一个不回应 DISCONNECT 的对端。持有这条 fd 副本,
    /// 才能在任何时序下保证「断开后服务端 TCP 归零」。见 [`super::TransportKiller`]。
    pub transport: Option<super::TransportKiller>,
    /// 存活标记(代际身份)。数据泵靠它判断"自己是否仍是该会话的主人",
    /// 置 false 的时机:被新会话替换(connect)、主动断开(disconnect)、
    /// 远端关闭后的自回收(数据泵收尾)。热路径上只做原子读。
    pub alive: AtomicBool,
    pub read_only: AtomicBool,
    /// 单调连接代次:同 sessionId 重连/换端点后必然 +1。文件面板与传输任务
    /// 以 (sessionId, epoch) 二元组锁定真实连接,旧代次的响应/进度/清理
    /// 不得作用于新连接。
    pub epoch: u64,
    /// 延迟探测专用的常驻通道（`exec("cat")`，把 stdin 原样回显）。
    ///
    /// 为什么不复用 exec:每次 `exec` 都要 `channel_open_session` + `exec(want_reply)`
    /// 两次往返,拿它计时会把真实 RTT 算成两倍(实测 proxy 注入 80ms RTT 时
    /// 报 174ms)。`cat` 通道建好之后,一次探测只剩"写一行 → 收回显"一个往返。
    /// 为什么不复用用户的交互 shell:探测字节会混进用户终端。
    /// 放在 Session 内部而不是 SshService 表里 —— 会话被替换/回收时随 Arc 一起
    /// 销毁,russh 的连接断开即关闭其下全部通道,无需额外清理路径。
    pub(super) ping: tokio::sync::Mutex<Option<PingChannel>>,
    /// 会话级「探活让路」降级开关(建连时 false)。
    ///
    /// 远端 sshd 的 `MaxSessions` 是**按连接**算的:常驻探活通道和业务 exec 通道
    /// 抢同一份额度。一旦服务端回 `AdministrativelyProhibited`(原因码 1),说明
    /// 配额已经打满,此时最该让路的就是这条纯粹为了显示延迟而存在的通道 ——
    /// 置 true 后:探活循环立即退出、按需探测直接拒绝,业务通道再重试一次。
    /// 粘性(不自动恢复):配额是否真的宽松下来无法从客户端可靠判断,而每 15s
    /// 重试一次探活就是每 15s 抢占一次业务配额,得不偿失;重连会带新会话复位。
    pub(super) ping_disabled: AtomicBool,
    /// 「正在关闭探活通道」的串行闸门。
    ///
    /// `russh` 的 `Channel::close()` 只把 `CHANNEL_CLOSE` 塞进本地发送队列就返回:
    /// 服务端真正归还 `MaxSessions` 名额要等它关掉 session 进程、`SIGCHLD` 收割
    /// 之后才回发 `CHANNEL_CLOSE`。让路路径必须等到那一步(或短超时)再发起唯一
    /// 一次业务重试,否则重试会抢在名额归还之前撞上 `AdministrativelyProhibited`。
    /// 而关闭动作本身不能在 `ping` 锁内做网络收尾(会阻塞探活/让路),所以用这个
    /// 独立闸门串行化「摘槽位之后的关闭」:让路方在闸门上等在途关闭完成,
    /// 看到槽位为空不再等于「已经释放」。
    /// 锁序固定 `ping` → `ping_release`,两者都不与 `handle` 锁交叉持有。
    pub(super) ping_release: tokio::sync::Mutex<()>,
    pub(super) generation: Arc<PendingConnection>,
    /// 建连时所属的主文档绑定(`PageBinding`)。只有经文档租约验签的 AI 建连
    /// 有值;终端会话与 Batch 为 None,不受页面换代影响(由显式断开/重连接管)。
    pub page: Option<PageBinding>,
}

impl Session {
    /// 等 `ping_release` 闸门 + 关闭动作全流程的上限:要覆盖
    /// `PingChannel::shutdown` 自带的 eof/close/drain 三段短超时,再加排队余量。
    const PING_RELEASE_WAIT: std::time::Duration = std::time::Duration::from_secs(3);

    /// 关闭一条**已从 `ping` 槽位移出**的探活通道,整个过程持有 `ping_release`
    /// 闸门。
    ///
    /// 调用方必须先把通道摘出槽位再调用(不许持 `ping` 锁进来):闸门存在的意义
    /// 只是让并发的「让路」等到这次关闭真正落地,而不是保护槽位本身。
    pub(super) async fn release_ping(&self, stale: Option<PingChannel>) {
        // 等闸门也要有界:正常情况毫秒级就能拿到(每个关闭动作自带短超时),
        // 拿不到说明链路已经僵死,此时宁可继续 —— 通道已从槽位移除,不会再用。
        let _gate = tokio::time::timeout(Self::PING_RELEASE_WAIT, self.ping_release.lock()).await;
        if let Some(mut p) = stale {
            p.shutdown().await;
        }
    }

    /// 通道配额打满时让路:取出并**显式关闭**常驻探活通道,并置会话级降级。
    ///
    /// 返回 true 表示这次真的让了路(此前探活仍启用),调用方据此重试一次业务命令。
    ///
    /// 锁序:只取 `ping` 锁,绝不取 `handle` 锁 —— 调用方(业务 exec)此时刚放掉
    /// `handle` 锁;持 `handle` 锁等 `ping` 锁会与「探活持 ping 锁去开通道」形成环。
    /// `slot.take()` 之后立刻放锁,网络收尾(eof/close/等对端 CHANNEL_CLOSE)全在
    /// 锁外做,避免持锁等网络。
    pub(super) async fn yield_ping_quota(&self) -> bool {
        // 已经降级:探活本来就没占配额,重试没有意义(避免业务命令反复重试)。
        if self.ping_disabled.swap(true, Ordering::SeqCst) {
            return false;
        }
        let stale = {
            let mut slot = self.ping.lock().await;
            slot.take()
        };
        // 槽位为空**不代表**服务端已经归还名额:探活线程可能刚在锁外摘走通道、
        // 正在 shutdown。闸门上等到那次关闭完成(或短超时)再返回,唯一一次业务
        // 重试才有意义 —— 真实 sshd 上提前撞墙就是在这里丢的。
        self.release_ping(stale).await;
        true
    }

    /// 有界地终止本代 transport。
    ///
    /// 用于「请求已在途、确认可能迟到」的失败:`russh 0.46` 的 `Channel` 没有 `Drop`,
    /// `channel_open_session` 超时后即使本地丢弃 future,服务端一旦确认就会留下一条
    /// 谁也不认领的 session 通道(MaxSessions 名额泄漏)。此时唯一能保证回收的动作
    /// 是结束整条连接 —— 服务端随之清掉它的全部通道。
    ///
    /// 先做 fd 强关:连接一旦关掉,`disconnect()` 那句消息发不发得出去都不再影响
    /// 「TCP 是否还活着」,而 `disconnect` 自己可能被写锁/对端拖住。
    pub(super) async fn disconnect_transport(&self, reason: &str) {
        self.kill_transport();
        let handle = tokio::time::timeout(super::HANDLE_LOCK_WAIT, self.handle.read()).await;
        if let Ok(handle) = handle {
            let _ = tokio::time::timeout(
                super::TRANSPORT_DISCONNECT_TIMEOUT,
                handle.disconnect(russh::Disconnect::ByApplication, reason, "en"),
            )
            .await;
        }
    }

    /// 同步强关本代传输(fd 副本 `shutdown(Both)`):不加锁、不 await、不可被取消。
    pub fn kill_transport(&self) {
        if let Some(transport) = &self.transport {
            transport.kill();
        }
    }
}

static EPOCH_SEQ: AtomicU64 = AtomicU64::new(1);

pub(super) fn next_epoch() -> u64 {
    EPOCH_SEQ.fetch_add(1, Ordering::Relaxed)
}

// A caller-side timeout or task abort can drop connect() without calling disconnect.
// Cancel synchronously, then remove only this generation from the pending registry.
pub(super) struct PendingGuard {
    pub(super) service: std::sync::Weak<SshService>,
    pub(super) session_id: String,
    pub(super) token: Arc<PendingConnection>,
    pub(super) completed: bool,
}
impl Drop for PendingGuard {
    fn drop(&mut self) {
        if self.completed {
            return;
        }
        self.token.cancel();
        if let Some(service) = self.service.upgrade() {
            let sid = self.session_id.clone();
            let token = self.token.clone();
            tokio::spawn(async move {
                let mut pending = service.pending.lock().await;
                if pending
                    .get(&sid)
                    .map(|p| Arc::ptr_eq(p, &token))
                    .unwrap_or(false)
                {
                    pending.remove(&sid);
                }
                let mut sessions = service.sessions.lock().await;
                let owned = sessions
                    .get(&sid)
                    .map(|s| Arc::ptr_eq(&s.generation, &token))
                    .unwrap_or(false);
                let removed = if owned { sessions.remove(&sid) } else { None };
                if let Some(session) = removed.as_ref() {
                    session.alive.store(false, Ordering::Relaxed);
                    // 只回收这一代的探活:并发重连若已登记新代际,epoch 不匹配
                    // 就不会动它的循环。
                    service.stop_latency_probe_for(&sid, session.epoch);
                }
                drop(sessions);
                drop(pending);
                if let Some(session) = removed {
                    crate::ai_tools::hostinfo::clear_session_cache(&sid);
                    let epoch = session.epoch;
                    shut_down_session(session).await;
                    service.forget_sftp_for(&sid, epoch).await;
                }
            });
        }
    }
}

impl SshService {
    /// 会话当前连接代次;会话不存在/已断开返回 None。
    pub async fn session_epoch(&self, session_id: &str) -> Option<u64> {
        let sessions = self.sessions.lock().await;
        sessions
            .get(session_id)
            .filter(|s| s.alive.load(Ordering::Relaxed))
            .map(|s| s.epoch)
    }

    /// 单测钩子：模拟「同 sessionId 被新一代连接接管」——只替换会话表里的代次，
    /// 不触碰旧连接，用于确定性覆盖「协商期间 epoch 变更」的竞态窗口。
    #[cfg(test)]
    pub(crate) async fn replace_session_epoch_for_test(
        &self,
        session_id: &str,
        epoch: u64,
    ) -> Option<u64> {
        let mut sessions = self.sessions.lock().await;
        let old = sessions.get(session_id)?.clone();
        let old_epoch = old.epoch;
        let fresh = Arc::new(Session {
            handle: old.handle.clone(),
            writer: old.writer.clone(),
            resize_tx: old.resize_tx.clone(),
            host: old.host.clone(),
            kind: old.kind,
            // 夹具是直连主机没有跳板;Handle 不可 Clone,测试钩子不带跳板句柄
            jump_handles: Vec::new(),
            // 强关器不可复制:测试钩子只模拟"代次被接管",真连接仍归旧 Arc 所有
            transport: None,
            alive: AtomicBool::new(old.alive.load(Ordering::Relaxed)),
            read_only: AtomicBool::new(old.read_only.load(Ordering::Relaxed)),
            epoch,
            ping: tokio::sync::Mutex::new(None),
            ping_disabled: AtomicBool::new(old.ping_disabled.load(Ordering::Relaxed)),
            ping_release: tokio::sync::Mutex::new(()),
            generation: old.generation.clone(),
            page: old.page,
        });
        sessions.insert(session_id.to_string(), fresh);
        Some(old_epoch)
    }

    // write/resize 是按键与窗口变化的热路径:锁只用来查表取句柄副本,
    // 发送在锁外完成 —— 否则监控探针(3s 一次,高 RTT 下全程持锁)会把
    // 每次敲键卡出可感知的停顿。
    pub async fn set_readonly(&self, session_id: &str, read_only: bool) -> Result<(), String> {
        let sessions = self.sessions.lock().await;
        let session = sessions.get(session_id).ok_or("会话不存在或已断开")?;
        session.read_only.store(read_only, Ordering::SeqCst);
        Ok(())
    }

    pub async fn write(&self, session_id: &str, data: &str) -> Result<(), String> {
        let sessions = self.sessions.lock().await;
        let session = sessions.get(session_id).ok_or("会话不存在或已断开")?;
        if session.kind.is_internal() {
            // 内部通道没有 shell 通道,落进来的按键没有去处:明确报错,
            // 不要伪装成"会话已断开"。
            return Err("内部通道会话不支持终端输入".into());
        }
        if !is_alive(session) {
            return Err("会话已断开".into());
        }
        if session.read_only.load(Ordering::SeqCst) {
            return Err("会话为只读模式".into());
        }
        session
            .writer
            .send(data.as_bytes().to_vec())
            .map_err(|_| "会话已断开".to_string())
    }

    pub async fn resize(&self, session_id: &str, cols: u32, rows: u32) -> Result<(), String> {
        let resize_tx = {
            let sessions = self.sessions.lock().await;
            let session = sessions.get(session_id).ok_or("会话不存在或已断开")?;
            if session.kind.is_internal() {
                // 内部通道没有 PTY,窗口尺寸无处安放(也无害):静默成功,
                // 免得前端因为一条无害的 resize 弹错误。
                return Ok(());
            }
            session.resize_tx.clone()
        };
        resize_tx
            .send((cols, rows))
            .map_err(|_| "会话已断开".to_string())
    }

    pub async fn disconnect(&self, session_id: &str) {
        // 与 connect_pending 的发布屏障共用 pending 锁:先在临界区内摘掉令牌、
        // 摘除会话并置 alive=false,再停延迟探活。顺序反过来(先在锁外停探活)
        // 会让并发建连在两者之间登记新任务,既泄漏句柄又可能被后续 abort 误杀。
        let mut pending = self.pending.lock().await;
        if let Some(token) = pending.remove(session_id) {
            token.cancel();
        }
        let mut sessions = self.sessions.lock().await;
        let removed = sessions.remove(session_id);
        if let Some(s) = removed.as_ref() {
            s.alive.store(false, Ordering::Relaxed);
        }
        // 本卡已摘除且 alive=false,任何 connect_pending 都拿不到这把 pending
        // 锁,不可能在 stop 与 drop(pending) 之间登记新代际 —— 这里可以无条件停。
        self.stop_latency_probe(session_id);
        drop(pending);
        crate::ai_tools::hostinfo::clear_session_cache(session_id);
        if let Some(s) = removed {
            drop(sessions);
            let epoch = s.epoch;
            shut_down_session(s).await;
            self.forget_sftp_for(session_id, epoch).await;
        }
    }

    /// 按主机找**终端**会话(端口转发等按主机挂载的能力都用它)。
    ///
    /// 只认 `SessionKind::Terminal`:内部通道(`ailink-`/`batch-`)虽然也是到该主机
    /// 的连接,但它们没有 shell、生命周期由 AI/批量任务单独管理,转发挂上去会
    /// 出现"转发跟着一条隐藏 AI 链接活着"的串台,而且那条链接被回收时转发会
    /// 静默失效 —— 所以有终端会话才返回,只存在内部通道时视为未连接。
    pub async fn find_by_host(&self, host_id: &str) -> Option<String> {
        let sessions = self.sessions.lock().await;
        sessions
            .iter()
            .find(|(_, s)| {
                s.kind == SessionKind::Terminal
                    && is_alive(s)
                    && s.host["id"].as_str() == Some(host_id)
            })
            .map(|(k, _)| k.clone())
    }
}
