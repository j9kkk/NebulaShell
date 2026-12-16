// 标签条溢出按钮(#btn-tab-list)回归:0 标签药丸归零、0/1 标签绝不显示溢出钮、
// 列表行带状态圆点 + 标题 + 勾选、按钮绑定右对齐与空态文案。
// Run: node --experimental-vm-modules --test tests/tab-list.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { createFakeDom, loadModule } from './helpers/vm-module-loader.mjs';

function classSet(initial = '') {
  const set = new Set(initial.split(/\s+/).filter(Boolean));
  return {
    add: (...names) => names.forEach((name) => set.add(name)),
    remove: (...names) => names.forEach((name) => set.delete(name)),
    toggle: (name, force) => {
      const on = force === undefined ? !set.has(name) : !!force;
      if (on) set.add(name); else set.delete(name);
      return on;
    },
    contains: (name) => set.has(name),
  };
}

function styleStub(initial = {}) {
  const vars = new Map(Object.entries(initial));
  return {
    vars,
    setProperty(name, value) { vars.set(name, String(value)); },
    getPropertyValue(name) { return vars.get(name) || ''; },
  };
}

function stripStub({ active = null } = {}) {
  return {
    dataset: { pill: 'ready' },
    style: styleStub({ '--pill-w': '150px', '--pill-x': '40px', '--pill-o': '1' }),
    classList: classSet(),
    querySelector: (selector) => (selector === '.tab.active' ? active : null),
    querySelectorAll: () => [],
    addEventListener() {},
    scrollWidth: 0,
    clientWidth: 0,
    scrollLeft: 0,
  };
}

function buttonStub() {
  const count = { textContent: '0' };
  return {
    classList: classSet('btn icon-tb hidden'),
    querySelector: (selector) => (selector === '.tab-count' ? count : null),
    count,
  };
}

function tabStub(id, title) {
  const titleEl = { textContent: title };
  const dotEl = { className: 'tab-dot' };
  return {
    id,
    customTitle: title,
    panes: new Map(),
    el: {
      classList: classSet(),
      querySelector: (selector) => (selector === '.tab-title' ? titleEl : selector === '.tab-dot' ? dotEl : null),
      remove() {},
    },
  };
}

