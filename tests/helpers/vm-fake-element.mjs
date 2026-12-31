import { VOID_TAGS, decodeEntities, toCamel, toKebab, FakeStyle, FakeClassList, parseComplex, matchComplex, matchesSelector } from './vm-selectors.mjs';
import { attachDomInspect } from './dom-inspect.mjs';

const eventRegistry = new WeakMap();
function getListeners(target) {
  let map = eventRegistry.get(target);
  if (!map) {
    map = new Map();
    eventRegistry.set(target, map);
  }
  return map;
}

function addListener(target, type, fn, opts) {
  if (typeof fn !== 'function') return;
  const capture = typeof opts === 'boolean' ? opts : !!opts?.capture;
  const map = getListeners(target);
  const list = map.get(type) || [];
  if (list.some((item) => item.fn === fn && item.capture === capture)) return;
  list.push({ fn, capture });
  map.set(type, list);
}
function removeListener(target, type, fn, opts) {
  const capture = typeof opts === 'boolean' ? opts : !!opts?.capture;
  const map = getListeners(target);
  const list = map.get(type);
  if (!list) return;
  const idx = list.findIndex((item) => item.fn === fn && item.capture === capture);
  if (idx >= 0) list.splice(idx, 1);
}

function invokeListeners(node, ev, capture) {
  const map = getListeners(node);
  const list = (map.get(ev.type) || []).slice();
  for (const item of list) {
    if (ev._stopImmediate) break;
    if (item.capture !== capture) continue;
    ev.currentTarget = node;
    item.fn.call(node, ev);
  }
}

function dispatchOnElement(target, ev) {
  if (!ev || !ev.type) return true;
  if (ev.target === undefined || ev.target === null) ev.target = target;
  if (typeof ev.preventDefault !== 'function') {
    ev.preventDefault = () => { ev.defaultPrevented = true; };
  }
  const doc = target.ownerDocument || (target.nodeType === 9 ? target : null);
  const win = doc?.defaultView || null;
  // 构造传播路径（不依赖 target 是否连到 document）
  const chain = [];
  let n = target;
  while (n) {
    chain.push(n);
    n = n.parentElement || null;
  }
  const root = chain[chain.length - 1];
  if (doc && root !== doc) chain.push(doc);
  if (doc && root === doc) { /* already */ }
  if (win) chain.push(win);
  // capture: 从最外层到 target 的父级
  for (let i = chain.length - 1; i > 0 && !ev._stop; i -= 1) {
    invokeListeners(chain[i], ev, true);
  }
  if (!ev._stop) {
    // target：capture 与 bubble 监听都触发
    ev.currentTarget = target;
    invokeListeners(target, ev, true);
    if (!ev._stopImmediate) invokeListeners(target, ev, false);
  }
  if (!ev._stop) {
    // bubble
    for (let i = 1; i < chain.length && !ev._stop; i += 1) {
      invokeListeners(chain[i], ev, false);
    }
  }
  if (typeof target.onclick === 'function' && ev.type === 'click' && !ev.defaultPrevented) {
    target.onclick.call(target, ev);
  }
  return !ev.defaultPrevented;
}

