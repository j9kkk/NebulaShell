// 阶段 1 回归单测：
// 1. src/nebula-shim.js 异步事件监听提前注销竞态、幂等注销与 reject 处理；
// 2. 生产默认态不设 window.__NB_E2E__、不装 E2E 探针与 ui-contract 的 body MutationObserver，
//    仅在显式测试/自检标记存在时启用，且构建期开关 NEBULA_INCLUDE_E2E_PROBES=0 可剔除探针代码；
// 3. 真实 api() IPC 信封契约（sftp:statMeta / sftp:dirSize）与显式保存/删除失败反馈。
//
// Run: node --experimental-vm-modules --test tests/nebula-shim-and-probes.test.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { loadModule } from './helpers/vm-module-loader.mjs';
import { harness as fileToolsHarness } from '../e2e/helpers/file-tools-harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const shimSource = await readFile(new URL('../src/nebula-shim.js', import.meta.url), 'utf8');
const probesSource = await readFile(new URL('../src/modules/entry/e2e-probes.js', import.meta.url), 'utf8');
const uiContractSource = await readFile(new URL('../src/modules/ui-contract.js', import.meta.url), 'utf8');

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function runShim({ listenImpl } = {}) {
  const listeners = [];
  const window = {
    __TAURI__: {
      core: { invoke: () => Promise.resolve({ ok: true }) },
      event: {
        listen: listenImpl || ((eventName, handler) => {
          listeners.push({ eventName, handler });
          return Promise.resolve(() => {});
        }),
      },
    },
  };
  const document = { querySelector: () => null };
  const context = vm.createContext({
    window,
    document,
    navigator: { userAgent: 'X11; Linux x86_64' },
    Promise,
  });
  new vm.Script(shimSource, { filename: 'src/nebula-shim.js' }).runInContext(context);
  return { window, nebula: window.nebula, listeners };
}

/* ==================== Task 1: nebula-shim on() 提前注销竞态 ==================== */

test('nebula-shim: listen 未 resolve 时提前调用 off()，resolve 后立即注销且后续事件不再投递', async () => {
  const pending = deferred();
  let registeredHandler = null;
  let unlistenCalls = 0;
  const received = [];

  const { nebula } = runShim({
    listenImpl: (eventName, handler) => {
      assert.equal(eventName, 'batch__progress');
      registeredHandler = handler;
      return pending.promise;
    },
  });

  const off = nebula.on('batch:progress', (payload) => received.push(payload));
  // Promise 尚未 resolve 就提前注销
  off();
  // 重复调用 off() 必须幂等
  off();

  // 注销后即使底层补发事件也不应回调业务方
  registeredHandler({ payload: { step: 1 } });
  assert.deepEqual(received, []);

  // listen() 延迟 resolve 后，必须立即调用真实 unlisten 一次
  pending.resolve(() => { unlistenCalls += 1; });
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(unlistenCalls, 1, '延迟 resolve 后应立即调用真实 unlisten 恰好一次');
  // resolve 后再次调用 off() 仍幂等
  off();
  assert.equal(unlistenCalls, 1, '重复 off() 不得多次调用 unlisten');
});

test('nebula-shim: listen resolve 后正常接收事件，调用 off() 幂等注销', async () => {
  let registeredHandler = null;
  let unlistenCalls = 0;
  const received = [];

  const { nebula } = runShim({
    listenImpl: (_name, handler) => {
      registeredHandler = handler;
      return Promise.resolve(() => { unlistenCalls += 1; });
    },
  });

  const off = nebula.on('ssh:data', (payload) => received.push(payload));
  await Promise.resolve();
  await Promise.resolve();

  registeredHandler({ payload: 'hello' });
  assert.deepEqual(received, ['hello']);

  off();
  off();
  off();
  assert.equal(unlistenCalls, 1, 'off() 多次调用只触发一次 unlisten');

  registeredHandler({ payload: 'after-off' });
  assert.deepEqual(received, ['hello'], '注销后不再投递回调');
});

