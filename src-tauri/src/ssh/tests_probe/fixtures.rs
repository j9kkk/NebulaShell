// session_kind_tests 共用夹具:进程内 russh mock sshd(MaxSessions/回显/挂起/踢断)与测试 App/Store 构造。
use super::super::*;
use russh::server::{Auth, Msg as ServerMsg, Session as ServerSession};
use russh::{Channel as ServerChannel, ChannelId, CryptoVec, Pty};
use serde_json::{json, Value};
use std::sync::Arc;
use std::sync::Mutex as StdMutex;

#[derive(Default)]
pub(crate) struct Observed {
    pub(crate) pty: usize,
    pub(crate) shell: usize,
    pub(crate) channels: usize,
    pub(crate) execs: Vec<String>,
    /// 进入回显模式(exec `cat ...`)的通道:数据原样写回,模拟常驻 ping 通道。
    pub(crate) echo_channels: Vec<ChannelId>,
    /// 当前仍占着配额的 session 通道数:CHANNEL_CLOSE 或所属连接结束时归还。
    /// 客户端把通道裸 drop(不发 CHANNEL_CLOSE)时这个数不会回落 ——
    /// 正是线上 `MaxSessions` 被泄漏打满的机制。
    pub(crate) active: usize,
    /// `channel_open_session` 请求总数(含被拒的):用来断言「不重试死循环」。
    pub(crate) opens: usize,
    /// 服务端当前持有的 TCP 连接数(accept 起、run_stream 结束止):真实连接计数,
    /// 不依赖客户端内存里的 map。TIME_WAIT 不计入(那是已关闭的 socket 残留)。
    pub(crate) clients: usize,
    /// `clients` 的历史峰值。
    pub(crate) peak_clients: usize,
    /// 通过密码认证的次数:建连越过握手/认证的确定性观测点。
    pub(crate) auths: usize,
}

/// mock sshd 的策略开关。默认值等价于「宽松的真 sshd」:不限通道数、
/// 回显通道真回显、命令立即返回。
#[derive(Clone, Default)]
pub(crate) struct MockOpts {
    /// 单连接同时存活的 session 通道上限(0 = 不限),语义对齐 sshd 的 MaxSessions:
    /// 打满后新的 `channel_open_session` 回 SSH_OPEN_ADMINISTRATIVELY_PROHIBITED。
    pub(crate) max_sessions: usize,
    /// 永远拒绝打开通道(模拟 ForceCommand / PermitOpen / 堡垒机规则)。
    pub(crate) reject_all: bool,
    /// 回显通道是否真的回显;关掉即可制造「探活超时」。
    pub(crate) echo: bool,
    /// 命中该前缀的命令永不回应(制造 exec 超时)。
    pub(crate) hang_prefix: Option<&'static str>,
    /// 命中该前缀的命令连 `CHANNEL_SUCCESS` 都不回(制造「exec 确认阶段挂起」
    /// 的超时:通道已开,客户端的 exec 请求永远等不到确认)。
    pub(crate) stall_exec_prefix: Option<&'static str>,
    /// 收到客户端 `CHANNEL_CLOSE` 后延迟多久才归还配额并回发 `CHANNEL_CLOSE`。
    /// 真实 OpenSSH sshd 要等 session 进程退出、`SIGCHLD` 收割之后才
    /// `session_close`(回发 CLOSE + 释放 MaxSessions 名额),这段窗口里新
    /// 通道仍会被拒。
    pub(crate) close_delay: Option<std::time::Duration>,
    /// accept 之后延迟多久才开始 SSH 握手(模拟慢握手/线路黑洞)。
    pub(crate) handshake_delay: Option<std::time::Duration>,
    /// 「收到 CHANNEL_OPEN 却迟迟不确认」的起点:前 `stall_channel_after` 条
    /// 通道正常授予,之后的每条都先停 `stall_channel_ms` 再确认(0 = 不启用)。
    pub(crate) stall_channel_after: usize,
    pub(crate) stall_channel_ms: u64,
    /// `subsystem_request("sftp")` 确认后立刻发 EOF + CLOSE(模拟服务端禁 SFTP / 无 sftp-server)。
    pub(crate) fail_sftp_init: bool,
}

struct MockSshd {
    observed: Arc<StdMutex<Observed>>,
    kick: Arc<StdMutex<Option<russh::server::Handle>>>,
    opts: MockOpts,
    /// 本连接上已授予的通道:只有它们占用配额。
    granted: std::collections::HashSet<ChannelId>,
    /// direct-tcpip 通道(跳板 forwardOut 的对端)的客户端→目标写通道。
    relays: std::collections::HashMap<ChannelId, tokio::sync::mpsc::UnboundedSender<Vec<u8>>>,
}

