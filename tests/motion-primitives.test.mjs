// Wave A0 共享动效原语单元测试：setFoldOpen / bindGlideHighlight / runExitTransition / syncSegmentedThumb + modal/popover/toast 集成。
// Run: node --experimental-vm-modules --test tests/motion-primitives.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { createFakeDom, loadModule } from './helpers/vm-module-loader.mjs';

class StyleStub {
  constructor() { this.map = new Map(); }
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
    for (const fn of [...(this.listeners.get(type) || [])]) fn(ev);
  }
  [Symbol.for('nodejs.util.inspect.custom')]() {
    if (!this.tagName) return '[EventTargetStub]';
    const cls = this.classList?.set?.size ? `.${[...this.classList.set].slice(0, 3).join('.')}` : '';
    return `<${this.tagName.toLowerCase()}${this.id ? `#${this.id}` : ''}${cls}>`;
  }
}
{
  // 对齐浏览器 WebIDL 原型访问器语义，避免 AssertionError(customInspect:false) 深层展开互引用 DOM 图
  const _domSlots = new WeakMap();
  const _bag = (o) => { let b = _domSlots.get(o); if (!b) { b = Object.create(null); _domSlots.set(o, b); } return b; };
  for (const k of ['ownerDocument', 'parentNode', 'parentElement', 'offsetParent', 'children', 'listeners', 'body', 'documentElement', 'activeElement', 'classList', 'attributes', '_glide']) {
    Object.defineProperty(EventTargetStub.prototype, k, { configurable: true, enumerable: false, get() { return _bag(this)[k]; }, set(v) { _bag(this)[k] = v; } });
  }
}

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
    this.offsetTop = 0;
    this.offsetLeft = 0;
    this.offsetWidth = 100;
    this.offsetHeight = 32;
    this.offsetParent = null;
    this.scrollTop = 0;
    this.scrollLeft = 0;
    this._rect = { left: 0, top: 0, right: 100, bottom: 32, width: 100, height: 32 };
  }
  set className(v) {
    this.classList.set = new Set(String(v || '').split(/\s+/).filter(Boolean));
  }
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
  clearChildren() {
    for (const c of [...this.children]) c.remove();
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
  getBoundingClientRect() { return this._rect; }
  getClientRects() { return this.isConnected && !this.closest('.hidden') ? [this._rect] : []; }
  focus() { this.ownerDocument.activeElement = this; }
}

async function createEnv({ reducedMotion = false, withRaf = true, withResizeObserver = true } = {}) {
  const document = new EventTargetStub();
  document.body = new ElementStub(document, 'body', 'body');
  document.activeElement = document.body;
  document.createElement = (tag) => new ElementStub(document, tag);
  document.querySelector = (sel) => document.body.querySelector(sel);
  document.querySelectorAll = (sel) => document.body.querySelectorAll(sel);
  document.getElementById = (id) => document.body.querySelector(`#${id}`);
  document.dispatchEvent = (ev) => { document.dispatch(ev.type, ev); return true; };

  let isReduced = reducedMotion;
  const window = new EventTargetStub();
  Object.assign(window, {
    innerWidth: 1200,
    innerHeight: 800,
    nebula: { platform: 'linux' },
    matchMedia: (q) => ({ matches: q.includes('prefers-reduced-motion: reduce') ? isReduced : false }),
  });

  const rafQueue = [];
  let rafSeq = 0;
  const timers = new Map();
  let timerSeq = 0;
  const resizeObservers = [];

  const globals = {
    console,
    document,
    window,
    navigator: { userAgent: '' },
    performance,
    Event: class { constructor(type) { this.type = type; } },
    MutationObserver: class { observe() {} disconnect() {} },
    setTimeout: (fn, ms) => {
      const id = ++timerSeq;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
    setInterval: () => 0,
    clearInterval: () => {},
  };
  if (withRaf) {
    globals.requestAnimationFrame = (fn) => {
      const id = ++rafSeq;
      rafQueue.push({ id, fn });
      return id;
    };
    globals.cancelAnimationFrame = (id) => {
      const idx = rafQueue.findIndex((x) => x.id === id);
      if (idx >= 0) rafQueue.splice(idx, 1);
    };
  }
  if (withResizeObserver) {
    globals.ResizeObserver = class {
      constructor(cb) { this.cb = cb; this.targets = []; resizeObservers.push(this); }
      observe(target) { this.targets.push(target); }
      disconnect() { this.targets = []; }
    };
  }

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
    motion: cache.get('../src/modules/core/motion.js').namespace,
    popover: cache.get('../src/modules/popover.js').namespace,
    overlay: cache.get('../src/modules/overlay-manager.js').namespace,
    timers,
    rafQueue,
    setReducedMotion: (v) => { isReduced = !!v; },
    flushRaf: () => {
      const pending = rafQueue.splice(0);
      for (const item of pending) item.fn();
    },
    flushTimers: () => {
      const entries = [...timers.entries()];
      timers.clear();
      for (const [, t] of entries) t.fn();
    },
    resizeObservers,
  };
}

function makeDeferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function flushMicrotasks() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

test('setFoldOpen: 同步维护 data-open、inert 与 hidden / .hidden 两种模式', async () => {
  const { document, core } = await createEnv();
  const fold = document.createElement('div');
  fold.className = 'nb-fold';

  core.setFoldOpen(fold, false);
  assert.equal(fold.dataset.open, 'false');
  assert.equal(fold.inert, true);
  assert.equal(fold.hidden, true);

  core.setFoldOpen(fold, true);
  assert.equal(fold.dataset.open, 'true');
  assert.equal(fold.inert, false);
  assert.equal(fold.hidden, false);

  const formFold = document.createElement('div');
  formFold.className = 'nb-fold hidden';
  core.setFoldOpen(formFold, true, { useHiddenClass: true });
  assert.equal(formFold.dataset.open, 'true');
  assert.equal(formFold.inert, false);
  assert.equal(formFold.classList.contains('hidden'), false);

  core.setFoldOpen(formFold, false, { useHiddenClass: true });
  assert.equal(formFold.dataset.open, 'false');
  assert.equal(formFold.inert, true);
  assert.equal(formFold.classList.contains('hidden'), true);
});