test('nebula-shim: listen() reject 或同步抛错时不产生未捕获异常，off() 安全无操作', async () => {
  let unhandled = 0;
  const onUnhandled = () => { unhandled += 1; };
  process.on('unhandledRejection', onUnhandled);
  try {
    const { nebula } = runShim({
      listenImpl: () => Promise.reject(new Error('tauri listen failed')),
    });
    const off = nebula.on('ssh:status', () => {});
    off();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(unhandled, 0, 'listen() reject 不得触发 unhandledRejection');

    const { nebula: syncFailNebula } = runShim({
      listenImpl: () => { throw new Error('sync listen failed'); },
    });
    const off2 = syncFailNebula.on('ssh:status', () => {});
    assert.doesNotThrow(() => off2());
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('nebula-shim: unlisten() 返回 rejected Promise 或抛错时不崩溃、不泄露 unhandledRejection', async () => {
  let unhandled = 0;
  const onUnhandled = () => { unhandled += 1; };
  process.on('unhandledRejection', onUnhandled);
  try {
    const pending = deferred();
    const { nebula } = runShim({ listenImpl: () => pending.promise });
    const off = nebula.on('test:evt', () => {});
    off();
    pending.resolve(() => Promise.reject(new Error('unlisten async fail')));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(unhandled, 0);

    const { nebula: throwNebula } = runShim({
      listenImpl: () => Promise.resolve(() => { throw new Error('unlisten sync fail'); }),
    });
    const off2 = throwNebula.on('test:evt2', () => {});
    await Promise.resolve();
    await Promise.resolve();
    assert.doesNotThrow(() => off2());
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

/* ==================== Task 2: 生产默认不启用探针与 body MutationObserver ==================== */

test('nebula-shim: 生产默认运行不设置 window.__NB_E2E__', () => {
  const { window } = runShim();
  assert.equal(window.__NB_E2E__, undefined, 'shim 不得无条件置位 window.__NB_E2E__');
  assert.equal(window.nebula.testMode, undefined, 'shim 不得无条件置位 nebula.testMode');
});

async function loadProbesModule(windowObj) {
  const specs = new Map();
  for (const m of probesSource.matchAll(/^import\s+\{([^}]+)\}\s+from\s+'([^']+)';/gm)) {
    const list = m[1].split(',').map((s) => s.trim()).filter(Boolean).map((spec) => {
      const [imported] = spec.split(/\s+as\s+/).map((x) => x.trim());
      return imported;
    });
    specs.set(m[2], [...new Set(list)]);
  }
  const context = vm.createContext({ window: windowObj });
  const mod = new vm.SourceTextModule(probesSource, { context, identifier: 'src/modules/entry/e2e-probes.js' });
  await mod.link((specifier) => {
    const names = specs.get(specifier) || [];
    return new vm.SyntheticModule(names, function () {
      for (const name of names) {
        this.setExport(name, specifier === './e2e-ui-probes.js' && name === 'createUiProbes' ? () => ({}) : () => undefined);
      }
    }, { context });
  });
  await mod.evaluate();
  return mod.namespace;
}

test('e2e-probes: 默认生产态不安装 window.__nbTest，仅在 __NB_E2E__ 或 nebula.testMode 时安装且幂等', async () => {
  const prodWin = { nebula: {} };
  const prodNs = await loadProbesModule(prodWin);
  assert.equal(prodNs.isE2EEnabled(), false);
  assert.equal(prodNs.installE2EProbes(), false);
  assert.equal(prodWin.__nbTest, undefined, '生产态不得注入 window.__nbTest');

  const e2eWin = { __NB_E2E__: true };
  const e2eNs = await loadProbesModule(e2eWin);
  assert.equal(e2eNs.isE2EEnabled(), true);
  assert.equal(e2eNs.installE2EProbes(), true);
  const firstRef = e2eWin.__nbTest;
  assert.ok(firstRef, '__NB_E2E__ 为真时应注入 window.__nbTest');
  assert.equal(e2eNs.installE2EProbes(), true);
  assert.equal(e2eWin.__nbTest, firstRef, '重复调用 installE2EProbes 应幂等不覆盖');

  const browserTestWin = { nebula: { testMode: true } };
  const browserNs = await loadProbesModule(browserTestWin);
  assert.equal(browserNs.installE2EProbes(), true);
  assert.ok(browserTestWin.__nbTest, 'nebula.testMode 为真时应注入 window.__nbTest');
});

async function loadUiContract({ window: winInit = {}, search = '', storageValue = null } = {}) {
  let observerCount = 0;
  let observeCalls = 0;
  let resizeListeners = 0;
  class FakeMutationObserver {
    constructor(cb) { this.cb = cb; observerCount += 1; }
    observe() { observeCalls += 1; }
    disconnect() {}
  }
  const win = {
    ...winInit,
    addEventListener(type) { if (type === 'resize') resizeListeners += 1; },
  };
  const context = vm.createContext({
    window: win,
    document: { body: {}, querySelectorAll: () => [] },
    location: { search },
    localStorage: { getItem: (k) => (k === 'nb.uiContract' ? storageValue : null), setItem() {}, removeItem() {} },
    URLSearchParams,
    MutationObserver: FakeMutationObserver,
    setTimeout: () => 1,
    clearTimeout: () => {},
    requestAnimationFrame: () => 1,
    console,
  });
  const mod = new vm.SourceTextModule(uiContractSource, { context, identifier: 'src/modules/ui-contract.js' });
  await mod.link(() => { throw new Error('ui-contract has no imports'); });
  await mod.evaluate();
  return {
    ns: mod.namespace,
    window: win,
    counts: () => ({ observerCount, observeCalls, resizeListeners }),
  };
}

test('ui-contract: 默认生产态不安装 body MutationObserver、resize 监听与 window.__uiContract', async () => {
  const env = await loadUiContract({ window: { nebula: {} }, search: '', storageValue: null });
  assert.equal(env.ns.isUiContractEnabled(), false);
  assert.equal(env.ns.installUiContract(), false);
  assert.deepEqual(env.counts(), { observerCount: 0, observeCalls: 0, resizeListeners: 0 });
  assert.equal(env.window.__uiContract, undefined);
});

test('ui-contract: 仅在明确测试/开发自检标记存在时安装观察器', async () => {
  for (const [label, opts] of [
    ['__NB_E2E__', { window: { __NB_E2E__: true } }],
    ['__NB_UI_CONTRACT__', { window: { __NB_UI_CONTRACT__: true } }],
    ['nebula.testMode', { window: { nebula: { testMode: true } } }],
    ['?ui-contract', { search: '?ui-contract' }],
    ['localStorage', { storageValue: '1' }],
  ]) {
    const env = await loadUiContract(opts);
    assert.equal(env.ns.installUiContract(), true, `${label} 应启用 ui-contract`);
    assert.equal(env.counts().observerCount, 1, `${label} 应安装 1 个 MutationObserver`);
    assert.equal(env.counts().observeCalls, 1, `${label} 应调用 observe`);
    assert.ok(env.window.__uiContract, `${label} 应暴露 window.__uiContract`);
  }
});

test('build: NEBULA_INCLUDE_E2E_PROBES=0 在构建期剔除 E2E 探针代码', async () => {
  const [withProbes, withoutProbes] = await Promise.all([true, false].map((flag) => build({
    entryPoints: [path.join(ROOT, 'src/app.js')],
    bundle: true,
    write: false,
    outfile: path.join(ROOT, 'dist/app.js'),
    format: 'iife',
    target: 'chrome120',
    define: { 'globalThis.__NB_BUILD_E2E_PROBES__': JSON.stringify(flag) },
    logLevel: 'silent',
  })));
  const jsWith = withProbes.outputFiles.find((f) => f.path.endsWith('.js')).text;
  const jsWithout = withoutProbes.outputFiles.find((f) => f.path.endsWith('.js')).text;
  assert.ok(jsWith.includes('window.__nbTest'), '默认构建包含 __nbTest 探针以支持 E2E');
  assert.equal(jsWithout.includes('window.__nbTest'), false, '关闭开关后发布包不应包含 __nbTest 探针');
  assert.equal(jsWithout.includes('termCopyProbe'), false, '关闭开关后应剔除 e2e-probes.js');
});

/* ==================== Task 3: IPC 信封契约与显式保存错误处理 ==================== */

test('core/base.api: sftp:statMeta 与 sftp:dirSize 严格校验 { ok: true, data } 信封', async () => {
  let mockResponse = null;
  const base = await loadModule('src/modules/core/base.js', {
    stubs: {
      'src/modules/interaction.js': { isAppModifier: () => false },
      'src/shared/icons.js': { icon: () => '' },
      'src/modules/core/state.js': { state: { sessions: new Map() } },
      'src/modules/core/motion.js': { runExitTransition: () => {} },
    },
    globals: {
      document: { querySelector: () => null },
      window: {
        nebula: {
          invoke: async () => mockResponse,
        },
      },
    },
  });

  // 正确信封：成功解包 data
  mockResponse = { ok: true, data: { entries: [{ path: '/d/a.txt', btime: 1700000000000, owner: 'root:root' }] } };
  const meta = await base.api('sftp:statMeta', { sessionId: 's1', paths: ['/d/a.txt'] });
  assert.deepEqual(JSON.parse(JSON.stringify(meta)), {
    entries: [{ path: '/d/a.txt', btime: 1700000000000, owner: 'root:root' }],
  });

  mockResponse = { ok: true, data: { bytes: 4096 } };
  const size = await base.api('sftp:dirSize', { sessionId: 's1', path: '/d/docs' });
  assert.deepEqual(JSON.parse(JSON.stringify(size)), { bytes: 4096 });

  // 历史缺陷裸数据（缺少 ok:true）：必须抛出调用失败，绝不静默当成功
  mockResponse = { entries: [] };
  await assert.rejects(() => base.api('sftp:statMeta', { sessionId: 's1', paths: ['/d/a.txt'] }), /sftp:statMeta 调用失败/);

  mockResponse = { bytes: 4096 };
  await assert.rejects(() => base.api('sftp:dirSize', { sessionId: 's1', path: '/d/docs' }), /sftp:dirSize 调用失败/);

  // 错误信封：必须抛出后端错误文案
  mockResponse = { ok: false, error: 'du: permission denied' };
  await assert.rejects(() => base.api('sftp:dirSize', { sessionId: 's1', path: '/root' }), /du: permission denied/);

  mockResponse = { ok: false, error: '配置写盘失败: Read-only file system' };
  await assert.rejects(() => base.api('settings:save', { terminal: { fontSize: 14 } }), /Read-only file system/);
});

test('bookmarks: toggleBookmark 后端写盘失败时弹出错误 toast 且不报成功', async () => {
  const toasts = [];
  const mod = await loadModule('src/modules/sftp/bookmarks.js', {
    stubs: {
      'src/modules/core.js': {
        $: () => null,
        api: async (channel) => {
          if (channel === 'bookmarks:list') return [];
          if (channel === 'bookmarks:add') throw new Error('磁盘已满');
          return null;
        },
        askConfirm: async () => true,
        closeModal: () => {},
        openModal: () => {},
        PLATFORM: 'linux',
        state: { tabs: new Map() },
        toast: (msg, kind) => toasts.push({ msg, kind }),
      },
      'src/shared/icons.js': { icon: () => '' },
      'src/shared/host-util.js': { escapeHtml: (s) => String(s) },
      'src/modules/sftp/state.js': {
        fileActions: {},
        fileParent: (p) => p,
        paneSession: () => ({ host: { id: 'h1', name: 'demo', username: 'root', host: '10.0.0.1' } }),
        q: () => null,
      },
    },
    globals: { document: { createElement: () => ({}) } },
  });

  await mod.toggleBookmark({ cwd: '/var/log' });
  assert.equal(toasts.some((t) => t.kind === 'success'), false, '写盘失败不得报成功');
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].kind, 'error');
  assert.match(toasts[0].msg, /磁盘已满/);
});

test('fingerprints: 删除指纹写盘失败时弹出错误 toast 且不崩溃', async () => {
  const toasts = [];
  let delHandler = null;
  const row = {
    innerHTML: '',
    querySelector: (sel) => ({
      addEventListener: (_evt, fn) => { if (sel === '.fp-del') delHandler = fn; },
    }),
  };
  const els = {
    '#fp-tbody': { innerHTML: '', appendChild() {} },
    '#fp-table': { classList: { add() {}, remove() {} } },
    '#fp-empty': { classList: { add() {}, remove() {} } },
  };
  const mod = await loadModule('src/modules/hosts/fingerprints.js', {
    stubs: {
      'src/modules/core.js': {
        $: (sel) => els[sel] || null,
        api: async (channel) => {
          if (channel === 'fingerprints:list') return [{ id: '10.0.0.1:22', fp: 'SHA256:abc' }];
          if (channel === 'fingerprints:delete') throw new Error('保存配置失败: EACCES');
          return null;
        },
        askConfirm: async () => true,
        copyText: async () => true,
        openModal: () => {},
        toast: (msg, kind) => toasts.push({ msg, kind }),
      },
      'src/shared/host-util.js': { escapeHtml: (s) => String(s) },
    },
    globals: {
      document: { createElement: () => row },
    },
  });

  await mod.openFingerprints();
  assert.equal(typeof delHandler, 'function');
  await delHandler();
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].kind, 'error');
  assert.match(toasts[0].msg, /EACCES/);
});

test('snippets: addSnippet 保存写盘失败时回滚输入与状态并 toast 错误', async () => {
  const toasts = [];
  const inputs = {
    '#snippet-name': { value: '重启服务' },
    '#snippet-cmd': { value: 'systemctl restart nginx' },
    '#snippet-param-toggle': { checked: false },
    '#snippet-list': null,
  };
  const state = { settings: { snippets: [{ name: '旧命令', cmd: 'uptime' }] } };
  const mod = await loadModule('src/modules/snippets.js', {
    stubs: {
      'src/modules/core.js': {
        $: (sel) => inputs[sel] || null,
        api: async () => { throw new Error('写入失败: EROFS'); },
        askPrompt: async () => null,
        closeModal: () => {},
        openModal: () => {},
        setModalDismissHandler: () => {},
        state,
        toast: (msg, kind) => toasts.push({ msg, kind }),
      },
      'src/modules/terminal.js': { feedTrusted: async () => ({ ok: true }) },
      'src/shared/icons.js': { icon: () => '' },
      'src/shared/snippet-vars.js': { parseSnippetVars: () => [], previewSnippetCmd: (c) => c, renderSnippetCmd: (c) => c },
      'src/shared/ime.js': { isImeKeydown: () => false },
    },
    globals: { document: {} },
  });

  await mod.addSnippet();
  assert.equal(state.settings.snippets.length, 1, '保存失败不得污染已保存 snippets');
  assert.equal(inputs['#snippet-name'].value, '重启服务', '保存失败保留用户输入');
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].kind, 'error');
  assert.match(toasts[0].msg, /EROFS/);
});

