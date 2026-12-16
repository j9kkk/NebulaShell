export { createFakeDom, FakeEvent, FakeCustomEvent, FakeKeyboardEvent, FakeMouseEvent, FakeEvent as Event } from './vm-fake-dom.mjs';
export { matchesSelector } from './vm-selectors.mjs';

// 通用 VM 模块加载器 + 轻量假 DOM。
//
// 目的：在 node:test 里直接运行真实的前端 ES 模块（src/modules/*.js），
// 只把外部边界（core.js / @xterm/* / DOM 全局）注入为 stub；未显式 stub 的
// 同域模块与 src/shared/*.js 会按真实路径递归加载，拆分子模块时测试不需要
// 重写 linker 样板。
//
// 用法：
//   const { document, window, globals } = createFakeDom();
//   const ns = await loadModule('src/modules/settings.js', {
//     stubs: { 'src/modules/core.js': coreStub },
//     globals,
//   });
//
// stubs 的 key 支持：
//   - 仓库相对路径：'src/modules/core.js'（推荐）
//   - 第三方裸模块名：'@xterm/xterm'
//   - 相对写法：'./core.js'（按当前导入方解析，仅当仓库相对路径不可用时兜底）
// 未在 stub 对象里列出的具名导入默认会报错；如 stub 提供 `__fallback` 函数，
// 缺失的名字会用 __fallback(name) 兜底（entry.js 这类大依赖面的模块用）。

import vm from 'node:vm';
import path from 'node:path';
import { existsSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '../..');

