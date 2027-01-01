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
mod lib_tests;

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
            tauri::async_runtime::spawn(async move {
                loop {
                    flush_store.wait_dirty().await;
                    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                    flush_store.flush_if_dirty_async().await;
                }
            });
            #[cfg(target_os = "macos")]
            if let Some(main) = handle.get_webview_window("main") {
                traffic_lights::place(&main);
            }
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
                    // RDP / VNC 会话没有 SSH 那样的优雅关闭路径,退出前分任务并行断开并设 2s 上限兜底
                    let rdp = state.rdp.clone();
                    let vnc = state.vnc.clone();
                    tauri::async_runtime::block_on(disconnect_desktop_sessions_bounded(
                        async move { rdp.disconnect_all().await },
                        async move { vnc.disconnect_all().await },
                        EXIT_DESKTOP_DISCONNECT_TIMEOUT,
                    ));
                    state.store.flush_now();
                }
            }
            // macOS 的 ⌘Q(默认菜单)、Dock 退出、注销不经 ExitRequested,直接以
            // Exit 收尾(tao 没有实现 applicationShouldTerminate)。这里再收一次尾:
            // 日志已在上一步排空则为空操作,配置只在仍有脏数据时写盘。
            tauri::RunEvent::Exit => {
                if let Some(state) = app.try_state::<AppState>() {
                    stop_session_logs(&state);
                    state.store.flush_if_dirty();
                }
            }
            _ => {}
        });
}

/// 退出阶段并行断开 RDP/VNC 会话的单服务超时上限，防止断网或对端卡死阻塞应用退出。
pub(crate) const EXIT_DESKTOP_DISCONNECT_TIMEOUT: std::time::Duration =
    std::time::Duration::from_secs(2);

async fn run_disconnect_bounded<F>(
    fut: F,
    per_service_timeout: std::time::Duration,
    label: &'static str,
) -> bool
where
    F: std::future::Future<Output = ()> + Send + 'static,
{
    let handle = tokio::runtime::Handle::current();
    let (done_tx, done_rx) = tokio::sync::oneshot::channel::<()>();
    let (cancel_tx, cancel_rx) = tokio::sync::oneshot::channel::<()>();
    // 放到独立 OS 线程经 Handle::block_on 驱动，避免 disconnect_all 内部同步互斥锁
    // 占住 Tokio 异步 worker（尤其在单 worker 运行时上），确保超时定时器与另一路断开始终推进。
    let spawned = std::thread::Builder::new()
        .name(format!("exit-{label}"))
        .spawn(move || {
            handle.block_on(async move {
                tokio::select! {
                    biased;
                    _ = cancel_rx => {}
                    _ = fut => {
                        let _ = done_tx.send(());
                    }
                }
            });
        });
    if spawned.is_err() {
        return false;
    }
    match tokio::time::timeout(per_service_timeout, done_rx).await {
        Ok(Ok(())) => true,
        _ => {
            drop(cancel_tx);
            eprintln!(
                "[exit] {label} disconnect_all timed out after {:?}",
                per_service_timeout
            );
            false
        }
    }
}

/// 在独立 OS 线程中并行执行 RDP/VNC 断开并施加单服务超时上限：
/// 即使在单 worker Tokio 运行时中，其中一路在 poll 内因同步互斥锁阻塞，
/// 也不会拖住另一路或阻塞外层超时定时器。
/// 返回 `(rdp_finished, vnc_finished)` 供调用方与单测验证。
pub(crate) async fn disconnect_desktop_sessions_bounded<R, V>(
    rdp_disconnect: R,
    vnc_disconnect: V,
    per_service_timeout: std::time::Duration,
) -> (bool, bool)
where
    R: std::future::Future<Output = ()> + Send + 'static,
    V: std::future::Future<Output = ()> + Send + 'static,
{
    tokio::join!(
        run_disconnect_bounded(rdp_disconnect, per_service_timeout, "rdp"),
        run_disconnect_bounded(vnc_disconnect, per_service_timeout, "vnc"),
    )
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
    state
        .test_results
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(id, value);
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
