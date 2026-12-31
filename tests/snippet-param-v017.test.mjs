// v0.17.0 #18 常用命令参数化重设计:默认直出、显式开关、Go 模板排雷、过滤态删除修复。
// 用 vm 假 DOM 跑真实 snippets.js,变量解析器用真实 src/shared/snippet-vars.js。
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import * as snippetVars from '../src/shared/snippet-vars.js';
import * as ime from '../src/shared/ime.js';
import { readAllCss } from './helpers/source-bundle.mjs';
import { attachDomInspect } from './helpers/dom-inspect.mjs';

class Element {
  constructor() {
    this.children = [];
    this.elements = new Map();
    this.listeners = new Map();
    this.dataset = {};
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this.textContent = '';
    this.style = {};
    this.offsetWidth = 200;
    this.offsetHeight = 40;
    this.isConnected = true;
    this.classes = new Set();
    this.classList = {
      add: (...names) => names.forEach((n) => this.classes.add(n)),
      remove: (...names) => names.forEach((n) => this.classes.delete(n)),
      contains: (n) => this.classes.has(n),
      toggle: (n, force) => {
        const add = force ?? !this.classes.has(n);
        add ? this.classes.add(n) : this.classes.delete(n);
        return add;
      },
    };
  }
  set innerHTML(value) { this.html = String(value); this.children = []; this.elements.clear(); }
  get innerHTML() { return this.html || ''; }
  set className(value) { this.classes = new Set(String(value).split(/\s+/).filter(Boolean)); }
  get className() { return [...this.classes].join(' '); }
  appendChild(child) { child.parentElement = this; this.children.push(child); return child; }
  append(...kids) { kids.forEach((k) => this.appendChild(k)); }
  querySelector(selector) {
    if (!this.elements.has(selector)) this.elements.set(selector, new Element());
    return this.elements.get(selector);
  }
  querySelectorAll() { return []; }
  addEventListener(name, callback) { this.listeners.set(name, callback); }
  removeEventListener(name) { this.listeners.delete(name); }
  setAttribute(k, v) { (this.attributes ||= new Map()).set(k, String(v)); }
  getAttribute(k) { return this.attributes?.get(k) ?? ''; }
  getBoundingClientRect() { return { left: 100, top: 40, right: 118, bottom: 58, width: 18, height: 18 }; }
  async fire(name, event = { stopPropagation() {}, preventDefault() {}, target: this }) {
    return this.listeners.get(name)?.(event);
  }
  focus() {}
  select() {}
}
attachDomInspect(Element);

