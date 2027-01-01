//! 会话日志(J1/J2):后台线程异步写入。
//!
//! 0.5.0 起日志格式分两种(设置 settings.sessionLog.format):
//! - `text`(默认):纯文本 —— 转义序列还原成屏幕上看到的行(单行编辑、`\r`
//!   进度条),颜色/窗口标题等装饰丢弃,每个非空行行首带 `[hh:mm:ss]`(该行
//!   结束的时刻),全屏程序折叠为进出两行标记。
//! - `raw`:原始终端流原样落盘,可用 `cat`/`less -R` 回放,不加时间戳。
//!
//! 日志属于会话而非某一次连接:断开只写标记(数据泵侧),重连续录同一个文件;
//! 停止时机只有用户操作、关闭会话与应用退出。写线程是唯一持有"当前行"状态的
//! 地方,数据泵只把数据和接收时间入队;队列积压超过字节上限时丢弃新数据并在
//! 追上后于日志里标注,不再因队列满而永久停止。

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};

use chrono::{DateTime, Local};

mod cast;
mod text_fmt;
mod worker;

#[cfg(test)]
mod tests;
#[cfg(test)]
mod tests_cast;

pub use cast::*;
use worker::Worker;

type LogError = Arc<Mutex<Option<String>>>;

/// 队列积压字节上限:超过即丢弃新数据(磁盘写入跟不上时宁可丢,不能卡住
/// 终端输出的热路径,也不能无声停录)。
const MAX_QUEUED_BYTES: usize = 16 * 1024 * 1024;
/// 单行截断列数:没有换行的超大输出按此切行,避免内存无界。
const MAX_COLS: usize = 16 * 1024;
/// 半截转义序列的暂存上限(跨数据块拼接用)。
const MAX_PENDING: usize = 4096;

fn fail_once(error: &LogError, message: String) -> bool {
    let mut error = error.lock().unwrap_or_else(|e| e.into_inner());
    if error.is_some() {
        return false;
    }
    *error = Some(message);
    true
}

// ===== 文件命名 =====

/// 主机名 → 文件名标签:保留字母数字(含中文)、`.`、`-`、`_`,其余换成 `_`,
/// 连续 `_` 合并,截到 60 个字符;为空时用 `session`。
pub fn sanitize_label(raw: &str) -> String {
    let mut out = String::new();
    for c in raw.chars() {
        let c = if c.is_alphanumeric() || c == '.' || c == '-' || c == '_' {
            c
        } else {
            '_'
        };
        if c == '_' && out.ends_with('_') {
            continue;
        }
        out.push(c);
        if out.chars().count() >= 60 {
            break;
        }
    }
    let trimmed = out.trim_matches('_').to_string();
    if trimmed.is_empty() {
        "session".into()
    } else {
        trimmed
    }
}

/// 在 dir 下找第一个不存在的 `{label}_{stamp}[_N].log`,不覆盖已有文件。
/// 并发场景由调用方的 create_new 兜底:仍撞名则继续顺延。
pub fn next_log_file(dir: &Path, label: &str, stamp: &str) -> PathBuf {
    next_log_file_ext(dir, label, stamp, "log")
}

/// 同 `next_log_file`,但可指定扩展名(`.log` / `.cast`)。asccicast 录像用 `.cast`。
pub fn next_log_file_ext(dir: &Path, label: &str, stamp: &str, ext: &str) -> PathBuf {
    let base = dir.join(format!("{}_{}.{}", label, stamp, ext));
    if !base.exists() {
        return base;
    }
    for n in 2..1000 {
        let p = dir.join(format!("{}_{}_{}.{}", label, stamp, n, ext));
        if !p.exists() {
            return p;
        }
    }
    dir.join(format!(
        "{}_{}_{}.{}",
        label,
        stamp,
        uuid::Uuid::new_v4(),
        ext
    ))
}

/// 常见文件系统错误转成用户能懂的说法;其余保留系统原文。
pub fn friendly_io_error(error: &std::io::Error) -> String {
    match error.kind() {
        std::io::ErrorKind::PermissionDenied => "权限不足".into(),
        std::io::ErrorKind::StorageFull => "磁盘空间不足".into(),
        std::io::ErrorKind::ReadOnlyFilesystem => "只读文件系统".into(),
        std::io::ErrorKind::NotFound => "路径不存在".into(),
        _ => error.to_string(),
    }
}

/// 建日志文件(exclusive create,Unix 上 0600)。目标已存在时按 `_2`、`_3` 顺延,
/// 绝不覆盖。返回最终路径与文件句柄。
pub fn open_log_file(
    dir: &Path,
    label: &str,
    stamp: &str,
) -> std::io::Result<(PathBuf, std::fs::File)> {
    open_log_file_ext(dir, label, stamp, "log")
}

