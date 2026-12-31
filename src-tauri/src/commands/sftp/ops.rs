//! SFTP 通道自愈执行器（只读同代次重试 / 非幂等禁止重放）与传输取消登记辅助。
use super::super::{err_msg, ok, AppState, RequestRegistration};
use serde_json::Value;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

/// SFTP 通道死亡特征:缓存通道挂在已死/半死的子通道上时,russh-sftp 的
/// 每请求 10s(现为 30s)超时报 "Timeout",事件循环 EOF 后发送端仍开放则报
/// "session closed"。命中即丢缓存重试一次,新请求自动重新协商通道。
fn sftp_channel_dead(e: &str) -> bool {
    crate::sftp::is_channel_dead_error(e)
}

/// 只读 SFTP 操作执行器（list / download / downloadTree / openRemote / readText）：
/// 1. 绑定原连接 `(epoch, sftp)`；
/// 2. 命中通道死亡特征时按 `(epoch, Arc::ptr_eq)` 条件清理缓存，仅在当前会话仍处于
///    同一 `epoch` 时重开 SFTP 重试 1 次；
/// 3. 重试建连失败或重试执行仍失败时，错误信息必须同时保留首次与重试两次失败原因。
pub(super) async fn sftp_readonly_op<R, F, Fut>(
    state: &AppState,
    app: tauri::AppHandle<R>,
    sid: String,
    f: F,
) -> Result<Value, String>
where
    R: tauri::Runtime + 'static,
    F: Fn(Arc<russh_sftp::client::SftpSession>, tauri::AppHandle<R>, String) -> Fut + Clone,
    Fut: std::future::Future<Output = Result<Value, String>>,
{
    // 统一信封:前端 api() 要求 {ok:true,data:...},失败时要求 {ok:false,error}。
    let (epoch, sftp) = match state.ssh.open_sftp_with_epoch(&sid).await {
        Ok(pair) => pair,
        Err(e) => return err_msg(e),
    };
    match f(sftp.clone(), app.clone(), sid.clone()).await {
        Ok(data) => ok(data),
        Err(first_err) if sftp_channel_dead(&first_err) => {
            state.ssh.forget_sftp_if_match(&sid, epoch, &sftp).await;
            let sftp2 = match state.ssh.open_sftp_for_epoch(&sid, epoch).await {
                Ok(s) => s,
                Err(reopen_err) => {
                    return err_msg(format!("首次失败: {first_err}；重试建连失败: {reopen_err}"));
                }
            };
            match f(sftp2.clone(), app, sid.clone()).await {
                Ok(data) => ok(data),
                Err(retry_err) => {
                    if sftp_channel_dead(&retry_err) {
                        state.ssh.forget_sftp_if_match(&sid, epoch, &sftp2).await;
                    }
                    err_msg(format!("首次失败: {first_err}；重试失败: {retry_err}"))
                }
            }
        }
        Err(e) => err_msg(e),
    }
}

/// 非幂等变更 SFTP 操作执行器（mkdir / rename / chmod / upload / writeText）：
/// 禁止在超时或通道死亡时自动重放，避免远端已落盘但应答丢失导致的重复写入或状态错乱；
/// 命中通道死亡特征时仅按原 `(epoch, Arc::ptr_eq)` 清理缓存并直接返回失败信封。
pub(super) async fn sftp_mutate_op<R, F, Fut>(
    state: &AppState,
    app: tauri::AppHandle<R>,
    sid: String,
    f: F,
) -> Result<Value, String>
where
    R: tauri::Runtime + 'static,
    F: FnOnce(Arc<russh_sftp::client::SftpSession>, tauri::AppHandle<R>, String) -> Fut,
    Fut: std::future::Future<Output = Result<Value, String>>,
{
    let (epoch, sftp) = match state.ssh.open_sftp_with_epoch(&sid).await {
        Ok(pair) => pair,
        Err(e) => return err_msg(e),
    };
    match f(sftp.clone(), app, sid.clone()).await {
        Ok(data) => ok(data),
        Err(e) => {
            if sftp_channel_dead(&e) {
                state.ssh.forget_sftp_if_match(&sid, epoch, &sftp).await;
            }
            err_msg(e)
        }
    }
}

fn register_transfer_abort_id(
    state: &AppState,
    task_id: Option<&str>,
) -> Result<Option<RequestRegistration>, String> {
    match task_id {
        Some(id) if !id.is_empty() => Ok(Some(RequestRegistration::new(
            state.transfer_aborts.clone(),
            id.to_string(),
            "任务正在执行",
        )?)),
        _ => Ok(None),
    }
}

