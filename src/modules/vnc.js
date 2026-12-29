// VNC(macOS 屏幕共享)桌面窗格:与 RDP 同级,复用 NBFR 帧解码与画布管线。
//
// 与 RDP 的差异:
// - 后端 IPC 走 vnc:connect / vnc:input / vnc:disconnect,事件 vnc:state / vnc:clipboard
// - 输入是 X11 KeySym(不是 XT 扫描码)与 RFB 指针位掩码(1/2/4 左中右,8/16 滚轮上下)
// - 剪贴板按方案 A 只走 RFC 6143 原生 Latin-1 文本:发送前含非 Latin-1 字符给温和提示
// - 画布缩放支持主机级 vncScaleFit(自适应 / 1:1)与 vncRetina(DPR 上限)
// - 只读(vncViewOnly 或状态栏切换)在输入出口拦截,不向后端发任何键鼠事件

import { $, api, copyText, showCtxMenu, state, toast } from './core.js';
import { isLayoutResizing, scheduleAfterResize } from './core/resize-gate.js';
import { icon } from '../shared/icons.js';
import { escapeHtml } from '../shared/host-util.js';
import {
  KEYSYMS, MAC_VNC_SHORTCUTS, VNC_WHEEL_UP, VNC_WHEEL_DOWN, bindDesktopPointer, canInflateFrames,
  beginDesktopOverlay, compositePackets, createVncPaneState, disposeFramePipeline, findVncShortcut,
  fitRect, hasNonLatin1, initDesktopPipeline, keysymForCode, keysymForEvent, makeFrameChannel,
  requestFrameResync, resetFramePipeline, sendVncClipboard, shortcutKeyEvents, sizeVisibleCanvas,
  updateDesktopStatusbar, vncButtonBit, vncClipboardEnabled, vncWheelBit, applyVncClipboardText,
  syncVncClipboardFromLocal,
} from './desktop-pipeline.js';

initDesktopPipeline({
  $, api, toast, copyText,
  window: typeof window !== 'undefined' ? window : null,
  navigator: typeof navigator !== 'undefined' ? navigator : null,
});

export {
  KEYSYMS, MAC_VNC_SHORTCUTS, VNC_WHEEL_UP, VNC_WHEEL_DOWN, keysymForCode, keysymForEvent,
  vncButtonBit, vncWheelBit, shortcutKeyEvents, findVncShortcut, hasNonLatin1,
  vncClipboardEnabled, sendVncClipboard, applyVncClipboardText, syncVncClipboardFromLocal,
  createVncPaneState,
} from './desktop-pipeline.js';

/* ---------------- 窗格状态 ---------------- */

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
  updateDesktopStatusbar(pane, { kind: 'VNC', defaultPort: 5900, defaultReason: 'VNC 会话已结束' });
}

function syncVncStatusbar(pane) {
  if (pane?.el?.classList?.contains('focused')) updateVncStatusbar(pane);
}

/// 四态浮层:连接中 / 已连接(无浮层) / 断开或失败。
export function renderVncOverlay(pane) {
  const host = beginDesktopOverlay(pane, '.vnc-overlay', refreshVncBar, syncVncStatusbar);
  if (!host) return;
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
  bindDesktopPointer(pane, {
    fallbackImmediate: true,
    onDown: (event) => {
      pane.lastPos = vncDesktopPoint(pane, event);
      const bit = vncButtonBit(event.button);
      if (!bit) return;
      pane.buttonMask |= bit;
      vncInput(pane, { kind: 'pointer', x: pane.lastPos.x, y: pane.lastPos.y, buttonMask: pane.buttonMask });
    },
    onUp: (event) => {
      pane.lastPos = vncDesktopPoint(pane, event);
      const bit = vncButtonBit(event.button);
      if (bit) pane.buttonMask &= ~bit;
      vncInput(pane, { kind: 'pointer', x: pane.lastPos.x, y: pane.lastPos.y, buttonMask: pane.buttonMask });
    },
    onMove: (event) => { pane.lastPos = vncDesktopPoint(pane, event); },
    flushMove: () => {
      vncInput(pane, { kind: 'pointer', x: pane.lastPos.x, y: pane.lastPos.y, buttonMask: pane.buttonMask });
    },
    onWheel: (event) => {
      const bit = vncWheelBit(event.deltaY);
      if (!bit) return;
      pane.lastPos = vncDesktopPoint(pane, event);
      const base = pane.buttonMask;
      vncInput(pane, { kind: 'pointer', x: pane.lastPos.x, y: pane.lastPos.y, buttonMask: base | bit });
      vncInput(pane, { kind: 'pointer', x: pane.lastPos.x, y: pane.lastPos.y, buttonMask: base });
    },
  });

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
  const flush = () => {
    clearTimeout(pane.resizeTimer);
    pane.resizeTimer = setTimeout(() => {
      pane.resizeTimer = 0;
      if (pane.disposed) return;
      sizeVisibleCanvas(pane);
    }, 180);
  };
  const observer = new ResizeObserver(() => {
    if (pane.disposed) return;
    if (isLayoutResizing()) { scheduleAfterResize(flush); return; }
    flush();
  });
  observer.observe(pane.surface);
  pane.resizeObserver = observer;
}

