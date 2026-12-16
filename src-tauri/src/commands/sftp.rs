//! `sftp:*`（含断线自愈包装）与 `transfer:*`。
use super::{err_msg, ok, AppState, RequestRegistration};
use serde_json::{json, Value};
use std::sync::atomic::Ordering;
use std::sync::Arc;

/// SFTP 通道死亡特征:缓存通道挂在已死/半死的子通道上时,russh-sftp 的
/// 每请求 10s(现为 30s)超时报 "Timeout",事件循环 EOF 后发送端仍开放则报
/// "session closed"。命中即丢缓存重试一次,新请求自动重新协商通道。
fn sftp_channel_dead(e: &str) -> bool {
    e.contains("Timeout") || e.contains("session closed") || e.contains("UnexpectedEof")
}

async fn sftp_op<R, F, Fut>(
    state: &AppState,
    app: tauri::AppHandle<R>,
    payload: &Value,
    f: F,
) -> Result<Value, String>
where
    R: tauri::Runtime + 'static,
    F: Fn(Arc<russh_sftp::client::SftpSession>, tauri::AppHandle<R>, String, Value) -> Fut + Clone,
    Fut: std::future::Future<Output = Result<Value, String>>,
{
    let sid = payload["sessionId"].as_str().unwrap_or("").to_string();
    let payload = payload.clone();
    // 统一信封:前端 api() 要求 {ok:true,data:...},失败时要求 {ok:false,error}。
    // 此前这里直接返回裸数据,导致文件面板所有操作都被判为失败(报"调用失败")。
    let sftp = match state.ssh.open_sftp(&sid).await {
        Ok(s) => s,
        Err(e) => return err_msg(e),
    };
    match f(sftp, app.clone(), sid.clone(), payload.clone()).await {
        Ok(data) => ok(data),
        Err(e) if sftp_channel_dead(&e) => {
            // 自愈:通道僵死(连接本身正常)→ 丢缓存重建后重试一次;
            // 重试仍失败才报给前端。各操作均幂等:下载/打开重建本地临时文件,
            // 上传走 .part + rename,列目录/stat 只读。
            state.ssh.forget_sftp(&sid).await;
            let sftp = match state.ssh.open_sftp(&sid).await {
                Ok(s) => s,
                Err(e2) => return err_msg(e2),
            };
            match f(sftp, app, sid, payload).await {
                Ok(data) => ok(data),
                Err(_) => err_msg(e),
            }
        }
        Err(e) => err_msg(e),
    }
}

