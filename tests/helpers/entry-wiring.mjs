// 把 entry.js 的 setupWorkspaceCommands() 从源码里取出来,在测试自己的 vm context
// 里执行:注册表是真实的 commands.js(命令定义/禁用原因/曝光层级都是生产代码),
// 其余 import 绑定与 entry.js 自己的顶层函数给惰性桩。
//
// 这样 G-5 这类「右键菜单必须走注册表」的门禁断言的对象是真实注册结果,
// 而不是测试里另写一份命令定义(否则生产实现改了测试也不会红)。
import assert from 'node:assert/strict';

export function wiringSource(entrySource) {
  const wiring = entrySource.match(/^function setupWorkspaceCommands\(\) \{[\s\S]*?^}/m)?.[0];
  assert.ok(wiring, 'entry.js 里找不到 setupWorkspaceCommands()');
  return wiring;
}

/// entry.js 的全部 import 绑定名(具名 + 默认)
export function importedNames(entrySource) {
  const names = new Set();
  for (const line of entrySource.matchAll(/^import\s+(?:\{([^}]+)\}|(\w+))\s+from\s+['"]/gm)) {
    if (line[1]) {
      for (const part of line[1].split(',')) {
        const name = part.trim().split(/\s+as\s+/).pop();
        if (name) names.add(name);
      }
    } else if (line[2]) names.add(line[2]);
  }
  return names;
}

/// entry.js 顶层函数/常量的名字:注册表里 `run: openAbout` 是立即求值的,
/// 缺了会 ReferenceError,实现体不在断言范围内所以给桩。
export function localNames(entrySource) {
  return new Set([
    ...[...entrySource.matchAll(/^(?:export )?(?:async )?function (\w+)\s*\(/gm)].map((m) => m[1]),
    ...[...entrySource.matchAll(/^(?:export )?const (\w+) =/gm)].map((m) => m[1]),
  ]);
}

/// 把绑定装进 context 并返回可执行的 setupWorkspaceCommands() 源码。
/// adapters 里的真实依赖优先;其余 import/顶层函数缺省都是 no-op 桩。
export function installEntryBindings(context, entrySource, adapters = {}) {
  const stub = () => undefined;
  for (const [name, value] of Object.entries(adapters)) context[name] = value;
  for (const name of importedNames(entrySource)) {
    if (!(name in adapters) && !(name in context)) context[name] = stub;
  }
  for (const name of localNames(entrySource)) {
    if (!(name in context)) context[name] = stub;
  }
  return wiringSource(entrySource);
}
