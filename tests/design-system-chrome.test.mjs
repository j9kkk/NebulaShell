// Phase 2 Wave 2B 单元测试：Chrome / Sidebar / Rail Pop / Tabs / Workspace / SFTP / Terminal / Desktop / Toast 设计语言收敛
// Run: /home/joker/.local/bin/node --experimental-vm-modules --test tests/design-system-chrome.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFakeDom, FakeMouseEvent, loadModule } from './helpers/vm-module-loader.mjs';
import * as hostUtil from '../src/shared/host-util.js';
import * as icons from '../src/shared/icons.js';
import * as motion from '../src/modules/core/motion.js';
import * as glide from '../src/modules/core/glide.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const OWNED_CSS_FILES = [
  'src/styles/layout-titlebar.css',
  'src/styles/layout-workspace.css',
  'src/styles/layout-statusbar.css',
  'src/styles/layout-telemetry.css',
  'src/styles/sidebar.css',
  'src/styles/sidebar-rail.css',
  'src/styles/workspace-menus.css',
  'src/styles/sftp.css',
  'src/styles/sftp-transfers.css',
  'src/styles/terminal.css',
  'src/styles/terminal-search.css',
  'src/styles/terminal-split.css',
  'src/styles/desktop-panes.css',
  'src/styles/toast.css',
  'src/styles/base.css',
];

function attachMockExitAnimations(el) {
  const handles = [];
  el.getAnimations = () => {
    if (!el.classList.contains('is-closing')) return [];
    let resolveFn;
    const finished = new Promise((resolve) => { resolveFn = resolve; });
    const anim = {
      playState: 'running',
      finished,
      effect: { getTiming: () => ({ iterations: 1 }) },
      resolve() {
        anim.playState = 'finished';
        resolveFn();
      },
    };
    handles.push(anim);
    return [anim];
  };
  return handles;
}

function appendEl(parent, tag, opts = {}) {
  const doc = parent.ownerDocument || parent;
  const el = doc.createElement(tag);
  if (opts.id) el.id = opts.id;
  if (opts.cls) el.className = opts.cls;
  if (opts.text !== undefined) el.textContent = opts.text;
  if (opts.hidden) el.hidden = true;
  for (const [k, v] of Object.entries(opts.attrs || {})) el.setAttribute(k, v);
  parent.appendChild(el);
  return el;
}

async function createRailPopEnv({ reducedMotion = false } = {}) {
  const dom = createFakeDom();
  const { document, window, globals } = dom;
  window.matchMedia = (q) => ({ matches: q.includes('prefers-reduced-motion: reduce') ? reducedMotion : false });

  const sidebar = appendEl(document.body, 'aside', { id: 'sidebar' });
  sidebar._rect = { left: 0, top: 0, width: 288, height: 700, right: 288, bottom: 700 };
  sidebar.clientHeight = 700;
  const rail = appendEl(sidebar, 'div', { cls: 'side-rail' });
  rail._rect = { left: 0, top: 0, width: 44, height: 700, right: 44, bottom: 700 };
  const hostsBtn = appendEl(rail, 'button', { id: 'rail-hosts', cls: 'btn icon', attrs: { 'aria-expanded': 'true' } });
  hostsBtn._rect = { left: 7, top: 10, width: 30, height: 30, right: 37, bottom: 40 };
  const sessBtn = appendEl(rail, 'button', { id: 'rail-session-status', cls: 'rail-status', attrs: { 'aria-expanded': 'false' } });
  sessBtn._rect = { left: 7, top: 200, width: 30, height: 30, right: 37, bottom: 230 };
  let sessFocusCount = 0;
  sessBtn.focus = () => { sessFocusCount += 1; document.activeElement = sessBtn; };

  const railPop = appendEl(sidebar, 'div', { id: 'rail-pop', cls: 'rail-pop', hidden: true });
  railPop._rect = { left: 52, top: 200, width: 240, height: 140, right: 292, bottom: 340 };
  railPop.offsetHeight = 140;

  const state = {
    activeId: 's1',
    sessions: new Map([
      ['s1', { sessionId: 's1', status: 'connected', host: { id: 'h1', name: 'prod-web-1', host: '10.0.0.1' } }],
      ['s2', { sessionId: 's2', status: 'connected', host: { id: 'h2', name: 'prod-db-2', host: '10.0.0.2' } }],
    ]),
  };
  const overlayCalls = { opened: [], closed: [] };
  const activated = [];

  const mod = await loadModule('src/modules/rail-cards.js', {
    stubs: {
      'src/modules/core.js': {
        state,
        toast: () => {},
        bindGlideHighlight: glide.bindGlideHighlight,
        runExitTransition: motion.runExitTransition,
        cancelExitTransition: motion.cancelExitTransition,
      },
      'src/modules/overlay-manager.js': {
        openOverlay: (entry) => overlayCalls.opened.push(entry),
        closeOverlay: (id) => overlayCalls.closed.push(id),
        closeOverlayGroup: () => {},
      },
      'src/shared/host-util.js': hostUtil,
      'src/shared/icons.js': icons,
      'src/modules/terminal.js': {
        activateSession: (sid) => activated.push(sid),
      },
    },
    globals: {
      ...globals,
      requestAnimationFrame: (fn) => { fn(); return 1; },
      cancelAnimationFrame: () => {},
    },
  });
  mod.bindRailCards();
  return { dom, document, sidebar, sessBtn, railPop, state, overlayCalls, activated, mod, getSessFocusCount: () => sessFocusCount };
}

