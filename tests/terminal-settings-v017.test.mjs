// v0.17.0(#1-#4,#6,#7) 设置页终端分区回归:
// 默认字体栈/字号 12 单一来源、预览与真实终端对齐、WebGL 换色即时生效、
// 字号越界钳制与隐藏开关不顶动弹窗外壳。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { readAllCss } from './helpers/source-bundle.mjs';
import {
  DEFAULT_TERM_FONT_FAMILY,
  DEFAULT_TERM_FONT_SIZE,
  TERM_FONT_SIZE_MAX,
  TERM_FONT_SIZE_MIN,
  applyTermTheme,
  clampTermFontSize,
  termFontStack,
  termTheme,
} from '../src/modules/theme.js';

const read = (rel) => readFile(new URL(rel, import.meta.url), 'utf8');
// settings.js 已拆为薄门面 + settings/ 子模块:逐文件列表 + 合集,静态契约不因拆分漏检。
const readSettingsFiles = async () => {
  const dir = new URL('../src/modules/settings/', import.meta.url);
  const subs = (await readdir(dir)).filter((n) => n.endsWith('.js')).sort();
  return [
    await read('../src/modules/settings.js'),
    ...(await Promise.all(subs.map((n) => readFile(new URL(`../src/modules/settings/${n}`, import.meta.url), 'utf8')))),
  ];
};
const readSettingsBundle = async () => (await readSettingsFiles()).join('\n');

// terminal.js 已拆为薄门面 + terminal/ 子模块:同样逐文件列表 + 合集,
// 静态契约(字体栈/字号来源、xterm 实例参数)不因拆分漏检。
const readTerminalFiles = async () => {
  const dir = new URL('../src/modules/terminal/', import.meta.url);
  const subs = (await readdir(dir)).filter((n) => n.endsWith('.js')).sort();
  return [
    await read('../src/modules/terminal.js'),
    ...(await Promise.all(subs.map((n) => readFile(new URL(`../src/modules/terminal/${n}`, import.meta.url), 'utf8')))),
  ];
};
const readTerminalBundle = async () => (await readTerminalFiles()).join('\n');

const readCastPlayerFiles = async () => {
  const dir = new URL('../src/modules/cast-player/', import.meta.url);
  const subs = (await readdir(dir)).filter((n) => n.endsWith('.js')).sort();
  return [
    await read('../src/modules/cast-player.js'),
    ...(await Promise.all(subs.map((n) => readFile(new URL(`../src/modules/cast-player/${n}`, import.meta.url), 'utf8')))),
  ];
};

test('默认终端字号 12、默认等宽栈由 theme.js 单一常量导出', () => {
  assert.equal(DEFAULT_TERM_FONT_SIZE, 12);
  assert.equal(TERM_FONT_SIZE_MIN, 10);
  assert.equal(TERM_FONT_SIZE_MAX, 20);
  assert.match(DEFAULT_TERM_FONT_FAMILY, /^"SF Mono", Menlo, Consolas, "Liberation Mono", monospace$/);
  assert.equal(termFontStack(''), DEFAULT_TERM_FONT_FAMILY);
  assert.equal(termFontStack('   '), DEFAULT_TERM_FONT_FAMILY);
  assert.equal(termFontStack('undefined'), 'undefined');
  assert.equal(termFontStack('  "JetBrainsMono Nerd Font", monospace  '), '"JetBrainsMono Nerd Font", monospace');
});

test('clampTermFontSize 把越界/非法字号收敛到 [10,20],空值回落 12', () => {
  assert.equal(clampTermFontSize(120), 20);
  assert.equal(clampTermFontSize('120'), 20);
  assert.equal(clampTermFontSize(1), 10);
  assert.equal(clampTermFontSize(-5), 10);
  assert.equal(clampTermFontSize(15), 15);
  assert.equal(clampTermFontSize(12), 12);
  assert.equal(clampTermFontSize(''), 12);
  assert.equal(clampTermFontSize(0), 12);
  assert.equal(clampTermFontSize('abc'), 12);
  assert.equal(clampTermFontSize(undefined), 12);
});

