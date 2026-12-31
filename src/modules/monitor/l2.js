// L2 单机详情:诊断卡、三张折线图(renderTrendCharts / plotTimeSeries / 时间轴)、
// 顶栏主机快切菜单(overlay-manager 注册)与 renderL2 装配。
import { $ } from '../core.js';
import { bindGlideHighlight } from '../core/glide.js';
import { bindSmoothDetails, cancelExitTransition, runExitTransition, syncSegmentedThumb } from '../core/motion.js';
import { closeOverlay, isOverlayOpen, openOverlay } from '../overlay-manager.js';
import { escapeHtml as esc } from '../../shared/host-util.js';
import { fmtBytes, fmtDiskPair, fmtDrawerPct, fmtLat, fmtMemPair, fmtSpanShort, fmtTimeHM, fmtTimeHMS, maxOfSeriesValues, trim1 } from './format.js';
import { currentMonitorRange, monitorRangeSpec, seriesForRange } from './store.js';
import { SHORT_AXIS_THRESHOLD_MS, formatAdaptiveWindowMeta, resolveAdaptiveWindow } from './window.js';
import {
  CHART_DOM, CHART_KEYS, CHART_PAD_X, CHART_VIEW_H, CHART_VIEW_W,
  applyChartHover, bindChartHover, bindChartZoom, buildTimeAlignedSeries, calcNetCeiling,
  clearChartHover, clearL2Zoom, fmtYAxisBytes, getL2Zoom, hasActiveMonitorHover, hideChartHover,
  latestRawSampleTs, selectSeriesTierForWindow, seriesSnapshots, syncChartHostKey, visibleMaxOfSeries,
} from './charts.js';
import { resetDiskPieView, syncDiskPieForHost } from './disk-pie.js';
import { stopPortsPolling, syncPortsForHost } from './ports.js';

const STALE_THRESHOLD_MS = 45_000;
let currentL2Scope = null;

/// L2 时间对齐绘制:与 L1 共用 buildTimeAlignedSeries,只换尺寸与目标元素。
/// 曲线只画真实采集到的一段,不足窗口时左侧虚线底轨 + 起点竖标;0 点或缩放态下把端点圆
/// 显式 visibility=hidden(不靠负坐标隐藏,overflow 可见时负坐标会被拉成横椭圆)。
/// 返回 { coords, pts, res }。
/// padX=8:viewBox 固定 260,而图区宽度最小只有 210px(面板 260px 档),折算后
/// 端点距容器边 8/260*210 = 6.46px —— 必须 ≥ 高亮点半宽 4px + 1px 外环 = 5px,
/// 否则极窄档的高亮圆环会被削平。
function plotTimeSeries(hist, metricKey, maxVal, els, nowTs, viewWindow = null) {
  const spec = monitorRangeSpec(currentMonitorRange());
  const res = buildTimeAlignedSeries(hist, spec.key, metricKey, CHART_VIEW_W, CHART_VIEW_H, CHART_PAD_X, 6, maxVal, nowTs, viewWindow);
  const multi = res.pts.length > 1;
  if (els.line) els.line.setAttribute('d', multi ? res.dLine : '');
  if (els.area) els.area.setAttribute('d', multi ? res.dArea : '');
  if (els.pt) {
    // 手动缩放态隐藏实时端点圆；自适应冷启动窗（viewWindow.adaptive）仍属实时态，必须保留端点圆。
    if (res.lastPt && (!viewWindow || viewWindow.adaptive)) {
      els.pt.setAttribute('visibility', 'visible');
      els.pt.setAttribute('cx', res.lastPt.x.toFixed(2));
      els.pt.setAttribute('cy', res.lastPt.y.toFixed(2));
    } else {
      els.pt.setAttribute('visibility', 'hidden');
      els.pt.setAttribute('cx', '-10');
      els.pt.setAttribute('cy', '-10');
    }
  }
  const baseY = (CHART_VIEW_H - 6).toFixed(2);
  const setLine = (el, x1, x2, y1, y2) => {
    if (!el) return;
    el.setAttribute('x1', x1.toFixed(2));
    el.setAttribute('x2', x2.toFixed(2));
    el.setAttribute('y1', y1);
    el.setAttribute('y2', y2);
    el.setAttribute('visibility', 'visible');
  };
  const hide = (el) => { if (el) el.setAttribute('visibility', 'hidden'); };
  if (!res.pts.length) {
    setLine(els.rail, CHART_PAD_X, CHART_VIEW_W - CHART_PAD_X, baseY, baseY);
    hide(els.tick);
  } else if (res.isSparse && res.firstX > CHART_PAD_X + 4) {
    setLine(els.rail, CHART_PAD_X, res.firstX, baseY, baseY);
    setLine(els.tick, res.firstX, res.firstX, '6', baseY);
  } else {
    hide(els.rail);
    hide(els.tick);
  }
  return { coords: res.pts.map((p) => [p.x, p.y]), pts: res.pts, res };
}

