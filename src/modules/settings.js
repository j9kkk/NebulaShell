// 设置窗口(#modal-settings)门面与分区协调:常规/终端/录制表单回填与保存、分区切换、
// 统一回滚出口 dismissSettings;快捷键见 settings/keymap-ui.js,终端主题/字体见
// settings/term-theme.js / term-font.js / term-draft.js。
import { $, api, closeModal, state, toast } from './core.js';
import { bindGlideHighlight } from './core/glide.js';
import { isSurfaceOpen } from './core/motion.js';
import { closeAiSettings, openAiSettings } from './ai.js';
import { closeCloudForm, refreshCloudAccounts } from './cloud.js';
import { invalidateKeymapCache } from './keymap.js';
import { fitAllVisible, scheduleResizeSync, visibleSessions } from './terminal.js';
import { DEFAULT_TERM_FONT_SIZE, applyTheme as applyThemeNow, clampTermFontSize, isThemePreviewActive } from './theme.js';
import { openCastPlayer } from './cast-player.js';
import { bindKeymapUI, configureKeymapUI, renderKeymapTable, resetKeyDraft, saveKeybindings } from './settings/keymap-ui.js';
import { cloneTheme, draftFontFamily, markGeneralDirty, markTermDirty, resetTermDraft, savedTerminal, termDraft } from './settings/term-draft.js';
import { applySavedTermFont, applyTermFont, bindTermFontUI, renderFontControls, resetFontPreviewDirty } from './settings/term-font.js';
import { bindTermThemeUI, closeTermSubdrawers, renderAppearance, renderCustomThemes, renderPresetGrid, renderPreview } from './settings/term-theme.js';
import { mergeSettingsPreservingSnippets } from '../shared/settings-merge.js';

export const SETTINGS_SECTIONS = ['general', 'terminal', 'ai', 'cloud', 'log', 'keys'];
const LAST_SECTION_KEY = 'nebula.settings.lastSection';

let lastSettingsSection = 'general';
let storageWriteFailed = false;

