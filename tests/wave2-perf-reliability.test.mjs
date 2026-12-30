import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { loadVmGraph } from './helpers/vm-graph.mjs';
import { runArchGuards } from '../scripts/check-arch-guards.mjs';

function makeFakeClock() {
  let now = 1_000_000;
  let nextId = 1;
  const timers = new Map();
  const scheduledDelays = [];
  const setTimeoutFn = (fn, delay = 0) => {
    const id = nextId++;
    const ms = Math.max(0, Number(delay) || 0);
    scheduledDelays.push(ms);
    timers.set(id, { id, fn, dueAt: now + ms });
    return { id, unref() {} };
  };
  const clearTimeoutFn = (handle) => {
    const id = typeof handle === 'object' && handle ? handle.id : handle;
    timers.delete(id);
  };
  const FakeDate = class extends Date {
    static now() { return now; }
  };
  const pendingCount = () => timers.size;
  const nextTimer = () => {
    let earliest = null;
    for (const item of timers.values()) {
      if (!earliest || item.dueAt < earliest.dueAt) earliest = item;
    }
    return earliest;
  };
  const flushNext = async () => {
    const item = nextTimer();
    if (!item) return false;
    timers.delete(item.id);
    now = Math.max(now, item.dueAt);
    item.fn();
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    return true;
  };
  const advanceBy = async (ms) => {
    const target = now + ms;
    while (true) {
      const item = nextTimer();
      if (!item || item.dueAt > target) break;
      timers.delete(item.id);
      now = Math.max(now, item.dueAt);
      item.fn();
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    }
    now = target;
  };
  return {
    setTimeout: setTimeoutFn,
    clearTimeout: clearTimeoutFn,
    Date: FakeDate,
    scheduledDelays,
    pendingCount,
    flushNext,
    advanceBy,
  };
}

test('F-005 WebGL 上下文硬上限 <= 6、切换焦点先卸后挂且按 LRU 迁移', async () => {
  let liveContexts = 0;
  let peakContexts = 0;
  const disposed = [];
  const lostContexts = [];

  class FakeWebglAddon {
    constructor() {
      this._id = `gl-${++FakeWebglAddon.seq}`;
      this._disposed = false;
      this._lost = false;
      this._gl = {
        getExtension: (name) => (name === 'WEBGL_lose_context'
          ? {
            loseContext: () => {
              if (this._lost) return;
              this._lost = true;
              liveContexts -= 1;
              lostContexts.push(this._id);
            },
          }
          : null),
      };
      liveContexts += 1;
      if (liveContexts > peakContexts) peakContexts = liveContexts;
    }
    onContextLoss(fn) { this._onLoss = fn; }
    dispose() {
      if (this._disposed) return;
      this._disposed = true;
      disposed.push(this._id);
    }
  }
  FakeWebglAddon.seq = 0;

  const state = { activeId: 's1', sessions: new Map() };
  const visible = [];
  const hub = { visibleSessions: () => visible };
  const windowStub = {};
  const context = vm.createContext({ window: windowStub, WeakSet, Map, Set, Array, Object, Math });
  const coreStub = new vm.SyntheticModule(['state'], function () { this.setExport('state', state); }, { context });
  const webglAddonStub = new vm.SyntheticModule(['WebglAddon'], function () { this.setExport('WebglAddon', FakeWebglAddon); }, { context });
  const hubStub = new vm.SyntheticModule(['hub'], function () { this.setExport('hub', hub); }, { context });

  const webglSrc = await readFile(new URL('../src/modules/terminal/webgl.js', import.meta.url), 'utf8');
  const webglMod = new vm.SourceTextModule(webglSrc, { context });
  const webglStubs = new Map([
    ['../core.js', coreStub],
    ['@xterm/addon-webgl', webglAddonStub],
    ['./hub.js', hubStub],
  ]);
  await webglMod.link((spec) => webglStubs.get(spec));
  await webglMod.evaluate();
  const mod = webglMod.namespace;

  assert.equal(mod.MAX_ACTIVE_WEBGL, 6);
  for (let i = 1; i <= 12; i += 1) {
    const sid = `s${i}`;
    const s = {
      sessionId: sid,
      term: { loadAddon() {} },
      headless: false,
      _webgl: null,
    };
    state.sessions.set(sid, s);
    visible.push(s);
  }

  // 12 个可见平铺窗格同时存在：挂载数量严格 <= 6，且聚焦会话必然在列
  hub.syncWebglForVisibility();
  assert.equal(liveContexts, 6);
  assert.equal(peakContexts, 6);
  assert.equal(hub.activeWebglCount(), 6);
  assert.ok(state.sessions.get('s1')._webgl, '聚焦窗格 s1 必须挂载 WebGL');
  for (let i = 7; i <= 12; i += 1) {
    assert.equal(state.sessions.get(`s${i}`)._webgl, null, `超限窗格 s${i} 应保留 DOM 渲染器`);
  }

  // 焦点先切到 s2（刷新 s2 的 LRU），再切到 s7：必须先卸后挂（峰值永不超 6）并淘汰最久未用的 s6
  state.activeId = 's2';
  hub.syncWebglForVisibility();
  state.activeId = 's7';
  hub.syncWebglForVisibility();
  assert.equal(liveContexts, 6);
  assert.equal(peakContexts, 6, '切换焦点先卸后挂，活跃 GL 上下文峰值不得超过 6');
  assert.ok(state.sessions.get('s7')._webgl, '新聚焦 s7 必须拿到 WebGL');
  assert.ok(state.sessions.get('s1')._webgl, '最近用过的 s1 必须保留');
  assert.ok(state.sessions.get('s2')._webgl, '刚聚焦过的 s2 必须保留');
  assert.equal(state.sessions.get('s6')._webgl, null, '最久未用的 s6 必须被淘汰');
  assert.equal(disposed.length, 1);
  assert.equal(lostContexts.length, 1, '卸载 WebGL 必须显式调用 WEBGL_lose_context.loseContext()');

  // 切到 s8：淘汰 s5，s1/s2/s7 仍保留
  state.activeId = 's8';
  hub.syncWebglForVisibility();
  assert.equal(liveContexts, 6);
  assert.equal(peakContexts, 6);
  assert.ok(state.sessions.get('s8')._webgl);
  assert.equal(state.sessions.get('s5')._webgl, null);

  // E2E 门控保留：__NB_E2E__ 下 syncWebglForVisibility 不再挂载新上下文
  for (const s of state.sessions.values()) hub.detachWebgl(s);
  assert.equal(liveContexts, 0);
  windowStub.__NB_E2E__ = true;
  hub.syncWebglForVisibility();
  assert.equal(liveContexts, 0, 'E2E 禁用 WebGL 门控必须保持有效');
});

