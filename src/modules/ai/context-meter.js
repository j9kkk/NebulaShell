import { savedAi, savedModels } from './config.js';
import { cacheHitRateOf, tokenRateOf } from './stream.js';
import { activeAiThread } from './threads.js';
import { $ } from '../core.js';
import { closeAnchoredPopover, openAnchoredPopover } from '../popover.js';
import { getComposerText } from '../ai-composer.js';
import { AI_SYSTEM_PROMPT } from '../../shared/ai-presets.js';
import { calculateThreadContextTokens, formatCompactNumber, formatTokenCount, normModel } from '../../shared/ai-context-reasoning.js';
import { createDebouncer } from '../../shared/debounce.js';


let contextPopoverTimer = null;
// 输入框连续击键只为最后一帧估算 Token(150ms 合并)。
const contextIndicatorDebouncer = createDebouncer(() => updateAiContextIndicator(), 150);


export function scheduleAiContextIndicator() {
  contextIndicatorDebouncer();
}


export function cancelScheduledAiContextIndicator() {
  contextIndicatorDebouncer.cancel();
}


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
  // 浮层隐藏时只刷外显角标/圆环,跳过 15+ 隐藏节点写入;打开浮层时由
  // openContextPopover 立即补刷一次完整详情。
  if (!pop || pop.classList.contains('hidden') || pop.hidden) return ctx;
  {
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
  // 浮层已展开:立即补刷全部详情(隐藏期间跳过的节点在此一次写全)。
  updateAiContextIndicator();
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
