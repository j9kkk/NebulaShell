// 监控图表纯序列与几何计算（无 DOM 依赖）：
// 时间对齐坐标映射、保极值分桶降采样、Catmull-Rom 平滑路径、网络量程上限、
// 有序序列二分吸附、稀疏悬停区间守卫以及 L1/L2 浮层文案与双向钳制布局计算。
import { fmtBytes, fmtDrawerPct, fmtMemSize, fmtTimeHM, fmtTimeHMS } from './format.js';
import { monitorRangeSpec, seriesForRange } from './store.js';

// L1 迷你图尺寸（与原型一致）：CPU/内存 120×24 双列，网络 260×24 全宽。
export const L1_CELL_W = 120;
export const L1_NET_W = 260;
export const L1_H = 24;
export const L1_PAD_X = 2;
export const L1_PAD_Y = 3;

// L2 折线图固定 viewBox 坐标系；CHART_PAD_X 与 plotTimeSeries 必须一致。
export const CHART_VIEW_W = 260;
export const CHART_VIEW_H = 64;
export const CHART_PAD_X = 8;

/// 有序 x 序列上找离 target 最近的索引（二分 O(log n)）。
/// 与旧线性扫描完全同口径：距离相等时取靠前的点；点可为 [x, y] 数组或 { x } 对象。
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
  // 重复 x 且等距：旧线性扫描严格小于才替换，保留最早出现的那个点。
  while (idx > 0 && xOf(points[idx - 1]) === xOf(points[idx])) idx--;
  return idx;
}

/// 保极值分桶降采样：12h/1d 档单条曲线最多 1,440 点，直接铺进 120px 宽的
/// 迷你图会生成 1,400+ 段贝塞尔指令。按 x 像素跨度分桶，每桶只保留 min/max
/// 两点（峰值不丢），首尾点强制保留，输出段数收敛到像素尺度以内。
/// 只作用于 SVG 路径字符串；悬停/快照仍用全分辨率 pts，吸附精度不变。
export function decimatePathPoints(pts) {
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

/// Catmull-Rom → 三阶贝塞尔平滑：控制点取相邻点的 1/6 差分，过点且不越界。
/// 只有 1 个点时不生成线段（dLine/dArea 为空）—— 端点圆单独画，绝不把单点平拉成
/// 一条假横线（诚实绘图）。baselineY 是面积闭合基线（H - padY）。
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

/// 网络 Y 轴紧凑刻度（去掉 `/s`，保证 260px 窄抽屉内宽度 <= 30px）。
export function fmtYAxisBytes(bps) {
  if (bps == null || !Number.isFinite(bps)) return '–';
  if (bps <= 0) return '0';
  return fmtBytes(bps).replace(/\/s$/, '');
}

/// L1 跨主机悬停时间匹配容差：覆盖 3s 活动 / 10s-15s 后台 / 30s 隐藏档中点与 RTT 抖动，同时拒绝滞后 >20s 的断采主机。
export function syncMatchToleranceMs(bucketMs) {
  return Math.max(20_000, Math.round((bucketMs || 3_000) * 1.5));
}

/// 有序时间戳序列上找离 targetTs 最近且落在 tolMs 容差内的索引（二分 O(log n)）；无匹配返回 -1。
export function nearestIndexByTs(points, targetTs, tolMs = 20_000) {
  const n = points?.length || 0;
  if (!n || !Number.isFinite(targetTs) || !(tolMs >= 0)) return -1;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const mt = points[mid]?.ts;
    if (!Number.isFinite(mt) || mt < targetTs) lo = mid + 1;
    else hi = mid;
  }
  let best = -1;
  let bestDist = Infinity;
  for (const cand of [lo - 1, lo, lo + 1]) {
    if (cand < 0 || cand >= n) continue;
    const t = points[cand]?.ts;
    if (!Number.isFinite(t)) continue;
    const d = Math.abs(t - targetTs);
    if (d < bestDist || (d === bestDist && (best < 0 || cand < best))) {
      bestDist = d;
      best = cand;
    }
  }
  return best >= 0 && bestDist <= tolMs ? best : -1;
}

