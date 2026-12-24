// 终端字体与字号:字体下拉/自定义输入/字号控件的实时预览与保存后套用。
import { $, state } from '../core.js';
import { fitAllVisible, scheduleResizeSync } from '../terminal.js';
import { DEFAULT_TERM_FONT_FAMILY, DEFAULT_TERM_FONT_SIZE, clampTermFontSize, termFontStack } from '../theme.js';
import { FONT_PRESETS, draftFontFamily, markTermDirty, savedTerminal, termDraft } from './term-draft.js';
import { renderPreview } from './term-theme.js';

export function renderFontControls() {
  const sel = $('#term-font-preset');
  const custom = $('#term-fontfamily');
  if (!sel || !custom) return;
  // 首项「系统默认等宽」的 value 由共享常量注入,避免 HTML/JS 各存一份字体栈字符串
  if (sel.options.length && sel.options[0].value !== DEFAULT_TERM_FONT_FAMILY) sel.options[0].value = DEFAULT_TERM_FONT_FAMILY;
  const saved = termDraft.fontFamily || '';
  const known = FONT_PRESETS.includes(saved);
  sel.value = known ? saved : saved ? '__custom__' : FONT_PRESETS[0];
  custom.classList.toggle('hidden', sel.value !== '__custom__');
  custom.value = known ? '' : saved;
}

/// 把指定字体/字号套到所有终端实例并重算几何(草稿实时预览/保存/回滚共用)。
function applyTermFontToSessions(family, size) {
  const stack = termFontStack(family);
  const fontSize = clampTermFontSize(size, DEFAULT_TERM_FONT_SIZE);
  let changed = false;
  for (const s of state.sessions.values()) {
    try {
      if (s.term && s.term.options) {
        if (s.term.options.fontFamily !== stack) { s.term.options.fontFamily = stack; changed = true; }
        if (s.term.options.fontSize !== fontSize) { s.term.options.fontSize = fontSize; changed = true; }
      }
    } catch { /* 单个会话异常不阻塞其余标签 */ }
  }
  if (!changed) return false;
  fitAllVisible();
  scheduleResizeSync();
  return true;
}

let fontPreviewDirty = false;

export function resetFontPreviewDirty() {
  fontPreviewDirty = false;
}

/// 把草稿里的字体栈与字号套到所有终端实例(保存后/字体控件实时预览)。
export function applyTermFont() {
  fontPreviewDirty = true;
  applyTermFontToSessions(draftFontFamily(), $('#term-fontsize')?.value);
}

/// 取消/关闭设置时恢复已保存的字体与字号,不能残留草稿预览。
export function applySavedTermFont() {
  if (!fontPreviewDirty) return;
  fontPreviewDirty = false;
  const t = savedTerminal();
  applyTermFontToSessions(t.fontFamily || '', t.fontSize);
}

/// 字体设置控件事件绑定(预设下拉、自定义字体栈、字号输入/失焦钳制)。
export function bindTermFontUI() {
  const fontSel = $('#term-font-preset');
  fontSel?.addEventListener('change', () => {
    const custom = $('#term-fontfamily');
    if (custom) {
      custom.classList.toggle('hidden', fontSel.value !== '__custom__');
      if (fontSel.value !== '__custom__') custom.value = '';
      else custom.focus();
    }
    termDraft.fontFamily = draftFontFamily();
    renderPreview();
    applyTermFont();
    markTermDirty(true);
  });
  $('#term-fontfamily')?.addEventListener('input', () => {
    termDraft.fontFamily = draftFontFamily();
    renderPreview();
    applyTermFont();
    markTermDirty(true);
  });
  const sizeInput = $('#term-fontsize');
  // 失焦/change 把越界字号纠回 [10,20] 并回填;输入过程中预览已按钳制值渲染
  const normalizeFontSize = () => {
    if (!sizeInput) return;
    const clamped = clampTermFontSize(sizeInput.value, DEFAULT_TERM_FONT_SIZE);
    if (sizeInput.value !== String(clamped)) sizeInput.value = String(clamped);
    renderPreview();
    applyTermFont();
  };
  sizeInput?.addEventListener('input', () => {
    renderPreview();
    applyTermFont();
    markTermDirty(true);
  });
  sizeInput?.addEventListener('blur', normalizeFontSize);
  sizeInput?.addEventListener('change', normalizeFontSize);
  $('#term-scrollback')?.addEventListener('input', () => markTermDirty(true));
  $('#term-inlinesuggest')?.addEventListener('change', () => {
    renderPreview();
    markTermDirty(true);
  });
}
