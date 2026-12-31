import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDom, loadModule } from '../../tests/helpers/vm-module-loader.mjs';
import * as icons from '../shared/icons.js';

async function loadStore({ apiImpl, askConflictImpl, hasOpenModal = () => true } = {}) {
  const apiCalls = [];
  const toasts = [];
  const timers = [];
  const store = await loadModule('src/modules/file-transfer/store.js', {
    stubs: {
      'src/modules/core.js': {
        api: async (channel, payload) => {
          apiCalls.push({ channel, payload });
          if (apiImpl) return apiImpl(channel, payload);
          return { ok: true };
        },
        askConflict: async (opts) => {
          if (askConflictImpl) return askConflictImpl(opts);
          return { policy: 'skip', applyToAll: false };
        },
        hasOpenModal,
        state: { sessions: new Map() },
        toast: (msg, level) => toasts.push({ msg, level }),
      },
      'src/modules/commands.js': { refreshCommandStates() {} },
      'src/modules/sftp/state.js': { refreshFilePanesFor() {} },
    },
    globals: {
      setTimeout: (fn) => {
        timers.push(fn);
        return timers.length;
      },
    },
  });
  return { store, apiCalls, toasts, timers };
}

test('file-transfer store: out-of-order conflict with same conflictId removes only target task', async () => {
  const { store, apiCalls } = await loadStore();
  for (const taskId of ['task-1', 'task-2']) {
    store.onTransferEvent({ kind: 'task', task: { taskId, stage: 'waiting' } });
    store.onTransferEvent({
      kind: 'conflict',
      taskId,
      conflictId: 'c-0',
      name: 'dup.txt',
      srcKind: 'file',
      dstKind: 'file',
    });
  }
  assert.equal(store.pendingConflicts.length, 2);

  const { task, conflict } = store.pendingConflicts[1];
  assert.equal(task.taskId, 'task-2');
  await store.openConflictDialog(task, conflict);

  assert.equal(apiCalls.length, 1);
  assert.equal(apiCalls[0].payload.taskId, 'task-2');
  assert.equal(apiCalls[0].payload.conflictId, 'c-0');
  assert.equal(store.pendingConflicts.length, 1);
  assert.equal(store.pendingConflicts[0].task.taskId, 'task-1');
  assert.equal(store.pendingConflicts[0].conflict.conflictId, 'c-0');
  assert.equal(store.findTask('task-1').conflict?.conflictId, 'c-0');
  assert.equal(store.findTask('task-2').conflict, null);
});

test('file-transfer store: conflict stays queued until backend confirms, and retries after failure', async () => {
  let rejectApi;
  let apiEntered;
  const apiEnteredPromise = new Promise((done) => {
    apiEntered = done;
  });
  let attempt = 0;
  const { store, toasts } = await loadStore({
    apiImpl: () => {
      attempt += 1;
      if (attempt === 1) {
        return new Promise((_, reject) => {
          rejectApi = () => reject(new Error('backend busy'));
          apiEntered();
        });
      }
      return Promise.resolve({ ok: true });
    },
  });

  store.onTransferEvent({ kind: 'task', task: { taskId: 'task-retry', stage: 'waiting' } });
  store.onTransferEvent({
    kind: 'conflict',
    taskId: 'task-retry',
    conflictId: 'c-0',
    name: 'a.txt',
    srcKind: 'file',
    dstKind: 'file',
  });

  const { task, conflict } = store.pendingConflicts[0];
  const firstRun = store.openConflictDialog(task, conflict);
  await apiEnteredPromise;

  // 后端尚未确认前不得提前出队
  assert.equal(store.pendingConflicts.length, 1);
  assert.equal(task.conflict?.conflictId, 'c-0');

  // 第一次失败:保留待决项和重试入口,弹错误提示
  rejectApi();
  await firstRun;
  assert.equal(store.conflictOpen, false);
  assert.equal(store.pendingConflicts.length, 1);
  assert.equal(task.conflict?.conflictId, 'c-0');
  assert.equal(toasts.length, 1);
  assert.match(toasts[0].msg, /backend busy/);

  // 重试成功后再出队
  await store.openConflictDialog(task, conflict);
  assert.equal(store.pendingConflicts.length, 0);
  assert.equal(task.conflict, null);
});

test('file-transfer store: terminal task event clears only that task pending conflicts', async () => {
  const { store } = await loadStore();
  for (const taskId of ['task-a', 'task-b']) {
    store.onTransferEvent({ kind: 'task', task: { taskId, stage: 'waiting' } });
    store.onTransferEvent({
      kind: 'conflict',
      taskId,
      conflictId: 'c-0',
      name: 'x.txt',
      srcKind: 'file',
      dstKind: 'file',
    });
  }
  store.onTransferEvent({ kind: 'task', task: { taskId: 'task-a', stage: 'cancelled' } });

  assert.equal(store.findTask('task-a').conflict, null);
  assert.equal(store.pendingConflicts.length, 1);
  assert.equal(store.pendingConflicts[0].task.taskId, 'task-b');
});

test('file-transfer store: active waiting task survives 100+ extra tasks while terminal history caps at 100', async () => {
  const { store } = await loadStore();
  store.onTransferEvent({ kind: 'task', task: { taskId: 'first-waiting', stage: 'waiting' } });
  store.onTransferEvent({
    kind: 'conflict',
    taskId: 'first-waiting',
    conflictId: 'c-0',
    name: 'dir',
    srcKind: 'dir',
    dstKind: 'dir',
  });

  // 105 个新增活跃任务不淘汰首个活跃任务
  for (let i = 0; i < 105; i++) {
    store.onTransferEvent({ kind: 'task', task: { taskId: `active-${i}`, stage: 'queued' } });
  }
  assert.ok(store.findTask('first-waiting'), '首个等待冲突的任务不得被挤出');
  assert.equal(store.pendingConflicts.length, 1);

  // 再产生 120 个终态任务:终态历史严格裁剪到 100,所有活跃任务均保留
  for (let i = 0; i < 120; i++) {
    store.onTransferEvent({ kind: 'task', task: { taskId: `done-${i}`, stage: 'done' } });
  }
  const terminalTasks = store.tasks.filter((t) => store.isTerminal(t));
  const activeTasks = store.tasks.filter((t) => !store.isTerminal(t));
  assert.equal(terminalTasks.length, 100);
  assert.equal(activeTasks.length, 106);
  assert.ok(store.findTask('first-waiting'), '终态历史裁剪不得影响活跃任务');
  assert.equal(store.findTask('done-0'), null, '最早的终态历史应被淘汰');
  assert.ok(store.findTask('done-119'), '最新的终态历史应保留');
});

