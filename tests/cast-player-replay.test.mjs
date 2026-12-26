// 会话回放器(#modal-cast-player)回归:
// 1) 二分查找定位 seek 目标;2) 连续输出合批写入;3) 拖动节流/代次取消;
// 4) .cast-term 的 inset 布局(避免 addon-fit 把 padding 算进行列导致截断/挡滚动条)。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { readAllCss } from './helpers/source-bundle.mjs';
import {
  compressTimeline,
  eventsUpTo,
  compileOps,
  WRITE_CHUNK_LIMIT,
  __castPlayerTestHooks as hooks,
} from '../src/modules/cast-player.js';

const read = (rel) => readFile(new URL(rel, import.meta.url), 'utf8');
const readCastPlayerBundle = async () => {
  const dir = new URL('../src/modules/cast-player/', import.meta.url);
  const subs = (await readdir(dir)).filter((n) => n.endsWith('.js')).sort();
  const files = await Promise.all([
    read('../src/modules/cast-player.js'),
    ...subs.map((n) => readFile(new URL(`../src/modules/cast-player/${n}`, import.meta.url), 'utf8')),
  ]);
  return files.join('\n');
};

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
  const src = await readCastPlayerBundle();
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
  const css = await readAllCss(new URL('../src/style.css', import.meta.url));
  const rule = css.match(/\.cast-term\s*\{[^}]*\}/)?.[0] || '';
  assert.ok(rule, '找不到 .cast-term 规则');
  assert.match(rule, /inset:\s*8px;/);
  assert.doesNotMatch(rule, /padding\s*:/, '.cast-term 不得有 padding');
  assert.doesNotMatch(rule, /box-sizing\s*:/, '.cast-term 不需要 box-sizing 兜底');
  assert.match(css, /\.cast-term \.xterm\s*\{[^}]*height:\s*100%;/);
  // 回放器内边距与主终端 .term-surface 同一口径(inset,不用 padding)
  assert.match(css.replace(/\/\*[\s\S]*?\*\//g, ''), /\.term-surface\s*\{[^}]*position:\s*absolute;\s*inset:/);
});

// —— 异步重放状态机行为回归:假 term / rAF / document 直接驱动模块内状态机 ——

function makeTerm() {
  const term = {
    writes: [],
    resets: [],
    pending: [],
    options: {},
    reset() { term.resets.push(term.writes.length); },
    write(data, cb) {
      if (data) term.writes.push(String(data));
      if (cb) term.pending.push(cb);
    },
    resize() {},
  };
  return term;
}

function flushWrites(term, max = 5000) {
  let n = 0;
  while (term.pending.length && n < max) {
    const cb = term.pending.shift();
    cb();
    n += 1;
  }
  return n;
}

function installEnv(term) {
  const prevDoc = globalThis.document;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancel = globalThis.cancelAnimationFrame;
  let seq = 0;
  const rafs = new Map();
  globalThis.document = { getElementById: () => null };
  globalThis.requestAnimationFrame = (fn) => { seq += 1; rafs.set(seq, fn); return seq; };
  globalThis.cancelAnimationFrame = (id) => { rafs.delete(id); };
  const P = hooks.P;
  Object.assign(P, {
    term,
    fit: { fit() {} },
    items: [],
    duration: 0,
    cur: 0,
    idx: 0,
    playing: false,
    speed: 1,
    idle: true,
    raf: 0,
    lastTs: 0,
    loaded: false,
    header: null,
    fileName: '',
    currentPath: '',
    seekGen: 0,
    busy: false,
    pendingRender: null,
    seekRaf: 0,
    dragging: false,
    resumeAfterDrag: false,
  });
  return {
    rafs,
    restore() {
      globalThis.document = prevDoc;
      globalThis.requestAnimationFrame = prevRaf;
      globalThis.cancelAnimationFrame = prevCancel;
    },
  };
}

const recordingEvents = () => {
  const events = [];
  for (let i = 0; i < 300; i += 1) events.push([i * 0.01, 'o', `L${i}\r\n`]);
  events.push([3.5, 'o', 'TAIL-MARKER-A\r\n']);
  events.push([3.6, 'o', 'TAIL-MARKER-B\r\n']);
  return events;
};

