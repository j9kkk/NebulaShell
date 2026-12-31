// L2 折线图时间轴框选缩放（Brush/Zoom）状态机与重置交互：
// idle -> armed -> brushing -> commit/cancel，三张图联动高亮选区，空轨守卫拒绝空白缩放，
// Esc 仅在监控抽屉作用域生效，绝不拦截终端（如 vim）内的 Esc。
import { $ } from '../core.js';
import { isOverlayOpen } from '../overlay-manager.js';
import { seriesForRange } from './store.js';
import { CHART_PAD_X, CHART_VIEW_W, isSampleInWindow, selectSeriesTierForWindow } from './charts-series.js';

const BRUSH_DRAG_THRESHOLD_PX = 6;
const MIN_ZOOM_SPAN_MS = 6_000;

let l2Zoom = null; // { hostKey, rangeKey, startTs, endTs } | null
let brushState = null;
let brushRaf = 0;
let zoomEscapeBound = false;
const zoomBoundEls = new Set();

let zoomHooks = {
  chartDom: null,
  snapshots: null,
  getScope: () => null,
  hideAllHover: () => {},
  isHoverActive: () => false,
  onZoomChange: () => {},
};

export function getL2Zoom(hostKey, rangeKey) {
  if (!l2Zoom) return null;
  if (hostKey != null && l2Zoom.hostKey !== hostKey) return null;
  if (rangeKey != null && l2Zoom.rangeKey !== rangeKey) return null;
  return l2Zoom;
}

export function hasL2Zoom() { return !!l2Zoom; }
export function isL2Brushing() { return !!brushState?.brushing; }

function hideBrushBands() {
  if (!zoomHooks.chartDom) return;
  for (const dom of Object.values(zoomHooks.chartDom)) {
    const brush = dom.brush ? $(dom.brush) : null;
    if (brush) {
      if (brush.dataset) brush.dataset.active = 'false';
      if (brush.style) { brush.style.left = '0px'; brush.style.width = '0px'; }
    }
    const wrap = dom.wrap ? $(dom.wrap) : null;
    if (wrap?.dataset) delete wrap.dataset.brushing;
  }
}

export function cancelL2Brush() {
  if (brushRaf && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(brushRaf);
    brushRaf = 0;
  }
  const st = brushState;
  brushState = null;
  if (st?.brushing && st.wrap && st.pointerId != null) {
    try { st.wrap.releasePointerCapture?.(st.pointerId); } catch { /* ignore */ }
  }
  hideBrushBands();
  return !!st?.brushing;
}

export function clearL2Zoom() {
  cancelL2Brush();
  const had = !!l2Zoom;
  l2Zoom = null;
  return had;
}

export function syncL2ZoomScope(hostKey, rangeKey) {
  if (!l2Zoom) return;
  if (l2Zoom.hostKey !== hostKey || l2Zoom.rangeKey !== rangeKey) {
    clearL2Zoom();
  }
}

function clientXToPlotU(clientX, rect) {
  if (!rect || !(rect.width > 0)) return 0;
  const svgX = ((clientX - rect.left) / rect.width) * CHART_VIEW_W;
  return Math.max(0, Math.min(1, (svgX - CHART_PAD_X) / (CHART_VIEW_W - 2 * CHART_PAD_X)));
}

function flushBrushBands() {
  brushRaf = 0;
  const st = brushState;
  if (!st || !st.brushing || !zoomHooks.chartDom) return;
  const u0 = clientXToPlotU(st.startClientX, st.rect);
  const u1 = clientXToPlotU(st.curClientX, st.rect);
  const lo = Math.min(u0, u1);
  const hi = Math.max(u0, u1);
  for (const dom of Object.values(zoomHooks.chartDom)) {
    const wrap = dom.wrap ? $(dom.wrap) : null;
    const brush = dom.brush ? $(dom.brush) : null;
    if (!wrap || !brush) continue;
    const wRect = typeof wrap.getBoundingClientRect === 'function' ? wrap.getBoundingClientRect() : null;
    const wrapW = wRect?.width || 0;
    if (!wrapW) continue;
    const padPx = (CHART_PAD_X / CHART_VIEW_W) * wrapW;
    const plotPx = Math.max(1, wrapW - 2 * padPx);
    const leftPx = padPx + lo * plotPx;
    const widthPx = Math.max(2, (hi - lo) * plotPx);
    if (brush.style) {
      brush.style.left = `${leftPx.toFixed(1)}px`;
      brush.style.width = `${widthPx.toFixed(1)}px`;
    }
    if (brush.dataset) brush.dataset.active = 'true';
  }
}

function scheduleBrushBands() {
  if (brushRaf) return;
  if (typeof requestAnimationFrame === 'function') {
    brushRaf = requestAnimationFrame(flushBrushBands);
  } else {
    flushBrushBands();
  }
}

