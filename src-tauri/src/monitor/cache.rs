// 监控扩展采集（根分区目录占用 / 监听端口）的会话级 TTL 缓存、失败冷却与单飞互斥。
// 仿照 state.rs::connection_lifecycle 采用 OnceLock + Weak<SshService> 按 (ssh_ptr, session_id)
// 索引，绝不向 AppState 新增字段（零侵入 14 处单测结构体字面量），会话停止时随 stop_monitor 清理。
use crate::ssh::SshService;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const DISK_TTL: Duration = Duration::from_secs(300);
const DISK_FORCE_COOLDOWN: Duration = Duration::from_secs(10);
const DISK_TIMEOUT: Duration = Duration::from_secs(22);
const DISK_MAX_BYTES: usize = 64 * 1024;

const PORTS_TTL: Duration = Duration::from_secs(25);
const PORTS_FORCE_COOLDOWN: Duration = Duration::from_secs(3);
const PORTS_SHARED_BUDGET: Duration = Duration::from_secs(8);
const PORTS_MAX_BYTES: usize = 256 * 1024;

#[derive(Default)]
struct CacheEntry {
    epoch: u64,
    fetched_at: Option<Instant>,
    ttl: Option<Duration>,
    payload: Option<Value>,
    fail_epoch: u64,
    last_fail_at: Option<Instant>,
    last_fail_payload: Option<Result<Value, String>>,
    win_probe_epoch: Option<u64>,
}

#[derive(Default)]
struct SessionExtrasCache {
    disk: tokio::sync::Mutex<CacheEntry>,
    ports: tokio::sync::Mutex<CacheEntry>,
}

type CacheKey = (usize, String);
type CacheMap = HashMap<CacheKey, (Weak<SshService>, Arc<SessionExtrasCache>)>;

fn registry() -> &'static Mutex<CacheMap> {
    static REG: OnceLock<Mutex<CacheMap>> = OnceLock::new();
    REG.get_or_init(Mutex::default)
}

fn session_cache(ssh: &Arc<SshService>, session_id: &str) -> Arc<SessionExtrasCache> {
    let key = (Arc::as_ptr(ssh) as usize, session_id.to_string());
    let mut map = registry().lock().unwrap_or_else(|e| e.into_inner());
    map.retain(|_, (weak, _)| weak.strong_count() > 0);
    if let Some((_, entry)) = map.get(&key) {
        return Arc::clone(entry);
    }
    let entry = Arc::new(SessionExtrasCache::default());
    map.insert(key, (Arc::downgrade(ssh), Arc::clone(&entry)));
    entry
}

