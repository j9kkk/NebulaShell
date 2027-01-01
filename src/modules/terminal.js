// 终端域薄门面:实现已拆分到 ./terminal/*.js,这里只保留入口与再导出,
// 对外签名与拆分前完全一致(调用方无需改动)。子模块间的双向调用走
// ./terminal/hub.js 调用表,以避免文件间 import 成环。
// webgl 子模块没有对外导出,只把渲染器钩子登记进调用表,需显式副作用导入。
import './terminal/webgl.js';
import * as sftpFacade from './sftp.js';
import { openTerminalPane } from './terminal/split.js';
import { reconnectSession } from './terminal/status.js';

// 向 SFTP 状态层注入终端侧动作回调（单向 terminal → sftp），
// 彻底解除 sftp/state.js → terminal.js 的动态导入回边（17 模块动态环归零）。
sftpFacade.bindFileActions?.({ openTerminalPane, reconnectSession });

export { THEMES, termTheme, applyTheme, v } from './theme.js';
export { MAX_ACTIVE_WEBGL, activeWebglCount } from './terminal/webgl.js';
export { getSshStreamStats } from './terminal/stream.js';
export { readClipboardText } from './terminal/clipboard.js';


export { paneOwner, leafCount, rebalanceRatios, leaf, isLeaf, findLeafPath, nodeAt, replaceAt, insertPaneIntoLayout, firstEmptyLeaf, paneIdsInOrder, buildGrid, activeLeafPaneId, focusedPaneId, pickPaneToClose, firstLeafPaneId, removePaneFromTab } from './terminal/layout.js';
export { newTabId, makeTab, createTab, newTabWithPicker, openTabCtxMenu, renameTab, setActiveTabId, syncTabPill, tabListItems, openTabList, reorderTabs, bindTabStrip, disposeTabStripObservers, notifyTerminalStateChange, syncTabChrome } from './terminal/tabs.js';
export { activateTab, activatePane, closeTab } from './terminal/activate.js';
export { newPaneId, appendPaneButtons, syncPaneButtons, bindPaneToolbars, makePaneEl, togglePaneZoom, updateMonitorAutoHide, toggleTabTiling, scheduleWorkspaceLayout, bindWorkspaceResizeObserver, renderTabLayout, renderLayout, visibleSessions, attachDivider, layoutDimensions, maxPaneCapacity, fitAllVisible, resizeSyncTimer, scheduleResizeSync, resizeResizeSync } from './terminal/panes.js';
export { splitActive, openTerminalPane, filePaneBlocker, addFilePane, addDesktopPane, addRdpPane, addVncPane, openRdpHost, openVncHost, desktopPaneBlocker, rdpPaneBlocker, vncPaneBlocker, reflowIfSplitting, closeActivePane, autoLayoutTab } from './terminal/split.js';
export { hostSearchEntry, rankPickerHosts, renderPickers, refreshPickers } from './terminal/picker.js';
export { createSession, firstPaint, activateSession, activateSessionById, closeSession, fitActive, setWelcomeRenderer, updateWelcome, enqueueSshData, flushSshData, appendCollectedOutput, initOutputBuffer } from './terminal/session.js';
export { hideAllGhosts, refreshInlineSuggest } from './terminal/inline.js';
export { bindSelectionExplain, feedTrusted, getCommandBlockTarget, commandBlockTargetStatus, submitCommandBlock, activeSearch, openTermSearch, closeTermSearch, doTermSearch, writableBroadcastSessions, setBroadcast, refreshBroadcast, BROADCAST_SCOPES, broadcastScopeIds, openBroadcastPicker, toggleReadonly, clearActiveTerm, readTerminalLines } from './terminal/features.js';
export { openLogFolder, toggleSessionRecord, stopSessionLog, loadSessionLogState } from './terminal/log.js';
export { updateTab, disconnectReasonSummary, isPrivateHost, syncSessionDiag, updateStatusbar, syncAllPaneStatusBanners, syncPaneStatusBanner, offerFpRetrust, isRetryableNetworkError, disconnectSession, writeSessionInput, reconnectSession, scheduleReconnect, handleSessionStatus, connectHost, parseQuickTarget, quickConnect } from './terminal/status.js';
