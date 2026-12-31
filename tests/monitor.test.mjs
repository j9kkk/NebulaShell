import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { loadModule } from './helpers/vm-module-loader.mjs';
// 变量模板解析器是纯函数,单测用真实实现(与浏览器同一份代码)
import * as hostUtil from '../src/shared/host-util.js';
import { readAllCss } from './helpers/source-bundle.mjs';

// 固定时钟:所有种子时间戳都以 BASE 为「现在」,窗口不会随运行时刻漂移。
const BASE = 1765451774000;
const clock = { now: BASE };
// 悬停 pointermove 已改为 rAF 合帧:单测用可手动冲刷的帧队列驱动,
// 既能验证「同帧多次移动只刷一次」,也让既有断言能在 flush 后同步校验。
const frameQueue = [];
function flushFrames() {
  while (frameQueue.length) {
    const batch = frameQueue.splice(0);
    for (const fn of batch) fn();
  }
}
class FakeDate extends Date {
  constructor(...args) { if (args.length === 0) super(clock.now); else super(...args); }
  static now() { return clock.now; }
}

class Element {
  constructor() {
    this.value = ''; this.children = []; this.dataset = {}; this.disabled = false;
    this._text = ''; this._html = ''; this.attributes = new Map(); this.listeners = new Map();
    this.style = {};
    // 记录 innerHTML 被真正重写的次数:用来断言周期刷新不会无谓重建 DOM(破坏焦点)。
    this._htmlWrites = 0;
    const classes = new Set();
    this.classList = {
      add: (...items) => items.forEach((x) => classes.add(x)),
      remove: (...items) => items.forEach((x) => classes.delete(x)),
      contains: (x) => classes.has(x),
      toggle: (x, on) => (on ?? !classes.has(x)) ? classes.add(x) : classes.delete(x),
    };
  }
  set textContent(value) { this._text = String(value ?? ''); this._html = ''; }
  get textContent() { return this._text; }
  set innerHTML(value) { this._htmlWrites += 1; this._html = String(value); this._text = this._html.replace(/<[^>]+>/g, ''); this.children = []; }
  get innerHTML() { return this._html; }
  appendChild(child) { this.children.push(child); return child; }
  addEventListener(type, fn) { this.listeners.set(type, fn); }
  setAttribute(k, v) { this.attributes.set(k, String(v)); }
  getAttribute(k) { return this.attributes.get(k) ?? ''; }
  querySelector() { return new Element(); }
  querySelectorAll() { return []; }
  getBoundingClientRect() { return { left: 100, top: 200, width: 80, height: 24, right: 180, bottom: 224 }; }
}

async function createMonitorModule({ nullDom = false } = {}) {
  clock.now = BASE;
  frameQueue.length = 0;
  const domMap = new Map();
  const getEl = (sel) => {
    const id = sel.startsWith('#') ? sel.slice(1) : sel;
    if (!domMap.has(id)) {
      const el = new Element();
      el.id = id;
      domMap.set(id, el);
    }
    return domMap.get(id);
  };
  // 监控抽屉的渲染门控读 #ai-panel(hidden / data-tab),与 right-panel.js 同一契约。
  // 旧用例默认都在验证抽屉的 DOM 输出,所以默认按「面板已打开 + 停在监控页签」初始化。
  const aiPanel = getEl('ai-panel');
  aiPanel.classList.remove('hidden');
  aiPanel.dataset.tab = 'monitor';

  const state = {
    activeId: 'sess-1',
    metrics: new Map(),
    metricHistory: new Map(),
    settings: { snippets: [] },
    // renderMonitorBar 需要知道活动会话是否仍连着:断开时这一块要收起
    // (指标已被删,只剩一排"–",却会把断开原因挤出状态栏)。
    sessions: new Map([['sess-1', { sessionId: 'sess-1', status: 'connected' }]]),
    // 监控面板的纯内存 UI 态(见 core.js):与 activeId 无关。
    monitorView: 'auto',
    monitorHostKey: null,
    monitorSort: 'current-first',
    monitorQuery: '',
    monitorManualExpanded: false,
  };

  const core = {
    $: (sel) => (nullDom ? null : getEl(sel)),
    api: async () => {},
    askPrompt: async () => null,
    closeModal: () => {},
    openModal: () => {},
    setModalDismissHandler: () => {},
    state,
    toast: () => {},
  };
  const icons = {
    icon: () => '<svg></svg>',
  };

  // overlay-manager 轻量替身(真实实现见 src/modules/overlay-manager.js):
  // 只覆盖监控快切菜单依赖的注册 / 关闭 / 单一 Esc 栈语义。
  const overlayStack = [];
  const overlay = {
    isOverlayOpen: (id) => overlayStack.some((e) => e.id === id),
    openOverlay: (entry) => {
      const i = overlayStack.findIndex((e) => e.id === entry.id);
      if (i >= 0) overlayStack.splice(i, 1);
      overlayStack.push({ kind: 'popover', ...entry });
      return entry;
    },
    closeOverlay: (id, opts = {}) => {
      const i = overlayStack.findIndex((e) => e.id === id);
      if (i < 0) return false;
      const [entry] = overlayStack.splice(i, 1);
      entry.close?.(opts);
      return true;
    },
    // 模拟 document 捕获层的 Esc:只关栈顶允许 Esc 的浮层(与真实实现一致)
    escape: () => {
      const top = [...overlayStack].reverse().find((e) => e.closeOnEsc !== false);
      if (!top) return false;
      return overlay.closeOverlay(top.id, { reason: 'escape', focusTrigger: true });
    },
    ids: () => overlayStack.map((e) => e.id),
  };

  // 监控已拆为 monitor.js 薄门面 + monitor/ 子模块:共享 vm-module-loader 递归加载真实子模块
  // (只 stub 外部边界 core / overlay-manager / icons / host-util),不重写 linker 样板。
  const mod = await loadModule('src/modules/monitor.js', {
    stubs: {
      'src/modules/core.js': core,
      'src/modules/overlay-manager.js': overlay,
      'src/shared/icons.js': icons,
      'src/shared/host-util.js': hostUtil,
    },
    globals: {
      document: {
        body: new Element(),
        createElement: () => new Element(),
        querySelector: (sel) => getEl(sel),
      },
      window: {
        innerWidth: 1280,
        innerHeight: 800,
        addEventListener: () => {},
      },
      setTimeout: (fn) => setTimeout(fn, 0),
      clearTimeout: (id) => clearTimeout(id),
      requestAnimationFrame: (fn) => { frameQueue.push(fn); return frameQueue.length; },
      cancelAnimationFrame: () => {},
      // 可注入时钟:模块内 Date.now() 全部读 clock.now —— 右对齐窗口是相对「现在」的,
      // 单测若用真实墙钟,种子时间戳会随运行时刻漂出窗口(曲线整段消失)。
      Date: FakeDate,
    },
  });
  return { mod, state, domMap, getEl, overlay };
}

test('fmtPct / fmtLat 格式化与边界处理', async () => {
  const { mod } = await createMonitorModule();
  assert.equal(mod.fmtPct(null), '…');
  assert.equal(mod.fmtPct(0), '0%');
  assert.equal(mod.fmtPct(9.23), '9.2%');
  assert.equal(mod.fmtPct(100.0), '100%');

  assert.equal(mod.fmtLat(null), '–');
  assert.equal(mod.fmtLat(45), '45ms');
  assert.equal(mod.fmtLat(999), '999ms');
  assert.equal(mod.fmtLat(1500), '1.5s');
  assert.equal(mod.fmtLat(12000), '12s');
});

test('fmtBytes 速率与单位换算', async () => {
  const { mod } = await createMonitorModule();
  assert.equal(mod.fmtBytes(null), '–');
  assert.equal(mod.fmtBytes(512), '512B/s');
  assert.equal(mod.fmtBytes(1024), '1KB/s');
  assert.equal(mod.fmtBytes(1536), '1.5KB/s');
  assert.equal(mod.fmtBytes(1048576), '1MB/s');
  assert.equal(mod.fmtBytes(2.5 * 1048576), '2.5MB/s');
  assert.equal(mod.fmtBytes(1073741824), '1GB/s');
});

test('fmtMemPair 与 fmtDiskPair 量纲对齐', async () => {
  const { mod } = await createMonitorModule();
  assert.equal(mod.fmtMemPair(null, 976), '');
  assert.equal(mod.fmtMemPair(488, 976), '(488/976MB)');
  assert.equal(mod.fmtMemPair(8192, 24576), '(8/24GB)');
  assert.equal(mod.fmtMemPair(131072, 131072), '(128/128GB)');

  assert.equal(mod.fmtDiskPair(null, 1000), '');
  assert.equal(mod.fmtDiskPair(400, 1000), '(400/1000GB)');
  assert.equal(mod.fmtDiskPair(102.4, 200), '(102.4/200GB)');
  assert.equal(mod.fmtDiskPair(10240, 10240), '(10/10TB)');
});

test('calcNetCeiling 动态自适应标尺天花板计算', async () => {
  const { mod } = await createMonitorModule();
  // 小于 10KB/s 时兜底 10KB/s
  assert.equal(mod.calcNetCeiling(0), 10240);
  assert.equal(mod.calcNetCeiling(500), 10240);
  assert.equal(mod.calcNetCeiling(890), 10240);
  assert.equal(mod.calcNetCeiling(10240), 10240);

  // 120 KB/s
  const kb120 = 120 * 1024;
  const ceil120 = mod.calcNetCeiling(kb120);
  assert.ok(ceil120 >= kb120, '标尺必须能包容最大流量');

  // 2.4 MB/s -> 应该向上取整到合适阶梯 (如 5MB/s)
  const mb24 = 2.4 * 1024 * 1024;
  const ceil24 = mod.calcNetCeiling(mb24);
  assert.ok(ceil24 >= mb24);
  assert.equal(mod.fmtBytes(ceil24), '5MB/s');

  // 100 MB/s
  const mb100 = 100 * 1024 * 1024;
  const ceil100 = mod.calcNetCeiling(mb100);
  assert.ok(ceil100 >= mb100);
});

test('spark 字符走势生成', async () => {
  const { mod } = await createMonitorModule();
  assert.equal(mod.spark([]), '');
  assert.equal(mod.spark(null), '');
  const s = mod.spark([0, 50, 100]);
  assert.equal(s.length, 3);
  assert.equal(s[0], '▁');
  assert.equal(s[2], '█');
});

test('renderMonitorBar 正常采样下生成 hostKey 三层时序缓存与 SVG 图表', async () => {
  const { mod, state, getEl } = await createMonitorModule();
  state.metrics.set('sess-1', {
    supported: true,
    cpuPct: 35.5,
    memPct: 45.2,
    memUsedMB: 7232,
    memTotalMB: 16000,
    diskPct: 52.0,
    diskUsedGB: 260,
    diskTotalGB: 500,
    rxBps: 204800,
    txBps: 51200,
    latencyMs: 38,
  });

  mod.renderMonitorBar();

  // 数值槽正确填入
  assert.equal(getEl('mon-cpu').textContent, '35.5%');
  assert.equal(getEl('mon-mem').textContent, '45.2%');
  assert.equal(getEl('mon-mem-det').textContent, '(7.1/15.6GB)');
  assert.equal(getEl('mon-disk').textContent, '52%');
  assert.equal(getEl('mon-rx').textContent, '200KB/s');
  assert.equal(getEl('mon-tx').textContent, '50KB/s');
  assert.equal(getEl('mon-lat').textContent, '38ms');

  // metricHistory 按 hostKey 索引,三层桶 + 主机级 memTotalMB
  const host = state.metricHistory.get(mod.historyKeyOf('sess-1'));
  assert.ok(host, 'metricHistory 必须按 hostKey 写入');
  assert.equal(host.memTotalMB, 16000);
  assert.deepEqual([...host.raw3s.cpu], [35.5]);
  assert.deepEqual([...host.raw3s.mem], [45.2]);
  assert.deepEqual([...host.raw3s.rx], [204800]);
  assert.deepEqual([...host.raw3s.tx], [51200]);
  assert.deepEqual([...host.raw3s.ts], [BASE]);
  assert.deepEqual([...host.bucket30s.cpu], [35.5]);
  assert.deepEqual([...host.bucket5m.cpu], [35.5]);

  // 单点不画假线段:0/1 点时 d 为空,端点圆显式可见(诚实绘图)
  assert.equal(getEl('rp-mon-cpu-line').getAttribute('d'), '');
  assert.equal(getEl('rp-mon-cpu-pt').getAttribute('visibility'), 'visible');
});

test('renderMonitorBar 兼容旧 Array 格式并安全转换', async () => {
  const { mod, state } = await createMonitorModule();
  // 模拟 monitorProbe 传入的旧普通数组
  state.metricHistory.set('sess-1', [10, 20, 30]);
  state.metrics.set('sess-1', {
    supported: true,
    cpuPct: 40,
    memPct: 50,
    memUsedMB: 2000,
    memTotalMB: 4000,
    diskPct: 60,
    diskUsedGB: 60,
    diskTotalGB: 100,
    rxBps: 1024,
    txBps: 2048,
    latencyMs: 50,
  });

  mod.renderMonitorBar();

  const host = state.metricHistory.get(mod.historyKeyOf('sess-1'));
  // 旧数组只有 CPU 一列:其余列按同长度补 null(缺帧不是 0),新样本追加在末尾
  assert.deepEqual([...host.raw3s.cpu], [10, 20, 30, 40]);
  assert.deepEqual([...host.raw3s.mem], [null, null, null, 50]);
  assert.deepEqual([...host.raw3s.ts], [null, null, null, BASE]);
});

// 断开态状态栏要腾地方给"为什么断、怎么连回来":监控块此时只剩一排"–",
// 却实测占 300-580px,把断开原因挤成省略号。见 terminal.js 的 updateStatusbar。
test('renderMonitorBar 在断开/无会话时收起监控条', async () => {
  const { mod, state, getEl } = await createMonitorModule();
  state.metrics.set('sess-1', {
    supported: true, cpuPct: 10, memPct: 20, memUsedMB: 100, memTotalMB: 500,
    diskPct: 30, diskUsedGB: 30, diskTotalGB: 100, rxBps: 1024, txBps: 2048, latencyMs: 20,
  });
  const bar = getEl('monitor-bar');

  state.sessions.get('sess-1').status = 'connected';
  mod.renderMonitorBar();
  assert.equal(bar.classList.contains('hidden'), false, '已连接时监控条可见');

  for (const status of ['disconnected', 'error', 'exited', 'connecting']) {
    state.sessions.get('sess-1').status = status;
    mod.renderMonitorBar();
    assert.equal(bar.classList.contains('hidden'), true, `${status} 时应收起`);
  }

  state.sessions.get('sess-1').status = 'connected';
  state.activeId = null;
  mod.renderMonitorBar();
  assert.equal(bar.classList.contains('hidden'), true, '无活动会话时收起');
});

test('renderMonitorBar 在不支持的主机上显示 Linux / macOS 提示且保留延迟', async () => {
  const { mod, state, getEl } = await createMonitorModule();
  state.metrics.set('sess-1', {
    supported: false,
    latencyMs: 42,
  });
  mod.renderMonitorBar();
  const bar = getEl('monitor-bar');
  assert.equal(bar.classList.contains('mon-unsupported'), true);
  assert.equal(getEl('mon-lat').textContent, '42ms');
  assert.equal(getEl('mon-note').textContent, '该主机暂不支持资源监控(仅支持 Linux / macOS)');
});

test('renderMonitorDrawer 在无活动会话时显示空态并隐藏指标卡与诊断卡', async () => {
  const { mod, state, getEl } = await createMonitorModule();
  // 空态语义在 E3 改为「没有任何会话」:监控面板按主机聚合,不再以 activeId
  // 是否存在作为判据(后台主机即使没有活动会话也要照常展示,见下一个用例)。
  state.activeId = null;
  state.sessions.clear();
  mod.renderMonitorDrawer();
  assert.equal(getEl('rp-mon-host').textContent, '尚未建立连接');
  assert.equal(getEl('rp-mon-state-pill').dataset.state, 'idle');
  assert.equal(getEl('rp-mon-empty').classList.contains('hidden'), false);
  assert.equal(getEl('rp-diag-card').classList.contains('hidden'), true);
  assert.equal(getEl('rp-mon-cards').classList.contains('hidden'), true);
  assert.equal(getEl('rp-mon-dot').classList.contains('hidden'), true);
});

test('renderMonitorDrawer 无采样数据时端点圆点按可见性隐藏(不靠负坐标溢出卡片)', async () => {
  const { mod, state, getEl } = await createMonitorModule();
  // 连着但还没采到数据:四张指标卡都在,曲线与端点都是空的 ——
  // 旧实现把端点画在 (-10,-10) 靠 overflow:visible 漏到卡片左边框外,
  // 还被 preserveAspectRatio=none 拉成横椭圆。空态必须显式隐藏。
  state.sessions.set('sess-1', {
    sessionId: 'sess-1',
    status: 'connected',
    host: { name: 'web-prod-01', username: 'root', host: '10.0.1.11', port: 22 },
  });
  state.metricHistory.set('sess-1', { cpu: [], mem: [], rx: [], tx: [] });
  mod.renderMonitorDrawer();
  assert.equal(getEl('rp-mon-empty').classList.contains('hidden'), true, '已连接不是空态');
  assert.equal(getEl('rp-mon-cards').classList.contains('hidden'), false);
  assert.equal(getEl('rp-mon-cpu-line').getAttribute('d'), '', '无数据时曲线为空');
  for (const id of ['rp-mon-cpu-pt', 'rp-mon-mem-pt', 'rp-mon-net-rx-pt', 'rp-mon-net-tx-pt']) {
    assert.equal(getEl(id).getAttribute('visibility'), 'hidden', `${id} 无数据时必须隐藏`);
    assert.equal(getEl(id).getAttribute('cx'), '-10', `${id} 坐标同时清回原点`);
  }
  // 初始 HTML 也必须是「不可见」而不是靠负坐标:首帧还没跑 plot 时也不能漏点
  const html = await readFile(new URL('../src/index.html', import.meta.url), 'utf8');
  for (const id of ['rp-mon-cpu-pt', 'rp-mon-mem-pt', 'rp-mon-net-rx-pt', 'rp-mon-net-tx-pt']) {
    const tag = html.match(new RegExp(`<circle id="${id}"[^>]*>`))?.[0] || '';
    assert.match(tag, /visibility="hidden"/, `${id} 初始标记必须带 visibility="hidden"`);
  }
});