test('tools: forwards:delete 删除规则前不提前调 forward:stop，写盘失败时弹出错误 toast', async () => {
  const toasts = [];
  const calledChannels = [];
  let delHandler = null;
  const row = {
    innerHTML: '',
    querySelector: (sel) => ({
      addEventListener: (_evt, fn) => { if (sel === '.fw-del') delHandler = fn; },
    }),
  };
  const els = {
    '#fw-tbody': { innerHTML: '', appendChild() {} },
    '#fw-table': { classList: { add() {}, remove() {} } },
    '#fw-host': { value: '', innerHTML: '', appendChild() {} },
  };
  const mod = await loadModule('src/modules/tools.js', {
    stubs: {
      'src/modules/core.js': {
        $: (sel) => els[sel] || null,
        api: async (channel) => {
          calledChannels.push(channel);
          if (channel === 'forwards:list') {
            return [{ id: 'f1', name: 'db-tunnel', type: 'L', bindHost: '127.0.0.1', bindPort: 3307, destHost: '127.0.0.1', destPort: 3306 }];
          }
          if (channel === 'forward:states') return {};
          if (channel === 'forwards:delete') throw new Error('保存转发规则失败: disk full');
          return null;
        },
        askConfirm: async () => true,
        closeModal: () => {},
        copyText: async () => true,
        openModal: () => {},
        state: { hosts: [], sessions: new Map() },
        stripFpMark: (s) => s,
        toast: (msg, kind) => toasts.push({ msg, kind }),
      },
      'src/modules/overlay-manager.js': { closeOverlay: () => {}, openOverlay: () => {} },
      'src/shared/host-util.js': { escapeHtml: (s) => String(s) },
      'src/modules/terminal.js': { feedTrusted: async () => ({ ok: true }) },
      'src/modules/snippets.js': { addSnippetFromCmd: async () => true, isSnippetCmd: () => false },
      'src/shared/icons.js': { icon: () => '' },
    },
    globals: {
      document: { createElement: () => row },
      window: { innerHeight: 800 },
    },
  });

  await mod.refreshForwards();
  calledChannels.length = 0;
  assert.equal(typeof delHandler, 'function');
  await delHandler();
  assert.deepEqual(calledChannels, ['forwards:delete'], '删除规则前绝不可先调用 forward:stop');
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].kind, 'error');
  assert.match(toasts[0].msg, /disk full/);
});

test('snippets: 并发新增排队串行提交，不丢失前一条新增', async () => {
  const gates = [deferred(), deferred()];
  let saveIdx = 0;
  const payloads = [];
  const h = await fileToolsHarness('snippets', {
    invoke: async (channel, payload) => {
      if (channel !== 'settings:save') return [];
      const cloned = JSON.parse(JSON.stringify(payload));
      payloads.push(cloned.snippets);
      const gate = gates[saveIdx++];
      await gate.promise;
      return cloned;
    },
  });
  h.state.settings.snippets = [{ name: 'base', cmd: 'uptime', parameterized: false }];

  // 触发 A 新增（未返回）
  h.$('#snippet-name').value = 'cmd-a';
  h.$('#snippet-cmd').value = 'echo A';
  const pA = h.module.addSnippet();
  await Promise.resolve();
  assert.equal(payloads.length, 1, '第 1 条保存已发出');
  assert.deepEqual(payloads[0].map((s) => s.name), ['base', 'cmd-a']);

  // A 尚未返回时紧接着触发 B 新增
  h.$('#snippet-name').value = 'cmd-b';
  h.$('#snippet-cmd').value = 'echo B';
  const pB = h.module.addSnippet();
  await Promise.resolve();
  assert.equal(payloads.length, 1, 'B 必须在队列中等待 A 完成，避免并发覆盖');

  // A 返回后，B 读取最新已提交列表并携带 A 一并提交
  gates[0].resolve();
  await pA;
  assert.equal(payloads.length, 2, 'A 完成后应发出 B 的保存');
  assert.deepEqual(payloads[1].map((s) => s.name), ['base', 'cmd-a', 'cmd-b']);
  gates[1].resolve();
  await pB;
  assert.deepEqual(h.state.settings.snippets.map((s) => s.name), ['base', 'cmd-a', 'cmd-b']);
});

test('snippets: 删除失败不覆盖并发新增的成功结果', async () => {
  const addGate = deferred();
  const delGate = deferred();
  let saveCalls = 0;
  const h = await fileToolsHarness('snippets', {
    invoke: async (channel, payload) => {
      if (channel !== 'settings:save') return [];
      saveCalls += 1;
      if (saveCalls === 1) {
        await addGate.promise;
        return JSON.parse(JSON.stringify(payload));
      }
      await delGate.promise;
      throw new Error('磁盘只读');
    },
  });
  h.state.settings.snippets = [
    { name: 'keep', cmd: 'echo keep', parameterized: false },
    { name: 'drop', cmd: 'echo drop', parameterized: false },
  ];
  h.module.renderSnippets();
  const dropRow = h.$('#snippet-list').children[1];

  // 并发：先发新增，紧接着点删除
  h.$('#snippet-name').value = 'concurrent-add';
  h.$('#snippet-cmd').value = 'echo new';
  const pAdd = h.module.addSnippet();
  const pDel = dropRow.querySelector('.s-del').fire('click', { stopPropagation() {} });

  // 新增先成功提交，删除随后写盘失败
  addGate.resolve();
  await pAdd;
  delGate.resolve();
  await pDel;

  assert.deepEqual(
    h.state.settings.snippets.map((s) => s.name),
    ['keep', 'drop', 'concurrent-add'],
    '删除失败绝不可回滚覆盖并发成功的新增结果',
  );
  assert.ok(h.toasts.some(([msg, kind]) => kind === 'error' && msg.includes('磁盘只读')));
});

test('snippets: 行内编辑写盘失败时保留编辑器与用户草稿，成功后才关闭编辑器', async () => {
  let shouldFail = true;
  const h = await fileToolsHarness('snippets', {
    invoke: async (channel, payload) => {
      if (channel !== 'settings:save') return [];
      if (shouldFail) throw new Error('EROFS: read-only');
      return JSON.parse(JSON.stringify(payload));
    },
  });
  h.state.settings.snippets = [{ name: 'old', cmd: 'df -h' }];
  h.module.renderSnippets();

  // 进入行内编辑并输入草稿
  await h.$('#snippet-list').children[0].querySelector('.s-edit').fire('click');
  const editorRow = h.$('#snippet-list').children[0];
  assert.ok(editorRow.classList.contains('editing'));
  editorRow.querySelector('.s-edit-name').value = '新磁盘检查';
  editorRow.querySelector('.s-edit-cmd').value = 'df -hT';

  // 写盘失败：不关闭编辑器、保留用户草稿、原状态不被破坏、弹错误 toast
  await editorRow.querySelector('.s-save').fire('click');
  const stillEditor = h.$('#snippet-list').children[0];
  assert.equal(stillEditor, editorRow, '失败时不得销毁编辑行');
  assert.ok(stillEditor.classList.contains('editing'), '失败时应保持编辑态');
  assert.equal(stillEditor.querySelector('.s-edit-name').value, '新磁盘检查', '失败时保留名称草稿');
  assert.equal(stillEditor.querySelector('.s-edit-cmd').value, 'df -hT', '失败时保留命令草稿');
  assert.deepEqual(h.state.settings.snippets, [{ name: 'old', cmd: 'df -h' }]);
  assert.ok(h.toasts.some(([msg, kind]) => kind === 'error' && msg.includes('EROFS')));

  // 恢复可写后再次点保存：成功提交并关闭编辑器
  shouldFail = false;
  await stillEditor.querySelector('.s-save').fire('click');
  const displayRow = h.$('#snippet-list').children[0];
  assert.equal(displayRow.classList.contains('editing'), false, '成功后应退出编辑态');
  assert.equal(displayRow.querySelector('.s-name').textContent, '新磁盘检查');
  assert.deepEqual(JSON.parse(JSON.stringify(h.state.settings.snippets)), [{ name: '新磁盘检查', cmd: 'df -hT' }]);
});

test('rdp: 收到 rdp:state cert-warning 时弹出 warn toast 提示用户且不破坏窗格状态', async () => {
  const toasts = [];
  const handlers = new Map();
  const pane = { kind: 'rdp', sessionId: 'rdp-1', phase: 'connected' };
  const state = { tabs: new Map([['t1', { panes: new Map([['p1', pane]]) }]]) };
  const mod = await loadModule('src/modules/rdp/session.js', {
    stubs: {
      'src/modules/core.js': {
        api: async () => null,
        parseFpError: () => null,
        showCtxMenu: () => {},
        state,
        stripFpMark: (s) => s,
        toast: (msg, kind) => toasts.push({ msg, kind }),
      },
      'src/modules/desktop-pipeline.js': {
        canInflateFrames: () => false,
        disposeFramePipeline: () => 0,
        makeFrameChannel: () => ({}),
        requestFrameResync: () => false,
        resetFramePipeline: () => 0,
        startNetStat: () => {},
        stopNetStat: () => {},
      },
      'src/modules/rdp/pane.js': {
        activeRdpPane: () => pane,
        overlayHost: () => null,
        refreshRdpBar: () => {},
        remoteSizeFor: () => ({ width: 1280, height: 800, scaleFactor: 1 }),
        renderRdpOverlay: () => {},
        scheduleRemoteResize: () => {},
      },
    },
    globals: {
      window: {
        nebula: {
          on: (ch, cb) => { handlers.set(ch, cb); return () => {}; },
        },
      },
    },
  });

  mod.bindRdpEvents();
  const onState = handlers.get('rdp:state');
  assert.equal(typeof onState, 'function');

  const warnText = '保存 RDP 证书指纹失败（已在本进程中信任，写盘失败，将稍后重试）: EROFS';
  onState({ sessionId: 'rdp-1', state: 'cert-warning', host: 'rdp:10.0.0.1:3389', warning: warnText });
  assert.equal(pane.phase, 'connected', 'cert-warning 不得将窗格置为断开或错误态');
  assert.deepEqual(toasts[0], { msg: warnText, kind: 'warn' });

  // 即使 sessionId 尚未绑定窗格也能提示用户，且 warning 缺省时有清晰兜底文案
  onState({ sessionId: 'unknown-sid', state: 'cert-warning', host: 'rdp:10.0.0.2:3389' });
  assert.equal(toasts.length, 2);
  assert.equal(toasts[1].kind, 'warn');
  assert.match(toasts[1].msg, /已在本进程中信任/);
});

