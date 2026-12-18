//! `log:*` / `sessionLog:*` 与录制桥接辅助（连接即录、查重护栏、录像文件元信息）。
use super::{emit_log_state, err_msg, host_meta_of, ok, resolve_log_dir, AppState, HostMeta};
use crate::config::Store;
use crate::session_log::LogEntry;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::Manager;

mod guard;
#[cfg(test)]
mod tests;

/// 改名前/删除前的活跃录制护栏文案。
pub(super) const CAST_RECORDING_BUSY: &str = "该录像正在录制中，请先停止录制";

/// 活跃录制判定(纯函数,便于单测):日志表里仍有**在写**的条目,其文件
/// canonical 后等于 `path` 时即为正在录制。`path` 由 `cast_in_log_dir`
/// 规范化过(目标文件必须存在),条目一侧现做 canonicalize 才能可靠比较。
pub(super) fn active_recording_of<'a, I>(entries: I, path: &Path) -> bool
where
    I: IntoIterator<Item = (&'a Path, bool)>,
{
    entries
        .into_iter()
        .any(|(file, active)| active && file.canonicalize().map(|p| p == path).unwrap_or(false))
}

/// 重命名 / 删除共用的护栏:命中活跃录制时返回中文拒绝理由,否则 None。
/// 两个命令都必须先过这一关再动文件 —— 录制继续写旧句柄而列表已换名,
/// 是最难解释的一种数据丢失。
pub(super) fn cast_busy_reason<'a, I>(entries: I, path: &Path) -> Option<String>
where
    I: IntoIterator<Item = (&'a Path, bool)>,
{
    active_recording_of(entries, path).then(|| CAST_RECORDING_BUSY.to_string())
}

pub(super) fn open_log_file_checked(
    dir: &Path,
    label: &str,
    stamp: &str,
    ext: &str,
) -> Result<(PathBuf, std::fs::File), String> {
    crate::session_log::open_log_file_ext(dir, label, stamp, ext).map_err(|e| {
        format!(
            "无法创建录制文件 {}_{}.{}：{}",
            label,
            stamp,
            ext,
            crate::session_log::friendly_io_error(&e)
        )
    })
}

pub(super) fn file_name_of(path: &str) -> String {
    std::path::Path::new(path)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default()
}

/// `log:start` 的格式决策:payload 显式传 `format` 时优先(测试与脚本用),
/// 正常入口一律不传,沿用全局 `settings.sessionLog.format`(缺省 cast 录像)。
pub(super) fn resolve_start_format(
    requested: Option<&str>,
    global: &str,
) -> crate::session_log::LogFormat {
    crate::session_log::LogFormat::parse(requested.unwrap_or(global))
}

/// `settings.sessionLog.format` 的读取口径:缺失/非字符串时回落默认 cast。
/// 设置页显示的也是 cast(见 settings.js),两边必须同口径,否则手动录制
/// 会在用户看来"设置是录像、落盘却是纯文本"。
pub(super) fn settings_log_format(sl: &Value) -> &str {
    sl["format"]
        .as_str()
        .unwrap_or(crate::session_log::DEFAULT_FORMAT)
}

/// `log:start|stop|status` 三段共用的录制状态体:`format` 必须在内,前端据此决定
/// 停止后是否给「立即回放」入口(只有 cast 能回放);状态栏徽标文案不随格式分叉,
/// 统一是「录制中」。返回体里 `active` 之外只有展示用字段,不影响写入路径。
pub(super) fn log_state_body(
    format: crate::session_log::LogFormat,
    active: bool,
    file: Option<&str>,
    name: &str,
    bytes: u64,
) -> Value {
    json!({
        "active": active,
        "format": format.as_str(),
        "file": file,
        "name": name,
        "bytes": bytes,
    })
}

/// 同一会话已有录制在跑时的错误文案(不静默顶掉旧文件,让用户先停)。
/// 文案与状态栏徽标、回放器拒绝理由统一用「录制」口径(不再有「记录中」)。
pub(super) fn already_recording_message(name: &str) -> String {
    format!("该会话正在录制中（{}），请先停止当前录制再试", name)
}

/// `log:start` 的查重决策:只有**仍然活跃**(没写错、writer 还在)的条目才拒绝新录制。
/// 写错后 `LogEntry::active()` 为 false 但条目仍留在 `state.logs` 里(前端此时已无
/// 停止入口),若只看「表里有条目」就拒绝,该会话会被永久锁死;这种残留必须允许
/// 清理后重建。(参数取 `(name, active)`,纯函数便于单测)
pub(super) fn duplicate_start_reason(existing: Option<(String, bool)>) -> Option<String> {
    match existing {
        Some((name, true)) => Some(already_recording_message(&name)),
        _ => None,
    }
}

/// 是否自动记录:批量执行等内部连接不参与;主机单独设置优先于全局开关。
/// 「什么算内部会话」只有 SSH 传输层一个来源(`SessionKind`),此处不再自判前缀。
pub(super) fn should_auto_log(store: &Store, host: &serde_json::Value, sid: &str) -> bool {
    if crate::ssh::SessionKind::from_session_id(sid).is_internal() {
        return false;
    }
    match host["sessionLog"].as_str() {
        Some("always") => true,
        Some("never") => false,
        _ => {
            let data = store.data.lock().unwrap();
            data["settings"]["sessionLog"]["auto"]
                .as_bool()
                .unwrap_or(false)
        }
    }
}

/// 连接即录(J1"自动记录"):在连接之前建好日志文件,欢迎信息也能录到。
/// 目录/文件建不了只记错误,不影响连接本身。返回日志文件路径。
pub(super) async fn start_auto_log<R: tauri::Runtime>(
    state: &AppState,
    app: &tauri::AppHandle<R>,
    sid: &str,
    host: &serde_json::Value,
) -> Result<String, String> {
    let meta = host_meta_of(host);
    let (format, timestamps) = {
        let data = state.store.data.lock().unwrap();
        let sl = &data["settings"]["sessionLog"];
        (
            crate::session_log::LogFormat::parse(settings_log_format(sl)),
            sl["timestamps"].as_bool().unwrap_or(true),
        )
    };
    let dir = resolve_log_dir(state);
    std::fs::create_dir_all(&dir).map_err(|e| {
        format!(
            "无法创建日志目录 {}：{}",
            dir.display(),
            crate::session_log::friendly_io_error(&e)
        )
    })?;
    let label = crate::session_log::sanitize_label(&meta.name);
    let stamp = chrono::Local::now().format("%Y-%m-%d_%H-%M-%S").to_string();
    let (file, handle) = open_log_file_checked(&dir, &label, &stamp, format.extension())?;
    let file_str = file.to_string_lossy().to_string();
    let app_log = app.clone();
    let sid_log = sid.to_string();
    let log_file = file.clone();
    let log_format_str = format.as_str();
    let entry = LogEntry::new(
        file,
        handle,
        format,
        timestamps,
        false,
        false, // 开在连接之前:首次连接成功不算重连
        move |message| {
            let current = app_log.try_state::<AppState>().is_some_and(|state| {
                state
                    .logs
                    .lock()
                    .unwrap()
                    .get(&sid_log)
                    .is_some_and(|entry| entry.file == log_file)
            });
            if current {
                emit_log_state(
                    &app_log,
                    &sid_log,
                    &log_file,
                    log_format_str,
                    false,
                    "error",
                    &message,
                );
            }
        },
    )?;
    entry.push_header(&meta.name, &meta.userhost, 80, 24);
    let previous = state.logs.lock().unwrap().insert(sid.to_string(), entry);
    if let Some(previous) = previous {
        let previous_file = previous.file.clone();
        let previous_format = previous.format.as_str();
        let failure: Option<String> =
            match tokio::task::spawn_blocking(move || previous.stop("手动停止")).await {
                Ok(Ok(())) => None,
                Ok(Err(error)) => Some(error),
                Err(error) => Some(error.to_string()),
            };
        if let Some(message) = failure {
            emit_log_state(
                app,
                sid,
                &previous_file,
                previous_format,
                false,
                "error",
                &message,
            );
        }
    }
    state
        .log_hosts
        .lock()
        .unwrap()
        .insert(sid.to_string(), meta);
    emit_log_state(
        app,
        sid,
        std::path::Path::new(&file_str),
        log_format_str,
        true,
        "auto",
        "",
    );
    Ok(file_str)
}

/// 连接失败/取消时收尾自动日志:无内容则删掉空文件,有内容(重连场景)则保留。
pub(super) async fn stop_auto_log_on_failure<R: tauri::Runtime>(
    state: &AppState,
    app: &tauri::AppHandle<R>,
    sid: &str,
) {
    let entry = state.logs.lock().unwrap().remove(sid);
    let Some(entry) = entry else { return };
    let file = entry.file.clone();
    let format_str = entry.format.as_str();
    let had_content = entry.has_content();
    let closer: Arc<LogEntry> = entry;
    let result = tokio::task::spawn_blocking(move || closer.stop("连接未完成")).await;
    if !had_content {
        std::fs::remove_file(&file).ok();
    }
    if let Ok(Err(message)) = result {
        emit_log_state(app, sid, &file, format_str, false, "error", &message);
    }
}

pub(super) async fn dispatch<R: tauri::Runtime + 'static>(
    app: tauri::AppHandle<R>,
    state: &AppState,
    channel: &str,
    payload: Value,
) -> Result<Value, String> {
    // AiLink 临时无 PTY 会话不拥有终端录制元数据：在任何录制副作用
    //（建目录/建文件/入 logs 表/写 log_hosts/发事件）之前隔离，
    // 判型只认 sessionId 前缀，不信 payload 声明，也不查当前 epoch。
    if guard::isolates_channel(channel, &payload) {
        return guard::isolated_target_error();
    }
    match channel {
        "log:start" => {
            let sid = payload["sessionId"].as_str().unwrap_or("").to_string();
            let dir = resolve_log_dir(state);
            std::fs::create_dir_all(&dir).map_err(|e| {
                format!(
                    "无法创建录像目录 {}：{}",
                    dir.display(),
                    crate::session_log::friendly_io_error(&e)
                )
            })?;
            // 主机元信息来自连接时缓存的 log_hosts;快速连接等场景缺缓存时退回 hostLabel
            let meta = state.log_hosts.lock().unwrap().get(&sid).cloned();
            let meta = meta.unwrap_or_else(|| HostMeta {
                name: payload["hostLabel"]
                    .as_str()
                    .unwrap_or("session")
                    .to_string(),
                userhost: String::new(),
            });
            // 录制格式:payload 显式指定优先,未指定时沿用全局 settings.sessionLog.format;
            // 两者都缺失时回落默认 cast(config 默认值与设置页显示同口径)。
            let (format, timestamps, include_screen) = {
                let data = state.store.data.lock().unwrap();
                let sl = &data["settings"]["sessionLog"];
                (
                    resolve_start_format(payload["format"].as_str(), settings_log_format(sl)),
                    sl["timestamps"].as_bool().unwrap_or(true),
                    sl["includeScreen"].as_bool().unwrap_or(true),
                )
            };
            let log_format_str = format.as_str();
            // 同一会话只允许一路录制:已有一份**仍在写**时明确报错,绝不静默顶掉旧文件。
            // 失活残留(写错/收尾后 sender 已放掉但条目没摘表)允许清理重建,否则该
            // 会话会被永久拒录 —— 前端此时已经没有停止入口了。
            // 查重→建文件→入表全程无 await,持锁完成,不给并发 IPC 留插队窗口。
            let mut logs = state.logs.lock().unwrap();
            let existing = logs.get(&sid).map(|entry| (entry.name(), entry.active()));
            if let Some(message) = duplicate_start_reason(existing) {
                return err_msg(message);
            }
            if logs.contains_key(&sid) {
                logs.remove(&sid);
            }
            let stamp = chrono::Local::now().format("%Y-%m-%d_%H-%M-%S").to_string();
            let (file, handle) = open_log_file_checked(
                &dir,
                &crate::session_log::sanitize_label(&meta.name),
                &stamp,
                format.extension(),
            )?;
            let file_str = file.to_string_lossy().to_string();
            let alt_screen = payload["altScreen"].as_bool().unwrap_or(false);
            let app_log = app.clone();
            let sid_log = sid.clone();
            let log_file = file.clone();
            let entry = match LogEntry::new(
                file,
                handle,
                format,
                timestamps,
                alt_screen,
                true, // 手动开始时会话已连接:下一次连接成功必是重连
                move |message| {
                    let current = app_log.try_state::<AppState>().is_some_and(|state| {
                        state
                            .logs
                            .lock()
                            .unwrap()
                            .get(&sid_log)
                            .is_some_and(|entry| entry.file == log_file)
                    });
                    if current {
                        emit_log_state(
                            &app_log,
                            &sid_log,
                            &log_file,
                            log_format_str,
                            false,
                            "error",
                            &message,
                        );
                    }
                },
            ) {
                Ok(entry) => entry,
                Err(error) => return err_msg(error),
            };
            let cols = payload["cols"].as_u64().unwrap_or(80) as u32;
            let rows = payload["rows"].as_u64().unwrap_or(24) as u32;
            // 文件头必须先于一切数据入队:先发 Header/Preamble,再插入会话表
            entry.push_header(&meta.name, &meta.userhost, cols, rows);
            if include_screen && !alt_screen {
                let lines: Vec<String> = payload["preamble"]
                    .as_array()
                    .map(|a| {
                        a.iter()
                            .filter_map(|l| l.as_str().map(str::to_string))
                            .take(5000)
                            .collect()
                    })
                    .unwrap_or_default();
                entry.set_preamble(lines);
            }
            logs.insert(sid.clone(), entry);
            drop(logs);
            state
                .log_hosts
                .lock()
                .unwrap()
                .entry(sid.clone())
                .or_insert(meta);
            emit_log_state(
                &app,
                &sid,
                std::path::Path::new(&file_str),
                log_format_str,
                true,
                "started",
                "",
            );
            ok(json!({
                "file": file_str,
                "name": file_name_of(&file_str),
                "format": log_format_str,
            }))
        }
        "log:stop" => {
            let sid = payload["sessionId"].as_str().unwrap_or("").to_string();
            let reason = match payload["reason"].as_str() {
                Some("closed") => "会话已关闭",
                _ => "手动停止",
            };
            let entry = state.logs.lock().unwrap().remove(&sid);
            match entry {
                Some(entry) => {
                    let file = entry.file.to_string_lossy().to_string();
                    let name = entry.name();
                    let bytes = entry.bytes();
                    let format = entry.format;
                    match tokio::task::spawn_blocking(move || entry.stop(reason)).await {
                        Ok(Ok(())) => {
                            emit_log_state(
                                &app,
                                &sid,
                                std::path::Path::new(&file),
                                format.as_str(),
                                false,
                                "stopped",
                                "",
                            );
                            ok(log_state_body(format, false, Some(&file), &name, bytes))
                        }
                        Ok(Err(error)) => {
                            emit_log_state(
                                &app,
                                &sid,
                                std::path::Path::new(&file),
                                format.as_str(),
                                false,
                                "error",
                                &error,
                            );
                            err_msg(error)
                        }
                        Err(error) => {
                            emit_log_state(
                                &app,
                                &sid,
                                std::path::Path::new(&file),
                                format.as_str(),
                                false,
                                "error",
                                &error.to_string(),
                            );
                            err_msg(error.to_string())
                        }
                    }
                }
                // 没有在跑的录制:file/format 都为 null,前端按「未在记录」处理
                None => ok(json!({ "active": false, "file": null, "format": null })),
            }
        }
        "log:status" => {
            let sid = payload["sessionId"].as_str().unwrap_or("").to_string();
            let logs = state.logs.lock().unwrap();
            match logs.get(&sid) {
                Some(e) => ok(log_state_body(
                    e.format,
                    e.active(),
                    Some(&e.file.to_string_lossy()),
                    &e.name(),
                    e.bytes(),
                )),
                None => ok(json!({ "active": false, "file": null, "format": null })),
            }
        }
        // 解析日志目录(不存在则创建):「打开日志文件夹」与设置页共用
        "log:dir" => {
            let dir = resolve_log_dir(state);
            std::fs::create_dir_all(&dir).map_err(|e| {
                format!(
                    "无法创建日志目录 {}：{}",
                    dir.display(),
                    crate::session_log::friendly_io_error(&e)
                )
            })?;
            ok(json!({
                "dir": dir.to_string_lossy(),
            }))
        }
        // 列出日志目录内的 .cast 录像(按修改时间倒序,只读头尾估时长)
        "sessionLog:list" => {
            let dir = resolve_log_dir(state);
            let scan_dir = dir.clone();
            let items: Vec<serde_json::Value> = match tokio::task::spawn_blocking(move || {
                crate::session_log::scan_cast_dir(&scan_dir)
                    .iter()
                    .map(|info| info.to_json())
                    .collect::<Vec<_>>()
            })
            .await
            {
                Ok(v) => v,
                Err(e) => return Err(format!("扫描录像目录失败：{e}")),
            };
            ok(json!({ "dir": dir.to_string_lossy(), "items": items }))
        }
        // 读取指定 .cast 录像(日志目录内路径,或文件选择器选中的 .cast)
        "sessionLog:readCast" => {
            let raw = payload["path"].as_str().unwrap_or("");
            if raw.is_empty() {
                return err_msg("缺少录像路径".to_string());
            }
            let path = Path::new(raw);
            let ext_ok = path
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.eq_ignore_ascii_case("cast"))
                .unwrap_or(false);
            if !ext_ok {
                return err_msg("只能打开 .cast 录像文件".to_string());
            }
            let cast_path = path.to_path_buf();
            match tokio::task::spawn_blocking(move || crate::session_log::read_cast(&cast_path))
                .await
            {
                Ok(Ok(v)) => ok(v),
                Ok(Err(e)) => err_msg(e),
                Err(e) => err_msg(format!("读取录像失败：{e}")),
            }
        }
        // 重命名录像:只动录像目录内的 .cast,录制中拒绝,同名不覆盖。
        // 名字清洗与目录校验都在 session_log 里,前端只负责给新名。
        "sessionLog:renameCast" => {
            let dir = resolve_log_dir(state);
            let raw = payload["path"].as_str().unwrap_or("");
            let new_name = payload["newName"].as_str().unwrap_or("");
            let path = crate::session_log::cast_in_log_dir(&dir, raw)?;
            let busy = {
                let logs = state.logs.lock().unwrap();
                cast_busy_reason(logs.values().map(|e| (e.file.as_path(), e.active())), &path)
            };
            if let Some(message) = busy {
                return err_msg(message);
            }
            match crate::session_log::rename_cast(&dir, &path.to_string_lossy(), new_name) {
                Ok((to, name)) => ok(json!({
                    "path": to.to_string_lossy(),
                    "name": name,
                })),
                Err(e) => err_msg(e),
            }
        }
        // 删除录像:同样只限录像目录内的 .cast,录制中拒绝。
        "sessionLog:deleteCast" => {
            let dir = resolve_log_dir(state);
            let raw = payload["path"].as_str().unwrap_or("");
            let path = crate::session_log::cast_in_log_dir(&dir, raw)?;
            let busy = {
                let logs = state.logs.lock().unwrap();
                cast_busy_reason(logs.values().map(|e| (e.file.as_path(), e.active())), &path)
            };
            if let Some(message) = busy {
                return err_msg(message);
            }
            crate::session_log::delete_cast(&dir, &path.to_string_lossy())?;
            ok(json!({ "deleted": true }))
        }
        _ => err_msg(format!("IPC 通道未授权: {}", channel)),
    }
}