function countSamplesInWindow(hist, rangeKey, startTs, endTs, frozenAt) {
  const tier = selectSeriesTierForWindow(hist, rangeKey, { startTs, endTs, frozenAt });
  const series = seriesForRange(hist, tier.key);
  const ts = Array.isArray(series?.ts) ? series.ts : [];
  const coarseBucketMs = tier.bucketKey === 'raw3s' ? 0 : (tier.bucketMs || 0);
  const lastIdx = ts.length - 1;
  let count = 0;
  for (let i = 0; i < ts.length; i++) {
    if (!isSampleInWindow(ts[i], startTs, endTs, {
      bucketMs: coarseBucketMs,
      isZoomed: true,
      isTail: i === lastIdx,
      frozenAt,
    })) continue;
    if (
      series.cpu?.[i] != null
      || series.mem?.[i] != null
      || series.rx?.[i] != null
      || series.tx?.[i] != null
    ) {
      count += 1;
      if (count >= 2) return count;
    }
  }
  return count;
}

function commitBrush(st, endClientX) {
  const u0 = clientXToPlotU(st.startClientX, st.rect);
  const u1 = clientXToPlotU(Number.isFinite(endClientX) ? endClientX : st.curClientX, st.rect);
  const spanActive = st.activeEndTs - st.activeStartTs;
  if (!(spanActive > 0)) return false;
  let t0 = st.activeStartTs + Math.min(u0, u1) * spanActive;
  let t1 = st.activeStartTs + Math.max(u0, u1) * spanActive;
  if (t1 - t0 < MIN_ZOOM_SPAN_MS) {
    const mid = (t0 + t1) / 2;
    t0 = Math.max(st.activeStartTs, mid - MIN_ZOOM_SPAN_MS / 2);
    t1 = Math.min(st.activeEndTs, t0 + MIN_ZOOM_SPAN_MS);
    t0 = Math.max(st.activeStartTs, t1 - MIN_ZOOM_SPAN_MS);
  }
  t0 = Math.round(t0);
  t1 = Math.round(t1);
  if (!(t1 > t0)) return false;
  const scope = zoomHooks.getScope?.();
  if (!scope || !scope.hostKey || !scope.rangeKey) return false;
  const frozenAt = Date.now();
  if (countSamplesInWindow(scope.hist, scope.rangeKey, t0, t1, frozenAt) < 2) {
    return false;
  }
  l2Zoom = { hostKey: scope.hostKey, rangeKey: scope.rangeKey, startTs: t0, endTs: t1, frozenAt };
  zoomHooks.onZoomChange?.();
  return true;
}

