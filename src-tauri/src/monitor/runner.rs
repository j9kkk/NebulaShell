//! 服务器资源监控后台调度循环（由 lib.rs 抽离）：按会话代次安全探活、指数退避与指标广播。

use crate::ssh;
use crate::state::AppState;
use serde_json::json;

async fn monitor_epoch_alive(
    ssh: &crate::ssh::SshService,
    sid: &str,
    expected_epoch: Option<u64>,
) -> bool {
    let sessions = ssh.sessions.lock().await;
    match sessions.get(sid) {
        Some(s) if s.is_transport_alive() => expected_epoch.is_none_or(|e| s.epoch == e),
        _ => false,
    }
}

pub(crate) fn build_metrics_payload(
    sid: &str,
    parsed: &serde_json::Value,
    latency_ms: Option<u64>,
    session_epoch: Option<u64>,
    connection_epoch: Option<u64>,
) -> serde_json::Value {
    let mut payload = if parsed["supported"] == json!(false) {
        json!({ "sessionId": sid, "supported": false, "latencyMs": latency_ms })
    } else {
        json!({
            "sessionId": sid,
            "supported": true,
            "os": parsed["os"],
            "cpuPct": parsed["cpuPct"],
            "memPct": parsed["memPct"],
            "memUsedMB": parsed["memUsedMB"],
            "memTotalMB": parsed["memTotalMB"],
            "rxBps": parsed["rxBps"],
            "txBps": parsed["txBps"],
            "diskPct": parsed["diskPct"],
            "diskUsedGB": parsed["diskUsedGB"],
            "diskTotalGB": parsed["diskTotalGB"],
            "diskReadBps": parsed["diskReadBps"],
            "diskWriteBps": parsed["diskWriteBps"],
            "drives": parsed["drives"],
            "latencyMs": latency_ms,
        })
    };
    if let Some(obj) = payload.as_object_mut() {
        if let Some(epoch) = session_epoch {
            obj.insert("epoch".to_string(), json!(epoch));
        }
        if let Some(conn_epoch) = connection_epoch {
            obj.insert("connectionEpoch".to_string(), json!(conn_epoch));
        }
    }
    payload
}

fn build_latency_payload(
    sid: &str,
    latency_ms: Option<u64>,
    session_epoch: Option<u64>,
    connection_epoch: Option<u64>,
) -> serde_json::Value {
    let mut payload = json!({
        "sessionId": sid,
        "latencyMs": latency_ms,
    });
    if let Some(obj) = payload.as_object_mut() {
        if let Some(epoch) = session_epoch {
            obj.insert("epoch".to_string(), json!(epoch));
        }
        if let Some(conn_epoch) = connection_epoch {
            obj.insert("connectionEpoch".to_string(), json!(conn_epoch));
        }
    }
    payload
}

/// 监控分级采样周期（秒）：
/// - 活动会话（或未收到前端焦点同步）：POSIX 3s / Windows 12s（避免每 3s 冷启 PowerShell）；
/// - 监控抽屉打开的后台会话：POSIX 10s / Windows 15s；
/// - 监控抽屉关闭的后台会话：30s（可通过 `NEBULA_MONITOR_BG_INTERVAL_SECS` 覆盖，设为 3 可回退旧行为）。
const MONITOR_ACTIVE_INTERVAL_SECS: u64 = 3;
const MONITOR_DRAWER_BG_INTERVAL_SECS: u64 = 10;
const MONITOR_HIDDEN_BG_INTERVAL_SECS: u64 = 30;
const MONITOR_WIN_ACTIVE_INTERVAL_SECS: u64 = 12;
const MONITOR_WIN_DRAWER_BG_INTERVAL_SECS: u64 = 15;
const MONITOR_POSIX_TIMEOUT_SECS: u64 = 6;
const MONITOR_WIN_TIMEOUT_SECS: u64 = 10;
const MONITOR_POSIX_TIMEOUT_CAP_SECS: u64 = 15;
const MONITOR_WIN_TIMEOUT_CAP_SECS: u64 = 18;
const MONITOR_EXEC_BACKOFF_CAP_SECS: u64 = 30;

