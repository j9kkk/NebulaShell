import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseImportedTheme, exportThemeJson, buildExportPayload, exportFileName,
  normalizeColorToken, parseHexOrRgba, toHex6, toHex8, contrastRatio, isDarkColor,
  fillMissingTermColors, parsePlist, IMPORT_SAMPLES,
} from '../src/modules/theme-io.js';
import { TERM_COLOR_KEYS, TERM_PALETTES, TERM_FALLBACK_COLORS, resolveTermTheme } from '../src/modules/theme.js';

test('normalizeColorToken 归一化 #rgb / 0x / 引号包裹与非法值', () => {
  assert.equal(normalizeColorToken('#ABC'), '#aabbcc');
  assert.equal(normalizeColorToken('0x1E1E2E'), '#1e1e2e');
  assert.equal(normalizeColorToken('"#f8f8f2"'), '#f8f8f2');
  assert.equal(normalizeColorToken('f8f8f2'), '#f8f8f2');
  assert.equal(normalizeColorToken('rgba(1,2,3,0.5)'), 'rgba(1,2,3,0.5)');
  assert.equal(normalizeColorToken('tomato'), null);
  assert.equal(normalizeColorToken(''), null);
});

test('contrastRatio 与 isDarkColor 按 WCAG 口径', () => {
  assert.equal(Math.round(contrastRatio('#000000', '#ffffff')), 21);
  assert.equal(contrastRatio('#777777', '#777777').toFixed(2), '1.00');
  assert.ok(contrastRatio('#0d1117', '#e6edf3') > 12);
  assert.equal(isDarkColor('#0d1117'), true);
  assert.equal(isDarkColor('#f6f8fa'), false);
  // rgba 先按底色合成再算亮度:同一个半透明白在深底上是浅色
  assert.equal(toHex6('rgba(255,255,255,0.5)'), '#808080');
  assert.deepEqual(parseHexOrRgba('#abc'), { r: 170, g: 187, b: 204 });
});

test('fillMissingTermColors 永远补齐 21 键,缺键按星云暗兜底', () => {
  const full = fillMissingTermColors({ background: '#101010', foreground: '#eeeeee' });
  assert.deepEqual(Object.keys(full).sort(), [...TERM_COLOR_KEYS].sort());
  assert.equal(full.background, '#101010');
  assert.equal(full.foreground, '#eeeeee');
  assert.equal(full.cursor, '#eeeeee');
  assert.equal(full.cursorAccent, '#101010');
  assert.equal(full.black, '#101010');
  assert.equal(full.white, '#eeeeee');
});

test('导入 NebulaShell JSON:接受 {colors} 包裹与扁平两种形状', () => {
  const wrapped = parseImportedTheme(IMPORT_SAMPLES.json);
  assert.equal(wrapped.format, 'JSON');
  assert.equal(wrapped.name, 'Monokai Pro');
  assert.equal(wrapped.colors.background, '#2d2a2e');
  assert.equal(wrapped.colors.brightCyan, '#a1efe4');
  assert.deepEqual(Object.keys(wrapped.colors).sort(), [...TERM_COLOR_KEYS].sort());

  const flat = parseImportedTheme(JSON.stringify({ name: 'flat', background: '#111111', foreground: '#dddddd', red: '#ff0000' }));
  assert.equal(flat.error, undefined);
  assert.equal(flat.colors.red, '#ff0000');
  assert.equal(flat.colors.blue, TERM_FALLBACK_COLORS.blue);
});

test('导入 JSON 的错误提示:语法错误 / 缺必需字段', () => {
  assert.match(parseImportedTheme('{ oops').error, /JSON 语法错误/);
  assert.match(parseImportedTheme('{"colors":{"red":"#ff0000"}}').error, /缺少 background 或 foreground/);
});

test('导入 Base16 YAML:映射 base00..base0F 到 21 键并取 scheme 名', () => {
  const r = parseImportedTheme(IMPORT_SAMPLES.base16);
  assert.equal(r.format, 'Base16 YAML');
  assert.equal(r.name, 'Solarized Dark');
  assert.equal(r.colors.background, '#002b36');
  assert.equal(r.colors.foreground, '#93a1a1');
  assert.equal(r.colors.red, '#dc322f');
  assert.equal(r.colors.green, '#859900');
  assert.equal(r.colors.yellow, '#b58900');
  assert.equal(r.colors.blue, '#268bd2');
  assert.equal(r.colors.magenta, '#6c71c4');
  assert.equal(r.colors.cyan, '#2aa198');
  assert.equal(r.colors.brightBlack, '#657b83');
  assert.equal(r.colors.brightWhite, '#fdf6e3');
  assert.match(parseImportedTheme('scheme: broken\nbase00: "#000000"\nbase05: not-a-color').error, /缺少 base00 \/ base05/);
});