// 去掉注释（保留换行以便按行/语句边界匹配），并抹掉模板字符串内容，
// 避免注释里或字符串里出现的 import/export 被误当成真实语句。
function stripComments(code) {
  let out = '';
  let i = 0;
  const n = code.length;
  while (i < n) {
    const ch = code[i];
    const next = code[i + 1];
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && code[i] !== '\n' && code[i] !== '\r') i += 1;
      out += ' ';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(code[i] === '*' && code[i + 1] === '/')) {
        if (code[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      out += ' ';
      continue;
    }
    if (ch === '`') {
      // 模板字符串（可能跨行）整体置空，只保留换行
      i += 1;
      while (i < n) {
        const c = code[i];
        if (c === '\\') { i += 2; continue; }
        if (c === '`') { i += 1; break; }
        if (c === '\n') out += '\n';
        i += 1;
      }
      out += ' ';
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < n) {
        const c = code[i];
        if (c === '\\') {
          out += c + (code[i + 1] ?? '');
          i += 2;
          continue;
        }
        out += c;
        i += 1;
        if (c === quote) break;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function parseNamedList(inner) {
  const names = [];
  for (const part of inner.split(',')) {
    const piece = part.trim();
    if (!piece) continue;
    const imported = piece.split(/\s+as\s+/)[0].trim();
    if (imported) names.push(imported.replace(/^['"]|['"]$/g, ''));
  }
  return names;
}

function parseImportClause(clause) {
  const names = [];
  const rest = clause.trim();
  if (!rest) return names;
  const braceIdx = rest.indexOf('{');
  const before = (braceIdx >= 0 ? rest.slice(0, braceIdx) : rest).replace(/,/g, ' ').trim();
  if (before && !before.startsWith('*') && before !== 'type') {
    // default import（`import def from` / `import def, { ... } from`）
    const first = before.split(/\s+/)[0];
    if (first && first !== '*' && first !== 'type') names.push('default');
  }
  if (braceIdx >= 0) {
    const braceEnd = rest.indexOf('}', braceIdx);
    const inner = braceEnd >= 0 ? rest.slice(braceIdx + 1, braceEnd) : rest.slice(braceIdx + 1);
    names.push(...parseNamedList(inner));
  }
  return names;
}

export function parseImports(code) {
  const clean = stripComments(code);
  const bySpec = new Map();
  const add = (spec, name) => {
    const list = bySpec.get(spec) || [];
    if (!list.includes(name)) list.push(name);
    bySpec.set(spec, list);
  };
  const ensure = (spec) => {
    if (!bySpec.has(spec)) bySpec.set(spec, []);
  };

  // import ... from 'x' / import 'x'（按语句/行边界匹配，不跨注释或副作用 import）
  const importRe = /(?:^|[\n;])\s*import\s+(?!\()([^;'"`]*?\s+from\s+)?(['"])([^'"]+)\2/gm;
  let m;
  while ((m = importRe.exec(clean))) {
    const clause = (m[1] || '').replace(/\s+from\s+$/, '').trim();
    const spec = m[3];
    ensure(spec);
    if (clause) for (const name of parseImportClause(clause)) add(spec, name);
  }

  // export { ... } from 'x' / export * from 'x' / export * as ns from 'x'
  const exportFromRe = /(?:^|[\n;])\s*export\s+(\{([^}]*)\}|\*(?:\s+as\s+[$\w]+)?)\s+from\s+(['"])([^'"]+)\3/gm;
  while ((m = exportFromRe.exec(clean))) {
    const spec = m[4];
    ensure(spec);
    if (m[2] !== undefined) {
      for (const name of parseNamedList(m[2])) add(spec, name);
    }
  }
  return bySpec;
}

function isBare(spec) {
  return !spec.startsWith('.') && !spec.startsWith('/');
}

function normalizeRepoRel(p) {
  return p.split(path.sep).join('/').replace(/^\.\//, '');
}

function makeSyntheticModule(context, stub, requestedNames, label) {
  if (stub === null || typeof stub !== 'object') {
    throw new Error(`[vm-module-loader] stub for "${label}" must be an object, got ${typeof stub}`);
  }
  const names = new Set(requestedNames);
  for (const key of Object.keys(stub)) {
    if (key.startsWith('__')) continue;
    names.add(key);
  }
  // default export if stub has __default
  if ('__default' in stub) names.add('default');
  const missing = [];
  const values = {};
  for (const name of names) {
    if (name === '*') continue;
    let value;
    if (name === 'default' && '__default' in stub) value = stub.__default;
    else if (Object.prototype.hasOwnProperty.call(stub, name)) value = stub[name];
    else if (typeof stub.__fallback === 'function') value = stub.__fallback(name);
    else missing.push(name);
    values[name] = value;
  }
  if (missing.length) {
    throw new Error(`[vm-module-loader] stub "${label}" missing export(s): ${missing.join(', ')}`);
  }
  const exportNames = [...names].filter((n) => n !== '*');
  return new vm.SyntheticModule(exportNames, function init() {
    for (const name of exportNames) this.setExport(name, values[name]);
  }, { context, identifier: `stub:${label}` });
}

export async function loadModule(relPath, { stubs = {}, globals = {}, onModule = null } = {}) {
  const entryResolved = path.isAbsolute(relPath)
    ? normalizeRepoRel(path.relative(REPO_ROOT, relPath))
    : normalizeRepoRel(relPath);
  const contextObj = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    URL,
    URLSearchParams,
    Blob,
    TextEncoder,
    TextDecoder,
    performance: globalThis.performance,
    structuredClone: globalThis.structuredClone,
    crypto: globalThis.crypto,
    atob: globalThis.atob,
    btoa: globalThis.btoa,
    ...globals,
  };
  const context = vm.createContext(contextObj, { name: `vm-module-loader:${entryResolved}` });
  const moduleCache = new Map();
  const pendingModules = new Map();
  const importsCache = new Map();
  const syntheticCache = new Map();
  const sourceCache = new Map();

  async function readSource(resolved) {
    if (!sourceCache.has(resolved)) sourceCache.set(resolved, await readFile(path.join(REPO_ROOT, resolved), 'utf8'));
    return sourceCache.get(resolved);
  }

  function findStub(rawKey, resolvedKey) {
    if (resolvedKey && Object.prototype.hasOwnProperty.call(stubs, resolvedKey)) return { stub: stubs[resolvedKey], label: resolvedKey };
    if (Object.prototype.hasOwnProperty.call(stubs, rawKey)) return { stub: stubs[rawKey], label: rawKey };
    // './x.js' 兜底匹配 resolved 的 tail
    if (resolvedKey) {
      const withDot = './' + resolvedKey.split('/').slice(-1)[0];
      if (rawKey === withDot && Object.prototype.hasOwnProperty.call(stubs, rawKey)) return { stub: stubs[rawKey], label: rawKey };
    }
    return null;
  }

  function resolveRelative(importerResolved, specifier) {
    const baseDir = path.posix.dirname(importerResolved);
    let resolved = path.posix.normalize(path.posix.join(baseDir, specifier));
    if (resolved.startsWith('../')) throw new Error(`[vm-module-loader] import escapes repo root: "${specifier}" from ${importerResolved}`);
    if (!path.posix.extname(resolved) || !existsSync(path.join(REPO_ROOT, resolved))) {
      if (existsSync(path.join(REPO_ROOT, resolved + '.js'))) resolved += '.js';
    }
    return resolved;
  }

  // 只实例化并缓存，不做 link/evaluate；link 生命周期完全交给顶层 entry.link()。
  // 注意：Node 的 link 会对同层依赖并发调用 linker，因此必须在任何 await 之前
  // 把 in-flight Promise 写入缓存，保证每个 resolved 在菱形依赖下只实例化/求值一次。
  async function instantiate(resolved) {
    if (moduleCache.has(resolved)) return moduleCache.get(resolved);
    if (pendingModules.has(resolved)) return pendingModules.get(resolved);
    const full = path.join(REPO_ROOT, resolved);
    if (!existsSync(full) || !statSync(full).isFile()) {
      throw new Error(`[vm-module-loader] module not found: ${resolved}`);
    }
    const pending = (async () => {
      try {
        const code = await readSource(resolved);
        importsCache.set(resolved, parseImports(code));
        const mod = new vm.SourceTextModule(code, { context, identifier: resolved });
        moduleCache.set(resolved, mod);
        return mod;
      } finally {
        pendingModules.delete(resolved);
      }
    })();
    pendingModules.set(resolved, pending);
    return pending;
  }

  function syntheticFor(hit, requested) {
    const key = `${hit.label}|${[...new Set(requested)].sort().join(',')}`;
    if (!syntheticCache.has(key)) syntheticCache.set(key, makeSyntheticModule(context, hit.stub, requested, hit.label));
    return syntheticCache.get(key);
  }

  async function linker(specifier, referencingModule) {
    const importer = referencingModule.identifier;
    const requested = importsCache.get(importer)?.get(specifier) || [];
    if (isBare(specifier)) {
      const hit = findStub(specifier, null);
      if (!hit) throw new Error(`[vm-module-loader] external import "${specifier}" from ${importer} has no stub`);
      return syntheticFor(hit, requested);
    }
    const resolved = resolveRelative(importer, specifier);
    const hit = findStub(specifier, resolved);
    if (hit) return syntheticFor(hit, requested);
    if (!existsSync(path.join(REPO_ROOT, resolved))) {
      throw new Error(`[vm-module-loader] Unexpected import "${specifier}" from ${importer} (resolved ${resolved})`);
    }
    return instantiate(resolved);
  }

  const entry = await instantiate(entryResolved);
  await entry.link(linker);
  await entry.evaluate();
  if (typeof onModule === 'function') {
    for (const [resolved, mod] of moduleCache) onModule(resolved, mod.namespace);
  }
  return entry.namespace;
}