test('cloud: 删除云账号写盘失败时弹出错误 toast，不关闭表单且不破坏界面状态', async () => {
  const toasts = [];
  let delHandler = null;
  let accountsFetchCount = 0;
  const row = {
    className: '',
    classList: { add() {}, remove() {}, toggle() {} },
    dataset: {},
    innerHTML: '',
    querySelector: (sel) => ({
      disabled: false,
      className: '',
      classList: { remove() {}, add() {} },
      addEventListener: (_evt, fn) => { if (sel === '.ca-del') delHandler = fn; },
    }),
  };
  const els = {
    '#cloud-accounts': { innerHTML: '', appendChild() {}, after() {}, querySelector: () => null },
    '#cloud-account-empty': { classList: { toggle() {} } },
    '#cloud-account-form': null,
    '#cloud-fetch-all': { disabled: false },
  };
  const state = { cloudAccounts: [], cloudEditing: { id: 'acc-1' } };
  const mod = await loadModule('src/modules/cloud.js', {
    stubs: {
      'src/modules/core.js': {
        $: (sel) => els[sel] || null,
        PROVIDER_LABEL: { tencent: '腾讯云', aliyun: '阿里云' },
        api: async (channel) => {
          if (channel === 'cloud:accounts') {
            accountsFetchCount += 1;
            return { accounts: [{ id: 'acc-1', vendor: 'tencent', label: '生产账号', keyId: 'AKID***' }] };
          }
          if (channel === 'cloud:deleteAccount') throw new Error('保存配置失败: EROFS');
          return null;
        },
        askConfirm: async () => true,
        closeModal: () => {},
        state,
        toast: (msg, kind) => toasts.push({ msg, kind }),
      },
      'src/modules/core/motion.js': {
        prefersReducedMotion: () => true,
        setFoldOpen: () => {},
        syncSegmentedThumb: () => {},
      },
      'src/modules/overlay-manager.js': { closeOverlay: () => {}, openOverlay: () => {} },
      'src/modules/terminal.js': { connectHost: () => {} },
      'src/modules/hosts.js': { refreshHosts: async () => {}, secretMask: () => '***' },
      'src/shared/host-util.js': { escapeHtml: (s) => String(s) },
      'src/shared/credential-paste.js': { classifyCloudCredential: () => null },
      'src/shared/icons.js': { icon: () => '' },
    },
    globals: {
      document: { createElement: () => row },
      CSS: { escape: (s) => String(s) },
    },
  });

  await mod.refreshCloudAccounts();
  assert.equal(accountsFetchCount, 1);
  assert.equal(typeof delHandler, 'function');
  await delHandler();
  assert.equal(accountsFetchCount, 1, '删除失败后不应无谓刷新覆盖');
  assert.deepEqual(state.cloudEditing, { id: 'acc-1' }, '删除失败不应误关正在编辑的表单');
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].kind, 'error');
  assert.match(toasts[0].msg, /EROFS/);
});

test('snippets: 挂起新增 A + 并发编辑失败交错场景，A 返回重绘不得销毁编辑器与用户草稿', async () => {
  const addGate = deferred();
  const editGate = deferred();
  let saveCalls = 0;
  let editShouldFail = true;
  const h = await fileToolsHarness('snippets', {
    invoke: async (channel, payload) => {
      if (channel !== 'settings:save') return [];
      saveCalls += 1;
      if (saveCalls === 1) {
        await addGate.promise;
        return JSON.parse(JSON.stringify(payload));
      }
      if (saveCalls === 2) {
        await editGate.promise;
        if (editShouldFail) throw new Error('EROFS: read-only');
        return JSON.parse(JSON.stringify(payload));
      }
      return JSON.parse(JSON.stringify(payload));
    },
  });
  h.state.settings.snippets = [{ name: 'old', cmd: 'df -h' }];
  h.module.renderSnippets();

  // 1) 挂起新增 A
  h.$('#snippet-name').value = 'cmd-a';
  h.$('#snippet-cmd').value = 'echo A';
  const pAdd = h.module.addSnippet();

  // 2) 同时打开 old 的行内编辑并点击保存（排在 A 后面）
  await h.$('#snippet-list').children[0].querySelector('.s-edit').fire('click');
  const editorRow = h.$('#snippet-list').children[0];
  editorRow.querySelector('.s-edit-name').value = '磁盘草稿';
  editorRow.querySelector('.s-edit-cmd').value = 'df -hT';
  const pEdit = editorRow.querySelector('.s-save').fire('click');

  // 3) A 先成功返回并触发重绘：编辑器和草稿必须保留，不得消失
  addGate.resolve();
  await pAdd;
  assert.equal(h.$('#snippet-list').children.length, 2, '列表应已包含 A');
  const rowAfterAdd = h.$('#snippet-list').children[0];
  assert.ok(rowAfterAdd.classList.contains('editing'), 'A 重绘后 old 必须保持编辑态');
  assert.equal(rowAfterAdd.querySelector('.s-edit-name').value, '磁盘草稿', 'A 重绘后名称草稿必须保留');
  assert.equal(rowAfterAdd.querySelector('.s-edit-cmd').value, 'df -hT', 'A 重绘后命令草稿必须保留');

  // 4) 随后编辑保存失败：编辑器与草稿仍完整保留，按钮恢复可点，弹错误 toast，A 不丢
  editGate.resolve();
  await pEdit;
  const rowAfterFail = h.$('#snippet-list').children[0];
  assert.ok(rowAfterFail.classList.contains('editing'), '编辑失败后编辑器不得消失');
  assert.equal(rowAfterFail.querySelector('.s-edit-name').value, '磁盘草稿', '编辑失败后名称草稿完整保留');
  assert.equal(rowAfterFail.querySelector('.s-edit-cmd').value, 'df -hT', '编辑失败后命令草稿完整保留');
  assert.equal(rowAfterFail.querySelector('.s-save').disabled, false, '失败后保存按钮恢复可重试');
  assert.deepEqual(h.state.settings.snippets.map((s) => s.name), ['old', 'cmd-a']);
  assert.ok(h.toasts.some(([msg, kind]) => kind === 'error' && msg.includes('EROFS')));

  // 5) 恢复可写后点击保存：成功提交并退出编辑态
  editShouldFail = false;
  await rowAfterFail.querySelector('.s-save').fire('click');
  const finalRow = h.$('#snippet-list').children[0];
  assert.equal(finalRow.classList.contains('editing'), false, '编辑成功后才关闭编辑器');
  assert.equal(finalRow.querySelector('.s-name').textContent, '磁盘草稿');
  assert.deepEqual(h.state.settings.snippets.map((s) => s.name), ['磁盘草稿', 'cmd-a']);
});

test('snippets + settings: 迟到的其他设置响应不得覆盖已提交常用命令（保留原条目 + A + B）', async () => {
  // Part A: 即使外部直接用含旧 snippets 的完整 settings 覆盖 state.settings，
  // snippets.js 维护的权威已提交基线仍完整保留 A，随后新增 B 得到 [orig, A, B]
  const savedBatches = [];
  const h = await fileToolsHarness('snippets', {
    invoke: async (channel, payload) => {
      if (channel !== 'settings:save') return [];
      const cloned = JSON.parse(JSON.stringify(payload));
      savedBatches.push(cloned.snippets);
      return { terminal: { fontSize: 14 }, snippets: cloned.snippets };
    },
  });
  h.state.settings.snippets = [{ name: 'orig', cmd: 'uptime', parameterized: false }];

  h.$('#snippet-name').value = 'cmd-a';
  h.$('#snippet-cmd').value = 'echo A';
  await h.module.addSnippet();
  assert.deepEqual(h.state.settings.snippets.map((s) => s.name), ['orig', 'cmd-a']);

  // 模拟其他设置请求的迟到旧响应覆盖 state.settings（其中 snippets 仍为 [orig]）
  h.state.settings = { terminal: { fontSize: 16 }, snippets: [{ name: 'orig', cmd: 'uptime', parameterized: false }] };

  // 再新增 B：必须基于权威基线 [orig, cmd-a] 构造 [orig, cmd-a, cmd-b]
  h.$('#snippet-name').value = 'cmd-b';
  h.$('#snippet-cmd').value = 'echo B';
  await h.module.addSnippet();
  assert.deepEqual(savedBatches.at(-1).map((s) => s.name), ['orig', 'cmd-a', 'cmd-b']);
  assert.deepEqual(h.state.settings.snippets.map((s) => s.name), ['orig', 'cmd-a', 'cmd-b']);

  // Part B: 真实 settings.js 的 saveTermSettings 在途时发生 snippets 更新，
  // 迟到的 settings:save 响应经 mergeSettingsPreservingSnippets 保留最新 snippets
  const { makeEnv } = await import('./helpers/settings-behavior-env.mjs');
  const termGate = deferred();
  const env = await makeEnv({
    settings: {
      terminal: { fontSize: 14 },
      snippets: [{ name: 'orig', cmd: 'uptime' }],
    },
    onSave: async (_patch, merged) => {
      const staleSnapshot = JSON.parse(JSON.stringify(merged));
      await termGate.promise;
      return staleSnapshot;
    },
  });
  env.mod.bindSettings();
  env.mod.openSettings('terminal');
  env.byId('term-fontsize').value = '16';
  const savingTerm = env.mod.saveTermSettings();

  // 终端保存尚未返回，常用命令已提交 A 更新 state.settings.snippets
  env.state.settings = {
    ...env.state.settings,
    snippets: [{ name: 'orig', cmd: 'uptime' }, { name: 'cmd-a', cmd: 'echo A' }],
  };

  termGate.resolve();
  await savingTerm;
  assert.equal(env.state.settings.terminal.fontSize, 16, '终端新设置应落到 state.settings');
  assert.deepEqual(
    env.state.settings.snippets.map((s) => s.name),
    ['orig', 'cmd-a'],
    '迟到的终端设置响应不得把已提交的 snippets 回退到旧快照',
  );
});

