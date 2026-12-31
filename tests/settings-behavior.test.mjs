import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/settings-behavior-cases-extra.mjs';
import * as H from './helpers/settings-behavior-env.mjs';
const { CORE, AI, CLOUD, COMMANDS, TERMINAL, ICONS, THEME, CAST, SECTIONS, DEFAULT_FONT, JETBRAINS, accelText, clone, mergeKeybindings, appendEl, buildDom, defaultSettings, makeEnv, keydown, clickElement } = H;

test('settings: 首次打开回填六分区表单并默认落在常规分区', async () => {
  const env = await makeEnv();
  const { mod, document, byId, state, calls } = env;

  mod.openSettings();

  assert.equal(calls.openAiSettings, 1);
  assert.equal(mod.settingsOpen(), true);
  assert.equal(mod.settingsSection(), 'general');
  assert.equal(byId('settings-tab-general').getAttribute('aria-selected'), 'true');
  assert.equal(byId('settings-tab-terminal').getAttribute('aria-selected'), 'false');
  assert.equal(byId('settings-sec-general').classList.contains('hidden'), false);
  assert.equal(byId('settings-sec-terminal').classList.contains('hidden'), true);

  // 终端表单
  assert.equal(byId('term-fontsize').value, '14');
  assert.equal(byId('term-scrollback').value, '5000');
  assert.equal(byId('term-inlinesuggest').checked, true);
  assert.equal(byId('term-preset-grid').innerHTML.includes('data-palette-id="dracula"'), true);
  assert.equal(byId('term-preset-follow').classList.contains('active'), true);
  assert.equal(byId('term-preview-name').textContent, '跟随外观');
  assert.equal(byId('term-preview-meta').textContent, '· 系统默认等宽 · 14px');
  assert.equal(byId('term-palette-badge').textContent, '跟随外观');
  assert.equal(byId('term-draft-status').textContent, '未修改');
  assert.equal(byId('term-custom-count-lbl').textContent, '自定义主题 (0)');
  assert.equal(byId('term-custom-empty').classList.contains('hidden'), false);
  assert.equal(byId('term-font-preset').value, DEFAULT_FONT);

  // 常规表单
  assert.equal(byId('term-open-tempdir').value, '/tmp/open');
  assert.equal(byId('general-draft-status').textContent, '未修改');
  assert.equal(byId('term-appearance-slider').dataset.value, 'nebula');
  assert.equal(byId('term-follow-desc').textContent, '当前对应:星云暗（默认）');

  // 录制表单
  assert.equal(byId('setlog-auto').checked, true);
  assert.equal(byId('setlog-dir').value, '/logs');
  assert.equal(document.querySelector('input[name="setlog-format"]:checked').value, 'text');
  assert.equal(byId('setlog-timestamps').checked, false);
  assert.equal(byId('setlog-screen').checked, true);

  // 已打开时再次 openSettings 不重填，保留未保存输入，只切分区（未知分区回落常规）
  byId('term-open-tempdir').value = '/dirty/in-progress';
  mod.openSettings('bogus');
  assert.equal(calls.openAiSettings, 1);
  assert.equal(mod.settingsSection(), 'general');
  assert.equal(byId('term-open-tempdir').value, '/dirty/in-progress');
});

