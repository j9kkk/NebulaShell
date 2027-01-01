// L2 根分区一级目录空间占比环形图（SVG Donut + Top-N 分桶 + 双向悬停 + 按需缓存控制）
import { $ } from '../core.js';
import { escapeHtml as esc } from '../../shared/host-util.js';
import { fmtTimeHM, trim1 } from './format.js';

let monitorApi = null;
export function bindDiskPieApi(fn) { monitorApi = typeof fn === 'function' ? fn : null; }

const SLICE_TOKENS = [
  '--chart-slice-1',
  '--chart-slice-2',
  '--chart-slice-3',
  '--chart-slice-4',
  '--chart-slice-5',
  '--chart-slice-6',
];
const OTHER_TOKEN = '--chart-slice-other';
export const DONUT_VIEWBOX = 100;
export const DONUT_RENDER_PX = 84;
// P2 #13: 1.5 渲染 CSS px 换算为 100×100 viewBox 单位（1.5 * 100 / 84 ≈ 1.786）
export const MIN_SLICE_CSS_PX = 1.5;
export const MIN_SLICE_VB_UNITS = (MIN_SLICE_CSS_PX * DONUT_VIEWBOX) / DONUT_RENDER_PX;
export const DISK_FRONTEND_TTL_MS = 300_000;
const DISK_ERROR_BACKOFF_MS = 10_000;
const DISK_MAX_EMPTY_AUTO_RETRIES = 2;

/// 字节数紧凑格式化（供环形图图例与中心读数使用）。
export function fmtSizeBytes(bytes) {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '–';
  if (bytes < 1024) return `${Math.round(bytes)}B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v >= 100 ? Math.round(v) : trim1(v)}${units[i]}`;
}

/// 将后端返回的根分区一级目录数据归并为 Top-N + 其他目录 + 未统计已用空间（分母严格为上报 usedBytes）：
/// - 若上报 usedBytes <= 0：返回空环（denom=0, slices=[]），绝不因残余 du 行画满环；
/// - 若 scanned > usedBytes（硬链/稀疏/APFS 克隆）：保持 denom = usedBytes，按比例收敛各切片占比总和为 100%，
///   同时在 `bytes` 字段保留真实目录大小并标记 `scannedExceedsUsed: true`；
/// - 未统计差值（usedBytes > scanned）始终显式归入「系统预留/无权限」（macOS 为「系统宗卷/快照与未读」），
///   绝不偷偷混入「其他目录」。
export function buildDiskPieSlices(data, { topN = 5 } = {}) {
  if (!data || data.supported === false) {
    return { denom: 0, totalBytes: 0, slices: [], scannedExceedsUsed: false };
  }
  const rawItems = Array.isArray(data.items)
    ? data.items
      .filter((it) => it && typeof it.path === 'string' && Number.isFinite(it.bytes) && it.bytes > 0)
      .slice()
      .sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path))
    : [];
  const scanned = rawItems.reduce((sum, it) => sum + it.bytes, 0);
  const totalBytes = Number.isFinite(data.totalBytes) && data.totalBytes > 0 ? data.totalBytes : 0;

  const hasReportedUsed = Number.isFinite(data.usedBytes);
  if (!hasReportedUsed) {
    return { denom: 0, totalBytes, slices: [], scannedExceedsUsed: false, missingUsedBytes: true };
  }
  if (data.usedBytes <= 0) {
    return { denom: 0, totalBytes, slices: [], scannedExceedsUsed: false, missingUsedBytes: false };
  }
  const denom = data.usedBytes;

  const scannedExceedsUsed = scanned > denom;
  const arcScale = scannedExceedsUsed && scanned > 0 ? (denom / scanned) : 1;
  const top = rawItems.slice(0, topN);
  const restBytes = rawItems.slice(topN).reduce((sum, it) => sum + it.bytes, 0);
  const unmeasured = !scannedExceedsUsed && denom > scanned ? (denom - scanned) : 0;

  const slices = top.map((it, idx) => ({
    label: it.path,
    bytes: it.bytes,
    arcWeight: it.bytes * arcScale,
    colorVar: SLICE_TOKENS[idx % SLICE_TOKENS.length],
    kind: 'dir',
  }));
  if (restBytes > 0) {
    slices.push({
      label: '其他目录',
      bytes: restBytes,
      arcWeight: restBytes * arcScale,
      colorVar: unmeasured > 0 ? SLICE_TOKENS[5] : OTHER_TOKEN,
      kind: 'other',
    });
  }
  const timedOutDirs = Array.isArray(data.timedOutDirs)
    ? data.timedOutDirs.filter((d) => typeof d === 'string' && d.trim())
    : [];
  const hasTimedOutDirs = timedOutDirs.length > 0;
  if (unmeasured > 0) {
    slices.push({
      label: hasTimedOutDirs
        ? '未扫完/系统预留'
        : (data.os === 'darwin' ? '系统宗卷/快照与未读' : '系统预留/无权限'),
      bytes: unmeasured,
      arcWeight: unmeasured,
      colorVar: OTHER_TOKEN,
      kind: 'unmeasured',
    });
  }

  for (const s of slices) {
    s.pctOfUsed = (s.arcWeight / denom) * 100;
    s.pctOfTotal = totalBytes > 0 ? (s.bytes / totalBytes) * 100 : null;
  }
  return { denom, totalBytes, slices, scannedExceedsUsed, timedOutDirs, missingUsedBytes: false };
}

