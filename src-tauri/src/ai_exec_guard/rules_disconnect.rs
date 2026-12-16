//! 断连规则与主机/参数辅助（主机名识别、选项值提取、位置参数）。

use super::lexer::{Lexed, Word};
use super::rules::{segment_head, Args};
use super::*;

pub(super) fn disconnect(lx: &Lexed, idx: usize, head: &str, w: &[Word], v: &mut Verdict) {
    let a = Args(w);
    let pos = a.pos_text();
    let unit = |x: &str| {
        x.trim_end_matches(".service")
            .trim_end_matches(".socket")
            .to_string()
    };
    let ssh_unit = |x: &str| matches!(unit(x).as_str(), "ssh" | "sshd" | "openssh-server");
    let net_unit = |x: &str| {
        matches!(
            unit(x).as_str(),
            "network" | "networking" | "NetworkManager" | "systemd-networkd" | "wicked"
        )
    };
    let cut = match head {
        "systemctl" => {
            let verb = pos.first().copied().unwrap_or("");
            let units = pos.iter().skip(1);
            match verb {
                "stop" | "disable" | "mask" | "kill" => {
                    units.clone().any(|u| ssh_unit(u) || net_unit(u))
                }
                "restart" | "try-restart" | "reload-or-restart" => {
                    units.clone().any(|u| net_unit(u))
                }
                "isolate" => true,
                _ => false,
            }
        }
        "service" => {
            let (u, act) = (
                pos.first().copied().unwrap_or(""),
                pos.get(1).copied().unwrap_or(""),
            );
            (ssh_unit(u) && act == "stop") || (net_unit(u) && matches!(act, "stop" | "restart"))
        }
        "iptables" | "ip6tables" | "iptables-nft" | "iptables-legacy" => {
            a.has_any(&["-F", "--flush"])
                || ((a.has_any(&["-P", "--policy"]) || a.has_any(&["-j", "--jump"]))
                    && a.has_any(&["DROP", "REJECT"]))
        }
        "iptables-restore" | "ip6tables-restore" => true,
        "nft" => a.has_any(&["flush", "delete", "-f", "--file", "destroy"]),
        "firewall-cmd" => a.texts().any(|t| {
            t == "--panic-on" || t == "--set-default-zone=drop" || t == "--set-default-zone=block"
        }),
        "ufw" => {
            let verb = pos.first().copied().unwrap_or("");
            let names_ssh = pos
                .iter()
                .any(|t| matches!(*t, "22" | "22/tcp" | "ssh" | "OpenSSH" | "openssh"));
            match verb {
                "enable" => !prior_ufw_allows_ssh(lx, idx),
                "reset" => true,
                "default" => a.has_any(&["deny", "reject"]) && !a.has_any(&["outgoing", "routed"]),
                "deny" | "reject" | "delete" => names_ssh,
                _ => false,
            }
        }
        "ip" => {
            let p = &pos;
            let obj = p.first().copied().unwrap_or("");
            let act = p.get(1).copied().unwrap_or("");
            (matches!(obj, "link" | "l") && p.contains(&"down"))
                || (matches!(obj, "addr" | "address" | "a")
                    && matches!(act, "flush" | "del" | "delete"))
                || (matches!(obj, "route" | "r" | "ro")
                    && matches!(act, "del" | "delete" | "flush" | "replace"))
        }
        "ifdown" => true,
        "ifconfig" => pos.contains(&"down"),
        "nmcli" => a.has_any(&["down", "off", "disconnect", "delete"]),
        "netplan" => a.has("apply"),
        _ => false,
    };
    if cut {
        v.add(Tier::Danger, R_DISCONNECT);
    }
}

/// 同一命令行里先放行了 SSH（`ufw allow 22 && ufw enable`）。
fn prior_ufw_allows_ssh(lx: &Lexed, idx: usize) -> bool {
    lx.segments[..idx].iter().any(|s| {
        segment_head(s).as_deref() == Some("ufw")
            && s.words
                .iter()
                .any(|w| matches!(w.text.as_str(), "allow" | "limit"))
            && s.words.iter().any(|w| {
                matches!(
                    w.text.as_str(),
                    "22" | "22/tcp" | "ssh" | "OpenSSH" | "openssh" | "'OpenSSH'"
                )
            })
    })
}

pub(super) fn is_local_host(h: &str) -> bool {
    let h = h
        .trim_matches(|c| c == '[' || c == ']')
        .to_ascii_lowercase();
    h == "localhost"
        || h.ends_with(".localhost")
        || h.starts_with("127.")
        || h == "::1"
        || h == "0.0.0.0"
}

