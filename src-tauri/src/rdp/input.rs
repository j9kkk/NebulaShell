//! RDP 输入映射（前端载荷 → IronRDP FastPath 事件）与错误分类。

use ironrdp_displaycontrol::pdu::MonitorLayoutEntry;
use ironrdp_input::{
    synchronize_event, Database as InputDatabase, MouseButton, MousePosition, Operation, Scancode,
    WheelRotations,
};
use ironrdp_pdu::input::fast_path::{FastPathInputEvent, KeyboardFlags};
use serde::{Deserialize, Serialize};

/// 桌面尺寸规整：偶数宽、`200..=8192`（Display Control 的强约束）。
pub fn sanitize_rdp_dimensions(width: u32, height: u32) -> (u16, u16) {
    let w = if width == 0 { 1280 } else { width };
    let h = if height == 0 { 800 } else { height };
    let (w, h) = MonitorLayoutEntry::adjust_display_size(w, h);
    (w as u16, h as u16)
}

/// 前端 `rdp:input` 载荷。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum RdpInputPayload {
    MouseMove {
        x: u16,
        y: u16,
    },
    MouseButton {
        button: u8,
        pressed: bool,
        x: Option<u16>,
        y: Option<u16>,
    },
    Wheel {
        vertical: bool,
        delta: i16,
    },
    Scancode {
        code: u16,
        pressed: bool,
    },
    Unicode {
        ch: char,
        pressed: bool,
    },
    Combo {
        combo: String,
    },
    SyncLocks {
        scroll_lock: bool,
        num_lock: bool,
        caps_lock: bool,
    },
    ReleaseAll,
}

fn keyboard_flags(extended: bool, release: bool) -> KeyboardFlags {
    let mut flags = KeyboardFlags::empty();
    if extended {
        flags |= KeyboardFlags::EXTENDED;
    }
    if release {
        flags |= KeyboardFlags::RELEASE;
    }
    flags
}

/// 组合键展开为「按下…释放（逆序）」的扫描码序列。
pub fn expand_key_combo(combo: &str) -> Result<Vec<FastPathInputEvent>, String> {
    let normalized = combo.trim().to_ascii_lowercase().replace('-', "_");
    // (extended, scancode) —— XT Set 1
    let keys: Vec<(bool, u8)> = match normalized.as_str() {
        "ctrl_alt_del" | "cad" => vec![(false, 0x1D), (false, 0x38), (true, 0x53)],
        "win_r" => vec![(true, 0x5B), (false, 0x13)],
        "alt_tab" => vec![(false, 0x38), (false, 0x0F)],
        "win_l" | "lock" => vec![(true, 0x5B), (false, 0x26)],
        "ctrl_shift_esc" | "taskmgr" => vec![(false, 0x1D), (false, 0x2A), (false, 0x01)],
        other => return Err(format!("不支持的 RDP 组合键: {other}")),
    };

    let mut events = Vec::with_capacity(keys.len() * 2);
    for &(extended, code) in &keys {
        events.push(FastPathInputEvent::KeyboardEvent(
            keyboard_flags(extended, false),
            code,
        ));
    }
    for &(extended, code) in keys.iter().rev() {
        events.push(FastPathInputEvent::KeyboardEvent(
            keyboard_flags(extended, true),
            code,
        ));
    }
    Ok(events)
}

/// 把前端输入载荷应用到 `InputDatabase`，产出 FastPath 事件。
pub fn apply_input_payload(
    db: &mut InputDatabase,
    payload: &RdpInputPayload,
) -> Result<Vec<FastPathInputEvent>, String> {
    match payload {
        RdpInputPayload::MouseMove { x, y } => {
            let ops = [Operation::MouseMove(MousePosition { x: *x, y: *y })];
            Ok(db.apply(ops).into_vec())
        }
        RdpInputPayload::MouseButton {
            button,
            pressed,
            x,
            y,
        } => {
            let btn = MouseButton::from_web_button(*button)
                .ok_or_else(|| format!("无效的鼠标按键编号: {button}"))?;
            let mut ops = Vec::with_capacity(2);
            if let (Some(px), Some(py)) = (x, y) {
                ops.push(Operation::MouseMove(MousePosition { x: *px, y: *py }));
            }
            ops.push(if *pressed {
                Operation::MouseButtonPressed(btn)
            } else {
                Operation::MouseButtonReleased(btn)
            });
            Ok(db.apply(ops).into_vec())
        }
        RdpInputPayload::Wheel { vertical, delta } => {
            let ops = [Operation::WheelRotations(WheelRotations {
                is_vertical: *vertical,
                rotation_units: *delta,
            })];
            Ok(db.apply(ops).into_vec())
        }
        RdpInputPayload::Scancode { code, pressed } => {
            let sc = Scancode::from_u16(*code);
            let op = if *pressed {
                Operation::KeyPressed(sc)
            } else {
                Operation::KeyReleased(sc)
            };
            Ok(db.apply([op]).into_vec())
        }
        RdpInputPayload::Unicode { ch, pressed } => {
            let op = if *pressed {
                Operation::UnicodeKeyPressed(*ch)
            } else {
                Operation::UnicodeKeyReleased(*ch)
            };
            Ok(db.apply([op]).into_vec())
        }
        RdpInputPayload::Combo { combo } => {
            // 先释放残留修饰键，再发整段组合，避免 Ctrl 卡住
            let mut events = db.release_all().into_vec();
            events.extend(expand_key_combo(combo)?);
            Ok(events)
        }
        RdpInputPayload::SyncLocks {
            scroll_lock,
            num_lock,
            caps_lock,
        } => Ok(vec![synchronize_event(
            *scroll_lock,
            *num_lock,
            *caps_lock,
            false,
        )]),
        RdpInputPayload::ReleaseAll => Ok(db.release_all().into_vec()),
    }
}

// ───────────────────────────── 错误分类 ─────────────────────────────

/// 把 ironrdp / 网络错误归类成前端可渲染的错误码与中文提示。
pub fn classify_rdp_error(message: &str) -> (String, String) {
    let lower = message.to_ascii_lowercase();
    if message.contains("[NB-FP") {
        return ("CERT_CHANGED".to_string(), message.to_string());
    }
    if lower.contains("0x8009030c")
        || lower.contains("logon")
        || lower.contains("credssp")
        || lower.contains(" nla")
        || lower.contains("认证")
    {
        return (
            "AUTH_FAILED".to_string(),
            format!("远程桌面身份认证失败（请检查用户名、域或密码）: {message}"),
        );
    }
    if lower.contains("tls") || lower.contains("certificate") {
        return (
            "TLS_FAILED".to_string(),
            format!("RDP TLS 握手失败: {message}"),
        );
    }
    if lower.contains("超时") || lower.contains("timed out") || lower.contains("timeout") {
        return (
            "CONNECT_TIMEOUT".to_string(),
            format!("连接远程桌面超时: {message}"),
        );
    }
    if lower.contains("redirect") || lower.contains("重定向") {
        return (
            "REDIRECT_UNSUPPORTED".to_string(),
            "服务端要求会话重定向，当前不支持自动跳转。".to_string(),
        );
    }
    (
        "CONNECT_FAILED".to_string(),
        format!("RDP 会话建立失败: {message}"),
    )
}
