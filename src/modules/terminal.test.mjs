// 终端控制器单测:用 vm-module-loader 直接加载真实的 terminal.js 门面及其
// ./terminal/* 子模块,只把外部边界(core/xterm/DOM/monitor/sftp/rdp/vnc 等)注入
// 为 stub。跨子模块调用统一走 terminal/hub.js 调用表,测试通过覆盖表项注入替身
// (等价于拆分前直接改写模块内函数的做法),不对任何既有用例做弱化。
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadModule } from '../../tests/helpers/vm-module-loader.mjs';
import * as layout from './terminal-layout.js';
import { parseFpError, stripFpMark } from './core.js';
import * as cmdline from '../shared/cmdline.js';
import * as termText from '../shared/term-text.js';
import * as termSuggest from '../shared/term-suggest.js';
import * as fmt from '../shared/format.js';
import * as theme from './theme.js';
import xtermPkg from '@xterm/xterm';

async function harness({ renderStatusbar = false, terminal = null, clock = null, stubLog = true } = {}) {
  const calls = [], timers = new Map(), notices = [], closedTabs = [], confirmations = [], elements = new Map(), reveals = [], drawerRenders = [];
  let timerSeq = 0, modal = false, password = 'quick-secret', confirm = false, implementation = async () => ({});
  const element = (selector) => {
    if (!elements.has(selector)) {
      const classes = new Set();
      elements.set(selector, { textContent: '', className: '', disabled: false, title: '', classes,
        classList: { add: (name) => classes.add(name), toggle: (name, enabled) => enabled ? classes.add(name) : classes.delete(name) } });
    }
    return elements.get(selector);
  };
  const state = { sessions: new Map(), tabs: new Map(), hosts: [], activeId: null, activeTabId: 'tab-a', broadcast: null, metrics: new Map(), paneSeq: 0, tabSeq: 0 };
  const tab = { id: 'tab-a', el: element('tab-a'), panes: new Map(), layout: null };
  state.tabs.set(tab.id, tab);
  const paneElement = () => {
    const children = [];
    const classes = new Set();
    const el = { children, isConnected: true, dataset: {}, innerHTML: '', title: '', className: '', textContent: '', _parent: null, style: {}, focusCount: 0,
      focus() { el.focusCount++; },
      // Ghost Text 层要读写 class/style/属性:按 DOM 语义给出最小实现
      classList: { add: (n) => classes.add(n), remove: (n) => classes.delete(n), contains: (n) => classes.has(n), toggle() {} },
      setAttribute() {}, removeAttribute() {}, addEventListener() {},
      appendChild(c) { children.push(c); if (c && typeof c === 'object') c._parent = el; return c; },
      append(...cs) { for (const c of cs) el.appendChild(c); },
      replaceChildren(...cs) { children.length = 0; children.push(...cs); for (const c of cs) if (c && typeof c === 'object') c._parent = el; },
      remove() {
        el.isConnected = false;
        const p = el._parent;
        if (p && Array.isArray(p.children)) { const i = p.children.indexOf(el); if (i >= 0) p.children.splice(i, 1); }
        el._parent = null;
      },
      // 断开横幅按 className 复用既有元素;其余选择器(窗格按钮等)落空即可。
      querySelector(sel) {
        const cls = String(sel).slice(1);
        return children.find((c) => String(c.className || '').split(' ').includes(cls)) || null;
      },
      getBoundingClientRect: () => ({ width: 640, height: 360 }) };
    return el;
  };
  class Terminal {
    constructor() {
      this.modes = { bracketedPasteMode: false }; this.focusCount = 0;
      this.parser = { csi: [], registerOscHandler() {}, registerCsiHandler(id, fn) { this.csi.push([id, fn]); } };
      // 真实 xterm 有的私有通路:terminal.js 用它区分"用户输入 / 终端自动应答"。
      // 这里保留同样的形状,供自动应答用例驱动 triggerDataEvent。
      this._core = { coreService: { triggerDataEvent: (data) => { if (this.data) this.data(data); } } };
      // Ghost Text 需要的终端形状:缓冲区/几何/字体/事件订阅(不含 buffer.normal,
      // canVerify 仍为假 —— 这些用例不测屏幕采集的那条验证链路)。
      this.cols = 80; this.rows = 24;
      this.options = { fontSize: 13, fontFamily: 'ghost-mono', cursorStyle: 'block' };
      this.buffer = { active: { type: 'normal', cursorX: 0, cursorY: 0, viewportY: 0, baseY: 0 }, onBufferChange() {} };
      this.writeParsedHandlers = []; this.scrollHandlers = []; this.keyHandler = null;
    }
    /// 模拟 xterm 的能力查询应答:wasUserInput 为假
    autoReply(data) { this._core.coreService.triggerDataEvent(data, false); }
    /// 模拟真实按键:wasUserInput 为真
    userInput(data) { this._core.coreService.triggerDataEvent(data, true); }
    loadAddon() {} open() {} onData(fn) { this.data = fn; }
    attachCustomKeyEventHandler(fn) { this.keyHandler = fn; }
    onWriteParsed(fn) { this.writeParsedHandlers.push(fn); }
    onLineFeed() {}
    onScroll(fn) { this.scrollHandlers.push(fn); }
    registerMarker() { return null; }
    /// 回显落地后 xterm 会触发 onWriteParsed
    fireWriteParsed() { for (const fn of this.writeParsedHandlers) fn(); }
    fireScroll() { for (const fn of this.scrollHandlers) fn(); }
    setCursor(cursorX, cursorY = 0) { Object.assign(this.buffer.active, { cursorX, cursorY }); }
    focus() { this.focusCount++; } dispose() {}
    paste() { throw new Error('command blocks must not use paste'); }
    input() { throw new Error('command blocks must not use input'); }
  }
  class Addon { fit() {} onContextLoss() {} }
  const buildFilePaneCalls = [], disposedDesktop = [];
  const stubs = {
    'src/modules/core.js': {
      state, activeTab: () => state.tabs.get(state.activeTabId),
      $: (selector) => selector === '#layout-root'
        ? { clientWidth: 1300, clientHeight: 555, style: {}, appendChild() {}, classList: { add() {}, remove() {}, toggle() {} } }
        : element(selector),
      api: async (name, payload) => { calls.push({ name, payload }); return implementation(name, payload); },
      hasOpenModal: () => modal, isAppModifier: (event) => !!event.metaKey,
      parseFpError, stripFpMark, toast: (...args) => notices.push(args),
      askPrompt: async () => password,
      askConfirm: async (message, options) => { confirmations.push({ message, options }); return confirm; },
      copyText: (t) => t, bindMenuButton() {}, closeCtxMenu() {}, closeModal() {}, openModal() {}, showCtxMenu() {}, openExternalLink() {},
    },
    'src/shared/icons.js': { icon: () => '' },
    'src/shared/menu-spec.js': { ctxSections: () => [] },
    'src/modules/keymap.js': { accelOf: () => '', appShortcutOf: () => false, matchAction: () => false },
    'src/modules/commands.js': { bindCommandButton() {}, commandMenuItem: () => null, refreshCommandStates() {} },
    'src/modules/split-layout-renderer.js': { renderSplitTree: () => null, replaceLayoutContent() {} },
    'src/modules/terminal-workspace.js': { planWorkspace: () => null, renderWorkspaceTree() {}, syncWorkspaceChrome() {}, tabMinimum: () => 0, workspaceSignature: () => '' },
    'src/shared/host-util.js': { escapeHtml: (s) => String(s ?? ''), groupOf: () => 'default', hostAddressLabel: (h) => `${h?.username ?? ''}@${h?.host ?? ''}:${h?.port ?? ''}` },
    'src/shared/palette-match.js': { rankItems: (items) => items },
    'src/modules/monitor.js': { dropSessionMetrics() {}, renderMonitorBar() {}, renderMonitorDrawer() { drawerRenders.push(state.activeId); } },
    'src/modules/sftp.js': { buildFilePane: (paneObj) => { buildFilePaneCalls.push(!!(paneObj && paneObj.el)); }, initFilePane: async () => {}, createFilePaneState: () => ({}), syncFilePanesForSession() {}, syncFilePaneTerminalEntries() {}, syncFilePaneTerminalEntry() {} },
    'src/modules/rdp.js': { RDP_COMBOS: [], activeRdpPane: () => null, buildRdpPane() {}, connectRdpPane: async () => {}, createRdpPaneState: () => ({}), disposeRdpPane: (paneObj) => { disposedDesktop.push(['rdp', paneObj?.id]); }, rdpPanesIn: () => [], reconnectRdpPane: async () => {}, renderRdpOverlay() {}, sendRdpCombo() {}, setRdpReadOnly() {}, updateRdpStatusbar() {} },
    'src/modules/vnc.js': { MAC_VNC_SHORTCUTS: [], activeVncPane: () => null, buildVncPane() {}, connectVncPane: async () => {}, createVncPaneState: () => ({}), disposeVncPane: (paneObj) => { disposedDesktop.push(['vnc', paneObj?.id]); }, sendVncShortcut() {}, setVncReadOnly() {}, updateVncStatusbar() {}, vncPanesIn: () => [], reconnectVncPane: async () => {} },
    'src/modules/file-transfer.js': { confirmTransferInterrupt: async () => true, revealLocalPath: async (path) => { reveals.push(path); return true; } },
    'src/modules/cast-player.js': { openCastPlayer() {} },
    'src/shared/drag.js': { startMouseDrag() {} },
    '@xterm/xterm': { Terminal: terminal || Terminal },
    '@xterm/addon-fit': { FitAddon: Addon },
    '@xterm/addon-search': { SearchAddon: Addon },
    '@xterm/addon-web-links': { WebLinksAddon: Addon },
    '@xterm/addon-webgl': { WebglAddon: Addon },
    '@xterm/addon-image': { ImageAddon: Addon },
    'src/modules/theme.js': { ...theme, termTheme: (k) => theme.termTheme(k, state), applyTheme: (k) => theme.applyTheme(k, state) },
  };
  const windowListeners = new Map();
  const globals = {
    state, crypto: globalThis.crypto, console,
    Terminal: terminal || Terminal, FitAddon: Addon, SearchAddon: Addon, WebLinksAddon: Addon, WebglAddon: Addon, ImageAddon: Addon,
    window: {
      addEventListener(type, fn) {
        if (!windowListeners.has(type)) windowListeners.set(type, new Set());
        windowListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) { windowListeners.get(type)?.delete(fn); },
      dispatchEvent(ev) {
        for (const fn of windowListeners.get(ev?.type) || []) fn(ev);
      },
      innerWidth: 1300, innerHeight: 800,
    },
    document: {
      body: { classList: { add() {}, remove() {}, toggle() {} }, appendChild() {}, querySelector: () => null },
      documentElement: {}, dispatchEvent() {}, addEventListener() {}, querySelector: () => null, createElement: paneElement,
    },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    navigator: { clipboard: { readText: async () => '' } },
    ...(clock ? { Date: class extends Date { static now() { return clock.now; } } } : {}),
    setTimeout: (fn, delay) => { const id = ++timerSeq; timers.set(id, { fn, delay }); return id; },
    clearTimeout: (id) => timers.delete(id),
    setInterval: () => ++timerSeq, clearInterval() {},
  };
  let hub, statusNs, inlineNs;
  const ns = await loadModule('src/modules/terminal.js', {
    stubs, globals,
    onModule: (resolved, mod) => {
      if (resolved === 'src/modules/terminal/hub.js') hub = mod.hub;
      else if (resolved === 'src/modules/terminal/status.js') statusNs = mod;
      else if (resolved === 'src/modules/terminal/inline.js') inlineNs = mod;
    },
  });
  // 跨子模块调用替身:与拆分前直接在模块内改写函数等价
  Object.assign(hub, {
    updateTab: () => {},
    updateStatusbar: renderStatusbar ? hub.updateStatusbar : () => {},
    refreshBroadcast: () => {},
    scheduleResizeSync: () => {},
    closeTab: (id) => closedTabs.push(id),
    createTab: () => state.tabs.get('tab-a'),
    renderLayout: () => {},
    syncTabChrome: () => {},
    updateWelcome: () => {},
    appShortcutOf: () => false,
    matchAction: () => false,
    createSession: (host) => addSession(host),
    makePaneEl: paneElement,
    appendPaneButtons: () => {},
  });
  if (stubLog) Object.assign(hub, { loadSessionLogState: () => {}, stopLogIfActive: () => {} });
  const subject = {
    ...ns,
    createInputSession: ns.createSession,
    // 拆分后仍是域内实现、但不由门面导出的函数,测试按模块命名空间取真实实现
    runSessionConnection: statusNs.runSessionConnection,
    consumeCommandKeys: inlineNs.consumeCommandKeys,
    setAltScreen: inlineNs.setAltScreen,
    ghostHistory: inlineNs.ghostHistory,
    quickGhostHistory: inlineNs.quickGhostHistory,
    ghostHistoryOf: inlineNs.ghostHistoryOf,
    rememberGhostHistory: inlineNs.rememberGhostHistory,
    clearGhostHistory: inlineNs.clearGhostHistory,
    GHOST_HOST_CACHE_LIMIT: inlineNs.GHOST_HOST_CACHE_LIMIT,
    dispatchWindowEvent: (ev) => globals.window.dispatchEvent(ev),
  };
  function addSession(host = { id: 'host-a', host: 'example.invalid', username: 'root', port: 22 }) {
    const s = {
      sessionId: `session-${state.sessions.size}`, host, term: new Terminal(), pane: paneElement(),
      histBuf: '', lastCmd: '', lastOutput: '', collectOutput: false,
      fit: { fit() { throw new Error('unexpected fit'); } }, paneId: `mock-pane-${state.sessions.size}`,
      tabId: 'tab-a', status: 'disconnected', readOnly: false, reconnectAttempt: 0, connectionEpoch: 0,
      connection: host.quick ? { kind: 'quick', host: { ...host } } : { kind: 'saved', hostId: host.id },
    };
    state.sessions.set(s.sessionId, s); state.activeId = s.sessionId;
    tab.panes.set(s.paneId, { id: s.paneId, sessionId: s.sessionId, el: s.pane });
    const leaf = { type: 'leaf', paneId: s.paneId };
    tab.layout = tab.layout ? { type: 'h', a: tab.layout, b: leaf } : leaf;
    return s;
  }
  return { ...subject, state, tab, calls, timers, notices, closedTabs, confirmations, elements, reveals, addSession, paneElement,
    drawerRenders,
    __buildFilePaneCalls: buildFilePaneCalls,
    disposedDesktop: disposedDesktop,
    setModal: (value) => modal = value, setPassword: (value) => password = value,
    setConfirm: (value) => confirm = value,
    setAPI: (fn) => implementation = fn,
    tick: async () => { const [id, timer] = timers.entries().next().value; timers.delete(id); timer.fn(); await new Promise(setImmediate); },
  };
}

test('write helper returns boolean and blocks readonly, connecting, modal and removed sessions', async () => {
  const h = await harness(), s = h.addSession();
  for (const status of ['connecting', 'disconnected', 'error', 'exited']) {
    s.status = status; assert.equal(await h.writeSessionInput(s.sessionId, 'x'), false);
  }
  s.status = 'connected'; s.readOnly = true;
  assert.equal(await h.writeSessionInput(s.sessionId, 'x'), false);
  s.readOnly = false; h.setModal(true);
  assert.equal(await h.writeSessionInput(s.sessionId, 'x'), false);
  h.setModal(false);
  assert.equal(await h.writeSessionInput(s.sessionId, 'hello\r'), true);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].payload.data, 'hello\r');
  h.setAPI(async () => { throw new Error('socket closed'); });
  assert.equal(await h.writeSessionInput(s.sessionId, 'x'), false);
  h.state.sessions.delete(s.sessionId);
  assert.equal(await h.writeSessionInput(s.sessionId, 'x'), false);
});

test('in-place reconnect keeps session, terminal, pane and tab identity', async () => {
  const h = await harness(), s = h.addSession();
  const term = s.term, pane = s.pane, tab = h.tab;
  assert.equal(await h.reconnectSession(s.sessionId), true);
  assert.equal(h.state.sessions.get(s.sessionId), s);
  assert.equal(s.term, term); assert.equal(s.pane, pane); assert.equal(h.tab, tab);
  assert.equal(s.status, 'connected');
  assert.deepEqual(h.calls.map((c) => c.name), ['ssh:disconnect', 'ssh:connect']);
  assert.equal(h.calls[1].payload.sessionId, s.sessionId);
});

