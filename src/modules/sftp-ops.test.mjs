// 单文件下载编排(src/modules/sftp/ops.js)的最小回归单测：
// 校验用户经 dialog:saveFile 确认后显式传递 conflictPolicy:'overwrite'，
// 并正确处理 cancelled / skipped / conflict / 后端返回实际保存路径。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadModule } from '../../tests/helpers/vm-module-loader.mjs';

function makeHarness(apiHandler) {
  const calls = [];
  const toasts = [];
  const taskEvents = [];
  const sessions = new Map();
  const inFlightOps = new Set();
  const transferActions = {
    retryCopy: null,
    resumeDownload: null,
    retryDownload: null,
    findTask: null,
  };
  const pane = {
    id: 'p1',
    cwd: '/srv/app',
    entries: [{ name: 'report.txt', dir: false, size: 12 }],
    selected: 'report.txt',
    selectedNames: ['report.txt'],
    statusText: '',
  };
  return loadModule('src/modules/sftp/ops.js', {
    stubs: {
      'src/modules/core.js': {
        $: () => null,
        api: async (channel, payload) => {
          calls.push({ channel, payload });
          return apiHandler(channel, payload);
        },
        askConfirm: async () => false,
        askConflict: async () => ({ policy: 'cancel', applyToAll: false }),
        askPrompt: async () => null,
        bindMenuButton() {},
        copyText: async () => true,
        PLATFORM: 'linux',
        showCtxMenu() {},
        state: { sessions },
        toast: (msg, type, opts) => toasts.push({ msg, type, opts }),
      },
      'src/shared/menu-spec.js': { ctxSections: (s) => s },
      'src/shared/format.js': { fmtDateTime: () => '', fmtMtime: () => '', fmtSize: () => '' },
      'src/modules/keymap.js': { accelOf: () => '' },
      'src/shared/host-util.js': { escapeHtml: (s) => String(s) },
      'src/shared/sftp-error.js': {
        isUncertainSftpError: () => false,
        classifyTransferError: (err, code) => ({
          code: code || 'unknown',
          summary: typeof err === 'string' ? err : String(err?.message || err || '传输失败'),
          detail: typeof err === 'string' ? err : String(err?.message || err || ''),
          retryable: true,
        }),
      },
      'src/modules/remote-editor.js': { openRemoteEditor: async () => ({ status: 'opened' }) },
      'src/modules/file-transfer.js': {
        openLocalPath: (p) => taskEvents.push({ op: 'open', path: p }),
        revealLocalPath: (p) => taskEvents.push({ op: 'reveal', path: p }),
        registerUploadTask: () => ({ taskId: 'u1', isCancelled: () => false, mark() {}, finish() {}, cancelRest() {} }),
        registerDownloadTask: (opts) => {
          const t = {
            taskId: opts.existingTaskId || 'dl-1',
            paneId: opts.paneId,
            srcSessionId: opts.sessionId,
            hostId: opts.hostId,
            remotePath: opts.remotePath,
            localPath: opts.localPath,
            items: [{ name: opts.name, isDir: false, state: 'active' }],
            stage: 'preparing',
            checkpointId: 'cp-from-fail',
            resumable: false,
          };
          return {
            taskId: t.taskId,
            task: t,
            opts,
            cancelled: () => {
              t.stage = 'cancelled';
              t.checkpointId = '';
              t.resumable = false;
              taskEvents.push({ op: 'cancelled' });
            },
            paused: (info) => {
              t.stage = 'paused';
              if (info?.checkpointId) {
                t.checkpointId = info.checkpointId;
                t.resumable = true;
              }
              taskEvents.push({ op: 'paused', info });
            },
            done: (bytes, savedPath) => {
              t.stage = 'done';
              t.checkpointId = '';
              t.resumable = false;
              taskEvents.push({ op: 'done', bytes, savedPath });
            },
            failed: (err, extra) => {
              t.stage = 'failed';
              if (extra?.checkpointId) {
                t.checkpointId = extra.checkpointId;
                t.resumable = !!extra.resumable;
              } else {
                t.checkpointId = '';
                t.resumable = false;
              }
              taskEvents.push({ op: 'failed', err, extra });
            },
          };
        },
        registerTreeDownloadTask: () => ({ taskId: 't1', isCancelled: () => false, itemDone() {}, finish() {}, failed() {} }),
        taskProgressFromEvent() {},
        submitCopyTask: async () => ({}),
      },
      'src/modules/file-transfer/actions.js': {
        bindTransferActions: (partial) => Object.assign(transferActions, partial),
        getTransferActions: () => transferActions,
        tryAcquireTaskOp: (taskId) => {
          if (!taskId) return true;
          if (inFlightOps.has(taskId)) return false;
          inFlightOps.add(taskId);
          return true;
        },
        releaseTaskOp: (taskId) => {
          if (taskId) inFlightOps.delete(taskId);
        },
      },
      'src/modules/sftp/state.js': {
        allFilePanes: () => [pane],
        fileActions: {},
        filePaneFromEl: () => pane,
        filePanesIn: () => [pane],
        findFilePane: () => pane,
        focusedFilePane: () => pane,
        formatModeOctal: () => '0644',
        isFilePaneCurrent: () => true,
        lastCtxPos: { x: 0, y: 0 },
        noteCtxPos() {},
        ownerOf: () => null,
        paneSession: () => ({ sessionId: 's1', host: { name: 'h' } }),
        paneSnapshot: () => ({ paneId: 'p1', sessionId: 's1', cwd: '/srv/app' }),
        q: () => null,
        remoteEntryPath: (cwd, name) => `${cwd.replace(/\/$/, '')}/${name}`,
        setFilePaneStatus: (_target, text) => { pane.statusText = text; },
        snapshotFileTarget: () => ({ paneId: 'p1', sessionId: 's1', cwd: '/srv/app' }),
        validEntryName: () => true,
      },
      'src/modules/sftp/list.js': {
        focusFileList() {},
        selectedEntryObjects: () => pane.entries,
        selectAllEntries() {},
        viewDirSize: async () => {},
      },
      'src/modules/sftp/pane.js': { loadFileDir: async () => {} },
      'src/modules/sftp/bookmarks.js': { openBookmarkManager() {} },
    },
  }).then((mod) => ({
    mod,
    pane,
    calls,
    toasts,
    taskEvents,
    sessions,
    bindTransferActions: (partial) => Object.assign(transferActions, partial),
  }));
}

