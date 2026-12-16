//! AI 主机工具：`ai:tool-exec` / `ai:tool-cancel` / `ai:guard-classify` /
//! `ai:tool-audit` 的实现。
//!
//! 前端驱动工具循环，这里无状态执行：每次调用都重新分级，档位只信这里算出的
//! 结果。前端传来的 `confirmed` 只表示「用户看过 `confirmedTier` 档的确认卡」，
//! 档位升高（改后执行、写入目标变成已存在文件）必须重新确认。

mod edit;
mod files;
mod hostinfo;
mod run;
#[cfg(test)]
mod tests;

use crate::ai_exec_guard::grant::{self, GrantTarget};
use crate::ai_exec_guard::{
    classify, preview_command, resolve_path, GuardCtx, Tier, Verdict, R_OVERWRITE_EXISTING,
};
use crate::commands::AppState;
use async_trait::async_trait;
use edit::{EditError, EditSpec};
use files::PathError;
use run::{RunEnd, RunSpec};
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::{FileAttributes, OpenFlags};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::Write;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tokio::io::AsyncWriteExt;

/// 正在执行的工具调用的取消标记（toolRunId → flag）。
fn runs() -> &'static Mutex<HashMap<String, Arc<AtomicBool>>> {
    static R: OnceLock<Mutex<HashMap<String, Arc<AtomicBool>>>> = OnceLock::new();
    R.get_or_init(Default::default)
}

struct RunGuard {
    id: String,
    flag: Arc<AtomicBool>,
}

impl RunGuard {
    fn new(id: &str) -> Self {
        let flag = Arc::new(AtomicBool::new(false));
        if !id.is_empty() {
            runs().lock().unwrap().insert(id.to_string(), flag.clone());
        }
        Self {
            id: id.to_string(),
            flag,
        }
    }
}

impl Drop for RunGuard {
    fn drop(&mut self) {
        let mut r = runs().lock().unwrap();
        if r.get(&self.id).is_some_and(|f| Arc::ptr_eq(f, &self.flag)) {
            r.remove(&self.id);
        }
    }
}

pub fn tool_cancel(p: &Value) -> Value {
    let id = p["toolRunId"].as_str().unwrap_or("");
    let found = runs().lock().unwrap().get(id).cloned();
    if let Some(flag) = &found {
        flag.store(true, Ordering::Release);
    }
    json!({ "cancelled": found.is_some() })
}

/// 旧代码块执行路径与前端提示共用的分级入口（单一规则源）。
pub fn guard_classify(p: &Value) -> Value {
    let cmd = p["cmd"].as_str().unwrap_or("");
    let v = classify(
        cmd,
        &GuardCtx {
            os_known: true,
            ..GuardCtx::default()
        },
    );
    serde_json::to_value(v).unwrap_or(Value::Null)
}

pub(crate) fn mentions_sudo(cmd: &str) -> bool {
    cmd.split(|c: char| c.is_whitespace() || ";|&()`$".contains(c))
        .any(|w| w == "sudo" || w.ends_with("/sudo"))
}

fn err(code: &str, message: impl Into<String>) -> Value {
    json!({ "status": "error", "code": code, "message": message.into() })
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 审计：AI 经 exec 通道执行的命令不进终端也不进命令历史，必须单独留痕。
/// 写盘下放阻塞线程池，避免文件 IO 卡住 tokio worker。
async fn audit(state: &AppState, entry: Value) {
    let dir = crate::commands::default_log_dir(state.test_mode);
    let _ = tokio::task::spawn_blocking(move || write_audit_entry(&dir, entry)).await;
}

fn write_audit_entry(dir: &std::path::Path, entry: Value) {
    if std::fs::create_dir_all(dir).is_err() {
        return;
    }
    let path = dir.join("ai-audit.log");
    if std::fs::metadata(&path).is_ok_and(|m| m.len() > 10 * 1024 * 1024) {
        let _ = std::fs::rename(&path, dir.join("ai-audit.log.1"));
    }
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
    {
        let _ = writeln!(f, "{entry}");
    }
}

/// 前端记录用户的跳过/拒绝决定（这些命令没有到达后端执行）。
pub async fn tool_audit(state: &AppState, p: &Value) -> Value {
    audit(
        state,
        json!({
            "ts": now_ms(),
            "sessionId": p["sessionId"],
            "host": p["host"],
            "cmd": p["cmd"],
            "tier": p["tier"],
            "decision": p["decision"],
            "reason": p["reason"],
        }),
    )
    .await;
    json!(null)
}

struct Ctx<'a> {
    state: &'a AppState,
    app: &'a tauri::AppHandle,
    sid: String,
    epoch: u64,
    label: String,
    run_id: String,
    abort: Arc<AtomicBool>,
}

/// 主机级 AI 策略：default / manual（只允许手动）/ deny（禁止 AI 访问）。
fn ai_access(state: &AppState, host: &Value) -> String {
    let Some(id) = host["id"].as_str() else {
        return "default".to_string();
    };
    let data = state.store.data.lock().unwrap();
    data["hosts"]
        .as_array()
        .and_then(|hs| hs.iter().find(|h| h["id"] == id))
        .and_then(|h| h["aiAccess"].as_str())
        .unwrap_or("default")
        .to_string()
}

/// 会话白名单校验:前端把本轮所有已链接会话一并带来,不在其中的一律拒绝。
/// 防「模型在参数里编一个 sessionId」把命令落到另一台已打开标签的主机上 ——
/// 边界判定放在后端,前端解析出错也拦得住。未提供 linkedSessions 时不做限制
/// (旧客户端/旧代码块路径不传该字段)。
fn session_allowed(p: &Value, sid: &str) -> bool {
    let Some(list) = p["linkedSessions"].as_array() else {
        return true;
    };
    list.iter().any(|x| x.as_str() == Some(sid))
}