test('late connect completion after cancellation never runs initcmd or revives the session', async () => {
  const h = await harness(), s = h.addSession();
  s.host.initcmd = 'danger-command';
  let resolve;
  h.setAPI((name) => name === 'ssh:connect' ? new Promise((r) => resolve = r) : Promise.resolve({}));
  const pending = h.runSessionConnection(s);
  assert.equal(s.status, 'connecting');
  await h.disconnectSession(s.sessionId);
  assert.equal(h.handleSessionStatus({ sessionId: s.sessionId, state: 'connected' }), false);
  resolve({});
  assert.equal(await pending, false);
  assert.equal(s.status, 'disconnected');
  assert.equal(h.calls.some((c) => c.name === 'ssh:write'), false);
});

test('removed session ignores late success and late failures', async () => {
  for (const fail of [false, true]) {
    const h = await harness(), s = h.addSession();
    let settle;
    h.setAPI(() => new Promise((resolve, reject) => { settle = () => fail ? reject(new Error('network')) : resolve({}); }));
    const promise = h.runSessionConnection(s);
    h.state.sessions.delete(s.sessionId); settle();
    assert.equal(await promise, false);
    assert.equal(h.notices.length, 0);
  }
});

test('quick credentials are prompted before session creation and payload has frontend sessionId', async () => {
  const h = await harness();
  const s = await h.quickConnect({ username: 'tester', host: 'example.invalid', port: 2222 });
  const call = h.calls.find((c) => c.name === 'ssh:connectQuick');
  assert.equal(call.payload.host.password, 'quick-secret');
  assert.equal(call.payload.host.username, 'tester');
  assert.equal(call.payload.sessionId, s.sessionId);
  s.status = 'disconnected';
  await h.reconnectSession(s.sessionId);
  assert.equal(h.calls.filter((c) => c.name === 'ssh:connectQuick')[1].payload.host.password, 'quick-secret');
});

test('quick password cancellation leaves no pane/session/connection', async () => {
  const h = await harness(); h.setPassword(null);
  assert.equal(await h.quickConnect({ host: 'example.invalid', username: 'root', port: 22 }), null);
  assert.equal(h.state.sessions.size, 0); assert.equal(h.calls.length, 0);
});

test('initial failure, credentials and fingerprints never auto-retry', async () => {
  const h = await harness(), s = h.addSession();
  assert.equal(h.scheduleReconnect(s.sessionId, 'network connection reset'), false);
  s.everConnected = true;
  for (const why of ['All configured authentication methods failed', '私钥解析失败', '未配置密码', 'unknown key', '[NB-FP key|old|new]', 'cancelled']) {
    assert.equal(h.scheduleReconnect(s.sessionId, why), false, why);
  }
  assert.equal(h.timers.size, 0);
});

test('status events and redraws hide fingerprint markers without altering trust metadata', async () => {
  const h = await harness({ renderStatusbar: true }), s = h.addSession();
  const raw = '跳板 bastion 失败: SSH 主机指纹不一致 [NB-FP example.invalid:22|SHA256:old|SHA256:new]';
  s.everConnected = true;
  for (const status of ['error', 'disconnected', 'exited']) {
    const event = { sessionId: s.sessionId, state: status, error: raw };
    assert.equal(h.handleSessionStatus(event), true);
    assert.equal(s.lastError, raw);
    assert.equal(event.error, raw);
    // 状态栏只放一行摘要(指纹变更优先于其它分类),完整原文进 title
    assert.equal(h.elements.get('#status-text').textContent, '已断开 root@example.invalid:22 · 主机指纹已变更');
    assert.equal(h.elements.get('#status-text').title, '跳板 bastion 失败: SSH 主机指纹不一致');
    h.updateStatusbar(s); // Tab/broadcast redraw reads the raw lastError again.
    assert.ok(!h.elements.get('#status-text').textContent.includes('NB-FP'));
    assert.ok(!h.elements.get('#status-text').title.includes('NB-FP'));
    assert.deepEqual(parseFpError(s.lastError), {
      key: 'example.invalid:22', stored: 'SHA256:old', current: 'SHA256:new', clean: '跳板 bastion 失败: SSH 主机指纹不一致',
    });
    assert.equal(h.scheduleReconnect(s.sessionId, s.lastError), false);
  }
  h.updateStatusbar(s, '[NB-FP example.invalid:22|SHA256:old|SHA256:new]');
  assert.equal(h.elements.get('#status-text').textContent, '已断开 root@example.invalid:22 · 主机指纹已变更');
  assert.equal(h.elements.get('#status-text').title, '');
  assert.equal(s.lastError, raw);
  assert.equal(h.timers.size, 0);
  assert.equal(h.notices.length, 0);
});

test('fingerprint connection failure has clean status/dialog/toasts and retains explicit retrust metadata', async () => {
  for (const approve of [false, true]) {
    const h = await harness({ renderStatusbar: true }), s = h.addSession();
    const raw = '跳板 bastion 失败: SSH 主机指纹不一致 [NB-FP example.invalid:22|SHA256:old|SHA256:new]';
    const term = s.term, pane = s.pane;
    h.setConfirm(approve);
    h.setAPI(async (name) => {
      if (name === 'ssh:connect' && h.calls.filter((c) => c.name === name).length === 1) throw new Error(raw);
      return {};
    });
    assert.equal(await h.runSessionConnection(s), false);
    assert.equal(s.lastError, raw);
    assert.ok(!h.elements.get('#status-text').textContent.includes('NB-FP'));
    const dialog = h.confirmations[0];
    assert.ok(dialog.message.includes('服务器「example.invalid:22」'));
    assert.ok(dialog.message.includes('本地记录：SHA256:old'));
    assert.ok(dialog.message.includes('服务器出示：SHA256:new'));
    assert.ok(!dialog.message.includes('NB-FP'));
    assert.equal(dialog.options.defaultFocus, 'cancel');
    assert.equal(h.notices.length, 0, 'Fingerprint failures use the trust dialog, not a raw error toast');
    await new Promise(setImmediate); // offerFpRetrust is asynchronous.
    const deletions = h.calls.filter((c) => c.name === 'fingerprints:delete');
    assert.equal(deletions.length, approve ? 1 : 0);
    if (approve) {
      assert.equal(deletions[0].payload.id, 'example.invalid:22');
      assert.equal(s.status, 'connected');
      assert.equal(h.calls.filter((c) => c.name === 'ssh:connect').length, 2);
    } else {
      assert.equal(s.status, 'error');
      assert.equal(h.calls.filter((c) => c.name === 'ssh:connect').length, 1);
    }
    assert.equal(h.state.sessions.get(s.sessionId), s);
    assert.equal(s.term, term); assert.equal(s.pane, pane);
    assert.equal(h.timers.size, 0);
  }
});

test('ordinary connection failures keep human-readable status and toast prefixes', async () => {
  const h = await harness({ renderStatusbar: true }), s = h.addSession();
  h.setAPI(async () => { throw new Error('跳板 bastion 失败: socket closed'); });
  assert.equal(await h.runSessionConnection(s), false);
  // 认不出的原因原样显示(宁可截断也不编错误的分类),原文同时进 title
  assert.equal(h.elements.get('#status-text').textContent, '已断开 root@example.invalid:22 · 跳板 bastion 失败: socket closed');
  assert.equal(h.elements.get('#status-text').title, '跳板 bastion 失败: socket closed');
  assert.deepEqual(h.notices, [['连接失败：跳板 bastion 失败: socket closed', 'error']]);
  assert.equal(h.confirmations.length, 0);
});

test('established network drop retries only 3 times at 1s, 2s, 4s', async () => {
  const h = await harness(), s = h.addSession(); s.everConnected = true;
  h.setAPI(async () => { throw new Error('network connection reset'); });
  h.handleSessionStatus({ sessionId: s.sessionId, state: 'disconnected', reason: 'network' });
  for (const delay of [1000, 2000, 4000]) {
    assert.equal([...h.timers.values()][0].delay, delay);
    assert.equal(h.scheduleReconnect(s.sessionId, 'network reset'), false); // dedupe
    await h.tick();
  }
  assert.equal(s.reconnectAttempt, 3); assert.equal(h.timers.size, 0);
  assert.equal(h.calls.filter((c) => c.name === 'ssh:connect').length, 3);
});

test('manual disconnect cancels backoff and explicit remote shell exit does not retry', async () => {
  const h = await harness(), s = h.addSession(); s.everConnected = true;
  h.handleSessionStatus({ sessionId: s.sessionId, state: 'exited', code: 0 });
  assert.equal(h.timers.size, 0);
  h.scheduleReconnect(s.sessionId, 'socket reset');
  assert.equal(h.timers.size, 1);
  await h.disconnectSession(s.sessionId);
  assert.equal(h.timers.size, 0);
});

// ---- 窗格断开横幅与回车就地重连 ----

test('disconnect reason summary keeps the status bar to one readable line', async () => {
  const h = await harness();
  const cases = [
    ['All configured authentication methods failed', '认证失败'],
    ['Permission denied (publickey,password).', '认证失败'],
    ['network connection reset', '连接被重置'],
    ['Connection timed out', '连接超时'],
    ['connect: Connection refused', '连接被拒绝'],
    ['No route to host', '主机不可达'],
    ["nodename nor servname provided, or not known", '域名解析失败'],
    // 指纹标记在 strip 前唯一可辨认,摘要优先按它归类
    ['x [NB-FP example.invalid:22|a|b]', '主机指纹已变更'],
    // 认不出的原因原样返回:宁可截断也不编一个错的分类
    ['跳板 bastion 失败: socket closed', '跳板 bastion 失败: socket closed'],
    ['', ''],
  ];
  for (const [why, want] of cases) assert.equal(h.disconnectReasonSummary(why), want, why);
});

test('syncSessionDiag 为后台会话维护脱敏摘要:error/connecting/connected/手动断开', async () => {
  const h = await harness(), s = h.addSession();
  // 后台会话掉线 + 指纹变更标记:摘要归类为「主机指纹已变更」,原文不得透出机读标记
  s.status = 'error';
  const fp = 'Host key verification failed [NB-FP example.invalid:22|SHA256:old|SHA256:new]';
  let diag = h.syncSessionDiag(s, fp);
  assert.equal(diag.summary, '主机指纹已变更');
  assert.equal(s._diagSummary, '主机指纹已变更');
  assert.equal(s._diagRaw.includes('NB-FP'), false, '原文必须剥离机读标记');
  assert.equal(diag.raw.includes('NB-FP'), false);
  // 普通可识别错误走分类摘要
  s.status = 'disconnected';
  diag = h.syncSessionDiag(s, 'connect: Connection refused');
  assert.equal(s._diagSummary, '连接被拒绝');
  // 连上/连接中清空旧摘要(后台重连成功不能留着上一次失败的原因)
  s.status = 'connected';
  h.syncSessionDiag(s, 'connect: Connection refused');
  assert.equal(s._diagSummary, '');
  assert.equal(s._diagRaw, '');
  s.status = 'connecting';
  s._diagSummary = 'stale'; s._diagRaw = 'stale';
  h.syncSessionDiag(s);
  assert.equal(s._diagSummary, '');
  assert.equal(s._diagRaw, '');
  // 手动断开:隐去残留原因,给中性摘要
  s.status = 'disconnected'; s.manualDisconnect = true; s.lastError = 'socket reset';
  h.syncSessionDiag(s);
  assert.equal(s._diagSummary, '已手动断开连接');
  assert.equal(s._diagRaw, '');
});

test('后台会话断开/取消/失败路径都重绘监控抽屉(活动会话只走状态栏)', async () => {
  const h = await harness(), active = h.addSession(), bg = h.addSession();
  h.state.activeId = active.sessionId;
  bg.status = 'connected';
  // 手动断开后台会话
  await h.disconnectSession(bg.sessionId);
  assert.equal(bg.status, 'disconnected');
  assert.equal(bg._diagSummary, '已手动断开连接');
  assert.ok(h.drawerRenders.length > 0, '后台断开必须刷新监控抽屉');

  // 后台会话重连进入 connecting / 失败:每次都要刷新抽屉
  const before = h.drawerRenders.length;
  h.setAPI(async () => { throw new Error('connect: Connection refused'); });
  bg.manualDisconnect = false;
  await h.reconnectSession(bg.sessionId);
  assert.equal(bg.status, 'error');
  assert.equal(bg._diagSummary, '连接被拒绝');
  assert.ok(h.drawerRenders.length > before + 1, 'connecting 与 error 两条分支各刷一次');

  // 后台 ssh:status 走 handleSessionStatus 也要刷新抽屉并同步摘要
  const mark = h.drawerRenders.length;
  h.handleSessionStatus({ sessionId: bg.sessionId, state: 'disconnected', error: 'socket reset [NB-FP h:22|a|b]' });
  assert.equal(bg._diagSummary, '主机指纹已变更');
  assert.equal(String(bg._diagRaw).includes('NB-FP'), false);
  assert.equal(h.drawerRenders.length, mark + 1);
});

test('private host detection drives the local-network permission hint', async () => {
  const h = await harness();
  for (const host of ['192.168.31.200', '10.0.0.5', '172.16.0.1', '172.31.255.254', '127.0.0.1', 'nas', 'printer.local'])
    assert.equal(h.isPrivateHost(host), true, host);
  for (const host of ['124.221.200.38', '43.134.16.114', '172.32.0.1', 'example.com', '', 'a.example.com'])
    assert.equal(h.isPrivateHost(host), false, host);
});

// 活动会话由底部状态栏代言,窗格内不再挂横幅(同一句话上下相邻既重影又遮挡终端);
// 只有分屏里用户当前没看着的窗格才亮横幅。用例统一把会话置为非活动来验证横幅本体。
test('pane banner explains disconnect with reason and Enter hint, and clears when connected', async () => {
  const h = await harness(), s = h.addSession();
  h.state.activeId = null; // 非活动窗格才该有横幅
  const banner = () => s.pane.querySelector('.pane-status-banner');
  s.lastError = 'socket reset [NB-FP host:22|aa|bb]';
  h.syncPaneStatusBanner(s, s.lastError);
  assert.match(banner().className, /disconnected/);
  assert.match(banner().children.find((c) => c.className === 'psb-text').textContent, /已断开 root@example.invalid:22（socket reset）/);
  assert.equal(banner().children.find((c) => c.className === 'psb-hint').textContent, '按 Enter 重新连接');
  assert.equal(banner().title, 'socket reset', '完整原因进 title(指纹标记在展示层剥离),横幅内可截断');
  // 自动重连排期:横幅展示倒计时,提示语改为"立即重连"
  s.everConnected = true; s.reconnectAttempt = 0;
  h.scheduleReconnect(s.sessionId, 'socket reset');
  h.syncPaneStatusBanner(s, s.lastError);
  assert.match(banner().children.find((c) => c.className === 'psb-text').textContent, /自动重连 1\/3/);
  assert.equal(banner().children.find((c) => c.className === 'psb-hint').textContent, '按 Enter 立即重连');
  // 手动断开不显示残留原因
  s.manualDisconnect = true; s.reconnectScheduled = false;
  h.syncPaneStatusBanner(s, s.lastError);
  assert.match(banner().children.find((c) => c.className === 'psb-text').textContent, /已断开 root@example.invalid:22$/);
  // 连接中与已连接形态(已连接过的会话断开后重连,横幅切为连接中提示)
  s.manualDisconnect = false; s.status = 'connecting';
  h.syncPaneStatusBanner(s);
  assert.match(banner().className, /connecting/);
  assert.match(banner().children.find((c) => c.className === 'psb-text').textContent, /正在连接/);
  assert.equal(banner().children.some((c) => c.className === 'psb-hint'), false, '连接中不显示回车提示');
  s.status = 'connected';
  h.syncPaneStatusBanner(s);
  assert.equal(banner(), null);
  // 首次打开标签连接中:窗格内不展示横幅(避免与底部状态栏重复)
  const fresh = h.addSession();
  h.state.activeId = null;
  fresh.status = 'connecting';
  h.syncPaneStatusBanner(fresh);
  assert.equal(fresh.pane.querySelector('.pane-status-banner'), null, '首次连接不创建窗格横幅');
});

test('active pane never shows a banner; switching focus moves it to the pane left behind', async () => {
  const h = await harness(), s = h.addSession();
  const banner = () => s.pane.querySelector('.pane-status-banner');
  s.status = 'disconnected';
  s.lastError = 'connection reset';
  // 活动会话:横幅必须缺席,由状态栏承载
  h.state.activeId = s.sessionId;
  h.syncPaneStatusBanner(s, s.lastError);
  assert.equal(banner(), null, '活动窗格不挂横幅');
  // 切走到别的会话后,这块窗格变成"用户没看着"的分屏,横幅应补上
  const other = h.addSession();
  h.syncAllPaneStatusBanners();
  assert.ok(banner(), '失去活动身份后重新挂出横幅');
  assert.equal(other.pane.querySelector('.pane-status-banner'), null, '新的活动窗格不挂横幅');
  // 切回来:横幅重新收起
  h.state.activeId = s.sessionId;
  h.syncAllPaneStatusBanners();
  assert.equal(banner(), null, '重新成为活动窗格后横幅收起');
});