test('setFoldOpen: 瞬态 .nb-fold-entering 仅在真实浏览器已连接 false→true 触发，支持 animationend/180ms 清理与零定时器泄漏', async () => {
  const { document, core, timers, flushTimers, setReducedMotion } = await createEnv();

  // 1) 纯 Node VM（无 getAnimations）：false→true 不挂 .nb-fold-entering，零挂起定时器
  const vmFold = document.createElement('div');
  vmFold.className = 'nb-fold';
  document.body.appendChild(vmFold);
  core.setFoldOpen(vmFold, false);
  core.setFoldOpen(vmFold, true);
  assert.equal(vmFold.classList.contains('nb-fold-entering'), false);
  assert.equal(timers.size, 0, '纯 Node VM 测试零挂起定时器泄漏');

  // 2) 初次挂载（prevOpen === undefined）与未连接节点不触发
  const detached = document.createElement('div');
  detached.className = 'nb-fold';
  detached.getAnimations = () => [];
  core.setFoldOpen(detached, false);
  core.setFoldOpen(detached, true);
  assert.equal(detached.classList.contains('nb-fold-entering'), false, '未连接节点不得触发揭示动画');
  assert.equal(timers.size, 0);

  const initialOpen = document.createElement('div');
  initialOpen.className = 'nb-fold';
  initialOpen.getAnimations = () => [];
  document.body.appendChild(initialOpen);
  core.setFoldOpen(initialOpen, true);
  assert.equal(initialOpen.classList.contains('nb-fold-entering'), false, '初次挂载 prevOpen===undefined 不误播动画');
  assert.equal(timers.size, 0);

  // 3) 真实浏览器（connected + getAnimations）：false→true 触发 .nb-fold-entering + 180ms 兜底
  const live = document.createElement('div');
  live.className = 'nb-fold';
  live.getAnimations = () => [];
  document.body.appendChild(live);
  core.setFoldOpen(live, false);
  assert.equal(live.classList.contains('nb-fold-entering'), false);

  core.setFoldOpen(live, true);
  assert.equal(live.classList.contains('nb-fold-entering'), true);
  assert.equal(timers.size, 1);
  assert.equal([...timers.values()][0].ms, 180);

  // 忽略其他动画名的 animationend
  live.dispatch('animationend', { target: live, animationName: 'fade-in' });
  assert.equal(live.classList.contains('nb-fold-entering'), true);
  assert.equal(timers.size, 1);

  // nb-fold-in animationend 正常清理并取消 180ms 定时器
  live.dispatch('animationend', { target: live, animationName: 'nb-fold-in' });
  assert.equal(live.classList.contains('nb-fold-entering'), false);
  assert.equal(timers.size, 0);

  // 4) 重复调用 setFoldOpen(el, true)（true→true，如监控 L1 每 2s 重绘）不重播动画
  core.setFoldOpen(live, true);
  assert.equal(live.classList.contains('nb-fold-entering'), false, 'true→true 不重播揭示动画');
  assert.equal(timers.size, 0);

  // 5) 180ms 兜底超时清理
  core.setFoldOpen(live, false);
  core.setFoldOpen(live, true);
  assert.equal(live.classList.contains('nb-fold-entering'), true);
  assert.equal(timers.size, 1);
  flushTimers();
  assert.equal(live.classList.contains('nb-fold-entering'), false);
  assert.equal(timers.size, 0);

  // 6) 揭示中途关闭立即清理类与定时器
  core.setFoldOpen(live, false);
  core.setFoldOpen(live, true);
  assert.equal(live.classList.contains('nb-fold-entering'), true);
  assert.equal(timers.size, 1);
  core.setFoldOpen(live, false);
  assert.equal(live.classList.contains('nb-fold-entering'), false);
  assert.equal(timers.size, 0);

  // 7) prefers-reduced-motion 下不挂 .nb-fold-entering
  setReducedMotion(true);
  core.setFoldOpen(live, true);
  assert.equal(live.classList.contains('nb-fold-entering'), false);
  assert.equal(timers.size, 0);
});

test('bindGlideHighlight: 单滑块非 button、首入瞬移不飞入、WeakMap 防重绑、重建自恢复、destroy 无泄漏', async () => {
  const { document, core, flushRaf } = await createEnv({ withRaf: true });
  const host = document.createElement('div');
  document.body.appendChild(host);

  const addItem = (y, h, extra = '') => {
    const btn = document.createElement('button');
    btn.className = `ctx-item ${extra}`.trim();
    btn.offsetTop = y;
    btn.offsetHeight = h;
    btn.offsetParent = host;
    host.appendChild(btn);
    return btn;
  };
  const b1 = addItem(4, 28);
  const b2 = addItem(36, 30);
  const bDisabled = addItem(70, 28);
  bDisabled.setAttribute('aria-disabled', 'true');

  const ctrl1 = core.bindGlideHighlight(host, {
    itemSelector: '.ctx-item:not([aria-disabled="true"])',
    insetX: 6,
  });
  const ctrl2 = core.bindGlideHighlight(host, {
    itemSelector: '.ctx-item:not([aria-disabled="true"])',
  });
  assert.equal(ctrl1, ctrl2, 'WeakMap 守卫防重复绑定');
  assert.equal(host.classList.contains('nb-glide-host'), true);
  assert.equal(host.querySelectorAll('.nb-glide-layer').length, 1);
  assert.equal(host.querySelectorAll('button').length, 3, '滑块不得污染 button 计数');

  const layer = host.querySelector('.nb-glide-layer');
  assert.equal(layer.tagName, 'DIV');
  assert.equal(layer.getAttribute('aria-hidden'), 'true');
  assert.equal(layer.style.getPropertyValue('--glide-x'), '6px');

  // 首次悬停：先以 data-ready="false" 落位，下一帧再置 data-ready="true"
  host.dispatch('pointerover', { target: b2 });
  assert.equal(layer.dataset.ready, 'false', '首次进入瞬移不从 (0,0) 飞入');
  assert.equal(layer.style.getPropertyValue('--glide-y'), '36px');
  assert.equal(layer.style.getPropertyValue('--glide-h'), '30px');
  assert.equal(layer.style.getPropertyValue('--glide-o'), '1');

  flushRaf();
  assert.equal(layer.dataset.ready, 'true', '首帧完成后开启平滑滑移');

  // 移到第一项：保持 data-ready="true" 并更新坐标
  host.dispatch('focusin', { target: b1 });
  assert.equal(layer.dataset.ready, 'true');
  assert.equal(layer.style.getPropertyValue('--glide-y'), '4px');
  assert.equal(layer.style.getPropertyValue('--glide-h'), '28px');

  // 禁用项不触发滑块移动
  host.dispatch('pointerover', { target: bDisabled });
  assert.equal(layer.style.getPropertyValue('--glide-y'), '4px');

  // 移出容器隐藏滑块
  host.dispatch('pointerleave', {});
  assert.equal(layer.style.getPropertyValue('--glide-o'), '0');
  assert.equal(layer.dataset.ready, 'false');

  // 子节点重建清空后自恢复单个滑块
  host.clearChildren();
  const b3 = addItem(12, 34, 'active');
  ctrl1.moveTo(b3);
  assert.equal(host.querySelectorAll('.nb-glide-layer').length, 1, '重绘后自动重建且仅存 1 个滑块');
  const recovered = host.querySelector('.nb-glide-layer');
  assert.equal(recovered.style.getPropertyValue('--glide-y'), '12px');
  assert.equal(recovered.style.getPropertyValue('--glide-h'), '34px');
  assert.equal(recovered.style.getPropertyValue('--glide-o'), '1');

  // destroy 彻底清理节点与监听，且允许重新绑定
  ctrl1.destroy();
  assert.equal(host.querySelectorAll('.nb-glide-layer').length, 0);
  assert.equal(host.classList.contains('nb-glide-host'), false);
  host.dispatch('pointerover', { target: b3 });
  assert.equal(host.querySelectorAll('.nb-glide-layer').length, 0, 'destroy 后监听已摘除');

  const ctrl3 = core.bindGlideHighlight(host, {
    itemSelector: '.ctx-item',
    activeSelector: '.ctx-item.active',
  });
  assert.notEqual(ctrl3, ctrl1);
  ctrl3.sync();
  const synced = host.querySelector('.nb-glide-layer');
  assert.equal(synced.style.getPropertyValue('--glide-y'), '12px');
  assert.equal(synced.dataset.mode, 'active');
  // pointerleave 在存在 activeSelector 时回落到 active 项
  host.dispatch('pointerleave', {});
  assert.equal(synced.style.getPropertyValue('--glide-o'), '1');
  assert.equal(synced.dataset.mode, 'active');
});