/// 从 URL 或 `host[:port][/path]` 形态的参数里取主机名。
pub(super) fn host_of(t: &str) -> Option<String> {
    let (rest, has_scheme) = match t.find("://") {
        Some(p) => (&t[p + 3..], true),
        None => {
            if t.starts_with(['/', '.', '@', '~']) {
                return None;
            }
            (t, false)
        }
    };
    let hostport = rest.split(['/', '?', '#']).next()?;
    let hostport = hostport.rsplit('@').next()?;
    let host = match hostport.strip_prefix('[') {
        Some(v6) => v6.split(']').next()?.to_string(),
        None => hostport.split(':').next()?.to_string(),
    };
    if host.is_empty() {
        return None;
    }
    (has_scheme || host == "localhost" || host.contains('.') || hostport.contains(':'))
        .then_some(host)
}

/// 外部主机名（小写）；本机地址与认不出主机的参数返回 None。
pub(super) fn external_host(t: &str) -> Option<String> {
    host_of(t)
        .filter(|h| !is_local_host(h))
        .map(|h| h.to_ascii_lowercase())
}

/// git 仓库地址的外部主机：只认带协议的 URL 与 scp 形式（`user@host:path`），
/// 避免把带点的分支、标签名（v1.2.3）误当成主机。
pub(super) fn git_remote_host(t: &str) -> Option<String> {
    if t.contains("://") {
        return external_host(t);
    }
    let (before, _) = t.split_once(':')?;
    if before.contains('/') {
        return None;
    }
    let host = before.rsplit('@').next()?;
    if host.contains('.') {
        external_host(host)
    } else {
        None
    }
}

/// 位置参数（跳过带值选项的值）。短选项簇里第一个带值字母若在末尾就吞下一个词
/// （curl 的 `-sSLo FILE`），否则其后即内联值；`--` 之后全部算位置参数。
pub(super) fn positional_with<'a>(
    w: &'a [Word],
    long_value: &[&str],
    short_value: &str,
) -> Vec<&'a Word> {
    let mut out = Vec::new();
    let mut opts = true;
    let mut i = 0;
    while let Some(x) = w.get(i) {
        let t = x.text.as_str();
        i += 1;
        if !opts || !t.starts_with('-') || t == "-" {
            out.push(x);
            continue;
        }
        if t == "--" {
            opts = false;
            continue;
        }
        if t.starts_with("--") {
            if long_value.contains(&t) {
                i += 1;
            }
            continue;
        }
        let chars = &t[1..];
        if let Some(p) = chars.find(|c| short_value.contains(c)) {
            if p + 1 == chars.len() {
                i += 1;
            }
        }
    }
    out
}

/// 短选项（含簇）或长选项的值：`-o F`、`-sSLo F`、`-oF`、`--output F`、`--output=F`。
pub(super) fn option_values(
    w: &[Word],
    short: char,
    short_value: &str,
    long: &[&str],
) -> Vec<Word> {
    let mut out = Vec::new();
    let mut i = 0;
    while let Some(x) = w.get(i) {
        let t = x.text.as_str();
        i += 1;
        if t == "--" {
            break;
        }
        if long.contains(&t) {
            out.extend(w.get(i).cloned());
            i += 1;
            continue;
        }
        if let Some(val) = long
            .iter()
            .find_map(|n| t.strip_prefix(n).and_then(|r| r.strip_prefix('=')))
        {
            out.push(Word {
                text: val.to_string(),
                ..x.clone()
            });
            continue;
        }
        if t.len() > 1 && t.starts_with('-') && !t.starts_with("--") {
            let chars = &t[1..];
            if let Some(p) = chars.find(|c| short_value.contains(c)) {
                let inline = &chars[p + 1..];
                let letter = chars[p..].chars().next();
                if letter == Some(short) {
                    if inline.is_empty() {
                        out.extend(w.get(i).cloned());
                    } else {
                        out.push(Word {
                            text: inline.to_string(),
                            ..x.clone()
                        });
                    }
                }
                if inline.is_empty() {
                    i += 1;
                }
            }
        }
    }
    out
}

/// 参数里的网络目标都在本机。没有可识别的目标时按外部处理（fail-closed）。
pub(super) fn all_targets_local(w: &[Word], value_opts: &[&str]) -> bool {
    let mut found = false;
    let mut i = 0;
    while let Some(x) = w.get(i) {
        let t = x.text.as_str();
        if value_opts.contains(&t) {
            i += 2;
            continue;
        }
        i += 1;
        if t.starts_with('-') {
            continue;
        }
        if x.dynamic {
            return false;
        }
        if let Some(h) = host_of(t) {
            found = true;
            if !is_local_host(&h) {
                return false;
            }
        }
    }
    found
}
