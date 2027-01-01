// CM6 引擎装配单测:拆分后 buildState/baseExtensions 必须存在,且 loadDocument 的
// canRender 路径能真实建出状态、载入文档。浏览器环境(canRender=true)下曾经因为
// 这两个函数在拆分时丢失而导致编辑器启动直接 ReferenceError,故此处显式桩出
// Element/document 让 canRender 为真,走真实 loadDocument 分支。
import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.navigator ??= { userAgent: 'node' };

class FakeElement {}
globalThis.Element = FakeElement;
const body = new FakeElement();
body.style = {};
globalThis.document = {
  body,
  documentElement: { style: {} },
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener() {},
};
globalThis.window ??= globalThis;

const cm = await import('./remote-editor/cm-setup.js');
const { ed } = await import('./remote-editor/state.js');

test('cm-setup: canRender 环境可用 baseExtensions/buildState 建状态并 loadDocument', () => {
  assert.equal(cm.canRender, true, '桩环境应判定为可渲染');
  const extensions = cm.baseExtensions();
  assert.ok(Array.isArray(extensions) && extensions.length > 10, '基础扩展必须齐全');
  assert.ok(extensions.every((ext) => ext != null), '不能有 undefined 扩展(缺失引用会在此暴露)');
  const state = cm.buildState('hello\n');
  assert.equal(state.doc.toString(), 'hello\n');
  // 真实 loadDocument 路径:canRender === true 时走 buildState,不得抛 ReferenceError
  cm.loadDocument('world\n');
  assert.equal(cm.docText(), 'world\n');
});

test('cm-setup: 语言包按需懒加载、同语言命中缓存且快速切换/换文件不串台 (F-016)', async () => {
  const plain = await cm.loadLanguageExtension('plaintext');
  assert.deepEqual(plain, []);
  const unknown = await cm.loadLanguageExtension('nonexistent-lang');
  assert.deepEqual(unknown, []);

  // 并发加载同一语言共享同一 Promise 且缓存结果
  const [json1, json2] = await Promise.all([
    cm.loadLanguageExtension('json'),
    cm.loadLanguageExtension('json'),
  ]);
  assert.ok(json1 != null && !Array.isArray(json1), 'json 语言扩展应成功懒加载');
  assert.equal(json1, json2, '同一语言并发与重复加载应命中缓存');

  // legacy-mode 同样按需懒加载
  const docker = await cm.loadLanguageExtension('dockerfile');
  assert.ok(docker != null && !Array.isArray(docker), 'dockerfile legacy mode 应成功懒加载');

  // 快速切语言竞态：发起未缓存 yaml 后立刻切回 plaintext，慢加载结果不得覆盖
  ed.lang = 'yaml';
  cm.loadDocument('port: 8080\nenabled: true\n');
  const pendingYaml = cm.setLanguage('yaml');
  ed.lang = 'plaintext';
  const settledPlain = await cm.setLanguage('plaintext');
  assert.deepEqual(settledPlain, []);
  const lateYaml = await pendingYaml;
  assert.equal(lateYaml, null, '过期代次的 setLanguage 懒加载结果必须被丢弃');

  // loadDocument 同样递增代次：未缓存 python 在途时切新文档，旧语言加载不得污染新文档
  const pendingPy = cm.setLanguage('python');
  ed.lang = 'plaintext';
  cm.loadDocument('plain body\n');
  assert.equal(await pendingPy, null, 'loadDocument 必须作废前一份文档的在途语言加载');
  assert.equal(cm.docText(), 'plain body\n');
});
