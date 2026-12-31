// 监控数据层:三层时序桶、多主机聚合、告警点轻量聚合。
import { state } from '../core.js';
import { canAcceptSessionMetrics } from '../../shared/session-metrics.js';

/* ---------------- 多主机监控:L1 总览 / L2 单机详情 ---------------- */

/// 同一主机的多个标签页合并成一张卡:已保存主机用 host.id,快速连接(不入库)
/// 用 user@host:port —— 快速连接每次都是新凭据/新生命周期,不能和主机库里的
/// 同地址条目合并。
export function hostKeyOf(session) {
  const host = session?.host || {};
  const port = host.port || 22;
  if (host.quick || String(host.id || '').startsWith('quick-')) {
    return `quick:${host.username || ''}@${host.host || ''}:${port}`;
  }
  if (host.id) return String(host.id);
  return `quick:${host.username || ''}@${host.host || ''}:${port}`;
}

// 同机多会话时谁代表这张卡:connected > connecting > error/disconnected,
// 同级优先当前活动会话 —— 否则正在用的那台可能被同机的旧会话盖掉。
const STATUS_RANK = { connected: 3, connecting: 2, disconnected: 1, error: 1, exited: 1 };

const rankOf = (session) => STATUS_RANK[session?.status] || 0;
export const isLiveHost = (h) => h.status === 'connected' || h.status === 'connecting';

function pickPrimarySession(sessions) {
  return sessions.reduce(( best, s ) => {
    const d = rankOf(s) - rankOf(best);
    if (d > 0) return s;
    if (d < 0) return best;
    const activeOf = (x) => (x.sessionId === state.activeId ? 1 : 0);
    return activeOf(s) > activeOf(best) ? s : best;
  }, sessions[0]);
}

/// 把 state.sessions 收敛成「主机」维度:一台主机一张卡,卡上字段取自代表会话
/// (primarySession),指标取该主机任意一个仍在采样的会话。
export function aggregateMonitoredHosts() {
  const groups = new Map();
  for (const session of state.sessions.values()) {
    if (!session) continue;
    const key = hostKeyOf(session);
    const host = session.host || {};
    const port = host.port || 22;
    let group = groups.get(key);
    if (!group) {
      group = {
        hostKey: key,
        name: host.name || session.label || `${host.host || ''}:${port}`,
        host: host.host || '',
        port,
        addr: `${host.username ? `${host.username}@` : ''}${host.host || ''}:${port}`,
        shortAddr: `${host.host || ''}:${port}`,
        sessions: [],
        isCurrent: false,
      };
      groups.set(key, group);
    }
    group.sessions.push(session);
    if (session.sessionId === state.activeId) group.isCurrent = true;
  }

  const hosts = [];
  for (const group of groups.values()) {
    const primary = pickPrimarySession(group.sessions);
    const hasFullMetrics = (s) => {
      const m = state.metrics.get(s.sessionId);
      return !!m && !m.latencyOnly;
    };
    const metricsSession = hasFullMetrics(primary)
      ? primary
      : group.sessions.find(hasFullMetrics)
        || (state.metrics.has(primary.sessionId)
          ? primary
          : group.sessions.find((s) => state.metrics.has(s.sessionId)))
        || primary;
    const m = state.metrics.get(metricsSession.sessionId) || null;
    hosts.push({
      ...group,
      primarySession: primary,
      sessionId: primary.sessionId,
      sessionCount: group.sessions.length,
      status: primary.status || 'disconnected',
      manualDisconnect: !!primary.manualDisconnect,
      metrics: m,
      // 采样不支持的分辨率只看 metrics.supported:旧主机可能一条指标都没有
      supported: !m || m.supported !== false,
      hist: hostHistoryFor(metricsSession.sessionId),
      diagSummary: primary._diagSummary || primary.lastError || '',
      diagRaw: primary._diagRaw || primary.lastError || '',
    });
  }
  return hosts;
}

/* ---------------- 时间范围 1h/12h/1d 与三层时序缓存(#3) ---------------- */