test('F-005 firstPaint：DOM 首帧空缓冲等待期间 resize <= 2；WebGL 跳过抖动；0x0 走 ResizeObserver 单次收口', async () => {
  const clock = makeFakeClock();
  const rafQueue = [];
  const observers = [];
  class FakeResizeObserver {
    constructor(cb) {
      this.cb = cb;
      this.observed = [];
      this.disconnected = false;
      observers.push(this);
    }
    observe(el) { this.observed.push(el); }
    disconnect() { this.disconnected = true; }
    trigger(rect) { this.cb([{ contentRect: rect }]); }
  }

  const state = { activeId: 's-dom', sessions: new Map(), tabs: new Map(), settings: {} };
  const visible = [];
  let resizeSyncCount = 0;
  const hub = {
    visibleSessions: () => visible,
    scheduleResizeSync: () => { resizeSyncCount += 1; },
  };
  const noop = () => {};
  const context = vm.createContext({
    window: {},
    document: { createElement: () => ({ classList: { toggle() {} } }) },
    ResizeObserver: FakeResizeObserver,
    requestAnimationFrame: (fn) => { rafQueue.push(fn); return rafQueue.length; },
    cancelAnimationFrame: (id) => { rafQueue[id - 1] = null; },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    Date: clock.Date,
    WeakMap, Map, Set, Array, Object, Math, Promise,
  });
  const syn = (obj) => new vm.SyntheticModule(Object.keys(obj), function () {
    for (const [k, v] of Object.entries(obj)) this.setExport(k, v);
  }, { context });

  const sessionSrc = await readFile(new URL('../src/modules/terminal/session.js', import.meta.url), 'utf8');
  const sessionVmMod = new vm.SourceTextModule(sessionSrc, { context });
  const sessionStubs = new Map([
    ['../core.js', syn({ $: () => ({ classList: { toggle() {} } }), activeTab: () => null, api: async () => ({}), copyText: async () => true, hasOpenModal: () => false, openExternalLink: noop, state, toast: noop })],
    ['./shared-state.js', syn({ focusState: { revision: 0 }, lastResize: new WeakMap() })],
    ['../keymap.js', syn({ appShortcutOf: () => '', matchAction: () => false })],
    ['../monitor.js', syn({ dropSessionMetrics: noop, renderMonitorBar: noop, renderMonitorDrawer: noop })],
    ['../sftp.js', syn({ syncFilePaneTerminalEntries: noop })],
    ['../file-transfer.js', syn({ confirmTransferInterrupt: async () => true })],
    ['../../shared/cmdline.js', syn({ feed: noop })],
    ['@xterm/xterm', syn({ Terminal: class {} })],
    ['@xterm/addon-fit', syn({ FitAddon: class {} })],
    ['@xterm/addon-search', syn({ SearchAddon: class {} })],
    ['@xterm/addon-web-links', syn({ WebLinksAddon: class {} })],
    ['@xterm/addon-image', syn({ ImageAddon: class {} })],
    ['../theme.js', syn({ clampTermFontSize: (n) => n, termFontStack: (s) => s, termTheme: () => ({ background: '#000' }) })],
    ['./hub.js', syn({ hub })],
    ['./clipboard.js', syn({ readClipboardText: async () => '' })],
    ['./stream.js', syn({ enqueueSshData: noop, flushSshData: noop, appendCollectedOutput: noop, initOutputBuffer: noop })],
  ]);
  await sessionVmMod.link((spec) => sessionStubs.get(spec));
  await sessionVmMod.evaluate();
  const sessionMod = sessionVmMod.namespace;

  const makeSession = (id, { width = 800, height = 600, webgl = null } = {}) => {
    const resizes = [];
    let fits = 0;
    let refreshes = 0;
    const rect = { width, height };
    const s = {
      sessionId: id,
      _webgl: webgl,
      pane: { isConnected: true, getBoundingClientRect: () => rect },
      fit: { fit: () => { fits += 1; } },
      term: {
        cols: 120,
        rows: 36,
        buffer: { active: { length: 1, getLine: () => ({ translateToString: () => '' }) } },
        resize: (c, r) => resizes.push([c, r]),
        refresh: () => { refreshes += 1; },
      },
      rect,
      resizes,
      get fits() { return fits; },
      get refreshes() { return refreshes; },
    };
    state.sessions.set(id, s);
    visible.push(s);
    return s;
  };

  // 1) DOM 渲染器 + 非零尺寸 + 空缓冲：仅触发 1 次 rAF，resize 严格 <= 2，推进 2000ms 无 60ms 抖动循环
  const sDom = makeSession('s-dom', { width: 800, height: 600, webgl: null });
  sessionMod.firstPaint(sDom);
  assert.equal(sDom.resizes.length, 0, '同步阶段不直接抖动 resize');
  assert.equal(rafQueue.length, 1);
  rafQueue.shift()?.();
  assert.deepEqual(sDom.resizes, [[120, 35], [120, 36]], 'DOM 首帧仅执行一次行几何重算（2 次 resize）');
  await clock.advanceBy(2000);
  assert.equal(sDom.resizes.length, 2, '2000ms 内不得有 60ms 轮询重复触发 resize');
  assert.equal(resizeSyncCount, 1);

  // 2) WebGL 已挂载：跳过 resize(c, r-1)/(c, r) 强抖动
  const sGl = makeSession('s-gl', { width: 800, height: 600, webgl: { dispose() {} } });
  sessionMod.firstPaint(sGl);
  rafQueue.shift()?.();
  assert.equal(sGl.resizes.length, 0, 'WebGL 挂载时不应执行 DOM resize 抖动');
  assert.equal(sGl.fits, 1);
  assert.equal(sGl.refreshes, 1);

  // 3) 0x0 容器：先走 ResizeObserver 等待首个非零布局，拿到尺寸后只重算一次并断开观察者
  const sZero = makeSession('s-zero', { width: 0, height: 0, webgl: null });
  sessionMod.firstPaint(sZero);
  assert.equal(sZero.resizes.length, 0);
  assert.equal(observers.length, 1);
  assert.equal(observers[0].disconnected, false);
  sZero.rect.width = 640;
  sZero.rect.height = 400;
  observers[0].trigger({ width: 640, height: 400 });
  assert.equal(observers[0].disconnected, true, '拿到非零尺寸后立即断开 ResizeObserver');
  rafQueue.shift()?.();
  assert.equal(sZero.resizes.length, 2);

  // 4) 保持 0x0 超过 300ms：有 ResizeObserver 时保持零定时器被动监听，第 400ms 恢复尺寸仍可自动续跑，切走/关闭才断开观察者
  const sHidden = makeSession('s-hidden', { width: 0, height: 0, webgl: null });
  sessionMod.firstPaint(sHidden);
  assert.equal(observers.length, 2);
  assert.equal(clock.pendingCount(), 0, '有 ResizeObserver 时不挂额外轮询/超时定时器');
  await clock.advanceBy(400);
  assert.equal(observers[1].disconnected, false, '仍挂载的 0x0 窗格在 400ms 后仍保留被动 ResizeObserver');
  assert.equal(sHidden.resizes.length, 0);
  // 模拟在 401ms 恢复尺寸：自动续跑并断开观察者
  sHidden.rect.width = 640;
  sHidden.rect.height = 400;
  observers[1].trigger({ width: 640, height: 400 });
  assert.equal(observers[1].disconnected, true);
  rafQueue.shift()?.();
  assert.equal(sHidden.resizes.length, 2);
});

test('F-006 AI 连接池后台退避补清：首次失败后在退避窗口内自动归零、超限停表、幂等不存在直清', async () => {
  const clock = makeFakeClock();
  const state = {
    hosts: [
      { id: 'h1', name: 'web-a', host: '10.0.0.1', user: 'root', port: 22 },
      { id: 'h2', name: 'db-b', host: '10.0.0.2', user: 'root', port: 22 },
    ],
    aiLinks: new Map(),
    sessions: new Map(),
  };
  let seq = 0;
  const liveSids = new Set();
  const disconnectCalls = [];
  const disconnectPlans = new Map(); // sid -> array of Error | 'ok'

  const api = async (channel, args = {}) => {
    if (channel === 'ssh:connect') {
      liveSids.add(args.sessionId);
      return { ok: true, sessionId: args.sessionId };
    }
    if (channel === 'ssh:disconnect') {
      disconnectCalls.push(args.sessionId);
      const plan = disconnectPlans.get(args.sessionId);
      const step = plan && plan.length ? plan.shift() : 'ok';
      if (step instanceof Error) throw step;
      liveSids.delete(args.sessionId);
      return { ok: true };
    }
    return {};
  };

  const context = vm.createContext({
    crypto: { randomUUID: () => `uuid-${++seq}` },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    Date: clock.Date,
    console, Promise, Map, Set, WeakMap, Number, String, Array, Object, Math,
  });
  const core = new vm.SyntheticModule(['api', 'state'], function () {
    this.setExport('api', api);
    this.setExport('state', state);
  }, { context });
  const { namespace: links } = await loadVmGraph('src/modules/ai-links.js', {
    context,
    stubs: { './core.js': core },
  });

  // 1) 首次断开失败后，无需手动干预：2s 后台退避自动补清并停止定时器
  const t1 = { id: 't-auto', scope: [] };
  await links.linkHost(t1, 'h1');
  const sid1 = links.connectedAiSessionForKey('h1');
  disconnectPlans.set(sid1, [new Error('transient ipc failure'), 'ok']);
  const closed = await links.unlinkHost(t1, 'h1');
  assert.equal(closed, 0);
  assert.deepEqual([...liveSids], [sid1]);
  assert.equal(clock.pendingCount(), 1);
  assert.equal(clock.scheduledDelays.at(-1), 2000);

  await clock.flushNext();
  assert.deepEqual([...liveSids], [], '后台退避补清后远端 SID 必须归零');
  assert.equal(clock.pendingCount(), 0, '队列清空后必须立即停止后台定时器');
  assert.equal(await links.retryPendingLinkCleanups('h1'), 0);

  // 2) 连续失败按 2s→5s→15s→30s×3 最多重试 6 次后停表，且新失败 SID 独立按 2s 起步不连带刷旧 SID
  const t2 = { id: 't-cap', scope: [] };
  await links.linkHost(t2, 'h1');
  const sid2 = links.connectedAiSessionForKey('h1');
  disconnectPlans.set(sid2, Array.from({ length: 10 }, () => new Error('still down')));
  clock.scheduledDelays.length = 0;
  await links.unlinkHost(t2, 'h1');
  for (let i = 0; i < 6; i += 1) {
    assert.equal(await clock.flushNext(), true, `第 ${i + 1} 次后台退避应执行`);
  }
  assert.deepEqual(clock.scheduledDelays, [2000, 5000, 15000, 30000, 30000, 30000]);
  assert.equal(clock.pendingCount(), 0, '达到 6 次后台退避上限后必须停止定时器');
  const sid2CallsAfterExhaust = disconnectCalls.filter((id) => id === sid2).length;
  assert.equal(sid2CallsAfterExhaust, 7, '首次失败 1 次 + 后台退避 6 次');

  // 新主机 h2 断开失败收到幂等「会话不存在」错误：直接清理，不留台账、不启定时器
  const t3 = { id: 't-idem', scope: [] };
  await links.linkHost(t3, 'h2');
  const sid3 = links.connectedAiSessionForKey('h2');
  disconnectPlans.set(sid3, [new Error('会话不存在或已断开')]);
  const closed3 = await links.unlinkHost(t3, 'h2');
  assert.equal(closed3, 1, '幂等「会话不存在」应视为已清理');
  assert.equal(clock.pendingCount(), 0);
  assert.equal(await links.retryPendingLinkCleanups('h2'), 0);

  // h2 再次遇到瞬时失败：后台补清只重试 h2，绝不重复刷已耗尽的 sid2
  const t4 = { id: 't-iso', scope: [] };
  await links.linkHost(t4, 'h2');
  const sid4 = links.connectedAiSessionForKey('h2');
  disconnectPlans.set(sid4, [new Error('transient'), 'ok']);
  await links.unlinkHost(t4, 'h2');
  await clock.flushNext();
  assert.equal(disconnectCalls.filter((id) => id === sid2).length, sid2CallsAfterExhaust, '已耗尽退避的旧 SID 不得被新失败连带重试');
  assert.equal(await links.retryPendingLinkCleanups('h2'), 0);
});

