// 监控图表 DOM 渲染与悬停交互：L2 折线图的 rAF 合帧悬停、准星/圆点纯合成层定位与
// 静态 DOM 锚点原位更新；L1 跨主机同步悬停与 L2 框选缩放分别拆至 ./charts-l1.js 与 ./charts-zoom.js。
import { $ } from '../core.js';
import {
  CHART_PAD_X, CHART_VIEW_H, CHART_VIEW_W, L1_CELL_W, L1_H, L1_NET_W, L1_PAD_X, L1_PAD_Y,
  buildL2TooltipHtml, buildSmoothPath, buildTimeAlignedSeries, calcNetCeiling,
  computeL2TooltipPos, decimatePathPoints, fmtYAxisBytes, hoverHitSpan, latestRawSampleTs,
  nearestIndexByTs, nearestIndexByX, primaryHoverCoordsOf, projectSvgPointToPx,
  resolveNetHoverFrame, selectSeriesTierForWindow, syncMatchToleranceMs, visibleMaxOfSeries,
} from './charts-series.js';
import {
  bindL1WaveHover, cancelTooltipReset, clearAllL1Hover, clearL1HoverOnly, clearL1HoverState,
  hasActiveL1Hover, markHoverReady, refreshActiveL1Hover, registerL1HoverSnapshot,
  resetHoverReady, resetTooltipOrigin, setCrosshairPos, setHoverDotPos,
} from './charts-l1.js';
import {
  bindChartZoom, cancelL2Brush, clearL2Zoom, getL2Zoom, handleChartZoomCancel, handleChartZoomMove,
  hasL2Zoom, isL2Brushing, syncL2ZoomScope,
} from './charts-zoom.js';

export {
  CHART_PAD_X, CHART_VIEW_H, CHART_VIEW_W, L1_CELL_W, L1_H, L1_NET_W, L1_PAD_X, L1_PAD_Y,
  buildSmoothPath, buildTimeAlignedSeries, calcNetCeiling, decimatePathPoints, fmtYAxisBytes,
  hoverHitSpan, latestRawSampleTs, nearestIndexByTs, nearestIndexByX, selectSeriesTierForWindow,
  syncMatchToleranceMs, visibleMaxOfSeries,
  bindL1WaveHover, clearAllL1Hover, clearL1HoverState, refreshActiveL1Hover, registerL1HoverSnapshot,
  bindChartZoom, cancelL2Brush, clearL2Zoom, getL2Zoom, hasL2Zoom, isL2Brushing, syncL2ZoomScope,
};

// 三张折线图的静态 DOM 锚点：曲线、准星、高亮点、浮层、时间轴、Y 轴刻度与框选层都是 index.html 里
// 一次铺好的节点，3s 采样只原位改属性/文本 —— 零重建，悬停才不会闪。
export const CHART_DOM = {
  cpu: {
    wrap: '#rp-mon-cpu-wrap', brush: '#rp-mon-cpu-brush', cross: '#rp-mon-cpu-cross',
    dot: '#rp-mon-cpu-hdot', dot2: null, tt: '#rp-mon-cpu-tt', axis: '#rp-mon-cpu-axis',
    axisStart: '#rp-mon-cpu-axis-start', axisMid: '#rp-mon-cpu-axis-mid', axisEnd: '#rp-mon-cpu-axis-end',
    yaxis: '#rp-mon-cpu-yaxis', ytickTop: '#rp-mon-cpu-ytick-top', ytickMid: '#rp-mon-cpu-ytick-mid', ytickBot: '#rp-mon-cpu-ytick-bot',
  },
  mem: {
    wrap: '#rp-mon-mem-wrap', brush: '#rp-mon-mem-brush', cross: '#rp-mon-mem-cross',
    dot: '#rp-mon-mem-hdot', dot2: null, tt: '#rp-mon-mem-tt', axis: '#rp-mon-mem-axis',
    axisStart: '#rp-mon-mem-axis-start', axisMid: '#rp-mon-mem-axis-mid', axisEnd: '#rp-mon-mem-axis-end',
    yaxis: '#rp-mon-mem-yaxis', ytickTop: '#rp-mon-mem-ytick-top', ytickMid: '#rp-mon-mem-ytick-mid', ytickBot: '#rp-mon-mem-ytick-bot',
  },
  net: {
    wrap: '#rp-mon-net-wrap', brush: '#rp-mon-net-brush', cross: '#rp-mon-net-cross',
    dot: '#rp-mon-net-hdot-rx', dot2: '#rp-mon-net-hdot-tx', tt: '#rp-mon-net-tt', axis: '#rp-mon-net-axis',
    axisStart: '#rp-mon-net-axis-start', axisMid: '#rp-mon-net-axis-mid', axisEnd: '#rp-mon-net-axis-end',
    yaxis: '#rp-mon-net-yaxis', ytickTop: '#rp-mon-net-ytick-top', ytickMid: '#rp-mon-net-ytick-mid', ytickBot: '#rp-mon-net-ytick-bot',
  },
};
export const CHART_KEYS = Object.keys(CHART_DOM);

// 每张图的坐标快照：{ count, ts, coords }（+ 内存当帧读数 / 网络双系列 rx,tx / 窗口边界）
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
  if (isL2Brushing()) { pendingChartMoves.clear(); return; }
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
  if (isL2Brushing() || !hs || !hs.active || !snap || !snap.count || !(rect.width > 0)) {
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
      if (isL2Brushing()) return;
      const snap = seriesSnapshots.get(key);
      if (!snap || !snap.count) return;
      const clientX = Number(e?.clientX);
      if (!Number.isFinite(clientX)) return;
      chartHoverState.set(key, { active: true, clientX });
      applyChartHover(key);
    };
    const trackMove = (e) => {
      if (handleChartZoomMove(key, e)) return;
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
    wrap.addEventListener('pointercancel', (e) => {
      handleChartZoomCancel(key, e);
      clear();
    });
  }
}

/// 切主机 / 切 L1 总览 / 主机断连：立刻收掉三张图的悬停浮层与保存的指针坐标。
export function clearChartHover() {
  cancelL2Brush();
  pendingChartMoves.clear();
  if (chartHoverRaf && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(chartHoverRaf); chartHoverRaf = 0; }
  chartHoverState.clear();
  chartHostKey = null;
  for (const key of CHART_KEYS) hideChartHover(key);
}

export function hasActiveMonitorHover() {
  return chartHoverState.size > 0 || pendingChartMoves.size > 0 || hasActiveL1Hover();
}

export function clearMonitorHover() {
  clearL1HoverOnly();
  clearChartHover();
}

export function syncChartHostKey(hoverKey) {
  if (chartHostKey === hoverKey) return;
  pendingChartMoves.clear();
  chartHoverState.clear();
  chartHostKey = hoverKey;
  clearL2Zoom();
  for (const key of CHART_KEYS) hideChartHover(key);
}
