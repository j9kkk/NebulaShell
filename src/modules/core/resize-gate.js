// 布局帧预算闸门：解耦拖拽态（dragDepth / body.resizing）与面板开关过渡态
// （transitionDepth / body.panel-transitioning），在任一布局动画期间延迟
// ResizeObserver 回调，并在全部布局变动落定后单次批处理收口与派发 nebula:resize-end。

const PANEL_TRANSITION_TIMEOUT_MS = 360;

let dragDepth = 0;
let transitionDepth = 0;
let pendingCycleEnd = false;
const endListeners = new Set();
const pendingAfterResize = new Set();
const panelTransitions = new WeakMap();

export function isLayoutResizing() {
  return dragDepth > 0
    || transitionDepth > 0
    || Boolean(
      typeof document !== 'undefined'
      && (document?.body?.classList?.contains?.('resizing')
        || document?.body?.classList?.contains?.('panel-transitioning')),
    );
}

export function beginLayoutResize() {
  dragDepth += 1;
  if (typeof document !== 'undefined') {
    document?.body?.classList?.add?.('resizing');
  }
}

export function beginLayoutTransition() {
  transitionDepth += 1;
  if (typeof document !== 'undefined') {
    document?.body?.classList?.add?.('panel-transitioning');
  }
}

function tryFlushLayoutEnd(wasActiveNow) {
  if (wasActiveNow) pendingCycleEnd = true;
  if (dragDepth > 0 || transitionDepth > 0) return;
  if (isLayoutResizing()) return;

  const shouldNotify = pendingCycleEnd;
  pendingCycleEnd = false;
  if (!shouldNotify && pendingAfterResize.size === 0) return;

  const listeners = shouldNotify ? [...endListeners] : [];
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

  if (shouldNotify && typeof document !== 'undefined' && typeof document.dispatchEvent === 'function') {
    try {
      const ev = typeof Event === 'function' ? new Event('nebula:resize-end') : { type: 'nebula:resize-end' };
      document.dispatchEvent(ev);
    } catch { /* ignore */ }
  }
}

export function endLayoutResize() {
  const prevDepth = dragDepth;
  if (dragDepth > 0) dragDepth -= 1;
  if (dragDepth > 0) return;

  const hasBodyClass = Boolean(
    typeof document !== 'undefined' && document?.body?.classList?.contains?.('resizing'),
  );
  if (typeof document !== 'undefined') {
    document?.body?.classList?.remove?.('resizing');
  }

  tryFlushLayoutEnd(prevDepth > 0 || hasBodyClass);
}

export function endLayoutTransition() {
  const prevDepth = transitionDepth;
  if (transitionDepth > 0) transitionDepth -= 1;
  if (transitionDepth > 0) return;

  const hasBodyClass = Boolean(
    typeof document !== 'undefined' && document?.body?.classList?.contains?.('panel-transitioning'),
  );
  if (typeof document !== 'undefined') {
    document?.body?.classList?.remove?.('panel-transitioning');
  }

  tryFlushLayoutEnd(prevDepth > 0 || hasBodyClass);
}

function defaultReducedMotion() {
  try {
    return typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches === true;
  } catch {
    return false;
  }
}

export function hasPendingPanelTransition(panelEl) {
  return Boolean(panelEl && panelTransitions.has(panelEl));
}

export function cancelPanelLayoutTransition(panelEl) {
  if (!panelEl) return false;
  const prev = panelTransitions.get(panelEl);
  if (!prev) return false;
  panelTransitions.delete(panelEl);
  prev.active = false;
  if (prev.timer != null) {
    clearTimeout(prev.timer);
    prev.timer = null;
  }
  panelEl.removeEventListener?.('transitionend', prev.onEnd);
  endLayoutTransition();
  return true;
}

/// 停靠态面板宽度过渡闸门：
/// - 减弱动态或无 getAnimations 的 Node VM 环境同步执行 onSettled（零定时器残留）；
/// - 真实浏览器下取消同面板旧句柄（无计数泄漏），等待自身 width transitionend + 360ms 超时兜底后单次收口。
export function runPanelLayoutTransition(panelEl, onSettled, opts = {}) {
  const reduced = opts.reducedMotion !== undefined ? Boolean(opts.reducedMotion) : defaultReducedMotion();
  const canAnimate = Boolean(panelEl && !reduced && typeof panelEl.getAnimations === 'function');
  if (!canAnimate) {
    cancelPanelLayoutTransition(panelEl);
    onSettled?.();
    return false;
  }

  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : PANEL_TRANSITION_TIMEOUT_MS;
  beginLayoutTransition();
  cancelPanelLayoutTransition(panelEl);

  const entry = {
    active: true,
    timer: null,
    onEnd: null,
  };
  const settle = () => {
    if (!entry.active) return;
    entry.active = false;
    if (panelTransitions.get(panelEl) === entry) {
      panelTransitions.delete(panelEl);
    }
    if (entry.timer != null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    panelEl.removeEventListener?.('transitionend', entry.onEnd);
    endLayoutTransition();
    onSettled?.();
  };
  entry.onEnd = (ev) => {
    if (!ev || ev.target !== panelEl || ev.propertyName !== 'width') return;
    settle();
  };
  panelTransitions.set(panelEl, entry);
  panelEl.addEventListener?.('transitionend', entry.onEnd);
  entry.timer = setTimeout(settle, timeoutMs);
  return true;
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
