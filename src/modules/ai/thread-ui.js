import { aiMaxThreads } from './config.js';
import { releaseConfirmAnchor, syncConfirmAnchorForActiveThread } from './confirm-anchor.js';
import { updateAiContextIndicator } from './context-meter.js';
import { isAiDrawerOpen, renderAiDrawer, softDeleteThreads } from './drawer.js';
import { aiBodyOf, isAiPinned, refreshAiCodeActions, restoreThreadScroll } from './message-dom.js';
import { renderAiMessage, setAiBusy } from './stream.js';
import { refreshThreadScopeChips } from './thread-scope.js';
import { activeAiThread, discardHolder, enqueueThreadDelete, flushThreadPersist, historyScopeHostCount, markThreadsDeleting, persistThreadsDelete, scheduleThreadPersist, threadBusy, nextThreadSeq } from './threads.js';
import { buildTurnFoldFragment, createTurnGroup, fmtClock, paintTurnMeta, setTurnScopeOnGroup } from './turn-dom.js';
import { attachTurnFoldHead, finalizeTurnConclusion } from './turn-end.js';
import { aiBridge } from './bridge.js';
import { $, askConfirm, state, toast } from '../core.js';
import { createChipElement, getComposerDraft, setComposerSegs } from '../ai-composer.js';
import { defaultExecModeOf, defaultScopeForNewThread, hostKeyOf, hostLabelOf } from '../../shared/ai-target-state.js';
import { refreshAgentHostBar } from '../ai-agent-run.js';
import { clearThreadLinks } from '../ai-links.js';
import { alignLegacyUserEntriesToHistory, isLegacyExplainUserEntry } from './edit-helpers.js';
import { threadEntriesOf } from '../../shared/ai-thread-store.js';


export function ensureThreadContainer(thread) {
  const box = $('#ai-messages');
  if (!box || !thread) return box;
  if (!thread.containerEl) {
    const c = document.createElement('div');
    c.className = 'ai-thread-view';
    c.dataset.threadId = thread.id;
    thread.containerEl = c;
  }
  if (thread.containerEl.parentNode !== box) {
    box.appendChild(thread.containerEl);
  }
  // 从磁盘载入的历史会话：容器是刚建的，按 entries 懒渲染一次。
  renderThreadEntries(thread);
  if (state.activeThreadId === thread.id && !thread.containerEl.classList.contains('active')) {
    thread.containerEl.classList.add('active');
  }
  return thread.containerEl;
}


function buildHistoryTurnGroup(thread, entries, pendingSteps, container) {
  const last = entries[entries.length - 1] || {};
  const at = last.at || entries[0]?.at || Date.now();
  const stamp = fmtClock(at);
  const group = createTurnGroup({ stamp });
  const hasTimeline = pendingSteps.length > 0;
  group.dataset.hasTools = hasTimeline ? 'true' : 'false';
  // 作用域 / 整轮耗时挂在收口那条助手消息上；断连回放末尾只剩步骤时向前找最近一条带元信息的。
  const scopeSource = [...entries].reverse().find((e) => e && e.scopeText) || last;
  // 无有效回合耗时（缺失/ null / 空串）→ 传 null，让折叠头回退「已执行 N 步」；
  // 不能回退到 last：last.turnDurationMs === null 会被 Number(null) === 0 误显「工作了 1 秒」。
  const durSource = [...entries].reverse().find((e) => e && e.turnDurationMs != null && e.turnDurationMs !== '') || null;
  if (scopeSource.scopeText) {
    setTurnScopeOnGroup(group, {
      text: scopeSource.scopeText,
      hosts: Array.isArray(scopeSource.scopeHosts) ? scopeSource.scopeHosts : [],
      totalHosts: scopeSource.scopeMulti ? (historyScopeHostCount(scopeSource, pendingSteps) || 2) : 1,
      modeLabel: scopeSource.scopeModeLabel || '',
      tip: scopeSource.scopeTip || '',
    });
  }
  if (hasTimeline) {
    const dur = durSource ? Number(durSource.turnDurationMs) : NaN;
    const { head, body } = buildTurnFoldFragment({
      durationMs: durSource && Number.isFinite(dur) ? dur : null,
      time: last.at ? fmtClock(last.at) : '',
      steps: pendingSteps,
      hostCount: historyScopeHostCount(scopeSource, pendingSteps),
    });
    attachTurnFoldHead(group, head);
    group.append(body);
  }
  group.dataset.state = 'done';
  if (container) container.appendChild(group);
  return { group, at, stamp, scopeSource };
}