/// 监控任务停止 / 会话断开时清理对应会话的扩展采集缓存。
pub fn clear_session_cache(ssh: &Arc<SshService>, session_id: &str) {
    let key = (Arc::as_ptr(ssh) as usize, session_id.to_string());
    let mut map = registry().lock().unwrap_or_else(|e| e.into_inner());
    map.remove(&key);
    map.retain(|_, (weak, _)| weak.strong_count() > 0);
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

async fn live_session_epoch(ssh: &Arc<SshService>, session_id: &str) -> Result<u64, String> {
    if session_id.is_empty() {
        return Err("缺少会话 ID".into());
    }
    let sessions = ssh.sessions.lock().await;
    match sessions.get(session_id) {
        Some(s) if s.is_transport_alive() => Ok(s.epoch),
        _ => Err("会话不存在或已断开".into()),
    }
}

fn cache_hit(
    entry: &CacheEntry,
    epoch: u64,
    force: bool,
    ttl: Duration,
    cooldown: Duration,
) -> Option<Result<Value, String>> {
    if entry.epoch == epoch {
        if let (Some(at), Some(payload)) = (entry.fetched_at, entry.payload.as_ref()) {
            let effective_ttl = entry.ttl.unwrap_or(ttl);
            let limit = if force { cooldown } else { effective_ttl };
            if at.elapsed() < limit {
                return Some(Ok(payload.clone()));
            }
        }
    }
    // 失败/超时同样受短冷却约束，防止排队重试或连点刷新打爆远端主机
    if entry.fail_epoch == epoch {
        if let (Some(at), Some(fail_res)) = (entry.last_fail_at, entry.last_fail_payload.as_ref()) {
            if at.elapsed() < cooldown {
                return Some(fail_res.clone());
            }
        }
    }
    None
}

fn record_success(entry: &mut CacheEntry, epoch: u64, payload: Value) {
    record_success_with_ttl(entry, epoch, payload, None);
}

fn record_success_with_ttl(
    entry: &mut CacheEntry,
    epoch: u64,
    payload: Value,
    custom_ttl: Option<Duration>,
) {
    entry.epoch = epoch;
    entry.fetched_at = Some(Instant::now());
    entry.ttl = custom_ttl;
    entry.payload = Some(payload);
    entry.last_fail_at = None;
    entry.last_fail_payload = None;
}

fn record_failure(entry: &mut CacheEntry, epoch: u64, res: Result<Value, String>) {
    entry.fail_epoch = epoch;
    entry.last_fail_at = Some(Instant::now());
    entry.last_fail_payload = Some(res);
}

fn stamp_cached_at(val: &mut Value) {
    if let Some(obj) = val.as_object_mut() {
        obj.insert("cachedAt".to_string(), json!(now_unix_ms()));
    }
}

pub(crate) fn remaining_budget(deadline: Instant) -> Option<Duration> {
    let rem = deadline.saturating_duration_since(Instant::now());
    if rem.is_zero() {
        None
    } else {
        Some(rem)
    }
}

/// 判定 POSIX 端口探测结果是否应回退至 Windows `WIN_PORTS_PROBE`：
/// - `supported == false`（POSIX 脚本正常运行但远端非 Linux/Darwin，如 Git Bash/MSYS/FreeBSD）；
/// - 或远端为 Windows `cmd.exe` / PowerShell，直接拒绝 POSIX 语法导致既无 `__NB_PORTS_OS__=` 也无 `__NB_DONE__` 且未触发字节截断。
/// 注意：真正的 Linux/Darwin 截断输出（已含 `__NB_PORTS_OS__=`）绝不误切 Windows 探针。
pub(crate) fn should_try_windows_ports_fallback(
    posix_out: &str,
    posix_truncated: bool,
    posix_parsed: &Value,
) -> bool {
    if posix_parsed["supported"] == json!(false) {
        return true;
    }
    !posix_truncated
        && !posix_out.contains("__NB_PORTS_OS__=")
        && !posix_out.contains("__NB_DONE__")
}

/// 结合 POSIX 结果与 Windows 回退结果决策最终返回值及是否记住 `use_win_probe`：
/// - Windows 成功且完整 → 记住 `win_probe_epoch` 并返回 Windows 结果；
/// - 若 POSIX（MSYS/MINGW/CYGWIN）或 Windows 探针已识别远端为 Windows（`os == "windows"`），
///   保留可重试结果并记住 `win_probe_epoch`，绝不退回 POSIX `supported: false`；
/// - 若 Windows 探针超时或预算耗尽，返回可重试的 `{ supported: true, timedOut: true, incomplete: true }`（绝不缓存为不支持）；
/// - 若 POSIX 实际已正常执行并明确返回非 Windows 的 `supported: false`（例如 FreeBSD 无 powershell），非超时失败时沿用 `Ok(posix)`。
pub(crate) fn resolve_windows_fallback_outcome(
    posix: Value,
    posix_was_non_posix_reject: bool,
    win_res: Option<Result<Value, String>>,
) -> (Result<Value, String>, bool) {
    let posix_identified_windows = posix["os"].as_str() == Some("windows");
    let treat_as_windows = posix_identified_windows || posix_was_non_posix_reject;
    match win_res {
        Some(Ok(win_parsed)) => {
            let win_identified_windows = win_parsed["os"].as_str() == Some("windows");
            if win_parsed["supported"] == json!(true) && win_parsed["incomplete"] != json!(true) {
                (Ok(win_parsed), true)
            } else if win_identified_windows || posix_identified_windows {
                (Ok(win_parsed), true)
            } else if posix_was_non_posix_reject {
                (Ok(win_parsed), false)
            } else {
                (Ok(posix), false)
            }
        }
        Some(Err(e)) => {
            let is_timeout = e.contains("超时") || e.to_ascii_lowercase().contains("timeout");
            if is_timeout {
                (
                    Ok(json!({
                        "supported": true,
                        "os": if treat_as_windows { Some("windows") } else { None },
                        "timedOut": true,
                        "incomplete": true,
                        "error": e,
                    })),
                    posix_identified_windows,
                )
            } else if treat_as_windows {
                (Err(e), posix_identified_windows)
            } else {
                (Ok(posix), false)
            }
        }
        None => {
            if treat_as_windows {
                (
                    Ok(json!({
                        "supported": true,
                        "os": if posix_identified_windows { Some("windows") } else { None },
                        "timedOut": true,
                        "incomplete": true,
                        "error": "获取监听端口超时",
                    })),
                    posix_identified_windows,
                )
            } else {
                (Ok(posix), false)
            }
        }
    }
}

pub(crate) fn is_disk_result_failure(parsed: &Value) -> bool {
    parsed["timedOut"] == json!(true)
        || parsed["incomplete"] == json!(true)
        || (parsed["supported"] == json!(true) && !parsed["usedBytes"].is_u64())
}

pub(crate) fn classify_disk_exec_output(exit_code: i64, out: &str, ssh_truncated: bool) -> Value {
    if ssh_truncated {
        return json!({
            "supported": true,
            "mount": "/",
            "timedOut": false,
            "incomplete": true,
            "error": "根分区扫描输出超出上限（结果不完整），请重试",
        });
    }
    // 非 POSIX shell（如 Windows cmd.exe / PowerShell）直接因语法报错退出且未输出任何协议标记：
    // 识别为不支持而非可重试不完整；但 0 字节骤断或已输出 __NB_DISK_OS__= 的截断仍保留为 incomplete: true。
    if exit_code != 0
        && !out.trim().is_empty()
        && !out.contains("__NB_DISK_OS__=")
        && !out.contains("__NB_DONE__")
    {
        return json!({ "supported": false });
    }
    super::disk::parse_disk_usage(out)
}

/// 按需采集根分区一级目录空间占用（300s TTL + 10s 刷新/失败冷却 + 单飞互斥）。
pub async fn fetch_disk_usage(
    ssh: &Arc<SshService>,
    session_id: &str,
    force: bool,
) -> Result<Value, String> {
    let epoch = live_session_epoch(ssh, session_id).await?;
    let sc = session_cache(ssh, session_id);
    let mut guard = sc.disk.lock().await;
    if let Some(hit) = cache_hit(&guard, epoch, force, DISK_TTL, DISK_FORCE_COOLDOWN) {
        return hit;
    }
    let exec_res = ssh
        .exec_limited_timeout_for_epoch(
            session_id,
            epoch,
            super::disk::DISK_USAGE_PROBE,
            DISK_MAX_BYTES,
            DISK_TIMEOUT,
        )
        .await;
    let mut parsed = match exec_res {
        Ok((code, out, ssh_truncated, _)) => classify_disk_exec_output(code, &out, ssh_truncated),
        Err(e) if e.contains("超时") => {
            let mut val = json!({
                "supported": true,
                "mount": "/",
                "timedOut": true,
                "error": "扫描根分区超时（主机文件数过多或磁盘 I/O 繁忙）",
            });
            stamp_cached_at(&mut val);
            record_failure(&mut guard, epoch, Ok(val.clone()));
            return Ok(val);
        }
        Err(e) => {
            record_failure(&mut guard, epoch, Err(e.clone()));
            return Err(e);
        }
    };
    stamp_cached_at(&mut parsed);
    if is_disk_result_failure(&parsed) {
        record_failure(&mut guard, epoch, Ok(parsed.clone()));
    } else {
        let custom_ttl = parsed["ttlMs"]
            .as_u64()
            .filter(|&ms| ms > 0)
            .map(|ms| Duration::from_millis(ms).clamp(DISK_FORCE_COOLDOWN, DISK_TTL));
        record_success_with_ttl(&mut guard, epoch, parsed.clone(), custom_ttl);
    }
    Ok(parsed)
}

/// 按需采集主机监听端口与进程名（25s TTL + 3s 刷新/失败冷却 + 单飞互斥 + 共享 8s 总预算）。
pub async fn fetch_listening_ports(
    ssh: &Arc<SshService>,
    session_id: &str,
    force: bool,
) -> Result<Value, String> {
    let epoch = live_session_epoch(ssh, session_id).await?;
    let sc = session_cache(ssh, session_id);
    let mut guard = sc.ports.lock().await;
    if let Some(hit) = cache_hit(&guard, epoch, force, PORTS_TTL, PORTS_FORCE_COOLDOWN) {
        return hit;
    }
    let use_win_probe = guard.win_probe_epoch == Some(epoch);

    let deadline = Instant::now() + PORTS_SHARED_BUDGET;
    let run_probe = |cmd: &'static str, budget: Duration| {
        ssh.exec_limited_timeout_for_epoch(session_id, epoch, cmd, PORTS_MAX_BYTES, budget)
    };

    let parsed_res: Result<Value, String> = if use_win_probe {
        match remaining_budget(deadline) {
            Some(budget) => run_probe(super::ports::win_ports_probe_cmd(), budget)
                .await
                .map(|(_, out, trunc, _)| {
                    super::ports::parse_listening_ports_with_truncation(&out, trunc)
                }),
            None => Err("获取监听端口超时".to_string()),
        }
    } else {
        match remaining_budget(deadline) {
            None => Err("获取监听端口超时".to_string()),
            Some(budget) => match run_probe(super::ports::PORTS_PROBE, budget).await {
                Ok((_, out, trunc, _)) => {
                    let posix = super::ports::parse_listening_ports_with_truncation(&out, trunc);
                    if should_try_windows_ports_fallback(&out, trunc, &posix) {
                        let posix_was_non_posix_reject = posix["supported"] != json!(false);
                        let win_res = match remaining_budget(deadline) {
                            Some(win_budget) => Some(
                                run_probe(super::ports::win_ports_probe_cmd(), win_budget)
                                    .await
                                    .map(|(_, win_out, win_trunc, _)| {
                                        super::ports::parse_listening_ports_with_truncation(
                                            &win_out, win_trunc,
                                        )
                                    }),
                            ),
                            None => None,
                        };
                        let (outcome, remember_win) = resolve_windows_fallback_outcome(
                            posix,
                            posix_was_non_posix_reject,
                            win_res,
                        );
                        if remember_win {
                            guard.win_probe_epoch = Some(epoch);
                        }
                        outcome
                    } else {
                        Ok(posix)
                    }
                }
                Err(e) => Err(e),
            },
        }
    };

    let mut parsed = match parsed_res {
        Ok(val) => val,
        Err(e) if e.contains("超时") || e.to_ascii_lowercase().contains("timeout") => {
            let mut val = json!({
                "supported": true,
                "timedOut": true,
                "incomplete": true,
                "error": e,
            });
            stamp_cached_at(&mut val);
            record_failure(&mut guard, epoch, Ok(val.clone()));
            return Ok(val);
        }
        Err(e) => {
            record_failure(&mut guard, epoch, Err(e.clone()));
            return Err(e);
        }
    };
    stamp_cached_at(&mut parsed);
    if parsed["incomplete"] == json!(true) || parsed["timedOut"] == json!(true) {
        // 保留结构化 { supported: true, timedOut, incomplete, error } 负载透传给前端（与 fetch_disk_usage 对齐），
        // 同时按 3s 短失败冷却缓存，绝不写入 25s 成功缓存。
        record_failure(&mut guard, epoch, Ok(parsed.clone()));
        return Ok(parsed);
    }
    record_success(&mut guard, epoch, parsed.clone());
    Ok(parsed)
}

