// 终端域子模块:split
import { $, activeTab, state, toast } from '../core.js';
import { paneMinSize, planGrid } from '../terminal-layout.js';
import { createFilePaneState, initFilePane, syncFilePaneTerminalEntry } from '../sftp.js';
import { connectRdpPane, createRdpPaneState, rdpPanesIn } from '../rdp.js';
import { connectVncPane, createVncPaneState, vncPanesIn } from '../vnc.js';
import { hub } from './hub.js';

// Splitting clones the connected source descriptor (saved or temporary), never a picker.
export function splitActive(dir) {
  const tab = activeTab();
  const source = state.sessions.get(state.activeId);
  if (!tab || !source || source.tabId !== tab.id || source.status !== 'connected') {
    return toast('请先连接当前窗格再分屏', 'error');
  }
  const cap = hub.maxPaneCapacity();
  if (tab.panes.size + 1 > cap) return toast(`当前窗口最多容纳 ${cap} 个分屏窗格`, 'error');
  const session = hub.createSession({ ...source.host }, null, tab.id, dir);
  session.connection = { ...source.connection, host: source.connection?.host ? { ...source.connection.host } : undefined };
  return hub.runSessionConnection(session);
}

/// 纯文件分屏标签「打开终端」:为当前标签主机重新开一个终端窗格。
/// 复用标签里保活的后台 SSH 会话的主机/连接描述;新终端连上后关掉旧 headless
/// 会话,避免同一主机留下两条 SSH 连接。连接失败则保留旧会话继续供文件分屏使用。
export async function openTerminalPane(tabId) {
  const tab = tabId ? state.tabs.get(tabId) : activeTab();
  if (!tab) return null;
  const existing = [...tab.panes.values()].find((p) => p.kind !== 'file' && !hub.isDesktopKind(p.kind));
  if (existing) {
    if (existing.sessionId) hub.activateSession(existing.sessionId, { focus: true });
    else hub.activatePane(tab.id, existing.id, true);
    return state.sessions.get(existing.sessionId) || null;
  }
  const keep = state.sessions.get(tab.sessionId)
    || [...state.sessions.values()].find((s) => s.tabId === tab.id && s.status === 'connected')
    || [...state.sessions.values()].find((s) => s.tabId === tab.id);
  if (!keep) return toast('当前标签没有可复用的主机连接', 'error');
  const cap = hub.maxPaneCapacity();
  if (tab.panes.size + 1 > cap) return toast(`当前窗口最多容纳 ${cap} 个分屏窗格`, 'error');
  const session = hub.createSession({ ...keep.host }, null, tab.id, keep.lastFileDir || keep.remoteCwd || undefined);
  if (!session) return null;
  if (keep.connection) session.connection = { ...keep.connection, host: keep.connection.host ? { ...keep.connection.host } : undefined };
  const connected = await hub.runSessionConnection(session);
  if (connected && keep !== session && keep.headless && state.sessions.get(keep.sessionId) === keep) {
    hub.closeSessionNow(keep.sessionId);
  }
  return session;
}

/// 新增文件分屏:文件管理是标签内的分屏之一,与「新增分屏」(终端)完全对称。
/// 前置(标签内有已连接会话)、容量、布局(活动分屏右侧分割 + 自动整理)同规则;
/// 不创建会话 —— 传输通道在每次操作提交时解析(见 sftp.js paneSession)。
/// 能否在该标签新增文件分屏:可以返回 '',不能返回原因。⋯ 菜单、标签右键与
/// addFilePane 共用这一个判定,入口的可用状态与执行时的拦截不会各说各的。
export function filePaneBlocker(tabId) {
  const tab = tabId ? state.tabs.get(tabId) : activeTab();
  if (!tab) return '没有打开的标签';
  if (![...state.sessions.values()].some((s) => s.tabId === tab.id && s.status === 'connected')) return '先连接当前标签的主机';
  const cap = hub.maxPaneCapacity();
  if (tab.panes.size + 1 > cap) return `当前窗口最多容纳 ${cap} 个分屏窗格`;
  return '';
}

