import { AI_IDLE_GRACE_MS, aiTimeoutSec, savedAi, savedModels } from './config.js';
import { aiBodyOf, refreshAiCodeActions, setAiBody } from './message-dom.js';
import { clearBubbleState, finalizeThinking, flushThinking, recordThreadStats, setAiBusy, setAiMeta } from './stream.js';
import { activeAiThread, detachedRequests, messageEntryOf, recordThreadEntry, scheduleThreadPersist, trimAiHistory } from './threads.js';
import { aiBridge } from './bridge.js';
import { $, api, state, toast } from '../core.js';
import { resolveReasoningParams, trimMessagesForContext } from '../../shared/ai-context-reasoning.js';


export function findRequestHolder(requestId) {
  if (!requestId) return null;
  const cur = activeAiThread();
  if (cur?.req && cur.req.id === requestId) return { holder: cur.req, thread: cur };
  if (state.aiThreads) {
    for (const th of state.aiThreads.values()) {
      if (th.req && th.req.id === requestId) return { holder: th.req, thread: th };
    }
  }
  if (detachedRequests.has(requestId)) {
    return { holder: detachedRequests.get(requestId), thread: null };
  }
  return null;
}


function failAiRequest(holder, message) {
  if (!holder) return;
  holder.failed = message;
  if (holder.bubble) {
    clearBubbleState(holder.bubble);
    setAiBody(holder.bubble, (holder.acc ? holder.acc + '\n' : '') + '⚠️ ' + message);
  }
  aiFinishHolder({ requestId: holder.id });
}


// 入口收到匹配 requestId 的 delta 时调用。过期事件不得重启计时器。
export function aiTouchRequest(requestId) {
  const match = findRequestHolder(requestId);
  if (!match) return false;
  const h = match.holder;
  clearTimeout(h.idleTimer);
  // 请求级快照:途中改设置不改这条请求的计时与文案口径
  const sec = aiTimeoutSec();
  h.timeoutSec = sec;
  h.idleTimer = setTimeout(() => {
    if (h.cancelled) return;
    h.cancelled = true;
    failAiRequest(h, `AI 响应超时（${sec} 秒未收到内容），请重试`);
    api('ai:abort', { requestId: h.id }).catch(() => {});
  }, sec * 1000 + AI_IDLE_GRACE_MS);
  return true;
}


export function stopAiGeneration() {
  const cur = activeAiThread();
  // 工具回合:中止整个回合(正在跑的远端命令、等待中的确认卡一并结束)。
  const run = cur?.agentRun;
  if (run) run.ctrl.abort();
  const h = cur?.req;
  if (!h) return !!run;
  h.cancelled = true;
  // 先结束本地 holder 并保留已返回文本;晚到的 delta/done/error 不再匹配。
  aiFinishHolder({ requestId: h.id, finishReason: 'aborted', elapsedMs: Date.now() - h.started });
  api('ai:abort', { requestId: h.id }).catch((e) => toast('停止请求失败：' + e.message, 'error'));
  return true;
}


