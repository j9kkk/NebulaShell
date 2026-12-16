// 终端主题分区:应用外观分段、实时预览、10 套预设/自定义主题/16 色编辑器、多格式导入导出。
import { $, toast } from '../core.js';
import { icon } from '../../shared/icons.js';
import { APP_PALETTES, ANSI_COLOR_KEYS, DEFAULT_TERM_FONT_SIZE, EDITOR_BASE_KEYS, TERM_COLOR_KEYS, TERM_FALLBACK_COLORS, TERM_PALETTES, THEMES, clampTermFontSize, previewTheme, termFontStack } from '../theme.js';
import { IMPORT_SAMPLES, contrastRatio, exportFileName, exportThemeJson, fillMissingTermColors, isDarkColor, normalizeColorToken, parseHexOrRgba, parseImportedTheme, toHex6, toHex8 } from '../theme-io.js';
import { FOLLOW, escapeHtml, termDraft, customThemeById, draftColors, paletteLabel, draftFontFamily, fontLabelOf, markTermDirty, markGeneralDirty } from './term-draft.js';

const CORE_LABELS = { background: '背景', foreground: '前景', cursor: '光标', selectionBackground: '选区' };
const ANSI_LABELS = ['黑', '红', '绿', '黄', '蓝', '洋红', '青', '白'];
// 调色板键 → 预览块 CSS 变量(预览块只认这几个 --tp-*,其余按驼峰转连字符)
const TP_VAR = {
  background: '--tp-bg',
  foreground: '--tp-fg',
  cursor: '--tp-cursor',
  cursorAccent: '--tp-cursor-accent',
  selectionBackground: '--tp-sel',
};

const tpVar = (key) => TP_VAR[key] || '--tp-' + key.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());

export function renderAppearance() {
  const slider = $('#term-appearance-slider');
  if (slider) slider.dataset.value = termDraft.theme;
  for (const btn of document.querySelectorAll('#term-appearance-slider .segmented-item')) {
    const on = btn.dataset.value === termDraft.theme;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-checked', String(on));
  }
  const desc = $('#term-follow-desc');
  if (desc) desc.textContent = '当前对应:' + (THEMES.find((t) => t.id === termDraft.theme)?.label || '星云暗');
  const swatch = $('#term-follow-swatch');
  if (swatch) {
    swatch.innerHTML = ['nebula', 'light']
      .map((id) => '<span class="term-split-half" style="background:' + APP_PALETTES[id].background + '"></span>')
      .join('');
  }
}

/// 实时预览:把草稿调色板写进 --tp-* 变量,并同步终端名/字体/字号。
/// 字号统一走 clampTermFontSize:手输 120 之类越界值只按 20px 渲染并受 max-height 兜底,
/// 避免预览块撑高把下方配置表单挤出可视区。
export function renderPreview() {
  const colors = draftColors();
  const screen = $('#term-preview-screen');
  const family = draftFontFamily();
  const size = clampTermFontSize($('#term-fontsize')?.value, DEFAULT_TERM_FONT_SIZE);
  if (screen) {
    for (const key of TERM_COLOR_KEYS) screen.style.setProperty(tpVar(key), colors[key] || TERM_FALLBACK_COLORS[key]);
    screen.style.fontSize = size + 'px';
    screen.style.fontFamily = termFontStack(family);
  }
  const name = $('#term-preview-name');
  if (name) name.textContent = paletteLabel();
  const meta = $('#term-preview-meta');
  if (meta) meta.textContent = '· ' + fontLabelOf(family) + ' · ' + size + 'px';
  const badge = $('#term-palette-badge');
  if (badge) badge.textContent = termDraft.palette === FOLLOW ? '跟随外观' : '自定义/预设';
  // 行内补全预览跟随开关:关掉「行内补全」后预览里那条灰字提示也要消失,
  // 否则开关与预览自相矛盾(保存后终端同样不显示提示)。
  const inlineOn = !!($('#term-inlinesuggest')?.checked);
  for (const el of document.querySelectorAll('#term-preview-screen .tp-ghost')) {
    el.classList.toggle('hidden', !inlineOn);
  }
  if (termDraft.palette !== FOLLOW && customThemeById(termDraft.palette)) syncEditorWarn(colors);
}

