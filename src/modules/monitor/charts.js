// 监控图表 DOM 渲染与悬停交互：L1 迷你波形与 L2 折线图的 rAF 合帧悬停、
// 准星/圆点纯合成层定位与静态 DOM 锚点原位更新。
// 纯序列计算、降采样、平滑路径与浮层几何/文案已拆至 ./charts-series.js（保持全部 re-export 兼容）。
import { $ } from '../core.js';
import {
  CHART_PAD_X, CHART_VIEW_H, CHART_VIEW_W, L1_CELL_W, L1_H, L1_NET_W, L1_PAD_X, L1_PAD_Y,
  buildL2TooltipHtml, buildSmoothPath, buildTimeAlignedSeries, calcNetCeiling,
  computeL1TooltipPos, computeL2TooltipPos, decimatePathPoints, formatL1HoverText,
  hoverHitSpan, nearestIndexByX, primaryHoverCoordsOf, projectSvgPointToPx, resolveNetHoverFrame,
} from './charts-series.js';

export {
  CHART_PAD_X, CHART_VIEW_H, CHART_VIEW_W, L1_CELL_W, L1_H, L1_NET_W, L1_PAD_X, L1_PAD_Y,
  buildSmoothPath, buildTimeAlignedSeries, calcNetCeiling, decimatePathPoints, hoverHitSpan, nearestIndexByX,
};

// chartId -> 悬停快照（pts/txPts/尺寸）；重绘时整体重建，不跨卡片复用
const l1HoverStore = new Map();
let l1HoverBound = false;
// pointermove 合帧：一帧内多次指针事件只量一次 rect、只写一次 DOM/SVG 浮层
let l1HoverRaf = 0;
let l1HoverPending = null;
let lastL1Wrap = null;
let lastL1RatioU = null;
// 首次入图先定位再置 data-hover-ready="true"，防止准星从 left:0 飞入；离图/清场即撤销
const hoverReadyRafs = new WeakMap();
const ttResetTimers = new WeakMap();
const TT_RESET_DELAY_MS = 100;
const cancelTooltipReset = (tt) => { const tid = tt && ttResetTimers.get(tt); if (tid) { clearTimeout(tid); ttResetTimers.delete(tt); } };
function resetTooltipOrigin(tt, wrap) {
  if (!tt) return;
  cancelTooltipReset(tt);
  const apply = () => { ttResetTimers.delete(tt); if (wrap?.dataset?.hover !== 'true') { tt.style.left = '0px'; tt.style.top = '0px'; } };
  if (isBrowserDomEl(tt) && typeof setTimeout === 'function') ttResetTimers.set(tt, setTimeout(apply, TT_RESET_DELAY_MS));
  else apply();
}

function isBrowserDomEl(el) {
  const S = typeof globalThis !== 'undefined' ? globalThis.CSSStyleDeclaration : undefined;
  return Boolean((typeof S === 'function' && el?.style instanceof S) || typeof el?.getAnimations === 'function');
}

const setHoverVar = (el, name, value) => {
  if (!el?.style) return;
  if (typeof el.style.setProperty === 'function') el.style.setProperty(name, value); else el.style[name] = value;
};
function setCrosshairPos(el, hxPx, vmLegacyLeft) {
  if (!el?.style) return;
  setHoverVar(el, '--hx', hxPx); setHoverVar(el, '--hy', '0px');
  if (!isBrowserDomEl(el)) el.style.left = vmLegacyLeft;
}
function setHoverDotPos(el, hxPx, hyPx, vmLegacyLeft, vmLegacyTop) {
  if (!el?.style) return;
  setHoverVar(el, '--hx', hxPx); setHoverVar(el, '--hy', hyPx);
  if (!isBrowserDomEl(el)) { el.style.left = vmLegacyLeft; el.style.top = vmLegacyTop; }
}

function resetHoverReady(wrap) {
  if (!wrap) return;
  const id = hoverReadyRafs.get(wrap);
  if (id) { if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id); hoverReadyRafs.delete(wrap); }
  if (wrap.dataset) wrap.dataset.hoverReady = 'false';
}