// record=false:工具回合的历史由 ai-agent 按中立格式自己写;tools 随请求下发。
export function aiRequest(messages, bubble, override, { thread = null, detached = false, record = true, tools = null, entries = true } = {}) {
  return new Promise((resolve) => {
    const requestId = crypto.randomUUID();
    const s = savedAi();
    // 显式快照,保存/切模型/编辑草稿都不能改变已经提交的请求。
    const config = override ? { ...override } : {
      protocol: s.protocol || 'openai', baseUrl: s.baseUrl || '', model: s.model || '',
      apiKey: '', useSavedApiKey: true,
    };
    const activeModel = savedModels().find((m) => m.id === config.model);
    let resolvedEffort = null;
    let trimmedCount = 0;
    if (activeModel) {
      if (activeModel.maxOutput && !config.maxTokens) config.maxTokens = activeModel.maxOutput;
      const th = thread || activeAiThread();
      const effort = th?.reasoningEffort || activeModel.reasoning?.default || 'disabled';
      const rParams = resolveReasoningParams(activeModel, effort);
      if (rParams && !config.reasoningParams) config.reasoningParams = rParams;
      if (effort && effort !== 'disabled') {
        resolvedEffort = effort;
        config.reasoningEffort = effort;
      }
      const ctxLimit = activeModel.contextWindow || activeModel.context;
      if (ctxLimit) {
        const trimmed = trimMessagesForContext(messages, ctxLimit);
        messages = trimmed.messages;
        trimmedCount = trimmed.trimmedCount;
      }
    }
    const snapshot = messages.map((m) => ({ ...m }));
    // 显示名快照:响应结束后写元信息行用。请求发出后用户可能再改显示名,
    // 元信息应反映"这次请求实际用的档位名字",不跟着后来的编辑漂移。
    const effortLabels = activeModel?.reasoning?.labels || null;

    if (detached) {
      const holder = {
        id: requestId, acc: '', bubble: null, resolve, messages: snapshot,
        model: config.model || '', effort: resolvedEffort, effortLabels, trimmedCount, started: Date.now(), recordHistory: false,
        threadId: null, detached: true,
      };
      detachedRequests.set(requestId, holder);
      aiTouchRequest(requestId);
      api('ai:chat', { requestId, messages: snapshot, ai: config }).then(() => {
        if (holder.cancelled) api('ai:abort', { requestId }).catch(() => {});
      }).catch((e) => failAiRequest(holder, e.message));
      return;
    }

    aiBridge.ensureDefaultAiThread();
    const targetThread = thread || activeAiThread();
    if (targetThread?.req) {
      resolve({ error: '已有请求进行中，请稍候' });
      return;
    }
    const holder = {
      id: requestId, acc: '', bubble, resolve, messages: snapshot,
      model: config.model || '', effort: resolvedEffort, effortLabels, trimmedCount, started: Date.now(), recordHistory: !!bubble && record,
      threadId: targetThread?.id || null, detached: false,
      // entries=false：工具回合自己按统一结构（含耗时/退出码/输出）写 UI 时间线，
      // 这里的粗粒度记录会让同一步落两份，历史回放出现重复行。
      skipEntries: !entries,
    };
    if (targetThread) targetThread.req = holder;

    if (bubble) {
      bubble.dataset.responseState = 'pending';
      refreshAiCodeActions(bubble);
    }
    if (targetThread?.id === state.activeThreadId) {
      setAiBusy(true);
    }
    aiBridge.refreshThreadUi();
    aiTouchRequest(requestId);
    api('ai:chat', { requestId, messages: snapshot, ai: config, ...(tools ? { tools } : {}) }).then(() => {
      // 若停止早于后端登记 abort flag,登记完成后再补一次取消。
      if (holder.cancelled) api('ai:abort', { requestId }).catch(() => {});
    }).catch((e) => failAiRequest(holder, e.message));
  });
}


/// 工具调用 → 可持久化的单行摘要。
/// 协议里 `call.arguments` 是 JSON 字符串（OpenAI 工具调用格式），参数名：
/// `exec` 用 `cmd`、文件工具用 `path` —— 直接取 `arguments.command` 永远是空串，
/// 会让全文搜索与 Markdown 导出丢掉最关键的命令行。
export function toolCallSummary(call) {
  const name = call?.name || call?.tool || '工具调用';
  let args = call?.arguments ?? call?.args ?? null;
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { args = null; }
  }
  const pick = (key) => (args && typeof args === 'object' && args[key] != null ? String(args[key]) : '');
  const command = pick('cmd') || pick('command') || pick('path');
  return { name, command };
}