function isTerminalOrEditableFocus(activeEl) {
  if (!activeEl) return false;
  if (activeEl.isContentEditable === true) return true;
  const tag = String(activeEl.tagName || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (activeEl.classList?.contains?.('xterm-helper-textarea') || activeEl.classList?.contains?.('xterm')) return true;
  if (typeof activeEl.closest === 'function') {
    if (activeEl.closest('.xterm, .xterm-helper-textarea, .term-pane:not(.file-pane), input, textarea, select, [contenteditable="true"]')) {
      return true;
    }
  }
  return false;
}

function handleWindowEscape(e) {
  if (!e || e.key !== 'Escape' || e.isComposing || e.defaultPrevented) return;
  const body = typeof document !== 'undefined' ? document.body : null;
  if (body?.classList?.contains('modal-open')) return;
  const ctx = $('#ctx-menu');
  if (ctx && !ctx.classList?.contains('hidden')) return;
  if (isOverlayOpen('monitor-switcher')) return;

  const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
  // 终端（如 xterm/vim）或任意输入控件持焦时绝不拦截 Escape（包括正在拖拽框选时也不 preventDefault/stopPropagation）。
  if (isTerminalOrEditableFocus(activeEl)) {
    if (brushState?.brushing) cancelL2Brush();
    return;
  }

  if (brushState?.brushing) {
    e.preventDefault?.();
    e.stopPropagation?.();
    cancelL2Brush();
    return;
  }
  if (!l2Zoom) return;
  const panel = $('#ai-panel');
  if (!panel || panel.classList?.contains('hidden') || panel.dataset?.tab !== 'monitor') return;
  const l2 = $('#rp-mon-l2');
  if (!l2 || l2.classList?.contains('hidden')) return;

  const monPage = $('#rp-monitor');
  const focusInMonitor = !!(
    activeEl
    && ((monPage && typeof monPage.contains === 'function' && monPage.contains(activeEl))
      || (typeof panel.contains === 'function' && panel.contains(activeEl)))
  );
  const focusIsBodyOrNull = !activeEl || activeEl === body || activeEl === document?.documentElement;
  const overlayMode = !!body?.classList?.contains('rp-overlay');
  const hoverActive = !!zoomHooks.isHoverActive?.();
  if (!focusInMonitor && !(focusIsBodyOrNull && (hoverActive || overlayMode))) return;

  e.preventDefault?.();
  e.stopPropagation?.();
  clearL2Zoom();
  zoomHooks.onZoomChange?.();
}

function handleWindowPointerEnd(e) {
  if (!brushState) return;
  if (brushState.pointerId != null && e?.pointerId != null && e.pointerId !== brushState.pointerId) return;
  const st = brushState;
  const wasBrushing = cancelL2Brush();
  if (wasBrushing && e?.type === 'pointerup') {
    commitBrush(st, Number(e?.clientX));
  }
}

export function handleChartZoomMove(key, e) {
  if (!brushState || brushState.key !== key) return false;
  if (brushState.pointerId != null && e?.pointerId != null && e.pointerId !== brushState.pointerId) return false;
  // 左键已在图外松开时（未触发 6px 捕获）立刻撤销 armed 态，恢复正常悬停。
  if (typeof e?.buttons === 'number' && (e.buttons & 1) === 0) {
    cancelL2Brush();
    return false;
  }
  const clientX = Number(e?.clientX);
  if (!Number.isFinite(clientX)) return brushState.brushing;
  brushState.curClientX = clientX;
  if (!brushState.brushing) {
    if (Math.abs(clientX - brushState.startClientX) < BRUSH_DRAG_THRESHOLD_PX) return false;
    brushState.brushing = true;
    if (brushState.pointerId != null) {
      try { brushState.wrap?.setPointerCapture?.(brushState.pointerId); } catch { /* ignore */ }
    }
    if (brushState.wrap?.dataset) brushState.wrap.dataset.brushing = 'true';
    zoomHooks.hideAllHover?.();
  }
  scheduleBrushBands();
  return true;
}

export function handleChartZoomCancel(key, e) {
  if (!brushState || brushState.key !== key) return;
  if (brushState.pointerId != null && e?.pointerId != null && e.pointerId !== brushState.pointerId) return;
  cancelL2Brush();
}

export function bindChartZoom(hooks) {
  zoomHooks = { ...zoomHooks, ...hooks };
  if (!zoomEscapeBound && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    zoomEscapeBound = true;
    // 捕获期注册在 window 上：窄屏 rp-overlay 下先于 overlay-manager（document 捕获）消费第 1 次 Esc。
    window.addEventListener('keydown', handleWindowEscape, true);
    // 图外松开或取消指针时立即回收 armed 态，避免残留触发误框选。
    window.addEventListener('pointerup', handleWindowPointerEnd);
    window.addEventListener('pointercancel', handleWindowPointerEnd);
    window.addEventListener('blur', cancelL2Brush);
  }
  const { chartDom, snapshots } = zoomHooks;
  if (!chartDom || !snapshots) return;

  for (const key of Object.keys(chartDom)) {
    const wrap = $(chartDom[key].wrap);
    if (!wrap || typeof wrap.addEventListener !== 'function') continue;
    if (zoomBoundEls.has(wrap)) continue;
    zoomBoundEls.add(wrap);

    wrap.addEventListener('pointerdown', (e) => {
      if ((e?.button ?? 0) !== 0 || e?.isPrimary === false) return;
      const snap = snapshots.get(key);
      if (
        !snap
        || snap.count < 2
        || snap.timed === false
        || !Number.isFinite(snap.windowStart)
        || !Number.isFinite(snap.windowEnd)
        || !(snap.windowEnd > snap.windowStart)
      ) {
        return;
      }
      const clientX = Number(e?.clientX);
      if (!Number.isFinite(clientX)) return;
      const rect = typeof wrap.getBoundingClientRect === 'function' ? wrap.getBoundingClientRect() : null;
      if (!rect || !(rect.width > 0)) return;
      // pointerdown 阶段不 preventDefault / 不 setPointerCapture，保留 dblclick 与普通悬停点击。
      brushState = {
        key,
        pointerId: e.pointerId ?? null,
        startClientX: clientX,
        curClientX: clientX,
        wrap,
        rect,
        activeStartTs: snap.windowStart,
        activeEndTs: snap.windowEnd,
        brushing: false,
      };
    });

    wrap.addEventListener('pointerup', (e) => {
      if (!brushState || brushState.key !== key) return;
      if (brushState.pointerId != null && e?.pointerId != null && e.pointerId !== brushState.pointerId) return;
      const st = brushState;
      const wasBrushing = cancelL2Brush();
      if (wasBrushing) commitBrush(st, Number(e?.clientX));
    });

    wrap.addEventListener('dblclick', () => {
      if (!l2Zoom) return;
      clearL2Zoom();
      zoomHooks.onZoomChange?.();
    });
  }
}
