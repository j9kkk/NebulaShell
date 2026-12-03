//! 结构化 `edit_file`：预演 Unified Diff → 人工确认 → 带 `.bak` 与 SHA256 校验
//! 写入 → 一键回滚。
//!
//! 设计要点：
//! - 所有文件操作都走 [`EditIo`] 抽象：生产实现是 SFTP，单测用内存实现，两边跑
//!   的是同一套「预演/写入/回滚」判定逻辑。
//! - 预演与写入是两次独立调用：写入必须带来预演时的原文件 SHA256 与预期写后
//!   SHA256，任何一个对不上都拒绝落盘（防并发竞态覆盖）。
//! - 写入前先把原内容写进 `<path>.bak`（保留原权限），回滚时再校验当前文件
//!   SHA256 仍等于刚写入的值，外部又改过就拒绝静默覆盖。

use async_trait::async_trait;
use serde_json::Value;
use sha2::{Digest, Sha256};

/// 单文件上限：配置文件超过这个大小就不该用 AI 直接改。
pub const EDIT_MAX: usize = 512 * 1024;
/// 预演行数上限：超出只截断展示，不影响写入内容。
const DIFF_ROW_MAX: usize = 4000;

#[derive(Debug, Clone, Default)]
pub struct FileMeta {
    pub size: u64,
    pub is_dir: bool,
    pub mode: Option<u32>,
}

/// 远程文件访问抽象（读 / 写 / stat / rename / remove），生产实现见 `mod.rs` 的 `SftpIo`。
#[async_trait]
pub trait EditIo: Send + Sync {
    async fn stat(&self, path: &str) -> Result<FileMeta, String>;
    async fn read(&self, path: &str) -> Result<Vec<u8>, String>;
    async fn write(&self, path: &str, data: &[u8], mode: Option<u32>) -> Result<(), String>;
    /// 覆盖式重命名：把已经写好的临时文件原子替换到目标路径。
    /// 服务端不支持时返回 Err，由 [`write_atomic`] 回落到直接覆盖写。
    async fn rename(&self, from: &str, to: &str) -> Result<(), String> {
        let _ = (from, to);
        Err("rename unsupported".to_string())
    }
    /// 清理临时文件（回落路径用）。
    async fn remove(&self, path: &str) -> Result<(), String> {
        let _ = path;
        Err("remove unsupported".to_string())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EditError {
    Denied(String),
    Binary(String),
    TooLarge(String),
    NotFound(String),
    Invalid(String),
    /// 预演与写入之间文件被改动（或者写入带来的预期 SHA 与预演不符）。
    Conflict(String),
    /// 回滚时文件已被外部修改。
    Modified(String),
    Io(String),
}

impl EditError {
    pub fn code(&self) -> &'static str {
        match self {
            EditError::Denied(_) => "path_denied",
            EditError::Binary(_) => "binary",
            EditError::TooLarge(_) => "too_large",
            EditError::NotFound(_) => "not_found",
            EditError::Invalid(_) => "invalid",
            EditError::Conflict(_) => "conflict",
            EditError::Modified(_) => "modified",
            EditError::Io(_) => "failed",
        }
    }

    pub fn message(&self) -> String {
        match self {
            EditError::Denied(p) => format!("{p} 属于密钥/凭据类敏感文件，AI 工具不允许修改"),
            EditError::Binary(p) => format!("{p} 是二进制文件，不支持按文本修改"),
            EditError::TooLarge(p) => format!("{p} 超过 {} KB，不支持直接修改", EDIT_MAX / 1024),
            EditError::NotFound(p) => format!("文件不存在：{p}"),
            EditError::Invalid(m)
            | EditError::Conflict(m)
            | EditError::Modified(m)
            | EditError::Io(m) => m.clone(),
        }
    }
}

/// 一次替换请求：要么「精确文本块替换」，要么「行范围替换」，二选一。
#[derive(Debug, Clone, Default)]
pub struct EditSpec {
    pub search: Option<String>,
    pub replace: Option<String>,
    pub start_line: Option<usize>,
    pub end_line: Option<usize>,
    pub content: Option<String>,
}

impl EditSpec {
    pub fn from_args(args: &Value) -> Result<Self, EditError> {
        let s = |k: &str| {
            args[k]
                .as_str()
                .map(str::to_string)
                .filter(|v| !v.is_empty() || k == "content" || k == "replace")
        };
        let spec = EditSpec {
            search: s("search"),
            replace: s("replace"),
            start_line: args["startLine"].as_u64().map(|v| v as usize),
            end_line: args["endLine"].as_u64().map(|v| v as usize),
            content: s("content"),
        };
        let text_mode = spec.search.is_some();
        let range_mode = spec.start_line.is_some() || spec.end_line.is_some();
        if text_mode && range_mode {
            return Err(EditError::Invalid(
                "search/replace 与 startLine/endLine 只能二选一".to_string(),
            ));
        }
        if !text_mode && !range_mode {
            return Err(EditError::Invalid(
                "缺少修改方式：提供 search+replace（精确文本块）或 startLine+endLine+content（行范围）"
                    .to_string(),
            ));
        }
        if text_mode && spec.replace.is_none() {
            return Err(EditError::Invalid(
                "提供 search 时必须同时提供 replace".to_string(),
            ));
        }
        if range_mode && (spec.start_line.is_none() || spec.end_line.is_none()) {
            return Err(EditError::Invalid(
                "行范围替换必须同时提供 startLine 与 endLine".to_string(),
            ));
        }
        Ok(spec)
    }