test('Enter on a disconnected pane reconnects in place; other input is dropped and connecting swallows Enter', async () => {
  const h = await harness();
  const s = h.createInputSession({ id: 'host-a', host: 'example.invalid', username: 'root', port: 22 });
  h.state.activeId = s.sessionId;
  s.status = 'disconnected'; s.lastError = 'connection reset';
  s.term.data('ls');
  await new Promise(setImmediate);
  assert.deepEqual(h.calls, [], '断开后的普通输入原样丢弃,不发也不重连');
  s.term.data('\r');
  await new Promise(setImmediate);
  assert.deepEqual(h.calls.map((c) => c.name), ['ssh:disconnect', 'ssh:connect'], '回车走完整重连');
  assert.equal(h.state.sessions.get(s.sessionId), s);
  assert.equal(s.status, 'connected');
  // connecting 期间的回车不得叠加第二次连接
  h.calls.length = 0;
  s.status = 'disconnected';
  let resolveConnect;
  h.setAPI((name) => name === 'ssh:connect' ? new Promise((r) => resolveConnect = r) : Promise.resolve({}));
  s.term.data('\r');
  await new Promise(setImmediate);
  assert.deepEqual(h.calls.map((c) => c.name), ['ssh:disconnect', 'ssh:connect']);
  s.term.data('\r');
  await new Promise(setImmediate);
  assert.equal(h.calls.filter((c) => c.name === 'ssh:connect').length, 1, 'connecting 中重复回车被状态防御忽略');
  resolveConnect({});
  await new Promise(setImmediate);
});

test('Enter reconnect is blocked by open modals', async () => {
  const h = await harness();
  const s = h.createInputSession({ id: 'host-a', host: 'example.invalid', username: 'root', port: 22 });
  h.state.activeId = s.sessionId;
  s.status = 'disconnected';
  h.setModal(true);
  s.term.data('\r');
  await new Promise(setImmediate);
  assert.deepEqual(h.calls, []);
});

test('writable broadcast count excludes missing, disconnected and readonly selected targets', async () => {
  const h = await harness(), writable = h.addSession(), ro = h.addSession(), connecting = h.addSession();
  writable.status = 'connected'; ro.status = 'connected'; ro.readOnly = true; connecting.status = 'connecting';
  h.state.broadcast = new Set([writable.sessionId, ro.sessionId, connecting.sessionId, 'deleted']);
  assert.equal(h.writableBroadcastSessions().length, 1);
  ro.readOnly = false; assert.equal(h.writableBroadcastSessions().length, 2);
  writable.status = 'disconnected'; assert.equal(h.writableBroadcastSessions().length, 1);
});

test('split rejects connecting/disconnected source and clones temporary descriptor without picker', async () => {
  const h = await harness(), s = h.addSession({ id: 'temp', quick: true, host: 'example.invalid', password: 'memory-only', port: 22 });
  s.status = 'connecting'; h.splitActive('h');
  assert.equal(h.state.sessions.size, 1);
  s.status = 'connected';
  await h.splitActive('v');
  assert.equal(h.state.sessions.size, 2);
  const call = h.calls.find((c) => c.name === 'ssh:connectQuick');
  assert.equal(call.payload.host.password, 'memory-only');
  assert.notEqual(call.payload.sessionId, s.sessionId);
});

test('last pane close closes tab, and hidden panes are excluded from fit', async () => {
  const h = await harness(), s = h.addSession();
  h.closeActivePane(s.paneId);
  assert.deepEqual(h.closedTabs, ['tab-a']);
  s.pane.isConnected = false;
  assert.equal(h.visibleSessions().length, 0);
  assert.doesNotThrow(() => h.fitActive());
});

test('pre-reconnect disconnect is cancellable and duplicate reconnect is suppressed', async () => {
  const h = await harness(), s = h.addSession();
  let resolve, disconnectCalls = 0;
  h.setAPI((name) => {
    if (name === 'ssh:disconnect' && ++disconnectCalls === 1) return new Promise((r) => resolve = r);
    return Promise.resolve({});
  });
  const reconnect = h.reconnectSession(s.sessionId);
  assert.equal(await h.reconnectSession(s.sessionId), false);
  await h.disconnectSession(s.sessionId);
  resolve({});
  assert.equal(await reconnect, false);
  assert.equal(h.calls.some((c) => c.name === 'ssh:connect'), false);
  assert.equal(s.manualDisconnect, true);
});

test('initcmd runs once across reconnect and stays output-only lifecycle input despite modal', async () => {
  const h = await harness(), s = h.addSession();
  s.host.initcmd = 'setup-once'; h.setModal(true);
  assert.equal(await h.runSessionConnection(s), true);
  assert.equal(s.initcmdExecuted, true);
  s.status = 'disconnected';
  assert.equal(await h.reconnectSession(s.sessionId), true);
  assert.equal(h.calls.filter((c) => c.name === 'ssh:write').length, 1);
});

const writes = (h) => h.calls.filter((call) => call.name === 'ssh:write');
const histories = (h) => h.calls.filter((call) => call.name === 'history:add');
function connectedTarget(h) {
  const s = h.addSession(); s.status = 'connected';
  const result = h.getCommandBlockTarget();
  assert.equal(result.ok, true);
  return { s, target: result.target };
}
function rejected(result) {
  assert.equal(result.ok, false);
  assert.equal(typeof result.reason, 'string');
  assert.ok(result.reason.length > 0);
}

test('command block API has the exact named ESM exports', async () => {
  // 真实门面命名空间即可证明导出面:不再从源码切片重建模块。
  const h = await harness();
  for (const name of ['getCommandBlockTarget', 'commandBlockTargetStatus', 'submitCommandBlock']) {
    assert.equal(typeof h[name], 'function', name);
  }
});

test('target captures active session identity and owner fields without any fallback', async () => {
  const h = await harness(), { s, target } = connectedTarget(h);
  assert.equal(target.session, s);
  assert.equal(target.sessionId, s.sessionId);
  assert.equal(target.connectionEpoch, s.connectionEpoch);
  assert.equal(target.tabId, s.tabId); assert.equal(target.paneId, s.paneId);
  assert.equal(typeof target.activationRevision, 'number');
  assert.equal(target.label, 'example.invalid · root@example.invalid:22 · 窗格 1');
  assert.ok(Object.isFrozen(target));
  const alternative = h.addSession(); alternative.status = 'connected';
  for (const activeId of [null, 'missing', s.sessionId]) {
    h.state.activeId = activeId; s.status = 'disconnected';
    rejected(h.getCommandBlockTarget());
  }
  s.status = 'connected'; s.readOnly = true;
  rejected(h.getCommandBlockTarget());
  assert.equal(h.calls.length, 0);
});

test('target labels distinguish same-host splits by tab.panes insertion order, including empty panes', async () => {
  const h = await harness(), { s: first } = connectedTarget(h);
  h.tab.customTitle = '同主机分屏';
  h.tab.panes.set('empty-pane', { id: 'empty-pane', sessionId: null, el: first.pane });
  const second = h.addSession(first.host); second.status = 'connected';
  const secondTarget = h.getCommandBlockTarget().target;
  assert.equal(secondTarget.label, '同主机分屏 · root@example.invalid:22 · 窗格 3');
  h.activateSession(first.sessionId, { focus: false });
  const firstLabel = h.getCommandBlockTarget().target.label;
  assert.equal(firstLabel, '同主机分屏 · root@example.invalid:22 · 窗格 1');
  assert.notEqual(firstLabel, secondTarget.label);
  h.tab.panes.delete('empty-pane');
  h.activateSession(second.sessionId, { focus: false });
  assert.equal(h.getCommandBlockTarget().target.label, '同主机分屏 · root@example.invalid:22 · 窗格 2');
  assert.equal(h.calls.length, 0);
});

test('get and submit reject disconnected, readonly, manual disconnect, modal and invalid/hidden owners', async () => {
  const mutations = [
    (h, s) => { s.status = 'connecting'; },
    (h, s) => { s.status = 'disconnected'; },
    (h, s) => { s.status = 'error'; },
    (h, s) => { s.status = 'exited'; },
    (h, s) => { s.readOnly = true; },
    (h, s) => { s.manualDisconnect = true; },
    (h) => h.setModal(true),
    (h, s) => { s.pane.isConnected = false; },
    (h, s) => { s.pane.getBoundingClientRect = () => ({ width: 0, height: 360 }); },
    (h, s) => { s.pane.getBoundingClientRect = () => ({ width: 640, height: 0 }); },
    (h) => { h.tab.zoomPaneId = 'other-pane'; },
    (h) => { h.tab.layout = { type: 'leaf', paneId: 'other-pane' }; },
    (h) => { h.tab.closing = true; },
    (h, s) => h.tab.panes.delete(s.paneId),
    (h) => h.state.tabs.delete(h.tab.id),
    (h, s) => { h.tab.panes.get(s.paneId).sessionId = 'different'; },
    (h, s) => { h.tab.panes.get(s.paneId).el = {}; },
    (h, s) => { s.tabId = 'other-tab'; },
    (h, s) => { s.paneId = 'other-pane'; },
    (h) => { h.state.activeTabId = 'other-tab'; },
  ];
  for (const mutate of mutations) {
    const h = await harness(), { s, target } = connectedTarget(h);
    mutate(h, s);
    rejected(h.getCommandBlockTarget());
    for (const execute of [true, false]) {
      rejected(h.commandBlockTargetStatus(target, 'echo safe'));
      rejected(await h.submitCommandBlock(target, 'echo safe', { execute }));
    }
    assert.equal(h.calls.length, 0);
    assert.equal(s.collectOutput, false);
  }
});

test('confirmation requires closed modal, and same-target focus alone does not invalidate it', async () => {
  const h = await harness(), { s, target } = connectedTarget(h);
  h.setModal(true);
  rejected(await h.submitCommandBlock(target, 'echo safe'));
  assert.equal(writes(h).length, 0);
  h.activateSession(s.sessionId, { focus: false });
  h.setModal(false);
  assert.equal(h.commandBlockTargetStatus(target, 'echo safe').ok, true);
  assert.equal((await h.submitCommandBlock(target, 'echo safe')).ok, true);
  assert.equal(writes(h).length, 1);
  assert.equal(h.state.activeId, s.sessionId);
});

test('switching away and back via sessions, empty panes or chrome-only tab activation invalidates confirmation', async () => {
  for (const switchTarget of ['session', 'empty-pane', 'tab']) {
    const h = await harness(), { s, target } = connectedTarget(h);
    h.setModal(true);
    if (switchTarget === 'session') {
      const other = h.addSession(); other.status = 'connected';
      h.activateSession(other.sessionId, { focus: false });
    } else if (switchTarget === 'empty-pane') {
      h.tab.panes.set('empty', { id: 'empty', sessionId: null, el: s.pane });
      h.activatePane(h.tab.id, 'empty');
    } else {
      h.state.tabs.set('tab-b', { id: 'tab-b', el: h.tab.el, panes: new Map() });
      h.setActiveTabId('tab-b'); h.setActiveTabId(h.tab.id);
    }
    h.activateSession(s.sessionId, { focus: false });
    h.setModal(false);
    rejected(await h.submitCommandBlock(target, 'echo safe'));
    assert.equal(writes(h).length, 0);
    const refreshed = h.getCommandBlockTarget();
    assert.equal(refreshed.ok, true);
    assert.ok(refreshed.target.activationRevision > target.activationRevision);
  }
});

test('closed/replaced sessions, owners and reconnected transports cannot reuse a target', async () => {
  for (const mutation of ['close', 'replace-session', 'replace-tab', 'replace-pane', 'reconnect', 'epoch']) {
    const h = await harness(), { s, target } = connectedTarget(h);
    if (mutation === 'close') { h.closeSession(s.sessionId); await Promise.resolve(); await Promise.resolve(); }
    if (mutation === 'replace-session') h.state.sessions.set(s.sessionId, { ...s });
    if (mutation === 'replace-tab') h.state.tabs.set(h.tab.id, { ...h.tab });
    if (mutation === 'replace-pane') h.tab.panes.set(s.paneId, { ...h.tab.panes.get(s.paneId) });
    if (mutation === 'epoch') s.connectionEpoch++;
    if (mutation === 'reconnect') {
      await h.disconnectSession(s.sessionId);
      assert.equal(await h.reconnectSession(s.sessionId), true);
      assert.equal(h.state.sessions.get(s.sessionId), s);
    }
    rejected(await h.submitCommandBlock(target, 'echo safe'));
    assert.equal(writes(h).length, 0);
  }
  const h = await harness(), { target } = connectedTarget(h);
  for (const invalid of [null, undefined, {}, { ...target }, 'invalid']) {
    rejected(await h.submitCommandBlock(invalid, 'echo safe'));
  }
  assert.equal(writes(h).length, 0);
});

test('single-line sends exactly once to captured target, preserves whitespace and never broadcasts', async () => {
  for (const execute of [true, false]) {
    const h = await harness(), { s, target } = connectedTarget(h);
    const other = h.addSession(); other.status = 'connected';
    h.state.activeId = s.sessionId;
    h.state.broadcast = new Set([s.sessionId, other.sessionId]);
    const text = '  printf "你好"   ';
    assert.equal(h.commandBlockTargetStatus(target, text).ok, true);
    assert.equal(h.calls.length, 0, 'eligibility does not send anything');
    const result = await h.submitCommandBlock(target, text, { execute });
    assert.equal(result.ok, true);
    assert.equal(writes(h).length, 1);
    assert.equal(writes(h)[0].payload.sessionId, s.sessionId);
    assert.equal(writes(h)[0].payload.data, text + (execute ? '\r' : ''));
    assert.equal(s.term.focusCount, 1); assert.equal(other.term.focusCount, 0);
    assert.equal(h.state.activeId, s.sessionId);
    assert.equal(h.state.broadcast.size, 2);
    assert.equal(histories(h).length, execute ? 1 : 0);
    assert.equal(s.lastCmd, execute ? text : '');
    assert.equal(s.collectOutput, execute);
  }
});

test('bracketed mode wraps single and multiline text once, normalizes LF/CRLF and appends Enter only for execute', async () => {
  for (const text of ['  echo one  ', 'echo one\necho two', '  echo one\r\n\t echo two  ', 'echo one\n\r\n', 'echo one\n', 'echo literal \\n stays single-line']) {
    for (const execute of [true, false]) {
      const h = await harness(), { s, target } = connectedTarget(h);
      s.term.modes.bracketedPasteMode = true;
      s.lastCmd = 'previous'; s.lastOutput = 'old output'; s.collectOutput = true;
      assert.equal((await h.submitCommandBlock(target, text, { execute })).ok, true);
      assert.equal(writes(h).length, 1);
      assert.equal(writes(h)[0].payload.data, '\x1b[200~' + text.replace(/\r\n|\n/g, '\r') + '\x1b[201~' + (execute ? '\r' : ''));
      assert.equal(histories(h).length, execute ? 1 : 0);
      if (execute) {
        assert.equal(histories(h)[0].payload.cmd, text);
        assert.equal(histories(h)[0].payload.hostId, s.host.id);
        assert.equal(histories(h)[0].payload.host, 'root@example.invalid');
        assert.equal(s.lastCmd, text); assert.equal(s.lastOutput, '');
      } else {
        assert.equal(s.lastCmd, 'previous'); assert.equal(s.lastOutput, 'old output');
      }
      assert.equal(s.collectOutput, true);
    }
  }
});

test('literal TAB requires bracketed mode for execute and fill-only and is preserved without completion', async () => {
  for (const execute of [true, false]) {
    const h = await harness(), { s, target } = connectedTarget(h);
    const text = "printf '<%s>\\n' 'left\tright'";
    const status = h.commandBlockTargetStatus(target, text);
    rejected(status); assert.match(status.reason, /TAB.*bracketed paste/);
    rejected(await h.submitCommandBlock(target, text, { execute }));
    assert.equal(h.calls.length, 0); assert.equal(s.histBuf, '');
    s.term.modes.bracketedPasteMode = true;
    assert.equal(h.commandBlockTargetStatus(target, text).ok, true);
    s.term.modes.bracketedPasteMode = false;
    rejected(await h.submitCommandBlock(target, text, { execute }));
    assert.equal(h.calls.length, 0);
    s.term.modes.bracketedPasteMode = true;
    assert.equal((await h.submitCommandBlock(target, text, { execute })).ok, true);
    assert.equal(writes(h).length, 1);
    assert.equal(writes(h)[0].payload.data, '\x1b[200~' + text + '\x1b[201~' + (execute ? '\r' : ''));
    if (execute) assert.equal(histories(h)[0].payload.cmd, text);
    else assert.equal(s.histBuf, text);
  }
});

