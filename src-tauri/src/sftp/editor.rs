/* ---------------- 远程在线编辑(readText / writeText) ----------------
文件分屏双击远端文本文件的原路径是「下载临时副本 + 系统程序打开」,改完
回不了远端。这里给内置编辑器提供两个 IPC:读出规范化内容 + SHA256,
回写时用 SHA256 做乐观并发校验,并保留远端文件的权限与换行风格。 */
use super::meta::remote_dir_of;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// 在线编辑默认读取上限(2 MiB)与硬上限(4 MiB)。整份内容会同时驻留在
/// 远端读缓冲、规范化字符串与前端 textarea 三处,上限即内存放大系数。
/// 默认值与硬上限都可被调用方用 maxBytes 在区间内下调。
pub const EDIT_MAX_BYTES: u64 = 2 * 1024 * 1024;
pub const EDIT_MAX_LIMIT_BYTES: u64 = 4 * 1024 * 1024;

pub const E_NOT_FILE: &str = "E_NOT_FILE";
pub const E_TOO_LARGE: &str = "E_TOO_LARGE";
pub const E_BINARY: &str = "E_BINARY";
pub const E_ATOMIC_UNSUPPORTED: &str = "E_ATOMIC_UNSUPPORTED";

/// 错误串统一是 `<CODE>: <中文提示>` 的单行信封:前端按前缀分流(二进制/
/// 超大要改问「用系统程序打开」，不支持原子替换要问另存或显式确认原位覆盖),
/// 用户看到的是冒号后的中文。
pub fn editor_err(code: &str, msg: impl AsRef<str>) -> String {
    format!("{code}: {}", msg.as_ref())
}

/// 从错误串里取机读码(E_*),供前端/测试判定;非编辑器错误返回 None。
pub fn editor_error_code(msg: &str) -> Option<&str> {
    let head = msg.split(':').next().unwrap_or("").trim();
    matches!(
        head,
        E_NOT_FILE | E_TOO_LARGE | E_BINARY | E_ATOMIC_UNSUPPORTED
    )
    .then_some(head)
}

fn fmt_mib(bytes: u64) -> String {
    format!("{:.1} MiB", bytes as f64 / (1024.0 * 1024.0))
}

/// 二进制判定:NUL 字节或非法 UTF-8 都不可在线编辑。缺一不可 —— GBK/UTF-16
/// 文本没有 NUL,但按 UTF-8 解会把内容替换成 U+FFFD,一保存就写坏远端文件。
pub fn looks_binary(bytes: &[u8]) -> bool {
    bytes.contains(&0) || std::str::from_utf8(bytes).is_err()
}

/// 换行风格探测:出现 `\r\n` 即 CRLF(混合风格按主风格还原,单独 `\r` 视为 LF)。
pub fn detect_eol(bytes: &[u8]) -> &'static str {
    if bytes.windows(2).any(|w| w == b"\r\n") {
        "crlf"
    } else {
        "lf"
    }
}

/// 交给前端编辑的内容一律规范化成 `\n`:单独 `\r`(老 Mac 风格)也归一,
/// 否则回写时 `\r\n` 还原会在孤立 `\r` 后面再插一个 `\n`。
pub fn normalize_newlines(text: &str) -> String {
    text.replace("\r\n", "\n").replace('\r', "\n")
}

/// 回写时按原文件风格还原(前端内容始终是 `\n`)。
pub fn restore_newlines(text: &str, eol: &str) -> String {
    if eol == "crlf" {
        text.replace('\n', "\r\n")
    } else {
        text.to_string()
    }
}

pub fn sha256_of(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    crate::signing::hex(&h.finalize())
}

