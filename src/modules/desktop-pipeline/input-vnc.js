// 共享桌面管线：X11 KeySym、RFB 指针/滚轮、macOS 快捷键菜单、VNC 剪贴板、窗格初态与通用指针绑定。
import { createFrameState } from './frame-queue.js';
import { getPipelineDeps } from './net-stat.js';

/* ---------------- X11 KeySym ---------------- */

// keysymdef.h 里的固定键值:修饰键 / 控制键 / 功能键 / 方向键 / 小键盘。
// 可打印 ASCII 不走表:直接取 event.key 的字符码(RFB 的 KeyEvent 就是 Unicode/Latin-1 keysym)。
export const KEYSYMS = {
  ShiftLeft: 0xffe1, ShiftRight: 0xffe2,
  ControlLeft: 0xffe3, ControlRight: 0xffe4,
  // macOS 的 ⌘(Command)在浏览器里是 MetaLeft/MetaRight;ARD 服务端按 Meta_L/Meta_R 接收
  MetaLeft: 0xffe7, MetaRight: 0xffe8,
  AltLeft: 0xffe9, AltRight: 0xffea,
  CapsLock: 0xffe5, NumLock: 0xff7f, ScrollLock: 0xff14,
  Escape: 0xff1b, Tab: 0xff09, Backspace: 0xff08, Enter: 0xff0d,
  Insert: 0xff63, Delete: 0xffff, Home: 0xff50, End: 0xff57,
  PageUp: 0xff55, PageDown: 0xff56,
  ArrowLeft: 0xff51, ArrowUp: 0xff52, ArrowRight: 0xff53, ArrowDown: 0xff54,
  F1: 0xffbe, F2: 0xffbf, F3: 0xffc0, F4: 0xffc1, F5: 0xffc2, F6: 0xffc3,
  F7: 0xffc4, F8: 0xffc5, F9: 0xffc6, F10: 0xffc7, F11: 0xffc8, F12: 0xffc9,
  PrintScreen: 0xff61, Pause: 0xff13, ContextMenu: 0xff67,
  NumpadMultiply: 0xffaa, NumpadAdd: 0xffab, NumpadSeparator: 0xffac,
  NumpadSubtract: 0xffad, NumpadDecimal: 0xffae, NumpadDivide: 0xffaf,
  Numpad0: 0xffb0, Numpad1: 0xffb1, Numpad2: 0xffb2, Numpad3: 0xffb3,
  Numpad4: 0xffb4, Numpad5: 0xffb5, Numpad6: 0xffb6, Numpad7: 0xffb7,
  Numpad8: 0xffb8, Numpad9: 0xffb9, NumpadEnter: 0xff0d,
};

// 物理键位 → ASCII(美式布局):event.key 不是可打印 ASCII(输入法合成、非拉丁布局)时的兜底,
// 保证 a-z / 0-9 / 标点照样能把字符送到远端。
const ASCII_BY_CODE = {
  Minus: 0x2d, Equal: 0x3d, BracketLeft: 0x5b, BracketRight: 0x5d,
  Backslash: 0x5c, Semicolon: 0x3b, Quote: 0x27, Backquote: 0x60,
  Comma: 0x2c, Period: 0x2e, Slash: 0x2f, Space: 0x20,
};

/// 按 KeyboardEvent.code 查固定 KeySym 表;可打印键不在表里(返回 null,交给 keysymForEvent)。
export function keysymForCode(code) {
  const value = KEYSYMS[code];
  return typeof value === 'number' ? value : null;
}

