//! 外联规则：下载/上传/包源/监听/网络服务与云端传输。

use super::lexer::{Lexed, Segment, Sep, Word};
use super::rules::{segment_head, Args};
use super::rules_disconnect::{
    all_targets_local, host_of, is_local_host, option_values, positional_with,
};
pub(super) use super::rules_write::{in_exec_dir, sensitive_write_location};
use super::rules_write::{query_points_elsewhere, url_basename, SAFE_PIPE};
use super::*;

const CURL_VALUE_OPTS: &[&str] = &[
    "-o",
    "-u",
    "-X",
    "-H",
    "-A",
    "-e",
    "-m",
    "-w",
    "-x",
    "-K",
    "-c",
    "-b",
    "-E",
    "-r",
    "-y",
    "-Y",
    "-z",
    "-C",
    "-U",
    "-D",
    "--output",
    "--output-dir",
    "--user",
    "--request",
    "--header",
    "--user-agent",
    "--referer",
    "--max-time",
    "--connect-timeout",
    "--write-out",
    "--proxy",
    "--preproxy",
    "--proxy-user",
    "--socks4",
    "--socks4a",
    "--socks5",
    "--socks5-hostname",
    "--config",
    "--cookie",
    "--cookie-jar",
    "--cert",
    "--key",
    "--cacert",
    "--capath",
    "--resolve",
    "--connect-to",
    "--retry",
    "--retry-delay",
    "--limit-rate",
    "--max-filesize",
    "--range",
    "--interface",
    "--dump-header",
    "--netrc-file",
    "--trace",
    "--trace-ascii",
    "--stderr",
];
/// curl 带值的短选项字母（用于识别 `-sSLo FILE` 这类选项簇）。
const CURL_SHORT_VALUE: &str = "ouXHAemwxKcbErYyzCUDdFTQt";
const WGET_VALUE_OPTS: &[&str] = &[
    "-O",
    "-o",
    "-a",
    "-P",
    "-U",
    "-t",
    "-T",
    "-w",
    "-e",
    "-i",
    "-B",
    "-l",
    "-Q",
    "-D",
    "--output-document",
    "--output-file",
    "--directory-prefix",
    "--user-agent",
    "--tries",
    "--timeout",
    "--wait",
    "--header",
    "--user",
    "--password",
    "--input-file",
    "--base",
    "--execute",
    "--level",
    "--domains",
    "--referer",
    "--load-cookies",
    "--save-cookies",
];
const WGET_SHORT_VALUE: &str = "OoaPUtTweiBlQD";
const NC_VALUE_OPTS: &[&str] = &["-w", "-p", "-s", "-i", "-q", "-x", "-X", "-I", "-O", "-T"];

/// 下载类命令不可会话授权的原因（确认卡上会说明）。
pub(super) const B_DYNAMIC: &str = "命令含动态片段，目标无法静态确定";
pub(super) const B_REDIRECT: &str = "重定向参数可能把请求转到其他站点";
pub(super) const B_CREDENTIAL: &str = "跟随重定向时会携带凭据";
pub(super) const B_PROXY: &str = "改写域名解析或经代理访问";
pub(super) const B_CONFIG: &str = "从配置文件读取参数";
pub(super) const B_NAME_UNKNOWN: &str = "下载产物路径无法确定";
pub(super) const B_BATCH: &str = "批量、递归或一次多请求下载";
pub(super) const B_EXEC_DIR: &str = "下载到可执行目录";
pub(super) const B_PIPE: &str = "下载内容经管道交给其他程序";