/// 读远端文本文件 + stat 元信息。错误码:E_NOT_FILE(目录/不存在)、
/// E_TOO_LARGE(超过 maxBytes)、E_BINARY(NUL 或非法 UTF-8)。
pub async fn read_text(
    sftp: &russh_sftp::client::SftpSession,
    remote_path: &str,
    max_bytes: Option<u64>,
) -> Result<Value, String> {
    if remote_path.trim().is_empty() {
        return Err(editor_err(E_NOT_FILE, "缺少远端路径"));
    }
    let max = max_bytes
        .filter(|m| *m > 0)
        .map(|m| m.min(EDIT_MAX_LIMIT_BYTES))
        .unwrap_or(EDIT_MAX_BYTES);
    let meta = sftp.metadata(remote_path).await.map_err(|e| {
        editor_err(
            E_NOT_FILE,
            format!("读取远端文件信息失败(文件可能已被删除): {e}"),
        )
    })?;
    if meta.is_dir() {
        return Err(editor_err(E_NOT_FILE, "目录不支持在线编辑,请双击进入"));
    }
    let stat_size = meta.size.unwrap_or(0);
    if stat_size > max {
        return Err(editor_err(
            E_TOO_LARGE,
            format!(
                "文件 {} 超过在线编辑上限 {}",
                fmt_mib(stat_size),
                fmt_mib(max)
            ),
        ));
    }
    // 远端 STAT 未返回权限位时按最小权限 0600 展示，避免前端误判为全局可读 0644。
    let mode = meta
        .permissions
        .map(|p| p & 0o7777)
        .unwrap_or(TEMP_FILE_RESTRICTED_MODE);
    let mtime = meta.mtime.unwrap_or(0) as u64 * 1000;
    let mut file = sftp
        .open(remote_path)
        .await
        .map_err(|e| editor_err(E_NOT_FILE, format!("打开远端文件失败: {e}")))?;
    let mut bytes: Vec<u8> = Vec::with_capacity(stat_size.min(max) as usize);
    let mut chunk = vec![0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut chunk)
            .await
            .map_err(|e| format!("读取远端文件失败: {e}"))?;
        if n == 0 {
            break;
        }
        // stat 与 open 之间文件可能被追加:按上限截断而不是读爆内存
        if bytes.len() as u64 + n as u64 > max {
            return Err(editor_err(
                E_TOO_LARGE,
                format!("文件超过在线编辑上限 {}", fmt_mib(max)),
            ));
        }
        bytes.extend_from_slice(&chunk[..n]);
    }
    if looks_binary(&bytes) {
        return Err(editor_err(
            E_BINARY,
            "二进制文件不支持在线编辑,请用系统程序打开",
        ));
    }
    // looks_binary 已确认合法 UTF-8
    let text = String::from_utf8_lossy(&bytes);
    Ok(json!({
        "path": remote_path,
        "content": normalize_newlines(&text),
        "sha256": sha256_of(&bytes),
        "size": bytes.len(),
        "mtime": mtime,
        "mode": mode,
        "eol": detect_eol(&bytes),
    }))
}

/// 远程编辑写回的显式降级/另存选项。
#[derive(Debug, Clone, Default)]
pub struct WriteTextOptions {
    /// 仅当服务端明确不支持原子替换(`AtomicUnsupported`)且用户显式确认时，
    /// 才允许走原位截断覆写(保留原 inode 权限)。写入失败(`WriteFailure`)与
    /// 结果未知(`Uncertain`)即使该项为 true 也绝不降级。
    pub allow_in_place_fallback: bool,
    /// 另存为新的远端绝对路径（独占创建，不覆盖已存在文件）。
    pub save_as_path: Option<String>,
}

/// 临时文件原子替换的强类型失败分类。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum TempReplaceError {
    /// 写入、关闭或常规失败：绝不得回退原位截断，必须保留原件。
    WriteFailure {
        stage: &'static str,
        message: String,
        created_tmp: Option<String>,
    },
    /// 服务端能力或目录权限不支持原子替换（不可建同目录临时文件 / 不支持 setstat /
    /// 不支持 posix-rename 覆盖已有文件）：不得静默截断，应引导用户另存或显式确认。
    AtomicUnsupported {
        stage: &'static str,
        message: String,
        created_tmp: Option<String>,
    },
    /// 通道死亡 / 超时 / 断连：远端结果未知，绝不得回退或重放。
    Uncertain {
        stage: &'static str,
        message: String,
        created_tmp: Option<String>,
    },
}

fn is_sftp_error_uncertain(err: &russh_sftp::client::error::Error) -> bool {
    use russh_sftp::client::error::Error;
    !matches!(err, Error::Status(_) | Error::Limited(_))
}

const TEMP_FILE_RESTRICTED_MODE: u32 = 0o600;

