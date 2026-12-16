// AI 助手:流式对话、模型切换、设置弹窗、诊断
import { $, api, askConfirm, askPrompt, closeModal, copyText, openModal, showCtxMenu, state, toast } from './core.js';
import { closeOverlay, openOverlay } from './overlay-manager.js';
import { closeAnchoredPopover, openAnchoredPopover } from './popover.js';
import { icon } from '../shared/icons.js';
import { ctxSections } from '../shared/menu-spec.js';
import { escapeHtml } from '../shared/host-util.js';

export const MASKED_SECRET = '••••••••';
export function secretMask(len = 8) {
  return '•'.repeat(Math.max(1, len || 8));
}
let aiKeySecretState = {
  has: false,
  len: 0,
  mask: '',
  plain: null,
  revealed: false,
  endpoint: '',
};
import { popupPosition } from './interaction.js';
import {
  clearComposer,
  createChipElement,
  getComposerChips,
  getComposerDraft,
  getComposerMentions,
  getComposerSegs,
  getComposerText,
  setComposerSegs,
} from './ai-composer.js';
import { commandBlockTargetStatus, getCommandBlockTarget, submitCommandBlock } from './terminal.js';
import { addSnippetFromCmd } from './snippets.js';
import { renderMarkdown, renderMarkdownBlocks } from '../shared/markdown.js';
import { stripTerminalNoise } from '../shared/term-text.js';
import { classifyCommandBlock } from '../shared/ai-command-blocks.js';
import { AI_PRESETS, AI_SYSTEM_PROMPT } from '../shared/ai-presets.js';
import {
  defaultExecModeOf,
  defaultScopeForNewThread,
  hostKeyOf,
  hostLabelOf,
  normalizeExecMode,
  scopeSummary,
  threadScope,
} from '../shared/ai-target-state.js';
import {
  calculateThreadContextTokens,
  commitReasoningLabels,
  ensureLevelMapping,
  estimateMessageTokens,
  formatCompactNumber,
  formatTokenCount,
  builtinReasoningLabel,
  inferModelDefaults,
  normModel,
  reasoningLevelLabel,
  resolveReasoningParams,
  trimMessagesForContext,
} from '../shared/ai-context-reasoning.js';
import {
  agentAvailable, agentBinding, refreshAgentHostBar, runAgentSend, syncComposerScopeCheck,
  setAgentRunBridge,
} from './ai-agent-run.js';
import { clearThreadLinks, connectedAiHostKeys } from './ai-links.js';
import {
  COMPACT_KEEP_TURNS,
  COMPACT_MAX_OUTPUT,
  applyCompaction,
  buildSummaryMessages,
  chunkForSummary,
  planCompaction,
  shouldCompact,
} from '../shared/ai-compact.js';
import {
  DEFAULT_MAX_THREADS,
  MAX_MAX_THREADS,
  MIN_MAX_THREADS,
  filterThreads,
  hydrateThread,
  normalizeMaxThreads,
  pushThreadEntry,
  snapshotThread,
  threadEntriesOf,
  threadExportName,
  threadMessageCount,
  threadToMarkdown,
} from '../shared/ai-thread-store.js';
import { redactSecrets, secretKinds } from '../shared/ai-secrets.js';

export {
  hostKeyOf,
  hostLabelOf,
  calculateThreadContextTokens,
  estimateMessageTokens,
  formatCompactNumber,
  formatTokenCount,
  inferModelDefaults,
  normModel,
  reasoningLevelLabel,
  resolveReasoningParams,
  trimMessagesForContext,
};

export const AI_HISTORY_LIMIT = 20;
// 会话数量上限不再是写死的常量：由 settings.ai.maxThreads 决定（默认 100，钳制 20..=500）。
// Rust 侧 `ai_threads::clamp_max_threads` 是同一口径，两边算出的上限必须一致。
export { DEFAULT_MAX_THREADS, MIN_MAX_THREADS, MAX_MAX_THREADS };
export function aiMaxThreads() {
  return normalizeMaxThreads(state.settings?.ai?.maxThreads);
}
// 消息区 DOM 上限:超出的旧气泡直接移除,避免长会话下无界增长。
export const AI_DOM_LIMIT = 200;
// 请求空闲超时:后端按「多久没收到任何数据」计时(等响应头 / 等每个流分片各自独立),
// 用户可配(秒)。前端看门狗只做兜底 —— 正常路径后端先报错,它带原始错误;
// 这里多留 15 秒宽限,避免两套计时抢答、文案口径打架。
export const AI_TIMEOUT_DEFAULT_SEC = 180;
export const AI_TIMEOUT_MIN_SEC = 30;
export const AI_TIMEOUT_MAX_SEC = 900;
export const AI_IDLE_GRACE_MS = 15_000;
// 等待提示的静默阈值:短请求不显示计时,避免文案每秒跳动
export const AI_PENDING_HINT_AFTER_SEC = 10;

/// 当前生效的空闲超时(秒)。只读已保存配置 —— 设置表单是草稿,改完不保存不生效。
export function aiTimeoutSec() {
  const raw = Number((((state.settings || {}).ai) || {}).requestTimeoutSec);
  if (!Number.isFinite(raw) || raw <= 0) return AI_TIMEOUT_DEFAULT_SEC;
  return Math.min(AI_TIMEOUT_MAX_SEC, Math.max(AI_TIMEOUT_MIN_SEC, Math.round(raw)));
}

export function aiIdleTimeoutMs() {
  return aiTimeoutSec() * 1000 + AI_IDLE_GRACE_MS;
}

// 设置表单是草稿,对话只读已保存配置。候选列表也只属于当前端点的草稿。
let aiDraft = null;
let modelsFetchSeq = 0;

export function aiEndpointIdentity(ai = {}) {
  return `${ai.protocol || 'openai'}\n${String(ai.baseUrl || '').trim().replace(/\/+$/, '')}`;
}

function savedAi() { return (state.settings && state.settings.ai) || {}; }
/// 当前生效模型 id:供 __nbTest 钩子等外部观测(原 #ai-model-switch.value 语义)
export function savedAiModelId() { return savedAi().model || ''; }

function savedModels() {
  const s = savedAi();
  const models = Array.isArray(s.models) ? s.models.map(normModel).filter((m) => m.id) : [];
  if (s.model && !models.some((m) => m.id === s.model)) models.push(normModel(s.model));
  return models;
}

/// 当前会话生效的模型配置(上下文窗口/最大输出/推理档位都从这里读)。
/// 找不到配置时按模型 id 现推一份,避免窗口为空导致裁剪与压缩整条链路失效。
function activeModelFor() {
  const id = savedAi().model || '';
  if (!id) return null;
  return savedModels().find((m) => m.id === id) || normModel(id);
}

function draftEndpoint() {
  return { protocol: $('#ai-protocol').value, baseUrl: $('#ai-baseurl').value.trim() };
}

const FETCH_BTN_TITLE = '拉取模型列表';
const FETCH_BTN_TITLE_BUSY = '正在拉取模型列表…';

function resetModelFetchButton() {
  const btn = $('#btn-ai-fetch-models');
  if (!btn) return;
  btn.__aiFetchSeq = 0;
  btn.disabled = false;
  btn.title = FETCH_BTN_TITLE;
  // 在途请求被换端点/关弹窗打断后,旧请求的 finally 因 seq 不匹配不再清理,
  // 这里必须把执行态一起复位,否则图标会永久卡在旋转态。
  btn.classList.remove('is-loading');
  btn.removeAttribute('aria-busy');
}

export function onAiEndpointChange() {
  const endpoint = aiEndpointIdentity(draftEndpoint());
  if (!aiDraft) aiDraft = { endpoint };
  if (aiDraft.endpoint !== endpoint) {
    // 即使用户已输入新密钥,换端点后也不能悄悄把它发送给另一家。
    $('#ai-apikey').value = '';
    aiDraft.endpoint = endpoint;
    state.aiModels = [];
    modelsFetchSeq++;
    resetModelFetchButton();
    closeModelPicker();
  }
  const same = endpoint === aiEndpointIdentity(savedAi());
  const usableSavedKey = same && savedAi().apiKeySet;
  const keyInput = $('#ai-apikey');
  const revealBtn = $('#btn-reveal-ai-apikey');
  if (usableSavedKey) {
    const len = savedAi().apiKeyLen || 8;
    const mask = secretMask(len);
    aiKeySecretState = {
      has: true,
      len,
      mask,
      plain: aiKeySecretState.endpoint === endpoint ? aiKeySecretState.plain : null,
      revealed: false,
      endpoint,
    };
    if (!keyInput.value || keyInput.value === MASKED_SECRET || keyInput.value === mask) {
      keyInput.value = mask;
      keyInput.type = 'password';
    }
    keyInput.placeholder = '密钥';
    if (revealBtn) {
      revealBtn.classList.remove('hidden');
      revealBtn.title = '显示密钥';
      revealBtn.innerHTML = icon('eyeOff');
    }
  } else {
    if (keyInput.value === MASKED_SECRET || keyInput.value === aiKeySecretState.mask) {
      keyInput.value = '';
      keyInput.type = 'password';
    }
    aiKeySecretState = { has: false, len: 0, mask: '', plain: null, revealed: false, endpoint };
    keyInput.placeholder = '新端点需填写密钥（本地服务可留空）';
    if (revealBtn) revealBtn.classList.toggle('hidden', !keyInput.value);
  }
  const status = $('#ai-key-status');
  if (status) status.textContent = '';
}

export async function toggleAiApiKeyVisibility() {
  const input = $('#ai-apikey');
  const btn = $('#btn-reveal-ai-apikey');
  if (!input || !btn) return;
  if (!aiKeySecretState.revealed) {
    if (aiKeySecretState.has && aiKeySecretState.plain === null && (input.value === aiKeySecretState.mask || input.value === MASKED_SECRET)) {
      try {
        const res = await api('ai:revealApiKey');
        aiKeySecretState.plain = res?.apiKey || '';
        aiKeySecretState.len = aiKeySecretState.plain.length;
        aiKeySecretState.mask = secretMask(aiKeySecretState.len);
        input.value = aiKeySecretState.plain;
      } catch (e) {
        toast('获取 API Key 明文失败：' + e.message, 'error');
        return;
      }
    }
    input.type = 'text';
    aiKeySecretState.revealed = true;
    btn.title = '隐藏密钥';
    btn.innerHTML = icon('eye');
  } else {
    input.type = 'password';
    aiKeySecretState.revealed = false;
    btn.title = '显示密钥';
    btn.innerHTML = icon('eyeOff');
  }
}

export function onAiApiKeyInput() {
  const input = $('#ai-apikey');
  const btn = $('#btn-reveal-ai-apikey');
  if (!input || !btn) return;
  const val = input.value;
  btn.classList.toggle('hidden', val.length === 0);
  if (val.length === 0 && input.type === 'text') {
    input.type = 'password';
    btn.title = '显示密钥';
    btn.innerHTML = icon('eyeOff');
  }
}

export function readAiDraft() {
  // 除入口事件外再校验一次,避免脚本或预设更改绕过 input/change 事件。
  onAiEndpointChange();
  const rawKey = $('#ai-apikey').value.trim();
  const same = aiDraft.endpoint === aiEndpointIdentity(savedAi());
  const hadSavedKey = same && savedAi().apiKeySet;
  let clearApiKey = false;
  let apiKey = '';
  let useSavedApiKey = false;

  const isMask = rawKey === aiKeySecretState.mask || rawKey === MASKED_SECRET;
  const isPlain = aiKeySecretState.plain !== null && rawKey === aiKeySecretState.plain;

  if (hadSavedKey && rawKey === '') {
    clearApiKey = true;
  } else if (rawKey !== '' && !isMask && !isPlain) {
    apiKey = rawKey;
  } else if ((isMask || isPlain) && hadSavedKey) {
    useSavedApiKey = true;
  }

  return {
    ...draftEndpoint(), model: $('#ai-model').value.trim(),
    apiKey,
    useSavedApiKey,
    clearApiKey,
  };
}

export function addManualAiModel(id = $('#ai-model-inline')?.value) {
  const model = String(id || '').trim();
  if (!model) return toast('请填写模型 ID', 'error');
  if (!state.aiSelected.some((m) => m.id === model)) state.aiSelected.push(normModel(model));
  if (!state.aiModels.some((m) => m.id === model)) state.aiModels.push(normModel(model));
  $('#ai-model').value = model;
  const input = $('#ai-model-inline');
  if (input) input.value = '';
  renderModelChips();
}

export function closeAiSettings() {
  aiDraft = null;
  modelsFetchSeq++;
  resetModelFetchButton();
  state.aiModels = savedModels();
  $('#ai-apikey').value = '';
  closeModelPicker();
  closeModal('#modal-settings');
  syncSelectedModelsFromSettings();
}

let threadSeq = 0;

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
  const container = ensureThreadContainer(thread) || $('#ai-messages');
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
    if (thread?.id === state.activeThreadId) aiStickScroll();
    return;
  }
  if (group && isNote && !isGroup) {
    const root = ensureLiveSteps(thread);
    markTurnNode(thread, el);
    root.__list.appendChild(el);
    refreshLiveSteps(thread);
    if (thread?.id === state.activeThreadId) aiStickScroll();
    return;
  }
  if (group && !isUser && !isGroup && !isStep && !isNote
    && !el?.classList?.contains('ai-live-steps')) {
    group.appendChild(el);
  } else {
    container.appendChild(el);
  }
  while (container.children.length > AI_DOM_LIMIT) container.removeChild(container.firstChild);
  if (thread?.id === state.activeThreadId) aiStickScroll();
}

// ── 单时间线过程视窗（180px + 20px 顶部 mask + 自动贴底）────────────────────
// 一回合跑十几步时全平铺会把结论顶出屏幕：首个步骤挂载即建一个固定视窗
// 容器（顶部 22px 状态条 + 单滚动时间线），按时间顺序混排思考行、
// 轻量中间说明行与 22px 步骤行；点状态条原地展开全部。
// 收口时把这里的 .ai-step-list 原样交给折叠区（节点不重建）→ 行高一致、0px 跳变。
const LIVE_STEPS_MAX_H = 180;

function liveStepsLabel({ done, failed, hasConfirm, expanded, overflow }) {
  const status = hasConfirm ? '待确认' : '正在执行';
  const shortStatus = hasConfirm ? '待确认' : '执行中';
  return {
    label: `${status} · 已完成 ${done} 步`,
    labelShort: `${shortStatus} · ${done} 步`,
    fail: failed ? `· ${failed} 失败` : '',
    toggle: expanded ? '收起' : '展开全部',
    toggleShort: expanded ? '收起' : '展开',
    showToggle: overflow || hasConfirm,
  };
}

export function ensureLiveSteps(thread) {
  if (thread?.liveStepsEl?.parentNode) return thread.liveStepsEl;
  const root = mkEl('div', 'ai-live-steps');
  root.dataset.overflow = 'false';
  root.dataset.expanded = 'false';
  const head = mkEl('button', 'ai-live-steps-head');
  head.type = 'button';
  head.setAttribute('aria-expanded', 'false');
  const dot = mkEl('span', 'ai-live-steps-dot');
  const label = mkEl('span', 'ai-live-steps-label');
  const labelShort = mkEl('span', 'ai-live-label-short');
  const fail = mkEl('span', 'ai-live-steps-fail');
  fail.hidden = true;
  const toggle = mkEl('span', 'ai-live-steps-toggle');
  const toggleShort = mkEl('span', 'ai-live-toggle-short');
  toggle.hidden = true;
  toggleShort.hidden = true;
  const chev = mkEl('span', 'ai-live-steps-chev');
  chev.innerHTML = icon('chevronRight', { size: 12 });
  head.append(dot, label, labelShort, fail, toggle, toggleShort, chev);
  head.addEventListener('click', () => {
    root.__userExpanded = !root.__userExpanded;
    refreshLiveSteps(thread);
    if (thread?.id === state.activeThreadId) aiStickScroll();
  });
  const viewport = mkEl('div', 'ai-live-steps-viewport');
  const list = mkEl('div', 'ai-step-list');
  viewport.append(list);
  root.append(head, viewport);
  root.__list = list;
  root.__viewport = viewport;
  // 视觉顺序：放在回合头之后、其他内容之前；收口前一直留在回合容器里。
  const group = thread?.turnGroupEl?.parentNode ? thread.turnGroupEl : null;
  if (group) {
    const afterHead = group.querySelector('.ai-turn-head');
    if (afterHead && group.children[0] === afterHead) group.insertBefore(root, group.children[1] || null);
    else group.appendChild(root);
    markTurnNode(thread, root);
  } else {
    appendToThreadView(thread, root);
  }
  if (thread) thread.liveStepsEl = root;
  return root;
}

/// 确认卡是否正挂在底部锚定槽（且属于当前过程视窗的线程×回合）。
function confirmAnchorAwaiting(root) {
  const anchor = $('#ai-confirm-anchor');
  if (!anchor || anchor.classList.contains('hidden')) return false;
  if (!anchor.querySelector?.('.ai-confirm-context')) return false;
  // 新登记表按线程归属判定（旧式单测直接挂 DOM 时 ownerKey 未设，退回回合 token 判定）
  if (anchor.__ownerKey != null) {
    const rootKey = root?.__threadId || '__global__';
    if (anchor.__ownerKey !== rootKey) return false;
  }
  const owner = anchor.__turn;
  return !owner || !root?.__turn || owner === root.__turn;
}

const CONFIRM_ANCHOR_GLOBAL = '__global__';
const confirmAnchorKey = (threadId) => threadId || CONFIRM_ANCHOR_GLOBAL;

/// 切会话后同步底部确认卡槽：只挂当前活动线程登记的待确认卡，其余线程的留在登记表里
/// （节点保留事件监听，切回仍可继续审批；切走不串台）。
export function syncConfirmAnchorForActiveThread() {
  const anchor = $('#ai-confirm-anchor');
  if (!anchor) return;
  const pending = anchor.__pending;
  if (!pending || typeof pending.get !== 'function') return;
  const key = confirmAnchorKey(state.activeThreadId);
  const entry = pending.get(key);
  if (entry && Array.isArray(entry.nodes) && entry.nodes.length) {
    anchor.replaceChildren(...entry.nodes);
    anchor.__ownerKey = key;
    anchor.__threadId = entry.threadId || null;
    anchor.__turn = entry.turn || null;
    anchor.classList.remove('hidden');
  } else {
    anchor.replaceChildren();
    anchor.classList.add('hidden');
    anchor.__ownerKey = null;
    anchor.__threadId = null;
    anchor.__turn = null;
  }
}

/// 清空 / 删除会话时彻底释放它名下的待确认卡（不影响其他线程当前挂着的卡）。
export function releaseConfirmAnchor(threadId = null) {
  const anchor = $('#ai-confirm-anchor');
  if (!anchor) return;
  const pending = anchor.__pending;
  const key = confirmAnchorKey(threadId);
  if (pending && typeof pending.delete === 'function') pending.delete(key);
  if (anchor.__ownerKey === key || (threadId && anchor.__threadId === threadId)) {
    anchor.replaceChildren();
    anchor.classList.add('hidden');
    anchor.__ownerKey = null;
    anchor.__threadId = null;
    anchor.__turn = null;
  }
}

/// 时间线内容高度：真实浏览器读 scrollHeight，假 DOM 用行高估算，统一以 180px 为阈值。
function timelineHeight(list, viewport) {
  const sh = Number(viewport?.scrollHeight) || 0;
  if (sh > 0) return sh;
  let h = 0;
  for (const n of list?.children || []) {
    if (n.classList?.contains('ai-live-note')) h += 26;
    else if (n.classList?.contains('ai-step')) {
      h += 22;
      const panel = n.querySelector?.('.ai-step-detail-panel');
      if (panel && !panel.hidden) h += 84;
    } else h += 22;
  }
  const count = list?.children?.length || 0;
  return h + Math.max(0, count - 1) * 2;
}

/// 过程视窗的状态重算：步骤计数、是否超出 180px、是否待确认（底部锚定槽）。
/// 每次步骤挂载/状态变化/卡片出现或结算后调用，纯读 DOM，幂等。
export function refreshLiveSteps(thread) {
  const root = thread?.liveStepsEl;
  if (!root?.parentNode) return;
  const list = root.__list;
  const viewport = list?.parentElement;
  if (!list || !viewport) return;
  const steps = [...list.children].filter((n) => n.classList.contains('ai-step'));
  const done = steps.filter((n) => !['running', 'pending'].includes(n.dataset.status || '')).length;
  const failed = steps.filter((n) => n.dataset.status === 'error').length;
  const hasConfirm = confirmAnchorAwaiting(root);
  const overflow = timelineHeight(list, viewport) > LIVE_STEPS_MAX_H;
  const expanded = !!root.__userExpanded;
  root.dataset.overflow = String(overflow);
  root.dataset.expanded = String(expanded);
  const head = root.querySelector('.ai-live-steps-head');
  const text = liveStepsLabel({ done, failed, hasConfirm, expanded, overflow });
  const label = root.querySelector('.ai-live-steps-label');
  label.textContent = text.label;
  const labelShort = root.querySelector('.ai-live-label-short');
  labelShort.textContent = text.labelShort;
  const fail = root.querySelector('.ai-live-steps-fail');
  fail.textContent = text.fail;
  fail.hidden = !text.fail;
  const toggle = root.querySelector('.ai-live-steps-toggle');
  toggle.textContent = text.toggle;
  toggle.hidden = !text.showToggle;
  const toggleShort = root.querySelector('.ai-live-toggle-short');
  toggleShort.textContent = text.toggleShort;
  toggleShort.hidden = !text.showToggle;
  root.dataset.awaiting = String(hasConfirm);
  head?.setAttribute('aria-expanded', String(expanded));
  // 锁高时把视窗滚到底：只露最新内容，顶部渐隐提示上面还有内容
  viewport.scrollTop = overflow && !expanded ? (viewport.scrollHeight || 0) : 0;
}