test('默认字体栈/字号不再在设置、终端、回放器、HTML 里各硬写一份', async () => {
  const files = [
    ...(await readSettingsFiles()),
    ...(await readTerminalFiles()),
    ...(await readCastPlayerFiles()),
  ];
  for (const src of files) {
    assert.doesNotMatch(src, /Menlo, Consolas, "Liberation Mono", monospace/, '字体栈字面量只能留在 theme.js');
  }
  const html = await read('../src/index.html');
  assert.match(html, /id="term-preview-meta"[^>]*>· 系统默认等宽 · 12px</);
  assert.match(html, /id="term-fontsize"[^>]*value="12"/);
  assert.match(html, /<option value="">系统默认等宽<\/option>/);
  assert.doesNotMatch(html, /term-contrast-badge/, '对比度胶囊已移除');
  assert.doesNotMatch(html, /term-font-tip/, 'Nerd Font 常驻提示已移除');
  assert.doesNotMatch(html, /tp-ghost-hint/, '预览里不再有 [→ 采纳] 假标签');
  const previewScreen = html.match(/id="term-preview-screen"[\s\S]*?<\/div>\s*<\/div>/)?.[0] || '';
  assert.ok(previewScreen, '找不到终端预览块');
  assert.doesNotMatch(previewScreen, /采纳/, '预览块里不再出现真实终端没有的 [→ 采纳]');
});

test('预览样式对齐真实终端:行高 1.2、直角块光标、灰字同 .term-ghost、高度兜底', async () => {
  const css = await readAllCss(new URL('../src/style.css', import.meta.url));
  assert.doesNotMatch(css, /\.term-contrast-badge/);
  assert.doesNotMatch(css, /\.term-font-tip/);
  assert.doesNotMatch(css, /\.tp-ghost-hint/);
  const screen = css.match(/\.term-preview-screen\s*\{[^}]*\}/)?.[0] || '';
  assert.match(screen, /max-height:\s*168px;/);
  assert.match(screen, /overflow:\s*hidden;/);
  assert.match(screen, /line-height:\s*1\.2;/);
  const cursor = css.match(/\.tp-cursor\s*\{[^}]*\}/)?.[0] || '';
  assert.match(cursor, /width:\s*0\.6em;/);
  assert.match(cursor, /height:\s*1\.2em;/);
  assert.doesNotMatch(cursor, /border-radius/);
  const ghost = css.match(/\.tp-ghost\s*\{[^}]*\}/)?.[0] || '';
  assert.match(ghost, /color:\s*var\(--muted\);/);
  assert.match(ghost, /opacity:\s*0\.75;/);
  assert.match(ghost, /font-variant-ligatures:\s*none;/);
  // 预览里的彩色段不再伪加粗
  assert.doesNotMatch(css, /\.tp-(?:user|path|dir|exec|warn|err)[^{]*\{[^}]*font-weight/);
});

test('#6 开关隐藏 checkbox 锁在开关盒内,设置弹窗外壳禁止程序化滚动', async () => {
  const css = await readAllCss(new URL('../src/style.css', import.meta.url));
  const sw = css.match(/\.switch\s*\{[^}]*\}/)?.[0] || '';
  assert.match(sw, /position:\s*relative;/);
  const input = css.match(/\.switch input\[type="checkbox"\]\s*\{[^}]*\}/)?.[0] || '';
  assert.match(input, /position:\s*absolute;/);
  assert.match(input, /inset:\s*0;/);
  assert.match(input, /margin:\s*0;/);
  assert.match(css, /\.modal-card\.settings-card\s*\{[^}]*overflow:\s*clip;/);
  const body = css.match(/\.settings-body\s*\{[^}]*\}/)?.[0] || '';
  assert.match(body, /overflow:\s*clip;/);
});

