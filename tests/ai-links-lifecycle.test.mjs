// 范围替换 / 首连清空 的控制器级时序验收：加载真实 ai-agent-run/scope-controller + 真实 ai-links，
// 只把 core / 界面 / 编辑器桥桩掉；用可挂起的 ssh:connect 覆盖「第一次选择还在建链时又换范围」。
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { loadVmGraph } from './helpers/vm-graph.mjs';

const HOSTS = [
  { id: 'h1', name: 'web-a', host: '10.0.0.1', user: 'root', port: 22 },
  { id: 'h2', name: 'db-b', host: '10.0.0.2', user: 'deploy', port: 22 },
  { id: 'h3', name: 'cache-c', host: '10.0.0.3', user: 'root', port: 22 },
];

const tick = () => new Promise((r) => setTimeout(r, 0));
async function waitFor(check, timeoutMs = 800) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('waitFor timeout');
}

async function boot() {
  const calls = [];
  const state = {
    hosts: HOSTS.map((h) => ({ ...h })),
    sessions: new Map(),
    aiLinks: new Map(),
    aiThreads: new Map(),
    settings: { ai: { defaultExecMode: 'auto' } },
    activeThreadId: null,
  };
  let seq = 0;
  const backend = { liveSids: new Set(), pendingConnects: [], holdConnects: false };
  const api = (channel, args = {}) => {
    calls.push({ channel, args });
    if (channel === 'ssh:connect') {
      if (backend.holdConnects) {
        return new Promise((resolve) => {
          backend.pendingConnects.push({
            args: { ...args },
            succeed: () => {
              backend.liveSids.add(args.sessionId);
              resolve({ ok: true, sessionId: args.sessionId });
            },
          });
        });
      }
      backend.liveSids.add(args.sessionId);
      return Promise.resolve({ ok: true, sessionId: args.sessionId });
    }
    if (channel === 'ssh:disconnect') {
      backend.liveSids.delete(args.sessionId);
      return Promise.resolve({ ok: true });
    }
    if (channel === 'ssh:probeLatency') return Promise.resolve({ latencyMs: 20 });
    return Promise.resolve({});
  };

  const context = vm.createContext({
    crypto: { randomUUID: () => `uuid-${(seq += 1)}` },
    setTimeout, clearTimeout, Date, console, Promise, Map, Set, WeakMap,
    Number, String, Array, Object, Math,
  });
  const core = new vm.SyntheticModule(['$', 'api', 'askConfirm', 'state', 'toast'], function () {
    this.setExport('$', () => null);
    this.setExport('api', api);
    this.setExport('askConfirm', async () => true);
    this.setExport('state', state);
    this.setExport('toast', () => {});
  }, { context });
  const ui = new vm.SyntheticModule(
    ['closeTargetMenu', 'createAiNoticeElement', 'renderTargetMenu', 'updateModePicker', 'updateTargetBar'],
    function () {
      for (const n of ['closeTargetMenu', 'createAiNoticeElement', 'renderTargetMenu', 'updateModePicker', 'updateTargetBar']) {
        this.setExport(n, n === 'createAiNoticeElement' ? (() => ({})) : (() => {}));
      }
    }, { context });
  const composer = new vm.SyntheticModule(
    ['getComposerChips', 'getComposerText', 'refreshComposerChipsScope', 'removeOutChips'],
    function () {
      this.setExport('getComposerChips', () => []);
      this.setExport('getComposerText', () => '');
      this.setExport('refreshComposerChipsScope', () => ({ outCount: 0, outLabels: [] }));
      this.setExport('removeOutChips', () => {});
    }, { context });
  const bridge = new vm.SyntheticModule(['bridge'], function () {
    this.setExport('bridge', {
      activeAiThread: () => state.aiThreads.get(state.activeThreadId) || null,
      threadBusy: () => false,
      refreshThreadScopeChips: () => {},
      refreshThreadUi: () => {},
      scheduleThreadPersist: () => {},
      appendToThreadView: () => {},
      focusAiInput: () => {},
    });
  }, { context });

  const { namespace: run } = await loadVmGraph('src/modules/ai-agent-run/scope-controller.js', {
    context,
    stubs: {
      '../core.js': core,
      '../ai-agent-ui.js': ui,
      '../ai-composer.js': composer,
      './bridge.js': bridge,
    },
  });
  const control = {
    holdConnects: () => { backend.holdConnects = true; },
    releaseConnects: () => { backend.holdConnects = false; },
    pendingConnects: () => backend.pendingConnects,
    liveSids: () => [...backend.liveSids],
    resolveAllConnects: () => {
      while (backend.pendingConnects.length) backend.pendingConnects.shift().succeed();
    },
  };
  return { run, state, calls, control, backend };
}

const sc = (t) => [...(t.scope || [])];