function applyChartYAxis(key, [topLabel, midLabel, botLabel]) {
  const dom = CHART_DOM[key];
  const topEl = dom.ytickTop ? $(dom.ytickTop) : null;
  const midEl = dom.ytickMid ? $(dom.ytickMid) : null;
  const botEl = dom.ytickBot ? $(dom.ytickBot) : null;
  if (topEl) topEl.textContent = topLabel;
  if (midEl) midEl.textContent = midLabel;
  if (botEl) botEl.textContent = botLabel;
}

/// L1 / L2 两组分段器共用同一个 state.monitorRange:这里按当前范围统一刷 aria-pressed
/// 与滑动胶囊滑块,切换后两级视图永远显示同一档(不允许各画各的)。
export function syncRangeButtons({ skipGroup = null } = {}) {
  const range = currentMonitorRange();
  const nodes = typeof document !== 'undefined' && typeof document.querySelectorAll === 'function'
    ? document.querySelectorAll('[data-mon-range]')
    : [];
  const activeByGroup = new Map();
  for (const btn of nodes) {
    const on = btn.dataset.monRange === range;
    btn.setAttribute('aria-pressed', String(on));
    const group = btn.closest?.('.rp-mon-range-group') || btn.parentElement || null;
    if (group && group !== skipGroup) {
      if (!activeByGroup.has(group)) activeByGroup.set(group, null);
      if (on) activeByGroup.set(group, btn);
    }
  }
  for (const [group, active] of activeByGroup) syncSegmentedThumb(group, active);
}

export function renderDiagCard(host) {
  const card = $('#rp-diag-card');
  if (!card) return;
  card.classList.remove('hidden');
  bindSmoothDetails($('#rp-diag-details'));
  const summary = host.diagSummary || (host.manualDisconnect ? '已手动断开连接' : '连接已断开');
  const raw = host.manualDisconnect ? '' : String(host.diagRaw || '');
  const setText = (sel, txt) => { const el = $(sel); if (el) el.textContent = txt; };
  setText('#rp-diag-summary', summary);
  setText('#rp-diag-sub', host.manualDisconnect
    ? '你已主动断开当前会话，随时可以一键重连。'
    : '检查网络连通性、端口或凭据，或交由 AI 排查。');
  setText('#rp-diag-target', host.addr || host.name);
  setText('#rp-diag-status', host.status);
  setText('#rp-diag-raw', raw || '无额外底层错误输出（正常关闭或手动断开）');
}

