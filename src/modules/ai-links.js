// AI 主机连接池门面：对外 API 不变；状态机/意图撤销在 ./ai-links/pool.js，
// 建链/重连/解绑/清空在 ./ai-links/operations.js。这里只保留后端状态/延迟/探测桥接。
import { api } from './core.js';
import {
  HEADLESS_PREFIX,
  PROBE_MIN_INTERVAL_MS,
  clearJustConnected,
  connectedAiSessionForKey,
  emit,
  markJustConnected,
  pool,
} from './ai-links/pool.js';

export {
  clearThreadLinks,
  ensureScopeOwners,
  linkHost,
  linkHosts,
  reviveLink,
  retryPendingLinkCleanups,
  unlinkHost,
} from './ai-links/operations.js';
export {
  HEADLESS_PREFIX,
  JUST_CONNECTED_MS,
  LINK_STATES,
  PROBE_MIN_INTERVAL_MS,
  aiLinkSession,
  beginThreadScopeChange,
  cleanupSize,
  connectedAiHostKeys,
  connectedAiSessionForKey,
  getLinkState,
  isThreadScopeTokenCurrent,
  linkCountFor,
  linkedSessionIds,
  linksForThread,
  setLinksChangeHandler,
  threadAlive,
} from './ai-links/pool.js';

/// 后端 ssh:status 的 reason 是机器码（network / timeout / closed…），
/// 直接塞进主机行会读成英文单词；映射成用户能读懂的一句中文，未知码保留原文。
const DROP_REASON_TEXT = {
  keepalive: '心跳超时',
  timeout: '连接超时',
  eof: '连接被对端关闭',
  reset: '连接被重置',
  network: '网络中断',
  protocol: '协议错误',
  by_peer: '对端主动断开',
  closed: '连接被关闭',
  auth: '认证失效',
};
function dropReasonText(reason) {
  const raw = String(reason || '').trim();
  if (!raw) return '';
  return DROP_REASON_TEXT[raw.toLowerCase()] || raw;
}

/// 后端 ssh:status 掉线：只标 disconnected，保留范围与 owners（等就地重连）。
/// 返回 true 表示这条事件属于 AI 连接池（调用方不要再当终端会话处理）。
export function handleLinkSessionStatus({ sessionId, state: status, reason: rawReason, error } = {}) {
  if (!sessionId || !String(sessionId).startsWith(HEADLESS_PREFIX)) return false;
  const mappedReason = dropReasonText(rawReason);
  const mappedError = dropReasonText(error);
  const reason = mappedReason || mappedError;
  const rawErr = String(error || '').trim();
  let hit = false;
  for (const entry of pool().values()) {
    if (entry.sessionId !== sessionId) continue;
    hit = true;
    if (status === 'connected') {
      entry.error = null;
      entry.errorDetail = '';
      if (entry.status !== 'connected') {
        entry.status = 'connected';
        markJustConnected(entry);
      }
    } else if (status === 'connecting') {
      entry.status = 'connecting';
      entry.error = null;
      entry.errorDetail = '';
    } else if (status === 'disconnecting') {
      entry.status = 'disconnecting';
    } else if (entry.status === 'disconnecting') {
      // 我们自己发起的断开：后端回报掉线是预期内的，不要把它渲染成断链红灯。
      continue;
    } else {
      // disconnected / error / closed：通道已死，但主机留在范围内。
      // 只有「连上过」的才叫 disconnected（仍在范围内等重连）；正在建连时失败是 error。
      clearJustConnected(entry);
      const wasConnected = entry.status === 'connected';
      entry.status = wasConnected ? 'disconnected' : 'error';
      entry.error = reason || entry.error || '连接已断开';
      entry.errorDetail = rawErr && mappedReason && !rawErr.includes(mappedReason)
        ? `${mappedReason}：${rawErr}`
        : (rawErr || entry.error);
      entry.latencyMs = null;
      entry.sessionId = null;
      if (entry.connectOp && !entry.connectOp.settled && entry.connectOp.sid === sessionId) {
        entry.connectOp.dropped = true;
        entry.connectOp.droppedReason = entry.error;
        entry.connectOp.wasConnected = wasConnected;
      }
    }
  }
  if (hit) emit();
  return hit;
}

