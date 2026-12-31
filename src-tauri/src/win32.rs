//! 跨平台"打开外部目标"辅助:统一"用户永远不应感知子窗口被拉起"与"不经 shell"。
//!
//! 历史上 CREATE_NO_WINDOW 常量与 CommandExt 导入在 config.rs / commands.rs 各写一份;
//! 打开外链曾走 `cmd /C start "" url`,URL 中的 `&` 会被 cmd 当作命令分隔符
//! (同 sftp.rs 对路径元字符的分析),因此 URL 也改走不经 shell 的调用方。
//!
//! macOS 上打开外链/文件一律调 AppKit NSWorkspace,不派生 `open` CLI —— GUI 进程
//! 拉起命令行工具会在部分 macOS 版本上闪出终端窗口(凭据密钥派生的 hostname
//! 子进程同病,已在 config.rs 改原生 gethostname)。

/// Windows 下隐藏子进程控制台窗口。
/// 非 Windows 平台是恒等函数,调用方无需再写 #[cfg] 分支。
#[allow(unused_variables)]
pub fn no_window(cmd: &mut std::process::Command) -> &mut std::process::Command {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

/// 用系统默认浏览器打开 URL,不经 shell:
/// macOS 走 NSWorkspace(LaunchServices XPC,零子进程);
/// Linux `xdg-open` 直接收 URL;Windows 用 `cmd /C start` 的替代——
/// rundll32 只接受规范 URL 且 `url.dll,FileProtocolHandler` 后的参数不被 shell 二次解析,
/// 配合整体引号确保 `&` 等字符原样到达。
#[allow(unused_variables)]
pub fn open_url(url: &str) {
    #[cfg(target_os = "macos")]
    {
        use objc2_foundation::{NSString, NSURL};
        let ns_url = NSString::from_str(url);
        if let Some(u) = NSURL::URLWithString(&ns_url) {
            objc2_app_kit::NSWorkspace::sharedWorkspace().openURL(&u);
        }
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut arg = std::ffi::OsString::from("\"");
        arg.push(url);
        arg.push("\"");
        let _ = std::process::Command::new("rundll32")
            .arg("url.dll,FileProtocolHandler")
            .raw_arg(arg)
            .creation_flags(CREATE_NO_WINDOW)
            .spawn();
    }
    #[cfg(target_os = "linux")]
    {
        let _ = std::process::Command::new("xdg-open").arg(url).spawn();
    }
}

/// 读本机剪贴板文本(终端粘贴用)。
///
/// macOS 必须走 AppKit NSPasteboard:WKWebView 里的 `navigator.clipboard.readText()`
/// 在无用户手势 / 跨应用读取时会被隐私策略拦下,并在窗口上弹一个系统悬浮「Paste」
/// 确认按钮 —— 用户要的是按一下 ⌘V 直接粘进去。原生读取零子进程、零弹窗。
///
/// 其余平台返回 None:Windows/Linux 保留前端 `navigator.clipboard.readText()` 兜底,
/// 调用方据返回值区分「没有原生通道」与「剪贴板里没有文本」。
pub fn read_clipboard_text() -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        use objc2_app_kit::{NSPasteboard, NSPasteboardTypeString};
        let pasteboard = NSPasteboard::generalPasteboard();
        // SAFETY: NSPasteboardTypeString 是 AppKit 导出的不可变静态常量。
        let kind = unsafe { NSPasteboardTypeString };
        pasteboard.stringForType(kind).map(|text| text.to_string())
    }
    #[cfg(not(target_os = "macos"))]
    {
        None
    }
}

/// 用系统默认程序打开本机文件/目录(macOS 专用;其他平台在 sftp.rs 各自分支)。
/// NSWorkspace 与 `open <path>` 同走 LaunchServices,但零子进程、不闪终端窗口。
#[cfg(target_os = "macos")]
pub fn open_path_native(path: &std::path::Path) {
    use objc2_foundation::{NSString, NSURL};
    let ns_path = NSString::from_str(&path.to_string_lossy());
    let url = NSURL::fileURLWithPath(&ns_path);
    objc2_app_kit::NSWorkspace::sharedWorkspace().openURL(&url);
}

