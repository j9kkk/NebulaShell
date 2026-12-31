// 回合主控：范围预检/补连、工具循环、确认与审计、收尾清理。
import { api, state, toast } from '../core.js';
import { buildHostSystemPrompt, runAgentTurn } from '../ai-agent.js';
import { hostLabelOf, snapshotRunScope, threadExecMode, threadScope, validateToolHost } from '../../shared/ai-target-state.js';
import { createAgentAdapter, createAiNoticeElement } from '../ai-agent-ui.js';
import { AI_AGENT_TOOLS, AI_AGENT_TOOLS_MULTI } from '../../shared/ai-tools-schema.js';
import { clearThreadLinks, ensureScopeOwners, reviveLink, unlinkHost } from '../ai-links.js';
import { readTerminalLines } from '../terminal.js';
import { bridge } from './bridge.js';
import { buildScopedToolPayload, createRunGuard, executeLiveRollback, hasValidRawThreadScope, recoverGoneTarget } from './run-guard.js';
import {
  addGrant, addTaint, refreshAgentHostBar, redrawTargetMenu, resetScopeGuards, sudoCache,
} from './scope-controller.js';
import { agentChat, EXEC_MODE_LABELS } from './chat.js';
import {
  connectedSessionForKey, hostForKey, hostUnreachableReason, terminalForHost,
} from './sessions.js';
export async function runAgentSend(thread, binding, {
  content, display, md, mentions = [], entryId = '', chips = [], mode = '', title = '', attachChips = null, beforeCommit = null,
}) {
  // 生产入口先严格校验原始 thread.scope，绝不先经 threadScope() 静默过滤非法类型元素后放行。
  if (!hasValidRawThreadScope(thread)) {
    const message = '当前对话的主机范围（scope）包含非法类型元素，已拒绝执行';
    toast(message, 'error');
    return { status: 'error', code: 'out_of_scope', message };
  }
  // F22：回合开始时拍下 runScope 快照，回合进行中用户在选择器里改范围不影响当前回合的白名单判定
  const runScope = snapshotRunScope(threadScope(thread, state.hosts));
  const runExecMode = threadExecMode(thread);
  const scopeEntries = [];
  const reachableEntries = [];
  const unreachableEntries = [];
  const hostIndex = new Map();
  const connectedScopeNames = [];
  const allowedIds = [];
  const clearEpoch = thread.__clearEpoch || 0;
  const wasTracked = !!(state.aiThreads && state.aiThreads.has(thread.id));
  const threadAbortedByClear = () => !!thread.__deleting
    || clearEpoch !== (thread.__clearEpoch || 0)
    || (wasTracked && !state.aiThreads?.has(thread.id));
  if (threadAbortedByClear()) return { status: 'aborted' };
  // 预检补连 + 共享 owner 登记：范围内主机若在连接池里是 disconnected/error/idle，先就地重连一次 ——
  // 用户放进范围的主机就应该能用，而不是回一句「会话已断开」。整轮最多等 15s，超时保留意图让慢主机晚到后平滑转已连。
  // 若主机已是健康连接（可能由其它对话或历史恢复握着），也必须先登记本对话 owner（ensureScopeOwners），
  // 否则唯一持有者离开时 refs 归零会把本轮仍在消费的共享 SID 误断（历史共享范围恢复 2→1→0）。
  await ensureScopeOwners(thread, runScope, { reviveTimeoutMs: 15000 });
  if (threadAbortedByClear()) return { status: 'aborted' };
  for (const key of runScope) {
    const h = hostForKey(key) || { id: key, name: key };
    const name = hostLabelOf(h) || h.name || key;
    const errReason = hostUnreachableReason(h, key);
    const s = errReason ? null : connectedSessionForKey(key);
    const hostAddr = h.host || h.ip || '';
    const user = h.username || 'root';
    const entry = {
      hostKey: key,
      hostId: key,
      name,
      group: h.group || '我的主机',
      address: hostAddr ? `${hostAddr} · ${user}` : user,
      // 主机标签带进系统提示词(生产标签会换来更保守的操作约束)
      tags: Array.isArray(h.tags) ? h.tags.map((t) => String(t)).filter(Boolean) : [],
      // 运维备注（可选短文本）同样注入 buildHostSystemPrompt：时间窗/验证步骤是硬约束。
      opsNote: typeof h.opsNote === 'string' ? h.opsNote.trim() : '',
      unreachable: !!errReason || !s,
      errorText: errReason || (!s ? '未连接' : ''),
      session: s,
      host: h,
    };
    scopeEntries.push(entry);
    if (!entry.unreachable && s) {
      reachableEntries.push(entry);
      connectedScopeNames.push(name);
      if (s.sessionId && !allowedIds.includes(s.sessionId)) allowedIds.push(s.sessionId);
      const record = {
        hostKey: key,
        sessionId: s.sessionId,
        hostName: name,
        host: h,
        status: 'connected',
      };
      hostIndex.set(String(key).toLowerCase(), record);
      hostIndex.set(String(name).toLowerCase(), record);
      if (hostAddr) hostIndex.set(String(hostAddr).toLowerCase(), record);
    } else {
      unreachableEntries.push(entry);
    }
  }
  // 会话在回合中途被静默重连后，同步刷新 hostIndex、scopeEntries（含 primaryEntry / reachableEntries）与 allowedIds。
  const syncHostIndex = (hostKey, sessionId) => {
    const key = String(hostKey || '').trim().toLowerCase();
    if (!key || !sessionId) return;
    if (!allowedIds.includes(sessionId)) allowedIds.push(sessionId);
    for (const rec of hostIndex.values()) {
      if (rec && String(rec.hostKey || '').toLowerCase() === key) {
        rec.sessionId = sessionId;
        rec.status = 'connected';
      }
    }
    for (const e of scopeEntries) {
      if (e && String(e.hostKey || '').toLowerCase() === key) {
        e.session = e.session ? { ...e.session, sessionId } : { sessionId, host: e.host };
      }
    }
  };
  const resolveLiveSid = (hostKey, fallbackSid) => {
    const live = hostKey ? connectedSessionForKey(hostKey) : null;
    if (live?.sessionId && live.sessionId !== fallbackSid) syncHostIndex(hostKey, live.sessionId);
    return live?.sessionId || fallbackSid || null;
  };
  const syncScopeUi = (withChips = false) => {
    if (withChips) bridge.refreshThreadScopeChips(thread);
    bridge.refreshThreadUi();
    refreshAgentHostBar();
    redrawTargetMenu();
  };
  // 编辑/重发/重新生成走延迟提交：只有范围校验通过且至少一台主机可达时，才执行截断并落库，
  // 防止全部主机不可达或范围异常时误删原对话历史。
  let activeContent = content;
  let activeDisplay = display;
  let activeMd = md;
  let activeMentions = mentions;
  let activeEntryId = entryId;
  let activeChips = chips;
  let activeMode = mode;
  let activeTitle = title;
  if (typeof beforeCommit === 'function') {
    if (reachableEntries.length === 0) {
      toast('当前范围内主机均不可达，未覆盖原对话', 'error');
      return { status: 'error', code: 'host_unreachable' };
    }
    const committed = await beforeCommit();
    if (!committed || !committed.ok || threadAbortedByClear()) return { status: 'aborted' };
    if (committed.content != null) activeContent = committed.content;
    if (committed.display != null) activeDisplay = committed.display;
    if (committed.md != null) activeMd = committed.md;
    if (Array.isArray(committed.mentions)) activeMentions = committed.mentions;
    if (committed.entryId) activeEntryId = committed.entryId;
    if (Array.isArray(committed.chips)) activeChips = committed.chips;
    if (committed.mode != null) activeMode = committed.mode;
    if (committed.title != null) activeTitle = committed.title;
  }
  // 作用域不再另占一行声明条：多机/单机都并入回合头第 2 行（去框）， 首个工具调用时再由 recordTouchedHost 把已触达主机补进 tip。
  const userBubble = bridge.renderAiMessage('user', activeDisplay, { md: activeMd, thread, mentions: activeMentions });
  if (userBubble) {
    if (activeEntryId) userBubble.dataset.entryId = activeEntryId;
    userBubble.dataset.aiMode = activeMode || '';
    userBubble.dataset.aiMd = activeMd ? '1' : '0';
    if (activeTitle) userBubble.dataset.aiTitle = activeTitle;
    if (Array.isArray(activeChips) && activeChips.length) {
      userBubble.__chips = activeChips;
      if (typeof attachChips === 'function') attachChips(userBubble, activeChips);
    }
  }
  // L19：发送前/回合启动不可达主机预检黄条
  const normalizedMentions = (Array.isArray(activeMentions) ? activeMentions : []).map((m) => ({
    hostKey: String(m?.hostKey || m?.key || '').trim(),
    label: String(m?.label || m?.name || m?.hostKey || '').trim(),
  })).filter((m) => m.hostKey || m.label);
  if (unreachableEntries.length > 0) {
    const mentionedKeys = new Set(normalizedMentions.map((m) => m.hostKey.toLowerCase()));
    const mentionedLabels = new Set(normalizedMentions.map((m) => m.label.toLowerCase()));
    const hasOnlyOtherReachableMentions = normalizedMentions.length > 0
      && !unreachableEntries.some((u) => mentionedKeys.has(u.hostKey.toLowerCase()) || mentionedLabels.has(u.name.toLowerCase()))
      && reachableEntries.length > 0;
    if (!hasOnlyOtherReachableMentions) {
      // 多台不可达时合并成 1 条黄条（禁止每台弹一条），动作也合并为「全部重连 / 移出范围」。
      const names = unreachableEntries.map((u) => u.name);
      const reasons = [...new Set(unreachableEntries.map((u) => u.errorText || '连接超时'))].join(' / ');
      const suffix = reachableEntries.length > 0
        ? '，本轮仅在其余可达主机上执行'
        : '，无法执行主机命令';
      const headText = names.length > 1
        ? `${names.length} 台主机不可达（${names.join('、')}${reasons ? `：${reasons}` : ''}）`
        : `${names[0]} 当前不可达（${reasons}）`;
      const warnNotice = createAiNoticeElement({
        kind: 'unreachable-hosts',
        level: 'warn',
        iconName: 'alert',
        text: headText + suffix,
        actions: [
          {
            label: unreachableEntries.length > 1 ? '全部重连' : '重连',
            action: 'reconnect-all',
            className: 'is-lost-primary',
            onClick: async (_e, row) => {
              const targets = unreachableEntries.slice();
              const results = await Promise.all(targets.map(async (u) => {
                const res = await reviveLink(thread, u.hostKey, { force: true }).catch(() => null);
                if (res?.ok) syncHostIndex(u.hostKey, res.sessionId);
                return res?.ok ? null : u.name;
              }));
              const failed = results.filter(Boolean);
              if (row.__label) {
                row.__label.textContent = failed.length
                  ? `仍无法连接：${failed.join('、')}`
                  : `已重连 ${targets.map((u) => u.name).join('、')}`;
              }
              row.dataset.level = failed.length ? 'warn' : 'info';
              if (!failed.length) {
                row.className = 'ai-notice';
                row.querySelector('.ai-notice-actions')?.remove();
              }
              syncScopeUi();
            },
          },
          {
            label: '移出范围',
            action: 'remove-scope-all',
            className: 'is-lost-ghost',
            onClick: async (_e, row) => {
              for (const u of unreachableEntries) {
                await unlinkHost(thread, u.hostKey).catch(() => {});
              }
              const left = threadScope(thread, state.hosts);
              if (!left.length) await clearThreadLinks(thread).catch(() => {});
              thread.hostId = left[0] || null;
              const firstH = hostForKey(thread.hostId);
              thread.hostName = firstH ? hostLabelOf(firstH) : null;
              // 批量移出不可达主机同样真实缩减了范围：授权/污点清零、full 按全局默认降级并落盘。
              resetScopeGuards(thread);
              if (row.__label) row.__label.textContent = `已将 ${names.join('、')} 从本会话允许范围移除`;
              row.querySelector('.ai-notice-actions')?.remove();
              syncScopeUi(true);
            },
          },
        ],
      });
      bridge.appendToThreadView(thread, warnNotice);
    }
  }
  if (reachableEntries.length === 0) {
    thread.history.push({ role: 'user', content: activeContent, ...(activeEntryId ? { entryId: activeEntryId } : {}) });
    thread.updatedAt = Date.now();
    bridge.trimAiHistory(thread);
    bridge.refreshThreadUi();
    return;
  }
  const primaryEntry = (() => {
    if (normalizedMentions.length === 1) {
      const m = normalizedMentions[0];
      const hit = reachableEntries.find(
        (e) => e.hostKey.toLowerCase() === m.hostKey.toLowerCase() || e.name.toLowerCase() === m.label.toLowerCase(),
      );
      if (hit) return hit;
    }
    return reachableEntries[0];
  })();
  const session = primaryEntry?.session || binding?.session;
  const isMultiTurn = runScope.length > 1;
  const ctrl = new AbortController();
  const agentRun = {
    ctrl,
    runScope,
    runExecMode,
    touchedHosts: new Set(),
    targetNoticeEl: null,
    scopeChangeNoticeEl: null,
    firstStepEl: null,
  };
  thread.agentRun = agentRun;
  if (thread.id === state.activeThreadId) bridge.setAiBusy(true);
  bridge.refreshThreadUi();
  const guard = createRunGuard({ thread, agentRun, ctrl, runScope, state });
  const { isActive, hostStillAllowed, staleResult } = guard;
  const host = session?.host || primaryEntry?.host || {};
  const getTurnMode = () => (host.aiAccess === 'manual' ? 'manual' : (thread.agentRun?.runExecMode || threadExecMode(thread)));
  const buildScopeInfo = (names, mode, fallbackSingle = '') => {
    const totalHosts = Math.max(1, runScope.length);
    const modeLabel = EXEC_MODE_LABELS[mode] || '手动确认';
    const multi = totalHosts > 1;
    return {
      hosts: names,
      totalHosts,
      modeLabel,
      multi,
      text: multi ? `${totalHosts} 台主机 · ${modeLabel}` : `${names[0] || fallbackSingle} · ${modeLabel}`,
      tip: names.join('、'),
    };
  };
  const recordTouchedHost = (hostName) => {
    if (!hostName || !thread.agentRun) return;
    thread.agentRun.touchedHosts.add(hostName);
    const scopeInfo = buildScopeInfo([...thread.agentRun.touchedHosts], getTurnMode());
    thread.agentRun.scopeInfo = scopeInfo;
    bridge.setTurnScope(thread, scopeInfo);
  };
  const demoteHost = (hostKey, reason) => {
    const key = String(hostKey || '').trim();
    if (!key) return;
    const rec = hostIndex.get(key.toLowerCase());
    const name = rec?.hostName || hostLabelOf(hostForKey(key)) || key;
    const idx = reachableEntries.findIndex((e) => String(e.hostKey).toLowerCase() === key.toLowerCase());
    const entry = idx >= 0 ? reachableEntries.splice(idx, 1)[0] : null;
    if (entry) {
      entry.unreachable = true;
      entry.errorText = reason || '会话已断开';
      unreachableEntries.push(entry);
      const nIdx = connectedScopeNames.indexOf(entry.name);
      if (nIdx >= 0) connectedScopeNames.splice(nIdx, 1);
      const sIdx = runScope.indexOf(entry.hostKey);
      if (sIdx >= 0) runScope.splice(sIdx, 1);
      const sid = entry.session?.sessionId;
      const aIdx = sid ? allowedIds.indexOf(sid) : -1;
      if (aIdx >= 0) allowedIds.splice(aIdx, 1);
    }
    for (const k of [...hostIndex.keys()]) {
      if (hostIndex.get(k)?.hostName === name) hostIndex.delete(k);
    }
    if (thread.hostId && String(thread.hostId).toLowerCase() === key.toLowerCase()) {
      const next = threadScope(thread, state.hosts).find((k) => k.toLowerCase() !== key.toLowerCase());
      if (next) {
        thread.hostId = next;
        const nextHost = hostForKey(next);
        if (nextHost) thread.hostName = hostLabelOf(nextHost);
      }
    }
    bridge.appendToThreadView(thread, createAiNoticeElement({
      kind: 'link-lost',
      level: 'warn',
      iconName: 'alert',
      text: `${name} 连接已断开（${reason || '会话已断开'}），已停止在本轮向它执行命令`,
      actions: [
        {
          label: '重连',
          action: 'reconnect-host',
          className: 'is-lost-primary',
          onClick: async (_e, row) => {
            const res = await reviveLink(thread, key, { force: true }).catch(() => null);
            if (res?.ok) {
              if (res?.added) resetScopeGuards(thread);
              syncHostIndex(key, res.sessionId);
              if (row.__label) row.__label.textContent = `${name} 已重新连接，可在下一条消息继续使用`;
              row.dataset.level = 'info';
              row.querySelector('.ai-notice-actions')?.remove();
            } else if (row.__label) {
              row.__label.textContent = `${name} 重连失败：${res?.error || '连接失败'}`;
            }
            syncScopeUi(true);
          },
        },
        {
          label: '移出范围',
          action: 'remove-lost-host',
          className: 'is-lost-ghost',
          onClick: async (_e, row) => {
            await unlinkHost(thread, key).catch(() => {});
            // 移出范围 = 真实改变 thread.scope：授权/污点清零、full 档按全局默认降级、落盘。
            resetScopeGuards(thread);
            if (row.__label) row.__label.textContent = `${name} 已移出本会话主机范围`;
            row.querySelector('.ai-notice-actions')?.remove();
            syncScopeUi(true);
          },
        },
      ],
    }));
    if (isActive()) bridge.aiStickScroll();
    syncScopeUi(true);
  };
  const baseAdapter = createAgentAdapter({
    hostCount: () => (isMultiTurn ? Math.max(1, scopeEntries.length) : 1),
    mount: (node) => {
      const isStep = !!node?.classList?.contains?.('ai-step');
      if (!isStep) {
        bridge.appendToThreadView(thread, node);
        return;
      }
      const host = bridge.mountAgentStep(thread, node);
      if (thread.agentRun && !thread.agentRun.firstStepEl) thread.agentRun.firstStepEl = host;
    },
    onGrow: () => {
      bridge.refreshLiveSteps(thread);
      if (isActive()) bridge.aiStickScroll();
    },
    isActive,
    setPending: (on, background) => {
      thread.pendingConfirm = !!on;
      if (on && background) {
        thread.unread = true;
        toast(`后台会话「${thread.title || '新对话'}」有命令等待确认`, 'info');
      }
      bridge.refreshThreadUi();
    },
    onRunAndAuto: () => {
      thread.execMode = 'auto';
      thread.autoAcked = true;
      if (thread.agentRun) thread.agentRun.runExecMode = 'auto';
      refreshAgentHostBar();
    },
    canAllow: () => !isMultiTurn && getTurnMode() === 'auto' && session?.host?.aiAccess !== 'manual',
    onAllowAlways: (allowable) => { addGrant(thread, allowable); refreshAgentHostBar(); },
    audit: (e) => api('ai:tool-audit', {
      ...e,
      sessionId: e.sessionId || primaryEntry?.session?.sessionId || session?.sessionId,
      host: e.host || primaryEntry?.name || hostLabelOf(session?.host),
    }).catch(() => {}),
    canUseSaved: () => !!(session?.host?.hasPassword || session?.host?.password),
    onReconnectHost: async (hostKey) => {
      const key = String(hostKey || '').trim();
      if (!key) return false;
      const revived = await reviveLink(thread, key, { force: true }).catch(() => null);
      const ok = !!revived?.ok;
      if (ok) {
        if (revived?.added) resetScopeGuards(thread);
        syncHostIndex(key, revived.sessionId);
      }
      syncScopeUi();
      return ok;
    },
    onRollbackEdit: async ({ step, written }) => {
      const wantedHost = step?.hostKey || step?.hostName || step?.args?.host;
      const target = resolveExecSession({ args: { host: wantedHost } });
      if (target.error) return { status: 'error', code: target.code || 'out_of_scope', message: target.error };
      let res = null;
      try {
        res = await executeLiveRollback({
          thread,
          state,
          target,
          written,
          getLiveScope: () => threadScope(thread, state.hosts),
          getLiveSession: (k) => connectedSessionForKey(k),
          invokeRollback: (payload) => api('ai:rollback-edit', payload),
          reviveLink,
          syncHostIndex,
        });
      } catch (e) {
        return { status: 'error', message: e?.message || String(e) };
      }
      if (res?.status === 'done') {
        bridge.recordThreadEntry(thread, {
          kind: 'tool',
          name: 'edit_file',
          command: `回滚 ${written.path}`,
          text: `已恢复 ${written.path} 的原文件与权限（SHA256 ${String(res.restoredSha || '').slice(0, 12)}…）`,
        });
        bridge.refreshThreadUi();
      }
      return res;
    },
  });
  const resolveExecSession = (req) => {
    const wanted = String(req.args?.host || '').trim();
    if (wanted) {
      const cleanWanted = wanted.replace(/^@/, '').trim();
      const check = validateToolHost({
        runScope,
        requested: cleanWanted,
        hosts: state.hosts,
      });
      const link = hostIndex.get(cleanWanted.toLowerCase())
        || (check.ok && check.hostKey ? hostIndex.get(String(check.hostKey).toLowerCase()) : null);
      if (!check.ok && !link) {
        return {
          code: 'out_of_scope',
          error: `越界拒绝：主机「${cleanWanted}」不在本会话允许范围（${connectedScopeNames.join('、') || '无'}）内，已拒绝连接与执行。`,
        };
      }
      if (!link || link.status !== 'connected') {
        const unreach = unreachableEntries.find(
          (u) => u.hostKey.toLowerCase() === cleanWanted.toLowerCase() || u.name.toLowerCase() === cleanWanted.toLowerCase(),
        );
        if (unreach) {
          return {
            code: 'host_unreachable',
            error: `主机「${unreach.name}」当前不可达（${unreach.errorText || '连接超时'}）。当前可用主机：${connectedScopeNames.join('、') || '（无）'}`,
          };
        }
        return {
          code: 'out_of_scope',
          error: `越界拒绝：主机「${cleanWanted}」不在本会话允许范围（${connectedScopeNames.join('、') || '无'}）内，已拒绝连接与执行。`,
        };
      }
      return {
        sessionId: resolveLiveSid(link.hostKey, link.sessionId),
        hostKey: link.hostKey,
        hostName: link.hostName,
      };
    }
    const hostKey = primaryEntry?.hostKey || '';
    return {
      sessionId: resolveLiveSid(hostKey, primaryEntry?.session?.sessionId) || req.sessionId,
      hostKey,
      hostName: primaryEntry?.name || hostLabelOf(host) || '',
    };
  };
  const turnToken = bridge.beginAiTurn(thread);
  {
    const names = runScope.map((k) => hostLabelOf(hostForKey(k)) || k);
    const initialScope = buildScopeInfo(names, runExecMode, hostLabelOf(host) || '本机');
    thread.agentRun.scopeInfo = initialScope;
    bridge.setTurnScope(thread, initialScope);
  }
  try {
    await runAgentTurn({
      thread,
      userMessage: activeContent,
      entryId: activeEntryId,
      systemPrompt: buildHostSystemPrompt({
        hostName: primaryEntry?.name || hostLabelOf(host),
        user: host.username,
        isRoot: host.username === 'root',
        os: thread.hostOs,
        cwd: session?.remoteCwd,
        execMode: getTurnMode(),
        linkedHosts: isMultiTurn ? connectedScopeNames : null,
        scopeHosts: scopeEntries,
        mentions: normalizedMentions,
      }),
      tools: isMultiTurn ? AI_AGENT_TOOLS_MULTI : AI_AGENT_TOOLS,
      sessionId: session?.sessionId,
      scopeHosts: reachableEntries,
      getMode: getTurnMode,
      chat: (req) => agentChat(thread, { ...req, scopeHosts: reachableEntries, isMultiTurn }),
      execTool: async (req) => {
        const target = resolveExecSession(req);
        if (target.error) {
          return {
            status: 'error',
            code: target.code || 'out_of_scope',
            message: target.error,
          };
        }
        recordTouchedHost(target.hostName);
        const policy = req.tool === 'exec'
          ? {
            allow: !isMultiTurn && req.mode !== 'manual'
              ? (thread.allowlist || []).map(({ rule, key }) => ({ rule, key }))
              : [],
            tainted: isMultiTurn ? [] : (thread.taint || []),
          }
          : {};
        const send = (sessionId) => {
          const built = buildScopedToolPayload(
            { ...req, ...policy },
            { sessionId, hostKey: target.hostKey, runScope, linkedSessions: allowedIds },
          );
          if (!built.ok) return Promise.resolve(built.error);
          return api('ai:tool-exec', built.payload);
        };
        const res = await recoverGoneTarget({
          target,
          thread,
          send,
          reviveLink,
          getLiveSessionId: (key) => connectedSessionForKey(key)?.sessionId || null,
          hostStillAllowed,
          allowedIds,
          syncHostIndex,
          demoteHost,
          staleResult,
        });
        if (res && typeof res === 'object') {
          if (!res.host && target.hostName) res.host = target.hostName;
          if (!res.hostKey && target.hostKey) res.hostKey = target.hostKey;
        }
        if (req.tool === 'host_info' && res?.meta?.os && !isMultiTurn) thread.hostOs = res.meta.os;
        if (!isMultiTurn && Array.isArray(res?.downloads) && res.downloads.length) addTaint(thread, res.downloads);
        return res;
      },
      cancelTool: (toolRunId) => api('ai:tool-cancel', { toolRunId }),
      readTerminal: (lines) => {
        const targetKey = primaryEntry?.hostKey || '';
        const target = terminalForHost(targetKey);
        if (!target) {
          return `主机「${primaryEntry?.name || targetKey || '当前主机'}」没有打开终端标签，读不到屏幕内容。`
            + '可以打开该主机的终端后重试，或改用 exec 直接查看日志/命令输出。';
        }
        return readTerminalLines(target, lines);
      },
      onEditWritten: ({ step, res }) => {
        bridge.recordAgentEditWritten(thread, step, res);
      },
      adapter: {
        ...baseAdapter,
        stepStart: (step) => {
          if (step && !step.hostName && !step.args?.host && primaryEntry?.name) {
            step.hostName = primaryEntry.name;
            step.hostKey = primaryEntry.hostKey;
          }
          baseAdapter.stepStart(step);
        },
        stepEnd: (step, res) => {
          baseAdapter.stepEnd(step, res);
          bridge.recordAgentToolStep(thread, step, res);
        },
        onOutOfScope: ({ args, count, max }) => {
          const wantedHost = String(args?.host || '').replace(/^@/, '').trim() || '未知主机';
          if (count >= max) {
            const abortNotice = createAiNoticeElement({
              kind: 'oob-abort',
              level: 'danger',
              iconName: 'alert',
              text: `模型连续 ${count} 次尝试操作范围外主机（@${wantedHost}），已自动中止本轮执行`,
            });
            bridge.appendToThreadView(thread, abortNotice);
          } else {
            const warnNotice = createAiNoticeElement({
              kind: 'oob-warn',
              level: 'warn',
              iconName: 'alert',
              text: `已拦截范围外主机请求 @${wantedHost}（不在本轮允许范围：${connectedScopeNames.join('、') || '无'}）`,
            });
            bridge.appendToThreadView(thread, warnNotice);
          }
          if (isActive()) bridge.aiStickScroll();
        },
        onToolsUnsupported: () => toast('当前模型不支持工具调用，本次改为普通对话', 'info'),
      },
      signal: ctrl.signal,
      sudoCache,
      sessionIdForHost: (hostName) => {
        const wanted = String(hostName || '').replace(/^@/, '').trim().toLowerCase();
        if (!wanted) {
          return resolveLiveSid(primaryEntry?.hostKey || '', primaryEntry?.session?.sessionId || session?.sessionId);
        }
        const rec = hostIndex.get(wanted);
        return rec ? resolveLiveSid(rec.hostKey, rec.sessionId) : null;
      },
      uuid: () => crypto.randomUUID(),
    });
  } finally {
    bridge.endAiTurn(thread, turnToken);
    thread.agentRun = null;
    thread.pendingConfirm = false;
    thread.updatedAt = Date.now();
    bridge.trimAiHistory(thread);
    if (thread.id === state.activeThreadId) bridge.setAiBusy(false);
    else thread.unread = true;
    bridge.refreshThreadUi();
  }
}
