// 监控抽屉总路由与底栏遥测:renderMonitorDrawer(隐藏态早退 + #rp-mon-dot 轻量同步 +
// 悬停清场 + 后端分级调频焦点同步)、空态/顶栏红点/视图路由、L1-L2 交互与 renderMonitorBar。
import { $, api, state } from '../core.js';
import { fmtBytes, fmtDiskPair, fmtLat, fmtMemPair, fmtPct, spark } from './format.js';
import { MONITOR_RANGES, aggregateMonitoredHosts, isLiveHost, monitorDotHosts, recordSessionMetrics } from './store.js';
import { clearChartHover, clearL2Zoom, clearMonitorHover, hasActiveMonitorHover } from './charts.js';
import { renderL1 } from './cards.js';
import { closeSwitcher, renderL2, bindMonitorRedraw } from './l2.js';
import { bindDiskPieApi, resetDiskPieView, syncDiskPieForHost } from './disk-pie.js';
import { bindPortsApi, setPortsProtoFilter, setPortsQuery, stopPortsPolling, syncPortsForHost, togglePortsCollapsed } from './ports.js';

// 快切菜单开合要整屏重绘抽屉(l2 单向依赖抽屉会造成环 -> 初始化注入重绘回调)。
bindMonitorRedraw(renderMonitorDrawer);
bindDiskPieApi(api);
bindPortsApi(api);

const RING_CIRC = 47.12; // 2 * Math.PI * 7.5
// 非零占比的最小可见弧(%):3% 的真实弧长在 15px 环上不到 1.5px,读起来像噪点而不是仪表。
// 只影响绘制,数值文字仍是真实值;颜色阈值也按真实值判断。
const RING_MIN_PCT = 12;

function setRing(id, pct) {
  const ring = $(id);
  if (!ring) return;
  const fg = ring.querySelector?.('.mon-ring-fg');
  if (pct == null) {
    if (fg) fg.style.strokeDashoffset = String(RING_CIRC);
    ring.classList?.remove('ring-warn', 'ring-danger');
    return;
  }
  const clamped = Math.min(100, Math.max(0, pct));
  const drawn = clamped > 0 ? Math.max(clamped, RING_MIN_PCT) : 0;
  if (fg) fg.style.strokeDashoffset = (RING_CIRC * (1 - drawn / 100)).toFixed(2);
  ring.classList?.toggle('ring-warn', clamped >= 70 && clamped < 85);
  ring.classList?.toggle('ring-danger', clamped >= 85);
}

export function setMonitorRange(range) {
  if (!MONITOR_RANGES[range]) return;
  const hadZoom = clearL2Zoom();
  if (state.monitorRange === range && !hadZoom) return;
  state.monitorRange = range;
  renderMonitorDrawer();
}

export function resetMonitorZoom() {
  if (!clearL2Zoom()) return;
  renderMonitorDrawer();
}

/// 刷新右侧「监控」抽屉(E3):按聚合主机数自适应路由。
/// 0 台 → 空态;1 台 → 直落 L2(无返回栏);>=2 台 → 默认 L1,用户点卡后 L2。
/// 面板收起或停在 AI 页签时开头直接返回,不重建 DOM/SVG —— 底栏遥测条
/// 仍由 renderMonitorBar 实时更新;切回监控页签时 right-panel.js 的 onShown
/// 会立即调用本函数补一次完整刷新。
/// 所有 DOM 访问均空值安全,兼容单元测试的轻量 DOM mock。
function monitorDrawerVisible() {
  const panel = $('#ai-panel');
  if (!panel) return false;
  if (panel.classList?.contains('hidden')) return false;
  return panel.dataset?.tab === 'monitor';
}

let ackedFocusKey = '';
let inFlightFocusKey = '';
let pendingFocusPayload = null;
let focusRetryTimer = 0;
let focusRetryAttempts = 0;
let focusTargetKey = '';
const FOCUS_RETRY_DELAYS_MS = [500, 1000, 2000, 4000];

function clearFocusRetryTimer() {
  if (!focusRetryTimer) return;
  if (typeof clearTimeout === 'function') clearTimeout(focusRetryTimer);
  focusRetryTimer = 0;
}

