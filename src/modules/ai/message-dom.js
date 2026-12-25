import { activeAiThread } from './threads.js';
import { $, askConfirm, copyText, state, toast } from '../core.js';
import { isLayoutResizing, scheduleAfterResize } from '../core/resize-gate.js';
import { escapeHtml } from '../../shared/host-util.js';
import { commandBlockTargetStatus, getCommandBlockTarget, submitCommandBlock } from '../terminal.js';
import { addSnippetFromCmd } from '../snippets.js';
import { createMarkdownBlockStream, renderMarkdown, renderMarkdownBlocksCached } from '../../shared/markdown.js';
import { classifyCommandBlock } from '../../shared/ai-command-blocks.js';
import { hostKeyOf, hostLabelOf, threadScope } from '../../shared/ai-target-state.js';


let pendingScrollRestore = null;


export function restoreThreadScroll(target) {
  const box = $('#ai-messages');
  if (!box || !target) return;
  const s = target.scroll || { top: 0, pinned: true };
  aiPinned = !!s.pinned;
  if (box.clientHeight > 0) {
    pendingScrollRestore = null;
    if (aiPinned) {
      box.scrollTop = box.scrollHeight;
    } else {
      box.scrollTop = s.top || 0;
    }
    aiSyncScrollButton(box);
  } else {
    pendingScrollRestore = target.id;
  }
}


/// 气泡内部结构固定为:<div.ai-msg><div.ai-meta><span.ai-avatar/><span.ai-meta-text>时间</span></div>
/// <div.ai-row><div.ai-col><div.ai-body>内容</div><button.ai-copy/></div></div></div>。
/// 头像("我"/应用图标)与时间同行,在气泡外、气泡正上方 —— 用户侧头像在行尾
/// (row-reverse)。复制按钮锚定在气泡本体(.ai-col)右上角。内容一律走 .ai-body
/// —— 助手侧渲染 Markdown,用户侧纯文本(用户输入不当 Markdown 解析,原样展示)。
/// 裸文本进 textContent 的旧写法会连复制按钮一起被覆盖,所以所有写入都必须经过这里。
export function aiBodyOf(bubble) {
  return bubble ? bubble.querySelector('.ai-body') : null;
}


export function normalizeMentionItems(mentions) {
  const hosts = state.hosts || [];
  return (Array.isArray(mentions) ? mentions : [])
    .map((m) => {
      if (!m) return null;
      if (typeof m === 'string') {
        const clean = m.replace(/^@/, '').trim();
        const found = hosts.find((h) => hostKeyOf(h) === clean || hostLabelOf(h) === clean);
        return {
          hostKey: found ? hostKeyOf(found) : clean,
          label: found ? hostLabelOf(found) : clean,
        };
      }
      const rawKey = String(m.hostKey || m.key || '').trim();
      const rawLabel = String(m.label || m.name || '').trim();
      const found = hosts.find((h) => (rawKey && hostKeyOf(h) === rawKey) || (rawLabel && hostLabelOf(h) === rawLabel));
      return {
        hostKey: rawKey || (found ? hostKeyOf(found) : rawLabel),
        label: rawLabel || (found ? hostLabelOf(found) : rawKey),
      };
    })
    .filter((m) => m && m.hostKey && m.label);
}


