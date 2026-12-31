// L1 多主机总览迷你图悬停与跨主机时间轴同步：
// 同一时间点下同步点亮所有在线主机卡片的准星与圆点、原位展示同步读数/无数据、
// 仅在源卡片显示单条浮层防止多列重叠，以及纯合成层 --hx/--hy 定位辅助。
import { $ } from '../core.js';
import { fmtBytes, fmtDrawerPct, fmtTimeHMS } from './format.js';
import {
  L1_PAD_X,
  computeL1TooltipPos,
  formatL1HoverText,
  hoverHitSpan,
  nearestIndexByTs,
  nearestIndexByX,
  projectSvgPointToPx,
  syncMatchToleranceMs,
} from './charts-series.js';

// chartId -> 悬停快照（pts/txPts/尺寸/时间窗/实时文案）；重绘时整体重建，不跨卡片复用
const l1HoverStore = new Map();
let l1HoverBound = false;
let l1HoverRaf = 0;
let l1HoverPending = null;
let lastL1Wrap = null;
let lastL1RatioU = null;

// 首次入图先定位再置 data-hover-ready="true"，防止准星从 left:0 飞入；离图/清场即撤销
const hoverReadyRafs = new WeakMap();
const ttResetTimers = new WeakMap();
const TT_RESET_DELAY_MS = 100;

export function isBrowserDomEl(el) {
  const S = typeof globalThis !== 'undefined' ? globalThis.CSSStyleDeclaration : undefined;
  return Boolean((typeof S === 'function' && el?.style instanceof S) || typeof el?.getAnimations === 'function');
}

export function cancelTooltipReset(tt) {
  const tid = tt && ttResetTimers.get(tt);
  if (tid) { clearTimeout(tid); ttResetTimers.delete(tt); }
}

export function resetTooltipOrigin(tt, wrap) {
  if (!tt) return;
  cancelTooltipReset(tt);
  const apply = () => {
    ttResetTimers.delete(tt);
    if (wrap?.dataset?.hover !== 'true') {
      tt.style.left = '0px';
      tt.style.top = '0px';
    }
  };
  if (isBrowserDomEl(tt) && typeof setTimeout === 'function') {
    ttResetTimers.set(tt, setTimeout(apply, TT_RESET_DELAY_MS));
  } else {
    apply();
  }
}

const setHoverVar = (el, name, value) => {
  if (!el?.style) return;
  if (typeof el.style.setProperty === 'function') el.style.setProperty(name, value);
  else el.style[name] = value;
};

export function setCrosshairPos(el, hxPx, vmLegacyLeft) {
  if (!el?.style) return;
  setHoverVar(el, '--hx', hxPx);
  setHoverVar(el, '--hy', '0px');
  if (!isBrowserDomEl(el)) el.style.left = vmLegacyLeft;
}

export function setHoverDotPos(el, hxPx, hyPx, vmLegacyLeft, vmLegacyTop) {
  if (!el?.style) return;
  setHoverVar(el, '--hx', hxPx);
  setHoverVar(el, '--hy', hyPx);
  if (!isBrowserDomEl(el)) {
    el.style.left = vmLegacyLeft;
    el.style.top = vmLegacyTop;
  }
}

export function resetHoverReady(wrap) {
  if (!wrap) return;
  const id = hoverReadyRafs.get(wrap);
  if (id) {
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id);
    hoverReadyRafs.delete(wrap);
  }
  if (wrap.dataset) wrap.dataset.hoverReady = 'false';
}

export function markHoverReady(wrap, wasHover) {
  if (!wrap?.dataset) return;
  if (wasHover) { wrap.dataset.hoverReady = 'true'; return; }
  resetHoverReady(wrap);
  if (typeof requestAnimationFrame !== 'function') return;
  hoverReadyRafs.set(wrap, requestAnimationFrame(() => {
    hoverReadyRafs.delete(wrap);
    if (wrap.dataset.hover === 'true') wrap.dataset.hoverReady = 'true';
  }));
}

