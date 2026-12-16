import { compactThread, draftPathRefs, draftSecretHint, explicitTextOf, guardDraftPaths, guardDraftSecrets, isCompactCommandDraft, needsCompaction, runManualCompact } from './compact-guard.js';
import { savedModels } from './config.js';
import { updateAiContextIndicator } from './context-meter.js';
import { aiBodyOf, normalizeMentionItems } from './message-dom.js';
import { aiRequest } from './request.js';
import { clearBubbleState, markBubblePending, renderAiMessage, setSendSubmitting } from './stream.js';
import { focusAiInput } from './thread-ui.js';
import { activeAiThread, deriveThreadTitle, messageEntryOf, recordThreadEntry, threadBusy, trimAiHistory } from './threads.js';
import { aiBridge } from './bridge.js';
import { $, copyText, showCtxMenu, toast } from '../core.js';
import { icon } from '../../shared/icons.js';
import { ctxSections } from '../../shared/menu-spec.js';
import { clearComposer, getComposerChips, getComposerMentions, getComposerText, setComposerSegs } from '../ai-composer.js';
import { AI_SYSTEM_PROMPT } from '../../shared/ai-presets.js';
import { estimateMessageTokens } from '../../shared/ai-context-reasoning.js';
import { agentAvailable, agentBinding, runAgentSend, syncComposerScopeCheck } from '../ai-agent-run.js';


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
  let mentions = Array.isArray(opts?.mentions)
    ? opts.mentions
    : (rawIsObj && Array.isArray(rawText.mentions) ? rawText.mentions : []);
  let inputChips = [];
  if (!text) {
    const input = $('#ai-input');
    text = getComposerText(input).trim();
    inputChips = typeof getComposerChips === 'function' ? getComposerChips(input) : [];
    if (!mentions.length) {
      mentions = inputChips.length
        ? inputChips
          .filter((c) => !c.out && (!c.kind || c.kind === 'host'))
          .map((c) => ({ hostKey: c.hostKey, label: c.hostName || c.label || c.hostKey }))
        : getComposerMentions(input);
    }
  }
  mentions = normalizeMentionItems(mentions);
  if (!text) return;

  if (thread) thread.sendBlocked = null;

  if (isFromInput) {
    const input = $('#ai-input');
    if (input) clearComposer(input);
    if (thread) thread.draft = '';
    syncComposerScopeCheck();
  }

  let content = text;
  let userMd = !!(opts && opts.md); // 程序构造的 prompt 含围栏代码块,气泡按 Markdown 渲染
  if (mode === 'explain') {
    content = `请解释以下终端输出，指出关键信息、潜在问题与建议：\n\`\`\`\n${text}\n\`\`\``;
    userMd = true;
  }

  // 首条消息自动提炼为会话标题
  if (thread && (thread.autoTitle || thread.title === '新对话' || !thread.title)) {
    if (opts?.title) {
      thread.title = deriveThreadTitle(opts.title);
      thread.autoTitle = false;
    } else if (mode === 'explain') {
      thread.title = deriveThreadTitle('解释：' + text);
      thread.autoTitle = false;
    } else if (mode === 'diagnose') {
      thread.title = deriveThreadTitle('诊断：' + text);
      thread.autoTitle = false;
    } else {
      thread.title = deriveThreadTitle(text);
      thread.autoTitle = false;
    }
    aiBridge.refreshThreadUi();
  }
  if (thread) thread.updatedAt = Date.now();

  // 双轨：用户消息进 entries（带 chip 元信息），这样切回历史会话仍看得到引用与正文。
  if (thread) {
    recordThreadEntry(thread, messageEntryOf(text, { role: 'user', mentions, chips: inputChips }));
  }

  // 发送前自动压缩:历史逼近窗口上限时,先让模型把较早轮次摘要成一段,
  // 否则这一轮会在 trimMessagesForContext 里被静默丢弃旧消息。
  // 压缩失败不拦发送 —— 发送前还有按 token 裁剪兜底。
  // 只有真的要压缩才 await:无压缩需求时保持 aiSend 的同步建请求语义
  // (user 消息立即落历史、气泡立即挂出),否则会被推迟一个微任务。
  if (thread && needsCompaction(thread, estimateMessageTokens({ role: 'user', content }))) {
    await compactThread(thread);
  }

  // 绑定了可操作主机范围、模型支持工具：走工具回合
  // (AI 可直接读日志、执行命令)。纯对话模式走下面的普通对话路径。
  if (thread && !opts?.noTools && agentAvailable(thread)) {
    return runAgentSend(thread, agentBinding(thread), { content, display: text, md: userMd, mentions });
  }

  const userMsg = { role: 'user', content };
  const historyList = thread ? thread.history : [];
  const messages = [{ role: 'system', content: AI_SYSTEM_PROMPT }, ...historyList, userMsg];
  historyList.push(userMsg);
  trimAiHistory(thread);
  const userBubble = renderAiMessage('user', text, { md: userMd, mentions, thread });
  // 记录发起参数:失败重发(retryFailedMessage)按原样重建这次发送
  userBubble.dataset.aiMode = mode || '';
  userBubble.dataset.aiMd = userMd ? '1' : '0';
  if (opts?.title) userBubble.dataset.aiTitle = opts.title;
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
  if (!thread || threadBusy(thread)) return toast('AI 正在处理中，请稍候或先停止', 'error');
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
  // 截断历史:去掉失败回合的 user 消息,以及失败时可能落进来的部分 assistant 正文
  const idx = thread.history.map((m) => m.role).lastIndexOf('user');
  if (idx >= 0 && thread.history[idx]?.content != null) thread.history.length = idx;
  rootNode?.remove?.();
  if (userBubble && userBubble !== rootNode) userBubble.remove();
  aiSend(raw, userBubble.dataset.aiMode || '', {
    md: userBubble.dataset.aiMd === '1',
    title: userBubble.dataset.aiTitle || undefined,
    mentions: Array.isArray(userBubble.__mentions) ? userBubble.__mentions : undefined,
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


/// 重新生成最后一条回复:把这一轮(用户气泡 + 作用域条 + 执行过程 + 助手回复)
/// 整个从视图里摘掉,再用原用户消息重发。
/// 重发参数取自用户气泡:mentions 挂在气泡上(__mentions)、模式/标题/Markdown
/// 存在 dataset 里 —— 历史条目只存 role/content,拿它重发会丢 @主机 与诊断语义。
export function regenerateLastAnswer() {
  const thread = activeAiThread();
  if (!thread) return false;
  if (threadBusy(thread)) { toast('AI 正在处理中，请稍候或先停止', 'error'); return false; }
  const idx = thread.history.findLastIndex((m) => m.role === 'user');
  if (idx < 0) return false;
  const userMsg = thread.history[idx];
  const userBubble = lastUserBubbleOf(thread);
  const anchor = turnStartNode(userBubble) || lastAssistantBubbleOf(thread);
  // 历史截到这条用户消息之前(它会由 aiSend 重新写入);对应气泡一起摘掉。
  thread.history = thread.history.slice(0, idx);
  if (anchor) truncateThreadAt(thread, anchor);
  const text = String(userBubble?.__raw ?? userMsg.content ?? '');
  if (!text) return false;
  const mentions = Array.isArray(userBubble?.__mentions) && userBubble.__mentions.length
    ? userBubble.__mentions
    : (Array.isArray(userMsg.mentions) ? userMsg.mentions : undefined);
  aiSend(text, userBubble?.dataset?.aiMode || '', {
    md: userBubble?.dataset?.aiMd === '1' || /```/.test(text),
    title: userBubble?.dataset?.aiTitle || undefined,
    mentions,
  });
  return true;
}


function historyIndexOfUserBubble(thread, bubble) {
  const raw = bubble?.__raw ?? '';
  for (let i = thread.history.length - 1; i >= 0; i--) {
    const m = thread.history[i];
    if (m.role === 'user' && String(m.content || '') === raw) return i;
  }
  return -1;
}


/// 原地编辑用户气泡:展开多行 textarea,保留原有 chip(mentions 随气泡一起留着),
/// 保存后截断这一轮之后的所有轮次并重发。
export function startEditUserBubble(bubble) {
  const thread = activeAiThread();
  if (!bubble || !thread) return;
  if (threadBusy(thread)) return toast('AI 正在处理中，请稍候或先停止', 'error');
  const col = bubble.querySelector?.('.ai-col');
  if (!col || bubble.querySelector('.ai-edit-box')) return;

  bubble.classList.add('editing');
  const box = document.createElement('div');
  box.className = 'ai-edit-box';
  const ta = document.createElement('textarea');
  ta.className = 'ai-edit-input';
  ta.rows = 2;
  ta.value = bubble.__raw ?? '';
  ta.setAttribute('aria-label', '编辑这条消息');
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
  const close = () => { box.remove(); bubble.classList.remove('editing'); };
  cancel.addEventListener('click', close);
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); save.click(); }
  });
  save.addEventListener('click', () => {
    const next = ta.value.trim();
    if (!next) return toast('内容不能为空', 'error');
    const idx = historyIndexOfUserBubble(thread, bubble);
    if (idx < 0) { close(); return toast('这轮对话已不在当前历史里', 'error'); }
    const mentions = Array.isArray(bubble.__mentions) ? bubble.__mentions : [];
    close();
    thread.history = thread.history.slice(0, idx);
    // 从这一轮的起点截断:前面的作用域声明条也属于这一轮,留着会和重发的
    // 新作用域条叠成两条。
    truncateThreadAt(thread, turnStartNode(bubble) || bubble);
    aiSend(next, bubble.dataset?.aiMode || '', {
      md: bubble.dataset?.aiMd === '1',
      title: bubble.dataset?.aiTitle || undefined,
      mentions,
    });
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