    fn is_text(&self) -> bool {
        self.search.is_some()
    }
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    let out = h.finalize();
    let mut s = String::with_capacity(out.len() * 2);
    for b in out {
        s.push_str(&format!("{b:02x}"));
    }
    s
}

/// 备份文件与目标同目录同名，追加 `.bak`（覆盖式保留最近一次原始内容）。
pub fn backup_path(real: &str) -> String {
    format!("{real}.bak")
}

/// 同目录唯一临时文件：先写它再 rename 覆盖目标，网络中断不会留下半截配置文件。
fn temp_path(real: &str) -> String {
    let n = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{real}.nbx{n}.tmp")
}

/// 权限位只传低 12 位：`S_IFREG` 等文件类型高位（`0o100644`）有些 SFTP 服务端会直接拒绝。
pub fn perm_bits(mode: Option<u32>) -> Option<u32> {
    mode.map(|m| m & 0o7777)
}

/// 原子写入：先写同目录临时文件，再 rename 覆盖目标（SFTP 的 posix-rename）。
/// 服务端不支持覆盖式 rename（或缺该扩展）时清理临时文件，回落成直接覆盖写——
/// 这条路径下 `.bak` 仍然保留了原内容，可以一键回滚。
pub async fn write_atomic(
    io: &dyn EditIo,
    real: &str,
    data: &[u8],
    mode: Option<u32>,
) -> Result<(), String> {
    let tmp = temp_path(real);
    if let Err(e) = io.write(&tmp, data, mode).await {
        let _ = io.remove(&tmp).await;
        return Err(e);
    }
    match io.rename(&tmp, real).await {
        Ok(()) => Ok(()),
        Err(_) => {
            let _ = io.remove(&tmp).await;
            io.write(real, data, mode).await
        }
    }
}

pub fn looks_binary(b: &[u8]) -> bool {
    super::files::looks_binary(b)
}

fn mode_text(mode: Option<u32>) -> String {
    match mode {
        Some(m) => format!("{:04o}", m & 0o7777),
        None => String::from("—"),
    }
}

pub fn mode_display(mode: Option<u32>) -> String {
    mode_text(mode)
}

/// 统一 diff 的一行：`kind` 为 del / add，行号是原文件/新文件里的 1 基行号。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiffRow {
    pub kind: &'static str,
    pub ln: usize,
    pub text: String,
}

#[derive(Debug, Clone)]
pub struct Change {
    pub new_text: String,
    pub rows: Vec<DiffRow>,
    pub added: usize,
    pub removed: usize,
    pub truncated: bool,
}

fn lines_of(text: &str) -> Vec<&str> {
    text.split('\n').collect()
}

fn push_rows(
    rows: &mut Vec<DiffRow>,
    truncated: &mut bool,
    kind: &'static str,
    start: usize,
    lines: &[&str],
) {
    for (i, line) in lines.iter().enumerate() {
        if rows.len() >= DIFF_ROW_MAX {
            *truncated = true;
            return;
        }
        rows.push(DiffRow {
            kind,
            ln: start + i,
            text: (*line).to_string(),
        });
    }
}

/// 把 `[from, to)` 扩到行边界：起点回到所在行行首，终点停在所在行行尾（不含换行）。
/// `to` 正好落在行首（前一个字节是 `\n`）或文件末尾时不吞下一行 —— 整行 `search`
/// 以 `\n` 结尾时，diff 只能显示被删掉的那一行，不能把下一行也算成删除。
fn line_span(text: &str, from: usize, to: usize) -> (usize, usize) {
    let from = from.min(text.len());
    let to = to.min(text.len()).max(from);
    let start = text[..from].rfind('\n').map(|i| i + 1).unwrap_or(0);
    let end = if to >= text.len() || text[..to].ends_with('\n') {
        to
    } else {
        text[to..].find('\n').map(|i| to + i).unwrap_or(text.len())
    };
    (start, end)
}

