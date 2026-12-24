// 统一配色主题系统:应用外观与终端配色在此解耦,单一事实源。
//
// 两层结构:
//   THEMES        应用 UI 外观(只驱动 data-theme 与原生窗口深浅色)。样式全部落在
//                 style.css 的 [data-theme="…"] 变量块里,所以永远只有两套;加第三套
//                 就得再写一整套 token,不是「多一个终端配色」能解决的事。
//   TERM_PALETTES 终端 xterm 调色板(21 键:背景/前景/光标/选区 + ANSI 16 色)。
//                 与外观正交:换 Dracula 不影响应用 UI,换外观也不改终端预设。
//   palette='follow' 时终端跟随应用外观,即两套内置观感(默认)。
import { state } from './core.js';

// appearance:原生窗口外观,决定 macOS 红绿灯画深色款还是浅色款(须与 --titlebar-bg 深浅一致)
export const THEMES = [
  { id: 'nebula', label: '星云暗（默认）', appearance: 'dark' },
  { id: 'light', label: '日蚀亮', appearance: 'light' },
];

export const FOLLOW_PALETTE_ID = 'follow';

/// 默认等宽字体栈与字号:预览区、真实 xterm、录像回放器共用同一份,避免三处各写一份。
export const DEFAULT_TERM_FONT_FAMILY = '"SF Mono", Menlo, Consolas, "Liberation Mono", monospace';
export const DEFAULT_TERM_FONT_SIZE = 12;
export const TERM_FONT_SIZE_MIN = 10;
export const TERM_FONT_SIZE_MAX = 20;

/// 空串/空白 = 跟随系统默认等宽;返回可直接交给 xterm 的字体栈。
export function termFontStack(stack) {
  return typeof stack === 'string' && stack.trim() ? stack.trim() : DEFAULT_TERM_FONT_FAMILY;
}

/// 字号统一钳制到 [10, 20]:非数字/空值回落默认 12,越界值收敛到边界。
export function clampTermFontSize(raw, fallback = DEFAULT_TERM_FONT_SIZE) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n === 0) return fallback;
  return Math.min(TERM_FONT_SIZE_MAX, Math.max(TERM_FONT_SIZE_MIN, n));
}

/// 调色板键的固定顺序:预览/编辑器/导入补全/导出都按这一份走,避免各处键序不一致。
export const CORE_COLOR_KEYS = ['background', 'foreground', 'cursor', 'cursorAccent', 'selectionBackground'];
export const ANSI_COLOR_KEYS = [
  'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
  'brightBlack', 'brightRed', 'brightGreen', 'brightYellow',
  'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite',
];
export const TERM_COLOR_KEYS = [...CORE_COLOR_KEYS, ...ANSI_COLOR_KEYS];

/// 16 色编辑器里单独可编辑的「基础色」:cursorAccent 是光标压字时的反色,
/// 跟着背景走才有可读性,不给它单独的取色器(少一个能调坏的口子)。
export const EDITOR_BASE_KEYS = ['background', 'foreground', 'cursor', 'selectionBackground'];

/// 读 :root 上的 CSS 变量(浏览器外/单测环境返回兜底值)。
export const v = (n, f) => {
  try {
    if (typeof document !== 'undefined' && document.documentElement && typeof getComputedStyle === 'function') {
      return (getComputedStyle(document.documentElement).getPropertyValue(n) || '').trim() || f;
    }
  } catch { /* 无样式环境(单测/非 DOM 宿主)直接走兜底 */ }
  return f;
};

