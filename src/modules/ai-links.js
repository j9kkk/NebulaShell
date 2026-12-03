// AI 主机连接池 —— AI 连接态的唯一事实源。
//
// 两层结构，分别解决两个问题：
//   1. 连接池 state.aiLinks(Map<hostKey, entry>) —— 应用级。同一台主机只连一次，
//      跨对话/标签共享同一条 ailink- 会话，避免为每个对话重复建链。
//   2. 对话的目标集合 thread.scope —— 对话级。一个对话“允许操作哪几台主机”是它
//      自己的状态；池条目带 refs（被几个对话引用），归零才真正断开。
//
// 与终端标签彻底解耦：AI 勾选任何主机都通过 ssh:connect 建独立 ailink- 会话
// （后端 SessionKind::AiLink 走无 PTY 轻量通道），不读终端会话表、不复用
// 终端连接，关终端标签也不会影响任何 AI 连接。AI 连接态只从这里问：
//   getLinkState(hostKey)         单机状态（idle/connecting/connected/error/disconnected）
//   linksForThread(thread)        本对话范围内的链接快照（顺序跟 scope）
//   connectedAiHostKeys()         全应用已连接的 AI 主机
//   connectedAiSessionForKey(key) 该主机当前的 ailink 会话 id
//
// 单飞去重：同一台主机的并发连接（连点、目录全选 + 单点）共用 entry.pending，
// 只发一次 ssh:connect；并发调用者 await 同一个 Promise，而不是因 status 不是
// 'connected' 就报失败。
//
// 断链保范围（用户拍板）：后端 ssh:status 推掉线时只把条目标成 disconnected，
// 绝不从 thread.scope 摘主机 —— 恢复靠 3 处就地重连（弹框行 / 胶囊 / 对话流提示条）。
import { api, state } from './core.js';
import { hostKeyOf, hostLabelOf } from '../shared/ai-target-state.js';

const MAX_PARALLEL = 5;
/// 按需探测节流：弹框反复开合不该每次都打一轮 ssh:probeLatency。
export const PROBE_MIN_INTERVAL_MS = 3000;
export const HEADLESS_PREFIX = 'ailink-';
/// 刚连上的原位回执时长：行内先绿字「已连接」，1.5s 后退回延迟读数。
export const JUST_CONNECTED_MS = 1500;

/// 状态枚举。disconnected 是「曾经连上、中途断链」——它和 error 的区别是仍留在
/// thread.scope 里等重连，而 error（首次建连/重连失败）从不写入范围。
export const LINK_STATES = ['idle', 'connecting', 'connected', 'disconnecting', 'error', 'disconnected'];

let onChange = () => {};
/// 由 entry 在接线时注入：连接态任何变化后刷新底栏 / 弹框 / 胶囊。
export function setLinksChangeHandler(fn) {
  onChange = typeof fn === 'function' ? fn : () => {};
}

function pool() {
  if (!(state.aiLinks instanceof Map)) state.aiLinks = new Map();
  return state.aiLinks;
}

function threadIds(thread) {
  if (!thread) return [];
  if (!Array.isArray(thread.scope)) thread.scope = [];
  return thread.scope;
}

function emit() {
  try { onChange(); } catch { /* 界面刷新失败不应影响链接本身 */ }
}

function hostOf(hostKey) {
  const key = String(hostKey || '').trim();
  if (!key) return null;
  return (state.hosts || []).find((h) => h && (h.id === key || hostKeyOf(h) === key)) || null;
}

function labelOf(host, key) {
  return (host && (hostLabelOf(host) || host.host || host.name)) || key;
}

/// 池条目 → 对外快照。界面/工具循环只消费这个形状，不碰内部定时器与 Promise。
function publicEntry(entry) {
  if (!entry) return null;
  return {
    hostKey: entry.hostKey,
    hostId: entry.hostId,
    hostName: entry.hostName,
    status: entry.status,
    error: entry.error || null,
    sessionId: entry.status === 'connected' ? entry.sessionId : null,
    refs: entry.refs || 0,
    latencyMs: entry.status === 'connected' ? (entry.latencyMs ?? null) : null,
    justConnected: entry.status === 'connected' && entry.justConnectedUntil > Date.now(),
  };
}

function idleState(hostKey) {
  return {
    hostKey: String(hostKey || ''),
    hostId: String(hostKey || ''),
    hostName: '',
    status: 'idle',
    error: null,
    sessionId: null,
    refs: 0,
    latencyMs: null,
    justConnected: false,
  };
}