test('F-007 架构门禁：动态循环归零且 desktop-pipeline 全部子文件 <= 350 行', async () => {
  const res = await runArchGuards();
  assert.equal(res.ok, true, `架构门禁应全绿: ${res.failures.join('; ')}`);
  assert.equal(res.graph.staticSccs.length, 0);
  assert.equal(res.graph.dynamicCycleModuleCount, 0, '17 模块动态环应彻底归零');

  const pipelineFiles = res.lineCheck.splitFiles.filter((f) => f.file.startsWith('src/modules/desktop-pipeline'));
  assert.ok(pipelineFiles.length >= 6, 'desktop-pipeline 应拆为薄门面 + 多个子模块');
  for (const item of pipelineFiles) {
    assert.ok(item.lines <= 350, `${item.file} 为 ${item.lines} 行，必须 <= 350 行`);
  }

  const sftpStateSrc = await readFile(new URL('../src/modules/sftp/state.js', import.meta.url), 'utf8');
  assert.equal(sftpStateSrc.includes("import('../terminal.js')"), false, 'sftp/state.js 不得再动态导入 terminal.js');
});

test('F-005 R1 Blocker：WebGL 初始化半途失败（createProgram=null）不泄漏 GL 上下文/孤儿 canvas 且不突破 6 上限', async () => {
  const runCase = async ({ hasLoseExt }) => {
    let createdContexts = 0;
    let liveContexts = 0;
    let peakLiveContexts = 0;
    let lostContexts = 0;
    const screenChildren = new Set();
    const screenElement = {
      appendChild(el) { el.parentElement = this; screenChildren.add(el); return el; },
      removeChild(el) { el.parentElement = null; screenChildren.delete(el); return el; },
    };
    const mainDocument = {
      createElement(tag) {
        assert.equal(tag, 'canvas');
        const el = {
          tagName: 'CANVAS',
          parentElement: null,
          remove() { this.parentElement?.removeChild(this); },
          getContext(type) {
            if (type !== 'webgl2') return null;
            createdContexts += 1;
            liveContexts += 1;
            if (liveContexts > peakLiveContexts) peakLiveContexts = liveContexts;
            let lost = false;
            return {
              isContextLost: () => lost,
              createProgram: () => null,
              getExtension: (name) => (name === 'WEBGL_lose_context' && hasLoseExt
                ? {
                  loseContext: () => {
                    if (lost) return;
                    lost = true;
                    liveContexts -= 1;
                    lostContexts += 1;
                  },
                }
                : null),
            };
          },
        };
        return el;
      },
    };

    // 复刻真实 @xterm/addon-webgl WebglRenderer 构造顺序：先 createElement('canvas') + getContext('webgl2')
    // + screenElement.appendChild(canvas)，随后 createProgram() 返回 null 抛错（_renderer 未赋值、dispose 未注册）。
    class FailingWebglAddon {
      onContextLoss() {}
      dispose() {}
      activate(term) {
        const canvas = term._core._coreBrowserService.mainDocument.createElement('canvas');
        const gl = canvas.getContext('webgl2');
        term._core.screenElement.appendChild(canvas);
        if (!gl.createProgram()) throw new Error('Could not create WebGL program');
      }
    }

    const state = { activeId: 's1', sessions: new Map() };
    const visible = [];
    const hub = { visibleSessions: () => visible };
    const context = vm.createContext({ window: {}, document: mainDocument, WeakSet, Map, Set, Array, Object, Math });
    const coreStub = new vm.SyntheticModule(['state'], function () { this.setExport('state', state); }, { context });
    const webglAddonStub = new vm.SyntheticModule(['WebglAddon'], function () { this.setExport('WebglAddon', FailingWebglAddon); }, { context });
    const hubStub = new vm.SyntheticModule(['hub'], function () { this.setExport('hub', hub); }, { context });
    const webglSrc = await readFile(new URL('../src/modules/terminal/webgl.js', import.meta.url), 'utf8');
    const webglMod = new vm.SourceTextModule(webglSrc, { context });
    const stubs = new Map([['../core.js', coreStub], ['@xterm/addon-webgl', webglAddonStub], ['./hub.js', hubStub]]);
    await webglMod.link((spec) => stubs.get(spec));
    await webglMod.evaluate();

    for (let i = 1; i <= 12; i += 1) {
      const sid = `s${i}`;
      const s = {
        sessionId: sid,
        headless: false,
        _webgl: null,
        term: {
          _core: { _coreBrowserService: { mainDocument }, screenElement },
          loadAddon(addon) { addon.activate(this); },
        },
      };
      state.sessions.set(sid, s);
      visible.push(s);
    }

    // 连续多次可见性同步
    hub.syncWebglForVisibility();
    hub.syncWebglForVisibility();
    hub.syncWebglForVisibility();

    return {
      createdContexts,
      liveContexts,
      peakLiveContexts,
      lostContexts,
      orphanedCanvases: screenChildren.size,
      trackedCount: hub.activeWebglCount(),
    };
  };

  // 分支 A：支持 WEBGL_lose_context —— 异常路径立即 loseContext 并移除 canvas，零泄漏
  const withLose = await runCase({ hasLoseExt: true });
  assert.equal(withLose.orphanedCanvases, 0, '失败路径必须移除挂进 DOM 的孤儿 canvas');
  assert.equal(withLose.liveContexts, 0, '失败路径创建的 GL 上下文必须全部 loseContext 归还');
  assert.equal(withLose.lostContexts, withLose.createdContexts);
  assert.ok(withLose.peakLiveContexts <= 6);

  // 分支 B：WEBGL_lose_context 缺失无法确认释放 —— 台账保留占用名额，累计创建绝不超过 6 个
  const withoutLose = await runCase({ hasLoseExt: false });
  assert.equal(withoutLose.orphanedCanvases, 0, '无法 loseContext 时仍须摘除孤儿 canvas');
  assert.equal(withoutLose.createdContexts, 6, '无法确认释放时累计创建上下文数严格 <= 6');
  assert.equal(withoutLose.trackedCount, 6, '未确认释放的上下文必须计入硬上限台账');
});