/// 计算 SVG `<circle>` stroke-dasharray / stroke-dashoffset 弧段几何：
/// - 单切片（100%）闭合成整圆、零缺口；
/// - 多切片间留 `gapDeg` 视觉缝隙，极小切片弧长钳制 >= `minArcPx`（默认换算为 1.5 渲染 CSS px 对应 viewBox 单位）。
export function computeDonutGeometry(slices, { radius = 36, minArcPx = MIN_SLICE_VB_UNITS, gapDeg = 1.5 } = {}) {
  const circ = 2 * Math.PI * radius;
  if (!Array.isArray(slices) || !slices.length) return [];
  const weightOf = (s) => {
    const w = Number.isFinite(s?.arcWeight) ? s.arcWeight : s?.bytes;
    return Number.isFinite(w) && w > 0 ? w : 0;
  };
  const totalWeight = slices.reduce((sum, s) => sum + weightOf(s), 0);
  if (!(totalWeight > 0)) return [];

  if (slices.length === 1) {
    return [{
      ...slices[0],
      arcLen: circ,
      dashArray: `${circ.toFixed(2)} 0`,
      dashOffset: 0,
    }];
  }

  const gapPx = (gapDeg / 360) * circ;
  const usableCirc = Math.max(1, circ - gapPx * slices.length);
  const rawLens = slices.map((s) => (weightOf(s) / totalWeight) * usableCirc);

  const effMin = Math.min(minArcPx, usableCirc / slices.length);
  const lengths = rawLens.slice();
  let deficit = 0;
  let surplusPool = 0;
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] < effMin) {
      deficit += effMin - lengths[i];
      lengths[i] = effMin;
    } else {
      surplusPool += lengths[i] - effMin;
    }
  }
  if (deficit > 0 && surplusPool > 0) {
    const scale = Math.max(0, 1 - deficit / surplusPool);
    for (let i = 0; i < lengths.length; i++) {
      if (lengths[i] > effMin) {
        lengths[i] = effMin + (lengths[i] - effMin) * scale;
      }
    }
  }

  const out = [];
  let offset = 0;
  for (let i = 0; i < slices.length; i++) {
    const len = Math.max(0, lengths[i]);
    const rest = Math.max(0, circ - len);
    out.push({
      ...slices[i],
      arcLen: len,
      dashArray: `${len.toFixed(2)} ${rest.toFixed(2)}`,
      dashOffset: -offset,
    });
    offset += len + gapPx;
  }
  return out;
}

function connKeyOf(host) {
  const sid = host?.sessionId || '';
  const connEpoch = host?.primarySession?.connectionEpoch ?? '';
  const metricsEpoch = host?.metrics?.epoch ?? '';
  return `${sid}|${connEpoch}|${metricsEpoch}`;
}

const diskStateByHost = new Map();
let activeDiskHostKey = null;
let activeDiskConnKey = null;
let diskReqSeq = 0;
let diskEventsBound = false;