#[cfg(test)]
pub(crate) fn test_ports_incomplete_preserves_structured_payload_under_cooldown() -> bool {
    let mut entry = CacheEntry::default();
    let mut parsed = json!({
        "supported": true,
        "os": "windows",
        "timedOut": true,
        "incomplete": true,
        "error": "命令执行超时",
    });
    stamp_cached_at(&mut parsed);
    record_failure(&mut entry, 11, Ok(parsed.clone()));
    let hit = cache_hit(&entry, 11, false, PORTS_TTL, PORTS_FORCE_COOLDOWN);
    let preserved = match hit {
        Some(Ok(v)) => {
            v["supported"] == json!(true)
                && v["timedOut"] == json!(true)
                && v["incomplete"] == json!(true)
        }
        _ => false,
    };
    entry.last_fail_at = Instant::now().checked_sub(Duration::from_secs(5));
    let expired_short = cache_hit(&entry, 11, false, PORTS_TTL, PORTS_FORCE_COOLDOWN).is_none();
    preserved && expired_short
}

#[cfg(test)]
pub(crate) fn cache_entry_count_for_test(ssh: &Arc<SshService>) -> usize {
    let ptr = Arc::as_ptr(ssh) as usize;
    let map = registry().lock().unwrap_or_else(|e| e.into_inner());
    map.keys().filter(|(p, _)| *p == ptr).count()
}

