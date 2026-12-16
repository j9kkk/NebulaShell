// 上传(冲突策略)与下载(≥8 MiB 并发分段 + 进度节流)传输原语。
use crate::events::emit_evt;
use serde_json::{json, Value};
use std::path::PathBuf;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};

/// Backwards-compatible entry point: existing callers must never silently truncate.
pub async fn upload<R: tauri::Runtime, E: tauri::Emitter<R> + Clone + Send + Sync + 'static>(
    sftp: &russh_sftp::client::SftpSession,
    app: E,
    session_id: String,
    local_path: &str,
    remote_dir: &str,
) -> Result<Value, String> {
    upload_with_policy(
        sftp, app, session_id, local_path, remote_dir, None, "error", None, None,
    )
    .await
}

pub(super) fn upload_flags(policy: &str) -> Result<russh_sftp::protocol::OpenFlags, String> {
    use russh_sftp::protocol::OpenFlags;
    match policy {
        "error" | "skip" | "rename" | "overwrite" => {
            // 所有策略都先写任务私有 .nbpart 临时文件(独占创建),成功后
            // rename 发布 —— 绝不直接写正式路径,取消/失败不留半截文件,
            // 覆盖也不再提前 TRUNCATE 原文件(rename 即原子替换)。
            Ok(OpenFlags::CREATE | OpenFlags::WRITE | OpenFlags::EXCLUDE)
        }
        _ => Err("未知上传冲突策略".into()),
    }
}

pub(super) fn valid_remote_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains('\0')
}

pub(super) fn renamed_upload_name(name: &str, index: usize) -> String {
    match name.rfind('.').filter(|i| *i > 0) {
        Some(i) => format!("{} ({}){}", &name[..i], index, &name[i..]),
        None => format!("{} ({})", name, index),
    }
}

/// Exclusive CREATE is the backend guard, including a race after a frontend list.
/// Only the explicitly selected overwrite policy can ever request TRUNCATE.
/// task_id/cancel:任务中心归属与在途取消;取消返回 cancelled 而非报错。
pub async fn upload_with_policy<
    R: tauri::Runtime,
    E: tauri::Emitter<R> + Clone + Send + Sync + 'static,
