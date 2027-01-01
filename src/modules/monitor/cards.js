// L1 多机总览:迷你波形卡与主机卡 HTML 构造、筛选/排序/汇总同步与总览装配。
import { $, state } from '../core.js';
import { setFoldOpen, syncSegmentedThumb } from '../core/motion.js';
import { escapeHtml as esc } from '../../shared/host-util.js';
import { icon } from '../../shared/icons.js';
import { fmtBytes, fmtDrawerPct, fmtLat, fmtSpanShort, fmtTimeHM, fmtTimeHMS, latClass, maxOfSeriesValues } from './format.js';
import { currentMonitorRange, isLiveHost, seriesForRange } from './store.js';
import { SHORT_AXIS_THRESHOLD_MS, formatAdaptiveWindowMeta, resolveAdaptiveWindow } from './window.js';
import { L1_CELL_W, L1_H, L1_NET_W, L1_PAD_X, L1_PAD_Y, bindL1WaveHover, buildTimeAlignedSeries, calcNetCeiling, clearL1HoverState, latestRawSampleTs, refreshActiveL1Hover, registerL1HoverSnapshot, visibleMaxOfSeries } from './charts.js';
import { closeSwitcher, syncRangeButtons } from './l2.js';

const STALE_THRESHOLD_MS = 45_000;

function l1GradId(chartId) { return `mon-g-${String(chartId).replace(/[^a-zA-Z0-9_-]/g, '-')}`; }

/// 断线保护底轨:0 点画全宽虚线;稀疏右对齐时只画 [padX, firstX] 并加起点竖标。
function l1RailSvg(res, W, H) {
  const baseY = (H - L1_PAD_Y).toFixed(2);
  if (!res.pts.length) {
    return `<line class="mon-empty-rail" x1="${L1_PAD_X}" y1="${baseY}" x2="${W - L1_PAD_X}" y2="${baseY}" />`;
  }
  if (res.isSparse && res.firstX > L1_PAD_X + 4) {
    const x = res.firstX.toFixed(2);
    return `<line class="mon-empty-rail" x1="${L1_PAD_X}" y1="${baseY}" x2="${x}" y2="${baseY}" />`
      + `<line class="mon-start-tick" x1="${x}" y1="${L1_PAD_Y}" x2="${x}" y2="${baseY}" />`;
  }
  return '';
}