/// 按最近 RTT 与连续失败次数弹性放宽单次探针超时，避免 ~550ms 高 RTT 链路因瞬时抖动误判超时。
pub(crate) fn scale_monitor_probe_timeout(
    base: std::time::Duration,
    last_rtt_ms: Option<u64>,
    fail_streak: u32,
    use_win: bool,
) -> std::time::Duration {
    let rtt_scaled = last_rtt_ms
        .map(|ms| std::time::Duration::from_millis(ms.saturating_mul(8).saturating_add(4_000)))
        .unwrap_or(base);
    let mut timeout = base.max(rtt_scaled);
    if fail_streak > 0 {
        timeout = timeout.saturating_add(std::time::Duration::from_secs(3));
    }
    let cap = std::time::Duration::from_secs(if use_win {
        MONITOR_WIN_TIMEOUT_CAP_SECS
    } else {
        MONITOR_POSIX_TIMEOUT_CAP_SECS
    });
    timeout.min(cap)
}

/// 探针瞬时失败后的有界指数退避（3s -> 6s -> 12s -> 24s -> 30s），避免死循环打爆慢链路。
pub(crate) fn monitor_exec_backoff(fail_streak: u32) -> std::time::Duration {
    if fail_streak == 0 {
        return std::time::Duration::ZERO;
    }
    let shift = (fail_streak - 1).min(4);
    let secs = 3u64
        .saturating_mul(1u64 << shift)
        .min(MONITOR_EXEC_BACKOFF_CAP_SECS);
    std::time::Duration::from_secs(secs)
}

/// 计算两次成功采样间的真实时间间隔（秒）：仅保底 0.5s 防止除零，不做 120s 上限截断，
/// 避免长退避或高后台间隔恢复后将 rx/tx 速率系统性高估。
pub(crate) fn compute_monitor_interval_sec(elapsed: Option<std::time::Duration>) -> f64 {
    elapsed.map(|d| d.as_secs_f64().max(0.5)).unwrap_or(3.0)
}

/// 判断单次探针结果是否包含至少一个有效数值计数器（防止全 null 计数器覆写 `prev` 或误推 `last_sample_at`）。
pub(crate) fn should_advance_monitor_counters(parsed: &serde_json::Value) -> bool {
    if parsed["supported"] != json!(true) {
        return false;
    }
    parsed
        .get("raw")
        .and_then(|v| v.as_object())
        .is_some_and(|obj| obj.values().any(|v| v.is_number()))
}

/// 决定 POSIX 探针返回 `supported: false` 时是否需要执行 Windows fallback，以及 fallback 失败时的处理策略。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MonitorFallbackAction {
    /// Windows fallback 成功解析出受支持的指标，切换为 Windows 探针。
    SwitchToWindows,
    /// Windows fallback 正常返回（退出码为 0）但仍不支持（非 Linux/Darwin/Windows），可诚实上报 `supported: false`。
    ConfirmedUnsupported,
    /// Windows fallback 执行超时/失败或非零退出码且无有效指标：按瞬时故障处理（累加退避、仅推延迟、不伪造 `supported: false`）。
    TransientFailure,
}

pub(crate) fn classify_windows_fallback(
    win_res: Result<(i64, &serde_json::Value), ()>,
    fail_streak: u32,
) -> MonitorFallbackAction {
    match win_res {
        Ok((_, win_parsed)) if win_parsed["supported"] == json!(true) => {
            MonitorFallbackAction::SwitchToWindows
        }
        // POSIX 主机无 powershell（127/126）或明确以 0 退出返回不支持，立即落入不支持终态，绝不无限重试。
        Ok((code, _)) if code == 0 || code == 126 || code == 127 => {
            MonitorFallbackAction::ConfirmedUnsupported
        }
        // 其余非零退出码在初次探测阶段最多按瞬时失败宽容 2 次，持续失败后落入不支持终态。
        Ok((_, _)) if fail_streak < 2 => MonitorFallbackAction::TransientFailure,
        Ok((_, _)) => MonitorFallbackAction::ConfirmedUnsupported,
        // 超时 / 通道错误始终按瞬时故障退避重试。
        Err(()) => MonitorFallbackAction::TransientFailure,
    }
}

