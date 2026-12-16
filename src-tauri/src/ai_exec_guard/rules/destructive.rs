//! 破坏不可逆类规则：删除/磁盘/电源/账户/权限/杀进程/卸载/软件源/数据库。

use super::super::lexer::{Lexed, Sep, Word};
use super::super::rules_write;
use super::super::*;
use super::{classify_words, Args};

pub(super) fn destructive(
    head_path: &str,
    head: &str,
    w: &[Word],
    ctx: &GuardCtx,
    v: &mut Verdict,
) {
    let a = Args(w);
    let danger = |v: &mut Verdict, r: &str| v.add(Tier::Danger, r);
    match head {
        "rm" | "rmdir" | "unlink" | "shred" | "srm" | "wipe" => {
            let recursive = head == "rm" && (a.short('r') || a.short('R') || a.has("--recursive"));
            let pos = a.positional();
            for t in &pos {
                push_unique(&mut v.delete_targets, t.text.clone());
            }
            let wipe = matches!(head, "shred" | "srm" | "wipe");
            let static_targets = !pos.is_empty()
                && pos
                    .iter()
                    .all(|x| !x.dynamic && !x.glob && !x.proc_subst && !x.text.is_empty());
            if recursive {
                danger(v, R_RECURSIVE_DELETE);
            } else if !wipe && static_targets {
                let targets = pos.iter().map(|x| grant::GrantTarget::File {
                    class: grant::G_DELETE,
                    path: resolve_path(ctx.cwd, &x.text),
                });
                v.add_targets(Tier::Danger, R_DELETE, targets);
            } else {
                if wipe {
                    v.block_allow(grant::B_WIPE);
                }
                danger(v, R_DELETE);
            }
        }
        "mkswap" | "wipefs" | "fdisk" | "sfdisk" | "cfdisk" | "gdisk" | "sgdisk" | "parted"
        | "blkdiscard" | "mke2fs" | "mkdosfs" => danger(v, R_DISK),
        h if h == "mkfs" || h.starts_with("mkfs.") => danger(v, R_DISK),
        "dd" => {
            for t in a.texts() {
                if let Some(of) = t.strip_prefix("of=") {
                    rules_write::note_write_path(of, false, ctx.cwd, v);
                }
            }
        }
        "diskutil" => {
            if a.pos_text().first().is_some_and(|s| {
                s.starts_with("erase")
                    || s.starts_with("zero")
                    || s.starts_with("secureErase")
                    || matches!(*s, "partitionDisk" | "reformat")
            }) {
                danger(v, R_DISK);
            }
        }
        "shutdown" | "reboot" | "halt" | "poweroff" => danger(v, R_POWER),
        "init" | "telinit" if matches!(a.pos_text().first(), Some(&"0" | &"6")) => {
            danger(v, R_POWER)
        }
        "systemctl" => {
            const POWER: &[&str] = &[
                "poweroff",
                "reboot",
                "halt",
                "kexec",
                "suspend",
                "hibernate",
                "hybrid-sleep",
                "rescue",
                "emergency",
                "soft-reboot",
            ];
            if a.pos_text().first().is_some_and(|s| POWER.contains(s)) {
                danger(v, R_POWER);
            }
        }
        "userdel" | "groupdel" | "deluser" | "delgroup" | "chpasswd" | "chgpasswd" => {
            danger(v, R_ACCOUNT)
        }
        "passwd" if !a.has_any(&["-S", "--status"]) => danger(v, R_ACCOUNT),
        "usermod"
            if a.short('L')
                || a.short('p')
                || a.short('e')
                || a.has_any(&["--lock", "--password", "--expiredate"]) =>
        {
            danger(v, R_ACCOUNT)
        }
        "chmod" | "chown" | "chgrp" => {
            if a.short('R') || a.has("--recursive") {
                danger(v, R_PERM_RECURSIVE);
            } else if head == "chmod" && a.has_any(&["000", "0000", "a-rwx", "ugo-rwx", "a="]) {
                danger(v, R_PERM);
            }
        }
        "chattr" if a.texts().any(|t| t.starts_with('+') && t.contains('i')) => danger(v, R_PERM),
        "kill" if !(w.is_empty() || a.has_any(&["-0", "-l", "-L", "--list"])) => kill(head, w, v),
        "killall" | "pkill" | "killall5" | "skill" | "slay" => kill(head, w, v),
        "apt" | "apt-get" | "aptitude"
            if a.has_any(&["remove", "purge", "autoremove", "autopurge"]) =>
        {
            uninstall(head_path, head, w, v)
        }
        "yum" | "dnf" | "microdnf" | "tdnf" if a.has_any(&["remove", "erase", "autoremove"]) => {
            uninstall(head_path, head, w, v)
        }
        "zypper" if a.has_any(&["remove", "rm"]) => uninstall(head_path, head, w, v),
        "pacman" if a.texts().any(|t| t.starts_with("-R") || t == "--remove") => {
            uninstall(head_path, head, w, v)
        }
        "apk" if a.has("del") => uninstall(head_path, head, w, v),
        "snap" | "flatpak" if a.has_any(&["remove", "uninstall"]) => {
            uninstall(head_path, head, w, v)
        }
        "dpkg" if a.has_any(&["-r", "-P", "--remove", "--purge"]) => {
            uninstall(head_path, head, w, v)
        }
        "rpm" if a.has_any(&["-e", "--erase"]) => uninstall(head_path, head, w, v),
        h if (h == "pip" || h == "pip2" || h.starts_with("pip3")) && a.has("uninstall") => {
            uninstall(head_path, head, w, v)
        }
        "crontab" => {
            // -r 删除整表；给文件或 `-` 则整表替换。-u 的值是用户名，不是文件。
            let mut i = 0;
            while i < w.len() {
                let t = w[i].text.as_str();
                if t == "-u" {
                    i += 1;
                } else if t == "-r" || t == "-" || !t.starts_with('-') {
                    danger(v, R_CRON);
                }
                i += 1;
            }
        }
        "truncate" => danger(v, R_TRUNCATE),
        "kubectl" | "oc" if a.has_any(&["delete", "drain"]) => danger(v, R_CLUSTER),
        "helm" if a.has_any(&["uninstall", "delete"]) => danger(v, R_CLUSTER),
        "at" | "batch" if !a.has_any(&["-l", "-c", "-r", "-d"]) => danger(v, R_DEFERRED),
        "mv" if a.pos_text().last() == Some(&"/dev/null") => danger(v, R_DELETE),
        "rsync"
            if a.texts()
                .any(|t| t.starts_with("--delete") || t == "--remove-source-files") =>
        {
            danger(v, R_DELETE)
        }
        _ => {}
    }
    if adds_privileged_group(head, w) {
        danger(v, R_PRIV_GROUP);
    }
    if trusts_source(head, w) {
        danger(v, R_TRUST_SOURCE);
    }
    // systemctl link 把任意路径的单元文件注册进 systemd：持久化入口。
    if head == "systemctl" && a.pos_text().first() == Some(&"link") {
        danger(v, R_SENSITIVE_WRITE);
    }
}