impl Drop for MockSshd {
    fn drop(&mut self) {
        let mut observed = self.observed.lock().unwrap();
        observed.active -= self.granted.len();
    }
}

#[async_trait::async_trait]
impl russh::server::Handler for MockSshd {
    type Error = russh::Error;

    async fn auth_password(&mut self, _user: &str, _password: &str) -> Result<Auth, Self::Error> {
        self.observed.lock().unwrap().auths += 1;
        Ok(Auth::Accept)
    }

    async fn channel_open_session(
        &mut self,
        channel: ServerChannel<ServerMsg>,
        session: &mut ServerSession,
    ) -> Result<bool, Self::Error> {
        // 记下服务端句柄,供"服务端主动踢断"用
        *self.kick.lock().unwrap() = Some(session.handle());
        let seq = {
            let mut observed = self.observed.lock().unwrap();
            observed.opens += 1;
            observed.opens
        };
        // 「请求已在途、服务端迟迟不确认」:授予之前停一段。跨 await 期间不持锁。
        if self.opts.stall_channel_ms > 0 && seq > self.opts.stall_channel_after {
            tokio::time::sleep(std::time::Duration::from_millis(self.opts.stall_channel_ms)).await;
        }
        let mut observed = self.observed.lock().unwrap();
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

    /// 跳板链的对端:`direct-tcpip` 桥接到真实 TCP 目标(只走 127.0.0.1)。
    async fn channel_open_direct_tcpip(
        &mut self,
        channel: ServerChannel<ServerMsg>,
        host_to_connect: &str,
        port_to_connect: u32,
        _originator_address: &str,
        _originator_port: u32,
        session: &mut ServerSession,
    ) -> Result<bool, Self::Error> {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let stream = match tokio::net::TcpStream::connect((
            host_to_connect,
            u16::try_from(port_to_connect).unwrap_or(0),
        ))
        .await
        {
            Ok(stream) => stream,
            Err(_) => return Ok(false),
        };
        let id = channel.id();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Vec<u8>>();
        self.relays.insert(id, tx);
        let handle = session.handle();
        let (mut reader, mut writer) = stream.into_split();
        let reply = handle.clone();
        tokio::spawn(async move {
            let mut buf = vec![0u8; 16 * 1024];
            loop {
                match reader.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if reply
                            .data(id, CryptoVec::from_slice(&buf[..n]))
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                }
            }
            let _ = reply.eof(id).await;
            let _ = reply.close(id).await;
        });
        tokio::spawn(async move {
            while let Some(chunk) = rx.recv().await {
                if writer.write_all(&chunk).await.is_err() {
                    break;
                }
            }
            let _ = writer.shutdown().await;
        });
        Ok(true)
    }

