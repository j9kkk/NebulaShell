// SSH 会话服务(russh 实现):密码/私钥/键盘交互认证、跳板链、shell 数据泵、exec、resize、TOFU 指纹
use russh::client::{self, Handle};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Mutex as AsyncMutex;

use futures::FutureExt; // Channel::wait().now_or_never():收干已就绪数据做合帧

pub type RemoteTargets = Arc<std::sync::Mutex<HashMap<String, (String, u32, String)>>>;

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
    pub remote_pump: Option<(String, u32)>, // 回连目的地缓存
    pub fp_mismatch: FpMismatch,            // 指纹不匹配时回填,供上层给出可操作的恢复提示
}

#[derive(Debug)]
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
        let known = {
            let data = self.store.data.lock().unwrap();
            data["knownHosts"][self.key.clone()]
                .as_str()
                .map(String::from)
        };
        match known {
            None => {
                {
                    let mut data = self.store.data.lock().unwrap();
                    data["knownHosts"][self.key.clone()] = json!(fp);
                }
                self.store.save().ok();
                Ok(true)
            }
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
                // 同一把密钥、仅编码不同(hex 遗留):升级为现行格式,自愈迁移数据,
                // 之后走快速字符串比较,不再进兼容分支。
                {
                    let mut data = self.store.data.lock().unwrap();
                    data["knownHosts"][self.key.clone()] = json!(fp);
                }
                self.store.save().ok();
                Ok(true)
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
        _session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        let key = format!("{}:{}", connected_address, connected_port);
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
            None => Err(HandlerError::Msg(format!("未注册的远程转发目标: {}", key))),
        }
    }
}

fn void_rule(_: &str) {}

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

struct BoundedOutput {
    prefix: Vec<u8>,
    limit: usize,
    original_bytes: usize,
}
impl BoundedOutput {
    fn new(limit: usize) -> Self {
        Self {
            prefix: Vec::new(),
            limit,
            original_bytes: 0,
        }
    }
    fn push(&mut self, bytes: &[u8]) {
        self.original_bytes = self.original_bytes.saturating_add(bytes.len());
        let take = bytes
            .len()
            .min(self.limit.saturating_sub(self.prefix.len()));
        self.prefix.extend_from_slice(&bytes[..take]);
    }
    fn finish(mut self) -> (String, bool, usize) {
        let truncated = self.original_bytes > self.limit;
        let mut text = take_utf8(&mut self.prefix);
        // A truncation boundary may split a character: drop its incomplete tail.
        if !truncated {
            text.push_str(&String::from_utf8_lossy(&self.prefix));
        }
        (text, truncated, self.original_bytes)
    }
}

/// 判断会话是否仍是当前代(旧泵退出前避免误动新会话)。
/// 只读会话自持的 alive 标记,不锁全局会话表 —— 这张表同时被 exec(监控探针
/// 全程持有)、write、resize 抢占,数据泵热路径上再排一次队会把高 RTT 链路上
/// 每 3 秒一次的探针放大成"输入/输出周期性冻结"。
fn is_alive(session: &Session) -> bool {
    session.alive.load(Ordering::Relaxed)
}

/// 子串查找(needle 非空)。避免为探测回显引入额外依赖。
fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() || haystack.len() < needle.len() {
        return false;
    }
    haystack.windows(needle.len()).any(|w| w == needle)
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
async fn shut_down_session(session: Arc<Session>) {
    for j in &session.jump_handles {
        let _ = j
            .disconnect(russh::Disconnect::ByApplication, "", "en")
            .await;
    }
    let _ = session
        .handle
        .lock()
        .await
        .disconnect(russh::Disconnect::ByApplication, "", "en")
        .await;
}

/// 从会话表回收"这一代"连接:表里仍是同一个 Arc 时才移除并显式断开。
/// 返回 false 表示已被重连替换或已被别的路径回收,调用方不要再推送断连状态。
async fn reclaim_session(service: &SshService, session_id: &str, session: &Arc<Session>) -> bool {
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
    // 只回收这一代的探活:`.await` 期间同 sessionId 可能已经重连出新一代并挂上
    // 自己的循环,按 epoch 匹配才不会误杀新代际、也不留下死会话的句柄。
    service.stop_latency_probe_for(session_id, removed.epoch);
    service.forget_sftp(session_id).await;
    shut_down_session(removed).await;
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
fn watch_internal_transport<R: tauri::Runtime>(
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
                .try_lock()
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
        crate::commands::record_session_event(&app, &session_id, "连接已断开：网络中断");
        crate::ai::emit_evt(
            &app,
            "ssh:status",
            json!({ "sessionId": session_id, "state": "disconnected", "reason": "network" }),
        );
    });
}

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

