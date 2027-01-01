//! `ssh:*` / `session:endpoint` / `forward:*` / `forwards:*` / `batch:*` 薄 IPC 分发层。
//!
//! 职责拆分：
//! - `mod.rs`：强类型请求结构体解析、薄路由分发与信封包装；
//! - `session_lifecycle.rs`：建连后编排（自动录像/监控/SFTP 预热/自动端口转发）与断开协调；
//! - `batch.rs`：多主机并发批量执行与批量结果导出编排。
mod batch;
mod session_lifecycle;

use super::{
    de_bool_default, de_opt_string, de_opt_u64, de_string_default, de_string_vec_default, err_msg,
    ok, parse_payload, record_session_resize, uid, AppState,
};
use serde::Deserialize;
use serde_json::{json, Value};

#[cfg(test)]
pub(in crate::commands) use batch::{
    batch_output_result, batch_output_result_with_limit, batch_per_host_output_limit,
    batch_progress_summary, batch_test_export_path, export_batch_results, load_target_host,
    run_batch_pool, snapshot_batch_targets, BatchTarget, BATCH_PROGRESS_PREVIEW_CHARS,
    BATCH_TOTAL_OUTPUT_BUDGET_BYTES,
};
#[cfg(test)]
pub(in crate::commands) use session_lifecycle::wait_for_cancel;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SshConnectRequest {
    #[serde(default, deserialize_with = "de_string_default")]
    host_id: String,
    #[serde(default)]
    host: Value,
    #[serde(default, deserialize_with = "de_opt_string")]
    session_id: Option<String>,
    #[serde(default, deserialize_with = "de_opt_string")]
    kind: Option<String>,
    #[serde(default, deserialize_with = "de_opt_u64")]
    connection_epoch: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SshWriteRequest {
    #[serde(default, deserialize_with = "de_string_default")]
    session_id: String,
    #[serde(default, deserialize_with = "de_string_default")]
    data: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SshSetReadonlyRequest {
    #[serde(default, deserialize_with = "de_string_default")]
    session_id: String,
    #[serde(default, deserialize_with = "de_bool_default")]
    read_only: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SshResizeRequest {
    #[serde(default, deserialize_with = "de_string_default")]
    session_id: String,
    #[serde(default, deserialize_with = "de_opt_u64")]
    cols: Option<u64>,
    #[serde(default, deserialize_with = "de_opt_u64")]
    rows: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionIdRequest {
    #[serde(default, deserialize_with = "de_string_default")]
    session_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MonitorFocusRequest {
    #[serde(default, deserialize_with = "de_opt_string")]
    active_session_id: Option<String>,
    #[serde(default, deserialize_with = "de_bool_default")]
    drawer_open: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MonitorExtrasRequest {
    #[serde(default, deserialize_with = "de_string_default")]
    session_id: String,
    #[serde(default, deserialize_with = "de_bool_default")]
    force: bool,
}

/// 转发规则保存/启动请求：要求顶层为 JSON 对象，原样保留全部键值（含显式 `null` 与历史非布尔 `autoStart`）。
#[derive(Debug, Deserialize)]
struct ForwardRuleRequest(serde_json::Map<String, Value>);

impl ForwardRuleRequest {
    fn id(&self) -> String {
        self.0
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    }

    fn into_value(self) -> Value {
        Value::Object(self.0)
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ForwardIdRequest {
    #[serde(default, deserialize_with = "de_string_default")]
    id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ForwardStatesRequest {
    #[serde(default, deserialize_with = "de_string_vec_default")]
    ids: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BatchCancelRequest {
    #[serde(default, deserialize_with = "de_string_default")]
    request_id: String,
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
            let req: SshConnectRequest = match parse_payload(payload) {
                Ok(req) => req,
                Err(e) => return err_msg(e),
            };
            let host = if channel == "ssh:connect" {
                match state.store.host_full(&req.host_id) {
                    Ok(h) => h,
                    Err(e) => return err_msg(e),
                }
            } else {
                req.host
            };
            let session_id = req.session_id.unwrap_or_else(uid);
            session_lifecycle::connect_session(
                app,
                state,
                host,
                session_id,
                req.kind.as_deref(),
                req.connection_epoch,
                page,
            )
            .await
        }
        "ssh:write" => {
            let req: SshWriteRequest = match parse_payload(payload) {
                Ok(req) => req,
                Err(e) => return err_msg(e),
            };
            match state.ssh.write(&req.session_id, &req.data).await {
                // 日志只记录服务器输出;输入靠回显进入日志,原始按键(含密码)永不落盘。
                Ok(_) => ok(json!(null)),
                Err(e) => err_msg(e),
            }
        }
        "ssh:setReadonly" => {
            let req: SshSetReadonlyRequest = match parse_payload(payload) {
                Ok(req) => req,
                Err(e) => return err_msg(e),
            };
            match state.ssh.set_readonly(&req.session_id, req.read_only).await {
                Ok(_) => ok(json!(null)),
                Err(e) => err_msg(e),
            }
        }
        "ssh:resize" => {
            let req: SshResizeRequest = match parse_payload(payload) {
                Ok(req) => req,
                Err(e) => return err_msg(e),
            };
            let cols = req.cols.unwrap_or(100) as u32;
            let rows = req.rows.unwrap_or(30) as u32;
            match state.ssh.resize(&req.session_id, cols, rows).await {
                Ok(_) => {
                    record_session_resize(&app, &req.session_id, cols, rows);
                    ok(json!(null))
                }
                Err(e) => err_msg(e),
            }
        }
        "ssh:disconnect" => {
            let req: SessionIdRequest = match parse_payload(payload) {
                Ok(req) => req,
                Err(e) => return err_msg(e),
            };
            session_lifecycle::disconnect_session(app, state, req.session_id, page).await
        }
        // 会话端点(代次 + 展示名 + 主机摘要):文件面板/传输任务锁定真实连接
        "session:endpoint" => {
            let req: SessionIdRequest = match parse_payload(payload) {
                Ok(req) => req,
                Err(e) => return err_msg(e),
            };
            match state.ssh.session_endpoint(&req.session_id).await {
                Some(e) => ok(json!({
                    "sessionId": e.session_id, "epoch": e.epoch, "label": e.label, "summary": e.summary,
                })),
                None => ok(json!(null)),
            }
        }
        // 文件面板首次打开的初始目录:探测交互 shell 的实时 cwd(见 ssh.rs probe_cwd)
        "ssh:probeCwd" => {
            let req: SessionIdRequest = match parse_payload(payload) {
                Ok(req) => req,
                Err(e) => return err_msg(e),
            };
            match state.ssh.probe_cwd(&req.session_id).await {
                Ok(cwd) => ok(json!({ "cwd": cwd })),
                Err(e) => err_msg(e),
            }
        }
        // 按需延迟探测(AiLink 弹框打开时触发):带 4s 超时测一次 RTT,
        // 成功后推一次 ssh:latency 并回传读数,与 15s 周期探活共用同一把
        // 按会话探测锁(见 ssh.rs probe_latency_and_emit)。
        "ssh:probeLatency" => {
            let req: SessionIdRequest = match parse_payload(payload) {
                Ok(req) => req,
                Err(e) => return err_msg(e),
            };
            match state
                .ssh
                .probe_latency_and_emit(&app, &req.session_id)
                .await
            {
                Ok(ms) => ok(json!({ "sessionId": req.session_id, "latencyMs": ms })),
                Err(e) => err_msg(e),
            }
        }
        "ssh:monitorFocus" => {
            let req: MonitorFocusRequest = match parse_payload(payload) {
                Ok(req) => req,
                Err(e) => return err_msg(e),
            };
            state
                .ssh
                .set_monitor_focus(req.active_session_id, req.drawer_open);
            ok(json!(null))
        }
        "ssh:monitorDiskUsage" => {
            let req: MonitorExtrasRequest = match parse_payload(payload) {
                Ok(req) => req,
                Err(e) => return err_msg(e),
            };
            match crate::monitor::fetch_disk_usage(&state.ssh, &req.session_id, req.force).await {
                Ok(data) => ok(data),
                Err(e) => err_msg(e),
            }
        }
        "ssh:monitorPorts" => {
            let req: MonitorExtrasRequest = match parse_payload(payload) {
                Ok(req) => req,
                Err(e) => return err_msg(e),
            };
            match crate::monitor::fetch_listening_ports(&state.ssh, &req.session_id, req.force)
                .await
            {
                Ok(data) => ok(data),
                Err(e) => err_msg(e),
            }
        }
        "forwards:list" => ok(state.store.list_forwards()),
        "forwards:save" => {
            let req: ForwardRuleRequest = match parse_payload(payload) {
                Ok(req) => req,
                Err(e) => return err_msg(e),
            };
            match state.store.save_forward(req.into_value()) {
                Ok(saved) => ok(saved),
                Err(e) => err_msg(e),
            }
        }
        "forwards:delete" => {
            let req: ForwardIdRequest = match parse_payload(payload) {
                Ok(req) => req,
                Err(e) => return err_msg(e),
            };
            // 先事务提交写盘删除规则，成功后再停止活跃转发；写盘失败时保留规则与监听。
            if let Err(e) = state.store.delete_forward(&req.id) {
                return err_msg(e);
            }
            state
                .forwards
                .stop_async(&app, state.ssh.clone(), &req.id)
                .await;
            ok(json!(null))
        }
        "forward:start" => {
            let req: ForwardRuleRequest = match parse_payload(payload) {
                Ok(req) => req,
                Err(e) => return err_msg(e),
            };
            let rule_id = req.id();
            let rule = req.into_value();
            let store = state.store.clone();
            let check_id = rule_id.clone();
            match state
                .forwards
                .start_checked(app.clone(), state.ssh.clone(), &rule, move || {
                    store.has_forward_rule(&check_id)
                })
                .await
            {
                Ok(_port) => ok(state.forwards.runtime_state(&rule_id)),
                Err(e) => err_msg(e),
            }
        }
        "forward:stop" => {
            let req: ForwardIdRequest = match parse_payload(payload) {
                Ok(req) => req,
                Err(e) => return err_msg(e),
            };
            state
                .forwards
                .stop_async(&app, state.ssh.clone(), &req.id)
                .await;
            ok(json!(null))
        }
        "forward:states" => {
            let req: ForwardStatesRequest = match parse_payload(payload) {
                Ok(req) => req,
                Err(e) => return err_msg(e),
            };
            ok(state.forwards.runtime_states(&req.ids))
        }
        "batch:exec" => batch::batch_exec(app.clone(), state, &payload).await,
        "batch:exportResults" => batch::batch_export_dialog(state, &payload).await,
        "batch:cancel" => {
            let req: BatchCancelRequest = match parse_payload(payload) {
                Ok(req) => req,
                Err(e) => return err_msg(e),
            };
            batch::batch_cancel(state, &req.request_id)
        }
        _ => err_msg(format!("IPC 通道未授权: {}", channel)),
    }
}
