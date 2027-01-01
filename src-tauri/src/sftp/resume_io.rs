//! 断点续传底层原语：滚动尾窗、暂停/取消意图登记、规范化本地路径锁键、
//! `O_NOFOLLOW` 防 TOCTOU 打开与远端尾窗切片读取。

use crate::sftp::transfer::remove_temp_file;
use russh_sftp::protocol::StatusCode;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use tokio::io::{AsyncReadExt, AsyncSeekExt};

pub(crate) const TAIL_WINDOW_BYTES: usize = 64 * 1024;
pub(crate) const CHECKPOINT_TTL_MS: u64 = 7 * 24 * 3600 * 1000;
pub(crate) const CHECKPOINT_FLUSH_BYTES: u64 = 4 * 1024 * 1024;
pub(crate) const CHECKPOINT_FLUSH_INTERVAL: std::time::Duration = std::time::Duration::from_secs(3);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StopIntent {
    Pause,
    Cancel,
}

/// 单锁合并「支持暂停任务集合」与「停止意图映射」，彻底消除并发登记与析构之间的竞态泄漏。
#[derive(Default)]
struct StopRegistry {
    capable: HashSet<String>,
    intents: HashMap<String, StopIntent>,
}

static STOP_REGISTRY: OnceLock<Mutex<StopRegistry>> = OnceLock::new();
fn stop_registry() -> &'static Mutex<StopRegistry> {
    STOP_REGISTRY.get_or_init(|| Mutex::new(StopRegistry::default()))
}

/// 登记停止意图：取消永远优先于暂停（收到 `keep_part=false` 时直接覆写为 Cancel）；
/// 对非支持暂停的任务（如上传/目录下载）或已析构任务不写入映射，单锁保证零泄漏。
pub(crate) fn record_stop_intent(task_id: &str, keep_part: bool) {
    if task_id.is_empty() {
        return;
    }
    let mut reg = stop_registry().lock().unwrap_or_else(|e| e.into_inner());
    if !reg.capable.contains(task_id) {
        return;
    }
    if !keep_part {
        reg.intents.insert(task_id.to_string(), StopIntent::Cancel);
    } else {
        reg.intents
            .entry(task_id.to_string())
            .or_insert(StopIntent::Pause);
    }
}

#[cfg(test)]
pub(crate) fn stop_intents_len_for_test() -> usize {
    stop_registry()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .intents
        .len()
}

pub(crate) fn stop_intent_of(task_id: Option<&str>) -> Option<StopIntent> {
    let id = task_id.filter(|s| !s.is_empty())?;
    stop_registry()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .intents
        .get(id)
        .copied()
}

pub(crate) fn is_pause_requested(task_id: Option<&str>) -> bool {
    matches!(stop_intent_of(task_id), Some(StopIntent::Pause))
}

pub(crate) fn clear_stop_intent(task_id: Option<&str>) {
    let Some(id) = task_id.filter(|s| !s.is_empty()) else {
        return;
    };
    let mut reg = stop_registry().lock().unwrap_or_else(|e| e.into_inner());
    reg.capable.remove(id);
    reg.intents.remove(id);
}

pub(crate) struct StopIntentGuard(Option<String>);
impl StopIntentGuard {
    pub(crate) fn new(task_id: Option<&str>) -> Self {
        let owned = task_id.filter(|s| !s.is_empty()).map(ToString::to_string);
        if let Some(ref id) = owned {
            stop_registry()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .capable
                .insert(id.clone());
        }
        Self(owned)
    }
}
impl Drop for StopIntentGuard {
    fn drop(&mut self) {
        clear_stop_intent(self.0.as_deref());
    }
}

/// 内存中维护最近 `TAIL_WINDOW_BYTES`（64 KiB）滚动尾窗，零额外磁盘读计算 `tailSha256`。
#[derive(Debug, Clone)]
pub(crate) struct RollingTail {
    buf: VecDeque<u8>,
}