test('downloadEntry: 单文件下载显式传 conflictPolicy:overwrite 并使用后端实际落盘路径', async () => {
  const h = await makeHarness(async (channel) => {
    if (channel === 'dialog:saveFile') return '/tmp/existing.txt';
    if (channel === 'sftp:download') return { localPath: '/tmp/existing.txt', bytes: 12 };
    return null;
  });
  await h.mod.downloadEntry({ name: 'report.txt', dir: false }, h.pane);
  const dl = h.calls.find((c) => c.channel === 'sftp:download');
  assert.ok(dl);
  assert.equal(dl.payload.conflictPolicy, 'overwrite');
  assert.equal(dl.payload.localPath, '/tmp/existing.txt');
  assert.equal(dl.payload.resumable, true);
  assert.deepEqual(h.taskEvents, [{ op: 'done', bytes: 12, savedPath: '/tmp/existing.txt' }]);
  assert.equal(h.pane.statusText, '已保存到 /tmp/existing.txt');
  h.toasts[0].opts.action.run();
  assert.deepEqual(h.taskEvents.at(-1), { op: 'reveal', path: '/tmp/existing.txt' });
});

test('downloadEntry: 取消下载时标记任务 cancelled 且不报成功 toast', async () => {
  const h = await makeHarness(async (channel) => {
    if (channel === 'dialog:saveFile') return '/tmp/existing.txt';
    if (channel === 'sftp:download') return { localPath: '/tmp/existing.txt', cancelled: true };
    return null;
  });
  await h.mod.downloadEntry({ name: 'report.txt', dir: false }, h.pane);
  assert.deepEqual(h.taskEvents, [{ op: 'cancelled' }]);
  assert.equal(h.toasts.length, 0);
  assert.match(h.pane.statusText, /已取消下载/);
});