test('actual newlines require bracketed mode for both execute and fill-only, including trailing newline', async () => {
  for (const execute of [true, false]) {
    for (const text of ['echo a\necho b', 'echo a\r\necho b', 'echo a\n', 'echo a\r\n']) {
      const h = await harness(), { s, target } = connectedTarget(h);
      rejected(h.commandBlockTargetStatus(target, text));
      rejected(await h.submitCommandBlock(target, text, { execute }));
      assert.equal(h.calls.length, 0); assert.equal(s.collectOutput, false);
      s.term.modes.bracketedPasteMode = true;
      assert.equal(h.commandBlockTargetStatus(target, text).ok, true);
      s.term.modes.bracketedPasteMode = false;
      rejected(await h.submitCommandBlock(target, text, { execute }));
      assert.equal(h.calls.length, 0);
    }
  }
  const h = await harness(), { s, target } = connectedTarget(h);
  s.term.modes = undefined;
  rejected(await h.submitCommandBlock(target, 'echo a\necho b'));
  assert.equal((await h.submitCommandBlock(target, 'echo literal \\n')).ok, true);
});

test('control injection and empty/nonstring commands are rejected without collection or writes', async () => {
  const controls = Array.from({ length: 0xa0 }, (_, code) => code)
    .filter((code) => (code < 0x20 && code !== 9 && code !== 10) || code >= 0x7f)
    .map((code) => `echo ${String.fromCharCode(code)}bad`);
  const invalidTexts = [...controls, 'echo\rnot-crlf', 'echo\r\r\n', 'echo\x1b[201~\rmalicious', '', '  \t\r\n', null, undefined, 42, {}];
  for (const execute of [true, false]) {
    const h = await harness(), { s, target } = connectedTarget(h);
    s.term.modes.bracketedPasteMode = true;
    for (const text of invalidTexts) {
      rejected(h.commandBlockTargetStatus(target, text));
      rejected(await h.submitCommandBlock(target, text, { execute }));
    }
    assert.equal(h.calls.length, 0); assert.equal(s.lastCmd, ''); assert.equal(s.histBuf, '');
    assert.equal(s.collectOutput, false);
  }
});

test('execution collection starts before IPC output arrives and only claims sent, not command completion', async () => {
  const h = await harness(), { s, target } = connectedTarget(h);
  s.lastOutput = 'old'; s.lastCmd = 'old command';
  let resolve;
  h.setAPI((name) => {
    if (name !== 'ssh:write') return Promise.resolve({});
    assert.equal(s.lastCmd, 'sleep 100'); assert.equal(s.lastOutput, ''); assert.equal(s.collectOutput, true);
    s.lastOutput += 'early output';
    return new Promise((r) => { resolve = r; });
  });
  const sending = h.submitCommandBlock(target, 'sleep 100');
  assert.equal(histories(h).length, 0);
  resolve({});
  assert.equal((await sending).ok, true);
  assert.equal(s.lastOutput, 'early output'); assert.equal(s.collectOutput, true);
  assert.equal(histories(h).length, 1);
});

test('write failure reports failure, never records history, and restores old collection/buffer', async () => {
  for (const execute of [true, false]) {
    const h = await harness(), { s, target } = connectedTarget(h);
    s.lastCmd = 'old command'; s.lastOutput = 'old output'; s.collectOutput = true; s.histBuf = 'typed prefix';
    h.setAPI(async () => { throw new Error('write failed'); });
    rejected(await h.submitCommandBlock(target, 'echo safe', { execute }));
    assert.equal(writes(h).length, 1); assert.equal(histories(h).length, 0);
    assert.equal(s.lastCmd, 'old command'); assert.equal(s.lastOutput, 'old output');
    assert.equal(s.collectOutput, true); assert.equal(s.histBuf, 'typed prefix');
    assert.equal(s.term.focusCount, 0);
  }
});

test('late write completion never changes activeId or steals focus after switch/modal/reconnect', async () => {
  for (const change of ['switch', 'modal', 'reconnect']) {
    const h = await harness(), { s, target } = connectedTarget(h);
    const other = h.addSession(); other.status = 'connected'; h.state.activeId = s.sessionId;
    let resolve;
    h.setAPI((name) => name === 'ssh:write' ? new Promise((r) => { resolve = r; }) : Promise.resolve({}));
    const sending = h.submitCommandBlock(target, 'echo safe');
    if (change === 'switch') h.activateSession(other.sessionId, { focus: false });
    if (change === 'modal') h.setModal(true);
    if (change === 'reconnect') { await h.disconnectSession(s.sessionId); await h.reconnectSession(s.sessionId); }
    const activeId = h.state.activeId;
    resolve({});
    assert.equal((await sending).ok, true, 'an acknowledged write still means sent');
    assert.equal(h.state.activeId, activeId); assert.equal(s.term.focusCount, 0);
    assert.equal(writes(h).length, 1); assert.equal(histories(h).length, 1);
  }
});

test('fill-only integrates with manual Enter without paste framing or per-line history', async () => {
  const h = await harness();
  const s = h.createInputSession({ id: 'host-a', host: 'example.invalid', username: 'root', port: 22 });
  s.status = 'connected'; s.term.modes.bracketedPasteMode = true;
  const target = h.getCommandBlockTarget().target;
  const text = 'echo one\r\n  echo two';
  assert.equal((await h.submitCommandBlock(target, text, { execute: false })).ok, true);
  assert.equal(histories(h).length, 0); assert.equal(s.collectOutput, false);
  s.term.data('\r');
  assert.equal(histories(h).length, 1);
  assert.equal(histories(h)[0].payload.cmd, 'echo one\n  echo two');
  assert.equal(s.lastCmd, 'echo one\n  echo two'); assert.equal(s.collectOutput, true);
  assert.equal(s.histBuf, '');
  assert.equal(writes(h).length, 2); assert.equal(writes(h)[1].payload.data, '\r');
});

test('manual onData preserves trimming, chunked history, collection, modal/readonly gating and broadcast', async () => {
  const h = await harness();
  const s = h.createInputSession({ id: 'host-a', host: 'example.invalid', username: 'root', port: 22 });
  const other = h.addSession(); other.status = 'connected';
  h.state.activeId = s.sessionId; s.status = 'connected';
  h.state.broadcast = new Set([s.sessionId, other.sessionId]);
  s.term.data('  echo '); s.term.data('one\r echo two\r');
  await new Promise(setImmediate);
  assert.deepEqual(histories(h).map((c) => c.payload.cmd), ['echo one', 'echo two']);
  assert.equal(s.lastCmd, 'echo two'); assert.equal(s.collectOutput, true); assert.equal(s.lastOutput, '');
  assert.equal(writes(h).length, 4);
  assert.deepEqual(writes(h).map((c) => c.payload.sessionId), [s.sessionId, other.sessionId, s.sessionId, other.sessionId]);
  s.readOnly = true; s.term.data('blocked\r');
  s.readOnly = false; h.setModal(true); s.term.data('blocked\r');
  await new Promise(setImmediate);
  assert.equal(writes(h).length, 4); assert.equal(histories(h).length, 2);
  assert.equal(s.histBuf, '');
  h.setModal(false);
  const target = h.getCommandBlockTarget().target;
  assert.equal((await h.submitCommandBlock(target, 'echo block')).ok, true);
  s.term.data('echo after\r');
  await new Promise(setImmediate);
  assert.deepEqual(histories(h).map((c) => c.payload.cmd), ['echo one', 'echo two', 'echo block', 'echo after']);
  assert.equal(writes(h).length, 7, 'block writes once, subsequent manual input still broadcasts');
});

// ---- 终端自动应答 vs 用户输入 ----

// 内联图片 addon 会让终端开始回复能力查询(DA1、XTSMGRAPHICS)。这些应答走
// 同一条 onData:必须发往远端(对端在等),但不能喂进命令行模型。
test('终端自动应答照常发送但不进命令历史,用户按键仍然进', async () => {
  const h = await harness();
  const s = h.createInputSession({ id: 'host-a', host: 'example.invalid', username: 'root', port: 22 });
  s.status = 'connected'; h.state.activeId = s.sessionId;
  const before = writes(h).length;

  s.term.autoReply('\x1b[?62;4;9;22c');
  assert.equal(writes(h).length, before + 1, '自动应答必须发给远端');
  assert.equal(s.histBuf, '', '自动应答不能进命令行模型');

  s.term.autoReply('\x1b[?1;0;256S');
  await new Promise(setImmediate);
  assert.equal(writes(h).length, before + 2);
  assert.equal(s.histBuf, '');

  // 真实按键照旧进入历史模型
  s.term.userInput('echo hi');
  assert.equal(s.histBuf, 'echo hi');
  s.term.userInput('\r');
  assert.deepEqual(histories(h).map((c) => c.payload.cmd), ['echo hi']);
});

// ---- 备用屏幕(alt screen)与命令采集 ----
const csiHandlers = (s, final) => s.term.parser.csi
  .filter(([id]) => id.prefix === '?' && id.final === final)
  .map(([, fn]) => fn);

test('TUI 备用屏幕期间的按键不进命令采集,快捷键不再拼进下一条命令', async () => {
  const h = await harness();
  const s = h.createInputSession({ id: 'host-a', host: 'example.invalid', username: 'root', port: 22 });
  s.status = 'connected'; h.state.activeId = s.sessionId;
  s.term.data('top\r');
  assert.equal(s.lastCmd, 'top');
  for (const fn of csiHandlers(s, 'h')) assert.equal(fn([1049]), false, '不吞事件,xterm 仍要切换'); // top 切入备用屏幕
  assert.equal(s.inAltScreen, true);
  assert.equal(s.histBuf, '');
  s.term.data('MDCCC');      // top 交互快捷键,无回车
  s.term.data('q');          // 退出键
  s.term.data(':wq\r');      // 即便出现回车(vim 的 :wq)也不是命令
  assert.equal(s.lastCmd, 'top');
  assert.deepEqual(histories(h).map((c) => c.payload.cmd), ['top']);
  for (const fn of csiHandlers(s, 'l')) fn([1049]); // top 退出,还屏
  assert.equal(s.inAltScreen, false);
  s.term.data('llll\r');     // 真正的错误命令
  assert.equal(s.lastCmd, 'llll');
  assert.equal(s.collectOutput, true);
  assert.deepEqual(histories(h).map((c) => c.payload.cmd), ['top', 'llll']);
});

test('altScreen 钩子识别 47/1047 老模式与多参数组合,无关模式不触发', async () => {
  const h = await harness();
  const s = h.createInputSession({ id: 'host-a', host: 'example.invalid', username: 'root', port: 22 });
  s.status = 'connected'; h.state.activeId = s.sessionId;
  const enter = csiHandlers(s, 'h'), leave = csiHandlers(s, 'l');
  assert.equal(enter.length, 1); assert.equal(leave.length, 1);
  enter[0]([2004]);
  assert.equal(s.inAltScreen, false, 'bracketed paste 等其它私有模式不触发');
  enter[0]([47]);            // 老式 smcup
  assert.equal(s.inAltScreen, true);
  leave[0]([47]);
  assert.equal(s.inAltScreen, false);
  enter[0]([1049, 2004]);    // 多模式合在一条 CSI
  assert.equal(s.inAltScreen, true);
  assert.equal(s.histBuf, '');
});

test('setAltScreen 幂等,仅进入备用屏幕时清 histBuf', async () => {
  const h = await harness(), s = h.addSession();
  s.histBuf = 'partial';
  h.setAltScreen(s, true);
  assert.equal(s.inAltScreen, true);
  assert.equal(s.histBuf, '');
  s.histBuf = 'stuck';
  h.setAltScreen(s, true);   // 重复进入不清
  assert.equal(s.histBuf, 'stuck');
  h.setAltScreen(s, false);  // 退出不动 histBuf(TUI 期间按键从未入库)
  assert.equal(s.inAltScreen, false);
  assert.equal(s.histBuf, 'stuck');
});

// ---- 命令历史采集矩阵:真实 xterm(不调用 open,无需 DOM)+ 模拟远端回显 ----
// keys() 走 xterm onData(与键盘一致),out() 是远端写回终端的内容。

class HeadlessTerminal extends xtermPkg.Terminal { open() {} loadAddon() {} }
const PROMPT = 'root@h:~# ';

async function captureHarness() {
  const clock = { now: 1_000_000 };
  const h = await harness({ terminal: HeadlessTerminal, clock });
  const s = h.createInputSession({ id: 'host-a', host: 'example.invalid', username: 'root', port: 22 });
  s.status = 'connected'; h.state.activeId = s.sessionId;
  const out = (data) => new Promise((resolve) => s.term.write(data, resolve));
  const keys = (data) => s.term.input(data);
  const cmds = () => histories(h).map((c) => c.payload.cmd);
  // 超过回显等待上限,并执行到期的判定定时器
  const expire = async () => {
    clock.now += 2000;
    const timer = h.timers.get(s.cmdTimer);
    if (timer) { h.timers.delete(s.cmdTimer); timer.fn(); }
    await new Promise(setImmediate);
  };
  return { h, s, out, keys, cmds, expire };
}

test('采集:回显到达后才记录,判定前 lastCmd 不写入;退格按模型还原', async () => {
  const { s, out, keys, cmds } = await captureHarness();
  await out(PROMPT);
  keys('lss'); await out('lss');
  keys('\x7f'); await out('\b \b');
  keys(' -la'); await out(' -la');
  keys('\r');
  assert.deepEqual(cmds(), []);
  assert.equal(s.lastCmd, '', '判定前可能是没回显的密码,不能进诊断素材');
  assert.equal(s.collectOutput, true);
  await out('\r\ntotal 0\r\n' + PROMPT);
  assert.deepEqual(cmds(), ['ls -la']);
  assert.equal(s.lastCmd, 'ls -la');
  assert.equal(s.histBuf, '');
});

test('采集:bracketed 单行/多行粘贴去掉标记,多行记成一条', async () => {
  const { out, keys, cmds } = await captureHarness();
  await out('\x1b[?2004h' + PROMPT);
  keys('\x1b[200~ss -tulnp | grep 80\x1b[201~'); await out('ss -tulnp | grep 80');
  keys('\r'); await out('\r\n' + PROMPT);
  keys('\x1b[200~echo a\recho b\x1b[201~'); await out('echo a\r\necho b');
  keys('\r'); await out('\r\na\r\nb\r\n' + PROMPT);
  assert.deepEqual(cmds(), ['ss -tulnp | grep 80', 'echo a\necho b']);
});

test('采集:非 bracketed 多行粘贴与连续输入(回显未到就敲下一条)逐条记录', async () => {
  const { out, keys, cmds } = await captureHarness();
  await out(PROMPT);
  keys('echo a\recho b\r');
  await out('echo a\r\na\r\n' + PROMPT + 'echo b\r\nb\r\n' + PROMPT);
  keys('cd /tmp\r'); keys('ls\r');
  await out('cd /tmp\r\nroot@h:/tmp# ls\r\nfile\r\nroot@h:/tmp# ');
  assert.deepEqual(cmds(), ['echo a', 'echo b', 'cd /tmp', 'ls']);
});

test('采集:↑ 调历史、Tab 补全、Ctrl+R 搜索的行以屏幕为准', async () => {
  const { out, keys, cmds } = await captureHarness();
  await out(PROMPT);
  keys('\x1b[A'); await out('ls -la');
  keys('\r'); await out('\r\ntotal 0\r\n' + PROMPT);
  keys('ls /et'); await out('ls /et');
  keys('\t'); await out('c/');
  keys('\r'); await out('\r\nhosts\r\n' + PROMPT);
  keys('\x12'); await out('\r\x1b[K(reverse-i-search)`\': ');
  keys('pi'); await out('\r\x1b[K(reverse-i-search)`pi\': ping -c 1 h');
  keys('\r'); await out('\r\x1b[K' + PROMPT + 'ping -c 1 h\r\nPING h\r\n' + PROMPT);
  assert.deepEqual(cmds(), ['ls -la', 'ls /etc/', 'ping -c 1 h']);
});

test('采集:Ctrl+C 放弃半行,Ctrl+U / Ctrl+W 删除后记录剩下的文字', async () => {
  const { out, keys, cmds } = await captureHarness();
  await out(PROMPT);
  keys('rm -rf /tmp/x'); await out('rm -rf /tmp/x');
  keys('\x03'); await out('^C\r\n' + PROMPT);
  keys('pwd'); await out('pwd');
  keys('\r'); await out('\r\n/root\r\n' + PROMPT);
  keys('echo hello world'); await out('echo hello world');
  keys('\x17'); await out('\b\b\b\b\b\x1b[K');
  keys('\r'); await out('\r\nhello\r\n' + PROMPT);
  keys('whoami'); await out('whoami');
  keys('\x15'); await out('\r\x1b[K' + PROMPT);
  keys('id'); await out('id');
  keys('\r'); await out('\r\nuid=0\r\n' + PROMPT);
  assert.deepEqual(cmds(), ['pwd', 'echo hello', 'id']);
});

