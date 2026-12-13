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

use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};

use chrono::{DateTime, Local};

type LogError = Arc<Mutex<Option<String>>>;

/// 队列积压字节上限:超过即丢弃新数据(磁盘写入跟不上时宁可丢,不能卡住
/// 终端输出的热路径,也不能无声停录)。
const MAX_QUEUED_BYTES: usize = 16 * 1024 * 1024;
/// 单行截断列数:没有换行的超大输出按此切行,避免内存无界。
const MAX_COLS: usize = 16 * 1024;
/// 半截转义序列的暂存上限(跨数据块拼接用)。
const MAX_PENDING: usize = 4096;

fn fail_once(error: &LogError, message: String) -> bool {
    let mut error = error.lock().unwrap();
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

// ===== 纯文本格式化器 =====

#[derive(Clone, Copy, PartialEq)]
enum Cell {
    /// 一个可见字符(宽字符占头格,尾格记 Tail)
    Ch(char),
    Tail,
    Blank,
}

/// 简化显示宽度:CJK/全角/常见 emoji 记 2 列,其余记 1 列。日志还原只求可读,
/// 不追求完整的 Unicode 宽度表。
fn char_width(c: char) -> usize {
    let cp = c as u32;
    if cp == 0 {
        return 0;
    }
    let wide = matches!(cp,
        0x1100..=0x115F
        | 0x2E80..=0x303E
        | 0x3041..=0x33FF
        | 0x3400..=0x4DBF
        | 0x4E00..=0x9FFF
        | 0xA000..=0xA4CF
        | 0xA960..=0xA97F
        | 0xAC00..=0xD7A3
        | 0xF900..=0xFAFF
        | 0xFE10..=0xFE19
        | 0xFE30..=0xFE6F
        | 0xFF00..=0xFF60
        | 0xFFE0..=0xFFE6
        | 0x1F300..=0x1F64F
        | 0x1F680..=0x1F6FF
        | 0x1F900..=0x1F9FF
        | 0x20000..=0x2FFFD
        | 0x30000..=0x3FFFD
    );
    if wide {
        2
    } else {
        1
    }
}

/// OSC/DCS/SOS/PM/APC 字符串的结束(BEL 或 ST)位置;未结束返回 None。
fn find_string_end(chars: &[char], from: usize, bel: bool) -> Option<usize> {
    let mut j = from;
    while j < chars.len() {
        if bel && chars[j] == '\x07' {
            return Some(j + 1);
        }
        if chars[j] == '\x1b' {
            return if chars.get(j + 1) == Some(&'\\') {
                Some(j + 2)
            } else {
                Some(j)
            };
        }
        j += 1;
    }
    None
}

/// 从 iTerm IIP 的 OSC 头还原一行可读替代文本,如 `[图片 compare.png · 1240B]`。
/// 只解析头部字段,不碰后面的 base64 正文(它就是不能落盘的东西)。
/// 非 IIP 序列返回 None。缺失字段相应省略。
fn iip_placeholder(seq: &str) -> Option<String> {
    let rest = seq.strip_prefix("\x1b]1337;File=")?;
    let header = rest.split(':').next().unwrap_or(rest);
    let mut name: Option<String> = None;
    let mut size: Option<&str> = None;
    for field in header.split(';') {
        if let Some(v) = field.strip_prefix("name=") {
            use base64::Engine;
            if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(v) {
                if let Ok(s) = String::from_utf8(bytes) {
                    let s = sanitize_label(&s);
                    if !s.is_empty() {
                        name = Some(s);
                    }
                }
            }
        } else if let Some(v) = field.strip_prefix("size=") {
            if v.chars().all(|c| c.is_ascii_digit()) && !v.is_empty() {
                size = Some(v);
            }
        }
    }
    let mut note = String::from("[图片");
    if let Some(n) = name {
        note.push(' ');
        note.push_str(&n);
    }
    if let Some(s) = size {
        note.push_str(&format!(" · {}B", s));
    }
    note.push(']');
    Some(note)
}

/// raw 模式的相同问题:原始流原样落盘,内联图片的 base64 会让文件暴涨几十倍。
/// 保留转义序列本身(仍可 cat / less -R 回放),只把超长的私有序列载荷换成
/// 可读占位符。判定与文案复用 TextFormatter 的同名辅助函数,避免两处漂移。
pub(crate) struct RawFilter {
    /// 攒住的私有序列头部:等到终止符(=短序列,原样写出)或超限(=吞弃)
    pending: String,
    /// 已判定超长:丢弃到终止符为止
    discarding: bool,
}

impl RawFilter {
    pub(crate) fn new() -> Self {
        Self {
            pending: String::new(),
            discarding: false,
        }
    }

    pub(crate) fn feed(&mut self, text: &str, out: &mut String) {
        for c in text.chars() {
            if self.discarding {
                if c == '\x07' {
                    self.discarding = false;
                } else if c == '\x1b' {
                    // ST 的 ESC 交回正常路径判定(它可能是下一条序列的起点)
                    self.discarding = false;
                    self.pending.push(c);
                }
                continue;
            }
            if self.pending.is_empty() {
                if c == '\x1b' {
                    self.pending.push(c);
                } else {
                    out.push(c);
                }
                continue;
            }
            self.pending.push(c);
            // 只有 OSC(ESC ])与 DCS(ESC P)可能超长;其余序列(CSI/SS3/两字节)
            // 原样立即写出,保持 raw 的字节语义,也避免无谓缓冲。
            let second = self.pending.chars().nth(1);
            if !matches!(second, Some(']') | Some('P')) {
                out.push_str(&self.pending);
                self.pending.clear();
                continue;
            }
            let chars: Vec<char> = self.pending.chars().collect();
            if let Some(end) = find_string_end(&chars, 1, true) {
                out.extend(chars[..end].iter());
                self.pending.clear();
                continue;
            }
            if chars.len() > MAX_PENDING {
                match iip_placeholder(&self.pending) {
                    Some(note) => out.push_str(&note),
                    None => out.push_str("[超长序列已省略]"),
                }
                self.pending.clear();
                self.discarding = true;
            }
        }
    }

    /// 收尾:把攒着没超限的头部原样写出(断开/停止时调用)
    pub(crate) fn flush(&mut self, out: &mut String) {
        if !self.pending.is_empty() {
            out.push_str(&self.pending);
            self.pending.clear();
        }
    }
}

pub(crate) struct TextFormatter {
    cells: Vec<Cell>,
    col: usize,
    /// 跨数据块拼接的半截转义序列
    pending: String,
    /// 正在吞弃的超长 OSC/DCS 私有序列(内联图片等):只等终止符,内容全部丢弃
    discarding: bool,
    alt_screen: bool,
    last_date: Option<chrono::NaiveDate>,
    timestamps: bool,
}

impl TextFormatter {
    pub(crate) fn new(timestamps: bool, alt_screen: bool) -> Self {
        Self {
            cells: Vec::new(),
            col: 0,
            pending: String::new(),
            discarding: false,
            alt_screen,
            last_date: None,
            timestamps,
        }
    }

    /// 喂入一块输出(at = 接收时刻),把已完成的行追加到 out;残行留在状态里,
    /// 由下一条数据或事件(断开/停止)收尾。
    pub(crate) fn feed(&mut self, at: DateTime<Local>, text: &str, out: &mut String) {
        for c in text.chars() {
            if self.discarding {
                // 已判定丢弃的超长私有序列:只找终止符(BEL 或 ST)。
                // ESC 交回 pending 走常规两字节序列判定,避免把 ST 的 '\' 当正文。
                if c == '\x07' {
                    self.discarding = false;
                } else if c == '\x1b' {
                    self.discarding = false;
                    self.pending.push(c);
                }
                continue;
            }
            if !self.pending.is_empty() {
                self.feed_pending(c, at, out);
                continue;
            }
            match c {
                '\x1b' => self.pending.push(c),
                // 备用屏幕内容不记录;只有转义路径能退出
                _ if self.alt_screen => {}
                '\n' | '\x0b' | '\x0c' => self.flush_line(at, out, true),
                '\r' => self.col = 0,
                '\x08' => self.col = self.col.saturating_sub(1),
                '\t' => self.col = (self.col / 8 + 1) * 8,
                c if (c as u32) < 0x20 || (c as u32) == 0x7f => {}
                c => self.print(c),
            }
            if self.col >= MAX_COLS {
                self.flush_line(at, out, false);
            }
        }
    }

    /// 结束当前行。allow_blank:显式换行时空行也要落盘(保留段落结构);
    /// 光标移动/事件收尾的空行不落盘。
    fn flush_line(&mut self, at: DateTime<Local>, out: &mut String, allow_blank: bool) {
        while let Some(last) = self.cells.last() {
            if matches!(last, Cell::Ch(_)) {
                break;
            }
            self.cells.pop();
        }
        let has_content = self
            .cells
            .iter()
            .any(|c| matches!(c, Cell::Ch(x) if !x.is_whitespace()));
        if has_content {
            let date = at.date_naive();
            // 日期标记只在跨天时插入;首行日期写在文件头里
            match self.last_date {
                Some(d) if d != date => {
                    out.push_str(&format!("----- {} -----\n", at.format("%Y-%m-%d")));
                    self.last_date = Some(date);
                }
                None => self.last_date = Some(date),
                _ => {}
            }
            if self.timestamps {
                out.push_str(&format!("[{}] ", at.format("%H:%M:%S")));
            }
            let mut line = String::new();
            let mut i = 0;
            while i < self.cells.len() {
                match self.cells[i] {
                    Cell::Ch(c) => {
                        line.push(c);
                        i += if char_width(c) == 2 { 2 } else { 1 };
                    }
                    // 宽字符尾巴或空洞:渲染为空格
                    _ => {
                        line.push(' ');
                        i += 1;
                    }
                }
            }
            out.push_str(line.trim_end());
            out.push('\n');
        } else if allow_blank {
            out.push('\n');
        }
        self.cells.clear();
        self.col = 0;
    }

    fn print(&mut self, c: char) {
        let w = char_width(c);
        if w == 0 {
            return;
        }
        while self.cells.len() < self.col {
            self.cells.push(Cell::Blank);
        }
        // 覆盖宽字符尾巴时,把它的头一并清掉,避免渲染错位
        if self.cells.len() > self.col && self.cells[self.col] == Cell::Tail && self.col > 0 {
            self.cells[self.col - 1] = Cell::Blank;
        }
        let need = self.col + w;
        while self.cells.len() < need {
            self.cells.push(Cell::Blank);
        }
        self.cells[self.col] = Cell::Ch(c);
        for i in self.col + 1..need {
            self.cells[i] = if w == 2 && i == self.col + 1 {
                Cell::Tail
            } else {
                Cell::Blank
            };
        }
        self.col += w;
    }

    fn feed_pending(&mut self, c: char, at: DateTime<Local>, out: &mut String) {
        self.pending.push(c);
        if self.pending.chars().count() > MAX_PENDING {
            // 超长私有序列(典型:内联图片的 base64)不能继续缓冲,也不能让
            // 剩余字符按正文落盘 —— 那会把几十万字符的 base64 写进日志文件。
            // 改为:写一行可读占位符,然后吞弃到终止符。
            if let Some(note) = iip_placeholder(&self.pending) {
                for ch in note.chars() {
                    self.print(ch);
                }
            }
            let is_private = self.pending.starts_with("\x1b]") || self.pending.starts_with("\x1bP");
            self.pending.clear();
            self.discarding = is_private;
            return;
        }
        let chars: Vec<char> = self.pending.chars().collect();
        match chars.get(1) {
            None => {}
            Some('[') => {
                // CSI:参数 0x30-0x3F,中间字节 0x20-0x2F,终结符 0x40-0x7E
                let mut j = 2;
                while j < chars.len() && ('\x30'..='\x3f').contains(&chars[j]) {
                    j += 1;
                }
                while j < chars.len() && ('\x20'..='\x2f').contains(&chars[j]) {
                    j += 1;
                }
                if j < chars.len() {
                    self.pending.clear();
                    if ('\x40'..='\x7e').contains(&chars[j]) {
                        let params: String = chars[2..j].iter().collect();
                        self.handle_csi(&params, chars[j], at, out);
                    }
                }
            }
            Some(']') => {
                if find_string_end(&chars, 2, true).is_some() {
                    self.pending.clear();
                }
            }
            Some('P' | 'X' | '^' | '_') => {
                if find_string_end(&chars, 2, false).is_some() {
                    self.pending.clear();
                }
            }
            Some(c2) => {
                // 两字节序列(ESC 7)或带中间字节的序列(ESC ( B)
                if ('\x20'..='\x2f').contains(c2) {
                    let mut j = 2;
                    while j < chars.len() && ('\x20'..='\x2f').contains(&chars[j]) {
                        j += 1;
                    }
                    if j < chars.len() {
                        self.pending.clear();
                    }
                } else {
                    self.pending.clear();
                }
            }
        }
    }

    fn handle_csi(&mut self, params: &str, final_ch: char, at: DateTime<Local>, out: &mut String) {
        let param = |idx: usize| -> usize {
            params
                .trim_start_matches('?')
                .split(&[';', ':'][..])
                .nth(idx)
                .and_then(|s| s.parse::<usize>().ok())
                .unwrap_or(0)
        };
        let count = || {
            let v = param(0);
            if v == 0 {
                1
            } else {
                v
            }
        };
        match final_ch {
            'h' | 'l' => {
                // 备用屏幕:smcup/rmcup(?47 / ?1047 / ?1049)
                if params
                    .trim_start_matches('?')
                    .split(';')
                    .any(|s| matches!(s, "1049" | "1047" | "47"))
                {
                    let entering = final_ch == 'h';
                    if entering != self.alt_screen {
                        self.flush_line(at, out, false);
                        out.push_str(if entering {
                            "----- 进入全屏程序，界面内容不记录 -----\n"
                        } else {
                            "----- 全屏程序已退出 -----\n"
                        });
                        self.alt_screen = entering;
                    }
                }
            }
            _ if self.alt_screen => {}
            'K' => {
                let len = self.cells.len();
                match param(0) {
                    0 => {
                        for i in self.col.min(len)..len {
                            self.cells[i] = Cell::Blank;
                        }
                    }
                    1 => {
                        if len > 0 {
                            for i in 0..=self.col.min(len - 1) {
                                self.cells[i] = Cell::Blank;
                            }
                        }
                    }
                    _ => self.cells.clear(),
                }
            }
            'J' => {
                self.flush_line(at, out, false);
                if param(0) != 1 {
                    self.cells.clear();
                    self.col = 0;
                }
            }
            'C' => self.col += count(),
            'D' => self.col = self.col.saturating_sub(count()),
            'G' | '`' => self.col = param(0).saturating_sub(1),
            // 跨行移动不做多行还原:先结束当前行(已知限制,原始模式兜底)
            'A' | 'B' | 'H' | 'f' | 'd' => self.flush_line(at, out, false),
            'P' => {
                let n = count();
                let end = (self.col + n).min(self.cells.len());
                if self.col < end {
                    self.cells.drain(self.col..end);
                }
            }
            '@' => {
                let n = count();
                let at_col = self.col.min(self.cells.len());
                for _ in 0..n {
                    self.cells.insert(at_col, Cell::Blank);
                }
            }
            'X' => {
                let n = count();
                let len = self.cells.len();
                for i in self.col.min(len)..(self.col + n).min(len) {
                    self.cells[i] = Cell::Blank;
                }
            }
            _ => {}
        }
    }
}

// ===== Asciicast v2 录制 =====

/// Asciicast v2 录制状态:首行 header,之后逐条 JSONL `[elapsed, code, data]`。
/// elapsed 为相对 header 时刻的秒数(浮点保留 6 位小数);`o`=输出,`r`=resize,
/// 断开/重连/停止以 `#` 注释行记录(Asciicast v2 合法解析会跳过注释行)。
pub struct CastWriter {
    started: Option<DateTime<Local>>,
    width: u32,
    height: u32,
    last_size: Option<(u32, u32)>,
}

impl CastWriter {
    fn new() -> Self {
        Self {
            started: None,
            width: 80,
            height: 24,
            last_size: None,
        }
    }

    fn ensure_started(&mut self, at: DateTime<Local>) {
        if self.started.is_none() {
            self.started = Some(at);
        }
    }

    fn elapsed(&self, at: DateTime<Local>) -> f64 {
        let start = self.started.unwrap_or(at);
        let ms = (at - start).num_milliseconds().max(0);
        ms as f64 / 1000.0
    }

    /// 写 Asciicast v2 header 行(必须是文件第一行)。
    fn write_header(
        &mut self,
        name: &str,
        cols: u32,
        rows: u32,
        at: DateTime<Local>,
        out: &mut String,
    ) {
        self.ensure_started(at);
        self.width = if cols == 0 { 80 } else { cols };
        self.height = if rows == 0 { 24 } else { rows };
        self.last_size = Some((self.width, self.height));
        let header = serde_json::json!({
            "version": 2,
            "width": self.width,
            "height": self.height,
            "timestamp": at.timestamp(),
            "title": name,
        });
        out.push_str(&serde_json::to_string(&header).unwrap_or_default());
        out.push('\n');
    }

    fn output(&mut self, at: DateTime<Local>, text: &str, out: &mut String) {
        self.ensure_started(at);
        let secs = self.elapsed(at);
        out.push_str(&format!(
            "[{:.6}, \"o\", {}]\n",
            secs,
            serde_json::to_string(text).unwrap_or_default()
        ));
    }

    fn resize(&mut self, at: DateTime<Local>, cols: u32, rows: u32, out: &mut String) {
        self.ensure_started(at);
        let cols = if cols == 0 { 80 } else { cols };
        let rows = if rows == 0 { 24 } else { rows };
        // 尺寸未变不重复写,避免 fit 抖动把录像撑大。
        if self.last_size == Some((cols, rows)) {
            return;
        }
        self.last_size = Some((cols, rows));
        let secs = self.elapsed(at);
        out.push_str(&format!("[{:.6}, \"r\", \"{}x{}\"]\n", secs, cols, rows));
    }

    fn comment(&mut self, at: DateTime<Local>, text: &str, out: &mut String) {
        self.ensure_started(at);
        out.push_str(&format!("# {} {}\n", at.format("%Y-%m-%d %H:%M:%S"), text));
    }
}

// ===== 写入线程 =====

enum LogFormatState {
    Text(TextFormatter),
    Raw,
    Cast(CastWriter),
}

struct Worker {
    writer: BufWriter<std::fs::File>,
    format: LogFormat,
    state: LogFormatState,
    /// raw 模式的超长序列过滤器(与 state 平行,text 模式不使用)
    raw_filter: RawFilter,
    /// 已写入文件的字节(含文件头/标记)
    written: u64,
    /// 队列积压字节数(与 LogEntry.queued 共享,处理完一条减一条)
    queued: Arc<AtomicU64>,
    dropped: Arc<AtomicU64>,
    has_content: Arc<AtomicBool>,
    error: LogError,
    on_error: Box<dyn Fn(String) + Send>,
}

impl Worker {
    fn process(&mut self, msg: LogMsg) {
        let len = msg.wire_len();
        match &msg {
            LogMsg::Header {
                name,
                userhost,
                cols,
                rows,
            } => self.header(name, userhost, *cols, *rows),
            LogMsg::Preamble { lines } => self.preamble(lines),
            LogMsg::Data { at, text } => self.data(*at, text),
            LogMsg::Resize { at, cols, rows } => self.resize(*at, *cols, *rows),
            LogMsg::Event { at, event } => self.event(*at, event),
        }
        self.queued.fetch_sub(len as u64, Ordering::Relaxed);
        self.note_dropped();
    }

    fn write_str(&mut self, s: &str) {
        if s.is_empty() {
            return;
        }
        if let Err(error) = self.writer.write_all(s.as_bytes()) {
            let message = format!("日志写入失败：{}", error);
            if fail_once(&self.error, message.clone()) {
                (self.on_error)(message);
            }
        } else {
            self.written += s.len() as u64;
        }
    }

    fn flush(&mut self) {
        if let Err(error) = self.writer.flush() {
            let message = format!("日志保存失败：{}", error);
            if fail_once(&self.error, message.clone()) {
                (self.on_error)(message);
            }
        }
    }

    fn header(&mut self, name: &str, userhost: &str, cols: u32, rows: u32) {
        let now = Local::now();
        // cast 模式:首行是 Asciicast v2 JSON header,不写人类可读横幅。
        if matches!(self.state, LogFormatState::Cast(_)) {
            let mut out = String::new();
            if let LogFormatState::Cast(cast) = &mut self.state {
                cast.write_header(name, cols, rows, now, &mut out);
            }
            self.write_str(&out);
            self.flush();
            return;
        }
        let head = format!(
            "===== NebulaShell 会话日志 =====\n主机：{name}（{userhost}）\n开始：{stamp}（UTC{offset}）\n{format_line}\n================================\n",
            name = name,
            userhost = userhost,
            stamp = now.format("%Y-%m-%d %H:%M:%S"),
            offset = now.format("%:z"),
            format_line = match (self.format, self.timestamps_of()) {
                (LogFormat::Text, true) => "格式：纯文本；行首时间为该行结束的时间".to_string(),
                (LogFormat::Text, false) => "格式：纯文本（无时间戳）".to_string(),
                (LogFormat::Raw, _) => "格式：原始终端流；可用 cat / less -R 回放，不加时间戳".to_string(),
                (LogFormat::Cast, _) => "格式：Asciicast v2 录像（.cast）".to_string(),
            },
        );
        self.write_str(&head);
        self.flush();
    }

    fn timestamps_of(&self) -> bool {
        match &self.state {
            LogFormatState::Text(f) => f.timestamps,
            LogFormatState::Raw => false,
            LogFormatState::Cast(_) => false,
        }
    }

    fn preamble(&mut self, lines: &[String]) {
        // cast:把已有屏幕内容作为一条 0 时刻输出,回放时先铺屏。
        if matches!(self.state, LogFormatState::Cast(_)) {
            let now = Local::now();
            let mut out = String::new();
            let joined = lines.join("\r\n");
            if let LogFormatState::Cast(cast) = &mut self.state {
                if !joined.is_empty() {
                    cast.output(now, &format!("{}\r\n", joined), &mut out);
                }
            }
            self.write_str(&out);
            self.flush();
            self.has_content.store(true, Ordering::Relaxed);
            return;
        }
        self.write_str(&format!(
            "----- 以下为开始记录前屏幕上已有的内容（共 {} 行）-----\n",
            lines.len()
        ));
        for line in lines {
            self.write_str(line);
            self.write_str("\n");
        }
        self.write_str("----- 以下为实时记录 -----\n");
        self.flush();
        self.has_content.store(true, Ordering::Relaxed);
    }

    fn resize(&mut self, at: DateTime<Local>, cols: u32, rows: u32) {
        if matches!(self.state, LogFormatState::Cast(_)) {
            let mut out = String::new();
            if let LogFormatState::Cast(cast) = &mut self.state {
                cast.resize(at, cols, rows, &mut out);
            }
            self.write_str(&out);
        }
    }

    fn data(&mut self, at: DateTime<Local>, text: &str) {
        match &mut self.state {
            LogFormatState::Text(formatter) => {
                let mut out = String::new();
                formatter.feed(at, text, &mut out);
                self.write_str(&out);
            }
            LogFormatState::Raw => {
                let mut out = String::new();
                self.raw_filter.feed(text, &mut out);
                self.write_str(&out);
            }
            LogFormatState::Cast(cast) => {
                let mut out = String::new();
                cast.output(at, text, &mut out);
                self.write_str(&out);
            }
        }
        self.has_content.store(true, Ordering::Relaxed);
    }

    fn event(&mut self, at: DateTime<Local>, event: &LogEvent) {
        match (&mut self.state, event) {
            (LogFormatState::Text(formatter), LogEvent::Marker { text }) => {
                let mut out = String::new();
                // 残行(通常是提示符)以事件时刻收尾,再写标记
                formatter.flush_line(at, &mut out, false);
                self.write_str(&out);
                self.write_str(&format!("----- {} -----\n", text));
            }
            (LogFormatState::Text(formatter), LogEvent::Stopped { reason }) => {
                let mut out = String::new();
                formatter.flush_line(at, &mut out, false);
                self.write_str(&out);
                self.write_str(&format!(
                    "===== 记录结束 {}（{}）· {} =====\n",
                    at.format("%Y-%m-%d %H:%M:%S"),
                    reason,
                    human_size(self.written),
                ));
            }
            (LogFormatState::Raw, LogEvent::Marker { text }) => {
                self.write_str(&format!(
                    "\r\n----- {} {} -----\r\n",
                    at.format("%Y-%m-%d %H:%M:%S"),
                    text
                ));
            }
            (LogFormatState::Raw, LogEvent::Stopped { reason }) => {
                let mut tail = String::new();
                self.raw_filter.flush(&mut tail);
                self.write_str(&tail);
                self.write_str(&format!(
                    "\r\n===== 记录结束 {}（{}）· {} =====\r\n",
                    at.format("%Y-%m-%d %H:%M:%S"),
                    reason,
                    human_size(self.written),
                ));
            }
            (LogFormatState::Cast(cast), LogEvent::Marker { text }) => {
                let mut out = String::new();
                cast.comment(at, text, &mut out);
                self.write_str(&out);
            }
            (LogFormatState::Cast(cast), LogEvent::Stopped { reason }) => {
                let mut out = String::new();
                cast.comment(at, &format!("记录结束（{}）", reason), &mut out);
                self.write_str(&out);
            }
        }
        self.flush();
    }

    /// 积压追上后补写丢弃标注(累计一次缺口总量)。
    fn note_dropped(&mut self) {
        let dropped = self.dropped.swap(0, Ordering::Relaxed);
        if dropped > 0 {
            if matches!(self.state, LogFormatState::Cast(_)) {
                let now = Local::now();
                let mut out = String::new();
                if let LogFormatState::Cast(cast) = &mut self.state {
                    cast.comment(
                        now,
                        &format!("此处丢失约 {} 输出（磁盘写入跟不上）", human_size(dropped)),
                        &mut out,
                    );
                }
                self.write_str(&out);
            } else {
                self.write_str(&format!(
                    "----- 此处丢失约 {} 输出（磁盘写入跟不上）-----\n",
                    human_size(dropped)
                ));
            }
        }
    }
}

fn human_size(bytes: u64) -> String {
    if bytes < 1024 {
        return format!("{} B", bytes);
    }
    let units = ["KB", "MB", "GB", "TB"];
    let mut v = bytes as f64 / 1024.0;
    let mut i = 0;
    while v >= 1024.0 && i < units.len() - 1 {
        v /= 1024.0;
        i += 1;
    }
    format!("{:.1} {}", v, units[i])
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
    /// 连接即录:连接失败/取消时据此判断是否删除空文件
    has_content: Arc<AtomicBool>,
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
        let state = match format {
            LogFormat::Text => LogFormatState::Text(TextFormatter::new(timestamps, alt_screen)),
            LogFormat::Raw => LogFormatState::Raw,
            LogFormat::Cast => LogFormatState::Cast(CastWriter::new()),
        };
        let mut worker = Worker {
            writer: BufWriter::new(handle),
            format,
            state,
            raw_filter: RawFilter::new(),
            written: 0,
            queued: queued.clone(),
            dropped: dropped.clone(),
            has_content: has_content.clone(),
            error: worker_error,
            on_error: Box::new(on_error),
        };
        let handle = std::thread::Builder::new()
            .name("session-log".into())
            .spawn(move || {
                // 空闲即刷盘:recv 阻塞取一条,再把就绪的一并处理完,队列空了就 flush。
                // 注意不能"try_recv 探测空闲"——Ok 分支会把消息吞掉丢弃。
                while let Ok(msg) = receiver.recv() {
                    worker.process(msg);
                    while let Ok(next) = receiver.try_recv() {
                        worker.process(next);
                    }
                    worker.flush();
                }
                worker.flush();
            })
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
            queued,
            dropped,
            drop_notified: AtomicBool::new(false),
        }))
    }

    pub fn active(&self) -> bool {
        let failed = self.error.lock().unwrap().is_some();
        !failed && self.sender.lock().unwrap().is_some()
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
        self.has_content.load(Ordering::Relaxed)
    }

    fn send(&self, msg: LogMsg) -> Result<(), RecordError> {
        let failed = self.error.lock().unwrap().is_some();
        if failed {
            self.sender.lock().unwrap().take();
            return Ok(());
        }
        let len = msg.wire_len();
        if self.queued.load(Ordering::Relaxed) + len as u64 > MAX_QUEUED_BYTES as u64 {
            return self.note_drop(len);
        }
        let mut guard = self.sender.lock().unwrap();
        let Some(sender) = guard.as_ref() else {
            return Ok(());
        };
        match sender.try_send(msg) {
            Ok(()) => {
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
        self.sender.lock().unwrap().take();
        if let Some(worker) = self.worker.lock().unwrap().take() {
            if worker.join().is_err() {
                fail_once(&self.error, "日志线程异常退出".into());
            }
        }
        match self.error.lock().unwrap().clone() {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }
}

impl Drop for LogEntry {
    fn drop(&mut self) {
        self.sender.get_mut().unwrap().take();
        if let Some(worker) = self.worker.get_mut().unwrap().take() {
            let _ = worker.join();
        }
    }
}

// ===== Asciicast 录像读取(sessionLog:list / sessionLog:readCast) =====

/// cast 文件大小上限:超过拒绝加载,避免大文件全读入内存。
pub const MAX_CAST_BYTES: u64 = 16 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct CastFileInfo {
    pub name: String,
    pub path: String,
    pub size: u64,
    pub mtime: i64,
    pub duration_sec: f64,
    pub title: String,
}

impl CastFileInfo {
    pub fn to_json(&self) -> serde_json::Value {
        serde_json::json!({
            "name": self.name,
            "path": self.path,
            "size": self.size,
            "mtime": self.mtime,
            "durationSec": self.duration_sec,
            "title": self.title,
        })
    }
}

/// 扫描目录下的 `.cast` 文件,按修改时间倒序;只读头/尾估算时长,不全读。
pub fn scan_cast_dir(dir: &Path) -> Vec<CastFileInfo> {
    let mut out: Vec<CastFileInfo> = Vec::new();
    let Ok(entries) = std::fs::read_dir(dir) else {
        return out;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("cast") {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        let (title, duration_sec) = peek_cast(&path, meta.len());
        out.push(CastFileInfo {
            name: path
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_default(),
            path: path.to_string_lossy().to_string(),
            size: meta.len(),
            mtime,
            duration_sec,
            title,
        });
    }
    out.sort_by(|a, b| b.mtime.cmp(&a.mtime));
    out
}

/// 只读首个 header 行拿 title,再读文件尾部若干字节解析最后一条事件的秒数估算时长。
fn peek_cast(path: &Path, size: u64) -> (String, f64) {
    use std::io::{Read, Seek, SeekFrom};
    let mut file = match std::fs::File::open(path) {
        Ok(f) => f,
        Err(_) => return (String::new(), 0.0),
    };
    let head_len = 1024usize.min(size as usize);
    let mut head = vec![0u8; head_len];
    let mut title = String::new();
    if head_len > 0 && file.read_exact(&mut head).is_ok() {
        let text = String::from_utf8_lossy(&head);
        let first = text.lines().next().unwrap_or("");
        title = serde_json::from_str::<serde_json::Value>(first)
            .ok()
            .and_then(|v| v.get("title").and_then(|t| t.as_str()).map(str::to_string))
            .unwrap_or_default();
    }
    let tail_len = 8192u64.min(size);
    let mut duration_sec = 0.0f64;
    if tail_len > 0 {
        let start = size - tail_len;
        if file.seek(SeekFrom::Start(start)).is_ok() {
            // 按字节读取再用 from_utf8_lossy 解码:直接 read_to_string 在 8 KiB 边界
            // 恰好切断多字节 UTF-8 字符(如中文终端输出)时会返回 InvalidData 错,
            // 从而整段尾部解析失败、时长静默回退 0.0(列表全显 0:00)。
            let mut buf = Vec::new();
            if file.read_to_end(&mut buf).is_ok() {
                let tail = String::from_utf8_lossy(&buf);
                let mut lines: Vec<&str> = tail.lines().collect();
                // 从文件中间起读时首行必然残缺(还可能被多字节切断),丢弃它再解析。
                if start > 0 && !lines.is_empty() {
                    lines.remove(0);
                }
                for line in lines.iter().rev() {
                    let line = line.trim();
                    if line.is_empty() || line.starts_with('#') {
                        continue;
                    }
                    if let Ok(v) = serde_json::from_str::<serde_json::Value>(line) {
                        if let Some(secs) = v.get(0).and_then(|x| x.as_f64()) {
                            duration_sec = secs;
                            break;
                        }
                    }
                }
            }
        }
    }
    (title, duration_sec)
}

/// 读取并解析 cast 录像:校验大小上限与首行 `version === 2`,返回 {header, events, durationSec}。
pub fn read_cast(path: &Path) -> Result<serde_json::Value, String> {
    let meta = std::fs::metadata(path).map_err(|e| friendly_io_error(&e))?;
    if meta.len() > MAX_CAST_BYTES {
        return Err(format!(
            "录像文件过大（{}），上限 16 MiB",
            human_size(meta.len())
        ));
    }
    let text = std::fs::read_to_string(path).map_err(|e| friendly_io_error(&e))?;
    let mut lines = text.lines();
    let header_line = lines.next().ok_or_else(|| "录像文件为空".to_string())?;
    let header: serde_json::Value = serde_json::from_str(header_line)
        .map_err(|_| "首行不是合法的 Asciicast header".to_string())?;
    if header.get("version").and_then(|v| v.as_i64()) != Some(2) {
        return Err("不是 Asciicast v2 录像（version != 2）".to_string());
    }
    let mut events: Vec<serde_json::Value> = Vec::new();
    let mut duration_sec = 0.0f64;
    for line in lines {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        if let Some(secs) = v.get(0).and_then(|x| x.as_f64()) {
            if secs > duration_sec {
                duration_sec = secs;
            }
        }
        events.push(v);
    }
    Ok(serde_json::json!({
        "header": header,
        "events": events,
        "durationSec": duration_sec,
    }))
}

/// 播放列表里对录像做改名时,用户输入 -> 规范化文件名。
/// 规则与前端 `castFileName()` 同口径:去掉目录成分与首尾空白、把路径分隔、
/// 控制符与 Windows 非法字符折成 `-`、合并连续空白、补 `.cast` 后缀。
/// 前端做即时校验避免白跑一次 IPC,这里才是最终裁决(不信任前端)。
pub fn sanitize_cast_name(raw: &str) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or("").trim();
    let mut cleaned = String::with_capacity(base.len());
    let mut last_space = false;
    for ch in base.chars() {
        let ch = if ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '|' | '?' | '*') {
            '-'
        } else {
            ch
        };
        if ch.is_whitespace() {
            // 连续空白折成一个空格:文件名里的多空格既难读也易与全角空格混淆
            if !last_space {
                cleaned.push(' ');
            }
            last_space = true;
        } else {
            cleaned.push(ch);
            last_space = false;
        }
    }
    let cleaned = cleaned.trim();
    if cleaned.is_empty() {
        return String::new();
    }
    let mut stem = cleaned
        .strip_suffix(".cast")
        .or_else(|| cleaned.strip_suffix(".CAST"))
        .unwrap_or(cleaned);
    // 非法字符换成 `-` 后不能在首尾留残渣(「回放 *」→「回放 -」看着像漏字)
    stem = stem.trim_matches(|c: char| c == '-' || c.is_whitespace());
    if stem.is_empty() || stem == "." || stem == ".." {
        return String::new();
    }
    format!("{stem}.cast")
}

/// 把前端传来的录像路径收窄成「日志目录内真实存在的 .cast 文件」。
///
/// 三道闸:扩展名白名单 → 目标存在且是普通文件 → `canonicalize` 之后父目录
/// 必须与日志目录的 `canonicalize` 完全相等。后者一次拦掉 `..` 穿越、指向目录外
/// 的符号链接、以及目录外任意路径,是 rename/delete 的唯一入口校验。
/// 返回 canonical 路径,调用方据此做存在性判断与后续 IO(不二次信任入参)。
pub fn cast_in_log_dir(dir: &Path, raw: &str) -> Result<PathBuf, String> {
    if raw.trim().is_empty() {
        return Err("缺少录像路径".to_string());
    }
    let candidate = Path::new(raw);
    let ext_ok = candidate
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("cast"))
        .unwrap_or(false);
    if !ext_ok {
        return Err("只能操作 .cast 录像文件".to_string());
    }
    let meta = std::fs::metadata(candidate).map_err(|_| "录像文件不存在".to_string())?;
    if !meta.is_file() {
        return Err("录像路径不是普通文件".to_string());
    }
    let real = candidate
        .canonicalize()
        .map_err(|e| friendly_io_error(&e))?;
    std::fs::create_dir_all(dir).map_err(|e| friendly_io_error(&e))?;
    let dir_real = dir.canonicalize().map_err(|e| friendly_io_error(&e))?;
    if real.parent() != Some(dir_real.as_path()) {
        return Err("只能操作录像目录内的文件".to_string());
    }
    Ok(real)
}