test('F-005 R1 Major：fit 改尺寸复用该次 resize(总计 1 次 <= 2)；后台首包与 rAF 0x0 交错不丢首帧', async () => {
  const clock = makeFakeClock();
  const rafQueue = [];
  const observers = [];
  class FakeResizeObserver {
    constructor(cb) {
      this.cb = cb;
      this.disconnected = false;
      observers.push(this);
    }
    observe() {}
    disconnect() { this.disconnected = true; }
    trigger(rect) { this.cb([{ contentRect: rect }]); }
  }

  const state = { activeId: 's-fit', sessions: new Map(), tabs: new Map(), settings: {} };
  const visible = [];
  const hub = {
    visibleSessions: () => visible,
    scheduleResizeSync: () => {},
  };
  const noop = () => {};
  const context = vm.createContext({
    window: {},
    document: { createElement: () => ({ classList: { toggle() {} } }) },
    ResizeObserver: FakeResizeObserver,
    requestAnimationFrame: (fn) => { rafQueue.push(fn); return rafQueue.length; },
    cancelAnimationFrame: (id) => { rafQueue[id - 1] = null; },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    Date: clock.Date,
    WeakMap, Map, Set, Array, Object, Math, Promise,
  });
  const syn = (obj) => new vm.SyntheticModule(Object.keys(obj), function () {
    for (const [k, v] of Object.entries(obj)) this.setExport(k, v);
  }, { context });
  const sessionSrc = await readFile(new URL('../src/modules/terminal/session.js', import.meta.url), 'utf8');
  const sessionVmMod = new vm.SourceTextModule(sessionSrc, { context });
  const sessionStubs = new Map([
    ['../core.js', syn({ $: () => ({ classList: { toggle() {} } }), activeTab: () => null, api: async () => ({}), copyText: async () => true, hasOpenModal: () => false, openExternalLink: noop, state, toast: noop })],
    ['./shared-state.js', syn({ focusState: { revision: 0 }, lastResize: new WeakMap() })],
    ['../keymap.js', syn({ appShortcutOf: () => '', matchAction: () => false })],
    ['../monitor.js', syn({ dropSessionMetrics: noop, renderMonitorBar: noop, renderMonitorDrawer: noop })],
    ['../sftp.js', syn({ syncFilePaneTerminalEntries: noop })],
    ['../file-transfer.js', syn({ confirmTransferInterrupt: async () => true })],
    ['../../shared/cmdline.js', syn({ feed: noop })],
    ['@xterm/xterm', syn({ Terminal: class {} })],
    ['@xterm/addon-fit', syn({ FitAddon: class {} })],
    ['@xterm/addon-search', syn({ SearchAddon: class {} })],
    ['@xterm/addon-web-links', syn({ WebLinksAddon: class {} })],
    ['@xterm/addon-image', syn({ ImageAddon: class {} })],
    ['../theme.js', syn({ clampTermFontSize: (n) => n, termFontStack: (s) => s, termTheme: () => ({ background: '#000' }) })],
    ['./hub.js', syn({ hub })],
    ['./clipboard.js', syn({ readClipboardText: async () => '' })],
    ['./stream.js', syn({ enqueueSshData: noop, flushSshData: noop, appendCollectedOutput: noop, initOutputBuffer: noop })],
  ]);
  await sessionVmMod.link((spec) => sessionStubs.get(spec));
  await sessionVmMod.evaluate();
  const sessionMod = sessionVmMod.namespace;

  // 1) 真实 FitAddon 语义：80x24 -> fit() 内部调用 term.resize(100, 30)，总计仅 1 次 resize（不再叠 2 次变成 3 次）
  const resizesFit = [];
  const sFit = {
    sessionId: 's-fit',
    _webgl: null,
    pane: { isConnected: true, getBoundingClientRect: () => ({ width: 800, height: 600 }) },
    term: {
      cols: 80,
      rows: 24,
      resize(c, r) { this.cols = c; this.rows = r; resizesFit.push([c, r]); },
      refresh() {},
    },
    fit: {
      fit() { sFit.term.resize(100, 30); },
    },
  };
  state.sessions.set('s-fit', sFit);
  visible.push(sFit);
  sessionMod.firstPaint(sFit);
  rafQueue.shift()?.();
  assert.deepEqual(resizesFit, [[100, 30]], 'fit 已改变行列时复用该次 resize，总调用次数严格 <= 2');
  assert.equal(sFit._needsFirstPaint, false);

  // 2) 后台标签首包：未挂载 pane 调用 firstPaint 保留 _needsFirstPaint，切回可见后接续完成
  const resizesBg = [];
  const bgRect = { width: 800, height: 600 };
  const sBg = {
    sessionId: 's-bg',
    _webgl: null,
    pane: { isConnected: false, getBoundingClientRect: () => bgRect },
    term: { cols: 80, rows: 24, resize: (c, r) => resizesBg.push([c, r]), refresh() {} },
    fit: { fit() {} },
  };
  state.sessions.set('s-bg', sBg);
  sessionMod.firstPaint(sBg);
  assert.equal(sBg._needsFirstPaint, true, '后台未挂载不得丢失首帧需求');
  assert.equal(rafQueue.length, 0);
  // 切回可见并挂载
  sBg.pane.isConnected = true;
  visible.push(sBg);
  sessionMod.firstPaint(sBg);
  assert.equal(rafQueue.length, 1);
  rafQueue.shift()?.();
  assert.deepEqual(resizesBg, [[80, 23], [80, 24]]);
  assert.equal(sBg._needsFirstPaint, false);

  // 3) rAF 排队后落地前容器临时归零（0x0）：不丢 _needsFirstPaint，转入 ResizeObserver 恢复后完成
  const resizesDrop = [];
  const dropRect = { width: 800, height: 600 };
  const sDrop = {
    sessionId: 's-drop',
    _webgl: null,
    pane: { isConnected: true, getBoundingClientRect: () => dropRect },
    term: { cols: 80, rows: 24, resize: (c, r) => resizesDrop.push([c, r]), refresh() {} },
    fit: { fit() {} },
  };
  state.sessions.set('s-drop', sDrop);
  visible.push(sDrop);
  sessionMod.firstPaint(sDrop);
  assert.equal(rafQueue.length, 1);
  dropRect.width = 0;
  dropRect.height = 0;
  rafQueue.shift()?.();
  assert.equal(resizesDrop.length, 0);
  assert.equal(sDrop._needsFirstPaint, true, 'rAF 遇 0x0 不得丢失首帧需求');
  assert.equal(observers.length, 1);
  assert.equal(observers[0].disconnected, false);
  dropRect.width = 800;
  dropRect.height = 600;
  observers[0].trigger({ width: 800, height: 600 });
  assert.equal(observers[0].disconnected, true);
  rafQueue.shift()?.();
  assert.deepEqual(resizesDrop, [[80, 23], [80, 24]]);
  assert.equal(sDrop._needsFirstPaint, false);
});

