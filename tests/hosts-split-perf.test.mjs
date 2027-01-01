// 回归:hosts/ 拆分的分组条单趟计数(不再 O(G×H) 重复 filter)与 #host-search 输入防抖。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDom, loadModule } from './helpers/vm-module-loader.mjs';
import { ctxSections } from '../src/shared/menu-spec.js';

function fakeTimers() {
  let seq = 0;
  const queue = new Map();
  return {
    setTimeout(fn, ms = 0, ...args) {
      const id = ++seq;
      queue.set(id, { fn, ms, args });
      return id;
    },
    clearTimeout(id) {
      queue.delete(id);
    },
    pending: () => queue.size,
    delays: () => [...queue.values()].map((t) => t.ms),
    run(limit = Infinity) {
      let ran = 0;
      for (const [id, t] of [...queue.entries()].sort((a, b) => a[1].ms - b[1].ms || a[0] - b[0])) {
        if (t.ms > limit) continue;
        queue.delete(id);
        t.fn(...t.args);
        ran += 1;
      }
      return ran;
    },
  };
}

function sidebarDom() {
  const dom = createFakeDom();
  dom.document.body.innerHTML = `
    <div id="host-group-strip"></div>
    <button id="host-group-prev"></button>
    <button id="host-group-next"></button>
    <input id="host-search" type="text" />
    <span id="host-count"></span>
    <div id="host-list"></div>
    <div id="welcome">
      <div id="welcome-recent"></div>
      <span id="welcome-host-count"></span>
    </div>`;
  return dom;
}

async function loadSidebar({ hosts, ui = {}, onGroupOf, api, askConfirm, bindMenuButton, showCtxMenu, toast } = {}) {
  const dom = sidebarDom();
  const state = { settings: { ui }, hosts, sessions: new Map(), tabs: new Map(), layout: null, workspace: { mode: 'tabbed' }, activeId: null };
  const stubs = {
    'src/modules/core.js': {
      $: (sel) => dom.document.querySelector(sel),
      api: api || (async () => ({})),
      askConfirm: askConfirm || (async () => true),
      bindMenuButton: bindMenuButton || (() => {}), closeModal() {}, copyText: async () => true,
      hasOpenModal: () => false, openModal() {}, showCtxMenu: showCtxMenu || (() => {}),
      toast: toast || (() => {}),
      state,
    },
    'src/modules/overlay-manager.js': { openOverlay() {}, closeOverlay() {} },
    'src/modules/terminal.js': {
      connectHost() {}, refreshPickers() {},
      rankPickerHosts: (q, list) => ({ hosts: list || [], filtered: false }),
    },
    'src/shared/icons.js': { icon: () => '' },
    'src/shared/menu-spec.js': { ctxSections },
    'src/shared/host-util.js': {
      DEFAULT_GROUP: '我的主机',
      escapeHtml: (v) => String(v ?? ''),
      groupOf: (h) => {
        onGroupOf?.();
        return h.group || '我的主机';
      },
      hostAddressLabel: (h) => `${h.username || 'root'}@${h.host}:${h.port || 22}`,
    },
  };
  const mod = await loadModule('src/modules/hosts/sidebar.js', { stubs, globals: dom.globals });
  return { dom, state, mod };
}

const chipMap = (document) => {
  const out = {};
  for (const chip of document.querySelectorAll('#host-group-strip .host-group-chip')) {
    const label = chip.querySelector('span')?.textContent || '';
    out[label] = Number(chip.querySelector('.chip-cnt')?.textContent || 0);
  }
  return out;
};

test('hosts 分组条:单趟统计各分组/常用/全部计数,无重复 chip', async () => {
  const hosts = [
    { id: 'h1', name: 'a', host: '10.0.0.1', port: 22 },
    { id: 'h2', name: 'b', host: '10.0.0.2', port: 22 },
    { id: 'h3', name: 'c', host: '10.0.0.3', port: 22, group: '生产' },
    { id: 'h4', name: 'd', host: '10.0.0.4', port: 22, group: '生产' },
    { id: 'h5', name: 'e', host: '10.0.0.5', port: 22, group: '测试' },
  ];
  const { dom, mod } = await loadSidebar({
    hosts,
    ui: { favoriteHostIds: ['h1', 'h3'], customGroups: ['空组'] },
  });
  mod.renderHosts();
  const counts = chipMap(dom.document);
  assert.deepEqual(counts, { 全部: 5, 常用: 2, 我的主机: 2, 生产: 2, 测试: 1, 空组: 0 });
  const chips = dom.document.querySelectorAll('#host-group-strip .host-group-chip');
  assert.equal(chips.length, 6);
});

