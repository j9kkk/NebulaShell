// AI 主机连接池底座：条目状态、owners 身份集合、代次/意图撤销、每主机串行队列、
// 统一建链限流与可重试清理。界面/工具只经 ai-links.js 门面消费，不反向依赖 UI。
import { api, state } from '../core.js';
import { hostKeyOf, hostLabelOf } from '../../shared/ai-target-state.js';

export const MAX_PARALLEL = 5;
export const PROBE_MIN_INTERVAL_MS = 3000;
export const HEADLESS_PREFIX = 'ailink-';
export const JUST_CONNECTED_MS = 1500;
export const LINK_STATES = ['idle', 'connecting', 'connected', 'disconnecting', 'error', 'disconnected'];

let onChange = () => {};

export function setLinksChangeHandler(fn) {
  onChange = typeof fn === 'function' ? fn : () => {};
}

export function emit() {
  try { onChange(); } catch { /* 界面刷新失败不影响连接池状态机 */ }
}

export function pool() {
  if (!(state.aiLinks instanceof Map)) state.aiLinks = new Map();
  return state.aiLinks;
}

export function hostOf(hostKey) {
  if (!hostKey) return null;
  return (state.hosts || []).find((h) => hostKeyOf(h) === hostKey) || null;
}

export function labelOf(host, hostKey) {
  return hostLabelOf(host) || host?.host || host?.ip || host?.name || hostKey || '';
}

export function idleState(hostKey) {
  return {
    hostKey,
    hostId: hostKey,
    hostName: '',
    status: 'idle',
    error: null,
    errorDetail: '',
    sessionId: null,
    refs: 0,
    latencyMs: null,
    justConnected: false,
  };
}

export function publicEntry(entry) {
  const connected = entry.status === 'connected' && entry.sessionId;
  return {
    hostKey: entry.hostKey,
    hostId: entry.hostId,
    hostName: entry.hostName,
    status: entry.status,
    error: entry.error || null,
    errorDetail: entry.errorDetail || '',
    sessionId: connected ? entry.sessionId : null,
    refs: entry.owners ? entry.owners.size : 0,
    latencyMs: connected ? (entry.latencyMs ?? null) : null,
    justConnected: !!entry.justConnectedUntil && entry.justConnectedUntil > Date.now(),
  };
}

export function newEntry(key, host) {
  return {
    hostKey: key,
    hostId: host?.id || key,
    hostName: labelOf(host, key),
    owners: new Set(),
    claims: new Map(),
    status: 'idle',
    error: null,
    errorDetail: '',
    sessionId: null,
    gen: 0,
    latencyMs: null,
    justConnectedUntil: 0,
    jcTimer: null,
    pending: null,
    connectOp: null,
    lastProbeAt: 0,
  };
}

export function getLinkState(hostKey) {
  const entry = pool().get(hostKey);
  return entry ? publicEntry(entry) : idleState(hostKey);
}

export function threadIds(thread) {
  return Array.isArray(thread?.scope) ? thread.scope : [];
}

export function linksForThread(thread) {
  const ids = threadIds(thread);
  return ids.map((key) => {
    const entry = pool().get(key);
    if (entry) return publicEntry(entry);
    return idleState(key);
  });
}

export function linkCountFor(thread) {
  return threadIds(thread).filter((key) => pool().has(key)).length;
}

export function linkedSessionIds(thread) {
  const ids = threadIds(thread);
  return ids
    .map((key) => pool().get(key))
    .filter((entry) => entry && entry.status === 'connected' && entry.sessionId)
    .map((entry) => entry.sessionId);
}

export function connectedAiHostKeys() {
  const keys = [];
  for (const [key, entry] of pool()) {
    if (entry.status === 'connected' && entry.sessionId) keys.push(key);
  }
  return keys;
}

export function connectedAiSessionForKey(hostKey) {
  const entry = pool().get(hostKey);
  if (!entry) return null;
  return entry.status === 'connected' ? entry.sessionId : null;
}

export function aiLinkSession(hostKey) {
  const entry = pool().get(hostKey);
  if (!entry || entry.status !== 'connected' || !entry.sessionId) return null;
  return { sessionId: entry.sessionId, host: hostOf(hostKey) || { id: entry.hostId, name: entry.hostName } };
}

export function clearJustConnected(entry) {
  if (!entry) return;
  if (entry.jcTimer) {
    clearTimeout(entry.jcTimer);
    entry.jcTimer = null;
  }
  entry.justConnectedUntil = 0;
}