/// 三档时间窗口的单一真值:窗口长度 / 桶粒度 / 环形上限 / 落哪一层 / 采样说明。
/// 图例、卡片轴标、L2 标尺与裁剪上限全部从这里取 —— 渲染函数里不再另写窗口常量。
export const MONITOR_RANGES = {
  '1h': { key: '1h', windowMs: 3_600_000, bucketMs: 3_000, maxPts: 1200, bucketKey: 'raw3s', grainLabel: '3s 采样' },
  '12h': { key: '12h', windowMs: 43_200_000, bucketMs: 30_000, maxPts: 1440, bucketKey: 'bucket30s', grainLabel: '30s 桶' },
  '1d': { key: '1d', windowMs: 86_400_000, bucketMs: 300_000, maxPts: 288, bucketKey: 'bucket5m', grainLabel: '5m 桶' },
};
export function monitorRangeSpec(range) { return MONITOR_RANGES[range] || MONITOR_RANGES['1h']; }
/// L1 与 L2 共用同一个全局范围态(与 monitorSort / monitorQuery 同列在 core.js)。
export function currentMonitorRange() { return monitorRangeSpec(state.monitorRange).key; }

// 一条时序的列:值 / 时间戳 / 内存当帧读数,六列必须等长推进,否则悬停吸附
// 会拿 A 帧的时间配 B 帧的取值。
const SERIES_KEYS = ['cpu', 'mem', 'rx', 'tx', 'ts', 'memUsedMB'];
// 已归一化的规范三层历史集合:避免每次读写反复整桶 slice 复制。
const canonicalHistories = new WeakSet();
export function emptyMetricSeries() { return { cpu: [], mem: [], rx: [], tx: [], ts: [], memUsedMB: [] }; }
function emptyHostHistory() {
  const host = { memTotalMB: null, raw3s: emptyMetricSeries(), bucket30s: emptyMetricSeries(), bucket5m: emptyMetricSeries() };
  canonicalHistories.add(host);
  return host;
}
export function isHostHistory(v) { return !!v && !Array.isArray(v) && !!(v.raw3s || v.bucket30s || v.bucket5m); }

function isCanonicalSeries(series) {
  if (!series || typeof series !== 'object' || Array.isArray(series)) return false;
  const cpu = series.cpu;
  if (!Array.isArray(cpu)) return false;
  const n = cpu.length;
  for (let i = 1; i < SERIES_KEYS.length; i++) {
    const col = series[SERIES_KEYS[i]];
    if (!Array.isArray(col) || col.length !== n) return false;
  }
  return true;
}

function isCanonicalHostHistory(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  if (!('memTotalMB' in raw) || raw.memTotalMB === undefined) return false;
  return isCanonicalSeries(raw.raw3s)
    && isCanonicalSeries(raw.bucket30s)
    && isCanonicalSeries(raw.bucket5m);
}

/// 主机级三层桶的 sessionId → hostKey 映射:会话关闭后仍要能定位它写过的那份历史。
const sessionHostKeys = new Map();

/// 历史键:有主机身份的会话按 hostKey 归并 —— 同一台机器的多个标签页共用一条历史,
/// 关掉一个标签 / 重连都不丢曲线;没有 host 的会话(单测桩)退回 sessionId,否则所有
/// 无主机会话会被塞进同一个 quick:@:22 桶里互相污染。
export function historyKeyOf(sessionId) {
  if (!sessionId) return '';
  const session = state.sessions?.get?.(sessionId);
  if (session && session.host) {
    const key = hostKeyOf(session);
    // 记住 sessionId → hostKey:会话关闭后 state.sessions 已经没这一条了,
    // 清历史时还得靠这张表找回它写过的那份(否则按 sessionId 兜底会漏删)。
    sessionHostKeys.set(sessionId, key);
    return key;
  }
  return sessionHostKeys.get(sessionId) || String(sessionId);
}

