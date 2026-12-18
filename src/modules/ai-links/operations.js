// AI 连接池操作层：建链/重连/解绑/清空/批量与预检统一走每主机串行队列；
// 池内 owners 用真实对话身份，pending 持有可撤销意图，过期成功只补断自身 SID。
import { api } from '../core.js';
import {
  HEADLESS_PREFIX,
  MAX_PARALLEL,
  acquireConnectSlot,
  beginThreadScopeChange,
  cleanupHostKeys,
  cleanupSize,
  clearJustConnected,
  disconnectSid,
  emit,
  epochOf,
  hostOf,
  isThreadScopeTokenCurrent,
  markJustConnected,
  newEntry,
  ownerIdOf,
  pool,
  releaseConnectSlot,
  retryCleanupFor,
  revokeClaim,
  revokeThreadClaims,
  serialize,
  threadAlive,
} from './pool.js';

let claimSeq = 0;
let opSeq = 0;

function scopeOf(thread) {
  if (!thread || typeof thread !== 'object') return null;
  if (!Array.isArray(thread.scope)) thread.scope = [];
  return thread.scope;
}

function liveScopeHas(thread, key) {
  return Array.isArray(thread?.scope) && thread.scope.includes(key);
}

function getOrCreateEntry(key, host) {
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

function newClaim({ thread, hostKey, ownerId, kind, wantAdd = false, force = false }) {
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

function claimLive(claim) {
  if (!claim || claim.settled || claim.revoked) return false;
  if (!threadAlive(claim.threadRef)) return false;
  if (claim.kind === 'link') return epochOf(claim.threadRef) === claim.epoch;
  return liveScopeHas(claim.threadRef, claim.hostKey);
}

function cancelledResult(claim) {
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
function commitClaim(entry, claim, sessionId, { sidReused = false } = {}) {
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

function settleClaim(entry, claim, result) {
  claim.result = result;
  claim.settled = true;
  entry.claims.delete(claim.id);
}

function ensureForClaim(entry, claim, { force = false } = {}) {
  entry.claims.set(claim.id, claim);
  const currentOp = entry.connectOp;
  if (currentOp && !currentOp.settled && currentOp.accepting) {
    return currentOp.promise;
  }
  if (!force && entry.status === 'connected' && entry.sessionId) {
    if (claimLive(claim)) {
      commitClaim(entry, claim, entry.sessionId, { sidReused: true });
      emit();
    } else {
      settleClaim(entry, claim, cancelledResult(claim));
    }
    return Promise.resolve(claim.result);
  }
  return startConnectOp(entry, { force });
}

function startConnectOp(entry, { force }) {
  const op = {
    id: ++opSeq,
    key: entry.hostKey,
    force: !!force,
    accepting: true,
    settled: false,
    gen: ++entry.gen,
    sid: null,
    promise: null,
    resolve: null,
  };
  entry.connectOp = op;
  op.promise = new Promise((resolve) => { op.resolve = resolve; });
  entry.pending = op.promise;
  serialize(op.key, () => runConnectOp(entry, op)).then(
    (outcome) => settleConnectOp(entry, op, outcome),
    (error) => settleConnectOp(entry, op, { error }),
  );
  return op.promise;
}

function settleConnectOp(entry, op, outcome = {}) {
  if (outcome?.error) {
    const message = String(outcome.error?.message || outcome.error || '连接失败');
    for (const claim of [...entry.claims.values()]) {
      if (claim.settled) continue;
      settleClaim(entry, claim, { ok: false, hostId: op.key, error: message });
    }
    if (pool().get(op.key) === entry && entry.gen === op.gen && entry.owners.size === 0) {
      entry.status = 'error';
      entry.error = message;
      entry.errorDetail = message;
      entry.sessionId = null;
      entry.latencyMs = null;
      emit();
    }
  }
  op.accepting = false;
  op.settled = true;
  if (entry.connectOp === op) {
    entry.connectOp = null;
    entry.pending = null;
  }
  if (pool().get(op.key) === entry
    && entry.gen === op.gen
    && entry.owners.size === 0
    && entry.claims.size === 0
    && !entry.connectOp
    && (entry.status === 'idle' || entry.status === 'connecting' || entry.status === 'disconnecting')) {
    clearJustConnected(entry);
    pool().delete(op.key);
    emit();
  }
  op.resolve();
}

async function runConnectOp(entry, op) {
  const key = op.key;
  const gen = op.gen;
  const current = () => pool().get(key) === entry && entry.gen === gen && entry.connectOp === op;
  const activeClaims = () => [...entry.claims.values()].filter((claim) => !claim.settled);
  const failActive = (message) => {
    for (const claim of activeClaims()) {
      if (claim.revoked) {
        entry.claims.delete(claim.id);
        continue;
      }
      settleClaim(entry, claim, { ok: false, hostId: key, error: message });
    }
  };
  const cancelStale = () => {
    for (const claim of activeClaims()) {
      if (claim.revoked) {
        entry.claims.delete(claim.id);
        continue;
      }
      settleClaim(entry, claim, {
        ok: false,
        hostId: key,
        cancelled: true,
        code: 'stale',
        error: '对话或主机范围已变更',
      });
    }
  };
  const hasLiveClaim = () => activeClaims().some((claim) => !claim.revoked && claimLive(claim));

  // 1. 没有任何仍然有效的意图时，不触碰已有连接（超时/清空后不误断别的对话）。
  if (!hasLiveClaim()) {
    cancelStale();
    return;
  }

  // 2. 先重试上次失败遗留的断开清理；仍有残留时不建新链，避免存活 SID 叠加。
  const remaining = await retryCleanupFor(key);
  if (!current()) return;
  if (remaining > 0) {
    failActive('旧连接清理失败，请稍后重试');
    entry.status = entry.owners.size > 0 ? 'error' : 'idle';
    entry.error = remaining > 0 ? '旧连接清理失败，请稍后重试' : null;
    entry.errorDetail = entry.error || '';
    if (current() && entry.owners.size === 0) entry.sessionId = null;
    emit();
    return;
  }

  // 3. 强制重连 / 失败残留场景：先等待旧连接真正断开（按旧 SID 幂等断开）。
  if (entry.sessionId) {
    const oldSid = entry.sessionId;
    clearJustConnected(entry);
    if (current()) {
      entry.status = 'disconnecting';
      emit();
    }
    const ok = await disconnectSid(key, oldSid);
    if (!current()) return;
    entry.sessionId = null;
    entry.latencyMs = null;
    if (!ok) {
      entry.status = entry.owners.size > 0 ? 'error' : 'idle';
      entry.error = '断开旧连接失败，请稍后重试';
      entry.errorDetail = entry.error;
      failActive('断开旧连接失败，请稍后重试');
      emit();
      return;
    }
    emit();
  }

  // 断开等待期间意图可能已被撤销；没有有效意图且没有历史 owners 时不再新建连接。
  if (!hasLiveClaim() && entry.owners.size === 0) {
    cancelStale();
    if (current()) {
      entry.status = 'idle';
      entry.error = null;
      entry.errorDetail = '';
    }
    emit();
    return;
  }

  // 4. 统一限流后建链；拿到槽位后再确认一次是否还需要连接。
  const sid = HEADLESS_PREFIX + crypto.randomUUID();
  op.sid = sid;
  if (current()) {
    entry.status = 'connecting';
    entry.error = null;
    entry.errorDetail = '';
    entry.latencyMs = null;
    entry.sessionId = sid;
    emit();
  }
  await acquireConnectSlot();
  let res = null;
  let err = null;
  try {
    if (!hasLiveClaim() && entry.owners.size === 0) {
      cancelStale();
      if (current()) {
        entry.status = 'idle';
        entry.sessionId = null;
        entry.error = null;
        entry.errorDetail = '';
      }
      return;
    }
    res = await api('ssh:connect', { hostId: entry.hostId, sessionId: sid });
  } catch (e) {
    err = e;
  } finally {
    releaseConnectSlot();
  }

  if (!current()) {
    if (!err && res && !res.cancelled) await disconnectSid(key, sid);
    return;
  }

  if (err || (res && res.cancelled)) {
    const message = res?.cancelled
      ? '连接已取消'
      : String(err?.message || err || '连接失败');
    const active = activeClaims();
    failActive(message);
    entry.sessionId = null;
    entry.latencyMs = null;
    if (entry.owners.size > 0 || active.filter((claim) => !claim.revoked).length > 0) {
      entry.status = 'error';
      entry.error = message;
      entry.errorDetail = message;
      emit();
    } else {
      entry.status = 'idle';
      entry.error = null;
      entry.errorDetail = '';
    }
    return;
  }

  // 5. 建链成功：提交仍然有效的意图；过期成功（无人引用）只补断自身 SID。
  for (const claim of activeClaims()) {
    if (claim.revoked) {
      entry.claims.delete(claim.id);
      continue;
    }
    if (!claimLive(claim)) {
      settleClaim(entry, claim, {
        ok: false,
        hostId: key,
        cancelled: true,
        code: 'stale',
        error: '对话或主机范围已变更',
      });
      continue;
    }
    commitClaim(entry, claim, sid);
  }
  if (entry.owners.size > 0) {
    entry.status = 'connected';
    entry.error = null;
    entry.errorDetail = '';
    entry.sessionId = sid;
    entry.latencyMs = null;
    markJustConnected(entry);
    emit();
    return;
  }
  op.accepting = false;
  clearJustConnected(entry);
  entry.status = 'idle';
  entry.error = null;
  entry.errorDetail = '';
  entry.sessionId = null;
  entry.latencyMs = null;
  emit();
  await disconnectSid(key, sid);
}

function finalizeClaim(claim, entry) {
  if (claim.result) return claim.result;
  if (claim.revoked) return cancelledResult(claim);
  return {
    ok: false,
    hostId: claim.hostKey,
    error: entry?.error || '连接失败',
  };
}

function awaitWithTimeout(wait, claim, timeoutMs, entry) {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      revokeClaim(claim, '连接超时');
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

export { beginThreadScopeChange, isThreadScopeTokenCurrent };

export async function linkHost(thread, hostKey) {
  const key = String(hostKey || '').trim();
  if (!key) return { ok: false, error: '缺少主机' };
  if (!thread || typeof thread !== 'object') return { ok: false, hostId: key, error: '缺少对话' };
  const host = hostOf(key);
  if (!host) return { ok: false, hostId: key, error: '主机不存在' };
  const ids = scopeOf(thread);
  const ownerId = ownerIdOf(thread);
  if (!ids || !ownerId) return { ok: false, hostId: key, error: '对话不可用' };
  const entry = getOrCreateEntry(key, host);
  const wantAdd = !ids.includes(key);
  if (!wantAdd && entry.status === 'connected' && entry.sessionId && !entry.connectOp) {
    entry.owners.add(ownerId);
    emit();
    return { ok: true, hostId: key, sessionId: entry.sessionId, reused: true };
  }
  const claim = newClaim({ thread, hostKey: key, ownerId, kind: 'link', wantAdd });
  const wait = ensureForClaim(entry, claim, { force: false });
  await wait;
  if (claim.result) return claim.result;
  if (claim.revoked) return cancelledResult(claim);
  return { ok: false, hostId: key, error: entry.error || '连接失败' };
}

export async function linkHosts(thread, hostKeys = []) {
  const keys = [...new Set((Array.isArray(hostKeys) ? hostKeys : []).map((k) => String(k || '').trim()).filter(Boolean))];
  if (!keys.length) return [];
  const startEpoch = epochOf(thread);
  const batchAlive = () => threadAlive(thread) && epochOf(thread) === startEpoch;
  const results = [];
  const started = new Set();
  let cursor = 0;
  const worker = async () => {
    while (cursor < keys.length) {
      if (!batchAlive()) break;
      const key = keys[cursor++];
      started.add(key);
      let res;
      try {
        res = await linkHost(thread, key);
      } catch (e) {
        res = { ok: false, hostId: key, error: String(e?.message || '连接失败') };
      }
      results.push({ hostKey: key, ...res });
    }
  };
  await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL, keys.length) }, worker));
  for (const key of keys) {
    if (!started.has(key)) {
      results.push({ hostKey: key, ok: false, cancelled: true, code: 'cancelled', error: '已取消' });
    }
  }
  return results;
}

export async function reviveLink(thread, hostKey, { force = false, timeoutMs = 0 } = {}) {
  const key = String(hostKey || '').trim();
  if (!key) return { ok: false, error: '缺少主机' };
  if (!threadAlive(thread)) return { ok: false, hostId: key, cancelled: true, error: '对话已关闭' };
  if (!liveScopeHas(thread, key)) {
    return { ok: false, hostId: key, code: 'out_of_scope', error: '主机不在当前会话允许范围' };
  }
  const host = hostOf(key);
  if (!host) return { ok: false, hostId: key, error: '主机不存在' };
  const entry = getOrCreateEntry(key, host);
  const ownerId = ownerIdOf(thread);
  if (!ownerId) return { ok: false, hostId: key, error: '对话不可用' };
  const claim = newClaim({
    thread,
    hostKey: key,
    ownerId,
    kind: 'revive',
    force: !!force,
  });
  const wait = ensureForClaim(entry, claim, { force: !!force });
  if (!(timeoutMs > 0)) {
    await wait;
    return finalizeClaim(claim, entry);
  }
  return awaitWithTimeout(wait, claim, timeoutMs, entry);
}

/// 回合预检：确保 runScope 内每台主机在「消费其连接」之前都已登记本对话 owner（真实调用路径）。
/// - 已连的健康 SID（可能由其它对话/历史恢复持有）：登记 owner，绝不重建连接；
/// - disconnected/error/idle：就地 revive 一次（共享统一限流 + 超时撤销自身意图）。
/// 历史共享范围恢复时，健康 SID 若不登记 owner，唯一持有者离开 refs 归零就会误断仍在用的连接；
/// 这里让实际发起回合的对话成为 owner，2→1→0 才成立。
export async function ensureScopeOwners(thread, hostKeys = [], { reviveTimeoutMs = 6000 } = {}) {
  const keys = [...new Set((Array.isArray(hostKeys) ? hostKeys : []).map((k) => String(k || '').trim()).filter(Boolean))];
  if (!keys.length) return [];
  const settled = await Promise.allSettled(keys.map(async (key) => {
    const host = hostOf(key);
    if (!host || host.aiAccess === 'deny' || !liveScopeHas(thread, key)) return { key, skipped: true };
    const entry = pool().get(key);
    if (entry && entry.status === 'connected' && entry.sessionId) {
      await linkHost(thread, key).catch(() => {});
      return { key, status: 'connected', reused: true };
    }
    await reviveLink(thread, key, { timeoutMs: reviveTimeoutMs }).catch(() => null);
    return { key, status: pool().get(key)?.status || 'idle' };
  }));
  return settled.map((r) => (r.status === 'fulfilled' ? r.value : { error: r.reason }));
}

async function clearOrphanEntry(key) {
  const entry = pool().get(key);
  if (!entry) {
    await retryCleanupFor(key);
    return 0;
  }
  if (entry.owners.size > 0) return 0;
  let closed = 0;
  clearJustConnected(entry);
  if (entry.sessionId) {
    const sid = entry.sessionId;
    if (!entry.connectOp && entry.status !== 'disconnecting') {
      entry.status = 'disconnecting';
      emit();
    }
    const ok = await disconnectSid(key, sid);
    entry.sessionId = null;
    entry.latencyMs = null;
    if (ok) closed = 1;
  }
  if (entry.owners.size === 0 && entry.claims.size === 0 && !entry.connectOp) {
    if (pool().get(key) === entry) pool().delete(key);
    emit();
  }
  return closed;
}

export async function unlinkHost(thread, hostKey) {
  const key = String(hostKey || '').trim();
  if (!key || !thread) return;
  const ids = scopeOf(thread);
  if (!ids) return;
  const idx = ids.indexOf(key);
  if (idx < 0) {
    revokeThreadClaims(thread, key);
    return;
  }
  ids.splice(idx, 1);
  const ownerId = ownerIdOf(thread);
  revokeThreadClaims(thread, key);
  const entry = pool().get(key);
  emit();
  if (!entry) return;
  entry.owners.delete(ownerId);
  if (entry.owners.size > 0) return;
  if (entry.sessionId && !entry.connectOp && entry.status === 'connected') {
    clearJustConnected(entry);
    entry.status = 'disconnecting';
    emit();
  }
  let closed = 0;
  await serialize(key, async () => {
    const count = await clearOrphanEntry(key);
    closed += count || 0;
  });
  return closed;
}

export async function clearThreadLinks(thread) {
  if (!thread || typeof thread !== 'object') return 0;
  const keys = Array.isArray(thread.scope) ? [...thread.scope] : [];
  if (Array.isArray(thread.scope)) thread.scope = [];
  beginThreadScopeChange(thread);
  const ownerId = ownerIdOf(thread);
  const affected = new Set(keys);
  const entries = pool();
  for (const [key, entry] of [...entries.entries()]) {
    if (entry.owners?.delete(ownerId)) affected.add(key);
  }
  for (const key of affected) {
    const entry = entries.get(key);
    if (!entry) continue;
    if (entry.owners.size === 0 && !entry.connectOp && entry.status === 'connected' && entry.sessionId) {
      clearJustConnected(entry);
      entry.status = 'disconnecting';
    }
  }
  emit();
  let closed = 0;
  await Promise.all([...affected].map(async (key) => {
    const count = await serialize(key, () => clearOrphanEntry(key));
    closed += count || 0;
  }));
  // 放弃的失败条目不留红行（owners/pending 均归零才清）。
  for (const [key, entry] of [...entries.entries()]) {
    if (entry.owners.size > 0 || entry.connectOp || entry.claims.size > 0 || entry.sessionId) continue;
    clearJustConnected(entry);
    entries.delete(key);
  }
  emit();
  return closed;
}

/// 手动/下一次操作前补清理上次失败的断开；不传 hostKey 时清所有主机。
export async function retryPendingLinkCleanups(hostKey) {
  const key = String(hostKey || '').trim();
  const keys = key ? [key] : cleanupHostKeys();
  await Promise.all(keys.map((k) => serialize(k, () => retryCleanupFor(k))));
  return cleanupSize(key || null);
}