/// 结束进程：只有「信号选项 + 明确 PID / 名字」的写法登记授权目标；
/// 按名字结束 sshd 等同切断 SSH。
fn kill(head: &str, w: &[Word], v: &mut Verdict) {
    let sels = kill_targets(head, w);
    if let Some(sels) = &sels {
        let hits_sshd = sels.iter().any(|s| match s {
            grant::KillSel::Name { pattern, exact } => ["sshd", "sshd-session"].iter().any(|n| {
                if *exact {
                    *n == pattern.as_str()
                } else {
                    n.contains(pattern.as_str())
                }
            }),
            grant::KillSel::Pids(_) => false,
        });
        if hits_sshd {
            v.add(Tier::Danger, R_DISCONNECT);
        }
    }
    match sels {
        Some(sels) => v.add_targets(
            Tier::Danger,
            R_KILL,
            sels.into_iter().map(grant::GrantTarget::Kill),
        ),
        None => {
            v.block_allow(grant::B_KILL_MODE);
            v.add(Tier::Danger, R_KILL);
        }
    }
}

/// `-9`、`-KILL`、`-SIGTERM`。信号名至少两个字母：`-U`、`-G` 这类单字母是选择器。
fn is_signal_spec(s: &str) -> bool {
    (!s.is_empty() && s.chars().all(|c| c.is_ascii_digit()))
        || (s.len() >= 2
            && s.starts_with(|c: char| c.is_ascii_uppercase())
            && s.chars()
                .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit()))
}

