// 终端粘贴的剪贴板读取(原生通道优先,浏览器降级)。
import { api } from '../core.js';

/// 读剪贴板文本 —— 终端粘贴的唯一入口(快捷键与「粘贴」命令共用)。
/// Tauri 下必须走原生通道 `clipboard:readText`:WKWebView 的
/// navigator.clipboard.readText() 在无用户手势/跨应用读取时会被隐私策略拦下,
/// 并在窗口上弹一个系统悬浮「Paste」确认按钮;原生 NSPasteboard 读取零弹窗。
/// 浏览器/测试环境没有原生命令,降级到 navigator.clipboard.readText()。
export async function readClipboardText() {
  if (window.nebula?.invoke) {
    try {
      const r = await api('clipboard:readText');
      if (r && r.supported) return r.text || '';
    } catch { /* 原生通道不可用:落到浏览器剪贴板 */ }
  }
  try { return (await navigator.clipboard.readText()) || ''; } catch { return ''; }
}

