import { AI_DOM_LIMIT, AI_HISTORY_LIMIT } from './config.js';
import { releaseConfirmAnchor, syncConfirmAnchorForActiveThread } from './confirm-anchor.js';
import { ensureLiveSteps, refreshLiveSteps } from './live-steps.js';
import { markTurnNode, paintTurnMeta } from './turn-dom.js';
import { aiBridge } from './bridge.js';
import { $, api, state, toast } from '../core.js';
import { clearThreadLinks } from '../ai-links.js';
import { hydrateThread, pushThreadEntry, snapshotThread, threadEntriesOf } from '../../shared/ai-thread-store.js';


export let threadSeq = 0;
/// 仅供 thread-ui 生成新线程 id：跨模块不能直接 ++ 导入的 live binding。
export function nextThreadSeq() { return ++threadSeq; }


export function activeAiThread() {
  if (!state.aiThreads) return null;
  return state.activeThreadId ? state.aiThreads.get(state.activeThreadId) : null;
}


/// 线程忙：有流式请求，或工具回合进行中（执行命令、等确认时没有流式请求）。
export function threadBusy(th) {
  return !!(th && (th.req || th.agentRun));
}


export function trimAiHistory(targetThread) {
  const th = targetThread || activeAiThread();
  if (!th || !th.history) return;
  const agentic = th.history.some((m) => m.role === 'tool' || m.toolCalls);
  if (!agentic) {
    if (th.history.length > AI_HISTORY_LIMIT) th.history = th.history.slice(-AI_HISTORY_LIMIT);
    return;
  }
  // 含工具往返的历史按回合裁：从用户消息处切，工具调用与结果不能拆开；
  // 当前回合再长也整段保留（发请求时另有按体积的压缩）。
  const limit = AI_HISTORY_LIMIT * 3;
  if (th.history.length <= limit) return;
  let start = th.history.length - limit;
  while (start < th.history.length && th.history[start].role !== 'user') start++;
  if (start >= th.history.length) start = th.history.findLastIndex((m) => m.role === 'user');
  if (start > 0) th.history = th.history.slice(start);
}


/// 工具步骤、确认卡等非气泡元素挂到指定线程的消息列表（后台线程也挂到自己那里）。
/// 有活动助手回合（thread.turnGroupEl）时统一收进 .ai-turn-group：
/// 过程视窗、中间说明、通知与结论都按时间顺序落在这一个回合容器里，不再散落到信息流。
export function appendToThreadView(thread, el) {
  const container = aiBridge.ensureThreadContainer(thread) || $('#ai-messages');
  markTurnNode(thread, el);
  const group = thread?.turnGroupEl?.parentNode ? thread.turnGroupEl : null;
  const isUser = el?.classList?.contains('ai-msg') && el.classList.contains('user');
  const isGroup = el?.classList?.contains('ai-turn-group');
  const isStep = el?.classList?.contains('ai-step');
  const isNote = el?.classList?.contains('ai-live-note');
  if (group && isStep && !isGroup) {
    // 直接调用 appendToThreadView 挂步骤（兼容路径）：同样并入单时间线，不散落信息流
    const root = ensureLiveSteps(thread);
    markTurnNode(thread, el);
    root.__list.appendChild(el);
    if (group.dataset.hasTools !== 'true') {
      group.dataset.hasTools = 'true';
      paintTurnMeta(group);
    }
    refreshLiveSteps(thread);
    if (thread?.id === state.activeThreadId) aiBridge.aiStickScroll();
    return;
  }
  if (group && isNote && !isGroup) {
    const root = ensureLiveSteps(thread);
    markTurnNode(thread, el);
    root.__list.appendChild(el);
    refreshLiveSteps(thread);
    if (thread?.id === state.activeThreadId) aiBridge.aiStickScroll();
    return;
  }
  if (group && !isUser && !isGroup && !isStep && !isNote
    && !el?.classList?.contains('ai-live-steps')) {
    group.appendChild(el);
  } else {
    container.appendChild(el);
  }
  while (container.children.length > AI_DOM_LIMIT) container.removeChild(container.firstChild);
  if (thread?.id === state.activeThreadId) aiBridge.aiStickScroll();
}


