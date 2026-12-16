// AI 工具循环的接线：线程与主机范围（scope）、模型工具能力、每轮请求与界面适配。
import { $, api, askConfirm, state, toast } from './core.js';
import { buildHostSystemPrompt, runAgentTurn } from './ai-agent.js';
import {
  clearTargetGrants, defaultExecModeOf, groupHostsByFolder, hostKeyOf, hostLabelOf,
  isModelToolsCapable, resolveAiTarget, scopeChangeExecMode, setGroup, setThreadScope, snapshotRunScope,
  threadExecMode, threadScope, toggleHost, toolSupportKey, validateToolHost,
} from '../shared/ai-target-state.js';
import {
  closeTargetMenu, createAgentAdapter, createAiNoticeElement, renderTargetMenu,
  updateModePicker, updateTargetBar,
} from './ai-agent-ui.js';
import { AI_AGENT_TOOLS, AI_AGENT_TOOLS_MULTI } from '../shared/ai-tools-schema.js';
import { hostMatchesQuery } from '../shared/ai-host-search.js';
import {
  getComposerChips, getComposerText, refreshComposerChipsScope, removeOutChips,
} from './ai-composer.js';
import { readTerminalLines } from './terminal.js';
import {
  clearThreadLinks, connectedAiHostKeys, getLinkState, aiLinkSession, linkHost, linkHosts,
  linkedSessionIds, linksForThread, probeConnectedLinks, reviveLink, unlinkHost,
} from './ai-links.js';
import {
  activeAiThread, aiRequest, aiSend, aiStickScroll, appendLiveNote, appendLiveThinking,
  appendToThreadView, beginAiTurn, clearBubbleState, endAiTurn, focusAiInput,
  markBubblePending, messageEntryOf, mountAgentStep, recordAgentEditWritten,
  recordAgentToolStep, recordThreadEntry, refreshLiveSteps, refreshThreadScopeChips,
  refreshThreadUi, renderAiMessage, scheduleThreadPersist, setAiBusy, setTurnScope, threadBusy,
  trimAiHistory,
} from './ai.js';

// sessionId → sudo 密码（用户勾选「本会话记住」时才写入，只在内存）。
const sudoCache = new Map();

function currentToolSupportKey() {
  return toolSupportKey(state.settings?.ai);
}

export function modelToolsCapable() {
  return isModelToolsCapable(state.settings?.ai);
}

async function markToolsUnsupported() {
  const ai = state.settings?.ai;
  if (!ai) return;
  ai.toolSupport = { ...(ai.toolSupport || {}), [currentToolSupportKey()]: false };
  try { await api('settings:save', { ai: { toolSupport: ai.toolSupport } }); } catch { /* 下次请求会再探测一次 */ }
  refreshAgentHostBar();
}

function hostForKey(hostKey) {
  if (!hostKey) return null;
  return (state.hosts || []).find((h) => hostKeyOf(h) === hostKey) || null;
}

/// read_terminal 用：按目标主机找当前已打开的终端标签的 xterm 缓冲。
/// 纯前端读屏、零 SSH 通道共享 —— AI 的 ailink 会话本身没有 xterm，所以必须
/// 借同主机的终端标签；没有打开时返回 null，由调用方给出明确提示（不假装空屏）。
function terminalForHost(hostKey) {
  if (!hostKey) return null;
  for (const s of state.sessions?.values?.() || []) {
    if (!s || !s.term?.buffer) continue;
    if (s.aiLink || String(s.sessionId || '').startsWith('ailink-')) continue;
    if (hostKeyOf(s.host) === hostKey) return s;
  }
  return null;
}

/// 该主机当前为什么不可用：只读 AI 连接池的状态与原因。
/// 绝不回写 host.unreachable / host.statusError —— 主机库是配置，不是连接态快照。
function hostUnreachableReason(host, hostKey) {
  if (host && host.aiAccess === 'deny') return '主机设置为禁止 AI 访问';
  if (!hostKey) return '主机不在主机库';
  const link = getLinkState(hostKey);
  if (link.status === 'connected') return '';
  if (link.status === 'connecting') return '连接中…';
  if (link.status === 'disconnecting') return '正在断开…';
  return link.error || '未连接';
}

/// 按 hostKey 取 AI 链接会话（唯一事实源：ai-links 池）。
/// 没有任何活着的 AI 链接就是 null —— 绝不凭 hostKey 拼一个后端不存在的 sessionId。
function connectedSessionForKey(hostKey) {
  if (!hostKey) return null;
  return aiLinkSession(hostKey);
}

/// 本对话当前可执行的会话集合（多台 scope 时返回所有已连接会话 ID）。
export function linkedSessionsFor(thread) {
  const sc = threadScope(thread, state.hosts);
  if (sc.length <= 1) return null;
  return allowedSessionIds(thread, null);
}

/// 主执行会话（工具循环用）：在 thread.scope 内取第一台已连接的会话（不再读取当前活动终端窗口）。
function primarySessionFor(thread) {
  if (!thread) return null;
  return agentBinding(thread).session;
}

/// 后端允许执行的全部会话 id：严格限制在 thread.scope 范围内已连接的会话。
export function allowedSessionIds(thread, session) {
  const ids = new Set();
  if (session?.sessionId) ids.add(session.sessionId);
  const sc = threadScope(thread, state.hosts);
  for (const key of sc) {
    const s = connectedSessionForKey(key);
    if (s?.sessionId) ids.add(s.sessionId);
  }
  for (const id of linkedSessionIds(thread)) ids.add(id);
  return [...ids];
}

/// 线程在当前 scope 内的主机会话绑定（与当前活动标签页 state.activeId 彻底解耦）：
/// - scope 为空 → 纯对话（session: null）
/// - scope 非空 → 按 scope 顺序找第一台已连接的会话作为默认通道
export function agentBinding(thread) {
  if (!thread) return { session: null };
  const sc = threadScope(thread, state.hosts);
  if (!sc.length) {
    return { session: null, reason: '' };
  }
  for (const key of sc) {
    const s = connectedSessionForKey(key);
    if (s) return { session: s };
  }
  return {
    session: null,
    unreachableOnly: true,
    reason: sc.length === 1 ? '所选主机未连接' : '所选范围内的主机均未连接',
  };
}

/// 撤销线程上的全部授权：自动模式确认、会话授权列表、下载污点。
export function resetThreadGrants(thread) {
  clearTargetGrants(thread);
}

const TAINT_LIMIT = 200;

function addTaint(thread, paths) {
  const merged = [...new Set([...(thread.taint || []), ...paths])];
  thread.taint = merged.slice(-TAINT_LIMIT);
}

/// 授权条目来自后端 allowable（数组：一条命令可能同时要授权下载与修改文件）。
function addGrant(thread, allowable) {
  const list = thread.allowlist || (thread.allowlist = []);
  for (const a of Array.isArray(allowable) ? allowable : [allowable]) {
    for (const key of a?.keys || []) {
      if (!list.some((g) => g.rule === a.rule && g.key === key)) {
        list.push({ rule: a.rule, key, label: a.label });
      }
    }
  }
}

/// 能否让本次发送走工具循环：scope 非空、模型支持工具、且范围内至少有一台未禁止 AI 访问。
/// 若范围内仅包含不可达主机（如 mq-worker-04），也进入 runAgentSend 以便触发发送前不可达黄条预检（L19）。
export function agentAvailable(thread) {
  const sc = threadScope(thread, state.hosts);
  if (!sc.length) return false;
  if (!modelToolsCapable()) return false;
  const b = agentBinding(thread);
  if (b.session) return b.session.host?.aiAccess !== 'deny';
  return sc.some((k) => {
    const h = hostForKey(k);
    return !h || h.aiAccess !== 'deny';
  });
}

