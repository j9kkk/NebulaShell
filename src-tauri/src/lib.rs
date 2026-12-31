mod ai;
pub mod ai_exec_guard;
pub mod ai_threads;
mod ai_tools;
mod ai_wire;
mod bridge;
mod cloud;
pub mod commands;
pub mod config;
pub mod document_lease;
pub mod events;
pub mod forward;
pub mod host_io;
mod monitor;
pub mod rdp;
pub mod rdp_clipboard;
pub mod remote_frame;
pub mod session_log;
pub mod session_meta;
pub mod sftp;
pub mod signing;
pub mod ssh;
pub mod state;
mod term_text;
#[cfg(target_os = "macos")]
mod traffic_lights;
pub mod transfer;
pub mod updater;
pub mod vnc;
mod win32;

#[cfg(test)]
mod cloud_test;
#[cfg(test)]
mod host_io_test;
#[cfg(test)]
mod monitor_test;
#[cfg(test)]
mod rdp_test;
#[cfg(test)]
mod sftp_mock;
#[cfg(test)]
mod sftp_test;
#[cfg(test)]
mod signing_test;
#[cfg(test)]
mod ssh_test;
#[cfg(test)]
mod store_perf_test;
#[cfg(test)]
mod store_test;
#[cfg(test)]
mod vnc_test;

#[cfg(test)]
mod front_tests {
    use super::{FrontStep, FRONT_STEPS};

    /// 「前置全部窗口」的核心不是聚焦,而是先把最小化到 Dock 的窗口还原:
    /// tao 的 set_focus 对仍最小化的窗口直接返回(不 orderFront、不激活应用),
    /// 所以顺序一旦被改成 focus-first,功能就静默退化成「没反应」。
    #[test]
    fn bring_all_to_front_unminimizes_and_shows_before_focus() {
        assert_eq!(
            FRONT_STEPS,
            [FrontStep::Unminimize, FrontStep::Show, FrontStep::Focus]
        );
    }
}

#[cfg(test)]
mod close_tests {
    use super::{active_transfer_count, should_block_close};
    use serde_json::json;

    #[test]
    fn close_is_blocked_by_sessions_or_transfers_until_forced() {
        assert!(!should_block_close(false, 0, Some(0)), "空闲时直接关闭");
        assert!(
            should_block_close(false, 0, Some(2)),
            "有已建立的会话要确认"
        );
        assert!(
            should_block_close(false, 1, Some(0)),
            "有进行中的传输要确认"
        );
        assert!(
            should_block_close(false, 0, None),
            "会话表读不到时按有会话处理"
        );
        assert!(!should_block_close(true, 3, Some(4)), "确认退出后放行");
        assert!(!should_block_close(true, 0, None));
    }

    #[test]
    fn only_unfinished_transfers_count() {
        let list = vec![
            json!({ "stage": "running" }),
            json!({ "stage": "queued" }),
            json!({ "stage": "done" }),
            json!({ "stage": "failed" }),
            json!({ "stage": "cancelled" }),
            json!({ "stage": "interrupted" }),
            json!({ "stage": "partial" }),
            json!({ "stage": "done-partial" }),
        ];
        assert_eq!(active_transfer_count(&list), 2);
    }
}

#[cfg(test)]
mod test_mode_gating_tests {
    use super::{e2e_page_load_script, record_test_result, AppState};
    use crate::config::Store;
    use std::collections::HashMap;
    use std::sync::atomic::AtomicBool;
    use std::sync::{Arc, Mutex};