#[derive(Default)]
struct PendingConnection {
    cancelled: AtomicBool,
    notify: tokio::sync::Notify,
}
impl PendingConnection {
    fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        self.notify.notify_one();
    }
    async fn cancellation(&self) {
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
    /// Handle 不可 Clone(内含 receiver),tcpip_forward 需要 &mut 而其余方法
    /// 只要 &self,故以 Arc<tokio::sync::Mutex<_>> 共享:exec/open_sftp/转发只在
    /// "开通道/子系统/转发请求"这一个往返期间持互斥,数据读写不经过它,
    /// 不会阻塞终端热路径。
    pub handle: Arc<tokio::sync::Mutex<Handle<SshHandler>>>,
    pub writer: tokio::sync::mpsc::UnboundedSender<Vec<u8>>,
    pub resize_tx: tokio::sync::mpsc::UnboundedSender<(u32, u32)>,
    pub host: Value,
    /// 会话类型(终端 / 内部通道)。建连时定下,存活期不变:
    /// `find_by_host`、`write`/`resize` 都按它分流。
    pub kind: SessionKind,
    pub jump_handles: Vec<Handle<SshHandler>>,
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
    ping: tokio::sync::Mutex<Option<PingChannel>>,
    /// 会话级「探活让路」降级开关(建连时 false)。
    ///
    /// 远端 sshd 的 `MaxSessions` 是**按连接**算的:常驻探活通道和业务 exec 通道
    /// 抢同一份额度。一旦服务端回 `AdministrativelyProhibited`(原因码 1),说明
    /// 配额已经打满,此时最该让路的就是这条纯粹为了显示延迟而存在的通道 ——
    /// 置 true 后:探活循环立即退出、按需探测直接拒绝,业务通道再重试一次。
    /// 粘性(不自动恢复):配额是否真的宽松下来无法从客户端可靠判断,而每 15s
    /// 重试一次探活就是每 15s 抢占一次业务配额,得不偿失;重连会带新会话复位。
    ping_disabled: AtomicBool,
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
    ping_release: tokio::sync::Mutex<()>,
    generation: Arc<PendingConnection>,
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
    async fn release_ping(&self, stale: Option<PingChannel>) {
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
    async fn yield_ping_quota(&self) -> bool {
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
    async fn shutdown(&mut self) {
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

static EPOCH_SEQ: AtomicU64 = AtomicU64::new(1);

fn next_epoch() -> u64 {
    EPOCH_SEQ.fetch_add(1, Ordering::Relaxed)
}

/// 关闭一条已开通道的短超时。
///
/// `russh 0.46` 的 `Channel` 没有 `Drop` 实现:直接丢弃**不会**给服务端发
/// `CHANNEL_CLOSE`,远端 sshd 会一直认为这条 session 通道还活着,永久占掉一个
/// `MaxSessions`(默认 10)名额 —— 攒够就再也开不出新通道,业务 exec 全部报
/// `AdministrativelyProhibited`(服务端日志 `error: no more sessions`)。
/// 所以任何失败/超时路径都必须显式 `close()`;而僵死连接上的 `close()` 会一直
/// 等发送队列,故统一套 1s 上限,超时即放弃(连接本身已经不可用了)。
const CHANNEL_CLOSE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(1);

/// 关闭通道前先发 `CHANNEL_EOF` 的上限。
///
/// 远端回显进程(`cat`)/ 命令进程读到 stdin 结束才会退出,而 EOF 只是往发送
/// 队列塞一条消息,正常毫秒级返回;僵死链路上快速失败即可,把余下时间留给
/// `close` 与等服务端确认关闭。
const CHANNEL_EOF_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(250);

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
fn is_admin_prohibited(err: &russh::Error) -> bool {
    matches!(
        err,
        russh::Error::ChannelOpenFailure(russh::ChannelOpenFailure::AdministrativelyProhibited)
    ) || err.to_string().contains("AdministrativelyProhibited")
}

/// 通道被拒时的用户可见错误。
///
/// `AdministrativelyProhibited` 极易被读成「没有权限执行命令」,而真实原因通常
/// 是通道配额打满:这里直接给出中文根因与可执行的排查方向。
const ADMIN_PROHIBITED_MSG: &str = "远端 sshd 拒绝打开新的会话通道(原因码 AdministrativelyProhibited)。\
常见原因:这条连接上同时打开的通道数已达到 sshd 的 MaxSessions 上限(默认 10,服务端日志 error: no more sessions),\
或服务端策略限制(ForceCommand / PermitOpen / 堡垒机规则)。\
建议断开后重连,或排查服务端 sshd 的 MaxSessions 与相关策略配置。";

/// 打开通道失败时的错误文本:行政拒绝给中文诊断,其余原样透出。
fn channel_open_error(err: &russh::Error) -> String {
    if is_admin_prohibited(err) {
        ADMIN_PROHIBITED_MSG.to_string()
    } else {
        err.to_string()
    }
}

/// 显式关闭通道(吞掉 dead transport 上的错误)。
async fn close_channel_quietly(channel: &russh::Channel<russh::client::Msg>) {
    let _ = tokio::time::timeout(CHANNEL_CLOSE_TIMEOUT, channel.close()).await;
}

/// 半开/异常通道的收尾:eof + close 都带短超时,错误一律吞掉。
async fn shut_down_channel(channel: &russh::Channel<russh::client::Msg>) {
    let _ = tokio::time::timeout(CHANNEL_CLOSE_TIMEOUT, channel.eof()).await;
    close_channel_quietly(channel).await;
}

/// 有 deadline 时有界等待(deadline 为 `None` 表示调用方自己负责中止)。
///
/// 超时只表示"这一轮不等了":调用方必须自己把已经拿到的资源(通道)显式收尾,
/// 不能指望 future 被取消时替它发 `CHANNEL_CLOSE`(`russh::Channel` 没有 `Drop`)。
async fn bounded<F: std::future::Future>(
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

/// A remote registration owns the exact transport that accepted it. Session IDs
/// can be reused before asynchronous stop cleanup gets a chance to run.
pub struct RemoteForward {
    handle: Arc<AsyncMutex<Handle<SshHandler>>>,
    bind_host: String,
    bound_port: u32,
}
impl RemoteForward {
    pub async fn cancel(self) {
        let handle = self.handle.lock().await;
        let _ = handle
            .cancel_tcpip_forward(&self.bind_host, self.bound_port)
            .await;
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

// A caller-side timeout or task abort can drop connect() without calling disconnect.
// Cancel synchronously, then remove only this generation from the pending registry.
struct PendingGuard {
    service: std::sync::Weak<SshService>,
    session_id: String,
    token: Arc<PendingConnection>,
    completed: bool,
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
                    service.forget_sftp(&sid).await;
                    shut_down_session(session).await;
                }
            });
        }
    }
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

    /// 丢弃指定会话的 SFTP 缓存(连接被替换/回收/断开时调用)
    pub async fn forget_sftp(&self, session_id: &str) {
        self.sftp_sessions.lock().await.remove(session_id);
        self.sftp_open_locks.lock().unwrap().remove(session_id);
    }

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
            alive: AtomicBool::new(old.alive.load(Ordering::Relaxed)),
            read_only: AtomicBool::new(old.read_only.load(Ordering::Relaxed)),
            epoch,
            ping: tokio::sync::Mutex::new(None),
            ping_disabled: AtomicBool::new(old.ping_disabled.load(Ordering::Relaxed)),
            ping_release: tokio::sync::Mutex::new(()),
            generation: old.generation.clone(),
        });
        sessions.insert(session_id.to_string(), fresh);
        Some(old_epoch)
    }

    /// 文件面板/传输任务使用的端点描述:代次 + 展示名 + 主机摘要。
    pub async fn session_endpoint(&self, session_id: &str) -> Option<crate::transfer::Endpoint> {
        let sessions = self.sessions.lock().await;
        let s = sessions.get(session_id)?;
        if !s.alive.load(Ordering::Relaxed) {
            return None;
        }
        Some(crate::transfer::Endpoint {
            session_id: session_id.to_string(),
            epoch: s.epoch,
            label: crate::transfer::label_of(&s.host),
            summary: crate::transfer::host_summary_of(&s.host),
        })
    }

    /// 已连接会话的主机摘要(user@host:port),清理台账按它配对。
    pub async fn session_summary(&self, session_id: &str) -> Option<String> {
        let sessions = self.sessions.lock().await;
        sessions
            .get(session_id)
            .filter(|s| s.alive.load(Ordering::Relaxed))
            .map(|s| crate::transfer::host_summary_of(&s.host))
    }

    fn make_config() -> Arc<client::Config> {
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

    async fn auth(handle: &mut Handle<SshHandler>, user: &str, host: &Value) -> Result<(), String> {
        let auth_type = host["authType"].as_str().unwrap_or("password");
        let password = host["password"].as_str().unwrap_or("");
        if auth_type == "key" {
            let pem = host["privateKey"].as_str().unwrap_or("");
            if pem.is_empty() {
                return Err("未配置私钥,请编辑主机补全".into());
            }
            let pem = if !pem.contains('\n') && pem.contains("\\n") {
                pem.replace("\\n", "\n")
            } else {
                pem.to_string()
            };
            let passphrase = host["passphrase"].as_str().filter(|s| !s.is_empty());
            let key = russh::keys::decode_secret_key(&pem, passphrase)
                .map_err(|e| format!("私钥解析失败: {}", e))?;
            let ok = handle
                .authenticate_publickey(user, Arc::new(key))
                .await
                .map_err(|e| e.to_string())?;
            if !ok {
                return Err("私钥认证失败".into());
            }
            Ok(())
        } else {
            if password.is_empty() {
                return Err("未配置密码,请编辑主机补全".into());
            }
            let ok = handle
                .authenticate_password(user, password)
                .await
                .map_err(|e| e.to_string())?;
            if !ok {
                // 退化到键盘交互(与 Electron 版 keyboard-interactive 自动应答一致)
                use russh::client::KeyboardInteractiveAuthResponse as Kir;
                let mut r = handle
                    .authenticate_keyboard_interactive_start(user, None)
                    .await
                    .map_err(|e| e.to_string())?;
                loop {
                    match r {
                        Kir::InfoRequest { .. } => {
                            r = handle
                                .authenticate_keyboard_interactive_respond(vec![
                                    password.to_string()
                                ])
                                .await
                                .map_err(|e| e.to_string())?;
                        }
                        Kir::Success => break,
                        Kir::Failure => {
                            return Err("All configured authentication methods failed".into())
                        }
                    }
                }
            }
            Ok(())
        }
    }

    async fn connect_one(
        &self,
        store: Arc<crate::config::Store>,
        host: &Value,
        sock: Option<BoxStream>,
    ) -> Result<Handle<SshHandler>, String> {
        let host_addr = host["host"].as_str().unwrap_or("");
        let port = host["port"].as_i64().unwrap_or(22);
        let user = host["username"].as_str().unwrap_or("root");
        let key = format!("{}:{}", host_addr, port);
        // 每一跳各持一个槽:check_server_key 填入后由 connect_err 读出,
        // 这样跳板链上"哪一跳换钥"能定位到具体主机,而不是笼统报最终目标失败。
        let fp_mismatch: FpMismatch = Arc::new(std::sync::Mutex::new(None));
        let handler = SshHandler {
            host_id: host["id"].as_str().unwrap_or("").to_string(),
            key,
            password: host["password"].as_str().unwrap_or("").to_string(),
            store: store.clone(),
            remote_targets: self.remote_targets.clone(),
            remote_pump: None,
            fp_mismatch: fp_mismatch.clone(),
        };
        let handle = match sock {
            Some(stream) => client::connect_stream(Self::make_config(), stream, handler)
                .await
                .map_err(|e| connect_err(host_addr, e, &fp_mismatch))?,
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
                client::connect_stream(Self::make_config(), sock, handler)
                    .await
                    .map_err(|e| connect_err(host_addr, e, &fp_mismatch))?
            }
        };
        let mut guard = SetupHandles(vec![handle]);
        Self::auth(&mut guard.0[0], user, host).await?;
        Ok(guard.0.pop().unwrap())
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
            setup.0.push(jh);
            let ch = setup
                .0
                .last()
                .unwrap()
                .channel_open_direct_tcpip(&target_host, target_port, "127.0.0.1", 0)
                .await
                .map_err(|e| format!("跳板 {} 建立直连失败: {}", jhost, e))?;
            prev_sock = Some(Box::new(ch.into_stream()));
        }
        Ok((prev_sock.expect("jump_ids non-empty"), setup))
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

    /// 连接(支持跳板链 host.jumpIds):返回 (sessionId, 跳板连接数)
    pub async fn connect<R: tauri::Runtime>(
        self: &Arc<Self>,
        app: tauri::AppHandle<R>,
        host_full: Value,
        session_id: String,
    ) -> Result<usize, String> {
        // 类型在建连之前定死:后续所有分流(PTY/shell、断连监控、转发)都以它为准。
        let kind = SessionKind::from_session_id(&session_id);
        let token = Arc::new(PendingConnection::default());
        {
            let mut pending = self.pending.lock().await;
            if let Some(previous) = pending.insert(session_id.clone(), token.clone()) {
                previous.cancel();
            }
        }
        let mut pending_guard = PendingGuard {
            service: Arc::downgrade(self),
            session_id: session_id.clone(),
            token: token.clone(),
            completed: false,
        };
        let result = tokio::select! {
            biased;
            _ = token.cancellation() => Err("连接已取消".to_string()),
            result = self.connect_pending(app, host_full, session_id.clone(), token.clone(), kind) => result,
        };
        let mut pending = self.pending.lock().await;
        if pending
            .get(&session_id)
            .map(|current| Arc::ptr_eq(current, &token))
            .unwrap_or(false)
        {
            pending.remove(&session_id);
        }
        pending_guard.completed = true;
        result
    }

    async fn connect_pending<R: tauri::Runtime>(
        self: &Arc<Self>,
        app: tauri::AppHandle<R>,
        host_full: Value,
        session_id: String,
        token: Arc<PendingConnection>,
        kind: SessionKind,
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

        // 跳板链:逐级 forwardOut 直通流到最终目标
        let mut setup = SetupHandles::default();
        let mut prev_sock: Option<BoxStream> = None;
        let chain_len = jump_ids.len();
        for (i, jid) in jump_ids.iter().enumerate() {
            let jump = self
                .store
                .host_full(jid)
                .map_err(|e| format!("跳板: {}", e))?;
            let jhost = jump["host"].as_str().unwrap_or("").to_string();
            let target = if i + 1 < jump_ids.len() {
                self.store
                    .host_full(&jump_ids[i + 1])
                    .map_err(|e| format!("跳板: {}", e))?
            } else {
                host_full.clone()
            };
            let jh = self
                .connect_one(self.store.clone(), &jump, prev_sock.take())
                .await
                .map_err(|e| format!("跳板 {} 失败: {}", jhost, e))?;
            setup.0.push(jh);
            let ch = setup
                .0
                .last()
                .unwrap()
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

        let handle = self
            .connect_one(self.store.clone(), &host_full, prev_sock)
            .await
            .map_err(|e| {
                if chain_len > 0 {
                    format!("经跳板连接 {} 失败: {}", host_addr, e)
                } else {
                    e
                }
            })?;

        setup.0.push(handle);
        // 终端会话:开 PTY + shell,之后由数据泵接管读写。
        // 内部通道(AiLink/Batch)只在远端跑 exec:申请 PTY 会白开一个登录 shell
        // 进程 + 100x30 的 pty,再挂一条永远没人读的 ssh:data 泵。
        let shell = if kind.is_internal() {
            None
        } else {
            let channel = setup
                .0
                .last()
                .unwrap()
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
        let (writer_tx, mut writer_rx) = tokio::sync::mpsc::unbounded_channel::<Vec<u8>>();
        let (resize_tx, mut resize_rx) = tokio::sync::mpsc::unbounded_channel::<(u32, u32)>();

        // 先登记会话再启动数据泵:数据泵靠 session.alive 判断自己是否仍是该
        // 会话的主人,登记与否不影响首批输出(Arc 克隆自持),但保持先登记的
        // 顺序能让"会话不存在"类查询(write/resize)在泵启动前就拿到正确结果。
        //
        // 原子替换:若该 sessionId 已有旧会话(自动重连走的就是这条路径),
        // 必须先显式断开,否则旧 TCP 连接与 shell 通道会永久泄漏
        // (russh 的 Handle::drop 不做任何关闭动作)。
        // Keep pending locked through publication and connected emit. A disconnect
        // either cancels setup or removes this published generation, never misses it.
        let pending = self.pending.lock().await;
        let current = pending
            .get(&session_id)
            .map(|p| Arc::ptr_eq(p, &token))
            .unwrap_or(false);
        if !current || token.cancelled.load(Ordering::SeqCst) {
            return Err("连接已取消".into());
        }
        self.forget_sftp(&session_id).await;
        let handle = setup.0.pop().unwrap();
        let session = Arc::new(Session {
            handle: Arc::new(tokio::sync::Mutex::new(handle)),
            writer: writer_tx,
            resize_tx,
            host: host_full,
            kind,
            jump_handles: std::mem::take(&mut setup.0),
            alive: AtomicBool::new(true),
            read_only: AtomicBool::new(false),
            epoch: next_epoch(),
            ping: tokio::sync::Mutex::new(None),
            ping_disabled: AtomicBool::new(false),
            ping_release: tokio::sync::Mutex::new(()),
            generation: token.clone(),
        });
        let replaced = {
            let mut sessions = self.sessions.lock().await;
            let old = sessions.insert(session_id.clone(), session.clone());
            if let Some(old) = old.as_ref() {
                old.alive.store(false, Ordering::Relaxed);
            }
            old
        };
        crate::ai::emit_evt(
            &app,
            "ssh:status",
            json!({ "sessionId": session_id.clone(), "state": "connected", "label": format!("{}@{}", user, host_addr) }),
        );
        // 重连续录:先写标记再启动数据泵,保证标记排在新连接的第一个字节之前
        crate::commands::record_session_connected(
            &app,
            &session_id,
            &format!("{}@{}", user, host_addr),
        );
        // AiLink 内部通道建连即开轻量延迟探活(终端走 start_monitor 的指标采样,
        // Batch 是一次性通道,两者都不在这里启动)。
        //
        // 必须在 `drop(pending)` 之前登记:并发的 disconnect 要么取消这次建连
        // (此时 start 根本不会跑),要么等这把锁、在我们的登记之后把这一代连同
        // 探活一起清掉;放到锁外就会出现「disconnect 已扫完、探活才登记」的泄漏。
        if kind == SessionKind::AiLink {
            self.start_ailink_latency_probe(&app, &session_id, &session);
        }
        drop(pending);
        if let Some(old) = replaced {
            tokio::spawn(shut_down_session(old));
        }

        // 终端会话才有 shell 通道;内部通道到这儿就收工 —— 它没有可泵的通道,
        // 收尾改由 transport 关闭信号监控负责(见 watch_internal_transport)。
        let mut channel = match shell {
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
            let mut pending: Vec<u8> = Vec::new(); // 跨消息未拼完的多字节序列
            let mut batch: Vec<u8> = Vec::new(); // 本轮累积的数据(合帧)
            let mut exit: Option<Value> = None;
            'pump: loop {
                if !is_alive(&pump_session) {
                    break 'pump;
                }
                batch.clear();
                // 1) 先收干"已就绪"的数据消息,合成单个事件(降低 IPC 次数与 GC 压力)。
                //    设上限 64 条,避免持续洪泛把写入/尺寸变化饿死。
                for _ in 0..64 {
                    match channel.wait().now_or_never() {
                        Some(Some(russh::ChannelMsg::Data { ref data }))
                        | Some(Some(russh::ChannelMsg::ExtendedData { ref data, .. })) => {
                            batch.extend_from_slice(data);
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
                            exit = Some(
                                json!({ "sessionId": pump_sid, "state": "disconnected", "reason": "network" }),
                            );
                            break;
                        }
                        Some(Some(_)) => {}
                        None => break, // 没有更多就绪数据
                    }
                }

                // 2) 空闲时阻塞等待数据 / 输入 / 尺寸变化
                if batch.is_empty() && exit.is_none() {
                    let msg = tokio::select! {
                        m = channel.wait() => m,
                        r = resize_rx.recv() => {
                            // None = Session 已从会话表移除(发送端随之 drop)。
                            // 此时必须退出,否则 recv() 会持续立即返回 None 形成忙等。
                            match r {
                                Some((cols, rows)) => {
                                    let _ = channel.window_change(cols, rows, 0, 0).await;
                                    continue;
                                }
                                None => break 'pump,
                            }
                        }
                        d = writer_rx.recv() => {
                            match d {
                                Some(bytes) => {
                                    if !pump_session.read_only.load(Ordering::SeqCst) && is_alive(&pump_session) {
                                        if let Err(error) = channel.data(&bytes[..]).await {
                                            if is_alive(&pump_session) {
                                                crate::ai::emit_evt(&pump_app, "ssh:status", json!({ "sessionId": pump_sid, "state": "disconnected", "reason": "network", "error": error.to_string() }));
                                                crate::commands::record_session_event(&pump_app, &pump_sid, "连接已断开：网络中断");
                                            }
                                            break 'pump;
                                        }
                                    }
                                    continue;
                                }
                                None => break 'pump,
                            }
                        }
                    };
                    match msg {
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
                            exit = Some(
                                json!({ "sessionId": pump_sid, "state": "disconnected", "reason": "network" }),
                            );
                        }
                        Some(_) => continue,
                    }
                }

                // 3) 发射数据(仅当仍是该会话的主人,避免旧泵污染新会话)
                if !batch.is_empty() {
                    pending.extend_from_slice(&batch);
                    let text = take_utf8(&mut pending);
                    if !text.is_empty() && is_alive(&pump_session) {
                        crate::commands::record_session_log(&pump_app, &pump_sid, &text);
                        crate::ai::emit_evt(
                            &pump_app,
                            "ssh:data",
                            json!({ "sessionId": pump_sid, "data": text }),
                        );
                    }
                }

                // 4) 通道结束:发退出状态后退出泵。日志同步写"连接已断开"标记,
                //    只在仍是该会话主人时写(避免旧泵污染重连后的新日志)。
                if let Some(st) = exit {
                    if is_alive(&pump_session) {
                        crate::commands::record_session_event(
                            &pump_app,
                            &pump_sid,
                            &format!("连接已断开：{}", pump_exit_reason(&st)),
                        );
                        crate::ai::emit_evt(&pump_app, "ssh:status", st);
                    }
                    break 'pump;
                }
            }

            // 5) 自回收:远端主动断开时,会话必须从 sessions 移除,
            //    否则连接(含跳板链)与通道会一直留在 map 里。
            //    Arc 指针不一致说明本会话已被重连替换,不能动新会话。
            reclaim_session(&pump_svc, &pump_sid, &pump_session).await;
        });
        Ok(chain_len)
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
        let mut h = bounded(deadline, session.handle.lock())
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
    async fn open_exec_channel(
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

impl SshService {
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

    pub async fn direct_tcpip(
        &self,
        session_id: &str,
        dest_host: &str,
        dest_port: u32,
        src_ip: &str,
        src_port: u32,
    ) -> Result<BoxStream, String> {
        let handle = {
            let sessions = self.sessions.lock().await;
            sessions
                .get(session_id)
                .ok_or("会话不存在或已断开")?
                .handle
                .clone()
        };
        let ch = {
            let mut h = handle.lock().await;
            h.channel_open_direct_tcpip(dest_host, dest_port, src_ip, src_port)
                .await
                .map_err(|e| e.to_string())?
        };
        Ok(Box::new(ch.into_stream()) as BoxStream)
    }

    pub async fn remote_forward_listen(
        &self,
        session_id: &str,
        bind_host: &str,
        bind_port: u32,
    ) -> Result<(u32, RemoteForward), String> {
        let handle = {
            let sessions = self.sessions.lock().await;
            sessions
                .get(session_id)
                .ok_or("会话不存在或已断开")?
                .handle
                .clone()
        };
        let allocated_port = handle
            .lock()
            .await
            .tcpip_forward(bind_host, bind_port)
            .await
            .map_err(|e| e.to_string())?;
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
                handle,
                bind_host: bind_host.to_string(),
                bound_port,
            },
        ))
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
        if let Some(s) = removed {
            drop(sessions);
            self.forget_sftp(session_id).await;
            shut_down_session(s).await;
        }
    }

    pub async fn session_host_id(&self, session_id: &str) -> Option<String> {
        let sessions = self.sessions.lock().await;
        sessions
            .get(session_id)
            .map(|s| s.host["id"].as_str().unwrap_or("").to_string())
    }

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
        let session = {
            let sessions = self.sessions.lock().await;
            let s = sessions.get(session_id).ok_or("会话不存在或已断开")?;
            if !s.alive.load(Ordering::Relaxed) {
                return Err("会话不存在或已断开".into());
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
    async fn probe_session_latency(
        session: &Session,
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
    /// 单轮探测上限:远端 `cat` 卡死或链路黑洞时不能让它占着会话的探测锁
    /// 拖到下一轮(前端弹框触发的按需探测同样用这个上限)。
    pub const AI_LINK_LATENCY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(4);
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
        crate::ai::emit_evt(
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

    fn spawn_latency_loop<R: tauri::Runtime>(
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
                    crate::ai::emit_evt(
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

    /// 分片睡眠:整轮 15s 拆成 250ms 小块,断开/顶替时不必等满一轮才退出。
    /// 返回 false 表示这一代会话已死。
    async fn sleep_while_alive(session: &Session, total: std::time::Duration) -> bool {
        const STEP: std::time::Duration = std::time::Duration::from_millis(250);
        let mut left = total;
        while !left.is_zero() {
            let slice = left.min(STEP);
            tokio::time::sleep(slice).await;
            if !is_alive(session) {
                return false;
            }
            left -= slice;
        }
        true
    }

    /// 为会话建立常驻回显通道。
    ///
    /// 超时(`deadline`)**收口在这里**:开通道、发 exec 各自有界,任何一步失败/
    /// 超时都先把通道显式关掉再返回 —— 已开通道裸 drop 等于在服务端泄漏一个
    /// `MaxSessions` 名额(见 `CHANNEL_CLOSE_TIMEOUT`)。
    async fn open_ping(
        session: &Session,
        deadline: tokio::time::Instant,
    ) -> Result<PingChannel, String> {
        if session.ping_disabled.load(Ordering::SeqCst) {
            return Err(Self::PING_DISABLED_MSG.into());
        }
        let opened = {
            // 等 handle 锁也要受 deadline 约束:另一条探测/业务命令可能正持锁做
            // 往返。这里还没开通道,超时不影响配额,不必降级。
            let handle = match bounded(Some(deadline), session.handle.lock()).await {
                Ok(handle) => handle,
                Err(()) => return Err("延迟探测超时".into()),
            };
            tokio::time::timeout_at(deadline, handle.channel_open_session()).await
        };
        let channel = match opened {
            Ok(Ok(channel)) => channel,
            Ok(Err(e)) => {
                if is_admin_prohibited(&e) {
                    // 服务端连探活通道都不给:配额已经打满,探活不重试,永久让路。
                    session.ping_disabled.store(true, Ordering::SeqCst);
                    return Err(ADMIN_PROHIBITED_MSG.to_string());
                }
                return Err(e.to_string());
            }
            Err(_) => {
                // 打开请求在途被取消:服务端可能已经把通道建好了,客户端却拿不到
                // 句柄去关闭它。这种状态下继续探活只会继续抢占配额,直接降级。
                session.ping_disabled.store(true, Ordering::SeqCst);
                return Err("延迟探测超时".into());
            }
        };
        match tokio::time::timeout_at(deadline, channel.exec(true, PING_ECHO_CMD)).await {
            Ok(Ok(())) => {
                // 读 stdin 直到 EOF,不需要写 EOF/close:通道随会话一起结束。
                Ok(PingChannel {
                    channel,
                    seq: 0,
                    buf: Vec::new(),
                })
            }
            Ok(Err(e)) => {
                close_channel_quietly(&channel).await;
                if is_admin_prohibited(&e) {
                    session.ping_disabled.store(true, Ordering::SeqCst);
                    return Err(ADMIN_PROHIBITED_MSG.to_string());
                }
                Err(e.to_string())
            }
            Err(_) => {
                close_channel_quietly(&channel).await;
                Err("延迟探测超时".into())
            }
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
        const ROUND_TRIP_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);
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
        // 探针在服务器上跑 ps/lsof,负载高的机器上 lsof 可达秒级甚至卡死,
        // 而 exec_limited 等 Close 无限期 —— 不加超时,文件面板首开会跟着挂起。
        // 超时按探测失败处理,兜底链路(pwd → cd → None)不变。
        //
        // 超时必须走 exec_limited_timeout(超时在通道读循环内部收口并显式关通道):
        // 外层 tokio::time::timeout 包 exec 会在超时时取消 future,把已开通道裸 drop,
        // 服务端就永久少一个 MaxSessions 名额 —— 反复探测最终会把配额耗尽。
        const PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);
        if let Ok((_, out, _, _)) = self
            .exec_limited_timeout(session_id, Self::CWD_PROBE, usize::MAX, PROBE_TIMEOUT)
            .await
        {
            if let Some(p) = Self::extract_probed_cwd(&out, true) {
                return Ok(Some(p));
            }
        }
        // 兜底:exec 通道里 pwd (POSIX/PowerShell) 或 cd (Windows cmd.exe) = 登录家目录
        if let Ok((code, out, _, _)) = self
            .exec_limited_timeout(
                session_id,
                "pwd 2>/dev/null || cd",
                usize::MAX,
                PROBE_TIMEOUT,
            )
            .await
        {
            if code == 0 {
                if let Some(p) = Self::extract_probed_cwd(&out, false) {
                    return Ok(Some(p));
                }
            }
        }
        Ok(None)
    }

    /// 从 CWD_PROBE 或 `pwd || cd` 输出中提取规范化的 SFTP 绝对路径：
    /// 兼容 POSIX `/home/u` 与 Windows `C:\Users\Administrator`（转为 `/C:/Users/Administrator`）。
    pub fn extract_probed_cwd(out: &str, require_prefix: bool) -> Option<String> {
        for line in out.lines().rev() {
            let candidate = if require_prefix {
                line.trim_start().strip_prefix("NB_CWD ")?.trim()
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
                return Some(crate::sftp::normalize_sftp_path(candidate));
            }
            if crate::sftp::is_windows_drive_path(candidate) {
                return Some(crate::sftp::normalize_sftp_path(candidate));
            }
        }
        None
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

#[cfg(test)]
mod lifecycle_tests {
    use super::*;
    use std::time::Duration;

    type ForwardRequests = Arc<std::sync::Mutex<Vec<(bool, String, u32)>>>;

    struct ForwardServer(ForwardRequests);
    #[async_trait::async_trait]
    impl russh::server::Handler for ForwardServer {
        type Error = russh::Error;

        async fn auth_none(&mut self, _: &str) -> Result<russh::server::Auth, Self::Error> {
            Ok(russh::server::Auth::Accept)
        }

        async fn tcpip_forward(
            &mut self,
            address: &str,
            port: &mut u32,
            _: &mut russh::server::Session,
        ) -> Result<bool, Self::Error> {
            if *port == 0 {
                *port = 41234;
            }
            self.0.lock().unwrap().push((false, address.into(), *port));
            Ok(true)
        }

        async fn cancel_tcpip_forward(
            &mut self,
            address: &str,
            port: u32,
            _: &mut russh::server::Session,
        ) -> Result<bool, Self::Error> {
            self.0.lock().unwrap().push((true, address.into(), port));
            Ok(true)
        }
    }

    // Entire SSH exchange runs through in-memory duplex streams, never a host/socket.
    async fn forward_session(
        ssh: &SshService,
        key: &str,
        requests: ForwardRequests,
    ) -> Arc<Session> {
        let (client_stream, server_stream) = tokio::io::duplex(65536);
        let config = russh::server::Config {
            keys: vec![russh::keys::key::KeyPair::generate_ed25519()],
            ..Default::default()
        };
        let server = tokio::spawn(russh::server::run_stream(
            Arc::new(config),
            server_stream,
            ForwardServer(requests),
        ));
        let handler = SshHandler {
            host_id: "host".into(),
            key: key.into(),
            password: String::new(),
            store: ssh.store.clone(),
            remote_targets: ssh.remote_targets.clone(),
            remote_pump: None,
            fp_mismatch: Default::default(),
        };
        let mut handle = client::connect_stream(SshService::make_config(), client_stream, handler)
            .await
            .unwrap();
        assert!(handle.authenticate_none("test").await.unwrap());
        server.await.unwrap().unwrap();
        Arc::new(Session {
            handle: Arc::new(AsyncMutex::new(handle)),
            writer: tokio::sync::mpsc::unbounded_channel().0,
            resize_tx: tokio::sync::mpsc::unbounded_channel().0,
            host: json!({"id": "host"}),
            kind: SessionKind::Terminal,
            jump_handles: Vec::new(),
            alive: AtomicBool::new(true),
            read_only: AtomicBool::new(false),
            epoch: next_epoch(),
            ping: tokio::sync::Mutex::new(None),
            ping_disabled: AtomicBool::new(false),
            ping_release: tokio::sync::Mutex::new(()),
            generation: Arc::new(PendingConnection::default()),
        })
    }

    async fn check_remote_cancellation(remove_replacement: bool) {
        let dir =
            std::env::temp_dir().join(format!("nb-forward-generation-{}", uuid::Uuid::new_v4()));
        let ssh = SshService::new(
            Arc::new(crate::config::Store::load_plain(dir.clone())),
            Default::default(),
        );
        let old_requests: ForwardRequests = Default::default();
        let new_requests: ForwardRequests = Default::default();
        let old = forward_session(&ssh, "old", old_requests.clone()).await;
        let new = forward_session(&ssh, "new", new_requests.clone()).await;
        ssh.sessions
            .lock()
            .await
            .insert("same-id".into(), old.clone());
        let (port, registration) = ssh
            .remote_forward_listen("same-id", "127.0.0.1", 0)
            .await
            .unwrap();
        assert_eq!(port, 41234);
        let (release, ready) = tokio::sync::oneshot::channel();
        let cancellation = tokio::spawn(async move {
            ready.await.unwrap();
            registration.cancel().await;
        });
        old.alive.store(false, Ordering::Relaxed);
        ssh.sessions
            .lock()
            .await
            .insert("same-id".into(), new.clone());
        let (_, replacement) = ssh
            .remote_forward_listen("same-id", "127.0.0.1", port)
            .await
            .unwrap();
        if remove_replacement {
            ssh.sessions.lock().await.remove("same-id");
        }
        release.send(()).unwrap();
        cancellation.await.unwrap();
        assert_eq!(
            *old_requests.lock().unwrap(),
            vec![
                (false, "127.0.0.1".into(), port),
                (true, "127.0.0.1".into(), port)
            ]
        );
        assert_eq!(
            *new_requests.lock().unwrap(),
            vec![(false, "127.0.0.1".into(), port)]
        );
        // Stopping a current registration still sends its own cancellation.
        replacement.cancel().await;
        assert_eq!(
            new_requests.lock().unwrap().last().unwrap(),
            &(true, "127.0.0.1".into(), port)
        );
        shut_down_session(old).await;
        shut_down_session(new).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn remote_forward_cancellation_keeps_handle_after_same_id_replacement() {
        tokio::time::timeout(Duration::from_secs(5), check_remote_cancellation(false))
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn remote_forward_cancellation_keeps_handle_after_session_removal() {
        tokio::time::timeout(Duration::from_secs(5), check_remote_cancellation(true))
            .await
            .unwrap();
    }

    #[test]
    fn bounded_exec_prefix_drains_counts_and_keeps_utf8_boundary() {
        let mut output = BoundedOutput::new(5);
        output.push("ab中".as_bytes());
        output.push("文tail".as_bytes());
        assert_eq!(output.finish(), ("ab中".into(), true, 12));
        let mut split = BoundedOutput::new(4);
        split.push("ab中文".as_bytes());
        assert_eq!(split.finish(), ("ab".into(), true, 8));
        let mut chunks = BoundedOutput::new(100);
        for byte in "中文".as_bytes() {
            chunks.push(&[*byte]);
        }
        assert_eq!(chunks.finish(), ("中文".into(), false, 6));
        let mut empty = BoundedOutput::new(0);
        empty.push(b"stderr");
        assert_eq!(empty.finish(), ("".into(), true, 6));
    }

    #[tokio::test]
    async fn cancellation_retains_notification_before_wait() {
        let token = PendingConnection::default();
        token.cancel();
        tokio::time::timeout(Duration::from_millis(100), token.cancellation())
            .await
            .unwrap();
        assert!(token.cancelled.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn disconnect_cancels_pending_even_without_established_session() {
        let dir = std::env::temp_dir().join(format!("nb-pending-unit-{}", uuid::Uuid::new_v4()));
        let store = Arc::new(crate::config::Store::load_plain(dir.clone()));
        let ssh = SshService::new(store, Default::default());
        let token = Arc::new(PendingConnection::default());
        ssh.pending
            .lock()
            .await
            .insert("pending".into(), token.clone());
        ssh.disconnect("pending").await;
        assert!(token.cancelled.load(Ordering::SeqCst));
        assert!(ssh.pending.lock().await.is_empty());
        assert!(ssh.sessions.lock().await.is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn dropped_attempt_guard_removes_only_its_own_pending_generation() {
        let dir = std::env::temp_dir().join(format!("nb-drop-guard-{}", uuid::Uuid::new_v4()));
        let store = Arc::new(crate::config::Store::load_plain(dir.clone()));
        let ssh = Arc::new(SshService::new(store, Default::default()));
        let old = Arc::new(PendingConnection::default());
        let new = Arc::new(PendingConnection::default());
        ssh.pending
            .lock()
            .await
            .insert("superseded".into(), new.clone());
        ssh.pending
            .lock()
            .await
            .insert("aborted".into(), old.clone());
        let guard = |sid: &str| PendingGuard {
            service: Arc::downgrade(&ssh),
            session_id: sid.into(),
            token: old.clone(),
            completed: false,
        };
        drop(guard("superseded"));
        drop(guard("aborted"));
        tokio::time::timeout(Duration::from_secs(1), async {
            while ssh.pending.lock().await.contains_key("aborted") {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert!(old.cancelled.load(Ordering::SeqCst));
        assert!(!new.cancelled.load(Ordering::SeqCst));
        assert!(Arc::ptr_eq(
            ssh.pending.lock().await.get("superseded").unwrap(),
            &new
        ));
        let _ = std::fs::remove_dir_all(dir);
    }

    // Synthetic loopback socket never completes SSH handshake; no credentials/real host.
    #[tokio::test]
    async fn cancelled_handshake_returns_promptly_and_releases_socket() {
        let dir = std::env::temp_dir().join(format!("nb-cancel-socket-{}", uuid::Uuid::new_v4()));
        let store = Arc::new(crate::config::Store::load_plain(dir.clone()));
        let ssh = Arc::new(SshService::new(store, Default::default()));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap()
            .handle()
            .clone();
        let service = ssh.clone();
        let attempt = tokio::spawn(async move {
            service.connect(app, json!({"host":"127.0.0.1", "port":port, "username":"test", "password":"unused"}), "cancel-unit".into()).await
        });
        let (mut socket, _) = tokio::time::timeout(Duration::from_secs(3), listener.accept())
            .await
            .unwrap()
            .unwrap();
        ssh.disconnect("cancel-unit").await;
        let result = tokio::time::timeout(Duration::from_secs(3), attempt)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result.unwrap_err(), "连接已取消");
        assert!(ssh.pending.lock().await.is_empty());
        assert!(ssh.sessions.lock().await.is_empty());
        tokio::time::timeout(Duration::from_secs(3), async {
            let mut buf = [0u8; 1024];
            loop {
                match socket.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
            }
        })
        .await
        .expect("cancelled handshake leaked its TCP socket");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn extract_probed_cwd_supports_posix_and_windows_drive_outputs() {
        assert_eq!(
            SshService::extract_probed_cwd("NB_CWD /var/www/html\n", true),
            Some("/var/www/html".to_string())
        );
        assert_eq!(
            SshService::extract_probed_cwd("C:\\Users\\Administrator\r\n", false),
            Some("/C:/Users/Administrator".to_string())
        );
        assert_eq!(
            SshService::extract_probed_cwd(
                "\r\nPath\r\n----\r\nD:\\Projects\\Nebula\r\n\r\n",
                false
            ),
            Some("/D:/Projects/Nebula".to_string())
        );
    }
}

/// 会话类型与无 PTY 内部通道的回归测试。
///
/// 用进程内的 russh mock 服务端(127.0.0.1 随机端口)记录每条连接上收到的
/// `pty_request` / `shell_request` / `channel_open_session`,并能主动踢断连接:
/// 这样"内部通道不开 PTY"和"断连监控能兜住服务端踢断"都能被真正观察到,
/// 不依赖宿主机 sshd。
#[cfg(test)]
mod session_kind_tests {
    use super::*;
    use russh::server::{Auth, Msg as ServerMsg, Session as ServerSession};
    use russh::{Channel as ServerChannel, ChannelId, CryptoVec, Pty};
    use std::sync::Mutex as StdMutex;
    use tauri::Listener;

    #[derive(Default)]
    struct Observed {
        pty: usize,
        shell: usize,
        channels: usize,
        execs: Vec<String>,
        /// 进入回显模式(exec `cat ...`)的通道:数据原样写回,模拟常驻 ping 通道。
        echo_channels: Vec<ChannelId>,
        /// 当前仍占着配额的 session 通道数:只有收到 CHANNEL_CLOSE 才减。
        /// 客户端把通道裸 drop(不发 CHANNEL_CLOSE)时这个数不会回落 ——
        /// 正是线上 `MaxSessions` 被泄漏打满的机制。
        active: usize,
        /// `channel_open_session` 请求总数(含被拒的):用来断言「不重试死循环」。
        opens: usize,
    }

    /// mock sshd 的策略开关。默认值等价于「宽松的真 sshd」:不限通道数、
    /// 回显通道真回显、命令立即返回。
    #[derive(Clone, Default)]
    struct MockOpts {
        /// 单连接同时存活的 session 通道上限(0 = 不限),语义对齐 sshd 的 MaxSessions:
        /// 打满后新的 `channel_open_session` 回 SSH_OPEN_ADMINISTRATIVELY_PROHIBITED。
        max_sessions: usize,
        /// 永远拒绝打开通道(模拟 ForceCommand / PermitOpen / 堡垒机规则)。
        reject_all: bool,
        /// 回显通道是否真的回显;关掉即可制造「探活超时」。
        echo: bool,
        /// 命中该前缀的命令永不回应(制造 exec 超时)。
        hang_prefix: Option<&'static str>,
        /// 命中该前缀的命令连 `CHANNEL_SUCCESS` 都不回(制造「exec 确认阶段挂起」
        /// 的超时:通道已开,客户端的 exec 请求永远等不到确认)。
        stall_exec_prefix: Option<&'static str>,
        /// 收到客户端 `CHANNEL_CLOSE` 后延迟多久才归还配额并回发 `CHANNEL_CLOSE`。
        /// 真实 OpenSSH sshd 要等 session 进程退出、`SIGCHLD` 收割之后才
        /// `session_close`(回发 CLOSE + 释放 MaxSessions 名额),这段窗口里新
        /// 通道仍会被拒。
        close_delay: Option<std::time::Duration>,
    }

    struct MockSshd {
        observed: Arc<StdMutex<Observed>>,
        kick: Arc<StdMutex<Option<russh::server::Handle>>>,
        opts: MockOpts,
        /// 本连接上已授予的通道:只有它们占用配额。
        granted: std::collections::HashSet<ChannelId>,
    }

    #[async_trait::async_trait]
    impl russh::server::Handler for MockSshd {
        type Error = russh::Error;

        async fn auth_password(
            &mut self,
            _user: &str,
            _password: &str,
        ) -> Result<Auth, Self::Error> {
            Ok(Auth::Accept)
        }

        async fn channel_open_session(
            &mut self,
            channel: ServerChannel<ServerMsg>,
            session: &mut ServerSession,
        ) -> Result<bool, Self::Error> {
            // 记下服务端句柄,供"服务端主动踢断"用
            *self.kick.lock().unwrap() = Some(session.handle());
            let mut observed = self.observed.lock().unwrap();
            observed.opens += 1;
            // 配额打满 → Ok(false),russh 会回 SSH_OPEN_ADMINISTRATIVELY_PROHIBITED
            // (原因码 1),与真实 sshd 的 `error: no more sessions` 完全一致。
            if self.opts.reject_all
                || (self.opts.max_sessions > 0 && observed.active >= self.opts.max_sessions)
            {
                return Ok(false);
            }
            observed.active += 1;
            observed.channels += 1;
            drop(observed);
            self.granted.insert(channel.id());
            Ok(true)
        }

        async fn channel_close(
            &mut self,
            channel: ChannelId,
            session: &mut ServerSession,
        ) -> Result<(), Self::Error> {
            // 只有真正收到 CHANNEL_CLOSE 才归还名额:客户端裸 drop 通道时这里
            // 不会被调用,名额就一直被占着。
            if !self.granted.remove(&channel) {
                return Ok(());
            }
            let observed = self.observed.clone();
            let handle = session.handle();
            match self.opts.close_delay {
                // 真实 sshd 的窗口期:session 进程还没退出,新通道照样被拒。
                // 用延迟任务模拟 —— 读循环照常处理后续 CHANNEL_OPEN(会撞上
                // 尚未释放的配额),配额与回发的 CLOSE 一起延后到进程退出的那一刻。
                Some(delay) => {
                    tokio::spawn(async move {
                        tokio::time::sleep(delay).await;
                        // 锁只在同步块内持有:guard 不能跨 await(不是 Send)。
                        {
                            let mut obs = observed.lock().unwrap();
                            obs.active = obs.active.saturating_sub(1);
                        }
                        let _ = handle.close(channel).await;
                    });
                }
                None => {
                    {
                        let mut observed = observed.lock().unwrap();
                        observed.active = observed.active.saturating_sub(1);
                    }
                    // 与真实 sshd 一致:收到 CLOSE 就回发 CLOSE(客户端 `wait()`
                    // 收到它才会把通道从本地表移除,并认为名额已归还)。
                    let _ = session.close(channel);
                }
            }
            Ok(())
        }

        async fn pty_request(
            &mut self,
            channel: ChannelId,
            _term: &str,
            _col_width: u32,
            _row_height: u32,
            _pix_width: u32,
            _pix_height: u32,
            _modes: &[(Pty, u32)],
            session: &mut ServerSession,
        ) -> Result<(), Self::Error> {
            self.observed.lock().unwrap().pty += 1;
            session.channel_success(channel);
            Ok(())
        }

        async fn shell_request(
            &mut self,
            channel: ChannelId,
            session: &mut ServerSession,
        ) -> Result<(), Self::Error> {
            self.observed.lock().unwrap().shell += 1;
            session.channel_success(channel);
            Ok(())
        }

        async fn exec_request(
            &mut self,
            channel: ChannelId,
            data: &[u8],
            session: &mut ServerSession,
        ) -> Result<(), Self::Error> {
            let command = String::from_utf8_lossy(data).to_string();
            self.observed.lock().unwrap().execs.push(command.clone());
            // 停在 exec 确认阶段(不回 CHANNEL_SUCCESS):通道已开,客户端会卡在
            // `channel.exec(true, ..)` 里 —— 模拟 sshd / 中转层挂起。
            if self
                .opts
                .stall_exec_prefix
                .is_some_and(|p| !p.is_empty() && command.starts_with(p))
            {
                return Ok(());
            }
            session.channel_success(channel);
            // 永不回应的命令(制造 exec 超时):通道既不回数据也不关。
            if self
                .opts
                .hang_prefix
                .is_some_and(|p| !p.is_empty() && command.starts_with(p))
            {
                return Ok(());
            }
            // 常驻回显通道(延迟探测的 `cat`):不退出、不回显固定串,等客户端
            // 写什么就回什么;通道随会话一起结束。
            if command == PING_ECHO_CMD {
                self.observed.lock().unwrap().echo_channels.push(channel);
                return Ok(());
            }
            session.data(channel, CryptoVec::from(format!("ok:{}\n", command)));
            session.exit_status_request(channel, 7);
            session.eof(channel);
            session.close(channel);
            Ok(())
        }

        async fn data(
            &mut self,
            channel: ChannelId,
            data: &[u8],
            session: &mut ServerSession,
        ) -> Result<(), Self::Error> {
            let echo = self.opts.echo
                && self
                    .observed
                    .lock()
                    .unwrap()
                    .echo_channels
                    .contains(&channel);
            if echo {
                session.data(channel, CryptoVec::from_slice(data));
            }
            Ok(())
        }
    }

    struct MockHandle {
        observed: Arc<StdMutex<Observed>>,
        kick: Arc<StdMutex<Option<russh::server::Handle>>>,
    }

    impl MockHandle {
        fn pty(&self) -> usize {
            self.observed.lock().unwrap().pty
        }
        fn shell(&self) -> usize {
            self.observed.lock().unwrap().shell
        }
        fn channels(&self) -> usize {
            self.observed.lock().unwrap().channels
        }
        fn execs(&self) -> Vec<String> {
            self.observed.lock().unwrap().execs.clone()
        }
        /// 当前仍占着配额的通道数(未收到 CHANNEL_CLOSE 就不会回落)。
        fn active(&self) -> usize {
            self.observed.lock().unwrap().active
        }
        /// `channel_open_session` 请求总数(含被拒的)。
        fn opens(&self) -> usize {
            self.observed.lock().unwrap().opens
        }
        /// 服务端主动断开(模拟远端 sshd 关会话 / 网络中断)。
        async fn kick(&self) {
            let handle = self.kick.lock().unwrap().clone();
            if let Some(handle) = handle {
                handle
                    .disconnect(
                        russh::Disconnect::ByApplication,
                        "kicked".into(),
                        "en".into(),
                    )
                    .await
                    .unwrap();
            }
        }
    }

    async fn start_mock_sshd() -> (u16, MockHandle) {
        start_mock_sshd_opts(MockOpts {
            echo: true,
            ..Default::default()
        })
        .await
    }

    async fn start_mock_sshd_opts(opts: MockOpts) -> (u16, MockHandle) {
        let config = Arc::new(russh::server::Config {
            keys: vec![russh::keys::key::KeyPair::generate_ed25519()],
            auth_rejection_time: std::time::Duration::from_millis(0),
            auth_rejection_time_initial: Some(std::time::Duration::from_millis(0)),
            ..Default::default()
        });
        let observed: Arc<StdMutex<Observed>> = Default::default();
        let kick: Arc<StdMutex<Option<russh::server::Handle>>> = Default::default();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (obs, slot) = (observed.clone(), kick.clone());
        tokio::spawn(async move {
            loop {
                let Ok((socket, _)) = listener.accept().await else {
                    break;
                };
                let handler = MockSshd {
                    observed: obs.clone(),
                    kick: slot.clone(),
                    opts: opts.clone(),
                    granted: Default::default(),
                };
                tokio::spawn(russh::server::run_stream(config.clone(), socket, handler));
            }
        });
        (port, MockHandle { observed, kick })
    }

    fn mock_app() -> tauri::AppHandle<tauri::test::MockRuntime> {
        tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap()
            .handle()
            .clone()
    }

    fn host_json(port: u16, id: &str) -> Value {
        json!({
            "id": id,
            "name": id,
            "host": "127.0.0.1",
            "port": port,
            "username": "test",
            // 测试夹具里的口令一律占位,不落真实凭据
            "password": "***",
            "authType": "password"
        })
    }

    fn service() -> (Arc<SshService>, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("nb-kind-{}", uuid::Uuid::new_v4()));
        let store = Arc::new(crate::config::Store::load_plain(dir.clone()));
        (Arc::new(SshService::new(store, Default::default())), dir)
    }

    #[test]
    fn session_kind_covers_every_id_shape() {
        assert_eq!(
            SessionKind::from_session_id("ailink-1a2b"),
            SessionKind::AiLink
        );
        assert_eq!(SessionKind::from_session_id("batch-7"), SessionKind::Batch);
        assert_eq!(
            SessionKind::from_session_id("term-1"),
            SessionKind::Terminal
        );
        assert_eq!(SessionKind::from_session_id(""), SessionKind::Terminal);
        // 前缀必须从头开始,不能是子串命中
        assert_eq!(
            SessionKind::from_session_id("panel-ailink-1"),
            SessionKind::Terminal
        );
        assert!(SessionKind::AiLink.is_internal());
        assert!(SessionKind::Batch.is_internal());
        assert!(!SessionKind::Terminal.is_internal());
    }

    #[test]
    fn session_kind_declaration_must_match_the_id_prefix() {
        assert_eq!(
            SessionKind::resolve("ailink-1", None).unwrap(),
            SessionKind::AiLink
        );
        assert_eq!(
            SessionKind::resolve("ailink-1", Some("ailink")).unwrap(),
            SessionKind::AiLink
        );
        assert_eq!(
            SessionKind::resolve("term-1", None).unwrap(),
            SessionKind::Terminal
        );
        assert_eq!(
            SessionKind::resolve("term-1", Some("terminal")).unwrap(),
            SessionKind::Terminal
        );
        // 声明与前缀不一致 / 未知类型:拒绝,避免"按终端建连、按内部通道登记"
        assert!(SessionKind::resolve("ailink-1", Some("terminal")).is_err());
        assert!(SessionKind::resolve("term-1", Some("batch")).is_err());
        assert!(SessionKind::resolve("term-1", Some("sftp")).is_err());
    }

    #[tokio::test]
    async fn internal_sessions_open_no_pty_but_exec_normally() {
        for sid in ["ailink-a1", "batch-b1"] {
            let (port, mock) = start_mock_sshd().await;
            let (ssh, dir) = service();
            let app = mock_app();
            tokio::time::timeout(
                std::time::Duration::from_secs(10),
                ssh.connect(app.clone(), host_json(port, "h1"), sid.into()),
            )
            .await
            .expect("建连超时")
            .expect("建连失败");
            assert_eq!(mock.pty(), 0, "{} 不应申请 PTY", sid);
            assert_eq!(mock.shell(), 0, "{} 不应申请 shell", sid);
            // AiLink 建连会立刻起一条延迟探活的常驻回显通道(exec `cat`),
            // Batch 是一次性通道、没有周期探测,所以只有 Batch 建连后仍是零通道。
            if sid.starts_with("batch-") {
                assert_eq!(mock.channels(), 0, "{} 建连不应开任何通道", sid);
            }
            // exec / exec_limited 照常工作
            let (code, out) = ssh.exec(sid, "id -u").await.unwrap();
            assert_eq!((code, out.as_str()), (7, "ok:id -u\n"));
            let (code, out, truncated, origin) =
                ssh.exec_limited(sid, "ls -l /tmp", 4).await.unwrap();
            assert_eq!(code, 7);
            assert_eq!(out, "ok:l");
            assert!(truncated);
            assert_eq!(origin, "ok:ls -l /tmp\n".len());
            // 终端输入/尺寸落到内部通道:安全返回,不 panic
            assert!(ssh.write(sid, "x").await.is_err());
            assert!(ssh.resize(sid, 120, 40).await.is_ok());
            // exec_open:流式通道(ai:tool-exec / 回滚预览走的路径)照常可用
            let mut ch = ssh.exec_open(sid, "whoami", Some(b"stdin")).await.unwrap();
            let (mut text, mut code) = (String::new(), None);
            while let Some(ev) = ch.next().await {
                match ev {
                    ExecEvent::Data(d) => text.push_str(&String::from_utf8_lossy(&d)),
                    ExecEvent::Exit(c) => code = Some(c),
                    _ => {}
                }
            }
            assert_eq!(code, Some(7));
            assert_eq!(text, "ok:whoami\n");
            // 全程仍未申请过 PTY/shell;exec 确实到达服务端
            // (AiLink 的延迟探活会额外发一条 exec `cat` 开回显通道,这里只核对业务 exec)
            assert_eq!((mock.pty(), mock.shell()), (0, 0));
            let business_execs: Vec<String> = mock
                .execs()
                .into_iter()
                .filter(|c| c != PING_ECHO_CMD)
                .collect();
            assert_eq!(
                business_execs,
                vec![
                    "id -u".to_string(),
                    "ls -l /tmp".to_string(),
                    "whoami".to_string()
                ]
            );
            ssh.disconnect(sid).await;
            assert!(ssh.sessions.lock().await.is_empty());
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    #[tokio::test]
    async fn find_by_host_only_matches_terminal_sessions() {
        let (port, _mock) = start_mock_sshd().await;
        let (ssh, dir) = service();
        let app = mock_app();
        for sid in ["ailink-1", "batch-1"] {
            tokio::time::timeout(
                std::time::Duration::from_secs(10),
                ssh.connect(app.clone(), host_json(port, "h1"), sid.into()),
            )
            .await
            .expect("建连超时")
            .expect("建连失败");
        }
        assert_eq!(
            ssh.find_by_host("h1").await,
            None,
            "只有 AI 链接/批量通道时,主机必须视为未连接(端口转发不能串台)"
        );
        tokio::time::timeout(
            std::time::Duration::from_secs(10),
            ssh.connect(app.clone(), host_json(port, "h1"), "term-1".into()),
        )
        .await
        .expect("建连超时")
        .expect("建连失败");
        assert_eq!(ssh.find_by_host("h1").await.as_deref(), Some("term-1"));
        // 「还在表里但已断」的终端会话也必须视为未连接:数据泵收尾到记录回收之间、
        // 或被新代际顶替的旧会话都会短暂处于这个状态。直接把 alive 置 false,
        // 记录留在表里,若 find_by_host 漏掉 is_alive 判定这里就会串台。
        {
            let sessions = ssh.sessions.lock().await;
            let term = sessions.get("term-1").expect("终端会话应仍在表里");
            term.alive.store(false, Ordering::Relaxed);
        }
        assert!(
            ssh.sessions.lock().await.contains_key("term-1"),
            "本用例要验证的是 alive=false 而记录仍在表中的分支"
        );
        assert_eq!(
            ssh.find_by_host("h1").await,
            None,
            "终端会话 alive=false 时不能算作该主机已连接"
        );
        // 恢复存活标记:过滤条件只该看 alive,不看别的副作用
        {
            let sessions = ssh.sessions.lock().await;
            sessions
                .get("term-1")
                .expect("终端会话应仍在表里")
                .alive
                .store(true, Ordering::Relaxed);
        }
        assert_eq!(ssh.find_by_host("h1").await.as_deref(), Some("term-1"));
        // 终端断开后,残留的内部通道不能把它"顶"成已连接
        ssh.disconnect("term-1").await;
        assert_eq!(ssh.find_by_host("h1").await, None);
        assert_eq!(ssh.find_by_host("h2").await, None);
        ssh.disconnect("ailink-1").await;
        ssh.disconnect("batch-1").await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn server_side_kick_reclaims_internal_session_and_reports_disconnect() {
        let (port, mock) = start_mock_sshd().await;
        let (ssh, dir) = service();
        let app = mock_app();
        let events: Arc<StdMutex<Vec<Value>>> = Default::default();
        let sink = events.clone();
        app.listen("ssh__status", move |ev| {
            if let Ok(payload) = serde_json::from_str::<Value>(ev.payload()) {
                sink.lock().unwrap().push(payload);
            }
        });
        let sid = "ailink-kick";
        tokio::time::timeout(
            std::time::Duration::from_secs(10),
            ssh.connect(app.clone(), host_json(port, "h1"), sid.into()),
        )
        .await
        .expect("建连超时")
        .expect("建连失败");
        assert!(
            events
                .lock()
                .unwrap()
                .iter()
                .any(|e| e["sessionId"] == sid && e["state"] == "connected"),
            "内部通道建连也要推送 ssh:status connected"
        );
        // 跑一条 exec:内部通道没有 shell 通道,通道句柄在 exec 时才落到 mock
        assert_eq!(ssh.exec(sid, "echo hi").await.unwrap().0, 7);
        mock.kick().await;
        // 没有 channel.wait() 收尾的会话,靠 transport 关闭监控回收(500ms 轮询)
        tokio::time::timeout(std::time::Duration::from_secs(6), async {
            while ssh.sessions.lock().await.contains_key(sid) {
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            }
        })
        .await
        .expect("服务端踢断后内部通道会话应被回收");
        let disconnected = tokio::time::timeout(std::time::Duration::from_secs(3), async {
            loop {
                if let Some(ev) = events
                    .lock()
                    .unwrap()
                    .iter()
                    .find(|e| e["sessionId"] == sid && e["state"] == "disconnected")
                    .cloned()
                {
                    break ev;
                }
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("断连必须推送 ssh:status disconnected");
        assert_eq!(disconnected["reason"], "network");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn explicit_disconnect_does_not_report_a_network_error() {
        let (port, _mock) = start_mock_sshd().await;
        let (ssh, dir) = service();
        let app = mock_app();
        let events: Arc<StdMutex<Vec<Value>>> = Default::default();
        let sink = events.clone();
        app.listen("ssh__status", move |ev| {
            if let Ok(payload) = serde_json::from_str::<Value>(ev.payload()) {
                sink.lock().unwrap().push(payload);
            }
        });
        let sid = "batch-manual";
        tokio::time::timeout(
            std::time::Duration::from_secs(10),
            ssh.connect(app.clone(), host_json(port, "h1"), sid.into()),
        )
        .await
        .expect("建连超时")
        .expect("建连失败");
        assert_eq!(ssh.exec(sid, "echo hi").await.unwrap().0, 7);
        ssh.disconnect(sid).await;
        // 主动断开的收尾由 disconnect 自己负责;监控任务不能跟着再报一次网络中断
        tokio::time::sleep(std::time::Duration::from_millis(1200)).await;
        assert!(ssh.sessions.lock().await.is_empty());
        assert!(
            !events
                .lock()
                .unwrap()
                .iter()
                .any(|e| e["sessionId"] == sid && e["state"] == "disconnected"),
            "主动断开不应推送网络中断的 disconnected 状态"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    // ---------- AiLink 轻量延迟探活(ssh:latency 推送 / ssh:probeLatency 按需 IPC) ----------

    /// 收集 ssh:latency 事件的测试监听器。
    fn latency_sink(app: &tauri::AppHandle<tauri::test::MockRuntime>) -> Arc<StdMutex<Vec<Value>>> {
        let events: Arc<StdMutex<Vec<Value>>> = Default::default();
        let sink = events.clone();
        app.listen("ssh__latency", move |ev| {
            if let Ok(payload) = serde_json::from_str::<Value>(ev.payload()) {
                sink.lock().unwrap().push(payload);
            }
        });
        events
    }

    /// 建连即测:第一条 ssh:latency 在秒级内到达(不用等 15s 周期),且全程只用
    /// exec echo 通道 —— AiLink 没有 shell,探测不许偷偷申请 PTY/shell。
    #[tokio::test]
    async fn ailink_connect_emits_first_latency_without_pty() {
        let (port, mock) = start_mock_sshd().await;
        let (ssh, dir) = service();
        let app = mock_app();
        let events = latency_sink(&app);
        let sid = "ailink-first";
        tokio::time::timeout(
            std::time::Duration::from_secs(10),
            ssh.connect(app.clone(), host_json(port, "h1"), sid.into()),
        )
        .await
        .expect("建连超时")
        .expect("建连失败");
        let first = tokio::time::timeout(std::time::Duration::from_secs(10), async {
            loop {
                if let Some(ev) = events
                    .lock()
                    .unwrap()
                    .iter()
                    .find(|e| e["sessionId"] == sid)
                    .cloned()
                {
                    break ev;
                }
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("建连成功应立即推送首次延迟");
        assert!(
            first["latencyMs"].is_u64(),
            "载荷必须是 {{sessionId, latencyMs:u64}},实际 {}",
            first
        );
        assert_eq!(
            (mock.pty(), mock.shell()),
            (0, 0),
            "延迟探测不许申请 PTY/shell"
        );
        assert_eq!(mock.channels(), 1, "整个探活只该开一条常驻回显通道");
        assert_eq!(
            mock.execs(),
            vec![PING_ECHO_CMD.to_string()],
            "探测只走 exec echo 通道"
        );
        ssh.disconnect(sid).await;
        assert!(ssh.sessions.lock().await.is_empty());
        assert!(
            ssh.latency_probes.lock().unwrap().is_empty(),
            "断开必须回收探活任务"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 周期推送 + 代际回收:多轮探测持续推 ssh:latency;这一代 alive 置 false
    /// (重连顶替 / 远端断连回收)后循环必须干净退出,退出后不得再推任何事件。
    #[tokio::test]
    async fn ailink_latency_loop_stops_after_generation_dies() {
        let (port, _mock) = start_mock_sshd().await;
        let (ssh, dir) = service();
        let app = mock_app();
        let events = latency_sink(&app);
        let sid = "ailink-loop";
        tokio::time::timeout(
            std::time::Duration::from_secs(10),
            ssh.connect(app.clone(), host_json(port, "h1"), sid.into()),
        )
        .await
        .expect("建连超时")
        .expect("建连失败");
        // 换掉自动任务,用 120ms 节奏在秒级内观察到多轮推送
        ssh.stop_latency_probe(sid);
        let session = ssh
            .sessions
            .lock()
            .await
            .get(sid)
            .cloned()
            .expect("会话应在表里");
        let handle = SshService::spawn_latency_loop(
            app.clone(),
            sid.to_string(),
            session.clone(),
            std::time::Duration::from_millis(120),
        );
        let count = |events: &Arc<StdMutex<Vec<Value>>>| {
            events
                .lock()
                .unwrap()
                .iter()
                .filter(|e| e["sessionId"] == sid)
                .count()
        };
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            while count(&events) < 4 {
                tokio::time::sleep(std::time::Duration::from_millis(30)).await;
            }
        })
        .await
        .expect("周期探活应持续推送 ssh:latency");
        // 这一代已死(与 connect 顶替旧会话、watch_internal_transport 回收同一标志)
        session.alive.store(false, Ordering::Relaxed);
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while !handle.inner().is_finished() {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("代际已死,探活循环必须干净退出(不泄漏后台任务)");
        let settled = count(&events);
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        assert_eq!(
            settled,
            count(&events),
            "退出后不得再向旧代际推送 ssh:latency"
        );
        // 恢复存活标记,走正常断开收尾
        session.alive.store(true, Ordering::Relaxed);
        ssh.disconnect(sid).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Batch 是一次性短命令通道:建连不启动周期探活,显式请求也必须被拒绝。
    #[tokio::test]
    async fn batch_sessions_never_start_a_periodic_latency_probe() {
        let (port, mock) = start_mock_sshd().await;
        let (ssh, dir) = service();
        let app = mock_app();
        let events = latency_sink(&app);
        let sid = "batch-nolat";
        tokio::time::timeout(
            std::time::Duration::from_secs(10),
            ssh.connect(app.clone(), host_json(port, "h1"), sid.into()),
        )
        .await
        .expect("建连超时")
        .expect("建连失败");
        assert!(
            ssh.latency_probes.lock().unwrap().is_empty(),
            "Batch 会话建连不应启动延迟探活"
        );
        let session = ssh.sessions.lock().await.get(sid).cloned().unwrap();
        ssh.start_ailink_latency_probe(&app, sid, &session);
        assert!(
            ssh.latency_probes.lock().unwrap().is_empty(),
            "显式请求也必须拒绝非 AiLink 会话"
        );
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        assert!(
            events.lock().unwrap().is_empty(),
            "Batch 会话不该出现 ssh:latency"
        );
        assert_eq!((mock.pty(), mock.shell(), mock.channels()), (0, 0, 0));
        ssh.disconnect(sid).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// ssh:probeLatency:不存在/已断开的会话必须回明确错误(不许伪造 0ms),
    /// 成功时推送一次 ssh:latency 并回传读数。
    #[tokio::test]
    async fn probe_latency_channel_errors_and_emits_on_success() {
        let (port, _mock) = start_mock_sshd().await;
        let (ssh, dir) = service();
        let app = mock_app();
        let err = ssh
            .probe_latency_and_emit(&app, "ailink-missing")
            .await
            .unwrap_err();
        assert!(
            err.contains("会话不存在或已断开"),
            "缺会话必须报错,实际: {}",
            err
        );
        let err = ssh.probe_latency_and_emit(&app, "").await.unwrap_err();
        assert!(err.contains("缺少会话 ID"), "空 sessionId 必须报错");

        let events = latency_sink(&app);
        let sid = "ailink-ipc";
        tokio::time::timeout(
            std::time::Duration::from_secs(10),
            ssh.connect(app.clone(), host_json(port, "h1"), sid.into()),
        )
        .await
        .expect("建连超时")
        .expect("建连失败");
        // 建连即测的首轮周期探活也会推事件,本地回环两轮读数还都是 0ms —— 先停掉
        // 周期任务并清空已有事件,否则按需探测漏推也会被首轮事件蒙混过关。
        ssh.stop_latency_probe(sid);
        tokio::time::sleep(std::time::Duration::from_millis(400)).await;
        events.lock().unwrap().clear();
        let ms = ssh
            .probe_latency_and_emit(&app, sid)
            .await
            .expect("按需探测应成功");
        assert!(ms < 5000, "读数应是毫秒量级的有效值,实际 {}", ms);
        let emitted = events.lock().unwrap().clone();
        assert_eq!(
            emitted.len(),
            1,
            "按需探测恰好推一条 ssh:latency,实际 {:?}",
            emitted
        );
        assert_eq!(emitted[0]["sessionId"], sid);
        assert_eq!(emitted[0]["latencyMs"], json!(ms));

        ssh.disconnect(sid).await;
        let err = ssh.probe_latency_and_emit(&app, sid).await.unwrap_err();
        assert!(
            err.contains("会话不存在或已断开"),
            "已断开的会话必须报错,实际: {}",
            err
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 代次隔离:旧代际迟到的收尾(`stop_latency_probe_for(old_epoch)`,也就是
    /// reclaim_session / PendingGuard 走的那条路)不得 abort 新代际的探活循环;
    /// 按本代回收才生效,表里也不留被顶替代际的句柄。
    #[tokio::test]
    async fn latency_probe_reclaim_is_scoped_to_the_dead_generation() {
        let (port, _mock) = start_mock_sshd().await;
        let (ssh, dir) = service();
        let app = mock_app();
        let sid = "ailink-gen";
        ssh.connect(app.clone(), host_json(port, "h1"), sid.into())
            .await
            .expect("建连失败");
        let old = ssh
            .sessions
            .lock()
            .await
            .get(sid)
            .cloned()
            .expect("会话应在表里");
        let old_epoch = {
            let probes = ssh.latency_probes.lock().unwrap();
            assert_eq!(probes.len(), 1, "同一 sessionId 只登记一台探活");
            probes.get(sid).expect("AiLink 建连即注册探活").0
        };
        assert_eq!(old_epoch, old.epoch);

        // 重连顶替(与自动重连同一条路径)
        ssh.connect(app.clone(), host_json(port, "h1"), sid.into())
            .await
            .expect("重连失败");
        let new = ssh
            .sessions
            .lock()
            .await
            .get(sid)
            .cloned()
            .expect("会话应在表里");
        assert!(!old.alive.load(Ordering::Relaxed), "被顶替的旧代际必须置死");
        let new_epoch = ssh
            .latency_probes
            .lock()
            .unwrap()
            .get(sid)
            .expect("新代际必须挂上探活")
            .0;
        assert_eq!(new_epoch, new.epoch);
        assert_ne!(new_epoch, old_epoch);
        assert_eq!(
            ssh.latency_probes.lock().unwrap().len(),
            1,
            "顶替不得留下旧代际的句柄"
        );

        // 旧代际迟到的回收:epoch 不匹配,新代际的循环必须原封不动
        ssh.stop_latency_probe_for(sid, old_epoch);
        assert_eq!(
            ssh.latency_probes.lock().unwrap().get(sid).map(|(e, _)| *e),
            Some(new_epoch),
            "旧代际的收尾不得误杀新代际探活"
        );
        // 按本代回收才真正摘掉
        ssh.stop_latency_probe_for(sid, new_epoch);
        assert!(
            ssh.latency_probes.lock().unwrap().get(sid).is_none(),
            "本代回收必须摘掉句柄"
        );
        ssh.disconnect(sid).await;
        assert!(ssh.latency_probes.lock().unwrap().is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 远端断连回收:watch_internal_transport 走 reclaim_session 时按代次摘掉
    /// 探活句柄,表里不留死会话的 JoinHandle,也不再向旧代际推事件。
    #[tokio::test]
    async fn remote_close_reclaims_the_latency_probe_handle() {
        let (port, mock) = start_mock_sshd().await;
        let (ssh, dir) = service();
        let app = mock_app();
        let events = latency_sink(&app);
        let sid = "ailink-kick";
        ssh.connect(app.clone(), host_json(port, "h1"), sid.into())
            .await
            .expect("建连失败");
        // 建连即测先落地一条,确认探活任务确实在跑
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            while events.lock().unwrap().is_empty() {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("建连即测应推送 ssh:latency");
        assert_eq!(ssh.latency_probes.lock().unwrap().len(), 1);
        mock.kick().await;
        // 没有 channel.wait() 收尾的会话,靠 transport 关闭监控回收(500ms 轮询)
        tokio::time::timeout(std::time::Duration::from_secs(6), async {
            while ssh.sessions.lock().await.contains_key(sid) {
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            }
        })
        .await
        .expect("服务端踢断后内部通道会话应被回收");
        assert!(
            ssh.latency_probes.lock().unwrap().is_empty(),
            "远端断连回收必须摘掉探活句柄(不泄漏后台任务)"
        );
        let settled = events.lock().unwrap().len();
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        assert_eq!(
            settled,
            events.lock().unwrap().len(),
            "回收后不得再向旧代际推送 ssh:latency"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    // ---------- MaxSessions(通道配额)回归 ----------
    //
    // 线上故障:长连接下 AiLink 的常驻探活通道 + 超时的业务 exec 通道被裸 drop
    // (russh 0.46 的 Channel 没有 Drop 实现,不会发 CHANNEL_CLOSE),远端 sshd
    // 认为这些 session 通道还活着,`MaxSessions`(默认 10)被占满后所有新通道都被
    // 拒成 AdministrativelyProhibited(服务端日志 `error: no more sessions`)。
    // 下面三个用例用内置 russh mock sshd 强制 MaxSessions,直接观察服务端侧的
    // 活跃通道数,而不是靠客户端自述。

    /// 等 mock sshd 的活跃通道数落到期望值:关闭是异步到达服务端的,不能立即断言。
    async fn wait_active(mock: &MockHandle, want: usize) {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            if mock.active() == want {
                return;
            }
            if std::time::Instant::now() > deadline {
                panic!(
                    "服务端活跃通道数未回落到 {}:当前 {}(通道泄漏)",
                    want,
                    mock.active()
                );
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    }

    /// 核心回归:探活超时 / exec 超时之后,服务端通道数必须回落,后续业务命令
    /// 持续成功。服务端强制 MaxSessions = 3,并让回显通道不回显(制造探活超时)、
    /// 让 `sleep-hang` 命令永不回应(制造 exec 超时)。
    ///
    /// 旧实现:探活超时把 `PingChannel` 置 None(裸 drop)、exec 超时由外层
    /// `tokio::time::timeout` 取消 —— 服务端各留一条永不关闭的通道,第 4 次探测
    /// 起就撞上 `AdministrativelyProhibited`,本用例的断言全部失败。
    #[tokio::test]
    async fn timed_out_probes_and_execs_release_their_server_channels() {
        let (port, mock) = start_mock_sshd_opts(MockOpts {
            max_sessions: 3,
            reject_all: false,
            echo: false,
            hang_prefix: Some("sleep-hang"),
            ..Default::default()
        })
        .await;
        let (ssh, dir) = service();
        let app = mock_app();
        // Batch 会话没有常驻探活循环:探测由用例显式驱动,时序确定。
        let sid = "batch-quota";
        ssh.connect(app.clone(), host_json(port, "h1"), sid.into())
            .await
            .expect("建连失败");
        let session = ssh.sessions.lock().await.get(sid).cloned().unwrap();
        assert_eq!(mock.active(), 0, "Batch 建连不应占通道");

        // 1) 多次探活超时(回显通道不回显 → round_trip 到 deadline 超时)
        for round in 0..4 {
            let err =
                SshService::probe_session_latency(&session, std::time::Duration::from_millis(300))
                    .await
                    .expect_err("回显通道不回显时探测必须超时");
            assert!(
                !err.contains("AdministrativelyProhibited"),
                "第 {} 轮探测不该撞上配额拒绝(说明上一轮通道没释放): {}",
                round,
                err
            );
            // 超时后通道必须被显式关闭:服务端活跃通道数回落。
            wait_active(&mock, 0).await;
        }

        // 2) 多次 exec 超时(命令永不回应)
        for round in 0..4 {
            let err = ssh
                .exec_timeout(sid, "sleep-hang", std::time::Duration::from_millis(200))
                .await
                .expect_err("永不回应的命令必须超时");
            assert_eq!(err, crate::ssh::EXEC_TIMEOUT_MSG, "第 {} 轮超时文案", round);
            wait_active(&mock, 0).await;
        }

        // 3) 配额(3)远小于上面制造的失败次数:后续业务命令必须持续成功
        for round in 0..6 {
            let (code, out) = ssh.exec(sid, "id -u").await.unwrap_or_else(|e| {
                panic!("第 {} 条业务命令失败(通道配额已被泄漏打满): {}", round, e)
            });
            assert_eq!((code, out.as_str()), (7, "ok:id -u\n"));
            wait_active(&mock, 0).await;
        }
        assert_eq!(mock.active(), 0, "全部命令结束后不该有残留通道");
        ssh.disconnect(sid).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 让路与粘性降级:服务端 MaxSessions = 1,常驻探活先占住唯一名额,业务 exec
    /// 被拒 → 释放探活通道 + 置 `ping_disabled` → 业务重试一次成功 → 探活循环
    /// 不再重开通道。
    #[tokio::test]
    async fn ailink_business_exec_yields_the_ping_channel_and_stays_degraded() {
        let (port, mock) = start_mock_sshd_opts(MockOpts {
            max_sessions: 1,
            reject_all: false,
            echo: true,
            hang_prefix: None,
            ..Default::default()
        })
        .await;
        let (ssh, dir) = service();
        let app = mock_app();
        let sid = "ailink-quota";
        ssh.connect(app.clone(), host_json(port, "h1"), sid.into())
            .await
            .expect("建连失败");
        // 建连即测:常驻回显通道占掉唯一的名额。
        wait_active(&mock, 1).await;
        let session = ssh.sessions.lock().await.get(sid).cloned().unwrap();
        assert!(
            !session.ping_disabled.load(Ordering::SeqCst),
            "初始不应降级"
        );

        // 换成 120ms 节奏的探活循环:降级后若还去重开通道,下面的 opens 计数会变。
        ssh.stop_latency_probe(sid);
        let loop_handle = SshService::spawn_latency_loop(
            app.clone(),
            sid.to_string(),
            session.clone(),
            std::time::Duration::from_millis(120),
        );

        // 业务命令:第一次被拒(唯一名额被探活占着)→ 让路 → 重试成功。
        let (code, out) = ssh
            .exec(sid, "id -u")
            .await
            .expect("让路后业务命令必须成功");
        assert_eq!((code, out.as_str()), (7, "ok:id -u\n"));
        assert!(
            session.ping_disabled.load(Ordering::SeqCst),
            "撞上通道配额拒绝后必须会话级降级(探活让路)"
        );
        assert!(
            session.ping.lock().await.is_none(),
            "让路必须把常驻回显通道摘下来并显式关闭"
        );
        wait_active(&mock, 0).await;

        // 探活循环必须自己退出,且不再开新通道。
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while !loop_handle.inner().is_finished() {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("降级后探活循环必须退出");
        let opens = mock.opens();
        tokio::time::sleep(std::time::Duration::from_millis(600)).await;
        assert_eq!(opens, mock.opens(), "降级后探活不得再重开通道抢占配额");
        assert_eq!(mock.active(), 0, "探活让路后不该残留通道");

        // 降级是粘性的:按需探测也直接拒绝,不再尝试开通道。
        let err = ssh.probe_latency_and_emit(&app, sid).await.unwrap_err();
        assert!(
            err.contains("已停止延迟探活"),
            "降级后按需探测应直接拒绝,实际: {}",
            err
        );
        assert_eq!(opens, mock.opens(), "按需探测在降级后不得再开通道");

        ssh.disconnect(sid).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 真策略拒绝(不是配额问题)的诊断回归:服务端始终拒绝 `channel_open_session`
    /// → 业务命令只重试一次、不死循环,返回含中文根因与排查建议的错误文本,
    /// 且明确带 `AdministrativelyProhibited` 便于检索。
    #[tokio::test]
    async fn administrative_channel_rejection_reports_actionable_diagnosis() {
        let (port, mock) = start_mock_sshd_opts(MockOpts {
            max_sessions: 0,
            reject_all: true,
            echo: true,
            hang_prefix: None,
            ..Default::default()
        })
        .await;
        let (ssh, dir) = service();
        let app = mock_app();
        let sid = "batch-reject";
        ssh.connect(app.clone(), host_json(port, "h1"), sid.into())
            .await
            .expect("建连失败");

        let err = ssh.exec(sid, "id -u").await.expect_err("通道被拒必须报错");
        assert!(
            err.contains("AdministrativelyProhibited"),
            "错误文本必须带上原因码便于检索,实际: {}",
            err
        );
        assert!(
            err.contains("MaxSessions"),
            "必须点出 MaxSessions 上限: {}",
            err
        );
        assert!(err.contains("sshd"), "必须点出是远端 sshd 拒绝: {}", err);
        assert!(
            err.contains("断开") && err.contains("排查"),
            "必须给出可执行的排查建议,实际: {}",
            err
        );
        assert!(
            !err.contains("权限"),
            "不能被误读成「没有权限执行命令」,实际: {}",
            err
        );
        // 只重试一次(首次 + 让路后重试),绝不进入重试循环。
        assert_eq!(
            mock.opens(),
            2,
            "业务命令只允许在让路后重试一次,实际开了 {} 次",
            mock.opens()
        );

        // AiLink 的常驻探活遇到同样的拒绝:置降级、不重试,循环退出。
        let sid = "ailink-reject";
        ssh.connect(app.clone(), host_json(port, "h1"), sid.into())
            .await
            .expect("建连失败");
        let session = ssh.sessions.lock().await.get(sid).cloned().unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while !session.ping_disabled.load(Ordering::SeqCst) {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("探活通道被拒后必须立即降级");
        let opens = mock.opens();
        tokio::time::sleep(std::time::Duration::from_millis(400)).await;
        assert_eq!(opens, mock.opens(), "探活被拒后不得重试");
        assert_eq!(mock.active(), 0, "被拒的通道不该占用配额");

        ssh.disconnect("batch-reject").await;
        ssh.disconnect(sid).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// `exec` 确认阶段挂起(通道已开、服务端既不回 `CHANNEL_SUCCESS` 也不回数据)
    /// 时,deadline 必须生效:超时显式关通道、服务端活跃通道数回落,后续业务命令
    /// 还能在 MaxSessions = 1 下成功。
    ///
    /// `russh 0.46` 客户端不在 `channel.exec()` 里等确认(只看读循环),所以这里
    /// 断言的正是「确认阶段挂起后超时收口 + 通道显式关闭」这条端到端行为:旧实现
    /// 若在读循环超时时不关通道,服务端名额会一直被占着,后面的业务命令直接撞
    /// `AdministrativelyProhibited`。
    #[tokio::test]
    async fn stalled_exec_confirmation_times_out_and_releases_the_channel() {
        let (port, mock) = start_mock_sshd_opts(MockOpts {
            max_sessions: 1,
            stall_exec_prefix: Some("exec-stall"),
            ..Default::default()
        })
        .await;
        let (ssh, dir) = service();
        let app = mock_app();
        let sid = "batch-exec-stall";
        ssh.connect(app.clone(), host_json(port, "h1"), sid.into())
            .await
            .expect("建连失败");

        let started = std::time::Instant::now();
        let err = ssh
            .exec_timeout(sid, "exec-stall", std::time::Duration::from_millis(400))
            .await
            .expect_err("exec 确认阶段挂起必须超时");
        assert_eq!(err, crate::ssh::EXEC_TIMEOUT_MSG);
        assert!(
            started.elapsed() < std::time::Duration::from_secs(3),
            "超时必须收口在 deadline 上,实际耗时 {:?}",
            started.elapsed()
        );
        // 通道已开成功但确认没回来:超时后必须显式关闭,服务端名额回落。
        wait_active(&mock, 0).await;
        // MaxSessions = 1:上一条通道只要没真关掉,这条业务命令立刻撞墙。
        let (code, out) = ssh
            .exec(sid, "id -u")
            .await
            .expect("超时通道释放后业务命令必须成功");
        assert_eq!((code, out.as_str()), (7, "ok:id -u\n"));
        wait_active(&mock, 0).await;
        assert_eq!(mock.active(), 0, "全部命令结束后不该有残留通道");
        ssh.disconnect(sid).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 真实 sshd 收到 `CHANNEL_CLOSE` 后还要关掉 session 进程,之后才归还
    /// `MaxSessions` 名额并回发 `CHANNEL_CLOSE`。让路必须等到那一步,否则唯一
    /// 一次业务重试会抢在名额归还之前再次被拒。`exec` 与 `exec_open` 两条业务
    /// 路径都要覆盖。
    ///
    /// 判别力:mock 收到 CLOSE 后延迟 60ms 才释放配额并回 CLOSE —— 客户端若不
    /// drain 到对端 CLOSE 就重试,重试必然再撞 `AdministrativelyProhibited`。
    #[tokio::test]
    async fn yielding_waits_for_the_server_close_before_retrying() {
        for use_exec_open in [false, true] {
            let (port, mock) = start_mock_sshd_opts(MockOpts {
                max_sessions: 1,
                echo: true,
                close_delay: Some(std::time::Duration::from_millis(60)),
                ..Default::default()
            })
            .await;
            let (ssh, dir) = service();
            let app = mock_app();
            let sid = "ailink-slow-release";
            ssh.connect(app.clone(), host_json(port, "h1"), sid.into())
                .await
                .expect("建连失败");
            // 建连即测的常驻回显通道先占掉唯一名额。
            wait_active(&mock, 1).await;

            if use_exec_open {
                let mut ch = ssh
                    .exec_open(sid, "id -u", None)
                    .await
                    .expect("让路后 exec_open 必须成功");
                let mut out = String::new();
                let mut code = None;
                while let Some(ev) = ch.next().await {
                    match ev {
                        ExecEvent::Data(d) => out.push_str(&String::from_utf8_lossy(&d)),
                        ExecEvent::Exit(c) => code = Some(c),
                        ExecEvent::Signal(_) => {}
                    }
                }
                ch.close().await;
                assert_eq!(code, Some(7), "exec_open 应读到退出码");
                assert_eq!(out, "ok:id -u\n");
            } else {
                let (code, out) = ssh
                    .exec(sid, "id -u")
                    .await
                    .expect("让路后业务 exec 必须成功");
                assert_eq!((code, out.as_str()), (7, "ok:id -u\n"));
            }

            let session = ssh.sessions.lock().await.get(sid).cloned().unwrap();
            assert!(
                session.ping_disabled.load(Ordering::SeqCst),
                "撞上配额拒绝后必须会话级降级(用例:exec_open={})",
                use_exec_open
            );
            assert!(
                session.ping.lock().await.is_none(),
                "让路必须把常驻回显通道摘下来并显式关闭"
            );
            ssh.disconnect(sid).await;
            let _ = std::fs::remove_dir_all(dir);
        }
    }
}
