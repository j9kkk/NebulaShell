// VNC(macOS 屏幕共享)桌面窗格:与 RDP 同级,复用 NBFR 帧解码与画布管线。
//
// 与 RDP 的差异:
// - 后端 IPC 走 vnc:connect / vnc:input / vnc:disconnect,事件 vnc:state / vnc:clipboard
// - 输入是 X11 KeySym(不是 XT 扫描码)与 RFB 指针位掩码(1/2/4 左中右,8/16 滚轮上下)
// - 剪贴板按方案 A 只走 RFC 6143 原生 Latin-1 文本:发送前含非 Latin-1 字符给温和提示
// - 画布缩放支持主机级 vncScaleFit(自适应 / 1:1)与 vncRetina(DPR 上限)
// - 只读(vncViewOnly 或状态栏切换)在输入出口拦截,不向后端发任何键鼠事件

import { $, api, copyText, showCtxMenu, state, toast } from './core.js';
import { icon } from '../shared/icons.js';
import {
  canInflateFrames,
  compositePackets,
  fitRect,
  makeFrameChannel,
  sizeVisibleCanvas,
} from './rdp.js';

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

/* ---------------- 剪贴板(方案 A:原生 RFB Latin-1) ---------------- */

/// RFC 6143 §7.6.4 规定剪贴板文本是 Latin-1:含 > U+00FF 的字符必然丢字。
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
  const value = String(text ?? '');
  if (!value || !pane) return false;
  if (!pane.sessionId || pane.readOnly || !vncClipboardEnabled(pane)) return false;
  if (hasNonLatin1(value)) {
    toast('剪贴板仅支持 ASCII / Latin-1 文字，含中文等非 Latin-1 字符的内容未发送到远端', 'warn');
    return false;
  }
  api('vnc:input', { sessionId: pane.sessionId, input: { kind: 'clipboard', text: value } }).catch(() => {});
  return true;
}

/// 远端 → 本地:收到 vnc:clipboard 时在 vncClipboard 开启下写入本地剪贴板。
export function applyVncClipboardText(pane, text) {
  if (!vncClipboardEnabled(pane)) return false;
  const value = String(text ?? '');
  if (!value) return false;
  copyText(value).catch(() => {});
  return true;
}

/// 读本地剪贴板 —— 与终端粘贴同一套通道:先走原生 clipboard:readText(WKWebView 无弹窗),
/// 再退回 navigator.clipboard。
async function readLocalClipboard() {
  if (window.nebula?.invoke) {
    try {
      const r = await api('clipboard:readText');
      if (r && r.supported) return r.text || '';
    } catch { /* 原生通道不可用:落到浏览器剪贴板 */ }
  }
  try { return (await navigator.clipboard.readText()) || ''; } catch { return ''; }
}

/// ⌘V / Ctrl+V 触发:把本地剪贴板经 RFB 送到远端(随后照常下发按键让远端执行粘贴)。
export async function syncVncClipboardFromLocal(pane) {
  if (!pane?.sessionId || pane.readOnly || !vncClipboardEnabled(pane)) return false;
  const text = await readLocalClipboard();
  return sendVncClipboard(pane, text);
}

/* ---------------- 窗格状态 ---------------- */

export function createVncPaneState(host) {
  return {
    kind: 'vnc',
    host: host ? { ...host } : null,
    sessionId: null,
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
    frameChannel: null,
    frameQueue: [],
    frameRaf: 0,
    frameChain: Promise.resolve(),
    frames: 0,
    badFrames: 0,
    bytesIn: 0,
    desktopName: '',
    tunneled: false,
    authMode: '',
  };
}

export function vncPaneTitle(pane) {
  const host = pane?.host || {};
  return host.name || host.host || 'macOS 桌面';
}

export function vncPaneAddress(pane) {
  const host = pane?.host || {};
  return `${host.host || ''}:${host.port || 5900}`;
}

