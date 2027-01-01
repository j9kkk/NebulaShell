// Monitor Issues #1, #2, #3 专项纯函数与 DOM/交互单测：
// - #1 冷启动自适应时间窗（<60s 起步 / 60s~windowMs 扩展 / 12h & 1d 细桶升档 / L1 多机共享窗 / 停采左移）
// - #2 根分区一级目录占比环形图（Top-5 + 其他 + OS 区分未统计已用、单切片零缺口、微切片保底 >=1.5px、0 字节防 NaN）
// - #3 监听端口与进程名（协议筛选、关键词搜索、IPv6 复制方括号、双栈范围短签）
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakeDom } from './helpers/vm-fake-dom.mjs';
import { loadModule } from './helpers/vm-module-loader.mjs';
import * as hostUtil from '../src/shared/host-util.js';
import {
  MIN_ADAPTIVE_WINDOW_MS,
  formatAdaptiveWindowMeta,
  resolveAdaptiveWindow,
} from '../src/modules/monitor/window.js';
import { buildTimeAlignedSeries, formatL1HoverText } from '../src/modules/monitor/charts-series.js';
import { buildDiskPieSlices, computeDonutGeometry, fmtSizeBytes } from '../src/modules/monitor/disk-pie.js';
import { filterListeningPorts, formatPortCopyText, scopeLabelOf } from '../src/modules/monitor/ports.js';

const NOW = 1_765_451_774_000;

function makeHist({ rawTs = [], rawCpu = [], b30Ts = [], b30Cpu = [], b5mTs = [], b5mCpu = [] } = {}) {
  const mk = (ts, cpu) => ({
    ts,
    cpu,
    mem: cpu.map(() => 40),
    rx: cpu.map(() => 2048),
    tx: cpu.map(() => 1024),
    memUsedMB: cpu.map(() => 2048),
  });
  return {
    memTotalMB: 4096,
    raw3s: mk(rawTs, rawCpu),
    bucket30s: mk(b30Ts, b30Cpu),
    bucket5m: mk(b5mTs, b5mCpu),
  };
}

test('#1 window: 起步期(<60s) 固定 60s 底窗右对齐，成长期(2m) 自适应铺满且 1d 自动升档 raw3s', () => {
  // 1) 刚连接 12s（5 点）：使用 60s 底窗，isBootstrap=true
  const bootHist = makeHist({
    rawTs: [NOW - 12_000, NOW - 9_000, NOW - 6_000, NOW - 3_000, NOW],
    rawCpu: [10, 20, 30, 40, 50],
  });
  const bootEff = resolveAdaptiveWindow([{ hist: bootHist }], '1h', NOW);
  assert.equal(bootEff.windowMs, MIN_ADAPTIVE_WINDOW_MS);
  assert.equal(bootEff.isBootstrap, true);
  assert.equal(bootEff.isAdapting, true);
  assert.equal(formatAdaptiveWindowMeta(bootEff), '3s 采样 · 已采 12s/1h');
  const bootSeries = buildTimeAlignedSeries(bootHist, '1h', 'cpu', 260, 64, 8, 6, 100, NOW, bootEff.viewWindow);
  assert.equal(bootSeries.isSparse, true, '起步期首点远离左轴，保留短虚线轨');
  assert.ok(bootSeries.firstX > 180 && bootSeries.firstX < 220, `12s/60s 应占右侧 ~20%，实际 firstX=${bootSeries.firstX}`);

  // 2) 已采 2 分钟（120s）：自动扩窗至 120s 并铺满 100% 宽度，isSparse=false
  const growHist = makeHist({
    rawTs: [NOW - 120_000, NOW - 60_000, NOW],
    rawCpu: [15, 35, 25],
    b30Ts: [NOW - 120_000, NOW - 90_000, NOW - 60_000, NOW - 30_000],
    b30Cpu: [15, 25, 35, 25],
    b5mTs: [NOW - 120_000],
    b5mCpu: [25],
  });
  const eff1h = resolveAdaptiveWindow([{ hist: growHist }], '1h', NOW);
  assert.equal(eff1h.windowMs, 120_000);
  assert.equal(eff1h.isBootstrap, false);
  assert.equal(eff1h.isAdapting, true);
  const s1h = buildTimeAlignedSeries(growHist, '1h', 'cpu', 260, 64, 8, 6, 100, NOW, eff1h.viewWindow);
  assert.equal(s1h.isSparse, false, '2m 自适应铺满全宽，不留 96% 空白虚线');
  assert.equal(s1h.firstX, 8, '首点贴合左轴 padX=8');

  // 3) 切到 1d 时仅 1 个 5m 桶，自动升档 raw3s（显示 3s 采样 · 已采 2m/1d）
  const eff1d = resolveAdaptiveWindow([{ hist: growHist }], '1d', NOW);
  assert.equal(eff1d.tierSpec.key, '1h', '1d 仅 2m 数据应自动升档至 raw3s');
  assert.equal(formatAdaptiveWindowMeta(eff1d), '3s 采样 · 已采 2m/1d');
  const s1d = buildTimeAlignedSeries(growHist, '1d', 'cpu', 260, 64, 8, 6, 100, NOW, eff1d.viewWindow);
  assert.equal(s1d.pts.length, 3, '升档后 1d 呈现完整曲线而非单个孤点');

  // 4) 断采停滞：2m 前连入、最后样本距今 60s → ageMs=180s、spanMs=120s，末点诚实左移离右端
  const staleHist = makeHist({
    rawTs: [NOW - 180_000, NOW - 120_000, NOW - 60_000],
    rawCpu: [20, 30, 40],
  });
  const staleEff = resolveAdaptiveWindow([{ hist: staleHist }], '1h', NOW);
  assert.equal(staleEff.windowMs, 180_000);
  assert.equal(staleEff.spanMs, 120_000);
  const staleSeries = buildTimeAlignedSeries(staleHist, '1h', 'cpu', 260, 64, 8, 6, 100, NOW, staleEff.viewWindow);
  assert.ok(staleSeries.lastPt.x < 190, '停采 60s 后末点应诚实左移，不粘死右边界');
});

test('#1 L1 共享网格时间窗与 <10m 浮层秒级精度', () => {
  const oldHost = { hist: makeHist({ rawTs: [NOW - 600_000, NOW], rawCpu: [20, 40] }) };
  const newHost = { hist: makeHist({ rawTs: [NOW - 120_000, NOW], rawCpu: [10, 30] }) };
  const shared = resolveAdaptiveWindow([oldHost, newHost], '1h', NOW);
  assert.equal(shared.windowMs, 600_000, '多机网格取最老在线主机年龄作为共享窗');

  const oldSeries = buildTimeAlignedSeries(oldHost.hist, '1h', 'cpu', 120, 24, 2, 3, 100, NOW, shared.viewWindow);
  const newSeries = buildTimeAlignedSeries(newHost.hist, '1h', 'cpu', 120, 24, 2, 3, 100, NOW, shared.viewWindow);
  assert.equal(oldSeries.isSparse, false);
  assert.equal(newSeries.isSparse, true, '后连入主机在共享窗内诚实右对齐');

  const ts = new Date(2026, 0, 1, 9, 5, 42).getTime();
  assert.equal(formatL1HoverText('cpu', { v: 33.3, ts }, null, 120_000), '09:05:42 · 33.3%');
  assert.equal(formatL1HoverText('cpu', { v: 33.3, ts }, null, 3_600_000), '09:05 · 33.3%');
});

test('#2 disk-pie: Top-5 + 其他 + OS 区分未统计已用、单切片零缺口、微切片保底与零值防 NaN', () => {
  const GB = 1024 ** 3;
  const linux = buildDiskPieSlices({
    supported: true,
    os: 'linux',
    totalBytes: 100 * GB,
    usedBytes: 50 * GB,
    items: [
      { path: '/var', bytes: 15 * GB },
      { path: '/usr', bytes: 10 * GB },
      { path: '/home', bytes: 5 * GB },
      { path: '/opt', bytes: 3 * GB },
      { path: '/etc', bytes: 2 * GB },
      { path: '/boot', bytes: 1 * GB },
      { path: '/srv', bytes: 0.5 * GB },
    ],
  });
  assert.equal(linux.denom, 50 * GB);
  assert.equal(linux.slices.length, 7, 'Top-5 + 其他目录 + 系统预留/无权限');
  assert.equal(linux.slices[5].label, '其他目录');
  assert.equal(linux.slices[6].label, '系统预留/无权限');
  const sumPct = linux.slices.reduce((a, s) => a + s.pctOfUsed, 0);
  assert.ok(Math.abs(sumPct - 100) < 0.01, `占比总和应为 100%，实际 ${sumPct}`);

  // macOS 未统计文案区分
  const mac = buildDiskPieSlices({
    supported: true,
    os: 'darwin',
    totalBytes: 500 * GB,
    usedBytes: 200 * GB,
    items: [{ path: '/Users', bytes: 120 * GB }],
  });
  assert.equal(mac.slices[1].label, '系统宗卷/快照与未读');

  // 单切片闭合成整圆，无缺口
  const singleArc = computeDonutGeometry([{ label: '/var', bytes: 10 * GB }], { radius: 36 });
  assert.equal(singleArc.length, 1);
  assert.ok(singleArc[0].dashArray.endsWith(' 0'), '单切片不应有 1.5° 缺口');

  // 极小切片保底 >= 1.5 渲染 CSS px（在 84px 渲染尺寸 / 100 viewBox 下对应 >= 1.786 viewBox 单位）且无 NaN
  const tinyArcs = computeDonutGeometry([
    { label: '/var', bytes: 1000 * GB },
    { label: '/tmp', bytes: 1024 },
  ], { radius: 36 });
  assert.equal(tinyArcs.length, 2);
  const renderedCssPx = tinyArcs[1].arcLen * (84 / 100);
  assert.ok(renderedCssPx >= 1.49, `微切片渲染弧长应 >= 1.5 CSS px，实际 ${renderedCssPx}`);
  assert.ok(Number.isFinite(tinyArcs[0].arcLen) && Number.isFinite(tinyArcs[1].dashOffset));

  // denom=0 空环防 NaN
  const empty = buildDiskPieSlices({ supported: true, os: 'linux', totalBytes: 0, usedBytes: 0, items: [] });
  assert.equal(empty.denom, 0);
  assert.deepEqual(computeDonutGeometry(empty.slices), []);
  assert.equal(fmtSizeBytes(1536 * 1024 * 1024), '1.5GB');
});

