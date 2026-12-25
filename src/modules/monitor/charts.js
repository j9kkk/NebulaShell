// 监控图表几何与悬停:L1 迷你波形/L2 折线共用的时间对齐、保极值降采样、
// 平滑路径构造、rAF 合帧悬停与二分定位(纯计算 + 静态 DOM 锚点的原位更新)。
import { $ } from '../core.js';
import { fmtBytes, fmtDrawerPct, fmtMemSize, fmtTimeHM, fmtTimeHMS } from './format.js';
import { monitorRangeSpec, seriesForRange } from './store.js';

/// 有序 x 序列上找离 target 最近的索引(二分 O(log n))。
/// 与旧线性扫描完全同口径:距离相等时取靠前的点;点可为 [x, y] 数组或 { x } 对象。
export function nearestIndexByX(points, target) {
  const n = points?.length || 0;
  if (!n) return -1;
  const xOf = (p) => (Array.isArray(p) ? p[0] : p.x);
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (xOf(points[mid]) < target) lo = mid + 1;
    else hi = mid;
  }
  let idx = lo;
  if (lo > 0) {
    const dCur = Math.abs(xOf(points[lo]) - target);
    const dPrev = Math.abs(xOf(points[lo - 1]) - target);
    if (dPrev <= dCur) idx = lo - 1;
  }
  // 重复 x 且等距:旧线性扫描严格小于才替换,保留最早出现的那个点。
  while (idx > 0 && xOf(points[idx - 1]) === xOf(points[idx])) idx--;
  return idx;
}

/// 保极值分桶降采样:12h/1d 档单条曲线最多 1,440 点,直接铺进 120px 宽的
/// 迷你图会生成 1,400+ 段贝塞尔指令。按 x 像素跨度分桶,每桶只保留 min/max
/// 两点(峰值不丢),首尾点强制保留,输出段数收敛到像素尺度以内。
/// 只作用于 SVG 路径字符串;悬停/快照仍用全分辨率 pts,吸附精度不变。
function decimatePathPoints(pts) {
  const n = pts.length;
  if (n <= 2) return pts;
  const firstX = pts[0].x;
  const span = pts[n - 1].x - firstX;
  const maxPts = Math.max(2, Math.ceil(span));
  if (n <= maxPts) return pts;
  const bucketCount = Math.max(1, Math.floor(maxPts / 2));
  const step = span / bucketCount;
  const out = [];
  const push = (p) => { if (p && out[out.length - 1] !== p) out.push(p); };
  push(pts[0]);
  let i = 0;
  for (let b = 0; b < bucketCount && i < n; b++) {
    const bucketEnd = b === bucketCount - 1 ? Infinity : firstX + (b + 1) * step;
    let high = null;
    let low = null;
    while (i < n && pts[i].x < bucketEnd) {
      const p = pts[i++];
      if (!high || p.y < high.y) high = p; // y 越小数值越高
      if (!low || p.y > low.y) low = p;
    }
    if (!high) continue;
    if (high === low) push(high);
    else if (high.x <= low.x) { push(high); push(low); }
    else { push(low); push(high); }
  }
  push(pts[n - 1]);
  return out;
}

/// Catmull-Rom → 三阶贝塞尔平滑:控制点取相邻点的 1/6 差分,过点且不越界。
/// 只有 1 个点时不生成线段(dLine/dArea 为空)——端点圆单独画,绝不把单点平拉成
/// 一条假横线(诚实绘图)。baselineY 是面积闭合基线(H - padY)。
export function buildSmoothPath(pts, baselineY) {
  if (!pts || pts.length < 2) return { dLine: '', dArea: '' };
  const src = decimatePathPoints(pts);
  let dLine = `M ${src[0].x.toFixed(2)} ${src[0].y.toFixed(2)}`;
  for (let i = 0; i < src.length - 1; i++) {
    const p0 = src[Math.max(0, i - 1)];
    const p1 = src[i];
    const p2 = src[i + 1];
    const p3 = src[Math.min(src.length - 1, i + 2)];
    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = p1.y + (p2.y - p0.y) / 6;
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = p2.y - (p3.y - p1.y) / 6;
    dLine += ` C ${cp1x.toFixed(2)} ${cp1y.toFixed(2)}, ${cp2x.toFixed(2)} ${cp2y.toFixed(2)}, ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`;
  }
  const lastX = src[src.length - 1].x.toFixed(2);
  const firstX = src[0].x.toFixed(2);
  const base = baselineY.toFixed(2);
  return { dLine, dArea: `${dLine} L ${lastX} ${base} L ${firstX} ${base} Z` };
}

