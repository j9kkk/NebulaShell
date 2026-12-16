// 会话回放器(#modal-cast-player)回归:
// 1) 二分查找定位 seek 目标;2) 连续输出合批写入;3) 拖动节流/代次取消;
// 4) .cast-term 的 inset 布局(避免 addon-fit 把 padding 算进行列导致截断/挡滚动条)。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  compressTimeline,
  eventsUpTo,
  compileOps,
  WRITE_CHUNK_LIMIT,
} from '../src/modules/cast-player.js';

const read = (rel) => readFile(new URL(rel, import.meta.url), 'utf8');

function naiveUpTo(items, t) {
  let n = 0;
  for (const it of items) {
    if (it.at <= t + 1e-9) n += 1;
    else break;
  }
  return n;
}

test('eventsUpTo: 与线性扫描逐点一致(含重复时间戳与 50,000 条长录像)', () => {
  const events = [];
  let t = 0;
  for (let i = 0; i < 50000; i += 1) {
    // 每 7 条共享同一时间戳,制造单调不减的重复 at,验证上界语义
    if (i % 7 === 0) t += 0.013;
    events.push({ t, code: 'o', data: `${i}\r\n` });
  }
  const timeline = compressTimeline(events, 2);
  assert.equal(timeline.items.length, 50000);
  const picks = [-1, 0, 0.0001, timeline.duration / 3, timeline.duration / 2,
    timeline.duration - 0.001, timeline.duration, timeline.duration + 10];
  for (const pick of picks) {
    assert.equal(eventsUpTo(timeline, pick), naiveUpTo(timeline.items, pick), `t=${pick}`);
    assert.equal(eventsUpTo(timeline.items, pick), naiveUpTo(timeline.items, pick), `t=${pick} 数组直传`);
  }
  // 精确落在重复时间戳上:t=第二条事件的时间点应把所有同刻事件都算进去
  const dupAt = timeline.items[8].at;
  let expected = 0;
  while (expected < timeline.items.length && timeline.items[expected].at <= dupAt + 1e-9) expected += 1;
  assert.equal(eventsUpTo(timeline, dupAt), expected);
});

test('eventsUpTo: 空时间轴与非法输入安全返回 0', () => {
  assert.equal(eventsUpTo([], 10), 0);
  assert.equal(eventsUpTo({ items: [] }, 10), 0);
  assert.equal(eventsUpTo(null, 10), 0);
});

test('compileOps: 连续 o 事件合并为单次 write,数据零丢失', () => {
  const items = [
    { code: 'o', data: 'a' },
    { code: 'o', data: 'b' },
    { code: 'o', data: 'c' },
  ];
  const ops = compileOps(items);
  assert.equal(ops.length, 1);
  assert.deepEqual(ops[0], { type: 'write', data: 'abc' });
});

test('compileOps: r 事件在正确位置断开合批并保留顺序', () => {
  const items = [
    { code: 'o', data: 'before' },
    { code: 'r', data: '120x40' },
    { code: 'o', data: 'mid' },
    { code: 'r', data: 'bad' },
    { code: 'r', data: '80x24' },
    { code: 'o', data: 'after' },
  ];
  const ops = compileOps(items);
  assert.deepEqual(ops, [
    { type: 'write', data: 'before' },
    { type: 'resize', cols: 120, rows: 40 },
    { type: 'write', data: 'mid' },
    { type: 'resize', cols: 80, rows: 24 },
    { type: 'write', data: 'after' },
  ]);
});

test('compileOps: 超大输出按 chunkLimit 拆分,拼接后与原文逐字一致', () => {
  const chunk = 'x'.repeat(100);
  const items = [];
  for (let i = 0; i < 500; i += 1) items.push({ code: 'o', data: `${i}:${chunk}\n` });
  const ops = compileOps(items, 0, items.length, 1024);
  assert.ok(ops.every((op) => op.type === 'write'));
  assert.ok(ops.every((op) => op.data.length <= 1024), '每块不得超过上限');
  assert.ok(ops.length > 1 && ops.length < items.length, '应合批而非逐条或塞成一块');
  assert.equal(ops.map((op) => op.data).join(''), items.map((it) => it.data).join(''));
  // 单条事件本身超过上限时也要拆开
  const big = compileOps([{ code: 'o', data: 'y'.repeat(2500) }], 0, 1, 1024);
  assert.deepEqual(big.map((op) => op.data.length), [1024, 1024, 452]);
});