function scheduleFocusRetry(targetKey = '') {
  if (focusRetryTimer || typeof setTimeout !== 'function') return;
  if (targetKey) focusTargetKey = targetKey;
  const idx = Math.min(focusRetryAttempts, FOCUS_RETRY_DELAYS_MS.length - 1);
  const delay = FOCUS_RETRY_DELAYS_MS[idx];
  focusRetryAttempts += 1;
  // 有界退避至 4s 后持续以 4s 节拍低频重试直至后端确认一致，IPC 长时间中断后恢复仍自动收敛。
  focusRetryTimer = setTimeout(() => {
    focusRetryTimer = 0;
    const activeSessionId = state.activeId || null;
    const drawerOpen = monitorDrawerVisible();
    const key = `${activeSessionId || ''}|${drawerOpen ? '1' : '0'}`;
    if (key === ackedFocusKey || key === inFlightFocusKey) return;
    if (inFlightFocusKey) {
      pendingFocusPayload = { key, activeSessionId, drawerOpen };
      return;
    }
    dispatchMonitorFocus({ key, activeSessionId, drawerOpen });
  }, delay);
  focusRetryTimer?.unref?.();
}

function dispatchMonitorFocus(payload) {
  clearFocusRetryTimer();
  focusTargetKey = payload.key;
  // 一旦向后端发出新的焦点状态，在收到明确确认前后端真实状态未知，
  // 必须先失效旧 ackedFocusKey，防止「打开请求后端已生效但响应失败 → 随后关闭命中旧关闭去重键」。
  if (ackedFocusKey !== payload.key) ackedFocusKey = '';
  inFlightFocusKey = payload.key;
  let res;
  try {
    res = api('ssh:monitorFocus', {
      activeSessionId: payload.activeSessionId,
      drawerOpen: payload.drawerOpen,
    });
  } catch {
    inFlightFocusKey = '';
    scheduleFocusRetry(payload.key);
    return;
  }
  if (res && typeof res.then === 'function') {
    let failed = false;
    res.then(
      () => {
        ackedFocusKey = payload.key;
        focusRetryAttempts = 0;
        focusTargetKey = '';
      },
      () => {
        failed = true;
      },
    ).finally(() => {
      inFlightFocusKey = '';
      const next = pendingFocusPayload;
      pendingFocusPayload = null;
      if (next && next.key !== ackedFocusKey) {
        if (next.key !== payload.key) focusRetryAttempts = 0;
        dispatchMonitorFocus(next);
      } else if (failed) {
        // 抽屉关闭/切走等终态 IPC 偶发失败时自动退避重试，避免后端长期停在旧打开态（F-002）。
        scheduleFocusRetry(payload.key);
      }
    });
  } else {
    ackedFocusKey = payload.key;
    focusRetryAttempts = 0;
    focusTargetKey = '';
    inFlightFocusKey = '';
  }
}

/// 将当前活动会话 ID 与监控抽屉显隐状态同步到 Rust 后端，驱动后台会话降频探活（F-002）。
/// 仅在后端确认成功后才写入去重键；请求失败自动退避重试，在途期间状态变化合并补发最终态。
/// 同一目标状态已在退避重试中时（不论来自底栏遥测还是 120ms 抽屉重绘）绝不打断计时器或归零退避档位；
/// 仅当目标状态真正切换时立即取消旧重试并下发新态。
export function syncBackendMonitorFocus(visible = monitorDrawerVisible()) {
  if (typeof api !== 'function') return;
  const activeSessionId = state.activeId || null;
  const drawerOpen = !!visible;
  const key = `${activeSessionId || ''}|${drawerOpen ? '1' : '0'}`;
  if (key === inFlightFocusKey) {
    pendingFocusPayload = null;
    clearFocusRetryTimer();
    return;
  }
  if (!inFlightFocusKey && key === ackedFocusKey) {
    clearFocusRetryTimer();
    focusRetryAttempts = 0;
    focusTargetKey = '';
    return;
  }
  if (focusRetryTimer && key === focusTargetKey) {
    return;
  }
  if (key !== focusTargetKey) {
    focusRetryAttempts = 0;
  }
  clearFocusRetryTimer();
  const payload = { key, activeSessionId, drawerOpen };
  if (inFlightFocusKey) {
    pendingFocusPayload = payload;
    return;
  }
  dispatchMonitorFocus(payload);
}