/// 旧格式归一化:普通数组只存过 CPU;旧对象可能缺 ts / memUsedMB / mem / rx / tx。
/// 缺的列一律按 cpu 长度补 null —— 六列不等长会让 append 的桶判定读到不存在的时间戳,
/// 也会让悬停拿 A 帧的时间配 B 帧的取值。补 null 不补 0:缺帧不是「真的 0」。
/// `_acc` 是桶内归并的样本计数,必须跟着走,否则每次采样都被当成桶内第 2 点。
function normalizeSeries(raw) {
  const out = emptyMetricSeries();
  if (Array.isArray(raw)) {
    out.cpu = raw.slice();
    const n = out.cpu.length;
    for (const key of ['mem', 'rx', 'tx', 'ts', 'memUsedMB']) out[key] = new Array(n).fill(null);
    return out;
  }
  if (!raw || typeof raw !== 'object') return out;
  for (const key of SERIES_KEYS) out[key] = Array.isArray(raw[key]) ? raw[key].slice() : [];
  for (const key of SERIES_KEYS) {
    while (out[key].length < out.cpu.length) out[key].unshift(null);
  }
  if (raw._acc && typeof raw._acc === 'object') out._acc = { ...raw._acc };
  return out;
}
function normalizeHostHistory(raw) {
  if (isHostHistory(raw)) {
    const host = {
      memTotalMB: raw.memTotalMB ?? null,
      raw3s: normalizeSeries(raw.raw3s),
      bucket30s: normalizeSeries(raw.bucket30s),
      bucket5m: normalizeSeries(raw.bucket5m),
    };
    canonicalHistories.add(host);
    return host;
  }
  // 旧值(数组 / 扁平对象)只相当于 3s 直采这一层;另两层留给后续采样补
  const host = emptyHostHistory();
  host.raw3s = normalizeSeries(raw);
  host.memTotalMB = raw && !Array.isArray(raw) ? (raw.memTotalMB ?? null) : null;
  return host;
}
/// 首次读取/写入旧格式(裸数组、扁平对象、列长度不齐的桶)时就地归一化并回写 Map;
/// 已是规范三层历史的对象直接原样返回,零 slice、零整桶复制。
function ensureCanonicalHostHistory(key, raw) {
  if (raw === undefined) return emptyHostHistory();
  if (raw && typeof raw === 'object' && canonicalHistories.has(raw)) return raw;
  if (isCanonicalHostHistory(raw)) {
    canonicalHistories.add(raw);
    return raw;
  }
  const host = normalizeHostHistory(raw);
  if (key && state.metricHistory?.has?.(key)) state.metricHistory.set(key, host);
  return host;
}
/// 只读取该会话所属主机的三层历史(键不存在时不改写 Map,返回空壳;
/// 旧格式仅在首次使用时就地归一化一次,后续零复制只读)。
export function hostHistoryFor(sessionId) {
  const key = historyKeyOf(sessionId);
  const raw = state.metricHistory.get(key);
  if (raw === undefined) return emptyHostHistory();
  return ensureCanonicalHostHistory(key, raw);
}
/// 当前范围该画哪条时序:卡片与 L2 共用同一份只读取数逻辑。
export function seriesForRange(hist, rangeKey) {
  const spec = monitorRangeSpec(rangeKey);
  if (isHostHistory(hist)) return hist[spec.bucketKey] || emptyMetricSeries();
  return hist || emptyMetricSeries();
}
/// 需要快照隔离时仅浅拷贝所请求的单一展示档位(6 列),绝不跨三档复制全部 18 列。
export function snapshotSeriesForRange(hist, rangeKey) {
  const src = seriesForRange(hist, rangeKey);
  const out = emptyMetricSeries();
  for (const key of SERIES_KEYS) {
    out[key] = Array.isArray(src[key]) ? src[key].slice() : [];
  }
  return out;
}