/// 连接链路文案:直连给明文提醒,SSH 隧道给跳板机计数(与后端 vncSshTunnel / jumpIds 策略一致)。
export function vncChainText(pane) {
  const host = pane?.host || {};
  const jump = Array.isArray(host.jumpIds) ? host.jumpIds.length : 0;
  const tunneled = host.vncSshTunnel === true || pane?.tunneled === true || jump > 0;
  const target = `${vncPaneAddress(pane)} (RFB${host.vncAuth === 'vnc-password' ? ' · VNC 密码' : ' · ARD'})`;
  if (!tunneled) return `本机 → ${target} · 直连(RFB 无传输加密,仅建议内网使用)`;
  return jump ? `本机 → 跳板机 ×${jump} → ${target} · SSH 隧道` : `本机 → ${target} · SSH 隧道`;
}

export function vncPanesIn(tab) {
  return tab ? [...tab.panes.values()].filter((p) => p.kind === 'vnc') : [];
}

export function findVncPane(paneId) {
  if (!paneId) return null;
  for (const tab of state.tabs.values()) {
    const pane = tab.panes.get(paneId);
    if (pane && pane.kind === 'vnc') return pane;
  }
  return null;
}

export function focusedVncPane() {
  const el = document.querySelector?.('.term-pane.vnc-pane.focused');
  return el ? findVncPane(el.dataset.pane) : null;
}

export function activeVncPane() {
  const focused = focusedVncPane();
  if (focused) return focused;
  const active = state.tabs.get(state.activeTabId);
  const pane = active?.activePaneId ? active.panes.get(active.activePaneId) : null;
  return pane?.kind === 'vnc' ? pane : null;
}

/* ---------------- DOM ---------------- */

const ESCAPE_HTML = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ESCAPE_HTML[c]);
}

export function buildVncPane(pane) {
  const el = pane.el;
  if (!el) return;
  el.classList.add('vnc-pane');
  el.querySelector('.pane-picker')?.remove();
  pane.pickerRendered = false;
  // 标题行与 RDP 同级:常驻在画面上方,给 ✕⤢ 与快捷键菜单一个不压画面的落脚点
  const bar = document.createElement('div');
  bar.className = 'vnc-bar';
  const title = document.createElement('span');
  title.className = 'vnc-bar-title';
  const addr = document.createElement('span');
  addr.className = 'vnc-bar-addr mono';
  const shortcutBtn = document.createElement('button');
  shortcutBtn.type = 'button';
  shortcutBtn.className = 'btn small icon vnc-shortcut-btn';
  shortcutBtn.title = 'macOS 快捷键';
  shortcutBtn.setAttribute('aria-label', 'macOS 快捷键');
  shortcutBtn.innerHTML = icon('command');
  shortcutBtn.addEventListener('mousedown', (e) => e.stopPropagation());
  shortcutBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const rect = shortcutBtn.getBoundingClientRect?.();
    openVncShortcutMenu(rect?.left ?? 0, (rect?.bottom ?? 0) + 4, pane);
  });
  const stateChip = document.createElement('span');
  stateChip.className = 'vnc-bar-state';
  bar.appendChild(title);
  bar.appendChild(addr);
  bar.appendChild(shortcutBtn);
  bar.appendChild(stateChip);
  el.appendChild(bar);
  pane.bar = bar;
  const surface = document.createElement('div');
  surface.className = 'vnc-surface';
  surface.tabIndex = 0;
  surface.setAttribute('role', 'application');
  surface.setAttribute('aria-label', 'macOS 远程桌面');
  const canvas = document.createElement('canvas');
  canvas.className = 'vnc-canvas';
  const overlay = document.createElement('div');
  overlay.className = 'vnc-overlay';
  surface.appendChild(canvas);
  surface.appendChild(overlay);
  el.appendChild(surface);
  pane.surface = surface;
  pane.canvas = canvas;
  pane.ctx = canvas.getContext('2d');
  bindVncInput(pane);
  bindVncResize(pane);
  renderVncOverlay(pane);
}

function overlayHost(pane) {
  return pane?.el?.querySelector?.('.vnc-overlay') || null;
}

const VNC_PHASE_TEXT = {
  idle: '未连接',
  connecting: '连接中',
  connected: '已连接',
  down: '已断开',
};