test('settings: 记忆用户在设置内切换的上次分区，显式深链不覆盖记忆', async () => {
  const env = await makeEnv();
  const { mod, byId, window } = env;
  const store = new Map();
  window.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
  };
  mod.bindSettings();

  // 首次无参打开默认落「常规」
  mod.openSettings();
  assert.equal(mod.settingsSection(), 'general');

  // 用户在设置内点击切换到「终端」：写入记忆与 localStorage
  clickElement(window, byId('settings-tab-terminal'));
  assert.equal(mod.settingsSection(), 'terminal');
  assert.equal(store.get('nebula.settings.lastSection'), 'terminal');

  // 关闭后再次无参打开：恢复上次选中的「终端」
  byId('modal-settings').classList.add('hidden');
  mod.openSettings();
  assert.equal(mod.settingsSection(), 'terminal');

  // 显式深链（如管理模型 -> ai、云导入 -> cloud）直达目标，但不覆写记忆分区
  byId('modal-settings').classList.add('hidden');
  mod.openSettings('ai');
  assert.equal(mod.settingsSection(), 'ai');
  assert.equal(store.get('nebula.settings.lastSection'), 'terminal');

  // 在深链页点击「已选中的当前 tab」不应覆盖此前记忆的分区
  clickElement(window, byId('settings-tab-ai'));
  assert.equal(mod.settingsSection(), 'ai');
  assert.equal(store.get('nebula.settings.lastSection'), 'terminal');

  byId('modal-settings').classList.add('hidden');
  mod.openSettings('cloud');
  assert.equal(mod.settingsSection(), 'cloud');
  assert.equal(store.get('nebula.settings.lastSection'), 'terminal');

  // 再次无参打开（Ctrl+,）：仍回到用户上次自己选的「终端」
  byId('modal-settings').classList.add('hidden');
  mod.openSettings();
  assert.equal(mod.settingsSection(), 'terminal');

  // localStorage.setItem 抛错时，本会话内仍应保留最新切换的分区，不得被旧存储值回滚
  window.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: () => { throw new Error('QuotaExceededError'); },
  };
  clickElement(window, byId('settings-tab-keys'));
  assert.equal(mod.settingsSection(), 'keys');
  assert.equal(store.get('nebula.settings.lastSection'), 'terminal');
  byId('modal-settings').classList.add('hidden');
  mod.openSettings();
  assert.equal(mod.settingsSection(), 'keys');
});

test('settings: 六分区 tab 点击/键盘切换与 cloud 钩子、keys 重建', async () => {
  const env = await makeEnv({ settings: { keybindings: { 'settings.open': ['ctrl+shift+y'] } } });
  const { mod, document, byId, calls, window } = env;
  mod.bindSettings();
  mod.openSettings('general');

  for (const sec of SECTIONS) {
    const tab = byId('settings-tab-' + sec);
    clickElement(window, tab);
    assert.equal(mod.settingsSection(), sec);
    assert.equal(tab.getAttribute('aria-selected'), 'true');
    assert.equal(tab.tabIndex, 0);
    assert.equal(byId('settings-sec-' + sec).classList.contains('hidden'), false);
    for (const other of SECTIONS) {
      if (other !== sec) assert.equal(byId('settings-sec-' + other).classList.contains('hidden'), true);
    }
  }
  assert.equal(calls.closeCloudForm, 1);
  assert.equal(calls.refreshCloudAccounts, 1);

  // 进入 keys 重建表格，已保存自定义项标 keys-custom
  assert.ok(byId('settings-keys-tbody').children.length >= 10);
  const row = [...byId('settings-keys-tbody').children].find((tr) => tr.dataset.action === 'settings.open');
  assert.ok(row);
  assert.equal(row.classList.contains('keys-custom'), true);
  assert.match(row.querySelector('td.keys-accel').textContent, /Ctrl\+Shift\+Y/);
  assert.match(row.querySelector('td.keys-accel').textContent, /默认 Ctrl\+,/);

  // 键盘导航 ArrowDown 从 keys 回绕到 general；End 跳到 keys 并聚焦
  const keysTab = byId('settings-tab-' + SECTIONS.at(-1));
  keysTab.focus();
  keysTab.dispatchEvent(keydown(window, { key: 'ArrowDown', bubbles: true }));
  assert.equal(mod.settingsSection(), 'general');
  assert.equal(document.activeElement, byId('settings-tab-general'));
  byId('settings-tab-general').dispatchEvent(keydown(window, { key: 'End', bubbles: true }));
  assert.equal(mod.settingsSection(), 'keys');
  assert.equal(document.activeElement, keysTab);
  byId('settings-tab-keys').dispatchEvent(keydown(window, { key: 'Home', bubbles: true }));
  assert.equal(mod.settingsSection(), 'general');
});

