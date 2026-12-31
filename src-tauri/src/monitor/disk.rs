// 根分区一级目录空间占用探测与解析（按需触发，严禁进入 3s 高频探针循环）
use serde_json::{json, Value};

/// 跨平台（Linux / macOS）根分区一级目录空间探测命令：
/// - 先以 `/dev/null` 做零遍历参数探测（<1ms），绝不对 `/` 跑 `-d 0` 或无深度限制的 `du`；
/// - 若 `-d 0` 与 `--max-depth=0` 均不支持，输出 `__NB_DU_UNSUPPORTED__` 优雅降级；
/// - 探测 `ionice`/`nice`/`timeout -k` 可用性：仅当远端 `timeout` 支持 `-k 1`（TERM 后 1s 升级 KILL）时使用原生 `timeout`，
///   否则统一启用 POSIX 看门狗（12s 后 SIGTERM → 1s 后 SIGKILL，并在 `du` 提前完成时立即回收看门狗），确保在 SSH 15s 超时前结束远端进程；
/// - 仅执行一次 `du -k -x $DU_OPT "$TARGET"`：不跨挂载点、不跟随 UsrMerge 软链、非 root 遇权限报错不双扫。
pub const DISK_USAGE_PROBE: &str = r#"run_du() {
  if timeout -k 1 1 true >/dev/null 2>&1; then $PFX timeout -k 1 12 du -k -x $DU_OPT "$1" 2>/dev/null; return $?;
  elif timeout -k 1 -t 1 true >/dev/null 2>&1; then $PFX timeout -k 1 -t 12 du -k -x $DU_OPT "$1" 2>/dev/null; return $?;
  else
    $PFX du -k -x $DU_OPT "$1" 2>/dev/null &
    DP=$!;
    (sleep 12 & SP=$!; trap 'kill $SP 2>/dev/null; exit 0' TERM INT; wait $SP; kill -TERM $DP 2>/dev/null; sleep 1; kill -KILL $DP 2>/dev/null) >/dev/null 2>&1 &
    WP=$!;
    wait $DP; RC=$?;
    kill $WP 2>/dev/null; wait $WP 2>/dev/null;
    if [ "$RC" -eq 143 ] || [ "$RC" -eq 137 ]; then return 124; fi;
    return $RC;
  fi;
};
OS=$(uname -s 2>/dev/null); case "$OS" in
Darwin)
  TARGET="/"; [ -d /System/Volumes/Data ] && TARGET="/System/Volumes/Data";
  echo "__NB_DISK_OS__=darwin";
  echo "__NB_DISK_MOUNT__=$TARGET";
  echo "__NB_DISK_UID__=$(id -u 2>/dev/null)";
  echo "__NB_DISK_DF__";
  df -kP "$TARGET" 2>/dev/null | tail -1;
  echo "__NB_DISK_DU__";
  if du -k -x -d 0 /dev/null >/dev/null 2>&1; then DU_OPT="-d 1";
  elif du -k -x --max-depth=0 /dev/null >/dev/null 2>&1; then DU_OPT="--max-depth=1";
  else echo "__NB_DU_UNSUPPORTED__"; echo "__NB_DONE__"; exit 0; fi;
  PFX=""; nice -n 19 true >/dev/null 2>&1 && PFX="nice -n 19";
  run_du "$TARGET";
  echo "__NB_DU_RC__=$?";
  echo "__NB_DONE__";
  ;;
Linux)
  echo "__NB_DISK_OS__=linux";
  echo "__NB_DISK_MOUNT__=/";
  echo "__NB_DISK_UID__=$(id -u 2>/dev/null)";
  echo "__NB_DISK_DF__";
  df -kP / 2>/dev/null | tail -1;
  echo "__NB_DISK_DU__";
  if du -k -x -d 0 /dev/null >/dev/null 2>&1; then DU_OPT="-d 1";
  elif du -k -x --max-depth=0 /dev/null >/dev/null 2>&1; then DU_OPT="--max-depth=1";
  else echo "__NB_DU_UNSUPPORTED__"; echo "__NB_DONE__"; exit 0; fi;
  PFX="";
  ionice -c 3 true >/dev/null 2>&1 && PFX="ionice -c 3";
  nice -n 19 true >/dev/null 2>&1 && PFX="$PFX nice -n 19";
  run_du /;
  echo "__NB_DU_RC__=$?";
  echo "__NB_DONE__";
  ;;
*)
  echo "__NB_DISK_UNSUPPORTED__";
  echo "__NB_DONE__";
  ;;
esac"#;

const PSEUDO_TOP_DIRS: &[&str] = &["/proc", "/sys", "/dev", "/run"];

fn parse_df_bytes(df_line: &str, is_darwin: bool) -> (Option<u64>, Option<u64>, Option<u64>) {
    let f: Vec<&str> = df_line.split_whitespace().collect();
    if f.len() < 6 || f[0] == "Filesystem" || !f[4].ends_with('%') {
        return (None, None, None);
    }
    let total_kb = f[1].parse::<u64>().ok();
    let used_kb = f[2].parse::<u64>().ok();
    let avail_kb = f[3].parse::<u64>().ok();
    match (total_kb, used_kb, avail_kb) {
        (Some(total), Some(used_col), Some(avail)) if total > 0 => {
            let used = if is_darwin {
                total.saturating_sub(avail).max(used_col).min(total)
            } else {
                used_col.min(total)
            };
            (
                Some(total.saturating_mul(1024)),
                Some(used.saturating_mul(1024)),
                Some(avail.saturating_mul(1024)),
            )
        }
        _ => (None, None, None),
    }
}