class FakeElement {
  constructor(tag, doc) {
    this.tagName = String(tag || 'div').toUpperCase();
    this.nodeName = this.tagName;
    this.ownerDocument = doc;
    this.children = [];
    this.parentElement = null;
    this._text = '';
    this._html = '';
    this._attrs = new Map();
    this._classes = new Set();
    this._dataset = {};
    this.style = new FakeStyle();
    this.classList = new FakeClassList(this);
    this.listeners = getListeners(this);
    this._value = '';
    Object.defineProperty(this, 'value', {
      configurable: true,
      enumerable: true,
      get: () => this._value,
      set: (v) => {
        this._value = v == null ? '' : String(v);
        if (this.tagName === 'INPUT' || this.tagName === 'OPTION' || this.tagName === 'TEXTAREA') {
          this._attrs.set('value', this._value);
        }
      },
    });
    this._checked = false;
    this.name = '';
    Object.defineProperty(this, 'checked', {
      configurable: true,
      enumerable: true,
      get: () => this._checked,
      set: (v) => {
        this._checked = !!v;
        if (v && this.tagName === 'INPUT' && this.type === 'radio' && this.name && this.ownerDocument) {
          for (const other of this.ownerDocument.querySelectorAll(`input[name="${this.name}"]`)) {
            if (other !== this) other._checked = false;
          }
        }
      },
    });
    this.disabled = false;
    this.selected = false;
    this.type = '';
    this.title = '';
    this.tabIndex = 0;
    this.hidden = false;
    this.open = false;
    this.inert = false;
    this.offsetWidth = 0;
    this.offsetHeight = 0;
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this.scrollWidth = 0;
    this.clientWidth = 0;
    this.clientHeight = 0;
    this.files = [];
    this.options = [];
    this._rect = null;
    this._connectedOverride = undefined;
    this.onclick = null;
    const self = this;
    this.dataset = new Proxy(this._dataset, {
      set(obj, prop, value) {
        if (typeof prop === 'string') {
          obj[prop] = String(value);
          self._attrs.set(toKebab(prop), String(value));
        }
        return true;
      },
      deleteProperty(obj, prop) {
        if (typeof prop === 'string') {
          delete obj[prop];
          self._attrs.delete(toKebab(prop));
        }
        return true;
      },
      get(obj, prop) {
        if (prop === 'toJSON' || typeof prop === 'symbol') return obj[prop];
        return obj[prop];
      },
    });
  }
  get id() {
    return this._attrs.get('id') || '';
  }
  set id(value) {
    this.setAttribute('id', value);
  }
  get className() {
    return [...this._classes].join(' ');
  }
  set className(value) {
    this.classList._resetFromString(value);
    this._attrs.set('class', value == null ? '' : String(value));
  }
  get textContent() {
    if (this.children.length) {
      return this._text + this.children.map((child) => child.textContent).join('');
    }
    return this._text;
  }
  set textContent(value) {
    this._text = value == null ? '' : String(value);
    this._html = '';
    for (const child of this.children) child.parentElement = null;
    this.children = [];
  }
  get innerHTML() {
    return this._html;
  }
  set innerHTML(value) {
    const html = value == null ? '' : String(value);
    this._html = html;
    this._text = '';
    for (const child of this.children) child.parentElement = null;
    this.children = [];
    parseHtmlInto(this, html);
  }
  get isConnected() {
    if (this._connectedOverride !== undefined) return this._connectedOverride;
    let n = this;
    const doc = this.ownerDocument;
    while (n) {
      if (n === doc?.body || n === doc?.documentElement) return true;
      n = n.parentElement;
    }
    return false;
  }
  set isConnected(v) {
    this._connectedOverride = !!v;
  }
  setAttribute(name, value) {
    const key = String(name);
    const val = value == null ? '' : String(value);
    this._attrs.set(key, val);
    if (key === 'class') this.classList._resetFromString(val);
    else if (key === 'id') { this.ownerDocument?._registerId(this, val); }
    else if (key === 'value') this.value = val;
    else if (key === 'type') this.type = val;
    else if (key === 'name') this.name = val;
    else if (key === 'title') this.title = val;
    else if (key === 'disabled') this.disabled = true;
    else if (key === 'checked') this.checked = true;
    else if (key === 'selected') this.selected = true;
    else if (key === 'open') this.open = true;
    else if (key.startsWith('data-')) this._dataset[toCamel(key)] = val;
  }
  getAttribute(name) {
    const key = String(name);
    if (key.startsWith('data-') && !this._attrs.has(key)) {
      const camel = toCamel(key);
      return camel in this._dataset ? this._dataset[camel] : null;
    }
    return this._attrs.has(key) ? this._attrs.get(key) : null;
  }
  hasAttribute(name) {
    const key = String(name);
    if (key.startsWith('data-')) {
      return this._attrs.has(key) || toCamel(key) in this._dataset;
    }
    return this._attrs.has(key);
  }
  removeAttribute(name) {
    const key = String(name);
    this._attrs.delete(key);
    if (key === 'id') this.ownerDocument?._unregisterId(this, key);
    if (key === 'disabled') this.disabled = false;
    if (key === 'checked') this.checked = false;
    if (key === 'selected') this.selected = false;
    if (key.startsWith('data-')) delete this._dataset[toCamel(key)];
  }
  toggleAttribute(name, force) {
    const on = force === undefined ? !this.hasAttribute(name) : !!force;
    if (on) this.setAttribute(name, '');
    else this.removeAttribute(name);
    return on;
  }
  appendChild(child) {
    if (!child) return child;
    if (child.parentElement) child.remove();
    child.parentElement = this;
    child.ownerDocument = child.ownerDocument || this.ownerDocument;
    this.children.push(child);
    return child;
  }
  append(...nodes) {
    for (const node of nodes) {
      if (typeof node === 'string') {
        const t = this.ownerDocument?.createTextNode(node) || { textContent: node };
        this.appendChild(t);
      } else if (node) {
        this.appendChild(node);
      }
    }
  }
  get nextElementSibling() {
    if (!this.parentElement) return null;
    const siblings = this.parentElement.children;
    const idx = siblings.indexOf(this);
    if (idx < 0) return null;
    for (let i = idx + 1; i < siblings.length; i += 1) {
      if (!siblings[i].tagName?.startsWith('#')) return siblings[i];
    }
    return null;
  }
  insertBefore(child, ref) {
    if (!ref) return this.appendChild(child);
    if (child === ref) return child;
    if (child.parentElement) child.remove();
    const idx = this.children.indexOf(ref);
    if (idx < 0) return this.appendChild(child);
    child.parentElement = this;
    this.children.splice(idx, 0, child);
    return child;
  }
  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      child.parentElement = null;
    }
    return child;
  }
  remove() {
    if (this.parentElement) this.parentElement.removeChild(this);
    if (this.id) this.ownerDocument?._unregisterId(this, this.id);
  }
  contains(node) {
    let n = node;
    while (n) {
      if (n === this) return true;
      n = n.parentElement || null;
    }
    return false;
  }
  matches(selector) {
    return matchesSelector(this, selector);
  }
  closest(selector) {
    let n = this;
    while (n && n.tagName && !n.tagName.startsWith('#')) {
      if (matchesSelector(n, selector)) return n;
      n = n.parentElement;
    }
    return null;
  }
  querySelector(selector) {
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
    walk(this);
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
  click() {
    const MouseEv = this.ownerDocument?.defaultView?.MouseEvent;
    const ev = new MouseEv('click', { bubbles: true, cancelable: true });
    this.dispatchEvent(ev);
    return true;
  }
  focus() {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
  blur() {
    if (this.ownerDocument && this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body;
  }
  select() {}
  setSelectionRange() {}
  scrollIntoView() {}
  setPointerCapture() {}
  releasePointerCapture() {}
  hasPointerCapture() { return false; }
  getBoundingClientRect() {
    return this._rect || { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
  }
  getClientRects() {
    return this.isConnected ? [this.getBoundingClientRect()] : [];
  }
  cloneNode() {
    const copy = new FakeElement(this.tagName, this.ownerDocument);
    copy.className = this.className;
    copy._text = this._text;
    return copy;
  }
}

function parseAttributes(attrText) {
  const attrs = [];
  let i = 0;
  while (i < attrText.length) {
    while (i < attrText.length && /\s/.test(attrText[i])) i += 1;
    if (i >= attrText.length) break;
    const start = i;
    while (i < attrText.length && !/[\s=/]/.test(attrText[i])) i += 1;
    const name = attrText.slice(start, i);
    while (i < attrText.length && /\s/.test(attrText[i])) i += 1;
    let value = '';
    if (attrText[i] === '=') {
      i += 1;
      while (i < attrText.length && /\s/.test(attrText[i])) i += 1;
      const ch = attrText[i];
      if (ch === '"' || ch === "'") {
        const quote = ch;
        i += 1;
        const vStart = i;
        while (i < attrText.length && attrText[i] !== quote) i += 1;
        value = attrText.slice(vStart, i);
        i += 1;
      } else {
        const vStart = i;
        while (i < attrText.length && !/\s/.test(attrText[i])) i += 1;
        value = attrText.slice(vStart, i);
      }
    }
    if (name) attrs.push([name, value]);
  }
  return attrs;
}

function parseHtmlInto(root, html) {
  const doc = root.ownerDocument || root;
  const stack = [root];
  let i = 0;
  const len = html.length;
  const pushText = (raw) => {
    if (!raw) return;
    const text = decodeEntities(raw);
    if (!text) return;
    const current = stack[stack.length - 1];
    if (!text.trim()) return; // 结构缩进空白忽略，避免污染 textContent
    if (current === root && !root.tagName.startsWith('#')) {
      current._text += text;
    } else {
      current._text += text;
    }
  };
  while (i < len) {
    const lt = html.indexOf('<', i);
    if (lt < 0) {
      pushText(html.slice(i));
      break;
    }
    if (lt > i) pushText(html.slice(i, lt));
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end < 0 ? len : end + 3;
      continue;
    }
    if (html[lt + 1] === '/') {
      const gt = html.indexOf('>', lt + 2);
      if (gt < 0) break;
      const tag = html.slice(lt + 2, gt).trim().split(/\s+/)[0].toLowerCase();
      for (let k = stack.length - 1; k > 0; k -= 1) {
        if (stack[k].tagName.toLowerCase() === tag) {
          stack.length = k;
          break;
        }
      }
      i = gt + 1;
      continue;
    }
    // 开标签：扫描到 >（跳过引号内 >）
    let j = lt + 1;
    let quote = '';
    while (j < len) {
      const ch = html[j];
      if (quote) {
        if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
      j += 1;
    }
    if (j >= len) {
      pushText(html.slice(lt));
      break;
    }
    const rawTag = html.slice(lt + 1, j).trim();
    const selfClosing = rawTag.endsWith('/');
    const tagPart = selfClosing ? rawTag.slice(0, -1).trim() : rawTag;
    const m = /^([a-zA-Z][\w-]*)/.exec(tagPart);
    if (!m) {
      i = j + 1;
      continue;
    }
    const tag = m[1].toLowerCase();
    const attrText = tagPart.slice(m[0].length);
    const el = doc.createElement(tag);
    for (const [name, value] of parseAttributes(attrText)) el.setAttribute(name, value);
    stack[stack.length - 1].appendChild(el);
    const voidTag = VOID_TAGS.has(tag) || selfClosing;
    if (!voidTag) stack.push(el);
    i = j + 1;
  }
}


attachDomInspect(FakeElement);

export { FakeElement, getListeners, addListener, removeListener, invokeListeners, dispatchOnElement, parseHtmlInto };