test('renderMonitorDrawer 在已连接采样下渲染四张指标卡、磁盘可用量与防裁切曲线端点', async () => {
  const { mod, state, getEl } = await createMonitorModule();
  state.sessions.set('sess-1', {
    sessionId: 'sess-1',
    status: 'connected',
    host: { name: 'cache-prod-02', username: 'root', host: '10.0.4.12', port: 22 },
  });
  // 历史按 hostKey 归并:该会话无 host.id → quick:root@10.0.4.12:22
  const hkey = mod.historyKeyOf('sess-1');
  assert.equal(hkey, 'quick:root@10.0.4.12:22');
  state.metricHistory.set(hkey, {
    memTotalMB: 16384,
    raw3s: {
      cpu: [20, 56, 33.4],
      mem: [57.0, 58.2],
      rx: [200 * 1024, 475 * 1024],
      tx: [50 * 1024, 110 * 1024],
      ts: [BASE - 9000, BASE - 6000, BASE - 3000],
      memUsedMB: [9000, 9523],
    },
    bucket30s: { cpu: [], mem: [], rx: [], tx: [], ts: [], memUsedMB: [] },
    bucket5m: { cpu: [], mem: [], rx: [], tx: [], ts: [], memUsedMB: [] },
  });
  state.metrics.set('sess-1', {
    supported: true,
    cpuPct: 33.4,
    memPct: 58.2,
    memUsedMB: 9523,
    memTotalMB: 16384,
    diskPct: 68.4,
    diskUsedGB: 136.8,
    diskTotalGB: 200,
    rxBps: 475 * 1024,
    txBps: 110 * 1024,
    latencyMs: 18,
  });

  mod.renderMonitorDrawer();

  assert.equal(getEl('rp-mon-host').textContent, 'cache-prod-02');
  assert.equal(getEl('rp-mon-addr').textContent, 'root@10.0.4.12:22');
  assert.equal(getEl('rp-mon-state-pill').dataset.state, 'connected');
  assert.equal(getEl('rp-mon-lat').textContent, '18ms');
  assert.equal(getEl('rp-mon-cards').classList.contains('hidden'), false);
  assert.equal(getEl('rp-diag-card').classList.contains('hidden'), true);
  assert.equal(getEl('rp-mon-cpu-val').textContent, '33.4%');
  assert.equal(getEl('rp-mon-cpu-max').textContent, '56.0%');
  assert.equal(getEl('rp-mon-mem-avail').textContent, '6.7GB');
  assert.equal(getEl('rp-mon-disk-val').textContent, '68.4%');
  assert.equal(getEl('rp-mon-disk-avail').textContent, '63.2GB');
  assert.equal(getEl('rp-mon-disk-fill').style['--pct'], '0.684');
  assert.equal(getEl('rp-mon-net-scale').textContent, '标尺 500KB/s');
  assert.ok(getEl('rp-mon-cpu-line').getAttribute('d').startsWith('M '));
  const cpuDotX = Number(getEl('rp-mon-cpu-pt').getAttribute('cx'));
  assert.ok(cpuDotX > 0 && cpuDotX <= 255, `实时端点 cx(${cpuDotX}) 应留出右侧内边距防裁切`);
  // 有数据后端点必须重新可见:隐藏只属于空态,不能把正常态的端点也吃掉
  for (const id of ['rp-mon-cpu-pt', 'rp-mon-mem-pt', 'rp-mon-net-rx-pt', 'rp-mon-net-tx-pt']) {
    assert.equal(getEl(id).getAttribute('visibility'), 'visible', `${id} 有数据时必须可见`);
  }
});

test('renderMonitorDrawer 在断开态呈现双层诊断卡并同步页签红点', async () => {
  const { mod, state, getEl } = await createMonitorModule();
  state.sessions.set('sess-1', {
    sessionId: 'sess-1',
    status: 'disconnected',
    host: { name: 'cache-prod-02', username: 'root', host: '10.0.4.12', port: 2222 },
    _diagSummary: '连接被拒绝',
    _diagRaw: 'SSH handshake failed: ECONNREFUSED',
  });

  mod.renderMonitorDrawer();

  assert.equal(getEl('rp-diag-card').classList.contains('hidden'), false);
  assert.equal(getEl('rp-mon-cards').classList.contains('hidden'), true);
  assert.equal(getEl('rp-mon-dot').dataset.state, 'disconnected');
  assert.equal(getEl('rp-diag-summary').textContent, '连接被拒绝');
  assert.equal(getEl('rp-diag-target').textContent, 'root@10.0.4.12:2222');
  assert.equal(getEl('rp-diag-status').textContent, 'disconnected');
  assert.equal(getEl('rp-diag-raw').textContent, 'SSH handshake failed: ECONNREFUSED');
});

/* ---------------- E3 多主机监控:聚合 / 路由 / 排序 / 解耦 ---------------- */

const hostOf = (id, name, ip, port = 22) => ({
  id, name, host: ip, port, username: 'root',
});

test('hostKeyOf 已保存主机用 host.id,快速连接用 user@host:port', async () => {
  const { mod } = await createMonitorModule();
  assert.equal(mod.hostKeyOf({ host: hostOf('h-1', 'web', '10.0.0.1') }), 'h-1');
  assert.equal(mod.hostKeyOf({ host: { host: '10.0.0.1', port: 22, username: 'root' } }), 'quick:root@10.0.0.1:22');
  // 缺端口按默认 22
  assert.equal(mod.hostKeyOf({ host: { host: '10.0.0.1', username: 'root' } }), 'quick:root@10.0.0.1:22');
  // 快速连接即使带了 id 也不与主机库中的同地址条目合并
  assert.equal(
    mod.hostKeyOf({ host: { quick: true, id: 'quick-7f2', host: '10.0.0.9', port: 2222, username: 'dev' } }),
    'quick:dev@10.0.0.9:2222',
  );
  assert.equal(mod.hostKeyOf({}), 'quick:@:22');
});

test('aggregateMonitoredHosts 同机多会话合并为一张卡,状态按 connected > connecting > 断开选代表会话', async () => {
  const { mod, state } = await createMonitorModule();
  state.sessions.clear();
  state.activeId = 'l-ok';
  // 同一台 web-01 开了 3 个标签:一条断开、一条连接中、一条已连接
  state.sessions.set('l-bad', { sessionId: 'l-bad', status: 'disconnected', host: hostOf('h-web', 'web-01', '10.0.1.11') });
  state.sessions.set('l-cnn', { sessionId: 'l-cnn', status: 'connecting', host: hostOf('h-web', 'web-01', '10.0.1.11') });
  state.sessions.set('l-ok', { sessionId: 'l-ok', status: 'connected', host: hostOf('h-web', 'web-01', '10.0.1.11') });
  // 另一台只有连接中与异常:连接中优先
  state.sessions.set('d-bad', { sessionId: 'd-bad', status: 'error', host: hostOf('h-db', 'db-01', '10.0.1.21') });
  state.sessions.set('d-cnn', { sessionId: 'd-cnn', status: 'connecting', host: hostOf('h-db', 'db-01', '10.0.1.21') });
  // 快速连接(不入库)
  state.sessions.set('q-1', {
    sessionId: 'q-1',
    status: 'connected',
    host: { quick: true, host: '10.0.9.9', port: 2222, username: 'dev' },
  });
  state.metrics.set('l-ok', { supported: true, cpuPct: 12, memPct: 30, diskPct: 40, latencyMs: 20 });

  const hosts = mod.aggregateMonitoredHosts();
  assert.equal(hosts.length, 3, '3 台主机(同机多标签合并)');

  const web = hosts.find((h) => h.hostKey === 'h-web');
  assert.equal(web.sessionCount, 3);
  assert.equal(web.sessionId, 'l-ok', '代表会话取 connected 的那条');
  assert.equal(web.status, 'connected');
  assert.equal(web.addr, 'root@10.0.1.11:22');
  assert.equal(web.shortAddr, '10.0.1.11:22');
  assert.equal(web.metrics.cpuPct, 12);
  assert.equal(web.isCurrent, true);

  const db = hosts.find((h) => h.hostKey === 'h-db');
  assert.equal(db.sessionId, 'd-cnn', '无 connected 时按 connecting 优先于 error');
  assert.equal(db.status, 'connecting');

  const quick = hosts.find((h) => h.hostKey === 'quick:dev@10.0.9.9:2222');
  assert.ok(quick, '快速连接按 user@host:port 独立成卡');
  assert.equal(quick.sessionCount, 1);
});

test('renderMonitorDrawer 按主机数路由:0 台空态 / 1 台直落 L2 无返回栏 / >=2 台进 L1', async () => {
  const { mod, state, getEl } = await createMonitorModule();
  state.sessions.clear();
  state.activeId = null;

  // 0 台
  mod.renderMonitorDrawer();
  assert.equal(getEl('rp-mon-empty').classList.contains('hidden'), false);
  assert.equal(getEl('rp-mon-dot').classList.contains('hidden'), true, '没有主机时不显示页签红点');

  // 1 台主机(2 个会话)
  state.sessions.set('a1', { sessionId: 'a1', status: 'connected', host: hostOf('h-a', 'web-01', '10.0.1.11') });
  state.sessions.set('a2', { sessionId: 'a2', status: 'connected', host: hostOf('h-a', 'web-01', '10.0.1.11') });
  state.activeId = 'a1';
  state.metrics.set('a1', { supported: true, cpuPct: 10, memPct: 20, diskPct: 30, latencyMs: 18 });
  mod.renderMonitorDrawer();
  assert.equal(getEl('rp-mon-l2').classList.contains('hidden'), false);
  assert.equal(getEl('rp-mon-l1').classList.contains('hidden'), true);
  assert.equal(getEl('rp-mon-l2-bar').classList.contains('hidden'), true, '只要 1 台主机就不需要返回栏');
  assert.equal(getEl('rp-mon-host').textContent, 'web-01');
  assert.equal(getEl('rp-mon-hero-sess').classList.contains('hidden'), false, '同机多会话要在头卡标出会话数');
  assert.equal(getEl('rp-mon-hero-sess').textContent, '2 会话');
  assert.equal(getEl('rp-mon-dot').dataset.state, 'connected');

  // 2 台
  state.sessions.set('b1', { sessionId: 'b1', status: 'connected', host: hostOf('h-b', 'db-01', '10.0.1.21') });
  state.metrics.set('b1', { supported: true, cpuPct: 44, memPct: 50, diskPct: 60, latencyMs: 30 });
  mod.renderMonitorDrawer();
  assert.equal(getEl('rp-mon-l1').classList.contains('hidden'), false);
  assert.equal(getEl('rp-mon-l2').classList.contains('hidden'), true);
  const grid = getEl('rp-mon-grid').innerHTML;
  assert.ok(grid.includes('data-host="h-a"') && grid.includes('data-host="h-b"'), '两台主机的卡片都在网格里');
  assert.ok(getEl('rp-mon-summary').innerHTML.includes('2 在线'));
});

test('L1 异常断开置顶,主动断开在「在线 > 0 且手动 >= 2」时折叠进底部一行', async () => {
  const { mod, state, getEl } = await createMonitorModule();
  state.sessions.clear();
  state.activeId = 'a1';

  const seedThreeHosts = () => {
    state.sessions.set('a1', { sessionId: 'a1', status: 'connected', host: hostOf('h-a', 'web-01', '10.0.1.11') });
    state.sessions.set('b1', { sessionId: 'b1', status: 'connected', host: hostOf('h-b', 'db-01', '10.0.1.21') });
    state.sessions.set('e1', {
      sessionId: 'e1',
      status: 'error',
      host: hostOf('h-e', 'cache-02', '10.0.1.31'),
      _diagSummary: '连接被拒绝',
    });
    state.metrics.set('a1', { supported: true, cpuPct: 10, memPct: 20, diskPct: 30, latencyMs: 18 });
    state.metrics.set('b1', { supported: true, cpuPct: 44, memPct: 50, diskPct: 60, latencyMs: 30 });
  };
  seedThreeHosts();

  mod.renderMonitorDrawer();
  let html = getEl('rp-mon-grid').innerHTML;
  assert.ok(html.indexOf('data-kind="error"') < html.indexOf('data-kind="online"'), '异常断开的卡片排在在线卡之前');
  assert.ok(html.includes('连接被拒绝'), '异常卡直接显示断开原因');
  assert.ok(html.includes('已断开'));

  // 只有 1 台主动断开:不折叠,直接排在在线主机之后
  state.sessions.set('m1', { sessionId: 'm1', status: 'disconnected', manualDisconnect: true, host: hostOf('h-m', 'old-01', '10.0.1.41') });
  mod.renderMonitorDrawer();
  html = getEl('rp-mon-grid').innerHTML;
  assert.equal(html.includes('已手动断开 (1)'), false, '单台手动断开不值得折叠');
  assert.ok(html.includes('data-kind="manual"'));
  assert.ok(html.indexOf('data-kind="online"') < html.indexOf('data-kind="manual"'), '手动断开排在在线主机之后');

  // 2 台主动断开 + 有在线主机:折叠为「已手动断开 (2)」,展开后铺开
  state.sessions.set('m2', { sessionId: 'm2', status: 'disconnected', manualDisconnect: true, host: hostOf('h-m2', 'old-02', '10.0.1.42') });
  mod.renderMonitorDrawer();
  html = getEl('rp-mon-grid').innerHTML;
  assert.ok(html.includes('已手动断开 (2)'));
  assert.equal(html.includes('data-kind="manual"'), false, '折叠时不再逐张渲染');
  assert.ok(html.includes('aria-expanded="false"'));

  mod.toggleMonitorManualGroup();
  html = getEl('rp-mon-grid').innerHTML;
  assert.equal(state.monitorManualExpanded, true);
  assert.ok(html.includes('data-kind="manual"'), '展开后逐张渲染手动断开的主机');
  assert.ok(html.includes('aria-expanded="true"'));
});

test('L1 搜索框仅在 >=5 台主机时出现,排序切换只改偏好不改主终端', async () => {
  const { mod, state, getEl } = await createMonitorModule();
  state.sessions.clear();
  state.activeId = 's1';
  for (let i = 1; i <= 4; i++) {
    state.sessions.set(`s${i}`, {
      sessionId: `s${i}`,
      status: 'connected',
      host: hostOf(`h-${i}`, `host-0${i}`, `10.0.2.${i}`),
    });
    state.metrics.set(`s${i}`, { supported: true, cpuPct: 10 * i, memPct: 20, diskPct: 30, latencyMs: 20 });
  }
  mod.renderMonitorDrawer();
  assert.equal(getEl('rp-mon-search-wrap').classList.contains('hidden'), true, '4 台主机不占搜索行');

  state.sessions.set('s5', {
    sessionId: 's5', status: 'connected', host: hostOf('h-5', 'host-05', '10.0.2.5'),
  });
  state.metrics.set('s5', { supported: true, cpuPct: 55, memPct: 20, diskPct: 30, latencyMs: 20 });
  mod.renderMonitorDrawer();
  assert.equal(getEl('rp-mon-search-wrap').classList.contains('hidden'), false, '>=5 台才给搜索框');

  // 搜索过滤
  mod.setMonitorQuery('host-05');
  let html = getEl('rp-mon-grid').innerHTML;
  assert.ok(html.includes('data-host="h-5"'));
  assert.equal(html.includes('data-host="h-1"'), false);
  mod.setMonitorQuery('');

  // 异常优先:CPU 最高的排第一(不要求切主终端)
  // 排序按钮的 data-mon-sort 由 index.html 静态标记提供,mock 里补上同一份映射
  getEl('rp-mon-sort-current').dataset.monSort = 'current-first';
  getEl('rp-mon-sort-error').dataset.monSort = 'error-first';
  mod.setMonitorSort('error-first');
  assert.equal(state.monitorSort, 'error-first');
  assert.equal(state.activeId, 's1', '排序不碰主终端');
  html = getEl('rp-mon-grid').innerHTML;
  assert.ok(html.indexOf('data-host="h-5"') < html.indexOf('data-host="h-1"'));
  assert.equal(getEl('rp-mon-sort-error').getAttribute('aria-pressed'), 'true');
  assert.equal(getEl('rp-mon-sort-current').getAttribute('aria-pressed'), 'false');
});

test('主机数降到 <5 隐藏搜索框时清空过滤词,列表不会被不可见条件锁死', async () => {
  const { mod, state, getEl } = await createMonitorModule();
  state.sessions.clear();
  state.activeId = 's1';
  for (let i = 1; i <= 5; i++) {
    state.sessions.set(`s${i}`, {
      sessionId: `s${i}`,
      status: 'connected',
      host: hostOf(`h-${i}`, `host-0${i}`, `10.0.3.${i}`),
    });
    state.metrics.set(`s${i}`, { supported: true, cpuPct: 10 * i, memPct: 20, diskPct: 30, latencyMs: 20 });
  }
  mod.renderMonitorDrawer();
  assert.equal(getEl('rp-mon-search-wrap').classList.contains('hidden'), false);
  // 输一个只匹配最后一台的关键词
  mod.setMonitorQuery('host-05');
  assert.equal(state.monitorQuery, 'host-05');
  assert.equal(getEl('rp-mon-grid').innerHTML.includes('data-host="h-1"'), false);

  // 关掉一台 -> 4 台:搜索框隐藏,过滤词必须一并清空,列表恢复全部主机
  state.sessions.delete('s5');
  state.metrics.delete('s5');
  mod.renderMonitorDrawer();
  assert.equal(getEl('rp-mon-search-wrap').classList.contains('hidden'), true, '4 台不显示搜索框');
  assert.equal(state.monitorQuery, '', '隐藏搜索框时清空过滤词');
  assert.equal(getEl('rp-mon-search').value, '', '输入框同步清空');
  const html = getEl('rp-mon-grid').innerHTML;
  for (let i = 1; i <= 4; i++) assert.ok(html.includes(`data-host="h-${i}"`), `恢复展示 h-${i}`);
});

test('监控焦点与主终端解耦:无活动会话时仍按主机聚合,点卡进 L2 不改 activeId', async () => {
  const { mod, state, getEl } = await createMonitorModule();
  state.sessions.clear();
  state.activeId = null;
  state.sessions.set('a1', { sessionId: 'a1', status: 'connected', host: hostOf('h-a', 'web-01', '10.0.1.11') });
  state.sessions.set('b1', { sessionId: 'b1', status: 'connected', host: hostOf('h-b', 'db-01', '10.0.1.21') });
  state.metrics.set('a1', { supported: true, cpuPct: 10, memPct: 20, diskPct: 30, latencyMs: 18 });
  state.metrics.set('b1', { supported: true, cpuPct: 60, memPct: 50, diskPct: 70, latencyMs: 30 });

  // 没有活动终端会话,也要能看到后台主机
  mod.renderMonitorDrawer();
  assert.equal(getEl('rp-mon-l1').classList.contains('hidden'), false, '后台主机照常进 L1');
  assert.equal(getEl('rp-mon-dot').dataset.state, 'connected');

  mod.openMonitorHost('h-b');
  assert.equal(state.monitorView, 'l2');
  assert.equal(state.monitorHostKey, 'h-b');
  assert.equal(state.activeId, null, '面板内切主机绝不能碰主终端');
  assert.equal(getEl('rp-mon-host').textContent, 'db-01');
  assert.equal(getEl('rp-mon-l2-bar').classList.contains('hidden'), false, '2 台主机进 L2 要保留返回栏');

  // L2 顶栏返回总览
  mod.openMonitorOverview();
  assert.equal(state.monitorView, 'l1');
  assert.equal(getEl('rp-mon-l1').classList.contains('hidden'), false);

  // 目标会话解析:按 hostKey 取代表会话,未知 hostKey 退回当前活动主机
  assert.equal(mod.sessionIdForHost('h-b'), 'b1');
  assert.equal(mod.sessionIdForHost('nope'), 'a1', '焦点未知时退回第一台主机而不是抛错');
  assert.equal(mod.currentMonitorHost().hostKey, 'h-b', 'L2 顶栏「切到终端」用当前查看的主机');

  // 空安全:DOM 全部缺失时不抛错
  const empty = await createMonitorModule({ nullDom: true });
  empty.state.sessions.clear();
  assert.doesNotThrow(() => empty.mod.renderMonitorDrawer());
  assert.doesNotThrow(() => empty.mod.openMonitorHost('h-a'));
  assert.doesNotThrow(() => empty.mod.setMonitorSort('error-first'));
  assert.doesNotThrow(() => empty.mod.setMonitorQuery('x'));
  assert.doesNotThrow(() => empty.mod.toggleMonitorManualGroup());
});

