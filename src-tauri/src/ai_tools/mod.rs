//! AI 主机工具：`ai:tool-exec` / `ai:tool-cancel` / `ai:guard-classify` /
//! `ai:tool-audit` 的实现。
//!
//! 前端驱动工具循环，这里无状态执行：每次调用都重新分级，档位只信这里算出的
//! 结果。前端传来的 `confirmed` 只表示「用户看过 `confirmedTier` 档的确认卡」，
//! 档位升高（改后执行、写入目标变成已存在文件）必须重新确认。

mod audit;
mod cmd_builders;
mod edit;
mod edit_handler;
mod exec_handler;
mod files;
pub(crate) mod hostinfo;
mod run;
#[cfg(test)]
mod tests;

use crate::ai_exec_guard::{classify, GuardCtx};
#[cfg(test)]
use crate::ai_exec_guard::{Tier, Verdict};
use crate::state::AppState;
pub use audit::tool_audit;
use cmd_builders::command_tool;
#[cfg(test)]
use cmd_builders::{journal_cmd, search_cmd, search_cmd_windows, tail_cmd, tail_cmd_windows};
use edit_handler::edit_file_tool;
#[cfg(test)]
use edit_handler::edit_stage;
pub use edit_handler::rollback_edit;
use exec_handler::{exec_tool, ExecMode, ExecPolicy};
use files::PathError;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

struct RunGuard {
    id: String,
    flag: Arc<AtomicBool>,
}

impl RunGuard {
    fn new(id: &str) -> Self {
        let flag = Arc::new(AtomicBool::new(false));
        if !id.is_empty() {
            crate::state::ai_tool_runs()
                .lock()
                .unwrap()
                .insert(id.to_string(), flag.clone());
        }
        Self {
            id: id.to_string(),
            flag,
        }
    }
}

impl Drop for RunGuard {
    fn drop(&mut self) {
        let mut r = crate::state::ai_tool_runs().lock().unwrap();
        if r.get(&self.id).is_some_and(|f| Arc::ptr_eq(f, &self.flag)) {
            r.remove(&self.id);
        }
    }
}

pub fn tool_cancel(p: &Value) -> Value {
    let id = p["toolRunId"].as_str().unwrap_or("");
    let found = crate::state::ai_tool_runs()
        .lock()
        .unwrap()
        .get(id)
        .cloned();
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

const SESSION_GONE_MSG: &str = "主机未连接（会话已断开），请先重新连接";

fn err(code: &str, message: impl Into<String>) -> Value {
    json!({ "status": "error", "code": code, "message": message.into() })
}

/// 底层传输在轮询窗口内已断开或代次已变化时统一返回 `session_gone`,触发前端自动重连。
async fn err_or_gone(state: &AppState, sid: &str, epoch: u64, message: impl Into<String>) -> Value {
    if !state.ssh.is_session_epoch_alive(sid, epoch).await {
        return err("session_gone", SESSION_GONE_MSG);
    }
    err("failed", message)
}

async fn path_error_or_gone(
    state: &AppState,
    sid: &str,
    epoch: u64,
    e: PathError,
    verb: &str,
) -> Value {
    match e {
        PathError::Failed(m) => err_or_gone(state, sid, epoch, m).await,
        other => path_error(other, verb),
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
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
    state.store.host_ai_access(id)
}

enum ScopeFieldError {
    Missing,
    InvalidType,
}

/// 严格校验字符串数组字段（fail-closed）：
/// 缺失/null 判 `Missing`，非数组或包含非字符串元素（及可选空串）一律判 `InvalidType`。
fn parse_strict_string_array<'a>(
    p: &'a Value,
    key: &str,
    reject_empty_items: bool,
) -> Result<Vec<&'a str>, ScopeFieldError> {
    let Some(raw) = p.get(key) else {
        return Err(ScopeFieldError::Missing);
    };
    if raw.is_null() {
        return Err(ScopeFieldError::Missing);
    }
    let Some(arr) = raw.as_array() else {
        return Err(ScopeFieldError::InvalidType);
    };
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(s) = item.as_str() else {
            return Err(ScopeFieldError::InvalidType);
        };
        if reject_empty_items && s.trim().trim_start_matches('@').is_empty() {
            return Err(ScopeFieldError::InvalidType);
        }
        out.push(s);
    }
    Ok(out)
}

/// 会话白名单校验（fail-closed）：前端必须显式传递字符串数组 `linkedSessions`，
/// 缺失、类型非法（非数组或含非字符串元素）、或 `sid` 不在白名单内一律拒绝。
/// 防「模型在参数里编一个 sessionId」把命令落到另一台已打开标签的主机上。
fn session_allowed(p: &Value, sid: &str) -> bool {
    if sid.trim().is_empty() {
        return false;
    }
    let Ok(list) = parse_strict_string_array(p, "linkedSessions", false) else {
        return false;
    };
    list.iter().any(|&x| x == sid)
}

