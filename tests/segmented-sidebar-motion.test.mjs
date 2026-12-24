// Wave C1 (C2) 分段控件滑动拇指与侧栏收起文案动效单元测试：
// 覆盖 .rp-mon-sort-group / .rp-mon-range-group (L1 & L2) / .rp-tabs 的单滑块同步、0 宽隐藏与 ResizeObserver 联动，
// 以及 toggleSidebar / syncSidebarToggle 对 .side-panel.inert 的焦点隔离同步。
// Run: /home/joker/.local/bin/node --experimental-vm-modules --test tests/segmented-sidebar-motion.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createFakeDom, loadModule } from './helpers/vm-module-loader.mjs';
import * as hostUtil from '../src/shared/host-util.js';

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

function setBox(el, left, width, parent = null) {
  el.offsetLeft = left;
  el.offsetWidth = width;
  if (parent) el.offsetParent = parent;
  el._rect = { left, top: 0, right: left + width, bottom: 24, width, height: 24 };
}

function makeRafAndRo(dom) {
  const rafQueue = [];
  let rafSeq = 0;
  const resizeObservers = [];
  const globals = {
    ...dom.globals,
    requestAnimationFrame: (fn) => {
      const id = ++rafSeq;
      rafQueue.push({ id, fn });
      return id;
    },
    cancelAnimationFrame: (id) => {
      const idx = rafQueue.findIndex((x) => x.id === id);
      if (idx >= 0) rafQueue.splice(idx, 1);
    },
    ResizeObserver: class {
      constructor(cb) { this.cb = cb; this.targets = []; resizeObservers.push(this); }
      observe(target) { this.targets.push(target); }
      disconnect() { this.targets = []; }
    },
  };
  const flushRaf = () => {
    const batch = rafQueue.splice(0);
    for (const item of batch) item.fn();
  };
  const triggerResize = (target) => {
    for (const ro of resizeObservers) {
      if (!target || ro.targets.includes(target)) ro.cb([{ target }]);
    }
  };
  return { globals, flushRaf, resizeObservers, triggerResize };
}

