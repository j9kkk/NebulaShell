// 代码复用专项回归测试（覆盖 reports/code-review-eddff65/reuse-review.md 01–07、14、15）：
// 01) canAcceptSessionMetrics 纯函数 + monitor/store.js 兼容分支 + entry/ipc-listeners.js 入口一致
// 02) ai-tool-presentation.js 共享 TOOL_ICONS / PATH_TOOLS（含 thinking 图标与未知工具回退）
// 03) desktop-geometry.js 共享 fitRect / desktopPoint（高分屏、黑边、1:1 原生、零尺寸、四角与 RDP/VNC 协议分离）
// 04) createFrameState() 每窗格独立帧队列/解压队列/异步链，跨窗格交错推帧与重置完全隔离
// 05) sftp/state.js formatModeOctal 被 sftp/list.js 复用（0000/0755/4755 与含文件类型位）
// 06) ai-thread-store.js formatBytes 被 ai-composer/popovers.js 复用（负数/非有限值/10 KiB 精度切换，保留编辑器与监控各自单位）
// 07) ai/stream.js aiSealThinking 委托 finalizeThinking（纯思考、正文先到后收尾、重复结束）
// 14) terminal/layout.js insertPaneIntoLayout（空树、根叶子、深层节点、失效锚点，以及 session/split 各自锚点回退与 0.5/0.62 比例）
// 15) desktop-resize.js 统一观察/防抖/销毁（连续拖动、等待期间销毁、重新绑定，仅 RDP 发起远端分辨率更新）
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDom, FakeEvent, loadModule } from './helpers/vm-module-loader.mjs';
import { canAcceptSessionMetrics } from '../src/shared/session-metrics.js';
import { TOOL_ICONS, PATH_TOOLS, toolIconName } from '../src/shared/ai-tool-presentation.js';
import { fitRect, desktopPoint } from '../src/modules/desktop-geometry.js';
import { formatBytes } from '../src/shared/ai-thread-store.js';
import { fmtBytes as formatRemoteEditorBytes } from '../src/shared/remote-editor-text.js';
import { fmtBytes as fmtMonitorRate } from '../src/modules/monitor/format.js';

const plain = (value) => JSON.parse(JSON.stringify(value));

/* ==================== 01: 监控采样归属判定 ==================== */

test('01: canAcceptSessionMetrics 覆盖旧代迟到、手动断开、同代首帧早于连接态与缺少代次', () => {
  // 无会话 / 无采样 / 手动断开
  assert.equal(canAcceptSessionMetrics(null, { cpuPct: 1 }), false);
  assert.equal(canAcceptSessionMetrics({ status: 'connected', connectionEpoch: 2 }, null), false);
  assert.equal(
    canAcceptSessionMetrics({ status: 'connected', connectionEpoch: 2, manualDisconnect: true }, { connectionEpoch: 2 }),
    false,
  );

  // 旧代迟到（即使会话已 connected）
  assert.equal(
    canAcceptSessionMetrics({ status: 'connected', connectionEpoch: 3 }, { connectionEpoch: 2 }),
    false,
  );

  // 断开/错误态一律拒绝（即便代次一致）
  for (const status of ['disconnected', 'error', 'closed']) {
    assert.equal(
      canAcceptSessionMetrics({ status, connectionEpoch: 4 }, { connectionEpoch: 4 }),
      false,
      `status=${status} 应拒绝`,
    );
  }

  // connecting 仅放行同代首帧（早于 ssh:status 到达）
  assert.equal(
    canAcceptSessionMetrics({ status: 'connecting', connectionEpoch: 5 }, { connectionEpoch: 5 }),
    true,
  );
  assert.equal(
    canAcceptSessionMetrics({ status: 'connecting', connectionEpoch: 5 }, { connectionEpoch: 4 }),
    false,
  );
  assert.equal(
    canAcceptSessionMetrics({ status: 'connecting', connectionEpoch: 5 }, {}),
    false,
    'connecting 缺少事件代次时不得放行',
  );
  assert.equal(
    canAcceptSessionMetrics({ status: 'connecting' }, { connectionEpoch: 5 }),
    false,
    'connecting 会话缺少代次时不得放行',
  );

  // connected 缺少代次（旧后端/测试兼容）允许放行
  assert.equal(canAcceptSessionMetrics({ status: 'connected', connectionEpoch: 5 }, {}), true);
  assert.equal(canAcceptSessionMetrics({ status: 'connected' }, {}), true);

  // status 缺省的轻量会话对象兼容：无冲突代次放行，代次不符拒绝
  assert.equal(canAcceptSessionMetrics({ connectionEpoch: 7 }, { connectionEpoch: 7 }), true);
  assert.equal(canAcceptSessionMetrics({ connectionEpoch: 7 }, {}), true);
  assert.equal(canAcceptSessionMetrics({ connectionEpoch: 7 }, { connectionEpoch: 6 }), false);
});

test('01: monitor/store.js 保留导出与无会话无代次兼容分支，ipc-listeners.js 入口同步判定', async () => {
  const state = {
    sessions: new Map(),
    metrics: new Map(),
    metricHistory: new Map(),
  };
  let sharedMetricsInVm;
  const store = await loadModule('src/modules/monitor/store.js', {
    stubs: {
      'src/modules/core.js': { state },
    },
    onModule: (id, mod) => { if (id === 'src/shared/session-metrics.js') sharedMetricsInVm = mod; },
  });
  assert.equal(store.canAcceptSessionMetrics, sharedMetricsInVm.canAcceptSessionMetrics, 'store 必须原样再导出共享纯函数');

  // 兼容分支：无会话且无 connectionEpoch 时直接写入仍放行
  const legacySample = { cpuPct: 12, memPct: 30, rxBps: 100, txBps: 50, ts: 1000 };
  const legacySeries = store.recordSessionMetrics('legacy-s1', legacySample);
  assert.ok(legacySeries && legacySeries.cpu.length === 1);

  // 无会话但带 connectionEpoch 时拒绝，防止重建已关闭会话
  const orphanWithEpoch = { cpuPct: 50, memPct: 50, connectionEpoch: 2, ts: 2000 };
  assert.equal(store.recordSessionMetrics('closed-s2', orphanWithEpoch), null);
  assert.equal(state.metricHistory.has('closed-s2'), false);

  // 有会话且处于 connecting + 同代首帧时通过；旧代迟到时拒绝
  state.sessions.set('s3', { sessionId: 's3', host: { id: 'h3' }, status: 'connecting', connectionEpoch: 9 });
  assert.equal(store.recordSessionMetrics('s3', { cpuPct: 10, connectionEpoch: 8, ts: 3000 }), null);
  const accepted = store.recordSessionMetrics('s3', { cpuPct: 22, connectionEpoch: 9, ts: 3001 });
  assert.ok(accepted && accepted.cpu[0] === 22);

  // 验证 ipc-listeners.js 的 ssh:metrics 监听走同一规则
  const ipcHandlers = new Map();
  const recorded = [];
  const ipcState = {
    sessions: new Map([
      ['s-conn', { sessionId: 's-conn', status: 'connecting', connectionEpoch: 4 }],
      ['s-manual', { sessionId: 's-manual', status: 'connected', connectionEpoch: 4, manualDisconnect: true }],
    ]),
    metrics: new Map(),
    tabs: new Map(),
    activeId: null,
  };
  const noop = () => {};
  const dummyEl = () => ({ addEventListener: noop, classList: { add: noop, remove: noop, toggle: noop, contains: () => false }, dataset: {}, style: {} });
  const ipcMod = await loadModule('src/modules/entry/ipc-listeners.js', {
    stubs: {
      'src/modules/core.js': { $: dummyEl, api: async () => ({}), bindMenuButton: noop, copyText: noop, hasOpenModal: () => false, state: ipcState, toast: noop },
      'src/modules/interaction.js': { isDocumentSelectAll: () => false, isEditableTarget: () => false },
      'src/modules/commands.js': { executeCommand: noop },
      'src/modules/terminal.js': {
        activateSessionById: noop, activateTab: noop, bindSelectionExplain: noop, closeTermSearch: noop,
        enqueueSshData: noop, flushSshData: noop, handleSessionStatus: noop, openLogFolder: noop,
        toggleSessionRecord: noop, updateStatusbar: noop, updateTab: noop,
      },
      'src/modules/ai.js': {
        aiFinishHolder: noop, aiMarkNewContent: noop, aiSealThinking: noop, aiShowThinking: noop, aiStickScroll: noop,
        aiTouchRequest: noop, appendToThreadView: noop, clearBubbleState: noop, closeAiDrawer: noop,
        cycleAiReasoningEffort: noop, findRequestHolder: () => null, flushThinking: noop, markBubbleStreaming: noop,
        newAiThread: noop, openDrawerMoreMenu: noop, openDrawerFilterMenu: noop, renderAiDrawer: noop,
        requestBatchDelete: noop, scheduleDrawerSearch: noop, setAiBody: noop, setAiDrawerFilter: noop,
        setBatchMode: noop, activeAiThread: () => null, toggleAiDrawer: noop,
      },
      'src/modules/ai-reference.js': { referenceMetricsForHost: () => null },
      'src/modules/ai-agent-ui.js': { routeToolOutput: noop },
      'src/modules/ai-agent-run.js': { redrawTargetMenu: noop, refreshAgentHostBar: noop },
      'src/modules/ai-links.js': { clearThreadLinks: noop, handleLinkSessionStatus: noop, setLinkLatency: noop, setLinksChangeHandler: noop },
      'src/modules/monitor.js': {
        currentMonitorHost: () => null, openMonitorHost: noop, openMonitorOverview: noop,
        recordSessionMetrics: (id, m) => recorded.push([id, m]),
        refreshMonitorDiskUsage: noop, refreshMonitorPorts: noop,
        renderMonitorBar: noop, renderMonitorDrawer: noop, resetMonitorZoom: noop, sessionIdForHost: () => null,
        setMonitorPortsProto: noop, setMonitorPortsQuery: noop,
        setMonitorQuery: noop, setMonitorRange: noop, setMonitorSort: noop,
        toggleMonitorManualGroup: noop, toggleMonitorPorts: noop, toggleMonitorSwitcher: noop,
      },
      'src/modules/sftp.js': { focusedFilePane: () => null, routeProgress: noop, selectAllEntries: noop, syncFilePanesForSession: noop },
      'src/modules/right-panel.js': { rightTabShown: () => false, toggleRightTab: noop },
      'src/modules/keymap.js': { appShortcutOf: () => null, digitOf: () => null, matchAction: () => false },
      'src/modules/entry/command-registry.js': { sessionMoreItems: () => [], confirmAppClose: noop },
    },
    globals: {
      window: {
        nebula: { on: (ch, fn) => ipcHandlers.set(ch, fn), off: noop },
        addEventListener: noop,
        dispatchEvent: noop,
      },
      document: { addEventListener: noop, querySelector: () => null, body: { classList: { contains: () => false } } },
    },
  });
  ipcMod.bindIpcListeners();
  const onMetrics = ipcHandlers.get('ssh:metrics');
  assert.equal(typeof onMetrics, 'function');

  onMetrics({ sessionId: 's-conn', connectionEpoch: 3, cpuPct: 1 }); // 旧代拒绝
  onMetrics({ sessionId: 's-conn', cpuPct: 2 }); // connecting 无代次拒绝
  onMetrics({ sessionId: 's-manual', connectionEpoch: 4, cpuPct: 3 }); // 手动断开拒绝
  onMetrics({ sessionId: 'missing', cpuPct: 4 }); // 缺失会话拒绝
  onMetrics({ sessionId: 's-conn', connectionEpoch: 4, cpuPct: 5 }); // 同代首帧放行

  assert.equal(recorded.length, 1);
  assert.equal(recorded[0][0], 's-conn');
  assert.equal(recorded[0][1].cpuPct, 5);
  assert.equal(ipcState.metrics.get('s-conn')?.cpuPct, 5);
  assert.equal(ipcState.metrics.has('missing'), false);
});