function renderThreadEntries(thread) {
  const container = thread?.containerEl;
  if (!container || container.__entriesRendered) return;
  container.__entriesRendered = true;
  // 已经有气泡（本进程内创建/生成过的会话）就不重建，避免把现有 DOM 复制一份。
  if (container.children?.length) return;
  const entries = threadEntriesOf(thread);
  if (!entries.length) return;
  const isAssistantEntry = (e) => (e.kind === 'message' || e.kind === 'text') && e.role === 'assistant';
  const isUserEntry = (e) => (e.kind === 'message' || e.kind === 'text') && e.role !== 'assistant';
  let pending = [];
  /// 「相邻两条 user 消息之间 = 单个助手回合」：段内所有非用户条目合并成唯一 1 个
  /// .ai-turn-group；多条助手正文时只留最后一条非空正文当结论气泡，之前的非空段落
  /// 降级为过程 note 行并入同一折叠区；断连/中止没有结论时只留回合头 + 折叠区。
  const flushTurn = (segment) => {
    if (!segment.length) return null;
    let conclusionEntry = null;
    for (let i = segment.length - 1; i >= 0; i--) {
      const e = segment[i];
      if (!isAssistantEntry(e)) continue;
      if (String(e.text || '').trim()) { conclusionEntry = e; break; }
    }
    const steps = [];
    for (const e of segment) {
      if (isAssistantEntry(e)) {
        if (e === conclusionEntry) continue;
        const text = String(e.text || '').trim();
        if (text) steps.push({ kind: 'note', text, at: e.at });
        continue;
      }
      steps.push(e);
    }
    // 纯问答旧历史（无过程、单条非 agentTurn 助手正文）：保持独立气泡原样。
    if (!steps.length && conclusionEntry && !conclusionEntry.agentTurn) {
      const el = renderAiMessage('assistant', conclusionEntry.text || '', {
        thread,
        mentions: conclusionEntry.mentions || [],
        md: true,
        silent: true,
        at: conclusionEntry.at,
      });
      if (el) el.classList.add('ai-msg-history');
      return null;
    }
    // 既无过程也无结论（断连/中止的空白条目）：不渲染任何空气泡。
    if (!steps.length && !conclusionEntry) return null;
    const { group, scopeSource } = buildHistoryTurnGroup(thread, segment, steps, container);
    if (conclusionEntry) {
      const bubble = renderAiMessage('assistant', conclusionEntry.text || '', {
        thread,
        mentions: conclusionEntry.mentions || [],
        md: true,
        silent: true,
        turnGroup: group,
        at: conclusionEntry.at,
      });
      if (bubble) {
        bubble.classList.add('ai-msg-history');
        finalizeTurnConclusion(group, bubble, conclusionEntry.text || '');
        finalizeTurnScopeMode(group, conclusionEntry);
      }
    } else {
      finalizeTurnScopeMode(group, scopeSource);
    }
    paintTurnMeta(group);
    // 行内文本历史回放也带 chip（用户消息在别处处理）
    return group;
  };
  const totalUserEntries = entries.filter((e) => e && isUserEntry(e)).length;
  const alignedHistory = alignLegacyUserEntriesToHistory(entries, thread.history);
  let userOrdinal = 0;
  for (const entry of entries) {
    if (!entry) continue;
    if (isUserEntry(entry)) {
      if (pending.length) flushTurn(pending);
      pending = [];
      const matchedMsg = alignedHistory.has(userOrdinal) ? alignedHistory.get(userOrdinal) : null;
      const inferredMode = entry.mode
        || (isLegacyExplainUserEntry(entry, thread.history, userOrdinal, totalUserEntries, [], matchedMsg) ? 'explain' : '');
      const inferredMd = !!entry.md || inferredMode === 'explain';
      userOrdinal += 1;
      const el = renderAiMessage('user', entry.text || '', {
        thread,
        mentions: entry.mentions || [],
        md: inferredMd,
        silent: true,
        at: entry.at,
      });
      if (!el) continue;
      if (entry.id) el.dataset.entryId = entry.id;
      el.dataset.aiMode = inferredMode;
      el.dataset.aiMd = inferredMd ? '1' : '0';
      if (entry.title) el.dataset.aiTitle = entry.title;
      if (Array.isArray(entry.chips) && entry.chips.length) el.__chips = entry.chips;
      el.classList.add('ai-msg-history');
      attachHistoryChips(el, entry.chips);
      continue;
    }
    if (entry.kind === 'thinking' || entry.kind === 'tool' || entry.kind === 'note' || isAssistantEntry(entry)) {
      pending.push(entry);
    }
  }
  if (pending.length) {
    // 一轮没有结论（末尾只剩过程）：仍用同构回合容器承接，绝不丢条目。
    flushTurn(pending);
  }
  const box = $('#ai-messages');
  if (box && thread.id === state.activeThreadId) restoreThreadScroll(thread);
}