export function renderMonitorDrawer() {
  const visible = monitorDrawerVisible();
  syncBackendMonitorFocus(visible);
  if (!visible) {
    // 顶栏全局告警红点在抽屉收起 / 停在 AI 页签时仍可见:用轻量会话状态同步,
    // 不重建 #rp-monitor 的任何 DOM/SVG。
    renderMonitorDot(monitorDotHosts());
    stopPortsPolling();
    resetDiskPieView();
    // 隐藏态期间没有 pointerleave:残留或挂起的悬停态必须就地清场,
    // 否则切回监控页签时旧准星/浮层会复活;常态无悬停时零 DOM 写入。
    if (hasActiveMonitorHover()) clearMonitorHover();
    return;
  }
  const page = $('#rp-monitor');
  if (!page) return;
  const hosts = aggregateMonitoredHosts();
  renderMonitorDot(hosts);
  const view = resolveMonitorView(hosts);
  // 离开 L2(空态 / 回到 L1 总览)时折线图不再可见:悬停浮层、缩放窗口与端口轮询一起清掉,
  // 否则下次进 L2 会带着上一次的 clientX 重新吸附。
  if (view.mode === 'empty') { clearL2Zoom(); clearChartHover(); stopPortsPolling(); resetDiskPieView(); renderMonitorEmpty(); return; }
  if (view.mode === 'l1') { clearL2Zoom(); clearChartHover(); stopPortsPolling(); resetDiskPieView(); renderL1(hosts); return; }
  renderL2(hosts, view.host);
}

export function renderMonitorEmpty() {
  closeSwitcher();
  $('#rp-mon-l1')?.classList?.add('hidden');
  $('#rp-mon-l2')?.classList?.remove('hidden');
  $('#rp-mon-l2-bar')?.classList?.add('hidden');
  // 范围条也跟着收:空态没有主机可切范围,留着就是一行死控件。
  $('#rp-mon-l2-range-bar')?.classList?.add('hidden');
  $('#rp-mon-hero')?.classList?.add('hidden');
  $('#rp-diag-card')?.classList?.add('hidden');
  $('#rp-mon-unsupported')?.classList?.add('hidden');
  $('#rp-mon-cards')?.classList?.add('hidden');
  $('#rp-mon-ports-card')?.classList?.add('hidden');
  $('#rp-mon-empty')?.classList?.remove('hidden');
  const dot = $('#rp-mon-status-dot');
  if (dot) dot.className = 'dot idle';
  const hostEl = $('#rp-mon-host');
  if (hostEl) hostEl.textContent = '尚未建立连接';
  const pill = $('#rp-mon-state-pill');
  if (pill) { pill.textContent = '未连接'; pill.dataset.state = 'idle'; }
  $('#rp-mon-hero-cur')?.classList?.add('hidden');
  $('#rp-mon-hero-sess')?.classList?.add('hidden');
  const title = $('#rp-mon-empty-title');
  const desc = $('#rp-mon-empty-desc');
  if (title) title.textContent = '暂无实时监控数据';
  if (desc) desc.textContent = '从左侧主机列表连接任意 SSH 会话后，将自动展示 CPU、内存、磁盘、网络趋势与连接诊断。';
}

/// 页签红点与右轨角标是「全局告警」:任意主机非手动断开都在这里亮红,不只是当前看的这台。
export function renderMonitorDot(hosts) {
  const dots = [$('#rp-mon-dot'), $('#rail-mon-dot')].filter(Boolean);
  if (!dots.length) return;
  if (!hosts.length) {
    for (const dot of dots) {
      dot.classList.add('hidden');
      dot.dataset.state = 'idle';
    }
    return;
  }
  let nextState = 'disconnected';
  if (hosts.some((h) => !isLiveHost(h) && !h.manualDisconnect)) nextState = 'disconnected';
  else if (hosts.some((h) => h.status === 'connected')) nextState = 'connected';
  else nextState = hosts.some((h) => h.status === 'connecting') ? 'connecting' : 'disconnected';
  for (const dot of dots) {
    dot.classList.remove('hidden');
    dot.dataset.state = nextState;
  }
}

