// Windows ClearType 清晰度治理契约与回归测试：
// 1) Stage 1 静态契约：静止态无常驻 translateX(0)/translateY(0)、护浮岛顶缘 1px inset 高光不补实色底、
//    高频滚动与 contain: paint 容器具备同源不透明 token 背景（含 .md-table-wrap 双宿主分色）；
// 2) Stage 2 静态 + 行为回归：glide / motion / sidebar / tabs / rail-cards 隐藏态 visibility: hidden 与整数像素取整；
// 3) Stage 3 静态契约：--font-ui 字体栈顺序（macOS 前缀完整、Segoe UI 在 YaHei 之前、无前置 system-ui）
//    与 platform-overrides.css 严守 R5/R6 且 macOS 零改动。
// Run: node --experimental-vm-modules --test tests/windows-cleartype-contract.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFakeDom, loadModule } from './helpers/vm-module-loader.mjs';
import * as hostUtil from '../src/shared/host-util.js';
import * as icons from '../src/shared/icons.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const readCss = (rel) => readFile(path.join(ROOT, rel), 'utf8');
const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');

function parseBlocks(css) {
  const clean = stripComments(css);
  const blocks = [];
  let i = 0;
  while (i < clean.length) {
    const open = clean.indexOf('{', i);
    if (open < 0) break;
    const head = clean.slice(i, open).trim();
    let depth = 1;
    let j = open + 1;
    while (j < clean.length && depth > 0) {
      if (clean[j] === '{') depth += 1;
      else if (clean[j] === '}') depth -= 1;
      j += 1;
    }
    const body = clean.slice(open + 1, j - 1);
    if (head.startsWith('@media') || head.startsWith('@container')) {
      blocks.push(...parseBlocks(body).map((b) => ({ ...b, at: head })));
    } else if (!head.startsWith('@keyframes')) {
      blocks.push({ selector: head.replace(/\s+/g, ' ').trim(), body, at: '' });
    }
    i = j;
  }
  return blocks;
}

function findBlock(blocks, exactSelector) {
  const norm = exactSelector.replace(/\s+/g, ' ').trim();
  return blocks.find((b) => !b.at && b.selector === norm) || null;
}

test('Stage 1 CSS 契约：目标静止态必须为 transform: none，且严禁在顶缘非滚动外层补实色背景', async () => {
  const [sidebarCss, rightPanelCss, animCss] = await Promise.all([
    readCss('src/styles/sidebar.css'),
    readCss('src/styles/right-panel.css'),
    readCss('src/styles/animations.css'),
  ]);

  const sbBlocks = parseBlocks(sidebarCss);
  const rpBlocks = parseBlocks(rightPanelCss);
  const animBlocks = parseBlocks(animCss);

  // 1) 精确按目标面板/控件选择器断言静止态为 transform: none（避免误伤瞬态 tooltip）
  const sideCopy = findBlock(sbBlocks, '.side-panel > .side-header, .side-panel > .side-body');
  assert.ok(sideCopy, '缺少 .side-panel > .side-header, .side-panel > .side-body 规则');
  assert.match(sideCopy.body, /\btransform:\s*none\s*;/);
  assert.doesNotMatch(sideCopy.body, /translateX\(\s*0(?:px)?\s*\)/);

  const hostActionsHover = findBlock(sbBlocks, '.host-item:hover .host-actions');
  assert.ok(hostActionsHover);
  assert.match(hostActionsHover.body, /\btransform:\s*none\s*;/);
  assert.doesNotMatch(hostActionsHover.body, /translateX\(\s*0(?:px)?\s*\)/);

  const rpOverlay = findBlock(rpBlocks, 'body.rp-overlay #ai-panel');
  assert.ok(rpOverlay, '缺少 body.rp-overlay #ai-panel 规则');
  assert.match(rpOverlay.body, /\btransform:\s*none\s*;/);
  assert.doesNotMatch(rpOverlay.body, /translateX\(\s*0(?:px)?\s*\)/);

  const tooltipShow = findBlock(animBlocks, '#nb-tooltip.show');
  assert.ok(tooltipShow);
  assert.match(tooltipShow.body, /\btransform:\s*none\s*;/);
  assert.doesNotMatch(tooltipShow.body, /translateY\(\s*0(?:px)?\s*\)/);

  // 2) 护顶缘高光：贴 y=0 的非滚动外层绝不可涂实色 background（否则遮挡 --shadow-island / --shadow-panel inset 0 1px 0）
  for (const [label, blocks, sel] of [
    ['sidebar.css .side-panel', sbBlocks, '.side-panel'],
    ['sidebar.css .side-header', sbBlocks, '.side-header'],
    ['sidebar.css .side-body', sbBlocks, '.side-body'],
    ['right-panel.css .ai-header', rpBlocks, '.ai-header'],
  ]) {
    const matched = blocks.filter((b) => !b.at && b.selector === sel);
    assert.ok(matched.length > 0, `缺少 ${label}`);
    for (const blk of matched) {
      assert.doesNotMatch(
        blk.body,
        /\bbackground(?:-color)?\s*:/,
        `${label} 不得声明 background，避免遮挡暗色主题顶缘 inset 1px 高光`,
      );
    }
  }
});

