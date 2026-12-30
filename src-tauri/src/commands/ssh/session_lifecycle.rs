//! SSH 会话生命周期编排应用服务：建连后置激活（自动录像、监控、SFTP 预热、自动端口转发）
//! 与断开协调（主文档租约校验、在途建连取消、元数据/监控/转发回收）。
use super::super::logs::{should_auto_log, start_auto_log, stop_auto_log_on_failure};
use super::super::{err_msg, host_meta_of, ok, record_session_event, AppState};
use serde_json::{json, Value};
use std::sync::atomic::Ordering;

pub(in crate::commands) async fn wait_for_cancel(flag: &std::sync::atomic::AtomicBool) {
    while !flag.load(Ordering::Acquire) {
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
}

/// 建立 SSH 会话并编排连接后置能力（自动录像、主机监控、传输台账清理、SFTP 预热与自动端口转发）。
pub(super) async fn connect_session<R: tauri::Runtime + 'static>(
    app: tauri::AppHandle<R>,
    state: &AppState,
    host: Value,
    session_id: String,
    kind_override: Option<&str>,
    connection_epoch: Option<u64>,
    page: Option<crate::ssh::PageAuth>,
) -> Result<Value, String> {
    let kind = match crate::ssh::SessionKind::resolve(&session_id, kind_override) {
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
    let (owned_auto_log, auto_log_error) = if should_auto_log(&state.store, &host, &session_id) {
        match start_auto_log(state, &app, &session_id, &host, &token).await {
            Ok(handle) => (handle, None),
            Err(err) => (None, Some(err)),
        }
    } else {
        (None, None)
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
        stop_auto_log_on_failure(state, &app, &session_id, owned_auto_log).await;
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
                stop_auto_log_on_failure(state, &app, &session_id, owned_auto_log).await;
                return ok(json!({ "sessionId": session_id, "cancelled": true }));
            }
            let session = match found {
                Some(s) if s.is_transport_alive() => s,
                dead => {
                    let msg = dead
                        .as_ref()
                        .map(|s| s.post_connect_drop_message())
                        .unwrap_or_else(|| crate::ssh::post_connect_drop_message(None));
                    stop_auto_log_on_failure(state, &app, &session_id, owned_auto_log).await;
                    return err_msg(msg);
                }
            };
            // 监控任务随连接启动(内部会话除外:它们没有终端,不采指标),
            // 绑定后端 session.epoch 与前端 connectionEpoch,避免旧代迟到事件污染新代。
            if !kind.is_internal() {
                state.start_monitor_for_session(
                    &app,
                    &session_id,
                    Some(session.epoch),
                    connection_epoch,
                );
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
                let rules = state.store.forward_rules();
                let host_id = session.host["id"].as_str().unwrap_or("");
                for rule in rules {
                    if token.load(Ordering::Acquire) || !session.alive.load(Ordering::Acquire) {
                        break;
                    }
                    if rule["autoStart"].as_bool().unwrap_or(false)
                        && rule["hostId"].as_str() == Some(host_id)
                    {
                        let rule_id = rule["id"].as_str().unwrap_or("").to_string();
                        let store = state.store.clone();
                        tokio::select! {
                            biased;
                            _ = wait_for_cancel(&token) => break,
                            _ = state.forwards.start_checked(
                                app.clone(),
                                state.ssh.clone(),
                                &rule,
                                move || store.has_forward_rule(&rule_id),
                            ) => {},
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
                    stop_auto_log_on_failure(state, &app, &session_id, owned_auto_log).await;
                    if token.load(Ordering::Acquire) {
                        return ok(json!({ "sessionId": session_id, "cancelled": true }));
                    }
                    return err_msg(session.post_connect_drop_message());
                }
            }
            if let Some(handle) = owned_auto_log {
                handle.commit();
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
            stop_auto_log_on_failure(state, &app, &session_id, owned_auto_log).await;
            ok(json!({ "sessionId": session_id, "cancelled": true }))
        }
        Err(e) => {
            stop_auto_log_on_failure(state, &app, &session_id, owned_auto_log).await;
            err_msg(e)
        }
    }
}

/// 断开 SSH 会话并协调取消在途建连、录制标记、监控与端口转发回收。
pub(super) async fn disconnect_session<R: tauri::Runtime + 'static>(
    app: tauri::AppHandle<R>,
    state: &AppState,
    sid: String,
    page: Option<crate::ssh::PageAuth>,
) -> Result<Value, String> {
    // AI 链接的断开必须来自当前主文档:旧页迟到的断开直接拒绝,不触碰
    // lifecycle/会话表/元数据;终端与 batch 不查租约。
    let binding =
        if crate::ssh::SessionKind::from_session_id(&sid) == crate::ssh::SessionKind::AiLink {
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