function firstFiniteTs(tsArr) {
  if (!Array.isArray(tsArr)) return null;
  for (let i = 0; i < tsArr.length; i++) {
    if (Number.isFinite(tsArr[i])) return tsArr[i];
  }
  return null;
}

function hasTieredHistory(v) {
  return !!v && !Array.isArray(v) && !!(v.raw3s || v.bucket30s || v.bucket5m);
}

/// 读取主机最细粒度 raw3s（或旧扁平结构）的最后一条有效采样时间戳，用于滞后判定。
export function latestRawSampleTs(hist) {
  const ts = hasTieredHistory(hist) ? hist?.raw3s?.ts : hist?.ts;
  if (!Array.isArray(ts)) return null;
  for (let i = ts.length - 1; i >= 0; i--) {
    if (Number.isFinite(ts[i])) return ts[i];
  }
  return null;
}

/// 判定时间戳 t 是否落在目标窗口 [windowStart, windowEnd] 内：
/// 缩放态下若使用聚合粗桶（bucket30s / bucket5m）：
/// - 已闭合的历史桶（t + bucketMs <= frozenAt，或未传 frozenAt 时的非尾桶）永远保留，不误拒合法历史框选；
/// - 缩放提交时仍处于活跃写入态的尾桶（t + bucketMs > frozenAt，或无 frozenAt 时 isTail && t + bucketMs > windowEnd）
///   会被排除，避免 windowEnd 之后的新 3s 采样就地改写历史桶均值。
export function isSampleInWindow(
  t,
  windowStart,
  windowEnd,
  { bucketMs = 0, isZoomed = false, isTail = false, frozenAt = null } = {},
) {
  if (!Number.isFinite(t) || t > windowEnd) return false;
  if (t < windowStart && (isZoomed || !(bucketMs > 3000 && t + bucketMs > windowStart))) return false;
  if (isZoomed && bucketMs > 0) {
    if (Number.isFinite(frozenAt)) {
      if (t + bucketMs > frozenAt) return false;
    } else if (isTail && t + bucketMs > windowEnd) {
      return false;
    }
  }
  return true;
}

/// 缩放选区自动升档更细粒度时序桶（如 1d 缩放至 10 分钟优先升至 raw3s / bucket30s），绝不降粗于 baseRangeKey。
export function selectSeriesTierForWindow(hist, baseRangeKey, viewWindow) {
  const baseSpec = monitorRangeSpec(baseRangeKey);
  if (
    !viewWindow
    || !Number.isFinite(viewWindow.startTs)
    || !Number.isFinite(viewWindow.endTs)
    || !(viewWindow.endTs > viewWindow.startTs)
    || !hasTieredHistory(hist)
  ) {
    return baseSpec;
  }
  const span = viewWindow.endTs - viewWindow.startTs;
  const frozenAt = Number.isFinite(viewWindow.frozenAt) ? viewWindow.frozenAt : null;
  const baseSeries = seriesForRange(hist, baseSpec.key);
  const baseFirstTs = firstFiniteTs(baseSeries.ts);
  const candidates = [monitorRangeSpec('1h'), monitorRangeSpec('12h')];
  for (const cand of candidates) {
    if (!cand || cand.windowMs >= baseSpec.windowMs) continue;
    if (span > cand.windowMs) continue;
    const candSeries = seriesForRange(hist, cand.key);
    const tsArr = Array.isArray(candSeries.ts) ? candSeries.ts : [];
    if (tsArr.length < 2) continue;
    const candFirstTs = firstFiniteTs(tsArr);
    if (candFirstTs == null) continue;
    const coversStart = candFirstTs <= viewWindow.startTs + cand.bucketMs
      || (baseFirstTs != null && candFirstTs <= baseFirstTs + baseSpec.bucketMs);
    if (!coversStart) continue;
    const candBucketMs = cand.bucketKey === 'raw3s' ? 0 : cand.bucketMs;
    const lastIdx = tsArr.length - 1;
    let inWin = 0;
    for (let i = 0; i < tsArr.length; i++) {
      if (isSampleInWindow(tsArr[i], viewWindow.startTs, viewWindow.endTs, {
        bucketMs: candBucketMs,
        isZoomed: true,
        isTail: i === lastIdx,
        frozenAt,
      })) {
        inWin += 1;
        if (inWin >= 2) return cand;
      }
    }
  }
  return baseSpec;
}