function invalidateDiskRenderSig(box) {
  if (box?.dataset) delete box.dataset.renderSig;
}

function setDiskHoverIdx(box, idx) {
  if (!box) return;
  const st = activeDiskHostKey ? diskStateByHost.get(activeDiskHostKey) : null;
  const slices = st?.slices || [];
  const centerVal = box.querySelector?.('[data-disk-slot="center-val"]');
  const centerLbl = box.querySelector?.('[data-disk-slot="center-lbl"]');
  const detailEl = box.querySelector?.('[data-disk-slot="hover-detail"]');

  if (idx == null || !slices[idx]) {
    if (box.dataset) delete box.dataset.activeSlice;
    for (const el of box.querySelectorAll?.('[data-disk-slice], [data-disk-legend]') || []) {
      if (el.dataset) delete el.dataset.active;
    }
    if (centerVal) centerVal.textContent = st?.denom > 0 ? fmtSizeBytes(st.denom) : '–';
    if (centerLbl) centerLbl.textContent = '已用';
    if (detailEl) detailEl.textContent = st?.defaultDetail || '';
    return;
  }

  const s = slices[idx];
  if (box.dataset) box.dataset.activeSlice = String(idx);
  for (const el of box.querySelectorAll?.('[data-disk-slice]') || []) {
    if (el.dataset) el.dataset.active = String(el.dataset.diskSlice === String(idx));
  }
  for (const el of box.querySelectorAll?.('[data-disk-legend]') || []) {
    if (el.dataset) el.dataset.active = String(el.dataset.diskLegend === String(idx));
  }
  if (centerVal) centerVal.textContent = `${s.pctOfUsed.toFixed(s.pctOfUsed >= 10 ? 0 : 1)}%`;
  if (centerLbl) centerLbl.textContent = s.label.length > 8 ? `${s.label.slice(0, 7)}…` : s.label;
  if (detailEl) {
    const totalPart = s.pctOfTotal != null ? ` · 占总盘 ${s.pctOfTotal.toFixed(1)}%` : '';
    detailEl.textContent = `${s.label} ${fmtSizeBytes(s.bytes)} · 占已用 ${s.pctOfUsed.toFixed(1)}%${totalPart}`;
  }
}

function bindDiskPieEvents(box) {
  if (diskEventsBound || !box || typeof box.addEventListener !== 'function') return;
  diskEventsBound = true;
  box.addEventListener('pointerover', (e) => {
    const target = e.target?.closest?.('[data-disk-slice], [data-disk-legend]');
    if (!target || !box.contains?.(target)) return;
    const raw = target.dataset?.diskSlice ?? target.dataset?.diskLegend;
    const idx = Number(raw);
    if (Number.isInteger(idx) && idx >= 0) setDiskHoverIdx(box, idx);
  });
  box.addEventListener('pointerleave', () => setDiskHoverIdx(box, null));
}