async function fixture({ realDom = false } = {}) {
  const fakeDom = realDom ? createFakeDom() : null;
  const state = { tabs: new Map(), sessions: new Map(), activeTabId: null, activeId: null };
  const strip = stripStub();
  const button = buttonStub();
  const welcome = { classList: classSet() };
  const captured = {};
  const resizeObservers = [];
  const mutationObservers = [];
  const noop = () => {};
  const asyncNoop = async () => ({});
  const theme = {
    THEMES: {}, termTheme: noop, applyTheme: noop, v: noop,
    clampTermFontSize: (raw, fallback = 12) => {
      const n = Math.round(Number(raw));
      return Number.isFinite(n) && Number(raw) !== null && Number(raw) !== '' ? Math.min(20, Math.max(10, n)) : fallback;
    },
    termFontStack: (value) => (typeof value === 'string' ? value : ''),
  };
  const core = {
    $: (selector) => (selector === '#tabs' ? strip : selector === '#btn-tab-list' ? button : selector === '#welcome' ? welcome : null),
    state,
    activeTab: () => null,
    api: asyncNoop,
    askConfirm: async () => false,
    askPrompt: async () => null,
    bindMenuButton: (target, items, opts) => { captured.menuButton = { target, items, opts }; },
    closeCtxMenu: () => { captured.closeCtxMenuCalls = (captured.closeCtxMenuCalls || 0) + 1; },
    closeModal: noop,
    copyText: async () => true,
    hasOpenModal: () => false,
    openExternalLink: async () => false,
    openModal: noop,
    parseFpError: (x) => x,
    showCtxMenu: (...args) => { captured.showCtxMenu = args; },
    stripFpMark: (x) => x,
    toast: noop,
  };
  const stubs = {
    'src/modules/core.js': core,
    'src/shared/icons.js': { icon: () => '<svg></svg>' },
    'src/shared/menu-spec.js': { ctxSections: (sections) => sections.flat() },
    'src/shared/host-util.js': { PROVIDER_LABEL: {}, DEFAULT_GROUP: '我的主机', escapeHtml: (x) => String(x), groupOf: () => '', hostAddressLabel: (h) => (h.username ? `${h.username}@${h.host}:${h.port}` : `${h.host}:${h.port}`) },
    'src/modules/keymap.js': { accelOf: () => '', appShortcutOf: () => false, matchAction: () => false },
    'src/modules/commands.js': { bindCommandButton: noop, commandMenuItem: () => ({}), refreshCommandStates: noop },
    'src/modules/terminal-layout.js': { DIVIDER_SIZE: 6, layoutMinSize: () => 0, paneCapacity: () => 4, paneMinSize: () => 0, planGrid: () => ({}) },
    'src/modules/split-layout-renderer.js': { renderSplitTree: noop, replaceLayoutContent: noop },
    'src/modules/terminal-workspace.js': { planWorkspace: () => ({}), renderWorkspaceTree: noop, syncWorkspaceChrome: noop, tabMinimum: () => 0, workspaceSignature: () => '' },
    'src/shared/palette-match.js': { rankItems: (items) => items },
    'src/modules/monitor.js': { dropSessionMetrics: noop, renderMonitorBar: noop, renderMonitorDrawer: noop },
    'src/modules/sftp.js': { buildFilePane: noop, initFilePane: asyncNoop, createFilePaneState: () => ({ fileStateSentinel: 'from-sftp' }), syncFilePanesForSession: noop, syncFilePaneTerminalEntries: noop, syncFilePaneTerminalEntry: noop },
    'src/modules/rdp.js': {
      RDP_COMBOS: [], activeRdpPane: () => null, buildRdpPane: noop, connectRdpPane: noop,
      createRdpPaneState: () => ({}), disposeRdpPane: noop, rdpPanesIn: () => [], reconnectRdpPane: noop,
      renderRdpOverlay: noop, sendRdpCombo: noop, setRdpReadOnly: noop, updateRdpStatusbar: noop,
    },
    'src/modules/vnc.js': {
      MAC_VNC_SHORTCUTS: [], activeVncPane: () => null, buildVncPane: noop, connectVncPane: noop,
      createVncPaneState: () => ({}), disposeVncPane: noop, sendVncShortcut: noop, setVncReadOnly: noop,
      updateVncStatusbar: noop, vncPanesIn: () => [],
    },
    'src/modules/file-transfer.js': { confirmTransferInterrupt: async () => true, revealLocalPath: async () => true },
    'src/modules/cast-player.js': { openCastPlayer: noop },
    'src/shared/format.js': { fmtSize: () => '' },
    'src/shared/cmdline.js': { appendTrusted: noop, createLine: () => '', feed: noop, firstCommandLine: () => '', resetLine: noop },
    'src/shared/term-text.js': { createSequenceFilter: () => ({ push: (x) => x }), endsWithCommand: () => false, logicalLineEnd: () => 0, normalizeSpace: (x) => x, readCommandFromBuffer: () => '', stripTerminalNoise: (x) => x },
    'src/shared/term-suggest.js': { findInlineSuggestion: () => null },
    'src/shared/drag.js': { startMouseDrag: noop },
    '@xterm/xterm': { Terminal: class {} },
    '@xterm/addon-fit': { FitAddon: class {} },
    '@xterm/addon-search': { SearchAddon: class {} },
    '@xterm/addon-web-links': { WebLinksAddon: class {} },
    '@xterm/addon-webgl': { WebglAddon: class {} },
    '@xterm/addon-image': { ImageAddon: class {} },
    'src/modules/theme.js': theme,
  };
  const baseGlobals = fakeDom ? fakeDom.globals : {
    window: {}, navigator: {},
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    document: { querySelector: () => null, createElement: () => ({}), addEventListener() {}, dispatchEvent() {} },
    setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
  };
  const ns = await loadModule('src/modules/terminal.js', {
    stubs,
    globals: {
      ...baseGlobals,
      console, crypto: webcrypto, performance: { now: () => 0 },
      ResizeObserver: class { constructor(cb) { this.cb = cb; this.disconnected = false; resizeObservers.push(this); } observe() {} disconnect() { this.disconnected = true; } },
      MutationObserver: class { constructor(cb) { this.cb = cb; this.disconnected = false; mutationObservers.push(this); } observe() {} disconnect() { this.disconnected = true; } },
    },
  });
  return { state, strip, button, captured, resizeObservers, mutationObservers, document: fakeDom ? fakeDom.document : null, ...ns };
}

test('无活动标签时 syncTabPill 归零药丸宽/位移/透明度,避免撑开空 #tabs', async () => {
  const h = await fixture();
  h.syncTabPill();
  assert.equal(h.strip.style.vars.get('--pill-w'), '0px');
  assert.equal(h.strip.style.vars.get('--pill-x'), '0px');
  assert.equal(h.strip.style.vars.get('--pill-o'), '0');
  assert.equal(h.strip.dataset.pill, undefined, 'ready 态清除,重新出现标签后首帧不带过渡');
});