test('tick 在重放作业 busy 期间等待不推进 cur,作业落完后继续喂入尾帧不丢失', () => {
  const term = makeTerm();
  const env = installEnv(term);
  try {
    hooks.loadRecording({ header: { version: 2 }, events: recordingEvents() }, 'tail.cast');
    flushWrites(term);
    assert.equal(hooks.P.busy, false);
    const total = hooks.P.items.length;

    // 模拟 4x 播放中拖到 94% 松手:renderTo 在途(busy) + 恢复播放
    hooks.P.speed = 4;
    hooks.seekTo(3.4);
    hooks.play();
    assert.equal(hooks.P.busy, true, '重放作业应占用写队列');
    assert.equal(hooks.P.playing, true);

    // busy 期间跨越大段时间戳:旧实现会把 cur 推到终点并 pause;修复后必须原地等待
    hooks.tick(1000);
    assert.equal(hooks.P.playing, true, 'busy 期间不得暂停');
    assert.equal(hooks.P.cur, 3.4, 'busy 期间不得推进 cur');
    hooks.tick(2000);
    assert.equal(hooks.P.playing, true, '跨 1s 时间戳也不得判结束');
    assert.equal(hooks.P.cur, 3.4);

    // 作业落完:busy 清零,cur 仍停在 3.4,游标落在目标时间点
    flushWrites(term);
    assert.equal(hooks.P.busy, false);
    assert.equal(hooks.P.playing, true);
    assert.equal(hooks.P.cur, 3.4);
    assert.equal(hooks.P.idx, eventsUpTo(hooks.P.items, 3.4));
    assert.ok(hooks.P.idx < total, '尾段事件尚未喂入');

    // 下一帧正常推进到终点并喂入尾段(tick 只拿到当前帧 dt,不会跳尾)
    const beforeWrites = term.writes.length;
    hooks.tick(2250);
    assert.equal(hooks.P.cur, hooks.P.duration);
    assert.equal(hooks.P.playing, false, '到终点自动暂停');
    assert.equal(hooks.P.idx, total, '所有事件都已喂入');
    const tail = term.writes.slice(beforeWrites).join('');
    assert.match(tail, /TAIL-MARKER-A/, '尾段第一条事件不能丢');
    assert.match(tail, /TAIL-MARKER-B/, '最后一条事件不能丢');
  } finally {
    hooks.pause();
    env.restore();
  }
});

test('stop() 取消在途与排队重放:关窗后旧分块不写 term 也不覆盖 P.idx', () => {
  const term = makeTerm();
  const env = installEnv(term);
  try {
    hooks.loadRecording({ header: { version: 2 }, events: recordingEvents() }, 'stop.cast');
    flushWrites(term);

    // 在途作业(仅发出栅栏 write,回调未跑) + 又一个排队作业
    hooks.seekTo(1.0);
    hooks.seekTo(1.5);
    assert.equal(hooks.P.busy, true);
    assert.ok(hooks.P.pendingRender, '应有排队重放作业');
    const writesBeforeStop = term.writes.length;
    const resetsBeforeStop = term.resets.length;

    hooks.stop();
    assert.equal(hooks.P.pendingRender, null, 'stop 必须清空排队作业');
    assert.equal(hooks.P.cur, 0);
    assert.equal(hooks.P.dragging, false);
    const idxAfterStop = hooks.P.idx;
    assert.equal(idxAfterStop, eventsUpTo(hooks.P.items, 1.5), 'idx 停在最后一次 seek 目标');

    // 落完旧的栅栏回调:代次不匹配应立即中止,不 reset / 不写 / 不覆盖 idx
    flushWrites(term);
    assert.equal(hooks.P.busy, false);
    assert.equal(term.writes.length, writesBeforeStop, '旧作业不得继续写终端');
    assert.equal(term.resets.length, resetsBeforeStop, '旧作业不得再 reset');
    assert.equal(hooks.P.idx, idxAfterStop, '旧作业不得把 P.idx 覆盖回更早的 seek 目标');
  } finally {
    env.restore();
  }
});