/// 单机连接态。池里没有条目 = idle（从未连 / 已断开且引用归零）。
export function getLinkState(hostKey) {
  const key = String(hostKey || '').trim();
  if (!key) return idleState('');
  return publicEntry(pool().get(key)) || idleState(key);
}

/// 本对话范围内的链接快照（顺序跟 thread.scope）。
/// 池里暂时没有条目的 key（例如刚恢复的历史对话还没按需补连）按 idle 返回，
/// 保证界面拿到的台数与本会话范围一致。
export function linksForThread(thread) {
  const p = pool();
  return threadIds(thread).map((key) => publicEntry(p.get(key)) || { ...idleState(key), hostKey: key, hostId: key });
}

export function linkCountFor(thread) {
  return threadIds(thread).length;
}

/// 本对话当前可执行的全部会话 id（ai:tool-exec 的 linkedSessions 白名单）。
export function linkedSessionIds(thread) {
  const ids = new Set();
  for (const link of linksForThread(thread)) {
    if (link.status === 'connected' && link.sessionId) ids.add(link.sessionId);
  }
  return [...ids];
}

/// 全应用已连接的 AI 主机 key（连接池口径，与终端会话无关）。
export function connectedAiHostKeys() {
  return [...pool().values()].filter((e) => e.status === 'connected').map((e) => e.hostKey);
}

/// 某主机当前的 ailink 会话 id；未连接返回 null。
export function connectedAiSessionForKey(hostKey) {
  const entry = pool().get(String(hostKey || '').trim());
  return entry && entry.status === 'connected' ? entry.sessionId : null;
}

/// 供工具循环复用的会话形状（ai-agent-run 的 connectedSessionForKey）。
export function aiLinkSession(hostKey) {
  const key = String(hostKey || '').trim();
  const entry = pool().get(key);
  if (!entry || entry.status !== 'connected' || !entry.sessionId) return null;
  return {
    sessionId: entry.sessionId,
    status: 'connected',
    aiLink: true,
    host: hostOf(key) || { id: key, name: entry.hostName || key },
  };
}

function clearJustConnected(entry) {
  if (entry.jcTimer) {
    clearTimeout(entry.jcTimer);
    entry.jcTimer = null;
  }
  entry.justConnectedUntil = 0;
}

/// 建链（单飞）：写 entry.pending，成功后 connected + 1.5s 原位回执，
/// 失败保留 error 原因供行内「重连」。
function startConnect(entry) {
  clearJustConnected(entry);
  const sid = HEADLESS_PREFIX + crypto.randomUUID();
  entry.status = 'connecting';
  entry.error = null;
  entry.errorDetail = '';
  entry.latencyMs = null;
  entry.sessionId = sid;
  // 先把「连接中」推出去：点击后立刻有反馈，而不是等 IPC 回来。
  emit();

  const p = Promise.resolve()
    .then(() => api('ssh:connect', { hostId: entry.hostId, sessionId: sid }))
    .then((res) => {
      // 期间条目被移出池 / 被新的连接顶替：这一代结果作废。
      if (pool().get(entry.hostKey) !== entry || entry.sessionId !== sid) return entry;
      if (res && res.cancelled) {
        entry.status = 'error';
        entry.error = '连接已取消';
        entry.errorDetail = '连接已取消';
        entry.sessionId = null;
      } else {
        entry.status = 'connected';
        entry.error = null;
        entry.justConnectedUntil = Date.now() + JUST_CONNECTED_MS;
        entry.jcTimer = setTimeout(() => {
          entry.jcTimer = null;
          entry.justConnectedUntil = 0;
          if (pool().get(entry.hostKey) === entry) emit();
        }, JUST_CONNECTED_MS);
      }
      return entry;
    })
    .catch((e) => {
      if (pool().get(entry.hostKey) === entry && entry.sessionId === sid) {
        entry.status = 'error';
        entry.error = String(e?.message || '连接失败');
        entry.errorDetail = entry.error;
        entry.sessionId = null;
        api('ssh:disconnect', { sessionId: sid }).catch(() => {});
      }
      return entry;
    })
    .finally(() => {
      if (entry.pending === p) entry.pending = null;
      if (pool().get(entry.hostKey) === entry) emit();
    });
  entry.pending = p;
  return p;
}

