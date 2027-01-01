import { AI_DOM_LIMIT, AI_PENDING_HINT_AFTER_SEC } from './config.js';
import { createPixelLoader, formatElapsed, startElapsedTimer } from './loader.js';
import { aiBodyOf, aiForceStickScroll, handleAiCodeAction, isAiPinned, setAiBody } from './message-dom.js';
import { activeAiThread } from './threads.js';
import { makeMetaText, markTurnNode, paintTurnMeta, turnGroupOf, writeMetaParts } from './turn-dom.js';
import { aiBridge } from './bridge.js';
import { $, copyText, state, toast } from '../core.js';
import { setFoldOpen } from '../core/motion.js';
import { icon } from '../../shared/icons.js';
import { hostKeyOf, hostLabelOf } from '../../shared/ai-target-state.js';
import { formatTokenCount, reasoningLevelLabel } from '../../shared/ai-context-reasoning.js';
import { syncComposerScopeCheck } from '../ai-agent-run.js';


// 头像与发送时间:头像标来源(用户"我" / 助手应用图标),时间用 HH:MM。
// meta 行用 .ai-meta,低对比度、不随气泡 padding 走,见 style.css。
export function renderAiMessage(role, text, opts) {
  aiBridge.ensureDefaultAiThread();
  // 工具回合可能在后台线程里继续出气泡：必须挂到发起它的线程，而不是当前显示的线程。
  const thread = opts?.thread || activeAiThread();
  const el = document.createElement('div');
  el.className = 'ai-msg ' + role;
  el.dataset.role = role;
  el.dataset.responseState = 'completed';
  // 有活动助手回合（或历史同构回放显式指定）时，气泡不再自带头像/元信息/复制钮：
  // 唯一 Logo 与单行元信息集中在 .ai-turn-head，结论只保留正文气泡。
  const turnGroup = role === 'assistant'
    ? (opts?.turnGroup || (thread?.turnGroupEl?.parentNode ? thread.turnGroupEl : null))
    : null;
  if (turnGroup) el.__turnGroup = turnGroup;
  const activeSess = state.sessions?.get?.(state.activeId);
  const originHostId = hostKeyOf(activeSess?.host) || thread?.hostId || null;
  const originHostName = hostLabelOf(activeSess?.host) || thread?.hostName || null;
  if (originHostId) {
    el.__originHostId = originHostId;
    el.__originHostName = originHostName;
  }
  el.addEventListener('click', (event) => {
    const retry = event.target.closest?.('[data-ai-retry]');
    if (retry && el.contains(retry)) {
      event.stopPropagation();
      aiBridge.retryFailedMessage(el);
      return;
    }
    const button = event.target.closest?.('[data-ai-code-action]');
    if (!button || !el.contains(button) || button.disabled) return;
    event.stopPropagation();
    const menu = button.closest('.ai-code-menu');
    if (menu) menu.open = false;
    const index = Number(button.closest('.ai-code-block').dataset.codeIndex);
    handleAiCodeAction(el, index, button.dataset.aiCodeAction);
  });
  // 头像上移到元信息行(气泡外、气泡正上方)标来源:AI 对话专用精调头像
  // (dist/ai-avatar.svg,build.mjs 从 src-tauri/icons/ai-avatar.svg 复制)。
  // 行首,用户"我"由 CSS row-reverse 渲染到行尾。图标 24px(16px 太小,logo 细节
  // 糊在一起);时间文字从头像旁起到气泡边缘,24px 头像 + 8px 间距正好落在
  // 气泡对齐缘(见 style.css .ai-meta / .ai-row 的 32px 缩进)。
  const col = document.createElement('div');
  col.className = 'ai-col';
  // 历史回放传 opts.at 还原原始发送时刻；实时消息不传走当前时钟。
  const atMs = Number(opts?.at);
  const time = new Date(Number.isFinite(atMs) && atMs > 0 ? atMs : Date.now());
  const stamp = `${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}`;
  if (!turnGroup) {
    const avatar = document.createElement('span');
    avatar.className = 'ai-avatar';
    avatar.setAttribute('aria-hidden', 'true');
    if (role === 'assistant') {
      avatar.innerHTML = '<img src="./ai-avatar.svg" alt="" width="24" height="24">';
    } else {
      avatar.textContent = '我';
    }
    const meta = document.createElement('div');
    meta.className = 'ai-meta';
    const metaText = makeMetaText(stamp);
    meta.appendChild(avatar);
    meta.appendChild(metaText);
    // 复制按钮落在元信息行最右侧(与 .ai-thinking 折叠头零碰撞):hover 才显现,
    // 点一下换 ✓ 1.5s 再回到图标,给"确实复制了"的即时反馈。
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'ai-copy';
    copy.title = '复制这条内容';
    copy.setAttribute('aria-label', '复制这条内容');
    copy.innerHTML = icon('copy');
    copy.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      const ok = await copyText(el.__raw ?? '');
      if (!ok) { toast('复制失败：剪贴板不可用', 'error'); return; }
      copy.classList.add('copied');
      copy.innerHTML = icon('check') + '<span>已复制</span>';
      setTimeout(() => {
        copy.classList.remove('copied');
        copy.innerHTML = icon('copy');
      }, 1500);
    });
    meta.appendChild(copy);
    if (role === 'user') {
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'ai-edit';
      edit.title = '编辑并重发';
      edit.setAttribute('aria-label', '编辑并重发');
      edit.innerHTML = icon('pencil');
      edit.addEventListener('click', (ev) => {
        ev.stopPropagation();
        aiBridge.startEditUserBubble(el);
      });
      meta.appendChild(edit);
    }
    el.appendChild(meta);
  }
  const body = document.createElement('div');
  body.className = 'ai-body';
  col.appendChild(body);
  const row = document.createElement('div');
  row.className = 'ai-row';
  row.appendChild(col);
  el.appendChild(row);
  // 失败重发按钮:仅 data-response-state="failed" 时随 hover 显现(CSS 控制),
  // 点一下把这条失败回合从历史截断并重发原用户消息。锚定 .ai-col,免疫
  // setAiBody 对正文的整体重写。
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'ai-retry';
  retry.title = '重发这条消息';
  retry.setAttribute('aria-label', '重发这条消息');
  retry.dataset.aiRetry = '1';
  retry.innerHTML = icon('rotate') + '<span>重发</span>';
  // 点击交给气泡根上的事件委托(el 的 click 监听识别 [data-ai-retry] 并重发),
  // 这里不能再 stopPropagation —— 否则委托收不到,按钮就是个摆设。
  col.appendChild(retry);
  setAiBody(el, text, opts);
  const container = aiBridge.ensureThreadContainer(thread) || $('#ai-messages');
  markTurnNode(thread, el);
  if (turnGroup) turnGroup.appendChild(el);
  else container.appendChild(el);
  const box = $('#ai-messages');
  // DOM 上限:裁掉最旧的气泡。用户在上方阅读(未贴底)时,裁剪会让内容整体
  // 上移,按被裁高度补偿 scrollTop 保住阅读位置;贴底时反正要回底,无需补偿。
  let trimmedHeight = 0;
  if (container.children && container.children.length > AI_DOM_LIMIT) {
    const gap = (typeof getComputedStyle !== 'undefined' ? parseFloat(getComputedStyle(container).rowGap) : 0) || 0;
    while (container.children.length > AI_DOM_LIMIT) {
      const first = container.firstChild;
      trimmedHeight += (first.getBoundingClientRect ? first.getBoundingClientRect().height : 0) + gap;
      container.removeChild(first);
    }
  }
  if (thread && thread.id !== state.activeThreadId) return el;
  if (role === 'user') {
    // 发送/提问本身就是"看最新"的明确意图:无条件回底
    aiForceStickScroll();
  } else {
    if (trimmedHeight > 0 && !isAiPinned() && box) box.scrollTop += trimmedHeight;
    aiBridge.aiStickScroll();
  }
  return el;
}