>(
    sftp: &russh_sftp::client::SftpSession,
    app: E,
    session_id: String,
    local_path: &str,
    remote_dir: &str,
    remote_name: Option<&str>,
    conflict_policy: &str,
    task_id: Option<&str>,
    cancel: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
) -> Result<Value, String> {
    use std::sync::atomic::Ordering;
    let default_name = PathBuf::from(local_path)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .ok_or("本地文件名无效")?;
    let name = remote_name.unwrap_or(&default_name);
    if !valid_remote_name(name) || !remote_dir.starts_with('/') || remote_dir.contains('\0') {
        return Err("上传目标必须是绝对目录与单个文件名".into());
    }
    let mut local = tokio::fs::File::open(local_path)
        .await
        .map_err(|e| e.to_string())?;
    let metadata = local.metadata().await.map_err(|e| e.to_string())?;
    if !metadata.is_file() {
        return Err("仅支持上传普通文件".into());
    }
    let total = metadata.len();
    let mut chosen_name = name.to_string();
    let mut remote_path;
    let mut attempt = 0;
    // 冲突探测循环:确定一个"不存在(skip 除外)或允许覆盖"的最终名字
    if conflict_policy != "overwrite" {
        loop {
            remote_path = format!("{}/{}", remote_dir.trim_end_matches('/'), chosen_name);
            match sftp
                .open_with_flags(&remote_path, upload_flags(conflict_policy)?)
                .await
            {
                // 独占创建成功 = 名字可用。探测本身已在服务器留下 0 字节占位
                // 文件 —— 必须立即删除:发布若走普通 RENAME(不支持
                // posix-rename 的服务端)目标存在必失败,占位文件就会以
                // "0 字节上传成功"的假象留在服务器上。
                Ok(f) => {
                    drop(f);
                    if let Err(e) = sftp.remove_file(&remote_path).await {
                        return Err(format!("上传冲突探测清理失败: {e}"));
                    }
                    break;
                }
                Err(e) => {
                    // SFTP v3 servers commonly report generic Failure for EEXIST.
                    // lstat distinguishes a collision from permissions/transport failures.
                    if sftp.symlink_metadata(&remote_path).await.is_err() {
                        return Err(e.to_string());
                    }
                    match conflict_policy {
                        "skip" => return Ok(json!({ "remotePath": remote_path, "skipped": true })),
                        "rename" if attempt < 1000 => {
                            attempt += 1;
                            chosen_name = renamed_upload_name(name, attempt);
                        }
                        "rename" => return Err("找不到可用的上传文件名(已尝试 1000 个)".into()),
                        _ => return Ok(json!({ "remotePath": remote_path, "conflict": true })),
                    }
                }
            }
        }
    } else {
        // 覆盖:发布前确认目标不是目录/符号链接 —— rename 到这些对象上
        // 会失败或造成替换语义错误,提前如实报错。
        remote_path = format!("{}/{}", remote_dir.trim_end_matches('/'), chosen_name);
        if let Ok(meta) = sftp.symlink_metadata(&remote_path).await {
            if meta.is_dir() || meta.is_symlink() {
                return Err("不能覆盖目录或符号链接".into());
            }
        }
    }
    // 写入任务私有的 .nbpart 临时文件:取消/失败/断连都只留临时文件,
    // 正式路径永远看不到半成品(与跨主机复制、目录下载同一契约)。
    let final_path = remote_path.clone();
    let part_path = format!(
        "{}/.{}.nbpart-{}",
        remote_dir.trim_end_matches('/'),
        chosen_name,
        &uuid::Uuid::new_v4().to_string()[..8]
    );
    let mut remote = match sftp
        .open_with_flags(&part_path, upload_flags(conflict_policy)?)
        .await
    {
        Ok(f) => f,
        Err(e) => return Err(e.to_string()),
    };
    let mut buf = vec![0u8; 64 * 1024];
    let mut sent: u64 = 0;
    let mut throttle = ProgressThrottle::new();
    let mut cancelled = false;
    loop {
        if cancel
            .as_ref()
            .map(|c| c.load(Ordering::Acquire))
            .unwrap_or(false)
        {
            cancelled = true;
            break;
        }
        let n = match local.read(&mut buf).await {
            Ok(n) => n,
            Err(e) => {
                drop(remote);
                let _ = sftp.remove_file(&part_path).await;
                return Err(e.to_string());
            }
        };
        if n == 0 {
            break;
        }
        if let Err(e) = remote.write_all(&buf[..n]).await {
            drop(remote);
            let _ = sftp.remove_file(&part_path).await;
            return Err(e.to_string());
        }
        sent += n as u64;
        if let Some(pct) = throttle.tick(sent, total) {
            crate::events::emit_evt(
                &app,
                "sftp:progress",
                json!({ "sessionId": session_id, "taskId": task_id, "op": "upload", "name": chosen_name, "remoteDir": remote_dir, "remotePath": final_path, "pct": pct, "bytes": sent, "total": total }),
            );
        }
    }
    if cancelled {
        remote.shutdown().await.ok();
        let _ = sftp.remove_file(&part_path).await;
        return Ok(json!({ "remotePath": final_path, "cancelled": true }));
    }
    if let Err(e) = remote.shutdown().await {
        let _ = sftp.remove_file(&part_path).await;
        return Err(e.to_string());
    }
    // 发布:non-overwrite 路径的目标已确认不存在(占位文件也已清理),
    // 普通 RENAME 在所有 SFTP 服务端语义一致;只有 overwrite 才需要
    // posix-rename 的"目标存在则原子替换"扩展。不支持该扩展的服务端
    // (NAS/嵌入式等)会回退成"删目标+普通 RENAME",窗口极小但语义正确。
    let published = if conflict_policy == "overwrite" {
        sftp.posix_rename(&part_path, &final_path).await
    } else {
        sftp.rename(&part_path, &final_path).await
    };
    if let Err(e) = published {
        let _ = sftp.remove_file(&part_path).await;
        return Err(format!("发布上传文件失败: {e}"));
    }
    Ok(
        json!({ "remotePath": final_path, "renamed": chosen_name != name, "skipped": false, "bytes": sent }),
    )
}