    async fn channel_close(
        &mut self,
        channel: ChannelId,
        session: &mut ServerSession,
    ) -> Result<(), Self::Error> {
        self.relays.remove(&channel);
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

    async fn subsystem_request(
        &mut self,
        channel: ChannelId,
        name: &str,
        session: &mut ServerSession,
    ) -> Result<(), Self::Error> {
        if self.opts.fail_sftp_init && name == "sftp" {
            session.channel_success(channel);
            session.eof(channel);
            session.close(channel);
            if self.granted.remove(&channel) {
                let mut observed = self.observed.lock().unwrap();
                observed.active = observed.active.saturating_sub(1);
            }
            return Ok(());
        }
        session.channel_failure(channel);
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
        // 跳板 direct-tcpip 通道:原样转发给目标 TCP。
        if let Some(tx) = self.relays.get(&channel) {
            let _ = tx.send(data.to_vec());
            return Ok(());
        }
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

    async fn channel_eof(
        &mut self,
        channel: ChannelId,
        _session: &mut ServerSession,
    ) -> Result<(), Self::Error> {
        self.relays.remove(&channel);
        Ok(())
    }
}

pub(crate) struct MockHandle {
    pub(crate) observed: Arc<StdMutex<Observed>>,
    pub(crate) kick: Arc<StdMutex<Option<russh::server::Handle>>>,
}

impl MockHandle {
    pub(crate) fn pty(&self) -> usize {
        self.observed.lock().unwrap().pty
    }
    pub(crate) fn shell(&self) -> usize {
        self.observed.lock().unwrap().shell
    }
    pub(crate) fn channels(&self) -> usize {
        self.observed.lock().unwrap().channels
    }
    pub(crate) fn execs(&self) -> Vec<String> {
        self.observed.lock().unwrap().execs.clone()
    }
    /// 当前仍占着配额的通道数(未收到 CHANNEL_CLOSE 就不会回落)。
    pub(crate) fn active(&self) -> usize {
        self.observed.lock().unwrap().active
    }
    /// `channel_open_session` 请求总数(含被拒的)。
    pub(crate) fn opens(&self) -> usize {
        self.observed.lock().unwrap().opens
    }
    /// 服务端当前持有的真实 TCP 连接数。
    pub(crate) fn clients(&self) -> usize {
        self.observed.lock().unwrap().clients
    }
    /// 服务端真实 TCP 连接数峰值。
    pub(crate) fn peak_clients(&self) -> usize {
        self.observed.lock().unwrap().peak_clients
    }
    /// 已完成的密码认证次数。
    pub(crate) fn auths(&self) -> usize {
        self.observed.lock().unwrap().auths
    }
    /// 等待服务端活跃 TCP 连接数落到 `want`,超时即失败(泄漏/未释放都算)。
    pub(crate) async fn wait_clients(&self, want: usize, ms: u64) {
        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(ms);
        loop {
            if self.clients() == want {
                return;
            }
            if std::time::Instant::now() > deadline {
                panic!(
                    "服务端活跃 TCP 连接数未回落到 {}:当前 {}(连接泄漏)",
                    want,
                    self.clients()
                );
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    }
    pub(crate) async fn wait_shell(&self, want: usize, ms: u64) {
        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(ms);
        loop {
            if self.shell() >= want {
                return;
            }
            if std::time::Instant::now() > deadline {
                panic!("服务端 shell 请求数未达到 {}:当前 {}", want, self.shell());
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    }
    pub(crate) async fn wait_auths(&self, want: usize, ms: u64) {
        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(ms);
        loop {
            if self.auths() >= want {
                return;
            }
            if std::time::Instant::now() > deadline {
                panic!("服务端认证次数未达到 {}:当前 {}", want, self.auths());
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    }
    pub(crate) async fn wait_opens(&self, want: usize, ms: u64) {
        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(ms);
        loop {
            if self.opens() >= want {
                return;
            }
            if std::time::Instant::now() > deadline {
                panic!("服务端通道打开请求数未达到 {}:当前 {}", want, self.opens());
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    }
    /// 服务端主动断开(模拟远端 sshd 关会话 / 网络中断)。
    pub(crate) async fn kick(&self) {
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

pub(crate) async fn start_mock_sshd() -> (u16, MockHandle) {
    start_mock_sshd_opts(MockOpts {
        echo: true,
        ..Default::default()
    })
    .await
}

pub(crate) async fn start_mock_sshd_opts(opts: MockOpts) -> (u16, MockHandle) {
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
            {
                let mut counted = obs.lock().unwrap();
                counted.clients += 1;
                counted.peak_clients = counted.peak_clients.max(counted.clients);
            }
            let handler = MockSshd {
                observed: obs.clone(),
                kick: slot.clone(),
                opts: opts.clone(),
                granted: Default::default(),
                relays: Default::default(),
            };
            let cfg = config.clone();
            let counted = obs.clone();
            let delay = opts.handshake_delay;
            tokio::spawn(async move {
                if let Some(delay) = delay {
                    tokio::time::sleep(delay).await;
                }
                // `run_stream` 只做 SSH 版本号交换并返回 RunningSession;必须再 await
                // 它才真正跑会话,否则会立刻走到下面把计数减掉。
                let counted_after = counted.clone();
                let ended = match russh::server::run_stream(cfg, socket, handler).await {
                    Ok(running) => running.await,
                    Err(e) => Err(e),
                };
                let _ = ended;
                let mut counted = counted_after.lock().unwrap();
                counted.clients = counted.clients.saturating_sub(1);
            });
        }
    });
    (port, MockHandle { observed, kick })
}

pub(crate) fn mock_app() -> tauri::AppHandle<tauri::test::MockRuntime> {
    tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap()
        .handle()
        .clone()
}

pub(crate) fn host_json(port: u16, id: &str) -> Value {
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

pub(crate) fn service() -> (Arc<SshService>, std::path::PathBuf) {
    let dir = std::env::temp_dir().join(format!("nb-kind-{}", uuid::Uuid::new_v4()));
    let store = Arc::new(crate::config::Store::load_plain(dir.clone()));
    (Arc::new(SshService::new(store, Default::default())), dir)
}

/// 等 mock sshd 的活跃通道数落到期望值:关闭是异步到达服务端的,不能立即断言。
pub(crate) async fn wait_active(mock: &MockHandle, want: usize) {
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