test('hosts 分组条:大列表单趟计数(groupOf 调用量不随分组数放大)', async () => {
  const groups = Array.from({ length: 15 }, (_, i) => `G${i + 1}`);
  const hosts = Array.from({ length: 300 }, (_, i) => ({
    id: `h${i + 1}`,
    name: `host-${i + 1}`,
    host: `10.1.0.${(i % 250) + 1}`,
    port: 22,
    group: groups[i % groups.length],
  }));
  let groupOfCalls = 0;
  const { dom, mod } = await loadSidebar({ hosts, onGroupOf: () => { groupOfCalls += 1; } });
  mod.renderHosts();
  const counts = chipMap(dom.document);
  assert.equal(counts['全部'], 300);
  assert.equal(counts['常用'], 0);
  for (const g of groups) assert.equal(counts[g], 300 / 15, `${g} 计数`);
  // 渲染有两次 O(H) 遍历(分组条计数 + 分桶挂载);旧实现分组条按分组名各 filter 是
  // O(G×H)=4500 次,这里 G=15 时仍应远小于 H*G。
  assert.ok(
    groupOfCalls <= hosts.length * 2 + 10,
    `groupOf 调用 ${groupOfCalls} 次,疑似退化为按分组重复遍历(G×H=${hosts.length * groups.length})`,
  );
});

test('hosts 分组条:chip 计数与点击分组后的列表一致', async () => {
  const hosts = [
    { id: 'h1', name: 'a', host: '10.0.0.1', port: 22 },
    { id: 'h2', name: 'b', host: '10.0.0.2', port: 22, group: '生产' },
    { id: 'h3', name: 'c', host: '10.0.0.3', port: 22, group: '生产' },
  ];
  const { dom, mod } = await loadSidebar({ hosts });
  mod.renderHosts();
  assert.deepEqual(chipMap(dom.document), { 全部: 3, 常用: 0, 我的主机: 1, 生产: 2 });
  const prodChip = dom.document
    .querySelectorAll('#host-group-strip .host-group-chip')
    .find((c) => c.querySelector('span')?.textContent === '生产');
  assert.ok(prodChip, '应有「生产」分组 chip');
  prodChip.click();
  assert.equal(dom.document.querySelectorAll('#host-list .host-item').length, 2);
});

test('#host-search:连续快速输入合并为一次 renderHosts,清空与回车立即刷新', async () => {
  const dom = createFakeDom();
  dom.document.body.innerHTML = '<input id="host-search" type="text" />';
  const timers = fakeTimers();
  let renders = 0;
  const ns = await loadModule('src/modules/entry/host-search.js', {
    stubs: {
      'src/modules/core.js': { $: (sel) => dom.document.querySelector(sel) },
      'src/modules/hosts.js': { renderHosts: () => { renders += 1; } },
    },
    globals: { ...dom.globals, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout },
  });
  assert.equal(ns.HOST_SEARCH_DEBOUNCE_MS, 120);
  const input = dom.document.querySelector('#host-search');
  const binding = ns.bindHostSearch();
  assert.ok(binding);

  for (const value of ['a', 'ab', 'abc']) {
    input.value = value;
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  }
  assert.equal(renders, 0, '防抖期内不应渲染');
  assert.equal(timers.pending(), 1, '连续输入应只保留一个待派发定时器');
  assert.deepEqual(timers.delays(), [120]);
  timers.run(120);
  assert.equal(renders, 1, '防抖窗口结束只渲染一次');

  // 清空输入:不等防抖立即刷新,并取消上一帧待派发
  input.value = '';
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  assert.equal(renders, 2, '清空应立即渲染');
  assert.equal(timers.pending(), 0);

  // 回车立即刷新并取消防抖定时
  input.value = 'prod';
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  assert.equal(timers.pending(), 1);
  const ev = new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
  input.dispatchEvent(ev);
  assert.equal(renders, 3, '回车应立即渲染');
  assert.equal(timers.pending(), 0, '回车后不应再有待派发渲染');
  timers.run(200);
  assert.equal(renders, 3, '回车后定时器已取消,不会重复渲染');
});


