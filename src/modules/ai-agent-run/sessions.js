// 作用域会话解析与主机查找：只读 ai-links 连接池与 thread.scope，不持 UI 状态。
import { state } from '../core.js';
import { hostKeyOf, threadScope } from '../../shared/ai-target-state.js';
import { aiLinkSession, getLinkState, linkedSessionIds } from '../ai-links.js';

export function hostForKey(hostKey) {
  if (!hostKey) return null;
  return (state.hosts || []).find((h) => hostKeyOf(h) === hostKey) || null;
}

/// read_terminal 用：按目标主机找当前已打开的终端标签的 xterm 缓冲。
/// 纯前端读屏、零 SSH 通道共享 —— AI 的 ailink 会话本身没有 xterm，所以必须
/// 借同主机的终端标签；没有打开时返回 null，由调用方给出明确提示（不假装空屏）。
export function terminalForHost(hostKey) {
  if (!hostKey) return null;
  for (const s of state.sessions?.values?.() || []) {
    if (!s || !s.term?.buffer) continue;
    if (s.aiLink || String(s.sessionId || '').startsWith('ailink-')) continue;
    if (hostKeyOf(s.host) === hostKey) return s;
  }
  return null;
}

/// 该主机当前为什么不可用：只读 AI 连接池的状态与原因。
/// 绝不回写 host.unreachable / host.statusError —— 主机库是配置，不是连接态快照。
export function hostUnreachableReason(host, hostKey) {
  if (host && host.aiAccess === 'deny') return '主机设置为禁止 AI 访问';
  if (!hostKey) return '主机不在主机库';
  const link = getLinkState(hostKey);
  if (link.status === 'connected') return '';
  if (link.status === 'connecting') return '连接中…';
  if (link.status === 'disconnecting') return '正在断开…';
  return link.error || '未连接';
}

/// 按 hostKey 取 AI 链接会话（唯一事实源：ai-links 池）。
/// 没有任何活着的 AI 链接就是 null —— 绝不凭 hostKey 拼一个后端不存在的 sessionId。
export function connectedSessionForKey(hostKey) {
  if (!hostKey) return null;
  return aiLinkSession(hostKey);
}

/// 本对话当前可执行的会话集合（多台 scope 时返回所有已连接会话 ID）。
export function linkedSessionsFor(thread) {
  const sc = threadScope(thread, state.hosts);
  if (sc.length <= 1) return null;
  return allowedSessionIds(thread, null);
}

/// 主执行会话（工具循环用）：在 thread.scope 内取第一台已连接的会话（不再读取当前活动终端窗口）。
export function primarySessionFor(thread) {
  if (!thread) return null;
  return agentBinding(thread).session;
}

/// 后端允许执行的全部会话 id：严格限制在 thread.scope 范围内已连接的会话。
export function allowedSessionIds(thread, session) {
  const ids = new Set();
  if (session?.sessionId) ids.add(session.sessionId);
  const sc = threadScope(thread, state.hosts);
  for (const key of sc) {
    const s = connectedSessionForKey(key);
    if (s?.sessionId) ids.add(s.sessionId);
  }
  for (const id of linkedSessionIds(thread)) ids.add(id);
  return [...ids];
}

/// 线程在当前 scope 内的主机会话绑定（与当前活动标签页 state.activeId 彻底解耦）：
/// - scope 为空 → 纯对话（session: null）
/// - scope 非空 → 按 scope 顺序找第一台已连接的会话作为默认通道
export function agentBinding(thread) {
  if (!thread) return { session: null };
  const sc = threadScope(thread, state.hosts);
  if (!sc.length) {
    return { session: null, reason: '' };
  }
  for (const key of sc) {
    const s = connectedSessionForKey(key);
    if (s) return { session: s };
  }
  return {
    session: null,
    unreachableOnly: true,
    reason: sc.length === 1 ? '所选主机未连接' : '所选范围内的主机均未连接',
  };
}