/// 三槽时间轴(与原型 renderL2AxisHtml 一致):n=0 或无 ts → empty(隐藏);
/// 缩放态按窗口起/中/终铺满（跨度 <10 分钟用 HH:mm:ss 防刻度重合）；
/// 非缩放态 n=1 只右端;n>=2 且不足一个窗口 → data-axis=two 且左槽写「不足窗口(已采 X)」;
/// 采满窗口才 three(起/中/终,分钟精度)。raw3s 滞后 >45s 时挂 data-stale="true"。
function applyChartAxis(key, snap) {
  const dom = CHART_DOM[key];
  const axis = $(dom.axis);
  if (!axis) return;
  const startEl = $(dom.axisStart);
  const midEl = $(dom.axisMid);
  const endEl = $(dom.axisEnd);
  const setText = (el, txt) => { if (el) el.textContent = txt; };
  const clear = () => { setText(startEl, ''); setText(midEl, ''); setText(endEl, ''); };
  const tsArr = snap && Array.isArray(snap.ts) ? snap.ts : [];
  const n = tsArr.length;
  const valid = n > 0 && tsArr.some((t) => Number.isFinite(t));

  const stale = Number.isFinite(snap.rawEndTs) && Number.isFinite(snap.nowTs)
    && (snap.nowTs - snap.rawEndTs > STALE_THRESHOLD_MS);
  if (!valid) {
    axis.dataset.axis = 'empty';
    axis.dataset.stale = 'false';
    clear();
    return;
  }
  axis.dataset.stale = String(stale);
  if (snap.zoomed && Number.isFinite(snap.windowStart) && Number.isFinite(snap.windowEnd)) {
    const span = snap.windowEnd - snap.windowStart;
    const fmt = span < 600_000 ? fmtTimeHMS : fmtTimeHM;
    axis.dataset.axis = 'three';
    setText(startEl, fmt(snap.windowStart));
    setText(midEl, fmt((snap.windowStart + snap.windowEnd) / 2));
    setText(endEl, fmt(snap.windowEnd));
    return;
  }
  if (n === 1) {
    axis.dataset.axis = 'single';
    clear();
    setText(endEl, fmtTimeHMS(tsArr[0]));
    return;
  }
  const winSpan = Number.isFinite(snap.windowStart) && Number.isFinite(snap.windowEnd)
    ? Math.max(0, snap.windowEnd - snap.windowStart)
    : Infinity;
  const fmt = winSpan < SHORT_AXIS_THRESHOLD_MS ? fmtTimeHMS : fmtTimeHM;
  const start = fmt(tsArr[0]);
  const mid = fmt(tsArr[Math.floor((n - 1) / 2)]);
  const end = fmt(tsArr[n - 1]);
  if (snap.sparse) {
    axis.dataset.axis = 'two';
    setText(startEl, `已采 ${fmtSpanShort(snap.spanMs)} · ${start}`);
    setText(midEl, mid);
    setText(endEl, end);
    return;
  }
  axis.dataset.axis = 'three';
  setText(startEl, start);
  setText(midEl, mid);
  setText(endEl, end);
}