/// 确保某主机在池里有可用链接（必要时建链）。单飞：并发调用共用 entry.pending。
/// force=true 时不信任任何现存会话（后端已判死的会话，“池里写着 connected”
/// 本身就是要丢掉的信息）。
async function ensureEntry(hostKey, { force = false } = {}) {
  const key = String(hostKey || '').trim();
  const host = hostOf(key);
  if (!host) return { error: '主机不存在' };
  const p = pool();
  let entry = p.get(key);

  if (force && entry) {
    const sid = entry.sessionId;
    clearJustConnected(entry);
    p.delete(key);
    if (sid && entry.status !== 'disconnecting') api('ssh:disconnect', { sessionId: sid }).catch(() => {});
    entry = null;
  }

  if (entry && entry.status === 'connected' && entry.sessionId) return { entry };
  if (entry && entry.pending) {
    await entry.pending.catch(() => {});
    entry = p.get(key);
    if (entry && entry.status === 'connected' && entry.sessionId) return { entry };
    if (entry) return { entry };
  }

  if (!entry) {
    entry = {
      hostKey: key,
      hostId: host.id,
      hostName: labelOf(host, key),
      refs: 0,
      status: 'idle',
      error: null,
      errorDetail: '',
      sessionId: null,
      latencyMs: null,
      justConnectedUntil: 0,
      jcTimer: null,
      pending: null,
      lastProbeAt: 0,
    };
    p.set(key, entry);
  }
  entry.hostId = host.id;
  entry.hostName = labelOf(host, key);
  await startConnect(entry).catch(() => {});
  return { entry: p.get(key) };
}

/// 对话链接一台主机。成功才写进 thread.scope；失败保留池里的 error 条目
/// 供弹框行内展示原因与「重连」，绝不半途写入范围。
export async function linkHost(thread, hostKey) {
  const key = String(hostKey || '').trim();
  if (!key) return { ok: false, error: '缺少主机' };
  const ids = threadIds(thread);
  if (ids.includes(key)) return { ok: true, reused: true };

  const { entry, error } = await ensureEntry(key);
  if (!entry || entry.status !== 'connected') {
    emit();
    return { ok: false, hostId: key, error: entry?.error || error || '连接失败' };
  }
  // 单飞期间同一个 thread 可能又调了一次 linkHost：await 之后必须再看一眼范围，
  // 否则 t.scope 会写成 ['h1','h1'] 且 refs 多计一次，unlinkHost 永远归不了零。
  if (ids.includes(key)) return { ok: true, reused: true, sessionId: entry.sessionId };
  entry.refs = (entry.refs || 0) + 1;
  ids.push(key);
  emit();
  return { ok: true, hostId: key, sessionId: entry.sessionId };
}

/// 批量链接（目录全连 / 搜索结果全连），并发上限 MAX_PARALLEL。逐台各自成败。
export async function linkHosts(thread, hostKeys = []) {
  const keys = [...new Set(hostKeys.filter(Boolean))];
  const results = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < keys.length) {
      const key = keys[cursor++];
      results.push({ hostKey: key, ...(await linkHost(thread, key)) });
    }
  };
  await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL, keys.length) }, worker));
  return results;
}

/// 让一台本来就在 scope 里的主机重新接上（行内「重连」、胶囊 ↻、回合自愈都走这里）。
/// 不写 thread.scope —— 主机已经在范围内，这里只负责把池里的会话接上并保住引用。
export async function reviveLink(thread, hostKey, { force = false } = {}) {
  const key = String(hostKey || '').trim();
  if (!key) return { ok: false, error: '缺少主机' };
  const p = pool();
  const ids = threadIds(thread);
  const inScope = ids.includes(key);
  const prevRefs = p.get(key)?.refs || (inScope ? 1 : 0);
  const live = p.get(key);
  // 健康连接直接返回，别为了「探活」把好链接重建一遍。
  if (!force && live && live.status === 'connected' && live.sessionId) {
    return { ok: true, hostId: key, sessionId: live.sessionId, reused: true };
  }
  // 「重连」是这台主机在这个对话里的语义，不只是探活：不在范围的（首连就失败过的
  // error 行、用户点胶囊里的 ↻）必须顺带进入范围，否则会留下 refs=0 的孤儿连接 ——
  // 行变绿了，底栏还是「未选主机」，发消息也用不上。
  if (force && !inScope) {
    const added = await linkHost(thread, key);
    return added.ok ? { ok: true, hostId: key, sessionId: added.sessionId, added: true } : added;
  }
  const { entry, error } = await ensureEntry(key, { force });
  if (!entry || entry.status !== 'connected') {
    emit();
    return { ok: false, hostId: key, error: entry?.error || error || '重连失败' };
  }
  // 引用：范围内主机在断开时引用没减，这里保持原值。
  entry.refs = Math.max(entry.refs || 0, prevRefs || 0);
  emit();
  return { ok: true, hostId: key, sessionId: entry.sessionId };
}

