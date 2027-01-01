// L2 监听端口与进程名面板：按需拉取、30s 仅可见展开态轮询、协议筛选、即时搜索与一键复制。
import { $ } from '../core.js';
import { escapeHtml as esc } from '../../shared/host-util.js';
import { fmtTimeHM } from './format.js';

let monitorApi = null;
export function bindPortsApi(fn) { monitorApi = typeof fn === 'function' ? fn : null; }

const PORTS_POLL_MS = 30_000;

/// 复制用地址格式：IPv6 字面量（含 %iface 作用域，如 [fe80::1%eth0]:80）必须加方括号，双栈取 copyAddr。
export function formatPortCopyText(item) {
  if (!item || !Number.isFinite(Number(item.port))) return '';
  const raw = String(item.copyAddr || item.addr || '').trim();
  if (!raw) return String(item.port);
  if (raw.includes(':') && !raw.startsWith('[')) {
    return `[${raw}]:${item.port}`;
  }
  return `${raw}:${item.port}`;
}

/// 协议筛选（TCP 命中 tcp|tcp6，UDP 命中 udp|udp6）与关键词筛选（端口 / 进程 / 容器名 / 镜像 / 容器端口 / 地址 / 协议）。
export function filterListeningPorts(items, { proto = 'all', query = '' } = {}) {
  const list = Array.isArray(items) ? items : [];
  const p = String(proto || 'all').toLowerCase();
  const q = String(query || '').trim().toLowerCase();
  return list.filter((it) => {
    if (!it) return false;
    const ip = String(it.proto || '').toLowerCase();
    if (p === 'tcp' && !ip.startsWith('tcp')) return false;
    if (p === 'udp' && !ip.startsWith('udp')) return false;
    if (!q) return true;
    const hay = `${it.port} ${it.process || ''} ${it.containerName || ''} ${it.containerImage || ''} ${it.containerPort ?? ''} ${it.addr || ''} ${ip}`.toLowerCase();
    return hay.includes(q);
  });
}

/// 窄抽屉下的绑定范围短签。
export function scopeLabelOf(item) {
  if (!item) return '';
  if (item.dualStack && item.scope === 'public') return '公开 · 双栈';
  if (item.dualStack && item.scope === 'local') return '本机 · 双栈';
  if (item.scope === 'public') return '公开';
  if (item.scope === 'local') return '本机';
  return '指定';
}

function connKeyOf(host) {
  const sid = host?.sessionId || '';
  const connEpoch = host?.primarySession?.connectionEpoch ?? '';
  const metricsEpoch = host?.metrics?.epoch ?? '';
  return `${sid}|${connEpoch}|${metricsEpoch}`;
}

const portsStateByHost = new Map();
let activePortsHost = null;
let portsCollapsed = false;
let portsProto = 'all';
let portsQuery = '';
let portsReqSeq = 0;
let portsPollTimer = 0;

function isPortsViewLive() {
  if (!activePortsHost || portsCollapsed) return false;
  const st = portsStateByHost.get(activePortsHost.hostKey);
  if (st?.status === 'unsupported') return false;
  const panel = $('#ai-panel');
  if (!panel || panel.classList?.contains('hidden') || panel.dataset?.tab !== 'monitor') return false;
  const l2 = $('#rp-mon-l2');
  if (l2?.classList?.contains('hidden')) return false;
  const card = $('#rp-mon-ports-card');
  if (card?.classList?.contains('hidden')) return false;
  return true;
}

function stopPortsTimer() {
  if (!portsPollTimer) return;
  if (typeof clearInterval === 'function') clearInterval(portsPollTimer);
  portsPollTimer = 0;
}

function startPortsTimer() {
  stopPortsTimer();
  if (!isPortsViewLive() || typeof setInterval !== 'function') return;
  portsPollTimer = setInterval(() => {
    if (!isPortsViewLive()) {
      stopPortsTimer();
      return;
    }
    fetchPortsNow(activePortsHost, { force: false, silent: true });
  }, PORTS_POLL_MS);
  portsPollTimer?.unref?.();
}