test('页签监控红点按全局告警语义:任一台非手动断开即红,手动断开不算', async () => {
  const { mod, state, getEl } = await createMonitorModule();
  state.sessions.clear();
  // 只有连接中的主机:页签点显示为 connecting(有已连接主机时优先显示 connected)
  state.sessions.set('c1', { sessionId: 'c1', status: 'connecting', host: hostOf('h-c', 'nn-01', '10.0.1.31') });
  mod.renderMonitorDrawer();
  assert.equal(getEl('rp-mon-dot').dataset.state, 'connecting');

  state.sessions.set('a1', { sessionId: 'a1', status: 'connected', host: hostOf('h-a', 'web-01', '10.0.1.11') });
  state.sessions.set('b1', {
    sessionId: 'b1', status: 'error', host: hostOf('h-b', 'db-01', '10.0.1.21'), _diagSummary: '握手超时',
  });
  mod.renderMonitorDrawer();
  assert.equal(getEl('rp-mon-dot').dataset.state, 'disconnected', '其他主机异常,当前页签也要亮红');

  // 同一台主机改成手动断开:告警消失(回到在线语义)
  state.sessions.get('b1').manualDisconnect = true;
  mod.renderMonitorDrawer();
  assert.equal(getEl('rp-mon-dot').dataset.state, 'connected');
});

test('recordSessionMetrics 为每个会话独立记账,同一采样对象不重复入队', async () => {
  const { mod, state } = await createMonitorModule();
  const sample = { cpuPct: 10, memPct: 20, rxBps: 30, txBps: 40 };
  mod.recordSessionMetrics('bg-1', sample);
  mod.recordSessionMetrics('bg-1', sample); // 同一条 ssh:metrics 被两处消费
  let hist = state.metricHistory.get('bg-1');
  assert.deepEqual([...hist.raw3s.cpu], [10]);
  assert.deepEqual([...hist.raw3s.mem], [20]);
  assert.deepEqual([...hist.raw3s.rx], [30]);
  assert.deepEqual([...hist.raw3s.tx], [40]);
  assert.deepEqual([...hist.raw3s.ts], [BASE]);

  mod.recordSessionMetrics('bg-1', { cpuPct: 55, memPct: 60, rxBps: 70, txBps: 80 });
  hist = state.metricHistory.get('bg-1');
  assert.deepEqual([...hist.raw3s.cpu], [10, 55]);

  mod.recordSessionMetrics('bg-2', { cpuPct: 5 });
  assert.deepEqual([...state.metricHistory.get('bg-2').raw3s.cpu], [5], '后台会话各自独立记账');
  assert.deepEqual([...state.metricHistory.get('bg-1').raw3s.cpu], [10, 55], '别的会话不受影响');

  mod.dropSessionMetrics('bg-1');
  assert.equal(state.metricHistory.has('bg-1'), false);
});

// 3 台主机(其中 1 台活动)的 L2 夹具:快切菜单需要 >=2 台才出现
async function threeHostL2() {
  const ctx = await createMonitorModule();
  const { mod, state } = ctx;
  state.sessions.clear();
  state.activeId = 'a1';
  for (const [id, host] of [
    ['a1', hostOf('h-a', 'web-01', '10.0.1.11')],
    ['b1', hostOf('h-b', 'db-01', '10.0.1.21')],
    ['c1', hostOf('h-c', 'cache-02', '10.0.1.31')],
  ]) {
    state.sessions.set(id, { sessionId: id, status: 'connected', host });
    state.metrics.set(id, { supported: true, cpuPct: 20, memPct: 30, diskPct: 40, latencyMs: 20 });
  }
  mod.openMonitorHost('h-b');
  return ctx;
}

test('L2 快切菜单接入 overlay-manager:打开注册、Esc 只收菜单、离开 L2 同步注销', async () => {
  const { mod, getEl, overlay } = await threeHostL2();

  mod.setMonitorSwitcherOpen(true);
  assert.equal(mod.monitorSwitcherOpen(), true);
  assert.deepEqual(overlay.ids(), ['monitor-switcher'], '快切菜单必须注册为全局浮层(点外/Esc/close-menus 才有单一栈)');
  assert.equal(getEl('rp-mon-switcher').getAttribute('aria-expanded'), 'true');
  assert.equal(getEl('rp-mon-menu').classList.contains('hidden'), false);

  // overlay-manager 的 Esc 捕获层只关栈顶:菜单收起,且不会穿透去关监控抽屉
  assert.equal(overlay.escape(), true);
  assert.equal(mod.monitorSwitcherOpen(), false);
  assert.deepEqual(overlay.ids(), []);
  assert.equal(getEl('rp-mon-menu').classList.contains('hidden'), true);
  assert.equal(getEl('rp-mon-switcher').getAttribute('aria-expanded'), 'false');

  // 再次打开后返回总览:内部收起必须注销浮层,否则残留条目会吞掉下一次 Esc
  mod.setMonitorSwitcherOpen(true);
  assert.deepEqual(overlay.ids(), ['monitor-switcher']);
  mod.openMonitorOverview();
  assert.equal(mod.monitorSwitcherOpen(), false);
  assert.deepEqual(overlay.ids(), [], '离开 L2 要注销浮层');
  assert.equal(getEl('rp-mon-menu').classList.contains('hidden'), true);

  // toggle 收起同样注销
  mod.setMonitorSwitcherOpen(true);
  mod.toggleMonitorSwitcher();
  assert.equal(mod.monitorSwitcherOpen(), false);
  assert.deepEqual(overlay.ids(), []);
});

test('1 台主机直落 L2 没有顶栏:快切菜单打开请求自愈为关闭且不注册浮层', async () => {
  const { mod, state, getEl, overlay } = await createMonitorModule();
  state.sessions.clear();
  state.sessions.set('s1', { sessionId: 's1', status: 'connected', host: hostOf('h-a', 'web-01', '10.0.1.11') });
  state.metrics.set('s1', { supported: true, cpuPct: 10 });
  mod.renderMonitorDrawer();
  mod.setMonitorSwitcherOpen(true);
  assert.equal(mod.monitorSwitcherOpen(), false, '单机 L2 不提供快切');
  assert.deepEqual(overlay.ids(), []);
  assert.equal(getEl('rp-mon-menu').classList.contains('hidden'), true);
});

test('ssh:metrics 采样重绘不重建快切菜单 DOM(焦点不会被踢回 body)', async () => {
  const { mod, state, getEl } = await threeHostL2();
  mod.setMonitorSwitcherOpen(true);
  const menu = getEl('rp-mon-menu');
  const writesAfterOpen = menu._htmlWrites;
  const htmlBefore = menu.innerHTML;
  assert.ok(htmlBefore.includes('data-host="h-a"') && htmlBefore.includes('data-host="h-c"'));

  // 一轮周期采样:数据没变 → 不得重写 innerHTML(重写会销毁焦点)
  mod.renderMonitorDrawer();
  mod.renderMonitorDrawer();
  assert.equal(menu._htmlWrites, writesAfterOpen, '内容未变化时不得重写菜单');
  assert.equal(menu.innerHTML, htmlBefore);
  assert.equal(menu.classList.contains('hidden'), false);

  // 采样值真的变了才重写,且菜单保持展开
  state.metrics.set('b1', { supported: true, cpuPct: 20, memPct: 30, diskPct: 40, latencyMs: 180 });
  mod.renderMonitorDrawer();
  assert.equal(menu._htmlWrites, writesAfterOpen + 1, '内容变化重写一次');
  assert.equal(menu.classList.contains('hidden'), false, '重绘后菜单仍展开');
  assert.ok(menu.innerHTML.includes('180'), '新延迟写进菜单元信息');
});

test('快切菜单 DOM 缺失时打开/关闭均不抛错', async () => {
  const { mod, state } = await createMonitorModule({ nullDom: true });
  state.sessions.clear();
  assert.doesNotThrow(() => mod.setMonitorSwitcherOpen(true));
  assert.doesNotThrow(() => mod.setMonitorSwitcherOpen(false));
  assert.doesNotThrow(() => mod.toggleMonitorSwitcher());
});

/* ---------------- #3 监控波形:三层时序桶 / 1h·12h·1d 范围 / 诚实右对齐绘制 ---------------- */

const WIN_1H = 3600000;
const WIN_12H = 43200000;
const WIN_1D = 86400000;
const CHART_W = 260;
const CHART_H = 64;
const CHART_PAD_X = 8;

// 铺满一个窗口的等距采样时刻:最后一个点落在 now-3s,第一个点落在窗口左边界。
// 窗口是相对「现在」右对齐的,种子必须相对 BASE,绝对常量会随运行时刻漂出窗口。
function spanTs(n, { win = WIN_1H, end = 3000 } = {}) {
  if (n <= 0) return [];
  if (n === 1) return [BASE - end];
  return Array.from({ length: n }, (_, i) => BASE - win + Math.round((i * (win - end)) / (n - 1)));
}

// 主机级三层桶(只有 raw3s 有数据时,bucket30s / bucket5m 由 recordSessionMetrics 现场写)
function hostHist(cpu, mem, rx, tx, ts, { memUsedMB = [], memTotalMB = null } = {}) {
  return {
    memTotalMB,
    raw3s: { cpu, mem, rx, tx, ts, memUsedMB },
    bucket30s: { cpu: [], mem: [], rx: [], tx: [], ts: [], memUsedMB: [] },
    bucket5m: { cpu: [], mem: [], rx: [], tx: [], ts: [], memUsedMB: [] },
  };
}

// 单台已连接主机的 L2 夹具:n 个铺满窗口的采样点(按 hostKey 写入三层桶)
function seedChartHost(ctx, { n = 3, legacy = false, withMemDetail = true, sessionId = 'sess-1', hostId = 'h-c1', win = WIN_1H } = {}) {
  const { mod, state } = ctx;
  const cpu = []; const mem = []; const rx = []; const tx = []; const ts = []; const memUsedMB = [];
  const tss = spanTs(n, { win });
  for (let i = 0; i < n; i++) {
    cpu.push(10 + i * 10);
    mem.push(40 + i * 10);
    rx.push((10 + i * 10) * 1024);
    tx.push((3 + i) * 1024);
    ts.push(tss[i]);
    memUsedMB.push(8000 + i * 200);
  }
  const last = Math.max(0, n - 1);
  state.sessions.set(sessionId, { sessionId, status: 'connected', host: hostOf(hostId, `host-${hostId}`, '10.0.1.11') });
  state.metrics.set(sessionId, {
    supported: true,
    cpuPct: n ? cpu[last] : null,
    memPct: n ? mem[last] : null,
    memUsedMB: withMemDetail && n ? memUsedMB[last] : null,
    memTotalMB: withMemDetail && n ? 16384 : null,
    diskPct: 50, diskUsedGB: 50, diskTotalGB: 100,
    rxBps: n ? rx[last] : null,
    txBps: n ? tx[last] : null,
    latencyMs: 20,
  });
  const key = mod.historyKeyOf(sessionId);
  state.metricHistory.set(key, legacy
    ? cpu
    : hostHist(cpu, mem, rx, tx, ts, {
      memUsedMB: withMemDetail ? memUsedMB : [],
      memTotalMB: withMemDetail ? 16384 : null,
    }));
  return { cpu, mem, rx, tx, ts, memUsedMB, key };
}

test('#3 三层时序桶:raw3s 逐帧直推,30s / 5m 桶内算术均值归并', async () => {
  const { mod, state } = await createMonitorModule();
  const t0 = BASE - 100000;
  [10, 20, 30].forEach((cpu, i) => {
    mod.recordSessionMetrics('s1', {
      cpuPct: cpu, memPct: 40 + i, rxBps: 1024, txBps: 2048, memUsedMB: 8000, memTotalMB: 16384, ts: t0 + i * 3000,
    });
  });
  const h = state.metricHistory.get('s1');
  assert.deepEqual([...h.raw3s.cpu], [10, 20, 30], 'raw3s 每帧直推,不做归并');
  assert.deepEqual([...h.raw3s.ts], [t0, t0 + 3000, t0 + 6000], 'raw3s 保留真实采样时间戳');
  assert.equal(h.bucket30s.cpu.length, 1, '同属一个 30s 桶 → 只留一个归并点');
  assert.equal(h.bucket30s.cpu[0], 20, '桶值 = 桶内三帧算术均值 (10+20+30)/3');
  assert.equal(h.bucket30s.ts[0], Math.floor((t0 + 6000) / 30000) * 30000, '桶时间戳取桶起点');
  assert.equal(h.bucket5m.cpu.length, 1, '5m 桶同样只留一个点');
  assert.equal(h.bucket5m.cpu[0], 20);

  // 跨桶才新增一点:再喂一帧到下一个 30s 桶(每次 record 都会归一化并回写,必须重取)
  const next = Math.floor(t0 / 30000) * 30000 + 30000;
  mod.recordSessionMetrics('s1', { cpuPct: 60, memPct: 50, rxBps: 1024, txBps: 2048, ts: next + 3000 });
  const h2 = state.metricHistory.get('s1');
  assert.deepEqual([...h2.bucket30s.cpu], [20, 60], '跨桶新增一点');
  assert.equal(h2.raw3s.cpu.length, 4);
});

test('#3 raw3s / 30s / 5m 各自按 maxPts 裁剪,六列等长', async () => {
  const { mod, state } = await createMonitorModule();
  const spec = mod.MONITOR_RANGES['1h'];
  const total = spec.maxPts + 5;
  const start = BASE - total * 3000;
  for (let i = 0; i < total; i++) {
    mod.recordSessionMetrics('s1', { cpuPct: i, memPct: i, rxBps: i, txBps: i, memUsedMB: i, ts: start + i * 3000 });
  }
  const h = state.metricHistory.get('s1');
  assert.equal(h.raw3s.cpu.length, spec.maxPts, `raw3s 上限 ${spec.maxPts} 点`);
  for (const key of ['cpu', 'mem', 'rx', 'tx', 'ts', 'memUsedMB']) {
    assert.equal(h.raw3s[key].length, spec.maxPts, `${key} 必须与 cpu 等长`);
  }
  assert.equal(h.raw3s.cpu[0], 5, '裁掉最旧的 5 帧');
  assert.equal(h.raw3s.ts[h.raw3s.ts.length - 1], start + (total - 1) * 3000, '最新时间戳保留');
});

test('#3 主机全部会话关闭才清历史,多会话共写同一 hostKey', async () => {
  const { mod, state } = await createMonitorModule();
  const host = hostOf('h-share', 'shared-01', '10.0.1.31');
  state.sessions.set('a', { sessionId: 'a', status: 'connected', host });
  state.sessions.set('b', { sessionId: 'b', status: 'connected', host });
  mod.recordSessionMetrics('a', { cpuPct: 10, memPct: 20, rxBps: 1, txBps: 2, ts: BASE - 3000 });
  mod.recordSessionMetrics('b', { cpuPct: 30, memPct: 40, rxBps: 3, txBps: 4, ts: BASE });
  const key = mod.historyKeyOf('a');
  assert.equal(key, 'h-share', '同一主机的两个会话共用一份历史');
  assert.deepEqual([...state.metricHistory.get(key).raw3s.cpu], [10, 30], '多会话共写');

  // 真实调用顺序是「会话先关闭再清历史」(terminal.js 关闭会话后调 dropSessionMetrics)
  state.sessions.delete('a');
  mod.dropSessionMetrics('a');
  assert.ok(state.metricHistory.has(key), '还有会话连着 → 历史必须保留(单机重连不丢)');
  state.sessions.delete('b');
  mod.dropSessionMetrics('b');
  assert.equal(state.metricHistory.has(key), false, '最后一个会话关闭才清');
});

test('#3 1h / 12h / 1d 三档取各自桶,右对齐 x 坐标按真实时间戳', async () => {
  const { mod, state } = await createMonitorModule();
  // 三帧跨越 2 小时:1h 窗口只容得下后两帧,12h / 1d 容得下三帧
  const t1 = BASE - 7200000;
  const t2 = BASE - 3600000;
  const t3 = BASE - 3000;
  mod.recordSessionMetrics('s1', { cpuPct: 10, memPct: 20, rxBps: 1024, txBps: 512, ts: t1 });
  mod.recordSessionMetrics('s1', { cpuPct: 20, memPct: 30, rxBps: 1024, txBps: 512, ts: t2 });
  mod.recordSessionMetrics('s1', { cpuPct: 30, memPct: 40, rxBps: 1024, txBps: 512, ts: t3 });
  const hist = state.metricHistory.get('s1');

  const one = mod.buildTimeAlignedSeries(hist, '1h', 'cpu', CHART_W, CHART_H, CHART_PAD_X, 6, 100, BASE);
  assert.equal(one.pts.length, 2, '1h 窗口丢弃 2 小时前那一帧(不伪造)');
  assert.equal(one.pts[0].x, CHART_PAD_X, '落在窗口左边界的那一帧贴左轴');
  assert.ok(Math.abs(one.pts[1].x - 251.797) < 0.01, '3s 前的那帧贴右边界 x≈251.8');
  assert.equal(one.lastPt.y, 6 + (1 - 0.3) * 52, 'y 按 0-100% 归一(30% → 42.4)');

  const half = mod.buildTimeAlignedSeries(hist, '12h', 'cpu', CHART_W, CHART_H, CHART_PAD_X, 6, 100, BASE);
  assert.equal(half.pts.length, 3, '12h 用 bucket30s,三帧都在窗口内');
  // 12h 桶的时间戳被对齐到桶起点(30s),所以按桶时间算 x
  const u12 = (half.pts[1].ts - (BASE - WIN_12H)) / WIN_12H;
  assert.ok(Math.abs(half.pts[1].x - (CHART_PAD_X + u12 * 244)) < 0.01, '12h 的 x 按 12h 窗口映射');

  const day = mod.buildTimeAlignedSeries(hist, '1d', 'cpu', CHART_W, CHART_H, CHART_PAD_X, 6, 100, BASE);
  assert.equal(day.pts.length, 3, '1d 用 bucket5m');
  assert.ok(day.pts[2].x > day.pts[1].x && day.pts[1].x > day.pts[0].x, '时间越新越靠右');

  // 全局范围态:setMonitorRange 写 state 并重绘,非法值回落 1h
  mod.setMonitorRange('12h');
  assert.equal(state.monitorRange, '12h');
  mod.setMonitorRange('2h');
  assert.equal(state.monitorRange, '12h', '非法档位不生效');
  mod.setMonitorRange('1d');
  assert.equal(mod.currentMonitorRange(), '1d');
});

test('#3 采集不足一个窗口:左侧虚线底轨 + 起点竖标,绝不把单点拉成假横线', async () => {
  const { mod } = await createMonitorModule();
  const hist = hostHist([30], [40], [1024], [512], [BASE - 3000], { memUsedMB: [8000], memTotalMB: 16384 });
  const res = mod.buildTimeAlignedSeries(hist, '1h', 'cpu', CHART_W, CHART_H, CHART_PAD_X, 6, 100, BASE);
  assert.equal(res.pts.length, 1);
  assert.equal(res.isSparse, true, '只有 3s 数据 → 不足 1h 窗口');
  assert.equal(res.dLine, '', '单点不生成线段(诚实绘图)');
  assert.equal(res.dArea, '');
  assert.equal(res.spanMs, 0, '单点真实已采跨度为 endTs - startTs = 0');

  // 两帧都在窗口右端:底轨从 padX 画到首点,起点竖标落在首点
  const hist2 = hostHist([10, 30], [40, 40], [1024, 1024], [512, 512], [BASE - 6000, BASE - 3000]);
  const res2 = mod.buildTimeAlignedSeries(hist2, '1h', 'cpu', CHART_W, CHART_H, CHART_PAD_X, 6, 100, BASE);
  assert.equal(res2.isSparse, true);
  assert.equal(res2.spanMs, 3000, '真实已采跨度按末点减首点计算，不随墙钟虚增');
  assert.ok(res2.firstX > CHART_PAD_X + 4, '首点远离左轴 → 需要断线保护');
  assert.equal(res2.dArea.startsWith('M '), true, '两点之间才有曲线');
});