function settingsStorage() {
  try {
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch { /* ignore */ }
  return null;
}

function readRememberedSection() {
  if (!storageWriteFailed) {
    try {
      const storage = settingsStorage();
      if (storage && typeof storage.getItem === 'function') {
        const saved = storage.getItem(LAST_SECTION_KEY);
        if (SETTINGS_SECTIONS.includes(saved)) {
          lastSettingsSection = saved;
          return saved;
        }
        if (saved === null || saved === undefined || saved === '') {
          lastSettingsSection = 'general';
          return 'general';
        }
      }
    } catch { /* ignore */ }
  }
  return SETTINGS_SECTIONS.includes(lastSettingsSection) ? lastSettingsSection : 'general';
}

function rememberSection(section) {
  if (!SETTINGS_SECTIONS.includes(section)) return;
  lastSettingsSection = section;
  try {
    const storage = settingsStorage();
    if (storage && typeof storage.setItem === 'function') {
      storage.setItem(LAST_SECTION_KEY, section);
      storageWriteFailed = false;
    }
  } catch {
    storageWriteFailed = true;
  }
}

let settingsNavGlide = null;
function ensureSettingsNavGlide() {
  const nav = document.querySelector?.('#modal-settings .settings-nav') || $('.settings-nav');
  if (!nav) return null;
  settingsNavGlide = bindGlideHighlight(nav, {
    itemSelector: '.settings-tab',
    activeSelector: '.settings-tab[aria-selected="true"]',
  });
  return settingsNavGlide;
}

export const settingsOpen = () => isSurfaceOpen($('#modal-settings'));
export const settingsSection = () => document.querySelector('#modal-settings .settings-tab[aria-selected="true"]')?.dataset.section || '';

function hasThemePreviewDrift(expectedTheme) {
  if (isThemePreviewActive()) return true;
  const current = typeof document !== 'undefined' ? document.documentElement?.dataset?.theme : '';
  return !!current && current !== expectedTheme;
}

function applyTheme(themeKey, { force = false } = {}) {
  const target = themeKey || 'nebula';
  if (!force && !hasThemePreviewDrift(target)) return target;
  return applyThemeNow(target);
}

/// 设置页关闭/取消的统一回滚:把主题草稿丢弃,按已保存设置重放外观与终端配色。
/// 未保存的预设、自定义主题、导入结果、字体改动全部随之消失(不写 state)。
export function revertUnsavedTheme() {
  resetTermDraft();
  applyTheme(termDraft.theme);
  // 字号不是草稿字段(直接读输入框):回滚时要把输入框恢复到已保存值,
  // 否则取消后背景终端会按未保存的字号重算。
  const saved = savedTerminal();
  const sizeInput = $('#term-fontsize');
  if (sizeInput) sizeInput.value = clampTermFontSize(saved.fontSize, DEFAULT_TERM_FONT_SIZE);
  if (settingsOpen()) {
    renderAppearance();
    renderFontControls();
    renderPresetGrid();
    renderCustomThemes();
    renderPreview();
    closeTermSubdrawers();
    markTermDirty(false);
    markGeneralDirty(false);
  }
  // 取消未保存的字体/字号改动:把真实终端与回放器恢复成已保存配置。
  applySavedTermFont();
}

// 设置窗口关闭的统一出口:先回滚未保存的主题预览,再关窗口(同时丢弃 AI 分区未保存草稿与云账号编辑草稿)。
// 任何关闭入口(各分区取消/保存、#btn-ai-cancel、Esc、遮罩)都必须走这里,禁止自行拼装步骤——
// 顺序有依赖:先还原主题再关窗,closeAiSettings 才能按已保存主题收尾。
export function dismissSettings() {
  revertUnsavedTheme();
  closeAiSettings();
  closeCloudForm();
}

function fillTermSettings() {
  const t = (state.settings && state.settings.terminal) || { fontSize: DEFAULT_TERM_FONT_SIZE, theme: 'nebula', scrollback: 2000 };
  $('#term-fontsize').value = clampTermFontSize(t.fontSize, DEFAULT_TERM_FONT_SIZE);
  $('#term-scrollback').value = t.scrollback || 2000;
  const suggest = $('#term-inlinesuggest');
  if (suggest) suggest.checked = t.inlineSuggest !== false; // 缺省开
  // 主题部分:草稿从已保存设置重建,再一次性渲染(外观/字体/预设/自定义/预览)
  resetTermDraft();
  resetFontPreviewDirty();
  closeTermSubdrawers();
  renderAppearance();
  renderFontControls();
  renderPresetGrid();
  renderCustomThemes();
  renderPreview();
  markTermDirty(false);
}

/// 常规分区:应用外观(草稿在 termDraft.theme,由 fillTermSettings 一并重建) +
/// 文件双击打开的缓存目录。两处改动都只在「常规」保存时落盘。
function fillGeneralSettings() {
  const tempdir = $('#term-open-tempdir');
  // 真实可选可改可复制的路径直接显示;未配置时初始展示默认路径
  const def = state.settings && state.settings.openTempDirDefaultDir;
  tempdir.value = (state.settings && state.settings.openTempDir) || def || '';
  tempdir.placeholder = '';
  markGeneralDirty(false);
}

function fillLogSettings() {
  const sl = (state.settings && state.settings.sessionLog) || {};
  $('#setlog-auto').checked = !!sl.auto;
  const dir = $('#setlog-dir');
  // 同缓存目录:真实可选可改可复制的路径直接显示;未配置时初始展示默认路径
  const def = state.settings && state.settings.sessionLogDefaultDir;
  dir.value = sl.dir || def || '';
  dir.placeholder = '';
  // 默认格式是 cast 录像:未知/缺失值一律回落到它(后端 config 的缺省同口径)
  const format = ['text', 'raw'].includes(sl.format) ? sl.format : 'cast';
  document.querySelector(`input[name="setlog-format"][value="${format}"]`).checked = true;
  $('#setlog-timestamps').checked = sl.timestamps !== false;
  $('#setlog-screen').checked = sl.includeScreen !== false;
}

function showSection(section, { focus = false, remember = false } = {}) {
  const target = SETTINGS_SECTIONS.includes(section) ? section : 'general';
  if (remember && target !== settingsSection()) rememberSection(target);
  for (const tab of document.querySelectorAll('#modal-settings .settings-tab')) {
    const on = tab.dataset.section === target;
    tab.setAttribute('aria-selected', String(on));
    tab.tabIndex = on ? 0 : -1;
    if (on && focus) tab.focus();
  }
  for (const sec of document.querySelectorAll('#modal-settings .settings-sec')) sec.classList.toggle('hidden', sec.dataset.section !== target);
  ensureSettingsNavGlide()?.sync();
  if (target === 'cloud') {
    closeCloudForm();
    refreshCloudAccounts();
  } else if (target === 'keys') {
    // 每次进入按已保存值重建(丢弃上次未保存的录制草稿)
    resetKeyDraft();
    renderKeymapTable();
  }
}

/// 打开设置窗口并切到指定分区;未指定分区时打开上次用户在设置内选择的分区(首次默认「常规」),
/// 显式深链(如 openSettings('ai') / openSettings('cloud'))只跳转不覆写记忆分区;
/// 已打开时只切分区(表单里未保存的内容保留)。
export function openSettings(section) {
  const target = section === undefined || section === null || section === ''
    ? readRememberedSection()
    : (SETTINGS_SECTIONS.includes(section) ? section : 'general');
  const wasOpen = settingsOpen();
  if (!wasOpen) {
    fillGeneralSettings();
    fillTermSettings();
    fillLogSettings();
    openAiSettings(); // 填 AI 表单并打开窗口
  }
  showSection(target, { focus: true });
  // 首次打开时 openModal 会聚焦弹窗内第一个可见输入控件(终端分区的字体下拉),
  // 浏览器随之把分区滚到该控件,外观分段与预设首行会被滚出视口。进入分区后回到
  // 顶部,实时预览/外观分段/预设首行完整可见;已打开时保留原来的滚动位置。
  if (!wasOpen) {
    const sec = $('#settings-sec-' + target);
    if (sec) sec.scrollTop = 0;
    ensureSettingsNavGlide()?.sync({ instant: true });
  }
}

export function bindSettings() {
  ensureSettingsNavGlide();
  const tabs = [...document.querySelectorAll('#modal-settings .settings-tab')];
  for (const tab of tabs) {
    tab.addEventListener('click', () => showSection(tab.dataset.section, { remember: true }));
    tab.addEventListener('keydown', (event) => {
      const index = tabs.indexOf(tab);
      const next = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: tabs.length - 1 }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      showSection(tabs[(next + tabs.length) % tabs.length].dataset.section, { focus: true, remember: true });
    });
  }
  bindTermThemeUI();
  $('#btn-general-cancel').addEventListener('click', dismissSettings);
  $('#btn-general-save').addEventListener('click', saveGeneralSettings);
  $('#term-open-tempdir').addEventListener('input', () => markGeneralDirty(true));
  $('#btn-term-cancel').addEventListener('click', dismissSettings);
  $('#btn-term-save').addEventListener('click', saveTermSettings);
  $('#btn-log-cancel').addEventListener('click', dismissSettings);
  $('#btn-log-save').addEventListener('click', saveLogSettings);
  // 回放录像:先收起设置窗再开回放器,避免 #modal-settings 与 #modal-cast-player
  // 两层同色遮罩叠加(回放器是顶层工作窗口,不应叠在设置窗之上)。
  $('#btn-cast-replay').addEventListener('click', () => {
    closeModal('#modal-settings');
    openCastPlayer();
  });
  $('#setlog-pick').addEventListener('click', async () => {
    try {
      const current = $('#setlog-dir').value.trim();
      const picked = await api('dialog:pickDirectory', { defaultPath: current });
      if (picked) $('#setlog-dir').value = picked;
    } catch { /* 取消选择不提示 */ }
  });
  // 缓存目录:框内文件夹图标 = 选择目录并覆盖输入值,默认定位到当前路径
  $('#btn-term-tempdir-pick').addEventListener('click', async () => {
    try {
      const current = $('#term-open-tempdir').value.trim();
      const picked = await api('dialog:pickDirectory', { defaultPath: current });
      if (picked) {
        $('#term-open-tempdir').value = picked;
        markGeneralDirty(true);
      }
    } catch { /* 取消选择不提示 */ }
  });
  bindTermFontUI();
  bindKeymapUI();
}


