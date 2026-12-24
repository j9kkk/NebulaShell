// Wave A0 共享动效原语单元测试：setFoldOpen / bindGlideHighlight / runExitTransition / syncSegmentedThumb + modal/popover/toast 集成。
// Run: node --experimental-vm-modules --test tests/motion-primitives.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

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
    ev.type ||= type;
    ev.target ||= this;
    for (const fn of [...(this.listeners.get(type) || [])]) fn(ev);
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
    popover: cache.get('../src/modules/popover.js').namespace,
    overlay: cache.get('../src/modules/overlay-manager.js').namespace,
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

  // 5) 兜底超时：动画永不 resolve 时由 260ms 安全超时收口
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