function swatchHtml(colors) {
  const dot = (c) => '<span class="term-swatch-dot" style="background:' + escapeHtml(c) + '"></span>';
  return (
    '<span class="term-swatch" style="background:' + escapeHtml(colors.background) + '">' +
      '<span class="term-swatch-dots">' + dot(colors.red) + dot(colors.green) + dot(colors.blue) + '</span>' +
      '<span class="term-swatch-line" style="background:' + escapeHtml(colors.foreground) + '"></span>' +
    '</span>'
  );
}

function presetCardHtml(p, active) {
  const ratio = contrastRatio(p.colors.foreground, p.colors.background).toFixed(1);
  return (
    '<button class="term-preset-card' + (active ? ' active' : '') + '" type="button" data-palette-id="' + p.id + '" aria-pressed="' + active + '">' +
      swatchHtml(p.colors) +
      '<span class="term-preset-info">' +
        '<span class="term-preset-name">' + p.name + '</span>' +
        '<span class="term-preset-sub">' + ratio + ':1</span>' +
      '</span>' +
    '</button>'
  );
}

export function renderPresetGrid() {
  const grid = $('#term-preset-grid');
  if (!grid) return;
  grid.innerHTML = TERM_PALETTES.map((p) => presetCardHtml(p, termDraft.palette === p.id)).join('');
  const follow = $('#term-preset-follow');
  if (follow) {
    const on = termDraft.palette === FOLLOW;
    follow.classList.toggle('active', on);
    follow.setAttribute('aria-pressed', String(on));
    const pill = $('#term-follow-check');
    if (pill) pill.classList.toggle('hidden', !on);
  }
}

export function renderCustomThemes() {
  const wrap = $('#term-custom-wrap');
  if (!wrap) return;
  const list = termDraft.customThemes;
  const count = $('#term-custom-count-lbl');
  if (count) count.textContent = '自定义主题 (' + list.length + ')';
  const empty = $('#term-custom-empty');
  if (empty) empty.classList.toggle('hidden', list.length > 0);
  const grid = $('#term-custom-grid');
  if (!grid) return;
  grid.classList.toggle('hidden', list.length === 0);
  grid.innerHTML = list
    .map((t) => {
      const active = termDraft.palette === t.id;
      // id 进属性位、名称进文本位与 aria-label:全部转义(主题名可含任意字符)
      const id = escapeHtml(t.id);
      const name = escapeHtml(t.name);
      return (
        '<div class="term-custom-card' + (active ? ' active' : '') + '" data-custom-id="' + id + '">' +
          '<button class="term-custom-select" type="button" data-select-custom="' + id + '" aria-pressed="' + active + '">' +
            swatchHtml(fillMissingTermColors(t.colors)) +
            '<span class="term-preset-info"><span class="term-preset-name">' + name + '</span>' +
            '<span class="term-preset-sub">' + (t.kind === 'light' ? '浅色' : '深色') + '</span></span>' +
          '</button>' +
          '<span class="term-custom-card-actions">' +
            '<button class="term-mini-btn" type="button" data-edit-custom="' + id + '" title="编辑" aria-label="编辑 ' + name + '">' + icon('settings', { size: 13 }) + '</button>' +
            '<button class="term-mini-btn danger" type="button" data-del-custom="' + id + '" title="删除" aria-label="删除 ' + name + '">' + icon('trash', { size: 13 }) + '</button>' +
          '</span>' +
        '</div>'
      );
    })
    .join('');
}

/// 草稿变化后的统一出口:即时应用到已打开终端(和原型一致),再刷新预览与列表。
function applyDraft({ mark = true } = {}) {
  previewTheme({ theme: termDraft.theme, paletteId: termDraft.palette, customThemes: termDraft.customThemes });
  renderAppearance();
  renderPresetGrid();
  renderCustomThemes();
  renderPreview();
  if (mark) markTermDirty(true);
}

