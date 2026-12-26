// 阶段 4 单测：覆盖自动化架构门禁 scripts/check-arch-guards.mjs 与
// 前端全局状态 6 大业务域边界收拢 src/modules/core/state.js。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_ARCH_LIMITS,
  FORBIDDEN_PROD_PROBE_TOKENS,
  analyzeMetafileGraph,
  checkLineLimits,
  checkProductionProbeStripping,
  findStronglyConnectedComponents,
  runArchGuards,
} from '../scripts/check-arch-guards.mjs';
import { createAppEsbuildConfig } from '../build.mjs';
import {
  STATE_DOMAIN_KEYS,
  activeAiThread,
  activeTab,
  resetSessionTransientState,
  state,
  stateDomains,
  updateAiState,
  updateHostState,
  updateMonitorState,
  updateSettingsState,
  updateWorkspaceState,
} from '../src/modules/core/state.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/* ==================== check-arch-guards.mjs 单测 ==================== */

test('check-arch-guards: Tarjan SCC 准确识别无环图、多节点环与自环', () => {
  const dag = new Map([
    ['a.js', ['b.js']],
    ['b.js', ['c.js']],
    ['c.js', []],
  ]);
  assert.deepEqual(findStronglyConnectedComponents(dag), []);

  const cyclic = new Map([
    ['a.js', ['b.js']],
    ['b.js', ['c.js']],
    ['c.js', ['a.js']],
    ['self.js', ['self.js']],
    ['leaf.js', []],
  ]);
  assert.deepEqual(findStronglyConnectedComponents(cyclic), [
    ['a.js', 'b.js', 'c.js'],
    ['self.js'],
  ]);
});

test('check-arch-guards: analyzeMetafileGraph 区分静态导入环与动态导入环', () => {
  const metafile = {
    inputs: {
      'src/a.js': { imports: [{ path: 'src/b.js', kind: 'import-statement' }] },
      'src/b.js': { imports: [{ path: 'src/a.js', kind: 'dynamic-import' }] },
      'src/c.js': { imports: [{ path: 'node_modules/pkg/index.js', kind: 'import-statement' }] },
    },
  };
  const g = analyzeMetafileGraph(metafile, ROOT);
  assert.equal(g.ownFileCount, 3);
  assert.equal(g.staticEdgeCount, 1);
  assert.equal(g.dynamicEdgeCount, 1);
  assert.deepEqual(g.staticSccs, [], '纯动态回边不计入静态循环依赖');
  assert.deepEqual(g.allSccs, [['src/a.js', 'src/b.js']]);
  assert.equal(g.dynamicCycleModuleCount, 2);
});

test('check-arch-guards: build.mjs 共享配置与 checkProductionProbeStripping 拦截全部 5 个探针标识', () => {
  const prodCfg = createAppEsbuildConfig({ includeE2EProbes: false, write: false });
  assert.equal(prodCfg.minifySyntax, true, 'NEBULA_INCLUDE_E2E_PROBES=0 必须开启 minifySyntax 裁剪死分支');
  assert.equal(prodCfg.define['globalThis.__NB_BUILD_E2E_PROBES__'], 'false');

  const devCfg = createAppEsbuildConfig({ includeE2EProbes: true, write: false });
  assert.equal(devCfg.minifySyntax, false);
  assert.equal(devCfg.define['globalThis.__NB_BUILD_E2E_PROBES__'], 'true');

  assert.deepEqual(FORBIDDEN_PROD_PROBE_TOKENS, [
    'window.__nbTest',
    '__NB_E2E__',
    '__NB_TERM_OPTIONS__',
    '__NB_TERM_TEXT__',
    '__NB_TERM_CELL__',
  ]);
  assert.equal(checkProductionProbeStripping('(()=>{console.log("clean");})();').ok, true);

  for (const token of FORBIDDEN_PROD_PROBE_TOKENS) {
    const leak = checkProductionProbeStripping(`(()=>{const x=${token};})();`);
    assert.equal(leak.ok, false, `必须拦截探针 ${token}`);
    assert.deepEqual(leak.leaks.map((l) => l.token), [token]);
  }
});