/// 会话主机范围（runScope）硬边界校验（F20 / F22）：
/// 前端把本轮快照 `runScope`（允许的主机 key 列表）一并带来；
/// 若请求携带 `hostKey` 或目标会话的 `session.host` 不在 `runScope` 内，立即拒绝（返回 `out_of_scope`），
/// 绝不发起或执行任何范围外主机操作。未提供 `runScope` 时不做限制（兼容旧调用路径）。
fn scope_key_matches(entry: &str, candidate: &str) -> bool {
    !entry.is_empty() && !candidate.is_empty() && entry.eq_ignore_ascii_case(candidate)
}

fn host_key_in_run_scope(p: &Value, host_key: &str) -> bool {
    let Some(list) = p["runScope"].as_array() else {
        return true;
    };
    let hk = host_key.trim().trim_start_matches('@');
    if hk.is_empty() {
        return false;
    }
    list.iter()
        .filter_map(|x| x.as_str())
        .any(|k| scope_key_matches(k.trim().trim_start_matches('@'), hk))
}

fn session_host_in_run_scope(p: &Value, host: &Value) -> bool {
    let Some(list) = p["runScope"].as_array() else {
        return true;
    };
    if list.is_empty() {
        return false;
    }
    let id = host["id"].as_str().unwrap_or("");
    let name = host["name"].as_str().unwrap_or("");
    let addr = host["host"].as_str().unwrap_or("");
    let user = host["username"].as_str().unwrap_or("");
    let port = host["port"].as_u64().unwrap_or(22);
    let addr_key = if !addr.is_empty() {
        format!("{user}@{addr}:{port}")
    } else {
        String::new()
    };
    list.iter().filter_map(|x| x.as_str()).any(|raw| {
        let k = raw.trim().trim_start_matches('@');
        scope_key_matches(k, id)
            || scope_key_matches(k, name)
            || scope_key_matches(k, addr)
            || (!addr_key.is_empty() && scope_key_matches(k, &addr_key))
    })
}

pub async fn tool_exec(app: &tauri::AppHandle, state: &AppState, p: &Value) -> Value {
    if let Some(hk) = p["hostKey"].as_str() {
        if !host_key_in_run_scope(p, hk) {
            return err(
                "out_of_scope",
                format!("主机「{hk}」不在本轮允许的主机范围（runScope）内"),
            );
        }
    } else if p["runScope"].as_array().is_some_and(|a| a.is_empty()) {
        return err(
            "out_of_scope",
            "当前会话未勾选任何可操作主机（runScope 为空）",
        );
    }
    let sid = p["sessionId"].as_str().unwrap_or("").to_string();
    if !session_allowed(p, &sid) {
        return err("host_not_linked", "该主机不在本对话已链接的主机内");
    }
    let session = state.ssh.sessions.lock().await.get(&sid).cloned();
    let Some(session) = session.filter(|s| s.alive.load(Ordering::Relaxed)) else {
        return err("session_gone", "主机未连接（会话已断开），请先重新连接");
    };
    if !session_host_in_run_scope(p, &session.host) {
        return err(
            "out_of_scope",
            "目标会话所属主机不在本轮允许的主机范围（runScope）内",
        );
    }
    let access = ai_access(state, &session.host);
    if access == "deny" {
        return err("host_denied", "该主机设置为禁止 AI 访问");
    }
    let label = session.host["name"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| session.host["host"].as_str())
        .unwrap_or("")
        .to_string();
    let run_id = p["toolRunId"].as_str().unwrap_or("").to_string();
    let guard = RunGuard::new(&run_id);
    let ctx = Ctx {
        state,
        app,
        sid,
        epoch: session.epoch,
        label,
        run_id,
        abort: guard.flag.clone(),
    };
    let args = &p["args"];
    match p["tool"].as_str().unwrap_or("") {
        "host_info" => {
            let info = hostinfo::get(state, &ctx.sid, ctx.epoch, args["refresh"] == true).await;
            json!({ "status": "done", "output": hostinfo::summary(&info), "meta": info })
        }
        "read_file" | "list_dir" | "file_size" => {
            sftp_tool(&ctx, p["tool"].as_str().unwrap(), args).await
        }
        "edit_file" => edit_file_tool(&ctx, p, args).await,
        "tail_file" | "search_file" | "read_journal" => {
            command_tool(&ctx, p["tool"].as_str().unwrap(), args).await
        }
        "exec" => {
            // 主机策略 manual 是硬上限:该主机不允许自动/托管档,前端也据此锁档。
            let mode = if access == "manual" {
                ExecMode::Manual
            } else {
                ExecMode::from_request(p)
            };
            let policy = ExecPolicy::from_request(p, mode);
            // 「使用已保存的登录密码」：明文只在后端会话里，不经前端往返。
            // 完全托管档没有确认卡可以停下来问，有已保存密码就直接用它,否则仍退回密码卡
            // (凭据不能被 AI 凭空生成,这里只省掉一次人工输入)。
            let use_saved = p["useSavedPassword"] == true
                || (mode == ExecMode::Full && p["sudoPassword"].as_str().is_none_or(str::is_empty));
            let password = if use_saved {
                match session.host["password"].as_str().filter(|s| !s.is_empty()) {
                    Some(pw) => Some(pw.to_string()),
                    None if p["useSavedPassword"] == true => {
                        return json!({ "status": "needs-sudo-password", "host": ctx.label, "error": "该主机没有保存登录密码" })
                    }
                    None => None,
                }
            } else {
                p["sudoPassword"].as_str().map(str::to_string)
            };
            exec_tool(&ctx, args, &policy, password.as_deref()).await
        }
        other => err("unsupported", format!("未知工具：{other}")),
    }
}

