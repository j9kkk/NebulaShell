import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/host-transfer-behavior-cases-extra.mjs';
import * as H from './helpers/host-transfer-behavior-env.mjs';
const { CORE, HOSTS, ICONS, SCROLL_FADE, clone, esc, appendEl, buildDom, fakeTimers, makeRow, sampleInspect, makeEnv, flush, click, change, input } = H;

test('transfer: normalizeExportPath 目录/缺扩展名/非 json 后缀规范化', async () => {
  const env = await makeEnv();
  const { mod } = env;
  const dateRe = /^nebulashell-hosts-\d{4}-\d{2}-\d{2}\.json$/;
  assert.match(mod.normalizeExportPath(''), new RegExp('^~/Downloads/' + dateRe.source.slice(1)));
  assert.match(mod.normalizeExportPath('/tmp/out/'), new RegExp('^/tmp/out/' + dateRe.source.slice(1)));
  assert.match(mod.normalizeExportPath('/tmp/out'), new RegExp('^/tmp/out/' + dateRe.source.slice(1)));
  assert.equal(mod.normalizeExportPath('/tmp/a.txt'), '/tmp/a.json');
  assert.equal(mod.normalizeExportPath('/tmp/a.json'), '/tmp/a.json');
  assert.equal(mod.normalizeExportPath(' /tmp/keep.JSON '), '/tmp/keep.JSON');
});

test('transfer: 导出范围、跳板闭包计数与范围切换', async () => {
  const env = await makeEnv();
  const { mod, byId, window, flush: _ } = env;
  mod.setupTransfer();

  mod.openExportDialog({ scope: 'ids', ids: ['h1', 'h3'], filteredIds: ['h1', 'h2'] });
  await flush();

  const sel = byId('io-export-scope');
  assert.match(sel.innerHTML, /<option value="all">全部 4 台<\/option>/);
  assert.match(sel.innerHTML, /<option value="filtered">当前筛选 2 台<\/option>/);
  assert.match(sel.innerHTML, /<option value="selected">已选 2 台<\/option>/);
  assert.equal(sel.value, 'selected');
  assert.equal(byId('io-export-count').textContent, '3 台');
  assert.equal(byId('io-export-extra').textContent, '附带 1 台跳板机');
  assert.equal(byId('io-export-dir').textContent, '~/Downloads');
  assert.match(byId('io-export-name').value, /^nebulashell-hosts-\d{4}-\d{2}-\d{2}\.json$/);
  assert.equal(byId('io-export-ok').disabled, false);
  assert.equal(byId('io-export-hint').textContent, '不含密码与密钥路径');
  assert.deepEqual(env.calls.modalOpens, ['#modal-export']);
  const pathsCall = env.calls.api.find((c) => c.channel === 'app:paths');
  assert.ok(pathsCall);
  assert.equal(byId('io-export-dir').textContent, '~/Downloads');

  const pathBefore = byId('io-export-name').value;
  change(window, sel, 'filtered');
  assert.equal(byId('io-export-count').textContent, '2 台');
  assert.equal(byId('io-export-extra').textContent, '不含跳板机');
  // 切范围不应改写用户可见的导出文件名
  assert.equal(byId('io-export-name').value, pathBefore);

  change(window, sel, 'all');
  assert.equal(byId('io-export-count').textContent, '4 台');

  // 0 台可导
  env.state.hosts = [];
  mod.openExportDialog({ scope: 'ids', ids: [], filteredIds: [] });
  await flush();
  assert.equal(byId('io-export-ok').disabled, true);
  assert.equal(byId('io-export-count').textContent, '0 台');
  assert.equal(byId('io-export-hint').textContent, '没有可导出的主机');
  assert.equal(byId('io-export-hint').classList.contains('bad'), true);
  assert.doesNotMatch(sel.innerHTML, /value="filtered"/);
  assert.doesNotMatch(sel.innerHTML, /value="selected"/);
});

