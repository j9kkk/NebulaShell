import { isAiPinned } from './message-dom.js';
import { renderTurnDiffChips } from './diff-chips.js';
import { stopLiveStepsTimer } from './live-steps.js';
import { buildTurnFoldFragment, createLiveNote, createThinkingItem, createTurnGroup, fmtClock, mkEl, paintTurnMeta } from './turn-dom.js';
import { aiBridge } from './bridge.js';
import { $, state } from '../core.js';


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
  const liveShell = [...group.children].find((n) => n.classList?.contains('ai-live-steps')) || null;
  if (keep && keep.dataset.responseState === 'failed') {
    stopLiveStepsTimer(liveShell);
    group.dataset.state = 'done';
    paintTurnMeta(group);
    return;
  }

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
    stopLiveStepsTimer(liveShell);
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
  if (active && box && !isAiPinned()) {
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
    onToggle: () => { if (active) aiBridge.aiStickScroll(); },
  });
  foldHead.classList?.add('is-settled');
  renderTurnDiffChips(body.querySelector?.('.ai-turn-fold-content') || body, { nodes: items });
  attachTurnFoldHead(group, foldHead);
  if (keep) finalizeTurnConclusion(group, keep, conclusion);
  const wrap = group.__conclusionWrap || null;
  if (wrap) group.insertBefore(body, wrap);
  else group.append(body);
  for (const n of pinned) {
    if (wrap) group.insertBefore(n, wrap);
    else group.append(n);
  }
  stopLiveStepsTimer(liveShell);
  if (liveShell) liveShell.remove?.();
  group.dataset.state = 'done';
  group.dataset.hasTools = 'true';
  paintTurnMeta(group);
  if (active) {
    if (shrinkAbove && box) box.scrollTop = Math.max(0, box.scrollTop - shrinkAbove);
    aiBridge.aiStickScroll();
  }
}


export function attachTurnFoldHead(group, head) {
  const subhead = group.__subhead || group.querySelector?.('.ai-turn-subhead');
  if (!subhead || !head) return;
  const scope = subhead.querySelector?.('.ai-turn-scope');
  if (scope) subhead.insertBefore(head, scope);
  else subhead.append(head);
}


export function finalizeTurnConclusion(group, keep, conclusion) {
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