test('downloadEntry: 后端返回 conflict 时按失败处理并提示未覆盖', async () => {
  const h = await makeHarness(async (channel) => {
    if (channel === 'dialog:saveFile') return '/tmp/existing.txt';
    if (channel === 'sftp:download') return { localPath: '/tmp/existing.txt', conflict: true };
    return null;
  });
  await h.mod.downloadEntry({ name: 'report.txt', dir: false }, h.pane);
  assert.equal(h.taskEvents.length, 1);
  assert.equal(h.taskEvents[0].op, 'failed');
  assert.match(h.taskEvents[0].err, /未覆盖/);
  assert.equal(h.toasts[0].type, 'error');
});

test('downloadEntry: 后端返回 paused 信封时显式转 paused 且绝不误判为 done', async () => {
  const h = await makeHarness(async (channel) => {
    if (channel === 'dialog:saveFile') return '/tmp/big.iso';
    if (channel === 'sftp:download') {
      return {
        localPath: '/tmp/big.iso',
        cancelled: true,
        paused: true,
        resumable: true,
        checkpointId: 'cp-pause-1',
        bytes: 4096,
        total: 10240,
      };
    }
    return null;
  });
  await h.mod.downloadEntry({ name: 'big.iso', dir: false }, h.pane);
  assert.equal(h.taskEvents.length, 1);
  assert.equal(h.taskEvents[0].op, 'paused');
  assert.equal(h.taskEvents[0].info.checkpointId, 'cp-pause-1');
  assert.equal(h.taskEvents[0].info.bytes, 4096);
  assert.equal(h.taskEvents[0].info.total, 10240);
  assert.equal(h.toasts.length, 0);
  assert.match(h.pane.statusText, /已暂停下载/);
});

test('downloadEntry: 后端返回带断点 failed 信封时标记 failed 并提供继续下载 toast 动作', async () => {
  const h = await makeHarness(async (channel, payload) => {
    if (channel === 'dialog:saveFile') return '/tmp/big.iso';
    if (channel === 'sftp:download') {
      if (payload.checkpointId) {
        return { localPath: '/tmp/big.iso', bytes: 10240 };
      }
      return {
        localPath: '/tmp/big.iso',
        failed: true,
        error: 'Timeout',
        errorCode: 'timeout',
        resumable: true,
        checkpointId: 'cp-fail-1',
        bytes: 4096,
        total: 10240,
      };
    }
    return null;
  });
  await h.mod.downloadEntry({ name: 'big.iso', dir: false }, h.pane);
  assert.equal(h.taskEvents.length, 1);
  assert.equal(h.taskEvents[0].op, 'failed');
  assert.equal(h.taskEvents[0].extra.resumable, true);
  assert.equal(h.taskEvents[0].extra.checkpointId, 'cp-fail-1');
  assert.equal(h.toasts[0].type, 'error');
  assert.equal(h.toasts[0].opts.action.label, '继续下载');

  // 点击 toast 的「继续下载」应透传 checkpointId 完成续传
  await h.toasts[0].opts.action.run();
  const resumedCall = h.calls.filter((c) => c.channel === 'sftp:download')[1];
  assert.ok(resumedCall);
  assert.equal(resumedCall.payload.checkpointId, 'cp-fail-1');
  assert.equal(h.taskEvents.at(-1).op, 'done');
});

