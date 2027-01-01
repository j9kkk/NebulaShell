// 监听端口探测命令、去重、精准双栈归并与 JSON 输出装配（各格式解析见 ports_parsers.rs）
use super::ports_parsers::{
    parse_bsd_netstat, parse_linux_netstat, parse_lsof, parse_lsof_section, parse_proc_net,
    parse_ss, parse_windows_ports, RawPortRow,
};
use base64::Engine as _;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::OnceLock;

const MAX_PORTS: usize = 200;

/// POSIX（Linux / macOS）监听端口多级探测命令（失败自动回退下一级，绝不把采集失败伪装为空列表）：
/// - Linux: `ss -tulpn`（仅退出码 0 接受）→ `netstat -tulpn` / `netstat -tuln` → `/proc/net/{tcp,tcp6,udp,udp6}`（严格探测字节序，失败发 `unknown`）；
/// - macOS: TCP 与 UDP 各自独立探测（`lsof` 失败则该协议单独回退 `netstat -an -p tcp|udp`）；任一协议未验证时发 `__NB_PORTS_INCOMPLETE__`。
pub const PORTS_PROBE: &str = r#"OS=$(uname -s 2>/dev/null); case "$OS" in
Darwin)
  echo "__NB_PORTS_OS__=darwin";
  echo "__NB_PORTS_UID__=$(id -u 2>/dev/null)";
  TCP_OK=0; UDP_OK=0;
  if command -v lsof >/dev/null 2>&1; then
    T=$(lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null); RC1=$?;
    if [ "$RC1" -eq 0 ]; then
      echo "__NB_PORTS_LSOF_TCP__";
      [ -n "$T" ] && printf '%s\n' "$T";
      TCP_OK=1;
    fi;
  fi;
  if [ "$TCP_OK" -eq 0 ] && command -v netstat >/dev/null 2>&1; then
    NT=$(netstat -an -p tcp 2>/dev/null); RC1=$?;
    if [ "$RC1" -eq 0 ]; then
      echo "__NB_PORTS_BSD_NETSTAT_TCP__";
      [ -n "$NT" ] && printf '%s\n' "$NT";
      TCP_OK=1;
    fi;
  fi;
  if command -v lsof >/dev/null 2>&1; then
    U=$(lsof -nP -iUDP 2>/dev/null); RC2=$?;
    if [ "$RC2" -eq 0 ]; then
      echo "__NB_PORTS_LSOF_UDP__";
      [ -n "$U" ] && printf '%s\n' "$U";
      UDP_OK=1;
    fi;
  fi;
  if [ "$UDP_OK" -eq 0 ] && command -v netstat >/dev/null 2>&1; then
    NU=$(netstat -an -p udp 2>/dev/null); RC2=$?;
    if [ "$RC2" -eq 0 ]; then
      echo "__NB_PORTS_BSD_NETSTAT_UDP__";
      [ -n "$NU" ] && printf '%s\n' "$NU";
      UDP_OK=1;
    fi;
  fi;
  if [ "$TCP_OK" -eq 0 ] && [ "$UDP_OK" -eq 0 ]; then
    echo "__NB_PORTS_INCOMPLETE__=darwin_failed";
  elif [ "$TCP_OK" -eq 0 ] || [ "$UDP_OK" -eq 0 ]; then
    echo "__NB_PORTS_INCOMPLETE__=darwin_partial";
  fi;
  echo "__NB_DONE__";
  ;;