/// 仅计算可见时间窗口 [windowStart, windowEnd] 内的序列最大值（用于网络可见切片标尺与缩放自适应）。
export function visibleMaxOfSeries(
  series,
  keys,
  windowStart,
  windowEnd,
  { bucketMs = 0, isZoomed = false, frozenAt = null } = {},
) {
  if (!series || !Array.isArray(keys)) return -Infinity;
  const tsArr = Array.isArray(series.ts) ? series.ts : [];
  const timed = tsArr.some((t) => Number.isFinite(t));
  const lastIdx = tsArr.length - 1;
  let max = -Infinity;
  let seen = false;
  for (const key of keys) {
    const arr = Array.isArray(series[key]) ? series[key] : [];
    for (let i = 0; i < arr.length; i++) {
      if (timed && !isSampleInWindow(tsArr[i], windowStart, windowEnd, {
        bucketMs,
        isZoomed,
        isTail: i === lastIdx,
        frozenAt,
      })) continue;
      const raw = arr[i];
      if (raw == null) continue;
      seen = true;
      const v = Number.isFinite(raw) ? raw : 0;
      if (v > max) max = v;
    }
  }
  return seen ? max : -Infinity;
}

/// 诚实时间映射的核心：L1 迷你图与 L2 详情图共用同一套算法（#3）。
/// 把 [now - windowMs, now]（或缩放态 viewWindow [startTs, endTs]）的窗口映射到图宽 ——
/// 采集不足一整个窗口时曲线只占右侧一段，左侧留白交给调用方画虚线底轨，绝不把历史拉伸铺满伪造「一直在采」。
/// 无 ts 的旧队列退化为按索引铺满（时间轴另走 empty 分支，不伪造钟点）。
export function buildTimeAlignedSeries(hist, rangeKey, metricKey, W, H, padX, padY, maxVal = 100, nowTs = Date.now(), viewWindow = null) {
  const baseSpec = monitorRangeSpec(rangeKey);
  const hasViewWindow = !!(
    viewWindow
    && Number.isFinite(viewWindow.startTs)
    && Number.isFinite(viewWindow.endTs)
    && viewWindow.endTs > viewWindow.startTs
  );
  const isAdaptive = hasViewWindow && !!viewWindow.adaptive;
  const isZoomed = hasViewWindow && !isAdaptive;
  const explicitTier = hasViewWindow && viewWindow.bucketKey
    ? ['1h', '12h', '1d'].map((k) => monitorRangeSpec(k)).find((r) => r?.bucketKey === viewWindow.bucketKey)
    : null;
  const activeSpec = explicitTier || (isZoomed ? selectSeriesTierForWindow(hist, baseSpec.key, viewWindow) : baseSpec);
  const bucket = seriesForRange(hist, activeSpec.key);
  const vals = Array.isArray(bucket[metricKey]) ? bucket[metricKey] : [];
  const tsArr = Array.isArray(bucket.ts) ? bucket.ts : [];
  const memArr = Array.isArray(bucket.memUsedMB) ? bucket.memUsedMB : [];
  const windowStart = hasViewWindow ? viewWindow.startTs : (nowTs - baseSpec.windowMs);
  const windowEnd = hasViewWindow ? viewWindow.endTs : nowTs;
  const windowMs = Math.max(1, windowEnd - windowStart);
  const coarseBucketMs = activeSpec.bucketKey === 'raw3s' ? 0 : (activeSpec.bucketMs || 0);
  const frozenAt = isZoomed && Number.isFinite(viewWindow.frozenAt) ? viewWindow.frozenAt : null;
  const lastIdx = tsArr.length - 1;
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
      if (!isSampleInWindow(t, windowStart, windowEnd, {
        bucketMs: coarseBucketMs,
        isZoomed,
        isTail: i === lastIdx,
        frozenAt,
      })) continue;
      const u = Math.max(0, Math.min(1, (t - windowStart) / windowMs));
      x = padX + u * plotW;
    } else {
      x = vals.length === 1 ? padX + plotW : padX + (i / (vals.length - 1)) * plotW;
    }
    const norm = Math.max(0, Math.min(1, v / ceil));
    pts.push({ x, y: padY + (1 - norm) * plotH, v, ts: Number.isFinite(t) ? t : null, memUsedMB: memArr[i] ?? null });
  }

  const { dLine, dArea } = buildSmoothPath(pts, baselineY);
  const spanMs = pts.length && pts[0].ts != null && pts[pts.length - 1].ts != null
    ? Math.max(0, pts[pts.length - 1].ts - pts[0].ts)
    : 0;
  const isSparse = timed && !isZoomed && pts.length > 0
    && (isAdaptive ? (pts[0].x > padX + 4 || spanMs < windowMs * 0.5) : (pts[0].x > padX + 4 || spanMs < windowMs * 0.9));
  return {
    pts,
    dLine,
    dArea,
    isSparse,
    spanMs,
    firstX: pts.length ? pts[0].x : padX,
    lastPt: pts.length ? pts[pts.length - 1] : null,
    baselineY,
    ceil,
    timed,
    windowStart,
    windowEnd,
    tierSpec: activeSpec,
  };
}