fn attrs_with_permissions(mode: u32) -> russh_sftp::protocol::FileAttributes {
    let mut attrs = russh_sftp::protocol::FileAttributes::default();
    attrs.permissions = Some(mode & 0o7777);
    attrs
}

enum TempOpenError {
    Uncertain(String),
    AtomicUnsupported(String),
    Failure(String),
}

/// 在目标同目录独占创建权限受限(0600)的临时文件。
async fn create_exclusive_temp_file(
    sftp: &russh_sftp::client::SftpSession,
    sibling_path: &str,
) -> Result<(String, russh_sftp::client::fs::File), TempOpenError> {
    use russh_sftp::client::error::Error as SftpErr;
    use russh_sftp::protocol::{OpenFlags, StatusCode};

    let dir = remote_dir_of(sibling_path);
    let dir_prefix = dir.trim_end_matches('/');
    for _ in 0..8 {
        let candidate = format!(
            "{}/.nebula-edit-{}.tmp",
            dir_prefix,
            &uuid::Uuid::new_v4().to_string()[..8]
        );
        match sftp
            .open_with_flags_and_attributes(
                &candidate,
                OpenFlags::CREATE | OpenFlags::WRITE | OpenFlags::EXCLUDE,
                attrs_with_permissions(TEMP_FILE_RESTRICTED_MODE),
            )
            .await
        {
            Ok(f) => return Ok((candidate, f)),
            Err(e) => {
                if is_sftp_error_uncertain(&e) {
                    return Err(TempOpenError::Uncertain(e.to_string()));
                }
                if matches!(
                    e,
                    SftpErr::Status(ref s)
                        if matches!(
                            s.status_code,
                            StatusCode::OpUnsupported | StatusCode::PermissionDenied
                        )
                ) {
                    return Err(TempOpenError::AtomicUnsupported(e.to_string()));
                }
                // SFTP v3 对 EEXIST 常报泛化 Failure：用 lstat 区分名字撞车与真实写错误
                if matches!(e, SftpErr::Status(ref s) if s.status_code == StatusCode::Failure) {
                    match sftp.symlink_metadata(&candidate).await {
                        Ok(_) => continue,
                        Err(e2) if is_sftp_error_uncertain(&e2) => {
                            return Err(TempOpenError::Uncertain(e2.to_string()));
                        }
                        Err(_) => {}
                    }
                }
                return Err(TempOpenError::Failure(e.to_string()));
            }
        }
    }
    Err(TempOpenError::Failure("无法分配唯一的远端临时文件".into()))
}

