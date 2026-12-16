// AI 线程与主机范围（scope）及执行档位（execMode）的状态内核（纯函数，无 DOM 依赖）。
//
// 两条正交的轴：
//   scope     本会话允许操作哪些主机（硬边界白名单，挂 thread.scope，由 ai-scope.js 管理）
//   execMode  命令怎么执行     —— manual(逐条确认) / auto(普通命令直接执行) / full(完全托管)
//
// 旧三模式（LINK_MODES: chat/follow/multi、rebindThread、crossTab 横条）已彻底移除；
// 会话与终端命令窗口完全解耦，切换终端标签不再修改 thread.scope。

import {
  SCOPE_CHAT_LABEL,
  SCOPE_EMPTY_LABEL,
  allowsHost,
  defaultScopeForNewThread,
  folderOf,
  groupHostsByFolder,
  groupState,
  hostKeyOf,
  hostLabelOf,
  isInScope,
  mentionState,
  normalizeScope,
  resolveScopeTarget,
  scopeSummary,
   setGroup,
  snapshotRunScope,
  toggleHost,
  validateToolHost,
} from './ai-scope.js';

export {
  SCOPE_CHAT_LABEL,
  SCOPE_EMPTY_LABEL,
  allowsHost,
  defaultScopeForNewThread,
  folderOf,
  groupHostsByFolder,
  groupState,
  hostKeyOf,
  hostLabelOf,
  isInScope,
  mentionState,
  normalizeScope,
  resolveScopeTarget,
  scopeSummary,
  setGroup,
  snapshotRunScope,
  toggleHost,
  validateToolHost,
};

export const EXEC_MODES = ['manual', 'auto', 'full'];
/// 新建 AI 会话未配置默认执行模式时的档位(设置页默认 auto)。
export const DEFAULT_EXEC_MODE = 'auto';
export const CHAT_SUMMARY = SCOPE_EMPTY_LABEL;

export function toolSupportKey(aiSettings) {
  const ai = aiSettings || {};
  return `${ai.baseUrl || ''}::${ai.model || ''}`;
}

export function isModelToolsCapable(aiSettings) {
  if (!aiSettings) return true;
  const key = toolSupportKey(aiSettings);
  return (aiSettings.toolSupport || {})[key] !== false;
}

export const modelToolsCapable = isModelToolsCapable;

/// 线程的执行模式：只可能是 manual / auto / full；未知值一律 fail-safe 回 manual。
export function threadExecMode(thread) {
  const m = thread && thread.execMode;
  return EXEC_MODES.includes(m) ? m : 'manual';
}

/// 归一执行档位:只接受 manual / auto / full,缺省/未知值回落 fallback(默认 auto)。
export function normalizeExecMode(value, fallback = DEFAULT_EXEC_MODE) {
  return EXEC_MODES.includes(value) ? value : fallback;
}

/// 设置 → AI「默认执行模式」的值(settings.ai.defaultExecMode),缺省/未知一律 auto。
export function defaultExecModeOf(settings) {
  return normalizeExecMode(settings && settings.ai && settings.ai.defaultExecMode, DEFAULT_EXEC_MODE);
}

/// 主机范围变动/移出主机后的档位:manual / auto 保持不变,full 不能跨范围延续——
/// 降级为 auto;若全局默认执行模式设为 manual 则降级为 manual。
export function scopeChangeExecMode(currentMode, defaultMode) {
  const current = EXEC_MODES.includes(currentMode) ? currentMode : 'manual';
  if (current !== 'full') return current;
  return normalizeExecMode(defaultMode, DEFAULT_EXEC_MODE) === 'manual' ? 'manual' : 'auto';
}

/// 完全托管档：任何命令都不再停下来确认，由 Rust 侧把 needs-confirm 一并放开。
export function isFullExecMode(mode) {
  return mode === 'full';
}

/// 撤销线程上的全部授权：自动模式确认、会话授权列表、下载污点。
export function clearTargetGrants(thread) {
  if (!thread) return thread;
  thread.autoAcked = false;
  thread.allowlist = [];
  thread.taint = [];
  thread.hostOs = null;
  return thread;
}

/// 读取线程的 scope 数组。
export function threadScope(thread, hosts = []) {
  if (!thread) return [];
  const raw = Array.isArray(thread.scope) ? thread.scope : [];
  return hosts && hosts.length
    ? normalizeScope(raw, hosts)
    : [...new Set(raw.filter((k) => typeof k === 'string' && k))];
}

/// 更新线程的 scope：当新范围与原范围不同（增删了主机或清空为纯对话）时，
/// 撤销已累积的会话授权与下载污点，full 档降级（见 scopeChangeExecMode），
/// manual / auto 保持不变。返回是否发生变化。
export function setThreadScope(thread, nextScope, hosts = [], defaultMode = DEFAULT_EXEC_MODE) {
  if (!thread) return false;
  const prev = threadScope(thread, hosts);
  const next = hosts && hosts.length
    ? normalizeScope(nextScope, hosts)
    : [...new Set((Array.isArray(nextScope) ? nextScope : []).filter((k) => typeof k === 'string' && k))];
  const same = prev.length === next.length && prev.every((k, i) => k === next[i]);
  thread.scope = next;
  if (!same) {
    clearTargetGrants(thread);
    thread.sendBlocked = null;
    thread.execMode = scopeChangeExecMode(thread.execMode, defaultMode);
  }
  return !same;
}