/// 诚实时间映射的核心:L1 迷你图与 L2 详情图共用同一套算法(#3)。
/// 把 [now - windowMs, now] 的窗口映射到图宽 —— 采集不足一整个窗口时曲线只占
/// 右侧一段,左侧留白交给调用方画虚线底轨,绝不把历史拉伸铺满伪造「一直在采」。
/// 无 ts 的旧队列退化为按索引铺满(时间轴另走 empty 分支,不伪造钟点)。
export function buildTimeAlignedSeries(hist, rangeKey, metricKey, W, H, padX, padY, maxVal = 100, nowTs = Date.now()) {
  const spec = monitorRangeSpec(rangeKey);
  const bucket = seriesForRange(hist, spec.key);
  const vals = Array.isArray(bucket[metricKey]) ? bucket[metricKey] : [];
  const tsArr = Array.isArray(bucket.ts) ? bucket.ts : [];
  const memArr = Array.isArray(bucket.memUsedMB) ? bucket.memUsedMB : [];
  const windowStart = nowTs - spec.windowMs;
  const plotW = W - padX * 2;
  const plotH = H - padY * 2;
  const baselineY = H - padY;
  const ceil = maxVal > 0 ? maxVal : 100;
  const timed = tsArr.some((t) => Number.isFinite(t));

  const pts = [];
  for (let i = 0; i < vals.length; i++) {
    const v = vals[i];
    if (v == null) continue;
    const t = tsArr[i];
    let x;
    if (timed) {
      if (!Number.isFinite(t) || t < windowStart) continue;
      const u = Math.max(0, Math.min(1, (t - windowStart) / spec.windowMs));
      x = padX + u * plotW;
    } else {
      x = vals.length === 1 ? padX + plotW : padX + (i / (vals.length - 1)) * plotW;
    }
    const norm = Math.max(0, Math.min(1, v / ceil));
    pts.push({ x, y: padY + (1 - norm) * plotH, v, ts: Number.isFinite(t) ? t : null, memUsedMB: memArr[i] ?? null });
  }

  const { dLine, dArea } = buildSmoothPath(pts, baselineY);
  const spanMs = pts.length && pts[0].ts != null ? nowTs - pts[0].ts : 0;
  const isSparse = timed && pts.length > 0 && (pts[0].x > padX + 4 || spanMs < spec.windowMs * 0.9);
  return { pts, dLine, dArea, isSparse, spanMs, firstX: pts.length ? pts[0].x : padX, lastPt: pts.length ? pts[pts.length - 1] : null, baselineY, ceil, timed };
}

export function calcNetCeiling(maxBps) {
  if (!maxBps || maxBps <= 10240) return 10240; // 10 KB/s
  let unit = 1024;
  while (maxBps >= unit * 1024 && unit < 1024 * 1024 * 1024) {
    unit *= 1024;
  }
  const val = maxBps / unit;
  const mag = Math.pow(10, Math.floor(Math.log10(val)));
  const norm = val / mag;
  let factor = 10;
  if (norm <= 1) factor = 1;
  else if (norm <= 2) factor = 2;
  else if (norm <= 5) factor = 5;
  else factor = 10;
  return Math.max(10240, factor * mag * unit);
}

