use chrono::{DateTime, Local};

use super::{sanitize_label, MAX_COLS, MAX_PENDING};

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
    pub(super) timestamps: bool,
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
    pub(super) fn flush_line(&mut self, at: DateTime<Local>, out: &mut String, allow_blank: bool) {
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