test('Stage 1 CSS 契约：全部目标滚动/contain 容器具备同源不透明 token 背景（含 .md-table-wrap 双宿主分色）', async () => {
  const expectations = [
    ['src/styles/sidebar.css', '.host-group-strip', 'var(--panel)'],
    ['src/styles/sidebar.css', '#host-list', 'var(--panel)'],
    ['src/styles/layout-workspace.css', '#tabs', 'var(--panel)'],
    ['src/styles/right-panel.css', '.ai-thread-subbar', 'var(--panel)'],
    ['src/styles/right-panel.css', '.ai-drawer-list', 'var(--panel)'],
    ['src/styles/right-panel.css', '.rp-tabs', 'var(--panel)'],
    ['src/styles/right-panel.css', '.rp-page', 'var(--panel)'],
    ['src/styles/right-panel.css', '.rp-list', 'var(--panel)'],
    ['src/styles/ai-chat.css', '#ai-messages', 'var(--panel)'],
    ['src/styles/ai-tools.css', '#ai-input', 'var(--bg2)'],
    ['src/styles/ai-tools.css', '.ai-live-steps-viewport', 'var(--panel)'],
    ['src/styles/ai-tools.css', '.ai-msg.assistant .md-table-wrap', 'var(--bg2)'],
    ['src/styles/ai-tools.css', '.ai-msg.user .md-table-wrap', 'var(--ai-user-bubble)'],
    ['src/styles/right-panel-monitor.css', '.rp-mon-body', 'var(--panel)'],
    ['src/styles/sidebar-rail.css', '.rp-body', 'var(--panel)'],
    ['src/styles/ai.css', '.ai-pick-list', 'var(--panel)'],
    ['src/styles/ai-turn-model.css', '#ai-model-menu-list', 'var(--panel)'],
    ['src/styles/terminal.css', '#welcome', 'var(--bg)'],
    ['src/styles/terminal-split.css', '.pp-list', 'var(--panel)'],
    ['src/styles/modals-host-library.css', '.hl-groups', 'var(--modal-sidebar-bg)'],
    ['src/styles/modals-host-library.css', '.hl-table-wrap', 'var(--modal-surface-bg)'],
    ['src/styles/modals.css', '.settings-sec', 'var(--modal-surface-bg)'],
  ];

  const cache = new Map();
  for (const [rel, selector, expectedBg] of expectations) {
    if (!cache.has(rel)) cache.set(rel, parseBlocks(await readCss(rel)));
    const blocks = cache.get(rel).filter((b) => !b.at && b.selector === selector);
    assert.ok(blocks.length > 0, `${rel} 找不到选择器 ${selector}`);
    const joined = blocks.map((b) => b.body).join('\n');
    assert.ok(
      joined.includes(`background: ${expectedBg};`),
      `${rel} 的 ${selector} 必须声明 background: ${expectedBg};`,
    );
  }

  // .md-table-wrap 基类不写无条件实色背景，避免覆盖用户消息气泡底色
  const aiToolsBlocks = cache.get('src/styles/ai-tools.css');
  const mdTableBase = findBlock(aiToolsBlocks, '.md-table-wrap');
  assert.ok(mdTableBase);
  assert.doesNotMatch(mdTableBase.body, /\bbackground(?:-color)?\s*:/);
});

