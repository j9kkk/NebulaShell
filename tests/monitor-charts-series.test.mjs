// 阶段 4 单测：直接导入无 DOM 依赖的 src/modules/monitor/charts-series.js，
// 覆盖序列时间对齐、保极值降采样、贝塞尔平滑、网络天花板、坐标映射与浮层布局计算。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  CHART_PAD_X,
  CHART_VIEW_H,
  CHART_VIEW_W,
  L1_CELL_W,
  L1_H,
  L1_NET_W,
  buildL2TooltipHtml,
  buildSmoothPath,
  buildTimeAlignedSeries,
  calcNetCeiling,
  computeL1TooltipPos,
  computeL2TooltipPos,
  decimatePathPoints,
  formatL1HoverText,
  hoverHitSpan,
  nearestIndexByX,
  primaryHoverCoordsOf,
  projectSvgPointToPx,
  resolveNetHoverFrame,
} from '../src/modules/monitor/charts-series.js';

test('charts-series: nearestIndexByX 覆盖对象/元组点、等距取前点、重复 x 与边界', () => {
  assert.equal(nearestIndexByX([], 10), -1);
  assert.equal(nearestIndexByX(null, 10), -1);

  const arrPts = [[10, 1], [20, 2], [20, 3], [40, 4]];
  assert.equal(nearestIndexByX(arrPts, 0), 0);
  assert.equal(nearestIndexByX(arrPts, 15), 0); // 与 10/20 等距取前点
  assert.equal(nearestIndexByX(arrPts, 20), 1); // 重复 x 取最早点
  assert.equal(nearestIndexByX(arrPts, 999), 3);

  const objPts = [{ x: 5 }, { x: 25 }, { x: 50 }];
  assert.equal(nearestIndexByX(objPts, 24), 1);
  assert.equal(nearestIndexByX(objPts, 38), 2);
});

test('charts-series: decimatePathPoints 与 buildSmoothPath 保极值且单点不拉假横线', () => {
  assert.deepEqual(buildSmoothPath([], 20), { dLine: '', dArea: '' });
  assert.deepEqual(buildSmoothPath([{ x: 10, y: 5 }], 20), { dLine: '', dArea: '' });

  // 1440 个点压缩到 120px 宽，内含极端尖峰(y=1)与谷底(y=21)
  const dense = [];
  for (let i = 0; i < 1440; i += 1) {
    const x = 2 + (i / 1439) * 116;
    let y = 12;
    if (i === 512) y = 1;
    if (i === 900) y = 21;
    dense.push({ x, y });
  }
  const reduced = decimatePathPoints(dense);
  assert.ok(reduced.length <= 122, `降采样点数 ${reduced.length} 营收敛到像素尺度`);
  assert.equal(reduced[0], dense[0]);
  assert.equal(reduced[reduced.length - 1], dense[dense.length - 1]);
  assert.ok(reduced.some((p) => p.y === 1), '必须保留峰值点');
  assert.ok(reduced.some((p) => p.y === 21), '必须保留谷值点');

  const path = buildSmoothPath(dense, 21);
  assert.match(path.dLine, /^M /);
  assert.match(path.dLine, / C /);
  assert.match(path.dArea, / Z$/);
});

test('charts-series: buildTimeAlignedSeries 稀疏右对齐、窗口裁剪与无时间戳退化', () => {
  const now = 1_700_000_000_000;
  const hist = {
    memTotalMB: 4096,
    raw3s: {
      cpu: [10, 40, 80],
      mem: [30, 35, 40],
      rx: [1024, 2048, 4096],
      tx: [512, 1024, 2048],
      // 第 1 条超过 1h 窗口，应被裁剪；后 2 条落在窗口最右侧
      ts: [now - 4_000_000, now - 60_000, now],
      memUsedMB: [1024, 1536, 2048],
    },
    bucket30s: { cpu: [], mem: [], rx: [], tx: [], ts: [], memUsedMB: [] },
    bucket5m: { cpu: [], mem: [], rx: [], tx: [], ts: [], memUsedMB: [] },
  };

  const res = buildTimeAlignedSeries(hist, '1h', 'cpu', CHART_VIEW_W, CHART_VIEW_H, CHART_PAD_X, 6, 100, now);
  assert.equal(res.pts.length, 2);
  assert.equal(res.isSparse, true);
  assert.equal(res.timed, true);
  assert.ok(res.firstX > CHART_VIEW_W * 0.9, '仅采最近 60s 时曲线必须右对齐而非铺满');
  assert.equal(res.lastPt.v, 80);

  // 无 ts 旧数据退化为按索引铺满
  const untimed = buildTimeAlignedSeries(
    { raw3s: { cpu: [20, 60], ts: [null, null], memUsedMB: [] } },
    '1h',
    'cpu',
    L1_CELL_W,
    L1_H,
    2,
    3,
    100,
    now,
  );
  assert.equal(untimed.timed, false);
  assert.equal(untimed.isSparse, false);
  assert.equal(untimed.pts[0].x, 2);
  assert.equal(untimed.pts[1].x, L1_CELL_W - 2);
});