function makeMonitorDom(document) {
  const page = appendEl(document.body, 'div', { id: 'rp-monitor', cls: 'rp-page active' });
  const l1 = appendEl(page, 'div', { id: 'rp-mon-l1', cls: 'rp-mon-l1' });
  appendEl(l1, 'div', { id: 'rp-mon-summary' });
  const sortGroup = appendEl(l1, 'div', { cls: 'rp-mon-sort-group', attrs: { role: 'group' } });
  const sortCur = appendEl(sortGroup, 'button', {
    id: 'rp-mon-sort-current',
    cls: 'rp-mon-sort-btn',
    dataset: { monSort: 'current-first' },
    attrs: { 'aria-pressed': 'true' },
    text: '当前置顶',
  });
  const sortErr = appendEl(sortGroup, 'button', {
    id: 'rp-mon-sort-error',
    cls: 'rp-mon-sort-btn',
    dataset: { monSort: 'error-first' },
    attrs: { 'aria-pressed': 'false' },
    text: '异常优先',
  });
  setBox(sortCur, 2, 56, sortGroup);
  setBox(sortErr, 60, 56, sortGroup);

  const l1Range = appendEl(l1, 'div', { id: 'rp-mon-l1-range', cls: 'rp-mon-range-group', attrs: { role: 'group' } });
  const l1Btns = {
    '1h': appendEl(l1Range, 'button', { cls: 'rp-mon-range-btn', dataset: { monRange: '1h' }, attrs: { 'aria-pressed': 'true' }, text: '1h' }),
    '12h': appendEl(l1Range, 'button', { cls: 'rp-mon-range-btn', dataset: { monRange: '12h' }, attrs: { 'aria-pressed': 'false' }, text: '12h' }),
    '1d': appendEl(l1Range, 'button', { cls: 'rp-mon-range-btn', dataset: { monRange: '1d' }, attrs: { 'aria-pressed': 'false' }, text: '1d' }),
  };
  setBox(l1Btns['1h'], 2, 24, l1Range);
  setBox(l1Btns['12h'], 28, 30, l1Range);
  setBox(l1Btns['1d'], 60, 24, l1Range);
  appendEl(l1, 'span', { id: 'rp-mon-l1-window-meta' });
  appendEl(l1, 'div', { id: 'rp-mon-grid' });

  const l2 = appendEl(page, 'div', { id: 'rp-mon-l2', cls: 'rp-mon-l2 hidden' });
  const l2RangeBar = appendEl(l2, 'div', { id: 'rp-mon-l2-range-bar' });
  const l2Range = appendEl(l2RangeBar, 'div', { id: 'rp-mon-l2-range', cls: 'rp-mon-range-group', attrs: { role: 'group' } });
  const l2Btns = {
    '1h': appendEl(l2Range, 'button', { cls: 'rp-mon-range-btn', dataset: { monRange: '1h' }, attrs: { 'aria-pressed': 'true' }, text: '1h' }),
    '12h': appendEl(l2Range, 'button', { cls: 'rp-mon-range-btn', dataset: { monRange: '12h' }, attrs: { 'aria-pressed': 'false' }, text: '12h' }),
    '1d': appendEl(l2Range, 'button', { cls: 'rp-mon-range-btn', dataset: { monRange: '1d' }, attrs: { 'aria-pressed': 'false' }, text: '1d' }),
  };
  // 初始 L2 隐藏（0 宽）
  setBox(l2Btns['1h'], 0, 0, l2Range);
  setBox(l2Btns['12h'], 0, 0, l2Range);
  setBox(l2Btns['1d'], 0, 0, l2Range);
  for (const id of ['rp-mon-l2-window-meta', 'rp-mon-l2-bar', 'rp-mon-hero', 'rp-mon-empty', 'rp-mon-cards', 'rp-mon-unsupported', 'rp-diag-card']) {
    appendEl(l2, 'div', { id });
  }

  return { sortGroup, sortCur, sortErr, l1Range, l1Btns, l2Range, l2Btns };
}

