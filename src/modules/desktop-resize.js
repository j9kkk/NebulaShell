// 远程桌面窗格(RDP / VNC)共用的 ResizeObserver 防抖与生命周期封装。
// 拖拽/面板过渡期间通过 resize-gate 延迟收口，落定后防抖 180ms 触发回调；
// 仅由调用方决定尺寸更新后的协议动作(如 RDP 发起远端分辨率更新，VNC 仅重算可见画布)。

import { isLayoutResizing, scheduleAfterResize } from './core/resize-gate.js';

export const DESKTOP_RESIZE_DEBOUNCE_MS = 180;

const resizeBindings = new WeakMap();

export function disposeDesktopResize(pane) {
  if (!pane) return;
  const binding = resizeBindings.get(pane);
  if (binding) {
    binding.active = false;
    resizeBindings.delete(pane);
  }
  if (pane.resizeTimer) {
    clearTimeout(pane.resizeTimer);
    pane.resizeTimer = 0;
  }
  try { pane.resizeObserver?.disconnect?.(); } catch { /* ignore */ }
  pane.resizeObserver = null;
}

export function bindDesktopResize(pane, onResize, { delayMs = DESKTOP_RESIZE_DEBOUNCE_MS } = {}) {
  if (!pane) return null;
  disposeDesktopResize(pane);
  if (pane.disposed || typeof ResizeObserver !== 'function' || !pane.surface) return null;
  const binding = { active: true };
  const isCurrent = () => binding.active && !pane.disposed && resizeBindings.get(pane) === binding;
  const clearTimer = () => {
    if (pane.resizeTimer) {
      clearTimeout(pane.resizeTimer);
      pane.resizeTimer = 0;
    }
  };
  const flush = () => {
    if (!isCurrent()) return;
    clearTimer();
    if (isLayoutResizing()) {
      scheduleAfterResize(flush);
      return;
    }
    pane.resizeTimer = setTimeout(() => {
      pane.resizeTimer = 0;
      if (!isCurrent()) return;
      if (isLayoutResizing()) {
        scheduleAfterResize(flush);
        return;
      }
      onResize?.(pane);
    }, delayMs);
  };
  const observer = new ResizeObserver(() => {
    flush();
  });
  resizeBindings.set(pane, binding);
  pane.resizeObserver = observer;
  observer.observe(pane.surface);
  return observer;
}