test('sftp/ops: catch preserves checkpoint on retryable transport error and blocks concurrent toast+row resume', async () => {
  let resolveSlow;
  let dlCount = 0;
  const h = await makeHarness(async (channel) => {
    if (channel === 'sftp:download') {
      dlCount += 1;
      if (dlCount === 1) throw new Error('Timeout while fetching metadata');
      return new Promise((resolve) => {
        resolveSlow = () => resolve({ localPath: '/tmp/recover.bin', bytes: 2048 });
      });
    }
    return {};
  });
  h.sessions.set('s1', {
    sessionId: 's1',
    status: 'connected',
    host: { id: 'h1', name: 'srv', username: 'root', host: '10.0.0.1', port: 22 },
  });

  // 1) 续传启动前遇瞬时超时异常（info.retryable === true）：必须保留 checkpointId 与「继续下载」动作
  const hydratedTask = {
    taskId: 'dl-cp-cp-keep-1',
    srcSessionId: '',
    hostId: '',
    hostSummary: 'root@10.0.0.1:22',
    paneId: '',
    remotePath: '/srv/recover.bin',
    localPath: '/tmp/recover.bin',
    checkpointId: 'cp-keep-1',
    bytes: 1024,
    total: 2048,
    items: [{ name: 'recover.bin' }],
  };
  await h.mod.resumeSingleDownloadTask(hydratedTask);
  assert.equal(h.taskEvents[0].op, 'failed');
  assert.equal(h.taskEvents[0].extra.resumable, true);
  assert.equal(h.taskEvents[0].extra.checkpointId, 'cp-keep-1');
  assert.equal(h.toasts[0].opts.action.label, '继续下载');

  // 2) toast 与任务行并发点击同一任务「继续下载」：共享单飞守卫只放行 1 次 sftp:download
  const p1 = h.toasts[0].opts.action.run();
  const p2 = h.mod.resumeSingleDownloadTask(hydratedTask);
  await new Promise((r) => setImmediate(r));
  assert.equal(h.calls.filter((c) => c.channel === 'sftp:download').length, 2, '并发二次点击必须被单飞守卫拦截');
  resolveSlow();
  await Promise.all([p1, p2]);
  assert.equal(h.taskEvents.at(-1).op, 'done');
});

test('sftp/ops: resume refuses cross-host session even on same pane and matches canonical default port 22', async () => {
  const h = await makeHarness(async (channel) => {
    if (channel === 'sftp:download') return { localPath: '/tmp/host.bin', bytes: 512 };
    return {};
  });
  // 同一个 pane 当前连着 host-B（10.0.0.2:22），而断点属于 host-A（10.0.0.1:22）
  h.sessions.set('s1', {
    sessionId: 's1',
    status: 'connected',
    host: { id: 'h-b', name: 'hostB', username: 'root', host: '10.0.0.2' },
  });
  const taskFromHostA = {
    taskId: 'dl-host-a',
    paneId: 'p1',
    srcSessionId: 's1',
    hostId: 'h-a',
    hostSummary: 'root@10.0.0.1:22',
    remotePath: '/srv/host.bin',
    localPath: '/tmp/host.bin',
    checkpointId: 'cp-host-a',
    items: [{ name: 'host.bin' }],
  };
  await h.mod.resumeSingleDownloadTask(taskFromHostA);
  assert.equal(
    h.calls.filter((c) => c.channel === 'sftp:download').length,
    0,
    '同 pane 已切换到其他主机时绝不可发 sftp:download 跨主机覆盖',
  );
  assert.ok(h.toasts.some((t) => t.type === 'error' && /root@10\.0\.0\.1:22/.test(t.msg)));

  // 连回 host-A（port 省略默认 22）应精确匹配规范化 hostSummary 并成功续传
  h.sessions.set('s2', {
    sessionId: 's2',
    status: 'connected',
    host: { id: 'h-a', name: 'hostA', username: 'root', host: '10.0.0.1' },
  });
  await h.mod.resumeSingleDownloadTask(taskFromHostA);
  const dlCalls = h.calls.filter((c) => c.channel === 'sftp:download');
  assert.equal(dlCalls.length, 1);
  assert.equal(dlCalls[0].payload.sessionId, 's2');
  assert.equal(dlCalls[0].payload.checkpointId, 'cp-host-a');
});

