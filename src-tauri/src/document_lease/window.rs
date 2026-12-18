//! 窗口装配：主窗口在配置里 `create:false`，由这里先装原生钩子再 `build`。
//!
//! 顺序很重要：`WebviewWindowBuilder::from_config` 会带上 `on_navigation` /
//! `on_web_resource_request` 后再创建 webview，所以**首载**的导航与响应也在租约约束内；
//! 如果等窗口建好再装钩，首载文档就永远拿不到凭据（`tauri::app::setup` 里配置窗口
//! 默认在用户 setup 闭包之前就已创建）。

use super::*;
use std::sync::Arc;

/// 装配主窗口的文档身份钩子并启动首载。
pub fn assemble_main_window(app: &tauri::App, lease: &Arc<DocumentLease>) -> tauri::Result<()> {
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
    let window = tauri::WebviewWindowBuilder::from_config(app.handle(), &cfg)?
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
        })
        .build()?;
    let destroy_lease = lease.clone();
    let destroy_view = view;
    window.on_window_event(move |event| {
        if let tauri::WindowEvent::Destroyed = event {
            destroy_lease.destroy_view(destroy_view.instance());
        }
    });
    Ok(())
}
