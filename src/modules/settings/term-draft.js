// 设置草稿态与纯派生助手:termDraft、已保存终端快照、草稿色板/字体族、脏标记。
import { $, state } from '../core.js';
import { DEFAULT_TERM_FONT_FAMILY, FOLLOW_PALETTE_ID, findTermPalette, resolveTermTheme } from '../theme.js';

export const FOLLOW = FOLLOW_PALETTE_ID;
export const FONT_PRESETS = [
  DEFAULT_TERM_FONT_FAMILY,
  '"JetBrainsMono Nerd Font", "JetBrains Mono", monospace',
  '"MesloLGS NF", "MesloLGS Nerd Font", Menlo, monospace',
  '"Hack Nerd Font", Hack, monospace',
  '"FiraCode Nerd Font", "Fira Code", monospace',
  '"CaskaydiaCove Nerd Font", "Cascadia Code", Consolas, monospace',
];

export const termDraft = {
  theme: 'nebula',
  palette: FOLLOW,
  customThemes: [],
  fontFamily: '',
  editingId: '',
};


export const savedTerminal = () => (state.settings && state.settings.terminal) || {};
export const cloneTheme = (t) => ({ id: t.id, name: t.name, kind: t.kind === 'light' ? 'light' : 'dark', colors: { ...(t.colors || {}) } });
export const isThemeShaped = (t) => !!(t && typeof t.id === 'string' && t.id && typeof t.name === 'string' && t.colors && typeof t.colors === 'object');
/// 主题名/id/色值都是「用户可写的文本」:拼进 innerHTML 前必须转义,否则被命名/导入成
/// `<img onerror=...>` 会真的生成 DOM 节点。样式位里的色值也一并转义(色值来自配置文件)。
export const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (ch) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
));

/// 从设置里读出草稿(打开设置页与取消回滚共用,保证两次结果逐字一致)。
export function resetTermDraft() {
  const t = savedTerminal();
  termDraft.theme = t.theme || 'nebula';
  termDraft.palette = t.palette || FOLLOW;
  termDraft.customThemes = (Array.isArray(t.customThemes) ? t.customThemes : []).filter(isThemeShaped).map(cloneTheme);
  termDraft.fontFamily = typeof t.fontFamily === 'string' ? t.fontFamily : '';
  termDraft.editingId = '';
  if (!findTermPalette(termDraft.palette, termDraft.customThemes)) termDraft.palette = FOLLOW;
}

export function customThemeById(id) {
  return termDraft.customThemes.find((t) => t.id === id) || null;
}

export function draftColors() {
  return resolveTermTheme(termDraft.palette, termDraft.theme, termDraft.customThemes);
}

export function paletteLabel() {
  if (termDraft.palette === FOLLOW) return '跟随外观';
  const p = findTermPalette(termDraft.palette, termDraft.customThemes);
  return p ? p.name : '跟随外观';
}

/// 当前草稿的字体族:选中「自定义」时取输入框,否则取下拉值。
export function draftFontFamily() {
  const sel = $('#term-font-preset');
  if (!sel) return termDraft.fontFamily;
  return sel.value === '__custom__' ? ($('#term-fontfamily').value || '').trim() : sel.value;
}

export function fontLabelOf(stack) {
  // 空串与默认字体栈都代表「系统默认等宽」:别把 SF Mono 当作唯一字体名硬写出来,
  // 预览标题与下拉选项必须同一口径,否则用户会以为系统默认已经被改成了某个指定字体。
  if (!stack || stack === DEFAULT_TERM_FONT_FAMILY) return '系统默认等宽';
  const first = stack.split(',')[0].trim().replace(/^["']|["']$/g, '');
  return first || '系统默认等宽';
}

export function markTermDirty(dirty = true) {
  const hint = $('#term-draft-status');
  if (hint) hint.textContent = dirty ? '有未保存的更改' : '未修改';
}

/// 常规分区(应用外观 / 缓存目录)的未保存提示;与终端分区各自独立显示。
export function markGeneralDirty(dirty = true) {
  const hint = $('#general-draft-status');
  if (hint) hint.textContent = dirty ? '有未保存的更改' : '未修改';
}