test('F-006 R1 Major & Minor：主机 A 慢补清不阻塞主机 B 后台退避；disconnectSid 幂等成功同步清台账停表', async () => {
  const clock = makeFakeClock();
  const state = {
    hosts: [
      { id: 'h1', name: 'slow-a', host: '10.0.0.1', user: 'root', port: 22 },
      { id: 'h2', name: 'fast-b', host: '10.0.0.2', user: 'root', port: 22 },
    ],
    aiLinks: new Map(),
    sessions: new Map(),
  };
  let seq = 0;
  const liveSids = new Set();
  let holdNextForH1 = false;
  let releaseH1 = null;
  const plans = new Map();

  const api = async (channel, args = {}) => {
    if (channel === 'ssh:connect') {
      liveSids.add(args.sessionId);
      return { ok: true, sessionId: args.sessionId };
    }
    if (channel === 'ssh:disconnect') {
      if (holdNextForH1 && args.sessionId === sidA) {
        holdNextForH1 = false;
        return new Promise((resolve) => {
          releaseH1 = () => { liveSids.delete(args.sessionId); resolve({ ok: true }); };
        });
      }
      const plan = plans.get(args.sessionId);
      const step = plan && plan.length ? plan.shift() : 'ok';
      if (step instanceof Error) throw step;
      liveSids.delete(args.sessionId);
      return { ok: true };
    }
    return {};
  };

  const context = vm.createContext({
    crypto: { randomUUID: () => `uuid-${++seq}` },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    Date: clock.Date,
    console, Promise, Map, Set, WeakMap, Number, String, Array, Object, Math,
  });
  const core = new vm.SyntheticModule(['api', 'state'], function () {
    this.setExport('api', api);
    this.setExport('state', state);
  }, { context });
  const { namespace: links } = await loadVmGraph('src/modules/ai-links.js', {
    context,
    stubs: { './core.js': core },
  });
  const { namespace: poolMod } = await loadVmGraph('src/modules/ai-links/pool.js', {
    context,
    stubs: { '../core.js': core },
  });

  // 1) 主机 A 首次失败，随后在 2s 后台重试时长期 pending；此时主机 B 失败必须仍拿到定时器并独立补清
  const tA = { id: 'ta', scope: [] };
  await links.linkHost(tA, 'h1');
  const sidA = links.connectedAiSessionForKey('h1');
  plans.set(sidA, [new Error('transient A')]);
  await links.unlinkHost(tA, 'h1');
  assert.equal(clock.pendingCount(), 1);

  holdNextForH1 = true;
  await clock.flushNext(); // 触发 A 的后台补清，A 进入 pending
  assert.equal(typeof releaseH1, 'function', 'A 的补清请求正在 pending');

  const tB = { id: 'tb', scope: [] };
  await links.linkHost(tB, 'h2');
  const sidB = links.connectedAiSessionForKey('h2');
  plans.set(sidB, [new Error('transient B'), 'ok']);
  await links.unlinkHost(tB, 'h2');
  assert.equal(clock.pendingCount(), 1, 'A 挂起期间，B 必须立即挂上自己的退避定时器');

  await clock.flushNext(); // B 在 A 仍未返回时即完成补清
  assert.equal(liveSids.has(sidB), false, 'B 的孤儿 SID 必须被后台独立清理');
  assert.equal(liveSids.has(sidA), true, 'A 仍处于 pending');
  releaseH1();
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  assert.equal(liveSids.size, 0);
  assert.equal(clock.pendingCount(), 0);

  // 2) Minor：同一 SID 先瞬时失败入台账，再调用 disconnectSid 遇幂等「会话不存在」必须同步清台账并停表
  const sidIdem = 'ailink-idem-cleanup';
  plans.set(sidIdem, [new Error('transient net'), new Error('会话不存在或已断开')]);
  assert.equal(await poolMod.disconnectSid('h1', sidIdem), false);
  assert.equal(poolMod.cleanupSize('h1'), 1);
  assert.equal(clock.pendingCount(), 1);
  assert.equal(await poolMod.disconnectSid('h1', sidIdem), true);
  assert.equal(poolMod.cleanupSize('h1'), 0, 'disconnectSid 幂等成功必须清理已有台账');
  assert.equal(clock.pendingCount(), 0, '无剩余可重试条目时必须停止后台定时器');
});

test('F-007 R1 Minor：VNC 剪贴板异步回退在 await 后重读最新 initDesktopPipeline 依赖', async () => {
  const { namespace: pipeline } = await loadVmGraph('src/modules/desktop-pipeline.js', {
    context: vm.createContext({ Promise, Map, Set, Array, Object, String, Number, Math, Uint8Array, Uint8ClampedArray, Uint32Array, DataView, console }),
  });

  let rejectNative = null;
  const sent = [];
  const makeApi = () => (ch, payload) => {
    if (ch === 'clipboard:readText') {
      return new Promise((_, reject) => { rejectNative = reject; });
    }
    sent.push({ ch, payload });
    return Promise.resolve({});
  };

  pipeline.initDesktopPipeline({
    api: makeApi(),
    toast: () => {},
    window: { nebula: { invoke: () => {} } },
    navigator: { clipboard: { readText: async () => 'OLD_CLIP' } },
  });

  const pane = { sessionId: 'vnc-1', readOnly: false, host: { vncClipboard: true } };
  const p = pipeline.syncVncClipboardFromLocal(pane);
  await Promise.resolve();
  assert.equal(typeof rejectNative, 'function');

  // 原生读取仍在 pending 期间，通过 initDesktopPipeline 注入新 navigator
  pipeline.initDesktopPipeline({
    navigator: { clipboard: { readText: async () => 'NEW_CLIP' } },
  });
  rejectNative(new Error('native unavailable'));
  const ok = await p;
  assert.equal(ok, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].payload.input.text, 'NEW_CLIP', '异步回退必须读取最新的 navigator 依赖');
});

