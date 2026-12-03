import test from 'node:test';
import assert from 'node:assert/strict';
import { metricsSnapshotText } from '../src/shared/ai-metrics-snapshot.js';

test('metricsSnapshotText 同时给出当前值、峰值与均值 (D2-2)', () => {
  const host = {
    name: 'edge-hk-01',
    metrics: { cpuPct: 96, memPct: 88, diskPct: 71 },
    hist: { cpu: [40, 96, 62], mem: [70, 88, 80] },
  };
  const text = metricsSnapshotText(host);
  assert.match(text, /CPU 96%/);
  assert.match(text, /内存 88%/);
  assert.match(text, /CPU 峰值 96%/);
  assert.match(text, /内存峰值 88%/);
  // 均值不是峰值也不是当前值：40/96/62 → 66%，70/88/80 → 79%
  assert.match(text, /CPU 均值 66%/);
  assert.match(text, /内存均值 79%/);
  assert.match(text, /磁盘 71%/);
  assert.match(text, /\(edge-hk-01\)$/);
});

test('metricsSnapshotText 兼容裸数组历史，缺指标时给出明确空态', () => {
  const legacy = metricsSnapshotText({ name: 'a', metrics: { cpuPct: 10 }, hist: [10, 20] });
  assert.match(legacy, /CPU 峰值 20%/);
  assert.match(legacy, /CPU 均值 15%/);
  assert.equal(metricsSnapshotText(null), '');
  assert.equal(metricsSnapshotText({ name: 'idle' }), '（idle）暂无可用指标');
  // 非数值历史不参与均值计算，也不产出 NaN%
  const dirty = metricsSnapshotText({ name: 'x', metrics: { cpuPct: 5 }, hist: { cpu: [null, 'oops'] } });
  assert.equal(dirty.includes('NaN'), false);
});
