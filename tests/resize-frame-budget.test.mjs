// 布局拖拽帧预算与拖冻结协议回归测试：
// 1) resizers.js 拖拽 #ai-resizer / #sidebar-resizer：20 次同帧 pointermove 期间
//    0 次 getComputedStyle / getBoundingClientRect，style.width 每帧最多写 1 次，
//    拖拽中 0 次 fitAllVisible()，pointerup 精确触发 1 次 fitAllVisible() + nebula:resize-end；
// 2) scheduleWorkspaceLayout() 在 rAF 触发后取消 120ms 兜底 setTimeout（0 定时器泄漏）；
// 3) resize-gate 在 isLayoutResizing() 期间延迟 ResizeObserver 回调并在 endLayoutResize() 单次收口；
//    同时验证 split-pane attachDivider 帧预算与 message-dom / sidebar RO 挂起；
// 4) CSS 契约：body.resizing .xterm 选择器拼写修复、面板拖拽降级阴影/containment、
//    body.resizing 抑制 .nb-seg-thumb 等过渡。
// Run: node --experimental-vm-modules --test tests/resize-frame-budget.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDom, FakeEvent, loadModule } from './helpers/vm-module-loader.mjs';
import { readAllCss } from './helpers/source-bundle.mjs';

function makeFrameScheduler() {
  let seq = 0;
  const frames = new Map();
  const timers = new Map();
  return {
    frames,
    timers,
    requestAnimationFrame(fn) {
      const id = ++seq;
      frames.set(id, fn);
      return id;
    },
    cancelAnimationFrame(id) {
      frames.delete(id);
    },
    setTimeout(fn, delay = 0) {
      const id = ++seq;
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    flushFrame() {
      const batch = [...frames.entries()];
      frames.clear();
      for (const [, fn] of batch) fn();
    },
    flushTimers(delay) {
      for (const [id, t] of [...timers.entries()]) {
        if (delay === undefined || t.delay === delay) {
          timers.delete(id);
          t.fn();
        }
      }
    },
  };
}

function trackWidthWrites(el) {
  const writes = [];
  let widthVal = el.style.width || '';
  Object.defineProperty(el.style, 'width', {
    configurable: true,
    enumerable: true,
    get() { return widthVal; },
    set(v) {
      widthVal = String(v);
      writes.push(widthVal);
    },
  });
  return writes;
}

function attachPointerCapture(el) {
  const captured = new Set();
  el.setPointerCapture = (id) => captured.add(id);
  el.hasPointerCapture = (id) => captured.has(id);
  el.releasePointerCapture = (id) => captured.delete(id);
  return captured;
}

test('resizers.js 拖拽 #ai-resizer 与 #sidebar-resizer：GPU 合成导轨零 width 重排、每帧仅更新 1 次 transform、松手提交一次、Esc 可取消', async () => {
  const dom = createFakeDom({ width: 1440, height: 900 });
  const { document, window } = dom;
  const sched = makeFrameScheduler();

  const app = document.createElement('div');
  app.id = 'app';
  document.body.appendChild(app);

  const sidebar = document.createElement('aside');
  sidebar.id = 'sidebar';
  app.appendChild(sidebar);
  const sidePanel = document.createElement('div');
  sidePanel.className = 'side-panel';
  sidebar.appendChild(sidePanel);

  const sidebarGrip = document.createElement('div');
  sidebarGrip.id = 'sidebar-resizer';
  app.appendChild(sidebarGrip);
  attachPointerCapture(sidebarGrip);

  const aiPanel = document.createElement('aside');
  aiPanel.id = 'ai-panel';
  app.appendChild(aiPanel);

  const aiGrip = document.createElement('div');
  aiGrip.id = 'ai-resizer';
  app.appendChild(aiGrip);
  attachPointerCapture(aiGrip);

  let rectReads = 0;
  let computedReads = 0;
  sidebar.getBoundingClientRect = () => {
    rectReads += 1;
    return { left: 0, top: 0, width: 260, height: 900, right: 260, bottom: 900 };
  };
  aiPanel.getBoundingClientRect = () => {
    rectReads += 1;
    return { left: 1080, top: 0, width: 360, height: 900, right: 1440, bottom: 900 };
  };
  const getComputedStyle = (el) => {
    computedReads += 1;
    if (el === sidebar) return { minWidth: '220px', maxWidth: '520px', getPropertyValue: () => '' };
    return { minWidth: '280px', maxWidth: '640px', getPropertyValue: () => '' };
  };

  let fitCalls = 0;
  let resizeSyncCalls = 0;
  let workspaceLayoutCalls = 0;
  let commandRefreshCalls = 0;
  const resizeEndEvents = [];
  document.addEventListener('nebula:resize-end', (e) => resizeEndEvents.push(e.type));

  const resizers = await loadModule('src/modules/entry/resizers.js', {
    stubs: {
      'src/modules/core.js': { $: (sel) => document.querySelector(sel), hasOpenModal: () => false },
      'src/modules/overlay-manager.js': { closeAllOverlays: () => {} },
      'src/modules/commands.js': { refreshCommandStates: () => { commandRefreshCalls += 1; } },
      'src/modules/terminal.js': {
        fitAllVisible: () => { fitCalls += 1; },
        scheduleResizeSync: () => { resizeSyncCalls += 1; },
        scheduleWorkspaceLayout: () => { workspaceLayoutCalls += 1; },
      },
      'src/modules/rail-cards.js': { closeRailCard: () => {}, refreshRailState: () => {} },
    },
    globals: {
      ...dom.globals,
      window,
      getComputedStyle,
      requestAnimationFrame: sched.requestAnimationFrame,
      cancelAnimationFrame: sched.cancelAnimationFrame,
    },
  });

  resizers.setupResizers();

  // --- 场景 A：拖拽 #ai-resizer（右面板，左移变宽） ---
  const aiWrites = trackWidthWrites(aiPanel);
  aiGrip.dispatchEvent(new FakeEvent('pointerdown', { clientX: 1080, pointerId: 1 }));
  assert.equal(document.body.classList.contains('resizing'), true, 'pointerdown 开启 body.resizing');
  assert.equal(aiGrip.classList.contains('dragging'), true);

  // pointerdown 完成一次性快照后，清零计数器验证 pointermove 期间的帧预算
  rectReads = 0;
  computedReads = 0;
  for (let i = 1; i <= 20; i++) {
    aiGrip.dispatchEvent(new FakeEvent('pointermove', { clientX: 1080 - i * 4, pointerId: 1 }));
  }
  assert.equal(rectReads, 0, '20 次 pointermove 期间零 getBoundingClientRect');
  assert.equal(computedReads, 0, '20 次 pointermove 期间零 getComputedStyle');
  assert.equal(sched.frames.size, 1, '同帧 20 次 pointermove 合并为 1 个 rAF');
  assert.equal(aiWrites.length, 0, 'rAF 执行前不写 style.width');
  assert.equal(fitCalls, 0, '拖拽中 0 次 fitAllVisible');
  assert.equal(workspaceLayoutCalls, 0, '拖拽中 0 次 scheduleWorkspaceLayout');

  sched.flushFrame();
  assert.equal(rectReads, 0, 'rAF 回调内零 getBoundingClientRect');
  assert.equal(computedReads, 0, 'rAF 回调内零 getComputedStyle');
  assert.equal(aiWrites.length, 0, '拖拽中走 GPU 合成导轨，0 次写 panel.style.width');
  const aiGhost = document.querySelector('.resizer-ghost');
  assert.ok(aiGhost, '拖拽中挂载 .resizer-ghost 合成导轨');
  assert.match(aiGhost.style.transform, /^translate3d\(/, '导轨通过 translate3d 位移');
  assert.equal(aiGhost.querySelector('.resizer-ghost-badge')?.textContent, '440px', '实时宽度徽章同步为 440px');
  assert.equal(fitCalls, 0, 'rAF 回调内仍不触发 fitAllVisible');

  // pointerup：移除导轨、一次性提交最终宽度、移除 resizing、触发 1 次 fitAllVisible + nebula:resize-end
  aiGrip.dispatchEvent(new FakeEvent('pointerup', { clientX: 980, pointerId: 1 }));
  assert.equal(document.querySelector('.resizer-ghost'), null, 'pointerup 移除导轨');
  assert.equal(document.body.classList.contains('resizing'), false, 'pointerup 移除 body.resizing');
  assert.equal(aiGrip.classList.contains('dragging'), false);
  assert.equal(aiWrites.length, 1, '整个拖拽过程仅在松手时写 1 次 panel.style.width');
  assert.equal(aiPanel.style.width, '460px', 'pointerup 一次性提交最终坐标宽度');
  assert.equal(aiPanel.style.transition, 'none', '提交帧临时关闭面板宽度过渡防止回弹');
  sched.flushFrame();
  assert.equal(aiPanel.style.transition, '', '下一帧自动恢复面板开关过渡');
  assert.equal(fitCalls, 1, 'pointerup 精确触发 1 次 fitAllVisible');
  assert.equal(resizeSyncCalls, 1, 'pointerup 触发 1 次 scheduleResizeSync');
  assert.equal(workspaceLayoutCalls, 1, 'pointerup 触发 1 次 scheduleWorkspaceLayout');
  assert.equal(commandRefreshCalls, 1, 'pointerup 触发 1 次 refreshCommandStates');
  assert.deepEqual(resizeEndEvents, ['nebula:resize-end'], 'pointerup 派发 1 次 nebula:resize-end');

  // --- 场景 A2：拖拽中按 Esc 取消，不修改宽度、不触发 fitAllVisible ---
  fitCalls = 0;
  aiGrip.dispatchEvent(new FakeEvent('pointerdown', { clientX: 980, pointerId: 3 }));
  aiGrip.dispatchEvent(new FakeEvent('pointermove', { clientX: 880, pointerId: 3 }));
  sched.flushFrame();
  document.dispatchEvent(new FakeEvent('keydown', { key: 'Escape' }));
  assert.equal(document.querySelector('.resizer-ghost'), null, 'Esc 取消移除导轨');
  assert.equal(document.body.classList.contains('resizing'), false, 'Esc 取消退出 resizing');
  assert.equal(aiPanel.style.width, '460px', 'Esc 取消保持原宽度不变');
  assert.equal(fitCalls, 0, 'Esc 取消不触发 fitAllVisible');

  // --- 场景 B：拖拽 #sidebar-resizer（左面板，右移变宽，零拖拽期 width 写入） ---
  const sbWrites = trackWidthWrites(sidebar);
  fitCalls = 0;
  resizeEndEvents.length = 0;
  sidebarGrip.dispatchEvent(new FakeEvent('pointerdown', { clientX: 260, pointerId: 2 }));
  rectReads = 0;
  computedReads = 0;
  for (let i = 1; i <= 20; i++) {
    sidebarGrip.dispatchEvent(new FakeEvent('pointermove', { clientX: 260 + i * 3, pointerId: 2 }));
  }
  assert.equal(sched.frames.size, 1);
  sched.flushFrame();
  assert.equal(rectReads, 0, 'sidebar-resizer rAF 内零 getBoundingClientRect');
  assert.equal(computedReads, 0, 'sidebar-resizer rAF 内零 getComputedStyle');
  assert.equal(sbWrites.length, 0, 'sidebar 拖拽中 0 次写 width');
  assert.equal(document.querySelector('.resizer-ghost-badge')?.textContent, '320px', 'sidebar 导轨实时宽度 320px');
  assert.equal(fitCalls, 0);

  sidebarGrip.dispatchEvent(new FakeEvent('pointerup', { clientX: 340, pointerId: 2 }));
  assert.equal(sbWrites.length, 1, 'sidebar 仅在松手时提交 1 次 width');
  assert.equal(sidebar.style.width, '340px');
  sched.flushFrame();
  assert.equal(sidebar.style.transition, '');
  assert.equal(fitCalls, 1);
  assert.deepEqual(resizeEndEvents, ['nebula:resize-end']);
});

test('panes.js: scheduleWorkspaceLayout() 在 rAF 触发后取消 120ms 兜底定时器（0 泄漏），且 bindWorkspaceResizeObserver 拖拽期挂起', async () => {
  const dom = createFakeDom({ width: 1280, height: 800 });
  const { document } = dom;
  const sched = makeFrameScheduler();
  const observers = [];

  class ResizeObserverStub {
    constructor(cb) { this.cb = cb; this.targets = []; observers.push(this); }
    observe(t) { this.targets.push(t); }
    disconnect() { this.targets = []; }
  }

  const stack = document.createElement('div');
  stack.id = 'term-stack';
  const root = document.createElement('div');
  root.id = 'layout-root';
  stack.appendChild(root);
  document.body.appendChild(stack);

  let resizeGateNs = null;
  const panes = await loadModule('src/modules/terminal/panes.js', {
    onModule: (id, ns) => { if (id === 'src/modules/core/resize-gate.js') resizeGateNs = ns; },
    stubs: {
      'src/modules/core.js': {
        $: (sel) => document.querySelector(sel),
        activeTab: () => null,
        api: async () => ({}),
        hasOpenModal: () => false,
        state: { paneSeq: 0, tabs: new Map(), sessions: new Map(), workspace: { mode: 'single', layout: null, fits: true } },
        toast: () => {},
      },
      'src/shared/icons.js': { icon: () => '' },
      'src/modules/keymap.js': { accelOf: () => '' },
      'src/modules/commands.js': { bindCommandButton: () => {}, refreshCommandStates: () => {} },
      'src/modules/sftp.js': { buildFilePane: () => {} },
      'src/modules/rdp.js': { buildRdpPane: () => {} },
      'src/modules/vnc.js': { buildVncPane: () => {} },
      'src/modules/theme.js': { v: () => '' },
    },
    globals: {
      ...dom.globals,
      ResizeObserver: ResizeObserverStub,
      requestAnimationFrame: sched.requestAnimationFrame,
      cancelAnimationFrame: sched.cancelAnimationFrame,
      setTimeout: sched.setTimeout,
      clearTimeout: sched.clearTimeout,
    },
  });

  // 1) scheduleWorkspaceLayout：rAF 触发后 120ms 兜底定时器必须已被清除
  panes.scheduleWorkspaceLayout();
  assert.equal(sched.frames.size, 1);
  const fallbackBefore = [...sched.timers.values()].filter((t) => t.delay === 120);
  assert.equal(fallbackBefore.length, 1, 'rAF 触发前存在 1 个 120ms 兜底定时器');

  sched.flushFrame();
  const fallbackAfter = [...sched.timers.values()].filter((t) => t.delay === 120);
  assert.equal(fallbackAfter.length, 0, 'rAF 触发后 120ms 兜底定时器已被 clearTimeout，零泄漏');
  sched.flushTimers();

  // 2) bindWorkspaceResizeObserver：拖拽期间挂起，松手后单次收口
  let onResizeCalls = 0;
  const obs = panes.bindWorkspaceResizeObserver(() => { onResizeCalls += 1; });
  assert.ok(obs);
  assert.equal(observers.length, 1);

  resizeGateNs.beginLayoutResize();
  for (let i = 0; i < 12; i++) obs.cb();
  assert.equal(sched.frames.size, 0, '拖拽中 workspace RO 不调度 rAF');
  assert.equal(onResizeCalls, 0, '拖拽中不触发 onResize 回调');

  resizeGateNs.endLayoutResize();
  assert.equal(sched.frames.size, 1, 'endLayoutResize 后合并调度 1 次 workspace layout');
  assert.equal(onResizeCalls, 1, 'endLayoutResize 后精确调用 1 次 onResize');
  sched.flushFrame();
  sched.flushTimers();

  // 3) attachDivider：mousedown 仅量测一次，mousemove 期间零 getBoundingClientRect 且合帧写 flex
  const wrap = document.createElement('div');
  const div = document.createElement('div');
  const aEl = document.createElement('div');
  const bEl = document.createElement('div');
  let wrapRectCalls = 0;
  wrap.getBoundingClientRect = () => {
    wrapRectCalls += 1;
    return { left: 0, top: 0, width: 1005, height: 600, right: 1005, bottom: 600 };
  };
  const node = {
    type: 'h',
    ratio: 0.5,
    a: { type: 'leaf', paneId: 'p1' },
    b: { type: 'leaf', paneId: 'p2' },
  };
  panes.attachDivider(div, node, aEl, bEl, wrap);

  div.dispatchEvent(new FakeEvent('mousedown', { clientX: 500, clientY: 100 }));
  assert.equal(resizeGateNs.isLayoutResizing(), true, '分屏拖拽进入 resizing 门控');
  assert.equal(wrapRectCalls, 1, 'mousedown 仅量测 1 次 wrap.getBoundingClientRect');
  wrapRectCalls = 0;

  for (let i = 1; i <= 15; i++) {
    document.dispatchEvent(new FakeEvent('mousemove', { clientX: 500 + i * 5, clientY: 100 }));
  }
  assert.equal(wrapRectCalls, 0, '分屏拖拽 15 次 mousemove 零 getBoundingClientRect');
  assert.equal(sched.frames.size, 1, '15 次 mousemove 合并为 1 个 rAF');

  sched.flushFrame();
  assert.equal(node.ratio, 0.5, '拖拽中仅移动 GPU 合成导轨，不提前改写分屏比例');
  assert.equal(aEl.style.flex || '', '', '拖拽中不写 aEl.style.flex');
  const paneGhost = document.querySelector('.pane-divider-ghost');
  assert.ok(paneGhost, '分屏拖拽挂载 .pane-divider-ghost 导轨');
  assert.match(paneGhost.style.transform, /^translate3d\(/, '分屏导轨走 translate3d');

  document.dispatchEvent(new FakeEvent('mouseup', { clientX: 600, clientY: 100 }));
  assert.equal(document.querySelector('.pane-divider-ghost'), null, 'mouseup 移除分屏导轨');
  assert.equal(resizeGateNs.isLayoutResizing(), false, 'mouseup 退出 resizing 门控');
  assert.match(aEl.style.flex, /^0 0 calc\(/, 'mouseup 一次性提交 flex 比例');
  assert.ok(Math.abs(node.ratio - (600 - 2.5) / 1000) < 1e-6);
});

test('resize-gate：延迟 RO 回调、按函数引用去重、嵌套深度保护、错误隔离与 nebula:resize-end 派发', async () => {
  const dom = createFakeDom();
  const { document } = dom;
  const gate = await loadModule('src/modules/core/resize-gate.js', { globals: dom.globals });

  const events = [];
  document.addEventListener('nebula:resize-end', (e) => events.push(e.type));

  // 非拖拽期：scheduleAfterResize 立即执行
  let immediateCount = 0;
  gate.scheduleAfterResize(() => { immediateCount += 1; });
  assert.equal(immediateCount, 1);
  assert.equal(gate.isLayoutResizing(), false);

  // 注册持久回调（支持去重与错误隔离）
  const order = [];
  const onEnd = () => { order.push('listener-1'); };
  const unsub = gate.onLayoutResizeEnd(onEnd);
  gate.onLayoutResizeEnd(onEnd); // Set 去重
  gate.onLayoutResizeEnd(() => { throw new Error('boom'); });
  gate.onLayoutResizeEnd(() => { order.push('listener-2'); });

  // 嵌套 begin/end：内层 end 不应提前释放
  gate.beginLayoutResize();
  gate.beginLayoutResize();
  assert.equal(gate.isLayoutResizing(), true);
  assert.equal(document.body.classList.contains('resizing'), true);

  let deferredCount = 0;
  const deferredTask = () => {
    assert.equal(gate.isLayoutResizing(), false, '回调执行时已退出 resizing 状态');
    deferredCount += 1;
    order.push('deferred');
  };
  for (let i = 0; i < 10; i++) gate.scheduleAfterResize(deferredTask);

  gate.endLayoutResize();
  assert.equal(gate.isLayoutResizing(), true, '嵌套深度未归零，保持 resizing');
  assert.equal(deferredCount, 0);
  assert.equal(events.length, 0);

  gate.endLayoutResize();
  assert.equal(gate.isLayoutResizing(), false);
  assert.equal(document.body.classList.contains('resizing'), false);
  assert.equal(deferredCount, 1, '同函数 10 次 scheduleAfterResize 仅收口执行 1 次');
  assert.deepEqual(order, ['listener-1', 'listener-2', 'deferred'], '异常回调不阻断后续回调与队列');
  assert.deepEqual(events, ['nebula:resize-end']);

  // 取消订阅后不再触发，且一次性 scheduleAfterResize 不会重复执行
  unsub();
  order.length = 0;
  gate.beginLayoutResize();
  gate.endLayoutResize();
  assert.deepEqual(order, ['listener-2']);
  assert.equal(deferredCount, 1, 'scheduleAfterResize 是一次性队列，不会在下次 resize 重复执行');
});

test('sidebar 与 message-dom ResizeObserver 在拖拽期经 resize-gate 延迟并单次收口', async () => {
  const dom = createFakeDom();
  const { document } = dom;
  const observers = [];
  class ResizeObserverStub {
    constructor(cb) { this.cb = cb; this.targets = []; observers.push(this); }
    observe(t) { this.targets.push(t); }
    disconnect() { this.targets = []; }
  }

  // 1) hosts/sidebar.js stripObserver
  const strip = document.createElement('div');
  strip.id = 'host-group-strip';
  strip.scrollWidth = 400;
  strip.clientWidth = 200;
  strip.scrollLeft = 0;
  document.body.appendChild(strip);

  let sidebarGate = null;
  const sidebarMod = await loadModule('src/modules/hosts/sidebar.js', {
    onModule: (id, ns) => { if (id === 'src/modules/core/resize-gate.js') sidebarGate = ns; },
    stubs: {
      'src/modules/core.js': {
        $: (sel) => document.querySelector(sel),
        PROVIDER_LABEL: {},
        api: async () => ({}),
        askConfirm: async () => true,
        bindMenuButton: () => {},
        closeModal: () => {},
        copyText: async () => true,
        hasOpenModal: () => false,
        openModal: () => {},
        showCtxMenu: () => {},
        state: { settings: { ui: {} }, hosts: [] },
        toast: () => {},
      },
      'src/shared/icons.js': { icon: () => '' },
      'src/modules/overlay-manager.js': { openOverlay: () => {}, closeOverlay: () => {} },
      'src/modules/terminal.js': { connectHost: async () => {}, rankPickerHosts: (x) => x, refreshPickers: () => {} },
    },
    globals: { ...dom.globals, ResizeObserver: ResizeObserverStub },
  });

  sidebarMod.bindHostGroupStrip(strip);
  const stripRo = observers.at(-1);
  let stripUpdates = 0;
  const origUpdate = strip._nbStripUpdate;
  strip._nbStripUpdate = () => { stripUpdates += 1; return origUpdate(); };

  sidebarGate.beginLayoutResize();
  for (let i = 0; i < 8; i++) stripRo.cb();
  assert.equal(stripUpdates, 0, '拖拽期 stripObserver 不触发同步量测');
  sidebarGate.endLayoutResize();
  assert.equal(stripUpdates, 1, '拖拽结束精确刷新 1 次分组条溢出态');

  // 2) ai/message-dom.js __aiScrollRo
  const box = document.createElement('div');
  box.id = 'ai-messages';
  let scrollHeightReads = 0;
  Object.defineProperty(box, 'clientHeight', { get: () => 400, configurable: true });
  Object.defineProperty(box, 'scrollHeight', { get: () => { scrollHeightReads += 1; return 900; }, configurable: true });
  box.scrollTop = 0;
  document.body.appendChild(box);
  const scrollBtn = document.createElement('button');
  scrollBtn.id = 'ai-scroll-bottom';
  document.body.appendChild(scrollBtn);

  let aiGate = null;
  const msgDom = await loadModule('src/modules/ai/message-dom.js', {
    onModule: (id, ns) => { if (id === 'src/modules/core/resize-gate.js') aiGate = ns; },
    stubs: {
      'src/modules/ai/threads.js': { activeAiThread: () => null },
      'src/modules/core.js': {
        $: (sel) => document.querySelector(sel),
        askConfirm: async () => true,
        copyText: async () => true,
        state: { hosts: [], aiThreads: new Map() },
        toast: () => {},
      },
      'src/modules/terminal.js': {
        commandBlockTargetStatus: () => ({ ok: false, reason: '' }),
        getCommandBlockTarget: () => ({ ok: false, reason: '' }),
        submitCommandBlock: async () => ({ ok: true }),
      },
      'src/modules/snippets.js': { addSnippetFromCmd: async () => {} },
    },
    globals: { ...dom.globals, ResizeObserver: ResizeObserverStub },
  });

  msgDom.bindAiScroll();
  assert.ok(box.__aiScrollRo);
  scrollHeightReads = 0;

  aiGate.beginLayoutResize();
  for (let i = 0; i < 10; i++) box.__aiScrollRo.cb();
  assert.equal(scrollHeightReads, 0, '拖拽期 __aiScrollRo 不强制读取 scrollHeight');
  aiGate.endLayoutResize();
  assert.ok(scrollHeightReads > 0, '拖拽结束触发 1 次 aiStickScroll');
  assert.equal(box.scrollTop, 900, '贴底态松手后自动滚至底部');
});

test('CSS 拖拽冻结与合成导轨契约：修复 .xterm 拼写、GPU 合成导轨、定向过渡抑制（禁止 #app * 通配符）、content-visibility 优化', () => {
  const css = readAllCss(new URL('../src/style.css', import.meta.url));
  assert.match(
    css,
    /body\.resizing\s+iframe,\s*body\.resizing\s+\.xterm\s*\{\s*pointer-events:\s*none;?\s*\}/,
    '必须修复 body.resizing xterm -> body.resizing .xterm 拼写',
  );
  assert.doesNotMatch(
    css,
    /body\.resizing\s+xterm\b/,
    '不得残留无点号的 body.resizing xterm 选择器',
  );
  assert.match(
    css,
    /\.resizer-ghost\s*\{[^}]*z-index:\s*var\(--z-drag\);[^}]*will-change:\s*transform;/s,
    '面板拖拽导轨必须启用独立合成层与 --z-drag 层级',
  );
  assert.match(
    css,
    /\.pane-divider-ghost\s*\{[^}]*z-index:\s*var\(--z-drag\);[^}]*will-change:\s*transform;/s,
    '分屏拖拽导轨必须启用独立合成层与 --z-drag 层级',
  );
  assert.doesNotMatch(
    css,
    /body\.resizing\s+#app\s+\*/,
    '禁止使用 body.resizing #app * 全树通配符（会导致数千节点 UpdateLayoutTree 尖峰）',
  );
  assert.match(
    css,
    /body\.resizing\s+#ai-panel[\s\S]*?body\.resizing\s+\.nb-seg-thumb[\s\S]*?transition:\s*none\s*!important;/,
    '拖拽态应对面板与指示器定向抑制过渡',
  );
  assert.match(
    css,
    /\.rp-page\s*\{[^}]*contain:\s*layout\s+style\s+paint;/,
    '右侧页签容器 .rp-page 必须声明 contain: layout style paint',
  );
  assert.match(
    css,
    /\.rp-page:not\(\.active\)\s*\{\s*content-visibility:\s*hidden;\s*\}/,
    '非活动右侧页签必须使用 content-visibility: hidden 跳过布局与绘制',
  );
  assert.match(
    css,
    /#ai-messages\s*\{[^}]*scrollbar-gutter:\s*stable;[^}]*contain:\s*layout\s+style;/,
    '#ai-messages 必须启用 scrollbar-gutter: stable 与 contain: layout style',
  );
  assert.doesNotMatch(
    css,
    /\.ai-msg\s*\{[^}]*content-visibility:\s*auto;/,
    '.ai-msg 不得再使用 content-visibility: auto',
  );
  assert.doesNotMatch(
    css,
    /\.nb-fold[^{}]*\{[^}]*grid-template-rows/,
    '.nb-fold 不得使用 grid-template-rows 布局过渡',
  );
  assert.doesNotMatch(
    css,
    /\.nb-fold[^{}]*\{[^}]*display:\s*grid\s*!important/,
    '.nb-fold 不得使用 display: grid !important 覆盖隐藏态',
  );
  assert.match(
    css,
    /\.nb-fold\s*\{\s*display:\s*block;\s*\}/,
    '.nb-fold 应使用纯合成层块级容器 display: block',
  );
  assert.match(
    css,
    /@keyframes\s+nb-fold-in\s*\{/,
    'animations.css 必须提供 @keyframes nb-fold-in 合成层揭示动画',
  );
});
