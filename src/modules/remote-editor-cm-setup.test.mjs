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