/// 把本轮请求的用量统计挂到会话上,供上下文弹窗展示速率与缓存命中率。
/// 只在拿到 usage 时记录:供应商不返回 usage 时不伪造 0。
export function recordThreadStats(thread, holder, done) {
  const usage = done?.usage;
  if (!usage) return;
  // 生成阶段时长 = 收尾时刻 − 首个 token 到达时刻。用全程耗时会把网络等待和
  // 排队算进去,速率低得没有参考意义。
  let genMs = null;
  if (holder.firstTokenAt) {
    genMs = Math.max(0, (holder.endedAt || Date.now()) - holder.firstTokenAt);
  }
  thread.lastStats = {
    promptTokens: usage.promptTokens ?? null,
    completionTokens: usage.completionTokens ?? null,
    cacheReadTokens: usage.cacheReadTokens ?? null,
    cacheWriteTokens: usage.cacheWriteTokens ?? null,
    genMs,
    at: Date.now(),
  };
}


/// 生成速率(tokens/秒):只算「已有输出」的阶段。时长过短或没有输出时返回 null,
/// 由界面隐藏该行 —— 0.05 秒内出 3 个 token 算出来的 60 tok/s 是噪声。
export function tokenRateOf(stats) {
  if (!stats) return null;
  const out = stats.completionTokens;
  const ms = stats.genMs;
  if (!(out > 0) || !(ms >= 200)) return null;
  return out / (ms / 1000);
}