/// 轻量中间说明行：无头像、无元信息、无气泡，2px accent 左竖条 + 单行正文。
export function createLiveNote(text = '') {
  const note = mkEl('div', 'ai-live-note');
  const bar = mkEl('span', 'ai-live-note-bar');
  bar.setAttribute('aria-hidden', 'true');
  const body = mkEl('div', 'ai-live-note-text');
  const raw = String(text || '').trim();
  if (!raw.includes('`')) {
    body.textContent = raw;
  } else {
    const parts = raw.split('`');
    parts.forEach((part, i) => {
      if (!part) return;
      if (i % 2 === 1) body.appendChild(mkEl('code', null, part));
      else body.appendChild(document.createTextNode(part));
    });
  }
  if (!body.children?.length && !body.textContent) body.textContent = raw;
  note.append(bar, body);
  return note;
}

/// 向当前回合时间线追加一条轻量中间说明（agent 轮次调用工具前的说明）。
export function appendLiveNote(thread, text) {
  const root = ensureLiveSteps(thread);
  markTurnNode(thread, root);
  const note = createLiveNote(text);
  note.__turn = thread?.turnToken || undefined;
  root.__list.appendChild(note);
  refreshLiveSteps(thread);
  if (thread?.id === state.activeThreadId) aiStickScroll();
  return note;
}

/// 向当前回合时间线追加一条思考行（agent 每轮思考结束后由 ai-agent-run 调用）。
export function appendLiveThinking(thread, { text = '', durationMs = null } = {}) {
  if (!String(text || '').trim()) return null;
  const root = ensureLiveSteps(thread);
  markTurnNode(thread, root);
  const item = createThinkingItem({ text, durationMs });
  item.__turn = thread?.turnToken || undefined;
  root.__list.appendChild(item);
  refreshLiveSteps(thread);
  if (thread?.id === state.activeThreadId) aiStickScroll();
  return item;
}

/// 工具步骤挂载入口（ai-agent-run 用）：首个工具步骤建过程视窗，其余只往共享列表追加。
/// 返回宿主的 DOM 节点（注记要插在视窗之前，而不是插进步骤列表里）。
export function mountAgentStep(thread, step) {
  const root = ensureLiveSteps(thread);
  markTurnNode(thread, step);
  root.__list.append(step);
  // 回合头元信息：有工具步骤的回合第 1 行省略末尾单步耗时
  const group = thread?.turnGroupEl?.parentNode ? thread.turnGroupEl : null;
  if (group && group.dataset.hasTools !== 'true') {
    group.dataset.hasTools = 'true';
    paintTurnMeta(group);
  }
  refreshLiveSteps(thread);
  if (thread?.id === state.activeThreadId) aiStickScroll();
  return root;
}

// 本轮 DOM 归属标记：回合开始时换一个新 token，回合内挂进来的节点都带上它，
// 收口时按 token 收集。比"锚点节点 + 遍历兄弟"稳——DOM 上限裁剪掉旧节点时
// 锚点可能先被裁掉，token 标记则只影响被裁掉的那些节点。
function markTurnNode(thread, el) {
  if (!el || !thread) return;
  if (thread.turnToken) el.__turn = thread.turnToken;
  if (thread.id) el.__threadId = thread.id;
}

// ── 两级渐进披露折叠块（T3 Code 风格）─────────────────────────────────────
// 一级：`工作了 1 分 42 秒 · 1 失败 ›` —— 无底色无边框的一行，紧贴结论上方。
// 二级：`.ai-turn-summary-row`（汇总 + 只读时间戳）+ 原子步骤单行，单行点开原地
// 展开 `.ai-step-detail-panel`。
//
// 唯一 DOM 工厂：流式收口（endAiTurn，拿现成的节点）与磁盘历史回放
// （renderThreadEntries，拿 entries 数据）都只走 buildTurnFoldFragment /
// createTurnFold，杜绝「实时一套、回放另一套」的 DOM 分叉。
const STEP_ICON_OF = {
  thinking: 'brain',
  exec: 'terminal',
  read_terminal: 'terminal',
  read_file: 'file',
  tail_file: 'file',
  edit_file: 'file',
  search_file: 'search',
  list_dir: 'folder',
  file_size: 'info',
  read_journal: 'listChecks',
  host_info: 'info',
};

/// 中间省略的路径渲染：目录可省略、文件名完整。步骤行的文件类工具都走这条。
const STEP_PATH_TOOLS = new Set(['read_file', 'tail_file', 'search_file', 'list_dir', 'file_size', 'edit_file']);

export function stepIconName(tool) {
  return STEP_ICON_OF[String(tool || '')] || 'file';
}

/// 过程区时间统一中文：`6.3 秒`（≥10s 取整）。空值不渲染。
export function fmtStepDuration(ms) {
  const v = Number(ms);
  if (ms == null || !Number.isFinite(v) || v < 0) return '';
  return v >= 10_000 ? `${Math.round(v / 1000)} 秒` : `${(v / 1000).toFixed(1)} 秒`;
}

/// 一级折叠头的中文耗时：`工作了 23 秒` / `工作了 1 分 42 秒`。
export function fmtWorkDuration(ms) {
  const totalSec = Math.max(1, Math.round(Math.max(0, Number(ms) || 0) / 1000));
  if (totalSec < 60) return `工作了 ${totalSec} 秒`;
  return `工作了 ${Math.floor(totalSec / 60)} 分 ${totalSec % 60} 秒`;
}

/// 汇总行右侧的只读时间戳 HH:MM。
export function fmtClock(at) {
  const d = new Date(Number(at) || Date.now());
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function splitStepPath(path) {
  const s = String(path || '');
  const i = s.lastIndexOf('/');
  if (i <= 0) return { dir: '', file: s };
  return { dir: s.slice(0, i + 1), file: s.slice(i + 1) };
}

function mkEl(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text != null) el.textContent = text;
  return el;
}

/// 步骤行预览内容：文件类拆「目录 + 文件名」（中间省略且不产生拼接空格），
/// 命令走等宽单行，其它工具用一句说明。
function fillStepPreview(preview, step, tool, showHost = false) {
  // 单机回放不画 @主机：host 字段在落库时就写进去了，能否渲染只由「本轮主机数」决定，
  // 流式与历史回放走同一条判定（与 ai-agent-ui 的 hostsInTurn() > 1 同构）。
  const host = showHost ? String(step.host || '').replace(/^@/, '').trim() : '';
  if (host) preview.append(mkEl('span', 'ai-step-host-prefix', '@' + host));
  const raw = String(step.command ?? step.text ?? '').trim();
  if (STEP_PATH_TOOLS.has(tool) && raw) {
    const { dir, file } = splitStepPath(raw);
    // dir 与 file 必须是兄弟节点且之间不插空白：目录省略后路径不能多出一个空格。
    if (dir) preview.append(mkEl('span', 'ai-step-dir', dir));
    preview.append(mkEl('span', 'ai-step-file', file));
    return;
  }
  const label = tool === 'thinking'
    ? firstThinkingLine(raw)
    : (step.preview || raw || String(step.name || tool));
  preview.append(mkEl('span', 'ai-step-preview-text', label));
}

/// 思考行只露第一句（完整推理进二级面板）。
function firstThinkingLine(text) {
  const line = String(text || '').split(/[\r\n]+/).map((s) => s.trim()).filter(Boolean)[0] || '';
  const chars = Array.from(line);
  return chars.length > 90 ? chars.slice(0, 90).join('') + '…' : line;
}

/// 等宽输出是否需要横向滚动：展开时量一次，只有真的溢出才给右侧淡出提示
/// （常驻 mask 会把不溢出的短输出右缘也磨掉）。
/// 淡出由外层 `.ai-step-detail-code` 承载（边框/圆角/底色都在它身上），
/// 所以可滚标记同时打到外层，避免 mask 直接作用在带边框的 `<pre>` 上。
export function markPreScrollable(pre) {
  if (!pre) return;
  const flag = (pre.scrollWidth || 0) > (pre.clientWidth || 0) + 1 ? '1' : '0';
  pre.dataset.scrollable = flag;
  const code = pre.parentElement;
  if (code?.classList?.contains('ai-step-detail-code')) code.dataset.scrollable = flag;
}

/// 二级详情面板：顶栏（状态前置 + 复制）与正文（思考段落 / 命令输出）。
function buildStepDetailPanel(step, tool, status) {
  const panel = mkEl('div', 'ai-step-detail-panel');
  panel.hidden = true;
  const isError = status === 'error';
  const meta = mkEl('div', 'ai-step-detail-meta');
  const left = mkEl('span', 'ai-step-detail-meta-left' + (isError ? ' is-error' : ''));
  if (tool === 'thinking') {
    const dur = fmtStepDuration(step.durationMs);
    left.textContent = '思考片段' + (dur ? ` · ${dur}` : '');
  } else {
    // 状态前置：exec 只认退出码；其它工具失败时必须是「失败」，不能把失败标成「完成」。
    const exitLabel = tool === 'exec'
      ? `退出码 ${step.exitCode ?? (isError ? 1 : 0)}`
      : (isError ? '失败' : (step.label || '完成'));
    const host = String(step.host || '').replace(/^@/, '').trim();
    const dur = fmtStepDuration(step.durationMs);
    left.textContent = [exitLabel, host ? `@${host}` : '', dur].filter(Boolean).join(' · ');
  }
  const cmd = String(step.command || '').trim();
  const out = String(step.output || '').trim();
  // `$ 命令` 只属于 exec：read_file / edit_file 的 command 是路径，拼上去会变成
  // `$ /etc/nginx/nginx.conf`（历史详情与复制内容都失真）。
  const copyPayload = tool === 'thinking'
    ? String(step.text || '')
    : (tool === 'exec'
      ? [cmd ? `$ ${cmd}` : '', out].filter(Boolean).join('\n')
      : [cmd, out].filter(Boolean).join('\n'));
  const copy = mkEl('button', 'ai-step-copy-btn');
  copy.type = 'button';
  copy.innerHTML = `${icon('copy', { size: 11 })}<span>复制</span>`;
  copy.addEventListener('click', (e) => {
    e.stopPropagation();
    Promise.resolve(copyText(copyPayload)).catch(() => {});
    copy.classList.add('copied');
    copy.innerHTML = `${icon('check', { size: 11 })}<span>已复制</span>`;
    setTimeout(() => {
      if (!copy.isConnected) return;
      copy.classList.remove('copied');
      copy.innerHTML = `${icon('copy', { size: 11 })}<span>复制</span>`;
    }, 1500);
  });
  meta.append(left, copy);
  panel.append(meta);
  if (tool === 'thinking') {
    panel.append(mkEl('div', 'ai-step-detail-prose', String(step.text || '')));
  } else {
    const pre = mkEl('pre', 'ai-step-detail-pre' + (isError ? ' is-wrap' : ''));
    const body = out || String(step.text || '').trim() || '（历史记录未保留完整输出）';
    pre.textContent = tool === 'exec' && cmd ? `$ ${cmd}\n${body}` : body;
    // 边框 / 圆角 / 底色 / overflow 在容器上承载：<pre> 只负责滚动，
    // 右侧淡出用容器伪元素叠一条渐变，不会再把右边框和圆角一起溶掉。
    const code = mkEl('div', 'ai-step-detail-code');
    code.append(pre);
    panel.append(code);
  }
  return panel;
}

/// 一级折叠头 + 二级展开区（返回两段节点，调用方决定包在哪个容器里）。
/// `steps` 走数据（历史回放），`nodes` 走现成节点（流式收口），两条路同构。
export function buildTurnFoldFragment({
  durationMs = null,
  time = '',
  steps = null,
  nodes = null,
  countNodes = null,
  stepList = null,
  hostCount = 1,
  onToggle = null,
} = {}) {
  const counts = foldCounts({ steps, nodes: nodes || countNodes || (stepList ? [...stepList.children] : null) });
  const failCount = counts.failCount;

  const head = mkEl('button', 'ai-turn-fold-head');
  head.type = 'button';
  head.setAttribute('aria-expanded', 'false');
  const label = mkEl('span', 'ai-turn-fold-label');
  // 老历史没有回合耗时：优雅回退成「已执行 N 步」，不留一个空头。
  label.textContent = durationMs == null ? `已执行 ${counts.stepCount} 步` : fmtWorkDuration(durationMs);
  head.append(label);
  if (failCount) head.append(mkEl('span', 'ai-turn-fold-fail', ` · ${failCount} 失败`));
  const chev = mkEl('span', 'ai-turn-fold-chev');
  chev.innerHTML = icon('chevronRight', { size: 12 });
  head.append(chev);

  const body = mkEl('div', 'ai-turn-fold-body');
  body.hidden = true;

  // 汇总行：`[hammer] 已执行 13 条命令，1 项环境识别` + 右对齐只读时间戳。
  const row = mkEl('div', 'ai-turn-summary-row');
  const sumIcon = mkEl('span', 'ai-turn-summary-icon');
  sumIcon.innerHTML = icon('hammer', { size: 13 });
  const sumText = mkEl('span', 'ai-turn-summary-text');
  sumText.append(mkEl('span', null, turnSummaryLabel({ ...counts, hostCount })));
  if (failCount) {
    sumText.append(mkEl('span', 'is-fail-txt', hostCount > 1 ? ` · ${failCount} 失败` : `，${failCount} 项失败`));
  }
  const sumTime = mkEl('span', 'ai-turn-summary-time', time || '');
  if (!time) sumTime.hidden = true;
  row.append(sumIcon, sumText, sumTime);
  body.append(row);

  // 单机（hostCount <= 1）回放不渲染 @主机 前缀：与流式态 hostsInTurn() > 1 同一条判定。
  const showHost = hostCount > 1;
  const mapStep = (s) => {
    if (!s) return null;
    if (s.kind === 'note') return createLiveNote(s.text || '');
    if (s.kind === 'thinking') return createThinkingItem(s);
    return createStepItem(s, { showHost });
  };
  const list = steps ? steps.map(mapStep).filter(Boolean) : (nodes || []);
  // 步骤行统一进共享列表容器：执行中视窗（.ai-live-steps）与收口后的折叠区用的是
  // 同一个 .ai-step-list（gap 2px / 22px 行高），收口只是换父容器，像素零跳变。
  let listEl = stepList || null;
  const ensureList = () => {
    if (!listEl) {
      listEl = mkEl('div', 'ai-step-list');
      body.append(listEl);
    }
    return listEl;
  };
  if (stepList) body.append(stepList);
  for (const node of list) {
    if (!node) continue;
    if (node.classList?.contains('ai-step') || node.classList?.contains('ai-live-note')) {
      ensureList().append(node);
      continue;
    }
    body.append(node);
  }

  head.addEventListener('click', () => {
    body.hidden = !body.hidden;
    head.setAttribute('aria-expanded', String(!body.hidden));
    onToggle?.(!body.hidden);
  });
  return { head, body };
}

/// 折叠区的统计口径：命令行数 / 环境识别 / 失败数 / 步骤数。
/// 传节点时按 `.ai-step`（含后代）数，传数据时按 kind 数 —— 同一个口径。
function foldCounts({ steps, nodes } = {}) {
  let stepCount = 0;
  let cmdCount = 0;
  let envCount = 0;
  let failCount = 0;
  if (Array.isArray(steps)) {
    for (const s of steps) {
      if (!s) continue;
      if (s.kind === 'note') continue;
      stepCount += 1;
      if (s.kind === 'thinking') continue;
      const tool = String(s.tool || s.name || '');
      if (tool === 'exec') cmdCount += 1;
      if (tool === 'host_info') envCount += 1;
      // 失败口径：显式 error/warn，或 exec 非零退出码（落库时 status 可能仍是 ok，
      // 旧版记录甚至没有 status —— 退出码是权威信号）。
      if (s.status === 'error' || s.status === 'warn'
        || (tool === 'exec' && s.exitCode != null && Number(s.exitCode) !== 0)) failCount += 1;
    }
    return { stepCount, cmdCount, envCount, failCount };
  }
  for (const n of nodes || []) {
    if (!n || n.classList?.contains?.('ai-live-note')) continue;
    const list = n?.matches?.('.ai-step') ? [n] : [...(n?.querySelectorAll?.('.ai-step') || [])];
    for (const item of list) {
      stepCount += 1;
      const tool = String(item.dataset?.tool || '');
      if (tool === 'exec') cmdCount += 1;
      if (tool === 'host_info') envCount += 1;
      if (item.dataset?.status === 'error') failCount += 1;
    }
  }
  return { stepCount, cmdCount, envCount, failCount };
}

/// 汇总行文案：单机 `已执行 13 条命令，1 项环境识别`；
/// 多机 `3 台主机 · 4 条命令`（主机数已占前缀，命令数不再叠「已执行」，否则 360px 放不下）。
export function turnSummaryLabel({ hostCount = 1, cmdCount = 0, envCount = 0, stepCount = 0 } = {}) {
  const cmds = cmdCount ? `${cmdCount} 条命令` : `${stepCount} 步`;
  if (hostCount > 1) {
    return [`${hostCount} 台主机`, cmds, envCount ? `${envCount} 项环境识别` : ''].filter(Boolean).join(' · ');
  }
  const parts = [cmdCount ? `已执行 ${cmdCount} 条命令` : `已执行 ${stepCount} 步`];
  if (envCount) parts.push(`${envCount} 项环境识别`);
  return parts.join('，');
}

/// 只读原子步骤行（历史回放 / 折叠区里的普通工具步骤）。
export function createStepItem(step = {}, { showHost = false } = {}) {
  const tool = String(step.tool || step.name || 'tool');
  const raw = String(step.status || 'ok');
  // exec 的非零退出码就是失败态，旧版记录可能把 status 落成 ok。
  const exitFail = tool === 'exec' && step.exitCode != null && Number(step.exitCode) !== 0;
  const status = raw === 'error' || raw === 'warn' || exitFail ? 'error' : raw;
  const item = mkEl('div', 'ai-step ai-step-item');
  item.dataset.tool = tool;
  item.dataset.status = status;
  if (step.at) item.dataset.at = String(step.at);
  const row = mkEl('div', 'ai-step-row');
  const head = mkEl('button', 'ai-step-head');
  head.type = 'button';
  head.setAttribute('aria-expanded', 'false');
  const ic = mkEl('span', 'ai-step-icon');
  ic.innerHTML = icon(stepIconName(tool), { size: 16 });
  const preview = mkEl('span', 'ai-step-preview'
    + (tool === 'exec' ? ' is-mono' : '')
    + (STEP_PATH_TOOLS.has(tool) ? ' is-path' : ''));
  fillStepPreview(preview, step, tool, showHost);
  const statusEl = mkEl('span', 'ai-step-status');
  if (status === 'error') {
    statusEl.classList.add('ai-step-status-error');
    statusEl.textContent = tool === 'exec' ? `退出码 ${step.exitCode ?? 1}` : '失败';
  } else if (status === 'skipped') {
    statusEl.classList.add('ai-step-status-muted');
    statusEl.textContent = step.reason === 'sudo' ? '未输入密码' : '已跳过';
  } else if (status === 'aborted') {
    statusEl.classList.add('ai-step-status-muted');
    statusEl.textContent = '已中止';
  } else {
    statusEl.classList.add('ai-step-status-muted');
    statusEl.textContent = fmtStepDuration(step.durationMs);
    // 纯耗时单独打标：260px 窄档只隐藏它，不能连「待确认 / 已跳过」一起收掉。
    if (statusEl.textContent) statusEl.classList.add('ai-step-status-dur');
  }
  const chev = mkEl('span', 'ai-step-chev');
  chev.innerHTML = icon('chevronRight', { size: 12 });
  head.append(ic, preview, statusEl, chev);
  row.append(head);
  const panel = buildStepDetailPanel(step, tool, status);
  head.addEventListener('click', () => {
    panel.hidden = !panel.hidden;
    head.setAttribute('aria-expanded', String(!panel.hidden));
    if (!panel.hidden) markPreScrollable(panel.querySelector('.ai-step-detail-pre'));
  });
  item.append(row, panel);
  return item;
}

/// 只读思考片段行：一级只露首句，二级给完整推理 + 复制。
export function createThinkingItem({ text = '', durationMs = null, at = null } = {}) {
  const item = createStepItem({
    tool: 'thinking',
    status: 'ok',
    text: String(text || ''),
    durationMs,
    at,
  });
  item.dataset.tool = 'thinking';
  return item;
}

/// 一次性 AI 回合容器：唯一 Logo + 2 行统一回合头（第 1 行元信息、第 2 行折叠入口 + 去框作用域）。
export function createTurnGroup({ thread = null, stamp = null } = {}) {
  const group = mkEl('div', 'ai-turn-group');
  group.dataset.state = 'running';
  group.dataset.hasTools = 'false';
  const head = mkEl('div', 'ai-turn-head');
  const meta = mkEl('div', 'ai-meta');
  const avatar = mkEl('span', 'ai-avatar');
  avatar.setAttribute('aria-hidden', 'true');
  avatar.innerHTML = '<img src="./ai-avatar.svg" alt="" width="24" height="24">';
  const metaText = makeMetaText(stamp || fmtClock(Date.now()));
  const copy = mkEl('button', 'ai-copy');
  copy.type = 'button';
  copy.title = '复制本轮回答';
  copy.setAttribute('aria-label', '复制本轮回答');
  copy.innerHTML = icon('copy', { size: 11 });
  copy.hidden = true;
  copy.addEventListener('click', async (ev) => {
    ev.stopPropagation();
    const ok = await copyText(group.__copyPayload ?? '');
    if (!ok) { toast('复制失败：剪贴板不可用', 'error'); return; }
    copy.classList.add('copied');
    copy.innerHTML = icon('check') + '<span>已复制</span>';
    setTimeout(() => {
      copy.classList.remove('copied');
      copy.innerHTML = icon('copy', { size: 11 });
    }, 1500);
  });
  meta.append(avatar, metaText, copy);
  const subhead = mkEl('div', 'ai-turn-subhead');
  head.append(meta, subhead);
  group.append(head);
  group.__head = head;
  group.__subhead = subhead;
  group.__metaText = metaText;
  group.__copy = copy;
  group.__stamp = stamp || fmtClock(Date.now());
  if (thread) markTurnNode(thread, group);
  return group;
}

