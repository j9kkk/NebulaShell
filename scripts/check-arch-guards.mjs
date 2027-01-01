// 自动化架构健康门禁（纯内存 esbuild `write: false`，零磁盘写入副作用）。
//
// 检查四项不变量：
// 1. 前端生产 ESM 静态循环依赖 === 0；
// 2. 含动态导入的跨领域循环依赖集合规模 <= 当前基线（阶段 4 解耦 cast-player 后基线收敛至 17）；
// 3. `NEBULA_INCLUDE_E2E_PROBES=0` 内存打包产物绝对不包含 `window.__nbTest` / `__NB_E2E__` 测试探针；
// 4. 拆分完成的重点业务文件（cast-player*、monitor/charts*）<= 500 行，全仓生产 JS/CSS 无任何文件 > 1,000 行。
import { build } from 'esbuild';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAppEsbuildConfig } from '../build.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const DEFAULT_ARCH_LIMITS = Object.freeze({
  maxStaticCycles: 0,
  // Wave 2 将 sftp/state.js 的终端回调改走单向注册表注入，彻底消除 17 模块动态强连通环，基线收紧至 0。
  maxDynamicCycleModules: 0,
  maxSplitTargetLines: 500,
  maxProdFileLines: 1000,
});

export const FORBIDDEN_PROD_PROBE_TOKENS = Object.freeze([
  'window.__nbTest',
  '__NB_E2E__',
  '__NB_TERM_OPTIONS__',
  '__NB_TERM_TEXT__',
  '__NB_TERM_CELL__',
]);

const SPLIT_TARGET_RE = /^src\/modules\/(?:cast-player\.js|cast-player\/[^/]+\.js|desktop-pipeline\.js|desktop-pipeline\/[^/]+\.js|monitor\/charts(?:-series)?\.js)$/;

function toPosixRel(rootDir, absOrRel) {
  const rel = path.isAbsolute(absOrRel) ? path.relative(rootDir, absOrRel) : absOrRel;
  return rel.split(path.sep).join('/');
}

/// 统计物理行数（与审查脚本及 wc -l 语义一致：非空文件末尾无换行仍计最后一行）。
export function countLines(text) {
  if (!text) return 0;
  const parts = text.split('\n');
  return text.endsWith('\n') ? parts.length - 1 : parts.length;
}

/// Tarjan 强连通分量算法：返回所有环状分量（节点数 > 1 或存在自环）。
export function findStronglyConnectedComponents(adj) {
  let index = 0;
  const stack = [];
  const onStack = new Set();
  const indices = new Map();
  const lowlink = new Map();
  const cycles = [];

  const strongConnect = (v) => {
    indices.set(v, index);
    lowlink.set(v, index);
    index += 1;
    stack.push(v);
    onStack.add(v);

    for (const w of adj.get(v) || []) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const comp = [];
      while (true) {
        const w = stack.pop();
        onStack.delete(w);
        comp.push(w);
        if (w === v) break;
      }
      const hasSelfLoop = comp.length === 1 && (adj.get(v) || []).includes(v);
      if (comp.length > 1 || hasSelfLoop) {
        comp.sort();
        cycles.push(comp);
      }
    }
  };

  for (const v of [...adj.keys()].sort()) {
    if (!indices.has(v)) strongConnect(v);
  }
  cycles.sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]));
  return cycles;
}