test('Stage 2 CSS 契约：滑块与四处指示器隐藏态 visibility: hidden 与过渡优先级守门', async () => {
  const [animCss, sidebarCss, workspaceCss] = await Promise.all([
    readCss('src/styles/animations.css'),
    readCss('src/styles/sidebar.css'),
    readCss('src/styles/layout-workspace.css'),
  ]);

  const animBlocks = parseBlocks(animCss);
  const glideBase = findBlock(animBlocks, '.nb-glide-layer');
  const glideNotReady = findBlock(animBlocks, '.nb-glide-layer[data-ready="false"]');
  const glideVisible = findBlock(animBlocks, '.nb-glide-layer[data-visible="true"]');
  const segHidden = findBlock(animBlocks, '.nb-seg-thumb[data-visible="false"]');

  assert.ok(glideBase && glideNotReady && glideVisible && segHidden);
  assert.match(glideBase.body, /\bvisibility:\s*hidden\s*;/);
  assert.match(glideBase.body, /visibility\s+0s\s+linear\s+var\(--dur-1\)/);
  assert.match(glideNotReady.body, /opacity\s+var\(--dur-1\)\s+var\(--ease-out-expo\),\s*visibility\s+0s\s+linear\s+var\(--dur-1\)/);
  assert.match(glideVisible.body, /\bvisibility:\s*visible\s*;/);
  assert.match(glideVisible.body, /\btransition-delay:\s*0s\s*;/);
  assert.doesNotMatch(glideVisible.body, /\btransition\s*:/, '[data-visible="true"] 严禁重写 transition 简写以防首入飞入');
  assert.match(segHidden.body, /\bvisibility:\s*hidden\s*;/);

  const sbBlocks = parseBlocks(sidebarCss);
  const wsBlocks = parseBlocks(workspaceCss);
  assert.match(findBlock(sbBlocks, '.side-rail:not([data-pill-visible="true"])::before')?.body || '', /\bvisibility:\s*hidden\s*;/);
  assert.match(findBlock(sbBlocks, '#host-list:not([data-ind-visible="true"])::before')?.body || '', /\bvisibility:\s*hidden\s*;/);
  assert.match(findBlock(wsBlocks, '#tabs:not([data-pill-visible="true"])::before')?.body || '', /\bvisibility:\s*hidden\s*;/);
});

