// 终端域子模块:activate
import { closeCtxMenu, hasOpenModal, state } from '../core.js';
import { focusState } from './shared-state.js';
import { renderMonitorBar } from '../monitor.js';
import { updateRdpStatusbar } from '../rdp.js';
import { updateVncStatusbar } from '../vnc.js';
import { confirmTransferInterrupt } from '../file-transfer.js';
import { hub } from './hub.js';

/// 纯文件分屏标签:后台 SSH 会话(headless)没有终端窗格,标签焦点落在文件分屏上。
/// 状态栏/重连仍以该会话为代言人(activeId 保持指向它),但不碰已释放的 xterm。
function activateHeadlessSession(s, { focus = false } = {}) {
  const tab = s && state.tabs.get(s.tabId);
  if (!s || !tab) return;
  const changed = state.activeTabId !== tab.id;
  const selectionChanged = changed || state.activeId !== s.sessionId;
  hub.setActiveTabId(tab.id);
  if (tab.zoomPaneId && !tab.panes.has(tab.zoomPaneId)) tab.zoomPaneId = null;
  else if (changed && state.workspace?.mode !== 'tiled') hub.renderLayout();
  if (selectionChanged) focusState.revision++;
  state.activeId = s.sessionId;
  tab.sessionId = s.sessionId;
  const fp = (tab.zoomPaneId && tab.panes.get(tab.zoomPaneId)?.kind === 'file' ? tab.zoomPaneId : null)
    || (tab.activePaneId && tab.panes.get(tab.activePaneId)?.kind === 'file' ? tab.activePaneId : null)
    || [...tab.panes.values()].find((p) => p.kind === 'file')?.id
    || hub.firstLeafPaneId(tab.layout);
  if (fp && tab.activePaneId !== fp) tab.activePaneId = fp;
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('nb:active-session'));
  }
  syncFocusedPane(tab.id, fp);
  hub.syncTabChrome();
  hub.updateStatusbar(s);
  hub.syncAllPaneStatusBanners();
  if (selectionChanged) hub.loadSessionLogState(s);
  renderMonitorBar();
  hub.syncWebglForVisibility();
  if (focus && fp) {
    const el = tab.panes.get(fp)?.el;
    if (el?.isConnected && !hasOpenModal()) { try { el.focus?.({ preventScroll: true }); } catch { /* ignore */ } }
  }
}

/// 切换标签:只挂载目标标签的窗格,其余标签的终端保留在内存中不销毁

export function activateTab(tabId, focus = true, { keepMenu = false } = {}) {
  const tab = state.tabs.get(tabId);
  if (!tab) return;
  const changed = state.activeTabId !== tabId;
  hub.setActiveTabId(tabId);
  // Tiled focus changes are chrome-only; never reparent an xterm on a click.
  if (changed && state.workspace?.mode !== 'tiled') hub.renderLayout();
  // 下拉列表里关标签时切到后备标签:保活菜单、不抢焦,列表才能原地刷新剩余项。
  if (!keepMenu) closeCtxMenu();
  const empty = tab.activePaneId && tab.panes.get(tab.activePaneId);
  if (empty && !empty.sessionId && empty.kind !== 'file') activatePane(tab.id, empty.id, false);
  else {
    // Headless transport sessions have no pane of their own; a zoomed file pane
    // must not hide the tab's session from activateTab.
    const session = state.sessions.get(tab.sessionId)
      || [...state.sessions.values()].find((s) => s.tabId === tab.id && (s.headless || !tab.zoomPaneId || s.paneId === tab.zoomPaneId));
    if (session?.headless) activateHeadlessSession(session, { focus });
    else if (session) hub.activateSession(session.sessionId, { focus });
    else activatePane(tab.id, hub.firstLeafPaneId(tab.layout), false);
  }
  // Focus can scroll xterm's textarea to the bottom of an oversized tile. Reveal
  // its header afterward; nearest on the whole oversized card may do nothing.
  if (state.workspace?.mode === 'tiled' && !state.workspace.fits) {
    tab.workspaceTile?.querySelector('.workspace-tile-header')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  hub.updateWelcome();
}

export function activatePane(tabId, paneId, focus = false) {
  const tab = state.tabs.get(tabId);
  const pane = tab?.panes.get(paneId);
  // 文件分屏:只取"焦点窗格"身份(⌘A/上传/关闭作用于它),
  // 不抢终端焦点、不动 activeId —— 两条焦点线完全解耦(见设计 7-1)。
  if (pane?.kind === 'file') return activateFilePane(tabId, paneId);
  // 桌面窗格(RDP / VNC)也有 pane.sessionId,但它不在 state.sessions 里;
  // 走 activateSession 会找不到会话提前 return,焦点切屏就失效了。
  if (pane?.sessionId && !hub.isDesktopKind(pane.kind)) return hub.activateSession(pane.sessionId, { focus });
  if (!tab) return;
  const changed = state.activeTabId !== tabId;
  hub.setActiveTabId(tabId);
  if (changed && state.workspace?.mode !== 'tiled') hub.renderLayout();
  if (changed || state.activeId !== null || tab.activePaneId !== (paneId || null)) focusState.revision++;
  tab.activePaneId = paneId || null;
  state.activeId = null;
  syncFocusedPane(tab.id, paneId);
  hub.syncTabChrome();
  // 桌面窗格没有 SSH 会话,状态栏要按它自己的状态写,否则底部会显示「尚未建立连接」
  if (pane?.kind === 'rdp') updateRdpStatusbar(pane);
  else if (pane?.kind === 'vnc') updateVncStatusbar(pane);
  else hub.updateStatusbar(null);
  // 桌面窗格没有 SSH 会话:焦点要显式落到画布上,键盘事件才收得到
  if (hub.isDesktopKind(pane?.kind) && focus) pane.surface?.focus?.({ preventScroll: true });
  // 没有活动会话 = 状态栏不再代言任何窗格,断开的窗格都要亮出横幅
  hub.syncAllPaneStatusBanners();
  renderMonitorBar();
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('nb:active-session'));
  }
}