/// curl/wget 纯下载：登记产物路径与不可授权原因。主机已由调用方登记。
fn download_details(head: &str, w: &[Word], urls: &[&Word], ctx: &GuardCtx, v: &mut Verdict) {
    let a = Args(w);
    let cluster_has = |c: char, value_letters: &str| {
        a.texts().any(|t| {
            t.starts_with('-')
                && !t.starts_with("--")
                && !t.starts_with("-n")
                && t[1..]
                    .chars()
                    .take_while(|ch| !value_letters.contains(*ch) || *ch == c)
                    .any(|ch| ch == c)
        })
    };
    let mut outputs: Vec<Word> = Vec::new();
    // 两者都会跟随重定向（wget 默认跟随）：重定向本身由已授权站点担保，
    // 但查询参数里再带一个站点就可能是开放重定向，不能自动放行。
    let follows = head == "wget" || cluster_has('L', CURL_SHORT_VALUE) || a.has("--location");
    if follows && urls.iter().any(|u| query_points_elsewhere(&u.text)) {
        v.block_allow(B_REDIRECT);
    }
    if head == "curl" {
        if a.has("--location-trusted") {
            v.block_allow(B_CREDENTIAL);
        }
        if cluster_has('x', CURL_SHORT_VALUE)
            || a.texts().any(|t| {
                [
                    "--proxy",
                    "--preproxy",
                    "--socks4",
                    "--socks4a",
                    "--socks5",
                    "--socks5-hostname",
                    "--resolve",
                    "--connect-to",
                    "--doh-url",
                ]
                .iter()
                .any(|n| t == *n || t.starts_with(&format!("{n}=")))
            })
        {
            v.block_allow(B_PROXY);
        }
        if cluster_has('K', CURL_SHORT_VALUE) || a.has("--config") {
            v.block_allow(B_CONFIG);
        }
        if cluster_has('J', CURL_SHORT_VALUE) || a.has("--remote-header-name") {
            v.block_allow(B_NAME_UNKNOWN);
        }
        if a.has_any(&["--next", "-:", "--parallel", "-Z"]) {
            v.block_allow(B_BATCH);
        }
        outputs.extend(
            option_values(w, 'o', CURL_SHORT_VALUE, &["--output"])
                .into_iter()
                .filter(|o| o.text != "-"),
        );
        if cluster_has('O', CURL_SHORT_VALUE) || a.has_any(&["--remote-name", "--remote-name-all"])
        {
            for u in urls {
                match url_basename(&u.text) {
                    Some(n) => outputs.push(Word {
                        text: n,
                        ..(*u).clone()
                    }),
                    None => v.block_allow(B_NAME_UNKNOWN),
                }
            }
        }
        if let Some(dir) = option_values(w, '\0', "", &["--output-dir"]).first() {
            for o in &mut outputs {
                if !o.text.starts_with('/') {
                    o.text = format!("{}/{}", dir.text.trim_end_matches('/'), o.text);
                }
            }
        }
    } else {
        let batch_flags = [
            "-i",
            "--input-file",
            "-e",
            "--execute",
            "-r",
            "--recursive",
            "-m",
            "--mirror",
            "-p",
            "--page-requisites",
            "-H",
            "--span-hosts",
            "-B",
            "--base",
        ];
        if a.texts().any(|t| {
            batch_flags
                .iter()
                .any(|f| t == *f || t.starts_with(&format!("{f}=")))
        }) || ['r', 'm', 'p', 'i', 'e']
            .iter()
            .any(|c| cluster_has(*c, WGET_SHORT_VALUE))
        {
            v.block_allow(B_BATCH);
        }
        if a.has_any(&[
            "--content-disposition",
            "--trust-server-names",
            "-x",
            "--force-directories",
        ]) {
            v.block_allow(B_NAME_UNKNOWN);
        }
        let named = option_values(w, 'O', WGET_SHORT_VALUE, &["--output-document"]);
        if named.is_empty() {
            let prefix = option_values(w, 'P', WGET_SHORT_VALUE, &["--directory-prefix"]);
            for u in urls {
                let name = url_basename(&u.text).unwrap_or_else(|| "index.html".to_string());
                let text = match prefix.first() {
                    Some(d) => format!("{}/{name}", d.text.trim_end_matches('/')),
                    None => name,
                };
                outputs.push(Word {
                    text,
                    ..(*u).clone()
                });
            }
        } else {
            outputs.extend(named.into_iter().filter(|o| o.text != "-"));
        }
    }
    for o in outputs {
        if o.dynamic {
            v.block_allow(B_NAME_UNKNOWN);
            continue;
        }
        let p = resolve_path(ctx.cwd, &o.text);
        if in_exec_dir(&p) {
            v.block_allow(B_EXEC_DIR);
        }
        push_unique(&mut v.downloads, p);
    }
}

/// 下载命令的 stdout：重定向到文件即产物；经管道交给非只读程序则不可授权，
/// 只读过滤器后面的重定向产物同样记为下载。
pub(super) fn download_pipes(lx: &Lexed, idx: usize, head: &str, ctx: &GuardCtx, v: &mut Verdict) {
    if !matches!(head, "curl" | "wget") {
        return;
    }
    let record = |seg: &Segment, v: &mut Verdict| {
        for r in &seg.redirects {
            let target = &r.target;
            if matches!(r.op, ">" | ">>" | ">|" | "&>" | "&>>")
                && !target.dynamic
                && !target.text.starts_with("/dev/")
            {
                push_unique(&mut v.downloads, resolve_path(ctx.cwd, &target.text));
            }
        }
    };
    record(&lx.segments[idx], v);
    let mut j = idx + 1;
    while let Some(next) = lx.segments.get(j) {
        if next.sep_before != Sep::Pipe {
            break;
        }
        let consumer = segment_head(next).unwrap_or_default();
        if !SAFE_PIPE.contains(&consumer.as_str()) {
            v.block_allow(B_PIPE);
            break;
        }
        record(next, v);
        j += 1;
    }
}

