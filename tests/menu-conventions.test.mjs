// 菜单命名 / 省略号 / 快捷键展示的回归测试(守 docs/menu-conventions.md)。
//
// 防回归对象(审计 P0/P1 的复发路径):
//   - 名称第二份拷贝:菜单 spec 的 text、commandMenuItem 的 label 覆盖、HTML title
//   - 省略号:标签里手写「…」、菜单面出现「…」、canonical 泄漏到命令面板/设置页
//   - 快捷键:显示键位与实际绑定脱节、两个动作占同一键位、原生菜单加速键被静默丢弃
//
// 断言对象是**真实注册的命令**(在 vm 里执行 entry.js 的 setupWorkspaceCommands),
// 不是源码文本快照。改文案/改键位必须先改规范表,否则这里失败。

import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

// ---------------------------------------------------------------- DOM 桩

class ClassList {
  constructor(el) { this.el = el; }
  _set() { return new Set(String(this.el.className || '').split(/\s+/).filter(Boolean)); }
  _write(set) { this.el.className = [...set].join(' '); }
  contains(name) { return this._set().has(name); }
  add(...names) { const s = this._set(); names.forEach((n) => s.add(n)); this._write(s); }
  remove(...names) { const s = this._set(); names.forEach((n) => s.delete(n)); this._write(s); }
  toggle(name, force) { const on = force ?? !this.contains(name); if (on) this.add(name); else this.remove(name); return on; }
}