test('0 或 1 个标签时 #btn-tab-list 严格 hidden;2 个以上且溢出才显示', async () => {
  const h = await fixture();
  const syncOverflow = () => h.bindTabStrip(); // bindTabStrip 末尾同步一次溢出态
  h.strip.scrollWidth = 150; h.strip.clientWidth = 0;
  syncOverflow();
  assert.equal(h.button.classList.contains('hidden'), true, '0 标签不显示 0 ▾');
  assert.equal(h.button.count.textContent, '0');

  h.state.tabs.set('tab-a', tabStub('tab-a', 'A'));
  syncOverflow();
  assert.equal(h.button.classList.contains('hidden'), true, '1 个标签不显示溢出钮');
  assert.equal(h.button.count.textContent, '1');

  h.state.tabs.set('tab-b', tabStub('tab-b', 'B'));
  syncOverflow();
  assert.equal(h.button.classList.contains('hidden'), false, '≥2 个标签且确实溢出才显示');
  assert.equal(h.button.count.textContent, '2');
  assert.equal(h.strip.classList.contains('overflowing'), true);

  h.strip.scrollWidth = 0; h.strip.clientWidth = 0;
  syncOverflow();
  assert.equal(h.button.classList.contains('hidden'), true, '不溢出时隐藏');
});

test('tabListItems 每行带状态圆点图标 + 标题 + 活动勾选 + 行尾关闭按钮', async () => {
  const h = await fixture();
  h.state.tabs.set('tab-a', tabStub('tab-a', '主机 A'));
  h.state.tabs.set('tab-b', tabStub('tab-b', '主机 B'));
  h.state.activeTabId = 'tab-b';
  const items = h.tabListItems();
  assert.deepEqual(Array.from(items, (item) => item.label), ['主机 A', '主机 B']);
  assert.equal(items.every((item) => item.icon === 'circleDot'), true, '每行左侧都有状态圆点图标');
  assert.equal(items[0].checked, false);
  assert.equal(items[1].checked, true, '活动标签 checked');
  assert.equal(items[0].key, undefined);
  assert.equal(items[1].key, '✓', '活动行右侧显示勾选');
  assert.equal(items.every((item) => typeof item.run === 'function'), true);
  assert.equal(items.every((item) => item.action?.icon === 'x'), true, '每行带 × 关闭次操作');
  assert.equal(items.every((item) => item.action.title === '关闭标签'), true);
  assert.equal(items[0].action.label, '关闭标签 主机 A');
  assert.equal(typeof items[0].action.run, 'function');
});

test('行内关闭不切换活动标签,仍溢出时原地返回剩余项,关到不溢出或 0 项返回 null 收口', async () => {
  const h = await fixture();
  h.state.tabs.set('tab-a', tabStub('tab-a', '主机 A'));
  h.state.tabs.set('tab-b', tabStub('tab-b', '主机 B'));
  h.state.tabs.set('tab-c', tabStub('tab-c', '主机 C'));
  h.state.activeTabId = 'tab-b';
  h.strip.scrollWidth = 300;
  h.strip.clientWidth = 100;
  h.bindTabStrip();

  // 关闭非活动标签:不触发 activateTab(activeTabId 不变),列表原地刷新剩余两项
  const before = h.tabListItems();
  const next = await before[2].action.run();
  assert.equal(h.state.tabs.has('tab-c'), false, '对应标签已关闭');
  assert.equal(h.state.activeTabId, 'tab-b', '关闭非活动标签不切换活动标签');
  assert.deepEqual(Array.from(next, (item) => item.label), ['主机 A', '主机 B'], '返回剩余项供原地刷新');

  // 关到不再溢出:返回 null 让 core 收口菜单
  h.strip.scrollWidth = 100;
  h.strip.clientWidth = 100;
  const after = h.tabListItems();
  assert.equal(await after[0].action.run(), null, '不再溢出时收口');
  assert.deepEqual([...h.state.tabs.keys()], ['tab-b']);

  // 只剩最后一个活动标签:关闭后列表为 0 项,返回 null 收口
  h.state.tabs.set('tab-d', tabStub('tab-d', '主机 D'));
  h.state.activeTabId = 'tab-b';
  h.strip.scrollWidth = 300;
  h.strip.clientWidth = 100;
  const last = h.tabListItems();
  assert.equal(await last[0].action.run(), null, '清空后收口');
  assert.equal(h.state.tabs.size, 1, '关闭的是指定 tab-b,tab-d 仍在');
  const finalItem = h.tabListItems()[0];
  assert.equal(await finalItem.action.run(), null, '0 项时收口');
  assert.equal(h.state.tabs.size, 0);
  assert.equal(h.state.activeTabId, null);
});

