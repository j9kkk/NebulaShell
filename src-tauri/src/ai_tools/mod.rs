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
    let Some(session) = session.filter(|s| s.is_transport_alive()) else {
        return err("session_gone", SESSION_GONE_MSG);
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

async fn sftp_tool(ctx: &Ctx<'_>, tool: &str, args: &Value) -> Value {
    let sftp = match ctx.state.ssh.open_sftp(&ctx.sid).await {
        Ok(s) => s,
        Err(e) => {
            return err_or_gone(
                ctx.state,
                &ctx.sid,
                ctx.epoch,
                format!("无法打开 SFTP 通道：{e}"),
            )
            .await
        }
    };
    let real = match files::resolve(&sftp, args["path"].as_str().unwrap_or("")).await {
        Ok(r) => r,
        Err(e) => return path_error_or_gone(ctx.state, &ctx.sid, ctx.epoch, e, "读取").await,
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
