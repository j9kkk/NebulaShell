import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createFakeDom, loadModule, FakeMouseEvent } from './helpers/vm-module-loader.mjs';
import * as icons from '../src/shared/icons.js';
import * as hostUtil from '../src/shared/host-util.js';

const BASE = 1765451774000;

async function createTransferEnv() {
  const { document, window, globals } = createFakeDom();
  const pop = document.createElement('div');
  pop.id = 'file-task-popover';
  pop.className = 'task-popover hidden';
  pop.offsetWidth = 420;
  pop.offsetHeight = 180;
  const list = document.createElement('div');
  list.id = 'file-task-list';
  list.className = 'file-task-list hidden';
  const clearAll = document.createElement('button');
  clearAll.id = 'btn-file-tasks-clear-all';
  clearAll.className = 'task-clear-all hidden';
  pop.append(list, clearAll);

  const railBtn = document.createElement('button');
  railBtn.id = 'rail-transfers';
  railBtn.className = 'rail-btn hidden';
  railBtn.offsetParent = document.body;
  railBtn.getBoundingClientRect = () => ({ left: 10, top: 680, right: 42, bottom: 712, width: 32, height: 32 });
  const railTip = document.createElement('span');
  railTip.id = 'rail-transfers-tip';
  const railBadge = document.createElement('span');
  railBadge.id = 'rail-transfer-badge';
  railBadge.className = 'hidden';
  document.body.append(pop, railBtn, railTip, railBadge);

  const tasks = [];
  const pendingConflicts = [];
  const conflictCalls = [];
  const positionCalls = [];
  const TERMINAL = ['done', 'done-partial', 'partial', 'failed', 'cancelled', 'interrupted'];

  const storeStub = {
    STAGE_ICON: {
      queued: { glyph: 'dots', cls: 'muted' },
      transferring: { glyph: 'transfer', cls: 'run' },
      waiting: { glyph: 'question', cls: 'warn' },
      cancelling: { glyph: 'transfer', cls: 'run' },
      done: { glyph: 'checkCircle', cls: 'ok' },
      'done-partial': { glyph: 'alert', cls: 'warn' },
      partial: { glyph: 'alert', cls: 'warn' },
      failed: { glyph: 'xCircle', cls: 'bad' },
      cancelled: { glyph: 'x', cls: 'muted' },
      interrupted: { glyph: 'zap', cls: 'bad' },
    },
    STAGE_TEXT: {
      queued: '排队中', transferring: '传输中', waiting: '待处理冲突', cancelling: '正在取消',
      done: '已完成', 'done-partial': '完成(有跳过)', partial: '部分完成',
      failed: '失败', cancelled: '已取消', interrupted: '已中断',
    },
    VERB: { download: '下载', upload: '上传', copy: '复制' },
    tasks,
    pendingConflicts,
    conflictOpen: false,
    findTask: (id) => tasks.find((t) => t.taskId === id) || null,
    isTerminal: (t) => TERMINAL.includes(t.stage),
    activeCount: () => tasks.filter((t) => !TERMINAL.includes(t.stage) || t.stage === 'waiting').length,
    openConflictDialog: (task, conflict) => { conflictCalls.push({ taskId: task.taskId, conflict }); },
    openLocalPath: async () => true,
    revealLocalPath: async () => true,
    revealLastDownload: async () => true,
  };

  const popMod = await loadModule('src/modules/file-transfer/popover.js', {
    stubs: {
      'src/modules/core.js': {
        $: (sel) => document.querySelector(sel),
        api: async () => ({}),
        askConfirm: async () => true,
        toast: () => {},
      },
      'src/modules/overlay-manager.js': {
        openOverlay: () => {},
        closeOverlay: () => {},
      },
      'src/modules/interaction.js': {
        popupPosition: (anchor, size, vp) => {
          positionCalls.push({ anchor, size, vp });
          return { left: 48, top: Math.max(8, vp.height - size.height - 20) };
        },
      },
      'src/shared/icons.js': icons,
      'src/modules/file-transfer/store.js': storeStub,
    },
    globals: {
      ...globals,
      setInterval: () => 1,
      clearInterval: () => {},
    },
  });

  return { popMod, document, window, pop, list, tasks, pendingConflicts, conflictCalls, positionCalls };
}