test('monitor L1/L2 分段控件: 单非 button 滑块、切换同步、0 宽隐藏与 ResizeObserver 复算', async () => {
  const dom = createFakeDom();
  const { document } = dom;
  const { globals, flushRaf, triggerResize } = makeRafAndRo(dom);
  const refs = makeMonitorDom(document);

  const state = {
    monitorSort: 'current-first',
    monitorRange: '1h',
    monitorQuery: '',
    monitorManualExpanded: false,
    sessions: new Map(),
    metrics: new Map(),
    metricHistory: new Map(),
  };
  const coreStub = { $: (sel) => document.querySelector(sel), state };
  const overlayStub = { openOverlay: () => {}, closeOverlay: () => {}, isOverlayOpen: () => false };
  const iconsStub = { icon: () => '<svg></svg>' };

  const cards = await loadModule('src/modules/monitor/cards.js', {
    stubs: {
      'src/modules/core.js': coreStub,
      'src/modules/overlay-manager.js': overlayStub,
      'src/shared/icons.js': iconsStub,
      'src/shared/host-util.js': hostUtil,
    },
    globals,
  });
  const l2 = await loadModule('src/modules/monitor/l2.js', {
    stubs: {
      'src/modules/core.js': coreStub,
      'src/modules/overlay-manager.js': overlayStub,
      'src/shared/icons.js': iconsStub,
      'src/shared/host-util.js': hostUtil,
    },
    globals,
  });

  const sampleHosts = [
    { hostKey: 'h1', name: 'web-1', addr: '10.0.0.1:22', shortAddr: '10.0.0.1', status: 'connected', supported: true, isCurrent: true, sessionCount: 1, metrics: { cpuPct: 22, memPct: 40, diskPct: 50, latencyMs: 12 }, hist: { cpu: [], mem: [], rx: [], tx: [], ts: [] } },
    { hostKey: 'h2', name: 'web-2', addr: '10.0.0.2:22', shortAddr: '10.0.0.2', status: 'connected', supported: true, isCurrent: false, sessionCount: 1, metrics: { cpuPct: 75, memPct: 50, diskPct: 40, latencyMs: 20 }, hist: { cpu: [], mem: [], rx: [], tx: [], ts: [] } },
  ];

  // 1) L1 初始渲染：.rp-mon-sort-group 与 #rp-mon-l1-range 各创建唯一非 button aria-hidden 滑块
  cards.renderL1(sampleHosts);

  const sortThumbs = refs.sortGroup.querySelectorAll('.nb-seg-thumb');
  assert.equal(sortThumbs.length, 1);
  assert.equal(sortThumbs[0].tagName, 'SPAN');
  assert.equal(sortThumbs[0].getAttribute('aria-hidden'), 'true');
  assert.equal(refs.sortGroup.querySelectorAll('button').length, 2, '滑块不得污染 button 数量');
  assert.equal(refs.sortGroup.classList.contains('nb-seg-group'), true);
  assert.equal(sortThumbs[0].style.getPropertyValue('--seg-x'), '2px');
  assert.equal(sortThumbs[0].style.getPropertyValue('--seg-w'), '56px');
  assert.equal(sortThumbs[0].style.getPropertyValue('--seg-o'), '1');

  const l1Thumbs = refs.l1Range.querySelectorAll('.nb-seg-thumb');
  assert.equal(l1Thumbs.length, 1);
  assert.equal(l1Thumbs[0].tagName, 'SPAN');
  assert.equal(l1Thumbs[0].getAttribute('aria-hidden'), 'true');
  assert.equal(refs.l1Range.querySelectorAll('button').length, 3);
  assert.equal(l1Thumbs[0].style.getPropertyValue('--seg-x'), '2px');
  assert.equal(l1Thumbs[0].style.getPropertyValue('--seg-w'), '24px');
  assert.equal(l1Thumbs[0].style.getPropertyValue('--seg-o'), '1');

  // L2 此时隐藏（0 宽）：滑块隐藏且无 data-seg="ready"
  const l2Thumbs = refs.l2Range.querySelectorAll('.nb-seg-thumb');
  assert.equal(l2Thumbs.length, 1);
  assert.equal(l2Thumbs[0].style.getPropertyValue('--seg-o'), '0');
  assert.equal(refs.l2Range.getAttribute('data-seg'), null);

  flushRaf();
  assert.equal(refs.sortGroup.getAttribute('data-seg'), 'ready');
  assert.equal(refs.l1Range.getAttribute('data-seg'), 'ready');
  assert.equal(refs.l2Range.getAttribute('data-seg'), null);

  // 2) 切换排序与 L1 时间范围：滑块数量保持 1，坐标实时更新
  state.monitorSort = 'error-first';
  state.monitorRange = '12h';
  cards.renderL1(sampleHosts);
  assert.equal(refs.sortGroup.querySelectorAll('.nb-seg-thumb').length, 1);
  assert.equal(sortThumbs[0].style.getPropertyValue('--seg-x'), '60px');
  assert.equal(sortThumbs[0].style.getPropertyValue('--seg-w'), '56px');
  assert.equal(refs.l1Range.querySelectorAll('.nb-seg-thumb').length, 1);
  assert.equal(l1Thumbs[0].style.getPropertyValue('--seg-x'), '28px');
  assert.equal(l1Thumbs[0].style.getPropertyValue('--seg-w'), '30px');

  // 3) 切到 L2（L1 变 0 宽，L2 显形有真实宽度）：L2 滑块立即落位，L1 隐藏
  setBox(refs.l1Btns['1h'], 0, 0, refs.l1Range);
  setBox(refs.l1Btns['12h'], 0, 0, refs.l1Range);
  setBox(refs.l1Btns['1d'], 0, 0, refs.l1Range);
  setBox(refs.l2Btns['1h'], 2, 24, refs.l2Range);
  setBox(refs.l2Btns['12h'], 28, 32, refs.l2Range);
  setBox(refs.l2Btns['1d'], 62, 26, refs.l2Range);

  l2.renderL2(sampleHosts, sampleHosts[0]);
  assert.equal(refs.l2Range.querySelectorAll('.nb-seg-thumb').length, 1);
  assert.equal(l2Thumbs[0].style.getPropertyValue('--seg-x'), '28px');
  assert.equal(l2Thumbs[0].style.getPropertyValue('--seg-w'), '32px');
  assert.equal(l2Thumbs[0].style.getPropertyValue('--seg-o'), '1');
  assert.equal(l1Thumbs[0].style.getPropertyValue('--seg-o'), '0');
  assert.equal(refs.l1Range.getAttribute('data-seg'), null);

  flushRaf();
  assert.equal(refs.l2Range.getAttribute('data-seg'), 'ready');

  // 4) L2 切换范围到 1d + ResizeObserver 宽度重算
  state.monitorRange = '1d';
  l2.syncRangeButtons();
  assert.equal(l2Thumbs[0].style.getPropertyValue('--seg-x'), '62px');
  assert.equal(l2Thumbs[0].style.getPropertyValue('--seg-w'), '26px');

  setBox(refs.l2Btns['1d'], 54, 22, refs.l2Range);
  triggerResize(refs.l2Range);
  assert.equal(l2Thumbs[0].style.getPropertyValue('--seg-x'), '54px');
  assert.equal(l2Thumbs[0].style.getPropertyValue('--seg-w'), '22px');
});