test('F-005 R2 #1 & R3 #1/#2：真实 @xterm/addon-webgl 命中 createProgram=null 回滚 link-layer/监听/RO/光标闪烁定时器，且 Safari<16 双分支峰值 <= 6', async () => {
  const addonSrc = await readFile(new URL('../node_modules/@xterm/addon-webgl/lib/addon-webgl.js', import.meta.url), 'utf8');
  const webglSrc = await readFile(new URL('../src/modules/terminal/webgl.js', import.meta.url), 'utf8');

  const makeEventHub = () => {
    const listeners = new Set();
    const event = (fn) => {
      listeners.add(fn);
      return { dispose: () => { listeners.delete(fn); } };
    };
    return { event, listeners };
  };

  const runRealAddonCase = async ({ userAgent, hasLoseExt, preFillUnreleased = 0, sixthHasLoseExt = hasLoseExt }) => {
    let createdGl = 0;
    let liveGl = 0;
    let peakGl = 0;
    let lostGl = 0;
    let createProgramCalls = 0;
    let loadAddonCalls = 0;
    const observers = [];
    const canvasListeners = new Set();
    const activeTimeouts = new Map();
    const activeIntervals = new Map();
    const activeRafs = new Map();
    let timerSeq = 1;
    let curAllowLose = () => hasLoseExt;
    const fakeSetTimeout = (fn) => { const id = timerSeq++; activeTimeouts.set(id, fn); return id; };
    const fakeClearTimeout = (id) => { activeTimeouts.delete(id); };
    const fakeSetInterval = (fn) => { const id = timerSeq++; activeIntervals.set(id, fn); return id; };
    const fakeClearInterval = (id) => { activeIntervals.delete(id); };
    const fakeRaf = (fn) => { const id = timerSeq++; activeRafs.set(id, fn); return id; };
    const fakeCancelRaf = (id) => { activeRafs.delete(id); };

    class FakeRO {
      constructor(cb) { this.cb = cb; this.disconnected = false; observers.push(this); }
      observe() {}
      disconnect() { this.disconnected = true; }
    }

    const screenChildren = [];
    const screenElement = {
      get children() { return screenChildren; },
      appendChild(el) { el.parentElement = this; screenChildren.push(el); return el; },
      removeChild(el) {
        const idx = screenChildren.indexOf(el);
        if (idx >= 0) screenChildren.splice(idx, 1);
        el.parentElement = null;
        return el;
      },
    };

    const makeCanvas = () => {
      const classes = new Set();
      const el = {
        tagName: 'CANVAS',
        width: 0,
        height: 0,
        style: {},
        parentElement: null,
        classList: { add: (c) => classes.add(c), has: (c) => classes.has(c) },
        remove() { this.parentElement?.removeChild(this); },
        addEventListener(type, fn, opts) { canvasListeners.add({ el, type, fn, opts }); },
        removeEventListener(type, fn) {
          for (const rec of canvasListeners) {
            if (rec.el === el && rec.type === type && rec.fn === fn) canvasListeners.delete(rec);
          }
        },
        getContext(type, attrs) {
          if (type === '2d') {
            return { fillStyle: '', clearRect() {}, fillRect() {}, drawImage() {}, save() {}, restore() {} };
          }
          if (type !== 'webgl2') return null;
          createdGl += 1;
          liveGl += 1;
          if (liveGl > peakGl) peakGl = liveGl;
          // WebglAddon 构造期 Safari 探测固定传 preserveDrawingBuffer: true，渲染器默认 undefined/false
          const isSafariProbe = attrs?.preserveDrawingBuffer === true;
          const allowLose = curAllowLose({ isSafariProbe });
          let lost = false;
          return {
            MAX_TEXTURE_IMAGE_UNITS: 0x8872,
            MAX_TEXTURE_SIZE: 0x0d33,
            VERTEX_SHADER: 0x8b31,
            FRAGMENT_SHADER: 0x8b30,
            COMPILE_STATUS: 0x8b81,
            LINK_STATUS: 0x8b82,
            isContextLost: () => lost,
            getParameter: () => 16,
            createShader: () => ({}),
            shaderSource() {},
            compileShader() {},
            getShaderParameter: () => true,
            createProgram: () => {
              createProgramCalls += 1;
              return null; // 真实注入点：WebglRenderer 在 LinkRenderLayer / CursorBlinkStateManager / appendChild 之后抛错
            },
            getExtension: (name) => (name === 'WEBGL_lose_context' && allowLose
              ? {
                loseContext: () => {
                  if (lost) return;
                  lost = true;
                  liveGl -= 1;
                  lostGl += 1;
                },
              }
              : null),
          };
        },
      };
      return el;
    };

    const mainDocument = {
      body: { contains: () => true },
      createElement: (tag) => (String(tag).toLowerCase() === 'canvas' ? makeCanvas() : { style: {}, appendChild() {} }),
    };
    const win = {
      document: mainDocument,
      devicePixelRatio: 1,
      ResizeObserver: FakeRO,
      setTimeout: fakeSetTimeout,
      clearTimeout: fakeClearTimeout,
      setInterval: fakeSetInterval,
      clearInterval: fakeClearInterval,
      requestAnimationFrame: fakeRaf,
      cancelAnimationFrame: fakeCancelRaf,
      navigator: { userAgent, platform: 'MacIntel' },
    };

    const optEvt = makeEventHub();
    const colorEvt = makeEventHub();
    const winEvt = makeEventHub();
    const showLinkEvt = makeEventHub();
    const hideLinkEvt = makeEventHub();

    const makeRealTerm = () => ({
      cols: 80,
      rows: 24,
      element: {},
      // 与生产 src/modules/terminal/session.js:64 对齐：启用 cursorBlink 且窗格有焦点
      options: { cursorBlink: true, cursorStyle: 'block', customGlyphs: true, allowTransparency: false, rescaleOverlappingGlyphs: false, minimumContrastRatio: 1, fontFamily: 'monospace', fontSize: 14, fontWeight: 'normal', fontWeightBold: 'bold', lineHeight: 1.2, letterSpacing: 0, drawBoldTextInBrightColors: true },
      buffer: { active: { baseY: 0, cursorY: 0, cursorX: 0 } },
      _core: {
        screenElement,
        buffer: { ydisp: 0, lines: { get: () => null } },
        coreService: { isCursorHidden: false, isCursorInitialized: true },
        optionsService: {
          rawOptions: { cursorBlink: true, cursorStyle: 'block', customGlyphs: true, allowTransparency: false, rescaleOverlappingGlyphs: false, minimumContrastRatio: 1, fontFamily: 'monospace', fontSize: 14, fontWeight: 'normal', fontWeightBold: 'bold', lineHeight: 1.2, letterSpacing: 0, drawBoldTextInBrightColors: true },
          onOptionChange: optEvt.event,
        },
        _themeService: {
          colors: { background: { css: '#000', rgba: 0 }, foreground: { css: '#fff', rgba: 0xffffffff }, cursor: { css: '#fff', rgba: 0xffffffff }, cursorAccent: { css: '#000', rgba: 0 }, selectionBackgroundOpaque: { css: '#333', rgba: 0 }, selectionBackgroundTransparent: { css: '#333', rgba: 0 }, selectionInactiveBackgroundOpaque: { css: '#333', rgba: 0 }, selectionInactiveBackgroundTransparent: { css: '#333', rgba: 0 }, ansi: Array.from({ length: 256 }, () => ({ css: '#fff', rgba: 0xffffffff })) },
          onChangeColors: colorEvt.event,
        },
        _coreBrowserService: { dpr: 1, isFocused: true, mainDocument, window: win, onWindowChange: winEvt.event },
        _charSizeService: { width: 8, height: 16, hasValidSize: true },
        _characterJoinerService: { getJoinedCharacters: () => [] },
        _decorationService: { forEachDecorationAtCell() {} },
        _logService: { trace() {}, debug() {}, info() {}, warn() {}, error() {} },
        _renderService: { setRenderer() {}, handleResize() {}, dimensions: {} },
        linkifier: { onShowLinkUnderline: showLinkEvt.event, onHideLinkUnderline: hideLinkEvt.event },
      },
      loadAddon(addon) { loadAddonCalls += 1; addon.activate(this); },
    });

    const context = vm.createContext({
      self: {},
      window: win,
      document: mainDocument,
      navigator: win.navigator,
      ResizeObserver: FakeRO,
      setTimeout: fakeSetTimeout,
      clearTimeout: fakeClearTimeout,
      setInterval: fakeSetInterval,
      clearInterval: fakeClearInterval,
      requestAnimationFrame: fakeRaf,
      cancelAnimationFrame: fakeCancelRaf,
      Float32Array, Uint8Array, Int32Array, Uint32Array,
      WeakSet, Map, Set, Array, Object, Math, Error, console,
    });
    context.self = context;
    const umd = { exports: {} };
    vm.runInContext('(function(module, exports){\n' + addonSrc + '\n})', context)(umd, umd.exports);
    const RealWebglAddon = umd.exports.WebglAddon;
    assert.equal(typeof RealWebglAddon, 'function');

    const state = { activeId: 's1', sessions: new Map() };
    const visible = [];
    const hub = { visibleSessions: () => visible };
    const coreStub = new vm.SyntheticModule(['state'], function () { this.setExport('state', state); }, { context });
    const webglAddonStub = new vm.SyntheticModule(['WebglAddon'], function () { this.setExport('WebglAddon', RealWebglAddon); }, { context });
    const hubStub = new vm.SyntheticModule(['hub'], function () { this.setExport('hub', hub); }, { context });
    const webglMod = new vm.SourceTextModule(webglSrc, { context });
    const stubs = new Map([['../core.js', coreStub], ['@xterm/addon-webgl', webglAddonStub], ['./hub.js', hubStub]]);
    await webglMod.link((spec) => stubs.get(spec));
    await webglMod.evaluate();

    for (let i = 1; i <= 10; i += 1) {
      const sid = `s${i}`;
      const s = { sessionId: sid, headless: false, _webgl: null, term: makeRealTerm() };
      state.sessions.set(sid, s);
      visible.push(s);
    }

    let preFillLiveGl = 0;
    let preFillTracked = 0;
    let sixthCreatedGl = 0;
    let sixthLostGl = 0;
    let sixthCreateProgramCalls = 0;
    let sixthLoadAddonCalls = 0;
    let afterSixthSyncDeltaGl = 0;

    if (preFillUnreleased > 0) {
      // 预填阶段：每次仅保留渲染器的 1 个未释放上下文（探测上下文允许释放），精确占满 5 席而非提前占满 6 席
      curAllowLose = ({ isSafariProbe }) => isSafariProbe;
      for (let i = 1; i <= preFillUnreleased; i += 1) {
        hub.attachWebgl(state.sessions.get(`s${i}`));
      }
      preFillLiveGl = liveGl;
      preFillTracked = hub.activeWebglCount();
      assert.equal(preFillLiveGl, preFillUnreleased, '预填后必须恰好占满 5 个未释放上下文');
      assert.equal(preFillTracked, preFillUnreleased, '预填后台账必须恰好为 5');

      // 切到第 6 席的独立配置，单独触发 s6 并记录第 6 席增量
      curAllowLose = () => sixthHasLoseExt;
      const beforeGl = createdGl;
      const beforeLost = lostGl;
      const beforeProg = createProgramCalls;
      const beforeLoad = loadAddonCalls;
      hub.attachWebgl(state.sessions.get(`s${preFillUnreleased + 1}`));
      sixthCreatedGl = createdGl - beforeGl;
      sixthLostGl = lostGl - beforeLost;
      sixthCreateProgramCalls = createProgramCalls - beforeProg;
      sixthLoadAddonCalls = loadAddonCalls - beforeLoad;

      const beforeSyncGl = createdGl;
      hub.syncWebglForVisibility();
      hub.syncWebglForVisibility();
      afterSixthSyncDeltaGl = createdGl - beforeSyncGl;
    } else {
      hub.syncWebglForVisibility();
      hub.syncWebglForVisibility();
    }

    return {
      createdGl,
      liveGl,
      peakGl,
      lostGl,
      createProgramCalls,
      preFillLiveGl,
      preFillTracked,
      sixthCreatedGl,
      sixthLostGl,
      sixthCreateProgramCalls,
      sixthLoadAddonCalls,
      afterSixthSyncDeltaGl,
      remainingChildren: screenChildren.length,
      remainingListeners: optEvt.listeners.size + colorEvt.listeners.size + winEvt.listeners.size
        + showLinkEvt.listeners.size + hideLinkEvt.listeners.size,
      remainingCanvasListeners: canvasListeners.size,
      activeObservers: observers.filter((o) => !o.disconnected).length,
      pendingTimers: activeTimeouts.size + activeIntervals.size + activeRafs.size,
      trackedCount: hub.activeWebglCount(),
    };
  };

  // 分支 A：Chrome + cursorBlink=true + isFocused=true，必须真实命中 createProgram()=null 并完整回滚全部副作用（含光标闪烁定时器）
  const res = await runRealAddonCase({
    userAgent: 'Mozilla/5.0 Chrome/120.0.0.0',
    hasLoseExt: true,
  });
  assert.ok(res.createdGl >= 6, `必须真实分配 WebGL2 上下文，实际 ${res.createdGl}`);
  assert.ok(res.createProgramCalls >= 6, `必须真实命中 createProgram() 注入点，实际 ${res.createProgramCalls}`);
  assert.equal(res.remainingChildren, 0, 'WebGL canvas 与 .xterm-link-layer 2D canvas 必须全部移除');
  assert.equal(res.remainingListeners, 0, '初始化期间注册的 5 类 xterm 事件监听必须全部 dispose');
  assert.equal(res.remainingCanvasListeners, 0, '失败 canvas 上的 webglcontextlost/restored 监听必须移除');
  assert.equal(res.activeObservers, 0, 'observeDevicePixelDimensions 的 ResizeObserver 必须全部 disconnect');
  assert.equal(res.pendingTimers, 0, 'cursorBlink=true 构造期启动的光标闪烁定时器必须全部清理（0 残留）');
  assert.equal(res.liveGl, 0, '所有失败 GL 上下文必须 loseContext 归还');
  assert.ok(res.peakGl <= 6);

  // 分支 B1：Safari 15 恰好预填 5 个未释放上下文，第 6 席探测可释放 → 先释探测上下文再建渲染器命中 createProgram() 1 次，峰值严格为 6
  const safariReleasable = await runRealAddonCase({
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.6 Safari/605.1.15',
    hasLoseExt: false,
    preFillUnreleased: 5,
    sixthHasLoseExt: true,
  });
  assert.equal(safariReleasable.preFillLiveGl, 5);
  assert.equal(safariReleasable.preFillTracked, 5);
  assert.equal(safariReleasable.sixthCreatedGl, 2, '第 6 席应先分配探测上下文，释放后再分配渲染上下文');
  assert.equal(safariReleasable.sixthLostGl, 2, '第 6 席探测与失败渲染上下文必须全部 loseContext 释放');
  assert.equal(safariReleasable.sixthCreateProgramCalls, 1, '第 6 席探测释放后必须进入渲染器并命中 createProgram() 1 次');
  assert.equal(safariReleasable.sixthLoadAddonCalls, 1, '第 6 席探测释放后应调用 1 次 loadAddon');
  assert.equal(safariReleasable.peakGl, 6, `Safari 15 可释放探测峰值必须 <= 6，实际 ${safariReleasable.peakGl}`);
  assert.equal(safariReleasable.liveGl, 5);
  assert.equal(safariReleasable.pendingTimers, 0);
  assert.equal(safariReleasable.remainingChildren, 0);
  assert.equal(safariReleasable.remainingListeners, 0);
  assert.equal(safariReleasable.remainingCanvasListeners, 0, '第 6 席失败 canvas 监听必须全部清理');
  assert.equal(safariReleasable.activeObservers, 0);

  // 分支 B2：Safari 15 恰好预填 5 个未释放上下文，第 6 席探测不可释放 → 仅分配 1 个探测上下文占满 6 席后中止，绝不进渲染器或分配第 7 个上下文
  const safariUnreleasable = await runRealAddonCase({
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.6 Safari/605.1.15',
    hasLoseExt: false,
    preFillUnreleased: 5,
    sixthHasLoseExt: false,
  });
  assert.equal(safariUnreleasable.preFillLiveGl, 5);
  assert.equal(safariUnreleasable.preFillTracked, 5);
  assert.equal(safariUnreleasable.sixthCreatedGl, 1, '不可释放探测只允许分配第 6 个探测上下文，绝不再分配渲染上下文');
  assert.equal(safariUnreleasable.sixthLostGl, 0);
  assert.equal(safariUnreleasable.sixthLoadAddonCalls, 0, '探测占满 6 席后必须在 loadAddon 之前中止，不得进入渲染器');
  assert.equal(safariUnreleasable.sixthCreateProgramCalls, 0, '探测占满 6 席后不得进入渲染器');
  assert.equal(safariUnreleasable.afterSixthSyncDeltaGl, 0, '满额后后续同步不得再分配新上下文');
  assert.equal(safariUnreleasable.liveGl, 6);
  assert.equal(safariUnreleasable.peakGl, 6);
  assert.equal(safariUnreleasable.trackedCount, 6);
  assert.equal(safariUnreleasable.pendingTimers, 0);
  assert.equal(safariUnreleasable.remainingChildren, 0);
  assert.equal(safariUnreleasable.remainingListeners, 0);
  assert.equal(safariUnreleasable.remainingCanvasListeners, 0, '不可释放探测路径不得残留 canvas 监听');
  assert.equal(safariUnreleasable.activeObservers, 0);
});