fn path_error(e: PathError, verb: &str) -> Value {
    match e {
        PathError::Denied(p) => err(
            "path_denied",
            format!("{p} 属于密钥/凭据类敏感文件，AI 工具不允许{verb}"),
        ),
        PathError::Missing(p) => err("not_found", format!("文件或目录不存在：{p}")),
        PathError::Failed(m) => err("failed", m),
    }
}

async fn sftp_tool(ctx: &Ctx<'_>, tool: &str, args: &Value) -> Value {
    let sftp = match ctx.state.ssh.open_sftp(&ctx.sid).await {
        Ok(s) => s,
        Err(e) => return err("failed", format!("无法打开 SFTP 通道：{e}")),
    };
    let real = match files::resolve(&sftp, args["path"].as_str().unwrap_or("")).await {
        Ok(r) => r,
        Err(e) => return path_error(e, "读取"),
    };
    let res = match tool {
        "read_file" => {
            let offset = args["offset"].as_u64().unwrap_or(0);
            let length = args["length"].as_u64().unwrap_or(files::READ_MAX as u64) as usize;
            files::read_file(&sftp, &real, offset, length).await
        }
        "list_dir" => files::list_dir(&sftp, &real).await,
        _ => files::file_size(&sftp, &real).await,
    };
    match res {
        Ok(v) => {
            let (output, _) = run::finalize(v["content"].as_str().unwrap_or(""), None);
            json!({ "status": "done", "output": output, "meta": v["meta"] })
        }
        Err(e) if e.contains("Permission denied") || e.contains("PermissionDenied") => err(
            "failed",
            format!("没有权限读取 {real}；如确需读取，可用 exec 配合 sudo（需用户确认）"),
        ),
        Err(e) => err("failed", e),
    }
}

// ---------------------------------------------------------------
// edit_file：结构化修改（预演 Diff → 人工确认 → 带 .bak 写入 → 一键回滚）
// ---------------------------------------------------------------

/// SFTP 版的 [`edit::EditIo`]：把读/写/stat 包成 edit 引擎需要的形状。
struct SftpIo<'a>(&'a SftpSession);

#[async_trait]
impl edit::EditIo for SftpIo<'_> {
    async fn stat(&self, path: &str) -> Result<edit::FileMeta, String> {
        let m = self.0.metadata(path).await.map_err(|e| e.to_string())?;
        Ok(edit::FileMeta {
            size: m.size.unwrap_or(0),
            is_dir: m.is_dir(),
            mode: m.permissions,
        })
    }

    async fn read(&self, path: &str) -> Result<Vec<u8>, String> {
        self.0.read(path).await.map_err(|e| e.to_string())
    }

    async fn write(&self, path: &str, data: &[u8], mode: Option<u32>) -> Result<(), String> {
        // 权限位只取低 12 位（S_IFREG 等类型高位有些 SFTP 服务端会直接拒绝）。
        let perm = edit::perm_bits(mode);
        // 覆盖写会把目标权限重置成默认值：创建时就带上原权限，写完再贴一次兜底。
        // CREATE 必需：`.bak` / 临时文件都是新文件，光 WRITE 会报 NoSuchFile。
        let mut attrs = FileAttributes::default();
        attrs.permissions = perm;
        let mut file = self
            .0
            .open_with_flags_and_attributes(
                path,
                OpenFlags::CREATE | OpenFlags::WRITE | OpenFlags::TRUNCATE,
                attrs,
            )
            .await
            .map_err(|e| e.to_string())?;
        file.write_all(data).await.map_err(|e| e.to_string())?;
        file.close().await.map_err(|e| e.to_string())?;
        if let Some(bits) = perm {
            let mut attrs = FileAttributes::default();
            attrs.permissions = Some(bits);
            if self.0.set_metadata(path, attrs).await.is_err() {
                // 少数服务端没有 SETSTAT：创建时已带权限位，回读确认一致即可；
                // 真的没保住才报错（权限是安全属性，不能静默放过）。
                let m = self.0.metadata(path).await.map_err(|e| e.to_string())?;
                if m.permissions.map(|v| v & 0o7777) != Some(bits) {
                    return Err(format!("无法把 {path} 的权限设置为 {bits:04o}"));
                }
            }
        }
        Ok(())
    }

    async fn rename(&self, from: &str, to: &str) -> Result<(), String> {
        // posix-rename@openssh.com 才是覆盖式原子替换；服务端没有该扩展时返回错误，
        // 由 edit::write_atomic 回落成直接覆盖写（.bak 已经保存了原内容）。
        self.0
            .posix_rename(from, to)
            .await
            .map_err(|e| e.to_string())
    }

    async fn remove(&self, path: &str) -> Result<(), String> {
        self.0.remove_file(path).await.map_err(|e| e.to_string())
    }
}

fn edit_error_value(e: EditError) -> Value {
    let (message, _) = crate::ai_exec_guard::redact(&e.message());
    json!({ "status": "error", "code": e.code(), "message": message })
}

fn redacted(text: &str) -> String {
    crate::ai_exec_guard::redact(text).0
}

async fn open_sftp_io(ctx: &Ctx<'_>) -> Result<std::sync::Arc<SftpSession>, Value> {
    match ctx.state.ssh.open_sftp(&ctx.sid).await {
        Ok(s) => Ok(s),
        Err(e) => Err(err("failed", format!("无法打开 SFTP 通道：{e}"))),
    }
}