/// 从 esbuild metafile 抽取仓内前端生产 JS 依赖图（区分静态边与动态导入边）。
export function analyzeMetafileGraph(metafile, rootDir = ROOT) {
  const inputs = (metafile && metafile.inputs) || {};
  const ownSet = new Set();
  const normInputs = new Map();

  for (const [rawPath, info] of Object.entries(inputs)) {
    const rel = toPosixRel(rootDir, rawPath);
    if (rel.startsWith('src/') && rel.endsWith('.js')) {
      ownSet.add(rel);
      normInputs.set(rel, info);
    }
  }

  const staticAdj = new Map();
  const allAdj = new Map();
  for (const f of ownSet) {
    staticAdj.set(f, []);
    allAdj.set(f, []);
  }

  let staticEdgeCount = 0;
  let dynamicEdgeCount = 0;
  for (const [from, info] of normInputs.entries()) {
    for (const imp of info.imports || []) {
      const to = toPosixRel(rootDir, imp.path || '');
      if (!ownSet.has(to)) continue;
      allAdj.get(from).push(to);
      if (imp.kind === 'dynamic-import') {
        dynamicEdgeCount += 1;
      } else {
        staticAdj.get(from).push(to);
        staticEdgeCount += 1;
      }
    }
  }

  const staticSccs = findStronglyConnectedComponents(staticAdj);
  const allSccs = findStronglyConnectedComponents(allAdj);
  const dynamicCycleModuleCount = allSccs.reduce((sum, comp) => sum + comp.length, 0);
  const maxDynamicSccSize = allSccs.length ? Math.max(...allSccs.map((c) => c.length)) : 0;

  return {
    ownFileCount: ownSet.size,
    staticEdgeCount,
    dynamicEdgeCount,
    staticSccs,
    allSccs,
    dynamicCycleModuleCount,
    maxDynamicSccSize,
  };
}

/// 检查 `NEBULA_INCLUDE_E2E_PROBES=0` 打包产物是否残留禁止探针标识。
export function checkProductionProbeStripping(jsText, forbiddenTokens = FORBIDDEN_PROD_PROBE_TOKENS) {
  const text = String(jsText || '');
  const leaks = [];
  for (const token of forbiddenTokens) {
    const idx = text.indexOf(token);
    if (idx >= 0) {
      const snippet = text.slice(Math.max(0, idx - 40), Math.min(text.length, idx + token.length + 60))
        .replace(/\s+/g, ' ');
      leaks.push({ token, snippet });
    }
  }
  return { ok: leaks.length === 0, leaks };
}

/// 递归收集 src/ 下的生产 JS/CSS 文件（排除 *.test.js / *.test.mjs）。
export function collectProdSourceFiles(rootDir = ROOT) {
  const srcDir = path.join(rootDir, 'src');
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) {
        walk(full);
        continue;
      }
      if (entry.endsWith('.test.js') || entry.endsWith('.test.mjs')) continue;
      if (entry.endsWith('.js') || entry.endsWith('.css')) out.push(full);
    }
  };
  walk(srcDir);
  out.sort();
  return out;
}

/// 校验重点拆分业务文件行数（<= 500）与全仓生产 JS/CSS 文件行数上限（<= 1,000）。
export function checkLineLimits(rootDir = ROOT, limits = DEFAULT_ARCH_LIMITS) {
  const maxSplit = limits.maxSplitTargetLines ?? DEFAULT_ARCH_LIMITS.maxSplitTargetLines;
  const maxProd = limits.maxProdFileLines ?? DEFAULT_ARCH_LIMITS.maxProdFileLines;
  const files = collectProdSourceFiles(rootDir);
  const splitFiles = [];
  const splitViolations = [];
  const prodViolations = [];
  let maxFile = { file: '', lines: 0 };

  for (const abs of files) {
    const rel = toPosixRel(rootDir, abs);
    const lines = countLines(readFileSync(abs, 'utf8'));
    if (lines > maxFile.lines) maxFile = { file: rel, lines };
    if (SPLIT_TARGET_RE.test(rel)) {
      splitFiles.push({ file: rel, lines });
      if (lines > maxSplit) splitViolations.push({ file: rel, lines, limit: maxSplit });
    }
    if (lines > maxProd) {
      prodViolations.push({ file: rel, lines, limit: maxProd });
    }
  }

  return {
    ok: splitViolations.length === 0 && prodViolations.length === 0,
    totalProdFiles: files.length,
    maxFile,
    splitFiles,
    splitViolations,
    prodViolations,
  };
}

