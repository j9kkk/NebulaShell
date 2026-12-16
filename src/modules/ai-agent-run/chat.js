// 单轮模型对话与「反问候选主机」补丁：只通过 bridge 读写 ai.js 的线程/消息状态。
import { bridge } from './bridge.js';
import { markToolsUnsupported } from './scope-controller.js';

export const EXEC_MODE_LABELS = {
  manual: '手动确认',
  auto: '自动执行',
  full: '完全托管',
};

function appendClarifyHostPicks(bubble, thread, scopeHosts, replyText) {
  if (!bubble || !Array.isArray(scopeHosts) || scopeHosts.length < 2) return;
  const text = String(replyText || '');
  const isQuestion = /(哪一台|哪台|请选择|请确认|要在哪|指定.*主机|[?？])/i.test(text);
  if (!isQuestion) return;
  const body = bubble.querySelector?.('.ai-body');
  if (!body || body.querySelector?.('.ai-ask-picks')) return;

  const picksWrap = document.createElement('div');
  picksWrap.className = 'ai-ask-picks';
  for (const h of scopeHosts) {
    if (!h || h.unreachable) continue;
    const pickBtn = document.createElement('button');
    pickBtn.type = 'button';
    pickBtn.className = 'ai-ask-pick';
    pickBtn.dataset.hostKey = h.hostKey || h.hostId || '';
    pickBtn.dataset.hostName = h.name || '';
    const dot = document.createElement('span');
    dot.className = 'ai-ask-dot';
    const lbl = document.createElement('span');
    lbl.className = 'ai-ask-name';
    lbl.textContent = '@' + String(h.name || h.hostKey).replace(/^@/, '');
    pickBtn.append(dot, lbl);
    pickBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (bridge.threadBusy(thread)) return;
      const hostName = h.name || h.hostKey;
      const hostKey = h.hostKey || h.hostId || hostName;
      bridge.aiSend(`@${hostName}`, '', {
        mentions: [{ hostKey, label: hostName }],
      });
    });
    picksWrap.appendChild(pickBtn);
  }
  if (!picksWrap.children.length) return;
  const hint = document.createElement('div');
  hint.className = 'ai-ask-hint';
  hint.textContent = '也可以直接说“南京那台”，或打 @ 指定';
  body.append(picksWrap, hint);
}

/// 一轮模型请求：沿用现有流式气泡；只有工具调用、没有正文的轮次不留空气泡。
export async function agentChat(thread, { messages, tools, scopeHosts, isMultiTurn }) {
  const bubble = bridge.renderAiMessage('assistant', '', { thread });
  bridge.markBubblePending(bubble);
  const r = await bridge.aiRequest(messages, bubble, undefined, { thread, record: false, entries: false, tools });
  bridge.clearBubbleState(bubble);
  if (r?.error) {
    if (r.code === 'tools_unsupported') {
      bubble.remove();
      markToolsUnsupported();
      throw Object.assign(new Error(r.error), { code: 'tools_unsupported' });
    }
    throw new Error(r.error);
  }
  const hasCalls = Array.isArray(r?.toolCalls) && r.toolCalls.some((c) => c && c.name);
  // 双轨：agent 模式走 record:false + entries:false（history 由 agent 自己维护），
  // UI 时间线在这里按统一结构补写 —— 思考带耗时、最终结论带整轮耗时，
  // 否则切走再切回来整段消失，历史回放也拼不出「工作了 X 分 Y 秒」。
  const thinking = String(r?.thinking || '').trim();
  if (thinking) {
    bridge.recordThreadEntry(thread, {
      kind: 'thinking',
      text: thinking,
      ...(r.thinkingMs != null ? { durationMs: r.thinkingMs } : {}),
      at: Date.now(),
    });
    // 单时间线：思考立即展平成 22px 原子行，气泡里不再留旧版思考胶囊
    bridge.appendLiveThinking(thread, { text: thinking, durationMs: r.thinkingMs });
  }
  bubble.querySelector?.('.ai-thinking')?.remove?.();
  if (r?.text) {
    if (hasCalls) {
      // 中间说明不再留重型气泡：收成时间线里的轻量说明行，按时间顺序与步骤混排
      bridge.recordThreadEntry(thread, { kind: 'note', text: r.text, at: Date.now() });
      bridge.appendLiveNote(thread, r.text);
    } else {
      const entry = bridge.messageEntryOf(r.text, { role: 'assistant' });
      entry.agentTurn = true;
      if (thread.turnStartedAt) entry.turnDurationMs = Math.max(0, Date.now() - thread.turnStartedAt);
      const sc = thread.agentRun?.scopeInfo;
      if (sc) {
        entry.scopeText = sc.text;
        entry.scopeMulti = !!sc.multi;
        entry.scopeModeLabel = sc.modeLabel || '';
        entry.scopeHosts = Array.isArray(sc.hosts) ? sc.hosts.slice() : [];
        entry.scopeTip = sc.tip || '';
      }
      bridge.recordThreadEntry(thread, entry);
    }
  }
  if (hasCalls) {
    // 仅调用工具的一轮：思考与说明已转成时间线行，气泡本身不再保留
    bubble.remove?.();
  }
  if (isMultiTurn && !hasCalls && r?.text) {
    appendClarifyHostPicks(bubble, thread, scopeHosts, r.text);
  }
  return { content: r.text || '', toolCalls: r.toolCalls, reasoning: r.reasoning, thinkingBlocks: r.thinkingBlocks, aborted: !!r.aborted };
}