class Element {
  constructor(tag = 'div') {
    this.tagName = String(tag).toUpperCase(); this.children = []; this.dataset = {};
    this.attributes = new Map(); this.style = {}; this.className = ''; this._text = '';
    this.addEventListener = () => {}; this.removeEventListener = () => {};
    this.classList = new ClassList(this);
  }
  setAttribute(name, value) {
    if (name.startsWith('data-')) this.dataset[name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(value);
    else this.attributes.set(name, String(value));
  }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  hasAttribute(name) { return this.attributes.has(name); }
  removeAttribute(name) { this.attributes.delete(name); }
  appendChild(child) { this.children.push(child); return child; }
  querySelectorAll() { return []; }
  querySelector() { return null; }
  contains() { return false; }
  focus() {}
  get isConnected() { return false; }
  set textContent(value) { this._text = String(value); }
  get textContent() { return this._text; }
}

class DocumentStub {
  constructor() {
    this.body = new Element('body'); this.activeElement = this.body;
    this.listeners = new Map();
  }
  createElement(tag) { return new Element(tag); }
  querySelectorAll() { return []; }
  querySelector() { return null; }
  getElementById() { return null; }
  addEventListener(type) { if (!this.listeners.has(type)) this.listeners.set(type, []); }
  dispatchEvent(event) { (this.listeners.get(event?.type) || []).forEach((fn) => fn(event)); return true; }
}

// ---------------------------------------------------------------- 规范表

// 规范表的可执行副本与渲染验收脚本共用(tests/menu-conventions.data.mjs)。
import { CONVENTIONS, DIALOGS, DYNAMIC, LOCAL_ONLY, ACCEL, QUICK_ACTIONS, CTX_GROUP_ORDER, PC_ROOT, MAC_COLUMNS } from './menu-conventions.data.mjs';

// ---------------------------------------------------------------- 装载真实模块

const PLATFORM_ARG = { mac: 'darwin', win: 'windows', linux: 'linux' };
const PLATFORM_INDEX = { mac: 0, win: 1, linux: 2 };

async function loadModules(platform = 'darwin') {
  const document = new DocumentStub();
  const window = { nebula: { platform }, innerWidth: 1200, innerHeight: 800 };
  const EventStub = class { constructor(type, init = {}) { this.type = type; Object.assign(this, init); } };
  const context = vm.createContext({
    console, document, window, navigator: { userAgent: '' }, performance,
    Event: EventStub, CustomEvent: EventStub, KeyboardEvent: EventStub, MouseEvent: EventStub,
    MutationObserver: class { observe() {} disconnect() {} },
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    requestAnimationFrame: () => 0, cancelAnimationFrame: () => {},
  });
  const cache = new Map();
  const load = async (name) => {
    const file = name.startsWith('../') ? name.replace('../', '../src/') : `../src/modules/${name}`;
    if (!cache.has(name)) cache.set(name, new vm.SourceTextModule(
      await readFile(new URL(file, import.meta.url), 'utf8'), { context, identifier: name },
    ));
    return cache.get(name);
  };
  const linker = (specifier) => load(specifier.startsWith('../') ? specifier : specifier.replace('./', ''));
  for (const name of ['core.js', 'commands.js', 'keymap.js']) {
    const mod = await load(name);
    // commands.js 已经带起 keymap.js:同一模块不能再 link 一次
    if (mod.status !== 'unlinked') continue;
    await mod.link(linker);
    await mod.evaluate();
  }
  const menuSpec = await import('../src/shared/menu-spec.js');
  return {
    document,
    window,
    context,
    load,
    linker,
    core: cache.get('core.js').namespace,
    commands: cache.get('commands.js').namespace,
    keymap: cache.get('keymap.js').namespace,
    menuSpec,
  };
}

// 在 vm 里执行 entry.js 的 setupWorkspaceCommands():注册表是真实代码注册的,
// 不是从源码里抠字符串。其余 import 绑定给惰性桩(enabled/run 不会被调用)。
async function loadRegistry(platform = 'darwin') {
  const env = await loadModules(platform);
  const { context, core, commands, document } = env;
  const entrySource = await readFile(new URL('../src/modules/entry.js', import.meta.url), 'utf8');
  const wiring = entrySource.match(/^function setupWorkspaceCommands\(\) \{[\s\S]*?^\}/m)?.[0];
  assert.ok(wiring, 'entry.js 里找不到 setupWorkspaceCommands()');

  const stub = () => undefined;
  const imported = new Set();
  for (const line of entrySource.matchAll(/^import\s+(?:\{([^}]+)\}|(\w+))\s+from\s+['"]/gm)) {
    if (line[1]) {
      for (const part of line[1].split(',')) {
        const name = part.trim().split(/\s+as\s+/).pop();
        if (name) imported.add(name);
      }
    } else if (line[2]) imported.add(line[2]);
  }
  const adapters = {
    registerCommand: commands.registerCommand,
    state: core.state,
    activeTab: () => null,
    focusedPaneId: () => null,
    leafCount: stub,
    paneOwner: () => null,
    uiPrefs: () => ({ hostDensity: 'comfortable', favoriteHostIds: [], collapsedGroups: [] }),
    $: () => new Element('div'),
    document,
    refreshCommandStates: commands.refreshCommandStates,
    bindCommandButtons: commands.bindCommandButtons,
  };
  for (const [name, value] of Object.entries(adapters)) context[name] = value;
  for (const name of imported) if (!(name in adapters)) context[name] = stub;
  // entry.js 自己的顶层函数(如 openAbout)也按名字解析:注册表里 `run: openAbout`
  // 是立即求值的,缺了就会 ReferenceError;实现体不在本次断言范围内。
  const locals = new Set([
    ...[...entrySource.matchAll(/^(?:export )?(?:async )?function (\w+)\s*\(/gm)].map((m) => m[1]),
    ...[...entrySource.matchAll(/^(?:export )?const (\w+) =/gm)].map((m) => m[1]),
  ]);
  for (const name of locals) if (!(name in context) && !(name in adapters)) context[name] = stub;

  // 注册表里每一条命令都是正式命令 —— 没有 internal 兼容别名层
  assert.equal(entrySource.match(/^registerCommand\('panel\.[^\n]*$/gm), null,
    'entry.js 顶层不允许再注册 internal 兼容别名');
  vm.runInContext(`${wiring}\nsetupWorkspaceCommands();`, context);
  return env;
}

const ids = (obj) => Object.keys(obj).sort();

/// 加载真实 menubar.js:与注册表共用同一个 vm context 与同一份 commands 单例,
/// rootMenuItems() 跑的是生产映射代码(不是测试里另写一份声明树)。
/// triggerBtn() = core.$('#menubar .menubar-trigger'),这里给一个 DOM 桩让它算「已构建」。
async function loadMenubar(platform = 'windows') {
  const env = await loadRegistry(platform);
  const trigger = new Element('button');
  trigger.disabled = false;
  trigger.setAttribute('aria-expanded', 'false');
  env.document.querySelector = (sel) => (sel === '#menubar .menubar-trigger' ? trigger : null);
  const mod = await env.load('menubar.js');
  if (mod.status === 'unlinked') {
    await mod.link(env.linker);
    await mod.evaluate();
  }
  return { ...env, menubar: mod.namespace, trigger };
}

const plain = (value) => JSON.parse(JSON.stringify(value));


// 键位 spec → 合成事件(用真实 event.code,匹配逻辑优先物理键位)
function eventOf(spec) {
  const parts = String(spec).split('+').map((s) => s.trim()).filter(Boolean);
  const event = { key: '', code: '', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false };
  const named = { enter: ['Enter', 'Enter'], esc: ['Escape', 'Escape'], tab: ['Tab', 'Tab'], space: [' ', 'Space'],
    up: ['ArrowUp', 'ArrowUp'], down: ['ArrowDown', 'ArrowDown'], left: ['ArrowLeft', 'ArrowLeft'], right: ['ArrowRight', 'ArrowRight'] };
  for (const part of parts) {
    const k = part.toLowerCase();
    if (k === 'cmd' || k === 'meta') event.metaKey = true;
    else if (k === 'ctrl') event.ctrlKey = true;
    else if (k === 'alt') event.altKey = true;
    else if (k === 'shift') event.shiftKey = true;
    else if (k === '1..9') { event.key = '3'; event.code = 'Digit3'; }
    else if (named[k]) [event.key, event.code] = named[k];
    else if (/^f\d+$/.test(k)) { event.key = k.toUpperCase(); event.code = k.toUpperCase(); }
    else if (k.length === 1) { event.key = k; event.code = /[0-9]/.test(k) ? `Digit${k}` : `Key${k.toUpperCase()}`; }
    else { event.key = k; event.code = k; }
  }
  return event;
}

// ---------------------------------------------------------------- 1. 改名表

test('canonical 文案与规范 §6.1 改名表逐字一致,且全部命令已注册', async () => {
  const { commands } = await loadRegistry();
  const listed = commands.listCommands();
  const actual = [...listed].map((c) => c.id).sort();
  assert.deepEqual(actual, ids(CONVENTIONS),
    '注册命令集合与规范表不一致(新增/删除命令必须同步规范)');
  for (const [id, [label]] of Object.entries(CONVENTIONS)) {
    assert.equal(commands.commandState(id).label, label, `${id} 的 canonical 文案偏离 §6.1`);
  }
  // 动态文案只允许白名单里的变体,且无 ctx 时必须回落 canonical
  for (const [id, variants] of Object.entries(DYNAMIC)) {
    const label = commands.commandState(id).label;
    assert.ok(variants.includes(label), `${id} 的动态文案「${label}」不在 N5 白名单`);
  }
});

test('keymap 的 label 与注册表逐字相同(N4:同一动作只有一个名字)', async () => {
  const { commands, keymap } = await loadRegistry();
  let compared = 0;
  for (const [action, def] of Object.entries(keymap.DEFAULT_KEYMAP)) {
    if (!CONVENTIONS[action]) continue; // tab.switch / files.selectAll 只作键位,不是命令
    const expected = DYNAMIC[action] ? null : CONVENTIONS[action][0];
    if (expected === null) {
      assert.ok(DYNAMIC[action].includes(def.label), `${action} 的 keymap label 不在 N5 白名单`);
    } else {
      assert.equal(def.label, expected, `${action} 的 keymap label 与注册表/规范不一致`);
    }
    assert.equal(def.label, commands.commandState(action).label, `${action} 的 keymap label 必须等于 canonical`);
    compared++;
  }
  assert.ok(compared >= 30, `只比对了 ${compared} 个动作,疑似装配失败`);
});

// ---------------------------------------------------------------- 2. 省略号

test('标签源码里没有省略号:canonical 不含「…」也不含「...」(E1/I3)', async () => {
  const { commands } = await loadRegistry();
  for (const command of commands.listCommands()) {
    assert.equal(command.label.includes('…'), false, `${command.id} 的 canonical 文案手写了「…」`);
    assert.equal(command.label.includes('...'), false, `${command.id} 的 canonical 文案用了三个点`);
    assert.equal(/\s$/.test(command.label), false, `${command.id} 的 canonical 文案以空格结尾`);
  }
});

test('菜单面零省略号:菜单文案与 canonical 完全一致,「…」只出现在动态提示里(E2/E4/E7)', async () => {
  const { commands } = await loadRegistry();
  for (const command of commands.listCommands()) {
    const menu = commands.menuLabelOf(command.id);
    const bare = commands.commandState(command.id).label;
    // 菜单面与命令面板/设置页同一份 canonical —— 不再有「渲染层追加 …」这层
    assert.equal(menu, bare, `${command.id} 的菜单文案必须与 canonical 一致`);
    assert.equal(menu.includes('…'), false, `${command.id} 的菜单文案出现「…」`);
    assert.equal(menu.includes('...'), false, `${command.id} 的菜单文案出现三个点`);
    assert.equal(bare.includes('…'), false, `${command.id} 的 canonical 出现「…」`);
  }
});

test('kind 与实际行为一致:dialog 集合与规范表相符,且文案不再靠「…」暗示(P0-2/E4)', async () => {
  const { commands } = await loadRegistry();
  const listed = commands.listCommands();
  const dialogs = [...listed].filter((c) => c.kind === 'dialog').map((c) => c.id).sort();
  assert.deepEqual(dialogs, [...DIALOGS].sort(), 'kind: dialog 的集合与规范表不一致');
  // 对话类动作的菜单文案同样不带「…」:信号由 kind 与对话框本身表达
  for (const id of dialogs) {
    assert.equal(commands.menuLabelOf(id).includes('…'), false, `${id} 是 dialog,但菜单文案不该带「…」`);
  }
});

// ---------------------------------------------------------------- 3. 快捷键

test('每个平台的快捷键显示与规范 §7.1 逐字一致(S2/S9/S3)', async () => {
  for (const [platform, index] of Object.entries({ mac: 0, win: 1, linux: 2 })) {
    const { keymap } = await loadModules(PLATFORM_ARG[platform]);
    for (const [action, expected] of Object.entries(ACCEL)) {
      assert.equal(keymap.accelOf(action), expected[index], `${platform} 平台 ${action} 的键位显示偏离 §7.1`);
    }
  }
});

test('显示了就必须真绑得上:每个主键位的事件都能命中该动作(S6)', async () => {
  for (const [platform, index] of Object.entries({ mac: 0, win: 1, linux: 2 })) {
    const { keymap } = await loadModules(PLATFORM_ARG[platform]);
    for (const [action, expected] of Object.entries(ACCEL)) {
      if (!expected[index]) continue; // 平台无此键(S7)
      const spec = keymap.specOf(action);
      assert.ok(spec, `${platform} ${action} 显示了键位却没有绑定`);
      assert.equal(keymap.matchAction(action, eventOf(spec)), true, `${platform} ${action} 显示的键位触发不了自己`);
      // 第二键位也必须能触发(只有一个时就是主键位)
      for (const extra of keymap.specsOf(action)) {
        assert.equal(keymap.matchAction(action, eventOf(extra)), true, `${platform} ${action} 的键位 ${extra} 绑不上`);
      }
    }
  }
});

test('同一平台不得有两个命令占同一快捷键(仅 ⌘A 的终端/文件作用域豁免)(S5)', async () => {
  for (const [platform, index] of Object.entries({ mac: 0, win: 1, linux: 2 })) {
    const { keymap } = await loadModules(PLATFORM_ARG[platform]);
    const owners = new Map();
    for (const [action, expected] of Object.entries(ACCEL)) {
      const shown = keymap.accelOf(action);
      assert.equal(shown, expected[index]);
      if (!shown) continue;
      if (!owners.has(shown)) owners.set(shown, []);
      owners.get(shown).push(action);
    }
    const dupes = [...owners.entries()].filter(([, list]) => list.length > 1);
    const allowed = new Set(['⌘A', 'Ctrl+A']);
    for (const [key, list] of dupes) {
      assert.ok(allowed.has(key), `${platform} ${key} 被多个动作占用:${list.join(' / ')}`);
      assert.deepEqual([...list].sort(), ['files.selectAll', 'term.selectAll'], `${platform} ${key} 的豁免只给终端/文件全选`);
    }
    // ⌘T / Ctrl+Shift+T 只属于 tab.new(P1-4 不允许复发)
    assert.deepEqual(owners.get(platform === 'mac' ? '⌘T' : 'Ctrl+Shift+T'), ['tab.new'], `${platform} ⌘T 必须只属于新建标签`);
  }
});

test('原生菜单加速键:菜单里显示的每个键位都能转成 Tauri accelerator(S7/P1-5)', async () => {
  const { keymap, menuSpec, commands } = await loadRegistry('darwin');
  for (const id of menuSpec.menuCommandIds(menuSpec.specFor('mac'))) {
    const shown = keymap.accelOf(id);
    if (!shown) continue; // 平台无键或未绑键:菜单不显示键位
    const accelerator = keymap.toAccelerator(keymap.specOf(id));
    if (id === 'tab.switch') {
      assert.equal(accelerator, '', '范围键位不进原生菜单加速键(S9),按键由页面分发');
    } else {
      assert.ok(accelerator, `${id} 在菜单里显示 ${shown},但转不成 accelerator(原生菜单会静默丢掉键位)`);
    }
    assert.ok(keymap.specOf(id), `${id} 显示了键位但没有绑定`);
    assert.ok(commands.commandState(id), `${id} 在菜单里但没有注册`);
  }
});

// ---------------------------------------------------------------- 4. 菜单结构

test('菜单栏不存第二份文案:cmd 项无 text/accelerator:false,标签取自注册表(I2/S7)', async () => {
  const { menuSpec, commands } = await loadRegistry();
  const walk = (items, where) => {
    for (const item of items) {
      if (item === menuSpec.SEP) continue;
      if (item.predefined) {
        assert.equal(typeof item.text, 'string', `${where} 系统预定义项需要显示文本`);
        continue;
      }
      if (item.submenu) { walk(item.items, `${where} › ${item.submenu}`); continue; }
      assert.equal('text' in item, false, `${where} 的 ${item.cmd} 带了第二份文案 text`);
      assert.notEqual(item.accelerator, false, `${where} 的 ${item.cmd} 用 accelerator:false 隐藏已绑定的键位`);
      assert.ok(commands.commandState(item.cmd), `${where} 引用了未注册的命令 ${item.cmd}`);
      assert.ok(commands.menuLabelOf(item.cmd), `${item.cmd} 渲染成空文案`);
    }
  };
  for (const platform of ['mac', 'pc']) walk(menuSpec.specFor(platform), platform);
  // 平台声明树本身不带 only 残留(过滤后仍是干净的声明树)
  for (const platform of ['mac', 'pc']) {
    for (const node of menuSpec.specFor(platform)) {
      assert.equal(node.only, undefined, `${platform} 的声明树里残留了 only 限定`);
    }
  }
});

test('G-0 规范数据表与 SSOT 同源:快捷芯片 / 5 组顺序 / 一级终态', async () => {
  const { menuSpec } = await loadRegistry();
  assert.deepEqual(menuSpec.PC_QUICK_ACTIONS, QUICK_ACTIONS, '快捷芯片表必须与 menu-spec 一致');
  assert.deepEqual(menuSpec.CTX_GROUPS, CTX_GROUP_ORDER, '5 组顺序表必须与 menu-spec 一致');
  assert.deepEqual(menuSpec.specFor('pc').map((n) => n.submenu || (n.cmd === 'settings.open' ? '设置' : n.cmd)), PC_ROOT);
  assert.deepEqual(menuSpec.specFor('mac').map((m) => m.submenu), MAC_COLUMNS);
});

test('PC 收拢树结构:一级严格 7 项(5 领域子菜单 + 设置… + 更多 ▸)+ 4 枚高频快捷芯片', async () => {
  const { menuSpec, commands } = await loadRegistry();
  const pc = menuSpec.specFor('pc');
  // 一级项数不把分隔线算进去,也不许超过 7 —— 这是信息架构的硬门禁
  assert.equal(menuSpec.menuRootCount(pc), 7, `PC 一级必须严格 7 项,实际 ${menuSpec.menuRootCount(pc)}`);
  assert.deepEqual(pc.filter((node) => node !== menuSpec.SEP && node.cmd).map((node) => node.cmd),
    ['settings.open'], '一级只在「更多 ▸」之外留一条设置直达');
  assert.deepEqual(pc.filter((node) => node.submenu).map((node) => node.submenu),
    ['工作区与分屏', '终端与会话', '主机与连接', '效率工具', '视图与面板', '更多'], '5 个领域子菜单 + 更多');
  const sub = (name) => pc.find((node) => node.submenu === name).items.filter((it) => it !== menuSpec.SEP).map((it) => it.submenu || it.cmd);
  // 高频提权:新增文件分屏/分屏直接在工作区首屏;「新增文件分屏」同时保留兼容路径
  assert.deepEqual(sub('工作区与分屏'), ['tab.new', 'tab.file.add', 'pane.split', 'tab.rename', 'tabs.list', 'workspace.tile', 'pane.reflow', 'pane.zoom', 'files.revealLastDownload', 'workspace.close']);
  assert.deepEqual(sub('终端与会话'), ['session.search', 'term.copy', 'term.paste', 'term.selectAll', 'session.clear', 'session.reconnect', 'session.disconnect', 'session.readonly', 'session.log', 'session.log.folder', 'session.replay', 'session.record', 'tools.broadcast', 'session.diagnose']);
  assert.deepEqual(sub('主机与连接'), ['host.new', 'hosts.library', 'cloud.import', 'hosts.import', 'hosts.export', 'settings.fingerprints', 'view.hostDensity']);
  assert.deepEqual(sub('效率工具'), ['palette.open', 'tools.snippets', 'session.history', 'tools.batch', 'tools.forwards']);
  assert.deepEqual(sub('视图与面板'), ['panel.sidebar', 'panel.ai', 'panel.monitor', 'window.fullscreen']);
  // 低频应用级入口收进「更多」,整棵树仍只有一条退出
  assert.deepEqual(sub('更多'), ['app.about', 'app.checkUpdate', 'app.quit']);
  const quitOwners = pc.flatMap((node) => (node.items ? node.items.filter((it) => it !== menuSpec.SEP && it.cmd === 'app.quit').length : node.cmd === 'app.quit' ? 1 : 0));
  assert.equal(quitOwners.reduce((a, b) => a + b, 0), 1, '退出只能在树里出现一次');
  // 整棵树严格零重复、共 44 条唯一命令(G-1)
  const all = menuSpec.menuCommandList(pc);
  assert.equal(all.length, 44, `PC 收拢树应有 44 条命令,实际 ${all.length}`);
  assert.equal(new Set(all).size, 44);
  assert.deepEqual(all.filter((id, i) => all.indexOf(id) !== i), [], 'PC 树里出现重复命令');
  // 快捷芯片是镜像快捷槽:不占一级名额、不构成第二归属,但每一枚都必须命中已注册命令
  const quick = menuSpec.PC_QUICK_ACTIONS;
  assert.deepEqual(quick, ['tab.new', 'tab.file.add', 'host.new', 'palette.open'], '4 枚高频快捷芯片顺序固定');
  for (const id of quick) {
    assert.ok(commands.commandState(id), `快捷芯片引用了未注册的命令 ${id}`);
    assert.ok(all.includes(id), `快捷芯片 ${id} 也必须能在主菜单树里找到(镜像而非第二归属)`);
  }
});

test('macOS 7 栏结构:HIG 顺序、原「窗口」合入「视图」、42 条唯一命令、命令面板只在「帮助」出现一次', async () => {
  const { menuSpec } = await loadRegistry();
  const mac = menuSpec.specFor('mac');
  assert.deepEqual(mac.map((m) => m.submenu), ['NebulaShell', '文件', '编辑', '视图', '会话', '主机', '帮助'], '8 栏收拢为 7 栏');
  assert.equal(menuSpec.menuRootCount(mac), 7);
  // 原「窗口」栏的低频窗口操作并入「视图」,并保留 role:'window'(HIG 的窗口菜单合并语义)
  const view = mac.find((m) => m.submenu === '视图');
  assert.equal(view.role, 'window', '「视图」合并窗口栏后要带 role:window');
  assert.deepEqual(view.items.filter((it) => it.predefined).map((it) => it.predefined),
    ['Fullscreen', 'Minimize', 'Maximize'], '窗口类系统项住在「视图」里');
  // 「前置全部窗口」不能用系统预定义项:arrangeInFront: 不会还原最小化到 Dock 的窗口,
  // 必须走自己的命令(window.bringAllToFront → unminimize + show + set_focus)
  assert.equal(view.items.some((it) => it.predefined === 'BringAllToFront'), false,
    '「前置全部窗口」不得再挂系统预定义项');
  assert.equal(view.items.at(-1)?.cmd, 'window.bringAllToFront', '「视图」栏最后一项是自己的前置全部窗口命令');
  assert.equal(mac.some((m) => m.submenu === '窗口'), false, '「窗口」栏不再单独存在');
  const all = menuSpec.menuCommandList(mac);
  assert.equal(all.length, 42, `macOS 菜单栏应有 42 条命令,实际 ${all.length}`);
  assert.deepEqual(all.filter((id, i) => all.indexOf(id) !== i), [], 'macOS 菜单栏出现重复命令');
  // 命令面板是「帮助」栏的唯一入口(不再在「视图」重复一次)
  const holders = mac.filter((m) => m.items.some((it) => it !== menuSpec.SEP && it.cmd === 'palette.open')).map((m) => m.submenu);
  assert.deepEqual(holders, ['帮助']);
  // 「编辑」栏只剩系统预定义项 + 查找/清屏:命令历史回到「主机」栏
  const edit = mac.find((m) => m.submenu === '编辑').items.filter((it) => it.cmd).map((it) => it.cmd);
  assert.deepEqual(edit, ['session.search', 'session.clear']);
  // 「文件」栏保留「新增文件分屏」兼容路径
  const file = mac.find((m) => m.submenu === '文件').items.filter((it) => it.cmd).map((it) => it.cmd);
  assert.ok(file.includes('tab.file.add'), '「文件」栏保留新增文件分屏兼容路径');
  // 平台互斥:PC 独有 / macOS 独有
  const pc = new Set(menuSpec.menuCommandList(menuSpec.specFor('pc')));
  for (const id of ['term.copy', 'term.paste', 'term.selectAll', 'window.fullscreen']) {
    assert.equal(pc.has(id), true, `${id} 属于 Windows/Linux 菜单`);
    assert.equal(all.includes(id), false, `${id} 不应出现在 macOS 菜单(系统预定义项已覆盖)`);
  }
  assert.equal(pc.has('window.close'), false, 'window.close 只在 macOS 菜单');
  assert.equal(all.includes('window.close'), true);
});

test('G-2 曝光分层:命令面板 100% 可达,localOnly 严禁进主菜单', async () => {
  const { commands, menuSpec } = await loadRegistry();
  const listed = commands.listCommands();
  // 命令面板是全局可达面:每一条注册命令都在列表里
  assert.deepEqual([...listed].map((c) => c.id).sort(), ids(CONVENTIONS), '命令面板必须覆盖全部注册命令');
  const localOnly = [...listed].filter((c) => c.exposure === 'localOnly').map((c) => c.id).sort();
  assert.deepEqual(localOnly, [...LOCAL_ONLY].sort(), 'localOnly 命令集合与规范表不一致');
  // localOnly 严禁出现在任何平台的主菜单树里
  const inPc = new Set(menuSpec.menuCommandList(menuSpec.specFor('pc')));
  const inMac = new Set(menuSpec.menuCommandList(menuSpec.specFor('mac')));
  for (const id of LOCAL_ONLY) {
    assert.equal(inPc.has(id), false, `${id} 是 localOnly,不得进入 PC 主菜单`);
    assert.equal(inMac.has(id), false, `${id} 是 localOnly,不得进入 macOS 菜单栏`);
    // 但快捷键照常绑定(面板内/命令面板里可用)
    assert.ok(commands.commandState(id), `${id} 必须仍然注册`);
  }
  // 反向:菜单树里的每一条命令都必须注册且是 global 曝光
  for (const id of [...inPc, ...inMac]) {
    assert.ok(commands.commandState(id), `菜单引用了未注册命令 ${id}`);
    assert.equal(commands.exposureOf(id), 'global', `${id} 出现在主菜单却不是 global 曝光`);
  }
  // 全树零重复(G-1 数据面):PC 44 / macOS 42
  assert.equal(menuSpec.menuCommandList(menuSpec.specFor('pc')).length, 44);
  assert.equal(menuSpec.menuCommandList(menuSpec.specFor('mac')).length, 42);
});

test('G-1 menubar.js 真实渲染树:rootMenuItems() 展平 44 条唯一命令,与 specFor(\'pc\') 结构 1:1', async () => {
  const env = await loadMenubar();
  const { menubar, menuSpec, commands, keymap } = env;
  const root = menubar.rootMenuItems();
  // 展平渲染树(根层项 + 所有子菜单项,分隔线丢弃)
  const flatten = (items) => items.flatMap((node) => (node === '-' ? []
    : node.submenu ? flatten(node.submenu) : [node.command]));
  const rendered = flatten(root);
  const declared = menuSpec.menuCommandList(menuSpec.specFor('pc'));
  assert.equal(rendered.length, 44, `rootMenuItems() 实际渲染 ${rendered.length} 条命令,应为 44`);
  assert.deepEqual(plain(rendered), plain(declared), '渲染顺序/内容必须与 PC 声明树逐项一致');
  assert.equal(new Set(rendered).size, 44, 'rootMenuItems() 出现重复命令(G-1)');
  assert.equal(rendered.filter((id, i) => rendered.indexOf(id) !== i).length, 0, 'rootMenuItems() 全树重复数必须为 0');
  // 退出只在末尾出现一次:menubar.js 不许再手写拼接 app.quit
  assert.equal(rendered.filter((id) => id === 'app.quit').length, 1, 'app.quit 必须只出现一次且位于根层末区');
  assert.equal(rendered.at(-1), 'app.quit', '退出必须是根层最后一项');
  // 结构 1:1:子菜单标题、嵌套层级、前后分隔线全部一致
  const shapeOfRendered = (items) => items.map((node) => (node === '-' ? '-'
    : node.submenu ? { submenu: node.label, items: shapeOfRendered(node.submenu) }
      : { command: node.command }));
  const shapeOfSpec = (nodes) => nodes.map((node) => (node === menuSpec.SEP ? '-'
    : node.submenu ? { submenu: node.submenu, items: shapeOfSpec(node.items) }
      : { command: node.cmd }));
  assert.deepEqual(plain(shapeOfRendered(root)), plain(shapeOfSpec(menuSpec.specFor('pc'))),
    'menubar 渲染树与 specFor(\'pc\') 必须 1:1(节点类型/顺序/子菜单标题)');
  // 每一项的名称/键位/禁用态都来自注册表 —— 菜单不存第二份文案
  const listed = new Map(commands.listCommands().map((c) => [c.id, c]));
  const walk = (items) => {
    for (const node of items) {
      if (node === '-') continue;
      if (node.submenu) { walk(node.submenu); continue; }
      const info = commands.commandState(node.command);
      assert.equal(node.label, commands.menuLabelOf(node.command), `${node.command} 的菜单文案必须取自注册表`);
      assert.equal(node.disabled, !info.enabled, `${node.command} 的禁用态必须取自注册表`);
      const expectedKey = listed.get(node.command).shortcut ? keymap.accelOf(listed.get(node.command).shortcut) : '';
      assert.equal(node.key, expectedKey, `${node.command} 的键位槽必须取自注册表`);
    }
  };
  walk(root);
});

test('G-2 menubarSnapshot() 完整反映渲染树(根层 + 全部子菜单),不遗漏任何节点', async () => {
  const { menubar } = await loadMenubar();
  const root = menubar.rootMenuItems();
  const snapshot = menubar.menubarSnapshot();
  assert.equal(snapshot.built, true, 'trigger 存在时 menubarSnapshot 必须报告已构建');
  assert.equal(snapshot.mode, 'logo-dropdown');
  const snapshotNodes = (items) => items.map((node) => (node === '-' ? '-'
    : node.submenu ? { label: node.label, items: snapshotNodes(node.submenu) }
      : { command: node.command, label: node.label, key: node.key, checked: node.checked, disabled: node.disabled }));
  assert.deepEqual(plain(snapshot.tree), plain(snapshotNodes(root)),
    'menubarSnapshot().tree 必须与 rootMenuItems() 的完整树逐节点一致');
  const flatten = (items) => items.flatMap((node) => (node === '-' ? []
    : node.items ? flatten(node.items) : [node.command]));
  const commandsInTree = flatten(snapshot.tree);
  assert.equal(commandsInTree.length, 44, 'menubarSnapshot 必须包含全部 44 条命令(含子菜单)');
  assert.equal(new Set(commandsInTree).size, 44, 'menubarSnapshot 里出现重复命令');
  assert.deepEqual(plain(snapshot.titles.map((t) => t.text)),
    ['工作区与分屏', '终端与会话', '主机与连接', '效率工具', '视图与面板', '更多'], '根层暴露 5 个领域子菜单 + 更多');
});

test('G-4 零幽灵代理 DOM 与零 internal 别名:src/ 与 index.html 不再出现兼容残留', async () => {
  const readdir = (await import('node:fs/promises')).readdir;
  const dir = new URL('../src/modules/', import.meta.url);
  const sharedDir = new URL('../src/shared/', import.meta.url);
  const [html, css] = await Promise.all([
    readFile(new URL('../src/index.html', import.meta.url), 'utf8'),
    readFile(new URL('../src/style.css', import.meta.url), 'utf8'),
  ]);
  const sources = { 'src/index.html': html, 'src/style.css': css };
  for (const name of await readdir(dir)) {
    if (name.endsWith('.js')) sources[`src/modules/${name}`] = await readFile(new URL(name, dir), 'utf8');
  }
  // 共享层(src/shared)也算 src/:命令声明树、图标与格式工具里同样不许留兼容残留
  for (const name of await readdir(sharedDir)) {
    if (name.endsWith('.js')) sources[`src/shared/${name}`] = await readFile(new URL(name, sharedDir), 'utf8');
  }
  const FORBIDDEN = ['.session-cmd-proxies', 'btn-log-toggle', 'btn-clear', 'btn-readonly',
    'btn-file-tasks-status', 'btn-sidebar-toggle', 'btn-ai-toggle', 'panel.tools'];
  for (const [name, text] of Object.entries(sources)) {
    for (const needle of FORBIDDEN) {
      // 尾部必须是分隔符/#btn-clear-key 这类同前缀的合法 id 不算命中
      const hit = new RegExp(`${needle.replace(/[.#]/g, '\\$&')}(?![\\w-])`).test(text);
      assert.equal(hit, false, `${name} 里仍残留已下线的 ${needle}`);
    }
    assert.equal(/internal:\s*true/.test(text), false, `${name} 里仍有 internal:true 兼容别名`);
  }
  // 注册表里也不存在 3 条历史别名
  const { commands } = await loadRegistry();
  for (const id of ['panel.history', 'panel.snippets', 'panel.tools']) {
    assert.equal(commands.commandState(id), null, `${id} 是已下线命令,不得再注册`);
  }
  assert.ok(commands.commandState('panel.ai'), 'panel.ai 必须是正式命令');
});

test('index.html 的 data-title / aria-label 等于注册表文案(I6/P2-2)', async () => {
  const { commands } = await loadRegistry();
  const html = await readFile(new URL('../src/index.html', import.meta.url), 'utf8');
  for (const tag of html.match(/<[^>]*data-accel="[^"]*"[^>]*>/g) || []) {
    const accel = tag.match(/data-accel="([^"]+)"/)[1].split('|').map((s) => s.trim());
    const title = tag.match(/data-title="([^"]+)"/)?.[1];
    const aria = tag.match(/aria-label="([^"]+)"/)?.[1];
    // 只校验「一个槽位对应一个动作名」的按钮;多槽位(如复制/粘贴并列)不在此列
    if (accel.length !== 1 || !CONVENTIONS[accel[0]]) continue;
    const canonical = commands.commandState(accel[0]).label;
    if (title) {
      assert.equal(title.replace(/\s*\(%1\)$/, ''), canonical, `${accel[0]} 的 data-title 与 canonical 不一致`);
      assert.equal((title.match(/\(%1\)/g) || []).length, 1, `${accel[0]} 的 data-title 只能有一个键位占位符(N2 双括号)`);
    }
    if (aria) assert.equal(aria, canonical, `${accel[0]} 的 aria-label 与 canonical 不一致`);
  }
});

// ---------------------------------------------------------------- 5. 右键 / 下拉 / AI 面板的静态项

// 这些静态项不在命令注册表里(它们不是命令),省略号只能手写在标签上,
// 所以单独扫一遍源码:三个点一律禁止,「…」只允许单个且在结尾。
const STATIC_DIALOGS = ['新建文件夹', '重命名', '权限', '管理书签', '下载', '复制到', '重命名分组', '新建分组并移入', '编辑主机', '全部书签('];
const STATIC_PLAIN = ['全选文件', '反选', '复制名称', '复制完整路径', '删除文件', '删除目录', '全不选', '前进', '打开目录'];

test('静态菜单项:没有三个点,「…」只在结尾且只有一个(E1/N6)', async () => {
  const files = (await import('node:fs/promises')).readdir;
  const dir = new URL('../src/modules/', import.meta.url);
  const labels = [];
  const seen = new Set();
  // 直接写法 `label: 'x'` / `label: `x``,以及三元里的 `label: cond ? `x…` : 'y…'`
  const PATTERNS = [/label:\s*'([^']*)'/g, /label:\s*`([^`]*)`/g, /label:[^,\n]*?'([^']*)'/g, /label:[^,\n]*?`([^`]*)`/g];
  for (const name of await files(dir)) {
    if (!name.endsWith('.js')) continue;
    const source = await readFile(new URL(name, dir), 'utf8');
    for (const pattern of PATTERNS) {
      for (const m of source.matchAll(pattern)) {
        if (seen.has(`${name}\u0000${m[1]}`)) continue;
        seen.add(`${name}\u0000${m[1]}`);
        labels.push([name, m[1]]);
      }
    }
  }
  assert.ok(labels.length > 40, `只找到 ${labels.length} 个静态 label,扫描规则可能失效`);
  // 模板字符串里的 ${...} 是代码(可能含展开运算符),只看字面文案
  const literalOf = (label) => label.replace(/\$\{[^}]*\}/g, '');
  for (const [file, label] of labels) {
    const literal = literalOf(label);
    assert.equal(literal.includes('...'), false, `${file} 的静态项「${label}」用了三个点`);
    const marks = (literal.match(/…/g) || []).length;
    assert.ok(marks <= 1, `${file} 的静态项「${label}」出现多个省略号`);
    if (marks === 1) assert.ok(literal.endsWith('…'), `${file} 的静态项「${label}」的省略号必须在结尾(N6)`);
  }
  const text = labels.map(([, label]) => literalOf(label)).join('\n');
  for (const name of STATIC_DIALOGS) {
    assert.match(text, new RegExp(`${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^\\n]*…`),
      `「${name}」要用户输入/选择,静态菜单项必须以「…」结尾(E2)`);
  }
  for (const name of STATIC_PLAIN) {
    const hit = labels.find(([, label]) => label.startsWith(name));
    if (hit) assert.equal(hit[1].includes('…'), false, `「${hit[1]}」立即执行,不带「…」(E3)`);
  }
});

test('HTML 里的菜单项与分组标题:文案零省略号,分组标题也不带「…」(E6/I6)', async () => {
  const html = await readFile(new URL('../src/index.html', import.meta.url), 'utf8');
  for (const m of html.matchAll(/<[^>]*role="menuitem[^"]*"[^>]*>([^<]*)</g)) {
    assert.equal(m[1].includes('...'), false, `菜单项「${m[1]}」用了三个点`);
    assert.equal(m[1].includes('…'), false, `菜单项「${m[1]}」带了「…」`);
  }
  for (const m of html.matchAll(/<[^>]*role="menu"[^>]*aria-label="([^"]+)"/g)) {
    assert.equal(m[1].includes('…'), false, `分组标题「${m[1]}」不带省略号(E6)`);
  }
  // 「管理模型」点开进设置改配置 —— 动作语义由 kind 表达,文案保持裸名
  assert.match(html, /id="ai-model-manage"[^>]*>管理模型</, '「管理模型」文案不带「…」(E2-c)');
});

test('G-6 index.html 无 <button> 嵌套 <button>:一个按钮里不装另一个按钮', async () => {
  const html = await readFile(new URL('../src/index.html', import.meta.url), 'utf8');
  let depth = 0;
  for (const m of html.matchAll(/<button\b|<\/button>/g)) {
    if (m[0] === '</button>') {
      depth--;
      assert.ok(depth >= 0, 'index.html 出现多余的 </button>');
      continue;
    }
    depth++;
    assert.equal(depth, 1, 'index.html 出现 <button> 嵌套 <button>:点击语义与焦点会打架');
  }
  assert.equal(depth, 0, 'index.html 有未闭合的 <button>');
});

test('HTML 与 JS 中所有 data-command 均命中已注册命令(防死按钮回归)', async () => {
  const { commands } = await loadRegistry();
  const html = await readFile(new URL('../src/index.html', import.meta.url), 'utf8');
  const refs = [];
  for (const m of html.matchAll(/data-command="([^"]+)"/g)) refs.push(['src/index.html', m[1]]);
  const files = (await import('node:fs/promises')).readdir;
  const dir = new URL('../src/modules/', import.meta.url);
  for (const name of await files(dir)) {
    if (!name.endsWith('.js')) continue;
    const src = await readFile(new URL(name, dir), 'utf8');
    for (const m of src.matchAll(/dataset\.command\s*=\s*['"]([^'"]+)['"]/g)) refs.push([`src/modules/${name}`, m[1]]);
    for (const m of src.matchAll(/data-command="([^"]+)"/g)) refs.push([`src/modules/${name}`, m[1]]);
  }
  assert.ok(refs.length >= 10, `只扫描到 ${refs.length} 处 data-command,规则可能失效`);
  for (const [file, id] of refs) {
    assert.ok(commands.commandState(id), `${file} 引用了未注册的命令 data-command="${id}"`);
  }
});

test('M3-R1 一级 7 项全带图标元数据 + quickActions 按次求值(不静态冻结)', async () => {
  const { menuSpec, menubar } = await loadMenubar();
  // 验收标准 4:一级 6 个子菜单都必须声明 icon/tooltip/keywords(设置直达的图标来自注册表)
  const roots = menuSpec.specFor('pc');
  assert.equal(roots.filter((n) => n !== menuSpec.SEP).length, 7, 'PC 一级必须严格 7 项');
  for (const node of roots) {
    if (!node.submenu) continue;
    assert.ok(node.icon, `一级子菜单「${node.submenu}」缺 icon`);
    assert.ok(node.tooltip, `一级子菜单「${node.submenu}」缺 tooltip`);
    assert.ok(Array.isArray(node.keywords) && node.keywords.length, `一级子菜单「${node.submenu}」缺 keywords`);
  }
  // 渲染层透传:rootMenuItems() 的每个子菜单节点都要带 icon,否则下拉里是空图标槽
  for (const node of menubar.rootMenuItems()) {
    if (!node.submenu) continue;
    assert.ok(node.icon, `rootMenuItems() 的「${node.label}」未透传 icon`);
  }
  // R1 P0:quickActions 必须以函数引用传入,由 bindMenuButton 每次开菜单求值;
  // 启动时静态求值(quickActionItems())会把建链前的 disabled 状态永久冻结。
  assert.equal(typeof menubar.quickActionItems, 'function', 'quickActionItems 必须是导出的函数');
  const src = await readFile(new URL('../src/modules/menubar.js', import.meta.url), 'utf8');
  assert.match(src, /quickActions:\s*quickActionItems\s*[,}]/, 'menubar 必须把 quickActionItems 函数引用传给 bindMenuButton');
  assert.equal(/quickActions:\s*quickActionItems\s*\(/.test(src), false, 'quickActions 不得在 bind 时立即求值(会把芯片禁用态冻结)');
});
