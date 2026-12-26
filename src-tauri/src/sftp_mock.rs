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
    Attrs, Data, File, FileAttributes, FileMode, Handle, Name, OpenFlags, Status, StatusCode,
};
use russh_sftp::server::{Handler as SftpHandler, StatusReply};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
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
    /// 成功删除的文件路径顺序
    pub(crate) removed_files: StdMutex<Vec<String>>,
    /// 成功删除的目录路径顺序
    pub(crate) removed_dirs: StdMutex<Vec<String>>,
    /// 全部 rmdir 尝试顺序（含失败的）
    pub(crate) rmdir_attempts: StdMutex<Vec<String>>,
    /// 全部 opendir 尝试顺序
    pub(crate) opendir_attempts: StdMutex<Vec<String>>,
    /// 全部 mkdir 尝试顺序
    pub(crate) mkdir_attempts: StdMutex<Vec<String>>,
    /// 全部 rename 尝试顺序 (from, to)
    pub(crate) rename_attempts: StdMutex<Vec<(String, String)>>,
    /// 全部写模式 open 尝试顺序（用于 writeText 临时文件/原位写入次数断言）
    pub(crate) write_open_attempts: StdMutex<Vec<String>>,
    /// 全部读模式 open 尝试顺序（用于 downloadTree 同代次恢复不重复下载已完成文件断言）
    pub(crate) read_open_attempts: StdMutex<Vec<String>>,
    /// 首次 opendir/mkdir/rename 到达时的确定性通知（避免测试轮询）
    pub(crate) op_entered: Arc<tokio::sync::Notify>,
}

