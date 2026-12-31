import { activeModelFor, savedAi } from './config.js';
import { updateAiContextIndicator } from './context-meter.js';
import { aiRequest } from './request.js';
import { activeAiThread, threadBusy } from './threads.js';
import { aiBridge } from './bridge.js';
import { $, api, state, toast } from '../core.js';
import { icon } from '../../shared/icons.js';
import { getComposerChips, getComposerSegs, getComposerText, setComposerSegs } from '../ai-composer.js';
import { AI_SYSTEM_PROMPT } from '../../shared/ai-presets.js';
import { estimateMessageTokens, formatTokenCount } from '../../shared/ai-context-reasoning.js';
import { syncComposerScopeCheck } from '../ai-agent-run.js';
import { COMPACT_KEEP_TURNS, COMPACT_MAX_OUTPUT, applyCompaction, buildSummaryMessages, chunkForSummary, planCompaction, shouldCompact } from '../../shared/ai-compact.js';
import { redactSecrets, secretKinds } from '../../shared/ai-secrets.js';


/// 压缩时的提示行:一条低调的系统注记,不是对话气泡。
/// 单独节点而不是往气泡里塞 —— 它描述的是历史被改写的动作,不属于任何一轮问答。
/// 用 DOM 逐个构造(不用 innerHTML + querySelector):文案后面要原地改写,
/// 持有 span 引用比每次回查更直接。
function renderCompactNotice(thread, text) {
  const el = document.createElement('div');
  el.className = 'ai-compact-notice';
  el.dataset.role = 'notice';
  const ic = document.createElement('span');
  ic.className = 'mi';
  ic.innerHTML = icon('refresh', { size: 12 });
  const label = document.createElement('span');
  label.textContent = text;
  el.appendChild(ic);
  el.appendChild(label);
  el.__label = label;
  aiBridge.appendToThreadView(thread, el);
  return el;
}


/// 对当前会话做一次「AI 摘要压缩」:把较早轮次交给模型改写成一段摘要,
/// 替换掉 history 里的原文,只保留最近若干轮。
///
/// 失败时 history 原样不动(压缩是破坏性操作,不能留中间态),返回 false,
/// 由调用方继续走发送流程 —— 发送前还有按 token 裁剪兜底。
export async function compactThread(thread, { notice = true } = {}) {
  const th = thread || activeAiThread();
  if (!th || threadBusy(th)) return false;
  const model = activeModelFor();
  const contextLimit = model?.contextWindow || model?.context || 0;
  if (!contextLimit) return false;

  const plan = planCompaction(th.history, { keepRecentTurns: COMPACT_KEEP_TURNS });
  if (!plan) return false;

  // 摘要请求自己也可能超窗:按字符预算分块、滚动合并,别让压缩动作先失败。
  const budgetChars = Math.max(4000, Math.floor((contextLimit - COMPACT_MAX_OUTPUT) * 3.5 * 0.5));
  const chunks = chunkForSummary(plan.droppedMessages, { maxChars: budgetChars });
  if (!chunks.length) return false;

  const clearEpoch = th.__clearEpoch || 0;
  const wasTracked = !!(state.aiThreads && state.aiThreads.has(th.id));
  const isClearedOrDeleted = () => !!th.__deleting
    || clearEpoch !== (th.__clearEpoch || 0)
    || (wasTracked && !state.aiThreads?.has(th.id));
  if (isClearedOrDeleted()) return false;
  const noticeEl = notice ? renderCompactNotice(th, `正在压缩较早的 ${plan.droppedTurns} 轮对话…`) : null;
  const override = {
    protocol: savedAi().protocol || 'openai',
    baseUrl: savedAi().baseUrl || '',
    model: savedAi().model || '',
    apiKey: '',
    useSavedApiKey: true,
    maxTokens: COMPACT_MAX_OUTPUT,
  };

  let summary = '';
  try {
    for (const chunk of chunks) {
      const messages = buildSummaryMessages(chunk, summary);
      // 走普通请求(不 detached):thread.req 会占住会话,用户的 Enter 被挡在
      // 「正在处理中」,停止键也能中断压缩;record:false 保证摘要不进历史。
      const r = await aiRequest(messages, null, override, { thread: th, record: false });
      if (isClearedOrDeleted()) {
        noticeEl?.remove();
        return false;
      }
      if (!r || r.error || r.aborted) throw new Error(r?.error || '已停止');
      const text = String(r.text || '').trim();
      if (!text) throw new Error('模型未返回摘要内容');
      summary = text;
    }
  } catch (e) {
    noticeEl?.remove();
    if (!isClearedOrDeleted()) toast(`自动压缩失败：${e.message}`, 'error');
    return false;
  }

  if (isClearedOrDeleted()) {
    noticeEl?.remove();
    return false;
  }
  const next = applyCompaction(plan, summary);
  if (!next) {
    noticeEl?.remove();
    return false;
  }
  th.history = next;
  th.compactedAt = Date.now();
  th.compactedTurns = (th.compactedTurns || 0) + plan.droppedTurns;
  th.updatedAt = Date.now();

  if (noticeEl) {
    const after = Math.max(0, plan.droppedTokens + plan.keptTokens - next.reduce((n, m) => n + estimateMessageTokens(m), 0));
    noticeEl.__label.textContent = `已压缩较早的 ${plan.droppedTurns} 轮对话，节省约 ${formatTokenCount(after)} tokens`;
    noticeEl.dataset.state = 'done';
  }
  updateAiContextIndicator();
  return true;
}