impl RollingTail {
    pub(crate) fn new() -> Self {
        Self {
            buf: VecDeque::with_capacity(TAIL_WINDOW_BYTES),
        }
    }
    pub(crate) fn clear(&mut self) {
        self.buf.clear();
    }
    pub(crate) fn push(&mut self, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        if bytes.len() >= TAIL_WINDOW_BYTES {
            self.buf.clear();
            self.buf.extend(&bytes[bytes.len() - TAIL_WINDOW_BYTES..]);
            return;
        }
        let overflow = self
            .buf
            .len()
            .saturating_add(bytes.len())
            .saturating_sub(TAIL_WINDOW_BYTES);
        if overflow > 0 {
            self.buf.drain(..overflow);
        }
        self.buf.extend(bytes);
    }
    pub(crate) fn digest(&self) -> (String, u64) {
        let mut hasher = Sha256::new();
        let (a, b) = self.buf.as_slices();
        hasher.update(a);
        hasher.update(b);
        (
            crate::signing::hex(&hasher.finalize()),
            self.buf.len() as u64,
        )
    }
    pub(crate) async fn from_file_prefix(
        file: &mut tokio::fs::File,
        offset: u64,
    ) -> std::io::Result<Self> {
        let len = offset.min(TAIL_WINDOW_BYTES as u64) as usize;
        let mut tail = Self::new();
        if len == 0 {
            return Ok(tail);
        }
        file.seek(std::io::SeekFrom::Start(offset - len as u64))
            .await?;
        let mut raw = vec![0u8; len];
        file.read_exact(&mut raw).await?;
        tail.push(&raw);
        Ok(tail)
    }
}

pub(crate) fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub(crate) fn canonical_parent_dir(path: &Path) -> PathBuf {
    let parent = match path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p,
        _ => Path::new("."),
    };
    if let Ok(canon) = std::fs::canonicalize(parent) {
        return canon;
    }
    let abs = if parent.is_absolute() {
        parent.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|c| c.join(parent))
            .unwrap_or_else(|_| parent.to_path_buf())
    };
    let mut out = PathBuf::new();
    for comp in abs.components() {
        match comp {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// 统一目标路径锁键：规范化父目录（解析相对路径/`.`/符号链接父目录）并按平台大小写语义归一化文件名。
pub(crate) fn normalize_local_key(path: &Path) -> String {
    let parent = canonical_parent_dir(path);
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    let joined = if name.is_empty() {
        parent
    } else {
        parent.join(name)
    };
    let raw = joined.to_string_lossy().to_string();
    #[cfg(windows)]
    {
        raw.replace('/', "\\").to_ascii_lowercase()
    }
    #[cfg(target_os = "macos")]
    {
        raw.to_ascii_lowercase()
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        raw
    }
}

/// 校验 `part_path` 属于 `local_path` 同一规范化父目录下的合法 `.nbpart-*` 私有临时文件名。
pub(crate) fn is_safe_part_for_local(part_path: &Path, local_path: &Path) -> bool {
    if part_path
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return false;
    }
    if canonical_parent_dir(part_path) != canonical_parent_dir(local_path) {
        return false;
    }
    let Some(name) = part_path.file_name().and_then(|s| s.to_str()) else {
        return false;
    };
    name.starts_with('.')
        && name.contains(".nbpart-")
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains('\0')
}

/// 仅删除确认为普通文件的 `.nbpart-*`（不跟随符号链接）。
pub(crate) async fn remove_regular_part_only(part_path: &Path) {
    if let Ok(meta) = tokio::fs::symlink_metadata(part_path).await {
        if meta.file_type().is_file() {
            remove_temp_file(part_path).await;
        }
    }
}

/// 废弃断点时带错误传播的安全删除：
/// - `NotFound` 视为已清理成功；
/// - 非普通文件（如符号链接）不删目标直接返回 `Ok(())` 交由台账移除；
/// - 普通文件删除失败（如权限/占用错误）返回 `Err` 以保留台账条目不丢跟踪。
pub(crate) async fn remove_regular_part_checked(part_path: &Path) -> Result<(), String> {
    match tokio::fs::symlink_metadata(part_path).await {
        Ok(meta) => {
            if !meta.file_type().is_file() {
                return Ok(());
            }
            match tokio::fs::remove_file(part_path).await {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(e) => Err(format!("删除断点临时文件失败: {e}")),
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("检查断点临时文件失败: {e}")),
    }
}

#[cfg(windows)]
fn windows_file_id(file: &std::fs::File) -> std::io::Result<(u32, u32, u32)> {
    use std::os::windows::io::AsRawHandle;
    #[repr(C)]
    struct FileTime {
        low: u32,
        high: u32,
    }
    #[repr(C)]
    struct ByHandleFileInformation {
        file_attributes: u32,
        creation_time: FileTime,
        last_access_time: FileTime,
        last_write_time: FileTime,
        volume_serial_number: u32,
        file_size_high: u32,
        file_size_low: u32,
        number_of_links: u32,
        file_index_high: u32,
        file_index_low: u32,
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetFileInformationByHandle(
            handle: *mut std::ffi::c_void,
            info: *mut ByHandleFileInformation,
        ) -> i32;
    }
    let mut info = std::mem::MaybeUninit::<ByHandleFileInformation>::zeroed();
    let ok = unsafe { GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) };
    if ok == 0 {
        return Err(std::io::Error::last_os_error());
    }
    let info = unsafe { info.assume_init() };
    Ok((
        info.volume_serial_number,
        info.file_index_high,
        info.file_index_low,
    ))
}

/// 已验证 `.nbpart` 句柄的底层文件身份标识（用于发布后 `lstat`/句柄复核，防 TOCTOU 替换）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct PartFileIdentity {
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    #[cfg(windows)]
    win_id: (u32, u32, u32),
}