function selectPalette(id) {
  termDraft.palette = id;
  if (customThemeById(id)) {
    openEditor(id);
  } else {
    closeEditor();
  }
  applyDraft();
}

// ---------------------------------------------------------------- 16 色编辑器
function colorCellHtml(key, label, value) {
  // 输入框统一用 HEX(#rrggbb / #rrggbbaa):rgba(...) 太长,四列网格里会被裁掉
  const hex = toHex8(normalizeColorToken(value) || '#000000');
  const pickerValue = toHex6(hex);
  return (
    '<div class="term-color-cell">' +
      '<div class="term-color-cell-top">' +
        '<input class="color-picker" type="color" data-color-key="' + key + '" value="' + pickerValue + '" aria-label="' + label + '" />' +
        '<span class="term-color-cell-lbl">' + label + '</span>' +
      '</div>' +
      '<input class="term-hex-input" type="text" data-hex-key="' + key + '" value="' + hex + '" spellcheck="false" aria-label="' + label + ' 十六进制" />' +
    '</div>'
  );
}

function renderColorCells() {
  const theme = customThemeById(termDraft.editingId);
  if (!theme) return;
  const colors = fillMissingTermColors(theme.colors);
  const core = $('#term-color-core-grid');
  if (core) core.innerHTML = EDITOR_BASE_KEYS.map((k) => colorCellHtml(k, CORE_LABELS[k], colors[k])).join('');
  const std = $('#term-color-std-grid');
  if (std) std.innerHTML = ANSI_COLOR_KEYS.slice(0, 8).map((k, i) => colorCellHtml(k, i + ' ' + ANSI_LABELS[i], colors[k])).join('');
  const bright = $('#term-color-bright-grid');
  if (bright) bright.innerHTML = ANSI_COLOR_KEYS.slice(8).map((k, i) => colorCellHtml(k, i + 8 + ' ' + ANSI_LABELS[i], colors[k])).join('');
}

function syncEditorWarn(colors = draftColors()) {
  const warn = $('#term-editor-contrast-warn');
  if (!warn) return;
  const ratio = contrastRatio(colors.foreground, colors.background);
  const low = ratio < 4.5;
  warn.classList.toggle('hidden', !low);
  const text = $('#term-editor-contrast-text');
  if (text && low) text.textContent = '前景与背景对比度 ' + ratio.toFixed(1) + ':1,低于 4.5:1,长文本阅读可能费力(仅提醒,不影响保存)。';
}

function openEditor(id) {
  const theme = customThemeById(id);
  if (!theme) return;
  termDraft.editingId = id;
  const drawer = $('#term-theme-editor');
  if (drawer) drawer.classList.remove('hidden');
  const name = $('#term-custom-name');
  if (name) name.value = theme.name;
  renderColorCells();
  syncEditorWarn(fillMissingTermColors(theme.colors));
}

function closeEditor() {
  termDraft.editingId = '';
  const drawer = $('#term-theme-editor');
  if (drawer) drawer.classList.add('hidden');
}

/// 把某个色键的当前值原地同步到编辑器控件(取色器 + HEX 框),绝不重建 DOM:
/// 重建会换掉聚焦中的 <input>,光标丢失、后半截输入被吞。改背景时连光标强调色一起同步。
function syncColorCellInputs(key) {
  const theme = customThemeById(termDraft.editingId);
  const editor = $('#term-theme-editor');
  if (!theme || !editor) return;
  const keys = key === 'background' ? ['background', 'cursorAccent'] : [key];
  for (const k of keys) {
    const token = theme.colors[k];
    if (!token) continue;
    const picker = editor.querySelector('[data-color-key="' + k + '"]');
    if (picker) picker.value = toHex6(token);
    const hex = editor.querySelector('[data-hex-key="' + k + '"]');
    // 正在键入的输入框保持用户原样文本(change 时统一归一),别在他光标下改值
    if (hex && document.activeElement !== hex) hex.value = toHex8(token);
  }
}

