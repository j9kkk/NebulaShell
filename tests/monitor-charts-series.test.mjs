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
  fmtYAxisBytes,
  formatL1HoverText,
  hoverHitSpan,
  nearestIndexByTs,
  nearestIndexByX,
  primaryHoverCoordsOf,
  projectSvgPointToPx,
  resolveNetHoverFrame,
  selectSeriesTierForWindow,
  syncMatchToleranceMs,
  visibleMaxOfSeries,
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
  assert.equal(formatL1HoverText('cpu', { v: 42.34, ts }, null, 120_000), '09:05:07 · 42.3%');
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

test('charts-series: viewWindow 上下界裁剪、自动升档细粒度桶、可见切片标尺与 Y 轴格式化 (#3)', () => {
  const now = 1_700_000_000_000;
  const hist = {
    memTotalMB: 8192,
    raw3s: {
      cpu: [10, 20, 30, 95],
      mem: [40, 41, 42, 43],
      rx: [1000, 2000, 3000, 9_000_000],
      tx: [500, 600, 700, 1_000_000],
      ts: [now - 120_000, now - 90_000, now - 60_000, now - 3_000],
      memUsedMB: [3000, 3100, 3200, 3300],
    },
    bucket30s: {
      cpu: [15, 25, 50],
      mem: [40, 41, 42],
      rx: [1500, 2500, 5_000_000],
      tx: [550, 650, 500_000],
      ts: [now - 600_000, now - 90_000, now - 30_000],
      memUsedMB: [3000, 3100, 3200],
    },
    bucket5m: {
      cpu: [12, 22, 45],
      mem: [40, 41, 42],
      rx: [1200, 2200, 4_000_000],
      tx: [500, 600, 400_000],
      ts: [now - 40_000_000, now - 300_000, now],
      memUsedMB: [3000, 3100, 3200],
    },
  };

  // 1) 缩放窗口严格裁剪 t > windowEnd（最新 95% 尖峰在 windowEnd 之后，绝不能钳制在 u=1）
  const win = { startTs: now - 120_000, endTs: now - 60_000 };
  const zoomed = buildTimeAlignedSeries(hist, '1d', 'cpu', CHART_VIEW_W, CHART_VIEW_H, CHART_PAD_X, 6, 100, now, win);
  assert.equal(zoomed.tierSpec.key, '1h', '1d 缩放到 raw3s 覆盖区间内应自动升档至 raw3s');
  assert.deepEqual(zoomed.pts.map((p) => p.v), [10, 20, 30], 'windowEnd 之后的实时采样不得混入缩放窗口');
  assert.equal(zoomed.isSparse, false);

  // 2) 缩放到仅被 bucket30s 覆盖的更早区间：升档到 12h (bucket30s) 而非 raw3s
  const midWin = { startTs: now - 600_000, endTs: now - 30_000 };
  assert.equal(selectSeriesTierForWindow(hist, '1d', midWin).key, '12h');
  // 绝不降粗于 baseRangeKey
  assert.equal(selectSeriesTierForWindow(hist, '1h', midWin).key, '1h');

  // 3) 可见切片最大值排除窗口外 9MB/s 尖峰，网络标尺自适应当前缩放区
  const visMax = visibleMaxOfSeries(hist.raw3s, ['rx', 'tx'], win.startTs, win.endTs);
  assert.equal(visMax, 3000);
  assert.equal(calcNetCeiling(visMax), 10240);

  // 4) Y 轴紧凑网络刻度（去 /s）
  assert.equal(fmtYAxisBytes(null), '–');
  assert.equal(fmtYAxisBytes(0), '0');
  assert.equal(fmtYAxisBytes(10240), '10KB');
  assert.equal(fmtYAxisBytes(2.5 * 1024 * 1024), '2.5MB');

  // 5) Sol Finding #5 & Re-check #4:
  // (a) 框选 2 个已闭合历史粗桶（如 [bucketNow - 120s, bucketNow - 75s]）必须全部保留，不被误拒；
  // (b) 缩放提交时仍处于活跃写入态的尾桶（t + bucketMs > frozenAt）即使后续被 50% 尖峰修改甚至再推新桶，也不得改变缩放切片。
  const bucketNow = Math.floor(now / 30_000) * 30_000;
  const coarseHist = {
    memTotalMB: 8192,
    raw3s: { cpu: [], mem: [], rx: [], tx: [], ts: [], memUsedMB: [] },
    bucket30s: {
      cpu: [8, 10, 20, 25],
      mem: [29, 30, 31, 32],
      rx: [800, 1000, 2000, 3000],
      tx: [400, 500, 600, 700],
      ts: [bucketNow - 120_000, bucketNow - 90_000, bucketNow - 60_000, bucketNow - 30_000],
      memUsedMB: [1900, 2000, 2100, 2200],
    },
    bucket5m: { cpu: [], mem: [], rx: [], tx: [], ts: [], memUsedMB: [] },
  };
  // (a) 2 个已闭合历史粗桶（t = bucketNow-120s 与 bucketNow-90s，均已在 bucketNow 之前闭合）
  const histWin = { startTs: bucketNow - 120_000, endTs: bucketNow - 75_000, frozenAt: bucketNow };
  const histSlice = buildTimeAlignedSeries(coarseHist, '12h', 'cpu', CHART_VIEW_W, CHART_VIEW_H, CHART_PAD_X, 6, 100, bucketNow, histWin);
  assert.deepEqual(histSlice.pts.map((p) => p.v), [8, 10], '已闭合历史粗桶必须保留，不被 t+bucketMs>windowEnd 误裁');

  // (b) 活跃尾桶横跨 windowEnd，windowEnd + 5s 到达尖峰且后续再推新桶，缩放切片依然严格不变
  const coarseWin = { startTs: bucketNow - 90_000, endTs: bucketNow - 15_000, frozenAt: bucketNow - 15_000 };
  const before = buildTimeAlignedSeries(coarseHist, '12h', 'cpu', CHART_VIEW_W, CHART_VIEW_H, CHART_PAD_X, 6, 100, bucketNow - 15_000, coarseWin);
  const beforeNetMax = visibleMaxOfSeries(coarseHist.bucket30s, ['rx', 'tx'], coarseWin.startTs, coarseWin.endTs, { bucketMs: 30_000, isZoomed: true, frozenAt: coarseWin.frozenAt });
  // 模拟 windowEnd + 5s 到达 50% CPU / 8MB/s 尖峰改写活跃尾桶，随后再跨桶推入新桶 bucketNow
  coarseHist.bucket30s.cpu[3] = 50;
  coarseHist.bucket30s.rx[3] = 8 * 1024 * 1024;
  coarseHist.bucket30s.cpu.push(15);
  coarseHist.bucket30s.mem.push(30);
  coarseHist.bucket30s.rx.push(1000);
  coarseHist.bucket30s.tx.push(500);
  coarseHist.bucket30s.ts.push(bucketNow);
  coarseHist.bucket30s.memUsedMB.push(2000);
  const after = buildTimeAlignedSeries(coarseHist, '12h', 'cpu', CHART_VIEW_W, CHART_VIEW_H, CHART_PAD_X, 6, 100, bucketNow + 5_000, coarseWin);
  const afterNetMax = visibleMaxOfSeries(coarseHist.bucket30s, ['rx', 'tx'], coarseWin.startTs, coarseWin.endTs, { bucketMs: 30_000, isZoomed: true, frozenAt: coarseWin.frozenAt });
  assert.deepEqual(after.pts.map((p) => p.v), before.pts.map((p) => p.v), '活跃尾桶被后续尖峰改写且跨桶推进后仍不得改变缩放切片');
  assert.deepEqual(after.pts.map((p) => p.v), [10, 20]);
  assert.equal(afterNetMax, beforeNetMax);
  assert.equal(afterNetMax, 2000);
});