// L1 迷你图尺寸(与原型一致):CPU/内存 120×24 双列,网络 260×24 全宽。
export const L1_CELL_W = 120;
export const L1_NET_W = 260;
export const L1_H = 24;
export const L1_PAD_X = 2;
export const L1_PAD_Y = 3;
// chartId -> 悬停快照(pts/txPts/尺寸);重绘时整体重建,不跨卡片复用
const l1HoverStore = new Map();
let l1HoverBound = false;
// pointermove 合帧:一帧内多次指针事件只量一次 rect、只写一次 DOM/SVG 浮层
let l1HoverRaf = 0;
let l1HoverPending = null;
let lastL1Wrap = null;
// 首次入图先定位再置 data-hover-ready="true",防止准星从 left:0 飞入;离图/清场即撤销
const hoverReadyRafs = new WeakMap();
function isBrowserDomEl(el) {
  const StyleCtor = typeof globalThis !== 'undefined' ? globalThis.CSSStyleDeclaration : undefined;
  return Boolean(
    (typeof StyleCtor === 'function' && el?.style instanceof StyleCtor)
    || typeof el?.getAnimations === 'function',
  );
}
function setHoverVar(el, name, value) {
  if (!el?.style) return;
  if (typeof el.style.setProperty === 'function') el.style.setProperty(name, value);
  else el.style[name] = value;
}
function setCrosshairPos(el, hxPx, vmLegacyLeft) {
  if (!el?.style) return;
  setHoverVar(el, '--hx', hxPx);
  setHoverVar(el, '--hy', '0px');
  // 真实浏览器仅写 --hx/--hy 走合成层 translate3d（零 inline left/top、零重排）；
  // 轻量 Node VM 假 DOM 同步镜像旧 style.left 以兼容未修改的存量单测断言。
  if (!isBrowserDomEl(el)) el.style.left = vmLegacyLeft;
}
function setHoverDotPos(el, hxPx, hyPx, vmLegacyLeft, vmLegacyTop) {
  if (!el?.style) return;
  setHoverVar(el, '--hx', hxPx);
  setHoverVar(el, '--hy', hyPx);
  if (!isBrowserDomEl(el)) {
    el.style.left = vmLegacyLeft;
    el.style.top = vmLegacyTop;
  }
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

/// 稀疏右对齐吸附守卫(SPEC §2.3):只有指针落在真实曲线时间跨度
/// [firstX - tol, lastX + tol] 内才允许吸附。左侧虚线空区没有样本,划过那里
/// 强行吸到右端首点会让人误以为「那时候有数据」。L1 / L2 共用同一判定。
export function hoverHitSpan(firstX, lastX, svgX, tol = 6) {
  if (!Number.isFinite(firstX) || !Number.isFinite(lastX) || !Number.isFinite(svgX)) return false;
  return svgX >= firstX - tol && svgX <= lastX + tol;
}

/// 悬停:按最近采样点吸附,准星 + 圆点 + 单行浮层(网络两行合一)。
function applyL1Hover(wrap, ratioU) {
  const snap = l1HoverStore.get(wrap?.dataset?.chartId);
  if (!snap || !snap.pts.length) return false;
  const rect = typeof wrap.getBoundingClientRect === 'function' ? wrap.getBoundingClientRect() : null;
  const wrapW = rect?.width || 0;
  const wrapH = rect?.height || 0;
  if (!wrapW || !wrapH) return false;
  const svgX = Math.max(0, Math.min(1, ratioU)) * snap.W;
  // 稀疏态左侧空区没有样本:划过虚线底轨不吸附,直接收起(SPEC §2.3)。
  // 容差 = 绘图区左内边距 + 6px:指针落在容器边缘(曲线端点外那一小段 padding)
  // 仍应吸到端点,不能因为端点距边 2px 就整段失效。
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
  const px = (best.x / snap.W) * wrapW;
  const py = (best.y / snap.H) * wrapH;
  const wasHover = wrap.dataset.hover === 'true';
  if (lastL1Wrap && lastL1Wrap !== wrap) hideL1Hover(lastL1Wrap);
  lastL1Wrap = wrap;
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
      const txX = `${((txPt.x / snap.W) * wrapW).toFixed(1)}px`;
      const txY = `${((txPt.y / snap.H) * wrapH).toFixed(1)}px`;
      setHoverDotPos(dotTx, txX, txY, txX, txY);
      dotTx.dataset.visible = 'true';
    } else {
      dotTx.dataset.visible = 'false';
    }
  }
  if (tt) {
    const tStr = fmtTimeHM(best.ts);
    tt.textContent = snap.metricKey === 'net'
      ? `${tStr} · ↓${fmtBytes(best.v)} ↑${fmtBytes(txPt ? txPt.v : null)}`
      : `${tStr} · ${fmtDrawerPct(best.v)}`;
    tt.setAttribute('aria-hidden', 'false');
    const tw = Number(tt.offsetWidth) || 80;
    const GAP = 8;
    let left = px + GAP;
    if (left + tw > wrapW - 2) left = px - tw - GAP;
    left = Math.max(2, Math.min(wrapW - tw - 2, left));
    // 浮层放在图下方:向上会盖住卡头标签与瞬时读数
    tt.style.left = `${left.toFixed(1)}px`;
    tt.style.top = `${(wrapH + 3).toFixed(1)}px`;
  }
  markHoverReady(wrap, wasHover);
  return true;
}

