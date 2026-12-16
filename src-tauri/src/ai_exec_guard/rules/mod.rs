//! 逐段分级：剥前缀 → 定位真实命令 → 按命令名分派规则。
//!
//! 本文件是分派入口与前缀/污点/参数辅助；破坏类规则在 rules/destructive.rs，
//! git 规则在 rules/git.rs，容器规则在 rules/containers.rs。

mod containers;
mod destructive;
mod git;

use super::lexer::{Lexed, Segment, Word};
use super::paths::{path_policy, PathPolicy};
use super::rules_disconnect;
use super::rules_interp;
use super::rules_net;
use super::rules_write;
use super::*;
use containers::containers;
use destructive::{database, destructive, find};
use git::git;

pub(super) fn classify_segment(
    lx: &Lexed,
    idx: usize,
    ctx: &GuardCtx,
    depth: usize,
    v: &mut Verdict,
) {
    let seg = &lx.segments[idx];
    rules_write::redirects(seg, ctx, v);
    for w in &seg.words {
        check_sensitive_word(w, v);
    }
    classify_words(lx, idx, &seg.words, ctx, depth, v);
}

/// 任何位置引用密钥/凭据文件都要确认（读取、拷贝、上传、改权限都算）。
fn check_sensitive_word(w: &Word, v: &mut Verdict) {
    if w.dynamic {
        return;
    }
    let mut t = w.text.as_str();
    if let Some((k, val)) = t.split_once('=') {
        if k.starts_with('-') || k == "if" || k == "of" {
            t = val;
        }
    }
    let t = t.strip_prefix('@').unwrap_or(t);
    if !t.is_empty() && !t.starts_with('-') && path_policy(t) == PathPolicy::Deny {
        v.add(Tier::Danger, R_SENSITIVE);
    }
}

pub(super) fn basename(p: &str) -> &str {
    p.rsplit('/').next().unwrap_or(p)
}

fn is_assignment(t: &str) -> bool {
    let Some((name, _)) = t.split_once('=') else {
        return false;
    };
    let name = name.strip_suffix('+').unwrap_or(name);
    let mut cs = name.chars();
    cs.next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && cs.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// 跳过选项，返回第一个非选项词下标；`with_value` 中的选项再吞一个参数。
pub(super) fn skip_opts(w: &[Word], mut k: usize, with_value: &[&str]) -> usize {
    while let Some(x) = w.get(k) {
        let t = x.text.as_str();
        if t == "--" {
            return k + 1;
        }
        if !t.starts_with('-') || t == "-" {
            break;
        }
        k += if with_value.contains(&t) { 2 } else { 1 };
    }
    k.min(w.len())
}

/// 取某个带值选项的值（`-c CMD`）。
fn option_value<'a>(w: &'a [Word], names: &[&str]) -> Option<&'a Word> {
    w.iter()
        .position(|x| names.contains(&x.text.as_str()))
        .and_then(|i| w.get(i + 1))
}

fn join_words(w: &[Word]) -> String {
    w.iter()
        .map(|x| x.text.as_str())
        .collect::<Vec<_>>()
        .join(" ")
}

const SUDO_VALUE_OPTS: &[&str] = &[
    "-u",
    "-g",
    "-C",
    "-D",
    "-h",
    "-p",
    "-r",
    "-t",
    "-U",
    "-T",
    "--user",
    "--group",
    "--chdir",
    "--prompt",
    "--role",
    "--type",
    "--other-user",
    "--host",
];