/// 写入临时文件后原子替换。按阶段精确区分写入失败、能力不支持与结果未知，
/// 并精确携带本次是否成功创建临时文件，确保调用方只清理本次私有临时文件。
async fn temp_replace(
    sftp: &russh_sftp::client::SftpSession,
    final_path: &str,
    bytes: &[u8],
    mode: u32,
) -> Result<(), TempReplaceError> {
    use russh_sftp::client::error::Error as SftpErr;
    use russh_sftp::protocol::StatusCode;

    let (tmp_path, mut tmp) = match create_exclusive_temp_file(sftp, final_path).await {
        Ok(pair) => pair,
        Err(TempOpenError::Uncertain(message)) => {
            return Err(TempReplaceError::Uncertain {
                stage: "open",
                message,
                created_tmp: None,
            });
        }
        Err(TempOpenError::AtomicUnsupported(message)) => {
            return Err(TempReplaceError::AtomicUnsupported {
                stage: "open",
                message,
                created_tmp: None,
            });
        }
        Err(TempOpenError::Failure(message)) => {
            return Err(TempReplaceError::WriteFailure {
                stage: "open",
                message,
                created_tmp: None,
            });
        }
    };

    // 写入正文前先确保临时文件为受限权限(0600)，防止服务端忽略 OPEN 属性或放宽 umask
    // 导致敏感内容在写入期间暴露；改不动权限就整条临时路径作废。
    if let Err(e) = sftp
        .set_metadata(&tmp_path, attrs_with_permissions(TEMP_FILE_RESTRICTED_MODE))
        .await
    {
        if is_sftp_error_uncertain(&e) {
            drop(tmp);
            return Err(TempReplaceError::Uncertain {
                stage: "chmod",
                message: e.to_string(),
                created_tmp: Some(tmp_path),
            });
        }
        let _ = tmp.shutdown().await;
        if matches!(
            e,
            SftpErr::Status(ref s)
                if matches!(
                    s.status_code,
                    StatusCode::OpUnsupported | StatusCode::PermissionDenied
                )
        ) {
            return Err(TempReplaceError::AtomicUnsupported {
                stage: "chmod",
                message: e.to_string(),
                created_tmp: Some(tmp_path),
            });
        }
        return Err(TempReplaceError::WriteFailure {
            stage: "chmod",
            message: e.to_string(),
            created_tmp: Some(tmp_path),
        });
    }

    let write_res = match tmp.write_all(bytes).await {
        Ok(()) => tmp.flush().await,
        Err(e) => Err(e),
    };
    if let Err(e) = write_res {
        let msg = e.to_string();
        if super::is_channel_dead_error(&msg) {
            drop(tmp);
            return Err(TempReplaceError::Uncertain {
                stage: "write",
                message: msg,
                created_tmp: Some(tmp_path),
            });
        }
        // 先关闭远端句柄再清理临时文件(Windows SFTP 服务端打开中的句柄可能阻止删除)
        let _ = tmp.shutdown().await;
        drop(tmp);
        return Err(TempReplaceError::WriteFailure {
            stage: "write",
            message: msg,
            created_tmp: Some(tmp_path),
        });
    }
    if let Err(e) = tmp.shutdown().await {
        let msg = e.to_string();
        drop(tmp);
        if super::is_channel_dead_error(&msg) {
            return Err(TempReplaceError::Uncertain {
                stage: "close",
                message: msg,
                created_tmp: Some(tmp_path),
            });
        }
        return Err(TempReplaceError::WriteFailure {
            stage: "close",
            message: msg,
            created_tmp: Some(tmp_path),
        });
    }

    // 权限必须在 rename 之前同步成原文件模式(若原文件不是 0600)。
    let target_mode = mode & 0o7777;
    if target_mode != TEMP_FILE_RESTRICTED_MODE {
        if let Err(e) = sftp
            .set_metadata(&tmp_path, attrs_with_permissions(target_mode))
            .await
        {
            if is_sftp_error_uncertain(&e) {
                return Err(TempReplaceError::Uncertain {
                    stage: "chmod",
                    message: e.to_string(),
                    created_tmp: Some(tmp_path),
                });
            }
            if matches!(
                e,
                SftpErr::Status(ref s)
                    if matches!(
                        s.status_code,
                        StatusCode::OpUnsupported | StatusCode::PermissionDenied
                    )
            ) {
                return Err(TempReplaceError::AtomicUnsupported {
                    stage: "chmod",
                    message: e.to_string(),
                    created_tmp: Some(tmp_path),
                });
            }
            return Err(TempReplaceError::WriteFailure {
                stage: "chmod",
                message: e.to_string(),
                created_tmp: Some(tmp_path),
            });
        }
    }

    // 目标存在时普通 RENAME 在 SFTP v3 上必失败,原子替换只能走 posix-rename@openssh.com。
    // 使用 posix_rename_strict 保留服务端显式 OpUnsupported 信号，绝不把泛化 Failure 误判为能力不支持。
    if let Err(e) = sftp.posix_rename_strict(&tmp_path, final_path).await {
        if is_sftp_error_uncertain(&e) {
            return Err(TempReplaceError::Uncertain {
                stage: "rename",
                message: e.to_string(),
                created_tmp: Some(tmp_path),
            });
        }
        if matches!(
            e,
            SftpErr::Status(ref s) if s.status_code == StatusCode::OpUnsupported
        ) {
            return Err(TempReplaceError::AtomicUnsupported {
                stage: "rename",
                message: e.to_string(),
                created_tmp: Some(tmp_path),
            });
        }
        return Err(TempReplaceError::WriteFailure {
            stage: "rename",
            message: e.to_string(),
            created_tmp: Some(tmp_path),
        });
    }
    Ok(())
}