/* ==================== 02: AI 工具展示元数据 ==================== */

test('02: 实时与历史视图共用 own-property 图标函数（兼容无 Object.hasOwn 老 WebView），阻断原型键并保留历史 thinking 特例', async () => {
  const dom = createFakeDom();
  // 模拟缺少 Object.hasOwn 的老版本 WebView（ES2022 之前）
  const legacyObject = new Proxy(Object, {
    get(target, prop, receiver) {
      if (prop === 'hasOwn') return undefined;
      return Reflect.get(target, prop, receiver);
    },
    has(target, prop) {
      if (prop === 'hasOwn') return false;
      return Reflect.has(target, prop);
    },
  });
  const legacyGlobals = { ...dom.globals, Object: legacyObject };

  let sharedPresentationInVm;
  const uiDom = await loadModule('src/modules/ai-agent-ui/dom.js', {
    stubs: {
      'src/shared/icons.js': { icon: (name) => `<i data-icon="${name}"></i>` },
      'src/modules/core.js': { $: () => null },
    },
    globals: legacyGlobals,
    onModule: (id, mod) => { if (id === 'src/shared/ai-tool-presentation.js') sharedPresentationInVm = mod; },
  });
  const stepAdapter = await loadModule('src/modules/ai-agent-ui/step-adapter.js', {
    stubs: {
      'src/shared/icons.js': { icon: (name) => `<i data-icon="${name}"></i>` },
      'src/modules/ai/diff-chips.js': { summarizeEditDiff: () => null },
      'src/modules/core.js': { $: () => null, api: async () => ({}), copyText: async () => true },
      'src/modules/core/motion.js': { setFoldOpen: () => {} },
      'src/modules/ai-agent-ui/confirm-cards.js': { createConfirmCards: () => ({}) },
    },
    globals: legacyGlobals,
  });
  const turnDom = await loadModule('src/modules/ai/turn-dom.js', {
    stubs: {
      'src/modules/ai/bridge.js': { aiBridge: {} },
      'src/modules/ai/diff-chips.js': { renderTurnDiffChips: () => {} },
      'src/modules/core.js': { $: () => null, copyText: () => {}, state: {}, toast: () => {} },
      'src/modules/core/motion.js': { setFoldOpen: () => {} },
      'src/shared/icons.js': { icon: (name) => `<i data-icon="${name}"></i>` },
    },
    globals: legacyGlobals,
  });

  // 共享同一元数据与兼容查表函数引用
  assert.equal(uiDom.TOOL_ICONS, sharedPresentationInVm.TOOL_ICONS);
  assert.equal(uiDom.PATH_TOOLS, sharedPresentationInVm.PATH_TOOLS);
  assert.equal(uiDom.toolIconName, sharedPresentationInVm.toolIconName);
  assert.deepEqual(plain(uiDom.TOOL_ICONS), TOOL_ICONS);
  assert.deepEqual([...uiDom.PATH_TOOLS].sort(), [...PATH_TOOLS].sort());

  // 10 个工具在实时与历史两条路径上图标完全一致
  const expectedTools = [
    ['exec', 'terminal'],
    ['read_terminal', 'terminal'],
    ['read_file', 'file'],
    ['tail_file', 'file'],
    ['search_file', 'search'],
    ['list_dir', 'folder'],
    ['file_size', 'info'],
    ['read_journal', 'listChecks'],
    ['host_info', 'info'],
    ['edit_file', 'file'],
  ];
  assert.equal(Object.keys(TOOL_ICONS).length, 10);
  const mounted = [];
  const adapter = stepAdapter.createAgentAdapter({ mount: (node) => mounted.push(node) });
  for (const [tool, iconName] of expectedTools) {
    assert.equal(toolIconName(tool), iconName);
    assert.equal(uiDom.toolIconName(tool), iconName);
    assert.equal(turnDom.stepIconName(tool), iconName);
    mounted.length = 0;
    adapter.stepStart({ id: `ok-${tool}`, tool, args: {} });
    assert.equal(
      mounted[0]?.querySelector('.ai-step-ico-tool')?.innerHTML,
      `<i data-icon="${iconName}"></i>`,
      `实时视图 ${tool} 应渲染 ${iconName}`,
    );
  }

  // 未知工具、空值与 Object.prototype 原型键（constructor/toString/valueOf/hasOwnProperty/__proto__）在实时/历史均回退 file
  const fallbackKeys = ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__', 'unknown_tool', '', null, undefined];
  for (const key of fallbackKeys) {
    assert.equal(toolIconName(key), 'file', `toolIconName(${String(key)}) 应回退 file`);
    assert.equal(uiDom.toolIconName(key), 'file', `uiDom.toolIconName(${String(key)}) 应回退 file`);
    assert.equal(turnDom.stepIconName(key), 'file', `stepIconName(${String(key)}) 应回退 file`);
    mounted.length = 0;
    adapter.stepStart({ id: `fb-${String(key)}`, tool: key, args: {} });
    assert.equal(
      mounted[0]?.querySelector('.ai-step-ico-tool')?.innerHTML,
      '<i data-icon="file"></i>',
      `实时 step-adapter 对 ${String(key)} 应回退 file，不得取到原型属性`,
    );
  }

  // 历史专属 thinking 特例保留 brain，实时工具查表对 thinking 回退 file
  assert.equal(turnDom.stepIconName('thinking'), 'brain');
  assert.equal(toolIconName('thinking'), 'file');
  assert.equal(uiDom.toolIconName('thinking'), 'file');
  mounted.length = 0;
  adapter.stepStart({ id: 'live-thinking', tool: 'thinking', args: {} });
  assert.equal(mounted[0]?.querySelector('.ai-step-ico-tool')?.innerHTML, '<i data-icon="file"></i>');

  // 6 个路径类工具集合一致，且历史步骤节点为路径工具添加 is-path，思考行渲染 brain 图标
  assert.deepEqual(
    [...PATH_TOOLS].sort(),
    ['edit_file', 'file_size', 'list_dir', 'read_file', 'search_file', 'tail_file'],
  );
  const pathItem = turnDom.createStepItem({ tool: 'read_file', path: '/etc/nginx/conf.d/default.conf', status: 'ok' });
  const execItem = turnDom.createStepItem({ tool: 'exec', command: 'uptime', status: 'ok' });
  const protoItem = turnDom.createStepItem({ tool: 'constructor', command: 'x', status: 'ok' });
  const thinkItem = turnDom.createThinkingItem({ text: '分析中', durationMs: 1200 });
  assert.equal(pathItem.querySelector('.ai-step-preview')?.classList.contains('is-path'), true);
  assert.equal(execItem.querySelector('.ai-step-preview')?.classList.contains('is-path'), false);
  assert.equal(protoItem.querySelector('.ai-step-ico-tool')?.innerHTML, '<i data-icon="file"></i>');
  assert.match(thinkItem.querySelector('.ai-step-ico-tool')?.innerHTML || '', /data-icon="brain"/);
});

/* ==================== 03: 桌面几何与坐标逆变换 ==================== */