/// 一张迷你波形(含 HTML 悬停层)。metricKey 为 'net' 时同时画 ↓rx / ↑tx 双线。
/// 悬停层必须是 SVG 的兄弟节点:viewBox 用 preserveAspectRatio="none" 会被横向
/// 拉伸,SVG 内的准星/圆点/文字会一起变形。
function miniWaveCard(h, metricKey, labelText, valHtml, liveText, now, eff) {
  const isNet = metricKey === 'net';
  const W = isNet ? L1_NET_W : L1_CELL_W;
  const H = L1_H;
  const series = seriesForRange(h.hist, eff.tierSpec.key);
  let ceil = 100;
  if (isNet) {
    const bucketMs = eff.tierSpec.bucketKey === 'raw3s' ? 0 : (eff.tierSpec.bucketMs || 0);
    const visMax = visibleMaxOfSeries(series, ['rx', 'tx'], eff.windowStart, eff.windowEnd, { bucketMs });
    ceil = calcNetCeiling(Number.isFinite(visMax) ? visMax : maxOfSeriesValues(series.rx, series.tx));
  }
  const primary = buildTimeAlignedSeries(h.hist, eff.baseSpec.key, isNet ? 'rx' : metricKey, W, H, L1_PAD_X, L1_PAD_Y, ceil, now, eff.viewWindow);
  const secondary = isNet ? buildTimeAlignedSeries(h.hist, eff.baseSpec.key, 'tx', W, H, L1_PAD_X, L1_PAD_Y, ceil, now, eff.viewWindow) : null;
  const hasData = primary.pts.length > 0;
  const chartId = `${h.hostKey}:${metricKey}`;
  registerL1HoverSnapshot(chartId, {
    hostKey: h.hostKey,
    metricKey,
    W,
    H,
    windowStart: eff.windowStart,
    windowMs: eff.windowMs,
    bucketMs: eff.tierSpec.bucketMs,
    liveText,
    pts: primary.pts.map((p) => ({ x: p.x, y: p.y, v: p.v, ts: p.ts })),
    txPts: secondary ? secondary.pts.map((p) => ({ x: p.x, y: p.y, v: p.v, ts: p.ts })) : null,
  });

  const cls = isNet ? 'is-rx' : metricKey === 'mem' ? 'is-mem' : 'is-cpu';
  const gradColor = isNet ? 'var(--net-rx-color)' : metricKey === 'mem' ? 'var(--mem-color)' : 'var(--accent)';
  const gradId = l1GradId(chartId);
  const endPt = (res, r, extraCls, slot) => `<circle data-mon-slot="${slot}" class="mon-mini-pt ${extraCls}" cx="${res.lastPt ? res.lastPt.x.toFixed(2) : '-10'}" cy="${res.lastPt ? res.lastPt.y.toFixed(2) : '-10'}" r="${r}" visibility="${res.lastPt ? 'visible' : 'hidden'}" />`;

  return `
    <div class="mon-mini-card${isNet ? ' is-net' : ''}" data-l1-chart="${esc(chartId)}" data-mon="open-l2" data-host="${esc(h.hostKey)}">
      <div class="mon-mini-head">
        <span class="mon-mini-lbl">${labelText}</span>
        ${valHtml}
        <span class="mon-mini-empty" data-mon-slot="empty" hidden>无数据</span>
      </div>
      <div class="mon-mini-chart-wrap" data-chart-id="${esc(chartId)}" data-has-data="${hasData}" data-hover="false">
        <svg class="mon-mini-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">
          <defs>
            <linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="${gradColor}" stop-opacity="0.28" />
              <stop offset="100%" stop-color="${gradColor}" stop-opacity="0.02" />
            </linearGradient>
          </defs>
          <g data-mon-slot="rail">${l1RailSvg(primary, W, H)}</g>
          <path data-mon-slot="area" fill="url(#${gradId})" d="${primary.dArea}" />
          <path data-mon-slot="line" class="mon-mini-line ${cls}" d="${primary.dLine}" />
          ${endPt(primary, 1.4, cls, 'end')}
          ${secondary ? `<path data-mon-slot="tx-line" class="mon-mini-line is-tx" d="${secondary.dLine}" />${endPt(secondary, 1.25, 'is-tx', 'tx-end')}` : ''}
        </svg>
        <div class="mon-mini-crosshair" aria-hidden="true"></div>
        <span class="mon-mini-hdot ${cls}" data-role="hdot-main" data-visible="false" aria-hidden="true"></span>
        ${secondary ? '<span class="mon-mini-hdot is-tx" data-role="hdot-tx" data-visible="false" aria-hidden="true"></span>' : ''}
        <div class="mon-mini-tt" aria-hidden="true"></div>
      </div>
    </div>`;
}

function l1CardAxisParts(series, eff, nowTs, rawEndTs = null) {
  // 与 buildTimeAlignedSeries 同口径：按共享自适应窗口 [eff.windowStart, eff.windowEnd] 统计起止时刻。
  const windowStart = eff.windowStart;
  const windowEnd = eff.windowEnd;
  const ts = Array.isArray(series.ts) ? series.ts : [];
  let startTs = null;
  let endTs = null;
  for (let i = 0; i < ts.length; i++) {
    const t = ts[i];
    if (!Number.isFinite(t) || t < windowStart || t > windowEnd) continue;
    if (startTs == null) startTs = t;
    endTs = t;
  }
  const stale = Number.isFinite(rawEndTs) && nowTs - rawEndTs > STALE_THRESHOLD_MS;
  if (startTs == null) {
    return { left: '等待采样…', right: eff.tierSpec.grainLabel, stale: false };
  }
  const spanMs = Math.max(0, endTs - startTs);
  const fmt = eff.windowMs < SHORT_AXIS_THRESHOLD_MS ? fmtTimeHMS : fmtTimeHM;
  const hostSparse = eff.isBootstrap || (startTs - windowStart) > eff.windowMs * 0.1 || spanMs < eff.windowMs * 0.5;
  const left = hostSparse ? `已采 ${fmtSpanShort(spanMs)} · ${fmt(startTs)}` : fmt(startTs);
  return { left, right: fmt(endTs), stale };
}

/// L1 卡脚共用时间轴:无点 → 等待采样… + 采样说明;起步或混龄后连入 → 左「已采 X · 时间」;滞后挂 data-stale。
function l1CardAxis(series, eff, nowTs, rawEndTs = null) {
  const { left, right, stale } = l1CardAxisParts(series, eff, nowTs, rawEndTs);
  return `<div class="mon-card-axis" data-stale="${stale}"><span class="mon-card-axis-start" data-mon-slot="axis-start">${left}</span><span class="mon-card-axis-end" data-mon-slot="axis-end">${right}</span></div>`;
}