function setMiniCardSyncReadout(wrap, snap, pt, txPt, matched) {
  const miniCard = typeof wrap?.closest === 'function' ? wrap.closest('.mon-mini-card') : null;
  if (!miniCard) return;
  const valSlot = miniCard.querySelector?.('[data-mon-slot="val"]');
  const emptyEl = miniCard.querySelector?.('[data-mon-slot="empty"]');
  if (miniCard.dataset) miniCard.dataset.syncHover = 'true';
  if (matched) {
    if (miniCard.dataset) delete miniCard.dataset.syncEmpty;
    if (emptyEl) emptyEl.hidden = true;
    if (valSlot) valSlot.hidden = false;
    if (snap.metricKey === 'net') {
      const rxEl = miniCard.querySelector?.('[data-mon-slot="rx"]');
      const txEl = miniCard.querySelector?.('[data-mon-slot="tx"]');
      if (rxEl) rxEl.textContent = fmtBytes(pt?.v);
      if (txEl) txEl.textContent = fmtBytes(txPt ? txPt.v : null);
    } else if (valSlot) {
      valSlot.textContent = fmtDrawerPct(pt?.v);
    }
  } else {
    if (miniCard.dataset) miniCard.dataset.syncEmpty = 'true';
    if (valSlot) valSlot.hidden = true;
    if (emptyEl) emptyEl.hidden = false;
  }
}

function restoreMiniCardReadout(wrap) {
  const miniCard = typeof wrap?.closest === 'function' ? wrap.closest('.mon-mini-card') : null;
  if (!miniCard || miniCard.dataset?.syncHover !== 'true') return;
  delete miniCard.dataset.syncHover;
  delete miniCard.dataset.syncEmpty;
  const emptyEl = miniCard.querySelector?.('[data-mon-slot="empty"]');
  const valSlot = miniCard.querySelector?.('[data-mon-slot="val"]');
  if (emptyEl) emptyEl.hidden = true;
  if (valSlot) valSlot.hidden = false;
  const snap = l1HoverStore.get(wrap?.dataset?.chartId);
  if (!snap || snap.liveText == null) return;
  if (snap.metricKey === 'net' && typeof snap.liveText === 'object') {
    const rxEl = miniCard.querySelector?.('[data-mon-slot="rx"]');
    const txEl = miniCard.querySelector?.('[data-mon-slot="tx"]');
    if (rxEl && snap.liveText.rx != null) rxEl.textContent = snap.liveText.rx;
    if (txEl && snap.liveText.tx != null) txEl.textContent = snap.liveText.tx;
  } else if (valSlot && typeof snap.liveText === 'string') {
    valSlot.textContent = snap.liveText;
  }
}

function setL1WindowMetaHover(targetTs) {
  const metaEl = $('#rp-mon-l1-window-meta');
  if (!metaEl) return;
  const tStr = fmtTimeHMS(targetTs);
  if (!tStr) return;
  if (metaEl.dataset && metaEl.dataset.syncHover !== 'true') {
    if (metaEl.dataset.baseMeta == null) metaEl.dataset.baseMeta = metaEl.textContent || '';
    metaEl.dataset.syncHover = 'true';
  }
  metaEl.textContent = `@ ${tStr}`;
}

function restoreL1WindowMeta() {
  const metaEl = $('#rp-mon-l1-window-meta');
  if (!metaEl || metaEl.dataset?.syncHover !== 'true') return;
  delete metaEl.dataset.syncHover;
  if (metaEl.dataset.baseMeta != null) metaEl.textContent = metaEl.dataset.baseMeta;
}

function hideL1Wrap(wrap) {
  if (!wrap) return;
  resetHoverReady(wrap);
  if (wrap.dataset) {
    wrap.dataset.hover = 'false';
    delete wrap.dataset.syncEmpty;
  }
  for (const el of wrap.querySelectorAll?.('[data-visible]') || []) el.dataset.visible = 'false';
  const tt = wrap.querySelector?.('.mon-mini-tt');
  if (tt) {
    tt.setAttribute('aria-hidden', 'true');
    resetTooltipOrigin(tt, wrap);
  }
  restoreMiniCardReadout(wrap);
}