/// 在 Finder 中显示并选中文件(macOS 专用;等价 `open -R` 但零子进程)。
#[cfg(target_os = "macos")]
pub fn reveal_path_native(path: &std::path::Path) {
    use objc2_foundation::{NSArray, NSString, NSURL};
    let ns_path = NSString::from_str(&path.to_string_lossy());
    let url = NSURL::fileURLWithPath(&ns_path);
    let urls = NSArray::from_retained_slice(&[url]);
    objc2_app_kit::NSWorkspace::sharedWorkspace().activateFileViewerSelectingURLs(&urls);
}

/// 原生窗口外观规格(跨平台纯数据,便于在 Linux/macOS CI 下单测校验)。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NativeAppearance {
    pub theme: tauri::Theme,
    pub bg_color: tauri::window::Color,
    pub is_dark: bool,
    /// Win32 COLORREF (0x00BBGGRR) for DWMWA_BORDER_COLOR (Windows 11 22000+).
    pub win32_border_colorref: u32,
}

/// 将前端主题名("light" / "dark" / "nebula")映射为原生外观与颜色参数。
/// 颜色与 `src/styles/tokens.css` 的 `--canvas`、`--border` 保持一一对应：
/// - light: `--canvas: #cfd9e7`, `--border: #b8c3d2` (COLORREF `0x00D2_C3B8`)
/// - dark/nebula: `--canvas: #04060b`, `--border: #333e4f` (COLORREF `0x004F_3E33`)
pub fn appearance_spec(theme: &str) -> NativeAppearance {
    if theme == "light" {
        NativeAppearance {
            theme: tauri::Theme::Light,
            bg_color: tauri::window::Color(0xCF, 0xD9, 0xE7, 0xFF),
            is_dark: false,
            win32_border_colorref: 0x00D2_C3B8,
        }
    } else {
        NativeAppearance {
            theme: tauri::Theme::Dark,
            bg_color: tauri::window::Color(0x04, 0x06, 0x0B, 0xFF),
            is_dark: true,
            win32_border_colorref: 0x004F_3E33,
        }
    }
}

/// 同步原生窗口外观(主题 / 背景色 / macOS 红绿灯 / Windows DWM 暗色与边框色)。
/// 仅在 macOS 与 Windows 调用 `set_theme`/`set_background_color`:Linux 下 `tao::set_theme`
/// 会全局改写 `gtk-application-prefer-dark-theme`,故保持 Linux 为无操作。
pub fn sync_window_appearance(window: &tauri::WebviewWindow, theme: &str) -> Result<(), String> {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        let spec = appearance_spec(theme);
        window
            .set_theme(Some(spec.theme))
            .map_err(|e| e.to_string())?;
        let _ = window.set_background_color(Some(spec.bg_color));
        #[cfg(target_os = "macos")]
        {
            crate::traffic_lights::place(window);
        }
        #[cfg(target_os = "windows")]
        {
            apply_windows_dwm_appearance(window, &spec);
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (window, theme);
    }
    Ok(())
}