/// 卡片归类:在线 / 非支持 OS(降维 68px)/ 连接中 / 异常断开 / 手动断开。
function hostKind(h) {
  if (h.status === 'connected') return h.supported ? 'online' : 'unsupported';
  if (h.status === 'connecting') return 'connecting';
  return h.manualDisconnect ? 'manual' : 'error';
}

function hostRightMeta(h) {
  if (h.sessionCount > 1) return `<span class="mon-sess-chip">${h.sessionCount} 会话</span>`;
  return `<span class="mon-addr-meta" title="${esc(h.addr)}">${esc(h.shortAddr)}</span>`;
}

/// 「切到终端」图标钮:与整卡热区 .mon-host-hit 是兄弟节点(禁止 button 嵌套 button)。
function jumpTermButton(h, { compact = false } = {}) {
  const label = h.isCurrent ? '当前终端会话' : '切到终端';
  return `<button type="button" class="mon-act-icon" data-mon="jump-term" data-host="${esc(h.hostKey)}"`
    + ` data-active-term="${h.isCurrent}" title="${label}" aria-label="切到 ${esc(h.name)} 终端">`
    + `${icon('terminal', { size: compact ? 12 : 12 })}</button>`;
}

function renderOnlineCard(h, now, eff) {
  const m = h.metrics || {};
  const ms = m.latencyMs;
  const series = seriesForRange(h.hist, eff.tierSpec.key);
  const rawEndTs = latestRawSampleTs(h.hist);
  // 当前值取实际生效桶（含冷启动自动升档）的末位，与曲线末点严格对齐。
  const lastVal = (key, fallback) => {
    const arr = Array.isArray(series[key]) ? series[key] : [];
    const v = arr.length ? arr[arr.length - 1] : null;
    return Number.isFinite(v) ? v : fallback;
  };
  const cpuText = fmtDrawerPct(lastVal('cpu', m.cpuPct));
  const memText = fmtDrawerPct(lastVal('mem', m.memPct));
  const rxText = fmtBytes(lastVal('rx', m.rxBps));
  const txText = fmtBytes(lastVal('tx', m.txBps));
  const diskPct = m.diskPct == null ? null : Math.min(100, Math.max(0, m.diskPct));
  const diskCls = m.diskPct == null ? '' : m.diskPct >= 90 ? 'hot' : m.diskPct >= 70 ? 'warn' : '';
  const netVal = `<span class="mon-mini-net" data-mon-slot="val"><span class="mon-rx">↓</span><span data-mon-slot="rx">${esc(rxText)}</span><span class="mon-tx">↑</span><span data-mon-slot="tx">${esc(txText)}</span></span>`;
  return `
    <div class="mon-host-card" data-kind="online" data-current="${h.isCurrent}" data-host="${esc(h.hostKey)}">
      <button type="button" class="mon-host-hit" data-mon="open-l2" data-host="${esc(h.hostKey)}" aria-label="查看 ${esc(h.name)} 实时指标"></button>
      <div class="mon-host-body">
        <div class="mon-r1">
          <span class="dot connected" aria-hidden="true"></span>
          <span class="mon-host-name" title="${esc(h.addr)}">${esc(h.name)}</span>
          ${h.isCurrent ? '<span class="mon-badge-cur">当前</span>' : ''}
          <span class="mon-host-lat ${latClass(ms)}" data-mon-slot="lat">${esc(fmtLat(ms))}</span>
          ${jumpTermButton(h)}
        </div>
        <div class="mon-wave-grid">
          ${miniWaveCard(h, 'cpu', 'CPU', `<span class="mon-mini-pct" data-mon-slot="val">${esc(cpuText)}</span>`, cpuText, now, eff)}
          ${miniWaveCard(h, 'mem', '内存', `<span class="mon-mini-pct" data-mon-slot="val">${esc(memText)}</span>`, memText, now, eff)}
        </div>
        ${miniWaveCard(h, 'net', '网络', netVal, { rx: rxText, tx: txText }, now, eff)}
        ${l1CardAxis(series, eff, now, rawEndTs)}
        <div class="mon-r4-disk">
          <div class="mon-r4-disk-top">
            <span class="mon-disk-pair">
              <span class="mon-mini-lbl">磁盘 /</span>
              <span data-mon-slot="disk-pct" class="mon-disk-pct ${diskCls}">${esc(fmtDrawerPct(m.diskPct))}</span>
            </span>
            ${hostRightMeta(h)}
          </div>
          <div class="mon-thin-track" aria-hidden="true"><div class="mon-thin-fill ${diskCls}" data-mon-slot="disk-fill" style="width:${diskPct == null ? 0 : diskPct}%"></div></div>
        </div>
      </div>
    </div>`;
}

