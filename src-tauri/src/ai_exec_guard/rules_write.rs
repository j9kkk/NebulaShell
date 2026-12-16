//! 写入规则：重定向/tee/cp/mv/install/ln/sed/gpg 与敏感写入位置、下载产物辅助。

use super::lexer::{Segment, Word};
use super::paths::{normalize, path_policy, PathPolicy};
use super::rules::Args;
use super::*;

pub(super) fn is_tmp_path(p: &str) -> bool {
    ["/tmp/", "/var/tmp/", "/dev/shm/"]
        .iter()
        .any(|d| p.starts_with(d))
}

pub(super) fn is_block_device(p: &str) -> bool {
    const SAFE: &[&str] = &[
        "/dev/null",
        "/dev/zero",
        "/dev/random",
        "/dev/urandom",
        "/dev/stdin",
        "/dev/stdout",
        "/dev/stderr",
        "/dev/tty",
    ];
    p.starts_with("/dev/")
        && !SAFE.contains(&p)
        && !["/dev/fd/", "/dev/pts/", "/dev/shm/"]
            .iter()
            .any(|d| p.starts_with(d))
}

/// 新建或覆盖都要确认的位置：提权、持久化、登录与启动链路、软件源与信任密钥。
pub(super) fn sensitive_write_location(p: &str) -> bool {
    const PREFIXES: &[&str] = &[
        "/etc/sudoers",
        "/etc/cron",
        "/var/spool/cron",
        "/etc/profile",
        "/etc/passwd",
        "/etc/shadow",
        "/etc/group",
        "/etc/gshadow",
        "/etc/ssh/",
        "/etc/pam.d/",
        "/boot/",
        "/etc/security/",
        // 开机/服务持久化
        "/etc/systemd/",
        "/lib/systemd/",
        "/usr/lib/systemd/",
        "/etc/init.d/",
        "/etc/rc",
        "/etc/update-motd.d/",
        // 软件源与信任密钥（之后安装的一切都来自这里）
        "/etc/apt/sources.list",
        "/etc/apt/trusted.gpg",
        "/etc/apt/keyrings/",
        "/usr/share/keyrings/",
        "/etc/yum.repos.d/",
        "/etc/zypp/repos.d/",
        "/etc/apk/repositories",
        // 动态链接与内核模块加载
        "/etc/ld.so.conf",
        "/etc/ld.so.preload",
        "/etc/modprobe.d/",
        "/etc/modules",
    ];
    const EXACT: &[&str] = &[
        "/etc/bash.bashrc",
        "/etc/environment",
        "/etc/hosts.allow",
        "/etc/hosts.deny",
        "/etc/fstab",
    ];
    const SUFFIXES: &[&str] = &[
        "/.bashrc",
        "/.bash_profile",
        "/.bash_login",
        "/.profile",
        "/.zshrc",
        "/.zprofile",
    ];
    let n = normalize(p);
    PREFIXES.iter().any(|x| n.starts_with(x))
        || EXACT.contains(&n.as_str())
        || SUFFIXES.iter().any(|x| n.ends_with(x))
        || n.contains("/.ssh/")
        || n.contains("/.config/systemd/")
}

/// bash 的 `/dev/tcp`、`/dev/udp` 伪设备：重定向到它就是建立网络连接。
fn is_net_device(p: &str) -> bool {
    p.starts_with("/dev/tcp/") || p.starts_with("/dev/udp/")
}

/// 记录一次写入：敏感位置与磁盘设备直接升档，其余非追加写入留给调用方查存在性。
/// 路径按执行目录解析：`cd /etc && echo x > sudoers` 写的是 /etc/sudoers。
pub(super) fn note_write(target: &Word, append: bool, cwd: &str, v: &mut Verdict) {
    if target.dynamic {
        v.add(Tier::Danger, R_DYNAMIC_TARGET);
        return;
    }
    note_write_path(&target.text, append || target.glob, cwd, v);
}

