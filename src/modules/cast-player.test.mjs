import test from 'node:test';
import assert from 'node:assert/strict';
import { compressTimeline, eventsUpTo, advanceTime, formatTime, parseResize } from './cast-player.js';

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