/// 另存为新远端文件（同目录独占创建受限权限临时文件，写入前保证具备合适权限，
/// 最终以禁止覆盖的方式发布；任何失败仅移除本次临时文件，绝不删除目标路径）。
async fn save_as_new_file(
    sftp: &russh_sftp::client::SftpSession,
    target_path: &str,
    bytes: &[u8],
    mode: u32,
) -> Result<(), String> {
    use russh_sftp::client::error::Error as SftpErr;
    use russh_sftp::protocol::StatusCode;

    if !target_path.starts_with('/') || target_path.contains('\0') || target_path.ends_with('/') {
        return Err("另存目标必须是绝对路径".into());
    }

    // 预检目标是否已存在（快速失败；并发新建仍由最终禁止覆盖的 RENAME 兜底）
    match sftp.symlink_metadata(target_path).await {
        Ok(_) => return Err(format!("另存目标已存在，未覆盖: {target_path}")),
        Err(e) if is_sftp_error_uncertain(&e) => {
            return Err(format!("另存检查目标失败: {e}"));
        }
        Err(SftpErr::Status(ref s)) if s.status_code == StatusCode::NoSuchFile => {}
        Err(e) => {
            return Err(format!("另存检查目标失败: {e}"));
        }
    }

    let (tmp_path, mut tmp) = match create_exclusive_temp_file(sftp, target_path).await {
        Ok(pair) => pair,
        Err(
            TempOpenError::Uncertain(msg)
            | TempOpenError::AtomicUnsupported(msg)
            | TempOpenError::Failure(msg),
        ) => {
            return Err(format!("另存失败(open): {msg}"));
        }
    };

    let target_mode = mode & 0o7777;
    // 写入前确保临时文件具备合适权限：
    // 1) 优先用 SETSTAT 显式收紧为 0600，避免服务端忽略 OPEN 属性导致敏感内容写入时以 0644 暴露；
    // 2) 若服务端明确不支持 SETSTAT(OpUnsupported)，通过 lstat 核验 OPEN 实际生效的权限：
    //    仅当实际权限不宽于原文件权限 `(actual & !target_mode) == 0` 时才允许继续写入；
    //    否则立刻中止并清理临时文件，绝不把 0600 静默放宽成 0644。
    let setstat_supported = match sftp
        .set_metadata(&tmp_path, attrs_with_permissions(TEMP_FILE_RESTRICTED_MODE))
        .await
    {
        Ok(()) => true,
        Err(e) if is_sftp_error_uncertain(&e) => {
            drop(tmp);
            return Err(format!("另存失败(chmod): {e}"));
        }
        Err(SftpErr::Status(ref s)) if s.status_code == StatusCode::OpUnsupported => {
            match sftp.symlink_metadata(&tmp_path).await {
                Ok(meta) => match meta.permissions.map(|p| p & 0o7777) {
                    Some(actual) if (actual & !target_mode) == 0 => false,
                    Some(actual) => {
                        let _ = tmp.shutdown().await;
                        let _ = sftp.remove_file(&tmp_path).await;
                        return Err(format!(
                            "另存失败(chmod): 服务端不支持设置权限，且临时文件权限({actual:04o})宽于原文件({target_mode:04o})"
                        ));
                    }
                    None => {
                        let _ = tmp.shutdown().await;
                        let _ = sftp.remove_file(&tmp_path).await;
                        return Err(
                            "另存失败(chmod): 服务端不支持设置权限且未返回临时文件权限".into()
                        );
                    }
                },
                Err(e2) => {
                    if is_sftp_error_uncertain(&e2) {
                        drop(tmp);
                    } else {
                        let _ = tmp.shutdown().await;
                        let _ = sftp.remove_file(&tmp_path).await;
                    }
                    return Err(format!(
                        "另存失败(chmod): 服务端不支持设置权限且无法核验权限: {e2}"
                    ));
                }
            }
        }
        Err(e) => {
            let _ = tmp.shutdown().await;
            let _ = sftp.remove_file(&tmp_path).await;
            return Err(format!("另存失败(chmod): {e}"));
        }
    };

    let write_res = match tmp.write_all(bytes).await {
        Ok(()) => tmp.flush().await,
        Err(e) => Err(e),
    };
    if let Err(e) = write_res {
        let msg = e.to_string();
        if super::is_channel_dead_error(&msg) {
            drop(tmp);
            return Err(format!("另存失败(write): {msg}"));
        }
        let _ = tmp.shutdown().await;
        drop(tmp);
        let _ = sftp.remove_file(&tmp_path).await;
        return Err(format!("另存失败(write): {msg}"));
    }

    if let Err(e) = tmp.shutdown().await {
        let msg = e.to_string();
        drop(tmp);
        if !super::is_channel_dead_error(&msg) {
            let _ = sftp.remove_file(&tmp_path).await;
        }
        return Err(format!("另存失败(close): {msg}"));
    }

    if setstat_supported && target_mode != TEMP_FILE_RESTRICTED_MODE {
        if let Err(e) = sftp
            .set_metadata(&tmp_path, attrs_with_permissions(target_mode))
            .await
        {
            if !is_sftp_error_uncertain(&e) {
                let _ = sftp.remove_file(&tmp_path).await;
            }
            return Err(format!("另存失败(chmod): {e}"));
        }
    }

    // 以禁止覆盖的方式发布（普通 SFTP RENAME，绝不调用 posix-rename）；
    // 失败时仅移除本次临时文件，保护并发新建的他人文件。
    if let Err(e) = super::publish_remote_file(sftp, &tmp_path, target_path, false).await {
        if is_sftp_error_uncertain(&e) {
            return Err(format!("另存发布结果不确定: {e}"));
        }
        let _ = sftp.remove_file(&tmp_path).await;
        if sftp.symlink_metadata(target_path).await.is_ok() {
            return Err(format!("另存目标已存在，未覆盖: {target_path}"));
        }
        return Err(format!("另存失败(rename): {e}"));
    }

    Ok(())
}