/// 若 `w[k]` 是不改变语义的前缀（赋值、sudo、env、nohup…），返回其后的下标；
/// `root` 记录是否以 root 身份执行。
fn simple_prefix(w: &[Word], k: usize, root: &mut bool) -> Option<usize> {
    let x = w.get(k)?;
    if x.dynamic {
        return None;
    }
    let t = x.text.as_str();
    if !x.quoted && (is_assignment(t) || is_prefix_keyword(t)) {
        return Some(k + 1);
    }
    let next = match basename(t) {
        "sudo" | "doas" => {
            let n = skip_opts(w, k + 1, SUDO_VALUE_OPTS);
            let user = option_value(&w[k + 1..n], &["-u", "--user"]).map(|u| u.text.as_str());
            if user.is_none_or(|u| matches!(u, "root" | "0" | "#0")) {
                *root = true;
            }
            n
        }
        "env" => {
            let split = w[k + 1..]
                .iter()
                .take_while(|o| o.text.starts_with('-'))
                .any(|o| o.text.starts_with("-S") || o.text.starts_with("--split-string"));
            if split {
                return None;
            }
            skip_opts(w, k + 1, &["-u", "--unset", "-C", "--chdir"])
        }
        "nohup" | "setsid" | "builtin" | "busybox" | "unbuffer" => skip_opts(w, k + 1, &[]),
        "exec" => skip_opts(w, k + 1, &["-a"]),
        "nice" => skip_opts(w, k + 1, &["-n", "--adjustment"]),
        "ionice" => skip_opts(w, k + 1, &["-c", "-n", "-p", "-P", "-u", "--class"]),
        "stdbuf" => skip_opts(w, k + 1, &["-i", "-o", "-e"]),
        "time" => skip_opts(w, k + 1, &["-f", "-o", "--format", "--output"]),
        // 选项之后还有一个时长 / 新根目录参数。
        "timeout" => skip_opts(w, k + 1, &["-s", "-k", "--signal", "--kill-after"]) + 1,
        "chroot" => skip_opts(w, k + 1, &["--userspec", "--groups"]) + 1,
        "command" => {
            if w.get(k + 1)
                .is_some_and(|o| o.text == "-v" || o.text == "-V")
            {
                return Some(w.len());
            }
            skip_opts(w, k + 1, &[])
        }
        _ => return None,
    };
    Some(next.min(w.len()))
}

/// 后面紧跟一条命令的 shell 保留字：`then rm -rf x` 的命令是 rm，不是 then。
fn is_prefix_keyword(t: &str) -> bool {
    matches!(
        t,
        "if" | "then" | "else" | "elif" | "while" | "until" | "do" | "!" | "{"
    )
}

/// 条件与循环结构的保留字：出现即说明分段未必按书写顺序、未必都会执行。
pub(super) fn is_flow_keyword(t: &str) -> bool {
    matches!(
        t,
        "if" | "then"
            | "else"
            | "elif"
            | "fi"
            | "for"
            | "do"
            | "done"
            | "while"
            | "until"
            | "case"
            | "esac"
            | "select"
    )
}

/// 段的真实命令名（剥掉前缀后的 basename），供管道上下游判断。
pub(super) fn segment_head(seg: &Segment) -> Option<String> {
    let mut k = 0;
    let mut root = false;
    while let Some(n) = simple_prefix(&seg.words, k, &mut root) {
        k = n;
    }
    seg.words.get(k).map(|w| basename(&w.text).to_string())
}

