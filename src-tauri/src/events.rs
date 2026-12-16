//! 事件发射原语：事件名把 `:` 换成 `__` 后经 Tauri Emitter 发出。
//!
//! 独立于 `ai.rs`，让 `lib` / `ssh` / `sftp` / `transfer` / `forward` /
//! `commands` / `rdp` / `vnc` / `updater` / `ai_tools` 只依赖本模块，
//! 不再对 AI 对话编排产生伪依赖。

use serde_json::Value;
use std::sync::Arc;

/// 类型擦除的事件出口：把 `AppHandle<R>` 包成闭包，任务结构体对任意 Tauri
/// runtime 通用；生产路径映射到 `emit_evt`。
pub type EventSink = Arc<dyn Fn(&str, Value) + Send + Sync>;

/// 发射事件：事件名中的 `:` 统一替换为 `__`（如 `transfer:event` →
/// `transfer__event`），发射失败忽略。
pub fn emit_evt<R: tauri::Runtime, E: tauri::Emitter<R>>(app: &E, evt: &str, payload: Value) {
    let name = evt.replace(':', "__");
    app.emit(&name, payload).ok();
}