/// 元信息行分段：时间/模型/思考档位/tokens 各为独立 nowrap span（整段折行）。
function writeMetaParts(metaEl, parts) {
  if (!metaEl) return;
  const seg = (Array.isArray(parts) ? parts : []).filter((x) => x != null && x !== '').map((x) => String(x));
  if (!metaEl.__segmented && !(metaEl.children?.length)) {
    // 兼容桩对象/旧结构：没有分段标记且没有子节点时退回纯文本
    metaEl.textContent = seg.join(' · ');
    return;
  }
  metaEl.__segmented = true;
  const nodes = seg.map((part, i) => mkEl('span', 'ai-meta-seg', i === 0 ? part : ` · ${part}`));
  if (typeof metaEl.replaceChildren === 'function') metaEl.replaceChildren(...nodes);
  else {
    metaEl.children = nodes;
    metaEl.textContent = seg.join(' · ');
  }
}

function makeMetaText(stamp) {
  const el = mkEl('span', 'ai-meta-text');
  el.__segmented = true;
  writeMetaParts(el, [stamp]);
  return el;
}

function turnGroupOf(el) {
  if (!el) return null;
  if (el.__turnGroup) return el.__turnGroup;
  try { return el.closest?.('.ai-turn-group') || null; } catch { return null; }
}

/// 回合头第 1 行元信息重绘：
/// - 有工具步骤且执行中：`时间 · 模型 · 思考:档位 · 执行中`
/// - 有工具步骤且完成：`时间 · 模型 · 思考:档位 · tokens …`（省略末尾单步耗时）
/// - 无工具步骤：保留 tokens 与单次耗时（纯问答）
function paintTurnMeta(group) {
  if (!group) return;
  const metaEl = group.__metaText || group.querySelector?.('.ai-meta-text');
  if (!metaEl) return;
  const d = group.__metaData || {};
  const parts = [group.__stamp || fmtClock(Date.now())];
  if (d.model) parts.push(d.model);
  if (d.effortLabel) parts.push(`思考:${d.effortLabel}`);
  if (d.trimmed) parts.push(d.trimmed);
  const hasTools = group.dataset.hasTools === 'true';
  const running = group.dataset.state !== 'done';
  if (hasTools && running) {
    parts.push('执行中');
  } else {
    if (d.tokens) parts.push(d.tokens);
    if (!hasTools && d.elapsedMs != null) parts.push((d.elapsedMs / 1000).toFixed(1) + 's');
  }
  writeMetaParts(metaEl, parts);
}

function setTurnScopeOnGroup(group, { text = '', hosts = [], totalHosts = 1, modeLabel = '手动确认', tip = '' } = {}) {
  if (!group) return null;
  const subhead = group.__subhead || group.querySelector?.('.ai-turn-subhead');
  if (!subhead) return null;
  const multi = Number(totalHosts) > 1;
  const names = (Array.isArray(hosts) ? hosts : []).filter(Boolean);
  const scopeText = text || (multi
    ? `${Number(totalHosts)} 台主机 · ${modeLabel}`
    : `${names[0] || '本机'} · ${modeLabel}`);
  const tipText = multi ? (tip || names.join('、')) : '';
  let scope = subhead.querySelector('.ai-turn-scope');
  if (!scope) {
    scope = mkEl('span', 'ai-turn-scope');
    const ico = mkEl('span', 'ai-turn-scope-ico');
    ico.innerHTML = icon('zap', { size: 11 });
    const txt = mkEl('span', 'ai-turn-scope-text');
    const tipEl = mkEl('span', 'ai-turn-scope-tip');
    scope.append(ico, txt, tipEl);
    subhead.append(scope);
  }
  scope.dataset.multi = String(multi);
  scope.setAttribute('tabindex', multi ? '0' : '-1');
  scope.querySelector('.ai-turn-scope-text').textContent = scopeText;
  const tipEl = scope.querySelector('.ai-turn-scope-tip');
  tipEl.textContent = tipText;
  tipEl.hidden = !tipText;
  scope.title = multi ? `${names.join('、')} · ${modeLabel}` : `作用域：${scopeText}`;
  return scope;
}

/// 运行中更新本轮第 2 行去框作用域（由 recordTouchedHost 调用，不再插入独立 .ai-notice）。
export function setTurnScope(thread, info = {}) {
  const group = thread?.turnGroupEl?.parentNode ? thread.turnGroupEl : null;
  if (!group) return null;
  return setTurnScopeOnGroup(group, info);
}

/// 工具回合开始：换新 token 并记录回合起点（endAiTurn 用它们认本轮节点、算耗时）。
export function beginAiTurn(thread) {
  const token = {};
  if (thread) {
    thread.turnToken = token;
    thread.turnStartedAt = Date.now();
    // 新回合的第一步必须另起过程视窗，不能续到上一轮那个（可能还没收口）
    thread.liveStepsEl = null;
    const group = createTurnGroup({ thread, stamp: fmtClock(thread.turnStartedAt) });
    group.__turn = token;
    const container = ensureThreadContainer(thread) || $('#ai-messages');
    if (container) container.appendChild(group);
    thread.turnGroupEl = group;
    if (thread.id === state.activeThreadId) aiStickScroll();
  }
  return token;
}

/// 回合收口：本轮的最后一条助手正文（结论）留在 .ai-turn-conclusion，
/// 过程步骤与轻量说明移入同一回合容器的折叠区（默认收起）——
///   第 2 行：`工作了 X 分 Y 秒 · N 失败 ›  ·  ⚡ 作用域`
///   折叠区：汇总行 + 共享 .ai-step-list（节点不重建，22px 行高 / 2px 行距）
/// 有工具步骤的回合第 1 行元信息省略单次耗时。
export function endAiTurn(thread, token) {
  if (thread && thread.turnToken === token) thread.turnToken = null;
  const container = thread?.containerEl || $('#ai-messages');
  if (!container || !token) return;
  const endedAt = Date.now();
  const startedAt = Number(thread?.turnStartedAt) || 0;
  if (thread) thread.turnStartedAt = 0;
  let group = thread?.turnGroupEl?.parentNode ? thread.turnGroupEl : null;
  if (group && group.__turn !== token) group = null;
  if (thread) {
    thread.turnGroupEl = null;
    thread.liveStepsEl = null;
  }
  if (!group) {
    const legacy = [...container.children].filter((n) => n.__turn === token);
    if (!legacy.length) return;
    group = createTurnGroup({ stamp: fmtClock(startedAt || endedAt) });
    group.__turn = token;
    container.insertBefore(group, legacy[0]);
    for (const n of legacy) group.appendChild(n);
  }
  const active = thread?.id === state.activeThreadId;
  const box = $('#ai-messages');
  // 结论 = 最后一条有正文的助手气泡。断连/中止没有正文时 keep 为 null：
  // 不能提前 return —— 否则未折叠的 .ai-live-steps 与空壳气泡会永远散在回合里。
  // 照常清场残留空气泡，把已完成过程折进 .ai-turn-group 并置 done。
  const allMsgs = [...(group.querySelectorAll?.('.ai-msg') || [])];
  let keep = null;
  for (let i = allMsgs.length - 1; i >= 0; i--) {
    const n = allMsgs[i];
    if (n.dataset?.role !== 'assistant') continue;
    if ((n.querySelector('.ai-body')?.textContent || '').trim()) { keep = n; break; }
  }
  if (keep && keep.dataset.responseState === 'failed') {
    group.dataset.state = 'done';
    paintTurnMeta(group);
    return;
  }

  const liveShell = [...group.children].find((n) => n.classList?.contains('ai-live-steps')) || null;
  let conclusion = keep ? (keep.querySelector('.ai-body')?.textContent || '').trim() : '';
  let placeholderBubble = null;
  if (keep && /^（(已停止生成|AI 未返回内容)）$/.test(conclusion)) {
    // 占位气泡（停止/空返）不是结论：无过程步骤时保留占位早退；
    // 已执行过程在 .ai-live-steps / 过程行里时必须清场占用气泡，把过程正常折进折叠区。
    const hasProcess = !!liveShell || [...group.children].some((n) => n !== keep
      && (n.classList?.contains('ai-step') || n.classList?.contains('ai-live-note')));
    if (!hasProcess) {
      group.dataset.state = 'done';
      paintTurnMeta(group);
      return;
    }
    placeholderBubble = keep;
    keep = null;
    conclusion = '';
  }

  const liveList = liveShell?.__list || liveShell?.querySelector?.('.ai-step-list') || null;
  const pinned = [...group.children].filter((n) => n !== keep && n.classList?.contains('ai-notice'));
  const otherChildren = [...group.children].filter((n) => n !== keep
    && !n.classList?.contains('ai-turn-head')
    && !n.classList?.contains('ai-notice')
    && n !== liveShell);

  const thinkDuration = (thinkBox) => {
    const started = Number(thinkBox?.__startedAt) || 0;
    if (!started) return null;
    return Math.max(0, (Number(thinkBox?.__endedAt) || endedAt) - started);
  };
  const extra = [];
  for (const n of otherChildren) {
    if (n === placeholderBubble) {
      // 占位气泡清场：只保留其中可能存在的思考片段，不把「（已停止生成）」当说明行。
      const thinkBox = n.querySelector?.('.ai-thinking');
      const pThink = (thinkBox?.querySelector('.ai-thinking-text')?.textContent || '').trim();
      if (pThink) extra.push(createThinkingItem({ text: pThink, durationMs: thinkDuration(thinkBox) }));
      n.remove?.();
      continue;
    }
    if (n.classList?.contains('ai-msg') && n.dataset?.role === 'assistant') {
      // 兜底清场：中间助手气泡不再留在时间线，思考/正文转为过程行
      const thinkBox = n.querySelector('.ai-thinking');
      const thinkText = (thinkBox?.querySelector('.ai-thinking-text')?.textContent || '').trim();
      if (thinkText) extra.push(createThinkingItem({ text: thinkText, durationMs: thinkDuration(thinkBox) }));
      const bodyText = (n.querySelector('.ai-body')?.textContent || '').trim();
      if (bodyText) extra.push(createLiveNote(bodyText));
      n.remove?.();
      continue;
    }
    if (n.classList?.contains('ai-step') || n.classList?.contains('ai-live-note')) {
      extra.push(n);
    }
  }
  // 结论气泡里残留的旧版思考胶囊同样收进时间线
  const keepThink = keep?.querySelector?.('.ai-thinking');
  const keepThinkText = (keepThink?.querySelector('.ai-thinking-text')?.textContent || '').trim();
  if (keepThinkText) {
    extra.push(createThinkingItem({ text: keepThinkText, durationMs: thinkDuration(keepThink) }));
    keepThink.remove?.();
  }

  let list = liveList;
  if (!list) list = mkEl('div', 'ai-step-list');
  for (const n of extra) {
    if (n.classList?.contains('ai-step') || n.classList?.contains('ai-live-note')) list.append(n);
  }
  const items = [...(list.children || [])];
  const hasTimeline = items.some((n) => n.classList?.contains('ai-step') || n.classList?.contains('ai-live-note'));
  if (!hasTimeline) {
    if (liveShell) liveShell.remove?.();
    if (!keep) {
      // 断连/中止且没有任何过程与结论：空壳回合一并移除（有通知则保留回合头 + 通知）
      if (!pinned.length) { group.remove?.(); return; }
      group.dataset.state = 'done';
      paintTurnMeta(group);
      return;
    }
    finalizeTurnConclusion(group, keep, conclusion);
    group.dataset.state = 'done';
    paintTurnMeta(group);
    return;
  }

  // 多机回合主机数：步骤行 @主机 前缀去重 + 第 2 行作用域声明
  const observedHosts = new Set(items
    .filter((n) => n.classList?.contains('ai-step'))
    .flatMap((n) => [...(n.querySelectorAll?.('.ai-step-host-prefix') || [])])
    .map((b) => String(b.textContent || '').replace(/^@/, '').trim().toLowerCase())
    .filter(Boolean)).size;
  const scopeEl = group.querySelector('.ai-turn-scope');
  const scopeTxt = scopeEl?.querySelector?.('.ai-turn-scope-text')?.textContent || '';
  const declaredHosts = Number((/(\d+)\s*台/.exec(scopeTxt) || [])[1] || 0);
  const hostCount = Math.max(observedHosts, declaredHosts, scopeEl?.dataset?.multi === 'true' ? 2 : 0) || 1;

  let shrinkAbove = 0;
  if (active && box && !aiPinned) {
    const viewTop = box.getBoundingClientRect?.().top;
    for (const n of [liveShell, ...otherChildren]) {
      const r = n?.getBoundingClientRect?.();
      if (r && r.bottom <= viewTop) shrinkAbove += r.height;
    }
  }

  const { head: foldHead, body } = buildTurnFoldFragment({
    durationMs: startedAt ? Math.max(0, endedAt - startedAt) : null,
    time: fmtClock(endedAt),
    hostCount,
    stepList: list,
    nodes: [...(list.children || [])],
    onToggle: () => { if (active) aiStickScroll(); },
  });
  attachTurnFoldHead(group, foldHead);
  if (keep) finalizeTurnConclusion(group, keep, conclusion);
  const wrap = group.__conclusionWrap || null;
  if (wrap) group.insertBefore(body, wrap);
  else group.append(body);
  for (const n of pinned) {
    if (wrap) group.insertBefore(n, wrap);
    else group.append(n);
  }
  if (liveShell) liveShell.remove?.();
  group.dataset.state = 'done';
  group.dataset.hasTools = 'true';
  paintTurnMeta(group);
  if (active) {
    if (shrinkAbove && box) box.scrollTop = Math.max(0, box.scrollTop - shrinkAbove);
    aiStickScroll();
  }
}

function attachTurnFoldHead(group, head) {
  const subhead = group.__subhead || group.querySelector?.('.ai-turn-subhead');
  if (!subhead || !head) return;
  const scope = subhead.querySelector?.('.ai-turn-scope');
  if (scope) subhead.insertBefore(head, scope);
  else subhead.append(head);
}

function finalizeTurnConclusion(group, keep, conclusion) {
  if (!group || !keep) return;
  keep.querySelector?.('.ai-meta')?.remove?.();
  keep.querySelector?.('.ai-avatar')?.remove?.();
  const wrap = mkEl('div', 'ai-turn-conclusion');
  wrap.append(keep);
  group.append(wrap);
  group.__conclusionWrap = wrap;
  group.__copyPayload = keep.__raw ?? conclusion ?? '';
  const copy = group.__copy;
  if (copy) {
    copy.hidden = false;
    copy.classList.add('always-visible');
  }
}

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