test('F-005 R2 #3：生产 visibleSessions() 过滤 0x0 窗格时，firstPaint 仍安装 ResizeObserver 并在尺寸恢复后续跑', async () => {
  const clock = makeFakeClock();
  const rafQueue = [];
  const observers = [];
  class FakeRO {
    constructor(cb) { this.cb = cb; this.disconnected = false; observers.push(this); }
    observe() {}
    disconnect() { this.disconnected = true; }
    trigger(rect) { this.cb([{ contentRect: rect }]); }
  }

  const state = {
    activeTabId: 'tab-1',
    activeId: 's-real-vis',
    workspace: { mode: 'single' },
    sessions: new Map(),
    tabs: new Map(),
    settings: {},
  };
  // 严格复刻生产 panes.js 的 visibleSessions()：rect 为 0x0 时返回 false
  const prodVisibleSessions = () => {
    const tiled = state.workspace?.mode === 'tiled';
    return [...state.sessions.values()].filter((s) => {
      const tab = state.tabs.get(s.tabId);
      if (!tab || !s.pane?.isConnected || (!tiled && tab.id !== state.activeTabId)) return false;
      if (tab.zoomPaneId && tab.zoomPaneId !== s.paneId) return false;
      const rect = s.pane.getBoundingClientRect?.();
      return !rect || (rect.width > 0 && rect.height > 0);
    });
  };
  const hub = {
    visibleSessions: prodVisibleSessions,
    findLeafPath: (layout, paneId) => (layout === paneId ? [] : null),
    scheduleResizeSync: () => {},
  };
  const noop = () => {};
  const context = vm.createContext({
    window: {},
    document: { createElement: () => ({ classList: { toggle() {} } }) },
    ResizeObserver: FakeRO,
    requestAnimationFrame: (fn) => { rafQueue.push(fn); return rafQueue.length; },
    cancelAnimationFrame: (id) => { rafQueue[id - 1] = null; },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    Date: clock.Date,
    WeakMap, Map, Set, Array, Object, Math, Promise,
  });
  const syn = (obj) => new vm.SyntheticModule(Object.keys(obj), function () {
    for (const [k, v] of Object.entries(obj)) this.setExport(k, v);
  }, { context });
  const sessionSrc = await readFile(new URL('../src/modules/terminal/session.js', import.meta.url), 'utf8');
  const sessionVmMod = new vm.SourceTextModule(sessionSrc, { context });
  const sessionStubs = new Map([
    ['../core.js', syn({ $: () => ({ classList: { toggle() {} } }), activeTab: () => null, api: async () => ({}), copyText: async () => true, hasOpenModal: () => false, openExternalLink: noop, state, toast: noop })],
    ['./shared-state.js', syn({ focusState: { revision: 0 }, lastResize: new WeakMap() })],
    ['../keymap.js', syn({ appShortcutOf: () => '', matchAction: () => false })],
    ['../monitor.js', syn({ dropSessionMetrics: noop, renderMonitorBar: noop, renderMonitorDrawer: noop })],
    ['../sftp.js', syn({ syncFilePaneTerminalEntries: noop })],
    ['../file-transfer.js', syn({ confirmTransferInterrupt: async () => true })],
    ['../../shared/cmdline.js', syn({ feed: noop })],
    ['@xterm/xterm', syn({ Terminal: class {} })],
    ['@xterm/addon-fit', syn({ FitAddon: class {} })],
    ['@xterm/addon-search', syn({ SearchAddon: class {} })],
    ['@xterm/addon-web-links', syn({ WebLinksAddon: class {} })],
    ['@xterm/addon-image', syn({ ImageAddon: class {} })],
    ['../theme.js', syn({ clampTermFontSize: (n) => n, termFontStack: (s) => s, termTheme: () => ({ background: '#000' }) })],
    ['./hub.js', syn({ hub })],
    ['./clipboard.js', syn({ readClipboardText: async () => '' })],
    ['./stream.js', syn({ enqueueSshData: noop, flushSshData: noop, appendCollectedOutput: noop, initOutputBuffer: noop })],
  ]);
  await sessionVmMod.link((spec) => sessionStubs.get(spec));
  await sessionVmMod.evaluate();
  const sessionMod = sessionVmMod.namespace;

  const rect = { width: 800, height: 600 };
  const resizes = [];
  const s = {
    sessionId: 's-real-vis',
    tabId: 'tab-1',
    paneId: 'pane-1',
    _webgl: null,
    pane: { isConnected: true, getBoundingClientRect: () => rect },
    term: { cols: 80, rows: 24, resize: (c, r) => resizes.push([c, r]), refresh() {} },
    fit: { fit() {} },
  };
  state.tabs.set('tab-1', { id: 'tab-1', layout: 'pane-1', zoomPaneId: null, panes: new Map([['pane-1', { id: 'pane-1' }]]) });
  state.sessions.set('s-real-vis', s);

  // 排队 rAF 后、落地前尺寸暂归零：生产 visibleSessions() 返回 []，仍必须安装 ResizeObserver 而不丢失首帧
  sessionMod.firstPaint(s);
  assert.equal(rafQueue.length, 1);
  rect.width = 0;
  rect.height = 0;
  assert.deepEqual(prodVisibleSessions(), [], '前置条件：生产 visibleSessions() 过滤掉 0x0 窗格');
  rafQueue.shift()?.();
  assert.equal(resizes.length, 0);
  assert.equal(s._needsFirstPaint, true);
  assert.equal(observers.length, 1, '0x0 时必须安装 ResizeObserver');
  assert.equal(observers[0].disconnected, false);

  // 模拟在 300ms 之后（第 350ms）容器才恢复非零尺寸：仍挂载的窗格不得断开 RO，必须自动续跑完成首帧
  await clock.advanceBy(350);
  assert.equal(observers[0].disconnected, false, '仍挂载的 0x0 窗格超过 300ms 后仍保留 ResizeObserver');
  assert.equal(clock.pendingCount(), 0);
  rect.width = 800;
  rect.height = 600;
  observers[0].trigger({ width: 800, height: 600 });
  assert.equal(observers[0].disconnected, true);
  assert.equal(rafQueue.length, 1);
  rafQueue.shift()?.();
  assert.deepEqual(resizes, [[80, 23], [80, 24]]);
  assert.equal(s._needsFirstPaint, false);

  // 切后台时 syncFirstPaintForLayout 必须立即断开被动观察者并保留 _needsFirstPaint
  const sBg2 = {
    sessionId: 's-bg2',
    tabId: 'tab-1',
    paneId: 'pane-1',
    _webgl: null,
    pane: { isConnected: true, getBoundingClientRect: () => ({ width: 0, height: 0 }) },
    term: { cols: 80, rows: 24, resize() {}, refresh() {} },
    fit: { fit() {} },
  };
  state.sessions.set('s-bg2', sBg2);
  sessionMod.firstPaint(sBg2);
  assert.equal(observers.length, 2);
  assert.equal(observers[1].disconnected, false);
  state.activeTabId = 'tab-other';
  sessionMod.syncFirstPaintForLayout();
  assert.equal(observers[1].disconnected, true, '切后台后必须立即断开 0x0 窗格的 ResizeObserver');
  assert.equal(sBg2._needsFirstPaint, true, '同时保留 _needsFirstPaint 待切回前台续跑');
});