/// 两套外观对应的终端调色板:palette=follow 时终端就是这两份。
export const APP_PALETTES = {
  nebula: {
    background: "#0d1117",
    foreground: "#e6edf3",
    cursor: "#5b8cff",
    cursorAccent: "#0d1117",
    selectionBackground: "rgba(91,140,255,0.35)",
    black: "#0d1117",
    red: "#ff6b6b",
    green: "#3ddc97",
    yellow: "#ffc24b",
    blue: "#5b8cff",
    magenta: "#c792ea",
    cyan: "#4dd0e1",
    white: "#e6edf3",
    brightBlack: "#57606f",
    brightRed: "#ff8a8a",
    brightGreen: "#69f0ae",
    brightYellow: "#ffd37a",
    brightBlue: "#79a2ff",
    brightMagenta: "#d8b4fe",
    brightCyan: "#80deea",
    brightWhite: "#ffffff",
  },
  light: {
    background: "#f6f8fa",
    foreground: "#1f2328",
    cursor: "#0969da",
    cursorAccent: "#f6f8fa",
    selectionBackground: "rgba(9,105,218,0.25)",
    black: "#1f2328",
    red: "#cf222e",
    green: "#116329",
    yellow: "#9a6700",
    blue: "#0969da",
    magenta: "#8250df",
    cyan: "#1b7c83",
    white: "#f6f8fa",
    brightBlack: "#6e7781",
    brightRed: "#a40e26",
    brightGreen: "#1a7f37",
    brightYellow: "#bf8700",
    brightBlue: "#218bff",
    brightMagenta: "#a475f9",
    brightCyan: "#3192aa",
    brightWhite: "#ffffff",
  },
};