/// 缓存命中率(0~1):各协议分母不同,这里统一成「命中 / 总量」。
/// - OpenAI: promptTokens 已含 cached,分母用 promptTokens
/// - DeepSeek: cacheRead 是命中、cacheWrite 记的是 miss,两者相加即总量
/// - Anthropic: inputTokens 不含 cache 部分,分母要加回 read+write
/// 返回 null 表示供应商没给缓存字段(界面隐藏整行,而不是显示 0%)。
export function cacheHitRateOf(stats, protocol = 'openai') {
  if (!stats) return null;
  const read = stats.cacheReadTokens;
  const write = stats.cacheWriteTokens;
  // 两个都没给:这家不支持缓存统计,隐藏
  if (read == null && write == null) return null;
  const hit = read || 0;
  const miss = write || 0;
  let denom;
  if (protocol === 'anthropic') {
    // input 里只有未缓存部分,总量 = input + read + write
    denom = (stats.promptTokens || 0) + hit + miss;
  } else if (miss > 0) {
    // DeepSeek 式:命中与未命中分别给出
    denom = hit + miss;
  } else {
    // OpenAI 式:只报命中,cached 已含在 promptTokens 内
    denom = stats.promptTokens || hit;
  }
  if (!(denom > 0)) return null;
  const rate = hit / denom;
  // 供应商口径不一致时可能算出 >100%,封顶避免显示读不懂的数字
  return Math.min(1, Math.max(0, rate));
}


/// AI 响应结束后的元信息行:模型、输入/输出 token、耗时。
/// 传入 null 值的项跳过;整行更新到 .ai-meta-text(时间戳扩展成完整元信息)。
/// 只改文字节点:.ai-meta 里还有头像,整体重写 textContent 会把它抹掉。
/// effortLabels 是请求发出时的档位显示名快照(见 aiRequest),缺省走内置中文名。
export function setAiMeta(bubble, { model, effort, effortLabels, usage, elapsedMs, trimmedCount } = {}) {
  if (!bubble) return;
  const group = turnGroupOf(bubble);
  if (group) {
    const tok = [];
    if (usage) {
      if (usage.promptTokens != null) tok.push(`${formatTokenCount(usage.promptTokens)}入`);
      if (usage.completionTokens != null) tok.push(`${formatTokenCount(usage.completionTokens)}出`);
    }
    group.__metaData = {
      model: model || '',
      effortLabel: effort && effort !== 'disabled' ? reasoningLevelLabel(effort, effortLabels) : '',
      tokens: tok.length ? 'tokens ' + tok.join('/') : '',
      trimmed: trimmedCount ? `已裁剪${trimmedCount}条旧消息` : '',
      elapsedMs,
    };
    paintTurnMeta(group);
    return;
  }
  const meta = bubble.querySelector('.ai-meta-text');
  if (!meta) return;
  const parts = [];
  const t = meta.__segmented
    ? (meta.children?.[0]?.textContent || '')
    : meta.textContent;
  if (t) parts.push(t);
  if (model) parts.push(model);
  if (effort && effort !== 'disabled') parts.push(`思考:${reasoningLevelLabel(effort, effortLabels)}`);
  if (trimmedCount) parts.push(`已裁剪${trimmedCount}条旧消息`);
  if (usage) {
    const tok = [];
    if (usage.promptTokens != null) tok.push(`${formatTokenCount(usage.promptTokens)}入`);
    if (usage.completionTokens != null) tok.push(`${formatTokenCount(usage.completionTokens)}出`);
    if (tok.length) parts.push('tokens ' + tok.join('/'));
  }
  if (elapsedMs != null) parts.push((elapsedMs / 1000).toFixed(1) + 's');
  writeMetaParts(meta, parts);
}


