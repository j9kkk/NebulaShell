import { compactThread, detectSecretsViaIpc, draftPathRefs, draftSecretHint, explicitTextOf, guardDraftPaths, guardDraftSecrets, hideAiChipWarn, isCompactCommandDraft, needsCompaction, runManualCompact, showAiSecretWarn, takePendingSecretSend } from './compact-guard.js';
import { savedModels } from './config.js';
import { releaseConfirmAnchor } from './confirm-anchor.js';
import { updateAiContextIndicator } from './context-meter.js';
import {
  chipAnchorMatchesText,
  explainPromptOf,
  historyMatchesTurnContent,
  isRetryTailTurn,
  isSummaryHistoryMsg,
  isUserTimelineEntry,
  rebuildHistoryFromEntries,
  resolveEditedMentions,
} from './edit-helpers.js';
import { aiBodyOf, normalizeMentionItems } from './message-dom.js';
import { aiRequest } from './request.js';
import { clearBubbleState, markBubblePending, renderAiMessage, setSendSubmitting } from './stream.js';
import { attachHistoryChips, focusAiInput } from './thread-ui.js';
import { activeAiThread, deriveThreadTitle, messageEntryOf, recordThreadEntry, scheduleThreadPersist, threadBusy, trimAiHistory } from './threads.js';
import { aiBridge } from './bridge.js';
import { $, copyText, showCtxMenu, state, toast } from '../core.js';
import { ctxSections } from '../../shared/menu-spec.js';
import { clearComposer, getComposerChips, getComposerMentions, getComposerText, setComposerSegs } from '../ai-composer.js';
import { AI_SYSTEM_PROMPT } from '../../shared/ai-presets.js';
import { redactSecrets, secretKinds } from '../../shared/ai-secrets.js';
import { threadEntriesOf } from '../../shared/ai-thread-store.js';
import { isImeKeydown } from '../../shared/ime.js';
import { estimateMessageTokens } from '../../shared/ai-context-reasoning.js';
import { agentAvailable, agentBinding, runAgentSend, syncComposerScopeCheck } from '../ai-agent-run.js';

/// 编辑/重发/重新生成的前置可发送校验：在任何截断或持久化前执行，防止被拒后丢历史。
function ensureCanResend(thread) {
  if (!savedModels().length) {
    toast('请先配置 AI 模型', 'error');
    aiBridge.openAiSettings();
    return false;
  }
  if (!thread || thread !== activeAiThread()) return false;
  if (threadBusy(thread)) {
    toast('AI 正在处理中，请稍候或先停止', 'error');
    return false;
  }
  return true;
}


/// 发送入口：先落提交过渡态再进真正的发送流程，任何早退路径都在 finally 里还原。
/// （agent 回合走 runAgentSend，请求一开始就由 setAiBusy 接管；纯聊天则一路锁到流式结束。）
export async function aiSend(rawText, mode, opts) {
  setSendSubmitting(true);
  try {
    return await aiSendInner(rawText, mode, opts);
  } finally {
    setSendSubmitting(false);
  }
}