test('right-panel .rp-tabs: 隐转显落位、页签切换、0 宽安全、ResizeObserver(<210px) 与 transitionend 复算', async () => {
  const dom = createFakeDom();
  const { document } = dom;
  const { globals, flushRaf, triggerResize } = makeRafAndRo(dom);

  const panel = appendEl(document.body, 'aside', { id: 'ai-panel', cls: 'hidden', dataset: { tab: 'ai' } });
  appendEl(document.body, 'div', { id: 'ai-resizer', cls: 'hidden' });
  const header = appendEl(panel, 'div', { cls: 'ai-header' });
  const tabsGroup = appendEl(header, 'div', { cls: 'rp-tabs', attrs: { role: 'tablist' } });
  const tabAi = appendEl(tabsGroup, 'button', {
    id: 'rp-tab-ai',
    cls: 'rp-tab',
    dataset: { tab: 'ai' },
    attrs: { role: 'tab', 'aria-selected': 'true' },
    text: 'AI 助手',
  });
  const tabMon = appendEl(tabsGroup, 'button', {
    id: 'rp-tab-monitor',
    cls: 'rp-tab',
    dataset: { tab: 'monitor' },
    attrs: { role: 'tab', 'aria-selected': 'false' },
    text: '监控',
  });
  appendEl(header, 'button', { id: 'rp-close' });
  appendEl(panel, 'div', { id: 'rp-ai', cls: 'rp-page active', dataset: { page: 'ai' } });
  appendEl(panel, 'div', { id: 'rp-monitor', cls: 'rp-page', dataset: { page: 'monitor' } });

  // 即使隐藏状态下按钮可能保留自然测量宽，bindRightPanel 也不得在 .hidden 态提前暴露滑块
  setBox(tabAi, 0, 74, tabsGroup);
  setBox(tabMon, 77, 56, tabsGroup);

  const rp = await loadModule('src/modules/right-panel.js', {
    stubs: {
      'src/modules/core.js': { $: (sel) => document.querySelector(sel), state: { sessions: new Map(), activeId: null } },
      'src/modules/overlay-manager.js': { closeAllOverlays: () => {}, closeOverlay: () => {}, openOverlay: () => {} },
      'src/modules/commands.js': { refreshCommandStates: () => {} },
      'src/modules/ai.js': { aiStickScroll: () => {}, focusAiInput: () => {} },
      'src/modules/monitor.js': { renderMonitorDrawer: () => {} },
      'src/modules/terminal.js': { fitAllVisible: () => {}, scheduleResizeSync: () => {} },
    },
    globals,
  });

  rp.bindRightPanel();
  const thumbs = tabsGroup.querySelectorAll('.nb-seg-thumb');
  assert.equal(thumbs.length, 1);
  assert.equal(thumbs[0].tagName, 'SPAN');
  assert.equal(thumbs[0].getAttribute('aria-hidden'), 'true');
  assert.equal(tabsGroup.querySelectorAll('button').length, 2, '滑块不得污染 .rp-tabs button 数量');
  assert.equal(thumbs[0].style.getPropertyValue('--seg-o'), '0', '面板隐藏时滑块必须隐藏');
  assert.equal(tabsGroup.getAttribute('data-seg'), null);

  // 1) 面板由隐转显：滑块落位至 AI 页签并在 rAF 后标记 ready
  rp.setRightPanel(true, 'ai');
  assert.equal(panel.classList.contains('hidden'), false);
  assert.equal(thumbs[0].style.getPropertyValue('--seg-x'), '0px');
  assert.equal(thumbs[0].style.getPropertyValue('--seg-w'), '74px');
  assert.equal(thumbs[0].style.getPropertyValue('--seg-o'), '1');
  assert.equal(tabsGroup.getAttribute('data-seg'), null, '首帧落位前不挂 ready 防止飞入');
  flushRaf();
  assert.equal(tabsGroup.getAttribute('data-seg'), 'ready');

  // 2) 切换到监控页签：坐标滑到 tabMon，仍只有 1 个滑块
  rp.setRightPanel(true, 'monitor');
  assert.equal(tabsGroup.querySelectorAll('.nb-seg-thumb').length, 1);
  assert.equal(tabMon.getAttribute('aria-selected'), 'true');
  assert.equal(thumbs[0].style.getPropertyValue('--seg-x'), '77px');
  assert.equal(thumbs[0].style.getPropertyValue('--seg-w'), '56px');
  assert.equal(thumbs[0].style.getPropertyValue('--seg-o'), '1');

  // 3) 窄宽断点 (<210px 纯图标模式) 触发 ResizeObserver：滑块自动贴合图标按钮宽度
  setBox(tabAi, 0, 29, tabsGroup);
  setBox(tabMon, 32, 29, tabsGroup);
  triggerResize(tabsGroup);
  assert.equal(thumbs[0].style.getPropertyValue('--seg-x'), '32px');
  assert.equal(thumbs[0].style.getPropertyValue('--seg-w'), '29px');

  // 4) 容器宽度暂时 0px（如隐藏动画/不可见态）安全隐去，再次恢复尺寸后重新显形
  setBox(tabMon, 0, 0, tabsGroup);
  triggerResize(tabsGroup);
  assert.equal(thumbs[0].style.getPropertyValue('--seg-o'), '0');
  assert.equal(tabsGroup.getAttribute('data-seg'), null);

  setBox(tabAi, 0, 74, tabsGroup);
  setBox(tabMon, 77, 56, tabsGroup);
  // 模拟抽屉宽度过渡结束 transitionend 复算
  const te = new dom.globals.Event('transitionend');
  te.propertyName = 'width';
  panel.dispatchEvent(te);
  assert.equal(thumbs[0].style.getPropertyValue('--seg-x'), '77px');
  assert.equal(thumbs[0].style.getPropertyValue('--seg-w'), '56px');
  assert.equal(thumbs[0].style.getPropertyValue('--seg-o'), '1');
  flushRaf();
  assert.equal(tabsGroup.getAttribute('data-seg'), 'ready');

  // 5) 收起抽屉后滑块隐藏并重置 ready
  rp.setRightPanel(false);
  assert.equal(thumbs[0].style.getPropertyValue('--seg-o'), '0');
  assert.equal(tabsGroup.getAttribute('data-seg'), null);
});

