// L1 多机总览:迷你波形卡与主机卡 HTML 构造、筛选/排序/汇总同步与总览装配。
import { $, state } from '../core.js';
import { setFoldOpen, syncSegmentedThumb } from '../core/motion.js';
import { escapeHtml as esc } from '../../shared/host-util.js';
import { icon } from '../../shared/icons.js';
import { fmtBytes, fmtDrawerPct, fmtLat, fmtSpanShort, fmtTimeHM, latClass, maxOfSeriesValues } from './format.js';
import { currentMonitorRange, isLiveHost, monitorRangeSpec, seriesForRange, windowMetaText } from './store.js';
import { L1_CELL_W, L1_H, L1_NET_W, L1_PAD_X, L1_PAD_Y, bindL1WaveHover, buildTimeAlignedSeries, calcNetCeiling, clearL1HoverState, registerL1HoverSnapshot } from './charts.js';
import { closeSwitcher, syncRangeButtons } from './l2.js';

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
function miniWaveCard(h, metricKey, labelText, valHtml) {
  const spec = monitorRangeSpec(currentMonitorRange());
  const isNet = metricKey === 'net';
  const W = isNet ? L1_NET_W : L1_CELL_W;
  const H = L1_H;
  const series = seriesForRange(h.hist, spec.key);
  const now = Date.now();
  let ceil = 100;
  if (isNet) {
    ceil = calcNetCeiling(maxOfSeriesValues(series.rx, series.tx));
  }
  const primary = buildTimeAlignedSeries(h.hist, spec.key, isNet ? 'rx' : metricKey, W, H, L1_PAD_X, L1_PAD_Y, ceil, now);
  const secondary = isNet ? buildTimeAlignedSeries(h.hist, spec.key, 'tx', W, H, L1_PAD_X, L1_PAD_Y, ceil, now) : null;
  const hasData = primary.pts.length > 0;
  const chartId = `${h.hostKey}:${metricKey}`;
  registerL1HoverSnapshot(chartId, {
    metricKey, W, H,
    pts: primary.pts.map((p) => ({ x: p.x, y: p.y, v: p.v, ts: p.ts })),
    txPts: secondary ? secondary.pts.map((p) => ({ x: p.x, y: p.y, v: p.v, ts: p.ts })) : null,
  });

  const cls = isNet ? 'is-rx' : metricKey === 'mem' ? 'is-mem' : 'is-cpu';
  const gradColor = isNet ? 'var(--net-rx-color)' : metricKey === 'mem' ? 'var(--mem-color)' : 'var(--accent)';
  const gradId = l1GradId(chartId);
  const endPt = (res, r, extraCls) => `<circle class="mon-mini-pt ${extraCls}" cx="${res.lastPt ? res.lastPt.x.toFixed(2) : '-10'}" cy="${res.lastPt ? res.lastPt.y.toFixed(2) : '-10'}" r="${r}" visibility="${res.lastPt ? 'visible' : 'hidden'}" />`;

  return `
    <div class="mon-mini-card${isNet ? ' is-net' : ''}" data-l1-chart="${esc(chartId)}" data-mon="open-l2" data-host="${esc(h.hostKey)}">
      <div class="mon-mini-head">
        <span class="mon-mini-lbl">${labelText}</span>
        ${valHtml}
      </div>
      <div class="mon-mini-chart-wrap" data-chart-id="${esc(chartId)}" data-has-data="${hasData}" data-hover="false">
        <svg class="mon-mini-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">
          <defs>
            <linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="${gradColor}" stop-opacity="0.28" />
              <stop offset="100%" stop-color="${gradColor}" stop-opacity="0.02" />
            </linearGradient>
          </defs>
          ${l1RailSvg(primary, W, H)}
          <path fill="url(#${gradId})" d="${primary.dArea}" />
          <path class="mon-mini-line ${cls}" d="${primary.dLine}" />
          ${endPt(primary, 2, cls)}
          ${secondary ? `<path class="mon-mini-line is-tx" d="${secondary.dLine}" />${endPt(secondary, 1.8, 'is-tx')}` : ''}
        </svg>
        <div class="mon-mini-crosshair" aria-hidden="true"></div>
        <span class="mon-mini-hdot ${cls}" data-role="hdot-main" data-visible="false" aria-hidden="true"></span>
        ${secondary ? '<span class="mon-mini-hdot is-tx" data-role="hdot-tx" data-visible="false" aria-hidden="true"></span>' : ''}
        <div class="mon-mini-tt" aria-hidden="true"></div>
      </div>
    </div>`;
}