test('rail-pop: 绑定 bindGlideHighlight（insetX:4、单非 button 滑块）、data-motion="pop-right" 与安全退场/重开取消', async () => {
  const { document, sidebar, sessBtn, railPop, overlayCalls, getSessFocusCount } = await createRailPopEnv();
  const anims = attachMockExitAnimations(railPop);

  // 打开会话浮层
  sessBtn.dispatchEvent(new FakeMouseEvent('click', { bubbles: true }));
  assert.equal(railPop.hidden, false);
  assert.equal(railPop.getAttribute('data-motion'), 'pop-right');
  assert.equal(sidebar.classList.contains('rail-pop-open'), true);
  assert.equal(sessBtn.getAttribute('aria-expanded'), 'true');
  assert.equal(overlayCalls.opened.length, 1);

  const body = railPop.querySelector('.rp-body-session');
  assert.ok(body, '应渲染 .rp-body-session');
  assert.equal(body.classList.contains('nb-glide-host'), true);
  const layers = body.querySelectorAll('.nb-glide-layer');
  assert.equal(layers.length, 1, '仅允许单个滑块层');
  assert.equal(layers[0].tagName, 'DIV');
  assert.equal(layers[0].getAttribute('aria-hidden'), 'true');
  assert.equal(layers[0].style.getPropertyValue('--glide-x'), '4px');

  const items = body.querySelectorAll('button.rp-sess');
  assert.equal(items.length, 2, '滑块不得污染 .rp-sess 按钮数量');
  items[0].offsetTop = 4; items[0].offsetHeight = 40; items[0].offsetParent = body;
  items[1].offsetTop = 44; items[1].offsetHeight = 40; items[1].offsetParent = body;

  // 悬停第 2 项时滑块移动到 y=44px
  items[1].dispatchEvent(new FakeMouseEvent('pointerover', { bubbles: true }));
  assert.equal(layers[0].style.getPropertyValue('--glide-y'), '44px');
  assert.equal(layers[0].style.getPropertyValue('--glide-h'), '40px');
  assert.equal(layers[0].style.getPropertyValue('--glide-o'), '1');

  // 触发关闭（聚焦在浮层内部）：t=0 逻辑态立刻落位，视觉保持到动画结束
  document.activeElement = items[0];
  railPop.querySelector('[data-rp-close]').dispatchEvent(new FakeMouseEvent('click', { bubbles: true }));
  assert.equal(sessBtn.getAttribute('aria-expanded'), 'false', 't=0 立刻同步 aria-expanded=false');
  assert.equal(sessBtn.classList.contains('rail-on'), false, 't=0 立刻清除 rail-on');
  assert.equal(overlayCalls.closed.includes('rail-pop'), true, 't=0 立刻注销 overlay');
  assert.equal(getSessFocusCount(), 1, 't=0 立刻归还焦点');
  assert.equal(railPop.classList.contains('is-closing'), true, '退场期间挂 .is-closing');
  assert.equal(railPop.hidden, false, '退场动画未完成前保持 DOM 可见');
  assert.equal(anims.length, 1);

  // 退场中途重开：取消旧退场，旧动画结束后绝不误隐藏
  sessBtn.dispatchEvent(new FakeMouseEvent('click', { bubbles: true }));
  assert.equal(railPop.classList.contains('is-closing'), false, '重开必须取消 .is-closing');
  assert.equal(railPop.hidden, false);
  anims[0].resolve();
  await new Promise((r) => setImmediate(r));
  assert.equal(railPop.hidden, false, '旧退场动画回调被取消，不得误隐藏重开的浮层');

  // 再次关闭并让动画正常完成：最终隐藏并清空内容
  sessBtn.dispatchEvent(new FakeMouseEvent('click', { bubbles: true }));
  assert.equal(railPop.classList.contains('is-closing'), true);
  assert.equal(anims.length, 2);
  anims[1].resolve();
  await new Promise((r) => setImmediate(r));
  assert.equal(railPop.classList.contains('is-closing'), false);
  assert.equal(railPop.hidden, true, '退场完成后隐藏 #rail-pop');
  assert.equal(railPop.innerHTML, '', '退场完成后清空内容');
  assert.equal(sidebar.classList.contains('rail-pop-open'), false);
});

