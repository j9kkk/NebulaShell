//! 批量命令并发执行与批量结果导出编排。
use super::super::{err_msg, ok, string_array, uid, AppState, RequestRegistration};
use crate::config::{extract_host_connection_identity, extract_jump_ids, BatchTargetProjection};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tokio::sync::Notify;

pub(in crate::commands) const BATCH_MAX_PER_HOST_OUTPUT_BYTES: usize = 1024 * 1024;
pub(in crate::commands) const BATCH_TOTAL_OUTPUT_BUDGET_BYTES: usize = 16 * 1024 * 1024;
pub(in crate::commands) const BATCH_PROGRESS_PREVIEW_CHARS: usize = 256;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(in crate::commands) struct BatchTarget {
    pub(in crate::commands) index: usize,
    pub(in crate::commands) host_id: String,
    pub(in crate::commands) label: String,
    pub(in crate::commands) projection: Option<BatchTargetProjection>,
}

#[derive(Clone, Debug)]
pub(in crate::commands) struct LoadedBatchTarget {
    pub(in crate::commands) host: Value,
    pub(in crate::commands) jumps: Vec<Value>,
}

fn batch_cancel_notifiers() -> &'static Mutex<HashMap<usize, Arc<Notify>>> {
    static NOTIFIERS: OnceLock<Mutex<HashMap<usize, Arc<Notify>>>> = OnceLock::new();
    NOTIFIERS.get_or_init(Default::default)
}

struct CancelNotifyGuard {
    key: usize,
    notify: Arc<Notify>,
}

impl CancelNotifyGuard {
    fn register(flag: &Arc<AtomicBool>) -> Self {
        let key = Arc::as_ptr(flag) as usize;
        let notify = Arc::new(Notify::new());
        batch_cancel_notifiers()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(key, notify.clone());
        Self { key, notify }
    }
}

impl Drop for CancelNotifyGuard {
    fn drop(&mut self) {
        batch_cancel_notifiers()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.key);
    }
}

fn notify_batch_cancel(flag: &Arc<AtomicBool>) {
    let key = Arc::as_ptr(flag) as usize;
    let notify = batch_cancel_notifiers()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&key)
        .cloned();
    if let Some(notify) = notify {
        notify.notify_waiters();
    }
}

async fn wait_for_batch_cancel(flag: &AtomicBool, notify: &Notify) {
    while !flag.load(Ordering::Acquire) {
        let notified = notify.notified();
        if flag.load(Ordering::Acquire) {
            break;
        }
        // 正常由 `batch:cancel` 通过 Notify 立即唤醒；超时兜底兼容外部直接置位 AtomicBool。
        let _ = tokio::time::timeout(std::time::Duration::from_millis(50), notified).await;
    }
}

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

/// 按本批目标数量计算单机输出上限：16 台以内保持单机 1 MiB，大批量严格按 16 MiB 总预算均分
/// （不设下限兜底，保证任意规模 `per_host * target_count <= 16 MiB`），避免超大规模批量绕过总预算。
pub(in crate::commands) fn batch_per_host_output_limit(target_count: usize) -> usize {
    let count = target_count.max(1);
    (BATCH_TOTAL_OUTPUT_BUDGET_BYTES / count).min(BATCH_MAX_PER_HOST_OUTPUT_BYTES)
}

fn clamp_utf8_bytes(mut text: String, max_bytes: usize) -> (String, bool) {
    if text.len() <= max_bytes {
        return (text, false);
    }
    let mut cut = max_bytes;
    while cut > 0 && !text.is_char_boundary(cut) {
        cut -= 1;
    }
    text.truncate(cut);
    text.shrink_to_fit();
    (text, true)
}

pub(in crate::commands) fn batch_output_result_with_limit(
    code: i64,
    output: String,
    truncated: bool,
    original_bytes: usize,
    output_limit_bytes: usize,
) -> Value {
    let (output, clamped) = clamp_utf8_bytes(output, output_limit_bytes);
    let truncated = truncated || clamped;
    let retained_bytes = output.len();
    json!({
        "ok": code == 0,
        "code": code,
        "retainedChars": output.chars().count(),
        "retainedBytes": retained_bytes,
        "originalBytes": original_bytes,
        "output": output,
        "truncated": truncated,
        "outputLimitBytes": output_limit_bytes,
        "cancelled": false,
        "error": null,
    })
}