/// 原位截断覆写(仅在服务端不支持原子替换且用户显式确认时触发):保留 inode,权限随之不变。
async fn overwrite_in_place(
    sftp: &russh_sftp::client::SftpSession,
    path: &str,
    bytes: &[u8],
) -> Result<(), String> {
    use russh_sftp::protocol::OpenFlags;
    let mut f = sftp
        .open_with_flags(path, OpenFlags::WRITE | OpenFlags::TRUNCATE)
        .await
        .map_err(|e| e.to_string())?;
    f.write_all(bytes).await.map_err(|e| e.to_string())?;
    f.shutdown().await.map_err(|e| e.to_string())
}

/// 回写远端文本。expected_sha256 是读出时的原始字节哈希;远端当前哈希不一致
/// 时(非 force)返回 `{ saved:false, conflict:true, currentSha256 }`,绝不覆盖。
/// 写入失败或服务端不支持原子替换时绝不静默回退原位截断。
pub async fn write_text(
    sftp: &russh_sftp::client::SftpSession,
    remote_path: &str,
    content: &str,
    expected_sha256: Option<&str>,
    eol: Option<&str>,
    force: bool,
) -> Result<Value, String> {
    write_text_with_options(
        sftp,
        remote_path,
        content,
        expected_sha256,
        eol,
        force,
        WriteTextOptions::default(),
    )
    .await
}