export async function saveTermSettings() {
  // 越界字号(如手输 120)保存前纠回 [10,20] 并回填输入框,落盘值与预览/终端一致
  const sizeInput = $('#term-fontsize');
  const fontSize = clampTermFontSize(sizeInput?.value, DEFAULT_TERM_FONT_SIZE);
  if (sizeInput) sizeInput.value = fontSize;
  const patch = {
    terminal: {
      fontSize,
      // 与「常规」的实时预览共用同一份主题草稿,保存时任一份都同步落盘
      theme: termDraft.theme,
      scrollback: Number($('#term-scrollback').value) || 2000,
      inlineSuggest: !!($('#term-inlinesuggest') && $('#term-inlinesuggest').checked),
      // 终端配色与字体:与「应用外观」解耦的独立配置,自定义主题整份带上
      palette: termDraft.palette,
      fontFamily: draftFontFamily(),
      customThemes: termDraft.customThemes.map(cloneTheme),
    },
  };
  try {
    const saved = await api('settings:save', patch);
    state.settings = mergeSettingsPreservingSnippets(state.settings, saved);
  } catch (e) {
    toast(e?.message || '保存失败', 'error');
    return;
  }
  // 自定义键位可能随 settings 更新:清缓存让下一次匹配/提示重新解析。
  invalidateKeymapCache();
  dismissSettings(); // 关窗口,同时回滚主题预览并丢弃 AI 分区未保存的草稿
  // 全部即时应用:applyTheme 同步顶层 HTML data-theme 与所有终端实例配色;
  // 回滚行数改 options 后 xterm 内部会触发一次 resize 并按新上限裁剪缓冲区(旧行随之释放),无需重建终端。
  const ts = (state.settings && state.settings.terminal) || {};
  applyTheme(ts.theme || 'nebula', { force: true });
  const savedFontSize = clampTermFontSize(ts.fontSize, DEFAULT_TERM_FONT_SIZE);
  const scrollback = Number(ts.scrollback) || 2000;
  for (const s of state.sessions.values()) {
    try {
      s.term.options.fontSize = savedFontSize;
      s.term.options.scrollback = scrollback;
    } catch { /* ignore */ }
  }
  // 字体族改动会改变字符宽度,必须重算几何并同步远端 PTY;保存成功后清空预览脏标
  applyTermFont();
  resetFontPreviewDirty();
  // 字号变化会改变字符网格,需重算几何并同步远端 PTY(只对本标签已挂载的会话)
  for (const s of visibleSessions()) {
    try { s.fit.fit(); } catch { /* ignore */ }
  }
  scheduleResizeSync();
  fitAllVisible();
  // 行内补全开关即时生效:终端模块自己决定重画还是收起已显示的灰字
  window.dispatchEvent(new CustomEvent('nb:inline-suggest'));
  toast('终端设置已应用', 'success');
}

