//! SFTP 回归测试的进程内夹具：russh mock sshd + `russh_sftp::server` 服务端。
//!
//! 在 127.0.0.1 随机端口上跑真实 SSH/SFTP 握手与读写（不依赖宿主机 sshd），
//! 提供可注入的读延迟 / 偏移失败 / 子系统协商延迟与观测计数；
//! 用例见 `sftp_test.rs`。
use crate::config::Store;
use crate::ssh::SshService;
use russh::server::{Auth, Msg as ServerMsg, Session as ServerSession};
use russh::{Channel as ServerChannel, ChannelId, Pty};
use russh_sftp::protocol::{
    Attrs, Data, FileAttributes, FileMode, Handle, OpenFlags, Status, StatusCode,
};
use russh_sftp::server::{Handler as SftpHandler, StatusReply};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

pub(crate) type MockApp = tauri::AppHandle<tauri::test::MockRuntime>;

pub(crate) const MIB: u64 = 1024 * 1024;

fn mock_app() -> MockApp {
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

/// 测试用的确定性远端内容：任意偏移都不同（不是周期重复串），
/// 一旦分段读错偏移，逐字节比对立刻能发现。
pub(crate) fn pattern(len: u64) -> Vec<u8> {
    let mut out = Vec::with_capacity(len as usize);
    let mut x: u64 = 0x9e37_79b9_7f4a_7c15;
    for _ in 0..len {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        out.push((x >> 24) as u8);
    }
    out
}

// ───────────────────────── mock SFTP 服务端 ─────────────────────────

pub(crate) struct SftpObserved {
    /// 服务端实际处理过的 READ 请求数
    pub(crate) reads: AtomicUsize,
    /// 协商过多少次 sftp 子系统
    pub(crate) subsystems: AtomicUsize,
    /// sftp 子系统通道上收到的 EOF 次数（客户端 close 的观测点）
    pub(crate) subsystem_eofs: AtomicUsize,
}

impl Default for SftpObserved {
    fn default() -> Self {
        Self {
            reads: AtomicUsize::new(0),
            subsystems: AtomicUsize::new(0),
            subsystem_eofs: AtomicUsize::new(0),
        }
    }
}

#[derive(Clone)]
pub(crate) struct MockSftpOpts {
    pub(crate) data: Arc<Vec<u8>>,
    pub(crate) observed: Arc<SftpObserved>,
    /// 该偏移及之后的 READ 一律回 Failure（模拟远端读失败）
    pub(crate) fail_from: Option<u64>,
    /// 每次处理 READ 前 sleep（给「取消/中止在途分段」留确定性窗口）
    pub(crate) read_delay: Duration,
    /// sftp 子系统协商延迟（给「协商期间连接被替换」留确定性窗口）
    pub(crate) subsystem_delay: Duration,
}

impl Default for MockSftpOpts {
    fn default() -> Self {
        Self {
            data: Arc::new(Vec::new()),
            observed: Arc::new(SftpObserved::default()),
            fail_from: None,
            read_delay: Duration::ZERO,
            subsystem_delay: Duration::ZERO,
        }
    }
}

fn file_attrs(len: u64) -> FileAttributes {
    FileAttributes {
        size: Some(len),
        uid: None,
        user: None,
        gid: None,
        group: None,
        permissions: Some(FileMode::REG.bits() | 0o644),
        atime: None,
        mtime: None,
    }
}

/// 每个 sftp 子系统通道一个：只认一个文件（`data`），按偏移返回字节。
struct MockSftpFs {
    data: Arc<Vec<u8>>,
    observed: Arc<SftpObserved>,
    fail_from: Option<u64>,
    read_delay: Duration,
    next_handle: usize,
    handles: HashSet<String>,
}

impl SftpHandler for MockSftpFs {
    type Error = StatusReply;

    fn unimplemented(&self) -> Self::Error {
        StatusReply::new(StatusCode::OpUnsupported)
    }

    fn open(
        &mut self,
        id: u32,
        _filename: String,
        _pflags: OpenFlags,
        _attrs: FileAttributes,
    ) -> impl Future<Output = Result<Handle, Self::Error>> + Send {
        let handle = format!("h{}", self.next_handle);
        self.next_handle += 1;
        self.handles.insert(handle.clone());
        std::future::ready(Ok(Handle { id, handle }))
    }

    fn read(
        &mut self,
        id: u32,
        handle: String,
        offset: u64,
        len: u32,
    ) -> impl Future<Output = Result<Data, Self::Error>> + Send {
        let data = self.data.clone();
        let observed = self.observed.clone();
        let fail_from = self.fail_from;
        let delay = self.read_delay;
        let known = self.handles.contains(&handle);
        async move {
            if !known {
                return Err(StatusReply::new(StatusCode::NoSuchFile));
            }
            observed.reads.fetch_add(1, Ordering::SeqCst);
            if !delay.is_zero() {
                tokio::time::sleep(delay).await;
            }
            if fail_from.is_some_and(|from| offset >= from) {
                return Err(StatusReply::new(StatusCode::Failure));
            }
            let start = offset as usize;
            if start >= data.len() {
                return Err(StatusReply::new(StatusCode::Eof));
            }
            let end = (start + len as usize).min(data.len());
            Ok(Data {
                id,
                data: data[start..end].to_vec(),
            })
        }
    }

    fn stat(
        &mut self,
        id: u32,
        _path: String,
    ) -> impl Future<Output = Result<Attrs, Self::Error>> + Send {
        std::future::ready(Ok(Attrs {
            id,
            attrs: file_attrs(self.data.len() as u64),
        }))
    }

    fn close(
        &mut self,
        id: u32,
        handle: String,
    ) -> impl Future<Output = Result<Status, Self::Error>> + Send {
        self.handles.remove(&handle);
        std::future::ready(Ok(Status {
            id,
            status_code: StatusCode::Ok,
            error_message: "Ok".into(),
            language_tag: "en-US".into(),
        }))
    }
}

struct SftpSshd {
    opts: MockSftpOpts,
    /// channel_open_session 收到的通道：subsystem_request 时才取走转成流
    channels: StdMutex<HashMap<ChannelId, ServerChannel<ServerMsg>>>,
    /// 哪些通道跑的是 sftp 子系统（EOF 观测只统计它们）
    subsystem_channels: StdMutex<HashSet<ChannelId>>,
}

#[async_trait::async_trait]
impl russh::server::Handler for SftpSshd {
    type Error = russh::Error;

    async fn auth_password(&mut self, _user: &str, _password: &str) -> Result<Auth, Self::Error> {
        Ok(Auth::Accept)
    }

    async fn channel_open_session(
        &mut self,
        channel: ServerChannel<ServerMsg>,
        _session: &mut ServerSession,
    ) -> Result<bool, Self::Error> {
        self.channels.lock().unwrap().insert(channel.id(), channel);
        Ok(true)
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
        session.channel_success(channel);
        Ok(())
    }

    async fn shell_request(
        &mut self,
        channel: ChannelId,
        session: &mut ServerSession,
    ) -> Result<(), Self::Error> {
        session.channel_success(channel);
        Ok(())
    }

    async fn exec_request(
        &mut self,
        channel: ChannelId,
        _data: &[u8],
        session: &mut ServerSession,
    ) -> Result<(), Self::Error> {
        session.channel_success(channel);
        session.exit_status_request(channel, 0);
        session.eof(channel);
        session.close(channel);
        Ok(())
    }

    async fn subsystem_request(
        &mut self,
        channel: ChannelId,
        name: &str,
        session: &mut ServerSession,
    ) -> Result<(), Self::Error> {
        let Some(chan) = self.channels.lock().unwrap().remove(&channel) else {
            session.channel_failure(channel);
            return Ok(());
        };
        if name != "sftp" {
            session.channel_failure(channel);
            return Ok(());
        }
        self.opts.observed.subsystems.fetch_add(1, Ordering::SeqCst);
        self.subsystem_channels.lock().unwrap().insert(channel);
        if !self.opts.subsystem_delay.is_zero() {
            tokio::time::sleep(self.opts.subsystem_delay).await;
        }
        session.channel_success(channel);
        let fs = MockSftpFs {
            data: self.opts.data.clone(),
            observed: self.opts.observed.clone(),
            fail_from: self.opts.fail_from,
            read_delay: self.opts.read_delay,
            next_handle: 0,
            handles: HashSet::new(),
        };
        russh_sftp::server::run(chan.into_stream(), fs).await;
        Ok(())
    }

    async fn channel_eof(
        &mut self,
        channel: ChannelId,
        _session: &mut ServerSession,
    ) -> Result<(), Self::Error> {
        if self.subsystem_channels.lock().unwrap().contains(&channel) {
            self.opts
                .observed
                .subsystem_eofs
                .fetch_add(1, Ordering::SeqCst);
        }
        Ok(())
    }
}

async fn start_sftp_sshd(opts: MockSftpOpts) -> u16 {
    let config = Arc::new(russh::server::Config {
        keys: vec![russh::keys::key::KeyPair::generate_ed25519()],
        auth_rejection_time: Duration::from_millis(0),
        auth_rejection_time_initial: Some(Duration::from_millis(0)),
        ..Default::default()
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let Ok((socket, _)) = listener.accept().await else {
                break;
            };
            let handler = SftpSshd {
                opts: opts.clone(),
                channels: StdMutex::new(HashMap::new()),
                subsystem_channels: StdMutex::new(HashSet::new()),
            };
            tokio::spawn(russh::server::run_stream(config.clone(), socket, handler));
        }
    });
    port
}