function renderUserBodyWithMentions(body, text, mentions, thread) {
  body.textContent = '';
  const raw = String(text ?? '');
  const list = normalizeMentionItems(mentions);
  if (!list.length) {
    body.textContent = raw;
    return;
  }
  const scopeSet = new Set(thread ? threadScope(thread, state.hosts) : list.map((m) => m.hostKey));
  // 按 label 长度降序匹配 @label，避免短前缀抢先吞掉长主机名
  const sorted = [...list].sort((a, b) => b.label.length - a.label.length);
  let idx = 0;
  while (idx < raw.length) {
    const at = raw.indexOf('@', idx);
    if (at < 0) {
      body.appendChild(document.createTextNode(raw.slice(idx)));
      break;
    }
    if (at > idx) {
      body.appendChild(document.createTextNode(raw.slice(idx, at)));
    }
    const rest = raw.slice(at + 1);
    const matched = sorted.find((m) => rest.startsWith(m.label));
    if (matched) {
      const chip = document.createElement('span');
      chip.className = 'ai-chip ai-msg-chip';
      chip.dataset.hostKey = matched.hostKey;
      chip.dataset.label = matched.label;
      if (!scopeSet.has(matched.hostKey)) {
        chip.dataset.out = 'true';
        chip.title = '已移出范围';
      }
      const atEl = document.createElement('span');
      atEl.className = 'ai-chip-at';
      atEl.textContent = '@';
      const lblEl = document.createElement('span');
      lblEl.className = 'ai-chip-label';
      lblEl.textContent = matched.label;
      chip.appendChild(atEl);
      chip.appendChild(lblEl);
      body.appendChild(chip);
      idx = at + 1 + matched.label.length;
    } else {
      body.appendChild(document.createTextNode('@'));
      idx = at + 1;
    }
  }
}


export function setAiBody(bubble, text, { md = false, mentions = [], thread = null, incremental = false } = {}) {
  const body = aiBodyOf(bubble);
  if (!body) return;
  bubble.__raw = String(text ?? '');
  if (Array.isArray(mentions) && mentions.length) {
    bubble.__mentions = mentions;
  }
  // 默认只有助手侧渲染 Markdown;用户输入不当 Markdown 解析,原样展示。\n  // 程序构造的 prompt(诊断/解释)本身含围栏代码块,走 md 分支。
  if (bubble.dataset.role === 'assistant' || md) {
    // 流式增量:按块切片,已闭合的前置块 DOM 冻结,只重写末尾活跃块。
    // 不这么做时每帧全量重写 .ai-body,长文会持续抖动、划词被取消、横滚位置被重置。
    if (incremental) {
      if (!bubble.__mdStream) bubble.__mdStream = createMarkdownBlockStream();
      const blocks = renderMarkdownBlocksCached(bubble.__mdStream, text, { renderCodeBlock: (block) => renderAiCodeBlock(bubble, block) });
      bubble.__codeBlocks = blocks.codeBlocks;
      applyStreamBlocks(body, blocks.blocks);
      return;
    }
    const rendered = renderMarkdown(text, { renderCodeBlock: (block) => renderAiCodeBlock(bubble, block) });
    bubble.__codeBlocks = rendered.codeBlocks;
    bubble.__mdStream = null;
    body.__blocks = null;
    body.__blockHtml = null;
    body.innerHTML = rendered.html;
  } else {
    bubble.__codeBlocks = [];
    body.__blocks = null;
    if (Array.isArray(mentions) && mentions.length) {
      renderUserBodyWithMentions(body, text, mentions, thread || activeAiThread());
    } else {
      body.textContent = text;
    }
  }
}


/// 增量写入块级切片:块一一对应 .ai-block 节点,已闭合的块只要 HTML 没变
/// 就原地不动(用户正在划的词、代码块的横向滚动位置都保住)。
/// 末尾活跃块带 .ai-block-active,配合 120ms 轻渐显(CSS 尊重 reduced-motion)。
function applyStreamBlocks(body, blocks) {
  const nodes = body.__blocks || (body.__blocks = []);
  const htmls = body.__blockHtml || (body.__blockHtml = []);
  const doc = body.ownerDocument || (typeof document !== 'undefined' ? document : null);
  for (let i = 0; i < blocks.length; i++) {
    const { html, closed } = blocks[i];
    let node = nodes[i];
    if (!node) {
      node = doc.createElement('div');
      node.className = 'ai-block';
      body.appendChild(node);
      nodes[i] = node;
      htmls[i] = null;
    }
    if (closed && htmls[i] === html) {
      node.classList.remove('ai-block-active');
      continue;
    }
    node.innerHTML = html;
    htmls[i] = html;
    node.classList.toggle('ai-block-active', !closed);
  }
  while (nodes.length > blocks.length) {
    const extra = nodes.pop();
    htmls.pop();
    extra?.remove?.();
  }
}