async function aiSendInner(rawText, mode, opts) {
  // 未配置模型时不必发注定失败的请求:提示后直达 AI 设置
  if (!savedModels().length) {
    toast('请先配置 AI 模型', 'error');
    aiBridge.openAiSettings();
    return;
  }

  aiBridge.ensureDefaultAiThread();
  const thread = activeAiThread();

  // `/compact` 是斜杠指令,不是消息:命中就清空输入框、直接压缩,绝不发给模型。
  // 放在忙碌检查之前 —— 忙碌态要提示「生成结束后才能压缩」,而不是笼统的「正在处理中」。
  // 只拦「直接输入」这一路:显式传入正文(重发 / 解释选区 / 诊断)时输入框内容无关。
  if (isCompactCommandDraft() && !explicitTextOf(rawText)) {
    const input = $('#ai-input');
    if (input) clearComposer(input);
    if (thread) thread.draft = '';
    syncComposerScopeCheck();
    await runManualCompact(thread);
    return;
  }

  if (threadBusy(thread)) return toast('AI 正在处理中，请稍候或先停止', 'error');

  // F21：支持直接传入 { text, mentions } 对象，草稿 / sendBlocked / 重发均不丢 mentions
  const rawIsObj = rawText && typeof rawText === 'object' && !Array.isArray(rawText);
  const rawStr = rawIsObj ? String(rawText.text ?? '') : String(rawText ?? '');
  const isFromInput = !rawStr.trim() && !(rawIsObj && Array.isArray(rawText.mentions) && rawText.mentions.length);
  if (isFromInput && syncComposerScopeCheck() > 0) {
    return;
  }
  // D2-1 第三层守卫（先于凭据二选一）：手打进正文的 `@主机:/路径` 命中 Deny 就是硬拦，
  // 即使上一轮是「仍按原文发送凭据」也不许绕过 —— secretAck 只对凭据生效，不放行路径。
  if (isFromInput) {
    const draftText = getComposerText($('#ai-input'));
    if (draftPathRefs(draftText).length) {
      const denied = await guardDraftPaths(draftText);
      if (denied.length) {
        toast(`「${denied[0]}」属于禁止引用的敏感路径，已拦截发送`, 'error');
        return;
      }
    }
  }
  // D2-3 输入侧凭据守卫：草稿/终端选区 chip 命中 PEM、令牌、URL 口令、密码键值时，
  // 不静默外发，也不静默拦截 —— 在 #ai-chip-warn 里给「自动脱敏 / 仍按原文」二选一。
  // 干净草稿全程同步放行（不额外 await），普通提问的建请求时机保持不变。
  if (isFromInput && !opts?.secretAck) {
    const hint = draftSecretHint();
    if (hint) {
      const verdict = await guardDraftSecrets(hint);
      if (verdict.blocked) return;
    }
  }
  let text = rawStr.trim();
  let effectiveMode = mode;
  let effectiveMd = !!(opts && opts.md);
  let effectiveTitle = opts?.title;
  let mentions = Array.isArray(opts?.mentions)
    ? opts.mentions
    : (rawIsObj && Array.isArray(rawText.mentions) ? rawText.mentions : []);
  let inputChips = Array.isArray(opts?.chips) ? opts.chips : [];
  if (!text) {
    const input = $('#ai-input');
    text = getComposerText(input).trim();
    if (!inputChips.length) {
      inputChips = typeof getComposerChips === 'function' ? getComposerChips(input) : [];
    }
    if (!mentions.length) {
      mentions = inputChips.length
        ? inputChips
          .filter((c) => !c.out && (!c.kind || c.kind === 'host'))
          .map((c) => ({ hostKey: c.hostKey, label: c.hostName || c.label || c.hostKey }))
        : getComposerMentions(input);
    }
  }
  if (!text) return;

  const useAgent = !!(thread && !opts?.noTools && agentAvailable(thread));
  const editCtx = opts?.editContext || null;

  // 辅助函数：落定首条自动标题 + 记录 user entry，并返回规范化后的发送载荷。
  // Agent 模式下且存在 editCtx 时会延迟到 runAgentSend 通过所有主机预检后再调用，
  // 从而保证主机不可达 / scope 异常绝不会擦除原对话历史。
  const applyTitleAndRecordUser = (nextMode, nextMd, nextTitle, nextMentions, nextChips) => {
    let nextContent = text;
    let finalMd = !!nextMd;
    if (nextMode === 'explain') {
      nextContent = explainPromptOf(text);
      finalMd = true;
    }
    if (thread && !thread.manualTitle && (thread.autoTitle || thread.title === '新对话' || !thread.title)) {
      if (nextTitle) {
        thread.title = deriveThreadTitle(nextTitle);
        thread.autoTitle = false;
      } else if (nextMode === 'explain') {
        thread.title = deriveThreadTitle('解释：' + text);
        thread.autoTitle = false;
      } else if (nextMode === 'diagnose') {
        thread.title = deriveThreadTitle('诊断：' + text);
        thread.autoTitle = false;
      } else {
        thread.title = deriveThreadTitle(text);
        thread.autoTitle = false;
      }
      aiBridge.refreshThreadUi();
    }
    if (thread) thread.updatedAt = Date.now();
    const entry = thread
      ? recordThreadEntry(thread, messageEntryOf(text, {
        role: 'user',
        mentions: nextMentions,
        chips: nextChips,
        mode: nextMode || '',
        md: finalMd,
        title: nextTitle || '',
      }))
      : null;
    const resolved = Array.isArray(entry?.chips) && entry.chips.length
      ? entry.chips
      : (Array.isArray(nextChips) ? nextChips : []);
    return { content: nextContent, userMd: finalMd, userEntry: entry, resolvedChips: resolved };
  };

  if (editCtx) {
    if (editCtx.thread !== thread || (editCtx.isStillValid && !editCtx.isStillValid())) return;
  }

  // Agent 模式 + 延迟截断（编辑 / 重新生成 / 末尾失败重发）：
  // 先把预检交给 runAgentSend，待 hasValidRawThreadScope 与主机可达校验通过后，
  // 才在 beforeCommit 里原子执行截断、关编辑框、更新标题、落库 userEntry，并按需执行自动压缩。
  if (useAgent && editCtx) {
    const startClearEpoch = thread.__clearEpoch || 0;
    const wasTracked = !!(state.aiThreads && state.aiThreads.has(thread.id));
    const beforeCommit = async () => {
      if (editCtx.thread !== thread || thread !== activeAiThread() || threadBusy(thread)) return false;
      if (thread.__deleting || startClearEpoch !== (thread.__clearEpoch || 0) || (wasTracked && !state.aiThreads?.has(thread.id))) return false;
      if (editCtx.isStillValid && !editCtx.isStillValid()) return false;
      // 延迟预检期间若有新对话到达，末尾失败重发不再截断原历史，降级为末尾新发一轮以保住新消息。
      const shouldTruncate = !editCtx.retryRootNode || isRetryTailTurn(thread, editCtx.bubble, editCtx.retryRootNode);
      let nextMode = effectiveMode;
      let nextMd = effectiveMd;
      let nextTitle = effectiveTitle;
      let normMentions = normalizeMentionItems(mentions);
      let nextChips = inputChips;
      if (shouldTruncate) {
        const res = truncateThreadFromUserBubble(thread, editCtx.bubble, {
          filterChipsForText: editCtx.filterChips ? text : null,
        });
        if (!res.ok) {
          if (res.busy) toast('AI 正在处理中，请稍候或先停止', 'error');
          else if (!res.noModel) {
            editCtx.close?.();
            toast('这轮对话已不在当前历史里', 'error');
          }
          return false;
        }
        editCtx.close?.();
        nextMode = res.mode;
        nextMd = res.md || (editCtx.autoMdFence && /```/.test(text));
        nextTitle = res.title;
        normMentions = normalizeMentionItems(res.mentions);
        nextChips = res.chips;
      } else {
        editCtx.close?.();
      }
      const { content: nextContent, userMd: finalMd, userEntry, resolvedChips } = applyTitleAndRecordUser(
        nextMode,
        nextMd,
        nextTitle,
        normMentions,
        nextChips,
      );
      const clearEpochBeforeCompact = thread.__clearEpoch || 0;
      if (needsCompaction(thread, estimateMessageTokens({ role: 'user', content: nextContent }))) {
        await compactThread(thread);
        const cleared = !!thread.__deleting
          || clearEpochBeforeCompact !== (thread.__clearEpoch || 0)
          || (wasTracked && !state.aiThreads?.has(thread.id))
          || (userEntry && !threadEntriesOf(thread).includes(userEntry));
        if (cleared) return false;
      }
      if (thread.__deleting) return false;
      return {
        ok: true,
        content: nextContent,
        display: text,
        md: finalMd,
        mentions: normMentions,
        entryId: userEntry?.id || '',
        chips: resolvedChips,
        mode: nextMode || '',
        title: nextTitle || '',
      };
    };
    const previewMentions = normalizeMentionItems(mentions);
    return runAgentSend(thread, agentBinding(thread), {
      content: effectiveMode === 'explain' ? explainPromptOf(text) : text,
      display: text,
      md: effectiveMd || effectiveMode === 'explain',
      mentions: previewMentions,
      mode: effectiveMode || '',
      title: effectiveTitle || '',
      attachChips: attachHistoryChips,
      beforeCommit,
    });
  }

  // 非 Agent 路径（纯聊天）的编辑/重发/重新生成：同步执行截断并收起编辑框
  if (editCtx) {
    const shouldTruncate = !editCtx.retryRootNode || isRetryTailTurn(thread, editCtx.bubble, editCtx.retryRootNode);
    if (shouldTruncate) {
      const res = truncateThreadFromUserBubble(thread, editCtx.bubble, {
        filterChipsForText: editCtx.filterChips ? text : null,
      });
      if (!res.ok) {
        if (res.busy) toast('AI 正在处理中，请稍候或先停止', 'error');
        else if (!res.noModel) {
          editCtx.close?.();
          toast('这轮对话已不在当前历史里', 'error');
        }
        return;
      }
      editCtx.close?.();
      effectiveMode = res.mode;
      effectiveMd = res.md || (editCtx.autoMdFence && /```/.test(text));
      effectiveTitle = res.title;
      mentions = res.mentions;
      inputChips = res.chips;
    } else {
      editCtx.close?.();
    }
  }

  mentions = normalizeMentionItems(mentions);

  if (thread) thread.sendBlocked = null;

  if (isFromInput) {
    const input = $('#ai-input');
    if (input) clearComposer(input);
    if (thread) thread.draft = '';
    syncComposerScopeCheck();
  }

  const { content, userMd, userEntry, resolvedChips } = applyTitleAndRecordUser(
    effectiveMode,
    effectiveMd,
    effectiveTitle,
    mentions,
    inputChips,
  );

  // 发送前自动压缩:历史逼近窗口上限时,先让模型把较早轮次摘要成一段,
  // 否则这一轮会在 trimMessagesForContext 里被静默丢弃旧消息。
  // 压缩失败不拦发送 —— 发送前还有按 token 裁剪兜底。
  // 只有真的要压缩才 await:无压缩需求时保持 aiSend 的同步建请求语义
  // (user 消息立即落历史、气泡立即挂出),否则会被推迟一个微任务。
  if (thread && needsCompaction(thread, estimateMessageTokens({ role: 'user', content }))) {
    const clearEpochBeforeCompact = thread.__clearEpoch || 0;
    const wasTracked = !!(state.aiThreads && state.aiThreads.has(thread.id));
    await compactThread(thread);
    const cleared = !!thread.__deleting
      || clearEpochBeforeCompact !== (thread.__clearEpoch || 0)
      || (wasTracked && !state.aiThreads?.has(thread.id))
      || (userEntry && !threadEntriesOf(thread).includes(userEntry));
    if (cleared) return;
  }

  // 绑定了可操作主机范围、模型支持工具：走工具回合
  // (AI 可直接读日志、执行命令)。纯对话模式走下面的普通对话路径。
  if (useAgent) {
    return runAgentSend(thread, agentBinding(thread), {
      content,
      display: text,
      md: userMd,
      mentions,
      entryId: userEntry?.id || '',
      chips: resolvedChips,
      mode: effectiveMode || '',
      title: effectiveTitle || '',
      attachChips: attachHistoryChips,
    });
  }

  const userMsg = { role: 'user', content, ...(userEntry?.id ? { entryId: userEntry.id } : {}) };
  const historyList = thread ? thread.history : [];
  const messages = [{ role: 'system', content: AI_SYSTEM_PROMPT }, ...historyList, userMsg];
  historyList.push(userMsg);
  trimAiHistory(thread);
  const userBubble = renderAiMessage('user', text, { md: userMd, mentions, thread });
  // 记录发起参数与 entryId:编辑重发 / 失败重发按原样重建这次发送并精准对齐双轨
  if (userEntry?.id) userBubble.dataset.entryId = userEntry.id;
  userBubble.dataset.aiMode = effectiveMode || '';
  userBubble.dataset.aiMd = userMd ? '1' : '0';
  if (effectiveTitle) userBubble.dataset.aiTitle = effectiveTitle;
  if (resolvedChips.length) {
    userBubble.__chips = resolvedChips;
    attachHistoryChips(userBubble, resolvedChips);
  }
  // 占位在创建气泡的同一帧挂上(spinner + "正在思考…"):
  // 若先 append 空气泡再补等待态,失败路径会把一颗空壳气泡留在对话里。
  const bubble = renderAiMessage('assistant', '');
  markBubblePending(bubble);

  const r = await aiRequest(messages, bubble, undefined, { thread });
  // ai:error 已把(部分回复+错误)写进气泡,这里只在气泡还空着(同步失败)时补写
  clearBubbleState(bubble);
  const body = aiBodyOf(bubble);
  if (r && r.error && body && !body.textContent) {
    body.textContent = '⚠️ ' + r.error;
  }
  // 彻底无内容的气泡(请求被拒/空响应)直接移除:留着就是一颗空心扁气泡
  if (body && !body.textContent && !body.querySelector('img,pre,table')) {
    bubble.remove();
  }
}


/// 失败气泡上的「重发」:把这条失败回合从会话历史里截掉,再按原文本重新
/// 走一次 aiSend —— 对所有失败来源(超时/HTTP/流错误)通用,也覆盖 diagnose/
/// explain 等 mode(记录在用户气泡的 dataset 上)。
/// 截断而不是追加,是因为失败时用户消息已经 push 进 history(aiSend 发请求前
/// 落库),直接再发会产生两条相同的 user 消息。
export function retryFailedMessage(bubble) {
  const thread = activeAiThread();
  if (!ensureCanResend(thread)) return;
  // 失败助手气泡可能包在 .ai-turn-group 里：先找到容器级节点，再向前找用户气泡
  let rootNode = bubble;
  while (rootNode?.parentNode && rootNode.parentNode !== thread.containerEl) {
    rootNode = rootNode.parentNode;
  }
  let userBubble = null;
  let node = rootNode?.previousElementSibling;
  while (node) {
    if (node.dataset?.role === 'user') { userBubble = node; break; }
    node = node.previousElementSibling;
  }
  if (!userBubble) return;
  const raw = String(userBubble.__raw ?? '').trim();
  if (!raw) return;

  const entryId = userBubble.dataset?.entryId || '';
  const origEntry = entryId ? threadEntriesOf(thread).find((e) => e?.id === entryId) : null;
  const mentions = Array.isArray(userBubble.__mentions) && userBubble.__mentions.length
    ? userBubble.__mentions
    : (Array.isArray(origEntry?.mentions) ? origEntry.mentions : undefined);
  const chips = Array.isArray(userBubble.__chips) && userBubble.__chips.length
    ? userBubble.__chips
    : (Array.isArray(origEntry?.chips) ? origEntry.chips : undefined);
  const retryMode = userBubble.dataset?.aiMode || origEntry?.mode || '';
  const retryMd = userBubble.dataset?.aiMd === '1' || (userBubble.dataset?.aiMd == null && !!origEntry?.md);
  const retryTitle = userBubble.dataset?.aiTitle || origEntry?.title || undefined;

  // 仅当重发的是「末尾失败回合」（DOM 与 entries 均无更晚条目）时才截断原失败回合；
  // 若后面已有更新的对话/条目，绝不抹掉后续轮次，保留历史并在末尾以原参数重新发送。
  if (!isRetryTailTurn(thread, userBubble, rootNode)) {
    aiSend(raw, retryMode, {
      md: retryMd,
      title: retryTitle,
      mentions,
      chips,
    });
    return;
  }

  aiSend(raw, retryMode, {
    md: retryMd,
    title: retryTitle,
    mentions,
    chips,
    editContext: { thread, bubble: userBubble, filterChips: false, retryRootNode: rootNode },
  });
}

/* ---------------- 气泡右键菜单 / 引用 / 重新生成 / 原地编辑重发 (D1-5) ----------------
   复用全局 #ctx-menu(单一菜单实现,菜单文案与 ↑↓/Esc 焦点行为不再各写一套)。
   右键入口在 entry.js 的全局 contextmenu 监听里,这里只负责菜单内容与动作。 */


/// 气泡内当前划选的文字。selection 不在这个气泡里就返回空串 ——
/// 用户在别处选着东西时右键助手气泡,不该把那截内容当成"引用"。
function bubbleSelectionText(bubble) {
  try {
    const sel = typeof window !== 'undefined' ? window.getSelection?.() : null;
    if (!sel || sel.isCollapsed) return '';
    const text = String(sel.toString?.() || '').trim();
    if (!text) return '';
    const anchor = sel.anchorNode;
    if (anchor && typeof bubble.contains === 'function' && !bubble.contains(anchor)) return '';
    return text;
  } catch {
    return '';
  }
}


async function copyBubbleText(bubble) {
  const ok = await copyText(bubble?.__raw ?? '');
  toast(ok ? '已复制' : '复制失败：剪贴板不可用', ok ? 'success' : 'error');
}


/// 引用到输入框:优先用划选片段,没有划选就整条正文;引用块用 `> ` 前缀,
/// 保留用户已有的草稿(引用在上、草稿在下),光标仍留在输入框。
function quoteBubbleToComposer(bubble, selection = '') {
  const text = (selection || aiBodyOf(bubble)?.textContent || '').trim();
  if (!text) return;
  const input = $('#ai-input');
  if (!input) return;
  const clipped = text.length > 4000 ? text.slice(0, 4000) + '…' : text;
  const quoted = clipped.split('\n').map((line) => `> ${line}`).join('\n');
  const draft = getComposerText(input) || '';
  setComposerSegs(draft ? `${quoted}\n\n${draft}` : `${quoted}\n\n`, input);
  focusAiInput();
  updateAiContextIndicator();
  // 引用回填同样绕过 input 事件：不同步一次，空对话里的发送钮会一直停在禁用灰圆
  syncComposerScopeCheck();
}


/// 重新生成只对「最后一条回复」有意义:末尾没有用户消息就没什么可重跑。
function isLastAssistantBubble(bubble, thread) {
  if (!thread?.containerEl) return false;
  const bubbles = [...(thread.containerEl.querySelectorAll?.('.ai-msg') || [])];
  for (let i = bubbles.length - 1; i >= 0; i--) {
    if (bubbles[i].dataset?.role === 'assistant') return bubbles[i] === bubble;
  }
  return false;
}


/// 把气泡(含)之后的所有节点从会话视图里摘掉,并同步截断历史。
function truncateThreadAt(thread, bubble) {
  let node = bubble;
  while (node) {
    const next = node.nextElementSibling;
    node.remove?.();
    node = next;
  }
}


/// 统一截断双轨（entries + history）+ DOM + 确认槽 + 立即安排落盘：
/// 由 startEditUserBubble / regenerateLastAnswer / retryFailedMessage 共用。
function truncateThreadFromUserBubble(thread, bubble, { filterChipsForText = null } = {}) {
  if (!thread || !bubble) return { ok: false };
  if (!savedModels().length) return { ok: false, noModel: true };
  if (thread !== activeAiThread() || threadBusy(thread)) return { ok: false, busy: true };

  // 必须用 querySelectorAll('.ai-msg') + filter（测试 mock DOM 不支持复合选择器 .ai-msg.user）
  const userBubbles = [...(thread.containerEl?.querySelectorAll?.('.ai-msg') || [])]
    .filter((n) => n.dataset?.role === 'user');
  const domUserIdx = userBubbles.indexOf(bubble);
  const ordinalFromEnd = domUserIdx >= 0 ? userBubbles.length - domUserIdx : -1;

  const entryId = bubble.dataset?.entryId || '';
  const entries = threadEntriesOf(thread);

  let entryIdx = entryId ? entries.findIndex((e) => e?.id === entryId) : -1;
  if (entryIdx < 0 && !entryId && entries.length > 0 && ordinalFromEnd > 0) {
    const userEntryIndices = [];
    for (let i = 0; i < entries.length; i += 1) {
      if (isUserTimelineEntry(entries[i])) userEntryIndices.push(i);
    }
    const mapped = userEntryIndices.length - ordinalFromEnd;
    if (mapped >= 0 && mapped < userEntryIndices.length) entryIdx = userEntryIndices[mapped];
  }
  const origEntry = entryIdx >= 0 ? entries[entryIdx] : null;
  const rawForMatch = String(bubble.__raw ?? origEntry?.text ?? '');

  const history = Array.isArray(thread.history) ? thread.history : [];
  let histIdx = entryId ? history.findIndex((m) => m?.role === 'user' && m.entryId === entryId) : -1;
  // 只有当气泡本身没有 entryId（旧版无 ID 气泡）时才允许走位置 + 内容校验兜底；
  // 已知 entryId 不在 history 里时，绝不匹配旧的无 ID 轮次，下面直接从 entries 重建。
  if (histIdx < 0 && !entryId) {
    const realUsers = [];
    for (let i = 0; i < history.length; i += 1) {
      if (history[i]?.role === 'user' && !isSummaryHistoryMsg(history[i])) realUsers.push(i);
    }
    if (ordinalFromEnd > 0 && ordinalFromEnd <= realUsers.length) {
      const candIdx = realUsers[realUsers.length - ordinalFromEnd];
      const cand = history[candIdx];
      if (cand && !cand.entryId && historyMatchesTurnContent(cand, rawForMatch)) {
        histIdx = candIdx;
      }
    }
  }

  let rebuilt = false;
  if (histIdx < 0 && entryIdx >= 0) {
    // 被压缩进 SUMMARY_PREFIX、被裁剪或缺失于 history 的轮次：从 entries.slice(0, entryIdx) 确定性重建 history
    rebuildHistoryFromEntries(entries.slice(0, entryIdx), history, userBubbles, trimAiHistory, thread);
    entries.splice(entryIdx);
    rebuilt = true;
  } else if (histIdx < 0) {
    if (entryId) return { ok: false };
    // 脱离容器的孤立旧版测试气泡且 entries 为空时的最后兜底：排除摘要与带 entryId 的条目后按原文倒找
    for (let i = history.length - 1; i >= 0; i -= 1) {
      const m = history[i];
      if (m?.role === 'user' && !isSummaryHistoryMsg(m) && !m.entryId && historyMatchesTurnContent(m, rawForMatch)) {
        histIdx = i;
        break;
      }
    }
    if (histIdx < 0) return { ok: false };
  }

  if (!rebuilt) {
    thread.history = history.slice(0, histIdx);
    if (entryIdx >= 0) entries.splice(entryIdx);
  }

  // 保留 chips 与 mentions；文本编辑时先用最长主机名优先重算 mentions，
  // 再按类型与边界过滤失效文件/主机 chip；重新生成/失败重发则原样保留全部 chips 与 mentions。
  const origChips = Array.isArray(bubble.__chips) && bubble.__chips.length
    ? bubble.__chips
    : (Array.isArray(origEntry?.chips) ? origEntry.chips : []);
  const origMentions = Array.isArray(bubble.__mentions) && bubble.__mentions.length
    ? bubble.__mentions
    : (Array.isArray(origEntry?.mentions) ? origEntry.mentions : []);
  const mentions = filterChipsForText != null
    ? resolveEditedMentions(origMentions, filterChipsForText, state.hosts)
    : origMentions.slice();
  const chips = filterChipsForText != null
    ? origChips.filter((c) => chipAnchorMatchesText(c, filterChipsForText, { hosts: state.hosts, resolvedMentions: mentions }))
    : origChips.slice();

  const mode = bubble.dataset?.aiMode || origEntry?.mode || '';
  const md = bubble.dataset?.aiMd === '1' || (bubble.dataset?.aiMd == null && !!origEntry?.md);
  const title = bubble.dataset?.aiTitle || origEntry?.title || undefined;

  // 截到第 0 轮且标题仍是本轮实际模式的自动提炼值（且未被手动 rename）时，重开 autoTitle
  const isFirstTurn = entryIdx === 0 || (entryIdx < 0 && histIdx === 0 && domUserIdx <= 0);
  if (isFirstTurn && !thread.manualTitle) {
    const expectedAutoTitle = title
      ? deriveThreadTitle(title)
      : (mode === 'explain'
        ? deriveThreadTitle('解释：' + rawForMatch)
        : (mode === 'diagnose'
          ? deriveThreadTitle('诊断：' + rawForMatch)
          : deriveThreadTitle(rawForMatch)));
    if (thread.autoTitle || !thread.title || thread.title === '新对话' || thread.title === expectedAutoTitle) {
      thread.autoTitle = true;
    }
  }

  releaseConfirmAnchor(thread.id);
  thread.pendingConfirm = false;
  truncateThreadAt(thread, turnStartNode(bubble) || bubble);
  thread.updatedAt = Date.now();
  scheduleThreadPersist(thread);

  return { ok: true, mode, md, title, mentions, chips };
}


/// 重新生成最后一条回复:把这一轮(用户气泡 + 作用域条 + 执行过程 + 助手回复)
/// 整个从视图里摘掉,再用原用户消息重发。
/// 重发参数取自用户气泡:mentions 挂在气泡上(__mentions)、模式/标题/Markdown
/// 存在 dataset 里 —— 历史条目只存 role/content,拿它重发会丢 @主机 与诊断语义。
export function regenerateLastAnswer() {
  const thread = activeAiThread();
  if (!thread) return false;
  if (!ensureCanResend(thread)) return false;
  const userBubble = lastUserBubbleOf(thread);
  if (userBubble) {
    const text = String(userBubble.__raw ?? '');
    if (!text) return false;
    aiSend(text, userBubble.dataset?.aiMode || '', {
      md: userBubble.dataset?.aiMd === '1' || /```/.test(text),
      title: userBubble.dataset?.aiTitle || undefined,
      mentions: Array.isArray(userBubble.__mentions) ? userBubble.__mentions : undefined,
      chips: Array.isArray(userBubble.__chips) ? userBubble.__chips : undefined,
      editContext: { thread, bubble: userBubble, filterChips: false, autoMdFence: true },
    });
    return true;
  }
  const idx = thread.history.findLastIndex((m) => m.role === 'user' && !isSummaryHistoryMsg(m));
  if (idx < 0) return false;
  const userMsg = thread.history[idx];
  const anchor = lastAssistantBubbleOf(thread);
  thread.history = thread.history.slice(0, idx);
  if (anchor) truncateThreadAt(thread, anchor);
  scheduleThreadPersist(thread);
  const text = String(userMsg.content ?? '');
  if (!text) return false;
  const mentions = Array.isArray(userMsg.mentions) ? userMsg.mentions : undefined;
  aiSend(text, '', {
    md: /```/.test(text),
    mentions,
  });
  return true;
}


/// 原地编辑用户气泡:展开多行 textarea(自动撑高),保留原有 chip 与 mentions,
/// 保存后经路径与凭据守卫、预检可发送后，再同步截断 entries + history + DOM 并重发。
export function startEditUserBubble(bubble) {
  const thread = activeAiThread();
  if (!bubble || !thread) return;
  if (threadBusy(thread)) return toast('AI 正在处理中，请稍候或先停止', 'error');
  const col = bubble.querySelector?.('.ai-col');
  if (!col || bubble.querySelector('.ai-edit-box')) return;

  // 同线程最多保留 1 个激活中的编辑框
  const existingMsgs = thread.containerEl?.querySelectorAll?.('.ai-msg') || [];
  for (const m of existingMsgs) {
    if (m !== bubble && m.classList?.contains?.('editing')) {
      if (typeof m.__cancelEdit === 'function') m.__cancelEdit();
      else {
        m.querySelector?.('.ai-edit-box')?.remove?.();
        m.classList.remove('editing');
      }
    }
  }

  const editSession = { closed: false, secretWarnOwned: false, revision: 0 };
  thread.__activeEditSession = editSession;

  bubble.classList.add('editing');
  const box = document.createElement('div');
  box.className = 'ai-edit-box';
  const ta = document.createElement('textarea');
  ta.className = 'ai-edit-input';
  ta.rows = 2;
  ta.value = bubble.__raw ?? '';
  ta.setAttribute('aria-label', '编辑这条消息');

  const clearOwnedSecretWarn = () => {
    if (!editSession.secretWarnOwned) return;
    editSession.secretWarnOwned = false;
    takePendingSecretSend();
    hideAiChipWarn();
  };

  const syncHeight = () => {
    if (!ta.style) return;
    ta.style.height = 'auto';
    const sh = ta.scrollHeight || 0;
    const h = Math.min(220, Math.max(56, sh));
    ta.style.height = `${h}px`;
    ta.style.overflowY = sh > 220 ? 'auto' : 'hidden';
  };
  ta.addEventListener('input', () => {
    editSession.revision += 1;
    clearOwnedSecretWarn();
    syncHeight();
  });

  const foot = document.createElement('div');
  foot.className = 'ai-edit-foot';
  const hint = document.createElement('span');
  hint.textContent = '保存后将从这条消息重新开始，后续轮次会被截断';
  const acts = document.createElement('div');
  acts.className = 'ai-edit-acts';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'btn small';
  cancel.textContent = '取消';
  const save = document.createElement('button');
  save.type = 'button';
  save.className = 'btn small primary';
  save.textContent = '保存并重发';
  acts.append(cancel, save);
  foot.append(hint, acts);
  box.append(ta, foot);
  col.appendChild(box);
  syncHeight();

  const close = () => {
    editSession.closed = true;
    if (thread.__activeEditSession === editSession) thread.__activeEditSession = null;
    clearOwnedSecretWarn();
    box.remove();
    bubble.classList.remove('editing');
    if (bubble.__cancelEdit === close) delete bubble.__cancelEdit;
  };
  bubble.__cancelEdit = close;

  const isEditSessionStillValid = () => (
    !editSession.closed
    && thread.__activeEditSession === editSession
    && thread === activeAiThread()
    && bubble.classList.contains('editing')
    && box.parentNode === col
    && box.isConnected !== false
  );

  const isSubmittedSnapshotValid = (expectedText, expectedRevision) => (
    isEditSessionStillValid()
    && editSession.revision === expectedRevision
    && ta.value.trim() === expectedText
  );

  cancel.addEventListener('click', close);
  ta.addEventListener('keydown', (e) => {
    if (e.isComposing || isImeKeydown(e)) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); e.stopPropagation(); save.click(); }
  });

  const commitEdit = (next, submittedRevision) => {
    if (!isSubmittedSnapshotValid(next, submittedRevision)) return;
    if (!ensureCanResend(thread)) return;
    const mentions = resolveEditedMentions(bubble.__mentions, next, state.hosts);
    const pending = aiSend(next, bubble.dataset?.aiMode || '', {
      md: bubble.dataset?.aiMd === '1',
      title: bubble.dataset?.aiTitle || undefined,
      mentions,
      secretAck: true,
      editContext: {
        thread,
        bubble,
        filterChips: true,
        isStillValid: () => isSubmittedSnapshotValid(next, submittedRevision),
        close,
      },
    });
    if (pending && typeof pending.finally === 'function') {
      saving = true;
      pending.finally(() => { saving = false; });
    }
  };

  let saving = false;
  save.addEventListener('click', () => {
    if (saving) return;
    if (thread !== activeAiThread()) { close(); return; }
    if (!isEditSessionStillValid()) return;
    const next = ta.value.trim();
    if (!next) return toast('内容不能为空', 'error');
    if (!ensureCanResend(thread)) return;
    const submittedRevision = editSession.revision;

    const hasPathRefs = draftPathRefs(next).length > 0;
    const localSecret = redactSecrets(next);
    const localKinds = secretKinds(next);
    const hasSecretHint = localSecret.count > 0 || localKinds.length > 0;

    if (!hasPathRefs && !hasSecretHint) {
      commitEdit(next, submittedRevision);
      return;
    }

    saving = true;
    (async () => {
      try {
        if (hasPathRefs) {
          const denied = await guardDraftPaths(next);
          if (!isSubmittedSnapshotValid(next, submittedRevision)) return;
          if (denied.length) {
            toast(`「${denied[0]}」属于禁止引用的敏感路径，已拦截发送`, 'error');
            return;
          }
        }
        if (hasSecretHint) {
          const hit = await detectSecretsViaIpc(next);
          if (!isSubmittedSnapshotValid(next, submittedRevision)) return;
          if (hit.count > 0) {
            editSession.secretWarnOwned = true;
            showAiSecretWarn(hit.kinds.length ? hit.kinds : localKinds, {
              text: next,
              mode: bubble.dataset?.aiMode || '',
              opts: {
                editContext: {
                  thread,
                  bubble,
                  filterChips: true,
                  isStillValid: () => isSubmittedSnapshotValid(next, submittedRevision),
                  close,
                },
              },
            });
            return;
          }
        }
        commitEdit(next, submittedRevision);
      } finally {
        saving = false;
      }
    })();
  });
  ta.focus?.();
  ta.setSelectionRange?.(ta.value.length, ta.value.length);
}