#[cfg(test)]
pub(in crate::commands) fn batch_output_result(
    code: i64,
    output: String,
    truncated: bool,
    original_bytes: usize,
) -> Value {
    batch_output_result_with_limit(
        code,
        output,
        truncated,
        original_bytes,
        BATCH_MAX_PER_HOST_OUTPUT_BYTES,
    )
}

fn truncate_preview_chars(text: &str, max_chars: usize) -> (String, bool) {
    let mut iter = text.char_indices();
    match iter.nth(max_chars) {
        Some((byte_idx, _)) => (text[..byte_idx].to_string(), true),
        None => (text.to_string(), false),
    }
}

/// 构造 `batch:progress` 事件摘要：不携带完整 `output`，仅带短预览与统计元信息，
/// 避免完整输出在事件通道与最终权威响应中重复序列化传输两遍。
pub(in crate::commands) fn batch_progress_summary(full: &Value) -> Value {
    let output = full["output"].as_str().unwrap_or("");
    let (preview, preview_truncated) = truncate_preview_chars(output, BATCH_PROGRESS_PREVIEW_CHARS);
    json!({
        "requestId": full["requestId"],
        "hostId": full["hostId"],
        "host": full["host"],
        "ms": full["ms"],
        "ok": full["ok"],
        "code": full["code"],
        "retainedChars": full["retainedChars"],
        "retainedBytes": full["retainedBytes"],
        "originalBytes": full["originalBytes"],
        "outputLimitBytes": full["outputLimitBytes"],
        "truncated": full["truncated"],
        "cancelled": full["cancelled"],
        "error": full["error"],
        "summaryOnly": true,
        "outputPreview": preview,
        "previewTruncated": preview_truncated,
    })
}

/// 批量启动时只通过配置模块按引用投影选中目标及其跳板链的轻量连接身份快照
/// （不克隆完整 Store、零凭据解密、零完整配置常驻），
/// 真正轮到某个目标执行时再按需调用 `store.host_full` 解密读取目标与整条跳板链并核验未漂移。
pub(in crate::commands) fn snapshot_batch_targets(
    store: &crate::config::Store,
    host_ids: &[String],
) -> Vec<BatchTarget> {
    let projections = store.project_batch_targets(host_ids);
    host_ids
        .iter()
        .zip(projections)
        .enumerate()
        .map(|(index, (host_id, projection))| {
            let label = projection
                .as_ref()
                .map(|p| format!("{}@{}", p.identity.username, p.identity.host))
                .unwrap_or_else(|| host_id.clone());
            BatchTarget {
                index,
                host_id: host_id.clone(),
                label,
                projection,
            }
        })
        .collect()
}

/// 按需解密读取单台目标配置及其实际连接使用的整条跳板链，
/// 并逐跳复核目标身份、跳板 ID 顺序与每跳连接身份均与批量启动快照一致。
pub(in crate::commands) fn load_target_host(
    store: &crate::config::Store,
    target: &BatchTarget,
) -> Result<LoadedBatchTarget, String> {
    let Some(expected) = target.projection.as_ref() else {
        return Err(format!("主机不存在: {}", target.host_id));
    };
    let host = store.host_full(&target.host_id)?;
    let actual_identity = extract_host_connection_identity(&host);
    let actual_jump_ids = extract_jump_ids(&host);
    let jump_ids_match = actual_jump_ids.len() == expected.jump_chain.len()
        && actual_jump_ids
            .iter()
            .zip(expected.jump_chain.iter())
            .all(|(actual_id, hop)| actual_id == &hop.host_id);
    if actual_identity != expected.identity || !jump_ids_match {
        return Err("目标主机配置已变更，已跳过执行".to_string());
    }
    let mut jumps = Vec::with_capacity(expected.jump_chain.len());
    for expected_hop in &expected.jump_chain {
        let Some(expected_hop_identity) = expected_hop.identity.as_ref() else {
            return Err(format!("跳板: 主机不存在: {}", expected_hop.host_id));
        };
        let jump = store
            .host_full(&expected_hop.host_id)
            .map_err(|_| "目标主机跳板链配置已变更，已跳过执行".to_string())?;
        let actual_hop_identity = extract_host_connection_identity(&jump);
        if actual_hop_identity != *expected_hop_identity {
            return Err("目标主机跳板链配置已变更，已跳过执行".to_string());
        }
        jumps.push(jump);
    }
    Ok(LoadedBatchTarget { host, jumps })
}