test('settings: 常规分区保存只写 theme + openTempDir，不误覆终端项', async () => {
  const env = await makeEnv();
  const { mod, byId, calls, state, window, document } = env;
  mod.bindSettings();
  mod.openSettings('general');

  const lightBtn = document.querySelector('#term-appearance-slider .segmented-item[data-value="light"]');
  clickElement(window, lightBtn);
  assert.equal(calls.previewTheme.at(-1).theme, 'light');
  assert.equal(byId('term-appearance-slider').dataset.value, 'light');
  assert.equal(byId('general-draft-status').textContent, '有未保存的更改');
  assert.equal(byId('term-draft-status').textContent, '未修改');

  byId('term-open-tempdir').value = '  /new/cache  ';
  byId('term-open-tempdir').dispatchEvent(new window.Event('input', { bubbles: true }));

  await mod.saveGeneralSettings();

  const saveCalls = calls.api.filter((c) => c.channel === 'settings:save');
  assert.equal(saveCalls.length, 1);
  assert.deepEqual(saveCalls[0].payload, {
    terminal: { theme: 'light' },
    openTempDir: '/new/cache',
  });
  assert.equal(state.settings.terminal.theme, 'light');
  assert.equal(state.settings.terminal.fontSize, 14);
  assert.equal(state.settings.terminal.scrollback, 5000);
  assert.equal(calls.closeAiSettings, 1);
  assert.equal(calls.closeCloudForm, 1);
  assert.equal(calls.applyTheme.at(-1), 'light');
  assert.equal(calls.toast.at(-1).msg, '常规设置已保存');
  assert.equal(calls.toast.at(-1).type, 'success');
});

test('settings: 常规保存失败时保持未保存状态并 toast 错误', async () => {
  const env = await makeEnv({
    onSave: async () => { throw new Error('磁盘只读'); },
  });
  const { mod, byId, calls, state, window } = env;
  mod.bindSettings();
  mod.openSettings('general');
  byId('term-open-tempdir').value = '/blocked';
  byId('term-open-tempdir').dispatchEvent(new window.Event('input', { bubbles: true }));
  const applyBefore = calls.applyTheme.length;

  await mod.saveGeneralSettings();

  assert.equal(state.settings.openTempDir, '/tmp/open');
  assert.equal(calls.applyTheme.length, applyBefore);
  assert.equal(calls.closeAiSettings, 0);
  assert.equal(calls.toast.at(-1).msg, '磁盘只读');
  assert.equal(calls.toast.at(-1).type, 'error');
  assert.equal(byId('general-draft-status').textContent, '有未保存的更改');
});