test('bindTabStrip 将 #btn-tab-list 绑定为右对齐下拉并带空标签文案', async () => {
  const h = await fixture();
  h.bindTabStrip();
  assert.ok(h.captured.menuButton, '按钮已绑定菜单');
  assert.equal(h.captured.menuButton.opts.label, '全部标签');
  assert.equal(h.captured.menuButton.opts.alignRight, true);
  assert.equal(h.captured.menuButton.opts.emptyText, '没有打开的标签');
});

test('关闭当前活动标签时保活下拉并原地返回剩余项,后备标签成为新活动项', async () => {
  const h = await fixture();
  h.state.tabs.set('tab-a', tabStub('tab-a', '主机 A'));
  h.state.tabs.set('tab-b', tabStub('tab-b', '主机 B'));
  h.state.tabs.set('tab-c', tabStub('tab-c', '主机 C'));
  h.state.activeTabId = 'tab-b';
  h.strip.scrollWidth = 300;
  h.strip.clientWidth = 100;
  h.bindTabStrip();
  h.captured.closeCtxMenuCalls = 0;

  const items = h.tabListItems();
  assert.equal(items[1].checked, true);
  const next = await items[1].action.run();
  assert.equal(h.captured.closeCtxMenuCalls, 0, '切后备标签不关闭下拉菜单(keepMenu)');
  assert.equal(h.state.tabs.has('tab-b'), false, '活动标签已关闭');
  assert.equal(h.state.activeTabId, 'tab-a', '活动标签切到剩余首项');
  assert.deepEqual(Array.from(next, (item) => item.label), ['主机 A', '主机 C'], '原地返回剩余项');
  assert.equal(next[0].checked, true, '后备标签成为活动项');
  assert.equal(next[0].key, '✓');
  assert.equal(next[1].checked, false);
  assert.equal(next[1].key, undefined);
});

test('bindTabStrip 显式保存标签条观察器,重复绑定先解绑并可主动清理', async () => {
  const { bindTabStrip, disposeTabStripObservers, resizeObservers, mutationObservers } = await fixture();
  bindTabStrip();
  assert.equal(resizeObservers.length, 1, '应创建 1 个 ResizeObserver');
  assert.equal(mutationObservers.length, 1, '应创建 1 个 MutationObserver');
  bindTabStrip();
  assert.equal(resizeObservers.length, 2, '重复绑定会新建观察器');
  assert.equal(resizeObservers[0].disconnected, true, '重复绑定必须先解绑旧 ResizeObserver');
  assert.equal(mutationObservers[0].disconnected, true, '重复绑定必须先解绑旧 MutationObserver');
  disposeTabStripObservers();
  assert.equal(resizeObservers[1].disconnected, true, 'dispose 必须解绑当前 ResizeObserver');
  assert.equal(mutationObservers[1].disconnected, true, 'dispose 必须解绑当前 MutationObserver');
});

// Batch 4A 拆分回归:split.js 从 sftp.js 拆出后必须显式导入 createFilePaneState,
// 否则 addFilePane() 运行时抛 ReferenceError(生产点「新增文件分屏」直接崩)。
// 用真实门面 + 真实 DOM 桩调用一次,验证返回 kind:'file' 窗格、状态来自 sftp 导入。
test('addFilePane 用真实门面创建 kind:file 窗格,createFilePaneState 已正确导入', async () => {
  const h = await fixture({ realDom: true });
  h.state.paneSeq = 0;
  const tab = {
    id: 'tab-1', panes: new Map(), layout: null, activePaneId: null, sessionId: 's1',
    el: h.document.createElement('div'),
  };
  h.state.tabs.set('tab-1', tab);
  h.state.sessions.set('s1', { sessionId: 's1', tabId: 'tab-1', status: 'connected' });
  h.state.activeTabId = null;

  const pane = h.addFilePane('tab-1');

  assert.ok(pane, 'addFilePane 必须返回窗格,而不是抛 ReferenceError');
  assert.equal(pane.kind, 'file', '新增的是文件分屏窗格');
  assert.equal(pane.fileStateSentinel, 'from-sftp', '窗格状态来自 sftp.createFilePaneState —— 导入已接通');
  assert.equal(tab.panes.get(pane.id), pane, '窗格已登记到标签');
  assert.equal(tab.layout.type, 'leaf', '首个文件分屏建为布局树叶子');
  assert.equal(tab.layout.paneId, pane.id);
  assert.ok(pane.el, '窗格 DOM 已创建');
  assert.equal(tab.activePaneId, pane.id, '新增后成为活动窗格');
});