/// 可选任务取消登记：taskId 存在时在 `transfer_aborts` 登记直到传输结束，重复 taskId 被拒。
#[cfg(test)]
pub(in crate::commands) fn register_transfer_abort(
    state: &AppState,
    payload: &Value,
) -> Result<Option<RequestRegistration>, String> {
    register_transfer_abort_id(state, payload["taskId"].as_str())
}

/// 在单次 SFTP 传输生命周期内持有取消登记，并额外提供与 `sftp:cancel` 共享同一把锁的
/// 发布提交门闩（`PublishGate`）：
/// - 若 `sftp:cancel` 先拿到锁，会置位取消标志并返回 `ok:true`，门闩随后返回 `false` 阻止发布；
/// - 若发布门闩先拿到锁且未取消，会原子摘除取消登记并返回 `true`，此后 `sftp:cancel` 返回 `gone:true`。
pub(crate) async fn with_transfer_abort_gate<F, Fut>(
    state: &AppState,
    task_id: Option<&str>,
    f: F,
) -> Result<Value, String>
where
    F: FnOnce(Option<Arc<AtomicBool>>, Option<crate::sftp::PublishGate>) -> Fut,
    Fut: std::future::Future<Output = Result<Value, String>>,
{
    let reg = register_transfer_abort_id(state, task_id)?;
    let cancel = reg.as_ref().map(|r| r.flag.clone());
    let gate = reg.as_ref().zip(task_id).map(|(r, id)| {
        let registry = state.transfer_aborts.clone();
        let id = id.to_string();
        let flag = r.flag.clone();
        Arc::new(move || -> bool {
            let mut aborts = registry.lock().unwrap();
            if flag.load(Ordering::Acquire) {
                return false;
            }
            if aborts.get(&id).is_some_and(|cur| Arc::ptr_eq(cur, &flag)) {
                aborts.remove(&id);
            }
            true
        }) as crate::sftp::PublishGate
    });
    let res = f(cancel, gate).await;
    drop(reg);
    res
}

/// 同 [`with_transfer_abort_gate`]，额外提供与 `sftp:cancel` 共享同一 `transfer_aborts` 锁的
/// `PauseGate`：暂停保存完成后原子确认意图未被升级为取消并摘除登记，彻底封堵 Pause→Cancel 竞态。
pub(crate) async fn with_transfer_abort_and_pause_gate<F, Fut>(
    state: &AppState,
    task_id: Option<&str>,
    f: F,
) -> Result<Value, String>
where
    F: FnOnce(
        Option<Arc<AtomicBool>>,
        Option<crate::sftp::PublishGate>,
        Option<crate::sftp::PauseGate>,
    ) -> Fut,
    Fut: std::future::Future<Output = Result<Value, String>>,
{
    let reg = register_transfer_abort_id(state, task_id)?;
    let cancel = reg.as_ref().map(|r| r.flag.clone());
    let publish_gate = reg.as_ref().zip(task_id).map(|(r, id)| {
        let registry = state.transfer_aborts.clone();
        let id = id.to_string();
        let flag = r.flag.clone();
        Arc::new(move || -> bool {
            let mut aborts = registry.lock().unwrap();
            if flag.load(Ordering::Acquire) {
                return false;
            }
            if aborts.get(&id).is_some_and(|cur| Arc::ptr_eq(cur, &flag)) {
                aborts.remove(&id);
            }
            true
        }) as crate::sftp::PublishGate
    });
    let pause_gate = reg.as_ref().zip(task_id).map(|(r, id)| {
        let registry = state.transfer_aborts.clone();
        let id = id.to_string();
        let flag = r.flag.clone();
        Arc::new(move |want_pause: bool| -> crate::sftp::TerminalGateOutcome {
            let mut aborts = registry.lock().unwrap();
            let intent = crate::sftp::stop_intent_of(Some(&id));
            let cancelled_flag = flag.load(Ordering::Acquire);
            let outcome = if want_pause {
                if intent == Some(crate::sftp::StopIntent::Pause) {
                    crate::sftp::TerminalGateOutcome::PauseRequested
                } else {
                    crate::sftp::TerminalGateOutcome::Cancelled
                }
            } else if !cancelled_flag {
                crate::sftp::TerminalGateOutcome::Allow
            } else if intent == Some(crate::sftp::StopIntent::Pause) {
                crate::sftp::TerminalGateOutcome::PauseRequested
            } else {
                crate::sftp::TerminalGateOutcome::Cancelled
            };
            if outcome != crate::sftp::TerminalGateOutcome::Cancelled
                && aborts.get(&id).is_some_and(|cur| Arc::ptr_eq(cur, &flag))
            {
                aborts.remove(&id);
            }
            outcome
        }) as crate::sftp::PauseGate
    });
    let res = f(cancel, publish_gate, pause_gate).await;
    drop(reg);
    res
}
