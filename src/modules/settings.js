// 设置窗口(#modal-settings):常规 / 终端 / AI / 云账号 / 会话录制 / 快捷键 六个分区。
// 各分区独立保存、独立取消(保存后关闭窗口);快捷键分区支持录制与自定义。
// 「常规」承载应用外观(全局窗口主题)与文件双击打开的缓存目录;「终端」只管终端预览/配色/字体;
// 会话录制分区含录制目录/格式/时间戳/自动录制。
import { $, accel, api, applyAccelTitles, closeModal, state, toast } from './core.js';
import { closeAiSettings, openAiSettings } from './ai.js';
import { closeCloudForm, refreshCloudAccounts } from './cloud.js';
import { listCommands } from './commands.js';
import { DEFAULT_KEYMAP, bindingSignature, customSpecsOf, defaultSpecsOf, editableActionIds, findKeyConflicts, invalidateKeymapCache, keybindingsPatchOf, specOfEvent, specsOf } from './keymap.js';
import { fitAllVisible, scheduleResizeSync, visibleSessions } from './terminal.js';
import { icon } from '../shared/icons.js';
import { APP_PALETTES, DEFAULT_TERM_FONT_FAMILY, DEFAULT_TERM_FONT_SIZE, EDITOR_BASE_KEYS, ANSI_COLOR_KEYS, FOLLOW_PALETTE_ID, TERM_COLOR_KEYS, TERM_FALLBACK_COLORS, TERM_PALETTES, THEMES, applyTheme, clampTermFontSize, findTermPalette, previewTheme, resolveTermTheme, termFontStack } from './theme.js';
import { IMPORT_SAMPLES, contrastRatio, exportFileName, exportThemeJson, fillMissingTermColors, isDarkColor, normalizeColorToken, parseHexOrRgba, parseImportedTheme, toHex6, toHex8 } from './theme-io.js';
import { openCastPlayer } from './cast-player.js';

export const SETTINGS_SECTIONS = ['general', 'terminal', 'ai', 'cloud', 'log', 'keys'];

export const settingsOpen = () => !$('#modal-settings').classList.contains('hidden');
export const settingsSection = () => document.querySelector('#modal-settings .settings-tab[aria-selected="true"]')?.dataset.section || '';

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

/// 快捷键一览:列出全部可配键位的动作 —— 有内置键位的,以及所有注册命令
/// (没有默认键位的显示「未设置」,同样可以录一个)。已自定义但未注册的动作
/// 也保留,避免孤儿覆盖项无处清除。
/// 每行:操作名 / 当前键位(点击录制) / 单行恢复默认按钮。
export function renderKeymapTable() {
  const body = $('#settings-keys-tbody');
  body.innerHTML = '';
  const labels = new Map(listCommands().map((c) => [c.id, c.label]));
  // 渲染哪些行由 keymap 统一决定:老配置里的已合流旧 id(session.log)不建行
  const ids = editableActionIds([...labels.keys()]);
  for (const id of ids) {
    const specs = specsOf(id);
    const defaults = defaultSpecsOf(id);
    const label = labels.get(id) || DEFAULT_KEYMAP[id]?.label || id;
    // 改过与否按"实际生效键位 vs 默认"判断:老配置只改过 session.log 时
    // session.record 这一行同样要标成自定义。
    const overridden = specs.length > 0 && !sameBindingSet(specs, defaults);
    const row = document.createElement('tr');
    row.dataset.action = id;
    if (overridden) row.classList.add('keys-custom');

    const name = document.createElement('td');
    name.className = 'keys-name';
    name.textContent = id.startsWith('term.') ? `终端内${label}` : label;

    const keys = document.createElement('td');
    keys.className = 'keys-accel';
    keys.dataset.action = id;
    // 按钮语义:可聚焦、可点击进入录制
    keys.setAttribute('role', 'button');
    keys.tabIndex = 0;
    keys.setAttribute('aria-label', `${label}的快捷键，${specs.length ? accel(specs[0]) : '未设置'}，回车开始录制`);
    renderAccelCell(keys, id);

    const reset = document.createElement('td');
    reset.className = 'keys-col-reset';
    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'keys-row-reset';
    resetBtn.dataset.resetAction = id;
    resetBtn.title = '恢复默认';
    resetBtn.setAttribute('aria-label', `恢复「${label}」的默认快捷键`);
    resetBtn.disabled = !defaults.length && !specs.length;
    resetBtn.textContent = '↺';
    reset.append(resetBtn);

    row.append(name, keys, reset);
    body.appendChild(row);
  }
  updateKeysDirty();
}