function patchSvgEndPt(el, res) {
  if (!el) return;
  el.setAttribute('cx', res.lastPt ? res.lastPt.x.toFixed(2) : '-10');
  el.setAttribute('cy', res.lastPt ? res.lastPt.y.toFixed(2) : '-10');
  el.setAttribute('visibility', res.lastPt ? 'visible' : 'hidden');
}

function patchMiniWaveCard(miniEl, h, metricKey, eff, series, now, textOrNet) {
  if (!miniEl) return false;
  const isNet = metricKey === 'net';
  const W = isNet ? L1_NET_W : L1_CELL_W;
  const H = L1_H;
  const bucketMs = eff.tierSpec.bucketKey === 'raw3s' ? 0 : (eff.tierSpec.bucketMs || 0);
  const visMax = isNet ? visibleMaxOfSeries(series, ['rx', 'tx'], eff.windowStart, eff.windowEnd, { bucketMs }) : 100;
  const ceil = isNet ? calcNetCeiling(Number.isFinite(visMax) ? visMax : maxOfSeriesValues(series.rx, series.tx)) : 100;
  const primary = buildTimeAlignedSeries(h.hist, eff.baseSpec.key, isNet ? 'rx' : metricKey, W, H, L1_PAD_X, L1_PAD_Y, ceil, now, eff.viewWindow);
  const secondary = isNet ? buildTimeAlignedSeries(h.hist, eff.baseSpec.key, 'tx', W, H, L1_PAD_X, L1_PAD_Y, ceil, now, eff.viewWindow) : null;
  const chartId = `${h.hostKey}:${metricKey}`;
  registerL1HoverSnapshot(chartId, {
    hostKey: h.hostKey,
    metricKey,
    W,
    H,
    windowStart: eff.windowStart,
    windowMs: eff.windowMs,
    bucketMs: eff.tierSpec.bucketMs,
    liveText: textOrNet,
    pts: primary.pts.map((p) => ({ x: p.x, y: p.y, v: p.v, ts: p.ts })),
    txPts: secondary ? secondary.pts.map((p) => ({ x: p.x, y: p.y, v: p.v, ts: p.ts })) : null,
  });

  const syncHovering = miniEl.dataset?.syncHover === 'true';
  if (isNet) {
    const rxEl = miniEl.querySelector?.('[data-mon-slot="rx"]');
    const txEl = miniEl.querySelector?.('[data-mon-slot="tx"]');
    if (!rxEl || !txEl) return false;
    if (!syncHovering) {
      rxEl.textContent = textOrNet.rx;
      txEl.textContent = textOrNet.tx;
    }
  } else {
    const valEl = miniEl.querySelector?.('[data-mon-slot="val"]');
    if (!valEl) return false;
    if (!syncHovering) valEl.textContent = textOrNet;
  }
  const wrap = miniEl.querySelector?.('.mon-mini-chart-wrap');
  if (wrap?.dataset) wrap.dataset.hasData = String(primary.pts.length > 0);
  const railEl = miniEl.querySelector?.('[data-mon-slot="rail"]');
  if (railEl) {
    const nextRail = l1RailSvg(primary, W, H);
    if (railEl.innerHTML !== nextRail) railEl.innerHTML = nextRail;
  }
  const areaEl = miniEl.querySelector?.('[data-mon-slot="area"]');
  const lineEl = miniEl.querySelector?.('[data-mon-slot="line"]');
  if (!areaEl || !lineEl) return false;
  areaEl.setAttribute('d', primary.dArea);
  lineEl.setAttribute('d', primary.dLine);
  patchSvgEndPt(miniEl.querySelector?.('[data-mon-slot="end"]'), primary);
  if (secondary) {
    const txLine = miniEl.querySelector?.('[data-mon-slot="tx-line"]');
    if (txLine) txLine.setAttribute('d', secondary.dLine);
    patchSvgEndPt(miniEl.querySelector?.('[data-mon-slot="tx-end"]'), secondary);
  }
  return true;
}