/// 把一次采样写进一层:raw3s 逐点直采(保留真实时间戳),30s / 5m 桶内按算术均值
/// 归并(同桶只更新桶末位,跨桶才新增一点)。切范围因此不需要重采。
function appendToSeries(series, sample, spec) {
  const raw = spec.bucketKey === 'raw3s';
  const bucketOf = (t) => Math.floor(t / spec.bucketMs) * spec.bucketMs;
  const last = series.ts.length - 1;
  // raw3s 是逐帧原始序列:同一条 ssh:metrics 只按对象身份去重(见 lastRecordedMetric),
  // 不做桶内归并 —— 两次采样恰好落在同一个 3s 槽里也必须各留一点。
  const sameBucket = !raw && last >= 0 && bucketOf(series.ts[last]) === bucketOf(sample.ts);
  if (!sameBucket) {
    series.cpu.push(sample.cpu);
    series.mem.push(sample.mem);
    series.rx.push(sample.rx);
    series.tx.push(sample.tx);
    series.ts.push(raw ? sample.ts : bucketOf(sample.ts));
    series.memUsedMB.push(sample.memUsedMB);
    series._acc = { n: 1 };
    if (series.ts.length > spec.maxPts) {
      const drop = series.ts.length - spec.maxPts;
      for (const key of SERIES_KEYS) series[key].splice(0, drop);
    }
    return;
  }
  // 同桶归并:按桶内样本数取累计均值(不是「上一帧均值 + 新值」的二点平均,
  // 那样第 3 点起权重就错了)。
  const acc = series._acc && series._acc.n > 0 ? series._acc : { n: 1 };
  const n = acc.n + 1;
  acc.n = n;
  series._acc = acc;
  const mean = (arr, value) => {
    const prev = arr[last];
    if (value == null) return prev ?? null;
    if (prev == null) return value;
    return (prev * (n - 1) + value) / n;
  };
  series.cpu[last] = mean(series.cpu, sample.cpu);
  series.mem[last] = mean(series.mem, sample.mem);
  series.rx[last] = mean(series.rx, sample.rx);
  series.tx[last] = mean(series.tx, sample.tx);
  series.memUsedMB[last] = mean(series.memUsedMB, sample.memUsedMB);
}

// 同一条 ssh:metrics 可能既被 entry.js 的监听器入队、又被 renderMonitorBar 刷一次:
// 按对象身份去重,避免同一个采样在曲线上画成两个点。
const lastRecordedMetric = new Map();

export { canAcceptSessionMetrics };

/// 把一次采样并入该主机(hostKey)的三层时序(所有会话都要记,不只活动会话)。
/// 判重前移至归一化/分配之前:重复对象零 slice、零新数组;新采样原地写规范桶。
export function recordSessionMetrics(sessionId, m) {
  if (!sessionId || !m || m.latencyOnly) return null;
  const session = state.sessions?.get?.(sessionId) || null;
  if (session) {
    if (!canAcceptSessionMetrics(session, m)) return null;
  } else if (m.connectionEpoch != null) {
    // 带连接代次的真实监控事件在会话不存在时一律拒绝,防止已关闭会话被重建。
    return null;
  }
  const key = historyKeyOf(sessionId);
  const existing = state.metricHistory.get(key);
  if (lastRecordedMetric.get(sessionId) === m) {
    if (existing === undefined) return emptyMetricSeries();
    const host = ensureCanonicalHostHistory(key, existing);
    if (m.memTotalMB != null && host.memTotalMB !== m.memTotalMB) host.memTotalMB = m.memTotalMB;
    return host.raw3s;
  }
  const host = ensureCanonicalHostHistory(key, existing);
  if (m.memTotalMB != null) host.memTotalMB = m.memTotalMB;
  lastRecordedMetric.set(sessionId, m);
  const sample = {
    ts: Number.isFinite(m.ts) ? m.ts : Date.now(),
    cpu: m.cpuPct == null ? 0 : m.cpuPct,
    mem: m.memPct == null ? 0 : m.memPct,
    rx: m.rxBps == null ? 0 : m.rxBps,
    tx: m.txBps == null ? 0 : m.txBps,
    memUsedMB: Number.isFinite(m.memUsedMB) ? m.memUsedMB : null,
  };
  // 独立保留本主机最早有效采样时刻：防止滚动窗口最旧点滑出后冷启动自适应误把热曲线塌缩回 60s；
  // 兼容已有历史首次补写场景：先取现有 raw3s 首点，再与本次 sample.ts 取更早者。
  const existingRawFirst = Array.isArray(host.raw3s?.ts)
    ? host.raw3s.ts.find((t) => Number.isFinite(t))
    : undefined;
  const candidateFirst = Number.isFinite(existingRawFirst) && existingRawFirst < sample.ts
    ? existingRawFirst
    : sample.ts;
  if (!Number.isFinite(host.firstSampleTs) || candidateFirst < host.firstSampleTs) {
    host.firstSampleTs = candidateFirst;
  }
  for (const spec of Object.values(MONITOR_RANGES)) appendToSeries(host[spec.bucketKey], sample, spec);
  if (existing !== host) state.metricHistory.set(key, host);
  // 返回值仍是「3s 直采这一条时序」:状态栏 spark 与既有调用方只读 cpu 队列
  return host.raw3s;
}

