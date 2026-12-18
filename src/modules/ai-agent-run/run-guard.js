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

/// 工具执行遇到会话/链路已消失：在确认当前 run/线程/取消/实时范围仍允许后，
/// 才原位 revive 并重试一次；已移除的主机绝不因自动恢复被写回范围。
export async function recoverGoneTarget({
  target, thread, send, reviveLink, hostStillAllowed, allowedIds, syncHostIndex, demoteHost, staleResult,
}) {
  // 预检期间可能已停止/换轮/移除主机：首次 IPC 前先复核当前 run/线程/实时范围，越界则一个 IPC 都不发。
  if (!hostStillAllowed(target.hostKey)) return staleResult();
  let res = await send(target.sessionId);
  if (!res || !GONE_CODES.has(res.code)) return res;
  if (!hostStillAllowed(target.hostKey)) return staleResult();
  const revived = await reviveLink(thread, target.hostKey, { force: true }).catch(() => null);
  // revive 等待期间可能被停止/换轮/移除：写 SID/索引与重试 IPC 之前必须再复核一次，
  // 过期则不重试、不写索引、不误断共享 owner，直接按取消/越界收束。
  if (!hostStillAllowed(target.hostKey)) return staleResult();
  if (revived?.ok && revived.sessionId && revived.sessionId !== target.sessionId) {
    target.sessionId = revived.sessionId;
    if (!allowedIds.includes(revived.sessionId)) allowedIds.push(revived.sessionId);
    syncHostIndex(target.hostKey, revived.sessionId);
    res = await send(revived.sessionId);
    // 停止/换轮/线程被删/范围移除后，迟到的重试结果一律丢弃。
    if (!hostStillAllowed(target.hostKey)) return staleResult();
  }
  if (res && GONE_CODES.has(res.code) && hostStillAllowed(target.hostKey)) demoteHost(target.hostKey, res.message);
  return res;
}