/// 9 套经典预设(高对比、各有一套公认色号),palette 选择器的内置项。
export const TERM_PALETTES = [
  {
    id: "dracula",
    name: "Dracula",
    kind: "dark",
    colors: {
      background: "#282a36",
      foreground: "#f8f8f2",
      cursor: "#f8f8f2",
      cursorAccent: "#282a36",
      selectionBackground: "rgba(68,71,90,0.75)",
      black: "#21222c",
      red: "#ff5555",
      green: "#50fa7b",
      yellow: "#f1fa8c",
      blue: "#bd93f9",
      magenta: "#ff79c6",
      cyan: "#8be9fd",
      white: "#f8f8f2",
      brightBlack: "#6272a4",
      brightRed: "#ff6e6e",
      brightGreen: "#69ff94",
      brightYellow: "#ffffa5",
      brightBlue: "#d6acff",
      brightMagenta: "#ff92df",
      brightCyan: "#a4ffff",
      brightWhite: "#ffffff",
    },
  },
  {
    id: "tokyo-night",
    name: "Tokyo Night",
    kind: "dark",
    colors: {
      background: "#1a1b26",
      foreground: "#c0caf5",
      cursor: "#c0caf5",
      cursorAccent: "#1a1b26",
      selectionBackground: "rgba(51,70,124,0.65)",
      black: "#15161e",
      red: "#f7768e",
      green: "#9ece6a",
      yellow: "#e0af68",
      blue: "#7aa2f7",
      magenta: "#bb9af7",
      cyan: "#7dcfff",
      white: "#a9b1d6",
      brightBlack: "#565f89",
      brightRed: "#ff899d",
      brightGreen: "#afd87a",
      brightYellow: "#f0c078",
      brightBlue: "#8db0ff",
      brightMagenta: "#c7a9ff",
      brightCyan: "#93d8ff",
      brightWhite: "#c0caf5",
    },
  },
  {
    id: "gruvbox-dark",
    name: "Gruvbox Dark",
    kind: "dark",
    colors: {
      background: "#282828",
      foreground: "#ebdbb2",
      cursor: "#ebdbb2",
      cursorAccent: "#282828",
      selectionBackground: "rgba(80,73,69,0.75)",
      black: "#282828",
      red: "#cc241d",
      green: "#98971a",
      yellow: "#d79921",
      blue: "#458588",
      magenta: "#b16286",
      cyan: "#689d6a",
      white: "#a89984",
      brightBlack: "#928374",
      brightRed: "#fb4934",
      brightGreen: "#b8bb26",
      brightYellow: "#fabd2f",
      brightBlue: "#83a598",
      brightMagenta: "#d3869b",
      brightCyan: "#8ec07c",
      brightWhite: "#ebdbb2",
    },
  },
  {
    id: "gruvbox-light",
    name: "Gruvbox Light",
    kind: "light",
    colors: {
      background: "#fbf1c7",
      foreground: "#3c3836",
      cursor: "#3c3836",
      cursorAccent: "#fbf1c7",
      selectionBackground: "rgba(213,196,161,0.72)",
      black: "#fbf1c7",
      red: "#cc241d",
      green: "#98971a",
      yellow: "#d79921",
      blue: "#458588",
      magenta: "#b16286",
      cyan: "#689d6a",
      white: "#7c6f64",
      brightBlack: "#928374",
      brightRed: "#9d0006",
      brightGreen: "#79740e",
      brightYellow: "#b57614",
      brightBlue: "#076678",
      brightMagenta: "#8f3f71",
      brightCyan: "#427b58",
      brightWhite: "#3c3836",
    },
  },
  {
    id: "solarized-dark",
    name: "Solarized Dark",
    kind: "dark",
    colors: {
      background: "#002b36",
      foreground: "#839496",
      cursor: "#93a1a1",
      cursorAccent: "#002b36",
      selectionBackground: "rgba(7,54,66,0.85)",
      black: "#073642",
      red: "#dc322f",
      green: "#859900",
      yellow: "#b58900",
      blue: "#268bd2",
      magenta: "#d33682",
      cyan: "#2aa198",
      white: "#eee8d5",
      brightBlack: "#586e75",
      brightRed: "#cb4b16",
      brightGreen: "#859900",
      brightYellow: "#b58900",
      brightBlue: "#6c71c4",
      brightMagenta: "#d33682",
      brightCyan: "#2aa198",
      brightWhite: "#fdf6e3",
    },
  },
  {
    id: "solarized-light",
    name: "Solarized Light",
    kind: "light",
    colors: {
      background: "#fdf6e3",
      foreground: "#586e75",
      cursor: "#586e75",
      cursorAccent: "#fdf6e3",
      selectionBackground: "rgba(238,232,213,0.9)",
      black: "#073642",
      red: "#dc322f",
      green: "#859900",
      yellow: "#b58900",
      blue: "#268bd2",
      magenta: "#d33682",
      cyan: "#2aa198",
      white: "#eee8d5",
      brightBlack: "#657b83",
      brightRed: "#cb4b16",
      brightGreen: "#586e75",
      brightYellow: "#b58900",
      brightBlue: "#268bd2",
      brightMagenta: "#6c71c4",
      brightCyan: "#2aa198",
      brightWhite: "#002b36",
    },
  },
  {
    id: "one-dark",
    name: "One Dark",
    kind: "dark",
    colors: {
      background: "#282c34",
      foreground: "#abb2bf",
      cursor: "#528bff",
      cursorAccent: "#282c34",
      selectionBackground: "rgba(62,68,81,0.75)",
      black: "#282c34",
      red: "#e06c75",
      green: "#98c379",
      yellow: "#e5c07b",
      blue: "#61afef",
      magenta: "#c678dd",
      cyan: "#56b6c2",
      white: "#abb2bf",
      brightBlack: "#5c6370",
      brightRed: "#e87d87",
      brightGreen: "#a8d387",
      brightYellow: "#f0cc88",
      brightBlue: "#76bfff",
      brightMagenta: "#d48ee8",
      brightCyan: "#6ec4cf",
      brightWhite: "#e6edf3",
    },
  },
  {
    id: "nord",
    name: "Nord",
    kind: "dark",
    colors: {
      background: "#2e3440",
      foreground: "#d8dee9",
      cursor: "#d8dee9",
      cursorAccent: "#2e3440",
      selectionBackground: "rgba(76,86,106,0.72)",
      black: "#3b4252",
      red: "#bf616a",
      green: "#a3be8c",
      yellow: "#ebcb8b",
      blue: "#81a1c1",
      magenta: "#b48ead",
      cyan: "#88c0d0",
      white: "#e5e9f0",
      brightBlack: "#616e88",
      brightRed: "#d0747d",
      brightGreen: "#b3ce9c",
      brightYellow: "#f2d59a",
      brightBlue: "#8fb4d8",
      brightMagenta: "#c7a2c0",
      brightCyan: "#9ad0df",
      brightWhite: "#eceff4",
    },
  },
  {
    id: "catppuccin-mocha",
    name: "Catppuccin Mocha",
    kind: "dark",
    colors: {
      background: "#1e1e2e",
      foreground: "#cdd6f4",
      cursor: "#f5e0dc",
      cursorAccent: "#1e1e2e",
      selectionBackground: "rgba(88,91,112,0.55)",
      black: "#45475a",
      red: "#f38ba8",
      green: "#a6e3a1",
      yellow: "#f9e2af",
      blue: "#89b4fa",
      magenta: "#f5c2e7",
      cyan: "#94e2d5",
      white: "#bac2de",
      brightBlack: "#7f849c",
      brightRed: "#f59ab4",
      brightGreen: "#b5eab0",
      brightYellow: "#fbe9be",
      brightBlue: "#9ec1fc",
      brightMagenta: "#f7d0ed",
      brightCyan: "#a8ebe0",
      brightWhite: "#cdd6f4",
    },
  },
];