test('sftp/ops: stale toast Continue/Retry bails out cleanly after task row is cleared', async () => {
  const h = await makeHarness(async () => ({ localPath: '/tmp/cleared.bin', bytes: 128 }));
  h.sessions.set('s1', {
    sessionId: 's1',
    status: 'connected',
    host: { id: 'h1', name: 'srv', username: 'root', host: '10.0.0.1', port: 22 },
  });
  const liveTasks = new Map();
  const row = {
    taskId: 'dl-stale-toast',
    paneId: 'p1',
    srcSessionId: 's1',
    hostId: 'h1',
    hostSummary: 'root@10.0.0.1:22',
    remotePath: '/srv/cleared.bin',
    localPath: '/tmp/cleared.bin',
    checkpointId: 'cp-stale-1',
    items: [{ name: 'cleared.bin' }],
  };
  liveTasks.set(row.taskId, row);
  h.bindTransferActions({ findTask: (id) => liveTasks.get(id) || null });
  // 模拟用户先在任务中心清除了该行，随后点击已过期 toast 的「继续下载」或「重试」
  liveTasks.delete(row.taskId);
  await h.mod.resumeSingleDownloadTask(row);
  await h.mod.retrySingleDownloadTask(row);
  assert.equal(h.calls.length, 0, '任务行已清除后，过期 toast 不得发起任何下载或清理 IPC');

  // 行仍在但 checkpointId 已被更换/清空时，过期断点续传同样安全退出
  liveTasks.set(row.taskId, { ...row, checkpointId: 'cp-newer-2' });
  await h.mod.resumeSingleDownloadTask(row);
  assert.equal(h.calls.length, 0, 'checkpointId 已变更时过期 toast 不得误重启下载');

  // 行仍在且 checkpointId 匹配时应正常放行
  liveTasks.set(row.taskId, { ...row });
  await h.mod.resumeSingleDownloadTask(row);
  assert.equal(h.calls.filter((c) => c.channel === 'sftp:download').length, 1);
});

test('sftp/ops: old Continue toast after successful resume is a no-op and never restarts overwrite download', async () => {
  const liveTasks = new Map();
  let dlCount = 0;
  const h = await makeHarness(async (channel) => {
    if (channel === 'dialog:saveFile') return '/tmp/once.bin';
    if (channel === 'sftp:download') {
      dlCount += 1;
      if (dlCount === 1) {
        return {
          localPath: '/tmp/once.bin',
          failed: true,
          error: 'channel closed',
          errorCode: 'channel_closed',
          resumable: true,
          checkpointId: 'cp-done-race',
          bytes: 64 * 1024,
          total: 256 * 1024,
        };
      }
      return { localPath: '/tmp/once.bin', bytes: 256 * 1024 };
    }
    return {};
  });
  h.sessions.set('s1', {
    sessionId: 's1',
    status: 'connected',
    host: { id: 'h1', name: 'srv', username: 'root', host: '10.0.0.1', port: 22 },
  });
  await h.mod.downloadEntry({ name: 'report.txt', dir: false }, h.pane);
  assert.equal(h.calls.filter((c) => c.channel === 'sftp:download').length, 1);
  const oldContinueToast = h.toasts.find((t) => t.opts?.action?.label === '继续下载');
  assert.ok(oldContinueToast, '首轮断点中断应弹出继续下载 toast');

  // 第一次点击「继续下载」成功完成：真实状态机把 stage 置为 done 并清空 checkpointId
  await oldContinueToast.opts.action.run();
  assert.equal(h.calls.filter((c) => c.channel === 'sftp:download').length, 2);
  assert.equal(h.taskEvents.at(-1).op, 'done');

  // 同步 liveTasks 为已完成态后，再次点击旧的「继续下载」toast：绝不能降级为覆盖重下！
  const completedLiveRow = {
    taskId: 'dl-1',
    paneId: 'p1',
    srcSessionId: 's1',
    hostId: 'h1',
    hostSummary: 'root@10.0.0.1:22',
    remotePath: '/srv/app/report.txt',
    localPath: '/tmp/once.bin',
    stage: 'done',
    checkpointId: '',
    resumable: false,
    items: [{ name: 'report.txt', state: 'done' }],
  };
  liveTasks.set('dl-1', completedLiveRow);
  h.bindTransferActions({ findTask: (id) => liveTasks.get(id) || null });

  await oldContinueToast.opts.action.run();
  assert.equal(
    h.calls.filter((c) => c.channel === 'sftp:download').length,
    2,
    '任务已完成后再次点击旧继续下载 toast 必须安全空操作，绝不能再次发起覆盖下载',
  );

  // 同理：任务已完成时点击旧重试也不能重复发起下载
  await h.mod.retrySingleDownloadTask(completedLiveRow);
  assert.equal(h.calls.filter((c) => c.channel === 'sftp:download').length, 2);
});

