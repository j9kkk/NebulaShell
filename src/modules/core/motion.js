// 共享动效原语（Wave A0）：减弱动态检测、CSS Grid 折展、安全退场过渡、分段滑块同步。

const pendingExits = new WeakMap();
const segStates = new WeakMap();
const EXIT_FALLBACK_MS = 260;

function setCssVar(el, name, value) {
  if (!el?.style) return;
  if (typeof el.style.setProperty === 'function') el.style.setProperty(name, value);
  else el.style[name] = value;
}

/// 检测系统「减弱动态效果」偏好（VM / 无 matchMedia 环境下安全返回 false）。
export function prefersReducedMotion() {
  try {
    return typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches === true;
  } catch {
    return false;
  }
}

/// 切换 `.nb-fold` 折展态：同步维护 data-open、inert 与 hidden / .hidden，兼容既有单测布尔断言。
export function setFoldOpen(el, open, { useHiddenClass = false } = {}) {
  if (!el) return;
  const isOpen = !!open;
  if (el.dataset) el.dataset.open = isOpen ? 'true' : 'false';
  else el.setAttribute?.('data-open', isOpen ? 'true' : 'false');
  el.inert = !isOpen;
  if (useHiddenClass) el.classList?.toggle('hidden', !isOpen);
  else el.hidden = !isOpen;
}

/// 取消元素上尚未完成的退出过渡（例如退场期间重新打开同一弹窗/浮层）。
export function cancelExitTransition(el, closingClass = 'is-closing') {
  if (!el) return false;
  const entry = pendingExits.get(el);
  if (entry) {
    entry.cancelled = true;
    if (entry.timer != null) { clearTimeout(entry.timer); entry.timer = null; }
    pendingExits.delete(el);
    if (entry.closingClass) el.classList?.remove(entry.closingClass);
    return true;
  }
  if (closingClass && el.classList?.contains?.(closingClass)) el.classList.remove(closingClass);
  return false;
}

/// 驱动元素平滑退场并在动画结束后回调 onDone：
/// - 减弱动态、Node VM（无 getAnimations）或无运行中动画时同步立即回调；
/// - 真实浏览器有运行中动画时等待 finished（含 260ms 安全超时兜底）。
export function runExitTransition(el, closingClass = 'is-closing', onDone) {
  let cls = closingClass;
  let done = onDone;
  if (typeof cls === 'function') { done = cls; cls = 'is-closing'; }
  if (!el) { done?.(); return; }
  cancelExitTransition(el, cls);
  const finishNow = () => { if (cls) el.classList?.remove(cls); done?.(); };
  if (prefersReducedMotion() || typeof el.getAnimations !== 'function') { finishNow(); return; }
  if (cls) el.classList?.add(cls);
  let anims = [];
  try {
    anims = (el.getAnimations({ subtree: true }) || []).filter((a) => a && a.playState !== 'finished');
  } catch { anims = []; }
  if (!anims.length) { finishNow(); return; }
  const entry = { closingClass: cls, timer: null, cancelled: false, settled: false };
  pendingExits.set(el, entry);
  const settle = () => {
    if (entry.cancelled || entry.settled) return;
    entry.settled = true;
    if (entry.timer != null) { clearTimeout(entry.timer); entry.timer = null; }
    if (pendingExits.get(el) === entry) pendingExits.delete(el);
    if (cls) el.classList?.remove(cls);
    done?.();
  };
  entry.timer = setTimeout(settle, EXIT_FALLBACK_MS);
  Promise.allSettled(anims.map((a) => Promise.resolve(a.finished))).then(settle);
}

function measureSegRect(groupEl, activeEl) {
  const w = typeof activeEl.offsetWidth === 'number'
    ? activeEl.offsetWidth : (activeEl.getBoundingClientRect?.().width || 0);
  if (w <= 0) return { x: 0, w: 0 };
  if (typeof activeEl.offsetLeft === 'number' && (!activeEl.offsetParent || activeEl.offsetParent === groupEl)) {
    return { x: activeEl.offsetLeft, w };
  }
  const r = activeEl.getBoundingClientRect?.();
  const gr = groupEl.getBoundingClientRect?.();
  if (r && gr) return { x: r.left - gr.left + (groupEl.scrollLeft || 0), w: r.width || w };
  return { x: Number(activeEl.offsetLeft) || 0, w };
}

function ensureSegThumb(groupEl, state) {
  let thumb = state.thumb;
  if (thumb && (thumb.parentElement === groupEl || thumb.parentNode === groupEl)) return thumb;
  thumb = [...(groupEl.children || [])].find((c) => c?.classList?.contains?.('nb-seg-thumb')) || null;
  if (!thumb) {
    const doc = groupEl.ownerDocument || (typeof document !== 'undefined' ? document : null);
    if (!doc) return null;
    thumb = doc.createElement('span');
    thumb.className = 'nb-seg-thumb';
    thumb.setAttribute?.('aria-hidden', 'true');
    if (typeof groupEl.insertBefore === 'function' && groupEl.firstChild) groupEl.insertBefore(thumb, groupEl.firstChild);
    else groupEl.appendChild?.(thumb);
  }
  state.thumb = thumb;
  state.ready = false;
  return thumb;
}

/// 同步分段控件滑动胶囊滑块位置（供 Batch C 监控排序/范围与右侧面板页签复用）。
export function syncSegmentedThumb(groupEl, activeEl) {
  if (!groupEl) return null;
  groupEl.classList?.add('nb-seg-group');
  let state = segStates.get(groupEl);
  if (!state) {
    state = { thumb: null, activeEl: null, ready: false, ro: null, raf: null };
    segStates.set(groupEl, state);
  }
  const thumb = ensureSegThumb(groupEl, state);
  if (!thumb) return null;
  if (!state.ro && typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(() => { if (state.activeEl) syncSegmentedThumb(groupEl, state.activeEl); });
    try { ro.observe(groupEl); state.ro = ro; } catch { /* ignore */ }
  }
  state.activeEl = activeEl || null;
  if (state.raf != null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(state.raf);
    state.raf = null;
  }
  const rect = activeEl ? measureSegRect(groupEl, activeEl) : { x: 0, w: 0 };
  if (rect.w <= 0) {
    setCssVar(thumb, '--seg-o', '0');
    state.ready = false;
    groupEl.removeAttribute?.('data-seg');
    return thumb;
  }
  setCssVar(thumb, '--seg-x', `${rect.x}px`);
  setCssVar(thumb, '--seg-w', `${rect.w}px`);
  setCssVar(thumb, '--seg-o', '1');
  if (!state.ready) {
    state.ready = true;
    const markReady = () => { state.raf = null; if (state.ready && state.activeEl) groupEl.setAttribute?.('data-seg', 'ready'); };
    if (typeof requestAnimationFrame === 'function' && !prefersReducedMotion()) {
      void thumb.offsetWidth;
      state.raf = requestAnimationFrame(markReady);
    } else markReady();
  }
  return thumb;
}

if (typeof globalThis !== 'undefined') {
  globalThis[Symbol.for('nebula.motion')] = { runExitTransition, cancelExitTransition };
}