/// 历史回合作用域：作用域文本已由 setTurnScopeOnGroup 写入；modeLabel 用于 title 拼装。
function finalizeTurnScopeMode(group, entry) {
  if (!group || !entry?.scopeText) return;
  const scope = group.querySelector('.ai-turn-scope');
  if (!scope) return;
  if (entry.scopeHosts?.length) {
    scope.title = entry.scopeMulti
      ? `${entry.scopeHosts.join('、')} · ${entry.scopeModeLabel || ''}`
      : `作用域：${entry.scopeText}`;
  }
}


/// 用户消息里的轻量引用 chip（文件/目录/终端选区/指标快照）在历史回看时也要可见。
/// 终端选区 / 指标快照恢复持久化的短标签（`>_ 终端选区 · N 行` / `指标快照 · CPU …`），
/// 不能被主机名覆盖——它们的 hostKey 只是来源主机，可见文案是 label。
export function attachHistoryChips(bubble, chips) {
  if (!bubble || !Array.isArray(chips) || !chips.length) return;
  const body = aiBodyOf(bubble);
  if (!body) return;
  const wrap = document.createElement('div');
  wrap.className = 'ai-msg-refs';
  for (const chip of chips) {
    if (!chip) continue;
    const kind = chip.kind || 'host';
    let label;
    if (kind === 'host') label = chip.hostName || chip.hostKey || '';
    else if (kind === 'term' || kind === 'snap') label = chip.label || chip.text || '';
    else label = chip.label || chip.path || chip.hostName || chip.hostKey || '';
    const el = createChipElement(document, { ...chip, label });
    if (el) wrap.appendChild(el);
  }
  if (wrap.children.length) body.appendChild(wrap);
}


export function ensureDefaultAiThread() {
  if (!state.aiThreads) state.aiThreads = new Map();
  if (state.aiThreads.size === 0) {
    createAiThread({ title: '新对话' });
  } else if (!state.activeThreadId || !state.aiThreads.has(state.activeThreadId)) {
    const firstId = state.aiThreads.keys().next().value;
    switchAiThread(firstId);
  }
  const active = activeAiThread();
  if (active) ensureThreadContainer(active);
  return active;
}