test('settings.js 预览字号走钳制、字体/字号实时套到终端,取消时恢复已保存字体', async () => {
  const src = await readSettingsBundle();
  assert.match(src, /screen\.style\.fontSize = size \+ 'px'/);
  assert.match(src, /screen\.style\.fontFamily = termFontStack\(family\)/);
  assert.match(src, /if \(!stack \|\| stack === DEFAULT_TERM_FONT_FAMILY\) return '系统默认等宽'/);
  // 字体下拉/自定义输入/字号输入都要实时套到真实终端
  assert.match(src, /fontSel\?\.addEventListener\('change'[\s\S]{0,600}?applyTermFont\(\)/);
  assert.match(src, /\$\('#term-fontfamily'\)\?\.addEventListener\('input'[\s\S]{0,400}?applyTermFont\(\)/);
  assert.match(src, /sizeInput\?\.addEventListener\('input'[\s\S]{0,400}?applyTermFont\(\)/);
  assert.match(src, /sizeInput\?\.addEventListener\('blur', normalizeFontSize\)/);
  assert.match(src, /sizeInput\?\.addEventListener\('change', normalizeFontSize\)/);
  assert.match(src, /function applySavedTermFont\(\)/);
  assert.match(src, /applySavedTermFont\(\);\n\}/);
});

test('applyTermTheme: 后台已摘除标签的 .term-pane 仍随配色同步底色(单标签离屏窗格回归)', () => {
  // 单标签模式下 renderLayout() 会把非活动标签的 .term-pane 摘出 DOM,
  // 只查 document.querySelectorAll 会漏掉它们,切回标签后残留旧底色。
  const activePane = { classList: { contains: () => false }, style: {} };
  const detachedPane = { classList: { contains: () => false }, style: { background: 'rgb(7, 10, 17)' } };
  const filePane = { classList: { contains: (c) => c === 'file-pane' }, style: { background: 'rgb(20, 20, 20)' } };
  const rdpPane = { classList: { contains: (c) => c === 'rdp-pane' }, style: { background: 'rgb(30, 30, 30)' } };
  globalThis.document = {
    // DOM 里只有活动标签的窗格;离屏标签的窗格节点不在文档树中
    querySelectorAll: (sel) => (sel === '.term-pane' ? [activePane] : []),
  };
  const session = (pane) => ({ pane, term: { options: { theme: null }, rows: 24 } });
  const mockState = {
    sessions: new Map([
      ['active', session(activePane)],
      ['detached', session(detachedPane)],
      ['file', session(filePane)],
      ['rdp', session(rdpPane)],
    ]),
    settings: { terminal: { theme: 'nebula' } },
  };
  const colors = termTheme('dracula');
  try {
    applyTermTheme(colors, mockState);
    assert.equal(activePane.style.background, colors.background);
    assert.equal(detachedPane.style.background, colors.background, '后台标签的 .term-pane 也要同步,否则切回出现异色边');
    assert.equal(filePane.style.background, 'rgb(20, 20, 20)', '文件窗格保持自己的底色');
    assert.equal(rdpPane.style.background, 'rgb(30, 30, 30)', 'RDP 窗格保持自己的底色');
  } finally {
    delete globalThis.document;
  }
});

test('终端预览与实机行距显式对齐 xterm lineHeight 1.2,并注明 ANSI 16 色示例', async () => {
  const html = await read('../src/index.html');
  const css = await readAllCss(new URL('../src/style.css', import.meta.url));
  const terminal = await readTerminalBundle();
  const screen = css.match(/\.term-preview-screen\s*\{[^}]*\}/)?.[0] || '';
  assert.match(screen, /line-height:\s*1\.2;/, '预览行高应为 1.2');
  const note = css.match(/\.term-preview-note\s*\{[^}]*\}/)?.[0] || '';
  assert.ok(note, '缺少预览底部 ANSI 16 色示例轻注样式');
  const sec = html.match(/<section id="settings-sec-terminal"[\s\S]*?<\/section>/)?.[0] || '';
  assert.ok(sec.includes('<div class="term-preview-note">ANSI 16 色示例（提示符着色取决于远端 Shell 配置）</div>'), '预览块缺少 ANSI 16 色示例轻注');
  const ctor = terminal.match(/const term = new Terminal\(\{[\s\S]*?\}\);/)?.[0] || '';
  assert.ok(ctor, '找不到终实例化 new Terminal({...})');
  assert.match(ctor, /lineHeight:\s*1\.2,/, 'xterm 实例必须显式设置 lineHeight: 1.2 对齐预览');
  assert.match(ctor, /fontSize:\s*clampTermFontSize\(ts\.fontSize\)/);
  assert.match(ctor, /fontFamily:\s*termFontStack\(ts\.fontFamily\)/);
});

test('applyTermTheme: WebGL 终端清纹理图集并整屏刷新,.term-pane 背景跟随终端配色', async () => {
  const panes = [
    { className: 'term-pane', classList: { contains: (c) => c === 'term-pane' }, style: {} },
    { className: 'term-pane file-pane', classList: { contains: (c) => c === 'file-pane' }, style: {} },
  ];
  globalThis.document = {
    querySelectorAll: (sel) => (sel === '.term-pane' ? panes : []),
  };
  const refreshed = [];
  const cleared = [];
  const webglSession = {
    _webgl: { clearTextureAtlas: () => cleared.push('clear') },
    term: {
      options: { theme: null },
      rows: 24,
      refresh: (...args) => refreshed.push(args),
    },
  };
  const plainSession = {
    term: { options: { theme: null }, rows: 24, refresh: () => { throw new Error('无 WebGL 不应额外刷新'); } },
  };
  const mockState = {
    sessions: new Map([
      ['webgl', webglSession],
      ['plain', plainSession],
    ]),
    settings: { terminal: { theme: 'nebula' } },
  };
  const colors = termTheme('dracula');
  try {
    applyTermTheme(colors, mockState);
    assert.equal(webglSession.term.options.theme, colors);
    assert.equal(plainSession.term.options.theme, colors);
    assert.deepEqual(cleared, ['clear']);
    assert.deepEqual(refreshed, [[0, 23]], 'WebGL 要整屏 refresh(0, rows-1) 才能立刻换色');
    assert.equal(panes[0].style.background, colors.background);
    assert.equal(panes[1].style.background, undefined, '文件/RDP 窗格保持自己的底色');
  } finally {
    delete globalThis.document;
  }
});
