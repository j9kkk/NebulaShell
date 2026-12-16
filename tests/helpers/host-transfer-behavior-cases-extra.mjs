import test from 'node:test';
import assert from 'node:assert/strict';
import * as H from './host-transfer-behavior-env.mjs';
const { CORE, HOSTS, ICONS, SCROLL_FADE, clone, esc, appendEl, buildDom, fakeTimers, makeRow, sampleInspect, makeEnv, flush, click, change, input } = H;

test('transfer: 预检失败错误块与重新校验入口', async () => {
  let failed = true;
  const env = await makeEnv({
    handlers: {
      'hosts:importInspect': async () => {
        if (failed) throw new Error('文件格式损坏');
        return sampleInspect({ path: '/tmp/fixed.json' });
      },
    },
  });
  const { mod, byId, window, calls, timers, document } = env;
  mod.setupTransfer();
  mod.openImportDialog();
  timers.run();
  click(window, byId('io-import-pick'));
  await flush();
  timers.run();
  assert.equal(byId('io-steps').children[0].classList.contains('on'), true);
  assert.equal(byId('io-import-error').classList.contains('hidden'), false);
  assert.equal(byId('io-import-error-t').textContent, '文件格式损坏');
  assert.equal(byId('io-import-path-input').classList.contains('invalid'), true);
  assert.equal(byId('io-import-pick').disabled, false);
  assert.equal(byId('io-import-pass-row').classList.contains('hidden'), true);
  assert.equal(byId('io-import-recheck').classList.contains('hidden'), true); // 无路径可重校
  assert.equal(document.activeElement, byId('io-import-pick'));

  // 用户取消文件框（res=null）→ 停留在步骤 1，无错误
  env.handlerMap['hosts:importInspect'] = async () => null;
  click(window, byId('io-import-pick'));
  await flush();
  assert.equal(byId('io-import-error').classList.contains('hidden'), true);
  assert.equal(byId('io-steps').children[0].classList.contains('on'), true);
  assert.equal(byId('io-import-pick').textContent, '选择文件');
});

test('transfer: 写入时文件被改回步骤 1 并可由重新校验恢复预览', async () => {
  let applyFails = true;
  const env = await makeEnv({
    handlers: {
      'hosts:importInspect': async (p) => sampleInspect({ path: p.path || '/tmp/backup.json', digest: p.passphrase ? 'sha256:new' : 'sha256:abc' }),
      'hosts:importApply': async () => {
        if (applyFails) throw new Error('E_FILE_CHANGED: 文件在校验后被修改，请重新校验');
        return { result: { backup: '/b.bak', rows: [{ key: 'a1', name: 'web-01', result: 'written' }] } };
      },
    },
  });
  const { mod, byId, window, calls, timers } = env;
  mod.setupTransfer();
  mod.openImportDialog();
  timers.run();
  click(window, byId('io-import-pick'));
  await flush();
  timers.run();
  click(window, byId('io-issuebox-partial-row'));
  click(window, byId('io-import-ok'));
  await flush();
  timers.run();

  assert.equal(byId('io-steps').children[0].classList.contains('on'), true);
  assert.equal(byId('io-import-preview').classList.contains('hidden'), true);
  assert.equal(byId('io-import-error').classList.contains('hidden'), false);
  assert.equal(byId('io-import-error-t').textContent, '文件在校验后被修改，请重新校验');
  assert.equal(byId('io-import-path-input').value, '/tmp/backup.json');
  assert.equal(byId('io-import-recheck').classList.contains('hidden'), false);
  assert.equal(byId('io-import-ok').disabled, true);
  assert.equal(calls.refreshHosts, 0);

  // 重新校验：沿用保留路径而非重新弹文件框
  applyFails = false;
  env.handlerMap['hosts:importInspect'] = async (p) => sampleInspect({ path: p.path, digest: 'sha256:new' });
  click(window, byId('io-import-recheck'));
  await flush();
  timers.run();
  const lastInspect = calls.api.filter((c) => c.channel === 'hosts:importInspect').at(-1);
  assert.equal(lastInspect.payload.path, '/tmp/backup.json');
  assert.equal(byId('io-steps').children[1].classList.contains('on'), true);
  assert.equal(byId('io-import-preview').classList.contains('hidden'), false);
  assert.equal(byId('io-import-error').classList.contains('hidden'), true);

  click(window, byId('io-issuebox-partial-row'));
  click(window, byId('io-import-ok'));
  await flush();
  timers.run();
  const lastApply = calls.api.filter((c) => c.channel === 'hosts:importApply').at(-1);
  assert.equal(lastApply.payload.digest, 'sha256:new');
  assert.equal(byId('io-done-title').textContent, '已导入 1 台主机');
  assert.equal(calls.refreshHosts, 1);
});

