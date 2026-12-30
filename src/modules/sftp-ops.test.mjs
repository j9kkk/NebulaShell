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
        state: { sessions: new Map() },
        toast: (msg, type, opts) => toasts.push({ msg, type, opts }),
      },
      'src/shared/menu-spec.js': { ctxSections: (s) => s },
      'src/shared/format.js': { fmtDateTime: () => '', fmtMtime: () => '', fmtSize: () => '' },
      'src/modules/keymap.js': { accelOf: () => '' },
      'src/shared/host-util.js': { escapeHtml: (s) => String(s) },
      'src/shared/sftp-error.js': { isUncertainSftpError: () => false },
      'src/modules/remote-editor.js': { openRemoteEditor: async () => ({ status: 'opened' }) },
      'src/modules/file-transfer.js': {
        openLocalPath: (p) => taskEvents.push({ op: 'open', path: p }),
        revealLocalPath: (p) => taskEvents.push({ op: 'reveal', path: p }),
        registerUploadTask: () => ({ taskId: 'u1', isCancelled: () => false, mark() {}, finish() {}, cancelRest() {} }),
        registerDownloadTask: (opts) => ({
          taskId: 'dl-1',
          opts,
          cancelled: () => taskEvents.push({ op: 'cancelled' }),
          done: (bytes) => taskEvents.push({ op: 'done', bytes }),
          failed: (err) => taskEvents.push({ op: 'failed', err }),
        }),
        registerTreeDownloadTask: () => ({ taskId: 't1', isCancelled: () => false, itemDone() {}, finish() {}, failed() {} }),
        taskProgressFromEvent() {},
        submitCopyTask: async () => ({}),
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
  }).then((mod) => ({ mod, pane, calls, toasts, taskEvents }));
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
  assert.deepEqual(h.taskEvents, [{ op: 'done', bytes: 12 }]);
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