/// KeyboardEvent → X11 KeySym:
/// 1) 固定键表(修饰键/功能键/方向键/小键盘等)
/// 2) event.key 是可打印 Latin-1 字符(0x20–0x7E ASCII 及 0xA0–0xFF)→ 直接取字符码
/// 3) 物理键位兜底(KeyA-Z / Digit0-9 / 标点)
/// 未知按键返回 null(不向后端发无意义的 keysym)。
export function keysymForEvent(event) {
  const code = event?.code || '';
  const fixed = keysymForCode(code);
  if (fixed !== null) return fixed;
  const key = typeof event?.key === 'string' ? event.key : '';
  if (key.length === 1) {
    const cp = key.codePointAt(0);
    if ((cp >= 0x20 && cp <= 0x7e) || (cp >= 0xa0 && cp <= 0xff)) return cp;
  }
  if (/^Key[A-Z]$/.test(code)) return 0x61 + (code.charCodeAt(3) - 65);
  if (/^Digit[0-9]$/.test(code)) return 0x30 + (code.charCodeAt(5) - 48);
  if (Object.prototype.hasOwnProperty.call(ASCII_BY_CODE, code)) return ASCII_BY_CODE[code];
  return null;
}

/* ---------------- RFB 指针 ---------------- */

/// DOM 的 button(0 左 / 1 中 / 2 右)→ RFB 指针位掩码位(1 / 2 / 4)。
export function vncButtonBit(button) {
  if (button === 0) return 1;
  if (button === 1) return 2;
  if (button === 2) return 4;
  return 0;
}

// RFB 滚轮:按下再抬起 Button4(8) / Button5(16)
export const VNC_WHEEL_UP = 8;
export const VNC_WHEEL_DOWN = 16;

/// 滚轮方向:deltaY < 0 向上(Button4),> 0 向下(Button5);0 不发事件。
export function vncWheelBit(deltaY) {
  if (!deltaY) return 0;
  return deltaY < 0 ? VNC_WHEEL_UP : VNC_WHEEL_DOWN;
}

/* ---------------- macOS 快捷键菜单 ---------------- */

// 每个快捷键是一串 keysym:按下按顺序,抬起逆序 —— 修饰键必须先于主键到位。
export const MAC_VNC_SHORTCUTS = [
  { id: 'spotlight', label: '聚焦搜索 (Spotlight)', hint: '⌘ + Space', keysyms: [KEYSYMS.MetaLeft, 0x20] },
  { id: 'copy', label: '复制', hint: '⌘ + C', keysyms: [KEYSYMS.MetaLeft, 0x63] },
  { id: 'paste', label: '粘贴', hint: '⌘ + V', keysyms: [KEYSYMS.MetaLeft, 0x76] },
  { id: 'lock', label: '锁定屏幕', hint: '⌃ + ⌘ + Q', keysyms: [KEYSYMS.ControlLeft, KEYSYMS.MetaLeft, 0x71] },
];

/// 一个快捷键展开成按顺序的 key 事件(先全按下,再逆序抬起)。
export function shortcutKeyEvents(shortcut) {
  const list = Array.isArray(shortcut?.keysyms) ? shortcut.keysyms : [];
  const down = list.map((keysym) => ({ kind: 'key', keysym, down: true }));
  const up = [...list].reverse().map((keysym) => ({ kind: 'key', keysym, down: false }));
  return [...down, ...up];
}

export function findVncShortcut(id) {
  return MAC_VNC_SHORTCUTS.find((item) => item.id === id) || null;
}

/* ---------------- VNC 剪贴板 ---------------- */

export function hasNonLatin1(text) {
  for (const ch of String(text ?? '')) {
    if (ch.codePointAt(0) > 0xff) return true;
  }
  return false;
}

export function vncClipboardEnabled(pane) {
  return pane?.host?.vncClipboard !== false;
}

/// 本地 → 远端:写入 RFB 剪贴板。超长非 Latin-1 时温和提示并拒绝发送(不静默丢字)。
export function sendVncClipboard(pane, text) {
  const deps = getPipelineDeps();
  const value = String(text ?? '');
  if (!value || !pane) return false;
  if (!pane.sessionId || pane.readOnly || !vncClipboardEnabled(pane)) return false;
  if (hasNonLatin1(value)) {
    deps.toast('剪贴板仅支持 ASCII / Latin-1 文字，含中文等非 Latin-1 字符的内容未发送到远端', 'warn');
    return false;
  }
  deps.api('vnc:input', { sessionId: pane.sessionId, input: { kind: 'clipboard', text: value } }).catch(() => {});
  return true;
}