function syncControlsDom(st) {
  const card = $('#rp-mon-ports-card');
  if (!card) return;
  const body = $('#rp-mon-ports-body');
  const toggle = $('#rp-mon-ports-toggle');
  const countEl = $('#rp-mon-ports-count');
  const refreshBtn = $('#rp-mon-ports-refresh');
  const searchInput = $('#rp-mon-ports-search');
  const clearBtn = $('#rp-mon-ports-search-clear');

  if (body) body.classList.toggle('hidden', portsCollapsed);
  if (toggle) toggle.setAttribute('aria-expanded', String(!portsCollapsed));
  if (card.dataset) card.dataset.collapsed = String(portsCollapsed);

  const items = st?.data?.items || [];
  if (countEl) {
    countEl.textContent = st?.data != null ? String(st.data?.totalCount ?? items.length) : '–';
  }
  if (refreshBtn) {
    const loading = st?.status === 'loading';
    refreshBtn.disabled = loading;
    refreshBtn.dataset.loading = String(loading);
  }
  for (const btn of card.querySelectorAll?.('[data-ports-proto]') || []) {
    btn.setAttribute('aria-pressed', String(btn.dataset?.portsProto === portsProto));
  }
  if (searchInput && searchInput.value !== portsQuery) searchInput.value = portsQuery;
  if (clearBtn) clearBtn.classList.toggle('hidden', !portsQuery);
}

function invalidatePortsRenderSig(listEl) {
  if (listEl?.dataset) delete listEl.dataset.renderSig;
}