pub(super) async fn dispatch<R: tauri::Runtime + 'static>(
    app: tauri::AppHandle<R>,
    state: &AppState,
    channel: &str,
    payload: Value,
) -> Result<Value, String> {
    match channel {
        // 列出 Windows OpenSSH 远端文件系统的逻辑盘符（非 Windows 主机返回空数组）
        "sftp:drives" => {
            let sid = payload["sessionId"].as_str().unwrap_or("").to_string();
            const PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(4);
            // 超时走 exec_timeout:外层 timeout 取消 exec 会把已开通道裸 drop,
            // 服务端的 MaxSessions 名额就永久少一个。
            match state
                .ssh
                .exec_timeout(&sid, crate::sftp::DRIVES_PROBE_CMD, PROBE_TIMEOUT)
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
            sftp_op(
                &state,
                app.clone(),
                &payload,
                |sftp, _app, _sid, p| async move {
                    crate::sftp::list(&sftp, p["path"].as_str().map(String::from)).await
                },
            )
            .await
        }
        "sftp:statMeta" => {
            let sid = payload["sessionId"].as_str().unwrap_or("").to_string();
            if sid.is_empty() {
                return err_msg("缺少会话 ID");
            }
            let paths: Vec<String> = payload["paths"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            if paths.is_empty() {
                return ok(json!({ "entries": [] }));
            }
            crate::sftp::stat_meta(&state.ssh, &sid, &paths).await
        }
        "sftp:dirSize" => {
            let sid = payload["sessionId"].as_str().unwrap_or("").to_string();
            if sid.is_empty() {
                return err_msg("缺少会话 ID");
            }
            let path = payload["path"].as_str().unwrap_or("");
            crate::sftp::dir_size(&state.ssh, &sid, path)
                .await
                .map(|bytes| json!({ "bytes": bytes }))
        }
        "sftp:mkdir" => {
            sftp_op(
                &state,
                app.clone(),
                &payload,
                |sftp, _app, _sid, p| async move {
                    crate::sftp::mkdir(&sftp, p["path"].as_str().unwrap_or(""))
                        .await
                        .map(|_| json!(null))
                },
            )
            .await
        }
        "sftp:remove" => {
            sftp_op(
                &state,
                app.clone(),
                &payload,
                |sftp, _app, _sid, p| async move {
                    crate::sftp::remove(
                        &sftp,
                        p["path"].as_str().unwrap_or(""),
                        p["isDir"].as_bool().unwrap_or(false),
                        p["recursive"].as_bool().unwrap_or(false),
                    )
                    .await
                    .map(|_| json!(null))
                },
            )
            .await
        }
        "sftp:rename" => {
            sftp_op(
                &state,
                app.clone(),
                &payload,
                |sftp, _app, _sid, p| async move {
                    crate::sftp::rename(
                        &sftp,
                        p["from"].as_str().unwrap_or(""),
                        p["to"].as_str().unwrap_or(""),
                    )
                    .await
                    .map(|_| json!(null))
                },
            )
            .await
        }
        "sftp:chmod" => {
            sftp_op(
                &state,
                app.clone(),
                &payload,
                |sftp, _app, _sid, p| async move {
                    crate::sftp::chmod(
                        &sftp,
                        p["path"].as_str().unwrap_or(""),
                        p["mode"].as_u64().unwrap_or(0o644) as u32,
                    )
                    .await
                    .map(|_| json!(null))
                },
            )
            .await
        }
        "sftp:upload" => {
            // taskId 存在时登记取消标记:任务中心的「取消」在数据块间生效;
            // Registration 存活到上传结束,重复 taskId 的并发提交会被拒绝。
            let reg = match payload["taskId"].as_str() {
                Some(id) if !id.is_empty() => Some(RequestRegistration::new(
                    state.transfer_aborts.clone(),
                    id.to_string(),
                    "任务正在执行",
                )?),
                _ => None,
            };
            let cancel = reg.as_ref().map(|r| r.flag.clone());
            let cancel_c = cancel.clone();
            let r = sftp_op(&state, app.clone(), &payload, |sftp, app, sid, p| {
                let cancel = cancel_c.clone();
                async move {
                    crate::sftp::upload_with_policy(
                        &sftp,
                        app,
                        sid,
                        p["localPath"].as_str().unwrap_or(""),
                        p["remoteDir"].as_str().unwrap_or(""),
                        p["remoteName"].as_str(),
                        p["conflictPolicy"].as_str().unwrap_or("error"),
                        p["taskId"].as_str(),
                        cancel,
                    )
                    .await
                }
            })
            .await;
            drop(reg);
            r
        }
        "sftp:download" => {
            let reg = match payload["taskId"].as_str() {
                Some(id) if !id.is_empty() => Some(RequestRegistration::new(
                    state.transfer_aborts.clone(),
                    id.to_string(),
                    "任务正在执行",
                )?),
                _ => None,
            };
            let cancel = reg.as_ref().map(|r| r.flag.clone());
            let cancel_c = cancel.clone();
            let r = sftp_op(&state, app.clone(), &payload, |sftp, app, sid, p| {
                let cancel = cancel_c.clone();
                async move {
                    crate::sftp::download(
                        sftp.clone(),
                        app,
                        sid,
                        p["remotePath"].as_str().unwrap_or(""),
                        p["localPath"].as_str().unwrap_or(""),
                        "download",
                        p["taskId"].as_str(),
                        cancel,
                    )
                    .await
                }
            })
            .await;
            drop(reg);
            r
        }
        // 目录/批量递归下载:编排与字节都在后端,进度经 sftp:progress 归属任务
        "sftp:downloadTree" => {
            let reg = match payload["taskId"].as_str() {
                Some(id) if !id.is_empty() => Some(RequestRegistration::new(
                    state.transfer_aborts.clone(),
                    id.to_string(),
                    "任务正在执行",
                )?),
                _ => None,
            };
            let cancel = reg.as_ref().map(|r| r.flag.clone());
            let cancel_c = cancel.clone();
            let r = sftp_op(&state, app.clone(), &payload, |sftp, app, sid, p| {
                let cancel = cancel_c.clone();
                async move {
                    crate::sftp::download_tree(
                        &sftp,
                        app,
                        sid,
                        p["remotePath"].as_str().unwrap_or(""),
                        p["localPath"].as_str().unwrap_or(""),
                        p["taskId"].as_str(),
                        cancel,
                    )
                    .await
                }
            })
            .await;
            drop(reg);
            r
        }
        // 双击「打开」:下载到临时目录后交系统默认程序(test_mode 只落盘不拉起)
        "sftp:openRemote" => {
            let test_mode = state.test_mode;
            // 打开前读一次设置(data 锁只握到返回,不跨网络/IO)
            let temp_root = state.store.open_temp_dir();
            sftp_op(&state, app.clone(), &payload, move |sftp, app, sid, p| {
                let temp_root = temp_root.clone();
                async move {
                    crate::sftp::open_remote(
                        sftp.clone(),
                        app,
                        sid,
                        p["remotePath"].as_str().unwrap_or(""),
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
            sftp_op(
                &state,
                app.clone(),
                &payload,
                |sftp, _app, _sid, p| async move {
                    crate::sftp::read_text(
                        &sftp,
                        p["remotePath"].as_str().unwrap_or(""),
                        p["maxBytes"].as_u64(),
                    )
                    .await
                },
            )
            .await
        }
        // 在线编辑写:SHA256 乐观并发校验 + 临时文件原子替换(失败回退原位覆写)
        "sftp:writeText" => {
            sftp_op(
                &state,
                app.clone(),
                &payload,
                |sftp, _app, _sid, p| async move {
                    crate::sftp::write_text(
                        &sftp,
                        p["remotePath"].as_str().unwrap_or(""),
                        p["content"].as_str().unwrap_or(""),
                        p["expectedSha256"].as_str(),
                        p["eol"].as_str(),
                        p["force"].as_bool().unwrap_or(false),
                    )
                    .await
                },
            )
            .await
        }
        // 跨主机复制:提交即返回任务号,编排与进度在后端
        "transfer:copy" => {
            let items: Vec<String> = payload["items"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default();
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
            let sids: Vec<String> = payload["sessionIds"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            ok(json!(state.transfers.active_for_sessions(&sids)))
        }
        // 取消在途上传/下载(按 taskId)
        "sftp:cancel" => {
            let id = payload["taskId"].as_str().unwrap_or("");
            if id.is_empty() {
                return err_msg("缺少 taskId");
            }
            let flag = state.transfer_aborts.lock().unwrap().get(id).cloned();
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