test('导入 Alacritty TOML:primary/cursor/normal/bright 全段映射', () => {
  const r = parseImportedTheme(IMPORT_SAMPLES.alacritty);
  assert.equal(r.format, 'Alacritty TOML');
  assert.equal(r.colors.background, '#282c34');
  assert.equal(r.colors.foreground, '#abb2bf');
  assert.equal(r.colors.cursor, '#528bff');
  assert.equal(r.colors.cursorAccent, '#282c34');
  assert.equal(r.colors.red, '#e06c75');
  assert.equal(r.colors.brightWhite, '#ffffff');
  // 行尾注释不能吃掉 #rrggbb 色值
  const commented = parseImportedTheme([
    'colors:',
    '  primary:',
    '    background: "#101010"  # 底色',
    '    foreground: "#eeeeee"',
  ].join('\n'));
  assert.equal(commented.format, 'Alacritty YAML');
  assert.equal(commented.colors.background, '#101010');
  assert.match(parseImportedTheme('[colors.primary]\nforeground = "#fff"').error, /缺少 primary.background/);
});

test('导入 .itermcolors:plist 分量转 hex,Alpha<1 保留 rgba', () => {
  const r = parseImportedTheme(IMPORT_SAMPLES.itermcolors);
  assert.equal(r.format, '.itermcolors');
  assert.equal(r.colors.background, '#1a1c24');
  assert.equal(r.colors.foreground, '#d9dee6');
  assert.equal(r.colors.cursor, '#8cbfff');
  assert.equal(r.colors.red, '#ff6b6b');
  assert.equal(r.colors.green, '#3ddb96');
  assert.equal(r.colors.blue, '#6194fa');
  // 样例里没有的键由补全兜底(bright* 缺省时回落到同名标准色)
  assert.equal(r.colors.brightCyan, r.colors.cyan);
  assert.match(parseImportedTheme('<plist><dict><key>Foo</key><dict/></dict></plist>').error, /缺少 Background Color/);
});

test('parsePlist 能取出嵌套 dict,并对非 plist 文本返回 null', () => {
  const dict = parsePlist('<plist version="1.0"><dict><key>A</key><dict><key>Red Component</key><real>0.5</real></dict></dict></plist>');
  assert.equal(dict.type, 'dict');
  assert.equal(dict.children[0].value, 'A');
  assert.equal(parsePlist('not xml at all'), null);
});

test('无法识别的内容给出统一错误提示', () => {
  assert.equal(parseImportedTheme('   ').error, '请输入或选择主题文件');
  assert.match(parseImportedTheme('hello world').error, /未能识别的主题格式/);
});

test('exportThemeJson 导出完整 21 键且能被 parseImportedTheme 原样吃回', () => {
  const theme = TERM_PALETTES.find((p) => p.id === 'gruvbox-dark');
  const json = exportThemeJson({ name: theme.name, kind: theme.kind, colors: theme.colors });
  const payload = JSON.parse(json);
  assert.equal(payload.version, 1);
  assert.equal(payload.name, 'Gruvbox Dark');
  assert.equal(payload.kind, 'dark');
  assert.deepEqual(Object.keys(payload.colors), TERM_COLOR_KEYS);

  const back = parseImportedTheme(json);
  assert.equal(back.format, 'JSON');
  assert.deepEqual(back.colors, theme.colors);
});

test('buildExportPayload 对半成品主题补全并纠正 kind', () => {
  const payload = buildExportPayload({ name: '半成品', colors: { background: '#ffffff', foreground: '#000000' }, kind: 'nonsense' });
  assert.equal(payload.kind, 'dark');
  assert.equal(payload.colors.cursor, '#000000');
  assert.equal(payload.colors.black, '#ffffff');
});

test('exportFileName 去掉路径分隔符并保留中文', () => {
  assert.equal(exportFileName('我的 主题/暗:色'), '我的-主题-暗-色.json');
  assert.equal(exportFileName(''), 'theme.json');
});

test('resolveTermTheme:follow 跟外观、预设覆盖、未知 id 回落 follow', () => {
  assert.equal(resolveTermTheme('follow', 'nebula').cursor, '#5b8cff');
  assert.equal(resolveTermTheme('follow', 'light').cursor, '#0969da');
  assert.equal(resolveTermTheme('dracula', 'light').background, '#282a36');
  assert.equal(resolveTermTheme('missing', 'light').background, resolveTermTheme('follow', 'light').background);

  const custom = [{ id: 'mine', name: 'Mine', colors: { background: '#123456' } }];
  const merged = resolveTermTheme('mine', 'nebula', custom);
  assert.equal(merged.background, '#123456');
  // 自定义主题没写的键由 follow 底补齐,不会把终端变成黑屏
  assert.equal(merged.foreground, resolveTermTheme('follow', 'nebula').foreground);
});

test('toHex8:编辑器输入框用的紧凑 HEX(带 alpha)与 #rrggbbaa 往返', () => {
  // 选区这种带透明度的色值:输入框里必须是 9 个字符,不能是 rgba(...) 长串
  assert.equal(toHex8('rgba(91,140,255,0.32)'), '#5b8cff52');
  assert.equal(toHex8('rgba(91, 140, 255, 1)'), '#5b8cff');
  assert.equal(toHex8('#5b8cff52'), '#5b8cff52');
  assert.equal(toHex8('#ABC'), '#aabbcc');
  assert.equal(toHex8('#abcd'), '#aabbccdd');
  assert.equal(toHex8('tomato'), '#000000');
  // 输入框回写的 hex8 要能通过规范化,再读出来还是同一份颜色
  assert.equal(normalizeColorToken('#5b8cff52'), '#5b8cff52');
  assert.equal(normalizeColorToken('#abcd'), '#aabbccdd');
  assert.equal(toHex8(normalizeColorToken('#5b8cff52')), '#5b8cff52');
});
