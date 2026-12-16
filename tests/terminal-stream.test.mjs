// ssh:data 微批合帧 / 采集环形缓冲 / 关闭清理 的专项回归。
//
// 这两块逻辑拆到 terminal/session.js 与 terminal/features.js 后各是一次真实的
// 性能/泄漏修复,这里用 vm-module-loader 加载真实子模块,只注入外部边界,
// 钉住三件事:同会话突发包严格 FIFO 且每窗口只写一次、会话关闭丢弃积压并解绑
// 选中悬浮解释的监听、采集素材只保留尾部 6000 字符且不再逐包复制字符串。
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadModule } from './helpers/vm-module-loader.mjs';

function baseState() {
  return {
    sessions: new Map(), tabs: new Map(), metrics: new Map(),
    broadcast: null, activeId: null, activeTabId: null,
    workspace: { mode: 'single', layout: null },
  };
}

async function loadSessionModule() {
  const state = baseState();
  const microtasks = [];
  const timers = [];
  const stubs = {
    'src/modules/core.js': {
      $: (sel) => (sel === '#welcome' ? { classList: { toggle() {}, add() {}, remove() {} } } : null),
      activeTab: () => null, api: async () => ({}), copyText: (t) => t,
      hasOpenModal: () => false, openExternalLink() {}, toast() {}, state,
    },
    'src/modules/keymap.js': { accelOf: () => '', appShortcutOf: () => false, matchAction: () => false },
    'src/modules/monitor.js': { dropSessionMetrics() {}, renderMonitorBar() {}, renderMonitorDrawer() {} },
    'src/modules/sftp.js': { syncFilePaneTerminalEntries() {} },
    'src/modules/file-transfer.js': { confirmTransferInterrupt: async () => true },
    '@xterm/xterm': { Terminal: class {} },
    '@xterm/addon-fit': { FitAddon: class {} },
    '@xterm/addon-search': { SearchAddon: class {} },
    '@xterm/addon-web-links': { WebLinksAddon: class {} },
    '@xterm/addon-image': { ImageAddon: class {} },
    'src/modules/theme.js': { clampTermFontSize: (n) => n, termFontStack: () => '', termTheme: () => ({}) },
  };
  const globals = {
    crypto: globalThis.crypto,
    queueMicrotask: (fn) => microtasks.push(fn),
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout() {},
    setInterval: (fn) => { timers.push(fn); return timers.length; },
    clearInterval() {},
    window: {}, document: { querySelector: () => null, createElement: () => ({ style: {}, classList: { add() {}, remove() {} } }), body: { appendChild() {} } },
    CustomEvent: class {},
    requestAnimationFrame: () => 1, cancelAnimationFrame() {},
  };
  let hub;
  const ns = await loadModule('src/modules/terminal/session.js', {
    stubs, globals,
    onModule: (resolved, mod) => { if (resolved === 'src/modules/terminal/hub.js') hub = mod.hub; },
  });
  // 只加载了 session.js:其余域的调用表项用可观测空实现补齐,便于断言调用。
  const hubCalls = [];
  const noops = ['stopSessionLog', 'resetCommandCapture', 'detachWebgl', 'setBroadcast', 'refreshBroadcast',
    'closeTab', 'syncTabChrome', 'renderLayout', 'updateWelcome', 'syncFocusedPane', 'syncAllPaneStatusBanners',
    'removePaneFromTab', 'reflowIfSplitting', 'activatePane', 'firstLeafPaneId', 'isDesktopKind', 'loadSessionLogState',
    'syncWebglForVisibility', 'updateStatusbar', 'hideGhost', 'refreshGhost', 'bindSelectionExplain',
    'paneOwner', 'firstEmptyLeaf', 'reorderTabs'];
  for (const name of noops) if (!hub[name]) hub[name] = (...args) => { hubCalls.push([name, args]); };
  hub.visibleSessions = () => [];
  hub.disconnectSession = (id) => hubCalls.push(['disconnectSession', [id]]);
  hub.releaseSelectionExplain = (session) => hubCalls.push(['releaseSelectionExplain', [session]]);
  const drain = () => { let i = 0; while (microtasks.length && i++ < 100) microtasks.shift()(); };
  return { ns, state, hub, hubCalls, drain, timers };
}

