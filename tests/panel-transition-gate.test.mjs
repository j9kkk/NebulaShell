// T3 面板开关过渡帧预算闸门与监控 L1/L2 悬停准星合成层化单元测试：
// 1) resize-gate: beginLayoutTransition / endLayoutTransition 维护 body.panel-transitioning（非 body.resizing），
//    与 dragDepth 嵌套共存，仅当两者均归零时冲刷回调并派发 nebula:resize-end；
// 2) glide.js: 在 panel-transitioning 期间延迟量测，待 nebula:resize-end 后单次合帧复算；
// 3) setRightPanel / toggleSidebar: 真实浏览器停靠态严格按 target===panel && propertyName==='width' 收口
//    （忽略子节点 transitionend 冒泡与非 width 属性）、360ms 超时兜底、快速连点取消不漏计数，
//    以及 rp-overlay / prefers-reduced-motion / Node VM 同步零定时器回退；
// 4) monitor/charts.js & right-panel-charts.css & layout-chrome.css: 准星与高亮点纯合成层 translate3d(--hx, --hy, 0)
//    （真实浏览器零 inline left/top 写入、零 left/top CSS transition）及静态契约断言。
// Run: /home/joker/.local/bin/node --experimental-vm-modules --test tests/panel-transition-gate.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createFakeDom, FakeEvent, loadModule } from './helpers/vm-module-loader.mjs';
import * as hostUtil from '../src/shared/host-util.js';

const BASE_TS = 1765451774000;

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function makeScheduler() {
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
      for (const [id, item] of [...timers.entries()]) {
        if (delay === undefined || item.delay === delay) {
          timers.delete(id);
          item.fn();
        }
      }
    },
  };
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

test('resize-gate: beginLayoutTransition / endLayoutTransition 独立维护 body.panel-transitioning 并与 dragDepth 嵌套共存', async () => {
  const dom = createFakeDom();
  const { document } = dom;
  const gate = await loadModule('src/modules/core/resize-gate.js', { globals: dom.globals });

  const events = [];
  const calls = [];
  document.addEventListener('nebula:resize-end', (e) => events.push(e.type));
  gate.onLayoutResizeEnd(() => calls.push('end-listener'));

  // 1) 纯面板过渡态：只挂 body.panel-transitioning，不挂 body.resizing
  gate.beginLayoutTransition();
  assert.equal(gate.isLayoutResizing(), true);
  assert.equal(document.body.classList.contains('panel-transitioning'), true);
  assert.equal(document.body.classList.contains('resizing'), false);

  gate.scheduleAfterResize(() => {
    assert.equal(gate.isLayoutResizing(), false, '收口回调执行时两个门控深度均已归零');
    calls.push('after-1');
  });
  assert.equal(calls.length, 0);
  assert.equal(events.length, 0);

  // 2) 嵌套第 2 层过渡 + 叠加拖拽态 dragDepth
  gate.beginLayoutTransition();
  gate.beginLayoutResize();
  assert.equal(document.body.classList.contains('panel-transitioning'), true);
  assert.equal(document.body.classList.contains('resizing'), true);

  // 内层 endLayoutTransition：transitionDepth 从 2 降为 1，panel-transitioning 仍保留
  gate.endLayoutTransition();
  assert.equal(document.body.classList.contains('panel-transitioning'), true);
  assert.equal(gate.isLayoutResizing(), true);
  assert.equal(calls.length, 0);

  // 外层 endLayoutTransition：移除 panel-transitioning，但因 dragDepth===1 仍不派发收口
  gate.endLayoutTransition();
  assert.equal(document.body.classList.contains('panel-transitioning'), false);
  assert.equal(document.body.classList.contains('resizing'), true);
  assert.equal(gate.isLayoutResizing(), true);
  assert.equal(calls.length, 0);
  assert.equal(events.length, 0);

  // 最终 endLayoutResize：dragDepth 与 transitionDepth 均归零，统一冲刷 1 次
  gate.endLayoutResize();
  assert.equal(document.body.classList.contains('resizing'), false);
  assert.equal(gate.isLayoutResizing(), false);
  assert.deepEqual(calls, ['end-listener', 'after-1']);
  assert.deepEqual(events, ['nebula:resize-end']);

  // 3) 反向交错顺序：先开拖拽再开过渡，拖拽先结束，过渡后结束才统一收口
  calls.length = 0;
  events.length = 0;
  gate.beginLayoutResize();
  gate.beginLayoutTransition();
  gate.scheduleAfterResize(() => calls.push('after-2'));

  gate.endLayoutResize();
  assert.equal(document.body.classList.contains('resizing'), false);
  assert.equal(document.body.classList.contains('panel-transitioning'), true);
  assert.equal(calls.length, 0);
  assert.equal(events.length, 0);

  gate.endLayoutTransition();
  assert.equal(document.body.classList.contains('panel-transitioning'), false);
  assert.equal(gate.isLayoutResizing(), false);
  assert.deepEqual(calls, ['end-listener', 'after-2']);
  assert.deepEqual(events, ['nebula:resize-end']);

  // 4) 手动挂 body.panel-transitioning 类时 isLayoutResizing() 同样识别并在 endLayoutTransition 清理
  document.body.classList.add('panel-transitioning');
  assert.equal(gate.isLayoutResizing(), true);
  gate.endLayoutTransition();
  assert.equal(document.body.classList.contains('panel-transitioning'), false);
  assert.equal(gate.isLayoutResizing(), false);
});