/// L1 卡脚共用时间轴:无点 → 等待采样… + 采样说明;稀疏 → 左「已采 X · HH:mm」。
function l1CardAxis(series, spec, nowTs) {
  // 与 buildTimeAlignedSeries 同口径:只认窗口内 [now - windowMs, now] 的采样时刻。
  // 环形桶容量可能按桶宽把更早的旧点也留着,不过滤会让轴标的起/终与曲线脱节。
  const windowStart = nowTs - spec.windowMs;
  const ts = Array.isArray(series.ts) ? series.ts : [];
  let startTs = null;
  let endTs = null;
  for (let i = 0; i < ts.length; i++) {
    const t = ts[i];
    if (!Number.isFinite(t) || t < windowStart) continue;
    if (startTs == null) startTs = t;
    endTs = t;
  }
  if (startTs == null) {
    return `<div class="mon-card-axis"><span class="mon-card-axis-start">等待采样…</span><span class="mon-card-axis-end">${spec.grainLabel}</span></div>`;
  }
  const spanMs = nowTs - startTs;
  const sparse = spanMs < spec.windowMs * 0.9;
  const left = sparse ? `已采 ${fmtSpanShort(spanMs)} · ${fmtTimeHM(startTs)}` : fmtTimeHM(startTs);
  return `<div class="mon-card-axis"><span class="mon-card-axis-start">${left}</span><span class="mon-card-axis-end">${fmtTimeHM(endTs)}</span></div>`;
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

function renderOnlineCard(h) {
  const m = h.metrics || {};
  const ms = m.latencyMs;
  const spec = monitorRangeSpec(currentMonitorRange());
  const series = seriesForRange(h.hist, spec.key);
  // 当前值取「当前范围那一层」的末位:12h/1d 档就是该档最新桶的值,与曲线末点
  // 严格对齐(卡上数字和波形末端必须是同一帧);该层还没写入时退回实时采样。
  const lastVal = (key, fallback) => {
    const arr = Array.isArray(series[key]) ? series[key] : [];
    const v = arr.length ? arr[arr.length - 1] : null;
    return Number.isFinite(v) ? v : fallback;
  };
  const cpuPct = lastVal('cpu', m.cpuPct);
  const memPctVal = lastVal('mem', m.memPct);
  const diskPct = m.diskPct == null ? null : Math.min(100, Math.max(0, m.diskPct));
  const diskCls = m.diskPct == null ? '' : m.diskPct >= 90 ? 'hot' : m.diskPct >= 70 ? 'warn' : '';
  const netVal = `<span class="mon-mini-net"><span class="mon-rx">↓</span>${esc(fmtBytes(lastVal('rx', m.rxBps)))}<span class="mon-tx">↑</span>${esc(fmtBytes(lastVal('tx', m.txBps)))}</span>`;
  return `
    <div class="mon-host-card" data-kind="online" data-current="${h.isCurrent}" data-host="${esc(h.hostKey)}">
      <button type="button" class="mon-host-hit" data-mon="open-l2" data-host="${esc(h.hostKey)}" aria-label="查看 ${esc(h.name)} 实时指标"></button>
      <div class="mon-host-body">
        <div class="mon-r1">
          <span class="dot connected" aria-hidden="true"></span>
          <span class="mon-host-name" title="${esc(h.addr)}">${esc(h.name)}</span>
          ${h.isCurrent ? '<span class="mon-badge-cur">当前</span>' : ''}
          <span class="mon-host-lat ${latClass(ms)}">${esc(fmtLat(ms))}</span>
          ${jumpTermButton(h)}
        </div>
        <div class="mon-wave-grid">
          ${miniWaveCard(h, 'cpu', 'CPU', `<span class="mon-mini-pct">${esc(fmtDrawerPct(cpuPct))}</span>`)}
          ${miniWaveCard(h, 'mem', '内存', `<span class="mon-mini-pct">${esc(fmtDrawerPct(memPctVal))}</span>`)}
        </div>
        ${miniWaveCard(h, 'net', '网络', netVal)}
        ${l1CardAxis(series, spec, Date.now())}
        <div class="mon-r4-disk">
          <div class="mon-r4-disk-top">
            <span class="mon-disk-pair">
              <span class="mon-mini-lbl">磁盘 /</span>
              <span class="mon-disk-pct ${diskCls}">${esc(fmtDrawerPct(m.diskPct))}</span>
            </span>
            ${hostRightMeta(h)}
          </div>
          <div class="mon-thin-track" aria-hidden="true"><div class="mon-thin-fill ${diskCls}" style="width:${diskPct == null ? 0 : diskPct}%"></div></div>
        </div>
      </div>
    </div>`;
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

function renderHostCard(h) {
  const kind = hostKind(h);
  if (kind === 'error' || kind === 'manual') return renderBrokenCard(h, kind);
  if (kind === 'online') return renderOnlineCard(h);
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
function syncWindowMeta(hosts) {
  const el = $('#rp-mon-l1-window-meta');
  if (!el) return;
  const spec = monitorRangeSpec(currentMonitorRange());
  el.textContent = windowMetaText(hosts, spec, Date.now());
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
  syncWindowMeta(live);
  bindL1WaveHover();
  const q = String(state.monitorQuery || '').trim().toLowerCase();
  const match = (h) => !q || `${h.name} ${h.addr}`.toLowerCase().includes(q);
  const orderedNonManual = [...errors, ...orderLiveHosts(live)].filter(match);
  const manualHosts = manual.filter(match);
  // 主动断开的主机不该把总览挤满:有在线主机且 >=2 台时折进底部一行
  const foldManual = !q && online.length > 0 && manualHosts.length >= 2;
  const expanded = !!state.monitorManualExpanded;
  const nonManualSig = `${currentMonitorRange()}|${state.monitorSort}|${q}|${orderedNonManual.map((h) => `${h.hostKey}:${h.status}:${h.isCurrent}:${h.sessionCount}`).join(',')}`;
  const manualSig = manualHosts.map((h) => `${h.hostKey}:${h.status}:${h.diagSummary || ''}`).join(',');

  // 仅切换手动断开折展态时原地 setFoldOpen,保留其余卡片并播放折展动画
  const prev = l1FoldCache.get(grid);
  if (foldManual && prev && prev.foldManual && prev.expanded !== expanded
    && prev.nonManualSig === nonManualSig && prev.manualSig === manualSig) {
    const group = grid.querySelector?.('.mon-manual-group');
    const fold = group?.querySelector?.('.mon-manual-fold');
    const toggle = group?.querySelector?.('.mon-manual-toggle');
    const subgrid = fold?.querySelector?.('.mon-manual-subgrid');
    if (group?.dataset?.manualGroup === '1' && fold && toggle && subgrid) {
      if (expanded) {
        subgrid.innerHTML = manualHosts.map(renderHostCard).join('');
      }
      toggle.setAttribute('aria-expanded', String(expanded));
      setFoldOpen(fold, expanded);
      prev.expanded = expanded;
      return;
    }
  }

  // 卡片重绘会换掉所有悬停节点:快照跟着重建,旧的 chartId 快照不能留
  clearL1HoverState();
  const cards = orderedNonManual.map(renderHostCard);
  if (foldManual) {
    cards.push(`
      <div class="mon-manual-group" data-manual-group="1">
        <button type="button" class="mon-manual-toggle" data-mon="toggle-manual" aria-expanded="${expanded}">
          <span class="mon-manual-toggle-left"><span class="dot idle" aria-hidden="true"></span><span>已手动断开 (${manualHosts.length})</span></span>
          <span class="chev">${icon('chevronDown', { size: 13 })}</span>
        </button>
        <div class="mon-manual-fold nb-fold" data-open="${expanded}"${expanded ? '' : ' hidden inert'}>
          <div class="nb-fold-inner">
            <div class="mon-manual-subgrid">${expanded ? manualHosts.map(renderHostCard).join('') : ''}</div>
          </div>
        </div>
      </div>`);
  } else {
    cards.push(...manualHosts.map(renderHostCard));
  }

  if (!cards.length) {
    l1FoldCache.delete(grid);
    grid.innerHTML = `<div class="rp-mon-empty">
      <div class="rp-mon-empty-title">没有匹配的主机</div>
      <div class="rp-mon-empty-desc">清空搜索关键词可查看全部 ${hosts.length} 台主机。</div>
    </div>`;
    return;
  }
  l1FoldCache.set(grid, { foldManual, expanded, nonManualSig, manualSig });
  grid.innerHTML = cards.join('');
}