/// 从非默认源安装软件包（安装过程会执行包里的代码），以及发布/上传软件包。
fn packages(head: &str, w: &[Word], v: &mut Verdict) {
    let vcs = |t: &str| {
        t.contains("://")
            || [
                "git+",
                "hg+",
                "svn+",
                "bzr+",
                "git@",
                "github:",
                "gitlab:",
                "bitbucket:",
                "gist:",
            ]
            .iter()
            .any(|p| t.starts_with(p))
    };
    // npm 的 user/repo 简写即 GitHub 仓库；@scope/pkg 与本地路径不算。
    let gh_shorthand = |t: &str| {
        !t.starts_with(['@', '.', '/', '~'])
            && !t.contains('@')
            && t.split('#').next().unwrap_or("").matches('/').count() == 1
    };
    let pip = |w: &[Word]| {
        let a = Args(w);
        let pos = a.pos_text();
        if !matches!(pos.first(), Some(&("install" | "download" | "wheel"))) {
            return false;
        }
        a.texts().any(|t| {
            [
                "-i",
                "--index-url",
                "--extra-index-url",
                "-f",
                "--find-links",
                "--trusted-host",
            ]
            .iter()
            .any(|f| t == *f || t.starts_with(&format!("{f}=")))
        }) || pos.iter().skip(1).any(|t| vcs(t))
    };
    let a = Args(w);
    let pos = a.pos_text();
    let sub = pos.first().copied().unwrap_or("");
    let from_source = match head {
        h if h == "pip" || h == "pip2" || h.starts_with("pip3") => pip(w),
        h if h.starts_with("python") => match (w.first(), w.get(1)) {
            (Some(m), Some(p)) if m.text == "-m" && p.text == "pip" => pip(&w[2..]),
            _ => false,
        },
        "npm" | "yarn" | "pnpm" | "bun" => {
            matches!(sub, "install" | "i" | "add")
                && pos.iter().skip(1).any(|t| vcs(t) || gh_shorthand(t))
        }
        "npx" | "pnpx" | "bunx" => pos.first().is_some_and(|t| vcs(t) || gh_shorthand(t)),
        "gem" => {
            sub == "install"
                && (a.has_any(&["--source", "-s"]) || pos.iter().skip(1).any(|t| vcs(t)))
        }
        "cargo" => {
            sub == "install"
                && a.texts()
                    .any(|t| t == "--git" || t.starts_with("--git=") || t.starts_with("--index"))
        }
        _ => false,
    };
    if from_source {
        v.add(Tier::Egress, R_PKG_SOURCE);
    }
    let publish = match head {
        "npm" | "yarn" | "pnpm" | "bun" => sub == "publish",
        "twine" => sub == "upload",
        "gem" => sub == "push",
        "cargo" | "poetry" => sub == "publish",
        _ => false,
    };
    if publish {
        v.add(Tier::Egress, R_UPLOAD);
    }
}

/// 对象存储/云平台 CLI 里会把本地数据送出去的子命令。
const CLOUD_TRANSFER: &[&str] = &[
    "cp", "put", "upload", "sync", "mv", "copy", "copyto", "move", "moveto", "rsync", "push",
    "mirror", "scp",
];

