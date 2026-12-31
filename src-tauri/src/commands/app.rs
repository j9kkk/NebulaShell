//! `app:*` / `clipboard:*` / `local:*` / `dialog:*` / `plugins:info` / `settings:*`。
use super::{err_msg, ok, AppState};
use serde_json::{json, Value};
use std::sync::atomic::Ordering;

/// `clipboard:readText` 的返回体。
///
/// supported 说的是「这个平台有没有原生读取通道」,与剪贴板里有没有文本无关:
/// 空剪贴板(macOS 上是 supported=true / text=null)不该让前端去降级 —— 降级到
/// navigator.clipboard.readText() 才是会弹系统「Paste」气泡的那条路。
pub(crate) fn clipboard_body(supported: bool, text: Option<&str>) -> Value {
    json!({ "supported": supported, "text": text })
}

/// 外链白名单:只放行 http/https。
/// 这里**不能**按域名收敛:终端输出里的链接、AI 回复里的链接都是用户自己要打开的
/// 任意站点(此前只放行三个云控制台域名,导致终端里点链接一律被拒)。
/// 真正的防线是协议:拒绝 file:/javascript:/data: 等会让系统用其它处理程序
/// 或内联执行的协议,以及带控制字符/首尾空白的畸形输入。
pub fn is_allowed_external_url(url: &str) -> bool {
    if url.is_empty() || url.trim() != url || url.chars().any(|c| c.is_control()) {
        return false;
    }
    match tauri::Url::parse(url) {
        Ok(u) => matches!(u.scheme(), "http" | "https") && u.host_str().is_some(),
        Err(_) => false,
    }
}

/// 构建严格只读、强制脱敏的运行时诊断快照：
/// 仅包含应用版本/平台、各子系统计数与匿名写队列峰值，严禁导出主机地址、用户名、密钥、密码、路径、sessionId 或命令/对话正文。
pub(crate) async fn build_diagnostics_snapshot(state: &AppState) -> Value {
    let captured_at_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let ssh_diag = state.ssh.diagnostics_snapshot().await;
    let (forward_rules_running, forward_active_conns) = state.forwards.diagnostics_counts();
    let monitors_active = state
        .monitors
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .len();
    let logs_active = state
        .logs
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .values()
        .filter(|entry| entry.active())
        .count();
    let ai_streams_active = state
        .ai_aborts
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .len();
    let batch_tasks_active = state
        .batch_aborts
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .len();
    let sftp_transfers_active = state
        .transfer_aborts
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .len();
    let relay_transfers_active = state.transfers.active_count();
    let transfers_active = sftp_transfers_active.saturating_add(relay_transfers_active);

    json!({
        "schemaVersion": 1,
        "capturedAtMs": captured_at_ms,
        "app": {
            "version": env!("CARGO_PKG_VERSION"),
            "releaseDate": env!("NEBULA_RELEASE_DATE"),
            "platform": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
        },
        "sessions": {
            "sshTotal": ssh_diag["sshTotal"],
            "sshTerminal": ssh_diag["sshTerminal"],
            "sshAiLink": ssh_diag["sshAiLink"],
            "sshBatch": ssh_diag["sshBatch"],
            "sshPending": ssh_diag["sshPending"],
            "sftpCached": ssh_diag["sftpCached"],
            "rdpActive": state.rdp.active_sessions(),
            "vncActive": state.vnc.active_sessions(),
            "monitorsActive": monitors_active,
            "latencyProbesActive": ssh_diag["latencyProbesActive"],
            "logsActive": logs_active,
            "aiStreamsActive": ai_streams_active,
            "batchTasksActive": batch_tasks_active,
            "transfersActive": transfers_active,
            "relayTransfersActive": relay_transfers_active,
        },
        "forwards": {
            "runningRules": forward_rules_running,
            "activeConnections": forward_active_conns,
        },
        "sshWriteBacklog": ssh_diag["writeBacklog"],
    })
}

