// 共享动效原语（Wave A0）：减弱动态检测、合成层折展揭示、安全退场过渡、分段滑块同步。
import { isLayoutResizing } from './resize-gate.js';

const pendingExits = new WeakMap();
const foldEnterCleanups = new WeakMap();
const smoothDetailsStates = new WeakMap();
const segStates = new WeakMap();
const dirtySegGroups = new Set();
let segResizeListenerBound = false;
let segFlushRaf = null;
const EXIT_FALLBACK_MS = 160;
const FOLD_ENTER_FALLBACK_MS = 180;

/// 统一判断弹窗/菜单/浮层是否处于逻辑打开态（排除已卸载、隐藏、退场中）。
export function isSurfaceOpen(el) {
  return !!el
    && el.isConnected !== false
    && !el.hidden
    && !el.classList?.contains('hidden')
    && !el.classList?.contains('is-closing')
    && !el._closing;
}

function setCssVar(el, name, value) {
  if (!el?.style) return;
  if (typeof el.style.setProperty === 'function') el.style.setProperty(name, value);
  else el.style[name] = value;
}

function setDataAttr(el, key, value) {
  if (!el) return;
  if (el.dataset) el.dataset[key] = value;
  else el.setAttribute?.(`data-${key}`, value);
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

function clearFoldEntering(el) {
  const prev = foldEnterCleanups.get(el);
  if (prev) {
    foldEnterCleanups.delete(el);
    prev();
  }
  el.classList?.remove('nb-fold-entering');
}

/// 切换 `.nb-fold` 折展态：同步维护 data-open、inert 与 hidden / .hidden，兼容既有单测布尔断言；
/// 仅在已连接且支持 Web Animations 的真实浏览器由关闭切向展开（false → true）时挂瞬态 `.nb-fold-entering` 做纯合成层揭示。
export function setFoldOpen(el, open, { useHiddenClass = false } = {}) {
  if (!el) return;
  const prevOpen = el.dataset ? el.dataset.open : el.getAttribute?.('data-open');
  const isOpen = !!open;
  if (el.dataset) el.dataset.open = isOpen ? 'true' : 'false';
  else el.setAttribute?.('data-open', isOpen ? 'true' : 'false');
  el.inert = !isOpen;
  if (useHiddenClass) el.classList?.toggle('hidden', !isOpen);
  else el.hidden = !isOpen;

  clearFoldEntering(el);

  if (
    prevOpen === 'false'
    && isOpen
    && el.isConnected !== false
    && !prefersReducedMotion()
    && typeof el.getAnimations === 'function'
  ) {
    el.classList?.add('nb-fold-entering');
    let timer = null;
    const onAnimEnd = (ev) => {
      if (ev?.animationName !== 'nb-fold-in') return;
      if (ev.target && ev.target !== el && ev.target.parentElement !== el && ev.target.parentNode !== el) return;
      cleanup();
    };
    const cleanup = () => {
      if (timer != null) { clearTimeout(timer); timer = null; }
      el.removeEventListener?.('animationend', onAnimEnd);
      if (foldEnterCleanups.get(el) === cleanup) foldEnterCleanups.delete(el);
      el.classList?.remove('nb-fold-entering');
    };
    foldEnterCleanups.set(el, cleanup);
    el.addEventListener?.('animationend', onAnimEnd);
    timer = setTimeout(cleanup, FOLD_ENTER_FALLBACK_MS);
  }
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
/// - 仅采集 opts.targets 自身动画（subtree: false），排除 CSSTransition 与无限循环动画；
/// - 真实浏览器有运行中动画时等待 finished（含 160ms 安全超时兜底）。
export function runExitTransition(el, closingClass = 'is-closing', onDone, opts = {}) {
  let cls = closingClass;
  let done = onDone;
  let options = opts;
  if (typeof cls === 'function') {
    options = (typeof done === 'object' && done) ? done : {};
    done = cls;
    cls = 'is-closing';
  }
  if (!el) { done?.(); return; }
  cancelExitTransition(el, cls);
  const finishNow = () => { if (cls) el.classList?.remove(cls); done?.(); };
  if (prefersReducedMotion()) { finishNow(); return; }
  const targets = Array.isArray(options?.targets) && options.targets.length
    ? options.targets.filter(Boolean)
    : [el];
  if (!targets.some((t) => typeof t?.getAnimations === 'function')) { finishNow(); return; }
  if (cls) el.classList?.add(cls);
  const TransitionCtor = typeof globalThis !== 'undefined' ? globalThis.CSSTransition : undefined;
  const AnimCtor = typeof globalThis !== 'undefined' ? globalThis.CSSAnimation : undefined;
  const collected = [];
  for (const target of targets) {
    if (typeof target?.getAnimations !== 'function') continue;
    let list = [];
    try { list = target.getAnimations({ subtree: false }) || []; } catch { list = []; }
    for (const a of list) {
      if (!a || a.playState === 'finished') continue;
      if (typeof TransitionCtor === 'function' && a instanceof TransitionCtor) continue;
      const timing = a.effect?.getTiming?.();
      if (timing && timing.iterations === Infinity) continue;
      collected.push(a);
    }
  }
  const cssAnims = typeof AnimCtor === 'function'
    ? collected.filter((a) => a instanceof AnimCtor)
    : [];
  const anims = cssAnims.length ? cssAnims : collected;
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
  if (r && gr) return { x: Math.round(r.left - gr.left + (groupEl.scrollLeft || 0)), w: Math.round(r.width || w) };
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
    setDataAttr(thumb, 'visible', 'false');
    if (typeof groupEl.insertBefore === 'function' && groupEl.firstChild) groupEl.insertBefore(thumb, groupEl.firstChild);
    else groupEl.appendChild?.(thumb);
  }
  state.thumb = thumb;
  state.ready = false;
  return thumb;
}

function flushDirtySegGroups() {
  segFlushRaf = null;
  const batch = [...dirtySegGroups];
  dirtySegGroups.clear();
  for (const group of batch) {
    const st = segStates.get(group);
    if (!st || !st.dirty) continue;
    st.dirty = false;
    if (st.activeEl && group.isConnected !== false) syncSegmentedThumb(group, st.activeEl);
  }
}

function onSegResizeEnd() {
  segResizeListenerBound = false;
  if (typeof document !== 'undefined') document.removeEventListener?.('nebula:resize-end', onSegResizeEnd);
  if (!dirtySegGroups.size) return;
  if (typeof requestAnimationFrame === 'function') {
    if (segFlushRaf != null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(segFlushRaf);
    segFlushRaf = requestAnimationFrame(flushDirtySegGroups);
  } else {
    flushDirtySegGroups();
  }
}

function deferSegSync(groupEl, state) {
  state.dirty = true;
  dirtySegGroups.add(groupEl);
  if (!segResizeListenerBound && typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    segResizeListenerBound = true;
    document.addEventListener('nebula:resize-end', onSegResizeEnd, { once: true });
  }
}

/// 同步分段控件滑动胶囊滑块位置（供 Batch C 监控排序/范围与右侧面板页签复用）。
export function syncSegmentedThumb(groupEl, activeEl) {
  if (!groupEl) return null;
  groupEl.classList?.add('nb-seg-group');
  let state = segStates.get(groupEl);
  if (!state) {
    state = { thumb: null, activeEl: null, ready: false, ro: null, raf: null, dirty: false };
    segStates.set(groupEl, state);
  }
  state.dirty = false;
  dirtySegGroups.delete(groupEl);
  const thumb = ensureSegThumb(groupEl, state);
  if (!thumb) return null;
  if (!state.ro && typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(() => {
      if (!state.activeEl) return;
      if (isLayoutResizing()) {
        deferSegSync(groupEl, state);
        return;
      }
      syncSegmentedThumb(groupEl, state.activeEl);
    });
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
    setDataAttr(thumb, 'visible', 'false');
    state.ready = false;
    groupEl.removeAttribute?.('data-seg');
    return thumb;
  }
  setCssVar(thumb, '--seg-x', `${rect.x}px`);
  setCssVar(thumb, '--seg-w', `${rect.w}px`);
  setCssVar(thumb, '--seg-o', '1');
  setDataAttr(thumb, 'visible', 'true');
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

/// 增强原生 `<details>` 的折展同步（纯合成层揭示）：
/// - WeakMap 幂等防重绑，将非 `<summary>` 子节点包入 `.nb-fold > .nb-fold-inner`；
/// - 点击 `<summary>` 同步切换 `details.open` 并经 `setFoldOpen` 同步状态与进入揭示；
/// - 监听原生 `toggle` 事件，保持代码直接改 `details.open` 时的状态同步。
export function bindSmoothDetails(detailsEl) {
  if (!detailsEl) return null;
  if (smoothDetailsStates.has(detailsEl)) return smoothDetailsStates.get(detailsEl);
  const doc = detailsEl.ownerDocument || (typeof document !== 'undefined' ? document : null);
  const summary = [...(detailsEl.children || [])].find((c) => String(c?.tagName || '').toUpperCase() === 'SUMMARY')
    || detailsEl.querySelector?.('summary')
    || null;
  if (!doc || !summary) return null;

  detailsEl.classList?.add('nb-fold-details');
  let fold = [...(detailsEl.children || [])].find((c) => c?.classList?.contains?.('nb-fold')) || null;
  if (!fold) {
    fold = doc.createElement('div');
    fold.className = 'nb-fold';
    const inner = doc.createElement('div');
    inner.className = 'nb-fold-inner';
    const nodes = detailsEl.childNodes ? [...detailsEl.childNodes] : [...(detailsEl.children || [])];
    for (const node of nodes) {
      if (node === summary || node === fold) continue;
      inner.appendChild(node);
    }
    fold.appendChild(inner);
    detailsEl.appendChild(fold);
  }

  let destroyed = false;

  const sync = () => {
    if (destroyed) return;
    const nextOpen = !!detailsEl.open;
    const curOpen = fold.dataset ? fold.dataset.open : fold.getAttribute?.('data-open');
    if (curOpen === (nextOpen ? 'true' : 'false') && fold.hidden === !nextOpen && fold.inert === !nextOpen) return;
    setFoldOpen(fold, nextOpen);
  };

  const onSummaryClick = (ev) => {
    if (destroyed) return;
    ev?.preventDefault?.();
    const nextOpen = !detailsEl.open;
    detailsEl.open = nextOpen;
    setFoldOpen(fold, nextOpen);
  };

  const onToggle = () => {
    sync();
  };

  setFoldOpen(fold, !!detailsEl.open);
  summary.addEventListener?.('click', onSummaryClick);
  detailsEl.addEventListener?.('toggle', onToggle);

  const destroy = () => {
    if (destroyed) return;
    destroyed = true;
    clearFoldEntering(fold);
    summary.removeEventListener?.('click', onSummaryClick);
    detailsEl.removeEventListener?.('toggle', onToggle);
    smoothDetailsStates.delete(detailsEl);
  };

  const controller = { fold, sync, destroy };
  smoothDetailsStates.set(detailsEl, controller);
  return controller;
}

if (typeof globalThis !== 'undefined') {
  globalThis[Symbol.for('nebula.motion')] = { runExitTransition, cancelExitTransition, isSurfaceOpen, bindSmoothDetails };
}
