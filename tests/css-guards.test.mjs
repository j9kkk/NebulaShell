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

function tempDir(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nebula-css-guards-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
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

test('source-bundle: readAllCss 递归展开嵌套 @import 并按原位顺序拼接', (t) => {
  const dir = tempDir(t, {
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

test('source-bundle: 循环 @import 必须报错(直接循环与间接循环)', (t) => {
  const direct = tempDir(t, { 'a.css': '@import "a.css";\n' });
  assert.throws(() => readAllCss(path.join(direct, 'a.css')), /循环 @import/);
  const indirect = tempDir(t, {
    'a.css': '@import "b.css";\n.a {}\n',
    'b.css': '@import "sub/c.css";\n.b {}\n',
    'sub/c.css': '@import url("../a.css");\n.c {}\n',
  });
  assert.throws(() => readAllCss(path.join(indirect, 'a.css')), /循环 @import/);
  assert.throws(() => expandCssImports(path.join(indirect, 'a.css')), /循环 @import/);
});

test('source-bundle: listFilesRecursive 递归子目录并按路径排序', (t) => {
  const dir = tempDir(t, {
    'root.js': '', 'sub/a.js': '', 'sub/deep/b.js': '', 'sub/c.css': '', 'z.md': '',
  });
  const js = listFilesRecursive(dir, (p) => p.endsWith('.js')).map((p) => path.relative(dir, p).split(path.sep).join('/'));
  assert.deepEqual(js, ['root.js', 'sub/a.js', 'sub/deep/b.js']);
});

test('lint-css-contract: 多文件 @import 跨文件 token 无 token-undefined 误报,平台覆盖层按文件名/锚点识别', (t) => {
  const dir = tempDir(t, {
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

test('lint-css-contract: 跨文件重复 :root 与未归档的平台选择器仍被拦截', (t) => {
  const dup = tempDir(t, {
    'a.css': ':root { --bg: #070a11; }\n',
    'b.css': ':root { --bg: #101722; }\n',
    'entry.css': '@import "./a.css";\n@import "./b.css";\n',
  });
  const r1 = runNode('scripts/lint-css-contract.mjs', ['--strict', path.join(dup, 'entry.css')]);
  assert.notEqual(r1.status, 0, '跨文件第二个 :root 必须失败');
  assert.match(r1.output, /\[single-root\]/);

  const stray = tempDir(t, {
    'components.css': 'body.platform-darwin .tb-z { padding-left: 0; }\n',
    'entry.css': '@import "./components.css";\n',
  });
  const r2 = runNode('scripts/lint-css-contract.mjs', ['--strict', path.join(stray, 'entry.css')]);
  assert.notEqual(r2.status, 0, '非平台文件里出现平台选择器必须失败');
  assert.match(r2.output, /\[platform-section\]/);
});

test('lint-css-contract: 菱形 @import 同一文件只检一次,不误报 single-root', (t) => {
  const dir = tempDir(t, {
    'tokens.css': ':root { --bg: #070a11; --text: #e6edf3; }\n',
    'a.css': '@import "./tokens.css";\n.a { color: var(--text); }\n',
    'b.css': '@import "./tokens.css";\n.b { background: var(--bg); }\n',
    'entry.css': '@import "./a.css";\n@import "./b.css";\n',
  });
  const r = runNode('scripts/lint-css-contract.mjs', ['--strict', path.join(dir, 'entry.css')]);
  assert.equal(r.status, 0, `菱形 @import 不应误报:\n${r.output}`);
  assert.match(r.output, /error 0 \/ warn 0/);
  assert.equal(r.output.includes('single-root'), false, '同一 tokens.css 被引两次不得与自身冲突');
});

test('lint-css-contract: 菱形 @import 下跨文件重复 :root 仍被拦截', (t) => {
  const dir = tempDir(t, {
    'tokens.css': ':root { --bg: #070a11; }\n',
    'dup.css': ':root { --bg: #101722; }\n',
    'a.css': '@import "./tokens.css";\n@import "./dup.css";\n',
    'b.css': '@import "./tokens.css";\n',
    'entry.css': '@import "./a.css";\n@import "./b.css";\n',
  });
  const r = runNode('scripts/lint-css-contract.mjs', ['--strict', path.join(dir, 'entry.css')]);
  assert.notEqual(r.status, 0, '两个不同文件的 :root 必须失败');
  assert.match(r.output, /\[single-root\]/);
});

// 从真实 src/style.css 抽出暗/亮两套 token 块,拆成两个文件供 token-contrast 体检
// (经 readAllCss 读取,兼容 Batch 3 把 src/style.css 拆成 @import 入口)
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

function realTokenBlocks() {
  const realCss = readAllCss(path.join(ROOT, 'src/style.css'));
  return {
    dark: extractBlock(realCss, /^:root, \[data-theme="nebula"\] \{/m),
    light: extractBlock(realCss, /^\[data-theme="light"\] \{/m),
  };
}

test('token-contrast: 通过 @import 展开读取拆分后的多文件主题 token', (t) => {
  const { dark, light } = realTokenBlocks();
  const dir = tempDir(t, {
    'styles/tokens-dark.css': `${dark}\n`,
    'styles/tokens-light.css': `${light}\n`,
    'styles/entry.css': '@import "./tokens-dark.css";\n@import "./tokens-light.css";\n',
  });
  const r = runNode('scripts/token-contrast.mjs', ['--entry', path.join(dir, 'styles/entry.css')]);
  assert.equal(r.status, 0, `多文件 token 体检应全部达标:\n${r.output}`);
  assert.match(r.output, /全部达标/);
});

test('token-contrast: 入口头部含 @import 字样的注释与块内旧 token 注释不影响解析', (t) => {
  const { dark, light } = realTokenBlocks();
  // 在 :root 块开头插入被注释掉的旧 token(若不清注释会覆盖有效值导致对比度不达标)
  const injectOld = (block) => block.replace('{', '{\n  /* --btn-danger-text: #000000; */\n');
  const dir = tempDir(t, {
    'styles/tokens-dark.css': `${injectOld(dark)}\n`,
    'styles/tokens-light.css': `${injectOld(light)}\n`,
    'styles/entry.css': '/* 主题 token:按 @import 聚合 */\n@import "./tokens-dark.css";\n@import "./tokens-light.css";\n',
  });
  const r = runNode('scripts/token-contrast.mjs', ['--entry', path.join(dir, 'styles/entry.css')]);
  assert.equal(r.status, 0, `含注释的入口应仍全部达标(不得跳过 :root 或用注释覆盖 token):\n${r.output}`);
  assert.match(r.output, /全部达标/);
});

test('token-contrast: linear-gradient 逐色标严格解析（拒绝非法色标并放行合法方向/rgb 色标）', (t) => {
  const { dark, light } = realTokenBlocks();
  const runWithBtnBg = (expr) => {
    const patchedLight = light.replace(/--btn-primary-bg\s*:[^;]+;/, `--btn-primary-bg: ${expr};`);
    const dir = tempDir(t, {
      'styles/tokens-dark.css': `${dark}\n`,
      'styles/tokens-light.css': `${patchedLight}\n`,
      'styles/entry.css': '@import "./tokens-dark.css";\n@import "./tokens-light.css";\n',
    });
    return runNode('scripts/token-contrast.mjs', ['--entry', path.join(dir, 'styles/entry.css')]);
  };

  for (const badExpr of [
    'linear-gradient(135deg, #0969da, #zzzzzz)',
    'linear-gradient(135deg, #0969da, #123456789)',
    'linear-gradient(135deg, #0969da, rgb(300, 0, 0))',
    'linear-gradient(135deg, #0969da, rgb(9, 105, 218)',
    'linear-gradient(bogus-dir, #0969da, #0550ae)',
    'linear-gradient(135deg, #0969da)',
    'linear-gradient(135deg, #0969da 25, #0550ae)',
  ]) {
    const r = runWithBtnBg(badExpr);
    assert.notEqual(r.status, 0, `非法渐变色标必须判失败: ${badExpr}\n${r.output}`);
    assert.match(r.output, /缺失或含非法色标/);
  }

  for (const okExpr of [
    'linear-gradient(to bottom right, rgb(9, 105, 218) 0%, #0550ae 100%)',
    'linear-gradient(135deg, #0969da 0, #0550ae 25% 12px)',
  ]) {
    const okRes = runWithBtnBg(okExpr);
    assert.equal(okRes.status, 0, `合法渐变表达式应通过: ${okExpr}\n${okRes.output}`);
    assert.match(okRes.output, /全部达标/);
  }
});