/// 改自定义主题的一个色键。rerender 只在需要重建整块色格时用(如自动调高对比);
/// 用户逐字键入走原地同步,避免 DOM 重建导致输入被截断、焦点丢失。
function editColor(key, raw, { rerender = false } = {}) {
  const theme = customThemeById(termDraft.editingId);
  if (!theme) return false;
  const token = normalizeColorToken(raw);
  if (!token) return false;
  theme.colors[key] = token;
  // 背景是光标强调色的底:改背景时光标色跟着走(原型口径),否则深色主题
  // 会把旧背景上的光标色留在新背景上。
  if (key === 'background') theme.colors.cursorAccent = toHex6(token);
  theme.kind = isDarkColor(fillMissingTermColors(theme.colors).background) ? 'dark' : 'light';
  applyDraft();
  if (rerender) renderColorCells();
  syncEditorWarn(fillMissingTermColors(theme.colors));
  return true;
}

/// 自动调高对比:保持背景不变,把前景朝白/黑推到刚好 ≥4.5:1。
function raiseContrast(colors) {
  const bg = colors.background;
  const target = isDarkColor(bg) ? { r: 255, g: 255, b: 255 } : { r: 0, g: 0, b: 0 };
  const from = parseHexOrRgba(colors.foreground, bg);
  let best = null;
  for (let step = 1; step <= 20; step++) {
    const k = step / 20;
    const hex = toHex6('rgb(' + [
      Math.round(from.r + (target.r - from.r) * k),
      Math.round(from.g + (target.g - from.g) * k),
      Math.round(from.b + (target.b - from.b) * k),
    ].join(',') + ')');
    if (contrastRatio(hex, bg) >= 4.5) { best = hex; break; }
  }
  return best || (isDarkColor(bg) ? '#ffffff' : '#000000');
}

function createCustomTheme(name, colors, kind) {
  let base = 'custom-' + Math.random().toString(36).slice(2, 8);
  while (customThemeById(base)) base = 'custom-' + Math.random().toString(36).slice(2, 8);
  const theme = {
    id: base,
    name: String(name || '自定义主题').slice(0, 32),
    kind: kind || (isDarkColor(fillMissingTermColors(colors).background) ? 'dark' : 'light'),
    colors: fillMissingTermColors(colors),
  };
  termDraft.customThemes.push(theme);
  return theme;
}

function nextCustomName() {
  let n = termDraft.customThemes.length + 1;
  const names = new Set(termDraft.customThemes.map((t) => t.name));
  while (names.has('自定义 ' + n)) n++;
  return '自定义 ' + n;
}

function cloneCurrentSelection() {
  const theme = createCustomTheme(paletteLabel() + ' 副本', draftColors());
  termDraft.palette = theme.id;
  openEditor(theme.id);
  applyDraft();
  return theme;
}

// ---------------------------------------------------------------- 导入 / 导出
let importParsed = null;

export function closeTermSubdrawers() {
  for (const id of ['#term-theme-editor', '#term-import-drawer', '#term-export-drawer']) {
    const el = $(id);
    if (el) el.classList.add('hidden');
  }
  termDraft.editingId = '';
}

function openImport() {
  closeTermSubdrawers();
  const drawer = $('#term-import-drawer');
  if (drawer) drawer.classList.remove('hidden');
  const input = $('#term-import-input');
  if (input) { input.value = ''; input.focus(); }
  importParsed = null;
  const bar = $('#term-import-preview');
  if (bar) bar.classList.add('hidden');
}