/// 同 `open_log_file`,可指定扩展名。撞名按 `_2`、`_3` 顺延,绝不覆盖。
pub fn open_log_file_ext(
    dir: &Path,
    label: &str,
    stamp: &str,
    ext: &str,
) -> std::io::Result<(PathBuf, std::fs::File)> {
    let mut candidate = next_log_file_ext(dir, label, stamp, ext);
    loop {
        let mut options = std::fs::OpenOptions::new();
        options.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        match options.open(&candidate) {
            Ok(handle) => return Ok((candidate, handle)),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                candidate =
                    next_log_file_ext(&candidate.parent().unwrap_or(dir), label, stamp, ext);
            }
            Err(error) => return Err(error),
        }
    }
}

// ===== 消息模型 =====

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum LogFormat {
    Text,
    Raw,
    Cast,
}

/// 缺省录制格式:cast(Asciicast 录像,回放器可直接播放)。
/// config 默认值、设置页显示与 `log:start` 的缺省回落必须同口径 ——
/// 否则会出现"设置页显示 cast、手动录制却落盘 .log 纯文本"。
pub const DEFAULT_FORMAT: &str = "cast";

impl LogFormat {
    pub fn parse(value: &str) -> Self {
        match value {
            "raw" => Self::Raw,
            "text" => Self::Text,
            // "cast" 以及未知/缺失值一律回落到默认 cast(与 DEFAULT_FORMAT 同口径)
            _ => Self::Cast,
        }
    }

    /// 日志文件扩展名:cast 录像为 `.cast`,其余仍是 `.log`。
    pub fn extension(&self) -> &'static str {
        match self {
            Self::Cast => "cast",
            _ => "log",
        }
    }

    /// 反向映射:`text` / `raw` / `cast`。`log:start|stop|status` 的返回体与
    /// `log:state` 事件都带它,前端据此判断停止后能否「立即回放」(只有 cast 能播);
    /// 状态栏徽标文案不随格式分叉,统一是「录制中」。
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Raw => "raw",
            Self::Cast => "cast",
        }
    }
}

/// 会话事件:标记行(断开/重连等)与结束行(停止原因 + 已记录大小)。
pub enum LogEvent {
    Marker { text: String },
    Stopped { reason: String },
}

pub enum LogMsg {
    /// 文件头(主机信息 + 初始终端尺寸),必须是发往该日志的第一条消息。
    Header {
        name: String,
        userhost: String,
        cols: u32,
        rows: u32,
    },
    /// 开始记录前屏幕上已有的内容(无时间戳,前后带分隔标记)。
    Preamble { lines: Vec<String> },
    /// 数据泵收到的一块输出,带接收时刻。
    Data { at: DateTime<Local>, text: String },
    /// 终端尺寸变化(cast 录像写 `r` 事件,其余格式忽略)。
    Resize {
        at: DateTime<Local>,
        cols: u32,
        rows: u32,
    },
    Event {
        at: DateTime<Local>,
        event: LogEvent,
    },
    #[cfg(test)]
    Pause {
        entered: mpsc::SyncSender<()>,
        release: mpsc::Receiver<()>,
    },
}

impl LogMsg {
    fn wire_len(&self) -> usize {
        match self {
            LogMsg::Header { name, userhost, .. } => name.len() + userhost.len() + 160,
            LogMsg::Preamble { lines } => lines.iter().map(|l| l.len() + 1).sum::<usize>() + 120,
            LogMsg::Data { text, .. } => text.len(),
            LogMsg::Resize { .. } => 80,
            LogMsg::Event { event, .. } => match event {
                LogEvent::Marker { text } => text.len() + 40,
                LogEvent::Stopped { reason } => reason.len() + 80,
            },
            #[cfg(test)]
            LogMsg::Pause { .. } => 0,
        }
    }
}

/// record() 的失败语义:Dropped = 积压超限被丢弃(日志仍在录,前端提示一次),
/// Fatal = 写线程/队列故障(已停止)。
#[derive(Debug)]
pub enum RecordError {
    Dropped,
    Fatal(String),
}

