// VNC(macOS 屏幕共享)桌面窗格:与 RDP 同级,复用 NBFR 帧解码与画布管线。
//
// 与 RDP 的差异:
// - 后端 IPC 走 vnc:connect / vnc:input / vnc:disconnect,事件 vnc:state / vnc:clipboard
// - 输入是 X11 KeySym(不是 XT 扫描码)与 RFB 指针位掩码(1/2/4 左中右,8/16 滚轮上下)
// - 剪贴板按方案 A 只走 RFC 6143 原生 Latin-1 文本:发送前含非 Latin-1 字符给温和提示
// - 画布缩放支持主机级 vncScaleFit(自适应 / 1:1)与 vncRetina(DPR 上限)
// - 只读(vncViewOnly 或状态栏切换)在输入出口拦截,不向后端发任何键鼠事件

import { $, api, copyText, showCtxMenu, state, toast } from './core.js';
import { bindDesktopResize, disposeDesktopResize } from './desktop-resize.js';
import { icon } from '../shared/icons.js';
import { escapeHtml } from '../shared/host-util.js';
import {
  KEYSYMS, MAC_VNC_SHORTCUTS, VNC_WHEEL_UP, VNC_WHEEL_DOWN, bindDesktopPointer, canInflateFrames,
  beginDesktopOverlay, compositePackets, createVncPaneState, disposeFramePipeline, findVncShortcut,
  desktopPoint as vncDesktopPoint, hasNonLatin1, initDesktopPipeline, keysymForCode, keysymForEvent, makeFrameChannel,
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

export { vncDesktopPoint };

function clearVncReleaseRetry(pane) {
  if (!pane) return;
  pane._inputEpoch = (pane._inputEpoch || 0) + 1;
  if (pane._releaseRetryTimer) {
    if (typeof clearTimeout === 'function') clearTimeout(pane._releaseRetryTimer);
    pane._releaseRetryTimer = 0;
  }
  pane._retryReleaseKeys?.clear?.();
  pane._keySeq?.clear?.();
  pane._ipcKeySeq = 0;
  pane._ackedReleaseSeq?.clear?.();
  pane._inFlightKeyDown?.clear?.();
  pane._retryPointerRelease = null;
  pane._pointerSeq = 0;
  pane._inFlightPointerDown = 0;
}

function nextVncKeySeq(pane, keysym) {
  if (!pane._keySeq) pane._keySeq = new Map();
  const seq = (pane._keySeq.get(keysym) || 0) + 1;
  pane._keySeq.set(keysym, seq);
  return seq;
}

/// 同会话单调递增按键线序号（覆盖物理按键、粘贴补发与菜单快捷键）：
/// 供 Rust 保序门还原 Tauri 并发异步 IPC 乱序抵达的按键事件，兼防吞键与卡键。
function nextVncWireKeySeq(pane) {
  pane._ipcKeySeq = (pane._ipcKeySeq || 0) + 1;
  return pane._ipcKeySeq;
}

function nextVncPointerSeq(pane) {
  pane._pointerSeq = (pane._pointerSeq || 0) + 1;
  return pane._pointerSeq;
}

function scheduleVncReleaseRetry(pane, sid, epoch = pane?._inputEpoch || 0) {
  if (!pane || pane.disposed || pane.sessionId !== sid || (pane._inputEpoch || 0) !== epoch || pane._releaseRetryTimer) return;
  if (typeof setTimeout !== 'function') return;
  const timerId = setTimeout(() => {
    // 校验会话、代次与当前定时器句柄必须先于清空句柄，防止旧回调误清掉新会话已注册的定时器。
    if (pane.disposed || pane.sessionId !== sid || (pane._inputEpoch || 0) !== epoch) return;
    if (pane._releaseRetryTimer !== timerId) return;
    pane._releaseRetryTimer = 0;
    if (pane._retryReleaseKeys?.size) {
      for (const [keysym, retrySeq] of [...pane._retryReleaseKeys.entries()]) {
        if (pane._keySeq?.get(keysym) !== retrySeq) {
          pane._retryReleaseKeys.delete(keysym);
          continue;
        }
        // 同一键有新的 keydown 正在等待后端确认时，保留但暂缓旧释放重试，待新按下落地后再决定取消或补发。
        if ((pane._inFlightKeyDown?.get(keysym) || 0) > 0) continue;
        deliverVncKeyRelease(pane, keysym);
      }
    }
    if (pane._retryPointerRelease) {
      const pending = pane._retryPointerRelease;
      if (pending.seq !== pane._pointerSeq) {
        pane._retryPointerRelease = null;
      } else if (!(pane._inFlightPointerDown > 0)) {
        deliverVncPointerRelease(pane, pending.x, pending.y, pending.buttonMask, { bypassReadOnly: true });
      }
    }
  }, 50);
  pane._releaseRetryTimer = timerId;
  timerId?.unref?.();
}

/// 鼠标按键释放可靠投递（mouseup / blur / 切只读）：
/// - 新释放立刻失效旧待重试项（防旧部分释放 mask=1 在全释放 mask=0 在途时被 50ms 定时器误补发）；
/// - 后端拒绝时绑定当前代次存入 _retryPointerRelease 并按 50ms 重试，仅在新按下收到后端确认或新释放到来后才覆盖。
function deliverVncPointerRelease(pane, x, y, buttonMask, { bypassReadOnly = false } = {}) {
  const sid = pane?.sessionId;
  if (!sid || (!bypassReadOnly && pane.readOnly)) return false;
  const epoch = pane._inputEpoch || 0;
  const seq = nextVncPointerSeq(pane);
  pane._retryPointerRelease = null;
  const onAck = () => {
    if (pane.sessionId !== sid || (pane._inputEpoch || 0) !== epoch) return;
    if (pane._pointerSeq !== seq) return;
    pane._retryPointerRelease = null;
  };
  const onFail = () => {
    if (pane.disposed || pane.sessionId !== sid || (pane._inputEpoch || 0) !== epoch) return;
    if (pane._pointerSeq !== seq) return;
    pane._retryPointerRelease = { x, y, buttonMask, seq };
    scheduleVncReleaseRetry(pane, sid, epoch);
  };
  let res;
  try {
    res = api('vnc:input', { sessionId: sid, input: { kind: 'pointer', x, y, buttonMask } });
  } catch {
    onFail();
    return false;
  }
  if (res && typeof res.then === 'function') {
    res.then(onAck, onFail);
  } else {
    onAck();
  }
  return true;
}

/// 绕开只读拦截的按键释放投递：先乐观移出 pressedKeys，若后端满队拒绝则在失败回调中放回
/// pressedKeys 并绑定代次自动重试直至确认，既保持同步状态契约又绝不静默遗忘远端按下态。
function deliverVncKeyRelease(pane, keysym) {
  const sid = pane?.sessionId;
  if (!sid) return false;
  const epoch = pane._inputEpoch || 0;
  const seq = nextVncKeySeq(pane, keysym);
  pane.pressedKeys?.delete(keysym);
  pane._retryReleaseKeys?.delete(keysym);
  const onAck = () => {
    if (pane.sessionId !== sid || (pane._inputEpoch || 0) !== epoch) return;
    if (pane._keySeq?.get(keysym) !== seq) return;
    if (!pane._ackedReleaseSeq) pane._ackedReleaseSeq = new Map();
    pane._ackedReleaseSeq.set(keysym, seq);
    // 若同一键已有更新的 keydown 正在等待确认，绝不能清除新按下写入的 pressedKeys 记录。
    if (!((pane._inFlightKeyDown?.get(keysym) || 0) > 0)) {
      pane.pressedKeys?.delete(keysym);
    }
    pane._retryReleaseKeys?.delete(keysym);
  };
  const onFail = () => {
    if (pane.disposed || pane.sessionId !== sid || (pane._inputEpoch || 0) !== epoch) return;
    if (pane._keySeq?.get(keysym) !== seq) return;
    pane.pressedKeys?.add(keysym);
    if (!pane._retryReleaseKeys) pane._retryReleaseKeys = new Map();
    pane._retryReleaseKeys.set(keysym, seq);
    scheduleVncReleaseRetry(pane, sid, epoch);
  };
  let res;
  try {
    const keySeq = nextVncWireKeySeq(pane);
    res = api('vnc:input', { sessionId: sid, input: { kind: 'key', keysym, down: false }, keySeq });
  } catch {
    onFail();
    return false;
  }
  if (res && typeof res.then === 'function') {
    res.then(onAck, onFail);
  } else {
    onAck();
  }
  return true;
}

/// 同键最后一个在途 keydown 结算后，按当前最新代次与最近已确认释放状态收敛 pressedKeys / 重试队列。
function reconcileVncKeyIdle(pane, sid, epoch, keysym) {
  if (pane.disposed || pane.sessionId !== sid || (pane._inputEpoch || 0) !== epoch) return;
  if ((pane._inFlightKeyDown?.get(keysym) || 0) > 0) return;
  if (pane._retryReleaseKeys?.has(keysym)) {
    scheduleVncReleaseRetry(pane, sid, epoch);
    return;
  }
  const curSeq = pane._keySeq?.get(keysym) || 0;
  if (curSeq > 0 && pane._ackedReleaseSeq?.get(keysym) === curSeq) {
    pane.pressedKeys?.delete(keysym);
  }
}

function sendVncKeySym(pane, keysym, down) {
  if (keysym === null || keysym === undefined) return null;
  if (!pane?.sessionId || pane.readOnly) return keysym;
  if (down) {
    const sid = pane.sessionId;
    const epoch = pane._inputEpoch || 0;
    const prevSeq = pane._keySeq?.get(keysym) || 0;
    pane.pressedKeys?.add(keysym);
    if (!pane._inFlightKeyDown) pane._inFlightKeyDown = new Map();
    pane._inFlightKeyDown.set(keysym, (pane._inFlightKeyDown.get(keysym) || 0) + 1);
    const finishInFlight = () => {
      const next = (pane._inFlightKeyDown?.get(keysym) || 1) - 1;
      if (next <= 0) pane._inFlightKeyDown?.delete(keysym);
      else pane._inFlightKeyDown?.set(keysym, next);
      return next <= 0;
    };
    let res;
    try {
      const keySeq = nextVncWireKeySeq(pane);
      res = api('vnc:input', { sessionId: sid, input: { kind: 'key', keysym, down: true }, keySeq });
    } catch {
      if (pane.sessionId === sid && (pane._inputEpoch || 0) === epoch) {
        if (finishInFlight()) reconcileVncKeyIdle(pane, sid, epoch, keysym);
      }
      return keysym;
    }
    const onAck = () => {
      // 修改任何在途计数或按键状态前先校验会话与代次，防止重连后旧会话回包污染新会话。
      if (pane.sessionId !== sid || (pane._inputEpoch || 0) !== epoch) return;
      const idle = finishInFlight();
      if ((pane._keySeq?.get(keysym) || 0) === prevSeq) {
        nextVncKeySeq(pane, keysym);
        pane._ackedReleaseSeq?.delete(keysym);
        pane.pressedKeys?.add(keysym);
        pane._retryReleaseKeys?.delete(keysym);
      } else if (idle) {
        reconcileVncKeyIdle(pane, sid, epoch, keysym);
      }
    };
    const onReject = () => {
      if (pane.sessionId !== sid || (pane._inputEpoch || 0) !== epoch) return;
      const idle = finishInFlight();
      if (idle) reconcileVncKeyIdle(pane, sid, epoch, keysym);
    };
    if (res && typeof res.then === 'function') {
      res.then(onAck, onReject);
    } else {
      onAck();
    }
    return keysym;
  }
  deliverVncKeyRelease(pane, keysym);
  return keysym;
}

/// 转发一次键盘事件(按 X11 KeySym);成功送出后才记录在 pressedKeys 里供失焦/切只读释放。
export function sendVncKey(pane, event, down) {
  const keysym = keysymForEvent(event);
  return sendVncKeySym(pane, keysym, down);
}

function releaseVncKeys(pane) {
  if (!pane?.pressedKeys?.size) return;
  for (const keysym of [...pane.pressedKeys]) {
    deliverVncKeyRelease(pane, keysym);
  }
}

function bindVncInput(pane) {
  const surface = pane.surface;
  if (!surface) return;
  bindDesktopPointer(pane, {
    fallbackImmediate: true,
    onDown: (event) => {
      const point = vncDesktopPoint(pane, event);
      if (!point) return;
      pane.lastPos = point;
      const bit = vncButtonBit(event.button);
      if (!bit) return;
      const sid = pane?.sessionId;
      if (!sid || pane.readOnly) return;
      const epoch = pane._inputEpoch || 0;
      const nextMask = pane.buttonMask | bit;
      const prevSeq = pane._pointerSeq || 0;
      pane.buttonMask = nextMask;
      pane._inFlightPointerDown = (pane._inFlightPointerDown || 0) + 1;
      const finishInFlight = () => {
        pane._inFlightPointerDown = Math.max(0, (pane._inFlightPointerDown || 1) - 1);
        return pane._inFlightPointerDown === 0;
      };
      let res;
      try {
        res = api('vnc:input', { sessionId: sid, input: { kind: 'pointer', x: point.x, y: point.y, buttonMask: nextMask } });
      } catch {
        if (pane.sessionId === sid && (pane._inputEpoch || 0) === epoch) {
          if (finishInFlight() && pane._retryPointerRelease) {
            scheduleVncReleaseRetry(pane, sid, epoch);
          }
        }
        return;
      }
      const onAck = () => {
        // 修改任何在途计数或重试态前先校验会话与代次，防止重连后旧回包减掉新会话计数。
        if (pane.sessionId !== sid || (pane._inputEpoch || 0) !== epoch) return;
        const idle = finishInFlight();
        // 仅当新按下获后端确认且期间无更新的释放事件时，才覆盖旧待重试释放。
        if ((pane._pointerSeq || 0) === prevSeq) {
          nextVncPointerSeq(pane);
          pane._retryPointerRelease = null;
        } else if (idle && pane._retryPointerRelease) {
          scheduleVncReleaseRetry(pane, sid, epoch);
        }
      };
      const onReject = () => {
        if (pane.sessionId !== sid || (pane._inputEpoch || 0) !== epoch) return;
        const idle = finishInFlight();
        if (pane.disposed) return;
        if (idle && pane._retryPointerRelease) {
          scheduleVncReleaseRetry(pane, sid, epoch);
        }
      };
      if (res && typeof res.then === 'function') {
        res.then(onAck, onReject);
      } else {
        onAck();
      }
    },
    onUp: (event) => {
      const bit = vncButtonBit(event.button);
      const point = vncDesktopPoint(pane, event);
      if (!point) {
        if (!bit || !(pane.buttonMask & bit)) return;
        pane.buttonMask &= ~bit;
        const last = pane.lastPos;
        if (!last) return;
        deliverVncPointerRelease(pane, last.x, last.y, pane.buttonMask);
        return;
      }
      pane.lastPos = point;
      if (bit) pane.buttonMask &= ~bit;
      deliverVncPointerRelease(pane, point.x, point.y, pane.buttonMask);
    },
    onMove: (event) => {
      const point = vncDesktopPoint(pane, event);
      if (!point) return false;
      pane.lastPos = point;
      return true;
    },
    flushMove: () => {
      if (!pane.lastPos) return;
      vncInput(pane, { kind: 'pointer', x: pane.lastPos.x, y: pane.lastPos.y, buttonMask: pane.buttonMask });
    },
    onWheel: (event) => {
      const bit = vncWheelBit(event.deltaY);
      if (!bit) return;
      const point = vncDesktopPoint(pane, event);
      if (!point) return;
      pane.lastPos = point;
      const base = pane.buttonMask;
      vncInput(pane, { kind: 'pointer', x: point.x, y: point.y, buttonMask: base | bit });
      vncInput(pane, { kind: 'pointer', x: point.x, y: point.y, buttonMask: base });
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
      deliverVncPointerRelease(pane, pane.lastPos.x, pane.lastPos.y, 0, { bypassReadOnly: true });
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
  return bindDesktopResize(pane, () => {
    sizeVisibleCanvas(pane);
  });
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
  clearVncReleaseRetry(pane);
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
  if (dispose) disposeDesktopResize(pane);
  const sessionId = pane.sessionId;
  pane.sessionId = null;
  pane.phase = phase;
  if (reason !== undefined) pane.reason = reason;
  pane.connecting = false;
  pane.pendingPaste = null;
  pane.buttonMask = 0;
  clearVncReleaseRetry(pane);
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
    sendVncKeySym(target, input.keysym, input.down);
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
      pane.buttonMask = 0;
      deliverVncPointerRelease(pane, pane.lastPos.x, pane.lastPos.y, 0, { bypassReadOnly: true });
    }
  }
  refreshVncBar(pane);
  renderVncOverlay(pane);
}