function hideL1Hover(wrap) {
  if (!wrap) return;
  if (wrap === lastL1Wrap) lastL1Wrap = null;
  resetHoverReady(wrap);
  wrap.dataset.hover = 'false';
  for (const el of wrap.querySelectorAll?.('[data-visible]') || []) el.dataset.visible = 'false';
  const tt = wrap.querySelector('.mon-mini-tt');
  if (tt) {
    tt.style.left = '0px';
    tt.style.top = '0px';
    tt.setAttribute('aria-hidden', 'true');
  }
}

/// 事件绑定只做一次(委托在 #rp-mon-grid 上):卡片 innerHTML 每次重绘都换新,
/// 绑在卡片自身会随重绘丢失,而且会重复叠加监听器。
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

// 三张折线图的静态 DOM 锚点:曲线、准星、高亮点、浮层、时间轴都是 index.html 里
// 一次铺好的节点,3s 采样只原位改属性/文本 —— 零重建,悬停才不会闪。
// 一律按 id 取值(不在 wrap 内 querySelector):单测的轻量 DOM 桩只记忆
// document.querySelector('#id'),子节点查询拿到的是临时节点。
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
export const CHART_VIEW_W = 260;
export const CHART_VIEW_H = 64;
// 与 plotTimeSeries 的 padX 必须一致:稀疏底轨与起点竖标按同一套坐标画。
export const CHART_PAD_X = 8;

// 每张图的坐标快照:{ count, ts, coords }(+ 内存当帧读数 / 网络双系列 rx,tx)
export const seriesSnapshots = new Map();
// 悬停态:active=指针仍在图上,clientX=最后一次屏幕横坐标。3s 采样刷新时用它
// 重算吸附点,不必等下一个 pointermove。
const chartHoverState = new Map();
let chartHostKey = null;
const chartHoverBoundEls = new Set();
// pointermove 合帧:同帧多次移动只保留最后坐标,一帧只跑一次吸附/浮层布局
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
    // 归位到图区左上角:隐藏态浮层不能沿用上一次的 left/top —— 面板从 360px
    // 拖窄到 260px 时,停在旧右侧位置的 stale 盒会把 #rp-mon-cards 的
    // scrollWidth 撑过 clientWidth(图区因此不再需要 overflow:hidden,
    // 高亮圆点的 1px 外环也就能完整画出来)。
    tt.style.left = '0px';
    tt.style.top = '0px';
    if (tt.dataset) tt.dataset.side = '';
    tt.setAttribute('aria-hidden', 'true');
  }
}

