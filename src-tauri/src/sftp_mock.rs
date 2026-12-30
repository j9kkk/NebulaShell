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
    Attrs, Data, File, FileAttributes, FileMode, Handle, Name, OpenFlags, Packet, Status,
    StatusCode,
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
    /// 全部写模式 open 及其 flags（用于验证是否触发 TRUNCATE）
    pub(crate) write_open_flags: StdMutex<Vec<(String, OpenFlags)>>,
    /// 全部 posix-rename 尝试顺序 (from, to)
    pub(crate) posix_rename_attempts: StdMutex<Vec<(String, String)>>,
    /// 全部 hardlink@openssh.com 尝试顺序 (from, to)
    pub(crate) hardlink_attempts: StdMutex<Vec<(String, String)>>,
    /// 全部 remove 尝试顺序（含失败的，用于验证绝不删除未创建临时文件）
    pub(crate) remove_attempts: StdMutex<Vec<String>>,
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
            write_open_flags: StdMutex::new(Vec::new()),
            posix_rename_attempts: StdMutex::new(Vec::new()),
            hardlink_attempts: StdMutex::new(Vec::new()),
            remove_attempts: StdMutex::new(Vec::new()),
            op_entered: Arc::new(tokio::sync::Notify::new()),
        }
    }
}

#[derive(Clone)]
pub(crate) struct MockSftpOpts {
    pub(crate) data: Arc<Vec<u8>>,
    pub(crate) observed: Arc<SftpObserved>,
    /// 启用内存文件存储（供 editor / publish_remote_file 等真实读写与故障注入测试使用）
    pub(crate) use_file_store: bool,
    /// 内存文件存储：路径 -> (字节内容, 权限位)
    pub(crate) files: Arc<StdMutex<HashMap<String, (Vec<u8>, u32)>>>,
    /// 对 `.nebula-edit-` 临时文件的 open(CREATE|WRITE|EXCL) 返回指定错误
    pub(crate) fail_temp_open: Option<StatusCode>,
    /// 对 WRITE 请求返回指定错误（若为 Some，所有 WRITE 均拒绝）
    pub(crate) fail_write: Option<StatusCode>,
    /// 仅当某次 WRITE 落在 `.nebula-edit-` 临时文件后，持续拒绝后续全部 WRITE（复现 review_edit_write_error）
    pub(crate) fail_writes_from_temp: bool,
    /// 对 SETSTAT 返回指定错误
    pub(crate) fail_setstat: Option<StatusCode>,
    /// 是否支持 posix-rename@openssh.com（false 时返回 OpUnsupported）
    pub(crate) support_posix_rename: bool,
    /// 是否在 SSH_FXP_VERSION 中声明 hardlink@openssh.com v1 扩展
    pub(crate) advertise_hardlink: bool,
    /// 当服务端已声明 hardlink@openssh.com 时强制返回指定错误（模拟底层盘不支持硬链接/权限失败）
    pub(crate) fail_hardlink: Option<StatusCode>,
    /// 普通 RENAME 遇目标已存在时是否拒绝（真实 SFTP v3 语义）
    pub(crate) rename_reject_existing: bool,
    /// 该偏移及之后的 READ 一律回 Failure（模拟远端读失败）
    pub(crate) fail_from: Option<u64>,
    /// 覆盖下载文件 `stat`/`lstat` 上报的 `attrs.size`：
    /// - `None`：按实际数据长度上报；
    /// - `Some(None)`：模拟服务端省略长度（未知长度）；
    /// - `Some(Some(n))`：模拟 `stat` 上报 `n` 字节（配合更短/更长 `data` 测截短或变长）。
    pub(crate) stat_size_override: Option<Option<u64>>,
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
            use_file_store: false,
            files: Arc::new(StdMutex::new(HashMap::new())),
            fail_temp_open: None,
            fail_write: None,
            fail_writes_from_temp: false,
            fail_setstat: None,
            support_posix_rename: true,
            advertise_hardlink: false,
            fail_hardlink: None,
            rename_reject_existing: false,
            fail_from: None,
            stat_size_override: None,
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

fn file_attrs_with_mode(len: u64, mode: u32) -> FileAttributes {
    FileAttributes {
        size: Some(len),
        uid: None,
        user: None,
        gid: None,
        group: None,
        permissions: Some(FileMode::REG.bits() | (mode & 0o7777)),
        atime: None,
        mtime: Some(1_700_000_000),
    }
}

fn file_attrs(len: u64) -> FileAttributes {
    file_attrs_with_mode(len, 0o644)
}

fn decode_posix_rename_args(data: &[u8]) -> Option<(String, String)> {
    if data.len() < 4 {
        return None;
    }
    let l1 = u32::from_be_bytes([data[0], data[1], data[2], data[3]]) as usize;
    let rest = data.get(4..)?;
    let s1 = std::str::from_utf8(rest.get(..l1)?).ok()?.to_string();
    let rest = rest.get(l1..)?;
    if rest.len() < 4 {
        return None;
    }
    let l2 = u32::from_be_bytes([rest[0], rest[1], rest[2], rest[3]]) as usize;
    let s2 = std::str::from_utf8(rest.get(4..4 + l2)?).ok()?.to_string();
    Some((s1, s2))
}

/// 每个 sftp 子系统通道一个：支持单文件偏移读写，也支持可选的目录树遍历与删除模拟。
struct MockSftpFs {
    data: Arc<Vec<u8>>,
    observed: Arc<SftpObserved>,
    use_file_store: bool,
    files: Arc<StdMutex<HashMap<String, (Vec<u8>, u32)>>>,
    fail_temp_open: Option<StatusCode>,
    fail_write: Option<StatusCode>,
    fail_writes_from_temp: bool,
    writes_latched_fail: Arc<std::sync::atomic::AtomicBool>,
    fail_setstat: Option<StatusCode>,
    support_posix_rename: bool,
    advertise_hardlink: bool,
    fail_hardlink: Option<StatusCode>,
    rename_reject_existing: bool,
    fail_from: Option<u64>,
    stat_size_override: Option<Option<u64>>,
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

