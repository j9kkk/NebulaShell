//! `sftp:*`（含强类型请求解析与断线自愈执行器）与 `transfer:*` 薄 IPC 分发层。
mod ops;
mod requests;

use super::{err_msg, ok, parse_payload, string_array, AppState};
use ops::{sftp_mutate_op, sftp_readonly_op, with_transfer_abort};
use requests::*;
use serde_json::{json, Value};
use std::sync::atomic::Ordering;
use std::sync::Arc;

#[cfg(test)]
pub(in crate::commands) use ops::register_transfer_abort;

pub(super) async fn dispatch<R: tauri::Runtime + 'static>(
    app: tauri::AppHandle<R>,
    state: &AppState,
    channel: &str,
    payload: Value,
) -> Result<Value, String> {
    match channel {
        // 列出 Windows OpenSSH 远端文件系统的逻辑盘符（非 Windows 主机返回空数组）
        "sftp:drives" => {
            let req: SftpSessionRequest = match parse_payload(payload) {
                Ok(req) => req,
                Err(e) => return err_msg(e),
            };
            const PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(4);
            // 超时走 exec_timeout:外层 timeout 取消 exec 会把已开通道裸 drop,
            // 服务端的 MaxSessions 名额就永久少一个。
            match state
                .ssh
                .exec_timeout(
                    &req.session_id,
                    crate::sftp::DRIVES_PROBE_CMD,
                    PROBE_TIMEOUT,
                )
                .await
            {
                Ok((_, out)) => ok(json!({ "drives": crate::sftp::parse_windows_drives(&out) })),
                // 超时沿用旧行为:盘符列表按空处理(非 Windows 主机/慢链路都不该
                // 让文件面板弹错)。
                Err(e) if e == crate::ssh::EXEC_TIMEOUT_MSG => ok(json!({ "drives": [] })),
                Err(e) => err_msg(e),
            }
        }
        "sftp:list" => {
            let req: SftpListRequest = match parse_payload(payload) {
                Ok(req) => req,
                Err(e) => return err_msg(e),
            };
            let path = req.path.clone();
            sftp_readonly_op(
                state,
                app.clone(),
                req.session_id,
                move |sftp, _app, _sid| {
                    let path = path.clone();
                    async move { crate::sftp::list(&sftp, path).await }
                },
            )
            .await
        }
        "sftp:statMeta" => {
            let req: SftpStatMetaRequest = match parse_payload(payload) {
                Ok(req) => req,
                Err(e) => return err_msg(e),
            };
            if req.session_id.is_empty() {
                return err_msg("缺少会话 ID");
            }
            if req.paths.is_empty() {
                return ok(json!({ "entries": [] }));
            }
            match crate::sftp::stat_meta(&state.ssh, &req.session_id, &req.paths).await {
                Ok(data) => ok(data),
                Err(e) => err_msg(e),
            }
        }
        "sftp:dirSize" => {
            let req: SftpPathRequest = match parse_payload(payload) {
                Ok(req) => req,
                Err(e) => return err_msg(e),
            };
            if req.session_id.is_empty() {
                return err_msg("缺少会话 ID");
            }
            match crate::sftp::dir_size(&state.ssh, &req.session_id, &req.path).await {
                Ok(bytes) => ok(json!({ "bytes": bytes })),
                Err(e) => err_msg(e),
            }
        }
        "sftp:mkdir" => {
            let req: SftpPathRequest = match parse_payload(payload) {
                Ok(req) => req,
                Err(e) => return err_msg(e),
            };
            sftp_mutate_op(
                state,
                app.clone(),
                req.session_id,
                move |sftp, _app, _sid| async move {
                    crate::sftp::mkdir(&sftp, &req.path)
                        .await
                        .map(|_| json!(null))
                },
            )
            .await
        }
        "sftp:remove" => {
            let req: SftpRemoveRequest = match parse_payload(payload) {
                Ok(req) => req,
                Err(e) => return err_msg(e),
            };
            // 变更操作绝不经 sftp_op 自动重放：超时/断连时远端可能已完成部分或全部删除，
            // 重放既可能跨连接 epoch，也可能误删后续同名重建的文件/目录。
            // 仅在命中通道死亡特征时按原连接 epoch 失效缓存，直接返回错误让前端刷新列表。
            let (epoch, sftp) = match state.ssh.open_sftp_with_epoch(&req.session_id).await {
                Ok(pair) => pair,
                Err(e) => return err_msg(e),
            };
            match crate::sftp::remove_checked(&sftp, &req.path, req.is_dir, req.recursive).await {
                Ok(()) => ok(json!(null)),
                Err(err) => {
                    if err.channel_dead {
                        state
                            .ssh
                            .forget_sftp_if_match(&req.session_id, epoch, &sftp)
                            .await;
                    }
                    err_msg(err.message)
                }
            }
        }
        "sftp:rename" => {
            let req: SftpRenameRequest = match parse_payload(payload) {
                Ok(req) => req,
                Err(e) => return err_msg(e),
            };
            sftp_mutate_op(
                state,
                app.clone(),
                req.session_id,
                move |sftp, _app, _sid| async move {
                    crate::sftp::rename(&sftp, &req.from, &req.to)
                        .await
                        .map(|_| json!(null))
                },
            )
            .await
        }
        "sftp:chmod" => {
            let req: SftpChmodRequest = match parse_payload(payload) {
                Ok(req) => req,
                Err(e) => return err_msg(e),
            };
            let mode = req.mode.unwrap_or(0o644) as u32;
            sftp_mutate_op(
                state,
                app.clone(),
                req.session_id,
                move |sftp, _app, _sid| async move {
                    crate::sftp::chmod(&sftp, &req.path, mode)
                        .await
                        .map(|_| json!(null))
                },
            )
            .await
        }
        "sftp:upload" => {
            let req: SftpUploadRequest = match parse_payload(payload) {
                Ok(req) => req,
                Err(e) => return err_msg(e),
            };
            let task_id = req.task_id.clone();
            let sid = req.session_id.clone();
            with_transfer_abort(state, task_id.as_deref(), |cancel| {
                sftp_mutate_op(state, app.clone(), sid, move |sftp, app, sid| async move {
                    crate::sftp::upload_with_policy(
                        &sftp,
                        app,
                        sid,
                        &req.local_path,
                        &req.remote_dir,
                        req.remote_name.as_deref(),
                        req.conflict_policy.as_deref().unwrap_or("error"),
                        req.task_id.as_deref(),
                        cancel,
                    )
                    .await
                })
            })
            .await
        }
        "sftp:download" => {
            let req: SftpDownloadRequest = match parse_payload(payload) {
                Ok(req) => req,
                Err(e) => return err_msg(e),
            };
            let task_id = req.task_id.clone();
            let sid = req.session_id.clone();
            with_transfer_abort(state, task_id.as_deref(), |cancel| {
                sftp_readonly_op(state, app.clone(), sid, move |sftp, app, sid| {
                    let cancel = cancel.clone();
                    let req = req.clone();
                    async move {
                        crate::sftp::download(
                            sftp.clone(),
                            app,
                            sid,
                            &req.remote_path,
                            &req.local_path,
                            "download",
                            req.task_id.as_deref(),
                            cancel,
                        )
                        .await
                    }
                })
            })
            .await
        }
        // 目录/批量递归下载:编排与字节都在后端,进度经 sftp:progress 归属任务;
        // 跨同代次重试共享 DownloadTreeState，跳过已落盘文件避免重复下载或生成 `(1)` 副本。
        "sftp:downloadTree" => {
            let req: SftpDownloadRequest = match parse_payload(payload) {
                Ok(req) => req,
                Err(e) => return err_msg(e),
            };
            let task_id = req.task_id.clone();
            let sid = req.session_id.clone();
            with_transfer_abort(state, task_id.as_deref(), |cancel| {
                let tree_state = Arc::new(tokio::sync::Mutex::new(
                    crate::sftp::DownloadTreeState::default(),
                ));
                sftp_readonly_op(state, app.clone(), sid, move |sftp, app, sid| {
                    let cancel = cancel.clone();
                    let tree_state = tree_state.clone();
                    let req = req.clone();
                    async move {
                        let mut st = tree_state.lock().await;
                        crate::sftp::download_tree_with_state(
                            &sftp,
                            app,
                            sid,
                            &req.remote_path,
                            &req.local_path,
                            req.task_id.as_deref(),
                            cancel,
                            &mut st,
                        )
                        .await
                    }
                })
            })
            .await
        }
        // 双击「打开」:下载到临时目录后交系统默认程序(test_mode 只落盘不拉起)
        "sftp:openRemote" => {
            let req: SftpOpenRemoteRequest = match parse_payload(payload) {
                Ok(req) => req,
                Err(e) => return err_msg(e),
            };
            let test_mode = state.test_mode;
            // 打开前读一次设置(data 锁只握到返回,不跨网络/IO)
            let temp_root = state.store.open_temp_dir();
            let remote_path = req.remote_path.clone();
            sftp_readonly_op(state, app.clone(), req.session_id, move |sftp, app, sid| {
                let temp_root = temp_root.clone();
                let remote_path = remote_path.clone();
                async move {
                    crate::sftp::open_remote(
                        sftp.clone(),
                        app,
                        sid,
                        &remote_path,
                        &temp_root,
                        test_mode,
                    )
                    .await
                }
            })
            .await
        }
        // 在线编辑读:stat → 上限/类型校验 → 读全量 → 二进制判定 + SHA256 + eol
        "sftp:readText" => {
            let req: SftpReadTextRequest = match parse_payload(payload) {
                Ok(req) => req,
                Err(e) => return err_msg(e),
            };
            let remote_path = req.remote_path.clone();
            let max_bytes = req.max_bytes;
            sftp_readonly_op(
                state,
                app.clone(),
                req.session_id,
                move |sftp, _app, _sid| {
                    let remote_path = remote_path.clone();
                    async move { crate::sftp::read_text(&sftp, &remote_path, max_bytes).await }
                },
            )
            .await
        }
        // 在线编辑写:SHA256 乐观并发校验 + 临时文件原子替换(失败回退原位覆写)，绝不自动重放
        "sftp:writeText" => {
            let req: SftpWriteTextRequest = match parse_payload(payload) {
                Ok(req) => req,
                Err(e) => return err_msg(e),
            };
            sftp_mutate_op(
                state,
                app.clone(),
                req.session_id,
                move |sftp, _app, _sid| async move {
                    crate::sftp::write_text(
                        &sftp,
                        &req.remote_path,
                        &req.content,
                        req.expected_sha256.as_deref(),
                        req.eol.as_deref(),
                        req.force,
                    )
                    .await
                },
            )
            .await
        }
        // 跨主机复制:提交即返回任务号,编排与进度在后端
        "transfer:copy" => {
            let items = string_array(&payload, "items");
            match state
                .transfers
                .submit_copy(
                    app,
                    payload["srcSessionId"].as_str().unwrap_or(""),
                    payload["srcDir"].as_str().unwrap_or(""),
                    payload["srcEpoch"].as_u64(),
                    payload["dstSessionId"].as_str().unwrap_or(""),
                    payload["dstDir"].as_str().unwrap_or(""),
                    payload["dstEpoch"].as_u64(),
                    items,
                    payload["batchId"].as_str().unwrap_or(""),
                    payload["autoRename"].as_bool().unwrap_or(false),
                )
                .await
            {
                Ok(v) => ok(v),
                Err(e) => err_msg(e),
            }
        }
        "transfer:cancel" => ok(state
            .transfers
            .cancel(payload["taskId"].as_str().unwrap_or(""))?),
        "transfer:resolve" => {
            let r = state
                .transfers
                .resolve_conflict(
                    payload["taskId"].as_str().unwrap_or(""),
                    payload["conflictId"].as_str().unwrap_or(""),
                    payload["decision"].clone(),
                )
                .await;
            ok(r?)
        }
        "transfer:list" => ok(json!(state.transfers.list())),
        "transfer:activeFor" => {
            let sids = string_array(&payload, "sessionIds");
            ok(json!(state.transfers.active_for_sessions(&sids)))
        }
        // 取消在途上传/下载(按 taskId)
        "sftp:cancel" => {
            let req: SftpCancelRequest = match parse_payload(payload) {
                Ok(req) => req,
                Err(e) => return err_msg(e),
            };
            if req.task_id.is_empty() {
                return err_msg("缺少 taskId");
            }
            let flag = state
                .transfer_aborts
                .lock()
                .unwrap()
                .get(&req.task_id)
                .cloned();
            match flag {
                Some(flag) => {
                    flag.store(true, Ordering::Release);
                    ok(json!({ "ok": true }))
                }
                None => ok(json!({ "ok": false, "gone": true })),
            }
        }
        _ => err_msg(format!("IPC 通道未授权: {}", channel)),
    }
}
