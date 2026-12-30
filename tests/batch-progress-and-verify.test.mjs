// 批量执行进度摘要消费契约（#12）与无 GUI 统一验证入口/CI/CONTRIBUTING 契约（#14）。
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function setupBatchEnv(invoke) {
  const elements = new Map();
  class Element {
    constructor(tag = 'div') {
      this.tagName = tag.toUpperCase();
      this.listeners = new Map();
      this.disabled = false;
      this.children = [];
      this.dataset = {};
      this.value = '';
      this.textContent = '';
      this.style = {};
      this.scrollHeight = 120;
      this.classes = new Set();
      this.classList = {
        add: (...c) => c.forEach((x) => this.classes.add(x)),
        remove: (...c) => c.forEach((x) => this.classes.delete(x)),
        contains: (c) => this.classes.has(c),
        toggle: (c, on) => (on === undefined ? !this.classes.has(c) : on) ? this.classes.add(c) : this.classes.delete(c),
      };
      this._slots = new Map();
    }
    set id(value) { elements.set(value, this); }
    set innerHTML(value) {
      const s = String(value);
      this._html = s;
      if (s === '') { this.children = []; this._slots.clear(); return; }
      if (s.includes('class="bh"')) {
        for (const cls of ['.bh', '.st', '.ms', '.out', '.op']) this._slots.set(cls, new Element('td'));
        const span = new Element('span');
        this._slots.get('.out')._span = span;
        const btn = new Element('button');
        this._slots.get('.op')._button = btn;
      }
    }
    querySelector(sel) {
      if (sel === '.out span') return this._slots.get('.out')?._span || null;
      if (sel === '.op button') return this._slots.get('.op')?._button || null;
      return this._slots.get(sel) || null;
    }
    addEventListener(name, cb) { this.listeners.set(name, cb); }
    appendChild(child) { this.children.push(child); return child; }
    click() { return this.listeners.get('click')?.(); }
    focus() {}
  }

  const $ = (selector) => elements.get(selector.slice(1)) || null;
  for (const id of [
    'batch-status', 'batch-hosts', 'batch-cmd', 'batch-results', 'batch-tbody',
    'batch-search', 'batch-parallel', 'batch-timeout', 'batch-parallel-err', 'batch-timeout-err',
    'batch-sel-summary', 'batch-summary', 'batch-empty', 'batch-result-detail',
    'batch-detail-title', 'batch-detail-note', 'batch-detail-output',
    'btn-batch-run', 'btn-batch-cancel', 'btn-batch-copy', 'btn-batch-export', 'btn-batch-close',
    'btn-batch-select-matched', 'btn-batch-clear-sel', 'btn-batch-detail-copy', 'btn-batch-detail-close',
  ]) new Element().id = id;
  $('#batch-parallel').value = '3';
  $('#batch-timeout').value = '30';

  const events = new Map();
  const calls = [];
  const toasts = [];
  const state = { hosts: [] };
  const window = {
    innerHeight: 800,
    nebula: {
      on(channel, cb) {
        events.set(channel, cb);
        return () => { if (events.get(channel) === cb) events.delete(channel); };
      },
    },
  };
  const document = { body: new Element(), createElement: (tag) => new Element(tag) };
  const imports = {
    './core.js': {
      $,
      state,
      api: async (channel, payload) => { calls.push({ channel, payload }); return invoke(channel, payload); },
      toast: (...args) => toasts.push(args),
      stripFpMark: (value) => String(value || '').replace(/\[NB-FP [^\]]+\]/, '').trim(),
      askConfirm() {},
      closeModal() {},
      copyText: async () => true,
      openModal() {},
    },
    './overlay-manager.js': { openOverlay() {}, closeOverlay() {} },
    './terminal.js': { feedTrusted: async () => ({ ok: true }) },
    './snippets.js': { addSnippetFromCmd: async () => false, isSnippetCmd: () => false },
  };
  const context = vm.createContext({ document, window });
  const mod = new vm.SourceTextModule(
    await readFile(new URL('../src/modules/tools.js', import.meta.url), 'utf8'),
    { context },
  );
  await mod.link(async (specifier) => {
    if (specifier.startsWith('../')) {
      const shared = new vm.SourceTextModule(
        await readFile(new URL(specifier.replace('../', '../src/'), import.meta.url), 'utf8'),
        { context, identifier: specifier },
      );
      await shared.link(() => { throw new Error(`Unexpected import ${specifier}`); });
      await shared.evaluate();
      return shared;
    }
    const values = imports[specifier];
    assert.ok(values, `Unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
      for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    }, { context });
  });
  await mod.evaluate();
  mod.namespace.bindBatchUi();
  return { tools: mod.namespace, $, state, events, calls, toasts };
}

test('batch progress summary renders preview in table/detail and upgrades seamlessly to authoritative final output', async () => {
  const execDeferred = deferred();
  const h = await setupBatchEnv((channel) => (channel === 'batch:exec' ? execDeferred.promise : null));
  h.state.hosts.push(
    { id: 'h1', name: 'alpha', username: 'root', host: '10.0.0.1', port: 22 },
    { id: 'h2', name: 'beta', username: 'root', host: '10.0.0.2', port: 22 },
  );
  h.tools.batchChecked.add('h1');
  h.tools.batchChecked.add('h2');
  h.$('#batch-cmd').value = 'dmesg';

  const running = h.tools.runBatch();
  const reqId = h.calls.find((c) => c.channel === 'batch:exec').payload.requestId;
  const emitProgress = h.events.get('batch:progress');
  assert.equal(typeof emitProgress, 'function');

  // 1. 长输出进度摘要到达：不含 output，仅带 256 字符预览
  const preview = 'L'.repeat(256);
  emitProgress({
    requestId: reqId,
    hostId: 'h1',
    host: 'root@10.0.0.1',
    ms: 15,
    ok: true,
    code: 0,
    retainedChars: 4000,
    originalBytes: 4000,
    outputLimitBytes: 1_048_576,
    truncated: false,
    cancelled: false,
    error: null,
    summaryOnly: true,
    outputPreview: preview,
    previewTruncated: true,
  });

  const row1 = h.$('#batch-tbody').children[0];
  assert.equal(row1.querySelector('.op button').disabled, false);
  assert.match(row1.querySelector('.out span').textContent, /^L{120}…\(预览截断\)$/);

  // 运行中点开详情：显示摘要预览与“进行中”提示
  row1.querySelector('.op button').click();
  assert.equal(h.$('#batch-result-detail').classes.has('hidden'), false);
  assert.match(h.$('#batch-detail-note').textContent, /进度摘要预览/);
  assert.match(h.$('#batch-detail-output').value, /执行中摘要预览/);

  // 2. 短输出进度摘要到达：previewTruncated=false 不显示误导性摘要截断文案
  emitProgress({
    requestId: reqId,
    hostId: 'h2',
    host: 'root@10.0.0.2',
    ms: 8,
    ok: true,
    code: 0,
    retainedChars: 3,
    originalBytes: 3,
    outputLimitBytes: 1_048_576,
    truncated: false,
    cancelled: false,
    error: null,
    summaryOnly: true,
    outputPreview: 'ok\n',
    previewTruncated: false,
  });
  assert.equal(h.tools.batchResultText(h.tools.batchResults.get('h2')), 'ok\n');
  assert.equal(h.$('#batch-tbody').children[1].querySelector('.out span').textContent, 'ok\n');

  // 3. 最终权威响应返回：自动将详情页与 batchResults 升级为完整输出
  const fullOutput = 'L'.repeat(4000);
  execDeferred.resolve([
    {
      requestId: reqId,
      hostId: 'h1',
      host: 'root@10.0.0.1',
      ms: 15,
      ok: true,
      code: 0,
      output: fullOutput,
      retainedChars: 4000,
      originalBytes: 4000,
      outputLimitBytes: 1_048_576,
      truncated: false,
      cancelled: false,
      error: null,
    },
    {
      requestId: reqId,
      hostId: 'h2',
      host: 'root@10.0.0.2',
      ms: 8,
      ok: true,
      code: 0,
      output: 'ok\n',
      retainedChars: 3,
      originalBytes: 3,
      outputLimitBytes: 1_048_576,
      truncated: false,
      cancelled: false,
      error: null,
    },
  ]);
  await running;

  assert.equal(h.tools.batchResults.get('h1').output, fullOutput);
  assert.equal(h.$('#batch-detail-output').value, fullOutput);
  assert.match(h.$('#batch-detail-note').textContent, /完整后端保留结果/);
  assert.equal(h.events.has('batch:progress'), false);
});

test('late batch:progress summary cannot overwrite an authoritative result', async () => {
  const execDeferred = deferred();
  const h = await setupBatchEnv((channel) => (channel === 'batch:exec' ? execDeferred.promise : null));
  h.state.hosts.push({ id: 'h1', name: 'alpha', username: 'root', host: '10.0.0.1', port: 22 });
  h.tools.batchChecked.add('h1');
  h.$('#batch-cmd').value = 'echo hi';

  const running = h.tools.runBatch();
  const reqId = h.calls.find((c) => c.channel === 'batch:exec').payload.requestId;
  const emitProgress = h.events.get('batch:progress');

  // 兼容旧事件/完整结果先到，后续迟到摘要不得覆盖它
  emitProgress({ requestId: reqId, hostId: 'h1', ok: true, output: 'full-body' });
  emitProgress({
    requestId: reqId,
    hostId: 'h1',
    ok: true,
    summaryOnly: true,
    outputPreview: 'full',
    previewTruncated: true,
  });
  assert.equal(h.tools.batchResults.get('h1').output, 'full-body');

  execDeferred.resolve([{ requestId: reqId, hostId: 'h1', ok: true, output: 'final-authoritative' }]);
  await running;
  assert.equal(h.tools.batchResults.get('h1').output, 'final-authoritative');
});

test('all progress summaries before final response stay labeled as snapshot and upgrade on authoritative finish', async () => {
  const execDeferred = deferred();
  const h = await setupBatchEnv((channel) => {
    if (channel === 'batch:exec') return execDeferred.promise;
    if (channel === 'batch:exportResults') return { path: '/tmp/batch-snap.json', count: 2 };
    return null;
  });
  h.state.hosts.push(
    { id: 'h1', name: 'alpha', username: 'root', host: '10.0.0.1', port: 22 },
    { id: 'h2', name: 'beta', username: 'root', host: '10.0.0.2', port: 22 },
  );
  h.tools.batchChecked.add('h1');
  h.tools.batchChecked.add('h2');
  h.$('#batch-cmd').value = 'uname -a';

  const running = h.tools.runBatch();
  const reqId = h.calls.find((c) => c.channel === 'batch:exec').payload.requestId;
  const emitProgress = h.events.get('batch:progress');

  // 乱序到达：先 h2 后 h1，全部主机进度摘要已齐，但 batch:exec 尚未返回最终响应
  emitProgress({
    requestId: reqId, hostId: 'h2', host: 'root@10.0.0.2', ms: 10, ok: true, code: 0,
    summaryOnly: true, outputPreview: 'B'.repeat(256), previewTruncated: true,
    retainedChars: 900, originalBytes: 900, outputLimitBytes: 1_048_576, truncated: false,
  });
  emitProgress({
    requestId: reqId, hostId: 'h1', host: 'root@10.0.0.1', ms: 12, ok: true, code: 0,
    summaryOnly: true, outputPreview: 'A'.repeat(256), previewTruncated: true,
    retainedChars: 800, originalBytes: 800, outputLimitBytes: 1_048_576, truncated: false,
  });

  // 即使 batchResults.size === hostIds.length，最终响应未到前绝不得标为“复制全部结果 / 导出 JSON”
  assert.equal(h.$('#btn-batch-copy').disabled, false);
  assert.equal(h.$('#btn-batch-copy').textContent, '复制当前快照(2/2)');
  assert.equal(h.$('#btn-batch-export').disabled, false);
  assert.equal(h.$('#btn-batch-export').textContent, '导出当前快照');

  // 保留运行中导出能力，且导出内容按冻结顺序排列并明确标为 progress-snapshot
  await h.$('#btn-batch-export').click();
  const snapCall = h.calls.find((c) => c.channel === 'batch:exportResults');
  assert.ok(snapCall);
  const snapRows = JSON.parse(snapCall.payload.json);
  assert.deepEqual(snapRows.map((r) => r.hostId), ['h1', 'h2']);
  for (const row of snapRows) {
    assert.equal(row.authoritative, false);
    assert.equal(row.resultState, 'progress-snapshot');
    assert.equal(row.summaryOnly, true);
    assert.match(row.detail, /执行中摘要预览/);
  }
  assert.match(h.toasts.at(-1)[0], /已导出批量结果快照/);

  // 最终权威响应返回：按钮恢复“复制全部结果 / 导出 JSON”，结果与导出升级为权威完整输出
  execDeferred.resolve([
    { requestId: reqId, hostId: 'h1', host: 'root@10.0.0.1', ms: 12, ok: true, code: 0, output: 'A'.repeat(800), retainedChars: 800, originalBytes: 800, outputLimitBytes: 1_048_576, truncated: false },
    { requestId: reqId, hostId: 'h2', host: 'root@10.0.0.2', ms: 10, ok: true, code: 0, output: 'B'.repeat(900), retainedChars: 900, originalBytes: 900, outputLimitBytes: 1_048_576, truncated: false },
  ]);
  await running;

  assert.equal(h.$('#btn-batch-copy').textContent, '复制全部结果');
  assert.equal(h.$('#btn-batch-export').textContent, '导出 JSON');
  const finalRows = JSON.parse(h.tools.serializeBatchResults());
  assert.deepEqual(finalRows.map((r) => r.hostId), ['h1', 'h2']);
  assert.equal(finalRows[0].authoritative, true);
  assert.equal(finalRows[0].resultState, 'authoritative');
  assert.equal(finalRows[0].output, 'A'.repeat(800));
  assert.equal(finalRows[1].output, 'B'.repeat(900));
});

test('failed final response re-labels retained summaries as failed snapshot and stops claiming full output is pending', async () => {
  const execDeferred = deferred();
  const h = await setupBatchEnv((channel) => {
    if (channel === 'batch:exec') return execDeferred.promise;
    if (channel === 'batch:exportResults') return { path: '/tmp/batch-fail.json', count: 3 };
    return null;
  });
  h.state.hosts.push(
    { id: 'h1', name: 'alpha', username: 'root', host: '10.0.0.1', port: 22 },
    { id: 'h2', name: 'beta', username: 'root', host: '10.0.0.2', port: 22 },
    { id: 'h3', name: 'gamma', username: 'root', host: '10.0.0.3', port: 22 },
  );
  h.tools.batchChecked.add('h1');
  h.tools.batchChecked.add('h2');
  h.tools.batchChecked.add('h3');
  h.$('#batch-cmd').value = 'journalctl';

  const running = h.tools.runBatch();
  const reqId = h.calls.find((c) => c.channel === 'batch:exec').payload.requestId;
  const emitProgress = h.events.get('batch:progress');

  // 乱序到达 h2(短摘要) 与 h1(截断摘要)，h3 未到达
  emitProgress({
    requestId: reqId, hostId: 'h2', host: 'root@10.0.0.2', ms: 5, ok: true, code: 0,
    summaryOnly: true, outputPreview: 'ok\n', previewTruncated: false,
    retainedChars: 3, originalBytes: 3, outputLimitBytes: 1_048_576, truncated: false,
  });
  emitProgress({
    requestId: reqId, hostId: 'h1', host: 'root@10.0.0.1', ms: 9, ok: true, code: 0,
    summaryOnly: true, outputPreview: 'X'.repeat(256), previewTruncated: true,
    retainedChars: 5000, originalBytes: 5000, outputLimitBytes: 1_048_576, truncated: false,
  });

  // 运行中打开 h1 详情（此时显示等待完整结果）
  h.$('#batch-tbody').children[0].querySelector('.op button').click();
  assert.match(h.$('#batch-detail-note').textContent, /整批完成后自动更新/);
  assert.match(h.$('#batch-detail-output').value, /完整结果将在整批完成后返回/);

  // 最终响应失败
  execDeferred.reject(new Error('IPC 断开'));
  await running;

  // 按钮必须明确标为失败快照，绝不得恢复“复制全部结果 / 导出 JSON”
  assert.equal(h.$('#btn-batch-copy').textContent, '复制失败快照');
  assert.equal(h.$('#btn-batch-export').textContent, '导出失败快照');
  assert.match(h.$('#batch-status').textContent, /执行失败:IPC 断开/);

  // 已打开的 h1 详情与文本必须立即改为“最终响应失败”，不再谎称“等待完整结果”
  assert.match(h.$('#batch-detail-note').textContent, /最终响应失败/);
  assert.doesNotMatch(h.$('#batch-detail-note').textContent, /整批完成后自动更新|执行进行中/);
  assert.match(h.$('#batch-detail-output').value, /最终响应失败/);
  assert.doesNotMatch(h.$('#batch-detail-output').value, /完整结果将在整批完成后返回/);

  // 失败后仍允许导出失败快照，顺序按冻结顺序 h1/h2/h3，且每条都明确标注 failed-snapshot
  await h.$('#btn-batch-export').click();
  const failCall = h.calls.find((c) => c.channel === 'batch:exportResults');
  assert.ok(failCall);
  const failRows = JSON.parse(failCall.payload.json);
  assert.deepEqual(failRows.map((r) => r.hostId), ['h1', 'h2', 'h3']);
  for (const row of failRows) {
    assert.equal(row.authoritative, false);
    assert.equal(row.resultState, 'failed-snapshot');
  }
  assert.match(failRows[0].detail, /最终响应失败/);
  assert.match(failRows[1].detail, /最终响应失败/);
  assert.match(failRows[2].error, /执行请求失败:IPC 断开/);
  assert.match(h.toasts.at(-1)[0], /已导出批量失败快照/);
});

test('unified headless verification scripts, CI workflow, and CONTRIBUTING stay aligned', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const ci = await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const contributing = await readFile(new URL('../CONTRIBUTING.md', import.meta.url), 'utf8');

  // package.json：无 GUI 统一入口涵盖 test:unit + check:arch + lint:css(--strict) + check:contrast + build:web + test:rust:all，真实窗口单列
  assert.equal(pkg.scripts.test, 'npm run test:headless');
  assert.match(pkg.scripts['check:frontend'], /npm run test:unit/);
  assert.match(pkg.scripts['check:frontend'], /npm run check:arch/);
  assert.match(pkg.scripts['check:frontend'], /npm run lint:css -- --strict/);
  assert.match(pkg.scripts['check:frontend'], /npm run check:contrast/);
  assert.match(pkg.scripts['test:headless'], /npm run check:frontend/);
  assert.match(pkg.scripts['test:headless'], /npm run build:web/);
  assert.match(pkg.scripts['test:headless'], /npm run test:rust:all/);
  assert.equal(pkg.scripts['test:web'], 'node e2e/ui.e2e.mjs');
  assert.doesNotMatch(pkg.scripts['test:headless'], /test:web/);

  // CI：复用 check:frontend（自动接入 check:arch）与 test:rust:all，真实窗口 test:web 仍留在手动 ui-e2e job
  assert.match(ci, /run:\s*npm run check:frontend/);
  assert.match(ci, /run:\s*npm run test:rust:all/);
  assert.match(ci, /ui-e2e:[\s\S]*if:\s*github\.event_name == 'workflow_dispatch'[\s\S]*run:\s*npm run test:web/);

  // CONTRIBUTING：明确区分无 GUI 统一入口与真实窗口测试
  assert.match(contributing, /npm run test:headless/);
  assert.match(contributing, /npm run check:frontend/);
  assert.match(contributing, /npm run check:arch/);
  assert.match(contributing, /npm run test:web/);

  // test:unit 使用跨平台脚本入口（无 shell 通配符依赖）
  assert.equal(pkg.scripts['test:unit'], 'node scripts/run-unit-tests.mjs');
  assert.doesNotMatch(pkg.scripts['test:unit'], /\*/);
});

test('cross-platform unit test runner covers all four directories without shell globs and preserves filter args', async () => {
  const { UNIT_TEST_DIRS, collectUnitTestFiles, buildNodeTestArgs } = await import('../scripts/run-unit-tests.mjs');
  const { createDeferred } = await import('./helpers/deferred.mjs');

  assert.deepEqual([...UNIT_TEST_DIRS], ['tests', 'src/modules', 'src/shared', 'e2e']);
  const files = collectUnitTestFiles();
  assert.ok(files.includes('tests/batch-progress-and-verify.test.mjs'));
  assert.ok(files.includes('src/modules/rdp.test.mjs'));
  assert.ok(files.includes('src/modules/vnc.test.mjs'));
  assert.ok(files.includes('src/shared/ime.test.mjs'));
  assert.ok(files.includes('e2e/browser-harness.test.mjs'));
  assert.equal(files.every((f) => f.endsWith('.test.mjs') && !f.includes('*')), true);

  // 传过滤参数（等号形式与空格分隔形式）时保留全部自动发现文件
  const argsEq = buildNodeTestArgs(['--test-name-pattern=RDP']);
  assert.deepEqual(argsEq.slice(0, 3), ['--experimental-vm-modules', '--test', '--test-name-pattern=RDP']);
  assert.ok(argsEq.includes('src/modules/rdp.test.mjs'));

  const argsSpace = buildNodeTestArgs(['--test-name-pattern', 'VNC', '--test-reporter=spec']);
  assert.deepEqual(argsSpace.slice(0, 5), [
    '--experimental-vm-modules', '--test', '--test-name-pattern', 'VNC', '--test-reporter=spec',
  ]);
  assert.ok(argsSpace.includes('src/modules/vnc.test.mjs'));

  // 显式指定文件时仅跑指定文件并透传过滤参数
  const argsExplicit = buildNodeTestArgs(['--test-name-pattern', 'RDP', 'src/modules/rdp.test.mjs']);
  assert.deepEqual(argsExplicit, [
    '--experimental-vm-modules', '--test', '--test-name-pattern', 'RDP', 'src/modules/rdp.test.mjs',
  ]);

  // createDeferred 兼容 Node 18+，支持 resolve 与 reject
  const d1 = createDeferred();
  d1.resolve('ok');
  assert.equal(await d1.promise, 'ok');
  const d2 = createDeferred();
  d2.reject(new Error('boom'));
  await assert.rejects(d2.promise, /boom/);
});
