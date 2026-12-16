import test from 'node:test';
import assert from 'node:assert/strict';
import * as H from './settings-behavior-env.mjs';
const { CORE, AI, CLOUD, COMMANDS, TERMINAL, ICONS, THEME, CAST, SECTIONS, DEFAULT_FONT, JETBRAINS, accelText, clone, mergeKeybindings, appendEl, buildDom, defaultSettings, makeEnv, keydown, clickElement } = H;

test('settings: 未保存的自定义主题随取消丢弃，名称按 HTML 转义', async () => {
  const env = await makeEnv();
  const { mod, byId, calls, window, state } = env;
  mod.bindSettings();
  mod.openSettings('terminal');

  clickElement(window, byId('btn-palette-new'));
  assert.equal(byId('term-custom-count-lbl').textContent, '自定义主题 (1)');
  assert.equal(byId('term-custom-empty').classList.contains('hidden'), true);
  assert.equal(byId('term-custom-grid').classList.contains('hidden'), false);
  assert.equal(byId('term-theme-editor').classList.contains('hidden'), false);
  assert.equal(byId('term-preview-name').textContent, '自定义 1');
  assert.equal(byId('term-theme-editor').querySelector('[data-color-key="background"]') !== null, true);

  const nameInput = byId('term-custom-name');
  nameInput.value = '<img src=x onerror=alert(1)>';
  nameInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  const customHtml = byId('term-custom-grid').innerHTML;
  assert.equal(customHtml.includes('&lt;img src=x onerror=alert(1)&gt;'), true);
  assert.equal(customHtml.includes('<img src=x'), false);

  // 16 色编辑器：改背景同步 cursorAccent + 对比度过低提示 + 自动修正
  const editor = byId('term-theme-editor');
  const bgPicker = editor.querySelector('[data-color-key="background"]');
  const bgHex = editor.querySelector('[data-hex-key="background"]');
  bgPicker.value = '#ffffff';
  bgPicker.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal(bgHex.value, '#ffffff');
  // cursorAccent 虽无独立输入框，但背景改动应同步进配色并实时预览
  assert.equal(byId('term-preview-screen').style.getPropertyValue('--tp-cursor-accent'), '#ffffff');

  // 前景改成几乎同色导致对比度 < 4.5
  const fgHex = editor.querySelector('[data-hex-key="foreground"]');
  fgHex.value = '#fefefc';
  fgHex.dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.equal(byId('term-editor-contrast-warn').classList.contains('hidden'), false);
  assert.match(byId('term-editor-contrast-text').textContent, /对比度 .*低于 4\.5:1/);
  clickElement(window, byId('btn-fix-contrast'));
  assert.equal(byId('term-editor-contrast-warn').classList.contains('hidden'), true);

  // 取消后全部丢弃，state 不变
  clickElement(window, byId('btn-term-cancel'));
  assert.equal(byId('term-custom-count-lbl').textContent, '自定义主题 (0)');
  assert.equal(byId('term-custom-empty').classList.contains('hidden'), false);
  assert.equal(byId('term-custom-grid').classList.contains('hidden'), true);
  assert.equal(byId('term-theme-editor').classList.contains('hidden'), true);
  assert.equal(byId('term-preview-name').textContent, '跟随外观');
  assert.equal(byId('term-draft-status').textContent, '未修改');
  assert.deepEqual(state.settings.terminal.customThemes, []);
  assert.equal(calls.closeAiSettings, 1);
});

