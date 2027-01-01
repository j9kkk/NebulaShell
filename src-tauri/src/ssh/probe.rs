// SSH 延迟探活与 cwd 探测:常驻回显通道 PingChannel、配额让路降级、RTT 探测与 CWD_PROBE。
use serde_json::json;
use std::sync::atomic::Ordering;
use std::sync::Arc;

use crate::events::emit_evt;

use super::exec::{close_channel_quietly, OpenChannelError};
use super::handler::{
    is_admin_prohibited, ADMIN_PROHIBITED_MSG, CHANNEL_CLOSE_TIMEOUT, CHANNEL_EOF_TIMEOUT,
};
use super::session::{is_alive, Session, SessionKind};
use super::SshService;

/// 子串查找(needle 非空)。避免为探测回显引入额外依赖。
fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() || haystack.len() < needle.len() {
        return false;
    }
    haystack.windows(needle.len()).any(|w| w == needle)
}

/// 常驻回显通道:写什么 stdout 回什么。
pub struct PingChannel {
    channel: russh::Channel<russh::client::Msg>,
    /// 本轮探测的序号;每轮写一行 `__NB_PING_<seq>__`,必须读到同一序号才算回来,
    /// 避免把上一轮迟到的回显误记到本轮(高 RTT + 抖动时会出现)。
    seq: u64,
    /// 跨多次 `wait()` 的残余字节:回显和上一次的尾巴可能粘在同一个消息里。
    buf: Vec<u8>,
}

impl PingChannel {
    /// 丢弃这条回显通道前的收尾:停远端回显进程 → 发 `CHANNEL_CLOSE` →
    /// **等服务端确认关闭**,各步都带短超时、错误吞掉。
    ///
    /// 裸 drop 等于在服务端泄漏一个 `MaxSessions` 名额(见 `CHANNEL_CLOSE_TIMEOUT`),
    /// 所以每条"不再复用"的路径都必须走这里。
    ///
    /// 最后一步 drain 到 `wait()` 返回 `None` 是让路正确性的关键:`russh` 的
    /// `Channel::close()` 只把 `CHANNEL_CLOSE` 放进本地发送队列就返回;真实
    /// OpenSSH sshd 还要关掉 session 进程、`SIGCHLD` 收割后才回发
    /// `CHANNEL_CLOSE` 并归还 `MaxSessions` 名额。客户端要等到对端
    /// `CHANNEL_CLOSE`(此时通道才从本地表移除、`wait()` 返回 `None`)再重试
    /// 业务命令,否则那条唯一的重试会抢在名额归还之前再次被拒。
    pub(super) async fn shutdown(&mut self) {
        // 先让远端回显进程读到 stdin 结束;僵死连接上可能立刻报错,靠短超时兜底。
        let _ = tokio::time::timeout(CHANNEL_EOF_TIMEOUT, self.channel.eof()).await;
        close_channel_quietly(&self.channel).await;
        // 等服务端回 CHANNEL_CLOSE;服务端不回(异常链路)时短超时兜底,不挂死调用方。
        let _ = tokio::time::timeout(CHANNEL_CLOSE_TIMEOUT, async {
            while self.channel.wait().await.is_some() {}
        })
        .await;
    }
}

/// 跨平台常驻 stdin→stdout 回显命令：
/// - POSIX sh/bash/zsh：`cat 2>/dev/null` 分支立即接管，后续按行原样回显；
/// - Windows OpenSSH `cmd.exe`：前半段报语法/找不到命令失败后触发 `|| powershell ...`，
///   进入无 Profile 的 `[Console]::In.ReadLine()` 循环逐行回显；
/// - Windows OpenSSH 默认 Shell 设为 PowerShell：同样可由 `cat` (Get-Content 别名失败) 或
///   回退分支处理。
pub const PING_ECHO_CMD: &str = "cat 2>/dev/null || powershell -NoLogo -NoProfile -NonInteractive -Command \"while(($l=[Console]::In.ReadLine()) -ne $null){[Console]::Out.WriteLine($l)}\"";

