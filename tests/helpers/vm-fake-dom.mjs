import { parseComplex, matchCompound, matchComplex } from './vm-selectors.mjs';
import { FakeElement, getListeners, addListener, removeListener, dispatchOnElement } from './vm-fake-element.mjs';
import { attachDomInspect } from './dom-inspect.mjs';

export class FakeEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.bubbles = init.bubbles ?? false;
    this.cancelable = init.cancelable ?? false;
    this.defaultPrevented = false;
    this.target = init.target ?? null;
    this.currentTarget = null;
    this.detail = init.detail ?? null;
    this._stop = false;
    this._stopImmediate = false;
    Object.assign(this, init);
  }
  preventDefault() {
    this.defaultPrevented = true;
  }
  stopPropagation() {
    this._stop = true;
  }
  stopImmediatePropagation() {
    this._stop = true;
    this._stopImmediate = true;
  }
}
export class FakeCustomEvent extends FakeEvent {
  constructor(type, init = {}) {
    super(type, init);
    this.detail = init.detail ?? null;
  }
}
export class FakeKeyboardEvent extends FakeEvent {
  constructor(type, init = {}) {
    super(type, init);
    this.key = init.key ?? '';
    this.code = init.code ?? '';
    this.ctrlKey = !!init.ctrlKey;
    this.metaKey = !!init.metaKey;
    this.shiftKey = !!init.shiftKey;
    this.altKey = !!init.altKey;
    this.isComposing = !!init.isComposing;
    this.keyCode = init.keyCode ?? 0;
  }
}
export class FakeMouseEvent extends FakeEvent {
  constructor(type, init = {}) {
    super(type, init);
    this.clientX = init.clientX ?? 0;
    this.clientY = init.clientY ?? 0;
    this.button = init.button ?? 0;
    this.relatedTarget = init.relatedTarget ?? null;
  }
}

class FakeWindow {
  constructor(doc, width, height) {
    this.document = doc;
    this.innerWidth = width;
    this.innerHeight = height;
    this.devicePixelRatio = 1;
    this.nebula = null;
    this.__TAURI__ = null;
    this.__NB_E2E__ = false;
    this.Event = FakeEvent;
    this.CustomEvent = FakeCustomEvent;
    this.KeyboardEvent = FakeKeyboardEvent;
    this.MouseEvent = FakeMouseEvent;
    this.Element = FakeElement;
    const map = getListeners(this);
    this._listeners = map;
    this.addEventListener = (type, fn, opts) => addListener(this, type, fn, opts);
    this.removeEventListener = (type, fn, opts) => removeListener(this, type, fn, opts);
    this.dispatchEvent = (ev) => {
      if (!ev.type) return true;
      if (ev.target === undefined || ev.target === null) ev.target = this;
      if (typeof ev.preventDefault !== 'function') ev.preventDefault = () => { ev.defaultPrevented = true; };
      const targetIsWindow = this;
      const captureList = (map.get(ev.type) || []).filter((item) => item.capture).slice();
      const bubbleList = (map.get(ev.type) || []).filter((item) => !item.capture).slice();
      for (const item of captureList) {
        if (ev._stopImmediate) break;
        ev.currentTarget = targetIsWindow;
        item.fn.call(this, ev);
      }
      if (!ev._stop) {
        for (const item of bubbleList) {
          if (ev._stopImmediate) break;
          ev.currentTarget = targetIsWindow;
          item.fn.call(this, ev);
        }
      }
      return !ev.defaultPrevented;
    };
  }
  focus() {}
  close() { return Promise.resolve(); }
}