impl Default for SftpObserved {
    fn default() -> Self {
        Self {
            reads: AtomicUsize::new(0),
            subsystems: AtomicUsize::new(0),
            subsystem_eofs: AtomicUsize::new(0),
            removed_files: StdMutex::new(Vec::new()),
            removed_dirs: StdMutex::new(Vec::new()),
            rmdir_attempts: StdMutex::new(Vec::new()),
            opendir_attempts: StdMutex::new(Vec::new()),
            mkdir_attempts: StdMutex::new(Vec::new()),
            rename_attempts: StdMutex::new(Vec::new()),
            write_open_attempts: StdMutex::new(Vec::new()),
            read_open_attempts: StdMutex::new(Vec::new()),
            op_entered: Arc::new(tokio::sync::Notify::new()),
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
    /// 每次处理 RMDIR 前 sleep（给「rmdir 超时不自动重放」留确定性窗口）
    pub(crate) rmdir_delay: Duration,
    /// 首次 OPENDIR 前 sleep（给只读重试 / 换代拦截留确定性窗口）
    pub(crate) opendir_first_delay: Duration,
    /// 第二次及以后 OPENDIR 是否直接返回 PermissionDenied（验证二次失败保留两次原因）
    pub(crate) fail_opendir_after_first: bool,
    /// 每次处理 MKDIR 前 sleep
    pub(crate) mkdir_delay: Duration,
    /// 每次处理 RENAME 前 sleep
    pub(crate) rename_delay: Duration,
    /// 每次写模式 OPEN 前 sleep（验证 writeText 超时不重放且不回退二次写入）
    pub(crate) write_open_delay: Duration,
    /// 指定远端文件在首次读模式 OPEN 前延迟（验证 downloadTree 中途通道死亡后同代次恢复）
    pub(crate) delay_first_read_open_paths: HashMap<String, Duration>,
    /// 指定远端文件在首次 READ 请求到达时强行断开该 SFTP 子系统流（验证读期通道关闭时 .nbpart 清理与重试恢复）
    pub(crate) drop_stream_on_first_read_path: Option<String>,
    /// 按路径指定 RMDIR 延迟（给「先权限错、后超时」组合场景用）
    pub(crate) delay_rmdir_paths: HashMap<String, Duration>,
    /// true 时服务端先记录目录已删除再延迟回包（模拟「远端已删、回包超时」）
    pub(crate) rmdir_apply_before_delay: bool,
    /// sftp 子系统协商延迟（给「协商期间连接被替换」留确定性窗口）
    pub(crate) subsystem_delay: Duration,
    /// 模拟远端目录树: 目录路径 -> 子项 (文件名, 是否目录)
    pub(crate) dirs: HashMap<String, Vec<(String, bool)>>,
    /// 指定 rmdir 返回 PermissionDenied 的目录路径集合
    pub(crate) fail_rmdir: HashSet<String>,
    /// 指定 remove 返回 PermissionDenied 的文件路径集合
    pub(crate) fail_remove: HashSet<String>,
}

impl Default for MockSftpOpts {
    fn default() -> Self {
        Self {
            data: Arc::new(Vec::new()),
            observed: Arc::new(SftpObserved::default()),
            fail_from: None,
            read_delay: Duration::ZERO,
            rmdir_delay: Duration::ZERO,
            opendir_first_delay: Duration::ZERO,
            fail_opendir_after_first: false,
            mkdir_delay: Duration::ZERO,
            rename_delay: Duration::ZERO,
            write_open_delay: Duration::ZERO,
            delay_first_read_open_paths: HashMap::new(),
            drop_stream_on_first_read_path: None,
            delay_rmdir_paths: HashMap::new(),
            rmdir_apply_before_delay: false,
            subsystem_delay: Duration::ZERO,
            dirs: HashMap::new(),
            fail_rmdir: HashSet::new(),
            fail_remove: HashSet::new(),
        }
    }
}

fn dir_attrs() -> FileAttributes {
    FileAttributes {
        size: Some(0),
        uid: None,
        user: None,
        gid: None,
        group: None,
        permissions: Some(FileMode::DIR.bits() | 0o755),
        atime: None,
        mtime: None,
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

/// 每个 sftp 子系统通道一个：支持单文件偏移读写，也支持可选的目录树遍历与删除模拟。
struct MockSftpFs {
    data: Arc<Vec<u8>>,
    observed: Arc<SftpObserved>,
    fail_from: Option<u64>,
    read_delay: Duration,
    rmdir_delay: Duration,
    opendir_first_delay: Duration,
    fail_opendir_after_first: bool,
    mkdir_delay: Duration,
    rename_delay: Duration,
    write_open_delay: Duration,
    delay_first_read_open_paths: HashMap<String, Duration>,
    drop_stream_on_first_read_path: Option<String>,
    drop_armed: Arc<std::sync::atomic::AtomicBool>,
    stream_kill: Arc<tokio::sync::Notify>,
    delay_rmdir_paths: HashMap<String, Duration>,
    rmdir_apply_before_delay: bool,
    dirs: HashMap<String, Vec<(String, bool)>>,
    fail_rmdir: HashSet<String>,
    fail_remove: HashSet<String>,
    next_handle: usize,
    handles: HashMap<String, String>,
    dir_handles: HashMap<String, Option<Vec<(String, bool)>>>,
}

impl SftpHandler for MockSftpFs {
    type Error = StatusReply;

    fn unimplemented(&self) -> Self::Error {
        StatusReply::new(StatusCode::OpUnsupported)
    }

    fn open(
        &mut self,
        id: u32,
        filename: String,
        pflags: OpenFlags,
        _attrs: FileAttributes,
    ) -> impl Future<Output = Result<Handle, Self::Error>> + Send {
        let handle = format!("h{}", self.next_handle);
        self.next_handle += 1;
        self.handles.insert(handle.clone(), filename.clone());
        let is_write = pflags.contains(OpenFlags::WRITE);
        let read_delay = if !is_write {
            let prior_count = {
                let mut list = self.observed.read_open_attempts.lock().unwrap();
                let count = list.iter().filter(|p| *p == &filename).count();
                list.push(filename.clone());
                count
            };
            if prior_count == 0 {
                self.delay_first_read_open_paths
                    .get(&filename)
                    .copied()
                    .unwrap_or(Duration::ZERO)
            } else {
                Duration::ZERO
            }
        } else {
            Duration::ZERO
        };
        let delay = if is_write {
            self.write_open_delay
        } else {
            read_delay
        };
        let observed = self.observed.clone();
        async move {
            if is_write {
                observed.write_open_attempts.lock().unwrap().push(filename);
                observed.op_entered.notify_waiters();
            }
            if !delay.is_zero() {
                tokio::time::sleep(delay).await;
            }
            Ok(Handle { id, handle })
        }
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
        let filename = self.handles.get(&handle).cloned();
        let should_drop = filename
            .as_deref()
            .zip(self.drop_stream_on_first_read_path.as_deref())
            .is_some_and(|(cur, target)| cur == target)
            && self
                .drop_armed
                .swap(false, std::sync::atomic::Ordering::SeqCst);
        let stream_kill = self.stream_kill.clone();
        async move {
            let Some(_name) = filename else {
                return Err(StatusReply::new(StatusCode::NoSuchFile));
            };
            observed.reads.fetch_add(1, Ordering::SeqCst);
            if should_drop {
                stream_kill.notify_one();
                std::future::pending::<()>().await;
            }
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

    fn lstat(
        &mut self,
        id: u32,
        path: String,
    ) -> impl Future<Output = Result<Attrs, Self::Error>> + Send {
        let is_dir = self.dirs.contains_key(&path);
        let attrs = if is_dir {
            dir_attrs()
        } else {
            file_attrs(self.data.len() as u64)
        };
        std::future::ready(Ok(Attrs { id, attrs }))
    }

    fn opendir(
        &mut self,
        id: u32,
        path: String,
    ) -> impl Future<Output = Result<Handle, Self::Error>> + Send {
        let attempt = {
            let mut list = self.observed.opendir_attempts.lock().unwrap();
            list.push(path.clone());
            list.len()
        };
        self.observed.op_entered.notify_waiters();
        let delay = if attempt == 1 {
            self.opendir_first_delay
        } else {
            Duration::ZERO
        };
        let fail_after_first = self.fail_opendir_after_first && attempt > 1;
        let maybe_entries = if !fail_after_first {
            self.dirs.get(&path).cloned()
        } else {
            None
        };
        let handle = if maybe_entries.is_some() {
            let h = format!("d{}", self.next_handle);
            self.next_handle += 1;
            self.dir_handles.insert(h.clone(), maybe_entries);
            Some(h)
        } else {
            None
        };
        async move {
            if !delay.is_zero() {
                tokio::time::sleep(delay).await;
            }
            if fail_after_first {
                return Err(StatusReply::new(StatusCode::PermissionDenied));
            }
            let Some(handle) = handle else {
                return Err(StatusReply::new(StatusCode::NoSuchFile));
            };
            Ok(Handle { id, handle })
        }
    }

    fn mkdir(
        &mut self,
        id: u32,
        path: String,
        _attrs: FileAttributes,
    ) -> impl Future<Output = Result<Status, Self::Error>> + Send {
        let observed = self.observed.clone();
        let delay = self.mkdir_delay;
        async move {
            observed.mkdir_attempts.lock().unwrap().push(path);
            observed.op_entered.notify_waiters();
            if !delay.is_zero() {
                tokio::time::sleep(delay).await;
            }
            Ok(Status {
                id,
                status_code: StatusCode::Ok,
                error_message: "Ok".into(),
                language_tag: "en-US".into(),
            })
        }
    }

    fn rename(
        &mut self,
        id: u32,
        oldpath: String,
        newpath: String,
    ) -> impl Future<Output = Result<Status, Self::Error>> + Send {
        let observed = self.observed.clone();
        let delay = self.rename_delay;
        async move {
            observed
                .rename_attempts
                .lock()
                .unwrap()
                .push((oldpath, newpath));
            observed.op_entered.notify_waiters();
            if !delay.is_zero() {
                tokio::time::sleep(delay).await;
            }
            Ok(Status {
                id,
                status_code: StatusCode::Ok,
                error_message: "Ok".into(),
                language_tag: "en-US".into(),
            })
        }
    }

    fn readdir(
        &mut self,
        id: u32,
        handle: String,
    ) -> impl Future<Output = Result<Name, Self::Error>> + Send {
        let Some(slot) = self.dir_handles.get_mut(&handle) else {
            return std::future::ready(Err(StatusReply::new(StatusCode::NoSuchFile)));
        };
        let Some(entries) = slot.take() else {
            return std::future::ready(Err(StatusReply::new(StatusCode::Eof)));
        };
        let files = entries
            .into_iter()
            .map(|(name, is_dir)| File {
                longname: name.clone(),
                filename: name,
                attrs: if is_dir { dir_attrs() } else { file_attrs(0) },
            })
            .collect();
        std::future::ready(Ok(Name { id, files }))
    }

    fn remove(
        &mut self,
        id: u32,
        filename: String,
    ) -> impl Future<Output = Result<Status, Self::Error>> + Send {
        if self.fail_remove.contains(&filename) {
            return std::future::ready(Err(StatusReply::new(StatusCode::PermissionDenied)));
        }
        self.observed.removed_files.lock().unwrap().push(filename);
        std::future::ready(Ok(Status {
            id,
            status_code: StatusCode::Ok,
            error_message: "Ok".into(),
            language_tag: "en-US".into(),
        }))
    }

    fn rmdir(
        &mut self,
        id: u32,
        path: String,
    ) -> impl Future<Output = Result<Status, Self::Error>> + Send {
        let observed = self.observed.clone();
        let delay = self
            .delay_rmdir_paths
            .get(&path)
            .copied()
            .unwrap_or(self.rmdir_delay);
        let apply_before_delay = self.rmdir_apply_before_delay;
        let fail = self.fail_rmdir.contains(&path);
        async move {
            observed.rmdir_attempts.lock().unwrap().push(path.clone());
            if fail {
                if !delay.is_zero() {
                    tokio::time::sleep(delay).await;
                }
                return Err(StatusReply::new(StatusCode::PermissionDenied));
            }
            if apply_before_delay {
                observed.removed_dirs.lock().unwrap().push(path.clone());
            }
            if !delay.is_zero() {
                tokio::time::sleep(delay).await;
            }
            if !apply_before_delay {
                observed.removed_dirs.lock().unwrap().push(path);
            }
            Ok(Status {
                id,
                status_code: StatusCode::Ok,
                error_message: "Ok".into(),
                language_tag: "en-US".into(),
            })
        }
    }

    fn close(
        &mut self,
        id: u32,
        handle: String,
    ) -> impl Future<Output = Result<Status, Self::Error>> + Send {
        self.handles.remove(&handle);
        self.dir_handles.remove(&handle);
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
    drop_armed: Arc<std::sync::atomic::AtomicBool>,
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
        let stream_kill = Arc::new(tokio::sync::Notify::new());
        let fs = MockSftpFs {
            data: self.opts.data.clone(),
            observed: self.opts.observed.clone(),
            fail_from: self.opts.fail_from,
            read_delay: self.opts.read_delay,
            rmdir_delay: self.opts.rmdir_delay,
            opendir_first_delay: self.opts.opendir_first_delay,
            fail_opendir_after_first: self.opts.fail_opendir_after_first,
            mkdir_delay: self.opts.mkdir_delay,
            rename_delay: self.opts.rename_delay,
            write_open_delay: self.opts.write_open_delay,
            delay_first_read_open_paths: self.opts.delay_first_read_open_paths.clone(),
            drop_stream_on_first_read_path: self.opts.drop_stream_on_first_read_path.clone(),
            drop_armed: self.drop_armed.clone(),
            stream_kill: stream_kill.clone(),
            delay_rmdir_paths: self.opts.delay_rmdir_paths.clone(),
            rmdir_apply_before_delay: self.opts.rmdir_apply_before_delay,
            dirs: self.opts.dirs.clone(),
            fail_rmdir: self.opts.fail_rmdir.clone(),
            fail_remove: self.opts.fail_remove.clone(),
            next_handle: 0,
            handles: HashMap::new(),
            dir_handles: HashMap::new(),
        };
        let kill_wait = stream_kill.notified();
        tokio::pin!(kill_wait);
        kill_wait.as_mut().enable();
        tokio::select! {
            _ = russh_sftp::server::run(chan.into_stream(), fs) => {}
            _ = kill_wait => {
                // 模拟读期远端突然关闭 SFTP 子系统通道，迫使客户端收到 channel closed / EOF
                session.eof(channel);
                session.close(channel);
            }
        }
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
    let drop_armed = Arc::new(std::sync::atomic::AtomicBool::new(true));
    tokio::spawn(async move {
        loop {
            let Ok((socket, _)) = listener.accept().await else {
                break;
            };
            let handler = SftpSshd {
                opts: opts.clone(),
                drop_armed: drop_armed.clone(),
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