/// 「常规」分区保存:应用全局外观(窗口主题)与文件双击打开的缓存目录。
export async function saveGeneralSettings() {
  const patch = {
    terminal: {
      // 与预览共用同一份主题草稿,与终端分区保存同口径
      theme: termDraft.theme,
    },
    openTempDir: $('#term-open-tempdir').value.trim(),
  };
  try {
    const saved = await api('settings:save', patch);
    state.settings = mergeSettingsPreservingSnippets(state.settings, saved);
    dismissSettings(); // 关窗口,同时回滚未保存的终端草稿并丢弃其它分区草稿
    applyTheme((state.settings.terminal && state.settings.terminal.theme) || 'nebula', { force: true });
    toast('常规设置已保存', 'success');
  } catch (e) {
    toast(e?.message || '保存失败', 'error');
  }
}

async function saveLogSettings() {
  const patch = {
    sessionLog: {
      auto: $('#setlog-auto').checked,
      dir: $('#setlog-dir').value.trim(),
      format: document.querySelector('input[name="setlog-format"]:checked')?.value || 'cast',
      timestamps: $('#setlog-timestamps').checked,
      includeScreen: $('#setlog-screen').checked,
    },
  };
  try {
    const saved = await api('settings:save', patch);
    state.settings = mergeSettingsPreservingSnippets(state.settings, saved);
    dismissSettings(); // 关窗口,同时回滚主题预览并丢弃其它分区未保存的草稿
    toast('会话录制设置已保存（对之后开始的录制生效）', 'success');
  } catch (e) {
    toast(e?.message || '保存失败', 'error');
  }
}

// 快捷键子模块的取消/窗口状态由门面注入(避免 keymap-ui 反向 import 本文件)。
configureKeymapUI({ onDismiss: dismissSettings, isOpen: settingsOpen });


// 兼容所在文件原导出名(测试/入口仍从 settings.js 取)。
export { renderKeymapTable, saveKeybindings };