/// `edit_file` 的 stage 只认请求顶层字段。`args` 里出现 stage 说明前后端协议错位
/// （前端曾把 stage 塞进 args，后端只读顶层 → 点「确认写入」永远落回 preview），
/// 这里直接报协议错误，不再静默降级成 preview。
fn edit_stage(p: &Value) -> Result<&'static str, Value> {
    if p["args"].get("stage").is_some() {
        return Err(err(
            "protocol",
            "edit_file 的 stage 必须放在请求顶层（payload.stage），不能放进 args",
        ));
    }
    match p["stage"].as_str() {
        None | Some("") | Some("preview") => Ok("preview"),
        Some("apply") => Ok("apply"),
        Some(other) => Err(err(
            "invalid",
            format!("edit_file 的 stage 取值未知：{other}"),
        )),
    }
}

async fn edit_file_tool(ctx: &Ctx<'_>, p: &Value, args: &Value) -> Value {
    let stage = match edit_stage(p) {
        Ok(s) => s,
        Err(e) => return e,
    };
    let sftp = match open_sftp_io(ctx).await {
        Ok(s) => s,
        Err(e) => return e,
    };
    let real = match files::resolve(&sftp, args["path"].as_str().unwrap_or("")).await {
        Ok(r) => r,
        Err(e) => return path_error(e, "修改"),
    };
    let spec = match EditSpec::from_args(args) {
        Ok(s) => s,
        Err(e) => return edit_error_value(e),
    };
    let io = SftpIo(sftp.as_ref());
    match stage {
        "apply" => {
            let old_sha = p["expectedOldSha"].as_str().unwrap_or("");
            let new_sha = p["expectedNewSha"].as_str().unwrap_or("");
            match edit::apply(&io, &real, &spec, old_sha, new_sha).await {
                Ok(done) => {
                    audit(
                        ctx.state,
                        json!({
                            "ts": now_ms(), "host": ctx.label, "sessionId": ctx.sid,
                            "tool": "edit_file", "stage": "apply", "path": done.path,
                            "previousSha": done.previous_sha, "writtenSha": done.written_sha,
                            "backup": done.backup, "mode": edit::mode_display(done.mode),
                        }),
                    )
                    .await;
                    let output = redacted(&format!(
                        "已写入 {}（权限 {}）。已备份至 {}，SHA256 校验通过：{}",
                        done.path,
                        edit::mode_display(done.mode),
                        done.backup,
                        done.written_sha
                    ));
                    json!({
                        "status": "done", "tool": "edit_file", "host": ctx.label,
                        "path": done.path, "previousSha": done.previous_sha,
                        "writtenSha": done.written_sha, "mode": edit::mode_display(done.mode),
                        "backup": done.backup, "output": output,
                    })
                }
                Err(e) => edit_error_value(e),
            }
        }
        _ => match edit::preview(&io, &real, &spec).await {
            Ok(pv) => {
                audit(
                    ctx.state,
                    json!({
                        "ts": now_ms(), "host": ctx.label, "sessionId": ctx.sid,
                        "tool": "edit_file", "stage": "preview", "path": pv.path,
                        "oldSha": pv.old_sha, "newSha": pv.new_sha,
                        "added": pv.added, "removed": pv.removed,
                    }),
                )
                .await;
                let rows: Vec<Value> = pv
                    .rows
                    .iter()
                    .map(|r| {
                        json!({
                            "kind": r.kind, "ln": r.ln, "text": redacted(&r.text),
                        })
                    })
                    .collect();
                let diff_text = redacted(&edit::diff_text_from(
                    &pv.path,
                    &pv.rows,
                    pv.added,
                    pv.removed,
                    pv.truncated,
                ));
                json!({
                    "status": "needs-confirm",
                    "tool": "edit_file",
                    "host": ctx.label,
                    "path": pv.path,
                    "mode": edit::mode_display(pv.mode),
                    "oldSha": pv.old_sha,
                    "newSha": pv.new_sha,
                    "backup": pv.backup,
                    "added": pv.added,
                    "removed": pv.removed,
                    "truncated": pv.truncated,
                    "diff": rows,
                    "diffText": diff_text,
                    "output": redacted(&format!(
                        "准备修改 {}（权限 {}，+{} −{}），等待用户确认",
                        pv.path,
                        edit::mode_display(pv.mode),
                        pv.added,
                        pv.removed
                    )),
                })
            }
            Err(e) => edit_error_value(e),
        },
    }
}

/// 回滚 IPC（`ai:rollback-edit`）：只允许回滚本会话刚写入的那份内容。
/// 与工具调用共用同一套主机范围 / 会话白名单 / 敏感路径校验。
pub async fn rollback_edit(state: &AppState, p: &Value) -> Value {
    let sid = p["sessionId"].as_str().unwrap_or("").to_string();
    if let Some(hk) = p["hostKey"].as_str() {
        if !host_key_in_run_scope(p, hk) {
            return err("out_of_scope", "目标主机不在本轮允许的主机范围内");
        }
    }
    if !session_allowed(p, &sid) {
        return err("host_not_linked", "该主机不在本对话已链接的主机内");
    }
    let session = state.ssh.sessions.lock().await.get(&sid).cloned();
    let Some(session) = session.filter(|s| s.alive.load(Ordering::Relaxed)) else {
        return err("session_gone", "主机未连接（会话已断开），请先重新连接");
    };
    if !session_host_in_run_scope(p, &session.host) {
        return err("out_of_scope", "目标会话所属主机不在本轮允许的主机范围内");
    }
    if ai_access(state, &session.host) == "deny" {
        return err("host_denied", "该主机设置为禁止 AI 访问");
    }
    let sftp = match state.ssh.open_sftp(&sid).await {
        Ok(s) => s,
        Err(e) => return err("failed", format!("无法打开 SFTP 通道：{e}")),
    };
    let real = match files::resolve(&sftp, p["path"].as_str().unwrap_or("")).await {
        Ok(r) => r,
        Err(e) => return path_error(e, "修改"),
    };
    let written_sha = p["writtenSha"].as_str().unwrap_or("");
    let io = SftpIo(sftp.as_ref());
    match edit::rollback(&io, &real, written_sha).await {
        Ok(done) => {
            let label = session
                .host
                .get("name")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or("")
                .to_string();
            audit(
                state,
                json!({
                    "ts": now_ms(), "host": label, "sessionId": sid,
                    "tool": "edit_file", "stage": "rollback", "path": done.path,
                    "writtenSha": written_sha, "restoredSha": done.restored_sha,
                    "mode": edit::mode_display(done.mode),
                }),
            )
            .await;
            json!({
                "status": "done", "path": done.path, "restoredSha": done.restored_sha,
                "mode": edit::mode_display(done.mode),
                "output": redacted(&format!(
                    "已回滚 {}（权限 {}），已恢复原文件内容",
                    done.path,
                    edit::mode_display(done.mode)
                )),
            })
        }
        Err(e) => edit_error_value(e),
    }
}