/// 真正断开一条池条目（引用归零后调用）。先标 disconnecting 让界面显示「断开中…」，
/// 结束后摘条目；失败也只回到 idle，不留半断开态。
async function disconnectEntry(entry) {
  const p = pool();
  if (p.get(entry.hostKey) !== entry) return;
  const sid = entry.sessionId;
  clearJustConnected(entry);
  entry.status = 'disconnecting';
  emit();
  const p2 = (async () => {
    if (sid) {
      try { await api('ssh:disconnect', { sessionId: sid }); } catch { /* 已断开 */ }
    }
    if (p.get(entry.hostKey) === entry) p.delete(entry.hostKey);
  })();
  entry.pending = p2;
  await p2.catch(() => {});
  if (entry.pending === p2) entry.pending = null;
  emit();
}

/// 解除一台主机的链接：先从本对话范围摘掉（断开期间不再往它上面发命令），
/// 引用归零才真正断开。
export async function unlinkHost(thread, hostKey) {
  const key = String(hostKey || '').trim();
  const ids = threadIds(thread);
  const idx = ids.indexOf(key);
  if (idx < 0) return;
  ids.splice(idx, 1);
  emit();
  const entry = pool().get(key);
  if (!entry) return;
  entry.refs = Math.max(0, (entry.refs || 0) - 1);
  if (entry.refs > 0) return;
  await disconnectEntry(entry);
}

/// 清空某个对话的全部链接（关闭对话 / maxThreads 淘汰 / 应用退出）。
/// 顺带清掉没被任何对话引用的失败条目，避免弹框里长期挂着早已放弃的红行。
export async function clearThreadLinks(thread) {
  if (!thread) return 0;
  const keys = [...threadIds(thread)];
  if (Array.isArray(thread.scope)) thread.scope = [];
  let closed = 0;
  const p = pool();
  await Promise.all(keys.map(async (key) => {
    const entry = p.get(key);
    if (!entry) return;
    entry.refs = Math.max(0, (entry.refs || 0) - 1);
    if (entry.refs) return;
    const sid = entry.sessionId;
    clearJustConnected(entry);
    p.delete(key);
    if (sid) {
      closed++;
      await api('ssh:disconnect', { sessionId: sid }).catch(() => {});
    }
  }));
  for (const [key, entry] of [...p.entries()]) {
    if ((entry.refs || 0) > 0 || entry.pending) continue;
    if (entry.status === 'error') p.delete(key);
  }
  emit();
  return closed;
}

/// 后端 ssh:status 的 reason 是机器码（network / timeout / closed…），
/// 直接塞进主机行会读成英文单词；映射成用户能读懂的一句中文，未知码保留原文。
const DROP_REASON_TEXT = {
  network: '网络中断',
  timeout: '连接超时',
  closed: '连接被关闭',
  eof: '连接被对端关闭',
  reset: '连接被重置',
};
function dropReasonText(reason) {
  const raw = String(reason || '').trim();
  if (!raw) return '';
  return DROP_REASON_TEXT[raw.toLowerCase()] || raw;
}

/// 后端 ssh:status 掉线：只标 disconnected，保留范围与引用（等 3 处就地重连）。
/// 返回 true 表示这条事件属于 AI 连接池（调用方不要再当终端会话处理）。
export function handleLinkSessionStatus({ sessionId, state: status, error } = {}) {
  if (!sessionId || !String(sessionId).startsWith(HEADLESS_PREFIX)) return false;
  const reason = dropReasonText(error);
  let hit = false;
  for (const entry of pool().values()) {
    if (entry.sessionId !== sessionId) continue;
    hit = true;
    if (status === 'connected') {
      if (entry.status !== 'connected') {
        entry.status = 'connected';
        entry.error = null;
        entry.errorDetail = '';
        entry.justConnectedUntil = Date.now() + JUST_CONNECTED_MS;
        if (entry.jcTimer) clearTimeout(entry.jcTimer);
        entry.jcTimer = setTimeout(() => {
          entry.jcTimer = null;
          entry.justConnectedUntil = 0;
          if (pool().get(entry.hostKey) === entry) emit();
        }, JUST_CONNECTED_MS);
      }
    } else if (status === 'connecting') {
      entry.status = 'connecting';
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
      entry.errorDetail = entry.error;
      entry.latencyMs = null;
      entry.sessionId = null;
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
    api('ssh:probeLatency', { sessionId: entry.sessionId })
      .then((res) => {
        if (res && Number.isFinite(Number(res.latencyMs))) {
          setLinkLatency({ sessionId: entry.sessionId, latencyMs: Number(res.latencyMs) });
        }
      })
      .catch(() => { /* 探测失败保留旧读数 */ });
  }
  return due.length;
}
