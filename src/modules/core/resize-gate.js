// 布局拖拽帧预算闸门：统一协调面板/分屏拖拽期间的 body.resizing 状态、
// 延迟 ResizeObserver 回调与拖拽结束后的单次批处理收口。

let resizeDepth = 0;
const endListeners = new Set();
const pendingAfterResize = new Set();

export function isLayoutResizing() {
  return resizeDepth > 0
    || Boolean(typeof document !== 'undefined' && document?.body?.classList?.contains?.('resizing'));
}

export function beginLayoutResize() {
  resizeDepth += 1;
  if (typeof document !== 'undefined') {
    document?.body?.classList?.add?.('resizing');
  }
}

export function endLayoutResize() {
  const prevDepth = resizeDepth;
  if (resizeDepth > 0) resizeDepth -= 1;
  if (resizeDepth > 0) return;

  const hasBodyClass = Boolean(
    typeof document !== 'undefined' && document?.body?.classList?.contains?.('resizing'),
  );
  if (typeof document !== 'undefined') {
    document?.body?.classList?.remove?.('resizing');
  }

  const wasResizing = prevDepth > 0 || hasBodyClass;
  if (!wasResizing && pendingAfterResize.size === 0) return;

  const listeners = wasResizing ? [...endListeners] : [];
  const queued = [...pendingAfterResize];
  pendingAfterResize.clear();

  for (const fn of listeners) {
    try {
      fn();
    } catch { /* ignore */ }
  }
  for (const fn of queued) {
    try {
      fn();
    } catch { /* ignore */ }
  }

  if (wasResizing && typeof document !== 'undefined' && typeof document.dispatchEvent === 'function') {
    try {
      const ev = typeof Event === 'function' ? new Event('nebula:resize-end') : { type: 'nebula:resize-end' };
      document.dispatchEvent(ev);
    } catch { /* ignore */ }
  }
}

export function onLayoutResizeEnd(fn) {
  if (typeof fn !== 'function') return () => {};
  endListeners.add(fn);
  return () => { endListeners.delete(fn); };
}

export function scheduleAfterResize(fn) {
  if (typeof fn !== 'function') return;
  if (isLayoutResizing()) {
    pendingAfterResize.add(fn);
    return;
  }
  fn();
}