function markHoverReady(wrap, wasHover) {
  if (!wrap?.dataset) return;
  if (wasHover) { wrap.dataset.hoverReady = 'true'; return; }
  resetHoverReady(wrap);
  if (typeof requestAnimationFrame !== 'function') return;
  hoverReadyRafs.set(wrap, requestAnimationFrame(() => {
    hoverReadyRafs.delete(wrap);
    if (wrap.dataset.hover === 'true') wrap.dataset.hoverReady = 'true';
  }));
}

/// L1 悬停：按最近采样点吸附，准星 + 圆点 + 单行浮层（网络两行合一）。
function applyL1Hover(wrap, ratioU) {
  const snap = l1HoverStore.get(wrap?.dataset?.chartId);
  if (!snap || !snap.pts.length) {
    hideL1Hover(wrap);
    return false;
  }
  const rect = typeof wrap.getBoundingClientRect === 'function' ? wrap.getBoundingClientRect() : null;
  const wrapW = rect?.width || 0;
  const wrapH = rect?.height || 0;
  if (!wrapW || !wrapH) {
    hideL1Hover(wrap);
    return false;
  }
  const svgX = Math.max(0, Math.min(1, ratioU)) * snap.W;
  // 稀疏态左侧空区没有样本：划过虚线底轨不吸附，直接收起（SPEC §2.3）。
  if (!hoverHitSpan(snap.pts[0].x, snap.pts[snap.pts.length - 1].x, svgX, L1_PAD_X + 6)) {
    hideL1Hover(wrap);
    return false;
  }
  const bestIdx = nearestIndexByX(snap.pts, svgX);
  if (bestIdx < 0) return false;
  const best = snap.pts[bestIdx];
  const txPt = snap.txPts && snap.txPts.length
    ? snap.txPts[nearestIndexByX(snap.txPts, best.x)]
    : null;
  const { px, py } = projectSvgPointToPx(best.x, best.y, snap.W, snap.H, wrapW, wrapH);
  const wasHover = wrap.dataset.hover === 'true';
  if (lastL1Wrap && lastL1Wrap !== wrap) hideL1Hover(lastL1Wrap);
  lastL1Wrap = wrap;
  lastL1RatioU = ratioU;
  wrap.dataset.hover = 'true';
  const cross = wrap.querySelector('.mon-mini-crosshair');
  const dot = wrap.querySelector('[data-role="hdot-main"]');
  const dotTx = wrap.querySelector('[data-role="hdot-tx"]');
  const tt = wrap.querySelector('.mon-mini-tt');
  const hxMain = `${px.toFixed(1)}px`;
  const hyMain = `${py.toFixed(1)}px`;
  if (cross) setCrosshairPos(cross, hxMain, hxMain);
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
    cancelTooltipReset(tt);
    tt.textContent = formatL1HoverText(snap.metricKey, best, txPt);
    tt.setAttribute('aria-hidden', 'false');
    const pos = computeL1TooltipPos(px, wrapW, wrapH, tt.offsetWidth);
    // 浮层放在图下方：向上会盖住卡头标签与瞬时读数
    tt.style.left = `${pos.left.toFixed(1)}px`;
    tt.style.top = `${pos.top.toFixed(1)}px`;
  }
  markHoverReady(wrap, wasHover);
  return true;
}

function hideL1Hover(wrap) {
  if (!wrap) return;
  if (wrap === lastL1Wrap) {
    lastL1Wrap = null;
    lastL1RatioU = null;
  }
  resetHoverReady(wrap);
  wrap.dataset.hover = 'false';
  for (const el of wrap.querySelectorAll?.('[data-visible]') || []) el.dataset.visible = 'false';
  const tt = wrap.querySelector('.mon-mini-tt');
  if (tt) {
    tt.setAttribute('aria-hidden', 'true');
    resetTooltipOrigin(tt, wrap);
  }
}