fn clamp(v: &Value, default: u64, max: u64) -> u64 {
    v.as_u64().unwrap_or(default).clamp(1, max)
}

pub(super) fn tail_cmd(real: &str, lines: u64, gz: bool) -> String {
    let p = crate::ai_exec_guard::shell_quote(real);
    if gz {
        format!("gzip -dc -- {p} | tail -n {lines}")
    } else {
        format!("tail -n {lines} -- {p}")
    }
}

pub(super) fn tail_cmd_windows(real: &str, lines: u64) -> String {
    let win_path = real
        .strip_prefix('/')
        .filter(|s| crate::sftp::is_windows_drive_path(s))
        .unwrap_or(real)
        .replace('/', "\\")
        .replace('\'', "''");
    format!("Get-Content -LiteralPath '{win_path}' -Tail {lines} -ErrorAction Stop")
}

pub(super) fn search_cmd(real: &str, args: &Value, gz: bool) -> String {
    let q = crate::ai_exec_guard::shell_quote;
    let mut flags = vec!["-n".to_string()];
    flags.push(if args["regex"] == true { "-E" } else { "-F" }.to_string());
    if args["ignoreCase"] == true {
        flags.push("-i".to_string());
    }
    let context = args["context"].as_u64().unwrap_or(0).min(5);
    if context > 0 {
        flags.push(format!("-C {context}"));
    }
    flags.push(format!("-m {}", clamp(&args["maxMatches"], 200, 200)));
    let flags = flags.join(" ");
    let pat = q(args["pattern"].as_str().unwrap_or(""));
    if gz {
        format!("gzip -dc -- {} | grep {flags} -e {pat}", q(real))
    } else {
        format!("grep {flags} -e {pat} -- {}", q(real))
    }
}

pub(super) fn search_cmd_windows(real: &str, args: &Value) -> String {
    let win_path = real
        .strip_prefix('/')
        .filter(|s| crate::sftp::is_windows_drive_path(s))
        .unwrap_or(real)
        .replace('/', "\\")
        .replace('\'', "''");
    let pat = args["pattern"].as_str().unwrap_or("").replace('\'', "''");
    let simple = if args["regex"] == true {
        ""
    } else {
        " -SimpleMatch"
    };
    let case_flag = if args["ignoreCase"] == true {
        ""
    } else {
        " -CaseSensitive"
    };
    let max_m = clamp(&args["maxMatches"], 200, 200);
    format!(
        "Select-String -LiteralPath '{win_path}' -Pattern '{pat}'{simple}{case_flag} | Select-Object -First {max_m} | ForEach-Object {{ \"$($_.LineNumber):$($_.Line)\" }}"
    )
}

pub(super) fn journal_cmd(args: &Value) -> String {
    let q = crate::ai_exec_guard::shell_quote;
    let lines = clamp(&args["lines"], 200, 500);
    let mut c = "journalctl --no-pager -o short-iso".to_string();
    for (key, flag) in [("unit", "-u"), ("since", "--since"), ("priority", "-p")] {
        if let Some(v) = args[key].as_str().filter(|s| !s.trim().is_empty()) {
            c.push_str(&format!(" {flag} {}", q(v.trim())));
        }
    }
    match args["grep"].as_str().filter(|s| !s.is_empty()) {
        // 老版本 journalctl 没有 -g：取最近一段再交给 grep 过滤。
        Some(g) => format!("{c} -n 20000 | grep -F -i -e {} | tail -n {lines}", q(g)),
        None => format!("{c} -n {lines}"),
    }
}

