//! 窗口装配：主窗口在配置里 `create:false`，由这里先装原生钩子再 `build`。
//!
//! 顺序很重要：`WebviewWindowBuilder::from_config` 会带上 `on_navigation` /
//! `on_web_resource_request` 后再创建 webview，所以**首载**的导航与响应也在租约约束内；
//! 如果等窗口建好再装钩，首载文档就永远拿不到凭据（`tauri::app::setup` 里配置窗口
//! 默认在用户 setup 闭包之前就已创建）。

use super::*;
use std::sync::Arc;
#[cfg(any(target_os = "macos", target_os = "windows"))]
use tauri::Manager;

/// 仅测试模式注入的文档前置脚本：在任何页面脚本（nebula-shim.js / entry.js）之前标记 E2E 环境，
/// 避免与 PageLoadEvent::Finished 之间产生探针安装竞态。
pub const E2E_INIT_SCRIPT: &str = "window.__NB_E2E__ = true;";

/// 装配主窗口的文档身份钩子并启动首载。
pub fn assemble_main_window(
    app: &tauri::App,
    lease: &Arc<DocumentLease>,
    test_mode: bool,
) -> tauri::Result<()> {
    let Some(cfg) = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .cloned()
    else {
        return Ok(());
    };
    let view = lease.register_view(&cfg.label);
    let nav_lease = lease.clone();
    let nav_view = view.clone();
    let res_lease = lease.clone();
    let res_view = view.clone();
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    let app_theme = app
        .try_state::<crate::state::AppState>()
        .map(|s| s.store.app_theme())
        .unwrap_or_else(|| "nebula".to_string());
    let mut builder = tauri::WebviewWindowBuilder::from_config(app.handle(), &cfg)?;
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        let appearance = crate::win32::appearance_spec(&app_theme);
        builder = builder
            .theme(Some(appearance.theme))
            .background_color(appearance.bg_color);
    }
    builder = builder
        .on_navigation(move |url| nav_lease.begin_navigation(&nav_view, is_trusted_entry_url(url)))
        .on_web_resource_request(move |request, response| {
            apply_entry_response(
                &res_lease,
                &res_view,
                request.method().as_str(),
                request.uri().path(),
                request.headers(),
                response,
            );
        });
    if test_mode {
        builder = builder.initialization_script(E2E_INIT_SCRIPT);
    }
    let window = builder.build()?;
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        let _ = crate::win32::sync_window_appearance(&window, &app_theme);
    }
    let destroy_lease = lease.clone();
    let destroy_view = view;
    window.on_window_event(move |event| {
        if let tauri::WindowEvent::Destroyed = event {
            destroy_lease.destroy_view(destroy_view.instance());
        }
    });
    Ok(())
}