/// 执行全部 4 项架构门禁（直接复用 build.mjs 真实配置并强制 `write: false` 内存打包，不触碰磁盘 dist/）。
export async function runArchGuards({ rootDir = ROOT, limits = DEFAULT_ARCH_LIMITS } = {}) {
  const merged = { ...DEFAULT_ARCH_LIMITS, ...limits };
  const virtualOut = path.join(rootDir, '.arch-guard-virtual', 'app.js');

  const [graphBuild, prodBuild] = await Promise.all([
    build(createAppEsbuildConfig({
      rootDir,
      includeE2EProbes: true,
      outfile: virtualOut,
      write: false,
      metafile: true,
      logLevel: 'silent',
    })),
    build(createAppEsbuildConfig({
      rootDir,
      includeE2EProbes: false,
      outfile: virtualOut,
      write: false,
      metafile: false,
      logLevel: 'silent',
    })),
  ]);

  const graph = analyzeMetafileGraph(graphBuild.metafile, rootDir);
  const prodJs = prodBuild.outputFiles
    .filter((f) => f.path.endsWith('.js'))
    .map((f) => f.text)
    .join('\n');
  const probes = checkProductionProbeStripping(prodJs);
  const lineCheck = checkLineLimits(rootDir, merged);

  const staticOk = graph.staticSccs.length <= merged.maxStaticCycles;
  const dynamicOk = graph.dynamicCycleModuleCount <= merged.maxDynamicCycleModules;

  const failures = [];
  if (!staticOk) {
    failures.push(`静态 ESM 循环依赖超标：发现 ${graph.staticSccs.length} 组（上限 ${merged.maxStaticCycles}）`);
  }
  if (!dynamicOk) {
    failures.push(
      `动态导入跨领域循环依赖集合超标：当前 ${graph.dynamicCycleModuleCount} 个模块（上限 ${merged.maxDynamicCycleModules}）`,
    );
  }
  if (!probes.ok) {
    failures.push(
      `NEBULA_INCLUDE_E2E_PROBES=0 产物残留测试探针：${probes.leaks.map((l) => l.token).join(', ')}`,
    );
  }
  for (const v of lineCheck.splitViolations) {
    failures.push(`重点拆分文件超行：${v.file} 为 ${v.lines} 行（上限 ${v.limit}）`);
  }
  for (const v of lineCheck.prodViolations) {
    failures.push(`生产源码文件超行：${v.file} 为 ${v.lines} 行（上限 ${v.limit}）`);
  }

  return {
    ok: failures.length === 0,
    limits: merged,
    graph,
    probes,
    lineCheck,
    failures,
  };
}

function formatReport(result) {
  const { graph, probes, lineCheck, limits } = result;
  const lines = [
    `[arch-guard] 生产图文件: ${graph.ownFileCount} 个 JS (静态边 ${graph.staticEdgeCount}, 动态边 ${graph.dynamicEdgeCount})`,
    `[arch-guard] 1) 静态 ESM 循环依赖: ${graph.staticSccs.length} 组 (上限 ${limits.maxStaticCycles}) ${graph.staticSccs.length <= limits.maxStaticCycles ? 'PASS' : 'FAIL'}`,
    `[arch-guard] 2) 动态导入循环依赖集合: ${graph.allSccs.length} 组 / ${graph.dynamicCycleModuleCount} 个模块 (基线上限 ${limits.maxDynamicCycleModules}) ${graph.dynamicCycleModuleCount <= limits.maxDynamicCycleModules ? 'PASS' : 'FAIL'}`,
    `[arch-guard] 3) NEBULA_INCLUDE_E2E_PROBES=0 探针剔除: ${probes.ok ? 'PASS (0 残留)' : `FAIL (${probes.leaks.map((l) => l.token).join(', ')})`}`,
    `[arch-guard] 4) 文件行数门禁: 重点拆分文件 ${lineCheck.splitFiles.length} 个均 <= ${limits.maxSplitTargetLines} 行, 全仓 ${lineCheck.totalProdFiles} 个生产 JS/CSS 最大 ${lineCheck.maxFile.lines} 行 (${lineCheck.maxFile.file}, 上限 ${limits.maxProdFileLines}) ${lineCheck.ok ? 'PASS' : 'FAIL'}`,
  ];
  for (const sf of lineCheck.splitFiles) {
    lines.push(`    - ${sf.file}: ${sf.lines} 行`);
  }
  if (result.failures.length) {
    lines.push('[arch-guard] 失败明细:');
    for (const msg of result.failures) lines.push(`  ✗ ${msg}`);
  }
  return lines.join('\n');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const result = await runArchGuards();
  console.log(formatReport(result));
  if (!result.ok) process.exit(1);
}