test('采集:sudo 密码(不回显 / pwfeedback / 剪贴板粘贴)不记录,输出仍归上一条命令', async () => {
  const { s, out, keys, cmds, expire } = await captureHarness();
  await out(PROMPT);
  keys('sudo apt update'); await out('sudo apt update');
  keys('\r'); await out('\r\n[sudo] password for root: ');
  assert.equal(s.lastCmd, 'sudo apt update');
  keys('S3cret-pw');
  keys('\r'); await out('\r\nHit:1 http://mirror stable InRelease\r\n');
  await expire();
  assert.equal(s.lastCmd, 'sudo apt update', '密码行被放弃,lastCmd 回到上一条命令');
  assert.equal(s.collectOutput, true);
  await out('[sudo] password for root: ');
  keys('S3cret-pw'); await out('*********');
  keys('\r'); await out('\r\n');
  await out('[sudo] password for root: ');
  keys('S3cret-pw\r'); await out('\r\nok\r\n' + PROMPT);
  await expire();
  assert.deepEqual(cmds(), ['sudo apt update']);
  assert.ok(!cmds().some((c) => c.includes('S3cret')));
  await out('[sudo] password for root: ');
  keys('S3cret-pw\r');
  await out('\r\nok\r\n' + PROMPT);
  keys('ls'); await out('ls');
  keys('\r'); await out('\r\n' + PROMPT);
  assert.deepEqual(cmds(), ['sudo apt update'], '排在未判定的密码行之后,按提交顺序等它');
  await expire();
  assert.deepEqual(cmds(), ['sudo apt update', 'ls'], '放弃密码行之后正常采集');
});

test('采集:提示符出现前就开始输入(锚点在行首)只认"提示符 + 命令",提前敲的密码不记', async () => {
  const { out, keys, cmds, expire } = await captureHarness();
  await out(PROMPT);
  keys('sudo ls'); await out('sudo ls');
  keys('\r'); await out('\r\n');
  // sudo 启动慢、还没关闭回显:tty 把提前敲好的密码原样回显在行首
  keys('S3cret-pw'); await out('S3cret-pw');
  keys('\r'); await out('\r\n[sudo] password for root: \r\nfile\r\n' + PROMPT);
  await expire();
  assert.deepEqual(cmds(), ['sudo ls']);
  // 命令运行期间提前敲下一条:tty 在行首回显,readline 随后在提示符后再显示一次
  keys('sleep 1'); await out('sleep 1');
  keys('\r'); await out('\r\n');
  keys('pwd\r'); await out('pwd\r\n');
  await out(PROMPT + 'pwd\r\n/root\r\n' + PROMPT);
  assert.deepEqual(cmds(), ['sudo ls', 'sleep 1', 'pwd']);
});

test('采集:pwfeedback 密码提示下误按方向键,屏幕上只有星号,不记录', async () => {
  const { out, keys, cmds, expire } = await captureHarness();
  await out(PROMPT);
  keys('sudo -v'); await out('sudo -v');
  keys('\r'); await out('\r\n[sudo] password for root: ');
  keys('\x1b[D');
  keys('S3cret-pw'); await out('*********');
  keys('\r'); await out('\r\n' + PROMPT);
  await expire();
  assert.deepEqual(cmds(), ['sudo -v']);
});

test('采集:回显超过等待上限不记录(宁缺勿错),迟到的回显也不补记', async () => {
  const { out, keys, cmds, expire } = await captureHarness();
  await out(PROMPT);
  keys('uname -a\r');
  await expire();
  await out('uname -a\r\nLinux\r\n' + PROMPT);
  assert.deepEqual(cmds(), []);
});

test('采集:历史填入后回车、常用命令执行是可信来源,立即记录', async () => {
  const { h, s, out, keys, cmds } = await captureHarness();
  await out('\x1b[?2004h' + PROMPT);
  assert.equal((await h.feedTrusted('df -h')).ok, true);
  assert.equal(writes(h).at(-1).payload.data, '\x1b[200~df -h\x1b[201~');
  keys('\r');
  assert.deepEqual(cmds(), ['df -h'], '可信填入免回显校验');
  await out('df -h\r\nFilesystem\r\n' + PROMPT);
  assert.equal((await h.feedTrusted('uptime', { execute: true })).ok, true);
  assert.deepEqual(cmds(), ['df -h', 'uptime']);
  assert.equal(s.lastCmd, 'uptime');
  assert.equal(writes(h).at(-1).payload.data, '\x1b[200~uptime\x1b[201~\r');
});

test('采集:备用屏幕内的按键不采集;回车后的清屏不影响该命令的记录', async () => {
  const { out, keys, cmds } = await captureHarness();
  await out(PROMPT);
  keys('vim f'); await out('vim f');
  keys('\r'); await out('\r\n\x1b[?1049h\x1b[H\x1b[2J~\r\n~');
  keys(':wq\r');
  await out('\x1b[?1049l' + PROMPT);
  keys('clear'); await out('clear');
  keys('\r'); await out('\r\n\x1b[H\x1b[2J\x1b[3J' + PROMPT);
  assert.deepEqual(cmds(), ['vim f', 'clear']);
});

test('采集:zsh RPROMPT 不进命令;行内按过 Ctrl+L 的键盘行不记录', async () => {
  const { out, keys, cmds } = await captureHarness();
  // zsh 默认把 RPROMPT 末字符放在倒数第 2 列
  await out('% \x1b7\x1b[73G[12:30]\x1b8');
  keys('\x1b[A'); await out('git status');
  keys('\r'); await out('\r\nOn branch main\r\n' + PROMPT);
  keys('pw'); await out('pw');
  keys('\x0c'); await out('\x1b[H\x1b[2J' + PROMPT + 'pw');
  keys('d'); await out('d');
  keys('\r'); await out('\r\n/root\r\n' + PROMPT);
  assert.deepEqual(cmds(), ['git status']);
});

// 回归:创建文件分屏时 makePaneEl 必须先回填 pane.el 再调 buildFilePane。
// 曾经 pane.el = makePaneEl(...) 在返回后才赋值,buildFilePane 读到空 el 直接
// 返回 —— 文件分屏只剩 ✕/⤢ 两个按钮,内容永远空白(用户截图症状)。
test('makePaneEl 构建文件分屏前已回填 pane.el', async () => {
  const h = await harness();
  const pane = { id: 'pane-file', kind: 'file' };
  h.makePaneEl('pane-file', 'tab-a', 'file', pane);
  assert.equal(h.__buildFilePaneCalls.length, 1);
  assert.equal(h.__buildFilePaneCalls[0], true, 'buildFilePane 调用时 pane.el 必须已就绪');
  assert.ok(pane.el, 'pane 对象应持有创建出的元素引用');
  assert.equal(pane.el.dataset.pane, 'pane-file');
});

// —— 会话录制(J1):录制属于会话 ——
// 断开(手动/网络/远端退出)只暂停,重连续录同一个文件;只有停止/关闭会话结束录制。
test('session log: manual disconnect pauses recording, reconnect keeps the same file', async () => {
  const h = await harness({ stubLog: false, renderStatusbar: true }), s = h.addSession();
  s.status = 'connected';
  h.setAPI(async (name) => name === 'log:start' ? { file: '/l/web_1.log', name: 'web_1.log' } : {});
  await h.toggleSessionRecord(s.sessionId);
  assert.equal(s.logActive, true);
  // 手动断开:不再停止日志(此前这里静默停录、界面却显示按钮不可用)
  await h.disconnectSession(s.sessionId);
  assert.equal(s.logActive, true);
  assert.equal(h.calls.some((c) => c.name === 'log:stop'), false);
  // 断开期间日志仍在录:状态栏徽标转为「日志暂停」,重连后自动继续同一文件
  const badge = h.elements.get('#log-badge');
  assert.equal(badge.classes.has('hidden'), false, '录制中的日志断开后仍常显');
  assert.equal(badge.classes.has('paused'), true);
  assert.match(badge.title, /已暂停/);
  // 重连:不再重新 log:start,继续写同一个文件
  assert.equal(await h.reconnectSession(s.sessionId), true);
  assert.equal(s.logActive, true);
  assert.equal(h.calls.filter((c) => c.name === 'log:start').length, 1);
  assert.equal(badge.classes.has('paused'), false);
  assert.equal(h.elements.get('#log-badge-text').textContent, '录制中');
});

test('session log: network drop pauses instead of stopping, auto-reconnect resumes', async () => {
  const h = await harness({ stubLog: false, renderStatusbar: true }), s = h.addSession();
  s.status = 'connected'; s.everConnected = true;
  h.setAPI(async (name) => name === 'log:start' ? { file: '/l/web_1.log', name: 'web_1.log' } : {});
  await h.toggleSessionRecord(s.sessionId);
  h.handleSessionStatus({ sessionId: s.sessionId, state: 'disconnected', reason: 'network' });
  assert.equal(s.logActive, true);
  assert.equal(h.calls.some((c) => c.name === 'log:stop'), false, '网络断开不再静默停录');
  assert.equal(h.elements.get('#log-badge').classes.has('paused'), true);
  assert.ok(h.timers.size > 0, '已排队自动重连');
  await h.tick();
  assert.equal(s.status, 'connected');
  assert.equal(s.logActive, true);
  assert.equal(h.calls.filter((c) => c.name === 'log:start').length, 1);
  assert.equal(h.elements.get('#log-badge').classes.has('paused'), false);
  assert.equal(h.elements.get('#log-badge-text').textContent, '录制中');
});

test('session log: rapid double toggle starts only one log', async () => {
  const h = await harness({ stubLog: false }), s = h.addSession();
  s.status = 'connected';
  let release; const gate = new Promise((r) => { release = r; });
  h.setAPI(async (name) => { if (name === 'log:start') { await gate; return { file: '/l/a.log', name: 'a.log' }; } return {}; });
  const first = h.toggleSessionRecord(s.sessionId);
  const second = h.toggleSessionRecord(s.sessionId);
  release();
  await Promise.all([first, second]);
  assert.equal(h.calls.filter((c) => c.name === 'log:start').length, 1);
  assert.equal(s.logActive, true);
});

test('session log: stopping a text recording shows a save toast with a reveal action', async () => {
  const h = await harness({ stubLog: false }), s = h.addSession();
  s.status = 'connected'; s.logActive = true; s.logFormat = 'text'; s.logFile = '/l/web_1.log';
  h.setAPI(async (name) => name === 'log:stop' ? { file: '/l/web_1.log', name: 'web_1.log', bytes: 2048 } : {});
  await h.toggleSessionRecord(s.sessionId);
  assert.equal(s.logActive, false);
  while (h.timers.size) await h.tick();
  const saved = h.notices.find((n) => String(n[0]).startsWith('会话录制已保存'));
  assert.ok(saved, JSON.stringify(h.notices));
  assert.match(saved[0], /web_1\.log（2\.0 KB）/);
  assert.equal(saved[2].action.label, '在文件夹中显示');
  await saved[2].action.run();
  assert.deepEqual(h.reveals, ['/l/web_1.log']);
});

test('session log: closing a tab with several recording sessions aggregates the toast', async () => {
  const h = await harness({ stubLog: false });
  const a = h.addSession(), b = h.addSession(), c = h.addSession();
  for (const s of [a, b, c]) { s.logActive = true; s.logFile = '/l/' + s.sessionId + '.log'; }
  h.setAPI(async (name, payload) => name === 'log:stop' ? { file: '/l/' + payload.sessionId + '.log', name: payload.sessionId + '.log', bytes: 10 } : {});
  await h.closeSession(a.sessionId, { checkTransfers: false });
  await h.closeSession(b.sessionId, { checkTransfers: false });
  await h.closeSession(c.sessionId, { checkTransfers: false });
  await new Promise((r) => setImmediate(r));
  assert.equal(h.calls.filter((x) => x.name === 'log:stop').length, 3);
  assert.ok(h.calls.every((x) => x.name !== 'log:stop' || x.payload.reason === 'closed'));
  while (h.timers.size) await h.tick();
  const aggregate = h.notices.find((n) => n[0] === '已保存 3 份会话录制');
  assert.ok(aggregate, JSON.stringify(h.notices));
  assert.equal(aggregate[2].action.label, '打开录像文件夹');
});

test('session log: statusbar log badge covers recording, paused, busy and no-session states', async () => {
  const h = await harness({ stubLog: false, renderStatusbar: true }), s = h.addSession();
  s.status = 'connected';
  h.updateStatusbar(s);
  const badge = h.elements.get('#log-badge');
  const badgeText = h.elements.get('#log-badge-text');
  assert.equal(badge.classes.has('hidden'), true, '未录制时不占据状态栏');
  s.logActive = true;
  h.updateStatusbar(s);
  assert.equal(badge.classes.has('hidden'), false);
  assert.equal(badge.classes.has('paused'), false);
  assert.equal(badgeText.textContent, '录制中');
  assert.match(badge.title, /^停止录制/);
  s.logBusy = true;
  h.updateStatusbar(s);
  assert.match(badge.title, /^正在处理录制操作/);
  s.logBusy = false;
  s.status = 'disconnected';
  h.updateStatusbar(s);
  assert.equal(badge.classes.has('paused'), true);
  assert.equal(badgeText.textContent, '录制暂停');
  assert.match(badge.title, /已暂停/);
  h.updateStatusbar(null);
  assert.equal(badge.classes.has('hidden'), true, '没有会话时徽标隐藏');
});

// —— 会话录制(单一入口):cast 只是默认格式,格式由设置页决定 ——
test('session record: starts recording with real cols/rows and follows the settings format', async () => {
  const h = await harness({ stubLog: false, renderStatusbar: true }), s = h.addSession();
  s.status = 'connected';
  h.setAPI(async (name) => (name === 'log:start' ? { file: '/l/web_1.cast', name: 'web_1.cast', format: 'cast' } : {}));
  const r = await h.toggleSessionRecord(s.sessionId);
  const start = h.calls.find((c) => c.name === 'log:start');
  assert.equal(start.payload.format, undefined, '格式由设置页与后端裁决,命令不再固定传 cast');
  assert.equal(start.payload.cols, 80, '真实列宽要写进 .cast 文件头');
  assert.equal(start.payload.rows, 24);
  assert.deepEqual([s.logActive, s.logFormat, s.logFile], [true, 'cast', '/l/web_1.cast']);
  assert.equal(r.file, '/l/web_1.cast');
  assert.equal(r.name, 'web_1.cast');
  assert.equal(r.format, 'cast');
  assert.equal(r.started, true);
  // 徽标统一「录制中」:cast 与 text/raw 只在落盘格式上不同,不再分两套文案
  assert.equal(h.elements.get('#log-badge-text').textContent, '录制中');
  assert.match(h.elements.get('#log-badge').title, /^停止录制/);
});

test('session record: stopping a cast session offers 立即回放 instead of the aggregate toast', async () => {
  const h = await harness({ stubLog: false }), s = h.addSession();
  s.status = 'connected'; s.logActive = true; s.logFormat = 'cast'; s.logFile = '/l/web_1.cast';
  h.setAPI(async (name) => (name === 'log:stop' ? { file: '/l/web_1.cast', name: 'web_1.cast', format: 'cast', bytes: 10 } : {}));
  const r = await h.toggleSessionRecord(s.sessionId);
  assert.equal(s.logActive, false);
  assert.equal(s.logFormat, 'cast', '停止后保留格式,供徽标/回放入口判断');
  assert.equal(r.stopped, true);
  assert.equal(h.timers.size, 0, 'cast 停止不进汇总队列,否则关标签时回放入口会被合并吞掉');
  const notice = h.notices.find((n) => String(n[0]).startsWith('录像已保存'));
  assert.ok(notice, JSON.stringify(h.notices));
  assert.equal(notice[2].action.label, '立即回放');
});

test('session record: 同一个命令在录制中即停止,不再出现「日志在录所以拒绝录像」', async () => {
  const h = await harness({ stubLog: false }), s = h.addSession();
  s.status = 'connected'; s.logActive = true; s.logFormat = 'text'; s.logFile = '/l/web_1.log';
  h.setAPI(async (name) => (name === 'log:stop' ? { file: '/l/web_1.log', name: 'web_1.log', format: 'text', bytes: 5 } : {}));
  const r = await h.toggleSessionRecord(s.sessionId);
  assert.equal(r && r.stopped, true, '单一命令在录制中就是「停止录制」,格式不制造第二条命令');
  assert.equal(h.calls.filter((c) => c.name === 'log:stop').length, 1);
  assert.equal(h.calls.filter((c) => c.name === 'log:start').length, 0, '停止不会再顶一个新文件');
  assert.equal(s.logActive, false);
  assert.ok(!s.logBusy, '停止后不能留下忙碌闸门');
  // 停掉后立刻可以按设置页格式重新开始
  h.setAPI(async (name) => (name === 'log:start' ? { file: '/l/web_2.cast', name: 'web_2.cast', format: 'cast' } : {}));
  const started = await h.toggleSessionRecord(s.sessionId);
  assert.equal(started.started, true);
  assert.equal(s.logFormat, 'cast');
});