/// 原地更新单张在线主机卡的实时数值与 SVG 曲线，保留已有 DOM 与正在进行的悬停状态（F-003）。
function patchOnlineCard(cardEl, h, eff, now) {
  if (!cardEl || typeof cardEl.querySelector !== 'function') return false;
  const m = h.metrics || {};
  const ms = m.latencyMs;
  const series = seriesForRange(h.hist, eff.tierSpec.key);
  const rawEndTs = latestRawSampleTs(h.hist);
  const lastVal = (key, fallback) => {
    const arr = Array.isArray(series[key]) ? series[key] : [];
    const v = arr.length ? arr[arr.length - 1] : null;
    return Number.isFinite(v) ? v : fallback;
  };
  const latEl = cardEl.querySelector('[data-mon-slot="lat"]');
  if (latEl) {
    latEl.textContent = fmtLat(ms);
    latEl.className = `mon-host-lat ${latClass(ms)}`;
  }
  const miniByChart = new Map();
  for (const el of cardEl.querySelectorAll?.('.mon-mini-card') || []) {
    if (el?.dataset?.l1Chart) miniByChart.set(el.dataset.l1Chart, el);
  }
  const cpuCard = miniByChart.get(`${h.hostKey}:cpu`);
  const memCard = miniByChart.get(`${h.hostKey}:mem`);
  const netCard = miniByChart.get(`${h.hostKey}:net`);
  if (!patchMiniWaveCard(cpuCard, h, 'cpu', eff, series, now, fmtDrawerPct(lastVal('cpu', m.cpuPct)))) return false;
  if (!patchMiniWaveCard(memCard, h, 'mem', eff, series, now, fmtDrawerPct(lastVal('mem', m.memPct)))) return false;
  if (!patchMiniWaveCard(netCard, h, 'net', eff, series, now, {
    rx: fmtBytes(lastVal('rx', m.rxBps)),
    tx: fmtBytes(lastVal('tx', m.txBps)),
  })) return false;

  const axis = l1CardAxisParts(series, eff, now, rawEndTs);
  const axisEl = cardEl.querySelector('.mon-card-axis');
  if (axisEl?.dataset) axisEl.dataset.stale = String(axis.stale);
  const axisStart = cardEl.querySelector('[data-mon-slot="axis-start"]');
  const axisEnd = cardEl.querySelector('[data-mon-slot="axis-end"]');
  if (axisStart) axisStart.textContent = axis.left;
  if (axisEnd) axisEnd.textContent = axis.right;

  const diskPct = m.diskPct == null ? null : Math.min(100, Math.max(0, m.diskPct));
  const diskCls = m.diskPct == null ? '' : m.diskPct >= 90 ? 'hot' : m.diskPct >= 70 ? 'warn' : '';
  const diskPctEl = cardEl.querySelector('[data-mon-slot="disk-pct"]');
  const diskFillEl = cardEl.querySelector('[data-mon-slot="disk-fill"]');
  if (diskPctEl) {
    diskPctEl.textContent = fmtDrawerPct(m.diskPct);
    diskPctEl.className = `mon-disk-pct ${diskCls}`;
  }
  if (diskFillEl) {
    diskFillEl.className = `mon-thin-fill ${diskCls}`;
    diskFillEl.style.width = `${diskPct == null ? 0 : diskPct}%`;
  }
  return true;
}

function tryPatchL1InPlace(grid, orderedNonManual, foldManual, now, eff) {
  if (typeof grid.querySelectorAll !== 'function') return false;
  const cardByHost = new Map();
  const currentOrder = [];
  // 只收集顶层非手动卡，排除折叠容器内的 .mon-manual-subgrid 子卡
  const manualSubgrid = grid.querySelector?.('.mon-manual-subgrid') || null;
  for (const el of grid.querySelectorAll('.mon-host-card[data-host]')) {
    if (manualSubgrid && typeof manualSubgrid.contains === 'function' && manualSubgrid.contains(el)) continue;
    if (el?.dataset?.kind === 'manual') continue;
    if (el?.dataset?.host) {
      cardByHost.set(el.dataset.host, el);
      currentOrder.push(el);
    }
  }
  if (!cardByHost.size || currentOrder.length !== orderedNonManual.length) return false;
  const orderedCards = [];
  for (const h of orderedNonManual) {
    const kind = hostKind(h);
    const cardEl = cardByHost.get(h.hostKey);
    if (!cardEl || cardEl.dataset?.kind !== kind) return false;
    if (kind === 'online') {
      if (!patchOnlineCard(cardEl, h, eff, now)) return false;
    } else if (kind === 'unsupported') {
      const latEl = cardEl.querySelector?.('.mon-host-lat');
      if (latEl) {
        const ms = h.metrics?.latencyMs;
        latEl.textContent = fmtLat(ms);
        latEl.className = `mon-host-lat ${latClass(ms)}`;
      }
    }
    orderedCards.push(cardEl);
  }
  // 排序（例如「异常优先」下 CPU 排名变动）改变时原地移动已有卡片 DOM 节点，绝不销毁重建。
  const orderChanged = orderedCards.some((el, idx) => currentOrder[idx] !== el);
  if (orderChanged && typeof grid.insertBefore === 'function') {
    const anchor = foldManual
      ? (grid.querySelector?.('.mon-manual-group') || null)
      : (grid.querySelector?.('.mon-host-card[data-kind="manual"]') || null);
    let cursor = anchor;
    for (let i = orderedCards.length - 1; i >= 0; i -= 1) {
      const el = orderedCards[i];
      if (el !== cursor && el.nextElementSibling !== cursor) {
        grid.insertBefore(el, cursor);
      }
      cursor = el;
    }
  }
  // 新快照已提交，沿用上次指针比例立即同步活动中的 L1 准星/圆点/浮层读数。
  refreshActiveL1Hover();
  return true;
}

