// Phase 1 Layer A: 表面生命周期解耦与零延迟关窗单元测试。
// Run: /home/joker/.local/bin/node --experimental-vm-modules --test tests/surface-lifecycle.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { makeEnv as makeSettingsEnv, clickElement } from './helpers/settings-behavior-env.mjs';
import { loadModule } from './helpers/vm-module-loader.mjs';
import { attachDomInspect } from './helpers/dom-inspect.mjs';

class StyleStub {
  constructor() { this.map = new Map(); this.zIndex = ''; this.left = ''; this.top = ''; this.width = ''; }
  setProperty(k, v) { this.map.set(k, String(v)); }
  getPropertyValue(k) { return this.map.get(k) || ''; }
  removeProperty(k) { this.map.delete(k); }
}

class ClassListStub {
  constructor() { this.set = new Set(); }
  add(...xs) { xs.forEach((x) => { if (x) this.set.add(x); }); }
  remove(...xs) { xs.forEach((x) => this.set.delete(x)); }
  contains(x) { return this.set.has(x); }
  toggle(x, force) {
    const on = force === undefined ? !this.set.has(x) : !!force;
    if (on) this.set.add(x); else this.set.delete(x);
    return on;
  }
}

class EventTargetStub {
  constructor() { this.listeners = new Map(); }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    const list = this.listeners.get(type);
    if (!list.includes(fn)) list.push(fn);
  }
  removeEventListener(type, fn) {
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(type, list.filter((x) => x !== fn));
  }
  dispatch(type, ev = {}) {
    if (!ev.type) ev.type = type;
    try { if (!ev.target) ev.target = this; } catch { /* native Event target getter */ }
    for (const fn of [...(this.listeners.get(type) || [])]) {
      if (ev._stoppedImmediate) break;
      fn(ev);
    }
  }
}
attachDomInspect(EventTargetStub);

function matchCompound(el, sel) {
  let s = sel.trim();
  let ok = true;
  s = s.replace(/:not\(([^)]+)\)/g, (_, inner) => {
    if (matchCompound(el, inner)) ok = false;
    return '';
  });
  s = s.replace(/\[([^\]=]+)(?:=["']?([^"'\]]*)["']?)?\]/g, (_, k, v) => {
    const val = el.getAttribute(k);
    if (val === null || (v !== undefined && val !== v)) ok = false;
    return '';
  });
  s = s.replace(/#([\w-]+)/g, (_, id) => { if (el.id !== id) ok = false; return ''; });
  s = s.replace(/\.([\w-]+)/g, (_, cls) => { if (!el.classList.contains(cls)) ok = false; return ''; });
  if (s && s !== '*' && el.tagName.toLowerCase() !== s.toLowerCase()) ok = false;
  return ok;
}