async function harness(moduleName, { trusted = async () => ({ ok: true }), openModal = () => {}, hasGlobalTooltip = false } = {}) {
  const toasts = [];
  const opened = [];
  const elements = new Map();
  const $ = (selector) => {
    if (!elements.has(selector)) {
      const el = new Element();
      if (selector.startsWith('#')) el.id = selector.slice(1);
      elements.set(selector, el);
    }
    return elements.get(selector);
  };
  const state = {
    sessions: new Map(),
    activeId: null,
    settings: { snippets: [] },
    metrics: new Map(),
    metricHistory: new Map(),
  };
  const calls = [];
  const api = async (channel, payload) => {
    calls.push({ channel, payload });
    return channel === 'settings:save' ? payload : [];
  };
  const document = {
    createElement: () => new Element(),
    body: new Element(),
    getElementById: (id) => (hasGlobalTooltip && id === 'nb-tooltip' ? new Element() : null),
    addEventListener: () => {},
  };
  const context = vm.createContext({
    console, document, setTimeout, clearTimeout,
    window: { innerWidth: 1280, innerHeight: 800, addEventListener: () => {} },
  });
  const imports = {
    './core.js': {
      $, api, state, toast: (...args) => toasts.push(args),
      askPrompt: async (_msg, opts) => opts?.value ?? null,
      closeModal: () => {}, openModal: (m) => { opened.push(m?.id || m); openModal(m); },
      setModalDismissHandler: (element, handler) => { element.dismiss = handler; },
    },
    './overlay-manager.js': { openOverlay: () => {}, closeOverlay: () => {}, isOverlayOpen: () => false },
    './terminal.js': { feedTrusted: trusted },
    '../shared/icons.js': { icon: (name) => `<svg data-icon="${name}"></svg>` },
    '../shared/snippet-vars.js': { ...snippetVars },
    '../shared/ime.js': { ...ime },
  };
  const mod = new vm.SourceTextModule(await readFile(new URL(`../src/modules/${moduleName}.js`, import.meta.url), 'utf8'), { context });
  await mod.link(async (specifier) => {
    const values = imports[specifier];
    assert.ok(values, `Unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
      for (const [name, value] of Object.entries(values)) this.setExport(name, value);
    }, { context });
  });
  await mod.evaluate();
  return { module: mod.namespace, state, $, calls, toasts, opened, document };
}

test('旧数据缺 parameterized:含合法变量推断为 true,Go 模板 {{.Name}} 视为纯命令', async () => {
  const { module: mod } = await harness('snippets');
  const go = { name: 'stats', cmd: 'docker stats --no-stream --format "table {{.Name}}\\t{{.CPUPerc}}"' };
  assert.equal(mod.snippetIsParameterized(go), false);
  assert.deepEqual(JSON.parse(JSON.stringify(mod.snippetVarsFor(go))), []);

  const legacyTail = { name: 'tail', cmd: 'tail -n {{lines:100}} {{file}}' };
  assert.equal(mod.snippetIsParameterized(legacyTail), true);
  assert.deepEqual(JSON.parse(JSON.stringify(mod.snippetVarsFor(legacyTail).map((v) => v.name))), ['lines', 'file']);

  // 显式 false 覆盖命令里的 {{...}}:原样直出
  const offTail = { ...legacyTail, parameterized: false };
  assert.equal(mod.snippetIsParameterized(offTail), false);
  assert.deepEqual(JSON.parse(JSON.stringify(mod.snippetVarsFor(offTail))), []);

  // 显式 true 但只有 Go 模板:没有合法变量 → 不弹填参框
  const onGo = { name: 'stats', cmd: 'docker stats --format "{{.Name}}"', parameterized: true };
  assert.equal(mod.snippetIsParameterized(onGo), true);
  assert.deepEqual(JSON.parse(JSON.stringify(mod.snippetVarsFor(onGo))), []);
});

test('新增与历史收藏默认 parameterized:false,新增栏 {{}} 开关显式开启才为 true', async () => {
  const h = await harness('snippets');
  h.$('#snippet-name').value = 'stats';
  h.$('#snippet-cmd').value = 'docker stats --no-stream --format "table {{.Name}}\\t{{.CPUPerc}}"';
  assert.equal(h.$('#snippet-param-toggle').checked, false, '新增栏开关默认关闭');
  await h.module.addSnippet();
  assert.deepEqual(JSON.parse(JSON.stringify(h.state.settings.snippets)), [{
    name: 'stats',
    cmd: 'docker stats --no-stream --format "table {{.Name}}\\t{{.CPUPerc}}"',
    parameterized: false,
  }]);

  h.$('#snippet-name').value = 'tail';
  h.$('#snippet-cmd').value = 'tail -n {{lines:100}} {{file}}';
  h.$('#snippet-param-toggle').checked = true;
  await h.module.addSnippet();
  assert.equal(h.state.settings.snippets[1].parameterized, true);
  assert.equal(h.$('#snippet-param-toggle').checked, false, '新增完成后开关回默认关闭');

  await h.module.addSnippetFromCmd('journalctl -n {{lines:50}} -u {{unit:nginx}}');
  const fav = h.state.settings.snippets.at(-1);
  assert.equal(fav.parameterized, false, '历史收藏默认直出');
  assert.equal(fav.cmd, 'journalctl -n {{lines:50}} -u {{unit:nginx}}');
});

test('执行路径:默认直出,仅显式开启且含合法变量时显示角标并弹填参框', async () => {
  const sent = [];
  const h = await harness('snippets', {
    trusted: async (...args) => { sent.push(args); return { ok: true }; },
  });
  h.state.settings.snippets = [
    { name: 'stats', cmd: 'docker stats --format "table {{.Name}}"', parameterized: false },
    { name: 'legacy-go', cmd: 'echo {{.Name}}' },
    { name: 'tail', cmd: 'tail -n {{lines:100}} {{file}}', parameterized: true },
  ];
  h.module.renderSnippets();
  const rows = h.$('#snippet-list').children;
  assert.equal(rows[0].innerHTML.includes('s-var-badge'), false, 'Go 模板默认无参数角标');
  assert.equal(rows[1].innerHTML.includes('s-var-badge'), false, '旧数据 Go 模板无参数角标');
  assert.equal(rows[2].innerHTML.includes('s-var-badge'), true, '显式开启且有变量才显示角标');
  assert.equal(rows[2].innerHTML.includes('含 2 个参数'), true);

  await rows[0].querySelector('.s-exec').fire('click');
  assert.deepEqual(JSON.parse(JSON.stringify(sent)), [['docker stats --format "table {{.Name}}"', { execute: true }]]);
  assert.equal(h.opened.length, 0, '默认直出不弹填参框');

  await rows[1].querySelector('.s-exec').fire('click');
  assert.equal(sent.length, 2);
  assert.equal(h.opened.length, 0, '旧数据 Go 模板同样直出');

  const pending = rows[2].querySelector('.s-exec').fire('click');
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(h.opened, ['modal-snippet-vars'], '开启参数模板才弹填参框');
  const fields = h.$('#snippet-vars-fields');
  assert.equal(fields.children.length, 2);
  const inputs = fields.children.map((label) => label.children[1]);
  assert.equal(inputs[0].value, '100', '默认值预填');
  inputs[1].value = 'app.log';
  await h.$('#btn-snippet-vars-run').fire('click');
  await pending;
  assert.equal(sent.length, 3);
  assert.deepEqual(JSON.parse(JSON.stringify(sent[2])), ['tail -n 100 app.log', { execute: true }]);
});

test('搜索过滤态删除只移除目标条目,未匹配的其他常用命令保留', async () => {
  const h = await harness('snippets');
  h.state.settings.snippets = [
    { name: 'alpha', cmd: 'echo alpha', parameterized: false },
    { name: 'beta', cmd: 'echo beta', parameterized: false },
    { name: 'gamma', cmd: 'echo gamma', parameterized: false },
  ];
  h.$('#snippet-search').value = 'alpha';
  h.module.renderSnippets();
  const visible = h.$('#snippet-list').children;
  assert.equal(visible.length, 1);
  assert.equal(visible[0].querySelector('.s-name').textContent, 'alpha');
  await visible[0].querySelector('.s-del').fire('click', { stopPropagation() {} });
  assert.deepEqual(h.state.settings.snippets.map((s) => s.name), ['beta', 'gamma']);
  const saved = h.calls.find((c) => c.channel === 'settings:save');
  assert.deepEqual(JSON.parse(JSON.stringify(saved.payload.snippets.map((s) => s.name))), ['beta', 'gamma']);
});

test('行内编辑 {{}} 开关:关闭含变量模板写 parameterized:false,开启写 true', async () => {
  const h = await harness('snippets');
  h.state.settings.snippets = [{ name: 'tail', cmd: 'tail -n {{lines:100}} {{file}}' }];
  h.module.renderSnippets();
  await h.$('#snippet-list').children[0].querySelector('.s-edit').fire('click');
  const editor = h.$('#snippet-list').children[0];
  const param = editor.querySelector('.s-edit-param');
  assert.equal(param.checked, true, '旧数据含合法变量按 true 预选');
  param.checked = false;
  await editor.querySelector('.s-save').fire('click');
  let saved = h.calls.find((c) => c.channel === 'settings:save');
  assert.deepEqual(JSON.parse(JSON.stringify(saved.payload.snippets)), [{
    name: 'tail', cmd: 'tail -n {{lines:100}} {{file}}', parameterized: false,
  }]);

  await h.$('#snippet-list').children[0].querySelector('.s-edit').fire('click');
  const editor2 = h.$('#snippet-list').children[0];
  const param2 = editor2.querySelector('.s-edit-param');
  assert.equal(param2.checked, false, '显式 false 再次编辑保持关闭');
  param2.checked = true;
  await editor2.querySelector('.s-save').fire('click');
  saved = h.calls.filter((c) => c.channel === 'settings:save').at(-1);
  assert.equal(saved.payload.snippets[0].parameterized, true);
});

test('标题栏 hover 说明:未接入全局 #nb-tooltip 时本地浮层可显示/隐藏,接入后让位', async () => {
  const h = await harness('snippets');
  const trigger = h.$('#modal-snippets').querySelector('.nb-help-tip[data-help-tip]');
  trigger.dataset.helpTip = '点击 ▶ 在当前终端直接执行';
  h.module.openSnippetsModal();
  const tip = h.document.body.children.find((c) => c.classes.has('modal-snippets-tip'));
  assert.ok(tip, '本地浮层已创建');
  await trigger.fire('pointerenter');
  assert.equal(tip.classList.contains('show'), true);
  assert.equal(tip.textContent, '点击 ▶ 在当前终端直接执行');
  await trigger.fire('pointerleave');
  assert.equal(tip.classList.contains('show'), false);

  const h2 = await harness('snippets', { hasGlobalTooltip: true });
  h2.module.openSnippetsModal();
  assert.equal(h2.document.body.children.some((c) => c.classes.has('modal-snippets-tip')), false, '全局浮层接管时不重复创建');
});

test('静态契约:弹窗移除底部常驻 .small-note,标题栏挂 .nb-help-tip,新增/编辑栏带 {{}} 开关', async () => {
  const html = await readFile(new URL('../src/index.html', import.meta.url), 'utf8');
  const start = html.indexOf('<div id="modal-snippets"');
  const end = html.indexOf('<div id="modal-snippet-vars"');
  assert.ok(start > 0 && end > start);
  const block = html.slice(start, end);
  assert.ok(block.includes('class="nb-help-tip"'));
  assert.ok(block.includes('data-help-tip="'));
  assert.ok(block.includes('data-icon="info"'));
  assert.ok(block.includes('id="snippet-param-toggle"'));
  assert.ok(block.includes('class="snippet-param-toggle"'));
  assert.ok(!block.includes('small-note'), '底部常驻长提示已移除');
  assert.ok(!block.includes('modal-foot'), '空 footer 一并移除');

  const css = await readAllCss(new URL('../src/style.css', import.meta.url));
  assert.ok(css.includes('.modal-snippets-card .nb-help-tip'));
  assert.ok(css.includes('.modal-snippets-tip'));
  assert.ok(css.includes('.modal-snippet-add .snippet-param-toggle'));
  assert.ok(css.includes('.snippet-row.editing .s-param-toggle'));
  assert.ok(css.includes('.modal-snippet-add input[type="text"]'), '复选框不被输入框规则误伤');

  const rs = await readFile(new URL('../src-tauri/src/config/settings.rs', import.meta.url), 'utf8');
  assert.ok(rs.includes('"parameterized"'), '后端持久化保留 parameterized 布尔');
});