test('03: desktop-geometry 覆盖高分屏、黑边、原生 1:1、零尺寸与四角边界', async () => {
  // 1) 高分屏 2x DPR（无黑边）：CSS 640x400，Canvas 1280x800，远端 1280x800
  const hidpiPane = {
    desktop: { width: 1280, height: 800 },
    canvas: {
      width: 1280,
      height: 800,
      getBoundingClientRect: () => ({ left: 100, top: 50, width: 640, height: 400 }),
    },
  };
  assert.deepEqual(fitRect(hidpiPane), { scale: 1, ox: 0, oy: 0 });
  assert.deepEqual(desktopPoint(hidpiPane, { clientX: 100, clientY: 50 }), { x: 0, y: 0 });
  assert.deepEqual(desktopPoint(hidpiPane, { clientX: 420, clientY: 250 }), { x: 640, y: 400 });
  assert.deepEqual(desktopPoint(hidpiPane, { clientX: 740, clientY: 450 }), { x: 1279, y: 799 });
  assert.deepEqual(desktopPoint(hidpiPane, { clientX: 0, clientY: 0 }), { x: 0, y: 0 });
  assert.deepEqual(desktopPoint(hidpiPane, { clientX: 9999, clientY: 9999 }), { x: 1279, y: 799 });

  // 2) 左右黑边（宽画布放窄桌面）：CSS/Canvas 1000x500，远端 800x600
  // scale = 500/600 = 5/6, content width = 666.6667, ox = 166.6667, oy = 0
  const pillarbox = {
    desktop: { width: 800, height: 600 },
    canvas: {
      width: 1000,
      height: 500,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 500 }),
    },
  };
  const pbFit = fitRect(pillarbox);
  assert.ok(Math.abs(pbFit.scale - 5 / 6) < 1e-6);
  assert.ok(Math.abs(pbFit.ox - (1000 - 800 * pbFit.scale) / 2) < 1e-6);
  assert.equal(pbFit.oy, 0);
  assert.deepEqual(desktopPoint(pillarbox, { clientX: 10, clientY: 250 }), { x: 0, y: 300 }, '左黑边夹紧到 x=0');
  assert.deepEqual(desktopPoint(pillarbox, { clientX: 990, clientY: 250 }), { x: 799, y: 300 }, '右黑边夹紧到 x=799');
  assert.deepEqual(desktopPoint(pillarbox, { clientX: 500, clientY: 250 }), { x: 400, y: 300 }, '画面中心无偏移');

  // 3) 上下黑边（高画布放宽桌面）：CSS/Canvas 600x900，远端 1200x600
  // scale = 0.5, content height = 300, ox = 0, oy = 300
  const letterbox = {
    desktop: { width: 1200, height: 600 },
    canvas: {
      width: 600,
      height: 900,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 600, height: 900 }),
    },
  };
  assert.deepEqual(fitRect(letterbox), { scale: 0.5, ox: 0, oy: 300 });
  assert.deepEqual(desktopPoint(letterbox, { clientX: 300, clientY: 100 }), { x: 600, y: 0 }, '上黑边夹紧到 y=0');
  assert.deepEqual(desktopPoint(letterbox, { clientX: 300, clientY: 800 }), { x: 600, y: 599 }, '下黑边夹紧到 y=599');
  assert.deepEqual(desktopPoint(letterbox, { clientX: 300, clientY: 450 }), { x: 600, y: 300 });

  // 4) 原生 1:1 比例（scaleFit=false，2x DPR）：CSS 1280x800，Canvas 2560x1600，远端 1280x800
  const nativePane = {
    view: { scaleFit: false },
    desktop: { width: 1280, height: 800 },
    canvas: {
      width: 2560,
      height: 1600,
      getBoundingClientRect: () => ({ left: 20, top: 10, width: 1280, height: 800 }),
    },
  };
  assert.deepEqual(fitRect(nativePane), { scale: 2, ox: 0, oy: 0 });
  assert.deepEqual(desktopPoint(nativePane, { clientX: 20 + 640, clientY: 10 + 400 }), { x: 640, y: 400 });
  assert.deepEqual(desktopPoint(nativePane, { clientX: 20 + 1279, clientY: 10 + 799 }), { x: 1279, y: 799 });

  // 5) 零尺寸、负尺寸、非有限值与缺失字段显式返回 null（不伪造原点）
  assert.equal(desktopPoint({ desktop: { width: 0, height: 0 }, canvas: { width: 100, height: 100, getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }) } }, { clientX: 50, clientY: 50 }), null);
  assert.equal(desktopPoint({ desktop: { width: 1280, height: 0 }, canvas: { width: 100, height: 100, getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }) } }, { clientX: 50, clientY: 50 }), null);
  assert.equal(desktopPoint({ desktop: { width: 1280, height: 800 }, canvas: { width: 1280, height: 800, getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }) } }, { clientX: 50, clientY: 50 }), null);
  assert.equal(desktopPoint({ desktop: { width: 1280, height: 800 }, canvas: { width: 0, height: 0, getBoundingClientRect: () => ({ left: 0, top: 0, width: 640, height: 400 }) } }, { clientX: 50, clientY: 50 }), null);
  assert.equal(desktopPoint({ desktop: { width: -10, height: 800 }, canvas: { width: 640, height: 400, getBoundingClientRect: () => ({ left: 0, top: 0, width: 640, height: 400 }) } }, { clientX: 50, clientY: 50 }), null);
  assert.equal(desktopPoint({ desktop: { width: 1280, height: 800 }, canvas: { width: 640, height: 400, getBoundingClientRect: () => ({ left: 0, top: 0, width: NaN, height: 400 }) } }, { clientX: 50, clientY: 50 }), null);
  assert.equal(desktopPoint({ desktop: { width: 1280, height: 800 }, canvas: null }, { clientX: 50, clientY: 50 }), null);
  assert.equal(desktopPoint(hidpiPane, null), null);
  assert.equal(desktopPoint(hidpiPane, { clientX: NaN, clientY: 100 }), null);
});

test('03: VNC 保留 vncDesktopPoint 原导出，且 RDP/VNC 共用坐标变换并各自编码按键', async () => {
  const rdpInputs = [];
  const dom = createFakeDom();
  const rdpInputMod = await loadModule('src/modules/rdp/input.js', {
    stubs: {
      'src/modules/core.js': { api: async (ch, payload) => { rdpInputs.push([ch, payload]); } },
    },
    globals: {
      ...dom.globals,
      requestAnimationFrame: (fn) => { fn(); return 1; },
      cancelAnimationFrame: () => {},
    },
  });
  const vncMod = await loadModule('src/modules/vnc.js', {
    stubs: {
      'src/modules/core.js': {
        $: () => null,
        api: async () => ({}),
        copyText: async () => true,
        showCtxMenu: () => {},
        state: { tabs: new Map(), activeTabId: null },
        toast: () => {},
      },
      'src/shared/icons.js': { icon: () => '' },
    },
    globals: dom.globals,
  });

  // 保留原导出且指向同一坐标换算逻辑
  const samplePane = {
    desktop: { width: 1000, height: 500 },
    canvas: {
      width: 1000,
      height: 1000,
      getBoundingClientRect: () => ({ left: 10, top: 20, width: 500, height: 500 }),
    },
  };
  const ev = { clientX: 260, clientY: 270 };
  assert.deepEqual(plain(vncMod.vncDesktopPoint(samplePane, ev)), desktopPoint(samplePane, ev));

  // RDP 鼠标按下走同一坐标换算，按键编码保持 XT Set 1 扫描码（与 VNC X11 KeySym 独立）
  const surface = dom.document.createElement('div');
  const rdpPane = {
    sessionId: 'rdp-s1',
    readOnly: false,
    surface,
    canvas: samplePane.canvas,
    desktop: samplePane.desktop,
    lastPos: { x: 0, y: 0 },
    wheelAcc: 0,
  };
  rdpInputMod.bindRdpInput(rdpPane);
  surface.dispatchEvent(new FakeEvent('mousedown', { button: 0, clientX: 260, clientY: 270 }));
  assert.deepEqual(plain(rdpInputs[0]), [
    'rdp:input',
    { sessionId: 'rdp-s1', input: { kind: 'mouse_button', button: 0, pressed: true, x: 500, y: 250 } },
  ]);
  assert.equal(rdpInputMod.scancodeFor('KeyA'), 0x1e);
  assert.equal(vncMod.keysymForEvent({ code: 'KeyA', key: 'a' }), 0x61);
});