export function renderTrendCharts(host) {
  const setText = (sel, txt) => { const el = $(sel); if (el) el.textContent = txt; };
  const m = host.metrics;
  const spec = monitorRangeSpec(currentMonitorRange());
  const now = Date.now();
  const memTotalMB = host.hist?.memTotalMB ?? null;
  const rawEndTs = latestRawSampleTs(host.hist);
  const winVals = (pts) => pts.map((p) => p.v);
  const winTs = (pts) => pts.map((p) => p.ts);

  // 换了一台主机 / 换了一档范围:旧的悬停坐标与缩放窗口没有意义,先清干净再渲染
  syncChartHostKey(`${host.hostKey}:${spec.key}`);
  const zoom = getL2Zoom(host.hostKey, spec.key);
  const eff = resolveAdaptiveWindow(host.hist ? [host] : [], spec.key, now);
  const activeWin = zoom || eff.viewWindow;
  const activeTier = zoom ? selectSeriesTierForWindow(host.hist, spec.key, zoom) : eff.tierSpec;
  const series = seriesForRange(host.hist, activeTier.key);
  const windowStart = zoom ? zoom.startTs : eff.windowStart;
  const windowEnd = zoom ? zoom.endTs : eff.windowEnd;
  currentL2Scope = { hostKey: host.hostKey, rangeKey: spec.key, hist: host.hist };

  // 同步缩放按钮与窗口元信息
  $('#rp-mon-l2-zoom-reset')?.classList?.toggle('hidden', !zoom);
  setText(
    '#rp-mon-l2-window-meta',
    zoom
      ? `${activeTier.grainLabel} · 已缩放`
      : formatAdaptiveWindowMeta(eff),
  );

  // CPU 卡
  setText('#rp-mon-cpu-val', m ? fmtDrawerPct(m.cpuPct) : '–');
  const cpu = plotTimeSeries(host.hist, 'cpu', 100, {
    line: $('#rp-mon-cpu-line'), area: $('#rp-mon-cpu-area'), pt: $('#rp-mon-cpu-pt'),
    rail: $('#rp-mon-cpu-rail'), tick: $('#rp-mon-cpu-tick'),
  }, now, activeWin);
  applyChartYAxis('cpu', ['100%', '50%', '0%']);
  const cpuVals = winVals(cpu.pts);
  if (cpuVals.length) {
    setText('#rp-mon-cpu-max', fmtDrawerPct(maxOfSeriesValues(cpuVals)));
    setText('#rp-mon-cpu-avg', fmtDrawerPct(cpuVals.reduce((a, b) => a + b, 0) / cpuVals.length));
  } else {
    setText('#rp-mon-cpu-max', '–');
    setText('#rp-mon-cpu-avg', '–');
  }
  seriesSnapshots.set('cpu', {
    count: cpu.pts.length, vals: cpuVals, ts: winTs(cpu.pts), coords: cpu.coords,
    sparse: cpu.res.isSparse, spanMs: cpu.res.spanMs, timed: cpu.res.timed,
    windowStart: cpu.res.windowStart, windowEnd: cpu.res.windowEnd, zoomed: !!zoom, nowTs: now, rawEndTs,
  });

  // 内存卡
  setText('#rp-mon-mem-val', m ? fmtDrawerPct(m.memPct) : '–');
  setText('#rp-mon-mem-det', m ? fmtMemPair(m.memUsedMB, m.memTotalMB) : '');
  const mem = plotTimeSeries(host.hist, 'mem', 100, {
    line: $('#rp-mon-mem-line'), area: $('#rp-mon-mem-area'), pt: $('#rp-mon-mem-pt'),
    rail: $('#rp-mon-mem-rail'), tick: $('#rp-mon-mem-tick'),
  }, now, activeWin);
  applyChartYAxis('mem', ['100%', '50%', '0%']);
  const memVals = winVals(mem.pts);
  if (memVals.length) {
    setText('#rp-mon-mem-max', fmtDrawerPct(maxOfSeriesValues(memVals)));
    if (m && m.memUsedMB != null && m.memTotalMB != null) {
      const availMB = Math.max(0, m.memTotalMB - m.memUsedMB);
      setText('#rp-mon-mem-avail', m.memTotalMB >= 1024 ? `${trim1(availMB / 1024)}GB` : `${Math.round(availMB)}MB`);
    } else if (m && Number.isFinite(m.memPct)) {
      setText('#rp-mon-mem-avail', fmtDrawerPct(100 - m.memPct));
    } else {
      setText('#rp-mon-mem-avail', '–');
    }
  } else {
    setText('#rp-mon-mem-max', '–');
    setText('#rp-mon-mem-avail', '–');
  }
  seriesSnapshots.set('mem', {
    count: mem.pts.length, vals: memVals, coords: mem.coords, ts: winTs(mem.pts),
    memUsedMB: mem.pts.map((p) => p.memUsedMB), memTotalMB,
    sparse: mem.res.isSparse, spanMs: mem.res.spanMs, timed: mem.res.timed,
    windowStart: mem.res.windowStart, windowEnd: mem.res.windowEnd, zoomed: !!zoom, nowTs: now, rawEndTs,
  });

  // 磁盘卡
  const diskPct = m?.diskPct;
  setText('#rp-mon-disk-val', diskPct == null ? '–' : fmtDrawerPct(diskPct));
  setText('#rp-mon-disk-det', m ? fmtDiskPair(m.diskUsedGB, m.diskTotalGB) : '');
  if (m && m.diskUsedGB != null && m.diskTotalGB != null) {
    const availGB = Math.max(0, m.diskTotalGB - m.diskUsedGB);
    setText('#rp-mon-disk-avail', availGB >= 1024 ? `${trim1(availGB / 1024)}TB` : `${trim1(availGB)}GB`);
  } else {
    setText('#rp-mon-disk-avail', '–');
  }
  const diskFill = $('#rp-mon-disk-fill');
  if (diskFill) {
    const pct = diskPct == null ? 0 : Math.max(0, Math.min(100, diskPct));
    const ratio = String(pct / 100);
    if (typeof diskFill.style?.setProperty === 'function') diskFill.style.setProperty('--pct', ratio);
    else if (diskFill.style) diskFill.style['--pct'] = ratio;
    diskFill.classList.toggle('warn', pct >= 70 && pct < 90);
    diskFill.classList.toggle('hot', pct >= 90);
  }

  // 网络吞吐卡:↓/↑ 共用同一把标尺，仅按可见窗口 [windowStart, windowEnd] 样本计算天花板
  setText('#rp-mon-net-rx', m ? fmtBytes(m.rxBps) : '–');
  setText('#rp-mon-net-tx', m ? fmtBytes(m.txBps) : '–');
  const coarseBucketMs = activeTier.bucketKey === 'raw3s' ? 0 : (activeTier.bucketMs || 0);
  const ceiling = calcNetCeiling(
    visibleMaxOfSeries(series, ['rx', 'tx'], windowStart, windowEnd, {
      bucketMs: coarseBucketMs,
      isZoomed: !!zoom,
      frozenAt: zoom?.frozenAt ?? null,
    }),
  );
  const netRx = plotTimeSeries(host.hist, 'rx', ceiling, {
    line: $('#rp-mon-net-rx-line'), area: $('#rp-mon-net-rx-area'), pt: $('#rp-mon-net-rx-pt'),
    rail: $('#rp-mon-net-rail'), tick: $('#rp-mon-net-tick'),
  }, now, activeWin);
  const netTx = plotTimeSeries(host.hist, 'tx', ceiling, {
    line: $('#rp-mon-net-tx-line'), pt: $('#rp-mon-net-tx-pt'),
  }, now, activeWin);
  if (netRx.pts.length || netTx.pts.length) {
    setText('#rp-mon-net-max-rx', netRx.pts.length ? fmtBytes(maxOfSeriesValues(winVals(netRx.pts))) : '–');
    setText('#rp-mon-net-max-tx', netTx.pts.length ? fmtBytes(maxOfSeriesValues(winVals(netTx.pts))) : '–');
    setText('#rp-mon-net-scale', `标尺 ${fmtBytes(ceiling)}`);
    applyChartYAxis('net', [fmtYAxisBytes(ceiling), fmtYAxisBytes(ceiling / 2), '0']);
  } else {
    setText('#rp-mon-net-max-rx', '–');
    setText('#rp-mon-net-max-tx', '–');
    setText('#rp-mon-net-scale', '标尺 –');
    applyChartYAxis('net', ['–', '–', '0']);
  }
  const netPts = netRx.pts.length ? netRx.pts : netTx.pts;
  const netRes = netRx.pts.length ? netRx.res : netTx.res;
  seriesSnapshots.set('net', {
    count: netPts.length, ts: winTs(netPts), rxCoords: netRx.coords, txCoords: netTx.coords,
    rx: winVals(netRx.pts), tx: winVals(netTx.pts),
    sparse: netRes.isSparse, spanMs: netRes.spanMs, timed: netRes.timed,
    windowStart: netRes.windowStart, windowEnd: netRes.windowEnd, zoomed: !!zoom, nowTs: now, rawEndTs,
  });

  for (const key of CHART_KEYS) {
    const snap = seriesSnapshots.get(key);
    const wrap = $(CHART_DOM[key].wrap);
    if (wrap) wrap.dataset.hasData = String(!!(snap && snap.count));
    applyChartAxis(key, snap || { ts: [] });
  }

  bindChartHover();
  bindChartZoom({
    chartDom: CHART_DOM,
    snapshots: seriesSnapshots,
    getScope: () => currentL2Scope,
    hideAllHover: () => { for (const k of CHART_KEYS) hideChartHover(k); },
    isHoverActive: hasActiveMonitorHover,
    onZoomChange: () => monitorRedraw(),
  });
  for (const key of CHART_KEYS) applyChartHover(key);
}