function renderDiskPieDom(hostKey) {
  const box = $('#rp-mon-disk-pie-box');
  const refreshBtn = $('#rp-mon-disk-refresh');
  if (!box) return;
  bindDiskPieEvents(box);
  const st = diskStateByHost.get(hostKey);
  if (refreshBtn) {
    const loading = st?.status === 'loading';
    refreshBtn.disabled = loading;
    refreshBtn.dataset.loading = String(loading);
    refreshBtn.classList?.toggle('hidden', st?.status === 'unsupported');
  }
  if (!st || st.status === 'idle' || st.status === 'unsupported') {
    invalidateDiskRenderSig(box);
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');

  // P1 #4: 任何非就绪态替换 DOM 前必须清除 renderSig，防止 A(cached) -> B(loading) -> A 跳过重绘！
  if (st.status === 'loading' && !st.data) {
    invalidateDiskRenderSig(box);
    box.innerHTML = `<div class="rp-mon-disk-state"><span class="rp-mon-mini-spin" aria-hidden="true"></span><span>正在扫描 / 一级目录占比…</span></div>`;
    return;
  }
  if (st.status === 'error' && !st.data) {
    invalidateDiskRenderSig(box);
    box.innerHTML = `<div class="rp-mon-disk-state is-err"><span>${esc(st.error || '扫描失败')}</span><button type="button" class="rp-mon-inline-btn" data-mon="refresh-disk">重试</button></div>`;
    return;
  }
  const data = st.data;
  if (data?.timedOut || data?.incomplete) {
    invalidateDiskRenderSig(box);
    box.innerHTML = `<div class="rp-mon-disk-state is-warn"><span>${esc(data.error || '扫描超时')}</span><button type="button" class="rp-mon-inline-btn" data-mon="refresh-disk">重试</button></div>`;
    return;
  }

  const { denom, totalBytes, slices, scannedExceedsUsed, timedOutDirs = [], missingUsedBytes } = buildDiskPieSlices(data);
  if (missingUsedBytes) {
    invalidateDiskRenderSig(box);
    box.innerHTML = `<div class="rp-mon-disk-state is-warn"><span>无法获取根分区已用容量，请重试</span><button type="button" class="rp-mon-inline-btn" data-mon="refresh-disk">重试</button></div>`;
    return;
  }
  const arcs = computeDonutGeometry(slices, { radius: 36 });
  const timeStr = data?.cachedAt ? fmtTimeHM(data.cachedAt) : '';
  const timedOutText = timedOutDirs.length
    ? `未扫完: ${timedOutDirs.slice(0, 3).join(', ')}${timedOutDirs.length > 3 ? ` 等 ${timedOutDirs.length} 项` : ''}（点刷新重扫）`
    : '';
  const defaultDetail = [
    timedOutText || '按已用空间占比',
    scannedExceedsUsed ? '含稀疏/硬链归一化' : '',
    !timedOutText && data?.partial ? '部分目录无权限' : '',
    timeStr ? `更新 ${timeStr}` : '',
  ].filter(Boolean).join(' · ');

  st.slices = slices;
  st.denom = denom;
  st.totalBytes = totalBytes;
  st.defaultDetail = defaultDetail;

  const refreshErr = st.status === 'error' ? (st.error || '刷新失败') : '';
  const sig = `${hostKey}|${st.connKey}|${totalBytes}|${denom}|${data?.cachedAt || 0}|${timedOutDirs.join(',')}|${refreshErr}|${defaultDetail}|${slices.map((s) => `${s.label}:${s.bytes}`).join(',')}`;
  if (box.dataset?.renderSig === sig && box.innerHTML) return;
  if (box.dataset) box.dataset.renderSig = sig;

  const arcsSvg = arcs.length
    ? arcs.map((a, idx) => (
      `<circle class="rp-mon-donut-arc" data-disk-slice="${idx}" cx="50" cy="50" r="36"`
      + ` stroke="var(${a.colorVar})" stroke-dasharray="${a.dashArray}" stroke-dashoffset="${a.dashOffset.toFixed(2)}" />`
    )).join('')
    : '';

  const legendHtml = slices.length
    ? slices.map((s, idx) => {
      const totalPart = s.pctOfTotal != null ? `（占总盘 ${s.pctOfTotal.toFixed(1)}%）` : '';
      const tip = `${s.label}: ${fmtSizeBytes(s.bytes)} · 占已用 ${s.pctOfUsed.toFixed(1)}%${totalPart}`;
      return `<div class="rp-mon-disk-row" data-disk-legend="${idx}" title="${esc(tip)}">`
        + `<span class="rp-mon-disk-swatch" style="background:var(${s.colorVar})" aria-hidden="true"></span>`
        + `<span class="rp-mon-disk-dir">${esc(s.label)}</span>`
        + `<span class="rp-mon-disk-sz">${esc(fmtSizeBytes(s.bytes))}</span>`
        + `<span class="rp-mon-disk-pct">${s.pctOfUsed.toFixed(s.pctOfUsed >= 10 ? 0 : 1)}%</span>`
        + `</div>`;
    }).join('')
    : '<div class="rp-mon-disk-empty">暂无已用目录数据</div>';

  const refreshErrHtml = refreshErr
    ? `<div class="rp-mon-disk-state is-err"><span>刷新失败：${esc(refreshErr)}（当前展示旧缓存）</span><button type="button" class="rp-mon-inline-btn" data-mon="refresh-disk">重试</button></div>`
    : '';

  box.innerHTML = `
    <div class="rp-mon-disk-pie-layout">
      <div class="rp-mon-donut-wrap">
        <svg class="rp-mon-donut-svg" viewBox="0 0 100 100" aria-label="根分区一级目录占比">
          <circle class="rp-mon-donut-track" cx="50" cy="50" r="36" />
          ${arcsSvg}
        </svg>
        <div class="rp-mon-donut-center" aria-hidden="true">
          <strong class="rp-mon-donut-val" data-disk-slot="center-val">${esc(denom > 0 ? fmtSizeBytes(denom) : '–')}</strong>
          <span class="rp-mon-donut-lbl" data-disk-slot="center-lbl">已用</span>
        </div>
      </div>
      <div class="rp-mon-disk-legend">${legendHtml}</div>
    </div>
    <div class="rp-mon-disk-meta" data-disk-slot="hover-detail">${esc(defaultDetail)}</div>
    ${refreshErrHtml}`;
}

/// 在 L2 展示某台在线主机时同步根分区目录占比：
/// - P1 #5: 按 (sessionId, connectionEpoch, metrics.epoch) 识别重连换代，重连后立即失效重采；
/// - 基于后端 `cachedAt` 计算新鲜度（钳制未来时钟偏移），TTL 到期后自动向后端重新校验；
/// - 重校验失败时保留旧数据同时展示错误与重试入口，并在短冷却后允许再次自动校验。
export function syncDiskPieForHost(host, { force = false } = {}) {
  const isWindows = String(host?.metrics?.os || '').toLowerCase() === 'windows';
  if (!host || host.status !== 'connected' || !host.supported || isWindows) {
    resetDiskPieView();
    $('#rp-mon-disk-pie-box')?.classList?.add('hidden');
    $('#rp-mon-disk-refresh')?.classList?.toggle('hidden', isWindows);
    return;
  }
  const hostKey = host.hostKey;
  const sessionId = host.sessionId;
  const connKey = connKeyOf(host);
  activeDiskHostKey = hostKey;
  activeDiskConnKey = connKey;

  let st = diskStateByHost.get(hostKey);
  if (!st || st.connKey !== connKey) {
    st = {
      sessionId, connKey, status: 'idle', data: null, error: '', reqSeq: 0,
      fetchedAt: 0, nextRevalidateAt: 0, autoRetryCount: 0, retryableIncomplete: false,
      retryWithForce: false, slices: [], denom: 0, defaultDetail: '',
    };
    diskStateByHost.set(hostKey, st);
  }

  const now = Date.now();
  const hasValidData = !!(st.data && !st.data.timedOut && !st.data.incomplete && Number.isFinite(st.data.usedBytes));
  const expired = st.nextRevalidateAt > 0 && now >= st.nextRevalidateAt;
  const canAutoRetryEmpty = !hasValidData && st.retryableIncomplete && st.autoRetryCount < DISK_MAX_EMPTY_AUTO_RETRIES;
  if (!force && st.status === 'loading') {
    renderDiskPieDom(hostKey);
    return;
  }
  if (!force && st.status === 'error' && (!expired || (!hasValidData && !canAutoRetryEmpty))) {
    renderDiskPieDom(hostKey);
    return;
  }
  if (!force && !expired && (st.status === 'ready' || st.status === 'unsupported')) {
    renderDiskPieDom(hostKey);
    return;
  }

  if (typeof monitorApi !== 'function') return;
  const effectiveForce = !!force || !!st.retryWithForce;
  if (force) {
    st.autoRetryCount = 0;
  } else if (st.status === 'error' && !hasValidData) {
    st.autoRetryCount += 1;
  }
  const seq = ++diskReqSeq;
  st.reqSeq = seq;
  st.status = 'loading';
  st.error = '';
  renderDiskPieDom(hostKey);

  let req;
  try {
    req = monitorApi('ssh:monitorDiskUsage', { sessionId, force: effectiveForce });
  } catch (err) {
    st.status = 'error';
    st.error = String(err?.message || err || '扫描失败');
    st.retryableIncomplete = false;
    st.retryWithForce = effectiveForce;
    st.nextRevalidateAt = Date.now() + DISK_ERROR_BACKOFF_MS;
    if (activeDiskHostKey === hostKey && activeDiskConnKey === connKey) renderDiskPieDom(hostKey);
    return;
  }
  if (!req || typeof req.then !== 'function') return;
  req.then(
    (res) => {
      if (diskStateByHost.get(hostKey) !== st || st.reqSeq !== seq || st.connKey !== connKey) return;
      const doneNow = Date.now();
      const rawCachedAt = Number(res?.cachedAt);
      const effectiveCachedAt = Number.isFinite(rawCachedAt) && rawCachedAt > 0
        ? Math.min(rawCachedAt, doneNow)
        : doneNow;
      if (!res || res.supported === false) {
        st.fetchedAt = effectiveCachedAt;
        st.status = 'unsupported';
        st.data = null;
        st.autoRetryCount = 0;
        st.retryableIncomplete = false;
        st.retryWithForce = false;
        st.nextRevalidateAt = effectiveCachedAt + DISK_FRONTEND_TTL_MS;
      } else if (res.timedOut || res.incomplete || !Number.isFinite(res.usedBytes)) {
        // 已解析返回 timedOut / incomplete / 缺少 usedBytes 与 reject 走同一失败策略：
        // 若已有有效旧环则保留旧环并展示刷新错误条，且一律采用 10s 短退避而非 300s TTL；
        // 若本次是 manual force 刷新失败，保留 retryWithForce 以便 10s 退避重试绕过 300s 后端缓存。
        const errMsg = res.error
          || (res.timedOut ? '扫描超时' : res.incomplete ? '扫描输出不完整' : '无法获取根分区已用容量');
        const prevValid = !!(st.data && !st.data.timedOut && !st.data.incomplete && Number.isFinite(st.data.usedBytes));
        st.status = 'error';
        st.error = errMsg;
        st.retryableIncomplete = !!(res.timedOut || res.incomplete || !Number.isFinite(res.usedBytes));
        st.retryWithForce = effectiveForce;
        if (!prevValid) st.data = res;
        st.nextRevalidateAt = doneNow + DISK_ERROR_BACKOFF_MS;
      } else {
        st.fetchedAt = effectiveCachedAt;
        st.status = 'ready';
        st.data = res;
        st.error = '';
        st.autoRetryCount = 0;
        st.retryableIncomplete = false;
        st.retryWithForce = false;
        const rawTtl = Number(res?.ttlMs);
        const effectiveTtl = Number.isFinite(rawTtl) && rawTtl > 0
          ? Math.max(DISK_ERROR_BACKOFF_MS, Math.min(DISK_FRONTEND_TTL_MS, rawTtl))
          : DISK_FRONTEND_TTL_MS;
        const naturalExpire = effectiveCachedAt + effectiveTtl;
        st.nextRevalidateAt = naturalExpire <= doneNow
          ? doneNow + DISK_ERROR_BACKOFF_MS
          : naturalExpire;
      }
      if (activeDiskHostKey === hostKey && activeDiskConnKey === connKey) {
        renderDiskPieDom(hostKey);
      }
    },
    (err) => {
      if (diskStateByHost.get(hostKey) !== st || st.reqSeq !== seq || st.connKey !== connKey) return;
      st.status = 'error';
      st.error = String(err?.message || err || '扫描失败');
      st.retryableIncomplete = false;
      st.retryWithForce = effectiveForce;
      st.nextRevalidateAt = Date.now() + DISK_ERROR_BACKOFF_MS;
      if (activeDiskHostKey === hostKey && activeDiskConnKey === connKey) {
        renderDiskPieDom(hostKey);
      }
    },
  );
}

export function resetDiskPieView() {
  activeDiskHostKey = null;
  activeDiskConnKey = null;
  const box = $('#rp-mon-disk-pie-box');
  invalidateDiskRenderSig(box);
  if (box?.dataset) delete box.dataset.activeSlice;
}

export function dropDiskPieCache(hostKey) {
  if (hostKey) diskStateByHost.delete(hostKey);
}
