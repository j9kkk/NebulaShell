// 阶段 4 单测：直接导入无 DOM 依赖的 src/modules/cast-player/timeline.js，
// 覆盖时间轴压缩、二分查找、操作合批编译、格式化、列表过滤与子文件行数守卫。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  IDLE_LIMIT,
  SPACE_EXEMPT_SELECTOR,
  WRITE_CHUNK_LIMIT,
  advanceTime,
  castDeleteClearsStage,
  castFileName,
  castRenameOutcome,
  compileOps,
  compressTimeline,
  eventsUpTo,
  filterCastItems,
  formatSize,
  formatTime,
  parseResize,
  shouldToggleOnSpace,
} from '../src/modules/cast-player/timeline.js';
import * as facade from '../src/modules/cast-player.js';

test('timeline.js: compressTimeline 裁剪空闲间隔、归零起点并保留原始 rawAt', () => {
  const { items, duration } = compressTimeline([
    { t: 10, code: 'o', data: 'start' },
    { t: 11.5, code: 'o', data: 'mid' },
    { t: 40, code: 'o', data: 'after-idle' },
    { t: 39, code: 'o', data: 'out-of-order-clamped' },
  ], IDLE_LIMIT);

  assert.deepEqual(items.map((x) => x.at), [0, 1.5, 3.5, 3.5]);
  assert.deepEqual(items.map((x) => x.rawAt), [10, 11.5, 40, 39]);
  assert.equal(duration, 3.5);
  assert.deepEqual(compressTimeline(null), { items: [], duration: 0 });
});

test('timeline.js: eventsUpTo 二分上界语义在边界与重复时间戳处准确', () => {
  const tl = compressTimeline([
    { t: 0, code: 'o', data: 'a' },
    { t: 0, code: 'o', data: 'b' },
    { t: 1.25, code: 'r', data: '100x30' },
    { t: 2.5, code: 'o', data: 'c' },
  ], 0);

  assert.equal(eventsUpTo(tl, -0.5), 0);
  assert.equal(eventsUpTo(tl, 0), 2);
  assert.equal(eventsUpTo(tl, 1.25), 3);
  assert.equal(eventsUpTo(tl.items, 10), 4);
});

test('timeline.js: compileOps 合并连续输出、按序保留 resize 并按 chunkLimit 切分', () => {
  const ops = compileOps([
    { code: 'o', data: 'hello ' },
    { code: 'o', data: 'world' },
    { code: 'r', data: 'invalid' },
    { code: 'r', data: '132x43' },
    { code: 'o', data: '1234567890' },
  ], 0, undefined, 6);

  assert.deepEqual(ops, [
    { type: 'write', data: 'hello ' },
    { type: 'write', data: 'world' },
    { type: 'resize', cols: 132, rows: 43 },
    { type: 'write', data: '123456' },
    { type: 'write', data: '7890' },
  ]);
  assert.equal(WRITE_CHUNK_LIMIT, 64 * 1024);
});

test('timeline.js: advanceTime / formatTime / formatSize / parseResize 边界值', () => {
  assert.equal(advanceTime(1, 500, 2, 10), 2);
  assert.equal(advanceTime(9.5, 1000, 2, 10), 10);
  assert.equal(advanceTime(0.2, -500, 1, 10), 0);

  assert.equal(formatTime(-5), '0:00');
  assert.equal(formatTime(59.9), '0:59');
  assert.equal(formatTime(3661), '1:01:01');

  assert.equal(formatSize(0), '0 B');
  assert.equal(formatSize(512), '512 B');
  assert.equal(formatSize(1536), '1.5 KB');
  assert.equal(formatSize(2 * 1024 * 1024), '2.0 MB');

  assert.deepEqual(parseResize('80x24'), { cols: 80, rows: 24 });
  assert.equal(parseResize('80x'), null);
});

test('timeline.js: filterCastItems 与文件名/快捷键/重命名/删除纯规则', () => {
  const list = [
    { name: 'prod-web.cast', path: '/logs/2026/prod-web.cast' },
    { name: 'db-migrate.cast', path: '/logs/2026/db-migrate.cast' },
    { name: 'staging.cast', path: '/logs/qa/staging.cast' },
  ];
  assert.equal(filterCastItems(list, '').length, 3);
  assert.deepEqual(filterCastItems(list, 'PROD').map((i) => i.name), ['prod-web.cast']);
  assert.deepEqual(filterCastItems(list, '/qa/').map((i) => i.name), ['staging.cast']);
  assert.deepEqual(filterCastItems(null, 'a'), []);

  assert.equal(castFileName('  demo:test*  '), 'demo-test.cast');
  assert.equal(castFileName('..'), '');
  assert.ok(SPACE_EXEMPT_SELECTOR.includes('.cast-item'));
  assert.equal(shouldToggleOnSpace('Space', { closest: () => null }), true);
  assert.equal(shouldToggleOnSpace('Space', { closest: () => ({}) }), false);
  assert.deepEqual(castRenameOutcome('/a.cast', '/a.cast', '/b.cast'), {
    watched: true,
    currentPath: '/b.cast',
    selectedPath: '/b.cast',
  });
  assert.equal(castDeleteClearsStage('/a.cast', '/a.cast'), true);
  assert.equal(castDeleteClearsStage('/a.cast', '/b.cast'), false);
});

test('cast-player 拆分门面 100% 导出兼容且所有子模块 <= 350 行', () => {
  for (const name of [
    'compressTimeline', 'eventsUpTo', 'WRITE_CHUNK_LIMIT', 'compileOps',
    'advanceTime', 'formatTime', 'parseResize', 'castFileName',
    'SPACE_EXEMPT_SELECTOR', 'shouldToggleOnSpace', 'castRenameOutcome',
    'castDeleteClearsStage', 'openCastPlayer', 'openCastItemMenu', '__castPlayerTestHooks',
  ]) {
    assert.ok(name in facade, `cast-player.js 门面必须保留导出 ${name}`);
  }
  const files = [
    '../src/modules/cast-player.js',
    '../src/modules/cast-player/timeline.js',
    '../src/modules/cast-player/playback.js',
    '../src/modules/cast-player/library.js',
    '../src/modules/cast-player/index.js',
  ];
  for (const rel of files) {
    const content = readFileSync(new URL(rel, import.meta.url), 'utf8');
    const lines = content.endsWith('\n') ? content.split('\n').length - 1 : content.split('\n').length;
    assert.ok(lines <= 350, `${rel} 行数 ${lines} 不得超过 350`);
  }
});