test('cloud: 删除云账号后清理旧 cloudResults 并拒绝写入悬空账号引用', async () => {
  const toasts = [];
  const delHandlers = new Map();
  let accounts = [
    { id: 'acc-1', vendor: 'tencent', label: '旧账号', keyId: 'AK1' },
    { id: 'acc-2', vendor: 'aliyun', label: '保留账号', keyId: 'AK2' },
  ];
  let hostSaveCalls = 0;
  let backendRejectAcc2 = false;
  const tbodyChildren = [];
  const mkRow = () => {
    const row = {
      className: '',
      classList: { add() {}, remove() {}, toggle() {} },
      dataset: {},
      innerHTML: '',
      querySelector: (sel) => ({
        disabled: false,
        className: '',
        classList: { remove() {}, add() {} },
        addEventListener: (_evt, fn) => {
          if (sel === '.ca-del') delHandlers.set(row.dataset.accountId, fn);
        },
      }),
    };
    return row;
  };
  const tbody = {
    innerHTML: '',
    appendChild(child) { tbodyChildren.push(child); },
    querySelectorAll() { return []; },
  };
  const tableHidden = { hidden: false };
  const els = {
    '#cloud-accounts': { innerHTML: '', appendChild() {}, after() {}, querySelector: () => null },
    '#cloud-account-empty': { classList: { toggle() {} } },
    '#cloud-account-form': null,
    '#cloud-fetch-all': { disabled: false },
    '#cloud-tbody': tbody,
    '#cloud-table': { classList: { add() { tableHidden.hidden = true; }, remove() { tableHidden.hidden = false; } } },
    '#cloud-count': { textContent: '' },
    '#cloud-status': { textContent: '' },
    '#btn-cloud-import-selected': { classList: { toggle() {}, add() {} } },
  };
  const inst1 = { name: 'web-1', host: '1.1.1.1', port: 22, username: 'root', state: 'RUNNING', cloud: { accountId: 'acc-1', provider: 'cvm', region: 'ap-shanghai', instanceId: 'ins-1' } };
  const inst2 = { name: 'db-2', host: '2.2.2.2', port: 22, username: 'root', state: 'RUNNING', cloud: { accountId: 'acc-2', provider: 'aliyun', region: 'cn-hangzhou', instanceId: 'ins-2' } };
  const state = {
    cloudAccounts: [],
    cloudEditing: null,
    cloudResults: [inst1, inst2],
  };

  const mod = await loadModule('src/modules/cloud.js', {
    stubs: {
      'src/modules/core.js': {
        $: (sel) => els[sel] || null,
        PROVIDER_LABEL: { tencent: '腾讯云', aliyun: '阿里云', cvm: '腾讯云' },
        api: async (channel, payload) => {
          if (channel === 'cloud:accounts') return { accounts: accounts.map((a) => ({ ...a })) };
          if (channel === 'cloud:deleteAccount') {
            accounts = accounts.filter((a) => a.id !== payload.id);
            return { ok: true };
          }
          if (channel === 'hosts:save') {
            hostSaveCalls += 1;
            if (backendRejectAcc2 && payload?.cloud?.accountId === 'acc-2') {
              throw new Error('关联的云账号已删除，请刷新云主机列表');
            }
            return { id: 'h-new' };
          }
          return null;
        },
        askConfirm: async () => true,
        closeModal: () => {},
        state,
        toast: (msg, kind) => toasts.push({ msg, kind }),
      },
      'src/modules/core/motion.js': {
        prefersReducedMotion: () => true,
        setFoldOpen: () => {},
        syncSegmentedThumb: () => {},
      },
      'src/modules/overlay-manager.js': { closeOverlay: () => {}, openOverlay: () => {} },
      'src/modules/terminal.js': { connectHost: () => {} },
      'src/modules/hosts.js': { refreshHosts: async () => {}, secretMask: () => '***' },
      'src/shared/host-util.js': { escapeHtml: (s) => String(s) },
      'src/shared/credential-paste.js': { classifyCloudCredential: () => null },
      'src/shared/icons.js': { icon: () => '' },
    },
    globals: {
      document: { createElement: () => mkRow() },
      CSS: { escape: (s) => String(s) },
    },
  });

  await mod.refreshCloudAccounts();
  assert.equal(state.cloudResults.length, 2);

  // 删除 acc-1 后，属于 acc-1 的旧发现条目立即被清除，仅保留 acc-2
  const delAcc1 = delHandlers.get('acc-1');
  assert.equal(typeof delAcc1, 'function');
  await delAcc1();
  assert.deepEqual(state.cloudResults.map((it) => it.cloud.accountId), ['acc-2']);

  // 尝试导入已删账号 acc-1 的旧实例：在前端即被拦截，绝不发 hosts:save 写入悬空引用
  await assert.rejects(() => mod.importInstance(inst1), /关联的云账号已删除/);
  assert.equal(hostSaveCalls, 0, '已删账号的旧实例不得发送 hosts:save');

  // 若后端返回账号已删除错误（例如并发删除），前端正确抛错提示并同步清理该账号旧发现条目
  backendRejectAcc2 = true;
  await assert.rejects(() => mod.importInstance(inst2), /关联的云账号已删除/);
  assert.equal(hostSaveCalls, 1);
  assert.equal(state.cloudResults.length, 0, '后端报账号已删除后应同步清理该账号的旧发现条目');
});

test('snippets: 两条同内容命令，编辑第 2 条时删除第 1 条不得误清第 2 条编辑草稿', async () => {
  const h = await fileToolsHarness('snippets', {
    invoke: async (channel, payload) => (channel === 'settings:save' ? JSON.parse(JSON.stringify(payload)) : []),
  });
  h.state.settings.snippets = [
    { name: 'dup', cmd: 'df -h' },
    { name: 'dup', cmd: 'df -h' },
  ];
  h.module.renderSnippets();

  // 进入第 2 条（index 1）的行内编辑并输入草稿
  await h.$('#snippet-list').children[1].querySelector('.s-edit').fire('click');
  const secondEditor = h.$('#snippet-list').children[1];
  assert.ok(secondEditor.classList.contains('editing'));
  secondEditor.querySelector('.s-edit-name').value = '第2条草稿';
  await secondEditor.querySelector('.s-edit-name').fire('input');
  secondEditor.querySelector('.s-edit-cmd').value = 'df -hT';
  await secondEditor.querySelector('.s-edit-cmd').fire('input');

  // 删除第 1 条（index 0，与第 2 条内容完全相同）
  await h.$('#snippet-list').children[0].querySelector('.s-del').fire('click', { stopPropagation() {} });

  // 列表仅剩原来的第 2 条（现在前移到 index 0），且必须保持编辑态与完整草稿
  assert.equal(h.$('#snippet-list').children.length, 1);
  const remaining = h.$('#snippet-list').children[0];
  assert.ok(remaining.classList.contains('editing'), '删除第 1 条不得误清第 2 条的编辑会话');
  assert.equal(remaining.querySelector('.s-edit-name').value, '第2条草稿');
  assert.equal(remaining.querySelector('.s-edit-cmd').value, 'df -hT');

  // 继续保存第 2 条草稿成功生效
  await remaining.querySelector('.s-save').fire('click');
  assert.equal(h.$('#snippet-list').children[0].classList.contains('editing'), false);
  assert.deepEqual(JSON.parse(JSON.stringify(h.state.settings.snippets)), [{ name: '第2条草稿', cmd: 'df -hT' }]);
});

test('snippets: 迟到的常用命令提交响应只发布 snippets 字段，不回退已更新的其他设置（如字号 16）', async () => {
  const snipGate = deferred();
  const h = await fileToolsHarness('snippets', {
    invoke: async (channel, payload) => {
      if (channel !== 'settings:save') return [];
      await snipGate.promise;
      // 模拟迟到响应中携带的是旧终端字号 14
      return { terminal: { fontSize: 14, theme: 'nebula' }, snippets: JSON.parse(JSON.stringify(payload.snippets)) };
    },
  });
  h.state.settings = { terminal: { fontSize: 14, theme: 'nebula' }, snippets: [{ name: 'orig', cmd: 'uptime' }] };

  // 发起常用命令新增（挂起）
  h.$('#snippet-name').value = 'cmd-a';
  h.$('#snippet-cmd').value = 'echo A';
  const pAdd = h.module.addSnippet();

  // 在常用命令响应返回前，终端字号已先保存并更新为 16
  h.state.settings = { ...h.state.settings, terminal: { fontSize: 16, theme: 'light' } };

  // 迟到的常用命令响应到达：只能更新 snippets，绝不能把字号回退回 14
  snipGate.resolve();
  await pAdd;
  assert.equal(h.state.settings.terminal.fontSize, 16, '迟到常用命令响应不得覆盖终端字号');
  assert.equal(h.state.settings.terminal.theme, 'light', '迟到常用命令响应不得覆盖主题设置');
  assert.deepEqual(h.state.settings.snippets.map((s) => s.name), ['orig', 'cmd-a']);
});

