// T2 交互点击处理器读写分离与量测时序回归测试。
// Run: node --experimental-vm-modules --test tests/fold-click-perf.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDom, loadModule, FakeMouseEvent } from './helpers/vm-module-loader.mjs';
import * as icons from '../src/shared/icons.js';
import * as hostUtil from '../src/shared/host-util.js';

function createRafController() {
  const queue = [];
  const cancelled = new Set();
  let nextId = 1;
  return {
    queue,
    cancelled,
    requestAnimationFrame(fn) {
      const id = nextId++;
      queue.push({ id, fn });
      return id;
    },
    cancelAnimationFrame(id) {
      cancelled.add(id);
    },
    flushOne() {
      const batch = queue.splice(0);
      for (const item of batch) {
        if (!cancelled.has(item.id)) item.fn();
      }
    },
    flushAll() {
      while (queue.length) this.flushOne();
    },
  };
}

function spyPreDimensions(pre, { scrollWidth = 640, clientWidth = 240 } = {}) {
  const counts = { scrollWidth: 0, clientWidth: 0 };
  Object.defineProperty(pre, 'scrollWidth', {
    configurable: true,
    get() {
      counts.scrollWidth += 1;
      return scrollWidth;
    },
  });
  Object.defineProperty(pre, 'clientWidth', {
    configurable: true,
    get() {
      counts.clientWidth += 1;
      return clientWidth;
    },
  });
  return counts;
}

async function loadTurnDom({ withRaf = true } = {}) {
  const { document, globals } = createFakeDom();
  const raf = createRafController();
  const ns = await loadModule('src/modules/ai/turn-dom.js', {
    stubs: {
      'src/modules/ai/bridge.js': {
        aiBridge: {
          ensureThreadContainer: () => null,
          aiStickScroll: () => {},
        },
      },
      'src/modules/ai/diff-chips.js': {
        renderTurnDiffChips: () => null,
      },
      'src/modules/core.js': {
        $: (sel) => document.querySelector(sel),
        copyText: async () => true,
        state: { activeThreadId: null },
        toast: () => {},
      },
      'src/shared/icons.js': icons,
    },
    globals: {
      ...globals,
      requestAnimationFrame: withRaf ? raf.requestAnimationFrame : undefined,
      cancelAnimationFrame: withRaf ? raf.cancelAnimationFrame : undefined,
    },
  });
  return { ns, document, raf };
}

async function loadStepAdapter({ withRaf = true } = {}) {
  const { document, globals } = createFakeDom();
  const raf = createRafController();
  const anchor = document.createElement('div');
  anchor.id = 'ai-confirm-anchor';
  anchor.className = 'hidden';
  document.body.appendChild(anchor);

  const ns = await loadModule('src/modules/ai-agent-ui/step-adapter.js', {
    stubs: {
      'src/shared/icons.js': icons,
      'src/modules/ai/diff-chips.js': {
        summarizeEditDiff: () => null,
      },
      'src/modules/core.js': {
        $: (sel) => document.querySelector(sel),
        api: async () => ({}),
        copyText: async () => true,
      },
      'src/modules/ai-agent-ui/confirm-cards.js': {
        createConfirmCards: () => ({
          requestConfirm: async () => ({}),
          requestDiffConfirm: async () => ({}),
          requestSudoPassword: async () => ({}),
          requestBatchConfirm: async () => ({}),
          stepWritten: () => {},
        }),
      },
    },
    globals: {
      ...globals,
      requestAnimationFrame: withRaf ? raf.requestAnimationFrame : undefined,
      cancelAnimationFrame: withRaf ? raf.cancelAnimationFrame : undefined,
    },
  });
  return { ns, document, raf };
}

test('turn-dom.js: 有 rAF 时点击展开推迟 scrollWidth/clientWidth 量测至 rAF，快速收起取消挂起 rAF', async () => {
  const { ns, document, raf } = await loadTurnDom({ withRaf: true });
  const item = ns.createStepItem({
    tool: 'exec',
    status: 'ok',
    command: 'ps aux',
    output: 'a'.repeat(200),
    durationMs: 120,
  });
  document.body.appendChild(item);

  const head = item.querySelector('.ai-step-head');
  const panel = item.querySelector('.ai-step-detail-panel');
  const code = item.querySelector('.ai-step-detail-code');
  const pre = item.querySelector('.ai-step-detail-pre');
  const reads = spyPreDimensions(pre, { scrollWidth: 620, clientWidth: 220 });

  // 1) 点击展开：同步帧完成状态写入且 0 次布局读取
  head.dispatchEvent(new FakeMouseEvent('click'));
  assert.equal(panel.hidden, false);
  assert.equal(panel.dataset.open, 'true');
  assert.equal(head.getAttribute('aria-expanded'), 'true');
  assert.equal(reads.scrollWidth, 0, '点击同步帧不得读取 pre.scrollWidth');
  assert.equal(reads.clientWidth, 0, '点击同步帧不得读取 pre.clientWidth');
  assert.equal(pre.dataset.scrollable, undefined);
  assert.equal(raf.queue.length, 1, '挂起 1 个合帧 rAF');

  // 2) rAF 触发后量测并写入 scrollable 标记
  raf.flushAll();
  assert.equal(reads.scrollWidth, 1);
  assert.equal(reads.clientWidth, 1);
  assert.equal(pre.dataset.scrollable, '1');
  assert.equal(code.dataset.scrollable, '1');

  // 3) 收起后再展开并立即收起（同帧快速连点）：取消挂起 rAF 且不再读取布局
  head.dispatchEvent(new FakeMouseEvent('click')); // close
  assert.equal(panel.hidden, true);
  assert.equal(raf.queue.length, 0);

  head.dispatchEvent(new FakeMouseEvent('click')); // open -> queues rAF
  assert.equal(raf.queue.length, 1);
  const pendingId = raf.queue[0].id;
  head.dispatchEvent(new FakeMouseEvent('click')); // rapid close -> cancels rAF
  assert.equal(panel.hidden, true);
  assert.equal(head.getAttribute('aria-expanded'), 'false');
  assert.equal(raf.cancelled.has(pendingId), true, '快速收起必须取消挂起 rAF');

  raf.flushAll();
  assert.equal(reads.scrollWidth, 1, '取消后的 rAF 不得再读取 scrollWidth');
  assert.equal(reads.clientWidth, 1, '取消后的 rAF 不得再读取 clientWidth');

  // 4) 导出的 markPreScrollable 保持同步可用
  ns.markPreScrollable(pre);
  assert.equal(reads.scrollWidth, 2, '直接调用 markPreScrollable 仍同步执行');
  assert.equal(pre.dataset.scrollable, '1');
});

test('turn-dom.js: 无 rAF 环境同步回退执行 markPreScrollable', async () => {
  const { ns, document } = await loadTurnDom({ withRaf: false });
  const item = ns.createStepItem({
    tool: 'exec',
    status: 'ok',
    command: 'df -h',
    output: 'long line output',
  });
  document.body.appendChild(item);

  const head = item.querySelector('.ai-step-head');
  const code = item.querySelector('.ai-step-detail-code');
  const pre = item.querySelector('.ai-step-detail-pre');
  const reads = spyPreDimensions(pre, { scrollWidth: 500, clientWidth: 200 });

  head.dispatchEvent(new FakeMouseEvent('click'));
  assert.equal(reads.scrollWidth, 1, '无 rAF 时同步回退量测');
  assert.equal(reads.clientWidth, 1);
  assert.equal(pre.dataset.scrollable, '1');
  assert.equal(code.dataset.scrollable, '1');
});

test('step-adapter.js: 有 rAF 时展开将 markScrollable 与 onGrow 合并推迟至单次 rAF，快速收起取消挂起 rAF', async () => {
  const { ns, document, raf } = await loadStepAdapter({ withRaf: true });
  const mountBox = document.createElement('div');
  document.body.appendChild(mountBox);
  let onGrowCalls = 0;

  const adapter = ns.createAgentAdapter({
    mount: (node) => mountBox.appendChild(node),
    onGrow: () => { onGrowCalls += 1; },
    isActive: () => true,
  });

  const step = { id: 's-1', tool: 'exec', args: { cmd: 'ls -la' } };
  adapter.stepStart(step);
  adapter.stepEnd(step, { status: 'done', exitCode: 0, output: 'wide output', durationMs: 30 });
  onGrowCalls = 0;

  const head = mountBox.querySelector('.ai-step-head');
  const panel = mountBox.querySelector('.ai-step-detail-panel');
  const code = mountBox.querySelector('.ai-step-detail-code');
  const log = mountBox.querySelector('.ai-step-detail-pre');
  const reads = spyPreDimensions(log, { scrollWidth: 700, clientWidth: 260 });

  // 1) 点击展开：同步帧 0 次布局读取、0 次 onGrow，合入单次 rAF
  head.dispatchEvent(new FakeMouseEvent('click'));
  assert.equal(panel.hidden, false);
  assert.equal(panel.dataset.open, 'true');
  assert.equal(head.getAttribute('aria-expanded'), 'true');
  assert.equal(reads.scrollWidth, 0, '点击同步帧不得读取 log.scrollWidth');
  assert.equal(reads.clientWidth, 0, '点击同步帧不得读取 log.clientWidth');
  assert.equal(onGrowCalls, 0, '点击同步帧不得同步调用 onGrow 触发重排');
  assert.equal(raf.queue.length, 1);

  // 2) rAF 触发：单帧完成 markScrollable + onGrow
  raf.flushAll();
  assert.equal(reads.scrollWidth, 1);
  assert.equal(reads.clientWidth, 1);
  assert.equal(onGrowCalls, 1);
  assert.equal(log.dataset.scrollable, '1');
  assert.equal(code.dataset.scrollable, '1');

  // 3) 已展开态点击收起：同步帧不调用 onGrow，rAF 内只调 onGrow 不再量测 scrollWidth
  head.dispatchEvent(new FakeMouseEvent('click'));
  assert.equal(panel.hidden, true);
  assert.equal(onGrowCalls, 1);
  assert.equal(raf.queue.length, 1);
  raf.flushAll();
  assert.equal(onGrowCalls, 2);
  assert.equal(reads.scrollWidth, 1, '收起态 rAF 不读取 scrollWidth');

  // 4) 同帧快速展开后立即收起：取消挂起 rAF，不额外触发 markScrollable 或 onGrow
  head.dispatchEvent(new FakeMouseEvent('click')); // open
  assert.equal(raf.queue.length, 1);
  const pendingOpenId = raf.queue[0].id;
  head.dispatchEvent(new FakeMouseEvent('click')); // rapid close
  assert.equal(panel.hidden, true);
  assert.equal(raf.cancelled.has(pendingOpenId), true, '快速收起取消挂起 rAF');
  raf.flushAll();
  assert.equal(reads.scrollWidth, 1);
  assert.equal(onGrowCalls, 2);

  // 5) 展开挂起 rAF 期间步骤正常结束（stepEnd 收起面板）：取消旧 rAF 不残留量测
  head.dispatchEvent(new FakeMouseEvent('click')); // open
  const pendingBeforeEnd = raf.queue[raf.queue.length - 1].id;
  adapter.stepEnd(step, { status: 'done', exitCode: 0, output: 'done', durationMs: 10 });
  assert.equal(raf.cancelled.has(pendingBeforeEnd), true, 'stepEnd 自动收起时取消挂起点击 rAF');
  const growsAfterEnd = onGrowCalls;
  raf.flushAll();
  assert.equal(reads.scrollWidth, 1);
  assert.equal(onGrowCalls, growsAfterEnd);
});