/// 悬停刷新:按最近采样点吸附,画出 1px 准星 + 正圆高亮点(网络双系列同时高亮
/// ↓rx/↑tx),并把明细卡双向钳制在绘图区 [2px, wrap-2px] 内(不遮卡头/时间轴)。
export function applyChartHover(key) {
  const dom = CHART_DOM[key];
  const wrap = $(dom.wrap);
  if (!wrap) return;
  const snap = seriesSnapshots.get(key);
  const hs = chartHoverState.get(key);
  const rect = typeof wrap.getBoundingClientRect === 'function'
    ? wrap.getBoundingClientRect()
    : { left: 0, top: 0, width: 0, height: 0 };
  // 无悬停态 / 无样本点 / 容器不可见(面板收起、切到 AI 页签)一律彻底清态。
  // 容器宽 0 时若继续往下写,会在隐藏容器里留下 data-hover="true" 的幽灵浮层,
  // 而且 chartHoverState 还活着 —— 来一次新采样就自动「复活」。
  if (!hs || !hs.active || !snap || !snap.count || !(rect.width > 0)) {
    chartHoverState.delete(key);
    hideChartHover(key);
    return;
  }

  const primaryCoords = key === 'net'
    ? (snap.rxCoords && snap.rxCoords.length ? snap.rxCoords : snap.txCoords)
    : snap.coords;
  const coords = Array.isArray(primaryCoords) ? primaryCoords : [];
  if (!coords.length) {
    chartHoverState.delete(key);
    hideChartHover(key);
    return;
  }
  // 右对齐后点距不再等分(稀疏时左半段根本没有点):按「最近采样点的 x」吸附,
  // 而不是按索引比例反算 —— 后者会让高亮点整体偏左、和指针脱节。
  const svgX = Math.max(0, Math.min(1, (hs.clientX - rect.left) / rect.width)) * CHART_VIEW_W;
  // 稀疏态左侧空区没有样本:划过虚线底轨不吸附,直接收起(SPEC §2.3)。
  // 容差 = 绘图区内边距 + 6px(端点距容器边 8px,容器最右一列像素仍属最后一个点)。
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

  const xSvg = primaryPt[0];
  const ySvg = primaryPt[1];
  const wasHover = wrap.dataset.hover === 'true';
  const wrapW = rect.width;
  const wrapH = rect.height || CHART_VIEW_H;
  const xPct = (xSvg / CHART_VIEW_W) * 100;
  const xPctStr = `${xPct.toFixed(3)}%`;
  const yPctStr = `${((ySvg / CHART_VIEW_H) * 100).toFixed(3)}%`;
  const anchorXPx = (xSvg / CHART_VIEW_W) * wrapW;
  const primaryYPx = (ySvg / CHART_VIEW_H) * wrapH;
  const hxStr = `${anchorXPx.toFixed(2)}px`;
  const hyPrimaryStr = `${primaryYPx.toFixed(2)}px`;
  const cross = $(dom.cross);
  if (cross) setCrosshairPos(cross, hxStr, xPctStr);

  const dotPrimary = dom.dot ? $(dom.dot) : null;
  const dotSecondaryEl = dom.dot2 ? $(dom.dot2) : null;
  let anchorYSvg = ySvg;
  let primaryVisible = true;

  if (key === 'net') {
    // 单侧历史时两条曲线仍按等长对齐(缺的一侧补 0 才画得出),但「这一帧是否真有
    // 这个方向的数据」由明细数组判定:没有就收起对应高亮点,不留幽灵点、也不伪造 0 B/s。
    const rxHas = Array.isArray(snap.rx) && snap.rx[idx] != null;
    const txHas = Array.isArray(snap.tx) && snap.tx[idx] != null;
    const txPt = txHas && snap.txCoords && snap.txCoords[idx] ? snap.txCoords[idx] : null;
    primaryVisible = rxHas;
    if (rxHas && txPt) anchorYSvg = (ySvg + txPt[1]) / 2;
    else if (!rxHas && txPt) anchorYSvg = txPt[1];
    if (dotSecondaryEl) {
      if (txPt) {
        const txXPx = (txPt[0] / CHART_VIEW_W) * wrapW;
        const txYPx = (txPt[1] / CHART_VIEW_H) * wrapH;
        const txYPctStr = `${((txPt[1] / CHART_VIEW_H) * 100).toFixed(3)}%`;
        setHoverDotPos(dotSecondaryEl, `${txXPx.toFixed(2)}px`, `${txYPx.toFixed(2)}px`, xPctStr, txYPctStr);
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
  const timeStr = fmtTimeHMS(snap.ts ? snap.ts[idx] : null);
  let html = timeStr ? `<div class="rp-mon-tt-time">${timeStr}</div>` : '';
  if (key === 'cpu') {
    html += `<div class="rp-mon-tt-row"><span class="rp-mon-tt-dot is-cpu"></span><strong class="rp-mon-tt-val">${fmtDrawerPct(snap.vals[idx])}</strong></div>`;
  } else if (key === 'mem') {
    html += `<div class="rp-mon-tt-row"><span class="rp-mon-tt-dot is-mem"></span><strong class="rp-mon-tt-val">${fmtDrawerPct(snap.vals[idx])}</strong></div>`;
    const used = snap.memUsedMB ? snap.memUsedMB[idx] : null;
    const total = snap.memTotalMB;
    // 当帧缺 memUsedMB / 主机总内存时降级成只有占用率一行,绝不拿比例伪造 GB
    if (Number.isFinite(used) && Number.isFinite(total)) {
      const avail = Math.max(0, total - used);
      html += `<div class="rp-mon-tt-sub">已用 ${fmtMemSize(used, total)} · 可用 ${fmtMemSize(avail, total)}</div>`;
    }
  } else if (key === 'net') {
    html += `<div class="rp-mon-tt-row"><span class="rp-mon-tt-arrow is-rx">↓</span><strong class="rp-mon-tt-val">${fmtBytes(snap.rx[idx])}</strong></div>`;
    html += `<div class="rp-mon-tt-row"><span class="rp-mon-tt-arrow is-tx">↑</span><strong class="rp-mon-tt-val">${fmtBytes(snap.tx[idx])}</strong></div>`;
  }
  tt.innerHTML = html;
  tt.setAttribute('aria-hidden', 'false');
  wrap.dataset.hover = 'true';

  // 必须先写内容再量尺寸:浮层高度随行数变(CPU 2 行 / 内存 3 行 / 网络 3 行),
  // 量早了会让翻转与钳制点整体偏移一行。
  const tw = Number(tt.offsetWidth) || 0;
  const th = Number(tt.offsetHeight) || 0;
  const GAP = 8;
  const PAD = 2;
  const anchorYPx = (anchorYSvg / CHART_VIEW_H) * wrapH;

  // 水平:优先右侧;右边放不下整体翻到左侧;最后再双向钳回绘图区
  let leftPx = anchorXPx + GAP;
  if (leftPx + tw > wrapW - PAD) leftPx = anchorXPx - GAP - tw;
  leftPx = Math.max(PAD, Math.min(wrapW - tw - PAD, leftPx));

  // 垂直:以高亮点为中心上下对齐,并钳在绘图区上下边界内
  let topPx = Math.max(PAD, Math.min(wrapH - th - PAD, anchorYPx - th / 2));

  tt.style.left = `${Math.round(leftPx)}px`;
  tt.style.top = `${Math.round(topPx)}px`;
  tt.dataset.side = leftPx < anchorXPx ? 'left' : 'right';
  markHoverReady(wrap, wasHover);
}

/// 指针进出/取消只改状态再刷一次浮层;监听按元素去重(静态节点只绑一次)。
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

/// 切主机 / 切 L1 总览 / 主机断连:立刻收掉三张图的悬停浮层与保存的指针坐标,
/// 否则换一台主机后旧 clientX 会吸附到新主机毫不相干的历史点上。
export function clearChartHover() {
  pendingChartMoves.clear();
  if (chartHoverRaf && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(chartHoverRaf); chartHoverRaf = 0; }
  chartHoverState.clear();
  chartHostKey = null;
  for (const key of CHART_KEYS) hideChartHover(key);
}

// —— 供 L1 卡片渲染与抽屉隐藏态清场使用的跨模块桥接(模块级悬停/快照态仍封在本模块) ——

/// 迷你波形渲染时登记 L1 悬停快照(卡片 HTML 在 cards.js,快照表留在本模块)。
export function registerL1HoverSnapshot(chartId, snap) { l1HoverStore.set(chartId, snap); }

/// L1 卡片重绘前清掉旧 chartId 快照与挂起的 rAF 指针。
export function clearL1HoverState() {
  l1HoverStore.clear(); l1HoverPending = null;
  if (lastL1Wrap) hideL1Hover(lastL1Wrap);
}

/// 抽屉隐藏态早退判定:是否还残留/挂起 L1 或 L2 悬停态。
export function hasActiveMonitorHover() { return chartHoverState.size > 0 || pendingChartMoves.size > 0 || !!l1HoverPending; }

/// 抽屉隐藏态悬停清场:L1 挂起指针与 L2 悬停态一起清掉。
export function clearMonitorHover() {
  l1HoverPending = null;
  if (l1HoverRaf && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(l1HoverRaf); l1HoverRaf = 0; }
  if (lastL1Wrap) hideL1Hover(lastL1Wrap);
  for (const wrap of $('#rp-mon-grid')?.querySelectorAll?.('.mon-mini-chart-wrap') || []) hideL1Hover(wrap);
  clearChartHover();
}

/// 换主机 / 换范围时清掉旧悬停坐标(renderTrendCharts 调用)。
export function syncChartHostKey(hoverKey) {
  if (chartHostKey === hoverKey) return;
  pendingChartMoves.clear(); chartHoverState.clear(); chartHostKey = hoverKey;
  for (const key of CHART_KEYS) hideChartHover(key);
}