const CODE_BLOCK_REASONS = {
  unclosed: '代码块尚未闭合', empty: '代码块为空',
  'control-character': '命令包含不允许的控制字符',
  'shell-prompt': '此块包含终端提示符，请复制并手动处理',
};

const RESPONSE_REASONS = {
  pending: '等待 AI 回复完成', streaming: '生成中，完成后才能执行',
  aborted: '回复已中止，仅支持复制', failed: '回复失败，仅支持复制',
  incomplete: '响应未正常结束，仅支持复制',
};


function aiCodeAvailability(bubble, block, captured = getCommandBlockTarget()) {
  const classification = classifyCommandBlock(block);
  if (bubble.dataset.role !== 'assistant') return { ok: false, reason: '用户消息仅支持复制' };
  if (classification.blockedReasons.length) return { ok: false, reason: CODE_BLOCK_REASONS[classification.blockedReasons[0]] || '此代码块不是明确的 Shell 命令' };
  if (bubble.dataset.responseState !== 'completed') return { ok: false, reason: RESPONSE_REASONS[bubble.dataset.responseState] || '等待 AI 回复正常结束' };
  if (bubble.__codeActionPending) return { ok: false, reason: '正在处理命令，请勿重复提交' };
  return captured.ok ? { ...commandBlockTargetStatus(captured.target, block.text), target: captured.target } : captured;
}


function aiCodeWarningText(classification) {
  return classification.warnings.map((warning) => `疑似示例参数「${warning.token}」：${warning.message}`).join('\n');
}


function aiCodeActionTitle(status, classification, action) {
  if (!status.ok) return status.reason;
  const warning = aiCodeWarningText(classification);
  return `${action === 'insert' ? '填入' : '执行'}到：${status.target.label}。请确保终端位于 Shell 提示符且没有未提交输入。` +
    (warning ? `\n${warning}\n执行前需确认，也可仅填入终端修改。` : '');
}


function renderAiCodeBlock(bubble, block) {
  const classification = classifyCommandBlock(block);
  const executable = bubble.dataset.role === 'assistant' && classification.shell;
  const status = executable ? aiCodeAvailability(bubble, block) : null;
  const title = executable ? aiCodeActionTitle(status, classification, 'execute') : '';
  const insertTitle = executable ? aiCodeActionTitle(status, classification, 'insert') : '';
  const warning = executable ? aiCodeWarningText(classification) : '';
  const notice = warning ? `<div class="ai-code-warning" role="note" aria-label="命令内容提醒">${escapeHtml(warning)}\n执行前需确认，也可仅填入终端修改。</div>` : '';
  const disabled = status?.ok ? '' : ' disabled';
  const actions = executable
    ? `<button type="button" class="ai-code-execute" data-ai-code-action="execute" title="${escapeHtml(title)}"${disabled}>执行</button>` +
      `<details class="ai-code-menu"><summary title="更多命令操作" aria-label="更多命令操作">▾</summary>` +
      `<div class="ai-code-menu-items"><button type="button" data-ai-code-action="insert" title="${escapeHtml(insertTitle)}"${disabled}>仅填入终端</button>` +
      `<button type="button" data-ai-code-action="snippet" title="把这段命令存进常用命令">存为常用命令</button></div></details>`
    : '';
  return `<div class="ai-code-block" data-code-index="${block.index}">` +
    `<div class="ai-code-toolbar"><span class="ai-code-language">${escapeHtml(block.language || '代码')}</span>` +
    `<div class="ai-code-actions"><button type="button" data-ai-code-action="copy" title="复制此代码块">复制</button>${actions}</div></div>` +
    `${notice}<pre><code>${escapeHtml(block.text)}</code></pre></div>`;
}


