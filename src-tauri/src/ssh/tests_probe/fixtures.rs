// session_kind_tests 共用夹具:进程内 russh mock sshd(MaxSessions/回显/挂起/踢断)与测试 App/Store 构造。
use super::super::*;
use russh::server::{Auth, Msg as ServerMsg, Session as ServerSession};
use russh::{Channel as ServerChannel, ChannelId, CryptoVec, Pty};
use serde_json::{json, Value};
use std::sync::Arc;
use std::sync::Mutex as StdMutex;

#[derive(Default)]
pub(super) struct Observed {
    pub(super) pty: usize,
    pub(super) shell: usize,
    pub(super) channels: usize,
    pub(super) execs: Vec<String>,
    /// 进入回显模式(exec `cat ...`)的通道:数据原样写回,模拟常驻 ping 通道。
    pub(super) echo_channels: Vec<ChannelId>,
    /// 当前仍占着配额的 session 通道数:只有收到 CHANNEL_CLOSE 才减。
    /// 客户端把通道裸 drop(不发 CHANNEL_CLOSE)时这个数不会回落 ——
    /// 正是线上 `MaxSessions` 被泄漏打满的机制。
    pub(super) active: usize,
    /// `channel_open_session` 请求总数(含被拒的):用来断言「不重试死循环」。
    pub(super) opens: usize,
}

/// mock sshd 的策略开关。默认值等价于「宽松的真 sshd」:不限通道数、
/// 回显通道真回显、命令立即返回。
#[derive(Clone, Default)]
pub(super) struct MockOpts {
    /// 单连接同时存活的 session 通道上限(0 = 不限),语义对齐 sshd 的 MaxSessions:
    /// 打满后新的 `channel_open_session` 回 SSH_OPEN_ADMINISTRATIVELY_PROHIBITED。
    pub(super) max_sessions: usize,
    /// 永远拒绝打开通道(模拟 ForceCommand / PermitOpen / 堡垒机规则)。
    pub(super) reject_all: bool,
    /// 回显通道是否真的回显;关掉即可制造「探活超时」。
    pub(super) echo: bool,
    /// 命中该前缀的命令永不回应(制造 exec 超时)。
    pub(super) hang_prefix: Option<&'static str>,
    /// 命中该前缀的命令连 `CHANNEL_SUCCESS` 都不回(制造「exec 确认阶段挂起」
    /// 的超时:通道已开,客户端的 exec 请求永远等不到确认)。
    pub(super) stall_exec_prefix: Option<&'static str>,
    /// 收到客户端 `CHANNEL_CLOSE` 后延迟多久才归还配额并回发 `CHANNEL_CLOSE`。
    /// 真实 OpenSSH sshd 要等 session 进程退出、`SIGCHLD` 收割之后才
    /// `session_close`(回发 CLOSE + 释放 MaxSessions 名额),这段窗口里新
    /// 通道仍会被拒。
    pub(super) close_delay: Option<std::time::Duration>,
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

    async fn auth_password(&mut self, _user: &str, _password: &str) -> Result<Auth, Self::Error> {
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

pub(super) struct MockHandle {
    pub(super) observed: Arc<StdMutex<Observed>>,
    pub(super) kick: Arc<StdMutex<Option<russh::server::Handle>>>,
}

impl MockHandle {
    pub(super) fn pty(&self) -> usize {
        self.observed.lock().unwrap().pty
    }
    pub(super) fn shell(&self) -> usize {
        self.observed.lock().unwrap().shell
    }
    pub(super) fn channels(&self) -> usize {
        self.observed.lock().unwrap().channels
    }
    pub(super) fn execs(&self) -> Vec<String> {
        self.observed.lock().unwrap().execs.clone()
    }
    /// 当前仍占着配额的通道数(未收到 CHANNEL_CLOSE 就不会回落)。
    pub(super) fn active(&self) -> usize {
        self.observed.lock().unwrap().active
    }
    /// `channel_open_session` 请求总数(含被拒的)。
    pub(super) fn opens(&self) -> usize {
        self.observed.lock().unwrap().opens
    }
    /// 服务端主动断开(模拟远端 sshd 关会话 / 网络中断)。
    pub(super) async fn kick(&self) {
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

pub(super) async fn start_mock_sshd() -> (u16, MockHandle) {
    start_mock_sshd_opts(MockOpts {
        echo: true,
        ..Default::default()
    })
    .await
}

pub(super) async fn start_mock_sshd_opts(opts: MockOpts) -> (u16, MockHandle) {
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

pub(super) fn mock_app() -> tauri::AppHandle<tauri::test::MockRuntime> {
    tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap()
        .handle()
        .clone()
}

pub(super) fn host_json(port: u16, id: &str) -> Value {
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

pub(super) fn service() -> (Arc<SshService>, std::path::PathBuf) {
    let dir = std::env::temp_dir().join(format!("nb-kind-{}", uuid::Uuid::new_v4()));
    let store = Arc::new(crate::config::Store::load_plain(dir.clone()));
    (Arc::new(SshService::new(store, Default::default())), dir)
}

/// 等 mock sshd 的活跃通道数落到期望值:关闭是异步到达服务端的,不能立即断言。
pub(super) async fn wait_active(mock: &MockHandle, want: usize) {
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