test('F-006 R2 #4 & #6：A 失败退出在途时按更早到期时间重排定时器；同主机旧补清在途不删新登记台账', async () => {
  const clock = makeFakeClock();
  const state = { hosts: [], aiLinks: new Map(), sessions: new Map() };
  const pendingBySid = new Map();
  const plans = new Map();

  const api = (channel, args = {}) => {
    if (channel !== 'ssh:disconnect') return Promise.resolve({});
    const sid = args.sessionId;
    const plan = plans.get(sid);
    const step = plan && plan.length ? plan.shift() : 'ok';
    if (step === 'hold') {
      return new Promise((resolve, reject) => {
        pendingBySid.set(sid, { resolve: () => resolve({ ok: true }), reject: (e) => reject(e) });
      });
    }
    if (step instanceof Error) return Promise.reject(step);
    return Promise.resolve({ ok: true });
  };

  const context = vm.createContext({
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    Date: clock.Date,
    console, Promise, Map, Set, WeakMap, Number, String, Array, Object, Math,
  });
  const core = new vm.SyntheticModule(['api', 'state'], function () {
    this.setExport('api', api);
    this.setExport('state', state);
  }, { context });
  const { namespace: pool } = await loadVmGraph('src/modules/ai-links/pool.js', {
    context,
    stubs: { '../core.js': core },
  });

  // 1) R2 #4：A 在 t=2000 开始慢重试（直到 t=9000 才失败，nextAt=14000）；期间 B 已进入 15000ms 档（nextAt=24000）
  // A 失败退出 cleanupRunningHosts 后，必须立刻把定时器从 24000 提前重排到 14000
  plans.set('sid-A', [new Error('A0'), 'hold', 'ok']);
  plans.set('sid-B', [new Error('B0'), new Error('B1'), new Error('B2'), 'ok']);
  await pool.disconnectSid('hA', 'sid-A'); // t=0, A nextAt=2000
  await clock.advanceBy(2000); // t=2000: A 进入 pending
  assert.ok(pendingBySid.has('sid-A'));

  await pool.disconnectSid('hB', 'sid-B'); // t=2000, B nextAt=4000
  await clock.advanceBy(2000); // t=4000: B 第 1 次重试失败, B nextAt=9000
  await clock.advanceBy(5000); // t=9000: B 第 2 次重试失败, B nextAt=9000+15000=24000
  assert.equal(clock.scheduledDelays.at(-1), 15000);

  // 现在 t=9000：A 的第 1 次重试失败返回，A nextAt = 9000 + 5000 = 14000（早于 B 的 24000）
  clock.scheduledDelays.length = 0;
  pendingBySid.get('sid-A').reject(new Error('A1'));
  pendingBySid.delete('sid-A');
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  assert.equal(clock.scheduledDelays.at(-1), 5000, 'A 退出在途后必须将定时器提前重排到 5000ms(t=14000) 而非留在 B 的 15000ms(t=24000)');

  await clock.advanceBy(5000); // t=14000: A 第 2 次重试成功
  assert.equal(pool.cleanupSize('hA'), 0);
  await clock.advanceBy(10000); // t=24000: B 第 3 次重试成功
  assert.equal(pool.cleanupSize('hB'), 0);
  assert.equal(clock.pendingCount(), 0);

  // 2) R2 #6：同主机旧补清在途时，队列外 disconnectSid 清空旧 Map，随后新 SID 失败建新 Map；
  // 旧补清返回不得按主机键删除新 Map，待清台账与定时器必须保留
  plans.set('sid-old', [new Error('old0'), 'hold', 'ok']);
  plans.set('sid-new', [new Error('new0'), 'ok']);
  await pool.disconnectSid('hRace', 'sid-old');
  await clock.advanceBy(2000); // 触发旧补清，sid-old 在途 pending
  assert.ok(pendingBySid.has('sid-old'));

  // 队列外 disconnectSid('hRace', 'sid-old') 先返回成功 → 清空旧 Map
  assert.equal(await pool.disconnectSid('hRace', 'sid-old'), true);
  assert.equal(pool.cleanupSize('hRace'), 0);

  // 新 SID 断开失败 → 登记到新 Map（当前 hRace 仍在 cleanupRunningHosts 中，等旧补清退出即挂表）
  assert.equal(await pool.disconnectSid('hRace', 'sid-new'), false);
  assert.equal(pool.cleanupSize('hRace'), 1);

  // 旧补清此时返回成功：绝不能误删 hRace 的新 Map，且退出在途后必须立即为 sid-new 挂上后台重试定时器
  pendingBySid.get('sid-old').resolve();
  pendingBySid.delete('sid-old');
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  assert.equal(pool.cleanupSize('hRace'), 1, '旧补清返回不得删除同主机新登记的 sid-new 台账');
  assert.equal(clock.pendingCount(), 1, '旧补清退出在途后必须保留/挂起 sid-new 的后台重试定时器');

  await clock.advanceBy(2000);
  assert.equal(pool.cleanupSize('hRace'), 0, 'sid-new 随后由后台退避自动补清');
  assert.equal(clock.pendingCount(), 0);
});