// L2 顶栏的主机快切菜单是否展开(纯 UI 态,不进 state)。
// 同时注册进全局 overlay-manager:点外关闭 / 单一 Esc 栈 / nebula:close-menus 都由它统一处理,
// 窄屏 body.rp-overlay 下按 Esc 先收快切菜单、再收监控抽屉。
let switcherOpen = false;
let switcherUnregistering = false;
let switcherGlide = null;
let lastSwitcherHtml = '';
// monitor.js 门面/drawer 在模块初始化时注入总重绘函数(避免 l2 反向 import drawer 形成环)。
let monitorRedraw = () => {};
export function bindMonitorRedraw(fn) { monitorRedraw = fn; }

function setSwitcherMotion(menu) {
  if (!menu) return;
  if (menu.dataset) menu.dataset.motion = 'pop-down';
  else menu.setAttribute?.('data-motion', 'pop-down');
}

function ensureSwitcherGlide(menu) {
  if (!menu) return null;
  switcherGlide = bindGlideHighlight(menu, {
    itemSelector: '.rp-mon-menu-item',
    activeSelector: '.rp-mon-menu-item[aria-selected="true"]',
    insetX: 4,
  });
  return switcherGlide;
}

function hideSwitcherDom() {
  const btn = $('#rp-mon-switcher');
  if (btn) btn.setAttribute('aria-expanded', 'false');
  const menu = $('#rp-mon-menu');
  if (!menu) return;
  switcherGlide?.hide?.();
  const finish = () => {
    if (switcherOpen) return;
    menu.classList.add('hidden');
    if (menu.innerHTML) menu.innerHTML = '';
    lastSwitcherHtml = '';
  };
  if (menu.classList.contains('hidden')) {
    cancelExitTransition(menu);
    finish();
    return;
  }
  setSwitcherMotion(menu);
  runExitTransition(menu, 'is-closing', finish, { targets: [menu] });
}