test('step-adapter.js: 无 rAF 环境同步回退执行 markScrollable 与 onGrow', async () => {
  const { ns, document } = await loadStepAdapter({ withRaf: false });
  const mountBox = document.createElement('div');
  document.body.appendChild(mountBox);
  let onGrowCalls = 0;

  const adapter = ns.createAgentAdapter({
    mount: (node) => mountBox.appendChild(node),
    onGrow: () => { onGrowCalls += 1; },
    isActive: () => true,
  });

  const step = { id: 's-sync', tool: 'exec', args: { cmd: 'uname -a' } };
  adapter.stepStart(step);
  adapter.stepEnd(step, { status: 'done', exitCode: 0, output: 'Linux x86_64', durationMs: 5 });
  onGrowCalls = 0;

  const head = mountBox.querySelector('.ai-step-head');
  const log = mountBox.querySelector('.ai-step-detail-pre');
  const reads = spyPreDimensions(log, { scrollWidth: 480, clientWidth: 180 });

  head.dispatchEvent(new FakeMouseEvent('click'));
  assert.equal(reads.scrollWidth, 1, '无 rAF 时同步执行 markScrollable');
  assert.equal(log.dataset.scrollable, '1');
  assert.equal(onGrowCalls, 1, '无 rAF 时同步执行 onGrow');

  head.dispatchEvent(new FakeMouseEvent('click'));
  assert.equal(reads.scrollWidth, 1, '收起时不额外读取 scrollWidth');
  assert.equal(onGrowCalls, 2);
});

test('monitor/cards.js: 切换手动断开折展态原地更新且 0 次 fold.offsetHeight 强制重排读取', async () => {
  const { document, globals } = createFakeDom();
  for (const id of [
    'rp-mon-l1', 'rp-mon-l2', 'rp-mon-summary', 'rp-mon-grid',
    'rp-mon-l1-range', 'rp-mon-l1-window-meta', 'rp-mon-search-wrap',
    'rp-mon-search', 'rp-mon-search-clear', 'rp-mon-sort-current', 'rp-mon-sort-error',
  ]) {
    const el = document.createElement('div');
    el.id = id;
    document.body.appendChild(el);
  }

  const state = {
    monitorSort: 'current-first',
    monitorRange: '1h',
    monitorQuery: '',
    monitorManualExpanded: false,
    sessions: new Map(),
    metrics: new Map(),
    metricHistory: new Map(),
  };

  const cardsMod = await loadModule('src/modules/monitor/cards.js', {
    stubs: {
      'src/modules/core.js': {
        $: (sel) => document.querySelector(sel),
        state,
      },
      'src/shared/host-util.js': hostUtil,
      'src/shared/icons.js': icons,
      'src/modules/monitor/store.js': {
        currentMonitorRange: () => '1h',
        isLiveHost: (h) => h.status === 'connected' || h.status === 'connecting',
        monitorRangeSpec: () => ({ key: '1h', windowMs: 3600_000, grainLabel: '30s 采样' }),
        seriesForRange: () => ({ cpu: [], mem: [], rx: [], tx: [], ts: [] }),
        windowMetaText: () => '1 小时',
      },
      'src/modules/monitor/charts.js': {
        L1_CELL_W: 120,
        L1_H: 24,
        L1_NET_W: 240,
        L1_PAD_X: 4,
        L1_PAD_Y: 4,
        bindL1WaveHover: () => {},
        buildTimeAlignedSeries: () => ({ pts: [], dArea: '', dLine: '', lastPt: null, isSparse: false, firstX: 0 }),
        calcNetCeiling: () => 100,
        clearL1HoverState: () => {},
        latestRawSampleTs: () => null,
        refreshActiveL1Hover: () => false,
        registerL1HoverSnapshot: () => {},
        visibleMaxOfSeries: () => 100,
      },
      'src/modules/monitor/l2.js': {
        closeSwitcher: () => {},
        syncRangeButtons: () => {},
      },
    },
    globals,
  });

  const emptyHist = { cpu: [], mem: [], rx: [], tx: [], ts: [] };
  const hosts = [
    { hostKey: 'h-online', name: 'web-01', addr: '10.0.0.1:22', shortAddr: '10.0.0.1', status: 'connected', supported: true, isCurrent: true, sessionCount: 1, metrics: { cpuPct: 12, memPct: 30, diskPct: 40, latencyMs: 8 }, hist: emptyHist },
    { hostKey: 'h-m1', name: 'db-01', addr: '10.0.0.2:22', shortAddr: '10.0.0.2', status: 'disconnected', manualDisconnect: true, supported: true, isCurrent: false, sessionCount: 1, diagSummary: '手动断开', hist: emptyHist },
    { hostKey: 'h-m2', name: 'db-02', addr: '10.0.0.3:22', shortAddr: '10.0.0.3', status: 'disconnected', manualDisconnect: true, supported: true, isCurrent: false, sessionCount: 1, diagSummary: '手动断开', hist: emptyHist },
  ];

  // 首次渲染：折叠态
  cardsMod.renderL1(hosts);
  const grid = document.getElementById('rp-mon-grid');
  const group = grid.querySelector('.mon-manual-group');
  const fold = group.querySelector('.mon-manual-fold');
  const toggle = group.querySelector('.mon-manual-toggle');
  const subgrid = fold.querySelector('.mon-manual-subgrid');
  assert.ok(group && fold && toggle && subgrid);
  assert.equal(fold.dataset.open, 'false');
  assert.equal(subgrid.innerHTML, '');

  let offsetHeightReads = 0;
  Object.defineProperty(fold, 'offsetHeight', {
    configurable: true,
    get() {
      offsetHeightReads += 1;
      return 160;
    },
  });

  // 展开手动断开折展：原地更新 DOM，不重建 group，且 0 次读取 fold.offsetHeight
  state.monitorManualExpanded = true;
  cardsMod.renderL1(hosts);
  assert.equal(grid.querySelector('.mon-manual-group'), group, '原地复用 .mon-manual-group，不整表重建');
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(fold.dataset.open, 'true');
  assert.equal(fold.hidden, false);
  assert.equal(fold.inert, false);
  assert.ok(subgrid.innerHTML.includes('db-01') && subgrid.innerHTML.includes('db-02'), '展开后渲染手动断开主机卡');
  assert.equal(offsetHeightReads, 0, '展开手动断开折展不得读取 fold.offsetHeight 触发强制重排');

  // 收起手动断开折展：同样原地切换且 0 次读取 fold.offsetHeight
  state.monitorManualExpanded = false;
  cardsMod.renderL1(hosts);
  assert.equal(grid.querySelector('.mon-manual-group'), group);
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(fold.dataset.open, 'false');
  assert.equal(fold.hidden, true);
  assert.equal(fold.inert, true);
  assert.equal(offsetHeightReads, 0, '收起手动断开折展不得读取 fold.offsetHeight 触发强制重排');

  // F-003: 在线指标更新原地 patch DOM/SVG，不销毁卡片节点且不打断当前悬停态
  const onlineCard = grid.querySelector('.mon-host-card[data-host="h-online"]');
  const cpuWrap = onlineCard.querySelector('.mon-mini-chart-wrap[data-chart-id="h-online:cpu"]');
  cpuWrap.dataset.hover = 'true';
  hosts[0].metrics = { cpuPct: 68, memPct: 54, diskPct: 45, latencyMs: 19, rxBps: 2048, txBps: 1024 };
  cardsMod.renderL1(hosts);
  assert.equal(
    grid.querySelector('.mon-host-card[data-host="h-online"]'),
    onlineCard,
    '指标刷新不得销毁重建在线主机卡 DOM',
  );
  assert.equal(cpuWrap.dataset.hover, 'true', '指标刷新不得打断正在悬停的迷你波形浮层');
  assert.equal(onlineCard.querySelector('[data-mon-slot="lat"]').textContent, '19ms');
  assert.equal(onlineCard.querySelector('[data-l1-chart="h-online:cpu"] [data-mon-slot="val"]').textContent, '68.0%');
});

