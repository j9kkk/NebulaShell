use std::io::{BufWriter, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc};

use chrono::{DateTime, Local};

use super::cast::CastWriter;
use super::text_fmt::{RawFilter, TextFormatter};
use super::{fail_once, LogError, LogEvent, LogFormat, LogMsg};

// ===== 写入线程 =====

enum LogFormatState {
    Text(TextFormatter),
    Raw,
    Cast(CastWriter),
}

pub(super) struct Worker {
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
    #[allow(clippy::too_many_arguments)]
    pub(super) fn new(
        handle: std::fs::File,
        format: LogFormat,
        timestamps: bool,
        alt_screen: bool,
        queued: Arc<AtomicU64>,
        dropped: Arc<AtomicU64>,
        has_content: Arc<AtomicBool>,
        error: LogError,
        on_error: Box<dyn Fn(String) + Send>,
    ) -> Self {
        let state = match format {
            LogFormat::Text => LogFormatState::Text(TextFormatter::new(timestamps, alt_screen)),
            LogFormat::Raw => LogFormatState::Raw,
            LogFormat::Cast => LogFormatState::Cast(CastWriter::new()),
        };
        Self {
            writer: BufWriter::new(handle),
            format,
            state,
            raw_filter: RawFilter::new(),
            written: 0,
            queued,
            dropped,
            has_content,
            error,
            on_error,
        }
    }

    /// 后台写线程主循环:空闲即刷盘 —— recv 阻塞取一条,再把就绪的一并处理完,队列空了就 flush。
    /// 注意不能"try_recv 探测空闲"——Ok 分支会把消息吞掉丢弃。
    pub(super) fn spawn(
        mut self,
        receiver: mpsc::Receiver<LogMsg>,
    ) -> std::io::Result<std::thread::JoinHandle<()>> {
        std::thread::Builder::new()
            .name("session-log".into())
            .spawn(move || {
                while let Ok(msg) = receiver.recv() {
                    self.process(msg);
                    while let Ok(next) = receiver.try_recv() {
                        self.process(next);
                    }
                    self.flush();
                }
                self.flush();
            })
    }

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
            #[cfg(test)]
            LogMsg::Pause { entered, release } => {
                let _ = entered.send(());
                let _ = release.recv();
            }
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
            self.has_content.store(true, Ordering::Release);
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
        self.has_content.store(true, Ordering::Release);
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
        self.has_content.store(true, Ordering::Release);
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

pub(super) fn human_size(bytes: u64) -> String {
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