    fn state_with_test_mode(test_mode: bool) -> (AppState, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("nb-gate-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = Arc::new(Store::load_plain(dir.clone()));
        let remote_targets = crate::ssh::RemoteTargets::default();
        let ssh = Arc::new(crate::ssh::SshService::new(
            store.clone(),
            remote_targets.clone(),
        ));
        let state = AppState {
            store: store.clone(),
            ssh: ssh.clone(),
            rdp: crate::rdp::RdpService::new(store.clone(), ssh.clone()),
            vnc: crate::vnc::VncService::new(store.clone(), ssh.clone()),
            forwards: crate::forward::ForwardService::new(remote_targets),
            transfers: Arc::new(crate::transfer::TransferManager::new(
                ssh.clone(),
                dir.join("ledger"),
            )),
            transfer_aborts: Arc::new(Mutex::new(HashMap::new())),
            force_exit: AtomicBool::new(false),
            monitors: Mutex::new(HashMap::new()),
            logs: Mutex::new(HashMap::new()),
            log_hosts: Mutex::new(HashMap::new()),
            ai_aborts: Arc::new(Mutex::new(HashMap::new())),
            batch_aborts: Arc::new(Mutex::new(HashMap::new())),
            test_results: Arc::new(Mutex::new(HashMap::new())),
            test_mode,
            ai_threads: Arc::new(crate::ai_threads::AiThreads::load(dir.join("threads"))),
            updater: Default::default(),
        };
        (state, dir)
    }

    #[test]
    fn nebula_test_result_is_rejected_outside_test_mode() {
        let (prod, dir_prod) = state_with_test_mode(false);
        let err = record_test_result(&prod, "e1".into(), "ok".into())
            .expect_err("非测试模式必须拒绝 nebula_test_result");
        assert_eq!(err, "仅测试模式可用");
        assert!(
            prod.test_results.lock().unwrap().is_empty(),
            "被拒绝后不得写入 test_results"
        );
        std::fs::remove_dir_all(&dir_prod).ok();

        let (test, dir_test) = state_with_test_mode(true);
        record_test_result(&test, "e2".into(), "42".into()).expect("测试模式应放行");
        assert_eq!(
            test.test_results
                .lock()
                .unwrap()
                .get("e2")
                .map(String::as_str),
            Some("42")
        );
        std::fs::remove_dir_all(&dir_test).ok();
    }

    #[test]
    fn e2e_page_load_injection_requires_test_mode() {
        assert!(
            e2e_page_load_script(false).is_none(),
            "非测试模式不得注入 window.__NB_E2E__"
        );
        let script = e2e_page_load_script(true).expect("测试模式应返回注入脚本");
        assert!(script.contains("window.__NB_E2E__ = true"));
        assert!(script.contains("nebula:e2e-enable"));
    }
}

use serde_json::json;
use state::AppState;
use std::collections::HashMap;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let test_mode = std::env::var("NEBULA_TEST")
        .map(|v| v == "1")
        .unwrap_or(false);
    let data_dir = match std::env::var("NEBULA_USER_DATA") {
        Ok(p) => std::path::PathBuf::from(p),
        Err(_) => dirs::data_dir()
            .unwrap_or_else(std::path::PathBuf::new)
            .join("NebulaShell"),
    };
    let store = Arc::new(config::Store::load(data_dir.clone()));
    let ai_threads = Arc::new(ai_threads::AiThreads::load(data_dir.clone()));
    let remote_targets = ssh::RemoteTargets::default();
    let ssh = Arc::new(ssh::SshService::new(store.clone(), remote_targets.clone()));
    let rdp = rdp::RdpService::new(store.clone(), ssh.clone());
    let vnc = vnc::VncService::new(store.clone(), ssh.clone());
    let test_results: Arc<Mutex<HashMap<String, String>>> = Arc::new(Mutex::new(HashMap::new()));

    let state = AppState {
        store: store.clone(),
        ssh: ssh.clone(),
        rdp: rdp.clone(),
        vnc: vnc.clone(),
        forwards: forward::ForwardService::new(remote_targets),
        transfers: Arc::new(transfer::TransferManager::new(
            ssh.clone(),
            data_dir.clone(),
        )),
        transfer_aborts: Arc::new(Mutex::new(HashMap::new())),
        force_exit: AtomicBool::new(false),
        monitors: Mutex::new(HashMap::new()),
        logs: Mutex::new(HashMap::new()),
        log_hosts: Mutex::new(HashMap::new()),
        ai_aborts: Arc::new(Mutex::new(HashMap::new())),
        batch_aborts: Arc::new(Mutex::new(HashMap::new())),
        test_results: test_results.clone(),
        test_mode,
        ai_threads: ai_threads.clone(),
        updater: updater::UpdaterState::default(),
    };

    // 自动升级插件只在编译期配置带有效 pubkey 时注册:主配置里没有 plugins.updater,
    // 而插件初始化会反序列化自己的配置(Config.pubkey 必填),无条件注册会让本地
    // build / tauri dev 直接起不来。发布构建由 `--config src-tauri/tauri.release.conf.json`
    // 经 TAURI_CONFIG 合并进 Context,这里读到的就是同一份合并结果。
    let context = tauri::generate_context!();
    let mut builder = tauri::Builder::default();
    if updater::enabled_for(context.config()) {
        builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    }

