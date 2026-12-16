/* ------------------------------------------------------------------ */
/* 假 DOM：只覆盖被测模块用到的浏览器行为                                  */
/* ------------------------------------------------------------------ */

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

const decoders = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
function decodeEntities(text) {
  return String(text).replace(/&(amp|lt|gt|quot|apos|nbsp);/g, (_, k) => decoders[k]);
}

function toCamel(attr) {
  return attr.replace(/^data-/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase());
}
function toKebab(prop) {
  return 'data-' + prop.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
}

class FakeStyle {
  constructor() {
    this._props = new Map();
  }
  setProperty(name, value) {
    this._props.set(name, String(value));
  }
  getPropertyValue(name) {
    return this._props.has(name) ? this._props.get(name) : '';
  }
  removeProperty(name) {
    this._props.delete(name);
  }
}

class FakeClassList {
  constructor(el) {
    this._el = el;
  }
  _set() {
    return this._el._classes;
  }
  add(...items) {
    for (const item of items) for (const c of String(item).split(/\s+/)) if (c) this._set().add(c);
  }
  remove(...items) {
    for (const item of items) for (const c of String(item).split(/\s+/)) if (c) this._set().delete(c);
  }
  contains(item) {
    return this._set().has(String(item));
  }
  toggle(item, force) {
    const on = force === undefined ? !this.contains(item) : !!force;
    if (on) this.add(item);
    else this.remove(item);
    return on;
  }
  replace(a, b) {
    if (!this.contains(a)) return false;
    this.remove(a);
    this.add(b);
    return true;
  }
  get length() {
    return this._set().size;
  }
  toString() {
    return [...this._set()].join(' ');
  }
  _resetFromString(value) {
    this._set().clear();
    for (const c of String(value || '').split(/\s+/)) if (c) this._set().add(c);
  }
}

function parseCompound(compound) {
  const res = { tag: '', id: '', classes: [], attrs: [], pseudos: [] };
  let i = 0;
  const s = compound;
  const readIdent = () => {
    const start = i;
    while (i < s.length && /[\w-]/.test(s[i])) i += 1;
    return s.slice(start, i);
  };
  while (i < s.length) {
    const ch = s[i];
    if (ch === '*') {
      i += 1;
    } else if (ch === '#') {
      i += 1;
      res.id = readIdent();
    } else if (ch === '.') {
      i += 1;
      res.classes.push(readIdent());
    } else if (ch === '[') {
      const end = findClosing(s, i, '[', ']');
      const body = s.slice(i + 1, end).trim();
      i = end + 1;
      const m = /^([^\s=\]~^$*|]+)\s*(?:([~^$*|]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\]]*)))?$/.exec(body);
      if (m) {
        const attrValue = m[3] ?? m[4] ?? (m[5] ?? '').trim();
        res.attrs.push({ name: m[1], op: m[2] || '', value: attrValue.replace(/\\(.)/g, '$1') });
      }
    } else if (ch === ':') {
      i += 1;
      const name = readIdent();
      let arg = '';
      if (s[i] === '(') {
        const end = findClosing(s, i, '(', ')');
        arg = s.slice(i + 1, end);
        i = end + 1;
      }
      res.pseudos.push({ name, arg });
    } else if (/[a-zA-Z]/.test(ch)) {
      res.tag = readIdent();
    } else {
      i += 1;
    }
  }
  return res;
}

function findClosing(s, start, open, close) {
  let depth = 0;
  let quote = '';
  for (let i = start; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return s.length - 1;
}

function parseComplex(selector) {
  const s = String(selector || '').trim();
  if (!s) return [];
  const tokens = [];
  let i = 0;
  let combinator = '';
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i += 1;
    if (i >= s.length) break;
    if (s[i] === '>') {
      combinator = '>';
      i += 1;
      while (i < s.length && /\s/.test(s[i])) i += 1;
      continue;
    }
    const start = i;
    let depth = 0;
    let quote = '';
    while (i < s.length) {
      const ch = s[i];
      if (quote) {
        if (ch === quote) quote = '';
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        i += 1;
        continue;
      }
      if (ch === '[' || ch === '(') depth += 1;
      else if (ch === ']' || ch === ')') depth -= 1;
      if (depth === 0 && (/\s/.test(ch) || ch === '>')) break;
      i += 1;
    }
    const compound = s.slice(start, i);
    if (compound) tokens.push({ compound, combinator: tokens.length ? (combinator || ' ') : '' });
    combinator = '';
  }
  const parsed = tokens.map((t) => ({ ...t, parsed: parseCompound(t.compound) }));
  return parsed;
}

function matchCompound(el, c) {
  if (!el || !el.tagName || el.tagName.startsWith('#')) return false;
  if (c.tag && c.tag !== '*' && el.tagName.toLowerCase() !== c.tag.toLowerCase()) return false;
  if (c.id && el.id !== c.id) return false;
  for (const cls of c.classes) if (!el.classList.contains(cls)) return false;
  for (const attr of c.attrs) {
    const has = el.hasAttribute(attr.name);
    const val = has ? String(el.getAttribute(attr.name) ?? '') : null;
    if (!attr.op) {
      if (!has) return false;
      continue;
    }
    if (!has) return false;
    if (attr.op === '=' && val !== attr.value) return false;
    if (attr.op === '^=' && !val.startsWith(attr.value)) return false;
    if (attr.op === '$=' && !val.endsWith(attr.value)) return false;
    if (attr.op === '*=' && !val.includes(attr.value)) return false;
    if (attr.op === '~=' && !val.split(/\s+/).includes(attr.value)) return false;
  }
  for (const pseudo of c.pseudos) {
    if (pseudo.name === 'not') {
      if (matchCompound(el, parseCompound(pseudo.arg.trim()))) return false;
    } else if (pseudo.name === 'checked') {
      if (!el.checked) return false;
    } else if (pseudo.name === 'disabled') {
      if (!el.disabled) return false;
    } else if (pseudo.name === 'enabled') {
      if (el.disabled) return false;
    } else if (pseudo.name === 'focus') {
      if (el.ownerDocument?.activeElement !== el) return false;
    } else if (pseudo.name === 'empty') {
      if (el.children.length || String(el._text || '').trim()) return false;
    } else if (pseudo.name === 'first-child') {
      if (!el.parentElement || el.parentElement.children[0] !== el) return false;
    } else if (pseudo.name === 'last-child') {
      if (!el.parentElement || el.parentElement.children.at(-1) !== el) return false;
    }
  }
  return true;
}

function matchComplex(el, complex) {
  if (!complex.length) return false;
  const last = complex.length - 1;
  if (!matchCompound(el, complex[last].parsed)) return false;
  let node = el;
  for (let i = last - 1; i >= 0; i -= 1) {
    const comb = complex[i + 1].combinator || ' ';
    const want = complex[i].parsed;
    if (comb === '>') {
      node = node.parentElement;
      if (!node || !matchCompound(node, want)) return false;
    } else {
      let p = node.parentElement;
      while (p && !matchCompound(p, want)) p = p.parentElement;
      if (!p) return false;
      node = p;
    }
  }
  return true;
}

export function matchesSelector(el, selector) {
  return String(selector || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .some((group) => matchComplex(el, parseComplex(group)));
}


export { VOID_TAGS, decodeEntities, toCamel, toKebab, FakeStyle, FakeClassList, parseComplex, matchCompound, matchComplex };