/// 事件绑定只做一次（委托在 #rp-mon-grid 上）：卡片 innerHTML 每次重绘都换新，
/// 绑在卡片自身会随重绘丢失，而且会重复叠加监听器。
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
    l1HoverPending = null;
    hideL1Hover(wrap);
  });
  grid.addEventListener('pointerleave', () => {
    l1HoverPending = null;
    for (const wrap of grid.querySelectorAll?.('.mon-mini-chart-wrap') || []) hideL1Hover(wrap);
  });
}

// 三张折线图的静态 DOM 锚点：曲线、准星、高亮点、浮层、时间轴都是 index.html 里
// 一次铺好的节点，3s 采样只原位改属性/文本 —— 零重建，悬停才不会闪。
export const CHART_DOM = {
  cpu: {
    wrap: '#rp-mon-cpu-wrap', cross: '#rp-mon-cpu-cross', dot: '#rp-mon-cpu-hdot', dot2: null,
    tt: '#rp-mon-cpu-tt', axis: '#rp-mon-cpu-axis',
    axisStart: '#rp-mon-cpu-axis-start', axisMid: '#rp-mon-cpu-axis-mid', axisEnd: '#rp-mon-cpu-axis-end',
  },
  mem: {
    wrap: '#rp-mon-mem-wrap', cross: '#rp-mon-mem-cross', dot: '#rp-mon-mem-hdot', dot2: null,
    tt: '#rp-mon-mem-tt', axis: '#rp-mon-mem-axis',
    axisStart: '#rp-mon-mem-axis-start', axisMid: '#rp-mon-mem-axis-mid', axisEnd: '#rp-mon-mem-axis-end',
  },
  net: {
    wrap: '#rp-mon-net-wrap', cross: '#rp-mon-net-cross', dot: '#rp-mon-net-hdot-rx', dot2: '#rp-mon-net-hdot-tx',
    tt: '#rp-mon-net-tt', axis: '#rp-mon-net-axis',
    axisStart: '#rp-mon-net-axis-start', axisMid: '#rp-mon-net-axis-mid', axisEnd: '#rp-mon-net-axis-end',
  },
};
export const CHART_KEYS = Object.keys(CHART_DOM);

// 每张图的坐标快照：{ count, ts, coords }（+ 内存当帧读数 / 网络双系列 rx,tx）
export const seriesSnapshots = new Map();
// 悬停态：active=指针仍在图上，clientX=最后一次屏幕横坐标。3s 采样刷新时用它重算吸附点。
const chartHoverState = new Map();
let chartHostKey = null;
const chartHoverBoundEls = new Set();
// pointermove 合帧：同帧多次移动只保留最后坐标，一帧只跑一次吸附/浮层布局
const pendingChartMoves = new Map();
let chartHoverRaf = 0;

function flushChartHoverMoves() {
  chartHoverRaf = 0;
  const pending = [...pendingChartMoves];
  pendingChartMoves.clear();
  for (const [key, clientX] of pending) {
    const snap = seriesSnapshots.get(key);
    if (!snap || !snap.count) continue;
    chartHoverState.set(key, { active: true, clientX });
    applyChartHover(key);
  }
}

function scheduleChartHoverMove(key, clientX) {
  pendingChartMoves.set(key, clientX);
  if (chartHoverRaf) return;
  chartHoverRaf = requestAnimationFrame(flushChartHoverMoves);
}

export function hideChartHover(key) {
  const dom = CHART_DOM[key];
  const wrap = $(dom.wrap);
  if (wrap) { resetHoverReady(wrap); wrap.dataset.hover = 'false'; }
  for (const sel of [dom.dot, dom.dot2]) {
    const el = sel ? $(sel) : null;
    if (el) el.dataset.visible = 'false';
  }
  const tt = $(dom.tt);
  if (tt) {
    if (tt.dataset) tt.dataset.side = '';
    tt.setAttribute('aria-hidden', 'true');
    resetTooltipOrigin(tt, wrap);
  }
}