    builder
        .manage(state)
        .invoke_handler(tauri::generate_handler![
            nebula_invoke,
            nebula_test_result,
            nebula_test_pin_window,
            nebula_set_appearance,
            nebula_bring_all_windows_to_front
        ])
        // 关窗即退出(应用只有一个窗口):有已建立的会话或未完成的传输时拦截,
        // emit 询问事件,由前端确认底座决定(app:exit 置 force_exit 后放行)。
        // ⌘Q、⇧⌘W(自定义菜单项走窗口 close)、红灯、窗口 ✕、Alt+F4 都汇到这里。
        .on_window_event(|window, event| {
            // AppKit 在缩放、进出全屏、切换前后台、换屏时会重排标题栏,红绿灯回到系统默认位置
            #[cfg(target_os = "macos")]
            if matches!(
                event,
                tauri::WindowEvent::Resized(_)
                    | tauri::WindowEvent::Focused(_)
                    | tauri::WindowEvent::ScaleFactorChanged { .. }
                    | tauri::WindowEvent::ThemeChanged(_)
            ) {
                if let Some(webview_window) = window.app_handle().get_webview_window(window.label())
                {
                    traffic_lights::place(&webview_window);
                }
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let Some(state) = window.app_handle().try_state::<AppState>() else {
                    return;
                };
                let force = state.force_exit.load(std::sync::atomic::Ordering::SeqCst);
                let transfers = active_transfer_count(&state.transfers.list());
                // 窗口事件回调是同步的:会话表是 tokio 锁,只能 try_lock;
                // 锁正忙按"有会话"处理(None),宁可多问一次也不静默断开
                let sessions = state
                    .ssh
                    .sessions
                    .try_lock()
                    .ok()
                    .map(|m| m.len())
                    .map(|n| n + state.rdp.active_sessions() + state.vnc.active_sessions());
                if should_block_close(force, transfers, sessions) {
                    api.prevent_close();
                    events::emit_evt(
                        window.app_handle(),
                        "app:closeRequest",
                        json!({
                            "count": transfers,
                            "transfers": transfers,
                            "sessions": sessions.map(|n| n as i64).unwrap_or(-1),
                        }),
                    );
                }
            }
        })
        .setup(move |app| {
            let handle = app.handle().clone();
            // 主文档身份租约:配置里的主窗口 create=false,由 assemble_main_window 先装
            // on_navigation / on_web_resource_request 再 build —— 首载响应同样受租约约束
            // (不能等窗口建好再装钩,那样首载文档拿不到凭据)。
            let lease = Arc::new(document_lease::DocumentLease::new());
            app.manage(lease.clone());
            // 主文档换代/销毁 → 同步撤销该视图代次的 AI 连接 + 异步元数据收口。
            crate::state::install_document_reclaimer(&handle, &lease);
            document_lease::assemble_main_window(app, &lease, test_mode)?;
            if test_mode {
                // 测试桥:HTTP eval 通道 + 端口写文件
                let port_file = std::env::var("NEBULA_TEST_BRIDGE_FILE")
                    .unwrap_or_else(|_| "/tmp/nebula-bridge.port".to_string());
                let app_handle = handle.clone();
                let results = test_results.clone();
                tauri::async_runtime::spawn(async move {
                    bridge::start_bridge(app_handle, port_file, results).await;
                });
            }
            // 配置去抖落盘:高频小写入(命令历史)只在脏位置位时按周期合并写盘,
            // 避免每敲一条命令就重写整份配置(含加密凭据)。
            // AI 会话历史独立文件同周期刷盘(ai-threads.json),两者互不牵连。
            let flush_store = store.clone();
            let flush_threads = ai_threads.clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                    flush_store.flush_if_dirty_async().await;
                    flush_threads.flush_if_dirty_async().await;
                }
            });
            #[cfg(target_os = "macos")]
            if let Some(main) = handle.get_webview_window("main") {
                traffic_lights::place(&main);
            }
            void(&handle);
            Ok(())
        })
        .on_page_load(move |webview, payload| {
            if payload.event() == tauri::webview::PageLoadEvent::Finished {
                eprintln!(
                    "[page] loaded: {}",
                    webview.url().map(|u| u.to_string()).unwrap_or_default()
                );
                if let Some(script) = e2e_page_load_script(test_mode) {
                    webview.eval(script).ok();
                }
            }
        })
        .build(context)
        .expect("error while building tauri application")
        .run(|app, event| match event {
            // 退出前把未落盘的配置写回,避免去抖窗口内的最后一次变更丢失
            tauri::RunEvent::ExitRequested { .. } => {
                if let Some(state) = app.try_state::<AppState>() {
                    stop_session_logs(&state);
                    // RDP / VNC 会话没有 SSH 那样的优雅关闭路径,退出前统一发断开信号
                    tauri::async_runtime::block_on(state.rdp.disconnect_all());
                    tauri::async_runtime::block_on(state.vnc.disconnect_all());
                    state.store.flush_now();
                    // AI 会话历史独立文件:退出前无条件写一次,避免去抖窗口内丢失
                    state.ai_threads.flush_now();
                }
            }
            // macOS 的 ⌘Q(默认菜单)、Dock 退出、注销不经 ExitRequested,直接以
            // Exit 收尾(tao 没有实现 applicationShouldTerminate)。这里再收一次尾:
            // 日志已在上一步排空则为空操作,配置只在仍有脏数据时写盘。
            tauri::RunEvent::Exit => {
                if let Some(state) = app.try_state::<AppState>() {
                    stop_session_logs(&state);
                    state.store.flush_if_dirty();
                    state.ai_threads.flush_if_dirty();
                }
            }
            _ => {}
        });
}