test('glide.js: 在 panel-transitioning 期间延迟 moveTo / sync / ResizeObserver 重测，收口后单次合帧刷新', async () => {
  const dom = createFakeDom();
  const { document } = dom;
  const sched = makeScheduler();
  const observers = [];

  class ResizeObserverStub {
    constructor(cb) { this.cb = cb; this.targets = []; observers.push(this); }
    observe(t) { this.targets.push(t); }
    disconnect() { this.targets = []; }
  }

  let gate = null;
  const glide = await loadModule('src/modules/core/glide.js', {
    onModule: (id, ns) => { if (id === 'src/modules/core/resize-gate.js') gate = ns; },
    globals: {
      ...dom.globals,
      ResizeObserver: ResizeObserverStub,
      requestAnimationFrame: sched.requestAnimationFrame,
      cancelAnimationFrame: sched.cancelAnimationFrame,
    },
  });

  const list = appendEl(document.body, 'div', { id: 'host-list' });
  const row0 = appendEl(list, 'div', { cls: 'host-item active' });
  const row1 = appendEl(list, 'div', { cls: 'host-item' });
  row0.offsetTop = 4;
  row0.offsetHeight = 28;
  row0.offsetParent = list;
  row1.offsetTop = 36;
  row1.offsetHeight = 28;
  row1.offsetParent = list;

  const ctrl = glide.bindGlideHighlight(list, {
    itemSelector: '.host-item',
    activeSelector: '.host-item.active',
  });
  ctrl.moveTo(row0, { instant: true });
  const layer = list.querySelector('.nb-glide-layer');
  assert.ok(layer);
  assert.equal(layer.style.getPropertyValue('--glide-y'), '4px');

  // 进入面板过渡态（无 body.resizing）：多次 RO 与 moveTo 全部挂起不改写滑块坐标
  gate.beginLayoutTransition();
  assert.equal(document.body.classList.contains('panel-transitioning'), true);
  assert.equal(document.body.classList.contains('resizing'), false);

  row1.offsetTop = 44;
  row1.offsetHeight = 32;
  for (let i = 0; i < 6; i++) observers[0].cb([{ target: list }]);
  ctrl.moveTo(row1);
  assert.equal(layer.style.getPropertyValue('--glide-y'), '4px', '面板过渡期间不提前量测或改写 --glide-y');

  // 过渡落定派发 nebula:resize-end -> 调度 1 个 rAF 单次刷新到最终坐标
  gate.endLayoutTransition();
  assert.equal(sched.frames.size, 1, 'nebula:resize-end 后仅调度 1 次合帧 rAF');
  sched.flushFrame();
  assert.equal(layer.style.getPropertyValue('--glide-y'), '44px');
  assert.equal(layer.style.getPropertyValue('--glide-h'), '32px');
});

