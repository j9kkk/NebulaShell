use std::path::{Path, PathBuf};

use chrono::{DateTime, Local};

use super::friendly_io_error;
use super::worker::human_size;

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
    pub(super) fn new() -> Self {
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
    pub(super) fn write_header(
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

    pub(super) fn output(&mut self, at: DateTime<Local>, text: &str, out: &mut String) {
        self.ensure_started(at);
        let secs = self.elapsed(at);
        out.push_str(&format!(
            "[{:.6}, \"o\", {}]\n",
            secs,
            serde_json::to_string(text).unwrap_or_default()
        ));
    }

    pub(super) fn resize(&mut self, at: DateTime<Local>, cols: u32, rows: u32, out: &mut String) {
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

    pub(super) fn comment(&mut self, at: DateTime<Local>, text: &str, out: &mut String) {
        self.ensure_started(at);
        out.push_str(&format!("# {} {}\n", at.format("%Y-%m-%d %H:%M:%S"), text));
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