/// 非支持 OS / 连接中:~68px 单行提示卡,不画空进度条与空走势线。
function renderCompactCard(h) {
  const connecting = h.status === 'connecting';
  const ms = h.metrics?.latencyMs;
  const statusText = connecting ? '连接中…' : esc(fmtLat(ms));
  return `
    <div class="mon-host-card" data-kind="${connecting ? 'connecting' : 'unsupported'}" data-current="${h.isCurrent}" data-host="${esc(h.hostKey)}">
      <button type="button" class="mon-host-hit" data-mon="open-l2" data-host="${esc(h.hostKey)}" aria-label="查看 ${esc(h.name)} 连接状态"></button>
      <div class="mon-host-body">
        <div class="mon-r1">
          <span class="dot ${connecting ? 'connecting' : 'connected'}" aria-hidden="true"></span>
          <span class="mon-host-name" title="${esc(h.addr)}">${esc(h.name)}</span>
          ${h.isCurrent ? '<span class="mon-badge-cur">当前</span>' : ''}
          <span class="mon-host-lat ${connecting ? '' : latClass(ms)}"${connecting ? ' style="color:var(--warn-text)"' : ''}>${statusText}</span>
          ${jumpTermButton(h)}
        </div>
        <div class="mon-unsup-line">
          <span class="mon-unsup-txt">${connecting ? '' : icon('info', { size: 12 })}<span>${connecting ? '正在建立 SSH 连接，握手完成后自动开始采样…' : '仅实时监测延迟 · 不支持系统采样'}</span></span>
          ${hostRightMeta(h)}
        </div>
      </div>
    </div>`;
}

/// 异常断开(!manualDisconnect)/ 手动断开:~80px,红底 + 单行原因 + 行内重连。
function renderBrokenCard(h, kind) {
  const manual = kind === 'manual';
  const summary = h.diagSummary || (manual ? '你已主动断开连接' : '连接已断开');
  return `
    <div class="mon-host-card" data-kind="${kind}" data-current="${h.isCurrent}" data-host="${esc(h.hostKey)}">
      <button type="button" class="mon-host-hit" data-mon="open-l2" data-host="${esc(h.hostKey)}" aria-label="查看 ${esc(h.name)} ${manual ? '连接状态' : '故障诊断'}"></button>
      <div class="mon-host-body">
        <div class="mon-r1">
          <span class="dot ${manual ? 'disconnected' : 'error'}" aria-hidden="true"></span>
          <span class="mon-host-name" title="${esc(h.addr)}">${esc(h.name)}</span>
          <span class="mon-badge-off${manual ? ' manual' : ''}">${manual ? '手动断开' : '已断开'}</span>
          <button type="button" class="mon-act-reconn" data-mon="reconnect" data-host="${esc(h.hostKey)}" title="立即重连 ${esc(h.name)}">${icon('rotate', { size: 11 })}<span>重连</span></button>
        </div>
        <div class="mon-err-line">
          <span class="mon-err-msg" title="${esc(summary)}">${esc(summary)}</span>
          <span class="mon-err-host">${h.sessionCount > 1 ? `${h.sessionCount} 会话` : esc(h.shortAddr)}</span>
        </div>
      </div>
    </div>`;
}

function renderHostCard(h, now, eff) {
  const kind = hostKind(h);
  if (kind === 'error' || kind === 'manual') return renderBrokenCard(h, kind);
  if (kind === 'online') return renderOnlineCard(h, now, eff);
  return renderCompactCard(h);
}