/// `/compact` 的唯一执行路径:斜杠浮层选中与「直接输入 /compact」都走这里。
/// 忙碌态不硬压(压缩自己也要发请求),给一句可执行的提示后返回 false。
export async function runManualCompact(thread = null) {
  const th = thread || activeAiThread();
  if (!th) return false;
  if (threadBusy(th)) {
    toast('生成结束后才能压缩较早对话', 'info');
    return false;
  }
  const ok = await compactThread(th);
  if (!ok) toast('当前对话还没有可压缩的较早轮次', 'info');
  return ok;
}


/// 输入框里是不是只写了 `/compact` 这一条指令(忽略大小写与首尾空白,且没有引用 chip)。
/// 命中时 aiSend 会把它当命令执行,绝不会当消息发给模型。
export function isCompactCommandDraft(input = null) {
  const el = input || $('#ai-input');
  if (!el) return false;
  const chips = typeof getComposerChips === 'function' ? getComposerChips(el) : [];
  if (Array.isArray(chips) && chips.length) return false;
  return String(getComposerText(el) || '').trim().toLowerCase() === '/compact';
}


/// 调用方显式传进来的正文(重发 / 解释选区 / 诊断 / 带 mentions 的草稿)。
/// 有它时 aiSend 不看输入框内容,`/compact` 拦截自然也不该生效。
export function explicitTextOf(rawText) {
  if (rawText && typeof rawText === 'object' && !Array.isArray(rawText)) {
    return !!String(rawText.text ?? '').trim()
      || (Array.isArray(rawText.mentions) && rawText.mentions.length > 0);
  }
  return !!String(rawText ?? '').trim();
}


/// 发送前判断是否需要压缩。同步、无副作用:调用方据此决定是否要 await 压缩。
/// 只在会话空闲时判断:压缩期间用请求占住 thread.req,
/// 用户此时按 Enter 会被"正在处理中"挡住,不会出现两个请求并发改 history。
export function needsCompaction(thread, incomingTokens = 0) {
  const th = thread || activeAiThread();
  if (!th || threadBusy(th)) return false;
  const model = activeModelFor();
  const contextLimit = model?.contextWindow || model?.context || 0;
  if (!contextLimit) return false;

  const systemTokens = estimateMessageTokens({ role: 'system', content: AI_SYSTEM_PROMPT });
  const historyTokens = th.history.reduce((n, m) => n + estimateMessageTokens(m), 0);
  const reserveTokens = model.maxOutput || 0;
  return shouldCompact({ systemTokens, historyTokens, incomingTokens, contextLimit, reserveTokens });
}



// ── 输入侧守卫：Deny 路径硬拦（D2-1）+ 凭据脱敏二选一（D2-3）──────────────
/// 显示 `#ai-chip-warn` 的凭据模式（与失效 chip 的 scope 模式共用一条提示条）。
/// `pending`：诊断这类非草稿文本命中凭据时暂存待发内容，二选一按钮据此发送。
let pendingSecretSend = null;


export function showAiSecretWarn(kinds = [], pending = null) {
  pendingSecretSend = pending || null;
  const warnEl = $('#ai-chip-warn');
  const warnText = $('#ai-chip-warn-text');
  const scopeActs = $('#ai-chip-warn-acts-scope');
  const secretActs = $('#ai-chip-warn-acts-secret');
  if (warnEl) {
    warnEl.dataset.mode = 'secret';
    warnEl.classList.remove('hidden');
    warnEl.removeAttribute('hidden');
  }
  if (warnText) {
    warnText.textContent = `草稿里检测到${kinds.length ? kinds.join('、') : '凭据'}，外发前请确认`;
    warnText.removeAttribute('title');
  }
  scopeActs?.classList?.add('hidden');
  secretActs?.classList?.remove('hidden');
  const sendBtn = $('#ai-send');
  if (sendBtn && !state.aiReq) sendBtn.disabled = true;
}


/// 取出并清空暂存的待发诊断文本（凭据二选一按钮用）。
export function takePendingSecretSend() {
  const pending = pendingSecretSend;
  pendingSecretSend = null;
  return pending;
}


export function hideAiChipWarn() {
  const warnEl = $('#ai-chip-warn');
  if (!warnEl || warnEl.dataset.mode !== 'secret') return;
  warnEl.dataset.mode = 'scope';
  warnEl.classList.add('hidden');
  warnEl.setAttribute('hidden', '');
  // 凭据模式下才显示的两个按钮必须一起收起，否则下次切换成范围阻断时
  // 两组按钮会同时挂在同一条提示条上（视觉上多出两枚无意义的动作）。
  $('#ai-chip-warn-acts-secret')?.classList?.add('hidden');
  pendingSecretSend = null;
  // 不能无条件解锁发送：草稿里若还有越界 chip（#ai-chip-warn 的 scope 阻断），
  // 收起凭据条后必须由范围检查重新决定 #ai-send.disabled。
  if (!state.aiReq) syncComposerScopeCheck();
}


