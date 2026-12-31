// 监听端口各平台原始输出解析子模块（ss / netstat / /proc/net / lsof / BSD netstat / Windows）
use std::net::{Ipv4Addr, Ipv6Addr};

#[derive(Debug, Clone)]
pub(super) struct RawPortRow {
    pub(super) proto: String, // tcp | tcp6 | udp | udp6
    pub(super) addr: String,  // 0.0.0.0 | :: | 127.0.0.1 | ::1 | fe80::1%eth0 | concrete ip
    pub(super) port: u16,
    pub(super) pid: Option<u32>,
    pub(super) process: Option<String>,
}

fn is_ipv6_addr(addr: &str) -> bool {
    addr.contains(':')
}

fn normalize_addr_and_proto(base_proto: &str, raw_addr: &str, hint_v6: bool) -> (String, String) {
    let mut a = raw_addr.trim();
    if a.starts_with('[') && a.ends_with(']') && a.len() >= 2 {
        a = &a[1..a.len() - 1];
    }
    let is_v6 = hint_v6 || is_ipv6_addr(a);
    // P2 #11: IPv6 保留 %iface 作用域（如 fe80::1%eth0）确保链路本地端点身份与复制可用；
    // IPv4 剥离 ss 附加的接口后缀（如 127.0.0.53%lo -> 127.0.0.53）。
    if !is_v6 {
        if let Some((host, _iface)) = a.split_once('%') {
            a = host;
        }
    }
    let norm = match a {
        "*" | "" => {
            if is_v6 {
                "::".to_string()
            } else {
                "0.0.0.0".to_string()
            }
        }
        ":::" => "::".to_string(),
        other => other.to_string(),
    };
    let proto = match (base_proto, is_v6) {
        ("tcp", true) => "tcp6",
        ("tcp", false) => "tcp",
        ("udp", true) => "udp6",
        _ => "udp",
    };
    (proto.to_string(), norm)
}

fn split_addr_port(token: &str) -> Option<(&str, u16)> {
    let (addr, port_str) = token.rsplit_once(':')?;
    let port = port_str.parse::<u16>().ok()?;
    if port == 0 {
        return None;
    }
    Some((addr, port))
}

fn parse_ss_users(rest: &str) -> Vec<(Option<u32>, Option<String>)> {
    let mut out = Vec::new();
    let Some(start) = rest.find("users:(") else {
        return out;
    };
    let slice = &rest[start..];
    let mut pos = 0;
    while let Some(q1) = slice[pos..].find("(\"") {
        let name_start = pos + q1 + 2;
        let Some(q2_rel) = slice[name_start..].find('"') else {
            break;
        };
        let name = slice[name_start..name_start + q2_rel].trim().to_string();
        let after = &slice[name_start + q2_rel + 1..];
        let pid = after.find("pid=").and_then(|pi| {
            let digits: String = after[pi + 4..]
                .chars()
                .take_while(|c| c.is_ascii_digit())
                .collect();
            digits.parse::<u32>().ok()
        });
        out.push((pid, if name.is_empty() { None } else { Some(name) }));
        pos = name_start + q2_rel + 1;
    }
    out
}

pub(super) fn parse_ss(body: &str) -> Vec<RawPortRow> {
    let mut rows = Vec::new();
    for line in body.lines() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 5 {
            continue;
        }
        let netid = cols[0].to_ascii_lowercase();
        let base_proto = if netid.starts_with("tcp") {
            "tcp"
        } else if netid.starts_with("udp") {
            "udp"
        } else {
            continue;
        };
        let state = cols[1];
        if base_proto == "tcp" && state != "LISTEN" {
            continue;
        }
        if base_proto == "udp" && state != "UNCONN" && state != "LISTEN" {
            continue;
        }
        let Some((raw_addr, port)) = split_addr_port(cols[4]) else {
            continue;
        };
        let hint_v6 = netid.ends_with('6') || is_ipv6_addr(raw_addr);
        let (proto, addr) = normalize_addr_and_proto(base_proto, raw_addr, hint_v6);
        let users = if cols.len() > 6 {
            parse_ss_users(&cols[6..].join(" "))
        } else {
            Vec::new()
        };
        if users.is_empty() {
            rows.push(RawPortRow {
                proto,
                addr,
                port,
                pid: None,
                process: None,
            });
        } else {
            for (pid, process) in users {
                rows.push(RawPortRow {
                    proto: proto.clone(),
                    addr: addr.clone(),
                    port,
                    pid,
                    process,
                });
            }
        }
    }
    rows
}

fn parse_pid_prog(token: &str) -> (Option<u32>, Option<String>) {
    let t = token.trim();
    if t.is_empty() || t == "-" {
        return (None, None);
    }
    if let Some((pid_s, prog)) = t.split_once('/') {
        let pid = pid_s.trim().parse::<u32>().ok();
        let clean = prog.trim().trim_end_matches(':').trim();
        let name = clean.split_whitespace().next().unwrap_or(clean);
        return (
            pid,
            if name.is_empty() {
                None
            } else {
                Some(name.to_string())
            },
        );
    }
    (None, None)
}

