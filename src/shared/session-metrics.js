/// 判定一条 ssh:metrics 是否归属当前存活且同代的会话:
/// - 会话不存在(已关闭)或已手动断开 → 拒绝;
/// - 事件带 connectionEpoch 且与会话当前 connectionEpoch 不一致 → 拒绝(同 ID 重连旧代迟到事件);
/// - 会话已断开/报错/退出 → 拒绝;
/// - 连接中(connecting)仅放行携带当前精确 connectionEpoch 的首帧(防新代首帧早于 ssh:status 到达被误丢)。
export function canAcceptSessionMetrics(session, m) {
  if (!session || !m || session.manualDisconnect) return false;
  const expectedEpoch = session.connectionEpoch;
  const hasEventEpoch = m.connectionEpoch != null;
  if (hasEventEpoch && expectedEpoch != null && m.connectionEpoch !== expectedEpoch) return false;
  if (session.status == null) return true;
  if (session.status === 'connected') return true;
  return session.status === 'connecting'
    && hasEventEpoch
    && expectedEpoch != null
    && m.connectionEpoch === expectedEpoch;
}