// —— 会话日志 0.5.0:开始记录时写入已有内容 ——
async function logBufferHarness(lines, { inAlt = false, includeScreen = true } = {}) {
  const h = await harness({ stubLog: false });
  const s = h.addSession();
  s.status = 'connected';
  s.inAltScreen = inAlt;
  s.term.buffer = {
    normal: { length: lines.length, getLine: (i) => ({ translateToString: () => lines[i] || '', isWrapped: false }) },
  };
  h.state.settings = { sessionLog: { includeScreen } };
  h.setAPI(async (name, payload) => (name === 'log:start' ? { file: '/l/x.log', name: 'x.log', payload } : {}));
  return { h, s };
}

test('session log: manual start includes existing screen content from the normal buffer', async () => {
  const { h, s } = await logBufferHarness(['before-1', 'before-2', '   ']);
  await h.toggleSessionRecord(s.sessionId);
  const start = h.calls.find((c) => c.name === 'log:start');
  assert.equal(JSON.stringify(start.payload.preamble), JSON.stringify(['before-1', 'before-2']));
  assert.equal(start.payload.altScreen, false);
});

test('session log: alt-screen sessions start without preamble and mark altScreen', async () => {
  const { h, s } = await logBufferHarness(['vim content'], { inAlt: true });
  await h.toggleSessionRecord(s.sessionId);
  const start = h.calls.find((c) => c.name === 'log:start');
  assert.equal(JSON.stringify(start.payload.preamble), '[]');
  assert.equal(start.payload.altScreen, true);
});

test('session log: includeScreen=false skips preamble', async () => {
  const { h, s } = await logBufferHarness(['before-1'], { includeScreen: false });
  await h.toggleSessionRecord(s.sessionId);
  const start = h.calls.find((c) => c.name === 'log:start');
  assert.equal(JSON.stringify(start.payload.preamble), '[]');
});

test('session log: log:start/stop tracks seq and loadSessionLogState ignores stale status replies', async () => {
  const h = await harness({ stubLog: false, renderStatusbar: true }), s = h.addSession();
  s.status = 'connected';
  let releaseStaleStatus;
  const staleStatusGate = new Promise((r) => { releaseStaleStatus = r; });
  h.setAPI(async (name) => {
    if (name === 'log:status') {
      await staleStatusGate;
      return { active: true, file: '/l/stale_a.cast', format: 'text', seq: 1 };
    }
    if (name === 'log:start') {
      return { file: '/l/manual_b.cast', name: 'manual_b.cast', format: 'cast', seq: 5 };
    }
    if (name === 'log:stop') {
      return { active: false, file: '/l/manual_b.cast', name: 'manual_b.cast', format: 'cast', bytes: 32, seq: 6 };
    }
    return {};
  });

  // 发起一个慢响应的 log:status，同时手工开始新录制（seq=5）
  h.loadSessionLogState(s);
  await h.toggleSessionRecord(s.sessionId);
  assert.equal(s.logActive, true);
  assert.equal(s.logFile, '/l/manual_b.cast');
  assert.equal(s.logFormat, 'cast');
  assert.equal(s.logSeq, 5);

  // 迟到的旧 log:status（seq=1）返回后绝不得覆写手工录制 B
  releaseStaleStatus();
  await new Promise((r) => setImmediate(r));
  assert.equal(s.logActive, true);
  assert.equal(s.logFile, '/l/manual_b.cast');
  assert.equal(s.logFormat, 'cast');
  assert.equal(s.logSeq, 5);

  // 停止录制推进 seq=6
  await h.toggleSessionRecord(s.sessionId);
  assert.equal(s.logActive, false);
  assert.equal(s.logSeq, 6);
});

test('session log: late log:stop and log:start IPC replies (with or without seq) never clobber newer B auto recording', async () => {
  // 1) A stop 迟到（带更小 seq）：期间 B auto(seq=3) 已生效，A stop(seq=2) 返回不得把 B 置为停录或改写格式
  {
    const h = await harness({ stubLog: false, renderStatusbar: true }), s = h.addSession();
    s.status = 'connected';
    s.logActive = true;
    s.logFile = '/l/a.log';
    s.logFormat = 'text';
    s.logSeq = 1;
    let releaseStop;
    const stopGate = new Promise((r) => { releaseStop = r; });
    h.setAPI(async (name) => {
      if (name === 'log:stop') {
        await stopGate;
        return { active: false, file: '/l/a.log', name: 'a.log', format: 'text', bytes: 12, seq: 2 };
      }
      return {};
    });

    const stopRun = h.toggleSessionRecord(s.sessionId);
    // 在途期间 B auto(seq=3) 已通过 log:state 生效
    s.logSeq = 3;
    s.logActive = true;
    s.logFile = '/l/b_auto.cast';
    s.logFormat = 'cast';

    releaseStop();
    await stopRun;
    assert.equal(s.logActive, true, '迟到的 A stop(seq=2) 不得把 B auto 置为 false');
    assert.equal(s.logFile, '/l/b_auto.cast');
    assert.equal(s.logFormat, 'cast');
    assert.equal(s.logSeq, 3);
  }

  // 2) A stop 迟到（无 seq 兼容路径：既覆盖 B 带 seq，也覆盖双方均无 seq 但文件已切到 B）
  for (const bHasSeq of [true, false]) {
    const h = await harness({ stubLog: false, renderStatusbar: true }), s = h.addSession();
    s.status = 'connected';
    s.logActive = true;
    s.logFile = '/l/a.log';
    s.logFormat = 'text';
    s.logSeq = 0;
    let releaseStop;
    const stopGate = new Promise((r) => { releaseStop = r; });
    h.setAPI(async (name) => {
      if (name === 'log:stop') {
        await stopGate;
        return { active: false, file: '/l/a.log', name: 'a.log', format: 'text', bytes: 12 };
      }
      return {};
    });

    const stopRun = h.toggleSessionRecord(s.sessionId);
    if (bHasSeq) s.logSeq = 4;
    s.logActive = true;
    s.logFile = '/l/b_auto.cast';
    s.logFormat = 'cast';

    releaseStop();
    await stopRun;
    assert.equal(s.logActive, true, `bHasSeq=${bHasSeq}: 无 seq 的 A stop 迟到不得关闭 B auto`);
    assert.equal(s.logFile, '/l/b_auto.cast');
    assert.equal(s.logFormat, 'cast');
    assert.equal(s.logSeq, bHasSeq ? 4 : 0);
  }

  // 3) A start 迟到（带更小 seq）：期间 B auto(seq=5) 已生效，A start(seq=2) 回包不得覆写 B 的 file/format/active
  {
    const h = await harness({ stubLog: false, renderStatusbar: true }), s = h.addSession();
    s.status = 'connected';
    let releaseStart;
    const startGate = new Promise((r) => { releaseStart = r; });
    h.setAPI(async (name) => {
      if (name === 'log:start') {
        await startGate;
        return { file: '/l/a_manual.log', name: 'a_manual.log', format: 'text', seq: 2 };
      }
      return {};
    });

    const startRun = h.toggleSessionRecord(s.sessionId);
    s.logSeq = 5;
    s.logActive = true;
    s.logFile = '/l/b_auto.cast';
    s.logFormat = 'cast';

    releaseStart();
    await startRun;
    assert.equal(s.logActive, true);
    assert.equal(s.logFile, '/l/b_auto.cast', '迟到的 A start(seq=2) 不得覆写 B auto 文件');
    assert.equal(s.logFormat, 'cast', '迟到的 A start(seq=2) 不得覆写 B auto 格式');
    assert.equal(s.logSeq, 5);
  }

  // 4) A start 迟到（无 seq 兼容路径：既覆盖 B 带 seq，也覆盖双方均无 seq 但文件已切到 B）
  for (const bHasSeq of [true, false]) {
    const h = await harness({ stubLog: false, renderStatusbar: true }), s = h.addSession();
    s.status = 'connected';
    s.logSeq = 0;
    let releaseStart;
    const startGate = new Promise((r) => { releaseStart = r; });
    h.setAPI(async (name) => {
      if (name === 'log:start') {
        await startGate;
        return { file: '/l/a_manual.log', name: 'a_manual.log', format: 'text' };
      }
      return {};
    });

    const startRun = h.toggleSessionRecord(s.sessionId);
    if (bHasSeq) s.logSeq = 6;
    s.logActive = true;
    s.logFile = '/l/b_auto.cast';
    s.logFormat = 'cast';

    releaseStart();
    await startRun;
    assert.equal(s.logActive, true);
    assert.equal(s.logFile, '/l/b_auto.cast', `bHasSeq=${bHasSeq}: 无 seq 的 A start 迟到不得覆写 B auto`);
    assert.equal(s.logFormat, 'cast');
    assert.equal(s.logSeq, bHasSeq ? 6 : 0);
  }
});

/* ---------------- 行内 Ghost Text(补全提示) ----------------
   定位的真相来自 xterm buffer 光标,绘制层用替身给出固定几何:
   窗格 (100,100)、.xterm-screen 起点 (108,106)、80×24 格、每格 10×17 ——
   于是「第 c 格」= left 8 + c*10,数字可以逐格核对。 */

const GHOST_PROMPT = PROMPT;

async function ghostHarness({ terminal = HeadlessTerminal, history = [], snippets = null } = {}) {
  let historyCalls = 0;
  const h = await harness({ terminal });
  h.setAPI(async (name) => {
    if (name === 'history:list') { historyCalls++; return history; }
    if (name === 'ssh:setReadonly') return {};
    return {};
  });
  const s = h.createInputSession({ id: 'host-a', host: 'example.invalid', username: 'root', port: 22 });
  s.status = 'connected'; h.state.activeId = s.sessionId;
  if (snippets) h.state.settings = { terminal: { inlineSuggest: true }, snippets };
  const screen = h.paneElement();
  screen.className = 'xterm-screen';
  screen.getBoundingClientRect = () => ({ left: 108, top: 106, width: 800, height: 408 });
  s.pane.appendChild(screen);
  s.pane.clientLeft = 0; s.pane.clientTop = 0;
  s.pane.getBoundingClientRect = () => ({ left: 100, top: 100, width: 816, height: 428 });
  const out = (data) => (terminal ? new Promise((resolve) => s.term.write(data, resolve)) : Promise.resolve());
  const keys = (data) => (terminal ? s.term.input(data) : s.term.userInput(data));
  const settle = () => new Promise(setImmediate); // 让 history:list 的异步回包落地
  return { h, s, out, keys, settle, historyCalls: () => historyCalls };
}

const ghostShown = (s) => !!(s.ghostEl && !s.ghostEl.classList.contains('hidden'));
const ghostText = (s) => (s.ghostEl ? s.ghostEl.textContent : null);

test('Ghost:定位取自行模型(回显未到也不左偏)、块光标让出一格、字体跟随终端', async () => {
  const { s, out, settle } = await ghostHarness({ history: [{ hostId: 'host-a', cmd: 'git status --short', at: 2 }] });
  await out(GHOST_PROMPT);
  s.term.input('git st');
  await settle();
  assert.equal(ghostText(s), 'atus --short');
  assert.equal(s.ghostSuggestion.source, 'history');
  // 提示符 10 格 + 'git st' 6 格 → 输入末尾在第 16 格;实心块光标占着这一格,
  // 灰字从第 17 格起排 → left = 8 + 17*10 = 178。若按尚未回显的 buffer.cursorX(=10)
  // 摆就是 108 —— 正好压在 'git st' 上(叠字)+ 首字母落在光标块里(吞字)。
  assert.equal(s.ghostEl.style.left, '178px');
  assert.equal(s.ghostEl.style.top, '6px');
  assert.equal(s.ghostEl.style.fontFamily, s.term.options.fontFamily, '灰字必须与终端同字体');
  // 回显落地(onWriteParsed)后按真实光标校正:光标 = 16,位置仍是 178
  await out('git st');
  assert.equal(s.term.buffer.active.cursorX, 16);
  assert.equal(s.ghostEl.style.left, '178px');
  assert.equal(ghostShown(s), true);
});

test('Ghost:ArrowRight 只写尾巴(不发 \\x1b[C),Tab 不劫持', async () => {
  const { h, s, keys, settle } = await ghostHarness({ terminal: null, history: [{ cmd: 'git status --short', at: 2 }] });
  keys('git st');
  await settle();
  assert.equal(ghostShown(s), true);
  const handler = s.term.keyHandler;
  assert.equal(typeof handler, 'function');
  const key = (name) => ({ type: 'keydown', key: name, shiftKey: false, ctrlKey: false, metaKey: false, altKey: false,
    preventDefault() { this.prevented = true; } });

  const tab = key('Tab');
  assert.equal(handler(tab), true, 'Tab 留给远端 Shell 的补全');
  assert.equal(tab.prevented, undefined);

  const right = key('ArrowRight');
  assert.equal(handler(right), false);
  assert.equal(right.prevented, true);
  await settle();
  assert.equal(ghostShown(s), false);
  const sent = h.calls.filter((c) => c.name === 'ssh:write');
  assert.deepEqual(sent.map((c) => c.payload.data), ['git st', 'atus --short'], '只写尾巴,不把光标右移序列发给 shell');
  assert.equal(s.histBuf, 'git status --short');
});

test('Ghost:Esc 只收起提示(不透传 \\x1b、不污染行模型)', async () => {
  const { h, s, keys, settle } = await ghostHarness({ terminal: null, history: [{ cmd: 'git status --short', at: 2 }] });
  keys('git st');
  await settle();
  assert.equal(ghostShown(s), true);
  const ev = { type: 'keydown', key: 'Escape', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false,
    preventDefault() { this.prevented = true; } };
  assert.equal(s.term.keyHandler(ev), false);
  assert.equal(ev.prevented, true);
  assert.equal(ghostShown(s), false);
  assert.equal(s.cmdLine.dirty, false, '行模型不能被残留转义标脏');
  assert.equal(s.histBuf, 'git st');
  const sentEsc = h.calls.filter((c) => c.name === 'ssh:write');
  assert.deepEqual(sentEsc.map((c) => c.payload.data), ['git st'], '\\x1b 不能发给 shell');
});

test('Ghost:回显后重定位、滚出底部收起、清屏/只读/清空终端立即收起', async () => {
  // 这里用终端替身:光标位置可手动设置(模拟回显顺序),真实 xterm 的用例在上两条。
  const { h, s, keys, settle } = await ghostHarness({ terminal: null, history: [{ cmd: 'git status --short', at: 2 }] });
  const show = async () => { keys('\x03'); keys('git st'); await settle(); };
  await show();
  assert.equal(ghostShown(s), true);
  assert.equal(s.ghostEl.style.left, '18px', 'onData 时 buffer 光标还在第 0 格');

  // 回显落地 → 按真实光标重定位
  s.term.setCursor(16);
  s.term.fireWriteParsed();
  assert.equal(s.ghostEl.style.left, '178px');

  // 回滚到历史(viewportY !== baseY):屏幕上的行不是当前输入行,收起
  Object.assign(s.term.buffer.active, { viewportY: 3, baseY: 9 });
  s.term.fireScroll();
  assert.equal(ghostShown(s), false);
  Object.assign(s.term.buffer.active, { viewportY: 9, baseY: 9 });

  // 清屏 CSI 2J / 3J 收起;其他 J(擦到行尾等)不动灰字
  await show();
  const eraseDisplay = s.term.parser.csi.filter(([id]) => id && id.final === 'J').map(([, fn]) => fn);
  assert.equal(eraseDisplay.length, 1);
  eraseDisplay[0]([0]);
  assert.equal(ghostShown(s), true, 'CSI 0J 只是擦到行尾,提示仍然有效');
  eraseDisplay[0]([2]);
  assert.equal(ghostShown(s), false);
  await show();
  eraseDisplay[0]([3]);
  assert.equal(ghostShown(s), false);

  // 切只读:输入被丢弃,提示无意义
  await show();
  assert.equal(ghostShown(s), true);
  await h.toggleReadonly(s.sessionId);
  assert.equal(s.readOnly, true);
  assert.equal(ghostShown(s), false);

  // 清空终端
  s.readOnly = false;
  await show();
  assert.equal(ghostShown(s), true);
  h.clearActiveTerm(s.sessionId);
  assert.equal(ghostShown(s), false);
});