export function deriveThreadTitle(text) {
  const clean = String(text || '').replace(/[\r\n\t]+/g, ' ').replace(/^[#\s*`>-]+/, '').trim();
  if (!clean) return '新对话';
  const chars = Array.from(clean);
  return chars.length > 18 ? chars.slice(0, 18).join('') + '…' : clean;
}


export const detachedRequests = new Map();


export function discardHolder(h) {
  if (!h) return;
  h.cancelled = true;
  h.discarded = true;
  clearTimeout(h.idleTimer);
  if (h.raf) { cancelAnimationFrame(h.raf); h.raf = 0; }
  if (h.thinkRaf) { cancelAnimationFrame(h.thinkRaf); h.thinkRaf = 0; }
  api('ai:abort', { requestId: h.id }).catch(() => {});
  h.resolve({ ok: true, aborted: true, text: h.acc });
}


// ── 双轨持久化（D1-6）──────────────────────────────────────────────────────
// history → 只给 LLM / 压缩用；entries → 完整 UI 时间线（消息、思考、工具摘要、chip）。
// 落盘走 Rust `ai:threadsSave`（独立 ai-threads.json，原子写 + 落盘前 redact）。
// 前端只做「脏集合 + 短去抖」：Rust 那边已有 2s 去抖，这里再快一点是为了
// 切会话/关抽屉时立刻看到写盘结果，而不是等两个窗口叠加。
const threadPersist = {
  queued: false,
  ids: new Set(),
  lastErrorMsg: '',
  lastErrorAt: 0,
};

const deletingThreadCounts = new Map();
let threadPersistQueue = Promise.resolve();

/// 统一串行持久化队列：保存（ai:threadsSave）与删除（ai:threadsDelete）共用同一 FIFO 队列，
/// 彻底杜绝「删除在途时并发自动保存把已删对话重新写回磁盘」及并发删除竞态。
function enqueueThreadPersistOp(task) {
  const run = () => Promise.resolve().then(task);
  const next = threadPersistQueue.then(run, run);
  threadPersistQueue = next.catch(() => {});
  return next;
}

export function isThreadDeleting(id) {
  return !!id && (deletingThreadCounts.get(id) || 0) > 0;
}

/// 标记目标对话正在删除（引用计数）；不提前清除 threadPersist.ids，
/// 仅在后端确认删除成功后由 persistThreadsDelete 清理，避免删除被拒时丢失待保存脏标记。
export function markThreadsDeleting(ids) {
  const list = (Array.isArray(ids) ? ids : [ids]).filter(Boolean);
  for (const id of list) {
    deletingThreadCounts.set(id, (deletingThreadCounts.get(id) || 0) + 1);
  }
  return () => {
    for (const id of list) {
      const next = (deletingThreadCounts.get(id) || 0) - 1;
      if (next > 0) deletingThreadCounts.set(id, next);
      else deletingThreadCounts.delete(id);
    }
  };
}

/// 仅纯 Web 预览没有 desktop IPC 时（window.nebula 未挂载触发的 TypeError）静默回落内存态；
/// 真实桌面后端返回的配置损坏保护态 / 写盘失败等错误必须清晰提示给用户。
function isPreviewWithoutIpc(err) {
  if (!err) return true;
  const isTypeErr = err instanceof TypeError || err?.name === 'TypeError';
  return isTypeErr && /nebula|invoke/i.test(String(err.message || ''));
}

function reportThreadPersistError(prefix, err) {
  if (isPreviewWithoutIpc(err)) return;
  const reason = String(err?.message || '未知错误').trim() || '未知错误';
  const now = Date.now();
  if (reason === threadPersist.lastErrorMsg && now - threadPersist.lastErrorAt < 4000) return;
  threadPersist.lastErrorMsg = reason;
  threadPersist.lastErrorAt = now;
  toast(`${prefix}：${reason}`, 'error');
}


/// 标记某条会话需要落盘（同一条重复标记只写一次）。
/// 用微任务合并同一轮的多次标记，不占用定时器 —— 磁盘侧的 2s 去抖在 Rust 那边，
/// 前端再叠一层 setTimeout 只会让「切会话后内容还是旧的」更容易被看到。
export function scheduleThreadPersist(thread) {
  if (!thread?.id) return;
  threadPersist.ids.add(thread.id);
  if (threadPersist.queued) return;
  threadPersist.queued = true;
  const run = () => {
    threadPersist.queued = false;
    flushThreadPersist();
  };
  if (typeof queueMicrotask === 'function') queueMicrotask(run);
  else Promise.resolve().then(run);
}


/// 立刻把脏会话写下去（切会话 / 关抽屉 / 退出前调用）。
/// 经统一串行持久化队列执行：若目标会话已处于删除中或已被确认删除，直接跳过绝不写回磁盘。
export function flushThreadPersist() {
  return enqueueThreadPersistOp(async () => {
    const ids = [...threadPersist.ids];
    threadPersist.ids.clear();
    for (const id of ids) {
      if (isThreadDeleting(id)) {
        // 删除在途期间暂跳过写盘，但保留脏标记：若删除确认成功由 persistThreadsDelete 清除；
        // 若删除被拒，保留的脏标记可在下次 flush 正常落盘。
        if (state.aiThreads?.has(id)) threadPersist.ids.add(id);
        continue;
      }
      const th = state.aiThreads?.get(id);
      if (!th) continue;
      try {
        const res = await api('ai:threadsSave', { thread: snapshotThread(th) });
        threadPersist.lastErrorMsg = '';
        // 上限淘汰：磁盘已经不认这条会话了，内存也必须同步，否则重启后它又冒出来。
        const evicted = Array.isArray(res?.evicted) ? res.evicted : [];
        for (const evictedId of evicted) {
          const victim = state.aiThreads?.get(evictedId);
          if (!victim) continue;
          // 对话被淘汰 = 它对这些主机的引用消失，必须回收 ailink 连接，
          // 否则池里留下一个没有主人、也永远不会被断开的后台会话。
          clearThreadLinks(victim);
          releaseConfirmAnchor(evictedId);
          victim.pendingConfirm = false;
          victim.containerEl?.remove?.();
          state.aiThreads.delete(evictedId);
          if (state.activeThreadId === evictedId) {
            const next = [...state.aiThreads.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
            if (next) aiBridge.switchAiThread(next.id);
          }
        }
        if (evicted.length) aiBridge.refreshThreadUi();
      } catch (e) {
        // 落盘失败（如 ai-threads.json 损坏保护态或磁盘错误）绝不破坏内存会话，
        // 只要该会话仍在 state.aiThreads 中即把失败的 id 重新合回 dirty 集合（即使此时有删除在队列中：
        // 若后续删除成功由 persistThreadsDelete 清除；若删除亦被拒则下次 flush 仍会重新落盘）。
        if (!isPreviewWithoutIpc(e) && state.aiThreads?.has(id)) {
          threadPersist.ids.add(id);
        }
        reportThreadPersistError('保存 AI 对话失败', e);
      }
    }
  });
}


/// 串行化全部对话删除（单删 / 软删 / 批量删 / 超限淘汰共用）：
/// 与 flushThreadPersist 共用同一条串行持久化队列；入队即标记 deletingThreadIds 并从待保存集剔除，
/// 每步轮到执行时基于最新内存对话集合校验，等后端 `ai:threadsDelete` 确认后再提交本地移除。
export function enqueueThreadDelete(task, targetIds = []) {
  const release = markThreadsDeleting(targetIds);
  return enqueueThreadPersistOp(async () => {
    try {
      return await task();
    } finally {
      release();
    }
  });
}


/// 会话被删除时同步磁盘（单条 / 批量共用）。
/// 返回是否可安全提交本地移除：后端确认成功（或纯 Web 预览无 IPC）返回 true；
/// 保护态/磁盘拒绝写入时弹错并返回 false，调用方不得移除本地会话。
export async function persistThreadsDelete(ids) {
  const list = (Array.isArray(ids) ? ids : [ids]).filter(Boolean);
  if (!list.length) return true;
  try {
    await api('ai:threadsDelete', { ids: list });
    for (const id of list) threadPersist.ids.delete(id);
    return true;
  } catch (e) {
    if (isPreviewWithoutIpc(e)) {
      for (const id of list) threadPersist.ids.delete(id);
      return true;
    }
    reportThreadPersistError('删除 AI 对话记录失败', e);
    return false;
  }
}


/// 启动时把磁盘上的历史会话灌回内存（只还原数据，不建容器、不建连）。
/// 返回载入条数；没有任何历史时保留现有的空会话。
export async function loadAiThreadsFromDisk() {
  let res = null;
  try {
    res = await api('ai:threads', {});
  } catch (e) {
    reportThreadPersistError('加载 AI 对话历史失败', e);
    return 0;
  }
  if (res?.degraded) {
    const detail = String(res.error || '历史文件读取异常，已进入保护态阻止覆写原文件').trim();
    toast(`AI 对话历史处于保护态：${detail}`, 'error');
  }
  const raw = Array.isArray(res?.threads) ? res.threads : [];
  if (!raw.length) return 0;
  if (!state.aiThreads) state.aiThreads = new Map();
  const loaded = [];
  for (const item of raw) {
    const th = hydrateThread(item);
    if (!th) continue;
    // 磁盘上已存在的同 id 会话以内存为准（本进程可能刚编辑过），不覆盖。
    if (state.aiThreads.has(th.id)) continue;
    state.aiThreads.set(th.id, th);
    loaded.push(th);
  }
  if (!loaded.length) return 0;
  // 打开最近的一条；旧的活动空会话如果没有内容就丢掉，避免抽屉里多一条「新对话」。
  const latest = loaded.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
  const cur = activeAiThread();
  if (!cur || ((cur.history?.length || 0) === 0 && (cur.entries?.length || 0) === 0)) {
    if (cur && state.aiThreads.size > 1) {
      cur.containerEl?.remove?.();
      state.aiThreads.delete(cur.id);
    }
    state.activeThreadId = latest.id;
    syncConfirmAnchorForActiveThread();
  }
  aiBridge.refreshThreadUi();
  return loaded.length;
}


/// 追加一条 UI 时间线（消息 / 思考 / 工具步骤 / chip），并安排落盘。
export function recordThreadEntry(thread, entry) {
  if (!thread || !entry) return null;
  const item = pushThreadEntry(thread, entry);
  thread.updatedAt = Date.now();
  scheduleThreadPersist(thread);
  return item;
}


/// 工具步骤的落库状态：exec 的非零退出码即便 res.status === 'done' 也是失败态，
/// 否则历史回放会把失败的运维命令显示成成功（折叠头也丢掉「· N 失败」）。
export function toolStepStatus(tool, res) {
  const st = res?.status;
  if (st === 'done') {
    return tool === 'exec' && res?.exitCode != null && Number(res.exitCode) !== 0 ? 'error' : 'ok';
  }
  return st || 'error';
}


/// 一步只落一次（确认卡重发 / sudo 重试会让同一步多次 stepEnd）。
/// 同一条 tool entry 之后还要能被 edit_file 的落定摘要就地补写（recordAgentEditWritten），
/// 所以按 step.id 记住列表里那条对象。
const agentStepEntries = new WeakMap();


/// 工具步骤 → entries：字段与 SPEC §5 对齐，历史回放能重建同一个原子行。
export function recordAgentToolStep(thread, step, res) {
  if (!thread || !step?.id) return null;
  let byStep = agentStepEntries.get(thread);
  if (!byStep) { byStep = new Map(); agentStepEntries.set(thread, byStep); }
  if (byStep.has(step.id)) return byStep.get(step.id);
  const args = step.args || {};
  const tool = String(step.tool || step.name || 'tool');
  const command = String(args.cmd || args.path || '');
  const host = String(step.hostName || args.host || '').replace(/^@/, '').trim();
  const output = String(res?.output ?? '').slice(0, 4000);
  const item = recordThreadEntry(thread, {
    kind: 'tool',
    name: tool,
    command,
    ...(host ? { host } : {}),
    status: toolStepStatus(tool, res),
    ...(res?.exitCode != null ? { exitCode: res.exitCode } : {}),
    ...(res?.durationMs != null ? { durationMs: res.durationMs } : {}),
    ...(output ? { output } : {}),
    ...(res?.status !== 'done' && res?.message ? { note: String(res.message) } : {}),
    // skipped 的原因要落库：sudo 跳过在回放里仍显示「未输入密码」而不是泛化的「已跳过」。
    ...(res?.reason ? { reason: String(res.reason) } : {}),
    at: Date.now(),
  });
  if (item) byStep.set(step.id, item);
  return item;
}


/// edit_file 写入成功：把路径 / 权限 / 备份 / SHA256 摘要并进**同一条** tool entry。
/// 早前这里另写一条 entries，一次编辑在历史回放里会出现两行重复步骤、步数翻倍。
export function recordAgentEditWritten(thread, step, res) {
  if (!thread || !step?.id || !res) return null;
  const summary = `已写入 ${res.path}（权限 ${res.mode || '—'}），已备份 ${res.backup}，SHA256 ${String(res.writtenSha || '').slice(0, 12)}…`;
  const cached = agentStepEntries.get(thread)?.get(step.id);
  // 会话超过 400 条时旧条目会被裁掉：缓存里那条已不在列表里就补写，不能改一个孤儿对象。
  const entry = cached && threadEntriesOf(thread).includes(cached) ? cached : null;
  if (!entry) {
    // stepEnd 没走到的极端路径：兜底也只补一条。
    return recordThreadEntry(thread, {
      kind: 'tool',
      name: 'edit_file',
      command: String(res.path || ''),
      status: 'ok',
      output: summary,
      at: Date.now(),
    });
  }
  entry.command = String(res.path || entry.command || '');
  entry.status = 'ok';
  entry.output = summary;
  thread.updatedAt = Date.now();
  scheduleThreadPersist(thread);
  return entry;
}


/// 用户消息的 entries 摘要：只留可读文本 + chip 元信息（不存 DOM 引用）。
export function messageEntryOf(text, { role = 'user', mentions = [], chips = [], mode, md, title, at } = {}) {
  const chipMeta = (chips || [])
    .filter((c) => c && (c.type === 'chip' || c.kind || c.hostKey || c.path || c.label || c.text))
    .map((c) => ({
      kind: c.kind || 'host',
      label: c.label || '',
      hostKey: c.hostKey || '',
      hostName: c.hostName || '',
      path: c.path || '',
      size: c.size ?? null,
      redact: !!c.redact,
      text: c.text || '',
    }));
  return {
    kind: 'message',
    role,
    text: String(text ?? ''),
    mentions: Array.isArray(mentions) ? mentions.map((m) => ({ hostKey: m.hostKey, label: m.label })) : [],
    chips: chipMeta,
    ...(mode ? { mode: String(mode) } : {}),
    ...(md ? { md: true } : {}),
    ...(title ? { title: String(title) } : {}),
    at: at || Date.now(),
  };
}


/// 历史会话切回时按 entries 懒渲染（容器首次创建时才跑；不触发生成、不建连）。
/// entries 是完整 UI 时间线：消息气泡 + 思考片段 + 工具步骤 + 轻量说明 + chip 元信息。
/// 有过程条目的助手回复与流式收口共用 .ai-turn-group / .ai-turn-head / .ai-turn-subhead /
/// .ai-turn-fold-body / .ai-turn-conclusion 同一套 DOM 构造，回放与实时完全同构。
export function historyScopeHostCount(entry, pendingSteps) {
  const hosts = new Set((pendingSteps || [])
    .map((s) => String(s.host || '').replace(/^@/, '').trim().toLowerCase())
    .filter(Boolean));
  let count = hosts.size;
  if (entry?.scopeMulti) {
    const declared = Number((/(\d+)\s*台/.exec(entry.scopeText || '') || [])[1] || 0);
    count = Math.max(count, declared, 2);
  }
  return count || 1;
}