test('charts-series: nearestIndexByTs 与 syncMatchToleranceMs 跨间隔匹配 (#4)', () => {
  assert.equal(syncMatchToleranceMs(3_000), 20_000);
  assert.equal(syncMatchToleranceMs(30_000), 45_000);
  assert.equal(syncMatchToleranceMs(300_000), 450_000);

  const pts = [
    { ts: 100_000, v: 10 },
    { ts: 110_000, v: 20 },
    { ts: 120_000, v: 30 },
  ];
  assert.equal(nearestIndexByTs(pts, 114_000, 20_000), 1);
  assert.equal(nearestIndexByTs(pts, 115_000, 20_000), 1, '等距取靠前的点');
  assert.equal(nearestIndexByTs(pts, 138_000, 20_000), 2, '18s 偏移在 20s 容差内命中');
  assert.equal(nearestIndexByTs(pts, 145_000, 20_000), -1, '25s 滞后超出 20s 容差返回 -1');
  assert.equal(nearestIndexByTs([], 110_000, 20_000), -1);
});

test('monitor/charts 拆分后各文件满足行数门禁', () => {
  for (const rel of ['../src/modules/monitor/charts.js', '../src/modules/monitor/charts-series.js']) {
    const content = readFileSync(new URL(rel, import.meta.url), 'utf8');
    const lines = content.endsWith('\n') ? content.split('\n').length - 1 : content.split('\n').length;
    assert.ok(lines <= 450, `${rel} 行数 ${lines} 不得超过 450`);
  }
  for (const rel of ['../src/modules/monitor/charts-l1.js', '../src/modules/monitor/charts-zoom.js']) {
    const content = readFileSync(new URL(rel, import.meta.url), 'utf8');
    const lines = content.endsWith('\n') ? content.split('\n').length - 1 : content.split('\n').length;
    assert.ok(lines <= 500, `${rel} 行数 ${lines} 不得超过 500`);
  }
});
