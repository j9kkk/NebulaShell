import { confirmAnchorAwaiting } from './confirm-anchor.js';
import { createPixelLoader, formatElapsed, startElapsedTimer } from './loader.js';
import { createLiveNote, createThinkingItem, markTurnNode, mkEl, paintTurnMeta } from './turn-dom.js';
import { aiBridge } from './bridge.js';
import { state } from '../core.js';
import { icon } from '../../shared/icons.js';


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


export function stopLiveStepsTimer(root) {
  if (!root || typeof root.__stopTimer !== 'function') return;
  root.__stopTimer();
  root.__stopTimer = null;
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
  dot.setAttribute('aria-hidden', 'true');
  dot.append(createPixelLoader({ variant: 'dots' }));
  const label = mkEl('span', 'ai-live-steps-label nb-shimmer-text');
  const labelShort = mkEl('span', 'ai-live-label-short nb-shimmer-text');
  const timer = mkEl('span', 'ai-live-steps-timer');
  const fail = mkEl('span', 'ai-live-steps-fail');
  fail.hidden = true;
  const toggle = mkEl('span', 'ai-live-steps-toggle');
  const toggleShort = mkEl('span', 'ai-live-toggle-short');
  toggle.hidden = true;
  toggleShort.hidden = true;
  const chev = mkEl('span', 'ai-live-steps-chev');
  chev.innerHTML = icon('chevronRight', { size: 12 });
  head.append(dot, label, labelShort, timer, fail, toggle, toggleShort, chev);
  head.addEventListener('click', () => {
    root.__userExpanded = !root.__userExpanded;
    refreshLiveSteps(thread);
    if (thread?.id === state.activeThreadId) aiBridge.aiStickScroll();
  });
  const viewport = mkEl('div', 'ai-live-steps-viewport');
  const list = mkEl('div', 'ai-step-list');
  viewport.append(list);
  root.append(head, viewport);
  root.__list = list;
  root.__viewport = viewport;
  if (typeof globalThis.setInterval === 'function') {
    root.__stopTimer = startElapsedTimer(timer, Number(thread?.turnStartedAt) || Date.now());
  } else {
    timer.textContent = formatElapsed(0);
  }
  // 视觉顺序：放在回合头之后、其他内容之前；收口前一直留在回合容器里。
  const group = thread?.turnGroupEl?.parentNode ? thread.turnGroupEl : null;
  if (group) {
    const afterHead = group.querySelector('.ai-turn-head');
    if (afterHead && group.children[0] === afterHead) group.insertBefore(root, group.children[1] || null);
    else group.appendChild(root);
    markTurnNode(thread, root);
  } else {
    aiBridge.appendToThreadView(thread, root);
  }
  if (thread) thread.liveStepsEl = root;
  return root;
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
  label.classList?.toggle('nb-shimmer-text', !hasConfirm);
  const labelShort = root.querySelector('.ai-live-label-short');
  labelShort.textContent = text.labelShort;
  labelShort.classList?.toggle('nb-shimmer-text', !hasConfirm);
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


/// 向当前回合时间线追加一条轻量中间说明（agent 轮次调用工具前的说明）。
export function appendLiveNote(thread, text) {
  const root = ensureLiveSteps(thread);
  markTurnNode(thread, root);
  const note = createLiveNote(text);
  note.classList?.add('ai-step-enter');
  note.__turn = thread?.turnToken || undefined;
  root.__list.appendChild(note);
  refreshLiveSteps(thread);
  if (thread?.id === state.activeThreadId) aiBridge.aiStickScroll();
  return note;
}


/// 向当前回合时间线追加一条思考行（agent 每轮思考结束后由 ai-agent-run 调用）。
export function appendLiveThinking(thread, { text = '', durationMs = null } = {}) {
  if (!String(text || '').trim()) return null;
  const root = ensureLiveSteps(thread);
  markTurnNode(thread, root);
  const item = createThinkingItem({ text, durationMs });
  item.classList?.add('ai-step-enter');
  item.__turn = thread?.turnToken || undefined;
  root.__list.appendChild(item);
  refreshLiveSteps(thread);
  if (thread?.id === state.activeThreadId) aiBridge.aiStickScroll();
  return item;
}


/// 工具步骤挂载入口（ai-agent-run 用）：首个工具步骤建过程视窗，其余只往共享列表追加。
/// 返回宿主的 DOM 节点（注记要插在视窗之前，而不是插进步骤列表里）。
export function mountAgentStep(thread, step) {
  const root = ensureLiveSteps(thread);
  step.classList?.add('ai-step-enter');
  markTurnNode(thread, step);
  root.__list.append(step);
  // 回合头元信息：有工具步骤的回合第 1 行省略末尾单步耗时
  const group = thread?.turnGroupEl?.parentNode ? thread.turnGroupEl : null;
  if (group && group.dataset.hasTools !== 'true') {
    group.dataset.hasTools = 'true';
    paintTurnMeta(group);
  }
  refreshLiveSteps(thread);
  if (thread?.id === state.activeThreadId) aiBridge.aiStickScroll();
  return root;
}