export function resolveMonitorView(hosts) {
  if (!hosts.length) return { mode: 'empty' };
  // 只有 1 台主机时没有"总览"可看:直落 L2,并隐藏返回栏(见 renderL2)
  if (hosts.length === 1) {
    state.monitorView = 'auto';
    state.monitorHostKey = hosts[0].hostKey;
    return { mode: 'l2', host: hosts[0] };
  }
  if (state.monitorView !== 'l2') return { mode: 'l1' };
  const host = hosts.find((h) => h.hostKey === state.monitorHostKey)
    || hosts.find((h) => h.isCurrent)
    || hosts[0];
  state.monitorHostKey = host.hostKey;
  return { mode: 'l2', host };
}

/* ---------------- 监控面板交互(L1 卡片 / L2 顶栏) ---------------- */

/// 点 L1 卡片:只把监控焦点移到该主机的 L2,主终端不动。
export function openMonitorHost(hostKey) {
  if (!hostKey) return;
  if (state.monitorHostKey !== hostKey) clearL2Zoom();
  state.monitorHostKey = hostKey;
  state.monitorView = 'l2';
  closeSwitcher();
  renderMonitorDrawer();
}

/// 返回 L1 多机总览。
export function openMonitorOverview() {
  clearL2Zoom();
  state.monitorView = 'l1';
  closeSwitcher();
  renderMonitorDrawer();
}

export function setMonitorSort(mode) {
  if (mode !== 'current-first' && mode !== 'error-first') return;
  state.monitorSort = mode;
  renderMonitorDrawer();
}

export function setMonitorQuery(query) {
  state.monitorQuery = String(query ?? '');
  renderMonitorDrawer();
}

export function toggleMonitorManualGroup() {
  state.monitorManualExpanded = !state.monitorManualExpanded;
  renderMonitorDrawer();
}

export function refreshMonitorDiskUsage() {
  const host = currentMonitorHost();
  if (host) syncDiskPieForHost(host, { force: true });
}

export function refreshMonitorPorts() {
  const host = currentMonitorHost();
  if (host) syncPortsForHost(host, { force: true });
}

export function toggleMonitorPorts() { togglePortsCollapsed(); }
export function setMonitorPortsProto(proto) { setPortsProtoFilter(proto); }
export function setMonitorPortsQuery(query) { setPortsQuery(query); }

/// 某台主机用哪个会话执行「切到终端 / 重连 / AI 诊断」:代表会话优先,
/// 已连接的那条优先(representative 已经是这个语义)。hostKey 省略时取
/// 当前监控焦点,焦点失效则退回当前活动主机。
export function sessionIdForHost(hostKey) {
  const key = hostKey || state.monitorHostKey;
  const hosts = aggregateMonitoredHosts();
  const host = hosts.find((h) => h.hostKey === key)
    || hosts.find((h) => h.isCurrent)
    || hosts[0];
  return host ? host.primarySession.sessionId : null;
}

/// L2 当前查看的主机(供 entry.js 的重连/诊断按目标会话执行)。
export function currentMonitorHost() {
  const hosts = aggregateMonitoredHosts();
  return hosts.find((h) => h.hostKey === state.monitorHostKey) || hosts.find((h) => h.isCurrent) || hosts[0] || null;
}