export function refreshAiCodeActions(bubble) {
  let bubbles = [];
  if (bubble) {
    bubbles = [bubble];
  } else {
    const curTh = activeAiThread();
    if (curTh?.containerEl) {
      bubbles = typeof curTh.containerEl.querySelectorAll === 'function'
        ? curTh.containerEl.querySelectorAll('.ai-msg')
        : [];
    } else if (typeof document?.querySelectorAll === 'function') {
      bubbles = document.querySelectorAll('#ai-messages .ai-msg');
    }
  }
  const captured = getCommandBlockTarget();
  for (const message of bubbles) {
    for (const button of (typeof message?.querySelectorAll === 'function' ? message.querySelectorAll('[data-ai-code-action="execute"], [data-ai-code-action="insert"]') : [])) {
      const index = Number(button.closest('.ai-code-block').dataset.codeIndex);
      const block = message.__codeBlocks?.[index];
      const status = aiCodeAvailability(message, block, captured);
      button.disabled = !status.ok;
      button.title = aiCodeActionTitle(status, classifyCommandBlock(block), button.dataset.aiCodeAction);
    }
  }
}


export async function handleAiCodeAction(bubble, index, action) {
  const block = bubble.__codeBlocks?.[index];
  if (!block || !['copy', 'execute', 'insert', 'snippet'].includes(action)) return;
  const text = block.text;
  if (action === 'copy') {
    const ok = await copyText(text);
    toast(ok ? '已复制代码块' : '复制失败：剪贴板不可用', ok ? 'success' : 'error');
    return;
  }
  // 存为常用命令:直通常用命令的创建流程(命名确认 → 落盘 → 提示),不依赖终端。
  if (action === 'snippet') {
    await addSnippetFromCmd(text);
    return;
  }
  const status = aiCodeAvailability(bubble, block);
  if (!status.ok) return toast(status.reason, 'error');
  const target = status.target;
  const classification = classifyCommandBlock(block);

  bubble.__codeActionPending = true;
  refreshAiCodeActions(bubble);
  try {
    // 跨主机安全守卫:若此代码块在主机 A 上下文中生成,而用户当前焦点终端在主机 B,执行前强提示
    const targetHostKey = hostKeyOf(target.session?.host);
    if (bubble.__originHostId && targetHostKey && bubble.__originHostId !== targetHostKey) {
      const originHost = bubble.__originHostName || '其他主机';
      const currentHost = hostLabelOf(target.session?.host) || '当前主机';
      const allow = await askConfirm(
        `此代码块是在【${originHost}】上下文中生成的，而当前目标终端属于【${currentHost}】。\n\n是否确认在该终端上${action === 'execute' ? '发送并执行' : '填入'}？`,
        { title: '跨主机操作提醒', okText: action === 'execute' ? '确认执行' : '确认填入', danger: true, defaultFocus: 'cancel' },
      );
      if (!allow) return;
    }
    if (action === 'execute' && (classification.multiline || classification.risk || classification.warnings.length)) {
      const contentWarning = aiCodeWarningText(classification);
      const warning = [
        contentWarning ? `内容提醒：\n${contentWarning}\n请确认这些片段是有效参数，而非未填写的示例；也可取消后仅填入终端修改。` : '',
        classification.risk ? `风险提示：${classification.risk}（不涵盖所有风险）。` : '',
      ].filter(Boolean).join('\n');
      const confirmed = await askConfirm(
        `目标：${target.label}\n将整体发送以下 ${classification.lineCount} 行内容并提交回车：${warning ? '\n' + warning : ''}\n\n${text}\n\n请确认终端位于 Shell 提示符且没有未提交输入；内容可能改变远端系统。`,
        { title: '确认执行 AI 命令', okText: '发送并执行', danger: true, defaultFocus: 'cancel' },
      );
      if (!confirmed) return;
    }
    // A confirmation can outlive its reply; never submit a replaced block.
    if (bubble.dataset.responseState !== 'completed' || bubble.__codeBlocks?.[index] !== block || bubble.isConnected === false) {
      return toast('回复内容已变化，请重新选择命令', 'error');
    }
    const result = await submitCommandBlock(target, text, { execute: action === 'execute' });
    toast(result.ok ? `${action === 'execute' ? '已发送到' : '已填入（未提交回车）：'} ${target.label}` : result.reason, result.ok ? 'success' : 'error');
  } catch (e) {
    toast('命令发送失败：' + (e?.message || String(e)), 'error');
  } finally {
    bubble.__codeActionPending = false;
    refreshAiCodeActions(bubble);
  }
}