test('selection-bar & term-search: data-motion、安全退场与中途重开取消', async () => {
  const dom = createFakeDom({ innerWidth: 1200, innerHeight: 800 });
  const { document, window, globals } = dom;
  window.matchMedia = () => ({ matches: false });

  // 构建 #term-search DOM
  const termSearch = appendEl(document.body, 'div', { id: 'term-search', cls: 'hidden' });
  const searchInput = appendEl(termSearch, 'input', { id: 'term-search-input' });
  let inputFocused = 0; let inputSelected = 0;
  searchInput.focus = () => { inputFocused += 1; };
  searchInput.select = () => { inputSelected += 1; };
  const searchCount = appendEl(termSearch, 'span', { id: 'term-search-count', text: '3/5' });

  let termFocused = 0; let clearedDecorations = 0;
  const pane = appendEl(document.body, 'div');
  pane._rect = { left: 100, top: 80, width: 800, height: 384, right: 900, bottom: 464 };
  let onSel = null;
  const session = {
    sessionId: 's1',
    paneId: 'p1',
    pane,
    headless: false,
    search: { clearDecorations: () => { clearedDecorations += 1; } },
    term: {
      rows: 24,
      cols: 80,
      buffer: { active: { viewportY: 0 } },
      focus: () => { termFocused += 1; },
      getSelection: () => 'systemctl status sshd',
      onSelectionChange: (fn) => { onSel = fn; return { dispose() {} }; },
      onScroll: () => ({ dispose() {} }),
      _core: { _selectionService: { selectionEnd: [12, 4] } },
      element: { querySelector: () => ({ getBoundingClientRect: () => ({ width: 800, height: 384 }) }) },
    },
  };

  const state = {
    activeId: 's1',
    activeTabId: 't1',
    sessions: new Map([['s1', session]]),
    tabs: new Map(),
    broadcast: null,
  };

  let hub = null;
  const features = await loadModule('src/modules/terminal/features.js', {
    stubs: {
      'src/modules/core.js': {
        $: (sel) => document.querySelector(sel),
        api: async () => ({}),
        closeModal() {},
        hasOpenModal: () => false,
        openModal() {},
        state,
        toast: () => {},
        copyText: async () => true,
        prefersReducedMotion: () => false,
        runExitTransition: motion.runExitTransition,
        cancelExitTransition: motion.cancelExitTransition,
      },
      'src/shared/host-util.js': hostUtil,
      'src/modules/rdp.js': { activeRdpPane: () => null, setRdpReadOnly() {} },
      'src/modules/vnc.js': { activeVncPane: () => null, setVncReadOnly() {} },
    },
    globals,
    onModule: (resolved, mod) => { if (resolved === 'src/modules/terminal/hub.js') hub = mod.hub; },
  });
  hub.focusedPaneId = () => 'p1';

  // 1) #term-search 开合与中途重开取消
  const searchAnims = attachMockExitAnimations(termSearch);
  features.openTermSearch();
  assert.equal(termSearch.getAttribute('data-motion'), 'pop-down');
  assert.equal(termSearch.classList.contains('hidden'), false);
  assert.equal(inputFocused, 1);
  assert.equal(inputSelected, 1);

  searchCount.textContent = '2/9';
  features.closeTermSearch();
  assert.equal(clearedDecorations, 1, 't=0 立刻清除高亮装饰');
  assert.equal(termFocused, 1, 't=0 立刻归还终端焦点');
  assert.equal(searchCount.textContent, '', 't=0 立刻清空匹配计数');
  assert.equal(termSearch.classList.contains('is-closing'), true);
  assert.equal(termSearch.classList.contains('hidden'), false, '退场动画期间保持可见');
  assert.equal(searchAnims.length, 1);

  // 退场中途重开取消
  features.openTermSearch();
  assert.equal(termSearch.classList.contains('is-closing'), false);
  searchAnims[0].resolve();
  await new Promise((r) => setImmediate(r));
  assert.equal(termSearch.classList.contains('hidden'), false, '取消后旧动画回调不得隐藏搜索条');

  // 正常完成退场
  features.closeTermSearch();
  assert.equal(searchAnims.length, 2);
  searchAnims[1].resolve();
  await new Promise((r) => setImmediate(r));
  assert.equal(termSearch.classList.contains('is-closing'), false);
  assert.equal(termSearch.classList.contains('hidden'), true);

  // 2) .ai-explain-bubble data-motion="pop-up" + 安全退场 + 重开取消
  features.bindSelectionExplain(session);
  onSel();
  const bubble = document.getElementById('ai-explain-bubble');
  assert.ok(bubble);
  assert.equal(bubble.getAttribute('data-motion'), 'pop-up');
  assert.equal(bubble.classList.contains('show'), true);

  const bubbleAnims = attachMockExitAnimations(bubble);
  hub.hideExplainBubble();
  assert.equal(bubble.classList.contains('is-closing'), true);
  assert.equal(bubble.classList.contains('show'), true, '退场动画期间保留 .show');
  assert.equal(bubbleAnims.length, 1);

  // 中途重新选区：取消退场
  onSel();
  assert.equal(bubble.classList.contains('is-closing'), false);
  bubbleAnims[0].resolve();
  await new Promise((r) => setImmediate(r));
  assert.equal(bubble.classList.contains('show'), true);

  // 正常完成退场
  hub.hideExplainBubble();
  assert.equal(bubbleAnims.length, 2);
  bubbleAnims[1].resolve();
  await new Promise((r) => setImmediate(r));
  assert.equal(bubble.classList.contains('is-closing'), false);
  assert.equal(bubble.classList.contains('show'), false);
});

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function parseTopBlocks(css) {
  const clean = stripComments(css);
  const blocks = [];
  let i = 0;
  while (i < clean.length) {
    const brace = clean.indexOf('{', i);
    if (brace < 0) break;
    const head = clean.slice(i, brace).trim();
    let depth = 1;
    let j = brace + 1;
    while (j < clean.length && depth > 0) {
      if (clean[j] === '{') depth += 1;
      else if (clean[j] === '}') depth -= 1;
      j += 1;
    }
    const body = clean.slice(brace + 1, j - 1);
    if (head.startsWith('@media') || head.startsWith('@container')) {
      blocks.push(...parseTopBlocks(body));
    } else if (!head.startsWith('@keyframes')) {
      blocks.push({ selector: head, body });
    }
    i = j;
  }
  return blocks;
}