function refreshVncBar(pane) {
  const bar = pane?.el?.querySelector?.('.vnc-bar');
  if (!bar) return;
  const host = pane.host || {};
  const title = bar.querySelector('.vnc-bar-title');
  if (title) {
    title.textContent = vncPaneTitle(pane);
    title.title = `${vncPaneTitle(pane)} · ${host.username ? `${host.username}@` : ''}${vncPaneAddress(pane)}`;
  }
  const addr = bar.querySelector('.vnc-bar-addr');
  if (addr) addr.textContent = `${host.username ? `${host.username}@` : ''}${vncPaneAddress(pane)}`;
  const shortcutBtn = bar.querySelector('.vnc-shortcut-btn');
  if (shortcutBtn) {
    const blocked = !pane.sessionId || pane.readOnly;
    shortcutBtn.disabled = blocked;
    shortcutBtn.title = blocked ? (pane.readOnly ? '只读模式下不能发送快捷键' : '连接后可发送 macOS 快捷键') : 'macOS 快捷键';
  }
  const state = bar.querySelector('.vnc-bar-state');
  if (state) {
    state.textContent = VNC_PHASE_TEXT[pane.phase] || VNC_PHASE_TEXT.idle;
    state.dataset.phase = pane.phase;
  }
}

/// 状态栏:与 RDP 同一套四态文案与动作按钮(断开 / 重连 / 只读徽标)。
export function updateVncStatusbar(pane) {
  const bar = $('#statusbar');
  const dot = $('#status-dot');
  const text = $('#status-text');
  if (!dot || !text || !pane) return;
  bar?.classList.remove('session-idle');
  const host = pane.host || {};
  const label = `${host.username ? `${host.username}@` : ''}${host.host || ''}:${host.port || 5900}`;
  const connected = pane.phase === 'connected';
  const busy = pane.phase === 'connecting';
  const stateKey = connected ? 'connected' : busy ? 'connecting' : pane.phase === 'down' ? 'disconnected' : 'idle';
  dot.className = `dot ${stateKey}`;
  text.textContent = connected ? `已连接 ${label} · VNC`
    : busy ? `正在连接 ${label} · VNC`
      : pane.phase === 'down' ? `已断开 ${label} · ${pane.reason || 'VNC 会话已结束'}`
        : `就绪 — ${label} · VNC`;
  text.title = pane.phase === 'down' ? (pane.reason || '') : '';
  const setBtn = (id, enabled, why) => {
    const btn = $(id);
    if (!btn) return;
    btn.disabled = !enabled;
    if (why) btn.title = why;
  };
  setBtn('#btn-disconnect', connected || busy, connected ? '断开连接' : '取消连接');
  setBtn('#btn-reconnect', pane.phase === 'down' || pane.phase === 'idle', '重新连接远程桌面');
  setBtn('#btn-session-more', true, '更多会话操作');
  $('#log-badge')?.classList.add('hidden');
  $('#ro-badge')?.classList.toggle('hidden', !pane.readOnly);
  $('#status-hint')?.classList.add('hidden');
}

function syncVncStatusbar(pane) {
  if (pane?.el?.classList?.contains('focused')) updateVncStatusbar(pane);
}

/// 四态浮层:连接中 / 已连接(无浮层) / 断开或失败。
export function renderVncOverlay(pane) {
  const host = pane && overlayHost(pane);
  if (!host) return;
  host.dataset.state = pane.phase;
  if (pane.surface) {
    pane.surface.dataset.pointer = pane.phase === 'connected' ? 'remote' : 'local';
  }
  refreshVncBar(pane);
  syncVncStatusbar(pane);
  // 标签标题/状态点跟随窗格 phase:连接成功/断开都要让标签栏立即变色
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('nebula:desktop-state', { detail: { kind: 'vnc', phase: pane.phase } }));
  }
  host.innerHTML = '';
  if (pane.phase === 'connected') return;
  const card = document.createElement('div');
  card.className = `vnc-card vnc-card-${pane.phase}`;
  if (pane.phase === 'connecting') {
    card.innerHTML =
      '<div class="vnc-radar" aria-hidden="true"><span></span><span></span><span></span></div>' +
      `<div class="vnc-card-title">正在连接 ${escapeHtml(vncPaneTitle(pane))}</div>` +
      `<div class="vnc-card-sub mono">${escapeHtml(vncPaneAddress(pane))}</div>` +
      `<div class="vnc-chain mono">${escapeHtml(vncChainText(pane))}</div>`;
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'btn vnc-card-btn';
    cancel.textContent = '取消连接';
    cancel.addEventListener('click', () => { disconnectVncPane(pane); });
    card.appendChild(cancel);
  } else {
    const down = pane.phase === 'down';
    card.innerHTML =
      `<div class="vnc-card-title">${icon('power')}<span>${down ? '远程桌面已断开' : '尚未连接'}</span></div>` +
      (pane.reason ? `<div class="vnc-card-err">${escapeHtml(pane.reason)}</div>` : '');
    const actions = document.createElement('div');
    actions.className = 'vnc-card-actions';
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'btn';
    close.textContent = '关闭窗格';
    close.addEventListener('click', () => pane.onClose?.());
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'btn primary';
    retry.textContent = '立即重连';
    retry.addEventListener('click', () => connectVncPane(pane));
    actions.appendChild(close);
    actions.appendChild(retry);
    card.appendChild(actions);
  }
  host.appendChild(card);
}

