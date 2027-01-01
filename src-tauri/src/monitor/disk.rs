// 根分区一级目录空间占用探测与解析（按需触发，严禁进入 3s 高频探针循环）
use serde_json::{json, Value};

/// 跨平台（Linux / macOS）根分区一级目录空间探测命令：
/// - 先以 `/dev/null` 做零遍历参数探测（<1ms），绝不对 `/` 跑 `-d 0` 或无深度限制的 `du`；
/// - 若 `-d 0`、`--max-depth=0` 与 `-s` 均不支持，输出 `__NB_DU_UNSUPPORTED__` 优雅降级；
/// - 优先探测 `ionice -c 2 -n 7`（Best-Effort 最低级，避免 `ionice -c 3` 在持续后台 I/O 主机上被饿死）+ `nice -n 19`；
/// - 零阻塞剔除子挂载点：Linux 读 `/proc/self/mountinfo`（回退 `/proc/mounts` / `stat -c %d`），绝不 `stat`/扫描独立数据盘或假死 NFS；
///   macOS 用 `stat -f %d` 校验与 `$TARGET` 同设备；同时枚举隐藏一级目录（覆盖 Btrfs `/.snapshots`）并跳过软链；
/// - 常规快目录优先、已知慢目录（var/usr/home/opt/data/Users/Library/Applications）置后；远端总预算 18s、单目录上限 6s，
///   超时目录输出 `__NB_DU_TIMEOUT_DIR__=<path>` 并保留已扫目录，无原生 `timeout -k` 时用闭合 fd 的 POSIX 看门狗防孤儿进程与管道吊死。
pub const DISK_USAGE_PROBE: &str = r#"NL='
';
run_du_dir() {
  SEC="$1"; DIR="$2";
  if timeout -k 1 1 true >/dev/null 2>&1; then $PFX timeout -k 1 "$SEC" du -k -x $DU_OPT "$DIR" 2>/dev/null; return $?;
  elif timeout -k 1 -t 1 true >/dev/null 2>&1; then $PFX timeout -k 1 -t "$SEC" du -k -x $DU_OPT "$DIR" 2>/dev/null; return $?;
  else
    $PFX du -k -x $DU_OPT "$DIR" 2>/dev/null &
    DP=$!;
    (sleep "$SEC" </dev/null >/dev/null 2>&1 & SP=$!; trap 'kill $SP 2>/dev/null; exit 0' TERM INT; wait $SP 2>/dev/null; kill -TERM $DP 2>/dev/null; sleep 1 </dev/null >/dev/null 2>&1; kill -KILL $DP 2>/dev/null) </dev/null >/dev/null 2>&1 &
    WP=$!;
    wait $DP; RC=$?;
    kill $WP 2>/dev/null; wait $WP 2>/dev/null;
    if [ "$RC" -eq 143 ] || [ "$RC" -eq 137 ]; then return 124; fi;
    return $RC;
  fi;
};
scan_root_dirs() {
  TGT="$1"; OS_KIND="$2";
  BASE="/"; [ "$TGT" != "/" ] && BASE="$TGT/";
  MNTS=""; ROOT_DEV="";
  if [ "$OS_KIND" = "linux" ]; then
    if [ -r /proc/self/mountinfo ] && command -v awk >/dev/null 2>&1; then
      MNTS=$(awk '$5 != "/" { p=$5; gsub(/\\040/, " ", p); print p }' /proc/self/mountinfo 2>/dev/null);
    elif [ -r /proc/mounts ] && command -v awk >/dev/null 2>&1; then
      MNTS=$(awk '$2 != "/" { p=$2; gsub(/\\040/, " ", p); print p }' /proc/mounts 2>/dev/null);
    else
      ROOT_DEV=$(stat -c '%d' / 2>/dev/null);
    fi;
  else
    ROOT_DEV=$(stat -f '%d' "$TGT" 2>/dev/null);
  fi;
  START_TS=$(date +%s 2>/dev/null);
  DEADLINE=0;
  case "$START_TS" in ''|*[!0-9]*) ;; *) DEADLINE=$((START_TS + 18));; esac;
  ANY_ERR=0;
  for PASS in fast slow; do
    for d in "$BASE"* "$BASE".[!.]* "$BASE"..?*; do
      case "$d" in *"$NL"*) continue;; esac;
      BN=${d##*/};
      [ "$BN" = "." ] || [ "$BN" = ".." ] && continue;
      if [ "$OS_KIND" = "linux" ]; then
        case "$BN" in proc|sys|dev|run) continue;; esac;
      fi;
      IS_SLOW=0;
      case "$BN" in var|usr|home|opt|data|mnt|media|Users|Library|Applications|Volumes) IS_SLOW=1;; esac;
      if [ "$PASS" = "fast" ] && [ "$IS_SLOW" -eq 1 ]; then continue; fi;
      if [ "$PASS" = "slow" ] && [ "$IS_SLOW" -eq 0 ]; then continue; fi;
      if [ -n "$MNTS" ]; then
        case "${NL}${MNTS}${NL}" in *"${NL}${d}${NL}"*) continue;; esac;
      fi;
      [ -L "$d" ] && continue;
      [ -d "$d" ] || continue;
      if [ -z "$MNTS" ] && [ -n "$ROOT_DEV" ]; then
        if [ "$OS_KIND" = "linux" ]; then
          DDEV=$(stat -c '%d' "$d" 2>/dev/null);
        else
          DDEV=$(stat -f '%d' "$d" 2>/dev/null);
        fi;
        [ -n "$DDEV" ] && [ "$DDEV" != "$ROOT_DEV" ] && continue;
      fi;
      REM=6;
      if [ "$DEADLINE" -gt 0 ]; then
        NOW_TS=$(date +%s 2>/dev/null);
        case "$NOW_TS" in ''|*[!0-9]*) ;; *) REM=$((DEADLINE - NOW_TS));; esac;
      fi;
      if [ "$REM" -le 0 ]; then
        echo "__NB_DU_TIMEOUT_DIR__=$d";
        continue;
      fi;
      PER="$REM";
      [ "$PER" -gt 6 ] && PER=6;
      run_du_dir "$PER" "$d"; RC=$?;
      if [ "$RC" -eq 124 ] || [ "$RC" -eq 137 ] || [ "$RC" -eq 143 ]; then
        echo "__NB_DU_TIMEOUT_DIR__=$d";
      elif [ "$RC" -ne 0 ]; then
        ANY_ERR=1;
      fi;
    done;
  done;
  return $ANY_ERR;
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
  if du -k -x -d 0 /dev/null >/dev/null 2>&1; then DU_OPT="-d 0";
  elif du -k -x --max-depth=0 /dev/null >/dev/null 2>&1; then DU_OPT="--max-depth=0";
  elif du -k -x -s /dev/null >/dev/null 2>&1; then DU_OPT="-s";
  else echo "__NB_DU_UNSUPPORTED__"; echo "__NB_DONE__"; exit 0; fi;
  PFX=""; nice -n 19 true >/dev/null 2>&1 && PFX="nice -n 19";
  scan_root_dirs "$TARGET" "darwin";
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
  if du -k -x -d 0 /dev/null >/dev/null 2>&1; then DU_OPT="-d 0";
  elif du -k -x --max-depth=0 /dev/null >/dev/null 2>&1; then DU_OPT="--max-depth=0";
  elif du -k -x -s /dev/null >/dev/null 2>&1; then DU_OPT="-s";
  else echo "__NB_DU_UNSUPPORTED__"; echo "__NB_DONE__"; exit 0; fi;
  PFX="";
  ionice -c 2 -n 7 true >/dev/null 2>&1 && PFX="ionice -c 2 -n 7";
  nice -n 19 true >/dev/null 2>&1 && PFX="$PFX nice -n 19";
  scan_root_dirs "/" "linux";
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
    let mut raw_timeout_dirs: Vec<&str> = Vec::new();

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
        if let Some(v) = line.strip_prefix("__NB_DU_TIMEOUT_DIR__=") {
            raw_timeout_dirs.push(v.trim());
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

    let mut timed_out_dirs: Vec<String> = Vec::new();
    for raw_dir in raw_timeout_dirs {
        let Some(norm) = normalize_du_path(raw_dir, &target, is_darwin) else {
            continue;
        };
        if items.iter().any(|(p, _)| p == &norm) || timed_out_dirs.iter().any(|p| p == &norm) {
            continue;
        }
        timed_out_dirs.push(norm);
    }
    timed_out_dirs.sort();

    if matches!(du_rc, Some(124 | 137 | 143)) || (items.is_empty() && !timed_out_dirs.is_empty()) {
        return json!({
            "supported": true,
            "os": os,
            "mount": "/",
            "timedOut": true,
            "timedOutDirs": timed_out_dirs,
            "error": "扫描根分区超时（主机文件数过多或磁盘 I/O 繁忙）",
        });
    }

    let has_timed_out_dirs = !timed_out_dirs.is_empty();
    let partial =
        has_timed_out_dirs || du_rc.is_some_and(|rc| rc != 0) || uid.is_some_and(|u| u != 0);
    let ttl_ms: u64 = if has_timed_out_dirs { 60_000 } else { 300_000 };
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
        "timedOutDirs": timed_out_dirs,
        "ttlMs": ttl_ms,
        "items": items_json,
    })
}