function renderImportState(text) {
  const status = $('#term-import-status');
  const chips = $('#term-import-chips');
  const bar = $('#term-import-preview');
  if (!bar || !status || !chips) return;
  importParsed = parseImportedTheme(text);
  bar.classList.remove('hidden');
  bar.classList.toggle('is-error', !!importParsed.error);
  if (importParsed.error) {
    status.textContent = importParsed.error;
    chips.innerHTML = '';
    return;
  }
  const colors = importParsed.colors;
  // 状态条:格式 + 解析出的前景/背景对比度,一眼能判断这份主题能不能用
  status.textContent = '已识别 ' + importParsed.format + ' · 对比度 '
    + contrastRatio(colors.foreground, colors.background).toFixed(1) + ':1';
  // 配色摘要就是六个色块本身(原型样式),键名放 title 里给鼠标悬停和读屏用
  chips.innerHTML = ['background', 'foreground', 'red', 'green', 'blue', 'brightCyan']
    .map((k) => '<span class="term-import-chip" style="background:' + colors[k] + '" title="' + k + '"></span>')
    .join('');
  const nameInput = $('#term-import-name');
  if (nameInput && !nameInput.value.trim()) nameInput.value = (importParsed.name || '导入主题').slice(0, 32);
}

function applyImport() {
  if (!importParsed || importParsed.error) { toast('请先粘贴可识别的主题内容', 'error'); return; }
  const name = ($('#term-import-name')?.value || '').trim() || importParsed.name || '导入主题';
  const theme = createCustomTheme(name.slice(0, 32), importParsed.colors);
  termDraft.palette = theme.id;
  closeTermSubdrawers();
  openEditor(theme.id);
  applyDraft();
  toast('已导入并应用「' + theme.name + '」', 'success');
}

function openExport() {
  closeTermSubdrawers();
  const drawer = $('#term-export-drawer');
  if (drawer) drawer.classList.remove('hidden');
  const colors = draftColors();
  const title = $('#term-export-title');
  if (title) title.textContent = '导出 JSON · ' + paletteLabel();
  const out = $('#term-export-output');
  if (out) out.value = exportThemeJson({ name: paletteLabel(), kind: isDarkColor(colors.background) ? 'dark' : 'light', colors });
}

