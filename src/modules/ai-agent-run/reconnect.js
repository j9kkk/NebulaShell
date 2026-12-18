/// 单台主机的「重连」语义：
/// - 已在范围内：reviveLink 原位重连（绝不改 scope）；
/// - 不在范围内：只有用户显式选择（菜单重连/新增）才 linkHost 并首次入范围；
/// 自动恢复（runner）永远只走 reviveLink，不经过这里补写范围。
export function makeReconnect({
  threadScope, state, linkHost, reviveLink, resetScopeGuards,
  syncAfterScopeChange, redrawTargetMenu, toast, hostLabelOf, hostForKey,
}) {
  const outOfScope = async (t, hostKey) => {
    const res = await linkHost(t, hostKey).catch((e) => ({ ok: false, error: String(e?.message || '连接失败') }));
    const ok = !!res?.ok;
    if (ok) {
      if (!res.reused) resetScopeGuards(t);
      syncAfterScopeChange(t, { focusHostId: hostKey });
    } else {
      redrawTargetMenu({ focusHostId: hostKey });
      toast(`${hostLabelOf(hostForKey(hostKey)) || hostKey} 重连失败：${res?.error || '连接失败'}`, 'error');
    }
    return ok;
  };
  return async (t, hostKey) => {
    if (!threadScope(t, state.hosts).includes(hostKey)) return outOfScope(t, hostKey);
    const res = await reviveLink(t, hostKey, { force: true }).catch(() => null);
    const ok = !!res?.ok;
    if (ok) {
      if (res?.added) resetScopeGuards(t);
      syncAfterScopeChange(t, { focusHostId: hostKey });
    } else {
      redrawTargetMenu({ focusHostId: hostKey });
      toast(`${hostLabelOf(hostForKey(hostKey)) || hostKey} 重连失败：${res?.error || '连接失败'}`, 'error');
    }
    return ok;
  };
}
