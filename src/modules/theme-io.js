// 终端主题的多格式导入/导出。
//
// 纯模块:不碰 DOM、不读 state,单测直接 import(tests/theme-io.test.mjs)。
// 导入侧要吃得下四种现实里最常见的主题文件:
//   NebulaShell JSON / Base16 YAML / Alacritty TOML·YAML / iTerm2 .itermcolors(XML plist)
// 导出侧只出一种:NebulaShell JSON(自己的格式必须能被自己原样吃回去)。
//
// .itermcolors 用自带的迷你 plist 解析器而不是 DOMParser —— DOMParser 只在浏览器里
// 存在,用它会把「能不能导入」这件事锁死在 GUI 里、单测无法覆盖;plist 的子集
// (dict/key/real/integer/string)结构简单,三十行递归下降就够,且三端行为一致。
import { ANSI_COLOR_KEYS, TERM_COLOR_KEYS, TERM_FALLBACK_COLORS } from './theme.js';

const ANSI_KEYS = ANSI_COLOR_KEYS;
const DEFAULT_SELECTION = 'rgba(91,140,255,0.32)';

/// 颜色 token 归一化:#rgb→#rrggbb、0x→#、去引号;rgba() 原样保留(带透明度)。
export function normalizeColorToken(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim().replace(/^["']|["']$/g, '').replace(/^0x/i, '#');
  if (/^rgba?\(/i.test(s)) return s;
  const hex = s.startsWith('#') ? s : (/^[0-9a-f]{6}$/i.test(s) ? '#' + s : null);
  if (!hex) return null;
  const h = hex.slice(1);
  const dup = (v) => v.split('').map((c) => c + c).join('');
  if (h.length === 3 && /^[0-9a-f]{3}$/i.test(h)) return ('#' + dup(h)).toLowerCase();
  if (h.length === 4 && /^[0-9a-f]{4}$/i.test(h)) return ('#' + dup(h)).toLowerCase();
  if (h.length === 6 && /^[0-9a-f]{6}$/i.test(h)) return hex.toLowerCase();
  // #rrggbbaa:终端选区要带透明度,规范化时不能把它判成非法
  if (h.length === 8 && /^[0-9a-f]{8}$/i.test(h)) return hex.toLowerCase();
  return null;
}

/// 解析成 {r,g,b}。rgba() 的透明度按 fallbackBg 做一次合成 —— 终端底色之上才是
/// 肉眼看到的颜色,对比度必须按合成后的实色算。
export function parseHexOrRgba(color, fallbackBg = '#000000') {
  const s = String(color || '').trim().toLowerCase();
  if (s.startsWith('#')) {
    let h = s.slice(1);
    if (h.length === 3) h = h.split('').map((c) => c + c).join('');
    if (h.length >= 6) {
      return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16) };
    }
  }
  const m = s.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i);
  if (m) {
    const a = m[4] === undefined ? 1 : Math.min(1, Math.max(0, Number(m[4])));
    const bg = parseHexOrRgba(fallbackBg, '#000000');
    return {
      r: Math.round(Number(m[1]) * a + bg.r * (1 - a)),
      g: Math.round(Number(m[2]) * a + bg.g * (1 - a)),
      b: Math.round(Number(m[3]) * a + bg.b * (1 - a)),
    };
  }
  return { r: 128, g: 128, b: 128 };
}

/// 编辑器输入框展示用:统一压成 HEX(#rrggbb 或 #rrggbbaa)。
/// `rgba(91,140,255,0.32)` 这种函数式色值放进四列网格的窄输入框会被裁掉大半,
/// 原型也是用 HEX8 展示选区透明度,所以这里做一次等价压缩(仍带 alpha)。
export function toHex8(color) {
  const s = String(color || '').trim().toLowerCase();
  if (/^#[0-9a-f]{8}$/.test(s)) return s;
  // #rgb / #rgba 先按位展开成 6/8 位,免得落进 parseHexOrRgba 的合成分支
  if (/^#[0-9a-f]{3,4}$/.test(s)) {
    const h = s.slice(1);
    return '#' + h.split('').map((c) => c + c).join('');
  }
  const m = s.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/);
  // 认不出的色值退回黑色,别让 parseHexOrRgba 的灰兜底色伪装成用户选的颜色
  if (!m) return normalizeColorToken(s) ? toHex6(s) : '#000000';
  // 直接取 RGB 分量,不走 parseHexOrRgba —— 那条路会按 fallbackBg 预乘 alpha,
  // 把 rgba(91,140,255,.32) 变成发暗的 #1d2d52,透明度就丢了。
  const hex6 = '#' + [m[1], m[2], m[3]]
    .map((v) => Math.max(0, Math.min(255, Math.round(Number(v)))).toString(16).padStart(2, '0'))
    .join('');
  if (m[4] === undefined) return hex6;
  const alpha = Math.min(1, Math.max(0, Number(m[4])));
  if (!Number.isFinite(alpha) || alpha >= 1) return hex6;
  return hex6 + Math.round(alpha * 255).toString(16).padStart(2, '0');
}