class FakeDocument {
  constructor(width, height) {
    this.nodeType = 9;
    this._ids = new Map();
    this._listeners = getListeners(this);
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.documentElement.appendChild(this.body);
    this.activeElement = this.body;
    this.defaultView = null;
    this.readyState = 'complete';
    this.execCommand = () => true;
    this.elementFromPoint = () => null;
  }
  _registerId(el, id) {
    if (id) this._ids.set(String(id), el);
  }
  _unregisterId(el, id) {
    if (id && this._ids.get(String(id)) === el) this._ids.delete(String(id));
  }
  createElement(tag) {
    return new FakeElement(tag, this);
  }
  createElementNS(_ns, tag) {
    return new FakeElement(tag, this);
  }
  createTextNode(text) {
    const el = new FakeElement('#text', this);
    el.nodeType = 3;
    el._text = String(text ?? '');
    return el;
  }
  getElementById(id) {
    return this._ids.get(String(id)) || null;
  }
  querySelector(selector) {
    const sel = String(selector || '').trim();
    // 纯 #id：按需建一个占位元素并登记，供生产代码的首次查询直接回填
    if (/^#[\w-]+$/.test(sel)) {
      const id = sel.slice(1);
      if (!this._ids.has(id)) {
        const el = this.createElement('div');
        el.setAttribute('id', id);
        this._registerId(el, id);
        // 与真实 HTML 一致：按 id 查到的节点在文档树里，querySelectorAll('.cls') 能看到它
        this.body.appendChild(el);
      }
      return this._ids.get(id);
    }
    return this.querySelectorAll(selector)[0] || null;
  }
  querySelectorAll(selector) {
    const groups = String(selector || '').split(',').map((s) => s.trim()).filter(Boolean).map(parseComplex);
    const out = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (!child.tagName.startsWith('#')) {
          if (groups.some((g) => matchComplex(child, g))) out.push(child);
          walk(child);
        }
      }
    };
    walk(this.documentElement);
    // 非连接但已登记的 #id 元素，在简单单 compound 选择器里也可见
    for (const el of this._ids.values()) {
      if (out.includes(el)) continue;
      if (el.parentElement) continue;
      if (groups.some((g) => g.length === 1 && matchCompound(el, g[0].parsed))) out.push(el);
    }
    return out;
  }
  addEventListener(type, fn, opts) {
    addListener(this, type, fn, opts);
  }
  removeEventListener(type, fn, opts) {
    removeListener(this, type, fn, opts);
  }
  dispatchEvent(ev) {
    return dispatchOnElement(this, ev);
  }
}
attachDomInspect(FakeWindow, FakeDocument);

export function createFakeDom({ innerWidth = 1280, innerHeight = 800 } = {}) {
  const document = new FakeDocument(innerWidth, innerHeight);
  const window = new FakeWindow(document, innerWidth, innerHeight);
  document.defaultView = window;
  const getComputedStyle = (el) => ({
    overflowX: el?.style?.overflowX || 'visible',
    overflowY: el?.style?.overflowY || 'visible',
    minWidth: el?.style?.minWidth || '',
    maxWidth: el?.style?.maxWidth || '',
    display: el?.style?.display || 'block',
    getPropertyValue: (name) => (typeof el?.style?.getPropertyValue === 'function' ? el.style.getPropertyValue(name) : ''),
  });
  const timers = new Map();
  let timerSeq = 0;
  const rafQueue = [];
  const globals = {
    document,
    window,
    self: window,
    navigator: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)', clipboard: { writeText: async () => {} } },
    Element: FakeElement,
    HTMLElement: FakeElement,
    Event: FakeEvent,
    CustomEvent: FakeCustomEvent,
    KeyboardEvent: FakeKeyboardEvent,
    MouseEvent: FakeMouseEvent,
    getComputedStyle,
    CSS: { escape: (s) => String(s).replace(/[^a-zA-Z0-9_-]/g, (c) => `\\${c}`) },
    requestAnimationFrame: (fn) => {
      rafQueue.push(fn);
      return rafQueue.length;
    },
    cancelAnimationFrame: () => {},
    queueMicrotask: (fn) => queueMicrotask(fn),
    setTimeout: (fn, ms = 0, ...args) => {
      const id = ++timerSeq;
      const real = setTimeout(() => { timers.delete(id); fn(...args); }, ms);
      timers.set(id, { real, clear: clearTimeout });
      return id;
    },
    clearTimeout: (id) => {
      const t = timers.get(id);
      if (t) { t.clear(t.real); timers.delete(id); }
    },
    setInterval: (fn, ms = 0, ...args) => {
      const id = ++timerSeq;
      const real = setInterval(() => fn(...args), ms);
      timers.set(id, { real, clear: clearInterval });
      return id;
    },
    clearInterval: (id) => {
      const t = timers.get(id);
      if (t) { t.clear(t.real); timers.delete(id); }
    },
  };
  return { document, window, globals, getComputedStyle };
}

/* ------------------------------------------------------------------ */
/* VM 模块加载                                                          */
/* ------------------------------------------------------------------ */

