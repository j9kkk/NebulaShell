// 监控折线图冷启动自适应时间窗与细桶自动升档（无 DOM 依赖纯计算）：
// - 起步阶段（<60s）：以 60s 最小底窗右对齐，避免 2~3 点被强行铺满 100% 失真；
// - 成长期（60s ~ 选定窗口）：按 now - earliestHistoryTs 自动扩展，波形铺满可视区且断采时诚实左移；
// - 稳态（>= 选定窗口）：独立于窗口裁剪保留最早采集时刻（含 firstSampleTs 与全档历史），
//   绝不因最旧展示点滑出滚动窗 1ms 而把热曲线塌缩回冷启动窗；
// - L1 多机网格共享同一时间窗，且仅由当前可见渲染波形的在线主机计算，保证跨主机悬停准星像素对齐；
// - 12h / 1d 冷启动期间若细桶覆盖当前有效窗口则自动升档，消除 1d 冷启动孤点白屏。
import { fmtSpanShort } from './format.js';
import { monitorRangeSpec, seriesForRange } from './store.js';

export const MIN_ADAPTIVE_WINDOW_MS = 60_000;
export const SHORT_AXIS_THRESHOLD_MS = 600_000;

function firstAndLastFiniteTs(tsArr, minTs, maxTs) {
  if (!Array.isArray(tsArr) || !tsArr.length) return { first: null, last: null, count: 0 };
  let first = null;
  let last = null;
  let count = 0;
  for (let i = 0; i < tsArr.length; i++) {
    const t = tsArr[i];
    if (!Number.isFinite(t) || t < minTs || t > maxTs) continue;
    if (first == null) first = t;
    last = t;
    count += 1;
  }
  return { first, last, count };
}

function firstFiniteTs(tsArr, maxTs) {
  if (!Array.isArray(tsArr)) return null;
  for (let i = 0; i < tsArr.length; i++) {
    const t = tsArr[i];
    if (Number.isFinite(t) && t <= maxTs) return t;
  }
  return null;
}

/// 读取该主机最早的有效采样时刻（用于主机采样年龄与稳态判定）：
/// - 优先使用精确未取整的 `firstSampleTs`（绝不让向下取整的 bucket30s/bucket5m 桶起点虚增冷启动年龄）；
/// - 无 `firstSampleTs` 时优先采用 `raw3s` 精确起点；仅当粗桶（bucket30s/bucket5m）首点比 `raw3s`
///   严格早出至少一个完整桶宽（表明该粗桶确实包含 `raw3s` 已滑出的更早历史），或 `raw3s` 为空时，
///   才采信粗桶时间戳。
function earliestHistoricalTsOf(hist, nowTs) {
  if (!hist || typeof hist !== 'object') return null;
  const recordedFirst = Number.isFinite(hist.firstSampleTs) && hist.firstSampleTs <= nowTs
    ? hist.firstSampleTs
    : null;
  if (!hist.raw3s && !hist.bucket30s && !hist.bucket5m) {
    const flatFirst = firstFiniteTs(hist.ts, nowTs);
    if (recordedFirst != null && flatFirst != null) return Math.min(recordedFirst, flatFirst);
    return recordedFirst ?? flatFirst;
  }
  const rawFirst = firstFiniteTs(hist.raw3s?.ts, nowTs);
  let exactFirst = recordedFirst;
  if (rawFirst != null && (exactFirst == null || rawFirst < exactFirst)) {
    exactFirst = rawFirst;
  }
  let earliest = exactFirst;
  const coarseTiers = [
    [hist.bucket30s, 30_000],
    [hist.bucket5m, 300_000],
  ];
  for (const [series, bucketMs] of coarseTiers) {
    const t = firstFiniteTs(series?.ts, nowTs);
    if (t == null) continue;
    // 粗桶起点仅当「真正早于精确首采时刻一整桶以上」（t + bucketMs <= exactFirst）或无精确样本时才计入，
    // 绝不把与首采样本落在同一取整桶内的 floored 边界当作更早的采样时间。
    if (exactFirst == null || t + bucketMs <= exactFirst) {
      if (earliest == null || t < earliest) earliest = t;
    }
  }
  return earliest;
}

function hostExactWindowBounds(hist, baseSpec, rawStart, nowTs) {
  const rawStats = firstAndLastFiniteTs(seriesForRange(hist, '1h')?.ts, rawStart, nowTs);
  const baseStats = baseSpec.key === '1h'
    ? rawStats
    : firstAndLastFiniteTs(seriesForRange(hist, baseSpec.key)?.ts, rawStart, nowTs);
  if (rawStats.count === 0 && baseStats.count === 0) return null;

  let first = rawStats.count > 0 ? rawStats.first : baseStats.first;
  let last = rawStats.count > 0 ? rawStats.last : baseStats.last;

  if (rawStats.count > 0 && baseStats.count > 0) {
    if (baseStats.first + baseSpec.bucketMs <= rawStats.first) {
      first = baseStats.first;
    }
    if (baseStats.last > last) {
      last = baseStats.last;
    }
  }
  // 精确的 firstSampleTs 若在窗口内，保证不会因粗桶向下取整把首点拉早于真实首采时刻
  if (Number.isFinite(hist.firstSampleTs) && hist.firstSampleTs <= nowTs && hist.firstSampleTs >= rawStart) {
    if (first == null || first < hist.firstSampleTs) first = hist.firstSampleTs;
  }
  return { first, last };
}