test('settings: 终端分区保存钳制字号、带上调色板字体并即时套用到会话', async () => {
  const custom = {
    id: 'custom-x',
    name: '我的主题',
    kind: 'dark',
    colors: { background: '#000000', foreground: '#ffffff' },
  };
  const sessions = new Map();
  const fit = { calls: 0, fit() { this.calls += 1; } };
  const termOptions = { fontFamily: 'old', fontSize: 11, scrollback: 1000 };
  sessions.set('s1', { term: { options: termOptions }, fit });
  const env = await makeEnv({
    settings: {
      terminal: {
        fontSize: 15,
        scrollback: 4000,
        inlineSuggest: false,
        palette: 'custom-x',
        fontFamily: '"Hack Nerd Font", Hack, monospace',
        customThemes: [custom],
      },
    },
    sessions,
  });
  const { mod, byId, calls, state, window } = env;
  mod.bindSettings();
  mod.openSettings('terminal');
  let inlineEvents = 0;
  window.addEventListener('nb:inline-suggest', () => { inlineEvents += 1; });

  assert.equal(byId('term-font-preset').value, '"Hack Nerd Font", Hack, monospace');
  assert.equal(byId('term-preview-name').textContent, '我的主题');
  assert.equal(byId('term-palette-badge').textContent, '自定义/预设');

  // 越界字号 120 → 预览按 20px 钳制，失焦/保存回填 20
  byId('term-fontsize').value = '120';
  byId('term-fontsize').dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal(byId('term-preview-meta').textContent, '· Hack Nerd Font · 20px');
  assert.equal(byId('term-preview-screen').style.fontSize, '20px');
  assert.equal(termOptions.fontSize, 20);
  byId('term-fontsize').dispatchEvent(new window.Event('blur', { bubbles: true }));
  assert.equal(byId('term-fontsize').value, '20');

  // 自定义字体输入：下拉切 __custom__ 显示输入框，input 实时应用
  const fontSel = byId('term-font-preset');
  fontSel.value = '__custom__';
  fontSel.dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.equal(byId('term-fontfamily').classList.contains('hidden'), false);
  assert.equal(env.document.activeElement, byId('term-fontfamily'));
  byId('term-fontfamily').value = ' "Fira Code", monospace ';
  byId('term-fontfamily').dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal(byId('term-preview-meta').textContent, '· Fira Code · 20px');
  assert.match(termOptions.fontFamily, /Fira Code/);
  assert.equal(termOptions.fontSize, 20);

  byId('term-scrollback').value = '3000';
  byId('term-scrollback').dispatchEvent(new window.Event('input', { bubbles: true }));
  byId('term-inlinesuggest').checked = true;
  byId('term-inlinesuggest').dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.equal(byId('term-draft-status').textContent, '有未保存的更改');
  assert.equal(env.document.querySelector('#term-preview-screen .tp-ghost').classList.contains('hidden'), false);

  await mod.saveTermSettings();

  const save = calls.api.find((c) => c.channel === 'settings:save');
  assert.ok(save);
  assert.deepEqual(save.payload, {
    terminal: {
      fontSize: 20,
      theme: 'nebula',
      scrollback: 3000,
      inlineSuggest: true,
      palette: 'custom-x',
      fontFamily: '"Fira Code", monospace',
      customThemes: [custom],
    },
  });
  assert.equal(state.settings.terminal.fontSize, 20);
  assert.equal(state.settings.terminal.palette, 'custom-x');
  assert.equal(termOptions.fontSize, 20);
  assert.equal(termOptions.scrollback, 3000);
  assert.match(termOptions.fontFamily, /Fira Code/);
  assert.ok(fit.calls >= 1);
  assert.ok(calls.scheduleResizeSync >= 1);
  assert.ok(calls.fitAllVisible >= 1);
  assert.equal(inlineEvents, 1);
  assert.equal(calls.closeAiSettings, 1);
  assert.equal(calls.closeCloudForm, 1);
  assert.equal(calls.toast.at(-1).msg, '终端设置已应用');
});

test('settings: 字号下界与非法行数保存时兜底', async () => {
  const env = await makeEnv({ settings: { terminal: { fontSize: 12, scrollback: 2000 } } });
  const { mod, byId, calls, window } = env;
  mod.bindSettings();
  mod.openSettings('terminal');
  byId('term-fontsize').value = '1';
  byId('term-fontsize').dispatchEvent(new window.Event('input', { bubbles: true }));
  byId('term-scrollback').value = '';
  byId('term-inlinesuggest').checked = false;

  await mod.saveTermSettings();

  const save = calls.api.find((c) => c.channel === 'settings:save');
  assert.equal(save.payload.terminal.fontSize, 10);
  assert.equal(save.payload.terminal.scrollback, 2000);
  assert.equal(save.payload.terminal.inlineSuggest, false);
  assert.equal(byId('term-fontsize').value, '10');
});