test('bindGlideHighlight: offsetParent 非容器时按 getBoundingClientRect + scrollTop 降级量测', async () => {
  const { document, core } = await createEnv({ withRaf: false });
  const host = document.createElement('div');
  host._rect = { left: 0, top: 100, right: 200, bottom: 400, width: 200, height: 300 };
  host.scrollTop = 40;
  document.body.appendChild(host);

  const wrap = document.createElement('div');
  host.appendChild(wrap);
  const item = document.createElement('div');
  item.className = 'row';
  item.offsetParent = wrap;
  item.offsetTop = 0;
  item.offsetHeight = 26;
  item._rect = { left: 0, top: 130, right: 200, bottom: 156, width: 200, height: 26 };
  wrap.appendChild(item);

  const ctrl = core.bindGlideHighlight(host, { itemSelector: '.row' });
  ctrl.moveTo(item);
  const layer = host.querySelector('.nb-glide-layer');
  assert.equal(layer.style.getPropertyValue('--glide-y'), '70px'); // 130 - 100 + 40
  assert.equal(layer.style.getPropertyValue('--glide-h'), '26px');
});

test('runExitTransition: VM 同步回落、减弱动态同步回落、真实动画等待 finished、重开取消旧退出', async () => {
  const { document, core, setReducedMotion, flushTimers } = await createEnv();

  // 1) VM 环境（无 getAnimations）：同步完成
  const el1 = document.createElement('div');
  let done1 = 0;
  core.runExitTransition(el1, 'is-closing', () => { done1++; });
  assert.equal(done1, 1, 'VM 无 getAnimations 时必须同步执行 onDone');
  assert.equal(el1.classList.contains('is-closing'), false);

  // 2) prefers-reduced-motion: reduce：即使有运行中动画也同步完成
  setReducedMotion(true);
  assert.equal(core.prefersReducedMotion(), true);
  const el2 = document.createElement('div');
  const d2 = makeDeferred();
  el2.getAnimations = () => [{ playState: 'running', finished: d2.promise }];
  let done2 = 0;
  core.runExitTransition(el2, 'is-closing', () => { done2++; });
  assert.equal(done2, 1, '减弱动态下必须同步执行 onDone');
  assert.equal(el2.classList.contains('is-closing'), false);

  // 3) 真实动画：等待 finished 完成后再移除 is-closing 并回调
  setReducedMotion(false);
  const el3 = document.createElement('div');
  const d3 = makeDeferred();
  el3.getAnimations = () => [{ playState: 'running', finished: d3.promise }];
  let done3 = 0;
  core.runExitTransition(el3, 'is-closing', () => { done3++; });
  assert.equal(done3, 0, '动画进行中不得提前执行 onDone');
  assert.equal(el3.classList.contains('is-closing'), true);

  d3.resolve();
  await flushMicrotasks();
  assert.equal(done3, 1, '动画完成后执行 onDone');
  assert.equal(el3.classList.contains('is-closing'), false);

  // 4) 退场期间重开（cancelExitTransition）：取消旧退出，旧动画结算后也不回调
  const el4 = document.createElement('div');
  const d4 = makeDeferred();
  el4.getAnimations = () => [{ playState: 'running', finished: d4.promise }];
  let done4 = 0;
  core.runExitTransition(el4, 'is-closing', () => { done4++; });
  assert.equal(el4.classList.contains('is-closing'), true);
  assert.equal(core.cancelExitTransition(el4), true);
  assert.equal(el4.classList.contains('is-closing'), false);
  d4.resolve();
  await flushMicrotasks();
  assert.equal(done4, 0, '已取消的退场回调绝不得执行');

  // 5) 兜底超时：动画永不 resolve 时由 160ms 安全超时收口
  const el5 = document.createElement('div');
  el5.getAnimations = () => [{ playState: 'running', finished: new Promise(() => {}) }];
  let done5 = 0;
  core.runExitTransition(el5, 'is-closing', () => { done5++; });
  assert.equal(done5, 0);
  flushTimers();
  assert.equal(done5, 1, '兜底超时必须收口');
  assert.equal(el5.classList.contains('is-closing'), false);
});