impl SshService {
    /// 测量一次真实连接往返(毫秒),供状态栏延迟仪使用。
    ///
    /// 实现是"常驻回显通道":首次调用用 `exec("cat")` 建一条通道,之后每次只写一行
    /// 标记并等它原样回来 —— 一次探测 = 一个往返,量到的就是用户敲命令感知到的
    /// 网络延迟。不能用 `exec` 计时:它每次都 `channel_open_session` +
    /// `exec(want_reply)` 两次往返,会把结果算成约两倍(旧实现的问题)。
    ///
    /// `cat` 只依赖最基本的 POSIX,非 Linux 主机(无 /proc)同样可用;不占用用户的
    /// 交互 shell,探测字节不会出现在终端里。
    ///
    /// 通道读坏/会话关闭时返回 Err,调用方据此重建(下次调用自动重开)。
    pub async fn probe_latency(&self, session_id: &str) -> Result<u64, String> {
        self.probe_latency_inner(session_id, None).await
    }

    /// 绑定连接代次 `expected_epoch` 的延迟探测（供监控循环使用）：
    /// 若会话已断开或同 `session_id` 已重连换代，立即返回 Err，绝不跨代抢占新连接的回显通道。
    pub async fn probe_latency_for_epoch(
        &self,
        session_id: &str,
        expected_epoch: u64,
    ) -> Result<u64, String> {
        self.probe_latency_inner(session_id, Some(expected_epoch))
            .await
    }

    async fn probe_latency_inner(
        &self,
        session_id: &str,
        expected_epoch: Option<u64>,
    ) -> Result<u64, String> {
        let session = {
            let sessions = self.sessions.lock().await;
            let s = sessions.get(session_id).ok_or("会话不存在或已断开")?;
            if !s.alive.load(Ordering::Relaxed) {
                return Err("会话不存在或已断开".into());
            }
            if expected_epoch.is_some_and(|want| s.epoch != want) {
                return Err("会话连接已换代，取消延迟探测".into());
            }
            s.clone()
        };
        Self::probe_session_latency(&session, Self::AI_LINK_LATENCY_TIMEOUT).await
    }

    /// 直接探测这一代会话(调用方已自持 Arc),不回表重新查。
    ///
    /// 周期探活必须走这条:重连顶替的窗口里 `probe_latency(session_id)` 会查到
    /// 新代际、去抢它的回显通道,读数与事件就串到别人身上了。
    ///
    /// 超时(`budget`)**收口在这里**:开通道、exec、等回显各自都带同一个截止时刻。
    /// 绝不能让外层 `tokio::time::timeout` 取消本函数 —— 取消点可能落在"通道已
    /// 打开、还没来得及显式关闭"之间,那条通道就被裸 drop 了,服务端的
    /// `MaxSessions` 名额永久少一个。
    pub(super) async fn probe_session_latency(
        session: &Arc<Session>,
        budget: std::time::Duration,
    ) -> Result<u64, String> {
        if !is_alive(session) {
            return Err("会话不存在或已断开".into());
        }
        // 已降级(配额打满过):不再开任何通道,直接告诉调用方探活不可用。
        if session.ping_disabled.load(Ordering::SeqCst) {
            return Err(Self::PING_DISABLED_MSG.into());
        }
        let deadline = tokio::time::Instant::now() + budget;
        // 串行化本会话的探测:两条探测并发写同一个通道会互相读到对方的标记。
        // 取锁也要有界:按需探测(IPC)可能正持锁等网络,这里不能无限等。
        let mut slot = match tokio::time::timeout_at(deadline, session.ping.lock()).await {
            Ok(slot) => slot,
            Err(_) => return Err("延迟探测超时".into()),
        };
        // 拿锁之后必须复查:业务命令可能刚刚触发「让路」(置 ping_disabled 并摘走
        // 槽位),此时再打一轮只会拖住那条唯一的业务重试。残留通道(若还在)走
        // release_ping 显式关闭并等闸门。
        if session.ping_disabled.load(Ordering::SeqCst) {
            let dead = slot.take();
            drop(slot);
            session.release_ping(dead).await;
            return Err(Self::PING_DISABLED_MSG.into());
        }
        let mut fresh = false;
        if slot.is_none() {
            match Self::open_ping(session, deadline).await {
                Ok(p) => {
                    *slot = Some(p);
                    // 开通道本身是一个往返,不能计入延迟:紧接着的这一轮只是把通道
                    // 拉到"已就绪"状态,报出去的数值从第二轮起才是真实的单次往返。
                    fresh = true;
                }
                Err(e) => return Err(e),
            }
        }
        // 刚建的通道要补测一次:第一轮读数含建通道开销,丢弃。
        let mut rounds = if fresh { 2 } else { 1 };
        loop {
            rounds -= 1;
            let seq = {
                let p = slot.as_mut().unwrap();
                p.seq += 1;
                p.seq
            };
            let started = std::time::Instant::now();
            let probe = {
                let p = slot.as_mut().unwrap();
                Self::round_trip(p, seq, deadline).await
            };
            match probe {
                Ok(()) if rounds > 0 => continue,
                Ok(()) => return Ok(started.elapsed().as_millis() as u64),
                Err(e) => {
                    // 通道已僵死(远端 cat 退出/连接抖动/回显超时):锁内只摘槽位,
                    // 锁外显式 eof+close 并**等闸门**(让路方要在闸门上等到这次关闭
                    // 真正落地才重试);裸 drop 会泄漏一个 session 名额。
                    let dead = slot.take();
                    drop(slot);
                    session.release_ping(dead).await;
                    return Err(e);
                }
            }
        }
    }