async fn command_tool(ctx: &Ctx<'_>, tool: &str, args: &Value) -> Value {
    let info = hostinfo::get(ctx.state, &ctx.sid, ctx.epoch, false).await;
    let is_win = info.os_family == "windows";
    let cmd = if tool == "read_journal" {
        if !info.journald {
            return err(
                "unsupported",
                "该主机没有 journalctl（非 systemd 系统），请改用 tail_file 读取日志文件",
            );
        }
        journal_cmd(args)
    } else {
        let sftp = match ctx.state.ssh.open_sftp(&ctx.sid).await {
            Ok(s) => s,
            Err(e) => return err("failed", format!("无法打开 SFTP 通道：{e}")),
        };
        let real = match files::resolve(&sftp, args["path"].as_str().unwrap_or("")).await {
            Ok(r) => r,
            Err(e) => return path_error(e, "读取"),
        };
        let gz = args["gz"] == true || real.ends_with(".gz");
        if tool == "tail_file" {
            if is_win {
                tail_cmd_windows(&real, clamp(&args["lines"], 200, 500))
            } else {
                tail_cmd(&real, clamp(&args["lines"], 200, 500), gz)
            }
        } else {
            if args["pattern"].as_str().unwrap_or("").is_empty() {
                return err("invalid", "缺少搜索内容 pattern");
            }
            if is_win {
                search_cmd_windows(&real, args)
            } else {
                search_cmd(&real, args, gz)
            }
        }
    };
    let res = run::run(
        ctx.state,
        ctx.app,
        RunSpec {
            sid: &ctx.sid,
            cmd: &cmd,
            cwd: "",
            sudo_password: None,
            idle: Duration::from_secs(30),
            hard: Duration::from_secs(60),
            ui_run_id: None,
            abort: Some(&ctx.abort),
            head_cap: 16 * 1024,
            tail_cap: 48 * 1024,
        },
    )
    .await;
    match res {
        Ok(r) if r.end == RunEnd::Exited => {
            let output =
                if tool == "search_file" && r.exit_code == Some(1) && r.output.trim().is_empty() {
                    "（无匹配）".to_string()
                } else {
                    r.output
                };
            json!({ "status": "done", "exitCode": r.exit_code, "output": output, "truncated": r.truncated, "originalBytes": r.total_bytes })
        }
        Ok(r) if r.end == RunEnd::Aborted => json!({ "status": "aborted", "output": r.output }),
        Ok(r) => {
            json!({ "status": "error", "code": "timeout", "message": "读取超时", "output": r.output })
        }
        Err(e) => err("failed", e),
    }
}

/// 远端补判「覆盖已有文件」（脚本见 `grant::overwrite_script`）：命中的已有文件
/// 随授权目标一并登记；合并目录、来源看不清只升档不登记，会话授权随之失效。
async fn overwrite_check(ctx: &Ctx<'_>, cwd: &str, v: &mut Verdict) {
    let script = grant::overwrite_script(cwd, &v.redirect_targets, &v.copy_dests);
    let out = match run::quick(ctx.state, &ctx.sid, &script, None, Duration::from_secs(10)).await {
        Ok((_, out)) => out,
        // 查不了就当作会覆盖：宁可多一次确认。
        Err(_) => {
            for t in v.redirect_targets.clone() {
                v.add(Tier::Danger, &format!("{R_OVERWRITE_EXISTING}：{t}"));
            }
            v.block_allow(grant::B_RECHECK);
            return;
        }
    };
    for line in out.lines() {
        if let Some(p) = line.strip_prefix("@@O ") {
            v.add_targets(
                Tier::Danger,
                &format!("{R_OVERWRITE_EXISTING}：{p}"),
                [GrantTarget::File {
                    class: grant::G_MODIFY,
                    path: resolve_path(cwd, p),
                }],
            );
        } else if let Some(p) = line.strip_prefix("@@M ") {
            v.add(
                Tier::Danger,
                &format!("{R_OVERWRITE_EXISTING}：{p}/（合并目录）"),
            );
        } else if line == "@@U" {
            v.block_allow(grant::B_TARGET);
        }
    }
}

/// 授权复核：一次远端执行取回目标目录真实路径、命中进程与卸载模拟（脚本见 grant）。
async fn grant_facts(ctx: &Ctx<'_>, cwd: &str, v: &Verdict) -> Option<grant::Facts> {
    let script = grant::facts_script(cwd, &v.grant_targets);
    let (_, out) = run::quick(ctx.state, &ctx.sid, &script, None, Duration::from_secs(20))
        .await
        .ok()?;
    Some(grant::parse_facts(&out, v.grant_targets.len()))
}

async fn preview(ctx: &Ctx<'_>, cmd: &str, cwd: &str) -> Value {
    let Some(pc) = preview_command(cmd) else {
        return Value::Null;
    };
    let res = run::run(
        ctx.state,
        ctx.app,
        RunSpec {
            sid: &ctx.sid,
            cmd: &pc,
            cwd,
            sudo_password: None,
            idle: Duration::from_secs(15),
            hard: Duration::from_secs(20),
            ui_run_id: None,
            abort: Some(&ctx.abort),
            head_cap: 6 * 1024,
            tail_cap: 2 * 1024,
        },
    )
    .await;
    match res {
        Ok(r) if r.end == RunEnd::Exited => json!({ "command": pc, "output": r.output }),
        _ => json!({ "command": pc, "output": "（预览超时，未能列出影响范围）" }),
    }
}

/// 前端随请求带来的执行档位。
///   manual 逐条确认;auto 普通档直接执行、高危/外联仍确认;
///   full 完全托管 —— 不产生任何 needs-confirm,连高危与外联也直接执行。
/// 注意 full 只放大「是否停下来问」,不放宽主机与路径边界:主机策略 manual/deny、
/// 未链接会话白名单、敏感路径拒绝这些照旧在更前面拦。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ExecMode {
    Manual,
    Auto,
    Full,
}

impl ExecMode {
    fn from_request(p: &Value) -> Self {
        match p["mode"].as_str() {
            Some("full") => ExecMode::Full,
            Some("auto") => ExecMode::Auto,
            // 缺省/未知一律按 manual(fail-closed:读不懂的档位不给更大权限)。
            _ => ExecMode::Manual,
        }
    }