test('settings: 外观/预设/字体实时预览且不改已保存设置', async () => {
  const sessions = new Map();
  const termOptions = { fontFamily: 'saved', fontSize: 14 };
  const fit = { calls: 0, fit() { this.calls += 1; } };
  sessions.set('s1', { term: { options: termOptions }, fit });
  const env = await makeEnv({ sessions });
  const { mod, byId, calls, state, window } = env;
  mod.bindSettings();
  mod.openSettings('terminal');
  const savedSnapshot = clone(state.settings);

  // 预设卡点击（事件委托到 #settings-sec-terminal）
  const grid = byId('term-preset-grid');
  const draculaBtn = env.document.querySelector('#term-preset-grid [data-palette-id="dracula"]');
  // innerHTML 由 renderPresetGrid 生成，已解析成子元素
  assert.ok(draculaBtn);
  clickElement(window, draculaBtn);
  assert.equal(calls.previewTheme.at(-1).paletteId, 'dracula');
  assert.equal(byId('term-preview-name').textContent, 'Dracula');
  assert.equal(byId('term-palette-badge').textContent, '自定义/预设');
  assert.equal(byId('term-draft-status').textContent, '有未保存的更改');
  assert.match(byId('term-preset-grid').innerHTML, /class="term-preset-card active"[^>]*data-palette-id="dracula"/);
  assert.equal(byId('term-theme-editor').classList.contains('hidden'), true);
  assert.ok(byId('term-preview-screen').style.getPropertyValue('--tp-bg'));

  // 外观切换：只改窗口 chrome 草稿，不丢配色
  const lightBtn = env.document.querySelector('#term-appearance-slider .segmented-item[data-value="light"]');
  clickElement(window, lightBtn);
  assert.equal(calls.previewTheme.at(-1).theme, 'light');
  assert.equal(calls.previewTheme.at(-1).paletteId, 'dracula');
  assert.equal(byId('general-draft-status').textContent, '有未保存的更改');
  assert.equal(byId('term-follow-desc').textContent, '当前对应:日蚀亮');

  // 字体下拉实时预览 + 套用会话
  const fontSel = byId('term-font-preset');
  fontSel.value = JETBRAINS;
  fontSel.dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.equal(byId('term-fontfamily').classList.contains('hidden'), true);
  assert.equal(byId('term-fontfamily').value, '');
  assert.equal(byId('term-preview-meta').textContent, '· JetBrainsMono Nerd Font · 14px');
  assert.match(termOptions.fontFamily, /JetBrainsMono Nerd Font/);
  assert.equal(termOptions.fontSize, 14);

  byId('term-fontsize').value = '16';
  byId('term-fontsize').dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal(byId('term-preview-meta').textContent, '· JetBrainsMono Nerd Font · 16px');
  assert.equal(byId('term-preview-screen').style.fontSize, '16px');
  assert.equal(termOptions.fontSize, 16);

  // 实时预览不动 state
  assert.deepEqual(state.settings, savedSnapshot);
  assert.equal(calls.api.some((c) => c.channel === 'settings:save'), false);
});