test('entry/resizers toggleSidebar 与 syncSidebarToggle: 同步 .side-panel.inert 与初始收起态', async () => {
  const dom = createFakeDom();
  const { document } = dom;

  const sidebar = appendEl(document.body, 'aside', { id: 'sidebar', cls: 'collapsed' });
  const rail = appendEl(sidebar, 'div', { cls: 'side-rail' });
  const railHosts = appendEl(rail, 'button', { id: 'rail-hosts', attrs: { 'aria-expanded': 'true' } });
  const sidePanel = appendEl(sidebar, 'div', { cls: 'side-panel' });
  sidePanel.inert = false;
  sidebar._rect = { left: 0, top: 0, right: 288, bottom: 800, width: 288, height: 800 };
  const resizer = appendEl(document.body, 'div', { id: 'sidebar-resizer' });

  const resizers = await loadModule('src/modules/entry/resizers.js', {
    stubs: {
      'src/modules/core.js': { $: (sel) => document.querySelector(sel), hasOpenModal: () => false },
      'src/modules/overlay-manager.js': { closeAllOverlays: () => {} },
      'src/modules/commands.js': { refreshCommandStates: () => {} },
      'src/modules/terminal.js': { fitAllVisible: () => {}, scheduleResizeSync: () => {}, scheduleWorkspaceLayout: () => {} },
      'src/modules/rail-cards.js': { closeRailCard: () => {}, refreshRailState: () => {} },
    },
    globals: dom.globals,
  });

  // 初始启动时 #sidebar 已带 .collapsed：setupResizers 应立即同步 inert = true
  resizers.setupResizers();
  assert.equal(sidePanel.inert, true, '初始收起态 .side-panel 必须 inert = true');
  assert.equal(railHosts.getAttribute('aria-expanded'), 'false');

  // 展开侧栏：.side-panel.inert = false，移除 collapsed 与 resizer hidden
  resizers.toggleSidebar();
  assert.equal(sidebar.classList.contains('collapsed'), false);
  assert.equal(sidePanel.inert, false, '展开态 .side-panel 必须 inert = false');
  assert.equal(railHosts.getAttribute('aria-expanded'), 'true');
  assert.equal(resizer.classList.contains('hidden'), false);

  // 再次收起侧栏：.side-panel.inert = true，加上 collapsed 与 resizer hidden
  resizers.toggleSidebar();
  assert.equal(sidebar.classList.contains('collapsed'), true);
  assert.equal(sidePanel.inert, true, '收起态 .side-panel 必须 inert = true');
  assert.equal(railHosts.getAttribute('aria-expanded'), 'false');
  assert.equal(resizer.classList.contains('hidden'), true);
});