test('settings: 快捷键录制拦截冲突、Esc 取消、有效键位保存走完整生效链', async () => {
  const env = await makeEnv();
  const { mod, byId, calls, state, document, window } = env;
  let refreshed = 0;
  document.addEventListener('nebula:commands-refreshed', () => { refreshed += 1; });
  mod.bindSettings();
  mod.openSettings('keys');
  const tbody = byId('settings-keys-tbody');

  const cellOf = (id) => tbody.querySelector(`td.keys-accel[data-action="${id}"]`);
  const settingsCell = cellOf('settings.open');
  assert.match(settingsCell.textContent, /Ctrl\+,/);

  // 点击进入录制
  clickElement(window, settingsCell);
  assert.equal(settingsCell.classList.contains('keys-recording'), true);
  assert.match(settingsCell.textContent, /按下新的快捷键/);

  // 录制 Ctrl+Shift+T：与「新建标签」默认键位冲突
  const conflictEvt = keydown(window, { key: 'T', code: 'KeyT', ctrlKey: true, shiftKey: true });
  document.dispatchEvent(conflictEvt);
  assert.equal(conflictEvt.defaultPrevented, true);
  assert.match(byId('keys-conflict').textContent, /Ctrl\+Shift\+T 已被「新建标签」占用/);
  assert.equal(byId('btn-keys-save').disabled, true);
  assert.equal(settingsCell.classList.contains('keys-conflict-cell'), true);
  assert.equal(cellOf('tab.new').classList.contains('keys-conflict-cell'), false);
  assert.match(settingsCell.getAttribute('aria-label'), /已录制 Ctrl\+Shift\+T/);

  // 冲突时保存被拦截，不发 IPC
  const saved = await mod.saveKeybindings();
  assert.equal(saved, false);
  assert.equal(calls.api.some((c) => c.channel === 'settings:save'), false);
  assert.equal(calls.toast.at(-1).type, 'error');
  assert.match(calls.toast.at(-1).msg, /新建标签/);
  assert.deepEqual(state.settings.keybindings, {});

  // 录制中按 Esc 取消，不改变待保存草稿，单元格回到原显示
  const copyCell = cellOf('term.copy');
  const beforeCopy = copyCell.textContent;
  clickElement(window, copyCell);
  assert.equal(copyCell.classList.contains('keys-recording'), true);
  document.dispatchEvent(keydown(window, { key: 'Escape', code: 'Escape' }));
  assert.equal(copyCell.classList.contains('keys-recording'), false);
  assert.equal(copyCell.textContent, beforeCopy);

  // 重新录制无冲突键位 Ctrl+Shift+Y
  clickElement(window, cellOf('settings.open'));
  document.dispatchEvent(keydown(window, { key: 'Y', code: 'KeyY', ctrlKey: true, shiftKey: true }));
  assert.equal(byId('keys-conflict').textContent, '');
  assert.equal(byId('btn-keys-save').disabled, false);
  assert.match(settingsCell.textContent, /Ctrl\+Shift\+Y/);
  assert.equal(settingsCell.classList.contains('keys-conflict-cell'), false);

  const ok = await mod.saveKeybindings();
  assert.equal(ok, true);
  const save = calls.api.find((c) => c.channel === 'settings:save');
  assert.deepEqual(save.payload, { keybindings: { 'settings.open': ['ctrl+shift+y'] } });
  assert.deepEqual(state.settings.keybindings, { 'settings.open': ['ctrl+shift+y'] });
  assert.equal(refreshed, 1);
  assert.ok(calls.applyAccelTitles >= 1);
  assert.ok(calls.closeModal.includes('#modal-settings'));
  assert.equal(calls.toast.at(-1).msg, '快捷键已保存');
  assert.equal(byId('btn-keys-save').disabled, true);
  // 保存失败分支：新录制触发 IPC 后报错，不污染 state、不关窗
  const closeModalBefore = calls.closeModal.length;
  clickElement(window, cellOf('term.paste'));
  document.dispatchEvent(keydown(window, { key: 'V', code: 'KeyV', ctrlKey: true, altKey: true }));
  assert.equal(byId('btn-keys-save').disabled, false);
  env.apiBehavior.onSave = async () => {
    throw new Error('写入失败');
  };
  const failed = await mod.saveKeybindings();
  assert.equal(failed, false);
  assert.equal(calls.toast.at(-1).msg, '写入失败');
  assert.equal(calls.closeModal.length, closeModalBefore);
  assert.deepEqual(state.settings.keybindings, { 'settings.open': ['ctrl+shift+y'] });
});