fn identity_of_open_file(file: &std::fs::File) -> Result<PartFileIdentity, String> {
    let fd_meta = file
        .metadata()
        .map_err(|e| format!("读取本地临时文件句柄元数据失败: {e}"))?;
    if !fd_meta.file_type().is_file() {
        return Err("本地临时文件句柄不是普通文件".into());
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if (fd_meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return Err("本地临时文件为重解析点/符号链接，已拒绝操作".into());
        }
        let win_id = windows_file_id(file).map_err(|e| format!("读取临时文件句柄标识失败: {e}"))?;
        return Ok(PartFileIdentity { win_id });
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Ok(PartFileIdentity {
            dev: fd_meta.dev(),
            ino: fd_meta.ino(),
        })
    }
    #[cfg(not(any(unix, windows)))]
    {
        Ok(PartFileIdentity {})
    }
}

/// 校验路径（不跟随符号链接）与预期 `PartFileIdentity` 指向同一个普通文件。
pub(crate) fn verify_path_matches_identity(
    expected: &PartFileIdentity,
    path: &Path,
    err_mismatch: &str,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        let path_file = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)
            .map_err(|e| format!("复核本地文件路径失败: {e}"))?;
        let path_meta = path_file
            .metadata()
            .map_err(|e| format!("读取本地文件路径元数据失败: {e}"))?;
        if !path_meta.file_type().is_file()
            || (path_meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
        {
            return Err("本地文件路径已被替换为符号链接或非普通文件".into());
        }
        let id_path =
            windows_file_id(&path_file).map_err(|e| format!("读取本地文件路径标识失败: {e}"))?;
        if id_path != expected.win_id {
            return Err(err_mismatch.into());
        }
    }
    let lstat =
        std::fs::symlink_metadata(path).map_err(|e| format!("复核本地文件元数据失败: {e}"))?;
    if !lstat.file_type().is_file() {
        return Err("本地文件路径已被替换为非普通文件".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if (expected.dev, expected.ino) != (lstat.dev(), lstat.ino()) {
            return Err(err_mismatch.into());
        }
    }
    Ok(())
}

/// 校验已打开句柄与路径指向同一个未被替换的普通文件（防止权限修改或发布前 TOCTOU 替换）。
pub(crate) fn verify_open_part_identity(
    file: &std::fs::File,
    part_path: &Path,
) -> Result<PartFileIdentity, String> {
    let id = identity_of_open_file(file)?;
    verify_path_matches_identity(&id, part_path, "本地临时文件在发布前已被外部替换")?;
    Ok(id)
}

/// 统一校验已打开句柄的身份与实际落盘长度，返回文件身份标识供发布后复核。
pub(crate) fn verify_open_part_ready_for_publish(
    file: &std::fs::File,
    part_path: &Path,
    expected_bytes: u64,
) -> Result<PartFileIdentity, String> {
    let id = verify_open_part_identity(file, part_path)?;
    let actual_len = file
        .metadata()
        .map_err(|e| format!("读取本地临时文件长度失败: {e}"))?
        .len();
    if actual_len != expected_bytes {
        return Err(format!(
            "临时文件长度校验失败（预期 {expected_bytes} 字节，实际 {actual_len} 字节）"
        ));
    }
    Ok(id)
}

/// 发布完成后复核最终路径的身份与原始 `open_part` 一致，防止发布窗口内被外部替换的 `.nbpart` 冒充成功。
pub(crate) fn verify_published_path_identity(
    expected: &PartFileIdentity,
    published_path: &Path,
) -> Result<(), String> {
    verify_path_matches_identity(
        expected,
        published_path,
        "发布后的目标文件身份校验失败（临时文件在发布窗口被外部替换）",
    )
}