    fn init(
        &mut self,
        _version: u32,
        _extensions: HashMap<String, String>,
    ) -> impl Future<Output = Result<russh_sftp::protocol::Version, Self::Error>> + Send {
        let mut version = russh_sftp::protocol::Version::new();
        if self.advertise_hardlink {
            version.extensions.insert(
                russh_sftp::extensions::HARDLINK.to_string(),
                "1".to_string(),
            );
        }
        std::future::ready(Ok(version))
    }

    fn open(
        &mut self,
        id: u32,
        filename: String,
        pflags: OpenFlags,
        _attrs: FileAttributes,
    ) -> impl Future<Output = Result<Handle, Self::Error>> + Send {
        let is_write = pflags.contains(OpenFlags::WRITE);
        if is_write {
            self.observed
                .write_open_flags
                .lock()
                .unwrap()
                .push((filename.clone(), pflags));
        }
        let store_err = if self.use_file_store {
            if is_write && filename.contains(".nebula-edit-") {
                if let Some(code) = self.fail_temp_open {
                    Some(code)
                } else {
                    None
                }
            } else {
                None
            }
            .or_else(|| {
                let mut files = self.files.lock().unwrap();
                let exists = files.contains_key(&filename);
                if is_write {
                    if pflags.contains(OpenFlags::CREATE)
                        && pflags.contains(OpenFlags::EXCLUDE)
                        && exists
                    {
                        return Some(StatusCode::Failure);
                    }
                    if !exists {
                        if !pflags.contains(OpenFlags::CREATE) {
                            return Some(StatusCode::NoSuchFile);
                        }
                        files.insert(filename.clone(), (Vec::new(), 0o644));
                    } else if pflags.contains(OpenFlags::TRUNCATE) {
                        if let Some((buf, _)) = files.get_mut(&filename) {
                            buf.clear();
                        }
                    }
                } else if !exists {
                    return Some(StatusCode::NoSuchFile);
                }
                None
            })
        } else {
            None
        };
        let handle = format!("h{}", self.next_handle);
        if store_err.is_none() {
            self.next_handle += 1;
            self.handles.insert(handle.clone(), filename.clone());
        }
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
            if let Some(code) = store_err {
                return Err(StatusReply::new(code));
            }
            Ok(Handle { id, handle })
        }
    }