/// 切换执行模式：切回 manual 无确认，manual→auto 首次弹一次性确认（每线程一次），
/// 切 full 每次都要确认 —— 托管档不再有任何确认卡兜底。
/// 注意（F18）：范围 ≥ 2 台时绝不禁用完全托管。
async function setExecMode(thread, mode) {
  if (!thread || threadExecMode(thread) === mode) return;
  if (mode === 'auto' && !thread.autoAcked) {
    const ok = await askConfirm(
      '切到自动后，AI 会直接在所选主机范围内执行普通命令；高危、外联、覆盖已有文件的命令仍会停下来等你确认。随时可以切回手动。',
      { title: '切换到自动执行', okText: '切到自动', danger: false },
    );
    if (!ok) return;
    thread.autoAcked = true;
  }
  if (mode === 'full') {
    const ok = await askConfirm(
      '完全托管后，AI 会连续在所选主机范围内执行命令，任何命令都不再逐条确认：删除数据、格式化、改配置、上传文件都会直接生效，出错无法撤销。\n'
      + '仅在你能承受范围内主机被修改、并且随时盯着执行过程时使用。调整主机范围后会自动降级（默认降为自动执行；全局默认设为手动确认时降为手动确认）。',
      { title: '切换到完全托管', okText: '我了解风险，切到托管', danger: true },
    );
    if (!ok) return;
  }
  thread.execMode = mode;
  refreshAgentHostBar();
}

/// 同步输入框内已插入的 `.ai-chip` 与当前会话 `scope` 的一致性（F13 / A4）：
/// 如有被移出范围的 chip，将其置为 `data-out="true"`，展示 `#ai-chip-warn` 阻塞提示条并禁用发送按钮。
export function syncComposerScopeCheck() {
  const thread = activeAiThread();
  const sc = thread ? threadScope(thread, state.hosts) : [];
  const { outCount, outLabels } = refreshComposerChipsScope(sc);
  const warnEl = $('#ai-chip-warn');
  const warnText = $('#ai-chip-warn-text');
  const sendBtn = $('#ai-send');

  // 凭据脱敏提示条占着同一条 warn 时，不要被范围检查覆盖（两者语义不同）。
  const secretMode = warnEl?.dataset?.mode === 'secret' && !warnEl.classList.contains('hidden');
  if (warnEl && !secretMode) {
    const show = outCount > 0;
    warnEl.dataset.mode = 'scope';
    warnEl.classList.toggle('hidden', !show);
    if (show) warnEl.removeAttribute('hidden');
    else warnEl.setAttribute('hidden', '');
    $('#ai-chip-warn-acts-scope')?.classList?.toggle('hidden', !show);
    // 范围阻断时凭据模式的两个按钮必须收起：同一条提示条只能有一组动作。
    if (show) $('#ai-chip-warn-acts-secret')?.classList?.add('hidden');
    if (warnText && show) {
      const names = [...new Set(outLabels)].map((n) => `@${n}`).join('、');
      warnText.textContent = `${names} 已不在允许范围`;
    }
  }
  if (sendBtn && !state.aiReq && !threadBusy(thread) && !secretMode) {
    // 空草稿也不给可点的蓝圆（T3 Code 的圆形钮空态就是禁用态）：纯 @主机 chip
    // 也算有内容，因为它本身就是一条可发的指令上下文。
    const input = $('#ai-input');
    const hasDraft = String(getComposerText(input) || '').trim().length > 0
      || getComposerChips(input).length > 0;
    sendBtn.disabled = outCount > 0 || !hasDraft;
  }
  return outCount;
}

/// 获取当前会话 `scope` 内的主机列表（供 `@` 候选浮层 `#ai-mention-pop` 使用，F9）。
export function getScopeMentionHosts() {
  const thread = activeAiThread();
  if (!thread) return [];
  const sc = threadScope(thread, state.hosts);
  const connectedKeys = new Set(connectedAiHostKeys());
  const allHosts = state.hosts || [];
  const byKey = new Map();
  for (const h of allHosts) {
    const k = hostKeyOf(h);
    if (k) byKey.set(k, h);
  }
  return sc.map((key) => {
    const h = byKey.get(key) || { id: key, name: key };
    const name = h.name || h.host || key;
    const hostAddr = h.host || h.ip || '';
    const user = h.username || 'root';
    return {
      hostKey: key,
      hostId: key,
      name,
      label: name,
      group: h.group || '我的主机',
      address: hostAddr ? `${hostAddr} · ${user}` : user,
      connected: connectedKeys.has(key),
    };
  });
}

/// 将输入框内所有 `data-out="true"` 的失效 chip 重新加回当前会话 `thread.scope`（A4「加回范围」按钮）。
/// 扩权必须走 applyScopeSelection（linkHosts + 授权复位 + 禁止 AI 主机拦截），
/// 直接改 thread.scope 会让「禁止 AI」的主机经由一条失效 chip 绕回允许范围。
export async function restoreOutChipsToScope() {
  const thread = activeAiThread();
  if (!thread) return;
  const chips = getComposerChips();
  const outKeys = chips
    .filter((c) => c.out && c.hostKey && (c.kind === 'host' || c.kind === 'file' || c.kind === 'dir'))
    .map((c) => c.hostKey);
  if (!outKeys.length) return;
  const cur = threadScope(thread, state.hosts);
  const added = [...new Set(outKeys)].filter((k) => !cur.includes(k));
  if (!added.length) return;
  await applyScopeSelection(thread, [...cur, ...added]);
  thread.hostId = thread.scope[0] || null;
  const firstHost = (state.hosts || []).find((h) => hostKeyOf(h) === thread.hostId);
  thread.hostName = firstHost ? hostLabelOf(firstHost) : null;
  scheduleThreadPersist(thread);
  refreshThreadUi();
  refreshAgentHostBar();
  redrawTargetMenu();
}

/// 一键移除输入框内所有 `data-out="true"` 的失效 chip（A4「移除引用」按钮）。
export function removeOutChipsFromComposer() {
  removeOutChips();
  syncComposerScopeCheck();
}

export function refreshAgentHostBar() {
  const thread = activeAiThread();
  if (!thread) {
    updateModePicker(null);
    updateTargetBar(null);
    return;
  }

  const view = resolveAiTarget({
    thread,
    hosts: state.hosts,
    settings: state.settings,
    busy: threadBusy(thread),
    links: scopedDisplayLinks(thread),
  });

  updateTargetBar(view);
  syncComposerScopeCheck();

  const primary = primarySessionFor(thread);
  const host = primary?.host || view.singleHost || {};
  // B-3：多机范围里哪些主机把档位锁在手动，要点名说清楚（而不是一句「该主机」）。
  const lockedNames = [...new Set(
    (view.hosts || [])
      .filter((h) => h?.aiAccess === 'manual')
      .map((h) => hostLabelOf(h) || h?.name || '')
      .filter(Boolean),
  )];
  const modeLocked = lockedNames.length > 0 || host.aiAccess === 'manual';
  const mode = modeLocked ? 'manual' : threadExecMode(thread);

  updateModePicker({
    mode,
    modeLocked,
    modeLockedBy: modeLocked && lockedNames.length ? lockedNames : (host.aiAccess === 'manual' && host ? [hostLabelOf(host) || host.name || ''] : []),
    showModeControl: view.showModeControl,
    disabled: !!view.blocked,
    hostSummary: view.hostSummary,
    isRoot: host.username === 'root',
    warn: view.blocked === 'tools'
      ? '当前模型不支持工具调用'
      : (view.blocked === 'deny' ? '所选主机设置为禁止 AI 访问' : ''),
    statusText: view.statusText,
    grants: thread.allowlist || [],
  }, {
    onSelectMode: (m) => setExecMode(thread, m),
    onRevoke: (i) => {
      thread.allowlist?.splice(i, 1);
      refreshAgentHostBar();
    },
  });
}

/// 构建输入框左下角「主机范围选择器」的数据结构（P5：按目录分组 + 三态方框 + 搜索扁平化，A6 / D1–D4）。
const expandedFoldersByThread = new Map();
let lastDefaultedThreadId = null;
/// 「全部重连」进行中标记：重连中重绘菜单时按钮保持禁用，防连点。
let reconnectAllBusy = false;

/// 展示态归一化：scope 里有主机但连接池还没有条目（status=idle，典型是重启后
/// 加载历史对话）时，底栏 / 胶囊 / 目录行一律按 disconnected 展示（deny 主机除外）。
/// 底栏 resolveAiTarget 与选择器 getTargetMenuData 读同一份归一化结果，三处状态才对齐。
function scopedDisplayLinks(thread) {
  if (!thread) return [];
  const scopeSet = new Set(threadScope(thread, state.hosts));
  return linksForThread(thread).map((link) => {
    const key = link.hostKey || link.hostId;
    if (!key || !scopeSet.has(key) || link.status !== 'idle') return link;
    const h = hostForKey(key);
    if (h && h.aiAccess === 'deny') return link;
    return { ...link, status: 'disconnected' };
  });
}

