// Phase 2 Wave 2B 设计语言收敛回归门禁：
// 1) Tier 1 滑块高亮 (bindGlideHighlight)：#snippet-list(排除 .editing)、#hist-list、#batch-hosts、.settings-nav、#hl-groups、#model-picker-list、#host-tags-menu、#host-jump-menu；
// 2) bindSmoothDetails：#acc-meta / #acc-advanced (hosts/modal-form.js) 与 #about-update-details (updater.js)；
// 3) Gate 1 抛光：saveTermSettings() 保存后重置 fontPreviewDirty，后续取消不误触发回滚重排；
// 4) cloud.js .cloud-tabs syncSegmentedThumb 接线、keyframes 去重 (nb-spin)、<kbd> token 统一；
// 5) 13 份自有 CSS 零硬切 :hover、零 :active 裸 scale(0.9x)、Tier 1 宿主 z-index 提升与非绑定态回退。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadModule } from './helpers/vm-module-loader.mjs';
import { createFakeDom } from './helpers/vm-fake-dom.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const OWNED_CSS_FILES = [
  'src/styles/modals.css',
  'src/styles/modals-misc.css',
  'src/styles/modals-batch.css',
  'src/styles/modals-host-edit.css',
  'src/styles/modals-host-library.css',
  'src/styles/modals-io.css',
  'src/styles/modals-io-report.css',
  'src/styles/modals-model-config.css',
  'src/styles/right-panel-commands.css',
  'src/styles/base-switch.css',
  'src/styles/terminal-theme.css',
  'src/styles/editor-cast-theme.css',
  'src/styles/editor-cast-theme-colors.css',
];