export function deriveThreadTitle(text) {
  const clean = String(text || '').replace(/[\r\n\t]+/g, ' ').replace(/^[#\s*`>-]+/, '').trim();
  if (!clean) return '新对话';
  const chars = Array.from(clean);
  return chars.length > 18 ? chars.slice(0, 18).join('') + '…' : clean;
}

const detachedRequests = new Map();

function discardHolder(h) {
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
const threadPersist = { queued: false, ids: new Set() };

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
export async function flushThreadPersist() {
  const ids = [...threadPersist.ids];
  threadPersist.ids.clear();
  for (const id of ids) {
    const th = state.aiThreads?.get(id);
    if (!th) continue;
    try {
      const res = await api('ai:threadsSave', { thread: snapshotThread(th) });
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
          if (next) switchAiThread(next.id);
        }
      }
      if (evicted.length) refreshThreadUi();
    } catch { /* 纯 Web 预览没有 IPC：内存态照常可用 */ }
  }
}

/// 会话被删除时同步磁盘（单条 / 批量共用）。
export function persistThreadsDelete(ids) {
  const list = (Array.isArray(ids) ? ids : [ids]).filter(Boolean);
  if (!list.length) return;
  for (const id of list) threadPersist.ids.delete(id);
  api('ai:threadsDelete', { ids: list }).catch(() => {});
}

/// 启动时把磁盘上的历史会话灌回内存（只还原数据，不建容器、不建连）。
/// 返回载入条数；没有任何历史时保留现有的空会话。
export async function loadAiThreadsFromDisk() {
  let res = null;
  try {
    res = await api('ai:threads', {});
  } catch {
    return 0;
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
  refreshThreadUi();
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
export function messageEntryOf(text, { role = 'user', mentions = [], chips = [], at } = {}) {
  const chipMeta = (chips || []).filter((c) => c && c.type === 'chip').map((c) => ({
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
    at: at || Date.now(),
  };
}

/// 历史会话切回时按 entries 懒渲染（容器首次创建时才跑；不触发生成、不建连）。
/// entries 是完整 UI 时间线：消息气泡 + 思考片段 + 工具步骤 + 轻量说明 + chip 元信息。
/// 有过程条目的助手回复与流式收口共用 .ai-turn-group / .ai-turn-head / .ai-turn-subhead /
/// .ai-turn-fold-body / .ai-turn-conclusion 同一套 DOM 构造，回放与实时完全同构。
function historyScopeHostCount(entry, pendingSteps) {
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
  for (const entry of entries) {
    if (!entry) continue;
    if (isUserEntry(entry)) {
      if (pending.length) flushTurn(pending);
      pending = [];
      const el = renderAiMessage('user', entry.text || '', {
        thread,
        mentions: entry.mentions || [],
        md: false,
        silent: true,
        at: entry.at,
      });
      if (!el) continue;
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
function attachHistoryChips(bubble, chips) {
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

export function createAiThread({ scope = null, hostId = null, hostName = null, sessionId = null, title = '新对话' } = {}) {
  if (!state.aiThreads) state.aiThreads = new Map();

  // 上限由 settings.ai.maxThreads 决定（默认 100，钳制 20..=500）：
  // 淘汰非活动、非忙碌会话，空会话优先、最旧其次；后端 upsert 时也会按同一口径淘汰并把 id 回报。
  const limit = aiMaxThreads();
  if (state.aiThreads.size >= limit) {
    const candidates = [...state.aiThreads.values()]
      .filter((th) => th.id !== state.activeThreadId && !threadBusy(th) && !th.pinned);
    if (candidates.length > 0) {
      candidates.sort((a, b) => {
        const aEmpty = a.history.length === 0 ? 0 : 1;
        const bEmpty = b.history.length === 0 ? 0 : 1;
        if (aEmpty !== bEmpty) return aEmpty - bEmpty;
        return (a.updatedAt || 0) - (b.updatedAt || 0);
      });
      const victim = candidates[0];
      if (victim.history.length > 0) {
        toast(`对话已达上限（${limit} 条），已移除较早的「${victim.title || '对话'}」`, 'info');
      }
      clearThreadLinks(victim);
      releaseConfirmAnchor(victim.id);
      victim.pendingConfirm = false;
      if (victim.containerEl) victim.containerEl.remove();
      state.aiThreads.delete(victim.id);
      persistThreadsDelete([victim.id]);
    }
  }

  const id = 'th-' + Date.now().toString(36) + '-' + (++threadSeq);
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

export function switchAiThread(threadId) {
  if (!state.aiThreads) return;
  const target = state.aiThreads.get(threadId);
  if (!target) return;

  const prev = activeAiThread();
  const box = $('#ai-messages');
  const input = $('#ai-input');

  if (prev) {
    if (box && box.clientHeight > 0) {
      prev.scroll = { top: box.scrollTop, pinned: aiPinned };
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
  const thread = state.aiThreads.get(threadId);
  if (!thread) return;
  if (state.aiThreads.size <= 1) {
    clearCurrentAiThread();
    return;
  }
  if (thread.req) {
    discardHolder(thread.req);
    thread.req = null;
  }
  thread.agentRun?.ctrl.abort();
  releaseConfirmAnchor(threadId);
  thread.pendingConfirm = false;
  // 删除对话要连带断开它自己的无头链接;别人引着的池条目由引用计数保留。
  clearThreadLinks(thread);
  if (thread.containerEl) {
    thread.containerEl.remove();
  }
  state.aiThreads.delete(threadId);
  persistThreadsDelete([threadId]);
  if (state.activeThreadId === threadId) {
    const latest = [...state.aiThreads.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
    if (latest) switchAiThread(latest.id);
  } else {
    refreshThreadUi();
  }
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
  softDeleteThreads([id], { label: '已删除', force: isBusy });
  renderAiDrawer($('#ai-drawer-search')?.value || '');
}

export async function requestClearAiThread() {
  const thread = activeAiThread();
  if (!thread) return;

  const hasContent = thread.history?.length > 0;
  const isBusy = !!thread.req;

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
  refreshAiEmptyGuide();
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

// 空对话态的场景引导卡:按 scope 分「关联主机」与「纯对话」两套。
// 只填草稿不自动发送 —— 用户还能改一句再按回车。
const EMPTY_GUIDES = {
  host: {
    sub: '支持 @ 文件、/ 运维指令或直接点选任务',
    cards: [
      { icon: 'zap', t: '排查服务报错与日志', d: '聚合 journalctl 与 Nginx error.log', prompt: '排查最近 5 分钟的服务报错：先看 journalctl 里的异常记录，再定位 Nginx error.log 中的报错。' },
      { icon: 'activity', t: '定位高负载与瓶颈', d: '分析 top / iostat 与连接数', prompt: '主机负载偏高，请对比 top、iostat 与连接数，定位是 CPU、IO 还是网络瓶颈。' },
      { icon: 'terminal', t: '端口与网络连通性检查', d: '核对 ss -tulpn 与上游可达性', prompt: '检查端口监听与上游连通性：核对 ss -tulpn 的监听状态，并验证上游地址是否可达。' },
    ],
  },
  chat: {
    sub: '未关联主机，可直接提问或 @ 一台主机',
    cards: [
      { icon: 'terminal', t: '解释一段命令', d: '贴出命令或报错，逐段拆解', prompt: '请逐段解释下面这条命令的作用与风险：\n' },
      { icon: 'zap', t: '生成安全运维脚本', d: '带注释、幂等与回滚说明', prompt: '帮我写一个带注释、可重复执行且有回滚说明的运维脚本：\n' },
      { icon: 'sparkles', t: '梳理排障思路', d: '从现象到验证步骤', prompt: '我把现象描述一下，请给出一步步的排障思路与验证命令：\n' },
    ],
  },
  // 多机协同：范围 ≥ 2 台时用跨机对比/联调任务替代单机排障卡。
  multi: {
    sub: '多机协同 · 结果会按主机对齐汇总',
    cards: [
      { icon: 'activity', t: '横向对比负载与磁盘', d: '按主机对齐 CPU / IO / 磁盘占用', prompt: '请横向对比所选主机的负载与磁盘占用：CPU、内存、磁盘使用率和 IO 等指标按主机列成对照表。' },
      { icon: 'server', t: '跨机检查统一服务状态', d: '同一服务的进程与端口逐台核对', prompt: '逐台检查所选主机上统一服务的运行状态：进程、监听端口与最近的错误日志，最后按主机汇总差异。' },
      { icon: 'file', t: '比对关键配置文件差异', d: '同一路径的配置逐台 diff', prompt: '请比对所选主机上关键配置文件的差异：先读取同一路径的配置文件，再按主机列出差异项与影响。' },
    ],
  },
};

/// 空对话引导卡的挂载点:只在「当前会话没有任何消息且未在生成」时存在,
/// 首句发出后 refreshThreadUi 会把它摘掉。
/// 引导卡的内容跟着 scope 走(纯对话 / 单机 / 多机三套),所以用签名缓存:
/// 用户在会话里改了主机范围,签名一变就整块重建 —— 否则空态会一直停在
/// 进会话时的那一套卡片上(改了范围却还是「解释一段命令」)。
export function refreshAiEmptyGuide() {
  const thread = activeAiThread();
  const container = thread?.containerEl;
  if (!container) return;
  const existing = container.querySelector?.('.ai-empty-guide');
  const show = !!thread && (thread.history?.length || 0) === 0 && !threadBusy(thread);
  if (!show) {
    existing?.remove?.();
    return;
  }
  const sig = emptyGuideSignature(thread);
  if (existing) {
    if (existing.dataset?.scopeSig === sig) return;
    existing.remove?.();
  }
  const el = buildEmptyGuide(thread);
  el.dataset.scopeSig = sig;
  container.appendChild(el);
}

/// 引导卡签名 = 模式(纯对话/单机/多机) + 范围内主机 key(有序)。
function emptyGuideSignature(thread) {
  const scope = threadScope(thread, state.hosts);
  const mode = scope.length >= 2 ? 'multi' : (scope.length ? 'host' : 'chat');
  return `${mode}:${scope.slice().map(String).sort().join(',')}`;
}

function buildEmptyGuide(thread) {
  const scope = threadScope(thread, state.hosts);
  const hostMode = scope.length > 0;
  const multiMode = scope.length >= 2;
  const preset = multiMode ? EMPTY_GUIDES.multi : (hostMode ? EMPTY_GUIDES.host : EMPTY_GUIDES.chat);
  const summary = scopeSummary(scope, state.hosts);
  const names = scope.map((k) => hostLabelOf((state.hosts || []).find((h) => hostKeyOf(h) === k)) || k);
  // 多机抬头：首台、次台 +M（与抽屉行「首台 +N」同一套口径）
  const head = multiMode
    ? `多机协同 · 已选 ${scope.length} 台（${names.slice(0, 2).join('、')}${names.length > 2 ? ` +${names.length - 2}` : ''}）`
    : (hostMode ? `已关联 ${summary.label || thread.hostName || scope[0]}` : '纯对话');
  const el = document.createElement('div');
  el.className = 'ai-empty-guide';
  el.innerHTML = '<div class="ai-empty-head">'
    + `<span class="ai-empty-ico">${icon(hostMode ? 'sparkles' : 'messageSquare', { size: 15 })}</span>`
    + `<div><div class="ai-empty-title">${escapeHtml(head)}</div><div class="ai-empty-sub">${escapeHtml(preset.sub)}</div></div>`
    + '</div>';
  const prompts = document.createElement('div');
  prompts.className = 'ai-empty-prompts';
  for (const card of preset.cards) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ai-empty-card';
    btn.innerHTML = `<span class="ai-empty-card-ico">${icon(card.icon, { size: 14 })}</span>`
      + `<div class="ai-empty-card-body"><div class="ai-empty-card-t">${escapeHtml(card.t)}</div>`
      + `<div class="ai-empty-card-d">${escapeHtml(card.d)}</div></div>`;
    btn.addEventListener('click', () => {
      const input = $('#ai-input');
      if (input) setComposerSegs(card.prompt, input);
      focusAiInput();
      updateAiContextIndicator();
      // 程序化写入草稿不派发 input 事件：发送钮的可用性得在这里同步落定
      syncComposerScopeCheck();
    });
    prompts.appendChild(btn);
  }
  el.appendChild(prompts);
  return el;
}

function formatThreadTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const isToday = d.toDateString() === now.toDateString();
  const timeStr = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (isToday) return timeStr;
  return `${d.getMonth() + 1}月${d.getDate()}日 ${timeStr}`;
}

export async function renameAiThread(id, newTitle) {
  const th = state.aiThreads.get(id);
  if (!th) return;
  const trimmed = (newTitle || '').trim();
  if (trimmed) {
    th.title = trimmed;
    th.autoTitle = false;
    // 改名是最需要落盘的一种编辑：不写盘的话重启后标题又变回自动提炼的旧值。
    scheduleThreadPersist(th);
    refreshThreadUi();
  }
}

export function isAiDrawerOpen() {
  const drawer = $('#ai-drawer');
  return !!drawer && !drawer.classList.contains('hidden');
}

export function openAiDrawer() {
  const drawer = $('#ai-drawer');
  const toggleBtn = $('#ai-drawer-toggle');
  if (!drawer) return;
  drawer.classList.remove('hidden');
  if (toggleBtn) {
    toggleBtn.setAttribute('aria-expanded', 'true');
    toggleBtn.classList.add('active');
  }
  openOverlay({
    id: 'ai-drawer',
    kind: 'popover',
    group: 'floating',
    el: drawer,
    triggers: toggleBtn ? [toggleBtn] : [],
    // 抽屉里的行菜单 / ⋯ 菜单挂在 body 的 #ctx-menu:点菜单不能把抽屉一起收掉。
    // #toasts 同理：10s 撤销 Toast 是「批量管理」流程的一部分，点「撤销」不该把
    // 抽屉连同批量底栏一起收掉（收掉后用户就看不到刚恢复的行了）。
    allowOutside: () => ['#ctx-menu', '#ctx-sub', '#toasts'],
    closeOnResize: false,
    close: ({ focusTrigger } = {}) => {
      drawer.classList.add('hidden');
      if (toggleBtn) {
        toggleBtn.setAttribute('aria-expanded', 'false');
        toggleBtn.classList.remove('active');
        if (focusTrigger && typeof toggleBtn.focus === 'function') toggleBtn.focus();
      }
    },
  });
  const searchInp = $('#ai-drawer-search');
  renderAiDrawer(searchInp ? searchInp.value : '');
  if (searchInp) {
    searchInp.focus();
    searchInp.select?.();
  }
}

export function closeAiDrawer({ focusToggle = false } = {}) {
  const closed = closeOverlay('ai-drawer', { focusTrigger: focusToggle });
  if (!closed) {
    const drawer = $('#ai-drawer');
    const toggleBtn = $('#ai-drawer-toggle');
    if (drawer) drawer.classList.add('hidden');
    if (toggleBtn) {
      toggleBtn.setAttribute('aria-expanded', 'false');
      toggleBtn.classList.remove('active');
      if (focusToggle && typeof toggleBtn.focus === 'function') toggleBtn.focus();
    }
  }
}

export function toggleAiDrawer() {
  if (isAiDrawerOpen()) closeAiDrawer();
  else openAiDrawer();
}

// ── 历史抽屉：单行搜索 + 内嵌漏斗 + 行内重命名 + 批量管理 + 10s 撤销 ────────
// 搜索/筛选的纯逻辑在 shared/ai-thread-store.js（可脱离 DOM 单测），这里只做渲染与交互。
export const THREAD_FILTERS = [
  { id: 'all', label: '全部', icon: 'list', tooltip: '不筛选，按时间列出全部对话', keywords: ['all', 'qb', 'quanbu'] },
  { id: 'host', label: '当前主机', icon: 'server', tooltip: '只看与当前主机相关的对话', keywords: ['host', 'zj', 'zhuji'] },
  { id: 'chat', label: '纯对话', icon: 'messageSquare', tooltip: '只看没挂主机的纯对话', keywords: ['chat', 'duihua'] },
  { id: 'pinned', label: '已置顶', icon: 'pin', tooltip: '只看置顶的对话', keywords: ['pinned', 'zd', 'zhiding'] },
];

let drawerFilter = 'all';
let batchMode = false;
const batchSelected = new Set();

export function aiDrawerFilter() { return drawerFilter; }
export function isAiDrawerBatchMode() { return batchMode; }
export function aiBatchSelection() { return [...batchSelected]; }

/// 「当前主机」的命中口径：当前对话范围 ∪ AI 连接池里已连接的主机。
/// 不再混算终端标签的连接态 —— 那是另一条通道，和 AI 用不用得到这台机器无关。
function currentHostKeys() {
  const keys = new Set();
  const th = activeAiThread();
  if (th) for (const k of threadScope(th, state.hosts)) keys.add(k);
  for (const k of connectedAiHostKeys()) keys.add(k);
  return [...keys];
}

function hostLabelFor(key) {
  const h = (state.hosts || []).find((x) => hostKeyOf(x) === key);
  return (h && hostLabelOf(h)) || key;
}

/// 设置漏斗筛选（'all' 之外的任意值都会点亮漏斗图标并渲染 1 枚过滤标签）。
export function setAiDrawerFilter(filter, { rerender = true } = {}) {
  const next = THREAD_FILTERS.some((f) => f.id === filter) ? filter : 'all';
  drawerFilter = next;
  const bar = $('#ai-batch-bar');
  if (bar) bar.classList.toggle('hidden', !batchMode);
  if (rerender) renderAiDrawer($('#ai-drawer-search')?.value || '');
}

/// 漏斗菜单：单选，勾选当前项，选中即复位到「全部」也不会静默清空搜索词。
export function openDrawerFilterMenu(trigger) {
  const btn = trigger || $('#ai-drawer-filter');
  const r = btn?.getBoundingClientRect?.() || { right: 0, bottom: 0 };
  showCtxMenu(r.right - 4, r.bottom + 4, THREAD_FILTERS.map((f) => ({
    label: f.label,
    icon: f.icon,
    tooltip: f.tooltip,
    keywords: f.keywords,
    command: `ai.thread.filter.${f.id}`,
    checked: drawerFilter === f.id,
    run: () => setAiDrawerFilter(f.id),
  })), { trigger: btn, label: '筛选历史会话', searchable: false });
}

/// 进入 / 退出批量管理（进入时不预选任何会话，避免误删）。
export function setBatchMode(on) {
  batchMode = !!on;
  if (!batchMode) batchSelected.clear();
  const bar = $('#ai-batch-bar');
  if (bar) bar.classList.toggle('hidden', !batchMode);
  if (!batchMode) {
    const list = $('#ai-drawer-list');
    for (const row of list?.children || []) row.classList?.remove?.('batch');
  }
  renderAiDrawer($('#ai-drawer-search')?.value || '');
  syncBatchBar();
}

export function toggleBatchThread(id, checked) {
  if (!id) return;
  if (checked) batchSelected.add(id);
  else batchSelected.delete(id);
  syncBatchBar();
  const count = $('#ai-batch-count');
  if (count) count.textContent = `已选 ${batchSelected.size} 项`;
}

function syncBatchBar() {
  const bar = $('#ai-batch-bar');
  if (!bar) return;
  bar.classList.toggle('hidden', !batchMode);
  const count = $('#ai-batch-count');
  if (count) count.textContent = `已选 ${batchSelected.size} 项`;
  const del = $('#ai-batch-delete');
  if (del) del.disabled = batchSelected.size === 0;
}

export function requestBatchDelete() {
  const ids = [...batchSelected];
  if (!ids.length) return 0;
  batchSelected.clear();
  const removed = softDeleteThreads(ids, { label: '批量删除' });
  if (!removed) toast('没有可删除的对话', 'info');
  renderAiDrawer($('#ai-drawer-search')?.value || '');
  syncBatchBar();
  return removed;
}

/// 软删：从内存移除但保留快照，10s 内可撤销（撤销只还原数据，不自动建连）。
/// `force` 用于用户已二次确认中止生成的忙碌会话（请求持有者会被解绑）。
function softDeleteThreads(ids, { label = '删除', force = false } = {}) {
  const pool = (Array.isArray(ids) ? ids : [ids])
    .map((id) => state.aiThreads?.get(id))
    .filter(Boolean);
  const removed = [];
  for (const th of pool) {
    if (state.aiThreads.size <= 1) break;
    if (!force && threadBusy(th)) continue;
    if (th.req) {
      discardHolder(th.req);
      th.req = null;
    }
    th.agentRun?.ctrl.abort();
    releaseConfirmAnchor(th.id);
    th.pendingConfirm = false;
    clearThreadLinks(th);
    th.containerEl?.remove?.();
    state.aiThreads.delete(th.id);
    removed.push(th);
  }
  if (!removed.length) return 0;
  persistThreadsDelete(removed.map((th) => th.id));
  if (removed.some((th) => th.id === state.activeThreadId)) {
    const latest = [...state.aiThreads.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
    if (latest) switchAiThread(latest.id);
  } else {
    refreshThreadUi();
  }
  toast(`${label} ${removed.length} 条对话`, 'info', {
    countdown: true,
    action: {
      label: '撤销',
      run: () => {
        for (const th of removed) {
          if (state.aiThreads.has(th.id)) continue;
          state.aiThreads.set(th.id, th);
          scheduleThreadPersist(th);
        }
        refreshThreadUi();
        renderAiDrawer($('#ai-drawer-search')?.value || '');
        toast(`已撤销，恢复 ${removed.length} 条对话`, 'success');
      },
    },
  });
  return removed.length;
}

/// 导出当前会话为 Markdown（走后端保存对话框；纯 Web 预览无 IPC 时给出提示）。
export async function exportThreadMarkdown(th) {
  if (!th) return false;
  const markdown = threadToMarkdown(th);
  try {
    const res = await api('ai:threadsExport', {
      markdown,
      defaultName: threadExportName(th.title),
    });
    if (res?.path) {
      toast(`已导出到 ${res.path}`, 'success');
      return true;
    }
  } catch (e) {
    toast(`导出失败：${e?.message || e}`, 'error');
    return false;
  }
  return false;
}

/// 复制为 Markdown（不落盘，直接进剪贴板）。
export async function copyThreadMarkdown(th) {
  if (!th) return false;
  const ok = await copyText(threadToMarkdown(th));
  toast(ok ? '已复制为 Markdown' : '复制失败：剪贴板不可用', ok ? 'success' : 'error');
  return ok;
}

/// 置顶 / 取消置顶：置顶会话始终排在「已置顶」分组，且不参与上限淘汰。
export function toggleThreadPin(th) {
  if (!th) return;
  th.pinned = !th.pinned;
  scheduleThreadPersist(th);
  refreshThreadUi();
  renderAiDrawer($('#ai-drawer-search')?.value || '');
  toast(th.pinned ? '已置顶对话' : '已取消置顶', 'info');
}

export function renderAiDrawer(kw = '') {
  const list = $('#ai-drawer-list');
  if (!list) return;
  ensureDefaultAiThread();
  const allThreads = [...state.aiThreads.values()];
  // 全主机搜索：标题 / 主机名与地址 / 命令 / 正文都进 corpus，命中位置给出 1 行片段。
  const result = filterThreads(allThreads, {
    query: kw || '',
    filter: drawerFilter,
    currentKeys: currentHostKeys(),
    hosts: state.hosts || [],
    hostLabelOf,
  });
  const rows = [...result.rows].sort((a, b) => (b.thread.updatedAt || 0) - (a.thread.updatedAt || 0));

  // 抽屉头计数:筛选或搜索激活时显示「命中 / 总数」,与列表内容始终对得上。
  const countEl = $('#ai-drawer-count');
  if (countEl) {
    countEl.textContent = result.active
      ? `${rows.length} / ${result.total}`
      : String(result.total);
  }
  // 漏斗激活态 + 过滤标签（仅非「全部」时出现 1 枚）
  const filterBtn = $('#ai-drawer-filter');
  if (filterBtn) filterBtn.classList.toggle('active', drawerFilter !== 'all');
  const chip = $('#ai-drawer-filter-chip');
  const chipLabel = $('#ai-drawer-filter-chip-label');
  const activeFilter = THREAD_FILTERS.find((f) => f.id === drawerFilter) || THREAD_FILTERS[0];
  if (chip) chip.classList.toggle('hidden', drawerFilter === 'all');
  if (chipLabel) chipLabel.textContent = activeFilter.label;
  syncBatchBar();

  list.innerHTML = '';
  if (!result.total) {
    list.innerHTML = '<div class="ai-drawer-empty">暂无对话记录</div>';
    return;
  }
  if (!rows.length) {
    list.innerHTML = '<div class="ai-drawer-empty">未找到匹配的对话</div>';
    return;
  }

  const activeId = state.activeThreadId;
  // 四段轻分组:已置顶 / 今天 / 最近 7 天 / 更早。分组头是纯文本,不参与行交互。
  for (const [group, label] of THREAD_GROUPS) {
    const groupRows = rows.filter((r) => threadGroupOf(r.thread) === group);
    if (!groupRows.length) continue;
    const title = document.createElement('div');
    title.className = 'ai-drawer-group-title';
    title.textContent = label;
    list.appendChild(title);
    for (const r of groupRows) list.appendChild(buildThreadRow(r, activeId));
  }
}

const THREAD_GROUPS = [
  ['pinned', '已置顶'],
  ['today', '今天'],
  ['week', '最近 7 天'],
  ['older', '更早'],
];

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/// 会话落在哪一段:置顶优先,其后按最近更新时间分今天 / 7 天内 / 更早。
export function threadGroupOf(th, now = Date.now()) {
  if (th?.pinned) return 'pinned';
  const ts = th?.updatedAt || th?.createdAt || 0;
  if (!ts) return 'older';
  if (new Date(ts).toDateString() === new Date(now).toDateString()) return 'today';
  return now - ts < WEEK_MS ? 'week' : 'older';
}

/// 单行会话(无外框紧凑行)。常态 0 颗按钮;悬浮/聚焦时右侧才露一颗 ⋯;
/// 批量管理时行首露复选框(走全局暗色复选框规范,不留原生白块)。
function buildThreadRow({ thread: th, snippet }, activeId) {
  const isActive = th.id === activeId;
  const isBusy = !!threadBusy(th);
  const isUnread = !!th.unread;
  const msgCount = threadMessageCount(th);

  const row = document.createElement('div');
  row.className = 'ai-drawer-row' + (isActive ? ' active' : '') + (isBusy ? ' busy' : '')
    + (isUnread ? ' unread' : '') + (batchMode ? ' batch' : '');
  row.dataset.threadId = th.id;
  row.tabIndex = 0;
  row.setAttribute('role', 'listitem');
  row.title = `${th.title || '新对话'}\n点击切换到此对话,右键或 ⋯ 打开操作菜单`;

  if (batchMode) {
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.className = 'ai-drawer-row-check';
    check.checked = batchSelected.has(th.id);
    check.setAttribute('aria-label', `选择对话 ${th.title || '新对话'}`);
    check.addEventListener('change', (e) => {
      e.stopPropagation?.();
      toggleBatchThread(th.id, !!check.checked);
    });
    row.appendChild(check);
  }

  const body = document.createElement('div');
  body.className = 'ai-drawer-row-body';
  const top = document.createElement('div');
  top.className = 'ai-drawer-row-top';
  top.innerHTML = (th.pinned ? `<span class="ai-drawer-pin" title="已置顶">${icon('pin', { size: 11 })}</span>` : '')
    + `<span class="ai-drawer-row-title">${escapeHtml(th.title || '新对话')}</span>`
    + scopeTagHtml(th, msgCount);
  body.appendChild(top);

  // 命中片段：1 行省略 + <mark> 高亮命中词（只在这条会话里第一次命中的位置取片段）
  if (snippet && snippet.match) {
    const snip = document.createElement('div');
    snip.className = 'ai-drawer-row-snippet';
    snip.innerHTML = `${escapeHtml(snippet.before)}<mark>${escapeHtml(snippet.match)}</mark>${escapeHtml(snippet.after)}`;
    body.appendChild(snip);
  }

  const meta = document.createElement('div');
  meta.className = 'ai-drawer-row-meta';
  const metaText = document.createElement('span');
  metaText.className = 'ai-drawer-row-meta-text';
  metaText.textContent = `${msgCount} 条对话 · ${formatThreadTime(th.updatedAt)}` + (isBusy ? ' · 生成中…' : (isUnread ? ' · 新回复' : ''));
  meta.appendChild(metaText);
  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'ai-drawer-row-more';
  more.title = '会话操作';
  more.setAttribute('aria-label', '会话操作');
  more.innerHTML = icon('dots', { size: 13 });
  meta.appendChild(more);

  body.appendChild(meta);
  row.appendChild(body);

  const openMenu = (event) => {
    event?.stopPropagation?.();
    event?.preventDefault?.();
    row.classList.add('menu-open');
    const r = (event?.currentTarget || row).getBoundingClientRect?.() || { right: 0, bottom: 0 };
    openThreadRowMenu(th, r.right - 4, r.bottom + 4, more, () => row.classList.remove('menu-open'), row);
  };
  more.addEventListener('click', openMenu);
  row.addEventListener('contextmenu', openMenu);
  more.addEventListener('click', (e) => e.stopPropagation());

  const activate = () => {
    switchAiThread(th.id);
    closeAiDrawer();
    $('#ai-input')?.focus();
  };
  row.addEventListener('click', (e) => {
    if (e.target?.closest?.('.ai-drawer-row-more, .ai-drawer-row-check')) return;
    if (batchMode) {
      toggleBatchThread(th.id, !batchSelected.has(th.id));
      renderAiDrawer($('#ai-drawer-search')?.value || '');
      return;
    }
    activate();
  });
  row.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      activate();
    }
  });
  return row;
}

/// 行内范围标签:纯对话 / 单主机名 / 「首台 +N」+ 三色状态点。无外框、极轻。
/// 连接态只认 AI 连接池 —— 历史对话的范围是授权记录，和终端标签开不开无关。
function scopeTagHtml(th, msgCount) {
  const sc = threadScope(th, state.hosts);
  if (!sc.length) return '<span class="ai-drawer-host-tag chat"><span class="t">纯对话</span></span>';
  const connectedKeys = new Set(connectedAiHostKeys());
  const isConn = (k) => connectedKeys.has(k);
  if (sc.length === 1) {
    const hName = scopeSummary(sc, state.hosts).label || th.hostName || sc[0];
    return `<span class="ai-drawer-host-tag" title="主机范围: ${escapeHtml(hName)}"><span class="dot ${isConn(sc[0]) ? 'connected' : 'idle'}"></span><span class="t">${escapeHtml(hName)}</span></span>`;
  }
  // 多机：首台 +N；状态点按整体连接态三色（全连绿 / 部分黄 / 全断灰）
  const firstKey = sc[0];
  const firstHost = (state.hosts || []).find((h) => hostKeyOf(h) === firstKey);
  const firstName = (firstHost && (hostLabelOf(firstHost) || firstHost.name)) || th.hostName || firstKey;
  const joined = sc.filter(isConn).length;
  const dotCls = joined === sc.length ? 'connected' : (joined > 0 ? 'warn' : 'idle');
  const label = `${escapeHtml(firstName)} +${sc.length - 1}`;
  const fullNames = sc.map((k) => {
    const h = (state.hosts || []).find((x) => hostKeyOf(x) === k);
    return (h && (hostLabelOf(h) || h.name)) || k;
  }).join('、');
  return `<span class="ai-drawer-host-tag multi" title="主机范围: ${escapeHtml(fullNames)}"><span class="dot ${dotCls}"></span><span class="t">${label}</span></span>`;
}

/// 会话行统一菜单(右键与 ⋯ 共用):按 5 组顺序排 —— ① 常用编辑(置顶/重命名)
/// → ② 文件操作(导出) → ④ 复制/移动(复制为 Markdown) → ⑤ 高级/危险(清空/删除)。
function openThreadRowMenu(th, x, y, trigger, onClosed, row = null) {
  const active = th.id === state.activeThreadId;
  showCtxMenu(x, y, ctxSections([
    [
      {
        label: th.pinned ? '取消置顶' : '置顶对话',
        icon: 'pin',
        tooltip: th.pinned ? '取消置顶,回到时间序' : '固定到历史列表顶部',
        keywords: ['pin', 'top', 'zd', 'zhiding'],
        command: 'ai.thread.pin',
        run: () => toggleThreadPin(th),
      },
      {
        label: '重命名',
        icon: 'pencil',
        tooltip: '在行内直接改名',
        keywords: ['rename', 'cmm', 'chongmingming'],
        command: 'ai.thread.rename',
        run: () => renameThreadInline(th, row),
      },
    ],
    [
      {
        label: '导出 Markdown…',
        icon: 'export',
        tooltip: '把这段对话存成 .md 文件',
        keywords: ['export', 'markdown', 'md', 'dc', 'daochu'],
        command: 'ai.thread.exportMd',
        run: () => exportThreadMarkdown(th),
      },
    ],
    [
      {
        label: '复制为 Markdown',
        icon: 'clipboard',
        tooltip: '把这段对话按 Markdown 复制到剪贴板',
        keywords: ['copy', 'markdown', 'md', 'fz', 'fuzhi'],
        command: 'ai.thread.copyMd',
        run: () => copyThreadMarkdown(th),
      },
    ],
    [
      {
        label: '清空当前对话',
        icon: 'eraser',
        tooltip: '清空消息但保留这个对话(可撤销)',
        keywords: ['clear', 'reset', 'qc', 'qingkong'],
        command: 'ai.thread.clear',
        disabled: !active,
        reason: '只能清空当前活动对话',
        run: () => (active ? requestClearAiThread() : null),
      },
      {
        label: '删除对话',
        icon: 'trash',
        danger: true,
        tooltip: '删除这个对话(10 秒内可撤销)',
        keywords: ['delete', 'remove', 'sc', 'shanchu'],
        command: 'ai.thread.delete',
        run: () => requestDeleteAiThread(th.id),
      },
    ],
  ]), {
    trigger,
    label: '会话菜单',
    // 菜单不管怎么关(选项 / 点外 / Esc)都要把行的 .menu-open 复位:
    // 只监听 pointerdown 会让 Esc 关掉的菜单留下一颗常驻的 ⋯ 钮。
    onClose: () => onClosed?.(),
  });
}

/// 行内就地重命名：标题变成 <input>，Enter 保存 / Esc 取消 / 失焦即保存。
function renameThreadInline(th, row = null) {
  const host = row || findDrawerRow(th.id);
  const titleEl = host?.querySelector?.('.ai-drawer-row-title');
  if (!host || !titleEl || typeof document === 'undefined') {
    renameAiThread(th.id, th.title || '新对话');
    return false;
  }
  const doc = host.ownerDocument || document;
  const input = doc.createElement('input');
  input.type = 'text';
  input.className = 'ai-drawer-rename-inp';
  input.value = th.title || '';
  titleEl.classList?.add?.('hidden');
  titleEl.parentNode?.insertBefore?.(input, titleEl);
  // 行上的 keydown 是「Enter/空格 = 打开会话」，重命名输入框的 Enter 若冒泡上去
  // 就会在保存标题的同时切走会话并关掉抽屉 —— 这里必须阻断冒泡。
  // finish 也必须幂等：Enter 后 remove() 会同步触发 blur，blur 再调一次 finish
  // 会在已经脱离文档的 input 上重复 remove()（Chromium 抛 NotFoundError）。
  let done = false;
  const finish = (save) => {
    if (done) return;
    done = true;
    const next = String(input.value || '').trim();
    input.remove?.();
    titleEl.classList?.remove?.('hidden');
    if (save && next && next !== th.title) renameAiThread(th.id, next);
    else renderAiDrawer($('#ai-drawer-search')?.value || '');
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation?.(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation?.(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
  // 菜单关闭会把焦点还给触发器：等这一帧过去再抢回输入框，否则刚出现就失去焦点。
  const focusNow = () => { input.focus?.(); input.select?.(); };
  if (typeof setTimeout === 'function') setTimeout(focusNow, 0);
  else focusNow();
  return true;
}

function findDrawerRow(id) {
  const list = $('#ai-drawer-list');
  for (const node of list?.children || []) {
    if (node?.dataset?.threadId === id) return node;
  }
  return null;
}

/// 抽屉头 ⋯ 菜单:批量管理 / 清理空对话 / 清空当前对话 / 清空非置顶历史。
export function openDrawerMoreMenu(trigger) {
  const btn = trigger || $('#ai-drawer-more');
  const r = btn?.getBoundingClientRect?.() || { right: 0, bottom: 0 };
  // 禁用态必须与真正会删的集合一致:活动会话不会被清理,就不能把它算成「可清理」,
  // 否则按钮可点、点完只弹一句「没有可清理的空对话」。
  const act = activeAiThread();
  const victimsOf = (pred) => [...state.aiThreads.values()]
    .filter((th) => th !== act && !threadBusy(th) && pred(th));
  const emptyCount = victimsOf((th) => !th.history?.length && !threadEntriesOf(th).length).length;
  const unpinnedCount = victimsOf((th) => !th.pinned).length;
  showCtxMenu(r.right - 4, r.bottom + 4, ctxSections([
    // ① 常用编辑:批量管理是这一层唯一的非破坏动作
    [
      {
        label: batchMode ? '退出批量管理' : '批量管理',
        icon: 'listChecks',
        tooltip: '勾选多条对话后一次删除',
        keywords: ['batch','pl','piliang'],
        command: 'ai.thread.batch',
        run: () => setBatchMode(!batchMode),
      },
    ],
    // ⑤ 高级/危险:清理类一律置底,不可用项给出原因
    [
      {
        label: '清理空对话',
        icon: 'broom',
        tooltip: '删掉没有任何消息的对话(活动对话除外)',
        keywords: ['purge', 'empty', 'ql', 'qingli'],
        command: 'ai.thread.purgeEmpty',
        disabled: emptyCount === 0,
        reason: '没有可清理的空对话',
        run: () => purgeEmptyThreads(),
      },
      {
        label: '清空当前对话',
        icon: 'eraser',
        tooltip: '清空消息但保留这个对话(可撤销)',
        keywords: ['clear', 'reset', 'qc', 'qingkong'],
        command: 'ai.thread.clear',
        run: () => requestClearAiThread(),
      },
      {
        label: '清空非置顶历史',
        icon: 'trash',
        danger: true,
        tooltip: '删除全部未置顶的对话(可撤销)',
        keywords: ['purge', 'unpinned', 'ql', 'qingli'],
        command: 'ai.thread.purgeUnpinned',
        disabled: unpinnedCount === 0,
        reason: '没有可清理的非置顶对话',
        run: () => purgeUnpinnedThreads(),
      },
    ],
  ]), { trigger: btn, label: '更多管理操作' });
}

function purgeEmptyThreads() {
  const act = activeAiThread();
  const victims = [...state.aiThreads.values()]
    .filter((th) => th !== act && !th.history?.length && !threadEntriesOf(th).length && !threadBusy(th))
    .map((th) => th.id);
  if (!victims.length) return toast('没有可清理的空对话', 'info');
  // 软删自己会弹带 10s 倒计时与「撤销」的 Toast，这里不再补第二条，避免双 Toast 叠压。
  softDeleteThreads(victims, { label: '已清理' });
  renderAiDrawer($('#ai-drawer-search')?.value || '');
}

function purgeUnpinnedThreads() {
  const act = activeAiThread();
  const victims = [...state.aiThreads.values()]
    .filter((th) => th !== act && !th.pinned && !threadBusy(th))
    .map((th) => th.id);
  if (!victims.length) return toast('没有可清理的非置顶对话', 'info');
  softDeleteThreads(victims, { label: '已清空' });
  renderAiDrawer($('#ai-drawer-search')?.value || '');
}

export function ensureThreadForSession() {
  return ensureDefaultAiThread();
}

/// 气泡内部结构固定为:<div.ai-msg><div.ai-meta><span.ai-avatar/><span.ai-meta-text>时间</span></div>
/// <div.ai-row><div.ai-col><div.ai-body>内容</div><button.ai-copy/></div></div></div>。
/// 头像("我"/应用图标)与时间同行,在气泡外、气泡正上方 —— 用户侧头像在行尾
/// (row-reverse)。复制按钮锚定在气泡本体(.ai-col)右上角。内容一律走 .ai-body
/// —— 助手侧渲染 Markdown,用户侧纯文本(用户输入不当 Markdown 解析,原样展示)。
/// 裸文本进 textContent 的旧写法会连复制按钮一起被覆盖,所以所有写入都必须经过这里。
function aiBodyOf(bubble) {
  return bubble ? bubble.querySelector('.ai-body') : null;
}

function normalizeMentionItems(mentions) {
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

export function refreshThreadScopeChips(thread = activeAiThread()) {
  if (!thread) return;
  const container = thread.containerEl || thread.container || $('#ai-messages');
  if (!container || typeof container.querySelectorAll !== 'function') return;
  const scopeSet = new Set(threadScope(thread, state.hosts));
  for (const chip of container.querySelectorAll('.ai-msg-chip[data-host-key]')) {
    const key = chip.dataset.hostKey;
    if (key && !scopeSet.has(key)) {
      chip.dataset.out = 'true';
      chip.title = '已移出范围';
    } else {
      delete chip.dataset.out;
      chip.removeAttribute('title');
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
      const blocks = renderMarkdownBlocks(text, { renderCodeBlock: (block) => renderAiCodeBlock(bubble, block) });
      bubble.__codeBlocks = blocks.codeBlocks;
      applyStreamBlocks(body, blocks.blocks);
      return;
    }
    const rendered = renderMarkdown(text, { renderCodeBlock: (block) => renderAiCodeBlock(bubble, block) });
    bubble.__codeBlocks = rendered.codeBlocks;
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
    new ResizeObserver(() => aiStickScroll()).observe(box);
  }
}

// 头像与发送时间:头像标来源(用户"我" / 助手应用图标),时间用 HH:MM。
// meta 行用 .ai-meta,低对比度、不随气泡 padding 走,见 style.css。
export function renderAiMessage(role, text, opts) {
  ensureDefaultAiThread();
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
      retryFailedMessage(el);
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
  const container = ensureThreadContainer(thread) || $('#ai-messages');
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
    if (trimmedHeight > 0 && !aiPinned && box) box.scrollTop += trimmedHeight;
    aiStickScroll();
  }
  return el;
}

/// 把本轮请求的用量统计挂到会话上,供上下文弹窗展示速率与缓存命中率。
/// 只在拿到 usage 时记录:供应商不返回 usage 时不伪造 0。
function recordThreadStats(thread, holder, done) {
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
  const sp = document.createElement('span');
  sp.className = 'ai-spinner';
  sp.setAttribute('aria-hidden', 'true');
  // spinner 和文案一起放在 .ai-body 内部:挂到 .ai-row(气泡之外)会把气泡
  // 左缘整体推开约 28px,首个 token 到达移除 spinner 时再弹回来 —— 那一跳
  // 就是"等待态气泡与时间戳不对齐、转流式时横向暴跳"的成因。
  const label = document.createElement('span');
  label.textContent = '正在思考…';
  // body 已被上面的 textContent 判空,这里直接追加即可
  body.appendChild(sp);
  body.appendChild(label);
  startPendingHint(bubble, label);
  // 占位写入让气泡长高约一行:与 renderAiMessage 里的首次贴底相隔同帧,
  // 不收口就会从第一条回复起差出一点。调用方保证只对活动线程的气泡调用。
  aiStickScroll();
}

/// 长等待的可感知证据:静默超过 AI_PENDING_HINT_AFTER_SEC 秒才把"正在思考…"补上计时,
/// 免得短请求也每秒跳一下。定时器挂在气泡上,撤等待态/清空气泡时一并停掉;
/// 元素被移除(长会话裁掉旧气泡)时下一次 tick 自己收摊。
function startPendingHint(bubble, label) {
  stopPendingHint(bubble);
  const tick = globalThis.setInterval;
  if (typeof tick !== 'function') return;
  let waited = 0;
  bubble.__pendingTimer = tick(() => {
    if (label.isConnected === false) { stopPendingHint(bubble); return; }
    waited += 1;
    if (waited >= AI_PENDING_HINT_AFTER_SEC) label.textContent = `正在思考…（已等待 ${waited}s）`;
  }, 1000);
}

function stopPendingHint(bubble) {
  if (!bubble || bubble.__pendingTimer == null) return;
  const clear = globalThis.clearInterval;
  if (typeof clear === 'function') clear(bubble.__pendingTimer);
  bubble.__pendingTimer = null;
}

/// 首个 token 到达:撤掉等待态、清空占位,转入流式态(光标闪烁由 CSS 画)
export function markBubbleStreaming(bubble) {
  if (!bubble) return;
  stopPendingHint(bubble);
  bubble.dataset.responseState = 'streaming';
  if (bubble.dataset.pending) {
    delete bubble.dataset.pending;
    const sp = bubble.querySelector('.ai-spinner');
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
    head.addEventListener('click', () => {
      const open = box.classList.toggle('open');
      head.setAttribute('aria-expanded', String(open));
    });
    const pre = document.createElement('div');
    pre.className = 'ai-thinking-text';
    box.append(head, pre);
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
  const box = bubble && bubble.querySelector('.ai-thinking');
  if (!box) return;
  freezeThinking(box);
  box.classList.remove('streaming');
  // 正文开始:撤掉纯思考标记,恢复正文光标 —— 此时它后面终于是有内容的字
  bubble.classList.remove('thinking-only');
  const label = box.querySelector('.ai-thinking-label');
  if (label) label.textContent = thinkingLabel(box);
  // 正文开始后摘要让位:折叠头只剩"已深度思考 · Ns",宽度交还给标题
  const summary = box.querySelector('.ai-thinking-summary');
  if (summary) { summary.textContent = ''; summary.removeAttribute?.('title'); }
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
  bubble.classList.remove('pending', 'streaming', 'thinking-only');
  const sp = bubble.querySelector('.ai-spinner');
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
  // 圆形钮里图标尺寸随状态变：停止 13px 实心方、发送 15px 箭头（极窄档由 CSS 收一档）
  send.innerHTML = icon(busy ? 'stop' : 'arrowUpSend', { size: busy ? 13 : 15 });
  send.title = busy ? '停止生成' : '发送';
  send.disabled = false;
  renderModelSwitch();
  // 空闲态交给范围/草稿检查：空输入不该留下一个可点的蓝圆
  if (!busy) syncComposerScopeCheck();
}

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

    ensureDefaultAiThread();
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
    refreshThreadUi();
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
  refreshThreadUi();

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
      aiStickScroll();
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
  appendToThreadView(thread, el);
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
      if (!r || r.error || r.aborted) throw new Error(r?.error || '已停止');
      const text = String(r.text || '').trim();
      if (!text) throw new Error('模型未返回摘要内容');
      summary = text;
    }
  } catch (e) {
    noticeEl?.remove();
    toast(`自动压缩失败：${e.message}`, 'error');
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
function explicitTextOf(rawText) {
  if (rawText && typeof rawText === 'object' && !Array.isArray(rawText)) {
    return !!String(rawText.text ?? '').trim()
      || (Array.isArray(rawText.mentions) && rawText.mentions.length > 0);
  }
  return !!String(rawText ?? '').trim();
}

/// 发送前判断是否需要压缩。同步、无副作用:调用方据此决定是否要 await 压缩。
/// 只在会话空闲时判断:压缩期间用请求占住 thread.req,
/// 用户此时按 Enter 会被"正在处理中"挡住,不会出现两个请求并发改 history。
function needsCompaction(thread, incomingTokens = 0) {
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
function draftSecretHint() {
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
async function guardDraftSecrets(hint) {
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
/// 覆盖绝对路径、`~/` 与 `$HOME/` —— 私钥最常写的形态恰恰是 `~/.ssh/id_rsa`。
function draftPathRefs(text) {
  return [...String(text || '').matchAll(/@[^\s:@]{1,64}:((?:~|\$HOME)?\/[^\s，。；、）)】]*)/g)]
    .map((m) => m[1])
    .filter(Boolean);
}
async function guardDraftPaths(text) {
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
    openAiSettings();
    return;
  }

  ensureDefaultAiThread();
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
    refreshThreadUi();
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
function retryFailedMessage(bubble) {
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

export async function aiTestConnection() {
  // 仅相同端点可沿用已保存密钥。测试不写对话历史。
  const override = readAiDraft();
  if (!override.model) return toast('请先选择模型', 'error');
  const btn = $('#btn-ai-test');
  const t0 = performance.now();
  btn.disabled = true;
  btn.textContent = '测试中…';
  try {
    const r = await aiRequest([{ role: 'user', content: '请只回复两个字母：OK' }], null, override, { detached: true });
    const sec = ((performance.now() - t0) / 1000).toFixed(1);
    if (r && r.error) {
      toast(`测试失败（${sec}s）：${r.error}`, 'error');
    } else if (r?.aborted) {
      toast('测试已停止');
    } else {
      const u = r && r.usage;
      const tok = u && (u.promptTokens != null || u.completionTokens != null)
        ? `，tokens ${u.promptTokens != null ? formatTokenCount(u.promptTokens) : '?'}入/${u.completionTokens != null ? formatTokenCount(u.completionTokens) : '?'}出` : '';
      toast(`连接成功：${override.model}，延迟 ${sec}s${tok}`, 'success');
    }
  } finally {
    btn.disabled = false;
    btn.textContent = '测试连接';
  }
}

/// 拉取模型后的诊断输出(仅控制台):这次上游给了哪些能力字段。
/// 一个能力字段都没有时,列表里所有模型都会挂「本地推荐」胶囊 ——
/// 这条日志用来快速判断"是供应商没给"还是"我们没解析"。
function logModelFetchDiagnostics(rawList, normalized) {
  if (typeof console === 'undefined' || !console.debug) return;
  try {
    const keySet = new Set();
    for (const raw of rawList || []) {
      for (const k of Object.keys(raw || {})) {
        if (k === 'id' || k === 'name' || k === 'ownedBy' || k === 'created') continue;
        keySet.add(k);
      }
    }
    const withCaps = (normalized || []).filter((m) => m.capabilitySource === 'upstream').length;
    const total = (normalized || []).length;
    console.debug('[AI 模型拉取]', {
      模型数: total,
      带上游能力字段: withCaps,
      上游额外字段: [...keySet].sort(),
      结论: withCaps === 0
        ? '上游未提供上下文/输出规格，全部使用本地推荐值'
        : `其中 ${withCaps} 个模型使用了上游权威值`,
    });
  } catch { /* 诊断失败不影响主流程 */ }
}

// dsh 式快速配置:按当前协议请求 /models,结果填入弹框供勾选
export async function fetchAiModels() {  const btn = $('#btn-ai-fetch-models');
  const config = readAiDraft();
  if (!config.baseUrl) return toast('请先填写 Base URL', 'error');
  if (!config.apiKey && !config.useSavedApiKey) return toast('请先填写 API Key，再拉取模型列表', 'error');
  const draft = aiDraft;
  const endpoint = aiEndpointIdentity(config);
  const seq = ++modelsFetchSeq;
  const isCurrent = () => aiDraft === draft && seq === modelsFetchSeq && endpoint === aiEndpointIdentity(draftEndpoint());
  btn.__aiFetchSeq = seq;
  btn.disabled = true;
  btn.classList.add('is-loading');
  btn.setAttribute('aria-busy', 'true');
  btn.title = FETCH_BTN_TITLE_BUSY;
  try {
    const list = await api('ai:models', config);
    if (!isCurrent()) return;
    if (!list || !list.length) {
      toast('供应商未返回任何模型，可手动填写模型 ID', 'error');
      return;
    }
    state.aiModels = list.map(normModel).filter((m) => m.id);
    // 诊断:很多中转站的 /models 只回 id/owned_by,一个能力字段都没有。
    // 把"这次到底拿到了哪些字段"记下来,换供应商时能一眼看出要不要补别名,
    // 不用再手工 curl 探测。只在控制台可见,不进配置。
    logModelFetchDiagnostics(list, state.aiModels);
    // 把已启用但本次没拉到的模型并进候选:否则用户勾过的模型会从弹框里
    // 凭空消失,看起来像"被自动取消了"。
    for (const cur of state.aiSelected) {
      if (!state.aiModels.some((m) => m.id === cur.id)) state.aiModels.push(cur);
    }
    openModelPicker();
    toast(`获取到 ${list.length} 个模型，请勾选要启用的`, 'success');
  } catch (e) {
    if (isCurrent()) toast('拉取模型失败：' + e.message + '；可手动填写模型 ID', 'error');
  } finally {
    // 新端点的 fetch 不得被旧 fetch 的 finally 提前解锁。
    if (btn.__aiFetchSeq === seq) {
      btn.disabled = false;
      btn.classList.remove('is-loading');
      btn.removeAttribute('aria-busy');
      btn.title = FETCH_BTN_TITLE;
    }
  }
}

/* ---------------- 模型选择与能力配置 ---------------- */

function modelLabel(m) {
  return m.name && m.name !== m.id ? `${m.name}  ·  ${m.id}` : m.id;
}

/// created 可能是 unix 秒(OpenAI)或 RFC3339 串(Anthropic);解析不出来就不展示
function modelCreated(m) {
  const c = m.created;
  if (c == null || c === '') return '';
  let d = null;
  if (typeof c === 'number' || /^\d+$/.test(String(c))) {
    // 10 位是秒,13 位是毫秒
    const n = Number(c);
    d = new Date(String(c).length > 10 ? n : n * 1000);
  } else {
    d = new Date(String(c));
  }
  if (!d || Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/// 模型行的能力胶囊:上下文 / 输出 / 思考档 / 视觉 / 图像模型 / 本地推荐。
/// 拾取器与设置页共用同一份数据,避免两处各写一套格式化逻辑再次漂移。
///
/// 注意读 contextWindow 而不是 context:后者是上游原始值(常为 null),
/// 前者才是 normModel 规范化后的实际生效值 —— 之前读错这里,导致
/// 即使有值也显示不出来。
export function modelCapabilityBadges(m) {
  if (!m) return [];
  const badges = [];
  if (m.kind === 'image') {
    badges.push({ key: 'kind', text: '图像模型', title: '图像生成模型，不参与对话上下文' });
    return badges;
  }
  if (m.contextWindow > 0) {
    badges.push({
      key: 'ctx',
      text: `${formatTokenCount(m.contextWindow)} 上下文`,
      title: `上下文窗口 ${m.contextWindow.toLocaleString()} tokens`,
    });
  }
  if (m.maxOutput > 0) {
    badges.push({
      key: 'out',
      text: `${formatTokenCount(m.maxOutput)} 输出`,
      title: `最大输出 ${m.maxOutput.toLocaleString()} tokens`,
    });
  }
  const levels = (m.reasoning?.levels || []).filter((l) => l !== 'disabled');
  if (levels.length) {
    badges.push({
      key: 'reasoning',
      text: `${levels.length} 档思考`,
      title: `支持档位：${(m.reasoning.levels || []).join(' / ')}`,
    });
  }
  if (m.vision) badges.push({ key: 'vision', text: '视觉', title: '支持图片输入' });
  // 供应商没给能力字段时,这些数是本地按模型 ID 猜的,必须让用户看得见
  if (m.capabilitySource !== 'upstream') {
    badges.push({
      key: 'source',
      text: '本地推荐',
      title: '供应商的模型列表未提供上下文/输出规格，当前数值为本地推荐，可在编辑模型配置中修改',
    });
  }
  return badges;
}

function modelMeta(m) {
  const parts = [];
  if (m.ownedBy) parts.push(m.ownedBy);
  const c = modelCreated(m);
  if (c) parts.push(c);
  return parts.join(' · ');
}

// 弹框内的临时勾选态(点"确定"前不影响已保存设置)
let pickerChecked = new Set();
let pickerFocus = '';
let pickerFilter = '';

function pickerMatches() {
  const kw = pickerFilter.trim().toLowerCase();
  if (!kw) return state.aiModels;
  return state.aiModels.filter((m) => {
    // 胶囊里的信息也要可搜:输入「1m」「384k」能按上下文/输出筛出模型,
    // 只看 id/name/ownedBy 时这些数字是搜不到的。
    const hay = [
      m.id, m.name, m.ownedBy,
      m.contextWindow ? formatTokenCount(m.contextWindow) : '',
      m.maxOutput ? formatTokenCount(m.maxOutput) : '',
      ...modelCapabilityBadges(m).map((b) => b.text),
    ].join(' ').toLowerCase();
    return hay.includes(kw);
  });
}

function renderModelPickerList() {
  const box = $('#model-picker-list');
  const list = pickerMatches();
  box.innerHTML = '';
  if (!list.length) {
    const em = document.createElement('div');
    em.className = 'picker-empty';
    em.textContent = state.aiModels.length ? '没有匹配的模型' : '暂无模型,请先点击"拉取模型"';
    box.appendChild(em);
  } else {
    for (const m of list) {
      const on = pickerChecked.has(m.id);
      const el = document.createElement('button');
      el.type = 'button';
      el.className = 'picker-item' + (on ? ' active' : '');
      el.dataset.model = m.id;
      el.setAttribute('role', 'option');
      el.setAttribute('aria-selected', on ? 'true' : 'false');
      // 建模为 checkbox:勾选=启用。整行可点,避免只点中小方块才生效。
      el.innerHTML = '<span class="picker-box" aria-hidden="true">✓</span>' +
        '<span class="picker-text"><span class="picker-name"></span>' +
        '<span class="picker-meta-row"><span class="picker-meta"></span>' +
        '<span class="picker-badges"></span></span></span>';
      el.querySelector('.picker-name').textContent = modelLabel(m);
      const meta = modelMeta(m);
      el.querySelector('.picker-meta').textContent = meta;
      el.querySelector('.picker-meta').classList.toggle('hidden', !meta);
      const badgeBox = el.querySelector('.picker-badges');
      for (const b of modelCapabilityBadges(m)) {
        const chip = document.createElement('span');
        chip.className = 'model-badge picker-badge';
        chip.dataset.kind = b.key;
        chip.textContent = b.text;
        chip.title = b.title;
        badgeBox.appendChild(chip);
      }
      el.addEventListener('click', () => {
        if (pickerChecked.has(m.id)) pickerChecked.delete(m.id);
        else pickerChecked.add(m.id);
        pickerFocus = m.id;
        renderModelPickerList();
        updateModelPickerCount();
      });
      box.appendChild(el);
    }
  }
  const act = box.querySelector(`.picker-item[data-model="${CSS.escape(pickerFocus)}"]`);
  if (act) {
    act.classList.add('focus');
    act.scrollIntoView({ block: 'nearest' });
  }
  updateModelPickerCount();
}

function updateModelPickerCount() {
  const shown = pickerMatches().length;
  const total = state.aiModels.length;
  $('#model-picker-count').textContent = pickerFilter.trim()
    ? `已选 ${pickerChecked.size} 个 · 显示 ${shown}/${total}`
    : `已选 ${pickerChecked.size} 个 / 共 ${total} 个`;
}

/// 上下键移动焦点 + 空格/回车切换勾选,与多选列表的常规手感一致
export function movePickerSelection(delta) {
  const list = pickerMatches();
  if (!list.length) return;
  const i = list.findIndex((m) => m.id === pickerFocus);
  const next = i < 0 ? 0 : Math.min(list.length - 1, Math.max(0, i + delta));
  pickerFocus = list[next].id;
  renderModelPickerList();
}

/// 空格/回车:切换当前焦点的勾选态(不关闭弹框 —— 多选场景要能连续勾)
export function togglePickerFocus() {
  if (!pickerFocus) return;
  if (pickerChecked.has(pickerFocus)) pickerChecked.delete(pickerFocus);
  else pickerChecked.add(pickerFocus);
  renderModelPickerList();
}

export function pickerSelectAll(on) {
  // 只作用于"当前搜索结果",这样"搜索后全选"能当作批量勾选的快捷方式
  for (const m of pickerMatches()) {
    if (on) pickerChecked.add(m.id);
    else pickerChecked.delete(m.id);
  }
  renderModelPickerList();
}

export function openModelPicker() {
  pickerChecked = new Set(state.aiSelected.map((m) => m.id));
  pickerFocus = state.aiSelected[0] ? state.aiSelected[0].id : (state.aiModels[0] || {}).id || '';
  pickerFilter = '';
  $('#model-picker-search').value = '';
  renderModelPickerList();
  openModal('#modal-model-picker');
  $('#model-picker-search').focus();
}

export function closeModelPicker() {
  closeModal('#modal-model-picker');
}

/// 确定:勾选结果写回设置表单并立即反映到"模型"一栏(仍需点"保存"落盘)。
/// 默认模型由 applySelectedModels 维护:此前为空时第一个勾选自动成为默认。
export function confirmModelPicker() {
  applySelectedModels(state.aiModels.filter((m) => pickerChecked.has(m.id)));
  closeModelPicker();
}

export function filterModelPicker(kw) {
  pickerFilter = kw || '';
  renderModelPickerList();
}

/// 用勾选结果更新"已启用模型"集合与默认模型。
/// 默认模型若被取消勾选/移除,自动落到剩下的第一个 —— 否则保存后会留下
/// 一个列表上已看不见、却仍作为默认被请求使用的模型(不变量:列表非空则
/// 默认必存在)。
export function applySelectedModels(list) {
  state.aiSelected = list.map(normModel).filter((m) => m.id);
  const ids = state.aiSelected.map((m) => m.id);
  if (!ids.includes($('#ai-model').value)) {
    $('#ai-model').value = ids[0] || '';
  }
  renderModelChips();
}

/// "模型"一栏:chip 列表 + 框内输入。点 chip = 设为默认模型(新会话/后续
/// 请求的默认值,会话内仍可在 AI 边栏随时切换);chip 右侧 ✕ = 从启用列表
/// 移除(默认模型被移除时自动落到剩下的第一个);框尾输入模型 ID 回车即
/// 添加(addManualAiModel)。chip 只渲染进 #ai-model-chips-list —— 输入框
/// 是 #ai-model-chips 的常驻兄弟节点,不能被 innerHTML 重置一起清掉。
export function renderModelChips() {
  const list = $('#ai-model-chips-list') || $('#ai-model-chips');
  list.innerHTML = '';
  if (!state.aiSelected.length) return;
  const active = $('#ai-model').value;
  for (const m of state.aiSelected) {
    const chip = document.createElement('span');
    chip.className = 'model-chip' + (m.id === active ? ' active' : '');
    chip.setAttribute('role', 'button');
    chip.setAttribute('tabindex', '0');
    chip.title = m.id === active ? `默认模型 · ${m.id}` : `设为默认模型：${m.id}`;
    const name = document.createElement('span');
    name.className = 'model-chip-name';
    name.textContent = m.name || m.id;
    chip.appendChild(name);
    if (m.id === active) {
      const badge = document.createElement('span');
      badge.className = 'model-chip-default';
      badge.textContent = '默认';
      chip.appendChild(badge);
    }
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'model-chip-del';
    del.title = `移除 ${m.id}（不再启用）`;
    del.setAttribute('aria-label', `移除模型 ${m.id}`);
    del.innerHTML = icon('x');
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      applySelectedModels(state.aiSelected.filter((x) => x.id !== m.id));
    });
    chip.appendChild(del);
    const setDefault = () => {
      $('#ai-model').value = m.id;
      renderModelChips();
      renderModelSwitch();
    };
    chip.addEventListener('click', setDefault);
    chip.addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.key === ' ') && !e.isComposing) { e.preventDefault(); setDefault(); }
    });
    list.appendChild(chip);
  }
  renderModelTable();
}

export function renderModelTable() {
  const table = $('#ai-model-table');
  const empty = $('#ai-model-table-empty');
  if (!table) return;
  table.innerHTML = '';
  if (!state.aiSelected.length) {
    if (empty) empty.classList.remove('hidden');
    return;
  }
  if (empty) empty.classList.add('hidden');
  const active = $('#ai-model').value;

  for (const m of state.aiSelected) {
    const row = document.createElement('div');
    const isDefault = m.id === active;
    row.className = 'model-table-row' + (isDefault ? ' is-default' : '');
    row.dataset.modelId = m.id;

    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'ai-default-model-radio';
    radio.className = 'model-row-radio';
    radio.checked = isDefault;
    radio.title = isDefault ? '当前默认模型' : '点击设为默认模型';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'model-row-title-wrap';
    const nameEl = document.createElement('span');
    nameEl.className = 'model-row-name';
    nameEl.textContent = m.name || m.id;
    nameEl.title = `${m.name || m.id} (${m.id})`;
    titleWrap.appendChild(nameEl);

    if (isDefault) {
      const defBadge = document.createElement('span');
      defBadge.className = 'model-badge badge-default';
      defBadge.textContent = '默认';
      titleWrap.appendChild(defBadge);
    }

    const ctx = m.contextWindow || m.context;
    if (ctx) {
      const ctxBadge = document.createElement('span');
      ctxBadge.className = 'model-badge badge-ctx';
      // 走统一的 formatTokenCount:1000000 显示 1M 而不是「1000K」
      ctxBadge.textContent = formatTokenCount(ctx);
      // 标明来源:上游权威值 vs 本地按模型 ID 推导的推荐值。
      // 后者可能与供应商实际规格不一致,用户可点「拉取模型」刷新为上游值。
      const fromUpstream = m.capabilitySource === 'upstream';
      ctxBadge.title = `上下文窗口: ${ctx.toLocaleString()} Tokens（${fromUpstream ? '来自供应商' : '本地推荐，可点「拉取模型」获取准确值'}）`;
      if (!fromUpstream) ctxBadge.dataset.source = 'inferred';
      titleWrap.appendChild(ctxBadge);
    }

    if (m.vision) {
      const visBadge = document.createElement('span');
      visBadge.className = 'model-badge badge-vision';
      visBadge.textContent = '视觉';
      titleWrap.appendChild(visBadge);
    }

    const reasoningLevels = m.reasoning?.levels || [];
    const validLevels = reasoningLevels.filter((lvl) => lvl !== 'disabled');
    if (validLevels.length > 0) {
      const rBadge = document.createElement('span');
      rBadge.className = 'model-badge badge-reasoning';
      rBadge.textContent = `${validLevels.length}档思考`;
      rBadge.title = `支持档位: ${reasoningLevels.join(', ')}`;
      titleWrap.appendChild(rBadge);
    }

    const setDefault = () => {
      $('#ai-model').value = m.id;
      renderModelChips();
      renderModelSwitch();
    };
    radio.addEventListener('change', setDefault);
    titleWrap.addEventListener('click', setDefault);

    const actions = document.createElement('div');
    actions.className = 'model-row-actions';

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'model-row-btn edit';
    editBtn.title = '编辑能力配置（上下文/最大输出/推理等级）';
    editBtn.innerHTML = icon('pencil', { size: 14 });
    editBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openModelConfigModal(m.id);
    });
    actions.appendChild(editBtn);

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'model-row-btn del';
    delBtn.title = `移除 ${m.id}`;
    delBtn.innerHTML = icon('trash', { size: 14 });
    delBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      applySelectedModels(state.aiSelected.filter((x) => x.id !== m.id));
    });
    actions.appendChild(delBtn);

    row.appendChild(radio);
    row.appendChild(titleWrap);
    row.appendChild(actions);
    table.appendChild(row);
  }
}

let editingModelId = null;
let editingReasoningLevels = [];
// 档位显示名的编辑草稿:key → 用户输入。只在点「保存」时由
// commitReasoningLabels() 收成 labels 落盘;取消/Esc/关闭一律丢弃。
let editingReasoningLabels = {};
// 本次弹窗里**手动新增**的档位 key。保存时只给这些 key 补默认映射:
// 新增那一刻若映射框还是非法 JSON 就不猜(保留草稿),用户修好 JSON 再保存
// 必须补上,否则会留下「选得中但不发推理参数」的档位;旧档位不在此集合里,
// 不会被顺带改。取消/关闭时清空。
let editingReasoningAdded = new Set();

export function openModelConfigModal(modelId) {
  const m = state.aiSelected.find((x) => x.id === modelId);
  if (!m) return;
  editingModelId = modelId;
  $('#cfg-auto').checked = m.autoConfig !== false;
  $('#cfg-model-id').value = m.id;
  $('#cfg-model-name').value = m.name || m.id;
  $('#cfg-context-window').value = m.contextWindow || m.context || 128000;
  $('#cfg-max-output').value = m.maxOutput || 8192;

  editingReasoningLevels = [...(m.reasoning?.levels || ['disabled'])];
  editingReasoningLabels = { ...(m.reasoning?.labels || {}) };
  editingReasoningAdded = new Set();
  renderEditingReasoningLevels();
  updateDefaultReasoningSelect(m.reasoning?.default || 'disabled');

  $('#cfg-reasoning-mapping').value = JSON.stringify(m.reasoning?.mapping || {}, null, 2);
  $('#cfg-mapping-error').textContent = '';
  renderConfigSourceNote(m);

  openModal('#modal-model-config');
}

/// 在弹窗顶部说明当前能力值的来源。上游 /models 给过就是权威值;
/// 只拿到模型 ID(手填、或供应商不返回能力字段)时是本地推荐,可能与实际规格不符。
function renderConfigSourceNote(model) {
  const note = $('#cfg-source-note');
  if (!note) return;
  const source = model?.capabilitySource || 'inferred';
  note.dataset.source = source;
  if (source === 'upstream') {
    note.textContent = '能力值来自供应商的模型列表';
  } else if (source === 'manual') {
    note.textContent = '当前为手动配置；重新「拉取模型」可用供应商值覆盖';
  } else {
    note.textContent = '供应商未提供上下文规格，当前为本地推荐值；可关闭本弹窗后点「拉取模型」获取准确值';
  }
}

/// 丢弃弹窗里未保存的草稿。取消 / X / Esc / 点遮罩 都必须走这里:
/// 关闭不是保存,重开时显示名要回到已提交的值。
export function discardModelConfigDraft() {
  editingModelId = null;
  editingReasoningLevels = [];
  editingReasoningLabels = {};
  editingReasoningAdded = new Set();
}

export function closeModelConfigModal() {
  closeModal('#modal-model-config');
  discardModelConfigDraft();
}

/// 推理等级编辑区:每档一行「只读等宽 key + 可编辑显示名 + 移除」。
/// 左侧永远是内部 key(它决定 option.value / mapping / 请求参数),右侧才是显示名 ——
/// 以前只有一颗裸 key chip,用户没有任何地方填中文名。
function renderEditingReasoningLevels() {
  const container = $('#cfg-reasoning-chips');
  if (!container) return;
  container.replaceChildren();
  if (!editingReasoningLevels.length) {
    const empty = document.createElement('p');
    empty.className = 'reasoning-levels-empty';
    empty.textContent = '暂无推理档位';
    container.appendChild(empty);
    return;
  }

  const head = document.createElement('div');
  head.className = 'reasoning-level-head';
  for (const text of ['参数值', '显示名', '']) {
    const cell = document.createElement('span');
    cell.textContent = text;
    head.appendChild(cell);
  }
  container.appendChild(head);

  for (const key of editingReasoningLevels) {
    const row = document.createElement('div');
    row.className = 'reasoning-level-row';

    const code = document.createElement('code');
    code.className = 'reasoning-level-key';
    code.dataset.key = key;
    code.textContent = key;
    code.title = key;
    row.appendChild(code);

    const input = document.createElement('input');
    input.className = 'inp reasoning-label-input';
    input.type = 'text';
    input.autocomplete = 'off';
    input.maxLength = 120;
    input.dataset.key = key;
    input.setAttribute('aria-label', `${key} 的显示名`);
    // 占位符就是「留空时实际显示的名字」:内置中文名或原始 key
    input.placeholder = builtinReasoningLabel(key) || key;
    input.value = editingReasoningLabels[key] || '';
    input.title = input.value || input.placeholder;
    input.addEventListener('input', () => {
      // 只改内存草稿;提交发生在 saveModelConfigModal()
      const text = input.value.trim();
      if (text) editingReasoningLabels[key] = input.value;
      else delete editingReasoningLabels[key];
      input.title = input.value || input.placeholder;
      updateDefaultReasoningSelect();
    });
    row.appendChild(input);

    if (key !== 'disabled') {
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'reasoning-level-del';
      del.title = `移除档位 ${key}`;
      del.setAttribute('aria-label', `移除档位 ${key}`);
      // icon() 只返回注册表里的静态 SVG,不掺用户文本
      del.innerHTML = icon('x', { size: 12 });
      del.addEventListener('click', (e) => {
        e.stopPropagation();
        editingReasoningLevels = editingReasoningLevels.filter((x) => x !== key);
        delete editingReasoningLabels[key];
        editingReasoningAdded.delete(key);
        renderEditingReasoningLevels();
        updateDefaultReasoningSelect();
      });
      row.appendChild(del);
    }
    container.appendChild(row);
  }
}

function updateDefaultReasoningSelect(selectedVal) {
  const sel = $('#cfg-reasoning-default');
  if (!sel) return;
  const current = selectedVal || sel.value;
  sel.replaceChildren();
  for (const lvl of editingReasoningLevels) {
    const opt = document.createElement('option');
    // value 永远是内部 key:默认档位在下拉里换了名字,存下去的仍必须是 key
    opt.value = lvl;
    opt.textContent = reasoningLevelLabel(lvl, editingReasoningLabels);
    sel.appendChild(opt);
  }
  if (editingReasoningLevels.includes(current)) {
    sel.value = current;
  } else {
    sel.value = editingReasoningLevels[0] || 'disabled';
  }
}

/// 当前正在配置的模型属于哪个参数族:Claude 家族走 thinking 预算,其余走 reasoning_effort。
/// 端点协议说明「怎么发」,模型 ID 说明「发给谁」—— 两边都看一眼(中转站的协议与模型族可能不同名)。
function editingReasoningProtocol() {
  // 设置页草稿优先:用户可能刚把协议下拉切到 anthropic 还没点保存,
  // 此刻弹窗补的映射必须按「即将保存的协议」走,否则会落成 reasoning_effort。
  const protocol = String($('#ai-protocol')?.value || savedAi().protocol || '');
  const modelId = String(editingModelId || '');
  if (/anthropic|claude/i.test(protocol) || /claude/i.test(modelId)) return 'anthropic';
  return protocol || 'openai';
}

/// 手动新增的档位若没有请求映射,选中它等于「什么也没发生」——
/// 按当前模型族补一条默认映射(Anthropic: thinking 预算;其余: reasoning_effort);
/// 已有映射(用户手写)原样保留。
/// JSON 此刻还不合法时不猜:留给保存校验报错,不擅自覆盖用户的草稿。
function ensureEditingLevelMapping(key) {
  const area = $('#cfg-reasoning-mapping');
  if (!area) return;
  const raw = String(area.value || '').trim();
  let parsed = {};
  if (raw) {
    try {
      parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    } catch {
      return;
    }
  }
  area.value = JSON.stringify(ensureLevelMapping(parsed, key, editingReasoningProtocol()), null, 2);
}

export function addEditingReasoningLevel(level) {
  const name = String(level || $('#cfg-reasoning-input')?.value || '').trim().toLowerCase();
  if (!name) return;
  if (!editingReasoningLevels.includes(name)) {
    editingReasoningLevels.push(name);
    // 记下「本次新增」:映射框此刻非法 JSON 时不猜,但保存时必须补映射
    editingReasoningAdded.add(name);
    ensureEditingLevelMapping(name);
    renderEditingReasoningLevels();
    updateDefaultReasoningSelect();
  }
  const input = $('#cfg-reasoning-input');
  if (input) input.value = '';
}

export function saveModelConfigModal() {
  if (!editingModelId) return;
  const mappingStr = $('#cfg-reasoning-mapping')?.value.trim();
  let mapping = {};
  if (mappingStr) {
    try {
      mapping = JSON.parse(mappingStr);
      if (typeof mapping !== 'object' || mapping === null || Array.isArray(mapping)) {
        throw new Error('映射必须是一个 JSON 对象');
      }
    } catch (e) {
      $('#cfg-mapping-error').textContent = 'JSON 格式错误：' + e.message;
      return;
    }
  }
  // 最后一道关:本次手动新增的档位若还没有映射(新增那一刻 JSON 非法而跳过),
  // 在 JSON 已经合法后补齐。已有条目(含用户手写的值)原样保留,
  // 旧档位不在此集合内,不会被顺带改动。
  const beforeMapping = JSON.stringify(mapping);
  for (const key of editingReasoningAdded) {
    if (!editingReasoningLevels.includes(key)) continue;
    mapping = ensureLevelMapping(mapping, key, editingReasoningProtocol());
  }
  if (JSON.stringify(mapping) !== beforeMapping) {
    // 把补好的映射写回输入框:保存后重开弹窗看到的必须就是真正落盘的那份
    $('#cfg-reasoning-mapping').value = JSON.stringify(mapping, null, 2);
  }

  const target = state.aiSelected.find((x) => x.id === editingModelId);
  if (target) {
    target.autoConfig = $('#cfg-auto').checked;
    target.name = $('#cfg-model-name').value.trim() || target.id;
    target.contextWindow = Number($('#cfg-context-window').value) || 128000;
    target.maxOutput = Number($('#cfg-max-output').value) || 8192;
    target.reasoning = {
      levels: editingReasoningLevels,
      default: $('#cfg-reasoning-default').value || 'disabled',
      mapping,
      // 只有这里才把草稿提交成 labels:取消/关闭的草稿不会走到这一步
      labels: commitReasoningLabels(editingReasoningLevels, editingReasoningLabels),
    };
    // 用户亲手改过就不再是"上游权威值":标记为手动,避免界面继续声称来自供应商。
    // 之后重新「拉取模型」会用上游值覆盖(见 fetchAiModels)。
    target.capabilitySource = 'manual';
    const inAll = state.aiModels.find((x) => x.id === editingModelId);
    if (inAll) Object.assign(inAll, target);
  }

  closeModelConfigModal();
  renderModelChips();
  renderModelSwitch();
  toast('模型配置已更新', 'success');
}

/// 「恢复默认推荐」:先回到上游给的能力值(若有),再退回按 ID 推导的默认。
/// 之前直接传 null,把拉取到的 1M 上下文 / 384K 输出抹成了通用的 128000。
export function resetModelConfigModal() {
  if (!editingModelId) return;
  const upstream = state.aiModels.find((x) => x.id === editingModelId) || null;
  const inferred = inferModelDefaults(editingModelId, upstream?.context ?? null, !!upstream?.vision);
  $('#cfg-auto').checked = true;
  $('#cfg-model-name').value = upstream?.name || editingModelId;
  $('#cfg-context-window').value = upstream?.context || inferred.contextWindow;
  $('#cfg-max-output').value = upstream?.maxOutput || inferred.maxOutput;
  // 上游声明了推理档位就以它为准,否则用按 ID 推导的
  const levels = upstream?.effortLevels?.length ? upstream.effortLevels.slice() : inferred.reasoning.levels;
  const defLevel = upstream?.effortLevels?.length
    ? (upstream.effortDefault && upstream.effortLevels.includes(upstream.effortDefault) ? upstream.effortDefault : levels[0])
    : inferred.reasoning.default;
  editingReasoningLevels = levels;
  // 档位整体换成了推荐值:本次手动新增清单随之作废
  editingReasoningAdded = new Set();
  // 「恢复默认推荐」= 回到没有自定义显示名的状态,让内置中文名/原始 key 重新生效
  editingReasoningLabels = {};
  renderEditingReasoningLevels();
  updateDefaultReasoningSelect(defLevel);
  $('#cfg-reasoning-mapping').value = JSON.stringify(inferred.reasoning.mapping || {}, null, 2);
  $('#cfg-mapping-error').textContent = '';
  renderConfigSourceNote(upstream ? normModel(upstream) : null);
}

/* ---------------- 资源监控 ---------------- */

/// 对话页的模型选择:无边框触发钮(圆圈 + 模型名 + chevronDown)+ 自定义浮层菜单。
/// 只列"已勾选启用"的模型 —— 未勾选的模型不应能被选用;菜单尾部带"管理模型"入口。
/// 0 模型时触发钮保持可点:点击直达 AI 设置(首次使用不必去全局设置里找入口)。
export function renderModelSwitch() {
  const current = savedAi().model || '';
  const models = savedModels();
  const active = models.find((m) => m.id === current);
  const nameEl = $('#ai-model-name');
  const trigger = $('#ai-model-trigger');
  if (!active) {
    nameEl.textContent = '未启用模型，点击配置';
    trigger.title = '配置 AI 模型';
    trigger.classList.add('ai-model-unset');
  } else {
    nameEl.textContent = active.name || active.id;
    trigger.title = '切换模型';
    trigger.classList.remove('ai-model-unset');
  }
  // 0 模型不禁用:点击语义是"去配置"(见 openModelMenu);流式中/切换中仍禁用
  trigger.disabled = !!activeAiThread()?.req || modelSwitchPending;
  updateModelEffortBadge(active);
  updateAiContextIndicator();
  // 菜单若开着,同步刷新条目(切换完成/禁用态变化时)
  renderModelMenu();
  if ($('#ai-model-menu').classList.contains('hidden')) return;
  if (models.length === 0 || !!activeAiThread()?.req || modelSwitchPending) closeModelMenu();
}

/// 模型名右侧的思考强度档位。只在"模型名能完整显示"时出现:
/// 默认 360px 面板下模型名刚好占满一行,加上档位会把长名字截短 ——
/// 档位是附加信息,模型名才是主信息,所以宁可藏掉档位也不截模型名。
/// 判据是实测而非固定断点:面板可被用户拖宽/拖窄,断点猜不准。
/// active 省略时按当前选中的模型自行推导(档位滑块变动后直接调用即可)。
export function updateModelEffortBadge(active) {
  const badge = $('#ai-model-effort');
  const nameEl = $('#ai-model-name');
  if (!badge || !nameEl) return;
  if (active === undefined) {
    const current = savedAi().model || '';
    active = savedModels().find((m) => m.id === current) || null;
  }
  const levels = active?.reasoning?.levels || [];
  const th = activeAiThread();
  const effort = th?.reasoningEffort || active?.reasoning?.default || '';
  // 无档位 / 关闭 / 最低档(等同不思考)都不值得占位
  if (!active || !levels.length || !effort || levels.indexOf(effort) <= 0) {
    badge.classList.add('hidden');
    badge.textContent = '';
    badge.removeAttribute?.('title');
    return;
  }
  // 显示名走统一解析(自定义名 > 内置中文名 > key);徽标里只放名字,内部 key 不外露
  const label = reasoningLevelLabel(effort, active.reasoning?.labels);
  badge.textContent = label;
  badge.title = label;
  badge.classList.remove('hidden');
  // 加上档位后模型名是否被挤到截断:一次同步布局后就能判定。
  // 截断就整体收回 —— 不牺牲模型名。
  if (nameEl.scrollWidth > nameEl.clientWidth + 1) {
    badge.classList.add('hidden');
    badge.textContent = '';
    badge.removeAttribute?.('title');
  }
}

function renderModelMenu() {
  const list = $('#ai-model-menu-list');
  if (!list) return;
  const current = savedAi().model || '';
  const models = savedModels();
  const items = models.map((m) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `ai-model-menu-item${m.id === current ? ' active' : ''}`;
    btn.setAttribute('role', 'menuitem');
    btn.dataset.model = m.id;
    const name = document.createElement('span');
    name.className = 'ai-model-menu-name';
    // 模型名是用户输入:只走 textContent,不拼 HTML;菜单定宽,长名字靠省略号
    name.textContent = m.name || m.id;
    name.title = m.name || m.id;
    btn.appendChild(name);
    const check = document.createElement('span');
    check.className = 'check';
    check.setAttribute('aria-hidden', 'true');
    check.textContent = '✓';
    btn.appendChild(check);
    return btn;
  });
  list.replaceChildren(...items);
  renderModelReasoning();
}

/// 滑块行程(thumb 可移动的像素距离)缓存:只由容器 ResizeObserver 更新。
///
/// 每次 input 事件都去量 clientWidth,在填充过渡/布局抖动时会采到不同值,
/// thumb 位移与轨道填充于是对不上(观感就是"闪一下");菜单 hidden 期间
/// 量到的 0 还会把 thumb 摆回原点。行程只取决于容器宽度,交给 RO 一次算清。
let reasoningTravel = null;
let reasoningTravelObserver = null;

function reasoningThumbEl() {
  return $('#ai-reasoning-slider-wrap')?.querySelector('.ai-reasoning-thumb') || null;
}

function measureReasoningTravel() {
  const wrap = $('#ai-reasoning-slider-wrap');
  const thumb = reasoningThumbEl();
  if (!wrap || !thumb) return null;
  const width = wrap.clientWidth;
  if (!(width > 0)) return null;
  return Math.max(0, width - thumb.offsetWidth);
}

function observeReasoningTravel() {
  if (reasoningTravelObserver || typeof ResizeObserver !== 'function') return;
  const wrap = $('#ai-reasoning-slider-wrap');
  if (!wrap) return;
  reasoningTravelObserver = new ResizeObserver(() => {
    const travel = measureReasoningTravel();
    if (travel === null) return;
    reasoningTravel = travel;
    applyReasoningThumbPosition(Number($('#ai-reasoning-slider')?.value) || 0, { animate: false, travel });
  });
  reasoningTravelObserver.observe(wrap);
}

/// 动效参数:时长与缓动都从 CSS token 读(组件层禁止写裸值,JS 也一样)。
/// 系统开启「减弱动态效果」时直接退化为 0 时长 —— 与全站
/// `@media (prefers-reduced-motion: reduce)` 的兜底语义一致。
let reasoningMotionTokens = null;
function reasoningMotionSpec() {
  if (!reasoningMotionTokens) {
    let duration = 220;
    let ease = (t) => 1 - (1 - t) ** 3;
    if (typeof getComputedStyle === 'function' && typeof document !== 'undefined') {
      const cs = getComputedStyle(document.documentElement);
      const rawDur = String(cs.getPropertyValue('--dur') || '').trim();
      const num = parseFloat(rawDur);
      if (Number.isFinite(num) && num > 0) duration = /^[-\d.]+s$/.test(rawDur) && !rawDur.endsWith('ms') ? num * 1000 : num;
      ease = cubicBezierEase(String(cs.getPropertyValue('--ease') || '').trim()) || ease;
    }
    reasoningMotionTokens = { duration, ease };
  }
  const reduce = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  return reduce ? { duration: 0, ease: (t) => t } : reasoningMotionTokens;
}

/// 把 `cubic-bezier(x1, y1, x2, y2)` 解析成 y = f(x):先牛顿迭代求参,发散时二分兜底。
function cubicBezierEase(spec) {
  const m = /^cubic-bezier\(\s*([-\d.]+)\s*,\s*([-\d.]+)\s*,\s*([-\d.]+)\s*,\s*([-\d.]+)\s*\)$/.exec(spec);
  if (!m) return null;
  const [x1, y1, x2, y2] = m.slice(1).map(Number);
  const cx = 3 * x1; const bx = 3 * (x2 - x1) - cx; const ax = 1 - cx - bx;
  const cy = 3 * y1; const by = 3 * (y2 - y1) - cy; const ay = 1 - cy - by;
  const sampleX = (t) => ((ax * t + bx) * t + cx) * t;
  const sampleY = (t) => ((ay * t + by) * t + cy) * t;
  const slopeX = (t) => (3 * ax * t + 2 * bx) * t + cx;
  return (x) => {
    if (!(x > 0)) return 0;
    if (x >= 1) return 1;
    let t = x;
    for (let i = 0; i < 6; i += 1) {
      const d = slopeX(t);
      if (Math.abs(d) < 1e-6) break;
      t -= (sampleX(t) - x) / d;
      if (t < 0 || t > 1) break;
    }
    if (!(t >= 0 && t <= 1) || Math.abs(sampleX(t) - x) > 1e-4) {
      let lo = 0; let hi = 1;
      t = x;
      for (let i = 0; i < 24; i += 1) {
        const v = sampleX(t);
        if (Math.abs(v - x) < 1e-5) break;
        if (v < x) lo = t; else hi = t;
        t = (lo + hi) / 2;
      }
    }
    return sampleY(t);
  };
}

/// 滑块/进度填充/渐变裁切的**唯一动画源**。
/// 三者共用同一个像素值:球心 = --fill,绿色填充 = --fill - 轨道左内缩,
/// 渐变裁切 = 轨道宽 - (--fill - 轨道左内缩),都由 CSS calc 从同一个变量算。
/// 分别交给 CSS 过渡时,任何一帧的插值差都会变成"球心到了、填充还在补间"
/// (旧实现拖拽时实测落后 67px);rAF 逐帧写一个值则在任何引擎上都不会错位。
let reasoningAnim = 0;
let reasoningFillPx = 0; // 当前绘制位置(px,球心相对 wrap 左缘)

/// 按缓存行程落位。translate 而不是 transform(见文件头部说明与 keymap 防回归)。
function applyReasoningThumbPosition(idx, { animate = true, travel = reasoningTravel } = {}) {
  const wrap = $('#ai-reasoning-slider-wrap');
  const slider = $('#ai-reasoning-slider');
  const thumb = reasoningThumbEl();
  if (!wrap || !slider || !thumb) return;
  const max = Number(slider.max) || 0;
  const clamped = Math.max(0, Math.min(Number(idx) || 0, max));
  const pos = max > 0 ? clamped / max : 0;
  const target = (travel ?? 0) * pos;
  const half = thumb.offsetWidth / 2;
  // 最高档只切渐变层 opacity;粒子保持静止(原型契约,不在此启动动画)
  wrap.classList.toggle('is-max', max > 0 && clamped >= max);

  const paint = (tx) => {
    reasoningFillPx = tx;
    thumb.style.translate = `${tx}px 0`;
    // 轨道进度 = 滑块圆心相对 wrap 左缘的位置;填充层是 .ai-reasoning-track 的
    // 子元素,由 CSS 的 calc(--fill - --track-inset) 减掉轨道左内缩 2px,
    // JS 不混用 wrap/track 两套坐标基准(否则边沿比球心右移 2px)。
    if (travel !== null) wrap.style.setProperty('--fill', `${tx + half}px`);
  };

  if (reasoningAnim) { cancelAnimationFrame(reasoningAnim); reasoningAnim = 0; }
  const { duration, ease } = reasoningMotionSpec();
  // 拖拽中一律直落:手指在动,球心必须跟手,不能再按 220ms 补间
  const dragging = wrap.classList.contains('dragging');
  if (!animate || dragging || !(duration > 0) || travel === null) {
    // 无动画落位(菜单刚打开/切模型/拖拽跟手/减弱动态效果)
    paint(target);
    return;
  }
  const from = reasoningFillPx;
  const delta = target - from;
  const startedAt = performance.now();
  const step = (now) => {
    const p = Math.min(1, (now - startedAt) / duration);
    paint(p >= 1 ? target : from + delta * ease(p));
    reasoningAnim = p < 1 ? requestAnimationFrame(step) : 0;
  };
  reasoningAnim = requestAnimationFrame(step);
}

/// 可视 thumb 位置同步:idx 为档位索引,直接算出像素位移写进 inline
/// `translate`(独立变换属性)。硬约束:
/// 1) 位移不能写进 transform —— 独立属性合成顺序是 translate → rotate → scale →
///    transform,hover 的 scale 在 transform 外层,位移会被一起放大,球心
///    横甩出 位移×0.08(最高档 13px)。translate 在 scale 内层,放大只作用于球体;
/// 2) 动画不能只交给 CSS —— 进度填充/渐变裁切派生自同一个 --fill,必须同帧写。
/// animate=false 用于菜单打开/切模型等"瞬间落位"场景;input 事件(拖拽/
/// 点击轨道/键盘)传 animate:true 逐帧补间。
export function syncReasoningThumb(idx, { animate = true } = {}) {
  const wrap = $('#ai-reasoning-slider-wrap');
  const slider = $('#ai-reasoning-slider');
  if (!wrap || !slider || !reasoningThumbEl()) return;
  observeReasoningTravel();
  if (reasoningTravel === null) reasoningTravel = measureReasoningTravel();
  applyReasoningThumbPosition(idx, { animate });
}

export function renderModelReasoning() {
  const section = $('#ai-model-reasoning');
  if (!section) return;
  const current = savedAi().model || '';
  const models = savedModels();
  const active = models.find((m) => m.id === current);
  const levels = active?.reasoning?.levels || [];
  const labels = active?.reasoning?.labels;

  if (levels.length < 2) {
    section.classList.add('hidden');
    return;
  }
  section.classList.remove('hidden');

  const th = activeAiThread();
  let currentEffort = th?.reasoningEffort || active.reasoning?.default || levels[0];
  if (!levels.includes(currentEffort)) {
    currentEffort = levels[0];
  }
  // 菜单刚打开/切模型后重绘:直接落位,避免从旧位置滑过去的错觉
  const instant = renderModelReasoning._initial;
  renderModelReasoning._initial = false;
  applyReasoningEffortState(levels, labels, currentEffort, {
    animate: !instant && !$('#ai-model-menu')?.classList.contains('hidden'),
  });
}

/// 档位变化时所有显示面一起更新:当前值文字 / aria-valuetext / 刻度 aria-current / 滑块。
function applyReasoningEffortState(levels, labels, effort, { animate = true } = {}) {
  const label = reasoningLevelLabel(effort, labels);
  const labelEl = $('#ai-reasoning-label');
  if (labelEl) {
    labelEl.textContent = label;
    // 长中文名不得撑开菜单:单行省略 + title 给全文;完整名另由滑块 valuetext 承担
    labelEl.title = label;
  }
  const slider = $('#ai-reasoning-slider');
  if (slider) {
    slider.min = '0';
    slider.max = String(levels.length - 1);
    slider.value = String(levels.indexOf(effort));
    slider.setAttribute('aria-valuetext', label);
  }
  syncReasoningThumb(levels.indexOf(effort), { animate });
}

/// 点档位(或快捷键切档)只用显示面更新;档位选择本身由滑块 input(点击轨道/
/// 拖拽/方向键)与 `⌘⌥E` 循环驱动。
export function selectAiReasoningEffort(level) {
  const active = savedModels().find((m) => m.id === (savedAi().model || ''));
  const levels = active?.reasoning?.levels || [];
  if (!levels.includes(level)) return;
  const th = activeAiThread();
  if (!th) return;
  th.reasoningEffort = level;
  applyReasoningEffortState(levels, active.reasoning?.labels, level, {
    animate: !$('#ai-model-menu')?.classList.contains('hidden'),
  });
  updateModelEffortBadge(active);
}

export function cycleAiReasoningEffort() {
  const current = savedAi().model || '';
  const models = savedModels();
  const active = models.find((m) => m.id === current);
  const levels = active?.reasoning?.levels || [];
  if (levels.length < 2) return;

  const th = activeAiThread();
  if (!th) return;
  const currentEffort = th.reasoningEffort || active.reasoning?.default || levels[0];
  let idx = levels.indexOf(currentEffort);
  if (idx < 0) idx = 0;
  const nextEffort = levels[(idx + 1) % levels.length];
  th.reasoningEffort = nextEffort;

  renderModelReasoning();
  updateModelEffortBadge(active);
  toast(`思考强度：${reasoningLevelLabel(nextEffort, active.reasoning?.labels)}`, 'info');
}

export function openModelMenu() {
  const menu = $('#ai-model-menu');
  const trigger = $('#ai-model-trigger');
  if (!menu || !trigger || trigger.disabled) return;
  $('#ai-mode-menu')?.classList.add('hidden');
  // 首次渲染标记:让 renderModelReasoning 直接落位,thumb 不从旧位置滑过来
  renderModelReasoning._initial = true;
  renderModelMenu();
  openAnchoredPopover({
    id: 'ai-model-menu',
    el: menu,
    trigger,
    placement: 'top',
    align: 'end',
    gap: 6,
    width: 220,
    height: 200,
    reparent: false,
  });
  // 菜单可见后 wrap 才有真实宽度:hidden 期间 renderModelReasoning 量不出
  // 行程(见 measureReasoningTravel),这里补一次落位,把 thumb 摆到正确位置;
  // 之后行程只由容器的 ResizeObserver 更新。
  syncReasoningThumb($('#ai-reasoning-slider')?.value ?? 0, { animate: false });
}

export function closeModelMenu({ focusTrigger = false } = {}) {
  const closed = closeAnchoredPopover('ai-model-menu', { focusTrigger });
  if (!closed) {
    $('#ai-model-menu')?.classList.add('hidden');
    $('#ai-model-trigger')?.setAttribute?.('aria-expanded', 'false');
  }
}

let contextPopoverTimer = null;

export function updateAiContextIndicator() {
  const trigger = $('#ai-context-trigger');
  if (!trigger) return null;
  const th = activeAiThread();
  const current = savedAi().model || '';
  const models = savedModels();
  const active = models.find((m) => m.id === current) || (current ? normModel(current) : null);
  const contextLimit = active ? (active.contextWindow || active.context || 128000) : 128000;
  const inputDraft = getComposerText($('#ai-input')) || '';

  const ctx = calculateThreadContextTokens({
    thread: th,
    systemPrompt: AI_SYSTEM_PROMPT,
    inputDraft,
    contextLimit,
  });

  trigger.dataset.status = ctx.status;
  trigger.title = `当前会话上下文: ${formatTokenCount(ctx.totalTokens)} / ${formatTokenCount(ctx.contextLimit)} (${ctx.percent}%)`;

  const labelEl = $('#ai-context-label');
  if (labelEl) {
    labelEl.textContent = `${formatTokenCount(ctx.totalTokens)} / ${formatTokenCount(ctx.contextLimit)}`;
  }

  const ringFg = trigger.querySelector('.mon-ring-fg');
  if (ringFg) {
    const clampedRatio = Math.min(ctx.ratio, 1);
    const offset = 47.12 * (1 - clampedRatio);
    ringFg.style.strokeDashoffset = offset.toFixed(2);
  }

  const pop = $('#ai-context-popover');
  if (pop) {
    pop.dataset.status = ctx.status;
    // 标题行:已用 / 上限 (百分比)。上限从底部挪到这里,读数集中一处。
    const usageEl = $('#ai-ctx-pop-usage');
    if (usageEl) {
      usageEl.textContent = `${formatCompactNumber(ctx.totalTokens)} / ${formatCompactNumber(ctx.contextLimit)} (${ctx.percent}%)`;
      usageEl.dataset.status = ctx.status;
    }

    const maxRatio = Math.max(ctx.ratio, 1);
    const sysPct = Math.min(100, Math.max(0, ((ctx.systemTokens / ctx.contextLimit) / maxRatio * 100))).toFixed(1);
    const histPct = Math.min(100, Math.max(0, ((ctx.historyTokens / ctx.contextLimit) / maxRatio * 100))).toFixed(1);
    const draftPct = Math.min(100, Math.max(0, ((ctx.draftTokens / ctx.contextLimit) / maxRatio * 100))).toFixed(1);

    const barSys = $('#ai-ctx-bar-system');
    const barHist = $('#ai-ctx-bar-history');
    const barDraft = $('#ai-ctx-bar-draft');
    if (barSys) barSys.style.width = `${sysPct}%`;
    if (barHist) barHist.style.width = `${histPct}%`;
    if (barDraft) barDraft.style.width = `${draftPct}%`;

    const valSys = $('#ai-ctx-val-system');
    if (valSys) valSys.textContent = `${ctx.systemTokens.toLocaleString('en-US')} tokens`;
    const countHist = $('#ai-ctx-count-history');
    if (countHist) countHist.textContent = `${Math.ceil(ctx.historyCount / 2)} 轮`;
    const valHist = $('#ai-ctx-val-history');
    if (valHist) valHist.textContent = `${ctx.historyTokens.toLocaleString('en-US')} tokens`;
    const valDraft = $('#ai-ctx-val-draft');
    if (valDraft) valDraft.textContent = `${ctx.draftTokens.toLocaleString('en-US')} tokens`;

    renderContextStats(th);
    renderContextTrimmed(ctx);
  }

  return ctx;
}

/// 性能指标行:生成速率与缓存命中率。
/// 拿不到就整行隐藏 —— 显示 0% 会被误读成"缓存完全没命中",
/// 而实际语义是"这家供应商根本不报缓存"。
function renderContextStats(thread) {
  const box = $('#ai-ctx-pop-stats');
  if (!box) return;
  const stats = thread?.lastStats || null;
  const protocol = savedAi().protocol || 'openai';

  const rate = tokenRateOf(stats);
  const rateRow = $('#ai-ctx-pop-rate-row');
  if (rateRow) {
    if (rate == null) {
      rateRow.classList.add('hidden');
    } else {
      rateRow.classList.remove('hidden');
      const rateEl = $('#ai-ctx-pop-rate');
      // 极慢时保留 1 位小数,正常量级取整更易读
      if (rateEl) rateEl.textContent = `${rate >= 10 ? Math.round(rate) : rate.toFixed(1)} tok/s`;
    }
  }

  const hit = cacheHitRateOf(stats, protocol);
  const cacheRow = $('#ai-ctx-pop-cache-row');
  if (cacheRow) {
    if (hit == null) {
      cacheRow.classList.add('hidden');
    } else {
      cacheRow.classList.remove('hidden');
      const cacheEl = $('#ai-ctx-pop-cache');
      if (cacheEl) cacheEl.textContent = `${(hit * 100).toFixed(1)}%`;
    }
  }

  // 两行都隐藏时连容器一起收起,避免留一条空白分隔线
  const anyVisible = (rateRow && !rateRow.classList.contains('hidden'))
    || (cacheRow && !cacheRow.classList.contains('hidden'));
  box.classList.toggle('hidden', !anyVisible);
}

function renderContextTrimmed(ctx) {
  const trimmedEl = $('#ai-ctx-pop-trimmed');
  if (!trimmedEl) return;
  if (ctx.trimmedCount > 0) {
    trimmedEl.textContent = `已自动裁剪 ${ctx.trimmedCount} 条旧消息以维持窗口可用`;
    trimmedEl.classList.remove('hidden');
  } else {
    trimmedEl.classList.add('hidden');
  }
}

export function openContextPopover() {
  if (contextPopoverTimer) { clearTimeout(contextPopoverTimer); contextPopoverTimer = null; }
  const pop = $('#ai-context-popover');
  const trigger = $('#ai-context-trigger');
  if (!pop || !trigger) return;
  updateAiContextIndicator();
  openAnchoredPopover({
    id: 'ai-context-popover',
    el: pop,
    trigger,
    placement: 'top',
    align: 'center',
    gap: 6,
    width: 270,
    height: 190,
    reparent: false,
    onClose: () => {
      if (contextPopoverTimer) { clearTimeout(contextPopoverTimer); contextPopoverTimer = null; }
    },
  });
  // 锚点在输入区工具行(.ai-composer 内部),按它向上排会压住输入框与引用 chip。
  // 这里直接以「浮层底边 = 输入区顶边 − 8px」重算 top:不依赖 openAnchoredPopover
  // 的初始落点,极窄/长 chip 场景也不会压到输入框。内容高度在下一帧才稳定,
  // 所以用 rAF 再校正一次。
  const repositionAboveComposer = () => {
    const composer = document.querySelector?.('.ai-composer');
    const compRect = composer?.getBoundingClientRect?.();
    const popRect = pop.getBoundingClientRect?.();
    if (!compRect || !popRect || !pop.style || !popRect.height) return;
    const maxBottom = compRect.top - 16;
    if (popRect.bottom > maxBottom) {
      const nextTop = Math.max(8, Math.round(maxBottom - popRect.height));
      pop.style.top = `${nextTop}px`;
    }
  };
  repositionAboveComposer();
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(repositionAboveComposer);
}

export function closeContextPopover() {
  if (contextPopoverTimer) { clearTimeout(contextPopoverTimer); contextPopoverTimer = null; }
  const closed = closeAnchoredPopover('ai-context-popover');
  if (!closed) {
    const pop = $('#ai-context-popover');
    const trigger = $('#ai-context-trigger');
    if (pop) pop.classList.add('hidden');
    if (trigger) trigger.setAttribute('aria-expanded', 'false');
  }
}

export function delayCloseContextPopover(delayMs = 200) {
  if (contextPopoverTimer) clearTimeout(contextPopoverTimer);
  contextPopoverTimer = setTimeout(() => {
    closeContextPopover();
  }, delayMs);
}

export function toggleContextPopover() {
  const pop = $('#ai-context-popover');
  if (!pop || pop.classList.contains('hidden')) {
    openContextPopover();
  } else {
    closeContextPopover();
  }
}

let modelSwitchPending = false;
export async function switchModel(model) {
  if (!model || modelSwitchPending) return;
  if (threadBusy(activeAiThread())) { renderModelSwitch(); return toast('生成结束后再切换模型', 'error'); }
  if (!savedModels().some((m) => m.id === model)) { renderModelSwitch(); return; }
  modelSwitchPending = true;
  renderModelSwitch();
  try {
    const settings = await api('settings:save', { ai: { model } });
    state.settings = settings;
    syncSelectedModelsFromSettings();
    toast('模型已切换:' + model, 'success');
  } catch (e) {
    toast('模型切换失败：' + e.message, 'error');
    throw e;
  } finally {
    modelSwitchPending = false;
    renderModelSwitch();
  }
}

/// 把 settings 里的已启用模型读进内存。boot 与保存设置后共用。
///
/// 这里刻意不做网络拉取:启用清单是用户勾选的结果,存在本地;
/// 若在启动时拉 /models 来"重建"它,网络一抖动就会把用户的勾选清空。
/// 拉取只发生在用户显式点击"拉取模型"时。
export function syncSelectedModelsFromSettings() {
  if (!aiDraft) {
    state.aiSelected = savedModels();
    $('#ai-model').value = savedAi().model || (state.aiSelected[0] || {}).id || '';
    renderModelChips();
  }
  renderModelSwitch();
}

// 兼容旧调用点(boot / 保存后);语义已从"联网刷新候选"变为"同步本地启用清单"
export async function refreshAiModels() {
  syncSelectedModelsFromSettings();
}

// 终端原始字节流里的 ANSI/OSC 控制序列(括号粘贴 \x1b[?2004h、OSC 标题
// \x1b]0;...\x07、光标/颜色等)对 AI 是纯噪声,拼进诊断 prompt 会显示为乱码。
// 实现与命令历史共用(shared/term-text.js),这里再导出保持原调用点。
export { stripTerminalNoise };

/// 返回是否已发出诊断请求;调用方据此切到右侧工具栏的 AI 页签。
export async function aiDiagnose(extraRaw = '') {
  const s = state.sessions.get(state.activeId);
  if (!s) { toast('请先连接主机', 'error'); return false; }
  // 只取最后一次输入的命令 + 它提交之后的控制台输出(terminal.js 在 onData/
  // ssh:data 里跟踪),不再扫整屏 —— 全屏里早前的无关输出会稀释诊断焦点。
  const cmd = stripTerminalNoise(String(s.lastCmd || '')).trim();
  const output = stripTerminalNoise(String(s.lastOutput || '')).trim();
  // 断开态诊断卡的原始错误快照(#rp-diag-raw):往往就是这次故障的唯一现场证据。
  const snapshot = stripTerminalNoise(String(extraRaw || '')).trim();
  if (!cmd && !output && !snapshot) { toast('还没有执行过命令,无诊断依据', 'error'); return false; }
  const recent = [
    cmd || output ? `最后一次输入的命令：\n${cmd || '(未捕获)'}` : '',
    cmd || output ? `该命令的控制台输出：\n${output || '(无输出)'}` : '',
    snapshot ? `连接/会话错误快照：\n${snapshot}` : '',
  ].filter(Boolean).join('\n\n').slice(-3000);
  const firstCmdLine = cmd ? cmd.split('\n').map((l) => l.trim()).find(Boolean) : '';
  const title = firstCmdLine ? `诊断：${firstCmdLine}` : '诊断报错';
  const prompt = '请诊断以下最后一次命令及其控制台输出,指出关键报错与修复建议:\n```\n' + recent + '\n```';
  // D2-3：诊断文本同样属于「用户输入」，命中凭据不能静默外发明文 ——
  // 在 #ai-chip-warn 给「自动脱敏 / 仍按原文」二选一，二选一后由 entry.js 发送暂存内容。
  const hit = await detectSecretsViaIpc(prompt);
  if (hit.count) {
    showAiSecretWarn(hit.kinds, { text: prompt, mode: 'diagnose', opts: { md: true, session: s, title } });
    return true;
  }
  aiSend(prompt, 'diagnose', { md: true, session: s, title });
  return true;
}

/* ---------------- 监控条增强(H1/H2):磁盘 + sparkline ---------------- */

export function openAiSettings() {
  aiDraft = null;
  modelsFetchSeq++;
  resetModelFetchButton();
  state.aiModels = [];
  $('#ai-apikey').value = '';
  const inline = $('#ai-model-inline');
  if (inline) inline.value = '';
  const sel = $('#ai-provider');
  sel.innerHTML = '';
  for (const [key, p] of Object.entries(AI_PRESETS)) {
    const opt = document.createElement('option');
    opt.value = key;
    opt.textContent = p.label;
    sel.appendChild(opt);
  }
  const s = (state.settings && state.settings.ai) || {};
  const providerKey = Object.keys(AI_PRESETS).find((k) =>
    AI_PRESETS[k].baseUrl === s.baseUrl && k !== 'custom') || (s.baseUrl ? 'custom' : 'openai');
  sel.value = s.provider && s.provider !== 'custom' ? s.provider : providerKey;
  fillPreset(sel.value);
  if (s.baseUrl) $('#ai-baseurl').value = s.baseUrl;
  // 已启用模型从内存集合重建 chip(含老配置的单 model 迁移)
  state.aiSelected = savedModels();
  $('#ai-model').value = s.model || (state.aiSelected[0] || {}).id || '';
  // 候选池:启动时是空的(不再联网拉取),先把已启用的并进来,
  // 这样用户不点"拉取模型"也能重开弹框调整勾选。
  for (const m of state.aiSelected) {
    if (!state.aiModels.some((x) => x.id === m.id)) state.aiModels.push(m);
  }
  renderModelChips();
  renderModelSwitch();
  $('#ai-protocol').value = s.protocol || 'openai';
  const timeoutInput = $('#ai-timeout');
  if (timeoutInput) timeoutInput.value = String(aiTimeoutSec());
  const execModeSel = $('#ai-default-exec-mode');
  if (execModeSel) execModeSel.value = defaultExecModeOf(state.settings);
  $('#ai-apikey').value = '';
  aiDraft = { endpoint: aiEndpointIdentity(draftEndpoint()) };
  onAiEndpointChange();
  openModal('#modal-settings');
}

export function fillPreset(key) {
  const p = AI_PRESETS[key] || AI_PRESETS.custom;
  if (key !== 'custom') {
    $('#ai-baseurl').value = p.baseUrl;
    $('#ai-protocol').value = p.protocol;
    // 预置厂商的默认模型直接作为"已启用"清单:否则切到 OpenAI 后
    // 模型栏是空的,用户还得先拉一次列表才能用。
    state.aiSelected = p.model ? [normModel(p.model)] : [];
    $('#ai-model').value = p.model || '';
  } else {
    const cur = (state.settings && state.settings.ai) || {};
    $('#ai-baseurl').value = cur.baseUrl || '';
    $('#ai-protocol').value = cur.protocol || 'openai';
    state.aiSelected = Array.isArray(cur.models) ? cur.models.map(normModel).filter((m) => m.id) : [];
    if (!state.aiSelected.length && cur.model) state.aiSelected = [normModel(cur.model)];
    $('#ai-model').value = cur.model || (state.aiSelected[0] || {}).id || '';
  }
  onAiEndpointChange();
  state.aiModels = state.aiSelected.map((m) => ({ ...m }));
  renderModelChips();
}

export async function saveAiSettings() {
  const draft = readAiDraft();
  // 超时是唯一会决定"多久算失败"的业务参数:越界/非整数一律拒绝保存并聚焦,
  // 不做静默夹取(用户会以为存的就是自己填的值)。后端仍会 clamp 兜底。
  const timeoutEl = $('#ai-timeout');
  const timeoutRaw = String((timeoutEl && timeoutEl.value) ?? '').trim();
  const timeoutSec = timeoutRaw === '' ? AI_TIMEOUT_DEFAULT_SEC : Number(timeoutRaw);
  if (!Number.isInteger(timeoutSec) || timeoutSec < AI_TIMEOUT_MIN_SEC || timeoutSec > AI_TIMEOUT_MAX_SEC) {
    toast(`响应超时需要 ${AI_TIMEOUT_MIN_SEC}–${AI_TIMEOUT_MAX_SEC} 之间的整数秒`, 'error');
    if (timeoutEl) { timeoutEl.value = String(aiTimeoutSec()); timeoutEl.focus(); }
    return;
  }
  // 不变量:启用列表非空则默认模型必存在。草稿漏选(如只勾选未点选)时
  // 自动落第一个并提示,保证保存出去的配置永远可直接发起请求。
  let model = draft.model;
  if (state.aiSelected.length && !state.aiSelected.some((m) => m.id === model)) {
    model = state.aiSelected[0].id;
    $('#ai-model').value = model;
    renderModelChips();
    toast(`已设 ${model} 为默认模型`, 'success');
  }
  const payload = {
    ai: {
      provider: $('#ai-provider').value,
      protocol: draft.protocol, baseUrl: draft.baseUrl, model,
      models: state.aiSelected.map((m) => ({ ...m })),
      requestTimeoutSec: timeoutSec,
      defaultExecMode: normalizeExecMode($('#ai-default-exec-mode')?.value),
    },
  };
  if (draft.apiKey) payload.ai.apiKey = draft.apiKey;
  // 换端点且未填新密钥,或主动清空已有密钥时通知后端清除密钥。
  else if (draft.clearApiKey || !draft.useSavedApiKey) payload.ai.clearApiKey = true;
  try {
    state.settings = await api('settings:save', payload);
    closeAiSettings();
    toast('AI 设置已保存', 'success');
  } catch (e) {
    toast('保存失败：' + e.message, 'error');
  }
}

/* ---------------- 事件绑定与启动 ---------------- */

/* ---------------- 右键菜单(替代 WebView 原生菜单) ----------------
   wry/WKWebView 的默认右键菜单是网页菜单(重新加载/检查元素等),对终端应用毫无用处,
   且会盖住界面。这里全局屏蔽,仅在终端区域给出终端常用操作。 */



// 初始化期把线程/消息/持久化回调注入 ai-agent-run/*，斩断 ai.js ↔ ai-agent-run 的静态循环依赖。
setAgentRunBridge({
  activeAiThread, aiRequest, aiSend, aiStickScroll, appendLiveNote, appendLiveThinking,
  appendToThreadView, beginAiTurn, clearBubbleState, endAiTurn, focusAiInput,
  markBubblePending, messageEntryOf, mountAgentStep, recordAgentEditWritten,
  recordAgentToolStep, recordThreadEntry, refreshLiveSteps, refreshThreadScopeChips,
  refreshThreadUi, renderAiMessage, scheduleThreadPersist, setAiBusy, setTurnScope,
  threadBusy, trimAiHistory,
});