class ElementStub extends EventTargetStub {
  constructor(doc, tag = 'div', id = '') {
    super();
    this.ownerDocument = doc;
    this.tagName = tag.toUpperCase();
    this.id = id;
    this.classList = new ClassListStub();
    this.dataset = {};
    this.style = new StyleStub();
    this.attributes = new Map();
    this.children = [];
    this.parentElement = null;
    this.parentNode = null;
    this.hidden = false;
    this.inert = false;
    this.disabled = false;
    this.value = '';
    this.textContent = '';
    this._offsetLeft = 0;
    this._offsetWidth = 100;
    this.offsetTop = 0;
    this.offsetHeight = 32;
    this.offsetParent = null;
    this.scrollTop = 0;
    this.scrollLeft = 0;
    this._rect = { left: 0, top: 0, right: 100, bottom: 32, width: 100, height: 32 };
    this._measureReads = 0;
  }
  get offsetLeft() { this._measureReads++; return this._offsetLeft; }
  set offsetLeft(v) { this._offsetLeft = v; }
  get offsetWidth() { this._measureReads++; return this._offsetWidth; }
  set offsetWidth(v) { this._offsetWidth = v; }
  set className(v) { this.classList.set = new Set(String(v || '').split(/\s+/).filter(Boolean)); }
  get className() { return [...this.classList.set].join(' '); }
  get firstChild() { return this.children[0] || null; }
  get isConnected() {
    let cur = this;
    while (cur) { if (cur === this.ownerDocument.body) return true; cur = cur.parentElement; }
    return false;
  }
  appendChild(child) {
    child.remove();
    child.parentElement = this;
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  insertBefore(child, ref) {
    child.remove();
    child.parentElement = this;
    child.parentNode = this;
    const idx = ref ? this.children.indexOf(ref) : -1;
    if (idx >= 0) this.children.splice(idx, 0, child);
    else this.children.push(child);
    return child;
  }
  remove() {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
    this.parentNode = null;
  }
  contains(node) {
    for (let cur = node; cur; cur = cur.parentElement) if (cur === this) return true;
    return false;
  }
  setAttribute(k, v) {
    if (k.startsWith('data-')) {
      const prop = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      this.dataset[prop] = String(v);
    }
    this.attributes.set(k, String(v));
  }
  getAttribute(k) {
    if (k.startsWith('data-')) {
      const prop = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      if (prop in this.dataset) return this.dataset[prop];
    }
    return this.attributes.has(k) ? this.attributes.get(k) : null;
  }
  removeAttribute(k) {
    if (k.startsWith('data-')) {
      const prop = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      delete this.dataset[prop];
    }
    this.attributes.delete(k);
  }
  matches(sel) {
    return sel.split(',').some((part) => matchCompound(this, part));
  }
  closest(sel) {
    for (let cur = this; cur; cur = cur.parentElement) if (cur.matches(sel)) return cur;
    return null;
  }
  querySelectorAll(sel) {
    const out = [];
    const walk = (node) => {
      for (const c of node.children) {
        if (c.matches(sel)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  getBoundingClientRect() { this._measureReads++; return this._rect; }
  getClientRects() { return this.isConnected && !this.closest('.hidden') ? [this._rect] : []; }
  focus() {
    for (let cur = this; cur; cur = cur.parentElement) if (cur.inert) return;
    if (!this.isConnected || this.disabled || this.closest('.hidden')) return;
    this.ownerDocument.activeElement = this;
  }
  select() {}
}

class FakeCSSAnimation {
  constructor(finished, { playState = 'running', iterations = 1 } = {}) {
    this.playState = playState;
    this.finished = finished;
    this.effect = { getTiming: () => ({ iterations }) };
  }
}

class FakeCSSTransition {
  constructor(finished, { playState = 'running', iterations = 1 } = {}) {
    this.playState = playState;
    this.finished = finished;
    this.effect = { getTiming: () => ({ iterations }) };
  }
}

function makeDeferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function flushMicrotasks() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

async function createCoreEnv() {
  const document = new EventTargetStub();
  document.body = new ElementStub(document, 'body', 'body');
  document.documentElement = new ElementStub(document, 'html', 'html');
  document.activeElement = document.body;
  document.createElement = (tag) => new ElementStub(document, tag);
  document.querySelector = (sel) => document.body.querySelector(sel);
  document.querySelectorAll = (sel) => document.body.querySelectorAll(sel);
  document.getElementById = (id) => document.body.querySelector(`#${id}`);
  document.dispatchEvent = (ev) => { document.dispatch(ev.type, ev); return true; };

  const window = new EventTargetStub();
  Object.assign(window, {
    innerWidth: 1200,
    innerHeight: 800,
    nebula: { platform: 'linux' },
    matchMedia: () => ({ matches: false }),
  });

  const rafQueue = [];
  let rafSeq = 0;
  const timers = new Map();
  let timerSeq = 0;
  const resizeObservers = [];
  const mutationObservers = [];

  const globals = {
    console,
    document,
    window,
    navigator: { userAgent: '' },
    performance,
    CSSAnimation: FakeCSSAnimation,
    CSSTransition: FakeCSSTransition,
    Event: class { constructor(type) { this.type = type; } },
    MutationObserver: class {
      constructor(cb) { this.cb = cb; this.target = null; mutationObservers.push(this); }
      observe(target, opts) { this.target = target; this.opts = opts; }
      disconnect() {}
    },
    setTimeout: (fn, ms) => {
      const id = ++timerSeq;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: (fn) => {
      const id = ++rafSeq;
      rafQueue.push({ id, fn });
      return id;
    },
    cancelAnimationFrame: (id) => {
      const idx = rafQueue.findIndex((x) => x.id === id);
      if (idx >= 0) rafQueue.splice(idx, 1);
    },
    ResizeObserver: class {
      constructor(cb) { this.cb = cb; this.targets = []; resizeObservers.push(this); }
      observe(target) { this.targets.push(target); }
      disconnect() { this.targets = []; }
    },
  };

  const context = vm.createContext(globals);
  const cache = new Map();
  const load = async (rel) => {
    if (cache.has(rel)) return cache.get(rel);
    const mod = new vm.SourceTextModule(await readFile(new URL(rel, import.meta.url), 'utf8'), { context, identifier: rel });
    cache.set(rel, mod);
    return mod;
  };
  const linker = async (spec, referrer) => {
    const base = new URL(referrer.identifier, import.meta.url);
    const resolved = new URL(spec, base);
    const rel = resolved.pathname.includes('/src/shared/')
      ? `../src/shared/${resolved.pathname.split('/src/shared/')[1]}`
      : `../src/modules/${resolved.pathname.split('/src/modules/')[1]}`;
    return load(rel);
  };

  for (const rel of ['../src/modules/core.js', '../src/modules/popover.js', '../src/modules/overlay-manager.js']) {
    const m = await load(rel);
    if (m.status === 'unlinked') {
      await m.link(linker);
      await m.evaluate();
    }
  }

  return {
    document,
    window,
    core: cache.get('../src/modules/core.js').namespace,
    popover: cache.get('../src/modules/popover.js').namespace,
    overlay: cache.get('../src/modules/overlay-manager.js').namespace,
    timers,
    rafQueue,
    resizeObservers,
    mutationObservers,
    flushRaf: () => {
      const batch = rafQueue.splice(0);
      for (const item of batch) item.fn();
    },
    flushTimers: () => {
      const entries = [...timers.entries()];
      timers.clear();
      for (const [, t] of entries) t.fn();
    },
  };
}

function addEl(parent, tag, id = '', cls = '') {
  const el = parent.ownerDocument.createElement(tag);
  if (id) el.id = id;
  if (cls) el.className = cls;
  parent.appendChild(el);
  return el;
}

test('1) closeModal 在 t=0 同步解锁 #app.inert、topModal()、body.modal-open 与 [data-command] 按钮，同时保留退场动画', async () => {
  const { document, core } = await createCoreEnv();
  const app = addEl(document.body, 'div', 'app');
  const railBtn = addEl(app, 'button', 'rail-snippets', 'side-rail-btn');
  railBtn.setAttribute('data-command', 'tools.snippets');
  const modal = addEl(document.body, 'div', 'modal-demo', 'modal hidden');
  const card = addEl(modal, 'div', '', 'modal-card');
  const okBtn = addEl(card, 'button', 'demo-ok');

  let scopeEvents = 0;
  const syncCommandButtons = () => {
    const blocked = !!core.topModal();
    for (const btn of document.querySelectorAll('[data-command]')) btn.disabled = blocked;
  };
  document.addEventListener('nebula:modal-scope', () => {
    scopeEvents++;
    syncCommandButtons();
  });

  const modalAnim = makeDeferred();
  const cardAnim = makeDeferred();
  modal.getAnimations = (opts) => {
    assert.equal(opts?.subtree, false);
    return [new FakeCSSAnimation(modalAnim.promise)];
  };
  card.getAnimations = (opts) => {
    assert.equal(opts?.subtree, false);
    return [new FakeCSSAnimation(cardAnim.promise)];
  };

  railBtn.focus();
  core.openModal(modal);
  assert.equal(app.inert, true);
  assert.equal(document.body.classList.contains('modal-open'), true);
  assert.equal(core.topModal(), modal);
  assert.equal(railBtn.disabled, true);
  assert.equal(document.activeElement, okBtn);
  assert.equal(core.isSurfaceOpen(modal), true);

  // t=0 关闭：动画尚未结束，但逻辑层必须全部立即解冻
  core.closeModal(modal);
  assert.equal(modal.classList.contains('is-closing'), true, '视觉退场类已挂上');
  assert.equal(modal.classList.contains('hidden'), false, '视觉退场结束前不提前 hidden');
  assert.equal(modal.inert, true, '退场中的弹窗自身 inert');
  assert.equal(app.inert, false, 't=0 必须同步解锁 #app.inert');
  assert.equal(document.body.classList.contains('modal-open'), false, 't=0 必须同步移除 body.modal-open');
  assert.equal(core.topModal(), null, 't=0 topModal() 必须立即返回 null');
  assert.equal(core.isSurfaceOpen(modal), false, 'isSurfaceOpen 必须把 .is-closing 判定为关闭');
  assert.equal(railBtn.disabled, false, 't=0 nebula:modal-scope 立即恢复 [data-command] 按钮');
  assert.equal(document.activeElement, railBtn, 't=0 必须同步归还焦点给触发按钮');
  const scopeCountAtClose = scopeEvents;

  // 退场动画完成后只做视觉收尾，不再触发 scope 或抢焦点
  modalAnim.resolve();
  cardAnim.resolve();
  await flushMicrotasks();
  assert.equal(modal.classList.contains('hidden'), true);
  assert.equal(modal.classList.contains('is-closing'), false);
  assert.equal(modal._closing, false);
  assert.equal(modal.style.zIndex, '');
  assert.equal(scopeEvents, scopeCountAtClose, 'finalizeVisualClose 不得重复派发 nebula:modal-scope');
  assert.equal(document.activeElement, railBtn);
});

test('2) 退场中途重新打开同一弹窗：取消旧视觉收尾，旧动画 resolve 后不隐藏、不丢焦点', async () => {
  const { document, core, mutationObservers } = await createCoreEnv();
  core.bindModalInteractions();
  const app = addEl(document.body, 'div', 'app');
  const trigger = addEl(app, 'button', 'open-btn');
  const modal = addEl(document.body, 'div', 'modal-reopen', 'modal hidden');
  const card = addEl(modal, 'div', '', 'modal-card');
  const input = addEl(card, 'input', 'reopen-input');

  let anim = makeDeferred();
  modal.getAnimations = () => [new FakeCSSAnimation(anim.promise)];

  trigger.focus();
  core.openModal(modal);
  core.closeModal(modal);
  assert.equal(modal.classList.contains('is-closing'), true);
  assert.equal(core.topModal(), null);

  // MutationObserver 看到退场中的 modal 绝不能把它重新打开
  const bodyObserver = mutationObservers.find((o) => o.target === document.body);
  bodyObserver?.cb([{ addedNodes: [modal], removedNodes: [] }]);
  assert.equal(core.topModal(), null, 'MutationObserver 不得重开正在退场的弹窗');

  // 中途重开同一弹窗
  core.openModal(modal);
  assert.equal(modal.classList.contains('is-closing'), false);
  assert.equal(modal._closing, false);
  assert.equal(core.topModal(), modal);
  assert.equal(app.inert, true);
  assert.equal(document.activeElement, input);

  // 旧退场动画结算：绝不能把重开的弹窗隐藏
  anim.resolve();
  await flushMicrotasks();
  assert.equal(modal.classList.contains('hidden'), false);
  assert.equal(core.topModal(), modal);
  assert.equal(document.activeElement, input);
});

test('3) #modal-history ↔ #modal-snippets 互斥切换：旧弹窗退场结束时不抢焦点且新弹窗层级更高', async () => {
  const { document, core } = await createCoreEnv();
  const app = addEl(document.body, 'div', 'app');
  const trigger = addEl(app, 'button', 'rail-hist');
  const histModal = addEl(document.body, 'div', 'modal-history', 'modal hidden');
  const histCard = addEl(histModal, 'div', '', 'modal-card');
  const histInput = addEl(histCard, 'input', 'hist-search');
  const snipModal = addEl(document.body, 'div', 'modal-snippets', 'modal hidden');
  const snipCard = addEl(snipModal, 'div', '', 'modal-card');
  const snipInput = addEl(snipCard, 'input', 'snippet-search');

  const histAnim = makeDeferred();
  const snipAnim = makeDeferred();
  histModal.getAnimations = () => [new FakeCSSAnimation(histAnim.promise)];
  snipModal.getAnimations = () => [new FakeCSSAnimation(snipAnim.promise)];

  trigger.focus();
  core.openModal(histModal);
  assert.equal(document.activeElement, histInput);

  // 切换到常用命令弹窗（先关历史、立刻开常用命令）
  core.closeModal(histModal);
  core.openModal(snipModal);
  assert.equal(core.topModal(), snipModal);
  assert.equal(document.activeElement, snipInput);
  assert.ok(Number(snipModal.style.zIndex) > Number(histModal.style.zIndex), '新弹窗必须叠在退场旧弹窗之上');

  // 旧历史弹窗退场结束：仅隐藏自身，绝不能影响 #modal-snippets 的焦点或作用域
  histAnim.resolve();
  await flushMicrotasks();
  assert.equal(histModal.classList.contains('hidden'), true);
  assert.equal(snipModal.classList.contains('hidden'), false);
  assert.equal(core.topModal(), snipModal);
  assert.equal(document.activeElement, snipInput, '旧弹窗 finalizeVisualClose 不得抢走新弹窗焦点');
  assert.equal(app.inert, true);
});

test('4) snippets / history 点击执行命令：closeModal() 后立刻看到 topModal() === null', async () => {
  const { document, core } = await createCoreEnv();
  const app = addEl(document.body, 'div', 'app');
  const termInput = addEl(app, 'textarea', 'term-input');
  const snipModal = addEl(document.body, 'div', 'modal-snippets', 'modal hidden');
  const histModal = addEl(document.body, 'div', 'modal-history', 'modal hidden');

  const snipAnim = makeDeferred();
  const histAnim = makeDeferred();
  snipModal.getAnimations = () => [new FakeCSSAnimation(snipAnim.promise)];
  histModal.getAnimations = () => [new FakeCSSAnimation(histAnim.promise)];

  termInput.focus();
  core.openModal(snipModal);
  assert.equal(core.isSurfaceOpen(snipModal), true);

  // 模拟 snippets.js 行内 ▶ 点击链路：isSurfaceOpen -> closeModal -> feedTrusted 检查 topModal()
  if (core.isSurfaceOpen(snipModal)) core.closeModal(snipModal);
  assert.equal(core.topModal(), null, 'snippets 执行链路在退场动画期间立即看到 topModal() === null');
  assert.equal(core.isSurfaceOpen(snipModal), false);
  assert.equal(document.activeElement, termInput);
  snipAnim.resolve();
  await flushMicrotasks();

  // 模拟 tools.js 历史行点击链路
  core.openModal(histModal);
  if (core.isSurfaceOpen(histModal)) core.closeModal(histModal);
  assert.equal(core.topModal(), null, 'history 执行链路在退场动画期间立即看到 topModal() === null');
  assert.equal(core.isSurfaceOpen(histModal), false);
  histAnim.resolve();
  await flushMicrotasks();
});

test('5) runExitTransition: 忽略子树 .nb-fold 过渡、CSSTransition 与 iterations=Infinity 旋转器，按 shell 动画或 160ms 兜底收口', async () => {
  const { document, core, timers, flushTimers } = await createCoreEnv();

  // 5a) 仅采集 opts.targets 且传 { subtree: false }，子树 .nb-fold 动画不参与等待
  const modal = addEl(document.body, 'div', 'modal-filter', 'modal');
  const card = addEl(modal, 'div', '', 'modal-card');
  const fold = addEl(card, 'div', '', 'nb-fold');
  let foldQueried = false;
  fold.getAnimations = () => {
    foldQueried = true;
    return [new FakeCSSAnimation(new Promise(() => {}))];
  };
  let modalSubtreeArg = null;
  modal.getAnimations = (opts) => {
    modalSubtreeArg = opts?.subtree;
    return [
      new FakeCSSTransition(new Promise(() => {})), // hover/active transition 必须忽略
      new FakeCSSAnimation(new Promise(() => {}), { iterations: Infinity }), // spinner 必须忽略
    ];
  };
  const shellAnim = makeDeferred();
  card.getAnimations = (opts) => {
    assert.equal(opts?.subtree, false);
    return [
      new FakeCSSTransition(new Promise(() => {})),
      new FakeCSSAnimation(shellAnim.promise, { iterations: 1 }),
    ];
  };

  let doneCount = 0;
  core.runExitTransition(modal, 'is-closing', () => { doneCount++; }, { targets: [modal, card] });
  assert.equal(modalSubtreeArg, false, '必须传 { subtree: false }');
  assert.equal(foldQueried, false, '不得扫描子树 .nb-fold 动画');
  assert.equal(doneCount, 0, '等待有限 shell 动画完成');
  const timerEntry = [...timers.values()].at(-1);
  assert.equal(timerEntry?.ms, 160, 'EXIT_FALLBACK_MS 必须收紧至 160ms');

  shellAnim.resolve();
  await flushMicrotasks();
  assert.equal(doneCount, 1, 'shell 动画结束后立即回调，不被 CSSTransition 或无限动画拖住');
  assert.equal(modal.classList.contains('is-closing'), false);

  // 5b) 只有 CSSTransition 与无限旋转器时：立即同步完成（0ms）
  const spinnerOnly = addEl(document.body, 'div', 'spinner-only');
  spinnerOnly.getAnimations = () => [
    new FakeCSSTransition(new Promise(() => {})),
    new FakeCSSAnimation(new Promise(() => {}), { iterations: Infinity }),
  ];
  let syncDone = 0;
  core.runExitTransition(spinnerOnly, 'is-closing', () => { syncDone++; });
  assert.equal(syncDone, 1, '无有限非过渡动画时必须同步完成');
  assert.equal(spinnerOnly.classList.contains('is-closing'), false);

  // 5c) 永不结算的有限动画：由 160ms 兜底定时器收口
  const stuck = addEl(document.body, 'div', 'stuck-exit');
  stuck.getAnimations = () => [new FakeCSSAnimation(new Promise(() => {}), { iterations: 1 })];
  let fallbackDone = 0;
  core.runExitTransition(stuck, 'is-closing', () => { fallbackDone++; });
  assert.equal(fallbackDone, 0);
  assert.equal([...timers.values()].at(-1)?.ms, 160);
  flushTimers();
  assert.equal(fallbackDone, 1);
  assert.equal(stuck.classList.contains('is-closing'), false);
});

test('6) dismissSettings() 无未保存修改时触发 0 次 WebGL clearTextureAtlas / 0 次 setAppearance / 0 次 fit()', async () => {
  let clearAtlasCalls = 0;
  let termRefreshCalls = 0;
  let setAppearanceCalls = 0;
  let fitCalls = 0;

  const sessions = new Map();
  const termOptions = {
    fontFamily: '"SF Mono", Menlo, Consolas, "Liberation Mono", monospace',
    fontSize: 14,
    theme: null,
  };
  sessions.set('s1', {
    term: {
      options: termOptions,
      rows: 24,
      refresh: () => { termRefreshCalls++; },
    },
    _webgl: { clearTextureAtlas: () => { clearAtlasCalls++; } },
    fit: { fit: () => { fitCalls++; } },
  });

  const env = await makeSettingsEnv({ sessions });
  const { mod, byId, calls, window } = env;
  window.nebula = { setAppearance: async () => { setAppearanceCalls++; } };

  mod.bindSettings();
  mod.openSettings('terminal');
  assert.equal(mod.settingsOpen(), true);

  // 未做任何修改直接关闭设置
  mod.dismissSettings();
  await flushMicrotasks();

  assert.equal(calls.applyTheme.length, 0, '无修改关闭设置不得调用 applyTheme');
  assert.equal(clearAtlasCalls, 0, '无修改关闭设置不得清空 WebGL 纹理图集');
  assert.equal(termRefreshCalls, 0, '无修改关闭设置不得整屏刷新终端');
  assert.equal(setAppearanceCalls, 0, '无修改关闭设置不得触发原生 setAppearance IPC');
  assert.equal(fitCalls, 0, '无修改关闭设置不得调用 session.fit.fit()');
  assert.equal(calls.fitAllVisible, 0, '无修改关闭设置不得调用 fitAllVisible()');
  assert.equal(calls.scheduleResizeSync, 0, '无修改关闭设置不得调用 scheduleResizeSync()');

  // 确认有修改时仍正确回滚且去重 fit 调用
  mod.openSettings('terminal');
  byId('term-fontsize').value = '16';
  byId('term-fontsize').dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal(fitCalls, 0, 'term-font.js 不再在 fitAllVisible 前重复跑 visibleSessions().fit()');
  assert.equal(calls.fitAllVisible, 1);
  assert.equal(calls.scheduleResizeSync, 1);

  clickElement(window, env.document.querySelector('#term-preset-grid [data-palette-id="dracula"]'));
  assert.equal(clearAtlasCalls, 1);

  mod.dismissSettings();
  await flushMicrotasks();
  assert.equal(calls.applyTheme.length, 1, '有预览修改时取消必须回滚主题');
  assert.equal(clearAtlasCalls, 2);
  assert.equal(termOptions.fontSize, 14, '有字体修改时取消必须恢复已保存字号');
  assert.equal(calls.fitAllVisible, 2);
});

test('7) syncSegmentedThumb 在 body.resizing 期间推迟 RO 量测，并在 nebula:resize-end 后单次 rAF 刷回', async () => {
  const { document, core, rafQueue, flushRaf, resizeObservers } = await createCoreEnv();
  const group = addEl(document.body, 'div', 'seg-group');
  const b1 = addEl(group, 'button', 'seg-1');
  b1.offsetLeft = 2;
  b1.offsetWidth = 50;
  b1.offsetParent = group;
  const b2 = addEl(group, 'button', 'seg-2');
  b2.offsetLeft = 56;
  b2.offsetWidth = 64;
  b2.offsetParent = group;

  const thumb = core.syncSegmentedThumb(group, b1);
  flushRaf();
  assert.equal(thumb.style.getPropertyValue('--seg-x'), '2px');
  assert.equal(thumb.style.getPropertyValue('--seg-w'), '50px');
  assert.equal(resizeObservers.length, 1);

  // 进入拖拽态：多次 RO 触发必须全部推迟，0 量测、0 CSS 变量写入
  document.body.classList.add('resizing');
  b1.offsetLeft = 4;
  b1.offsetWidth = 36;
  b1._measureReads = 0;
  resizeObservers[0].cb();
  resizeObservers[0].cb();
  resizeObservers[0].cb();
  assert.equal(b1._measureReads, 0, 'resizing 期间 RO 不得读取 offsetLeft/offsetWidth');
  assert.equal(thumb.style.getPropertyValue('--seg-w'), '50px', 'resizing 期间不得写 --seg-w');
  assert.equal(rafQueue.length, 0, 'resizing 期间不得排队 rAF');

  // 结束拖拽：派发 nebula:resize-end，排队单次 rAF 并在 rAF 中完成刷新
  document.body.classList.remove('resizing');
  document.dispatchEvent(new Event('nebula:resize-end'));
  assert.equal(rafQueue.length, 1, 'nebula:resize-end 应合并为单次 rAF 刷新');
  assert.equal(thumb.style.getPropertyValue('--seg-w'), '50px', 'rAF 执行前尚未写入');

  flushRaf();
  assert.equal(thumb.style.getPropertyValue('--seg-x'), '4px');
  assert.equal(thumb.style.getPropertyValue('--seg-w'), '36px');
  assert.ok(b1._measureReads > 0);
});

test('8) overlay-manager / menu-controls / palette 统一走 isSurfaceOpen（退场中视为关闭）', async () => {
  const { document, core, overlay, popover } = await createCoreEnv();
  overlay.bindOverlayManager();

  // 8a) #ctx-menu 退场中时，Esc 交还给下层 overlay（不再被退场中的菜单截胡）
  const ctx = addEl(document.body, 'div', 'ctx-menu', 'is-closing');
  ctx._closing = true;
  const trigger = addEl(document.body, 'button', 'pop-trig');
  const pop = addEl(document.body, 'div', 'pop-box', 'hidden');
  popover.openAnchoredPopover({ id: 'pop-box', el: pop, trigger });
  assert.equal(overlay.isOverlayOpen('pop-box'), true);

  document.dispatch('keydown', {
    key: 'Escape',
    isComposing: false,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
    stopImmediatePropagation() { this._stoppedImmediate = true; },
  });
  assert.equal(overlay.isOverlayOpen('pop-box'), false, '退场中的 #ctx-menu 不得阻挡 Esc 关闭下层浮层');

  // 8b) palette.isPaletteOpen 在 .is-closing 时立即返回 false
  const palModal = addEl(document.body, 'div', 'modal-palette', 'modal');
  const paletteMod = await loadModule('src/modules/palette.js', {
    stubs: {
      'src/modules/core.js': {
        $: (s) => document.querySelector(s),
        closeCtxMenu: () => {},
        closeModal: () => {},
        IS_MAC: false,
        isSurfaceOpen: core.isSurfaceOpen,
        openModal: () => {},
        state: { tabs: new Map(), hosts: [] },
        toast: () => {},
        topModal: core.topModal,
      },
      'src/modules/core/glide.js': { bindGlideHighlight: () => ({ sync() {} }) },
      'src/modules/commands.js': { CATEGORY_LABEL: {}, executeCommand: async () => true, listCommands: () => [], PALETTE_MODAL_ID: 'modal-palette' },
      'src/modules/keymap.js': { accelOf: () => '' },
      'src/modules/terminal.js': { activateTab: () => {}, connectHost: async () => {}, quickConnect: async () => {} },
      'src/shared/palette-match.js': { quickTargetOf: () => null, rankItems: () => [] },
      'src/shared/scroll-fade.js': { observeScrollFade: () => {}, syncScrollFade: () => {} },
    },
    globals: { document, window: { innerWidth: 1200, innerHeight: 800 } },
  });
  assert.equal(paletteMod.isPaletteOpen(), true);
  palModal.classList.add('is-closing');
  assert.equal(paletteMod.isPaletteOpen(), false, '命令面板退场中 isPaletteOpen() 必须为 false');
});