function monitorCounts(hosts) {
  return {
    online: hosts.filter((h) => h.status === 'connected'),
    errors: hosts.filter((h) => !isLiveHost(h) && !h.manualDisconnect),
    manual: hosts.filter((h) => !isLiveHost(h) && h.manualDisconnect),
    live: hosts.filter(isLiveHost),
  };
}

/// 「当前置顶」= 主终端所在主机排第一,其余支持采样的在前;
/// 「异常优先」= CPU 最高的排第一(最可能需要处理的那台先露面)。
/// 异常断开的主机在两种排序下都置顶(告警优先于偏好)。
function orderLiveHosts(live) {
  const score = (h) => (state.monitorSort === 'error-first'
    ? (h.metrics?.cpuPct == null ? -1 : h.metrics.cpuPct)
    : Number(h.isCurrent) * 1000 + Number(h.supported));
  return live.slice().sort((a, b) => score(b) - score(a));
}

function setSummary(hosts) {
  const el = $('#rp-mon-summary');
  if (!el) return;
  const { online, errors, manual } = monitorCounts(hosts);
  const parts = [`<span class="rp-mon-summary-ok">${online.length} 在线</span>`];
  if (errors.length) parts.push(`<span class="rp-mon-summary-err">· ${errors.length} 异常</span>`);
  if (manual.length) parts.push(`<span class="rp-mon-summary-manual">· ${manual.length} 断开</span>`);
  el.innerHTML = parts.join(' ');
}

function syncSortButtons() {
  let active = null;
  let group = null;
  for (const btn of [$('#rp-mon-sort-current'), $('#rp-mon-sort-error')]) {
    if (!btn) continue;
    const on = btn.dataset.monSort === state.monitorSort;
    btn.setAttribute('aria-pressed', String(on));
    if (on) active = btn;
    if (!group) group = btn.closest?.('.rp-mon-sort-group') || btn.parentElement || null;
  }
  if (group) syncSegmentedThumb(group, active);
}

function syncL1RangeThumb() {
  const group = $('#rp-mon-l1-range');
  if (!group || typeof group.querySelectorAll !== 'function') return;
  const range = currentMonitorRange();
  const btns = [...group.querySelectorAll('[data-mon-range]')];
  if (!btns.length) return;
  let active = null;
  for (const btn of btns) {
    const on = btn.dataset?.monRange === range;
    btn.setAttribute('aria-pressed', String(on));
    if (on) active = btn;
  }
  syncSegmentedThumb(group, active);
}

/// L1 范围条右侧说明:搜索框出现时(>=5 台)这行让位给搜索,不两行叠着挤。
function syncWindowMeta(hosts, eff) {
  const el = $('#rp-mon-l1-window-meta');
  if (!el) return;
  const text = formatAdaptiveWindowMeta(eff);
  if (el.dataset) el.dataset.baseMeta = text;
  if (el.dataset?.syncHover !== 'true') el.textContent = text;
  el.classList?.toggle('hidden', hosts.length >= 5);
}

function syncSearch(hosts) {
  const wrap = $('#rp-mon-search-wrap');
  const input = $('#rp-mon-search');
  const clear = $('#rp-mon-search-clear');
  const show = hosts.length >= 5;
  // 搜索框只在 >=5 台主机时可见;隐藏时必须清词,否则列表被不可见的过滤条件锁死
  if (!show && state.monitorQuery) {
    state.monitorQuery = '';
    if (input) input.value = '';
  }
  wrap?.classList?.toggle('hidden', !show);
  input?.classList?.toggle('hidden', !show);
  clear?.classList?.toggle('hidden', !show || !state.monitorQuery);
  if (input && input.value !== state.monitorQuery) input.value = state.monitorQuery;
}

const l1FoldCache = new WeakMap();