test('settings: 取消/Esc 共用 dismissSettings，外观配色字体完整回滚', async () => {
  const sessions = new Map();
  const termOptions = { fontFamily: 'saved', fontSize: 14, scrollback: 5000 };
  const fit = { calls: 0, fit() { this.calls += 1; } };
  sessions.set('s1', { term: { options: termOptions }, fit });
  const env = await makeEnv({ sessions });
  const { mod, byId, calls, state, window } = env;
  mod.bindSettings();
  mod.openSettings('terminal');
  const savedSnapshot = clone(state.settings);

  // 制造未保存草稿：字号 18 / palette dracula / theme light / 字体自定义 / 行内补全关闭
  byId('term-fontsize').value = '18';
  byId('term-fontsize').dispatchEvent(new window.Event('input', { bubbles: true }));
  clickElement(window, env.document.querySelector('#term-preset-grid [data-palette-id="dracula"]'));
  clickElement(window, env.document.querySelector('#term-appearance-slider .segmented-item[data-value="light"]'));
  const fontSel = byId('term-font-preset');
  fontSel.value = '__custom__';
  fontSel.dispatchEvent(new window.Event('change', { bubbles: true }));
  byId('term-fontfamily').value = '"Fira Code", monospace';
  byId('term-fontfamily').dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal(byId('term-draft-status').textContent, '有未保存的更改');
  assert.equal(byId('general-draft-status').textContent, '有未保存的更改');
  assert.equal(byId('term-preview-name').textContent, 'Dracula');

  const applyBefore = calls.applyTheme.length;
  // 取消按钮绑定的是 dismissSettings（Esc 走同一出口）
  clickElement(window, byId('btn-term-cancel'));

  assert.equal(calls.closeAiSettings, 1);
  assert.equal(calls.closeCloudForm, 1);
  assert.ok(calls.applyTheme.length > applyBefore);
  assert.equal(calls.applyTheme.at(-1), 'nebula');
  assert.equal(byId('term-fontsize').value, '14');
  assert.equal(byId('term-font-preset').value, DEFAULT_FONT);
  assert.equal(byId('term-fontfamily').classList.contains('hidden'), true);
  assert.equal(byId('term-preview-name').textContent, '跟随外观');
  assert.equal(byId('term-preview-meta').textContent, '· 系统默认等宽 · 14px');
  assert.equal(byId('term-appearance-slider').dataset.value, 'nebula');
  assert.equal(byId('term-draft-status').textContent, '未修改');
  assert.equal(byId('general-draft-status').textContent, '未修改');
  assert.equal(byId('term-preset-follow').classList.contains('active'), true);
  assert.equal(byId('term-theme-editor').classList.contains('hidden'), true);
  assert.equal(env.document.querySelector('#term-preview-screen .tp-ghost').classList.contains('hidden'), false);
  // 真实终端实例恢复已保存字体/字号
  assert.equal(termOptions.fontSize, 14);
  assert.equal(termOptions.fontFamily, DEFAULT_FONT);
  assert.deepEqual(state.settings, savedSnapshot);
  assert.equal(calls.api.some((c) => c.channel === 'settings:save'), false);

  // 直接调用 dismissSettings 等价于 Esc 出口
  calls.closeAiSettings = 0;
  calls.closeCloudForm = 0;
  mod.dismissSettings();
  assert.equal(calls.closeAiSettings, 1);
  assert.equal(calls.closeCloudForm, 1);
});

test('settings: 终端分区保存失败时保持未保存状态、不关窗并 toast 错误', async () => {
  const env = await makeEnv({
    onSave: async () => { throw new Error('磁盘只读无法写入'); },
  });
  const { mod, byId, calls, state, window } = env;
  mod.bindSettings();
  mod.openSettings('terminal');
  byId('term-fontsize').value = '18';
  byId('term-fontsize').dispatchEvent(new window.Event('input', { bubbles: true }));
  const applyBefore = calls.applyTheme.length;

  await mod.saveTermSettings();

  assert.equal(state.settings.terminal.fontSize, 14, '写盘失败不得覆盖已保存设置');
  assert.equal(calls.applyTheme.length, applyBefore, '写盘失败不得重新套用主题');
  assert.equal(calls.closeAiSettings, 0, '写盘失败不得关闭设置窗口');
  assert.equal(calls.toast.some((t) => t.type === 'success'), false, '写盘失败不得报成功');
  assert.equal(calls.toast.at(-1).msg, '磁盘只读无法写入');
  assert.equal(calls.toast.at(-1).type, 'error');
  assert.equal(byId('term-draft-status').textContent, '有未保存的更改');
});