/// 键位单元格内容:当前生效键位 + (被改过时)灰色的默认键位提示。
function renderAccelCell(cell, id) {
  cell.classList.remove('keys-recording', 'keys-conflict-cell');
  const specs = specsOf(id);
  const defaults = defaultSpecsOf(id);
  const show = specs.length ? specs : defaults;
  cell.textContent = show.length
    ? show.map((spec) => accel(spec).replace('1..9', '1–9')).join(' / ')
    : '未设置';
  if (!specs.length) cell.classList.add('keys-accel-empty');
  // 是否改过:读生效的自定义键位(老配置改过 session.log 也算)
  const changed = customSpecsOf(id).length > 0 || (defaults.length && !specs.length);
  if (changed && defaults.length && !sameBindingSet(specs, defaults)) {
    const hint = document.createElement('span');
    hint.className = 'keys-default';
    hint.textContent = `默认 ${defaults.map((s) => accel(s).replace('1..9', '1–9')).join(' / ')}`;
    cell.appendChild(hint);
  }
}

/// 两组键位是否等价(忽略大小写与修饰键顺序),用于判断"是否被改过"。
function sameBindingSet(a, b) {
  const norm = (list) => list.map((s) => bindingSignature(s)).sort().join('\u0000');
  return norm(a) === norm(b);
}

// —— 快捷键录制 ——
// 录制态由模块内的 pending 描述,渲染只用 settings.keybindings 作为事实源,
// 这样"录制中改的键位"和"已保存的键位"不会互相污染。
let pending = null;      // { id, value } value 为 spec 数组
let recordingId = '';
const conflictState = { message: '' };

/// 打开快捷键分区时调用:草稿归零(下次进入按已保存值重新编辑)。
function resetKeyDraft() {
  pending = null;
  recordingId = '';
  conflictState.message = '';
  const search = $('#keys-search');
  if (search) search.value = '';
  const hint = $('#keys-conflict');
  if (hint) hint.textContent = '';
}

/// 正在编辑的完整覆盖表:已保存的 keybindings 叠加本次录制结果。
function draftKeybindings() {
  return { ...((state.settings && state.settings.keybindings) || {}), ...(pending || {}) };
}

/// 把草稿应用成"当前生效键位",让表格能读到录制结果(不写 settings)。
function withDraft(fn) {
  const saved = state.settings && state.settings.keybindings;
  if (state.settings) state.settings.keybindings = draftKeybindings();
  invalidateKeymapCache();
  try { return fn(); }
  finally {
    if (state.settings) state.settings.keybindings = saved;
    invalidateKeymapCache();
  }
}

/// 校验草稿:同一键位绑两个动作时,appShortcutOf 只认第一个命中的,
/// 后者永远不触发 —— 必须拦住。草稿里空数组表示"恢复默认",按默认键位
/// 参与校验(不能当成"没有键")。校验逻辑在 keymap.js,与单测共用。
function findConflicts(draft) {
  return findKeyConflicts(draft);
}