Linux)
  echo "__NB_PORTS_OS__=linux";
  echo "__NB_PORTS_UID__=$(id -u 2>/dev/null)";
  OK=0;
  if command -v ss >/dev/null 2>&1; then
    OUT=$(ss -tulpn 2>/dev/null);
    if [ $? -eq 0 ]; then
      echo "__NB_PORTS_SS__";
      [ -n "$OUT" ] && printf '%s\n' "$OUT";
      OK=1;
    fi;
  fi;
  if [ "$OK" -eq 0 ] && command -v netstat >/dev/null 2>&1; then
    OUT=$(netstat -tulpn 2>/dev/null);
    if [ $? -eq 0 ]; then
      echo "__NB_PORTS_NETSTAT__";
      [ -n "$OUT" ] && printf '%s\n' "$OUT";
      OK=1;
    else
      OUT=$(netstat -tuln 2>/dev/null);
      if [ $? -eq 0 ]; then
        echo "__NB_PORTS_NETSTAT__";
        [ -n "$OUT" ] && printf '%s\n' "$OUT";
        OK=1;
      fi;
    fi;
  fi;
  if [ "$OK" -eq 0 ] && [ -r /proc/net/tcp ]; then
    ENDIAN="unknown";
    if command -v od >/dev/null 2>&1 && command -v awk >/dev/null 2>&1; then
      V=$(printf '\1\0' | od -tu2 2>/dev/null | awk 'NR==1 && $2 ~ /^[0-9]+$/ {print $2+0}');
      if [ "$V" = "1" ]; then ENDIAN="le";
      elif [ "$V" = "256" ]; then ENDIAN="be"; fi;
    fi;
    if [ "$ENDIAN" = "unknown" ]; then
      case "$(uname -m 2>/dev/null)" in
        s390*|ppc|ppc64|sparc*|m68k|hppa*|parisc*) ENDIAN="be";;
        x86_64|amd64|i?86|aarch64|arm*|ppc64le|mips*el|riscv*|loongarch*) ENDIAN="le";;
      esac;
    fi;
    echo "__NB_PROC_ENDIAN__=$ENDIAN";
    echo "__NB_PORTS_PROC__";
    echo "__NB_PROC_TCP__"; cat /proc/net/tcp 2>/dev/null;
    echo "__NB_PROC_TCP6__"; cat /proc/net/tcp6 2>/dev/null;
    echo "__NB_PROC_UDP__"; cat /proc/net/udp 2>/dev/null;
    echo "__NB_PROC_UDP6__"; cat /proc/net/udp6 2>/dev/null;
    OK=1;
  fi;
  [ "$OK" -eq 0 ] && echo "__NB_PORTS_UNSUPPORTED__";
  echo "__NB_DONE__";
  ;;
MINGW*|MSYS*|CYGWIN*)
  echo "__NB_PORTS_OS__=windows";
  echo "__NB_PORTS_UNSUPPORTED__";
  echo "__NB_DONE__";
  ;;
*)
  echo "__NB_PORTS_UNSUPPORTED__";
  echo "__NB_DONE__";
  ;;
esac"#;

/// Windows OpenSSH 监听端口探测原始 PowerShell 脚本：
/// - 通过 UTF-16LE + Base64 经 `-EncodedCommand` 传递，彻底免疫 `cmd.exe` 与外层 PowerShell 变量/引号展开；
/// - PowerShell NetTCPIP 失败时自动回退 `netstat -ano`；两者均失败时输出 `__NB_PORTS_INCOMPLETE__=windows_failed`（可重试，不标不支持）。
pub const WIN_PORTS_PS_SCRIPT: &str = "$ErrorActionPreference='SilentlyContinue'; Write-Output '__NB_PORTS_OS__=windows'; $pm=@{}; Get-Process | ForEach-Object { $pm[$_.Id]=$_.ProcessName }; $ok=$false; $lines=@(); if (Get-Command Get-NetTCPConnection -ErrorAction SilentlyContinue) { try { $t=Get-NetTCPConnection -State Listen -ErrorAction Stop; foreach($c in $t){ $lines += ('tcp|' + $c.LocalAddress + '|' + $c.LocalPort + '|' + $c.OwningProcess + '|' + $pm[[int]$c.OwningProcess]) }; $u=Get-NetUDPEndpoint -ErrorAction Stop | Where-Object { $_.LocalPort -gt 0 }; foreach($c in $u){ $lines += ('udp|' + $c.LocalAddress + '|' + $c.LocalPort + '|' + $c.OwningProcess + '|' + $pm[[int]$c.OwningProcess]) }; $ok=$true } catch { $ok=$false } }; if ($ok) { Write-Output '__NB_PORTS_WIN__'; $lines | ForEach-Object { Write-Output $_ } } else { $ns=netstat -ano 2>$null; if ($LASTEXITCODE -eq 0) { Write-Output '__NB_PORTS_WIN_NETSTAT__'; $ns } else { Write-Output '__NB_PORTS_INCOMPLETE__=windows_failed' } }; Write-Output '__NB_DONE__'";

/// 将原始 PowerShell 脚本编码为 UTF-16LE + Base64 的 `-EncodedCommand` 命令行（免疫 cmd.exe/PowerShell/MSYS 展开）。
pub(crate) fn encode_powershell_command(script: &str) -> String {
    let utf16le: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    let encoded = base64::engine::general_purpose::STANDARD.encode(utf16le);
    format!("powershell -NoLogo -NoProfile -NonInteractive -EncodedCommand {encoded}")
}

/// 生成跨 `cmd.exe` / PowerShell / MSYS 均免转义的监听端口 `-EncodedCommand` 探测命令行。
pub fn win_ports_probe_cmd() -> &'static str {
    static CMD: OnceLock<String> = OnceLock::new();
    CMD.get_or_init(|| encode_powershell_command(WIN_PORTS_PS_SCRIPT))
}