/// overlay-manager 侧关闭(点外 / Esc / 互斥 / close-menus / resize)时收敛 UI 态。
/// 这时 overlay 条目已被摘除,不能再回调 closeOverlay,否则与 setMonitorSwitcherOpen 形成回环。
function collapseSwitcherFromOverlay(opts = {}) {
  if (!switcherOpen) return;
  switcherOpen = false;
  hideSwitcherDom();
  if (opts.focusTrigger) $('#rp-mon-switcher')?.focus?.();
}

function syncSwitcherOverlay() {
  if (switcherOpen) {
    openOverlay({
      id: 'monitor-switcher',
      kind: 'popover',
      group: 'popover',
      el: () => $('#rp-mon-menu'),
      triggers: () => $('#rp-mon-switcher'),
      closeOnResize: false,
      close: (opts) => collapseSwitcherFromOverlay(opts),
    });
    return;
  }
  if (switcherUnregistering || !isOverlayOpen('monitor-switcher')) return;
  switcherUnregistering = true;
  try {
    closeOverlay('monitor-switcher', { focusTrigger: false, reason: 'switcher-closed' });
  } finally {
    switcherUnregistering = false;
  }
}

export function setMonitorSwitcherOpen(open) {
  const next = !!open;
  if (switcherOpen === next) return;
  switcherOpen = next;
  monitorRedraw();
  syncSwitcherOverlay();
  if (switcherOpen) $('#rp-mon-menu')?.querySelector?.('.rp-mon-menu-item[aria-selected="true"]')?.focus?.();
}

export function toggleMonitorSwitcher() { setMonitorSwitcherOpen(!switcherOpen); }

export const monitorSwitcherOpen = () => switcherOpen;

/// 内部收起(离开 L2 / 主机数 <2 / 返回总览):只收敛 UI 并同步弹层栈,不抢焦点。
export function closeSwitcher() {
  if (!switcherOpen) return;
  switcherOpen = false;
  hideSwitcherDom();
  syncSwitcherOverlay();
}