/// 停止全部会话日志并等待写线程排空队列。可重复调用:日志表取空后再调用为空操作。
pub(crate) fn stop_session_logs(state: &AppState) {
    let logs: Vec<_> = state
        .logs
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .drain()
        .map(|(_, log)| log)
        .collect();
    for log in logs {
        if let Err(error) = log.stop("应用退出") {
            eprintln!("[log] {}: {}", log.file.display(), error);
        }
    }
}

/// 未结束的传输任务数(终态之外的都算进行中)。
pub(crate) fn active_transfer_count(list: &[serde_json::Value]) -> usize {
    list.iter()
        .filter(|t| {
            !matches!(
                t["stage"].as_str().unwrap_or(""),
                "done" | "done-partial" | "partial" | "failed" | "cancelled" | "interrupted"
            )
        })
        .count()
}

/// 关闭是否需要先确认:用户已确认退出(force_exit)时放行;否则有进行中的
/// 传输,或有已建立的会话(sessions 为 None 表示读不到,按有会话处理)就拦截。
/// 自动升级的下载(Windows)与重启复用同一函数 —— 只有一套"不能静默退出"的语义。
pub(crate) fn should_block_close(
    force_exit: bool,
    transfers: usize,
    sessions: Option<usize>,
) -> bool {
    let has_sessions = match sessions {
        Some(n) => n > 0,
        None => true,
    };
    !force_exit && (transfers > 0 || has_sessions)
}

fn void<T>(_: T) {}

/// 仅测试模式在页面加载完成回调中执行的兜底脚本：
/// 配合主窗口的 `initialization_script`，非测试模式返回 `None`（绝不向生产页面注入 E2E 标记）。
pub(crate) fn e2e_page_load_script(test_mode: bool) -> Option<&'static str> {
    if test_mode {
        Some("window.__NB_E2E__ = true; window.dispatchEvent(new Event('nebula:e2e-enable')); 0")
    } else {
        None
    }
}

/// 仅测试模式：记录测试桥 eval 回传结果，非测试模式拒绝执行（与 `nebula_test_pin_window` 一致）。
pub(crate) fn record_test_result(
    state: &AppState,
    id: String,
    value: String,
) -> Result<(), String> {
    if !state.test_mode {
        return Err("仅测试模式可用".into());
    }
    state.test_results.lock().unwrap().insert(id, value);
    Ok(())
}

#[tauri::command]
fn nebula_test_result(
    state: tauri::State<'_, AppState>,
    id: String,
    value: String,
) -> Result<(), String> {
    record_test_result(state.inner(), id, value)
}

/// 仅测试模式:主窗口设为"所有 Space 可见"并聚焦。
/// e2e 从后台会话拉起被测实例时,宿主的全屏应用会占住当前 Space,窗口被压在
/// 其它 Space 上(AX `set frontmost` 静默失效,visibilityState 恒为 hidden)
/// —— 窗口跟随所有 Space 后任何桌面状态下可见。独立 command(不进
/// nebula_invoke 的巨型 match):那个 match 里出现新的窗口 drop glue 会把
/// objc2 类型求解推过 trait 递归上限(E0275)。
#[tauri::command]
fn nebula_test_pin_window(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    if !state.test_mode {
        return Err("仅测试模式可用".into());
    }
    let win = app
        .get_webview_window("main")
        .ok_or_else(|| "主窗口不存在".to_string())?;
    let _ = win.set_visible_on_all_workspaces(true);
    let _ = win.show();
    let _ = win.unminimize();
    let _ = win.set_focus();
    Ok(())
}

/// 前置全部窗口的动作序列(顺序即功能):还原 → 显示 → 聚焦。
///
/// AppKit 的 `arrangeInFront:`(muda 的 BringAllToFront 预定义项)只重排已经可见的
/// 窗口,最小化到 Dock 的窗口原样留在 Dock —— 用户点完菜单看不到任何反应。
/// 顺序不能反:tao 的 `set_focus` 只在窗口「未最小化且可见」时才
/// `makeKeyAndOrderFront` + `NSApp.activateIgnoringOtherApps(true)`
/// (tao window_delegate.rs),对仍最小化的窗口直接跳过,连应用都不会激活。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FrontStep {
    Unminimize,
    Show,
    Focus,
}