test('transfer: 写入失败结果态横幅、返回预览与关闭按钮矩阵', async () => {
  const env = await makeEnv({
    handlers: {
      'hosts:importInspect': async () => sampleInspect(),
      'hosts:importApply': async () => { throw new Error('磁盘已满'); },
    },
  });
  const { mod, byId, window, calls, timers } = env;
  mod.setupTransfer();
  mod.openImportDialog();
  timers.run();
  click(window, byId('io-import-pick'));
  await flush();
  timers.run();
  click(window, byId('io-issuebox-partial-row'));
  click(window, byId('io-import-ok'));
  await flush();
  timers.run();

  assert.equal(byId('io-steps').children[2].classList.contains('on'), true);
  assert.equal(byId('io-import-done').classList.contains('hidden'), false);
  assert.equal(byId('io-done-banner').classList.contains('bad'), true);
  assert.equal(byId('io-done-title').textContent, '导入失败');
  assert.equal(byId('io-done-sub').textContent, '本次没有写入任何主机,主机库与导入前完全一致(磁盘已满)');
  assert.equal(byId('io-done-stats').innerHTML, '');
  assert.equal(byId('io-done-rows').classList.contains('hidden'), true);
  assert.equal(byId('io-done-backup').classList.contains('hidden'), true);
  assert.equal(byId('io-import-ok').textContent, '返回预览');
  assert.equal(byId('io-import-ok').disabled, false);
  assert.equal(byId('io-import-ok').title, '写入没有发生,回到预览可以重试');
  assert.equal(byId('io-import-cancel').textContent, '关闭');
  assert.equal(byId('io-import-cancel').classList.contains('hidden'), false);
  assert.equal(byId('io-import-copy').classList.contains('hidden'), true);
  assert.equal(byId('io-import-reveal').classList.contains('hidden'), true);
  assert.equal(calls.refreshHosts, 0);

  // 返回预览：不重新预检，回到步骤 2 并恢复冲突/问题行状态
  const inspectCount = calls.api.filter((c) => c.channel === 'hosts:importInspect').length;
  click(window, byId('io-import-ok'));
  assert.equal(calls.api.filter((c) => c.channel === 'hosts:importInspect').length, inspectCount);
  assert.equal(byId('io-steps').children[1].classList.contains('on'), true);
  assert.equal(byId('io-import-preview').classList.contains('hidden'), false);
  assert.equal(byId('io-import-done').classList.contains('hidden'), true);
  assert.match(byId('io-import-ok').textContent, /只导有效行（2 台）/);
});

test('transfer: 来源切换清空状态、第三方配置提示折叠与多文件预览', async () => {
  const warnings = ['Host *.example 通配符被跳过', '跳板机 j1 缺失', 'Xshell 凭据需补填', '编码为 UTF-16', '另一条提示'];
  const env = await makeEnv({
    handlers: {
      'hosts:importInspect': async () =>
        sampleInspect({
          path: '/tmp/a.conf',
          paths: ['/tmp/a.conf', '/tmp/b.xsh'],
          warnings,
        }),
      'hosts:importApply': async () => ({ result: { backup: '/b.bak', rows: [] } }),
    },
  });
  const { mod, byId, window, calls, timers } = env;
  mod.setupTransfer();
  mod.openImportDialog();
  timers.run();

  // 切到"任意 OpenSSH/Xshell 文件":按钮文案与说明变化
  const sourceBtns = byId('io-import-source').querySelectorAll('.io-source-opt');
  click(window, sourceBtns.find((b) => b.dataset.source === 'file'));
  assert.equal(byId('io-import-source').querySelector('[data-source="file"]').classList.contains('on'), true);
  assert.equal(byId('io-import-source').querySelector('[data-source="json"]').classList.contains('on'), false);
  assert.match(byId('io-import-formats').textContent, /Xshell \.xsh/);
  click(window, sourceBtns.find((b) => b.dataset.source === 'ssh_config'));
  assert.equal(byId('io-import-pick').textContent, '读取本机配置');

  // 读取本机配置（python 无文件框）→ 多文件 + 提示列表 > 4 条折叠
  click(window, byId('io-import-pick'));
  await flush();
  timers.run();
  const inspect = calls.api.filter((c) => c.channel === 'hosts:importInspect').at(-1);
  assert.equal(inspect.payload.source, 'ssh_config');
  assert.equal(inspect.payload.path, '');
  assert.equal(byId('io-import-path-input').value, '2 个文件 · /tmp/a.conf 等');
  assert.equal(byId('io-import-warnings').classList.contains('hidden'), false);
  assert.equal(byId('io-warnbox-title').textContent, '5 条导入提示');
  assert.equal(byId('io-warnbox-list').children.length, 4);
  assert.equal(byId('io-warnbox-more').classList.contains('hidden'), false);
  assert.equal(byId('io-warnbox-more').textContent, '查看全部 5 条');
  click(window, byId('io-warnbox-more'));
  assert.equal(byId('io-warnbox-list').children.length, 5);
  assert.equal(byId('io-warnbox-more').textContent, '收起提示');

  // 多文件应用回传 paths
  click(window, byId('io-issuebox-partial-row'));
  click(window, byId('io-import-ok'));
  await flush();
  timers.run();
  const apply = calls.api.filter((c) => c.channel === 'hosts:importApply').at(-1);
  assert.deepEqual(apply.payload.paths, ['/tmp/a.conf', '/tmp/b.xsh']);
  assert.equal(apply.payload.path, '/tmp/a.conf');

  // 切回 json 来源清掉路径/预览/结果，回到步骤 1
  click(window, byId('io-import-source').querySelector('[data-source="json"]'));
  assert.equal(byId('io-steps').children[0].classList.contains('on'), true);
  assert.equal(byId('io-import-preview').classList.contains('hidden'), true);
  assert.equal(byId('io-import-path-input').value, '');
  assert.equal(byId('io-import-error').classList.contains('hidden'), true);
  assert.equal(byId('io-import-pick').textContent, '选择文件');
  assert.equal(byId('io-import-warnings').classList.contains('hidden'), true);
  assert.equal(byId('io-import-ok').disabled, true);
});