function renderSwitcher(hosts, host) {
  const btn = $('#rp-mon-switcher');
  if (btn) btn.setAttribute('aria-expanded', String(switcherOpen));
  const dot = $('#rp-mon-switcher-dot');
  if (dot) dot.className = `dot ${host.status === 'error' ? 'error' : host.status}`;
  const name = $('#rp-mon-switcher-name');
  if (name) { name.textContent = host.name; name.title = host.addr; }
  const menu = $('#rp-mon-menu');
  if (!menu) return;
  if (!switcherOpen) {
    if (!menu.classList.contains('hidden') && !menu.classList.contains('is-closing')) hideSwitcherDom();
    else if (menu.classList.contains('hidden')) {
      if (menu.innerHTML) menu.innerHTML = '';
      lastSwitcherHtml = '';
    }
    return;
  }
  cancelExitTransition(menu);
  setSwitcherMotion(menu);
  menu.classList.remove('hidden');
  // ssh:metrics 周期刷新会反复走到这里:内容没变就不重写 DOM,
  // 变了也要把焦点还给重绘前聚焦的那个主机选项(否则键盘用户被踢回 body)。
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  const focusHost = active && typeof menu.contains === 'function' && menu.contains(active)
    ? (active.closest?.('[data-host]')?.dataset?.host ?? null)
    : null;
  const html = hosts.map((h) => {
    const meta = h.status === 'connected' ? fmtLat(h.metrics?.latencyMs) : h.manualDisconnect ? '手动断开' : '已断开';
    return `<button type="button" class="rp-mon-menu-item" role="option" aria-selected="${h.hostKey === host.hostKey}"`
      + ` data-mon="pick-host" data-host="${esc(h.hostKey)}">`
      + `<span class="dot ${h.status === 'error' ? 'error' : h.status}" aria-hidden="true"></span>`
      + `<span class="rp-mon-menu-name">${esc(h.name)}</span>`
      + `${h.isCurrent ? '<span class="mon-badge-cur">当前</span>' : ''}`
      + `<span class="rp-mon-menu-meta">${esc(meta)}</span></button>`;
  }).join('');
  if (lastSwitcherHtml === html && menu.innerHTML) {
    ensureSwitcherGlide(menu)?.sync?.({ instant: true });
    return;
  }
  lastSwitcherHtml = html;
  menu.innerHTML = html;
  ensureSwitcherGlide(menu)?.sync?.({ instant: true });
  if (focusHost) {
    const items = typeof menu.querySelectorAll === 'function' ? [...menu.querySelectorAll('[data-host]')] : [];
    items.find((el) => el.dataset?.host === focusHost)?.focus?.();
  }
}