export function toHex6(color) {
  const { r, g, b } = parseHexOrRgba(color);
  return '#' + [r, g, b].map((v) => Math.max(0, Math.min(255, v)).toString(16).padStart(2, '0')).join('');
}

function relLum(rgb) {
  const f = (c) => {
    const u = c / 255;
    return u <= 0.03928 ? u / 12.92 : Math.pow((u + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * f(rgb.r) + 0.7152 * f(rgb.g) + 0.0722 * f(rgb.b);
}

/// WCAG 相对对比度(1..21)。终端主题只拿它做「可读性提醒」,不做硬门禁:
/// 经典配色里 base01 之类本来就低于 4.5:1,强制改写会把预设改得不像原主题。
export function contrastRatio(c1, c2) {
  const l1 = relLum(parseHexOrRgba(c1));
  const l2 = relLum(parseHexOrRgba(c2));
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

export function isDarkColor(color) {
  return relLum(parseHexOrRgba(color)) < 0.35;
}

/// 缺键补全:导入的 JSON / 各格式里没写的键一律按星云暗兜底,
/// 保证交给 xterm 的永远是完整 21 键(缺键会让 xterm 回落到内置默认,主题看起来像坏了)。
export function fillMissingTermColors(partial = {}) {
  const base = TERM_FALLBACK_COLORS;
  const bg = partial.background || base.background;
  const fg = partial.foreground || base.foreground;
  const std = {
    black: partial.black || bg,
    red: partial.red || base.red,
    green: partial.green || base.green,
    yellow: partial.yellow || base.yellow,
    blue: partial.blue || base.blue,
    magenta: partial.magenta || base.magenta,
    cyan: partial.cyan || base.cyan,
    white: partial.white || fg,
  };
  return {
    background: bg,
    foreground: fg,
    cursor: partial.cursor || fg,
    cursorAccent: partial.cursorAccent || bg,
    selectionBackground: partial.selectionBackground || DEFAULT_SELECTION,
    ...std,
    brightBlack: partial.brightBlack || '#6b7280',
    brightRed: partial.brightRed || std.red,
    brightGreen: partial.brightGreen || std.green,
    brightYellow: partial.brightYellow || std.yellow,
    brightBlue: partial.brightBlue || std.blue,
    brightMagenta: partial.brightMagenta || std.magenta,
    brightCyan: partial.brightCyan || std.cyan,
    brightWhite: partial.brightWhite || fg,
  };
}

// ---------------------------------------------------------------- plist 解析

/// 迷你 XML plist 解析器:只认 dict/array/key/string/real/integer/true/false。
/// 返回根节点(第一个 dict)。不是合法 plist 时返回 null。
export function parsePlist(text) {
  const root = { type: 'root', children: [], value: '' };
  const stack = [root];
  const re = /<(\/?)([A-Za-z][\w:.-]*)([^>]*?)(\/?)>|([^<]+)/g;
  const LEAF = new Set(['key', 'string', 'real', 'integer', 'date', 'data']);
  let m;
  while ((m = re.exec(text))) {
    const [, closing, tag, , selfClose, textNode] = m;
    if (textNode !== undefined) {
      const t = textNode.trim();
      if (!t) continue;
      const top = stack[stack.length - 1];
      if (top.type === 'root') continue;
      top.value = top.value ? `${top.value} ${t}` : t;
      continue;
    }
    const name = tag.toLowerCase();
    if (name === 'plist' || name === 'xml' || name === 'doctype') continue;
    if (closing) {
      if (stack.length > 1 && stack[stack.length - 1].type === name) stack.pop();
      continue;
    }
    if (name === 'true' || name === 'false') {
      stack[stack.length - 1].children.push({ type: name, children: [], value: name });
      continue;
    }
    const node = { type: name, children: [], value: '' };
    stack[stack.length - 1].children.push(node);
    if (!selfClose && (name === 'dict' || name === 'array' || LEAF.has(name))) stack.push(node);
  }
  const findDict = (node) => {
    if (!node) return null;
    if (node.type === 'dict') return node;
    for (const c of node.children || []) {
      const hit = findDict(c);
      if (hit) return hit;
    }
    return null;
  };
  return findDict(root);
}

function plistDictToMap(dict) {
  const map = {};
  const kids = dict.children || [];
  for (let i = 0; i < kids.length; i += 2) {
    if (kids[i]?.type !== 'key' || !kids[i + 1]) continue;
    map[kids[i].value] = kids[i + 1];
  }
  return map;
}

/// iTerm2 的色值是三路浮点分量(0..1),不是 hex;Alpha<0.99 时保留 rgba。
function plistColorToToken(node) {
  if (!node) return null;
  const comp = plistDictToMap(node);
  const num = (k) => {
    const v = Number(comp[k]?.value);
    return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0;
  };
  const r = Math.round(num('Red Component') * 255);
  const g = Math.round(num('Green Component') * 255);
  const b = Math.round(num('Blue Component') * 255);
  const a = comp['Alpha Component'] ? num('Alpha Component') : 1;
  const hex = '#' + [r, g, b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return a < 0.99 ? `rgba(${r},${g},${b},${a.toFixed(2)})` : hex;
}

function parseItermcolors(text) {
  const dict = parsePlist(text);
  if (!dict) return { error: '未找到有效的 plist <dict> 节点' };
  const map = plistDictToMap(dict);
  const bg = plistColorToToken(map['Background Color']);
  const fg = plistColorToToken(map['Foreground Color']);
  if (!bg || !fg) return { error: '.itermcolors 缺少 Background Color 或 Foreground Color' };
  const out = {
    background: bg,
    foreground: fg,
    cursor: plistColorToToken(map['Cursor Color']) || fg,
    cursorAccent: plistColorToToken(map['Cursor Text Color']) || bg,
    selectionBackground: plistColorToToken(map['Selection Color']) || DEFAULT_SELECTION,
  };
  ANSI_KEYS.forEach((key, idx) => {
    const token = plistColorToToken(map[`Ansi ${idx} Color`]);
    if (token) out[key] = token;
  });
  return { format: '.itermcolors', name: 'iTerm2 导入主题', colors: fillMissingTermColors(out) };
}

// ---------------------------------------------------------------- 其它三种格式

function parseJsonTheme(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    return { error: `JSON 语法错误：${err.message}` };
  }
  const src = data && typeof data.colors === 'object' && data.colors ? data.colors : data;
  if (!src || !src.background || !src.foreground) return { error: 'JSON 缺少 background 或 foreground 字段' };
  const cleaned = {};
  for (const k of TERM_COLOR_KEYS) {
    const val = src[k] || (k === 'selectionBackground' ? src.selection : null);
    const token = normalizeColorToken(val);
    if (token) cleaned[k] = token;
  }
  return { format: 'JSON', name: data.name || '导入的 JSON 主题', colors: fillMissingTermColors(cleaned) };
}

function parseBase16(text) {
  const b = {};
  let schemeName = '';
  for (const line of text.split(/\r?\n/)) {
    const mScheme = line.match(/^\s*scheme\s*:\s*["']?(.+?)["']?\s*$/i);
    if (mScheme) schemeName = mScheme[1].trim();
    const m = line.match(/^\s*(base0[0-9a-f])\s*:\s*["']?([#0-9a-fx]+)["']?/i);
    if (m) b[m[1].toLowerCase()] = normalizeColorToken(m[2]);
  }
  if (!b.base00 || !b.base05) return { error: 'Base16 YAML 缺少 base00 / base05' };
  return {
    format: 'Base16 YAML',
    name: schemeName || 'Base16 导入主题',
    colors: fillMissingTermColors({
      background: b.base00,
      foreground: b.base05,
      cursor: b.base06 || b.base05,
      cursorAccent: b.base00,
      selectionBackground: b.base02 || DEFAULT_SELECTION,
      black: b.base00,
      red: b.base08,
      green: b.base0b,
      yellow: b.base0a,
      blue: b.base0d,
      magenta: b.base0e,
      cyan: b.base0c,
      white: b.base05,
      brightBlack: b.base03,
      brightRed: b.base09 || b.base08,
      brightGreen: b.base0b,
      brightYellow: b.base0a,
      brightBlue: b.base0d,
      brightMagenta: b.base0f || b.base0e,
      brightCyan: b.base0c,
      brightWhite: b.base07 || b.base06,
    }),
  };
}

function parseAlacritty(text) {
  const sections = { primary: {}, cursor: {}, selection: {}, normal: {}, bright: {} };
  let curSec = '';
  for (const rawLine of text.split(/\r?\n/)) {
    // 去掉行尾注释,但不能误伤 #rrggbb 色值
    const line = rawLine.replace(/#(?![0-9a-f]{6}).*$/i, '').trim();
    if (!line) continue;
    const tomlHead = line.match(/^\[(?:colors\.)?(primary|cursor|selection|normal|bright)\]$/i);
    if (tomlHead) { curSec = tomlHead[1].toLowerCase(); continue; }
    const yamlHead = line.match(/^(primary|cursor|selection|normal|bright)\s*:\s*$/i);
    if (yamlHead) { curSec = yamlHead[1].toLowerCase(); continue; }
    const kv = line.match(/^([a-z_]+)\s*[:=]\s*(.+)$/i);
    if (!kv || !curSec) continue;
    const token = normalizeColorToken(kv[2]);
    if (token) sections[curSec][kv[1].toLowerCase()] = token;
  }
  if (!sections.primary.background || !sections.primary.foreground) {
    return { error: 'Alacritty 配置缺少 primary.background 或 primary.foreground' };
  }
  const out = {
    background: sections.primary.background,
    foreground: sections.primary.foreground,
    cursor: sections.cursor.cursor || sections.primary.foreground,
    cursorAccent: sections.cursor.text || sections.primary.background,
    selectionBackground: sections.selection.background || DEFAULT_SELECTION,
    ...sections.normal,
  };
  for (const k of ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white']) {
    const bright = sections.bright[k];
    if (bright) out['bright' + k[0].toUpperCase() + k.slice(1)] = bright;
  }
  return {
    format: text.includes('[colors.') ? 'Alacritty TOML' : 'Alacritty YAML',
    name: 'Alacritty 导入主题',
    colors: fillMissingTermColors(out),
  };
}

/// 导入入口:按内容特征判格式(不靠扩展名 —— 用户是粘贴文本,没有文件名)。
/// 返回 {format,name,colors} 或 {error}。
export function parseImportedTheme(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return { error: '请输入或选择主题文件' };
  if (text.startsWith('{')) return parseJsonTheme(text);
  if (text.includes('<plist') || text.includes('<dict>')) return parseItermcolors(text);
  if (/base00\s*:/i.test(text) && /base05\s*:/i.test(text)) return parseBase16(text);
  if (/colors\s*[:.]/i.test(text) || /\[colors\./i.test(text)) return parseAlacritty(text);
  return { error: '未能识别的主题格式，请粘贴 JSON / Base16 YAML / Alacritty TOML·YAML / .itermcolors' };
}

// ---------------------------------------------------------------- 导出

/// 导出载荷:自带 version/name/kind/colors 与全部 21 键,能被 parseImportedTheme 原样吃回。
export function buildExportPayload({ name, colors, kind } = {}) {
  const full = fillMissingTermColors(colors || {});
  const out = {};
  for (const k of TERM_COLOR_KEYS) out[k] = full[k];
  return {
    version: 1,
    name: String(name || '未命名主题').slice(0, 60),
    kind: kind === 'light' ? 'light' : 'dark',
    colors: out,
  };
}

export function exportThemeJson(theme = {}) {
  return JSON.stringify(buildExportPayload(theme), null, 2);
}

/// 导出文件名:主题名里只保留可安全落盘的字(中文保留,路径分隔符/控制字符换成 -)。
export function exportFileName(name) {
  const safe = String(name || 'theme').trim().replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-').replace(/\s+/g, '-');
  return `${safe || 'theme'}.json`;
}

/// 导入对话框里的「填入示例」:四种格式各一份最小但合法的样例。
export const IMPORT_SAMPLES = {
  json: JSON.stringify({
    version: 1,
    name: 'Monokai Pro',
    kind: 'dark',
    colors: {
      background: '#2d2a2e', foreground: '#fcfcfa', cursor: '#ffd866', cursorAccent: '#2d2a2e',
      selectionBackground: 'rgba(115,113,122,0.6)',
      black: '#403e41', red: '#ff6188', green: '#a9dc76', yellow: '#ffd866',
      blue: '#78dce8', magenta: '#ab9df2', cyan: '#a1efe4', white: '#fcfcfa',
      brightBlack: '#727072', brightRed: '#ff6188', brightGreen: '#a9dc76', brightYellow: '#ffd866',
      brightBlue: '#78dce8', brightMagenta: '#ab9df2', brightCyan: '#a1efe4', brightWhite: '#fcfcfa',
    },
  }, null, 2),
  base16: [
    'scheme: "Solarized Dark"',
    'base00: "#002b36"',
    'base01: "#073642"',
    'base02: "#586e75"',
    'base03: "#657b83"',
    'base04: "#839496"',
    'base05: "#93a1a1"',
    'base06: "#eee8d5"',
    'base07: "#fdf6e3"',
    'base08: "#dc322f"',
    'base09: "#cb4b16"',
    'base0A: "#b58900"',
    'base0B: "#859900"',
    'base0C: "#2aa198"',
    'base0D: "#268bd2"',
    'base0E: "#6c71c4"',
    'base0F: "#d33682"',
  ].join('\n'),
  alacritty: [
    '[colors.primary]',
    'background = "#282c34"',
    'foreground = "#abb2bf"',
    '',
    '[colors.cursor]',
    'cursor = "#528bff"',
    'text = "#282c34"',
    '',
    '[colors.normal]',
    'black = "#1c1f24"',
    'red = "#e06c75"',
    'green = "#98c379"',
    'yellow = "#e5c07b"',
    'blue = "#61afef"',
    'magenta = "#c678dd"',
    'cyan = "#56b6c2"',
    'white = "#abb2bf"',
    '',
    '[colors.bright]',
    'black = "#5c6370"',
    'red = "#e06c75"',
    'green = "#98c379"',
    'yellow = "#e5c07b"',
    'blue = "#61afef"',
    'magenta = "#c678dd"',
    'cyan = "#56b6c2"',
    'white = "#ffffff"',
  ].join('\n'),
  itermcolors: [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Background Color</key><dict><key>Red Component</key><real>0.10</real><key>Green Component</key><real>0.11</real><key>Blue Component</key><real>0.14</real><key>Alpha Component</key><real>1</real></dict>',
    '  <key>Foreground Color</key><dict><key>Red Component</key><real>0.85</real><key>Green Component</key><real>0.87</real><key>Blue Component</key><real>0.90</real><key>Alpha Component</key><real>1</real></dict>',
    '  <key>Cursor Color</key><dict><key>Red Component</key><real>0.55</real><key>Green Component</key><real>0.75</real><key>Blue Component</key><real>1.00</real><key>Alpha Component</key><real>1</real></dict>',
    '  <key>Ansi 1 Color</key><dict><key>Red Component</key><real>1.00</real><key>Green Component</key><real>0.42</real><key>Blue Component</key><real>0.42</real></dict>',
    '  <key>Ansi 2 Color</key><dict><key>Red Component</key><real>0.24</real><key>Green Component</key><real>0.86</real><key>Blue Component</key><real>0.59</real></dict>',
    '  <key>Ansi 4 Color</key><dict><key>Red Component</key><real>0.38</real><key>Green Component</key><real>0.58</real><key>Blue Component</key><real>0.98</real></dict>',
    '</dict>',
    '</plist>',
  ].join('\n'),
};

export const IMPORT_SAMPLE_LABELS = {
  json: 'NebulaShell JSON',
  base16: 'Base16 YAML',
  alacritty: 'Alacritty TOML',
  itermcolors: '.itermcolors',
};