/// 超限淘汰：经统一串行持久化队列等后端 `ai:threadsDelete` 确认后再移除本地最旧候选会话；
/// 若后端处于保护态或写盘拒绝，不得静默移除本地会话导致前后端分叉。
function evictOldestThreadIfOverLimit(limit, protectedId) {
  return enqueueThreadDelete(async () => {
    if (!state.aiThreads || state.aiThreads.size <= limit) return false;
    const candidates = [...state.aiThreads.values()]
      .filter((th) => th.id !== state.activeThreadId && th.id !== protectedId && !threadBusy(th) && !th.pinned);
    if (!candidates.length) return false;
    candidates.sort((a, b) => {
      const aEmpty = a.history.length === 0 ? 0 : 1;
      const bEmpty = b.history.length === 0 ? 0 : 1;
      if (aEmpty !== bEmpty) return aEmpty - bEmpty;
      return (a.updatedAt || 0) - (b.updatedAt || 0);
    });
    const victim = candidates[0];
    const releaseVictim = markThreadsDeleting([victim.id]);
    try {
      const deleted = await persistThreadsDelete([victim.id]);
      if (!deleted) return false;
      const current = state.aiThreads.get(victim.id);
      if (!current || current !== victim) return false;
      // 后端已确认删除：必须无条件移除本地对话（即使等待期间被用户切换为活动对话），防止前后端分叉。
      if (current.req) {
        discardHolder(current.req);
        current.req = null;
      }
      current.agentRun?.ctrl.abort();
      if (current.history.length > 0) {
        toast(`对话已达上限（${limit} 条），已移除较早的「${current.title || '对话'}」`, 'info');
      }
      clearThreadLinks(current);
      releaseConfirmAnchor(current.id);
      current.pendingConfirm = false;
      if (current.containerEl) current.containerEl.remove();
      state.aiThreads.delete(current.id);
      if (state.activeThreadId === current.id) {
        const next = (protectedId && state.aiThreads.get(protectedId))
          || [...state.aiThreads.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
        if (next) switchAiThread(next.id);
        else refreshThreadUi();
      } else {
        refreshThreadUi();
      }
      if (isAiDrawerOpen()) renderAiDrawer($('#ai-drawer-search')?.value || '');
      return true;
    } finally {
      releaseVictim();
    }
  });
}


export function createAiThread({ scope = null, hostId = null, hostName = null, sessionId = null, title = '新对话' } = {}) {
  if (!state.aiThreads) state.aiThreads = new Map();

  // 上限由 settings.ai.maxThreads 决定（默认 100，钳制 20..=500）：
  // 淘汰非活动、非忙碌会话，空会话优先、最旧其次；后端 upsert 时也会按同一口径淘汰并把 id 回报。
  const limit = aiMaxThreads();

  const id = 'th-' + Date.now().toString(36) + '-' + nextThreadSeq();
  const container = document.createElement('div');
  container.className = 'ai-thread-view';
  container.dataset.threadId = id;

  const box = $('#ai-messages');
  if (box) {
    if (state.aiThreads.size === 0 && box.children) {
      const stray = [...box.children].filter((ch) => !ch.classList.contains('ai-thread-view'));
      for (const node of stray) container.appendChild(node);
    }
    box.appendChild(container);
  }

  const initialScope = Array.isArray(scope)
    ? [...scope]
    : (hostId ? [hostId] : defaultScopeForNewThread());

  const now = Date.now();
  const thread = {
    id,
    title: title || '新对话',
    autoTitle: !title || title === '新对话',
    scope: initialScope,
    hostId: initialScope[0] || hostId || null,
    hostName: hostName || (initialScope[0] ? hostLabelOf((state.hosts || []).find((h) => hostKeyOf(h) === initialScope[0])) : null),
    sessionId,
    history: [],
    containerEl: container,
    req: null,
    // 新建会话继承「设置 → AI → 默认执行模式」(缺省 auto);底栏仍可单会话临时切换。
    execMode: defaultExecModeOf(state.settings),
    scroll: { top: 0, pinned: true },
    draft: '',
    unread: false,
    createdAt: now,
    updatedAt: now,
  };

  state.aiThreads.set(id, thread);
  switchAiThread(id);
  if (state.aiThreads.size > limit) {
    evictOldestThreadIfOverLimit(limit, id);
  }
  return thread;
}


export function newAiThread({ focus = false } = {}) {
  ensureDefaultAiThread();
  const cur = activeAiThread();

  if (cur && cur.history.length === 0 && !threadBusy(cur)) {
    if (focus) $('#ai-input')?.focus();
    return cur;
  }

  const otherEmpty = [...state.aiThreads.values()]
    .filter((th) => th.id !== cur?.id && th.history.length === 0 && !threadBusy(th) && !th.hostId)
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];

  if (otherEmpty) {
    switchAiThread(otherEmpty.id);
    if (focus) $('#ai-input')?.focus();
    return otherEmpty;
  }

  const created = createAiThread({ title: '新对话' });
  if (focus) $('#ai-input')?.focus();
  return created;
}