/// 等待首个 token 期间的气泡形态:转圈 + "正在思考…"。
/// 光是一个空气泡看不出"到底在没在跑",用户会以为卡死而重复发送。
/// 占位文案写进 .ai-body,结束时必须经 clearBubbleState 清掉,
/// 否则"未返回内容"的兜底文案会被这个占位挡住。
export function markBubblePending(bubble) {
  const body = aiBodyOf(bubble);
  if (!body || body.textContent) return;
  bubble.classList.add('pending');
  bubble.dataset.responseState = 'pending';
  bubble.dataset.pending = '1';
  const loader = createPixelLoader({ variant: 'drive' });
  // 微加载器、文案与实时计时器一起放在 .ai-body 内部:避免挂在气泡外造成横向跳动。
  const label = document.createElement('span');
  label.className = 'ai-pending-label nb-shimmer-text';
  label.textContent = '正在思考…';
  const timer = document.createElement('span');
  timer.className = 'ai-pending-timer';
  // body 已被上面的 textContent 判空,这里直接追加即可
  body.appendChild(loader);
  body.appendChild(label);
  body.appendChild(timer);
  stopPendingHint(bubble);
  if (typeof globalThis.setInterval === 'function') {
    bubble.__pendingStop = startElapsedTimer(timer, Date.now());
  } else {
    timer.textContent = formatElapsed(0);
  }
  startPendingHint(bubble, label);
  // 占位写入让气泡长高约一行:与 renderAiMessage 里的首次贴底相隔同帧,
  // 不收口就会从第一条回复起差出一点。调用方保证只对活动线程的气泡调用。
  aiBridge.aiStickScroll();
}


/// 长等待的可感知证据:静默超过 AI_PENDING_HINT_AFTER_SEC 秒标记慢响应态,
/// 实时耗时已由独立 .ai-pending-timer 走表。定时器挂在气泡上,撤等待态/清空气泡时一并停掉;
/// 元素被移除(长会话裁掉旧气泡)时下一次 tick 自己收摊。
function startPendingHint(bubble, label) {
  if (bubble.__pendingTimer != null) {
    const clear = globalThis.clearInterval;
    if (typeof clear === 'function') clear(bubble.__pendingTimer);
    bubble.__pendingTimer = null;
  }
  const tick = globalThis.setInterval;
  if (typeof tick !== 'function') return;
  let waited = 0;
  bubble.__pendingTimer = tick(() => {
    if (label.isConnected === false) { stopPendingHint(bubble); return; }
    waited += 1;
    if (waited >= AI_PENDING_HINT_AFTER_SEC) {
      bubble.dataset.slow = '1';
      label.textContent = '仍在思考…';
    }
  }, 1000);
}


function stopPendingHint(bubble) {
  if (!bubble) return;
  if (typeof bubble.__pendingStop === 'function') {
    bubble.__pendingStop();
    bubble.__pendingStop = null;
  }
  if (bubble.__pendingTimer != null) {
    const clear = globalThis.clearInterval;
    if (typeof clear === 'function') clear(bubble.__pendingTimer);
    bubble.__pendingTimer = null;
  }
}


/// 首个 token 到达:撤掉等待态、清空占位,转入流式态(光标闪烁由 CSS 画)
export function markBubbleStreaming(bubble) {
  if (!bubble) return;
  stopPendingHint(bubble);
  delete bubble.dataset.slow;
  bubble.dataset.responseState = 'streaming';
  if (bubble.dataset.pending) {
    delete bubble.dataset.pending;
    const sp = bubble.querySelector('.nb-pixel-loader, .ai-spinner');
    if (sp) sp.remove();
    aiBodyOf(bubble).textContent = '';
  }
  bubble.classList.remove('pending');
  bubble.classList.add('streaming');
}