test('stop() 在分块写入中途取消:下一块回调看到代次落后即中止', () => {
  const term = makeTerm();
  const env = installEnv(term);
  try {
    // 用超长数据制造 >1 个 64K 块
    const big = [];
    for (let i = 0; i < 40; i += 1) big.push([i * 0.01, 'o', 'Z'.repeat(4096)]);
    hooks.loadRecording({ header: { version: 2 }, events: big }, 'chunk.cast');
    flushWrites(term);
    hooks.seekTo(hooks.P.duration);
    // 只跑栅栏回调:此时 reset 已执行并写出了第一块,step 回调还挂在队列里
    const first = term.pending.shift();
    first();
    assert.equal(hooks.P.busy, true);
    assert.ok(term.pending.length > 0, '应有待写下一块的 step 回调');
    const writesAfterFirstChunk = term.writes.length;
    const resetsAfterReset = term.resets.length;
    hooks.stop();
    assert.equal(hooks.P.pendingRender, null);
    flushWrites(term);
    assert.equal(term.writes.length, writesAfterFirstChunk, '取消后不得再写后续块');
    assert.equal(term.resets.length, resetsAfterReset, '取消后不得再次 reset');
    assert.equal(hooks.P.busy, false);
  } finally {
    env.restore();
  }
});

test('loadRecording() 收掉旧拖动态与挂起 seekRaf,并让旧录像在途重放失效', () => {
  const term = makeTerm();
  const env = installEnv(term);
  try {
    hooks.loadRecording({ header: { version: 2 }, events: [[0, 'o', 'OLD-RECORDING\r\n'], [1, 'o', 'old\r\n']] }, 'old.cast');
    flushWrites(term);

    // 模拟正在拖动:有挂起节流帧 + 拖动态 + 在途 seek
    let staleSeekRan = false;
    const staleId = globalThis.requestAnimationFrame(() => { staleSeekRan = true; });
    hooks.P.seekRaf = staleId;
    hooks.P.dragging = true;
    hooks.P.resumeAfterDrag = true;
    hooks.seekTo(0.5);
    assert.equal(hooks.P.busy, true);

    // 切到新录像:清掉拖动态/挂起帧,旧在途作业不得落到新录像终端
    hooks.loadRecording({ header: { version: 2 }, events: [[0, 'o', 'NEW-RECORDING\r\n'], [2, 'o', 'new-tail\r\n']] }, 'new.cast');
    assert.equal(hooks.P.dragging, false, '拖动态必须复位');
    assert.equal(hooks.P.resumeAfterDrag, false);
    assert.equal(hooks.P.seekRaf, 0, '挂起节流帧必须取消');
    assert.equal(env.rafs.has(staleId), false, '旧 seek 回调已从调度表移除');
    assert.equal(staleSeekRan, false);

    const writesAtSwitch = term.writes.length;
    const resetsAtSwitch = term.resets.length;
    flushWrites(term);
    const afterSwitch = term.writes.slice(writesAtSwitch).join('');
    assert.doesNotMatch(afterSwitch, /OLD-RECORDING/, '旧录像在途作业不得写入新录像终端');
    assert.match(afterSwitch, /NEW-RECORDING/, '新录像首屏应写入');
    assert.equal(term.resets.length, resetsAtSwitch + 1, '只应为新录像 reset 一次');
    assert.equal(hooks.P.busy, false);
    assert.equal(hooks.P.duration, 2);
    assert.equal(hooks.P.idx, eventsUpTo(hooks.P.items, 0));
    assert.equal(hooks.P.loaded, true);
  } finally {
    env.restore();
  }
});

test('重放状态机源码约束:tick busy 等待 / stop 取消 / loadRecording 复位', async () => {
  const src = await readCastPlayerBundle();
  assert.match(src, /function tick\(ts\)\s*\{[\s\S]{0,300}?if \(P\.busy\)\s*\{[\s\S]{0,300}?P\.lastTs = ts;[\s\S]{0,200}?requestAnimationFrame\(tick\)/);
  assert.match(src, /function stop\(\)\s*\{[\s\S]{0,300}?P\.seekGen \+= 1;[\s\S]{0,120}?P\.pendingRender = null;/);
  assert.match(src, /function loadRecording\([\s\S]{0,400}?P\.dragging = false;[\s\S]{0,200}?cancelAnimationFrame\(P\.seekRaf\)/);
});