export function switchAiThread(threadId) {
  if (!state.aiThreads) return;
  const target = state.aiThreads.get(threadId);
  if (!target) return;

  const prev = activeAiThread();
  const box = $('#ai-messages');
  const input = $('#ai-input');

  if (prev) {
    if (box && box.clientHeight > 0) {
      prev.scroll = { top: box.scrollTop, pinned: isAiPinned() };
    }
    if (input) {
      prev.draft = getComposerDraft(input);
    }
    // 切走的会话可能是脏的：立刻落盘，避免"切回来标题/内容还是旧的"。
    scheduleThreadPersist(prev);
    flushThreadPersist();
  }

  state.activeThreadId = threadId;
  target.unread = false;
  ensureThreadContainer(target);
  syncConfirmAnchorForActiveThread();

  if (box && box.children) {
    for (const child of box.children) {
      if (child.classList?.contains('ai-thread-view')) {
        child.classList.toggle('active', child.dataset.threadId === threadId);
      }
    }
  }

  restoreThreadScroll(target);

  if (input) {
    setComposerSegs(target.draft || '', input);
  }

  setAiBusy(threadBusy(target));
  refreshThreadUi();
  refreshAiCodeActions();
}


export function clearCurrentAiThread() {
  const thread = ensureDefaultAiThread();
  if (!thread) return;
  thread.__clearEpoch = (thread.__clearEpoch || 0) + 1;
  if (thread.req) {
    discardHolder(thread.req);
    thread.req = null;
    setAiBusy(false);
  }
  thread.agentRun?.ctrl.abort();
  releaseConfirmAnchor(thread.id);
  thread.pendingConfirm = false;
  thread.history = [];
  thread.entries = [];
  // 清空会话同时清掉上一段的速率/命中率统计:新对话没有请求记录,
  // 沿用旧值会让弹窗显示与当前对话无关的数字。
  // 注意(F15 / L12):清空对话只清消息与授权,保留 thread.scope(用户勾选的可操作主机范围不变)。
  thread.lastStats = null;
  if (thread.containerEl) {
    thread.containerEl.innerHTML = '';
  }
  thread.title = '新对话';
  thread.autoTitle = true;
  thread.manualTitle = false;
  thread.unread = false;
  // 清空即开始新任务：撤销自动执行确认与会话授权、下载污点，
  // 执行模式回到「设置 → AI → 默认执行模式」(缺省 auto)。
  thread.execMode = defaultExecModeOf(state.settings);
  thread.autoAcked = false;
  thread.allowlist = [];
  thread.taint = [];
  thread.scroll = { top: 0, pinned: true };
  restoreThreadScroll(thread);
  thread.updatedAt = Date.now();
  if (thread.containerEl) thread.containerEl.__entriesRendered = true;
  scheduleThreadPersist(thread);
  refreshThreadUi();
}