test('#3 ports: 协议筛选(tcp/tcp6 归一)、关键词筛选、IPv6 复制方括号与双栈短签', () => {
  const items = [
    { proto: 'tcp', addr: '0.0.0.0 / ::', copyAddr: '0.0.0.0', port: 80, process: 'nginx', dualStack: true, scope: 'public' },
    { proto: 'tcp6', addr: '::1', copyAddr: '::1', port: 3000, process: 'node', dualStack: false, scope: 'local' },
    { proto: 'udp', addr: '127.0.0.53', copyAddr: '127.0.0.53', port: 53, process: 'systemd-resolve', dualStack: false, scope: 'local' },
    { proto: 'udp6', addr: '::', copyAddr: '::', port: 5353, process: null, dualStack: false, scope: 'public' },
  ];

  assert.equal(filterListeningPorts(items, { proto: 'tcp' }).length, 2, 'TCP 筛选应同时匹配 tcp 与 tcp6');
  assert.equal(filterListeningPorts(items, { proto: 'udp' }).length, 2, 'UDP 筛选应同时匹配 udp 与 udp6');
  assert.equal(filterListeningPorts(items, { query: 'nginx' }).length, 1);
  assert.equal(filterListeningPorts(items, { query: '5353' }).length, 1);

  assert.equal(formatPortCopyText(items[0]), '0.0.0.0:80');
  assert.equal(formatPortCopyText(items[1]), '[::1]:3000', 'IPv6 复制必须加方括号');
  assert.equal(formatPortCopyText(items[3]), '[::]:5353', 'IPv6 通配复制必须加方括号');

  assert.equal(scopeLabelOf(items[0]), '公开 · 双栈');
  assert.equal(scopeLabelOf(items[1]), '本机');
  assert.equal(scopeLabelOf(items[3]), '公开');
});