/// 把还在 rAF 队列里的思考帧**同步**刷到 DOM。
/// 同帧内 `ai:thinking → ai:delta` / `ai:thinking → ai:done` 是真实会发生的:
/// 思考帧刚排进帧回调、正文/收尾紧接着到达,收尾那边一 cancelAnimationFrame
/// 就会把整段思考吞掉(或反过来在正文流式期补建出「思考中」节点)。
/// 所以凡是「思考要结束」的路径都先过这里,再 seal/finalize。
export function flushThinking(holder) {
  if (!holder) return false;
  if (holder.thinkRaf) {
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(holder.thinkRaf);
    holder.thinkRaf = 0;
  }
  if (!holder.bubble) return false;
  const text = holder.thinking || '';
  if (!text) return false;
  aiShowThinking(holder.bubble, text, { startedAt: holder.thinkStartedAt });
  return true;
}


/// 思考内容展示:首帧时在 .ai-body 之前插入折叠块,之后只追加文本。
/// 默认收起只留一行摘要;点头部展开可读。结构独立于 .ai-body,正文 delta 的
/// setAiBody 重写 .ai-body 不会碰它。
/// 关键契约:流式**结束后不销毁**。收尾只把它收敛成默认折叠的胶囊
/// (`已深度思考 · 4.2s`),点开仍能复盘思考过程。
/// opts.startedAt:首个思考帧的到达时刻。耗时从它算起,而不是从这次渲染算起
/// (合帧/同帧收尾会让渲染晚于真实开始,时长会被低估成 0)。
export function aiShowThinking(bubble, text, opts = {}) {
  let box = bubble.querySelector('.ai-thinking');
  if (!box) {
    const body = aiBodyOf(bubble);
    if (!body) return;
    box = document.createElement('div');
    box.className = 'ai-thinking streaming';
    // 耗时从首个思考帧算到首个正文字符(或回合收尾),胶囊标签要用。
    box.__startedAt = opts.startedAt || Date.now();
    const head = document.createElement('button');
    head.type = 'button';
    head.className = 'ai-thinking-head';
    head.setAttribute('aria-expanded', 'false');
    const label = document.createElement('span');
    label.className = 'ai-thinking-label';
    label.textContent = '思考中';
    // 单行摘要:流式期间透出最新一句思考,结束后清空(只留时长胶囊)。
    const summary = document.createElement('span');
    summary.className = 'ai-thinking-summary';
    const chev = document.createElement('span');
    chev.className = 'ai-chev';
    chev.innerHTML = icon('chevronRight', { size: 12 });
    head.append(label, summary, chev);
    const fold = document.createElement('div');
    fold.className = 'ai-thinking-fold nb-fold';
    const foldInner = document.createElement('div');
    foldInner.className = 'nb-fold-inner';
    const pre = document.createElement('div');
    pre.className = 'ai-thinking-text';
    foldInner.appendChild(pre);
    fold.appendChild(foldInner);
    setFoldOpen(fold, false);
    head.addEventListener('click', () => {
      const open = box.classList.toggle('open');
      head.setAttribute('aria-expanded', String(open));
      setFoldOpen(fold, open);
    });
    box.append(head, fold);
    body.parentElement.insertBefore(box, body);
  }
  // 纯思考阶段(.ai-body 还是空的):此时正文光标是一条悬在空白里的孤儿,
  // 既没有字符可跟又被撑成一整行高度。只留折叠条自己,气泡才贴得住内容。
  // 按正文是否真的有字判定,而不是"来了思考就隐藏" —— 少数模型会先吐
  // 正文再补思考,那种交错流里光标必须留着。
  bubble.classList.toggle('thinking-only', !aiBodyOf(bubble)?.textContent);
  box.querySelector('.ai-thinking-text').textContent = text;
  const summary = box.querySelector('.ai-thinking-summary');
  if (summary) {
    const line = lastThinkingLine(text);
    summary.textContent = line;
    if (line) summary.title = line;
  }
}


/// 思考文本的最新一行(单行摘要用):去掉空行、截到 120 字。
function lastThinkingLine(text) {
  const lines = String(text || '').split(/[\r\n]+/).map((s) => s.trim()).filter(Boolean);
  const last = lines[lines.length - 1] || '';
  return last.length > 120 ? last.slice(0, 120) + '…' : last;
}


/// 思考胶囊的完成态标签:`已深度思考 · 4.2s`(不足 0.1s 的项目不吹牛)。
function thinkingLabel(box) {
  const started = Number(box?.__startedAt) || 0;
  // 冻结在思考真正结束的那一刻：后续工具执行/整轮收尾都不能把它继续拉长。
  const ended = Number(box?.__endedAt) || 0;
  const ms = started ? Math.max(0, (ended || Date.now()) - started) : 0;
  if (ms >= 100) return `已深度思考 · ${(ms / 1000).toFixed(1)}s`;
  return '已深度思考';
}