/// 已识别为 Windows 主机后的常规轮询：若 PowerShell 非零退出且未解析出有效指标，按瞬时探针故障重试而非降级为不支持。
pub(crate) fn is_windows_probe_transient_failure(
    use_win_probe: bool,
    exit_code: i64,
    parsed: &serde_json::Value,
) -> bool {
    use_win_probe && exit_code != 0 && parsed["supported"] == json!(false)
}

/// 监控循环的 Windows 探针回退状态机：
/// - `use_win_probe = true`：已确认远端为 Windows 主机，后续直接运行 `WIN_PROBE`；
/// - `win_fallback_exhausted = true`：已确认远端不支持（例如无 PowerShell 的非 Linux/macOS POSIX 主机或已耗尽重试上限），
///   后续轮询不再重复尝试 `WIN_PROBE`，避免每轮重启重试周期。
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) struct MonitorFallbackState {
    pub(crate) use_win_probe: bool,
    pub(crate) win_fallback_exhausted: bool,
}

impl MonitorFallbackState {
    pub(crate) fn should_try_windows_fallback(&self, parsed: &serde_json::Value) -> bool {
        parsed["supported"] == json!(false) && !self.use_win_probe && !self.win_fallback_exhausted
    }

    pub(crate) fn record_fallback_result(
        &mut self,
        win_res: Result<(i64, &serde_json::Value), ()>,
        fail_streak: u32,
    ) -> MonitorFallbackAction {
        let action = classify_windows_fallback(win_res, fail_streak);
        match action {
            MonitorFallbackAction::SwitchToWindows => {
                self.use_win_probe = true;
            }
            MonitorFallbackAction::ConfirmedUnsupported => {
                self.win_fallback_exhausted = true;
            }
            MonitorFallbackAction::TransientFailure => {}
        }
        action
    }
}

/// 监控延迟状态跟踪器：
/// - 偶发 1 次测不到时沿用上次成功 RTT，避免状态栏闪烁；
/// - 连续 >= 2 次失败立即清空，诚实呈现 "–" 而不是永久卡死旧延迟；
/// - `ping_disabled`（MaxSessions 退让）立清旧值，不伪装仍在探测。
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) struct MonitorLatencyTracker {
    last: Option<u64>,
    miss_streak: u32,
}

impl MonitorLatencyTracker {
    pub(crate) fn update(&mut self, res: Result<u64, String>) -> Option<u64> {
        match res {
            Ok(ms) => {
                self.last = Some(ms);
                self.miss_streak = 0;
                Some(ms)
            }
            Err(e) if e == crate::ssh::SshService::PING_DISABLED_MSG => {
                self.last = None;
                self.miss_streak = 0;
                None
            }
            Err(_) => {
                self.miss_streak = self.miss_streak.saturating_add(1);
                if self.miss_streak <= 1 {
                    self.last
                } else {
                    self.last = None;
                    None
                }
            }
        }
    }

    pub(crate) fn last_rtt_ms(&self) -> Option<u64> {
        self.last
    }
}

