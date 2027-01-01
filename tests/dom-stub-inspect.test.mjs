// 根治防回归：手写 DOM 测试桩必须提供 O(1) 单行 inspect，避免 assert.equal 失败时触发
// util.inspect(depth=1000) + Myers diff 内存爆炸（实测曾导致单次失败占用 22+ GiB）；
// 同时守卫 run-unit-tests.mjs 的默认堆上限与单测超时兜底。
import assert from 'node:assert/strict';
import test from 'node:test';
import { inspect } from 'node:util';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFakeDom } from './helpers/vm-fake-dom.mjs';
import { createMockDocument } from './helpers/ai-mock-dom.mjs';
import {
  DEFAULT_MAX_OLD_SPACE_MB,
  DEFAULT_TEST_TIMEOUT_MS,
  buildNodeTestEnv,
  buildRunnerTestArgs,
} from '../scripts/run-unit-tests.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function walkMjsFiles(relDirs) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if ((entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith('.mjs')) out.push(full);
    }
  };
  for (const rel of relDirs) walk(path.join(ROOT, rel));
  return out.sort();
}

test('DOM 桩在大型互引用树上触发 assert.equal 失败时毫秒级返回且不发生 diff 爆炸', () => {
  // 1) FakeDocument / FakeElement 互引用树（覆盖所有 vm-module-loader 用例）
  const { document } = createFakeDom();
  const menu = document.createElement('div');
  menu.id = 'ctx-menu';
  menu.className = 'ctx-menu open';
  document.body.appendChild(menu);
  for (let i = 0; i < 40; i += 1) {
    const row = document.createElement('button');
    row.className = 'ctx-item';
    row.textContent = `菜单项 ${i}`;
    row.addEventListener('click', () => menu);
    menu.appendChild(row);
  }
  const target = menu.children[10];
  assert.match(inspect(document.body), /^<body/);
  assert.match(inspect(target), /^<button\.ctx-item "菜单项 10">$/);
  assert.equal(inspect(document), '[FakeDocument]');

  const t0 = performance.now();
  let caught = null;
  try {
    assert.equal(document.activeElement, target, '焦点应切到目标行');
  } catch (err) {
    caught = err;
  }
  const elapsed = performance.now() - t0;
  assert.ok(caught, '断言必须抛出 AssertionError');
  assert.ok(elapsed < 200, `AssertionError 格式化耗时过长: ${elapsed.toFixed(1)}ms`);
  // Node 20 未折叠所有未变标量行时约 ~1100 chars，Node 22+ 折叠后 ~700 chars；
  // 真正防回归的是 O(1) 体积上限（< 2000）且 diff 不得展开兄弟/子节点。
  assert.ok(caught.message.length < 2000, `AssertionError 消息异常膨胀: ${caught.message.length} chars`);
  assert.ok(
    !caught.message.includes('菜单项 0') && !caught.message.includes('菜单项 39'),
    'AssertionError diff 不得展开互引用树中的其他 DOM 节点',
  );

  // 2) ai-mock-dom MockElement / MockDocument 互引用树
  const { doc, $ } = createMockDocument();
  const root = $('#ai-root');
  for (let i = 0; i < 30; i += 1) {
    const item = doc.createElement('div');
    item.className = 'ai-row';
    item.textContent = `row ${i}`;
    root.appendChild(item);
  }
  assert.equal(inspect(doc), '[MockDocument]');
  assert.equal(inspect(root), '[MockElement#ai-root]');
  let aiCaught = null;
  try {
    assert.equal(root, root.children[0], '节点应匹配');
  } catch (err) {
    aiCaught = err;
  }
  assert.ok(aiCaught && aiCaught.message.length < 1000);
});

test('静态守卫：仓库内所有含互引用图的 DOM 测试桩均已接入自定义 inspect', () => {
  const files = [
    ...walkMjsFiles(['tests', 'e2e']),
    ...walkMjsFiles(['src/modules', 'src/shared']).filter((f) => f.endsWith('.test.mjs')),
  ];
  const DOM_CLASS_RE = /\bclass\s+(Element|ElementStub|FakeElement|MockElement|DocumentAdapter|DocumentStub|FakeDocument)\b/;
  const GRAPH_LINK_RE = /\b(ownerDocument|parentNode|parentElement)\b/;
  const INSPECT_GUARD_RE = /\battachDomInspect\b|nodejs\.util\.inspect\.custom/;

  const offenders = [];
  for (const absPath of files) {
    const src = readFileSync(absPath, 'utf8');
    if (!DOM_CLASS_RE.test(src)) continue;
    if (!GRAPH_LINK_RE.test(src) || !/\bchildren\b/.test(src)) continue;
    if (!INSPECT_GUARD_RE.test(src)) {
      offenders.push(path.relative(ROOT, absPath));
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `以下手写 DOM 测试桩缺少自定义 inspect（断言失败时极易触发 node:assert Myers diff OOM）：\n${offenders.join('\n')}`,
  );
});

test('run-unit-tests.mjs 默认注入 V8 堆内存上限与单测超时兜底，并尊重显式覆盖', () => {
  const envDefault = buildNodeTestEnv({ PATH: '/usr/bin' }, []);
  assert.equal(envDefault.NODE_OPTIONS, `--max-old-space-size=${DEFAULT_MAX_OLD_SPACE_MB}`);

  const envAppend = buildNodeTestEnv({ NODE_OPTIONS: '--enable-source-maps' }, []);
  assert.equal(envAppend.NODE_OPTIONS, `--enable-source-maps --max-old-space-size=${DEFAULT_MAX_OLD_SPACE_MB}`);

  const envRespectEnv = buildNodeTestEnv({ NODE_OPTIONS: '--max-old-space-size=2048' }, []);
  assert.equal(envRespectEnv.NODE_OPTIONS, '--max-old-space-size=2048');

  const envRespectArg = buildNodeTestEnv({ PATH: '/usr/bin' }, ['--max-old-space-size=2048']);
  assert.equal(envRespectArg.NODE_OPTIONS, undefined);

  const argsDefault = buildRunnerTestArgs(['tests/dom-stub-inspect.test.mjs']);
  assert.deepEqual(argsDefault, [
    '--experimental-vm-modules',
    '--test',
    `--test-timeout=${DEFAULT_TEST_TIMEOUT_MS}`,
    'tests/dom-stub-inspect.test.mjs',
  ]);

  const argsRespectTimeout = buildRunnerTestArgs(['--test-timeout=15000', 'tests/dom-stub-inspect.test.mjs']);
  assert.deepEqual(argsRespectTimeout, [
    '--experimental-vm-modules',
    '--test',
    '--test-timeout=15000',
    'tests/dom-stub-inspect.test.mjs',
  ]);
});