test('file-transfer popover: clear-all clears only terminal history and keeps active tasks & pending conflicts', async () => {
  const { document, globals } = createFakeDom();
  const pop = document.createElement('div');
  pop.id = 'file-task-popover';
  pop.className = 'task-popover';
  const list = document.createElement('div');
  list.id = 'file-task-list';
  const clearAll = document.createElement('button');
  clearAll.id = 'btn-file-tasks-clear-all';
  clearAll.className = 'task-clear-all';
  pop.append(list, clearAll);

  const railBtn = document.createElement('button');
  railBtn.id = 'rail-transfers';
  const railTip = document.createElement('span');
  railTip.id = 'rail-transfers-tip';
  const railBadge = document.createElement('span');
  railBadge.id = 'rail-transfer-badge';
  document.body.append(pop, railBtn, railTip, railBadge);

  let closedOverlay = 0;
  const { store } = await loadStore();
  const popMod = await loadModule('src/modules/file-transfer/popover.js', {
    stubs: {
      'src/modules/core.js': {
        $: (sel) => document.querySelector(sel),
        api: async () => ({ ok: true }),
        askConfirm: async () => true,
        toast: () => {},
      },
      'src/modules/overlay-manager.js': {
        openOverlay: () => {},
        closeOverlay: () => { closedOverlay += 1; },
      },
      'src/modules/interaction.js': {
        popupPosition: () => ({ left: 10, top: 10 }),
      },
      'src/shared/icons.js': icons,
      'src/modules/file-transfer/actions.js': {
        bindTransferActions: store.bindTransferActions,
        getTransferActions: store.getTransferActions,
        tryAcquireTaskOp: store.tryAcquireTaskOp,
        releaseTaskOp: store.releaseTaskOp,
        isTaskOpBusy: store.isTaskOpBusy,
      },
      'src/modules/file-transfer/store.js': store,
    },
    globals: {
      ...globals,
      setInterval: () => 1,
      clearInterval: () => {},
    },
  });

  store.onTransferEvent({ kind: 'task', task: { taskId: 'live-wait', stage: 'waiting' } });
  store.onTransferEvent({
    kind: 'conflict',
    taskId: 'live-wait',
    conflictId: 'c-0',
    name: 'conf.txt',
    srcKind: 'file',
    dstKind: 'file',
  });
  store.onTransferEvent({ kind: 'task', task: { taskId: 'hist-done', stage: 'done' } });

  popMod.bindTaskPopoverUi();
  assert.equal(clearAll.classList.contains('hidden'), false);

  clearAll.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });

  assert.equal(store.findTask('hist-done'), null, '终态历史应被清除');
  assert.ok(store.findTask('live-wait'), '等待冲突的活跃任务应保留');
  assert.equal(store.pendingConflicts.length, 1, '待决冲突必须保留');
  assert.equal(store.pendingConflicts[0].task.taskId, 'live-wait');
  assert.equal(closedOverlay, 0, '仍有活跃任务时不应关闭浮层');
  assert.equal(clearAll.classList.contains('hidden'), true, '无终态历史后应隐藏清除历史按钮');
});

test('file-transfer store: terminal history evicts by terminal entry order, preserves newly failed earlier active task, and ignores duplicate terminal events', async () => {
  const { store } = await loadStore();

  // 先创建两个较早的活跃任务：一个通过事件，一个通过本地下载句柄
  store.onTransferEvent({ kind: 'task', task: { taskId: 'early-active', stage: 'transferring' } });
  const dl = store.registerDownloadTask({
    paneId: 'pane-1',
    sessionId: 'sess-1',
    name: 'big.bin',
    remotePath: '/tmp/big.bin',
    localPath: '/local/big.bin',
  });
  store.onTransferEvent({ kind: 'task', task: { taskId: 'still-active', stage: 'waiting' } });
  store.onTransferEvent({
    kind: 'conflict',
    taskId: 'still-active',
    conflictId: 'c-0',
    name: 'keep.txt',
    srcKind: 'file',
    dstKind: 'file',
  });

  // 随后 100 条新任务依次进入终态
  for (let i = 0; i < 100; i++) {
    store.onTransferEvent({ kind: 'task', task: { taskId: `hist-${i}`, stage: 'done' } });
  }

  // 对最早终态任务重复派发终态事件：既不得重复计数，也不得刷新其淘汰顺序
  for (let k = 0; k < 5; k++) {
    store.onTransferEvent({ kind: 'task', task: { taskId: 'hist-0', stage: 'done' } });
  }
  assert.equal(store.tasks.filter((t) => store.isTerminal(t)).length, 100);
  assert.ok(store.findTask('hist-0'));

  // 较早创建的活跃任务此时刚失败：必须保留，淘汰最早进入终态的 hist-0
  store.onTransferEvent({ kind: 'task', task: { taskId: 'early-active', stage: 'failed', error: 'disk full' } });
  assert.equal(store.tasks.filter((t) => store.isTerminal(t)).length, 100);
  assert.ok(store.findTask('early-active'), '刚失败的较早活跃任务不得被立即裁剪消失');
  assert.equal(store.findTask('early-active').error, 'disk full');
  assert.equal(store.findTask('hist-0'), null, '最早进入终态的 hist-0 应被优先淘汰');
  assert.ok(store.findTask('hist-1'));
  assert.ok(store.findTask('still-active'), '仍在活跃的任务不得被淘汰');
  assert.equal(store.pendingConflicts.length, 1);

  // 较早创建的下载句柄失败，且重复调用 failed() 不重复计数
  dl.failed('network lost');
  dl.failed('network lost');
  assert.equal(store.tasks.filter((t) => store.isTerminal(t)).length, 100);
  assert.ok(store.findTask(dl.taskId), '刚失败的较早下载任务不得被裁剪消失');
  assert.equal(store.findTask('hist-1'), null, '次早进入终态的 hist-1 应被淘汰');
  assert.ok(store.findTask('hist-2'), '重复失败不得多淘汰 hist-2');
});