test('cloud: 删除并刷新账号后，迟到的 cloud:fetchAll 响应不回填已删账号实例', async () => {
  const fetchGate = deferred();
  const delHandlers = new Map();
  let accounts = [
    { id: 'acc-1', vendor: 'tencent', label: '待删账号', keyId: 'AK1' },
    { id: 'acc-2', vendor: 'aliyun', label: '留存账号', keyId: 'AK2' },
  ];
  const mkRow = () => {
    const row = {
      className: '',
      classList: { add() {}, remove() {}, toggle() {} },
      dataset: {},
      innerHTML: '',
      querySelector: (sel) => ({
        disabled: false,
        className: '',
        classList: { remove() {}, add() {} },
        addEventListener: (_evt, fn) => {
          if (sel === '.ca-del') delHandlers.set(row.dataset.accountId, fn);
        },
      }),
    };
    return row;
  };
  const tableClasses = new Set();
  const els = {
    '#cloud-accounts': { innerHTML: '', appendChild() {}, after() {}, querySelector: () => null },
    '#cloud-account-empty': { classList: { toggle() {} } },
    '#cloud-account-form': null,
    '#cloud-fetch-all': { disabled: false },
    '#btn-cloud-fetch': { disabled: false },
    '#cloud-errors': { classList: { add() {}, remove() {} }, innerHTML: '' },
    '#cloud-tbody': { innerHTML: '', appendChild() {}, querySelectorAll() { return []; } },
    '#cloud-table': { classList: { add(c) { tableClasses.add(c); }, remove(c) { tableClasses.delete(c); } } },
    '#cloud-count': { textContent: '' },
    '#cloud-status': { textContent: '' },
    '#btn-cloud-import-selected': { classList: { toggle() {}, add() {} } },
  };
  const state = { cloudAccounts: [], cloudEditing: null, cloudResults: [] };
  const inst1 = { name: 'deleted-vm', host: '1.1.1.1', port: 22, username: 'root', state: 'RUNNING', cloud: { accountId: 'acc-1', provider: 'cvm', region: 'ap-shanghai', instanceId: 'ins-1' } };
  const inst2 = { name: 'kept-vm', host: '2.2.2.2', port: 22, username: 'root', state: 'RUNNING', cloud: { accountId: 'acc-2', provider: 'aliyun', region: 'cn-hangzhou', instanceId: 'ins-2' } };

  const mod = await loadModule('src/modules/cloud.js', {
    stubs: {
      'src/modules/core.js': {
        $: (sel) => els[sel] || null,
        PROVIDER_LABEL: { tencent: '腾讯云', aliyun: '阿里云', cvm: '腾讯云' },
        api: async (channel, payload) => {
          if (channel === 'cloud:accounts') return { accounts: accounts.map((a) => ({ ...a })) };
          if (channel === 'cloud:deleteAccount') {
            accounts = accounts.filter((a) => a.id !== payload.id);
            return { ok: true };
          }
          if (channel === 'cloud:fetchAll') {
            await fetchGate.promise;
            return { instances: [inst1, inst2], errors: [] };
          }
          return null;
        },
        askConfirm: async () => true,
        closeModal: () => {},
        state,
        toast: () => {},
      },
      'src/modules/core/motion.js': {
        prefersReducedMotion: () => true,
        setFoldOpen: () => {},
        syncSegmentedThumb: () => {},
      },
      'src/modules/overlay-manager.js': { closeOverlay: () => {}, openOverlay: () => {} },
      'src/modules/terminal.js': { connectHost: () => {} },
      'src/modules/hosts.js': { refreshHosts: async () => {}, secretMask: () => '***' },
      'src/shared/host-util.js': { escapeHtml: (s) => String(s) },
      'src/shared/credential-paste.js': { classifyCloudCredential: () => null },
      'src/shared/icons.js': { icon: () => '' },
    },
    globals: {
      document: { createElement: () => mkRow() },
      CSS: { escape: (s) => String(s) },
    },
  });

  await mod.refreshCloudAccounts();
  // 1) 发起 fetchAll（挂起）
  const pFetch = mod.cloudFetchAll();

  // 2) 拉取未返回时删除 acc-1 并刷新账号列表
  await delHandlers.get('acc-1')();
  assert.deepEqual(state.cloudAccounts.map((a) => a.id), ['acc-2']);

  // 3) 迟到的 fetchAll 响应携带 [inst1(acc-1), inst2(acc-2)] 到达：必须过滤掉已删 acc-1
  fetchGate.resolve();
  await pFetch;
  assert.deepEqual(state.cloudResults.map((it) => it.cloud.accountId), ['acc-2'], '已删账号的实例不得被迟到 fetchAll 回填');
  assert.equal(els['#cloud-status'].textContent, '获取到 1 台实例(按地域分组)');
  assert.equal(els['#cloud-count'].textContent, '共 1 台，已选 0 台');
});

test('snippets: 3 条同内容命令，编辑第 3 条并连续排队删除第 1 条和第 2 条，只剩第 3 条且草稿完整保留', async () => {
  const gates = [deferred(), deferred()];
  let delIdx = 0;
  const payloads = [];
  const h = await fileToolsHarness('snippets', {
    invoke: async (channel, payload) => {
      if (channel !== 'settings:save') return [];
      const cloned = JSON.parse(JSON.stringify(payload));
      payloads.push(cloned.snippets);
      if (delIdx < gates.length) await gates[delIdx++].promise;
      return cloned;
    },
  });
  h.state.settings.snippets = [
    { name: 'dup', cmd: 'df -h' },
    { name: 'dup', cmd: 'df -h' },
    { name: 'dup', cmd: 'df -h' },
  ];
  h.module.renderSnippets();

  // 进入第 3 条（index 2）的行内编辑并输入草稿
  await h.$('#snippet-list').children[2].querySelector('.s-edit').fire('click');
  const thirdEditor = h.$('#snippet-list').children[2];
  assert.ok(thirdEditor.classList.contains('editing'));
  thirdEditor.querySelector('.s-edit-name').value = '第3条草稿';
  await thirdEditor.querySelector('.s-edit-name').fire('input');
  thirdEditor.querySelector('.s-edit-cmd').value = 'df -hT';
  await thirdEditor.querySelector('.s-edit-cmd').fire('input');

  // 连续点击删除第 1 条和第 2 条（第 1 条尚未返回就点第 2 条）
  const pDel1 = h.$('#snippet-list').children[0].querySelector('.s-del').fire('click', { stopPropagation() {} });
  const pDel2 = h.$('#snippet-list').children[1].querySelector('.s-del').fire('click', { stopPropagation() {} });

  gates[0].resolve();
  await pDel1;
  gates[1].resolve();
  await pDel2;

  // 只剩第 3 条（现位于 index 0），且仍保持编辑态与完整草稿，发送后端的 payload 也不含任何前端内部 id 字段
  assert.equal(h.$('#snippet-list').children.length, 1);
  const remaining = h.$('#snippet-list').children[0];
  assert.ok(remaining.classList.contains('editing'), '连续删除前两条绝不得误删第 3 条或清空其编辑态');
  assert.equal(remaining.querySelector('.s-edit-name').value, '第3条草稿');
  assert.equal(remaining.querySelector('.s-edit-cmd').value, 'df -hT');
  for (const list of payloads) {
    for (const item of list) {
      assert.equal('entryId' in item, false, '前端运行时 ID 不得泄漏到后端 payload');
      assert.equal('id' in item, false, '不得向 snippet 对象注入额外 id 字段');
    }
  }

  // 保存第 3 条草稿成功生效
  await remaining.querySelector('.s-save').fire('click');
  assert.equal(h.$('#snippet-list').children[0].classList.contains('editing'), false);
  assert.deepEqual(JSON.parse(JSON.stringify(h.state.settings.snippets)), [{ name: '第3条草稿', cmd: 'df -hT' }]);
});

