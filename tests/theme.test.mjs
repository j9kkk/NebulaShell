import test from 'node:test';
import assert from 'node:assert/strict';
import { THEMES, TERM_PALETTES, TERM_COLOR_KEYS, TERM_FALLBACK_COLORS, FOLLOW_PALETTE_ID, findTermPalette, resolveTermTheme, termTheme, applyTheme, v } from '../src/modules/theme.js';

test('THEMES 提供标准的两套主题定义', () => {
  assert.equal(THEMES.length, 2);
  const ids = THEMES.map((t) => t.id);
  assert.deepEqual(ids, ['nebula', 'light']);
});

test('termTheme 按键名正确解析各主题调色板', () => {
  const nebula = termTheme('nebula');
  assert.equal(nebula.cursor, '#5b8cff');

  const light = termTheme('light');
  assert.equal(light.cursor, '#0969da');
  assert.equal(light.background, '#f6f8fa');

  // 未知主题回退到 nebula
  const fallback = termTheme('non-existent');
  assert.equal(fallback.cursor, '#5b8cff');
});

test('termTheme 读取 state.settings.terminal.theme', () => {
  const mockState = {
    settings: {
      terminal: { theme: 'light' },
    },
  };
  const theme = termTheme(null, mockState);
  assert.equal(theme.background, '#f6f8fa');
});

test('applyTheme 同步更新 document.dataset.theme 与所有活跃会话', () => {
  const dummyDoc = {
    documentElement: {
      dataset: {},
      style: {},
    },
  };
  globalThis.document = dummyDoc;

  const mockSession1 = {
    term: { options: { theme: null } },
  };
  const mockSession2 = {
    term: { options: { theme: null } },
  };
  const mockState = {
    sessions: new Map([
      ['s1', mockSession1],
      ['s2', mockSession2],
    ]),
    settings: { terminal: { theme: 'nebula' } },
  };

  const applied = applyTheme('light', mockState);
  assert.equal(applied, 'light');
  assert.equal(dummyDoc.documentElement.dataset.theme, 'light');
  assert.equal(mockSession1.term.options.theme.cursor, '#0969da');
  assert.equal(mockSession2.term.options.theme.cursor, '#0969da');

  delete globalThis.document;
});

test('applyTheme 把原生窗口外观同步为主题的深浅色(macOS 红绿灯按它绘制深/浅款)', async () => {
  for (const t of THEMES) assert.ok(['dark', 'light'].includes(t.appearance), `主题 ${t.id} 缺 appearance`);

  const calls = [];
  globalThis.document = { documentElement: { dataset: {}, style: {} } };
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' });
  globalThis.window = { nebula: { setAppearance: async (appearance) => { calls.push(appearance); } } };
  const mockState = { sessions: new Map(), settings: { terminal: { theme: 'nebula' } } };

  applyTheme('light', mockState);
  applyTheme('nebula', mockState);
  applyTheme('non-existent', mockState); // 未知主题回退 nebula → 深色
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(calls, ['light', 'dark', 'dark']);

  // 原生侧失败不影响 DOM 换肤
  globalThis.window = { nebula: { setAppearance: () => { throw new Error('boom'); } } };
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.equal(applyTheme('light', mockState), 'light');
    assert.equal(globalThis.document.documentElement.dataset.theme, 'light');
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally {
    console.warn = warn;
    delete globalThis.window;
    delete globalThis.getComputedStyle;
    delete globalThis.document;
  }
});