/// 计算替换后的内容与逐行 diff（不做任何 IO）。
pub fn compute_change(old: &str, spec: &EditSpec) -> Result<Change, EditError> {
    if spec.is_text() {
        let search = spec.search.clone().unwrap_or_default();
        let replace = spec.replace.clone().unwrap_or_default();
        if search.is_empty() {
            return Err(EditError::Invalid("search 不能为空".to_string()));
        }
        let hits = old.matches(&search).count();
        if hits == 0 {
            return Err(EditError::Invalid(
                "要替换的文本在文件中不存在（请先用 read_file 确认原文）".to_string(),
            ));
        }
        if hits > 1 {
            return Err(EditError::Invalid(format!(
                "要替换的文本在文件中出现 {hits} 次，无法唯一定位；请扩大上下文使其唯一"
            )));
        }
        let pos = old.find(&search).unwrap();
        let mut new_text = String::with_capacity(old.len());
        new_text.push_str(&old[..pos]);
        new_text.push_str(&replace);
        new_text.push_str(&old[pos + search.len()..]);
        if new_text == old {
            return Err(EditError::Invalid("替换后内容没有变化".to_string()));
        }
        // Diff 按「完整行」展示（和真实运维看配置的习惯一致）：把命中块扩到所在行边界，
        // 行号也按文件真实行号标注，而不是只显示 search 片段本身。
        let (line_start, line_end) = line_span(old, pos, pos + search.len());
        let start_line = old[..line_start].matches('\n').count() + 1;
        let after = pos + replace.len();
        let (_, new_end) = line_span(&new_text, line_start, after);
        let block = |text: &str, from: usize, to: usize| -> Vec<String> {
            if to <= from {
                return Vec::new();
            }
            // 行块末尾的换行属于分隔符，不算「一行」；否则 diff 会凭空多出一条空删除/空新增。
            let raw = &text[from..to];
            let body = raw.strip_suffix('\n').unwrap_or(raw);
            if body.is_empty() {
                return Vec::new();
            }
            lines_of(body).iter().map(|s| (*s).to_string()).collect()
        };
        let old_block = block(old, line_start, line_end);
        let new_block = block(&new_text, line_start, new_end);
        let old_refs: Vec<&str> = old_block.iter().map(String::as_str).collect();
        let new_refs: Vec<&str> = new_block.iter().map(String::as_str).collect();
        let mut rows = Vec::new();
        let mut truncated = false;
        push_rows(&mut rows, &mut truncated, "del", start_line, &old_refs);
        push_rows(&mut rows, &mut truncated, "add", start_line, &new_refs);
        Ok(Change {
            new_text,
            rows,
            added: new_block.len(),
            removed: old_block.len(),
            truncated,
        })
    } else {
        let start = spec.start_line.unwrap_or(0);
        let end = spec.end_line.unwrap_or(0);
        let old_lines = lines_of(old);
        if start == 0 {
            return Err(EditError::Invalid("startLine 从 1 开始计数".to_string()));
        }
        if end < start {
            return Err(EditError::Invalid("endLine 不能小于 startLine".to_string()));
        }
        if end > old_lines.len() {
            return Err(EditError::Invalid(format!(
                "行范围 {start}-{end} 超出文件范围（共 {} 行）",
                old_lines.len()
            )));
        }
        let mut lines: Vec<String> = old_lines.iter().map(|l| (*l).to_string()).collect();
        let content = spec.content.clone().unwrap_or_default();
        // 空 content = 删除这段行；否则按行替换（保留用户给出的换行结构）。
        let new_lines: Vec<String> = if content.is_empty() {
            Vec::new()
        } else {
            content.split('\n').map(str::to_string).collect()
        };
        let old_block: Vec<String> = lines[start - 1..end].to_vec();
        lines.splice(start - 1..end, new_lines.iter().cloned());
        let new_text = lines.join("\n");
        if new_text == old {
            return Err(EditError::Invalid("替换后内容没有变化".to_string()));
        }
        let old_refs: Vec<&str> = old_block.iter().map(String::as_str).collect();
        let new_refs: Vec<&str> = new_lines.iter().map(String::as_str).collect();
        let mut rows = Vec::new();
        let mut truncated = false;
        push_rows(&mut rows, &mut truncated, "del", start, &old_refs);
        push_rows(&mut rows, &mut truncated, "add", start, &new_refs);
        Ok(Change {
            new_text,
            rows,
            added: new_refs.len(),
            removed: old_refs.len(),
            truncated,
        })
    }
}

/// 标准 Unified Diff 文本（带 @@ 行号头），用于回填模型与审计日志。
pub fn diff_text_from(
    path: &str,
    rows: &[DiffRow],
    added: usize,
    removed: usize,
    truncated: bool,
) -> String {
    let old_start = rows.first().map(|r| r.ln).unwrap_or(1);
    let mut out =
        format!("--- a{path}\n+++ b{path}\n@@ -{old_start},{removed} +{old_start},{added} @@\n");
    for r in rows {
        out.push(if r.kind == "del" { '-' } else { '+' });
        out.push_str(&r.text);
        out.push('\n');
    }
    if truncated {
        out.push_str("…（diff 过长，已截断）\n");
    }
    out
}

pub fn diff_text(path: &str, change: &Change) -> String {
    diff_text_from(
        path,
        &change.rows,
        change.added,
        change.removed,
        change.truncated,
    )
}