test('cloud: 删除成功但挂起 cloud:accounts 刷新时，放行迟到的 cloud:fetchAll 不回填已删账号实例', async () => {
  const fetchGate = deferred();
  const refreshStarted = deferred();
  const refreshGate = deferred();
  const delHandlers = new Map();
  let accounts = [
    { id: 'acc-1', vendor: 'tencent', label: '待删账号', keyId: 'AK1' },
    { id: 'acc-2', vendor: 'aliyun', label: '留存账号', keyId: 'AK2' },
  ];
  let accountFetchCalls = 0;
  const mkRow = () => {
    const row = {
      className: '',
      classList: { add() {}, remove() {}, toggle() {} },
      dataset: {},
      innerHTML: '',
      querySelector: (sel) => ({
        disabled: false,
        className: '',
        classList: { remove() {}, add() {} },
        addEventListener: (_evt, fn) => {
          if (sel === '.ca-del') delHandlers.set(row.dataset.accountId, fn);
        },
      }),
    };
    return row;
  };
  const els = {
    '#cloud-accounts': { innerHTML: '', appendChild() {}, after() {}, querySelector: () => null },
    '#cloud-account-empty': { classList: { toggle() {} } },
    '#cloud-account-form': null,
    '#cloud-fetch-all': { disabled: false },
    '#btn-cloud-fetch': { disabled: false },
    '#cloud-errors': { classList: { add() {}, remove() {} }, innerHTML: '' },
    '#cloud-tbody': { innerHTML: '', appendChild() {}, querySelectorAll() { return []; } },
    '#cloud-table': { classList: { add() {}, remove() {} } },
    '#cloud-count': { textContent: '' },
    '#cloud-status': { textContent: '' },
    '#btn-cloud-import-selected': { classList: { toggle() {}, add() {} } },
  };
  const state = { cloudAccounts: [], cloudEditing: null, cloudResults: [] };
  const inst1 = { name: 'deleted-vm', host: '1.1.1.1', port: 22, username: 'root', state: 'RUNNING', cloud: { accountId: 'acc-1', provider: 'cvm', region: 'ap-shanghai', instanceId: 'ins-1' } };
  const inst2 = { name: 'kept-vm', host: '2.2.2.2', port: 22, username: 'root', state: 'RUNNING', cloud: { accountId: 'acc-2', provider: 'aliyun', region: 'cn-hangzhou', instanceId: 'ins-2' } };

  const mod = await loadModule('src/modules/cloud.js', {
    stubs: {
      'src/modules/core.js': {
        $: (sel) => els[sel] || null,
        PROVIDER_LABEL: { tencent: '腾讯云', aliyun: '阿里云', cvm: '腾讯云' },
        api: async (channel, payload) => {
          if (channel === 'cloud:accounts') {
            accountFetchCalls += 1;
            if (accountFetchCalls >= 2) {
              refreshStarted.resolve();
              await refreshGate.promise;
            }
            return { accounts: accounts.map((a) => ({ ...a })) };
          }
          if (channel === 'cloud:deleteAccount') {
            accounts = accounts.filter((a) => a.id !== payload.id);
            return { ok: true };
          }
          if (channel === 'cloud:fetchAll') {
            await fetchGate.promise;
            return { instances: [inst1, inst2], errors: [] };
          }
          return null;
        },
        askConfirm: async () => true,
        closeModal: () => {},
        state,
        toast: () => {},
      },
      'src/modules/core/motion.js': {
        prefersReducedMotion: () => true,
        setFoldOpen: () => {},
        syncSegmentedThumb: () => {},
      },
      'src/modules/overlay-manager.js': { closeOverlay: () => {}, openOverlay: () => {} },
      'src/modules/terminal.js': { connectHost: () => {} },
      'src/modules/hosts.js': { refreshHosts: async () => {}, secretMask: () => '***' },
      'src/shared/host-util.js': { escapeHtml: (s) => String(s) },
      'src/shared/credential-paste.js': { classifyCloudCredential: () => null },
      'src/shared/icons.js': { icon: () => '' },
    },
    globals: {
      document: { createElement: () => mkRow() },
      CSS: { escape: (s) => String(s) },
    },
  });

  await mod.refreshCloudAccounts();
  // 1) 发起 fetchAll（挂起）
  const pFetch = mod.cloudFetchAll();

  // 2) 删除 acc-1：cloud:deleteAccount 立即成功，随后的 cloud:accounts 刷新已发出并保持挂起
  const pDel = delHandlers.get('acc-1')();
  await refreshStarted.promise;
  assert.deepEqual(state.cloudAccounts.map((a) => a.id), ['acc-2'], 'deleteAccount 成功后必须立刻移除本地 state.cloudAccounts 中的已删账号');

  // 3) 在 cloud:accounts 刷新仍挂起期间，放行迟到的 cloud:fetchAll 响应
  fetchGate.resolve();
  await pFetch;
  assert.deepEqual(state.cloudResults.map((it) => it.cloud.accountId), ['acc-2'], '刷新挂起期间迟到的 fetchAll 不得回填已删账号实例');

  refreshGate.resolve();
  await pDel;
  assert.deepEqual(state.cloudResults.map((it) => it.cloud.accountId), ['acc-2']);
});

test('snippets: 初始含空名称旧记录 + A/B/C，编辑 C 后连续删除 A、B 不因后端过滤空名称而偏移误删 C', async () => {
  const gates = [deferred(), deferred()];
  let delStep = 0;
  const h = await fileToolsHarness('snippets', {
    invoke: async (channel, payload) => {
      if (channel !== 'settings:save') return [];
      if (delStep < gates.length) await gates[delStep++].promise;
      // 模拟 Rust settings.rs:377 过滤掉 name.trim() 为空的旧记录
      const cleaned = (payload.snippets || []).filter((s) => String(s?.name ?? '').trim().length > 0);
      return { snippets: JSON.parse(JSON.stringify(cleaned)) };
    },
  });
  h.state.settings.snippets = [
    { name: '   ', cmd: 'echo stale-blank' },
    { name: 'A', cmd: 'echo A' },
    { name: 'B', cmd: 'echo B' },
    { name: 'C', cmd: 'echo C' },
  ];
  h.module.renderSnippets();

  // 进入 C（index 3）的行内编辑并输入草稿
  await h.$('#snippet-list').children[3].querySelector('.s-edit').fire('click');
  const cEditor = h.$('#snippet-list').children[3];
  assert.ok(cEditor.classList.contains('editing'));
  cEditor.querySelector('.s-edit-name').value = 'C-草稿';
  await cEditor.querySelector('.s-edit-name').fire('input');
  cEditor.querySelector('.s-edit-cmd').value = 'echo C-edited';
  await cEditor.querySelector('.s-edit-cmd').fire('input');

  // 连续排队删除 A（index 1）和 B（index 2）
  const pDelA = h.$('#snippet-list').children[1].querySelector('.s-del').fire('click', { stopPropagation() {} });
  const pDelB = h.$('#snippet-list').children[2].querySelector('.s-del').fire('click', { stopPropagation() {} });

  gates[0].resolve();
  await pDelA;
  gates[1].resolve();
  await pDelB;

  // 空名称旧记录、A、B 均已移除，仅剩 C 且 C 的编辑态与草稿完好无损
  assert.equal(h.$('#snippet-list').children.length, 1);
  const remaining = h.$('#snippet-list').children[0];
  assert.ok(remaining.classList.contains('editing'), 'C 必须保持编辑态不被错位误删');
  assert.equal(remaining.querySelector('.s-edit-name').value, 'C-草稿');
  assert.equal(remaining.querySelector('.s-edit-cmd').value, 'echo C-edited');

  // 提交 C 的草稿成功保存
  await remaining.querySelector('.s-save').fire('click');
  assert.equal(h.$('#snippet-list').children[0].classList.contains('editing'), false);
  assert.deepEqual(JSON.parse(JSON.stringify(h.state.settings.snippets)), [{ name: 'C-草稿', cmd: 'echo C-edited' }]);
});

test('snippets: 含 U+0085 前导空白的旧记录 [A, "\\u0085B", C] 连续删除 A 和 B 后稳定 ID 不丢失、最终只剩 C', async () => {
  const gates = [deferred(), deferred()];
  let step = 0;
  const rustWsEdge = /^\p{White_Space}+|\p{White_Space}+$/gu;
  const rustClean = (list) => (list || [])
    .filter((s) => typeof s?.name === 'string' && s.name.replace(rustWsEdge, '').length > 0)
    .map((s) => ({
      name: Array.from(s.name.replace(rustWsEdge, '')).slice(0, 50).join(''),
      cmd: Array.from(typeof s.cmd === 'string' ? s.cmd : '').slice(0, 2000).join(''),
      ...(typeof s.parameterized === 'boolean' ? { parameterized: s.parameterized } : {}),
    }));

  const h = await fileToolsHarness('snippets', {
    invoke: async (channel, payload) => {
      if (channel !== 'settings:save') return [];
      if (step < gates.length) await gates[step++].promise;
      // 模拟 Rust settings.rs:377 按 Unicode White_Space 规范化，将 "\u0085B" 变为 "B"
      return { snippets: rustClean(payload.snippets) };
    },
  });
  h.state.settings.snippets = [
    { name: '\u0085', cmd: 'echo nel-only' },
    { name: 'A', cmd: 'echo A' },
    { name: '\u0085B', cmd: 'echo B' },
    { name: 'C', cmd: 'echo C' },
  ];
  h.module.renderSnippets();

  // 进入 C（index 3）的行内编辑并写草稿
  await h.$('#snippet-list').children[3].querySelector('.s-edit').fire('click');
  const cEditor = h.$('#snippet-list').children[3];
  cEditor.querySelector('.s-edit-name').value = 'C-草稿';
  await cEditor.querySelector('.s-edit-name').fire('input');

  // 连续排队删除 A（index 1）与 "\u0085B"（index 2）
  const pDelA = h.$('#snippet-list').children[1].querySelector('.s-del').fire('click', { stopPropagation() {} });
  const pDelB = h.$('#snippet-list').children[2].querySelector('.s-del').fire('click', { stopPropagation() {} });

  gates[0].resolve();
  await pDelA;
  // 第一次保存后：纯 "\u0085" 被过滤，"\u0085B" 被规范化为 "B" 但必须保留原 entryId，使排队中的删除 B 精确命中
  assert.deepEqual(h.state.settings.snippets.map((s) => s.name), ['B', 'C']);

  gates[1].resolve();
  await pDelB;
  assert.deepEqual(h.state.settings.snippets.map((s) => s.name), ['C'], '连续删除 A 和 "\\u0085B" 后必须只剩 C');
  assert.equal(h.$('#snippet-list').children.length, 1);
  assert.ok(h.$('#snippet-list').children[0].classList.contains('editing'), 'C 的编辑态与稳定 ID 必须完好保留');
  assert.equal(h.$('#snippet-list').children[0].querySelector('.s-edit-name').value, 'C-草稿');
});

