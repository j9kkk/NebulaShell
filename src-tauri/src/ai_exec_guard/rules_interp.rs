//! 解释器规则：shell/python/awk 等内联代码、管道喂入与 heredoc。

use super::lexer::{Lexed, Sep, Word};
use super::rules::{segment_head, Args};
use super::rules_write::is_tmp_path;
use super::*;

const SHELLS: &[&str] = &[
    "sh", "bash", "zsh", "dash", "ksh", "mksh", "ash", "fish", "csh", "tcsh", "rbash",
];
const DOWNLOADERS: &[&str] = &[
    "curl", "wget", "fetch", "aria2c", "axel", "http", "https", "xh", "nc", "ncat", "socat", "scp",
    "ssh", "lynx", "w3m",
];

fn is_interpreter(h: &str) -> bool {
    h.starts_with("python")
        || h.starts_with("pypy")
        || h.starts_with("perl")
        || h.starts_with("php")
        || h.starts_with("lua")
        || matches!(
            h,
            "ruby"
                | "node"
                | "nodejs"
                | "deno"
                | "bun"
                | "Rscript"
                | "tclsh"
                | "osascript"
                | "pwsh"
                | "powershell"
                | "expect"
                | "julia"
                | "groovy"
        )
}

/// 解释器的内联代码选项（程序文本在命令行上，规则看不到里面）。
fn has_inline_code(head: &str, w: &[Word]) -> bool {
    let opts: Vec<&str> = w
        .iter()
        .map(|x| x.text.as_str())
        .take_while(|t| t.starts_with('-'))
        .collect();
    // 短选项簇里的字母（遇到非字母即止：-I/usr/share 不算含 e）。
    let cluster = |t: &str| -> String {
        if t.starts_with("--") {
            return String::new();
        }
        t[1..]
            .chars()
            .take_while(|c| c.is_ascii_alphabetic())
            .collect()
    };
    if head.starts_with("python") || head.starts_with("pypy") {
        return opts.iter().any(|t| cluster(t).ends_with('c'));
    }
    if head.starts_with("perl") || head == "ruby" {
        return opts.iter().any(|t| cluster(t).contains(['e', 'E']));
    }
    match head {
        "node" | "nodejs" | "bun" => opts
            .iter()
            .any(|t| matches!(*t, "-e" | "--eval" | "-p" | "--print")),
        "deno" => w.first().is_some_and(|x| x.text == "eval"),
        "pwsh" | "powershell" => opts.iter().any(|t| {
            matches!(
                t.to_ascii_lowercase().as_str(),
                "-c" | "-command" | "-encodedcommand" | "-enc" | "-e" | "-ec"
            )
        }),
        "expect" => opts.contains(&"-c"),
        h if h.starts_with("php") => opts.contains(&"-r"),
        h if h.starts_with("lua") || h == "Rscript" || h == "osascript" => opts.contains(&"-e"),
        _ => false,
    }
}

/// 管道上游（`a | b | 本段`）里是否有下载/网络工具。
fn upstream_downloads(lx: &Lexed, idx: usize) -> bool {
    let mut j = idx;
    while j > 0 && lx.segments[j].sep_before == Sep::Pipe {
        j -= 1;
        if segment_head(&lx.segments[j]).is_some_and(|h| DOWNLOADERS.contains(&h.as_str())) {
            return true;
        }
    }
    false
}

fn mentions_download(body: &str) -> bool {
    body.split(|c: char| !c.is_ascii_alphanumeric() && c != '-')
        .any(|t| DOWNLOADERS.contains(&t))
}