/* ---------------- 连接 / 断开 ---------------- */

export async function connectVncPane(pane) {
  if (!pane || pane.disposed || pane.connecting) return;
  if (!pane.host?.id) return toast('找不到 VNC 主机', 'error');
  const token = (pane.connectToken = (pane.connectToken || 0) + 1);
  const frameGen = resetFramePipeline(pane, {
    onResync: () => {
      if (pane.disposed || pane.connectToken !== token || !pane.sessionId) return false;
      api('vnc:resync', { sessionId: pane.sessionId }).catch(() => {
        if (!pane.disposed && pane.connectToken === token) pane.frameResyncPending = false;
      });
      return true;
    },
  });
  pane.connecting = true;
  pane.sessionId = null;
  pane.phase = 'connecting';
  pane.reason = '';
  pane.pendingPaste = null;
  pane.frames = 0;
  pane.badFrames = 0;
  pane.bytesIn = 0;
  pane.buttonMask = 0;
  pane.pressedKeys?.clear?.();
  renderVncOverlay(pane);
  const channel = makeFrameChannel(pane, { generation: frameGen });
  pane.frameChannel = channel;
  try {
    const data = await api('vnc:connect', {
      hostId: pane.host.id,
      compression: canInflateFrames() ? 'deflate' : undefined,
      frameChannel: channel || undefined,
    });
    if (!data?.sessionId) throw new Error('后端未返回会话');
    // 等待期间被取消 / 关闭 / 重连:刚建好的后端会话立刻回收,不能把窗格拉回已连接
    if (pane.disposed || pane.connectToken !== token || pane.phase === 'down') {
      if (!pane.disposed && pane.connectToken === token) pane.sessionId = null;
      api('vnc:disconnect', { sessionId: data.sessionId }).catch(() => {});
      return;
    }
    pane.sessionId = data.sessionId;
    pane.desktopName = data.desktopName || '';
    pane.tunneled = !!data.tunneled;
    pane.authMode = data.authMode || '';
    if (data.width && data.height) pane.desktop = { width: data.width, height: data.height };
    pane.phase = 'connected';
    if (pane.frameNeedsResync) {
      pane.frameResyncPending = false;
      requestFrameResync(pane, 'post-connect');
    }
    sizeVisibleCanvas(pane);
    renderVncOverlay(pane);
    pane.surface?.focus?.({ preventScroll: true });
  } catch (error) {
    if (pane.disposed || pane.connectToken !== token) return;
    disposeFramePipeline(pane, { releaseFramebuffer: true });
    pane.phase = 'down';
    pane.reason = String(error?.message || error || '连接失败');
    renderVncOverlay(pane);
  } finally {
    if (pane.connectToken === token) pane.connecting = false;
  }
}

function teardownVncPane(pane, { phase = 'idle', reason = '', dispose = false } = {}) {
  if (!pane) return null;
  if (dispose) pane.disposed = true;
  pane.connectToken = (pane.connectToken || 0) + 1;
  disposeFramePipeline(pane, { releaseFramebuffer: true });
  if (dispose) {
    if (pane.resizeTimer) {
      clearTimeout(pane.resizeTimer);
      pane.resizeTimer = 0;
    }
    try { pane.resizeObserver?.disconnect?.(); } catch { /* ignore */ }
    pane.resizeObserver = null;
  }
  const sessionId = pane.sessionId;
  pane.sessionId = null;
  pane.phase = phase;
  if (reason !== undefined) pane.reason = reason;
  pane.connecting = false;
  pane.pendingPaste = null;
  pane.buttonMask = 0;
  pane.pressedKeys?.clear?.();
  return sessionId;
}

export async function disconnectVncPane(pane) {
  if (!pane) return;
  const sessionId = teardownVncPane(pane, { phase: 'idle', reason: '', dispose: false });
  // 断开后必须立刻刷新标题栏/遮罩/状态栏/标签状态点,否则 UI 停在「已连接」假死
  renderVncOverlay(pane);
  if (!sessionId) return;
  try { await api('vnc:disconnect', { sessionId }); } catch { /* 已断开 */ }
}

/// 关闭窗格 / 关标签时回收:断开后端会话、停掉观察者、清掉按键状态与帧管线。
export function disposeVncPane(pane) {
  if (!pane) return;
  const sessionId = teardownVncPane(pane, { phase: 'idle', reason: '', dispose: true });
  if (sessionId) api('vnc:disconnect', { sessionId }).catch(() => {});
}

export function reconnectVncPane(pane) {
  if (!pane || pane.disposed) return;
  const sessionId = teardownVncPane(pane, { phase: 'idle', reason: '', dispose: false });
  if (sessionId) api('vnc:disconnect', { sessionId }).catch(() => {});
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
      teardownVncPane(pane, {
        phase: 'down',
        reason: payload.reason || payload.message || '远端已断开',
        dispose: false,
      });
      renderVncOverlay(pane);
    } else if (next === 'error') {
      teardownVncPane(pane, {
        phase: 'down',
        reason: payload.message || payload.rawError || payload.reason || 'VNC 连接失败',
        dispose: false,
      });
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