pub async fn write_text_with_options(
    sftp: &russh_sftp::client::SftpSession,
    remote_path: &str,
    content: &str,
    expected_sha256: Option<&str>,
    eol: Option<&str>,
    force: bool,
    options: WriteTextOptions,
) -> Result<Value, String> {
    if remote_path.trim().is_empty() {
        return Err(editor_err(E_NOT_FILE, "缺少远端路径"));
    }
    let expected = expected_sha256.map(str::trim).filter(|s| !s.is_empty());
    let meta = sftp
        .metadata(remote_path)
        .await
        .map_err(|e| editor_err(E_NOT_FILE, format!("远端文件不存在或不可读: {e}")))?;
    if meta.is_dir() {
        return Err(editor_err(E_NOT_FILE, "目录不支持在线编辑"));
    }
    // 远端源 STAT 未提供权限位时绝不能默认 0644（否则会悄悄把原本受限的私密文件放宽成
    // 全局可读）；按最小权限 0600 处理，若服务端既不支持 SETSTAT 又未在 OPEN 生效 0600，
    // 后续核验会明确拒绝发布。
    let mode = meta
        .permissions
        .map(|p| p & 0o7777)
        .unwrap_or(TEMP_FILE_RESTRICTED_MODE);
    // 前端内容恒为 \n;先规范化再还原,粘贴进别的换行风格也不会叠成 \r\r\n
    let payload = restore_newlines(&normalize_newlines(content), eol.unwrap_or("lf"));
    let bytes = payload.as_bytes();

    // 另存为新路径：不触碰原文件，独占创建目标路径
    if let Some(save_as) = options
        .save_as_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if super::normalize_abs(save_as) == super::normalize_abs(remote_path) {
            return Err("另存路径不能与原文件路径相同".into());
        }
        save_as_new_file(sftp, save_as, bytes, mode).await?;
        let after = sftp.metadata(save_as).await.ok();
        return Ok(json!({
            "saved": true,
            "conflict": false,
            "savedAs": true,
            "path": save_as,
            "sha256": sha256_of(bytes),
            "size": bytes.len(),
            "mtime": after.and_then(|m| m.mtime).unwrap_or(0) as u64 * 1000,
        }));
    }

    // 并发校验用原始字节哈希(与 readText 返回的 sha256 同源)。force 直接跳过
    // 这次读取:远端可能已被别人扩成 >硬上限,读全量既白花内存,又会把「强制
    // 覆盖」拦成 E_TOO_LARGE —— 而 force 的语义本来就不需要比对当前内容。
    if !force {
        let Some(expected) = expected else {
            return Err("缺少 expectedSha256:保存必须带读出时的文件哈希".into());
        };
        let mut file = sftp
            .open(remote_path)
            .await
            .map_err(|e| editor_err(E_NOT_FILE, format!("打开远端文件失败: {e}")))?;
        let mut current: Vec<u8> = Vec::new();
        let mut chunk = vec![0u8; 64 * 1024];
        loop {
            let n = file
                .read(&mut chunk)
                .await
                .map_err(|e| format!("读取远端文件失败: {e}"))?;
            if n == 0 {
                break;
            }
            if current.len() as u64 + n as u64 > EDIT_MAX_LIMIT_BYTES {
                return Err(editor_err(
                    E_TOO_LARGE,
                    format!("文件超过在线编辑上限 {}", fmt_mib(EDIT_MAX_LIMIT_BYTES)),
                ));
            }
            current.extend_from_slice(&chunk[..n]);
        }
        drop(file);
        let current_sha = sha256_of(&current);
        if current_sha != expected.to_ascii_lowercase() {
            return Ok(json!({
                "saved": false, "conflict": true, "currentSha256": current_sha,
                "message": "远端文件已被修改",
            }));
        }
    }

    let mut fallback_in_place = false;
    if let Err(temp_err) = temp_replace(sftp, remote_path, bytes, mode).await {
        match temp_err {
            TempReplaceError::Uncertain { stage, message, .. } => {
                // 通道死亡/超时：远端状态不确定，绝不清理猜测路径也不得回退原位覆写。
                return Err(format!("保存失败({stage}): {message}"));
            }
            TempReplaceError::WriteFailure {
                stage,
                message,
                created_tmp,
            } => {
                if let Some(tmp_path) = created_tmp {
                    let _ = sftp.remove_file(&tmp_path).await;
                }
                return Err(format!("保存失败({stage}): {message}"));
            }
            TempReplaceError::AtomicUnsupported {
                stage,
                message,
                created_tmp,
            } => {
                if let Some(tmp_path) = created_tmp {
                    let _ = sftp.remove_file(&tmp_path).await;
                }
                if !options.allow_in_place_fallback {
                    return Err(editor_err(
                        E_ATOMIC_UNSUPPORTED,
                        format!(
                            "服务端不支持原子替换({stage}: {message})，原文件未修改；可选择另存为新文件或确认原位覆盖"
                        ),
                    ));
                }
                overwrite_in_place(sftp, remote_path, bytes)
                    .await
                    .map_err(|e| format!("原位覆盖保存失败: {e}(原子替换不支持: {message})"))?;
                fallback_in_place = true;
            }
        }
    }
    let after = sftp.metadata(remote_path).await.ok();
    Ok(json!({
        "saved": true,
        "conflict": false,
        "fallbackInPlace": fallback_in_place,
        "sha256": sha256_of(bytes),
        "size": bytes.len(),
        "mtime": after.and_then(|m| m.mtime).unwrap_or(0) as u64 * 1000,
    }))
}