#[derive(Debug, Clone)]
pub struct Preview {
    pub path: String,
    pub mode: Option<u32>,
    pub old_sha: String,
    pub new_sha: String,
    pub new_text: String,
    pub rows: Vec<DiffRow>,
    pub added: usize,
    pub removed: usize,
    pub truncated: bool,
    pub backup: String,
}

fn guard_path(path: &str) -> Result<(), EditError> {
    if crate::ai_exec_guard::path_policy(path) == crate::ai_exec_guard::PathPolicy::Deny {
        return Err(EditError::Denied(path.to_string()));
    }
    Ok(())
}

async fn load(io: &dyn EditIo, real: &str) -> Result<(FileMeta, Vec<u8>, String), EditError> {
    guard_path(real)?;
    let meta = io.stat(real).await.map_err(|e| {
        let lower = e.to_ascii_lowercase();
        if lower.contains("no such file")
            || lower.contains("nosuchfile")
            || lower.contains("not found")
        {
            EditError::NotFound(real.to_string())
        } else {
            EditError::Io(e)
        }
    })?;
    if meta.is_dir {
        return Err(EditError::Invalid(format!(
            "{real} 是目录，不能用 edit_file 修改"
        )));
    }
    if meta.size as usize > EDIT_MAX {
        return Err(EditError::TooLarge(real.to_string()));
    }
    let bytes = io.read(real).await.map_err(EditError::Io)?;
    if bytes.len() > EDIT_MAX {
        return Err(EditError::TooLarge(real.to_string()));
    }
    if looks_binary(&bytes) {
        return Err(EditError::Binary(real.to_string()));
    }
    let sha = sha256_hex(&bytes);
    Ok((meta, bytes, sha))
}

fn decode(bytes: &[u8], real: &str) -> Result<String, EditError> {
    String::from_utf8(bytes.to_vec())
        .map_err(|_| EditError::Invalid(format!("{real} 不是 UTF-8 文本，无法按文本修改")))
}

/// 预演：只读，返回 diff / 权限 / 原文件与写后 SHA256 / 备份路径。
pub async fn preview(io: &dyn EditIo, real: &str, spec: &EditSpec) -> Result<Preview, EditError> {
    let (meta, bytes, old_sha) = load(io, real).await?;
    let old_text = decode(&bytes, real)?;
    let change = compute_change(&old_text, spec)?;
    let new_sha = sha256_hex(change.new_text.as_bytes());
    Ok(Preview {
        path: real.to_string(),
        mode: meta.mode,
        old_sha,
        new_sha,
        new_text: change.new_text,
        rows: change.rows,
        added: change.added,
        removed: change.removed,
        truncated: change.truncated,
        backup: backup_path(real),
    })
}

#[derive(Debug, Clone)]
pub struct Applied {
    pub path: String,
    pub previous_sha: String,
    pub written_sha: String,
    pub mode: Option<u32>,
    pub backup: String,
}

/// 写入：先校验当前 SHA256 == 预演时的 SHA256，再备份、落盘、回读校验。
pub async fn apply(
    io: &dyn EditIo,
    real: &str,
    spec: &EditSpec,
    expected_old_sha: &str,
    expected_new_sha: &str,
) -> Result<Applied, EditError> {
    if expected_old_sha.is_empty() || expected_new_sha.is_empty() {
        return Err(EditError::Invalid(
            "缺少预演时计算的 SHA256，必须先生成 Diff 预览再由用户确认写入".to_string(),
        ));
    }
    let (meta, bytes, current_sha) = load(io, real).await?;
    if current_sha != expected_old_sha {
        return Err(EditError::Conflict(format!(
            "文件在预览之后已被修改（当前 SHA256 {current_sha} ≠ 预览时 {expected_old_sha}），已拒绝写入；请重新生成 Diff 预览"
        )));
    }
    let old_text = decode(&bytes, real)?;
    let change = compute_change(&old_text, spec)?;
    let new_sha = sha256_hex(change.new_text.as_bytes());
    if new_sha != expected_new_sha {
        return Err(EditError::Conflict(
            "预演结果与本次修改不一致（预期写后 SHA256 不匹配），已拒绝写入".to_string(),
        ));
    }
    let backup = backup_path(real);
    write_atomic(io, &backup, &bytes, meta.mode)
        .await
        .map_err(|e| EditError::Io(format!("备份 {backup} 失败，未写入：{e}")))?;
    write_atomic(io, real, change.new_text.as_bytes(), meta.mode)
        .await
        .map_err(|e| EditError::Io(format!("写入 {real} 失败（原文件已备份到 {backup}）：{e}")))?;
    // 回读校验：确认落盘内容就是预演的那份，才能对外宣称 SHA256 校验通过。
    let after = io.read(real).await.map_err(EditError::Io)?;
    let written = sha256_hex(&after);
    if written != new_sha {
        return Err(EditError::Io(format!(
            "写入后回读校验失败（{written} ≠ {new_sha}），请用 {backup} 回滚"
        )));
    }
    Ok(Applied {
        path: real.to_string(),
        previous_sha: current_sha,
        written_sha: written,
        mode: meta.mode,
        backup,
    })
}