/// 会话主机范围（runScope）硬边界校验（F20 / F22，fail-closed）：
/// 前端必须显式传递本轮快照 `runScope`（非空字符串数组）；
/// 缺失、非数组、含非字符串/空元素、空数组、或 `hostKey` / 目标会话的 `session.host`
/// 不在 `runScope` 内，一律立即拒绝（返回 `out_of_scope`），绝不默认放行。
/// 规范主机 ID 严格区分大小写（Store 允许仅大小写不同的 ID），IPC 边界一律按精确匹配判定。
fn scope_key_matches(entry: &str, candidate: &str) -> bool {
    !entry.is_empty() && !candidate.is_empty() && entry == candidate
}

fn host_key_in_run_scope(p: &Value, host_key: &str) -> bool {
    let Ok(list) = parse_strict_string_array(p, "runScope", true) else {
        return false;
    };
    let hk = host_key.trim().trim_start_matches('@');
    if hk.is_empty() {
        return false;
    }
    list.iter()
        .any(|k| scope_key_matches(k.trim().trim_start_matches('@'), hk))
}

fn session_host_in_run_scope(p: &Value, host: &Value) -> bool {
    let Ok(list) = parse_strict_string_array(p, "runScope", true) else {
        return false;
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
    list.iter().any(|raw| {
        let k = raw.trim().trim_start_matches('@');
        scope_key_matches(k, id)
            || scope_key_matches(k, name)
            || scope_key_matches(k, addr)
            || (!addr_key.is_empty() && scope_key_matches(k, &addr_key))
    })
}

/// 与前端 `ai-scope.js::hostKeyOf` 严格同口径的稳定主机唯一键：
/// 主机库里带非空 `id` 且非 `quick` 的主机使用 `id`；快速连接使用 `user@host:port`。
pub(super) fn session_host_key(host: &Value) -> String {
    let quick = host["quick"].as_bool().unwrap_or(false);
    if !quick {
        if let Some(id) = host["id"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
            return id.to_string();
        }
    }
    let user = host["username"]
        .as_str()
        .or_else(|| host["user"].as_str())
        .unwrap_or("")
        .trim();
    let addr = host["host"]
        .as_str()
        .or_else(|| host["ip"].as_str())
        .unwrap_or("")
        .trim();
    let port = host["port"].as_u64().unwrap_or(22);
    if addr.is_empty() {
        String::new()
    } else {
        format!("{user}@{addr}:{port}")
    }
}

/// 统一入口范围校验（纯请求体校验）：
/// 依次校验 `runScope`、`hostKey`、`linkedSessions` 与 `sessionId`，通过后返回 `(sessionId, hostKey)`。
pub(super) fn validate_tool_scope(p: &Value) -> Result<(String, String), Value> {
    match parse_strict_string_array(p, "runScope", true) {
        Err(ScopeFieldError::Missing) => {
            return Err(err(
                "out_of_scope",
                "缺少允许的主机范围参数（runScope），已拒绝执行",
            ));
        }
        Err(ScopeFieldError::InvalidType) => {
            return Err(err(
                "out_of_scope",
                "主机范围参数（runScope）格式非法，必须是非空字符串数组",
            ));
        }
        Ok(list) if list.is_empty() => {
            return Err(err(
                "out_of_scope",
                "当前会话未勾选任何可操作主机（runScope 为空）",
            ));
        }
        Ok(_) => {}
    }

    let hk = match p.get("hostKey") {
        None | Some(Value::Null) => {
            return Err(err(
                "out_of_scope",
                "缺少目标主机标识（hostKey），已拒绝执行",
            ));
        }
        Some(v) => match v.as_str() {
            Some(s) if !s.trim().trim_start_matches('@').is_empty() => {
                s.trim().trim_start_matches('@')
            }
            _ => {
                return Err(err(
                    "out_of_scope",
                    "目标主机标识（hostKey）格式非法，已拒绝执行",
                ));
            }
        },
    };
    if !host_key_in_run_scope(p, hk) {
        return Err(err(
            "out_of_scope",
            format!("主机「{hk}」不在本轮允许的主机范围（runScope）内"),
        ));
    }

    match parse_strict_string_array(p, "linkedSessions", false) {
        Err(ScopeFieldError::Missing) => {
            return Err(err(
                "host_not_linked",
                "缺少已链接会话白名单（linkedSessions），已拒绝执行",
            ));
        }
        Err(ScopeFieldError::InvalidType) => {
            return Err(err(
                "host_not_linked",
                "已链接会话白名单（linkedSessions）格式非法，必须是字符串数组",
            ));
        }
        Ok(_) => {}
    }

    let sid = p["sessionId"].as_str().unwrap_or("");
    if !session_allowed(p, sid) {
        return Err(err("host_not_linked", "该主机不在本对话已链接的主机内"));
    }
    Ok((sid.to_string(), hk.to_string()))
}

pub(super) struct ValidatedToolSession {
    pub sid: String,
    pub epoch: u64,
    pub session: Arc<crate::ssh::Session>,
    pub access: String,
}

/// 原子范围与会话绑定校验（`ai:tool-exec` 与 `ai:rollback-edit` 共用）：
/// 1. 校验请求体 `runScope` / `hostKey` / `linkedSessions` / `sessionId`；
/// 2. 一次查表取得目标 `sid` 对应的存活会话与连接代次 `epoch`；
/// 3. 强制核验请求 `hostKey` 与会话实际稳定主机键 `session_host_key(&session.host)` 一致，
///    杜绝多主机回合中 `hostKey` 与 `sessionId` 指向不同主机的错位执行；
/// 4. 校验 `session.host` 在 `runScope` 内及主机 AI 访问策略非 `deny`。
pub(super) async fn validate_tool_session(
    state: &AppState,
    p: &Value,
) -> Result<ValidatedToolSession, Value> {
    let (sid, hk) = validate_tool_scope(p)?;
    let session = state.ssh.sessions.lock().await.get(&sid).cloned();
    let Some(session) = session.filter(|s| s.is_transport_alive()) else {
        return Err(err("session_gone", SESSION_GONE_MSG));
    };
    let actual_key = session_host_key(&session.host);
    if !scope_key_matches(&actual_key, &hk) {
        return Err(err(
            "out_of_scope",
            format!("目标会话所属主机与请求主机标识「{hk}」不一致，已拒绝执行"),
        ));
    }
    if !session_host_in_run_scope(p, &session.host) {
        return Err(err(
            "out_of_scope",
            "目标会话所属主机不在本轮允许的主机范围（runScope）内",
        ));
    }
    let access = ai_access(state, &session.host);
    if access == "deny" {
        return Err(err("host_denied", "该主机设置为禁止 AI 访问"));
    }
    let epoch = session.epoch;
    Ok(ValidatedToolSession {
        sid,
        epoch,
        session,
        access,
    })
}

pub async fn tool_exec(app: &tauri::AppHandle, state: &AppState, p: &Value) -> Value {
    let ValidatedToolSession {
        sid,
        epoch,
        session,
        access,
    } = match validate_tool_session(state, p).await {
        Ok(v) => v,
        Err(e) => return e,
    };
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
        epoch,
        label,
        run_id,
        abort: guard.flag.clone(),
    };
    let args = &p["args"];
    match p["tool"].as_str().unwrap_or("") {
        "host_info" => {
            let info = hostinfo::get(state, &ctx.sid, ctx.epoch, args["refresh"] == true).await;
            if !state.ssh.is_session_epoch_alive(&ctx.sid, ctx.epoch).await {
                return err("session_gone", SESSION_GONE_MSG);
            }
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

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum PathAccess {
    Read,
    Write,
}

impl PathAccess {
    fn verb(self) -> &'static str {
        match self {
            Self::Read => "读取",
            Self::Write => "修改",
        }
    }
}

/// 按已校验的会话代次打开 SFTP 通道并解析目标路径，统一归类打开失败、敏感路径拒绝、
/// 路径不存在与断连/换代导致的 `session_gone`。
/// 绝不在失败后自动重连或重放，避免编辑/回滚等写操作被静默重放。
pub(super) async fn open_sftp_io(
    state: &AppState,
    sid: &str,
    epoch: u64,
    raw_path: &str,
    access: PathAccess,
) -> Result<(Arc<russh_sftp::client::SftpSession>, String), Value> {
    let sftp = match state.ssh.open_sftp_for_epoch(sid, epoch).await {
        Ok(s) => s,
        Err(e) => {
            return Err(err_or_gone(state, sid, epoch, format!("无法打开 SFTP 通道：{e}")).await)
        }
    };
    let real = match files::resolve(&sftp, raw_path).await {
        Ok(r) => r,
        Err(e) => return Err(path_error_or_gone(state, sid, epoch, e, access.verb()).await),
    };
    if !state.ssh.is_session_epoch_alive(sid, epoch).await {
        return Err(err("session_gone", SESSION_GONE_MSG));
    }
    Ok((sftp, real))
}

async fn sftp_tool(ctx: &Ctx<'_>, tool: &str, args: &Value) -> Value {
    let (sftp, real) = match open_sftp_io(
        ctx.state,
        &ctx.sid,
        ctx.epoch,
        args["path"].as_str().unwrap_or(""),
        PathAccess::Read,
    )
    .await
    {
        Ok(v) => v,
        Err(e) => return e,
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
        Err(e) => err_or_gone(ctx.state, &ctx.sid, ctx.epoch, e).await,
    }
}
