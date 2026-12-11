import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
// 变量模板解析器是纯函数,单测用真实实现(与浏览器同一份代码)
import * as snippetVars from '../src/shared/snippet-vars.js';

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
  const interaction = {
    popupPosition: () => ({ left: 120, top: 600 }),
  };
  const terminal = {
    feedTrusted: async () => ({ ok: true }),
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

  const context = vm.createContext({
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
    Math,
    Number,
    String,
    Array,
    Map,
    Set,
  });

  const code = await readFile(new URL('../src/modules/monitor.js', import.meta.url), 'utf8');
  const mod = new vm.SourceTextModule(code, { context });
  await mod.link(async (specifier) => {
    if (specifier === './core.js') return new vm.SyntheticModule(Object.keys(core), function() { for (const [k, v] of Object.entries(core)) this.setExport(k, v); }, { context });
    if (specifier === './interaction.js') return new vm.SyntheticModule(Object.keys(interaction), function() { for (const [k, v] of Object.entries(interaction)) this.setExport(k, v); }, { context });
    if (specifier === './terminal.js') return new vm.SyntheticModule(Object.keys(terminal), function() { for (const [k, v] of Object.entries(terminal)) this.setExport(k, v); }, { context });
    if (specifier === './overlay-manager.js') return new vm.SyntheticModule(Object.keys(overlay), function() { for (const [k, v] of Object.entries(overlay)) this.setExport(k, v); }, { context });
    if (specifier === '../shared/icons.js') return new vm.SyntheticModule(Object.keys(icons), function() { for (const [k, v] of Object.entries(icons)) this.setExport(k, v); }, { context });
    if (specifier === '../shared/snippet-vars.js') return new vm.SyntheticModule(Object.keys(snippetVars), function() { for (const [k, v] of Object.entries(snippetVars)) this.setExport(k, v); }, { context });
    throw new Error(`Unmapped import: ${specifier}`);
  });
  await mod.evaluate();
  return { mod: mod.namespace, state, domMap, getEl, overlay };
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

test('renderMonitorBar 正常采样下生成多维历史队列与 SVG 图表', async () => {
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

  // metricHistory 队列记录了多维数据 (解构转为主 realm 数组比对)
  const hist = state.metricHistory.get('sess-1');
  assert.ok(hist, 'metricHistory 必须已写入');
  assert.deepEqual([...hist.cpu], [35.5]);
  assert.deepEqual([...hist.mem], [45.2]);
  assert.deepEqual([...hist.rx], [204800]);
  assert.deepEqual([...hist.tx], [51200]);

  // 监控抽屉 CPU 走势图路径已生成（顶部悬停浮卡已随 M3 移除，点击胶囊直达右侧监控抽屉）
  assert.ok(getEl('rp-mon-cpu-line').getAttribute('d').startsWith('M '));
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

  const hist = state.metricHistory.get('sess-1');
  assert.deepEqual([...hist.cpu], [10, 20, 30, 40]);
  assert.deepEqual([...hist.mem], [50]);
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
  state.metricHistory.set('sess-1', {
    cpu: [20, 56, 33.4],
    mem: [57.0, 58.2],
    rx: [200 * 1024, 475 * 1024],
    tx: [50 * 1024, 110 * 1024],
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
  assert.equal(getEl('rp-mon-disk-fill').style.width, '68.4%');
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
  assert.deepEqual([...hist.cpu], [10]);
  assert.deepEqual([...hist.mem], [20]);
  assert.deepEqual([...hist.rx], [30]);
  assert.deepEqual([...hist.tx], [40]);

  mod.recordSessionMetrics('bg-1', { cpuPct: 55, memPct: 60, rxBps: 70, txBps: 80 });
  hist = state.metricHistory.get('bg-1');
  assert.deepEqual([...hist.cpu], [10, 55]);

  mod.recordSessionMetrics('bg-2', { cpuPct: 5 });
  assert.deepEqual([...state.metricHistory.get('bg-2').cpu], [5], '后台会话各自独立记账');
  assert.deepEqual([...state.metricHistory.get('bg-1').cpu], [10, 55], '别的会话不受影响');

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

/* ---------------- #4 折线图时间轴 + 悬停明细 ---------------- */

// 固定基准时刻:断言只做相对比较(时间串由 mod.fmtTimeHMS 生成),与时区无关
const chartTs = (i) => 1765451774000 + i * 3000;

// 单台已连接主机的 L2 夹具:n 个等距采样点(n>=1 时带真实 ts / memUsedMB)
function seedChartHost(ctx, { n = 3, legacy = false, withMemDetail = true, sessionId = 'sess-1', hostId = 'h-c1' } = {}) {
  const { state } = ctx;
  const cpu = []; const mem = []; const rx = []; const tx = []; const ts = []; const memUsedMB = [];
  for (let i = 0; i < n; i++) {
    cpu.push(10 + i * 10);
    mem.push(40 + i * 10);
    rx.push((10 + i * 10) * 1024);
    tx.push((3 + i) * 1024);
    ts.push(chartTs(i));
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
  state.metricHistory.set(sessionId, legacy
    ? cpu
    : { cpu, mem, rx, tx, ts, memUsedMB: withMemDetail ? memUsedMB : [], memTotalMB: withMemDetail ? 16384 : null });
  return { cpu, mem, rx, tx, ts, memUsedMB };
}

test('#4 recordSessionMetrics 同步压入 ts / memUsedMB 并按 MAX_HIST=32 等长裁切', async () => {
  const { mod, state } = await createMonitorModule();
  const base = chartTs(0);
  for (let i = 0; i < 40; i++) {
    mod.recordSessionMetrics('s-1', {
      cpuPct: i, memPct: i + 1, rxBps: i + 2, txBps: i + 3, memUsedMB: 1000 + i, memTotalMB: 16384, ts: base + i * 3000,
    });
  }
  const hist = state.metricHistory.get('s-1');
  // ts / memUsedMB 必须与 cpu 同窗口:悬停按同一个索引同时读值和时间
  for (const key of ['cpu', 'mem', 'rx', 'tx', 'ts', 'memUsedMB']) {
    assert.equal(hist[key].length, 32, `${key} 必须与 cpu 等长(最近 32 帧)`);
  }
  assert.equal(hist.cpu[0], 8);
  assert.equal(hist.ts[0], base + 8 * 3000);
  assert.equal(hist.ts[31], base + 39 * 3000, '最新时间戳必须是最后一次采样');
  assert.equal(hist.memUsedMB[0], 1008, 'memUsedMB 与 cpu 同索引对齐');
  assert.equal(hist.memUsedMB[31], 1039);
  assert.equal(hist.memTotalMB, 16384);

  // 旧对象队列缺 ts / memUsedMB:先按 cpu 长度补 null 对齐,再压新帧(整列不会错位一格)
  state.metricHistory.set('s-2', { cpu: [1, 2, 3], mem: [1, 2, 3], rx: [1, 2, 3], tx: [1, 2, 3] });
  const migrated = mod.recordSessionMetrics('s-2', {
    cpuPct: 4, memPct: 5, rxBps: 6, txBps: 7, memUsedMB: 512, memTotalMB: 8000, ts: base,
  });
  assert.deepEqual([...migrated.ts], [null, null, null, base]);
  assert.deepEqual([...migrated.memUsedMB], [null, null, null, 512]);

  // 当帧缺 memUsedMB 的采样不伪造内存读数
  const noMem = mod.recordSessionMetrics('s-3', { cpuPct: 10, ts: base });
  assert.deepEqual([...noMem.memUsedMB], [null]);
  assert.deepEqual([...noMem.ts], [base]);

  // 时间格式:等宽 HH:mm:ss,缺失/非数字一律空串(绝不拿当前钟点顶替)
  assert.equal(mod.fmtTimeHMS(null), '');
  assert.equal(mod.fmtTimeHMS(undefined), '');
  assert.equal(mod.fmtTimeHMS(NaN), '');
  const d = new Date(chartTs(2));
  const pad = (x) => String(x).padStart(2, '0');
  assert.equal(mod.fmtTimeHMS(chartTs(2)),
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`);
});

test('#4 空态:三张图隐藏时间轴、标记无数据,指针不弹空浮层', async () => {
  const ctx = await createMonitorModule();
  const { mod, getEl } = ctx;
  seedChartHost(ctx, { n: 0 });
  mod.renderMonitorDrawer();

  for (const key of ['cpu', 'mem', 'net']) {
    assert.equal(getEl(`rp-mon-${key}-axis`).dataset.axis, 'empty', `${key} 没有采样点时不得伪造时间`);
    assert.equal(getEl(`rp-mon-${key}-axis-start`).textContent, '');
    assert.equal(getEl(`rp-mon-${key}-axis-mid`).textContent, '');
    assert.equal(getEl(`rp-mon-${key}-axis-end`).textContent, '');
    assert.equal(getEl(`rp-mon-${key}-wrap`).dataset.hasData, 'false', `${key} 图区标记无数据(无 crosshair 光标)`);
    assert.equal(getEl(`rp-mon-${key}-wrap`).dataset.hover, 'false');
  }
  getEl('rp-mon-cpu-wrap').listeners.get('pointermove')({ clientX: 150 });
  assert.equal(getEl('rp-mon-cpu-wrap').dataset.hover, 'false', '没有样本点时悬停必须静默');
  assert.equal(getEl('rp-mon-cpu-hdot').dataset.visible, 'false');
  assert.equal(getEl('rp-mon-cpu-tt').getAttribute('aria-hidden'), 'true');
});

test('#4 X 轴三档自适应:单点只显当前时刻 / 2 点起止 / >=3 点起中终', async () => {
  // 单点:只需右端显示唯一采样时刻
  let ctx = await createMonitorModule();
  let data = seedChartHost(ctx, { n: 1 });
  ctx.mod.renderMonitorDrawer();
  assert.equal(ctx.getEl('rp-mon-cpu-axis').dataset.axis, 'single');
  assert.equal(ctx.getEl('rp-mon-cpu-axis-start').textContent, '');
  assert.equal(ctx.getEl('rp-mon-cpu-axis-mid').textContent, '');
  assert.equal(ctx.getEl('rp-mon-cpu-axis-end').textContent, ctx.mod.fmtTimeHMS(data.ts[0]));
  assert.equal(ctx.getEl('rp-mon-cpu-wrap').dataset.hasData, 'true');

  // 2 点:起 / 止
  ctx = await createMonitorModule();
  data = seedChartHost(ctx, { n: 2 });
  ctx.mod.renderMonitorDrawer();
  assert.equal(ctx.getEl('rp-mon-cpu-axis').dataset.axis, 'two');
  assert.equal(ctx.getEl('rp-mon-cpu-axis-start').textContent, ctx.mod.fmtTimeHMS(data.ts[0]));
  assert.equal(ctx.getEl('rp-mon-cpu-axis-mid').textContent, '');
  assert.equal(ctx.getEl('rp-mon-cpu-axis-end').textContent, ctx.mod.fmtTimeHMS(data.ts[1]));

  // 3 点:起 / 中 / 终,中点取中间那个样本的时刻
  ctx = await createMonitorModule();
  data = seedChartHost(ctx, { n: 3 });
  ctx.mod.renderMonitorDrawer();
  assert.equal(ctx.getEl('rp-mon-cpu-axis').dataset.axis, 'three');
  assert.equal(ctx.getEl('rp-mon-cpu-axis-start').textContent, ctx.mod.fmtTimeHMS(data.ts[0]));
  assert.equal(ctx.getEl('rp-mon-cpu-axis-mid').textContent, ctx.mod.fmtTimeHMS(data.ts[1]));
  assert.equal(ctx.getEl('rp-mon-cpu-axis-end').textContent, ctx.mod.fmtTimeHMS(data.ts[2]));
  // 三张卡共用同一套时间轴(CPU / 内存 / 网络对齐)
  assert.equal(ctx.getEl('rp-mon-mem-axis-mid').textContent, ctx.mod.fmtTimeHMS(data.ts[1]));
  assert.equal(ctx.getEl('rp-mon-net-axis-end').textContent, ctx.mod.fmtTimeHMS(data.ts[2]));

  // 5 点:中点索引 floor((n-1)/2) = 2
  ctx = await createMonitorModule();
  data = seedChartHost(ctx, { n: 5 });
  ctx.mod.renderMonitorDrawer();
  assert.equal(ctx.getEl('rp-mon-cpu-axis-mid').textContent, ctx.mod.fmtTimeHMS(data.ts[2]));
});

test('#4 悬停吸附:准星 / 高亮点 / 浮层按最近采样点刷新(CPU、内存已用可用、网络双系列)', async () => {
  const ctx = await createMonitorModule();
  const { mod, getEl } = ctx;
  const data = seedChartHost(ctx, { n: 3 });
  mod.renderMonitorDrawer();

  // clientX=140 → u=(140-100)/80=0.5 → svgX=130 → idx=round((130-5)/250*2)=1(第 2 个采样点)
  const cpuWrap = getEl('rp-mon-cpu-wrap');
  cpuWrap.listeners.get('pointermove')({ clientX: 140 });
  assert.equal(cpuWrap.dataset.hover, 'true');
  assert.equal(getEl('rp-mon-cpu-hdot').dataset.visible, 'true');
  // 准星 x = padX + 1/(n-1) * plotW = 8 + 122 = 130 → 50%
  assert.equal(getEl('rp-mon-cpu-cross').style.left, '50.000%');
  const cpuTt = getEl('rp-mon-cpu-tt');
  assert.equal(cpuTt.getAttribute('aria-hidden'), 'false');
  assert.ok(cpuTt.innerHTML.includes(mod.fmtTimeHMS(data.ts[1])), '浮层显示该采样点的时间');
  assert.ok(cpuTt.innerHTML.includes('20.0%'), '浮层显示该采样点的值');

  // 内存:右端吸附到第 3 个采样点 → 当帧 8400/16384MB → 已用 8.2GB,可用 7.8GB
  getEl('rp-mon-mem-wrap').listeners.get('pointermove')({ clientX: 180 });
  const memHtml = getEl('rp-mon-mem-tt').innerHTML;
  assert.ok(memHtml.includes('60.0%'));
  assert.ok(memHtml.includes('已用 8.2GB'), '浮层给出当帧已用内存');
  assert.ok(memHtml.includes('可用 7.8GB'), '浮层给出当帧可用内存');

  // 网络:↓ 蓝点 + ↑ 紫点同时高亮,浮层两行速率
  getEl('rp-mon-net-wrap').listeners.get('pointermove')({ clientX: 140 });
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

test('#4 3s 新采样到达时悬停保活:同一同步栈内重算吸附点,不经过隐藏/重显', async () => {
  const ctx = await createMonitorModule();
  const { mod, state, getEl } = ctx;
  seedChartHost(ctx, { n: 3 });
  mod.renderMonitorDrawer();

  const wrap = getEl('rp-mon-cpu-wrap');
  // data-hover 被写成 'false' 的次数即「隐藏/重显」次数:保活必须一次都没有
  let falseWrites = 0;
  const rawDataset = wrap.dataset;
  wrap.dataset = new Proxy(rawDataset, {
    set(t, k, v) { if (k === 'hover' && v === 'false') falseWrites += 1; t[k] = v; return true; },
    get(t, k) { return t[k]; },
  });

  wrap.listeners.get('pointermove')({ clientX: 140 });
  assert.equal(wrap.dataset.hover, 'true');
  const beforeHtml = getEl('rp-mon-cpu-tt').innerHTML;
  const beforeLeft = getEl('rp-mon-cpu-cross').style.left;
  assert.ok(beforeHtml.includes('20.0%'));
  assert.equal(beforeLeft, '50.000%');

  // 3s 后新采样到达:曲线与快照更新,指针没动 —— 吸附点应随曲线左移一格
  falseWrites = 0;
  mod.recordSessionMetrics('sess-1', {
    cpuPct: 40, memPct: 70, rxBps: 40 * 1024, txBps: 6 * 1024, memUsedMB: 8600, memTotalMB: 16384, ts: chartTs(3),
  });
  state.metrics.set('sess-1', {
    supported: true, cpuPct: 40, memPct: 70, memUsedMB: 8600, memTotalMB: 16384,
    diskPct: 50, diskUsedGB: 50, diskTotalGB: 100, rxBps: 40 * 1024, txBps: 6 * 1024, latencyMs: 20,
  });
  mod.renderMonitorDrawer();

  assert.equal(falseWrites, 0, '保活刷新不得写 data-hover=false(隐藏/重显周期会造成闪烁与断连)');
  assert.equal(wrap.dataset.hover, 'true', '悬停必须跨采样持续');
  const afterHtml = getEl('rp-mon-cpu-tt').innerHTML;
  const afterLeft = getEl('rp-mon-cpu-cross').style.left;
  assert.notEqual(afterHtml, beforeHtml, '浮层内容必须同帧刷新');
  assert.ok(afterHtml.includes('30.0%'), '同一 clientX 吸附到左移后的新采样点');
  // 4 点窗口 idx=round((130-8)/244*3)=2 → x=round1(8+2/3*244)=170.7 → 65.654%
  assert.equal(afterLeft, '65.654%');
  assert.notEqual(afterLeft, beforeLeft, '准星跟随新吸附点移动');
});

test('#4 切主机 / 主机断连时清空悬停浮层', async () => {
  const ctx = await createMonitorModule();
  const { mod, state, getEl } = ctx;
  seedChartHost(ctx, { n: 3, sessionId: 'sess-1', hostId: 'h-1' });
  seedChartHost(ctx, { n: 3, sessionId: 'sess-2', hostId: 'h-2' });
  state.monitorView = 'l2';
  state.monitorHostKey = 'h-1';
  mod.renderMonitorDrawer();

  getEl('rp-mon-cpu-wrap').listeners.get('pointermove')({ clientX: 180 });
  assert.equal(getEl('rp-mon-cpu-wrap').dataset.hover, 'true');

  // 切到另一台主机:旧 clientX 对新主机的历史点没有意义,必须清掉
  mod.openMonitorHost('h-2');
  assert.equal(getEl('rp-mon-cpu-wrap').dataset.hover, 'false', '换主机后悬停浮层必须收起');
  assert.equal(getEl('rp-mon-cpu-hdot').dataset.visible, 'false');

  // 再悬停后主机断连:曲线不再更新,浮层也不许挂着旧读数
  getEl('rp-mon-cpu-wrap').listeners.get('pointermove')({ clientX: 180 });
  assert.equal(getEl('rp-mon-cpu-wrap').dataset.hover, 'true');
  state.sessions.get('sess-2').status = 'disconnected';
  mod.renderMonitorDrawer();
  assert.equal(getEl('rp-mon-cpu-wrap').dataset.hover, 'false', '断连后悬停浮层必须收起');
  assert.equal(getEl('rp-mon-cpu-hdot').dataset.visible, 'false');
  assert.equal(getEl('rp-mon-cpu-tt').getAttribute('aria-hidden'), 'true');
});

test('#4 旧数据(无 ts / 无 memUsedMB)安全降级:不伪造时间也不伪造 GB', async () => {
  // 1) 旧 Array 队列只有 CPU 值:时间轴整行隐藏,浮层省略时间行但仍可读值
  const legacyCtx = await createMonitorModule();
  seedChartHost(legacyCtx, { n: 3, legacy: true });
  legacyCtx.mod.renderMonitorDrawer();
  assert.equal(legacyCtx.getEl('rp-mon-cpu-axis').dataset.axis, 'empty', '旧队列没有 ts 就不显示时间轴');
  assert.equal(legacyCtx.getEl('rp-mon-cpu-axis-end').textContent, '');
  legacyCtx.getEl('rp-mon-cpu-wrap').listeners.get('pointermove')({ clientX: 140 });
  const legacyHtml = legacyCtx.getEl('rp-mon-cpu-tt').innerHTML;
  assert.ok(legacyHtml.includes('20.0%'), '值仍可读');
  assert.ok(!legacyHtml.includes('rp-mon-tt-time'), '无 ts 时不得凭空造时间行');

  // 2) 有 ts 但没有当帧 memUsedMB / memTotalMB:内存浮层只给占用率
  const noMemCtx = await createMonitorModule();
  seedChartHost(noMemCtx, { n: 3, withMemDetail: false });
  noMemCtx.mod.renderMonitorDrawer();
  assert.equal(noMemCtx.getEl('rp-mon-mem-axis').dataset.axis, 'three', '有 ts 时时间轴照常');
  noMemCtx.getEl('rp-mon-mem-wrap').listeners.get('pointermove')({ clientX: 140 });
  const noMemHtml = noMemCtx.getEl('rp-mon-mem-tt').innerHTML;
  assert.ok(noMemHtml.includes('50.0%'));
  assert.ok(!noMemHtml.includes('已用'), '缺当帧已用内存时降级,绝不拿比例伪造 GB');
});

test('#4 旧 Array 队列升级后各图按自己的点数对齐 ts / memUsedMB(不错位)', async () => {
  const ctx = await createMonitorModule();
  const { mod, state, getEl } = ctx;
  // 旧格式只存 CPU:升级成对象后 cpu 会被补齐到 3 帧,mem / net 只有新采的那 1 帧
  state.metricHistory.set('sess-1', [10, 20]);
  state.sessions.set('sess-1', { sessionId: 'sess-1', status: 'connected', host: hostOf('h-l', 'legacy-01', '10.0.1.51') });
  const now = chartTs(2);
  mod.recordSessionMetrics('sess-1', {
    cpuPct: 30, memPct: 55, rxBps: 20480, txBps: 4096, memUsedMB: 8960, memTotalMB: 16384, ts: now,
  });
  state.metrics.set('sess-1', {
    supported: true, cpuPct: 30, memPct: 55, memUsedMB: 8960, memTotalMB: 16384,
    diskPct: 50, diskUsedGB: 50, diskTotalGB: 100, rxBps: 20480, txBps: 4096, latencyMs: 20,
  });
  mod.renderMonitorDrawer();

  const hist = state.metricHistory.get('sess-1');
  assert.deepEqual([...hist.cpu], [10, 20, 30], 'cpu 保留旧 2 帧 + 新 1 帧');
  assert.deepEqual([...hist.mem], [55], 'mem 只有新采的那 1 帧');
  assert.deepEqual([...hist.ts], [null, null, now], 'ts 按 cpu 长度补 null 对齐');

  // 每张图的刻度必须配自己的点数:mem / net 只有 1 点 → single 且显示「这一帧」的时间,
  // 不能拿全局 tsHist[0](=null)去当它们的起点。
  assert.equal(getEl('rp-mon-mem-axis').dataset.axis, 'single', 'mem 只有 1 点 → single');
  assert.equal(getEl('rp-mon-mem-axis-end').textContent, mod.fmtTimeHMS(now), 'mem 右端是本帧时间');
  assert.equal(getEl('rp-mon-net-axis').dataset.axis, 'single', 'net 只有 1 点 → single');
  assert.equal(getEl('rp-mon-net-axis-end').textContent, mod.fmtTimeHMS(now), 'net 右端是本帧时间');

  // 悬停 mem:必须读得出本帧时间与已用/可用 GB(旧实现这里读到 ts[0]=null、memUsedMB[0]=null)
  getEl('rp-mon-mem-wrap').listeners.get('pointermove')({ clientX: 180 });
  const memHtml = getEl('rp-mon-mem-tt').innerHTML;
  assert.ok(memHtml.includes(mod.fmtTimeHMS(now)), 'mem 浮层显示本帧时间');
  assert.ok(memHtml.includes('55.0%'));
  assert.ok(memHtml.includes('已用 8.8GB'), 'mem 浮层按本帧 memUsedMB 换算已用');
  assert.ok(memHtml.includes('可用 7.3GB'), 'mem 浮层按本帧总量换算可用');

  // 悬停 net:同样读得出本帧时间与速率
  getEl('rp-mon-net-wrap').listeners.get('pointermove')({ clientX: 180 });
  const netHtml = getEl('rp-mon-net-tt').innerHTML;
  assert.ok(netHtml.includes(mod.fmtTimeHMS(now)), 'net 浮层显示本帧时间');
  assert.ok(netHtml.includes('20KB/s') && netHtml.includes('4KB/s'));
});

test('#4 单侧网络历史:两条曲线等长对齐可悬停,缺的一侧高亮点收起', async () => {
  // 1) 只有 ↑ 历史:↓ 侧补同长度 0 画线,但明细里给「–」而不是伪造成 0 B/s
  let ctx = await createMonitorModule();
  let { mod, state, getEl } = ctx;
  state.sessions.set('sess-1', { sessionId: 'sess-1', status: 'connected', host: hostOf('h-n', 'net-01', '10.0.1.61') });
  state.metricHistory.set('sess-1', {
    cpu: [10, 20, 30], mem: [40, 45, 50], rx: [], tx: [1024, 2048, 3072],
    ts: [chartTs(0), chartTs(1), chartTs(2)], memUsedMB: [null, null, null], memTotalMB: null,
  });
  state.metrics.set('sess-1', {
    supported: true, cpuPct: 30, memPct: 50, memUsedMB: null, memTotalMB: null,
    diskPct: 50, diskUsedGB: 50, diskTotalGB: 100, rxBps: 0, txBps: 3072, latencyMs: 20,
  });
  mod.renderMonitorDrawer();

  assert.equal(getEl('rp-mon-net-axis').dataset.axis, 'three', 'net 历史 3 帧 → 起/中/终');
  assert.equal(getEl('rp-mon-net-axis-end').textContent, mod.fmtTimeHMS(chartTs(2)));

  // clientX=140 → idx=1:能吸附到中间那一帧,不会锁死在 idx=0
  const netWrap = getEl('rp-mon-net-wrap');
  netWrap.listeners.get('pointermove')({ clientX: 140 });
  const netHtml = getEl('rp-mon-net-tt').innerHTML;
  assert.ok(netHtml.includes(mod.fmtTimeHMS(chartTs(1))), '吸附到第 2 帧的时间');
  assert.ok(netHtml.includes('2KB/s'), '↑ 读到 tx[1]=2048');
  assert.ok(netHtml.includes('–'), '↓ 侧整段没历史 → 显示「–」,不伪造 0 B/s');
  assert.equal(getEl('rp-mon-net-hdot-tx').dataset.visible, 'true');
  assert.equal(getEl('rp-mon-net-hdot-rx').dataset.visible, 'false', '↓ 这一帧没有真实数据 → 不画高亮点');

  // 2) 换成只有 ↓ 历史:上一次留下来的 ↑ 高亮点必须被显式收起
  ctx = await createMonitorModule();
  mod = ctx.mod; state = ctx.state; getEl = ctx.getEl;
  state.sessions.set('sess-1', { sessionId: 'sess-1', status: 'connected', host: hostOf('h-n', 'net-01', '10.0.1.61') });
  state.metricHistory.set('sess-1', {
    cpu: [10, 20, 30], mem: [40, 45, 50], rx: [1024, 2048, 3072], tx: [],
    ts: [chartTs(0), chartTs(1), chartTs(2)], memUsedMB: [null, null, null], memTotalMB: null,
  });
  state.metrics.set('sess-1', {
    supported: true, cpuPct: 30, memPct: 50, memUsedMB: null, memTotalMB: null,
    diskPct: 50, diskUsedGB: 50, diskTotalGB: 100, rxBps: 3072, txBps: 0, latencyMs: 20,
  });
  ctx.mod.renderMonitorDrawer();
  ctx.getEl('rp-mon-net-wrap').listeners.get('pointermove')({ clientX: 140 });
  assert.equal(ctx.getEl('rp-mon-net-hdot-tx').dataset.visible, 'false', '没有 ↑ 点就不得留 visible=true');
  assert.ok(ctx.getEl('rp-mon-net-tt').innerHTML.includes('2KB/s'), '↓ 值照常可读');
});

test('#4 容器不可见 / 数据清空时彻底清掉悬停态,新采样不会把它复活', async () => {
  const ctx = await createMonitorModule();
  const { mod, state, getEl } = ctx;
  seedChartHost(ctx, { n: 3 });
  mod.renderMonitorDrawer();

  const cpuWrap = getEl('rp-mon-cpu-wrap');
  cpuWrap.listeners.get('pointermove')({ clientX: 140 });
  assert.equal(cpuWrap.dataset.hover, 'true');

  // 面板收起 / 切到 AI 页签:图区宽度量到 0,浏览器不派发 pointerleave
  cpuWrap.getBoundingClientRect = () => ({ left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 });
  let hoverTrueWrites = 0;
  const rawDataset = cpuWrap.dataset;
  cpuWrap.dataset = new Proxy(rawDataset, {
    set(t, k, v) { if (k === 'hover' && v === 'true') hoverTrueWrites += 1; t[k] = v; return true; },
    get(t, k) { return t[k]; },
  });
  // 隐藏期间来一帧新采样
  mod.recordSessionMetrics('sess-1', {
    cpuPct: 40, memPct: 70, rxBps: 40 * 1024, txBps: 6 * 1024, memUsedMB: 8600, memTotalMB: 16384, ts: chartTs(3),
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

  // 恢复尺寸后也不会凭空的 clientX 自己复活(悬停态已被删除,必须重新 pointerenter)
  cpuWrap.getBoundingClientRect = () => ({ left: 100, top: 200, width: 80, height: 24, right: 180, bottom: 224 });
  mod.renderMonitorDrawer();
  assert.equal(cpuWrap.dataset.hover, 'false', '恢复尺寸后不得凭空复活悬停');

  // 数据清空(主机断连/历史被清)同样要删掉悬停态:再来新采样也不复活
  cpuWrap.listeners.get('pointermove')({ clientX: 140 });
  assert.equal(cpuWrap.dataset.hover, 'true');
  state.metricHistory.set('sess-1', { cpu: [], mem: [], rx: [], tx: [], ts: [], memUsedMB: [], memTotalMB: null });
  state.metrics.set('sess-1', {
    supported: true, cpuPct: null, memPct: null, memUsedMB: null, memTotalMB: null,
    diskPct: 50, diskUsedGB: 50, diskTotalGB: 100, rxBps: null, txBps: null, latencyMs: 20,
  });
  mod.renderMonitorDrawer();
  assert.equal(cpuWrap.dataset.hover, 'false', '数据清空后悬停浮层必须收起');

  // 数据回来了但没有指针:仍然保持收起
  mod.recordSessionMetrics('sess-1', { cpuPct: 20, memPct: 30, rxBps: 1024, txBps: 512, memUsedMB: 100, memTotalMB: 1000, ts: chartTs(4) });
  state.metrics.set('sess-1', {
    supported: true, cpuPct: 20, memPct: 30, memUsedMB: 100, memTotalMB: 1000,
    diskPct: 50, diskUsedGB: 50, diskTotalGB: 100, rxBps: 1024, txBps: 512, latencyMs: 20,
  });
  mod.renderMonitorDrawer();
  assert.equal(cpuWrap.dataset.hover, 'false', '新采样不得让已失效的悬停态自动复活');
});

test('#4 隐藏态浮层归位到图区左上角(不再撑宽卡组)', async () => {
  const ctx = await createMonitorModule();
  const { mod, getEl } = ctx;
  seedChartHost(ctx, { n: 3 });
  mod.renderMonitorDrawer();
  const tt = getEl('rp-mon-cpu-tt');
  tt.offsetWidth = 120; tt.offsetHeight = 40;
  getEl('rp-mon-cpu-wrap').listeners.get('pointermove')({ clientX: 180 });
  assert.notEqual(tt.style.left, '0px', '悬停时浮层有真实定位');

  getEl('rp-mon-cpu-wrap').listeners.get('pointerleave')();
  assert.equal(tt.style.left, '0px', '收起时 left 必须归位(否则变窄后 stale 盒撑宽卡组)');
  assert.equal(tt.style.top, '0px', '收起时 top 必须归位');
  assert.equal(tt.getAttribute('aria-hidden'), 'true');
});