test('03: RDP 无效尺寸跳过按下/移动/滚轮，已按下时在最后有效位置释放且避免重复/幽灵释放', async () => {
  const rdpInputs = [];
  const dom = createFakeDom();
  let rafCount = 0;
  const rdpInputMod = await loadModule('src/modules/rdp/input.js', {
    stubs: {
      'src/modules/core.js': { api: async (ch, payload) => { rdpInputs.push([ch, payload]); } },
    },
    globals: {
      ...dom.globals,
      requestAnimationFrame: (fn) => { rafCount += 1; fn(); return rafCount; },
      cancelAnimationFrame: () => {},
    },
  });

  let rect = { left: 0, top: 0, width: 0, height: 0 };
  const surface = dom.document.createElement('div');
  const pane = {
    sessionId: 'rdp-zero',
    readOnly: false,
    surface,
    canvas: { width: 0, height: 0, getBoundingClientRect: () => rect },
    desktop: { width: 0, height: 0 },
    lastPos: { x: 12, y: 34 },
    wheelAcc: 0,
  };
  rdpInputMod.bindRdpInput(pane);

  // 1) 初始零尺寸：按下、移动、滚轮和未按下的抬起全部跳过，不发原点点击、不污染 lastPos/wheelAcc
  surface.dispatchEvent(new FakeEvent('mousedown', { button: 0, clientX: 50, clientY: 50 }));
  surface.dispatchEvent(new FakeEvent('mousemove', { clientX: 80, clientY: 90 }));
  surface.dispatchEvent(new FakeEvent('wheel', { deltaY: 120, clientX: 50, clientY: 50 }));
  surface.dispatchEvent(new FakeEvent('mouseup', { button: 0, clientX: 50, clientY: 50 }));
  assert.equal(rdpInputs.length, 0);
  assert.equal(rafCount, 0);
  assert.equal(pane.wheelAcc, 0);
  assert.deepEqual(plain(pane.lastPos), { x: 12, y: 34 });

  // 2) 变为有效尺寸：按下左键并移动到新有效位置
  rect = { left: 0, top: 0, width: 1000, height: 500 };
  pane.canvas.width = 1000;
  pane.canvas.height = 500;
  pane.desktop = { width: 1000, height: 500 };

  surface.dispatchEvent(new FakeEvent('mousedown', { button: 0, clientX: 200, clientY: 100 }));
  surface.dispatchEvent(new FakeEvent('mousemove', { clientX: 450, clientY: 220 }));
  assert.deepEqual(plain(rdpInputs.map((x) => x[1].input)), [
    { kind: 'mouse_button', button: 0, pressed: true, x: 200, y: 100 },
    { kind: 'mouse_move', x: 450, y: 220 },
  ]);
  assert.deepEqual(plain(pane.lastPos), { x: 450, y: 220 });
  rdpInputs.length = 0;
  const rafBeforeInvalid = rafCount;

  // 3) 按住左键期间窗口缩到零尺寸：新的按下、移动、滚轮和未按下按钮的抬起均跳过
  rect = { left: 0, top: 0, width: 0, height: 0 };
  surface.dispatchEvent(new FakeEvent('mousemove', { clientX: 10, clientY: 10 }));
  surface.dispatchEvent(new FakeEvent('wheel', { deltaY: 120, clientX: 10, clientY: 10 }));
  surface.dispatchEvent(new FakeEvent('mousedown', { button: 2, clientX: 10, clientY: 10 }));
  surface.dispatchEvent(new FakeEvent('mouseup', { button: 2, clientX: 10, clientY: 10 }));
  assert.equal(rdpInputs.length, 0);
  assert.equal(rafCount, rafBeforeInvalid, '无效尺寸下不得调度 rAF');
  assert.equal(pane.wheelAcc, 0);
  assert.deepEqual(plain(pane.lastPos), { x: 450, y: 220 }, 'lastPos 保留最后有效坐标');

  // 4) 释放已按下的左键：在最后有效位置 (450, 220) 释放，避免卡键；再次释放不再重复发
  surface.dispatchEvent(new FakeEvent('mouseup', { button: 0, clientX: 0, clientY: 0 }));
  assert.deepEqual(plain(rdpInputs.map((x) => x[1].input)), [
    { kind: 'mouse_button', button: 0, pressed: false, x: 450, y: 220 },
  ]);
  rdpInputs.length = 0;
  surface.dispatchEvent(new FakeEvent('mouseup', { button: 0, clientX: 0, clientY: 0 }));
  assert.equal(rdpInputs.length, 0, '已释放后不得再次发送幽灵抬起');

  // 5) 有效尺寸下按下后失焦：blur 发送 release_all 并清空已按下记录，后续无效尺寸 mouseup 不重复释放
  rect = { left: 0, top: 0, width: 1000, height: 500 };
  surface.dispatchEvent(new FakeEvent('mousedown', { button: 2, clientX: 300, clientY: 150 }));
  surface.dispatchEvent(new FakeEvent('wheel', { deltaY: 120, clientX: 300, clientY: 150 }));
  surface.dispatchEvent(new FakeEvent('blur'));
  rect = { left: 0, top: 0, width: 0, height: 0 };
  surface.dispatchEvent(new FakeEvent('mouseup', { button: 2, clientX: 0, clientY: 0 }));
  assert.deepEqual(plain(rdpInputs.map((x) => x[1].input)), [
    { kind: 'mouse_button', button: 2, pressed: true, x: 300, y: 150 },
    { kind: 'wheel', vertical: true, delta: -120 },
    { kind: 'release_all' },
  ]);
});

