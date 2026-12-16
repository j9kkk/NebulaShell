//! git 相关规则：危险操作与外部仓库拉取/上传。

use super::super::lexer::Word;
use super::super::rules_disconnect;
use super::super::rules_net;
use super::super::*;
use super::Args;

/// git 配置里能执行任意命令的键（`-c` 或 `clone --config` 传入）。
fn git_exec_config(kv: &str) -> bool {
    let key = kv.split('=').next().unwrap_or("").to_ascii_lowercase();
    matches!(
        key.as_str(),
        "core.sshcommand"
            | "core.fsmonitor"
            | "core.pager"
            | "core.editor"
            | "core.hookspath"
            | "core.askpass"
            | "core.gitproxy"
            | "protocol.ext.allow"
            | "credential.helper"
            | "diff.external"
            | "gpg.program"
            | "sequence.editor"
            | "uploadpack.packobjectshook"
    ) || key.starts_with("alias.")
        || key.starts_with("filter.")
        || (key.starts_with("diff.") && key.ends_with(".textconv"))
        || (key.starts_with("merge.") && key.ends_with(".driver"))
}

/// 改写网络目标的 git 配置（URL 重写、代理）：下载目标不再静态可知。
fn git_net_config(kv: &str) -> bool {
    let key = kv.split('=').next().unwrap_or("").to_ascii_lowercase();
    key.starts_with("url.") || key.contains("proxy")
}

/// clone/fetch/pull/ls-remote 带值的选项（其值不是仓库地址）。
const GIT_NET_VALUE_OPTS: &[&str] = &[
    "-b",
    "--branch",
    "--depth",
    "-o",
    "--origin",
    "-c",
    "--config",
    "--reference",
    "--reference-if-able",
    "--separate-git-dir",
    "--template",
    "-j",
    "--jobs",
    "--filter",
    "--shallow-since",
    "--shallow-exclude",
    "--server-option",
    "--bundle-uri",
];

/// 仓库地址对应的默认目录名（`https://h/a/b.git` → `b`）。
fn repo_dir_name(url: &str) -> Option<String> {
    let name = url
        .trim_end_matches('/')
        .rsplit(['/', ':'])
        .next()?
        .trim_end_matches(".git");
    (!name.is_empty()).then(|| name.to_string())
}

pub(super) fn git(w: &[Word], ctx: &GuardCtx, v: &mut Verdict) {
    // 跳过全局选项（-C 目录、-c 键=值 带值），顺带检查 -c 配置。
    let mut i = 0;
    let mut dir: Option<&str> = None;
    let mut net_rewrite = false;
    let mut check_config = |kv: &Word, v: &mut Verdict| {
        if kv.dynamic || git_exec_config(&kv.text) {
            v.add(Tier::Danger, R_OBFUSCATED);
        }
        net_rewrite |= git_net_config(&kv.text);
    };
    while let Some(x) = w.get(i) {
        match x.text.as_str() {
            "-C" => {
                dir = w.get(i + 1).map(|d| d.text.as_str());
                i += 2;
            }
            "-c" => {
                if let Some(kv) = w.get(i + 1) {
                    check_config(kv, v);
                }
                i += 2;
            }
            t if t.starts_with('-') => i += 1,
            _ => break,
        }
    }
    let Some(sub) = w.get(i) else {
        return;
    };
    let sub = sub.text.as_str();
    let rest = &w[i + 1..];
    let a = Args(rest);
    // 子命令里同样能传配置，或指定在远端/本地执行的程序（--upload-pack、ext:: 传输）。
    for (j, x) in rest.iter().enumerate() {
        let t = x.text.as_str();
        if t == "-c" || t == "--config" {
            if let Some(kv) = rest.get(j + 1) {
                check_config(kv, v);
            }
        } else if let Some(kv) = t.strip_prefix("--config=") {
            check_config(
                &Word {
                    text: kv.to_string(),
                    ..x.clone()
                },
                v,
            );
        }
        let runs_program = t.starts_with("--upload-pack")
            || t.starts_with("--receive-pack")
            || t.starts_with("--exec")
            || (t == "-u" && matches!(sub, "clone" | "fetch" | "pull" | "ls-remote" | "archive"))
            || t.starts_with("ext::");
        if runs_program {
            v.add(Tier::Danger, R_OBFUSCATED);
        }
    }
    let bad = match sub {
        "reset" => a.has("--hard"),
        "clean" => a.short('f') || a.has("--force"),
        "push" => {
            a.short('f')
                || a.short('d')
                || a.has_any(&[
                    "--force",
                    "--force-with-lease",
                    "--delete",
                    "--mirror",
                    "--prune",
                ])
                || a.pos_text()
                    .iter()
                    .any(|t| t.starts_with('+') || t.starts_with(':'))
        }
        "branch" => a.short('D'),
        "stash" => matches!(a.pos_text().first(), Some(&"drop" | &"clear")),
        "checkout" => a.has_any(&["--", ".", "--force"]) || a.short('f'),
        "restore" => !a.has_any(&["--staged", "-S"]),
        "filter-branch" | "filter-repo" => true,
        _ => false,
    };
    if bad {
        v.add(Tier::Danger, R_GIT);
    }
    match sub {
        // 推送 = 把仓库内容（可能含误提交的密钥）送到远端。
        "push" | "send-pack" => v.add(Tier::Egress, R_UPLOAD),
        // 显式给出外部仓库地址的拉取；不带地址（用已配置的远端）仍是普通操作。
        "clone" | "fetch" | "pull" | "ls-remote" => {
            let pos = rules_disconnect::positional_with(rest, GIT_NET_VALUE_OPTS, "bocj");
            let mut hosts = Vec::new();
            let mut dynamic = false;
            for x in &pos {
                if x.dynamic {
                    dynamic = true;
                } else if let Some(h) = rules_disconnect::git_remote_host(&x.text) {
                    hosts.push(h);
                }
            }
            if hosts.is_empty() && !dynamic {
                return;
            }
            v.add(Tier::Egress, R_DOWNLOAD);
            for h in hosts {
                push_unique(&mut v.net_hosts, h);
            }
            if dynamic {
                v.block_allow(rules_net::B_DYNAMIC);
            }
            if net_rewrite {
                v.block_allow(rules_net::B_PROXY);
            }
            if sub == "clone" {
                let target = match (pos.first(), pos.get(1)) {
                    (_, Some(d)) if !d.dynamic => Some(d.text.clone()),
                    (Some(u), None) if !u.dynamic => repo_dir_name(&u.text),
                    _ => None,
                };
                match target {
                    Some(t) => {
                        let base = dir.map_or(ctx.cwd.to_string(), |d| resolve_path(ctx.cwd, d));
                        push_unique(&mut v.downloads, resolve_path(&base, &t));
                    }
                    None => v.block_allow(rules_net::B_NAME_UNKNOWN),
                }
            }
        }
        _ => {}
    }
}