export function clearAllL1Hover() {
  const prevWrap = lastL1Wrap;
  lastL1Wrap = null;
  lastL1RatioU = null;
  const seen = new Set();
  const grid = $('#rp-mon-grid');
  for (const wrap of grid?.querySelectorAll?.('.mon-mini-chart-wrap') || []) {
    seen.add(wrap);
    hideL1Wrap(wrap);
  }
  if (prevWrap && !seen.has(prevWrap)) hideL1Wrap(prevWrap);
  restoreL1WindowMeta();
}

function renderWrapMatched(wrap, snap, pt, txPt, wrapW, wrapH, { showTooltip, syncReadout, crosshairTs = null }) {
  const { px, py } = projectSvgPointToPx(pt.x, pt.y, snap.W, snap.H, wrapW, wrapH);
  const crossSvgX = Number.isFinite(crosshairTs) && Number.isFinite(snap.windowStart) && snap.windowMs > 0
    ? L1_PAD_X + Math.max(0, Math.min(1, (crosshairTs - snap.windowStart) / snap.windowMs)) * (snap.W - 2 * L1_PAD_X)
    : pt.x;
  const crossPx = (crossSvgX / snap.W) * wrapW;
  const wasHover = wrap.dataset.hover === 'true';
  wrap.dataset.hover = 'true';
  delete wrap.dataset.syncEmpty;
  const cross = wrap.querySelector?.('.mon-mini-crosshair');
  const dot = wrap.querySelector?.('[data-role="hdot-main"]');
  const dotTx = wrap.querySelector?.('[data-role="hdot-tx"]');
  const tt = wrap.querySelector?.('.mon-mini-tt');
  const hxCross = `${crossPx.toFixed(1)}px`;
  const hxMain = `${px.toFixed(1)}px`;
  const hyMain = `${py.toFixed(1)}px`;
  if (cross) setCrosshairPos(cross, hxCross, hxCross);
  if (dot) {
    setHoverDotPos(dot, hxMain, hyMain, hxMain, hyMain);
    dot.dataset.visible = 'true';
  }
  if (dotTx) {
    if (txPt) {
      const txPos = projectSvgPointToPx(txPt.x, txPt.y, snap.W, snap.H, wrapW, wrapH);
      const txX = `${txPos.px.toFixed(1)}px`;
      const txY = `${txPos.py.toFixed(1)}px`;
      setHoverDotPos(dotTx, txX, txY, txX, txY);
      dotTx.dataset.visible = 'true';
    } else {
      dotTx.dataset.visible = 'false';
    }
  }
  if (tt) {
    if (showTooltip) {
      cancelTooltipReset(tt);
      tt.textContent = formatL1HoverText(snap.metricKey, pt, txPt, snap.windowMs);
      tt.setAttribute('aria-hidden', 'false');
      const pos = computeL1TooltipPos(px, wrapW, wrapH, tt.offsetWidth);
      tt.style.left = `${pos.left.toFixed(1)}px`;
      tt.style.top = `${pos.top.toFixed(1)}px`;
    } else {
      tt.setAttribute('aria-hidden', 'true');
      resetTooltipOrigin(tt, wrap);
    }
  }
  if (syncReadout) setMiniCardSyncReadout(wrap, snap, pt, txPt, true);
  markHoverReady(wrap, wasHover);
}