/// 冻结思考片段时长（只记第一次）：胶囊标签与折叠区里的原子思考行共用这个结束时刻。
function freezeThinking(box) {
  if (!box || Number(box.__endedAt)) return;
  box.__endedAt = Date.now();
}


/// 正文首 delta 到达:思考阶段结束,头部从"思考中"换成完成态,
/// 并撤掉流式动效。保持收起,展开阅读由用户点击决定。
export function aiSealThinking(bubble) {
  finalizeThinking(bubble);
}

/// 回合收尾:思考块收敛成默认折叠的胶囊并**保留**在气泡里。
/// 旧实现在这里 removeThinking,历史里就再也看不到思考过程了。
export function finalizeThinking(bubble) {
  const box = bubble?.querySelector?.('.ai-thinking');
  if (!box) return;
  freezeThinking(box);
  box.classList.remove('streaming');
  bubble.classList.remove('thinking-only');
  const label = box.querySelector('.ai-thinking-label');
  if (label) label.textContent = thinkingLabel(box);
  const summary = box.querySelector('.ai-thinking-summary');
  if (summary) { summary.textContent = ''; summary.removeAttribute?.('title'); }
}


export function clearBubbleState(bubble) {
  if (!bubble) return;
  stopPendingHint(bubble);
  delete bubble.dataset.slow;
  bubble.classList.remove('pending', 'streaming', 'thinking-only');
  const sp = bubble.querySelector('.nb-pixel-loader, .ai-spinner');
  if (sp) sp.remove();
  if (bubble.dataset.pending) {
    delete bubble.dataset.pending;
    aiBodyOf(bubble).textContent = ''; // 清掉占位,让"未返回内容"兜底生效
  }
}


/// 提交过渡态收尾：把 data-submitting 摘掉（早退的请求也必须回到可控状态）。
function clearSendSubmitting() {
  const send = $('#ai-send');
  if (!send?.dataset.submitting) return false;
  delete send.dataset.submitting;
  send.removeAttribute('aria-busy');
  return true;
}


/// 提交过渡态：点击发送 → 请求真正进入流式之间，按钮锁成 spinner 且不吃点击
/// （CSS pointer-events:none），双击连发在这一段被拦掉。请求落定（setAiBusy）或
/// 早退（未配模型 / 忙碌 / 命中守卫）都会清掉它。
export function setSendSubmitting(on) {
  const send = $('#ai-send');
  if (!send) return;
  if (on) {
    send.dataset.submitting = 'true';
    send.setAttribute('aria-busy', 'true');
    send.disabled = true;
    send.innerHTML = icon('spinner', { size: 14 });
    send.title = '发送';
    return;
  }
  if (!clearSendSubmitting()) return;
  if (!send.classList.contains('stop')) {
    send.innerHTML = icon('arrowUpSend', { size: 15 });
    send.title = '发送';
    // 空草稿 / 范围阻断由范围检查统一落定，别在这里自己判断
    syncComposerScopeCheck();
  }
}


export function setAiBusy(busy) {
  // 单按钮双状态:空闲=↑ 发送,流式=■ 停止(危险色,可点击中止)。
  // 忙时保持可点 —— 此时按钮的职责已从发送切换为停止。
  // 提交过渡态在请求真正开始时交还给这里接管（图标/禁用都由本函数重新落定）。
  const send = $('#ai-send');
  clearSendSubmitting();
  send.classList.toggle('stop', busy);
  // 圆形钮里图标尺寸随状态变：停止 16px 实心方（8px 居中白块）、发送 15px 箭头（极窄档由 CSS 收一档）
  send.innerHTML = icon(busy ? 'stop' : 'arrowUpSend', { size: busy ? 16 : 15 });
  send.title = busy ? '停止生成' : '发送';
  send.disabled = false;
  const box = $('#ai-messages');
  if (box?.dataset) box.dataset.busy = busy ? 'true' : 'false';
  aiBridge.renderModelSwitch();
  // 空闲态交给范围/草稿检查：空输入不该留下一个可点的蓝圆
  if (!busy) syncComposerScopeCheck();
}