function latencyTier(ms) {
  if (ms == null) return 'none';
  if (ms < 75) return 'ok';
  if (ms < 200) return 'mid';
  return 'bad';
}

/// ssh:latency 推送（建连即测 + 每 15s 一次）。只有色阶变化或读数明显变化才重绘：
/// 15s 一次的读数抖动不该反复重建已打开的弹框 DOM（会把搜索框焦点顶掉）。
export function setLinkLatency({ sessionId, latencyMs } = {}) {
  if (!sessionId) return false;
  const ms = Number.isFinite(Number(latencyMs)) ? Number(latencyMs) : null;
  let hit = false;
  let repaint = false;
  for (const entry of pool().values()) {
    if (entry.sessionId !== sessionId) continue;
    hit = true;
    if (entry.status !== 'connected') continue;
    const prev = entry.latencyMs;
    if (prev !== ms) {
      const prevTier = latencyTier(prev);
      const nextTier = latencyTier(ms);
      const bigShift = prev == null || ms == null || Math.abs(ms - prev) >= Math.max(10, prev * 0.2);
      // 首枚读数必须落地（旧条件 justConnectedUntil===0 在刚连上的 1.5s 内恒假，
      // 于是第一次读数永远不重绘，底栏/行内一直显示「已连接」没有延迟）。
      if (prevTier !== nextTier || bigShift || prev == null) repaint = true;
      entry.latencyMs = ms;
    }
  }
  if (hit && repaint) emit();
  return hit;
}

/// 按需探测（弹框打开时让读数立刻是新的）。后端 ssh:probeLatency 成功后会推
/// ssh:latency，所以结果统一由 setLinkLatency 落地。
export async function probeLinkLatency(hostKey, { force = false } = {}) {
  const key = String(hostKey || '').trim();
  const sid = connectedAiSessionForKey(key);
  if (!sid) return null;
  const entry = pool().get(key);
  const now = Date.now();
  // 节流放在这里而不是只放在批量入口：单机探测（胶囊 ↻、行内重试）也不能
  // 被反复点击/反复开合弹框打成一串 ssh:probeLatency。
  if (entry && !force && now - (entry.lastProbeAt || 0) < PROBE_MIN_INTERVAL_MS) return null;
  if (entry) entry.lastProbeAt = now;
  try {
    const res = await api('ssh:probeLatency', { sessionId: sid });
    if (res && Number.isFinite(Number(res.latencyMs))) {
      setLinkLatency({ sessionId: sid, latencyMs: Number(res.latencyMs) });
      return Number(res.latencyMs);
    }
  } catch { /* 探测失败不影响已有读数 */ }
  return null;
}

/// 弹框打开时的批量探测：只打已连接、且距上次探测超过 minInterval 的主机。
/// 返回本轮真正发出探测的主机数（0 表示全部命中节流，调用方无需等待）。
export function probeConnectedLinks({ minInterval = PROBE_MIN_INTERVAL_MS } = {}) {
  const now = Date.now();
  const due = [];
  for (const entry of pool().values()) {
    if (entry.status !== 'connected' || !entry.sessionId) continue;
    if (now - (entry.lastProbeAt || 0) < minInterval) continue;
    due.push(entry);
  }
  for (const entry of due) {
    entry.lastProbeAt = now;
    const sid = entry.sessionId;
    api('ssh:probeLatency', { sessionId: sid })
      .then((res) => {
        if (res && Number.isFinite(Number(res.latencyMs))) {
          setLinkLatency({ sessionId: sid, latencyMs: Number(res.latencyMs) });
        }
      })
      .catch(() => { /* 探测失败保留旧读数 */ });
  }
  return due.length;
}
