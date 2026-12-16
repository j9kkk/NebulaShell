// 在测试的 vm context 里直接加载真实的入口导出模块(不再对 entry.js 做函数体正则切片):
// - loadEntryWiring(): 执行 src/modules/entry/command-registry.js 的 setupWorkspaceCommands();
// - loadContextMenus(): 返回 src/modules/entry/context-menus.js 的真实导出;
// - captureCommandRegistry(): 用捕获桩跑真实注册表,拿到 { id: definition } 与 bindMenuButton 调用。
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const stub = () => undefined;
const COMMAND_REGISTRY_URL = new URL('../../src/modules/entry/command-registry.js', import.meta.url);
const CONTEXT_MENUS_URL = new URL('../../src/modules/entry/context-menus.js', import.meta.url);

export function importedSpecs(source) {
  const specs = new Map();
  for (const m of source.matchAll(/^import\s+\{([^}]+)\}\s+from\s+'([^']+)';/gm)) {
    const names = m[1].split(',').map((s) => s.trim()).filter(Boolean);
    specs.set(m[2], names);
  }
  return specs;
}

export function applyBindings(context, specs, adapters = {}) {
  for (const [name, value] of Object.entries(adapters)) context[name] = value;
  for (const names of specs.values()) {
    for (const name of names) {
      if (context[name] === undefined) context[name] = stub;
    }
  }
}

export async function loadVmModule(context, url, adapters = {}) {
  const source = await readFile(url, 'utf8');
  const specs = importedSpecs(source);
  applyBindings(context, specs, adapters);
  const module = new vm.SourceTextModule(source, { context, identifier: url.pathname });
  const synthetic = new Map();
  await module.link((specifier) => {
    if (!synthetic.has(specifier)) {
      const names = specs.get(specifier);
      if (!names) throw new Error(`Unmapped import ${specifier} in ${url.pathname}`);
      const namesCopy = [...names];
      synthetic.set(specifier, new vm.SyntheticModule(namesCopy, function () {
        for (const name of namesCopy) this.setExport(name, context[name] === undefined ? stub : context[name]);
      }, { context }));
    }
    return synthetic.get(specifier);
  });
  await module.evaluate();
  return module.namespace;
}

/// 在 context 里加载真实入口导出模块并执行命令注册。
export async function loadEntryWiring(context, adapters = {}) {
  const ns = await loadVmModule(context, COMMAND_REGISTRY_URL, adapters);
  ns.setupWorkspaceCommands();
  return ns;
}

/// 在 context 里加载真实终端右键菜单模块。
export async function loadContextMenus(context, adapters = {}) {
  return loadVmModule(context, CONTEXT_MENUS_URL, adapters);
}

/// 用捕获桩运行真实 command-registry.js,返回注册表定义与 bindMenuButton 调用。
export async function captureCommandRegistry() {
  const definitions = new Map();
  const bindMenuCalls = [];
  const context = vm.createContext({
    document: { getElementById: () => null, addEventListener: () => {}, dispatchEvent: () => {} },
  });
  await loadEntryWiring(context, {
    document: context.document,
    $: () => null,
    registerCommand: (id, definition) => { definitions.set(id, definition); },
    bindMenuButton: (el, items, opts) => { bindMenuCalls.push({ el, items, opts }); },
    bindCommandButtons: () => {},
    refreshCommandStates: () => {},
    state: { sessions: new Map(), tabs: new Map(), broadcast: null },
  });
  return { definitions, bindMenuCalls };
}
