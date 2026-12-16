// Batch 4C 回归:SFTP 大目录分批渲染的代次取消与书签管理弹窗的 icon 依赖。
// 复用 e2e/helpers/file-tools-harness.mjs 的 VM 桩,不再往 file-tools.unit.test.mjs 追加。
import assert from 'node:assert/strict';
import test from 'node:test';
import { harness } from './helpers/file-tools-harness.mjs';

test('SFTP 大目录分批渲染:中途切目录取消旧批次,不泄漏旧行污染新目录', async () => {
  const h = await harness('sftp');
  h.connect('old', '/old');
  const oldEntries = Array.from({ length: 1000 }, (_, i) => ({ name: `old_${i}`, dir: false, size: i }));
  const pane = h.mkPane('old', { cwd: '/old', entries: oldEntries });
  const box = pane.el.querySelector('.file-list');
  // 启动旧目录的分批 setTimeout 链(首屏只挂表头,后续每帧 300 行)
  h.module.renderFileList(pane);
  // 立刻切到新目录(2 项)并重绘:旧批次必须被取消,否则会在新 DOM 上继续追加
  pane.cwd = '/new';
  pane.entries = [{ name: 'new_0', dir: false, size: 1 }, { name: 'new_1', dir: false, size: 2 }];
  h.module.renderFileList(pane);
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  const rows = box.children.filter((c) => c.classes.has('file-row') && typeof c.dataset.name === 'string');
  assert.deepEqual(rows.map((r) => r.dataset.name), ['new_0', 'new_1'], '只保留新目录两行,旧批次不得追加');
  assert.ok(rows.every((r) => !String(r.dataset.name).startsWith('old_')), '不得混入旧目录行');
  assert.equal(box.scrollTop, 0, '滚动位置不能被旧批次的 scrollTop 覆写');
});

test('书签管理弹窗:非空书签列表可渲染(icon 依赖已接线,不再 ReferenceError)', async () => {
  const h = await harness('sftp', { invoke: async (channel) => {
    if (channel === 'bookmarks:list') {
      return [
        { hostId: 'a', path: '/srv/app', name: '' },
        { hostId: 'a', path: '/var/log', name: '日志' },
      ];
    }
    return [];
  } });
  h.connect('a', '/srv/app');
  const pane = h.mkPane('a', { cwd: '/srv/app' });
  h.module.openBookmarkManager(pane);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const rows = h.$('#bm-list').children.filter((c) => c.classes.has('bm-row'));
  assert.equal(rows.length, 2, '两条书签各渲染一行');
  assert.ok(rows[0].innerHTML.includes('data-icon="arrowUp"'), '上移按钮图标已渲染');
  assert.ok(rows[0].innerHTML.includes('data-icon="trash"'), '删除按钮图标已渲染');
});