/// 重新校验并更新"冲突 / 未保存"两处状态。
function updateKeysDirty() {
  const draft = draftKeybindings();
  withDraft(() => renderAllAccels());
  const issues = findConflicts(draft);
  const labels = new Map(listCommands().map((c) => [c.id, c.label]));
  const labelOf = (id) => labels.get(id) || DEFAULT_KEYMAP[id]?.label || id;
  conflictState.message = issues.length
    ? `${issues.map((i) => `${accel(i.spec)} 已被「${labelOf(i.conflictWith)}」占用`)[0]}${issues.length > 1 ? ` 等 ${issues.length} 处冲突` : ''}`
    : '';
  const hint = $('#keys-conflict');
  if (hint) hint.textContent = conflictState.message;
  // 冲突单元格标红
  const conflictIds = new Set(issues.map((i) => i.id));
  for (const cell of document.querySelectorAll('#settings-keys-tbody td.keys-accel')) {
    cell.classList.toggle('keys-conflict-cell', conflictIds.has(cell.dataset.action));
  }
  const dirty = Object.keys(pending || {}).length > 0;
  const save = $('#btn-keys-save');
  if (save) save.disabled = !dirty || issues.length > 0;
  return { issues, dirty };
}

/// 只重画键位单元格(不重建行,保留滚动位置与焦点)。
function renderAllAccels() {
  for (const cell of document.querySelectorAll('#settings-keys-tbody td.keys-accel')) {
    if (cell.dataset.action === recordingId) continue; // 录制中的单元格保持提示文字
    renderAccelCell(cell, cell.dataset.action);
  }
}

function startRecording(cell) {
  const id = cell.dataset.action;
  if (recordingId && recordingId !== id) stopRecording();
  recordingId = id;
  cell.classList.add('keys-recording');
  cell.textContent = '按下新的快捷键…（Esc 取消）';
}

function stopRecording(redraw = true) {
  const id = recordingId;
  recordingId = '';
  if (!redraw || !id) return;
  const cell = document.querySelector(`#settings-keys-tbody td.keys-accel[data-action="${CSS.escape(id)}"]`);
  if (cell) { cell.classList.remove('keys-recording'); renderAccelCell(cell, id); }
}

/// 录制器:在捕获阶段吞掉所有按键,避免 ⌘W / F11 / Ctrl+Shift+T 等
/// 真的触发应用行为或原生菜单。Esc 取消、Backspace 恢复该项默认。
function onRecordKeydown(event) {
  if (!recordingId) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  const id = recordingId;
  const raw = String(event.key || '');
  if (raw === 'Escape') { stopRecording(); return; }
  if (raw === 'Backspace' || raw === 'Delete') {
    pending = { ...(pending || {}), [id]: [] };
    stopRecording(false);
    updateKeysDirty();
    return;
  }
  const spec = specOfEvent(event);
  if (!spec) return; // 只按了修饰键:继续等主键
  pending = { ...(pending || {}), [id]: [spec] };
  stopRecording(false);
  updateKeysDirty();
  // 重画后补上读屏提示(视觉文字已由 updateKeysDirty 更新)
  const cell = document.querySelector(`#settings-keys-tbody td.keys-accel[data-action="${CSS.escape(id)}"]`);
  if (cell) cell.setAttribute('aria-label', `已录制 ${accel(spec)}，回车重新录制`);
}

/// 把草稿转成保存用的补丁:有改动的项写键位数组,恢复默认的项写 null
/// (后端按项合并,null 表示删掉覆盖项)。
function keybindingsPatch() {
  return keybindingsPatchOf((state.settings && state.settings.keybindings) || {}, pending || {});
}

export async function saveKeybindings() {
  const { issues } = updateKeysDirty();
  if (issues.length) { toast(conflictState.message || '快捷键冲突，无法保存', 'error'); return false; }
  const patch = keybindingsPatch();
  if (!Object.keys(patch).length) { dismissKeysSection(); return true; }
  try {
    state.settings = await api('settings:save', { keybindings: patch });
  } catch (e) {
    toast(e?.message || '保存失败', 'error');
    return false;
  }
  // 生效链:解析缓存 → 全部弹窗/按钮提示 → 菜单与命令面板 → macOS 原生菜单
  // 加速键(后者监听 commands-refreshed 后按新的 specOf 重设加速键)
  invalidateKeymapCache();
  applyAccelTitles();
  resetKeyDraft();
  renderKeymapTable();
  document.dispatchEvent(new Event('nebula:commands-refreshed'));
  dismissKeysSection();
  toast('快捷键已保存', 'success');
  return true;
}