test('CSS 收敛契约（15 个自有样式文件）：零裸 :active scale、零硬切 :hover、关键帧去重与微按钮按压', async () => {
  const contents = new Map();
  for (const rel of OWNED_CSS_FILES) {
    contents.set(rel, await readFile(path.join(ROOT, rel), 'utf8'));
  }

  // 1) 零裸 :active scale(0.9x)
  const bareActiveScaleHits = [];
  for (const [rel, css] of contents) {
    for (const block of parseTopBlocks(css)) {
      if (!/:active\b/.test(block.selector)) continue;
      if (/scale\(\s*0?\.\d+\s*\)/.test(block.body)) {
        bareActiveScaleHits.push(`${rel}: ${block.selector} -> ${block.body.trim()}`);
      }
    }
  }
  assert.deepEqual(bareActiveScaleHits, [], `存在裸 :active scale 字面量:\n${bareActiveScaleHits.join('\n')}`);

  // 2) 零硬切 :hover（凡 :hover 修改 background/border-color/color，必须在自有样式中有 transition 声明）
  const hardCutHits = [];
  for (const [rel, css] of contents) {
    const blocks = parseTopBlocks(css);
    const hasTransition = (sel) => {
      const normalized = sel.replace(/\s+/g, ' ').trim();
      return blocks.some((b) => {
        if (!/\btransition\s*:/.test(b.body)) return false;
        return b.selector.split(',').some((part) => {
          const p = part.replace(/\s+/g, ' ').trim();
          return p === normalized || normalized.endsWith(` ${p}`) || p.endsWith(` ${normalized}`);
        });
      });
    };
    for (const block of blocks) {
      if (!/:hover\b/.test(block.selector)) continue;
      if (/:not\(:hover\)/.test(block.selector)) continue;
      const mutatesVisual = /\b(?:background|background-color|border-color|color)\s*:/.test(block.body);
      if (!mutatesVisual) continue;
      const hasInlineTransition = /\btransition(?:-duration)?\s*:/.test(block.body);
      if (hasInlineTransition) continue;
      // 跳过由兄弟/基类声明 transition 的兜底规则（如 :not(.nb-glide-host) 悬停兜底、状态覆盖如 #btn-disconnect/.copied）
      const baseCandidate = block.selector
        .split(',')[0]
        .replace(/:is\([^)]*:hover[^)]*\)/g, '')
        .replace(/:hover\b/g, '')
        .replace(/:not\([^)]*\)/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (hasTransition(baseCandidate)) continue;
      if (/\.copied\b|#btn-disconnect\b/.test(block.selector)) continue;
      hardCutHits.push(`${rel}: ${block.selector}`);
    }
  }
  assert.deepEqual(hardCutHits, [], `存在硬切 :hover 规则:\n${hardCutHits.join('\n')}`);

  // 3) 关键帧去重：无 fp-pulse / rail-pop-in / animation: pulse
  for (const [rel, css] of contents) {
    const clean = stripComments(css);
    assert.equal(/@keyframes\s+fp-pulse\b/.test(clean), false, `${rel} 不得保留重复 @keyframes fp-pulse`);
    assert.equal(/@keyframes\s+rail-pop-in\b/.test(clean), false, `${rel} 不得保留重复 @keyframes rail-pop-in`);
    assert.equal(/\banimation\s*:\s*fp-pulse\b/.test(clean), false, `${rel} 应改用 nb-pulse`);
    assert.equal(/\banimation\s*:\s*pulse\b/.test(clean), false, `${rel} 应改用 nb-pulse`);
  }

  // 4) 定向结构契约：#rail-pop / #term-search / .ai-explain-bubble / 微按钮按压
  const railCss = contents.get('src/styles/sidebar-rail.css');
  assert.match(railCss, /#sidebar\s+\.rail-pop\s*\{[^}]*box-shadow:\s*var\(--shadow-pop\)/s);
  assert.match(railCss, /\.rp-sess\s*\{[^}]*z-index:\s*var\(--z-base\)/s);
  assert.match(railCss, /\.rp-body-session:not\(\.nb-glide-host\)\s+\.rp-sess:hover/);

  const termSearchCss = contents.get('src/styles/terminal-search.css');
  assert.match(termSearchCss, /#term-search\s*\{[^}]*box-shadow:\s*var\(--shadow-pop\)/s);
  assert.match(termSearchCss, /\.ai-explain-bubble\.show\[data-placement="bottom"\]\.is-closing/);

  const titlebarCss = contents.get('src/styles/layout-titlebar.css');
  const workspaceCss = contents.get('src/styles/layout-workspace.css');
  const sidebarCss = contents.get('src/styles/sidebar.css');
  const menusCss = contents.get('src/styles/workspace-menus.css');
  assert.match(titlebarCss, /\.win-ctl:active:not\(:disabled\)\s*\{\s*transform:\s*scale\(var\(--press-scale-sm\)\)/);
  assert.match(workspaceCss, /\.tab-close:active:not\(:disabled\)\s*\{\s*transform:\s*scale\(var\(--press-scale-sm\)\)/);
  assert.match(sidebarCss, /\.host-actions\s+button:active:not\(:disabled\)\s*\{\s*transform:\s*scale\(var\(--press-scale-sm\)\)/);
  assert.match(menusCss, /\.ctx-row-action:active:not\(:disabled\)\s*\{\s*transform:\s*scale\(var\(--press-scale-sm\)\)/);
  assert.match(menusCss, /\.pane-toolbar\s+:is\(\.pane-close-btn,\s*\.pane-zoom-btn\):active:not\(:disabled\)\s*\{\s*transform:\s*scale\(var\(--press-scale-sm\)\)/);
});