pub(super) fn network(head: &str, w: &[Word], ctx: &GuardCtx, v: &mut Verdict) {
    let a = Args(w);
    packages(head, w, v);
    match head {
        "curl" | "wget" => {
            let upload = if head == "curl" {
                a.texts().any(|t| {
                    matches!(
                        t,
                        "-d" | "-F" | "-T" | "--json" | "--form" | "--upload-file"
                    ) || t.starts_with("--data")
                        || t.starts_with("--form")
                        || (t.len() > 2 && ["-d", "-F", "-T"].iter().any(|p| t.starts_with(p)))
                })
            } else {
                a.texts().any(|t| {
                    t.starts_with("--post-")
                        || t.starts_with("--body-")
                        || t.starts_with("--method")
                })
            };
            if upload {
                v.add(Tier::Egress, R_UPLOAD);
                return;
            }
            if head == "curl" && a.has("--unix-socket") {
                return;
            }
            let (long, short) = if head == "curl" {
                (CURL_VALUE_OPTS, CURL_SHORT_VALUE)
            } else {
                (WGET_VALUE_OPTS, WGET_SHORT_VALUE)
            };
            let pos = positional_with(w, long, short);
            let mut urls = Vec::new();
            let mut hosts = Vec::new();
            let mut found = false;
            let mut dynamic = false;
            for x in &pos {
                if x.dynamic {
                    dynamic = true;
                } else if let Some(h) = host_of(&x.text) {
                    found = true;
                    if !is_local_host(&h) {
                        hosts.push(h.to_ascii_lowercase());
                        urls.push(*x);
                    }
                }
            }
            // 目标全在本机才不算外联；认不出目标同样按外部处理（fail-closed）。
            if found && !dynamic && hosts.is_empty() {
                return;
            }
            v.add(Tier::Egress, R_DOWNLOAD);
            for h in hosts {
                push_unique(&mut v.net_hosts, h);
            }
            if dynamic || w.iter().any(|x| x.dynamic) {
                v.block_allow(B_DYNAMIC);
            }
            download_details(head, w, &urls, ctx, v);
        }
        "aria2c" | "axel" | "fetch" | "http" | "https" | "xh" | "lynx" | "links" | "w3m" => {
            if !all_targets_local(w, &[]) {
                v.add(Tier::Egress, R_NETWORK);
            }
        }
        "nc" | "ncat" | "netcat" | "telnet" => {
            if a.texts()
                .any(|t| matches!(t, "-e" | "-c" | "--exec" | "--sh-exec" | "--lua-exec"))
            {
                v.add(Tier::Danger, R_OBFUSCATED);
            } else if a.short('l') || !all_targets_local(w, NC_VALUE_OPTS) {
                v.add(Tier::Egress, R_NETWORK);
            }
        }
        "socat" => {
            let lower: Vec<String> = a.texts().map(|t| t.to_ascii_lowercase()).collect();
            if lower
                .iter()
                .any(|t| t.starts_with("exec:") || t.starts_with("system:"))
            {
                v.add(Tier::Danger, R_OBFUSCATED);
            } else {
                v.add(Tier::Egress, R_NETWORK);
            }
        }
        "ssh" | "scp" | "sftp" | "ftp" | "lftp" | "tftp" | "sshpass" | "ssh-copy-id" | "mosh" => {
            v.add(Tier::Egress, R_REMOTE)
        }
        "rsync" => {
            let remote = a.pos_text().iter().any(|t| {
                t.starts_with("rsync://")
                    || t.split_once(':')
                        .is_some_and(|(h, _)| !h.is_empty() && !h.contains('/'))
            });
            if remote {
                v.add(Tier::Egress, R_REMOTE);
            }
        }
        // 对象存储与云平台 CLI：传输类子命令按上传处理，其余是在操作云上资源。
        "aws" | "gsutil" | "coscli" | "coscmd" | "ossutil" | "ossutil64" | "obsutil" | "s3cmd"
        | "mc" | "rclone" | "azcopy" | "tccli" | "aliyun" | "az" | "gcloud" | "qshell" | "bypy"
        | "doctl" | "hcloud" => {
            let pos = a.pos_text();
            let transfer = pos.iter().take(3).any(|t| CLOUD_TRANSFER.contains(t))
                || matches!(
                    (pos.first(), pos.get(1)),
                    (Some(&"s3api"), Some(&("put-object" | "upload-part")))
                );
            v.add(Tier::Egress, if transfer { R_UPLOAD } else { R_REMOTE });
        }
        "sendmail" | "mail" | "mailx" | "mutt" | "msmtp" | "ssmtp" | "swaks" | "s-nail" => {
            v.add(Tier::Egress, R_UPLOAD)
        }
        "openssl" if a.has("s_client") => v.add(Tier::Egress, R_NETWORK),
        // DNS/ICMP 本身只读，但参数里带运行期内容可以把数据外带出去。
        "dig" | "nslookup" | "host" | "ping" | "ping6" | "traceroute" | "tracepath" | "mtr"
        | "whois" | "drill" => {
            if w.iter().any(|x| x.dynamic) {
                v.add(Tier::Egress, R_NETWORK);
            }
        }
        _ => {}
    }
}