    /// AiLink 轻量探活的采样节奏:建连即测一次,之后每轮隔 15s。
    pub const AI_LINK_LATENCY_INTERVAL: std::time::Duration = std::time::Duration::from_secs(15);
    /// 单轮探测上限:覆盖高 RTT / 跳板链 / Windows PowerShell 冷启 + 首次两轮往返,
    /// 同时低于 15s 探测周期(前端按需探测同样用这个上限)。
    pub const AI_LINK_LATENCY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);
    /// 会话已因通道配额让路而降级时的统一错误文本(探活不再开通道)。
    pub const PING_DISABLED_MSG: &'static str =
        "该会话已停止延迟探活:远端 sshd 曾拒绝打开新通道(通道数达 MaxSessions 上限),\
         为给业务命令让路已停用探活;断开重连可恢复";

    /// 按需探测(IPC `ssh:probeLatency`):一次带超时的 RTT 测量,成功后推送
    /// `ssh:latency` 并把读数返回给调用方。
    ///
    /// 失败/超时/会话不存在一律 Err —— 绝不返回伪造数值(0 会被前端当成
    /// 「局域网延迟」展示)。与周期探活共用 `probe_latency` 的按会话探测锁,
    /// 两条路径自然串行,不会并发写乱同一个回显通道。
    pub async fn probe_latency_and_emit<R: tauri::Runtime>(
        &self,
        app: &tauri::AppHandle<R>,
        session_id: &str,
    ) -> Result<u64, String> {
        if session_id.is_empty() {
            return Err("缺少会话 ID".into());
        }
        // 固定这一代的 Arc:探测在途期间即便被断开/顶替,也不会去摸新代际的
        // 回显通道,更不会把读数推给已经不再属于这个 sessionId 的连接。
        let session = {
            let sessions = self.sessions.lock().await;
            let s = sessions.get(session_id).ok_or("会话不存在或已断开")?;
            if !is_alive(s) {
                return Err("会话不存在或已断开".into());
            }
            s.clone()
        };
        // 已降级:连一条通道都不再开(前端按需探测不能把业务配额抢回来)。
        if session.ping_disabled.load(Ordering::SeqCst) {
            return Err(Self::PING_DISABLED_MSG.into());
        }
        // 超时收口在 probe_session_latency 内部:外层 timeout 会取消已开的通道。
        let ms = Self::probe_session_latency(&session, Self::AI_LINK_LATENCY_TIMEOUT).await?;
        // 探测在途期间会话可能已经断开/被顶替:此时读数已经属于过去那一代,
        // 推出去前端会把它显示在新连接上。
        if !is_alive(&session) {
            return Err("会话不存在或已断开".into());
        }
        emit_evt(
            app,
            "ssh:latency",
            json!({ "sessionId": session_id, "latencyMs": ms }),
        );
        Ok(ms)
    }

    /// AiLink 会话的轻量延迟探活:建连成功后立即测一次,之后每 15s 一次。
    ///
    /// 只服务 `SessionKind::AiLink`:
    /// - `Terminal` 已有 `start_monitor` 的 3s 采样(`ssh:metrics` 里带延迟),
    ///   再挂一条就是重复探测同一会话;
    /// - `Batch` 是一次性短命令通道,建连后很快断开,周期探测没有意义。
    ///
    /// 任务自持这一代 `Arc<Session>`:每轮探测前先看 `is_alive`,一旦主动断开
    /// / 重连顶替 / 远端断连回收就立刻退出,既不向旧代际推事件,也不泄漏任务。
    pub fn start_ailink_latency_probe<R: tauri::Runtime>(
        self: &Arc<Self>,
        app: &tauri::AppHandle<R>,
        session_id: &str,
        session: &Arc<Session>,
    ) where
        R: 'static,
    {
        if session.kind != SessionKind::AiLink {
            return;
        }
        // 同 sessionId 上若是旧循环(自动重连):先 abort 再挂新的。这里是
        // 重连顶替的权威路径(pending 锁内),旧代次一律作废,不必按 epoch 匹配。
        self.stop_latency_probe(session_id);
        let handle = Self::spawn_latency_loop(
            app.clone(),
            session_id.to_string(),
            Arc::clone(session),
            Self::AI_LINK_LATENCY_INTERVAL,
        );
        self.latency_probes
            .lock()
            .unwrap()
            .insert(session_id.to_string(), (session.epoch, handle));
    }

    /// 停掉指定会话的延迟探活(主动断开/重连顶替时调用,回收 JoinHandle)。
    ///
    /// 只能在「已经确定这一代作废」的临界区里用(pending 锁内、或建连顶替时)。
    /// 旧代际的异步收尾必须走 `stop_latency_probe_for`,否则会误杀新代际。
    pub fn stop_latency_probe(&self, session_id: &str) {
        if let Some((_, handle)) = self.latency_probes.lock().unwrap().remove(session_id) {
            handle.abort();
        }
    }

    /// 按代次停掉延迟探活:只有表里登记的就是这一代时才回收。
    ///
    /// 旧代际的收尾(reclaim_session / PendingGuard)可能在重连建好新代际之后
    /// 才跑到这里 —— 无条件 remove+abort 会直接杀掉新代际正在跑的循环。
    pub fn stop_latency_probe_for(&self, session_id: &str, epoch: u64) {
        let mut probes = self.latency_probes.lock().unwrap();
        let mine = probes
            .get(session_id)
            .map(|(e, _)| *e == epoch)
            .unwrap_or(false);
        if !mine {
            return;
        }
        if let Some((_, handle)) = probes.remove(session_id) {
            handle.abort();
        }
    }

    pub(super) fn spawn_latency_loop<R: tauri::Runtime>(
        app: tauri::AppHandle<R>,
        session_id: String,
        session: Arc<Session>,
        interval: std::time::Duration,
    ) -> tauri::async_runtime::JoinHandle<()>
    where
        R: 'static,
    {
        tauri::async_runtime::spawn(async move {
            loop {
                if !is_alive(&session) {
                    return;
                }
                // 已让路降级:本轮起彻底退出,别再用 15s 的节奏去抢业务通道的
                // MaxSessions 配额(降级是粘性的,重连才复位)。
                if session.ping_disabled.load(Ordering::SeqCst) {
                    return;
                }
                // 探测失败/超时只代表这一轮没测到:不推数值、不前移任何状态,
                // 睡眠后重试;连接若已断,下一轮 is_alive 就把它收掉。
                // 直接测自持的这一代会话:不回表按 id 查,免得重连顶替后
                // 摸到新代际的 ping 锁。
                // 超时收口在 probe_session_latency 内部(外层 timeout 取消会漏通道)。
                let ms = Self::probe_session_latency(&session, Self::AI_LINK_LATENCY_TIMEOUT)
                    .await
                    .ok();
                // 探测在途期间可能已被断开/顶替:这一代不再是当前会话,
                // 读数绝不能推出去(前端按 sessionId 归属,会显示到新连接上)。
                if !is_alive(&session) {
                    return;
                }
                if let Some(ms) = ms {
                    emit_evt(
                        &app,
                        "ssh:latency",
                        json!({ "sessionId": session_id.clone(), "latencyMs": ms }),
                    );
                }
                if !Self::sleep_while_alive(&session, interval).await {
                    return;
                }
            }
        })
    }

    /// 事件驱动睡眠:等待整轮 `total` 间隔或会话 `mark_dead()` 即时唤醒，消除 250ms 切片轮询。
    /// 返回 false 表示这一代会话已死。
    pub(super) async fn sleep_while_alive(session: &Session, total: std::time::Duration) -> bool {
        if !is_alive(session) {
            return false;
        }
        if total.is_zero() {
            return true;
        }
        tokio::select! {
            biased;
            _ = session.wait_dead() => false,
            _ = tokio::time::sleep(total) => is_alive(session),
        }
    }

    /// 为会话建立常驻回显通道。
    ///
    /// 超时(`deadline`)**收口在这里**:开通道、发 exec 各自有界,任何一步失败/
    /// 超时都先把通道显式关掉再返回 —— 已开通道裸 drop 等于在服务端泄漏一个
    /// `MaxSessions` 名额(见 `CHANNEL_CLOSE_TIMEOUT`)。
    async fn open_ping(
        session: &Arc<Session>,
        deadline: tokio::time::Instant,
    ) -> Result<PingChannel, String> {
        if session.ping_disabled.load(Ordering::SeqCst) {
            return Err(Self::PING_DISABLED_MSG.into());
        }
        let mut guard = match Self::open_session_channel(session, Some(deadline)).await {
            Ok(channel) => channel,
            // 等读锁或调用方短预算超时:不杀 transport,也没有配额副作用,不必降级。
            Err(OpenChannelError::LockTimeout | OpenChannelError::CallerTimeout) => {
                return Err("延迟探测超时".into())
            }
            Err(OpenChannelError::Failed(e)) => {
                if is_admin_prohibited(&e) {
                    // 服务端连探活通道都不给:配额已经打满,探活不重试,永久让路。
                    session.ping_disabled.store(true, Ordering::SeqCst);
                    return Err(ADMIN_PROHIBITED_MSG.to_string());
                }
                return Err(e.to_string());
            }
            Err(OpenChannelError::TransportTimeout) => {
                // 打开请求超过整段 open_channel_timeout:transport 已被终止,直接降级。
                session.ping_disabled.store(true, Ordering::SeqCst);
                return Err("延迟探测超时".into());
            }
        };
        match tokio::time::timeout_at(deadline, guard.channel_mut().exec(true, PING_ECHO_CMD)).await
        {
            Ok(Ok(())) => {
                // 读 stdin 直到 EOF,不需要写 EOF/close:通道随会话一起结束。
                Ok(PingChannel {
                    channel: guard.take(),
                    seq: 0,
                    buf: Vec::new(),
                })
            }
            Ok(Err(e)) => {
                if is_admin_prohibited(&e) {
                    session.ping_disabled.store(true, Ordering::SeqCst);
                    return Err(ADMIN_PROHIBITED_MSG.to_string());
                }
                Err(e.to_string())
            }
            Err(_) => Err("延迟探测超时".into()),
        }
    }

    /// 写一行标记并等到同一行原样返回。成功即代表完成一个往返。
    ///
    /// 自带超时(受同一个 `deadline` 约束):远端 cat 卡住(负载高/链路黑洞)时
    /// 不能让探测永久占着会话的探测锁 —— 那样后续每轮探测都会排在它后面,延迟仪
    /// 彻底冻结。超时由调用方负责把通道显式关掉。
    async fn round_trip(
        p: &mut PingChannel,
        seq: u64,
        deadline: tokio::time::Instant,
    ) -> Result<(), String> {
        const ROUND_TRIP_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(6);
        let now = tokio::time::Instant::now();
        let at = deadline.min(now + ROUND_TRIP_TIMEOUT);
        match tokio::time::timeout_at(at, Self::round_trip_inner(p, seq)).await {
            Ok(r) => r,
            Err(_) => Err("回显超时".into()),
        }
    }

    async fn round_trip_inner(p: &mut PingChannel, seq: u64) -> Result<(), String> {
        let marker = format!("__NB_PING_{}__", seq);
        p.channel
            .data(format!("{}\n", marker).as_bytes())
            .await
            .map_err(|e| e.to_string())?;
        let needle = marker.as_bytes();
        loop {
            // 先查次数:一个消息里可能同时带回多轮标记(抖动时上一轮迟到)。
            if contains(&p.buf, needle) {
                p.buf.clear();
                return Ok(());
            }
            match p.channel.wait().await {
                Some(russh::ChannelMsg::Data { ref data }) => p.buf.extend_from_slice(data),
                Some(russh::ChannelMsg::ExtendedData { ref data, .. }) => {
                    p.buf.extend_from_slice(data)
                }
                // close/eof 表示远端 cat 已退出(或连接断了),通道不可再用。
                Some(russh::ChannelMsg::Close) | Some(russh::ChannelMsg::Eof) | None => {
                    return Err("回显通道已关闭".into())
                }
                _ => {}
            }
            // 只留末尾一小段:标记很短,没必要让 buf 无限增长。
            if p.buf.len() > 4096 {
                let keep = p.buf.len() - 4096;
                p.buf.drain(..keep);
            }
        }
    }

    /// 探测交互 shell 的当前工作目录(文件面板首次打开的默认路径)。
    ///
    /// exec 通道的命令与交互 shell 同为本连接 sshd 会话进程的子进程:在 exec 里
    /// 用 $PPID 找到 sshd 会话进程,再取其下**持有 tty** 的那个子进程 —— 即交互
    /// shell(exec 型子进程没有 pty,监控探针/sftp-server 都会被 tty 条件排除),
    /// 读它的 cwd:
    /// - Linux:/proc/<pid>/cwd 符号链接;
    /// - macOS/BSD:无 /proc,退回 lsof 读 cwd。
    /// ps 的过滤不用 GNU 专属的 `--ppid`,而是 `ps axo pid,ppid,tty` + awk
    /// (procps 与 BSD/macOS 通用);tty 列排除空与 `?`(macOS 无 tty 显示 `??`)。
    /// 输出用 `NB_CWD ` 前缀标记,避免与登录脚本的无关回显混淆。
    pub const CWD_PROBE: &'static str = "for p in $(ps axo pid=,ppid=,tty= 2>/dev/null | awk -v pp=\"$PPID\" '$2==pp && $3!=\"\" && $3!~/^\\?/{print $1}'); do [ \"$p\" = \"$$\" ] && continue; d=$(readlink /proc/$p/cwd 2>/dev/null); if [ -z \"$d\" ]; then d=$(lsof -a -p $p -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -n 1); fi; if [ -n \"$d\" ]; then echo \"NB_CWD $d\"; fi; break; done";

    /// 返回 None 表示探测不可用(非类 Unix/受限环境),由前端回落到
    /// OSC7 记录或家目录;这里不把"探测不出"当错误。
    pub async fn probe_cwd(&self, session_id: &str) -> Result<Option<String>, String> {
        self.probe_cwd_inner(session_id, None).await
    }

    /// 绑定连接代次 `expected_epoch` 的 cwd 探测（供 AI 工具使用）：
    /// 主探测与 `pwd` 兜底全部走 `exec_timeout_for_epoch`，若会话断开或换代立即返回 `Err`，
    /// 绝不把探测命令误发到同 `sid` 换代后的新连接上。
    pub async fn probe_cwd_for_epoch(
        &self,
        session_id: &str,
        expected_epoch: u64,
    ) -> Result<Option<String>, String> {
        self.probe_cwd_inner(session_id, Some(expected_epoch)).await
    }

    async fn probe_cwd_inner(
        &self,
        session_id: &str,
        expected_epoch: Option<u64>,
    ) -> Result<Option<String>, String> {
        // 内部会话(AiLink/Batch)没有交互 PTY shell,跑 `ps`/`lsof` 永远找不到 tty 子进程,
        // 反而白耗一条通道与超时预算 —— 直接走轻量 `pwd || cd`。
        const PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(6);
        let (kind, bound_epoch) = {
            let sessions = self.sessions.lock().await;
            match sessions.get(session_id).filter(|s| s.is_transport_alive()) {
                Some(s) => {
                    if expected_epoch.is_some_and(|want| s.epoch != want) {
                        return Err("会话连接已换代，取消 cwd 探测".into());
                    }
                    (s.kind, s.epoch)
                }
                None => {
                    if expected_epoch.is_some() {
                        return Err("会话不存在或已断开".into());
                    }
                    return Ok(None);
                }
            }
        };
        if kind == SessionKind::Terminal {
            match self
                .exec_timeout_for_epoch(session_id, bound_epoch, Self::CWD_PROBE, PROBE_TIMEOUT)
                .await
            {
                Ok((_, out)) => {
                    if let Some(p) = Self::extract_probed_cwd(&out, true) {
                        return Ok(Some(p));
                    }
                }
                Err(e) if expected_epoch.is_some() => {
                    if !self.is_session_epoch_alive(session_id, bound_epoch).await {
                        return Err(e);
                    }
                }
                Err(_) => {}
            }
        }
        // 兜底:exec 通道里 pwd (POSIX/PowerShell) 或 cd (Windows cmd.exe) = 登录家目录
        match self
            .exec_timeout_for_epoch(
                session_id,
                bound_epoch,
                "pwd 2>/dev/null || cd",
                PROBE_TIMEOUT,
            )
            .await
        {
            Ok((code, out)) => {
                if code == 0 {
                    if let Some(p) = Self::extract_probed_cwd(&out, false) {
                        return Ok(Some(p));
                    }
                }
            }
            Err(e) if expected_epoch.is_some() => {
                if !self.is_session_epoch_alive(session_id, bound_epoch).await {
                    return Err(e);
                }
            }
            Err(_) => {}
        }
        Ok(None)
    }

    /// 从 CWD_PROBE 或 `pwd || cd` 输出中提取规范化的 SFTP 绝对路径：
    /// 兼容 POSIX `/home/u` 与 Windows `C:\Users\Administrator`（转为 `/C:/Users/Administrator`）。
    pub fn extract_probed_cwd(out: &str, require_prefix: bool) -> Option<String> {
        for line in out.lines().rev() {
            let candidate = if require_prefix {
                let Some(rest) = line.trim_start().strip_prefix("NB_CWD ") else {
                    continue;
                };
                rest.trim()
            } else {
                line.trim()
            };
            if candidate.is_empty()
                || candidate.starts_with("Path")
                || candidate.starts_with("----")
            {
                continue;
            }
            if candidate.starts_with('/') {
                return Some(crate::session_meta::normalize_sftp_path(candidate));
            }
            if crate::session_meta::is_windows_drive_path(candidate) {
                return Some(crate::session_meta::normalize_sftp_path(candidate));
            }
        }
        None
    }
}