function makeSession(state, id = 's1') {
  const writes = [];
  const session = {
    sessionId: id, writes,
    term: {
      write: (data) => writes.push(data),
      buffer: { active: { length: 0, getLine: () => null } },
      cols: 80, rows: 24, refresh() {}, resize() {},
      onSelectionChange: () => ({ dispose() {} }), onScroll: () => ({ dispose() {} }),
      getSelection: () => '',
    },
    pane: { isConnected: true },
    fit: { fit() {} },
    status: 'connected', tabId: null, paneId: null, headless: true,
    collectOutput: false, seqFilter: null, pendingFirstPaint: false, _paintTimer: null,
  };
  state.sessions.set(id, session);
  return session;
}

test('ssh:data 同会话突发包合并成一次写入且严格 FIFO', async () => {
  const { ns, state, drain } = await loadSessionModule();
  const s = makeSession(state);
  ns.enqueueSshData(s, 'a');
  ns.enqueueSshData(s, 'b');
  ns.enqueueSshData(s, 'c');
  assert.equal(s.writes.length, 0, '同一微任务窗口内不能逐包写 term');
  drain();
  assert.deepEqual(s.writes, ['abc'], '窗口内多包必须合成一次顺序写入');
  ns.enqueueSshData(s, 'd');
  ns.enqueueSshData(s, 'e');
  drain();
  assert.deepEqual(s.writes, ['abc', 'de'], '下一窗口重新合批,顺序不串');
});

test('ssh:data 连续 N 包只调度一次微任务', async () => {
  const { ns, state, drain } = await loadSessionModule();
  const s = makeSession(state);
  for (const chunk of ['1', '2', '3', '4', '5', '6']) ns.enqueueSshData(s, chunk);
  drain();
  assert.deepEqual(s.writes, ['123456']);
  assert.equal(s.writes.length, 1);
});

test('会话关闭时立即丢弃积压数据,不写进随后 dispose 的 term', async () => {
  const { ns, state, drain } = await loadSessionModule();
  const s = makeSession(state);
  s.headless = false;
  s.term.dispose = () => { s.disposed = true; };
  ns.enqueueSshData(s, 'stale-output');
  ns.closeSession('s1', { checkTransfers: false });
  assert.equal(s.writes.length, 0, '关闭时积压数据必须丢弃');
  assert.equal(s.disposed, true, 'term 仍要正常 dispose');
  assert.equal(state.sessions.has('s1'), false);
  drain();
  assert.equal(s.writes.length, 0, '已丢弃的批次不得在之后的微任务里补写');
});

test('closeSession 显式解绑选中悬浮解释与 pane 滚动监听', async () => {
  const { ns, state, hubCalls } = await loadSessionModule();
  const s = makeSession(state);
  s.headless = false;
  ns.closeSession('s1', { checkTransfers: false });
  const released = hubCalls.filter(([name]) => name === 'releaseSelectionExplain').map(([, args]) => args[0]);
  assert.deepEqual(released, [s], 'closeSession 必须调用 releaseSelectionExplain(session)');
  const disconnected = hubCalls.filter(([name]) => name === 'disconnectSession').map(([, args]) => args[0]);
  assert.deepEqual(disconnected, ['s1'], '关闭会话仍要断开底层连接');
  assert.equal(state.sessions.has('s1'), false);
});

test('采集素材用块数组只保留尾部 6000 字符', async () => {
  const { ns } = await loadSessionModule();
  const s = { seqFilter: null, collectOutput: true };
  ns.initOutputBuffer(s);
  ns.appendCollectedOutput(s, 'a'.repeat(4000));
  ns.appendCollectedOutput(s, 'b'.repeat(4000));
  assert.equal(s.lastOutput.length, 6000, 'lastOutput 必须截到尾部 6000 字符');
  assert.equal(s.lastOutput, 'a'.repeat(2000) + 'b'.repeat(4000), '保留的是尾部,前缀被丢弃');
  assert.equal(s.outputLength, 6000);
  assert.ok(Array.isArray(s.outputChunks) && s.outputChunks.length >= 1, '内部保持块数组,而不是每包重拼整串');
  ns.appendCollectedOutput(s, 'c'.repeat(10000));
  assert.equal(s.lastOutput.length, 6000);
  assert.equal(s.lastOutput, 'c'.repeat(6000), '单包超长时同样只留尾部 6000');
});

test('首个数据块冲刷后清掉 pendingFirstPaint 标记', async () => {
  const { ns, state, drain } = await loadSessionModule();
  const s = makeSession(state);
  s.pendingFirstPaint = true;
  ns.enqueueSshData(s, 'hello');
  drain();
  assert.equal(s.pendingFirstPaint, false, '首帧重算只做一次,标记必须翻掉');
  assert.deepEqual(s.writes, ['hello']);
});