#[derive(Debug, Clone)]
pub struct RolledBack {
    pub path: String,
    pub restored_sha: String,
    pub mode: Option<u32>,
}

/// 回滚：当前 SHA256 必须仍等于刚写入的值，否则说明外部又改过，拒绝覆盖。
pub async fn rollback(
    io: &dyn EditIo,
    real: &str,
    written_sha: &str,
) -> Result<RolledBack, EditError> {
    if written_sha.is_empty() {
        return Err(EditError::Invalid(
            "缺少写入时的 SHA256，无法校验回滚".to_string(),
        ));
    }
    let (_, current, current_sha) = load(io, real).await?;
    let _ = current;
    if current_sha != written_sha {
        return Err(EditError::Modified(format!(
            "文件在写入后又被修改（当前 SHA256 {current_sha} ≠ 写入时 {written_sha}），已拒绝回滚以免覆盖他人改动"
        )));
    }
    let backup = backup_path(real);
    let backup_meta = io
        .stat(&backup)
        .await
        .map_err(|_| EditError::Io(format!("备份文件不存在：{backup}，无法回滚")))?;
    let original = io.read(&backup).await.map_err(EditError::Io)?;
    write_atomic(io, real, &original, backup_meta.mode)
        .await
        .map_err(|e| EditError::Io(format!("回滚写入 {real} 失败：{e}")))?;
    let after = io.read(real).await.map_err(EditError::Io)?;
    let restored = sha256_hex(&after);
    let expected = sha256_hex(&original);
    if restored != expected {
        return Err(EditError::Io(format!(
            "回滚后回读校验失败（{restored} ≠ {expected}）"
        )));
    }
    Ok(RolledBack {
        path: real.to_string(),
        restored_sha: restored,
        mode: backup_meta.mode,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::Mutex;

    #[derive(Default)]
    struct MemIo {
        files: Mutex<HashMap<String, (Vec<u8>, Option<u32>)>>,
        /// 模拟不支持覆盖式 rename 的 SFTP 服务端（write_atomic 应回落直接写）。
        no_rename: bool,
    }

    impl MemIo {
        fn without_rename() -> Self {
            Self {
                no_rename: true,
                ..Default::default()
            }
        }
        fn put(&self, path: &str, text: &str, mode: u32) {
            self.files
                .lock()
                .unwrap()
                .insert(path.to_string(), (text.as_bytes().to_vec(), Some(mode)));
        }
        fn get(&self, path: &str) -> Option<(Vec<u8>, Option<u32>)> {
            self.files.lock().unwrap().get(path).cloned()
        }
        fn set_raw(&self, path: &str, bytes: &[u8]) {
            if let Some((b, _)) = self.files.lock().unwrap().get_mut(path) {
                *b = bytes.to_vec();
            }
        }
        fn paths(&self) -> Vec<String> {
            self.files.lock().unwrap().keys().cloned().collect()
        }
    }

    #[async_trait]
    impl EditIo for MemIo {
        async fn stat(&self, path: &str) -> Result<FileMeta, String> {
            let (b, mode) = self
                .get(path)
                .ok_or_else(|| format!("no such file {path}"))?;
            Ok(FileMeta {
                size: b.len() as u64,
                is_dir: false,
                mode,
            })
        }
        async fn read(&self, path: &str) -> Result<Vec<u8>, String> {
            Ok(self
                .get(path)
                .ok_or_else(|| format!("no such file {path}"))?
                .0)
        }
        async fn write(&self, path: &str, data: &[u8], mode: Option<u32>) -> Result<(), String> {
            self.files
                .lock()
                .unwrap()
                .insert(path.to_string(), (data.to_vec(), mode));
            Ok(())
        }
        async fn rename(&self, from: &str, to: &str) -> Result<(), String> {
            if self.no_rename {
                return Err("rename unsupported by server".to_string());
            }
            let mut files = self.files.lock().unwrap();
            let v = files
                .remove(from)
                .ok_or_else(|| format!("no such file {from}"))?;
            files.insert(to.to_string(), v);
            Ok(())
        }
        async fn remove(&self, path: &str) -> Result<(), String> {
            self.files.lock().unwrap().remove(path);
            Ok(())
        }
    }

    const CONF: &str =
        "user nginx;\nworker_processes auto;\nevents {\n    worker_connections  1024;\n}\n";

    fn text_spec() -> EditSpec {
        EditSpec {
            search: Some("worker_connections  1024;".to_string()),
            replace: Some("worker_connections  4096;".to_string()),
            ..Default::default()
        }
    }

    #[test]
    fn text_replace_produces_numbered_diff_and_shas() {
        let spec = text_spec();
        let change = compute_change(CONF, &spec).unwrap();
        assert!(change.new_text.contains("4096"));
        assert_eq!(change.added, 1);
        assert_eq!(change.removed, 1);
        let del = change.rows.iter().find(|r| r.kind == "del").unwrap();
        assert_eq!(del.ln, 4, "worker_connections 在第 4 行");
        assert!(del.text.contains("1024"));
        let add = change.rows.iter().find(|r| r.kind == "add").unwrap();
        assert_eq!(add.ln, 4);
        assert!(add.text.contains("4096"));
        let text = diff_text("/etc/nginx/nginx.conf", &change);
        assert!(text.contains("@@ -4,1 +4,1 @@"), "{text}");
        assert!(text.contains("-    worker_connections  1024;"));
        assert!(text.contains("+    worker_connections  4096;"));
    }

    #[test]
    fn text_replace_requires_unique_match() {
        let spec = EditSpec {
            search: Some("nginx;".to_string()),
            replace: Some("nginx2;".to_string()),
            ..Default::default()
        };
        let err = compute_change("a nginx;\nb nginx;\n", &spec).unwrap_err();
        assert!(matches!(err, EditError::Invalid(_)));
        assert!(err.message().contains("2 次"), "{}", err.message());
        let missing = compute_change(
            CONF,
            &EditSpec {
                search: Some("listen 80;".into()),
                replace: Some("listen 8080;".into()),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert!(missing.message().contains("不存在"));
    }

    #[test]
    fn line_range_replace_and_delete() {
        let replace = EditSpec {
            start_line: Some(2),
            end_line: Some(2),
            content: Some("worker_processes 4;".to_string()),
            ..Default::default()
        };
        let change = compute_change(CONF, &replace).unwrap();
        assert_eq!(change.added, 1);
        assert_eq!(change.removed, 1);
        assert!(change.new_text.contains("worker_processes 4;"));
        assert!(!change.new_text.contains("auto"));

        let del = EditSpec {
            start_line: Some(4),
            end_line: Some(4),
            content: Some(String::new()),
            ..Default::default()
        };
        let change = compute_change(CONF, &del).unwrap();
        assert_eq!(change.removed, 1);
        assert_eq!(change.added, 0);
        assert!(!change.new_text.contains("worker_connections"));
    }

    #[test]
    fn spec_rejects_mixed_or_missing_modes() {
        let both = EditSpec::from_args(&serde_json::json!({
            "search": "a", "replace": "b", "startLine": 1, "endLine": 2, "content": "x"
        }))
        .unwrap_err();
        assert!(both.message().contains("二选一"));
        let none = EditSpec::from_args(&serde_json::json!({ "path": "/etc/x" })).unwrap_err();
        assert!(none.message().contains("缺少修改方式"));
        let only_start =
            EditSpec::from_args(&serde_json::json!({ "startLine": 3, "content": "x" }))
                .unwrap_err();
        assert!(only_start.message().contains("startLine"));
    }

    #[tokio::test]
    async fn preview_reports_mode_and_detects_binary_and_oversize() {
        let io = MemIo::default();
        io.put("/etc/nginx/nginx.conf", CONF, 0o644);
        let pv = preview(&io, "/etc/nginx/nginx.conf", &text_spec())
            .await
            .unwrap();
        assert_eq!(mode_display(pv.mode), "0644");
        assert_eq!(pv.old_sha.len(), 64);
        assert_eq!(pv.new_sha.len(), 64);
        assert_ne!(pv.old_sha, pv.new_sha);
        assert_eq!(pv.backup, "/etc/nginx/nginx.conf.bak");

        io.put("/etc/blob.bin", "abc\0\0def", 0o600);
        let err = preview(&io, "/etc/blob.bin", &text_spec())
            .await
            .unwrap_err();
        assert!(matches!(err, EditError::Binary(_)));

        let big = "x".repeat(EDIT_MAX + 8);
        io.put("/etc/big.conf", &big, 0o644);
        let err = preview(&io, "/etc/big.conf", &text_spec())
            .await
            .unwrap_err();
        assert!(matches!(err, EditError::TooLarge(_)), "{err:?}");
    }

    #[test]
    fn deny_paths_are_rejected_before_any_io() {
        // 密钥/凭据类路径：连 stat 都不做就该拒绝。
        for p in [
            "/root/.ssh/id_rsa",
            "~/.ssh/config",
            "/home/u/.aws/credentials",
        ] {
            assert!(matches!(guard_path(p), Err(EditError::Denied(_))), "{p}");
        }
        assert!(guard_path("/etc/nginx/nginx.conf").is_ok());
    }

    #[tokio::test]
    async fn apply_writes_bak_then_new_content_with_mode() {
        let io = MemIo::default();
        io.put("/etc/nginx/nginx.conf", CONF, 0o640);
        let spec = text_spec();
        let pv = preview(&io, "/etc/nginx/nginx.conf", &spec).await.unwrap();
        let done = apply(
            &io,
            "/etc/nginx/nginx.conf",
            &spec,
            &pv.old_sha,
            &pv.new_sha,
        )
        .await
        .unwrap();
        assert_eq!(done.written_sha, pv.new_sha);
        assert_eq!(done.previous_sha, pv.old_sha);
        assert_eq!(mode_display(done.mode), "0640");
        let (bak, bak_mode) = io.get("/etc/nginx/nginx.conf.bak").expect(".bak 必须生成");
        assert_eq!(String::from_utf8(bak).unwrap(), CONF);
        assert_eq!(bak_mode, Some(0o640), "备份保留原权限");
        let (now, mode) = io.get("/etc/nginx/nginx.conf").unwrap();
        assert!(String::from_utf8(now).unwrap().contains("4096"));
        assert_eq!(mode, Some(0o640), "写入后保留原权限");
    }

    #[tokio::test]
    async fn apply_refuses_when_file_changed_after_preview() {
        let io = MemIo::default();
        io.put("/etc/nginx/nginx.conf", CONF, 0o644);
        let spec = text_spec();
        let pv = preview(&io, "/etc/nginx/nginx.conf", &spec).await.unwrap();
        // 预演之后另一个管理员改了文件 → 当前 SHA 不再等于预览值。
        io.set_raw("/etc/nginx/nginx.conf", b"user nobody;\n");
        let err = apply(
            &io,
            "/etc/nginx/nginx.conf",
            &spec,
            &pv.old_sha,
            &pv.new_sha,
        )
        .await
        .unwrap_err();
        assert!(matches!(err, EditError::Conflict(_)), "{err:?}");
        assert!(err.message().contains("已被修改"));
        assert!(
            !io.paths().iter().any(|p| p.ends_with(".bak")),
            "竞态拒绝时不得留下 .bak"
        );
        assert_eq!(
            String::from_utf8(io.get("/etc/nginx/nginx.conf").unwrap().0).unwrap(),
            "user nobody;\n",
            "拒绝写入时原文件必须原样保留"
        );
    }

    #[tokio::test]
    async fn apply_requires_preview_shas() {
        let io = MemIo::default();
        io.put("/etc/nginx/nginx.conf", CONF, 0o644);
        let err = apply(&io, "/etc/nginx/nginx.conf", &text_spec(), "", "")
            .await
            .unwrap_err();
        assert!(matches!(err, EditError::Invalid(_)));
    }

    #[tokio::test]
    async fn rollback_restores_original_bytes_and_mode() {
        let io = MemIo::default();
        io.put("/etc/nginx/nginx.conf", CONF, 0o640);
        let spec = text_spec();
        let pv = preview(&io, "/etc/nginx/nginx.conf", &spec).await.unwrap();
        let done = apply(
            &io,
            "/etc/nginx/nginx.conf",
            &spec,
            &pv.old_sha,
            &pv.new_sha,
        )
        .await
        .unwrap();
        let back = rollback(&io, "/etc/nginx/nginx.conf", &done.written_sha)
            .await
            .unwrap();
        assert_eq!(back.restored_sha, pv.old_sha);
        assert_eq!(mode_display(back.mode), "0640");
        let (now, mode) = io.get("/etc/nginx/nginx.conf").unwrap();
        assert_eq!(
            String::from_utf8(now).unwrap(),
            CONF,
            "回滚必须恢复原文件内容"
        );
        assert_eq!(mode, Some(0o640), "回滚必须恢复原权限");
    }

    #[tokio::test]
    async fn rollback_refuses_after_external_modification() {
        let io = MemIo::default();
        io.put("/etc/nginx/nginx.conf", CONF, 0o644);
        let spec = text_spec();
        let pv = preview(&io, "/etc/nginx/nginx.conf", &spec).await.unwrap();
        let done = apply(
            &io,
            "/etc/nginx/nginx.conf",
            &spec,
            &pv.old_sha,
            &pv.new_sha,
        )
        .await
        .unwrap();
        io.set_raw("/etc/nginx/nginx.conf", b"# someone else edited\n");
        let err = rollback(&io, "/etc/nginx/nginx.conf", &done.written_sha)
            .await
            .unwrap_err();
        assert!(matches!(err, EditError::Modified(_)), "{err:?}");
        assert!(err.message().contains("拒绝回滚"));
        assert_eq!(
            String::from_utf8(io.get("/etc/nginx/nginx.conf").unwrap().0).unwrap(),
            "# someone else edited\n",
            "外部改动不能被静默覆盖"
        );
    }

    #[test]
    fn text_replace_whole_line_ending_with_newline_does_not_swallow_next_line() {
        // 整行删除：search 带末尾换行符，replace 为空。diff 只能删除那一行，
        // 不能把下一行（events { …）也算成被删除。
        let spec = EditSpec {
            search: Some("worker_processes auto;\n".to_string()),
            replace: Some(String::new()),
            ..Default::default()
        };
        let change = compute_change(CONF, &spec).unwrap();
        assert_eq!(change.removed, 1, "只删 1 行");
        assert_eq!(change.added, 0, "删除整行不产生新增行");
        assert!(!change.new_text.contains("worker_processes"));
        assert!(change.new_text.contains("events {"), "下一行必须原样保留");
        let dels: Vec<&str> = change
            .rows
            .iter()
            .filter(|r| r.kind == "del")
            .map(|r| r.text.as_str())
            .collect();
        assert_eq!(dels, vec!["worker_processes auto;"], "diff 不得吞掉下一行");
        assert_eq!(change.rows.len(), 1, "没有新增/多删行");
        assert_eq!(change.rows[0].ln, 2, "行号按真实文件行号");
        let text = diff_text("/etc/nginx/nginx.conf", &change);
        assert!(text.contains("@@ -2,1 +2,0 @@"), "{text}");
        assert!(!text.contains("events {"), "{text}");
    }

    #[test]
    fn text_replace_multiline_search_ending_with_newline_stops_at_boundary() {
        // 两行整体替换成一行：search 以换行结尾时不能把第三行也拉进 diff。
        let old = "a1\na2\na3\na4\n";
        let spec = EditSpec {
            search: Some("a2\na3\n".to_string()),
            replace: Some("b2\n".to_string()),
            ..Default::default()
        };
        let change = compute_change(old, &spec).unwrap();
        assert_eq!(change.new_text, "a1\nb2\na4\n");
        let dels: Vec<&str> = change
            .rows
            .iter()
            .filter(|r| r.kind == "del")
            .map(|r| r.text.as_str())
            .collect();
        let adds: Vec<&str> = change
            .rows
            .iter()
            .filter(|r| r.kind == "add")
            .map(|r| r.text.as_str())
            .collect();
        assert_eq!(dels, vec!["a2", "a3"]);
        assert_eq!(adds, vec!["b2"]);
        assert_eq!(change.removed, 2);
        assert_eq!(change.added, 1);
    }

    #[test]
    fn perm_bits_drops_file_type_bits() {
        // SFTP 的 stat 会带回 S_IFREG（0o100644）：写回时只能传 0o644。
        assert_eq!(perm_bits(Some(0o100644)), Some(0o644));
        assert_eq!(perm_bits(Some(0o644)), Some(0o644));
        assert_eq!(perm_bits(Some(0o100600)), Some(0o600));
        assert_eq!(perm_bits(None), None);
    }

    #[tokio::test]
    async fn apply_writes_through_temp_file_and_keeps_no_residue() {
        let io = MemIo::default();
        io.put("/etc/nginx/nginx.conf", CONF, 0o640);
        let spec = text_spec();
        let pv = preview(&io, "/etc/nginx/nginx.conf", &spec).await.unwrap();
        let done = apply(
            &io,
            "/etc/nginx/nginx.conf",
            &spec,
            &pv.old_sha,
            &pv.new_sha,
        )
        .await
        .unwrap();
        assert_eq!(done.written_sha, pv.new_sha);
        let residue: Vec<String> = io
            .paths()
            .into_iter()
            .filter(|p| p.ends_with(".tmp"))
            .collect();
        assert!(
            residue.is_empty(),
            "原子写入后不能留下临时文件：{residue:?}"
        );
        let (bak, bak_mode) = io.get("/etc/nginx/nginx.conf.bak").expect(".bak 必须生成");
        assert_eq!(String::from_utf8(bak).unwrap(), CONF);
        assert_eq!(bak_mode, Some(0o640));
    }

    #[tokio::test]
    async fn apply_and_rollback_fall_back_when_server_cannot_rename() {
        // 不支持覆盖式 rename 的服务端：回落直接覆盖写，内容与权限仍然正确，
        // 临时文件被清理，回滚同样可用。
        let io = MemIo::without_rename();
        io.put("/etc/nginx/nginx.conf", CONF, 0o640);
        let spec = text_spec();
        let pv = preview(&io, "/etc/nginx/nginx.conf", &spec).await.unwrap();
        let done = apply(
            &io,
            "/etc/nginx/nginx.conf",
            &spec,
            &pv.old_sha,
            &pv.new_sha,
        )
        .await
        .unwrap();
        let (now, mode) = io.get("/etc/nginx/nginx.conf").unwrap();
        assert!(String::from_utf8(now).unwrap().contains("4096"));
        assert_eq!(mode, Some(0o640), "回落路径也要保留原权限");
        assert!(
            !io.paths().iter().any(|p| p.ends_with(".tmp")),
            "回落路径必须清理临时文件"
        );
        let back = rollback(&io, "/etc/nginx/nginx.conf", &done.written_sha)
            .await
            .unwrap();
        assert_eq!(back.restored_sha, pv.old_sha);
        assert_eq!(
            String::from_utf8(io.get("/etc/nginx/nginx.conf").unwrap().0).unwrap(),
            CONF
        );
    }
}