test('style.css 包含完整的两套主题定义与核心语义变量', async () => {
  const { readFile } = await import('node:fs/promises');
  const css = await readFile(new URL('../src/style.css', import.meta.url), 'utf8');

  // 必须声明的两套主题选择器，且已彻底移除 forest
  assert.match(css, /\[data-theme="nebula"\]/);
  assert.match(css, /\[data-theme="light"\]/);
  assert.doesNotMatch(css, /\[data-theme="forest"\]/);

  // 核心语义变量在两套主题中均有定义
  const requiredTokens = [
    '--bg:', '--bg2:', '--panel:', '--border:', '--border-hover:',
    '--text:', '--muted:', '--accent:', '--accent2:', '--danger:', '--warn:',
    '--titlebar-bg:', '--color-scheme:', '--surface-hover:', '--hover-bg:',
    '--active-bg:', '--btn-primary-bg:', '--btn-primary-text:',
    '--ai-user-bubble:', '--ai-user-text:', '--modal-backdrop:',
    '--card-shadow:', '--menu-shadow:', '--scrollbar-thumb-hover:',
    '--tab-active-bg:', '--tab-active-border:', '--tab-active-indicator:',
    '--tab-active-shadow:', '--tab-inactive-bg:',
  ];

  for (const token of requiredTokens) {
    const matches = css.match(new RegExp(token.replace(':', '\\:'), 'g')) || [];
    assert.ok(matches.length >= 2, `变量 ${token} 必须在全部两套主题中定义 (当前出现 ${matches.length} 次)`);
  }
});

test('TERM_PALETTES 提供 9 套高对比经典预设(follow 由外观派生,不在表里)', () => {
  assert.equal(TERM_PALETTES.length, 9);
  assert.deepEqual(
    TERM_PALETTES.map((p) => p.id),
    ['dracula', 'tokyo-night', 'gruvbox-dark', 'gruvbox-light', 'solarized-dark', 'solarized-light', 'one-dark', 'nord', 'catppuccin-mocha'],
  );
  assert.equal(FOLLOW_PALETTE_ID, 'follow');
  // 每套预设 21 键齐全:背景/前景/光标/光标强调/选区 + 16 色,且都是合法色值
  for (const preset of TERM_PALETTES) {
    for (const key of TERM_COLOR_KEYS) {
      const value = preset.colors[key];
      assert.ok(typeof value === 'string' && value.length > 0, `${preset.id}.${key} 缺失`);
      assert.match(value, /^(#[0-9a-f]{3,8}|rgba?\([^)]*\))$/, `${preset.id}.${key} 不是合法色值: ${value}`);
    }
    assert.equal(Object.keys(preset.colors).length, 21, `${preset.id} 应恰好 21 个色键`);
  }
  assert.equal(findTermPalette('nord').name, 'Nord');
  assert.equal(findTermPalette('nope'), null);
});

test('resolveTermTheme:follow 跟随应用外观,预设/自定义各取各的,未知 id 回落 follow', () => {
  // follow:应用外观换深浅,终端配色跟着换
  assert.deepEqual(resolveTermTheme('follow', 'nebula', []), termTheme('nebula'));
  assert.deepEqual(resolveTermTheme('follow', 'light', []), termTheme('light'));
  // 预设:与应用外观无关,深色外观下也能选 Solarized Light
  const solar = resolveTermTheme('solarized-light', 'nebula', []);
  assert.equal(solar.background, findTermPalette('solarized-light').colors.background);
  assert.deepEqual(resolveTermTheme('solarized-light', 'light', []), solar);
  // 自定义主题:整份照用,缺的键由预设兜底且 bright* 回落同名标准色
  const custom = [{ id: 'c1', name: '夜航', kind: 'dark', colors: { background: '#010203', foreground: '#fefefe', red: '#ff0000' } }];
  const r = resolveTermTheme('c1', 'light', custom);
  assert.equal(r.background, '#010203');
  assert.equal(r.red, '#ff0000');
  // 缺的键由当前外观基准补齐(保留浅色外观里的亮红,而不是把它变成和 red 一样的红):
  // 导入路径在解析阶段就已把 21 键补全(theme-io.fillMissingTermColors),
  // 这里的兜底只服务手写缺键的 JSON,宁可少改也不要把两档色挤成同一色。
  assert.equal(r.blue, termTheme('light').blue);
  assert.equal(r.brightRed, termTheme('light').brightRed);
  // 未知 id:回落到 follow(而不是继续用上一个主题)
  assert.deepEqual(resolveTermTheme('deleted-theme', 'light', custom), termTheme('light'));
});