test('sidebar 右键「克隆主机 / 删除主机」:refreshHosts 真实刷新链路无 ReferenceError', async () => {
  const menuCalls = [];
  const apiCalls = [];
  const toasts = [];
  let serverHosts = [
    { id: 'h1', name: 'web-1', host: '10.0.0.1', port: 22, username: 'root' },
    { id: 'h2', name: 'web-2', host: '10.0.0.2', port: 22, username: 'root' },
  ];
  const { dom, mod, state } = await loadSidebar({
    hosts: serverHosts,
    api: async (cmd, payload) => {
      apiCalls.push({ cmd, payload });
      if (cmd === 'hosts:clone') {
        const src = serverHosts.find((h) => h.id === payload.id);
        serverHosts = [...serverHosts, { ...src, id: `${src.id}-copy`, name: `${src.name} 副本` }];
        return { ok: true };
      }
      if (cmd === 'hosts:delete') {
        serverHosts = serverHosts.filter((h) => h.id !== payload.id);
        return { ok: true };
      }
      if (cmd === 'hosts:list') return serverHosts.map((h) => ({ ...h }));
      return {};
    },
    showCtxMenu: (x, y, items) => menuCalls.push({ x, y, items }),
    toast: (msg, kind) => toasts.push({ msg, kind }),
  });
  mod.renderHosts();
  const rows = () => [...dom.document.querySelectorAll('#host-list .host-item')];
  assert.equal(rows().length, 2, '初始两台主机');

  // ① 克隆主机:右键菜单 → run() → api hosts:clone → refreshHosts(hosts:list + 重绘)
  rows()[0].dispatchEvent(new dom.window.MouseEvent('contextmenu', {
    bubbles: true, cancelable: true, clientX: 12, clientY: 34,
  }));
  assert.equal(menuCalls.length, 1, '右键应打开菜单');
  const cloneItem = menuCalls[0].items.find((it) => it && it.label === '克隆主机');
  assert.ok(cloneItem, '右键菜单应含「克隆主机」');
  await cloneItem.run();
  // sidebar 的 cloneThis 不 await refreshHosts(异步重取),等微任务/事件循环跑完再断言
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(apiCalls.map((c) => c.cmd), ['hosts:clone', 'hosts:list']);
  assert.equal(state.hosts.length, 3, 'refreshHosts 应把克隆结果写回 state.hosts');
  assert.equal(rows().length, 3, '侧栏应按刷新后的列表重绘');
  assert.deepEqual(toasts.at(-1), { msg: '已克隆主机', kind: 'success' });

  // ② 删除主机:确认后 api hosts:delete → refreshHosts → 侧栏少一行
  rows()[0].dispatchEvent(new dom.window.MouseEvent('contextmenu', {
    bubbles: true, cancelable: true, clientX: 20, clientY: 40,
  }));
  const delItem = menuCalls.at(-1).items.find((it) => it && it.label === '删除主机');
  assert.ok(delItem, '右键菜单应含「删除主机」');
  await delItem.run();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(apiCalls.map((c) => c.cmd), ['hosts:clone', 'hosts:list', 'hosts:delete', 'hosts:list']);
  assert.equal(state.hosts.length, 2, '删除后 refreshHosts 回写 2 台');
  assert.equal(rows().length, 2, '侧栏应移除被删主机');
  assert.deepEqual(toasts.at(-1), { msg: '已删除', kind: 'success' });
});