fn normalize_du_path(raw_path: &str, target: &str, is_darwin: bool) -> Option<String> {
    let trimmed = raw_path.trim().trim_end_matches('/');
    let norm_target = target.trim().trim_end_matches('/');
    if trimmed.is_empty() || trimmed == norm_target {
        return None;
    }
    let normalized = if is_darwin && !norm_target.is_empty() {
        let prefix = format!("{norm_target}/");
        if let Some(rest) = trimmed.strip_prefix(&prefix) {
            format!("/{rest}")
        } else {
            return None;
        }
    } else if trimmed.starts_with('/') {
        trimmed.to_string()
    } else {
        format!("/{trimmed}")
    };
    if normalized == "/" || normalized[1..].contains('/') {
        return None;
    }
    if PSEUDO_TOP_DIRS.contains(&normalized.as_str()) {
        return None;
    }
    Some(normalized)
}

fn parse_du_line(line: &str) -> Option<(u64, &str)> {
    let trimmed = line.trim_end_matches(['\r', '\n']);
    if trimmed.is_empty() {
        return None;
    }
    if let Some((kb_str, path)) = trimmed.split_once('\t') {
        let kb = kb_str.trim().parse::<u64>().ok()?;
        return Some((kb, path.trim()));
    }
    let trimmed_start = trimmed.trim_start();
    let idx = trimmed_start.find(|c: char| c.is_ascii_whitespace())?;
    let kb = trimmed_start[..idx].parse::<u64>().ok()?;
    let path = trimmed_start[idx..].trim();
    if path.is_empty() {
        None
    } else {
        Some((kb, path))
    }
}

pub fn parse_disk_usage(text: &str) -> Value {
    if !text.contains("__NB_DONE__") {
        return json!({
            "supported": true,
            "mount": "/",
            "timedOut": false,
            "incomplete": true,
            "error": "根分区扫描输出不完整，请重试",
        });
    }
    let body = text.split("__NB_DONE__").next().unwrap_or("");
    if body.contains("__NB_DISK_UNSUPPORTED__") || body.contains("__NB_DU_UNSUPPORTED__") {
        return json!({ "supported": false });
    }

    let mut os = String::new();
    let mut target = String::from("/");
    let mut uid: Option<u64> = None;
    let mut du_rc: Option<i64> = None;
    let mut section = "";
    let mut df_line = String::new();
    let mut du_lines: Vec<&str> = Vec::new();

    for raw_line in body.lines() {
        let line = raw_line.trim_end_matches('\r');
        if let Some(v) = line.strip_prefix("__NB_DISK_OS__=") {
            os = v.trim().to_string();
            continue;
        }
        if let Some(v) = line.strip_prefix("__NB_DISK_MOUNT__=") {
            target = v.trim().to_string();
            continue;
        }
        if let Some(v) = line.strip_prefix("__NB_DISK_UID__=") {
            uid = v.trim().parse::<u64>().ok();
            continue;
        }
        if let Some(v) = line.strip_prefix("__NB_DU_RC__=") {
            du_rc = v.trim().parse::<i64>().ok();
            continue;
        }
        if line == "__NB_DISK_DF__" {
            section = "df";
            continue;
        }
        if line == "__NB_DISK_DU__" {
            section = "du";
            continue;
        }
        match section {
            "df" if !line.trim().is_empty() => df_line = line.to_string(),
            "du" => du_lines.push(line),
            _ => {}
        }
    }

    if os != "linux" && os != "darwin" {
        return json!({ "supported": false });
    }
    if matches!(du_rc, Some(124 | 137 | 143)) {
        return json!({
            "supported": true,
            "os": os,
            "mount": "/",
            "timedOut": true,
            "error": "扫描根分区超时（主机文件数过多或磁盘 I/O 繁忙）",
        });
    }

    let is_darwin = os == "darwin";
    let (total_bytes, used_bytes, avail_bytes) = parse_df_bytes(&df_line, is_darwin);

    let mut items: Vec<(String, u64)> = Vec::new();
    let mut scanned_bytes: u64 = 0;

    for line in du_lines {
        let Some((kb, raw_path)) = parse_du_line(line) else {
            continue;
        };
        let bytes = kb.saturating_mul(1024);
        if bytes == 0 {
            continue;
        }
        let Some(norm) = normalize_du_path(raw_path, &target, is_darwin) else {
            continue;
        };
        scanned_bytes = scanned_bytes.saturating_add(bytes);
        items.push((norm, bytes));
    }

    items.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

    let partial = du_rc.is_some_and(|rc| rc != 0) || uid.is_some_and(|u| u != 0);
    let items_json: Vec<Value> = items
        .into_iter()
        .map(|(path, bytes)| json!({ "path": path, "bytes": bytes }))
        .collect();

    json!({
        "supported": true,
        "os": os,
        "mount": "/",
        "totalBytes": total_bytes,
        "usedBytes": used_bytes,
        "availBytes": avail_bytes,
        "scannedBytes": scanned_bytes,
        "partial": partial,
        "timedOut": false,
        "incomplete": false,
        "items": items_json,
    })
}