test('Stage 3 CSS 契约：--font-ui 字体栈顺序正确且不含 system-ui；platform-overrides.css 严守 R5/R6 且不触碰 macOS', async () => {
  const [tokensCss, overridesCss] = await Promise.all([
    readCss('src/styles/tokens.css'),
    readCss('src/styles/platform-overrides.css'),
  ]);

  const fontUiMatch = stripComments(tokensCss).match(/--font-ui:\s*([^;]+);/);
  assert.ok(fontUiMatch, 'tokens.css 缺少 --font-ui 定义');
  const fontStack = fontUiMatch[1].trim();
  assert.equal(fontStack.includes('system-ui'), false, '--font-ui 严禁包含 system-ui（lang="zh-CN" 下 Windows 会绕过 Segoe UI）');
  assert.ok(
    fontStack.startsWith('-apple-system, "SF Pro Text", "PingFang SC",'),
    `--font-ui 必须保持 macOS 前缀不变，实际: ${fontStack}`,
  );
  const idxSegoe = fontStack.indexOf('"Segoe UI"');
  const idxYaHeiUi = fontStack.indexOf('"Microsoft YaHei UI"');
  const idxYaHei = fontStack.indexOf('"Microsoft YaHei"');
  assert.ok(idxSegoe > 0 && idxYaHeiUi > idxSegoe && idxYaHei > idxYaHeiUi, `Windows 字体栈顺序异常: ${fontStack}`);

  const blocks = parseBlocks(overridesCss);
  // 校验 platform-darwin 零新增字体/字重规则
  const darwinBlocks = blocks.filter((b) => b.selector.includes('platform-darwin'));
  for (const blk of darwinBlocks) {
    assert.doesNotMatch(blk.body, /\bfont-(?:weight|size|family)\s*:/, `platform-darwin 严禁改动字体样式: ${blk.selector}`);
  }
  // 校验所有 platform-nonmacos 字号严格使用 var(--fs-*)
  for (const blk of blocks) {
    for (const m of blk.body.matchAll(/\bfont-size\s*:\s*([^;]+)/g)) {
      assert.match(m[1].trim(), /^var\(--fs-/, `platform-overrides.css 禁止裸字号: ${blk.selector} -> ${m[1]}`);
    }
  }

  const requiredNonMac = [
    ['body.platform-nonmacos .side-title-name', /font-weight:\s*600;/],
    ['body.platform-nonmacos .side-title .btn.small', /font-weight:\s*500;/],
    ['body.platform-nonmacos .host-group-chip.active', /font-weight:\s*500;/],
    ['body.platform-nonmacos .host-group-hd', /font-size:\s*var\(--fs-xs\);[\s\S]*font-weight:\s*500;/],
    ['body.platform-nonmacos .host-name', /font-weight:\s*500;/],
    ['body.platform-nonmacos .host-item.active .host-name', /font-weight:\s*600;/],
    ['body.platform-nonmacos #host-list.dense .host-sub .ip', /font-size:\s*var\(--fs-xs\);/],
    ['body.platform-nonmacos .rp-tab[aria-selected="true"]', /font-weight:\s*500;/],
    ['body.platform-nonmacos .ai-subbar-toggle', /font-weight:\s*500;/],
    ['body.platform-nonmacos .ai-drawer-group-title', /font-size:\s*var\(--fs-xs\);[\s\S]*font-weight:\s*500;/],
    ['body.platform-nonmacos .ai-drawer-row.active .ai-drawer-row-title', /font-weight:\s*500;/],
  ];
  for (const [sel, re] of requiredNonMac) {
    const blk = findBlock(blocks, sel);
    assert.ok(blk, `platform-overrides.css 缺少规则 ${sel}`);
    assert.match(blk.body, re, `platform-overrides.css 规则 ${sel} 内容不符合共识`);
  }
});

test('Stage 2 行为回归：glide.js 与 motion.js 同步 data-visible 并在降级测量时取整像素', async () => {
  const dom = createFakeDom();
  const { document } = dom;
  const rafs = [];
  const globals = {
    ...dom.globals,
    requestAnimationFrame: (fn) => { rafs.push(fn); return rafs.length; },
    cancelAnimationFrame: () => {},
  };

  const glide = await loadModule('src/modules/core/glide.js', { globals });
  const motion = await loadModule('src/modules/core/motion.js', { globals });

  // 1) glide.js: 初始 visible=false，降级测量 Math.round，moveTo -> true，hide -> false，重建恢复
  const list = document.createElement('div');
  list._rect = { left: 0, top: 100.2, right: 240, bottom: 400, width: 240, height: 300 };
  list.scrollTop = 10;
  document.body.appendChild(list);

  const wrap = document.createElement('div');
  list.appendChild(wrap);
  const item = document.createElement('div');
  item.className = 'row';
  item.offsetParent = wrap;
  item.offsetTop = 0;
  item.offsetHeight = 32;
  item._rect = { left: 0, top: 134.8, right: 240, bottom: 167.2, width: 240, height: 32.4 };
  wrap.appendChild(item);

  const ctrl = glide.bindGlideHighlight(list, { itemSelector: '.row' });
  const layer = list.querySelector('.nb-glide-layer');
  assert.equal(layer.dataset.visible, 'false', '初始化滑块必须标记 data-visible="false"');

  ctrl.moveTo(item);
  assert.equal(layer.dataset.visible, 'true');
  assert.equal(layer.dataset.ready, 'false');
  assert.equal(layer.style.getPropertyValue('--glide-y'), '45px', '134.8 - 100.2 + 10 = 44.6 -> Math.round = 45px');
  assert.equal(layer.style.getPropertyValue('--glide-h'), '32px', '32.4 -> Math.round = 32px');
  while (rafs.length) rafs.shift()();
  assert.equal(layer.dataset.ready, 'true');

  ctrl.hide();
  assert.equal(layer.dataset.visible, 'false', 'hide() 必须同步置 data-visible="false"');
  assert.equal(layer.dataset.ready, 'false');
  assert.equal(layer.style.getPropertyValue('--glide-o'), '0');

  // 2) motion.js syncSegmentedThumb: 降级测量 Math.round + data-visible 显隐切换
  const group = document.createElement('div');
  group._rect = { left: 10.3, top: 0, right: 200, bottom: 26, width: 190, height: 26 };
  const btnWrap = document.createElement('div');
  group.appendChild(btnWrap);
  const segBtn = document.createElement('button');
  segBtn.offsetParent = btnWrap;
  segBtn.offsetLeft = 0;
  segBtn.offsetWidth = 64;
  segBtn._rect = { left: 22.9, top: 0, right: 87.3, bottom: 26, width: 64.4, height: 26 };
  btnWrap.appendChild(segBtn);
  document.body.appendChild(group);

  const thumb = motion.syncSegmentedThumb(group, segBtn);
  assert.equal(thumb.dataset.visible, 'true');
  assert.equal(thumb.style.getPropertyValue('--seg-x'), '13px', '22.9 - 10.3 = 12.6 -> Math.round = 13px');
  assert.equal(thumb.style.getPropertyValue('--seg-w'), '64px', '64.4 -> Math.round = 64px');

  motion.syncSegmentedThumb(group, null);
  assert.equal(thumb.dataset.visible, 'false', '空激活项时 thumb 必须置 data-visible="false"');
  assert.equal(thumb.style.getPropertyValue('--seg-o'), '0');
});

test('Stage 2 行为回归：sidebar.js / tabs.js / rail-cards.js 同步 indVisible 与 pillVisible 隐藏态收口', async () => {
  const dom = createFakeDom();
  const { document } = dom;
  const rafs = [];
  const globals = {
    ...dom.globals,
    requestAnimationFrame: (fn) => { rafs.push(fn); return rafs.length; },
    cancelAnimationFrame: () => {},
  };

  // 1) sidebar.js syncHostIndicator -> data-ind-visible
  const hostList = document.createElement('nav');
  hostList.id = 'host-list';
  const row = document.createElement('div');
  row.className = 'host-item active';
  row.offsetTop = 12;
  row.offsetHeight = 44;
  hostList.appendChild(row);
  document.body.appendChild(hostList);

  const sidebarMod = await loadModule('src/modules/hosts/sidebar.js', {
    stubs: {
      'src/modules/core.js': {
        $: (sel) => document.querySelector(sel),
        api: async () => ({}),
        askConfirm: async () => true,
        bindMenuButton() {},
        closeModal() {},
        copyText: async () => true,
        hasOpenModal: () => false,
        openModal() {},
        showCtxMenu() {},
        state: { hosts: [], sessions: new Map(), settings: { ui: {} } },
        toast() {},
      },
      'src/modules/overlay-manager.js': { openOverlay() {}, closeOverlay() {} },
      'src/modules/terminal.js': { connectHost() {}, refreshPickers() {}, rankPickerHosts: (_q, list) => ({ hosts: list || [], filtered: false }) },
      'src/shared/icons.js': icons,
      'src/shared/host-util.js': hostUtil,
    },
    globals,
  });

  sidebarMod.syncHostIndicator();
  assert.equal(hostList.dataset.indVisible, 'true');
  while (rafs.length) rafs.shift()();
  assert.equal(hostList.dataset.ind, 'ready');

  row.classList.remove('active');
  sidebarMod.syncHostIndicator();
  assert.equal(hostList.dataset.indVisible, undefined, '无活动主机时必须清理 data-ind-visible');
  assert.equal(hostList.dataset.ind, undefined);

  // 2) tabs.js syncTabPill -> data-pill-visible
  const tabsEl = document.createElement('div');
  tabsEl.id = 'tabs';
  const tab = document.createElement('div');
  tab.className = 'tab active';
  tab.offsetLeft = 4;
  tab.offsetWidth = 96;
  tabsEl.appendChild(tab);
  document.body.appendChild(tabsEl);

  const tabsMod = await loadModule('src/modules/terminal/tabs.js', {
    stubs: {
      'src/modules/core.js': {
        $: (sel) => document.querySelector(sel),
        askPrompt: async () => null,
        bindMenuButton() {},
        copyText: async () => true,
        showCtxMenu() {},
        state: { tabs: new Map(), sessions: new Map(), tabSeq: 0, activeTabId: null },
        toast() {},
      },
      'src/shared/icons.js': icons,
      'src/modules/commands.js': { commandMenuItem: () => ({}) },
      'src/modules/terminal-workspace.js': { syncWorkspaceChrome() {} },
      'src/shared/host-util.js': hostUtil,
      'src/modules/rdp.js': { RDP_COMBOS: [], rdpPanesIn: () => [], sendRdpCombo() {} },
      'src/modules/vnc.js': { MAC_VNC_SHORTCUTS: [], sendVncShortcut() {}, vncPanesIn: () => [] },
    },
    globals,
  });

  tabsMod.syncTabPill();
  assert.equal(tabsEl.dataset.pillVisible, 'true');
  while (rafs.length) rafs.shift()();
  assert.equal(tabsEl.dataset.pill, 'ready');

  tab.classList.remove('active');
  tabsMod.syncTabPill();
  assert.equal(tabsEl.dataset.pillVisible, undefined, '无活动标签时必须清理 data-pill-visible');
  assert.equal(tabsEl.dataset.pill, undefined);

  // 3) rail-cards.js syncRailPill -> data-pill-visible
  const sidebar = document.createElement('aside');
  sidebar.id = 'sidebar';
  const rail = document.createElement('div');
  rail.className = 'side-rail';
  rail._rect = { left: 0, top: 0, width: 44, height: 600, right: 44, bottom: 600 };
  const hostsBtn = document.createElement('button');
  hostsBtn.id = 'rail-hosts';
  hostsBtn.className = 'btn icon rail-on';
  hostsBtn._rect = { left: 7, top: 10, width: 30, height: 30, right: 37, bottom: 40 };
  rail.appendChild(hostsBtn);
  sidebar.appendChild(rail);
  document.body.appendChild(sidebar);

  const railMod = await loadModule('src/modules/rail-cards.js', {
    stubs: {
      'src/modules/core.js': {
        state: { sessions: new Map(), activeId: null },
        toast() {},
        bindGlideHighlight: () => ({ moveTo() {}, hide() {}, sync() {}, destroy() {} }),
        runExitTransition: (_el, _cls, done) => done?.(),
        cancelExitTransition: () => false,
      },
      'src/modules/overlay-manager.js': { openOverlay() {}, closeOverlay() {}, closeOverlayGroup() {} },
      'src/shared/host-util.js': hostUtil,
      'src/shared/icons.js': icons,
      'src/modules/terminal.js': { activateSession() {} },
    },
    globals,
  });

  railMod.syncRailPill();
  assert.equal(rail.dataset.pillVisible, 'true');
  while (rafs.length) rafs.shift()();
  assert.equal(rail.dataset.pill, 'ready');

  hostsBtn.classList.remove('rail-on');
  railMod.syncRailPill();
  assert.equal(rail.dataset.pillVisible, undefined, '无激活左轨按钮时必须清理 data-pill-visible');
  assert.equal(rail.dataset.pill, undefined);
});