function renderPortsDom(hostKey) {
  const card = $('#rp-mon-ports-card');
  const listEl = $('#rp-mon-ports-list');
  const footEl = $('#rp-mon-ports-foot');
  if (!card || !listEl) return;

  const st = hostKey ? portsStateByHost.get(hostKey) : null;
  if (!st || st.status === 'unsupported') {
    invalidatePortsRenderSig(listEl);
    card.classList.add('hidden');
    return;
  }
  card.classList.remove('hidden');
  syncControlsDom(st);
  if (portsCollapsed) return;

  if (st.status === 'loading' && !st.data) {
    invalidatePortsRenderSig(listEl);
    listEl.innerHTML = '<div class="rp-mon-ports-state"><span class="rp-mon-mini-spin" aria-hidden="true"></span><span>正在获取监听端口…</span></div>';
    if (footEl) footEl.textContent = '';
    return;
  }
  if (st.status === 'error' && !st.data) {
    invalidatePortsRenderSig(listEl);
    listEl.innerHTML = `<div class="rp-mon-ports-state is-err"><span>${esc(st.error || '获取监听端口失败')}</span><button type="button" class="rp-mon-inline-btn" data-mon="refresh-ports">重试</button></div>`;
    if (footEl) footEl.textContent = '';
    return;
  }

  const allItems = st.data?.items || [];
  const filtered = filterListeningPorts(allItems, { proto: portsProto, query: portsQuery });

  const sig = `${hostKey}|${st.connKey}|${portsProto}|${portsQuery}|${st.data?.cachedAt || 0}|${filtered.length}|${filtered.map((x) => `${x.proto}:${x.port}:${x.addr}:${x.process || ''}:${x.pid || ''}:${x.containerName || ''}:${x.containerPort || ''}:${x.containerImage || ''}`).join(',')}`;
  if (listEl.dataset?.renderSig !== sig) {
    if (listEl.dataset) listEl.dataset.renderSig = sig;
    if (!filtered.length) {
      listEl.innerHTML = `<div class="rp-mon-ports-state">${allItems.length ? '没有匹配的监听端口' : '当前无监听端口'}</div>`;
    } else {
      listEl.innerHTML = filtered.map((it) => {
        const isTcp = String(it.proto || '').startsWith('tcp');
        const protoLabel = String(it.proto || '').toUpperCase();
        const hasContainer = Boolean(it.containerName);
        const copyVal = formatPortCopyText(it);
        const pidInfo = it.pid != null
          ? `PID ${it.pid}${it.pidCount > 1 ? ` (+${it.pidCount - 1})` : ''}`
          : '进程信息不可见';
        let procHtml;
        let tip;
        if (hasContainer) {
          const mapSuffix = it.containerPort != null && Number(it.containerPort) !== Number(it.port)
            ? `<span class="rp-mon-port-ct-map">→${esc(String(it.containerPort))}</span>`
            : '';
          procHtml = `<span class="rp-mon-port-proc is-container">`
            + `<span class="rp-mon-port-ct-badge" aria-hidden="true">D</span>`
            + `<span class="rp-mon-port-ct-name">${esc(it.containerName)}</span>`
            + `${mapSuffix}</span>`;
          const ctMeta = [
            it.containerImage || '',
            it.containerPort != null ? `→${it.containerPort}` : '',
          ].filter(Boolean).join(', ');
          const procPart = it.process ? `${it.process} (${pidInfo})` : pidInfo;
          tip = `${protoLabel} ${it.addr}:${it.port} · 容器 ${it.containerName}${ctMeta ? ` (${ctMeta})` : ''} · ${procPart} · 点击复制 ${copyVal}`;
        } else {
          const procText = it.process || '–';
          const procCls = it.process ? 'rp-mon-port-proc' : 'rp-mon-port-proc is-missing';
          procHtml = `<span class="${procCls}">${esc(procText)}</span>`;
          tip = `${protoLabel} ${it.addr}:${it.port} · ${it.process || '未知进程'} (${pidInfo}) · 点击复制 ${copyVal}`;
        }
        const scopeCls = it.scope === 'public' ? 'is-public' : it.scope === 'local' ? 'is-local' : '';
        return `<button type="button" class="rp-mon-port-row" data-mon="copy-port" data-copy="${esc(copyVal)}" title="${esc(tip)}">`
          + `<span class="rp-mon-port-proto ${isTcp ? 'is-tcp' : 'is-udp'}">${esc(protoLabel)}</span>`
          + `<span class="rp-mon-port-num">${esc(String(it.port))}</span>`
          + procHtml
          + `<span class="rp-mon-port-addr ${scopeCls}">${esc(it.addr)}</span>`
          + `<span class="rp-mon-port-scope ${scopeCls}">${esc(scopeLabelOf(it))}</span>`
          + `</button>`;
      }).join('');
    }
  }

  if (footEl) {
    const parts = [];
    if (st.status === 'error' && st.error) parts.push(`刷新失败：${st.error}`);
    if (st.data?.limitedPermission) parts.push('权限受限，部分进程名不可见');
    if (st.data?.truncated) parts.push(`已截断显示前 ${allItems.length}/${st.data.totalCount} 条`);
    if (st.data?.cachedAt) parts.push(`更新 ${fmtTimeHM(st.data.cachedAt)}`);
    footEl.textContent = parts.join(' · ');
    footEl.classList.toggle('hidden', !parts.length);
  }
}

