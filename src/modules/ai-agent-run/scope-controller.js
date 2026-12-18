// 工具能力、作用域会话解析、授权与污点、主机条与目录树交互处理器。
import { $, api, askConfirm, state, toast } from '../core.js';
import { hostMatchesQuery } from '../../shared/ai-host-search.js';
import {
  clearTargetGrants, defaultExecModeOf, groupHostsByFolder, hostKeyOf, hostLabelOf,
  isModelToolsCapable, resolveAiTarget, scopeChangeExecMode, setGroup, setThreadScope,
  threadExecMode, threadScope, toolSupportKey,
} from '../../shared/ai-target-state.js';
import {
  closeTargetMenu, createAiNoticeElement, renderTargetMenu, updateModePicker, updateTargetBar,
} from '../ai-agent-ui.js';
import {
  getComposerChips, getComposerText, refreshComposerChipsScope, removeOutChips,
} from '../ai-composer.js';
import {
  beginThreadScopeChange, clearThreadLinks, connectedAiHostKeys, getLinkState,
  isThreadScopeTokenCurrent, linkHost, linkHosts, linksForThread, probeConnectedLinks,
  reviveLink, threadAlive, unlinkHost,
} from '../ai-links.js';
import { bridge } from './bridge.js';
import { makeReconnect } from './reconnect.js';
import { agentBinding, hostForKey, primarySessionFor } from './sessions.js';
export const sudoCache = new Map();
function currentToolSupportKey() {
  return toolSupportKey(state.settings?.ai);
}
export function modelToolsCapable() {
  return isModelToolsCapable(state.settings?.ai);
}
export async function markToolsUnsupported() {
  const ai = state.settings?.ai;
  if (!ai) return;
  ai.toolSupport = { ...(ai.toolSupport || {}), [currentToolSupportKey()]: false };
  try { await api('settings:save', { ai: { toolSupport: ai.toolSupport } }); } catch { /* 下次请求会再探测一次 */ }
  refreshAgentHostBar();
}
/// 撤销线程上的全部授权：自动模式确认、会话授权列表、下载污点。
export function resetThreadGrants(thread) {
  clearTargetGrants(thread);
}
const TAINT_LIMIT = 200;
export function addTaint(thread, paths) {
  const merged = [...new Set([...(thread.taint || []), ...paths])];
  thread.taint = merged.slice(-TAINT_LIMIT);
}
/// 授权条目来自后端 allowable（数组：一条命令可能同时要授权下载与修改文件）。
export function addGrant(thread, allowable) {
  const list = thread.allowlist || (thread.allowlist = []);
  for (const a of Array.isArray(allowable) ? allowable : [allowable]) {
    for (const key of a?.keys || []) {
      if (!list.some((g) => g.rule === a.rule && g.key === key)) {
        list.push({ rule: a.rule, key, label: a.label });
      }
    }
  }
}
// 能否让本次发送走工具循环：scope 非空、模型支持工具、且范围内至少有一台未禁止 AI 访问。 若范围内仅包含不可达主机（如 mq-worker-04），也进入 runAgentSend 以便触发发送前不可达黄条预检（L19）。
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
// 切换执行模式：切回 manual 无确认，manual→auto 首次弹一次性确认（每线程一次）， 切 full 每次都要确认 —— 托管档不再有任何确认卡兜底。 注意（F18）：范围 ≥ 2 台时绝不禁用完全托管。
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
// 同步输入框内已插入的 `.ai-chip` 与当前会话 `scope` 的一致性（F13 / A4）： 如有被移出范围的 chip，将其置为 `data-out="true"`，展示 `#ai-chip-warn` 阻塞提示条并禁用发送按钮。
export function syncComposerScopeCheck() {
  const thread = bridge.activeAiThread();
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
  if (sendBtn && !state.aiReq && !bridge.threadBusy(thread) && !secretMode) {
    // 空草稿也不给可点的蓝圆（T3 Code 的圆形钮空态就是禁用态）：纯 @主机 chip 也算有内容，因为它本身就是一条可发的指令上下文。
    const input = $('#ai-input');
    const hasDraft = String(getComposerText(input) || '').trim().length > 0
      || getComposerChips(input).length > 0;
    sendBtn.disabled = outCount > 0 || !hasDraft;
  }
  return outCount;
}
/// 获取当前会话 `scope` 内的主机列表（供 `@` 候选浮层 `#ai-mention-pop` 使用，F9）。
export function getScopeMentionHosts() {
  const thread = bridge.activeAiThread();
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
// 将输入框内所有 `data-out="true"` 的失效 chip 重新加回当前会话 `thread.scope`（A4「加回范围」按钮）。 扩权必须走 applyScopeSelection（linkHosts + 授权复位 + 禁止 AI 主机拦截）， 直接改 thread.scope 会让「禁止 AI」的主机经由一条失效 chip 绕回允许范围。
export async function restoreOutChipsToScope() {
  const thread = bridge.activeAiThread();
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
  bridge.scheduleThreadPersist(thread);
  bridge.refreshThreadUi();
  refreshAgentHostBar();
  redrawTargetMenu();
}
/// 一键移除输入框内所有 `data-out="true"` 的失效 chip（A4「移除引用」按钮）。
export function removeOutChipsFromComposer() {
  removeOutChips();
  syncComposerScopeCheck();
}
export function refreshAgentHostBar() {
  const thread = bridge.activeAiThread();
  if (!thread) {
    updateModePicker(null);
    updateTargetBar(null);
    return;
  }
  const view = resolveAiTarget({
    thread,
    hosts: state.hosts,
    settings: state.settings,
    busy: bridge.threadBusy(thread),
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
// 展示态归一化：scope 里有主机但连接池还没有条目（status=idle，典型是重启后 加载历史对话）时，底栏 / 胶囊 / 目录行一律按 disconnected 展示（deny 主机除外）。 底栏 resolveAiTarget 与选择器 getTargetMenuData 读同一份归一化结果，三处状态才对齐。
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
    // 还没选任何主机（或所选主机的目录都不在列表里）时全部展开： 打开选择器就该看得到可勾的主机，而不是一排折叠目录。
    if (!initial.size) for (const g of groups) initial.add(g.name);
    expandedFoldersByThread.set(tid, initial);
  }
  return expandedFoldersByThread.get(tid);
}
export function resetExpandedFoldersForMenu() {
  lastDefaultedThreadId = null;
}
export function getTargetMenuData() {
  const thread = bridge.activeAiThread();
  const isBusy = bridge.threadBusy(thread);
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
  // 行数据全部来自 AI 连接池（getLinkState）：同一台主机在弹框任何位置 读到的都是同一条链接，不再有「终端会话说连上、链接池说没连」的分裂。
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
      // 全连/全断按「非 deny 主机」算：禁止 AI 的主机永远连不上，不能让它把 目录永久钉死在「全连」。deny 全目录时也不渲染动作钮（pickable 为 0）。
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
/// 把「目标范围」落到实处：新增主机走 linkHosts（建连+占引用），移除走 unlinkHost，清空走 clearThreadLinks。
export async function applyScopeSelection(thread, nextScope, { token = null } = {}) {
  const cur = threadScope(thread, state.hosts);
  const next = (Array.isArray(nextScope) ? nextScope.filter(Boolean) : []).filter((k) => !hostDeniedForAi(k));
  const nextSet = new Set(next);
  const toAdd = next.filter((k) => !cur.includes(k));
  const toRemove = cur.filter((k) => !nextSet.has(k));
  // 范围替换推进代次作废旧建链意图；单选连续切换由调用方传入更早 token，旧选择不得覆盖新选择。
  const myToken = token == null ? beginThreadScopeChange(thread) : token;
  const stillCurrent = () => isThreadScopeTokenCurrent(thread, myToken) && threadAlive(thread);
  if (!stillCurrent()) return;
  if (toAdd.length) {
    const results = await linkHosts(thread, toAdd).catch(() => []);
    if (!stillCurrent()) return;
    const failed = (results || []).filter((r) => r && r.ok === false && !r.cancelled);
    if (failed.length) {
      const names = failed.map((f) => hostLabelOf(hostForKey(f.hostId)) || f.hostId).join('、');
      toast(`${names} 连接失败，未加入范围`, 'error');
    }
  }
  for (const key of toRemove) {
    if (!stillCurrent()) return;
    await unlinkHost(thread, key).catch(() => {});
  }
  if (!stillCurrent()) return;
  // 真实范围变化（增/删/清空）必须执行原有授权复位；必须排在 clearThreadLinks 之前（它会推进代次）。
  if (toAdd.length || toRemove.length) resetScopeGuards(thread);
  if (!next.length) await clearThreadLinks(thread).catch(() => {});
  if (!stillCurrent()) return;
  setThreadScope(thread, threadScope(thread, state.hosts), state.hosts, defaultExecModeOf(state.settings));
}
export function resetScopeGuards(thread) {
  if (!thread) return;
  clearTargetGrants(thread);
  thread.execMode = scopeChangeExecMode(thread.execMode, defaultExecModeOf(state.settings));
  thread.sendBlocked = null;
  bridge.scheduleThreadPersist(thread);
}
export function targetMenuHandlers() {
  const thread = () => bridge.activeAiThread();
  let searchTimer = null;
  const syncAfterScopeChange = (t, focusOpts) => {
    t.hostId = t.scope[0] || null;
    const firstHost = (state.hosts || []).find((h) => hostKeyOf(h) === t.hostId);
    t.hostName = firstHost ? hostLabelOf(firstHost) : null;
    if (!t.scope.length) clearThreadLinks(t);
    if (bridge.threadBusy(t) && t.agentRun) {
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
        bridge.appendToThreadView(t, noticeEl);
      }
    }
    bridge.refreshThreadScopeChips(t);
    bridge.refreshThreadUi();
    refreshAgentHostBar();
    redrawTargetMenu(focusOpts);
  };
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
      if (!res.reused) resetScopeGuards(t);
      syncAfterScopeChange(t, { focusHostId: hostKey });
      return true;
    }
    const reason = String(res?.error || '连接失败').trim() || '连接失败';
    redrawTargetMenu({ focusHostId: hostKey });
    toast(`${name} 连接失败：${reason}`, 'error');
    return false;
  };
  const reconnectOne = makeReconnect({
    threadScope, state, linkHost, reviveLink, resetScopeGuards,
    syncAfterScopeChange, redrawTargetMenu, toast, hostLabelOf, hostForKey,
  });
  return {
    onConnectHost: async (hostKey) => {
      const t = thread();
      if (!t || !hostKey) return false;
      const cur = threadScope(t, state.hosts);
      if (cur.includes(hostKey)) return reconnectOne(t, hostKey);
      return connectOne(t, hostKey);
    },
    onDisconnectHost: async (hostKey) => {
      const t = thread();
      if (!t || !hostKey) return;
      const cur = threadScope(t, state.hosts);
      if (!cur.includes(hostKey)) return;
      await unlinkHost(t, hostKey);
      resetScopeGuards(t);
      syncAfterScopeChange(t, { focusHostId: hostKey });
    },
    onSelectOnlyHost: async (hostKey) => {
      const t = thread();
      if (!t || !hostKey) return;
      if (hostDeniedForAi(hostKey)) {
        const host = hostForKey(hostKey);
        toast(`${host ? hostLabelOf(host) : hostKey} 已禁止 AI 访问，未加入范围`, 'warn');
        return;
      }
      // 单选连续切换：第一次 await 前取得代次并撤销上一选遗留意图，旧选择返回后不得覆盖新选择。
      const token = beginThreadScopeChange(t);
      const stillCurrent = () => isThreadScopeTokenCurrent(t, token) && threadAlive(t);
      const ok = await connectOne(t, hostKey);
      if (!ok || !stillCurrent()) return;
      await applyScopeSelection(t, [hostKey], { token });
      if (!stillCurrent()) return;
      syncAfterScopeChange(t);
      closeTargetMenu({ focusTrigger: true });
      bridge.focusAiInput();
    },
    onReconnectHost: async (hostKey) => {
      const t = thread();
      if (!t || !hostKey) return false;
      return reconnectOne(t, hostKey);
    },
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
export function forgetSudoPassword(sessionId) {
  sudoCache.delete(sessionId);
}