export function renderL1(hosts) {
  const now = Date.now();
  closeSwitcher();
  $('#rp-mon-l1')?.classList?.remove('hidden');
  $('#rp-mon-l2')?.classList?.add('hidden');
  setSummary(hosts);
  syncSortButtons();
  syncSearch(hosts);

  const grid = $('#rp-mon-grid');
  if (!grid) return;
  const { online, errors, manual, live } = monitorCounts(hosts);
  const l1RangeGroup = $('#rp-mon-l1-range');
  syncRangeButtons(l1RangeGroup ? { skipGroup: l1RangeGroup } : undefined);
  syncL1RangeThumb();
  bindL1WaveHover();
  const q = String(state.monitorQuery || '').trim().toLowerCase();
  const match = (h) => !q || `${h.name} ${h.addr}`.toLowerCase().includes(q);
  const orderedNonManual = [...errors, ...orderLiveHosts(live)].filter(match);
  const manualHosts = manual.filter(match);
  // P1 #2: 共享网格时间窗与升档桶仅由「当前过滤后实际渲染波形的在线主机」决定，
  // 绝不让被搜索词隐藏的老主机把可见冷启动主机钉死在长粗窗口上。
  const visibleChartHosts = orderedNonManual.filter((h) => hostKind(h) === 'online');
  const eff = resolveAdaptiveWindow(visibleChartHosts, currentMonitorRange(), now);
  syncWindowMeta(live, eff);
  // 主动断开的主机不该把总览挤满:有在线主机且 >=2 台时折进底部一行
  const foldManual = !q && online.length > 0 && manualHosts.length >= 2;
  const expanded = !!state.monitorManualExpanded;
  // 非手动主机集合签名与顺序解耦：「异常优先」下 CPU 排名变化时走原地重排而非整表重建。
  const nonManualSetSig = `${currentMonitorRange()}|${q}|${orderedNonManual
    .map((h) => `${h.hostKey}:${hostKind(h)}:${h.isCurrent}:${h.sessionCount}:${h.name}:${h.diagSummary || ''}`)
    .sort()
    .join(',')}`;
  const manualSig = manualHosts.map((h) => `${h.hostKey}:${h.status}:${h.diagSummary || ''}`).join(',');

  // 1) 集合与卡片形态未变（含仅排名顺序变化与实时指标/波形推进）：原地 patch + 按需移动节点 + 同步活动浮层。
  const prev = l1FoldCache.get(grid);
  if (prev && prev.foldManual === foldManual && prev.expanded === expanded
    && prev.nonManualSetSig === nonManualSetSig && prev.manualSig === manualSig
    && (orderedNonManual.length > 0 || manualHosts.length > 0)
    && tryPatchL1InPlace(grid, orderedNonManual, foldManual, now, eff)) {
    return;
  }

  // 2) 仅切换手动断开折展态时原地 setFoldOpen,保留其余卡片并播放折展动画
  if (foldManual && prev && prev.foldManual && prev.expanded !== expanded
    && prev.nonManualSetSig === nonManualSetSig && prev.manualSig === manualSig) {
    const group = grid.querySelector?.('.mon-manual-group');
    const fold = group?.querySelector?.('.mon-manual-fold');
    const toggle = group?.querySelector?.('.mon-manual-toggle');
    const subgrid = fold?.querySelector?.('.mon-manual-subgrid');
    if (group?.dataset?.manualGroup === '1' && fold && toggle && subgrid) {
      if (expanded) {
        subgrid.innerHTML = manualHosts.map((h) => renderHostCard(h, now, eff)).join('');
      }
      toggle.setAttribute('aria-expanded', String(expanded));
      setFoldOpen(fold, expanded);
      prev.expanded = expanded;
      return;
    }
  }

  // 卡片重绘会换掉所有悬停节点:快照跟着重建,旧的 chartId 快照不能留
  clearL1HoverState();
  const cards = orderedNonManual.map((h) => renderHostCard(h, now, eff));
  if (foldManual) {
    cards.push(`
      <div class="mon-manual-group" data-manual-group="1">
        <button type="button" class="mon-manual-toggle" data-mon="toggle-manual" aria-expanded="${expanded}">
          <span class="mon-manual-toggle-left"><span class="dot idle" aria-hidden="true"></span><span>已手动断开 (${manualHosts.length})</span></span>
          <span class="chev">${icon('chevronDown', { size: 13 })}</span>
        </button>
        <div class="mon-manual-fold nb-fold" data-open="${expanded}"${expanded ? '' : ' hidden inert'}>
          <div class="nb-fold-inner">
            <div class="mon-manual-subgrid">${expanded ? manualHosts.map((h) => renderHostCard(h, now, eff)).join('') : ''}</div>
          </div>
        </div>
      </div>`);
  } else {
    cards.push(...manualHosts.map((h) => renderHostCard(h, now, eff)));
  }

  if (!cards.length) {
    l1FoldCache.delete(grid);
    grid.innerHTML = `<div class="rp-mon-empty">
      <div class="rp-mon-empty-title">没有匹配的主机</div>
      <div class="rp-mon-empty-desc">清空搜索关键词可查看全部 ${hosts.length} 台主机。</div>
    </div>`;
    return;
  }
  l1FoldCache.set(grid, { foldManual, expanded, nonManualSetSig, manualSig });
  grid.innerHTML = cards.join('');
}