function makeTask(overrides = {}) {
  const now = Date.now();
  return {
    taskId: 't-1',
    kind: 'download',
    stage: 'transferring',
    label: '下载 archive.tar.gz ← prod-01',
    remotePath: '/var/backups/2026/archive.tar.gz',
    localPath: '/home/joker/Downloads/archive.tar.gz',
    items: [{ name: 'archive.tar.gz', isDir: false, state: 'active' }],
    files: { done: 0, skipped: 0, failed: 0, cancelled: 0 },
    bytes: 512 * 1024,
    total: 2 * 1024 * 1024,
    samples: [[now - 1000, 0], [now, 512 * 1024]],
    current: 'archive.tar.gz',
    error: '',
    lastFailure: '',
    userCancelled: false,
    createdAt: now - 4000,
    finishedAt: 0,
    ...overrides,
  };
}

test('SFTP 任务行仅在非终态跃迁到终态时加一次 .is-settled，进度刷新不重播', async () => {
  const { popMod, list, tasks } = await createTransferEnv();
  const tDone = makeTask({ taskId: 't-done', stage: 'queued' });
  const tFail = makeTask({ taskId: 't-fail', stage: 'transferring' });
  const tPartial = makeTask({ taskId: 't-partial', stage: 'transferring' });
  const tCancel = makeTask({ taskId: 't-cancel', stage: 'cancelling' });
  const tAlready = makeTask({ taskId: 't-hist', stage: 'done', finishedAt: Date.now() });
  tasks.push(tDone, tFail, tPartial, tCancel, tAlready);

  popMod.toggleTaskPopover(true);
  const rowOf = (id) => list.querySelector(`.fp-task[data-task-id="${id}"]`);

  // 非终态与初始已终态历史行都不应触发 .is-settled
  assert.equal(rowOf('t-done').querySelector('.fp-task-dot').classList.contains('is-settled'), false);
  assert.equal(rowOf('t-fail').querySelector('.fp-task-dot').classList.contains('is-settled'), false);
  assert.equal(rowOf('t-hist').querySelector('.fp-task-dot').classList.contains('is-settled'), false);

  // queued -> transferring + 连续进度刷新不触发 .is-settled
  tDone.stage = 'transferring';
  tDone.bytes = 1024 * 1024;
  popMod.renderTaskCenter();
  tDone.bytes = 1536 * 1024;
  popMod.renderTaskCenter();
  const doneDot = rowOf('t-done').querySelector('.fp-task-dot');
  assert.equal(doneDot.classList.contains('is-settled'), false, '进度刷新不得触发 .is-settled');

  // 监测 dot.className 写入次数：跃迁帧只写一次，后续重复渲染不再重写
  let dotClassWrites = 0;
  let storedClass = doneDot.className;
  Object.defineProperty(doneDot, 'className', {
    get() { return storedClass; },
    set(v) {
      dotClassWrites += 1;
      storedClass = String(v);
      const tokens = storedClass.split(/\s+/).filter(Boolean);
      doneDot._classes = new Set(tokens);
    },
  });

  // 跃迁到终态：done / failed / partial 均触发一次 .is-settled；cancelled 不触发
  tDone.stage = 'done';
  tDone.bytes = tDone.total;
  tDone.finishedAt = Date.now();
  tFail.stage = 'failed';
  tFail.error = 'Permission denied';
  tPartial.stage = 'partial';
  tCancel.stage = 'cancelled';
  popMod.renderTaskCenter();

  assert.equal(doneDot.classList.contains('is-settled'), true, 'transferring -> done 添加 .is-settled');
  assert.equal(doneDot.classList.contains('ok'), true);
  assert.equal(dotClassWrites, 1, '跃迁帧只写一次 dot.className');
  assert.equal(rowOf('t-fail').querySelector('.fp-task-dot').classList.contains('is-settled'), true, 'transferring -> failed 添加 .is-settled');
  assert.equal(rowOf('t-partial').querySelector('.fp-task-dot').classList.contains('is-settled'), true, 'transferring -> partial 添加 .is-settled');
  assert.equal(rowOf('t-cancel').querySelector('.fp-task-dot').classList.contains('is-settled'), false, 'cancelled 不添加 .is-settled');

  // 稳态重复渲染绝不重播 .is-settled
  popMod.renderTaskCenter();
  popMod.renderTaskCenter();
  assert.equal(dotClassWrites, 1, '稳态刷新不得重写 dot.className 重播动画');
});