test('snippets: 名称为 49个😀 + \\u0085 + B 被后端先 trim 再截断为 50 码点时，不对响应二次 trim 且连续删除 A 与该条目不丢 ID', async () => {
  const gates = [deferred(), deferred()];
  let step = 0;
  const rustWsEdge = /^\p{White_Space}+|\p{White_Space}+$/gu;
  const rustClean = (list) => (list || [])
    .filter((s) => typeof s?.name === 'string' && s.name.replace(rustWsEdge, '').length > 0)
    .map((s) => ({
      // 严格按 Rust settings.rs:383 顺序：先 trim，再 chars().take(50)，绝不二次 trim
      name: Array.from(s.name.replace(rustWsEdge, '')).slice(0, 50).join(''),
      cmd: Array.from(typeof s.cmd === 'string' ? s.cmd : '').slice(0, 2000).join(''),
      ...(typeof s.parameterized === 'boolean' ? { parameterized: s.parameterized } : {}),
    }));

  const trickyName = '😀'.repeat(49) + '\u0085B';
  const expectedAfterFirstSave = '😀'.repeat(49) + '\u0085';

  const h = await fileToolsHarness('snippets', {
    invoke: async (channel, payload) => {
      if (channel !== 'settings:save') return [];
      if (step < gates.length) await gates[step++].promise;
      return { snippets: rustClean(payload.snippets) };
    },
  });
  h.state.settings.snippets = [
    { name: 'A', cmd: 'echo A' },
    { name: trickyName, cmd: 'echo tricky' },
    { name: 'C', cmd: 'echo C' },
  ];
  h.module.renderSnippets();

  // 进入 C（index 2）的行内编辑并写草稿
  await h.$('#snippet-list').children[2].querySelector('.s-edit').fire('click');
  const cEditor = h.$('#snippet-list').children[2];
  cEditor.querySelector('.s-edit-name').value = 'C-草稿';
  await cEditor.querySelector('.s-edit-name').fire('input');

  // 连续排队删除 A（index 0）和 trickyName（index 1）
  const pDelA = h.$('#snippet-list').children[0].querySelector('.s-del').fire('click', { stopPropagation() {} });
  const pDelTricky = h.$('#snippet-list').children[1].querySelector('.s-del').fire('click', { stopPropagation() {} });

  gates[0].resolve();
  await pDelA;
  assert.deepEqual(
    h.state.settings.snippets.map((s) => s.name),
    [expectedAfterFirstSave, 'C'],
    '第一次保存后后端截断保留末尾 \\u0085',
  );

  gates[1].resolve();
  await pDelTricky;
  assert.deepEqual(
    h.state.settings.snippets.map((s) => s.name),
    ['C'],
    '不对后端返回项二次 trim，排队中的删除必须精确命中 tricky 条目，最终只剩 C',
  );
  assert.equal(h.$('#snippet-list').children.length, 1);
  assert.ok(h.$('#snippet-list').children[0].classList.contains('editing'), 'C 的编辑态与草稿完好保留');
  assert.equal(h.$('#snippet-list').children[0].querySelector('.s-edit-name').value, 'C-草稿');
});

test('cloud: 删除前挂起的旧 cloud:accounts 晚到时按世代号丢弃，不得写回已删账号导致 fetchAll 回填', async () => {
  const oldRefreshGate = deferred();
  const newRefreshStarted = deferred();
  const newRefreshGate = deferred();
  const fetchGate = deferred();
  const delHandlers = new Map();
  let accounts = [
    { id: 'acc-1', vendor: 'tencent', label: '待删账号', keyId: 'AK1' },
    { id: 'acc-2', vendor: 'aliyun', label: '留存账号', keyId: 'AK2' },
  ];
  let accountCalls = 0;
  const mkRow = () => {
    const row = {
      className: '',
      classList: { add() {}, remove() {}, toggle() {} },
      dataset: {},
      innerHTML: '',
      querySelector: (sel) => ({
        disabled: false,
        className: '',
        classList: { remove() {}, add() {} },
        addEventListener: (_evt, fn) => {
          if (sel === '.ca-del') delHandlers.set(row.dataset.accountId, fn);
        },
      }),
    };
    return row;
  };
  const els = {
    '#cloud-accounts': { innerHTML: '', appendChild() {}, after() {}, querySelector: () => null },
    '#cloud-account-empty': { classList: { toggle() {} } },
    '#cloud-account-form': null,
    '#cloud-fetch-all': { disabled: false },
    '#btn-cloud-fetch': { disabled: false },
    '#cloud-errors': { classList: { add() {}, remove() {} }, innerHTML: '' },
    '#cloud-tbody': { innerHTML: '', appendChild() {}, querySelectorAll() { return []; } },
    '#cloud-table': { classList: { add() {}, remove() {} } },
    '#cloud-count': { textContent: '' },
    '#cloud-status': { textContent: '' },
    '#btn-cloud-import-selected': { classList: { toggle() {}, add() {} } },
  };
  const state = { cloudAccounts: [], cloudEditing: null, cloudResults: [] };
  const inst1 = { name: 'deleted-vm', host: '1.1.1.1', port: 22, username: 'root', state: 'RUNNING', cloud: { accountId: 'acc-1', provider: 'cvm', region: 'ap-shanghai', instanceId: 'ins-1' } };
  const inst2 = { name: 'kept-vm', host: '2.2.2.2', port: 22, username: 'root', state: 'RUNNING', cloud: { accountId: 'acc-2', provider: 'aliyun', region: 'cn-hangzhou', instanceId: 'ins-2' } };

  const mod = await loadModule('src/modules/cloud.js', {
    stubs: {
      'src/modules/core.js': {
        $: (sel) => els[sel] || null,
        PROVIDER_LABEL: { tencent: '腾讯云', aliyun: '阿里云', cvm: '腾讯云' },
        api: async (channel, payload) => {
          if (channel === 'cloud:accounts') {
            accountCalls += 1;
            const snapshot = accounts.map((a) => ({ ...a }));
            if (accountCalls === 2) {
              // 删除前发起的旧刷新：持有删除前快照 [acc-1, acc-2] 并挂起
              await oldRefreshGate.promise;
              return { accounts: snapshot };
            }
            if (accountCalls === 3) {
              // 删除后发起的新刷新：同样挂起
              newRefreshStarted.resolve();
              await newRefreshGate.promise;
              return { accounts: accounts.map((a) => ({ ...a })) };
            }
            return { accounts: snapshot };
          }
          if (channel === 'cloud:deleteAccount') {
            accounts = accounts.filter((a) => a.id !== payload.id);
            return { ok: true };
          }
          if (channel === 'cloud:fetchAll') {
            await fetchGate.promise;
            return { instances: [inst1, inst2], errors: [] };
          }
          return null;
        },
        askConfirm: async () => true,
        closeModal: () => {},
        state,
        toast: () => {},
      },
      'src/modules/core/motion.js': {
        prefersReducedMotion: () => true,
        setFoldOpen: () => {},
        syncSegmentedThumb: () => {},
      },
      'src/modules/overlay-manager.js': { closeOverlay: () => {}, openOverlay: () => {} },
      'src/modules/terminal.js': { connectHost: () => {} },
      'src/modules/hosts.js': { refreshHosts: async () => {}, secretMask: () => '***' },
      'src/shared/host-util.js': { escapeHtml: (s) => String(s) },
      'src/shared/credential-paste.js': { classifyCloudCredential: () => null },
      'src/shared/icons.js': { icon: () => '' },
    },
    globals: {
      document: { createElement: () => mkRow() },
      CSS: { escape: (s) => String(s) },
    },
  });

  // 初始加载 [acc-1, acc-2]
  await mod.refreshCloudAccounts();

  // 1) 发起旧的 cloud:accounts 刷新（挂起，持有 [acc-1, acc-2]）和 cloud:fetchAll（挂起）
  const pOldRefresh = mod.refreshCloudAccounts();
  const pFetch = mod.cloudFetchAll();

  // 2) 删除 acc-1，删除成功并挂起删除后的新刷新
  const pDel = delHandlers.get('acc-1')();
  await newRefreshStarted.promise;
  assert.deepEqual(state.cloudAccounts.map((a) => a.id), ['acc-2']);

  // 3) 先放行删除前的旧 cloud:accounts 刷新：世代号已过期，绝不得写回 acc-1
  oldRefreshGate.resolve();
  await pOldRefresh;
  assert.deepEqual(state.cloudAccounts.map((a) => a.id), ['acc-2'], '过期 cloud:accounts 响应不得写回已删账号');

  // 4) 再放行迟到的 cloud:fetchAll：acc-1 仍不在 state.cloudAccounts 中，不得回填 inst1
  fetchGate.resolve();
  await pFetch;
  assert.deepEqual(state.cloudResults.map((it) => it.cloud.accountId), ['acc-2'], '迟到 fetchAll 不得回填已删账号实例');

  newRefreshGate.resolve();
  await pDel;
  assert.deepEqual(state.cloudAccounts.map((a) => a.id), ['acc-2']);
  assert.deepEqual(state.cloudResults.map((it) => it.cloud.accountId), ['acc-2']);
});