/// anchorPaneId:窗格工具条传入的显式落点(在该窗格右侧切出);缺省按焦点推断。
export function addFilePane(tabId, anchorPaneId) {
  const blocker = filePaneBlocker(tabId);
  if (blocker) return toast(blocker, 'error');
  const tab = tabId ? state.tabs.get(tabId) : activeTab();
  const paneId = hub.newPaneId();
  const pane = { id: paneId, kind: 'file', ...createFilePaneState() };
  pane.el = hub.makePaneEl(paneId, tab.id, 'file', pane);
  tab.panes.set(paneId, pane);
  syncFilePaneTerminalEntry(pane);
  if (!tab.layout) {
    tab.layout = hub.leaf(paneId);
  } else {
    // 落点:焦点窗格 > 标签主会话窗格 > 首个窗格;在锚点右侧一刀切出
    const anchor = (anchorPaneId && tab.panes.has(anchorPaneId)) ? anchorPaneId
      : (tab.activePaneId && tab.panes.get(tab.activePaneId)) ? tab.activePaneId
      : state.sessions.get(tab.sessionId)?.paneId
      || state.sessions.get(state.activeId)?.paneId
      || hub.firstLeafPaneId(tab.layout);
    const path = hub.findLeafPath(tab.layout, anchor) || [];
    const split = (node) => ({ type: 'h', ratio: 0.62, a: node, b: hub.leaf(paneId) });
    if (!path.length) tab.layout = split(tab.layout);
    else {
      const parent = hub.nodeAt(tab.layout, path.slice(0, -1));
      const key = path.at(-1);
      parent[key] = split(parent[key]);
    }
  }
  // 与终端分屏一致:新增后重排为均衡网格(内部已 renderLayout)
  if (tab.panes.size > 1) reflowIfSplitting(undefined, tab);
  else hub.renderLayout();
  hub.activateFilePane(tab.id, paneId);
  initFilePane(pane).catch(() => {});
  hub.notifyTerminalStateChange();
  return pane;
}

/// 新建一个远程桌面窗格(RDP / VNC)。与文件分屏对称:落点、容量、自动整理规则相同;
/// 区别是它自己持有一条后端远程桌面会话(不是借用标签内的 SSH 连接)。
export function addDesktopPane(kind, host, tabId, anchorPaneId) {
  const tab = tabId ? state.tabs.get(tabId) : activeTab();
  if (!tab) return toast('没有打开的标签', 'error');
  const peers = hub.desktopPanesIn(tab).filter((p) => p.kind === kind);
  const source = host || peers[0]?.host;
  if (!source) return toast('找不到远程桌面主机', 'error');
  const cap = hub.maxPaneCapacity();
  if (tab.panes.size + 1 > cap) return toast(`当前窗口最多容纳 ${cap} 个分屏窗格`, 'error');
  const paneId = hub.newPaneId();
  const pane = { id: paneId, ...(kind === 'vnc' ? createVncPaneState(source) : createRdpPaneState(source)) };
  pane.onClose = () => closeActivePane(paneId, tab.id);
  pane.el = hub.makePaneEl(paneId, tab.id, kind, pane);
  tab.panes.set(paneId, pane);
  if (!tab.layout) {
    tab.layout = hub.leaf(paneId);
  } else {
    const anchor = (anchorPaneId && tab.panes.has(anchorPaneId)) ? anchorPaneId
      : tab.activePaneId && tab.panes.has(tab.activePaneId) ? tab.activePaneId
      : hub.firstLeafPaneId(tab.layout);
    const path = hub.findLeafPath(tab.layout, anchor) || [];
    const split = (node) => ({ type: 'h', ratio: 0.62, a: node, b: hub.leaf(paneId) });
    if (!path.length) tab.layout = split(tab.layout);
    else {
      const parent = hub.nodeAt(tab.layout, path.slice(0, -1));
      const key = path.at(-1);
      parent[key] = split(parent[key]);
    }
  }
  if (tab.panes.size > 1) reflowIfSplitting(undefined, tab);
  else hub.renderLayout();
  hub.activatePane(tab.id, paneId, true);
  if (kind === 'vnc') connectVncPane(pane); else connectRdpPane(pane);
  hub.notifyTerminalStateChange();
  return pane;
}