function getExpandedFolderSet(thread, groups, scopeSet) {
  const tid = thread?.id || '__default__';
  if (!expandedFoldersByThread.has(tid) || lastDefaultedThreadId !== tid) {
    lastDefaultedThreadId = tid;
    const initial = new Set();
    for (const g of groups) {
      if (g.keys.some((k) => scopeSet.has(k))) initial.add(g.name);
    }
    // 还没选任何主机（或所选主机的目录都不在列表里）时全部展开：
    // 打开选择器就该看得到可勾的主机，而不是一排折叠目录。
    if (!initial.size) for (const g of groups) initial.add(g.name);
    expandedFoldersByThread.set(tid, initial);
  }
  return expandedFoldersByThread.get(tid);
}

export function resetExpandedFoldersForMenu() {
  lastDefaultedThreadId = null;
}

export function getTargetMenuData() {
  const thread = activeAiThread();
  const isBusy = threadBusy(thread);

  const view = resolveAiTarget({
    thread,
    hosts: state.hosts,
    settings: state.settings,
    busy: isBusy,
    links: scopedDisplayLinks(thread),
  });

  const scopeSet = new Set(view.scope);

  let notice = '';
  if (isBusy) notice = 'AI 执行中，调整范围仅对下一条消息生效';

  const query = getTargetMenuQuery();
  const allHosts = state.hosts || [];
  const q = query.trim().toLowerCase();

  /// 行数据全部来自 AI 连接池（getLinkState）：同一台主机在弹框任何位置
  /// 读到的都是同一条链接，不再有「终端会话说连上、链接池说没连」的分裂。
  const toHostItem = (h) => {
    const key = hostKeyOf(h);
    const link = getLinkState(key);
    const hostAddr = h.host || h.ip || '';
    const user = h.username || 'root';
    const aiAccess = h.aiAccess || 'allowed';
    const denied = aiAccess === 'deny';
    const inScope = scopeSet.has(key);
    // 7 态渲染只认 linkState：idle / connecting / connected / disconnecting /
    // disconnected / error，deny 是叠加在 idle 上的访问控制。
    // 历史对话恢复时 scope 里有主机、连接池还没有条目（idle）：展示态统一归一化为
    // disconnected，否则行内会渲染误导性的「连接」，点了还会走 toggle 把主机移出范围。
    const linkState = denied ? 'idle' : ((inScope && link.status === 'idle') ? 'disconnected' : link.status);
    return {
      hostId: key,
      name: h.name || h.host || key,
      group: h.group || '我的主机',
      address: hostAddr ? `${hostAddr} · ${user}` : user,
      checked: inScope,
      linkState,
      // deny 行的点击在 UI 侧被拦下（弹提示），这里只给判定。
      denied,
      connected: linkState === 'connected',
      connecting: linkState === 'connecting',
      disconnecting: linkState === 'disconnecting',
      disconnected: linkState === 'disconnected',
      latencyMs: link.latencyMs,
      justConnected: link.justConnected,
      errorText: denied ? '' : (link.error || ''),
      // 徽标与生产约束需要标签；aiAccess 决定「禁止 AI / 仅手动」。
      tags: Array.isArray(h.tags) ? h.tags.map((t) => String(t)).filter(Boolean) : [],
      aiAccess,
    };
  };

  const allHostItems = allHosts.map(toHostItem);
  const rawGroups = groupHostsByFolder(allHosts, '我的主机');
  const expandedSet = getExpandedFolderSet(thread, rawGroups, scopeSet);

  const groups = rawGroups.map((g) => {
    const gHosts = g.hosts.map(toHostItem);
    const selectedCount = g.keys.filter((k) => scopeSet.has(k)).length;
    const pickable = gHosts.filter((h) => !h.denied);
    const connectedCount = gHosts.filter((h) => h.connected).length;
    const connectingCount = gHosts.filter((h) => h.connecting).length;
    return {
      name: g.name,
      keys: g.keys,
      hosts: gHosts,
      totalCount: gHosts.length,
      selectedCount,
      connectedCount,
      connectingCount,
      // 全连/全断按「非 deny 主机」算：禁止 AI 的主机永远连不上，不能让它把
      // 目录永久钉死在「全连」。deny 全目录时也不渲染动作钮（pickable 为 0）。
      pickableCount: pickable.length,
      allConnected: pickable.length > 0 && pickable.every((h) => h.connected),
      action: (pickable.length > 0 && pickable.every((h) => h.connected)) ? 'disconnect' : 'connect',
      expanded: expandedSet.has(g.name),
    };
  });

  const filteredHosts = q ? allHostItems.filter((h) => hostMatchesQuery(h, q)) : allHostItems;

  // 已选主机名称预览（用于顶部常驻汇总条：web-prod-01、db-prod-02 +1）
  const byKey = new Map(allHostItems.map((h) => [h.hostId, h.name]));
  const selectedNames = view.scope.map((k) => byKey.get(k) || k);

  return {
    notice,
    disabled: false,
    scope: view.scope,
    scopeCount: view.count,
    selectedNames,
    summaryLabel: view.hostSummary,
    query,
    hosts: filteredHosts,
    groups,
    groupCount: groups.length,
    totalCount: allHosts.length,
    connectingCount: view.connectingCount,
    disconnectedCount: view.disconnectedCount,
    reconnectingAll: reconnectAllBusy,
  };
}

let targetMenuQuery = '';
export function getTargetMenuQuery() { return targetMenuQuery; }
export function setTargetMenuQuery(q) { targetMenuQuery = String(q || ''); }

/// 菜单原地重绘（不收起）：勾选/取消主机后立即刷新。
export function redrawTargetMenu({ focusHostId } = {}) {
  const menu = $('#ai-scope-menu');
  if (!menu || menu.classList.contains('hidden')) return;
  renderTargetMenu(getTargetMenuData(), targetMenuHandlers(), { focusHostId });
}

/// 主机是否被明确禁止 AI 访问（SPEC §6.2 #5：这类主机不得被任何批量/单选入口加进范围）。
function hostDeniedForAi(key) {
  const host = (state.hosts || []).find((h) => hostKeyOf(h) === key);
  return !!host && host.aiAccess === 'deny';
}

/// 把「目标范围」落到实处：新增主机走 linkHosts（建连 + 占引用），移除主机走 unlinkHost
/// （引用归零才真断），清空时走 clearThreadLinks。B-1 的修复就落在这里 ——
/// 任何批量勾选（目录全选 / 搜索结果 / 全选）都经过同一条路径，不再只改 thread.scope。
/// 这里是最后一道闸：所有入口（目录 / 搜索全选 / 已连接 / 当前终端 / 仅选）都可能带进
/// 禁止 AI 的主机，统一在落地前滤掉，避免「禁止 AI 的主机被建连写进 scope」。
/// 导出给「@主机:/路径」浮层的显式扩权行复用 —— 扩权必须和选择器走同一条
/// linkHosts / 授权复位 / 落盘路径，不能直接改 thread.scope 绕过闸门。
export async function applyScopeSelection(thread, nextScope) {
  const cur = threadScope(thread, state.hosts);
  const next = (Array.isArray(nextScope) ? nextScope.filter(Boolean) : []).filter((k) => !hostDeniedForAi(k));
  const nextSet = new Set(next);
  const toAdd = next.filter((k) => !cur.includes(k));
  const toRemove = cur.filter((k) => !nextSet.has(k));

  if (toAdd.length) {
    const results = await linkHosts(thread, toAdd).catch(() => []);
    const failed = (results || []).filter((r) => r && r.ok === false);
    if (failed.length) {
      const names = failed.map((f) => hostLabelOf(hostForKey(f.hostId)) || f.hostId).join('、');
      toast(`${names} 连接失败，未加入范围`, 'error');
    }
  }
  for (const key of toRemove) await unlinkHost(thread, key).catch(() => {});
  if (!next.length) await clearThreadLinks(thread).catch(() => {});

  if (toAdd.length || toRemove.length) {
    // 范围变了：会话授权、下载污点一起复位；full 档降级(全局默认 manual 时降为 manual,
    // 否则降为 auto),manual / auto 保持用户当前选择。
    clearTargetGrants(thread);
    thread.execMode = scopeChangeExecMode(thread.execMode, defaultExecModeOf(state.settings));
    thread.sendBlocked = null;
  }
  setThreadScope(thread, threadScope(thread, state.hosts), state.hosts, defaultExecModeOf(state.settings));
}

