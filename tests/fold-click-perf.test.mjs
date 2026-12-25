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
        registerL1HoverSnapshot: () => {},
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
});