test('Ghost:刚执行的命令立即进缓存(不等 30s TTL,不重新拉历史)', async () => {
  const { s, h, keys, out, settle, historyCalls } = await ghostHarness({ history: [{ cmd: 'ls -la', at: 1 }] });
  await out(GHOST_PROMPT);
  keys('ls');
  await settle();
  assert.equal(historyCalls(), 1, '缓存是异步拉的,只拉一次');
  assert.equal(ghostText(s), ' -la');

  // 放弃当前行,执行一条新命令并等回显判定入库
  keys('\x03');
  keys('git status --short');
  await out('git status --short');
  keys('\r');
  await out('\r\n' + GHOST_PROMPT);
  assert.deepEqual(h.calls.filter((c) => c.name === 'history:add').map((c) => c.payload.cmd), ['git status --short']);

  // 前缀立刻能补上:靠 addCommandHistory 前插缓存,而不是等 TTL 过期重拉
  keys('git st');
  await settle();
  assert.equal(ghostText(s), 'atus --short');
  assert.equal(historyCalls(), 1, '命中本机缓存,不该再拉一次 history:list');
});

test('Ghost:快速连接使用会话级缓存，循环打开/关闭 1,000 次（含在途 resolve/reject）不泄漏到全局 Map', async () => {
  const h = await harness();
  const settle = () => new Promise(setImmediate);

  // 1) 活跃快速连接会话：验证三种 quick 形态（connection.kind、quick-* 前缀、host.quick）都走会话级缓存
  let fetchCount = 0;
  h.setAPI(async (name) => {
    if (name === 'history:list') {
      fetchCount += 1;
      return [{ cmd: 'uname -a', at: 1 }];
    }
    return {};
  });
  const activeQuickVariants = [
    { sessionId: 'q-conn', host: { id: 'ephemeral-no-prefix', username: 'root', host: '10.0.0.1' }, connection: { kind: 'quick' } },
    { sessionId: 'q-prefix', host: { id: 'quick-' + crypto.randomUUID(), username: 'root', host: '10.0.0.2' } },
    { sessionId: 'q-flag', host: { id: 'temp-flag', quick: true, username: 'root', host: '10.0.0.3' } },
  ];
  for (const qs of activeQuickVariants) {
    h.state.sessions.set(qs.sessionId, qs);
    assert.equal(h.ghostHistoryOf(qs).length, 0);
    await settle();
    assert.equal(h.ghostHistory.size, 0, '快速连接绝不能写入全局 ghostHistory');
    assert.equal(h.quickGhostHistory.has(qs), true, '快速连接写入会话级 WeakMap 缓存');
    assert.equal(h.ghostHistoryOf(qs)[0].cmd, 'uname -a');
    // rememberGhostHistory 也只更新会话级缓存，不污染全局 ghostHistory
    h.rememberGhostHistory(qs, 'uptime -p');
    assert.equal(h.ghostHistory.size, 0);
    assert.equal(h.ghostHistoryOf(qs)[0].cmd, 'uptime -p');
    h.state.sessions.delete(qs.sessionId);
  }
  assert.equal(fetchCount, activeQuickVariants.length);

  // 2) 循环 1,000 次快速连接会话：发起 history:list 后立即关闭，覆盖 resolve（500 次）与 reject（500 次）
  const pending = [];
  h.setAPI((name) => {
    if (name !== 'history:list') return Promise.resolve({});
    return new Promise((resolve, reject) => pending.push({ resolve, reject }));
  });
  const closedSessions = [];
  for (let i = 0; i < 1000; i++) {
    const qs = i % 2 === 0
      ? { sessionId: `quick-loop-${i}`, host: { id: 'quick-' + crypto.randomUUID(), username: 'u', host: 'h' } }
      : { sessionId: `quick-loop-${i}`, host: { id: `ephemeral-${i}`, username: 'u', host: 'h' }, connection: { kind: 'quick' } };
    h.state.sessions.set(qs.sessionId, qs);
    h.ghostHistoryOf(qs);
    h.state.sessions.delete(qs.sessionId);
    closedSessions.push(qs);
  }
  assert.equal(pending.length, 1000);
  for (let i = 0; i < 1000; i++) {
    if (i < 500) pending[i].resolve([{ cmd: `cmd-${i}`, at: i }]);
    else pending[i].reject(new Error(`fail-${i}`));
  }
  await settle();
  assert.equal(h.state.sessions.size, 0);
  assert.equal(h.ghostHistory.size, 0, '1,000 次快速连接关闭后全局 ghostHistory 必须保持 0 键');
  for (const qs of closedSessions) {
    assert.equal(h.quickGhostHistory.has(qs), false, '在途关闭的快速连接不得在 resolve/reject 后回填会话缓存');
    assert.equal(qs.ghostFetching, false, 'finally 必须清理 ghostFetching');
  }

  // 3) 普通主机在途关闭时（resolve 与 reject）同样不得回填全局缓存
  for (const shouldReject of [false, true]) {
    let settleReq;
    h.setAPI((name) => name === 'history:list'
      ? new Promise((resolve, reject) => { settleReq = () => shouldReject ? reject(new Error('closed')) : resolve([{ cmd: 'late', at: 1 }]); })
      : Promise.resolve({}));
    const s = h.addSession({ id: `saved-closed-${shouldReject}`, host: 'example.invalid', username: 'root', port: 22 });
    h.ghostHistoryOf(s);
    h.state.sessions.delete(s.sessionId);
    settleReq();
    await settle();
    assert.equal(h.ghostHistory.size, 0, '已关闭的普通会话迟到响应不得回填缓存');
    assert.equal(s.ghostFetching, false);
  }
});

test('Ghost:并发清空历史阻断在途请求回填（resolve/reject），且后续查询与重叠重拉均干净生效', async () => {
  const settle = () => new Promise(setImmediate);

  // 1) 普通主机与快速连接：在途期间清空历史（直接调用与 nb:history-changed 事件），resolve/reject 均不回填
  for (const isQuick of [false, true]) {
    for (const shouldReject of [false, true]) {
      const h = await harness();
      const pending = [];
      h.setAPI((name) => {
        if (name !== 'history:list') return Promise.resolve({});
        return new Promise((resolve, reject) => pending.push({ resolve, reject }));
      });
      const host = isQuick
        ? { id: 'quick-' + crypto.randomUUID(), quick: true, host: 'q.invalid', username: 'root', port: 22 }
        : { id: 'host-clear', host: 'example.invalid', username: 'root', port: 22 };
      const s = h.addSession(host);
      s.status = 'connected';

      // 发起第 1 次请求（v0）
      assert.equal(h.ghostHistoryOf(s).length, 0);
      assert.equal(pending.length, 1);
      assert.equal(s.ghostFetching, true);

      // 在途期间清空历史
      if (shouldReject) h.dispatchWindowEvent({ type: 'nb:history-changed' });
      else h.clearGhostHistory();
      assert.equal(s.ghostFetching, false, '清空历史后立即释放拉取锁，允许下一次查询重拉');

      // 第 1 次过期请求落地（resolve 或 reject）
      if (shouldReject) pending[0].reject(new Error('stale-failure'));
      else pending[0].resolve([{ cmd: 'stale-before-clear', at: 1 }]);
      await settle();

      assert.equal(h.ghostHistory.size, 0, '过期回包不得回填全局缓存');
      assert.equal(h.quickGhostHistory.has(s), false, '过期回包不得回填快速连接缓存');
      assert.equal(pending.length, 1, '过期回包不得触发多余重拉');

      // 下一次查询发起全新请求（v1）并正常落库
      assert.equal(h.ghostHistoryOf(s).length, 0);
      assert.equal(pending.length, 2);
      pending[1].resolve([{ cmd: 'fresh-after-clear', at: 2 }]);
      await settle();

      assert.equal(s.ghostFetching, false);
      const list = h.ghostHistoryOf(s);
      assert.deepEqual(Array.from(list, (it) => it.cmd), ['fresh-after-clear']);
      assert.equal(h.ghostHistory.size, isQuick ? 0 : 1);
      assert.equal(h.quickGhostHistory.has(s), isQuick);
    }
  }

  // 2) 清空后尚未等旧请求结束就立刻发起新查询：旧请求迟到不得覆盖新缓存或错清 s.ghostFetching
  const h = await harness();
  const pending = [];
  h.setAPI((name) => name === 'history:list'
    ? new Promise((resolve, reject) => pending.push({ resolve, reject }))
    : Promise.resolve({}));
  const s = h.addSession({ id: 'host-overlap', host: 'example.invalid', username: 'root', port: 22 });
  h.ghostHistoryOf(s);
  assert.equal(pending.length, 1);

  h.clearGhostHistory();
  // 在请求 #1 仍在途时发起请求 #2
  h.ghostHistoryOf(s);
  assert.equal(pending.length, 2);
  assert.equal(s.ghostFetching, true);

  // 旧请求 #1 先落地：不得写入旧数据，也不得把请求 #2 的 ghostFetching 清掉
  pending[0].resolve([{ cmd: 'old-v0', at: 1 }]);
  await settle();
  assert.equal(h.ghostHistory.size, 0);
  assert.equal(s.ghostFetching, true, '旧请求 finally 不得清除新请求的 ghostFetching');

  // 新请求 #2 落地：正常写入并释放状态
  pending[1].resolve([{ cmd: 'new-v1', at: 2 }]);
  await settle();
  assert.equal(s.ghostFetching, false);
  assert.deepEqual(Array.from(h.ghostHistoryOf(s), (it) => it.cmd), ['new-v1']);
});

test('Ghost:普通主机多标签共享缓存、rememberGhostHistory 跨标签传播，且 LRU 超容淘汰最久未用键', async () => {
  const h = await harness();
  const settle = () => new Promise(setImmediate);
  let historyCalls = 0;
  h.setAPI(async (name, payload) => {
    if (name === 'history:list') {
      historyCalls += 1;
      return [{ cmd: `seed-${payload.hostId}`, at: 1 }];
    }
    return {};
  });

  // 1) 同主机多标签共享缓存与前插传播
  const hostShared = { id: 'host-shared', host: 'shared.invalid', username: 'dev', port: 22 };
  const tab1 = h.addSession(hostShared);
  const tab2 = h.addSession(hostShared);
  h.ghostHistoryOf(tab1);
  await settle();
  assert.equal(historyCalls, 1);
  assert.deepEqual(Array.from(h.ghostHistoryOf(tab2), (it) => it.cmd), ['seed-host-shared']);
  assert.equal(historyCalls, 1, '同主机第二标签直接命中共享缓存，不重复拉取');

  h.rememberGhostHistory(tab1, 'kubectl get pods');
  assert.deepEqual(Array.from(h.ghostHistoryOf(tab2), (it) => it.cmd), ['kubectl get pods', 'seed-host-shared']);
  assert.equal(historyCalls, 1);

  // 2) 有界 LRU：填满 GHOST_HOST_CACHE_LIMIT 后，读命中与写更新均刷新最近使用顺序并淘汰最旧键
  h.clearGhostHistory();
  const limit = h.GHOST_HOST_CACHE_LIMIT;
  assert.ok(limit > 0 && Number.isInteger(limit));
  const sessions = [];
  for (let i = 0; i < limit; i++) {
    const s = h.addSession({ id: `lru-host-${i}`, host: `h${i}.invalid`, username: 'root', port: 22 });
    sessions.push(s);
    h.ghostHistoryOf(s);
  }
  await settle();
  assert.equal(h.ghostHistory.size, limit);

  // 读刷新 lru-host-0，写刷新 lru-host-2 → 最久未用依次变为 lru-host-1、lru-host-3
  assert.equal(h.ghostHistoryOf(sessions[0])[0].cmd, 'seed-lru-host-0');
  h.rememberGhostHistory(sessions[2], 'echo touched');

  // 新增两个普通主机触发淘汰
  const extra1 = h.addSession({ id: 'lru-host-extra-1', host: 'e1.invalid', username: 'root', port: 22 });
  const extra2 = h.addSession({ id: 'lru-host-extra-2', host: 'e2.invalid', username: 'root', port: 22 });
  h.ghostHistoryOf(extra1);
  h.ghostHistoryOf(extra2);
  await settle();

  assert.equal(h.ghostHistory.size, limit, '全局普通主机缓存不得超过 LRU 容量上限');
  assert.equal(h.ghostHistory.has('lru-host-0'), true, '读命中应刷新 LRU 顺序，不被淘汰');
  assert.equal(h.ghostHistory.has('lru-host-2'), true, 'rememberGhostHistory 应刷新 LRU 顺序，不被淘汰');
  assert.equal(h.ghostHistory.has('lru-host-1'), false, '最久未用的 lru-host-1 应被淘汰');
  assert.equal(h.ghostHistory.has('lru-host-3'), false, '次久未用的 lru-host-3 应被淘汰');
  assert.equal(h.ghostHistory.has('lru-host-extra-1'), true);
  assert.equal(h.ghostHistory.has('lru-host-extra-2'), true);
});

/* ---------------- 纯文件分屏保活 / 真断链重连 ---------------- */

function addMockFilePane(h, { stale = false } = {}) {
  const id = `file-${h.tab.panes.size}`;
  const el = h.paneElement();
  const pane = {
    id, kind: 'file', el, sessionId: null, stale, staleReason: stale ? '连接已断开 — 重连后自动恢复' : '',
    statusText: stale ? '连接已断开 — 重连后自动恢复' : '', cwd: '/srv', entries: [], hist: [], selectedNames: [],
  };
  h.tab.panes.set(id, pane);
  const leaf = { type: 'leaf', paneId: id };
  h.tab.layout = h.tab.layout ? { type: 'h', ratio: 0.62, a: h.tab.layout, b: leaf } : leaf;
  return pane;
}

test('文件分屏保活:关闭最后一个终端窗格不调用 ssh:disconnect,会话转 headless 继续供文件传输', async () => {
  const h = await harness({ renderStatusbar: true }), s = h.addSession();
  s.status = 'connected';
  const fp = addMockFilePane(h);
  h.tab.activePaneId = s.paneId;
  await h.closeSession(s.sessionId, { checkTransfers: false });

  assert.equal(h.calls.some((c) => c.name === 'ssh:disconnect'), false, '保活路径不能断链');
  assert.equal(h.state.sessions.get(s.sessionId), s, '会话仍留在 state.sessions');
  assert.equal(s.headless, true);
  assert.equal(s.paneId, null);
  assert.equal(s.pane, null);
  assert.equal(h.tab.panes.has(fp.id), true, '文件分屏保留');
  assert.equal(h.tab.panes.size, 1, '终端窗格已摘除');
  assert.equal(h.tab.sessionId, s.sessionId, '标签主会话仍是后台传输会话');
  assert.equal(h.tab.activePaneId, fp.id);
  assert.equal(fp.el.focusCount, 1, '关闭终端窗格后 DOM 焦点落到文件分屏(免再点一下即可按 Enter 重连)');
  assert.equal(h.elements.get('#status-text').textContent, '已连接 root@example.invalid:22 · 仅文件');
});

test('纯文件分屏关闭 headless 会话(关闭标签/最后文件分屏)时真正断链并从 state.sessions 清理', async () => {
  const h = await harness({ renderStatusbar: true }), s = h.addSession();
  s.status = 'connected';
  const fp = addMockFilePane(h);
  h.tab.activePaneId = s.paneId;
  await h.closeSession(s.sessionId, { checkTransfers: false });
  assert.equal(s.headless, true);

  // 场景 A:最后一个文件分屏关闭后由 closeActivePane 清理 headless 会话
  // 再造一个空终端窗格,避免 leafCount<=1 走到被 harness stub 的 closeTab
  const emptyEl = h.paneElement();
  h.tab.panes.set('empty-1', { id: 'empty-1', sessionId: null, el: emptyEl });
  h.tab.layout = { type: 'h', ratio: 0.5, a: h.tab.layout, b: { type: 'leaf', paneId: 'empty-1' } };
  h.state.activeId = s.sessionId;
  h.closeActivePane(fp.id, h.tab.id);

  assert.equal(h.calls.filter((c) => c.name === 'ssh:disconnect').length, 1, '必须真正断开 SSH');
  assert.equal(h.state.sessions.has(s.sessionId), false, '会话从 state.sessions 删除');
  assert.equal(h.tab.panes.has(fp.id), false);
});