/// op 用于进度事件的文案(前端按 op 显示「下载/打开 x 42%」);普通下载传 "download"。
/// task_id/cancel:任务中心归属与在途取消;取消时删除半成品本地文件。
///
/// 读路径并发化:russh-sftp 的 AsyncRead 是单请求串行(一个 64KB READ 等应答
/// 再发下一个),且每个请求有 10s 硬超时 —— 大文件 = 数百个串行往返,慢链路
/// 上任意一个请求抖过 10s 整个下载即报 "Timeout" 失败。大于 PARALLEL_MIN
/// 的文件按 4 路 handle 各读一段(共享同一条 SFTP 通道,请求按 id 配对互不
/// 阻塞),吞吐 ×4 且单点超时不再毁全局;小文件维持串行。
/// 接收 Arc<SftpSession>:SftpSession 不实现 Clone,并发段任务需要各自持有。
pub async fn download<R: tauri::Runtime, E: tauri::Emitter<R> + Clone + Send + Sync + 'static>(
    sftp: std::sync::Arc<russh_sftp::client::SftpSession>,
    app: E,
    session_id: String,
    remote_path: &str,
    local_path: &str,
    op: &str,
    task_id: Option<&str>,
    cancel: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
) -> Result<Value, String> {
    use std::sync::atomic::Ordering;
    use std::sync::Arc;
    let name = PathBuf::from(remote_path)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "download.bin".into());
    let meta = sftp
        .metadata(remote_path)
        .await
        .map_err(|e| e.to_string())?;
    let total = meta.size.unwrap_or(0);
    let mut local = tokio::fs::File::create(local_path)
        .await
        .map_err(|e| e.to_string())?;

    const PARALLEL_WAYS: u64 = 4;
    const PARALLEL_MIN: u64 = 8 * 1024 * 1024;
    const BUF_LEN: usize = 64 * 1024;
    /// 取消哨兵:并发段/串行段统一用它表达"用户取消",外层转成 `cancelled: true` 回包。
    const CANCELLED: &str = "已取消";

    let cancelled = || {
        cancel
            .as_ref()
            .map(|c| c.load(Ordering::Acquire))
            .unwrap_or(false)
    };

    // 进度:并发时各段写入共享计数器,父任务轮询换算成百分比上报。
    let got = Arc::new(std::sync::atomic::AtomicU64::new(0));

    if total >= PARALLEL_MIN {
        // 并发分段:每路独立远端 handle 读自己的区段,直接 seek 写入本地文件
        // 的对应偏移(不占内存);段内仍按 64KB 顺序 READ,单请求超时只伤本段。
        // 外层 `local` 句柄只为建文件,立即释放:各段各自打开,失败/取消时
        // Windows 上才不会因为外层句柄仍持有而删不掉半成品。
        drop(local);
        let chunk = total.div_ceil(PARALLEL_WAYS);
        // 任一段失败即置位:父循环看到后立刻中止其余段,不再空等。
        let failed = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let mut handles = Vec::with_capacity(PARALLEL_WAYS as usize);
        for i in 0..PARALLEL_WAYS {
            let start = i * chunk;
            let end = total.min(start + chunk);
            if start >= end {
                break;
            }
            let sftp = sftp.clone();
            let remote_path = remote_path.to_string();
            let local_path = local_path.to_string();
            let got = got.clone();
            let cancel = cancel.clone();
            let failed = failed.clone();
            handles.push(tokio::spawn(async move {
                let cancelled = || {
                    cancel
                        .as_ref()
                        .map(|c| c.load(Ordering::Acquire))
                        .unwrap_or(false)
                };
                let outcome = async {
                    let mut remote = sftp.open(&remote_path).await.map_err(|e| e.to_string())?;
                    // 每个分段句柄都从偏移 0 起步:必须先 seek 到本段起点,否则 4 段
                    // 会重复读文件开头,本地文件被静默写坏。
                    remote
                        .seek(std::io::SeekFrom::Start(start))
                        .await
                        .map_err(|e| e.to_string())?;
                    let mut local = tokio::fs::OpenOptions::new()
                        .write(true)
                        .open(&local_path)
                        .await
                        .map_err(|e| e.to_string())?;
                    local
                        .seek(std::io::SeekFrom::Start(start))
                        .await
                        .map_err(|e| e.to_string())?;
                    let mut buf = vec![0u8; BUF_LEN];
                    let mut pos = start;
                    while pos < end {
                        if cancelled() {
                            return Err(CANCELLED.to_string());
                        }
                        let want = ((end - pos) as usize).min(BUF_LEN);
                        let n = remote
                            .read(&mut buf[..want])
                            .await
                            .map_err(|e| e.to_string())?;
                        if n == 0 {
                            return Err("远端文件在传输中变短".to_string());
                        }
                        local
                            .write_all(&buf[..n])
                            .await
                            .map_err(|e| e.to_string())?;
                        pos += n as u64;
                        got.fetch_add(n as u64, Ordering::Relaxed);
                    }
                    local.flush().await.ok();
                    Ok::<(), String>(())
                }
                .await;
                if outcome.is_err() {
                    failed.store(true, Ordering::SeqCst);
                }
                outcome
            }));
        }
        // 等全部段完成;进度按节奏上报,取消/任一段出错立即中止其余段。
        let mut throttle = ProgressThrottle::new();
        let mut cancel_requested = false;
        loop {
            if cancelled() {
                cancel_requested = true;
                break;
            }
            if failed.load(Ordering::SeqCst) {
                break;
            }
            let now = got.load(Ordering::Relaxed);
            if let Some(pct) = throttle.tick(now, total) {
                emit_evt(
                    &app,
                    "sftp:progress",
                    json!({ "sessionId": session_id, "taskId": task_id, "op": op, "name": name, "pct": pct, "bytes": now, "total": total }),
                );
            }
            if handles.iter().all(|h| h.is_finished()) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        }
        for h in &handles {
            h.abort();
        }
        let mut failure: Option<String> = None;
        for h in handles {
            match h.await {
                Ok(Ok(())) => {}
                Ok(Err(e)) => {
                    if failure.is_none() {
                        failure = Some(e);
                    }
                }
                // 父循环主动 abort 的段:不是业务错误
                Err(join) if join.is_cancelled() => {}
                Err(join) => {
                    if failure.is_none() {
                        failure = Some(join.to_string());
                    }
                }
            }
        }
        // 走到这里所有段任务都已结束(各自的 local 句柄随任务 drop),
        // 现在删半成品才安全。
        if let Some(e) = failure {
            // 失败不留半截:正式路径上的截断文件比"没有文件"更危险
            let _ = tokio::fs::remove_file(local_path).await;
            if e == CANCELLED {
                return Ok(json!({ "localPath": local_path, "cancelled": true }));
            }
            return Err(e);
        }
        if cancel_requested {
            let _ = tokio::fs::remove_file(local_path).await;
            return Ok(json!({ "localPath": local_path, "cancelled": true }));
        }
    } else {
        let outcome: Result<(), String> = async {
            let mut remote = sftp.open(remote_path).await.map_err(|e| e.to_string())?;
            let mut buf = vec![0u8; BUF_LEN];
            let mut throttle = ProgressThrottle::new();
            loop {
                if cancelled() {
                    return Err(CANCELLED.to_string());
                }
                let n = remote.read(&mut buf).await.map_err(|e| e.to_string())?;
                if n == 0 {
                    break;
                }
                local.write_all(&buf[..n]).await.map_err(|e| e.to_string())?;
                let now = got.fetch_add(n as u64, Ordering::Relaxed) + n as u64;
                if let Some(pct) = throttle.tick(now, total) {
                    emit_evt(
                        &app,
                        "sftp:progress",
                        json!({ "sessionId": session_id, "taskId": task_id, "op": op, "name": name, "pct": pct, "bytes": now, "total": total }),
                    );
                }
            }
            local.flush().await.ok();
            Ok(())
        }
        .await;
        if let Err(e) = outcome {
            // 失败不留半截:正式路径上的截断文件比"没有文件"更危险。
            // 必须先释放本地句柄再删(Windows 上打开中的文件删不掉),删除也要等完成。
            drop(local);
            let _ = tokio::fs::remove_file(local_path).await;
            if e == CANCELLED {
                return Ok(json!({ "localPath": local_path, "cancelled": true }));
            }
            return Err(e);
        }
    }
    Ok(json!({ "localPath": local_path, "bytes": got.load(Ordering::Relaxed) }))
}

/// sftp:progress 的上报节奏:百分比变化,或距上次 ≥500ms 且字节有变化。
/// 大文件 1% 可能要几十秒,只按百分比上报算不出速度与剩余时间;总量未知时 pct 为 -1。
pub(super) struct ProgressThrottle {
    last_pct: i64,
    last_bytes: u64,
    last_at: std::time::Instant,
}

impl ProgressThrottle {
    pub(super) fn new() -> Self {
        Self {
            last_pct: -1,
            last_bytes: 0,
            last_at: std::time::Instant::now(),
        }
    }

    /// 需要上报时返回此刻的百分比。
    pub(super) fn tick(&mut self, bytes: u64, total: u64) -> Option<i64> {
        let pct = if total > 0 {
            (bytes.min(total) * 100 / total) as i64
        } else {
            -1
        };
        let due = bytes != self.last_bytes
            && self.last_at.elapsed() >= std::time::Duration::from_millis(500);
        if pct == self.last_pct && !due {
            return None;
        }
        self.last_pct = pct;
        self.last_bytes = bytes;
        self.last_at = std::time::Instant::now();
        Some(pct)
    }
}