test('sftp/ops: old Retry toast cannot discard a newer attempt checkpoint or restart download', async () => {
  const liveTasks = new Map();
  let dlCount = 0;
  let sharedTask = null;
  const h = await makeHarness(async (channel) => {
    if (channel === 'dialog:saveFile') return '/tmp/retry-race.bin';
    if (channel === 'sftp:download') {
      dlCount += 1;
      if (dlCount === 1) {
        // Attempt 1: 失败且无断点 -> 弹出「重试」toast
        return {
          localPath: '/tmp/retry-race.bin',
          failed: true,
          error: 'transient error before first block',
          errorCode: 'network_reset',
          resumable: false,
          checkpointId: '',
        };
      }
      // Attempt 2: 失败并保留新断点 cp-2
      return {
        localPath: '/tmp/retry-race.bin',
        failed: true,
        error: 'channel closed mid-file',
        errorCode: 'channel_closed',
        resumable: true,
        checkpointId: 'cp-2',
        bytes: 128 * 1024,
        total: 512 * 1024,
      };
    }
    return {};
  });
  h.sessions.set('s1', {
    sessionId: 's1',
    status: 'connected',
    host: { id: 'h1', name: 'srv', username: 'root', host: '10.0.0.1', port: 22 },
  });
  // Attempt 1
  await h.mod.downloadEntry({ name: 'report.txt', dir: false }, h.pane);
  const oldRetryToast = h.toasts.find((t) => t.opts?.action?.label === '重试');
  assert.ok(oldRetryToast, 'Attempt 1 无断点失败应弹出重试 toast');

  // 构造实时行对象，让 Attempt 2 在同一行上推进 attemptGen 并落盘新断点 cp-2
  sharedTask = {
    taskId: 'dl-1',
    paneId: 'p1',
    srcSessionId: 's1',
    hostId: 'h1',
    hostSummary: 'root@10.0.0.1:22',
    remotePath: '/srv/app/report.txt',
    localPath: '/tmp/retry-race.bin',
    stage: 'failed',
    attemptGen: 1,
    checkpointId: '',
    resumable: false,
    items: [{ name: 'report.txt', state: 'failed' }],
  };
  liveTasks.set('dl-1', sharedTask);
  h.bindTransferActions({ findTask: (id) => liveTasks.get(id) || null });

  // Attempt 2 通过任务行重试执行并失败保留 cp-2
  await h.mod.retrySingleDownloadTask(sharedTask);
  sharedTask.attemptGen = 2;
  sharedTask.checkpointId = 'cp-2';
  sharedTask.resumable = true;
  sharedTask.stage = 'failed';
  assert.equal(h.calls.filter((c) => c.channel === 'sftp:download').length, 2);

  // 点击 Attempt 1 的旧「重试」toast：严禁触发 sftp:discardCheckpoint 销毁 cp-2，也严禁发起新 sftp:download！
  await oldRetryToast.opts.action.run();
  assert.equal(
    h.calls.filter((c) => c.channel === 'sftp:discardCheckpoint').length,
    0,
    '旧重试 toast 绝不得调用 sftp:discardCheckpoint 销毁新断点 cp-2',
  );
  assert.equal(
    h.calls.filter((c) => c.channel === 'sftp:download').length,
    2,
    '旧重试 toast 绝不得再次发起 sftp:download',
  );
  assert.equal(sharedTask.checkpointId, 'cp-2');
});