test('check-arch-guards: checkLineLimits 对超行重点拆分文件与超 1000 行生产文件报错', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'nebula-arch-guard-'));
  try {
    mkdirSync(path.join(tmp, 'src/modules/cast-player'), { recursive: true });
    writeFileSync(path.join(tmp, 'src/modules/cast-player/timeline.js'), 'const x = 1;\n'.repeat(501));
    writeFileSync(path.join(tmp, 'src/modules/huge.js'), 'const y = 2;\n'.repeat(1001));
    writeFileSync(path.join(tmp, 'src/modules/ignored.test.mjs'), 'const z = 3;\n'.repeat(1500));

    const res = checkLineLimits(tmp, DEFAULT_ARCH_LIMITS);
    assert.equal(res.ok, false);
    assert.equal(res.splitViolations.length, 1);
    assert.equal(res.splitViolations[0].file, 'src/modules/cast-player/timeline.js');
    assert.equal(res.prodViolations.length, 1);
    assert.equal(res.prodViolations[0].file, 'src/modules/huge.js');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('check-arch-guards: 仓内实跑 4 项架构门禁全部通过且零磁盘写入副作用', async () => {
  const virtualDir = path.join(ROOT, '.arch-guard-virtual');
  const res = await runArchGuards({ rootDir: ROOT });

  assert.equal(res.ok, true, `架构门禁失败: ${res.failures.join('; ')}`);
  assert.equal(res.graph.staticSccs.length, 0);
  assert.ok(res.graph.dynamicCycleModuleCount <= DEFAULT_ARCH_LIMITS.maxDynamicCycleModules);
  assert.equal(res.probes.ok, true);
  assert.equal(res.lineCheck.ok, true);
  assert.equal(existsSync(virtualDir), false, 'write:false 内存打包不得在磁盘生成虚拟目录');
});

/* ==================== core/state.js 域边界收拢单测 ==================== */

test('core/state: 6 大业务域视图与扁平 state 实时双向同步，100% 兼容存量读取方', () => {
  assert.deepEqual(
    Object.keys(STATE_DOMAIN_KEYS).sort(),
    ['ai', 'hostConfig', 'monitor', 'session', 'transfer', 'workspace'],
  );
  assert.deepEqual(
    Object.keys(stateDomains).sort(),
    ['ai', 'hostConfig', 'monitor', 'session', 'transfer', 'workspace'],
  );
  assert.equal(stateDomains.transfer.ownerModule, 'src/modules/file-transfer/store.js');

  try {
    updateHostState({
      hosts: [{ id: 'h1', name: 'prod' }],
      pickedKey: { path: '/id_ed25519', content: 'KEY' },
      cloudAccounts: [{ id: 'c1' }],
      cloudEditing: { id: 'c1' },
      cloudResults: [{ host: '10.0.0.1' }],
    });
    assert.equal(state.hosts.length, 1);
    assert.equal(stateDomains.hostConfig.hosts[0].id, 'h1');
    assert.equal(stateDomains.hostConfig.pickedKey.path, '/id_ed25519');

    updateSettingsState({ terminal: { fontSize: 14 } });
    assert.equal(state.settings.terminal.fontSize, 14);
    updateSettingsState((prev) => ({ ...prev, ui: { theme: 'dark' } }));
    assert.equal(stateDomains.hostConfig.settings.ui.theme, 'dark');

    updateMonitorState({
      monitorView: 'l2',
      monitorHostKey: 'h1',
      monitorSort: 'error-first',
      monitorRange: '12h',
      monitorQuery: 'prod',
      monitorManualExpanded: true,
    });
    assert.equal(state.monitorView, 'l2');
    assert.equal(stateDomains.monitor.monitorRange, '12h');
    assert.equal(state.monitorManualExpanded, true);

    const panes = new Map([['p1', { id: 'p1' }]]);
    state.tabs.set('t1', { id: 't1', layout: { type: 'leaf', paneId: 'p1' }, panes, zoomPaneId: 'p1', activePaneId: 'p1' });
    updateWorkspaceState({ activeTabId: 't1', workspace: { mode: 'tile' }, broadcast: new Set(['s1', 's2']) });
    assert.equal(activeTab().id, 't1');
    assert.equal(state.layout.paneId, 'p1');
    assert.equal(stateDomains.workspace.activeTab.id, 't1');
    assert.equal(stateDomains.workspace.workspace.mode, 'tile');
    assert.equal(stateDomains.workspace.zoomPaneId, 'p1');

    state.aiThreads.set('th1', { id: 'th1', history: [{ role: 'user', content: 'hi' }], req: { id: 'r1' } });
    updateAiState({ activeThreadId: 'th1', aiModels: [{ name: 'm1' }], aiSelected: ['m1'] });
    assert.equal(activeAiThread().id, 'th1');
    assert.equal(state.aiHistory.length, 1);
    assert.equal(stateDomains.ai.activeThread.id, 'th1');
    assert.equal(stateDomains.ai.req.id, 'r1');

    // 会话瞬态重置：按单个 sessionId 摘除，再全量清理（保留主机库与设置）
    state.sessions.set('s1', { sessionId: 's1' });
    state.sessions.set('s2', { sessionId: 's2' });
    state.metrics.set('s1', { cpu: 10 });
    state.metrics.set('s2', { cpu: 20 });
    state.activeId = 's1';
    assert.equal(stateDomains.session.activeSession.sessionId, 's1');

    // 传入空字符串 '' 必须作为单会话 no-op，绝不误清全量会话
    resetSessionTransientState('');
    assert.equal(state.sessions.size, 2, '空字符串参数不得误清全量 sessions');
    assert.equal(state.metrics.size, 2, '空字符串参数不得误清全量 metrics');
    assert.equal(state.activeId, 's1', '空字符串参数不得误清 activeId');
    assert.equal(state.broadcast.size, 2, '空字符串参数不得误清 broadcast');

    resetSessionTransientState('s1');
    assert.equal(state.sessions.has('s1'), false);
    assert.equal(state.sessions.has('s2'), true);
    assert.equal(state.metrics.has('s1'), false);
    assert.equal(state.activeId, null);
    assert.equal(state.broadcast.has('s1'), false);
    assert.equal(state.broadcast.has('s2'), true);

    resetSessionTransientState();
    assert.equal(state.sessions.size, 0);
    assert.equal(state.metrics.size, 0);
    assert.equal(state.broadcast, null);
    assert.equal(state.hosts.length, 1, '瞬态会话重置不得清空主机库');
    assert.equal(state.settings.terminal.fontSize, 14, '瞬态会话重置不得清空设置');
  } finally {
    resetSessionTransientState();
    state.tabs.clear();
    state.aiThreads.clear();
    updateHostState({ hosts: [], pickedKey: null, cloudAccounts: [], cloudEditing: null, cloudResults: [] });
    updateSettingsState(null);
    updateWorkspaceState({ activeTabId: null, workspace: { mode: 'single', layout: null, fits: true }, broadcast: null });
    updateAiState({ activeThreadId: null, aiModels: [], aiSelected: [], aiReference: null });
    updateMonitorState({
      monitorView: 'auto', monitorHostKey: null, monitorSort: 'current-first',
      monitorRange: '1h', monitorQuery: '', monitorManualExpanded: false,
    });
  }
});