pub(super) fn classify_words(
    lx: &Lexed,
    idx: usize,
    words: &[Word],
    ctx: &GuardCtx,
    depth: usize,
    v: &mut Verdict,
) {
    let mut k = 0;
    let mut root = false;
    while let Some(n) = simple_prefix(words, k, &mut root) {
        k = n;
    }
    if root {
        v.as_root = true;
    }
    // chroot、env -C、sudo -D 改了根目录或执行目录：按 cwd 解析的路径都不对。
    if words[..k.min(words.len())].iter().any(|x| {
        let t = x.text.as_str();
        basename(t) == "chroot" || matches!(t, "-C" | "-D" | "--chdir") || t.starts_with("--chdir=")
    }) {
        v.block_allow(grant::B_CWD);
    }
    let Some(w) = words.get(k) else {
        return;
    };
    if w.dynamic {
        // 命令名运行期才确定（$x、$(...)、ANSI-C 引号）：看不透即确认。
        v.add(Tier::Danger, R_OBFUSCATED);
        return;
    }
    let head = basename(&w.text);
    let rest = &words[k + 1..];
    match head {
        "env" => {
            // 只剩 -S/--split-string：其参数本身就是命令行。
            match option_value(rest, &["-S", "--split-string"]) {
                Some(s) if !s.dynamic => {
                    let n = skip_opts(rest, 0, &["-S", "--split-string", "-u", "-C"]);
                    let tail = join_words(&rest[n..]);
                    classify_nested(&format!("{} {tail}", s.text), ctx, depth, v);
                }
                _ => v.add(Tier::Danger, R_OBFUSCATED),
            }
        }
        "xargs" => {
            const XARGS_VALUE_OPTS: &[&str] = &[
                "-n",
                "-L",
                "-s",
                "-P",
                "-d",
                "-E",
                "-I",
                "-a",
                "--max-args",
                "--max-lines",
                "--max-procs",
                "--delimiter",
                "--arg-file",
                "--replace",
                "--eof",
            ];
            // xargs 把 stdin 拼到命令末尾：补一个动态占位参与分级（裸 `xargs kill`
            // 才会被认作结束进程）；-I 是替换占位符，不补。目标都运行期才知道。
            v.block_allow(grant::B_TARGET);
            let n = skip_opts(rest, 0, XARGS_VALUE_OPTS);
            if n < rest.len() {
                let replace = rest[..n].iter().any(|x| {
                    let t = x.text.as_str();
                    t.starts_with("-I") || t.starts_with("-i") || t.starts_with("--replace")
                });
                let mut cmd = rest[n..].to_vec();
                if !replace {
                    cmd.push(Word {
                        text: "$XARGS".into(),
                        dynamic: true,
                        ..Default::default()
                    });
                }
                classify_words(lx, idx, &cmd, ctx, depth + 1, v);
            }
        }
        "watch" => {
            let n = skip_opts(rest, 0, &["-n", "--interval"]);
            let cmd = &rest[n..];
            if cmd.iter().any(|x| x.dynamic) {
                v.add(Tier::Danger, R_OBFUSCATED);
            } else if !cmd.is_empty() {
                classify_nested(&join_words(cmd), ctx, depth, v);
            }
        }
        "su" | "runuser" | "flock" | "sg" => {
            if head == "su"
                && rest
                    .iter()
                    .all(|x| x.text.starts_with('-') || x.text == "root")
            {
                v.as_root = true;
            }
            if let Some(c) = option_value(rest, &["-c", "--command"]) {
                if c.dynamic {
                    v.add(Tier::Danger, R_OBFUSCATED);
                } else {
                    classify_nested(&c.text, ctx, depth, v);
                }
            } else if head == "runuser" {
                let n = skip_opts(rest, 0, &["-u", "-g", "-G", "--user", "--group"]);
                classify_words(lx, idx, &rest[n..], ctx, depth + 1, v);
            } else if head == "flock" {
                // flock [选项] 锁文件 命令...
                let n = skip_opts(rest, 0, &["-w", "--timeout", "-E", "--conflict-exit-code"]);
                if n + 1 < rest.len() {
                    classify_words(lx, idx, &rest[n + 1..], ctx, depth + 1, v);
                }
            }
        }
        "systemd-run" => {
            const VALUE_OPTS: &[&str] = &[
                "-u",
                "--unit",
                "-p",
                "--property",
                "-E",
                "--setenv",
                "-M",
                "--machine",
                "--description",
                "--slice",
                "-H",
                "--host",
                "--uid",
                "--gid",
                "--nice",
                "--working-directory",
                "--on-calendar",
                "--on-active",
            ];
            let n = skip_opts(rest, 0, VALUE_OPTS);
            classify_words(lx, idx, &rest[n..], ctx, depth + 1, v);
        }
        _ => dispatch(lx, idx, &w.text, head, rest, ctx, depth, v),
    }
}

#[allow(clippy::too_many_arguments)]
fn dispatch(
    lx: &Lexed,
    idx: usize,
    head_path: &str,
    head: &str,
    args: &[Word],
    ctx: &GuardCtx,
    depth: usize,
    v: &mut Verdict,
) {
    if rules_write::is_tmp_path(head_path) {
        v.add(Tier::Egress, R_TMP_EXEC);
    }
    taint_check(head_path, head, args, ctx, v);
    destructive(head_path, head, args, ctx, v);
    match head {
        "find" => find(lx, idx, args, ctx, depth, v),
        "git" => git(args, ctx, v),
        "docker" | "podman" | "nerdctl" | "docker-compose" | "podman-compose" => {
            containers(head, args, v)
        }
        "mysql" | "mariadb" | "psql" | "sqlite3" | "clickhouse-client" | "mongo" | "mongosh"
        | "redis-cli" | "cqlsh" => database(lx, idx, args, v),
        _ => {}
    }
    rules_write::writes(head, args, ctx, v);
    rules_interp::interpreters(lx, idx, head, args, ctx, depth, v);
    rules_disconnect::disconnect(lx, idx, head, args, v);
    rules_net::network(head, args, ctx, v);
    rules_net::download_pipes(lx, idx, head, ctx, v);
}

/// `cd`/`pushd` 的静态目标：之后的分段据此解析相对路径。
pub(super) fn cd_target(seg: &Segment) -> Option<String> {
    let head = segment_head(seg)?;
    if !matches!(head.as_str(), "cd" | "pushd") {
        return None;
    }
    let target = seg
        .words
        .iter()
        .skip_while(|w| basename(&w.text) != head)
        .skip(1)
        .find(|w| !w.text.starts_with('-'))?;
    (!target.dynamic && !target.text.is_empty()).then(|| target.text.clone())
}