    fn write(
        &mut self,
        id: u32,
        handle: String,
        offset: u64,
        data: Vec<u8>,
    ) -> impl Future<Output = Result<Status, Self::Error>> + Send {
        let filename = self.handles.get(&handle).cloned();
        let use_file_store = self.use_file_store;
        let files = self.files.clone();
        let fail_write = self.fail_write;
        let fail_writes_from_temp = self.fail_writes_from_temp;
        let writes_latched_fail = self.writes_latched_fail.clone();
        async move {
            let Some(name) = filename else {
                return Err(StatusReply::new(StatusCode::NoSuchFile));
            };
            if fail_writes_from_temp && name.contains(".nebula-edit-") {
                writes_latched_fail.store(true, Ordering::SeqCst);
            }
            if writes_latched_fail.load(Ordering::SeqCst) {
                return Err(StatusReply::new(StatusCode::Failure));
            }
            if let Some(code) = fail_write {
                return Err(StatusReply::new(code));
            }
            if use_file_store {
                let mut map = files.lock().unwrap();
                let Some((buf, _)) = map.get_mut(&name) else {
                    return Err(StatusReply::new(StatusCode::NoSuchFile));
                };
                let start = offset as usize;
                let end = start + data.len();
                if end > buf.len() {
                    buf.resize(end, 0);
                }
                buf[start..end].copy_from_slice(&data);
            }
            Ok(Status {
                id,
                status_code: StatusCode::Ok,
                error_message: "Ok".into(),
                language_tag: "en-US".into(),
            })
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
        let use_file_store = self.use_file_store;
        let files = self.files.clone();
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
            let Some(name) = filename else {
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
            if use_file_store {
                let map = files.lock().unwrap();
                let Some((buf, _)) = map.get(&name) else {
                    return Err(StatusReply::new(StatusCode::NoSuchFile));
                };
                let start = offset as usize;
                if start >= buf.len() {
                    return Err(StatusReply::new(StatusCode::Eof));
                }
                let end = (start + len as usize).min(buf.len());
                return Ok(Data {
                    id,
                    data: buf[start..end].to_vec(),
                });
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
        path: String,
    ) -> impl Future<Output = Result<Attrs, Self::Error>> + Send {
        if self.use_file_store {
            if self.dirs.contains_key(&path) {
                return std::future::ready(Ok(Attrs {
                    id,
                    attrs: dir_attrs(),
                }));
            }
            let map = self.files.lock().unwrap();
            return match map.get(&path) {
                Some((buf, mode)) => std::future::ready(Ok(Attrs {
                    id,
                    attrs: file_attrs_with_mode(buf.len() as u64, *mode),
                })),
                None => std::future::ready(Err(StatusReply::new(StatusCode::NoSuchFile))),
            };
        }
        let mut attrs = file_attrs(self.data.len() as u64);
        if let Some(size_override) = self.stat_size_override {
            attrs.size = size_override;
        }
        std::future::ready(Ok(Attrs { id, attrs }))
    }

    fn lstat(
        &mut self,
        id: u32,
        path: String,
    ) -> impl Future<Output = Result<Attrs, Self::Error>> + Send {
        if self.use_file_store {
            if self.dirs.contains_key(&path) {
                return std::future::ready(Ok(Attrs {
                    id,
                    attrs: dir_attrs(),
                }));
            }
            let map = self.files.lock().unwrap();
            return match map.get(&path) {
                Some((buf, mode)) => std::future::ready(Ok(Attrs {
                    id,
                    attrs: file_attrs_with_mode(buf.len() as u64, *mode),
                })),
                None => std::future::ready(Err(StatusReply::new(StatusCode::NoSuchFile))),
            };
        }
        let is_dir = self.dirs.contains_key(&path);
        let attrs = if is_dir {
            dir_attrs()
        } else {
            let mut attrs = file_attrs(self.data.len() as u64);
            if let Some(size_override) = self.stat_size_override {
                attrs.size = size_override;
            }
            attrs
        };
        std::future::ready(Ok(Attrs { id, attrs }))
    }

    fn setstat(
        &mut self,
        id: u32,
        path: String,
        attrs: FileAttributes,
    ) -> impl Future<Output = Result<Status, Self::Error>> + Send {
        if let Some(code) = self.fail_setstat {
            return std::future::ready(Err(StatusReply::new(code)));
        }
        if self.use_file_store {
            let mut map = self.files.lock().unwrap();
            let Some((_, mode)) = map.get_mut(&path) else {
                return std::future::ready(Err(StatusReply::new(StatusCode::NoSuchFile)));
            };
            if let Some(p) = attrs.permissions {
                *mode = p & 0o7777;
            }
        }
        std::future::ready(Ok(Status {
            id,
            status_code: StatusCode::Ok,
            error_message: "Ok".into(),
            language_tag: "en-US".into(),
        }))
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
        let use_file_store = self.use_file_store;
        let files = self.files.clone();
        let reject_existing = self.rename_reject_existing;
        async move {
            observed
                .rename_attempts
                .lock()
                .unwrap()
                .push((oldpath.clone(), newpath.clone()));
            observed.op_entered.notify_waiters();
            if !delay.is_zero() {
                tokio::time::sleep(delay).await;
            }
            if use_file_store {
                let mut map = files.lock().unwrap();
                if !map.contains_key(&oldpath) {
                    return Err(StatusReply::new(StatusCode::NoSuchFile));
                }
                if reject_existing && map.contains_key(&newpath) {
                    return Err(StatusReply::new(StatusCode::Failure));
                }
                if let Some(entry) = map.remove(&oldpath) {
                    map.insert(newpath, entry);
                }
            }
            Ok(Status {
                id,
                status_code: StatusCode::Ok,
                error_message: "Ok".into(),
                language_tag: "en-US".into(),
            })
        }
    }

    fn extended(
        &mut self,
        id: u32,
        request: String,
        data: Vec<u8>,
    ) -> impl Future<Output = Result<Packet, Self::Error>> + Send {
        let observed = self.observed.clone();
        let use_file_store = self.use_file_store;
        let files = self.files.clone();
        let support_posix_rename = self.support_posix_rename;
        let fail_hardlink = self.fail_hardlink;
        async move {
            if request == russh_sftp::extensions::HARDLINK {
                let Some((oldpath, newpath)) = decode_posix_rename_args(&data) else {
                    return Err(StatusReply::new(StatusCode::BadMessage));
                };
                observed
                    .hardlink_attempts
                    .lock()
                    .unwrap()
                    .push((oldpath.clone(), newpath.clone()));
                if let Some(code) = fail_hardlink {
                    return Err(StatusReply::new(code));
                }
                if use_file_store {
                    let mut map = files.lock().unwrap();
                    let Some(entry) = map.get(&oldpath).cloned() else {
                        return Err(StatusReply::new(StatusCode::NoSuchFile));
                    };
                    if map.contains_key(&newpath) {
                        return Err(StatusReply::new(StatusCode::Failure));
                    }
                    map.insert(newpath, entry);
                }
                return Ok(Packet::Status(Status {
                    id,
                    status_code: StatusCode::Ok,
                    error_message: "Ok".into(),
                    language_tag: "en-US".into(),
                }));
            }
            if request != "posix-rename@openssh.com" {
                return Err(StatusReply::new(StatusCode::OpUnsupported));
            }
            let Some((oldpath, newpath)) = decode_posix_rename_args(&data) else {
                return Err(StatusReply::new(StatusCode::BadMessage));
            };
            observed
                .posix_rename_attempts
                .lock()
                .unwrap()
                .push((oldpath.clone(), newpath.clone()));
            if !support_posix_rename {
                return Err(StatusReply::new(StatusCode::OpUnsupported));
            }
            if use_file_store {
                let mut map = files.lock().unwrap();
                let Some(entry) = map.remove(&oldpath) else {
                    return Err(StatusReply::new(StatusCode::NoSuchFile));
                };
                map.insert(newpath, entry);
            }
            Ok(Packet::Status(Status {
                id,
                status_code: StatusCode::Ok,
                error_message: "Ok".into(),
                language_tag: "en-US".into(),
            }))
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
        self.observed
            .remove_attempts
            .lock()
            .unwrap()
            .push(filename.clone());
        if self.fail_remove.contains(&filename) {
            return std::future::ready(Err(StatusReply::new(StatusCode::PermissionDenied)));
        }
        if self.use_file_store && self.files.lock().unwrap().remove(&filename).is_none() {
            return std::future::ready(Err(StatusReply::new(StatusCode::NoSuchFile)));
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
            use_file_store: self.opts.use_file_store,
            files: self.opts.files.clone(),
            fail_temp_open: self.opts.fail_temp_open,
            fail_write: self.opts.fail_write,
            fail_writes_from_temp: self.opts.fail_writes_from_temp,
            writes_latched_fail: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            fail_setstat: self.opts.fail_setstat,
            support_posix_rename: self.opts.support_posix_rename,
            advertise_hardlink: self.opts.advertise_hardlink,
            fail_hardlink: self.opts.fail_hardlink,
            rename_reject_existing: self.opts.rename_reject_existing,
            fail_from: self.opts.fail_from,
            stat_size_override: self.opts.stat_size_override,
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