fn scope_of(addr: &str) -> &'static str {
    match addr {
        "0.0.0.0" | "::" | "0.0.0.0 / ::" => "public",
        "127.0.0.1" | "::1" | "127.0.0.1 / ::1" => "local",
        a if a.starts_with("127.") || a.eq_ignore_ascii_case("::ffff:127.0.0.1") => "local",
        _ => "specific",
    }
}

fn base_proto_of(proto: &str) -> &'static str {
    if proto.starts_with("tcp") {
        "tcp"
    } else {
        "udp"
    }
}

#[derive(Debug, Clone)]
struct MergedPort {
    proto: String,
    addr: String,
    copy_addr: String,
    port: u16,
    process: Option<String>,
    pids: BTreeSet<u32>,
    dual_stack: bool,
}

fn dedup_and_merge(raw_rows: Vec<RawPortRow>) -> Vec<MergedPort> {
    let mut exact: BTreeMap<(String, String, u16, Option<String>), BTreeSet<u32>> = BTreeMap::new();
    for r in raw_rows {
        let entry = exact
            .entry((r.proto, r.addr, r.port, r.process))
            .or_default();
        if let Some(pid) = r.pid {
            entry.insert(pid);
        }
    }

    let mut by_key: BTreeMap<(String, u16, Option<String>), Vec<(String, String, BTreeSet<u32>)>> =
        BTreeMap::new();
    for ((proto, addr, port, process), pids) in exact {
        by_key
            .entry((base_proto_of(&proto).to_string(), port, process))
            .or_default()
            .push((proto, addr, pids));
    }

    let mut merged = Vec::new();
    for ((base, port, process), mut entries) in by_key {
        let pairs: &[(&str, &str, &str)] = &[
            ("0.0.0.0", "::", "0.0.0.0 / ::"),
            ("127.0.0.1", "::1", "127.0.0.1 / ::1"),
        ];
        for &(v4, v6, label) in pairs {
            let i4 = entries.iter().position(|(p, a, _)| p == &base && a == v4);
            let v6_proto = format!("{base}6");
            let i6 = entries
                .iter()
                .position(|(p, a, _)| p == &v6_proto && a == v6);
            if let (Some(idx4), Some(idx6)) = (i4, i6) {
                let (hi, lo) = if idx4 > idx6 {
                    (idx4, idx6)
                } else {
                    (idx6, idx4)
                };
                let (_, _, p_hi) = entries.remove(hi);
                let (_, _, mut p_lo) = entries.remove(lo);
                p_lo.extend(p_hi);
                merged.push(MergedPort {
                    proto: base.clone(),
                    addr: label.to_string(),
                    copy_addr: v4.to_string(),
                    port,
                    process: process.clone(),
                    pids: p_lo,
                    dual_stack: true,
                });
            }
        }
        for (proto, addr, pids) in entries {
            merged.push(MergedPort {
                proto,
                copy_addr: addr.clone(),
                addr,
                port,
                process: process.clone(),
                pids,
                dual_stack: false,
            });
        }
    }

    merged.sort_by(|a, b| {
        a.port
            .cmp(&b.port)
            .then_with(|| base_proto_of(&a.proto).cmp(base_proto_of(&b.proto)))
            .then_with(|| a.proto.cmp(&b.proto))
            .then_with(|| a.addr.cmp(&b.addr))
    });
    merged
}

#[cfg(test)]
pub fn parse_listening_ports(text: &str) -> Value {
    parse_listening_ports_with_truncation(text, false)
}

