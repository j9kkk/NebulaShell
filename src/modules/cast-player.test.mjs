import test from 'node:test';
import assert from 'node:assert/strict';
import { compressTimeline, eventsUpTo, advanceTime, formatTime, parseResize, shouldToggleOnSpace, SPACE_EXEMPT_SELECTOR } from './cast-player.js';

test('compressTimeline: idleTimeLimit 把大间隔夹到上限', () => {
  const events = [
    { t: 0, code: 'o', data: 'a' },
    { t: 1, code: 'o', data: 'b' },
    { t: 30, code: 'o', data: 'c' }, // 29s 空档被夹到 2s
    { t: 31, code: 'o', data: 'd' }, // 1s 正常
  ];
  const { items, duration } = compressTimeline(events, 2);
  assert.deepEqual(items.map((i) => i.at), [0, 1, 3, 4]);
  assert.equal(duration, 4);
  // rawAt 保留原始绝对时间，便于调试
  assert.deepEqual(items.map((i) => i.rawAt), [0, 1, 30, 31]);
});

test('compressTimeline: idleTimeLimit=0 关闭压缩，保留真实间隔', () => {
  const events = [
    { t: 0, code: 'o', data: 'a' },
    { t: 30, code: 'o', data: 'b' },
  ];
  const { items, duration } = compressTimeline(events, 0);
  assert.deepEqual(items.map((i) => i.at), [0, 30]);
  assert.equal(duration, 30);
});

test('compressTimeline: 首个事件归零，时间单调不减', () => {
  const events = [
    { t: 5, code: 'o', data: 'x' },
    { t: 6, code: 'o', data: 'y' },
  ];
  const { items } = compressTimeline(events, 2);
  assert.equal(items[0].at, 0);
  for (let i = 1; i < items.length; i += 1) {
    assert.ok(items[i].at >= items[i - 1].at);
  }
});

test('eventsUpTo: seek 到目标时间点应重放前 N 条事件', () => {
  const timeline = compressTimeline(
    [
      { t: 0, code: 'o', data: 'a' },
      { t: 1, code: 'o', data: 'b' },
      { t: 2, code: 'o', data: 'c' },
      { t: 3, code: 'o', data: 'd' },
    ],
    2,
  );
  assert.equal(eventsUpTo(timeline, 0), 1);
  assert.equal(eventsUpTo(timeline, 1.5), 2);
  assert.equal(eventsUpTo(timeline, 2), 3);
  assert.equal(eventsUpTo(timeline, 99), 4);
});

test('advanceTime: 按倍速推进并夹在 [0, duration]', () => {
  assert.equal(advanceTime(0, 1000, 1, 10), 1);
  assert.equal(advanceTime(0, 1000, 2, 10), 2);
  assert.equal(advanceTime(0, 1000, 0.5, 10), 0.5);
  assert.equal(advanceTime(9.8, 1000, 4, 10), 10); // 夹到上限
  assert.equal(advanceTime(0, -500, 1, 10), 0); // 夹到下限
});

test('advanceTime: 4x 下 dtMs 累计等于真实秒数的 4 倍', () => {
  let cur = 0;
  for (let i = 0; i < 10; i += 1) cur = advanceTime(cur, 100, 4, 1000);
  assert.equal(Number(cur.toFixed(3)), 4);
});

test('formatTime: m:ss 与 h:mm:ss', () => {
  assert.equal(formatTime(0), '0:00');
  assert.equal(formatTime(65), '1:05');
  assert.equal(formatTime(3725), '1:02:05');
});

test('parseResize: 合法尺寸与非法输入', () => {
  assert.deepEqual(parseResize('120x40'), { cols: 120, rows: 40 });
  assert.equal(parseResize('bad'), null);
  assert.equal(parseResize(''), null);
});

test('SPACE_EXEMPT_SELECTOR: 空格豁免集合含录像列表项与可交互控件', () => {
  // 列表项(.cast-item / role=option)必须在豁免集合内,否则空格打开录像后
  // 事件冒泡到弹窗会立刻切播放态(评审 P0 抢跑缺陷)。
  assert.ok(SPACE_EXEMPT_SELECTOR.includes('.cast-item'));
  assert.ok(SPACE_EXEMPT_SELECTOR.includes('[role="option"]'));
  for (const s of ['input', 'select', 'textarea', 'button', '.btn']) {
    assert.ok(SPACE_EXEMPT_SELECTOR.includes(s), `应豁免 ${s}`);
  }
});

test('shouldToggleOnSpace: 仅当焦点不在可交互元素/列表项时才接管播放', () => {
  // 焦点在裸区域(如弹窗容器/终端) → 空格接管为播放/暂停
  const bare = { closest: () => null };
  assert.equal(shouldToggleOnSpace('Space', bare), true);
  // 焦点在录像列表项 → 空格应留给列表项(不接管,防抢跑)
  const li = { closest: (sel) => (sel.includes('.cast-item') ? li : null) };
  assert.equal(shouldToggleOnSpace('Space', li), false);
  // 焦点在按钮/输入框 → 不接管
  const btn = { closest: (sel) => (sel.includes('button') ? btn : null) };
  assert.equal(shouldToggleOnSpace('Space', btn), false);
  // 非空格键永不接管
  assert.equal(shouldToggleOnSpace('Enter', bare), false);
  // 没有 closest(target 为空)时安全回退为接管
  assert.equal(shouldToggleOnSpace('Space', null), true);
});