/// 名字只认普通进程名字符：正则元字符让命中范围难以预期。
fn plain_proc_name(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '+'))
}

fn kill_targets(head: &str, w: &[Word]) -> Option<Vec<grant::KillSel>> {
    if !matches!(head, "kill" | "pkill" | "killall") {
        return None;
    }
    if w.iter().any(|x| x.dynamic || x.glob || x.proc_subst) {
        return None;
    }
    let mut exact = head == "killall";
    let mut sig = false;
    let mut opts = true;
    let mut targets: Vec<&str> = Vec::new();
    let mut i = 0;
    while i < w.len() {
        let t = w[i].text.as_str();
        if opts && t == "--" {
            opts = false;
        } else if opts && t.starts_with('-') && t != "-" {
            match (head, t) {
                (_, "-s" | "--signal") | ("kill", "-n") => {
                    sig = true;
                    i += 1;
                }
                (_, t) if t.starts_with("--signal=") => sig = true,
                ("pkill", "-x" | "--exact") => exact = true,
                ("pkill", "-e" | "--echo") => {}
                (
                    "killall",
                    "-e" | "--exact" | "-q" | "--quiet" | "-w" | "--wait" | "-v" | "--verbose",
                ) => {}
                (_, t) if !sig && is_signal_spec(&t[1..]) => sig = true,
                _ => return None,
            }
        } else {
            targets.push(t);
        }
        i += 1;
    }
    if targets.is_empty() {
        return None;
    }
    match head {
        "kill" => targets
            .iter()
            .map(|t| t.parse::<u32>().ok().filter(|&p| p > 0))
            .collect::<Option<Vec<_>>>()
            .map(|p| vec![grant::KillSel::Pids(p)]),
        "pkill" if targets.len() == 1 && plain_proc_name(targets[0]) => {
            Some(vec![grant::KillSel::Name {
                pattern: targets[0].to_string(),
                exact,
            }])
        }
        "killall" if targets.iter().all(|t| plain_proc_name(t)) => Some(
            targets
                .iter()
                .map(|t| grant::KillSel::Name {
                    pattern: t.to_string(),
                    exact: true,
                })
                .collect(),
        ),
        _ => None,
    }
}

/// 卸载软件包：只有「系统包管理器 + 普通卸载 + 明确包名」登记授权目标。
fn uninstall(head_path: &str, head: &str, w: &[Word], v: &mut Verdict) {
    match pkg_target(head_path, head, w) {
        Ok((mgr, pkgs)) => v.add_targets(
            Tier::Danger,
            R_UNINSTALL,
            [grant::GrantTarget::Pkg { mgr, pkgs }],
        ),
        Err(why) => {
            v.block_allow(why);
            v.add(Tier::Danger, R_UNINSTALL);
        }
    }
}

fn pkg_name_ok(s: &str) -> bool {
    s.len() <= 128
        && s.chars().next().is_some_and(|c| c.is_ascii_alphanumeric())
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '+' | '-'))
}

