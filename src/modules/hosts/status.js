// 主机连接状态判定、窄条会话胶囊与活动主机判定。
import { state } from '../core.js';

/// 单趟扫描全部活跃会话，构建 hostId -> status（connected > connecting > error）与当前活动主机 ID，
/// 供侧栏渲染与增量状态补丁 O(1) 查询，消除 O(H×S) 重复遍历（F-003）。
export function buildHostStatusMap() {
  const statusByHost = new Map();
  let activeHostId = null;
  for (const s of state.sessions.values()) {
    const hid = s?.host?.id;
    if (!hid) continue;
    if (s.sessionId === state.activeId) activeHostId = hid;
    const prev = statusByHost.get(hid);
    if (s.status === 'connected') {
      statusByHost.set(hid, 'connected');
    } else if (s.status === 'connecting') {
      if (prev !== 'connected') statusByHost.set(hid, 'connecting');
    } else if (!prev) {
      statusByHost.set(hid, 'error');
    }
  }
  return { statusByHost, activeHostId };
}

/// 单台主机的连接状态：connected > connecting > error > idle。
/// 同一台主机可能开着多个标签，取最高优先级；状态点只表达“有没有在连”。
export function hostStatus(hostId) {
  let st = 'idle';
  for (const s of state.sessions.values()) {
    if (!s.host || s.host.id !== hostId) continue;
    if (s.status === 'connected') return 'connected';
    if (s.status === 'connecting') st = 'connecting';
    else if (st !== 'connecting') st = 'error';
  }
  return st;
}

/// 窄条的会话状态胶囊：活动会话数（connected + connecting）+ 最高状态色。
/// 0 个活动会话时整个隐藏，不占位。
export function renderRailStatus() {
  const hostBtn = document.getElementById('rail-hosts');
  if (hostBtn) {
    const hostTip = document.getElementById('rail-hosts-tip');
    if (hostTip) hostTip.dataset.tip = `主机列表 · ${state.hosts.length} 台`;
    hostBtn.setAttribute('aria-label', `主机列表（${state.hosts.length} 台）`);
  }
  const btn = document.getElementById('rail-session-status');
  if (!btn) return;
  let active = 0;
  let connected = false;
  for (const s of state.sessions.values()) {
    if (s.status === 'connected') { active += 1; connected = true; }
    else if (s.status === 'connecting') active += 1;
  }
  btn.hidden = active === 0;
  const tip = document.getElementById('rail-session-tip');
  if (tip) tip.hidden = active === 0;
  // 没有活动会话时连分隔线一起收起：否则分隔线下面会挂一条没有下文的状态
  const sep = document.getElementById('rail-sep');
  if (sep) sep.hidden = active === 0;
  if (!active) return;
  const dot = btn.querySelector('.dot');
  if (dot) dot.className = 'dot' + (connected ? '' : ' connecting');
  const count = btn.querySelector('#rail-session-count');
  // 窄条只有 28px，三位数会溢出；超出 99 用 99+，完整数量由 tooltip 兜底
  if (count) count.textContent = active > 99 ? '99+' : String(active);
  const label = `${active} 个活动会话`;
  btn.setAttribute('aria-label', label);
  if (tip) tip.dataset.tip = label;
}

export function isActiveHost(hostId) {
  for (const s of state.sessions.values()) {
    if (s.host.id === hostId && s.sessionId === state.activeId) return true;
  }
  return false;
}
