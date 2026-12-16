// 本机临时打开 / 文件管理器揭示 / 临时文件清洗与回收。
use super::transfer::download;
use serde_json::{json, Value};
use std::path::PathBuf;

/// 双击「打开」:把远端文件下载到本机临时目录后交给系统默认程序。
///
/// 每次打开都落在 `<临时缓存根>/NebulaShell-open/<时间戳>/` 子目录(缓存根可在
/// 设置中配置,空 = 系统临时目录)—— 同名文件反复打开互不覆盖,旧副本被本地
/// 程序占用(如 Excel 锁定)也不影响新副本;超过 24h 的旧目录在下次打开时顺手
/// 清理。test_mode 下不真正拉起系统程序(e2e 会在测试机上弹窗),只验证
/// "下载落盘"这一段。
pub async fn open_remote<
    R: tauri::Runtime,
    E: tauri::Emitter<R> + Clone + Send + Sync + 'static,
>(
    sftp: std::sync::Arc<russh_sftp::client::SftpSession>,
    app: E,
    session_id: String,
    remote_path: &str,
    temp_root: &str,
    test_mode: bool,
) -> Result<Value, String> {
    let meta = sftp
        .metadata(remote_path)
        .await
        .map_err(|e| e.to_string())?;
    if meta.is_dir() {
        return Err("目录不支持直接打开,请在列表中双击进入".into());
    }
    let raw_name = PathBuf::from(remote_path)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "file.bin".into());
    let name = sanitize_local_name(&raw_name);
    let root = if temp_root.trim().is_empty() {
        std::env::temp_dir()
    } else {
        PathBuf::from(temp_root.trim())
    }
    .join("NebulaShell-open");
    let dir = root.join(format!("open-{}", chrono::Local::now().timestamp_millis()));
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|e| e.to_string())?;
    cleanup_open_dir(&root).await;
    let local = dir.join(&name);
    let local_str = local.to_string_lossy().to_string();
    // 复用 download 的搬运与进度上报,op 用 "open":前端状态栏显示「打开 x 42%」
    download(
        sftp.clone(),
        app,
        session_id,
        remote_path,
        &local_str,
        "open",
        None,
        None,
    )
    .await?;
    if test_mode {
        return Ok(json!({ "localPath": local_str, "opened": false }));
    }
    open_with_default_app(&local);
    Ok(json!({ "localPath": local_str, "opened": true }))
}

/// 用系统默认程序打开本机文件或目录(目录 = 在文件管理器中打开)。
///
/// Windows 不能走 `cmd /C start "" <path>`:文件名来自远端,`&`、`^` 等是 cmd
/// 元字符,而 Rust 只给含空格的参数加引号 —— `a&calc.txt` 会被 cmd 拆成两条
/// 命令执行。explorer.exe 不经过 shell;路径整体加引号,逗号也不会被它拆开
/// (Windows 路径里不可能出现 `"`)。
pub fn open_with_default_app(path: &std::path::Path) {
    #[cfg(target_os = "macos")]
    {
        // NSWorkspace 原生调用,不派生 `open` CLI(GUI 进程拉 CLI 会闪终端窗口)
        crate::win32::open_path_native(path);
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let mut arg = std::ffi::OsString::from("\"");
        arg.push(path.as_os_str());
        arg.push("\"");
        let _ = std::process::Command::new("explorer.exe")
            .raw_arg(arg)
            .spawn();
    }
    #[cfg(target_os = "linux")]
    {
        let _ = std::process::Command::new("xdg-open").arg(path).spawn();
    }
}