test('F-003 L1 真实指针悬停与异常优先重排: 排名变化原地移动卡片节点并实时重算活动浮层', async () => {
  const { window, document, globals } = createFakeDom();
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
  const rafs = [];
  globals.requestAnimationFrame = (fn) => { rafs.push(fn); return rafs.length; };
  globals.cancelAnimationFrame = () => {};

  const state = {
    monitorSort: 'error-first',
    monitorRange: '1h',
    monitorQuery: '',
    monitorManualExpanded: false,
    sessions: new Map(),
    metrics: new Map(),
    metricHistory: new Map(),
  };

  const now = Date.now();
  const cardsMod = await loadModule('src/modules/monitor/cards.js', {
    stubs: {
      'src/modules/core.js': {
        $: (sel) => document.querySelector(sel),
        state,
      },
      'src/shared/host-util.js': hostUtil,
      'src/shared/icons.js': icons,
      'src/modules/monitor/store.js': {
        currentMonitorRange: () => '1h',
        isLiveHost: (h) => h.status === 'connected' || h.status === 'connecting',
        monitorRangeSpec: () => ({ key: '1h', windowMs: 60_000, grainLabel: '3s 采样' }),
        seriesForRange: (hist) => hist,
        windowMetaText: () => '1 分钟',
      },
      'src/modules/monitor/l2.js': {
        closeSwitcher: () => {},
        syncRangeButtons: () => {},
      },
    },
    globals,
  });

  const hosts = [
    {
      hostKey: 'h-a', name: 'web-a', addr: '10.0.0.1:22', shortAddr: '10.0.0.1',
      status: 'connected', supported: true, isCurrent: true, sessionCount: 1,
      metrics: { cpuPct: 70, memPct: 40, diskPct: 30, latencyMs: 10, rxBps: 100, txBps: 50 },
      hist: { cpu: [50, 70], mem: [40, 40], rx: [100, 100], tx: [50, 50], ts: [now - 10_000, now - 1000] },
    },
    {
      hostKey: 'h-b', name: 'web-b', addr: '10.0.0.2:22', shortAddr: '10.0.0.2',
      status: 'connected', supported: true, isCurrent: false, sessionCount: 1,
      metrics: { cpuPct: 20, memPct: 35, diskPct: 25, latencyMs: 12, rxBps: 80, txBps: 40 },
      hist: { cpu: [15, 20], mem: [35, 35], rx: [80, 80], tx: [40, 40], ts: [now - 10_000, now - 1000] },
    },
  ];

  cardsMod.renderL1(hosts);
  const grid = document.getElementById('rp-mon-grid');
  const cardA = grid.querySelector('.mon-host-card[data-host="h-a"]');
  const cardB = grid.querySelector('.mon-host-card[data-host="h-b"]');
  assert.deepEqual(
    [...grid.querySelectorAll('.mon-host-card[data-host]')].map((el) => el.dataset.host),
    ['h-a', 'h-b'],
  );

  // 用真实 pointermove 触发 h-a CPU 迷你图的悬停浮层
  const cpuWrapA = cardA.querySelector('.mon-mini-chart-wrap[data-chart-id="h-a:cpu"]');
  cpuWrapA.getBoundingClientRect = () => ({ left: 0, top: 0, width: 120, height: 24 });
  const ttA = cpuWrapA.querySelector('.mon-mini-tt');
  Object.defineProperty(ttA, 'offsetWidth', { configurable: true, get: () => 56 });

  const moveEvt = new window.Event('pointermove', { bubbles: true });
  Object.defineProperty(moveEvt, 'clientX', { value: 118 });
  cpuWrapA.dispatchEvent(moveEvt);
  while (rafs.length) rafs.shift()();

  assert.equal(cpuWrapA.dataset.hover, 'true', '真实 pointermove 必须激活悬停');
  assert.ok(ttA.textContent.includes('70'), `初始浮层应显示 70%，实际: ${ttA.textContent}`);

  // 下一帧：h-b CPU 飙升至 92% 超过 h-a（h-a 升至 84%），触发「异常优先」重排 + 悬停快照刷新
  hosts[0].metrics.cpuPct = 84;
  hosts[0].hist = { cpu: [50, 70, 84], mem: [40, 40, 42], rx: [100, 100, 120], tx: [50, 50, 60], ts: [now - 10_000, now - 4000, now] };
  hosts[1].metrics.cpuPct = 92;
  hosts[1].hist = { cpu: [15, 20, 92], mem: [35, 35, 50], rx: [80, 80, 90], tx: [40, 40, 45], ts: [now - 10_000, now - 4000, now] };
  cardsMod.renderL1(hosts);

  const reordered = [...grid.querySelectorAll('.mon-host-card[data-host]')];
  assert.deepEqual(reordered.map((el) => el.dataset.host), ['h-b', 'h-a'], '异常优先下 h-b 应排在 h-a 之前');
  assert.equal(reordered[0], cardB, '重排必须原地移动既有 cardB 节点');
  assert.equal(reordered[1], cardA, '重排必须原地移动既有 cardA 节点');
  assert.equal(cpuWrapA.dataset.hover, 'true', '重排后活动悬停不得中断');
  assert.ok(ttA.textContent.includes('84'), `无需新 pointermove，浮层读数必须随新快照即时更新为 84%，实际: ${ttA.textContent}`);

  // Sol R2 Minor #1: 新快照变为空序列时，必须立刻收起旧悬停态与旧浮层，不得滞留旧值
  hosts[0].hist = { cpu: [], mem: [], rx: [], tx: [], ts: [] };
  cardsMod.renderL1(hosts);
  assert.equal(cpuWrapA.dataset.hover, 'false', '曲线变为空时必须清理旧悬停态');
  assert.equal(ttA.getAttribute('aria-hidden'), 'true', '曲线变为空时必须隐藏旧浮层');
});

