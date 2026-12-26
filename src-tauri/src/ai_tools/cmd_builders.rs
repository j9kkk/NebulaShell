//! tail/search/journal 命令构造与只读命令工具执行。

use super::run::{self, RunEnd, RunSpec};
use super::{err, err_or_gone, files, hostinfo, path_error_or_gone, Ctx, SESSION_GONE_MSG};
use crate::state::AppState;
use serde_json::{json, Value};
use std::time::Duration;

pub(super) fn clamp(v: &Value, default: u64, max: u64) -> u64 {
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
        .filter(|s| crate::session_meta::is_windows_drive_path(s))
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
        .filter(|s| crate::session_meta::is_windows_drive_path(s))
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

pub(super) async fn ensure_journal_ready(
    state: &AppState,
    sid: &str,
    epoch: u64,
    info: &hostinfo::HostInfo,
) -> Result<(), Value> {
    if !info.os_known && !state.ssh.is_session_epoch_alive(sid, epoch).await {
        return Err(err("session_gone", SESSION_GONE_MSG));
    }
    if !info.journald {
        return Err(err(
            "unsupported",
            "该主机没有 journalctl（非 systemd 系统），请改用 tail_file 读取日志文件",
        ));
    }
    Ok(())
}

pub(super) async fn command_tool(ctx: &Ctx<'_>, tool: &str, args: &Value) -> Value {
    let info = hostinfo::get(ctx.state, &ctx.sid, ctx.epoch, false).await;
    if !info.os_known
        && !ctx
            .state
            .ssh
            .is_session_epoch_alive(&ctx.sid, ctx.epoch)
            .await
    {
        return err("session_gone", SESSION_GONE_MSG);
    }
    let is_win = info.os_family == "windows";
    let cmd = if tool == "read_journal" {
        if let Err(e) = ensure_journal_ready(ctx.state, &ctx.sid, ctx.epoch, &info).await {
            return e;
        }
        journal_cmd(args)
    } else {
        let sftp = match ctx.state.ssh.open_sftp_for_epoch(&ctx.sid, ctx.epoch).await {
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
            epoch: ctx.epoch,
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
            if r.exit_code.is_none()
                && r.signal.is_none()
                && !ctx
                    .state
                    .ssh
                    .is_session_epoch_alive(&ctx.sid, ctx.epoch)
                    .await
            {
                return err("session_gone", SESSION_GONE_MSG);
            }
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
        Err(e) => err_or_gone(ctx.state, &ctx.sid, ctx.epoch, e).await,
    }
}