test('#2/#3 DOM 集成：index.html 锚点、环形图悬停联动、端口筛选/折展与隐藏停轮询', async () => {
  const html = readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  for (const id of [
    'rp-mon-disk-refresh', 'rp-mon-disk-pie-box',
    'rp-mon-ports-card', 'rp-mon-ports-count', 'rp-mon-ports-refresh',
    'rp-mon-ports-toggle', 'rp-mon-ports-body', 'rp-mon-ports-search',
    'rp-mon-ports-list', 'rp-mon-ports-foot',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html 必须包含 #${id}`);
  }

  const { document, globals } = createFakeDom();
  document.body.innerHTML = `
    <div id="ai-panel" data-tab="monitor">
      <button id="rp-mon-disk-refresh"></button>
      <div id="rp-mon-disk-pie-box" class="hidden"></div>
      <section id="rp-mon-ports-card" class="hidden" data-collapsed="false">
        <span id="rp-mon-ports-count">–</span>
        <button id="rp-mon-ports-refresh"></button>
        <button id="rp-mon-ports-toggle" aria-expanded="true"></button>
        <div id="rp-mon-ports-body">
          <button data-ports-proto="all" aria-pressed="true">全部</button>
          <button data-ports-proto="tcp" aria-pressed="false">TCP</button>
          <button data-ports-proto="udp" aria-pressed="false">UDP</button>
          <input id="rp-mon-ports-search" />
          <button id="rp-mon-ports-search-clear" class="hidden"></button>
          <div id="rp-mon-ports-list"></div>
          <div id="rp-mon-ports-foot" class="hidden"></div>
        </div>
      </section>
    </div>
  `;

  let clearedIntervals = 0;
  let activeIntervals = 0;
  globals.setInterval = () => { activeIntervals += 1; return activeIntervals; };
  globals.clearInterval = () => { clearedIntervals += 1; };

  const diskMod = await loadModule('src/modules/monitor/disk-pie.js', {
    stubs: {
      'src/modules/core.js': { $: (sel) => document.querySelector(sel) },
      'src/shared/host-util.js': hostUtil,
    },
    globals,
  });
  const portsMod = await loadModule('src/modules/monitor/ports.js', {
    stubs: {
      'src/modules/core.js': { $: (sel) => document.querySelector(sel) },
      'src/shared/host-util.js': hostUtil,
    },
    globals,
  });

  const GB = 1024 ** 3;
  const apiCalls = [];
  const fakeApi = async (ch, payload) => {
    apiCalls.push([ch, payload]);
    if (ch === 'ssh:monitorDiskUsage') {
      return {
        supported: true, os: 'linux', mount: '/', totalBytes: 100 * GB, usedBytes: 40 * GB,
        partial: true, cachedAt: NOW,
        items: [{ path: '/var', bytes: 20 * GB }, { path: '/usr', bytes: 10 * GB }],
      };
    }
    if (ch === 'ssh:monitorPorts') {
      return {
        supported: true, os: 'linux', source: 'ss', limitedPermission: true, totalCount: 2, truncated: false,
        cachedAt: NOW,
        items: [
          { proto: 'tcp', addr: '0.0.0.0 / ::', copyAddr: '0.0.0.0', port: 22, process: null, pid: null, pidCount: 0, dualStack: true, scope: 'public' },
          { proto: 'udp', addr: '127.0.0.53', copyAddr: '127.0.0.53', port: 53, process: 'systemd-resolve', pid: 55, pidCount: 1, dualStack: false, scope: 'local' },
        ],
      };
    }
    return null;
  };
  diskMod.bindDiskPieApi(fakeApi);
  portsMod.bindPortsApi(fakeApi);

  const host = { hostKey: 'h1', sessionId: 's1', status: 'connected', supported: true };
  diskMod.syncDiskPieForHost(host);
  portsMod.syncPortsForHost(host);
  await Promise.resolve();
  await Promise.resolve();

  // 1) 环形图渲染与文案校验
  const pieBox = document.getElementById('rp-mon-disk-pie-box');
  assert.equal(pieBox.classList.contains('hidden'), false);
  assert.ok(pieBox.innerHTML.includes('/var'));
  assert.ok(pieBox.innerHTML.includes('系统预留/无权限'));
  assert.ok(pieBox.innerHTML.includes('部分目录无权限'));

  // 2) 端口列表渲染、协议筛选与关键词过滤
  assert.equal(document.getElementById('rp-mon-ports-count').textContent, '2');
  assert.ok(document.getElementById('rp-mon-ports-foot').textContent.includes('权限受限'));
  assert.equal(document.getElementById('rp-mon-ports-list').querySelectorAll('.rp-mon-port-row').length, 2);

  portsMod.setPortsProtoFilter('udp');
  assert.equal(document.getElementById('rp-mon-ports-list').querySelectorAll('.rp-mon-port-row').length, 1);
  portsMod.setPortsProtoFilter('all');
  portsMod.setPortsQuery('systemd');
  assert.equal(document.getElementById('rp-mon-ports-list').querySelectorAll('.rp-mon-port-row').length, 1);

  // 3) 折叠与停止轮询必须回收定时器
  assert.ok(activeIntervals >= 1);
  portsMod.togglePortsCollapsed();
  assert.equal(document.getElementById('rp-mon-ports-body').classList.contains('hidden'), true);
  assert.ok(clearedIntervals >= 1, '折叠后应立即停止 30s 轮询定时器');
  portsMod.stopPortsPolling();
});

test('Sol Round 1 回归: P1 #1 热曲线不回退冷启动 & P1 #2 L1 搜索隐藏主机不影响可见图窗', async () => {
  // P1 #1: 60m 热曲线在时钟推进 1ms（最旧点滑出 1h 窗口）后仍保持 1h 稳态，绝不塌缩回 60s
  const warmHist = makeHist({
    rawTs: [NOW - 3_600_000, NOW - 60_000, NOW],
    rawCpu: [20, 40, 50],
  });
  warmHist.firstSampleTs = NOW - 3_600_000;
  const atFull = resolveAdaptiveWindow([{ hist: warmHist }], '1h', NOW);
  assert.equal(atFull.windowMs, 3_600_000);
  assert.equal(atFull.isAdapting, false);

  const after1ms = resolveAdaptiveWindow([{ hist: warmHist }], '1h', NOW + 1);
  assert.equal(after1ms.windowMs, 3_600_000, '最旧点滑出滚动窗 1ms 后热曲线绝不得回退冷启动');
  assert.equal(after1ms.isAdapting, false);

  // 即使无 firstSampleTs 字段，仅靠保留的历史粗桶时间戳也绝不塌缩
  const warmByBucket = makeHist({
    rawTs: [NOW - 60_000, NOW],
    rawCpu: [40, 50],
    b30Ts: [NOW - 3_600_001, NOW - 60_000, NOW],
    b30Cpu: [20, 40, 50],
  });
  assert.equal(resolveAdaptiveWindow([{ hist: warmByBucket }], '1h', NOW).windowMs, 3_600_000);

  // P1 #2: L1 搜索过滤掉 40m 老主机后，可见的 2m 冷启动主机独占 2m 自适应窗，不被隐藏主机拖宽
  const { document, globals } = createFakeDom();
  document.body.innerHTML = `
    <div id="rp-mon-l1">
      <div id="rp-mon-summary"></div>
      <div class="rp-mon-sort-group">
        <button id="rp-mon-sort-current" data-mon-sort="current-first"></button>
        <button id="rp-mon-sort-error" data-mon-sort="error-first"></button>
      </div>
      <div id="rp-mon-l1-range"><button data-mon-range="1h"></button></div>
      <div id="rp-mon-l1-window-meta"></div>
      <div id="rp-mon-search-wrap"><input id="rp-mon-search" /><button id="rp-mon-search-clear"></button></div>
      <div id="rp-mon-grid"></div>
    </div>
    <div id="rp-mon-l2" class="hidden"></div>
  `;
  const fakeClock = { now: NOW };
  class FakeDate extends Date {
    constructor(...args) { if (args.length === 0) super(fakeClock.now); else super(...args); }
    static now() { return fakeClock.now; }
  }
  globals.Date = FakeDate;
  const state = {
    monitorSort: 'current-first',
    monitorRange: '1h',
    monitorQuery: 'new-web',
    monitorManualExpanded: false,
    sessions: new Map(),
    metrics: new Map(),
    metricHistory: new Map(),
  };
  let capturedWinMs = null;
  const cardsMod = await loadModule('src/modules/monitor/cards.js', {
    stubs: {
      'src/modules/core.js': { $: (sel) => document.querySelector(sel), state },
      'src/shared/host-util.js': hostUtil,
      'src/shared/icons.js': { icon: () => '<svg></svg>' },
      'src/modules/monitor/l2.js': { closeSwitcher: () => {}, syncRangeButtons: () => {} },
    },
    globals,
    onModule: (id, mod) => {
      if (id === 'src/modules/monitor/charts-l1.js') {
        const orig = mod.registerL1HoverSnapshot;
        capturedWinMs = { orig };
      }
    },
  });
  const oldHist = makeHist({ rawTs: [NOW - 2_400_000, NOW], rawCpu: [20, 25] });
  const newHist = makeHist({ rawTs: [NOW - 120_000, NOW], rawCpu: [30, 35] });
  const mkHost = (key, name, hist) => ({
    hostKey: key, name, addr: `${key}:22`, shortAddr: `${key}:22`,
    status: 'connected', supported: true, isCurrent: key === 'new-web', sessionCount: 1,
    metrics: { cpuPct: 30, memPct: 40, diskPct: 20, latencyMs: 10, rxBps: 100, txBps: 50 },
    hist,
  });
  // 搜索框在 >=5 台主机时启用，构造 4 台 40m 老主机 + 1 台 2m 新主机并过滤 'new-web'
  cardsMod.renderL1([
    mkHost('old-db-1', 'old-db-1', oldHist),
    mkHost('old-db-2', 'old-db-2', oldHist),
    mkHost('old-db-3', 'old-db-3', oldHist),
    mkHost('old-db-4', 'old-db-4', oldHist),
    mkHost('new-web', 'new-web', newHist),
  ]);
  const metaText = document.getElementById('rp-mon-l1-window-meta').textContent;
  assert.equal(metaText, '3s 采样 · 已采 2m/1h', '隐藏的 40m 老主机不得把可见 2m 主机的共享窗拉宽到 40m');
  assert.equal(document.getElementById('rp-mon-grid').innerHTML.includes('old-db-1'), false, '过滤后老主机不渲染');
  assert.equal(document.getElementById('rp-mon-grid').innerHTML.includes('new-web'), true, '可见新主机正常渲染');
  assert.ok(capturedWinMs);
});

test('Sol Round 1 回归: P1 #3 环形图已用分母/0已用空环/小未统计不混入其他目录, P1 #4 切主机不卡loading, P1 #5 重连+TTL失效, P1 #10 不支持停轮询, P2 #11/#12', async () => {
  const GB = 1024 ** 3;
  // P1 #3a: scanned > usedBytes 时分母严格保持 usedBytes，不夸大中心读数
  const overScanned = buildDiskPieSlices({
    supported: true, os: 'linux', totalBytes: 100 * GB, usedBytes: 80 * GB,
    items: [{ path: '/var', bytes: 60 * GB }, { path: '/usr', bytes: 40 * GB }],
  });
  assert.equal(overScanned.denom, 80 * GB);
  assert.equal(overScanned.scannedExceedsUsed, true);
  assert.ok(Math.abs(overScanned.slices.reduce((a, s) => a + s.pctOfUsed, 0) - 100) < 0.01);

  // P1 #3b: 上报 usedBytes=0 必须返回空环，绝不因残余 du 画出满环
  const zeroUsed = buildDiskPieSlices({
    supported: true, os: 'linux', totalBytes: 100 * GB, usedBytes: 0,
    items: [{ path: '/var', bytes: 4096 }],
  });
  assert.equal(zeroUsed.denom, 0);
  assert.deepEqual(zeroUsed.slices, []);

  // P1 #3c: 小额未统计差值（<5%）也必须显式标为「系统预留/无权限」，绝不伪装成「其他目录」
  const smallUnmeasured = buildDiskPieSlices({
    supported: true, os: 'linux', totalBytes: 100 * GB, usedBytes: 50 * GB,
    items: [{ path: '/var', bytes: 49.5 * GB }],
  });
  assert.equal(smallUnmeasured.slices.length, 2);
  assert.equal(smallUnmeasured.slices[1].label, '系统预留/无权限');

  // P2 #11: IPv6 保留 %iface 作用域
  assert.equal(
    formatPortCopyText({ proto: 'tcp6', addr: 'fe80::1%eth0', copyAddr: 'fe80::1%eth0', port: 80, dualStack: false }),
    '[fe80::1%eth0]:80',
  );

  // P1 #4, P1 #5, P1 #10, P2 #12 DOM/生命周期集成验证
  const { document, globals } = createFakeDom();
  document.body.innerHTML = `
    <div id="ai-panel" data-tab="monitor">
      <div id="rp-mon-l2">
        <button id="rp-mon-disk-refresh"></button>
        <div id="rp-mon-disk-pie-box" class="hidden"></div>
        <section id="rp-mon-ports-card" class="hidden" data-collapsed="false">
          <span id="rp-mon-ports-count">–</span>
          <button id="rp-mon-ports-refresh"></button>
          <button id="rp-mon-ports-toggle" aria-expanded="true"></button>
          <div id="rp-mon-ports-body">
            <input id="rp-mon-ports-search" />
            <button id="rp-mon-ports-search-clear" class="hidden"></button>
            <div id="rp-mon-ports-list"></div>
            <div id="rp-mon-ports-foot" class="hidden"></div>
          </div>
        </section>
      </div>
    </div>
  `;
  const fakeClock = { now: NOW };
  class FakeDate extends Date {
    constructor(...args) { if (args.length === 0) super(fakeClock.now); else super(...args); }
    static now() { return fakeClock.now; }
  }
  globals.Date = FakeDate;
  const timers = new Map();
  let nextTimerId = 1;
  globals.setInterval = (fn) => { const id = nextTimerId++; timers.set(id, fn); return id; };
  globals.clearInterval = (id) => { timers.delete(id); };

  const diskMod = await loadModule('src/modules/monitor/disk-pie.js', {
    stubs: { 'src/modules/core.js': { $: (sel) => document.querySelector(sel) }, 'src/shared/host-util.js': hostUtil },
    globals,
  });
  const portsMod = await loadModule('src/modules/monitor/ports.js', {
    stubs: { 'src/modules/core.js': { $: (sel) => document.querySelector(sel) }, 'src/shared/host-util.js': hostUtil },
    globals,
  });

  // P1 #4: A(cached) -> B(loading) -> A 必须立即恢复 A 的环形图（不得卡在 B 的 loading）
  let resolveB;
  let diskCalls = 0;
  diskMod.bindDiskPieApi((ch, payload) => {
    diskCalls += 1;
    if (payload.sessionId === 'sA') {
      return Promise.resolve({
        supported: true, os: 'linux', totalBytes: 100 * GB, usedBytes: 20 * GB, cachedAt: fakeClock.now,
        items: [{ path: '/var', bytes: 20 * GB }],
      });
    }
    return new Promise((r) => { resolveB = r; });
  });
  const hostA = { hostKey: 'hA', sessionId: 'sA', primarySession: { connectionEpoch: 1 }, status: 'connected', supported: true };
  const hostB = { hostKey: 'hB', sessionId: 'sB', primarySession: { connectionEpoch: 1 }, status: 'connected', supported: true };
  diskMod.syncDiskPieForHost(hostA);
  await Promise.resolve();
  await Promise.resolve();
  const pieBox = document.getElementById('rp-mon-disk-pie-box');
  assert.ok(pieBox.innerHTML.includes('/var'), 'A 初次渲染成功');

  diskMod.syncDiskPieForHost(hostB);
  assert.ok(pieBox.innerHTML.includes('正在扫描'), '切到 B 显示 B 的 loading');

  diskMod.syncDiskPieForHost(hostA);
  assert.ok(pieBox.innerHTML.includes('/var'), 'P1 #4: 切回 A 必须立刻重绘 A 环形图，不得卡在 B 的 loading');
  resolveB?.({ supported: false });

  // P1 #5: 同 sessionId 重连（connectionEpoch 递增）必须失效缓存重采；TTL 过期也必须重校验
  const callsBeforeReconnect = diskCalls;
  diskMod.syncDiskPieForHost({ ...hostA, primarySession: { connectionEpoch: 2 } });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(diskCalls, callsBeforeReconnect + 1, 'P1 #5: 同 sessionId 重连换代必须失效前端缓存');

  fakeClock.now += 301_000;
  diskMod.syncDiskPieForHost({ ...hostA, primarySession: { connectionEpoch: 2 } });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(diskCalls, callsBeforeReconnect + 2, 'P1 #5: 超过 300s TTL 必须向后端重新校验');

  // P1 #10: 不支持端口探测时必须停止 30s 轮询，推进定时器触发 0 次额外 IPC
  let portCalls = 0;
  portsMod.bindPortsApi(async () => {
    portCalls += 1;
    return { supported: false };
  });
  portsMod.syncPortsForHost(hostA);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(portCalls, 1);
  assert.equal(timers.size, 0, 'P1 #10: unsupported 响应后必须立即清除 30s 轮询定时器');
  for (const fn of [...timers.values()]) fn();
  assert.equal(portCalls, 1, 'unsupported 后绝不继续后台轮询');

  // P2 #12: dropDiskPieCache / dropPortsCache 回收后重新打开会发起新采集
  diskMod.dropDiskPieCache('hA');
  const callsBeforeReopen = diskCalls;
  diskMod.syncDiskPieForHost({ ...hostA, primarySession: { connectionEpoch: 2 } });
  assert.equal(diskCalls, callsBeforeReopen + 1, 'P2 #12: 回收缓存后重新访问必须重新采集');
});

test('Sol Round 2 回归: P1 #3 粗桶取整不虚增冷启动年龄, P1 #4 usedBytes=null 不伪造满环, P1 #5 cachedAt 新鲜度+刷新失败展示, P2 #8 迟到 unsupported 不停新连接定时器', async () => {
  // P1 #3: 相隔 3s 的 2 个样本（t0 落在 5m 桶第 240s 处），bucket5m 取整起点早 240s，
  // 无论选 1h / 12h / 1d 都必须保持 60s 冷启动底窗、3s 采样时长，绝不虚增到 243s。
  const t0 = 1_765_451_940_000; // 距前一个 5m 整点 240s (1765451700000)
  const t1 = t0 + 3_000;
  const b30Start = Math.floor(t0 / 30_000) * 30_000;
  const b5mStart = Math.floor(t0 / 300_000) * 300_000;
  assert.equal(t0 - b5mStart, 240_000);
  const coldHist = makeHist({
    rawTs: [t0, t1],
    rawCpu: [15, 25],
    b30Ts: [b30Start],
    b30Cpu: [20],
    b5mTs: [b5mStart],
    b5mCpu: [20],
  });
  coldHist.firstSampleTs = t0;
  for (const rk of ['1h', '12h', '1d']) {
    const eff = resolveAdaptiveWindow([{ hist: coldHist }], rk, t1);
    assert.equal(eff.windowMs, MIN_ADAPTIVE_WINDOW_MS, `${rk} 下 2 样本间隔 3s 必须保持 60s 底窗`);
    assert.equal(eff.spanMs, 3_000, `${rk} 下 spanMs 不得被 bucket5m 取整边界虚增`);
    assert.equal(eff.isBootstrap, true);
    assert.equal(formatAdaptiveWindowMeta(eff), `3s 采样 · 已采 3s/${rk}`);
  }
  // 即使没有 firstSampleTs，仅凭 raw3s 与同桶 bucket5m 也不得把年龄虚增到 243s
  const coldNoFirst = makeHist({
    rawTs: [t0, t1],
    rawCpu: [15, 25],
    b5mTs: [b5mStart],
    b5mCpu: [20],
  });
  assert.equal(resolveAdaptiveWindow([{ hist: coldNoFirst }], '1d', t1).windowMs, MIN_ADAPTIVE_WINDOW_MS);
  assert.equal(resolveAdaptiveWindow([{ hist: coldNoFirst }], '1d', t1).spanMs, 3_000);

  // P1 #4: usedBytes 为 null/undefined（df 缺失）时绝不用 scanned 伪造 100% 已用环
  const missingUsed = buildDiskPieSlices({
    supported: true, os: 'linux', totalBytes: null, usedBytes: null,
    items: [{ path: '/var', bytes: 1024 }],
  });
  assert.equal(missingUsed.missingUsedBytes, true);
  assert.equal(missingUsed.denom, 0);
  assert.deepEqual(missingUsed.slices, []);

  // P1 #4 DOM + P1 #5 cachedAt 新鲜度与刷新失败展示 + P2 #8 迟到 unsupported 守卫
  const { document, globals } = createFakeDom();
  document.body.innerHTML = `
    <div id="ai-panel" data-tab="monitor">
      <div id="rp-mon-l2">
        <button id="rp-mon-disk-refresh"></button>
        <div id="rp-mon-disk-pie-box" class="hidden"></div>
        <section id="rp-mon-ports-card" class="hidden" data-collapsed="false">
          <span id="rp-mon-ports-count">–</span>
          <button id="rp-mon-ports-refresh"></button>
          <button id="rp-mon-ports-toggle" aria-expanded="true"></button>
          <div id="rp-mon-ports-body">
            <div id="rp-mon-ports-list"></div>
            <div id="rp-mon-ports-foot" class="hidden"></div>
          </div>
        </section>
      </div>
    </div>
  `;
  const fakeClock = { now: NOW };
  class FakeDate extends Date {
    constructor(...args) { if (args.length === 0) super(fakeClock.now); else super(...args); }
    static now() { return fakeClock.now; }
  }
  globals.Date = FakeDate;
  let timerId = 0;
  const timers = new Map();
  globals.setInterval = (fn) => { const id = ++timerId; timers.set(id, fn); return id; };
  globals.clearInterval = (id) => { timers.delete(id); };

  const diskMod = await loadModule('src/modules/monitor/disk-pie.js', {
    stubs: { 'src/modules/core.js': { $: (sel) => document.querySelector(sel) }, 'src/shared/host-util.js': hostUtil },
    globals,
  });
  const portsMod = await loadModule('src/modules/monitor/ports.js', {
    stubs: { 'src/modules/core.js': { $: (sel) => document.querySelector(sel) }, 'src/shared/host-util.js': hostUtil },
    globals,
  });

  // P1 #4 DOM: usedBytes=null 显示不可用提示与重试按钮，不渲染环形 SVG
  const hostNull = { hostKey: 'hNull', sessionId: 'sNull', primarySession: { connectionEpoch: 1 }, status: 'connected', supported: true };
  diskMod.bindDiskPieApi(async () => ({
    supported: true, os: 'linux', totalBytes: null, usedBytes: null, cachedAt: fakeClock.now,
    items: [{ path: '/var', bytes: 1024 }],
  }));
  diskMod.syncDiskPieForHost(hostNull);
  await Promise.resolve();
  await Promise.resolve();
  const pieBox = document.getElementById('rp-mon-disk-pie-box');
  assert.ok(pieBox.innerHTML.includes('无法获取根分区已用容量'), 'P1 #4: usedBytes 缺失必须显示不可用提示');
  assert.equal(pieBox.innerHTML.includes('rp-mon-donut-svg'), false, 'P1 #4: usedBytes 缺失不得渲染伪造环形图');

  // P1 #5: 后端返回已老化 299s 的缓存后，2s 后必须触发重校验；若重校验失败，保留旧图并展示错误+重试，冷却后可再校验
  const GB = 1024 ** 3;
  let diskAttempt = 0;
  diskMod.bindDiskPieApi(async () => {
    diskAttempt += 1;
    if (diskAttempt === 1) {
      return {
        supported: true, os: 'linux', totalBytes: 100 * GB, usedBytes: 40 * GB,
        cachedAt: fakeClock.now - 299_000,
        items: [{ path: '/var', bytes: 20 * GB }],
      };
    }
    if (diskAttempt === 2) {
      throw new Error('network timeout');
    }
    return {
      supported: true, os: 'linux', totalBytes: 100 * GB, usedBytes: 45 * GB,
      cachedAt: fakeClock.now,
      items: [{ path: '/var', bytes: 25 * GB }],
    };
  });
  const hostTtl = { hostKey: 'hTtl', sessionId: 'sTtl', primarySession: { connectionEpoch: 1 }, status: 'connected', supported: true };
  diskMod.syncDiskPieForHost(hostTtl);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(diskAttempt, 1);

  // 推进仅 2s（299s + 2s = 301s >= 300s），必须向后端重校验
  fakeClock.now += 2_000;
  diskMod.syncDiskPieForHost(hostTtl);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(diskAttempt, 2, 'P1 #5: 299s 旧缓存推进 2s 后必须立即重校验，不得再续 300s');
  assert.ok(pieBox.innerHTML.includes('/var'), 'P1 #5: 刷新失败仍保留旧缓存环形图');
  assert.ok(pieBox.innerHTML.includes('network timeout'), 'P1 #5: 刷新失败必须向用户显式展示错误状态');
  assert.ok(pieBox.innerHTML.includes('data-mon="refresh-disk"'), 'P1 #5: 刷新失败必须保留重试入口');

  // 冷却 10s 后再次触发允许自动恢复重校验
  fakeClock.now += 11_000;
  diskMod.syncDiskPieForHost(hostTtl);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(diskAttempt, 3, 'P1 #5: 短冷却后必须允许继续自动重校验');
  assert.equal(pieBox.innerHTML.includes('network timeout'), false, '恢复成功后错误提示应清除');

  // P2 #8: 连接 1 的迟到 unsupported 响应绝不得停掉连接 2 的 30s 轮询定时器
  let resolveOldConn;
  portsMod.bindPortsApi((ch, payload) => {
    if (payload.sessionId === 'sOld') {
      return new Promise((r) => { resolveOldConn = r; });
    }
    return Promise.resolve({
      supported: true, os: 'linux', source: 'ss', totalCount: 1, cachedAt: fakeClock.now,
      items: [{ proto: 'tcp', addr: '0.0.0.0', copyAddr: '0.0.0.0', port: 22, process: 'sshd', pid: 1, pidCount: 1, dualStack: false, scope: 'public' }],
    });
  });
  const hostConn1 = { hostKey: 'hP', sessionId: 'sOld', primarySession: { connectionEpoch: 1 }, status: 'connected', supported: true };
  const hostConn2 = { hostKey: 'hP', sessionId: 'sNew', primarySession: { connectionEpoch: 2 }, status: 'connected', supported: true };
  portsMod.syncPortsForHost(hostConn1);
  portsMod.syncPortsForHost(hostConn2);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(timers.size, 1, '新连接已建立活动轮询定时器');
  // 迟到的旧连接 unsupported 此时返回
  resolveOldConn({ supported: false });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(timers.size, 1, 'P2 #8: 旧连接迟到的 unsupported 绝不得停掉新连接定时器');
  assert.equal(document.getElementById('rp-mon-ports-card').classList.contains('hidden'), false, '新连接端口卡仍保持显示');
});

test('Sol Round 3 回归: P1 #3 raw3s 滑出早期峰值时 1d 降级选 30s 桶保留峰值, P1 #4 已解析 timedOut/incomplete 保留旧环并走 10s 短退避', async () => {
  // P1 #3: 34m 历史，早期（距今 34m 处）存在 90% 峰值；raw3s 仅保留最近 ~30m（已丢弃最前 241.5s），
  // bucket30s 完整覆盖 34m 并保留该 90% 峰值。切到 1d 时绝不得误升档到 raw3s 丢弃峰值，而应选 bucket30s。
  const span34m = 34 * 60_000;
  const start34m = NOW - span34m;
  const raw3sStart = start34m + 241_500; // raw3s 已滑出最前 241.5s（落在 5m 桶宽 300s 之内）
  const b30Ts = [];
  const b30Cpu = [];
  for (let t = Math.floor(start34m / 30_000) * 30_000; t <= NOW; t += 30_000) {
    b30Ts.push(t);
    b30Cpu.push(t <= start34m + 60_000 ? 90 : 20);
  }
  const rawTs = [];
  const rawCpu = [];
  for (let t = raw3sStart; t <= NOW; t += 3_000) {
    rawTs.push(t);
    rawCpu.push(20);
  }
  const b5mTs = [];
  const b5mCpu = [];
  for (let t = Math.floor(start34m / 300_000) * 300_000; t <= NOW; t += 300_000) {
    b5mTs.push(t);
    b5mCpu.push(t <= start34m ? 55 : 20);
  }
  const hist34m = makeHist({ rawTs, rawCpu, b30Ts, b30Cpu, b5mTs, b5mCpu });
  hist34m.firstSampleTs = start34m;
  const eff1d = resolveAdaptiveWindow([{ hist: hist34m }], '1d', NOW);
  assert.equal(eff1d.tierSpec.key, '12h', 'P1 #3: raw3s 缺失前 241.5s 时 1d 必须选 30s 桶(12h)而非 raw3s(1h)');
  const s1d = buildTimeAlignedSeries(hist34m, '1d', 'cpu', 260, 64, 8, 6, 100, NOW, eff1d.viewWindow);
  assert.ok(s1d.pts.some((p) => p.v === 90), 'P1 #3: 30s 桶升档必须完整保留早期 90% 峰值');

  // P1 #4: 已解析的 { timedOut: true } 与 { incomplete: true } 在已有旧环时保留旧环 + 展示错误条 + 10s 短退避（非 300s TTL）
  const { document, globals } = createFakeDom();
  document.body.innerHTML = `
    <div id="ai-panel" data-tab="monitor">
      <div id="rp-mon-l2">
        <button id="rp-mon-disk-refresh"></button>
        <div id="rp-mon-disk-pie-box" class="hidden"></div>
      </div>
    </div>
  `;
  const fakeClock = { now: NOW };
  class FakeDate extends Date {
    constructor(...args) { if (args.length === 0) super(fakeClock.now); else super(...args); }
    static now() { return fakeClock.now; }
  }
  globals.Date = FakeDate;

  const diskMod = await loadModule('src/modules/monitor/disk-pie.js', {
    stubs: { 'src/modules/core.js': { $: (sel) => document.querySelector(sel) }, 'src/shared/host-util.js': hostUtil },
    globals,
  });

  const GB = 1024 ** 3;
  let attempt = 0;
  diskMod.bindDiskPieApi(async () => {
    attempt += 1;
    if (attempt === 1) {
      return {
        supported: true, os: 'linux', totalBytes: 100 * GB, usedBytes: 40 * GB,
        cachedAt: fakeClock.now,
        items: [{ path: '/var', bytes: 20 * GB }],
      };
    }
    if (attempt === 2) {
      return { supported: true, mount: '/', timedOut: true, error: '扫描根分区超时', cachedAt: fakeClock.now };
    }
    if (attempt === 3) {
      return { supported: true, mount: '/', timedOut: false, incomplete: true, error: '根分区扫描输出不完整', cachedAt: fakeClock.now };
    }
    return {
      supported: true, os: 'linux', totalBytes: 100 * GB, usedBytes: 42 * GB,
      cachedAt: fakeClock.now,
      items: [{ path: '/var', bytes: 22 * GB }],
    };
  });

  const host = { hostKey: 'hR3', sessionId: 'sR3', primarySession: { connectionEpoch: 1 }, status: 'connected', supported: true };
  diskMod.syncDiskPieForHost(host);
  await Promise.resolve();
  await Promise.resolve();
  const pieBox = document.getElementById('rp-mon-disk-pie-box');
  assert.equal(attempt, 1);
  assert.ok(pieBox.innerHTML.includes('/var'));

  // 301s 后触发重校验，后端 resolve { timedOut: true }
  fakeClock.now += 301_000;
  diskMod.syncDiskPieForHost(host);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(attempt, 2);
  assert.ok(pieBox.innerHTML.includes('rp-mon-donut-svg'), 'P1 #4: resolved timedOut 必须保留旧环形图');
  assert.ok(pieBox.innerHTML.includes('扫描根分区超时'), 'P1 #4: resolved timedOut 必须展示错误条');
  assert.ok(pieBox.innerHTML.includes('data-mon="refresh-disk"'), 'P1 #4: 必须提供重试入口');

  // 仅推进 11s（绝非 300s TTL）即可再次自动校验，本次后端 resolve { incomplete: true }
  fakeClock.now += 11_000;
  diskMod.syncDiskPieForHost(host);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(attempt, 3, 'P1 #4: resolved timedOut 应走 10s 短退避而非 300s TTL');
  assert.ok(pieBox.innerHTML.includes('rp-mon-donut-svg'), 'P1 #4: resolved incomplete 必须继续保留旧环形图');
  assert.ok(pieBox.innerHTML.includes('根分区扫描输出不完整'), 'P1 #4: resolved incomplete 必须展示错误条');

  // 再推进 11s 恢复成功
  fakeClock.now += 11_000;
  diskMod.syncDiskPieForHost(host);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(attempt, 4, 'P1 #4: resolved incomplete 同样应走 10s 短退避并在恢复后清除错误');
  assert.equal(pieBox.innerHTML.includes('根分区扫描输出不完整'), false);
});

test('Sol Round 4 回归: P1 #2 首粗桶跨左界峰值保留并钳至 u=0, P1 #3 初始超时有限自动重试 & 手动 force 失败后退避沿用 force=true', async () => {
  // P1 #2: 90% 峰值严格仅存在于首个 30s 粗桶（其向下取整时间戳早于 windowStart 14s，后续桶全为 20%）
  const span34m = 34 * 60_000;
  const start34m = NOW - span34m; // 1765449734000 -> floor30s 为 1765449720000（早 14s）
  const firstB30 = Math.floor(start34m / 30_000) * 30_000;
  assert.equal(start34m - firstB30, 14_000);
  const b30Ts = [];
  const b30Cpu = [];
  for (let t = firstB30; t <= NOW; t += 30_000) {
    b30Ts.push(t);
    b30Cpu.push(t === firstB30 ? 90 : 20); // 90% 严格仅在首个跨左界桶！
  }
  const rawTs = [];
  const rawCpu = [];
  for (let t = start34m + 241_500; t <= NOW; t += 3_000) {
    rawTs.push(t);
    rawCpu.push(20);
  }
  const b5mTs = [];
  const b5mCpu = [];
  for (let t = Math.floor(start34m / 300_000) * 300_000; t <= NOW; t += 300_000) {
    b5mTs.push(t);
    b5mCpu.push(20);
  }
  const histPeak = makeHist({ rawTs, rawCpu, b30Ts, b30Cpu, b5mTs, b5mCpu });
  histPeak.firstSampleTs = start34m;
  const eff1d = resolveAdaptiveWindow([{ hist: histPeak }], '1d', NOW);
  assert.equal(eff1d.tierSpec.key, '12h');
  const s1d = buildTimeAlignedSeries(histPeak, '1d', 'cpu', 260, 64, 8, 6, 100, NOW, eff1d.viewWindow);
  assert.equal(s1d.pts[0].v, 90, 'P1 #2: 跨左界的首个 30s 桶 90% 峰值绝不得被裁剪');
  assert.equal(s1d.pts[0].x, 8, 'P1 #2: 跨左界首桶横坐标应钳位至 u=0 (padX=8)');
  assert.equal(Math.max(...s1d.pts.map((p) => p.v)), 90);

  // P1 #3 Case A & Case B
  const { document, globals } = createFakeDom();
  document.body.innerHTML = `
    <div id="ai-panel" data-tab="monitor">
      <div id="rp-mon-l2">
        <button id="rp-mon-disk-refresh"></button>
        <div id="rp-mon-disk-pie-box" class="hidden"></div>
      </div>
    </div>
  `;
  const fakeClock = { now: NOW };
  class FakeDate extends Date {
    constructor(...args) { if (args.length === 0) super(fakeClock.now); else super(...args); }
    static now() { return fakeClock.now; }
  }
  globals.Date = FakeDate;

  const diskMod = await loadModule('src/modules/monitor/disk-pie.js', {
    stubs: { 'src/modules/core.js': { $: (sel) => document.querySelector(sel) }, 'src/shared/host-util.js': hostUtil },
    globals,
  });

  // Case A: 尚无有效旧环时初始 timedOut -> 10s 后自动重试（最多 2 次，避免死循环）
  const callsA = [];
  diskMod.bindDiskPieApi(async (_ch, payload) => {
    callsA.push(payload);
    return { supported: true, mount: '/', timedOut: true, error: '扫描根分区超时', cachedAt: fakeClock.now };
  });
  const hostA = { hostKey: 'hCaseA', sessionId: 'sCaseA', primarySession: { connectionEpoch: 1 }, status: 'connected', supported: true };
  diskMod.syncDiskPieForHost(hostA);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(callsA.length, 1);

  fakeClock.now += 11_000;
  diskMod.syncDiskPieForHost(hostA);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(callsA.length, 2, 'Case A: 初始超时 10s 退避后必须自动重试 #1');

  fakeClock.now += 11_000;
  diskMod.syncDiskPieForHost(hostA);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(callsA.length, 3, 'Case A: 初始超时 10s 退避后必须自动重试 #2');

  fakeClock.now += 11_000;
  diskMod.syncDiskPieForHost(hostA);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(callsA.length, 3, 'Case A: 超过 2 次上限后停止自动重试，等待用户手动重试');

  // Case B: 已有有效环后用户手动 force=true 刷新失败 -> 10s 退避重试必须沿用 force=true 绕过 300s 后端缓存，成功后清零
  const GB = 1024 ** 3;
  const callsB = [];
  diskMod.bindDiskPieApi(async (_ch, payload) => {
    callsB.push(payload);
    if (callsB.length === 1) {
      return {
        supported: true, os: 'linux', totalBytes: 100 * GB, usedBytes: 40 * GB,
        cachedAt: fakeClock.now,
        items: [{ path: '/var', bytes: 20 * GB }],
      };
    }
    if (callsB.length === 2) {
      return { supported: true, mount: '/', timedOut: true, error: '手动刷新超时', cachedAt: fakeClock.now };
    }
    return {
      supported: true, os: 'linux', totalBytes: 100 * GB, usedBytes: 55 * GB,
      cachedAt: fakeClock.now,
      items: [{ path: '/var', bytes: 35 * GB }],
    };
  });
  const hostB = { hostKey: 'hCaseB', sessionId: 'sCaseB', primarySession: { connectionEpoch: 1 }, status: 'connected', supported: true };
  diskMod.syncDiskPieForHost(hostB);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(callsB.length, 1);
  assert.equal(callsB[0].force, false);

  // 30s 后（远未到 300s TTL）用户点击手动刷新 force=true，本次超时
  fakeClock.now += 30_000;
  diskMod.syncDiskPieForHost(hostB, { force: true });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(callsB.length, 2);
  assert.equal(callsB[1].force, true);

  // 11s 后常规 3s 推送触发退避重试（未传 force），必须自动带 force=true 以绕过后端 300s 缓存
  fakeClock.now += 11_000;
  diskMod.syncDiskPieForHost(hostB);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(callsB.length, 3, 'Case B: 10s 退避后必须自动重试');
  assert.equal(callsB[2].force, true, 'Case B: 手动 force 刷新失败后的退避重试必须沿用 force=true');

  // 成功后 301s 到期正常重校验不再带 force=true
  fakeClock.now += 301_000;
  diskMod.syncDiskPieForHost(hostB);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(callsB.length, 4);
  assert.equal(callsB[3].force, false, 'Case B: 恢复成功后应清除 retryWithForce 标志');

  // Round 6 P2: 初始 df 失败（supported=true, usedBytes=null）同样触发 10s 有界自动重试（最多 2 次）并在恢复后绘制环形图
  const callsNull = [];
  diskMod.bindDiskPieApi(async (_ch, payload) => {
    callsNull.push(payload);
    if (callsNull.length <= 2) {
      return { supported: true, os: 'linux', totalBytes: null, usedBytes: null, cachedAt: fakeClock.now, items: [] };
    }
    return {
      supported: true, os: 'linux', totalBytes: 100 * GB, usedBytes: 30 * GB,
      cachedAt: fakeClock.now,
      items: [{ path: '/usr', bytes: 15 * GB }],
    };
  });
  const hostNullAuto = { hostKey: 'hNullAuto', sessionId: 'sNullAuto', primarySession: { connectionEpoch: 1 }, status: 'connected', supported: true };
  diskMod.syncDiskPieForHost(hostNullAuto);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(callsNull.length, 1);

  fakeClock.now += 11_000;
  diskMod.syncDiskPieForHost(hostNullAuto);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(callsNull.length, 2, 'Round 6 P2: 初始 usedBytes=null 10s 后必须自动重试 #1');

  fakeClock.now += 11_000;
  diskMod.syncDiskPieForHost(hostNullAuto);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(callsNull.length, 3, 'Round 6 P2: 初始 usedBytes=null 10s 后必须自动重试 #2 并恢复');
  assert.ok(document.getElementById('rp-mon-disk-pie-box').innerHTML.includes('/usr'));
});

test('Sol Round 7 回归: P1 #1 metrics.supported=false 仍独立触发 syncPortsForHost 且端口卡独立于 #rp-mon-cards, P2 #2 端口结构化 timedOut 保活轮询, P2 #3 L1 网络纵轴上限纳入跨左界首粗桶峰值', async () => {
  // 1) index.html 结构校验：#rp-mon-ports-card 位于 #rp-mon-cards 之外（#rp-mon-cards.hidden 不得隐藏端口卡）
  const html = readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  const cardsIdx = html.indexOf('id="rp-mon-cards"');
  const portsIdx = html.indexOf('id="rp-mon-ports-card"');
  assert.ok(cardsIdx > 0 && portsIdx > cardsIdx);
  const cardsOpenIdx = html.lastIndexOf('<div', cardsIdx);
  const between = html.slice(cardsOpenIdx, portsIdx);
  // 统计 #rp-mon-cards 打开后到 #rp-mon-ports-card 前的 <div> 闭合，确认 #rp-mon-cards 已经闭合
  const opens = (between.match(/<div\b/g) || []).length;
  const closes = (between.match(/<\/div>/g) || []).length;
  assert.equal(opens, closes, 'P1 #1: #rp-mon-ports-card 必须在 #rp-mon-cards 闭合之外，绝不随资源卡一起隐藏');

  // 2) l2.js: metrics.supported === false 时，已连接主机仍必须调用 syncPortsForHost 且不得停轮询
  const { document, globals } = createFakeDom();
  document.body.innerHTML = `
    <div id="ai-panel" data-tab="monitor">
      <div id="rp-mon-l2">
        <div id="rp-mon-l2-bar"></div>
        <div id="rp-mon-l2-bar-name"></div>
        <button id="rp-mon-jump"><span id="rp-mon-jump-lbl"></span></button>
        <span id="rp-mon-status-dot"></span>
        <span id="rp-mon-host"></span>
        <span id="rp-mon-state-pill"></span>
        <span id="rp-mon-hero-cur"></span>
        <span id="rp-mon-hero-sess"></span>
        <div id="rp-mon-hero-sub"><span id="rp-mon-lat"></span><span id="rp-mon-addr"></span></div>
        <div id="rp-diag-card" class="hidden"></div>
        <div id="rp-mon-unsupported" class="hidden"></div>
        <div id="rp-mon-cards" class="hidden"></div>
        <button id="rp-mon-l2-zoom-reset" class="hidden"></button>
        <section id="rp-mon-ports-card" class="hidden" data-collapsed="false">
          <span id="rp-mon-ports-count">–</span>
          <button id="rp-mon-ports-refresh"></button>
          <button id="rp-mon-ports-toggle" aria-expanded="true"></button>
          <div id="rp-mon-ports-body">
            <div id="rp-mon-ports-list"></div>
            <div id="rp-mon-ports-foot" class="hidden"></div>
          </div>
        </section>
      </div>
    </div>
  `;
  const fakeClock = { now: NOW };
  class FakeDate extends Date {
    constructor(...args) { if (args.length === 0) super(fakeClock.now); else super(...args); }
    static now() { return fakeClock.now; }
  }
  globals.Date = FakeDate;
  let timerSeq = 0;
  const timers = new Map();
  globals.setInterval = (fn) => { const id = ++timerSeq; timers.set(id, fn); return id; };
  globals.clearInterval = (id) => { timers.delete(id); };

  const portSyncCalls = [];
  let stopPollingCalls = 0;
  const l2Mod = await loadModule('src/modules/monitor/l2.js', {
    stubs: {
      'src/modules/core.js': { $: (sel) => document.querySelector(sel), state: { monitorRange: '1h' } },
      'src/shared/host-util.js': hostUtil,
      'src/shared/icons.js': { icon: () => '<svg></svg>' },
      'src/modules/monitor/disk-pie.js': { resetDiskPieView: () => {}, syncDiskPieForHost: () => {} },
      'src/modules/monitor/ports.js': {
        syncPortsForHost: (h) => { portSyncCalls.push(h.hostKey); },
        stopPortsPolling: () => { stopPollingCalls += 1; },
      },
    },
    globals,
  });

  const unsupMetricsHost = {
    hostKey: 'msys-win', sessionId: 's-msys', name: 'msys-win', addr: '10.0.0.9:22',
    status: 'connected', isCurrent: true, sessionCount: 1, supported: false,
    metrics: { supported: false, latencyMs: 12 },
    hist: makeHist(),
  };
  l2Mod.renderL2([unsupMetricsHost], unsupMetricsHost);
  assert.deepEqual(portSyncCalls, ['msys-win'], 'P1 #1: metrics.supported=false 时仍必须调用 syncPortsForHost');
  assert.equal(stopPollingCalls, 0, 'P1 #1: metrics.supported=false 时不得调用 stopPortsPolling');
  assert.equal(document.getElementById('rp-mon-cards').classList.contains('hidden'), true);
  assert.equal(document.getElementById('rp-mon-unsupported').classList.contains('hidden'), false);

  // 3) P2 #2: ports.js 收到后端结构化 { supported: true, timedOut: true, incomplete: true } 时显示错误与重试，不隐藏卡片且不停 30s 轮询
  const portsMod = await loadModule('src/modules/monitor/ports.js', {
    stubs: { 'src/modules/core.js': { $: (sel) => document.querySelector(sel) }, 'src/shared/host-util.js': hostUtil },
    globals,
  });
  portsMod.bindPortsApi(async () => ({
    supported: true, os: 'windows', timedOut: true, incomplete: true, error: '命令执行超时', cachedAt: fakeClock.now,
  }));
  portsMod.syncPortsForHost(unsupMetricsHost);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(document.getElementById('rp-mon-ports-card').classList.contains('hidden'), false, 'P2 #2: 超时不隐藏端口卡');
  assert.ok(document.getElementById('rp-mon-ports-list').innerHTML.includes('命令执行超时'), 'P2 #2: 展示结构化超时错误');
  assert.equal(timers.size, 1, 'P2 #2: 结构化 timedOut 必须保持 30s 轮询以便自动恢复');

  // 4) P2 #3: L1 网络卡片在初始渲染与原地 patch 两条路径均须把跨左界首个 30s 粗桶的 10 MiB/s 峰值纳入纵轴上限
  const domL1 = createFakeDom();
  domL1.document.body.innerHTML = `
    <div id="rp-mon-l1">
      <div id="rp-mon-summary"></div>
      <div class="rp-mon-sort-group">
        <button id="rp-mon-sort-current" data-mon-sort="current-first"></button>
        <button id="rp-mon-sort-error" data-mon-sort="error-first"></button>
      </div>
      <div id="rp-mon-l1-range"><button data-mon-range="1d"></button></div>
      <div id="rp-mon-l1-window-meta"></div>
      <div id="rp-mon-search-wrap"><input id="rp-mon-search" /><button id="rp-mon-search-clear"></button></div>
      <div id="rp-mon-grid"></div>
    </div>
    <div id="rp-mon-l2" class="hidden"></div>
  `;
  domL1.globals.Date = FakeDate;
  const snapshots = [];
  const cardsMod = await loadModule('src/modules/monitor/cards.js', {
    stubs: {
      'src/modules/core.js': { $: (sel) => domL1.document.querySelector(sel), state: { monitorSort: 'current-first', monitorRange: '1d', monitorQuery: '', monitorManualExpanded: false } },
      'src/shared/host-util.js': hostUtil,
      'src/shared/icons.js': { icon: () => '<svg></svg>' },
      'src/modules/monitor/l2.js': { closeSwitcher: () => {}, syncRangeButtons: () => {} },
    },
    globals: domL1.globals,
    onModule: (id, mod) => {
      if (id === 'src/modules/monitor/charts-l1.js') {
        snapshots.push(mod);
      }
    },
  });

  const span34m = 34 * 60_000;
  const start34m = NOW - span34m;
  const firstB30 = Math.floor(start34m / 30_000) * 30_000;
  const TEN_MB = 10 * 1024 * 1024;
  const b30Ts = [];
  const b30Rx = [];
  for (let t = firstB30; t <= NOW; t += 30_000) {
    b30Ts.push(t);
    b30Rx.push(t === firstB30 ? TEN_MB : 5120); // 10 MiB/s 严格只在首个跨左界 30s 桶，其余 5 KiB/s
  }
  const rawTs = [];
  const rawRx = [];
  for (let t = start34m + 241_500; t <= NOW; t += 3_000) {
    rawTs.push(t);
    rawRx.push(5120);
  }
  const mkNetSeries = (ts, rx) => ({
    ts, cpu: ts.map(() => 10), mem: ts.map(() => 20), rx, tx: ts.map(() => 128), memUsedMB: ts.map(() => 1024),
  });
  const netHost = {
    hostKey: 'net-peak', name: 'net-peak', addr: '10.0.0.8:22', shortAddr: '10.0.0.8:22',
    status: 'connected', supported: true, isCurrent: true, sessionCount: 1,
    metrics: { cpuPct: 10, memPct: 20, diskPct: 30, latencyMs: 10, rxBps: 5120, txBps: 128 },
    hist: {
      firstSampleTs: start34m,
      memTotalMB: 4096,
      raw3s: mkNetSeries(rawTs, rawRx),
      bucket30s: mkNetSeries(b30Ts, b30Rx),
      bucket5m: mkNetSeries([Math.floor(start34m / 300_000) * 300_000, NOW], [TEN_MB / 10, 5120]),
    },
  };

  // 初次渲染 + 原地 patch 两次均验证 5 KiB/s 后续点在 10 MiB/s 上限下贴近底边(>20.5)，而非在漏算时的 10 KiB/s 上限下落在中线(~12)
  cardsMod.renderL1([netHost]);
  const readNetEndpointsY = () => {
    const lineEl = domL1.document.getElementById('rp-mon-grid').querySelector('.mon-mini-line.is-rx');
    assert.ok(lineEl, '应渲染 L1 网络 rx 曲线');
    const d = lineEl.getAttribute('d') || '';
    const pairs = [...d.matchAll(/([0-9.]+)\s+([0-9.]+)/g)].map((m) => [Number(m[1]), Number(m[2])]);
    assert.ok(pairs.length >= 2, `rx 曲线应含至少 2 个坐标对，实际: ${d}`);
    return { firstY: pairs[0][1], lastY: pairs[pairs.length - 1][1] };
  };
  const y1 = readNetEndpointsY();
  assert.ok(y1.firstY < 6, `初始渲染: 10 MiB/s 首峰值应接近顶边，实际 firstY=${y1.firstY}`);
  assert.ok(y1.lastY > 20.5, `初始渲染: 5 KiB/s 在 10 MiB/s 上限下应贴近底边(>20.5)，实际 lastY=${y1.lastY}`);

  // 第二次渲染走 tryPatchL1InPlace（patchMiniWaveCard 路径）
  cardsMod.renderL1([netHost]);
  const y2 = readNetEndpointsY();
  assert.ok(y2.firstY < 6, `原地 patch: 10 MiB/s 首峰值应接近顶边，实际 firstY=${y2.firstY}`);
  assert.ok(y2.lastY > 20.5, `原地 patch: 5 KiB/s 在 10 MiB/s 上限下应贴近底边(>20.5)，实际 lastY=${y2.lastY}`);
});

test('Carbon Final 回归: P1 #1 空态收起 #rp-mon-ports-card, P1 #2 Windows 主机跳过磁盘环形图不发 IPC, P2 #3 端口二次刷新超时保留角标并在页脚展示错误', async () => {
  const { document, globals } = createFakeDom();
  document.body.innerHTML = `
    <div id="ai-panel" data-tab="monitor">
      <div id="rp-monitor">
        <div id="rp-mon-l1" class="hidden"></div>
        <div id="rp-mon-l2">
          <div id="rp-mon-l2-bar"></div>
          <div id="rp-mon-l2-range-bar"></div>
          <div id="rp-mon-hero">
            <span id="rp-mon-status-dot"></span>
            <span id="rp-mon-host"></span>
            <span id="rp-mon-state-pill"></span>
            <span id="rp-mon-hero-cur"></span>
            <span id="rp-mon-hero-sess"></span>
          </div>
          <div id="rp-diag-card"></div>
          <div id="rp-mon-unsupported"></div>
          <div id="rp-mon-cards">
            <button id="rp-mon-disk-refresh"></button>
            <div id="rp-mon-disk-pie-box"></div>
          </div>
          <section id="rp-mon-ports-card" data-collapsed="false">
            <span id="rp-mon-ports-count">–</span>
            <button id="rp-mon-ports-refresh"></button>
            <button id="rp-mon-ports-toggle" aria-expanded="true"></button>
            <div id="rp-mon-ports-body">
              <div id="rp-mon-ports-list"></div>
              <div id="rp-mon-ports-foot" class="hidden"></div>
            </div>
          </section>
          <div id="rp-mon-empty" class="hidden">
            <div id="rp-mon-empty-title"></div>
            <div id="rp-mon-empty-desc"></div>
          </div>
        </div>
      </div>
    </div>
  `;
  const fakeClock = { now: NOW };
  class FakeDate extends Date {
    constructor(...args) { if (args.length === 0) super(fakeClock.now); else super(...args); }
    static now() { return fakeClock.now; }
  }
  globals.Date = FakeDate;
  globals.setInterval = () => 1;
  globals.clearInterval = () => {};

  // 1) P1 #1: renderMonitorEmpty() 必须隐藏 #rp-mon-ports-card
  const drawerMod = await loadModule('src/modules/monitor/drawer.js', {
    stubs: {
      'src/modules/core.js': { $: (sel) => document.querySelector(sel), api: () => Promise.resolve(), state: { sessions: new Map(), metrics: new Map(), metricHistory: new Map() } },
      'src/modules/monitor/store.js': {
        MONITOR_RANGES: { '1h': {} },
        aggregateMonitoredHosts: () => [],
        isLiveHost: () => false,
        monitorDotHosts: () => [],
        recordSessionMetrics: () => {},
      },
      'src/modules/monitor/charts.js': { clearChartHover: () => {}, clearL2Zoom: () => false, clearMonitorHover: () => {}, hasActiveMonitorHover: () => false },
      'src/modules/monitor/cards.js': { renderL1: () => {} },
      'src/modules/monitor/l2.js': { closeSwitcher: () => {}, renderL2: () => {}, bindMonitorRedraw: () => {} },
    },
    globals,
  });
  assert.equal(document.getElementById('rp-mon-ports-card').classList.contains('hidden'), false);
  drawerMod.renderMonitorEmpty();
  assert.equal(document.getElementById('rp-mon-ports-card').classList.contains('hidden'), true, 'P1 #1: 空态必须隐藏 #rp-mon-ports-card');

  // 2) P1 #2: Windows 主机（host.metrics.os === "windows"）静默隐藏磁盘环形图与刷新按钮，0 次 IPC
  const diskMod = await loadModule('src/modules/monitor/disk-pie.js', {
    stubs: { 'src/modules/core.js': { $: (sel) => document.querySelector(sel) }, 'src/shared/host-util.js': hostUtil },
    globals,
  });
  let diskCalls = 0;
  diskMod.bindDiskPieApi(async () => { diskCalls += 1; return { supported: true }; });
  const winHost = {
    hostKey: 'win-box', sessionId: 's-win', primarySession: { connectionEpoch: 1 },
    status: 'connected', supported: true,
    metrics: { supported: true, os: 'windows', cpuPct: 12 },
  };
  diskMod.syncDiskPieForHost(winHost);
  assert.equal(diskCalls, 0, 'P1 #2: Windows 主机绝不得触发 POSIX ssh:monitorDiskUsage');
  assert.equal(document.getElementById('rp-mon-disk-pie-box').classList.contains('hidden'), true);
  assert.equal(document.getElementById('rp-mon-disk-refresh').classList.contains('hidden'), true);

  // 3) P2 #3: 端口首次成功后再次手动刷新超时，计数角标保持 2（不退回 –）且页脚显示刷新失败原因
  const portsMod = await loadModule('src/modules/monitor/ports.js', {
    stubs: { 'src/modules/core.js': { $: (sel) => document.querySelector(sel) }, 'src/shared/host-util.js': hostUtil },
    globals,
  });
  let portAttempt = 0;
  portsMod.bindPortsApi(async () => {
    portAttempt += 1;
    if (portAttempt === 1) {
      return {
        supported: true, os: 'linux', source: 'ss', totalCount: 2, cachedAt: fakeClock.now,
        items: [
          { proto: 'tcp', addr: '0.0.0.0', copyAddr: '0.0.0.0', port: 22, process: 'sshd', pid: 1, pidCount: 1, dualStack: false, scope: 'public' },
          { proto: 'tcp', addr: '127.0.0.1', copyAddr: '127.0.0.1', port: 8080, process: 'node', pid: 2, pidCount: 1, dualStack: false, scope: 'local' },
        ],
      };
    }
    return { supported: true, timedOut: true, incomplete: true, error: '命令执行超时', cachedAt: fakeClock.now };
  });
  const linuxHost = { hostKey: 'h-lnx', sessionId: 's-lnx', primarySession: { connectionEpoch: 1 }, status: 'connected', supported: true };
  portsMod.syncPortsForHost(linuxHost);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(document.getElementById('rp-mon-ports-count').textContent, '2');

  portsMod.syncPortsForHost(linuxHost, { force: true });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(document.getElementById('rp-mon-ports-count').textContent, '2', 'P2 #3: 二次刷新超时时角标须保留旧计数 2，不得退回 –');
  const foot = document.getElementById('rp-mon-ports-foot');
  assert.equal(foot.classList.contains('hidden'), false);
  assert.ok(foot.textContent.includes('刷新失败：命令执行超时'), `P2 #3: 页脚须展示刷新失败原因，实际: ${foot.textContent}`);
});

test('Issue #1 & #2: 部分目录超时切片/动态 ttlMs 对齐 + Docker 容器名展示、多维搜索与 renderSig 更新', async () => {
  const dom = createFakeDom();
  const { document, globals } = dom;
  const NOW = 1_780_000_000_000;
  const fakeClock = { now: NOW };
  class FakeDate extends Date {
    constructor(...args) { if (args.length === 0) super(fakeClock.now); else super(...args); }
    static now() { return fakeClock.now; }
  }
  globals.Date = FakeDate;
  globals.setInterval = () => 1;
  globals.clearInterval = () => {};

  const panel = document.createElement('aside');
  panel.id = 'ai-panel';
  panel.dataset.tab = 'monitor';
  const l2 = document.createElement('div');
  l2.id = 'rp-mon-l2';
  const diskBox = document.createElement('div');
  diskBox.id = 'rp-mon-disk-pie-box';
  const diskRefresh = document.createElement('button');
  diskRefresh.id = 'rp-mon-disk-refresh';
  const portsCard = document.createElement('section');
  portsCard.id = 'rp-mon-ports-card';
  const portsBody = document.createElement('div');
  portsBody.id = 'rp-mon-ports-body';
  const portsList = document.createElement('div');
  portsList.id = 'rp-mon-ports-list';
  const portsCount = document.createElement('span');
  portsCount.id = 'rp-mon-ports-count';
  const portsFoot = document.createElement('div');
  portsFoot.id = 'rp-mon-ports-foot';
  portsCard.appendChild(portsCount);
  portsCard.appendChild(portsBody);
  portsBody.appendChild(portsList);
  portsBody.appendChild(portsFoot);
  l2.appendChild(diskBox);
  l2.appendChild(diskRefresh);
  l2.appendChild(portsCard);
  panel.appendChild(l2);
  document.body.appendChild(panel);

  // 1) disk-pie: 部分超时目录保留环形图 + 动态 60s TTL（30s 内命中缓存不重拉，65s 后自动重校验）
  const diskMod = await loadModule('src/modules/monitor/disk-pie.js', {
    stubs: { 'src/modules/core.js': { $: (sel) => document.querySelector(sel) }, 'src/shared/host-util.js': hostUtil },
    globals,
  });
  let diskFetches = 0;
  diskMod.bindDiskPieApi(async () => {
    diskFetches += 1;
    return {
      supported: true, os: 'linux', mount: '/',
      totalBytes: 100_000, usedBytes: 60_000, availBytes: 40_000,
      scannedBytes: 25_000, partial: true, timedOut: false, incomplete: false,
      timedOutDirs: ['/var'], ttlMs: 60_000, cachedAt: fakeClock.now,
      items: [{ path: '/usr', bytes: 20_000 }, { path: '/home', bytes: 5_000 }],
    };
  });
  const host = { hostKey: 'h-dk', sessionId: 's-dk', primarySession: { connectionEpoch: 1 }, status: 'connected', supported: true, metrics: { os: 'linux' } };
  diskMod.syncDiskPieForHost(host);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(diskFetches, 1);
  assert.ok(diskBox.innerHTML.includes('未扫完/系统预留'));
  assert.ok(diskBox.innerHTML.includes('未扫完: /var'));

  fakeClock.now += 30_000;
  diskMod.syncDiskPieForHost(host);
  assert.equal(diskFetches, 1, '60s 动态 TTL 内不得提前重拉');

  fakeClock.now += 35_000;
  diskMod.syncDiskPieForHost(host);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(diskFetches, 2, '超过 60s 动态 TTL 后应自动重新校验');

  // 2) ports: Docker 容器展示、按容器名/镜像/容器端口搜索、以及容器改名触发 renderSig 重绘
  const portsMod = await loadModule('src/modules/monitor/ports.js', {
    stubs: { 'src/modules/core.js': { $: (sel) => document.querySelector(sel) }, 'src/shared/host-util.js': hostUtil },
    globals,
  });
  let round = 0;
  portsMod.bindPortsApi(async () => {
    round += 1;
    return {
      supported: true, os: 'linux', source: 'ss', totalCount: 2, cachedAt: fakeClock.now,
      items: [
        { proto: 'tcp', addr: '0.0.0.0 / ::', copyAddr: '0.0.0.0', port: 6000, process: 'docker-proxy', pid: 100, pidCount: 1, dualStack: true, scope: 'public', containerName: round === 1 ? 'relay-blue' : 'relay-green', containerPort: 8080, containerImage: 'ghcr.io/org/relay:v2' },
        { proto: 'tcp', addr: '0.0.0.0', copyAddr: '0.0.0.0', port: 22, process: 'sshd', pid: 1, pidCount: 1, dualStack: false, scope: 'public' },
      ],
    };
  });
  portsMod.syncPortsForHost(host);
  await Promise.resolve();
  await Promise.resolve();
  assert.ok(portsList.innerHTML.includes('relay-blue'));
  assert.ok(portsList.innerHTML.includes('→8080'));

  // 搜索镜像名与容器端口均能命中
  const byImg = portsMod.filterListeningPorts([
    { proto: 'tcp', port: 6000, addr: '0.0.0.0', process: 'docker-proxy', containerName: 'relay-blue', containerPort: 8080, containerImage: 'ghcr.io/org/relay:v2' },
    { proto: 'tcp', port: 22, addr: '0.0.0.0', process: 'sshd' },
  ], { query: 'relay:v2' });
  assert.equal(byImg.length, 1);
  assert.equal(byImg[0].port, 6000);

  const byCport = portsMod.filterListeningPorts([
    { proto: 'tcp', port: 6000, addr: '0.0.0.0', process: 'docker-proxy', containerName: 'relay-blue', containerPort: 8080, containerImage: 'ghcr.io/org/relay:v2' },
    { proto: 'tcp', port: 22, addr: '0.0.0.0', process: 'sshd' },
  ], { query: '8080' });
  assert.equal(byCport.length, 1);

  // 容器蓝绿改名（同 cachedAt/同端口/同 PID）必须触发 renderSig 重绘
  portsMod.syncPortsForHost(host, { force: true });
  await Promise.resolve();
  await Promise.resolve();
  assert.ok(portsList.innerHTML.includes('relay-green'), '容器改名后 renderSig 必须触发 DOM 更新');
});