function tierCoversRange(hist, cand, baseSpec, windowStart, nowTs) {
  const candSeries = seriesForRange(hist, cand.key);
  const candStats = firstAndLastFiniteTs(candSeries?.ts, windowStart, nowTs);
  if (candStats.count === 0 || candStats.first == null) return false;
  const baseSeries = seriesForRange(hist, baseSpec.key);
  const baseStats = firstAndLastFiniteTs(baseSeries?.ts, windowStart, nowTs);
  const histStart = earliestHistoricalTsOf(hist, nowTs);
  // 严格仅允许候选档自身粒度误差（cand.bucketMs），绝不用粗基档（如 5m）容差放行已滑出早期峰值的细桶。
  const coversStart = candStats.first <= windowStart + cand.bucketMs
    || (histStart != null && histStart >= windowStart && candStats.first <= histStart + cand.bucketMs);
  if (!coversStart) return false;
  return candStats.count >= 2 || baseStats.count < 2;
}

/// 在非手动缩放的自适应窗口下，为 12h/1d 自动升档更细粒度桶（raw3s / bucket30s），绝不降粗于 baseSpec。
export function pickAdaptiveTier(hosts, baseSpec, windowStart, nowTs) {
  const list = Array.isArray(hosts) ? hosts.filter((h) => h && h.hist) : [];
  if (!list.length || baseSpec.key === '1h') return baseSpec;
  const effectiveMs = Math.max(1, nowTs - windowStart);
  const candidates = [monitorRangeSpec('1h'), monitorRangeSpec('12h')];
  for (const cand of candidates) {
    if (!cand || cand.windowMs >= baseSpec.windowMs) continue;
    if (effectiveMs > cand.windowMs) continue;
    let covered = 0;
    let withAny = 0;
    for (const h of list) {
      const hasAnyBase = firstAndLastFiniteTs(seriesForRange(h.hist, baseSpec.key)?.ts, windowStart, nowTs).count > 0
        || firstAndLastFiniteTs(seriesForRange(h.hist, '1h')?.ts, windowStart, nowTs).count > 0;
      if (!hasAnyBase) continue;
      withAny += 1;
      if (tierCoversRange(h.hist, cand, baseSpec, windowStart, nowTs)) covered += 1;
    }
    if (withAny > 0 && covered === withAny) return cand;
  }
  return baseSpec;
}

/// 计算单主机（L2）或可见在线主机集合（L1 共享网格）的自适应有效时间窗。
export function resolveAdaptiveWindow(hosts, rangeKey, nowTs = Date.now()) {
  const baseSpec = monitorRangeSpec(rangeKey);
  const rawStart = nowTs - baseSpec.windowMs;
  const list = Array.isArray(hosts) ? hosts : (hosts ? [hosts] : []);

  let inWindowFirst = null;
  let inWindowLast = null;
  let historyEarliest = null;
  let anyTimed = false;

  for (const h of list) {
    const hist = h?.hist;
    if (!hist) continue;
    const hEarliest = earliestHistoricalTsOf(hist, nowTs);
    if (hEarliest != null && (historyEarliest == null || hEarliest < historyEarliest)) {
      historyEarliest = hEarliest;
    }
    const bounds = hostExactWindowBounds(hist, baseSpec, rawStart, nowTs);
    if (!bounds) continue;
    anyTimed = true;
    if (inWindowFirst == null || bounds.first < inWindowFirst) inWindowFirst = bounds.first;
    if (inWindowLast == null || bounds.last > inWindowLast) inWindowLast = bounds.last;
  }

  if (!anyTimed || inWindowFirst == null || inWindowLast == null) {
    return {
      hasData: false,
      windowStart: rawStart,
      windowEnd: nowTs,
      windowMs: baseSpec.windowMs,
      isAdapting: false,
      isBootstrap: false,
      spanMs: 0,
      tierSpec: baseSpec,
      baseSpec,
      viewWindow: null,
    };
  }

  // 用未裁剪的 historyEarliest 计算主机总采样年龄：一旦曾经跨满所选窗口（historyEarliest <= rawStart），
  // 即使窗口内最旧展示点滑出 1ms，effectiveMs 仍稳态锁定在 baseSpec.windowMs，绝不回退冷启动。
  const ageAnchor = historyEarliest != null ? Math.min(historyEarliest, inWindowFirst) : inWindowFirst;
  const ageMs = Math.max(0, nowTs - ageAnchor);
  const spanMs = Math.max(0, inWindowLast - inWindowFirst);
  const effectiveMs = Math.max(MIN_ADAPTIVE_WINDOW_MS, Math.min(baseSpec.windowMs, ageMs));
  const windowStart = nowTs - effectiveMs;
  const windowEnd = nowTs;
  const isAdapting = effectiveMs < baseSpec.windowMs * 0.99;
  const isBootstrap = ageMs < MIN_ADAPTIVE_WINDOW_MS;
  const tierSpec = isAdapting
    ? pickAdaptiveTier(list, baseSpec, windowStart, nowTs)
    : baseSpec;

  return {
    hasData: true,
    windowStart,
    windowEnd,
    windowMs: effectiveMs,
    isAdapting,
    isBootstrap,
    spanMs,
    tierSpec,
    baseSpec,
    viewWindow: {
      startTs: windowStart,
      endTs: windowEnd,
      adaptive: true,
      bucketKey: tierSpec.bucketKey,
    },
  };
}

/// 窗口说明文案（L1 与 L2 共用）：展示实际生效桶粒度与当前已采进度。
export function formatAdaptiveWindowMeta(eff) {
  if (!eff || !eff.baseSpec) return '';
  if (!eff.hasData) return `${eff.baseSpec.grainLabel} · 等待采样…`;
  if (eff.isAdapting) {
    return `${eff.tierSpec.grainLabel} · 已采 ${fmtSpanShort(eff.spanMs)}/${eff.baseSpec.key}`;
  }
  return `${eff.tierSpec.grainLabel} · 实时窗口`;
}
