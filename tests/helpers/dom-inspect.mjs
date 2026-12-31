// 防止手写 DOM 测试桩在 node:assert/strict 断言失败时触发 OOM：
// Node 的 AssertionError 在格式化 diff 时显式传 customInspect: false 且 depth: 1000，
// 仅靠 [util.inspect.custom] 拦不住它展开互引用图；因此同时将 DOM 树/事件/文档的
// 互引用字段下沉为原型不可枚举槽位（对齐真实浏览器 WebIDL 原型访问器语义），
// 使 util.inspect(..., { customInspect: false, showHidden: false }) 仅展示标量摘要，
// 把 548,164 行 / 22 GiB 的 Myers diff 爆炸降为 <1ms、百字节级可读 diff。
import { inspect } from 'node:util';

export const DOM_INSPECT_CUSTOM = inspect.custom;

const GRAPH_SLOT_KEYS = Object.freeze([
  'ownerDocument',
  'parentNode',
  'parentElement',
  'offsetParent',
  'children',
  'listeners',
  '_listeners',
  'observers',
  'mutationRecords',
  'body',
  'documentElement',
  'activeElement',
  'defaultView',
  '_ids',
  'elements',
  'classList',
  '_attrs',
  'attributes',
  'options',
  'files',
  '_rowsHost',
  '_parent',
  '_returnFocus',
  '_trigger',
  '_hoverItem',
  '_glide',
  '_menuItem',
  '_menuItems',
  '_submenuItems',
]);

const slotStore = new WeakMap();
function getSlotBag(target) {
  let bag = slotStore.get(target);
  if (!bag) {
    bag = Object.create(null);
    slotStore.set(target, bag);
  }
  return bag;
}

function hasDescriptorInChain(proto, key) {
  let cur = proto;
  while (cur && cur !== Object.prototype) {
    if (Object.prototype.hasOwnProperty.call(cur, key)) return true;
    cur = Object.getPrototypeOf(cur);
  }
  return false;
}

function readSafeString(fn) {
  try {
    const v = fn();
    return typeof v === 'string' ? v : '';
  } catch {
    return '';
  }
}

export function formatDomStub(node, fallbackLabel = '') {
  if (!node || typeof node !== 'object') return String(node);
  const ctor = fallbackLabel || node.constructor?.name || 'DomStub';
  const rawTag = readSafeString(() => node.tagName || node.nodeName).toLowerCase();
  const id = readSafeString(() => (
    node.id || node.attributes?.get?.('id') || node._attrs?.get?.('id') || node.attributes?.id || ''
  )).trim();
  const cls = readSafeString(() => {
    if (node._classes instanceof Set) return [...node._classes].slice(0, 3).join('.');
    if (node.classes instanceof Set) return [...node.classes].slice(0, 3).join('.');
    if (node.classList?.set instanceof Set) return [...node.classList.set].slice(0, 3).join('.');
    const raw = typeof node.className === 'string' ? node.className : '';
    return raw.trim().split(/\s+/).filter(Boolean).slice(0, 3).join('.');
  });
  if (!rawTag || rawTag === '#document' || node.nodeType === 9 || ('body' in node && !node.tagName)) {
    return `[${ctor}${id ? `#${id}` : ''}${cls ? `.${cls}` : ''}]`;
  }
  const text = readSafeString(() => {
    const raw = typeof node._text === 'string'
      ? node._text
      : (!(node.children?.length) && typeof node.textContent === 'string' ? node.textContent : '');
    const clean = raw.replace(/\s+/g, ' ').trim();
    if (!clean) return '';
    return ` "${clean.length > 24 ? `${clean.slice(0, 24)}…` : clean}"`;
  });
  return `<${rawTag}${id ? `#${id}` : ''}${cls ? `.${cls}` : ''}${text}>`;
}

export function attachDomInspect(...classes) {
  for (const Ctor of classes) {
    if (!Ctor?.prototype) continue;
    const proto = Ctor.prototype;
    if (!Object.prototype.hasOwnProperty.call(proto, DOM_INSPECT_CUSTOM)) {
      Object.defineProperty(proto, DOM_INSPECT_CUSTOM, {
        configurable: true,
        enumerable: false,
        value() { return formatDomStub(this); },
      });
    }
    for (const key of GRAPH_SLOT_KEYS) {
      if (hasDescriptorInChain(proto, key)) continue;
      Object.defineProperty(proto, key, {
        configurable: true,
        enumerable: false,
        get() { return getSlotBag(this)[key]; },
        set(val) { getSlotBag(this)[key] = val; },
      });
    }
  }
}

export function attachDomInspectInstance(obj, label = 'DocumentStub') {
  if (!obj || typeof obj !== 'object') return obj;
  if (!Object.prototype.hasOwnProperty.call(obj, DOM_INSPECT_CUSTOM)) {
    Object.defineProperty(obj, DOM_INSPECT_CUSTOM, {
      configurable: true,
      enumerable: false,
      value() { return formatDomStub(this, label); },
    });
  }
  for (const key of GRAPH_SLOT_KEYS) {
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (desc && !desc.configurable) continue;
    if (desc && (desc.get || desc.set)) continue;
    const initial = desc ? desc.value : undefined;
    const bag = getSlotBag(obj);
    if (desc) bag[key] = initial;
    Object.defineProperty(obj, key, {
      configurable: true,
      enumerable: false,
      get() { return bag[key]; },
      set(val) { bag[key] = val; },
    });
  }
  return obj;
}