test('Issue #4 L1 跨主机同步悬停: 同时间轴准星联动、20s 跨间隔匹配、无数据不破坏网络 DOM 且离图恢复实时值', async () => {
  const { window, document, globals } = createFakeDom();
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
  const rafs = [];
  globals.requestAnimationFrame = (fn) => { rafs.push(fn); return rafs.length; };
  globals.cancelAnimationFrame = () => {};

  const state = {
    monitorSort: 'current-first',
    monitorRange: '1h',
    monitorQuery: '',
    monitorManualExpanded: false,
    sessions: new Map(),
    metrics: new Map(),
    metricHistory: new Map(),
  };

  const now = Date.now();
  const cardsMod = await loadModule('src/modules/monitor/cards.js', {
    stubs: {
      'src/modules/core.js': { $: (sel) => document.querySelector(sel), state },
      'src/shared/host-util.js': hostUtil,
      'src/shared/icons.js': icons,
      'src/modules/monitor/store.js': {
        currentMonitorRange: () => '1h',
        isLiveHost: (h) => h.status === 'connected' || h.status === 'connecting',
        monitorRangeSpec: () => ({ key: '1h', windowMs: 3_600_000, bucketMs: 3_000, grainLabel: '3s 采样' }),
        seriesForRange: (hist) => hist,
        windowMetaText: () => '3s 采样 · 实时窗口',
      },
      'src/modules/monitor/l2.js': { closeSwitcher: () => {}, syncRangeButtons: () => {} },
    },
    globals,
  });

  // h-a: 活动主机（3s 采样），目标时刻 now - 30_000 时 CPU=41%
  // h-b: 后台主机（10s 间隔，在 now - 38_000 有样本，偏移 8s 落在 20s 容差内），CPU=63%, rx=4KB/s, tx=2KB/s
  // h-c: 刚上线/断采主机（仅在 now - 3_000 有样本，距 now - 30_000 差 27s > 20s → 无数据）
  const hosts = [
    {
      hostKey: 'h-a', name: 'host-a', addr: '10.0.0.1:22', shortAddr: '10.0.0.1',
      status: 'connected', supported: true, isCurrent: true, sessionCount: 1,
      metrics: { cpuPct: 80, memPct: 50, diskPct: 30, latencyMs: 10, rxBps: 1024, txBps: 512 },
      hist: {
        cpu: [41, 80], mem: [45, 50], rx: [2048, 1024], tx: [1024, 512],
        ts: [now - 30_000, now - 3_000],
      },
    },
    {
      hostKey: 'h-b', name: 'host-b', addr: '10.0.0.2:22', shortAddr: '10.0.0.2',
      status: 'connected', supported: true, isCurrent: false, sessionCount: 1,
      metrics: { cpuPct: 12, memPct: 22, diskPct: 25, latencyMs: 15, rxBps: 512, txBps: 256 },
      hist: {
        cpu: [63, 12], mem: [61, 22], rx: [4096, 512], tx: [2048, 256],
        ts: [now - 38_000, now - 3_000],
      },
    },
    {
      hostKey: 'h-c', name: 'host-c', addr: '10.0.0.3:22', shortAddr: '10.0.0.3',
      status: 'connected', supported: true, isCurrent: false, sessionCount: 1,
      metrics: { cpuPct: 19, memPct: 31, diskPct: 20, latencyMs: 20, rxBps: 3072, txBps: 1536 },
      hist: {
        cpu: [19], mem: [31], rx: [3072], tx: [1536],
        ts: [now - 3_000],
      },
    },
  ];

  cardsMod.renderL1(hosts);
  const grid = document.getElementById('rp-mon-grid');
  for (const w of grid.querySelectorAll('.mon-mini-chart-wrap')) {
    const isNet = w.dataset.chartId.endsWith(':net');
    w.getBoundingClientRect = () => ({ left: 0, top: 0, width: isNet ? 260 : 120, height: 24 });
    const tt = w.querySelector('.mon-mini-tt');
    if (tt) Object.defineProperty(tt, 'offsetWidth', { configurable: true, get: () => 56 });
  }

  // 悬停 h-a CPU 较早采样点 (now - 30_000)
  const cpuWrapA = grid.querySelector('.mon-mini-chart-wrap[data-chart-id="h-a:cpu"]');
  const cpuCardB = grid.querySelector('.mon-mini-card[data-l1-chart="h-b:cpu"]');
  const cpuWrapB = cpuCardB.querySelector('.mon-mini-chart-wrap');
  const netCardB = grid.querySelector('.mon-mini-card[data-l1-chart="h-b:net"]');
  const netCardC = grid.querySelector('.mon-mini-card[data-l1-chart="h-c:net"]');
  const netWrapC = netCardC.querySelector('.mon-mini-chart-wrap');

  // 计算 now - 30_000 在 60s 冷启动自适应共享窗口内的横坐标
  const uEarly = (60_000 - 30_000) / 60_000;
  const xEarly = 2 + uEarly * (120 - 4);
  const moveEvt = new window.Event('pointermove', { bubbles: true });
  Object.defineProperty(moveEvt, 'clientX', { value: xEarly });
  cpuWrapA.dispatchEvent(moveEvt);
  while (rafs.length) rafs.shift()();

  // 1) 仅源图显示浮层，peer 图浮层必须隐藏防重叠
  assert.equal(cpuWrapA.querySelector('.mon-mini-tt').getAttribute('aria-hidden'), 'false');
  assert.equal(cpuWrapB.querySelector('.mon-mini-tt').getAttribute('aria-hidden'), 'true');
  assert.ok(document.getElementById('rp-mon-l1-window-meta').textContent.startsWith('@ '));

  // 2) h-b 在 20s 容差内命中 now-38s 样本，原位更新 CPU=63.0% 和网络 4KB/s / 2KB/s
  assert.equal(cpuWrapB.dataset.hover, 'true');
  assert.equal(cpuCardB.dataset.syncHover, 'true');
  assert.equal(cpuCardB.querySelector('[data-mon-slot="val"]').textContent, '63.0%');
  assert.equal(netCardB.querySelector('[data-mon-slot="rx"]').textContent, '4KB/s');
  assert.equal(netCardB.querySelector('[data-mon-slot="tx"]').textContent, '2KB/s');
  // Sol Finding #7: 同宽 CPU 图的准星必须对齐共享 targetTs 时刻线，而高亮点仍落在 h-b 自身匹配样本(now-38s)处
  const crossAHx = cpuWrapA.querySelector('.mon-mini-crosshair').style.getPropertyValue('--hx');
  const crossBHx = cpuWrapB.querySelector('.mon-mini-crosshair').style.getPropertyValue('--hx');
  const dotBHx = cpuWrapB.querySelector('[data-role="hdot-main"]').style.getPropertyValue('--hx');
  assert.equal(crossBHx, crossAHx, '跨主机同步准星必须对齐同一 targetTs 竖线');
  assert.notEqual(dotBHx, crossBHx, 'peer 高亮点应落在自身最近样本点处，与共享准星区分');

  // 3) h-c 在该时刻无数据：虚线准星 + data-sync-empty="true" + 显示「无数据」，但网络 rx/tx 子 span 仍完整保留
  assert.equal(netWrapC.dataset.hover, 'true');
  assert.equal(netWrapC.dataset.syncEmpty, 'true');
  assert.equal(netWrapC.querySelector('[data-role="hdot-main"]').dataset.visible, 'false');
  assert.equal(netCardC.querySelector('[data-mon-slot="empty"]').hidden, false);
  assert.equal(netCardC.querySelector('[data-mon-slot="val"]').hidden, true);
  assert.ok(netCardC.querySelector('[data-mon-slot="rx"]'), '无数据状态绝不能销毁网络 rx span');
  assert.ok(netCardC.querySelector('[data-mon-slot="tx"]'), '无数据状态绝不能销毁网络 tx span');

  // 4) 悬停期间发生 3s 原地 patch：不得闪烁覆写同步读数，且原地 patch 返回成功（DOM 节点复用）
  hosts[1].metrics.cpuPct = 28;
  hosts[1].hist = { cpu: [63, 12, 28], mem: [61, 22, 25], rx: [4096, 512, 1024], tx: [2048, 256, 512], ts: [now - 38_000, now - 3_000, now] };
  cardsMod.renderL1(hosts);
  assert.equal(grid.querySelector('.mon-mini-card[data-l1-chart="h-b:cpu"]'), cpuCardB, '原地 patch 复用既有节点');
  assert.equal(cpuCardB.querySelector('[data-mon-slot="val"]').textContent, '63.0%', '刷新后仍展示同步时刻读数');

  // 5) 指针移出 #rp-mon-grid：所有主机恢复最新实时读数与窗口元信息
  grid.dispatchEvent(new window.Event('pointerleave'));
  assert.equal(cpuWrapA.dataset.hover, 'false');
  assert.equal(cpuWrapB.dataset.hover, 'false');
  assert.equal(netWrapC.dataset.hover, 'false');
  assert.equal(cpuCardB.querySelector('[data-mon-slot="val"]').textContent, '28.0%', '移出后恢复最新实时值 28.0%');
  assert.equal(netCardC.querySelector('[data-mon-slot="empty"]').hidden, true);
  assert.equal(netCardC.querySelector('[data-mon-slot="val"]').hidden, false);
  assert.equal(netCardC.querySelector('[data-mon-slot="rx"]').textContent, '3KB/s');
  assert.match(document.getElementById('rp-mon-l1-window-meta').textContent, /^3s 采样 · 已采 \d+s\/1h$/);
});

test('F-002 监控焦点同步: 抽屉关闭/切走对称下发 drawerOpen=false, IPC 失败允许重试且保证最终态送达', async () => {
  const { document, globals } = createFakeDom();
  document.body.innerHTML = `
    <div id="ai-panel" class="hidden" data-tab="ai">
      <div class="rp-tabs">
        <button class="rp-tab" data-tab="ai" aria-selected="true"></button>
        <button class="rp-tab" data-tab="monitor" aria-selected="false"></button>
      </div>
      <div class="rp-page active" data-page="ai"></div>
      <div class="rp-page" data-page="monitor"></div>
    </div>
    <div id="ai-resizer" class="hidden"></div>
    <div id="rp-mon-dot" class="hidden"></div>
    <div id="rp-monitor"></div>
  `;
  const state = {
    activeId: 'sess-1',
    sessions: new Map(),
    metrics: new Map(),
    metricHistory: new Map(),
  };

  const calls = [];
  let failNext = false;
  let deferredResolve = null;

  const apiStub = (cmd, payload) => {
    calls.push({ cmd, payload });
    if (failNext) {
      failNext = false;
      return Promise.reject(new Error('transient ipc failure'));
    }
    if (deferredResolve === 'hold') {
      return new Promise((resolve) => { deferredResolve = resolve; });
    }
    return Promise.resolve({ ok: true });
  };

  const timers = new Map();
  let timerSeq = 0;
  globals.setTimeout = (fn, ms) => {
    const id = ++timerSeq;
    timers.set(id, { fn, ms });
    return id;
  };
  globals.clearTimeout = (id) => { timers.delete(id); };

  const drawerMod = await loadModule('src/modules/monitor/drawer.js', {
    stubs: {
      'src/modules/core.js': { $: (sel) => document.querySelector(sel), api: apiStub, state },
      'src/modules/monitor/store.js': {
        MONITOR_RANGES: { '1h': {} },
        aggregateMonitoredHosts: () => [],
        isLiveHost: () => true,
        monitorDotHosts: () => [],
        recordSessionMetrics: () => {},
      },
      'src/modules/monitor/charts.js': {
        clearChartHover: () => {},
        clearL2Zoom: () => false,
        clearMonitorHover: () => {},
        hasActiveMonitorHover: () => false,
      },
      'src/modules/monitor/cards.js': { renderL1: () => {} },
      'src/modules/monitor/l2.js': { closeSwitcher: () => {}, renderL2: () => {}, bindMonitorRedraw: () => {} },
    },
    globals,
  });

  const rpMod = await loadModule('src/modules/right-panel.js', {
    stubs: {
      'src/modules/core.js': { $: (sel) => document.querySelector(sel), state },
      'src/modules/core/motion.js': { prefersReducedMotion: () => true, syncSegmentedThumb: () => {} },
      'src/modules/core/resize-gate.js': { cancelPanelLayoutTransition: () => false, runPanelLayoutTransition: (_el, fn) => fn?.() },
      'src/modules/overlay-manager.js': { closeAllOverlays: () => {}, closeOverlay: () => {}, openOverlay: () => {} },
      'src/modules/commands.js': { refreshCommandStates: () => {} },
      'src/modules/ai.js': { aiStickScroll: () => {}, focusAiInput: () => {} },
      'src/modules/monitor.js': { renderMonitorDrawer: drawerMod.renderMonitorDrawer },
      'src/modules/terminal.js': { fitAllVisible: () => {}, scheduleResizeSync: () => {} },
    },
    globals,
  });

  const plain = (v) => JSON.parse(JSON.stringify(v));

  // 1) 打开监控页签 → drawerOpen: true
  rpMod.setRightPanel(true, 'monitor');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(plain(calls.at(-1)), { cmd: 'ssh:monitorFocus', payload: { activeSessionId: 'sess-1', drawerOpen: true } });

  // 2) 切到 AI 页签 → 对称发送 drawerOpen: false
  rpMod.setRightPanel(true, 'ai');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(plain(calls.at(-1)), { cmd: 'ssh:monitorFocus', payload: { activeSessionId: 'sess-1', drawerOpen: false } });

  // 3) 关闭监控抽屉时 IPC 首次失败，即使无后续用户操作也必须由自动退避重试送达 drawerOpen=false（Sol R2 Major #4）
  rpMod.setRightPanel(true, 'monitor');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(plain(calls.at(-1).payload), { activeSessionId: 'sess-1', drawerOpen: true });

  failNext = true;
  rpMod.setRightPanel(false);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(timers.size, 1, '关闭抽屉 IPC 失败后必须自动安排退避重试定时器');
  const countAfterFail = calls.length;
  for (const [id, t] of [...timers.entries()]) {
    timers.delete(id);
    t.fn();
  }
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, countAfterFail + 1, '重试定时器触发后必须自动补发 drawerOpen=false');
  assert.deepEqual(plain(calls.at(-1).payload), { activeSessionId: 'sess-1', drawerOpen: false });
  assert.equal(timers.size, 0, '重试成功后不得残留定时器');

  // 4) 请求在途期间迅速关闭监控抽屉 → 后端最终收到 drawerOpen: false
  deferredResolve = 'hold';
  state.activeId = 'sess-2';
  rpMod.setRightPanel(true, 'monitor');
  assert.equal(typeof deferredResolve, 'function');
  rpMod.setRightPanel(false);
  deferredResolve({ ok: true });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(
    plain(calls.at(-1).payload),
    { activeSessionId: 'sess-2', drawerOpen: false },
    '在途期间关闭抽屉后，必须补发最终态 drawerOpen=false',
  );

  // 5) Sol R3 Major #4A: 后端已确认关闭态后，打开监控请求失败（后端可能已生效），随后立即关闭不得命中旧关闭去重键
  state.activeId = 'sess-3';
  rpMod.setRightPanel(true, 'monitor');
  await new Promise((r) => setImmediate(r));
  rpMod.setRightPanel(false);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(plain(calls.at(-1).payload), { activeSessionId: 'sess-3', drawerOpen: false });

  failNext = true;
  rpMod.setRightPanel(true, 'monitor');
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  const beforeCloseCalls = calls.length;
  rpMod.setRightPanel(false);
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, beforeCloseCalls + 1, '未确认的打开失败后立即关闭必须重发 drawerOpen=false，不得命中旧去重键');
  assert.deepEqual(plain(calls.at(-1).payload), { activeSessionId: 'sess-3', drawerOpen: false });

  // 6) Sol R3 Major #4B: 关闭请求连续失败 6 次（超过前 4 档退避）后 IPC 恢复且无任何界面操作，仍持续低频重试直至送达
  rpMod.setRightPanel(true, 'monitor');
  await new Promise((r) => setImmediate(r));
  let remainingFails = 6;
  const origCallsLen = calls.length;
  // 包装 failNext 机制：通过连续触发定时器模拟 6 次失败 + 第 7 次恢复成功
  failNext = true;
  rpMod.setRightPanel(false);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  remainingFails -= 1;
  while (remainingFails > 0) {
    assert.equal(timers.size, 1, `第 ${6 - remainingFails} 次失败后必须仍有重试定时器`);
    failNext = true;
    for (const [id, t] of [...timers.entries()]) { timers.delete(id); t.fn(); }
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    remainingFails -= 1;
  }
  assert.equal(timers.size, 1, '连续失败 6 次后仍应保留 4s 低频重试定时器等待 IPC 恢复');
  assert.equal([...timers.values()][0].ms, 4000, '退避档位应已收敛至 4000ms');

  // Sol R4 #2 + R5 #2: 已进入 4s 退避期间无论来自底栏遥测还是 120ms 抽屉重绘，
  // 同一目标状态均不得打断定时器或重置为 500ms
  const callsBeforeTelemetry = calls.length;
  const timerIdBeforeTelemetry = [...timers.keys()][0];
  drawerMod.syncBackendMonitorFocus(false);
  drawerMod.renderMonitorDrawer();
  assert.equal(calls.length, callsBeforeTelemetry, '退避期间同一目标状态的遥测/抽屉重绘不得立刻重发 IPC');
  assert.equal([...timers.keys()][0], timerIdBeforeTelemetry, '退避期间不得取消已有定时器');
  assert.equal([...timers.values()][0].ms, 4000, '退避档位必须保持 4000ms 而非退回 500ms');

  for (const [id, t] of [...timers.entries()]) { timers.delete(id); t.fn(); }
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.ok(calls.length >= origCallsLen + 7);
  assert.deepEqual(plain(calls.at(-1).payload), { activeSessionId: 'sess-3', drawerOpen: false });
  assert.equal(timers.size, 0, 'IPC 恢复确认成功后自动停止重试');
});