test('syncSegmentedThumb: 懒创建单滑块、测量 offsetLeft/Width、0 宽隐藏与 ResizeObserver 联动', async () => {
  const { document, core, flushRaf, resizeObservers } = await createEnv({ withRaf: true });
  const group = document.createElement('div');
  document.body.appendChild(group);
  const b1 = document.createElement('button');
  b1.offsetLeft = 2;
  b1.offsetWidth = 54;
  b1.offsetParent = group;
  const b2 = document.createElement('button');
  b2.offsetLeft = 60;
  b2.offsetWidth = 72;
  b2.offsetParent = group;
  group.appendChild(b1);
  group.appendChild(b2);

  const thumb = core.syncSegmentedThumb(group, b1);
  assert.ok(thumb);
  assert.equal(thumb.tagName, 'SPAN');
  assert.equal(thumb.getAttribute('aria-hidden'), 'true');
  assert.equal(group.classList.contains('nb-seg-group'), true);
  assert.equal(group.querySelectorAll('.nb-seg-thumb').length, 1);
  assert.equal(thumb.style.getPropertyValue('--seg-x'), '2px');
  assert.equal(thumb.style.getPropertyValue('--seg-w'), '54px');
  assert.equal(thumb.style.getPropertyValue('--seg-o'), '1');
  assert.equal(group.getAttribute('data-seg'), null, '首帧落位前不挂 ready 防止从 0 飞入');

  flushRaf();
  assert.equal(group.getAttribute('data-seg'), 'ready');

  // 切换激活项
  core.syncSegmentedThumb(group, b2);
  assert.equal(group.querySelectorAll('.nb-seg-thumb').length, 1);
  assert.equal(thumb.style.getPropertyValue('--seg-x'), '60px');
  assert.equal(thumb.style.getPropertyValue('--seg-w'), '72px');

  // ResizeObserver 宽度变化时自动复算
  b2.offsetLeft = 48;
  b2.offsetWidth = 40;
  assert.equal(resizeObservers.length, 1);
  resizeObservers[0].cb();
  assert.equal(thumb.style.getPropertyValue('--seg-x'), '48px');
  assert.equal(thumb.style.getPropertyValue('--seg-w'), '40px');

  // 不可见（offsetWidth === 0）时隐去滑块并撤掉 ready
  b2.offsetWidth = 0;
  core.syncSegmentedThumb(group, b2);
  assert.equal(thumb.style.getPropertyValue('--seg-o'), '0');
  assert.equal(group.getAttribute('data-seg'), null);
});

test('集成：modal 与 popover 在有运行中退场动画时延迟隐藏，重开可取消退场', async () => {
  const { document, core, popover, overlay } = await createEnv();
  overlay.bindOverlayManager();

  // Modal 退场与中途重开
  const modal = document.createElement('div');
  modal.id = 'modal-anim';
  modal.className = 'modal hidden';
  const btn = document.createElement('button');
  modal.appendChild(btn);
  document.body.appendChild(modal);

  let modalAnim = makeDeferred();
  modal.getAnimations = () => [{ playState: 'running', finished: modalAnim.promise }];

  core.openModal(modal);
  assert.equal(modal.classList.contains('hidden'), false);
  core.closeModal(modal);
  assert.equal(modal.classList.contains('is-closing'), true);
  assert.equal(modal.classList.contains('hidden'), false, '退场动画完成前保持可见');

  // 中途重开应取消退场
  core.openModal(modal);
  assert.equal(modal.classList.contains('is-closing'), false);
  modalAnim.resolve();
  await flushMicrotasks();
  assert.equal(modal.classList.contains('hidden'), false, '取消退场后不得被旧回调隐藏');

  // 再次关闭并完成退场
  modalAnim = makeDeferred();
  core.closeModal(modal);
  assert.equal(modal.classList.contains('is-closing'), true);
  modalAnim.resolve();
  await flushMicrotasks();
  assert.equal(modal.classList.contains('hidden'), true);
  assert.equal(modal.classList.contains('is-closing'), false);

  // Popover 退场与中途重开
  const trigger = document.createElement('button');
  const pop = document.createElement('div');
  pop.id = 'pop-anim';
  pop.className = 'ai-model-menu hidden';
  document.body.appendChild(trigger);
  document.body.appendChild(pop);

  let popAnim = makeDeferred();
  pop.getAnimations = () => [{ playState: 'running', finished: popAnim.promise }];

  popover.openAnchoredPopover({ id: 'pop-anim', el: pop, trigger });
  assert.equal(pop.classList.contains('hidden'), false);
  popover.closeAnchoredPopover('pop-anim');
  assert.equal(pop.classList.contains('is-closing'), true);
  assert.equal(pop.classList.contains('hidden'), false);

  // 重开取消旧退场
  popover.openAnchoredPopover({ id: 'pop-anim', el: pop, trigger });
  assert.equal(pop.classList.contains('is-closing'), false);
  popAnim.resolve();
  await flushMicrotasks();
  assert.equal(pop.classList.contains('hidden'), false);

  // 正常退场完成
  popAnim = makeDeferred();
  popover.closeAnchoredPopover('pop-anim');
  popAnim.resolve();
  await flushMicrotasks();
  assert.equal(pop.classList.contains('hidden'), true);

  // Toast：VM 同步关闭（action 按钮点击立即移除）与有动画时等待退场
  const toasts = document.createElement('div');
  toasts.id = 'toasts';
  document.body.appendChild(toasts);
  let actionRan = 0;
  core.toast('saved', 'success', { action: { label: '撤销', run: () => { actionRan++; } } });
  assert.equal(toasts.children.length, 1);
  const toastEl = toasts.children[0];
  const actBtn = toastEl.querySelector('.toast-action');
  actBtn.dispatch('click', {});
  assert.equal(toasts.children.length, 0, 'VM 环境下点击 toast action 必须同步移除');
  await flushMicrotasks();
  assert.equal(actionRan, 1);
});