test('#3 空态:端点圆 visibility=hidden、时间轴隐藏、悬停静默', async () => {
  const ctx = await createMonitorModule();
  const { mod, getEl } = ctx;
  seedChartHost(ctx, { n: 0 });
  mod.renderMonitorDrawer();

  for (const key of ['cpu', 'mem', 'net']) {
    assert.equal(getEl(`rp-mon-${key}-axis`).dataset.axis, 'empty', `${key} 没有采样点时不得伪造时间`);
    assert.equal(getEl(`rp-mon-${key}-axis-start`).textContent, '');
    assert.equal(getEl(`rp-mon-${key}-axis-end`).textContent, '');
    assert.equal(getEl(`rp-mon-${key}-wrap`).dataset.hasData, 'false');
    assert.equal(getEl(`rp-mon-${key}-wrap`).dataset.hover, 'false');
  }
  // 0 点:端点圆显式隐藏(不靠负坐标),底轨可见提示「这里本来该有数据」
  assert.equal(getEl('rp-mon-cpu-pt').getAttribute('visibility'), 'hidden');
  assert.equal(getEl('rp-mon-cpu-pt').getAttribute('cx'), '-10');
  assert.equal(getEl('rp-mon-cpu-rail').getAttribute('visibility'), 'visible');
  assert.equal(getEl('rp-mon-cpu-tick').getAttribute('visibility'), 'hidden');

  getEl('rp-mon-cpu-wrap').listeners.get('pointermove')({ clientX: 150 });
  flushFrames();
  assert.equal(getEl('rp-mon-cpu-wrap').dataset.hover, 'false', '没有样本点时悬停必须静默');
  assert.equal(getEl('rp-mon-cpu-tt').getAttribute('aria-hidden'), 'true');
});

test('#3 X 轴:单点只显当前时刻,不足窗口标「已采」,采满窗口才起/中/终', async () => {
  // 单点
  let ctx = await createMonitorModule();
  let data = seedChartHost(ctx, { n: 1 });
  ctx.mod.renderMonitorDrawer();
  assert.equal(ctx.getEl('rp-mon-cpu-axis').dataset.axis, 'single');
  assert.equal(ctx.getEl('rp-mon-cpu-axis-start').textContent, '');
  assert.equal(ctx.getEl('rp-mon-cpu-axis-end').textContent, ctx.mod.fmtTimeHMS(data.ts[0]));

  // 3 点 [BASE-6000, BASE-4500, BASE-3000] 真实已采跨度 3s:起步底窗(60s) → two + 左槽写明真实已采时长 + 秒级精度
  ctx = await createMonitorModule();
  data = seedChartHost(ctx, { n: 3, win: 6000 });
  ctx.mod.renderMonitorDrawer();
  assert.equal(ctx.getEl('rp-mon-cpu-axis').dataset.axis, 'two');
  assert.ok(ctx.getEl('rp-mon-cpu-axis-start').textContent.includes(`已采 ${ctx.mod.fmtSpanShort(data.ts[2] - data.ts[0])}`));
  assert.equal(ctx.getEl('rp-mon-cpu-axis-end').textContent, ctx.mod.fmtTimeHMS(data.ts[2]));

  // 采满 1h 窗口:起/中/终
  ctx = await createMonitorModule();
  data = seedChartHost(ctx, { n: 5 });
  ctx.mod.renderMonitorDrawer();
  assert.equal(ctx.getEl('rp-mon-cpu-axis').dataset.axis, 'three');
  assert.equal(ctx.getEl('rp-mon-cpu-axis-start').textContent, ctx.mod.fmtTimeHM(data.ts[0]));
  assert.equal(ctx.getEl('rp-mon-cpu-axis-mid').textContent, ctx.mod.fmtTimeHM(data.ts[2]));
  assert.equal(ctx.getEl('rp-mon-cpu-axis-end').textContent, ctx.mod.fmtTimeHM(data.ts[4]));
  // 三张卡共用同一套时间轴(CPU / 内存 / 网络对齐)
  assert.equal(ctx.getEl('rp-mon-mem-axis-mid').textContent, ctx.mod.fmtTimeHM(data.ts[2]));
  assert.equal(ctx.getEl('rp-mon-net-axis-end').textContent, ctx.mod.fmtTimeHM(data.ts[4]));
});

test('#3 悬停吸附:准星 / 高亮点 / 浮层按最近采样点刷新(CPU、内存已用可用、网络双系列)', async () => {
  const ctx = await createMonitorModule();
  const { mod, getEl } = ctx;
  const data = seedChartHost(ctx, { n: 3 });
  mod.renderMonitorDrawer();

  // clientX=140 → u=(140-100)/80=0.5 → svgX=130 ≈ 中间那一帧(铺满窗口)
  const cpuWrap = getEl('rp-mon-cpu-wrap');
  cpuWrap.listeners.get('pointermove')({ clientX: 140 });
  flushFrames();
  assert.equal(cpuWrap.dataset.hover, 'true');
  assert.equal(getEl('rp-mon-cpu-hdot').dataset.visible, 'true');
  const midRes = mod.buildTimeAlignedSeries(mod.hostHistoryFor('sess-1'), '1h', 'cpu', CHART_W, CHART_H, CHART_PAD_X, 6, 100, BASE);
  const midLeft = `${((midRes.pts[1].x / CHART_W) * 100).toFixed(3)}%`;
  assert.equal(getEl('rp-mon-cpu-cross').style.left, midLeft, '准星落在中间那一帧的 x 上');
  const cpuTt = getEl('rp-mon-cpu-tt');
  assert.equal(cpuTt.getAttribute('aria-hidden'), 'false');
  assert.ok(cpuTt.innerHTML.includes(mod.fmtTimeHMS(data.ts[1])), '浮层显示该采样点的时间');
  assert.ok(cpuTt.innerHTML.includes('20.0%'), '浮层显示该采样点的值');

  // 内存:指针推到右端 → 吸附到最后一帧 60.0% → 已用 8.2GB / 可用 7.8GB
  getEl('rp-mon-mem-wrap').listeners.get('pointermove')({ clientX: 178 });
  flushFrames();
  const memHtml = getEl('rp-mon-mem-tt').innerHTML;
  assert.ok(memHtml.includes('60.0%'));
  assert.ok(memHtml.includes('已用 8.2GB'), '浮层给出当帧已用内存');
  assert.ok(memHtml.includes('可用 7.8GB'), '浮层给出当帧可用内存');

  // 网络:↓ 蓝点 + ↑ 紫点同时高亮,浮层两行速率
  getEl('rp-mon-net-wrap').listeners.get('pointermove')({ clientX: 140 });
  flushFrames();
  assert.equal(getEl('rp-mon-net-hdot-rx').dataset.visible, 'true');
  assert.equal(getEl('rp-mon-net-hdot-tx').dataset.visible, 'true');
  const netHtml = getEl('rp-mon-net-tt').innerHTML;
  assert.ok(netHtml.includes('↓') && netHtml.includes('↑'));
  assert.ok(netHtml.includes('20KB/s'), '浮层下行 = 20*1024');
  assert.ok(netHtml.includes('4KB/s'), '浮层上行 = 4*1024');

  // 指针移出:浮层与高亮点立刻收起
  cpuWrap.listeners.get('pointerleave')();
  assert.equal(cpuWrap.dataset.hover, 'false');
  assert.equal(getEl('rp-mon-cpu-hdot').dataset.visible, 'false');
  assert.equal(getEl('rp-mon-cpu-tt').getAttribute('aria-hidden'), 'true');
});

test('#3 3s 新采样到达时悬停保活:同一同步栈内重算吸附点,不经过隐藏/重显', async () => {
  const ctx = await createMonitorModule();
  const { mod, state, getEl } = ctx;
  seedChartHost(ctx, { n: 3 });
  mod.renderMonitorDrawer();

  const wrap = getEl('rp-mon-cpu-wrap');
  let falseWrites = 0;
  const rawDataset = wrap.dataset;
  wrap.dataset = new Proxy(rawDataset, {
    set(t, k, v) { if (k === 'hover' && v === 'false') falseWrites += 1; t[k] = v; return true; },
    get(t, k) { return t[k]; },
  });

  wrap.listeners.get('pointermove')({ clientX: 140 });
  flushFrames();
  assert.equal(wrap.dataset.hover, 'true');
  const beforeHtml = getEl('rp-mon-cpu-tt').innerHTML;
  assert.ok(beforeHtml.includes('20.0%'));

  // 3s 后新采样到达:曲线右端多一帧,指针没动
  falseWrites = 0;
  mod.recordSessionMetrics('sess-1', {
    cpuPct: 40, memPct: 70, rxBps: 40 * 1024, txBps: 6 * 1024, memUsedMB: 8600, memTotalMB: 16384, ts: BASE,
  });
  state.metrics.set('sess-1', {
    supported: true, cpuPct: 40, memPct: 70, memUsedMB: 8600, memTotalMB: 16384,
    diskPct: 50, diskUsedGB: 50, diskTotalGB: 100, rxBps: 40 * 1024, txBps: 6 * 1024, latencyMs: 20,
  });
  mod.renderMonitorDrawer();

  assert.equal(falseWrites, 0, '保活刷新不得写 data-hover=false(隐藏/重显周期会造成闪烁与断连)');
  assert.equal(wrap.dataset.hover, 'true', '悬停必须跨采样持续');
  assert.ok(getEl('rp-mon-cpu-tt').innerHTML.includes('20.0%'), '指针没动,吸附点不变');

  // 指针推到右端才能读到刚进来的那一帧
  wrap.listeners.get('pointermove')({ clientX: 180 });
  flushFrames();
  assert.ok(getEl('rp-mon-cpu-tt').innerHTML.includes('40.0%'), '新帧可被吸附');
});

test('#3 切主机 / 主机断连时清空悬停浮层', async () => {
  const ctx = await createMonitorModule();
  const { mod, state, getEl } = ctx;
  seedChartHost(ctx, { n: 3, sessionId: 'sess-1', hostId: 'h-1' });
  seedChartHost(ctx, { n: 3, sessionId: 'sess-2', hostId: 'h-2' });
  state.monitorView = 'l2';
  state.monitorHostKey = 'h-1';
  mod.renderMonitorDrawer();

  getEl('rp-mon-cpu-wrap').listeners.get('pointermove')({ clientX: 178 });
  flushFrames();
  assert.equal(getEl('rp-mon-cpu-wrap').dataset.hover, 'true');

  mod.openMonitorHost('h-2');
  assert.equal(getEl('rp-mon-cpu-wrap').dataset.hover, 'false', '换主机后悬停浮层必须收起');
  assert.equal(getEl('rp-mon-cpu-hdot').dataset.visible, 'false');

  getEl('rp-mon-cpu-wrap').listeners.get('pointermove')({ clientX: 178 });
  flushFrames();
  assert.equal(getEl('rp-mon-cpu-wrap').dataset.hover, 'true');
  state.sessions.get('sess-2').status = 'disconnected';
  mod.renderMonitorDrawer();
  assert.equal(getEl('rp-mon-cpu-wrap').dataset.hover, 'false', '断连后悬停浮层必须收起');
  assert.equal(getEl('rp-mon-cpu-hdot').dataset.visible, 'false');
  assert.equal(getEl('rp-mon-cpu-tt').getAttribute('aria-hidden'), 'true');
});

test('#3 旧数据(无 ts / 无 memUsedMB)安全降级:不伪造时间也不伪造 GB', async () => {
  // 1) 旧 Array 队列只有 CPU 值:没有 ts 就没有时间轴,也不伪造钟点
  const legacyCtx = await createMonitorModule();
  seedChartHost(legacyCtx, { n: 3, legacy: true });
  legacyCtx.mod.renderMonitorDrawer();
  assert.equal(legacyCtx.getEl('rp-mon-cpu-axis').dataset.axis, 'empty', '旧队列没有 ts 就不显示时间轴');
  assert.equal(legacyCtx.getEl('rp-mon-cpu-axis-end').textContent, '');
  legacyCtx.getEl('rp-mon-cpu-wrap').listeners.get('pointermove')({ clientX: 140 });
  flushFrames();
  const legacyHtml = legacyCtx.getEl('rp-mon-cpu-tt').innerHTML;
  assert.ok(legacyHtml.includes('20.0%'), '值仍可读');
  assert.ok(!legacyHtml.includes('rp-mon-tt-time'), '无 ts 时不得凭空造时间行');

  // 2) 有 ts 但没有当帧 memUsedMB / memTotalMB:内存浮层只给占用率
  const noMemCtx = await createMonitorModule();
  seedChartHost(noMemCtx, { n: 3, withMemDetail: false });
  noMemCtx.mod.renderMonitorDrawer();
  assert.equal(noMemCtx.getEl('rp-mon-mem-axis').dataset.axis, 'three', '有 ts 时时间轴照常');
  noMemCtx.getEl('rp-mon-mem-wrap').listeners.get('pointermove')({ clientX: 140 });
  flushFrames();
  const noMemHtml = noMemCtx.getEl('rp-mon-mem-tt').innerHTML;
  assert.ok(noMemHtml.includes('50.0%'));
  assert.ok(!noMemHtml.includes('已用'), '缺当帧已用内存时降级,绝不拿比例伪造 GB');
});

test('#3 旧 Array 队列升级后各图按自己的点数对齐 ts / memUsedMB(不错位)', async () => {
  const ctx = await createMonitorModule();
  const { mod, state, getEl } = ctx;
  const now = BASE;
  state.sessions.set('sess-1', { sessionId: 'sess-1', status: 'connected', host: hostOf('h-l', 'legacy-01', '10.0.1.51') });
  // 旧格式只存 CPU:升级后 cpu 保留旧 2 帧,mem / net 只有新采的那 1 帧
  state.metricHistory.set(mod.historyKeyOf('sess-1'), [10, 20]);
  mod.recordSessionMetrics('sess-1', {
    cpuPct: 30, memPct: 55, rxBps: 20480, txBps: 4096, memUsedMB: 8960, memTotalMB: 16384, ts: now,
  });
  state.metrics.set('sess-1', {
    supported: true, cpuPct: 30, memPct: 55, memUsedMB: 8960, memTotalMB: 16384,
    diskPct: 50, diskUsedGB: 50, diskTotalGB: 100, rxBps: 20480, txBps: 4096, latencyMs: 20,
  });
  mod.renderMonitorDrawer();

  const hist = state.metricHistory.get(mod.historyKeyOf('sess-1'));
  assert.deepEqual([...hist.raw3s.cpu], [10, 20, 30], 'cpu 保留旧 2 帧 + 新 1 帧');
  assert.deepEqual([...hist.raw3s.mem], [null, null, 55], 'mem 旧帧补 null(缺帧不是 0)');
  assert.deepEqual([...hist.raw3s.ts], [null, null, now], 'ts 按 cpu 长度补 null 对齐');

  // 没有 ts 的旧帧无法定位到时间轴:只有本帧参与绘图,刻度必须配本帧
  assert.equal(getEl('rp-mon-mem-axis').dataset.axis, 'single', 'mem 只有 1 个可定位点 → single');
  assert.equal(getEl('rp-mon-mem-axis-end').textContent, mod.fmtTimeHMS(now), 'mem 右端是本帧时间');
  assert.equal(getEl('rp-mon-net-axis').dataset.axis, 'single', 'net 只有 1 个可定位点 → single');

  getEl('rp-mon-mem-wrap').listeners.get('pointermove')({ clientX: 180 });
  flushFrames();
  const memHtml = getEl('rp-mon-mem-tt').innerHTML;
  assert.ok(memHtml.includes(mod.fmtTimeHMS(now)), 'mem 浮层显示本帧时间');
  assert.ok(memHtml.includes('55.0%'));
  assert.ok(memHtml.includes('已用 8.8GB'), 'mem 浮层按本帧 memUsedMB 换算已用');
  assert.ok(memHtml.includes('可用 7.3GB'), 'mem 浮层按本帧总量换算可用');

  getEl('rp-mon-net-wrap').listeners.get('pointermove')({ clientX: 180 });
  flushFrames();
  const netHtml = getEl('rp-mon-net-tt').innerHTML;
  assert.ok(netHtml.includes(mod.fmtTimeHMS(now)), 'net 浮层显示本帧时间');
  assert.ok(netHtml.includes('20KB/s') && netHtml.includes('4KB/s'));
});

test('#3 单侧网络历史:可悬停,缺的一侧高亮点收起并显示「–」', async () => {
  // 1) 只有 ↑ 历史
  let ctx = await createMonitorModule();
  let { mod, state, getEl } = ctx;
  const tss = spanTs(3);
  state.sessions.set('sess-1', { sessionId: 'sess-1', status: 'connected', host: hostOf('h-n', 'net-01', '10.0.1.61') });
  state.metricHistory.set(mod.historyKeyOf('sess-1'), hostHist(
    [10, 20, 30], [40, 45, 50], [], [1024, 2048, 3072], tss,
  ));
  state.metrics.set('sess-1', {
    supported: true, cpuPct: 30, memPct: 50, memUsedMB: null, memTotalMB: null,
    diskPct: 50, diskUsedGB: 50, diskTotalGB: 100, rxBps: 0, txBps: 3072, latencyMs: 20,
  });
  mod.renderMonitorDrawer();

  assert.equal(getEl('rp-mon-net-axis').dataset.axis, 'three', '↑ 侧 3 帧 → 起/中/终');
  assert.equal(getEl('rp-mon-net-axis-end').textContent, mod.fmtTimeHM(tss[2]));

  const netWrap = getEl('rp-mon-net-wrap');
  netWrap.listeners.get('pointermove')({ clientX: 140 });
  flushFrames();
  const netHtml = getEl('rp-mon-net-tt').innerHTML;
  assert.ok(netHtml.includes(mod.fmtTimeHMS(tss[1])), '吸附到第 2 帧的时间');
  assert.ok(netHtml.includes('2KB/s'), '↑ 读到 tx[1]=2048');
  assert.ok(netHtml.includes('–'), '↓ 侧整段没历史 → 显示「–」,不伪造 0 B/s');
  assert.equal(getEl('rp-mon-net-hdot-tx').dataset.visible, 'true');
  assert.equal(getEl('rp-mon-net-hdot-rx').dataset.visible, 'false', '↓ 没有真实数据 → 不画高亮点');

  // 2) 换成只有 ↓ 历史:上一次的 ↑ 高亮点必须被显式收起
  ctx = await createMonitorModule();
  mod = ctx.mod; state = ctx.state; getEl = ctx.getEl;
  state.sessions.set('sess-1', { sessionId: 'sess-1', status: 'connected', host: hostOf('h-n', 'net-01', '10.0.1.61') });
  state.metricHistory.set(mod.historyKeyOf('sess-1'), hostHist(
    [10, 20, 30], [40, 45, 50], [1024, 2048, 3072], [], tss,
  ));
  state.metrics.set('sess-1', {
    supported: true, cpuPct: 30, memPct: 50, memUsedMB: null, memTotalMB: null,
    diskPct: 50, diskUsedGB: 50, diskTotalGB: 100, rxBps: 3072, txBps: 0, latencyMs: 20,
  });
  ctx.mod.renderMonitorDrawer();
  ctx.getEl('rp-mon-net-wrap').listeners.get('pointermove')({ clientX: 140 });
  flushFrames();
  assert.equal(ctx.getEl('rp-mon-net-hdot-tx').dataset.visible, 'false', '没有 ↑ 点就不得留 visible=true');
  assert.ok(ctx.getEl('rp-mon-net-tt').innerHTML.includes('2KB/s'), '↓ 值照常可读');
});