test('F-003 patchHostStatuses:100 台主机状态变更原地更新零 DOM 重建', async () => {
  const hosts = Array.from({ length: 100 }, (_, i) => ({
    id: `h${i + 1}`,
    name: `node-${i + 1}`,
    host: `10.2.0.${(i % 250) + 1}`,
    port: 22,
    username: 'root',
  }));
  const { dom, state, mod } = await loadSidebar({ hosts });
  mod.renderHosts();
  const initialRows = [...dom.document.querySelectorAll('#host-list .host-item')];
  assert.equal(initialRows.length, 100);

  // 模拟会话建连并激活 h42
  state.sessions.set('sess-42', { sessionId: 'sess-42', status: 'connected', host: hosts[41] });
  state.sessions.set('sess-7', { sessionId: 'sess-7', status: 'connecting', host: hosts[6] });
  state.activeId = 'sess-42';

  mod.patchHostStatuses();
  const afterRows = [...dom.document.querySelectorAll('#host-list .host-item')];
  assert.equal(afterRows.length, 100);
  for (let i = 0; i < 100; i += 1) {
    assert.equal(afterRows[i], initialRows[i], `第 ${i} 行 DOM 节点必须原地复用而非销毁重建`);
  }
  assert.equal(afterRows[41].classList.contains('active'), true, '活动主机应打上 .active');
  assert.equal(afterRows[41].querySelector('.host-dot').className, 'host-dot connected');
  assert.equal(afterRows[6].querySelector('.host-dot').className, 'host-dot connecting');
  assert.equal(afterRows[0].querySelector('.host-dot').className, 'host-dot idle');
});

test('F-003 首次键盘聚焦 .hi-menu 按 ArrowDown 直接打开菜单（捕获阶段惰性绑定）', async () => {
  const opened = [];
  const hosts = [{ id: 'h1', name: 'web-1', host: '10.0.0.1', port: 22, username: 'root' }];
  const { dom, mod } = await loadSidebar({
    hosts,
    bindMenuButton(btn, getItems) {
      // 模拟真实 core/menu-controls.js 在目标阶段监听 keydown ArrowDown
      btn.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          opened.push(getItems());
        }
      });
    },
  });
  mod.renderHosts();
  const menuBtn = dom.document.querySelector('#host-list .hi-menu');
  assert.ok(menuBtn, '主机行必须渲染 .hi-menu 按钮');
  // 从未点击/mousedown 过，首次直接按 ArrowDown
  const ev = new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true });
  menuBtn.dispatchEvent(ev);
  assert.equal(opened.length, 1, '首次键盘 ArrowDown 必须直接触发共用菜单逻辑');
  assert.ok(opened[0].length > 0, '菜单应包含主机操作项');
});