function lastAssistantBubbleOf(thread) {
  const bubbles = [...(thread?.containerEl?.querySelectorAll?.('.ai-msg') || [])];
  for (let i = bubbles.length - 1; i >= 0; i--) {
    if (bubbles[i].dataset?.role === 'assistant') return bubbles[i];
  }
  return null;
}


function lastUserBubbleOf(thread) {
  const bubbles = [...(thread?.containerEl?.querySelectorAll?.('.ai-msg') || [])];
  for (let i = bubbles.length - 1; i >= 0; i--) {
    if (bubbles[i].dataset?.role === 'user') return bubbles[i];
  }
  return null;
}


/// 一轮对话的起点节点:用户气泡本身 + 它前面紧邻的作用域声明条。
/// 截断/重发都要从这里开始摘 —— 只从助手气泡摘会把这轮的用户气泡与
/// 执行过程留在原地,随后 aiSend 再渲染一条用户气泡,视觉上就重复了。
function turnStartNode(bubble) {
  if (!bubble) return null;
  const node = bubble;
  return node;
}


/// 气泡右键菜单入口(entry.js 的全局 contextmenu 监听调用)。
export function openAiBubbleMenu(bubble, x, y) {
  if (!bubble) return;
  const thread = activeAiThread();
  const assistant = bubble.dataset.role === 'assistant';
  if (assistant) {
    const hasSelection = !!bubbleSelectionText(bubble);
    const canRegen = isLastAssistantBubble(bubble, thread) && !threadBusy(thread);
    showCtxMenu(x, y, ctxSections([
      // ① 常用编辑:引用与重新生成(对 AI 回复最常用的两个动作)
      [
        {
          label: hasSelection ? '引用选中内容' : '引用到输入框',
          icon: 'sparkles',
          tooltip: '把这段回复带进输入框继续追问',
          keywords: ['quote', 'reference', 'yy', 'yinyong'],
          command: 'ai.msg.quote',
          run: () => quoteBubbleToComposer(bubble, bubbleSelectionText(bubble)),
        },
        {
          label: '重新生成',
          icon: 'rotate',
          tooltip: '换一个答案重跑最后这条回复',
          keywords: ['regenerate', 'retry', 'cx', 'chongxing'],
          command: 'ai.msg.regenerate',
          disabled: !canRegen,
          reason: threadBusy(thread) ? '生成中，先停止再重新生成' : '只能重新生成最后一条回复',
          run: () => regenerateLastAnswer(),
        },
      ],
      // ④ 复制/移动:整段文本外带
      [
        {
          label: '复制全文',
          icon: 'clipboard',
          tooltip: '复制这条回复的全部文本',
          keywords: ['copy', 'fz', 'fuzhi'],
          command: 'ai.msg.copy',
          run: () => copyBubbleText(bubble),
        },
      ],
    ]), { label: '消息菜单' });
    return;
  }
  showCtxMenu(x, y, ctxSections([
    // ① 常用编辑:改用户自己的提问
    [
      {
        label: '编辑并重发',
        icon: 'pencil',
        tooltip: '改掉这句提问再重新发送',
        keywords: ['edit', 'resend', 'bj', 'bianji'],
        command: 'ai.msg.edit',
        run: () => startEditUserBubble(bubble),
      },
    ],
    // ④ 复制/移动
    [
      {
        label: '复制',
        icon: 'clipboard',
        tooltip: '复制这句提问的文本',
        keywords: ['copy', 'fz', 'fuzhi'],
        command: 'ai.msg.copy',
        run: () => copyBubbleText(bubble),
      },
    ],
  ]), { label: '消息菜单' });
}
