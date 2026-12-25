//! `ssh:*` / `session:endpoint` / `forward:*` / `forwards:*` / `batch:*`（含批量并发编排）。
use super::logs::{should_auto_log, start_auto_log, stop_auto_log_on_failure};
use super::{
    err_msg, host_meta_of, ok, record_session_event, record_session_resize, uid, AppState,
    RequestRegistration,
};
use serde_json::{json, Value};
use std::sync::atomic::Ordering;
use std::sync::Arc;

pub(super) async fn wait_for_cancel(flag: &std::sync::atomic::AtomicBool) {
    while !flag.load(std::sync::atomic::Ordering::Acquire) {
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
}

pub(super) fn batch_test_export_path(
    directory: Option<std::ffi::OsString>,
    default_name: &str,
) -> Option<std::path::PathBuf> {
    directory
        .filter(|dir| !dir.is_empty())
        .map(|dir| std::path::PathBuf::from(dir).join(default_name))
}

/// The picker is the only authority for the destination; payload paths/names are ignored.
/// Taking owned JSON before awaiting the picker also preserves the frontend snapshot.
pub(super) async fn export_batch_results<F, Fut>(
    payload: &Value,
    pick_path: F,
) -> Result<Value, String>
where
    F: FnOnce(String) -> Fut,
    Fut: std::future::Future<Output = Option<std::path::PathBuf>>,
{
    let snapshot = payload["json"]
        .as_str()
        .ok_or_else(|| "缺少批量结果 JSON".to_string())?
        .to_string();
    let results: Value =
        serde_json::from_str(&snapshot).map_err(|e| format!("批量结果 JSON 无效: {e}"))?;
    let rows = results
        .as_array()
        .filter(|rows| rows.iter().all(Value::is_object))
        .ok_or_else(|| "批量结果必须是 JSON 对象数组".to_string())?;
    let count = rows.len();
    let default_name = format!(
        "NebulaShell-batch-{}.json",
        chrono::Local::now().format("%Y-%m-%dT%H-%M-%S-%3f")
    );
    let Some(path) = pick_path(default_name).await else {
        return Ok(Value::Null);
    };
    tokio::fs::write(&path, snapshot)
        .await
        .map_err(|e| format!("写入批量结果失败 ({}): {e}", path.display()))?;
    Ok(json!({ "path": path.to_string_lossy(), "count": count }))
}

pub(super) fn batch_output_result(
    code: i64,
    output: String,
    truncated: bool,
    original_bytes: usize,
) -> Value {
    json!({
        "ok": code == 0, "code": code, "retainedChars": output.chars().count(),
        "originalBytes": original_bytes, "output": output, "truncated": truncated,
        "outputLimitBytes": 1048576, "cancelled": false, "error": null,
    })
}

fn batch_exec<R: tauri::Runtime + 'static>(
    app: tauri::AppHandle<R>,
    state: &AppState,
    payload: &Value,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value, String>> + Send>> {
    let ssh = state.ssh.clone();
    let store = state.store.clone();
    let aborts = state.batch_aborts.clone();
    let payload = payload.clone();
    Box::pin(async move {
        let mut host_ids: Vec<String> = payload["hostIds"]
            .as_array()
            .map(|ids| {
                ids.iter()
                    .filter_map(|id| id.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        let mut seen = std::collections::HashSet::new();
        host_ids.retain(|id| seen.insert(id.clone()));
        if host_ids.is_empty() {
            return err_msg("请选择目标主机");
        }
        let command = payload["command"].as_str().unwrap_or("").trim().to_string();
        if command.is_empty() {
            return err_msg("请输入命令");
        }
        let request_id = payload["requestId"]
            .as_str()
            .filter(|id| !id.is_empty())
            .map(String::from)
            .unwrap_or_else(uid);
        let registration =
            match RequestRegistration::new(aborts, request_id.clone(), "批量任务标识已存在")
            {
                Ok(registration) => registration,
                Err(error) => return err_msg(error),
            };
        let cancelled = registration.flag.clone();
        let targets: Vec<_> = host_ids
            .into_iter()
            .map(|id| {
                let full = store.host_full(&id);
                (id, full)
            })
            .collect();
        let timeout_ms = payload["timeoutMs"]
            .as_u64()
            .unwrap_or(30000)
            .clamp(1000, 600000);
        let parallel = payload["maxParallel"].as_u64().unwrap_or(5).clamp(1, 10) as usize;
        let semaphore = Arc::new(tokio::sync::Semaphore::new(parallel));
        let mut tasks = Vec::new();
        for (host_id, full) in targets {
            let app = app.clone();
            let ssh = ssh.clone();
            let semaphore = semaphore.clone();
            let cancelled = cancelled.clone();
            let command = command.clone();
            let request_id = request_id.clone();
            tasks.push(tokio::spawn(async move {
                let session_id = format!("batch-{}", uid());
                let started = std::time::Instant::now();
                let label = full.as_ref().map(|host| format!("{}@{}", host["username"].as_str().unwrap_or("root"), host["host"].as_str().unwrap_or(""))).unwrap_or_else(|_| host_id.clone());
                let work = async {
                    let _permit = semaphore.acquire_owned().await.map_err(|e| e.to_string())?;
                    if cancelled.load(std::sync::atomic::Ordering::Acquire) { return Err("已取消".to_string()); }
                    let host = full?;
            // `timeout_ms` 是这台主机的总预算(连接 + 执行),执行阶段走 exec_limited_timeout 避免裸 drop 泄漏 MaxSessions。
            let deadline =
                tokio::time::Instant::now() + std::time::Duration::from_millis(timeout_ms);
                    tokio::time::timeout_at(
                        deadline,
                        ssh.connect(app.clone(), host, session_id.clone()),
                    )
                    .await
                    .map_err(|_| "连接或执行超时".to_string())??;
                    let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                    if remaining.is_zero() {
                        return Err("连接或执行超时".to_string());
                    }
                    ssh.exec_limited_timeout(&session_id, &command, 1024 * 1024, remaining)
                        .await
                };
                let result = tokio::select! {
                    biased;
                    _ = wait_for_cancel(&cancelled) => Err("已取消".to_string()),
                    result = work => result,
                };
                ssh.disconnect(&session_id).await;
                let ms = started.elapsed().as_millis() as u64;
                let mut out = match result {
                    Ok((code, output, truncated, original_bytes)) => batch_output_result(code, output, truncated, original_bytes),
                    Err(error) => json!({ "ok": false, "code": null, "output": "", "retainedChars": 0, "originalBytes": null, "outputLimitBytes": 1048576, "truncated": false, "cancelled": error == "已取消", "error": error }),
                };
                out["requestId"] = json!(request_id);
                out["hostId"] = json!(host_id);
                out["host"] = json!(label);
                out["ms"] = json!(ms);
                crate::events::emit_evt(&app, "batch:progress", out.clone());
                out
            }));
        }
        let mut results = Vec::new();
        for task in tasks {
            match task.await {
                Ok(result) => results.push(result),
                Err(error) => results.push(json!({ "requestId": request_id, "ok": false, "error": format!("任务异常：{}", error) })),
            }
        }
        drop(registration);
        ok(json!(results))
    })
}

pub(super) async fn dispatch<R: tauri::Runtime + 'static>(
    app: tauri::AppHandle<R>,
    state: &AppState,
    channel: &str,
    payload: Value,
    page: Option<crate::ssh::PageAuth>,
) -> Result<Value, String> {
    match channel {
        "ssh:connect" | "ssh:connectQuick" => {
            let host = if channel == "ssh:connect" {
                match state
                    .store
                    .host_full(payload["hostId"].as_str().unwrap_or(""))
                {
                    Ok(h) => h,
                    Err(e) => return err_msg(e),
                }
            } else {
                payload["host"].clone()
            };
            let session_id = payload["sessionId"]
                .as_str()
                .map(String::from)
                .unwrap_or_else(uid);
            let kind = match crate::ssh::SessionKind::resolve(&session_id, payload["kind"].as_str())
            {
                Ok(kind) => kind,
                Err(e) => return err_msg(e),
            };
            // AI 链接首个 await 前复验主文档租约;终端与 batch 不查租约。
            let page = if kind == crate::ssh::SessionKind::AiLink {
                let Some(auth) = page else {
                    return err_msg(crate::ssh::PAGE_AUTH_REQUIRED_MSG);
                };
                if let Err(err) = auth.check_current() {
                    return err_msg(format!("{} ({})", err.message(), err.code()));
                }
                Some(auth)
            } else {
                None
            };
            let lifecycle = state.connection_lifecycle(&session_id);
            let token = lifecycle.begin();
            let host_meta = host_meta_of(&host);
            let auto_log_error = if should_auto_log(&state.store, &host, &session_id)
                && !state.logs.lock().unwrap().contains_key(&session_id)
            {
                start_auto_log(&state, &app, &session_id, &host).await.err()
            } else {
                None
            };
            let result = tokio::select! {
                biased;
                _ = wait_for_cancel(&token) => Err("连接已取消".to_string()),
                result = async {
                    match page.as_ref() {
                        Some(auth) => {
                            state
                                .ssh
                                .connect_verified(
                                    app.clone(),
                                    host,
                                    session_id.clone(),
                                    auth.clone(),
                                    Some(token.clone()),
                                )
                                .await
                        }
                        None => state.ssh.connect(app.clone(), host, session_id.clone()).await,
                    }
                } => result,
            };
            let _activation = lifecycle.activation.lock().await;
            // Cancellation is not a connection failure. A stale invoke error must not
            // make the frontend overwrite the status of a newer connection generation.
            if token.load(Ordering::Acquire) {
                stop_auto_log_on_failure(&state, &app, &session_id).await;
                let stale = matches!(&result, Err(e) if e == crate::ssh::PAGE_STALE_MSG)
                    || page.as_ref().is_some_and(|p| p.check_current().is_err());
                let body = if stale {
                    json!({ "sessionId": session_id, "cancelled": true, "reason": "page_stale" })
                } else {
                    json!({ "sessionId": session_id, "cancelled": true })
                };
                return ok(body);
            }
            match result {
                Ok(_) => {
                    let found = state.ssh.sessions.lock().await.get(&session_id).cloned();
                    if token.load(Ordering::Acquire) {
                        stop_auto_log_on_failure(&state, &app, &session_id).await;
                        return ok(json!({ "sessionId": session_id, "cancelled": true }));
                    }
                    let session = match found {
                        Some(s) if s.is_transport_alive() => s,
                        dead => {
                            let msg = dead
                                .as_ref()
                                .map(|s| s.post_connect_drop_message())
                                .unwrap_or_else(|| crate::ssh::post_connect_drop_message(None));
                            stop_auto_log_on_failure(&state, &app, &session_id).await;
                            return err_msg(msg);
                        }
                    };
                    // 监控任务随连接启动(内部会话除外:它们没有终端,不采指标)
                    if !kind.is_internal() {
                        state.start_monitor(&app, &session_id);
                        // 清理台账:该主机上可能还挂着上次传输任务的临时文件
                        state
                            .transfers
                            .clone()
                            .on_session_connected(session_id.clone());
                        // 后台预热 SFTP 通道(失败静默,与首个 sftp:list 由 open_sftp 协商锁去重)。
                        let (ssh, sid) = (state.ssh.clone(), session_id.clone());
                        tokio::spawn(async move {
                            let _ = ssh.open_sftp(&sid).await;
                        });
                        let rules: Vec<Value> = {
                            let data = state.store.data.lock().unwrap();
                            data["forwards"].as_array().cloned().unwrap_or_default()
                        };
                        let host_id = session.host["id"].as_str().unwrap_or("");
                        for rule in rules {
                            if token.load(Ordering::Acquire)
                                || !session.alive.load(Ordering::Acquire)
                            {
                                break;
                            }
                            if rule["autoStart"].as_bool().unwrap_or(false)
                                && rule["hostId"].as_str() == Some(host_id)
                            {
                                tokio::select! {
                                    biased;
                                    _ = wait_for_cancel(&token) => break,
                                    _ = state.forwards.start(app.clone(), state.ssh.clone(), &rule) => {},
                                }
                            }
                        }
                        // Disconnect may have arrived while an async forward was
                        // binding. It takes the same activation lock before cleanup.
                        if token.load(Ordering::Acquire) || !session.is_transport_alive() {
                            state.stop_monitor(&session_id);
                            state
                                .forwards
                                .stop_by_session(&app, state.ssh.clone(), &session_id);
                            stop_auto_log_on_failure(&state, &app, &session_id).await;
                            if token.load(Ordering::Acquire) {
                                return ok(json!({ "sessionId": session_id, "cancelled": true }));
                            }
                            return err_msg(session.post_connect_drop_message());
                        }
                    }
                    // AI 链接是临时会话:不拥有终端录制元数据(AiLink 成功不得写
                    // 终端 log_hosts;终端与 batch 行为不变)。
                    if kind != crate::ssh::SessionKind::AiLink {
                        state
                            .log_hosts
                            .lock()
                            .unwrap()
                            .insert(session_id.clone(), host_meta);
                    }
                    ok(json!({ "sessionId": session_id, "logError": auto_log_error }))
                }
                Err(e) if e == "连接已取消" => {
                    stop_auto_log_on_failure(&state, &app, &session_id).await;
                    ok(json!({ "sessionId": session_id, "cancelled": true }))
                }
                Err(e) => {
                    stop_auto_log_on_failure(&state, &app, &session_id).await;
                    err_msg(e)
                }
            }
        }
        "ssh:write" => match state
            .ssh
            .write(
                payload["sessionId"].as_str().unwrap_or(""),
                payload["data"].as_str().unwrap_or(""),
            )
            .await
        {
            // 日志只记录服务器输出;输入靠回显进入日志,原始按键(含密码)永不落盘。
            Ok(_) => ok(json!(null)),
            Err(e) => err_msg(e),
        },
        "ssh:setReadonly" => {
            let sid = payload["sessionId"].as_str().unwrap_or("");
            match state
                .ssh
                .set_readonly(sid, payload["readOnly"].as_bool().unwrap_or(false))
                .await
            {
                Ok(_) => ok(json!(null)),
                Err(e) => err_msg(e),
            }
        }
        "ssh:resize" => {
            let sid = payload["sessionId"].as_str().unwrap_or("").to_string();
            let cols = payload["cols"].as_u64().unwrap_or(100) as u32;
            let rows = payload["rows"].as_u64().unwrap_or(30) as u32;
            match state.ssh.resize(&sid, cols, rows).await {
                Ok(_) => {
                    record_session_resize(&app, &sid, cols, rows);
                    ok(json!(null))
                }
                Err(e) => err_msg(e),
            }
        }
        "ssh:disconnect" => {
            let sid = payload["sessionId"].as_str().unwrap_or("").to_string();
            // AI 链接的断开必须来自当前主文档:旧页迟到的断开直接拒绝,不触碰
            // lifecycle/会话表/元数据;终端与 batch 不查租约。
            let binding = if crate::ssh::SessionKind::from_session_id(&sid)
                == crate::ssh::SessionKind::AiLink
            {
                let Some(auth) = page.as_ref() else {
                    return err_msg(crate::ssh::PAGE_AUTH_REQUIRED_MSG);
                };
                if let Err(err) = auth.check_current() {
                    return err_msg(format!("{} ({})", err.message(), err.code()));
                }
                Some(auth.binding())
            } else {
                None
            };
            // 日志跟会话走,断开不停录(前端显示"已暂停",重连后继续写同一个文件);
            // 但要在连接还活着时留下"已手动断开"标记:数据泵随后不会再发状态。
            let was_alive = state
                .ssh
                .sessions
                .lock()
                .await
                .get(&sid)
                .map(|s| s.alive.load(Ordering::Acquire))
                .unwrap_or(false);
            if was_alive {
                record_session_event(&app, &sid, "已手动断开");
            }
            let lifecycle = state.connection_lifecycle(&sid);
            if binding.is_none() {
                lifecycle.cancel();
            }
            let _activation = lifecycle.activation.lock().await;
            match binding {
                // 只撤该视图代次的 pending/会话(及其生命周期令牌);同 SID 新代
                // 不受旧绑定断开影响,缓存/元数据由下面按「是否仍有新代」决定。
                Some(binding) => {
                    state.ssh.disconnect_page(&sid, binding).await;
                }
                None => {
                    // 主机元信息缓存随会话一并清理(重连会重新写入)
                    state.log_hosts.lock().unwrap().remove(&sid);
                    state.ssh.disconnect(&sid).await;
                    state.stop_monitor(&sid);
                }
            }
            // 同 SID 已重新登记(新代会话/在途建连)时不清全局元数据与挂载能力。
            if !state.ssh.has_live_or_pending(&sid).await {
                state.log_hosts.lock().unwrap().remove(&sid);
                state.stop_monitor(&sid);
                state
                    .forwards
                    .stop_by_session(&app, state.ssh.clone(), &sid);
            }
            ok(json!(null))
        }
        // 会话端点(代次 + 展示名 + 主机摘要):文件面板/传输任务锁定真实连接
        "session:endpoint" => {
            let sid = payload["sessionId"].as_str().unwrap_or("").to_string();
            match state.ssh.session_endpoint(&sid).await {
                Some(e) => ok(json!({
                    "sessionId": e.session_id, "epoch": e.epoch, "label": e.label, "summary": e.summary,
                })),
                None => ok(json!(null)),
            }
        }
        // 文件面板首次打开的初始目录:探测交互 shell 的实时 cwd(见 ssh.rs probe_cwd)
        "ssh:probeCwd" => {
            let sid = payload["sessionId"].as_str().unwrap_or("").to_string();
            match state.ssh.probe_cwd(&sid).await {
                Ok(cwd) => ok(json!({ "cwd": cwd })),
                Err(e) => err_msg(e),
            }
        }
        // 按需延迟探测(AiLink 弹框打开时触发):带 4s 超时测一次 RTT,
        // 成功后推一次 ssh:latency 并回传读数,与 15s 周期探活共用同一把
        // 按会话探测锁(见 ssh.rs probe_latency_and_emit)。
        "ssh:probeLatency" => {
            let sid = payload["sessionId"].as_str().unwrap_or("").to_string();
            match state.ssh.probe_latency_and_emit(&app, &sid).await {
                Ok(ms) => ok(json!({ "sessionId": sid, "latencyMs": ms })),
                Err(e) => err_msg(e),
            }
        }
        "forwards:list" => {
            let data = state.store.data.lock().unwrap();
            ok(data["forwards"].clone())
        }
        "forwards:save" => {
            let mut rule = payload.clone();
            if rule["id"].as_str().unwrap_or("").is_empty() {
                rule["id"] = json!(uid());
            }
            {
                let mut data = state.store.data.lock().unwrap();
                let list = data["forwards"].as_array_mut().unwrap();
                match list.iter().position(|f| f["id"] == rule["id"]) {
                    Some(i) => list[i] = rule.clone(),
                    None => list.push(rule.clone()),
                }
            }
            state.store.save().ok();
            ok(rule)
        }
        "forwards:delete" => {
            let id = payload["id"].as_str().unwrap_or("").to_string();
            state.forwards.stop(&app, state.ssh.clone(), &id);
            {
                let mut data = state.store.data.lock().unwrap();
                data["forwards"]
                    .as_array_mut()
                    .unwrap()
                    .retain(|f| f["id"] != json!(id));
            }
            state.store.save().ok();
            ok(json!(null))
        }
        "forward:start" => match state
            .forwards
            .start(app.clone(), state.ssh.clone(), &payload)
            .await
        {
            Ok(_port) => ok(state
                .forwards
                .runtime_state(payload["id"].as_str().unwrap_or(""))),
            Err(e) => err_msg(e),
        },
        "forward:stop" => {
            state.forwards.stop(
                &app,
                state.ssh.clone(),
                payload["id"].as_str().unwrap_or(""),
            );
            ok(json!(null))
        }
        "forward:states" => {
            let ids: Vec<String> = payload["ids"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|x| x.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            ok(state.forwards.runtime_states(&ids))
        }
        "batch:exec" => batch_exec(app.clone(), &state, &payload).await,
        "batch:exportResults" => {
            let result = export_batch_results(&payload, |default_name| async move {
                // Test hosts opt in via an environment-owned directory, never an IPC path.
                // With no directory configured, test mode cancels without showing a dialog.
                if state.test_mode {
                    return batch_test_export_path(
                        std::env::var_os("NEBULA_TEST_EXPORT_DIR"),
                        &default_name,
                    );
                }
                rfd::AsyncFileDialog::new()
                    .set_title("导出批量执行结果")
                    .add_filter("JSON", &["json"])
                    .set_file_name(&default_name)
                    .save_file()
                    .await
                    .map(|file| file.path().to_path_buf())
            })
            .await;
            match result {
                Ok(data) => ok(data),
                Err(error) => err_msg(error),
            }
        }
        "batch:cancel" => {
            if let Some(flag) = state
                .batch_aborts
                .lock()
                .unwrap()
                .get(payload["requestId"].as_str().unwrap_or(""))
            {
                flag.store(true, std::sync::atomic::Ordering::Release);
            }
            ok(json!(null))
        }
        _ => err_msg(format!("IPC 通道未授权: {}", channel)),
    }
}
