// Phase 2 Wave 2B — AI Panel, Scope Menu, Diff Preview & Monitor L1/L2 设计语言收敛测试。
// Run: /home/joker/.local/bin/node --experimental-vm-modules --test tests/design-system-ai-monitor.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createFakeDom, loadModule, FakeMouseEvent } from './helpers/vm-module-loader.mjs';
import * as icons from '../src/shared/icons.js';
import * as hostSearch from '../src/shared/ai-host-search.js';
import * as hostUtil from '../src/shared/host-util.js';
import * as overlayPosition from '../src/shared/overlay-position.js';

const OWNED_CSS_FILES = [
  'src/styles/ai.css',
  'src/styles/ai-chat.css',
  'src/styles/ai-tools.css',
  'src/styles/ai-step-detail.css',
  'src/styles/ai-turn-model.css',
  'src/styles/right-panel.css',
  'src/styles/right-panel-monitor.css',
  'src/styles/right-panel-charts.css',
];

function makeControlledAnimation() {
  let resolveFinished;
  const finished = new Promise((r) => { resolveFinished = r; });
  return {
    playState: 'running',
    effect: { getTiming: () => ({ iterations: 1 }) },
    finished,
    complete() {
      this.playState = 'finished';
      resolveFinished();
    },
  };
}

function setRowBox(el, top, height, parent = null) {
  el.offsetTop = top;
  el.offsetHeight = height;
  if (parent) el.offsetParent = parent;
  el._rect = { left: 0, top, right: 240, bottom: top + height, width: 240, height };
}

function patchReplaceChildren(document) {
  const proto = Object.getPrototypeOf(document.body);
  if (!proto.replaceChildren) {
    proto.replaceChildren = function replaceChildren(...nodes) {
      for (const c of [...(this.children || [])]) c.remove?.();
      this.append(...nodes);
    };
  }
}

const flushMicrotasks = () => new Promise((r) => setImmediate(r));

test('#ai-scope-menu: bindGlideHighlight 仅绑定在 .ai-pick-list，跳过 .deny、不遮挡搜索与胶囊条', async () => {
  const dom = createFakeDom();
  const { document, globals } = dom;
  patchReplaceChildren(document);
  const menu = document.createElement('div');
  menu.id = 'ai-scope-menu';
  menu.className = 'ai-model-menu ai-target-menu hidden';
  const menuList = document.createElement('div');
  menuList.id = 'ai-scope-menu-list';
  menu.appendChild(menuList);
  const trigger = document.createElement('button');
  trigger.id = 'ai-scope-trigger';
  document.body.append(menu, trigger);

  const scopeMod = await loadModule('src/modules/ai-agent-ui/scope-menu.js', {
    stubs: {
      'src/shared/icons.js': icons,
      'src/shared/ai-host-search.js': hostSearch,
      'src/modules/core.js': { $: (sel) => document.querySelector(sel) },
      'src/modules/popover.js': {
        openAnchoredPopover: ({ el }) => { el?.classList?.remove('hidden'); },
        closeAnchoredPopover: () => false,
      },
    },
    globals: {
      ...globals,
      CSS: { escape: (s) => String(s) },
    },
  });

  const hosts = [
    { hostId: 'h1', name: 'web-01', address: '10.0.0.1', group: 'Prod', linkState: 'connected', checked: true, connected: true },
    { hostId: 'h2', name: 'web-02', address: '10.0.0.2', group: 'Prod', linkState: 'idle', checked: false, connected: false },
    { hostId: 'h3', name: 'sec-01', address: '10.0.0.3', group: 'Prod', aiAccess: 'deny', checked: false, connected: false },
  ];
  scopeMod.renderTargetMenu({ hosts, query: '' });

  // 搜索行与已选胶囊条位于 #ai-scope-menu-list，不在 .nb-glide-host 内
  assert.equal(menuList.classList.contains('nb-glide-host'), false, '滑块不挂在包含搜索条的 #ai-scope-menu-list 上');
  assert.ok(menuList.querySelector('.ai-pick-search'), '搜索行存在');
  assert.ok(menuList.querySelector('.ai-pick-selected-bar'), '已选胶囊条存在');

  const pickList = menuList.querySelector('.ai-pick-list');
  assert.ok(pickList && pickList.classList.contains('nb-glide-host'), '.ai-pick-list 启用 nb-glide-host');
  const layers = pickList.querySelectorAll('.nb-glide-layer');
  assert.equal(layers.length, 1, '唯一非 button 滑块层');
  assert.equal(layers[0].tagName, 'DIV');
  assert.equal(layers[0].getAttribute('aria-hidden'), 'true');
  assert.equal(layers[0].style.getPropertyValue('--glide-x'), '4px');

  const dir = pickList.querySelector('.ai-pick-dir');
  const hostRows = pickList.querySelectorAll('.ai-pick-host-v2');
  assert.equal(hostRows.length, 3);
  setRowBox(dir, 2, 26, pickList);
  setRowBox(hostRows[0], 30, 28, pickList);
  setRowBox(hostRows[1], 60, 28, pickList);
  setRowBox(hostRows[2], 90, 28, pickList);

  // 悬停目录行 -> 滑块移动
  pickList.dispatchEvent(new FakeMouseEvent('pointerover', { target: dir }));
  assert.equal(layers[0].style.getPropertyValue('--glide-y'), '2px');
  assert.equal(layers[0].style.getPropertyValue('--glide-h'), '26px');
  assert.equal(layers[0].style.getPropertyValue('--glide-o'), '1');

  // 悬停可操作主机行 -> 滑块跟随
  pickList.dispatchEvent(new FakeMouseEvent('pointerover', { target: hostRows[1] }));
  assert.equal(layers[0].style.getPropertyValue('--glide-y'), '60px');
  assert.equal(layers[0].style.getPropertyValue('--glide-h'), '28px');

  // 悬停 .deny 行 -> 不响应，保持停留在上一合法位置
  pickList.dispatchEvent(new FakeMouseEvent('pointerover', { target: hostRows[2] }));
  assert.equal(layers[0].style.getPropertyValue('--glide-y'), '60px', '.deny 主机行不触发滑块');

  // 关闭菜单时隐藏滑块
  scopeMod.closeTargetMenu();
  assert.equal(layers[0].style.getPropertyValue('--glide-o'), '0', '关闭范围菜单时隐藏滑块');

  // 重新渲染：旧列表销毁，新列表重新绑定且仅有 1 个滑块
  scopeMod.renderTargetMenu({ hosts, query: 'web' });
  const nextList = menuList.querySelector('.ai-pick-list');
  assert.equal(nextList.querySelectorAll('.nb-glide-layer').length, 1);
});