function renderWrapMissing(wrap, snap, targetTs, fallbackWindowMs, wrapW) {
  const winMs = snap.windowMs || fallbackWindowMs;
  const u = Math.max(0, Math.min(1, (targetTs - snap.windowStart) / Math.max(1, winMs)));
  const xSvg = L1_PAD_X + u * (snap.W - 2 * L1_PAD_X);
  const px = (xSvg / snap.W) * wrapW;
  const wasHover = wrap.dataset.hover === 'true';
  wrap.dataset.hover = 'true';
  wrap.dataset.syncEmpty = 'true';
  const cross = wrap.querySelector?.('.mon-mini-crosshair');
  const hx = `${px.toFixed(1)}px`;
  if (cross) setCrosshairPos(cross, hx, hx);
  for (const el of wrap.querySelectorAll?.('[data-visible]') || []) el.dataset.visible = 'false';
  const dot = wrap.querySelector?.('[data-role="hdot-main"]');
  const dotTx = wrap.querySelector?.('[data-role="hdot-tx"]');
  if (dot) dot.dataset.visible = 'false';
  if (dotTx) dotTx.dataset.visible = 'false';
  const tt = wrap.querySelector?.('.mon-mini-tt');
  if (tt) {
    tt.setAttribute('aria-hidden', 'true');
    resetTooltipOrigin(tt, wrap);
  }
  setMiniCardSyncReadout(wrap, snap, null, null, false);
  markHoverReady(wrap, wasHover);
}

/// L1 悬停：源图按最近采样点吸附，并向 #rp-mon-grid 中所有在线主机卡片同步同一时刻的准星、圆点与原位读数。
function applyL1Hover(sourceWrap, ratioU) {
  const snap = l1HoverStore.get(sourceWrap?.dataset?.chartId);
  if (!snap || !snap.pts.length) {
    hideL1Wrap(sourceWrap);
    clearAllL1Hover();
    return false;
  }
  const rect = typeof sourceWrap.getBoundingClientRect === 'function' ? sourceWrap.getBoundingClientRect() : null;
  const wrapW = rect?.width || 0;
  const wrapH = rect?.height || 0;
  if (!wrapW || !wrapH) {
    hideL1Wrap(sourceWrap);
    clearAllL1Hover();
    return false;
  }
  const svgX = Math.max(0, Math.min(1, ratioU)) * snap.W;
  if (!hoverHitSpan(snap.pts[0].x, snap.pts[snap.pts.length - 1].x, svgX, L1_PAD_X + 6)) {
    hideL1Wrap(sourceWrap);
    clearAllL1Hover();
    return false;
  }
  const bestIdx = nearestIndexByX(snap.pts, svgX);
  if (bestIdx < 0) return false;
  const best = snap.pts[bestIdx];
  const txPt = snap.txPts?.length ? snap.txPts[nearestIndexByX(snap.txPts, best.x)] : null;
  const targetTs = best.ts;
  const canSync = Number.isFinite(snap.windowMs) && snap.windowMs > 0
    && Number.isFinite(snap.windowStart) && Number.isFinite(targetTs);

  if (!canSync) {
    if (lastL1Wrap && lastL1Wrap !== sourceWrap) hideL1Wrap(lastL1Wrap);
    lastL1Wrap = sourceWrap;
    lastL1RatioU = ratioU;
    renderWrapMatched(sourceWrap, snap, best, txPt, wrapW, wrapH, { showTooltip: true, syncReadout: false });
    return true;
  }

  lastL1Wrap = sourceWrap;
  lastL1RatioU = ratioU;
  const grid = $('#rp-mon-grid');
  const wraps = [...(grid?.querySelectorAll?.('.mon-mini-chart-wrap') || [])];
  if (!wraps.includes(sourceWrap)) wraps.push(sourceWrap);

  for (const wrap of wraps) {
    const isSource = wrap === sourceWrap;
    const wSnap = l1HoverStore.get(wrap?.dataset?.chartId);
    if (!wSnap) { hideL1Wrap(wrap); continue; }
    const wRect = isSource ? rect : (typeof wrap.getBoundingClientRect === 'function' ? wrap.getBoundingClientRect() : null);
    const wW = wRect?.width || 0;
    const wH = wRect?.height || 0;
    if (!wW || !wH) { hideL1Wrap(wrap); continue; }
    if (isSource) {
      renderWrapMatched(wrap, wSnap, best, txPt, wW, wH, { showTooltip: true, syncReadout: true, crosshairTs: targetTs });
      continue;
    }
    if (!Number.isFinite(wSnap.windowMs) || !Number.isFinite(wSnap.windowStart)) {
      hideL1Wrap(wrap);
      continue;
    }
    const tolMs = syncMatchToleranceMs(wSnap.bucketMs);
    const peerIdx = nearestIndexByTs(wSnap.pts, targetTs, tolMs);
    if (peerIdx >= 0) {
      const peerPt = wSnap.pts[peerIdx];
      let peerTx = null;
      if (wSnap.txPts?.length) {
        const txIdx = nearestIndexByTs(wSnap.txPts, peerPt.ts ?? targetTs, tolMs);
        if (txIdx >= 0) peerTx = wSnap.txPts[txIdx];
      }
      renderWrapMatched(wrap, wSnap, peerPt, peerTx, wW, wH, { showTooltip: false, syncReadout: true, crosshairTs: targetTs });
    } else {
      renderWrapMissing(wrap, wSnap, targetTs, snap.windowMs, wW);
    }
  }
  setL1WindowMetaHover(targetTs);
  return true;
}