/// 文件分屏获得焦点:标记 .focused + 记为标签活动窗格,其余一概不动。
function activateFilePane(tabId, paneId) {
  const tab = state.tabs.get(tabId);
  if (!tab || !tab.panes.get(paneId)) return;
  const changed = state.activeTabId !== tabId;
  hub.setActiveTabId(tabId);
  if (changed && state.workspace?.mode !== 'tiled') hub.renderLayout();
  if (tab.activePaneId !== paneId) { focusState.revision++; tab.activePaneId = paneId; }
  syncFocusedPane(tabId, paneId);
  hub.notifyTerminalStateChange();
}

function syncFocusedPane(tabId, paneId) {
  for (const tab of state.tabs.values()) {
    for (const pane of tab.panes.values()) pane.el.classList.toggle('focused', tab.id === tabId && pane.id === paneId);
  }
}

/// 关闭标签:释放该标签下所有会话。
/// 有传输任务借用标签内连接时,先经确认底座(一次汇总,不逐会话打断)。
export async function closeTab(tabId, { keepMenu = false } = {}) {
  const tab = state.tabs.get(tabId);
  if (!tab) return;
  if (tab.transferConfirming) return;
  const ids = [...state.sessions.values()].filter((s) => s.tabId === tabId).map((s) => s.sessionId);
  if (ids.length && !tab.transferConfirmed) {
    tab.transferConfirming = true;
    let ok = false;
    try { ok = await confirmTransferInterrupt(ids); } finally { tab.transferConfirming = false; }
    if (!ok) return;
    tab.transferConfirmed = true;
  }
  const wasActive = state.activeTabId === tabId;
  tab.closing = true;
  for (const sid of ids) hub.closeSession(sid, { checkTransfers: false });
  // 桌面窗格没有 SSH 会话:关标签时必须显式断开,否则后端会话会留到进程退出
  for (const pane of hub.desktopPanesIn(tab)) hub.disposeDesktopPane(pane);
  tab.el.remove();
  tab.workspaceTile?.remove();
  state.tabs.delete(tabId);
  if (!state.tabs.size) {
    state.activeTabId = null;
    state.activeId = null;
    state.workspace = { mode: 'single', layout: null, fits: true };
    hub.updateStatusbar(null);
    renderMonitorBar();
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent('nb:active-session'));
    }
  } else if (wasActive) {
    state.activeId = null;
    hub.setActiveTabId([...state.tabs.keys()][0]);
  }
  if (wasActive || !state.tabs.size || state.workspace?.mode === 'tiled') hub.renderLayout();
  // keepMenu:从「全部标签」下拉关闭当前活动标签时,切后备标签只换活动态,
  // 不关下拉、不抢焦点(列表由调用方原地刷新剩余项)。
  if (wasActive && state.activeTabId) activateTab(state.activeTabId, !keepMenu, { keepMenu });
  hub.syncTabChrome();
  hub.updateWelcome();
}

// 子模块调用表:注册本文件供其它子模块(与测试替身)调用的函数。
Object.assign(hub, {
  activateFilePane,
  activateHeadlessSession,
  activatePane,
  activateTab,
  closeTab,
  syncFocusedPane,
});