test('SFTP 展开按钮切换 aria-expanded 与 nb-fold、动态更新路径/速率/错误、并阻止冒泡避免误触冲突框', async () => {
  const { popMod, list, pop, tasks, pendingConflicts, conflictCalls, positionCalls } = await createTransferEnv();
  const conflict = { conflictId: 'c-1', name: 'archive.tar.gz', srcKind: 'file', dstKind: 'file' };
  const t = makeTask({
    taskId: 't-exp',
    stage: 'waiting',
    conflict,
    files: { done: 1, skipped: 1, failed: 0, cancelled: 0 },
  });
  tasks.push(t);
  pendingConflicts.push({ task: t, conflict });

  popMod.toggleTaskPopover(true);
  const row = list.querySelector('.fp-task[data-task-id="t-exp"]');
  const expandBtn = row.querySelector('.fp-task-expand');
  const detail = row.querySelector('.fp-task-detail');

  assert.ok(expandBtn, '存在 .fp-task-expand 展开钮');
  assert.equal(expandBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(expandBtn.getAttribute('aria-label'), '展开传输详情');
  assert.ok(expandBtn.innerHTML.includes('<svg'), '使用已注册 chevronDown SVG 图标');
  assert.equal(detail.classList.contains('nb-fold'), true);
  assert.equal(detail.dataset.open, 'false');
  assert.equal(detail.hidden, true);
  assert.equal(detail.inert, true);
  // 保持 .fp-task-actions 按钮列表纯净（不污染 E2E fileTasks.actions 契约）
  assert.deepEqual([...row.querySelectorAll('.fp-task-actions button')].map((b) => b.dataset.action), ['cancel']);

  const posBefore = positionCalls.length;
  pop.offsetHeight = 260;
  expandBtn.dispatchEvent(new FakeMouseEvent('click', { bubbles: true }));

  assert.equal(conflictCalls.length, 0, '点击展开钮必须 stopPropagation，不得误触冲突框');
  assert.equal(expandBtn.getAttribute('aria-expanded'), 'true');
  assert.equal(detail.dataset.open, 'true');
  assert.equal(detail.hidden, false);
  assert.equal(detail.inert, false);
  assert.ok(positionCalls.length > posBefore, '展开后重新定位浮层');

  const detailText = detail.textContent;
  assert.ok(detailText.includes('/var/backups/2026/archive.tar.gz'), '展示完整远端路径');
  assert.ok(detailText.includes('/home/joker/Downloads/archive.tar.gz'), '展示完整本地路径');
  assert.ok(detailText.includes('跳过 1'), '展示文件计数明细');
  assert.ok(detailText.includes('512.0 KB'), '展示传输字节');

  // 动态更新任务失败原因与字节后，展开面板内容同步更新
  t.stage = 'failed';
  t.bytes = 1024 * 1024;
  t.error = 'EACCES: permission denied';
  t.finishedAt = Date.now();
  popMod.renderTaskCenter();
  assert.ok(detail.textContent.includes('EACCES: permission denied'), '动态反映错误信息');
  assert.ok(detail.textContent.includes('1.0 MB'), '动态反映最新字节数');
  assert.ok(detail.querySelector('.fp-task-kv.is-error'), '错误行带 .is-error 语义类');

  // 再次点击收起
  expandBtn.dispatchEvent(new FakeMouseEvent('click', { bubbles: true }));
  assert.equal(expandBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(detail.dataset.open, 'false');
  assert.equal(detail.hidden, true);
  assert.equal(detail.inert, true);

  // 点击行本身仍正常打开冲突处理对话框
  t.stage = 'waiting';
  row.dispatchEvent(new FakeMouseEvent('click', { bubbles: true }));
  assert.equal(conflictCalls.length, 1, '点击任务行本身仍正常触发冲突处理');
});

test('SFTP 展开详情严格遵循「先写详情 DOM → 再开折展与 aria-expanded → 最后按最终高度定位浮层」顺序契约', async () => {
  const { document, window, globals } = createFakeDom({ innerWidth: 1280, innerHeight: 800 });
  const pop = document.createElement('div');
  pop.id = 'file-task-popover';
  pop.className = 'task-popover hidden';
  pop.offsetWidth = 420;
  const list = document.createElement('div');
  list.id = 'file-task-list';
  list.className = 'file-task-list hidden';
  const clearAll = document.createElement('button');
  clearAll.id = 'btn-file-tasks-clear-all';
  clearAll.className = 'task-clear-all hidden';
  pop.append(list, clearAll);

  const railBtn = document.createElement('button');
  railBtn.id = 'rail-transfers';
  railBtn.className = 'rail-btn hidden';
  railBtn.offsetParent = document.body;
  railBtn.getBoundingClientRect = () => ({ left: 10, top: 740, right: 42, bottom: 772, width: 32, height: 32 });
  const railTip = document.createElement('span');
  railTip.id = 'rail-transfers-tip';
  const railBadge = document.createElement('span');
  railBadge.id = 'rail-transfer-badge';
  railBadge.className = 'hidden';
  document.body.append(pop, railBtn, railTip, railBadge);

  const tasks = [];
  const rafQueue = [];
  const cancelledRafs = new Set();
  let nextRafId = 1;
  const events = [];
  const measuredHeights = [];

  const TERMINAL = ['done', 'done-partial', 'partial', 'failed', 'cancelled', 'interrupted'];
  const storeStub = {
    STAGE_ICON: { transferring: { glyph: 'transfer', cls: 'run' }, done: { glyph: 'checkCircle', cls: 'ok' } },
    STAGE_TEXT: { transferring: '传输中', done: '已完成' },
    VERB: { download: '下载', upload: '上传', copy: '复制' },
    tasks,
    pendingConflicts: [],
    conflictOpen: false,
    findTask: (id) => tasks.find((t) => t.taskId === id) || null,
    isTerminal: (t) => TERMINAL.includes(t.stage),
    activeCount: () => tasks.filter((t) => !TERMINAL.includes(t.stage)).length,
    openConflictDialog: () => {},
    openLocalPath: async () => true,
    revealLocalPath: async () => true,
    revealLastDownload: async () => true,
  };

  let trackedDetail = null;
  let trackedDetailBody = null;
  Object.defineProperty(pop, 'offsetHeight', {
    configurable: true,
    get() {
      const openRows = trackedDetail && !trackedDetail.hidden ? (trackedDetailBody?.children?.length || 0) : 0;
      return 180 + openRows * 28;
    },
  });

  const popMod = await loadModule('src/modules/file-transfer/popover.js', {
    stubs: {
      'src/modules/core.js': {
        $: (sel) => document.querySelector(sel),
        api: async () => ({}),
        askConfirm: async () => true,
        toast: () => {},
      },
      'src/modules/overlay-manager.js': {
        openOverlay: () => {},
        closeOverlay: () => {},
      },
      'src/modules/interaction.js': {
        popupPosition: (anchor, size, vp) => {
          events.push({
            step: 'position',
            detailHidden: trackedDetail?.hidden,
            detailOpen: trackedDetail?.dataset?.open,
            kvCount: trackedDetailBody?.children?.length || 0,
            height: size.height,
          });
          measuredHeights.push(size.height);
          // 模拟向上翻出：anchor 在底边附近，top 必须随完整高度上移避免底边越界
          const top = Math.max(8, Math.min(anchor.top - size.height - 8, vp.height - size.height - 8));
          return { left: 48, top };
        },
      },
      'src/shared/icons.js': icons,
      'src/modules/file-transfer/store.js': storeStub,
    },
    globals: {
      ...globals,
      requestAnimationFrame: (fn) => {
        const id = nextRafId++;
        rafQueue.push({ id, fn });
        return id;
      },
      cancelAnimationFrame: (id) => { cancelledRafs.add(id); },
      setInterval: () => 1,
      clearInterval: () => {},
    },
  });

  const flushRaf = () => {
    const batch = rafQueue.splice(0);
    for (const item of batch) {
      if (!cancelledRafs.has(item.id)) item.fn();
    }
  };

  const t = makeTask({ taskId: 't-order', stage: 'transferring' });
  tasks.push(t);
  popMod.toggleTaskPopover(true);

  const row = list.querySelector('.fp-task[data-task-id="t-order"]');
  const expandBtn = row.querySelector('.fp-task-expand');
  const detail = row.querySelector('.fp-task-detail');
  const detailBody = row.querySelector('.fp-task-detail-body');
  trackedDetail = detail;
  trackedDetailBody = detailBody;

  // 收起态不提前填充详情 DOM；在展开瞬间记录写入顺序
  assert.equal(detailBody.children.length, 0, '未展开前不提前写入详情行');
  events.length = 0;
  measuredHeights.length = 0;

  const origAppendChild = detailBody.appendChild.bind(detailBody);
  detailBody.appendChild = (child) => {
    events.push({
      step: 'detail-write',
      detailHidden: detail.hidden,
      detailOpen: detail.dataset.open,
    });
    return origAppendChild(child);
  };

  let hiddenVal = detail.hidden;
  Object.defineProperty(detail, 'hidden', {
    configurable: true,
    get() { return hiddenVal; },
    set(v) {
      hiddenVal = !!v;
      events.push({
        step: 'fold-hidden',
        value: hiddenVal,
        kvCount: detailBody.children.length,
      });
    },
  });

  const origSetAttr = expandBtn.setAttribute.bind(expandBtn);
  expandBtn.setAttribute = (name, val) => {
    if (name === 'aria-expanded') {
      events.push({
        step: 'aria-expanded',
        value: val,
        detailHidden: detail.hidden,
        kvCount: detailBody.children.length,
      });
    }
    return origSetAttr(name, val);
  };

  // 点击展开
  expandBtn.dispatchEvent(new FakeMouseEvent('click', { bubbles: true }));

  const firstWriteIdx = events.findIndex((e) => e.step === 'detail-write');
  const lastWriteIdx = events.findLastIndex((e) => e.step === 'detail-write');
  const foldOpenIdx = events.findIndex((e) => e.step === 'fold-hidden' && e.value === false);
  const ariaIdx = events.findIndex((e) => e.step === 'aria-expanded' && e.value === 'true');
  const posIdx = events.findIndex((e) => e.step === 'position');

  assert.ok(firstWriteIdx >= 0, '展开时写入详情行');
  assert.ok(lastWriteIdx < foldOpenIdx, '所有详情行必须在 setFoldOpen(detail, true) 之前写完');
  assert.ok(foldOpenIdx < ariaIdx, 'setFoldOpen 完成后再同步 aria-expanded');
  assert.ok(ariaIdx < posIdx, '最后再调用 positionTaskPopover 定位');
  assert.equal(events[firstWriteIdx].detailHidden, true, '写详情 DOM 时折叠容器仍为隐藏态');
  assert.ok(events[foldOpenIdx].kvCount >= 4, '切开折叠时详情行已全部就位');
  assert.equal(events[posIdx].detailHidden, false, '定位浮层时详情已展开');
  assert.equal(events[posIdx].detailOpen, 'true');
  assert.ok(measuredHeights[0] > 180, '定位量测拿到包含详情行的最终完整高度');

  const topPx = Number.parseFloat(pop.style.top);
  assert.ok(topPx + measuredHeights[0] <= window.innerHeight, '向上弹出时底边不得向下越界');

  // 连续点击收起：取消挂起的定位 rAF，且收起时不重复写入详情 DOM
  const pendingBeforeCollapse = rafQueue[rafQueue.length - 1]?.id;
  events.length = 0;
  expandBtn.dispatchEvent(new FakeMouseEvent('click', { bubbles: true }));
  assert.ok(cancelledRafs.has(pendingBeforeCollapse), '再次点击取消旧的挂起定位 rAF');
  assert.equal(events.some((e) => e.step === 'detail-write'), false, '收起时不重复写详情 DOM');
  const collapseFoldIdx = events.findIndex((e) => e.step === 'fold-hidden' && e.value === true);
  const collapsePosIdx = events.findIndex((e) => e.step === 'position');
  assert.ok(collapseFoldIdx >= 0 && collapseFoldIdx < collapsePosIdx, '收起时先关折展再重新定位');
  assert.equal(events[collapsePosIdx].height, 180, '收起后按折叠高度重新定位');

  // 刷新 rAF 校验安全对齐不越界；关闭浮层时取消残留 rAF
  flushRaf();
  expandBtn.dispatchEvent(new FakeMouseEvent('click', { bubbles: true }));
  const pendingBeforeClose = rafQueue[rafQueue.length - 1]?.id;
  popMod.toggleTaskPopover(false);
  assert.ok(cancelledRafs.has(pendingBeforeClose), '关闭浮层时取消残留的定位 rAF');
});

async function createMonitorChartsEnv() {
  const { document, window, globals } = createFakeDom();
  const frameQueue = [];
  let nextRafId = 1;
  const cancelledRafs = new Set();

  const makeEl = (id) => {
    const el = document.createElement('div');
    el.id = id;
    el.offsetWidth = 72;
    el.offsetHeight = 32;
    el.getBoundingClientRect = () => ({ left: 100, top: 200, width: 260, height: 64, right: 360, bottom: 264 });
    document.body.appendChild(el);
    return el;
  };
  const ids = [
    'rp-mon-grid',
    'rp-mon-cpu-wrap', 'rp-mon-cpu-cross', 'rp-mon-cpu-hdot', 'rp-mon-cpu-tt',
    'rp-mon-mem-wrap', 'rp-mon-mem-cross', 'rp-mon-mem-hdot', 'rp-mon-mem-tt',
    'rp-mon-net-wrap', 'rp-mon-net-cross', 'rp-mon-net-hdot-rx', 'rp-mon-net-hdot-tx', 'rp-mon-net-tt',
  ];
  const byId = Object.fromEntries(ids.map((id) => [id, makeEl(id)]));

  const mod = await loadModule('src/modules/monitor/charts.js', {
    stubs: {
      'src/modules/core.js': {
        $: (sel) => document.querySelector(sel),
        state: { sessions: new Map(), metrics: new Map(), metricHistory: new Map() },
      },
      'src/shared/host-util.js': hostUtil,
    },
    globals: {
      ...globals,
      requestAnimationFrame: (fn) => {
        const id = nextRafId++;
        frameQueue.push({ id, fn });
        return id;
      },
      cancelAnimationFrame: (id) => { cancelledRafs.add(id); },
    },
  });

  const flushOneBatch = () => {
    const batch = frameQueue.splice(0);
    for (const item of batch) {
      if (!cancelledRafs.has(item.id)) item.fn();
    }
  };
  const flushAll = () => {
    while (frameQueue.length) flushOneBatch();
  };
  return { mod, byId, document, window, frameQueue, cancelledRafs, flushOneBatch, flushAll };
}

test('L2 监控图悬停就绪态(data-hover-ready)防首帧飞入、点间平滑更新、离图/换主机/清场零残留', async () => {
  const { mod, byId, flushOneBatch, flushAll } = await createMonitorChartsEnv();
  mod.bindChartHover();
  mod.syncChartHostKey('host-a|1h');
  mod.seriesSnapshots.set('cpu', {
    count: 3,
    ts: [BASE - 6000, BASE - 3000, BASE],
    vals: [20, 50, 80],
    coords: [[8, 50], [130, 32], [252, 12]],
  });

  const wrap = byId['rp-mon-cpu-wrap'];
  const cross = byId['rp-mon-cpu-cross'];
  const dot = byId['rp-mon-cpu-hdot'];
  const tt = byId['rp-mon-cpu-tt'];

  // 首次进入：立即定位但 data-hover-ready 尚未置 true，防止准星从 left:0 飞入
  wrap.dispatchEvent({ type: 'pointerenter', clientX: 230 });
  assert.equal(wrap.dataset.hover, 'true');
  assert.equal(wrap.dataset.hoverReady, 'false', '首次入图帧 data-hover-ready 保持 false 防飞入');
  assert.equal(cross.style.left, '50.000%');
  assert.equal(dot.dataset.visible, 'true');
  assert.equal(tt.getAttribute('aria-hidden'), 'false');
  assert.ok(tt.innerHTML.includes('50.0%'));

  // 下一动画帧后置 data-hover-ready="true"，相邻点切换平滑滑移
  flushOneBatch();
  assert.equal(wrap.dataset.hoverReady, 'true', '首帧后进入 hover-ready 态');

  wrap.dispatchEvent({ type: 'pointermove', clientX: 350 });
  flushAll();
  assert.equal(wrap.dataset.hoverReady, 'true');
  assert.equal(cross.style.left, `${((252 / 260) * 100).toFixed(3)}%`);
  assert.ok(tt.innerHTML.includes('80.0%'));

  // pointerleave 彻底清场
  wrap.dispatchEvent({ type: 'pointerleave' });
  assert.equal(wrap.dataset.hover, 'false');
  assert.equal(wrap.dataset.hoverReady, 'false', 'pointerleave 重置 data-hover-ready');
  assert.equal(dot.dataset.visible, 'false');
  assert.equal(tt.getAttribute('aria-hidden'), 'true');
  assert.equal(tt.style.left, '0px');

  // 再次进入后切换主机(syncChartHostKey)：立刻重置 hover 与 hover-ready，且挂起帧不复活
  wrap.dispatchEvent({ type: 'pointerenter', clientX: 110 });
  assert.equal(wrap.dataset.hover, 'true');
  mod.syncChartHostKey('host-b|1h');
  flushAll();
  assert.equal(wrap.dataset.hover, 'false', '换主机立即清掉旧悬停');
  assert.equal(wrap.dataset.hoverReady, 'false', '换主机重置 data-hover-ready 且不复活');
  assert.equal(dot.dataset.visible, 'false');

  // clearChartHover 同样零残留
  wrap.dispatchEvent({ type: 'pointerenter', clientX: 230 });
  flushAll();
  assert.equal(wrap.dataset.hoverReady, 'true');
  mod.clearChartHover();
  assert.equal(wrap.dataset.hover, 'false');
  assert.equal(wrap.dataset.hoverReady, 'false');
  assert.equal(mod.hasActiveMonitorHover(), false);
});

test('L1 迷你波形悬停 data-hover-ready 生命周期与 clearMonitorHover 零残留', async () => {
  const { mod, byId, document, flushOneBatch, flushAll } = await createMonitorChartsEnv();
  mod.bindL1WaveHover();

  const wrap = document.createElement('div');
  wrap.className = 'mon-mini-chart-wrap';
  wrap.dataset.chartId = 'h1:cpu';
  wrap.dataset.hasData = 'true';
  wrap.getBoundingClientRect = () => ({ left: 0, top: 0, width: 120, height: 24, right: 120, bottom: 24 });
  const cross = document.createElement('div');
  cross.className = 'mon-mini-crosshair';
  const dot = document.createElement('span');
  dot.className = 'mon-mini-hdot is-cpu';
  dot.setAttribute('data-role', 'hdot-main');
  dot.dataset.visible = 'false';
  const tt = document.createElement('div');
  tt.className = 'mon-mini-tt';
  tt.offsetWidth = 48;
  wrap.append(cross, dot, tt);
  byId['rp-mon-grid'].appendChild(wrap);

  mod.registerL1HoverSnapshot('h1:cpu', {
    metricKey: 'cpu',
    W: 120,
    H: 24,
    pts: [{ x: 10, y: 18, v: 25, ts: BASE - 6000 }, { x: 60, y: 12, v: 50, ts: BASE - 3000 }, { x: 110, y: 6, v: 75, ts: BASE }],
  });

  // 第 1 次悬停：flush 位置帧后 hover=true 但 hoverReady=false；再 flush 下一帧后 hoverReady=true
  byId['rp-mon-grid'].dispatchEvent({ type: 'pointermove', clientX: 60, target: wrap });
  flushOneBatch();
  assert.equal(wrap.dataset.hover, 'true');
  assert.equal(wrap.dataset.hoverReady, 'false');
  assert.equal(cross.style.left, '60.0px');
  assert.equal(dot.dataset.visible, 'true');
  assert.equal(tt.getAttribute('aria-hidden'), 'false');

  flushOneBatch();
  assert.equal(wrap.dataset.hoverReady, 'true');

  // clearMonitorHover 彻底清除 L1 与挂起 rAF
  byId['rp-mon-grid'].dispatchEvent({ type: 'pointermove', clientX: 110, target: wrap });
  mod.clearMonitorHover();
  flushAll();
  assert.equal(wrap.dataset.hover, 'false');
  assert.equal(wrap.dataset.hoverReady, 'false');
  assert.equal(dot.dataset.visible, 'false');
  assert.equal(tt.getAttribute('aria-hidden'), 'true');
  assert.equal(mod.hasActiveMonitorHover(), false);
});

test('CSS 动效契约：sftp-transfers 与 right-panel-charts 包含 C3 落定/展开/悬停规则', async () => {
  const sftpCss = await readFile(new URL('../src/styles/sftp-transfers.css', import.meta.url), 'utf8');
  assert.match(sftpCss, /\.fp-task-dot\.is-settled\s*\{[^}]*animation:\s*pop-in\s+var\(--dur-3\)\s+var\(--ease-spring\)\s+both/);
  assert.match(sftpCss, /\.fp-task-expand\[aria-expanded="true"\]\s+svg\s*\{[^}]*rotate\(180deg\)/);
  assert.match(sftpCss, /\.fp-task-kv\s*\{[^}]*font-family:\s*var\(--font-mono\)/);

  const chartsCss = await readFile(new URL('../src/styles/right-panel-charts.css', import.meta.url), 'utf8');
  assert.match(chartsCss, /\.rp-mon-crosshair\s*\{[^}]*background:\s*var\(--chart-crosshair\)/);
  assert.match(chartsCss, /\.rp-mon-chart-wrap\[data-hover="true"\]\[data-hover-ready="true"\]\s+\.rp-mon-crosshair\s*\{[^}]*transform\s+var\(--dur-1\)/);
  assert.match(chartsCss, /\.mon-mini-crosshair\s*\{[^}]*background:\s*var\(--chart-crosshair\)/);
  assert.match(chartsCss, /\.mon-mini-chart-wrap\[data-hover="true"\]\[data-hover-ready="true"\]\s+\.mon-mini-crosshair\s*\{[^}]*transform\s+var\(--dur-1\)/);
  assert.match(chartsCss, /\.rp-mon-hover-dot\s*\{[^}]*scale\(0\.6\)[^}]*var\(--ease-spring\)/);
  assert.match(chartsCss, /\.mon-mini-hdot\s*\{[^}]*scale\(0\.6\)[^}]*var\(--ease-spring\)/);
  assert.match(chartsCss, /\.rp-mon-tooltip\s*\{[^}]*box-shadow:\s*var\(--shadow-pop\)[^}]*translateY\(3px\)/);
  assert.match(chartsCss, /\.mon-mini-tt\s*\{[^}]*box-shadow:\s*var\(--shadow-pop\)[^}]*translateY\(3px\)/);
});