const hostHistoryDropListeners = new Set();

/// 注册主机历史清理回调（单向依赖：drawer 在初始化时挂接磁盘/端口缓存回收，避免 store 反向 import）。
export function onHostHistoryDropped(fn) {
  if (typeof fn === 'function') hostHistoryDropListeners.add(fn);
}

/// 会话销毁时清掉曲线与去重条目:同一主机还有别的会话(多标签 / 重连中的新会话)
/// 时保留历史 —— 关掉一个标签不该抹掉这台机器的 24h 曲线。
export function dropSessionMetrics(sessionId) {
  lastRecordedMetric.delete(sessionId);
  const key = historyKeyOf(sessionId);
  sessionHostKeys.delete(sessionId);
  if (!key) return;
  const shared = [...(state.sessions?.values?.() || [])]
    .some((s) => s && s.sessionId !== sessionId && historyKeyOf(s.sessionId) === key);
  if (!shared) {
    state.metricHistory.delete(key);
    for (const fn of hostHistoryDropListeners) {
      try { fn(key); } catch { /* ignore */ }
    }
  }
}

/// 轻量页签红点摘要:只从会话状态按主机取代表会话的 status/manualDisconnect,
/// 不调用 hostHistoryFor()、不构建 L1/L2 卡片字段 —— 供抽屉隐藏或停在 AI 页签
/// 早退前同步顶栏 #rp-mon-dot(全局告警红点,不随抽屉显隐)。
export function monitorDotHosts() {
  const groups = new Map();
  for (const session of state.sessions?.values?.() || []) {
    if (!session) continue;
    const key = hostKeyOf(session);
    const group = groups.get(key);
    if (group) group.push(session);
    else groups.set(key, [session]);
  }
  const hosts = [];
  for (const sessions of groups.values()) {
    const primary = pickPrimarySession(sessions);
    hosts.push({
      status: primary.status || 'disconnected',
      manualDisconnect: !!primary.manualDisconnect,
    });
  }
  return hosts;
}

/// 窗口说明文案(采样粒度 + 是否已采满窗口),L1 范围条与 L2 范围条共用。
/// 只认窗口内 [now - windowMs, now] 的采样时刻,与 buildTimeAlignedSeries 同口径;
/// 一台都还没有窗口内样本时如实说「等待采样…」,不假装实时在采。
export function windowMetaText(hosts, spec, now) {
  let any = false;
  let sparse = false;
  const windowStart = now - spec.windowMs;
  for (const h of hosts) {
    const ts = seriesForRange(h.hist, spec.key).ts;
    if (!Array.isArray(ts) || !ts.length) continue;
    let firstValid = null;
    let lastValid = null;
    for (let i = 0; i < ts.length; i++) {
      const t = ts[i];
      if (!Number.isFinite(t) || t < windowStart || t > now) continue;
      if (firstValid == null) firstValid = t;
      lastValid = t;
    }
    if (firstValid == null) continue;
    any = true;
    if (lastValid - firstValid < spec.windowMs * 0.9) sparse = true;
  }
  if (!any) return `${spec.grainLabel} · 等待采样…`;
  return `${spec.grainLabel} · ${sparse ? '不足窗口真实右对齐' : '实时窗口'}`;
}