test('charts-series: calcNetCeiling 与 hoverHitSpan', () => {
  assert.equal(calcNetCeiling(0), 10240);
  assert.equal(calcNetCeiling(5000), 10240);
  assert.equal(calcNetCeiling(12 * 1024), 20 * 1024);
  assert.equal(calcNetCeiling(3.5 * 1024 * 1024), 5 * 1024 * 1024);

  assert.equal(hoverHitSpan(100, 250, 96, 6), true);
  assert.equal(hoverHitSpan(100, 250, 80, 6), false);
  assert.equal(hoverHitSpan(100, 250, Number.NaN, 6), false);
});

test('charts-series: 坐标投影、浮层文案/HTML 与双向钳制布局', () => {
  const proj = projectSvgPointToPx(130, 32, CHART_VIEW_W, CHART_VIEW_H, 520, 128);
  assert.deepEqual(proj, { px: 260, py: 64 });

  const ts = new Date(2026, 0, 1, 9, 5, 7).getTime();
  assert.equal(formatL1HoverText('cpu', { v: 42.34, ts }, null), '09:05 · 42.3%');
  assert.equal(formatL1HoverText('net', { v: 2048, ts }, { v: 1024, ts }), '09:05 · ↓2KB/s ↑1KB/s');

  const l1Right = computeL1TooltipPos(10, L1_NET_W, L1_H, 80);
  assert.equal(l1Right.left, 18);
  assert.equal(l1Right.top, L1_H + 3);
  const l1Flip = computeL1TooltipPos(250, L1_NET_W, L1_H, 80);
  assert.equal(l1Flip.left, 162);

  const memHtml = buildL2TooltipHtml('mem', {
    ts: [ts],
    vals: [50],
    memUsedMB: [2048],
    memTotalMB: 4096,
  }, 0);
  assert.match(memHtml, /09:05:07/);
  assert.match(memHtml, /50\.0%/);
  assert.match(memHtml, /已用 2GB · 可用 2GB/);

  const l2Flip = computeL2TooltipPos(240, 60, 260, 64, 72, 32);
  assert.equal(l2Flip.side, 'left');
  assert.ok(l2Flip.left >= 2 && l2Flip.left + 72 <= 258);
  assert.ok(l2Flip.top >= 2 && l2Flip.top + 32 <= 62);

  assert.deepEqual(primaryHoverCoordsOf('net', { rxCoords: [], txCoords: [[10, 20]] }), [[10, 20]]);
  const netFrame = resolveNetHoverFrame({
    rx: [null],
    tx: [1024],
    txCoords: [[10, 40]],
  }, 0, 20);
  assert.equal(netFrame.primaryVisible, false);
  assert.deepEqual(netFrame.txPt, [10, 40]);
  assert.equal(netFrame.anchorYSvg, 40);
});

test('monitor/charts 拆分后两个文件均 <= 450 行', () => {
  for (const rel of ['../src/modules/monitor/charts.js', '../src/modules/monitor/charts-series.js']) {
    const content = readFileSync(new URL(rel, import.meta.url), 'utf8');
    const lines = content.endsWith('\n') ? content.split('\n').length - 1 : content.split('\n').length;
    assert.ok(lines <= 450, `${rel} 行数 ${lines} 不得超过 450`);
  }
});