export function renderMonitorBar({ deferDrawer = false } = {}) {
  // 抽屉隐藏态收到后端 ssh:metrics 时顺带核对焦点是否失步：
  // 同一目标状态已在退避重试时不打断计时器也不重置退避档位；已一致时 O(1) 字符串比较零 IPC。
  if (deferDrawer) syncBackendMonitorFocus();
  const bar = $('#monitor-bar');
  // 监控固定显示在状态栏,不再有开关(旧 #btn-monitor 已移除)。
  // 无活动会话时隐藏:此时状态栏显示"就绪 — 尚未建立连接",监控块没有意义。
  const active = state.activeId ? state.sessions.get(state.activeId) : null;
  // 未连接时同样隐藏:指标来自 SSH 会话,断开后 entry.js 已删掉 metrics,
  // 这一整块只剩一排"–",却仍占几百像素,把断开原因和重连提示挤成省略号。
  // 断开态状态栏最该说清"为什么断、怎么连回来",这几个空仪表没有任何信息。
  if (!active || active.status !== 'connected') {
    bar.classList.add('hidden');
    if (!deferDrawer) renderMonitorDrawer();
    return;
  }
  bar.classList.remove('hidden');
  const m = state.metrics.get(state.activeId);
  const set = (id, txt) => { $(id).textContent = txt; };
  // 数值槽是定长的,超大主机(如 100TB 盘)的详情可能被裁掉;裁切时把完整值放进
  // title,悬停仍可读到精确数字 —— 定长换来的稳定不该以丢信息为代价。
  const setV = (id, txt) => { const el = $(id); el.textContent = txt; el.title = txt; };
  // 延迟按阈值着色(<75ms 绿 / <200ms 琥珀 / 更高红):这是单次往返的
  // 真实 RTT,同城直连在绿档、跨省多半琥珀、跨国专线进红档 —— 阈值按
  // 用户敲一个键到看到回显的感知划档,不用读数字也能判断链路质量。
  const setLat = (ms) => {
    const el = $('#mon-lat');
    el.textContent = fmtLat(ms);
    el.title = ms == null ? '' : `连接延迟(单次往返):${fmtLat(ms)}`;
    el.classList.toggle('lat-ok', ms != null && ms < 75);
    el.classList.toggle('lat-mid', ms != null && ms >= 75 && ms < 200);
    el.classList.toggle('lat-bad', ms != null && ms >= 200);
  };
  if (!m || m.latencyOnly) {
    bar.classList.remove('mon-unsupported');
    set('#mon-cpu', '–'); set('#mon-mem', '–'); set('#mon-disk', '–'); set('#mon-rx', '–'); set('#mon-tx', '–');
    setV('#mon-mem-det', ''); setV('#mon-disk-det', '');
    setLat(m ? m.latencyMs : null);
    set('#mon-note', ''); set('#mon-spark-cpu', '');
    setRing('#mon-cpu-bar', null); setRing('#mon-mem-bar', null); setRing('#mon-disk-bar', null);
    if (!deferDrawer) renderMonitorDrawer();
    return;
  }
  if (m.supported === false) {
    // 整条切到"不支持"布局:数值槽位隐藏,避免终态文案把长条撑成两行。
    // 延迟例外:echo 往返不依赖 /proc,非 Linux 主机照样有实时延迟可看。
    bar.classList.add('mon-unsupported');
    set('#mon-cpu', '–'); set('#mon-mem', '–'); set('#mon-disk', '–'); set('#mon-rx', '–'); set('#mon-tx', '–');
    setV('#mon-mem-det', ''); setV('#mon-disk-det', '');
    setLat(m.latencyMs);
    set('#mon-note', '该主机暂不支持资源监控(仅支持 Linux / macOS)');
    set('#mon-spark-cpu', '');
    setRing('#mon-cpu-bar', null); setRing('#mon-mem-bar', null); setRing('#mon-disk-bar', null);
    if (!deferDrawer) renderMonitorDrawer();
    return;
  }
  bar.classList.remove('mon-unsupported');

  // 历史队列统一由 recordSessionMetrics 写入(它与 entry.js 的 ssh:metrics
  // 监听器共用去重表,同一个采样不会画成两个点)。
  const histObj = recordSessionMetrics(state.activeId, m) || { cpu: [], mem: [], rx: [], tx: [] };
  const cpuHist = histObj.cpu;

  // 标签与数值分开槽位:数值统一走定宽格式化(≤1 位小数、去尾 .0),
  // 任何取值都只在自己槽内变化,不推动邻居。
  setV('#mon-cpu', fmtPct(m.cpuPct));
  setV('#mon-mem', fmtPct(m.memPct));
  setV('#mon-mem-det', fmtMemPair(m.memUsedMB, m.memTotalMB));
  setV('#mon-disk', m.diskPct == null ? '–' : fmtPct(m.diskPct));
  setV('#mon-disk-det', fmtDiskPair(m.diskUsedGB, m.diskTotalGB));
  setV('#mon-rx', fmtBytes(m.rxBps));
  setV('#mon-tx', fmtBytes(m.txBps));
  setLat(m.latencyMs);
  set('#mon-note', '');
  set('#mon-spark-cpu', spark(cpuHist));
  setRing('#mon-cpu-bar', m.cpuPct);
  setRing('#mon-mem-bar', m.memPct);
  setRing('#mon-disk-bar', m.diskPct);
  if (!deferDrawer) renderMonitorDrawer();
}