/// RDP 分屏入口:沿用旧签名,内部走通用桌面窗格落点。
export function addRdpPane(host, tabId, anchorPaneId) {
  return addDesktopPane('rdp', host, tabId, anchorPaneId);
}

/// VNC(macOS 屏幕共享)分屏入口。
export function addVncPane(host, tabId, anchorPaneId) {
  return addDesktopPane('vnc', host, tabId, anchorPaneId);
}

/// 打开一台远程桌面主机:复用空白标签(与 SSH 默认行为一致),否则新建标签。
function openDesktopHost(kind, host, opts = {}) {
  if (!host) return null;
  const panesOf = (tab) => hub.desktopPanesIn(tab).filter((p) => p.kind === kind);
  if (opts.reuseExisting) {
    for (const tab of state.tabs.values()) {
      const pane = panesOf(tab).find((p) => p.host?.id === host.id);
      if (pane) { hub.activateTab(tab.id); return pane; }
    }
  }
  let tab = activeTab();
  let paneId = null;
  if (tab && tab.panes.size === 1 && !tab.sessionId) {
    const only = [...tab.panes.values()][0];
    if (only && !only.sessionId && only.kind !== 'file' && !hub.isDesktopKind(only.kind)) {
      tab.panes.clear();
      tab.activePaneId = null;
      only.el?.remove?.();
      paneId = hub.newPaneId();
      tab.layout = hub.leaf(paneId);
    }
  }
  if (!paneId) {
    tab = hub.createTab();
    paneId = hub.newPaneId();
    tab.layout = hub.leaf(paneId);
  }
  const pane = { id: paneId, ...(kind === 'vnc' ? createVncPaneState(host) : createRdpPaneState(host)) };
  pane.onClose = () => closeActivePane(paneId, tab.id);
  pane.el = hub.makePaneEl(paneId, tab.id, kind, pane);
  tab.panes.set(paneId, pane);
  hub.setActiveTabId(tab.id);
  hub.renderLayout();
  hub.activatePane(tab.id, paneId, true);
  hub.updateWelcome();
  if (kind === 'vnc') connectVncPane(pane); else connectRdpPane(pane);
  hub.notifyTerminalStateChange();
  return pane;
}

/// 打开一台 RDP 主机。
export function openRdpHost(host, opts = {}) {
  return openDesktopHost('rdp', host, opts);
}

/// 打开一台 VNC(macOS 屏幕共享)主机。
export function openVncHost(host, opts = {}) {
  return openDesktopHost('vnc', host, opts);
}

/// 该标签能否新增一个远程桌面窗格:能返回 '',不能返回原因。
/// 入口(命令 / 菜单)与执行共用同一判定,可用状态与拦截不会各说各话。
export function desktopPaneBlocker(tabId, kind = 'rdp') {
  const tab = tabId ? state.tabs.get(tabId) : activeTab();
  if (!tab) return '没有打开的标签';
  const peers = kind === 'vnc' ? vncPanesIn(tab) : rdpPanesIn(tab);
  if (!peers.length) return '该标签没有远程桌面';
  const cap = hub.maxPaneCapacity();
  if (tab.panes.size + 1 > cap) return `当前窗口最多容纳 ${cap} 个分屏窗格`;
  return '';
}

export function rdpPaneBlocker(tabId) {
  return desktopPaneBlocker(tabId, 'rdp');
}

export function vncPaneBlocker(tabId) {
  return desktopPaneBlocker(tabId, 'vnc');
}

export function reflowIfSplitting(dir, tab = activeTab()) {
  if (!tab || !tab.layout) return false;
  const ids = hub.paneIdsInOrder(tab);
  const { width, height } = hub.layoutDimensions(tab);
  // 按窗格类型取最小尺寸(终端 320×180 / 文件 300×220),混排时规划器据此分配
  tab.layout = planGrid(ids, width, height, dir, { minimum: (id) => paneMinSize(tab.panes.get(id)) }).layout;
  tab.zoomPaneId = null;
  if (tab.id === state.activeTabId || state.workspace?.mode === 'tiled') hub.renderLayout();
  return ids.length > 1;
}