test('纯文件分屏标签切换/重连:activeId 指向 headless 会话,状态栏与 reconnect 可用', async () => {
  const h = await harness({ renderStatusbar: true }), s = h.addSession();
  s.status = 'connected';
  addMockFilePane(h);
  h.tab.activePaneId = s.paneId;
  await h.closeSession(s.sessionId, { checkTransfers: false });
  assert.equal(s.headless, true);

  // 切到另一个标签再切回纯文件分屏:activeId 必须回到 headless 会话
  const tabB = { id: 'tab-b', el: h.paneElement(), panes: new Map(), layout: null };
  h.state.tabs.set(tabB.id, tabB);
  const sb = h.addSession({ id: 'host-b', host: 'other.invalid', username: 'dev', port: 22 });
  h.state.activeTabId = tabB.id; h.state.activeId = sb.sessionId;
  h.activateTab(h.tab.id, false);
  assert.equal(h.state.activeId, s.sessionId, '切回纯文件标签后 activeId 指向后台会话');
  assert.equal(h.state.activeTabId, h.tab.id);
  assert.equal(h.elements.get('#status-text').textContent, '已连接 root@example.invalid:22 · 仅文件');

  // 断链:状态栏显示断链 + 重连按钮启用;重连后恢复已连接(仅文件)
  s.status = 'disconnected';
  h.updateStatusbar(s);
  assert.ok(h.elements.get('#status-text').textContent.startsWith('已断开 root@example.invalid:22'));
  assert.equal(h.elements.get('#btn-reconnect').disabled, false);
  h.setAPI(async () => ({}));
  assert.equal(await h.reconnectSession(s.sessionId), true);
  assert.equal(s.status, 'connected');
  assert.equal(s.headless, true);
  assert.equal(h.elements.get('#status-text').textContent, '已连接 root@example.invalid:22 · 仅文件');
});

test('打开终端:纯文件标签为当前主机新建终端窗格并接管会话', async () => {
  const h = await harness({ renderStatusbar: true }), s = h.addSession();
  s.status = 'connected';
  addMockFilePane(h);
  h.tab.activePaneId = s.paneId;
  await h.closeSession(s.sessionId, { checkTransfers: false });
  assert.equal(s.headless, true);
  h.setAPI(async (name) => ({}));
  // harness 的 createSession 走 addSession stub(只创建会话,不真正连接);验证入口会创建新终端窗格
  const created = await h.openTerminalPane(h.tab.id);
  assert.ok(created && created.sessionId !== s.sessionId, '新建了终端会话');
  assert.ok([...h.tab.panes.values()].some((p) => p.sessionId === created.sessionId), '标签内重新出现终端窗格');
});

test('纯文件分屏放大后切换标签再切回:tab.sessionId 保留,headless 会话不被 zoomPaneId 过滤,状态栏仍绑本标签', async () => {
  const h = await harness({ renderStatusbar: true }), s = h.addSession();
  s.status = 'connected';
  const fp1 = addMockFilePane(h);
  const fp2 = addMockFilePane(h);
  h.tab.activePaneId = s.paneId;
  await h.closeSession(s.sessionId, { checkTransfers: false });
  assert.equal(s.headless, true);

  // 放大第二个纯文件分屏:tab.sessionId 不得被 pane.sessionId(null) 清空
  h.togglePaneZoom(fp2.id, h.tab.id);
  assert.equal(h.tab.zoomPaneId, fp2.id);
  assert.equal(h.tab.sessionId, s.sessionId, '纯文件放大保留标签主会话(headless)');
  assert.equal(h.tab.activePaneId, fp2.id);
  assert.equal(h.state.activeId, s.sessionId);
  assert.equal(fp2.el.focusCount, 0);

  // 切到标签 B 再切回标签 A:状态栏/activeId 必须回到本标签 headless 会话
  const tabB = { id: 'tab-b', el: h.paneElement(), panes: new Map(), layout: null, sessionId: 'session-b' };
  h.state.tabs.set(tabB.id, tabB);
  const sb = {
    sessionId: 'session-b', tabId: 'tab-b', paneId: 'pane-b', headless: false, status: 'connected', readOnly: false,
    host: { id: 'host-b', host: 'other.invalid', username: 'dev', port: 22 },
  };
  h.state.sessions.set(sb.sessionId, sb);
  tabB.panes.set('pane-b', { id: 'pane-b', sessionId: sb.sessionId, el: h.paneElement() });
  tabB.layout = { type: 'leaf', paneId: 'pane-b' };
  h.state.activeTabId = tabB.id; h.state.activeId = sb.sessionId;
  h.activateTab(h.tab.id, false);

  assert.equal(h.state.activeTabId, h.tab.id);
  assert.equal(h.state.activeId, s.sessionId, '切回后 activeId 指向本标签 headless 会话');
  assert.equal(h.tab.sessionId, s.sessionId);
  assert.equal(h.tab.zoomPaneId, fp2.id, '切换标签不丢放大状态');
  assert.equal(h.elements.get('#status-text').textContent, '已连接 root@example.invalid:22 · 仅文件');

  // 即使 tab.sessionId 意外缺失,activateTab 也不应把 headless 会话按 zoomPaneId 过滤掉
  h.tab.sessionId = null;
  h.state.activeId = sb.sessionId;
  h.activateTab(h.tab.id, false);
  assert.equal(h.state.activeId, s.sessionId, 'headless 会话不受 zoomPaneId 过滤');
});

/* ---------------- VNC/RDP 桌面窗格:聚焦切屏与分屏关闭(R1 回归) ---------------- */

function addMockDesktopPane(h, tab, kind, sessionId) {
  const id = `${kind}-${tab.panes.size + 1}`;
  const el = h.paneElement();
  const surface = { focusCount: 0, focus() { this.focusCount++; } };
  const pane = { id, kind, el, surface, sessionId, phase: sessionId ? 'connected' : 'idle',
    host: { id: 'host-mac', host: 'mac.local', port: 5900 }, pressedKeys: new Set() };
  tab.panes.set(id, pane);
  const leaf = { type: 'leaf', paneId: id };
  tab.layout = tab.layout ? { type: 'h', ratio: 0.5, a: tab.layout, b: leaf } : leaf;
  return pane;
}

test('已连接 VNC 桌面窗格:activatePane/activateTab 走桌面焦点,不被 pane.sessionId 误路由进 SSH', async () => {
  const h = await harness(), s = h.addSession();
  s.status = 'connected';
  const tabV = { id: 'tab-v', el: h.paneElement(), panes: new Map(), layout: null };
  h.state.tabs.set(tabV.id, tabV);
  const vncPane = addMockDesktopPane(h, tabV, 'vnc', 'vnc-s1');
  h.state.activeTabId = h.tab.id;
  h.state.activeId = s.sessionId;

  // 点击分屏 VNC 窗格标题栏:焦点落到画布,activeId 清空(不把桌面 sessionId 当 SSH 会话)
  h.activatePane(tabV.id, vncPane.id, true);
  assert.equal(h.state.activeTabId, tabV.id);
  assert.equal(tabV.activePaneId, vncPane.id);
  assert.equal(h.state.activeId, null);
  assert.equal(vncPane.surface.focusCount, 1, '焦点显式落到 VNC 画布');

  // 切去 SSH 标签再切回 VNC 标签:仍激活 VNC 窗格而不是找不到会话直接 return
  h.activateTab(h.tab.id, false);
  assert.equal(h.state.activeTabId, h.tab.id);
  assert.equal(h.state.activeId, s.sessionId);
  h.activateTab(tabV.id, false);
  assert.equal(h.state.activeTabId, tabV.id);
  assert.equal(tabV.activePaneId, vncPane.id, '切回标签后 VNC 窗格仍是活动窗格');
  assert.equal(h.state.activeId, null);
});

test('关闭分屏中的已连接 VNC/RDP 窗格:走 disposeDesktopPane 摘除,不被 SSH closeSession 吞掉', async () => {
  for (const kind of ['vnc', 'rdp']) {
    const h = await harness(), s = h.addSession();
    s.status = 'connected';
    const desktop = addMockDesktopPane(h, h.tab, kind, `${kind}-s1`);
    h.tab.activePaneId = desktop.id;
    h.state.activeId = null;
    assert.equal(h.tab.panes.size, 2);
    h.closeActivePane(desktop.id, h.tab.id);
    assert.equal(h.tab.panes.has(desktop.id), false, `${kind} 窗格已从标签摘除`);
    assert.equal(h.tab.panes.size, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(h.disposedDesktop)), [[kind, desktop.id]], '先回收桌面窗格的后端会话再摘除');
    assert.equal(h.state.sessions.has(s.sessionId), true, 'SSH 会话不受影响');
    assert.equal(h.calls.some((c) => c.name === 'ssh:disconnect'), false, '不误伤 SSH 会话');
  }
});

test('writeSessionInput serializes per-session ssh:write in strict order and surfaces busy feedback', async () => {
  const h = await harness({ renderStatusbar: true });
  const s = h.addSession();
  const other = h.addSession();
  s.status = 'connected';
  other.status = 'connected';
  h.state.activeId = s.sessionId;

  const resolvers = new Map();
  let inFlightForS = 0;
  let peakInFlightForS = 0;
  h.setAPI((name, payload) => {
    if (name !== 'ssh:write') return Promise.resolve({});
    if (payload.sessionId !== s.sessionId) return Promise.resolve({});
    inFlightForS += 1;
    peakInFlightForS = Math.max(peakInFlightForS, inFlightForS);
    return new Promise((resolve) => {
      const list = resolvers.get(payload.sessionId) || [];
      list.push(() => {
        inFlightForS -= 1;
        resolve({});
      });
      resolvers.set(payload.sessionId, list);
    });
  });

  const p1 = h.writeSessionInput(s.sessionId, 'first ');
  const p2 = h.writeSessionInput(s.sessionId, 'second ');
  const p3 = h.writeSessionInput(s.sessionId, '\x03');

  // 严格串行：仅第一笔 IPC 在途，后续按键排队且不堆积并发 IPC Promise
  assert.equal(writes(h).filter((c) => c.payload.sessionId === s.sessionId).length, 1);
  assert.equal(peakInFlightForS, 1);
  assert.equal(s.writeBusy, true);
  assert.equal(s.writeOverflow, false);
  assert.match(h.elements.get('#status-text').textContent, /输入繁忙/);
  assert.equal(h.elements.get('#status-hint').textContent, '输入繁忙，正在排队发送…');
  assert.equal(h.elements.get('#status-hint').classes.has('hidden'), false);

  // 其它会话不受阻塞，立即独立发送
  assert.equal(await h.writeSessionInput(other.sessionId, 'independent'), true);
  assert.equal(writes(h).filter((c) => c.payload.sessionId === other.sessionId).length, 1);

  // 逐条放行，验证严格 FIFO 顺序与状态栏繁忙提示恢复
  resolvers.get(s.sessionId).shift()();
  assert.equal(await p1, true);
  assert.equal(writes(h).filter((c) => c.payload.sessionId === s.sessionId).length, 2);
  assert.equal(s.writeBusy, true);

  resolvers.get(s.sessionId).shift()();
  assert.equal(await p2, true);
  assert.equal(writes(h).filter((c) => c.payload.sessionId === s.sessionId).length, 3);

  resolvers.get(s.sessionId).shift()();
  assert.equal(await p3, true);
  assert.equal(peakInFlightForS, 1, '同会话并发 ssh:write 峰值必须为 1');
  assert.deepEqual(
    writes(h).filter((c) => c.payload.sessionId === s.sessionId).map((c) => c.payload.data),
    ['first ', 'second ', '\x03'],
  );
  assert.equal(s.writeBusy, false);
  assert.equal(s.writeQueuedBytes, 0);
  assert.doesNotMatch(h.elements.get('#status-text').textContent, /输入繁忙/);
  assert.equal(h.elements.get('#status-hint').classes.has('hidden'), true);
});

test('writeSessionInput bounds local queue and shows explicit overflow feedback without silent drops', async () => {
  const clock = { now: 10_000 };
  const h = await harness({ renderStatusbar: true, clock });
  const s = h.addSession();
  s.status = 'connected';
  h.state.activeId = s.sessionId;

  const pendingResolvers = [];
  h.setAPI((name) => {
    if (name !== 'ssh:write') return Promise.resolve({});
    return new Promise((resolve) => pendingResolvers.push(() => resolve({})));
  });

  // 1) 首包在途
  const p0 = h.writeSessionInput(s.sessionId, 'head');
  assert.equal(pendingResolvers.length, 1);

  // 2) 本地排队填满 256 KiB (4 * 64 KiB)
  const chunk64k = 'a'.repeat(64 * 1024);
  const queued = [];
  for (let i = 0; i < 4; i++) {
    queued.push(h.writeSessionInput(s.sessionId, chunk64k));
  }
  assert.equal(s.writeQueuedBytes, 256 * 1024);
  assert.equal(s.writeBusy, true);
  assert.equal(s.writeOverflow, false);
  assert.equal(h.notices.length, 0);

  // 3) 超出 256 KiB 上限：明确返回 false + 状态栏与 toast 显式反馈，绝不静默丢键或无限增长
  assert.equal(await h.writeSessionInput(s.sessionId, 'overflow-key'), false);
  assert.equal(s.writeQueuedBytes, 256 * 1024);
  assert.equal(s.writeOverflow, true);
  assert.match(h.elements.get('#status-text').textContent, /输入缓冲已满/);
  assert.equal(h.elements.get('#status-hint').textContent, '输入缓冲已满，请稍候重试');
  assert.equal(h.notices.length, 1);
  assert.equal(h.notices[0][1], 'warn');
  assert.match(h.notices[0][0], /缓冲已满/);

  // 4) 3s 冷却期内重复触发不再刷屏 toast；过冷却期后可再次提示
  assert.equal(await h.writeSessionInput(s.sessionId, 'overflow-key-2'), false);
  assert.equal(h.notices.length, 1);
  clock.now += 3500;
  assert.equal(await h.writeSessionInput(s.sessionId, 'overflow-key-3'), false);
  assert.equal(h.notices.length, 2);

  // 5) 放行积压队列后恢复可写且清空所有繁忙/溢出状态
  while (pendingResolvers.length > 0) {
    pendingResolvers.shift()();
    await new Promise(setImmediate);
  }
  assert.equal(await p0, true);
  assert.deepEqual(await Promise.all(queued), [true, true, true, true]);
  assert.equal(s.writeBusy, false);
  assert.equal(s.writeOverflow, false);
  assert.equal(s.writeQueuedBytes, 0);
});

test('disconnect clears queued unsent writes immediately and never leaks them to a reconnected session', async () => {
  const h = await harness({ renderStatusbar: true });
  const s = h.addSession();
  s.status = 'connected';
  h.state.activeId = s.sessionId;

  let firstWriteResolve;
  let writeCount = 0;
  h.setAPI((name) => {
    if (name !== 'ssh:write') return Promise.resolve({});
    writeCount += 1;
    if (writeCount === 1) return new Promise((r) => { firstWriteResolve = () => r({}); });
    return Promise.resolve({});
  });

  const pInFlight = h.writeSessionInput(s.sessionId, 'old-in-flight');
  const pQueued1 = h.writeSessionInput(s.sessionId, 'old-queued-1');
  const pQueued2 = h.writeSessionInput(s.sessionId, 'old-queued-2');
  assert.equal(s.writeBusy, true);

  await h.disconnectSession(s.sessionId);
  // 断开立即清空未发出的本地排队条目并解除繁忙态
  assert.deepEqual(await Promise.all([pQueued1, pQueued2]), [false, false]);
  assert.equal(s.writeBusy, false);
  assert.equal(s.writeQueuedBytes, 0);

  // 重连后的新写入不等待旧代在途写入，也绝不发送旧代排队数据
  assert.equal(await h.reconnectSession(s.sessionId), true);
  assert.equal(await h.writeSessionInput(s.sessionId, 'fresh-after-reconnect'), true);
  firstWriteResolve();
  assert.equal(await pInFlight, true);
  assert.deepEqual(
    writes(h).map((c) => c.payload.data),
    ['old-in-flight', 'fresh-after-reconnect'],
  );
});

test('initcmd shares per-session write serializer so subsequent keystrokes strictly follow initcmd', async () => {
  const h = await harness();
  const s = h.addSession();
  s.host.initcmd = 'cd /srv/app';

  const pendingWrites = [];
  h.setAPI((name) => {
    if (name === 'ssh:write') return new Promise((r) => pendingWrites.push(() => r({})));
    return Promise.resolve({});
  });

  const connecting = h.runSessionConnection(s);
  // 等待 ssh:connect 完成并开始发送 initcmd
  await new Promise(setImmediate);
  assert.equal(pendingWrites.length, 1);
  assert.equal(writes(h)[0].payload.data, 'cd /srv/app\r');

  // initcmd 尚在途时用户输入，必须排在 initcmd 之后而非并发插队
  const userWrite = h.writeSessionInput(s.sessionId, 'ls\r');
  assert.equal(writes(h).length, 1);
  assert.equal(s.writeBusy, true);

  pendingWrites.shift()();
  assert.equal(await connecting, true);
  assert.equal(s.initcmdExecuted, true);
  assert.equal(writes(h).length, 2);
  assert.equal(writes(h)[1].payload.data, 'ls\r');

  pendingWrites.shift()();
  assert.equal(await userWrite, true);
  assert.equal(s.writeBusy, false);
});