/// 在系统文件管理器中显示并选中本机文件(目录同样是在其父目录中选中)。
pub fn reveal_in_file_manager(path: &std::path::Path) {
    #[cfg(target_os = "macos")]
    {
        // NSWorkspace activateFileViewerSelectingURLs 等价 `open -R`,零子进程
        crate::win32::reveal_path_native(path);
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        // `/select,"路径"` 必须原样到达 explorer:交给 Rust 转义会变成
        // `"/select,路径"`,带空格的路径时 explorer 退化为打开"文档"
        let mut arg = std::ffi::OsString::from("/select,\"");
        arg.push(path.as_os_str());
        arg.push("\"");
        let _ = std::process::Command::new("explorer.exe")
            .raw_arg(arg)
            .spawn();
    }
    #[cfg(target_os = "linux")]
    {
        // FileManager1.ShowItems 能选中文件(Nautilus/Dolphin/Nemo/Thunar 实现了它);
        // 没有实现者时 --print-reply 让 dbus-send 返回失败,退回打开所在目录。
        // 在线程里等应答,不阻塞 IPC。
        let path = path.to_path_buf();
        std::thread::spawn(move || {
            use std::process::Stdio;
            let shown = std::process::Command::new("dbus-send")
                .args([
                    "--session",
                    "--print-reply",
                    "--reply-timeout=5000",
                    "--dest=org.freedesktop.FileManager1",
                    "/org/freedesktop/FileManager1",
                    "org.freedesktop.FileManager1.ShowItems",
                ])
                .arg(format!(
                    "array:string:{}",
                    file_uri(&path.to_string_lossy())
                ))
                .arg("string:")
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
            if !shown {
                let dir = path.parent().unwrap_or(&path).to_path_buf();
                let _ = std::process::Command::new("xdg-open").arg(dir).spawn();
            }
        });
    }
}

/// 本机绝对路径 → file:// URI。除非保留字符一律百分号编码:dbus-send 的
/// `array:string:` 以逗号分隔元素,文件名里的逗号必须编码掉。
#[cfg(any(target_os = "linux", test))]
pub(super) fn file_uri(path: &str) -> String {
    let mut out = String::from("file://");
    for b in path.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' | b'/' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// 远端文件名落本机盘前的净化:路径分隔与 Windows 非法字符换 '_',拖尾的
/// 点/空格去掉(Windows 会静默丢弃),NTFS 保留名(CON/NUL/COM1…,带扩展名
/// 同样保留)加前缀,过长截断但保留扩展名 —— 系统靠扩展名挑打开程序。
fn sanitize_local_name(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| match c {
            '/' | '\\' | '<' | '>' | ':' | '"' | '|' | '?' | '*' => '_',
            c if (c as u32) < 0x20 || (c as u32) == 0x7f => '_',
            c => c,
        })
        .collect();
    let cleaned = cleaned.trim().trim_end_matches('.').to_string();
    let mut name = if cleaned.is_empty() {
        "file.bin".to_string()
    } else {
        cleaned
    };
    let stem = name
        .to_uppercase()
        .split('.')
        .next()
        .unwrap_or("")
        .to_string();
    const RESERVED: [&str; 22] = [
        "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
        "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    ];
    if RESERVED.contains(&stem.as_str()) {
        name = format!("_{}", name);
    }
    if name.chars().count() > 100 {
        let ext: String = match name.rfind('.') {
            Some(i) => name[i..].chars().take(20).collect(),
            None => String::new(),
        };
        let head: String = name.chars().take(100 - ext.chars().count()).collect();
        name = format!("{}{}", head, ext);
    }
    name
}

/// 清理 open 目录下超过 24h 的旧副本(尽力而为,失败忽略;
/// 正在被本地程序使用的副本一般不会留到明天)。
async fn cleanup_open_dir(root: &std::path::Path) {
    let Ok(mut rd) = tokio::fs::read_dir(root).await else {
        return;
    };
    while let Ok(Some(e)) = rd.next_entry().await {
        let age = e
            .metadata()
            .await
            .ok()
            .and_then(|m| m.modified().ok())
            .and_then(|m| m.elapsed().ok());
        if age.map_or(false, |d| d > std::time::Duration::from_secs(24 * 3600)) {
            let _ = tokio::fs::remove_dir_all(e.path()).await;
        }
    }
}