/// 关闭当前活动窗格(窗格内会话一并关闭;空窗格直接摘除)。
/// targetPaneId:窗格右上角 ✕ 传入的显式目标 —— 点哪个格子就关哪个格子;
/// 菜单/⌘W 不传,关闭焦点窗格。
export function closeActivePane(targetPaneId, tabId) {
  const tab = targetPaneId ? hub.paneOwner(targetPaneId, tabId) : (tabId ? state.tabs.get(tabId) : activeTab());
  if (!tab || !tab.layout) return toast('当前没有可分屏的窗格', 'error');
  // An invalid explicit owner/target must never fall back to the active tab.
  if (targetPaneId && !tab.panes.has(targetPaneId)) return;
  if (hub.leafCount(tab.layout) <= 1) return hub.closeTab(tab.id);
  const paneId = targetPaneId || hub.pickPaneToClose(tab);
  const pane = paneId ? tab.panes.get(paneId) : null;
  if (!pane) return toast('找不到当前窗格', 'error');
  // 有会话的窗格走 closeSession:它会断开连接、释放终端并从布局树摘除
  // (桌面窗格同样有 sessionId 但不在 state.sessions 里,必须走 disposeDesktopPane)
  if (pane.sessionId && !hub.isDesktopKind(pane.kind)) { hub.closeSession(pane.sessionId); return; }
  // RDP/VNC 桌面 / 文件分屏:先回收自己的资源(后端会话、观察者),再从布局树摘除
  if (hub.isDesktopKind(pane.kind)) hub.disposeDesktopPane(pane);
  const wasFile = pane.kind === 'file';
  // 空窗格:直接从布局树与窗格表摘除
  hub.removePaneFromTab(tab, paneId);
  tab.panes.delete(paneId);
  if (tab.zoomPaneId === paneId) tab.zoomPaneId = null;
  // 标签最后一个文件分屏关掉后,仅用于保活文件传输的 headless SSH 会话必须真正断开,
  // 否则连接会泄漏到标签关闭才释放。
  if (wasFile && ![...tab.panes.values()].some((p) => p.kind === 'file')) {
    for (const s of [...state.sessions.values()].filter((x) => x.tabId === tab.id && x.headless)) {
      hub.closeSessionNow(s.sessionId);
    }
  }
  const wasFocused = tab.id === state.activeTabId && tab.activePaneId === paneId;
  if (tab.activePaneId === paneId) tab.activePaneId = null;
  reflowIfSplitting(undefined, tab);
  if (wasFocused) hub.activatePane(tab.id, hub.firstLeafPaneId(tab.layout), false);
  hub.updateWelcome();
}

/// 自动整理布局:把当前标签的窗格重排成"接近正方形"的等分网格。
/// 手动分屏容易越分越歪(自定义比例 + 嵌套结构),窗格数一多就出现极窄条。
/// 这里按窗格数算出行列数,重建为行列均衡的二叉布局,比例全部回到等分。
/// 网格算法与"新增分屏后自动整理"共用 buildGrid,避免两处规则漂移。
export function autoLayoutTab(tabId) {
  const tab = tabId ? state.tabs.get(tabId) : activeTab();
  if (!tab || !tab.layout) return toast('当前没有窗格', 'error');
  const paneIds = hub.paneIdsInOrder(tab);
  if (paneIds.length <= 1) return toast('只有一个窗格,无需整理', 'error');
  const { width, height } = hub.layoutDimensions();
  const plan = planGrid(paneIds, width, height, undefined, { minimum: (id) => paneMinSize(tab.panes.get(id)) });
  tab.layout = plan.layout;
  tab.zoomPaneId = null;
  hub.renderLayout();
  toast(`已整理为 ${plan.rows} × ${plan.cols} 布局`, 'success');
}

// 子模块调用表:注册本文件供其它子模块(与测试替身)调用的函数。
Object.assign(hub, {
  addDesktopPane,
  addFilePane,
  addRdpPane,
  addVncPane,
  autoLayoutTab,
  closeActivePane,
  desktopPaneBlocker,
  filePaneBlocker,
  openDesktopHost,
  openRdpHost,
  openTerminalPane,
  openVncHost,
  rdpPaneBlocker,
  reflowIfSplitting,
  splitActive,
  vncPaneBlocker,
});