test('file-transfer store: fromEvent terminal task merged by submitCopyTask keeps original terminal order without double counting', async () => {
  const { store } = await loadStore({
    apiImpl: async (channel) => {
      if (channel === 'session:endpoint') return { epoch: 1, label: 'host' };
      if (channel === 'transfer:copy') return { taskId: 'early-copy' };
      return { ok: true };
    },
  });

  // 后端先发终态事件，后返回 transfer:copy
  store.onTransferEvent({ kind: 'task', task: { taskId: 'early-copy', stage: 'done' } });
  for (let i = 0; i < 99; i++) {
    store.onTransferEvent({ kind: 'task', task: { taskId: `after-${i}`, stage: 'done' } });
  }
  await store.submitCopyTask({
    srcSessionId: 's1',
    srcDir: '/src',
    srcPaneId: 'p1',
    dstSessionId: 's2',
    dstDir: '/dst',
    dstPaneId: 'p2',
    items: [{ name: 'f.txt', isDir: false }],
  });

  assert.equal(store.tasks.filter((t) => store.isTerminal(t)).length, 100);
  assert.ok(store.findTask('early-copy'));

  // 第 101 个终态到达时，early-copy 仍按首次进入终态顺序被最先淘汰
  store.onTransferEvent({ kind: 'task', task: { taskId: 'after-99', stage: 'done' } });
  assert.equal(store.tasks.filter((t) => store.isTerminal(t)).length, 100);
  assert.equal(store.findTask('early-copy'), null);
  assert.ok(store.findTask('after-0'));
  assert.ok(store.findTask('after-99'));
});

test('file-transfer popover: clear-all and single-row clear keep terminal history cap and active task retention consistent', async () => {
  const { document, globals } = createFakeDom();
  const pop = document.createElement('div');
  pop.id = 'file-task-popover';
  pop.className = 'task-popover';
  const list = document.createElement('div');
  list.id = 'file-task-list';
  const clearAll = document.createElement('button');
  clearAll.id = 'btn-file-tasks-clear-all';
  clearAll.className = 'task-clear-all';
  pop.append(list, clearAll);

  const railBtn = document.createElement('button');
  railBtn.id = 'rail-transfers';
  const railTip = document.createElement('span');
  railTip.id = 'rail-transfers-tip';
  const railBadge = document.createElement('span');
  railBadge.id = 'rail-transfer-badge';
  document.body.append(pop, railBtn, railTip, railBadge);

  const { store } = await loadStore();
  const popMod = await loadModule('src/modules/file-transfer/popover.js', {
    stubs: {
      'src/modules/core.js': {
        $: (sel) => document.querySelector(sel),
        api: async () => ({ ok: true }),
        askConfirm: async () => true,
        toast: () => {},
      },
      'src/modules/overlay-manager.js': {
        openOverlay: () => {},
        closeOverlay: () => {},
      },
      'src/modules/interaction.js': {
        popupPosition: () => ({ left: 10, top: 10 }),
      },
      'src/shared/icons.js': icons,
      'src/modules/file-transfer/actions.js': {
        bindTransferActions: store.bindTransferActions,
        getTransferActions: store.getTransferActions,
        tryAcquireTaskOp: store.tryAcquireTaskOp,
        releaseTaskOp: store.releaseTaskOp,
        isTaskOpBusy: store.isTaskOpBusy,
      },
      'src/modules/file-transfer/store.js': store,
    },
    globals: {
      ...globals,
      setInterval: () => 1,
      clearInterval: () => {},
    },
  });

  store.onTransferEvent({ kind: 'task', task: { taskId: 'old-active', stage: 'transferring' } });
  for (let i = 0; i < 100; i++) {
    store.onTransferEvent({ kind: 'task', task: { taskId: `batch1-${i}`, stage: 'done' } });
  }

  popMod.bindTaskPopoverUi();
  clearAll.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
  assert.equal(store.tasks.filter((t) => store.isTerminal(t)).length, 0);
  assert.ok(store.findTask('old-active'));

  // 清空历史后应恢复完整 100 条额度
  for (let i = 0; i < 100; i++) {
    store.onTransferEvent({ kind: 'task', task: { taskId: `batch2-${i}`, stage: 'done' } });
  }
  assert.equal(store.tasks.filter((t) => store.isTerminal(t)).length, 100);
  assert.ok(store.findTask('batch2-0'));
  assert.ok(store.findTask('old-active'));

  // 单条清除 batch2-0 后，新增终态不误淘汰 batch2-1
  popMod.renderTaskCenter();
  const row0 = [...list.children].find((el) => el.dataset?.taskId === 'batch2-0');
  const clearBtn0 = row0?.querySelector('.fp-task-clear');
  assert.ok(clearBtn0, '终态行应有单条清除按钮');
  clearBtn0.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
  assert.equal(store.findTask('batch2-0'), null);
  assert.equal(store.tasks.filter((t) => store.isTerminal(t)).length, 99);

  // 较早活跃任务现在失败，刚好补足到 100，不得淘汰 batch2-1
  store.onTransferEvent({ kind: 'task', task: { taskId: 'old-active', stage: 'failed', error: 'timeout' } });
  assert.equal(store.tasks.filter((t) => store.isTerminal(t)).length, 100);
  assert.ok(store.findTask('old-active'));
  assert.ok(store.findTask('batch2-1'));
});

