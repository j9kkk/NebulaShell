// 阶段 4 单测：覆盖自动化架构门禁 scripts/check-arch-guards.mjs 与
// 前端全局状态 6 大业务域边界收拢 src/modules/core/state.js。
import test from 'node:test';
import assert from 'node:assert/strict';
import { build as esbuild } from 'esbuild';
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
import { activeAiThread, activeTab, state } from '../src/modules/core/state.js';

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

test('check-arch-guards: build.mjs 共享配置与 checkProductionProbeStripping 拦截全部 5 个探针标识', async () => {
  const prodCfg = createAppEsbuildConfig({ includeE2EProbes: false, write: false });
  assert.equal(prodCfg.minify, true, 'NEBULA_INCLUDE_E2E_PROBES=0 必须开启 minify 裁剪死分支并压缩产物');
  assert.equal(prodCfg.define['globalThis.__NB_BUILD_E2E_PROBES__'], 'false');

  const devCfg = createAppEsbuildConfig({ includeE2EProbes: true, write: false });
  assert.equal(devCfg.minify, false);
  assert.equal(devCfg.define['globalThis.__NB_BUILD_E2E_PROBES__'], 'true');
  assert.equal(devCfg.format, 'esm');
  assert.equal(devCfg.splitting, true);

  const altOut = path.resolve(tmpdir(), 'nb-alt', 'alternate.mjs');
  const altCfg = createAppEsbuildConfig({ outfile: altOut, write: false, logLevel: 'silent' });
  const altBuilt = await esbuild(altCfg);
  assert.ok(
    altBuilt.outputFiles.some((f) => path.resolve(f.path) === altOut),
    `显式 outfile 必须保留完整文件名与扩展名 ${altOut}`,
  );

  const extlessOut = path.resolve(tmpdir(), 'nb-alt', 'alternate');
  const extlessCfg = createAppEsbuildConfig({ outfile: extlessOut, write: false, logLevel: 'silent' });
  const extlessBuilt = await esbuild(extlessCfg);
  assert.ok(
    extlessBuilt.outputFiles.some((f) => path.resolve(f.path) === extlessOut),
    `显式无扩展名 outfile 必须精确保留路径 ${extlessOut}`,
  );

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

test('core/state: activeTab/activeAiThread 与活体 getter/setter 保持与 state 同步', () => {
  try {
    const panes = new Map([['p1', { id: 'p1' }]]);
    state.tabs.set('t1', { id: 't1', layout: { type: 'leaf', paneId: 'p1' }, panes, zoomPaneId: 'p1', activePaneId: 'p1' });
    state.activeTabId = 't1';
    assert.equal(activeTab().id, 't1');
    assert.equal(state.layout.paneId, 'p1');
    assert.equal(state.zoomPaneId, 'p1');

    state.aiThreads.set('th1', { id: 'th1', history: [{ role: 'user', content: 'hi' }], req: { id: 'r1' } });
    state.activeThreadId = 'th1';
    assert.equal(activeAiThread().id, 'th1');
    assert.equal(state.aiHistory.length, 1);
    assert.equal(state.aiReq.id, 'r1');
  } finally {
    state.tabs.clear();
    state.aiThreads.clear();
    state.activeTabId = null;
    state.activeThreadId = null;
  }
});