test('03: VNC 无效尺寸跳过按下/移动/滚轮，已按下时在最后有效位置释放并维护 buttonMask', async () => {
  const vncInputs = [];
  const dom = createFakeDom();
  let rafCount = 0;
  const makeCanvas = () => {
    const c = dom.document.createElement('canvas');
    c.width = 0;
    c.height = 0;
    c.getContext = () => ({ clearRect() {}, drawImage() {}, putImageData() {} });
    return c;
  };
  const doc = {
    ...dom.document,
    createElement: (tag) => (tag === 'canvas' ? makeCanvas() : dom.document.createElement(tag)),
  };
  const vncMod = await loadModule('src/modules/vnc.js', {
    stubs: {
      'src/modules/core.js': {
        $: () => null,
        api: async (ch, payload) => {
          if (ch === 'vnc:input') vncInputs.push(payload.input);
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
      requestAnimationFrame: (fn) => { rafCount += 1; fn(); return rafCount; },
      cancelAnimationFrame: () => {},
    },
  });

  const pane = vncMod.createVncPaneState({ id: 'h-vnc', host: 'mac.local' });
  pane.el = doc.createElement('div');
  pane.sessionId = 'vnc-zero';
  pane.phase = 'connected';
  vncMod.buildVncPane(pane);

  let rect = { left: 0, top: 0, width: 0, height: 0 };
  pane.canvas.getBoundingClientRect = () => rect;
  pane.lastPos = { x: 11, y: 22 };

  // 1) 初始零尺寸：按下、移动、滚轮和未按下抬起全部跳过
  pane.surface.dispatchEvent(new FakeEvent('mousedown', { button: 0, clientX: 50, clientY: 50 }));
  pane.surface.dispatchEvent(new FakeEvent('mousemove', { clientX: 60, clientY: 70 }));
  pane.surface.dispatchEvent(new FakeEvent('wheel', { deltaY: -100, clientX: 50, clientY: 50 }));
  pane.surface.dispatchEvent(new FakeEvent('mouseup', { button: 0, clientX: 50, clientY: 50 }));
  assert.equal(vncInputs.length, 0);
  assert.equal(rafCount, 0);
  assert.equal(pane.buttonMask, 0);
  assert.deepEqual(plain(pane.lastPos), { x: 11, y: 22 });

  // 2) 有效尺寸：同时按下左键(1)和右键(4)并拖动到最后有效位置 (320, 180)
  rect = { left: 0, top: 0, width: 800, height: 400 };
  pane.canvas.width = 800;
  pane.canvas.height = 400;
  pane.desktop = { width: 800, height: 400 };

  pane.surface.dispatchEvent(new FakeEvent('mousedown', { button: 0, clientX: 100, clientY: 80 }));
  pane.surface.dispatchEvent(new FakeEvent('mousedown', { button: 2, clientX: 120, clientY: 90 }));
  pane.surface.dispatchEvent(new FakeEvent('mousemove', { clientX: 320, clientY: 180 }));
  assert.deepEqual(plain(vncInputs), [
    { kind: 'pointer', x: 100, y: 80, buttonMask: 1 },
    { kind: 'pointer', x: 120, y: 90, buttonMask: 5 },
    { kind: 'pointer', x: 320, y: 180, buttonMask: 5 },
  ]);
  assert.equal(pane.buttonMask, 5);
  vncInputs.length = 0;
  const rafBeforeInvalid = rafCount;

  // 3) 变为零尺寸：新的按下(中键)、移动、滚轮以及未按下中键的抬起全部跳过
  pane.desktop = { width: 0, height: 0 };
  pane.surface.dispatchEvent(new FakeEvent('mousedown', { button: 1, clientX: 5, clientY: 5 }));
  pane.surface.dispatchEvent(new FakeEvent('mousemove', { clientX: 5, clientY: 5 }));
  pane.surface.dispatchEvent(new FakeEvent('wheel', { deltaY: 100, clientX: 5, clientY: 5 }));
  pane.surface.dispatchEvent(new FakeEvent('mouseup', { button: 1, clientX: 5, clientY: 5 }));
  assert.equal(vncInputs.length, 0);
  assert.equal(rafCount, rafBeforeInvalid, '无效尺寸下不得调度 rAF');
  assert.equal(pane.buttonMask, 5);
  assert.deepEqual(plain(pane.lastPos), { x: 320, y: 180 });

  // 4) 依次释放已按下的左键和右键：都在最后有效位置 (320, 180) 释放，避免卡键
  pane.surface.dispatchEvent(new FakeEvent('mouseup', { button: 0, clientX: 0, clientY: 0 }));
  pane.surface.dispatchEvent(new FakeEvent('mouseup', { button: 2, clientX: 0, clientY: 0 }));
  pane.surface.dispatchEvent(new FakeEvent('mouseup', { button: 2, clientX: 0, clientY: 0 }));
  assert.deepEqual(plain(vncInputs), [
    { kind: 'pointer', x: 320, y: 180, buttonMask: 4 },
    { kind: 'pointer', x: 320, y: 180, buttonMask: 0 },
  ]);
  assert.equal(pane.buttonMask, 0);

  // 5) 恢复有效尺寸后滚轮正常成对发送
  vncInputs.length = 0;
  pane.desktop = { width: 800, height: 400 };
  pane.surface.dispatchEvent(new FakeEvent('wheel', { deltaY: -100, clientX: 250, clientY: 120 }));
  assert.deepEqual(plain(vncInputs), [
    { kind: 'pointer', x: 250, y: 120, buttonMask: vncMod.VNC_WHEEL_UP },
    { kind: 'pointer', x: 250, y: 120, buttonMask: 0 },
  ]);
});

/* ==================== 04: createFrameState 窗格状态隔离 ==================== */

test('04: createFrameState 每窗格独立，两个窗格交错推帧与重置互不影响', async () => {
  const dom = createFakeDom();
  const makeCanvas = () => ({
    width: 0,
    height: 0,
    style: {},
    getContext: () => ({
      imageSmoothingEnabled: false,
      imageSmoothingQuality: 'low',
      putImageData() {},
      clearRect() {},
      drawImage() {},
    }),
  });
  const doc = {
    ...dom.document,
    createElement: (tag) => (tag === 'canvas' ? makeCanvas() : dom.document.createElement(tag)),
  };
  const rafs = [];
  const pipeline = await loadModule('src/modules/desktop-pipeline.js', {
    globals: {
      ...dom.globals,
      document: doc,
      ImageData: class { constructor(data, width, height) { this.data = data; this.width = width; this.height = height; } },
      requestAnimationFrame: (fn) => { rafs.push(fn); return rafs.length; },
      cancelAnimationFrame: () => {},
    },
  });
  const rdpPaneMod = await loadModule('src/modules/rdp/pane.js', {
    stubs: {
      'src/modules/core.js': { $: () => null, api: async () => ({}), parseFpError: () => null, showCtxMenu: () => {}, state: { tabs: new Map() }, stripFpMark: (s) => s, toast: () => {} },
      'src/shared/icons.js': { icon: () => '' },
      'src/modules/rdp/input.js': { bindRdpInput: () => {} },
    },
    globals: { ...dom.globals, document: doc },
  });

  const paneA = rdpPaneMod.createRdpPaneState({ id: 'h1', host: '10.0.0.1' });
  const paneB = pipeline.createVncPaneState({ id: 'h2', host: '10.0.0.2' });

  // 独立引用
  assert.notEqual(paneA.frameQueue, paneB.frameQueue);
  assert.notEqual(paneA.frameInflateQueue, paneB.frameInflateQueue);
  assert.notEqual(paneA.frameChain, paneB.frameChain);

  const mkSurface = () => ({
    getBoundingClientRect: () => ({ width: 4, height: 4 }),
    classList: { toggle() {} },
  });
  for (const p of [paneA, paneB]) {
    p.surface = mkSurface();
    p.canvas = makeCanvas();
    p.ctx = p.canvas.getContext('2d');
  }

  const pkt = (fill, kind = pipeline.FRAME_KIND_FULL) => ({
    version: pipeline.FRAME_VERSION_RAW,
    rgb: false,
    compressed: false,
    kind,
    x: 0,
    y: 0,
    width: 2,
    height: 2,
    desktopWidth: 2,
    desktopHeight: 2,
    pixels: new Uint8Array(16).fill(fill),
  });

  // 交错推帧（全帧 + 脏矩形），两窗格队列与字节计数相互独立
  pipeline.queueFramePacket(paneA, pkt(1, pipeline.FRAME_KIND_FULL));
  pipeline.queueFramePacket(paneB, pkt(2, pipeline.FRAME_KIND_FULL));
  pipeline.queueFramePacket(paneA, pkt(3, pipeline.FRAME_KIND_DIRTY));
  assert.equal(paneA.frameQueue.length, 2);
  assert.equal(paneB.frameQueue.length, 1);
  assert.equal(paneA.frameQueueBytes, 32);
  assert.equal(paneB.frameQueueBytes, 16);

  // 重置 paneA 不影响 paneB 的队列、字节数与代次
  const genA = pipeline.resetFramePipeline(paneA);
  assert.equal(genA, 1);
  assert.equal(paneA.frameQueue.length, 0);
  assert.equal(paneA.frameQueueBytes, 0);
  assert.equal(paneB.frameQueue.length, 1);
  assert.equal(paneB.frameQueueBytes, 16);
  assert.equal(paneB.frameGeneration, 0);

  // 冲刷 paneB 正常完成绘制（paneA 重置未破坏 paneB 的帧缓冲初始化与合成）
  pipeline.flushFrameQueue(paneB);
  assert.equal(paneB.frameQueue.length, 0);
  assert.equal(paneB.frameQueueBytes, 0);
  assert.equal(paneB.desktop.width, 2);
  assert.equal(paneB.fb?.width, 2);
  assert.equal(paneA.fb, null);
});

/* ==================== 05: SFTP 八进制权限格式化 ==================== */

test('05: sftp/list.js 复用 sftp/state.js formatModeOctal（0000/0755/4755 与含文件类型位）', async () => {
  const dom = createFakeDom();
  const stateStub = { sessions: new Map(), tabs: new Map(), activeId: null, activeTabId: null };
  const sftpState = await loadModule('src/modules/sftp/state.js', {
    stubs: {
      'src/modules/core.js': { activeTab: () => null, state: stateStub },
    },
    globals: dom.globals,
  });

  assert.equal(sftpState.formatModeOctal(0o0000), '0000');
  assert.equal(sftpState.formatModeOctal(0o0755), '0755');
  assert.equal(sftpState.formatModeOctal(0o4755), '4755');
  assert.equal(sftpState.formatModeOctal(0o100644), '0644');
  assert.equal(sftpState.formatModeOctal(0o040755), '0755');
  assert.equal(sftpState.formatModeOctal(0o104755), '4755');
  assert.equal(sftpState.formatModeOctal(0o120777), '0777');

  // 通过真实 renderFilePane 验证行 tooltip 使用同一 formatModeOctal 结果
  const sftpList = await loadModule('src/modules/sftp/list.js', {
    stubs: {
      'src/modules/core.js': { $: () => null, api: async () => ({}), PLATFORM: 'linux', state: stateStub, toast: () => {} },
      'src/shared/icons.js': { icon: () => '' },
      'src/modules/sftp/bookmarks.js': { renderFileBookmarks: async () => {} },
    },
    globals: dom.globals,
  });

  const el = dom.document.createElement('div');
  const listEl = dom.document.createElement('div');
  listEl.className = 'file-list';
  const countEl = dom.document.createElement('div');
  countEl.className = 'file-count';
  el.appendChild(listEl);
  el.appendChild(countEl);

  const pane = {
    el,
    cwd: '/tmp',
    loading: false,
    stale: false,
    error: '',
    filter: '',
    sortBy: 'name',
    sortAsc: true,
    showHidden: true,
    selectedNames: [],
    hist: ['/tmp'],
    histIdx: 0,
    entries: [
      { name: 'zero', dir: false, perms: '---------', mode: 0o100000, size: 0 },
      { name: 'bin', dir: true, perms: 'drwxr-xr-x', mode: 0o040755, size: 4096 },
      { name: 'suid', dir: false, perms: '-rwsr-xr-x', mode: 0o104755, size: 128 },
    ],
  };
  sftpList.renderFilePane(pane);
  const rows = listEl.querySelectorAll('.file-row');
  const titlesByName = new Map(rows.map((r) => [r.dataset.name, r.title]));
  assert.match(titlesByName.get('zero') || '', /\(0000\)/);
  assert.match(titlesByName.get('bin') || '', /\(0755\)/);
  assert.match(titlesByName.get('suid') || '', /\(4755\)/);
});

/* ==================== 06: 字节大小格式化复用 ==================== */

test('06: ai-composer/popovers.js 复用 ai-thread-store.js formatBytes，并保留编辑器与监控独立单位', async () => {
  // 负数与非有限值返回空串
  assert.equal(formatBytes(-1), '');
  assert.equal(formatBytes(-1024), '');
  assert.equal(formatBytes(NaN), '');
  assert.equal(formatBytes(Infinity), '');
  assert.equal(formatBytes(-Infinity), '');
  assert.equal(formatBytes('not-a-number'), '');

  // 边界与 10 KiB 精度切换
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1023), '1023 B');
  assert.equal(formatBytes(1024), '1.0 KB');
  assert.equal(formatBytes(10 * 1024 - 1), '10.0 KB');
  assert.equal(formatBytes(10 * 1024), '10 KB');
  assert.equal(formatBytes(15 * 1024), '15 KB');
  assert.equal(formatBytes(1.5 * 1024 * 1024), '1.5 MB');
  assert.equal(formatBytes(2.25 * 1024 * 1024 * 1024), '2.25 GB');

  // 远程编辑器与监控速率仍保持各自单位契约
  assert.equal(formatRemoteEditorBytes(2048), '2.0 KiB');
  assert.equal(formatRemoteEditorBytes(2 * 1024 * 1024), '2.0 MiB');
  assert.match(fmtMonitorRate(2048), /KB\/s$/);

  // 通过真实 renderPathPop 验证浮层尺寸列与 formatBytes 完全一致
  const dom = createFakeDom();
  const pop = dom.document.createElement('div');
  pop.id = 'ai-mention-pop';
  dom.document.body.appendChild(pop);

  const popovers = await loadModule('src/modules/ai-composer/popovers.js', {
    stubs: {
      'src/modules/core.js': { $: (sel) => (sel === '#ai-mention-pop' ? pop : null) },
      'src/modules/core/glide.js': { bindGlideHighlight: () => ({ sync() {}, hide() {}, destroy() {} }) },
      'src/modules/ai-composer/draft.js': {
        composerEl: () => null,
        insertComposerChip: () => {},
        insertComposerText: () => {},
        syncComposerState: () => {},
      },
      'src/modules/ai-composer/model.js': {
        mentionState: { open: false, mode: null, query: '', activeIndex: 0, candidates: [], onPick: null },
        closeMentionPop: () => {},
        showMentionPop: () => {},
        replaceTriggerWithText: () => {},
      },
    },
    globals: dom.globals,
  });

  const testEntries = [
    { name: 'neg.txt', path: '/neg.txt', dir: false, size: -5 },
    { name: 'nan.txt', path: '/nan.txt', dir: false, size: Number.NaN },
    { name: 'small.txt', path: '/small.txt', dir: false, size: 1536 },
    { name: 'edge9.txt', path: '/edge9.txt', dir: false, size: 10 * 1024 - 1 },
    { name: 'edge10.txt', path: '/edge10.txt', dir: false, size: 10 * 1024 },
    { name: 'big.bin', path: '/big.bin', dir: false, size: 3 * 1024 * 1024 },
  ];
  popovers.renderPathPop({ host: { label: 'web-1' }, dirPath: '/', entries: testEntries });
  const metas = pop.querySelectorAll('.ai-path-row').map((row) => row.querySelector('.meta')?.textContent);
  assert.deepEqual(metas, testEntries.map((e) => formatBytes(e.size)));
});