test('releaseSelectionExplain 移除 pane scroll 监听、取消挂起 scrollFrame 并收起气泡', async () => {
  const disposed = [];
  const removed = [];
  const bubbleClasses = new Set();
  const bubble = {
    style: {},
    classList: {
      add: (name) => bubbleClasses.add(name),
      remove: (name) => bubbleClasses.delete(name),
      contains: (name) => bubbleClasses.has(name),
      toggle() {},
    },
    setAttribute() {}, addEventListener() {}, appendChild() {},
    offsetWidth: 28, offsetHeight: 28,
  };
  const globals = {
    crypto: globalThis.crypto,
    window: { innerWidth: 1200 },
    document: { body: { appendChild() {} }, createElement: () => bubble },
    requestAnimationFrame: () => 7,
    cancelAnimationFrame: (id) => disposed.push(['raf', id]),
    setTimeout: () => 0, clearTimeout() {}, CustomEvent: class {},
  };
  const stubs = {
    'src/modules/core.js': { $: () => null, api: async () => ({}), closeModal() {}, hasOpenModal: () => false, openModal() {}, state: baseState(), toast() {} },
    'src/shared/icons.js': { icon: () => '' },
    'src/shared/host-util.js': { escapeHtml: (s) => String(s) },
    'src/modules/rdp.js': { activeRdpPane: () => null, setRdpReadOnly() {} },
    'src/modules/vnc.js': { activeVncPane: () => null, setVncReadOnly() {} },
  };
  let hub;
  const fns = await loadModule('src/modules/terminal/features.js', {
    stubs, globals,
    onModule: (resolved, mod) => { if (resolved === 'src/modules/terminal/hub.js') hub = mod.hub; },
  });
  const paneListeners = [];
  const session = {
    paneId: 'pane-1',
    pane: {
      isConnected: true,
      getBoundingClientRect: () => ({ left: 0, top: 0 }),
      addEventListener: (type, handler, capture) => paneListeners.push({ type, handler, capture }),
      removeEventListener: (type, handler, capture) => removed.push({ type, handler, capture }),
    },
    term: {
      getSelection: () => 'hello world',
      onSelectionChange: (fn) => { session._selFn = fn; return { dispose: () => disposed.push(['sel']) }; },
      onScroll: (fn) => { session._scrollFn = fn; return { dispose: () => disposed.push(['scroll']) }; },
      rows: 24, cols: 80,
      buffer: { active: { viewportY: 0 } },
      _core: { _selectionService: { selectionEnd: [3, 2] } },
      element: { querySelector: (sel) => (sel === '.xterm-rows' ? { getBoundingClientRect: () => ({ width: 800, height: 384 }) } : null) },
    },
  };
  if (hub) hub.focusedPaneId = () => 'pane-1';
  fns.bindSelectionExplain(session);
  assert.equal(paneListeners.length, 1, '绑定后应有 1 个 pane scroll 监听');
  assert.equal(paneListeners[0].type, 'scroll');

  // 触发有效选区 → 气泡显示且归属该会话
  session._selFn();
  assert.equal(bubbleClasses.has('show'), true, '有效选区应显示悬浮气泡');

  // pane 滚动 → 挂起一帧 rAF(scrollFrame = 7)
  paneListeners[0].handler();

  // 清理:必须取消挂起的 rAF 并收起气泡
  fns.releaseSelectionExplain(session);
  assert.deepEqual(disposed.filter((d) => d[0] === 'raf'), [['raf', 7]], '必须 cancelAnimationFrame(挂起的 scrollFrame)');
  assert.equal(bubbleClasses.has('show'), false, '清理后气泡必须收起(移除 show)');

  assert.equal(removed.length, 1, '解绑后必须移除 pane scroll 监听');
  assert.equal(removed[0].handler, paneListeners[0].handler, '移除的必须是同一个 handler 引用');
  assert.equal(removed[0].capture, true);
  assert.deepEqual(disposed.filter((d) => d[0] === 'sel'), [['sel']], 'xterm 选区订阅必须 dispose');
  assert.deepEqual(disposed.filter((d) => d[0] === 'scroll'), [['scroll']], 'xterm 滚动订阅必须 dispose');
  // 再解一次不报错(幂等)
  fns.releaseSelectionExplain(session);
});
