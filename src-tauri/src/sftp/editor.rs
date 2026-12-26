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

/// 错误串统一是 `<CODE>: <中文提示>` 的单行信封:前端按前缀分流(二进制/
/// 超大要改问「用系统程序打开」),用户看到的是冒号后的中文。
pub fn editor_err(code: &str, msg: impl AsRef<str>) -> String {
    format!("{code}: {}", msg.as_ref())
}

/// 从错误串里取机读码(E_*),供前端/测试判定;非编辑器错误返回 None。
pub fn editor_error_code(msg: &str) -> Option<&str> {
    let head = msg.split(':').next().unwrap_or("").trim();
    matches!(head, E_NOT_FILE | E_TOO_LARGE | E_BINARY).then_some(head)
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
    let mode = meta.permissions.unwrap_or(0o644) & 0o7777;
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

/// 写入临时文件后原子替换。返回 Err 时临时文件已由调用方清理,调用方应回退
/// 原位截断(保留 inode 的权限)。
async fn temp_replace(
    sftp: &russh_sftp::client::SftpSession,
    tmp_path: &str,
    final_path: &str,
    bytes: &[u8],
    mode: u32,
) -> Result<(), String> {
    use russh_sftp::protocol::OpenFlags;
    let mut tmp = sftp
        .open_with_flags(
            tmp_path,
            OpenFlags::CREATE | OpenFlags::WRITE | OpenFlags::EXCLUDE,
        )
        .await
        .map_err(|e| e.to_string())?;
    if let Err(e) = tmp.write_all(bytes).await {
        return Err(e.to_string());
    }
    if let Err(e) = tmp.shutdown().await {
        return Err(e.to_string());
    }
    // 权限必须在 rename 之前同步:rename 落地的新文件带的是服务端 umask(通常
    // 644),改不动权限就整条临时路径作废 —— 否则 0600 的配置会被静默放宽。
    let mut attrs = russh_sftp::protocol::FileAttributes::default();
    attrs.permissions = Some(mode);
    sftp.set_metadata(tmp_path, attrs)
        .await
        .map_err(|e| e.to_string())?;
    // 目标存在时普通 RENAME 在 OpenSSH 上必失败,原子替换只能走 posix-rename
    sftp.posix_rename(tmp_path, final_path)
        .await
        .map_err(|e| e.to_string())
}

/// 原位截断覆写(临时文件路径不可用时的回退):保留 inode,权限随之不变。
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
pub async fn write_text(
    sftp: &russh_sftp::client::SftpSession,
    remote_path: &str,
    content: &str,
    expected_sha256: Option<&str>,
    eol: Option<&str>,
    force: bool,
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
    let mode = meta.permissions.unwrap_or(0o644) & 0o7777;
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
    // 前端内容恒为 \n;先规范化再还原,粘贴进别的换行风格也不会叠成 \r\r\n
    let payload = restore_newlines(&normalize_newlines(content), eol.unwrap_or("lf"));
    let bytes = payload.as_bytes();
    let dir = remote_dir_of(remote_path);
    let tmp_path = format!(
        "{}/.nebula-edit-{}.tmp",
        dir.trim_end_matches('/'),
        &uuid::Uuid::new_v4().to_string()[..8]
    );
    if let Err(temp_err) = temp_replace(sftp, &tmp_path, remote_path, bytes, mode).await {
        // 若临时替换因通道死亡/超时失败，远端结果不确定，不得再重放原位覆写。
        if super::is_channel_dead_error(&temp_err) {
            return Err(format!("保存失败: {temp_err}"));
        }
        let _ = sftp.remove_file(&tmp_path).await;
        overwrite_in_place(sftp, remote_path, bytes)
            .await
            .map_err(|e| format!("保存失败: {e}(临时文件写入失败: {temp_err})"))?;
    }
    let after = sftp.metadata(remote_path).await.ok();
    Ok(json!({
        "saved": true,
        "conflict": false,
        "sha256": sha256_of(bytes),
        "size": bytes.len(),
        "mtime": after.and_then(|m| m.mtime).unwrap_or(0) as u64 * 1000,
    }))
}