export function aiFinishHolder(done) {
  const match = done?.requestId ? findRequestHolder(done.requestId) : null;
  if (!match) return;
  const { holder: h, thread } = match;
  clearTimeout(h.idleTimer);
  // 收尾时刻:速率按「首个 token → 收尾」计算,这里固定下来,
  // 避免 recordThreadStats 里再取一次 Date.now() 引入抖动。
  h.endedAt = Date.now();

  if (h.detached) {
    detachedRequests.delete(h.id);
    h.resolve(h.failed
      ? { error: h.failed, text: h.acc }
      : { ok: true, text: h.acc, aborted: done?.finishReason === 'aborted', usage: done && done.usage, elapsedMs: done && done.elapsedMs });
    return;
  }

  if (thread && thread.req === h) {
    thread.req = null;
  }

  if (state.activeThreadId === thread?.id || (!thread && !state.activeThreadId)) {
    setAiBusy(false);
  } else if (thread) {
    thread.unread = true;
  }
  aiBridge.refreshThreadUi();

  if (h.bubble) {
    // 同帧竞态：thinking 帧还排在 rAF 队列里就收尾（thinking → done 同帧）时，
    // 先同步刷出思考块；这里若直接 cancelAnimationFrame，整段思考就丢了。
    flushThinking(h);
    // 顺序要紧:先撤等待态(会把"正在思考…"占位清空),再把最终累积文本落盘。
    // 取消未落地的合帧写入时**必须补写一次 h.acc** —— 最后一个 delta 可能已经
    // 累加进 h.acc 但还没被 rAF 画上去,直接 cancel 会把结尾整段吞掉。
    // 失败时不能补写:ai:error 已经往气泡里写了「正文 + ⚠️ 错误」,补写会盖掉它。
    clearBubbleState(h.bubble);
    h.bubble.dataset.responseState = h.failed ? 'failed'
      : h.cancelled || done?.finishReason === 'aborted' ? 'aborted'
        : done?.finishReason === 'stop' ? 'completed' : 'incomplete';
    if (h.raf) { cancelAnimationFrame(h.raf); h.raf = 0; }
    // 思考块留成默认折叠的胶囊(已深度思考 · Ns),点开可复盘;不再销毁。
    finalizeThinking(h.bubble);
    if (!h.failed && h.acc) setAiBody(h.bubble, h.acc);
    refreshAiCodeActions(h.bubble);
    if (!h.acc && !h.failed && done?.toolCalls?.length) {
      // 只调用工具、没有正文的一轮:步骤行就是它的内容,不留空气泡。
      // 但思考片段要留到回合收口时展平成折叠区的原子行,所以有思考就先留着气泡,
      // 由 endAiTurn 抽走思考、丢弃空气泡。
      const thinkText = (h.bubble.querySelector('.ai-thinking-text')?.textContent || '').trim();
      if (!thinkText) h.bubble.remove();
    } else if (!h.acc && !h.failed && !aiBodyOf(h.bubble).textContent) {
      aiBodyOf(h.bubble).textContent = done?.finishReason === 'aborted' ? '（已停止生成）' : '（AI 未返回内容）';
    }
    // 响应元信息(模型/token/耗时):有内容才挂,没有就不占视觉
    if (!h.failed && (done && (done.usage || done.elapsedMs != null))) {
      setAiMeta(h.bubble, { model: h.model, effort: h.effort, effortLabels: h.effortLabels, usage: done.usage, elapsedMs: done.elapsedMs, trimmedCount: h.trimmedCount });
    }
    // 收尾做了全量 DOM 重写(清等待态 + 最终正文),WebKit 滚动锚定可能把
    // 视图拽离底部:补一次贴底判定,这是"回复完成瞬间上跳"的修复点。
    if (state.activeThreadId === thread?.id) {
      aiBridge.aiStickScroll();
    }
  }
  if (h.acc && h.recordHistory) {
    if (thread) {
      thread.history.push({ role: 'assistant', content: h.acc });
      trimAiHistory(thread);
      thread.updatedAt = Date.now();
    }
  }
  // 双轨：UI 时间线单独记（压缩 history 时 entries 不受影响，切回历史会话仍能完整回看）。
  // 工具回合（entries:false）按统一结构自己写：思考带耗时、工具带退出码/输出/耗时。
  if (thread && !h.detached && !h.skipEntries) {
    if (h.thinking) recordThreadEntry(thread, { kind: 'thinking', text: h.thinking });
    if (Array.isArray(done?.toolCalls)) {
      for (const call of done.toolCalls) {
        if (!call) continue;
        const info = toolCallSummary(call);
        recordThreadEntry(thread, { kind: 'tool', name: info.name, command: info.command });
      }
    }
    if (h.acc && h.recordHistory) {
      recordThreadEntry(thread, messageEntryOf(h.acc, { role: 'assistant' }));
    } else {
      scheduleThreadPersist(thread);
    }
  }
  // 记录本轮统计供上下文弹窗展示(生成速率 / 缓存命中率)。
  // 失败或中止也记录 usage,但速率要求有首个 token 时刻,否则宁可不显示。
  if (thread && !h.detached && h.skipEntries) scheduleThreadPersist(thread);
  if (thread && !h.detached) recordThreadStats(thread, h, done);
  // ai:error 置入的 h.failed 必须带回给调用方:否则"测试连接"会把失败当成功
  h.resolve(h.failed
    ? { error: h.failed, code: h.failedCode || null, text: h.acc }
    : {
      ok: true, text: h.acc, aborted: h.cancelled || done?.finishReason === 'aborted', usage: done && done.usage,
      elapsedMs: done && done.elapsedMs, finishReason: done?.finishReason,
      toolCalls: done?.toolCalls, reasoning: done?.reasoning, thinkingBlocks: done?.thinkingBlocks,
      // 工具回合自己写 entries 时要用的思考全文与思考耗时（流式阶段累积的那份）。
      thinking: h.thinking || done?.reasoning || '',
      thinkingMs: h.thinkStartedAt ? Math.max(0, h.endedAt - h.thinkStartedAt) : null,
    });
}