fn pkg_target(
    head_path: &str,
    head: &str,
    w: &[Word],
) -> Result<(grant::PkgMgr, Vec<String>), &'static str> {
    use grant::PkgMgr::*;
    // 复核只模拟系统 PATH 里的包管理器，绝不运行命令里点名路径的程序。
    if head_path.contains('/') {
        return Err(grant::B_PKG_MGR);
    }
    if w.iter().any(|x| x.dynamic || x.glob || x.proc_subst) {
        return Err(grant::B_PKG_MODE);
    }
    let pip = head == "pip" || head.starts_with("pip3");
    // (包管理器, 子命令, 卸载操作选项, 允许的附加选项)
    let (mgr, subs, ops, extra): (grant::PkgMgr, &[&str], &[&str], &[&str]) = match head {
        "apt" | "apt-get" => (
            Apt,
            &["remove"],
            &[],
            &[
                "-y",
                "--yes",
                "--assume-yes",
                "-q",
                "-qq",
                "--quiet",
                "-yq",
                "-qy",
            ],
        ),
        "dnf" => (
            Dnf,
            &["remove", "erase"],
            &[],
            &["-y", "--assumeyes", "-q", "--quiet"],
        ),
        "yum" => (
            Yum,
            &["remove", "erase"],
            &[],
            &["-y", "--assumeyes", "-q", "--quiet"],
        ),
        "snap" => (Snap, &["remove"], &[], &[]),
        "flatpak" => (
            Flatpak,
            &["uninstall"],
            &[],
            &["-y", "--assumeyes", "--noninteractive"],
        ),
        _ if pip => (Pip, &["uninstall"], &[], &["-y", "--yes", "-q", "--quiet"]),
        "pacman" => (Pacman, &[], &["-R", "--remove"], &["--noconfirm"]),
        "dpkg" => (Dpkg, &[], &["-r", "--remove"], &[]),
        "rpm" => (Rpm, &[], &["-e", "--erase"], &[]),
        _ => return Err(grant::B_PKG_MGR),
    };
    let mut op_seen = ops.is_empty();
    let mut sub_seen = subs.is_empty();
    let mut pkgs = Vec::new();
    for x in w {
        let t = x.text.as_str();
        if ops.contains(&t) && !op_seen {
            op_seen = true;
        } else if t.starts_with('-') {
            if !extra.contains(&t) {
                return Err(grant::B_PKG_MODE);
            }
        } else if !sub_seen {
            if !subs.contains(&t) {
                return Err(grant::B_PKG_MODE);
            }
            sub_seen = true;
        } else if pkg_name_ok(t) {
            push_unique(&mut pkgs, t.to_string());
        } else {
            return Err(grant::B_PKG_MODE);
        }
    }
    if !op_seen || !sub_seen || pkgs.is_empty() {
        return Err(grant::B_PKG_MODE);
    }
    Ok((mgr, pkgs))
}

/// 加入后等同 root 的用户组（sudo/wheel 提权，docker/lxd 可挂宿主根，disk/shadow 直读）。
const PRIV_GROUPS: &[&str] = &[
    "sudo", "wheel", "admin", "root", "docker", "lxd", "disk", "shadow", "libvirt",
];

fn adds_privileged_group(head: &str, w: &[Word]) -> bool {
    let a = Args(w);
    // (组列表文本, 是否动态)
    let mut groups: Vec<(String, bool)> = Vec::new();
    let word = |x: &Word| (x.text.clone(), x.dynamic);
    match head {
        "usermod" | "useradd" => {
            let mut i = 0;
            while let Some(x) = w.get(i) {
                let t = x.text.as_str();
                if t == "-G" || t == "--groups" {
                    groups.extend(w.get(i + 1).map(word));
                    i += 2;
                    continue;
                }
                if let Some(list) = t.strip_prefix("--groups=") {
                    groups.push((list.to_string(), x.dynamic));
                } else if t.starts_with('-') && !t.starts_with("--") {
                    // 短选项簇里的 G：在末尾取下一个词（-aG docker），否则其后即内联值（-aGdocker）。
                    if let Some(p) = t.find('G') {
                        let inline = &t[p + 1..];
                        if inline.is_empty() {
                            groups.extend(w.get(i + 1).map(word));
                            i += 1;
                        } else {
                            groups.push((inline.to_string(), x.dynamic));
                        }
                    }
                }
                i += 1;
            }
        }
        "gpasswd" if a.short('a') || a.has("--add") => {
            groups.extend(a.positional().last().map(|x| word(x)));
        }
        "adduser" | "addgroup" => {
            let pos = a.positional();
            if pos.len() >= 2 {
                groups.push(word(pos[1]));
            }
        }
        _ => return false,
    }
    groups.iter().any(|(list, dynamic)| {
        *dynamic
            || list
                .split(',')
                .any(|name| PRIV_GROUPS.contains(&name.trim()))
    })
}