test('#3 容器不可见 / 数据清空时彻底清掉悬停态,新采样不会把它复活', async () => {
  const ctx = await createMonitorModule();
  const { mod, state, getEl } = ctx;
  seedChartHost(ctx, { n: 3 });
  mod.renderMonitorDrawer();

  const cpuWrap = getEl('rp-mon-cpu-wrap');
  cpuWrap.listeners.get('pointermove')({ clientX: 140 });
  flushFrames();
  assert.equal(cpuWrap.dataset.hover, 'true');

  // 面板收起 / 切到 AI 页签:图区宽度量到 0,浏览器不派发 pointerleave
  cpuWrap.getBoundingClientRect = () => ({ left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 });
  let hoverTrueWrites = 0;
  const rawDataset = cpuWrap.dataset;
  cpuWrap.dataset = new Proxy(rawDataset, {
    set(t, k, v) { if (k === 'hover' && v === 'true') hoverTrueWrites += 1; t[k] = v; return true; },
    get(t, k) { return t[k]; },
  });
  mod.recordSessionMetrics('sess-1', {
    cpuPct: 40, memPct: 70, rxBps: 40 * 1024, txBps: 6 * 1024, memUsedMB: 8600, memTotalMB: 16384, ts: BASE,
  });
  state.metrics.set('sess-1', {
    supported: true, cpuPct: 40, memPct: 70, memUsedMB: 8600, memTotalMB: 16384,
    diskPct: 50, diskUsedGB: 50, diskTotalGB: 100, rxBps: 40 * 1024, txBps: 6 * 1024, latencyMs: 20,
  });
  mod.renderMonitorDrawer();

  assert.equal(hoverTrueWrites, 0, '容器不可见时绝不许写 data-hover="true"(幽灵浮层)');
  assert.equal(cpuWrap.dataset.hover, 'false');
  assert.equal(getEl('rp-mon-cpu-hdot').dataset.visible, 'false');
  assert.equal(getEl('rp-mon-cpu-tt').getAttribute('aria-hidden'), 'true');

  // 恢复尺寸后也不会凭空的 clientX 自己复活(悬停态已被删除,必须重新 pointermove)
  cpuWrap.getBoundingClientRect = () => ({ left: 100, top: 200, width: 80, height: 24, right: 180, bottom: 224 });
  mod.renderMonitorDrawer();
  assert.equal(cpuWrap.dataset.hover, 'false', '恢复尺寸后不得凭空复活悬停');

  // 数据清空(主机断连/历史被清)同样要删掉悬停态:再来新采样也不复活
  cpuWrap.listeners.get('pointermove')({ clientX: 140 });
  flushFrames();
  assert.equal(cpuWrap.dataset.hover, 'true');
  state.metricHistory.set(mod.historyKeyOf('sess-1'), hostHist([], [], [], [], []));
  state.metrics.set('sess-1', {
    supported: true, cpuPct: null, memPct: null, memUsedMB: null, memTotalMB: null,
    diskPct: 50, diskUsedGB: 50, diskTotalGB: 100, rxBps: null, txBps: null, latencyMs: 20,
  });
  mod.renderMonitorDrawer();
  assert.equal(cpuWrap.dataset.hover, 'false', '数据清空后悬停浮层必须收起');

  mod.recordSessionMetrics('sess-1', { cpuPct: 20, memPct: 30, rxBps: 1024, txBps: 512, memUsedMB: 100, memTotalMB: 1000, ts: BASE });
  state.metrics.set('sess-1', {
    supported: true, cpuPct: 20, memPct: 30, memUsedMB: 100, memTotalMB: 1000,
    diskPct: 50, diskUsedGB: 50, diskTotalGB: 100, rxBps: 1024, txBps: 512, latencyMs: 20,
  });
  mod.renderMonitorDrawer();
  assert.equal(cpuWrap.dataset.hover, 'false', '新采样不得让已失效的悬停态自动复活');
});

test('#3 隐藏态浮层归位到图区左上角(不再撑宽卡组)', async () => {
  const ctx = await createMonitorModule();
  const { mod, getEl } = ctx;
  seedChartHost(ctx, { n: 3 });
  mod.renderMonitorDrawer();
  const tt = getEl('rp-mon-cpu-tt');
  tt.offsetWidth = 120; tt.offsetHeight = 40;
  getEl('rp-mon-cpu-wrap').listeners.get('pointermove')({ clientX: 178 });
  flushFrames();
  assert.notEqual(tt.style.left, '0px', '悬停时浮层有真实定位');

  getEl('rp-mon-cpu-wrap').listeners.get('pointerleave')();
  assert.equal(tt.style.left, '0px', '收起时 left 必须归位(否则变窄后 stale 盒撑宽卡组)');
  assert.equal(tt.style.top, '0px', '收起时 top 必须归位');
  assert.equal(tt.getAttribute('aria-hidden'), 'true');
});

test('#3 L1 卡片:CPU / 内存双列波形 + 网络双线 + 共用时间轴 + 磁盘预警条', async () => {
  const ctx = await createMonitorModule();
  const { mod, getEl } = ctx;
  // 只有 1 台主机时 resolveMonitorView 强制直落 L2,所以 L1 总览必须 >=2 台
  seedChartHost(ctx, { n: 3, sessionId: 'sess-1', hostId: 'h-c1' });
  seedChartHost(ctx, { n: 3, sessionId: 'sess-2', hostId: 'h-c2' });
  ctx.state.monitorView = 'l1';
  mod.renderMonitorDrawer();
  const html = getEl('rp-mon-grid').innerHTML;

  assert.equal((html.match(/mon-wave-grid/g) || []).length, 2, '每台主机一块 CPU / 内存双列波形槽');
  assert.equal((html.match(/mon-mini-chart-wrap/g) || []).length, 6, '每台主机 CPU / 内存 / 网络 三张波形');
  assert.ok(html.includes('mon-mini-line is-cpu') && html.includes('mon-mini-line is-mem'), '两条面积曲线');
  assert.ok(html.includes('mon-mini-line is-rx') && html.includes('mon-mini-line is-tx'), '网络收发双线');
  assert.ok(html.includes('mon-card-axis'), '三张图共用一条时间轴');
  assert.ok(html.includes('mon-r4-disk'), '磁盘紧凑预警条');
  assert.ok(html.includes('mon-mini-crosshair') && html.includes('mon-mini-tt'), 'HTML 叠加层悬停件');

  // 空态:端点圆 visibility=hidden 且 cx=-10(与 L2 同一契约)
  ctx.state.metricHistory.set(mod.historyKeyOf('sess-1'), hostHist([], [], [], [], []));
  ctx.state.metricHistory.set(mod.historyKeyOf('sess-2'), hostHist([], [], [], [], []));
  mod.renderMonitorDrawer();
  const empty = getEl('rp-mon-grid').innerHTML;
  assert.ok(empty.includes('mon-empty-rail'), '无数据时留虚线底轨');
  assert.ok(!empty.includes('visibility="visible"'), '0 点不得有可见端点圆');
});

/* ---------------- R1 打回项回归(#3) ---------------- */

// L1 悬停走 #rp-mon-grid 事件委托,wrap 是真实 DOM 里的 .mon-mini-chart-wrap;
// 单测没有真实 DOM,用一个只实现被用到接口的替身驱动同一条代码路径。
function fakeL1Wrap(chartId, { width = 120, height = 24 } = {}) {
  const part = () => ({
    style: {}, dataset: {}, textContent: '', offsetWidth: 40, offsetHeight: 18, attrs: new Map(),
    setAttribute(k, v) { this.attrs.set(k, String(v)); },
    getAttribute(k) { return this.attrs.get(k) ?? ''; },
  });
  const parts = { cross: part(), dot: part(), dotTx: part(), tt: part() };
  return {
    parts,
    dataset: { chartId, hasData: 'true' },
    getBoundingClientRect: () => ({ left: 0, top: 0, width, height }),
    querySelector: (sel) => ({
      '.mon-mini-crosshair': parts.cross,
      '[data-role="hdot-main"]': parts.dot,
      '[data-role="hdot-tx"]': parts.dotTx,
      '.mon-mini-tt': parts.tt,
    }[sel] || null),
    querySelectorAll: () => [],
    contains: () => false,
  };
}

test('#3 R1 L1 波形区可点进 L2:每张迷你图都带 open-l2 委托与自己主机的 hostKey', async () => {
  const ctx = await createMonitorModule();
  const { mod, getEl } = ctx;
  seedChartHost(ctx, { n: 3, sessionId: 'sess-1', hostId: 'h-c1' });
  seedChartHost(ctx, { n: 3, sessionId: 'sess-2', hostId: 'h-c2' });
  ctx.state.monitorView = 'l1';
  mod.renderMonitorDrawer();
  const html = getEl('rp-mon-grid').innerHTML;

  // .mon-mini-card 设了 pointer-events:auto 会压住整卡热区 .mon-host-hit,
  // 所以它自己必须带上与热区同一动作的委托属性,否则点击波形区进不了 L2。
  const cards = html.match(/<div class="mon-mini-card[^"]*" data-l1-chart="[^"]+" data-mon="open-l2" data-host="[^"]+">/g) || [];
  assert.equal(cards.length, 6, '6 张迷你图(2 主机 × CPU/内存/网络)全部可点');
  assert.ok(cards.every((c) => /data-host="h-c[12]"/.test(c)), '每张图带自己主机的 hostKey,不串台');
  // 整卡热区按钮仍在(键盘/读屏入口),且是兄弟节点
  assert.equal((html.match(/class="mon-host-hit" data-mon="open-l2"/g) || []).length, 2);
});

test('#3 R1 稀疏左空区不吸附:超出 [firstX-tol, lastX+tol] 收起准星/圆点/浮层', async () => {
  const ctx = await createMonitorModule();
  const { mod, getEl } = ctx;
  // 纯判定:端点外 6px 容差
  assert.equal(mod.hoverHitSpan(200, 252, 100), false, '左空区不吸附');
  assert.equal(mod.hoverHitSpan(200, 252, 195), true, 'firstX-6 之内仍吸附');
  assert.equal(mod.hoverHitSpan(200, 252, 258), true, 'lastX+6 之内仍吸附');
  assert.equal(mod.hoverHitSpan(200, 252, NaN), false, '没有几何信息就不吸附');

  // L2:3 点只占 6s(1h 窗口右端),左半段是虚线空区
  seedChartHost(ctx, { n: 3, win: 6000 });
  mod.renderMonitorDrawer();
  const wrap = getEl('rp-mon-cpu-wrap');
  wrap.listeners.get('pointermove')({ clientX: 110 });
  flushFrames();
  assert.equal(wrap.dataset.hover, 'false', '划过左侧空区不得吸到右端首点');
  assert.equal(getEl('rp-mon-cpu-hdot').dataset.visible, 'false');
  assert.equal(getEl('rp-mon-cpu-tt').getAttribute('aria-hidden'), 'true');
  wrap.listeners.get('pointermove')({ clientX: 178 });
  flushFrames();
  assert.equal(wrap.dataset.hover, 'true', '回到真实曲线跨度内恢复吸附');

  // L1:同一份 6s 稀疏数据,走 #rp-mon-grid 委托
  const ctx2 = await createMonitorModule();
  seedChartHost(ctx2, { n: 3, sessionId: 'sess-1', hostId: 'h-c1', win: 6000 });
  seedChartHost(ctx2, { n: 3, sessionId: 'sess-2', hostId: 'h-c2', win: 6000 });
  ctx2.state.monitorView = 'l1';
  ctx2.mod.renderMonitorDrawer();
  const grid = ctx2.getEl('rp-mon-grid');
  const fw = fakeL1Wrap(`${ctx2.mod.historyKeyOf('sess-1')}:cpu`);
  const move = (clientX) => {
    grid.listeners.get('pointermove')({
      clientX,
      target: { closest: (sel) => (sel === '.mon-mini-chart-wrap' ? fw : null) },
    });
    flushFrames();
  };
  move(1);
  assert.equal(fw.dataset.hover, 'false', 'L1 划过左侧虚线底轨必须收起浮层');
  assert.equal(fw.parts.tt.getAttribute('aria-hidden'), 'true');
  move(119);
  assert.equal(fw.dataset.hover, 'true', 'L1 在真实曲线跨度内正常吸附');
  assert.equal(fw.parts.dot.dataset.visible, 'true');
});

test('#3 R1 L1 轴标 / 窗口说明只认窗口内时间戳(全过期 → 等待采样…)', async () => {
  const ctx = await createMonitorModule();
  const { mod, state, getEl } = ctx;
  seedChartHost(ctx, { n: 2, sessionId: 'sess-1', hostId: 'h-c1' });
  seedChartHost(ctx, { n: 2, sessionId: 'sess-2', hostId: 'h-c2' });
  state.monitorView = 'l1';
  // 环形桶容量按桶宽留点,可能比窗口更长:窗口外的旧点不得参与轴标/稀疏判定
  const stale = BASE - WIN_1H - 120000;
  const staleHist = () => hostHist([10, 20], [40, 50], [1024, 2048], [512, 512], [stale, stale + 3000], { memUsedMB: [8000, 8100], memTotalMB: 16384 });
  state.metricHistory.set(mod.historyKeyOf('sess-1'), staleHist());
  state.metricHistory.set(mod.historyKeyOf('sess-2'), staleHist());
  mod.renderMonitorDrawer();
  const html = getEl('rp-mon-grid').innerHTML;

  assert.ok(html.includes('等待采样…'), '窗口内 0 点:轴标如实等待,不拿超窗旧点顶替');
  assert.ok(!html.includes(mod.fmtTimeHM(stale)), '超窗旧时刻不得出现在轴标上');
  assert.ok(getEl('rp-mon-l1-window-meta').textContent.includes('等待采样…'), '窗口说明与轴标同口径');
});

test('#3 R1 L2 范围条:空态隐藏,进 L2 恢复并给出粒度/跨度文案', async () => {
  const ctx = await createMonitorModule();
  const { mod, state, getEl } = ctx;
  // 0 主机空态:没有可切范围的对象,范围条必须收起
  state.sessions.clear();
  mod.renderMonitorDrawer();
  assert.equal(getEl('rp-mon-l2-range-bar').classList.contains('hidden'), true, '空态泄露范围条就是一行死控件');

  // 有主机 → 进 L2 恢复
  seedChartHost(ctx, { n: 5 });
  mod.renderMonitorDrawer();
  assert.equal(getEl('rp-mon-l2-range-bar').classList.contains('hidden'), false);
  assert.ok(getEl('rp-mon-l2-window-meta').textContent.includes('3s 采样'), 'L2 范围条要写采样粒度');
  assert.ok(getEl('rp-mon-l2-window-meta').textContent.includes('实时窗口'), '采满 1h 窗口');

  // 冷启动自适应 → 文案给出实际已采进度与目标档位
  const ctx2 = await createMonitorModule();
  seedChartHost(ctx2, { n: 3, win: 6000 });
  ctx2.mod.renderMonitorDrawer();
  assert.ok(ctx2.getEl('rp-mon-l2-window-meta').textContent.includes('已采 3s/1h'));
});

