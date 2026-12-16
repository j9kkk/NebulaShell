//! 容器规则：删除数据，以及让容器取得宿主机 root 能力的参数。

use super::super::lexer::Word;
use super::super::*;
use super::Args;

pub(super) fn containers(head: &str, w: &[Word], v: &mut Verdict) {
    let a = Args(w);
    let pos = a.pos_text();
    let sub_compose = pos.first() == Some(&"compose");
    let compose = head.ends_with("compose") || sub_compose;
    let skip = usize::from(sub_compose);
    let sub = pos.get(skip).copied();
    let sub2 = pos.get(skip + 1).copied();
    let bad = match sub {
        Some("rm" | "rmi") => true,
        Some("system" | "volume" | "image" | "container" | "network" | "builder" | "buildx") => {
            matches!(sub2, Some("prune" | "rm" | "remove"))
        }
        Some("down") if compose => a.has_any(&["-v", "--volumes", "--rmi"]),
        _ => false,
    };
    if bad {
        v.add(Tier::Danger, R_CONTAINER);
    }
    if sub == Some("kill") {
        v.add(Tier::Danger, R_KILL);
    }
    if compose {
        return;
    }
    if sub == Some("push") {
        v.add(Tier::Egress, R_UPLOAD);
    }
    if matches!(sub, Some("run" | "create")) && container_escapes(w) {
        v.add(Tier::Danger, R_CONTAINER_ESCAPE);
    }
}

/// 让容器拿到宿主机 root 等价能力的参数：特权、共享宿主 PID/用户命名空间、
/// 危险能力、裸设备、关闭隔离，或把宿主根/系统目录/docker.sock 挂进容器。
fn container_escapes(w: &[Word]) -> bool {
    let texts: Vec<&str> = w.iter().map(|x| x.text.as_str()).collect();
    let value = |i: usize, name: &str| -> Option<&str> {
        let t = texts[i];
        if t == name {
            texts.get(i + 1).copied()
        } else {
            t.strip_prefix(name).and_then(|r| r.strip_prefix('='))
        }
    };
    for i in 0..texts.len() {
        let t = texts[i];
        if t == "--privileged" || t == "--privileged=true" {
            return true;
        }
        if ["--pid", "--userns"]
            .iter()
            .any(|n| value(i, n) == Some("host"))
        {
            return true;
        }
        if let Some(caps) = value(i, "--cap-add") {
            let dangerous = caps.split(',').any(|c| {
                let c = c.trim().to_ascii_uppercase();
                matches!(
                    c.trim_start_matches("CAP_"),
                    "SYS_ADMIN"
                        | "ALL"
                        | "SYS_PTRACE"
                        | "SYS_MODULE"
                        | "DAC_READ_SEARCH"
                        | "SYS_RAWIO"
                )
            });
            if dangerous {
                return true;
            }
        }
        if value(i, "--device").is_some() {
            return true;
        }
        if value(i, "--security-opt").is_some_and(|s| {
            s.contains("unconfined") || s.contains("label=disable") || s.contains("label:disable")
        }) {
            return true;
        }
        let volume = value(i, "--volume").or_else(|| value(i, "-v")).or_else(|| {
            (t.len() > 2 && t.starts_with("-v") && !t.starts_with("--")).then(|| &t[2..])
        });
        if let Some(spec) = volume {
            if host_root_source(spec.split(':').next().unwrap_or("")) {
                return true;
            }
        }
        if let Some(spec) = value(i, "--mount") {
            let src = spec.split(',').find_map(|kv| {
                kv.strip_prefix("source=")
                    .or_else(|| kv.strip_prefix("src="))
            });
            if src.is_some_and(host_root_source) {
                return true;
            }
        }
    }
    false
}

fn host_root_source(src: &str) -> bool {
    let trimmed = src.trim_end_matches('/');
    let s = if trimmed.is_empty() && src.starts_with('/') {
        "/"
    } else {
        trimmed
    };
    matches!(
        s,
        "/" | "/etc"
            | "/root"
            | "/boot"
            | "/home"
            | "/var"
            | "/usr"
            | "/proc"
            | "/sys"
            | "/dev"
            | "/var/lib/docker"
    ) || s.ends_with("docker.sock")
        || s.starts_with("/proc/")
        || s.starts_with("/sys/")
        || (s.starts_with("/dev/") && !matches!(s, "/dev/shm" | "/dev/null"))
        || path_policy(s) == PathPolicy::Deny
}
