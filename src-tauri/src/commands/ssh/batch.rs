//! 批量命令并发执行与批量结果导出编排。
use super::super::{err_msg, ok, string_array, uid, AppState, RequestRegistration};
use super::session_lifecycle::wait_for_cancel;
use serde_json::{json, Value};
use std::sync::atomic::Ordering;
use std::sync::Arc;

pub(in crate::commands) fn batch_test_export_path(
    directory: Option<std::ffi::OsString>,
    default_name: &str,
) -> Option<std::path::PathBuf> {
    directory
        .filter(|dir| !dir.is_empty())
        .map(|dir| std::path::PathBuf::from(dir).join(default_name))
}

/// The picker is the only authority for the destination; payload paths/names are ignored.
/// Taking owned JSON before awaiting the picker also preserves the frontend snapshot.
pub(in crate::commands) async fn export_batch_results<F, Fut>(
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

pub(in crate::commands) fn batch_output_result(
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

pub(super) fn batch_exec<R: tauri::Runtime + 'static>(
    app: tauri::AppHandle<R>,
    state: &AppState,
    payload: &Value,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value, String>> + Send>> {
    let ssh = state.ssh.clone();
    let store = state.store.clone();
    let aborts = state.batch_aborts.clone();
    let payload = payload.clone();
    Box::pin(async move {
        let mut host_ids = string_array(&payload, "hostIds");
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
                let label = full
                    .as_ref()
                    .map(|host| {
                        format!(
                            "{}@{}",
                            host["username"].as_str().unwrap_or("root"),
                            host["host"].as_str().unwrap_or("")
                        )
                    })
                    .unwrap_or_else(|_| host_id.clone());
                let work = async {
                    let _permit = semaphore.acquire_owned().await.map_err(|e| e.to_string())?;
                    if cancelled.load(Ordering::Acquire) {
                        return Err("已取消".to_string());
                    }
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
                    Ok((code, output, truncated, original_bytes)) => {
                        batch_output_result(code, output, truncated, original_bytes)
                    }
                    Err(error) => json!({
                        "ok": false, "code": null, "output": "", "retainedChars": 0,
                        "originalBytes": null, "outputLimitBytes": 1048576, "truncated": false,
                        "cancelled": error == "已取消", "error": error
                    }),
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
                Err(error) => results.push(json!({
                    "requestId": request_id, "ok": false, "error": format!("任务异常：{}", error)
                })),
            }
        }
        drop(registration);
        ok(json!(results))
    })
}

pub(super) async fn batch_export_dialog(
    state: &AppState,
    payload: &Value,
) -> Result<Value, String> {
    let result = export_batch_results(payload, |default_name| async move {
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

pub(super) fn batch_cancel(state: &AppState, request_id: &str) -> Result<Value, String> {
    if let Some(flag) = state.batch_aborts.lock().unwrap().get(request_id) {
        flag.store(true, Ordering::Release);
    }
    ok(json!(null))
}