test('F-004 VNC 前端按键与鼠标释放遇后端满队拒绝时自动重试直至确认', async () => {
  const dom = createFakeDom();
  const doc = {
    ...dom.document,
    querySelector: (sel) => dom.document.querySelector(sel),
    querySelectorAll: (sel) => dom.document.querySelectorAll(sel),
    createElement: (tag) => {
      const el = dom.document.createElement(tag);
      if (tag === 'canvas') {
        el.getContext = () => ({ drawImage() {}, fillRect() {}, clearRect() {}, putImageData() {} });
      }
      return el;
    },
  };
  const timers = new Map();
  let timerSeq = 0;
  let rejectKeyUp = true;
  let rejectMouseUp = true;
  const sent = [];

  const vncMod = await loadModule('src/modules/vnc.js', {
    stubs: {
      'src/modules/core.js': {
        $: () => null,
        api: (ch, payload) => {
          if (ch === 'vnc:input') {
            sent.push(JSON.parse(JSON.stringify(payload.input)));
            if (payload.input.kind === 'key' && payload.input.down === false && rejectKeyUp) {
              rejectKeyUp = false;
              return Promise.reject(new Error('VNC 释放队列繁忙'));
            }
            if (payload.input.kind === 'pointer' && payload.input.buttonMask === 0 && rejectMouseUp) {
              rejectMouseUp = false;
              return Promise.reject(new Error('VNC 释放队列繁忙'));
            }
          }
          return Promise.resolve({});
        },
        copyText: async () => true,
        showCtxMenu: () => {},
        state: { tabs: new Map(), activeTabId: null },
        toast: () => {},
      },
      'src/shared/icons.js': { icon: () => '' },
      'src/modules/desktop-resize.js': { bindDesktopResize: () => {}, disposeDesktopResize: () => {} },
    },
    globals: {
      ...dom.globals,
      document: doc,
      setTimeout: (fn, ms) => { const id = ++timerSeq; timers.set(id, { fn, ms }); return id; },
      clearTimeout: (id) => { timers.delete(id); },
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
    },
  });

  const pane = vncMod.createVncPaneState({ id: 'h-vnc', host: 'mac.local' });
  pane.el = doc.createElement('div');
  pane.sessionId = 'vnc-retry-1';
  pane.readOnly = false;
  pane.phase = 'connected';
  vncMod.buildVncPane(pane);
  pane.canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 400 });
  pane.canvas.width = 800;
  pane.canvas.height = 400;
  pane.desktop = { width: 800, height: 400 };

  const ev = { key: 'a', code: 'KeyA', keyCode: 65 };
  vncMod.sendVncKey(pane, ev, true);
  assert.equal(pane.pressedKeys.has(0x61), true);

  // keyup 首次被后端满队拒绝：本地 pressedKeys 恢复该键并调度重试
  vncMod.sendVncKey(pane, ev, false);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(pane.pressedKeys.has(0x61), true, '后端拒绝 keyup 时 pressedKeys 必须保留该键');
  assert.equal(timers.size, 1, '后端拒绝 keyup 时必须安排重试定时器');

  // 重试触发并成功后才从 pressedKeys 移除
  for (const [id, t] of [...timers.entries()]) { timers.delete(id); t.fn(); }
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(pane.pressedKeys.has(0x61), false, '重试确认成功后从 pressedKeys 移除');
  assert.equal(sent.filter((i) => i.kind === 'key' && i.down === false).length, 2);

  // Sol R4 #1: 鼠标按下后 mouseup (buttonMask=0) 首次被后端溢出拒绝，必须自动重试送达 buttonMask=0
  pane.surface.dispatchEvent(new dom.window.MouseEvent('mousedown', { button: 0, clientX: 100, clientY: 100 }));
  assert.equal(pane.buttonMask, 1);
  pane.surface.dispatchEvent(new dom.window.MouseEvent('mouseup', { button: 0, clientX: 100, clientY: 100 }));
  assert.equal(pane.buttonMask, 0);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(timers.size, 1, '后端拒绝 mouseup(buttonMask=0) 时必须安排重试定时器');
  for (const [id, t] of [...timers.entries()]) { timers.delete(id); t.fn(); }
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(timers.size, 0, 'mouseup 重试确认成功后清理定时器');
  assert.equal(
    sent.filter((i) => i.kind === 'pointer' && i.buttonMask === 0).length,
    2,
    'mouseup 被拒后必须通过重试真正补发 buttonMask=0',
  );

  // Sol R5 #1A: 部分释放 mask=1 被拒后，全释放 mask=0 已在途未确认时，50ms 定时器绝不能补发旧 mask=1
  let pendingMask0Resolve = null;
  let mode = 'normal';
  const sent2 = [];
  const timers2 = new Map();
  let tSeq2 = 0;
  const vncMod2 = await loadModule('src/modules/vnc.js', {
    stubs: {
      'src/modules/core.js': {
        $: () => null,
        api: (ch, payload) => {
          if (ch === 'vnc:input') {
            sent2.push(JSON.parse(JSON.stringify(payload.input)));
            if (mode === 'reject-mask1' && payload.input.buttonMask === 1) {
              return Promise.reject(new Error('VNC 释放队列繁忙'));
            }
            if (mode === 'hold-mask0' && payload.input.buttonMask === 0) {
              return new Promise((resolve) => { pendingMask0Resolve = resolve; });
            }
            if (mode === 'reject-all') {
              return Promise.reject(new Error('VNC 队列繁忙'));
            }
          }
          return Promise.resolve({});
        },
        copyText: async () => true,
        showCtxMenu: () => {},
        state: { tabs: new Map(), activeTabId: null },
        toast: () => {},
      },
      'src/shared/icons.js': { icon: () => '' },
      'src/modules/desktop-resize.js': { bindDesktopResize: () => {}, disposeDesktopResize: () => {} },
    },
    globals: {
      ...dom.globals,
      document: doc,
      setTimeout: (fn, ms) => { const id = ++tSeq2; timers2.set(id, { fn, ms }); return id; },
      clearTimeout: (id) => { timers2.delete(id); },
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
    },
  });
  const pane2 = vncMod2.createVncPaneState({ id: 'h-vnc-2', host: 'mac.local' });
  pane2.el = doc.createElement('div');
  pane2.sessionId = 'vnc-retry-2';
  pane2.readOnly = false;
  pane2.phase = 'connected';
  vncMod2.buildVncPane(pane2);
  pane2.canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 400 });
  pane2.canvas.width = 800;
  pane2.canvas.height = 400;
  pane2.desktop = { width: 800, height: 400 };

  // 按下左键(1) + 中键(2) -> mask=3
  pane2.surface.dispatchEvent(new dom.window.MouseEvent('mousedown', { button: 0, clientX: 50, clientY: 50 }));
  pane2.surface.dispatchEvent(new dom.window.MouseEvent('mousedown', { button: 1, clientX: 50, clientY: 50 }));
  assert.equal(pane2.buttonMask, 3);
  // 松开中键 -> mask=1 被拒并挂 50ms 重试
  mode = 'reject-mask1';
  pane2.surface.dispatchEvent(new dom.window.MouseEvent('mouseup', { button: 1, clientX: 50, clientY: 50 }));
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(timers2.size, 1);
  // 紧接着松开左键 -> mask=0 已发出但在途未确认
  mode = 'hold-mask0';
  pane2.surface.dispatchEvent(new dom.window.MouseEvent('mouseup', { button: 0, clientX: 50, clientY: 50 }));
  const countBeforeTick = sent2.length;
  for (const [id, t] of [...timers2.entries()]) { timers2.delete(id); t.fn(); }
  assert.equal(sent2.length, countBeforeTick, 'mask=0 在途时旧 50ms 定时器绝不能补发过期 mask=1');
  pendingMask0Resolve({});
  await new Promise((r) => setImmediate(r));

  // Sol R5 #1B: 释放被拒后新的 mousedown 也被后端拒绝时，不得清掉待重试的释放
  mode = 'normal';
  pane2.surface.dispatchEvent(new dom.window.MouseEvent('mousedown', { button: 0, clientX: 60, clientY: 60 }));
  await new Promise((r) => setImmediate(r));
  mode = 'reject-all';
  pane2.surface.dispatchEvent(new dom.window.MouseEvent('mouseup', { button: 0, clientX: 60, clientY: 60 }));
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(timers2.size, 1, 'mask=0 被拒后应挂起重试');
  // 新的 mousedown 同样被后端拒绝
  pane2.surface.dispatchEvent(new dom.window.MouseEvent('mousedown', { button: 0, clientX: 60, clientY: 60 }));
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // 后端恢复后触发 50ms 重试，仍应补发旧释放（未被失败的 mousedown 抹掉）
  mode = 'normal';
  const beforeRecovery = sent2.filter((i) => i.buttonMask === 0).length;
  for (const [id, t] of [...timers2.entries()]) { timers2.delete(id); t.fn(); }
  await new Promise((r) => setImmediate(r));
  assert.equal(
    sent2.filter((i) => i.buttonMask === 0).length,
    beforeRecovery + 1,
    '被后端拒绝的新 mousedown 不得抹掉待补发的 mask=0 释放',
  );

  // Sol R6: 新按下（鼠标/键盘）在后端已接受但确认晚于 50ms 定时器时，旧释放重试必须暂缓且在确认后撤销；
  // 若新按下最终被拒，则立刻恢复旧释放重试。
  let holdDownResolve = null;
  let holdDownReject = null;
  let r6Mode = 'normal';
  const sent3 = [];
  const timers3 = new Map();
  let tSeq3 = 0;
  const vncMod3 = await loadModule('src/modules/vnc.js', {
    stubs: {
      'src/modules/core.js': {
        $: () => null,
        api: (ch, payload) => {
          if (ch === 'vnc:input') {
            sent3.push(JSON.parse(JSON.stringify(payload.input)));
            if (r6Mode === 'reject-release' && (payload.input.down === false || payload.input.buttonMask === 0)) {
              return Promise.reject(new Error('VNC 满队'));
            }
            if (r6Mode === 'hold-down' && (payload.input.down === true || payload.input.buttonMask === 1)) {
              return new Promise((resolve, reject) => {
                holdDownResolve = resolve;
                holdDownReject = reject;
              });
            }
          }
          return Promise.resolve({});
        },
        copyText: async () => true,
        showCtxMenu: () => {},
        state: { tabs: new Map(), activeTabId: null },
        toast: () => {},
      },
      'src/shared/icons.js': { icon: () => '' },
      'src/modules/desktop-resize.js': { bindDesktopResize: () => {}, disposeDesktopResize: () => {} },
    },
    globals: {
      ...dom.globals,
      document: doc,
      setTimeout: (fn, ms) => { const id = ++tSeq3; timers3.set(id, { fn, ms }); return id; },
      clearTimeout: (id) => { timers3.delete(id); },
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
    },
  });
  const pane3 = vncMod3.createVncPaneState({ id: 'h-vnc-3', host: 'mac.local' });
  pane3.el = doc.createElement('div');
  pane3.sessionId = 'vnc-r6';
  pane3.readOnly = false;
  pane3.phase = 'connected';
  vncMod3.buildVncPane(pane3);
  pane3.canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 400 });
  pane3.canvas.width = 800;
  pane3.canvas.height = 400;
  pane3.desktop = { width: 800, height: 400 };

  // (a) 键盘路径：旧 keyup 被拒 → 新 keydown 在途 → 50ms 定时器不得补发旧 keyup → 新 keydown 延迟确认后保持按下态
  const keyA = { key: 'a', code: 'KeyA', keyCode: 65 };
  vncMod3.sendVncKey(pane3, keyA, true);
  r6Mode = 'reject-release';
  vncMod3.sendVncKey(pane3, keyA, false);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(timers3.size, 1);
  r6Mode = 'hold-down';
  vncMod3.sendVncKey(pane3, keyA, true);
  const keyUpCountBefore = sent3.filter((i) => i.kind === 'key' && i.down === false).length;
  for (const [id, t] of [...timers3.entries()]) { timers3.delete(id); t.fn(); }
  assert.equal(
    sent3.filter((i) => i.kind === 'key' && i.down === false).length,
    keyUpCountBefore,
    '新 keydown 在途时 50ms 定时器必须暂缓旧 keyup 重试',
  );
  holdDownResolve({});
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(pane3.pressedKeys.has(0x61), true, '新 keydown 延迟确认后本地 pressedKeys 仍保持按下');
  assert.equal(timers3.size, 0, '新 keydown 确认后不得再残留旧 keyup 重试');

  // (b) 鼠标路径：旧 mouseup 被拒 → 新 mousedown 在途 → 50ms 定时器暂缓旧 mouseup → 新 mousedown 延迟确认后保持按下
  r6Mode = 'normal';
  pane3.surface.dispatchEvent(new dom.window.MouseEvent('mousedown', { button: 0, clientX: 40, clientY: 40 }));
  await new Promise((r) => setImmediate(r));
  r6Mode = 'reject-release';
  pane3.surface.dispatchEvent(new dom.window.MouseEvent('mouseup', { button: 0, clientX: 40, clientY: 40 }));
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(timers3.size, 1);
  r6Mode = 'hold-down';
  pane3.surface.dispatchEvent(new dom.window.MouseEvent('mousedown', { button: 0, clientX: 40, clientY: 40 }));
  const ptrUpCountBefore = sent3.filter((i) => i.kind === 'pointer' && i.buttonMask === 0).length;
  for (const [id, t] of [...timers3.entries()]) { timers3.delete(id); t.fn(); }
  assert.equal(
    sent3.filter((i) => i.kind === 'pointer' && i.buttonMask === 0).length,
    ptrUpCountBefore,
    '新 mousedown 在途时 50ms 定时器必须暂缓旧 mouseup 重试',
  );
  holdDownResolve({});
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(pane3.buttonMask, 1);
  assert.equal(timers3.size, 0);

  // (c) 新 mousedown 在途期间 50ms 定时器暂缓后，新 mousedown 最终被拒 → 必须重新调度并成功补发旧 mouseup
  r6Mode = 'reject-release';
  pane3.surface.dispatchEvent(new dom.window.MouseEvent('mouseup', { button: 0, clientX: 40, clientY: 40 }));
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  r6Mode = 'hold-down';
  pane3.surface.dispatchEvent(new dom.window.MouseEvent('mousedown', { button: 0, clientX: 40, clientY: 40 }));
  for (const [id, t] of [...timers3.entries()]) { timers3.delete(id); t.fn(); }
  assert.equal(timers3.size, 0, '在途暂缓期间原定时器已耗尽');
  r6Mode = 'normal';
  holdDownReject(new Error('VNC 满队'));
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(timers3.size, 1, '在途新 mousedown 被拒后必须重新调度旧 mouseup 重试');
  const ptrUpBeforeFinal = sent3.filter((i) => i.kind === 'pointer' && i.buttonMask === 0).length;
  for (const [id, t] of [...timers3.entries()]) { timers3.delete(id); t.fn(); }
  await new Promise((r) => setImmediate(r));
  assert.equal(
    sent3.filter((i) => i.kind === 'pointer' && i.buttonMask === 0).length,
    ptrUpBeforeFinal + 1,
    '新 mousedown 被拒后重调度的旧 mouseup 必须成功送达',
  );

  // Sol R7 #1: 重连后旧会话迟到回包绝不能把新会话的在途按下计数减为 0 而提前补发旧释放
  r6Mode = 'hold-down';
  vncMod3.sendVncKey(pane3, keyA, true);
  const staleKeyResolve = holdDownResolve;
  pane3.surface.dispatchEvent(new dom.window.MouseEvent('mousedown', { button: 0, clientX: 40, clientY: 40 }));
  const stalePtrResolve = holdDownResolve;

  // 模拟断开重连进入新会话（disconnectVncPane 清理并递增 _inputEpoch）
  await vncMod3.disconnectVncPane(pane3);
  pane3.sessionId = 'vnc-r7-new';
  pane3.phase = 'connected';
  r6Mode = 'normal';
  vncMod3.sendVncKey(pane3, keyA, true);
  pane3.surface.dispatchEvent(new dom.window.MouseEvent('mousedown', { button: 0, clientX: 40, clientY: 40 }));
  await new Promise((r) => setImmediate(r));
  r6Mode = 'reject-release';
  vncMod3.sendVncKey(pane3, keyA, false);
  pane3.surface.dispatchEvent(new dom.window.MouseEvent('mouseup', { button: 0, clientX: 40, clientY: 40 }));
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(timers3.size, 1);

  // 新会话再次按下处于在途
  r6Mode = 'hold-down';
  vncMod3.sendVncKey(pane3, keyA, true);
  const newKeyResolve = holdDownResolve;
  pane3.surface.dispatchEvent(new dom.window.MouseEvent('mousedown', { button: 0, clientX: 40, clientY: 40 }));
  const newPtrResolve = holdDownResolve;

  // 旧会话的迟到回包此时到达，绝不能减掉新会话在途计数
  staleKeyResolve({});
  stalePtrResolve({});
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  const beforeStaleTick = sent3.filter((i) => i.down === false || i.buttonMask === 0).length;
  for (const [id, t] of [...timers3.entries()]) { timers3.delete(id); t.fn(); }
  assert.equal(
    sent3.filter((i) => i.down === false || i.buttonMask === 0).length,
    beforeStaleTick,
    '旧会话迟到回包绝不能清零新会话在途计数导致 50ms 定时器抢发旧释放',
  );
  newKeyResolve({});
  newPtrResolve({});
  await new Promise((r) => setImmediate(r));

  // Sol R7 #2: 同会话内旧 keyup 重试在途且新 keydown 也在途时，旧 keyup 先回包绝不能清掉新按下的 pressedKeys，
  // 随后切换只读必须发出 keyup 释放远端按键
  let holdKeyUpResolve = null;
  let holdKeyDownResolve = null;
  const sent4 = [];
  const timers4 = new Map();
  let tSeq4 = 0;
  let firstKeyUpRejected = false;
  const vncMod4 = await loadModule('src/modules/vnc.js', {
    stubs: {
      'src/modules/core.js': {
        $: () => null,
        api: (ch, payload) => {
          if (ch === 'vnc:input') {
            sent4.push(JSON.parse(JSON.stringify(payload.input)));
            if (payload.input.kind === 'key' && payload.input.down === false) {
              if (!firstKeyUpRejected) {
                firstKeyUpRejected = true;
                return Promise.reject(new Error('VNC 满队'));
              }
              if (!holdKeyUpResolve) {
                return new Promise((resolve) => { holdKeyUpResolve = resolve; });
              }
            }
            if (payload.input.kind === 'key' && payload.input.down === true && firstKeyUpRejected && !holdKeyDownResolve) {
              return new Promise((resolve) => { holdKeyDownResolve = resolve; });
            }
          }
          return Promise.resolve({});
        },
        copyText: async () => true,
        showCtxMenu: () => {},
        state: { tabs: new Map(), activeTabId: null },
        toast: () => {},
      },
      'src/shared/icons.js': { icon: () => '' },
      'src/modules/desktop-resize.js': { bindDesktopResize: () => {}, disposeDesktopResize: () => {} },
    },
    globals: {
      ...dom.globals,
      document: doc,
      setTimeout: (fn, ms) => { const id = ++tSeq4; timers4.set(id, { fn, ms }); return id; },
      clearTimeout: (id) => { timers4.delete(id); },
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
    },
  });
  const pane4 = vncMod4.createVncPaneState({ id: 'h-vnc-4', host: 'mac.local' });
  pane4.sessionId = 'vnc-r7-2';
  pane4.readOnly = false;
  vncMod4.sendVncKey(pane4, keyA, true);
  vncMod4.sendVncKey(pane4, keyA, false);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // 50ms 重试发出第二次 keyup（在途）
  for (const [id, t] of [...timers4.entries()]) { timers4.delete(id); t.fn(); }
  assert.equal(typeof holdKeyUpResolve, 'function');
  // 新 keydown 也入队（在途）
  vncMod4.sendVncKey(pane4, keyA, true);
  assert.equal(typeof holdKeyDownResolve, 'function');
  // 旧 keyup 先回包，随后新 keydown 回包
  holdKeyUpResolve({});
  await new Promise((r) => setImmediate(r));
  assert.equal(pane4.pressedKeys.has(0x61), true, '旧 keyup 先回包时不得清掉在途新按下的 pressedKeys');
  holdKeyDownResolve({});
  await new Promise((r) => setImmediate(r));
  assert.equal(pane4.pressedKeys.has(0x61), true, '新 keydown 确认后 pressedKeys 仍保留该键');
  // 切换只读必须发出 keyup 释放远端按键
  const keyUpsBeforeRo = sent4.filter((i) => i.kind === 'key' && i.down === false).length;
  vncMod4.setVncReadOnly(pane4, true);
  assert.equal(
    sent4.filter((i) => i.kind === 'key' && i.down === false).length,
    keyUpsBeforeRo + 1,
    '切换只读时必须为仍按下的键发出 keyup',
  );

  // Sol R8 #1: 已取消的旧会话定时器回调迟到执行时，绝不能清掉新会话的 _releaseRetryTimer 句柄
  const staleTimers = [];
  const liveTimers = new Map();
  let tSeq5 = 0;
  const vncMod5 = await loadModule('src/modules/vnc.js', {
    stubs: {
      'src/modules/core.js': {
        $: () => null,
        api: (_ch, payload) => {
          if (payload?.input?.down === false) return Promise.reject(new Error('VNC 满队'));
          return Promise.resolve({});
        },
        copyText: async () => true,
        showCtxMenu: () => {},
        state: { tabs: new Map(), activeTabId: null },
        toast: () => {},
      },
      'src/shared/icons.js': { icon: () => '' },
      'src/modules/desktop-resize.js': { bindDesktopResize: () => {}, disposeDesktopResize: () => {} },
    },
    globals: {
      ...dom.globals,
      document: doc,
      setTimeout: (fn, ms) => { const id = ++tSeq5; liveTimers.set(id, { fn, ms }); staleTimers.push({ id, fn }); return id; },
      clearTimeout: (id) => { liveTimers.delete(id); },
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
    },
  });
  const pane5 = vncMod5.createVncPaneState({ id: 'h-vnc-5', host: 'mac.local' });
  pane5.sessionId = 'vnc-r8-old';
  pane5.readOnly = false;
  vncMod5.sendVncKey(pane5, keyA, false);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  const oldCb = staleTimers[0].fn;

  // 重连到新会话并在新会话注册新的重试定时器
  await vncMod5.disconnectVncPane(pane5);
  pane5.sessionId = 'vnc-r8-new';
  vncMod5.sendVncKey(pane5, keyA, false);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  const newHandle = pane5._releaseRetryTimer;
  assert.ok(newHandle, '新会话应已注册新的重试定时器句柄');
  // 注入迟到的旧回调执行：绝不能清空新会话的句柄，再次触发失败也不得重复注册第二个定时器
  oldCb();
  assert.equal(pane5._releaseRetryTimer, newHandle, '旧会话回调迟到执行不得清空新会话定时器句柄');
  const timersCountBefore = liveTimers.size;
  vncMod5.sendVncKey(pane5, { key: 'b', code: 'KeyB', keyCode: 66 }, false);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(liveTimers.size, timersCountBefore, '句柄未被清空，不得重复注册新定时器');

  // Sol R8 #2: 同键旧 keyup 重试确认 + 新 keydown 被拒，两种回包顺序结束后 pressedKeys 均收敛为空、切只读不额外发 keyup
  for (const order of ['keyup-first', 'keydown-reject-first']) {
    let kuResolve = null;
    let kdReject = null;
    let firstKuDone = false;
    const sentOrd = [];
    const timersOrd = new Map();
    let tSeqOrd = 0;
    const vncOrd = await loadModule('src/modules/vnc.js', {
      stubs: {
        'src/modules/core.js': {
          $: () => null,
          api: (ch, payload) => {
            if (ch === 'vnc:input') {
              sentOrd.push(JSON.parse(JSON.stringify(payload.input)));
              if (payload.input.kind === 'key' && payload.input.down === false) {
                if (!firstKuDone) {
                  firstKuDone = true;
                  return Promise.reject(new Error('VNC 满队'));
                }
                if (!kuResolve) return new Promise((resolve) => { kuResolve = resolve; });
              }
              if (payload.input.kind === 'key' && payload.input.down === true && firstKuDone && !kdReject) {
                return new Promise((_resolve, reject) => { kdReject = reject; });
              }
            }
            return Promise.resolve({});
          },
          copyText: async () => true,
          showCtxMenu: () => {},
          state: { tabs: new Map(), activeTabId: null },
          toast: () => {},
        },
        'src/shared/icons.js': { icon: () => '' },
        'src/modules/desktop-resize.js': { bindDesktopResize: () => {}, disposeDesktopResize: () => {} },
      },
      globals: {
        ...dom.globals,
        document: doc,
        setTimeout: (fn, ms) => { const id = ++tSeqOrd; timersOrd.set(id, { fn, ms }); return id; },
        clearTimeout: (id) => { timersOrd.delete(id); },
        requestAnimationFrame: () => 1,
        cancelAnimationFrame: () => {},
      },
    });
    const pOrd = vncOrd.createVncPaneState({ id: `h-vnc-${order}`, host: 'mac.local' });
    pOrd.sessionId = `vnc-r8-${order}`;
    pOrd.readOnly = false;
    vncOrd.sendVncKey(pOrd, keyA, true);
    vncOrd.sendVncKey(pOrd, keyA, false);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    // 50ms 触发旧 keyup 重试（在途），紧接着发新 keydown（在途且最终被拒）
    for (const [id, t] of [...timersOrd.entries()]) { timersOrd.delete(id); t.fn(); }
    vncOrd.sendVncKey(pOrd, keyA, true);
    assert.equal(typeof kuResolve, 'function');
    assert.equal(typeof kdReject, 'function');
    if (order === 'keyup-first') {
      kuResolve({});
      await new Promise((r) => setImmediate(r));
      kdReject(new Error('VNC 满队'));
      await new Promise((r) => setImmediate(r));
    } else {
      kdReject(new Error('VNC 满队'));
      await new Promise((r) => setImmediate(r));
      kuResolve({});
      await new Promise((r) => setImmediate(r));
    }
    assert.equal(pOrd.pressedKeys.has(0x61), false, `${order}: 两次回包结束后 pressedKeys 必须收敛为空`);
    const beforeRo = sentOrd.filter((i) => i.kind === 'key' && i.down === false).length;
    vncOrd.setVncReadOnly(pOrd, true);
    assert.equal(
      sentOrd.filter((i) => i.kind === 'key' && i.down === false).length,
      beforeRo,
      `${order}: 切换只读时不得额外补发多余 keyup`,
    );
  }

  // Sol R9: 跨代次 keydown A → keyup → keydown B（keyup 先确认 → B 被拒 → A 最后确认或被拒），
  // 最后一个在途 keydown 结算时 pressedKeys 必须按当前代次与最近确认释放收敛为空，切只读不多发 keyup
  for (const aOutcome of ['ack', 'reject']) {
    const downHandlers = [];
    let upResolve = null;
    const sentCross = [];
    const vncCross = await loadModule('src/modules/vnc.js', {
      stubs: {
        'src/modules/core.js': {
          $: () => null,
          api: (ch, payload) => {
            if (ch === 'vnc:input') {
              sentCross.push(JSON.parse(JSON.stringify(payload.input)));
              if (payload.input.kind === 'key' && payload.input.down === true) {
                return new Promise((resolve, reject) => downHandlers.push({ resolve, reject }));
              }
              if (payload.input.kind === 'key' && payload.input.down === false && !upResolve) {
                return new Promise((resolve) => { upResolve = resolve; });
              }
            }
            return Promise.resolve({});
          },
          copyText: async () => true,
          showCtxMenu: () => {},
          state: { tabs: new Map(), activeTabId: null },
          toast: () => {},
        },
        'src/shared/icons.js': { icon: () => '' },
        'src/modules/desktop-resize.js': { bindDesktopResize: () => {}, disposeDesktopResize: () => {} },
      },
      globals: {
        ...dom.globals,
        document: doc,
        setTimeout: () => 1,
        clearTimeout: () => {},
        requestAnimationFrame: () => 1,
        cancelAnimationFrame: () => {},
      },
    });
    const pCross = vncCross.createVncPaneState({ id: `h-vnc-r9-${aOutcome}`, host: 'mac.local' });
    pCross.sessionId = `vnc-r9-${aOutcome}`;
    pCross.readOnly = false;
    // keydown A -> keyup -> keydown B
    vncCross.sendVncKey(pCross, keyA, true);
    vncCross.sendVncKey(pCross, keyA, false);
    vncCross.sendVncKey(pCross, keyA, true);
    assert.equal(downHandlers.length, 2);
    assert.equal(typeof upResolve, 'function');

    // 回包顺序: keyup 确认 -> B 被拒 -> A 结算
    upResolve({});
    await new Promise((r) => setImmediate(r));
    downHandlers[1].reject(new Error('VNC 满队'));
    await new Promise((r) => setImmediate(r));
    if (aOutcome === 'ack') downHandlers[0].resolve({});
    else downHandlers[0].reject(new Error('VNC 满队'));
    await new Promise((r) => setImmediate(r));

    assert.equal(pCross.pressedKeys.has(0x61), false, `A-${aOutcome}: 全部在途 keydown 结算后 pressedKeys 必须收敛为空`);
    const beforeRoCross = sentCross.filter((i) => i.kind === 'key' && i.down === false).length;
    vncCross.setVncReadOnly(pCross, true);
    assert.equal(
      sentCross.filter((i) => i.kind === 'key' && i.down === false).length,
      beforeRoCross,
      `A-${aOutcome}: 切只读不得额外发送 keyup`,
    );
  }

  // Sol R10: 模拟真实 Tauri 乱序抵达后端队列 —— 前端同步发出 keydown A(seq=1) → keyup(seq=2) → keydown B(seq=3)，
  // 后端先接收 keyup(seq=2) 占满队列 → B(seq=3) 被拒 → 腾槽后 A(seq=1) 迟到按 keySeq <= lastKeySeq 丢弃，
  // 验证远端最终状态为释放且前端 pressedKeys 与远端完全一致。
  const wireLog = [];
  const backendDelivered = [];
  const lastKeySeq = new Map();
  let queueFull = false;
  const pendingIpc = [];
  const vncSeq = await loadModule('src/modules/vnc.js', {
    stubs: {
      'src/modules/core.js': {
        $: () => null,
        api: (ch, payload) => {
          if (ch === 'vnc:input') {
            const snap = JSON.parse(JSON.stringify(payload));
            wireLog.push(snap);
            return new Promise((resolve, reject) => {
              pendingIpc.push({ snap, resolve, reject });
            });
          }
          return Promise.resolve({});
        },
        copyText: async () => true,
        showCtxMenu: () => {},
        state: { tabs: new Map(), activeTabId: null },
        toast: () => {},
      },
      'src/shared/icons.js': { icon: () => '' },
      'src/modules/desktop-resize.js': { bindDesktopResize: () => {}, disposeDesktopResize: () => {} },
    },
    globals: {
      ...dom.globals,
      document: doc,
      setTimeout: () => 1,
      clearTimeout: () => {},
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
    },
  });
  const deliverToMockBackend = (entry) => {
    const { input, keySeq } = entry.snap;
    const prev = lastKeySeq.get(input.keysym) || 0;
    if (typeof keySeq === 'number' && keySeq <= prev) {
      entry.resolve({});
      return;
    }
    if (input.down && queueFull) {
      entry.reject(new Error('VNC 输入队列繁忙'));
      return;
    }
    if (typeof keySeq === 'number') lastKeySeq.set(input.keysym, keySeq);
    backendDelivered.push(input.down);
    entry.resolve({});
  };

  const pSeq = vncSeq.createVncPaneState({ id: 'h-vnc-r10', host: 'mac.local' });
  pSeq.sessionId = 'vnc-r10';
  pSeq.readOnly = false;
  vncSeq.sendVncKey(pSeq, keyA, true);  // A -> keySeq 1
  vncSeq.sendVncKey(pSeq, keyA, false); // keyup -> keySeq 2
  vncSeq.sendVncKey(pSeq, keyA, true);  // B -> keySeq 3
  assert.deepEqual(wireLog.map((p) => p.keySeq), [1, 2, 3], '前端必须为同键每次 IPC 分配严格递增的 keySeq');

  // 乱序抵达：keyup(2) 先到并占满队列 → B(3) 被拒 → 腾槽后 A(1) 迟到抵达
  deliverToMockBackend(pendingIpc[1]);
  queueFull = true;
  deliverToMockBackend(pendingIpc[2]);
  queueFull = false;
  deliverToMockBackend(pendingIpc[0]);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(backendDelivered, [false], '迟到的 keydown A(seq=1) 必须被后端按 keySeq 丢弃，远端最终保持释放态');
  assert.equal(pSeq.pressedKeys.has(0x61), false, '前端 pressedKeys 与远端最终释放态保持一致');

  // Sol R11 #1 & #2: 前端粘贴补发（Ctrl+V）与菜单快捷键（sendVncShortcut copy）均携带同会话严格递增 keySeq，
  // 供后端保序门在空队列乱序抵达时完整还原 [down, up] / [⌘ down, C down, C up, ⌘ up]
  const pasteWire = [];
  const vncPaste = await loadModule('src/modules/vnc.js', {
    stubs: {
      'src/modules/core.js': {
        $: () => null,
        api: async (ch, payload) => {
          if (ch === 'vnc:input') pasteWire.push(JSON.parse(JSON.stringify(payload)));
          return {};
        },
        copyText: async () => true,
        showCtxMenu: () => {},
        state: { tabs: new Map(), activeTabId: null },
        toast: () => {},
      },
      'src/shared/icons.js': { icon: () => '' },
      'src/modules/desktop-resize.js': { bindDesktopResize: () => {}, disposeDesktopResize: () => {} },
    },
    globals: {
      ...dom.globals,
      document: doc,
      navigator: { clipboard: { readText: async () => 'ok' } },
      setTimeout: (fn) => { fn(); return 1; },
      clearTimeout: () => {},
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
    },
  });
  const pPaste = vncPaste.createVncPaneState({ id: 'h-vnc-r11', host: 'mac.local' });
  pPaste.sessionId = 'vnc-r11';
  pPaste.readOnly = false;
  const ctrlV = { key: 'v', code: 'KeyV', keyCode: 86, ctrlKey: true, preventDefault() {} };
  const pastePromise = vncPaste.dispatchVncKeyDown(pPaste, ctrlV);
  vncPaste.dispatchVncKeyUp(pPaste, ctrlV);
  await pastePromise;
  vncPaste.sendVncShortcut(pPaste, 'copy');
  await new Promise((r) => setImmediate(r));
  const keyMsgs = pasteWire.filter((p) => p.input?.kind === 'key');
  assert.deepEqual(
    keyMsgs.map((p) => [p.keySeq, p.input.keysym, p.input.down]),
    [
      [1, 0x76, true],
      [2, 0x76, false],
      [3, 0xffe7, true],
      [4, 0x63, true],
      [5, 0x63, false],
      [6, 0xffe7, false],
    ],
    '粘贴补发与菜单快捷键必须共用同会话严格递增 keySeq 以供后端保序还原',
  );
});