/// 内置预设(不含 follow);UI 的预设网格直接按这个顺序铺 9 张卡。
export const BUILTIN_TERM_PALETTES = TERM_PALETTES;

/// 导入时缺键的补全基准:一律以星云暗为底,不跟随当前外观 —— 导入的主题必须
/// 和「当时屏幕是什么外观」无关,否则同一份文件在两台机器上导进来颜色不同。
export const TERM_FALLBACK_COLORS = { ...APP_PALETTES.nebula };

function normalizeAppTheme(themeKey) {
  return THEMES.some((t) => t.id === themeKey) ? themeKey : 'nebula';
}

/// follow 的解析结果。背景/前景走 CSS 变量而非写死色号:终端底色必须与终端容器
/// 完全一致,差一个色号就会在标签切换/分屏接缝处露边。
function appPaletteColors(appTheme) {
  const base = APP_PALETTES[normalizeAppTheme(appTheme)] || APP_PALETTES.nebula;
  return { ...base, background: v('--bg', base.background), foreground: v('--text', base.foreground) };
}

/// 按 id 找预设:内置优先,再找自定义(自定义由设置页写入 settings.terminal.customThemes)。
export function findTermPalette(paletteId, customThemes = []) {
  if (!paletteId || paletteId === FOLLOW_PALETTE_ID) return null;
  const builtin = TERM_PALETTES.find((p) => p.id === paletteId);
  if (builtin) return builtin;
  const custom = (customThemes || []).find((p) => p && p.id === paletteId);
  return custom || null;
}

/// 解析最终交给 xterm 的 21 键调色板。
/// - paletteId='follow'(或缺失) → 跟随 appTheme;
/// - 预设命中 → 以 follow 为底合并(老配置里缺 bright* 的预设也能补全);
/// - 找不到(被删掉的自定义主题) → 回落 follow,不留一块黑屏。
export function resolveTermTheme(paletteId, appTheme, customThemes = []) {
  const id = paletteId || FOLLOW_PALETTE_ID;
  const base = appPaletteColors(appTheme);
  if (id === FOLLOW_PALETTE_ID) return base;
  const found = findTermPalette(id, customThemes);
  if (!found) return base;
  return { ...base, ...(found.colors || {}) };
}

/// 兼容旧签名:termTheme(themeKey) 仍按「外观 + 当前设置的调色板」解析,
/// 供终端建会话与回放器取色(它们只关心最终颜色,不关心来源)。
export function termTheme(themeKey, stateRef = state) {
  const term = (stateRef && stateRef.settings && stateRef.settings.terminal) || {};
  const appearance = themeKey || term.theme || 'nebula';
  return resolveTermTheme(term.palette || FOLLOW_PALETTE_ID, appearance, term.customThemes || []);
}