/* ---------------- 输入 ---------------- */

/// 输入出口:只读 / 未连接时一律丢弃,不向后端发任何键鼠事件(导出供单测断言拦截)。
export function vncInput(pane, input) {
  if (!pane?.sessionId || pane.readOnly) return false;
  api('vnc:input', { sessionId: pane.sessionId, input }).catch(() => {});
  return true;
}

/// 视口坐标 → 远端桌面像素(clamp 到桌面范围),坐标换算与 fitRect 共用同一套变换。
export function vncDesktopPoint(pane, event) {
  const rect = pane.canvas?.getBoundingClientRect?.();
  const dw = pane.desktop.width, dh = pane.desktop.height;
  if (!rect || !dw || !dh) return { x: 0, y: 0 };
  const canvasX = (event.clientX - rect.left) * (pane.canvas.width / Math.max(1, rect.width));
  const canvasY = (event.clientY - rect.top) * (pane.canvas.height / Math.max(1, rect.height));
  const { scale, ox, oy } = fitRect(pane);
  const x = Math.min(dw - 1, Math.max(0, Math.floor((canvasX - ox) / scale)));
  const y = Math.min(dh - 1, Math.max(0, Math.floor((canvasY - oy) / scale)));
  return { x, y };
}

/// 绕开只读拦截的原始按键发送:只用于「释放已按下的键」——切只读时如果连 key-up 都拦掉,
/// 远端收不到抬起事件,⌘/⌃ 会永久卡住。
function pushVncKey(pane, keysym, down) {
  if (!pane?.sessionId) return false;
  api('vnc:input', { sessionId: pane.sessionId, input: { kind: 'key', keysym, down } }).catch(() => {});
  return true;
}

/// 转发一次键盘事件(按 X11 KeySym);成功送出后才记录在 pressedKeys 里供失焦/切只读释放。
export function sendVncKey(pane, event, down) {
  const keysym = keysymForEvent(event);
  if (keysym === null) return null;
  if (!vncInput(pane, { kind: 'key', keysym, down })) return keysym;
  if (pane.pressedKeys) {
    if (down) pane.pressedKeys.add(keysym);
    else pane.pressedKeys.delete(keysym);
  }
  return keysym;
}

function releaseVncKeys(pane) {
  if (!pane?.pressedKeys?.size) return;
  for (const keysym of [...pane.pressedKeys]) {
    pushVncKey(pane, keysym, false);
  }
  pane.pressedKeys.clear();
}