test('setRightPanel: 停靠态过滤子节点冒泡与非 width 过渡、360ms 兜底、快速连点不漏计数，浮层/减弱动态/VM 同步回退', async () => {
  const dom = createFakeDom();
  const { document, window } = dom;
  const sched = makeScheduler();

  let reducedMotion = false;
  let overlayMode = false;
  window.matchMedia = (q) => ({
    matches: q.includes('prefers-reduced-motion') ? reducedMotion : (q.includes('max-width: 1100px') ? overlayMode : false),
    addEventListener: () => {},
  });

  const panel = appendEl(document.body, 'aside', { id: 'ai-panel', cls: 'hidden', dataset: { tab: 'ai' } });
  panel.getAnimations = () => [];
  appendEl(document.body, 'div', { id: 'ai-resizer', cls: 'hidden' });
  const header = appendEl(panel, 'div', { cls: 'ai-header' });
  const tabsGroup = appendEl(header, 'div', { cls: 'rp-tabs', attrs: { role: 'tablist' } });
  appendEl(tabsGroup, 'button', { cls: 'rp-tab', dataset: { tab: 'ai' }, attrs: { 'aria-selected': 'true' } });
  appendEl(tabsGroup, 'button', { cls: 'rp-tab', dataset: { tab: 'monitor' }, attrs: { 'aria-selected': 'false' } });
  appendEl(panel, 'div', { cls: 'rp-page active', dataset: { page: 'ai' } });
  appendEl(panel, 'div', { cls: 'rp-page', dataset: { page: 'monitor' } });

  let fitCalls = 0;
  let syncCalls = 0;
  const resizeEnds = [];
  document.addEventListener('nebula:resize-end', () => resizeEnds.push('end'));

  let gate = null;
  const rp = await loadModule('src/modules/right-panel.js', {
    onModule: (id, ns) => { if (id === 'src/modules/core/resize-gate.js') gate = ns; },
    stubs: {
      'src/modules/core.js': { $: (sel) => document.querySelector(sel), state: { sessions: new Map(), activeId: null } },
      'src/modules/overlay-manager.js': { closeAllOverlays: () => {}, closeOverlay: () => {}, openOverlay: () => {} },
      'src/modules/commands.js': { refreshCommandStates: () => {} },
      'src/modules/ai.js': { aiStickScroll: () => {}, focusAiInput: () => {} },
      'src/modules/monitor.js': { renderMonitorDrawer: () => {} },
      'src/modules/terminal.js': {
        fitAllVisible: () => { fitCalls += 1; },
        scheduleResizeSync: () => { syncCalls += 1; },
      },
    },
    globals: {
      ...dom.globals,
      window,
      requestAnimationFrame: sched.requestAnimationFrame,
      cancelAnimationFrame: sched.cancelAnimationFrame,
      setTimeout: sched.setTimeout,
      clearTimeout: sched.clearTimeout,
    },
  });

  rp.bindRightPanel();

  // 1) 真实浏览器停靠态打开：t=0 不调用 fitAllVisible，忽略子节点冒泡与非 width 属性
  rp.setRightPanel(true, 'ai');
  assert.equal(fitCalls, 0, 't=0 旧宽度帧不触发无效 fitAllVisible');
  assert.equal(gate.isLayoutResizing(), true);
  assert.equal(document.body.classList.contains('panel-transitioning'), true);
  assert.equal(document.body.classList.contains('resizing'), false);
  assert.equal(sched.timers.size, 1);
  assert.equal([...sched.timers.values()][0].delay, 360);

  // 子节点 .ai-header 冒泡 transitionend（即使 propertyName 碰巧为 width 或 transform）均须忽略
  header.dispatchEvent(new FakeEvent('transitionend', { bubbles: true, propertyName: 'transform' }));
  header.dispatchEvent(new FakeEvent('transitionend', { bubbles: true, propertyName: 'width' }));
  // 面板自身非 width 属性（min-width / visibility）同样忽略
  panel.dispatchEvent(new FakeEvent('transitionend', { bubbles: false, propertyName: 'min-width' }));
  panel.dispatchEvent(new FakeEvent('transitionend', { bubbles: false, propertyName: 'visibility' }));
  assert.equal(fitCalls, 0, '子节点冒泡与非 width 属性不得提前收口');
  assert.equal(gate.isLayoutResizing(), true);

  // 已打开状态下仅切换页签（open === wasOpen）：不中断正在进行的展开过渡
  rp.setRightPanel(true, 'monitor');
  assert.equal(fitCalls, 0);
  assert.equal(gate.isLayoutResizing(), true);

  // 面板自身 width transitionend：精确单次收口并清除 360ms 兜底定时器
  panel.dispatchEvent(new FakeEvent('transitionend', { bubbles: false, propertyName: 'width' }));
  assert.equal(fitCalls, 1, '最终宽度落定后精确执行 1 次 fitAllVisible');
  assert.equal(syncCalls, 1);
  assert.equal(sched.timers.size, 0, 'transitionend 收口后清除 360ms 超时定时器');
  assert.equal(gate.isLayoutResizing(), false);
  assert.equal(document.body.classList.contains('panel-transitioning'), false);
  assert.equal(resizeEnds.length, 1);

  // 2) 360ms 超时兜底（未收到 transitionend 时安全落定，迟到事件不重复执行）
  fitCalls = 0;
  syncCalls = 0;
  resizeEnds.length = 0;
  rp.setRightPanel(false);
  assert.equal(fitCalls, 0);
  assert.equal(gate.isLayoutResizing(), true);
  sched.flushTimers(360);
  assert.equal(fitCalls, 1, '360ms 兜底精确触发 1 次 fitAllVisible');
  assert.equal(syncCalls, 1);
  assert.equal(gate.isLayoutResizing(), false);
  assert.equal(resizeEnds.length, 1);
  panel.dispatchEvent(new FakeEvent('transitionend', { bubbles: false, propertyName: 'width' }));
  assert.equal(fitCalls, 1, '超时落定后迟到的 transitionend 不重复收口');

  // 3) 快速连点开关 5 次：取消旧句柄、零计数泄漏、仅最终落定触发 1 次 fit 与 resize-end
  fitCalls = 0;
  syncCalls = 0;
  resizeEnds.length = 0;
  rp.setRightPanel(true, 'ai');
  rp.setRightPanel(false);
  rp.setRightPanel(true, 'ai');
  rp.setRightPanel(false);
  rp.setRightPanel(true, 'ai');
  assert.equal(sched.timers.size, 1, '快速连点旧超时器全部清理，仅保留最新 1 个');
  assert.equal(fitCalls, 0, '连点中途不执行无效 fitAllVisible');
  assert.equal(resizeEnds.length, 0, '连点中途不提前误派发 nebula:resize-end');
  assert.equal(gate.isLayoutResizing(), true);

  panel.dispatchEvent(new FakeEvent('transitionend', { bubbles: false, propertyName: 'width' }));
  assert.equal(gate.isLayoutResizing(), false, '快速连点收口后 transitionDepth 精确归零无泄漏');
  assert.equal(document.body.classList.contains('panel-transitioning'), false);
  assert.equal(fitCalls, 1);
  assert.equal(resizeEnds.length, 1);

  // 4) rp-overlay 浮层模式：开关不进过渡闸门、不排定时器、不触发终端 fit
  fitCalls = 0;
  document.body.classList.add('rp-overlay');
  rp.setRightPanel(false);
  rp.setRightPanel(true, 'ai');
  assert.equal(gate.isLayoutResizing(), false);
  assert.equal(sched.timers.size, 0);
  assert.equal(fitCalls, 0);
  document.body.classList.remove('rp-overlay');

  // 5) prefers-reduced-motion: reduce 同步回退（零定时器残留）
  reducedMotion = true;
  fitCalls = 0;
  syncCalls = 0;
  rp.setRightPanel(false);
  assert.equal(fitCalls, 1, '减弱动态模式下同步执行 fitAllVisible');
  assert.equal(syncCalls, 1);
  assert.equal(sched.timers.size, 0);
  assert.equal(gate.isLayoutResizing(), false);

  // 6) Node VM（无 getAnimations）同步回退（零定时器残留）
  reducedMotion = false;
  delete panel.getAnimations;
  fitCalls = 0;
  syncCalls = 0;
  rp.setRightPanel(true, 'ai');
  assert.equal(fitCalls, 1, '无 getAnimations 的 VM 环境同步执行 fitAllVisible');
  assert.equal(syncCalls, 1);
  assert.equal(sched.timers.size, 0);
  assert.equal(gate.isLayoutResizing(), false);
});