test('bindGlideHighlight: excludeSelector 屏蔽编辑行、body.resizing 延迟刷新与 ResizeObserver 联动', async () => {
  const { document, core, rafQueue, flushRaf, resizeObservers } = await createEnv({ withRaf: true, withResizeObserver: true });
  const host = document.createElement('div');
  document.body.appendChild(host);

  const row1 = document.createElement('div');
  row1.className = 'row';
  row1.offsetTop = 8; row1.offsetHeight = 32; row1.offsetParent = host;
  const rowEdit = document.createElement('div');
  rowEdit.className = 'row editing';
  rowEdit.offsetTop = 44; rowEdit.offsetHeight = 32; rowEdit.offsetParent = host;
  const editInput = document.createElement('input');
  rowEdit.appendChild(editInput);
  host.appendChild(row1);
  host.appendChild(rowEdit);

  const ctrl = core.bindGlideHighlight(host, {
    itemSelector: '.row',
    excludeSelector: '.editing',
  });
  const layer = host.querySelector('.nb-glide-layer');
  assert.equal(resizeObservers.length, 1, 'bindGlideHighlight 应注册 ResizeObserver');

  // 悬停正常行显示滑块
  host.dispatch('pointerover', { target: row1 });
  flushRaf();
  assert.equal(layer.style.getPropertyValue('--glide-y'), '8px');
  assert.equal(layer.style.getPropertyValue('--glide-o'), '1');

  // 悬停/聚焦 .editing 行或其内部输入框立即隐藏滑块
  host.dispatch('pointerover', { target: editInput });
  assert.equal(layer.style.getPropertyValue('--glide-o'), '0');
  host.dispatch('focusin', { target: rowEdit });
  assert.equal(layer.style.getPropertyValue('--glide-o'), '0');
  ctrl.moveTo(rowEdit);
  assert.equal(layer.style.getPropertyValue('--glide-o'), '0');

  // 回到正常行恢复，ResizeObserver 尺寸变化自动复算
  host.dispatch('pointerover', { target: row1 });
  flushRaf();
  assert.equal(layer.style.getPropertyValue('--glide-y'), '8px');
  row1.offsetTop = 14;
  row1.offsetHeight = 36;
  resizeObservers[0].cb();
  assert.equal(layer.style.getPropertyValue('--glide-y'), '14px');
  assert.equal(layer.style.getPropertyValue('--glide-h'), '36px');

  // body.resizing 期间跳过量测与样式写入，nebula:resize-end 后单次 rAF 刷回
  document.body.classList.add('resizing');
  row1.offsetTop = 24;
  row1.offsetHeight = 40;
  resizeObservers[0].cb();
  resizeObservers[0].cb();
  assert.equal(layer.style.getPropertyValue('--glide-y'), '14px', 'resizing 期间不得更新 --glide-y');
  assert.equal(rafQueue.length, 0, 'resizing 期间不得排队 rAF');

  document.body.classList.remove('resizing');
  document.dispatchEvent(new Event('nebula:resize-end'));
  assert.equal(rafQueue.length, 1, 'nebula:resize-end 合并为单次 rAF');
  flushRaf();
  assert.equal(layer.style.getPropertyValue('--glide-y'), '24px');
  assert.equal(layer.style.getPropertyValue('--glide-h'), '40px');

  // destroy 断开 ResizeObserver
  ctrl.destroy();
  assert.equal(resizeObservers[0].targets.length, 0, 'destroy 必须断开 ResizeObserver');
});