function bindVncInput(pane) {
  const surface = pane.surface;
  if (!surface) return;
  let frame = 0;
  const flushMove = () => {
    frame = 0;
    vncInput(pane, { kind: 'pointer', x: pane.lastPos.x, y: pane.lastPos.y, buttonMask: pane.buttonMask });
  };
  surface.addEventListener('mousedown', (event) => {
    event.preventDefault();
    surface.focus();
    pane.lastPos = vncDesktopPoint(pane, event);
    const bit = vncButtonBit(event.button);
    if (!bit) return;
    pane.buttonMask |= bit;
    vncInput(pane, { kind: 'pointer', x: pane.lastPos.x, y: pane.lastPos.y, buttonMask: pane.buttonMask });
  });
  surface.addEventListener('mouseup', (event) => {
    pane.lastPos = vncDesktopPoint(pane, event);
    const bit = vncButtonBit(event.button);
    if (bit) pane.buttonMask &= ~bit;
    vncInput(pane, { kind: 'pointer', x: pane.lastPos.x, y: pane.lastPos.y, buttonMask: pane.buttonMask });
  });
  surface.addEventListener('mousemove', (event) => {
    pane.lastPos = vncDesktopPoint(pane, event);
    if (!frame && typeof requestAnimationFrame === 'function') frame = requestAnimationFrame(flushMove);
    else if (!frame) flushMove();
  });
  surface.addEventListener('contextmenu', (event) => event.preventDefault());
  surface.addEventListener('wheel', (event) => {
    event.preventDefault();
    const bit = vncWheelBit(event.deltaY);
    if (!bit) return;
    pane.lastPos = vncDesktopPoint(pane, event);
    const base = pane.buttonMask;
    vncInput(pane, { kind: 'pointer', x: pane.lastPos.x, y: pane.lastPos.y, buttonMask: base | bit });
    vncInput(pane, { kind: 'pointer', x: pane.lastPos.x, y: pane.lastPos.y, buttonMask: base });
  }, { passive: false });
  surface.addEventListener('keydown', (event) => {
    dispatchVncKeyDown(pane, event);
  });
  surface.addEventListener('keyup', (event) => {
    dispatchVncKeyUp(pane, event);
  });
  surface.addEventListener('blur', () => {
    // 失焦释放所有按下的键与鼠标按键:否则远端 ⌘/⌃/Alt 会卡住(macOS 切窗口尤其明显)
    pane.pendingPaste = null;
    releaseVncKeys(pane);
    if (pane.buttonMask) {
      pane.buttonMask = 0;
      vncInput(pane, { kind: 'pointer', x: pane.lastPos.x, y: pane.lastPos.y, buttonMask: 0 });
    }
  });
}

// 粘贴键等待剪贴板上行的兜底超时:本地剪贴板读取异常时按键也不能永远卡住。
export const VNC_PASTE_CLIPBOARD_TIMEOUT_MS = 400;

const isVncPasteEvent = (event, keysym) => !!event && (event.metaKey || event.ctrlKey) && keysym === 0x76;