/// 以 `O_NOFOLLOW`（Windows `FILE_FLAG_OPEN_REPARSE_POINT`）+ 句柄 `fstat` 身份校验安全打开已有 `.nbpart` 普通文件。
pub(crate) async fn open_regular_part_nofollow(
    part_path: &Path,
) -> Result<(tokio::fs::File, u64), String> {
    let lstat = tokio::fs::symlink_metadata(part_path)
        .await
        .map_err(|_| "本地断点文件不存在，已从头重新下载".to_string())?;
    if !lstat.file_type().is_file() {
        return Err("本地断点路径不是普通文件，已拒绝复用并从头重新下载".into());
    }
    let path_owned = part_path.to_path_buf();
    let std_file = tokio::task::spawn_blocking(move || -> std::io::Result<std::fs::File> {
        let mut opts = std::fs::OpenOptions::new();
        opts.read(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            #[cfg(target_os = "macos")]
            const O_NOFOLLOW: i32 = 0x0100;
            #[cfg(all(target_os = "linux", any(target_arch = "aarch64", target_arch = "arm")))]
            const O_NOFOLLOW: i32 = 0o100000;
            #[cfg(all(
                target_os = "linux",
                not(any(target_arch = "aarch64", target_arch = "arm"))
            ))]
            const O_NOFOLLOW: i32 = 0o400000;
            #[cfg(all(unix, not(any(target_os = "linux", target_os = "macos"))))]
            const O_NOFOLLOW: i32 = 0x0100;
            opts.custom_flags(O_NOFOLLOW);
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
            opts.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
        }
        opts.open(&path_owned)
    })
    .await
    .map_err(|e| format!("打开本地断点文件失败: {e}"))?
    .map_err(|_| "本地断点路径为符号链接或无法安全打开，已拒绝复用并从头重新下载".to_string())?;
    let file = tokio::fs::File::from_std(std_file);
    let fd_meta = file
        .metadata()
        .await
        .map_err(|_| "读取本地断点文件句柄元数据失败，已从头重新下载".to_string())?;
    if !fd_meta.file_type().is_file() {
        return Err("本地断点路径不是普通文件，已拒绝复用并从头重新下载".into());
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if (fd_meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return Err("本地断点路径为重解析点/符号链接，已拒绝复用并从头重新下载".into());
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if (fd_meta.dev(), fd_meta.ino()) != (lstat.dev(), lstat.ino()) {
            return Err("本地断点文件在打开期间被替换，已拒绝复用并从头重新下载".into());
        }
    }
    Ok((file, fd_meta.len()))
}

/// 远端尾窗切片读取的类型化错误（区分瞬时传输错误与确定性 SFTP 状态错）。
#[derive(Debug)]
pub(crate) enum RemoteSliceError {
    Transient(String),
    Other(String),
}

impl RemoteSliceError {
    pub(crate) fn message(self) -> String {
        match self {
            Self::Transient(m) | Self::Other(m) => m,
        }
    }
}

pub(crate) fn is_typed_transient_sftp_err(err: &russh_sftp::client::error::Error) -> bool {
    match err {
        russh_sftp::client::error::Error::Timeout | russh_sftp::client::error::Error::IO(_) => true,
        other => {
            let msg = other.to_string();
            crate::sftp::is_channel_dead_error(&msg)
                || crate::sftp::download_pipeline::is_transient_transport_error(&msg)
        }
    }
}

fn map_slice_err(err: russh_sftp::client::error::Error) -> RemoteSliceError {
    let transient = is_typed_transient_sftp_err(&err);
    let msg = err.to_string();
    if transient {
        RemoteSliceError::Transient(msg)
    } else {
        RemoteSliceError::Other(msg)
    }
}

/// 读取远端指定偏移的精确切片（最多 64 KiB，循环兼容服务端短读；遇 `StatusCode::Eof` 视作截断短切片返回 `Ok(out)`）。
pub(crate) async fn read_remote_slice(
    sftp: &russh_sftp::client::SftpSession,
    remote_path: &str,
    start: u64,
    len: usize,
) -> Result<Vec<u8>, RemoteSliceError> {
    if len == 0 {
        return Ok(Vec::new());
    }
    let handle = sftp
        .open_read_handle(remote_path)
        .await
        .map_err(map_slice_err)?;
    let timeout_secs = sftp.timeout_secs();
    let max_chunk = sftp.max_read_len().min(TAIL_WINDOW_BYTES).max(1);
    let mut out = Vec::with_capacity(len);
    let mut pos = start;
    let res = async {
        while out.len() < len {
            let want = (len - out.len()).min(max_chunk) as u32;
            let pending = sftp
                .read_nowait(&handle, pos, want)
                .map_err(map_slice_err)?;
            match pending.recv(timeout_secs).await {
                Ok(data) => {
                    if data.data.is_empty() {
                        break;
                    }
                    let take = data.data.len().min(len - out.len());
                    pos += take as u64;
                    out.extend_from_slice(&data.data[..take]);
                }
                Err(russh_sftp::client::error::Error::Status(s))
                    if s.status_code == StatusCode::Eof =>
                {
                    break;
                }
                Err(e) => return Err(map_slice_err(e)),
            }
        }
        Ok(out)
    }
    .await;
    sftp.close_handle_nowait(handle);
    res
}