fn is_socket_state_word(tok: &str) -> bool {
    matches!(
        tok,
        "LISTEN"
            | "ESTABLISHED"
            | "UNCONN"
            | "CLOSE_WAIT"
            | "TIME_WAIT"
            | "SYN_SENT"
            | "SYN_RECV"
            | "FIN_WAIT1"
            | "FIN_WAIT2"
            | "CLOSING"
            | "LAST_ACK"
            | "CLOSED"
    )
}

pub(super) fn parse_linux_netstat(body: &str) -> Vec<RawPortRow> {
    let mut rows = Vec::new();
    for line in body.lines() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 5 {
            continue;
        }
        let raw_proto = cols[0].to_ascii_lowercase();
        let base_proto = if raw_proto.starts_with("tcp") {
            "tcp"
        } else if raw_proto.starts_with("udp") {
            "udp"
        } else {
            continue;
        };
        let Some((raw_addr, port)) = split_addr_port(cols[3]) else {
            continue;
        };
        let pid_prog_tok = if base_proto == "tcp" {
            if cols.get(5).copied() != Some("LISTEN") {
                continue;
            }
            cols.get(6).copied().unwrap_or("")
        } else {
            match cols.get(5).copied() {
                Some(tok) if is_socket_state_word(tok) => {
                    if tok != "UNCONN" && tok != "LISTEN" {
                        continue;
                    }
                    cols.get(6).copied().unwrap_or("")
                }
                Some(tok) => tok,
                None => "",
            }
        };
        let (pid, process) = parse_pid_prog(pid_prog_tok);
        let hint_v6 = raw_proto.ends_with('6') || is_ipv6_addr(raw_addr);
        let (proto, addr) = normalize_addr_and_proto(base_proto, raw_addr, hint_v6);
        rows.push(RawPortRow {
            proto,
            addr,
            port,
            pid,
            process,
        });
    }
    rows
}

fn decode_proc_ipv4(hex: &str, big_endian: bool) -> Option<String> {
    if hex.len() != 8 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let val = u32::from_str_radix(hex, 16).ok()?;
    let bytes = if big_endian {
        val.to_be_bytes()
    } else {
        val.to_le_bytes()
    };
    Some(Ipv4Addr::new(bytes[0], bytes[1], bytes[2], bytes[3]).to_string())
}

/// Linux `/proc/net/tcp6` 与 `udp6` 的 32 字符 ASCII hex 按 4 个独立 32-bit 主机序字输出。
fn decode_proc_ipv6(hex: &str, big_endian: bool) -> Option<String> {
    if hex.len() != 32 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let mut bytes = [0u8; 16];
    for i in 0..4 {
        let word = u32::from_str_radix(&hex[i * 8..(i + 1) * 8], 16).ok()?;
        let raw = if big_endian {
            word.to_be_bytes()
        } else {
            word.to_le_bytes()
        };
        bytes[i * 4..i * 4 + 4].copy_from_slice(&raw);
    }
    Some(Ipv6Addr::from(bytes).to_string())
}

pub(super) fn parse_proc_net(body: &str, big_endian: bool) -> Vec<RawPortRow> {
    let mut rows = Vec::new();
    let mut current: Option<(&str, bool)> = None;
    for line in body.lines() {
        let t = line.trim();
        match t {
            "__NB_PROC_TCP__" => {
                current = Some(("tcp", false));
                continue;
            }
            "__NB_PROC_TCP6__" => {
                current = Some(("tcp", true));
                continue;
            }
            "__NB_PROC_UDP__" => {
                current = Some(("udp", false));
                continue;
            }
            "__NB_PROC_UDP6__" => {
                current = Some(("udp", true));
                continue;
            }
            _ => {}
        }
        let Some((base_proto, is_v6)) = current else {
            continue;
        };
        let cols: Vec<&str> = t.split_whitespace().collect();
        if cols.len() < 4 || cols[0] == "sl" {
            continue;
        }
        let st = cols[3];
        if (base_proto == "tcp" && st != "0A") || (base_proto == "udp" && st != "07") {
            continue;
        }
        let Some((addr_hex, port_hex)) = cols[1].split_once(':') else {
            continue;
        };
        if !port_hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            continue;
        }
        let Ok(port) = u16::from_str_radix(port_hex, 16) else {
            continue;
        };
        if port == 0 {
            continue;
        }
        let Some(addr) = (if is_v6 {
            decode_proc_ipv6(addr_hex, big_endian)
        } else {
            decode_proc_ipv4(addr_hex, big_endian)
        }) else {
            continue;
        };
        let (proto, norm_addr) = normalize_addr_and_proto(base_proto, &addr, is_v6);
        rows.push(RawPortRow {
            proto,
            addr: norm_addr,
            port,
            pid: None,
            process: None,
        });
    }
    rows
}

