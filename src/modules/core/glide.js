// 单滑块悬停/键盘高亮原语（Wave A0 / A2）：为菜单与列表提供平滑跟随底色滑块。
import { prefersReducedMotion } from './motion.js';
import { isLayoutResizing } from './resize-gate.js';

const controllers = new WeakMap();
const dirtyGlideControllers = new Set();
let glideResizeListenerBound = false;
let glideFlushRaf = null;
const NOOP = Object.freeze({ moveTo() {}, hide() {}, sync() {}, currentItem() { return null; }, destroy() {} });

function isResizing() {
  return isLayoutResizing();
}

function flushDirtyGlides() {
  glideFlushRaf = null;
  const batch = [...dirtyGlideControllers];
  dirtyGlideControllers.clear();
  for (const flush of batch) flush();
}

function onGlideResizeEnd() {
  glideResizeListenerBound = false;
  if (typeof document !== 'undefined') document.removeEventListener?.('nebula:resize-end', onGlideResizeEnd);
  if (!dirtyGlideControllers.size) return;
  if (typeof requestAnimationFrame === 'function') {
    if (glideFlushRaf != null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(glideFlushRaf);
    glideFlushRaf = requestAnimationFrame(flushDirtyGlides);
  } else {
    flushDirtyGlides();
  }
}

function deferGlideFlush(flushFn) {
  dirtyGlideControllers.add(flushFn);
  if (!glideResizeListenerBound && typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    glideResizeListenerBound = true;
    document.addEventListener('nebula:resize-end', onGlideResizeEnd, { once: true });
  }
}

function setVar(el, name, value) {
  if (!el?.style) return;
  if (typeof el.style.setProperty === 'function') el.style.setProperty(name, value);
  else el.style[name] = value;
}

function setData(el, key, value) {
  if (!el) return;
  if (el.dataset) el.dataset[key] = value;
  else el.setAttribute?.(`data-${key}`, value);
}

function measureItem(container, item) {
  if (typeof item.offsetTop === 'number' && typeof item.offsetHeight === 'number' && item.offsetHeight > 0
    && (!item.offsetParent || item.offsetParent === container)) {
    return { y: item.offsetTop, h: item.offsetHeight };
  }
  const ir = item.getBoundingClientRect?.();
  const hr = container.getBoundingClientRect?.();
  if (ir && hr) return { y: Math.round(ir.top - hr.top + (container.scrollTop || 0)), h: Math.round(ir.height || item.offsetHeight || 0) };
  return { y: Number(item.offsetTop) || 0, h: Number(item.offsetHeight) || 0 };
}

/// 在列表/菜单容器上绑定单个非 `<button>` `aria-hidden="true"` 滑块高亮层。
/// WeakMap 防重绑、首入瞬移不飞入、子项重建自动恢复、排除编辑行、resizing 期间延迟量测、ResizeObserver 自动复算。
export function bindGlideHighlight(container, {
  itemSelector, activeSelector = null, excludeSelector = null, layerClass = 'nb-glide-layer',
  insetX = 0, trackFocus = true, trackHover = true, hideOnLeave = true, instantHover,
} = {}) {
  if (!container) return NOOP;
  if (controllers.has(container)) return controllers.get(container);
  container.classList?.add('nb-glide-host');
  const useInstantHover = instantHover ?? (container.id === 'rp-mon-menu');

  let layer = null, visible = false, rafId = null, destroyed = false, pointerInside = false;
  let lastItem = null, lastY = null, lastH = null, lastMode = null;
  let dirty = false, pendingItem = null, pendingOpts = null, pendingSyncOpts = null;
  let ro = null;

  const cancelRaf = () => {
    if (rafId != null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
    rafId = null;
  };
  const attached = (el) => !!el && (el.parentElement === container || el.parentNode === container);

  const isExcluded = (target) => {
    if (!excludeSelector || !target) return false;
    const hit = typeof target.closest === 'function'
      ? target.closest(excludeSelector)
      : (target.matches?.(excludeSelector) ? target : null);
    if (!hit) return false;
    return typeof container.contains !== 'function' || container.contains(hit);
  };

  const ensureLayer = () => {
    if (attached(layer)) return layer;
    layer = [...(container.children || [])].find((c) => c?.classList?.contains?.('nb-glide-layer')) || null;
    if (!layer) {
      const doc = container.ownerDocument || (typeof document !== 'undefined' ? document : null);
      if (!doc) return null;
      layer = doc.createElement('div');
      layer.className = layerClass.includes('nb-glide-layer') ? layerClass : `nb-glide-layer ${layerClass}`;
      layer.setAttribute?.('aria-hidden', 'true');
      setData(layer, 'ready', 'false');
      setData(layer, 'visible', 'false');
      if (insetX) setVar(layer, '--glide-x', `${insetX}px`);
      if (typeof container.insertBefore === 'function' && container.firstChild) container.insertBefore(layer, container.firstChild);
      else container.appendChild?.(layer);
      visible = false; lastItem = null;
    }
    return layer;
  };

  const matchItem = (target) => {
    if (!itemSelector || !target) return null;
    const item = typeof target.closest === 'function' ? target.closest(itemSelector)
      : (target.matches?.(itemSelector) ? target : null);
    if (!item || (typeof container.contains === 'function' && !container.contains(item))) return null;
    const host = typeof item.closest === 'function' ? item.closest('.nb-glide-host') : null;
    return host && host !== container ? null : item;
  };

  const hide = () => {
    cancelRaf();
    visible = false;
    lastItem = lastY = lastH = lastMode = null;
    pendingItem = pendingOpts = null;
    if (attached(layer)) { setVar(layer, '--glide-o', '0'); setData(layer, 'ready', 'false'); setData(layer, 'visible', 'false'); }
  };

  const flushResize = () => {
    if (destroyed || !dirty) return;
    dirty = false;
    if (container.isConnected === false) {
      pendingItem = pendingOpts = pendingSyncOpts = null;
      return;
    }
    if (pendingItem) {
      const item = pendingItem;
      const opts = pendingOpts;
      pendingItem = pendingOpts = null;
      moveTo(item, { ...opts, fromPointer: false, instant: true });
      return;
    }
    if (pendingSyncOpts) {
      const opts = pendingSyncOpts;
      pendingSyncOpts = null;
      sync({ ...opts, instant: true });
      return;
    }
    if (visible && lastItem && (typeof container.contains !== 'function' || container.contains(lastItem)) && !isExcluded(lastItem)) {
      moveTo(lastItem, { instant: true, mode: lastMode });
    } else if (activeSelector) {
      sync({ instant: true });
    }
  };

  const moveTo = (itemEl, opts = {}) => {
    if (destroyed) return;
    if (!itemEl || isExcluded(itemEl) || (typeof container.contains === 'function' && !container.contains(itemEl))) { hide(); return; }
    if (isResizing()) {
      cancelRaf();
      pendingItem = itemEl;
      pendingOpts = opts;
      pendingSyncOpts = null;
      dirty = true;
      deferGlideFlush(flushResize);
      return;
    }
    dirty = false;
    pendingItem = pendingOpts = pendingSyncOpts = null;
    dirtyGlideControllers.delete(flushResize);
    const mode = opts.mode || (activeSelector && itemEl.matches?.(activeSelector) ? 'active' : 'hover');
    // 仅对重复指针悬停事件（同行子元素 pointerover/mouseover）提前短路，避免无意义布局读取；
    // 显式 sync() / moveTo() 始终重新量测，保证当前行位移后滑块坐标同步更新。
    if (opts.fromPointer && visible && attached(layer) && lastItem === itemEl && lastMode === mode) {
      if (opts.pointerSnap) {
        cancelRaf();
        setData(layer, 'ready', 'false');
      }
      return;
    }
    const el = ensureLayer();
    if (!el) return;
    const { y, h } = measureItem(container, itemEl);
    if (h <= 0) { hide(); return; }
    if (visible && lastItem === itemEl && lastY === y && lastH === h && lastMode === mode && !opts.pointerSnap && !opts.instant) return;
    const pointerSnap = !!opts.pointerSnap;
    const snap = !visible || !!opts.instant || pointerSnap || prefersReducedMotion();
    lastItem = itemEl; lastY = y; lastH = h; lastMode = mode;
    setData(el, 'mode', mode);
    if (pointerSnap) {
      // 弹出式菜单指针悬停 0ms 锁定跟手：取消首帧排队 rAF、保持 data-ready="false" 免 transform 滞后，零强制重排。
      cancelRaf();
      setData(el, 'ready', 'false');
      setVar(el, '--glide-y', `${y}px`); setVar(el, '--glide-h', `${h}px`);
      setData(el, 'visible', 'true');
      setVar(el, '--glide-o', '1');
      visible = true;
    } else if (snap) {
      cancelRaf();
      setData(el, 'ready', 'false');
      setVar(el, '--glide-y', `${y}px`); setVar(el, '--glide-h', `${h}px`);
      if (typeof requestAnimationFrame === 'function' && !prefersReducedMotion()) {
        void el.offsetHeight;
        setData(el, 'visible', 'true');
        setVar(el, '--glide-o', '1');
        visible = true;
        rafId = requestAnimationFrame(() => { rafId = null; if (!destroyed && visible && layer === el) setData(el, 'ready', 'true'); });
      } else {
        setData(el, 'visible', 'true');
        setVar(el, '--glide-o', '1');
        visible = true;
        setData(el, 'ready', 'true');
      }
    } else {
      cancelRaf();
      setData(el, 'visible', 'true');
      setData(el, 'ready', 'true');
      setVar(el, '--glide-y', `${y}px`); setVar(el, '--glide-h', `${h}px`); setVar(el, '--glide-o', '1');
    }
  };

  const sync = (opts = {}) => {
    if (destroyed) return;
    if (isResizing()) {
      cancelRaf();
      pendingSyncOpts = opts;
      pendingItem = pendingOpts = null;
      dirty = true;
      deferGlideFlush(flushResize);
      return;
    }
    ensureLayer();
    let target = activeSelector ? container.querySelector?.(activeSelector) : null;
    if (!target && trackFocus && typeof document !== 'undefined' && document.activeElement) target = matchItem(document.activeElement);
    if (target && !isExcluded(target)) moveTo(target, opts);
    else hide();
  };

  const fallbackOrHide = () => {
    if (!hideOnLeave) return;
    const active = activeSelector ? container.querySelector?.(activeSelector) : null;
    if (active && !isExcluded(active)) moveTo(active, { mode: 'active' });
    else hide();
  };

  const onPointerEnter = (e) => {
    pointerInside = true;
    if (isExcluded(e.target)) { hide(); return; }
    const item = matchItem(e.target);
    if (!item) return;
    if (isExcluded(item)) { hide(); return; }
    moveTo(item, useInstantHover ? { pointerSnap: true, fromPointer: true } : { fromPointer: true });
  };
  const onPointerLeave = () => {
    pointerInside = false;
    fallbackOrHide();
  };
  const onFocusIn = (e) => {
    if (isExcluded(e.target)) { hide(); return; }
    const item = matchItem(e.target);
    if (!item) return;
    if (isExcluded(item)) { hide(); return; }
    moveTo(item);
  };
  const onFocusOut = (e) => {
    if (!hideOnLeave) return;
    // 悬停在容器内主动 blur() 旧焦点项时 relatedTarget 为 null，不得误隐藏当前悬停滑块；
    // 若焦点明确移往容器外控件（如菜单顶部搜索框，relatedTarget 非空），仍正常收起行高亮。
    if (pointerInside && !e.relatedTarget) return;
    if (e.relatedTarget && typeof container.contains === 'function' && container.contains(e.relatedTarget)) return;
    fallbackOrHide();
  };

  const listeners = [
    ...(trackHover ? [['pointerover', onPointerEnter], ['mouseover', onPointerEnter], ['pointerleave', onPointerLeave], ['mouseleave', onPointerLeave]] : []),
    ...(trackFocus ? [['focusin', onFocusIn], ['focusout', onFocusOut]] : []),
  ];
  for (const [type, fn] of listeners) container.addEventListener?.(type, fn);
  ensureLayer();

  if (typeof ResizeObserver === 'function') {
    ro = new ResizeObserver(() => {
      if (destroyed) return;
      if (!visible && !activeSelector) return;
      if (isResizing()) {
        cancelRaf();
        dirty = true;
        deferGlideFlush(flushResize);
        return;
      }
      if (visible && lastItem && (typeof container.contains !== 'function' || container.contains(lastItem)) && !isExcluded(lastItem)) {
        moveTo(lastItem, { instant: true, mode: lastMode });
      } else if (activeSelector) {
        sync({ instant: true });
      }
    });
    try { ro.observe(container); } catch { ro = null; }
  }

  const destroy = () => {
    if (destroyed) return;
    destroyed = true;
    pointerInside = false;
    cancelRaf();
    dirty = false;
    pendingItem = pendingOpts = pendingSyncOpts = null;
    dirtyGlideControllers.delete(flushResize);
    if (ro) {
      try { ro.disconnect(); } catch { /* ignore */ }
      ro = null;
    }
    for (const [type, fn] of listeners) container.removeEventListener?.(type, fn);
    layer?.remove?.();
    layer = null; visible = false; lastItem = null;
    container.classList?.remove('nb-glide-host');
    controllers.delete(container);
  };

  const currentItem = () => (visible && attached(layer) ? lastItem : null);
  const controller = { moveTo, hide, sync, currentItem, destroy };
  controllers.set(container, controller);
  return controller;
}