test('toggleSidebar: 真实浏览器模式过滤 .side-panel 冒泡、360ms 兜底、快速连点保宽且不漏计数，减弱动态/VM 同步回退', async () => {
  const dom = createFakeDom({ innerWidth: 1440, innerHeight: 900 });
  const { document, window } = dom;
  const sched = makeScheduler();

  let reducedMotion = false;
  window.matchMedia = (q) => ({
    matches: q.includes('prefers-reduced-motion') ? reducedMotion : false,
    addEventListener: () => {},
  });

  const sidebar = appendEl(document.body, 'aside', { id: 'sidebar' });
  sidebar.getAnimations = () => [];
  let currentSidebarRectWidth = 288;
  sidebar.getBoundingClientRect = () => ({ left: 0, top: 0, right: currentSidebarRectWidth, bottom: 900, width: currentSidebarRectWidth, height: 900 });
  const rail = appendEl(sidebar, 'div', { cls: 'side-rail' });
  appendEl(rail, 'button', { id: 'rail-hosts', attrs: { 'aria-expanded': 'true' } });
  const sidePanel = appendEl(sidebar, 'div', { cls: 'side-panel' });
  appendEl(document.body, 'div', { id: 'sidebar-resizer' });

  let fitCalls = 0;
  let syncCalls = 0;
  const resizeEnds = [];
  document.addEventListener('nebula:resize-end', () => resizeEnds.push('end'));

  let gate = null;
  const resizers = await loadModule('src/modules/entry/resizers.js', {
    onModule: (id, ns) => { if (id === 'src/modules/core/resize-gate.js') gate = ns; },
    stubs: {
      'src/modules/core.js': { $: (sel) => document.querySelector(sel), hasOpenModal: () => false },
      'src/modules/overlay-manager.js': { closeAllOverlays: () => {} },
      'src/modules/commands.js': { refreshCommandStates: () => {} },
      'src/modules/terminal.js': {
        fitAllVisible: () => { fitCalls += 1; },
        scheduleResizeSync: () => { syncCalls += 1; },
        scheduleWorkspaceLayout: () => {},
      },
      'src/modules/rail-cards.js': { closeRailCard: () => {}, refreshRailState: () => {} },
    },
    globals: {
      ...dom.globals,
      window,
      requestAnimationFrame: sched.requestAnimationFrame,
      cancelAnimationFrame: sched.cancelAnimationFrame,
      setTimeout: sched.setTimeout,
      clearTimeout: sched.clearTimeout,
    },
  });

  // 1) 收起侧栏：忽略 .side-panel 子节点冒泡与 max-width，仅按 sidebar 自身 width transitionend 收口
  resizers.toggleSidebar();
  assert.equal(sidebar.classList.contains('collapsed'), true);
  assert.equal(sidePanel.inert, true);
  assert.equal(fitCalls, 0);
  assert.equal(gate.isLayoutResizing(), true);
  assert.equal(document.body.classList.contains('panel-transitioning'), true);

  sidePanel.dispatchEvent(new FakeEvent('transitionend', { bubbles: true, propertyName: 'opacity' }));
  sidePanel.dispatchEvent(new FakeEvent('transitionend', { bubbles: true, propertyName: 'width' }));
  sidebar.dispatchEvent(new FakeEvent('transitionend', { bubbles: false, propertyName: 'max-width' }));
  assert.equal(fitCalls, 0, '.side-panel 冒泡与非 width 过渡不得提前收口');

  sidebar.dispatchEvent(new FakeEvent('transitionend', { bubbles: false, propertyName: 'width' }));
  assert.equal(fitCalls, 1);
  assert.equal(syncCalls, 1);
  assert.equal(sched.timers.size, 0);
  assert.equal(gate.isLayoutResizing(), false);
  assert.equal(resizeEnds.length, 1);

  // 2) 展开侧栏走 360ms 超时兜底
  fitCalls = 0;
  resizeEnds.length = 0;
  resizers.toggleSidebar();
  assert.equal(sidebar.classList.contains('collapsed'), false);
  assert.equal(sidebar.style.width, '288px');
  assert.equal(fitCalls, 0);
  sched.flushTimers(360);
  assert.equal(fitCalls, 1);
  assert.equal(gate.isLayoutResizing(), false);
  assert.equal(resizeEnds.length, 1);

  // 3) 快速连点收起/展开（中途 getBoundingClientRect 为过渡态半宽 150px）：不丢失展开宽度 288px 且零计数泄漏
  fitCalls = 0;
  resizeEnds.length = 0;
  currentSidebarRectWidth = 288;
  resizers.toggleSidebar(); // 收起（记录 288）
  currentSidebarRectWidth = 150;
  resizers.toggleSidebar(); // 半途重展开（写回 288px）
  resizers.toggleSidebar(); // 半途再收起（不应被 150px 污染）
  resizers.toggleSidebar(); // 半途再展开（仍恢复 288px）
  assert.equal(sidebar.style.width, '288px', '快速连点中途半宽不污染展开目标宽度');
  assert.equal(sched.timers.size, 1);
  assert.equal(fitCalls, 0);
  assert.equal(resizeEnds.length, 0);

  sidebar.dispatchEvent(new FakeEvent('transitionend', { bubbles: false, propertyName: 'width' }));
  assert.equal(gate.isLayoutResizing(), false, '连点落定后 transitionDepth 归零无泄漏');
  assert.equal(fitCalls, 1);
  assert.equal(resizeEnds.length, 1);

  // 4) 减弱动态与 VM 同步回退
  reducedMotion = true;
  fitCalls = 0;
  resizers.toggleSidebar();
  assert.equal(fitCalls, 1);
  assert.equal(sched.timers.size, 0);

  reducedMotion = false;
  delete sidebar.getAnimations;
  fitCalls = 0;
  resizers.toggleSidebar();
  assert.equal(fitCalls, 1);
  assert.equal(sched.timers.size, 0);
});