function fetchPortsNow(host, { force = false, silent = false } = {}) {
  if (!host || host.status !== 'connected') return;
  if (typeof monitorApi !== 'function') return;
  const hostKey = host.hostKey;
  const sessionId = host.sessionId;
  const connKey = host.connKey || connKeyOf(host);
  let st = portsStateByHost.get(hostKey);
  if (!st || st.connKey !== connKey) {
    st = { sessionId, connKey, status: 'idle', data: null, error: '', reqSeq: 0 };
    portsStateByHost.set(hostKey, st);
  }
  const seq = ++portsReqSeq;
  st.reqSeq = seq;
  if (!silent || !st.data) {
    st.status = 'loading';
    st.error = '';
    if (activePortsHost?.hostKey === hostKey && activePortsHost?.connKey === connKey) {
      renderPortsDom(hostKey);
    }
  }
  let req;
  try {
    req = monitorApi('ssh:monitorPorts', { sessionId, force: !!force });
  } catch (err) {
    st.status = 'error';
    st.error = String(err?.message || err || '获取失败');
    if (activePortsHost?.hostKey === hostKey && activePortsHost?.connKey === connKey) {
      renderPortsDom(hostKey);
    }
    return;
  }
  if (!req || typeof req.then !== 'function') return;
  req.then(
    (res) => {
      // P2 #8: 必须同时校验当前缓存槽位仍是本连接实例，绝不让旧连接的迟到 unsupported 停掉新连接定时器
      if (portsStateByHost.get(hostKey) !== st || st.reqSeq !== seq || st.connKey !== connKey) return;
      if (!res || res.supported === false) {
        st.status = 'unsupported';
        st.data = null;
        if (activePortsHost?.hostKey === hostKey && activePortsHost?.connKey === connKey) {
          stopPortsTimer();
        }
      } else if (res.timedOut || res.incomplete) {
        st.status = 'error';
        st.error = res.error || (res.timedOut ? '获取监听端口超时' : '监听端口采集输出不完整');
      } else {
        st.status = 'ready';
        st.data = res;
        st.error = '';
      }
      if (activePortsHost?.hostKey === hostKey && activePortsHost?.connKey === connKey) {
        renderPortsDom(hostKey);
      }
    },
    (err) => {
      if (portsStateByHost.get(hostKey) !== st || st.reqSeq !== seq || st.connKey !== connKey) return;
      st.status = 'error';
      st.error = String(err?.message || err || '获取失败');
      if (activePortsHost?.hostKey === hostKey && activePortsHost?.connKey === connKey) {
        renderPortsDom(hostKey);
      }
    },
  );
}

/// 在 L2 展示在线主机时同步监听端口卡并启停 30s 软刷新定时器。
export function syncPortsForHost(host, { force = false } = {}) {
  if (!host || host.status !== 'connected') {
    stopPortsPolling();
    $('#rp-mon-ports-card')?.classList?.add('hidden');
    return;
  }
  const connKey = connKeyOf(host);
  const hostChanged = !activePortsHost
    || activePortsHost.hostKey !== host.hostKey
    || activePortsHost.connKey !== connKey;
  activePortsHost = {
    hostKey: host.hostKey,
    sessionId: host.sessionId,
    connKey,
    status: host.status,
  };
  let st = portsStateByHost.get(host.hostKey);
  if (!st || st.connKey !== connKey) {
    st = { sessionId: host.sessionId, connKey, status: 'idle', data: null, error: '', reqSeq: 0 };
    portsStateByHost.set(host.hostKey, st);
  }
  renderPortsDom(host.hostKey);
  if (st.status === 'unsupported' && !force) {
    stopPortsTimer();
    return;
  }
  if (force || (!portsCollapsed && st.status === 'idle')) {
    fetchPortsNow(activePortsHost, { force });
  }
  if (hostChanged || !portsPollTimer) startPortsTimer();
}

export function stopPortsPolling() {
  stopPortsTimer();
  activePortsHost = null;
}

export function togglePortsCollapsed() {
  portsCollapsed = !portsCollapsed;
  if (portsCollapsed) stopPortsTimer();
  else if (activePortsHost) {
    const st = portsStateByHost.get(activePortsHost.hostKey);
    if (st?.status !== 'unsupported') {
      if (!st || st.status === 'idle') fetchPortsNow(activePortsHost, { force: false });
      startPortsTimer();
    }
  }
  if (activePortsHost) renderPortsDom(activePortsHost.hostKey);
}

export function setPortsProtoFilter(proto) {
  if (proto !== 'all' && proto !== 'tcp' && proto !== 'udp') return;
  portsProto = proto;
  if (activePortsHost) renderPortsDom(activePortsHost.hostKey);
}

export function setPortsQuery(query) {
  portsQuery = String(query ?? '');
  if (activePortsHost) renderPortsDom(activePortsHost.hostKey);
}

export function dropPortsCache(hostKey) {
  if (hostKey) portsStateByHost.delete(hostKey);
}