test('compileOps: 50,000 条输出事件合并后 write 次数大幅下降', () => {
  const items = [];
  for (let i = 0; i < 50000; i += 1) {
    items.push({ code: 'o', data: `line ${i}: ${'#'.repeat(12)}\r\n` });
  }
  const totalChars = items.reduce((n, it) => n + it.data.length, 0);
  const ops = compileOps(items);
  const upperBound = Math.ceil(totalChars / WRITE_CHUNK_LIMIT) + 1;
  assert.ok(ops.length <= upperBound, `write 次数 ${ops.length} 应不超过理论分块数 ${upperBound}`);
  assert.ok(ops.length < 100, '50k 条事件应被压到百次以内 write');
  assert.equal(ops.map((op) => op.data).join(''), items.map((it) => it.data).join(''));
});

test('compileOps: start/end 切片与空数据安全', () => {
  const items = [
    { code: 'o', data: '0' },
    { code: 'o', data: '1' },
    { code: 'o', data: '2' },
    { code: 'r', data: '90x30' },
  ];
  assert.deepEqual(compileOps(items, 1, 3), [{ type: 'write', data: '12' }]);
  assert.deepEqual(compileOps(items, 2, 99), [
    { type: 'write', data: '2' },
    { type: 'resize', cols: 90, rows: 30 },
  ]);
  assert.deepEqual(compileOps(items, 5, 8), []);
  assert.deepEqual(compileOps(null, 0, 3), []);
  assert.deepEqual(compileOps([{ code: 'o', data: '' }, { code: 'o', data: null }]), []);
});

test('回放器调度源码约束:二分 seek + 合批 + 拖动节流 + 代次取消 + ResizeObserver', async () => {
  const src = await read('../src/modules/cast-player.js');
  // renderTo 递增代次号,重放作业在每块前检查代次并在落后时中止
  assert.match(src, /P\.seekGen \+= 1/);
  assert.match(src, /P\.seekGen !== job\.gen/);
  // 拖动 input 走 requestAnimationFrame 节流,change 立即落定并取消挂起帧
  assert.match(src, /addEventListener\('input'[\s\S]{0,700}requestAnimationFrame/);
  assert.match(src, /addEventListener\('change'[\s\S]{0,400}cancelAnimationFrame/);
  // seek 重放与增量喂入都通过 compileOps 合批,不再逐条 feed
  assert.match(src, /function pumpRender\(\)[\s\S]{0,900}compileOps\(P\.items/);
  assert.match(src, /function feedUntil\(limit\)[\s\S]{0,400}compileOps\(P\.items/);
  assert.ok(!/function feed\(it\)/.test(src), '逐条 feed 应已移除');
  // 清台也走串行重放队列,避免与排队的旧写入抢 xterm 写队列
  assert.match(src, /function clearStage\(\)[\s\S]{0,600}renderTo\(0\)/);
  // .cast-term 挂 ResizeObserver 重算行列,下一帧统一 fit
  assert.match(src, /new ResizeObserver\(\(\) => scheduleFit\(\)\)/);
  assert.match(src, /P\.ro\.observe\(host\)/);
  assert.match(src, /function scheduleFit\(\)[\s\S]{0,400}P\.fit\.fit\(\)/);
});

test('CSS 回归: .cast-term 用 inset: 8px 且无 padding,addon-fit 不再多算 16px', async () => {
  const css = await read('../src/style.css');
  const rule = css.match(/\.cast-term\s*\{[^}]*\}/)?.[0] || '';
  assert.ok(rule, '找不到 .cast-term 规则');
  assert.match(rule, /inset:\s*8px;/);
  assert.doesNotMatch(rule, /padding\s*:/, '.cast-term 不得有 padding');
  assert.doesNotMatch(rule, /box-sizing\s*:/, '.cast-term 不需要 box-sizing 兜底');
  assert.match(css, /\.cast-term \.xterm\s*\{[^}]*height:\s*100%;/);
  // 回放器内边距与主终端 .term-surface 同一口径(inset,不用 padding)
  assert.match(css.replace(/\/\*[\s\S]*?\*\//g, ''), /\.term-surface\s*\{[^}]*position:\s*absolute;\s*inset:/);
});