/// 原生窗口外观跟随主题(Tauri 下经 nebula-shim 的 setAppearance;浏览器 / 单测无此通道则跳过)。
/// 推迟到微任务并吞掉异常:原生侧失败不能打断 DOM 与终端的换肤。
function syncNativeAppearance(themeId) {
  const setAppearance = typeof window !== 'undefined' ? window.nebula?.setAppearance : undefined;
  if (typeof setAppearance !== 'function') return;
  const appearance = THEMES.find((t) => t.id === themeId)?.appearance || 'dark';
  Promise.resolve()
    .then(() => setAppearance(appearance))
    .catch((error) => console.warn('[theme] 同步窗口外观失败:', error));
}

/// 只切应用外观:DOM 根节点 data-theme + 原生窗口深浅色。返回生效的外观 id。
export function applyAppearance(themeKey) {
  const resolved = normalizeAppTheme(themeKey);
  if (typeof document !== 'undefined' && document.documentElement) {
    if (!document.documentElement.dataset) document.documentElement.dataset = {};
    document.documentElement.dataset.theme = resolved;
  }
  syncNativeAppearance(resolved);
  return resolved;
}

/// 只切终端配色:所有活动终端实例 + 通知回放器(cast-player 监听 nebula:term-theme)。
export function applyTermTheme(colors, stateRef = state) {
  if (stateRef && stateRef.sessions) {
    for (const s of stateRef.sessions.values()) {
      try {
        if (s.term && s.term.options) s.term.options.theme = colors;
        // WebGL 渲染器会把字形按颜色烘进纹理图集,只改 options.theme 不会重绘旧字形:
        // 必须清空图集并整屏刷新才能立刻换成新配色。
        if (s._webgl) {
          try { s._webgl.clearTextureAtlas?.(); } catch { /* 单会话图集清理失败不阻断换色 */ }
          try { s.term?.refresh?.(0, Math.max(0, (s.term.rows || 1) - 1)); } catch { /* 同上 */ }
        }
      } catch { /* 单个会话的渲染器异常不拖累其余标签 */ }
    }
  }
  // 终端窗格四周的 6/8px 内边距原本露出 --bg,与 xterm 自己的主题底色不同色。
  // 跟随终端配色同步 .term-pane 背景,消掉那圈异色边(文件/RDP 窗格有自己的底色)。
  // 单标签模式下 renderLayout() 会摘除后台标签的 .term-pane 节点,只查 DOM 会漏掉
  // 离屏会话的窗格,切回标签后残留旧底色;所以必须同时按会话表 s.pane 同步。
  const bg = colors && colors.background;
  const paintPane = (pane) => {
    if (!bg || !pane || !pane.style) return;
    if (pane.classList && (pane.classList.contains('file-pane') || pane.classList.contains('rdp-pane') || pane.classList.contains('vnc-pane'))) return;
    pane.style.background = bg;
  };
  if (stateRef && stateRef.sessions) {
    for (const s of stateRef.sessions.values()) paintPane(s?.pane);
  }
  if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
    for (const pane of document.querySelectorAll('.term-pane')) paintPane(pane);
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('nebula:term-theme', { detail: { colors } }));
  }
  return colors;
}

let themePreviewActive = false;

export function isThemePreviewActive() {
  return themePreviewActive;
}

/// 一键切换主题(设置页保存/启动时用):外观 + 终端配色一次到位。
export function applyTheme(themeKey, stateRef = state) {
  themePreviewActive = false;
  const term = (stateRef && stateRef.settings && stateRef.settings.terminal) || {};
  const resolved = applyAppearance(themeKey || term.theme || 'nebula');
  applyTermTheme(termTheme(resolved, stateRef), stateRef);
  return resolved;
}

/// 设置页草稿的即时预览:外观与配色都按草稿解析,不动 state —— 点取消时
/// revertUnsavedTheme() 再用已保存的设置重放一遍即可完整回滚。
export function previewTheme(draft, stateRef = state) {
  themePreviewActive = true;
  const d = draft || {};
  const appearance = applyAppearance(d.theme || ((stateRef && stateRef.settings && stateRef.settings.terminal) || {}).theme || 'nebula');
  applyTermTheme(resolveTermTheme(d.paletteId || FOLLOW_PALETTE_ID, appearance, d.customThemes || []));
  return appearance;
}