pub(crate) struct Fixture {
    pub(crate) ssh: Arc<SshService>,
    pub(crate) app: MockApp,
    pub(crate) dir: PathBuf,
    pub(crate) sid: String,
    pub(crate) observed: Arc<SftpObserved>,
}

impl Fixture {
    pub(crate) async fn start(opts: MockSftpOpts) -> Self {
        let observed = opts.observed.clone();
        let port = start_sftp_sshd(opts).await;
        let dir = std::env::temp_dir().join(format!("nb-sftp-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = Arc::new(Store::load_plain(dir.clone()));
        let ssh = Arc::new(SshService::new(store, Default::default()));
        let app = mock_app();
        let sid = "term-sftp-1".to_string();
        tokio::time::timeout(
            Duration::from_secs(10),
            ssh.connect(app.clone(), host_json(port, "h1"), sid.clone()),
        )
        .await
        .expect("建连超时")
        .expect("建连失败");
        Self {
            ssh,
            app,
            dir,
            sid,
            observed,
        }
    }

    pub(crate) async fn open_sftp(&self) -> Arc<russh_sftp::client::SftpSession> {
        tokio::time::timeout(Duration::from_secs(10), self.ssh.open_sftp(&self.sid))
            .await
            .expect("open_sftp 超时（疑似死锁）")
            .expect("open_sftp 失败")
    }

    pub(crate) fn local(&self, name: &str) -> PathBuf {
        self.dir.join(name)
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// 轮询等待条件成立（用于客户端 close 这类异步收尾的观测）。
pub(crate) async fn wait_until(timeout: Duration, mut cond: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if cond() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    cond()
}
