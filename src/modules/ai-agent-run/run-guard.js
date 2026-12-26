/// 让等待中的用户交互（确认卡、密码框、限时 revive）也能被「停止」打断。
export function untilAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    const onAbort = () => resolve(null);
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then((v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      () => { signal.removeEventListener('abort', onAbort); resolve(null); });
  });
}

/// 严格校验并规范化范围参数数组：入参必须为数组且每个元素均为非空字符串；
/// 非数组或包含任意非字符串/空白元素一律返回 null（fail-closed 拒绝整个数组，绝不清洗放行）。
export function normalizeScopeStrings(values) {
  if (!Array.isArray(values)) return null;
  const out = [];
  const seen = new Set();
  for (const v of values) {
    if (typeof v !== 'string') return null;
    const trimmed = v.trim();
    if (!trimmed) return null;
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

/// 生产路径入口严格校验原始 `thread.scope`（绝不先经 threadScope/normalizeScope 静默过滤）：
/// 若 `thread.scope` 已定义，则必须是数组且每个元素均为非空字符串（允许空数组 `[]` 表示纯对话）。
export function hasValidRawThreadScope(thread) {
  if (!thread || typeof thread !== 'object') return false;
  if (thread.scope === undefined) return true;
  return normalizeScopeStrings(thread.scope) !== null;
}

/// 构造发往后端 `ai:tool-exec` / `ai:rollback-edit` 的规范化范围载荷（fail-closed）：
/// 100% 强制覆盖并校验 `runScope: string[]`、`linkedSessions: string[]`、`hostKey: string`、`sessionId: string`，
/// 防止任何漏传、非数组、混合类型元素或越界字段进入后端 IPC。
export function buildScopedToolPayload(basePayload, { sessionId, hostKey, runScope, linkedSessions }) {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
  const hk = typeof hostKey === 'string' ? hostKey.trim() : '';
  const scope = normalizeScopeStrings(runScope);
  const sessions = normalizeScopeStrings(linkedSessions);
  if (!scope || !scope.length || !hk || !scope.some((k) => k.toLowerCase() === hk.toLowerCase())) {
    return {
      ok: false,
      error: {
        status: 'error',
        code: 'out_of_scope',
        message: hk
          ? `主机「${hk}」不在本轮允许的主机范围（runScope）内`
          : '当前会话未勾选任何可操作主机（runScope 为空或格式非法）',
      },
    };
  }
  if (!sid || !sessions || !sessions.length || !sessions.includes(sid)) {
    return {
      ok: false,
      error: {
        status: 'error',
        code: 'host_not_linked',
        message: '该主机不在本对话已链接的主机内',
      },
    };
  }
  return {
    ok: true,
    payload: {
      ...(basePayload && typeof basePayload === 'object' ? basePayload : {}),
      sessionId: sid,
      hostKey: hk,
      runScope: scope,
      linkedSessions: sessions,
    },
  };
}

/// 回滚前实时范围与会话归属校验：不信任旧回合快照，直接读取当前对话 live scope 与对应连接池会话；
/// 不允许在校验前把目标 sid 强行塞进 linkedSessions。支持回合结束后的合法撤销（只要对话仍存活且目标主机仍在实时范围内）。
export function resolveLiveRollbackContext({ thread, state, hostKey, hostName, getLiveScope, getLiveSession }) {
  if (!thread || thread.deleted) {
    return { ok: false, error: { status: 'error', code: 'thread_closed', message: '对话已关闭，已拒绝回滚' } };
  }
  const map = state?.aiThreads;
  if (map instanceof Map && map.size > 0 && thread.id != null && map.get(thread.id) !== thread) {
    return { ok: false, error: { status: 'error', code: 'thread_closed', message: '对话已关闭，已拒绝回滚' } };
  }
  if (!hasValidRawThreadScope(thread)) {
    return {
      ok: false,
      error: {
        status: 'error',
        code: 'out_of_scope',
        message: '当前对话的主机范围（scope）包含非法类型元素，已拒绝回滚',
      },
    };
  }
  const hk = typeof hostKey === 'string' ? hostKey.trim() : '';
  const liveScope = normalizeScopeStrings(getLiveScope());
  if (!liveScope || !liveScope.length || !hk || !liveScope.some((k) => k.toLowerCase() === hk.toLowerCase())) {
    return {
      ok: false,
      error: {
        status: 'error',
        code: 'out_of_scope',
        message: `主机「${hostName || hk || '目标主机'}」已不在当前对话允许范围内，已拒绝回滚`,
      },
    };
  }
  const liveSessions = [];
  for (const key of liveScope) {
    const s = getLiveSession(key);
    const sid = typeof s?.sessionId === 'string' ? s.sessionId.trim() : '';
    if (sid && !liveSessions.includes(sid)) liveSessions.push(sid);
  }
  const targetLive = getLiveSession(hk);
  const targetSid = typeof targetLive?.sessionId === 'string' ? targetLive.sessionId.trim() : '';
  return { ok: true, liveScope, liveSessions, sessionId: targetSid };
}

/// 执行带实时范围校验与同范围自愈重连的 edit_file 回滚（不含盲目塞入 linkedSessions）。
export async function executeLiveRollback({
  thread, state, target, written, getLiveScope, getLiveSession, invokeRollback, reviveLink, syncHostIndex,
}) {
  const checkLive = () => resolveLiveRollbackContext({
    thread, state, hostKey: target.hostKey, hostName: target.hostName, getLiveScope, getLiveSession,
  });
  const rollback = async (sidOverride = null) => {
    const live = checkLive();
    if (!live.ok) return live.error;
    const built = buildScopedToolPayload(
      { path: written.path, writtenSha: written.writtenSha },
      { sessionId: sidOverride || live.sessionId, hostKey: target.hostKey, runScope: live.liveScope, linkedSessions: live.liveSessions },
    );
    return built.ok ? invokeRollback(built.payload) : built.error;
  };
  const init = checkLive();
  if (!init.ok) return init.error;
  let deadSid = init.sessionId;
  let res = await rollback(deadSid);
  if (res && GONE_CODES.has(res.code) && checkLive().ok) {
    const refreshed = checkLive();
    if (refreshed.ok && refreshed.sessionId && refreshed.sessionId !== deadSid) {
      syncHostIndex(target.hostKey, refreshed.sessionId);
      deadSid = refreshed.sessionId;
      res = await rollback(refreshed.sessionId);
    }
    if (res && GONE_CODES.has(res.code) && checkLive().ok) {
      const revived = await reviveLink(thread, target.hostKey, { force: true }).catch(() => null);
      const afterRevive = checkLive();
      if (revived?.ok && afterRevive.ok && afterRevive.sessionId && afterRevive.sessionId !== deadSid) {
        syncHostIndex(target.hostKey, afterRevive.sessionId);
        res = await rollback(afterRevive.sessionId);
      }
    }
  }
  return res;
}

/// run 级守卫：工具循环每次重试/自动恢复前后都复核当前 run、线程存活、取消状态与实时范围。
/// 抽在独立子文件里，runner.js 只负责流程编排，保持 ≤600 行。
export function createRunGuard({ thread, agentRun, ctrl, runScope, state }) {
  const isActive = () => thread.id === state.activeThreadId;
  const runStillLive = () => {
    if (thread.agentRun !== agentRun || ctrl.signal.aborted || thread.deleted) return false;
    const map = state.aiThreads;
    if (map instanceof Map && map.size > 0 && thread.id != null && map.get(thread.id) !== thread) return false;
    return true;
  };
  const hostStillAllowed = (hostKey) => (
    runStillLive()
    && hasValidRawThreadScope(thread)
    && runScope.includes(hostKey)
    && Array.isArray(thread.scope)
    && thread.scope.includes(hostKey)
  );
  const staleResult = () => {
    if (ctrl.signal.aborted || thread.agentRun !== agentRun) {
      return { status: 'aborted', code: 'aborted', message: '本轮已取消，已丢弃迟到的工具结果' };
    }
    if (!runStillLive()) {
      return { status: 'error', code: 'thread_closed', message: '对话已关闭，已丢弃迟到的工具结果' };
    }
    return { status: 'error', code: 'host_out_of_scope', message: '主机已不在当前会话范围，已取消自动恢复' };
  };
  return { isActive, runStillLive, hostStillAllowed, staleResult };
}

const GONE_CODES = new Set(['session_gone', 'host_not_linked']);
const activeRevives = new WeakMap();

/// 同一回合内多路并发只读工具同时命中同一个失效 SID 时，合并为一次 force revive，
/// 避免连环断开刚建好的新连接（5 并发工具共享同一次重连并全部在 newSid 上重试成功）。
function coalescedRevive(thread, hostKey, deadSid, reviveLink) {
  const scopeObj = thread?.agentRun || thread;
  if (!scopeObj || typeof scopeObj !== 'object') {
    return reviveLink(thread, hostKey, { force: true }).catch(() => null);
  }
  let map = activeRevives.get(scopeObj);
  if (!map) {
    map = new Map();
    activeRevives.set(scopeObj, map);
  }
  const key = `${String(hostKey || '').toLowerCase()}::${deadSid || ''}`;
  const existing = map.get(key);
  if (existing) return existing;
  const promise = Promise.resolve()
    .then(() => reviveLink(thread, hostKey, { force: true }))
    .catch(() => null)
    .finally(() => {
      if (map.get(key) === promise) map.delete(key);
    });
  map.set(key, promise);
  return promise;
}

/// 工具执行遇到会话/链路已消失：在确认当前 run/线程/取消/实时范围仍允许后，
/// 先采纳池里已恢复的新 SID；若仍无新 SID（或新 SID 也失效），才原位 revive 并重试一次；
/// 已移除的主机绝不因自动恢复被写回范围。
export async function recoverGoneTarget({
  target, thread, send, reviveLink, getLiveSessionId, hostStillAllowed, allowedIds, syncHostIndex, demoteHost, staleResult,
}) {
  // 预检期间可能已停止/换轮/移除主机：首次 IPC 前先复核当前 run/线程/实时范围，越界则一个 IPC 都不发。
  if (!hostStillAllowed(target.hostKey)) return staleResult();
  let currentDeadSid = target.sessionId;
  let res = await send(currentDeadSid);
  if (!res || !GONE_CODES.has(res.code)) return res;
  if (!hostStillAllowed(target.hostKey)) return staleResult();

  const adopt = (sid) => {
    target.sessionId = sid;
    if (!allowedIds.includes(sid)) allowedIds.push(sid);
    syncHostIndex(target.hostKey, sid);
  };

  // 同主机若已被并发工具或外部恢复成新 SID，直接采纳重试，不再发起第二次 force revive。
  const liveSid = getLiveSessionId?.(target.hostKey) || null;
  if (liveSid && liveSid !== currentDeadSid) {
    adopt(liveSid);
    currentDeadSid = liveSid;
    res = await send(liveSid);
    if (!hostStillAllowed(target.hostKey)) return staleResult();
    if (!res || !GONE_CODES.has(res.code)) return res;
  }

  const revived = await coalescedRevive(thread, target.hostKey, currentDeadSid, reviveLink);
  // revive 等待期间可能被停止/换轮/移除：写 SID/索引与重试 IPC 之前必须再复核一次，
  // 过期则不重试、不写索引、不误断共享 owner，直接按取消/越界收束。
  if (!hostStillAllowed(target.hostKey)) return staleResult();
  if (revived?.ok && revived.sessionId && revived.sessionId !== currentDeadSid) {
    adopt(revived.sessionId);
    res = await send(revived.sessionId);
    // 停止/换轮/线程被删/范围移除后，迟到的重试结果一律丢弃。
    if (!hostStillAllowed(target.hostKey)) return staleResult();
  }
  if (res && GONE_CODES.has(res.code) && hostStillAllowed(target.hostKey)) demoteHost(target.hostKey, res.message);
  return res;
}