    fn label(self) -> &'static str {
        match self {
            ExecMode::Manual => "manual",
            ExecMode::Auto => "auto",
            ExecMode::Full => "full",
        }
    }
    /// 这个档位下，这条命令要不要停下来问用户。
    /// manual 一律要问；auto 只问高危/外联/判断不了的环境；full 从不停下来问。
    fn needs_confirm(self, verdict: &Verdict) -> bool {
        match self {
            ExecMode::Manual => true,
            ExecMode::Auto => verdict.force_confirm || verdict.tier > Tier::Normal,
            ExecMode::Full => false,
        }
    }
}

/// 前端随请求带来的执行策略：档位、用户已确认的档位、会话授权与下载污点。
/// 授权列表只是「用户允许过什么」，命中与否由 guard 在全部补判之后判定。
struct ExecPolicy {
    mode: ExecMode,
    confirmed_tier: Option<Tier>,
    allow: Vec<(String, String)>,
    tainted: Vec<String>,
}

impl ExecPolicy {
    fn from_request(p: &Value, mode: ExecMode) -> Self {
        let confirmed_tier = p["confirmed"]
            .as_bool()
            .unwrap_or(false)
            .then(|| serde_json::from_value::<Tier>(p["confirmedTier"].clone()).ok())
            .flatten();
        let allow = p["allow"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|e| {
                        Some((
                            e["rule"].as_str()?.to_string(),
                            e["key"].as_str()?.to_string(),
                        ))
                    })
                    .collect()
            })
            .unwrap_or_default();
        let tainted = p["tainted"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|e| e.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
        ExecPolicy {
            mode,
            confirmed_tier,
            allow,
            tainted,
        }
    }
}

/// 密码校验失败时给用户看的说明。sudo 自己会区分「密码错」「不在 sudoers」
/// 「要求 tty」几种情况，直接把它的原话带出来，别一律写成「密码不正确」。
fn sudo_auth_error(out: &str, password: &str) -> String {
    // 先按密码遮一遍：万一远端把输入回显出来，也不能出现在提示里。
    let (clean, _) = run::finalize(out, Some(password));
    let line = clean
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("");
    let lower = line.to_ascii_lowercase();
    if line.is_empty() {
        "sudo 密码不正确".to_string()
    } else if [
        "sorry",
        "incorrect password",
        "authentication failed",
        "try again",
    ]
    .iter()
    .any(|p| lower.contains(p))
    {
        format!("sudo 密码不正确（{line}）")
    } else {
        format!("sudo 拒绝了该密码：{line}")
    }
}