function downloadTermTheme() {
  const colors = draftColors();
  const name = paletteLabel();
  const text = exportThemeJson({ name, kind: isDarkColor(colors.background) ? 'dark' : 'light', colors });
  const blob = new Blob([text], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = exportFileName(name);
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function bindTermThemeUI() {
  const section = $('#settings-sec-terminal');
  if (!section) return;
  section.addEventListener('click', (event) => {
    const hit = (attr) => event.target.closest('[' + attr + ']');
    const follow = hit('data-palette-id');
    if (follow) { selectPalette(follow.dataset.paletteId); return; }
    const custom = hit('data-select-custom');
    if (custom) { selectPalette(custom.dataset.selectCustom); return; }
    const edit = hit('data-edit-custom');
    if (edit) { termDraft.palette = edit.dataset.editCustom; openEditor(termDraft.palette); applyDraft(); return; }
    const del = hit('data-del-custom');
    if (del) {
      const id = del.dataset.delCustom;
      const idx = termDraft.customThemes.findIndex((t) => t.id === id);
      if (idx >= 0) {
        const [gone] = termDraft.customThemes.splice(idx, 1);
        if (termDraft.palette === id) termDraft.palette = FOLLOW;
        if (termDraft.editingId === id) closeEditor();
        applyDraft();
        toast('已删除「' + gone.name + '」', 'success');
      }
      return;
    }
  });

  for (const btn of document.querySelectorAll('#term-appearance-slider .segmented-item')) {
    btn.addEventListener('click', () => {
      termDraft.theme = btn.dataset.value;
      applyDraft({ mark: false });
      markGeneralDirty(true);
    });
  }

  $('#btn-palette-clone')?.addEventListener('click', () => { cloneCurrentSelection(); });
  $('#btn-palette-new')?.addEventListener('click', () => {
    const theme = createCustomTheme(nextCustomName(), TERM_FALLBACK_COLORS);
    termDraft.palette = theme.id;
    openEditor(theme.id);
    applyDraft();
  });
  $('#btn-palette-import')?.addEventListener('click', openImport);
  $('#btn-palette-export')?.addEventListener('click', openExport);
  $('#btn-editor-close')?.addEventListener('click', () => {
    // 收起编辑器只关面板:当前选中的自定义主题保持激活(原型口径),
    // 强行回落到 follow 会让用户以为刚编辑的主题被丢掉了。
    closeEditor();
  });
  $('#btn-editor-export')?.addEventListener('click', openExport);
  $('#btn-import-close')?.addEventListener('click', () => { $('#term-import-drawer')?.classList.add('hidden'); });
  $('#btn-import-cancel')?.addEventListener('click', () => { $('#term-import-drawer')?.classList.add('hidden'); });
  $('#btn-export-close')?.addEventListener('click', () => { $('#term-export-drawer')?.classList.add('hidden'); });
  $('#btn-fix-contrast')?.addEventListener('click', () => {
    const theme = customThemeById(termDraft.editingId);
    if (!theme) return;
    const colors = fillMissingTermColors(theme.colors);
    theme.colors.foreground = raiseContrast(colors);
    applyDraft();
    renderColorCells();
    syncEditorWarn(fillMissingTermColors(theme.colors));
  });

  $('#term-custom-name')?.addEventListener('input', (event) => {
    const theme = customThemeById(termDraft.editingId);
    if (!theme) return;
    theme.name = event.target.value.slice(0, 32);
    renderCustomThemes();
    renderPreview();
    markTermDirty(true);
  });

  const editor = $('#term-theme-editor');
  editor?.addEventListener('input', (event) => {
    const picker = event.target.closest('[data-color-key]');
    if (picker) {
      const key = picker.dataset.colorKey;
      if (editColor(key, picker.value)) syncColorCellInputs(key);
      return;
    }
    const hex = event.target.closest('[data-hex-key]');
    if (!hex) return;
    // 键入过程只对「完整 6/8 位色值」即时预览;3/4 位短码与裸 6 位留到 change 归一。
    // 这里绝不重建色格 DOM —— 重建会换掉聚焦中的 <input>,后半截输入被吞、焦点掉 BODY。
    if (!/^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(hex.value.trim())) return;
    if (editColor(hex.dataset.hexKey, hex.value)) syncColorCellInputs(hex.dataset.hexKey);
  });
  editor?.addEventListener('change', (event) => {
    const hex = event.target.closest('[data-hex-key]');
    if (!hex) return;
    const key = hex.dataset.hexKey;
    const token = normalizeColorToken(hex.value);
    if (!token) {
      // 非法输入不清主题色,只把输入框恢复成当前真实值
      const theme = customThemeById(termDraft.editingId);
      hex.value = toHex8((theme && theme.colors[key]) || TERM_FALLBACK_COLORS[key] || '#000000');
      return;
    }
    editColor(key, token);
    hex.value = toHex8(token);
    syncColorCellInputs(key);
  });

  let importTimer = 0;
  $('#term-import-input')?.addEventListener('input', (event) => {
    const text = event.target.value;
    clearTimeout(importTimer);
    importTimer = setTimeout(() => renderImportState(text), 160);
  });
  for (const btn of document.querySelectorAll('.term-sample-btn')) {
    btn.addEventListener('click', () => {
      const input = $('#term-import-input');
      if (!input) return;
      input.value = IMPORT_SAMPLES[btn.dataset.sample] || '';
      const nameInput = $('#term-import-name');
      if (nameInput) nameInput.value = '';
      renderImportState(input.value);
    });
  }
  $('#btn-import-apply')?.addEventListener('click', applyImport);
  $('#term-import-file')?.addEventListener('change', async (event) => {
    const file = event.target.files && event.target.files[0];
    if (!file) return;
    const text = await file.text();
    const input = $('#term-import-input');
    if (input) input.value = text;
    const nameInput = $('#term-import-name');
    if (nameInput) nameInput.value = '';
    renderImportState(text);
    event.target.value = '';
  });
  $('#btn-export-copy')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('#term-export-output')?.value || '');
      toast('已复制主题 JSON', 'success');
    } catch { toast('复制失败,请手动选中文本', 'error'); }
  });
  $('#btn-export-download')?.addEventListener('click', downloadTermTheme);
}