test('CSS 契约: 分段拇指让位规则与侧栏收起文案动效/零宽隔离规则完整', async () => {
  const [monCss, rpCss, sideCss, railCss] = await Promise.all([
    readFile(new URL('../src/styles/right-panel-monitor.css', import.meta.url), 'utf8'),
    readFile(new URL('../src/styles/right-panel.css', import.meta.url), 'utf8'),
    readFile(new URL('../src/styles/sidebar.css', import.meta.url), 'utf8'),
    readFile(new URL('../src/styles/sidebar-rail.css', import.meta.url), 'utf8'),
  ]);

  assert.match(monCss, /\.rp-mon-sort-group\.nb-seg-group\[data-seg="ready"\]\s+\.rp-mon-sort-btn\[aria-pressed="true"\]\s*\{\s*background:\s*transparent;\s*\}/);
  assert.match(monCss, /\.rp-mon-range-group\.nb-seg-group\[data-seg="ready"\]\s+\.rp-mon-range-btn\[aria-pressed="true"\]\s*\{\s*background:\s*transparent;\s*\}/);
  assert.match(rpCss, /\.rp-tabs\.nb-seg-group\[data-seg="ready"\]\s+\.rp-tab\[aria-selected="true"\]/);
  assert.match(rpCss, /@container\s*\(max-width:\s*210px\)/, '保留 <210px 极窄纯图标断点');
  assert.match(sideCss, /var\(--dur-sidebar-copy\)/);
  assert.match(railCss, /#sidebar\.collapsed\s*\{[^}]*width:\s*44px/);
  assert.match(railCss, /#sidebar\.collapsed\s+\.side-panel\s*\{[^}]*width:\s*0;[^}]*visibility:\s*hidden;[^}]*pointer-events:\s*none;/s);
  assert.match(railCss, /var\(--sidebar-copy-offset\)/);
});