test('范围替换：第一次选择建链未完成时改成另一台，旧选择撤销且不写回范围', async () => {
  const { run, state, calls, control } = await boot();
  const thread = { id: 'range', scope: [], execMode: 'full', allowlist: [{ rule: 'x' }] };
  state.aiThreads.set(thread.id, thread);
  state.activeThreadId = thread.id;

  // 先正常连上 h1
  await run.targetMenuHandlers().onConnectHost('h1');
  assert.deepEqual(sc(thread), ['h1']);
  assert.equal(control.liveSids().length, 1);

  control.holdConnects();
  const first = run.applyScopeSelection(thread, ['h2']);
  await waitFor(() => control.pendingConnects().length === 1);
  assert.deepEqual(sc(thread), ['h1'], '第一次选择还在建链，range 尚未写 h2');

  const second = run.applyScopeSelection(thread, ['h3']);
  await waitFor(() => control.pendingConnects().length === 2);

  // 先让旧选择的 h2 迟到成功：必须只补断 h2 自身，不能把 h2 写回范围
  control.pendingConnects().shift().succeed();
  await tick();
  control.pendingConnects().shift().succeed();
  await Promise.all([first, second]);
  await tick();

  assert.deepEqual(sc(thread), ['h3'], '仅保留最后一次选择');
  assert.equal(control.liveSids().length, 1, '后端只留 h3 一条存活 SID');
  assert.ok(calls.filter((c) => c.channel === 'ssh:disconnect').length >= 2, 'h1 旧连接与 h2 迟到成功都被补断');
  assert.equal(run.getTargetMenuData().hosts.find((h) => h.hostId === 'h3').linkState, 'connected');
  assert.equal(run.getTargetMenuData().hosts.find((h) => h.hostId === 'h2').linkState, 'idle');
});

test('首连期间清空：清空立即生效，迟到成功补断，范围保持空', async () => {
  const { run, state, control } = await boot();
  const thread = { id: 'clear', scope: [], execMode: 'full', allowlist: [] };
  state.aiThreads.set(thread.id, thread);
  state.activeThreadId = thread.id;

  control.holdConnects();
  const first = run.applyScopeSelection(thread, ['h1']);
  await waitFor(() => control.pendingConnects().length === 1);
  const clear = run.applyScopeSelection(thread, []);
  assert.deepEqual(sc(thread), [], '清空同步生效');
  control.resolveAllConnects();
  await Promise.all([first, clear]);
  await tick();

  assert.deepEqual(sc(thread), [], '迟到成功不得回填范围');
  assert.equal(control.liveSids().length, 0, '后端没有残留存活 SID');
  assert.equal(state.aiLinks.size, 0, '池内无 pending/孤儿条目');
});

test('单选连续切换：旧选择先完成不得覆盖最新选择（仅最新 h2 生效）', async () => {
  const { run, state, control } = await boot();
  const thread = { id: 'single', scope: [], execMode: 'full', allowlist: [{ rule: 'x' }] };
  state.aiThreads.set(thread.id, thread);
  state.activeThreadId = thread.id;
  const menu = run.targetMenuHandlers();

  control.holdConnects();
  const first = menu.onSelectOnlyHost('h1');
  await waitFor(() => control.pendingConnects().length === 1);
  const second = menu.onSelectOnlyHost('h2');
  await waitFor(() => control.pendingConnects().length === 2);

  // 旧选择 h1 先返回：它的意图已被新选择撤销，不得把 h1 写回范围、不得影响 h2
  control.pendingConnects().shift().succeed();
  await tick();
  control.pendingConnects().shift().succeed();
  await Promise.all([first, second]);
  await tick();

  assert.deepEqual(sc(thread), ['h2'], '只保留最新一次单选');
  assert.equal(control.liveSids().length, 1, '后端只留 h2 一条存活 SID');
});

test('清空范围：授权/full 档/污点/sendBlocked 全部复位', async () => {
  const { run, state, control } = await boot();
  const thread = { id: 'clear-guard', scope: [], execMode: 'auto', allowlist: [] };
  state.aiThreads.set(thread.id, thread);
  state.activeThreadId = thread.id;
  await run.targetMenuHandlers().onConnectHost('h1');
  assert.deepEqual(sc(thread), ['h1']);
  Object.assign(thread, {
    execMode: 'full', allowlist: [{ rule: 'x' }], taint: [{ path: '/etc/x' }], sendBlocked: 'blocked',
  });

  await run.applyScopeSelection(thread, []);

  assert.deepEqual(sc(thread), []);
  assert.equal(thread.execMode, 'auto', 'full 档必须降级到全局默认');
  assert.equal(thread.allowlist.length, 0, '授权必须清空');
  assert.equal(thread.taint.length, 0, '下载污点必须清空');
  assert.equal(thread.sendBlocked, null, '阻塞态必须清除');
  assert.equal(control.liveSids().length, 0);
});

test('新增已被其它对话连着的共享主机：SID 复用不等于范围复用，必须复位授权', async () => {
  const { run, state, calls, control } = await boot();
  const a = { id: 'add-a', scope: [] };
  const b = {
    id: 'add-b', scope: ['h2'], execMode: 'full', allowlist: [{ rule: 'x' }],
    taint: [{ path: '/etc/x' }], sendBlocked: 'blocked',
  };
  state.aiThreads.set(a.id, a);
  state.aiThreads.set(b.id, b);
  state.activeThreadId = a.id;
  await run.targetMenuHandlers().onConnectHost('h1');
  assert.equal(control.liveSids().length, 1);
  assert.equal(calls.filter((c) => c.channel === 'ssh:connect').length, 1);

  state.activeThreadId = b.id;
  await run.targetMenuHandlers().onConnectHost('h1');

  assert.deepEqual(sc(b), ['h2', 'h1'], 'h1 必须进入本对话范围');
  assert.equal(calls.filter((c) => c.channel === 'ssh:connect').length, 1, '复用健康 SID，不新建连接');
  assert.equal(control.liveSids().length, 1);
  assert.equal(state.aiLinks.get('h1').owners.size, 2, '两个对话都是 owner');
  assert.equal(b.execMode, 'auto', '真实新增必须降级 full 档');
  assert.equal(b.allowlist.length, 0, '授权必须清空');
  assert.equal(b.taint.length, 0, '污点必须清空');
  assert.equal(b.sendBlocked, null, '阻塞态必须清除');
});