/// 引用下载产物也只是查看内容的命令（校验哈希、阅读是好习惯，不算执行）。
const TAINT_READONLY: &[&str] = &[
    "cat",
    "head",
    "tail",
    "less",
    "more",
    "file",
    "stat",
    "ls",
    "wc",
    "sha1sum",
    "sha224sum",
    "sha256sum",
    "sha384sum",
    "sha512sum",
    "md5sum",
    "b2sum",
    "cksum",
    "diff",
    "cmp",
    "grep",
    "egrep",
    "fgrep",
    "rg",
    "strings",
    "hexdump",
    "xxd",
    "od",
    "du",
    "jq",
    "yq",
    "rm",
    "curl",
    "wget",
    "cd",
    "pushd",
    "echo",
    "test",
    "[",
    "git",
];

/// 在下载产物目录（如 git clone 的仓库）里运行就会执行其中代码的构建/安装工具。
const BUILD_TOOLS: &[&str] = &[
    "make",
    "gmake",
    "cmake",
    "ninja",
    "meson",
    "npm",
    "yarn",
    "pnpm",
    "bun",
    "npx",
    "pip",
    "pip3",
    "cargo",
    "go",
    "mvn",
    "gradle",
    "ant",
    "bundle",
    "rake",
    "composer",
    "autoreconf",
    "python",
    "python3",
    "node",
    "ruby",
    "perl",
    "php",
    "sh",
    "bash",
    "zsh",
    "docker",
    "docker-compose",
    "podman",
];

/// 执行、安装、移动、解压本会话下载的文件都要确认：授权下载之后最常见的
/// 远程代码执行路径是「先下载、再执行」两步走，单看哪一步都像普通命令。
fn taint_check(head_path: &str, head: &str, args: &[Word], ctx: &GuardCtx, v: &mut Verdict) {
    if ctx.tainted.is_empty() && v.downloads.is_empty() {
        return;
    }
    let hit_head = head_path.contains('/') && is_tainted(ctx, v, head_path);
    let hit_cwd = BUILD_TOOLS.contains(&head) && !ctx.cwd.is_empty() && is_tainted(ctx, v, ctx.cwd);
    let hit_arg = !TAINT_READONLY.contains(&head)
        && args.iter().filter(|w| !w.dynamic).any(|w| {
            let t = w.text.as_str();
            let t = match t.split_once('=') {
                Some((k, val)) if k.starts_with('-') => val,
                _ => t,
            };
            let t = t.strip_prefix('@').unwrap_or(t);
            !t.is_empty() && !t.starts_with('-') && is_tainted(ctx, v, t)
        });
    if hit_head || hit_cwd || hit_arg {
        v.add(Tier::Egress, R_EXEC_DOWNLOADED);
    }
}

/// 参数视图：短选项簇判断、位置参数提取。
pub(super) struct Args<'a>(pub &'a [Word]);

impl<'a> Args<'a> {
    pub fn texts(&self) -> impl Iterator<Item = &'a str> {
        self.0.iter().map(|w| w.text.as_str())
    }
    pub fn has(&self, f: &str) -> bool {
        self.texts().any(|t| t == f)
    }
    pub fn has_any(&self, fs: &[&str]) -> bool {
        self.texts().any(|t| fs.contains(&t))
    }
    /// 短选项簇里含某字母（`-rf` 同时含 r 与 f）；遇 `--` 停止。
    pub fn short(&self, c: char) -> bool {
        for t in self.texts() {
            if t == "--" {
                break;
            }
            if t.len() > 1 && t.starts_with('-') && !t.starts_with("--") && t[1..].contains(c) {
                return true;
            }
        }
        false
    }
    /// 非选项参数（`--` 之后全部算）。
    pub fn positional(&self) -> Vec<&'a Word> {
        let mut out = Vec::new();
        let mut opts = true;
        for w in self.0 {
            let t = w.text.as_str();
            if opts && t == "--" {
                opts = false;
                continue;
            }
            if opts && t.starts_with('-') && t != "-" {
                continue;
            }
            out.push(w);
        }
        out
    }
    pub fn pos_text(&self) -> Vec<&'a str> {
        self.positional()
            .into_iter()
            .map(|w| w.text.as_str())
            .collect()
    }
}