export function renderL2(hosts, host) {
  const setText = (sel, txt) => { const el = $(sel); if (el) el.textContent = txt; };
  $('#rp-mon-l1')?.classList?.add('hidden');
  $('#rp-mon-l2')?.classList?.remove('hidden');
  $('#rp-mon-empty')?.classList?.add('hidden');
  $('#rp-mon-hero')?.classList?.remove('hidden');
  // 「带指标快照问 AI」只在真的采到了指标时才有意义：断开/连接中/不支持监控时
  // 隐藏并禁用，避免点一下只弹一句「暂无可用指标」。
  const askAi = $('#rp-mon-ask-ai');
  if (askAi) {
    const canAsk = host.status === 'connected' && !(host.metrics && (host.metrics.supported === false || host.metrics.latencyOnly));
    askAi.classList.toggle('hidden', !canAsk);
    askAi.disabled = !canAsk;
    askAi.setAttribute('aria-hidden', canAsk ? 'false' : 'true');
  }

  // 顶栏只在 >=2 台主机时出现:1 台直落 L2 时"全部主机"没有落点
  const hasBar = hosts.length >= 2;
  $('#rp-mon-l2-bar')?.classList?.toggle('hidden', !hasBar);
  // 时间范围分段器独立成行(不随顶栏隐藏):单主机时 L2 也必须能切 1h/12h/1d
  $('#rp-mon-l2-range-bar')?.classList?.remove('hidden');
  syncRangeButtons();
  setText(
    '#rp-mon-l2-window-meta',
    formatAdaptiveWindowMeta(resolveAdaptiveWindow(host.hist ? [host] : [], currentMonitorRange(), Date.now())),
  );
  if (!hasBar) { closeSwitcher(); } else {
    setText('#rp-mon-back-lbl', `全部主机 (${hosts.length})`);
    renderSwitcher(hosts, host);
    const jump = $('#rp-mon-jump-term');
    if (jump) {
      jump.dataset.host = host.hostKey;
      jump.dataset.isCurrent = String(host.isCurrent);
      jump.title = host.isCurrent ? '主终端已在此主机' : '切换主终端到此主机';
    }
    setText('#rp-mon-jump-lbl', host.isCurrent ? '当前终端' : '切到终端');
  }

  const connected = host.status === 'connected';
  const connecting = host.status === 'connecting';
  const dot = $('#rp-mon-status-dot');
  if (dot) dot.className = `dot ${host.status}`;
  const hostEl = $('#rp-mon-host');
  if (hostEl) { hostEl.textContent = host.name; hostEl.title = host.addr; }
  const pill = $('#rp-mon-state-pill');
  if (pill) {
    pill.textContent = connected ? '已连接' : connecting ? '连接中' : '已断开';
    pill.dataset.state = connected ? 'connected' : connecting ? 'connecting' : 'disconnected';
  }
  $('#rp-mon-hero-cur')?.classList?.toggle('hidden', !host.isCurrent);
  const sessEl = $('#rp-mon-hero-sess');
  if (sessEl) {
    sessEl.classList.toggle('hidden', host.sessionCount < 2);
    sessEl.textContent = `${host.sessionCount} 会话`;
  }

  const m = host.metrics;
  const latEl = $('#rp-mon-lat');
  const sub = $('#rp-mon-hero-sub');
  if (connected) {
    sub?.classList?.remove('hidden');
    if (latEl) {
      const ms = m?.latencyMs;
      latEl.textContent = fmtLat(ms);
      latEl.classList.toggle('lat-ok', ms != null && ms < 75);
      latEl.classList.toggle('lat-mid', ms != null && ms >= 75 && ms < 200);
      latEl.classList.toggle('lat-bad', ms != null && ms >= 200);
    }
    setText('#rp-mon-addr', host.addr);
    const addrEl = $('#rp-mon-addr');
    if (addrEl) addrEl.title = host.addr;
  } else {
    sub?.classList?.add('hidden');
  }

  const cardsEl = $('#rp-mon-cards');
  const unsupEl = $('#rp-mon-unsupported');
  const diagCard = $('#rp-diag-card');
  if (!connected) {
    cardsEl?.classList?.add('hidden');
    unsupEl?.classList?.add('hidden');
    $('#rp-mon-l2-zoom-reset')?.classList?.add('hidden');
    // 主机断连/重连中:曲线不再更新,悬停浮层、缩放态与端口轮询必须立刻收起
    clearL2Zoom();
    clearChartHover();
    resetDiskPieView();
    stopPortsPolling();
    $('#rp-mon-ports-card')?.classList?.add('hidden');
    if (connecting) {
      diagCard?.classList?.add('hidden');
      $('#rp-mon-empty')?.classList?.remove('hidden');
      setText('#rp-mon-empty-title', '正在建立 SSH 连接…');
      setText('#rp-mon-empty-desc', '握手完成后将自动开始采集 CPU、内存、磁盘与网络指标。');
      return;
    }
    renderDiagCard(host);
    return;
  }

  diagCard?.classList?.add('hidden');
  if (m && m.supported === false) {
    unsupEl?.classList?.remove('hidden');
    cardsEl?.classList?.add('hidden');
    $('#rp-mon-l2-zoom-reset')?.classList?.add('hidden');
    clearL2Zoom();
    clearChartHover();
    resetDiskPieView();
    // 监听端口探测独立于系统资源采样（如 MSYS / 自定义受限环境），连接态下继续由 ports.js 自主判定支持性
    syncPortsForHost(host);
    return;
  }
  unsupEl?.classList?.add('hidden');
  cardsEl?.classList?.remove('hidden');
  renderTrendCharts(host);
  syncDiskPieForHost(host);
  syncPortsForHost(host);
}