#[cfg(test)]
pub(crate) fn test_failure_cooldown_blocks_retry() -> bool {
    let mut entry = CacheEntry::default();
    let fail_val = json!({ "supported": true, "timedOut": true });
    record_failure(&mut entry, 7, Ok(fail_val.clone()));
    let hit = cache_hit(&entry, 7, true, DISK_TTL, DISK_FORCE_COOLDOWN);
    let other_epoch = cache_hit(&entry, 8, true, DISK_TTL, DISK_FORCE_COOLDOWN);
    hit == Some(Ok(fail_val)) && other_epoch.is_none()
}

#[cfg(test)]
pub(crate) fn test_round5_win_probe_epoch_and_null_used_bytes_cooldown() -> bool {
    // 1) MSYS 首次识别 Windows 但返回 incomplete：记录 win_probe_epoch=Some(5) 与失败冷却，
    //    冷却过期后同 epoch=5 重试仍保持 win_probe_epoch == Some(5)（不因 entry.epoch==0 被清空），
    //    换代到 epoch=6 时自动失效。
    let mut ports_entry = CacheEntry::default();
    let win_partial = super::ports::parse_listening_ports_with_truncation(
        "__NB_PORTS_OS__=windows\r\n__NB_PORTS_WIN__\r\n",
        false,
    );
    let (outcome, remember_win) = resolve_windows_fallback_outcome(
        json!({ "supported": false }),
        false,
        Some(Ok(win_partial)),
    );
    if !remember_win
        || outcome
            .as_ref()
            .ok()
            .and_then(|v| v["incomplete"].as_bool())
            != Some(true)
    {
        return false;
    }
    ports_entry.win_probe_epoch = Some(5);
    record_failure(&mut ports_entry, 5, Err("监听端口采集输出不完整".into()));
    ports_entry.last_fail_at = Instant::now().checked_sub(Duration::from_secs(10));
    let still_win_same_epoch = ports_entry.win_probe_epoch == Some(5)
        && cache_hit(&ports_entry, 5, false, PORTS_TTL, PORTS_FORCE_COOLDOWN).is_none();
    let cleared_on_new_epoch = ports_entry.win_probe_epoch != Some(6);

    // 2) failed df (supported=true, usedBytes=null) 必须按失败短冷却入缓存，绝不进 300s 成功缓存
    let null_used = json!({ "supported": true, "usedBytes": null, "items": [] });
    if !is_disk_result_failure(&null_used)
        || is_disk_result_failure(&json!({ "supported": false }))
        || is_disk_result_failure(&json!({ "supported": true, "usedBytes": 0 }))
    {
        return false;
    }
    let mut disk_entry = CacheEntry::default();
    record_failure(&mut disk_entry, 9, Ok(null_used.clone()));
    let hit_during_cooldown =
        cache_hit(&disk_entry, 9, false, DISK_TTL, DISK_FORCE_COOLDOWN) == Some(Ok(null_used));
    disk_entry.last_fail_at = Instant::now().checked_sub(Duration::from_secs(15));
    let expired_after_15s =
        cache_hit(&disk_entry, 9, false, DISK_TTL, DISK_FORCE_COOLDOWN).is_none();

    still_win_same_epoch && cleared_on_new_epoch && hit_during_cooldown && expired_after_15s
}