/// 关闭/取消:未保存的录制草稿直接丢弃,不影响已保存键位。
function dismissKeysSection() {
  resetKeyDraft();
  dismissSettings();
  closeModal('#modal-settings');
}

function showSection(section, { focus = false } = {}) {
  const target = SETTINGS_SECTIONS.includes(section) ? section : 'terminal';
  for (const tab of document.querySelectorAll('#modal-settings .settings-tab')) {
    const on = tab.dataset.section === target;
    tab.setAttribute('aria-selected', String(on));
    tab.tabIndex = on ? 0 : -1;
    if (on && focus) tab.focus();
  }
  for (const sec of document.querySelectorAll('#modal-settings .settings-sec')) sec.classList.toggle('hidden', sec.dataset.section !== target);
  if (target === 'cloud') {
    closeCloudForm();
    refreshCloudAccounts();
  } else if (target === 'keys') {
    // 每次进入按已保存值重建(丢弃上次未保存的录制草稿)
    resetKeyDraft();
    renderKeymapTable();
  }
}

/// 打开设置窗口并切到指定分区;已打开时只切分区(表单里未保存的内容保留)。
export function openSettings(section = 'terminal') {
  const target = SETTINGS_SECTIONS.includes(section) ? section : 'terminal';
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
  }
}

