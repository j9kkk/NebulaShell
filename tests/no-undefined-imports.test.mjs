// 静态守卫:src/modules/** 与 src/shared/** 的每个模块都不得引用「文件内未声明、
// 也不在合法浏览器全局白名单里」的自由标识符。
//
// 背景:Batch 3–4 的一轮轮拆分把大文件切成目录模块,漏写 import 时 esbuild 不会报错,
// 只有运行时走到那条分支才抛 ReferenceError(hosts/sidebar.js 拆分后调用
// refreshHosts 却没 import,全量 E2E T7「克隆主机」就这样超时)。本测试用轻量词法
// 扫描代替肉眼记忆:所有未声明引用都必须命中下面的全局白名单,否则失败并列出
// 文件/标识符/行号。新增真实浏览器全局时请往 GLOBALS 里补一行并说明来源。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findFreeIdentifiers } from './helpers/js-free-identifiers.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

// 合法全局:ECMAScript 内建 + WebView 浏览器 API。只列源码里确实可能用到的名字,
// 不做通配(白名单越宽,守卫越弱)。
const GLOBALS = new Set([
  // ECMAScript 内建
  'Array', 'ArrayBuffer', 'BigInt', 'BigInt64Array', 'BigUint64Array', 'Boolean',
  'DataView', 'Date', 'Error', 'EvalError', 'Float32Array', 'Float64Array', 'Function',
  'Int8Array', 'Int16Array', 'Int32Array', 'Intl', 'JSON', 'Map', 'Math', 'Number',
  'Object', 'Promise', 'Proxy', 'RangeError', 'ReferenceError', 'RegExp', 'Reflect',
  'Set', 'SharedArrayBuffer', 'String', 'Symbol', 'SyntaxError', 'TypeError',
  'Uint8Array', 'Uint8ClampedArray', 'Uint16Array', 'Uint32Array', 'URIError',
  'WeakMap', 'WeakSet', 'AggregateError', 'FinalizationRegistry', 'WeakRef',
  'decodeURI', 'decodeURIComponent', 'encodeURI', 'encodeURIComponent', 'escape',
  'unescape', 'eval', 'isFinite', 'isNaN', 'parseFloat', 'parseInt', 'globalThis',
  'arguments', 'console',
  // 定时器 / 调度
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame',
  'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback', 'queueMicrotask',
  // DOM / Web API
  'window', 'document', 'navigator', 'location', 'history', 'screen', 'localStorage',
  'sessionStorage', 'indexedDB', 'caches', 'frames', 'parent', 'top', 'self', 'name',
  'innerWidth', 'innerHeight', 'outerWidth', 'outerHeight', 'devicePixelRatio',
  'scrollX', 'scrollY', 'pageXOffset', 'pageYOffset', 'visualViewport',
  'addEventListener', 'removeEventListener', 'dispatchEvent', 'getComputedStyle',
  'matchMedia', 'MutationObserver', 'ResizeObserver', 'IntersectionObserver',
  'PerformanceObserver', 'Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent',
  'PointerEvent', 'WheelEvent', 'FocusEvent', 'InputEvent', 'DragEvent',
  'EventTarget', 'Node', 'Element', 'HTMLElement', 'HTMLInputElement',
  'HTMLTextAreaElement', 'HTMLSelectElement', 'HTMLButtonElement', 'HTMLCanvasElement',
  'DocumentFragment', 'Text', 'Comment', 'Range', 'Selection', 'Image', 'Audio',
  'AbortController', 'AbortSignal', 'Blob', 'File', 'FileReader', 'FormData',
  'Headers', 'Request', 'Response', 'URL', 'URLSearchParams', 'fetch',
  'TextEncoder', 'TextDecoder', 'ReadableStream', 'WritableStream', 'TransformStream',
  'CompressionStream', 'DecompressionStream', 'crypto', 'SubtleCrypto', 'atob', 'btoa',
  'performance', 'structuredClone', 'WebSocket', 'Worker', 'MessageChannel',
  'BroadcastChannel', 'CSS', 'DOMParser', 'XMLSerializer', 'ImageData', 'OffscreenCanvas',
  'createImageBitmap', 'alert', 'confirm', 'prompt', 'open', 'close', 'focus', 'blur',
  'scrollTo', 'scrollBy', 'print', 'getSelection', 'isSecureContext',
]);

function collectModules(relDir) {
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else if (entry.endsWith('.js') && !entry.endsWith('.test.js')) files.push(full);
    }
  };
  walk(join(ROOT, relDir));
  return files;
}

test('扫描器自检:漏 import 的自由引用被识别,且不把成员属性/对象键当引用', () => {
  const { refs } = findFreeIdentifiers(`
    import { setHostListRenderer } from './refresh.js';
    export function cloneThis() {
      setHostListRenderer(() => {});
      refreshHosts();
    }
  `);
  assert.deepEqual(refs.map((r) => r.name), ['refreshHosts']);
});

test('扫描器自检:声明/参数/解构/方法名/成员访问/标签均不产生假阳性', () => {
  const code = `
import def, { a, b as c } from './x.js';
import * as ns from './y.js';
export { local as renamed };
export { ext } from './z.js';
const local = a + c + def.k + ns.value;
const { p, q: r, s = local, t = [1, 2] } = window.__seed || {};
const [u, , v = p, ...restItems] = [1, 2, 3];
function outer(param, { optA, optB = param } = {}) {
  const inner = (x, { y } = {}) => x + y + optA + optB;
  try { return inner(param); } catch (err) { return err.message; }
}
const obj = {
  plain: 1,
  computed: a,
  method(z) { return z + 1; },
  get last() { return 1; },
  set last(val) { void val; },
  shorthandValue: c,
};
class Widget {
  constructor(el) { this.el = el; }
  render(ctx) { return ctx.draw(this.el); }
  static make() { return new Widget(document.body); }
}
const chain = window.document?.querySelector?.('#x')?.value;
const tpl = \`sum=\${a + c} name=\${def.name}\`;
outerLoop: for (const item of restItems) {
  if (item === 0) continue outerLoop;
}
Promise.resolve().then(() => local).catch((e2) => console.warn(e2.message));
`;
  const { refs } = findFreeIdentifiers(code);
  // 合法代码里所有「自由引用」都只能命中浏览器/内建全局;任何局部名漏声明都会出现在这里
  assert.deepEqual(refs.filter((r) => !GLOBALS.has(r.name)), []);
});

test('src/modules 与 src/shared 全部模块:未声明自由标识符清零(漏 import 守卫)', () => {
  const files = [...collectModules('src/modules'), ...collectModules('src/shared')];
  assert.ok(files.length > 100, `扫描文件数异常:${files.length}`);
  const offenders = [];
  for (const file of files) {
    const { refs } = findFreeIdentifiers(readFileSync(file, 'utf8'));
    const bad = refs.filter((r) => !GLOBALS.has(r.name));
    if (!bad.length) continue;
    const names = [...new Map(bad.map((r) => [r.name, r])).values()]
      .map((r) => `${r.name}@L${r.line}`)
      .join(', ');
    offenders.push(`${relative(ROOT, file)}: ${names}`);
  }
  assert.deepEqual(
    offenders,
    [],
    '发现未声明也未在白名单的自由标识符(多为拆分子模块后漏写 import,运行时会抛 ReferenceError):\n'
    + offenders.join('\n'),
  );
});
