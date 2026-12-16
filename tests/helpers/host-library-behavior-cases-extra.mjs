import test from 'node:test';
import assert from 'node:assert/strict';
import * as H from './host-library-behavior-env.mjs';
const { CORE, TRANSFER, ICONS, HOSTS, DRAG, TERMINAL, STAR, DEFAULT_GROUP, esc, appendEl, buildDom, fakeTimers, buildHosts, groupOf, makeEnv, enhance, setup, groupsHtml } = H;

test('host-library: 批量删除确认流（取消/成功/失败）与空态回退', async () => {
  const env = await setup({ hosts: buildHosts(6), prefs: { favoriteHostIds: [], customGroups: ['生产', '测试'], groupOrder: [] } });
  const { byId, state, calls } = env;
  await env.open();
  assert.equal(env.rows().length, 6);

  env.row('h001').click();
  env.row('h002').click();
  assert.equal(byId('hl-sel-count').textContent, '已选 2 台');

  // 取消确认
  env.control.confirmResult = false;
  byId('hl-bulk-del').click();
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.confirm.at(-1).opts.title, '批量删除');
  assert.equal(calls.confirm.at(-1).opts.okText, '删除');
  assert.match(calls.confirm.at(-1).msg, /确定删除选中的 2 台主机吗/);
  assert.equal(calls.api.some((c) => c.channel === 'hosts:bulkDelete'), false);
  assert.equal(state.hosts.length, 6);
  assert.equal(byId('hl-sel-count').textContent, '已选 2 台');

  // 确认删除成功
  env.control.confirmResult = true;
  byId('hl-bulk-del').click();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls.api.find((c) => c.channel === 'hosts:bulkDelete').payload, { ids: ['h001', 'h002'] });
  assert.equal(state.hosts.length, 4);
  assert.equal(env.rows().length, 4);
  assert.equal(byId('hl-count').textContent, '4 台');
  assert.equal(byId('hl-sel-count').textContent, '已选 0 台');
  assert.equal(byId('hl-batch-empty').classList.contains('hidden'), false);
  assert.equal(byId('hl-batch-active').classList.contains('hidden'), true);
  assert.equal(calls.toast.at(-1).msg, '已删除 2 台');
  assert.equal(calls.toast.at(-1).type, 'success');

  // 失败分支：toast 错误、选中保留、数据不变
  env.handlerMap['hosts:bulkDelete'] = async () => { throw new Error('权限不足'); };
  env.row('h003').click();
  env.row('h004').click();
  assert.equal(byId('hl-sel-count').textContent, '已选 2 台');
  byId('hl-bulk-del').click();
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.toast.at(-1).msg, '删除失败：权限不足');
  assert.equal(calls.toast.at(-1).type, 'error');
  assert.equal(state.hosts.length, 4);
  assert.equal(byId('hl-sel-count').textContent, '已选 2 台');
  assert.equal(env.row('h003').classList.contains('sel'), true);

  // 全删空态：全选删除后展示空库出口
  env.handlerMap['hosts:bulkDelete'] = async (p) => {
    state.hosts = state.hosts.filter((h) => !p.ids.includes(h.id));
    return { deleted: p.ids.length };
  };
  byId('hl-check-all').click();
  assert.equal(byId('hl-sel-count').textContent, '已选 4 台');
  byId('hl-bulk-del').click();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(state.hosts.length, 0);
  assert.equal(env.rows().length, 0);
  assert.equal(byId('hl-empty-title').textContent, '还没有主机');
  assert.equal(byId('hl-empty-action').textContent, '新建主机');
  assert.equal(byId('hl-empty-import').classList.contains('hidden'), false);
  env.row; // noop
  byId('hl-empty-action').click();
  assert.equal(calls.openHostModal.at(-1), null);
  byId('hl-empty-import').click();
  assert.equal(calls.openImportDialog, 1);
});

