//! VNC 前端输入载荷（与前端卡契约字段一一对应）与输入事件映射。

use serde::{Deserialize, Serialize};
use vnc::{ClientKeyEvent, ClientMouseEvent, VncClient, X11Event};

use super::protocol::map_vnc_error;
use super::SessionCtx;

/// 前端 `vnc:input` 载荷（与前端卡契约字段一一对应）。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum VncInputPayload {
    Pointer {
        x: u16,
        y: u16,
        #[serde(rename = "buttonMask", default)]
        button_mask: u8,
    },
    Key {
        keysym: u32,
        down: bool,
    },
    Clipboard {
        text: String,
    },
}

impl VncInputPayload {
    pub(super) fn is_pointer_or_key(&self) -> bool {
        matches!(
            self,
            VncInputPayload::Pointer { .. } | VncInputPayload::Key { .. }
        )
    }
}

/// 输入载荷 → vnc-rs X11 事件；只读/剪贴板关闭时静默丢弃。
pub(super) async fn apply_input(
    client: &VncClient,
    ctx: &SessionCtx,
    payload: VncInputPayload,
) -> Result<(), String> {
    if ctx.settings.view_only && payload.is_pointer_or_key() {
        return Ok(());
    }
    if !ctx.settings.clipboard && matches!(payload, VncInputPayload::Clipboard { .. }) {
        return Ok(());
    }
    let event = match payload {
        VncInputPayload::Pointer { x, y, button_mask } => {
            X11Event::PointerEvent(ClientMouseEvent {
                position_x: x,
                position_y: y,
                bottons: button_mask,
            })
        }
        VncInputPayload::Key { keysym, down } => X11Event::KeyEvent(ClientKeyEvent {
            keycode: keysym,
            down,
        }),
        VncInputPayload::Clipboard { text } => X11Event::CopyText(text),
    };
    client.input(event).await.map_err(map_vnc_error)?;
    Ok(())
}
