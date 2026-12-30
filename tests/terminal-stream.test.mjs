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

test('F-001 刷屏合帧与在途背压:大流量切 rAF 合帧,在途超 512KiB 暂停喂写并在回调后按序恢复', async () => {
  const state = baseState();
  const microtasks = [];
  const rafs = new Map();
  let rafSeq = 0;
  const timers = new Map();
  let timerSeq = 0;
  const stubs = {
    'src/modules/core.js': {
      $: () => null, activeTab: () => null, api: async () => ({}), copyText: (t) => t,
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
  let hub;
  const ns = await loadModule('src/modules/terminal/stream.js', {
    stubs,
    globals: {
      queueMicrotask: (fn) => microtasks.push(fn),
      requestAnimationFrame: (fn) => { const id = ++rafSeq; rafs.set(id, fn); return id; },
      cancelAnimationFrame: (id) => rafs.delete(id),
      setTimeout: (fn, ms) => { const id = ++timerSeq; timers.set(id, { fn, ms }); return id; },
      clearTimeout: (id) => timers.delete(id),
      performance: { now: () => 1000 },
    },
    onModule: (resolved, mod) => { if (resolved === 'src/modules/terminal/hub.js') hub = mod.hub; },
  });
  const drainMicro = () => { while (microtasks.length) microtasks.shift()(); };
  const drainRaf = () => {
    for (const [id, fn] of [...rafs.entries()]) { rafs.delete(id); fn(); }
  };

  const pendingCallbacks = [];
  const written = [];
  const session = {
    sessionId: 'burst-1',
    headless: false,
    term: {
      // 双参签名触发真实 xterm 在途背压追踪
      write(data, cb) {
        written.push(data);
        pendingCallbacks.push(cb);
      },
    },
  };
  hub.visibleSessions = () => [session];

  // 1) 首包走微任务低延迟
  ns.enqueueSshData(session, 'A'.repeat(128 * 1024));
  assert.equal(microtasks.length, 1);
  drainMicro();
  assert.equal(written.length, 1);
  assert.equal(ns.getSshStreamStats(session).inFlightChars, 128 * 1024);

  // 2) 连续刷屏切入 rAF 并受 512 KiB 高水位背压
  for (let i = 0; i < 6; i += 1) {
    ns.enqueueSshData(session, String(i).repeat(128 * 1024));
  }
  assert.equal(microtasks.length, 0, '在途刷屏期间不得再走微任务逐包直写');
  assert.equal(rafs.size, 1, '连续输出应合并到单次 rAF');

  // 逐帧冲刷直至触达 512 KiB 高水位（首包 128K + 3 帧 128K = 512K）
  for (let f = 0; f < 5; f += 1) drainRaf();
  assert.equal(written.length, 4, '触达 512 KiB 高水位后必须暂停继续喂写 xterm');
  assert.equal(ns.getSshStreamStats(session).inFlightChars, 512 * 1024);
  assert.equal(ns.getSshStreamStats(session).queuedChars, 3 * 128 * 1024);

  // 3) 释放 xterm 解析回调后自动恢复按序写入
  while (pendingCallbacks.length > 0 || rafs.size > 0) {
    if (pendingCallbacks.length > 0) pendingCallbacks.shift()();
    drainRaf();
  }
  assert.equal(written.length, 7, '背压释放后全部 7 块按 FIFO 完整写入');
  assert.equal(written.slice(1).map((s) => s[0]).join(''), '012345');
  assert.equal(ns.getSshStreamStats(session).inFlightChars, 0);
  assert.equal(ns.getSshStreamStats(session).queuedChars, 0);

  // 4) 不可见后台会话改走 64ms 降频定时器,显式 flushSshData 可立即冲刷
  const bg = { sessionId: 'bg-1', headless: false, term: { write(data) { written.push(data); } } };
  ns.enqueueSshData(bg, 'X'.repeat(8192));
  assert.equal(timers.size, 1, '后台不可见会话应走降频定时合批');
  assert.equal([...timers.values()][0].ms, ns.SSH_STREAM_HIDDEN_FLUSH_MS);
  ns.flushSshData(bg);
  assert.equal(timers.size, 0, '切回前台主动 flush 必须取消挂起定时器');
  assert.equal(written.at(-1).length, 8192);

  // 5) Sol R1 Major #7: 常规写入与显式 flushSshData 均不得越过 512 KiB 真实 UTF-8 字节上限
  const cbs2 = [];
  const writes2 = [];
  let maxInFlight = 0;
  const s2 = {
    sessionId: 'strict-bp',
    headless: false,
    term: {
      write(data, cb) {
        writes2.push(data);
        cbs2.push(cb);
      },
    },
  };
  hub.visibleSessions = () => [s2];
  // 先送 1 字节，再连续压入 3 字节中文字符（总计 > 768 KiB UTF-8）
  ns.enqueueSshData(s2, '!');
  drainMicro();
  assert.equal(ns.getSshStreamStats(s2).inFlightBytes, 1);
  // 262144 个 '汉' = 786432 UTF-8 字节（768 KiB）
  ns.enqueueSshData(s2, '汉'.repeat(262144));
  for (let i = 0; i < 10; i += 1) {
    drainRaf();
    maxInFlight = Math.max(maxInFlight, ns.getSshStreamStats(s2).inFlightBytes);
  }
  assert.ok(
    maxInFlight <= ns.SSH_STREAM_HIGH_WATER_BYTES,
    `常规写入在途 UTF-8 字节不得越过 512 KiB，实际 ${maxInFlight}`,
  );
  // 此时显式 flushSshData（切回前台/断开前冲刷）仍严守 512 KiB 上限，余量留给回调按序排空
  ns.flushSshData(s2);
  maxInFlight = Math.max(maxInFlight, ns.getSshStreamStats(s2).inFlightBytes);
  assert.ok(
    maxInFlight <= ns.SSH_STREAM_HIGH_WATER_BYTES,
    `显式 flushSshData 在途 UTF-8 字节不得越过 512 KiB，实际 ${maxInFlight}`,
  );
  assert.ok(ns.getSshStreamStats(s2).queuedBytes > 0, '超出 512 KiB 的余量应留在队列待回调排空');
  while (cbs2.length > 0 || rafs.size > 0) {
    if (cbs2.length > 0) cbs2.shift()();
    drainRaf();
    maxInFlight = Math.max(maxInFlight, ns.getSshStreamStats(s2).inFlightBytes);
  }
  assert.ok(maxInFlight <= ns.SSH_STREAM_HIGH_WATER_BYTES);
  assert.equal(writes2.join(''), '!' + '汉'.repeat(262144), '所有多字节输出必须无损按序排空');

  // 6) Sol R1 Minor #2: 切到纯 RDP/VNC 标签后 visibleSessions() 合法返回 []，后台 SSH 走降频定时而非前台微任务
  state.tabs.set('tab-rdp', { id: 'tab-rdp', kind: 'rdp' });
  hub.visibleSessions = () => [];
  const hiddenSsh = {
    sessionId: 'ssh-behind-rdp',
    tabId: 'tab-ssh',
    headless: false,
    term: { write(data) { written.push(data); } },
  };
  const beforeTimers = timers.size;
  ns.enqueueSshData(hiddenSsh, 'hello');
  assert.equal(microtasks.length, 0, '纯 RDP/VNC 标签下后台 SSH 不得走前台微任务');
  assert.equal(timers.size, beforeTimers + 1, '后台 SSH 应走 64ms 降频定时器');
  ns.flushSshData(hiddenSsh, { discard: true });

  // 7) Sol R4 #3: 后台 64ms 节拍下 ~4 MiB/s 持续输入（xterm 即时解析）零积压；
  //    且当 xterm 停滞在 512 KiB 在途时，queuedBytes 严格受 2 MiB 硬上限约束不无限增长。
  let fastWrites = 0;
  let maxHiddenInFlight = 0;
  const hiddenFast = {
    sessionId: 'ssh-hidden-fast',
    tabId: 'tab-ssh',
    headless: false,
    term: {
      write(data, cb) {
        fastWrites += data.length;
        maxHiddenInFlight = Math.max(maxHiddenInFlight, ns.getSshStreamStats(hiddenFast).inFlightBytes);
        cb();
      },
    },
  };
  for (let tick = 0; tick < 40; tick += 1) {
    // 每 64ms 收到 256 KiB（≈ 4 MiB/s）
    ns.enqueueSshData(hiddenFast, 'K'.repeat(256 * 1024));
    for (const [id, t] of [...timers.entries()]) { timers.delete(id); t.fn(); }
  }
  assert.equal(fastWrites, 40 * 256 * 1024, '后台 4 MiB/s 持续输入在 xterm 正常解析下应零丢失全部排空');
  assert.equal(ns.getSshStreamStats(hiddenFast).queuedBytes, 0, '不得在 64ms 节拍下积压数十 MiB');
  assert.equal(ns.getSshStreamStats(hiddenFast).droppedBytes, 0);
  assert.ok(maxHiddenInFlight <= ns.SSH_STREAM_HIGH_WATER_BYTES);

  // xterm 解析停滞时，6 MiB 洪泛输入必须严格受 SSH_STREAM_MAX_QUEUED_BYTES (2 MiB) 封顶
  const stalledCbs = [];
  const hiddenStalled = {
    sessionId: 'ssh-hidden-stalled',
    tabId: 'tab-ssh',
    headless: false,
    term: {
      write(_data, cb) { stalledCbs.push(cb); },
    },
  };
  for (let i = 0; i < 48; i += 1) {
    ns.enqueueSshData(hiddenStalled, String.fromCharCode(65 + (i % 26)).repeat(128 * 1024));
    const st = ns.getSshStreamStats(hiddenStalled);
    assert.ok(
      st.queuedBytes <= ns.SSH_STREAM_MAX_QUEUED_BYTES,
      `queuedBytes 不得超过 2 MiB 硬上限，实际 ${st.queuedBytes}`,
    );
  }
  assert.ok(ns.getSshStreamStats(hiddenStalled).droppedBytes > 0, '超过 2 MiB 硬上限应记录裁剪字节数');
  ns.flushSshData(hiddenStalled, { discard: true });
});

test('F-001 真实 @xterm/xterm 解析器回归: 队列裁剪丢弃 OSC 结束符后注入 VT 复位,保留尾部提示符正常显示', async () => {
  const { default: xtermPkg } = await import('@xterm/xterm');
  const { Terminal } = xtermPkg;
  const state = baseState();
  state.tabs.set('tab-rdp', { id: 'tab-rdp', kind: 'rdp' });
  const microtasks = [];
  const rafs = new Map();
  let rafSeq = 0;
  const timers = new Map();
  let timerSeq = 0;
  let hub;
  const ns = await loadModule('src/modules/terminal/stream.js', {
    stubs: {
      'src/modules/core.js': {
        $: () => null, activeTab: () => null, api: async () => ({}), copyText: (t) => t,
        hasOpenModal: () => false, openExternalLink() {}, toast() {}, state,
      },
    },
    globals: {
      queueMicrotask: (fn) => microtasks.push(fn),
      requestAnimationFrame: (fn) => { const id = ++rafSeq; rafs.set(id, fn); return id; },
      cancelAnimationFrame: (id) => rafs.delete(id),
      setTimeout: (fn, ms) => { const id = ++timerSeq; timers.set(id, { fn, ms }); return id; },
      clearTimeout: (id) => timers.delete(id),
      performance: { now: () => 2000 },
    },
    onModule: (resolved, mod) => { if (resolved === 'src/modules/terminal/hub.js') hub = mod.hub; },
  });

  // 为真实 @xterm/xterm Terminal 提供最小无头浏览器全局
  const prevWin = globalThis.window;
  const prevSelf = globalThis.self;
  const prevDoc = globalThis.document;
  globalThis.window = globalThis;
  globalThis.self = globalThis;
  globalThis.document = {
    createElement: () => ({ style: {}, getContext: () => null, classList: { add() {}, remove() {} } }),
  };

  const realTerm = new Terminal({ cols: 80, rows: 10, allowProposedApi: true });
  try {
    // 先把真实 xterm 推入未闭合的 OSC 状态（等待 1 字节 BEL \x07）
    await new Promise((resolve) => realTerm.write('\x1b]0;long-title-unterminated', resolve));

    const heldCbs = [];
    const session = {
      sessionId: 'real-xterm-osc',
      tabId: 'tab-ssh',
      headless: false,
      term: {
        write(data, cb) {
          realTerm.write(data, () => {
            heldCbs.push(cb);
          });
        },
      },
    };
    hub.visibleSessions = () => [];

    // 入队 1 字节 OSC 结束符 BEL + 2 MiB 载荷（正好超限 1 字节，精准裁掉 1 字节 BEL）
    const tailMarker = 'PROMPT_RECOVERED$ ';
    const filler = ' '.repeat(ns.SSH_STREAM_MAX_QUEUED_BYTES - tailMarker.length);
    ns.enqueueSshData(session, '\x07');
    ns.enqueueSshData(session, filler + tailMarker);
    assert.equal(ns.getSshStreamStats(session).droppedBytes, 1, '精准复现只裁掉 1 字节 OSC 结束符');

    // 排空所有挂起定时器与真实 xterm 回调
    let guard = 0;
    while ((timers.size > 0 || rafs.size > 0 || heldCbs.length > 0 || ns.getSshStreamStats(session).queuedBytes > 0) && guard++ < 50) {
      for (const [id, t] of [...timers.entries()]) { timers.delete(id); t.fn(); }
      for (const [id, fn] of [...rafs.entries()]) { rafs.delete(id); fn(); }
      await new Promise((r) => setTimeout(r, 5));
      while (heldCbs.length > 0) heldCbs.shift()();
    }

    const buf = realTerm.buffer.active;
    const lines = [];
    for (let y = 0; y < buf.length; y += 1) {
      const line = buf.getLine(y)?.translateToString(true) || '';
      if (line) lines.push(line);
    }
    assert.ok(
      lines.some((l) => l.includes(tailMarker.trim())),
      `裁掉 OSC 结束符后注入 VT 复位必须让真实 xterm 正常渲染保留尾部提示符，实际尾部行: ${JSON.stringify(lines.slice(-5))}`,
    );
  } finally {
    realTerm.dispose();
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
    if (prevSelf === undefined) delete globalThis.self; else globalThis.self = prevSelf;
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
  }
});