test('.rp-mon-menu glide + data-motion="pop-down" 退场过渡与重开取消 + #rp-diag-details 平滑折展', async () => {
  const dom = createFakeDom();
  const { document, globals } = dom;
  const append = (parent, tag, { id, cls, text, attrs = {} } = {}) => {
    const el = document.createElement(tag);
    if (id) el.id = id;
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    parent.appendChild(el);
    return el;
  };

  for (const id of [
    'rp-mon-l1', 'rp-mon-l2', 'rp-mon-empty', 'rp-mon-hero', 'rp-mon-l2-bar',
    'rp-mon-l2-range-bar', 'rp-mon-l2-window-meta', 'rp-mon-back-lbl', 'rp-mon-jump-term',
    'rp-mon-jump-lbl', 'rp-mon-status-dot', 'rp-mon-host', 'rp-mon-state-pill',
    'rp-mon-hero-cur', 'rp-mon-hero-sess', 'rp-mon-lat', 'rp-mon-hero-sub', 'rp-mon-addr',
    'rp-mon-cards', 'rp-mon-unsupported', 'rp-mon-ask-ai',
  ]) {
    append(document.body, 'div', { id });
  }
  const switcherBtn = append(document.body, 'button', { id: 'rp-mon-switcher' });
  append(switcherBtn, 'span', { id: 'rp-mon-switcher-dot' });
  append(switcherBtn, 'span', { id: 'rp-mon-switcher-name' });
  const menu = append(document.body, 'div', { id: 'rp-mon-menu', cls: 'rp-mon-menu hidden' });

  // #rp-diag-card + #rp-diag-details
  const diagCard = append(document.body, 'section', { id: 'rp-diag-card', cls: 'diag-card hidden' });
  for (const id of ['rp-diag-summary', 'rp-diag-sub', 'rp-diag-target', 'rp-diag-status', 'rp-diag-raw']) {
    append(diagCard, 'div', { id });
  }
  const details = append(diagCard, 'details', { id: 'rp-diag-details', cls: 'diag-details' });
  details.open = false;
  const summary = append(details, 'summary', { cls: 'diag-summary-toggle', text: '技术诊断详情' });
  const detailBody = append(details, 'div', { cls: 'diag-detail-body', text: 'raw diag' });

  // 在 menu 上支持 innerHTML 解析成真实子按钮，方便测试 bindGlideHighlight
  let storedHtml = '';
  Object.defineProperty(menu, 'innerHTML', {
    get() { return storedHtml; },
    set(v) {
      storedHtml = String(v ?? '');
      for (const c of [...menu.children]) c.remove();
      if (!storedHtml) return;
      const re = /aria-selected="(true|false)"[^>]*data-host="([^"]+)"/g;
      let m;
      let idx = 0;
      while ((m = re.exec(storedHtml))) {
        const b = document.createElement('button');
        b.className = 'rp-mon-menu-item';
        b.setAttribute('aria-selected', m[1]);
        b.dataset.host = m[2];
        setRowBox(b, 4 + idx * 30, 28, menu);
        menu.appendChild(b);
        idx += 1;
      }
    },
  });

  const rafQueue = [];
  const state = { monitorRange: '1h', sessions: new Map(), metrics: new Map(), metricHistory: new Map() };
  const l2 = await loadModule('src/modules/monitor/l2.js', {
    stubs: {
      'src/modules/core.js': { $: (sel) => document.querySelector(sel), state },
      'src/modules/overlay-manager.js': { openOverlay: () => {}, closeOverlay: () => {}, isOverlayOpen: () => false },
      'src/shared/host-util.js': hostUtil,
    },
    globals: {
      ...globals,
      requestAnimationFrame: (fn) => { rafQueue.push(fn); return rafQueue.length; },
      cancelAnimationFrame: () => {},
    },
  });
  const flushRaf = () => {
    while (rafQueue.length) rafQueue.shift()();
  };

  const hosts = [
    { hostKey: 'h1', name: 'web-1', addr: '10.0.0.1:22', status: 'connected', isCurrent: true, sessionCount: 1, metrics: { latencyMs: 12 }, hist: { cpu: [], mem: [], rx: [], tx: [], ts: [] } },
    { hostKey: 'h2', name: 'web-2', addr: '10.0.0.2:22', status: 'disconnected', isCurrent: false, sessionCount: 1, manualDisconnect: false, diagRaw: 'ECONNREFUSED', hist: { cpu: [], mem: [], rx: [], tx: [], ts: [] } },
  ];
  l2.bindMonitorRedraw(() => l2.renderL2(hosts, hosts[0]));

  // 1) 打开快切菜单 -> data-motion="pop-down" + glide 锁定选中项
  l2.setMonitorSwitcherOpen(true);
  assert.equal(menu.classList.contains('hidden'), false);
  assert.equal(menu.dataset.motion, 'pop-down');
  assert.equal(menu.classList.contains('nb-glide-host'), true);
  const layer = menu.querySelector('.nb-glide-layer');
  assert.ok(layer && layer.getAttribute('aria-hidden') === 'true');
  assert.equal(layer.style.getPropertyValue('--glide-x'), '4px');
  assert.equal(layer.style.getPropertyValue('--glide-y'), '4px');
  assert.equal(layer.style.getPropertyValue('--glide-o'), '1');
  assert.equal(layer.dataset.mode, 'active');

  // 悬停第二项 -> 滑块移动
  const items = menu.querySelectorAll('.rp-mon-menu-item');
  menu.dispatchEvent(new FakeMouseEvent('pointerover', { target: items[1] }));
  assert.equal(layer.style.getPropertyValue('--glide-y'), '34px');

  // 2) 关闭快切菜单走 runExitTransition（模拟真实浏览器 getAnimations）
  let exitAnim = makeControlledAnimation();
  menu.getAnimations = () => (menu.classList.contains('is-closing') ? [exitAnim] : []);
  l2.setMonitorSwitcherOpen(false);
  assert.equal(menu.classList.contains('is-closing'), true, '关闭期间挂 .is-closing');
  assert.equal(menu.classList.contains('hidden'), false, '退场动画完成前暂不加 .hidden');

  // 退场期间重新打开 -> cancelExitTransition 取消隐藏
  l2.setMonitorSwitcherOpen(true);
  assert.equal(menu.classList.contains('is-closing'), false, '重开时取消 .is-closing');
  assert.equal(menu.classList.contains('hidden'), false);
  exitAnim.complete();
  await flushMicrotasks();
  assert.equal(menu.classList.contains('hidden'), false, '旧退场回调已取消，不得误隐藏重开的菜单');

  // 再次关闭并完成退场动画 -> 挂回 .hidden 并清内容
  exitAnim = makeControlledAnimation();
  l2.setMonitorSwitcherOpen(false);
  assert.equal(menu.classList.contains('is-closing'), true);
  exitAnim.complete();
  await flushMicrotasks();
  assert.equal(menu.classList.contains('is-closing'), false);
  assert.equal(menu.classList.contains('hidden'), true);

  // 3) renderDiagCard 幂等绑定 bindSmoothDetails 到 #rp-diag-details
  l2.renderDiagCard(hosts[1]);
  l2.renderDiagCard(hosts[1]);
  assert.equal(details.classList.contains('nb-fold-details'), true, '#rp-diag-details 启用平滑折展');
  const folds = details.querySelectorAll('.nb-fold');
  assert.equal(folds.length, 1, '重复 renderDiagCard 不重复包裹 .nb-fold');
  assert.equal(folds[0].querySelector('.diag-detail-body'), detailBody);
  assert.equal(folds[0].dataset.open, 'false');

  summary.dispatchEvent(new FakeMouseEvent('click'));
  assert.equal(details.open, true);
  assert.equal(folds[0].dataset.open, 'true', '点击 <summary> 同步置 data-open="true"');
  assert.equal(folds[0].inert, false);
  assert.equal(folds[0].hidden, false);

  summary.dispatchEvent(new FakeMouseEvent('click'));
  assert.equal(details.open, false);
  assert.equal(folds[0].dataset.open, 'false');
  assert.equal(folds[0].inert, true);
  assert.equal(folds[0].hidden, true);
});