test('#3 R1 L1 Row4:磁盘 / + 百分比(预警变色) + host:port 合成一行', async () => {
  const ctx = await createMonitorModule();
  const { mod, state, getEl } = ctx;
  seedChartHost(ctx, { n: 3, sessionId: 'sess-1', hostId: 'h-c1' });
  seedChartHost(ctx, { n: 3, sessionId: 'sess-2', hostId: 'h-c2' });
  state.metrics.get('sess-1').diskPct = 95;
  state.metrics.get('sess-2').diskPct = 74;
  state.monitorView = 'l1';
  mod.renderMonitorDrawer();
  const html = getEl('rp-mon-grid').innerHTML;

  assert.ok(!/class="mon-r4"/.test(html), '不再有独立的 Row4 主机元数据行(不额外增高 ~21px)');
  assert.equal((html.match(/mon-r4-disk-top/g) || []).length, 2, '每张卡一条磁盘顶行');
  assert.equal((html.match(/mon-disk-pair/g) || []).length, 2);
  assert.ok(/mon-disk-pct hot">95\.0%/.test(html), '≥90% 走 hot 预警色');
  assert.ok(/mon-disk-pct warn">74\.0%/.test(html), '≥70% 走 warn 预警色');
  // 磁盘读数与 host:port / N 会话同处顶行(磁盘对在前,地址在后)
  assert.ok(/mon-disk-pair[\s\S]{0,240}mon-addr-meta/.test(html));
});

test('#3 R2 .mon-addr-meta 排版走 mono/2xs/muted(与原型 index.html:641-644 同等层级)', async () => {
  const css = await readAllCss(new URL('../src/style.css', import.meta.url));
  const at = css.indexOf('.mon-addr-meta {');
  assert.ok(at >= 0, 'style.css 里找不到 .mon-addr-meta 规则');
  const block = css.slice(at, css.indexOf('}', at) + 1);
  assert.ok(block.includes('font-family: var(--font-mono)'), 'host:port 用等宽字体');
  assert.ok(block.includes('font-size: var(--fs-2xs)'), 'host:port 用 2xs 字号(不压过磁盘读数与卡标题)');
  assert.ok(block.includes('font-variant-numeric: tabular-nums'), '等宽数字不抖动');
  assert.ok(block.includes('color: var(--muted)'), '地址弱于主文本,不抢视觉层级');
  assert.ok(/max-width:\s*48%/.test(block), '与原型一致 max-width 48%');
});

test('renderMonitorBar/抽屉在 metrics 已删而 history 仍在(重连窗口)时不解引用 null', async () => {
  const ctx = await createMonitorModule();
  const { mod, state, getEl } = ctx;
  // 重连/断线窗口的真实形态:history 保留用于画曲线,metrics 已被 entry.js 删除。
  // 旧实现在 renderTrendCharts 里直接读 m.memUsedMB → TypeError 打断整张监控抽屉渲染。
  seedChartHost(ctx, { n: 3 });
  state.metrics.delete('sess-1');
  assert.equal(state.metricHistory.size, 1, 'history 仍在');

  assert.doesNotThrow(() => mod.renderMonitorBar());
  assert.equal(getEl('rp-mon-mem-avail').textContent, '–', '无当前采样时内存可用量降级为 –');
  assert.equal(getEl('rp-mon-mem-max').textContent !== '', true, '历史点仍要画出内存峰值');
  assert.equal(getEl('rp-mon-state-pill').dataset.state, 'connected');
});

// ---------------------------------------------------------------- Batch 0B 性能止血回归

test('AC3 抽屉隐藏/切 AI 页时 renderMonitorBar 不重建抽屉 DOM,底栏遥测照常实时;切回监控页立即补刷', async () => {
  const ctx = await createMonitorModule();
  const { mod, state, getEl } = ctx;
  // 两台主机 → L1 总览(网格 innerHTML 重写次数可观测)
  seedChartHost(ctx, { n: 3, sessionId: 'sess-1', hostId: 'h-a' });
  seedChartHost(ctx, { n: 3, sessionId: 'sess-2', hostId: 'h-b' });
  state.monitorView = 'l1';
  const panel = getEl('ai-panel');
  const grid = getEl('rp-mon-grid');

  mod.renderMonitorBar();
  const writes0 = grid._htmlWrites;
  assert.ok(writes0 > 0, '监控页打开时正常渲染 L1 网格');

  // 1) 右侧面板关闭:新采样仍刷新底栏遥测条,但不重建抽屉 DOM/SVG
  panel.classList.add('hidden');
  const m1 = state.metrics.get('sess-1');
  state.metrics.set('sess-1', { ...m1, cpuPct: 77, latencyMs: 33, ts: BASE + 3000 });
  clock.now = BASE + 3000;
  mod.renderMonitorBar();
  assert.ok(getEl('mon-cpu').textContent.startsWith('77'), '面板收起时底栏遥测仍实时更新');
  assert.equal(grid._htmlWrites, writes0, '抽屉关闭时 renderMonitorBar 不得重建抽屉 DOM');

  // 2) 面板打开但停在 AI 页签:同样跳过抽屉重建
  panel.classList.remove('hidden');
  panel.dataset.tab = 'ai';
  const m2 = state.metrics.get('sess-1');
  state.metrics.set('sess-1', { ...m2, cpuPct: 88, ts: BASE + 6000 });
  clock.now = BASE + 6000;
  mod.renderMonitorBar();
  assert.ok(getEl('mon-cpu').textContent.startsWith('88'), 'AI 页签时底栏遥测仍实时更新');
  assert.equal(grid._htmlWrites, writes0, 'AI 页签时 renderMonitorBar 不得重建监控抽屉');

  // 3) 切回监控页签:right-panel.js onShown 会立即调用 renderMonitorDrawer → 立即补刷一次
  panel.dataset.tab = 'monitor';
  mod.renderMonitorDrawer();
  assert.ok(grid._htmlWrites > writes0, '切回监控页立即完整刷新');

  // 4) 监控页可见后的后续采样立即可见(不被门控吞掉)
  const writes1 = grid._htmlWrites;
  const m3 = state.metrics.get('sess-1');
  state.metrics.set('sess-1', { ...m3, cpuPct: 91, ts: BASE + 9000 });
  clock.now = BASE + 9000;
  mod.renderMonitorBar();
  assert.ok(grid._htmlWrites > writes1, '监控页可见时更新继续即时生效');
});

test('AC3 L2 单机抽屉:隐藏态跳过 DOM 重建,切回监控页立即补刷最新值', async () => {
  const ctx = await createMonitorModule();
  const { mod, state, getEl } = ctx;
  seedChartHost(ctx, { n: 3 });
  mod.renderMonitorDrawer();
  const panel = getEl('ai-panel');
  const cpuVal = getEl('rp-mon-cpu-val');
  const stale = cpuVal.textContent;
  assert.ok(stale.includes('30'), 'L2 初始显示最新采样 30%');

  panel.classList.add('hidden');
  const m = state.metrics.get('sess-1');
  state.metrics.set('sess-1', { ...m, cpuPct: 55, ts: BASE + 3000 });
  clock.now = BASE + 3000;
  mod.renderMonitorBar();
  assert.ok(getEl('mon-cpu').textContent.startsWith('55'), '底栏仍实时更新');
  assert.equal(cpuVal.textContent, stale, '抽屉隐藏时不重建 L2 DOM');

  panel.classList.remove('hidden');
  mod.renderMonitorDrawer();
  assert.ok(cpuVal.textContent.includes('55'), '切回监控页立即补刷为最新值');
});

test('AC4 buildSmoothPath 保极值分桶降采样:1,440 点迷你图 ≤120 段且峰值/首尾不丢', async () => {
  const { mod } = await createMonitorModule();
  const n = 1440;
  const W = 120; const H = 24; const padX = 2; const padY = 3;
  const ts = spanTs(n, { win: WIN_12H });
  const cpu = Array.from({ length: n }, (_, i) => 30 + (i % 17));
  const spikeIdx = 777;
  cpu[spikeIdx] = 100;
  const hist = {
    memTotalMB: null,
    raw3s: mod.emptyMetricSeries(),
    bucket30s: {
      cpu,
      mem: cpu.map(() => 40),
      rx: cpu.map(() => 1024),
      tx: cpu.map(() => 512),
      ts,
      memUsedMB: cpu.map(() => 8192),
    },
    bucket5m: mod.emptyMetricSeries(),
  };
  const series = mod.buildTimeAlignedSeries(hist, '12h', 'cpu', W, H, padX, padY, 100, BASE);
  assert.equal(series.pts.length, n, '对齐序列仍是全分辨率 1,440 点(悬停吸附用)');
  const segments = (series.dLine.match(/ C /g) || []).length;
  assert.ok(segments <= 120, `120px 迷你图贝塞尔段数 ${segments} 应收敛到 ≤ 120`);
  assert.ok(segments < (n - 1) / 8, '指令段数远低于原始 1,439 段');

  // 解析路径端点坐标:首尾、全局峰值与最大/最小 y 都必须保留
  const endpoints = [];
  const start = series.dLine.match(/^M (-?[\d.]+) (-?[\d.]+)/);
  assert.ok(start, '路径以 M 起点开始');
  endpoints.push([Number(start[1]), Number(start[2])]);
  for (const m of series.dLine.matchAll(/C [^,]+, [^,]+, (-?[\d.]+) (-?[\d.]+)/g)) {
    endpoints.push([Number(m[1]), Number(m[2])]);
  }
  assert.equal(endpoints.length, segments + 1);
  const first = series.pts[0];
  const last = series.pts[n - 1];
  const peak = series.pts[spikeIdx];
  assert.deepEqual(endpoints[0], [Number(first.x.toFixed(2)), Number(first.y.toFixed(2))], '首点保留');
  assert.deepEqual(endpoints.at(-1), [Number(last.x.toFixed(2)), Number(last.y.toFixed(2))], '尾点保留');
  assert.ok(
    endpoints.some(([x, y]) => x === Number(peak.x.toFixed(2)) && y === Number(peak.y.toFixed(2))),
    '全局峰值采样点坐标必须出现在路径端点上',
  );
  assert.equal(Math.min(...endpoints.map((p) => p[1])), Number(peak.y.toFixed(2)), '最高值(最小 y)不丢');
  const maxPtsY = Math.max(...series.pts.map((p) => p.y));
  assert.equal(Math.max(...endpoints.map((p) => p[1])), Number(maxPtsY.toFixed(2)), '最低值(最大 y)不丢');
  for (let i = 1; i < endpoints.length; i++) {
    assert.ok(endpoints[i][0] >= endpoints[i - 1][0], '降采样后 x 仍按时间单调不减');
  }
  const base = (H - padY).toFixed(2);
  assert.ok(series.dArea.endsWith(`L ${last.x.toFixed(2)} ${base} L ${first.x.toFixed(2)} ${base} Z`), '面积闭合基线正确');

  // 260px L2 详情图同样收敛到像素尺度
  const wide = mod.buildTimeAlignedSeries(hist, '12h', 'cpu', 260, 64, 8, 6, 100, BASE);
  const wideSegments = (wide.dLine.match(/ C /g) || []).length;
  assert.ok(wideSegments <= 246, `260px 详情图段数 ${wideSegments} 应收敛到像素尺度`);
  assert.ok(wideSegments < n / 5);

  // 短序列与单点保持原有行为
  const two = mod.buildSmoothPath([{ x: 2, y: 10 }, { x: 50, y: 4 }], 21);
  assert.equal((two.dLine.match(/ C /g) || []).length, 1, '2 点仍是一条贝塞尔段');
  assert.equal(mod.buildSmoothPath([{ x: 1, y: 1 }], 21).dLine, '', '单点不画假线段');
  assert.equal(mod.buildSmoothPath([], 21).dLine, '');
});

test('AC4 nearestIndexByX 二分查找与线性扫描精度一致(等距/重复 x/首尾越界)', async () => {
  const { mod } = await createMonitorModule();
  const linear = (points, target) => {
    let idx = 0; let best = Infinity;
    for (let i = 0; i < points.length; i++) {
      const x = Array.isArray(points[i]) ? points[i][0] : points[i].x;
      const d = Math.abs(x - target);
      if (d < best) { best = d; idx = i; }
    }
    return idx;
  };
  const objPts = [];
  for (let i = 0; i < 1440; i++) objPts.push({ x: 8 + i * 0.17, y: i });
  objPts.splice(400, 0, { x: objPts[399].x, y: -1 });
  objPts.splice(900, 0, { x: objPts[899].x, y: -2 });
  for (const target of [-5, 8, (objPts[0].x + objPts[1].x) / 2, objPts[399].x, objPts[401].x, 130, 252, objPts.at(-1).x + 3, 1e6]) {
    assert.equal(mod.nearestIndexByX(objPts, target), linear(objPts, target), `obj target=${target}`);
  }
  for (let k = 0; k < 300; k++) {
    const target = k % 2 ? (objPts[k].x + objPts[k + 1].x) / 2 : 8 + (k * 0.83) % 245;
    assert.equal(mod.nearestIndexByX(objPts, target), linear(objPts, target), `sweep target=${target}`);
  }
  const tuplePts = objPts.map((p, i) => [p.x, i]);
  for (const target of [8, 130, 250, objPts[399].x, objPts[399].x + 0.01, objPts.at(-1).x]) {
    assert.equal(mod.nearestIndexByX(tuplePts, target), linear(tuplePts, target), `tuple target=${target}`);
  }
  assert.equal(mod.nearestIndexByX([], 10), -1, '空序列返回 -1');
});

test('AC4 L2 悬停二分定位精度与原行为一致(1,440 点 12h 序列多位置命中线性最近点)', async () => {
  const ctx = await createMonitorModule();
  const { mod, state, getEl } = ctx;
  const n = 1440;
  const ts = spanTs(n, { win: WIN_12H });
  const cpu = Array.from({ length: n }, (_, i) => 50 + 30 * Math.sin(i / 23));
  const hist = {
    memTotalMB: 16384,
    raw3s: mod.emptyMetricSeries(),
    bucket30s: {
      cpu,
      mem: cpu.map((v) => 40 + v / 10),
      rx: cpu.map((v) => v * 1024),
      tx: cpu.map((v) => v * 512),
      ts,
      memUsedMB: cpu.map((_, i) => 8000 + i),
    },
    bucket5m: mod.emptyMetricSeries(),
  };
  state.sessions.set('sess-1', { sessionId: 'sess-1', status: 'connected', host: hostOf('h-c1', 'host-h-c1', '10.0.1.11') });
  state.metrics.set('sess-1', {
    supported: true, cpuPct: cpu[n - 1], memPct: 60, memUsedMB: 8000, memTotalMB: 16384,
    diskPct: 50, diskUsedGB: 50, diskTotalGB: 100, rxBps: 1024, txBps: 512, latencyMs: 20,
  });
  state.metricHistory.set(mod.historyKeyOf('sess-1'), hist);
  state.monitorRange = '12h';
  mod.renderMonitorDrawer();
  const ref = mod.buildTimeAlignedSeries(hist, '12h', 'cpu', 260, 64, 8, 6, 100, BASE);
  assert.equal(ref.pts.length, n);
  const lineSegs = (getEl('rp-mon-cpu-line').getAttribute('d').match(/ C /g) || []).length;
  assert.ok(lineSegs <= 246, `L2 渲染路径同样降采样(${lineSegs} 段)`);
  const wrap = getEl('rp-mon-cpu-wrap');
  const dot = getEl('rp-mon-cpu-hdot');
  const rect = wrap.getBoundingClientRect();
  const linear = (points, target) => {
    let idx = 0; let best = Infinity;
    for (let i = 0; i < points.length; i++) {
      const d = Math.abs(points[i].x - target);
      if (d < best) { best = d; idx = i; }
    }
    return idx;
  };
  for (const frac of [0.1, 0.33, 0.5, 0.77, 0.9]) {
    const clientX = rect.left + frac * rect.width;
    wrap.listeners.get('pointermove')({ target: wrap, clientX });
    flushFrames();
    const svgX = frac * 260;
    const idx = linear(ref.pts, svgX);
    assert.equal(mod.nearestIndexByX(ref.pts, svgX), idx);
    assert.equal(dot.style.left, `${((ref.pts[idx].x / 260) * 100).toFixed(3)}%`, `frac=${frac} 命中线性最近索引 ${idx}`);
    assert.equal(dot.dataset.visible, 'true');
  }
});

test('AC4 悬停 pointermove rAF 合帧:同帧多次移动只生效最后坐标,pointerleave 丢弃挂起帧', async () => {
  const ctx = await createMonitorModule();
  const { mod, getEl } = ctx;
  seedChartHost(ctx, { n: 3 });
  mod.renderMonitorDrawer();
  const wrap = getEl('rp-mon-cpu-wrap');
  const dot = getEl('rp-mon-cpu-hdot');
  const move = wrap.listeners.get('pointermove');
  assert.equal(dot.dataset.visible, 'false', '渲染后尚未悬停:高亮点隐藏');
  move({ clientX: 110 });
  move({ clientX: 160 });
  assert.equal(frameQueue.length, 1, '同帧多次 pointermove 只登记一个 rAF');
  assert.equal(dot.dataset.visible, 'false', 'flush 前不写 DOM/SVG(仍保持未悬停态)');
  flushFrames();
  assert.equal(dot.dataset.visible, 'true');
  const lastLeft = dot.style.left;
  move({ clientX: 110 });
  flushFrames();
  const firstLeft = dot.style.left;
  assert.notEqual(firstLeft, lastLeft);
  move({ clientX: 160 });
  flushFrames();
  assert.equal(dot.style.left, lastLeft, '合帧结果与只用最后坐标完全等价');
  // pointerleave 取消挂起帧:离开后未被冲刷的 move 不得把悬停复活
  move({ clientX: 170 });
  wrap.listeners.get('pointerleave')({});
  flushFrames();
  assert.equal(dot.dataset.visible, 'false', '离开后挂起帧被丢弃,悬停保持收起');
});

test('AC3 R1 抽屉隐藏/停在 AI 页签时异常断开仍同步 #rp-mon-dot 且抽屉 DOM 零重写', async () => {
  const ctx = await createMonitorModule();
  const { mod, state, getEl } = ctx;
  // 两台主机 → L1 总览(网格 innerHTML 重写次数可直接观测抽屉 DOM 是否重建)
  seedChartHost(ctx, { n: 3, sessionId: 'sess-1', hostId: 'h-a' });
  seedChartHost(ctx, { n: 3, sessionId: 'sess-2', hostId: 'h-b' });
  state.monitorView = 'l1';
  const panel = getEl('ai-panel');
  const grid = getEl('rp-mon-grid');
  const dot = getEl('rp-mon-dot');

  mod.renderMonitorDrawer();
  assert.equal(dot.dataset.state, 'connected', '监控页可见时红点正常同步');
  assert.equal(dot.classList.contains('hidden'), false);
  const writes0 = grid._htmlWrites;
  assert.ok(writes0 > 0, '初始完整渲染过 L1 抽屉 DOM');

  // 1) 面板收起后主机异常断开:红点位于顶栏,仍须亮红;抽屉 DOM/SVG 零重写
  panel.classList.add('hidden');
  state.sessions.get('sess-1').status = 'error';
  mod.renderMonitorDrawer();
  assert.equal(dot.dataset.state, 'disconnected', '抽屉隐藏时异常断开仍同步全局告警红点');
  assert.equal(dot.classList.contains('hidden'), false, '隐藏态红点保持可见');
  assert.equal(grid._htmlWrites, writes0, '抽屉隐藏时不重建 #rp-monitor DOM/SVG');

  // 2) 面板打开但停在 AI 页签:连接恢复/再次断开都要同步红点,抽屉 DOM 零重写
  panel.classList.remove('hidden');
  panel.dataset.tab = 'ai';
  state.sessions.get('sess-1').status = 'connected';
  mod.renderMonitorDrawer();
  assert.equal(dot.dataset.state, 'connected', 'AI 页签下连接恢复红点同步');
  assert.equal(dot.classList.contains('hidden'), false);
  state.sessions.get('sess-1').status = 'error';
  mod.renderMonitorDrawer();
  assert.equal(dot.dataset.state, 'disconnected', 'AI 页签下异常断开红点同步');
  assert.equal(grid._htmlWrites, writes0, 'AI 页签时不重建 #rp-monitor DOM/SVG');

  // 3) 多主机同机多会话仍按主机代表会话聚合(connected 优先于 error)
  state.sessions.set('sess-1b', { sessionId: 'sess-1b', status: 'connected', host: state.sessions.get('sess-1').host });
  mod.renderMonitorDrawer();
  assert.equal(dot.dataset.state, 'connected', '同主机有已连接会话时红点按代表会话显示连接');
  assert.equal(grid._htmlWrites, writes0);

  // 4) 切回监控页签:立即完整重建补刷
  panel.dataset.tab = 'monitor';
  mod.renderMonitorDrawer();
  assert.ok(grid._htmlWrites > writes0, '切回监控页立即补刷抽屉');
});

test('AC3 R1 L2 悬停后切 AI 页/收起面板再采样,切回监控页不复活旧悬停浮层', async () => {
  const ctx = await createMonitorModule();
  const { mod, state, getEl } = ctx;
  seedChartHost(ctx, { n: 3 });
  mod.renderMonitorDrawer();
  const panel = getEl('ai-panel');
  const cpuWrap = getEl('rp-mon-cpu-wrap');
  const dot = getEl('rp-mon-cpu-hdot');
  const tt = getEl('rp-mon-cpu-tt');
  const move = cpuWrap.listeners.get('pointermove');

  const sampleAndRender = (cpuPct, ts) => {
    mod.recordSessionMetrics('sess-1', {
      cpuPct, memPct: 60, rxBps: 20 * 1024, txBps: 4 * 1024,
      memUsedMB: 8600, memTotalMB: 16384, ts,
    });
    const m = state.metrics.get('sess-1');
    state.metrics.set('sess-1', { ...m, cpuPct, ts });
    clock.now = ts;
    mod.renderMonitorDrawer();
  };

  // 1) 悬停已激活(模拟指针停在曲线上)
  move({ clientX: 140 });
  flushFrames();
  assert.equal(cpuWrap.dataset.hover, 'true');
  assert.equal(dot.dataset.visible, 'true');
  assert.equal(tt.getAttribute('aria-hidden'), 'false');

  // 2) 切到 AI 页签(无 pointerleave)→ 采样 → 残留悬停必须就地清场
  panel.dataset.tab = 'ai';
  sampleAndRender(41, BASE + 3000);
  assert.equal(cpuWrap.dataset.hover, 'false', '切 AI 页签早退必须清掉残留悬停');
  assert.equal(dot.dataset.visible, 'false');
  assert.equal(tt.getAttribute('aria-hidden'), 'true');
  assert.equal(tt.style.left, '0px');

  // 3) 切回监控页签 + 后续采样:旧 clientX 不得让准星/浮层复活
  panel.dataset.tab = 'monitor';
  mod.renderMonitorDrawer();
  sampleAndRender(43, BASE + 6000);
  assert.equal(cpuWrap.dataset.hover, 'false', '切回监控页后旧悬停不复活');
  assert.equal(dot.dataset.visible, 'false');
  assert.equal(tt.getAttribute('aria-hidden'), 'true');

  // 4) 收起面板同样清场(无 pointerleave),重新展开后也不复活
  move({ clientX: 200 });
  flushFrames();
  assert.equal(cpuWrap.dataset.hover, 'true');
  assert.equal(dot.dataset.visible, 'true');
  panel.classList.add('hidden');
  sampleAndRender(44, BASE + 9000);
  assert.equal(cpuWrap.dataset.hover, 'false', '面板收起早退必须清场');
  assert.equal(dot.dataset.visible, 'false');
  assert.equal(tt.getAttribute('aria-hidden'), 'true');
  panel.classList.remove('hidden');
  mod.renderMonitorDrawer();
  sampleAndRender(45, BASE + 12000);
  assert.equal(cpuWrap.dataset.hover, 'false', '收起后重新展开,旧悬停同样不复活');
  assert.equal(dot.dataset.visible, 'false');
  assert.equal(tt.getAttribute('aria-hidden'), 'true');
});

// ---------------------------------------------------------------- P2 监控读写零整桶复制 & 迟到监控事件守卫回归

function measureSliceCalls(vmArray, fn) {
  const protos = new Set([Array.prototype]);
  const vmProto = vmArray ? Object.getPrototypeOf(vmArray) : null;
  if (vmProto && typeof vmProto.slice === 'function') protos.add(vmProto);
  const originals = new Map();
  let count = 0;
  let slots = 0;
  for (const proto of protos) {
    const orig = proto.slice;
    originals.set(proto, orig);
    proto.slice = function (...args) {
      count += 1;
      slots += this.length;
      return orig.apply(this, args);
    };
  }
  try {
    fn();
  } finally {
    for (const [proto, orig] of originals) proto.slice = orig;
  }
  return { count, slots };
}

test('P2 重复采样写 + 读零整桶 slice 复制(对比基线 36 次 / 35,136 槽)', async () => {
  const { mod, state } = await createMonitorModule();
  const sample = { ts: BASE, cpuPct: 12, memPct: 34, rxBps: 100, txBps: 200, memUsedMB: 1024, memTotalMB: 4096 };
  mod.recordSessionMetrics('sess-1', sample);
  const key = mod.historyKeyOf('sess-1');
  const hist = state.metricHistory.get(key);
  for (const spec of Object.values(mod.MONITOR_RANGES)) {
    const series = hist[spec.bucketKey];
    for (const column of Object.values(series)) {
      if (Array.isArray(column)) column.length = spec.maxPts;
    }
  }

  // 与 reports/resource-audit/probes.mjs 同口径:满容量桶下重复写 + 读必须 0 次 slice
  const dupAndRead = measureSliceCalls(hist.raw3s.cpu, () => {
    mod.recordSessionMetrics('sess-1', sample);
    mod.hostHistoryFor('sess-1');
  });
  assert.equal(dupAndRead.count, 0, '重复采样写 + 读不得触发整桶 slice 复制');
  assert.equal(dupAndRead.slots, 0, '重复采样写 + 读逻辑复制槽数必须为 0');

  // 新采样原地写入规范桶:同样 0 次整桶 slice,且三档维持 maxPts 上限
  const freshWrite = measureSliceCalls(hist.raw3s.cpu, () => {
    mod.recordSessionMetrics('sess-1', { ...sample, ts: BASE + 3000, cpuPct: 25 });
    mod.hostHistoryFor('sess-1');
  });
  assert.equal(freshWrite.count, 0, '规范桶原地写入与只读访问不得触发整桶 slice');
  assert.equal(hist.raw3s.cpu.length, mod.MONITOR_RANGES['1h'].maxPts);
  assert.equal(hist.raw3s.cpu[hist.raw3s.cpu.length - 1], 25);

  // snapshotSeriesForRange 仅复制请求的单一展示档(6 列),绝不跨三档复制 18 列
  const snapStats = measureSliceCalls(hist.raw3s.cpu, () => {
    const snap = mod.snapshotSeriesForRange(hist, '1d');
    assert.equal(snap.cpu.length, mod.MONITOR_RANGES['1d'].maxPts);
    snap.cpu.push(999);
    assert.equal(hist.bucket5m.cpu.length, mod.MONITOR_RANGES['1d'].maxPts, '快照隔离:改快照不影响规范桶');
  });
  assert.equal(snapStats.count, 6, '按需快照只复制目标档位 6 列而非全量 18 列');
  assert.equal(snapStats.slots, mod.MONITOR_RANGES['1d'].maxPts * 6, '按需快照仅复制目标档槽位');
});

test('P2 旧格式(裸数组 / 扁平对象 / 不齐列)仅首次归一化一次,缺失键读不污染 Map', async () => {
  const { mod, state } = await createMonitorModule();

  // 缺失键:hostHistoryFor 返回空壳且不写回 Map
  state.metricHistory.clear();
  const missing = mod.hostHistoryFor('no-such-session');
  assert.equal(state.metricHistory.size, 0, '读不存在的会话历史不得改写 metricHistory');
  assert.deepEqual([...missing.raw3s.cpu], []);

  // 1) 裸数组旧格式:首次读取就地归一化,后续读写零 slice
  state.metricHistory.set('legacy-arr', [15, 25, 35]);
  const firstRead = mod.hostHistoryFor('legacy-arr');
  assert.deepEqual([...firstRead.raw3s.cpu], [15, 25, 35]);
  assert.deepEqual([...firstRead.raw3s.ts], [null, null, null]);
  assert.equal(state.metricHistory.get('legacy-arr'), firstRead, '规范对象已原地回写 Map');

  const secondRead = measureSliceCalls(firstRead.raw3s.cpu, () => {
    const again = mod.hostHistoryFor('legacy-arr');
    assert.equal(again, firstRead);
  });
  assert.equal(secondRead.count, 0, '旧格式归一化后再次读取零 slice');

  // 2) 扁平旧对象:首次写入就地归一化,重复写与后续读零 slice
  state.metricHistory.set('legacy-obj', { cpu: [10, 20], mem: [50] });
  const m = { cpuPct: 30, memPct: 60, rxBps: 100, txBps: 200, ts: BASE };
  mod.recordSessionMetrics('legacy-obj', m);
  const normObj = state.metricHistory.get('legacy-obj');
  assert.deepEqual([...normObj.raw3s.cpu], [10, 20, 30]);
  assert.deepEqual([...normObj.raw3s.mem], [null, 50, 60]);
  assert.deepEqual([...normObj.raw3s.ts], [null, null, BASE]);

  const afterObj = measureSliceCalls(normObj.raw3s.cpu, () => {
    mod.recordSessionMetrics('legacy-obj', m);
    mod.hostHistoryFor('legacy-obj');
  });
  assert.equal(afterObj.count, 0, '旧扁平对象归一化后重复写 + 读零 slice');
});

test('P2 入口 ssh:metrics 拒绝已关闭/断开/旧代次会话,同 ID 重连不丢新代首帧', async () => {
  const { mod: monMod, state, getEl } = await createMonitorModule();
  const ipcHandlers = new Map();
  const barCalls = [];
  let drawerTimers = 0;
  const noopEl = new Element();

  const ipcMod = await loadModule('src/modules/entry/ipc-listeners.js', {
    stubs: {
      'src/modules/core.js': {
        $: () => noopEl,
        api: async () => null,
        bindMenuButton: () => {},
        copyText: async () => true,
        hasOpenModal: () => false,
        state,
        toast: () => {},
      },
      'src/modules/interaction.js': { isDocumentSelectAll: () => false, isEditableTarget: () => false },
      'src/modules/commands.js': { executeCommand: async () => false },
      'src/modules/terminal.js': {
        activateSessionById: () => {}, activateTab: () => {}, bindSelectionExplain: () => {},
        closeTermSearch: () => {}, enqueueSshData: () => {}, flushSshData: () => {},
        handleSessionStatus: (p) => {
          const s = state.sessions.get(p.sessionId);
          if (!s || s.manualDisconnect) return false;
          s.status = p.state;
          return true;
        },
        openLogFolder: () => {}, toggleSessionRecord: () => {},
        updateStatusbar: () => {}, updateTab: () => {},
      },
      'src/modules/ai.js': {
        aiFinishHolder: () => {}, aiMarkNewContent: () => {}, aiSealThinking: () => {},
        aiShowThinking: () => {}, aiStickScroll: () => {}, aiTouchRequest: () => {},
        appendToThreadView: () => {}, clearBubbleState: () => {}, closeAiDrawer: () => {},
        cycleAiReasoningEffort: () => {}, findRequestHolder: () => null, flushThinking: () => {},
        markBubbleStreaming: () => {}, newAiThread: () => {}, openDrawerMoreMenu: () => {},
        openDrawerFilterMenu: () => {}, renderAiDrawer: () => {}, requestBatchDelete: () => {},
        scheduleDrawerSearch: () => {}, setAiBody: () => {}, setAiDrawerFilter: () => {},
        setBatchMode: () => {}, activeAiThread: () => null, toggleAiDrawer: () => {},
      },
      'src/modules/ai-reference.js': { referenceMetricsForHost: () => {} },
      'src/modules/ai-agent-ui.js': { routeToolOutput: () => {} },
      'src/modules/ai-agent-run.js': { redrawTargetMenu: () => {}, refreshAgentHostBar: () => {} },
      'src/modules/ai-links.js': {
        clearThreadLinks: () => {}, handleLinkSessionStatus: () => false,
        setLinkLatency: () => {}, setLinksChangeHandler: () => {},
      },
      'src/modules/monitor.js': {
        ...monMod,
        renderMonitorBar: () => { barCalls.push(state.activeId); },
        renderMonitorDrawer: () => {},
      },
      'src/modules/sftp.js': {
        focusedFilePane: () => null, routeProgress: () => {},
        selectAllEntries: () => {}, syncFilePanesForSession: () => {},
      },
      'src/modules/right-panel.js': { rightTabShown: () => true, toggleRightTab: () => {} },
      'src/modules/keymap.js': { appShortcutOf: () => null, digitOf: () => 0, matchAction: () => false },
      'src/modules/entry/command-registry.js': { sessionMoreItems: () => [], confirmAppClose: () => {} },
      'src/shared/ime.js': { isImeKeydown: () => false },
    },
    globals: {
      window: {
        nebula: {
          on: (ch, fn) => {
            if (!ipcHandlers.has(ch)) ipcHandlers.set(ch, []);
            ipcHandlers.get(ch).push(fn);
          },
        },
        addEventListener: () => {},
      },
      document: {
        addEventListener: () => {},
        createElement: () => new Element(),
      },
      setTimeout: () => { drawerTimers += 1; return drawerTimers; },
      clearTimeout: () => {},
      requestAnimationFrame: (fn) => { fn(); return 1; },
      Date: FakeDate,
    },
  });
  ipcMod.bindIpcListeners();
  const emit = (ch, payload) => { for (const fn of ipcHandlers.get(ch) || []) fn(payload); };

  // 1) 关闭会话后迟到的 ssh:metrics 绝不能重建 state.metrics 或 state.metricHistory
  state.sessions.clear();
  state.metrics.clear();
  state.metricHistory.clear();
  const host = hostOf('h-late', 'late-01', '10.0.9.1');
  const s1 = { sessionId: 's-late', status: 'connected', connectionEpoch: 1, manualDisconnect: false, host };
  state.sessions.set('s-late', s1);
  state.activeId = 's-late';

  emit('ssh:metrics', { sessionId: 's-late', connectionEpoch: 1, cpuPct: 22, memPct: 33, ts: BASE });
  assert.equal(state.metrics.size, 1);
  assert.equal(state.metricHistory.size, 1);

  // 模拟 closeSessionNow:清 metrics、dropSessionMetrics、从 sessions 移除
  state.metrics.delete('s-late');
  monMod.dropSessionMetrics('s-late');
  state.sessions.delete('s-late');
  assert.equal(state.metrics.size, 0);
  assert.equal(state.metricHistory.size, 0);

  // 迟到事件(带/不带 connectionEpoch)均不得重建记录
  emit('ssh:metrics', { sessionId: 's-late', connectionEpoch: 1, cpuPct: 88, ts: BASE + 3000 });
  emit('ssh:metrics', { sessionId: 's-late', cpuPct: 99, ts: BASE + 6000 });
  assert.equal(state.metrics.size, 0, '已关闭会话的迟到指标不得写回 state.metrics');
  assert.equal(state.metricHistory.size, 0, '已关闭会话的迟到指标不得重建 state.metricHistory');

  // 直接调用 recordSessionMetrics 时，带 connectionEpoch 的关闭会话同样被拒
  assert.equal(monMod.recordSessionMetrics('s-late', { sessionId: 's-late', connectionEpoch: 1, cpuPct: 77 }), null);
  assert.equal(state.metricHistory.size, 0);

  // 2) 同 ID 重连:旧代次迟到事件被拒,新代首帧(即便在 connecting 态或刚 connected 未 resolve 时)立即放行不丢
  const s2 = { sessionId: 's-reconn', status: 'connected', connectionEpoch: 1, manualDisconnect: false, host: hostOf('h-r', 'reconn-01', '10.0.9.2') };
  state.sessions.set('s-reconn', s2);
  state.activeId = 's-reconn';
  const rKey = monMod.historyKeyOf('s-reconn');

  emit('ssh:metrics', { sessionId: 's-reconn', connectionEpoch: 1, cpuPct: 15, memPct: 40, ts: BASE });
  assert.deepEqual([...state.metricHistory.get(rKey).raw3s.cpu], [15]);

  // 断连:旧代次迟到事件被拒
  emit('ssh:status', { sessionId: 's-reconn', state: 'disconnected' });
  assert.equal(state.metrics.has('s-reconn'), false);
  emit('ssh:metrics', { sessionId: 's-reconn', connectionEpoch: 1, cpuPct: 95, ts: BASE + 3000 });
  assert.equal(state.metrics.has('s-reconn'), false, '断开态不得接收迟到指标');
  assert.deepEqual([...state.metricHistory.get(rKey).raw3s.cpu], [15], '断开态迟到指标不得污染历史');

  // 同 ID 重连进入 connecting(新代 connectionEpoch = 3)
  s2.connectionEpoch = 3;
  s2.status = 'connecting';
  s2.manualDisconnect = false;
  // 旧代次 connectionEpoch=1 迟到事件被拒,无代次旧事件在 connecting 态也被拒
  emit('ssh:metrics', { sessionId: 's-reconn', connectionEpoch: 1, cpuPct: 91, ts: BASE + 6000 });
  emit('ssh:metrics', { sessionId: 's-reconn', cpuPct: 92, ts: BASE + 6000 });
  assert.equal(state.metrics.has('s-reconn'), false);
  assert.deepEqual([...state.metricHistory.get(rKey).raw3s.cpu], [15]);

  // 新代首帧(connectionEpoch = 3)即使略早于 ssh:status(connected) 到达也必须接收不丢
  const firstNewFrame = { sessionId: 's-reconn', connectionEpoch: 3, cpuPct: 28, memPct: 42, ts: BASE + 9000 };
  emit('ssh:metrics', firstNewFrame);
  assert.equal(state.metrics.get('s-reconn'), firstNewFrame, '新代首帧必须立即接收不丢');
  assert.deepEqual([...state.metricHistory.get(rKey).raw3s.cpu], [15, 28]);

  // ssh:status(connected) 落地后,旧代(1)依然被拒,新代(3)继续接收
  emit('ssh:status', { sessionId: 's-reconn', state: 'connected' });
  emit('ssh:metrics', { sessionId: 's-reconn', connectionEpoch: 1, cpuPct: 99, ts: BASE + 12000 });
  assert.equal(state.metrics.get('s-reconn'), firstNewFrame, 'connected 后旧代迟到事件仍被拒');
  assert.deepEqual([...state.metricHistory.get(rKey).raw3s.cpu], [15, 28]);

  const secondNewFrame = { sessionId: 's-reconn', connectionEpoch: 3, cpuPct: 31, memPct: 43, ts: BASE + 15000 };
  emit('ssh:metrics', secondNewFrame);
  assert.equal(state.metrics.get('s-reconn'), secondNewFrame);
  assert.deepEqual([...state.metricHistory.get(rKey).raw3s.cpu], [15, 28, 31]);

  // 手动断开后即使事件带当前代次也拒绝
  s2.manualDisconnect = true;
  s2.status = 'disconnected';
  state.metrics.delete('s-reconn');
  emit('ssh:metrics', { sessionId: 's-reconn', connectionEpoch: 3, cpuPct: 77, ts: BASE + 18000 });
  assert.equal(state.metrics.has('s-reconn'), false);
  assert.deepEqual([...state.metricHistory.get(rKey).raw3s.cpu], [15, 28, 31]);

  // Issue #5: ssh:latency 在 exec 失败时就地更新/清空现有 metrics.latencyMs，绝不写入假 0% 历史点
  const s3 = { sessionId: 's-lat', status: 'connected', connectionEpoch: 2, manualDisconnect: false, host: hostOf('h-lat', 'lat-host', '10.0.9.3') };
  state.sessions.set('s-lat', s3);
  state.activeId = 's-lat';
  const latKey = monMod.historyKeyOf('s-lat');
  const liveMetric = { sessionId: 's-lat', connectionEpoch: 2, supported: true, cpuPct: 21, memPct: 45, rxBps: 512, txBps: 256, latencyMs: 549, ts: BASE };
  emit('ssh:metrics', liveMetric);
  assert.equal(state.metricHistory.get(latKey).raw3s.cpu.length, 1);

  emit('ssh:latency', { sessionId: 's-lat', connectionEpoch: 2, latencyMs: 132 });
  assert.equal(state.metrics.get('s-lat'), liveMetric, 'ssh:latency 必须原地修改既有对象，保持对象身份去重');
  assert.equal(liveMetric.latencyMs, 132);
  assert.equal(state.metricHistory.get(latKey).raw3s.cpu.length, 1, '不得因 ssh:latency 追加假 0% 历史点');

  // 延迟过期/降级发 null 时必须诚实清空为 null（不再卡死 549ms）
  emit('ssh:latency', { sessionId: 's-lat', connectionEpoch: 2, latencyMs: null });
  assert.equal(liveMetric.latencyMs, null);
  assert.equal(state.metricHistory.get(latKey).raw3s.cpu.length, 1);

  // 旧代次 ssh:latency 被拒绝
  emit('ssh:latency', { sessionId: 's-lat', connectionEpoch: 1, latencyMs: 999 });
  assert.equal(liveMetric.latencyMs, null);

  // Sol Finding #4: 首帧 ssh:metrics 尚未到达前收到 ssh:latency，立即展示延迟且绝不写入假 0% 历史点
  const sFresh = { sessionId: 's-fresh', status: 'connected', connectionEpoch: 1, manualDisconnect: false, host: hostOf('h-fresh', 'fresh-host', '10.0.9.4') };
  state.sessions.set('s-fresh', sFresh);
  state.activeId = 's-fresh';
  const freshKey = monMod.historyKeyOf('s-fresh');
  emit('ssh:latency', { sessionId: 's-fresh', connectionEpoch: 1, latencyMs: 185 });
  assert.equal(state.metrics.get('s-fresh')?.latencyOnly, true);
  assert.equal(state.metrics.get('s-fresh')?.latencyMs, 185);
  assert.equal(state.metricHistory.has(freshKey), false, 'latencyOnly 绝不能在 metricHistory 写入假 0% 点');
  monMod.renderMonitorBar();
  assert.equal(getEl('mon-lat').textContent, '185ms', '状态栏必须立即可见首帧延迟');
  assert.equal(getEl('mon-cpu').textContent, '–', '状态栏 CPU 在首帧资源指标到达前保持 –');
  assert.equal(state.metricHistory.has(freshKey), false, 'renderMonitorBar 绝不能将 latencyOnly 写进历史');

  // latencyOnly 收到 null 清空延迟，随后真正 ssh:metrics 到达时无缝接管并正常入队
  emit('ssh:latency', { sessionId: 's-fresh', connectionEpoch: 1, latencyMs: null });
  monMod.renderMonitorBar();
  assert.equal(getEl('mon-lat').textContent, '–');
  emit('ssh:metrics', { sessionId: 's-fresh', connectionEpoch: 1, supported: true, cpuPct: 33, memPct: 44, rxBps: 100, txBps: 50, latencyMs: 92, ts: BASE + 3000 });
  assert.equal(state.metrics.get('s-fresh')?.latencyOnly, undefined);
  assert.deepEqual([...state.metricHistory.get(freshKey).raw3s.cpu], [33]);
});

test('Issue #3: L2 网格线对齐 y=6/32/58、Y 轴刻度、拖拽框选缩放、空轨守卫与作用域安全 Esc 重置', async () => {
  // 1) 静态 HTML 契约：三张 L2 图均含 y=6/32/58 网格线、Y 轴刻度容器、brush 选区与重置按钮
  const html = await readFile(new URL('../src/index.html', import.meta.url), 'utf8');
  assert.ok(html.includes('id="rp-mon-l2-zoom-reset"'), 'index.html 必须包含重置缩放按钮');
  for (const key of ['cpu', 'mem', 'net']) {
    assert.ok(html.includes(`id="rp-mon-${key}-yaxis"`), `缺少 ${key} Y 轴容器`);
    assert.ok(html.includes(`id="rp-mon-${key}-brush"`), `缺少 ${key} brush 选区`);
  }
  assert.equal((html.match(/class="mon-grid-line" x1="0" y1="6" x2="260" y2="6"/g) || []).length, 3);
  assert.equal((html.match(/class="mon-grid-line" x1="0" y1="32" x2="260" y2="32"/g) || []).length, 3);
  assert.equal((html.match(/class="mon-grid-line" x1="0" y1="58" x2="260" y2="58"/g) || []).length, 3);

  // 2) 运行时框选缩放、Y 轴读数、HH:mm:ss 轴标、空轨守卫、终端安全 Esc 与多种重置路径
  const windowListeners = new Map();
  let activeEl = null;
  const { mod, state, getEl, bodyEl } = await (async () => {
    clock.now = BASE;
    frameQueue.length = 0;
    const domMap = new Map();
    const get = (sel) => {
      const id = sel.startsWith('#') ? sel.slice(1) : sel;
      if (!domMap.has(id)) {
        const el = new Element();
        el.id = id;
        el.contains = (node) => node === el || ((id === 'rp-monitor' || id === 'ai-panel') && node?.__inMonitor === true);
        domMap.set(id, el);
      }
      return domMap.get(id);
    };
    get('ai-panel').classList.remove('hidden');
    get('ai-panel').dataset.tab = 'monitor';
    get('ctx-menu').classList.add('hidden');
    const bEl = new Element();
    const st = {
      activeId: 'sess-1', metrics: new Map(), metricHistory: new Map(),
      settings: { snippets: [] },
      sessions: new Map([['sess-1', { sessionId: 'sess-1', status: 'connected' }]]),
      monitorView: 'auto', monitorHostKey: null, monitorSort: 'current-first',
      monitorQuery: '', monitorManualExpanded: false,
    };
    const ovStack = [];
    const ov = {
      isOverlayOpen: (id) => ovStack.some((e) => e.id === id),
      openOverlay: (e) => { ovStack.push(e); return e; },
      closeOverlay: (id) => { const i = ovStack.findIndex((e) => e.id === id); if (i >= 0) ovStack.splice(i, 1); return i >= 0; },
    };
    const m = await loadModule('src/modules/monitor.js', {
      stubs: {
        'src/modules/core.js': { $: (s) => get(s), api: async () => {}, state: st, toast: () => {} },
        'src/modules/overlay-manager.js': ov,
        'src/shared/icons.js': { icon: () => '<svg></svg>' },
        'src/shared/host-util.js': hostUtil,
      },
      globals: {
        document: {
          body: bEl,
          get activeElement() { return activeEl; },
          createElement: () => new Element(),
          querySelector: (s) => get(s),
        },
        window: {
          innerWidth: 1280, innerHeight: 800,
          addEventListener: (type, fn) => {
            const arr = windowListeners.get(type) || [];
            arr.push(fn);
            windowListeners.set(type, arr);
          },
        },
        setTimeout: (fn) => setTimeout(fn, 0),
        clearTimeout: (id) => clearTimeout(id),
        requestAnimationFrame: (fn) => { frameQueue.push(fn); return frameQueue.length; },
        cancelAnimationFrame: () => {},
        Date: FakeDate,
      },
    });
    return { mod: m, state: st, getEl: get, overlay: ov, bodyEl: bEl };
  })();
  const fireWindow = (type, evt) => {
    for (const fn of windowListeners.get(type) || []) fn(evt);
  };

  // 构造 20 个覆盖 1h 窗口的样本（含早期 5MB/s 尖峰与右侧低流量，用于验证可见切片网络标尺）
  const n = 20;
  const ts = []; const cpu = []; const mem = []; const rx = []; const tx = [];
  for (let i = 0; i < n; i++) {
    ts.push(BASE - WIN_1H + Math.round((i * WIN_1H) / (n - 1)));
    cpu.push(10 + i * 2);
    mem.push(30 + i);
    rx.push(i < 5 ? 5 * 1024 * 1024 : 8 * 1024);
    tx.push(2 * 1024);
  }
  state.sessions.set('sess-1', { sessionId: 'sess-1', status: 'connected', host: hostOf('h-z', 'zoom-host', '10.0.0.9') });
  state.metrics.set('sess-1', { supported: true, cpuPct: 48, memPct: 49, memUsedMB: 4096, memTotalMB: 8192, diskPct: 40, diskUsedGB: 40, diskTotalGB: 100, rxBps: 8192, txBps: 2048, latencyMs: 12 });
  state.metricHistory.set(mod.historyKeyOf('sess-1'), hostHist(cpu, mem, rx, tx, ts, { memUsedMB: new Array(n).fill(4096), memTotalMB: 8192 }));
  mod.renderMonitorDrawer();

  // Y 轴刻度校验
  assert.equal(getEl('rp-mon-cpu-ytick-top').textContent, '100%');
  assert.equal(getEl('rp-mon-cpu-ytick-mid').textContent, '50%');
  assert.equal(getEl('rp-mon-cpu-ytick-bot').textContent, '0%');
  assert.equal(getEl('rp-mon-net-ytick-top').textContent, '5MB');
  assert.equal(getEl('rp-mon-net-ytick-mid').textContent, '2.5MB');
  assert.equal(getEl('rp-mon-net-ytick-bot').textContent, '0');
  assert.equal(getEl('rp-mon-l2-zoom-reset').classList.contains('hidden'), true);

  // 拖拽 < 6px 不触发缩放
  const cpuWrap = getEl('rp-mon-cpu-wrap');
  cpuWrap.getBoundingClientRect = () => ({ left: 100, top: 0, width: 260, height: 64, right: 360, bottom: 64 });
  cpuWrap.listeners.get('pointerdown')({ button: 0, pointerId: 1, clientX: 280 });
  cpuWrap.listeners.get('pointermove')({ pointerId: 1, clientX: 284 });
  cpuWrap.listeners.get('pointerup')({ pointerId: 1, clientX: 284 });
  assert.equal(mod.getL2Zoom('h-z', '1h'), null, '位移 < 6px 不得触发缩放');

  // 拖拽右侧低流量子区间 [280 -> 340]（约 14 分钟），应提交缩放并自适应网络 Y 轴为 10KB
  cpuWrap.listeners.get('pointerdown')({ button: 0, pointerId: 2, clientX: 280 });
  cpuWrap.listeners.get('pointermove')({ pointerId: 2, clientX: 340 });
  flushFrames();
  assert.equal(getEl('rp-mon-mem-brush').dataset.active, 'true', '拖拽时三张图同步显示选区带');
  cpuWrap.listeners.get('pointerup')({ pointerId: 2, clientX: 340 });
  const z = mod.getL2Zoom('h-z', '1h');
  assert.ok(z && z.endTs > z.startTs, '拖拽 >= 6px 必须提交缩放窗口');
  assert.equal(getEl('rp-mon-l2-zoom-reset').classList.contains('hidden'), false, '缩放后必须显示重置按钮');
  assert.ok(getEl('rp-mon-l2-window-meta').textContent.includes('已缩放'));
  assert.equal(getEl('rp-mon-cpu-pt').getAttribute('visibility'), 'hidden', '缩放态隐藏实时端点圆');
  assert.equal(getEl('rp-mon-net-ytick-top').textContent, '10KB', '缩放后网络 Y 轴按可见切片重算天花板');

  // Sol Finding #1: 焦点在 xterm / 输入框时，即使指针悬停在图表上或处于 rp-overlay 浮层模式也绝不拦截 Escape
  cpuWrap.listeners.get('pointerenter')({ clientX: 220 });
  bodyEl.classList.add('rp-overlay');
  activeEl = {
    tagName: 'TEXTAREA',
    classList: { contains: (c) => c === 'xterm-helper-textarea' },
    closest: (sel) => (sel.includes('.xterm') ? {} : null),
  };
  let prevented = false;
  fireWindow('keydown', { key: 'Escape', preventDefault: () => { prevented = true; }, stopPropagation: () => {} });
  assert.equal(prevented, false, 'xterm 持焦时即使悬停图表且在 rp-overlay 模式也不得拦截 Escape');
  assert.ok(mod.getL2Zoom('h-z', '1h'), 'xterm 持焦时 Escape 不得重置缩放');
  bodyEl.classList.remove('rp-overlay');
  cpuWrap.listeners.get('pointerleave')();

  // 焦点在监控抽屉内按 Esc 立即重置缩放
  activeEl = { __inMonitor: true };
  fireWindow('keydown', { key: 'Escape', preventDefault: () => { prevented = true; }, stopPropagation: () => {} });
  assert.equal(prevented, true, '焦点在监控抽屉内按 Esc 应消费事件并重置缩放');
  assert.equal(mod.getL2Zoom('h-z', '1h'), null);
  assert.equal(getEl('rp-mon-l2-zoom-reset').classList.contains('hidden'), true);

  // Sol Finding #6: 在图表边缘按下后未满 6px 即在图外松开，再次移入(buttons=0)不得误触发框选或压制悬停
  cpuWrap.listeners.get('pointerdown')({ button: 0, pointerId: 9, clientX: 112 });
  // 方式 A：图外触发 window pointerup 立即解除 armed
  fireWindow('pointerup', { type: 'pointerup', pointerId: 9, clientX: 50 });
  cpuWrap.listeners.get('pointermove')({ pointerId: 9, clientX: 200, buttons: 0 });
  flushFrames();
  assert.equal(getEl('rp-mon-cpu-brush').dataset.active, 'false', '图外松开后移回不得误触发框选');
  assert.equal(cpuWrap.dataset.hover, 'true', '解除 armed 后正常悬停不得被压制');
  // 方式 B：即便遗漏 pointerup，pointermove 检测到 buttons=0 也立即撤销 armed
  cpuWrap.listeners.get('pointerdown')({ button: 0, pointerId: 10, clientX: 112 });
  cpuWrap.listeners.get('pointermove')({ pointerId: 10, clientX: 210, buttons: 0 });
  flushFrames();
  assert.equal(getEl('rp-mon-cpu-brush').dataset.active, 'false', 'buttons===0 移入时必须立即撤销 armed');
  assert.equal(mod.getL2Zoom('h-z', '1h'), null);

  // Sol Finding #1 & Re-check #1: modal-open 或 xterm 持焦时，即使正在拖拽框选也不得 preventDefault / stopPropagation 消费 Escape
  cpuWrap.listeners.get('pointerdown')({ button: 0, pointerId: 11, clientX: 200 });
  cpuWrap.listeners.get('pointermove')({ pointerId: 11, clientX: 260, buttons: 1 });
  bodyEl.classList.add('modal-open');
  let modalEscPrevented = false;
  fireWindow('keydown', { key: 'Escape', preventDefault: () => { modalEscPrevented = true; }, stopPropagation: () => {} });
  assert.equal(modalEscPrevented, false, 'modal-open 时不得消费 Escape');
  bodyEl.classList.remove('modal-open');
  // 仍在 brushing 期间，xterm 持焦时按 Escape 绝不 preventDefault / stopPropagation
  activeEl = {
    tagName: 'TEXTAREA',
    classList: { contains: (c) => c === 'xterm-helper-textarea' },
    closest: (sel) => (sel.includes('.xterm') ? {} : null),
  };
  let xtermBrushEscPrevented = false;
  let xtermBrushEscStopped = false;
  fireWindow('keydown', {
    key: 'Escape',
    preventDefault: () => { xtermBrushEscPrevented = true; },
    stopPropagation: () => { xtermBrushEscStopped = true; },
  });
  assert.equal(xtermBrushEscPrevented, false, 'brushing 期间 xterm 持焦绝不 preventDefault Escape');
  assert.equal(xtermBrushEscStopped, false, 'brushing 期间 xterm 持焦绝不 stopPropagation Escape');
  activeEl = { __inMonitor: true };

  // 再次缩放（超短 < 10min 窗口应切 HH:mm:ss 轴标），点击当前激活档位 1h 也应重置缩放
  cpuWrap.listeners.get('pointerdown')({ button: 0, pointerId: 3, clientX: 300 });
  cpuWrap.listeners.get('pointermove')({ pointerId: 3, clientX: 325 });
  cpuWrap.listeners.get('pointerup')({ pointerId: 3, clientX: 325 });
  assert.ok(mod.getL2Zoom('h-z', '1h'));
  assert.match(getEl('rp-mon-cpu-axis-start').textContent, /^\d{2}:\d{2}:\d{2}$/, '缩放跨度 <10 分钟轴标须升精至 HH:mm:ss');
  mod.setMonitorRange('1h');
  assert.equal(mod.getL2Zoom('h-z', '1h'), null, '点击当前激活范围钮也必须清除缩放');

  // 双击复位
  cpuWrap.listeners.get('pointerdown')({ button: 0, pointerId: 4, clientX: 280 });
  cpuWrap.listeners.get('pointermove')({ pointerId: 4, clientX: 340 });
  cpuWrap.listeners.get('pointerup')({ pointerId: 4, clientX: 340 });
  assert.ok(mod.getL2Zoom('h-z', '1h'));
  cpuWrap.listeners.get('dblclick')();
  assert.equal(mod.getL2Zoom('h-z', '1h'), null, '双击图表必须复位缩放');

  // 空轨守卫：稀疏态拖拽左侧空白虚线区（<2 样本）必须拒绝缩放
  state.metricHistory.set(mod.historyKeyOf('sess-1'), hostHist([10, 20], [40, 42], [100, 200], [50, 60], [BASE - 6000, BASE - 3000]));
  mod.renderMonitorDrawer();
  cpuWrap.listeners.get('pointerdown')({ button: 0, pointerId: 5, clientX: 115 });
  cpuWrap.listeners.get('pointermove')({ pointerId: 5, clientX: 180 });
  cpuWrap.listeners.get('pointerup')({ pointerId: 5, clientX: 180 });
  assert.equal(mod.getL2Zoom('h-z', '1h'), null, '框选空轨区(<2 样本)必须静默拒绝，不缩成空白图');

  // Sol Re-check #4: 12h 粗桶视图下，框选跨 2 个已闭合历史桶必须成功提交缩放（不被 t+bucketMs>windowEnd 误拒）
  const bNow = Math.floor(BASE / 30_000) * 30_000;
  state.metricHistory.set(mod.historyKeyOf('sess-1'), {
    memTotalMB: 8192,
    raw3s: { cpu: [], mem: [], rx: [], tx: [], ts: [], memUsedMB: [] },
    bucket30s: {
      cpu: [12, 24, 36, 48],
      mem: [30, 31, 32, 33],
      rx: [1000, 2000, 3000, 4000],
      tx: [500, 600, 700, 800],
      ts: [bNow - 10 * 3600_000, bNow - 6 * 3600_000, bNow - 2 * 3600_000, bNow - 30_000],
      memUsedMB: [2000, 2100, 2200, 2300],
    },
    bucket5m: { cpu: [], mem: [], rx: [], tx: [], ts: [], memUsedMB: [] },
  });
  mod.setMonitorRange('12h');
  // 自适应窗口下 10h 前位于左端(x≈108)、6h 前位于 40%(x≈206)，框选 105..225 覆盖前 2 个历史闭合桶
  cpuWrap.listeners.get('pointerdown')({ button: 0, pointerId: 6, clientX: 105 });
  cpuWrap.listeners.get('pointermove')({ pointerId: 6, clientX: 225 });
  cpuWrap.listeners.get('pointerup')({ pointerId: 6, clientX: 225 });
  const coarseZ = mod.getL2Zoom('h-z', '12h');
  assert.ok(coarseZ && Number.isFinite(coarseZ.frozenAt), '框选 2 个已闭合历史粗桶必须成功提交并记录 frozenAt');
  mod.resetMonitorZoom();
});

test('Issue #5: 已采跨度不随断采墙钟虚增，且 raw3s 滞后 >45s 在 L1/L2（含缩放态）均挂 data-stale="true"', async () => {
  const ctx = await createMonitorModule();
  const { mod, state, getEl } = ctx;
  // 采样停在 BASE - 60_000（跨度仅 12s，但距离当前已滞后 60s）
  const stoppedTs = [BASE - 72_000, BASE - 66_000, BASE - 60_000];
  state.sessions.set('sess-1', { sessionId: 'sess-1', status: 'connected', host: hostOf('h-st1', 'stalled-a', '10.0.1.1') });
  state.metrics.set('sess-1', { supported: true, cpuPct: 12, memPct: 33, memUsedMB: 1024, memTotalMB: 4096, diskPct: 40, diskUsedGB: 40, diskTotalGB: 100, rxBps: 500, txBps: 200, latencyMs: 549 });
  state.metricHistory.set(mod.historyKeyOf('sess-1'), hostHist([10, 11, 12], [31, 32, 33], [300, 400, 500], [100, 150, 200], stoppedTs));

  // L2 滞后检测（看 raw3s.ts，滞后 60s > 45s）
  mod.renderMonitorDrawer();
  assert.equal(getEl('rp-mon-cpu-axis').dataset.stale, 'true', 'L2 滞后 >45s 应标 data-stale="true"');
  assert.ok(getEl('rp-mon-cpu-axis-start').textContent.includes('已采 12s'), '已采时长应为真实末点减首点 12s，而非 72s');

  // Sol Finding #8: L2 缩放态下同样必须保留 data-stale="true" 告警（自适应 72s 窗下 3 样本位于左端 x=108..148）
  const cpuWrap = getEl('rp-mon-cpu-wrap');
  cpuWrap.getBoundingClientRect = () => ({ left: 100, top: 0, width: 260, height: 64, right: 360, bottom: 64 });
  cpuWrap.listeners.get('pointerdown')({ button: 0, pointerId: 1, clientX: 106 });
  cpuWrap.listeners.get('pointermove')({ pointerId: 1, clientX: 156 });
  cpuWrap.listeners.get('pointerup')({ pointerId: 1, clientX: 156 });
  assert.ok(mod.getL2Zoom('h-st1', '1h'), '确认已进入 L2 缩放态');
  assert.equal(getEl('rp-mon-cpu-axis').dataset.stale, 'true', 'L2 缩放态下 raw3s 滞后告警不得被隐藏');
  mod.resetMonitorZoom();

  // L1 同样不随墙钟虚增「已采 X」，并对滞后主机标 data-stale="true"，正常主机标 false
  state.sessions.set('sess-2', { sessionId: 'sess-2', status: 'connected', host: hostOf('h-st2', 'fresh-b', '10.0.1.2') });
  state.metrics.set('sess-2', { supported: true, cpuPct: 20, memPct: 30, diskPct: 20, rxBps: 100, txBps: 50, latencyMs: 12 });
  state.metricHistory.set(mod.historyKeyOf('sess-2'), hostHist([18, 20], [28, 30], [80, 100], [40, 50], [BASE - 6000, BASE - 3000]));
  state.monitorView = 'l1';
  mod.renderMonitorDrawer();
  const gridHtml = getEl('rp-mon-grid').innerHTML;
  assert.ok(gridHtml.includes('data-stale="true"'), 'L1 滞后主机卡轴标应带 data-stale="true"');
  assert.ok(gridHtml.includes('data-stale="false"'), 'L1 正常主机卡轴标应带 data-stale="false"');
  assert.ok(gridHtml.includes('已采 12s'), 'L1 断采主机已采时长停在 12s 不继续增长');
});