/// 网络速率纵轴整洁上限（1 / 2 / 5 × 10^k × 1024^u，保底 10 KB/s）。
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

/// 稀疏右对齐吸附守卫（SPEC §2.3）：只有指针落在真实曲线时间跨度
/// [firstX - tol, lastX + tol] 内才允许吸附。左侧虚线空区没有样本，划过那里
/// 强行吸到右端首点会让人误以为「那时候有数据」。L1 / L2 共用同一判定。
export function hoverHitSpan(firstX, lastX, svgX, tol = 6) {
  if (!Number.isFinite(firstX) || !Number.isFinite(lastX) || !Number.isFinite(svgX)) return false;
  return svgX >= firstX - tol && svgX <= lastX + tol;
}

/// 把 SVG 逻辑坐标映射到容器 CSS 像素坐标。
export function projectSvgPointToPx(xSvg, ySvg, viewW, viewH, wrapW, wrapH) {
  return {
    px: (xSvg / viewW) * wrapW,
    py: (ySvg / viewH) * wrapH,
  };
}

/// L1 迷你图单行浮层文案（<10m 窗口自动升秒级精度，网络双行合一）。
export function formatL1HoverText(metricKey, best, txPt, windowMs = null) {
  const tStr = Number.isFinite(windowMs) && windowMs < 600_000 ? fmtTimeHMS(best?.ts) : fmtTimeHM(best?.ts);
  return metricKey === 'net'
    ? `${tStr} · ↓${fmtBytes(best?.v)} ↑${fmtBytes(txPt ? txPt.v : null)}`
    : `${tStr} · ${fmtDrawerPct(best?.v)}`;
}

/// L1 迷你图浮层位置计算（优先放指针右侧，放不下翻左侧，纵轴贴图下方不盖卡头）。
export function computeL1TooltipPos(px, wrapW, wrapH, tooltipWidth, gap = 8) {
  const tw = Number(tooltipWidth) || 80;
  let left = px + gap;
  if (left + tw > wrapW - 2) left = px - tw - gap;
  left = Math.max(2, Math.min(wrapW - tw - 2, left));
  return { left, top: wrapH + 3 };
}