async fn exec_tool(
    ctx: &Ctx<'_>,
    args: &Value,
    policy: &ExecPolicy,
    sudo_password: Option<&str>,
) -> Value {
    let cmd = args["cmd"].as_str().unwrap_or("").trim().to_string();
    if cmd.is_empty() {
        return err("invalid", "缺少要执行的命令");
    }
    let info = hostinfo::get(ctx.state, &ctx.sid, ctx.epoch, false).await;
    let cwd = match args["cwd"].as_str().filter(|s| !s.trim().is_empty()) {
        Some(c) => c.trim().to_string(),
        None => hostinfo::cwd(ctx.state, &ctx.sid).await,
    };
    let mut verdict = classify(
        &cmd,
        &GuardCtx {
            os_known: info.os_known,
            is_root: info.is_root,
            tainted: &policy.tainted,
            cwd: &cwd,
        },
    );
    // auto/full 都按「可能被授权」补判覆盖目标：full 虽然从不停下确认，但授权列表仍要
    // 照常参与判定，否则从 auto 切到 full 时界面上的「本会话已授权」会与实际行为不一致。
    let auto = policy.mode != ExecMode::Manual;
    let writes = !verdict.redirect_targets.is_empty() || !verdict.copy_dests.is_empty();
    // 已是高危的命令本不必再查覆盖；但自动模式下它可能被授权，覆盖目标必须先补进来。
    if writes && (verdict.tier < Tier::Danger || (auto && grant::candidate(&verdict))) {
        overwrite_check(ctx, &cwd, &mut verdict).await;
    }
    // 会话授权只在自动模式生效，且必须在全部补判与远端复核之后判定（升档即失效）。
    let mut facts = grant::Facts::default();
    let grant_result = if auto {
        if grant::candidate(&verdict) && !verdict.grant_targets.is_empty() {
            match grant_facts(ctx, &cwd, &verdict).await {
                Some(f) => facts = f,
                None => verdict.block_allow(grant::B_RECHECK),
            }
        }
        let who = grant::Who {
            uid: info.uid,
            as_root: verdict.as_root,
        };
        grant::evaluate(&verdict, &facts, &policy.tainted, who)
    } else {
        Err(None)
    };
    let allowed = grant_result
        .as_ref()
        .ok()
        .filter(|items| grant::covered(items, &policy.allow))
        .cloned();
    // 完全托管档不产生 needs-confirm：高危、外联、未知系统、连确认过的档位都不需要。
    // 这里只决定「要不要停下来问用户」;命令分级、授权判定、执行本身都照常走完。
    let needs = policy.mode.needs_confirm(&verdict);
    let accepted = policy.confirmed_tier.is_some_and(|t| t >= verdict.tier);
    if needs && !accepted && allowed.is_none() {
        let preview = if verdict.tier == Tier::Danger {
            preview(ctx, &cmd, &cwd).await
        } else {
            Value::Null
        };
        let procs: Vec<Value> = grant::kill_preview(&verdict, &facts)
            .into_iter()
            .map(|(pid, name)| json!({ "pid": pid, "name": name }))
            .collect();
        return json!({
            "status": "needs-confirm",
            "cmd": cmd,
            "tier": verdict.tier,
            "reasons": verdict.reasons,
            "ruleIds": verdict.rule_ids,
            "allowable": grant_result.as_ref().ok(),
            "allowBlocked": grant_result.as_ref().err().cloned().flatten(),
            "procs": procs,
            "pkgs": grant::pkg_preview(&verdict, &facts),
            "preview": preview,
            "asRoot": verdict.as_root,
            "forceConfirm": verdict.force_confirm,
            "cwd": cwd,
            "host": ctx.label,
        });
    }

    let mut password = None;
    if !info.is_root && mentions_sudo(&cmd) {
        match sudo_password.filter(|s| !s.is_empty()) {
            Some(pw) => {
                let check = run::quick(
                    ctx.state,
                    &ctx.sid,
                    "sudo -k true",
                    Some(pw),
                    Duration::from_secs(15),
                )
                .await;
                let (ok, detail) = match check {
                    Ok((Some(0), _)) => (true, String::new()),
                    Ok((_, out)) => (false, sudo_auth_error(&out, pw)),
                    Err(e) => (false, e),
                };
                if !ok {
                    return json!({ "status": "needs-sudo-password", "host": ctx.label, "error": detail });
                }
                password = Some(pw);
            }
            None => {
                let probe = run::quick(
                    ctx.state,
                    &ctx.sid,
                    "sudo -n true",
                    None,
                    Duration::from_secs(10),
                )
                .await;
                if let Ok((code, out)) = probe {
                    let lower = out.to_ascii_lowercase();
                    if code != Some(0) && (lower.contains("password") || lower.contains("terminal"))
                    {
                        return json!({ "status": "needs-sudo-password", "host": ctx.label });
                    }
                }
            }
        }
    }

    // 结束进程无法撤销，执行前把进程快照（PID、名字、完整命令行）记进审计，事后可查证。
    let killed: Vec<Value> = if verdict
        .grant_targets
        .iter()
        .any(|t| matches!(t, GrantTarget::Kill(_)))
    {
        let snap = if facts.procs.is_empty() {
            grant_facts(ctx, &cwd, &verdict).await.unwrap_or_default()
        } else {
            facts
        };
        grant::kill_snapshot(&verdict, &snap)
            .into_iter()
            .map(|(pid, name, uid, args)| json!({ "pid": pid, "name": name, "uid": uid, "args": args }))
            .collect()
    } else {
        Vec::new()
    };
    let idle = clamp(&args["idleTimeout"], 120, 600);
    let res = run::run(
        ctx.state,
        ctx.app,
        RunSpec {
            sid: &ctx.sid,
            cmd: &cmd,
            cwd: &cwd,
            sudo_password: password,
            idle: Duration::from_secs(idle),
            hard: Duration::from_secs(30 * 60),
            ui_run_id: (!ctx.run_id.is_empty()).then_some(ctx.run_id.as_str()),
            abort: Some(&ctx.abort),
            head_cap: 8 * 1024,
            tail_cap: 24 * 1024,
        },
    )
    .await;
    // 审计里的 decision 要能区分「自动档放行的普通命令」和「托管档放行的高危命令」——
    // 后者事后必须能一眼从日志里挑出来。
    let decision = if accepted {
        "confirmed"
    } else if needs {
        "whitelisted"
    } else if policy.mode == ExecMode::Full {
        "managed"
    } else {
        "auto"
    };
    let r = match res {
        Ok(r) => r,
        Err(e) => return err("failed", e),
    };
    let end = match r.end {
        RunEnd::Exited => "exited",
        RunEnd::Aborted => "aborted",
        RunEnd::IdleTimeout | RunEnd::HardTimeout => "timeout",
    };
    let mut entry = json!({
        "ts": now_ms(), "host": ctx.label, "user": info.user, "sessionId": ctx.sid,
        "cmd": cmd, "cwd": cwd, "tier": verdict.tier, "mode": policy.mode.label(),
        "decision": decision, "allowedBy": allowed, "end": end, "exitCode": r.exit_code, "durationMs": r.duration_ms,
    });
    if !killed.is_empty() {
        entry["killed"] = json!(killed);
    }
    audit(ctx.state, entry).await;
    let code = r.exit_code.map_or("—".to_string(), |c| c.to_string());
    crate::commands::record_session_event(
        ctx.app,
        &ctx.sid,
        &format!("AI 执行：{cmd}（退出码 {code}）"),
    );
    let base = json!({
        "cmd": cmd, "tier": verdict.tier, "decision": decision, "exitCode": r.exit_code, "signal": r.signal,
        "output": r.output, "truncated": r.truncated, "originalBytes": r.total_bytes, "durationMs": r.duration_ms,
    });
    let mut out = base;
    if let Some(a) = &allowed {
        out["whitelisted"] = json!(a);
    }
    // 下载产物无论退出码如何都记入污点：失败的下载也可能留下半个文件。
    if !verdict.downloads.is_empty() {
        out["downloads"] = json!(verdict.downloads);
    }
    match r.end {
        RunEnd::Exited => out["status"] = json!("done"),
        RunEnd::Aborted => {
            out["status"] = json!("aborted");
            let pm = ["apt", "apt-get", "dpkg", "yum", "dnf", "rpm", "zypper"];
            if cmd.split_whitespace().any(|w| pm.contains(&w)) {
                out["note"] = json!("包管理器被中途终止，可能留下未完成的安装；可先执行 dpkg --configure -a（Debian/Ubuntu）或检查包管理器锁再继续");
            }
        }
        RunEnd::IdleTimeout => {
            out["status"] = json!("error");
            out["code"] = json!("timeout");
            out["message"] = json!(format!("命令 {idle} 秒没有任何输出，已终止"));
        }
        RunEnd::HardTimeout => {
            out["status"] = json!("error");
            out["code"] = json!("timeout");
            out["message"] = json!("命令运行超过 30 分钟，已终止");
        }
    }
    out
}