/// 走 Rust `ai:redact` 的权威检测；纯 Web / 单测环境没有 IPC 时回退 JS 镜像。
/// 返回 `{ count, kinds }`，kinds 只用于提示条文案（不暴露具体值）。
export async function detectSecretsViaIpc(rawText) {
  const text = String(rawText ?? '');
  if (!text) return { count: 0, kinds: [] };
  let count = null;
  try {
    const res = await api('ai:redact', { text });
    if (res && typeof res.count === 'number') count = res.count;
  } catch { /* 纯 Web 预览 / 单测：走本地镜像 */ }
  if (count == null) count = redactSecrets(text).count;
  if (!count) return { count: 0, kinds: [] };
  const kinds = secretKinds(text);
  return { count, kinds: kinds.length ? kinds : ['凭据'] };
}


/// 走 Rust `ai:redact` 的权威脱敏；返回 `{ text, count }`。
export async function redactTextViaIpc(rawText) {
  const text = String(rawText ?? '');
  if (!text) return { text, count: 0 };
  try {
    const res = await api('ai:redact', { text });
    if (res && typeof res.text === 'string') {
      return { text: res.text, count: Number(res.count) || 0 };
    }
  } catch { /* 纯 Web 预览 / 单测：走本地镜像 */ }
  return redactSecrets(text);
}


/// 草稿凭据快检（同步、零 IPC）：JS 镜像与 Rust 同口径，干净草稿直接放行，
/// 保持「普通提问同步建请求」的既有语义；命中时才走 IPC 做权威判定。
export function draftSecretHint() {
  const input = $('#ai-input');
  const text = getComposerText(input);
  if (!text || !text.trim()) return null;
  const local = redactSecrets(text);
  const kinds = secretKinds(text);
  if (!local.count && !kinds.length) return null;
  return { text, kinds };
}


/// 扫描草稿（正文 + 终端选区 chip 正文）：命中凭据就问一次，不静默外发。
/// `hint.text` 已由 draftSecretHint 判定为可疑，这里用 Rust `ai:redact` 做权威确认。
export async function guardDraftSecrets(hint) {
  const hit = await detectSecretsViaIpc(hint.text);
  if (!hit.count) return { blocked: false };
  showAiSecretWarn(hit.kinds.length ? hit.kinds : hint.kinds);
  return { blocked: true, kinds: hit.kinds };
}


/// 草稿变更时复核凭据状态：警示条开着但用户已经把密钥删掉/改成占位符时，及时收起。
/// 输入过程中的即时反馈用本地镜像（零延迟、零 IPC）；发送前的权威判定走 Rust。
export function refreshSecretGuard() {
  const warnEl = $('#ai-chip-warn');
  if (!warnEl || warnEl.dataset.mode !== 'secret') return false;
  const kinds = secretKinds(getComposerText($('#ai-input')));
  if (kinds.length) {
    showAiSecretWarn(kinds);
    return true;
  }
  hideAiChipWarn();
  return false;
}


/// 手打进正文的 `@主机:/路径`：Deny 档（私钥 / shadow / 凭据目录）硬拦。
/// 支持含空格的多词主机名（如 `@Ops Server:/etc/shadow`），覆盖绝对路径、`~/` 与 `$HOME/`，
/// 并排除 URL 协议（`://`）与尾部标点定界符。
export function draftPathRefs(text) {
  return [...String(text || '').matchAll(/@[^\s:@][^\r\n:@,，。；;、]{0,63}:((?:~|\$HOME)?\/(?!\/)[^\s,;)\]}"'，。；、）)】]*)/g)]
    .map((m) => m[1])
    .filter(Boolean);
}

export async function guardDraftPaths(text) {
  const paths = draftPathRefs(text);
  if (!paths.length) return [];
  try {
    const res = await api('ai:guard-path', { paths });
    const policies = Array.isArray(res?.policies) ? res.policies : [];
    return paths.filter((p, i) => policies[i] === 'deny');
  } catch {
    return [];
  }
}


/// 「自动脱敏后发送」：正文与终端选区 chip 的正文都过一遍脱敏规则（桌面端走 Rust
/// `ai:redact` 权威实现，纯 Web 走 JS 镜像），再原样发送。
export async function redactComposerDraft() {
  const input = $('#ai-input');
  if (!input) return 0;
  let count = 0;
  const next = [];
  for (const seg of getComposerSegs(input)) {
    if (seg.type === 'text' || (seg.type === 'chip' && seg.kind === 'term' && seg.text)) {
      const r = await redactTextViaIpc(seg.text);
      count += r.count;
      next.push({ ...seg, text: r.text });
    } else {
      next.push(seg);
    }
  }
  if (count) setComposerSegs(next, input);
  return count;
}