/* ==================== 07: aiSealThinking 与 finalizeThinking ==================== */

test('07: aiSealThinking 复用 finalizeThinking，覆盖纯思考、正文先到后收尾与重复结束三种顺序', async () => {
  let now = 1000;
  const dom = createFakeDom();
  const stream = await loadModule('src/modules/ai/stream.js', {
    stubs: {
      'src/modules/ai/config.js': { AI_DOM_LIMIT: 200, AI_PENDING_HINT_AFTER_SEC: 6 },
      'src/modules/ai/loader.js': {
        createPixelLoader: () => dom.document.createElement('span'),
        formatElapsed: (s) => `${s}s`,
        startElapsedTimer: () => {},
      },
      'src/modules/ai/message-dom.js': {
        aiBodyOf: (b) => b.querySelector('.ai-body'),
        aiForceStickScroll: () => {},
        handleAiCodeAction: () => {},
        isAiPinned: () => false,
        setAiBody: () => {},
      },
      'src/modules/ai/threads.js': { activeAiThread: () => null },
      'src/modules/ai/turn-dom.js': {
        makeMetaText: () => '',
        markTurnNode: () => {},
        paintTurnMeta: () => {},
        turnGroupOf: () => null,
        writeMetaParts: () => {},
      },
      'src/modules/ai/bridge.js': { aiBridge: { ensureDefaultAiThread: () => {} } },
      'src/modules/core.js': { $: () => null, copyText: () => {}, state: {}, toast: () => {} },
      'src/modules/core/motion.js': { setFoldOpen: () => {} },
      'src/shared/icons.js': { icon: () => '' },
      'src/shared/ai-target-state.js': { hostKeyOf: () => '', hostLabelOf: () => '' },
      'src/shared/ai-context-reasoning.js': { formatTokenCount: () => '', reasoningLevelLabel: () => '' },
      'src/modules/ai-agent-run.js': { syncComposerScopeCheck: () => {} },
    },
    globals: {
      ...dom.globals,
      Date: class extends Date { static now() { return now; } },
      requestAnimationFrame: (fn) => { fn(); return 1; },
      cancelAnimationFrame: () => {},
    },
  });

  const makeBubble = () => {
    const bubble = dom.document.createElement('div');
    bubble.className = 'ai-msg assistant';
    const body = dom.document.createElement('div');
    body.className = 'ai-body';
    bubble.appendChild(body);
    return bubble;
  };

  // 顺序 1：只有思考内容，直接走回合结束 finalizeThinking
  now = 1000;
  const b1 = makeBubble();
  stream.aiShowThinking(b1, '分析日志中...\n检查磁盘占用');
  const box1 = b1.querySelector('.ai-thinking');
  assert.ok(box1.classList.contains('streaming'));
  assert.ok(b1.classList.contains('thinking-only'));
  const sum1 = box1.querySelector('.ai-thinking-summary');
  assert.ok(sum1.textContent.length > 0);

  now = 3200;
  stream.finalizeThinking(b1);
  assert.equal(box1.__endedAt, 3200);
  assert.equal(box1.classList.contains('streaming'), false);
  assert.equal(b1.classList.contains('thinking-only'), false);
  assert.equal(sum1.textContent, '');
  assert.equal(sum1.getAttribute('title'), null);
  const label1 = box1.querySelector('.ai-thinking-label').textContent;
  assert.match(label1, /已深度思考/);

  // 顺序 2：正文首 delta 先触发 aiSealThinking，随后回合结束再调 finalizeThinking
  now = 5000;
  const b2 = makeBubble();
  stream.aiShowThinking(b2, '推导方案');
  const box2 = b2.querySelector('.ai-thinking');
  now = 6500;
  stream.aiSealThinking(b2);
  const sealedLabel = box2.querySelector('.ai-thinking-label').textContent;
  assert.equal(box2.__endedAt, 6500);
  assert.equal(box2.classList.contains('streaming'), false);
  assert.equal(b2.classList.contains('thinking-only'), false);
  assert.equal(box2.querySelector('.ai-thinking-summary').textContent, '');

  now = 9900;
  stream.finalizeThinking(b2);
  assert.equal(box2.__endedAt, 6500, '重复收尾不得覆盖首次冻结时间');
  assert.equal(box2.querySelector('.ai-thinking-label').textContent, sealedLabel);

  // 顺序 3：重复结束（aiSealThinking + finalizeThinking 多次调用幂等）
  now = 15000;
  stream.aiSealThinking(b2);
  stream.finalizeThinking(b2);
  assert.equal(box2.__endedAt, 6500);
  assert.equal(box2.querySelector('.ai-thinking-label').textContent, sealedLabel);
  assert.equal(box2.querySelector('.ai-thinking-summary').textContent, '');
});

/* ==================== 14: 终端布局树插入与锚点回退 ==================== */

test('14: insertPaneIntoLayout 覆盖空树、根叶子、深层节点与失效锚点', async () => {
  const layout = await loadModule('src/modules/terminal/layout.js', {
    stubs: {
      'src/modules/core.js': { activeTab: () => null, state: { tabs: new Map(), sessions: new Map() } },
      'src/modules/terminal-layout.js': { planGrid: () => ({ layout: null }) },
      'src/modules/rdp.js': { disposeRdpPane: () => {} },
      'src/modules/vnc.js': { disposeVncPane: () => {} },
    },
  });

  // 空树直接返回根叶子
  const rootOnly = layout.insertPaneIntoLayout(null, 'p1', { anchorPaneId: 'missing', ratio: 0.5 });
  assert.deepEqual(plain(rootOnly), { type: 'leaf', paneId: 'p1' });

  // 根叶子插入（ratio=0.5）
  const splitRoot = layout.insertPaneIntoLayout(layout.leaf('p1'), 'p2', { anchorPaneId: 'p1', ratio: 0.5 });
  assert.deepEqual(plain(splitRoot), {
    type: 'h',
    ratio: 0.5,
    a: { type: 'leaf', paneId: 'p1' },
    b: { type: 'leaf', paneId: 'p2' },
  });

  // 深层节点插入（ratio=0.62）只切分目标叶子，不影响兄弟分支
  const deep = {
    type: 'h',
    ratio: 0.5,
    a: {
      type: 'v',
      ratio: 0.5,
      a: layout.leaf('p1'),
      b: layout.leaf('p2'),
    },
    b: layout.leaf('p3'),
  };
  const afterDeep = layout.insertPaneIntoLayout(deep, 'p4', { anchorPaneId: 'p2', ratio: 0.62 });
  assert.equal(afterDeep, deep);
  assert.deepEqual(plain(afterDeep.a.b), {
    type: 'h',
    ratio: 0.62,
    a: { type: 'leaf', paneId: 'p2' },
    b: { type: 'leaf', paneId: 'p4' },
  });
  assert.deepEqual(plain(afterDeep.b), { type: 'leaf', paneId: 'p3' });

  // 失效锚点回退到包裹根节点
  const staleTree = {
    type: 'v',
    ratio: 0.5,
    a: layout.leaf('p1'),
    b: layout.leaf('p2'),
  };
  const afterStale = layout.insertPaneIntoLayout(staleTree, 'p3', { anchorPaneId: 'deleted-pane', ratio: 0.62 });
  assert.deepEqual(plain(afterStale), {
    type: 'h',
    ratio: 0.62,
    a: plain(staleTree),
    b: { type: 'leaf', paneId: 'p3' },
  });
});