fn enforce_batch_output_budget(
    out: &mut Value,
    output_limit_bytes: usize,
    remaining_budget: &AtomicUsize,
) {
    let Some(raw) = out.get("output").and_then(Value::as_str) else {
        return;
    };
    let decoded_len = raw.len();
    let want = decoded_len.min(output_limit_bytes);
    let mut cur = remaining_budget.load(Ordering::Acquire);
    let granted = loop {
        let take = cur.min(want);
        match remaining_budget.compare_exchange_weak(
            cur,
            cur - take,
            Ordering::AcqRel,
            Ordering::Acquire,
        ) {
            Ok(_) => break take,
            Err(actual) => cur = actual,
        }
    };
    if granted < decoded_len {
        let (clamped, _) = clamp_utf8_bytes(raw.to_string(), granted);
        let unused = granted - clamped.len();
        if unused > 0 {
            remaining_budget.fetch_add(unused, Ordering::AcqRel);
        }
        let retained_chars = clamped.chars().count();
        let retained_bytes = clamped.len();
        if out["originalBytes"].is_null() {
            out["originalBytes"] = json!(decoded_len);
        }
        out["output"] = json!(clamped);
        out["retainedChars"] = json!(retained_chars);
        out["retainedBytes"] = json!(retained_bytes);
        out["truncated"] = json!(true);
    } else if out.get("retainedBytes").is_none() {
        out["retainedBytes"] = json!(decoded_len);
    }
}

fn batch_error_result(
    request_id: &str,
    target: &BatchTarget,
    output_limit_bytes: usize,
    ms: u64,
    error: String,
) -> Value {
    json!({
        "requestId": request_id,
        "hostId": target.host_id,
        "host": target.label,
        "ms": ms,
        "ok": false,
        "code": null,
        "output": "",
        "retainedChars": 0,
        "retainedBytes": 0,
        "originalBytes": null,
        "outputLimitBytes": output_limit_bytes,
        "truncated": false,
        "cancelled": error == "已取消",
        "error": error,
    })
}