/// 远端 → 本地:收到 vnc:clipboard 时在 vncClipboard 开启下写入本地剪贴板。
export function applyVncClipboardText(pane, text) {
  const deps = getPipelineDeps();
  if (!vncClipboardEnabled(pane)) return false;
  const value = String(text ?? '');
  if (!value) return false;
  deps.copyText(value).catch(() => {});
  return true;
}

/// 读本地剪贴板 —— 与终端粘贴同一套通道:先走原生 clipboard:readText(WKWebView 无弹窗),
/// 再退回 navigator.clipboard。
async function readLocalClipboard() {
  const current = getPipelineDeps();
  if (current.window?.nebula?.invoke) {
    try {
      const r = await current.api('clipboard:readText');
      if (r && r.supported) return r.text || '';
    } catch { /* 原生通道不可用:落到浏览器剪贴板 */ }
  }
  try { return (await getPipelineDeps().navigator.clipboard.readText()) || ''; } catch { return ''; }
}

/// ⌘V / Ctrl+V 触发:把本地剪贴板经 RFB 送到远端(随后照常下发按键让远端执行粘贴)。
export async function syncVncClipboardFromLocal(pane) {
  if (!pane?.sessionId || pane.readOnly || !vncClipboardEnabled(pane)) return false;
  const text = await readLocalClipboard();
  return sendVncClipboard(pane, text);
}

/* ---------------- 窗格状态与指针绑定 ---------------- */

export function createVncPaneState(host) {
  return {
    kind: 'vnc',
    host: host ? { ...host } : null,
    sessionId: null,
    pendingSessionId: null,
    phase: 'idle', // idle | connecting | connected | down
    reason: '',
    readOnly: host?.vncViewOnly === true,
    desktop: { width: 0, height: 0 },
    // 主机级显示选项:自适应缩放 / Retina(DPR)开关,画布管线(rdp.js)按此渲染
    view: {
      scaleFit: host?.vncScaleFit !== false,
      retina: host?.vncRetina !== false,
    },
    el: null,
    surface: null,
    canvas: null,
    ctx: null,
    fb: null,
    fbCtx: null,
    lastPos: { x: 0, y: 0 },
    buttonMask: 0,
    pressedKeys: new Set(),
    pendingPaste: null,
    connectToken: 0,
    connecting: false,
    ...createFrameState(),
    disposed: false,
    frames: 0,
    badFrames: 0,
    bytesIn: 0,
    desktopName: '',
    tunneled: false,
    authMode: '',
  };
}

/// 桌面画布通用鼠标绑定:按下/抬起/移动(rAF 合帧)/滚轮/右键禁默认。
export function bindDesktopPointer(pane, { onDown, onUp, onMove, flushMove, onWheel, fallbackImmediate = false }) {
  const surface = pane.surface;
  if (!surface) return;
  let frame = 0;
  const flush = () => { frame = 0; flushMove?.(); };
  surface.addEventListener('mousedown', (event) => {
    event.preventDefault();
    surface.focus?.();
    onDown?.(event);
  });
  surface.addEventListener('mouseup', (event) => onUp?.(event));
  surface.addEventListener('mousemove', (event) => {
    if (onMove?.(event) === false) return;
    if (frame) return;
    if (typeof requestAnimationFrame !== 'function') {
      if (fallbackImmediate) flush();
      return;
    }
    frame = requestAnimationFrame(flush);
  });
  surface.addEventListener('contextmenu', (event) => event.preventDefault());
  surface.addEventListener('wheel', (event) => {
    event.preventDefault();
    onWheel?.(event);
  }, { passive: false });
}