pub(super) fn parse_lsof_section(body: &str, default_udp: bool) -> Vec<RawPortRow> {
    let mut rows = Vec::new();
    let mut is_udp_section = default_udp;
    for line in body.lines() {
        let t = line.trim();
        if t == "__NB_PORTS_LSOF_UDP__" {
            is_udp_section = true;
            continue;
        }
        let cols: Vec<&str> = t.split_whitespace().collect();
        if cols.len() < 9 || cols[0] == "COMMAND" {
            continue;
        }
        let process = Some(cols[0].replace("\\x20", " "));
        let pid = cols[1].parse::<u32>().ok();
        let hint_v6 = cols[4].eq_ignore_ascii_case("IPv6");
        let base_proto = if is_udp_section { "udp" } else { "tcp" };
        let name_tok = if cols.last().copied() == Some("(LISTEN)") {
            cols[cols.len() - 2]
        } else if is_udp_section {
            cols[cols.len() - 1]
        } else {
            continue;
        };
        if is_udp_section && name_tok.contains("->") {
            continue;
        }
        let Some((raw_addr, port)) = split_addr_port(name_tok) else {
            continue;
        };
        let (proto, addr) = normalize_addr_and_proto(base_proto, raw_addr, hint_v6);
        rows.push(RawPortRow {
            proto,
            addr,
            port,
            pid,
            process,
        });
    }
    rows
}

pub(super) fn parse_lsof(body: &str) -> Vec<RawPortRow> {
    parse_lsof_section(body, false)
}

/// macOS / BSD `netstat -an -p tcp` + `netstat -an -p udp` 回退解析（含 TCP LISTEN 与未连接 UDP）。
pub(super) fn parse_bsd_netstat(body: &str) -> Vec<RawPortRow> {
    let mut rows = Vec::new();
    for line in body.lines() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 5 {
            continue;
        }
        let raw_proto = cols[0].to_ascii_lowercase();
        let base_proto = if raw_proto.starts_with("tcp") {
            if cols.get(5).copied() != Some("LISTEN") {
                continue;
            }
            "tcp"
        } else if raw_proto.starts_with("udp") {
            // 仅保留远端为 *.* 的未连接本地监听 UDP 端点
            if cols[4] != "*.*" {
                continue;
            }
            "udp"
        } else {
            continue;
        };
        let Some((raw_addr, port_s)) = cols[3].rsplit_once('.') else {
            continue;
        };
        let Ok(port) = port_s.parse::<u16>() else {
            continue;
        };
        if port == 0 {
            continue;
        }
        let hint_v6 = raw_proto.contains('6') || is_ipv6_addr(raw_addr);
        let (proto, addr) = normalize_addr_and_proto(base_proto, raw_addr, hint_v6);
        rows.push(RawPortRow {
            proto,
            addr,
            port,
            pid: None,
            process: None,
        });
    }
    rows
}

pub(super) fn parse_windows_ports(body: &str, netstat_mode: bool) -> Vec<RawPortRow> {
    let mut rows = Vec::new();
    if netstat_mode {
        for line in body.lines() {
            let cols: Vec<&str> = line.split_whitespace().collect();
            if cols.len() < 4 {
                continue;
            }
            let p = cols[0].to_ascii_lowercase();
            let (base_proto, pid_tok) = if p == "tcp" {
                if cols.len() < 5 || cols[3] != "LISTENING" {
                    continue;
                }
                ("tcp", cols[4])
            } else if p == "udp" {
                ("udp", cols[3])
            } else {
                continue;
            };
            let Some((raw_addr, port)) = split_addr_port(cols[1]) else {
                continue;
            };
            let (proto, addr) =
                normalize_addr_and_proto(base_proto, raw_addr, is_ipv6_addr(raw_addr));
            rows.push(RawPortRow {
                proto,
                addr,
                port,
                pid: pid_tok.parse::<u32>().ok(),
                process: None,
            });
        }
        return rows;
    }
    for line in body.lines() {
        let parts: Vec<&str> = line.trim().split('|').collect();
        if parts.len() < 5 {
            continue;
        }
        let base_proto = match parts[0].to_ascii_lowercase().as_str() {
            "tcp" => "tcp",
            "udp" => "udp",
            _ => continue,
        };
        let Ok(port) = parts[2].trim().parse::<u16>() else {
            continue;
        };
        if port == 0 {
            continue;
        }
        let raw_addr = parts[1].trim();
        let (proto, addr) = normalize_addr_and_proto(base_proto, raw_addr, is_ipv6_addr(raw_addr));
        let pid = parts[3].trim().parse::<u32>().ok();
        let pname = parts[4].trim();
        rows.push(RawPortRow {
            proto,
            addr,
            port,
            pid,
            process: if pname.is_empty() {
                None
            } else {
                Some(pname.to_string())
            },
        });
    }
    rows
}