export function deleteAiThread(threadId) {
  const hadMultiple = (state.aiThreads?.size || 0) > 1;
  return enqueueThreadDelete(async () => {
    const thread = state.aiThreads.get(threadId);
    if (!thread) return false;
    if (state.aiThreads.size <= 1) {
      // 并发删除导致此时已只剩最后 1 条：直接阻止且绝不发 IPC，防止覆盖或破坏最后一条对话。
      if (hadMultiple) return false;
      clearCurrentAiThread();
      return true;
    }
    thread.__deleting = true;
    thread.__clearEpoch = (thread.__clearEpoch || 0) + 1;
    try {
      const deleted = await persistThreadsDelete([threadId]);
      if (!deleted) return false;
      const current = state.aiThreads.get(threadId);
      if (!current || current !== thread || state.aiThreads.size <= 1) return false;
      current.__clearEpoch = (current.__clearEpoch || 0) + 1;
      if (current.req) {
        discardHolder(current.req);
        current.req = null;
      }
      current.agentRun?.ctrl.abort();
      releaseConfirmAnchor(threadId);
      current.pendingConfirm = false;
      // 删除对话要连带断开它自己的无头链接;别人引着的池条目由引用计数保留。
      clearThreadLinks(current);
      if (current.containerEl) {
        current.containerEl.remove();
      }
      state.aiThreads.delete(threadId);
      if (state.activeThreadId === threadId) {
        const latest = [...state.aiThreads.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
        if (latest) switchAiThread(latest.id);
      } else {
        refreshThreadUi();
      }
      return true;
    } finally {
      if (state.aiThreads?.get(threadId) === thread) thread.__deleting = false;
    }
  }, hadMultiple ? [threadId] : []);
}


export async function requestDeleteAiThread(threadId) {
  const id = threadId || state.activeThreadId;
  const thread = state.aiThreads?.get(id);
  if (!thread) return;

  if (state.aiThreads.size <= 1) {
    return requestClearAiThread();
  }

  const isBusy = !!thread.req || threadBusy(thread);

  // 空闲会话直接软删：10s 撤销 Toast 就是这里的确认，不再叠一层「不可撤销」弹窗。
  // 忙碌会话要先中止生成（正在跑的命令可能还在写主机），保留二次确认。
  if (isBusy) {
    const title = thread.title || '此对话';
    const ok = await askConfirm(
      `对话「${title}」正在生成回复，删除将中止生成。删除后 10 秒内可撤销。`,
      { title: '删除对话', okText: '删除', danger: true, defaultFocus: 'cancel' },
    );
    if (!ok) return;
  }
  // 确认删除后立刻标定 __deleting 并递增 __clearEpoch（先于串行删除队列与后端 IPC），
  // 杜绝自动压缩在等待队列/IPC 期间收尾并误启 Agent 回合。
  thread.__deleting = true;
  thread.__clearEpoch = (thread.__clearEpoch || 0) + 1;
  try {
    await softDeleteThreads([id], { label: '已删除', force: isBusy });
  } finally {
    if (state.aiThreads?.get(id) === thread) thread.__deleting = false;
  }
  renderAiDrawer($('#ai-drawer-search')?.value || '');
}


export async function requestClearAiThread() {
  const thread = activeAiThread();
  if (!thread) return;

  const hasContent = thread.history?.length > 0;
  const isBusy = !!thread.req || threadBusy(thread);

  if (hasContent || isBusy) {
    let msg = '确定要清空当前对话的消息记录吗？此操作不可撤销。';
    if (isBusy) {
      msg += '\n\n当前对话正在生成回复，清空将中止生成。';
    }
    const ok = await askConfirm(msg, {
      title: '清空对话',
      okText: '清空',
      danger: true,
      defaultFocus: 'cancel',
    });
    if (!ok) return;
  }
  clearCurrentAiThread();
}


/// 同步顶栏「全部历史对话」抽屉开关按钮的标题提示、数量徽标与后台生成/未读圆点。
/// 原 .ai-thread-bar 下拉条已在 M3 与会话抽屉合并为单一入口。
export function renderAiThreadBar() {
  const thread = activeAiThread();
  const toggleBtn = $('#ai-drawer-toggle');
  const countBadge = $('#ai-thread-count-badge');
  const titleEl = $('#ai-thread-title');
  if (!thread) {
    if (toggleBtn) {
      toggleBtn.title = '全部历史对话';
      toggleBtn.classList.remove('has-busy', 'has-unread');
    }
    if (titleEl) titleEl.textContent = '新对话';
    if (countBadge) countBadge.classList.remove('visible');
    return;
  }
  const baseTitle = thread.title || '新对话';
  // 会话标题条:左半边显示当前活动会话标题(单行省略,完整标题进 title)
  if (titleEl) titleEl.textContent = baseTitle;
  const nonActiveBusy = [...state.aiThreads.values()].some((th) => th.id !== state.activeThreadId && !!threadBusy(th));
  const nonActiveUnread = [...state.aiThreads.values()].some((th) => th.id !== state.activeThreadId && !!th.unread);
  if (toggleBtn) {
    toggleBtn.classList.toggle('has-busy', nonActiveBusy);
    toggleBtn.classList.toggle('has-unread', nonActiveUnread);
    const busyCount = [...state.aiThreads.values()].filter((th) => th.id !== state.activeThreadId && !!threadBusy(th)).length;
    const unreadCount = [...state.aiThreads.values()].filter((th) => th.id !== state.activeThreadId && !!th.unread).length;
    let tip = `当前对话：${baseTitle}（点击管理全部历史对话）`;
    const extras = [];
    if (busyCount > 0) extras.push(`另有 ${busyCount} 个对话正在生成`);
    if (unreadCount > 0) extras.push(`另有 ${unreadCount} 个对话有新回复`);
    if (extras.length) tip += `\n（${extras.join('，')}）`;
    toggleBtn.title = tip;
  }

  if (countBadge) {
    const totalCount = state.aiThreads.size;
    countBadge.textContent = totalCount > 1 ? String(totalCount) : '';
    countBadge.classList.toggle('visible', totalCount > 1);
  }
}


export function refreshThreadUi() {
  renderAiThreadBar();
  if (isAiDrawerOpen()) {
    renderAiDrawer($('#ai-drawer-search')?.value || '');
  }
  refreshAgentHostBar();
  refreshThreadScopeChips();
  updateAiContextIndicator();
  aiBridge.refreshAiEmptyGuide();
}


/// 切到 AI 页签 / 打开右侧 AI 面板后把焦点交给输入框。
/// 抽屉展开时不抢 —— 那时用户是在管理历史会话,焦点该留在抽屉里。
/// 面板展开有 320ms 的宽度/可见性过渡,过渡期内 focus 会落空,所以
/// 下一帧先试一次,过渡收尾再补一次;期间用户若已把焦点放到别处就不抢。
///
/// triggerEl: 打开面板的那次点击落在哪个控件上(顶栏 AI 钮 / 左轨 AI 钮 …)。
/// 鼠标点击先把焦点交给触发器,而触发器在 #ai-panel 之外 —— 它是「打开动作」
/// 的一部分,不属于「用户主动移到面板外的控件」。不豁免的话 tryFocus 会被
/// 自己的触发器拦掉,面板打开后输入框永远拿不到焦点。
export function focusAiInput(triggerEl = null) {
  if (isAiDrawerOpen()) return;
  const input = $('#ai-input');
  if (!input || typeof input.focus !== 'function') return;
  const tryFocus = () => {
    if (isAiDrawerOpen()) return;
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    // 用户已经把焦点放到面板外的实际控件(终端、设置框)时不再抢;
    // body / 空焦点 / 打开面板的触发器说明没有别的真实落点,照常聚焦。
    const inPanel = active && $('#ai-panel')?.contains?.(active);
    if (active && active !== input && active !== document.body && active !== triggerEl && !inPanel) return;
    input.focus();
  };
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(tryFocus);
  else tryFocus();
  if (typeof setTimeout === 'function') setTimeout(tryFocus, 360);
}


export async function renameAiThread(id, newTitle) {
  const th = state.aiThreads.get(id);
  if (!th) return;
  const trimmed = (newTitle || '').trim();
  if (trimmed) {
    th.title = trimmed;
    th.autoTitle = false;
    th.manualTitle = true;
    // 改名是最需要落盘的一种编辑：不写盘的话重启后标题又变回自动提炼的旧值。
    scheduleThreadPersist(th);
    refreshThreadUi();
  }
}