pub(super) fn interpreters(
    lx: &Lexed,
    idx: usize,
    head: &str,
    w: &[Word],
    ctx: &GuardCtx,
    depth: usize,
    v: &mut Verdict,
) {
    let seg = &lx.segments[idx];
    match head {
        "eval" => {
            if w.iter().any(|x| x.dynamic) {
                v.add(Tier::Danger, R_OBFUSCATED);
            } else {
                let joined = w.iter().map(|x| x.text.as_str()).collect::<Vec<_>>();
                classify_nested(&joined.join(" "), ctx, depth, v);
            }
            return;
        }
        "source" | "." => {
            if let Some(f) = w.first() {
                if f.dynamic {
                    v.add(Tier::Danger, R_OBFUSCATED);
                } else if is_tmp_path(&f.text) {
                    v.add(Tier::Egress, R_TMP_EXEC);
                }
            }
            return;
        }
        "awk" | "gawk" | "mawk" | "nawk" => {
            awk(w, v);
            return;
        }
        _ => {}
    }
    listeners(head, w, v);
    let shell = SHELLS.contains(&head);
    if !shell && !is_interpreter(head) {
        return;
    }
    if shell {
        // -c 后的字符串就是命令行：递归分级（-lc、-ec 等短选项簇也算）。
        let c_flag = w
            .iter()
            .take_while(|x| x.text.starts_with('-'))
            .position(|x| {
                let t = x.text.as_str();
                !t.starts_with("--") && t[1..].contains('c')
            });
        if let Some(pos) = c_flag {
            match w.get(pos + 1) {
                Some(code) if code.dynamic => v.add(Tier::Danger, R_OBFUSCATED),
                Some(code) => classify_nested(&code.text, ctx, depth, v),
                None => {}
            }
            return;
        }
    } else if has_inline_code(head, w) {
        v.add(Tier::Danger, R_INLINE_SCRIPT);
        return;
    }
    // heredoc / here-string 喂给解释器。
    let mut fed_by_redirect = false;
    for r in &seg.redirects {
        match (r.op, &r.heredoc) {
            ("<<" | "<<-", Some(body)) => {
                fed_by_redirect = true;
                if shell {
                    classify_nested(body, ctx, depth, v);
                } else {
                    v.add(Tier::Danger, R_INLINE_SCRIPT);
                }
            }
            ("<<<", _) => {
                fed_by_redirect = true;
                if shell && !r.target.dynamic {
                    classify_nested(&r.target.text, ctx, depth, v);
                } else {
                    v.add(Tier::Danger, R_INLINE_SCRIPT);
                }
            }
            ("<", _) => {
                fed_by_redirect = true;
                if is_tmp_path(&r.target.text) {
                    v.add(Tier::Egress, R_TMP_EXEC);
                }
            }
            _ => {}
        }
    }
    let a = Args(w);
    let script = a.positional().into_iter().next();
    let reads_stdin = script.is_none() || (shell && a.short('s'));
    match script {
        Some(s) if s.proc_subst => {
            let dl = lx.proc_substitutions.iter().any(|b| mentions_download(b));
            v.add(
                Tier::Danger,
                if dl { R_DOWNLOAD_SHELL } else { R_PIPE_SHELL },
            );
        }
        Some(s) if s.dynamic && !(shell && a.short('s')) => v.add(Tier::Danger, R_OBFUSCATED),
        Some(s) if is_tmp_path(&s.text) && !(shell && a.short('s')) => {
            v.add(Tier::Egress, R_TMP_EXEC)
        }
        _ => {}
    }
    // 从 stdin 读程序且上游是管道：把内容直接交给解释器执行。
    if reads_stdin && !fed_by_redirect && seg.sep_before == Sep::Pipe {
        let dl = upstream_downloads(lx, idx);
        v.add(
            Tier::Danger,
            if dl { R_DOWNLOAD_SHELL } else { R_PIPE_SHELL },
        );
    }
}

fn awk(w: &[Word], v: &mut Verdict) {
    let mut i = 0;
    while let Some(x) = w.get(i) {
        match x.text.as_str() {
            "-f" | "--file" => return,
            "-F" | "-v" | "--assign" | "--field-separator" => i += 2,
            t if t.starts_with('-') && t != "-" => i += 1,
            _ => break,
        }
    }
    let Some(p) = w.get(i) else {
        return;
    };
    let prog = p.text.as_str();
    let pipes = prog.replace("||", "").contains('|');
    let print_to_file = prog.contains("print") && (prog.contains(">\"") || prog.contains("> \""));
    if prog.contains("system(") || pipes || print_to_file || p.dynamic {
        v.add(Tier::Danger, R_INLINE_SCRIPT);
    }
}

/// 开放网络服务、把目录或文件暴露出去的一次性服务器。
pub(super) fn listeners(head: &str, w: &[Word], v: &mut Verdict) {
    let module = w
        .iter()
        .position(|x| x.text == "-m")
        .and_then(|p| w.get(p + 1))
        .map(|x| x.text.as_str());
    let serves = match head {
        h if h.starts_with("python") || h.starts_with("pypy") => matches!(
            module,
            Some(
                "http.server"
                    | "SimpleHTTPServer"
                    | "uploadserver"
                    | "pyftpdlib"
                    | "smtpd"
                    | "aiosmtpd"
            )
        ),
        h if h.starts_with("php") => w.iter().any(|x| x.text.starts_with("-S")),
        "httpd" => w.iter().any(|x| x.text == "-h"),
        "npx" | "pnpx" | "bunx" => w
            .iter()
            .find(|x| !x.text.starts_with('-'))
            .is_some_and(|x| {
                matches!(
                    x.text.as_str(),
                    "http-server" | "serve" | "live-server" | "local-web-server"
                )
            }),
        _ => false,
    };
    if serves {
        v.add(Tier::Egress, R_LISTEN);
    }
}