export function markJustConnected(entry) {
  if (!entry) return;
  if (entry.jcTimer) clearTimeout(entry.jcTimer);
  entry.justConnectedUntil = Date.now() + JUST_CONNECTED_MS;
  entry.jcTimer = setTimeout(() => {
    entry.jcTimer = null;
    entry.justConnectedUntil = 0;
    if (pool().get(entry.hostKey) === entry) emit();
  }, JUST_CONNECTED_MS);
}

// owners 用真实对话身份（线程 id）；没有 id 的临时对话用对象身份兜底，避免共用同一个引用名。
const anonOwnerIds = new WeakMap();
let anonOwnerSeq = 0;

export function ownerIdOf(thread) {
  if (!thread || typeof thread !== 'object') return '';
  if (thread.id != null && String(thread.id)) return `t:${String(thread.id)}`;
  let id = anonOwnerIds.get(thread);
  if (!id) {
    id = `a:${++anonOwnerSeq}`;
    anonOwnerIds.set(thread, id);
  }
  return id;
}

export function threadAlive(thread) {
  if (!thread || typeof thread !== 'object') return false;
  if (thread.deleted) return false;
  const map = state.aiThreads;
  if (map instanceof Map && map.size > 0 && thread.id != null) {
    return map.get(thread.id) === thread;
  }
  return true;
}

// 范围代次：每次范围替换/清空都推进；旧代次冒出的 intent 不得再把主机写回范围或占住池条目。
const threadEpochs = new WeakMap();

export function epochOf(thread) {
  return thread && typeof thread === 'object' ? (threadEpochs.get(thread) || 0) : 0;
}

export function beginThreadScopeChange(thread) {
  if (!thread || typeof thread !== 'object') return 0;
  const next = epochOf(thread) + 1;
  threadEpochs.set(thread, next);
  revokeThreadClaims(thread);
  return next;
}

export function isThreadScopeTokenCurrent(thread, token) {
  return !!thread && typeof thread === 'object' && epochOf(thread) === token;
}

export function revokeClaim(claim, reason = '已取消') {
  if (!claim || claim.settled || claim.revoked) return;
  claim.revoked = true;
  claim.revokedReason = reason;
  const entry = pool().get(claim.hostKey);
  entry?.claims?.delete?.(claim.id);
}

export function revokeThreadClaims(thread, key = null) {
  if (!thread) return;
  const ownerId = ownerIdOf(thread);
  for (const entry of pool().values()) {
    for (const claim of [...(entry.claims?.values?.() || [])]) {
      if (claim.ownerId !== ownerId) continue;
      if (key && claim.hostKey !== key) continue;
      revokeClaim(claim, '范围已变更');
    }
  }
}

let claimSeq = 0;

export function scopeOf(thread) {
  if (!thread || typeof thread !== 'object') return null;
  if (!Array.isArray(thread.scope)) thread.scope = [];
  return thread.scope;
}

export function liveScopeHas(thread, key) {
  return Array.isArray(thread?.scope) && thread.scope.includes(key);
}

export function getOrCreateEntry(key, host) {
  const entries = pool();
  let entry = entries.get(key);
  if (!entry) {
    entry = newEntry(key, host);
    entries.set(key, entry);
  } else {
    entry.hostId = host?.id || key;
    entry.hostName = host?.name || host?.host || host?.ip || entry.hostName || key;
  }
  return entry;
}

export function newClaim({ thread, hostKey, ownerId, kind, wantAdd = false, force = false }) {
  return {
    id: ++claimSeq,
    threadRef: thread,
    hostKey,
    ownerId,
    kind,
    wantAdd,
    force,
    epoch: epochOf(thread),
    revoked: false,
    revokedReason: '',
    settled: false,
    result: null,
  };
}

export function claimLive(claim) {
  if (!claim || claim.settled || claim.revoked) return false;
  if (!threadAlive(claim.threadRef)) return false;
  if (claim.kind === 'link') return epochOf(claim.threadRef) === claim.epoch;
  return liveScopeHas(claim.threadRef, claim.hostKey);
}

export function cancelledResult(claim) {
  return {
    ok: false,
    hostId: claim.hostKey,
    cancelled: true,
    code: claim.revokedReason === '连接超时' ? 'timeout' : 'cancelled',
    error: claim.revokedReason || '已取消',
  };
}