/// 固定并发度 worker 池：仅启动 `min(parallel, targets.len())` 个常驻协程按序领取目标，
/// 取消时立刻停止领取新目标，直接为未启动目标补齐取消结果并按原顺序返回权威结果。
pub(in crate::commands) async fn run_batch_pool<F, Fut, P>(
    targets: Vec<BatchTarget>,
    parallel: usize,
    request_id: String,
    cancelled: Arc<AtomicBool>,
    cancel_notify: Arc<Notify>,
    output_limit_bytes: usize,
    on_progress: P,
    exec_one: F,
) -> Vec<Value>
where
    F: Fn(BatchTarget, Arc<AtomicBool>, Arc<Notify>, usize) -> Fut + Send + Sync + 'static,
    Fut: std::future::Future<Output = Value> + Send + 'static,
    P: Fn(Value) + Send + Sync + 'static,
{
    let total = targets.len();
    if total == 0 {
        return Vec::new();
    }
    let worker_count = parallel.max(1).min(total);
    let targets = Arc::new(targets);
    let next_index = Arc::new(AtomicUsize::new(0));
    let remaining_budget = Arc::new(AtomicUsize::new(BATCH_TOTAL_OUTPUT_BUDGET_BYTES));
    let slots: Arc<Mutex<Vec<Option<Value>>>> = Arc::new(Mutex::new(vec![None; total]));
    let on_progress = Arc::new(on_progress);
    let exec_one = Arc::new(exec_one);

    let mut workers = Vec::with_capacity(worker_count);
    for _ in 0..worker_count {
        let targets = targets.clone();
        let next_index = next_index.clone();
        let remaining_budget = remaining_budget.clone();
        let slots = slots.clone();
        let cancelled = cancelled.clone();
        let cancel_notify = cancel_notify.clone();
        let on_progress = on_progress.clone();
        let exec_one = exec_one.clone();
        workers.push(tokio::spawn(async move {
            loop {
                if cancelled.load(Ordering::Acquire) {
                    break;
                }
                let idx = next_index.fetch_add(1, Ordering::AcqRel);
                let Some(target) = targets.get(idx).cloned() else {
                    break;
                };
                let slot_index = target.index;
                let mut out = exec_one(
                    target,
                    cancelled.clone(),
                    cancel_notify.clone(),
                    output_limit_bytes,
                )
                .await;
                enforce_batch_output_budget(&mut out, output_limit_bytes, &remaining_budget);
                on_progress(batch_progress_summary(&out));
                slots.lock().unwrap()[slot_index] = Some(out);
            }
        }));
    }

    let mut join_error: Option<String> = None;
    for worker in workers {
        if let Err(error) = worker.await {
            if join_error.is_none() {
                join_error = Some(format!("任务异常：{}", error));
            }
        }
    }

    let is_cancelled = cancelled.load(Ordering::Acquire);
    let mut taken = slots.lock().unwrap();
    let mut results = Vec::with_capacity(total);
    for (idx, slot) in taken.iter_mut().enumerate() {
        let out = match slot.take() {
            Some(existing) => existing,
            None => {
                let target = &targets[idx];
                let out = if is_cancelled {
                    batch_error_result(&request_id, target, output_limit_bytes, 0, "已取消".into())
                } else {
                    batch_error_result(
                        &request_id,
                        target,
                        output_limit_bytes,
                        0,
                        join_error
                            .clone()
                            .unwrap_or_else(|| "任务异常：未产生执行结果".into()),
                    )
                };
                on_progress(batch_progress_summary(&out));
                out
            }
        };
        results.push(out);
    }
    results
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
        let notify_guard = CancelNotifyGuard::register(&cancelled);
        let cancel_notify = notify_guard.notify.clone();
        let targets = snapshot_batch_targets(&store, &host_ids);
        let output_limit_bytes = batch_per_host_output_limit(targets.len());
        let timeout_ms = payload["timeoutMs"]
            .as_u64()
            .unwrap_or(30000)
            .clamp(1000, 600000);
        let parallel = payload["maxParallel"].as_u64().unwrap_or(5).clamp(1, 10) as usize;

        let progress_app = app.clone();
        let exec_app = app.clone();
        let exec_request_id = request_id.clone();
        let results = run_batch_pool(
            targets,
            parallel,
            request_id,
            cancelled,
            cancel_notify,
            output_limit_bytes,
            move |summary| {
                crate::events::emit_evt(&progress_app, "batch:progress", summary);
            },
            move |target, cancelled, cancel_notify, output_limit| {
                let app = exec_app.clone();
                let ssh = ssh.clone();
                let store = store.clone();
                let command = command.clone();
                let request_id = exec_request_id.clone();
                async move {
                    let started = std::time::Instant::now();
                    if cancelled.load(Ordering::Acquire) {
                        return batch_error_result(
                            &request_id,
                            &target,
                            output_limit,
                            0,
                            "已取消".into(),
                        );
                    }
                    let session_id = format!("batch-{}", uid());
                    let connect_started = AtomicBool::new(false);
                    let work = async {
                        let loaded = load_target_host(&store, &target)?;
                        // `timeout_ms` 是这台主机的总预算(连接 + 执行),执行阶段走 exec_limited_timeout 避免裸 drop 泄漏 MaxSessions。
                        let deadline = tokio::time::Instant::now()
                            + std::time::Duration::from_millis(timeout_ms);
                        connect_started.store(true, Ordering::Release);
                        tokio::time::timeout_at(
                            deadline,
                            ssh.connect_with_jumps(
                                app.clone(),
                                loaded.host,
                                loaded.jumps,
                                session_id.clone(),
                            ),
                        )
                        .await
                        .map_err(|_| "连接或执行超时".to_string())??;
                        let remaining =
                            deadline.saturating_duration_since(tokio::time::Instant::now());
                        if remaining.is_zero() {
                            return Err("连接或执行超时".to_string());
                        }
                        ssh.exec_limited_timeout(&session_id, &command, output_limit, remaining)
                            .await
                    };
                    let result = tokio::select! {
                        biased;
                        _ = wait_for_batch_cancel(&cancelled, &cancel_notify) => Err("已取消".to_string()),
                        result = work => result,
                    };
                    if connect_started.load(Ordering::Acquire) {
                        ssh.disconnect(&session_id).await;
                    }
                    let ms = started.elapsed().as_millis() as u64;
                    match result {
                        Ok((code, output, truncated, original_bytes)) => {
                            let mut out = batch_output_result_with_limit(
                                code,
                                output,
                                truncated,
                                original_bytes,
                                output_limit,
                            );
                            out["requestId"] = json!(request_id);
                            out["hostId"] = json!(target.host_id);
                            out["host"] = json!(target.label);
                            out["ms"] = json!(ms);
                            out
                        }
                        Err(error) => {
                            batch_error_result(&request_id, &target, output_limit, ms, error)
                        }
                    }
                }
            },
        )
        .await;

        drop(notify_guard);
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
    let flag = state.batch_aborts.lock().unwrap().get(request_id).cloned();
    if let Some(flag) = flag {
        flag.store(true, Ordering::Release);
        notify_batch_cancel(&flag);
    }
    ok(json!(null))
}