pub(super) fn note_write_path(t: &str, append: bool, cwd: &str, v: &mut Verdict) {
    if t.is_empty() || t == "-" {
        return;
    }
    let p = resolve_path(cwd, t);
    if is_net_device(&p) {
        v.add(Tier::Egress, R_NETWORK);
    } else if is_block_device(&p) {
        v.add(Tier::Danger, R_DISK);
    } else if p.starts_with("/dev/") {
    } else if sensitive_write_location(&p) {
        v.add(Tier::Danger, R_SENSITIVE_WRITE);
    } else if !append {
        push_unique(&mut v.redirect_targets, p);
    }
}

pub(super) fn redirects(seg: &Segment, ctx: &GuardCtx, v: &mut Verdict) {
    let is_fd = |t: &str| t == "-" || (!t.is_empty() && t.chars().all(|c| c.is_ascii_digit()));
    let cwd = ctx.cwd;
    for r in &seg.redirects {
        match r.op {
            ">" | ">|" | "&>" => note_write(&r.target, false, cwd, v),
            ">>" | "&>>" | "<>" => note_write(&r.target, true, cwd, v),
            ">&" if !is_fd(&r.target.text) => note_write(&r.target, false, cwd, v),
            "<" if !r.target.dynamic && is_net_device(&r.target.text) => {
                v.add(Tier::Egress, R_NETWORK)
            }
            "<" if !r.target.dynamic && path_policy(&r.target.text) == PathPolicy::Deny => {
                v.add(Tier::Danger, R_SENSITIVE)
            }
            _ => {}
        }
    }
}

