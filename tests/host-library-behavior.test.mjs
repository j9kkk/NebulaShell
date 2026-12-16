import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/host-library-behavior-cases-extra.mjs';
import * as H from './helpers/host-library-behavior-env.mjs';
const { CORE, TRANSFER, ICONS, HOSTS, DRAG, TERMINAL, STAR, DEFAULT_GROUP, esc, appendEl, buildDom, fakeTimers, buildHosts, groupOf, makeEnv, enhance, setup, groupsHtml } = H;

test('host-library: 打开重置选中/搜索/分组，百台渲染与分组模型含云厂商/空组/默认组', async () => {
  const env = await setup();
  const { byId, state, mod } = env;
  mod.bindHostLibrary();
  // 预置脏状态：先打开后改选再关闭重开
  mod.openHostLibrary();
  env.timers.run();
  assert.deepEqual(env.calls.modalOpens, ['#modal-host-library']);
  assert.equal(byId('hl-count').textContent, '120 台');
  assert.equal(byId('hl-summary').textContent, '共 120 台');
  assert.equal(byId('hl-search').value, '');
  assert.equal(env.document.activeElement, byId('hl-search'));
  assert.equal(env.rows().length, 120);
  assert.equal(byId('hl-table-wrap').classList.contains('is-empty'), false);
  assert.equal(byId('hl-empty').classList.contains('hidden'), true);
  assert.equal(byId('hl-check-all').classList.contains('on'), false);
  assert.equal(byId('hl-check-all').classList.contains('part'), false);
  assert.equal(byId('hl-check-all').innerHTML, '');

  // RDP/VNC 徽标、凭据状态、无凭据待补全行、标签转义
  const rdpRow = env.row('h011');
  assert.match(rdpRow.innerHTML, /proto-badge rdp">RDP/);
  const vncRow = env.row('h013');
  assert.match(vncRow.innerHTML, /proto-badge vnc">VNC/);
  assert.equal(vncRow.querySelector('.hl-c-user').textContent, '-');
  assert.equal(env.row('h001').querySelector('.hl-c-cred').textContent, '待补全');
  assert.equal(env.row('h002').querySelector('.hl-c-cred').textContent, '已存');
  assert.equal(env.row('h001').querySelector('.hl-fav').classList.contains('on'), true);
  assert.equal(env.row('h001').querySelector('.hl-fav').getAttribute('aria-pressed'), 'true');
  assert.equal(env.row('h003').querySelector('.hl-fav').classList.contains('on'), false);
  assert.deepEqual(
    [...env.row('h005').querySelectorAll('.hl-tag')].map((t) => t.textContent),
    ['db', 'core'],
  );

  // 分组模型：全部/常用 + 真实分组顺序（custom 在前，默认组钉尾）+ 云厂商自动归类
  const html = groupsHtml(env);
  assert.match(html, /^\|⭐ 常用\|分组\|生产\|测试\|空组\|我的主机\|__new__\|云厂商自动归类\|阿里云$/);
  assert.equal(env.groupEl('').querySelector('.hlg-n').textContent, '120');
  assert.equal(env.groupEl(STAR).querySelector('.hlg-n').textContent, '3');
  assert.equal(env.groupEl('生产').querySelector('.hlg-n').textContent, '40');
  assert.equal(env.groupEl('测试').querySelector('.hlg-n').textContent, '40');
  assert.equal(env.groupEl('空组').querySelector('.hlg-n').textContent, '0');
  assert.equal(env.groupEl(DEFAULT_GROUP).querySelector('.hlg-n').textContent, '20');
  assert.equal(env.groupEl('阿里云').querySelector('.hlg-n').textContent, '20');
  assert.equal(env.groupEl('阿里云').classList.contains('cloud'), true);
  assert.equal(env.groupEl('阿里云').dataset.droppable, 'false');
  assert.equal(env.groupEl(DEFAULT_GROUP).classList.contains('editable'), false);
  assert.equal(env.groupEl(DEFAULT_GROUP).dataset.draggable, undefined);
  assert.equal(env.groupEl('生产').classList.contains('editable'), true);
  assert.equal(env.groupEl('生产').dataset.draggable, 'true');
  assert.equal(env.groupEl(STAR).dataset.droppable, 'false');
  assert.equal(env.groupEl('').dataset.droppable, 'false');

  // 重开重置：勾选、搜索词、活动分组清空，滚动位置保留重绘
  env.row('h001').click();
  assert.equal(byId('hl-sel-count').textContent, '已选 1 台');
  byId('hl-table-wrap').scrollTop = 240;
  byId('hl-groups').scrollTop = 64;
  const search = byId('hl-search');
  search.value = 'db';
  search.dispatchEvent(new env.window.Event('input', { bubbles: true }));
  env.timers.run();
  mod.openHostLibrary();
  env.timers.run();
  assert.equal(byId('hl-search').value, '');
  assert.equal(byId('hl-summary').textContent, '共 120 台');
  assert.equal(byId('hl-batch-empty').classList.contains('hidden'), false);
  assert.equal(byId('hl-batch-active').classList.contains('hidden'), true);
  assert.equal(env.rows().length, 120);
  assert.equal(byId('hl-groups').scrollTop, 64);
  assert.equal(state.hosts.length, 120);
});

test('host-library: 搜索匹配 name/user/host/group/tags 与空态出口', async () => {
  const env = await setup();
  const { byId, state } = env;
  await env.open();
  const search = byId('hl-search');
  const all = state.hosts.slice();

  const type = (kw) => {
    search.value = kw;
    search.dispatchEvent(new env.window.Event('input', { bubbles: true }));
    // 搜索输入防抖 120ms:测试里手动推进假定时器收敛到一次过滤渲染
    env.timers.run();
  };
  const expectMatches = (kw) => {
    const k = kw.trim().toLowerCase();
    return all.filter((h) =>
      `${h.name} ${h.username} ${h.host} ${groupOf(h)} ${(h.tags || []).join(' ')}`.toLowerCase().includes(k),
    ).length;
  };

  for (const kw of ['deploy', 'DB', '10.0.0.42', '生产', 'core']) {
    type(kw);
    const want = expectMatches(kw);
    assert.ok(want > 0);
    assert.equal(env.rows().length, want, `keyword=${kw}`);
    assert.equal(byId('hl-summary').textContent, `显示 ${want} / 120 台`);
    assert.equal(byId('hl-check-all').classList.contains('on'), false);
  }

  // 空结果：标题带关键词，动作 = 清空搜索
  type('zzz-no-such');
  assert.equal(env.rows().length, 0);
  assert.equal(byId('hl-table-wrap').classList.contains('is-empty'), true);
  assert.equal(byId('hl-empty').classList.contains('hidden'), false);
  assert.equal(byId('hl-empty-title').textContent, '没有匹配「zzz-no-such」的主机');
  assert.equal(byId('hl-empty-hint').classList.contains('hidden'), true);
  const action = byId('hl-empty-action');
  assert.equal(action.classList.contains('hidden'), false);
  assert.equal(action.textContent, '清空搜索');
  assert.equal(byId('hl-empty-import').classList.contains('hidden'), true);
  action.click();
  assert.equal(byId('hl-search').value, '');
  assert.equal(env.document.activeElement, byId('hl-search'));
  assert.equal(env.rows().length, 120);
  assert.equal(byId('hl-empty').classList.contains('hidden'), true);
  assert.equal(byId('hl-summary').textContent, '共 120 台');

  // 搜索清空按钮
  type('deploy');
  assert.ok(env.rows().length < 120);
  byId('hl-search-clear').click();
  assert.equal(byId('hl-search').value, '');
  assert.equal(env.rows().length, 120);
  assert.equal(byId('hl-summary').textContent, '共 120 台');
});

test('host-library: 分组过滤（真实/常用/云厂商/空组）+ 表头全选部分态只作用于当前筛选', async () => {
  const env = await setup();
  const { byId } = env;
  await env.open();

  // 生产 40 台
  env.groupEl('生产').click();
  assert.equal(env.groupEl('生产').classList.contains('on'), true);
  assert.equal(byId('hl-summary').textContent, '显示 40 / 120 台');
  assert.equal(env.rows().length, 40);
  assert.ok(env.rows().every((tr) => tr.querySelector('.hl-c-grp').textContent === '生产'));

  // 常用 3 台
  env.groupEl(STAR).click();
  assert.equal(env.rows().length, 3);
  assert.equal(byId('hl-summary').textContent, '显示 3 / 120 台');
  assert.deepEqual(env.rows().map((tr) => tr.dataset.id), ['h001', 'h002', 'h010']);
  assert.equal(env.groupEl(STAR).classList.contains('on'), true);
  assert.equal(env.groupEl(STAR).classList.contains('fav'), true);

  // 云厂商 20 台
  env.groupEl('阿里云').click();
  assert.equal(env.rows().length, 20);
  assert.equal(byId('hl-summary').textContent, '显示 20 / 120 台');
  assert.ok(env.rows().every((tr) => tr.querySelector('.hl-c-grp').textContent === '阿里云'));

  // 默认组 20 台
  env.groupEl(DEFAULT_GROUP).click();
  assert.equal(env.rows().length, 20);

  // 空分组：空态带出口
  env.groupEl('空组').click();
  assert.equal(env.rows().length, 0);
  assert.equal(byId('hl-empty-title').textContent, '分组「空组」还没有主机');
  assert.match(byId('hl-empty-hint').textContent, /移动到…/);
  assert.equal(byId('hl-empty-action').textContent, '查看全部');
  byId('hl-empty-action').click();
  assert.equal(env.groupEl('').classList.contains('on'), true);
  assert.equal(env.rows().length, 120);

  // 跨筛选选择：先在测试组选 h002，再在全部选 h001，再切生产后全选只影响筛选内
  env.groupEl('生产').click();
  env.row('h004').click(); // 生产
  assert.equal(byId('hl-sel-count').textContent, '已选 1 台');
  assert.equal(byId('hl-check-all').classList.contains('part'), true);
  assert.equal(byId('hl-check-all').classList.contains('on'), false);
  byId('hl-check-all').click();
  assert.equal(byId('hl-check-all').classList.contains('on'), true);
  assert.equal(byId('hl-check-all').classList.contains('part'), false);
  assert.match(byId('hl-check-all').innerHTML, /data-icon="check"/);
  assert.equal(byId('hl-sel-count').textContent, '已选 40 台');
  const prodIds = env.rows().map((tr) => tr.dataset.id);
  assert.ok(prodIds.every((id) => env.row(id).classList.contains('sel')));

  // 切到测试组：当前筛选无选中 → part on 关闭；在测试组选一台后取消选择不受影响？先验证清空按钮
  env.groupEl('测试').click();
  assert.equal(byId('hl-check-all').classList.contains('on'), false);
  assert.equal(byId('hl-check-all').classList.contains('part'), false);
  // 再次点击全选选中测试组 40 台（之前生产 40 仍保留）
  byId('hl-check-all').click();
  assert.equal(byId('hl-sel-count').textContent, '已选 80 台');
  // 再点全选只取消当前筛选的 40 台
  byId('hl-check-all').click();
  assert.equal(byId('hl-sel-count').textContent, '已选 40 台');
  // 清空选择
  byId('hl-cancel-sel').click();
  assert.equal(byId('hl-batch-empty').classList.contains('hidden'), false);
  assert.equal(byId('hl-batch-active').classList.contains('hidden'), true);
  assert.equal(env.rows().some((tr) => tr.classList.contains('sel')), false);
  assert.equal(env.escapeHandlers.size, 1);
});

test('host-library: 行多选与行内动作（星标/编辑/复制/单行删除确认）互不误触', async () => {
  const env = await setup();
  const { byId, state, calls } = env;
  await env.open();

  // 行点击切换选中并更新底栏
  env.row('h001').click();
  assert.equal(env.row('h001').classList.contains('sel'), true);
  assert.equal(env.row('h001').querySelector('.hl-box').classList.contains('on'), true);
  assert.ok(env.row('h001').querySelector('.hl-box').querySelector('svg[data-icon="check"]'));
  assert.equal(byId('hl-batch-empty').classList.contains('hidden'), true);
  assert.equal(byId('hl-batch-active').classList.contains('hidden'), false);
  assert.equal(byId('hl-sel-count').textContent, '已选 1 台');
  env.row('h004').click();
  assert.equal(byId('hl-sel-count').textContent, '已选 2 台');

  // 收藏按钮：不触发选中、保存 uiPrefs、侧栏同步重绘
  const favBtn = env.row('h003').querySelector('[data-act="fav"]');
  favBtn.click();
  assert.equal(byId('hl-sel-count').textContent, '已选 2 台');
  const favPref = calls.saveUiPrefs.find((p) => p.favoriteHostIds?.includes('h003'));
  assert.ok(favPref);
  assert.equal(calls.renderHosts, 1);
  assert.equal(env.row('h003').querySelector('[data-act="fav"]').getAttribute('aria-pressed'), 'true');
  assert.equal(env.groupEl(STAR).querySelector('.hlg-n').textContent, '4');
  // 再点取消常用
  env.row('h003').querySelector('[data-act="fav"]').click();
  assert.equal(env.row('h003').querySelector('[data-act="fav"]').getAttribute('aria-pressed'), 'false');
  assert.equal(calls.saveUiPrefs.at(-1).favoriteHostIds.length, 3);

  // 编辑按钮：打开主机编辑弹窗且不改变选中
  env.row('h002').querySelector('[data-act="edit"]').click();
  assert.equal(calls.openHostModal.length, 1);
  assert.equal(calls.openHostModal[0].id, 'h002');
  assert.equal(byId('hl-sel-count').textContent, '已选 2 台');

  // 复制按钮：调用 IPC + toast + 刷新重绘，不改变选中
  env.row('h005').querySelector('[data-act="clone"]').click();
  await new Promise((r) => setImmediate(r));
  const cloneCall = calls.api.find((c) => c.channel === 'hosts:clone');
  assert.deepEqual(cloneCall.payload, { id: 'h005' });
  assert.equal(calls.toast.at(-1).msg, '已复制主机');
  assert.equal(calls.toast.at(-1).type, 'success');
  assert.equal(calls.refreshHosts, 1);
  assert.equal(byId('hl-count').textContent, '121 台');
  assert.equal(env.row('h005-copy') !== null, true);
  assert.equal(byId('hl-sel-count').textContent, '已选 2 台');

  // 单行删除：确认取消 → 不发 IPC
  env.control.confirmResult = false;
  env.row('h006').querySelector('[data-act="del"]').click();
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.confirm.length, 1);
  assert.equal(calls.confirm[0].opts.title, '删除主机');
  assert.equal(calls.confirm[0].opts.okText, '删除');
  assert.match(calls.confirm[0].msg, /确定删除主机「web-h006」吗/);
  assert.equal(calls.api.some((c) => c.channel === 'hosts:delete'), false);
  assert.equal(env.row('h006') !== null, true);

  // 单行删除：确认 → 删除并移除选中，刷新列表
  env.control.confirmResult = true;
  const beforeCount = state.hosts.length;
  env.row('h001').querySelector('[data-act="del"]').click();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  const delCall = calls.api.find((c) => c.channel === 'hosts:delete');
  assert.deepEqual(delCall.payload, { id: 'h001' });
  assert.equal(calls.toast.at(-1).msg, '已删除');
  assert.equal(state.hosts.length, beforeCount - 1);
  assert.equal(env.row('h001'), null);
  // 原本已选 h001+h004，删除 h001 后剩 h004
  assert.equal(byId('hl-sel-count').textContent, '已选 1 台');

  // 行点击在操作列不触发选中：点行内 hl-acts 空白区域
  const acts = env.row('h007').querySelector('.hl-acts');
  acts.click();
  assert.equal(env.row('h007').classList.contains('sel'), false);
  // 拖拽把手点击也不触发选中
  env.row('h007').querySelector('.hl-grip').click();
  assert.equal(env.row('h007').classList.contains('sel'), false);
});

test('host-library: 批量移动菜单（真实分组顺序/云厂商不列/移动与失败回滚/新建分组并移入）', async () => {
  const env = await setup();
  const { byId, state, calls } = env;
  await env.open();
  env.row('h001').click(); // 生产
  env.row('h002').click(); // 测试
  assert.equal(byId('hl-sel-count').textContent, '已选 2 台');

  const menu = env.menuButtons.get('hl-bulk-move');
  assert.ok(menu);
  assert.equal(menu.opts.label, '移动到分组');
  const items = menu.provider();
  assert.deepEqual(
    Array.from(items, (it) => (typeof it === 'string' ? it : it.label)),
    ['生产', '测试', '空组', DEFAULT_GROUP, '-', '新建分组并移入…'],
  );
  assert.ok(items.every((it) => typeof it === 'string' || it.label !== '阿里云'));

  // 移动到已有分组「测试」
  await items.find((it) => it.label === '测试').run();
  await new Promise((r) => setImmediate(r));
  const moveCall = calls.api.find((c) => c.channel === 'hosts:bulkUpdate');
  assert.deepEqual(moveCall.payload, { ids: ['h001', 'h002'], patch: { group: '测试' } });
  assert.equal(calls.toast.at(-1).msg, '已移动 2 台到「测试」');
  assert.equal(calls.toast.at(-1).type, 'success');
  assert.equal(state.hosts.find((h) => h.id === 'h001').group, '测试');
  assert.equal(calls.refreshHosts, 1);
  assert.equal(env.groupEl('测试').querySelector('.hlg-n').textContent, '41');
  assert.equal(env.groupEl('生产').querySelector('.hlg-n').textContent, '39');
  assert.equal(env.row('h001').querySelector('.hl-c-grp').textContent, '测试');

  // 移动失败：回滚选择集合、toast 错误
  env.handlerMap['hosts:bulkUpdate'] = async () => { throw new Error('写入失败'); };
  env.row('h001').click(); // 取消 h001 选中
  env.row('h002').click(); // 取消 h002 选中 → 0
  env.row('h004').click(); // 选 1 台（生产）
  const items2 = menu.provider();
  await items2.find((it) => it.label === '测试').run();
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.toast.at(-1).msg, '移动失败：写入失败');
  assert.equal(calls.toast.at(-1).type, 'error');
  assert.equal(state.hosts.find((h) => h.id === 'h004').group, '生产');
  assert.equal(byId('hl-sel-count').textContent, '已选 1 台');
  // 恢复 handler
  env.handlerMap['hosts:bulkUpdate'] = async (p) => {
    for (const id of p.ids) {
      const h = state.hosts.find((x) => x.id === id);
      if (h) Object.assign(h, p.patch);
    }
    return { updated: p.ids.length };
  };

  // 「新建分组并移入…」→ 原地输入 → 提交后移动并加入 customGroups
  await menu.provider().find((it) => it.label === '新建分组并移入…').run();
  let editor = byId('hl-groups').querySelector('.hl-group-edit input.hlg-input');
  assert.ok(editor);
  assert.equal(editor.value, '');
  editor.value = '堡垒机';
  editor.dispatchEvent(new env.window.Event('input', { bubbles: true }));
  editor.dispatchEvent(new env.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await new Promise((r) => setImmediate(r));
  assert.equal(state.hosts.find((h) => h.id === 'h004').group, '堡垒机');
  assert.equal(state.settings.ui.customGroups.includes('堡垒机'), true);
  const moveNew = calls.api.filter((c) => c.channel === 'hosts:bulkUpdate').at(-1);
  assert.deepEqual(moveNew.payload, { ids: ['h004'], patch: { group: '堡垒机' } });
  assert.equal(calls.toast.at(-1).msg, '已移动 1 台到「堡垒机」');
  editor = byId('hl-groups').querySelector('.hl-group-edit input.hlg-input');
  assert.equal(editor, null);
});

test('host-library: 分组原地新建/校验/重命名/删除确认与 ESC 分层', async () => {
  const env = await setup();
  const { byId, state, calls } = env;
  await env.open();

  // 新建分组：点击「新建分组」进入输入
  env.groupEl('__new__').click();
  let input = byId('hl-groups').querySelector('input.hlg-input');
  assert.ok(input);
  assert.equal(env.document.activeElement, input);

  const curInput = () => byId('hl-groups').querySelector('input.hlg-input');
  const submit = (val) => {
    input = curInput();
    input.value = val;
    input.dispatchEvent(new env.window.Event('input', { bubbles: true }));
    input.dispatchEvent(new env.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  };
  const errText = () => byId('hl-groups').querySelector('.hlg-err')?.textContent;

  submit('   ');
  assert.equal(errText(), '请输入分组名称');
  assert.equal(curInput().isConnected, true); // 编辑保持
  assert.equal(curInput().classList.contains('invalid'), true);
  submit('全部');
  assert.equal(errText(), '「全部」是保留名称');
  submit('生产');
  assert.equal(errText(), '已存在同名分组「生产」');
  submit('x'.repeat(41));
  assert.equal(errText(), '分组名称不能超过 40 个字符');
  // 重新输入立即撤掉错误
  input = curInput();
  input.value = '新';
  input.dispatchEvent(new env.window.Event('input', { bubbles: true }));
  assert.equal(errText(), undefined);
  assert.equal(input.classList.contains('invalid'), false);

  // Esc 编辑中：取消编辑返回 true
  const escHandler = [...env.escapeHandlers.values()][0];
  assert.equal(escHandler(), true);
  assert.equal(byId('hl-groups').querySelector('input.hlg-input'), null);

  // 新建合法分组
  env.groupEl('__new__').click();
  input = curInput();
  submit('  测试 2  ');
  assert.equal(state.settings.ui.customGroups.includes('测试 2'), true);
  assert.equal(env.groupEl('测试 2') !== null, true);
  assert.equal(calls.toast.at(-1).msg, '已创建分组「测试 2」,把主机拖到这里即可移入');
  assert.equal(env.groupEl('测试 2').classList.contains('just-added'), true);
  assert.equal(calls.renderHosts, 1);
  env.timers.run(1200);
  assert.equal(env.groupEl('测试 2').classList.contains('just-added'), false);

  // 失焦提交：非法 → 取消编辑并 toast 错误；空白 → 直接取消
  env.groupEl('__new__').click();
  input = byId('hl-groups').querySelector('input.hlg-input');
  input.value = '生产';
  input.dispatchEvent(new env.window.Event('input', { bubbles: true }));
  // 模拟真实失焦时输入框仍连接（不重绘时 blur 走定时器提交）
  input.dispatchEvent(new env.window.Event('blur'));
  env.timers.run();
  assert.equal(calls.toast.at(-1).msg, '已存在同名分组「生产」');
  assert.equal(calls.toast.at(-1).type, 'error');
  assert.equal(byId('hl-groups').querySelector('input.hlg-input'), null);

  // 重命名分组「生产」→「生产环境」
  env.groupEl('生产').click(); // 设为活动视图，验证改名后 activeGroup 跟随
  env.groupEl('生产').querySelector('[data-act="rename"]').click();
  input = curInput();
  assert.equal(input.value, '生产');
  assert.equal(env.document.activeElement, input);
  // 同名提交 = 取消
  input.dispatchEvent(new env.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  assert.equal(byId('hl-groups').querySelector('input.hlg-input'), null);
  assert.equal(calls.api.some((c) => c.channel === 'hosts:bulkUpdate'), false);

  env.groupEl('生产').querySelector('[data-act="rename"]').click();
  submit('生产环境');
  await new Promise((r) => setImmediate(r));
  const renameCall = calls.api.filter((c) => c.channel === 'hosts:bulkUpdate').at(-1);
  assert.equal(renameCall.payload.patch.group, '生产环境');
  assert.equal(renameCall.payload.ids.length, 40);
  assert.equal(state.settings.ui.customGroups.includes('生产环境'), true);
  assert.equal(state.settings.ui.customGroups.includes('生产'), false);
  assert.equal(state.hosts.filter((h) => h.group === '生产环境').length, 40);
  assert.equal(calls.toast.at(-1).msg, '已重命名为「生产环境」');
  assert.equal(env.groupEl('生产环境') !== null, true);
  // activeGroup 跟随改名（生产在重命名前是活动视图）
  assert.equal(env.groupEl('生产环境').classList.contains('on'), true);

  // 重命名失败：toast 错误并保留原名
  env.handlerMap['hosts:bulkUpdate'] = async () => { throw new Error('锁定'); };
  env.groupEl('测试').querySelector('[data-act="rename"]').click();
  submit('测试组');
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.toast.at(-1).msg, '重命名失败：锁定');
  assert.equal(state.settings.ui.customGroups.includes('测试'), true);
  env.handlerMap['hosts:bulkUpdate'] = async (p) => {
    for (const id of p.ids) {
      const h = state.hosts.find((x) => x.id === id);
      if (h) Object.assign(h, p.patch);
    }
    return { updated: p.ids.length };
  };

  // 删除非空分组：取消不发 IPC；确认后移出主机并清理 customGroups/groupOrder
  const delBtn = () => env.groupEl('测试').querySelector('[data-act="delete"]');
  env.control.confirmResult = false;
  delBtn().click();
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.confirm.at(-1).opts.title, '删除分组');
  assert.equal(calls.api.some((c) => c.channel === 'hosts:bulkUpdate' && c.payload.patch.group === ''), false);
  env.control.confirmResult = true;
  state.settings.ui.groupOrder = ['生产环境', '测试', '空组'];
  delBtn().click();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  const delCall = calls.api.filter((c) => c.channel === 'hosts:bulkUpdate').at(-1);
  assert.equal(delCall.payload.patch.group, '');
  assert.equal(delCall.payload.ids.length, 40);
  assert.equal(state.settings.ui.customGroups.includes('测试'), false);
  assert.deepEqual(state.settings.ui.groupOrder, ['生产环境', '空组']);
  assert.match(calls.toast.at(-1).msg, /已删除分组「测试」.*移出/);

  // 删除空分组「空组」：不弹确认、不发 IPC
  const confirmCount = calls.confirm.length;
  const updateCount = calls.api.filter((c) => c.channel === 'hosts:bulkUpdate').length;
  env.groupEl('空组').querySelector('[data-act="delete"]').click();
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.confirm.length, confirmCount);
  assert.equal(calls.api.filter((c) => c.channel === 'hosts:bulkUpdate').length, updateCount);
  assert.equal(state.settings.ui.customGroups.includes('空组'), false);
  assert.equal(calls.toast.at(-1).msg, '已删除空分组「空组」');

  // 分组右键菜单：两组分节、危险项置底
  env.groupEl('生产环境').dispatchEvent(new env.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  assert.equal(calls.ctxMenus.length, 1);
  assert.equal(calls.ctxMenus[0].opts.label, '分组');
  assert.equal(calls.ctxMenus[0].sections.length, 3);
  assert.equal(calls.ctxMenus[0].sections[0].label, '重命名分组…');
  assert.equal(calls.ctxMenus[0].sections[1], '-');
  assert.equal(calls.ctxMenus[0].sections[2].danger, true);
  assert.equal(calls.ctxMenus[0].sections[2].label, '删除分组');
});