/// L2 悬停刷新：按最近采样点吸附，画出 1px 准星 + 正圆高亮点（网络双系列同时高亮
/// ↓rx/↑tx），并把明细卡双向钳制在绘图区 [2px, wrap-2px] 内（不遮卡头/时间轴）。
export function applyChartHover(key) {
  const dom = CHART_DOM[key];
  const wrap = $(dom.wrap);
  if (!wrap) return;
  const snap = seriesSnapshots.get(key);
  const hs = chartHoverState.get(key);
  const rect = typeof wrap.getBoundingClientRect === 'function'
    ? wrap.getBoundingClientRect()
    : { left: 0, top: 0, width: 0, height: 0 };
  if (!hs || !hs.active || !snap || !snap.count || !(rect.width > 0)) {
    chartHoverState.delete(key);
    hideChartHover(key);
    return;
  }

  const coords = primaryHoverCoordsOf(key, snap);
  if (!coords.length) {
    chartHoverState.delete(key);
    hideChartHover(key);
    return;
  }
  const svgX = Math.max(0, Math.min(1, (hs.clientX - rect.left) / rect.width)) * CHART_VIEW_W;
  if (!hoverHitSpan(coords[0][0], coords[coords.length - 1][0], svgX, CHART_PAD_X + 6)) {
    hideChartHover(key);
    return;
  }
  const idx = nearestIndexByX(coords, svgX);
  const primaryPt = coords[idx];
  if (!primaryPt) {
    chartHoverState.delete(key);
    hideChartHover(key);
    return;
  }

  const [xSvg, ySvg] = primaryPt;
  const wasHover = wrap.dataset.hover === 'true';
  const wrapW = rect.width;
  const wrapH = rect.height || CHART_VIEW_H;
  const xPctStr = `${((xSvg / CHART_VIEW_W) * 100).toFixed(3)}%`;
  const yPctStr = `${((ySvg / CHART_VIEW_H) * 100).toFixed(3)}%`;
  const { px: anchorXPx, py: primaryYPx } = projectSvgPointToPx(xSvg, ySvg, CHART_VIEW_W, CHART_VIEW_H, wrapW, wrapH);
  const hxStr = `${anchorXPx.toFixed(2)}px`;
  const hyPrimaryStr = `${primaryYPx.toFixed(2)}px`;
  const cross = $(dom.cross);
  if (cross) setCrosshairPos(cross, hxStr, xPctStr);

  const dotPrimary = dom.dot ? $(dom.dot) : null;
  const dotSecondaryEl = dom.dot2 ? $(dom.dot2) : null;
  let anchorYSvg = ySvg;
  let primaryVisible = true;

  if (key === 'net') {
    const netFrame = resolveNetHoverFrame(snap, idx, ySvg);
    primaryVisible = netFrame.primaryVisible;
    anchorYSvg = netFrame.anchorYSvg;
    if (dotSecondaryEl) {
      if (netFrame.txPt) {
        const txPos = projectSvgPointToPx(netFrame.txPt[0], netFrame.txPt[1], CHART_VIEW_W, CHART_VIEW_H, wrapW, wrapH);
        const txYPctStr = `${((netFrame.txPt[1] / CHART_VIEW_H) * 100).toFixed(3)}%`;
        setHoverDotPos(dotSecondaryEl, `${txPos.px.toFixed(2)}px`, `${txPos.py.toFixed(2)}px`, xPctStr, txYPctStr);
        dotSecondaryEl.dataset.visible = 'true';
      } else {
        dotSecondaryEl.dataset.visible = 'false';
      }
    }
  }
  if (dotPrimary) {
    if (primaryVisible) {
      setHoverDotPos(dotPrimary, hxStr, hyPrimaryStr, xPctStr, yPctStr);
      dotPrimary.dataset.visible = 'true';
    } else {
      dotPrimary.dataset.visible = 'false';
    }
  }

  const tt = $(dom.tt);
  if (!tt) return;
  cancelTooltipReset(tt);
  tt.innerHTML = buildL2TooltipHtml(key, snap, idx);
  tt.setAttribute('aria-hidden', 'false');
  wrap.dataset.hover = 'true';

  // 必须先写内容再量尺寸：浮层高度随行数变（CPU 2 行 / 内存 3 行 / 网络 3 行）
  const tw = Number(tt.offsetWidth) || 0;
  const th = Number(tt.offsetHeight) || 0;
  const anchorYPx = (anchorYSvg / CHART_VIEW_H) * wrapH;
  const pos = computeL2TooltipPos(anchorXPx, anchorYPx, wrapW, wrapH, tw, th);
  tt.style.left = `${pos.left}px`;
  tt.style.top = `${pos.top}px`;
  tt.dataset.side = pos.side;
  markHoverReady(wrap, wasHover);
}