/// L2 明细卡 HTML 构造（CPU 2 行 / 内存 2-3 行 / 网络 3 行）。
export function buildL2TooltipHtml(key, snap, idx) {
  const timeStr = fmtTimeHMS(snap?.ts ? snap.ts[idx] : null);
  let html = timeStr ? `<div class="rp-mon-tt-time">${timeStr}</div>` : '';
  if (key === 'cpu') {
    html += `<div class="rp-mon-tt-row"><span class="rp-mon-tt-dot is-cpu"></span><strong class="rp-mon-tt-val">${fmtDrawerPct(snap.vals[idx])}</strong></div>`;
  } else if (key === 'mem') {
    html += `<div class="rp-mon-tt-row"><span class="rp-mon-tt-dot is-mem"></span><strong class="rp-mon-tt-val">${fmtDrawerPct(snap.vals[idx])}</strong></div>`;
    const used = snap.memUsedMB ? snap.memUsedMB[idx] : null;
    const total = snap.memTotalMB;
    // 当帧缺 memUsedMB / 主机总内存时降级成只有占用率一行，绝不拿比例伪造 GB
    if (Number.isFinite(used) && Number.isFinite(total)) {
      const avail = Math.max(0, total - used);
      html += `<div class="rp-mon-tt-sub">已用 ${fmtMemSize(used, total)} · 可用 ${fmtMemSize(avail, total)}</div>`;
    }
  } else if (key === 'net') {
    html += `<div class="rp-mon-tt-row"><span class="rp-mon-tt-arrow is-rx">↓</span><strong class="rp-mon-tt-val">${fmtBytes(snap.rx[idx])}</strong></div>`;
    html += `<div class="rp-mon-tt-row"><span class="rp-mon-tt-arrow is-tx">↑</span><strong class="rp-mon-tt-val">${fmtBytes(snap.tx[idx])}</strong></div>`;
  }
  return html;
}

/// 提取某张图用于悬停定位的主坐标数组（网络图优先 rxCoords，缺失时退回 txCoords）。
export function primaryHoverCoordsOf(key, snap) {
  if (!snap) return [];
  const raw = key === 'net'
    ? (snap.rxCoords && snap.rxCoords.length ? snap.rxCoords : snap.txCoords)
    : snap.coords;
  return Array.isArray(raw) ? raw : [];
}

/// 网络双系列悬停点归并：单侧历史时仅点亮真实存在的那一侧，不伪造 0 B/s。
export function resolveNetHoverFrame(snap, idx, ySvg) {
  const rxHas = Array.isArray(snap?.rx) && snap.rx[idx] != null;
  const txHas = Array.isArray(snap?.tx) && snap.tx[idx] != null;
  const txPt = txHas && snap.txCoords && snap.txCoords[idx] ? snap.txCoords[idx] : null;
  let anchorYSvg = ySvg;
  if (rxHas && txPt) anchorYSvg = (ySvg + txPt[1]) / 2;
  else if (!rxHas && txPt) anchorYSvg = txPt[1];
  return { primaryVisible: rxHas, txPt, anchorYSvg };
}

/// L2 明细卡双向钳制布局计算：优先右侧，越界翻左侧，并严格钳制在 [pad, wrap - pad] 内。
export function computeL2TooltipPos(anchorXPx, anchorYPx, wrapW, wrapH, tw, th, gap = 8, pad = 2) {
  let leftPx = anchorXPx + gap;
  if (leftPx + tw > wrapW - pad) leftPx = anchorXPx - gap - tw;
  leftPx = Math.max(pad, Math.min(wrapW - tw - pad, leftPx));
  const topPx = Math.max(pad, Math.min(wrapH - th - pad, anchorYPx - th / 2));
  return {
    left: Math.round(leftPx),
    top: Math.round(topPx),
    side: leftPx < anchorXPx ? 'left' : 'right',
  };
}