test('settings: 单行恢复默认与全部恢复默认生成 null 补丁并清理自定义标记', async () => {
  const env = await makeEnv({ settings: { keybindings: { 'settings.open': ['ctrl+shift+y'] } } });
  const { mod, byId, calls, state, window } = env;
  mod.bindSettings();
  mod.openSettings('keys');
  const tbody = byId('settings-keys-tbody');
  const rowOf = (id) => [...tbody.children].find((tr) => tr.dataset.action === id);

  // 单行恢复默认
  const resetBtn = rowOf('settings.open').querySelector('[data-reset-action="settings.open"]');
  assert.ok(resetBtn);
  clickElement(window, resetBtn);
  const cell = rowOf('settings.open').querySelector('td.keys-accel');
  assert.match(cell.textContent, /Ctrl\+,/);
  assert.equal(byId('btn-keys-save').disabled, false);
  const ok1 = await mod.saveKeybindings();
  assert.equal(ok1, true);
  const save1 = calls.api.filter((c) => c.channel === 'settings:save').at(-1);
  assert.deepEqual(save1.payload, { keybindings: { 'settings.open': null } });
  assert.deepEqual(state.settings.keybindings, {});
  assert.equal(rowOf('settings.open').classList.contains('keys-custom'), false);

  // 全部恢复默认：给 settings.open 再加自定义后走 #btn-keys-reset-all
  state.settings.keybindings = { 'settings.open': ['ctrl+shift+z'] };
  mod.openSettings('keys');
  assert.equal(rowOf('settings.open').classList.contains('keys-custom'), true);
  clickElement(window, byId('btn-keys-reset-all'));
  assert.equal(byId('btn-keys-save').disabled, false);
  const ok2 = await mod.saveKeybindings();
  assert.equal(ok2, true);
  const save2 = calls.api.filter((c) => c.channel === 'settings:save').at(-1);
  assert.equal(save2.payload.keybindings['settings.open'], null);
  assert.ok(Object.keys(save2.payload.keybindings).length > 5);
  assert.ok(Object.values(save2.payload.keybindings).every((v) => v === null));
  assert.deepEqual(state.settings.keybindings, {});
  assert.equal([...tbody.children].some((tr) => tr.classList.contains('keys-custom')), false);
});

test('settings: 录制分区回填未知格式回落 cast，保存只写 sessionLog', async () => {
  const env = await makeEnv({
    settings: {
      sessionLog: { auto: false, dir: '', format: 'bogus', timestamps: true, includeScreen: false },
    },
  });
  const { mod, byId, calls, state, window } = env;
  calls.pickDir = '/picked/logs';
  mod.bindSettings();
  mod.openSettings('log');

  assert.equal(byId('setlog-auto').checked, false);
  assert.equal(byId('setlog-dir').value, '/default/logs');
  assert.equal(env.document.querySelector('input[name="setlog-format"]:checked').value, 'cast');
  assert.equal(byId('setlog-timestamps').checked, true);
  assert.equal(byId('setlog-screen').checked, false);

  // 目录选择器
  clickElement(window, byId('setlog-pick'));
  for (let i = 0; i < 8; i++) await Promise.resolve();
  assert.equal(byId('setlog-dir').value, '/picked/logs');
  assert.equal(calls.api.some((c) => c.channel === 'dialog:pickDirectory'), true);

  byId('setlog-auto').checked = true;
  byId('setlog-format-raw').checked = true;
  byId('setlog-timestamps').checked = false;
  byId('setlog-screen').checked = true;
  await (async () => {
    const saveBtn = byId('btn-log-save');
    // saveLogSettings 绑定在 click；直接 await click 触发的异步流程通过 api 记录确认
    clickElement(window, saveBtn);
    for (let i = 0; i < 5; i++) await Promise.resolve();
  })();

  const save = calls.api.find((c) => c.channel === 'settings:save');
  assert.ok(save);
  assert.deepEqual(save.payload, {
    sessionLog: {
      auto: true,
      dir: '/picked/logs',
      format: 'raw',
      timestamps: false,
      includeScreen: true,
    },
  });
  assert.equal(state.settings.sessionLog.format, 'raw');
  assert.equal(state.settings.sessionLog.auto, true);
  assert.equal(calls.closeAiSettings, 1);
  assert.equal(calls.closeCloudForm, 1);
  assert.equal(calls.toast.at(-1).msg, '会话录制设置已保存（对之后开始的录制生效）');
});

test('settings: 录制保存失败不关闭窗口并提示错误', async () => {
  const env = await makeEnv({
    onSave: async () => { throw new Error('EACCES'); },
  });
  const { mod, byId, calls, window } = env;
  mod.bindSettings();
  mod.openSettings('log');
  byId('setlog-auto').checked = true;
  clickElement(window, byId('btn-log-save'));
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.equal(calls.toast.at(-1).msg, 'EACCES');
  assert.equal(calls.toast.at(-1).type, 'error');
  assert.equal(calls.closeAiSettings, 0);
});