/// 指针进出/取消只改状态再刷一次浮层；监听按元素去重（静态节点只绑一次）。
export function bindChartHover() {
  for (const key of CHART_KEYS) {
    const wrap = $(CHART_DOM[key].wrap);
    if (!wrap || typeof wrap.addEventListener !== 'function') continue;
    if (chartHoverBoundEls.has(wrap)) continue;
    chartHoverBoundEls.add(wrap);
    const track = (e) => {
      const snap = seriesSnapshots.get(key);
      if (!snap || !snap.count) return;
      const clientX = Number(e?.clientX);
      if (!Number.isFinite(clientX)) return;
      chartHoverState.set(key, { active: true, clientX });
      applyChartHover(key);
    };
    const trackMove = (e) => {
      const snap = seriesSnapshots.get(key);
      if (!snap || !snap.count) return;
      const clientX = Number(e?.clientX);
      if (!Number.isFinite(clientX)) return;
      scheduleChartHoverMove(key, clientX);
    };
    wrap.addEventListener('pointerenter', track);
    wrap.addEventListener('pointermove', trackMove);
    const clear = () => {
      pendingChartMoves.delete(key);
      chartHoverState.delete(key);
      applyChartHover(key);
    };
    wrap.addEventListener('pointerleave', clear);
    wrap.addEventListener('pointercancel', clear);
  }
}

/// 切主机 / 切 L1 总览 / 主机断连：立刻收掉三张图的悬停浮层与保存的指针坐标。
export function clearChartHover() {
  pendingChartMoves.clear();
  if (chartHoverRaf && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(chartHoverRaf); chartHoverRaf = 0; }
  chartHoverState.clear();
  chartHostKey = null;
  for (const key of CHART_KEYS) hideChartHover(key);
}

// —— 供 L1 卡片渲染与抽屉隐藏态清场使用的跨模块桥接（模块级悬停/快照态仍封在本模块） ——

export function registerL1HoverSnapshot(chartId, snap) { l1HoverStore.set(chartId, snap); }

/// 原地刷新 L1 曲线快照后，沿用上次指针比例立即重算活动悬停的准星、圆点与浮层读数（F-003）。
export function refreshActiveL1Hover() {
  if (!lastL1Wrap || lastL1RatioU == null) return false;
  if (lastL1Wrap.isConnected === false || lastL1Wrap.dataset?.hover !== 'true') {
    lastL1Wrap = null;
    lastL1RatioU = null;
    return false;
  }
  return applyL1Hover(lastL1Wrap, lastL1RatioU);
}

export function clearL1HoverState() {
  l1HoverStore.clear(); l1HoverPending = null;
  if (lastL1Wrap) hideL1Hover(lastL1Wrap);
  lastL1RatioU = null;
}

export function hasActiveMonitorHover() {
  return chartHoverState.size > 0 || pendingChartMoves.size > 0 || !!l1HoverPending || !!lastL1Wrap;
}

export function clearMonitorHover() {
  l1HoverPending = null;
  if (l1HoverRaf && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(l1HoverRaf); l1HoverRaf = 0; }
  if (lastL1Wrap) hideL1Hover(lastL1Wrap);
  for (const wrap of $('#rp-mon-grid')?.querySelectorAll?.('.mon-mini-chart-wrap') || []) hideL1Hover(wrap);
  clearChartHover();
}

export function syncChartHostKey(hoverKey) {
  if (chartHostKey === hoverKey) return;
  pendingChartMoves.clear(); chartHoverState.clear(); chartHostKey = hoverKey;
  for (const key of CHART_KEYS) hideChartHover(key);
}