export function bindSettings() {
  const tabs = [...document.querySelectorAll('#modal-settings .settings-tab')];
  for (const tab of tabs) {
    tab.addEventListener('click', () => showSection(tab.dataset.section));
    tab.addEventListener('keydown', (event) => {
      const index = tabs.indexOf(tab);
      const next = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: tabs.length - 1 }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      showSection(tabs[(next + tabs.length) % tabs.length].dataset.section, { focus: true });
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
  $('#btn-keys-close').addEventListener('click', dismissKeysSection);
  $('#btn-keys-save').addEventListener('click', () => { saveKeybindings(); });
  $('#btn-keys-reset-all').addEventListener('click', () => {
    const ids = new Set([...Object.keys(DEFAULT_KEYMAP), ...Object.keys(state.settings?.keybindings || {})]);
    pending = {};
    for (const id of ids) if (defaultSpecsOf(id).length) pending[id] = [];
    updateKeysDirty();
  });
  // 录制:捕获阶段吞键,避免真的触发应用快捷键或原生菜单
  document.addEventListener('keydown', onRecordKeydown, true);
  // 点键位单元格 / 回车进入录制
  const tbody = $('#settings-keys-tbody');
  tbody.addEventListener('click', (event) => {
    const resetBtn = event.target.closest('[data-reset-action]');
    if (resetBtn) {
      const id = resetBtn.dataset.resetAction;
      pending = { ...(pending || {}), [id]: [] };
      updateKeysDirty();
      return;
    }
    const cell = event.target.closest('td.keys-accel');
    if (cell) startRecording(cell);
  });
  tbody.addEventListener('keydown', (event) => {
    const cell = event.target.closest?.('td.keys-accel');
    if (!cell) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      startRecording(cell);
    } else if (event.key === 'Backspace' || event.key === 'Delete') {
      event.preventDefault();
      pending = { ...(pending || {}), [cell.dataset.action]: [] };
      updateKeysDirty();
    }
  });
  // 搜索过滤:按操作名与动作 id 匹配
  $('#keys-search').addEventListener('input', filterKeyRows);
  // 离开快捷键分区或关闭窗口:丢弃未保存的草稿(与其它分区取消语义一致)
  document.addEventListener('nebula:modal-scope', () => {
    if (!settingsOpen()) resetKeyDraft();
  });
}

/// 过滤快捷键表:隐藏不匹配的行(不重建,保留录制态)。
function filterKeyRows() {
  const q = ($('#keys-search').value || '').trim().toLowerCase();
  for (const row of document.querySelectorAll('#settings-keys-tbody tr')) {
    if (!q) { row.classList.remove('keys-hidden'); continue; }
    const name = (row.querySelector('.keys-name')?.textContent || '').toLowerCase();
    const id = (row.dataset.action || '').toLowerCase();
    row.classList.toggle('keys-hidden', !(name.includes(q) || id.includes(q)));
  }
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
  state.settings = await api('settings:save', patch);
  // 自定义键位可能随 settings 更新:清缓存让下一次匹配/提示重新解析。
  invalidateKeymapCache();
  dismissSettings(); // 关窗口,同时回滚主题预览并丢弃 AI 分区未保存的草稿
  // 全部即时应用:applyTheme 同步顶层 HTML data-theme 与所有终端实例配色;
  // 回滚行数改 options 后 xterm 内部会触发一次 resize 并按新上限裁剪缓冲区(旧行随之释放),无需重建终端。
  const ts = (state.settings && state.settings.terminal) || {};
  applyTheme(ts.theme || 'nebula');
  const savedFontSize = clampTermFontSize(ts.fontSize, DEFAULT_TERM_FONT_SIZE);
  const scrollback = Number(ts.scrollback) || 2000;
  for (const s of state.sessions.values()) {
    try {
      s.term.options.fontSize = savedFontSize;
      s.term.options.scrollback = scrollback;
    } catch { /* ignore */ }
  }
  // 字体族改动会改变字符宽度,必须重算几何并同步远端 PTY
  applyTermFont();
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
    state.settings = await api('settings:save', patch);
    dismissSettings(); // 关窗口,同时回滚未保存的终端草稿并丢弃其它分区草稿
    applyTheme((state.settings.terminal && state.settings.terminal.theme) || 'nebula');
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
    state.settings = await api('settings:save', patch);
    dismissSettings(); // 关窗口,同时回滚主题预览并丢弃其它分区未保存的草稿
    toast('会话录制设置已保存（对之后开始的录制生效）', 'success');
  } catch (e) {
    toast(e?.message || '保存失败', 'error');
  }
}

// ---------------------------------------------------------------- 终端主题
// 设置页终端分区的主题部分:应用外观 / 10 套预设 / 16 色编辑器 / 多格式导入导出 / 字体。
// 草稿全部落在 termDraft 上,点「保存」才写 settings.terminal;点取消或 Esc 走
// revertUnsavedTheme() 用已保存设置重放一遍,未保存的改动一个都不会残留。

const FOLLOW = FOLLOW_PALETTE_ID;
const FONT_PRESETS = [
  DEFAULT_TERM_FONT_FAMILY,
  '"JetBrainsMono Nerd Font", "JetBrains Mono", monospace',
  '"MesloLGS NF", "MesloLGS Nerd Font", Menlo, monospace',
  '"Hack Nerd Font", Hack, monospace',
  '"FiraCode Nerd Font", "Fira Code", monospace',
  '"CaskaydiaCove Nerd Font", "Cascadia Code", Consolas, monospace',
];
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

const termDraft = {
  theme: 'nebula',
  palette: FOLLOW,
  customThemes: [],
  fontFamily: '',
  editingId: '',
};

const tpVar = (key) => TP_VAR[key] || '--tp-' + key.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
const savedTerminal = () => (state.settings && state.settings.terminal) || {};
const cloneTheme = (t) => ({ id: t.id, name: t.name, kind: t.kind === 'light' ? 'light' : 'dark', colors: { ...(t.colors || {}) } });
const isThemeShaped = (t) => !!(t && typeof t.id === 'string' && t.id && typeof t.name === 'string' && t.colors && typeof t.colors === 'object');
/// 主题名/id/色值都是「用户可写的文本」:拼进 innerHTML 前必须转义,否则被命名/导入成
/// `<img onerror=...>` 会真的生成 DOM 节点。样式位里的色值也一并转义(色值来自配置文件)。
const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (ch) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
));

