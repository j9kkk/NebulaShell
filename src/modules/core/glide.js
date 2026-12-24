// 单滑块悬停/键盘高亮原语（Wave A0 / A2）：为菜单与列表提供平滑跟随底色滑块。
import { prefersReducedMotion } from './motion.js';

const controllers = new WeakMap();
const NOOP = Object.freeze({ moveTo() {}, hide() {}, sync() {}, destroy() {} });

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
  if (ir && hr) return { y: ir.top - hr.top + (container.scrollTop || 0), h: ir.height || item.offsetHeight || 0 };
  return { y: Number(item.offsetTop) || 0, h: Number(item.offsetHeight) || 0 };
}

/// 在列表/菜单容器上绑定单个非 `<button>` `aria-hidden="true"` 滑块高亮层。
/// WeakMap 防重绑、首入瞬移不飞入、子项重建自动恢复。
export function bindGlideHighlight(container, {
  itemSelector, activeSelector = null, layerClass = 'nb-glide-layer',
  insetX = 0, trackFocus = true, trackHover = true, hideOnLeave = true,
} = {}) {
  if (!container) return NOOP;
  if (controllers.has(container)) return controllers.get(container);
  container.classList?.add('nb-glide-host');

  let layer = null, visible = false, rafId = null, destroyed = false;
  let lastItem = null, lastY = null, lastH = null, lastMode = null;

  const cancelRaf = () => {
    if (rafId != null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
    rafId = null;
  };
  const attached = (el) => !!el && (el.parentElement === container || el.parentNode === container);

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
    if (attached(layer)) { setVar(layer, '--glide-o', '0'); setData(layer, 'ready', 'false'); }
  };

  const moveTo = (itemEl, opts = {}) => {
    if (destroyed) return;
    if (!itemEl || (typeof container.contains === 'function' && !container.contains(itemEl))) { hide(); return; }
    const el = ensureLayer();
    if (!el) return;
    const { y, h } = measureItem(container, itemEl);
    if (h <= 0) { hide(); return; }
    const mode = opts.mode || (activeSelector && itemEl.matches?.(activeSelector) ? 'active' : 'hover');
    if (visible && lastItem === itemEl && lastY === y && lastH === h && lastMode === mode) return;
    const snap = !visible || !!opts.instant || prefersReducedMotion();
    lastItem = itemEl; lastY = y; lastH = h; lastMode = mode;
    setData(el, 'mode', mode);
    if (snap) {
      cancelRaf();
      setData(el, 'ready', 'false');
      setVar(el, '--glide-y', `${y}px`); setVar(el, '--glide-h', `${h}px`);
      if (typeof requestAnimationFrame === 'function' && !opts.instant && !prefersReducedMotion()) {
        void el.offsetHeight;
        setVar(el, '--glide-o', '1');
        visible = true;
        rafId = requestAnimationFrame(() => { rafId = null; if (!destroyed && visible && layer === el) setData(el, 'ready', 'true'); });
      } else {
        setVar(el, '--glide-o', '1');
        visible = true;
        setData(el, 'ready', 'true');
      }
    } else {
      setData(el, 'ready', 'true');
      setVar(el, '--glide-y', `${y}px`); setVar(el, '--glide-h', `${h}px`); setVar(el, '--glide-o', '1');
    }
  };

  const sync = (opts = {}) => {
    if (destroyed) return;
    ensureLayer();
    let target = activeSelector ? container.querySelector?.(activeSelector) : null;
    if (!target && trackFocus && typeof document !== 'undefined' && document.activeElement) target = matchItem(document.activeElement);
    if (target) moveTo(target, opts);
    else hide();
  };

  const fallbackOrHide = () => {
    if (!hideOnLeave) return;
    const active = activeSelector ? container.querySelector?.(activeSelector) : null;
    if (active) moveTo(active, { mode: 'active' });
    else hide();
  };

  const onEnter = (e) => { const item = matchItem(e.target); if (item) moveTo(item); };
  const onFocusOut = (e) => {
    if (!hideOnLeave) return;
    if (e.relatedTarget && typeof container.contains === 'function' && container.contains(e.relatedTarget)) return;
    fallbackOrHide();
  };

  const listeners = [
    ...(trackHover ? [['pointerover', onEnter], ['mouseover', onEnter], ['pointerleave', fallbackOrHide], ['mouseleave', fallbackOrHide]] : []),
    ...(trackFocus ? [['focusin', onEnter], ['focusout', onFocusOut]] : []),
  ];
  for (const [type, fn] of listeners) container.addEventListener?.(type, fn);
  ensureLayer();

  const destroy = () => {
    if (destroyed) return;
    destroyed = true;
    cancelRaf();
    for (const [type, fn] of listeners) container.removeEventListener?.(type, fn);
    layer?.remove?.();
    layer = null; visible = false; lastItem = null;
    container.classList?.remove('nb-glide-host');
    controllers.delete(container);
  };

  const controller = { moveTo, hide, sync, destroy };
  controllers.set(container, controller);
  return controller;
}