test('14: session.js 与 split.js 保留各自锚点回退、比例(0.5 / 0.62)、激活与连接流程', async () => {
  const dom = createFakeDom();
  const state = {
    tabs: new Map(),
    sessions: new Map(),
    metrics: new Map(),
    activeId: null,
    activeTabId: 't1',
    broadcast: null,
    workspace: { mode: 'single' },
    settings: { terminal: {} },
  };
  const actions = [];
  let seq = 0;

  class FakeTerm {
    constructor() {
      this.cols = 80;
      this.rows = 24;
      this.buffer = { active: { length: 0, getLine: () => null }, onBufferChange() {} };
      this.parser = { registerOscHandler() {}, registerCsiHandler() {} };
    }
    loadAddon() {}
    open() {}
    onData() {}
    attachCustomKeyEventHandler() {}
    onLineFeed() {}
    onWriteParsed() {}
    onScroll() {}
    focus() {}
  }
  class FakeAddon { fit() {} }

  let lastInsertedLayout = null;
  const stubs = {
    'src/modules/core.js': {
      $: (sel) => (sel === '#welcome' ? { classList: { toggle() {} } } : null),
      activeTab: () => state.tabs.get(state.activeTabId),
      api: async () => ({}),
      copyText: async () => true,
      hasOpenModal: () => false,
      openExternalLink: () => {},
      state,
      toast: (msg, type) => actions.push(['toast', msg, type]),
    },
    'src/modules/keymap.js': { appShortcutOf: () => false, matchAction: () => false },
    'src/modules/monitor.js': { dropSessionMetrics: () => {}, renderMonitorBar: () => {}, renderMonitorDrawer: () => {} },
    'src/modules/sftp.js': {
      createFilePaneState: () => ({ cwd: '/' }),
      initFilePane: async (pane) => { actions.push(['initFilePane', pane.id]); },
      syncFilePaneTerminalEntries: () => {},
      syncFilePaneTerminalEntry: () => {},
    },
    'src/modules/rdp.js': {
      connectRdpPane: (pane) => { actions.push(['connectRdpPane', pane.id]); },
      createRdpPaneState: (host) => ({ kind: 'rdp', host }),
      disposeRdpPane: () => {},
      rdpPanesIn: () => [],
    },
    'src/modules/vnc.js': {
      connectVncPane: (pane) => { actions.push(['connectVncPane', pane.id]); },
      createVncPaneState: (host) => ({ kind: 'vnc', host }),
      disposeVncPane: () => {},
      vncPanesIn: () => [],
    },
    'src/modules/file-transfer.js': { confirmTransferInterrupt: async () => true },
    'src/modules/theme.js': { clampTermFontSize: () => 13, termFontStack: () => 'mono', termTheme: () => ({ background: '#000' }) },
    'src/modules/terminal-layout.js': {
      paneMinSize: () => ({ width: 300, height: 180 }),
      planGrid: () => ({ layout: lastInsertedLayout }),
    },
    '@xterm/xterm': { Terminal: FakeTerm },
    '@xterm/addon-fit': { FitAddon: FakeAddon },
    '@xterm/addon-search': { SearchAddon: FakeAddon },
    '@xterm/addon-web-links': { WebLinksAddon: FakeAddon },
    '@xterm/addon-image': { ImageAddon: FakeAddon },
  };
  const globals = { ...dom.globals, crypto: globalThis.crypto };

  let hub;
  const layoutNs = await loadModule('src/modules/terminal/layout.js', {
    stubs,
    globals,
    onModule: (id, mod) => { if (id === 'src/modules/terminal/hub.js') hub = mod.hub; },
  });
  // 让 session.js 与 split.js 共享同一个 hub 对象
  const sharedStubs = { ...stubs, 'src/modules/terminal/hub.js': { hub } };
  const sessionNs = await loadModule('src/modules/terminal/session.js', { stubs: sharedStubs, globals });
  const splitNs = await loadModule('src/modules/terminal/split.js', { stubs: sharedStubs, globals });

  // 在 reflowIfSplitting 读取 layoutDimensions 时抓取刚插入的布局树，并保持原树不被网格重排改写
  Object.assign(hub, {
    newPaneId: () => `p-new-${++seq}`,
    makePaneEl: () => dom.document.createElement('div'),
    setActiveTabId: (id) => { state.activeTabId = id; },
    layoutDimensions: (tab) => { lastInsertedLayout = tab?.layout || null; return { width: 1200, height: 800 }; },
    reflowIfSplitting: () => false,
    renderLayout: () => {},
    guardOffscreenSelection: () => {},
    appendPaneButtons: () => {},
    trackUserInputOrigin: () => ({ isUserInput: () => true }),
    bindSelectionExplain: () => {},
    syncTabChrome: () => {},
    syncFocusedPane: () => {},
    visibleSessions: () => [],
    updateStatusbar: () => {},
    syncAllPaneStatusBanners: () => {},
    loadSessionLogState: () => {},
    syncWebglForVisibility: () => {},
    hideGhost: () => {},
    refreshGhost: () => {},
    maxPaneCapacity: () => 8,
    activateFilePane: (tabId, paneId) => actions.push(['activateFilePane', tabId, paneId]),
    activatePane: (tabId, paneId, focus) => actions.push(['activatePane', tabId, paneId, focus]),
    notifyTerminalStateChange: () => {},
  });

  // 1) createSession: 无 activePaneId 时回退到 tab.sessionId 所在窗格，比例 0.5
  const tab1 = {
    id: 't1',
    sessionId: 's-main',
    activePaneId: null,
    panes: new Map([
      ['p1', { id: 'p1', el: dom.document.createElement('div'), sessionId: 's-other' }],
      ['p2', { id: 'p2', el: dom.document.createElement('div'), sessionId: 's-main' }],
    ]),
    layout: { type: 'h', ratio: 0.5, a: layoutNs.leaf('p1'), b: layoutNs.leaf('p2') },
  };
  state.tabs.set('t1', tab1);
  state.sessions.set('s-main', { sessionId: 's-main', tabId: 't1', paneId: 'p2', status: 'connected' });
  state.sessions.set('s-other', { sessionId: 's-other', tabId: 't1', paneId: 'p1', status: 'connected' });

  const createdSession = sessionNs.createSession({ id: 'h1', host: '10.0.0.1' }, null, 't1', undefined, { activate: false });
  assert.ok(createdSession);
  assert.deepEqual(plain(tab1.layout.b), {
    type: 'h',
    ratio: 0.5,
    a: { type: 'leaf', paneId: 'p2' },
    b: { type: 'leaf', paneId: 'p-new-1' },
  });

  // 2) addFilePane: 显式失效 anchorPaneId 时回退到 tab.sessionId 所在窗格（此时为刚创建的 p-new-1），比例 0.62，并走 activateFilePane + initFilePane
  const filePane = splitNs.addFilePane('t1', 'invalid-anchor');
  assert.equal(filePane.id, 'p-new-2');
  assert.deepEqual(plain(tab1.layout.b.b), {
    type: 'h',
    ratio: 0.62,
    a: { type: 'leaf', paneId: 'p-new-1' },
    b: { type: 'leaf', paneId: 'p-new-2' },
  });
  assert.ok(actions.some((a) => a[0] === 'activateFilePane' && a[2] === 'p-new-2'));
  assert.ok(actions.some((a) => a[0] === 'initFilePane' && a[1] === 'p-new-2'));

  // 3) addDesktopPane: 无 activePaneId 且失效 anchor 时按自身规则回退到 firstLeafPaneId('p1')（而非 tab.sessionId），比例 0.62，并走 connectRdpPane
  const rdpPane = splitNs.addDesktopPane('rdp', { id: 'rdp-1', host: '10.0.0.9' }, 't1', 'missing-anchor');
  assert.equal(rdpPane.id, 'p-new-3');
  assert.deepEqual(plain(tab1.layout.a), {
    type: 'h',
    ratio: 0.62,
    a: { type: 'leaf', paneId: 'p1' },
    b: { type: 'leaf', paneId: 'p-new-3' },
  });
  assert.ok(actions.some((a) => a[0] === 'activatePane' && a[2] === 'p-new-3' && a[3] === true));
  assert.ok(actions.some((a) => a[0] === 'connectRdpPane' && a[1] === 'p-new-3'));
});

/* ==================== 15: 桌面 ResizeObserver 封装与协议差异 ==================== */

function makeFakeTimerEnv() {
  let seq = 0;
  const timers = new Map();
  const observers = [];
  class FakeResizeObserver {
    constructor(cb) {
      this.cb = cb;
      this.observed = [];
      this.disconnected = false;
      observers.push(this);
    }
    observe(target) { this.observed.push(target); }
    disconnect() { this.disconnected = true; }
    trigger() { if (!this.disconnected) this.cb([]); }
  }
  return {
    timers,
    observers,
    globals: {
      ResizeObserver: FakeResizeObserver,
      setTimeout(fn, delay) {
        const id = ++seq;
        timers.set(id, { fn, delay });
        return id;
      },
      clearTimeout(id) {
        timers.delete(id);
      },
    },
    flushAllTimers() {
      const batch = [...timers.entries()];
      timers.clear();
      for (const [, t] of batch) t.fn();
    },
  };
}

test('15: desktop-resize 验证连续拖动延迟、180ms 防抖、等待期间销毁与重新绑定', async () => {
  const dom = createFakeDom();
  const env = makeFakeTimerEnv();
  let gateNs;
  const resizeMod = await loadModule('src/modules/desktop-resize.js', {
    globals: { ...dom.globals, ...env.globals },
    onModule: (id, mod) => { if (id === 'src/modules/core/resize-gate.js') gateNs = mod; },
  });

  // 场景 A：布局拖拽期间连续触发 -> 0 定时器、0 回调；松手后单次防抖 180ms 执行 1 次
  const pane = { surface: dom.document.createElement('div'), disposed: false, resizeTimer: 0 };
  let calls = 0;
  resizeMod.bindDesktopResize(pane, () => { calls += 1; });
  assert.equal(env.observers.length, 1);

  gateNs.beginLayoutResize();
  env.observers[0].trigger();
  env.observers[0].trigger();
  env.observers[0].trigger();
  assert.equal(env.timers.size, 0, '布局拖拽期间不得启动防抖定时器');
  assert.equal(calls, 0);

  gateNs.endLayoutResize();
  assert.equal(env.timers.size, 1, '拖拽结束后仅挂 1 个 180ms 防抖定时器');
  assert.equal([...env.timers.values()][0].delay, 180);
  assert.equal(calls, 0);

  // 防抖窗口内再次连续触发：重置定时器，最终只触发 1 次
  env.observers[0].trigger();
  env.observers[0].trigger();
  assert.equal(env.timers.size, 1);
  env.flushAllTimers();
  assert.equal(calls, 1);
  assert.equal(pane.resizeTimer, 0);

  // 场景 B：等待布局结束期间销毁 -> 断开观察器，松手后既不建新定时器也不触发回调
  gateNs.beginLayoutResize();
  env.observers[0].trigger();
  resizeMod.disposeDesktopResize(pane);
  assert.equal(env.observers[0].disconnected, true);
  assert.equal(pane.resizeObserver, null);
  gateNs.endLayoutResize();
  assert.equal(env.timers.size, 0, '拖拽等待期间已销毁，松手后不得再建定时器');
  assert.equal(calls, 1);

  // 场景 C：180ms 防抖等待期间销毁 -> 清除定时器且不触发回调
  resizeMod.bindDesktopResize(pane, () => { calls += 10; });
  assert.equal(env.observers.length, 2);
  env.observers[1].trigger();
  assert.equal(env.timers.size, 1);
  resizeMod.disposeDesktopResize(pane);
  assert.equal(env.timers.size, 0);
  assert.equal(pane.resizeTimer, 0);
  assert.equal(env.observers[1].disconnected, true);
  env.flushAllTimers();
  assert.equal(calls, 1);

  // 场景 D：重新绑定 -> 先断开旧观察器与旧定时器，仅新回调生效
  let firstCalls = 0;
  let secondCalls = 0;
  resizeMod.bindDesktopResize(pane, () => { firstCalls += 1; });
  const oldObs = env.observers.at(-1);
  oldObs.trigger();
  assert.equal(env.timers.size, 1);

  resizeMod.bindDesktopResize(pane, () => { secondCalls += 1; });
  const newObs = env.observers.at(-1);
  assert.equal(oldObs.disconnected, true, '重新绑定必须先断开旧观察器');
  assert.equal(env.timers.size, 0, '重新绑定必须清理旧防抖定时器');
  assert.equal(pane.resizeObserver, newObs);

  newObs.trigger();
  env.flushAllTimers();
  assert.equal(firstCalls, 0);
  assert.equal(secondCalls, 1);
});