test('transfer: 导出加密口令校验、结果摘要与 reveal 动作', async () => {
  const env = await makeEnv({
    handlers: {
      'hosts:exportFile': async () => ({
        count: 4,
        path: '/picked/dir/custom.json',
        includedJumps: 1,
        passwordsIncluded: true,
        keyPathsIncluded: false,
      }),
    },
  });
  const { mod, byId, window, calls, document } = env;
  mod.setupTransfer();
  mod.openExportDialog({ scope: 'all' });
  await flush();
  const { timers } = env;
  timers.run(); // 30ms focus 定时器

  const withPass = byId('io-export-with-pass');
  const usePass = byId('io-export-use-pass');
  assert.equal(usePass.disabled, true);
  assert.equal(byId('io-export-pass-note').textContent, '没有可加密的内容');
  assert.equal(byId('io-export-hint').textContent, '不含密码与密钥路径');

  change(window, withPass, undefined, true);
  assert.equal(usePass.disabled, false);
  assert.equal(byId('io-export-pass-note').textContent, '关: 内置密钥保护,等同明文');
  assert.equal(byId('io-export-pass-note').classList.contains('warn'), true);
  assert.equal(byId('io-export-hint').textContent, '含 4 台密码,未加密');
  assert.equal(byId('io-export-hint').classList.contains('warn'), true);
  assert.equal(byId('io-export-ok').disabled, false);

  change(window, usePass, undefined, true);
  assert.equal(byId('io-export-pass-row').classList.contains('hidden'), false);
  assert.equal(byId('io-export-pass2-row').classList.contains('hidden'), false);
  assert.equal(byId('io-export-pass-note').textContent, '口令只用来加密这个文件,不保存');
  assert.equal(byId('io-export-hint').textContent, '请输入文件口令(至少 8 位)');
  assert.equal(byId('io-export-ok').disabled, true);

  input(window, byId('io-export-pass-input'), '123');
  assert.equal(byId('io-export-hint').textContent, '文件口令至少 8 位,当前 3 位');
  assert.equal(byId('io-export-hint').classList.contains('bad'), true);
  assert.equal(byId('io-export-pass-input').classList.contains('invalid'), true);
  assert.equal(byId('io-export-pass-input').getAttribute('aria-invalid'), 'true');
  assert.equal(byId('io-export-ok').disabled, true);

  input(window, byId('io-export-pass-input'), 'abcdefgh');
  input(window, byId('io-export-pass2'), '123');
  assert.equal(byId('io-export-hint').textContent, '两次输入的文件口令不一致');
  assert.equal(byId('io-export-pass2').classList.contains('invalid'), true);
  assert.equal(byId('io-export-ok').disabled, true);

  input(window, byId('io-export-pass2'), 'abcdefgh');
  assert.equal(byId('io-export-hint').textContent, '含 4 台密码,已加密');
  assert.equal(byId('io-export-hint').classList.contains('bad'), false);
  assert.equal(byId('io-export-ok').disabled, false);
  assert.equal(byId('btn-reveal-export-pass').classList.contains('hidden'), false);

  // 显示/隐藏口令
  click(window, byId('btn-reveal-export-pass'));
  assert.equal(byId('io-export-pass-input').type, 'text');
  assert.equal(byId('btn-reveal-export-pass').title, '隐藏口令');
  assert.match(byId('btn-reveal-export-pass').innerHTML, /data-icon="eye"/);
  click(window, byId('btn-reveal-export-pass'));
  assert.equal(byId('io-export-pass-input').type, 'password');
  assert.match(byId('btn-reveal-export-pass').innerHTML, /data-icon="eyeOff"/);

  // 导出执行
  click(window, byId('io-export-ok'));
  // 同步进入 busy 态
  assert.equal(byId('io-export-ok').textContent, '导出中…');
  assert.equal(byId('io-export-ok').disabled, true);
  await flush();

  const expCall = calls.api.find((c) => c.channel === 'hosts:exportFile');
  assert.ok(expCall);
  assert.deepEqual(expCall.payload.scope, { mode: 'all' });
  assert.equal(expCall.payload.dir, '/home/joker/Downloads');
  assert.match(expCall.payload.filename, /^nebulashell-hosts-\d{4}-\d{2}-\d{2}\.json$/);
  assert.equal(expCall.payload.passphrase, 'abcdefgh');
  assert.equal(expCall.payload.withPasswords, true);
  assert.equal(expCall.payload.withKeyPaths, false);

  assert.equal(byId('io-export-config').classList.contains('hidden'), true);
  assert.equal(byId('io-export-done').classList.contains('hidden'), false);
  assert.equal(byId('io-export-done-title').textContent, '已导出 4 台 · 含 1 台跳板机 · 含密码(已加密)');
  assert.equal(byId('io-export-done-sub').textContent, '密码已用文件口令加密,导入时需要口令');
  assert.match(byId('io-export-done-path').innerHTML, /<b>custom\.json<\/b>/);
  assert.match(byId('io-export-done-path').innerHTML, /picked\/dir\//);
  assert.equal(byId('io-export-ok').textContent, '完成');
  assert.equal(byId('io-export-ok').disabled, false);
  assert.equal(byId('io-export-reveal').classList.contains('hidden'), false);
  assert.equal(byId('io-export-cancel').classList.contains('hidden'), true);

  const t = calls.toast.at(-1);
  assert.equal(t.msg, '已导出 4 台 · 含 1 台跳板机 · 含密码(已加密)');
  assert.equal(t.type, 'ok');
  assert.equal(t.opts.action.label, '在文件夹中显示');
  await t.opts.action.run();
  const reveal = calls.api.find((c) => c.channel === 'local:reveal');
  assert.deepEqual(reveal.payload, { path: '/picked/dir/custom.json' });

  // 完成后点主按钮关闭，不重复导出
  const expCount = calls.api.filter((c) => c.channel === 'hosts:exportFile').length;
  click(window, byId('io-export-ok'));
  assert.deepEqual(calls.modalCloses, ['#modal-export']);
  assert.equal(calls.api.filter((c) => c.channel === 'hosts:exportFile').length, expCount);
  assert.equal(document.querySelector('#modal-export').classList.contains('hidden'), true);
});

test('transfer: 默认纯结构导出 payload 与失败/取消路径', async () => {
  const env = await makeEnv({
    handlers: {
      'hosts:exportFile': async (p) => {
        throw new Error('磁盘已满');
      },
    },
  });
  const { mod, byId, window, calls } = env;
  mod.setupTransfer();
  mod.openExportDialog({ scope: 'ids', ids: ['h1'], filteredIds: ['h1', 'h2'] });
  await flush();

  // 文件名输入变化即时反映到 ex.path，blur 规范化为 .json
  const nameInput = byId('io-export-name');
  input(window, nameInput, 'my-hosts.txt');
  nameInput.dispatchEvent(new window.Event('blur', { bubbles: true }));
  assert.equal(nameInput.value, 'my-hosts.json');

  click(window, byId('io-export-ok'));
  await flush();
  const expCall = calls.api.find((c) => c.channel === 'hosts:exportFile');
  assert.deepEqual(expCall.payload, {
    scope: { mode: 'ids', ids: ['h1'] },
    dir: '/home/joker/Downloads',
    filename: 'my-hosts.json',
    withPasswords: false,
    withKeyPaths: false,
  });
  assert.equal('passphrase' in expCall.payload, false);
  assert.equal(byId('io-export-hint').textContent, '磁盘已满');
  assert.equal(byId('io-export-hint').classList.contains('bad'), true);
  assert.equal(byId('io-export-ok').disabled, false);
  assert.equal(byId('io-export-ok').textContent, '导出');
  assert.equal(byId('io-export-done').classList.contains('hidden'), true);
  assert.equal(byId('io-export-config').classList.contains('hidden'), false);
  assert.equal(calls.toast.length, 0);
});

test('transfer: 导入向导 文件选择→预览/目标分组/问题行→冲突策略与逐行覆盖→执行汇总', async () => {
  const inspectRes = sampleInspect();
  let applyPayload = null;
  const env = await makeEnv({
    handlers: {
      'hosts:importInspect': async () => inspectRes,
      'hosts:importApply': async (p) => {
        applyPayload = p;
        return {
          result: {
            backup: '/home/joker/.config/nebulashell/backups/hosts-2026.json.bak',
            rows: [
              { key: 'a1', name: 'web-01', result: 'written' },
              { key: 'c1', name: 'db-01', result: 'overwritten' },
              { key: 'k1', name: 'cache-01', result: 'filled', warnings: ['私钥写入失败: EACCES'] },
              { key: 'c2', name: 'app-02', result: 'skipped' },
            ],
          },
        };
      },
    },
  });
  const { mod, byId, window, calls, document, timers } = env;
  mod.setupTransfer();
  assert.equal(calls.observeScrollFade.length, 1);
  mod.openImportDialog();
  timers.run();

  // 步骤 1 初始
  assert.equal(byId('io-steps').children[0].classList.contains('on'), true);
  assert.equal(byId('io-import-drop').classList.contains('hidden'), false);
  assert.equal(byId('io-import-pass-row').classList.contains('hidden'), true);
  assert.equal(byId('io-import-preview').classList.contains('hidden'), true);
  assert.equal(byId('io-import-ok').disabled, true);
  assert.equal(byId('io-import-ok').textContent, '导入 0 台');
  assert.equal(byId('io-import-source').querySelector('.io-source-opt[data-source="json"]').classList.contains('on'), true);
  assert.match(byId('io-import-formats').textContent, /支持 \.json 完整备份/);

  // 点击选择文件 → 后端预检 → 进入步骤 2
  click(window, byId('io-import-pick'));
  assert.equal(byId('io-import-pick').textContent, '正在读取…');
  await flush();
  timers.run();

  const inspectCall = calls.api.find((c) => c.channel === 'hosts:importInspect');
  assert.deepEqual(inspectCall.payload, {
    path: '',
    passphrase: '',
    source: '',
    multi: false,
  });
  assert.equal(byId('io-steps').children[0].classList.contains('done'), true);
  assert.equal(byId('io-steps').children[1].classList.contains('on'), true);
  assert.equal(byId('io-import-preview').classList.contains('hidden'), false);
  assert.equal(byId('io-import-drop').classList.contains('hidden'), true);
  assert.equal(byId('io-import-path-input').value, '/tmp/backup.json');
  assert.equal(byId('io-import-formats').textContent, '支持 .json 完整备份(含凭据)');

  // 摘要 + 列表内容（分组列显示目标分组）
  const summaryHtml = byId('io-import-summary').innerHTML;
  assert.match(summaryHtml, /共 <b>6<\/b> 台/);
  assert.match(summaryHtml, /将导入 <b>2<\/b> 台/);
  assert.match(summaryHtml, /2 行有问题/);
  assert.match(summaryHtml, /新增 <b>1<\/b>/);
  assert.match(summaryHtml, /补凭据 <b>1<\/b>/);
  assert.match(summaryHtml, /冲突 <b>2<\/b>/);
  assert.match(summaryHtml, /一致 <b>1<\/b>/);

  const rowsHtml = () => byId('io-import-rows').innerHTML;
  // 冲突行排在最前，diff 只显示前两项 + 省略号；组列输出分组
  const html1 = rowsHtml();
  assert.ok(html1.indexOf('app-02') < html1.indexOf('web-01') || html1.indexOf('db-01') < html1.indexOf('web-01'));
  assert.match(html1, /class="io-r-group">生产<\/span>/);
  assert.match(html1, /class="io-r-group">测试<\/span>/);
  assert.match(html1, /class="io-r-group">—<\/span>/);
  assert.match(html1, /密码不同 · 端口 22→2222 …/);
  assert.match(html1, /class="io-mini-sel" data-key="c1"/);
  assert.match(html1, /<option value="skip" selected>跳过<\/option>/);
  assert.match(html1, /data-key="b1" data-disabled="true"/);
  assert.match(html1, /host：主机名为空/);
  assert.equal(byId('io-import-more').classList.contains('hidden'), true);

  // 问题行默认整份拒绝
  assert.equal(byId('io-import-errorbox').classList.contains('hidden'), false);
  assert.equal(byId('io-issuebox-title').textContent, '2 行无法导入');
  const issueHtml = byId('io-issuebox-list').innerHTML;
  assert.match(issueHtml, /第 42 行/);
  assert.match(issueHtml, /bad-host/);
  assert.match(issueHtml, /host：主机名为空/);
  assert.match(issueHtml, /第 43 行/);
  assert.equal(byId('io-issuebox-partial-note').textContent, '不勾选则整份文件都不导入');
  assert.equal(byId('io-import-ok').textContent, '先处理问题行');
  assert.equal(byId('io-import-ok').disabled, true);
  assert.match(byId('io-import-hint').textContent, /有 2 行无法导入/);
  assert.equal(byId('io-import-selectall').getAttribute('aria-checked'), 'true');
  assert.equal(byId('io-import-conflicts').classList.contains('hidden'), false);
  assert.equal(byId('io-conflict-count').textContent, '2 台与本地配置不同');
  assert.equal(byId('io-import-overwrite-scope').classList.contains('hidden'), true);

  // 全局冲突策略切「覆盖」
  click(window, byId('io-import-decisions').querySelector('.io-seg[data-decision="overwrite"]'));
  assert.equal(byId('io-import-overwrite-scope').classList.contains('hidden'), false);
  assert.match(summaryHtmlOf(), /将导入 <b>4<\/b> 台/);
  assert.match(rowsHtml(), /<option value="overwrite" selected>覆盖<\/option>/);
  assert.equal(byId('io-import-ok').textContent, '先处理问题行');

  // 逐行改 c2 为跳过（全局策略覆盖单行）
  const c2Sel = byId('io-import-rows').querySelector('.io-mini-sel[data-key="c2"]');
  c2Sel.value = 'skip';
  c2Sel.dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.match(byId('io-import-summary').innerHTML, /将导入 <b>3<\/b> 台/);
  assert.match(rowsHtml(), /data-key="c2"[^>]*>\s*<option value="skip" selected>跳过<\/option>/);

  // 表头全选/全不选只影响可勾选行
  const selAll = byId('io-import-selectall');
  click(window, selAll);
  assert.equal(selAll.getAttribute('aria-checked'), 'false');
  assert.equal(byId('io-import-ok').disabled, true);
  click(window, selAll);
  assert.equal(selAll.getAttribute('aria-checked'), 'true');
  assert.equal(byId('io-import-ok').disabled, true); // 仍被问题行拦住

  // 勾选「只导有效行」后放行
  click(window, byId('io-issuebox-partial-row'));
  assert.equal(byId('io-issuebox-partial').classList.contains('on'), true);
  assert.equal(byId('io-issuebox-partial').getAttribute('aria-checked'), 'true');
  assert.equal(byId('io-issuebox-partial-note').textContent, '将跳过这 2 行,导入其余 3 台');
  assert.equal(byId('io-import-ok').textContent, '只导有效行（3 台）');
  assert.equal(byId('io-import-ok').disabled, false);
  assert.match(byId('io-import-hint').textContent, /将跳过 2 行问题数据,只导入有效行/);

  // 执行导入
  click(window, byId('io-import-ok'));
  assert.equal(byId('io-import-ok').textContent, '导入中…');
  assert.equal(byId('io-import-ok').disabled, true);
  assert.equal(byId('io-import-progress').classList.contains('hidden'), false);
  await flush();
  timers.run();

  assert.ok(applyPayload);
  assert.equal(applyPayload.path, '/tmp/backup.json');
  assert.equal(applyPayload.paths, undefined);
  assert.equal(applyPayload.passphrase, '');
  assert.equal(applyPayload.digest, 'sha256:abc');
  assert.equal(applyPayload.allowPartial, true);
  assert.deepEqual(applyPayload.decisions, { c1: 'overwrite', c2: 'skip' });

  assert.equal(byId('io-steps').children[2].classList.contains('on'), true);
  assert.equal(byId('io-import-done').classList.contains('hidden'), false);
  assert.equal(byId('io-import-preview').classList.contains('hidden'), true);
  assert.equal(byId('io-done-banner').classList.contains('bad'), false);
  assert.equal(byId('io-done-title').textContent, '已导入 3 台主机');
  assert.match(byId('io-done-sub').textContent, /1 个私钥写入失败/);
  const statsHtml = byId('io-done-stats').innerHTML;
  assert.match(statsHtml, /新增<\/span><span class="io-stat-v">1<\/span>/);
  assert.match(statsHtml, /覆盖<\/span><span class="io-stat-v">1<\/span>/);
  assert.match(statsHtml, /补凭据<\/span><span class="io-stat-v">1<\/span>/);
  const doneRowsHtml = byId('io-done-rows').innerHTML;
  assert.match(doneRowsHtml, /私钥写入失败: EACCES/);
  assert.match(doneRowsHtml, /io-r-note is-warn/);
  assert.match(doneRowsHtml, /跳过/);
  assert.equal(byId('io-done-backup').classList.contains('hidden'), false);
  assert.match(byId('io-done-backup-path').innerHTML, /<b>hosts-2026\.json\.bak<\/b>/);
  assert.equal(byId('io-import-cancel').classList.contains('hidden'), true);
  assert.equal(byId('io-import-copy').classList.contains('hidden'), false);
  assert.equal(byId('io-import-reveal').classList.contains('hidden'), false);
  assert.equal(byId('io-import-ok').textContent, '完成');
  assert.equal(byId('io-import-ok').disabled, false);
  assert.equal(calls.refreshHosts, 1);
  assert.equal(calls.toast.length, 0);

  // 复制报告含行级告警
  click(window, byId('io-import-copy'));
  await flush();
  const report = calls.copyText.at(-1);
  assert.match(report, /^NebulaShell 主机导入报告/);
  assert.match(report, /文件: backup\.json/);
  assert.match(report, /结果: 新增 1 · 覆盖 1 · 补凭据 1 · 跳过 1 · 未改动 0/);
  assert.match(report, /cache-01 — 补凭据（私钥写入失败: EACCES）/);
  assert.equal(calls.toast.at(-1).msg, '导入报告已复制');

  click(window, byId('io-import-reveal'));
  const reveal = calls.api.find((c) => c.channel === 'local:reveal');
  assert.deepEqual(reveal.payload, { path: '/home/joker/.config/nebulashell/backups/hosts-2026.json.bak' });

  click(window, byId('io-import-ok'));
  assert.ok(calls.modalCloses.includes('#modal-import'));
  assert.equal(document.querySelector('#modal-import').classList.contains('hidden'), true);

  function summaryHtmlOf() {
    return byId('io-import-summary').innerHTML;
  }
});

test('transfer: 加密导入口令行、防抖校验、口令错误与回车重试', async () => {
  let mode = 'needPass';
  const env = await makeEnv({
    handlers: {
      'hosts:importInspect': async (p) => {
        if (!p.passphrase) {
          return { needsPassphrase: true, path: '/tmp/locked.nem', file: { name: 'locked.nem', encryption: 'passphrase' } };
        }
        if (p.passphrase !== 's3cret-pass') throw new Error('口令不正确');
        return sampleInspect({ path: '/tmp/locked.nem', file: { name: 'locked.nem', encryption: 'passphrase' } });
      },
      'hosts:importApply': async () => ({
        result: { backup: '/backups/b.json', rows: [{ key: 'a1', name: 'web-01', result: 'written' }] },
      }),
    },
  });
  const { mod, byId, window, calls, timers, document } = env;
  mod.setupTransfer();
  mod.openImportDialog();
  timers.run();

  click(window, byId('io-import-pick'));
  await flush();
  assert.equal(byId('io-steps').children[0].classList.contains('on'), true);
  assert.equal(byId('io-import-pass-row').classList.contains('hidden'), false);
  assert.equal(byId('io-import-path-input').value, '/tmp/locked.nem');
  assert.equal(byId('io-import-pass-input').classList.contains('invalid'), true);
  assert.equal(byId('io-import-pass-input').getAttribute('aria-invalid'), 'true');
  assert.equal(byId('io-import-hint').textContent, '该文件用口令加密,请输入文件口令');
  assert.equal(byId('io-import-ok').disabled, true);
  assert.equal(document.activeElement, byId('io-import-pass-input'));

  // 输入口令 → 450ms 防抖后自动预检
  const passInput = byId('io-import-pass-input');
  input(window, passInput, 'wrong');
  assert.equal(byId('btn-reveal-import-pass').classList.contains('hidden'), false);
  const beforeDebounce = calls.api.filter((c) => c.channel === 'hosts:importInspect').length;
  await flush();
  assert.equal(calls.api.filter((c) => c.channel === 'hosts:importInspect').length, beforeDebounce);
  timers.run(450);
  await flush();
  const afterDebounce = calls.api.filter((c) => c.channel === 'hosts:importInspect');
  assert.equal(afterDebounce.length, beforeDebounce + 1);
  assert.equal(afterDebounce.at(-1).payload.passphrase, 'wrong');
  assert.equal(afterDebounce.at(-1).payload.path, '/tmp/locked.nem');

  // 口令错误：回步骤 1，错误块展示，口令行保持可见
  assert.equal(byId('io-steps').children[0].classList.contains('on'), true);
  assert.equal(byId('io-import-error').classList.contains('hidden'), false);
  assert.equal(byId('io-import-error-t').textContent, '口令不正确');
  assert.equal(byId('io-import-pass-row').classList.contains('hidden'), false);
  assert.equal(byId('io-import-recheck').classList.contains('hidden'), false);
  assert.equal(byId('io-import-pass-input').classList.contains('invalid'), true);

  // 改口令并回车：立即预检（不等防抖）
  input(window, passInput, 's3cret-pass');
  passInput.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await flush();
  timers.run();
  const inspectCalls = calls.api.filter((c) => c.channel === 'hosts:importInspect');
  assert.equal(inspectCalls.at(-1).payload.passphrase, 's3cret-pass');
  assert.equal(byId('io-steps').children[1].classList.contains('on'), true);
  assert.equal(byId('io-import-preview').classList.contains('hidden'), false);
  assert.equal(byId('io-import-error').classList.contains('hidden'), true);

  // 勾「只导有效行」并应用，口令原样回传
  click(window, byId('io-issuebox-partial-row'));
  click(window, byId('io-import-ok'));
  await flush();
  timers.run();
  const apply = calls.api.find((c) => c.channel === 'hosts:importApply');
  assert.equal(apply.payload.passphrase, 's3cret-pass');
  assert.equal(apply.payload.allowPartial, true);
  assert.equal(byId('io-done-title').textContent, '已导入 1 台主机');
});