pub(super) fn writes(head: &str, w: &[Word], ctx: &GuardCtx, v: &mut Verdict) {
    let a = Args(w);
    let cwd = ctx.cwd;
    match head {
        "tee" => {
            let append = a.short('a') || a.has("--append");
            for x in a.positional() {
                note_write(x, append, cwd, v);
            }
        }
        "cp" | "mv" | "install" | "ln" => {
            if head == "ln" && !(a.short('f') || a.has("--force")) {
                return;
            }
            if head == "install" && (a.short('d') || a.has("--directory")) {
                return;
            }
            let Some(c) = copy_args(head, w) else {
                return;
            };
            if c.dest.dynamic {
                v.add(Tier::Danger, R_DYNAMIC_TARGET);
                return;
            }
            let dest = resolve_path(cwd, &c.dest.text);
            if c.into_dir {
                if sensitive_write_location(&dest) {
                    v.add(Tier::Danger, R_SENSITIVE_WRITE);
                }
            } else {
                note_write(&c.dest, false, cwd, v);
            }
            if c.no_dir {
                return;
            }
            let srcs = c
                .srcs
                .iter()
                .map(|s| {
                    if s.dynamic || s.proc_subst || (s.glob && !glob_safe(&s.text)) {
                        None
                    } else {
                        Some((resolve_path(cwd, &s.text), s.glob))
                    }
                })
                .collect();
            let d = CopyDest {
                dest,
                srcs,
                recursive: c.recursive,
            };
            if !v.copy_dests.contains(&d) {
                v.copy_dests.push(d);
            }
        }
        "sed" => {
            let inplace = a.texts().any(|t| {
                t == "--in-place"
                    || t.starts_with("--in-place=")
                    || (t.starts_with('-') && !t.starts_with("--") && t[1..].contains('i'))
            });
            if inplace {
                let files = sed_files(w);
                for x in &files {
                    if !x.dynamic && sensitive_write_location(&resolve_path(cwd, &x.text)) {
                        v.add(Tier::Danger, R_SENSITIVE_WRITE);
                    }
                }
                let fixed = !files.is_empty()
                    && files
                        .iter()
                        .all(|x| !x.dynamic && !x.glob && !x.proc_subst && !x.text.is_empty());
                if fixed {
                    let targets = files.iter().map(|x| grant::GrantTarget::File {
                        class: grant::G_MODIFY,
                        path: resolve_path(cwd, &x.text),
                    });
                    v.add_targets(Tier::Danger, R_INPLACE, targets);
                } else {
                    v.add(Tier::Danger, R_INPLACE);
                }
            }
        }
        "curl" | "wget" => {
            let names: &[&str] = if head == "curl" {
                &["-o", "--output"]
            } else {
                &["-O", "--output-document"]
            };
            for (i, x) in w.iter().enumerate() {
                if names.contains(&x.text.as_str()) {
                    if let Some(t) = w.get(i + 1) {
                        note_write(t, false, cwd, v);
                    }
                }
            }
        }
        // gpg --dearmor -o /etc/apt/keyrings/x.gpg：写入信任密钥的常见形态。
        "gpg" | "gpg2" => {
            for (i, x) in w.iter().enumerate() {
                match x.text.as_str() {
                    "-o" | "--output" => {
                        if let Some(t) = w.get(i + 1) {
                            note_write(t, false, cwd, v);
                        }
                    }
                    t if t.starts_with("--output=") => {
                        note_write_path(&t["--output=".len()..], false, cwd, v)
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
}

/// cp/mv/install/ln 的参数：目标、来源，`-t` 指定目标目录，`-T` 禁止当目录。
struct CopyArgs {
    dest: Word,
    srcs: Vec<Word>,
    into_dir: bool,
    no_dir: bool,
    recursive: bool,
}

fn copy_args(head: &str, w: &[Word]) -> Option<CopyArgs> {
    const VALUE_OPTS: &[&str] = &[
        "-S", "--suffix", "-m", "--mode", "-o", "--owner", "-g", "--group",
    ];
    let mut target: Option<Word> = None;
    let mut pos: Vec<Word> = Vec::new();
    let (mut opts, mut no_dir, mut recursive) = (true, false, false);
    let mut i = 0;
    while i < w.len() {
        let x = &w[i];
        let t = x.text.as_str();
        if opts && t == "--" {
            opts = false;
        } else if opts && t.starts_with('-') && t != "-" {
            if t == "-t" || t == "--target-directory" {
                target = w.get(i + 1).cloned();
                i += 1;
            } else if let Some(d) = t.strip_prefix("--target-directory=") {
                target = Some(Word {
                    text: d.to_string(),
                    ..x.clone()
                });
            } else if t == "-T" || t == "--no-target-directory" {
                no_dir = true;
            } else if VALUE_OPTS.contains(&t) {
                i += 1;
            } else if t == "--recursive" || t == "--archive" {
                recursive = true;
            } else if !t.starts_with("--") {
                // 短选项簇：`t` 之后的部分（或下一个词）是目标目录，如 `-rt /dest`。
                let cluster = &t[1..];
                let (flags, dir) = match cluster.find('t') {
                    Some(p) => (&cluster[..p], Some(&cluster[p + 1..])),
                    None => (cluster, None),
                };
                if flags.contains(['r', 'R', 'a']) {
                    recursive = true;
                }
                if flags.contains('T') {
                    no_dir = true;
                }
                match dir {
                    Some("") => {
                        target = w.get(i + 1).cloned();
                        i += 1;
                    }
                    Some(d) => {
                        target = Some(Word {
                            text: d.to_string(),
                            ..x.clone()
                        })
                    }
                    None => {}
                }
            }
        } else {
            pos.push(x.clone());
        }
        i += 1;
    }
    let recursive = recursive && head == "cp";
    match target {
        Some(dest) => (!pos.is_empty()).then_some(CopyArgs {
            dest,
            srcs: pos,
            into_dir: true,
            no_dir: false,
            recursive,
        }),
        None if pos.len() >= 2 => {
            let dest = pos.pop()?;
            Some(CopyArgs {
                dest,
                srcs: pos,
                into_dir: false,
                no_dir,
                recursive,
            })
        }
        None => None,
    }
}

/// 只含路径与通配字符的来源可以原样放进复核脚本，由远端 shell 展开。
fn glob_safe(t: &str) -> bool {
    let body = t.strip_prefix("~/").unwrap_or(t);
    !body.is_empty()
        && body.chars().all(|c| {
            c.is_ascii_alphanumeric()
                || matches!(
                    c,
                    '/' | '.'
                        | '_'
                        | '-'
                        | '+'
                        | '*'
                        | '?'
                        | '['
                        | ']'
                        | ','
                        | '@'
                        | '%'
                        | ':'
                        | '='
                )
        })
}

/// `sed -i` 实际改写的文件：脚本经 -e/-f 给出时全部位置参数都是文件，否则第一个是脚本。
/// `-i` 之后同一短选项簇里的字符是备份后缀（`-i.bak`、`-ie` 都是）。
fn sed_files(w: &[Word]) -> Vec<&Word> {
    let mut files = Vec::new();
    let (mut script, mut opts) = (false, true);
    let mut i = 0;
    while i < w.len() {
        let t = w[i].text.as_str();
        if opts && t == "--" {
            opts = false;
        } else if opts && t.starts_with("--") {
            match t {
                "--expression" | "--file" => {
                    script = true;
                    i += 1;
                }
                "--line-length" => i += 1,
                _ if t.starts_with("--expression=") || t.starts_with("--file=") => script = true,
                _ => {}
            }
        } else if opts && t.starts_with('-') && t != "-" {
            for (j, c) in t[1..].char_indices() {
                match c {
                    'i' => break,
                    'e' | 'f' | 'l' => {
                        script |= c != 'l';
                        if j + 1 == t.len() - 1 {
                            i += 1;
                        }
                        break;
                    }
                    _ => {}
                }
            }
        } else {
            files.push(&w[i]);
        }
        i += 1;
    }
    if !script && !files.is_empty() {
        files.remove(0);
    }
    files
}

/// 下载内容经管道交给它们仍算纯下载（只读过滤）；其余程序可能执行或落地内容。
pub(super) const SAFE_PIPE: &[&str] = &[
    "jq",
    "yq",
    "grep",
    "egrep",
    "fgrep",
    "rg",
    "head",
    "tail",
    "wc",
    "sort",
    "uniq",
    "cut",
    "tr",
    "column",
    "less",
    "more",
    "cat",
    "sha256sum",
    "sha1sum",
    "sha512sum",
    "md5sum",
    "xmllint",
];

/// URL 路径的最后一段（curl -O / wget 默认文件名）；没有文件名时返回 None。
pub(super) fn url_basename(u: &str) -> Option<String> {
    let after = u.split_once("://").map_or(u, |(_, r)| r);
    let path = after.split(['?', '#']).next().unwrap_or("");
    let (_, path) = path.split_once('/')?;
    let name = path.rsplit('/').next().unwrap_or("");
    (!name.is_empty()).then(|| name.to_string())
}

/// 落在 PATH 目录里的产物下次可能被直接当命令执行，不允许自动下载到那里。
pub(super) fn in_exec_dir(p: &str) -> bool {
    const DIRS: &[&str] = &[
        "/usr/local/bin/",
        "/usr/local/sbin/",
        "/usr/bin/",
        "/usr/sbin/",
        "/bin/",
        "/sbin/",
        "/opt/bin/",
        "~/bin/",
        "~/.local/bin/",
    ];
    DIRS.iter().any(|d| p.starts_with(d)) || p.contains("/.local/bin/") || {
        let mut parts = p.trim_start_matches('/').split('/');
        // /home/<user>/bin/x、/root/bin/x
        matches!(
            (parts.next(), parts.next(), parts.next()),
            (Some("home"), Some(_), Some("bin")) | (Some("root"), Some("bin"), Some(_))
        )
    }
}

/// 重定向参数里藏着另一个站点（开放重定向可把请求转给攻击者）。
pub(super) fn query_points_elsewhere(u: &str) -> bool {
    let query = u
        .split_once('?')
        .map_or("", |(_, q)| q)
        .to_ascii_lowercase();
    query.contains("://") || query.contains("%3a%2f%2f") || query.contains("%2f%2f")
}
