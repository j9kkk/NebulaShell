// 左轨（.side-rail）入口契约：一个图标一件事。
//
// 这条契约的由来：此前「主机」图标是唯一会改变布局的入口，而且随状态换壳 ——
// 展开态点=收起侧栏（终端变宽），收起态点=浮一张 264px 停靠卡（布局不动）。
// 同为左轨，其余图标却都是"打开一个界面"（模态/浮层/右侧面板），于是同一个图标、
// 同一次点按，一次是"布局变化"、一次是"弹窗"。用户无从预测。
// 更糟的是顶栏还各有一颗同名开关（#btn-sidebar-toggle / #btn-ai-toggle），
// 同一个动作在两个常驻位置并排出现。
//
// 现在定死三条规则（改动任何一条都需要同步本文与 CHANGELOG）：
//   R1  左轨「主机」= 侧栏开关，且只有这一件事：直绑 data-command="panel.sidebar"
//       （走命令注册表 → entry.js 的 toggleSidebar），自己不改 class、不写宽度、
//       不另开表面、不转发到别的按钮。展开态点=收起，收起态点=展开。
//   R2  其余左轨按钮 = 打开某功能界面（modal / popover / 右侧面板），
//       一律不改变窗口框架尺寸（不切侧栏、不切右侧栏宽度）。
//   R3  左轨上区顺序固定：主机 → 常用命令 → 命令历史 → 批量执行 → 端口转发。
// 旧「停靠卡」实现（sidebar-peek.js / .peek-open / --side-dock-w）已删除，不得复活。
// 顶栏的两个同名开关已删除，不得复活。
//
// Run: node --experimental-vm-modules --test tests/rail-entries.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, access } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readAllCss } from './helpers/source-bundle.mjs';
import { createFakeDom, loadModule } from './helpers/vm-module-loader.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFile(path.join(root, rel), 'utf8');

/// 左轨按钮的静态清单：截到 .side-panel 结束（侧栏本体里的按钮不属于左轨）。
function railMarkup(html) {
  const start = html.indexOf('<div class="side-rail"');
  const end = html.indexOf('<div class="side-panel"');
  assert.ok(start > 0 && end > start, 'index.html 里找不到 .side-rail / .side-panel');
  return html.slice(start, end);
}

/// 右轨按钮的静态清单：#right-rail 独立浮岛。
function rightRailMarkup(html) {
  const start = html.indexOf('<aside id="right-rail"');
  const end = html.indexOf('</aside>', start);
  assert.ok(start > 0 && end > start, 'index.html 里找不到 #right-rail');
  return html.slice(start, end + '</aside>'.length);
}

function railButtons(markup) {
  return [...markup.matchAll(/<button\b[^>]*>/g)].map((m) => {
    const tag = m[0];
    const attr = (name) => {
      const found = tag.match(new RegExp(`\\b${name}="([^"]*)"`));
      return found ? found[1] : null;
    };
    return { tag, id: attr('id'), command: attr('data-command'), expanded: attr('aria-expanded') };
  });
}

// 左轨里没有走 data-command 的按钮，必须各自有显式的处理器（在哪个模块里写清）。
const EXPLICIT = {
  'rail-session-status': { module: 'src/modules/rail-cards.js', why: '活动会话浮层' },
  'rail-transfers': { module: 'src/modules/file-transfer/popover.js', why: '传输任务浮层' },
};

test('R1 左右轨每个可见按钮都有归属：要么 data-command 命中注册表，要么登记在显式处理器清单里', async () => {
  const [html, entry] = await Promise.all([read('src/index.html'), read('src/modules/entry/command-registry.js')]);
  const leftButtons = railButtons(railMarkup(html));
  const rightButtons = railButtons(rightRailMarkup(html));
  assert.ok(leftButtons.length >= 8, `左轨按钮数量异常:${leftButtons.length}`);
  assert.equal(rightButtons.length, 2, `右轨按钮数量异常:${rightButtons.length}`);
  for (const btn of [...leftButtons, ...rightButtons]) {
    assert.ok(btn.id, `<button> 缺 id，无法定位:${btn.tag}`);
    if (btn.command) {
      assert.ok(entry.includes(`registerCommand('${btn.command}'`),
        `#${btn.id} 的 data-command='${btn.command}' 在 entry/command-registry.js 里没有注册`);
      continue;
    }
    const owner = EXPLICIT[btn.id];
    assert.ok(owner, `#${btn.id} 既没有 data-command，也不在显式处理器清单里 —— 会变成死按钮`);
    const source = await read(owner.module);
    assert.ok(source.includes(btn.id), `#${btn.id} 的显式处理器不在 ${owner.module}（登记的语义:${owner.why}）`);
  }
});