/// 单点连接/断开、断链主机「重连」入范围、通知条「移出范围」都会真实改写 thread.scope。
/// 它们必须和 applyScopeSelection / setThreadScope 走同一条安全不变量：
/// 范围一变 → 清会话授权与下载污点 → full 档降级(见 scopeChangeExecMode) → 落盘。
/// 漏掉这一步时，full（完全托管）档的 allowlist 会直接作用到刚加入的生产主机上，
/// 而且重启后连「范围被改过」都看不到。已在本轮范围内的断链主机原位重连不改 scope，
/// 不能走这里，否则用户刚切的档位会被无声清掉。
function resetScopeGuards(thread) {
  if (!thread) return;
  clearTargetGrants(thread);
  thread.execMode = scopeChangeExecMode(thread.execMode, defaultExecModeOf(state.settings));
  thread.sendBlocked = null;
  scheduleThreadPersist(thread);
}

/// 主机范围选择器的交互处理器（F2 / F3：范围随时可改，只影响后续消息）。
export function targetMenuHandlers() {
  const thread = () => activeAiThread();
  let searchTimer = null;
  const syncAfterScopeChange = (t, focusOpts) => {
    t.hostId = t.scope[0] || null;
    const firstHost = (state.hosts || []).find((h) => hostKeyOf(h) === t.hostId);
    t.hostName = firstHost ? hostLabelOf(firstHost) : null;
    if (!t.scope.length) clearThreadLinks(t);
    if (threadBusy(t) && t.agentRun) {
      const view = resolveAiTarget({
        thread: t,
        hosts: state.hosts,
        settings: state.settings,
        busy: true,
        links: scopedDisplayLinks(t),
      });
      const text = `已调整主机范围为「${view.hostSummary}」，将从下一轮消息起生效（当前轮继续按原范围执行）`;
      if (t.agentRun.scopeChangeNoticeEl && t.agentRun.scopeChangeNoticeEl.__label) {
        t.agentRun.scopeChangeNoticeEl.__label.textContent = text;
      } else {
        const noticeEl = createAiNoticeElement({
          kind: 'scope-next-turn',
          level: 'info',
          iconName: 'info',
          text,
        });
        t.agentRun.scopeChangeNoticeEl = noticeEl;
        appendToThreadView(t, noticeEl);
      }
    }
    refreshThreadScopeChips(t);
    refreshThreadUi();
    refreshAgentHostBar();
    redrawTargetMenu(focusOpts);
  };

  /// 连一台主机（行内「连接」/ 双击快切共用）：
  /// 先建链、连上才落进范围；失败保留行内红原因与「重连」，绝不写范围。
  const connectOne = async (t, hostKey) => {
    const cur = threadScope(t, state.hosts);
    const host = hostForKey(hostKey);
    const name = host ? hostLabelOf(host) : hostKey;
    if (hostDeniedForAi(hostKey) && !cur.includes(hostKey)) {
      toast(`${name} 已禁止 AI 访问，未加入范围`, 'warn');
      return false;
    }
    const res = await linkHost(t, hostKey).catch((e) => ({ ok: false, error: String(e?.message || '连接失败') }));
    if (res?.ok) {
      // 只有真正新进范围才复位（并发下第二发只拿到 reused，范围没动）。
      if (!res.reused) resetScopeGuards(t);
      syncAfterScopeChange(t, { focusHostId: hostKey });
      return true;
    }
    const reason = String(res?.error || '连接失败').trim() || '连接失败';
    redrawTargetMenu({ focusHostId: hostKey });
    toast(`${name} 连接失败：${reason}`, 'error');
    return false;
  };

  /// 原位重连（行内「重连」/ 胶囊 ↻ / 对话流提示条共用）：强制换一条新 ailink 会话。
  /// 已在范围内 → reviveLink 保住引用；error 态主机从未进过范围（refs=0），
  /// 必须回到 linkHost 建链并写入范围，否则行变绿而底栏仍是「未选主机」，
  /// 池里留下一条没人引用的孤儿连接。
  const reconnectOne = async (t, hostKey) => {
    const res = await reviveLink(t, hostKey, { force: true }).catch(() => null);
    const ok = !!res?.ok;
    if (ok) {
      // error 态主机是「这次才真正进入范围」（res.added）→ 复位档位；
      // 已在范围内的断链主机原位重连没动 scope，必须保住用户已选的档位。
      if (res?.added) resetScopeGuards(t);
      syncAfterScopeChange(t, { focusHostId: hostKey });
    } else {
      redrawTargetMenu({ focusHostId: hostKey });
      toast(`${hostLabelOf(hostForKey(hostKey)) || hostKey} 重连失败：${res?.error || '连接失败'}`, 'error');
    }
    return ok;
  };

  return {
    // 行内「连接」：只建链并加入范围，绝不走 unlink 分支。
    // 已在范围内（典型：历史对话恢复后连接池为空）→ 原位重连，绝不误删范围。
    onConnectHost: async (hostKey) => {
      const t = thread();
      if (!t || !hostKey) return false;
      const cur = threadScope(t, state.hosts);
      if (cur.includes(hostKey)) return reconnectOne(t, hostKey);
      return connectOne(t, hostKey);
    },
    // 行内「断开」/ 行尾 ×：只有显式移除才执行 unlink（引用归零才真断）。
    onDisconnectHost: async (hostKey) => {
      const t = thread();
      if (!t || !hostKey) return;
      const cur = threadScope(t, state.hosts);
      if (!cur.includes(hostKey)) return;
      await unlinkHost(t, hostKey);
      resetScopeGuards(t);
      syncAfterScopeChange(t, { focusHostId: hostKey });
    },
    // 双击整行 = 单机快切：只剩这一台并收起弹框。
    onSelectOnlyHost: async (hostKey) => {
      const t = thread();
      if (!t || !hostKey) return;
      if (hostDeniedForAi(hostKey)) {
        const host = hostForKey(hostKey);
        toast(`${host ? hostLabelOf(host) : hostKey} 已禁止 AI 访问，未加入范围`, 'warn');
        return;
      }
      const ok = await connectOne(t, hostKey);
      if (!ok) return;
      await applyScopeSelection(t, [hostKey]);
      syncAfterScopeChange(t);
      closeTargetMenu({ focusTrigger: true });
      focusAiInput();
    },
    // 行内 / 胶囊 / 对话流提示条的「重连」：强制换一条新 ailink 会话。
    onReconnectHost: async (hostKey) => {
      const t = thread();
      if (!t || !hostKey) return false;
      return reconnectOne(t, hostKey);
    },
    // 胶囊条「全部重连」：并行恢复范围内全部断链主机（原位重连，不改 scope / 档位）。
    // reconnectAllBusy 期间直接忽略后续点击，菜单重绘也保持按钮禁用。
    onReconnectAllHosts: async () => {
      const t = thread();
      if (!t || reconnectAllBusy) return false;
      const targets = threadScope(t, state.hosts).filter((key) => {
        const h = hostForKey(key);
        if (h && h.aiAccess === 'deny') return false;
        const st = getLinkState(key).status;
        return st === 'idle' || st === 'disconnected' || st === 'error';
      });
      if (!targets.length) return true;
      reconnectAllBusy = true;
      redrawTargetMenu();
      try {
        const results = await Promise.all(
          targets.map((key) => reviveLink(t, key, { force: true }).catch(() => null)),
        );
        const failed = targets.filter((_key, i) => !results[i]?.ok);
        if (failed.length) {
          const names = failed.map((key) => hostLabelOf(hostForKey(key)) || key).join('、');
          toast(`${names} 重连失败`, 'error');
        }
        return failed.length === 0;
      } finally {
        reconnectAllBusy = false;
        syncAfterScopeChange(t);
      }
    },
    onToggleFolderExpand: (folderName) => {
      const t = thread();
      if (!folderName) return;
      const rawGroups = groupHostsByFolder(state.hosts || [], '我的主机');
      const scopeSet = new Set(threadScope(t, state.hosts));
      const expandedSet = getExpandedFolderSet(t, rawGroups, scopeSet);
      if (expandedSet.has(folderName)) expandedSet.delete(folderName);
      else expandedSet.add(folderName);
      redrawTargetMenu();
    },
    // 目录行右侧 全连 / 全断（微调 1）：保持目录行结构稳定，按钮只在行尾。
    onDirAction: async (keys, mode) => {
      const t = thread();
      if (!t || !Array.isArray(keys) || !keys.length) return;
      const cur = threadScope(t, state.hosts);
      const next = mode === 'disconnect'
        ? cur.filter((k) => !keys.includes(k))
        : [...cur, ...keys.filter((k) => !cur.includes(k) && !hostDeniedForAi(k))];
      await applyScopeSelection(t, next);
      syncAfterScopeChange(t);
    },
    onSelectSearchResults: async (keys) => {
      const t = thread();
      if (!t || !Array.isArray(keys) || !keys.length) return;
      // B.3 #12 / L15：点「全选结果」追加当前搜索结果集（>10 条时最多取前 10 条），不清空原有选择
      const toAdd = (keys.length > 10 ? keys.slice(0, 10) : keys).filter((k) => !hostDeniedForAi(k));
      const cur = threadScope(t, state.hosts);
      const next = setGroup(cur, toAdd, true);
      await applyScopeSelection(t, next);
      syncAfterScopeChange(t);
    },
    onToggleAll: async (on) => {
      const t = thread();
      if (!t) return;
      const allKeys = (state.hosts || []).map(hostKeyOf).filter((k) => k && !hostDeniedForAi(k));
      const next = on ? allKeys : [];
      await applyScopeSelection(t, next);
      syncAfterScopeChange(t);
    },
    onClearHosts: async () => {
      const t = thread();
      if (!t) return;
      await applyScopeSelection(t, []);
      syncAfterScopeChange(t);
    },
    // 弹框打开时让已连主机的延迟读数立刻是新的（后端建连即测 + 15s 周期推送）。
    // 节流在 ai-links 里（3s 内重复开合不再打 IPC），这里只负责触发。
    onProbeLatency: () => probeConnectedLinks(),
    onClearSearch: () => {
      clearTimeout(searchTimer);
      setTargetMenuQuery('');
      renderTargetMenu(getTargetMenuData(), targetMenuHandlers());
      const input = $('#ai-scope-menu-list .ai-target-hosts-search .inp');
      if (input) input.focus();
    },
    onDone: () => {
      closeTargetMenu({ focusTrigger: true });
    },
    onSearch: (q) => {
      clearTimeout(searchTimer);
      setTargetMenuQuery(q);
      const data = getTargetMenuData();
      renderTargetMenu(data, targetMenuHandlers());
      const input = $('#ai-scope-menu-list .ai-target-hosts-search .inp');
      if (input) { input.focus(); input.setSelectionRange?.(input.value.length, input.value.length); }
    },
  };
}