// 提交仍然有效的意图。返回给调用方的语义：
//   added:true —— 本次调用真的把主机加进了 thread.scope（真实范围变化，调用方必须复位授权）；
//   reused:true —— 范围没有变化（主机原本就在范围内），仅复用了已有连接，调用方无需复位。
// 关键：SID 复用（entry 已连接）绝不能被误标成「范围复用」——否则新增一台已被别的对话连着的
// 共享主机会被当成没改范围，从而跳过授权/污点/full 档复位。
export function commitClaim(entry, claim, sessionId, { sidReused = false } = {}) {
  const thread = claim.threadRef;
  let scopeAdded = false;
  if (claim.kind === 'link') {
    const scope = scopeOf(thread);
    if (claim.wantAdd && scope && !scope.includes(claim.hostKey)) {
      scope.push(claim.hostKey);
      scopeAdded = true;
    }
  }
  const reused = claim.kind === 'link' ? !scopeAdded : !!sidReused;
  entry.owners.add(claim.ownerId);
  claim.result = {
    ok: true,
    hostId: claim.hostKey,
    sessionId,
    ...(scopeAdded ? { added: true } : {}),
    ...(reused ? { reused: true } : {}),
  };
  claim.settled = true;
  entry.claims.delete(claim.id);
}

export function settleClaim(entry, claim, result) {
  claim.result = result;
  claim.settled = true;
  entry.claims.delete(claim.id);
}

export function finalizeClaim(claim, entry) {
  if (claim.result) return claim.result;
  if (claim.revoked) return cancelledResult(claim);
  return {
    ok: false,
    hostId: claim.hostKey,
    error: entry?.error || '连接失败',
  };
}

export function awaitWithTimeout(wait, claim, timeoutMs, entry, { retainOnTimeout = false } = {}) {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      if (!retainOnTimeout) revokeClaim(claim, '连接超时');
      resolve({ ok: false, hostId: claim.hostKey, timeout: true, code: 'timeout', error: '连接超时' });
    }, timeoutMs);
    Promise.resolve(wait).then(() => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(finalizeClaim(claim, entry));
    }, () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ok: false, hostId: claim.hostKey, error: entry?.error || '连接失败' });
    });
  });
}

// 每主机串行队列：普通/强制/自动恢复/批量/预检的建链、断开、清理都排进同一条链。
const hostQueues = new Map();

export function serialize(key, task) {
  const prev = hostQueues.get(key) || Promise.resolve();
  const run = prev.then(task, task);
  const tail = run.catch(() => {});
  hostQueues.set(key, tail);
  tail.then(() => {
    if (hostQueues.get(key) === tail) hostQueues.delete(key);
  });
  return run;
}

// 全局建链限流：批量与预检共享同一个上限，避免同一时刻打满后端连接数。
let activeConnects = 0;
const slotWaiters = [];

export function acquireConnectSlot() {
  if (activeConnects < MAX_PARALLEL) {
    activeConnects += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => { slotWaiters.push(resolve); });
}

export function releaseConnectSlot() {
  const next = slotWaiters.shift();
  if (next) next();
  else activeConnects = Math.max(0, activeConnects - 1);
}

// 失败断开保留 SID 供下次重试；每次新操作开始前先补清理，避免存活 SID 叠加。
const cleanupSids = new Map();

export function recordCleanupSid(key, sid) {
  if (!key || !sid) return;
  let set = cleanupSids.get(key);
  if (!set) {
    set = new Set();
    cleanupSids.set(key, set);
  }
  set.add(sid);
}

export function cleanupHostKeys() {
  return [...cleanupSids.keys()];
}

export function cleanupSize(key) {
  if (key) return cleanupSids.get(key)?.size || 0;
  let total = 0;
  for (const set of cleanupSids.values()) total += set.size;
  return total;
}

export async function disconnectSid(key, sid) {
  if (!sid) return true;
  try {
    await api('ssh:disconnect', { sessionId: sid });
    return true;
  } catch {
    recordCleanupSid(key, sid);
    return false;
  }
}

export async function retryCleanupFor(key) {
  const set = cleanupSids.get(key);
  if (!set || !set.size) return 0;
  for (const sid of [...set]) {
    try {
      await api('ssh:disconnect', { sessionId: sid });
      set.delete(sid);
    } catch { /* 保留这条 SID 等下一次操作重试 */ }
  }
  if (!set.size) cleanupSids.delete(key);
  return set.size;
}