test('R1 左轨「主机」只做侧栏开关：直绑 panel.sidebar，不转发、不自己改 class / 宽度 / 另开表面', async () => {
  const [html, rail, entry] = await Promise.all([
    read('src/index.html'), read('src/modules/rail-cards.js'), read('src/modules/entry/resizers.js'),
  ]);
  const hosts = railButtons(railMarkup(html)).find((b) => b.id === 'rail-hosts');
  assert.equal(hosts.command, 'panel.sidebar', '「主机」按钮必须直绑 data-command="panel.sidebar"');
  // 不再有转发 hack：rail-cards.js 不许再点别的按钮
  assert.equal(/btn-sidebar-toggle/.test(rail), false, '顶栏开关已下线，左轨不得再转发到它');
  assert.equal(/rail-hosts'\)\?\.addEventListener\('click'/.test(rail), false,
    '「主机」按钮已由命令注册表统一绑定，rail-cards.js 不得再挂第二套 click');
  // 侧栏收起/展开的唯一实现在 toggleSidebar 一处
  assert.match(entry, /function toggleSidebar\(\)[\s\S]*classList\.toggle\('collapsed'/, 'toggleSidebar 不见了或被搬家');
});

test('R3 左轨上区/下区与右轨顺序固定：左轨(主机→常用命令→命令历史→批量执行→端口转发 | 传输任务→设置)、右轨(AI 助手→主机监控)', async () => {
  const html = await read('src/index.html');
  const ids = railButtons(railMarkup(html)).map((b) => b.id);
  assert.deepEqual(ids.slice(0, 5), ['rail-hosts', 'rail-commands', 'rail-history', 'rail-batch', 'rail-forwards'],
    '左轨上区顺序被改动：命令历史必须紧邻常用命令，批量执行随后');
  // 下区固定工具区（AI 助手已迁至右侧独立动作轨 #right-rail）
  assert.deepEqual(ids.filter((id) => ['rail-transfers', 'rail-ai', 'rail-settings'].includes(id)),
    ['rail-transfers', 'rail-settings'], '左轨下区工具顺序:传输任务 → 设置');
  const rightHtml = rightRailMarkup(html);
  const rightBtns = railButtons(rightHtml);
  assert.deepEqual(rightBtns.map((b) => b.id), ['rail-ai', 'rail-monitor'], '右轨顺序:AI 助手 → 主机监控');
  assert.deepEqual(rightBtns.map((b) => b.command), ['panel.ai', 'panel.monitor'], '右轨命令绑定:panel.ai → panel.monitor');
  assert.ok(rightHtml.includes('id="rail-mon-dot"'), '右轨监控按钮缺少全局告警角标 #rail-mon-dot');
});

test('R2 常驻 Chrome 零重复：顶栏无面板开关，左轨仅 panel.sidebar，右轨仅 panel.ai 与 panel.monitor', async () => {
  const html = await read('src/index.html');
  const rail = railMarkup(html);
  const rightRail = rightRailMarkup(html);
  const buttons = railButtons(rail);
  const rightButtons = railButtons(rightRail);
  const togglers = buttons.filter((b) => b.command === 'panel.sidebar');
  assert.deepEqual(togglers.map((b) => b.id), ['rail-hosts'], '侧栏开关只能有「主机」一个常驻入口');
  const ai = rightButtons.filter((b) => b.command === 'panel.ai');
  assert.deepEqual(ai.map((b) => b.id), ['rail-ai'], 'AI 助手只能有「右轨 #rail-ai」一个常驻入口');
  const monitor = rightButtons.filter((b) => b.command === 'panel.monitor');
  assert.deepEqual(monitor.map((b) => b.id), ['rail-monitor'], '主机监控只能有「右轨 #rail-monitor」一个常驻入口');
  // 顶栏里不许再出现这两个开关
  const titlebar = html.slice(html.indexOf('<header id="titlebar"'), html.indexOf('</header>'));
  for (const dead of ['btn-sidebar-toggle', 'btn-ai-toggle']) {
    assert.equal(titlebar.includes(dead), false, `顶栏仍残留 #${dead}`);
  }
  // 常驻 Chrome 里同一 data-command 最多出现一次 —— 四个区域合并成一个集合去重:
  // 同一命令在顶栏/左轨/右轨/状态栏各来一颗也必须被这条门禁抓住(G-3 跨区去重)。
  const zones = [
    ['#titlebar', titlebar],
    ['.side-rail', rail],
    ['#right-rail', rightRail],
    ['#statusbar', html.slice(html.indexOf('<div id="statusbar"'), html.indexOf('</main>'))],
  ];
  const appearances = new Map();
  for (const [zone, text] of zones) {
    for (const m of text.matchAll(/data-command="([^"]+)"/g)) {
      if (!appearances.has(m[1])) appearances.set(m[1], []);
      appearances.get(m[1]).push(zone);
    }
  }
  const dupes = [...appearances.entries()].filter(([, where]) => where.length > 1)
    .map(([id, where]) => `${id} @ ${where.join(' + ')}`);
  assert.deepEqual(dupes, [], `常驻 Chrome 跨区出现重复入口:${dupes.join('; ')}`);
  // 收起态下左轨按钮的 aria-expanded 只出现在侧栏开关和会话胶囊上
  const expandedIds = buttons.filter((b) => b.expanded !== null).map((b) => b.id).sort();
  assert.deepEqual(expandedIds, ['rail-hosts', 'rail-session-status'],
    'aria-expanded 只属于「侧栏开关」与「活动会话浮层」两个可开合入口');
});