function mkEl(doc, tag, { id = '', cls = '', attrs = {} } = {}) {
  const el = doc.createElement(tag);
  if (id) el.id = id;
  if (cls) el.className = cls;
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

function setRowRect(el, top, height = 32) {
  el.offsetTop = top;
  el.offsetHeight = height;
  el.offsetWidth = 220;
  el.getBoundingClientRect = () => ({ left: 0, top, right: 220, bottom: top + height, width: 220, height });
}

function dispatchPointer(target, type) {
  target.dispatchEvent({ type, target, bubbles: true, cancelable: true, preventDefault() {}, stopPropagation() {} });
}

test('Tier 1 glide: #snippet-list 绑定滑块、insetX=6、排除 .editing 行并在空列表时隐藏', async () => {
  const dom = createFakeDom();
  const { document, globals } = dom;
  const modal = mkEl(document, 'div', { id: 'modal-snippets', cls: 'modal' });
  const search = mkEl(document, 'input', { id: 'snippet-search' });
  const list = mkEl(document, 'div', { id: 'snippet-list', cls: 'rp-list modal-snippet-list' });
  modal.appendChild(search);
  modal.appendChild(list);
  document.body.appendChild(modal);

  const glideMod = await loadModule('src/modules/core/glide.js', { globals });
  const state = { settings: { snippets: [
    { name: 'disk', cmd: 'df -h', parameterized: false },
    { name: 'mem', cmd: 'free -m', parameterized: false },
  ] }, sessions: new Map(), activeId: null };
  const snippets = await loadModule('src/modules/snippets.js', {
    stubs: {
      'src/modules/core.js': {
        $: (sel) => document.querySelector(sel),
        api: async (_ch, p) => p,
        askPrompt: async () => null,
        closeModal() {},
        openModal() {},
        setModalDismissHandler() {},
        state,
        toast() {},
        bindGlideHighlight: glideMod.bindGlideHighlight,
      },
      'src/modules/terminal.js': { feedTrusted: async () => ({ ok: true }) },
      'src/shared/icons.js': { icon: (n) => `<svg data-icon="${n}"></svg>` },
    },
    globals,
  });

  snippets.bindSnippetSearch();
  snippets.renderSnippets();

  assert.equal(list.classList.contains('nb-glide-host'), true, '#snippet-list 应挂 .nb-glide-host');
  const layer = list.children.find((c) => c.classList.contains('nb-glide-layer'));
  assert.ok(layer, '#snippet-list 应生成单滑块层');
  assert.equal(layer.getAttribute('aria-hidden'), 'true');
  assert.equal(layer.style.getPropertyValue('--glide-x'), '6px');

  const rows = list.children.filter((c) => c.classList.contains('snippet-row'));
  assert.equal(rows.length, 2);
  setRowRect(rows[0], 6, 30);
  setRowRect(rows[1], 38, 30);

  dispatchPointer(rows[1], 'pointerover');
  assert.equal(layer.style.getPropertyValue('--glide-o'), '1');
  assert.equal(layer.style.getPropertyValue('--glide-y'), '38px');

  // 进入编辑态：.editing 行必须被 excludeSelector 屏蔽，滑块隐藏
  rows[0].querySelector('.s-edit').click();
  const editRow = list.children.find((c) => c.classList.contains('editing'));
  assert.ok(editRow, '点击编辑后应出现 .snippet-row.editing');
  setRowRect(editRow, 6, 34);
  dispatchPointer(editRow, 'pointerover');
  const layerAfter = list.children.find((c) => c.classList.contains('nb-glide-layer'));
  assert.equal(layerAfter.style.getPropertyValue('--glide-o'), '0', '.editing 行不得显示滑块');

  // 空列表隐藏滑块
  state.settings.snippets = [];
  snippets.renderSnippets();
  const layerEmpty = list.children.find((c) => c.classList.contains('nb-glide-layer'));
  assert.ok(!layerEmpty || layerEmpty.style.getPropertyValue('--glide-o') === '0');
});

test('Tier 1 glide: #hist-list 与 #batch-hosts (tools.js) 绑定滑块并遵循 .locked 排除', async () => {
  const dom = createFakeDom();
  const { document, globals } = dom;
  const histList = mkEl(document, 'div', { id: 'hist-list', cls: 'rp-list modal-hist-list' });
  const batchHosts = mkEl(document, 'div', { id: 'batch-hosts', cls: 'batch-hosts' });
  const batchSearch = mkEl(document, 'input', { id: 'batch-search' });
  const batchSummary = mkEl(document, 'span', { id: 'batch-sel-summary' });
  for (const el of [histList, batchHosts, batchSearch, batchSummary]) document.body.appendChild(el);

  const glideMod = await loadModule('src/modules/core/glide.js', { globals });
  const state = {
    hosts: [{ id: 'h1', name: 'web-01', host: '10.0.0.1', username: 'root', port: 22 }],
    sessions: new Map(),
    activeId: null,
  };
  const tools = await loadModule('src/modules/tools.js', {
    stubs: {
      'src/modules/core.js': {
        $: (sel) => document.querySelector(sel),
        api: async (ch) => (ch === 'history:list' ? [{ cmd: 'uptime', host: 'web-01' }] : []),
        askConfirm: async () => true,
        closeModal() {},
        copyText: async () => true,
        openModal() {},
        state,
        stripFpMark: (s) => s,
        toast() {},
        bindGlideHighlight: glideMod.bindGlideHighlight,
      },
      'src/modules/overlay-manager.js': { openOverlay() {}, closeOverlay() {} },
      'src/modules/terminal.js': { feedTrusted: async () => ({ ok: true }) },
      'src/modules/snippets.js': { addSnippetFromCmd: async () => false, isSnippetCmd: () => false },
      'src/shared/icons.js': { icon: (n) => `<svg data-icon="${n}"></svg>` },
    },
    globals,
  });

  await tools.renderHistory('');
  assert.equal(histList.classList.contains('nb-glide-host'), true);
  const histLayer = histList.children.find((c) => c.classList.contains('nb-glide-layer'));
  assert.ok(histLayer);
  assert.equal(histLayer.style.getPropertyValue('--glide-x'), '6px');
  const histRow = histList.children.find((c) => c.classList.contains('hist-row'));
  setRowRect(histRow, 6, 28);
  dispatchPointer(histRow, 'pointerover');
  assert.equal(histLayer.style.getPropertyValue('--glide-o'), '1');

  tools.renderBatchHosts();
  assert.equal(batchHosts.classList.contains('nb-glide-host'), true);
  const batchLayer = batchHosts.children.find((c) => c.classList.contains('nb-glide-layer'));
  assert.ok(batchLayer);
  assert.equal(batchLayer.style.getPropertyValue('--glide-x'), '6px');
  const lbl = batchHosts.children.find((c) => c.tagName === 'LABEL');
  setRowRect(lbl, 6, 36);
  dispatchPointer(lbl, 'pointerover');
  assert.equal(batchLayer.style.getPropertyValue('--glide-o'), '1');
  batchHosts.classList.add('locked');
  dispatchPointer(lbl, 'pointerover');
  assert.equal(batchLayer.style.getPropertyValue('--glide-o'), '0', '.batch-hosts.locked 时应排除滑块');
});

test('Tier 1 glide + Gate 1: .settings-nav 绑定滑块，saveTermSettings 重置 fontPreviewDirty', async () => {
  const dom = createFakeDom();
  const { document, globals } = dom;
  const modal = mkEl(document, 'div', { id: 'modal-settings', cls: 'modal' });
  const nav = mkEl(document, 'nav', { cls: 'settings-nav' });
  for (const sec of ['general', 'terminal', 'ai', 'cloud', 'log', 'keys']) {
    const tab = mkEl(document, 'button', { id: `settings-tab-${sec}`, cls: 'settings-tab', attrs: { 'data-section': sec, 'aria-selected': sec === 'general' ? 'true' : 'false' } });
    setRowRect(tab, ['general', 'terminal', 'ai', 'cloud', 'log', 'keys'].indexOf(sec) * 34, 32);
    nav.appendChild(tab);
    const panel = mkEl(document, 'section', { id: `settings-sec-${sec}`, cls: 'settings-sec' + (sec === 'general' ? '' : ' hidden'), attrs: { 'data-section': sec } });
    modal.appendChild(panel);
  }
  modal.appendChild(nav);
  for (const id of [
    'term-fontsize', 'term-scrollback', 'term-inlinesuggest', 'term-open-tempdir',
    'setlog-auto', 'setlog-dir', 'setlog-timestamps', 'setlog-screen',
    'btn-general-cancel', 'btn-general-save', 'btn-term-cancel', 'btn-term-save',
    'btn-log-cancel', 'btn-log-save', 'btn-cast-replay', 'setlog-pick', 'btn-term-tempdir-pick',
  ]) modal.appendChild(mkEl(document, 'input', { id }));
  const radio = mkEl(document, 'input', { attrs: { type: 'radio', name: 'setlog-format', value: 'cast' } });
  modal.appendChild(radio);
  document.body.appendChild(modal);

  let fontApplyCalls = 0;
  let resetDirtyCalls = 0;
  const state = { settings: { terminal: { fontSize: 14, theme: 'nebula', scrollback: 2000 } }, sessions: new Map() };
  const settings = await loadModule('src/modules/settings.js', {
    stubs: {
      'src/modules/core.js': {
        $: (sel) => document.querySelector(sel),
        api: async (_ch, patch) => ({ ...state.settings, ...patch }),
        closeModal() {},
        state,
        toast() {},
      },
      'src/modules/ai.js': { closeAiSettings() {}, openAiSettings() {} },
      'src/modules/cloud.js': { closeCloudForm() {}, refreshCloudAccounts() {} },
      'src/modules/keymap.js': { invalidateKeymapCache() {} },
      'src/modules/terminal.js': { fitAllVisible() {}, scheduleResizeSync() {}, visibleSessions: () => [] },
      'src/modules/theme.js': { DEFAULT_TERM_FONT_SIZE: 14, applyTheme: (t) => t, clampTermFontSize: (v, d) => Number(v) || d, isThemePreviewActive: () => false },
      'src/modules/cast-player.js': { openCastPlayer() {} },
      'src/modules/settings/keymap-ui.js': { bindKeymapUI() {}, configureKeymapUI() {}, renderKeymapTable() {}, resetKeyDraft() {}, saveKeybindings() {} },
      'src/modules/settings/term-draft.js': {
        cloneTheme: (x) => x, draftFontFamily: () => '', markGeneralDirty() {}, markTermDirty() {},
        resetTermDraft() {}, savedTerminal: () => state.settings.terminal, termDraft: { theme: 'nebula', palette: 'follow', customThemes: [] },
      },
      'src/modules/settings/term-font.js': {
        applySavedTermFont() {},
        applyTermFont() { fontApplyCalls++; },
        bindTermFontUI() {},
        renderFontControls() {},
        resetFontPreviewDirty() { resetDirtyCalls++; },
      },
      'src/modules/settings/term-theme.js': {
        bindTermThemeUI() {}, closeTermSubdrawers() {}, renderAppearance() {},
        renderCustomThemes() {}, renderPresetGrid() {}, renderPreview() {},
      },
    },
    globals,
  });

  settings.bindSettings();
  assert.equal(nav.classList.contains('nb-glide-host'), true, '.settings-nav 应挂 .nb-glide-host');
  settings.openSettings('terminal');
  const layer = nav.children.find((c) => c.classList.contains('nb-glide-layer'));
  assert.ok(layer);
  assert.equal(layer.style.getPropertyValue('--glide-y'), '34px', '切换到 terminal 页签后滑块应落到第 2 项');
  assert.equal(layer.dataset.mode, 'active');

  const beforeReset = resetDirtyCalls;
  await settings.saveTermSettings();
  assert.equal(fontApplyCalls, 1);
  assert.equal(resetDirtyCalls, beforeReset + 1, 'saveTermSettings() 必须调用 resetFontPreviewDirty()');
});

test('Tier 1 glide: .hl-groups (host-library.js) 与 .picker-list (models-modal.js) 绑定滑块', async () => {
  const dom = createFakeDom();
  const { document, globals } = dom;
  const hlCard = mkEl(document, 'div', { id: 'modal-host-library', cls: 'modal' });
  const hlGroups = mkEl(document, 'div', { id: 'hl-groups', cls: 'hl-groups' });
  const hlTbody = mkEl(document, 'tbody', { id: 'hl-tbody' });
  const hlEmpty = mkEl(document, 'div', { id: 'hl-empty' });
  const hlTableWrap = mkEl(document, 'div', { id: 'hl-table-wrap' });
  for (const el of [hlGroups, hlTbody, hlEmpty, hlTableWrap]) hlCard.appendChild(el);
  document.body.appendChild(hlCard);

  const hostsData = [{ id: '1', name: 'prod-1', host: '1.1.1.1', group: '生产' }];
  const hl = await loadModule('src/modules/host-library.js', {
    stubs: {
      'src/modules/core.js': {
        $: (sel) => document.querySelector(sel),
        api: async () => ({}),
        askConfirm: async () => true,
        askPrompt: async () => null,
        bindMenuButton() {},
        closeModal() {},
        openModal() {},
        setModalEscapeHandler() {},
        showCtxMenu() {},
        state: { hosts: hostsData, settings: {} },
        toast() {},
      },
      'src/modules/hosts.js': {
        STAR_NOTE: '⭐ 常用', isCloudGroup: () => false, openHostModal() {}, refreshHosts: async () => {}, renderHosts() {},
        saveUiPrefs() {}, sortGroupsByPref: (g) => g, uiPrefs: () => ({ favoriteHostIds: [], groupOrder: [], customGroups: [] }),
      },
      'src/modules/transfer.js': { openExportDialog() {}, openImportDialog() {} },
      'src/modules/terminal.js': { connectHost() {} },
      'src/shared/drag.js': { startMouseDrag() {} },
      'src/shared/icons.js': { icon: (n) => `<svg data-icon="${n}"></svg>` },
    },
    globals,
  });

  hl.bindHostLibrary();
  hl.openHostLibrary();
  assert.equal(hlGroups.classList.contains('nb-glide-host'), true, '#hl-groups 应挂 .nb-glide-host');
  const prodGroup = hlGroups.children.find((c) => c.dataset?.group === '生产');
  const allGroup = hlGroups.children.find((c) => c.dataset?.group === '');
  assert.ok(prodGroup && allGroup);
  setRowRect(prodGroup, 64, 30);
  setRowRect(allGroup, 8, 30);
  dispatchPointer(prodGroup, 'pointerover');
  const hlLayer = hlGroups.children.find((c) => c.classList.contains('nb-glide-layer'));
  assert.ok(hlLayer);
  assert.equal(hlLayer.style.getPropertyValue('--glide-x'), '8px');
  assert.equal(hlLayer.style.getPropertyValue('--glide-o'), '1');
  dispatchPointer(allGroup, 'pointerover');
  assert.equal(hlLayer.style.getPropertyValue('--glide-o'), '0', '[data-droppable="false"] 应被排除');

  // .picker-list (ai/models-modal.js)
  const pickerModal = mkEl(document, 'div', { id: 'modal-model-picker', cls: 'modal' });
  const pickerSearch = mkEl(document, 'input', { id: 'model-picker-search' });
  const pickerList = mkEl(document, 'div', { id: 'model-picker-list', cls: 'picker-list' });
  const pickerCount = mkEl(document, 'div', { id: 'model-picker-count' });
  const aiModel = mkEl(document, 'input', { id: 'ai-model' });
  for (const el of [pickerSearch, pickerList, pickerCount, aiModel]) pickerModal.appendChild(el);
  document.body.appendChild(pickerModal);

  const modelsState = {
    aiModels: [{ id: 'gpt-4o', name: 'GPT-4o' }, { id: 'claude-3', name: 'Claude 3' }],
    aiSelected: [{ id: 'gpt-4o', name: 'GPT-4o' }],
  };
  const modelsModal = await loadModule('src/modules/ai/models-modal.js', {
    stubs: {
      'src/modules/ai/config.js': { FETCH_BTN_TITLE: '', FETCH_BTN_TITLE_BUSY: '', aiDraftState: {}, aiEndpointIdentity: () => '', draftEndpoint: () => ({}), readAiDraft: () => ({}) },
      'src/modules/ai/models-config.js': { openModelConfigModal() {} },
      'src/modules/ai/request.js': { aiRequest: async () => ({}) },
      'src/modules/ai/bridge.js': { aiBridge: { renderModelSwitch() {} } },
      'src/modules/core.js': { $: (sel) => document.querySelector(sel), api: async () => [], closeModal() {}, openModal() {}, state: modelsState, toast() {} },
      'src/shared/icons.js': { icon: (n) => `<svg data-icon="${n}"></svg>` },
    },
    globals: { ...globals, CSS: { escape: (s) => String(s) } },
  });

  modelsModal.openModelPicker();
  assert.equal(pickerList.classList.contains('nb-glide-host'), true, '#model-picker-list 应挂 .nb-glide-host');
  const pLayer = pickerList.children.find((c) => c.classList.contains('nb-glide-layer'));
  assert.ok(pLayer);
  assert.equal(pLayer.style.getPropertyValue('--glide-x'), '4px');
  const items = pickerList.children.filter((c) => c.classList.contains('picker-item'));
  assert.equal(items.length, 2);
  setRowRect(items[0], 4, 42);
  setRowRect(items[1], 46, 42);
  dispatchPointer(items[1], 'pointerover');
  assert.equal(pLayer.style.getPropertyValue('--glide-o'), '1');
  assert.equal(pLayer.style.getPropertyValue('--glide-y'), '46px');
});

test('bindSmoothDetails & pop-down glide: hosts/modal-form.js (#acc-meta, #acc-advanced, .tag-menu, .jump-menu) 与 updater.js (#about-update-details)', async () => {
  const dom = createFakeDom();
  const { document, globals } = dom;
  const accMeta = mkEl(document, 'details', { id: 'acc-meta', cls: 'host-accordion' });
  const sumMeta = mkEl(document, 'summary', { cls: 'host-accordion-sum' });
  const bodyMeta = mkEl(document, 'div', { cls: 'host-accordion-body' });
  accMeta.appendChild(sumMeta);
  accMeta.appendChild(bodyMeta);

  const accAdv = mkEl(document, 'details', { id: 'acc-advanced', cls: 'host-accordion' });
  const sumAdv = mkEl(document, 'summary', { cls: 'host-accordion-sum' });
  const bodyAdv = mkEl(document, 'div', { cls: 'host-accordion-body' });
  accAdv.appendChild(sumAdv);
  accAdv.appendChild(bodyAdv);

  const tagMenu = mkEl(document, 'div', { id: 'host-tags-menu', cls: 'tag-menu hidden' });
  const jumpMenu = mkEl(document, 'div', { id: 'host-jump-menu', cls: 'jump-menu hidden' });
  const hostId = mkEl(document, 'input', { id: 'host-id' });
  const hostProto = mkEl(document, 'select', { id: 'host-protocol' });
  hostProto.value = 'ssh';
  for (const el of [accMeta, accAdv, tagMenu, jumpMenu, hostId, hostProto]) document.body.appendChild(el);

  const formMod = await loadModule('src/modules/hosts/modal-form.js', {
    stubs: {
      'src/modules/core.js': {
        $: (sel) => document.querySelector(sel),
        api: async () => ({}),
        state: { hosts: [{ id: 'h1', name: 'bastion', host: '10.0.0.1', tags: ['prod'] }] },
        toast() {},
      },
      'src/modules/overlay-manager.js': { openOverlay() {}, closeOverlay() {} },
      'src/shared/icons.js': { icon: (n) => `<svg data-icon="${n}"></svg>` },
      'src/modules/hosts/modal-badges.js': { syncHostAccordionBadges() {} },
      'src/modules/hosts/modal-errors.js': { clearHostFormErrors() {} },
    },
    globals,
  });

  formMod.toggleProtocolRows();
  assert.equal(accMeta.classList.contains('nb-fold-details'), true, '#acc-meta 应接入 bindSmoothDetails');
  assert.equal(accAdv.classList.contains('nb-fold-details'), true, '#acc-advanced 应接入 bindSmoothDetails');
  assert.ok(accMeta.querySelector('.nb-fold > .nb-fold-inner'), '#acc-meta 应包裹 .nb-fold > .nb-fold-inner');
  sumMeta.click();
  assert.equal(accMeta.open, true, '点击 #acc-meta summary 应展开');
  sumMeta.click();
  assert.equal(accMeta.open, false, '再次点击 #acc-meta summary 应收起');

  // .tag-menu 与 .jump-menu: data-motion="pop-down" + glide
  formMod.toggleTagMenu(true);
  assert.equal(tagMenu.dataset.motion, 'pop-down');
  assert.equal(tagMenu.classList.contains('nb-glide-host'), true);
  assert.equal(tagMenu.classList.contains('hidden'), false);
  formMod.toggleTagMenu(false);
  assert.equal(tagMenu.classList.contains('hidden'), true);

  formMod.toggleJumpMenu(true);
  assert.equal(jumpMenu.dataset.motion, 'pop-down');
  assert.equal(jumpMenu.classList.contains('nb-glide-host'), true);
  assert.equal(jumpMenu.classList.contains('hidden'), false);
  formMod.toggleJumpMenu(false);
  assert.equal(jumpMenu.classList.contains('hidden'), true);

  // #about-update-details (updater.js)
  const aboutDetails = mkEl(document, 'details', { id: 'about-update-details', cls: 'diag-details about-update-details hidden' });
  const aboutSum = mkEl(document, 'summary', { cls: 'diag-summary-toggle' });
  const aboutNotes = mkEl(document, 'div', { id: 'about-notes-body', cls: 'about-notes-scroll hidden' });
  aboutDetails.appendChild(aboutSum);
  aboutDetails.appendChild(aboutNotes);
  document.body.appendChild(aboutDetails);

  const updater = await loadModule('src/modules/updater.js', {
    stubs: {
      'src/modules/core.js': {
        $: (sel) => document.querySelector(sel),
        api: async () => ({}),
        askConfirm: async () => true,
        closeModal() {},
        openExternalLink() {},
        state: { sessions: new Map() },
        toast() {},
      },
      'src/modules/commands.js': { refreshCommandStates() {} },
      'src/shared/icons.js': { icon: (n) => `<svg data-icon="${n}"></svg>` },
    },
    globals,
  });

  updater.bindUpdaterUi();
  assert.equal(aboutDetails.classList.contains('nb-fold-details'), true, '#about-update-details 应接入 bindSmoothDetails');
  assert.ok(aboutDetails.querySelector('.nb-fold > .nb-fold-inner'));
  aboutSum.click();
  assert.equal(aboutDetails.open, true);
  aboutSum.click();
  assert.equal(aboutDetails.open, false);
});

test('cloud.js: .cloud-tabs 存在时接线 syncSegmentedThumb，不存在时静默无错', async () => {
  const dom = createFakeDom();
  const { document, globals } = dom;
  const cloud = await loadModule('src/modules/cloud.js', {
    stubs: {
      'src/modules/core.js': {
        $: (sel) => document.querySelector(sel),
        PROVIDER_LABEL: {}, api: async () => ({}), askConfirm: async () => true,
        closeModal() {}, state: { cloudAccounts: [] }, toast() {},
      },
      'src/modules/overlay-manager.js': { openOverlay() {}, closeOverlay() {} },
      'src/modules/terminal.js': { connectHost() {} },
      'src/modules/hosts.js': { refreshHosts: async () => {}, secretMask: () => '••••' },
      'src/shared/icons.js': { icon: () => '<svg></svg>' },
    },
    globals,
  });

  // 不存在 .cloud-tabs 时不抛错
  cloud.syncCloudTabsThumb();

  const tabs = mkEl(document, 'div', { cls: 'cloud-tabs' });
  const t1 = mkEl(document, 'button', { cls: 'active' });
  t1.offsetLeft = 4; t1.offsetWidth = 80;
  tabs.appendChild(t1);
  document.body.appendChild(tabs);
  cloud.syncCloudTabsThumb();
  assert.equal(tabs.classList.contains('nb-seg-group'), true);
  assert.ok(tabs.querySelector('.nb-seg-thumb'));
});

test('13 份自有 CSS 静态门禁：零硬切 :hover、零 :active 裸 scale(0.9x)、keyframes/kbd 统一', () => {
  const allRules = [];
  assert.ok(read('src/styles/reduced-motion.css').includes('@media (prefers-reduced-motion: reduce)'), '不得删除 reduced-motion 块');
  for (const rel of OWNED_CSS_FILES) {
    let css = read(rel);
    if (css.includes('@media (prefers-reduced-motion')) {
      css = css.split('@media (prefers-reduced-motion')[0];
    }
    const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
    for (const m of clean.matchAll(/([^{}@]+)\{([^{}]+)\}/g)) {
      allRules.push({ file: rel, sel: m[1].trim(), body: m[2].trim() });
    }
  }

  // 1) 零裸 scale(0.9x) in :active
  const bareActive = allRules.filter((r) => /:active/.test(r.sel) && /scale\(\s*0?\.\d+\s*\)/.test(r.body));
  assert.deepEqual(bareActive, [], `存在裸数字 :active scale: ${JSON.stringify(bareActive)}`);

  // 2) 零硬切 :hover（修改 bg/border/color 时，基础选择器或同族基类必须有 transition）
  const hasTransition = (baseSel) => {
    const cleanBase = baseSel.replace(/:not\([^)]*\)/g, '').trim();
    const parts = cleanBase.split(/\s+/);
    const tail = parts.at(-1) || '';
    const tailClass = tail.match(/^\.[a-z0-9_-]+/i)?.[0] || tail;
    const prefix = parts.slice(0, -1).join(' ');
    return allRules.some((r) => !/:hover/.test(r.sel) && /\btransition\s*:/.test(r.body) && r.sel.split(',').some((s) => {
      const st = s.trim();
      if (st === cleanBase || cleanBase.endsWith(' ' + st) || st.endsWith(' ' + cleanBase)) return true;
      if (tailClass && (st === tailClass || (prefix && st === `${prefix} ${tailClass}`) || (parts.length > 2 && st === `${parts[0]} ${tailClass}`))) return true;
      if (cleanBase.includes(' tbody tr td') && st === cleanBase.replace(' tbody tr td', ' tbody td')) return true;
      if (cleanBase.endsWith(' .hl-fav') && st === '.hl-acts button') return true;
      if (cleanBase.endsWith(' button.del') && st === cleanBase.replace(' button.del', ' button')) return true;
      if (cleanBase === '.hl-group-new' && st === '.hl-group') return true;
      return false;
    }));
  };
  const hardCut = [];
  for (const r of allRules) {
    if (!/:hover/.test(r.sel)) continue;
    if (!/(?:^|;)\s*(?:background(?:-color)?|border-color|color)\s*:/m.test(r.body)) continue;
    if (/nb-glide-host|locked|hl-dragging/.test(r.sel)) continue;
    if (/background:\s*transparent/.test(r.body) && !/color:|border-color:/.test(r.body)) continue;
    for (const part of r.sel.split(',')) {
      const p = part.trim();
      if (!/:hover/.test(p)) continue;
      const base = p.replace(/:hover(?::not\([^)]*\))?/g, '').replace(/\s+/g, ' ').trim();
      if (!hasTransition(base)) hardCut.push(`${r.file}: ${p}`);
    }
  }
  assert.deepEqual(hardCut, [], `发现硬切 :hover 规则: ${hardCut.join(', ')}`);

  // 3) Keyframes 去重与 <kbd> token 统一
  const miscCss = read('src/styles/modals-misc.css');
  const modelCfgCss = read('src/styles/modals-model-config.css');
  const modalsCss = read('src/styles/modals.css');
  const hlCss = read('src/styles/modals-host-library.css');
  assert.equal(miscCss.includes('@keyframes about-spin'), false, 'modals-misc.css 不得保留重复的 @keyframes about-spin');
  assert.match(miscCss, /\.about-spin\s*\{[^}]*animation:\s*nb-spin\b/);
  assert.equal(modelCfgCss.includes('ai-spin'), false, 'modals-model-config.css 应复用 nb-spin');
  assert.match(modalsCss, /\.keys-table kbd,\s*\.settings-sec kbd\s*\{[^}]*var\(--kbd-bg\)[^}]*var\(--kbd-border\)/);
  assert.match(hlCss, /\.hl-batch \.kbd\s*\{[^}]*var\(--kbd-bg\)[^}]*var\(--kbd-border\)/);
  assert.match(modalsCss, /\.modal-snippets-tip\s*\{[^}]*transform:\s*translateY\(-2px\)/);
  assert.equal(hlCss.includes('.hl-group:hover { background: var(--bg2)'), false, '.hl-group:hover 应改用 --hover-surface');
  assert.equal(hlCss.includes('.hl-table tbody tr:hover td { background: var(--bg2)'), false, '.hl-table 行 hover 应改用 --hover-surface');
});