export function bindAiCodeActions() {
  if (bindAiCodeActions._bound) return;
  bindAiCodeActions._bound = true;
  document.addEventListener('nebula:state-change', () => refreshAiCodeActions());
  document.addEventListener('nebula:modal-scope', () => refreshAiCodeActions());
  document.addEventListener('pointerover', (event) => {
    const block = event.target.closest?.('.ai-code-block');
    if (block && !block.contains(event.relatedTarget)) refreshAiCodeActions(block.closest('.ai-msg'));
  });
  document.addEventListener('focusin', (event) => {
    const bubble = event.target.closest?.('.ai-msg');
    if (bubble) refreshAiCodeActions(bubble);
  });
  document.addEventListener('click', (event) => {
    for (const menu of document.querySelectorAll('.ai-code-menu[open]')) {
      if (!menu.contains(event.target)) menu.open = false;
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    const menu = event.target.closest?.('.ai-code-menu[open]');
    if (menu) { event.preventDefault(); menu.open = false; menu.querySelector('summary').focus(); }
  });
}

/* ---------------- 对话区滚动:贴底跟随 + "回到底部"按钮 ----------------
   滚动模型:只有阅读位置在底部(贴底)时,内容增长才自动跟随;用户上滚
   即停止打扰,靠浮动按钮一键回底。此前"每帧无条件 scrollTop=scrollHeight"
   有三个实测问题:流式期间无法上滚阅读;回复收尾的全量 DOM 重写会触发
   WebKit 滚动锚定把视图拽离底部(实测上跳上千 px);面板隐藏期间收到的
   回复在重开面板后停在旧位置(display:none 下滚动全是空操作)。 */


// 距底部多少像素内算"贴底":容纳小数高度与 macOS 橡皮筋回弹。
const AI_STICK_THRESHOLD = 24;


let aiPinned = true;

// 「有新内容」态:未贴底时流式又吐了新内容 → 回底按钮展开成胶囊并亮呼吸点。
let aiHasNew = false;

// 平滑滚动进行中,途中位置不在底部属预期,scroll 事件不参与贴底判定;
// 用户滚轮/按下/按键会清零该窗口,把滚动意图交还给用户。
let aiSmoothUntil = 0;


function aiAtBottom(box) {
  return box.scrollHeight - box.scrollTop - box.clientHeight <= AI_STICK_THRESHOLD;
}


function aiSyncScrollButton(box = $('#ai-messages')) {
  const btn = $('#ai-scroll-bottom');
  if (!btn) return;
  // display:none 面板里三个高度都是 0:视为贴底,按钮保持隐藏
  const detached = box.clientHeight > 0 && !aiAtBottom(box);
  btn.classList.toggle('show', detached);
  if (detached && aiHasNew) btn.dataset.hasNew = 'true';
  else delete btn.dataset.hasNew;
  btn.setAttribute('aria-label', detached && aiHasNew ? '有新内容,回到底部' : '回到底部');
}


/// 用户在下方有未读生成内容:只在没贴底时点亮胶囊,贴底则无需打扰。
export function aiMarkNewContent() {
  if (aiPinned) return;
  aiHasNew = true;
  aiSyncScrollButton($('#ai-messages'));
}


function aiClearNewContent() {
  aiHasNew = false;
}


/// 内容写入后的统一收口:贴底才跟随,不打扰上滚阅读的用户。
/// 面板隐藏(clientHeight 0)时滚动无意义,跳过;重开面板时由
/// right-panel.js 的 onShown 再调一次补齐。
export function aiStickScroll() {
  const box = $('#ai-messages');
  if (!box || box.clientHeight === 0) return;
  if (pendingScrollRestore) {
    const target = state.aiThreads?.get(pendingScrollRestore);
    if (target) {
      restoreThreadScroll(target);
      return;
    }
    pendingScrollRestore = null;
  }
  if (aiPinned && box.scrollHeight > box.scrollTop + box.clientHeight) {
    // 即时跳转:平滑动画会被下一帧流式写入反复打断,反而卡顿
    box.scrollTop = box.scrollHeight;
  }
  // 贴底跟随生效 = 没有"没看到的新内容"了
  if (aiPinned) aiClearNewContent();
  aiSyncScrollButton(box);
}


/// 用户明确想看最新(发送消息/点"回到底部")时的强制回底。
export function aiForceStickScroll({ smooth = false } = {}) {
  const box = $('#ai-messages');
  if (!box) return;
  aiPinned = true;
  aiClearNewContent();
  if (box.clientHeight === 0) return; // 隐藏面板:重开时 aiStickScroll 补齐
  if (smooth && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    aiSmoothUntil = performance.now() + 450;
    box.scrollTo({ top: box.scrollHeight, behavior: 'smooth' });
    // 动画末次的 scroll 事件仍落在抑制窗内(会被跳过):定时收尾补一次
    // 贴底/按钮同步,否则按钮停在"显示"态。用户中途打断则由打断后的
    // scroll 事件先行判定,这里按当时状态收敛即可。
    setTimeout(aiStickScroll, 470);
  } else {
    aiSmoothUntil = 0;
    box.scrollTop = box.scrollHeight;
  }
  aiSyncScrollButton(box);
}


export function bindAiScroll() {
  if (bindAiScroll._bound) return;
  bindAiScroll._bound = true;
  const box = $('#ai-messages');
  const btn = $('#ai-scroll-bottom');
  if (!box || !btn) return;
  box.addEventListener('scroll', () => {
    if (performance.now() < aiSmoothUntil) return;
    if (isLayoutResizing()) { scheduleAfterResize(aiStickScroll); return; }
    aiPinned = aiAtBottom(box);
    if (aiPinned) aiClearNewContent();
    const th = activeAiThread();
    if (th) {
      th.scroll = { top: box.scrollTop, pinned: aiPinned };
    }
    aiSyncScrollButton(box);
  }, { passive: true });
  for (const type of ['wheel', 'pointerdown', 'keydown']) {
    box.addEventListener(type, () => { aiSmoothUntil = 0; }, { passive: true, capture: true });
  }
  btn.addEventListener('click', () => aiForceStickScroll({ smooth: !activeAiThread()?.req }));
  // 面板拖宽、窗口缩放、侧栏收起都改变可视高度:贴底时重新贴住
  if (typeof ResizeObserver !== 'undefined') {
    // 复用单个 observer:重复绑定时先断开旧实例,避免 observer 持有已移除节点无法回收。
    box.__aiScrollRo?.disconnect?.();
    box.__aiScrollRo = new ResizeObserver(() => {
      if (isLayoutResizing()) {
        scheduleAfterResize(aiStickScroll);
        return;
      }
      aiStickScroll();
    });
    box.__aiScrollRo.observe(box);
  }
}

// 滚动贴底状态查询：aiPinned 只在 message-dom 内改写，其他子模块经此读取。
export function isAiPinned() { return aiPinned; }
