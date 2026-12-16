import { createFakeDom, loadModule } from './vm-module-loader.mjs';

const CORE = 'src/modules/core.js';
const AI = 'src/modules/ai.js';
const CLOUD = 'src/modules/cloud.js';
const COMMANDS = 'src/modules/commands.js';
const TERMINAL = 'src/modules/terminal.js';
const ICONS = 'src/shared/icons.js';
const THEME = 'src/modules/theme.js';
const CAST = 'src/modules/cast-player.js';

const SECTIONS = ['general', 'terminal', 'ai', 'cloud', 'log', 'keys'];
const DEFAULT_FONT = '"SF Mono", Menlo, Consolas, "Liberation Mono", monospace';
const JETBRAINS = '"JetBrainsMono Nerd Font", "JetBrains Mono", monospace';

function accelText(spec) {
  if (!spec) return '';
  return String(spec)
    .split('+')
    .map((part) => (part.length <= 1 ? part.toUpperCase() : part[0].toUpperCase() + part.slice(1)))
    .join('+');
}

function clone(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

function mergeKeybindings(current, patch) {
  const next = { ...(current || {}) };
  for (const [id, specs] of Object.entries(patch || {})) {
    if (specs === null) delete next[id];
    else next[id] = specs;
  }
  return next;
}

function appendEl(document, parent, tag, opts = {}) {
  const el = document.createElement(tag);
  if (opts.id) el.id = opts.id;
  if (opts.cls) el.className = opts.cls;
  if (opts.type) el.setAttribute('type', opts.type);
  if (opts.name) el.setAttribute('name', opts.name);
  if (opts.role) el.setAttribute('role', opts.role);
  for (const [k, v] of Object.entries(opts.attrs || {})) el.setAttribute(k, v);
  for (const [k, v] of Object.entries(opts.dataset || {})) el.dataset[k] = v;
  if (opts.value !== undefined) el.value = opts.value;
  if (opts.placeholder !== undefined) el.setAttribute('placeholder', opts.placeholder);
  if (opts.title !== undefined) el.title = opts.title;
  if (opts.checked !== undefined) el.checked = opts.checked;
  if (opts.text !== undefined) el.textContent = opts.text;
  if (opts.parent) opts.parent.appendChild(el);
  else if (parent) parent.appendChild(el);
  return el;
}

function buildDom(document) {
  const byId = (id) => document.querySelector('#' + id);
  const modal = appendEl(document, document.body, 'section', { id: 'modal-settings', cls: 'modal hidden' });
  for (const sec of SECTIONS) {
    appendEl(document, modal, 'button', {
      id: 'settings-tab-' + sec,
      cls: 'settings-tab',
      type: 'button',
      role: 'tab',
      dataset: { section: sec },
      attrs: { 'aria-controls': 'settings-sec-' + sec, 'aria-selected': 'false' },
    });
  }
  const secEl = {};
  for (const sec of SECTIONS) {
    secEl[sec] = appendEl(document, modal, 'section', {
      id: 'settings-sec-' + sec,
      cls: 'settings-sec hidden',
      dataset: { section: sec },
      role: 'tabpanel',
    });
  }

  // 常规
  const general = secEl.general;
  appendEl(document, general, 'span', { id: 'general-draft-status', text: '未修改' });
  appendEl(document, general, 'input', { id: 'term-open-tempdir', type: 'text' });
  appendEl(document, general, 'button', { id: 'btn-term-tempdir-pick', text: '选择' });
  appendEl(document, general, 'button', { id: 'btn-general-cancel', text: '取消' });
  appendEl(document, general, 'button', { id: 'btn-general-save', text: '保存' });
  const slider = appendEl(document, general, 'div', { id: 'term-appearance-slider', cls: 'segmented-slider', dataset: { value: 'nebula' } });
  for (const theme of ['nebula', 'light']) {
    appendEl(document, slider, 'button', {
      cls: 'segmented-item' + (theme === 'nebula' ? ' active' : ''),
      type: 'button',
      dataset: { value: theme },
      attrs: { 'aria-checked': String(theme === 'nebula') },
      text: theme,
    });
  }
  appendEl(document, general, 'span', { id: 'term-follow-desc' });
  appendEl(document, general, 'span', { id: 'term-follow-swatch' });

  // 终端
  const terminal = secEl.terminal;
  appendEl(document, terminal, 'span', { id: 'term-draft-status', text: '未修改' });
  appendEl(document, terminal, 'span', { id: 'term-preview-name' });
  appendEl(document, terminal, 'span', { id: 'term-preview-meta' });
  appendEl(document, terminal, 'span', { id: 'term-palette-badge' });
  const screen = appendEl(document, terminal, 'div', { id: 'term-preview-screen' });
  appendEl(document, screen, 'span', { cls: 'tp-ghost', text: 'ghost' });

  const fontSel = appendEl(document, terminal, 'select', { id: 'term-font-preset' });
  fontSel.options = [{ value: '' }, { value: '__custom__' }, { value: JETBRAINS }];
  fontSel.value = DEFAULT_FONT;
  appendEl(document, terminal, 'input', { id: 'term-fontfamily', type: 'text', cls: 'hidden' });
  appendEl(document, terminal, 'input', { id: 'term-fontsize', type: 'number', value: '12' });
  appendEl(document, terminal, 'input', { id: 'term-scrollback', type: 'number', value: '2000' });
  appendEl(document, terminal, 'input', { id: 'term-inlinesuggest', type: 'checkbox', checked: true });

  appendEl(document, terminal, 'div', { id: 'term-preset-grid' });
  const follow = appendEl(document, terminal, 'button', {
    id: 'term-preset-follow',
    cls: 'term-follow-card active',
    type: 'button',
    dataset: { paletteId: 'follow' },
  });
  appendEl(document, follow, 'span', { id: 'term-follow-check' });
  appendEl(document, terminal, 'span', { id: 'term-custom-count-lbl', text: '自定义主题 (0)' });
  appendEl(document, terminal, 'div', { id: 'term-custom-empty' });
  appendEl(document, terminal, 'div', { id: 'term-custom-grid', cls: 'hidden' });

  appendEl(document, terminal, 'button', { id: 'btn-palette-clone', text: '克隆' });
  appendEl(document, terminal, 'button', { id: 'btn-palette-new', text: '新建' });
  appendEl(document, terminal, 'button', { id: 'btn-palette-import', text: '导入' });
  appendEl(document, terminal, 'button', { id: 'btn-palette-export', text: '导出' });

  const editor = appendEl(document, terminal, 'div', { id: 'term-theme-editor', cls: 'hidden' });
  appendEl(document, editor, 'input', { id: 'term-custom-name', type: 'text' });
  appendEl(document, editor, 'div', { id: 'term-color-core-grid' });
  appendEl(document, editor, 'div', { id: 'term-color-std-grid' });
  appendEl(document, editor, 'div', { id: 'term-color-bright-grid' });
  const warn = appendEl(document, editor, 'div', { id: 'term-editor-contrast-warn', cls: 'hidden' });
  appendEl(document, warn, 'span', { id: 'term-editor-contrast-text' });
  appendEl(document, editor, 'button', { id: 'btn-fix-contrast', text: '自动修正' });
  appendEl(document, editor, 'button', { id: 'btn-editor-close', text: '关闭' });
  appendEl(document, editor, 'button', { id: 'btn-editor-export', text: '导出' });

  const importDrawer = appendEl(document, terminal, 'div', { id: 'term-import-drawer', cls: 'hidden' });
  appendEl(document, importDrawer, 'input', { id: 'term-import-input', type: 'text' });
  appendEl(document, importDrawer, 'input', { id: 'term-import-name', type: 'text' });
  appendEl(document, importDrawer, 'div', { id: 'term-import-preview', cls: 'hidden' });
  appendEl(document, importDrawer, 'span', { id: 'term-import-status' });
  appendEl(document, importDrawer, 'div', { id: 'term-import-chips' });
  appendEl(document, importDrawer, 'button', { id: 'btn-import-apply', text: '应用' });
  appendEl(document, importDrawer, 'button', { id: 'btn-import-close', text: '关闭' });
  appendEl(document, importDrawer, 'button', { id: 'btn-import-cancel', text: '取消' });
  appendEl(document, importDrawer, 'input', { id: 'term-import-file', type: 'file' });

  const exportDrawer = appendEl(document, terminal, 'div', { id: 'term-export-drawer', cls: 'hidden' });
  appendEl(document, exportDrawer, 'span', { id: 'term-export-title' });
  appendEl(document, exportDrawer, 'textarea', { id: 'term-export-output' });
  appendEl(document, exportDrawer, 'button', { id: 'btn-export-copy', text: '复制' });
  appendEl(document, exportDrawer, 'button', { id: 'btn-export-download', text: '下载' });
  appendEl(document, exportDrawer, 'button', { id: 'btn-export-close', text: '关闭' });

  appendEl(document, terminal, 'button', { id: 'btn-term-cancel', text: '取消' });
  appendEl(document, terminal, 'button', { id: 'btn-term-save', text: '保存' });

  // 录制
  const log = secEl.log;
  appendEl(document, log, 'input', { id: 'setlog-auto', type: 'checkbox' });
  appendEl(document, log, 'input', { id: 'setlog-dir', type: 'text' });
  appendEl(document, log, 'button', { id: 'setlog-pick', text: '选择目录' });
  for (const fmt of ['cast', 'text', 'raw']) {
    appendEl(document, log, 'input', {
      id: 'setlog-format-' + fmt,
      type: 'radio',
      name: 'setlog-format',
      value: fmt,
      checked: fmt === 'cast',
    });
  }
  appendEl(document, log, 'input', { id: 'setlog-timestamps', type: 'checkbox', checked: true });
  appendEl(document, log, 'input', { id: 'setlog-screen', type: 'checkbox', checked: true });
  appendEl(document, log, 'button', { id: 'btn-log-cancel', text: '取消' });
  appendEl(document, log, 'button', { id: 'btn-log-save', text: '保存' });

  // 快捷键
  const keys = secEl.keys;
  appendEl(document, keys, 'input', { id: 'keys-search', type: 'text' });
  appendEl(document, keys, 'div', { id: 'keys-conflict' });
  appendEl(document, keys, 'button', { id: 'btn-keys-close', text: '关闭' });
  appendEl(document, keys, 'button', { id: 'btn-keys-save', text: '保存' });
  appendEl(document, keys, 'button', { id: 'btn-keys-reset-all', text: '恢复全部默认' });
  appendEl(document, keys, 'table', { id: 'settings-keys-tbody' });

  appendEl(document, document.body, 'button', { id: 'btn-cast-replay', text: '回放' });
  return byId;
}

function defaultSettings(overrides = {}) {
  return {
    terminal: {
      fontSize: 14,
      theme: 'nebula',
      scrollback: 5000,
      inlineSuggest: true,
      palette: 'follow',
      fontFamily: '',
      customThemes: [],
    },
    openTempDir: '/tmp/open',
    openTempDirDefaultDir: '/tmp/default-open',
    sessionLog: {
      auto: true,
      dir: '/logs',
      format: 'text',
      timestamps: false,
      includeScreen: true,
    },
    sessionLogDefaultDir: '/default/logs',
    keybindings: {},
    ...overrides,
  };
}

async function makeEnv({ settings = {}, sessions = null, onSave = null, openAiOpensModal = true } = {}) {
  const dom = createFakeDom();
  const { document, window, globals } = dom;
  const byId = buildDom(document);
  const calls = {
    api: [],
    toast: [],
    openAiSettings: 0,
    closeAiSettings: 0,
    closeCloudForm: 0,
    refreshCloudAccounts: 0,
    applyTheme: [],
    previewTheme: [],
    applyAccelTitles: 0,
    closeModal: [],
    fitAllVisible: 0,
    scheduleResizeSync: 0,
    castPlayer: [],
    refreshCloudAccountsAt: 0,
  };
  const state = {
    settings: defaultSettings(settings),
    sessions: sessions || new Map(),
    activeId: null,
  };
  state.settings.terminal = { ...defaultSettings().terminal, ...(settings.terminal || {}) };
  state.settings.sessionLog = { ...defaultSettings().sessionLog, ...(settings.sessionLog || {}) };

  const mergeSave = (payload) => {
    const cur = state.settings;
    const next = { ...cur, ...payload };
    if (payload.terminal) next.terminal = { ...(cur.terminal || {}), ...payload.terminal };
    if (payload.sessionLog) next.sessionLog = { ...(cur.sessionLog || {}), ...payload.sessionLog };
    if (payload.keybindings) next.keybindings = mergeKeybindings(cur.keybindings, payload.keybindings);
    return next;
  };

  const apiBehavior = { onSave };
  const api = async (channel, payload) => {
    const snapshot = clone(payload);
    calls.api.push({ channel, payload: snapshot });
    if (channel === 'settings:save') {
      if (apiBehavior.onSave) return apiBehavior.onSave(snapshot, mergeSave(snapshot));
      return mergeSave(snapshot);
    }
    if (channel === 'dialog:pickDirectory') return calls.pickDir ?? '';
    return undefined;
  };

  const applyAccelTitles = Object.assign(function applyAccelTitlesStub() { calls.applyAccelTitles += 1; }, {});
  const coreStub = {
    $: (sel) => document.querySelector(sel),
    accel: accelText,
    api,
    applyAccelTitles,
    closeModal: (sel) => {
      calls.closeModal.push(sel);
      const target = document.querySelector(sel);
      if (target) target.classList.add('hidden');
    },
    state,
    toast: (msg, type) => calls.toast.push({ msg, type }),
    __fallback: () => () => {},
  };

  const aiStub = {
    openAiSettings: () => {
      calls.openAiSettings += 1;
      if (openAiOpensModal) byId('modal-settings').classList.remove('hidden');
    },
    closeAiSettings: () => { calls.closeAiSettings += 1; },
  };
  const cloudStub = {
    closeCloudForm: () => { calls.closeCloudForm += 1; },
    refreshCloudAccounts: () => { calls.refreshCloudAccounts += 1; },
  };
  const commandsStub = {
    listCommands: () => [
      { id: 'tab.new', label: '新建标签' },
      { id: 'settings.open', label: '设置' },
      { id: 'term.copy', label: '复制' },
      { id: 'term.paste', label: '粘贴' },
      { id: 'palette.open', label: '命令面板' },
    ],
  };
  const terminalStub = {
    fitAllVisible: () => { calls.fitAllVisible += 1; },
    scheduleResizeSync: () => { calls.scheduleResizeSync += 1; },
    visibleSessions: () => [...state.sessions.values()],
  };
  const iconsStub = { icon: () => '<svg data-icon="stub"></svg>' };

  const realTheme = await loadModule(THEME, { stubs: { [CORE]: coreStub }, globals });
  const themeStub = {
    ...realTheme,
    applyTheme: (themeKey, stateRef) => {
      calls.applyTheme.push(themeKey);
      return realTheme.applyTheme(themeKey, stateRef);
    },
    previewTheme: (draft, stateRef) => {
      calls.previewTheme.push({
        theme: draft?.theme,
        paletteId: draft?.paletteId,
        customThemes: draft?.customThemes?.length ?? 0,
      });
      return realTheme.previewTheme(draft, stateRef);
    },
  };

  const stubs = {
    [CORE]: coreStub,
    [AI]: aiStub,
    [CLOUD]: cloudStub,
    [COMMANDS]: commandsStub,
    [TERMINAL]: terminalStub,
    [ICONS]: iconsStub,
    [THEME]: themeStub,
    [CAST]: { openCastPlayer: (...a) => calls.castPlayer.push(a) },
  };
  let mod;
  try {
    mod = await loadModule('src/modules/settings.js', { stubs, globals });
  } catch (e) {
    // 调试时给出完整导入链
    throw e;
  }
  const commandsRef = {};

  return { dom, document, window, globals, byId, state, calls, mod, themeStub, coreStub, stubs, realTheme, commandsRef, apiBehavior };
}

function keydown(window, init) {
  return new window.KeyboardEvent('keydown', init);
}

function clickElement(window, el) {
  el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
}

export { CORE, AI, CLOUD, COMMANDS, TERMINAL, ICONS, THEME, CAST, SECTIONS, DEFAULT_FONT, JETBRAINS, accelText, clone, mergeKeybindings, appendEl, buildDom, defaultSettings, makeEnv, keydown, clickElement };