test('15: desktop-resize 已有 180ms 计时期间重新拖拽时不得在拖拽中执行，延至松手后仅执行一次', async () => {
  const dom = createFakeDom();
  const env = makeFakeTimerEnv();
  let gateNs;
  const resizeMod = await loadModule('src/modules/desktop-resize.js', {
    globals: { ...dom.globals, ...env.globals },
    onModule: (id, mod) => { if (id === 'src/modules/core/resize-gate.js') gateNs = mod; },
  });

  const pane = { surface: dom.document.createElement('div'), disposed: false, resizeTimer: 0 };
  let calls = 0;
  resizeMod.bindDesktopResize(pane, () => { calls += 1; });
  const obs = env.observers[0];

  // 时序 1：已有 180ms 计时期间开始拖拽，未再触发 ResizeObserver，旧计时器在拖拽中到期 -> 不得执行，延到松手后仅执行 1 次
  obs.trigger();
  assert.equal(env.timers.size, 1);
  gateNs.beginLayoutResize();
  env.flushAllTimers();
  assert.equal(calls, 0, '已有 180ms 计时器到期时正处于拖拽中，严禁执行回调');
  assert.equal(env.timers.size, 0);

  gateNs.endLayoutResize();
  assert.equal(calls, 0, '松手后按 180ms 防抖重新收口，不同步抖动');
  assert.equal(env.timers.size, 1);
  assert.equal([...env.timers.values()][0].delay, 180);
  env.flushAllTimers();
  assert.equal(calls, 1, '延至松手后仅执行 1 次');

  // 时序 2：已有 180ms 计时期间开始拖拽，且拖拽中再次触发 ResizeObserver -> 立即清掉旧计时器，拖拽期 0 执行，松手后仅执行 1 次
  calls = 0;
  obs.trigger();
  assert.equal(env.timers.size, 1);
  gateNs.beginLayoutResize();
  obs.trigger();
  assert.equal(env.timers.size, 0, '拖拽中收到新尺寸事件必须取消旧 180ms 计时器');
  assert.equal(pane.resizeTimer, 0);
  env.flushAllTimers();
  assert.equal(calls, 0);

  gateNs.endLayoutResize();
  assert.equal(env.timers.size, 1);
  env.flushAllTimers();
  assert.equal(calls, 1, '旧计时器与拖拽内事件合并后松手仅执行 1 次');

  // 时序 3：已有 180ms 计时期间拖拽 -> 旧计时器到期 + 拖拽内又触发 ResizeObserver + 松手后进入新一轮 180ms 内再次拖拽 -> 最终松手仅执行 1 次
  calls = 0;
  obs.trigger();
  gateNs.beginLayoutResize();
  env.flushAllTimers(); // 旧计时器在第一轮拖拽中到期 -> 延后
  obs.trigger();        // 同轮拖拽中再次触发 -> 去重合并
  assert.equal(calls, 0);

  gateNs.endLayoutResize(); // 第一轮松手 -> 挂新的 180ms 计时器
  assert.equal(env.timers.size, 1);
  gateNs.beginLayoutResize(); // 180ms 未到又开始第二轮拖拽
  env.flushAllTimers();       // 计时器在第二轮拖拽中到期 -> 继续延后
  assert.equal(calls, 0, '连续二段拖拽中同样不得执行回调');

  gateNs.endLayoutResize(); // 第二轮松手
  assert.equal(env.timers.size, 1);
  env.flushAllTimers();
  assert.equal(calls, 1, '跨两轮拖拽延后最终仅执行 1 次');

  // 时序 4：180ms 计时器在拖拽中到期并延后，松手前销毁窗格 -> 松手后不得复活计时器或回调
  calls = 0;
  obs.trigger();
  gateNs.beginLayoutResize();
  env.flushAllTimers();
  resizeMod.disposeDesktopResize(pane);
  gateNs.endLayoutResize();
  assert.equal(env.timers.size, 0);
  env.flushAllTimers();
  assert.equal(calls, 0, '延后等待期间销毁后，松手不得执行回调');
});

test('15: 仅 RDP 发起远端分辨率更新，VNC 仅重算可见画布，且双方 dispose 均彻底清理观察器', async () => {
  const dom = createFakeDom();
  const env = makeFakeTimerEnv();
  const ipcCalls = [];
  const makeCanvas = () => {
    const c = dom.document.createElement('canvas');
    c.width = 0;
    c.height = 0;
    c.getContext = () => ({
      imageSmoothingEnabled: false,
      imageSmoothingQuality: 'low',
      clearRect() {},
      drawImage() {},
    });
    return c;
  };
  const doc = {
    ...dom.document,
    createElement: (tag) => (tag === 'canvas' ? makeCanvas() : dom.document.createElement(tag)),
  };
  const sharedStubs = {
    'src/modules/core.js': {
      $: () => null,
      api: async (ch, payload) => { ipcCalls.push([ch, payload]); return {}; },
      copyText: async () => true,
      parseFpError: () => null,
      showCtxMenu: () => {},
      state: { tabs: new Map(), activeTabId: null },
      stripFpMark: (s) => s,
      toast: () => {},
    },
    'src/shared/icons.js': { icon: () => '' },
    'src/modules/rdp/input.js': { bindRdpInput: () => {} },
  };
  const globals = { ...dom.globals, ...env.globals, document: doc, devicePixelRatio: 1 };

  const rdpMod = await loadModule('src/modules/rdp.js', { stubs: sharedStubs, globals });
  const vncMod = await loadModule('src/modules/vnc.js', { stubs: sharedStubs, globals });

  // 1) RDP 窗格：ResizeObserver 触发防抖后重算画布并发送 rdp:resize
  const rdpPane = rdpMod.createRdpPaneState({ id: 'h-rdp', host: '10.0.0.1' });
  rdpPane.el = doc.createElement('div');
  rdpMod.buildRdpPane(rdpPane);
  rdpPane.sessionId = 'rdp-s1';
  rdpPane.phase = 'connected';
  rdpPane.surface.getBoundingClientRect = () => ({ width: 800, height: 600 });
  const rdpObs = rdpPane.resizeObserver;
  assert.ok(rdpObs);

  rdpObs.trigger();
  env.flushAllTimers();
  assert.equal(rdpPane.canvas.width, 800);
  assert.equal(rdpPane.canvas.height, 600);
  assert.deepEqual(
    plain(ipcCalls.filter(([ch]) => ch === 'rdp:resize')),
    [['rdp:resize', { sessionId: 'rdp-s1', width: 800, height: 600, scaleFactor: 1 }]],
  );

  // 2) VNC 窗格：ResizeObserver 触发防抖后仅重算画布，不发任何远端 resize IPC
  ipcCalls.length = 0;
  const vncPane = vncMod.createVncPaneState({ id: 'h-vnc', host: '10.0.0.2' });
  vncPane.el = doc.createElement('div');
  vncMod.buildVncPane(vncPane);
  vncPane.sessionId = 'vnc-s1';
  vncPane.phase = 'connected';
  vncPane.surface.getBoundingClientRect = () => ({ width: 640, height: 480 });
  const vncObs = vncPane.resizeObserver;
  assert.ok(vncObs);

  vncObs.trigger();
  env.flushAllTimers();
  assert.equal(vncPane.canvas.width, 640);
  assert.equal(vncPane.canvas.height, 480);
  assert.equal(ipcCalls.length, 0, 'VNC 窗口尺寸变化不得发起远端分辨率 IPC');

  // 3) 双方在防抖等待中销毁：均断开观察器、清理定时器，且 RDP 不再发 rdp:resize
  rdpPane.surface.getBoundingClientRect = () => ({ width: 1024, height: 768 });
  rdpObs.trigger();
  vncObs.trigger();
  assert.equal(env.timers.size, 2);

  rdpMod.disposeRdpPane(rdpPane);
  vncMod.disposeVncPane(vncPane);
  assert.equal(rdpObs.disconnected, true);
  assert.equal(vncObs.disconnected, true);
  assert.equal(rdpPane.resizeObserver, null);
  assert.equal(vncPane.resizeObserver, null);
  assert.equal(rdpPane.resizeTimer, 0);
  assert.equal(vncPane.resizeTimer, 0);
  assert.equal(env.timers.size, 0);

  env.flushAllTimers();
  assert.equal(ipcCalls.filter(([ch]) => ch === 'rdp:resize').length, 0, 'RDP 销毁后不得再发 rdp:resize');
});
