// 上传(冲突策略)与下载(≥8 MiB 并发分段 + 进度节流)传输原语。
use crate::events::emit_evt;
use serde_json::{json, Value};
use std::path::PathBuf;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// 与 `sftp:cancel` 共享互斥边界的发布门闩：返回 `true` 表示已原子锁定进入发布
/// （此后取消请求返回 `gone: true`），返回 `false` 表示取消已被接受、绝不发起发布。
pub(crate) type PublishGate = std::sync::Arc<dyn Fn() -> bool + Send + Sync>;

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
    crate::session_meta::numbered_name(name, index)
}

/// Exclusive CREATE is the backend guard, including a race after a frontend list.
/// Only the explicitly selected overwrite policy can ever request TRUNCATE.
/// task_id/cancel:任务中心归属与在途取消;取消返回 cancelled 而非报错。
#[allow(clippy::too_many_arguments)]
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
    upload_with_policy_and_gate(
        sftp,
        app,
        session_id,
        local_path,
        remote_dir,
        remote_name,
        conflict_policy,
        task_id,
        cancel,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn upload_with_policy_and_gate<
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
    publish_gate: Option<PublishGate>,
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
    // 紧挨发布前检查取消/提交门闩，避免在 shutdown 期间被接受的取消仍发起发布。
    let can_publish = match &publish_gate {
        Some(gate) => gate(),
        None => !cancel
            .as_ref()
            .map(|c| c.load(Ordering::Acquire))
            .unwrap_or(false),
    };
    if !can_publish {
        let _ = sftp.remove_file(&part_path).await;
        return Ok(json!({ "remotePath": final_path, "cancelled": true }));
    }
    // 发布:non-overwrite 优先走 hardlink@openssh.com(未声明扩展的标准 SFTP v3 回退普通 RENAME);
    // 仅显式 overwrite 走 posix-rename 原子替换。若服务端不支持 posix-rename,
    // russh-sftp 仅回退普通 RENAME 而不会删除目标,确保不会误删原件。
    let published = super::publish_remote_file(
        sftp,
        &part_path,
        &final_path,
        conflict_policy == "overwrite",
    )
    .await;
    if let Err(e) = published {
        let _ = sftp.remove_file(&part_path).await;
        return Err(format!("发布上传文件失败: {e}"));
    }
    Ok(
        json!({ "remotePath": final_path, "renamed": chosen_name != name, "skipped": false, "bytes": sent }),
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum DownloadConflictPolicy {
    Overwrite,
    Error,
    Skip,
    Rename,
}

pub(super) fn parse_download_policy(policy: &str) -> Result<DownloadConflictPolicy, String> {
    match policy {
        "overwrite" => Ok(DownloadConflictPolicy::Overwrite),
        "error" => Ok(DownloadConflictPolicy::Error),
        "skip" => Ok(DownloadConflictPolicy::Skip),
        "rename" => Ok(DownloadConflictPolicy::Rename),
        _ => Err("未知下载冲突策略".into()),
    }
}

pub(super) fn temp_part_name(base_name: &str) -> String {
    // 限制前缀长度避免超长文件名拼接 `.nbpart-<tag>` 后触发 ENAMETOOLONG
    let clean: String = base_name
        .chars()
        .map(|c| match c {
            '/' | '\\' | '\0' => '_',
            c => c,
        })
        .collect();
    let mut end = clean.len().min(120);
    while end > 0 && !clean.is_char_boundary(end) {
        end -= 1;
    }
    let prefix = if end == 0 { "download" } else { &clean[..end] };
    let tag = &uuid::Uuid::new_v4().to_string()[..8];
    format!(".{prefix}.nbpart-{tag}")
}

/// 在目标同目录独占创建本次下载私有的临时文件(`O_CREAT|O_EXCL` / `CREATE_NEW`)。
/// Unix 上从创建起即限制权限为 `0600`（防止下载私密文件期间或新建落盘时放宽权限）；
/// 绝不复用或截断已有文件。
pub(super) async fn create_exclusive_local_temp(
    parent_dir: &std::path::Path,
    base_name: &str,
) -> Result<(PathBuf, tokio::fs::File), String> {
    for _ in 0..16 {
        let part_path = parent_dir.join(temp_part_name(base_name));
        let mut opts = tokio::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        opts.mode(0o600);
        match opts.open(&part_path).await {
            Ok(file) => return Ok((part_path, file)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("创建本地临时文件失败: {e}")),
        }
    }
    Err("无法在目标目录分配唯一的本地临时文件".into())
}

/// 仅清理本次下载创建的私有临时文件；Windows 上若刚中止的后台写线程尚未释放句柄，
/// 短暂退避重试以防残留。
pub(super) async fn remove_temp_file(path: &std::path::Path) {
    #[cfg(windows)]
    {
        for delay_ms in [0u64, 20, 50, 100, 200] {
            if delay_ms > 0 {
                tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
            }
            match tokio::fs::remove_file(path).await {
                Ok(()) => return,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return,
                Err(_) => continue,
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = tokio::fs::remove_file(path).await;
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum PublishNoOverwriteError {
    AlreadyExists,
    Unsupported(String),
    Other(String),
}

#[derive(Clone, Copy, Default)]
pub(super) enum PublishNoReplaceMode {
    #[default]
    Native,
    #[cfg(test)]
    SimulateUnsupported,
}

/// 不覆盖已存在目标的原子发布：
/// 仅采用标准同文件系统硬链接（`tokio::fs::hard_link` 在 Unix/Windows 上目标已存在时
/// 均由内核原子返回 `AlreadyExists`，绝不覆盖目标），成功后清理本次临时文件名；
/// 若底层文件系统不支持硬链接（如 FAT32/exFAT/部分网络共享），绝不回退到存在 TOCTOU
/// 竞态的 `symlink_metadata + rename`，也绝不删除或修改目标，而是安全失败并明确说明。
pub(super) async fn publish_no_overwrite_keep_part_with<'a, FL, LFut>(
    part_path: &'a std::path::Path,
    target_path: &'a std::path::Path,
    hard_link: FL,
) -> Result<(), PublishNoOverwriteError>
where
    FL: FnOnce(&'a std::path::Path, &'a std::path::Path) -> LFut,
    LFut: std::future::Future<Output = std::io::Result<()>>,
{
    match hard_link(part_path, target_path).await {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            Err(PublishNoOverwriteError::AlreadyExists)
        }
        Err(e)
            if matches!(
                e.kind(),
                std::io::ErrorKind::Unsupported
                    | std::io::ErrorKind::CrossesDevices
                    | std::io::ErrorKind::InvalidInput
            ) =>
        {
            Err(PublishNoOverwriteError::Unsupported(format!(
                "当前文件系统不支持原子非覆盖发布（硬链接不可用: {e}），为避免覆盖已有文件已安全中止，未修改或删除目标文件"
            )))
        }
        Err(e) => Err(PublishNoOverwriteError::Other(format!(
            "原子非覆盖发布失败（硬链接失败且未回退普通重命名，未修改或删除目标文件）: {e}"
        ))),
    }
}

#[cfg(test)]
pub(super) async fn publish_no_overwrite_with<'a, FL, LFut>(
    part_path: &'a std::path::Path,
    target_path: &'a std::path::Path,
    hard_link: FL,
) -> Result<(), PublishNoOverwriteError>
where
    FL: FnOnce(&'a std::path::Path, &'a std::path::Path) -> LFut,
    LFut: std::future::Future<Output = std::io::Result<()>>,
{
    publish_no_overwrite_keep_part_with(part_path, target_path, hard_link).await?;
    remove_temp_file(part_path).await;
    Ok(())
}

pub(super) async fn publish_no_overwrite_keep_part_with_mode(
    part_path: &std::path::Path,
    target_path: &std::path::Path,
    mode: PublishNoReplaceMode,
) -> Result<(), PublishNoOverwriteError> {
    match mode {
        PublishNoReplaceMode::Native => {
            publish_no_overwrite_keep_part_with(part_path, target_path, |src, dst| {
                tokio::fs::hard_link(src, dst)
            })
            .await
        }
        #[cfg(test)]
        PublishNoReplaceMode::SimulateUnsupported => {
            publish_no_overwrite_keep_part_with(part_path, target_path, |_, _| async {
                Err(std::io::Error::new(
                    std::io::ErrorKind::Unsupported,
                    "simulated hard_link unsupported",
                ))
            })
            .await
        }
    }
}

#[cfg(test)]
pub(super) async fn publish_no_overwrite_with_mode(
    part_path: &std::path::Path,
    target_path: &std::path::Path,
    mode: PublishNoReplaceMode,
) -> Result<(), PublishNoOverwriteError> {
    publish_no_overwrite_keep_part_with_mode(part_path, target_path, mode).await?;
    remove_temp_file(part_path).await;
    Ok(())
}

#[cfg(test)]
pub(super) async fn publish_no_overwrite(
    part_path: &std::path::Path,
    target_path: &std::path::Path,
) -> Result<(), PublishNoOverwriteError> {
    publish_no_overwrite_with_mode(part_path, target_path, PublishNoReplaceMode::Native).await
}

/// 自动避让重命名发布：从原名开始按 `session_meta::numbered_name` 递增尝试，
/// 保证并发场景下绝不静默覆盖本地已有文件；当底层无法保证原子 no-replace 时立即安全失败。
pub(super) async fn publish_local_with_rename_with<F, Fut>(
    part_path: &std::path::Path,
    base_target: &std::path::Path,
    file_name: &str,
    mut publish_once: F,
) -> Result<PathBuf, String>
where
    F: FnMut(&std::path::Path, &std::path::Path) -> Fut,
    Fut: std::future::Future<Output = Result<(), PublishNoOverwriteError>>,
{
    for attempt in 0..=1000 {
        let candidate =
            base_target.with_file_name(crate::session_meta::numbered_name(file_name, attempt));
        match publish_once(part_path, &candidate).await {
            Ok(()) => return Ok(candidate),
            Err(PublishNoOverwriteError::AlreadyExists) => continue,
            Err(PublishNoOverwriteError::Unsupported(msg)) => {
                return Err(format!("发布下载文件失败: {msg}"));
            }
            Err(PublishNoOverwriteError::Other(e)) => {
                return Err(format!("发布下载文件失败: {e}"));
            }
        }
    }
    Err("找不到可用的本地文件名(已尝试 1000 个)".into())
}

pub(super) async fn publish_local_with_rename_keep_part_with_mode(
    part_path: &std::path::Path,
    base_target: &std::path::Path,
    file_name: &str,
    mode: PublishNoReplaceMode,
) -> Result<PathBuf, String> {
    publish_local_with_rename_with(part_path, base_target, file_name, move |src, dst| {
        let src = src.to_path_buf();
        let dst = dst.to_path_buf();
        async move { publish_no_overwrite_keep_part_with_mode(&src, &dst, mode).await }
    })
    .await
}

/// 校验实际下载字节数与 `stat` 已知长度是否一致：
/// - `expected == None`：服务端未提供长度（未知长度），允许任意字节数（含 0 字节）；
/// - `expected == Some(0)`：已知空文件，仅 `actual == 0` 合法；
/// - `expected == Some(n)`：必须精确读满 `n` 字节，提前 EOF（变短）或变长均拒绝发布，
///   防止缺字节或错位副本覆盖既有本地文件。
pub(super) fn verify_downloaded_len(expected: Option<u64>, actual: u64) -> Result<(), String> {
    let Some(expected) = expected else {
        return Ok(());
    };
    if actual < expected {
        return Err(format!(
            "远端文件在传输中变短或提前 EOF（预期 {expected} 字节，实际读取 {actual} 字节）"
        ));
    }
    if actual > expected {
        return Err(format!(
            "远端文件长度在传输中发生变化（预期 {expected} 字节，实际读取 {actual} 字节）"
        ));
    }
    Ok(())
}

/// op 用于进度事件的文案(前端按 op 显示「下载/打开 x 42%」);普通下载传 "download"。
/// task_id/cancel:任务中心归属与在途取消;先写目标同目录独占临时文件,全部写入与 flush
/// 成功后才按策略发布,取消/重试/失败只清理本次临时文件,绝不破坏原有本地文件。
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
    download_with_policy(
        sftp,
        app,
        session_id,
        remote_path,
        local_path,
        op,
        "overwrite",
        task_id,
        cancel,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn download_with_policy<
    R: tauri::Runtime,
    E: tauri::Emitter<R> + Clone + Send + Sync + 'static,
>(
    sftp: std::sync::Arc<russh_sftp::client::SftpSession>,
    app: E,
    session_id: String,
    remote_path: &str,
    local_path: &str,
    op: &str,
    conflict_policy: &str,
    task_id: Option<&str>,
    cancel: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
) -> Result<Value, String> {
    download_with_policy_and_gate(
        sftp,
        app,
        session_id,
        remote_path,
        local_path,
        op,
        conflict_policy,
        task_id,
        cancel,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn download_with_policy_and_gate<
    R: tauri::Runtime,
    E: tauri::Emitter<R> + Clone + Send + Sync + 'static,
>(
    sftp: std::sync::Arc<russh_sftp::client::SftpSession>,
    app: E,
    session_id: String,
    remote_path: &str,
    local_path: &str,
    op: &str,
    conflict_policy: &str,
    task_id: Option<&str>,
    cancel: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
    publish_gate: Option<PublishGate>,
) -> Result<Value, String> {
    download_impl(
        sftp,
        app,
        session_id,
        remote_path,
        local_path,
        op,
        conflict_policy,
        task_id,
        cancel,
        publish_gate,
        false,
        PublishNoReplaceMode::Native,
        #[cfg(test)]
        DownloadTestHooks::default(),
    )
    .await
}

#[cfg(test)]
#[derive(Default)]
pub(crate) struct DownloadTestHooks {
    pub(crate) before_overwrite_commit: Option<Box<dyn FnOnce() + Send>>,
    pub(crate) after_overwrite_gate: Option<Box<dyn FnOnce() + Send>>,
    pub(crate) before_commit_link_or_rename: Option<Box<dyn FnOnce(&std::path::Path) + Send>>,
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn download_with_policy_for_test<
    R: tauri::Runtime,
    E: tauri::Emitter<R> + Clone + Send + Sync + 'static,
>(
    sftp: std::sync::Arc<russh_sftp::client::SftpSession>,
    app: E,
    session_id: String,
    remote_path: &str,
    local_path: &str,
    op: &str,
    conflict_policy: &str,
    task_id: Option<&str>,
    cancel: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
    publish_gate: Option<PublishGate>,
    hooks: DownloadTestHooks,
) -> Result<Value, String> {
    download_impl(
        sftp,
        app,
        session_id,
        remote_path,
        local_path,
        op,
        conflict_policy,
        task_id,
        cancel,
        publish_gate,
        false,
        PublishNoReplaceMode::Native,
        hooks,
    )
    .await
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn download_with_policy_inject_flush_error<
    R: tauri::Runtime,
    E: tauri::Emitter<R> + Clone + Send + Sync + 'static,
>(
    sftp: std::sync::Arc<russh_sftp::client::SftpSession>,
    app: E,
    session_id: String,
    remote_path: &str,
    local_path: &str,
    op: &str,
    conflict_policy: &str,
    task_id: Option<&str>,
    cancel: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
) -> Result<Value, String> {
    download_impl(
        sftp,
        app,
        session_id,
        remote_path,
        local_path,
        op,
        conflict_policy,
        task_id,
        cancel,
        None,
        true,
        PublishNoReplaceMode::Native,
        DownloadTestHooks::default(),
    )
    .await
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(super) async fn download_with_policy_publish_mode<
    R: tauri::Runtime,
    E: tauri::Emitter<R> + Clone + Send + Sync + 'static,
>(
    sftp: std::sync::Arc<russh_sftp::client::SftpSession>,
    app: E,
    session_id: String,
    remote_path: &str,
    local_path: &str,
    op: &str,
    conflict_policy: &str,
    task_id: Option<&str>,
    cancel: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
    publish_mode: PublishNoReplaceMode,
) -> Result<Value, String> {
    download_impl(
        sftp,
        app,
        session_id,
        remote_path,
        local_path,
        op,
        conflict_policy,
        task_id,
        cancel,
        None,
        false,
        publish_mode,
        DownloadTestHooks::default(),
    )
    .await
}

enum OverwritePublishOutcome {
    Published,
    Cancelled,
    TargetIsDir,
    IoErr(std::io::Error),
}

#[allow(clippy::too_many_arguments)]
async fn download_impl<R: tauri::Runtime, E: tauri::Emitter<R> + Clone + Send + Sync + 'static>(
    sftp: std::sync::Arc<russh_sftp::client::SftpSession>,
    app: E,
    session_id: String,
    remote_path: &str,
    local_path: &str,
    op: &str,
    conflict_policy: &str,
    task_id: Option<&str>,
    cancel: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
    publish_gate: Option<PublishGate>,
    inject_flush_error: bool,
    publish_mode: PublishNoReplaceMode,
    #[cfg(test)] test_hooks: DownloadTestHooks,
) -> Result<Value, String> {
    use std::sync::atomic::Ordering;
    let policy = parse_download_policy(conflict_policy)?;
    if local_path.is_empty() || local_path.contains('\0') {
        return Err("本地目标路径无效".into());
    }
    let final_path = PathBuf::from(local_path);
    let file_name = final_path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .filter(|n| !n.is_empty() && n != "." && n != "..")
        .ok_or_else(|| "本地目标路径无效".to_string())?;
    let parent_dir = match final_path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p.to_path_buf(),
        _ => PathBuf::from("."),
    };

    let cancelled = || {
        cancel
            .as_ref()
            .map(|c| c.load(Ordering::Acquire))
            .unwrap_or(false)
    };

    // 取消优先于任何本地或远端副作用：已取消时绝不创建、截断或删除任何文件。
    if cancelled() {
        return Ok(json!({ "localPath": local_path, "cancelled": true }));
    }

    // 预检目标状态：避免在确定冲突/跳过/目标为目录时白耗远端带宽。
    match tokio::fs::symlink_metadata(&final_path).await {
        Ok(m) => {
            if m.is_dir()
                && matches!(
                    policy,
                    DownloadConflictPolicy::Overwrite | DownloadConflictPolicy::Error
                )
            {
                return Err("不能覆盖本地目录".into());
            }
            match policy {
                DownloadConflictPolicy::Error => {
                    return Ok(json!({ "localPath": local_path, "conflict": true }));
                }
                DownloadConflictPolicy::Skip => {
                    return Ok(json!({ "localPath": local_path, "skipped": true }));
                }
                DownloadConflictPolicy::Overwrite | DownloadConflictPolicy::Rename => {}
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.to_string()),
    }

    let name = PathBuf::from(remote_path)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "download.bin".into());
    let meta = sftp
        .metadata(remote_path)
        .await
        .map_err(|e| e.to_string())?;
    let expected_len = meta.size;

    if cancelled() {
        return Ok(json!({ "localPath": local_path, "cancelled": true }));
    }

    // 在目标同目录独占创建本次下载私有的临时文件，所有写入均通过单句柄滑窗流水线顺序落盘。
    let (part_path, mut local) = create_exclusive_local_temp(&parent_dir, &file_name).await?;
    let cfg = super::download_pipeline::PipelineConfig::default();
    let run_res = super::download_pipeline::pipelined_read_to_local(
        &sftp,
        remote_path,
        &mut local,
        0,
        expected_len,
        None,
        None,
        cancel.as_ref(),
        &cfg,
        |ev| match ev {
            super::download_pipeline::PipelineEvent::Progress {
                bytes,
                total,
                pct,
                recovered_from_stall,
            } => {
                emit_evt(
                    &app,
                    "sftp:progress",
                    json!({
                        "sessionId": session_id,
                        "taskId": task_id,
                        "op": op,
                        "name": name,
                        "phase": "transferring",
                        "recovered": recovered_from_stall,
                        "pct": pct,
                        "bytes": bytes,
                        "total": total,
                    }),
                );
            }
            super::download_pipeline::PipelineEvent::Stalled {
                stalled_ms,
                bytes,
                total,
                pct,
            } => {
                emit_evt(
                    &app,
                    "sftp:progress",
                    json!({
                        "sessionId": session_id,
                        "taskId": task_id,
                        "op": op,
                        "name": name,
                        "phase": "stalled",
                        "stalledMs": stalled_ms,
                        "pct": pct,
                        "bytes": bytes,
                        "total": total,
                    }),
                );
            }
            super::download_pipeline::PipelineEvent::CheckpointConfirmed { .. } => {}
        },
    )
    .await;

    let bytes = match run_res {
        Ok(got) => {
            if let Err(e) = verify_downloaded_len(expected_len, got) {
                drop(local);
                remove_temp_file(&part_path).await;
                return Err(e);
            }
            if let Err(e) = local.flush().await {
                drop(local);
                remove_temp_file(&part_path).await;
                return Err(format!("刷新本地临时文件失败: {e}"));
            }
            if inject_flush_error {
                drop(local);
                remove_temp_file(&part_path).await;
                return Err("刷新本地临时文件失败: simulated flush error".to_string());
            }
            let open_part = local.into_std().await;
            (got, open_part)
        }
        Err(super::download_pipeline::PipelineError::Cancelled { .. }) => {
            drop(local);
            remove_temp_file(&part_path).await;
            return Ok(json!({ "localPath": local_path, "cancelled": true }));
        }
        Err(
            super::download_pipeline::PipelineError::Recoverable { message, .. }
            | super::download_pipeline::PipelineError::LocalDisk { message, .. }
            | super::download_pipeline::PipelineError::Fatal { message, .. },
        ) => {
            drop(local);
            remove_temp_file(&part_path).await;
            return Err(message);
        }
    };
    let (bytes, open_part) = bytes;

    publish_downloaded_part(
        &part_path,
        &final_path,
        local_path,
        &file_name,
        policy,
        bytes,
        cancel.as_ref(),
        publish_gate.as_ref(),
        None,
        Some(open_part),
        publish_mode,
        #[cfg(test)]
        test_hooks,
    )
    .await
}

/// 在同目录创建私有 `0700` 暂存子目录 `.nbstage-<uuid>/f` 并以硬链接暂存待发布文件，
/// 在触碰 `final_path` 之前就地完成 `PartFileIdentity` 复核；Drop 时自动清理暂存文件与目录。
struct StagedPart {
    dir: PathBuf,
    path: PathBuf,
}

impl Drop for StagedPart {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
        let _ = std::fs::remove_dir(&self.dir);
    }
}

enum StagePartError {
    IdentityMismatch(String),
    HardLinkUnsupported(std::io::Error),
    Io(std::io::Error),
}

fn create_private_stage_dir(parent: &std::path::Path) -> std::io::Result<PathBuf> {
    let dir = parent.join(format!(
        ".nbstage-{}",
        &uuid::Uuid::new_v4().to_string()[..8]
    ));
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(&dir)?;
    Ok(dir)
}

fn stage_verified_part(
    part_path: &std::path::Path,
    expected_id: &super::resume_io::PartFileIdentity,
) -> Result<StagedPart, StagePartError> {
    let parent = match part_path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p,
        _ => std::path::Path::new("."),
    };
    let dir = create_private_stage_dir(parent).map_err(StagePartError::Io)?;
    let path = dir.join("f");
    if let Err(e) = std::fs::hard_link(part_path, &path) {
        let _ = std::fs::remove_dir(&dir);
        return if matches!(
            e.kind(),
            std::io::ErrorKind::Unsupported
                | std::io::ErrorKind::CrossesDevices
                | std::io::ErrorKind::InvalidInput
        ) {
            Err(StagePartError::HardLinkUnsupported(e))
        } else {
            Err(StagePartError::Io(e))
        };
    }
    let staged = StagedPart { dir, path };
    if let Err(msg) = super::resume::verify_published_path_identity(expected_id, &staged.path) {
        return Err(StagePartError::IdentityMismatch(msg));
    }
    Ok(staged)
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn publish_downloaded_part(
    part_path: &std::path::Path,
    final_path: &std::path::Path,
    local_path: &str,
    file_name: &str,
    policy: DownloadConflictPolicy,
    bytes: u64,
    cancel: Option<&std::sync::Arc<std::sync::atomic::AtomicBool>>,
    publish_gate: Option<&PublishGate>,
    pause_task_id: Option<&str>,
    open_part: Option<std::fs::File>,
    publish_mode: PublishNoReplaceMode,
    #[cfg(test)] test_hooks: DownloadTestHooks,
) -> Result<Value, String> {
    use std::sync::atomic::Ordering;
    let cancelled = || {
        cancel
            .map(|c| c.load(Ordering::Acquire))
            .unwrap_or(false)
    };
    let handle_cancelled = |part: &std::path::Path| {
        let keep_for_pause =
            pause_task_id.is_some_and(|id| super::resume::is_pause_requested(Some(id)));
        let part_owned = part.to_path_buf();
        let local_owned = local_path.to_string();
        async move {
            if keep_for_pause {
                return Ok(json!({
                    "localPath": local_owned, "cancelled": true, "__pausePending": true
                }));
            }
            remove_temp_file(&part_owned).await;
            Ok(json!({ "localPath": local_owned, "cancelled": true }))
        }
    };
    // 发布前快速核验一次取消：若已取消则不触碰最终目标，暂停态保留临时文件交编排器收口。
    if cancelled() {
        return handle_cancelled(part_path).await;
    }

    let enter_publish = || -> bool {
        match publish_gate {
            Some(gate) => gate(),
            None => !cancelled(),
        }
    };

    match policy {
        DownloadConflictPolicy::Overwrite => {
            // 将目标 lstat（目录拒绝 + Unix 普通文件读写权限提取，绝不跟随 symlink）置于最终
            // 取消/提交门闩之前，并在同一次阻塞调用内紧挨门闩执行 rename，彻底消除
            // 「最后一次取消检查 -> symlink_metadata().await -> rename」之间的异步窗口。
            let part_for_publish = part_path.to_path_buf();
            let final_for_publish = final_path.to_path_buf();
            let cancel_for_publish = cancel.cloned();
            let gate_for_publish = publish_gate.cloned();
            #[cfg(test)]
            let before_commit = test_hooks.before_overwrite_commit;
            #[cfg(test)]
            let after_gate = test_hooks.after_overwrite_gate;
            #[cfg(test)]
            let before_link_or_rename = test_hooks.before_commit_link_or_rename;
            let outcome = tokio::task::spawn_blocking(move || {
                #[cfg(unix)]
                let mut preserved_mode: Option<u32> = None;
                match std::fs::symlink_metadata(&final_for_publish) {
                    Ok(m) => {
                        if m.is_dir() {
                            return OverwritePublishOutcome::TargetIsDir;
                        }
                        // 仅当目标是已有普通文件（非 symlink）时提取原读写权限并剥离
                        // setuid/setgid/sticky 特殊位；symlink 绝不跟随，临时文件保持 0600。
                        #[cfg(unix)]
                        if m.file_type().is_file() {
                            use std::os::unix::fs::PermissionsExt;
                            preserved_mode = Some(m.permissions().mode() & 0o777);
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(e) => return OverwritePublishOutcome::IoErr(e),
                }

                #[cfg(test)]
                if let Some(hook) = before_commit {
                    hook();
                }

                let can_publish = match &gate_for_publish {
                    Some(gate) => gate(),
                    None => !cancel_for_publish
                        .as_ref()
                        .map(|c| c.load(Ordering::Acquire))
                        .unwrap_or(false),
                };
                if !can_publish {
                    return OverwritePublishOutcome::Cancelled;
                }

                #[cfg(test)]
                if let Some(hook) = after_gate {
                    hook();
                }

                // 通过已验证句柄完成身份与长度复核以及 fd 级权限设置（绝不按路径 chmod 跟随符号链接），
                // 并在 rename 后复核最终目标路径身份与原句柄一致，防发布窗口内 `.nbpart` 被外部替换。
                let expected_id = if let Some(ref file) = open_part {
                    let id = match super::resume::verify_open_part_ready_for_publish(
                        file,
                        &part_for_publish,
                        bytes,
                    ) {
                        Ok(id) => id,
                        Err(msg) => {
                            return OverwritePublishOutcome::IoErr(std::io::Error::other(msg));
                        }
                    };
                    #[cfg(unix)]
                    if let Some(mode) = preserved_mode {
                        use std::os::unix::fs::PermissionsExt;
                        if let Err(e) = file.set_permissions(std::fs::Permissions::from_mode(mode)) {
                            return OverwritePublishOutcome::IoErr(e);
                        }
                    }
                    Some(id)
                } else {
                    #[cfg(unix)]
                    if let Some(mode) = preserved_mode {
                        use std::os::unix::fs::PermissionsExt;
                        if let Err(e) = std::fs::set_permissions(
                            &part_for_publish,
                            std::fs::Permissions::from_mode(mode),
                        ) {
                            return OverwritePublishOutcome::IoErr(e);
                        }
                    }
                    None
                };

                #[cfg(test)]
                if let Some(hook) = before_link_or_rename {
                    hook(&part_for_publish);
                }

                if let Some(ref id) = expected_id {
                    // 在私有 `0700` 暂存子目录 `.nbstage-<uuid>/f` 内先硬链接并复核身份，再 rename 覆盖目标；
                    // 校验不通过时仅销毁暂存目录，绝不触碰 `final_for_publish`。
                    match stage_verified_part(&part_for_publish, id) {
                        Ok(staged) => {
                            #[cfg(windows)]
                            drop(open_part);
                            match std::fs::rename(&staged.path, &final_for_publish) {
                                Ok(()) => {
                                    drop(staged);
                                    if super::resume::verify_path_matches_identity(
                                        id,
                                        &part_for_publish,
                                        "",
                                    )
                                    .is_ok()
                                    {
                                        let _ = std::fs::remove_file(&part_for_publish);
                                    }
                                    #[cfg(not(windows))]
                                    drop(open_part);
                                    return OverwritePublishOutcome::Published;
                                }
                                Err(e) => {
                                    drop(staged);
                                    #[cfg(not(windows))]
                                    drop(open_part);
                                    if std::fs::symlink_metadata(&final_for_publish)
                                        .is_ok_and(|m| m.is_dir())
                                    {
                                        return OverwritePublishOutcome::TargetIsDir;
                                    }
                                    return OverwritePublishOutcome::IoErr(e);
                                }
                            }
                        }
                        Err(StagePartError::IdentityMismatch(msg)) => {
                            #[cfg(not(windows))]
                            drop(open_part);
                            return OverwritePublishOutcome::IoErr(std::io::Error::other(msg));
                        }
                        Err(StagePartError::HardLinkUnsupported(_)) => {
                            // POSIX 文件系统边界（如 FAT/exFAT 无硬链接且无基于 FD 的 rename 系统调用）：
                            // 退回直接 rename 前再做一次路径身份复核，尽量收窄窗口。
                            if let Err(msg) = super::resume::verify_path_matches_identity(
                                id,
                                &part_for_publish,
                                "本地临时文件在发布前已被外部替换",
                            ) {
                                #[cfg(not(windows))]
                                drop(open_part);
                                return OverwritePublishOutcome::IoErr(std::io::Error::other(msg));
                            }
                        }
                        Err(StagePartError::Io(e)) => {
                            #[cfg(not(windows))]
                            drop(open_part);
                            return OverwritePublishOutcome::IoErr(e);
                        }
                    }
                }

                #[cfg(windows)]
                drop(open_part);

                match std::fs::rename(&part_for_publish, &final_for_publish) {
                    Ok(()) => {
                        #[cfg(not(windows))]
                        drop(open_part);
                        OverwritePublishOutcome::Published
                    }
                    Err(e) => {
                        if std::fs::symlink_metadata(&final_for_publish).is_ok_and(|m| m.is_dir()) {
                            OverwritePublishOutcome::TargetIsDir
                        } else {
                            OverwritePublishOutcome::IoErr(e)
                        }
                    }
                }
            })
            .await
            .map_err(|e| format!("发布下载文件失败: {e}"))?;

            match outcome {
                OverwritePublishOutcome::Published => {
                    Ok(json!({ "localPath": local_path, "bytes": bytes }))
                }
                OverwritePublishOutcome::Cancelled => {
                    handle_cancelled(part_path).await
                }
                OverwritePublishOutcome::TargetIsDir => {
                    remove_temp_file(part_path).await;
                    Err("不能覆盖本地目录".into())
                }
                OverwritePublishOutcome::IoErr(e) => {
                    remove_temp_file(part_path).await;
                    Err(format!("发布下载文件失败: {e}"))
                }
            }
        }
        DownloadConflictPolicy::Error => {
            if !enter_publish() {
                drop(open_part);
                return handle_cancelled(part_path).await;
            }
            let expected_id = if let Some(ref file) = open_part {
                match super::resume::verify_open_part_ready_for_publish(file, part_path, bytes) {
                    Ok(id) => Some(id),
                    Err(msg) => {
                        drop(open_part);
                        remove_temp_file(part_path).await;
                        return Err(msg);
                    }
                }
            } else {
                None
            };
            #[cfg(test)]
            if let Some(hook) = test_hooks.before_commit_link_or_rename {
                hook(part_path);
            }
            let staged = if let (Some(ref id), PublishNoReplaceMode::Native) =
                (&expected_id, publish_mode)
            {
                match stage_verified_part(part_path, id) {
                    Ok(s) => Some(s),
                    Err(StagePartError::IdentityMismatch(msg)) => {
                        drop(open_part);
                        return Err(msg);
                    }
                    Err(StagePartError::HardLinkUnsupported(e)) => {
                        drop(open_part);
                        remove_temp_file(part_path).await;
                        return Err(format!(
                            "发布下载文件失败: 当前文件系统不支持原子非覆盖发布（硬链接不可用: {e}），为避免覆盖已有文件已安全中止，未修改或删除目标文件"
                        ));
                    }
                    Err(StagePartError::Io(e)) => {
                        drop(open_part);
                        remove_temp_file(part_path).await;
                        return Err(format!("发布下载文件失败: {e}"));
                    }
                }
            } else {
                None
            };
            #[cfg(windows)]
            drop(open_part);
            let src_for_link = staged.as_ref().map(|s| s.path.as_path()).unwrap_or(part_path);
            let pub_res =
                publish_no_overwrite_keep_part_with_mode(src_for_link, final_path, publish_mode)
                    .await;
            drop(staged);
            if let Some(ref id) = expected_id {
                if super::resume::verify_path_matches_identity(id, part_path, "").is_ok() {
                    remove_temp_file(part_path).await;
                }
            } else {
                remove_temp_file(part_path).await;
            }
            #[cfg(not(windows))]
            drop(open_part);
            match pub_res {
                Ok(()) => Ok(json!({ "localPath": local_path, "bytes": bytes })),
                Err(PublishNoOverwriteError::AlreadyExists) => {
                    Ok(json!({ "localPath": local_path, "conflict": true }))
                }
                Err(
                    PublishNoOverwriteError::Unsupported(e) | PublishNoOverwriteError::Other(e),
                ) => Err(format!("发布下载文件失败: {e}")),
            }
        }
        DownloadConflictPolicy::Skip => {
            if !enter_publish() {
                drop(open_part);
                return handle_cancelled(part_path).await;
            }
            let expected_id = if let Some(ref file) = open_part {
                match super::resume::verify_open_part_ready_for_publish(file, part_path, bytes) {
                    Ok(id) => Some(id),
                    Err(msg) => {
                        drop(open_part);
                        remove_temp_file(part_path).await;
                        return Err(msg);
                    }
                }
            } else {
                None
            };
            #[cfg(test)]
            if let Some(hook) = test_hooks.before_commit_link_or_rename {
                hook(part_path);
            }
            let staged = if let (Some(ref id), PublishNoReplaceMode::Native) =
                (&expected_id, publish_mode)
            {
                match stage_verified_part(part_path, id) {
                    Ok(s) => Some(s),
                    Err(StagePartError::IdentityMismatch(msg)) => {
                        drop(open_part);
                        return Err(msg);
                    }
                    Err(StagePartError::HardLinkUnsupported(e)) => {
                        drop(open_part);
                        remove_temp_file(part_path).await;
                        return Err(format!(
                            "发布下载文件失败: 当前文件系统不支持原子非覆盖发布（硬链接不可用: {e}），为避免覆盖已有文件已安全中止，未修改或删除目标文件"
                        ));
                    }
                    Err(StagePartError::Io(e)) => {
                        drop(open_part);
                        remove_temp_file(part_path).await;
                        return Err(format!("发布下载文件失败: {e}"));
                    }
                }
            } else {
                None
            };
            #[cfg(windows)]
            drop(open_part);
            let src_for_link = staged.as_ref().map(|s| s.path.as_path()).unwrap_or(part_path);
            let pub_res =
                publish_no_overwrite_keep_part_with_mode(src_for_link, final_path, publish_mode)
                    .await;
            drop(staged);
            if let Some(ref id) = expected_id {
                if super::resume::verify_path_matches_identity(id, part_path, "").is_ok() {
                    remove_temp_file(part_path).await;
                }
            } else {
                remove_temp_file(part_path).await;
            }
            #[cfg(not(windows))]
            drop(open_part);
            match pub_res {
                Ok(()) => Ok(json!({ "localPath": local_path, "bytes": bytes, "skipped": false })),
                Err(PublishNoOverwriteError::AlreadyExists) => {
                    Ok(json!({ "localPath": local_path, "skipped": true }))
                }
                Err(
                    PublishNoOverwriteError::Unsupported(e) | PublishNoOverwriteError::Other(e),
                ) => Err(format!("发布下载文件失败: {e}")),
            }
        }
        DownloadConflictPolicy::Rename => {
            if !enter_publish() {
                drop(open_part);
                return handle_cancelled(part_path).await;
            }
            let expected_id = if let Some(ref file) = open_part {
                match super::resume::verify_open_part_ready_for_publish(file, part_path, bytes) {
                    Ok(id) => Some(id),
                    Err(msg) => {
                        drop(open_part);
                        remove_temp_file(part_path).await;
                        return Err(msg);
                    }
                }
            } else {
                None
            };
            #[cfg(test)]
            if let Some(hook) = test_hooks.before_commit_link_or_rename {
                hook(part_path);
            }
            let staged = if let (Some(ref id), PublishNoReplaceMode::Native) =
                (&expected_id, publish_mode)
            {
                match stage_verified_part(part_path, id) {
                    Ok(s) => Some(s),
                    Err(StagePartError::IdentityMismatch(msg)) => {
                        drop(open_part);
                        return Err(msg);
                    }
                    Err(StagePartError::HardLinkUnsupported(e)) => {
                        drop(open_part);
                        remove_temp_file(part_path).await;
                        return Err(format!(
                            "发布下载文件失败: 当前文件系统不支持原子非覆盖发布（硬链接不可用: {e}），为避免覆盖已有文件已安全中止，未修改或删除目标文件"
                        ));
                    }
                    Err(StagePartError::Io(e)) => {
                        drop(open_part);
                        remove_temp_file(part_path).await;
                        return Err(format!("发布下载文件失败: {e}"));
                    }
                }
            } else {
                None
            };
            #[cfg(windows)]
            drop(open_part);
            let src_for_link = staged.as_ref().map(|s| s.path.as_path()).unwrap_or(part_path);
            let pub_res = publish_local_with_rename_keep_part_with_mode(
                src_for_link,
                final_path,
                file_name,
                publish_mode,
            )
            .await;
            drop(staged);
            if let Some(ref id) = expected_id {
                if super::resume::verify_path_matches_identity(id, part_path, "").is_ok() {
                    remove_temp_file(part_path).await;
                }
            } else {
                remove_temp_file(part_path).await;
            }
            #[cfg(not(windows))]
            drop(open_part);
            match pub_res {
                Ok(published) => Ok(json!({
                    "localPath": published.to_string_lossy(),
                    "renamed": published != final_path,
                    "skipped": false,
                    "bytes": bytes,
                })),
                Err(e) => Err(e),
            }
        }
    }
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