pub(crate) const FRONT_STEPS: [FrontStep; 3] =
    [FrontStep::Unminimize, FrontStep::Show, FrontStep::Focus];

/// 还原并前置全部应用窗口(菜单栏「视图 › 前置全部窗口」)。
///
/// 独立 command(不进 nebula_invoke 的巨型 match):那个 match 里出现新的窗口
/// drop glue 会把 objc2 类型求解推过 trait 递归上限(E0275),见 nebula_test_pin_window。
#[tauri::command]
fn nebula_bring_all_windows_to_front(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    use tauri::Manager;
    let windows: Vec<tauri::WebviewWindow> = app.webview_windows().into_values().collect();
    if windows.is_empty() {
        return Err("没有可前置的窗口".into());
    }
    let count = windows.len();
    // 按步骤整体推进(先把所有窗口还原,再统一显示,最后统一聚焦):同一批窗口的
    // 处理顺序与 FRONT_STEPS 一致,任一步都不依赖前一个窗口的完成状态。
    for step in FRONT_STEPS {
        for win in &windows {
            match step {
                FrontStep::Unminimize => {
                    let _ = win.unminimize();
                }
                FrontStep::Show => {
                    let _ = win.show();
                }
                FrontStep::Focus => {
                    let _ = win.set_focus();
                }
            }
        }
    }
    // 从 Dock 还原后要保留常规应用形态(菜单栏与前台资格),否则停留在 accessory 策略下
    // 窗口会浮到前台但没有菜单栏。
    #[cfg(target_os = "macos")]
    {
        let _ = app.set_activation_policy(tauri::ActivationPolicy::Regular);
    }
    Ok(serde_json::json!({ "count": count }))
}

/// 原生外观跟随应用主题(theme.js 的 applyTheme 调用)。
/// macOS 同步 Aqua/DarkAqua 并重摆红绿灯;Windows 同步 tao 主题、WebView2 底色与
/// DWM 暗色/边框色,防止亮色主题下左右底缘残留系统暗色黑边。
#[tauri::command]
fn nebula_set_appearance(window: tauri::WebviewWindow, theme: String) -> Result<(), String> {
    win32::sync_window_appearance(&window, &theme)
}

#[tauri::command]
async fn nebula_invoke(
    app: tauri::AppHandle,
    webview: tauri::Webview,
    state: tauri::State<'_, AppState>,
    lease: tauri::State<'_, Arc<document_lease::DocumentLease>>,
    channel: String,
    payload: serde_json::Value,
    page_nonce: Option<String>,
) -> Result<serde_json::Value, String> {
    let channel = channel.replace("__", ":");
    // 只有 AiLink 建连/断开需要主文档身份：缺证/失效 → 有界失败信封（不建连、不等待）；
    // 其它通道不查租约、不等。过时文档（旧页零前置 IPC 迟到抵达）在这里被拒。
    let page = match commands::authorize_page(
        lease.inner(),
        webview.label(),
        page_nonce.as_deref(),
        &channel,
        &payload,
    ) {
        Ok(page) => page,
        Err(err) => {
            return Ok(json!({
                "ok": false,
                "error": format!("{} ({})", err.message(), err.code()),
            }));
        }
    };
    commands::nebula_invoke(app, state, channel, payload, page).await
}

async fn monitor_epoch_alive(
    ssh: &ssh::SshService,
    sid: &str,
    expected_epoch: Option<u64>,
) -> bool {
    let sessions = ssh.sessions.lock().await;
    match sessions.get(sid) {
        Some(s) if s.is_transport_alive() => expected_epoch.is_none_or(|e| s.epoch == e),
        _ => false,
    }
}