pub(super) async fn dispatch<R: tauri::Runtime + 'static>(
    app: tauri::AppHandle<R>,
    state: &AppState,
    channel: &str,
    payload: Value,
) -> Result<Value, String> {
    match channel {
        // 版本与发布日期取自 Cargo.toml / CHANGELOG.md(编译期注入),避免与手写值漂移
        "app:info" => ok(json!({
            "version": env!("CARGO_PKG_VERSION"),
            "releaseDate": env!("NEBULA_RELEASE_DATE"),
            "platform": std::env::consts::OS
        })),
        // 只读脱敏运行时诊断快照：仅包含版本/平台/连接与队列计数、峰值与状态枚举，
        // 严禁包含主机 IP、用户名、密钥、密码、路径、sessionId 或命令/对话正文。
        "app:diagnosticsSnapshot" => ok(build_diagnostics_snapshot(state).await),
        // 导出卡的默认路径要显示完整绝对路径(而不是"下载文件夹"这种占位),
        // 所以把下载目录交给前端,由它拼文件名。
        "app:paths" => {
            let home = dirs::home_dir();
            ok(json!({
                "home": home.as_ref().map(|p| p.to_string_lossy().to_string()),
                "downloads": dirs::download_dir().or_else(|| home.clone())
                    .map(|p| p.to_string_lossy().to_string()),
            }))
        }
        "app:openExternal" => {
            let url = payload["url"].as_str().unwrap_or("");
            let allow = is_allowed_external_url(url);
            if !allow {
                return err_msg(format!("不允许打开外部链接: {}", url));
            }
            // 三平台统一走 win32::open_url:Windows 不经 shell(URL 的 & 不会被 cmd 拆开)
            crate::win32::open_url(url);
            ok(json!(null))
        }
        // 终端粘贴读取:macOS 由 Rust 直接读 NSPasteboard,避免 WKWebView 对跨应用
        // 读取弹出的系统悬浮「Paste」确认按钮。supported=false 时前端降级到浏览器剪贴板。
        "clipboard:readText" => ok(clipboard_body(
            cfg!(target_os = "macos"),
            crate::win32::read_clipboard_text().as_deref(),
        )),
        // 下载完成后的「在文件夹中显示」/「打开」:只接受已存在的本机绝对路径;
        // test_mode 不派生进程(e2e 机器上会真弹窗),回显动作供断言
        "local:reveal" | "local:open" => {
            let path = payload["path"].as_str().unwrap_or("");
            let p = std::path::Path::new(path);
            if path.contains('\0') || !p.is_absolute() || !p.exists() {
                return err_msg(format!("本地文件不存在: {}", path));
            }
            let action = if channel == "local:reveal" {
                "reveal"
            } else {
                "open"
            };
            if !state.test_mode {
                if action == "reveal" {
                    crate::sftp::reveal_in_file_manager(p);
                } else {
                    crate::sftp::open_with_default_app(p);
                }
            }
            ok(json!({ "action": action, "path": path }))
        }
        // 传输任务存在时的退出确认链路:前端确认后置 force_exit 再退
        "app:exit" => {
            state.force_exit.store(true, Ordering::SeqCst);
            app.exit(0);
            ok(json!(null))
        }
        "plugins:info" => ok(json!({
            "points": [
                { "id": "connection.middleware", "desc": "连接建立前后的中间件(审计、跳板策略、自动命令)", "stable": false },
                { "id": "panel", "desc": "右侧面板注册(与 AI/文件/Agent 同级容器)", "stable": false },
                { "id": "ai.provider", "desc": "自定义 AI 供应商与模型发现", "stable": false },
                { "id": "command.palette", "desc": "命令面板动作注入", "stable": false },
                { "id": "snippet.source", "desc": "片段数据源", "stable": false },
                { "id": "theme", "desc": "终端配色主题(JSON 配色)", "stable": false }
            ],
            "registered": []
        })),
        "settings:get" => ok(state.store.get_settings()),
        "settings:save" => match state.store.save_settings(&payload) {
            Ok(s) => ok(s),
            Err(e) => err_msg(e),
        },
        "dialog:pickKey" => {
            if state.test_mode {
                if let Ok(p) = std::env::var("NEBULA_TEST_PICK_KEY") {
                    let content = std::fs::read_to_string(&p).unwrap_or_default();
                    return ok(json!({ "path": p, "content": content }));
                }
            }
            match rfd::AsyncFileDialog::new()
                .set_title("选择私钥文件")
                .pick_file()
                .await
            {
                Some(f) => {
                    let path = f.path().to_string_lossy().to_string();
                    match std::fs::read_to_string(&path) {
                        Ok(content) => ok(json!({ "path": path, "content": content })),
                        Err(e) => err_msg(e),
                    }
                }
                None => ok(json!(null)),
            }
        }
        "dialog:pickAnyFile" => {
            if state.test_mode {
                if let Ok(paths) = std::env::var("NEBULA_TEST_PICK_PATHS") {
                    return ok(json!(paths
                        .split(':')
                        .filter(|s| !s.is_empty())
                        .collect::<Vec<_>>()));
                }
            }
            match rfd::AsyncFileDialog::new()
                .set_title("选择要上传的文件")
                .pick_files()
                .await
            {
                Some(files) => ok(json!(files
                    .iter()
                    .map(|f| f.path().to_string_lossy().to_string())
                    .collect::<Vec<_>>())),
                None => ok(json!(null)),
            }
        }
        // 选择单个 .cast 录像文件(回放器「打开本地文件」用)
        "dialog:pickCast" => {
            if state.test_mode {
                if let Ok(p) = std::env::var("NEBULA_TEST_PICK_CAST") {
                    return ok(json!(p));
                }
            }
            match rfd::AsyncFileDialog::new()
                .set_title("选择 .cast 录像文件")
                .add_filter("Asciicast 录像", &["cast"])
                .pick_file()
                .await
            {
                Some(f) => ok(json!(f.path().to_string_lossy().to_string())),
                None => ok(json!(null)),
            }
        }
        "dialog:saveFile" => {
            let default_name = payload["defaultName"].as_str().unwrap_or("");
            if state.test_mode {
                if let Ok(p) = std::env::var("NEBULA_TEST_SAVE_PATH") {
                    return ok(json!(p));
                }
            }
            match rfd::AsyncFileDialog::new()
                .set_file_name(default_name)
                .save_file()
                .await
            {
                Some(f) => ok(json!(f.path().to_string_lossy().to_string())),
                None => ok(json!(null)),
            }
        }
        // 选择目录(文件夹下载/批量下载的目标根目录/设置目录等)
        "dialog:pickDirectory" => {
            if state.test_mode {
                if let Ok(p) = std::env::var("NEBULA_TEST_PICK_DIR") {
                    return ok(json!(p));
                }
            }
            let mut dialog = rfd::AsyncFileDialog::new().set_title("选择目标文件夹");
            if let Some(default_dir) = payload["defaultPath"]
                .as_str()
                .or_else(|| payload["path"].as_str())
            {
                let p = std::path::Path::new(default_dir.trim());
                if p.is_dir() {
                    dialog = dialog.set_directory(p);
                } else if let Some(parent) = p.parent() {
                    if parent.is_dir() {
                        dialog = dialog.set_directory(parent);
                    }
                }
            }
            match dialog.pick_folder().await {
                Some(f) => ok(json!(f.path().to_string_lossy().to_string())),
                None => ok(json!(null)),
            }
        }
        _ => err_msg(format!("IPC 通道未授权: {}", channel)),
    }
}