fn monitor_bg_override_secs() -> Option<u64> {
    std::env::var("NEBULA_MONITOR_BG_INTERVAL_SECS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .map(|s| s.clamp(1, 300))
}

/// 按前端焦点与目标操作系统计算当前轮的 `(采样间隔, 单次探测超时)`。
pub(crate) fn monitor_schedule_for(
    focus: &ssh::MonitorFocus,
    session_id: &str,
    use_win_probe: bool,
    bg_override_secs: Option<u64>,
) -> (std::time::Duration, std::time::Duration) {
    let timeout = std::time::Duration::from_secs(if use_win_probe {
        MONITOR_WIN_TIMEOUT_SECS
    } else {
        MONITOR_POSIX_TIMEOUT_SECS
    });
    let is_active = !focus.configured || focus.active_session_id.as_deref() == Some(session_id);
    let secs = if is_active {
        if use_win_probe {
            MONITOR_WIN_ACTIVE_INTERVAL_SECS
        } else {
            MONITOR_ACTIVE_INTERVAL_SECS
        }
    } else if focus.drawer_open {
        let base = if use_win_probe {
            MONITOR_WIN_DRAWER_BG_INTERVAL_SECS
        } else {
            MONITOR_DRAWER_BG_INTERVAL_SECS
        };
        bg_override_secs.map(|v| v.min(base)).unwrap_or(base)
    } else {
        bg_override_secs.unwrap_or(MONITOR_HIDDEN_BG_INTERVAL_SECS)
    };
    (std::time::Duration::from_secs(secs), timeout)
}

/// 等待直到本轮采样到期；若期间用户切换活动标签或展开监控抽屉导致本会话目标间隔缩短且已到期，
/// 或本会话刚从后台晋升为当前活动焦点（且距上次尝试 >= 1s），立即结束等待补采一帧；
/// 若会话在等待/退避期间断开，`session.wait_dead()` 立即唤醒并返回 `None` 零延迟退出。
async fn wait_next_monitor_tick(
    ssh: &crate::ssh::SshService,
    session: &ssh::Session,
    session_id: &str,
    use_win_probe: bool,
    last_attempt_at: std::time::Instant,
    was_active: &mut bool,
    backoff_override: Option<std::time::Duration>,
) -> Option<std::time::Duration> {
    let notify = ssh.monitor_focus_notify();
    loop {
        if !session.is_transport_alive() {
            return None;
        }
        let focus = ssh.monitor_focus();
        let is_active = !focus.configured || focus.active_session_id.as_deref() == Some(session_id);
        let promoted_to_active = !*was_active && is_active;
        *was_active = is_active;
        let (base_interval, timeout) = monitor_schedule_for(
            &focus,
            session_id,
            use_win_probe,
            monitor_bg_override_secs(),
        );
        let interval = backoff_override
            .map(|b| b.max(base_interval))
            .unwrap_or(base_interval);
        let elapsed = last_attempt_at.elapsed();
        if elapsed >= interval
            || (promoted_to_active && elapsed >= std::time::Duration::from_secs(1))
        {
            return Some(timeout);
        }
        let remain = interval - elapsed;
        let notified = notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        // 注册后再核一次焦点，防止通知落在取焦点与 enable 之间丢失。
        if ssh.monitor_focus() != focus {
            continue;
        }
        tokio::select! {
            biased;
            _ = session.wait_dead() => return None,
            _ = notified => {}
            _ = tokio::time::sleep(remain) => return Some(timeout),
        }
    }
}

// 监控任务管理(随连接启停,按焦点/抽屉显隐分级调频)
impl AppState {
    pub fn start_monitor<R: tauri::Runtime>(&self, app: &tauri::AppHandle<R>, session_id: &str)
    where
        R: 'static,
    {
        self.start_monitor_for_session(app, session_id, None, None);
    }

    pub fn start_monitor_for_session<R: tauri::Runtime>(
        &self,
        app: &tauri::AppHandle<R>,
        session_id: &str,
        session_epoch: Option<u64>,
        connection_epoch: Option<u64>,
    ) where
        R: 'static,
    {
        // 先回收同 sessionId 的旧任务:tokio 的 JoinHandle drop 只解绑、不取消,
        // 直接覆盖会让自动重连路径上每次重连都多留一个探测循环(实测重连 3 次
        // 后并发探测速率变成 4 倍)。
        self.stop_monitor(session_id);
        let app = app.clone();
        let ssh = self.ssh.clone();
        let sid = session_id.to_string();
        let handle = tauri::async_runtime::spawn(async move {
            let mut prev: Option<serde_json::Value> = None;
            // Windows PowerShell 回退状态机（POSIX 不支持时有界尝试，确认不支持后粘性锁死不再反复重试）
            let mut fallback_state = MonitorFallbackState::default();
            let mut latency_tracker = MonitorLatencyTracker::default();
            // 区分「上次成功采样时刻(算真实 counter 差分间隔)」与「上次探测尝试时刻(算轮询/退避调度)」：
            // 瞬时超时重试不污染 prev 差分窗口，也不会因不更新尝试时刻而忙循环。
            let mut last_sample_at: Option<std::time::Instant> = None;
            let mut last_attempt_at = std::time::Instant::now();
            let mut exec_fail_streak: u32 = 0;
            let mut was_active = {
                let f = ssh.monitor_focus();
                !f.configured || f.active_session_id.as_deref() == Some(sid.as_str())
            };
            loop {
                let Some(session) = ssh.monitor_session(&sid, session_epoch).await else {
                    break;
                };
                let backoff_override =
                    (exec_fail_streak > 0).then(|| monitor_exec_backoff(exec_fail_streak));
                let Some(base_timeout) = wait_next_monitor_tick(
                    &ssh,
                    &session,
                    &sid,
                    fallback_state.use_win_probe,
                    last_attempt_at,
                    &mut was_active,
                    backoff_override,
                )
                .await
                else {
                    break;
                };
                if !monitor_epoch_alive(&ssh, &sid, session_epoch).await {
                    break;
                }
                // 连接延迟:常驻回显通道上的一次往返 —— 与用户敲命令感知到的
                // 网络延迟同量级。按 session_epoch 绑定代次，顺序在 exec 之前执行，避免争抢 MaxSessions。
                let lat_res = match session_epoch {
                    Some(epoch) => ssh.probe_latency_for_epoch(&sid, epoch).await,
                    None => ssh.probe_latency(&sid).await,
                };
                let latency_ms = latency_tracker.update(lat_res);
                let probe_timeout = scale_monitor_probe_timeout(
                    base_timeout,
                    latency_tracker.last_rtt_ms(),
                    exec_fail_streak,
                    fallback_state.use_win_probe,
                );
                let probe_cmd = if fallback_state.use_win_probe {
                    crate::monitor::win_probe_cmd()
                } else {
                    crate::monitor::PROBE
                };
                let exec_res = match session_epoch {
                    Some(epoch) => {
                        ssh.exec_timeout_for_epoch(&sid, epoch, probe_cmd, probe_timeout)
                            .await
                    }
                    None => ssh.exec_timeout(&sid, probe_cmd, probe_timeout).await,
                };
                let probe_done_at = std::time::Instant::now();
                last_attempt_at = probe_done_at;
                let (exec_exit_code, r) = match exec_res {
                    Ok(pair) => pair,
                    Err(_) => {
                        if !monitor_epoch_alive(&ssh, &sid, session_epoch).await {
                            break;
                        }
                        exec_fail_streak = exec_fail_streak.saturating_add(1);
                        // 仅推送 ssh:latency 更新实时 RTT/清空过期值，绝不发空 cpuPct 的 ssh:metrics
                        // 以防前端 recordSessionMetrics 写入假 0% 采样点。
                        crate::events::emit_evt(
                            &app,
                            "ssh:latency",
                            build_latency_payload(
                                &sid,
                                latency_ms,
                                session_epoch,
                                connection_epoch,
                            ),
                        );
                        continue;
                    }
                };
                let interval_sec = compute_monitor_interval_sec(
                    last_sample_at.map(|t| probe_done_at.saturating_duration_since(t)),
                );
                let mut parsed = crate::monitor::parse_proc(&r, prev.as_ref(), interval_sec);
                let mut sample_at = probe_done_at;
                if is_windows_probe_transient_failure(
                    fallback_state.use_win_probe,
                    exec_exit_code,
                    &parsed,
                ) {
                    if !monitor_epoch_alive(&ssh, &sid, session_epoch).await {
                        break;
                    }
                    exec_fail_streak = exec_fail_streak.saturating_add(1);
                    crate::events::emit_evt(
                        &app,
                        "ssh:latency",
                        build_latency_payload(&sid, latency_ms, session_epoch, connection_epoch),
                    );
                    continue;
                }
                if fallback_state.should_try_windows_fallback(&parsed) {
                    // POSIX 探针未识别出 Linux/Darwin，尝试 Windows PowerShell CIM 探针（沿用真实失败次数放宽超时）
                    let win_timeout = scale_monitor_probe_timeout(
                        std::time::Duration::from_secs(MONITOR_WIN_TIMEOUT_SECS),
                        latency_tracker.last_rtt_ms(),
                        exec_fail_streak,
                        true,
                    );
                    let win_res = match session_epoch {
                        Some(epoch) => {
                            ssh.exec_timeout_for_epoch(
                                &sid,
                                epoch,
                                crate::monitor::win_probe_cmd(),
                                win_timeout,
                            )
                            .await
                        }
                        None => {
                            ssh.exec_timeout(&sid, crate::monitor::win_probe_cmd(), win_timeout)
                                .await
                        }
                    };
                    let win_done_at = std::time::Instant::now();
                    last_attempt_at = win_done_at;
                    let win_parsed_opt = match win_res {
                        Ok((exit_code, win_out)) => {
                            let win_interval_sec = compute_monitor_interval_sec(
                                last_sample_at.map(|t| win_done_at.saturating_duration_since(t)),
                            );
                            Some((
                                exit_code,
                                crate::monitor::parse_proc(
                                    &win_out,
                                    prev.as_ref(),
                                    win_interval_sec,
                                ),
                            ))
                        }
                        Err(_) => None,
                    };
                    match fallback_state.record_fallback_result(
                        win_parsed_opt
                            .as_ref()
                            .map(|(code, val)| (*code, val))
                            .ok_or(()),
                        exec_fail_streak,
                    ) {
                        MonitorFallbackAction::SwitchToWindows => {
                            parsed = win_parsed_opt.unwrap().1;
                            sample_at = win_done_at;
                        }
                        MonitorFallbackAction::ConfirmedUnsupported => {}
                        MonitorFallbackAction::TransientFailure => {
                            // Windows PowerShell 超时/非零退出码/瞬时错误：不得落入 supported:false 终态，
                            // 保留/累加 fail_streak 并退避重试，同时上报最新延迟。
                            if !monitor_epoch_alive(&ssh, &sid, session_epoch).await {
                                break;
                            }
                            exec_fail_streak = exec_fail_streak.saturating_add(1);
                            crate::events::emit_evt(
                                &app,
                                "ssh:latency",
                                build_latency_payload(
                                    &sid,
                                    latency_ms,
                                    session_epoch,
                                    connection_epoch,
                                ),
                            );
                            continue;
                        }
                    }
                }
                // 推送前再核对代次:若本轮探测在途期间会话已断开或同 ID 重连换代,
                // 绝不把旧代采样推给前端。
                if !monitor_epoch_alive(&ssh, &sid, session_epoch).await {
                    break;
                }
                if parsed["supported"] == json!(false) {
                    // 非 Linux/Darwin/Windows 主机（远端已正常返回退出码 0 的非错误输出）:
                    // 资源面板切"不支持"终态，但连接是通的，不更新 prev / last_sample_at。
                    exec_fail_streak = 0;
                    crate::events::emit_evt(
                        &app,
                        "ssh:metrics",
                        build_metrics_payload(
                            &sid,
                            &parsed,
                            latency_ms,
                            session_epoch,
                            connection_epoch,
                        ),
                    );
                    continue;
                }
                exec_fail_streak = 0;
                // 仅在 raw 含至少一个有效数值计数器时更新 prev 与 last_sample_at，
                // 避免全 null 计数器（如 Windows 仅解析出内存但网卡/磁盘均失败）覆写上次有效基线。
                if should_advance_monitor_counters(&parsed) {
                    prev = Some(parsed["raw"].clone());
                    last_sample_at = Some(sample_at);
                }
                crate::events::emit_evt(
                    &app,
                    "ssh:metrics",
                    build_metrics_payload(
                        &sid,
                        &parsed,
                        latency_ms,
                        session_epoch,
                        connection_epoch,
                    ),
                );
            }
        });
        self.monitors
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(session_id.to_string(), handle);
    }

    pub fn stop_monitor(&self, session_id: &str) {
        if let Some(h) = self
            .monitors
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(session_id)
        {
            h.abort();
        }
        crate::monitor::clear_session_cache(&self.ssh, session_id);
    }
}