/// 从设置里读出草稿(打开设置页与取消回滚共用,保证两次结果逐字一致)。
function resetTermDraft() {
  const t = savedTerminal();
  termDraft.theme = t.theme || 'nebula';
  termDraft.palette = t.palette || FOLLOW;
  termDraft.customThemes = (Array.isArray(t.customThemes) ? t.customThemes : []).filter(isThemeShaped).map(cloneTheme);
  termDraft.fontFamily = typeof t.fontFamily === 'string' ? t.fontFamily : '';
  termDraft.editingId = '';
  if (!findTermPalette(termDraft.palette, termDraft.customThemes)) termDraft.palette = FOLLOW;
}

function customThemeById(id) {
  return termDraft.customThemes.find((t) => t.id === id) || null;
}

function draftColors() {
  return resolveTermTheme(termDraft.palette, termDraft.theme, termDraft.customThemes);
}

function paletteLabel() {
  if (termDraft.palette === FOLLOW) return '跟随外观';
  const p = findTermPalette(termDraft.palette, termDraft.customThemes);
  return p ? p.name : '跟随外观';
}

/// 当前草稿的字体族:选中「自定义」时取输入框,否则取下拉值。
function draftFontFamily() {
  const sel = $('#term-font-preset');
  if (!sel) return termDraft.fontFamily;
  return sel.value === '__custom__' ? ($('#term-fontfamily').value || '').trim() : sel.value;
}

function fontLabelOf(stack) {
  // 空串与默认字体栈都代表「系统默认等宽」:别把 SF Mono 当作唯一字体名硬写出来,
  // 预览标题与下拉选项必须同一口径,否则用户会以为系统默认已经被改成了某个指定字体。
  if (!stack || stack === DEFAULT_TERM_FONT_FAMILY) return '系统默认等宽';
  const first = stack.split(',')[0].trim().replace(/^["']|["']$/g, '');
  return first || '系统默认等宽';
}

function markTermDirty(dirty = true) {
  const hint = $('#term-draft-status');
  if (hint) hint.textContent = dirty ? '有未保存的更改' : '未修改';
}

/// 常规分区(应用外观 / 缓存目录)的未保存提示;与终端分区各自独立显示。
function markGeneralDirty(dirty = true) {
  const hint = $('#general-draft-status');
  if (hint) hint.textContent = dirty ? '有未保存的更改' : '未修改';
}

/// 应用外观分段控件(只管窗口 chrome,与终端配色解耦)
function renderAppearance() {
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
function renderPreview() {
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

function renderPresetGrid() {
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

function renderCustomThemes() {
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

function closeTermSubdrawers() {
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

// ---------------------------------------------------------------- 字体与装配
function renderFontControls() {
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
  for (const s of state.sessions.values()) {
    try {
      if (s.term && s.term.options) {
        s.term.options.fontFamily = stack;
        s.term.options.fontSize = fontSize;
      }
    } catch { /* 单个会话异常不阻塞其余标签 */ }
  }
  for (const s of visibleSessions()) {
    try { s.fit.fit(); } catch { /* 未挂载的标签无 fit */ }
  }
  scheduleResizeSync();
  fitAllVisible();
}

/// 把草稿里的字体栈与字号套到所有终端实例(保存后/字体控件实时预览)。
function applyTermFont() {
  applyTermFontToSessions(draftFontFamily(), $('#term-fontsize')?.value);
}

/// 取消/关闭设置时恢复已保存的字体与字号,不能残留草稿预览。
function applySavedTermFont() {
  const t = savedTerminal();
  applyTermFontToSessions(t.fontFamily || '', t.fontSize);
}

function bindTermThemeUI() {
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