/// 输入框左下角主机钮 / 执行模式菜单头部的主机范围摘要文案（F1）。
export function hostSummaryOf({ scope = [], hosts = [] } = {}) {
  return scopeSummary(scope, hosts).label;
}

function toArray(v) {
  if (Array.isArray(v)) return v;
  if (v && typeof v.values === 'function') return [...v.values()];
  return [];
}

/// 计算当前线程的操作范围视图（TargetView，基于 thread.scope，与终端窗口完全解耦）
/// 在线态只认 AI 连接池（links，见 ai-links.js），绝不读终端会话表：
/// AI 通道是独立 ailink- 会话，终端标签开着不代表 AI 连得上，反之亦然。
export function resolveAiTarget({
  thread,
  hosts = [],
  settings,
  busy = false,
  links = [],
} = {}) {
  const hostList = toArray(hosts);
  const linkList = toArray(links).filter(Boolean);
  const linkByKey = new Map();
  for (const l of linkList) {
    const k = l.hostKey || l.hostId;
    if (k) linkByKey.set(k, l);
  }

  const base = resolveScopeTarget({ thread, hosts: hostList, links: linkList });

  const scope = base.scope;
  const scopeHosts = base.hosts;
  const count = scope.length;
  const stateOf = (h) => {
    const k = hostKeyOf(h);
    const l = k ? linkByKey.get(k) : null;
    return l ? l.status : 'idle';
  };
  const connectedHosts = scopeHosts.filter((h) => stateOf(h) === 'connected');
  const reachable = connectedHosts.length;
  const connectingCount = scopeHosts.filter((h) => stateOf(h) === 'connecting').length;
  const disconnectedCount = scopeHosts.filter((h) => stateOf(h) === 'disconnected').length;
  const execMode = threadExecMode(thread);
  const toolsCapable = isModelToolsCapable(settings?.ai);

  const kind = count === 0 ? 'chat' : (count === 1 ? 'single' : 'multi');

  let blocked = '';
  if (kind !== 'chat') {
    if (!toolsCapable) {
      blocked = 'tools';
    } else if (base.denied > 0 && base.denied === count) {
      blocked = 'deny';
    }
  }

  const isConnecting = kind !== 'chat' && connectingCount > 0;

  const summary = scopeSummary(scope, hostList);
  const hostSummary = summary.label;
  const singleHost = count === 1 ? scopeHosts[0] || null : null;
  const hostKey = scope[0] || null;
  const hostLabel = count === 1 ? summary.label : null;
  const singleLink = count === 1 && hostKey ? linkByKey.get(hostKey) || null : null;

  // tone：断链(红) > 连接中(黄脉冲) > 就绪(绿) > 未连接(红)。
  let tone = 'idle';
  let statusText = '';
  if (kind === 'chat') {
    tone = 'idle';
    statusText = SCOPE_CHAT_LABEL;
  } else if (blocked === 'tools') {
    tone = 'warn';
    statusText = '模型不支持工具';
  } else if (blocked === 'deny') {
    tone = 'warn';
    statusText = count === 1 ? '主机禁止 AI' : '范围内主机禁止 AI';
  } else if (disconnectedCount > 0) {
    tone = 'warn';
    statusText = count === 1 ? '已断开' : `${disconnectedCount} 台已断开`;
  } else if (isConnecting) {
    tone = 'connecting';
    statusText = '连接中…';
  } else if (count === 1) {
    tone = reachable === 1 ? 'connected' : 'warn';
    statusText = reachable === 1 ? '已连接' : '未连接';
  } else {
    tone = reachable === count ? 'connected' : 'warn';
    statusText = reachable === count ? '全部就绪' : `${count - reachable} 台未连接`;
  }

  const empty = !thread || !thread.history || thread.history.length === 0;
  const isBusy = !!(busy || (thread && (thread.busy || thread.req)));

  return {
    kind,
    scope,
    hosts: scopeHosts,
    connectedHosts,
    count,
    // 已进范围且连接池里有条目（无论 connecting/connected/error）的台数：底栏「N 台」才是真实范围
    linkedCount: scopeHosts.filter((h) => linkByKey.has(hostKeyOf(h))).length,
    reachable,
    connectingCount,
    disconnectedCount,
    denied: base.denied,
    execMode,
    hostKey,
    hostLabel,
    singleHost,
    singleLink,
    links: linkList,
    hostSummary,
    displayName: hostSummary,
    chatLabel: SCOPE_CHAT_LABEL,
    summary,
    showModeControl: kind !== 'chat',
    blocked,
    empty,
    busy: isBusy,
    tone,
    statusText,
    sendBlocked: thread?.sendBlocked || null,
    ariaLabel: `会话主机范围: ${hostSummary}${statusText ? ', ' + statusText : ''}`,
  };
}
