// 静态门禁基础设施的回归测试:
//   1) tests/helpers/source-bundle.mjs 的 @import 递归展开/循环检测/递归列文件
//   2) scripts/lint-css-contract.mjs 与 scripts/token-contrast.mjs 的多文件 @import 支持
// 用临时目录造夹具,验证「拆分 src/style.css 后门禁仍成立」。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readAllCss, expandCssImports, listFilesRecursive } from './helpers/source-bundle.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function tempDir(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nebula-css-guards-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return dir;
}

function runNode(script, args) {
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, script), ...args], {
      cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, output: out };
  } catch (err) {
    return { status: err.status ?? 1, output: `${err.stdout || ''}${err.stderr || ''}` };
  }
}

test('source-bundle: readAllCss 递归展开嵌套 @import 并按原位顺序拼接', () => {
  const dir = tempDir({
    'entry.css': '@import "base/tokens.css";\n.entry { color: var(--a); }\n@import url("./platform-darwin.css");\n.tail { color: var(--b); }\n',
    'base/tokens.css': '@import "./more.css";\n.tokens { --a: red; }\n',
    'base/more.css': '.more { --b: blue; }\n',
    'platform-darwin.css': 'body.platform-darwin .tb { padding-left: 0; }\n',
  });
  const css = readAllCss(path.join(dir, 'entry.css'));
  const order = ['.more {', '.tokens {', '.entry {', 'body.platform-darwin .tb', '.tail {']
    .map((needle) => css.indexOf(needle));
  assert.ok(order.every((i) => i >= 0), `展开结果缺少片段: ${JSON.stringify(order)}`);
  assert.deepEqual([...order].sort((a, b) => a - b), order, '嵌套 @import 必须原位按序展开');
  assert.equal(css.includes('@import'), false, '展开后不应残留本地 @import 声明');
  const units = expandCssImports(path.join(dir, 'entry.css'));
  assert.deepEqual(units.map((u) => path.basename(u.path)),
    ['entry.css', 'tokens.css', 'more.css', 'platform-darwin.css']);
});

test('source-bundle: 循环 @import 必须报错(直接循环与间接循环)', () => {
  const direct = tempDir({ 'a.css': '@import "a.css";\n' });
  assert.throws(() => readAllCss(path.join(direct, 'a.css')), /循环 @import/);
  const indirect = tempDir({
    'a.css': '@import "b.css";\n.a {}\n',
    'b.css': '@import "sub/c.css";\n.b {}\n',
    'sub/c.css': '@import url("../a.css");\n.c {}\n',
  });
  assert.throws(() => readAllCss(path.join(indirect, 'a.css')), /循环 @import/);
  assert.throws(() => expandCssImports(path.join(indirect, 'a.css')), /循环 @import/);
});

test('source-bundle: listFilesRecursive 递归子目录并按路径排序', () => {
  const dir = tempDir({
    'root.js': '', 'sub/a.js': '', 'sub/deep/b.js': '', 'sub/c.css': '', 'z.md': '',
  });
  const js = listFilesRecursive(dir, (p) => p.endsWith('.js')).map((p) => path.relative(dir, p).split(path.sep).join('/'));
  assert.deepEqual(js, ['root.js', 'sub/a.js', 'sub/deep/b.js']);
});

test('lint-css-contract: 多文件 @import 跨文件 token 无 token-undefined 误报,平台覆盖层按文件名/锚点识别', () => {
  const dir = tempDir({
    'tokens.css': ':root { --bg: #070a11; --text: #e6edf3; }\n',
    'components.css': '.foo { color: var(--text); background: var(--bg); }\n',
    'platform-darwin.css': 'body.platform-darwin .tb-x { padding-left: 0; }\n',
    'anchored.css': '/* ============ 平台覆盖层 ============ */\nbody.platform-nonmacos .tb-y { display: none; }\n',
    'entry.css': '@import "./tokens.css";\n@import "./components.css";\n@import "./platform-darwin.css";\n@import "./anchored.css";\n',
  });
  const r = runNode('scripts/lint-css-contract.mjs', ['--strict', path.join(dir, 'entry.css')]);
  assert.equal(r.status, 0, `多文件夹具应 0 error / 0 warn:\n${r.output}`);
  assert.match(r.output, /error 0 \/ warn 0/);
  assert.equal(r.output.includes('token-undefined'), false, '跨文件 token 不应误报 token-undefined');
  assert.equal(r.output.includes('platform-section'), false, '平台覆盖层识别异常');
});

test('lint-css-contract: 跨文件重复 :root 与未归档的平台选择器仍被拦截', () => {
  const dup = tempDir({
    'a.css': ':root { --bg: #070a11; }\n',
    'b.css': ':root { --bg: #101722; }\n',
    'entry.css': '@import "./a.css";\n@import "./b.css";\n',
  });
  const r1 = runNode('scripts/lint-css-contract.mjs', ['--strict', path.join(dup, 'entry.css')]);
  assert.notEqual(r1.status, 0, '跨文件第二个 :root 必须失败');
  assert.match(r1.output, /\[single-root\]/);

  const stray = tempDir({
    'components.css': 'body.platform-darwin .tb-z { padding-left: 0; }\n',
    'entry.css': '@import "./components.css";\n',
  });
  const r2 = runNode('scripts/lint-css-contract.mjs', ['--strict', path.join(stray, 'entry.css')]);
  assert.notEqual(r2.status, 0, '非平台文件里出现平台选择器必须失败');
  assert.match(r2.output, /\[platform-section\]/);
});

// 从真实 src/style.css 抽出暗/亮两套 token 块,拆成两个文件供 token-contrast 体检
function extractBlock(css, headerRe) {
  const m = headerRe.exec(css);
  assert.ok(m, `style.css 里找不到块头 ${headerRe}`);
  const open = css.indexOf('{', m.index);
  let depth = 0, end = -1;
  for (let i = open; i < css.length; i++) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}') { depth--; if (depth === 0) { end = i; break; } }
  }
  assert.ok(end > open, 'token 块未闭合');
  return css.slice(m.index, end + 1);
}

test('token-contrast: 通过 @import 展开读取拆分后的多文件主题 token', () => {
  const realCss = fs.readFileSync(path.join(ROOT, 'src/style.css'), 'utf8');
  const dark = extractBlock(realCss, /^:root, \[data-theme="nebula"\] \{/m);
  const light = extractBlock(realCss, /^\[data-theme="light"\] \{/m);
  const dir = tempDir({
    'styles/tokens-dark.css': `${dark}\n`,
    'styles/tokens-light.css': `${light}\n`,
    'styles/entry.css': '@import "./tokens-dark.css";\n@import "./tokens-light.css";\n',
  });
  const r = runNode('scripts/token-contrast.mjs', ['--entry', path.join(dir, 'styles/entry.css')]);
  assert.equal(r.status, 0, `多文件 token 体检应全部达标:\n${r.output}`);
  assert.match(r.output, /全部达标/);
});