test('F-014 回归:标签打开期间新增主机后关闭最后一个标签，#welcome 发射台立即可见刷新', async () => {
  const dom = sidebarDom();
  const state = {
    settings: { ui: {} },
    hosts: [],
    sessions: new Map(),
    tabs: new Map(),
    layout: null,
    workspace: { mode: 'tabbed' },
    activeId: null,
  };
  const coreStub = {
    $: (sel) => dom.document.querySelector(sel),
    activeTab: () => null,
    api: async () => ({}),
    askConfirm: async () => true,
    bindMenuButton() {},
    closeModal() {},
    copyText: async () => true,
    hasOpenModal: () => false,
    openExternalLink() {},
    openModal() {},
    showCtxMenu() {},
    toast() {},
    state,
  };
  const noop = () => {};
  const sessionMod = await loadModule('src/modules/terminal/session.js', {
    stubs: {
      'src/modules/core.js': coreStub,
      'src/modules/terminal/shared-state.js': { focusState: {}, lastResize: new WeakMap() },
      'src/modules/keymap.js': { appShortcutOf: noop, matchAction: noop },
      'src/modules/monitor.js': { dropSessionMetrics: noop, renderMonitorBar: noop, renderMonitorDrawer: noop },
      'src/modules/sftp.js': { syncFilePaneTerminalEntries: noop },
      'src/modules/file-transfer.js': { confirmTransferInterrupt: async () => true },
      'src/shared/cmdline.js': { feed: noop },
      '@xterm/xterm': { Terminal: class {} },
      '@xterm/addon-fit': { FitAddon: class {} },
      '@xterm/addon-search': { SearchAddon: class {} },
      '@xterm/addon-web-links': { WebLinksAddon: class {} },
      '@xterm/addon-image': { ImageAddon: class {} },
      'src/modules/theme.js': { clampTermFontSize: (v) => v, termFontStack: () => '', termTheme: () => ({}) },
      'src/modules/terminal/hub.js': { hub: {} },
      'src/modules/terminal/clipboard.js': { readClipboardText: async () => '' },
      'src/modules/terminal/stream.js': { enqueueSshData: noop, flushSshData: noop, appendCollectedOutput: noop, initOutputBuffer: noop },
    },
    globals: dom.globals,
  });
  const sidebarMod = await loadModule('src/modules/hosts/sidebar.js', {
    stubs: {
      'src/modules/core.js': coreStub,
      'src/modules/overlay-manager.js': { openOverlay: noop, closeOverlay: noop },
      'src/modules/terminal.js': {
        connectHost: noop,
        refreshPickers: noop,
        rankPickerHosts: (q, list) => ({ hosts: list || [], filtered: false }),
      },
      'src/shared/icons.js': { icon: () => '' },
      'src/shared/menu-spec.js': { ctxSections },
      'src/shared/host-util.js': {
        DEFAULT_GROUP: '我的主机',
        escapeHtml: (v) => String(v ?? ''),
        groupOf: (h) => h.group || '我的主机',
        hostAddressLabel: (h) => `${h.username || 'root'}@${h.host}:${h.port || 22}`,
      },
    },
    globals: dom.globals,
  });
  // 与 src/modules/entry.js boot() 一致的装配回调
  sessionMod.setWelcomeRenderer(sidebarMod.renderWelcomeLaunchpad);

  // 1. 初始无主机，#welcome 可见，显示空态引导
  sidebarMod.renderHosts();
  const welcome = dom.document.querySelector('#welcome');
  assert.equal(welcome.classList.contains('hidden'), false);
  assert.equal(dom.document.querySelectorAll('#welcome-recent .launch-empty').length, 1);
  assert.equal(dom.document.querySelectorAll('#welcome-recent .launch-card').length, 0);

  // 2. 打开空标签 → #welcome 隐藏
  state.layout = { type: 'leaf', paneId: 'pane-1' };
  sessionMod.updateWelcome();
  assert.equal(welcome.classList.contains('hidden'), true);

  // 3. 隐藏期间新增主机：跳过发射台重绘（仍保持旧空态 DOM，避免隐藏态白干活）
  state.hosts.push({ id: 'h1', name: 'prod-1', host: '10.0.0.1', port: 22, username: 'root' });
  sidebarMod.renderHosts();
  assert.equal(dom.document.querySelectorAll('#welcome-recent .launch-empty').length, 1);
  assert.equal(dom.document.querySelectorAll('#welcome-recent .launch-card').length, 0);

  // 4. 关闭最后一个标签 → #welcome 恢复可见，自动触发发射台重绘，显示新主机卡片
  state.layout = null;
  sessionMod.updateWelcome();
  assert.equal(welcome.classList.contains('hidden'), false);
  assert.equal(dom.document.querySelectorAll('#welcome-recent .launch-empty').length, 0);
  const cards = dom.document.querySelectorAll('#welcome-recent .launch-card');
  assert.equal(cards.length, 1);
  assert.match(cards[0].textContent, /prod-1/);
  assert.equal(dom.document.querySelector('#welcome-host-count').textContent, '共 1 台');

  // 5. 平铺模式下同样适用：隐藏期间再加一台主机，退出平铺关闭全部标签后立即同步 2 张卡
  state.workspace.mode = 'tiled';
  state.tabs.set('tab-1', { id: 'tab-1' });
  sessionMod.updateWelcome();
  assert.equal(welcome.classList.contains('hidden'), true);
  state.hosts.push({ id: 'h2', name: 'prod-2', host: '10.0.0.2', port: 22, username: 'root' });
  sidebarMod.renderHosts();
  assert.equal(dom.document.querySelectorAll('#welcome-recent .launch-card').length, 1);
  state.tabs.clear();
  sessionMod.updateWelcome();
  assert.equal(welcome.classList.contains('hidden'), false);
  assert.equal(dom.document.querySelectorAll('#welcome-recent .launch-card').length, 2);
  assert.equal(dom.document.querySelector('#welcome-host-count').textContent, '共 2 台');
});