function flushL1HoverMove() {
  l1HoverRaf = 0;
  const pending = l1HoverPending;
  l1HoverPending = null;
  if (!pending) return;
  const { wrap, clientX } = pending;
  const rect = typeof wrap.getBoundingClientRect === 'function' ? wrap.getBoundingClientRect() : null;
  if (!rect || !rect.width) return;
  applyL1Hover(wrap, (clientX - rect.left) / rect.width);
}

export function bindL1WaveHover() {
  if (l1HoverBound) return;
  const grid = $('#rp-mon-grid');
  if (!grid || typeof grid.addEventListener !== 'function') return;
  l1HoverBound = true;
  const wrapOf = (target) => (target && typeof target.closest === 'function' ? target.closest('.mon-mini-chart-wrap') : null);
  grid.addEventListener('pointermove', (event) => {
    const wrap = wrapOf(event.target);
    if (!wrap || wrap.dataset.hasData !== 'true') return;
    l1HoverPending = { wrap, clientX: event.clientX };
    if (l1HoverRaf) return;
    l1HoverRaf = requestAnimationFrame(flushL1HoverMove);
  });
  grid.addEventListener('pointerout', (event) => {
    const wrap = wrapOf(event.target);
    if (!wrap) return;
    if (event.relatedTarget && wrap.contains?.(event.relatedTarget)) return;
    const nextWrap = wrapOf(event.relatedTarget);
    if (nextWrap && grid.contains?.(nextWrap) && nextWrap.dataset?.hasData === 'true') return;
    l1HoverPending = null;
    clearAllL1Hover();
  });
  grid.addEventListener('pointerleave', () => {
    l1HoverPending = null;
    clearAllL1Hover();
  });
}

export function registerL1HoverSnapshot(chartId, snap) { l1HoverStore.set(chartId, snap); }

/// 原地刷新 L1 曲线快照后，沿用上次指针比例立即重算所有卡片的同步准星、圆点与读数。
export function refreshActiveL1Hover() {
  if (!lastL1Wrap || lastL1RatioU == null) return false;
  if (lastL1Wrap.isConnected === false || lastL1Wrap.dataset?.hover !== 'true') {
    clearAllL1Hover();
    return false;
  }
  return applyL1Hover(lastL1Wrap, lastL1RatioU);
}

export function clearL1HoverState() {
  l1HoverPending = null;
  if (l1HoverRaf && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(l1HoverRaf);
    l1HoverRaf = 0;
  }
  clearAllL1Hover();
  l1HoverStore.clear();
}

export function clearL1HoverOnly() {
  l1HoverPending = null;
  if (l1HoverRaf && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(l1HoverRaf);
    l1HoverRaf = 0;
  }
  clearAllL1Hover();
}

export function hasActiveL1Hover() {
  return !!l1HoverPending || !!lastL1Wrap;
}