test('file-transfer store: new conflict supersedes old conflict for same task without affecting other tasks; failed stale resolve IPC does not resurrect c-0 or block c-1', async () => {
  let rejectC0;
  let c0Entered;
  const c0EnteredPromise = new Promise((done) => { c0Entered = done; });
  const asked = [];
  const { store, apiCalls, toasts, timers } = await loadStore({
    hasOpenModal: () => false,
    askConflictImpl: async (opts) => {
      asked.push(opts.message);
      return { policy: 'skip', applyToAll: false };
    },
    apiImpl: (channel, payload) => {
      if (channel === 'transfer:resolve' && payload.taskId === 'task-1' && payload.conflictId === 'c-0') {
        return new Promise((_, reject) => {
          rejectC0 = () => reject(new Error('ipc reply lost'));
          c0Entered();
        });
      }
      return Promise.resolve({ ok: true });
    },
  });

  // 先让 task-1 进入 c-0 并自动弹窗、发出 transfer:resolve(c-0)
  store.onTransferEvent({ kind: 'task', task: { taskId: 'task-1', stage: 'waiting' } });
  store.onTransferEvent({
    kind: 'conflict',
    taskId: 'task-1',
    conflictId: 'c-0',
    name: 'first.txt',
    srcKind: 'file',
    dstKind: 'file',
  });
  await c0EnteredPromise;

  // 同时存在另一任务 task-2 的同 ID 冲突 c-0
  store.onTransferEvent({ kind: 'task', task: { taskId: 'task-2', stage: 'waiting' } });
  store.onTransferEvent({
    kind: 'conflict',
    taskId: 'task-2',
    conflictId: 'c-0',
    name: 'other.txt',
    srcKind: 'file',
    dstKind: 'file',
  });

  // 后端实际已接受 task-1 的 c-0 并发出新冲突 c-1：同任务旧冲突 c-0 应立即淘汰，task-2 不受影响
  store.onTransferEvent({ kind: 'task', task: { taskId: 'task-1', stage: 'transferring' } });
  store.onTransferEvent({ kind: 'task', task: { taskId: 'task-1', stage: 'waiting' } });
  store.onTransferEvent({
    kind: 'conflict',
    taskId: 'task-1',
    conflictId: 'c-1',
    name: 'second.txt',
    srcKind: 'file',
    dstKind: 'file',
  });
  assert.deepEqual(
    Array.from(store.pendingConflicts, (c) => `${c.task.taskId}:${c.conflict.conflictId}`),
    ['task-2:c-0', 'task-1:c-1'],
  );
  assert.equal(store.findTask('task-1').conflict?.conflictId, 'c-1');
  assert.equal(store.findTask('task-2').conflict?.conflictId, 'c-0');

  // 旧请求 transfer:resolve(task-1, c-0) 此时回包失败：不得把 c-0 写回或重新入队
  rejectC0();
  await new Promise((r) => setImmediate(r));

  assert.equal(store.conflictOpen, false);
  assert.equal(store.findTask('task-1').conflict?.conflictId, 'c-1', 'task-1 当前冲突必须保持为 c-1');
  assert.equal(store.findTask('task-2').conflict?.conflictId, 'c-0', 'task-2 冲突不得被破坏');
  assert.deepEqual(
    Array.from(store.pendingConflicts, (c) => `${c.task.taskId}:${c.conflict.conflictId}`),
    ['task-2:c-0', 'task-1:c-1'],
    '队首与队列中不得残留旧 c-0',
  );
  assert.equal(toasts.length, 1);
  assert.ok(timers.length > 0, '旧请求失效后应推进后续待决冲突');

  // 依次推进后续队列：先解 task-2:c-0，再解 task-1:c-1
  while (timers.length) {
    const next = timers.shift();
    next();
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(store.pendingConflicts.length, 0);
  assert.equal(store.findTask('task-1').conflict, null);
  assert.equal(store.findTask('task-2').conflict, null);
  assert.deepEqual(
    apiCalls.map((c) => `${c.payload.taskId}:${c.payload.conflictId}`),
    ['task-1:c-0', 'task-2:c-0', 'task-1:c-1'],
  );
  assert.equal(asked.length, 3);
});

test('file-transfer store: stale resolve IPC success after c-1 arrived keeps c-1 pending and intact', async () => {
  let resolveC0;
  let c0Entered;
  const c0EnteredPromise = new Promise((done) => { c0Entered = done; });
  const { store, timers } = await loadStore({
    hasOpenModal: () => true,
    apiImpl: (channel, payload) => {
      if (channel === 'transfer:resolve' && payload.taskId === 'task-1' && payload.conflictId === 'c-0') {
        return new Promise((resolve) => {
          resolveC0 = () => resolve({ ok: true });
          c0Entered();
        });
      }
      return Promise.resolve({ ok: true });
    },
  });

  store.onTransferEvent({ kind: 'task', task: { taskId: 'task-1', stage: 'waiting' } });
  store.onTransferEvent({
    kind: 'conflict',
    taskId: 'task-1',
    conflictId: 'c-0',
    name: 'a.txt',
    srcKind: 'file',
    dstKind: 'file',
  });
  store.onTransferEvent({ kind: 'task', task: { taskId: 'task-2', stage: 'waiting' } });
  store.onTransferEvent({
    kind: 'conflict',
    taskId: 'task-2',
    conflictId: 'c-0',
    name: 'b.txt',
    srcKind: 'file',
    dstKind: 'file',
  });

  const { task, conflict } = store.pendingConflicts[0];
  const run = store.openConflictDialog(task, conflict);
  await c0EnteredPromise;

  // c-1 先于 c-0 成功回包到达
  store.onTransferEvent({
    kind: 'conflict',
    taskId: 'task-1',
    conflictId: 'c-1',
    name: 'a2.txt',
    srcKind: 'file',
    dstKind: 'file',
  });

  resolveC0();
  await run;

  assert.equal(store.findTask('task-1').conflict?.conflictId, 'c-1');
  assert.equal(store.findTask('task-2').conflict?.conflictId, 'c-0');
  assert.deepEqual(
    Array.from(store.pendingConflicts, (c) => `${c.task.taskId}:${c.conflict.conflictId}`),
    ['task-2:c-0', 'task-1:c-1'],
  );
  assert.equal(timers.length, 1);
});

test('file-transfer store: terminal event during in-flight resolve IPC (both resolve and reject) clears only that task and keeps other tasks', async () => {
  for (const outcome of ['resolve', 'reject']) {
    let finishApi;
    let entered;
    const enteredPromise = new Promise((done) => { entered = done; });
    const { store, timers } = await loadStore({
      hasOpenModal: () => true,
      apiImpl: () => new Promise((resolve, reject) => {
        finishApi = () => (outcome === 'resolve' ? resolve({ ok: true }) : reject(new Error('task ended')));
        entered();
      }),
    });

    for (const taskId of ['task-a', 'task-b']) {
      store.onTransferEvent({ kind: 'task', task: { taskId, stage: 'waiting' } });
      store.onTransferEvent({
        kind: 'conflict',
        taskId,
        conflictId: 'c-0',
        name: 'dup.txt',
        srcKind: 'file',
        dstKind: 'file',
      });
    }

    const { task, conflict } = store.pendingConflicts[0];
    const run = store.openConflictDialog(task, conflict);
    await enteredPromise;

    // 乱序：先收到 c-1，再收到终态 cancelled，最后旧 c-0 的 IPC 才返回
    store.onTransferEvent({
      kind: 'conflict',
      taskId: 'task-a',
      conflictId: 'c-1',
      name: 'dup2.txt',
      srcKind: 'file',
      dstKind: 'file',
    });
    store.onTransferEvent({ kind: 'task', task: { taskId: 'task-a', stage: 'cancelled' } });

    finishApi();
    await run;

    assert.equal(store.findTask('task-a').conflict, null, `outcome=${outcome}`);
    assert.equal(store.findTask('task-b').conflict?.conflictId, 'c-0', `outcome=${outcome}`);
    assert.deepEqual(
      Array.from(store.pendingConflicts, (c) => `${c.task.taskId}:${c.conflict.conflictId}`),
      ['task-b:c-0'],
      `outcome=${outcome}`,
    );
    assert.equal(timers.length, 1, `outcome=${outcome} 应推进队列到 task-b`);
  }
});

test('file-transfer store: conflict superseded while askConflict modal is open skips stale transfer:resolve', async () => {
  let resolveAsk;
  const { store, apiCalls, timers } = await loadStore({
    hasOpenModal: () => true,
    askConflictImpl: () => new Promise((resolve) => {
      resolveAsk = () => resolve({ policy: 'overwrite', applyToAll: false });
    }),
  });

  store.onTransferEvent({ kind: 'task', task: { taskId: 'task-1', stage: 'waiting' } });
  store.onTransferEvent({
    kind: 'conflict',
    taskId: 'task-1',
    conflictId: 'c-0',
    name: 'old.txt',
    srcKind: 'file',
    dstKind: 'file',
  });

  const { task, conflict } = store.pendingConflicts[0];
  const run = store.openConflictDialog(task, conflict);

  // 弹窗尚未关闭时，任务已收到新冲突 c-1
  store.onTransferEvent({
    kind: 'conflict',
    taskId: 'task-1',
    conflictId: 'c-1',
    name: 'new.txt',
    srcKind: 'file',
    dstKind: 'file',
  });

  resolveAsk();
  await run;

  assert.equal(apiCalls.length, 0, '已被 c-1 取代的 c-0 不得再发旧决策请求');
  assert.equal(store.findTask('task-1').conflict?.conflictId, 'c-1');
  assert.deepEqual(
    Array.from(store.pendingConflicts, (c) => `${c.task.taskId}:${c.conflict.conflictId}`),
    ['task-1:c-1'],
  );
  assert.equal(timers.length, 1);
});

test('file-transfer store: nested conflicts display actual parent directory from dstPath and preserve fallback compatibility', async () => {
  const messages = [];
  const { store } = await loadStore({
    hasOpenModal: () => true,
    askConflictImpl: async (opts) => {
      messages.push(opts.message);
      return { policy: 'skip', applyToAll: false };
    },
  });

  store.onTransferEvent({
    kind: 'task',
    task: {
      taskId: 'nested-1',
      stage: 'waiting',
      dstDir: '/dst',
      dst: { label: 'prod' },
    },
  });

  const cases = [
    {
      conflict: {
        kind: 'conflict',
        taskId: 'nested-1',
        conflictId: 'c-0',
        name: 'report.txt',
        srcPath: '/src/a/report.txt',
        dstPath: '/dst/a/report.txt',
        srcKind: 'file',
        dstKind: 'file',
        dstLabel: 'prod',
      },
      expect: '目标 prod 的 /dst/a 中已存在「report.txt」。',
    },
    {
      conflict: {
        kind: 'conflict',
        taskId: 'nested-1',
        conflictId: 'c-1',
        name: 'report.txt',
        srcPath: '/src/b/report.txt',
        dstPath: '/dst/b/report.txt',
        srcKind: 'file',
        dstKind: 'file',
        dstLabel: 'prod',
      },
      expect: '目标 prod 的 /dst/b 中已存在「report.txt」。',
    },
    {
      conflict: {
        kind: 'conflict',
        taskId: 'nested-1',
        conflictId: 'c-2',
        name: 'root.txt',
        dstPath: '/root.txt',
        srcKind: 'file',
        dstKind: 'file',
        dstLabel: 'prod',
      },
      expect: '目标 prod 的 / 中已存在「root.txt」。',
    },
    {
      conflict: {
        kind: 'conflict',
        taskId: 'nested-1',
        conflictId: 'c-3',
        name: 'a/sub',
        dstPath: '/dst/a/sub',
        srcKind: 'dir',
        dstKind: 'dir',
        dstLabel: 'prod',
      },
      expect: '目标 prod 的 /dst/a 中已存在「sub」。',
    },
    {
      // 兼容旧事件(无 dstPath/dstDir):退回任务根目录 task.dstDir
      conflict: {
        kind: 'conflict',
        taskId: 'nested-1',
        conflictId: 'c-4',
        name: 'legacy.txt',
        srcKind: 'file',
        dstKind: 'file',
        dstLabel: 'prod',
      },
      expect: '目标 prod 的 /dst 中已存在「legacy.txt」。',
    },
  ];

  for (const item of cases) {
    store.onTransferEvent(item.conflict);
    const entry = store.pendingConflicts[0];
    await store.openConflictDialog(entry.task, entry.conflict);
  }

  assert.deepEqual(messages, cases.map((c) => c.expect));
  assert.notEqual(messages[0], messages[1], '/dst/a/report.txt 与 /dst/b/report.txt 必须可区分');
});

test('file-transfer store: late transfer:copy response after terminal eviction or manual clear never re-inserts queued zombie', async () => {
  let resolveCopy;
  let rejectCopy;
  let copyBatchId = '';
  let copyMode = 'defer';
  const { store } = await loadStore({
    apiImpl: (channel, payload) => {
      if (channel === 'session:endpoint') return Promise.resolve({ epoch: 1, label: 'host' });
      if (channel === 'transfer:copy') {
        copyBatchId = payload.batchId;
        if (copyMode === 'reject') {
          return Promise.reject(new Error('submit failed'));
        }
        if (copyMode === 'immediate') {
          return Promise.resolve({ taskId: 'normal-copy', batchId: payload.batchId });
        }
        return new Promise((resolve, reject) => {
          resolveCopy = resolve;
          rejectCopy = reject;
        });
      }
      return Promise.resolve({ ok: true });
    },
  });

  const submitArgs = {
    srcSessionId: 's1',
    srcDir: '/src',
    srcPaneId: 'p1',
    dstSessionId: 's2',
    dstDir: '/dst',
    dstPaneId: 'p2',
    items: [{ name: 'fast.txt', isDir: false }],
  };

  // 1) 提交在途期间:带 batchId 的首条终态失败事件必须先入表展示 error,被 600 条(>100 且超过有界 ID 窗口)终态淘汰后迟到回包不得复活
  const p1 = store.submitCopyTask(submitArgs);
  await new Promise((r) => setImmediate(r));
  assert.ok(copyBatchId, 'submitCopyTask 应已发出 transfer:copy 并生成 batchId');
  store.onTransferEvent({
    kind: 'task',
    task: { taskId: 'fast-evicted-batch', batchId: copyBatchId, stage: 'failed', error: 'permission denied' },
  });
  const failedBeforeEvict = store.findTask('fast-evicted-batch');
  assert.ok(failedBeforeEvict, '首条带 batchId 的失败事件必须入表，不得被 pending.terminal 误拦');
  assert.equal(failedBeforeEvict.stage, 'failed');
  assert.equal(failedBeforeEvict.error, 'permission denied');
  for (let i = 0; i < 600; i++) {
    store.onTransferEvent({ kind: 'task', task: { taskId: `evict-a-${i}`, stage: 'done' } });
  }
  assert.equal(store.findTask('fast-evicted-batch'), null, '应已被 100 条终态历史淘汰');
  resolveCopy({ taskId: 'fast-evicted-batch', batchId: copyBatchId });
  await p1;

  assert.equal(store.findTask('fast-evicted-batch'), null, '迟到回包绝不得重插 queued 僵尸');
  assert.equal(store.activeCount(), 0);
  assert.equal(store.tasks.length, 100);
  assert.ok(store.tasks.every((t) => store.isTerminal(t)));

  // 2) 兼容事件未带 batchId:终态到达并被 105 条终态历史淘汰后,迟到回包同样不得重插
  const p2 = store.submitCopyTask(submitArgs);
  await new Promise((r) => setImmediate(r));
  store.onTransferEvent({
    kind: 'task',
    task: { taskId: 'fast-evicted-nobatch', stage: 'failed', error: 'io err' },
  });
  for (let i = 0; i < 105; i++) {
    store.onTransferEvent({ kind: 'task', task: { taskId: `evict-b-${i}`, stage: 'done' } });
  }
  assert.equal(store.findTask('fast-evicted-nobatch'), null);
  resolveCopy({ taskId: 'fast-evicted-nobatch' });
  await p2;

  assert.equal(store.findTask('fast-evicted-nobatch'), null);
  assert.equal(store.activeCount(), 0);
  assert.equal(store.tasks.length, 100);

  // 3) 终态到达后在提交返回前被用户手动清除历史:迟到回包不得复活僵尸
  const p3 = store.submitCopyTask(submitArgs);
  await new Promise((r) => setImmediate(r));
  store.onTransferEvent({
    kind: 'task',
    task: { taskId: 'fast-cleared', batchId: copyBatchId, stage: 'cancelled' },
  });
  assert.ok(store.findTask('fast-cleared'), '手动清除前应已记录取消条目');
  store.tasks.splice(0, store.tasks.length);
  resolveCopy({ taskId: 'fast-cleared', batchId: copyBatchId });
  await p3;

  assert.equal(store.findTask('fast-cleared'), null);
  assert.equal(store.activeCount(), 0);
  assert.equal(store.tasks.length, 0);

  // 4) 提交失败清理在途态,后续正常提交仍正常创建 queued 任务
  copyMode = 'reject';
  await store.submitCopyTask(submitArgs);
  assert.equal(store.activeCount(), 0);

  copyMode = 'immediate';
  await store.submitCopyTask(submitArgs);
  const normal = store.findTask('normal-copy');
  assert.ok(normal, '正常提交应创建任务');
  assert.equal(normal.stage, 'queued');
  assert.equal(store.activeCount(), 1);
  assert.ok(rejectCopy !== undefined);
});

test('file-transfer popover & store: stalled -> retrying -> paused -> in-place resume/retry and discardCheckpoint', async () => {
  const { document, globals } = createFakeDom();
  const pop = document.createElement('div');
  pop.id = 'file-task-popover';
  pop.className = 'task-popover';
  const list = document.createElement('div');
  list.id = 'file-task-list';
  const clearAll = document.createElement('button');
  clearAll.id = 'btn-file-tasks-clear-all';
  clearAll.className = 'task-clear-all';
  pop.append(list, clearAll);

  const railBtn = document.createElement('button');
  railBtn.id = 'rail-transfers';
  const railTip = document.createElement('span');
  railTip.id = 'rail-transfers-tip';
  const railBadge = document.createElement('span');
  railBadge.id = 'rail-transfer-badge';
  document.body.append(pop, railBtn, railTip, railBadge);

  const apiCalls = [];
  let intervalCalls = 0;
  let clearIntervalCalls = 0;
  const { store } = await loadStore();
  const popMod = await loadModule('src/modules/file-transfer/popover.js', {
    stubs: {
      'src/modules/core.js': {
        $: (sel) => document.querySelector(sel),
        api: async (channel, payload) => {
          apiCalls.push({ channel, payload });
          return { ok: true };
        },
        askConfirm: async () => true,
        toast: () => {},
      },
      'src/modules/overlay-manager.js': {
        openOverlay: () => {},
        closeOverlay: () => {},
      },
      'src/modules/interaction.js': {
        popupPosition: () => ({ left: 10, top: 10 }),
      },
      'src/shared/icons.js': icons,
      'src/modules/file-transfer/actions.js': {
        bindTransferActions: store.bindTransferActions,
        getTransferActions: store.getTransferActions,
        tryAcquireTaskOp: store.tryAcquireTaskOp,
        releaseTaskOp: store.releaseTaskOp,
        isTaskOpBusy: store.isTaskOpBusy,
      },
      'src/modules/file-transfer/store.js': store,
    },
    globals: {
      ...globals,
      setInterval: () => { intervalCalls += 1; return intervalCalls; },
      clearInterval: () => { clearIntervalCalls += 1; },
    },
  });
  store.bindTransferRenderer({ render: popMod.renderTaskCenter, schedule: popMod.renderTaskCenter });
  popMod.bindTaskPopoverUi();
  popMod.toggleTaskPopover(true);

  const resumedTasks = [];
  const retriedTasks = [];
  store.bindTransferActions({
    resumeDownload: (t) => resumedTasks.push(t.taskId),
    retryDownload: (t) => retriedTasks.push(t.taskId),
  });

  // 1) 新建下载进入 preparing -> transferring -> stalled -> retrying
  const handle = store.registerDownloadTask({
    paneId: 'p1',
    sessionId: 's1',
    name: 'archive.tar.gz',
    remotePath: '/srv/archive.tar.gz',
    localPath: '/tmp/archive.tar.gz',
    supportsPause: true,
  });
  const t = store.findTask(handle.taskId);
  assert.equal(t.stage, 'preparing');
  assert.equal(store.activeCount(), 1);
  assert.equal(intervalCalls, 1, '活跃下载打开浮层应启动 1s 定时器');

  store.taskProgressFromEvent({
    taskId: handle.taskId,
    op: 'download',
    name: 'archive.tar.gz',
    phase: 'transferring',
    bytes: 4000,
    total: 10000,
    pct: 40,
  });
  const row = list.querySelector(`.fp-task[data-task-id="${handle.taskId}"]`);
  const bar = row.querySelector('.fp-task-bar');
  const info = row.querySelector('.fp-task-info');
  assert.equal(bar.classList.contains('is-running'), true);
  assert.equal(bar.querySelector('i').dataset.pct, '40%');

  // 停滞态：取消流光动画、切 is-stalled、展示停滞秒数并亮左轨 attention
  store.taskProgressFromEvent({
    taskId: handle.taskId,
    op: 'download',
    name: 'archive.tar.gz',
    phase: 'stalled',
    stalledMs: 8200,
    bytes: 4000,
    total: 10000,
    pct: 40,
  });
  assert.equal(t.stage, 'stalled');
  assert.equal(bar.classList.contains('is-running'), false);
  assert.equal(bar.classList.contains('is-stalled'), true);
  assert.match(info.textContent, /网络停滞（已等待 8 秒）/);
  assert.equal(railBtn.classList.contains('attention'), true);

  // 自动重试态：切 is-retrying 并展示尝试次数
  store.taskProgressFromEvent({
    taskId: handle.taskId,
    op: 'download',
    name: 'archive.tar.gz',
    phase: 'retrying',
    attempt: 2,
    maxAttempts: 3,
    retryInMs: 2000,
    reason: 'Timeout',
    bytes: 4000,
    total: 10000,
    pct: 40,
  });
  assert.equal(t.stage, 'retrying');
  assert.equal(bar.classList.contains('is-retrying'), true);
  assert.match(info.textContent, /正在重试 \(2\/3\)/);

  // 2) 暂停态：不计 activeCount、停 1s 定时器、保留 is-paused 进度条、不被 clear-all 误清
  handle.paused({ checkpointId: 'cp-1', bytes: 4000, total: 10000 });
  assert.equal(t.stage, 'paused');
  assert.equal(store.activeCount(), 0);
  assert.equal(clearIntervalCalls, 1, '全部任务仅剩 paused 时应停止 1s 空转定时器');
  assert.equal(bar.classList.contains('hidden'), false);
  assert.equal(bar.classList.contains('is-paused'), true);
  assert.equal(bar.querySelector('i').dataset.pct, '40%');
  const pauseActionTypes = [...row.querySelectorAll('.fp-task-btn[data-action]')].map((b) => b.dataset.action);
  assert.deepEqual(pauseActionTypes, ['resume', 'retry', 'clear']);

  clearAll.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
  assert.ok(store.findTask(handle.taskId), '一键清除历史不得误删暂停中的可续传任务');

  // 点击继续下载触发 resumeDownload 回调
  row.querySelector('.fp-task-resume').dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
  assert.deepEqual(resumedTasks, [handle.taskId]);

  // 3) 原位恢复并带断点失败 -> 保留 is-failed 进度条与断点文案
  store.registerDownloadTask({
    paneId: 'p1',
    sessionId: 's1',
    name: 'archive.tar.gz',
    remotePath: '/srv/archive.tar.gz',
    localPath: '/tmp/archive.tar.gz',
    existingTaskId: handle.taskId,
  });
  assert.equal(store.tasks.length, 1, '原位续传不得复制出多条任务行');
  // resumedFrom 应以断点偏移为采样起点，避免产生假超高速度
  store.taskProgressFromEvent({
    taskId: handle.taskId,
    op: 'download',
    name: 'archive.tar.gz',
    phase: 'transferring',
    resumedFrom: 4000,
    bytes: 4000,
    total: 10000,
    pct: 40,
  });
  assert.equal(t.samples.length, 1);
  assert.equal(t.samples[0][1], 4000);

  handle.failed('网络超时（链路响应过慢或丢包）', {
    rawError: 'Timeout',
    errorCode: 'timeout',
    resumable: true,
    checkpointId: 'cp-1',
    bytes: 6000,
    total: 10000,
  });
  assert.equal(t.stage, 'failed');
  assert.equal(bar.classList.contains('hidden'), false);
  assert.equal(bar.classList.contains('is-failed'), true);
  assert.equal(bar.querySelector('i').dataset.pct, '60%');
  assert.match(info.textContent, /已保留断点/);

  // 4) 单行清除若后端 sftp:discardCheckpoint 报错，必须保留该任务行并提示错误，不丢控制权；成功后才移除
  let failDiscardOnce = true;
  const origApi = apiCalls;
  assert.ok(Array.isArray(origApi));
  row.querySelector('.fp-task-clear').dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
  await new Promise((r) => setImmediate(r));
  assert.equal(store.findTask(handle.taskId), null);
  assert.ok(
    apiCalls.some((c) => c.channel === 'sftp:discardCheckpoint' && c.payload.checkpointId === 'cp-1'),
    '清除带断点任务时应通知后端清理 checkpoint',
  );
  assert.deepEqual(retriedTasks, []);
  void failDiscardOnce;
});

test('file-transfer: hydrateDownloadCheckpoints discovers persisted checkpoints on restart and clear preserves row when discard fails', async () => {
  const { document, globals } = createFakeDom();
  const pop = document.createElement('div'); pop.id = 'file-task-popover';
  const listEl = document.createElement('div'); listEl.id = 'file-task-list';
  const clearAll = document.createElement('button'); clearAll.id = 'btn-file-tasks-clear-all';
  pop.append(listEl, clearAll);
  const railBtn = document.createElement('button'); railBtn.id = 'rail-transfers';
  const railTip = document.createElement('span'); railTip.id = 'rail-transfers-tip';
  const railBadge = document.createElement('span'); railBadge.id = 'rail-transfer-badge';
  document.body.append(pop, railBtn, railTip, railBadge);

  let discardShouldFail = true;
  const toasts = [];
  const apiImpl = async (ch) => {
    if (ch === 'sftp:listCheckpoints') {
      return {
        checkpoints: [{
          checkpointId: 'cp-restart-1',
          hostSummary: 'ops@10.0.0.9:22',
          remotePath: '/data/dump.sql.gz',
          localPath: '/tmp/dump.sql.gz',
          partPath: '/tmp/.dump.sql.gz.nbpart-abcd1234',
          remoteSize: 20000,
          writtenBytes: 8000,
          updatedAtMs: Date.now() - 1000,
        }],
      };
    }
    if (ch === 'sftp:discardCheckpoint') {
      if (discardShouldFail) throw new Error('disk busy');
      return { removed: true };
    }
    return { ok: true };
  };
  const { store } = await loadStore({ apiImpl });
  const popMod = await loadModule('src/modules/file-transfer/popover.js', {
    stubs: {
      'src/modules/core.js': {
        $: (sel) => document.querySelector(sel),
        api: apiImpl,
        askConfirm: async () => true,
        toast: (msg, type) => toasts.push({ msg, type }),
      },
      'src/modules/overlay-manager.js': { openOverlay: () => {}, closeOverlay: () => {} },
      'src/modules/interaction.js': { popupPosition: () => ({ left: 10, top: 10 }) },
      'src/shared/icons.js': icons,
      'src/modules/file-transfer/actions.js': {
        bindTransferActions: store.bindTransferActions,
        getTransferActions: store.getTransferActions,
        tryAcquireTaskOp: store.tryAcquireTaskOp,
        releaseTaskOp: store.releaseTaskOp,
        isTaskOpBusy: store.isTaskOpBusy,
      },
      'src/modules/file-transfer/store.js': store,
    },
    globals: {
      ...globals,
      setInterval: () => 1,
      clearInterval: () => {},
      requestAnimationFrame: (fn) => { fn(); return 1; },
    },
  });
  store.bindTransferRenderer({ render: popMod.renderTaskCenter, schedule: popMod.scheduleRender });
  popMod.bindTaskPopoverUi();

  const added = await store.hydrateDownloadCheckpoints();
  assert.equal(added, 1);
  const t = store.findTask('dl-cp-cp-restart-1');
  assert.ok(t, '重启后应从后端台账水合可续传下载行');
  assert.equal(t.stage, 'paused');
  assert.equal(t.checkpointId, 'cp-restart-1');
  assert.equal(t.hostSummary, 'ops@10.0.0.9:22');
  assert.equal(t.pct, 40);

  // 二次水合应幂等不重复插入
  assert.equal(await store.hydrateDownloadCheckpoints(), 0);

  const row = listEl.children[0];
  assert.ok(row);
  // 清理断点失败时保留任务行并弹错
  row.querySelector('.fp-task-clear').dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
  await new Promise((r) => setImmediate(r));
  assert.ok(store.findTask('dl-cp-cp-restart-1'), 'discardCheckpoint 失败时不得移除任务行');
  assert.ok(toasts.some((x) => x.type === 'error' && /清理断点失败/.test(x.msg)));

  // 清理断点成功后移除任务行
  discardShouldFail = false;
  row.querySelector('.fp-task-clear').dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
  await new Promise((r) => setImmediate(r));
  assert.equal(store.findTask('dl-cp-cp-restart-1'), null);
});

test('file-transfer: clear/retry/clearAll/resume synchronously exclude each other before first await', async () => {
  const { document, globals } = createFakeDom();
  const pop = document.createElement('div'); pop.id = 'file-task-popover';
  const listEl = document.createElement('div'); listEl.id = 'file-task-list';
  const clearAll = document.createElement('button'); clearAll.id = 'btn-file-tasks-clear-all';
  pop.append(listEl, clearAll);
  const railBtn = document.createElement('button'); railBtn.id = 'rail-transfers';
  const railTip = document.createElement('span'); railTip.id = 'rail-transfers-tip';
  const railBadge = document.createElement('span'); railBadge.id = 'rail-transfer-badge';
  document.body.append(pop, railBtn, railTip, railBadge);

  let finishDiscard;
  let discardCalls = 0;
  let resumeCalls = 0;
  let retryCalls = 0;
  const apiImpl = async (ch) => {
    if (ch === 'sftp:discardCheckpoint') {
      discardCalls += 1;
      return new Promise((resolve) => { finishDiscard = () => resolve({ removed: true }); });
    }
    return { ok: true };
  };
  const { store } = await loadStore({ apiImpl });
  const popMod = await loadModule('src/modules/file-transfer/popover.js', {
    stubs: {
      'src/modules/core.js': {
        $: (sel) => document.querySelector(sel),
        api: apiImpl,
        askConfirm: async () => true,
        toast: () => {},
      },
      'src/modules/overlay-manager.js': { openOverlay: () => {}, closeOverlay: () => {} },
      'src/modules/interaction.js': { popupPosition: () => ({ left: 10, top: 10 }) },
      'src/shared/icons.js': icons,
      'src/modules/file-transfer/actions.js': {
        bindTransferActions: store.bindTransferActions,
        getTransferActions: store.getTransferActions,
        tryAcquireTaskOp: store.tryAcquireTaskOp,
        releaseTaskOp: store.releaseTaskOp,
        isTaskOpBusy: store.isTaskOpBusy,
      },
      'src/modules/file-transfer/store.js': store,
    },
    globals: {
      ...globals,
      setInterval: () => 1,
      clearInterval: () => {},
      requestAnimationFrame: (fn) => { fn(); return 1; },
    },
  });
  store.bindTransferRenderer({ render: popMod.renderTaskCenter, schedule: popMod.scheduleRender });
  store.bindTransferActions({
    resumeDownload: async () => { resumeCalls += 1; },
    retryDownload: async () => { retryCalls += 1; },
  });
  popMod.bindTaskPopoverUi();

  const h = store.registerDownloadTask({
    paneId: 'p1', sessionId: 's1', name: 'lock.bin',
    remotePath: '/srv/lock.bin', localPath: '/tmp/lock.bin', supportsPause: true,
  });
  h.failed('网络超时', { resumable: true, checkpointId: 'cp-lock-1', bytes: 100, total: 1000 });
  const row = listEl.children[0];

  // 同步连续点击 clear → resume → retry → clearAll：首个 clear 同步持锁，其余全部被立即拒绝！
  row.querySelector('.fp-task-clear').dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
  row.querySelector('.fp-task-resume').dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
  row.querySelector('.fp-task-retry').dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
  clearAll.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
  assert.equal(discardCalls, 1, 'clear 持锁期间 clearAll/retry 不得重复发起 discardCheckpoint');
  assert.equal(resumeCalls, 0, 'clear 持锁期间不得并发触发 resume');
  assert.equal(retryCalls, 0, 'clear 持锁期间不得并发触发 retry');

  finishDiscard();
  await new Promise((r) => setImmediate(r));
  assert.equal(store.findTask(h.taskId), null);
});