test('bindSmoothDetails: 幂等包裹 .nb-fold、同步切态无 data-closing/grid-template-rows、toggle 同步与 destroy 清理', async () => {
  const { document, motion, timers, flushTimers, setReducedMotion } = await createEnv({ withRaf: true });
  const details = document.createElement('details');
  details.open = false;
  const summary = document.createElement('summary');
  const body = document.createElement('div');
  body.className = 'acc-body';
  details.appendChild(summary);
  details.appendChild(body);
  document.body.appendChild(details);

  const c1 = motion.bindSmoothDetails(details);
  const c2 = motion.bindSmoothDetails(details);
  assert.equal(c1, c2, 'WeakMap 幂等防重绑');
  assert.equal(details.classList.contains('nb-fold-details'), true);
  assert.equal(details.children.length, 2, 'summary + 单一 .nb-fold');
  assert.equal(c1.fold.classList.contains('nb-fold'), true);
  assert.equal(c1.fold.children[0].classList.contains('nb-fold-inner'), true);
  assert.equal(c1.fold.children[0].children[0], body);
  assert.equal(c1.fold.dataset.open, 'false');
  assert.equal(c1.fold.hidden, true);
  assert.equal(c1.fold.inert, true);
  assert.equal(c1.fold.classList.contains('nb-fold-entering'), false, '初次挂载不误播动画');

  // 点击 summary 展开：同步置 open=true 与 data-open="true"，无 rAF 延迟、无 data-closing
  let prevented = false;
  summary.dispatch('click', { preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(details.open, true);
  assert.equal(c1.fold.dataset.open, 'true');
  assert.equal(c1.fold.inert, false);
  assert.equal(c1.fold.hidden, false);
  assert.equal(details.dataset.closing, undefined);
  assert.equal(timers.size, 0, 'VM 无 getAnimations 时零定时器');

  // 再次点击 summary 收起：同步置 open=false 与 data-open="false"，无 data-closing
  summary.dispatch('click', { preventDefault() {} });
  assert.equal(details.open, false);
  assert.equal(c1.fold.dataset.open, 'false');
  assert.equal(c1.fold.inert, true);
  assert.equal(c1.fold.hidden, true);
  assert.equal(details.dataset.closing, undefined);

  // 模拟真实浏览器（fold.getAnimations 存在）：展开挂 .nb-fold-entering，随后原生 toggle 不打断，收起同步关闭并清定时器
  c1.fold.getAnimations = () => [];
  summary.dispatch('click', { preventDefault() {} });
  assert.equal(details.open, true);
  assert.equal(c1.fold.dataset.open, 'true');
  assert.equal(c1.fold.classList.contains('nb-fold-entering'), true);
  assert.equal(timers.size, 1);

  details.dispatch('toggle', {});
  assert.equal(c1.fold.classList.contains('nb-fold-entering'), true, '点击后触发的原生 toggle 不应提前打断正在播放的进入揭示');
  assert.equal(timers.size, 1);

  // 收起立即同步关闭，不等待 grid-template-rows transitionend，也不写 data-closing
  summary.dispatch('click', { preventDefault() {} });
  assert.equal(details.open, false);
  assert.equal(c1.fold.dataset.open, 'false');
  assert.equal(details.dataset.closing, undefined);
  assert.equal(c1.fold.classList.contains('nb-fold-entering'), false);
  assert.equal(timers.size, 0);

  // prefers-reduced-motion 下同步切态且不挂 .nb-fold-entering
  setReducedMotion(true);
  summary.dispatch('click', { preventDefault() {} });
  assert.equal(details.open, true);
  assert.equal(c1.fold.dataset.open, 'true');
  assert.equal(c1.fold.classList.contains('nb-fold-entering'), false);
  summary.dispatch('click', { preventDefault() {} });
  assert.equal(details.open, false);
  assert.equal(c1.fold.dataset.open, 'false');

  // 程序直接修改 details.open + native toggle / sync() 保持同步
  setReducedMotion(false);
  details.open = true;
  details.dispatch('toggle', {});
  assert.equal(c1.fold.dataset.open, 'true');
  assert.equal(c1.fold.inert, false);
  assert.equal(c1.fold.hidden, false);
  flushTimers();
  assert.equal(c1.fold.classList.contains('nb-fold-entering'), false);

  details.open = false;
  c1.sync();
  assert.equal(c1.fold.dataset.open, 'false');
  assert.equal(c1.fold.inert, true);
  assert.equal(c1.fold.hidden, true);

  // destroy 卸载监听与 WeakMap 登记，可重新绑定
  c1.destroy();
  summary.dispatch('click', { preventDefault() {} });
  assert.equal(details.open, false, 'destroy 后点击 summary 不再由旧控制器接管');
  const c3 = motion.bindSmoothDetails(details);
  assert.notEqual(c3, c1);
});

test('popover auto-sets data-motion and runExit targets, and closing nested modal clamps zIndex to 399', async () => {
  const { document, core, popover, overlay } = await createEnv();
  overlay.bindOverlayManager();

  const trigger = document.createElement('button');
  const popTop = document.createElement('div');
  popTop.id = 'pop-top'; popTop.className = 'hidden';
  const popRight = document.createElement('div');
  popRight.id = 'pop-right'; popRight.className = 'hidden';
  const popCustom = document.createElement('div');
  popCustom.id = 'pop-custom'; popCustom.className = 'hidden';
  popCustom.dataset.motion = 'fade';
  document.body.appendChild(trigger);
  document.body.appendChild(popTop);
  document.body.appendChild(popRight);
  document.body.appendChild(popCustom);

  popover.openAnchoredPopover({ id: 'pop-top', el: popTop, trigger, placement: 'top' });
  assert.equal(popTop.dataset.motion, 'pop-up');
  let queriedSubtree = null;
  const d = makeDeferred();
  popTop.getAnimations = (opts) => { queriedSubtree = opts?.subtree; return [{ playState: 'running', finished: d.promise }]; };
  popover.closeAnchoredPopover('pop-top');
  assert.equal(queriedSubtree, false, 'popover runExit 必须传 { targets: [el] } 且仅查 subtree: false');
  d.resolve();
  await flushMicrotasks();

  popover.openAnchoredPopover({ id: 'pop-right', el: popRight, trigger, placement: 'right' });
  assert.equal(popRight.dataset.motion, 'pop-right');
  popover.closeAnchoredPopover('pop-right', { immediate: true });

  popover.openAnchoredPopover({ id: 'pop-custom', el: popCustom, trigger, placement: 'bottom' });
  assert.equal(popCustom.dataset.motion, 'fade', '已有 data-motion 时不得覆盖');
  popover.closeAnchoredPopover('pop-custom', { immediate: true });

  // Gate 1 细化：嵌套二级弹窗（order=2）退场时 zIndex 压至 399，不压住随后打开的一级弹窗（order=1, zIndex=402）
  const m1 = document.createElement('div'); m1.id = 'm1'; m1.className = 'modal hidden';
  const m2 = document.createElement('div'); m2.id = 'm2'; m2.className = 'modal hidden';
  const m3 = document.createElement('div'); m3.id = 'm3'; m3.className = 'modal hidden';
  document.body.appendChild(m1);
  document.body.appendChild(m2);
  document.body.appendChild(m3);

  const m2Exit = makeDeferred();
  m2.getAnimations = () => [{ playState: 'running', finished: m2Exit.promise }];

  core.openModal(m1);
  core.openModal(m2);
  assert.equal(m2.dataset.modalOrder, '2');
  core.closeModal(m2);
  assert.equal(m2.style.zIndex, '399');
  core.closeModal(m1);
  core.openModal(m3);
  assert.equal(m3.dataset.modalOrder, '1');
  assert.equal(m3.style.zIndex, '402');
  assert.equal(m2.style.zIndex, '399', '退场中的嵌套弹窗在 syncModalScope 后仍保持 399');
  assert.ok(Number(m3.style.zIndex) > Number(m2.style.zIndex));
  m2Exit.resolve();
  await flushMicrotasks();
  assert.equal(m2.style.zIndex, '');
});

test('Phase 2 Wave 2A CSS 原语与 reduced-motion 契约检查', async () => {
  const [tokensCss, animCss, baseCtlCss, rmCss, entryCss] = await Promise.all([
    readFile(new URL('../src/styles/tokens.css', import.meta.url), 'utf8'),
    readFile(new URL('../src/styles/animations.css', import.meta.url), 'utf8'),
    readFile(new URL('../src/styles/base-controls.css', import.meta.url), 'utf8'),
    readFile(new URL('../src/styles/reduced-motion.css', import.meta.url), 'utf8'),
    readFile(new URL('../src/style.css', import.meta.url), 'utf8'),
  ]);

  assert.match(tokensCss, /--press-scale-card:\s*0\.985;/);
  assert.match(tokensCss, /--ease-exit:\s*cubic-bezier\(/);
  assert.match(tokensCss, /--ease-panel:\s*cubic-bezier\(/);
  assert.match(tokensCss, /--dur-hover-in:\s*95ms;/);
  assert.match(tokensCss, /--dur-hover-out:\s*135ms;/);
  assert.match(tokensCss, /--dur-glide:\s*80ms;/);
  assert.match(tokensCss, /--ease-glide:\s*cubic-bezier\(0\.16,\s*1,\s*0\.3,\s*1\);/);
  const glideRule = animCss.match(/\.nb-glide-layer\s*\{[^}]*\}/)?.[0] || '';
  assert.equal(/height\s+var\(--dur-glide\)/.test(glideRule), false, '.nb-glide-layer 不得对 height 做布局过渡');
  assert.match(tokensCss, /--dur-spin:\s*850ms;/);
  assert.match(tokensCss, /--dur-pulse:\s*1200ms;/);
  assert.match(tokensCss, /--dur-ambient:\s*2200ms;/);
  assert.equal(/--stagger-[23]\s*:/.test(tokensCss), false, '死 token --stagger-2 / --stagger-3 必须已清理');
  assert.equal((tokensCss.match(/--hover-surface:\s*var\(--surface-hover\);/g) || []).length, 2);
  assert.equal((tokensCss.match(/--glide-bg:\s*var\(--hover-surface\);/g) || []).length, 2);

  for (const needle of [
    '@keyframes nb-spin',
    '@keyframes nb-pulse',
    '@keyframes nb-fold-in',
    '@keyframes nb-bar-sheen',
    '@keyframes settle-pop',
    '[data-motion="pop-down"]:not(.hidden):not(.is-closing)',
    '[data-motion="pop-up"].is-closing',
    '[data-motion="pop-right"].is-closing',
    '[data-motion="drawer-right"].is-closing',
    '[data-motion="fade"].is-closing',
    '#ai-scope-menu',
    '.nb-icon-act',
    '.nb-control-act',
    '.nb-row-interactive',
    '.nb-chev',
    '.nb-spinner',
    '.nb-dot-pulse',
    '.nb-progress-track',
    '.nb-progress-fill',
    '.nb-kbd',
    '.nb-fold-details',
    '.nb-fold.nb-fold-entering > .nb-fold-inner',
    '#nb-tooltip[data-side="top"]',
  ]) {
    assert.ok(animCss.includes(needle), `animations.css 缺少 ${needle}`);
  }
  assert.match(baseCtlCss, /\.btn\.icon:active:not\(:disabled\)\s*\{\s*transform:\s*scale\(var\(--press-scale-sm\)\);\s*\}/);

  assert.ok(
    entryCss.indexOf('reduced-motion.css') > entryCss.indexOf('desktop-panes.css'),
    'reduced-motion.css 必须在 desktop-panes.css 之后导入，确保静态兜底不被覆写',
  );
  const rmBlock = rmCss.slice(rmCss.indexOf('@media (prefers-reduced-motion: reduce)'));
  assert.ok(!rmBlock.includes('.ai-thread-trigger.has-busy .ai-thread-dot'));
  assert.ok(!rmBlock.includes('.side-panel .host-group-strip-wrap'));
  assert.ok(rmBlock.includes('.nb-anim-infinite'));
  assert.ok(rmBlock.includes('[data-motion]'));
  assert.ok(rmBlock.includes('.nb-fold.nb-fold-entering > .nb-fold-inner'));
});

test('bindGlideHighlight instantHover: 指针 0ms 锁定跟手、取消首帧 rAF、同行零重测、blur/filter focusout 守卫与 #rp-mon-menu 自动启用', async () => {
  const { document, core, flushRaf } = await createEnv({ withRaf: true });
  const host = document.createElement('div');
  host.id = 'rp-mon-menu';
  document.body.appendChild(host);

  let rectReads = 0;
  const makeRow = (y, h, disabled = false) => {
    const btn = document.createElement('button');
    btn.className = 'item';
    btn.offsetTop = y;
    btn.offsetHeight = h;
    btn.offsetParent = document.body; // 强制走 getBoundingClientRect 降级路径以计量布局读取次数
    btn.getBoundingClientRect = () => {
      rectReads += 1;
      return { left: 0, top: y, right: 200, bottom: y + h, width: 200, height: h };
    };
    if (disabled) btn.setAttribute('aria-disabled', 'true');
    const span = document.createElement('span');
    btn.appendChild(span);
    host.appendChild(btn);
    return { btn, span };
  };
  host.getBoundingClientRect = () => ({ left: 0, top: 0, right: 200, bottom: 200, width: 200, height: 200 });

  const r1 = makeRow(4, 28);
  const r2 = makeRow(34, 28);
  const rDis = makeRow(64, 28, true);
  const outsideInput = document.createElement('input');
  document.body.appendChild(outsideInput);

  // #rp-mon-menu 自动启用 instantHover，无需显式传参
  core.bindGlideHighlight(host, {
    itemSelector: '.item:not([aria-disabled="true"])',
    excludeSelector: '[aria-disabled="true"], :disabled',
  });
  const layer = host.querySelector('.nb-glide-layer');

  // 1) 键盘首焦排队 rAF 后，立即鼠标移入 r2：取消 rAF 并保持 data-ready="false"（0ms 瞬移）
  host.dispatch('focusin', { target: r1.btn });
  assert.equal(layer.dataset.ready, 'false');
  host.dispatch('pointerover', { target: r2.btn });
  flushRaf();
  assert.equal(layer.dataset.ready, 'false', 'instantHover 指针悬停后 rAF 已被取消，保持 data-ready="false"');
  assert.equal(layer.style.getPropertyValue('--glide-y'), '34px');
  assert.equal(layer.style.getPropertyValue('--glide-o'), '1');

  // 2) 同行子元素 pointerover + mouseover 双事件短路，不重复调用 measureItem()
  const readsBefore = rectReads;
  host.dispatch('mouseover', { target: r2.span });
  host.dispatch('pointerover', { target: r2.span });
  assert.equal(rectReads, readsBefore, '同行子元素重复事件不得再次触发量测');

  // 3) 指针在容器内时旧焦点项 blur() 触发 relatedTarget=null 的 focusout：不得误隐藏滑块
  host.dispatch('focusout', { target: r1.btn, relatedTarget: null });
  assert.equal(layer.style.getPropertyValue('--glide-o'), '1', 'pointerInside 且 relatedTarget=null 时保留悬停滑块');

  // 4) 悬停禁用项隐藏滑块，但不清空 pointerInside；再回到 r1 仍瞬间跟手
  host.dispatch('pointerover', { target: rDis.btn });
  assert.equal(layer.style.getPropertyValue('--glide-o'), '0');
  host.dispatch('pointerover', { target: r1.btn });
  assert.equal(layer.style.getPropertyValue('--glide-o'), '1');
  assert.equal(layer.dataset.ready, 'false');

  // 5) 焦点明确移入容器外控件（如菜单顶部搜索框，relatedTarget 非空）：必须隐藏行高亮
  host.dispatch('focusout', { target: r1.btn, relatedTarget: outsideInput });
  assert.equal(layer.style.getPropertyValue('--glide-o'), '0', '焦点移向容器外输入框时必须收起行高亮');

  // 6) 再次键盘聚焦：恢复 80ms 滑移态（data-ready="true"）
  host.dispatch('focusin', { target: r1.btn });
  flushRaf();
  assert.equal(layer.dataset.ready, 'true');
  host.dispatch('focusin', { target: r2.btn });
  assert.equal(layer.dataset.ready, 'true');
  assert.equal(layer.style.getPropertyValue('--glide-y'), '34px');
});

test('bindGlideHighlight 回归 #4/#6: opts.instant 在 rAF 后才重武装 data-ready，且显式 sync() 会重测已位移的当前行', async () => {
  const { document, core, flushRaf } = await createEnv({ withRaf: true });
  const host = document.createElement('div');
  document.body.appendChild(host);

  const row = document.createElement('div');
  row.className = 'row active';
  row.offsetParent = host;
  row.offsetTop = 8;
  row.offsetHeight = 28;
  host.appendChild(row);

  const ctrl = core.bindGlideHighlight(host, {
    itemSelector: '.row',
    activeSelector: '.row.active',
  });
  const layer = host.querySelector('.nb-glide-layer');

  // 回归 #4：opts.instant 同步期保持 data-ready="false"，避免同帧样式合并触发飞入动画，下一帧 rAF 才恢复 "true"
  ctrl.moveTo(row, { instant: true });
  assert.equal(layer.dataset.ready, 'false', 'opts.instant 同步期间不得提前置 data-ready="true"');
  assert.equal(layer.style.getPropertyValue('--glide-y'), '8px');
  flushRaf();
  assert.equal(layer.dataset.ready, 'true', 'rAF 回调后恢复 data-ready="true"');

  // 回归 #6：当前行因上方内容变化发生位移后，显式 sync() 必须重新量测并更新 --glide-y
  row.offsetTop = 28;
  ctrl.sync();
  assert.equal(layer.style.getPropertyValue('--glide-y'), '28px', '显式 sync() 必须重测已位移的当前行');

  // 回归 R2-#4：即便当前坐标未变，显式 sync({ instant: true }) 仍必须走 snap 路径（先置 data-ready="false"，rAF 后恢复 "true"）
  assert.equal(layer.dataset.ready, 'true');
  ctrl.sync({ instant: true });
  assert.equal(layer.dataset.ready, 'false', 'sync({ instant: true }) 不得被同坐标短路，必须打断在途过渡');
  flushRaf();
  assert.equal(layer.dataset.ready, 'true');

  // 回归 R2-#3：resizing 期间缓存的 pointerover 延迟回放必须清除 fromPointer 并重测位移后的同行
  host.dispatch('pointerover', { target: row });
  document.body.classList.add('resizing');
  row.offsetTop = 48;
  host.dispatch('pointerover', { target: row });
  document.body.classList.remove('resizing');
  document.dispatch('nebula:resize-end', {});
  flushRaf();
  assert.equal(layer.style.getPropertyValue('--glide-y'), '48px', 'resize 延迟回放不得因残留 fromPointer 跳过重测');
});

test('palette.js 回归 #5: 命令面板禁用项 [aria-disabled="true"] 悬停与 active 同步均不显示滑块高亮', async () => {
  const dom = createFakeDom();
  const { document, globals } = dom;
  const modal = document.createElement('div');
  modal.id = 'modal-palette';
  modal.className = 'modal hidden';
  const input = document.createElement('input');
  input.id = 'palette-input';
  const list = document.createElement('div');
  list.id = 'palette-list';
  const foot = document.createElement('div');
  foot.id = 'palette-foot';
  modal.appendChild(input);
  modal.appendChild(list);
  modal.appendChild(foot);
  document.body.appendChild(modal);

  const glideMod = await loadModule('src/modules/core/glide.js', {
    stubs: {
      'src/modules/core/motion.js': { prefersReducedMotion: () => false },
      'src/modules/core/resize-gate.js': { isLayoutResizing: () => false },
    },
    globals,
  });
  const paletteMod = await loadModule('src/modules/palette.js', {
    stubs: {
      'src/modules/core.js': {
        $: (sel) => document.querySelector(sel),
        closeCtxMenu() {},
        closeModal: (el) => el?.classList?.add('hidden'),
        IS_MAC: false,
        isSurfaceOpen: (el) => !!el && !el.classList.contains('hidden'),
        openModal: (el) => el?.classList?.remove('hidden'),
        state: { tabs: new Map(), hosts: [], activeTabId: null },
        toast() {},
        topModal: () => null,
      },
      'src/modules/core/glide.js': glideMod,
      'src/modules/commands.js': {
        CATEGORY_LABEL: { session: '会话' },
        executeCommand: async () => true,
        listCommands: () => [
          { id: 'cmd.ok', label: '可用命令', keywords: [], category: 'session', enabled: true },
          { id: 'cmd.no', label: '禁用命令', keywords: [], category: 'session', enabled: false, reason: '未连接' },
        ],
        PALETTE_MODAL_ID: 'modal-palette',
      },
      'src/modules/keymap.js': { accelOf: () => '' },
      'src/modules/terminal.js': { activateTab() {}, connectHost: async () => {}, quickConnect: async () => {} },
      'src/shared/palette-match.js': { quickTargetOf: () => null, rankItems: (_q, items) => items },
      'src/shared/scroll-fade.js': { observeScrollFade() {}, syncScrollFade() {} },
    },
    globals,
  });

  paletteMod.bindPalette();
  paletteMod.openPalette('');

  const rows = [...list.querySelectorAll('.pal-row')];
  assert.equal(rows.length, 2);
  rows[0].offsetParent = list; rows[0].offsetTop = 20; rows[0].offsetHeight = 30;
  rows[1].offsetParent = list; rows[1].offsetTop = 52; rows[1].offsetHeight = 30;

  const layer = list.querySelector('.nb-glide-layer');
  assert.ok(layer);
  list.dispatchEvent({ type: 'pointerover', target: rows[0] });
  assert.equal(layer.style.getPropertyValue('--glide-o'), '1');
  assert.equal(layer.style.getPropertyValue('--glide-y'), '20px');

  // 悬停禁用命令项 -> 隐藏滑块
  list.dispatchEvent({ type: 'pointerover', target: rows[1] });
  assert.equal(layer.style.getPropertyValue('--glide-o'), '0', '禁用命令项悬停必须隐藏滑块');

  // 键盘切到禁用命令项（active 落在 aria-disabled="true"）-> sync() 同样隐藏滑块
  input.dispatchEvent({ type: 'keydown', key: 'ArrowDown', preventDefault() {}, stopPropagation() {} });
  assert.equal(rows[1].classList.contains('active'), true);
  assert.equal(layer.style.getPropertyValue('--glide-o'), '0', 'active 落在禁用命令项时滑块必须隐藏');
});
