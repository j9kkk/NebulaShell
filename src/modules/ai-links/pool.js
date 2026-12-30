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

// 失败断开保留 SID 供后续与后台退避重试；每次新操作开始前先补清理，避免存活 SID 叠加。
// 后台退避阶梯：2s → 5s → 15s → 30s × 3（最多 6 次）；队列清空立即停止定时器。
export const CLEANUP_RETRY_DELAYS_MS = Object.freeze([2000, 5000, 15000, 30000, 30000, 30000]);

// key -> Map<sid, { attempts: number, nextAt: number }>
const cleanupSids = new Map();
const cleanupRunningHosts = new Set();
let cleanupRetryTimer = null;
let cleanupRetryDueAt = 0;
let cleanupClockMs = 0;

function cleanupNow(minMs = 0) {
  cleanupClockMs = Math.max(cleanupClockMs, Date.now(), minMs);
  return cleanupClockMs;
}

function isIdempotentDisconnectGoneError(err) {
  const code = String(err?.code || '').toLowerCase();
  if (code === 'not_found' || code === 'session_not_found' || code === 'already_disconnected') {
    return true;
  }
  const msg = String(err?.message || err || '').toLowerCase();
  if (!msg) return false;
  return msg.includes('会话不存在')
    || msg.includes('已断开')
    || msg.includes('session not found')
    || msg.includes('no such session')
    || msg.includes('already closed')
    || msg.includes('already disconnected');
}

function cancelCleanupRetry() {
  if (cleanupRetryTimer) {
    clearTimeout(cleanupRetryTimer);
    cleanupRetryTimer = null;
  }
  cleanupRetryDueAt = 0;
}

function deleteCleanupEntry(key, sid) {
  if (!key || !sid) return false;
  const cur = cleanupSids.get(key);
  if (!cur || !cur.has(sid)) return false;
  cur.delete(sid);
  if (!cur.size && cleanupSids.get(key) === cur) cleanupSids.delete(key);
  return true;
}

function clearCleanupSid(key, sid) {
  if (!deleteCleanupEntry(key, sid)) return;
  scheduleCleanupRetry();
}

function nextCleanupRetryDueAt() {
  let earliest = Infinity;
  for (const [key, map] of cleanupSids.entries()) {
    if (cleanupRunningHosts.has(key)) continue;
    for (const meta of map.values()) {
      if (meta.attempts < CLEANUP_RETRY_DELAYS_MS.length && meta.nextAt < earliest) {
        earliest = meta.nextAt;
      }
    }
  }
  return Number.isFinite(earliest) ? earliest : null;
}

function scheduleCleanupRetry() {
  const targetDueAt = nextCleanupRetryDueAt();
  if (targetDueAt == null) {
    cancelCleanupRetry();
    return;
  }
  if (cleanupRetryTimer && cleanupRetryDueAt === targetDueAt) return;
  cancelCleanupRetry();
  const now = cleanupNow();
  const delay = Math.max(0, targetDueAt - now);
  cleanupRetryDueAt = targetDueAt;
  cleanupRetryTimer = setTimeout(() => {
    const dueAt = cleanupRetryDueAt;
    cleanupRetryTimer = null;
    cleanupRetryDueAt = 0;
    runScheduledCleanupRetry(dueAt);
  }, delay);
  if (cleanupRetryTimer?.unref) cleanupRetryTimer.unref();
}

function runScheduledCleanupRetry(scheduledDueAt = 0) {
  const now = cleanupNow(scheduledDueAt);
  const dueKeys = [];
  for (const [key, map] of cleanupSids.entries()) {
    if (cleanupRunningHosts.has(key)) continue;
    for (const meta of map.values()) {
      if (meta.attempts < CLEANUP_RETRY_DELAYS_MS.length && meta.nextAt <= now) {
        dueKeys.push(key);
        break;
      }
    }
  }
  for (const key of dueKeys) {
    cleanupRunningHosts.add(key);
    void serialize(key, () => retryCleanupFor(key, { background: true, now }))
      .finally(() => {
        cleanupRunningHosts.delete(key);
        scheduleCleanupRetry();
      });
  }
  // 立即为其余尚未到期或非阻塞主机挂好下一跳定时器，不被慢主机阻塞。
  scheduleCleanupRetry();
}

export function recordCleanupSid(key, sid) {
  if (!key || !sid) return;
  let map = cleanupSids.get(key);
  if (!map) {
    map = new Map();
    cleanupSids.set(key, map);
  }
  if (!map.has(sid)) {
    map.set(sid, { attempts: 0, nextAt: cleanupNow() + CLEANUP_RETRY_DELAYS_MS[0] });
  }
  scheduleCleanupRetry();
}

export function cleanupHostKeys() {
  return [...cleanupSids.keys()];
}

export function cleanupSize(key) {
  if (key) return cleanupSids.get(key)?.size || 0;
  let total = 0;
  for (const map of cleanupSids.values()) total += map.size;
  return total;
}

export async function disconnectSid(key, sid) {
  if (!sid) return true;
  try {
    await api('ssh:disconnect', { sessionId: sid });
    clearCleanupSid(key, sid);
    return true;
  } catch (err) {
    if (isIdempotentDisconnectGoneError(err)) {
      clearCleanupSid(key, sid);
      return true;
    }
    recordCleanupSid(key, sid);
    return false;
  }
}

export async function retryCleanupFor(key, { background = false, now = null } = {}) {
  const initialMap = cleanupSids.get(key);
  if (!initialMap || !initialMap.size) return 0;
  const tickNow = now == null ? cleanupNow() : cleanupNow(now);
  const snapshot = [...initialMap.entries()];
  for (const [sid, meta] of snapshot) {
    if (background && (meta.attempts >= CLEANUP_RETRY_DELAYS_MS.length || meta.nextAt > tickNow)) {
      continue;
    }
    try {
      await api('ssh:disconnect', { sessionId: sid });
      deleteCleanupEntry(key, sid);
    } catch (err) {
      if (isIdempotentDisconnectGoneError(err)) {
        deleteCleanupEntry(key, sid);
      } else if (background) {
        const cur = cleanupSids.get(key);
        if (cur && cur.get(sid) === meta) {
          const nextAttempts = meta.attempts + 1;
          const nextDelay = CLEANUP_RETRY_DELAYS_MS[nextAttempts] ?? 0;
          cur.set(sid, { attempts: nextAttempts, nextAt: cleanupNow(tickNow) + nextDelay });
        }
      }
      /* 保留这条 SID 等下一次操作或退避重试 */
    }
  }
  scheduleCleanupRetry();
  return cleanupSids.get(key)?.size || 0;
}