#[cfg(target_os = "windows")]
fn apply_windows_dwm_appearance(window: &tauri::WebviewWindow, spec: &NativeAppearance) {
    use std::ffi::c_void;
    use std::mem::size_of;
    use windows::Win32::Graphics::Dwm::{
        DwmExtendFrameIntoClientArea, DwmSetWindowAttribute, DWMWA_BORDER_COLOR,
        DWMWA_USE_IMMERSIVE_DARK_MODE, DWMWINDOWATTRIBUTE,
    };
    use windows::Win32::UI::Controls::MARGINS;
    use windows::Win32::UI::WindowsAndMessaging::{
        SetWindowPos, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOOWNERZORDER, SWP_NOSIZE,
        SWP_NOZORDER,
    };

    let Ok(hwnd) = window.hwnd() else {
        return;
    };
    // Win32 BOOL 为 32 位有符号整数(0 = FALSE, 1 = TRUE)。
    let dark_mode: i32 = i32::from(spec.is_dark);
    let border_color: u32 = spec.win32_border_colorref;
    // SAFETY: `hwnd` 为当前存活 Tauri 窗口句柄;`dark_mode` 与 `border_color` 为栈上 4 字节标量,
    // 指针与长度严格匹配 DWM 属性契约。
    let border_color_supported = unsafe {
        if DwmSetWindowAttribute(
            hwnd,
            DWMWA_USE_IMMERSIVE_DARK_MODE,
            (&dark_mode as *const i32).cast::<c_void>(),
            size_of::<i32>() as u32,
        )
        .is_err()
        {
            // Windows 10 1809–1909 使用未公开属性号 19
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWINDOWATTRIBUTE(19),
                (&dark_mode as *const i32).cast::<c_void>(),
                size_of::<i32>() as u32,
            );
        }
        // Windows 11 22000+ 支持 DWMWA_BORDER_COLOR (34);Windows 10 返回 E_INVALIDARG。
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_BORDER_COLOR,
            (&border_color as *const u32).cast::<c_void>(),
            size_of::<u32>() as u32,
        )
        .is_ok()
    };

    if !border_color_supported {
        // Windows 10 (< 22000) 不支持 DWMWA_BORDER_COLOR，且 tao 在 MARKER_UNDECORATED_SHADOW 下
        // 会对左/右/下三边留 8px 非客户区缩进（顶边 0px），导致 Win10 DWM 硬画 1px #6f6f6f 三边暗灰框。
        // 关闭 undecorated shadow 让 WM_NCCALCSIZE 四边归零（同时启用 tao 内置四边/四角缩放命中），
        // 再经 DwmExtendFrameIntoClientArea 保留柔和原生投影，四边统一 1px 主题描边由前端 CSS 承担。
        let _ = window.set_shadow(false);
        let win_for_dwm = window.clone();
        let _ = window.run_on_main_thread(move || {
            if let Ok(h) = win_for_dwm.hwnd() {
                let margins = MARGINS {
                    cxLeftWidth: 0,
                    cxRightWidth: 0,
                    cyTopHeight: 0,
                    cyBottomHeight: 1,
                };
                // SAFETY: `h` 为存活窗口句柄，`margins` 为有效栈上结构体指针。
                unsafe {
                    let _ = DwmExtendFrameIntoClientArea(h, &margins);
                    let _ = SetWindowPos(
                        h,
                        None,
                        0,
                        0,
                        0,
                        0,
                        SWP_FRAMECHANGED
                            | SWP_NOMOVE
                            | SWP_NOSIZE
                            | SWP_NOZORDER
                            | SWP_NOACTIVATE
                            | SWP_NOOWNERZORDER,
                    );
                }
            }
        });
        return;
    }

    // Windows 11：强制 DWM 立即重绘非客户区边框(不改变位置、尺寸、Z 序或焦点)。
    unsafe {
        let _ = SetWindowPos(
            hwnd,
            None,
            0,
            0,
            0,
            0,
            SWP_FRAMECHANGED
                | SWP_NOMOVE
                | SWP_NOSIZE
                | SWP_NOZORDER
                | SWP_NOACTIVATE
                | SWP_NOOWNERZORDER,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::appearance_spec;

    #[test]
    fn appearance_spec_light_matches_canvas_and_colorref() {
        let spec = appearance_spec("light");
        assert_eq!(spec.theme, tauri::Theme::Light);
        assert_eq!(spec.bg_color, tauri::window::Color(0xCF, 0xD9, 0xE7, 0xFF));
        assert!(!spec.is_dark);
        // --border: #b8c3d2 -> 0x00BBGGRR = 0x00D2_C3B8
        assert_eq!(spec.win32_border_colorref, 0x00D2_C3B8);
    }

    #[test]
    fn appearance_spec_dark_and_nebula_match_canvas_and_colorref() {
        for name in ["dark", "nebula", ""] {
            let spec = appearance_spec(name);
            assert_eq!(spec.theme, tauri::Theme::Dark);
            assert_eq!(spec.bg_color, tauri::window::Color(0x04, 0x06, 0x0B, 0xFF));
            assert!(spec.is_dark);
            // --border: #333e4f -> 0x00BBGGRR = 0x004F_3E33
            assert_eq!(spec.win32_border_colorref, 0x004F_3E33);
        }
    }
}