const EXEC_MODE_LABELS = {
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
      if (threadBusy(thread)) return;
      const hostName = h.name || h.hostKey;
      const hostKey = h.hostKey || h.hostId || hostName;
      aiSend(`@${hostName}`, '', {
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
async function agentChat(thread, { messages, tools, scopeHosts, isMultiTurn }) {
  const bubble = renderAiMessage('assistant', '', { thread });
  markBubblePending(bubble);
  const r = await aiRequest(messages, bubble, undefined, { thread, record: false, entries: false, tools });
  clearBubbleState(bubble);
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
    recordThreadEntry(thread, {
      kind: 'thinking',
      text: thinking,
      ...(r.thinkingMs != null ? { durationMs: r.thinkingMs } : {}),
      at: Date.now(),
    });
    // 单时间线：思考立即展平成 22px 原子行，气泡里不再留旧版思考胶囊
    appendLiveThinking(thread, { text: thinking, durationMs: r.thinkingMs });
  }
  bubble.querySelector?.('.ai-thinking')?.remove?.();
  if (r?.text) {
    if (hasCalls) {
      // 中间说明不再留重型气泡：收成时间线里的轻量说明行，按时间顺序与步骤混排
      recordThreadEntry(thread, { kind: 'note', text: r.text, at: Date.now() });
      appendLiveNote(thread, r.text);
    } else {
      const entry = messageEntryOf(r.text, { role: 'assistant' });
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
      recordThreadEntry(thread, entry);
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

export async function runAgentSend(thread, binding, { content, display, md, mentions = [] }) {
  // F22：回合开始时拍下 runScope 快照，回合进行中用户在选择器里改范围不影响当前回合的白名单判定
  const runScope = snapshotRunScope(threadScope(thread, state.hosts));
  const runExecMode = threadExecMode(thread);

  const scopeEntries = [];
  const reachableEntries = [];
  const unreachableEntries = [];
  const hostIndex = new Map();
  const connectedScopeNames = [];

  // 预检补连：范围里的主机若链接池显示 disconnected/error/idle（合盖睡眠、网络切换后
  // 连接被后端回收、上次重连失败），发回合前先就地重连一次 —— 用户放进范围的主机
  // 就应该能用，而不是回一句「会话已断开」。整轮最多等 6s，超时按不可达处理。
  const needsRevive = runScope.filter((key) => {
    const h = hostForKey(key);
    if (h && h.aiAccess === 'deny') return false;
    const st = getLinkState(key).status;
    return st === 'disconnected' || st === 'error' || st === 'idle';
  });
  if (needsRevive.length) {
    await Promise.race([
      Promise.allSettled(needsRevive.map((key) => reviveLink(thread, key))),
      new Promise((resolve) => setTimeout(resolve, 6000)),
    ]);
  }

  for (const key of runScope) {
    const h = hostForKey(key) || { id: key, name: key };
    const name = hostLabelOf(h) || h.name || key;
    const errReason = hostUnreachableReason(h, key);
    const s = errReason ? null : connectedSessionForKey(key);
    const hostAddr = h.host || h.ip || '';
    const user = h.username || 'root';
    const entry = {
      hostKey: key,
      hostId: key,
      name,
      group: h.group || '我的主机',
      address: hostAddr ? `${hostAddr} · ${user}` : user,
      // 主机标签带进系统提示词(生产标签会换来更保守的操作约束)
      tags: Array.isArray(h.tags) ? h.tags.map((t) => String(t)).filter(Boolean) : [],
      // 运维备注（可选短文本）同样注入 buildHostSystemPrompt：时间窗/验证步骤是硬约束。
      opsNote: typeof h.opsNote === 'string' ? h.opsNote.trim() : '',
      unreachable: !!errReason || !s,
      errorText: errReason || (!s ? '未连接' : ''),
      session: s,
      host: h,
    };
    scopeEntries.push(entry);
    if (!entry.unreachable && s) {
      reachableEntries.push(entry);
      connectedScopeNames.push(name);
      const record = {
        hostKey: key,
        sessionId: s.sessionId,
        hostName: name,
        host: h,
        status: 'connected',
      };
      hostIndex.set(String(key).toLowerCase(), record);
      hostIndex.set(String(name).toLowerCase(), record);
      if (hostAddr) hostIndex.set(String(hostAddr).toLowerCase(), record);
    } else {
      unreachableEntries.push(entry);
    }
  }

  /// 会话在回合中途被静默重连后，hostIndex 里的记录还是旧 sessionId：
  /// 后面的回滚 / 撤销按钮拿着旧 id 只会拿到 session_gone。这里同步刷新快照。
  const syncHostIndex = (hostKey, sessionId) => {
    const key = String(hostKey || '').trim().toLowerCase();
    if (!key || !sessionId) return;
    for (const rec of hostIndex.values()) {
      if (rec && String(rec.hostKey || '').toLowerCase() === key) {
        rec.sessionId = sessionId;
        rec.status = 'connected';
      }
    }
  };

  // 作用域不再另占一行声明条：多机/单机都并入回合头第 2 行（去框），
  // 首个工具调用时再由 recordTouchedHost 把已触达主机补进 tip。
  renderAiMessage('user', display, { md, thread, mentions });

  // L19：发送前/回合启动不可达主机预检黄条
  const normalizedMentions = (Array.isArray(mentions) ? mentions : []).map((m) => ({
    hostKey: String(m?.hostKey || m?.key || '').trim(),
    label: String(m?.label || m?.name || m?.hostKey || '').trim(),
  })).filter((m) => m.hostKey || m.label);

  if (unreachableEntries.length > 0) {
    const mentionedKeys = new Set(normalizedMentions.map((m) => m.hostKey.toLowerCase()));
    const mentionedLabels = new Set(normalizedMentions.map((m) => m.label.toLowerCase()));
    const hasOnlyOtherReachableMentions = normalizedMentions.length > 0
      && !unreachableEntries.some((u) => mentionedKeys.has(u.hostKey.toLowerCase()) || mentionedLabels.has(u.name.toLowerCase()))
      && reachableEntries.length > 0;

    if (!hasOnlyOtherReachableMentions) {
      // 多台不可达时合并成 1 条黄条（禁止每台弹一条），动作也合并为「全部重连 / 移出范围」。
      const names = unreachableEntries.map((u) => u.name);
      const reasons = [...new Set(unreachableEntries.map((u) => u.errorText || '连接超时'))].join(' / ');
      const suffix = reachableEntries.length > 0
        ? '，本轮仅在其余可达主机上执行'
        : '，无法执行主机命令';
      const headText = names.length > 1
        ? `${names.length} 台主机不可达（${names.join('、')}${reasons ? `：${reasons}` : ''}）`
        : `${names[0]} 当前不可达（${reasons}）`;
      const warnNotice = createAiNoticeElement({
        kind: 'unreachable-hosts',
        level: 'warn',
        iconName: 'alert',
        text: headText + suffix,
        actions: [
          {
            label: unreachableEntries.length > 1 ? '全部重连' : '重连',
            action: 'reconnect-all',
            className: 'is-lost-primary',
            onClick: async (_e, row) => {
              const targets = unreachableEntries.slice();
              const results = await Promise.all(targets.map(async (u) => {
                const res = await reviveLink(thread, u.hostKey, { force: true }).catch(() => null);
                if (res?.ok) syncHostIndex(u.hostKey, res.sessionId);
                return res?.ok ? null : u.name;
              }));
              const failed = results.filter(Boolean);
              if (row.__label) {
                row.__label.textContent = failed.length
                  ? `仍无法连接：${failed.join('、')}`
                  : `已重连 ${targets.map((u) => u.name).join('、')}`;
              }
              row.dataset.level = failed.length ? 'warn' : 'info';
              if (!failed.length) {
                row.className = 'ai-notice';
                row.querySelector('.ai-notice-actions')?.remove();
              }
              refreshThreadUi();
              refreshAgentHostBar();
              redrawTargetMenu();
            },
          },
          {
            label: '移出范围',
            action: 'remove-scope-all',
            className: 'is-lost-ghost',
            onClick: async (_e, row) => {
              // 走 unlinkHost（引用归零才真断）而不是直接改 thread.scope：
              // 与目录勾选/仅选同一条 B-1 路径，否则连接引用与范围会脱节。
              for (const u of unreachableEntries) {
                await unlinkHost(thread, u.hostKey).catch(() => {});
              }
              const left = threadScope(thread, state.hosts);
              if (!left.length) await clearThreadLinks(thread).catch(() => {});
              thread.hostId = left[0] || null;
              const firstH = hostForKey(thread.hostId);
              thread.hostName = firstH ? hostLabelOf(firstH) : null;
              // 批量移出不可达主机同样真实缩减了范围：授权/污点清零、full 按全局默认降级并落盘。
              resetScopeGuards(thread);
              if (row.__label) row.__label.textContent = `已将 ${names.join('、')} 从本会话允许范围移除`;
              row.querySelector('.ai-notice-actions')?.remove();
              refreshThreadScopeChips(thread);
              refreshThreadUi();
              refreshAgentHostBar();
              redrawTargetMenu();
            },
          },
        ],
      });
      appendToThreadView(thread, warnNotice);
    }
  }

  // 若本轮范围内无任何可达主机，插入黄条后直接收束，不发注定失败的工具请求
  if (reachableEntries.length === 0) {
    thread.history.push({ role: 'user', content });
    thread.updatedAt = Date.now();
    trimAiHistory(thread);
    refreshThreadUi();
    return;
  }

  const primaryEntry = (() => {
    if (normalizedMentions.length === 1) {
      const m = normalizedMentions[0];
      const hit = reachableEntries.find(
        (e) => e.hostKey.toLowerCase() === m.hostKey.toLowerCase() || e.name.toLowerCase() === m.label.toLowerCase(),
      );
      if (hit) return hit;
    }
    return reachableEntries[0];
  })();
  const session = primaryEntry?.session || binding?.session;
  const isMultiTurn = runScope.length > 1;
  const allowedIds = [...new Set(reachableEntries.map((e) => e.session?.sessionId).filter(Boolean))];

  const ctrl = new AbortController();
  thread.agentRun = {
    ctrl,
    runScope,
    runExecMode,
    touchedHosts: new Set(),
    targetNoticeEl: null,
    scopeChangeNoticeEl: null,
    firstStepEl: null,
  };
  if (thread.id === state.activeThreadId) setAiBusy(true);
  refreshThreadUi();
  const isActive = () => thread.id === state.activeThreadId;
  const host = session?.host || primaryEntry?.host || {};
  const getTurnMode = () => (host.aiAccess === 'manual' ? 'manual' : (thread.agentRun?.runExecMode || threadExecMode(thread)));

  const recordTouchedHost = (hostName) => {
    if (!hostName || !thread.agentRun) return;
    thread.agentRun.touchedHosts.add(hostName);
    const names = [...thread.agentRun.touchedHosts];
    const modeLabel = EXEC_MODE_LABELS[getTurnMode()] || '手动确认';
    const totalHosts = Math.max(1, runScope.length);
    const multi = totalHosts > 1;
    const scopeInfo = {
      hosts: names,
      totalHosts,
      modeLabel,
      multi,
      text: multi ? `${totalHosts} 台主机 · ${modeLabel}` : `${names[0]} · ${modeLabel}`,
      tip: names.join('、'),
    };
    thread.agentRun.scopeInfo = scopeInfo;
    // 正常作用域并入回合头第 2 行（去框），不再插入独立带框 .ai-notice
    setTurnScope(thread, scopeInfo);
  };

  // 回合执行中链接断掉（合盖睡眠后 keepalive 到期、服务端主动踢）：先把这台从*本轮*
  // 可达集合里摘掉，后续工具调用直接判不可达，不会刷出第二、三张重复失败卡。
  // 但**绝不**动 thread.scope —— 断链不是用户取消授权；对话流里给「重连 / 移出范围」
  // 两个按钮，用户自己决定，多机其余可达主机继续排查。
  const demoteHost = (hostKey, reason) => {
    const key = String(hostKey || '').trim();
    if (!key) return;
    const rec = hostIndex.get(key.toLowerCase());
    const name = rec?.hostName || hostLabelOf(hostForKey(key)) || key;
    const idx = reachableEntries.findIndex((e) => String(e.hostKey).toLowerCase() === key.toLowerCase());
    const entry = idx >= 0 ? reachableEntries.splice(idx, 1)[0] : null;
    if (entry) {
      entry.unreachable = true;
      entry.errorText = reason || '会话已断开';
      unreachableEntries.push(entry);
      const nIdx = connectedScopeNames.indexOf(entry.name);
      if (nIdx >= 0) connectedScopeNames.splice(nIdx, 1);
      const sIdx = runScope.indexOf(entry.hostKey);
      if (sIdx >= 0) runScope.splice(sIdx, 1);
      const sid = entry.session?.sessionId;
      const aIdx = sid ? allowedIds.indexOf(sid) : -1;
      if (aIdx >= 0) allowedIds.splice(aIdx, 1);
    }
    for (const k of [...hostIndex.keys()]) {
      if (hostIndex.get(k)?.hostName === name) hostIndex.delete(k);
    }
    // 本轮可达集合变了，但 thread.scope 故意不动（断链 ≠ 用户取消授权）。
    // primary 指针若指着这台，退到范围内下一台，底栏才不会继续报一台本轮已不可达的主机。
    if (thread.hostId && String(thread.hostId).toLowerCase() === key.toLowerCase()) {
      const next = threadScope(thread, state.hosts).find((k) => k.toLowerCase() !== key.toLowerCase());
      if (next) {
        thread.hostId = next;
        const nextHost = hostForKey(next);
        if (nextHost) thread.hostName = hostLabelOf(nextHost);
      }
    }
    appendToThreadView(thread, createAiNoticeElement({
      kind: 'link-lost',
      level: 'warn',
      iconName: 'alert',
      text: `${name} 连接已断开（${reason || '会话已断开'}），已停止在本轮向它执行命令`,
      actions: [
        {
          label: '重连',
          action: 'reconnect-host',
          className: 'is-lost-primary',
          onClick: async (_e, row) => {
            const res = await reviveLink(thread, key, { force: true }).catch(() => null);
            if (res?.ok) {
              if (res?.added) resetScopeGuards(thread);
              syncHostIndex(key, res.sessionId);
              if (row.__label) row.__label.textContent = `${name} 已重新连接，可在下一条消息继续使用`;
              row.dataset.level = 'info';
              row.querySelector('.ai-notice-actions')?.remove();
            } else if (row.__label) {
              row.__label.textContent = `${name} 重连失败：${res?.error || '连接失败'}`;
            }
            refreshThreadScopeChips(thread);
            refreshThreadUi();
            refreshAgentHostBar();
            redrawTargetMenu();
          },
        },
        {
          label: '移出范围',
          action: 'remove-lost-host',
          className: 'is-lost-ghost',
          onClick: async (_e, row) => {
            await unlinkHost(thread, key).catch(() => {});
            // 移出范围 = 真实改变 thread.scope：授权/污点清零、full 档按全局默认降级、落盘。
            resetScopeGuards(thread);
            if (row.__label) row.__label.textContent = `${name} 已移出本会话主机范围`;
            row.querySelector('.ai-notice-actions')?.remove();
            refreshThreadScopeChips(thread);
            refreshThreadUi();
            refreshAgentHostBar();
            redrawTargetMenu();
          },
        },
      ],
    }));
    if (isActive()) aiStickScroll();
    refreshThreadScopeChips(thread);
    refreshThreadUi();
    refreshAgentHostBar();
    redrawTargetMenu();
  };

  // 一步只落一次（确认卡重发 / sudo 重试会让同一步多次 stepEnd）—— 由 ai.js 的
  // recordAgentToolStep 统一去重并按 step.id 记住那条 entry，edit_file 的落定摘要
  // 就地补写同一条记录（不再重复写第二条）。

  const baseAdapter = createAgentAdapter({
    // 步骤行只在多机回合前置轻量 @主机 前缀：单机每一行都画一遍主机名是纯噪音。
    hostCount: () => (isMultiTurn ? Math.max(1, scopeEntries.length) : 1),
    mount: (node) => {
      const isStep = !!node?.classList?.contains?.('ai-step');
      if (!isStep) {
        appendToThreadView(thread, node);
        return;
      }
      // 工具步骤统一进「执行中的过程视窗」：首个步骤建视窗，其余只往共享列表追加。
      // 注记（作用域声明 / 断链）要插在视窗之前，不能插进步骤列表里 —— 所以
      // firstStepEl 记的是视窗宿主节点。
      const host = mountAgentStep(thread, node);
      if (thread.agentRun && !thread.agentRun.firstStepEl) thread.agentRun.firstStepEl = host;
    },
    onGrow: () => {
      // 步骤状态变化 / 确认卡挂出或结算都会改高度与裁剪条件，重算一次视窗
      refreshLiveSteps(thread);
      if (isActive()) aiStickScroll();
    },
    isActive,
    setPending: (on, background) => {
      thread.pendingConfirm = !!on;
      if (on && background) {
        thread.unread = true;
        toast(`后台会话「${thread.title || '新对话'}」有命令等待确认`, 'info');
      }
      refreshThreadUi();
    },
    onRunAndAuto: () => {
      thread.execMode = 'auto';
      thread.autoAcked = true;
      if (thread.agentRun) thread.agentRun.runExecMode = 'auto';
      refreshAgentHostBar();
    },
    canAllow: () => !isMultiTurn && getTurnMode() === 'auto' && session?.host?.aiAccess !== 'manual',
    onAllowAlways: (allowable) => { addGrant(thread, allowable); refreshAgentHostBar(); },
    audit: (e) => api('ai:tool-audit', {
      ...e,
      sessionId: e.sessionId || session?.sessionId,
      host: e.host || primaryEntry?.name || hostLabelOf(session?.host),
    }).catch(() => {}),
    canUseSaved: () => !!(session?.host?.hasPassword || session?.host?.password),
    // 步骤卡错误行上的「重连」：走池里的建链路径（不是临时 ssh:connect），
    // 会话重新登记进 aiLinks，下一轮才能继续用。连接态只由 ai-links 维护。
    onReconnectHost: async (hostKey) => {
      const key = String(hostKey || '').trim();
      if (!key) return false;
      const revived = await reviveLink(thread, key, { force: true }).catch(() => null);
      const ok = !!revived?.ok;
      if (ok) {
        // 步骤卡重连同样可能把一台 error 主机首次带进范围 → 走同一道安全复位。
        if (revived?.added) resetScopeGuards(thread);
        syncHostIndex(key, revived.sessionId);
      }
      refreshThreadUi();
      refreshAgentHostBar();
      redrawTargetMenu();
      return ok;
    },
    // edit_file 落定态的「撤销修改」：回滚 IPC 与工具调用共用同一轮 runScope / 会话白名单。
    // 回滚成功后补一条 thread.entries，切回历史会话仍能看到「已回滚」而不是一条悬空的写入。
    // 会话可能在写入后被静默重连（拿到新 sessionId）：每次都重新解析，并像 execTool 一样
    // 在 session_gone 时强制重连重试一次，否则「撤销修改」在真实环境里会直接失败。
    onRollbackEdit: async ({ step, written }) => {
      const wantedHost = step?.hostName || step?.args?.host;
      const target = resolveExecSession({ args: { host: wantedHost } });
      if (target.error) return { status: 'error', message: target.error };
      const rollback = async (sessionId) => {
        if (sessionId && !allowedIds.includes(sessionId)) allowedIds.push(sessionId);
        return api('ai:rollback-edit', {
          sessionId,
          hostKey: target.hostKey,
          path: written.path,
          writtenSha: written.writtenSha,
          runScope,
          linkedSessions: allowedIds,
        });
      };
      let res = null;
      try {
        res = await rollback(target.sessionId);
        if (res && (res.code === 'session_gone' || res.code === 'host_not_linked')) {
          const revived = await reviveLink(thread, target.hostKey, { force: true }).catch(() => null);
          if (revived?.ok && revived.sessionId) {
            syncHostIndex(target.hostKey, revived.sessionId);
            res = await rollback(revived.sessionId);
          }
        }
      } catch (e) {
        return { status: 'error', message: e?.message || String(e) };
      }
      if (res?.status === 'done') {
        recordThreadEntry(thread, {
          kind: 'tool',
          name: 'edit_file',
          command: `回滚 ${written.path}`,
          text: `已恢复 ${written.path} 的原文件与权限（SHA256 ${String(res.restoredSha || '').slice(0, 12)}…）`,
        });
        refreshThreadUi();
      }
      return res;
    },
  });

  const resolveExecSession = (req) => {
    const wanted = String(req.args?.host || '').trim();
    if (wanted) {
      const cleanWanted = wanted.replace(/^@/, '').trim();
      const check = validateToolHost({
        runScope,
        requested: cleanWanted,
        hosts: state.hosts,
      });
      const link = hostIndex.get(cleanWanted.toLowerCase())
        || (check.ok && check.hostKey ? hostIndex.get(String(check.hostKey).toLowerCase()) : null);
      if (!check.ok && !link) {
        return {
          code: 'out_of_scope',
          error: `越界拒绝：主机「${cleanWanted}」不在本会话允许范围（${connectedScopeNames.join('、') || '无'}）内，已拒绝连接与执行。`,
        };
      }
      if (!link || link.status !== 'connected') {
        const unreach = unreachableEntries.find(
          (u) => u.hostKey.toLowerCase() === cleanWanted.toLowerCase() || u.name.toLowerCase() === cleanWanted.toLowerCase(),
        );
        if (unreach) {
          return {
            code: 'host_unreachable',
            error: `主机「${unreach.name}」当前不可达（${unreach.errorText || '连接超时'}）。当前可用主机：${connectedScopeNames.join('、') || '（无）'}`,
          };
        }
        return {
          code: 'out_of_scope',
          error: `越界拒绝：主机「${cleanWanted}」不在本会话允许范围（${connectedScopeNames.join('、') || '无'}）内，已拒绝连接与执行。`,
        };
      }
      // hostIndex 是回合开始时的快照：会话中途被静默重连后它记的还是旧 sessionId。
      // 优先用实时链接里的当前会话，快照只作兜底（回滚/撤销按钮同样走这里）。
      const live = connectedSessionForKey(link.hostKey);
      const sessionId = live?.sessionId || link.sessionId;
      if (live?.sessionId) syncHostIndex(link.hostKey, live.sessionId);
      return {
        sessionId,
        hostKey: link.hostKey,
        hostName: link.hostName,
      };
    }
    return {
      sessionId: primaryEntry?.session?.sessionId || req.sessionId,
      hostKey: primaryEntry?.hostKey || '',
      hostName: primaryEntry?.name || hostLabelOf(host) || '',
    };
  };

  const turnToken = beginAiTurn(thread);
  // 回合一开始就在第 2 行挂上作用域（主机数 + 执行模式），不再等首个工具调用才出现。
  {
    const names = runScope.map((k) => hostLabelOf(hostForKey(k)) || k);
    const totalHosts = Math.max(1, runScope.length);
    const modeLabel = EXEC_MODE_LABELS[runExecMode] || '手动确认';
    const multi = totalHosts > 1;
    const initialScope = {
      hosts: names,
      totalHosts,
      modeLabel,
      multi,
      text: multi ? `${totalHosts} 台主机 · ${modeLabel}` : `${names[0] || hostLabelOf(host) || '本机'} · ${modeLabel}`,
      tip: names.join('、'),
    };
    thread.agentRun.scopeInfo = initialScope;
    setTurnScope(thread, initialScope);
  }

  try {
    await runAgentTurn({
      thread,
      userMessage: content,
      systemPrompt: buildHostSystemPrompt({
        hostName: primaryEntry?.name || hostLabelOf(host),
        user: host.username,
        isRoot: host.username === 'root',
        os: thread.hostOs,
        cwd: session?.remoteCwd,
        execMode: getTurnMode(),
        linkedHosts: isMultiTurn ? connectedScopeNames : null,
        scopeHosts: scopeEntries,
        mentions: normalizedMentions,
      }),
      tools: isMultiTurn ? AI_AGENT_TOOLS_MULTI : AI_AGENT_TOOLS,
      sessionId: session?.sessionId,
      scopeHosts: reachableEntries,
      getMode: getTurnMode,
      chat: (req) => agentChat(thread, { ...req, scopeHosts: reachableEntries, isMultiTurn }),
      execTool: async (req) => {
        const target = resolveExecSession(req);
        if (target.error) {
          return {
            status: 'error',
            code: target.code || 'out_of_scope',
            message: target.error,
          };
        }
        // F18 / L2：首个有效 hostKey 工具调用发生时，由 UI 强制插入目标声明条
        recordTouchedHost(target.hostName);
        const policy = req.tool === 'exec'
          ? {
            allow: !isMultiTurn && req.mode !== 'manual'
              ? (thread.allowlist || []).map(({ rule, key }) => ({ rule, key }))
              : [],
            tainted: isMultiTurn ? [] : (thread.taint || []),
          }
          : {};
        const send = (sessionId) => api('ai:tool-exec', {
          ...req,
          ...policy,
          sessionId,
          hostKey: target.hostKey,
          runScope,
          linkedSessions: allowedIds,
        });
        const GONE = new Set(['session_gone', 'host_not_linked']);
        let res = await send(target.sessionId);
        if (res && GONE.has(res.code)) {
          // 回合开始时还是活的，执行到这一步会话已经没了：先静默重连一次再重放这条命令，
          // 重连也接不上才把这台主机请出本轮（不然模型会拿到同一句错误反复重试）。
          const revived = await reviveLink(thread, target.hostKey, { force: true }).catch(() => null);
          if (revived?.ok && revived.sessionId && revived.sessionId !== target.sessionId) {
            target.sessionId = revived.sessionId;
            if (!allowedIds.includes(revived.sessionId)) allowedIds.push(revived.sessionId);
            // hostIndex 快照也要跟着换：否则「撤销修改」/后续调用的会话解析还指着旧 id。
            syncHostIndex(target.hostKey, revived.sessionId);
            res = await send(revived.sessionId);
          }
          if (res && GONE.has(res.code)) demoteHost(target.hostKey, res.message);
        }
        if (res && typeof res === 'object') {
          if (!res.host && target.hostName) res.host = target.hostName;
          if (!res.hostKey && target.hostKey) res.hostKey = target.hostKey;
        }
        if (req.tool === 'host_info' && res?.meta?.os && !isMultiTurn) thread.hostOs = res.meta.os;
        if (!isMultiTurn && Array.isArray(res?.downloads) && res.downloads.length) addTaint(thread, res.downloads);
        return res;
      },
      cancelTool: (toolRunId) => api('ai:tool-cancel', { toolRunId }),
      readTerminal: (lines) => {
        const targetKey = primaryEntry?.hostKey || '';
        const target = terminalForHost(targetKey);
        if (!target) {
          return `主机「${primaryEntry?.name || targetKey || '当前主机'}」没有打开终端标签，读不到屏幕内容。`
            + '可以打开该主机的终端后重试，或改用 exec 直接查看日志/命令输出。';
        }
        return readTerminalLines(target, lines);
      },
      // edit_file 写入成功后把落定摘要并进同一条 tool entry（双轨持久化，切回历史仍可见）。
      onEditWritten: ({ step, res }) => {
        recordAgentEditWritten(thread, step, res);
      },
      adapter: {
        ...baseAdapter,
        stepStart: (step) => {
          if (step && !step.hostName && !step.args?.host && primaryEntry?.name) {
            step.hostName = primaryEntry.name;
            step.hostKey = primaryEntry.hostKey;
          }
          baseAdapter.stepStart(step);
        },
        // 工具步骤的落盘结构（历史回放与流式折叠区同构）：
        // 退出码 / 耗时 / 输出都进 entries，旧记录缺这些字段时回放那头优雅回退。
        stepEnd: (step, res) => {
          baseAdapter.stepEnd(step, res);
          recordAgentToolStep(thread, step, res);
        },
        onOutOfScope: ({ args, count, max }) => {
          const wantedHost = String(args?.host || '').replace(/^@/, '').trim() || '未知主机';
          if (count >= max) {
            const abortNotice = createAiNoticeElement({
              kind: 'oob-abort',
              level: 'danger',
              iconName: 'alert',
              text: `模型连续 ${count} 次尝试操作范围外主机（@${wantedHost}），已自动中止本轮执行`,
            });
            appendToThreadView(thread, abortNotice);
          } else {
            const warnNotice = createAiNoticeElement({
              kind: 'oob-warn',
              level: 'warn',
              iconName: 'alert',
              text: `已拦截范围外主机请求 @${wantedHost}（不在本轮允许范围：${connectedScopeNames.join('、') || '无'}）`,
            });
            appendToThreadView(thread, warnNotice);
          }
          if (isActive()) aiStickScroll();
        },
        onToolsUnsupported: () => toast('当前模型不支持工具调用，本次改为普通对话', 'info'),
      },
      signal: ctrl.signal,
      sudoCache,
      // B-4：sudo 缓存按目标主机会话隔离；这里给出「主机名 → 该主机会话」的解析。
      sessionIdForHost: (hostName) => {
        const wanted = String(hostName || '').replace(/^@/, '').trim().toLowerCase();
        if (!wanted) return primaryEntry?.session?.sessionId || session?.sessionId || null;
        return hostIndex.get(wanted)?.sessionId || null;
      },
      uuid: () => crypto.randomUUID(),
    });
  } finally {
    endAiTurn(thread, turnToken);
    thread.agentRun = null;
    thread.pendingConfirm = false;
    thread.updatedAt = Date.now();
    trimAiHistory(thread);
    if (thread.id === state.activeThreadId) setAiBusy(false);
    else thread.unread = true;
    refreshThreadUi();
  }
}

/// 会话断开时清掉该会话记住的 sudo 密码。
export function forgetSudoPassword(sessionId) {
  sudoCache.delete(sessionId);
}