/// keydown 分发(导出供单测):⌘V / Ctrl+V 必须先等方案 A 的 RFB 剪贴板上行完成,
/// 再下发按键让远端执行粘贴 —— 否则远端粘到的还是旧剪贴板。
/// 本地读取失败 / 超时 / 非 Latin-1 都不阻塞按键(剪贴板发送自己给温和提示)。
export function dispatchVncKeyDown(pane, event) {
  if (!pane || !event) return null;
  if (event.metaKey && event.key === 'Tab') return null; // ⌘Tab 留给系统
  const keysym = keysymForEvent(event);
  if (keysym === null) return null;
  event.preventDefault?.();
  if (isVncPasteEvent(event, keysym)) {
    if (event.repeat || pane.pendingPaste) return null; // 粘贴键已在等待剪贴板上行
    const pending = { keysym, released: false };
    pane.pendingPaste = pending;
    const wait = (async () => {
      let timer = null;
      try {
        await Promise.race([
          syncVncClipboardFromLocal(pane).catch(() => false),
          new Promise((resolve) => { timer = setTimeout(resolve, VNC_PASTE_CLIPBOARD_TIMEOUT_MS); }),
        ]);
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    })();
    return wait.then(() => {
      // 等待期间失焦 / 断开 / 切只读时 pendingPaste 已被清空:不再补发按键
      if (pane.pendingPaste !== pending) return null;
      pane.pendingPaste = null;
      sendVncKey(pane, event, true);
      if (pending.released) sendVncKey(pane, event, false);
      return keysym;
    });
  }
  sendVncKey(pane, event, true);
  return keysym;
}

/// keyup 分发(导出供单测):粘贴键的 keydown 还压在剪贴板等待里时,
/// 先记下「已抬起」,等 keydown 发出后按顺序补发 keyup,绝不让远端先收到抬起。
export function dispatchVncKeyUp(pane, event) {
  if (!pane || !event) return null;
  const keysym = keysymForEvent(event);
  if (keysym === null) return null;
  event.preventDefault?.();
  if (pane.pendingPaste && pane.pendingPaste.keysym === keysym) {
    pane.pendingPaste.released = true;
    return keysym;
  }
  sendVncKey(pane, event, false);
  return keysym;
}

/* ---------------- 帧绘制 ---------------- */

function bindVncResize(pane) {
  if (typeof ResizeObserver !== 'function') return;
  let timer = null;
  const observer = new ResizeObserver(() => {
    clearTimeout(timer);
    timer = setTimeout(() => sizeVisibleCanvas(pane), 180);
  });
  observer.observe(pane.surface);
  pane.resizeObserver = observer;
}

/* ---------------- 连接 / 断开 ---------------- */

export async function connectVncPane(pane) {
  if (!pane || pane.connecting) return;
  if (!pane.host?.id) return toast('找不到 VNC 主机', 'error');
  const token = (pane.connectToken = (pane.connectToken || 0) + 1);
  pane.connecting = true;
  pane.sessionId = null;
  pane.phase = 'connecting';
  pane.reason = '';
  pane.pendingPaste = null;
  pane.frames = 0;
  pane.badFrames = 0;
  pane.bytesIn = 0;
  pane.frameQueue = [];
  pane.frameRaf = 0;
  pane.frameChain = Promise.resolve();
  pane.buttonMask = 0;
  pane.pressedKeys?.clear?.();
  renderVncOverlay(pane);
  const channel = makeFrameChannel(pane);
  pane.frameChannel = channel;
  try {
    const data = await api('vnc:connect', {
      hostId: pane.host.id,
      compression: canInflateFrames() ? 'deflate' : undefined,
      frameChannel: channel || undefined,
    });
    if (!data?.sessionId) throw new Error('后端未返回会话');
    // 等待期间被取消 / 关闭 / 重连:刚建好的后端会话立刻回收,不能把窗格拉回已连接
    if (pane.connectToken !== token || pane.phase === 'down') {
      pane.sessionId = null;
      api('vnc:disconnect', { sessionId: data.sessionId }).catch(() => {});
      return;
    }
    pane.sessionId = data.sessionId;
    pane.desktopName = data.desktopName || '';
    pane.tunneled = !!data.tunneled;
    pane.authMode = data.authMode || '';
    if (data.width && data.height) pane.desktop = { width: data.width, height: data.height };
    pane.phase = 'connected';
    sizeVisibleCanvas(pane);
    renderVncOverlay(pane);
    pane.surface?.focus?.({ preventScroll: true });
  } catch (error) {
    if (pane.connectToken !== token) return;
    pane.phase = 'down';
    pane.reason = String(error?.message || error || '连接失败');
    renderVncOverlay(pane);
  } finally {
    if (pane.connectToken === token) pane.connecting = false;
  }
}

export async function disconnectVncPane(pane) {
  if (!pane) return;
  const sessionId = pane.sessionId;
  pane.sessionId = null;
  pane.phase = 'idle';
  pane.connecting = false;
  // 作废仍在等待的 vnc:connect 结果(见 connectVncPane 的 token 校验)
  pane.connectToken = (pane.connectToken || 0) + 1;
  pane.pendingPaste = null;
  pane.buttonMask = 0;
  pane.pressedKeys?.clear?.();
  // 断开后必须立刻刷新标题栏/遮罩/状态栏/标签状态点,否则 UI 停在「已连接」假死
  renderVncOverlay(pane);
  if (!sessionId) return;
  try { await api('vnc:disconnect', { sessionId }); } catch { /* 已断开 */ }
}

/// 关闭窗格 / 关标签时回收:断开后端会话、停掉观察者、清掉按键状态。
export function disposeVncPane(pane) {
  if (!pane) return;
  try { pane.resizeObserver?.disconnect?.(); } catch { /* ignore */ }
  pane.resizeObserver = null;
  pane.pressedKeys?.clear?.();
  pane.pendingPaste = null;
  pane.buttonMask = 0;
  pane.connecting = false;
  pane.connectToken = (pane.connectToken || 0) + 1;
  const sessionId = pane.sessionId;
  pane.sessionId = null;
  pane.phase = 'idle';
  if (sessionId) api('vnc:disconnect', { sessionId }).catch(() => {});
}

export function reconnectVncPane(pane) {
  disposeVncPane(pane);
  return connectVncPane(pane);
}

/* ---------------- 后端事件 ---------------- */

let eventsBound = false;

/// vnc:state / vnc:clipboard 是全局通道,按 sessionId 路由到对应窗格。
export function bindVncEvents() {
  if (eventsBound || typeof window === 'undefined' || !window.nebula?.on) return;
  eventsBound = true;
  const route = (sessionId) => {
    for (const tab of state.tabs.values()) {
      for (const pane of tab.panes.values()) {
        if (pane.kind === 'vnc' && pane.sessionId === sessionId) return pane;
      }
    }
    // connect 的 Promise 尚未落地时 sessionId 还没交到前端:按「正在等待的 VNC 窗格」兜底,
    // 多个在连的窗格无法判定归属就不猜。
    let pending = null;
    for (const tab of state.tabs.values()) {
      for (const pane of tab.panes.values()) {
        if (pane.kind === 'vnc' && !pane.sessionId && pane.connecting) {
          if (pending) return null;
          pending = pane;
        }
      }
    }
    return pending;
  };
  window.nebula.on('vnc:state', (payload) => {
    const pane = route(payload?.sessionId);
    if (!pane) return;
    const next = payload.state;
    if (next === 'connected' || next === 'resized') {
      pane.phase = 'connected';
      if (payload.width && payload.height) {
        pane.desktop = { width: payload.width, height: payload.height };
        sizeVisibleCanvas(pane);
      }
      if (payload.desktopName) pane.desktopName = payload.desktopName;
      if (typeof payload.tunneled === 'boolean') pane.tunneled = payload.tunneled;
      if (payload.authMode) pane.authMode = payload.authMode;
      renderVncOverlay(pane);
    } else if (next === 'connecting') {
      if (pane.phase !== 'connected') {
        pane.phase = 'connecting';
        renderVncOverlay(pane);
      }
    } else if (next === 'disconnected') {
      pane.sessionId = null;
      pane.phase = 'down';
      pane.reason = payload.reason || payload.message || '远端已断开';
      renderVncOverlay(pane);
    } else if (next === 'error') {
      pane.phase = 'down';
      pane.reason = payload.message || payload.rawError || payload.reason || 'VNC 连接失败';
      renderVncOverlay(pane);
    }
  });
  window.nebula.on('vnc:clipboard', (payload) => {
    const pane = route(payload?.sessionId);
    if (!pane) return;
    applyVncClipboardText(pane, payload.text);
  });
}

/* ---------------- 快捷键菜单 ---------------- */

export function sendVncShortcut(pane, shortcutId) {
  const target = pane?.kind === 'vnc' ? pane : activeVncPane();
  const shortcut = findVncShortcut(shortcutId);
  if (!target) return toast('当前没有可操作的 VNC 桌面', 'error');
  if (!shortcut) return false;
  if (!target.sessionId) { toast('VNC 桌面尚未连接', 'error'); return false; }
  if (target.readOnly) { toast('只读模式下不能发送快捷键', 'error'); return false; }
  for (const input of shortcutKeyEvents(shortcut)) {
    api('vnc:input', { sessionId: target.sessionId, input }).catch(() => {});
  }
  target.surface?.focus?.({ preventScroll: true });
  return true;
}

/// 右键菜单(单层 ≤10 行):macOS 常用快捷键。
export function openVncShortcutMenu(x, y, pane) {
  const target = pane || activeVncPane();
  if (!target) return;
  showCtxMenu(x, y, MAC_VNC_SHORTCUTS.map((item) => ({
    label: item.label,
    key: item.hint,
    disabled: !target.sessionId || target.readOnly,
    run: () => sendVncShortcut(target, item.id),
  })));
}

export function setVncReadOnly(pane, value) {
  if (!pane || pane.kind !== 'vnc') return;
  pane.readOnly = !!value;
  if (pane.readOnly) {
    releaseVncKeys(pane);
    if (pane.buttonMask) {
      const mask = pane.buttonMask;
      pane.buttonMask = 0;
      vncInput(pane, { kind: 'pointer', x: pane.lastPos.x, y: pane.lastPos.y, buttonMask: 0 });
      void mask;
    }
  }
  refreshVncBar(pane);
  renderVncOverlay(pane);
}