/// 添加软件源或信任密钥：之后安装的任何包都来自新来源，属于供应链信任决策。
fn trusts_source(head: &str, w: &[Word]) -> bool {
    let a = Args(w);
    match head {
        "add-apt-repository" | "apt-add-repository" => !a.has_any(&["-r", "--remove"]),
        "apt-key" => a.has_any(&["add", "adv"]),
        "rpm" | "rpmkeys" => a.has("--import"),
        "yum-config-manager" => a.texts().any(|t| t.starts_with("--add-repo")),
        "dnf" | "yum" => {
            a.has("addrepo")
                || (a.has("config-manager") && a.texts().any(|t| t.starts_with("--add-repo")))
        }
        "zypper" => a.has_any(&["addrepo", "ar"]),
        _ => false,
    }
}

pub(super) fn find(
    lx: &Lexed,
    idx: usize,
    args: &[Word],
    ctx: &GuardCtx,
    depth: usize,
    v: &mut Verdict,
) {
    // 表达式之前的非选项词是搜索起点。
    let paths: Vec<String> = args
        .iter()
        .map(|w| w.text.as_str())
        .skip_while(|t| matches!(*t, "-H" | "-L" | "-P"))
        .take_while(|t| !t.starts_with('-') && !matches!(*t, "(" | "!"))
        .map(str::to_string)
        .collect();
    let mut i = 0;
    while i < args.len() {
        match args[i].text.as_str() {
            "-delete" => {
                v.add(Tier::Danger, R_RECURSIVE_DELETE);
                for p in &paths {
                    push_unique(&mut v.delete_targets, p.clone());
                }
            }
            "-exec" | "-execdir" | "-ok" | "-okdir" => {
                let start = i + 1;
                let mut end = start;
                while end < args.len() && !matches!(args[end].text.as_str(), ";" | "+") {
                    end += 1;
                }
                classify_words(lx, idx, &args[start..end], ctx, depth + 1, v);
                i = end;
            }
            "-fprint" | "-fprint0" | "-fprintf" | "-fls" => {
                if let Some(t) = args.get(i + 1) {
                    rules_write::note_write(t, false, ctx.cwd, v);
                }
            }
            _ => {}
        }
        i += 1;
    }
}

pub(super) fn database(lx: &Lexed, idx: usize, w: &[Word], v: &mut Verdict) {
    let seg = &lx.segments[idx];
    let mut texts: Vec<&str> = w.iter().map(|x| x.text.as_str()).collect();
    for r in &seg.redirects {
        if let Some(body) = &r.heredoc {
            texts.push(body);
        }
        if r.op == "<<<" {
            texts.push(&r.target.text);
        }
    }
    // `echo 'DROP ...' | mysql`：SQL 来自管道上游。
    if seg.sep_before == Sep::Pipe && idx > 0 {
        texts.extend(lx.segments[idx - 1].words.iter().map(|x| x.text.as_str()));
    }
    if texts.iter().any(|t| sql_destructive(t)) {
        v.add(Tier::Danger, R_DB);
    }
}

fn sql_destructive(s: &str) -> bool {
    let l = s.to_ascii_lowercase();
    const PATTERNS: &[&str] = &[
        "drop ",
        "drop\t",
        "drop\n",
        "truncate ",
        "delete from",
        "dropdatabase",
        ".drop(",
        "deletemany",
        ".remove(",
        "flushall",
        "flushdb",
    ];
    PATTERNS.iter().any(|p| l.contains(p))
}