/// 重命名日志目录内的录像:入口校验沿用 `cast_in_log_dir`,名字清洗后
/// 拒绝空名/同名/覆盖已存在的文件(绝不静默覆盖别人的录像)。
/// 返回 (新路径, 新文件名) 供前端刷新列表并选中。
pub fn rename_cast(dir: &Path, raw: &str, new_name: &str) -> Result<(PathBuf, String), String> {
    let from = cast_in_log_dir(dir, raw)?;
    let name = sanitize_cast_name(new_name);
    if name.is_empty() {
        return Err("录像文件名不能为空或只含非法字符".to_string());
    }
    let parent = from.parent().map(Path::to_path_buf).unwrap_or_default();
    let to = parent.join(&name);
    if to == from {
        return Err("新文件名与原名相同".to_string());
    }
    if to.exists() {
        return Err(format!("同名录像已存在：{name}"));
    }
    std::fs::rename(&from, &to).map_err(|e| friendly_io_error(&e))?;
    Ok((to, name))
}

/// 删除日志目录内的录像。只接受 `cast_in_log_dir` 校验通过的路径,
/// 目录外文件/非 .cast/不存在的目标一律拒绝。
pub fn delete_cast(dir: &Path, raw: &str) -> Result<(), String> {
    let path = cast_in_log_dir(dir, raw)?;
    std::fs::remove_file(&path).map_err(|e| friendly_io_error(&e))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn at(secs: u32) -> DateTime<Local> {
        Local.with_ymd_and_hms(2026, 10, 11, 14, 0, secs).unwrap()
    }

    /// 驱动格式化器:按 (秒, 文本) 依次喂入,返回产出的行。
    fn feed(chunks: &[(u32, &str)], timestamps: bool) -> String {
        let mut f = TextFormatter::new(timestamps, false);
        let mut out = String::new();
        for (t, text) in chunks {
            f.feed(at(*t), text, &mut out);
        }
        f.flush_line(at(59), &mut out, false);
        out
    }

    // ---- 核心:按行结束时刻打时间戳 ----

    #[test]
    fn timestamps_are_per_line_at_line_end() {
        let out = feed(&[(1, "ab"), (2, "c\r\nd"), (3, "e\r\n")], true);
        assert_eq!(out, "[14:00:02] abc\n[14:00:03] de\n");
    }

    #[test]
    fn per_char_echo_collapses_into_one_line() {
        // 手敲命令:服务器逐字回显,每个字符一块 —— 必须还是一行
        let owned: Vec<(u32, String)> = "ls -la\r\n"
            .chars()
            .enumerate()
            .map(|(i, c)| (i as u32, c.to_string()))
            .collect();
        let chunks: Vec<(u32, &str)> = owned.iter().map(|(t, s)| (*t, s.as_str())).collect();
        let out = feed(&chunks, true);
        assert_eq!(out.lines().count(), 1);
        assert!(out.ends_with("ls -la\n"));
    }

    #[test]
    fn blank_lines_have_no_timestamp() {
        let out = feed(&[(1, "a\r\n\r\nb\r\n")], true);
        assert_eq!(out, "[14:00:01] a\n\n[14:00:01] b\n");
    }

    // ---- 单行编辑还原 ----

    #[test]
    fn backspace_edit_yields_what_user_saw() {
        let out = feed(&[(1, "lss"), (2, "\x08 \x08"), (3, " -la\r\n")], true);
        assert_eq!(out, "[14:00:03] ls -la\n");
    }

    #[test]
    fn carriage_return_progress_bar_keeps_last_frame() {
        let out = feed(&[(1, "10%\r50%\r100%\r\n")], true);
        assert_eq!(out, "[14:00:01] 100%\n");
    }

    #[test]
    fn el_clears_to_end_of_line() {
        let out = feed(&[(1, "ls -la XX"), (2, "\x1b[2D\x1b[K\r\n")], true);
        assert_eq!(out, "[14:00:02] ls -la\n");
    }

    // ---- 装饰性序列丢弃 ----

    /// 内联图片的 base64 绝不能被当正文写进日志文件。超长 OSC 此前会被
    /// `pending` 清空后逐字符走 print(),实测一张 200KB 的图会落盘 ~196K 字符。
    #[test]
    fn long_image_osc_is_replaced_by_placeholder() {
        let payload = "A".repeat(200_000);
        let seq = format!(
            "\x1b]1337;File=inline=1;size=200000;width=10;height=5:{}\x07",
            payload
        );
        let out = feed(&[(1, &format!("{}after\r\n", seq))], false);
        assert!(
            !out.contains("AAAA"),
            "base64 泄漏进日志:{} 字符",
            out.len()
        );
        assert!(out.contains("after"), "终止符之后的正文丢了:{:?}", out);
        assert!(out.contains("[图片"), "缺少占位符:{:?}", out);
        assert!(out.contains("200000B"), "占位符应带字节数:{:?}", out);
    }

    /// 占位符还原 IIP 头里的文件名(name 是 base64 的 UTF-8)。
    #[test]
    fn image_placeholder_includes_decoded_name() {
        use base64::Engine;
        let name = base64::engine::general_purpose::STANDARD.encode("compare.png".as_bytes());
        let payload = "A".repeat(100_000);
        let seq = format!(
            "\x1b]1337;File=inline=1;name={};size=1234:{}\x07",
            name, payload
        );
        let out = feed(&[(1, &seq)], false);
        assert!(
            out.contains("[图片 compare.png · 1234B]"),
            "占位符不对:{:?}",
            out
        );
    }

    /// 跨数据块拼接的图片序列同样不能泄漏,且终止符后能恢复。
    #[test]
    fn long_image_osc_across_chunks_does_not_leak() {
        let mut f = TextFormatter::new(false, false);
        let mut out = String::new();
        let payload = "A".repeat(100_000);
        f.feed(at(1), "\x1b]1337;File=inline=1;size=100000:", &mut out);
        f.feed(at(2), &payload, &mut out);
        f.feed(at(3), "\x07AFTER\r\n", &mut out);
        assert!(!out.contains("AAAA"), "跨块泄漏:{} 字符", out.len());
        assert!(out.contains("AFTER"), "跨块后正文丢了:{:?}", out);
    }

    /// 短 OSC 行为不变:仍被完整丢弃,不影响既有语义。
    #[test]
    fn short_osc_keeps_old_behavior() {
        let out = feed(&[(1, "\x1b]0;title\x07text\r\n")], false);
        assert_eq!(out, "text\n");
    }

    /// 非 IIP 的超长私有序列也要吞弃,且不伪造图片占位符。
    #[test]
    fn long_non_image_osc_is_discarded() {
        let payload = "B".repeat(50_000);
        let seq = format!("\x1b]9;{}:note\x07AFTER\r\n", payload);
        let out = feed(&[(1, &seq)], false);
        assert!(!out.contains("BBBB"), "非图片超长序列泄漏:{}", out.len());
        assert!(!out.contains("[图片"), "不应伪造图片占位符:{:?}", out);
        assert!(out.contains("AFTER"), "后果正文丢了:{:?}", out);
    }

    #[test]
    fn decorative_sequences_are_dropped() {
        let out = feed(&[(1, "\x1b[31mred\x1b[0m plain\r\n")], true);
        assert_eq!(out, "[14:00:01] red plain\n");
        let out = feed(&[(1, "\x1b]0;title\x07text\r\n")], true);
        assert_eq!(out, "[14:00:01] text\n");
        let out = feed(&[(1, "\x1b[?2004hprompt\r\n")], true);
        assert_eq!(out, "[14:00:01] prompt\n");
        let out = feed(&[(1, "a\x07b\r\n")], true);
        assert_eq!(out, "[14:00:01] ab\n");
    }

    #[test]
    fn escape_split_across_chunks_is_stitched() {
        let out = feed(&[(1, "\x1b[3"), (2, "1mRED\x1b[0m\r\n")], true);
        assert_eq!(out, "[14:00:02] RED\n");
    }

    #[test]
    fn alt_screen_is_folded_to_markers() {
        let mut f = TextFormatter::new(true, false);
        let mut out = String::new();
        f.feed(at(1), "prompt# \r\n", &mut out);
        f.feed(at(2), "\x1b[?1049h\x1b[2Jgarbage\x1b[1;1Hmore", &mut out);
        f.feed(at(3), "\x1b[?1049lback to shell\r\n", &mut out);
        assert_eq!(
            out,
            "[14:00:01] prompt#\n----- 进入全屏程序，界面内容不记录 -----\n----- 全屏程序已退出 -----\n[14:00:03] back to shell\n"
        );
    }

    #[test]
    fn starting_inside_alt_screen_ignores_until_exit() {
        let mut f = TextFormatter::new(true, true);
        let mut out = String::new();
        f.feed(at(1), "\x1b[?1049lrestored\r\n", &mut out);
        assert_eq!(out, "----- 全屏程序已退出 -----\n[14:00:01] restored\n");
    }

    #[test]
    fn cursor_up_ends_line_without_crash() {
        let out = feed(&[(1, "abc\x1b[Adef\r\n")], true);
        assert_eq!(out, "[14:00:01] abc\n[14:00:01] def\n");
    }

    #[test]
    fn wide_chars_backspace_and_el() {
        // 中文占 2 列:\b\b 退一个字,EL 清到行尾
        let out = feed(&[(1, "中文"), (2, "\x08\x08"), (3, "\x1b[K\r\n")], true);
        assert_eq!(out, "[14:00:03] 中\n");
    }

    #[test]
    fn oversized_line_is_split() {
        let long = "x".repeat(MAX_COLS + 10);
        let out = feed(&[(1, &long)], true);
        assert_eq!(out.lines().count(), 2);
    }

    #[test]
    fn day_rollover_writes_date_marker() {
        let mut f = TextFormatter::new(true, false);
        let mut out = String::new();
        f.feed(
            Local.with_ymd_and_hms(2026, 10, 11, 23, 59, 59).unwrap(),
            "night\r\n",
            &mut out,
        );
        f.feed(
            Local.with_ymd_and_hms(2026, 10, 12, 0, 0, 1).unwrap(),
            "morning\r\n",
            &mut out,
        );
        assert_eq!(
            out,
            "[23:59:59] night\n----- 2026-10-12 -----\n[00:00:01] morning\n"
        );
    }

    // ---- LogEntry:线程、顺序、标记、停止 ----

    fn temp_log_path() -> PathBuf {
        std::env::temp_dir().join(format!("nebula-log-{}.log", uuid::Uuid::new_v4()))
    }

    #[test]
    fn header_preamble_data_and_footer_land_in_order() {
        let path = temp_log_path();
        let entry = LogEntry::new(
            path.clone(),
            std::fs::File::create(&path).unwrap(),
            LogFormat::Text,
            true,
            false,
            false,
            |_| {},
        )
        .unwrap();
        entry.push_header("web-01", "root@10.0.0.1:22", 100, 30);
        entry.set_preamble(vec!["old line".into()]);
        entry.record(at(5), "hello\r\n").unwrap();
        entry.stop("会话已关闭").unwrap();
        let content = std::fs::read_to_string(&path).unwrap();
        assert!(content.starts_with("===== NebulaShell 会话日志 ====="));
        assert!(content.contains("主机：web-01（root@10.0.0.1:22）"));
        assert!(content.contains("----- 以下为开始记录前屏幕上已有的内容（共 1 行）-----"));
        assert!(content.contains("old line\n"));
        assert!(content.contains("----- 以下为实时记录 -----\n"));
        assert!(content.contains("[14:00:05] hello"));
        assert!(content.contains("记录结束") && content.contains("（会话已关闭）"));
        assert!(!entry.active());
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn raw_mode_keeps_bytes_and_marks_events() {
        let path = temp_log_path();
        let entry = LogEntry::new(
            path.clone(),
            std::fs::File::create(&path).unwrap(),
            LogFormat::Raw,
            false,
            false,
            false,
            |_| {},
        )
        .unwrap();
        entry.push_header("web-01", "root@10.0.0.1:22", 100, 30);
        entry.record(at(5), "\x1b[31mraw\x1b[0m\r\n").unwrap();
        entry.event_marker("连接已断开：网络中断").unwrap();
        entry.stop("手动停止").unwrap();
        let content = std::fs::read_to_string(&path).unwrap();
        assert!(content.contains("\x1b[31mraw\x1b[0m\r\n"), "原始字节不变");
        assert!(!content.contains("[14:00:05]"), "raw 模式没有时间戳");
        assert!(content.contains("连接已断开：网络中断"));
        assert!(content.contains("记录结束"));
        std::fs::remove_file(path).unwrap();
    }

    /// raw 模式原样落盘,图片 base64 同样不能进文件(否则一张图几十 MB)。
    #[test]
    fn raw_mode_replaces_long_image_payload() {
        let path = temp_log_path();
        let entry = LogEntry::new(
            path.clone(),
            std::fs::File::create(&path).unwrap(),
            LogFormat::Raw,
            false,
            false,
            false,
            |_| {},
        )
        .unwrap();
        let payload = "A".repeat(200_000);
        entry
            .record(
                at(5),
                &format!(
                    "\x1b]1337;File=inline=1;size=200000:{}\x07AFTER\r\n",
                    payload
                ),
            )
            .unwrap();
        entry.stop("手动停止").unwrap();
        let content = std::fs::read_to_string(&path).unwrap();
        assert!(
            !content.contains("AAAA"),
            "raw 模式泄漏 base64:{} 字符",
            content.len()
        );
        assert!(content.contains("[图片"), "缺少占位符");
        assert!(content.contains("AFTER"), "终止符后正文丢了");
        std::fs::remove_file(path).unwrap();
    }

    /// raw 模式的短序列必须逐字节原样保留,否则回放语义就破了。
    #[test]
    fn raw_mode_keeps_short_sequences_intact() {
        let mut f = RawFilter::new();
        let mut out = String::new();
        f.feed("\x1b[31mred\x1b[0m\r\n\x1b]0;title\x07plain", &mut out);
        f.flush(&mut out);
        assert_eq!(out, "\x1b[31mred\x1b[0m\r\n\x1b]0;title\x07plain");
    }

    /// 块尾只到一半的私有序列:收尾时不能丢,也不能卡住后续输出。
    #[test]
    fn raw_mode_flushes_partial_sequence_at_end() {
        let mut f = RawFilter::new();
        let mut out = String::new();
        f.feed("before\x1b]0;tit", &mut out);
        f.flush(&mut out);
        assert_eq!(out, "before\x1b]0;tit");
    }

    #[test]
    fn no_timestamps_mode_stamps_nothing() {
        let path = temp_log_path();
        let entry = LogEntry::new(
            path.clone(),
            std::fs::File::create(&path).unwrap(),
            LogFormat::Text,
            false,
            false,
            false,
            |_| {},
        )
        .unwrap();
        entry.record(at(5), "hello\r\n").unwrap();
        entry.stop("手动停止").unwrap();
        let content = std::fs::read_to_string(&path).unwrap();
        assert!(content.starts_with("hello\n"), "{}", content);
        assert!(!content.contains("[14:00:05]"));
        std::fs::remove_file(path).unwrap();
    }

    struct FailingWriter {
        fail_flush: bool,
    }

    impl Write for FailingWriter {
        fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
            if self.fail_flush {
                Ok(data.len())
            } else {
                Err(std::io::Error::other("write failed"))
            }
        }
        fn flush(&mut self) -> std::io::Result<()> {
            if self.fail_flush {
                Err(std::io::Error::other("flush failed"))
            } else {
                Ok(())
            }
        }
    }

    fn failing_entry(fail_flush: bool, reported: Arc<Mutex<Vec<String>>>) -> Arc<LogEntry> {
        // 绕过 File 类型手动搭一条最小管道,复刻 Worker 的失败上报语义
        let (sender, receiver) = mpsc::sync_channel::<LogMsg>(16);
        let error = Arc::new(Mutex::new(None));
        let worker_error = error.clone();
        let handle = std::thread::spawn(move || {
            let mut w = FailingWriter { fail_flush };
            for msg in receiver {
                if let LogMsg::Data { text, .. } = msg {
                    if let Err(e) = w.write_all(text.as_bytes()) {
                        let m = format!("日志写入失败：{}", e);
                        if fail_once(&worker_error, m.clone()) {
                            reported.lock().unwrap().push(m);
                        }
                    }
                }
            }
            if let Err(e) = w.flush() {
                let m = format!("日志保存失败：{}", e);
                if fail_once(&worker_error, m.clone()) {
                    reported.lock().unwrap().push(m);
                }
            }
        });
        Arc::new(LogEntry {
            file: PathBuf::new(),
            format: LogFormat::Text,
            sender: Mutex::new(Some(sender)),
            worker: Mutex::new(Some(handle)),
            error,
            bytes: Arc::new(AtomicU64::new(0)),
            ever_connected: AtomicBool::new(false),
            has_content: Arc::new(AtomicBool::new(false)),
            queued: Arc::new(AtomicU64::new(0)),
            dropped: Arc::new(AtomicU64::new(0)),
            drop_notified: AtomicBool::new(false),
        })
    }

    #[test]
    fn write_and_flush_failures_are_reported_once_and_returned_by_stop() {
        for fail_flush in [false, true] {
            let errors = Arc::new(Mutex::new(Vec::new()));
            let entry = failing_entry(fail_flush, errors.clone());
            entry.record(at(1), "output").unwrap();
            let error = entry.stop("手动停止").unwrap_err();
            assert!(error.contains(if fail_flush {
                "flush failed"
            } else {
                "write failed"
            }));
            assert!(!entry.active());
            entry.record(at(2), "later output").unwrap();
            for _ in 0..100 {
                if errors.lock().unwrap().len() == 1 {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            assert_eq!(errors.lock().unwrap().len(), 1);
            assert_eq!(entry.stop("手动停止").unwrap_err(), error);
        }
    }

    #[test]
    fn mark_connected_reports_reconnection() {
        let path = temp_log_path();
        let entry = LogEntry::new(
            path.clone(),
            std::fs::File::create(&path).unwrap(),
            LogFormat::Text,
            false,
            false,
            false,
            |_| {},
        )
        .unwrap();
        assert!(!entry.mark_connected());
        assert!(entry.mark_connected());
        entry.stop("会话已关闭").unwrap();
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn sanitize_label_keeps_readable_names() {
        assert_eq!(sanitize_label("web-01.example.com"), "web-01.example.com");
        assert_eq!(sanitize_label("生产环境 Web 服务器"), "生产环境_Web_服务器");
        assert_eq!(sanitize_label("a///b:"), "a_b");
        assert_eq!(sanitize_label("___"), "session");
        assert_eq!(sanitize_label(""), "session");
        assert_eq!(sanitize_label("root@10.0.0.1:22"), "root_10.0.0.1_22");
        let long = sanitize_label("x".repeat(100).as_str());
        assert_eq!(long.chars().count(), 60);
    }

    #[test]
    fn next_log_file_never_collides() {
        let dir = std::env::temp_dir().join(format!("nebula-logdir-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let first = next_log_file(&dir, "web", "2026-10-11_10-00-00");
        assert_eq!(first.file_name().unwrap(), "web_2026-10-11_10-00-00.log");
        std::fs::File::create(&first).unwrap();
        let second = next_log_file(&dir, "web", "2026-10-11_10-00-00");
        assert_eq!(second.file_name().unwrap(), "web_2026-10-11_10-00-00_2.log");
        std::fs::File::create(&second).unwrap();
        let third = next_log_file(&dir, "web", "2026-10-11_10-00-00");
        assert_eq!(third.file_name().unwrap(), "web_2026-10-11_10-00-00_3.log");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn open_log_file_picks_free_name_with_owner_only_mode() {
        let dir = std::env::temp_dir().join(format!("nebula-logdir-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let (path, handle) = open_log_file(&dir, "web", "2026-10-11_10-00-00").unwrap();
        drop(handle);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        let (path2, handle2) = open_log_file(&dir, "web", "2026-10-11_10-00-00").unwrap();
        drop(handle2);
        assert_ne!(path, path2);
        assert!(path2
            .file_name()
            .unwrap()
            .to_string_lossy()
            .ends_with("_2.log"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    // ---- Asciicast v2 (.cast) ----

    fn temp_cast_path() -> PathBuf {
        std::env::temp_dir().join(format!("nebula-cast-{}.cast", uuid::Uuid::new_v4()))
    }

    #[test]
    fn cast_files_use_cast_extension() {
        let dir = std::env::temp_dir().join(format!("nebula-castdir-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = next_log_file_ext(&dir, "web", "2026-10-11_10-00-00", "cast");
        assert_eq!(p.file_name().unwrap(), "web_2026-10-11_10-00-00.cast");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn cast_mode_writes_v2_header_and_jsonl_events() {
        let path = temp_cast_path();
        let entry = LogEntry::new(
            path.clone(),
            std::fs::File::create(&path).unwrap(),
            LogFormat::Cast,
            false,
            false,
            false,
            |_| {},
        )
        .unwrap();
        entry.push_header("web-01", "root@10.0.0.1:22", 120, 40);
        entry.set_preamble(vec!["old line".into()]);
        entry.record(at(1), "hello\r\n").unwrap();
        entry.record_resize(132, 43);
        entry.record(at(3), "world\r\n").unwrap();
        entry.stop("会话已关闭").unwrap();

        let content = std::fs::read_to_string(&path).unwrap();
        let mut lines = content.lines();
        let header: serde_json::Value = serde_json::from_str(lines.next().unwrap()).unwrap();
        assert_eq!(header["version"], 2);
        assert_eq!(header["width"], 120);
        assert_eq!(header["height"], 40);
        assert_eq!(header["title"], "web-01");
        assert!(header["timestamp"].as_i64().unwrap() > 0);

        let mut prev = -1.0f64;
        let (mut o, mut r) = (0, 0);
        for line in lines {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let v: serde_json::Value = serde_json::from_str(line).unwrap();
            let arr = v.as_array().unwrap();
            let secs = arr[0].as_f64().unwrap();
            assert!(secs >= prev, "时间戳必须单调不减");
            prev = secs;
            match arr[1].as_str().unwrap() {
                "o" => {
                    o += 1;
                    assert!(arr[2].is_string());
                }
                "r" => {
                    r += 1;
                    assert_eq!(arr[2].as_str().unwrap(), "132x43");
                }
                other => panic!("未知事件类型 {}", other),
            }
        }
        assert!(o >= 2, "至少两条 o 事件(含 preamble)");
        assert_eq!(r, 1, "仅一次 resize");
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn cast_writer_emits_monotonic_elapsed_and_dedups_resize() {
        let mut w = CastWriter::new();
        let mut out = String::new();
        let t0 = Local.with_ymd_and_hms(2026, 10, 11, 14, 0, 0).unwrap();
        w.write_header("web-01", 80, 24, t0, &mut out);
        w.output(t0 + std::time::Duration::from_secs(1), "a", &mut out);
        w.resize(t0 + std::time::Duration::from_secs(2), 100, 30, &mut out);
        w.resize(t0 + std::time::Duration::from_secs(3), 100, 30, &mut out); // 同尺寸忽略
        w.output(t0 + std::time::Duration::from_secs(4), "b", &mut out);

        let mut lines = out.lines();
        let header: serde_json::Value = serde_json::from_str(lines.next().unwrap()).unwrap();
        assert_eq!(header["version"], 2);
        let mut stamps: Vec<f64> = Vec::new();
        let mut r = 0;
        for line in lines {
            let v: serde_json::Value = serde_json::from_str(line).unwrap();
            let arr = v.as_array().unwrap();
            stamps.push(arr[0].as_f64().unwrap());
            if arr[1].as_str() == Some("r") {
                r += 1;
            }
        }
        assert_eq!(r, 1, "重复尺寸不应重复写 r");
        assert_eq!(stamps.len(), 3);
        for pair in stamps.windows(2) {
            assert!(pair[1] > pair[0], "elapsed 必须严格递增");
        }
        assert!((stamps[0] - 1.0).abs() < 1e-6);
        assert!((stamps[1] - 2.0).abs() < 1e-6);
        assert!((stamps[2] - 4.0).abs() < 1e-6);
    }

    #[test]
    fn read_cast_parses_header_events_and_duration() {
        let path = temp_cast_path();
        let body = concat!(
            "{\"version\":2,\"width\":90,\"height\":30,\"timestamp\":1700000000,\"title\":\"box\"}\n",
            "[0.5, \"o\", \"hi\"]\n",
            "# 注释行应被跳过\n",
            "[1.25, \"r\", \"100x40\"]\n",
            "[3.5, \"o\", \"bye\"]\n",
        );
        std::fs::write(&path, body).unwrap();
        let parsed = read_cast(&path).unwrap();
        assert_eq!(parsed["header"]["version"], 2);
        assert_eq!(parsed["header"]["title"], "box");
        assert_eq!(parsed["events"].as_array().unwrap().len(), 3);
        assert!((parsed["durationSec"].as_f64().unwrap() - 3.5).abs() < 1e-6);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn read_cast_rejects_wrong_version_and_oversize() {
        let path = temp_cast_path();
        std::fs::write(&path, "{\"version\":1,\"width\":80,\"height\":24}\n").unwrap();
        let err = read_cast(&path).unwrap_err();
        assert!(err.contains("version"), "错误信息应指出 version: {}", err);
        std::fs::remove_file(&path).unwrap();

        let big = temp_cast_path();
        let f = std::fs::File::create(&big).unwrap();
        f.set_len(MAX_CAST_BYTES + 1).unwrap();
        drop(f);
        let err = read_cast(&big).unwrap_err();
        assert!(err.contains("过大"), "错误信息应指出过大: {}", err);
        std::fs::remove_file(big).unwrap();
    }

    #[test]
    fn scan_cast_dir_lists_only_cast_sorted_with_meta() {
        let dir = std::env::temp_dir().join(format!("nebula-castscan-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("a.cast"),
            "{\"version\":2,\"width\":80,\"height\":24,\"timestamp\":1,\"title\":\"web\"}\n[1.5,\"o\",\"x\"]\n",
        )
        .unwrap();
        std::fs::write(
            dir.join("c.cast"),
            "{\"version\":2,\"width\":80,\"height\":24,\"timestamp\":2,\"title\":\"db\"}\n[3.25,\"o\",\"y\"]\n",
        )
        .unwrap();
        std::fs::write(dir.join("b.log"), "not a cast").unwrap();
        let list = scan_cast_dir(&dir);
        assert_eq!(list.len(), 2, "只应列出 .cast");
        let names: Vec<&str> = list.iter().map(|c| c.name.as_str()).collect();
        assert!(names.contains(&"a.cast") && names.contains(&"c.cast"));
        let a = list.iter().find(|c| c.name == "a.cast").unwrap();
        assert_eq!(a.title, "web");
        assert!((a.duration_sec - 1.5).abs() < 1e-6);
        assert!(a.size > 0 && a.mtime > 0);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn peek_cast_tail_boundary_split_multibyte_utf8_keeps_duration() {
        // 回归:尾部 8 KiB 边界恰好切断多字节 UTF-8 字符(如中文输出)时,
        // 旧实现 read_to_string 返回 InvalidData → 时长静默归零(列表显 0:00)。
        // 新实现按字节读 + from_utf8_lossy + 丢弃残缺首行,应仍解析出最后一条事件的秒数。
        let dir = std::env::temp_dir().join(format!("nebula-castutf8-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();

        let header =
            "{\"version\":2,\"width\":80,\"height\":24,\"timestamp\":1,\"title\":\"中文\"}\n";
        let final_line = "[7.500000, \"o\", \"END\"]\n";
        // 构造:让 "中" 的 3 字节恰好横跨 8 KiB 尾部边界(边界落在其第 2 个字节)。
        // 推导见下:total 尾长固定 8192,使 size - 8192 == 字符起始 + 1。
        let tail_fixed = 3usize; // 大事件行尾 `"]\n`? 实为 `"` `]` `\n` 共 3 字节
        let m = 8192usize + 1 - 3 - tail_fixed - final_line.len();
        let data = format!("{}{}{}", "a".repeat(10), "中", "a".repeat(m));
        let body = format!("{}[0.000000, \"o\", \"{}\"]\n{}", header, data, final_line);
        let path = dir.join("cn.cast");
        std::fs::write(&path, body.as_bytes()).unwrap();

        // 断言构造确实把边界切在多字节字符中间(否则本回归测不到目标路径)。
        let bytes = std::fs::read(&path).unwrap();
        let size = bytes.len();
        let boundary = size - 8192;
        assert!(
            boundary > 0 && (bytes[boundary] & 0xC0) == 0x80,
            "构造应让 8KiB 边界落在多字节字符的续字节上(实际 byte=0x{:02X})",
            bytes[boundary]
        );

        let list = scan_cast_dir(&dir);
        let item = list
            .iter()
            .find(|c| c.name == "cn.cast")
            .expect("应扫描到该录像");
        assert!(
            (item.duration_sec - 7.5).abs() < 1e-6,
            "边界切断多字节字符时时长仍应为 7.5,实际 {}",
            item.duration_sec
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    // ---- 录像重命名 / 删除(#5)----

    fn cast_dir() -> PathBuf {
        std::env::temp_dir().join(format!("nebula-castops-{}", uuid::Uuid::new_v4()))
    }

    fn write_cast(dir: &Path, name: &str) -> PathBuf {
        std::fs::create_dir_all(dir).unwrap();
        let path = dir.join(name);
        std::fs::write(&path, b"{\"version\": 2}\n[0.0, \"o\", \"hi\"]\n").unwrap();
        path
    }

    #[test]
    fn sanitize_cast_name_strips_paths_and_illegal_chars() {
        assert_eq!(sanitize_cast_name("demo"), "demo.cast");
        assert_eq!(sanitize_cast_name("demo.cast"), "demo.cast");
        assert_eq!(sanitize_cast_name("  demo  "), "demo.cast");
        // 目录成分只认最后一段:绝不能把 ../ 带进新文件名
        assert_eq!(sanitize_cast_name("../../etc/passwd"), "passwd.cast");
        assert_eq!(sanitize_cast_name("/var/log/web-1.cast"), "web-1.cast");
        assert_eq!(sanitize_cast_name("a:b*c?d"), "a-b-c-d.cast");
        assert_eq!(sanitize_cast_name("a    b"), "a b.cast");
        // 非法字符换成的 `-` 不在首尾留残渣,也不进扩展名
        assert_eq!(sanitize_cast_name("回放 *"), "回放.cast");
        assert_eq!(sanitize_cast_name("<机密>"), "机密.cast");
        assert_eq!(sanitize_cast_name("a*"), "a.cast");
        // 清洗后为空 / 只剩点 → 空串(调用方据此拒绝)
        assert_eq!(sanitize_cast_name(""), "");
        assert_eq!(sanitize_cast_name("   "), "");
        assert_eq!(sanitize_cast_name(".cast"), "");
        assert_eq!(sanitize_cast_name(".."), "");
    }

    #[test]
    fn cast_in_log_dir_blocks_traversal_and_non_cast() {
        let dir = cast_dir();
        let path = write_cast(&dir, "ok.cast");
        assert!(cast_in_log_dir(&dir, &path.to_string_lossy()).is_ok());

        // 目录外文件:即使扩展名是 .cast 也拒绝
        let outside = write_cast(&std::env::temp_dir(), "outside.cast");
        let err = cast_in_log_dir(&dir, &outside.to_string_lossy()).unwrap_err();
        assert!(err.contains("录像目录内"), "应拦目录外文件:{err}");

        // `..` 穿越:指向目录外
        let sneaky = dir.join("..").join("outside.cast");
        assert!(cast_in_log_dir(&dir, &sneaky.to_string_lossy()).is_err());

        // 非 .cast 扩展名
        let txt = write_cast(&dir, "note.txt");
        assert!(cast_in_log_dir(&dir, &txt.to_string_lossy())
            .unwrap_err()
            .contains(".cast"));

        // 不存在的文件
        let missing = dir.join("nope.cast");
        assert!(cast_in_log_dir(&dir, &missing.to_string_lossy()).is_err());

        std::fs::remove_file(&outside).unwrap();
        std::fs::remove_file(&txt).unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn rename_cast_cleans_name_and_refuses_overwrite() {
        let dir = cast_dir();
        let path = write_cast(&dir, "old.cast");
        let (to, name) = rename_cast(&dir, &path.to_string_lossy(), "  新名字  ").unwrap();
        assert_eq!(name, "新名字.cast");
        assert!(to.exists(), "改名后新文件必须存在");
        assert!(!path.exists(), "旧文件名必须消失");

        // 同名冲突:绝不静默覆盖已有录像
        let other = write_cast(&dir, "keeper.cast");
        let err = rename_cast(&dir, &to.to_string_lossy(), "keeper").unwrap_err();
        assert!(err.contains("同名录像已存在"), "应拒绝覆盖:{err}");
        assert!(other.exists(), "被占用的目标文件必须原样保留");

        // 改成自己:拒绝(避免误判成功)
        assert!(rename_cast(&dir, &other.to_string_lossy(), "keeper.cast").is_err());

        // 清洗后为空:拒绝
        assert!(rename_cast(&dir, &other.to_string_lossy(), "   ").is_err());

        std::fs::remove_file(&to).unwrap();
        std::fs::remove_file(&other).unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn delete_cast_only_touches_files_inside_the_dir() {
        let dir = cast_dir();
        let path = write_cast(&dir, "gone.cast");
        delete_cast(&dir, &path.to_string_lossy()).unwrap();
        assert!(!path.exists(), "删除后文件必须消失");

        // 目录外文件即使扩展名正确也不能删
        let outside = write_cast(&std::env::temp_dir(), "keep-me.cast");
        assert!(delete_cast(&dir, &outside.to_string_lossy()).is_err());
        assert!(outside.exists(), "目录外文件必须原样保留");

        // 不存在 / 非 .cast 同样拒绝
        assert!(delete_cast(&dir, &dir.join("nope.cast").to_string_lossy()).is_err());

        std::fs::remove_file(&outside).unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }
}
