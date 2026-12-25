//! edit_file / rollback_edit 桥接：SFTP 版 EditIo 与 edit 引擎调用。

use super::audit::audit;
use super::edit::{self, EditError, EditSpec};
use super::files;
use super::{
    ai_access, err, err_or_gone, host_key_in_run_scope, now_ms, path_error_or_gone,
    session_allowed, session_host_in_run_scope, Ctx, SESSION_GONE_MSG,
};
use crate::state::AppState;
use async_trait::async_trait;
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::{FileAttributes, OpenFlags};
use serde_json::{json, Value};
use tokio::io::AsyncWriteExt;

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

async fn edit_error_or_gone(state: &AppState, sid: &str, epoch: u64, e: EditError) -> Value {
    if !state.ssh.is_session_epoch_alive(sid, epoch).await {
        return err("session_gone", SESSION_GONE_MSG);
    }
    edit_error_value(e)
}

async fn open_sftp_io(ctx: &Ctx<'_>) -> Result<std::sync::Arc<SftpSession>, Value> {
    match ctx.state.ssh.open_sftp(&ctx.sid).await {
        Ok(s) => Ok(s),
        Err(e) => Err(err_or_gone(
            ctx.state,
            &ctx.sid,
            ctx.epoch,
            format!("无法打开 SFTP 通道：{e}"),
        )
        .await),
    }
}
/// `edit_file` 的 stage 只认请求顶层字段。`args` 里出现 stage 说明前后端协议错位
/// （前端曾把 stage 塞进 args，后端只读顶层 → 点「确认写入」永远落回 preview），
/// 这里直接报协议错误，不再静默降级成 preview。
pub(super) fn edit_stage(p: &Value) -> Result<&'static str, Value> {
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
pub(super) async fn edit_file_tool(ctx: &Ctx<'_>, p: &Value, args: &Value) -> Value {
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
        Err(e) => return path_error_or_gone(ctx.state, &ctx.sid, ctx.epoch, e, "修改").await,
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
                Err(e) => edit_error_or_gone(ctx.state, &ctx.sid, ctx.epoch, e).await,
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
            Err(e) => edit_error_or_gone(ctx.state, &ctx.sid, ctx.epoch, e).await,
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
    let Some(session) = session.filter(|s| s.is_transport_alive()) else {
        return err("session_gone", SESSION_GONE_MSG);
    };
    let epoch = session.epoch;
    if !session_host_in_run_scope(p, &session.host) {
        return err("out_of_scope", "目标会话所属主机不在本轮允许的主机范围内");
    }
    if ai_access(state, &session.host) == "deny" {
        return err("host_denied", "该主机设置为禁止 AI 访问");
    }
    let sftp = match state.ssh.open_sftp(&sid).await {
        Ok(s) => s,
        Err(e) => return err_or_gone(state, &sid, epoch, format!("无法打开 SFTP 通道：{e}")).await,
    };
    let real = match files::resolve(&sftp, p["path"].as_str().unwrap_or("")).await {
        Ok(r) => r,
        Err(e) => return path_error_or_gone(state, &sid, epoch, e, "修改").await,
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
        Err(e) => edit_error_or_gone(state, &sid, epoch, e).await,
    }
}