test('monitor/charts.js: 真实浏览器 DOM 下 L1/L2 准星与圆点仅写 --hx/--hy 驱动 translate3d（零 inline left/top 写入）', async () => {
  const dom = createFakeDom();
  const { document } = dom;
  const sched = makeScheduler();

  const makeBrowserEl = (id, tag = 'div') => {
    const el = appendEl(document.body, tag, { id });
    el.offsetWidth = 72;
    el.offsetHeight = 32;
    el.getAnimations = () => [];
    el.getBoundingClientRect = () => ({ left: 100, top: 200, width: 260, height: 64, right: 360, bottom: 264 });
    return el;
  };
  const byId = Object.fromEntries([
    'rp-mon-grid',
    'rp-mon-cpu-wrap', 'rp-mon-cpu-cross', 'rp-mon-cpu-hdot', 'rp-mon-cpu-tt',
    'rp-mon-mem-wrap', 'rp-mon-mem-cross', 'rp-mon-mem-hdot', 'rp-mon-mem-tt',
    'rp-mon-net-wrap', 'rp-mon-net-cross', 'rp-mon-net-hdot-rx', 'rp-mon-net-hdot-tx', 'rp-mon-net-tt',
  ].map((id) => [id, makeBrowserEl(id)]));

  const charts = await loadModule('src/modules/monitor/charts.js', {
    stubs: {
      'src/modules/core.js': {
        $: (sel) => document.querySelector(sel),
        state: { sessions: new Map(), metrics: new Map(), metricHistory: new Map() },
      },
      'src/shared/host-util.js': hostUtil,
    },
    globals: {
      ...dom.globals,
      requestAnimationFrame: sched.requestAnimationFrame,
      cancelAnimationFrame: sched.cancelAnimationFrame,
    },
  });

  // 1) L2 双系列网络图：验证准星与 rx/tx 双圆点仅写 --hx / --hy（像素坐标），不写 inline left/top
  charts.bindChartHover();
  charts.syncChartHostKey('host-1|1h');
  charts.seriesSnapshots.set('net', {
    count: 3,
    ts: [BASE_TS - 6000, BASE_TS - 3000, BASE_TS],
    rx: [1024, 2048, 4096],
    tx: [512, 1024, 2048],
    rxCoords: [[8, 48], [130, 32], [252, 16]],
    txCoords: [[8, 56], [130, 40], [252, 24]],
  });

  byId['rp-mon-net-wrap'].dispatchEvent({ type: 'pointerenter', clientX: 230 });
  assert.equal(byId['rp-mon-net-cross'].style.getPropertyValue('--hx'), '130.00px');
  assert.equal(byId['rp-mon-net-cross'].style.getPropertyValue('--hy'), '0px');
  assert.equal(byId['rp-mon-net-cross'].style.left || '', '', '真实浏览器准星不得写 inline style.left');

  assert.equal(byId['rp-mon-net-hdot-rx'].style.getPropertyValue('--hx'), '130.00px');
  assert.equal(byId['rp-mon-net-hdot-rx'].style.getPropertyValue('--hy'), '32.00px');
  assert.equal(byId['rp-mon-net-hdot-rx'].style.left || '', '', '真实浏览器 rx 圆点不得写 inline style.left');
  assert.equal(byId['rp-mon-net-hdot-rx'].style.top || '', '', '真实浏览器 rx 圆点不得写 inline style.top');

  assert.equal(byId['rp-mon-net-hdot-tx'].style.getPropertyValue('--hx'), '130.00px');
  assert.equal(byId['rp-mon-net-hdot-tx'].style.getPropertyValue('--hy'), '40.00px');
  assert.equal(byId['rp-mon-net-hdot-tx'].style.left || '', '', '真实浏览器 tx 圆点不得写 inline style.left');
  assert.equal(byId['rp-mon-net-hdot-tx'].style.top || '', '', '真实浏览器 tx 圆点不得写 inline style.top');

  // 2) L1 迷你双系列网络图：同样仅写 --hx / --hy，不写 inline left/top
  charts.bindL1WaveHover();
  const l1Wrap = appendEl(byId['rp-mon-grid'], 'div', {
    cls: 'mon-mini-chart-wrap',
    dataset: { chartId: 'h1:net', hasData: 'true' },
  });
  l1Wrap.getBoundingClientRect = () => ({ left: 0, top: 0, width: 260, height: 24, right: 260, bottom: 24 });
  const l1Cross = appendEl(l1Wrap, 'div', { cls: 'mon-mini-crosshair' });
  const l1DotMain = appendEl(l1Wrap, 'span', { cls: 'mon-mini-hdot is-rx', attrs: { 'data-role': 'hdot-main' }, dataset: { visible: 'false' } });
  const l1DotTx = appendEl(l1Wrap, 'span', { cls: 'mon-mini-hdot is-tx', attrs: { 'data-role': 'hdot-tx' }, dataset: { visible: 'false' } });
  const l1Tt = appendEl(l1Wrap, 'div', { cls: 'mon-mini-tt' });
  l1Tt.offsetWidth = 64;
  for (const el of [l1Cross, l1DotMain, l1DotTx]) el.getAnimations = () => [];

  charts.registerL1HoverSnapshot('h1:net', {
    metricKey: 'net',
    W: 260,
    H: 24,
    pts: [{ x: 10, y: 18, v: 1024, ts: BASE_TS - 3000 }, { x: 130, y: 12, v: 2048, ts: BASE_TS }],
    txPts: [{ x: 10, y: 20, v: 512, ts: BASE_TS - 3000 }, { x: 130, y: 16, v: 1024, ts: BASE_TS }],
  });

  byId['rp-mon-grid'].dispatchEvent({ type: 'pointermove', clientX: 130, target: l1Wrap });
  sched.flushFrame();
  assert.equal(l1Cross.style.getPropertyValue('--hx'), '130.0px');
  assert.equal(l1Cross.style.left || '', '', 'L1 准星不得写 inline style.left');
  assert.equal(l1DotMain.style.getPropertyValue('--hx'), '130.0px');
  assert.equal(l1DotMain.style.getPropertyValue('--hy'), '12.0px');
  assert.equal(l1DotMain.style.left || '', '');
  assert.equal(l1DotMain.style.top || '', '');
  assert.equal(l1DotTx.style.getPropertyValue('--hx'), '130.0px');
  assert.equal(l1DotTx.style.getPropertyValue('--hy'), '16.0px');
  assert.equal(l1DotTx.style.left || '', '');
  assert.equal(l1DotTx.style.top || '', '');
});