test('#ai-diff-preview-pop: 按 placement 同步 data-motion 并使用 runExitTransition / cancelExitTransition', async () => {
  const dom = createFakeDom();
  const { document, globals } = dom;
  patchReplaceChildren(document);
  const host = document.createElement('div');
  document.body.appendChild(host);

  const chipsMod = await loadModule('src/modules/ai/diff-chips.js', {
    stubs: {
      'src/shared/icons.js': icons,
      'src/shared/overlay-position.js': overlayPosition,
    },
    globals,
  });

  const bar = chipsMod.renderTurnDiffChips(host, {
    summaries: [{
      path: '/etc/nginx/nginx.conf',
      add: 1,
      del: 1,
      lines: [
        { kind: 'del', ln: 10, text: 'worker_connections 1024;' },
        { kind: 'add', ln: 10, text: 'worker_connections 4096;' },
      ],
    }],
  });
  const chip = bar.querySelector('.ai-diff-chip');
  chip._rect = { left: 100, top: 80, right: 220, bottom: 102, width: 120, height: 22 };
  // 键盘 focus 0ms 即时打开；后续热态窗口内 mouseenter 同样立即切换
  chip.dispatchEvent(new FakeMouseEvent('focus'));

  const pop = document.getElementById('ai-diff-preview-pop');
  assert.ok(pop);
  assert.equal(pop.classList.contains('hidden'), false);
  assert.equal(pop.dataset.placement, 'bottom');
  assert.equal(pop.dataset.motion, 'pop-down');

  // 靠近视口底缘翻转到上方 -> data-motion 切为 pop-up
  chip._rect = { left: 100, top: 760, right: 220, bottom: 782, width: 120, height: 22 };
  chip.dispatchEvent(new FakeMouseEvent('mouseenter'));
  assert.equal(pop.dataset.placement, 'top');
  assert.equal(pop.dataset.motion, 'pop-up');

  // 退场过渡（模拟真实浏览器 getAnimations）
  let exitAnim = makeControlledAnimation();
  pop.getAnimations = () => (pop.classList.contains('is-closing') ? [exitAnim] : []);
  chipsMod.closeDiffPreview();
  assert.equal(pop.classList.contains('is-closing'), true);
  assert.equal(pop.classList.contains('hidden'), false);

  // 退场中途重开 -> cancelExitTransition 阻止隐藏
  chip.dispatchEvent(new FakeMouseEvent('mouseenter'));
  assert.equal(pop.classList.contains('is-closing'), false);
  exitAnim.complete();
  await flushMicrotasks();
  assert.equal(pop.classList.contains('hidden'), false);

  // 完整退场 -> 挂回 .hidden
  exitAnim = makeControlledAnimation();
  chipsMod.closeDiffPreview();
  assert.equal(pop.classList.contains('is-closing'), true);
  exitAnim.complete();
  await flushMicrotasks();
  assert.equal(pop.classList.contains('hidden'), true);
  assert.equal(pop.classList.contains('is-closing'), false);
});
