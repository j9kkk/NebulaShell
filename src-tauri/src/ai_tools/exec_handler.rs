//! exec 工具：档位/策略解析、危险命令预览、sudo 校验与执行。

use super::cmd_builders::clamp;
use super::run::{self, RunEnd, RunSpec};
use super::{
    audit::audit, err, err_or_gone, hostinfo, mentions_sudo, now_ms, Ctx, SESSION_GONE_MSG,
};
use crate::ai_exec_guard::grant::{self, GrantTarget};
use crate::ai_exec_guard::{
    classify, preview_command, resolve_path, GuardCtx, Tier, Verdict, R_OVERWRITE_EXISTING,
};
use crate::state::AppState;
use serde_json::{json, Value};
use std::time::Duration;

/// 预检(hostinfo / overwrite_check / grant_facts / preview)期间若传输断开,
/// 直接返回 `session_gone`,避免对已断会话弹出误报的未知系统/覆盖确认卡。
pub(super) async fn ensure_preflight_alive(
    state: &AppState,
    sid: &str,
    epoch: u64,
) -> Result<(), Value> {
    if !state.ssh.is_session_epoch_alive(sid, epoch).await {
        return Err(err("session_gone", SESSION_GONE_MSG));
    }
    Ok(())
}

/// 远端补判「覆盖已有文件」（脚本见 `grant::overwrite_script`）：命中的已有文件
/// 随授权目标一并登记；合并目录、来源看不清只升档不登记，会话授权随之失效。
async fn overwrite_check(ctx: &Ctx<'_>, cwd: &str, v: &mut Verdict) {
    let script = grant::overwrite_script(cwd, &v.redirect_targets, &v.copy_dests);
    let out = match run::quick(
        ctx.state,
        &ctx.sid,
        ctx.epoch,
        &script,
        None,
        Duration::from_secs(10),
    )
    .await
    {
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
    let (_, out) = run::quick(
        ctx.state,
        &ctx.sid,
        ctx.epoch,
        &script,
        None,
        Duration::from_secs(20),
    )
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
            epoch: ctx.epoch,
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
pub(super) enum ExecMode {
    Manual,
    Auto,
    Full,
}

impl ExecMode {
    pub(super) fn from_request(p: &Value) -> Self {
        match p["mode"].as_str() {
            Some("full") => ExecMode::Full,
            Some("auto") => ExecMode::Auto,
            // 缺省/未知一律按 manual(fail-closed:读不懂的档位不给更大权限)。
            _ => ExecMode::Manual,
        }
    }

    pub(super) fn label(self) -> &'static str {
        match self {
            ExecMode::Manual => "manual",
            ExecMode::Auto => "auto",
            ExecMode::Full => "full",
        }
    }
    /// 这个档位下，这条命令要不要停下来问用户。
    /// manual 一律要问；auto 只问高危/外联/判断不了的环境；full 从不停下来问。
    pub(super) fn needs_confirm(self, verdict: &Verdict) -> bool {
        match self {
            ExecMode::Manual => true,
            ExecMode::Auto => verdict.force_confirm || verdict.tier > Tier::Normal,
            ExecMode::Full => false,
        }
    }
}

/// 前端随请求带来的执行策略：档位、用户已确认的档位、会话授权与下载污点。
/// 授权列表只是「用户允许过什么」，命中与否由 guard 在全部补判之后判定。
pub(super) struct ExecPolicy {
    mode: ExecMode,
    confirmed_tier: Option<Tier>,
    allow: Vec<(String, String)>,
    tainted: Vec<String>,
}

impl ExecPolicy {
    pub(super) fn from_request(p: &Value, mode: ExecMode) -> Self {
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

pub(super) async fn exec_tool(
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
    if !info.os_known {
        if let Err(e) = ensure_preflight_alive(ctx.state, &ctx.sid, ctx.epoch).await {
            return e;
        }
    }
    let cwd = match args["cwd"].as_str().filter(|s| !s.trim().is_empty()) {
        Some(c) => c.trim().to_string(),
        None => hostinfo::cwd(ctx.state, &ctx.sid, ctx.epoch).await,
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
        if let Err(e) = ensure_preflight_alive(ctx.state, &ctx.sid, ctx.epoch).await {
            return e;
        }
        let preview = if verdict.tier == Tier::Danger {
            preview(ctx, &cmd, &cwd).await
        } else {
            Value::Null
        };
        if let Err(e) = ensure_preflight_alive(ctx.state, &ctx.sid, ctx.epoch).await {
            return e;
        }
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
                    ctx.epoch,
                    "sudo -k true",
                    Some(pw),
                    Duration::from_secs(15),
                )
                .await;
                let (ok, detail) = match check {
                    Ok((Some(0), _)) => (true, String::new()),
                    Ok((_, out)) => (false, sudo_auth_error(&out, pw)),
                    Err(e) => {
                        if !ctx
                            .state
                            .ssh
                            .is_session_epoch_alive(&ctx.sid, ctx.epoch)
                            .await
                        {
                            return err("session_gone", SESSION_GONE_MSG);
                        }
                        (false, e)
                    }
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
                    ctx.epoch,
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
            epoch: ctx.epoch,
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
        Err(e) => return err_or_gone(ctx.state, &ctx.sid, ctx.epoch, e).await,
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
    crate::state::record_session_event(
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