test('CSS 静态契约：layout-chrome 面板过渡隔离无光标/面板动画误杀，right-panel-charts 准星圆点纯合成层且清理死样式', async () => {
  const [rawChrome, rawCharts] = await Promise.all([
    readFile(new URL('../src/styles/layout-chrome.css', import.meta.url), 'utf8'),
    readFile(new URL('../src/styles/right-panel-charts.css', import.meta.url), 'utf8'),
  ]);
  const chromeCss = stripCssComments(rawChrome);
  const chartsCss = stripCssComments(rawCharts);

  // 1) layout-chrome.css: body.panel-transitioning 布局隔离与指示器冻结，严禁改 cursor 或禁掉面板自身过渡
  assert.match(
    chromeCss,
    /body\.panel-transitioning\s+#sidebar,\s*body\.panel-transitioning\s+#main,\s*body\.panel-transitioning\s+#ai-panel\s*\{\s*contain:\s*layout\s+style;\s*\}/,
  );
  assert.match(
    chromeCss,
    /body\.panel-transitioning\s+#tabs::before,\s*body\.panel-transitioning\s+\.nb-seg-thumb,\s*body\.panel-transitioning\s+\.nb-glide-layer\s*\{\s*transition:\s*none\s*!important;\s*\}/,
  );
  for (const m of chromeCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const sel = m[1].trim();
    const body = m[2];
    if (!sel.includes('body.panel-transitioning')) continue;
    assert.doesNotMatch(body, /\bcursor\s*:/, `body.panel-transitioning 严禁修改 cursor: ${sel}`);
    if (/(?:#sidebar|#ai-panel|\.side-panel|\.ai-header)\b/.test(sel)) {
      assert.doesNotMatch(body, /\btransition\s*:\s*none\b/, `body.panel-transitioning 严禁冻结面板或子头部自身过渡: ${sel}`);
    }
  }

  // 2) right-panel-charts.css: 4 个悬停指示器统一为 left:0; top:0 + translate3d(var(--hx, 0px), var(--hy, 0px), 0)
  for (const sel of ['\\.rp-mon-crosshair', '\\.rp-mon-hover-dot', '\\.mon-mini-crosshair', '\\.mon-mini-hdot']) {
    const blockRe = new RegExp(`(?:^|\\})\\s*${sel}\\s*\\{([^}]*)\\}`);
    const match = blockRe.exec(chartsCss);
    assert.ok(match, `缺少基础选择器块 ${sel}`);
    assert.match(match[1], /\bleft:\s*0\b/, `${sel} 必须固定 left: 0`);
    assert.match(match[1], /\btop:\s*0\b/, `${sel} 必须固定 top: 0`);
    assert.match(match[1], /translate3d\(\s*var\(--hx,\s*0px\),\s*var\(--hy,\s*0px\),\s*0\)/, `${sel} 必须走 translate3d(--hx, --hy, 0)`);
  }

  // 圆点保留 translate(-50%, -50%) 居中与 scale(0.6 -> 1)；准星保留 translateX(-0.5px) 像素对齐
  assert.match(chartsCss, /\.rp-mon-crosshair\s*\{[^}]*translateX\(-0\.5px\)/);
  assert.match(chartsCss, /\.mon-mini-crosshair\s*\{[^}]*translateX\(-0\.5px\)/);
  assert.match(chartsCss, /\.rp-mon-hover-dot\s*\{[^}]*translate\(-50%,\s*-50%\)\s+scale\(0\.6\)/);
  assert.match(chartsCss, /\.mon-mini-hdot\s*\{[^}]*translate\(-50%,\s*-50%\)\s+scale\(0\.6\)/);

  // 3) 4 个悬停指示器在任何状态下均不得对 left / top 做 transition
  for (const m of chartsCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const sel = m[1];
    const body = m[2];
    if (!/\.(?:rp-mon-crosshair|rp-mon-hover-dot|mon-mini-crosshair|mon-mini-hdot)\b/.test(sel)) continue;
    for (const tm of body.matchAll(/\btransition\s*:\s*([^;]+)/g)) {
      assert.doesNotMatch(tm[1], /\b(?:left|top)\b/, `${sel.trim()} 的 transition 不得包含 left/top: ${tm[1]}`);
    }
  }

  // 4) 清理 [data-closing="true"] 死样式并保留 details[open] 箭头旋转
  assert.equal(chartsCss.includes('data-closing'), false, 'right-panel-charts.css 应已清理 [data-closing="true"] 死样式');
  assert.match(chartsCss, /\.diag-details\[open\]\s+\.diag-chev\s*\{\s*transform:\s*rotate\(180deg\);\s*\}/);
});