pub struct LogEntry {
    pub file: PathBuf,
    pub format: LogFormat,
    sender: Mutex<Option<mpsc::SyncSender<LogMsg>>>,
    worker: Mutex<Option<std::thread::JoinHandle<()>>>,
    error: LogError,
    bytes: Arc<AtomicU64>,
    /// 见 mark_connected:初值 = 日志是否开在已连接的会话上
    ever_connected: AtomicBool,
    /// 连接即录:连接失败/取消时据此判断是否删除空文件（仅在写线程真正处理后置位）
    has_content: Arc<AtomicBool>,
    /// 已有正文/前置屏幕内容成功入队（早于写线程消费），供重连复用判定避免拆分录制
    content_enqueued: AtomicBool,
    /// 自动录制的待决归属令牌：0 表示非待决（手动/已提交/已被新代接管），
    /// 非 0 表示仍由对应建连尝试独占，用于在 `state.logs` 临界区内精确核验归属。
    pending_owner: AtomicU64,
    /// 本条录制最近一次状态迁移的单调序号（在 `state.logs` 临界区内分配）
    state_seq: AtomicU64,
    queued: Arc<AtomicU64>,
    dropped: Arc<AtomicU64>,
    drop_notified: AtomicBool,
}

impl LogEntry {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        file: PathBuf,
        handle: std::fs::File,
        format: LogFormat,
        timestamps: bool,
        alt_screen: bool,
        connected_at_start: bool,
        on_error: impl Fn(String) + Send + 'static,
    ) -> Result<Arc<Self>, String> {
        let (sender, receiver) = mpsc::sync_channel::<LogMsg>(4096);
        let error = Arc::new(Mutex::new(None));
        let worker_error = error.clone();
        let queued = Arc::new(AtomicU64::new(0));
        let dropped = Arc::new(AtomicU64::new(0));
        let has_content = Arc::new(AtomicBool::new(false));
        let bytes = Arc::new(AtomicU64::new(0));
        let worker = Worker::new(
            handle,
            format,
            timestamps,
            alt_screen,
            queued.clone(),
            dropped.clone(),
            has_content.clone(),
            worker_error,
            Box::new(on_error),
        );
        let handle = worker
            .spawn(receiver)
            .map_err(|error| format!("日志线程启动失败：{}", error))?;
        Ok(Arc::new(Self {
            file,
            format,
            sender: Mutex::new(Some(sender)),
            worker: Mutex::new(Some(handle)),
            error,
            bytes,
            ever_connected: AtomicBool::new(connected_at_start),
            has_content,
            content_enqueued: AtomicBool::new(false),
            pending_owner: AtomicU64::new(0),
            state_seq: AtomicU64::new(0),
            queued,
            dropped,
            drop_notified: AtomicBool::new(false),
        }))
    }

    pub fn active(&self) -> bool {
        let failed = self
            .error
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some();
        !failed
            && self
                .sender
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_some()
    }

    pub fn bytes(&self) -> u64 {
        self.bytes.load(Ordering::Relaxed)
    }

    pub fn name(&self) -> String {
        self.file
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default()
    }

    /// 连接成功时调用:返回置位前的值 —— true 表示这是重连续录。
    pub fn mark_connected(&self) -> bool {
        self.ever_connected.swap(true, Ordering::Relaxed)
    }

    pub fn has_content(&self) -> bool {
        self.has_content.load(Ordering::Acquire)
    }

    /// 是否已有内容被写线程处理或已成功入队等待写线程排空。
    pub fn has_content_or_queued(&self) -> bool {
        self.has_content.load(Ordering::Acquire) || self.content_enqueued.load(Ordering::Acquire)
    }

    /// 记录最近一次在 `state.logs` 临界区内分配的状态事件序号。
    pub fn set_seq(&self, seq: u64) {
        self.state_seq.store(seq, Ordering::Release);
    }

    /// 读取当前条目的最新状态事件序号。
    pub fn seq(&self) -> u64 {
        self.state_seq.load(Ordering::Acquire)
    }

    /// 登记自动录制的待决归属令牌（非 0）。
    pub fn set_pending_owner(&self, owner: u64) {
        self.pending_owner.store(owner, Ordering::Release);
    }

    /// 是否仍为尚未提交/未被接管的待决自动录制。
    pub fn is_pending_auto(&self) -> bool {
        self.pending_owner.load(Ordering::Acquire) != 0
    }

    /// 仅当当前待决归属仍等于 `owner` 时才清零，避免误清已移交的归属或重复释放。
    pub fn release_pending_owner(&self, owner: u64) -> bool {
        if owner == 0 {
            return false;
        }
        self.pending_owner
            .compare_exchange(owner, 0, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
    }

    /// 复用已有待决录制时在临界区内清除旧归属，使旧建连的失败/取消清理立即失效。
    pub fn clear_pending_owner(&self) {
        self.pending_owner.store(0, Ordering::Release);
    }

    /// 仅测试用：把写线程确定性地暂停在队列当前点，用于复现「输出已排队但写线程尚未消费」时序。
    #[cfg(test)]
    pub(crate) fn pause_worker(&self) -> (mpsc::Receiver<()>, mpsc::SyncSender<()>) {
        let (entered_tx, entered_rx) = mpsc::sync_channel(1);
        let (release_tx, release_rx) = mpsc::sync_channel(1);
        let _ = self.send(LogMsg::Pause {
            entered: entered_tx,
            release: release_rx,
        });
        (entered_rx, release_tx)
    }

    fn send(&self, msg: LogMsg) -> Result<(), RecordError> {
        let failed = self
            .error
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some();
        if failed {
            self.sender.lock().unwrap_or_else(|e| e.into_inner()).take();
            return Ok(());
        }
        let is_content = matches!(msg, LogMsg::Data { .. } | LogMsg::Preamble { .. });
        let len = msg.wire_len();
        if self.queued.load(Ordering::Relaxed) + len as u64 > MAX_QUEUED_BYTES as u64 {
            return self.note_drop(len);
        }
        let mut guard = self.sender.lock().unwrap_or_else(|e| e.into_inner());
        let Some(sender) = guard.as_ref() else {
            return Ok(());
        };
        match sender.try_send(msg) {
            Ok(()) => {
                if is_content {
                    self.content_enqueued.store(true, Ordering::Release);
                }
                self.queued.fetch_add(len as u64, Ordering::Relaxed);
                Ok(())
            }
            Err(mpsc::TrySendError::Full(_)) => self.note_drop(len),
            Err(mpsc::TrySendError::Disconnected(_)) => {
                // Closing the queue lets the worker drain accepted data and exit.
                guard.take();
                let message = "日志队列不可用，已停止记录".to_string();
                let first = fail_once(&self.error, message.clone());
                if first {
                    Err(RecordError::Fatal(message))
                } else {
                    Ok(())
                }
            }
        }
    }

    fn note_drop(&self, len: usize) -> Result<(), RecordError> {
        self.dropped.fetch_add(len as u64, Ordering::Relaxed);
        if !self.drop_notified.swap(true, Ordering::Relaxed) {
            Err(RecordError::Dropped)
        } else {
            Ok(())
        }
    }

    /// 一块终端输出(at = 数据泵接收时刻)。
    pub fn record(&self, at: DateTime<Local>, data: &str) -> Result<(), RecordError> {
        self.send(LogMsg::Data {
            at,
            text: data.to_string(),
        })?;
        self.bytes.fetch_add(data.len() as u64, Ordering::Relaxed);
        Ok(())
    }

    /// 会话事件(已重新连接/连接已断开/已手动断开):独立标记行。
    pub fn event_marker(&self, text: &str) -> Result<(), RecordError> {
        self.send(LogMsg::Event {
            at: Local::now(),
            event: LogEvent::Marker {
                text: text.to_string(),
            },
        })?;
        self.bytes
            .fetch_add(text.len() as u64 + 40, Ordering::Relaxed);
        Ok(())
    }

    /// 文件头:必须是发往该日志的第一条消息(在插入会话表之前发送)。
    pub fn push_header(&self, name: &str, userhost: &str, cols: u32, rows: u32) {
        let _ = self.send(LogMsg::Header {
            name: name.to_string(),
            userhost: userhost.to_string(),
            cols,
            rows,
        });
    }

    /// 终端尺寸变化(cast 录像写 `r` 事件;其余格式写线程内忽略)。
    pub fn record_resize(&self, cols: u32, rows: u32) {
        let _ = self.send(LogMsg::Resize {
            at: Local::now(),
            cols,
            rows,
        });
        self.bytes.fetch_add(20, Ordering::Relaxed);
    }

    /// 开始记录前屏幕上已有的内容。
    pub fn set_preamble(&self, lines: Vec<String>) {
        if lines.is_empty() {
            return;
        }
        let n: usize = lines.iter().map(|l| l.len() + 1).sum();
        let _ = self.send(LogMsg::Preamble { lines });
        self.bytes.fetch_add(n as u64, Ordering::Relaxed);
    }

    /// 停止:先写结束标记(注明原因),再关闭队列并等待写线程排空。
    pub fn stop(&self, reason: &str) -> Result<(), String> {
        let _ = self.send(LogMsg::Event {
            at: Local::now(),
            event: LogEvent::Stopped {
                reason: reason.to_string(),
            },
        });
        self.sender.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some(worker) = self.worker.lock().unwrap_or_else(|e| e.into_inner()).take() {
            if worker.join().is_err() {
                fail_once(&self.error, "日志线程异常退出".into());
            }
        }
        match self.error.lock().unwrap_or_else(|e| e.into_inner()).clone() {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }
}

impl Drop for LogEntry {
    fn drop(&mut self) {
        self.sender
            .get_mut()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if let Some(worker) = self
            .worker
            .get_mut()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            let _ = worker.join();
        }
    }
}
