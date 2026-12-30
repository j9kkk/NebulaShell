import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDom, loadModule } from './vm-module-loader.mjs';

/* ------------------------------------------------------------------ */
/* 公共工具                                                             */
/* ------------------------------------------------------------------ */

function fakeTimers() {
  let seq = 0;
  const events = [];
  let now = 0;
  const setTimer = (fn, ms = 0, repeat = false, args = []) => {
    const id = ++seq;
    events.push({ id, fn, at: now + Math.max(0, Number(ms) || 0), ms: Math.max(0, Number(ms) || 0), repeat, args, alive: true });
    return id;
  };
  const setTimeoutFake = (fn, ms = 0, ...args) => setTimer(fn, ms, false, args);
  const setIntervalFake = (fn, ms = 0, ...args) => setTimer(fn, ms, true, args);
  const clearTimer = (id) => {
    const e = events.find((x) => x.id === id);
    if (e) e.alive = false;
  };
  const runUntil = (target) => {
    for (let guard = 0; guard < 5000; guard += 1) {
      const due = events.filter((e) => e.alive && e.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      now = due.at;
      if (due.repeat) {
        due.at += due.ms || 1;
      } else {
        due.alive = false;
      }
      due.fn(...due.args);
    }
    now = Math.max(now, target);
  };
  const run = () => {
    for (let guard = 0; guard < 5000; guard += 1) {
      const alive = events.filter((e) => e.alive);
      if (!alive.length) break;
      const due = alive.sort((a, b) => a.at - b.at || a.id - b.id)[0];
      now = Math.max(now, due.at);
      if (due.repeat) due.at += due.ms || 1;
      else due.alive = false;
      due.fn(...due.args);
    }
  };
  const advance = (ms) => runUntil(now + ms);
  return { setTimeout: setTimeoutFake, clearTimeout: clearTimer, setInterval: setIntervalFake, clearInterval: clearTimer, run, advance, pending: () => events.filter((e) => e.alive).length };
}

const plain = (v) => JSON.parse(JSON.stringify(v));

function rect(el, left, top, width, height) {
  el._rect = { left, top, width, height, right: left + width, bottom: top + height };
  return el;
}

function appendEl(parent, tag, opts = {}) {
  const doc = parent.ownerDocument || parent;
  const el = doc.createElement(tag);
  if (opts.id) el.id = opts.id;
  if (opts.cls) el.className = opts.cls;
  if (opts.text !== undefined) el.textContent = opts.text;
  for (const [k, v] of Object.entries(opts.attrs || {})) el.setAttribute(k, v);
  for (const [k, v] of Object.entries(opts.dataset || {})) el.dataset[k] = v;
  parent.appendChild(el);
  return el;
}

/* ------------------------------------------------------------------ */
/* core.js 行为测试                                                     */
/* ------------------------------------------------------------------ */

async function makeCoreEnv() {
  const dom = createFakeDom();
  const { document, window } = dom;
  const timers = fakeTimers();
  const toasts = appendEl(document.body, 'div', { id: 'toasts' });
  const calls = { invoke: [] };
  let invokeHandler = async () => ({ ok: true });
  window.nebula = {
    invoke: async (channel, payload) => {
      calls.invoke.push({ channel, payload });
      return invokeHandler(channel, payload);
    },
  };
  const globals = {
    ...dom.globals,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    Element: globalThis.Element || dom.globals.Element,
  };
  // FakeElement 必须作为 VM 内部 instanceof Element 的构造器
  globals.Element = dom.globals.Element;
  const overlayStub = {
    topModal: () => null,
    closeAllOverlays: () => {},
    handleOverlayEscape: () => false,
    overlaysContaining: () => [],
  };
  const mod = await loadModule('src/modules/core.js', {
    stubs: {
      'src/modules/overlay-manager.js': overlayStub,
      'src/shared/icons.js': { icon: (name) => `<svg data-icon="${name}"></svg>` },
    },
    globals,
  });
  return {
    dom, document, window, timers, toasts, calls, mod,
    setInvoke: (fn) => { invokeHandler = fn; },
    setTopModal: (m) => { overlayStub.topModal = () => m; },
  };
}


/* ------------------------------------------------------------------ */
/* ai-reference.js 行为测试                                             */
/* ------------------------------------------------------------------ */

async function makeAiRefEnv() {
  const dom = createFakeDom();
  const { document, window } = dom;
  const input = appendEl(document.body, 'div', { id: 'ai-input', attrs: { contenteditable: 'true' } });
  const calls = {
    api: [],
    toast: [],
    setRightPanel: [],
    inputs: 0,
    rightPanelThrows: false,
  };
  const state = {
    activeThreadId: null,
    aiThreads: new Map(),
    hosts: [],
  };
  let guardHandler = async () => ({ policies: [] });
  const coreStub = {
    __default: {},
    __fallback: () => () => {},
    $: (sel) => document.querySelector(sel),
    api: async (channel, payload) => {
      const snapshot = payload === undefined ? undefined : JSON.parse(JSON.stringify(payload));
      calls.api.push({ channel, payload: snapshot });
      if (channel === 'ai:guard-path' && guardHandler) return guardHandler(snapshot);
      return undefined;
    },
    state,
    toast: (msg, type) => calls.toast.push({ msg, type }),
  };
  const rightPanelStub = {
    __default: {},
    __fallback: () => () => {},
    setRightPanel: (show, tab) => {
      calls.setRightPanel.push({ show, tab });
      if (calls.rightPanelThrows) throw new Error('right-panel unavailable');
    },
  };
  const overlayStub = {
    __default: {},
    __fallback: () => () => {},
    openOverlay: () => 'ov',
    closeOverlay: () => {},
  };
  const globals = { ...dom.globals, Element: dom.globals.Element, Event: dom.globals.Event };
  const mod = await loadModule('src/modules/ai-reference.js', {
    stubs: {
      'src/modules/core.js': coreStub,
      'src/modules/right-panel.js': rightPanelStub,
      'src/modules/overlay-manager.js': overlayStub,
      'src/shared/icons.js': { __default: {}, __fallback: () => () => {}, icon: (name, opts) => `<svg data-icon="${name}"${opts?.size ? ` data-size="${opts.size}"` : ''}></svg>` },
    },
    globals,
  });
  input.addEventListener('input', () => { calls.inputs += 1; });
  return {
    dom, document, window, input, calls, state, mod,
    setGuard: (fn) => { guardHandler = fn; },
    setTop: (threadId) => { state.activeThreadId = threadId; },
  };
}

function chipByEl(env, path) {
  return env.input.querySelector(`.ai-chip[data-path="${path}"]`);
}


/* ------------------------------------------------------------------ */
/* entry.js 命令注册表与关键 IPC 事件分发                                */
/* ------------------------------------------------------------------ */

function makeEntryStubs(ctx) {
  const { document, calls, control, state, timers } = ctx;
  const noop = () => {};
  const mk = (extra = {}) => ({ __default: {}, __fallback: () => noop, ...extra });
  const record = (name, impl) => (...args) => {
    calls[name].push([...args]);
    return impl ? impl(...args) : undefined;
  };
  const uiPrefsState = { favoriteHostIds: [], customGroups: [], groupOrder: [], hostDensity: 'comfortable' };
  const coreStub = mk({
    $: (sel) => ctx.autoEl(sel),
    activeTab: () => null,
    api: async (channel, payload) => {
      const snapshot = payload === undefined ? undefined : plain(payload);
      calls.api.push({ channel, payload: snapshot });
      if (channel === 'settings:get') return { terminal: { theme: 'nebula' } };
      return undefined;
    },
    applyAccelTitles: Object.assign(record('applyAccelTitles', noop), {}),
    askConfirm: (msg, opts) => {
      calls.askConfirm.push({ msg, opts: plain(opts) });
      return control.askConfirm(msg, opts);
    },
    askPrompt: async () => null,
    bindCtxMenuDismiss: noop,
    bindExternalLinks: noop,
    bindHelpTips: noop,
    bindMenuButton: record('bindMenuButton', noop),
    bindModalInteractions: noop,
    closeCtxMenu: noop,
    closeModal: record('closeModal', noop),
    copyText: async (text) => { calls.copyText.push(String(text)); return control.copyText; },
    hasOpenModal: () => false,
    openModal: record('openModal', noop),
    PLATFORM: 'linux',
    setModalDismissHandler: noop,
    showCtxMenu: record('showCtxMenu', noop),
    setModalEscapeHandler: noop,
    state,
    toast: (msg, type) => calls.toast.push({ msg, type }),
    topModal: () => control.topModal,
    accel: () => '',
  });
  const rightPanelStub = mk({
    setRightPanel: (show, tab) => calls.setRightPanel.push({ show, tab }),
    rightTabShown: () => control.rightTabShown,
    toggleRightTab: record('toggleRightTab', noop),
    bindRightPanel: noop,
  });
  const overlayStub = mk({
    bindOverlayManager: noop,
    closeAllOverlays: noop,
    openOverlay: () => 'ov',
    closeOverlay: noop,
    topModal: () => control.topModal,
    overlaysContaining: () => [],
    handleOverlayEscape: () => false,
  });
  const iconsStub = mk({ icon: (name) => `<svg data-icon="${name}"></svg>`, hydrateIcons: noop });
  const terminalStub = mk({
    handleSessionStatus: (payload) => { calls.handleSessionStatus.push(plain(payload)); return control.handleSessionStatus; },
    updateTab: record('updateTab', noop),
    syncFilePanesForSession: record('syncFilePanesForSession', noop),
    firstPaint: record('firstPaint', noop),
    enqueueSshData: record('enqueueSshData', noop),
    flushSshData: record('flushSshData', noop),
    updateStatusbar: record('updateStatusbar', noop),
    leafCount: () => 1,
    maxPaneCapacity: () => 4,
    focusedPaneId: () => null,
    syncTabChrome: noop,
    fitAllVisible: noop,
    scheduleResizeSync: noop,
    scheduleWorkspaceLayout: noop,
    toggleReadonly: record('toggleReadonly', noop),
    toggleSessionRecord: record('toggleSessionRecord', noop),
    clearActiveTerm: record('clearActiveTerm', noop),
    addFilePane: record('addFilePane', noop),
    renameTab: record('renameTab', noop),
    closeActivePane: record('closeActivePane', noop),
    closeTab: record('closeTab', noop),
    disconnectSession: record('disconnectSession', noop),
    reconnectSession: record('reconnectSession', noop),
    openTermSearch: record('openTermSearch', noop),
    openTabList: record('openTabList', noop),
    openLogFolder: record('openLogFolder', noop),
    openBroadcastPicker: record('openBroadcastPicker', noop),
    toggleTabTiling: record('toggleTabTiling', noop),
    togglePaneZoom: record('togglePaneZoom', noop),
    autoLayoutTab: record('autoLayoutTab', noop),
    splitActive: record('splitActive', noop),
    activateSession: record('activateSession', noop),
    filePaneBlocker: () => '',
    bindSelectionExplain: noop,
    bindPaneToolbars: noop,
    bindTabStrip: noop,
    bindWorkspaceResizeObserver: noop,
    readClipboardText: async () => '',
    doTermSearch: noop,
    closeTermSearch: noop,
  });
  const hostsStub = mk({
    uiPrefs: () => uiPrefsState,
    saveUiPrefs: (patch) => { calls.saveUiPrefs.push(plain(patch)); Object.assign(uiPrefsState, patch); },
    renderHosts: record('renderHosts', noop),
    openHostModal: record('openHostModal', noop),
    refreshHosts: async () => { calls.refreshHosts += 1; },
    openFingerprints: record('openFingerprints', noop),
    renderTagMenu: noop,
    addHostTag: noop,
    removeHostTag: noop,
    toggleTagMenu: noop,
    saveHostModal: noop,
    updateSessionLogHint: noop,
  });
  const monitorStub = mk({
    renderMonitorBar: record('renderMonitorBar', noop),
    renderMonitorDrawer: record('renderMonitorDrawer', noop),
    recordSessionMetrics: record('recordSessionMetrics', noop),
    currentMonitorHost: () => null,
    openSnippetsModal: record('openSnippetsModal', noop),
    openHistoryModal: record('openHistoryModal', noop),
    openMonitorHost: noop,
    openMonitorOverview: noop,
    renderSnippets: noop,
    setMonitorQuery: noop,
    setMonitorRange: noop,
    setMonitorSort: noop,
    toggleMonitorManualGroup: noop,
    toggleMonitorSwitcher: noop,
    addSnippet: noop,
    sessionIdForHost: () => null,
  });
  const sftpStub = mk({
    routeProgress: record('routeProgress', noop),
    bindTransferUi: noop,
    confirmTransferInterrupt: async () => true,
    lastDownloadLocation: () => null,
    revealLastDownload: record('revealLastDownload', noop),
    uploadLocalPaths: noop,
    selectAllEntries: noop,
    filePaneBookmarks: noop,
    syncFilePanesForSession: record('syncFilePanesForSession', noop),
  });
  const aiStub = mk({
    aiTouchRequest: record('aiTouchRequest', noop),
    findRequestHolder: (requestId) => {
      calls.findRequestHolder.push(requestId);
      return control.findRequestHolder ? control.findRequestHolder(requestId) : null;
    },
    aiFinishHolder: record('aiFinishHolder', noop),
    clearBubbleState: record('clearBubbleState', noop),
    setAiBody: record('setAiBody', noop),
    aiShowThinking: record('aiShowThinking', noop),
    aiSealThinking: record('aiSealThinking', noop),
    aiMarkNewContent: record('aiMarkNewContent', noop),
    aiStickScroll: record('aiStickScroll', noop),
    flushThinking: record('flushThinking', noop),
    markBubbleStreaming: record('markBubbleStreaming', noop),
    aiSend: record('aiSend', noop),
    stopAiGeneration: record('stopAiGeneration', noop),
    aiDiagnose: async () => false,
    aiTestConnection: noop,
    newAiThread: record('newAiThread', noop),
    activeAiThread: () => null,
    threadBusy: () => false,
    setAiBusy: noop,
    refreshAiModels: async () => {},
    loadAiThreadsFromDisk: async () => {},
    ensureDefaultAiThread: noop,
    renderAiMessage: noop,
    updateAiContextIndicator: noop,
    refreshSecretGuard: noop,
    bindAiCodeActions: noop,
    bindAiScroll: noop,
    refreshThreadUi: noop,
  });
  const agentUiStub = mk({
    routeToolOutput: record('routeToolOutput', noop),
  });
  const agentRunStub = mk({
    getScopeMentionHosts: () => [],
    syncComposerScopeCheck: noop,
    refreshAgentHostBar: record('refreshAgentHostBar', noop),
    redrawTargetMenu: noop,
  });
  const linksStub = mk({
    handleLinkSessionStatus: (payload) => { calls.handleLinkSessionStatus.push(plain(payload)); return control.handleLinkSessionStatus; },
    aiLinkSession: () => null,
    clearThreadLinks: noop,
    setLinkLatency: record('setLinkLatency', noop),
    setLinksChangeHandler: (cb) => { calls.linksChangeHandler = cb; },
  });
  const keymapStub = mk({ accelOf: () => '', accelSpec: () => '', appShortcutOf: () => null, invalidateKeymapCache: noop, matchAction: () => null });
  const settingsStub = mk({ openSettings: record('openSettings', noop), bindSettings: noop, settingsOpen: () => false, settingsSection: () => 'general', dismissSettings: noop });
  const transferStub = mk({ openImportDialog: record('openImportDialog', noop), openExportDialog: record('exportDialog', noop), setupTransfer: noop });
  const hostLibraryStub = mk({ openHostLibrary: record('openHostLibrary', noop), bindHostLibrary: noop });
  const toolsStub = mk({
    openBatchModal: record('openBatchModal', noop),
    openForwardModal: record('openForwardModal', noop),
    openHistoryModal: record('openHistoryModal', noop),
    bindBatchUi: noop,
    bindHistoryPage: noop,
    saveForwardRule: noop,
  });
  const updaterStub = mk({ hasAvailableUpdate: () => false, startUpdater: noop, bindUpdaterUi: noop, openUpdaterSection: noop, setAboutOpener: noop, versionLabel: () => '' });
  const stubs = {
    'src/modules/core.js': coreStub,
    'src/modules/overlay-manager.js': overlayStub,
    'src/modules/right-panel.js': rightPanelStub,
    'src/shared/icons.js': iconsStub,
    'src/modules/terminal.js': terminalStub,
    'src/modules/hosts.js': hostsStub,
    'src/modules/monitor.js': monitorStub,
    'src/modules/sftp.js': sftpStub,
    'src/modules/ai.js': aiStub,
    'src/modules/ai-agent-ui.js': agentUiStub,
    'src/modules/ai-agent-run.js': agentRunStub,
    'src/modules/ai-links.js': linksStub,
    'src/modules/keymap.js': keymapStub,
    'src/modules/settings.js': settingsStub,
    'src/modules/transfer.js': transferStub,
    'src/modules/host-library.js': hostLibraryStub,
    'src/modules/tools.js': toolsStub,
    'src/modules/updater.js': updaterStub,
    'src/modules/cloud.js': mk({ syncCloudFormLabels: noop, editCloudAccount: noop, saveCloudAccountFromForm: noop, closeCloudForm: noop, toggleCloudSecretVisibility: noop, onCloudSecretInput: noop, refreshCloudAccounts: async () => {}, cloudImportSelected: noop, cloudFetchAll: noop }),
    'src/modules/rdp.js': mk({ activeRdpPane: () => null, bindRdpEvents: noop, disconnectRdpPane: noop, reconnectRdpPane: noop }),
    'src/modules/vnc.js': mk({ activeVncPane: () => null, bindVncEvents: noop, disconnectVncPane: noop, reconnectVncPane: noop }),
    'src/modules/rail-cards.js': mk({ bindRailCards: noop, closeRailCard: noop, refreshRailState: noop }),
    'src/modules/file-transfer.js': mk({ bindTransferUi: noop, confirmTransferInterrupt: async () => true, lastDownloadLocation: () => null, revealLastDownload: noop }),
    'src/modules/cast-player.js': mk({ openCastItemMenu: noop, openCastPlayer: record('openCastPlayer', noop) }),
    'src/modules/remote-editor.js': mk({ bindRemoteEditor: noop, openRemoteEditor: noop, saveRemoteEditor: noop, isEditorOpen: () => false }),
    'src/modules/palette.js': mk({ bindPalette: noop, openPalette: record('openPalette', noop), isPaletteOpen: () => false, paletteInput: () => null, paletteSnapshot: () => null }),
    'src/modules/native-menu.js': mk({ buildNativeMenu: noop, nativeMenuSnapshot: () => null }),
    'src/modules/menubar.js': mk({ buildMenubar: record('buildMenubar', noop), menubarSnapshot: () => null }),
    'src/modules/window-controls.js': mk({ bindWindowControls: noop, toggleFullscreen: record('toggleFullscreen', noop) }),
    'src/modules/ui-contract.js': mk({ installUiContract: noop }),
  };
  // 未显式列出的相对模块统一用 no-op fallback 兜底（entry.js 依赖面很宽）
  for (const rel of [
    'window-controls.js', 'native-menu.js', 'ui-contract.js',
  ]) stubs[`src/modules/${rel}`] ||= mk();
  return { stubs, coreStub, uiPrefsState };
}

async function makeEntryEnv() {
  const dom = createFakeDom();
  const { document, window } = dom;
  const timers = fakeTimers();
  const calls = {
    api: [], askConfirm: [], toast: [], handleSessionStatus: [], updateTab: [], updateStatusbar: [], syncFilePanesForSession: [],
    firstPaint: [], enqueueSshData: [], flushSshData: [], renderMonitorBar: [], renderMonitorDrawer: [], recordSessionMetrics: [], routeProgress: [],
    aiTouchRequest: [], findRequestHolder: [], aiFinishHolder: [], clearBubbleState: [], setAiBody: [],
    aiShowThinking: [], aiSealThinking: [], aiMarkNewContent: [], aiStickScroll: [], flushThinking: [],
    markBubbleStreaming: [], routeToolOutput: [], refreshAgentHostBar: [], setLinkLatency: [],
    handleLinkSessionStatus: [], applyAccelTitles: [], bindMenuButton: [], openModal: [], closeModal: [],
    showCtxMenu: [], copyText: [], openHostModal: [], openSettings: [], openImportDialog: [], exportDialog: [],
    openHostLibrary: [], openBatchModal: [], openForwardModal: [], openHistoryModal: [], openSnippetsModal: [],
    openFingerprints: [], openTabList: [], openTermSearch: [], openBroadcastPicker: [], openLogFolder: [],
    openCastPlayer: [], openPalette: [], toggleSidebar: [], renderHosts: [], saveUiPrefs: [], openAiThread: [],
    newAiThread: [], clearActiveTerm: [], toggleReadonly: [], toggleSessionRecord: [], toggleTabTiling: [],
    splitActive: [], autoLayoutTab: [], togglePaneZoom: [], closeActivePane: [], closeTab: [], disconnectSession: [],
    reconnectSession: [], addFilePane: [], renameTab: [], revealLastDownload: [], buildMenubar: [], toggleFullscreen: [],
    refreshHosts: 0, refreshAiModels: 0, loadAiThreadsFromDisk: 0, setRightPanel: [], rightPanelCalls: 0,
    linksChangeHandler: null,
  };
  const state = {
    sessions: new Map(),
    tabs: new Map(),
    hosts: [],
    metrics: new Map(),
    activeId: null,
    activeTabId: null,
    settings: null,
    aiThreads: new Map(),
    activeThreadId: null,
    broadcast: null,
    workspace: { mode: 'tabs', layout: null, fits: true },
    aiModels: [],
    aiSelected: [],
  };
  const control = {
    topModal: null,
    rightTabShown: false,
    handleSessionStatus: true,
    handleLinkSessionStatus: false,
    copyText: true,
    askConfirm: () => Promise.resolve(true),
    findRequestHolder: () => null,
  };
  const handlers = new Map();
  const rafQueue = [];
  const selMap = new Map();
  const autoEl = (sel) => {
    if (!selMap.has(sel)) selMap.set(sel, document.createElement('div'));
    return selMap.get(sel);
  };
  document.querySelector = (sel) => autoEl(sel);
  document.getElementById = (id) => autoEl('#' + id);
  document.querySelectorAll = () => [];
  window.nebula = {
    invoke: async () => ({ ok: true }),
    on: (channel, fn) => {
      if (!handlers.has(channel)) handlers.set(channel, []);
      handlers.get(channel).push(fn);
    },
    bringAllToFront: () => {},
  };
  const ctx = { document, calls, control, state, timers, autoEl };
  const { stubs } = makeEntryStubs(ctx);
  const globals = {
    ...dom.globals,
    Element: dom.globals.Element,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    ResizeObserver: class { constructor(fn) { this.fn = fn; } observe() {} disconnect() {} },
    requestAnimationFrame: (fn) => { rafQueue.push(fn); return rafQueue.length; },
    cancelAnimationFrame: () => {},
  };
  const ns = new Map();
  const mod = await loadModule('src/modules/entry.js', {
    stubs,
    globals,
    onModule: (resolved, namespace) => ns.set(resolved, namespace),
  });
  const settle = async () => {
    for (let i = 0; i < 12; i += 1) await new Promise((r) => setImmediate(r));
  };
  await settle();
  return {
    dom, document, window, timers, calls, state, control, handlers, rafQueue, ns, mod,
    cmds: ns.get('src/modules/commands.js'),
    emit: (channel, payload) => {
      for (const fn of handlers.get(channel) || []) fn(payload);
    },
    flushRaf: () => {
      while (rafQueue.length) {
        const fn = rafQueue.shift();
        fn();
      }
    },
  };
}


export { fakeTimers, plain, rect, appendEl, makeCoreEnv, makeAiRefEnv, chipByEl, makeEntryStubs, makeEntryEnv };