test('停靠卡（peek）不得复活：sidebar-peek.js / .peek-open / --side-dock-w 全部下线', async () => {
  await assert.rejects(access(path.join(root, 'src/modules/sidebar-peek.js')), 'src/modules/sidebar-peek.js 已删除，不能重新引入');
  const [css, html, rail, entry] = await Promise.all([
    readAllCss(path.join(root, 'src/style.css')), read('src/index.html'), read('src/modules/rail-cards.js'), read('src/modules/entry.js'),
  ]);
  const sources = { 'src/style.css': css, 'src/index.html': html, 'src/modules/rail-cards.js': rail, 'src/modules/entry.js': entry };
  for (const [name, text] of Object.entries(sources)) {
    for (const needle of ['peek-open', 'side-dock-w', 'sidebar-peek']) {
      assert.ok(!text.includes(needle), `${name} 里仍有 ${needle}：收起态只能展开侧栏，不能再浮停靠卡`);
    }
  }
});

test('右轨 #right-rail 几何、浮层退场位移、滑块与告警点同步契约', async () => {
  const [css, rpJs, drawerJs, resizersJs] = await Promise.all([
    readAllCss(path.join(root, 'src/style.css')),
    read('src/modules/right-panel.js'),
    read('src/modules/monitor/drawer.js'),
    read('src/modules/entry/resizers.js'),
  ]);
  assert.match(css, /--right-rail-w:\s*38px;/, 'tokens.css 定义 --right-rail-w: 38px');
  assert.match(css, /\.right-rail\s*\{[^}]*margin-left:\s*6px;[^}]*z-index:\s*var\(--z-drawer-overlay\)/, '右轨独立浮岛 6px 左间距且位于抽屉浮层之上');
  assert.match(css, /\.right-rail \[data-tip\]::after\s*\{[^}]*right:\s*calc\(100% \+ 9px\)/, '右轨 tooltip 向左展开');
  assert.match(css, /body\.rp-overlay #ai-panel\s*\{[^}]*right:\s*calc\(var\(--right-rail-w\) \+ 12px\)/, '浮层态避让右轨');
  assert.match(css, /body\.rp-overlay #ai-panel\.hidden\s*\{[^}]*translateX\(calc\(100% \+ var\(--right-rail-w\) \+ 18px\)\)/, '浮层态退场完全清出右轨');
  assert.match(rpJs, /triggers:\s*\(\) => \['#rail-ai', '#rail-monitor', '#monitor-bar'\]/, '浮层触发器包含右轨双按钮');
  assert.match(rpJs, /export function syncRightRailPill\(\)/, 'right-panel.js 维护右轨滑块指示条');
  assert.match(drawerJs, /\$\('#rail-mon-dot'\)/, 'renderMonitorDot 同步右轨告警角标 #rail-mon-dot');
  assert.match(resizersJs, /#sidebar, #ai-panel, #right-rail/, 'resizers otherWidth 计入右轨宽度');
});

test('resizers.js 拖拽上限：rp-overlay 下不扣浮层 #ai-panel 宽度，且计入 #right-rail 宽度与 6px margin-left', async () => {
  const { document, window, globals } = createFakeDom();
  const makeBox = (id, width, { marginLeft = '0px', minWidth = '224px', maxWidth = '600px' } = {}) => {
    const el = document.createElement('aside');
    el.id = id;
    el.getBoundingClientRect = () => ({ left: 0, top: 0, width, height: 600, right: width, bottom: 600 });
    el._cs = { minWidth, maxWidth, marginLeft };
    document.body.appendChild(el);
    return el;
  };
  const sidebar = makeBox('sidebar', 288, { minWidth: '224px', maxWidth: '500px' });
  const grip = document.createElement('div');
  grip.id = 'sidebar-resizer';
  grip.getBoundingClientRect = () => ({ left: 288, top: 0, width: 6, height: 600, right: 294, bottom: 600 });
  document.body.appendChild(grip);
  const aiPanel = makeBox('ai-panel', 340, { minWidth: '260px', maxWidth: '600px' });
  const rightRail = makeBox('right-rail', 38, { marginLeft: '6px' });

  window.innerWidth = 980;
  globals.getComputedStyle = (el) => el._cs || {};
  globals.requestAnimationFrame = (fn) => { fn(0); return 1; };
  globals.cancelAnimationFrame = () => {};

  const noop = () => {};
  const resizers = await loadModule('src/modules/entry/resizers.js', {
    stubs: {
      'src/modules/core.js': { $: (sel) => document.querySelector(sel), hasOpenModal: () => false },
      'src/modules/core/motion.js': { prefersReducedMotion: () => true },
      'src/modules/core/resize-gate.js': {
        beginLayoutResize: noop,
        cancelPanelLayoutTransition: noop,
        endLayoutResize: noop,
        hasPendingPanelTransition: () => false,
        isLayoutResizing: () => false,
        runPanelLayoutTransition: (_el, fn) => fn(),
      },
      'src/modules/overlay-manager.js': { closeAllOverlays: noop },
      'src/modules/commands.js': { refreshCommandStates: noop },
      'src/modules/terminal.js': { fitAllVisible: noop, scheduleResizeSync: noop, scheduleWorkspaceLayout: noop },
      'src/modules/rail-cards.js': { closeRailCard: noop, refreshRailState: noop },
    },
    globals,
  });
  resizers.setupResizers();

  const dragSidebarTo = (deltaX) => {
    const down = new window.Event('pointerdown', { bubbles: true, cancelable: true });
    down.clientX = 288;
    down.pointerId = 1;
    grip.dispatchEvent(down);
    const move = new window.Event('pointermove', { bubbles: true });
    move.clientX = 288 + deltaX;
    grip.dispatchEvent(move);
    const up = new window.Event('pointerup', { bubbles: true });
    up.clientX = 288 + deltaX;
    grip.dispatchEvent(up);
  };

  // 场景 A：rp-overlay 打开且 #ai-panel 可见（340px 浮层脱离文档流），向右拖 40px 应放宽到 328px，不得被错扣成收缩
  document.body.classList.add('rp-overlay');
  aiPanel.classList.remove('hidden');
  dragSidebarTo(40);
  assert.equal(sidebar.style.width, '328px', 'rp-overlay 下向右拖拽侧栏应正常变宽而非收缩');

  // 场景 B：停靠态（非 overlay），#ai-panel=340 + #right-rail=38 + marginLeft=6 => otherWidth=384
  // viewportLimit = 980 - 384 - 340 = 256px（计入 6px margin-left，否则会多算出 262px）
  document.body.classList.remove('rp-overlay');
  sidebar.style.width = '';
  dragSidebarTo(200);
  assert.equal(sidebar.style.width, '256px', '停靠态上限须计入 #right-rail 的 38px 宽与 6px margin-left');
  assert.ok(rightRail.isConnected);
});