/// 支持 SSH 字节截断标记的端口解析：
/// - 若未截断且缺少 `__NB_DONE__`，视作采集不完整（绝不冒充合法空列表）；
/// - 若 SSH 触发字节上限截断，丢弃末尾残行并强制标记 `truncated: true`。
pub fn parse_listening_ports_with_truncation(text: &str, ssh_truncated: bool) -> Value {
    let detected_os = text
        .lines()
        .find_map(|l| l.trim_end_matches('\r').strip_prefix("__NB_PORTS_OS__="))
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());
    let has_done = text.contains("__NB_DONE__");
    if !has_done && !ssh_truncated {
        return json!({
            "supported": true,
            "os": detected_os,
            "incomplete": true,
            "error": "监听端口采集输出不完整，请重试",
        });
    }
    let body = if has_done {
        text.split("__NB_DONE__").next().unwrap_or("")
    } else {
        // SSH 截断时丢弃最后一个换行后的半截行，避免解析出残缺端口
        match text.rfind('\n') {
            Some(idx) => &text[..idx],
            None => "",
        }
    };
    if body.contains("__NB_PORTS_UNSUPPORTED__") {
        return json!({ "supported": false, "os": detected_os });
    }
    if body.contains("__NB_PORTS_INCOMPLETE__") {
        return json!({
            "supported": true,
            "os": detected_os,
            "incomplete": true,
            "error": "监听端口部分协议采集失败，请重试",
        });
    }

    let mut os = String::new();
    let mut uid: Option<u64> = None;
    let mut proc_endian: Option<bool> = None;
    let mut sections: Vec<(&'static str, Vec<&str>)> = Vec::new();

    for raw_line in body.lines() {
        let line = raw_line.trim_end_matches('\r');
        if let Some(v) = line.strip_prefix("__NB_PORTS_OS__=") {
            os = v.trim().to_string();
            continue;
        }
        if let Some(v) = line.strip_prefix("__NB_PORTS_UID__=") {
            uid = v.trim().parse::<u64>().ok();
            continue;
        }
        if let Some(v) = line.strip_prefix("__NB_PROC_ENDIAN__=") {
            let trimmed = v.trim();
            proc_endian = if trimmed.eq_ignore_ascii_case("be") {
                Some(true)
            } else if trimmed.eq_ignore_ascii_case("le") {
                Some(false)
            } else {
                None
            };
            continue;
        }
        let next_sec = match line {
            "__NB_PORTS_SS__" => Some("ss"),
            "__NB_PORTS_NETSTAT__" => Some("netstat"),
            "__NB_PORTS_PROC__" => Some("proc"),
            "__NB_PORTS_LSOF__" => Some("lsof"),
            "__NB_PORTS_LSOF_TCP__" => Some("lsof_tcp"),
            "__NB_PORTS_LSOF_UDP__" => Some("lsof_udp"),
            "__NB_PORTS_BSD_NETSTAT__"
            | "__NB_PORTS_BSD_NETSTAT_TCP__"
            | "__NB_PORTS_BSD_NETSTAT_UDP__" => Some("bsd_netstat"),
            "__NB_PORTS_WIN__" => Some("win_ps"),
            "__NB_PORTS_WIN_NETSTAT__" => Some("win_netstat"),
            _ => None,
        };
        if let Some(sec) = next_sec {
            sections.push((sec, Vec::new()));
            continue;
        }
        if let Some((_, lines)) = sections.last_mut() {
            lines.push(line);
        }
    }

    if sections.is_empty() {
        return json!({ "supported": false });
    }
    if sections.iter().any(|(s, _)| *s == "proc") && proc_endian.is_none() {
        return json!({
            "supported": true,
            "incomplete": true,
            "error": "无法识别远端主机字节序，已中止 /proc/net 端口解析",
        });
    }

    let mut raw_rows = Vec::new();
    let mut source_labels: Vec<&'static str> = Vec::new();
    let mut has_limited_source = false;
    for (sec, lines) in &sections {
        let data = lines.join("\n");
        let label = match *sec {
            "lsof" | "lsof_tcp" | "lsof_udp" => "lsof",
            other => other,
        };
        if !source_labels.contains(&label) {
            source_labels.push(label);
        }
        if matches!(label, "proc" | "bsd_netstat" | "win_netstat") {
            has_limited_source = true;
        }
        let mut parsed = match *sec {
            "ss" => parse_ss(&data),
            "netstat" => parse_linux_netstat(&data),
            "proc" => parse_proc_net(&data, proc_endian.unwrap_or(false)),
            "lsof" => parse_lsof(&data),
            "lsof_tcp" => parse_lsof_section(&data, false),
            "lsof_udp" => parse_lsof_section(&data, true),
            "bsd_netstat" => parse_bsd_netstat(&data),
            "win_ps" => parse_windows_ports(&data, false),
            "win_netstat" => parse_windows_ports(&data, true),
            _ => Vec::new(),
        };
        raw_rows.append(&mut parsed);
    }
    let source = source_labels.join("+");

    let merged = dedup_and_merge(raw_rows);
    let any_missing_process = merged.iter().any(|m| m.process.is_none());
    let limited_permission =
        any_missing_process && (uid.is_some_and(|u| u != 0) || has_limited_source);

    let total_count = merged.len();
    let truncated = ssh_truncated || total_count > MAX_PORTS;
    let items: Vec<Value> = merged
        .into_iter()
        .take(MAX_PORTS)
        .map(|m| {
            let pid = m.pids.iter().next().copied();
            let pid_count = m.pids.len();
            let scope = scope_of(&m.addr);
            json!({
                "proto": m.proto,
                "addr": m.addr,
                "copyAddr": m.copy_addr,
                "port": m.port,
                "process": m.process,
                "pid": pid,
                "pidCount": pid_count,
                "dualStack": m.dual_stack,
                "scope": scope,
            })
        })
        .collect();

    json!({
        "supported": true,
        "os": os,
        "source": source,
        "limitedPermission": limited_permission,
        "totalCount": total_count,
        "truncated": truncated,
        "incomplete": false,
        "items": items,
    })
}