test('host-library: 行拖拽排序（成功/失败回滚）与分组拖拽排序', async () => {
  const hosts = [
    { id: 'a', name: 'A', host: '10.0.0.1', group: 'G', hasPassword: true },
    { id: 'b', name: 'B', host: '10.0.0.2', group: 'G', hasPassword: true },
    { id: 'c', name: 'C', host: '10.0.0.3', group: 'G', hasPassword: true },
    { id: 'd', name: 'D', host: '10.0.0.4', group: 'H', hasPassword: true },
  ];
  const env = await setup({
    hosts,
    prefs: { favoriteHostIds: [], customGroups: ['G', 'H'], groupOrder: [] },
  });
  const { byId, state, calls } = env;
  await env.open();

  // 行拖拽：dragStart 已在 mousedown 时挂起
  const rowA = env.row('a');
  const gripA = rowA.querySelector('.hl-grip');
  gripA.dispatchEvent(new env.window.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
  assert.equal(calls.drags.length, 1);
  const drag1 = calls.drags.at(-1);
  assert.equal(drag1.el, rowA);

  const rowB = env.row('b');
  rowB._rect = { top: 0, left: 0, width: 300, height: 40, right: 300, bottom: 40 };
  env.document.elementFromPoint = () => rowB;
  // onMove: 落在 B 行下半区 → 插到 B 之后
  drag1.handlers.onMove({ clientX: 20, clientY: 30 });
  assert.equal(rowB.classList.contains('insert-bottom'), true);
  drag1.handlers.onEnd();
  assert.equal(rowB.classList.contains('insert-bottom'), false);
  // 乐观更新：B,A,C,D
  assert.deepEqual([...state.hosts].map((h) => h.id), ['b', 'a', 'c', 'd']);
  assert.deepEqual(env.rows().map((tr) => tr.dataset.id), ['b', 'a', 'c', 'd']);
  await new Promise((r) => setImmediate(r));
  const reorder = calls.api.filter((c) => c.channel === 'hosts:reorder').at(-1);
  assert.deepEqual(reorder.payload, { orderedIds: ['b', 'a', 'c', 'd'] });
  // 拖拽刚结束后 300ms 内点击行被忽略
  env.row('b').click();
  assert.equal(env.row('b').classList.contains('sel'), false);

  // 失败回滚：A 拖到 C 前，API 抛错 → 恢复 B,A,C,D
  env.handlerMap['hosts:reorder'] = async () => { throw new Error('顺序保存失败'); };
  // 等待 300ms 窗口？同一进程 Date.now 仍在 300ms 内，row click 无法选中；直接拖拽 a（未选中也行）
  const gripA2 = env.row('a').querySelector('.hl-grip');
  gripA2.dispatchEvent(new env.window.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
  const drag2 = calls.drags.at(-1);
  const rowC = env.row('c');
  rowC._rect = { top: 0, left: 0, width: 300, height: 40, right: 300, bottom: 40 };
  env.document.elementFromPoint = () => rowC;
  drag2.handlers.onMove({ clientX: 20, clientY: 10 }); // 上半区 → C 前
  assert.equal(rowC.classList.contains('insert-top'), true);
  drag2.handlers.onEnd();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual([...state.hosts].map((h) => h.id), ['b', 'a', 'c', 'd']);
  assert.equal(calls.toast.at(-1).msg, '保存顺序失败：顺序保存失败');
  assert.equal(calls.toast.at(-1).type, 'error');

  // 分组拖拽排序：把 G 拖到 H 之后
  env.handlerMap['hosts:reorder'] = async () => undefined;
  const gEl = env.groupEl('G');
  gEl.dispatchEvent(new env.window.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
  const gDrag = calls.drags.at(-1);
  assert.equal(gDrag.el, gEl);
  const hEl = env.groupEl('H');
  hEl._rect = { top: 0, left: 0, width: 200, height: 40, right: 200, bottom: 40 };
  env.document.elementFromPoint = () => hEl;
  gDrag.handlers.onMove({ clientX: 30, clientY: 35 });
  assert.equal(hEl.classList.contains('insert-bottom'), true);
  gDrag.handlers.onEnd();
  assert.deepEqual([...state.settings.ui.groupOrder], ['H', 'G']);
  const groupOrderHtml = groupsHtml(env);
  assert.match(groupOrderHtml, /分组\|H\|G\|__new__$/);
  assert.equal(calls.toast.at(-1).msg, '已调整「G」的顺序');
  // 侧栏分组条同步
  assert.ok(calls.renderHosts >= 1);
  assert.equal(env.groupEl('G').classList.contains('insert-bottom'), false);

  // 拖到空白处：不写 order，重绘清掉拖拽态
  const saveCount = calls.saveUiPrefs.length;
  const gEl2 = env.groupEl('G');
  gEl2.dispatchEvent(new env.window.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
  const gDrag2 = calls.drags.at(-1);
  env.document.elementFromPoint = () => null;
  gDrag2.handlers.onMove({ clientX: 1, clientY: 1 });
  gDrag2.handlers.onEnd();
  assert.equal(calls.saveUiPrefs.length, saveCount);
  assert.equal(env.groupEl('G').classList.contains('on'), false);
});

test('host-library: 工具栏动作（导出范围默认/批量连接/导入/新建）、ESC 分层与外部变更刷新', async () => {
  const env = await setup({ hosts: buildHosts(6), prefs: { favoriteHostIds: [], customGroups: ['生产', '测试'], groupOrder: [] } });
  const { byId, calls, mod } = env;
  await env.open();

  // 无选中、无筛选 → 导出范围 all
  byId('hl-export').click();
  assert.equal(calls.openExportDialog.at(-1).scope, 'all');
  assert.equal(calls.openExportDialog.at(-1).ids.length, 0);

  // 有筛选 → filtered
  env.groupEl('生产').click();
  byId('hl-export').click();
  assert.equal(calls.openExportDialog.at(-1).scope, 'filtered');
  assert.ok(calls.openExportDialog.at(-1).filteredIds.length > 0);
  assert.equal(calls.openExportDialog.at(-1).filteredIds.length, env.rows().length);

  // 有选中 → ids（优先于筛选）
  env.row('h001').click();
  byId('hl-export').click();
  assert.equal(calls.openExportDialog.at(-1).scope, 'ids');
  assert.deepEqual(Array.from(calls.openExportDialog.at(-1).ids), ['h001']);

  // ESC 分层：有选择 → 清空选择并消化事件；无选择 → 返回 false 交给 core 关弹窗
  const escHandler = [...env.escapeHandlers.values()][0];
  assert.equal(escHandler(), true);
  assert.equal(byId('hl-sel-count').textContent, '已选 0 台');
  assert.equal(escHandler(), false);

  // 批量连接：关闭弹窗并对每台 connectHost 新标签（当前筛选为生产组）
  env.row('h001').click();
  env.row('h004').click();
  byId('hl-bulk-connect').click();
  assert.equal(calls.connectHost.length, 2);
  assert.deepEqual(calls.connectHost.map((c) => c.id), ['h001', 'h004']);
  assert.ok(calls.connectHost.every((c) => c.opts2.newTab === true));
  assert.equal(calls.toast.at(-1).msg, '已在新标签打开 2 台主机连接');
  assert.equal(calls.modalCloses.at(-1), '#modal-host-library');

  // 导入 / 新建主机
  byId('hl-import').click();
  assert.equal(calls.openImportDialog, 1);
  byId('hl-new-host').click();
  assert.equal(calls.openHostModal.at(-1), null);

  // 外部 hosts-changed：弹窗打开时重绘，关闭时不重绘
  mod.openHostLibrary();
  env.timers.run();
  const beforeRenderRows = env.rows().length;
  env.state.hosts.push({ id: 'h999', name: 'new-host', host: '10.9.9.9' });
  env.document.dispatchEvent(new env.window.Event('nebula:hosts-changed'));
  assert.equal(env.rows().length, beforeRenderRows + 1);
  assert.equal(env.row('h999') !== null, true);
  env.document.querySelector('#modal-host-library').classList.add('hidden');
  env.state.hosts.push({ id: 'h1000', name: 'hidden-host', host: '10.9.9.10' });
  env.document.dispatchEvent(new env.window.Event('nebula:hosts-changed'));
  assert.equal(env.row('h1000'), null);

  // 关闭按钮
  byId('hl-close').click();
  assert.equal(calls.modalCloses.at(-1), '#modal-host-library');
});