fn build_metrics_payload(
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
            Err(e) if e == ssh::SshService::PING_DISABLED_MSG => {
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
    ssh: &ssh::SshService,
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
                    monitor::win_probe_cmd()
                } else {
                    monitor::PROBE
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
                        events::emit_evt(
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
                let mut parsed = monitor::parse_proc(&r, prev.as_ref(), interval_sec);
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
                    events::emit_evt(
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
                            ssh.exec_timeout_for_epoch(&sid, epoch, monitor::win_probe_cmd(), win_timeout)
                                .await
                        }
                        None => {
                            ssh.exec_timeout(&sid, monitor::win_probe_cmd(), win_timeout)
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
                                monitor::parse_proc(&win_out, prev.as_ref(), win_interval_sec),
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
                            events::emit_evt(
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
                    events::emit_evt(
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
                events::emit_evt(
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
            .unwrap()
            .insert(session_id.to_string(), handle);
    }

    pub fn stop_monitor(&self, session_id: &str) {
        if let Some(h) = self.monitors.lock().unwrap().remove(session_id) {
            h.abort();
        }
        crate::monitor::clear_session_cache(&self.ssh, session_id);
    }
}

#[cfg(test)]
mod monitor_payload_tests {
    use super::build_metrics_payload;
    use serde_json::json;

    #[test]
    fn metrics_payload_tags_session_and_connection_epochs_when_present() {
        let supported = json!({
            "supported": true,
            "os": "linux",
            "cpuPct": 12.5,
            "memPct": 45.0,
            "memUsedMB": 2048,
            "memTotalMB": 4096,
            "rxBps": 1024.0,
            "txBps": 512.0,
            "diskPct": 50.0,
            "diskUsedGB": 50.0,
            "diskTotalGB": 100.0,
            "diskReadBps": 0.0,
            "diskWriteBps": 0.0,
            "drives": [],
        });
        let tagged = build_metrics_payload("s1", &supported, Some(23), Some(101), Some(3));
        assert_eq!(tagged["sessionId"], json!("s1"));
        assert_eq!(tagged["supported"], json!(true));
        assert_eq!(tagged["epoch"], json!(101));
        assert_eq!(tagged["connectionEpoch"], json!(3));
        assert_eq!(tagged["latencyMs"], json!(23));

        let unsupported = json!({ "supported": false });
        let tagged_unsup = build_metrics_payload("s1", &unsupported, Some(40), Some(102), Some(5));
        assert_eq!(tagged_unsup["supported"], json!(false));
        assert_eq!(tagged_unsup["epoch"], json!(102));
        assert_eq!(tagged_unsup["connectionEpoch"], json!(5));
        assert_eq!(tagged_unsup["latencyMs"], json!(40));

        let untagged = build_metrics_payload("s1", &supported, None, None, None);
        assert!(untagged.get("epoch").is_none());
        assert!(untagged.get("connectionEpoch").is_none());
    }

    #[test]
    fn monitor_schedule_scales_by_focus_drawer_and_os() {
        use super::{monitor_schedule_for, ssh::MonitorFocus};
        use std::time::Duration;

        // 未收到前端焦点同步前保持默认 3s 活动语义（兼容纯后端测试与旧前端）
        let unconfigured = MonitorFocus::default();
        assert_eq!(
            monitor_schedule_for(&unconfigured, "s1", false, None),
            (Duration::from_secs(3), Duration::from_secs(6))
        );
        // Windows 活动会话放宽至 12s / 10s 超时，避免每 3s 冷启 PowerShell
        assert_eq!(
            monitor_schedule_for(&unconfigured, "s1", true, None),
            (Duration::from_secs(12), Duration::from_secs(10))
        );

        // 抽屉关闭：活动会话 3s，后台会话降频至 30s（10x 节省）
        let hidden = MonitorFocus {
            active_session_id: Some("s1".into()),
            drawer_open: false,
            configured: true,
        };
        assert_eq!(
            monitor_schedule_for(&hidden, "s1", false, None),
            (Duration::from_secs(3), Duration::from_secs(6))
        );
        assert_eq!(
            monitor_schedule_for(&hidden, "s2", false, None),
            (Duration::from_secs(30), Duration::from_secs(6))
        );
        // 回滚开关 NEBULA_MONITOR_BG_INTERVAL_SECS=3 可一键回退
        assert_eq!(
            monitor_schedule_for(&hidden, "s2", false, Some(3)),
            (Duration::from_secs(3), Duration::from_secs(6))
        );

        // 抽屉展开：后台 POSIX 10s / Windows 15s
        let open = MonitorFocus {
            active_session_id: Some("s1".into()),
            drawer_open: true,
            configured: true,
        };
        assert_eq!(
            monitor_schedule_for(&open, "s2", false, None),
            (Duration::from_secs(10), Duration::from_secs(6))
        );
        assert_eq!(
            monitor_schedule_for(&open, "s2", true, None),
            (Duration::from_secs(15), Duration::from_secs(10))
        );
    }

    #[test]
    fn scale_monitor_probe_timeout_adapts_to_high_rtt_and_failures() {
        use super::scale_monitor_probe_timeout;
        use std::time::Duration;

        let posix_base = Duration::from_secs(6);
        let win_base = Duration::from_secs(10);

        // 低 RTT 保持基线 6s
        assert_eq!(
            scale_monitor_probe_timeout(posix_base, Some(50), 0, false),
            Duration::from_secs(6)
        );
        // ~549ms RTT 放宽至 549 * 8 + 4000 = 8392ms
        assert_eq!(
            scale_monitor_probe_timeout(posix_base, Some(549), 0, false),
            Duration::from_millis(8_392)
        );
        // 1200ms RTT -> 13.6s，未超 POSIX 15s 上限
        assert_eq!(
            scale_monitor_probe_timeout(posix_base, Some(1_200), 0, false),
            Duration::from_millis(13_600)
        );
        // 失败重试额外 +3s 且封顶于 POSIX 15s / Windows 18s
        assert_eq!(
            scale_monitor_probe_timeout(posix_base, Some(1_200), 1, false),
            Duration::from_secs(15)
        );
        assert_eq!(
            scale_monitor_probe_timeout(win_base, Some(1_500), 2, true),
            Duration::from_secs(18)
        );
        // 无 RTT 样本时失败重试也放宽 +3s
        assert_eq!(
            scale_monitor_probe_timeout(posix_base, None, 1, false),
            Duration::from_secs(9)
        );
    }

    #[test]
    fn monitor_latency_tracker_tolerates_one_miss_and_clears_on_two_or_disabled() {
        use super::{ssh::SshService, MonitorLatencyTracker};

        let mut tracker = MonitorLatencyTracker::default();
        assert_eq!(tracker.update(Ok(549)), Some(549));
        assert_eq!(tracker.last_rtt_ms(), Some(549));

        // 偶发 1 次失败宽容沿用上次 RTT
        assert_eq!(tracker.update(Err("timeout".into())), Some(549));
        assert_eq!(tracker.last_rtt_ms(), Some(549));

        // 连续第 2 次失败必须清零，不再永久卡在 549ms
        assert_eq!(tracker.update(Err("timeout".into())), None);
        assert_eq!(tracker.last_rtt_ms(), None);

        // 恢复成功后重新记录，并重置 miss_streak
        assert_eq!(tracker.update(Ok(120)), Some(120));
        assert_eq!(tracker.update(Err("transient".into())), Some(120));
        assert_eq!(tracker.update(Ok(115)), Some(115));

        // ping_disabled 立即清空，不等待第 2 次失败
        assert_eq!(
            tracker.update(Err(SshService::PING_DISABLED_MSG.into())),
            None
        );
        assert_eq!(tracker.last_rtt_ms(), None);
    }

    #[test]
    fn monitor_backoff_and_interval_sec_unbounded_above_120s() {
        use super::{compute_monitor_interval_sec, monitor_exec_backoff};
        use std::time::Duration;

        assert_eq!(monitor_exec_backoff(0), Duration::ZERO);
        assert_eq!(monitor_exec_backoff(1), Duration::from_secs(3));
        assert_eq!(monitor_exec_backoff(2), Duration::from_secs(6));
        assert_eq!(monitor_exec_backoff(3), Duration::from_secs(12));
        assert_eq!(monitor_exec_backoff(4), Duration::from_secs(24));
        assert_eq!(monitor_exec_backoff(5), Duration::from_secs(30));
        assert_eq!(monitor_exec_backoff(9), Duration::from_secs(30));

        // 首次采样无 last_sample_at 退回 3.0s；极短时间保底 0.5s
        assert_eq!(compute_monitor_interval_sec(None), 3.0);
        assert_eq!(
            compute_monitor_interval_sec(Some(Duration::from_millis(100))),
            0.5
        );
        // 超过 120s（如长退避恢复或 300s 后台周期）必须如实保留，绝不截断为 120s
        assert_eq!(
            compute_monitor_interval_sec(Some(Duration::from_secs(300))),
            300.0
        );
    }

    #[test]
    fn windows_fallback_classification_and_counter_advance_guard() {
        use super::{
            classify_windows_fallback, is_windows_probe_transient_failure,
            should_advance_monitor_counters, MonitorFallbackAction,
        };

        // Windows PowerShell 超时/失败始终是瞬时故障，绝不误判为 ConfirmedUnsupported
        assert_eq!(
            classify_windows_fallback(Err(()), 0),
            MonitorFallbackAction::TransientFailure
        );
        assert_eq!(
            classify_windows_fallback(Err(()), 5),
            MonitorFallbackAction::TransientFailure
        );
        // POSIX 主机无 powershell（127/126）或退出码 0 明确不支持：立落 ConfirmedUnsupported，不无限重试
        let unsup = json!({ "supported": false });
        assert_eq!(
            classify_windows_fallback(Ok((127, &unsup)), 0),
            MonitorFallbackAction::ConfirmedUnsupported
        );
        assert_eq!(
            classify_windows_fallback(Ok((126, &unsup)), 0),
            MonitorFallbackAction::ConfirmedUnsupported
        );
        assert_eq!(
            classify_windows_fallback(Ok((0, &unsup)), 0),
            MonitorFallbackAction::ConfirmedUnsupported
        );
        // 其余非零退出码在初次探测阶段按有界次数（< 2）视为瞬时故障，持续失败后落入不支持
        assert_eq!(
            classify_windows_fallback(Ok((1, &unsup)), 0),
            MonitorFallbackAction::TransientFailure
        );
        assert_eq!(
            classify_windows_fallback(Ok((1, &unsup)), 1),
            MonitorFallbackAction::TransientFailure
        );
        assert_eq!(
            classify_windows_fallback(Ok((1, &unsup)), 2),
            MonitorFallbackAction::ConfirmedUnsupported
        );
        // 远端正常返回受支持的 Windows 指标
        let win_ok = json!({ "supported": true, "raw": { "rx": 100, "tx": null } });
        assert_eq!(
            classify_windows_fallback(Ok((0, &win_ok)), 0),
            MonitorFallbackAction::SwitchToWindows
        );

        // 已切到 Windows 探针后的常规轮询：非零退出码且未解析出指标必须视为瞬时故障重试
        assert!(is_windows_probe_transient_failure(true, 1, &unsup));
        assert!(is_windows_probe_transient_failure(true, 127, &unsup));
        assert!(!is_windows_probe_transient_failure(true, 0, &unsup));
        assert!(!is_windows_probe_transient_failure(true, 1, &win_ok));
        assert!(!is_windows_probe_transient_failure(false, 1, &unsup));

        // 仅在 supported=true 且 raw 至少含一个数值计数器时才允许推进 last_sample_at / prev
        assert!(should_advance_monitor_counters(&win_ok));
        assert!(!should_advance_monitor_counters(&unsup));
        assert!(!should_advance_monitor_counters(
            &json!({ "supported": true })
        ));
        assert!(!should_advance_monitor_counters(
            &json!({ "supported": true, "raw": null })
        ));
        // Windows 仅解析出内存但网卡/磁盘计数器全为 null：绝不覆写 prev 或推进 last_sample_at
        let win_mem_only_null_counters = json!({
            "supported": true,
            "os": "windows",
            "memPct": 45.0,
            "raw": {
                "rx": null,
                "tx": null,
                "diskRBytes": null,
                "diskWBytes": null
            }
        });
        assert!(!should_advance_monitor_counters(
            &win_mem_only_null_counters
        ));
    }

    #[test]
    fn windows_fallback_exhausted_stays_sticky_after_confirmed_unsupported() {
        use super::{MonitorFallbackAction, MonitorFallbackState};

        let unsup = json!({ "supported": false });
        let win_ok = json!({ "supported": true, "raw": { "rx": 100 } });

        // 1) POSIX 无 PowerShell（exit 127 / 126）：立即落 ConfirmedUnsupported 且粘性置 win_fallback_exhausted=true
        let mut st_posix = MonitorFallbackState::default();
        assert!(st_posix.should_try_windows_fallback(&unsup));
        assert_eq!(
            st_posix.record_fallback_result(Ok((127, &unsup)), 0),
            MonitorFallbackAction::ConfirmedUnsupported
        );
        assert!(st_posix.win_fallback_exhausted);
        assert!(!st_posix.use_win_probe);
        // 后续轮询即使 exec_fail_streak 重置为 0，也绝不再重跑 WIN_PROBE
        assert!(!st_posix.should_try_windows_fallback(&unsup));

        // 2) 持续非零退出码（exit 1）：前 2 次允许重试，第 3 次落入 ConfirmedUnsupported 并粘性锁死
        let mut st_retry = MonitorFallbackState::default();
        assert!(st_retry.should_try_windows_fallback(&unsup));
        assert_eq!(
            st_retry.record_fallback_result(Ok((1, &unsup)), 0),
            MonitorFallbackAction::TransientFailure
        );
        assert!(!st_retry.win_fallback_exhausted);
        assert!(st_retry.should_try_windows_fallback(&unsup));
        assert_eq!(
            st_retry.record_fallback_result(Ok((1, &unsup)), 1),
            MonitorFallbackAction::TransientFailure
        );
        assert!(!st_retry.win_fallback_exhausted);
        assert!(st_retry.should_try_windows_fallback(&unsup));
        assert_eq!(
            st_retry.record_fallback_result(Ok((1, &unsup)), 2),
            MonitorFallbackAction::ConfirmedUnsupported
        );
        assert!(st_retry.win_fallback_exhausted);
        assert!(!st_retry.should_try_windows_fallback(&unsup));

        // 3) 成功切 Windows：use_win_probe=true，后续直接走主路径不再进 fallback
        let mut st_win = MonitorFallbackState::default();
        assert_eq!(
            st_win.record_fallback_result(Ok((0, &win_ok)), 0),
            MonitorFallbackAction::SwitchToWindows
        );
        assert!(st_win.use_win_probe);
        assert!(!st_win.win_fallback_exhausted);
        assert!(!st_win.should_try_windows_fallback(&unsup));
    }
}
