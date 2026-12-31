// AI 单测与性能用例共用的轻量模拟 DOM 节点与文档工厂。
// - 普通用例默认不记录写入计数(trackWrites = false);
// - 性能用例按需开启 trackWrites = true,记录 _textWrites / _htmlWrites;
// - 两种模式下的树操作、classList、属性、选择器查询与事件监听行为完全一致。

import { attachDomInspect, attachDomInspectInstance } from './dom-inspect.mjs';

export class MockElement {
  constructor({ trackWrites = false } = {}) {
    this._trackWrites = Boolean(trackWrites);
    this.value = '';
    this.children = [];
    this.dataset = {};
    this.disabled = false;
    this.parentNode = null;
    this.style = {};
    this.offsetWidth = 200;
    this.offsetHeight = 150;
    this._text = '';
    this._html = '';
    this.listeners = new Map();
    if (this._trackWrites) {
      this._textWrites = 0;
      this._htmlWrites = 0;
    }
    this._classes = new Set();
    this.classList = {
      add: (...items) => items.forEach((x) => this._classes.add(x)),
      remove: (...items) => items.forEach((x) => this._classes.delete(x)),
      contains: (x) => this._classes.has(x),
      toggle: (x, on) => {
        const add = on !== undefined ? Boolean(on) : !this._classes.has(x);
        if (add) this._classes.add(x); else this._classes.delete(x);
        return add;
      },
    };
  }

  get className() { return Array.from(this._classes).join(' '); }
  set className(value) {
    this._classes.clear();
    for (const c of String(value || '').split(/\s+/).filter(Boolean)) {
      this._classes.add(c);
    }
  }

  set textContent(value) {
    this._text = String(value);
    this._html = '';
    if (this._trackWrites) this._textWrites += 1;
  }
  get textContent() { return this._text; }

  set innerHTML(value) {
    this._html = String(value);
    this._text = this._html.replace(/<[^>]+>/g, '');
    if (this._trackWrites) this._htmlWrites += 1;
    this.children = [];
  }
  get innerHTML() { return this._html; }

  get parentElement() { return this.parentNode; }
  get firstChild() { return this.children[0] || null; }

  getBoundingClientRect() {
    return { top: 100, bottom: 120, left: 200, right: 300, width: 100, height: 20 };
  }

  get previousElementSibling() {
    const siblings = this.parentNode?.children;
    if (!siblings) return null;
    const i = siblings.indexOf(this);
    return i > 0 ? siblings[i - 1] : null;
  }

  get nextElementSibling() {
    const siblings = this.parentNode?.children;
    if (!siblings) return null;
    const i = siblings.indexOf(this);
    return i >= 0 && i < siblings.length - 1 ? siblings[i + 1] : null;
  }

  appendChild(child) {
    if (child) {
      if (child.parentNode) {
        const idx = child.parentNode.children.indexOf(child);
        if (idx >= 0) child.parentNode.children.splice(idx, 1);
      }
      child.parentNode = this;
      this.children.push(child);
    }
    return child;
  }

  append(...nodes) {
    for (const n of nodes) {
      if (typeof n === 'string') {
        const span = new MockElement({ trackWrites: this._trackWrites });
        span.textContent = n;
        this.appendChild(span);
      } else if (n) {
        this.appendChild(n);
      }
    }
  }

  replaceChildren(...nodes) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this.append(...nodes);
  }

  insertBefore(newNode, refNode) {
    if (!newNode) return newNode;
    if (newNode.parentNode) {
      const idx = newNode.parentNode.children.indexOf(newNode);
      if (idx >= 0) newNode.parentNode.children.splice(idx, 1);
    }
    newNode.parentNode = this;
    const refIdx = this.children.indexOf(refNode);
    if (refIdx >= 0) {
      this.children.splice(refIdx, 0, newNode);
    } else {
      this.children.push(newNode);
    }
    return newNode;
  }

  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  remove() {
    this.removed = true;
    if (this.parentNode) {
      this.parentNode.removeChild(this);
    }
  }

  addEventListener(type, fn) { this.listeners.set(type, fn); }

  setAttribute(k, v) {
    if (!this._attrs) this._attrs = new Map();
    this._attrs.set(k, String(v));
  }

  getAttribute(k) { return this._attrs?.get(k) || null; }
  removeAttribute(k) { this._attrs?.delete(k); }
  hasAttribute(k) { return !!this._attrs?.has(k); }

  matches(selector) {
    if (!selector) return false;
    // 支持 `.class[data-x="v"]` 这种复合选择器（折叠头统计步骤数与失败数要用）
    const compound = /^\.([\w-]+)(\[[^\]]+\])$/.exec(selector);
    if (compound) {
      if (!this.classList.contains(compound[1])) return false;
      return this.matches(compound[2]);
    }
    if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
    if (selector.startsWith('#')) return this.id === selector.slice(1);
    const m = selector.match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/);
    if (m) {
      const [, attr, val] = m;
      if (attr.startsWith('data-')) {
        const prop = attr.slice(5).replace(/-([a-z])/g, (_, g) => g.toUpperCase());
        const cur = this.dataset[prop];
        return val !== undefined ? cur === val : cur !== undefined;
      }
      const cur = this.getAttribute(attr);
      return val !== undefined ? cur === val : cur !== null;
    }
    return false;
  }

  querySelector(selector) {
    if (this.parts?.[selector]) return this.parts[selector];
    for (const ch of this.children) {
      if (ch.matches && ch.matches(selector)) return ch;
      const found = ch.querySelector?.(selector);
      if (found) return found;
    }
    return null;
  }

  querySelectorAll(selector) {
    const res = [];
    const walk = (node) => {
      for (const ch of node.children) {
        if (ch.matches && ch.matches(selector)) res.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return res;
  }

  closest(selector) {
    let cur = this;
    while (cur) {
      if (cur.matches && cur.matches(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  contains(node) {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  focus() {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
}
attachDomInspect(MockElement);

export function createMockDocument({ trackWrites = false, includeDocListener = false } = {}) {
  const opts = { trackWrites: Boolean(trackWrites) };
  const doc = attachDomInspectInstance({
    querySelector: null,
    querySelectorAll: null,
    createElement: null,
    createTextNode: null,
    activeElement: null,
  }, 'MockDocument');
  if (includeDocListener) {
    doc.addEventListener = () => {};
  }
  const elements = new Map();
  const $ = (selector) => {
    if (!elements.has(selector)) {
      const el = new MockElement(opts);
      el.ownerDocument = doc;
      if (selector.startsWith('#')) el.id = selector.slice(1);
      else if (selector.startsWith('.')) el.className = selector.slice(1);
      elements.set(selector, el);
    }
    return elements.get(selector);
  };
  doc.querySelector = $;
  doc.querySelectorAll = (sel) => {
    const el = $(sel);
    return el ? [el] : [];
  };
  doc.createElement = () => {
    const el = new MockElement(opts);
    el.ownerDocument = doc;
    return el;
  };
  doc.createTextNode = (text) => {
    const el = new MockElement(opts);
    el.ownerDocument = doc;
    el.textContent = text;
    return el;
  };
  return { doc, $, elements };
}
