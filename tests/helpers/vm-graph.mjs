import vm from 'node:vm';
import path from 'node:path';

/**
 * 按真实文件递归加载 ES 模块图（vm.SourceTextModule），相对 specifier 按所在文件目录解析。
 * stubs 的 key 按 entry 文件所在目录解析成绝对路径；模块图内任何同绝对路径的 import 都命中该桩。
 * 返回 { namespace, module }。并发 link 时缓存 Promise，避免把仍在 linking 的模块交给 Node。
 */
export async function loadVmGraph(entryRel, { context, stubs = {}, extraStubs = {} } = {}) {
  const root = process.cwd();
  const entryAbs = path.resolve(root, entryRel);
  const stubByAbs = new Map();
  for (const [k, v] of Object.entries(stubs)) stubByAbs.set(path.resolve(path.dirname(entryAbs), k), v);
  for (const [k, v] of Object.entries(extraStubs)) stubByAbs.set(path.resolve(root, k), v);
  const cache = new Map(); // abs -> { module, promise? }

  const { readFileSync } = await import('node:fs');

  function load(abs) {
    if (cache.has(abs)) {
      const rec = cache.get(abs);
      return rec.promise || rec.module;
    }
    if (stubByAbs.has(abs)) {
      const m = stubByAbs.get(abs);
      if (!m || typeof m.status === 'undefined') throw new Error(`vm stub is not a Module: ${abs}`);
      cache.set(abs, { module: m });
      return m;
    }
    const code = readFileSync(abs, 'utf8');
    const mod = new vm.SourceTextModule(code, { context, identifier: abs });
    const rec = { module: mod };
    rec.promise = (async () => {
      await mod.link((specifier) => {
        if (!specifier.startsWith('.') && !specifier.startsWith('/')) {
          throw new Error(`unexpected bare import ${specifier} from ${abs}`);
        }
        return load(path.resolve(path.dirname(abs), specifier));
      });
      return mod;
    })();
    cache.set(abs, rec);
    return rec.promise;
  }

  const mod = await load(entryAbs);
  if (mod.status !== 'evaluated') await mod.evaluate();
  return { namespace: mod.namespace, module: mod };
}
