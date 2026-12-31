// v0.18.1 第一批 UI 回归的静态契约:危险按钮全局白字 + 指纹弹窗列宽 + 分组条箭头壳。
// 运行: node --experimental-vm-modules --test tests/v0181-ui-followups.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { readAllCss } from './helpers/source-bundle.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFile(path.join(root, rel), 'utf8');

test('全局 .btn.danger 文字走 --btn-danger-text 且暗/亮两套 token 都是纯白', async () => {
  const css = await readAllCss(path.join(root, 'src/style.css'));
  const tokenDefs = [...css.matchAll(/--btn-danger-text\s*:\s*([^;]+);/g)].map((m) => m[1].trim().toLowerCase());
  assert.equal(tokenDefs.length >= 2, true, '暗色与亮色块都要定义 --btn-danger-text');
  assert.equal(tokenDefs.every((value) => value === '#ffffff' || value === '#fff'), true, `token 必须纯白: ${tokenDefs}`);
  const rule = [...css.matchAll(/\.btn\.danger\s*\{[^}]*\}/g)]
    .map((m) => m[0])
    .find((text) => text.includes('background: var(--danger)')) || '';
  assert.ok(rule, '找到 .btn.danger 实心红底规则');
  assert.match(rule, /background:\s*var\(--danger\)/, '危险按钮红底保持 --danger 不变');
  assert.match(rule, /color:\s*var\(--btn-danger-text\)/, '危险按钮文字取 --btn-danger-text');
  assert.doesNotMatch(rule, /--text-on-accent/, '不再随主题切回深墨字');
  assert.match(css, /\.btn\.ghost\.danger\s*\{[^}]*color:\s*var\(--danger\)/, 'ghost.danger 仍显式压回透明底红字');
  // token-contrast 门禁必须真实通过并打印白字校验项
  const out = execFileSync(process.execPath, ['scripts/token-contrast.mjs'], { cwd: root, encoding: 'utf8' });
  assert.match(out, /--btn-danger-text on --danger/);
  assert.match(out, /全部达标/);
});

test('指纹弹窗放宽卡片、表格外层可横滚、SHA256 列单行不换行', async () => {
  const css = await readAllCss(path.join(root, 'src/style.css'));
  const html = await read('src/index.html');
  const hosts = await read('src/modules/hosts/fingerprints.js');
  assert.match(css, /#modal-fp \.modal-card\s*\{[^}]*width:\s*min\(840px,\s*92vw\)/);
  assert.match(css, /\.fp-table-wrap\s*\{[^}]*overflow-x:\s*auto/);
  assert.match(css, /#fp-table th:nth-child\(2\),\s*#fp-table td:nth-child\(2\)\s*\{[^}]*white-space:\s*nowrap/);
  assert.match(html, /<div class="fp-table-wrap">\s*<table id="fp-table"/, '#fp-table 包在 .fp-table-wrap 内');
  assert.doesNotMatch(hosts, /style="[^"]*white-space:normal[^"]*"/, '指纹行内联样式不得再强制换行');
});

test('主机分组条外层含悬停浮现的圆形不透明左右箭头壳、悬停透明遮罩死区且箭头图标已注册', async () => {
  const html = await read('src/index.html');
  const css = await readAllCss(path.join(root, 'src/style.css'));
  assert.match(html, /<div class="host-group-strip-wrap">[\s\S]*id="host-group-prev"[\s\S]*id="host-group-strip"[\s\S]*id="host-group-next"[\s\S]*<\/div>/);
  assert.match(html, /id="host-group-prev"[^>]*class="host-group-arrow prev hidden"[^>]*type="button"/);
  assert.match(html, /id="host-group-next"[^>]*class="host-group-arrow next hidden"[^>]*type="button"/);
  assert.match(css, /\.host-group-strip\.is-over-right\s*\{[^}]*calc\(100% - 18px\)/, '静止态保持 18px 轻柔短渐隐');
  assert.match(css, /\.host-group-strip-wrap:is\(:hover,\s*:focus-within\)\s+\.host-group-strip\.is-over-left\s*\{[^}]*transparent 0,\s*transparent 26px/);
  assert.match(css, /\.host-group-strip-wrap:is\(:hover,\s*:focus-within\)\s+\.host-group-strip\.is-over-right\s*\{[^}]*transparent calc\(100% - 26px\)/);
  assert.match(css, /\.host-group-arrow\.prev svg\s*\{[^}]*rotate\(180deg\)/);
  const arrowRule = css.match(/\.host-group-arrow\s*\{[^}]*\}/)?.[0] || '';
  assert.match(arrowRule, /width:\s*24px/, '分组箭头宽 24px');
  assert.match(arrowRule, /height:\s*24px/, '分组箭头高 24px（正圆）');
  assert.match(arrowRule, /border-radius:\s*var\(--radius-pill\)/, '分组箭头正圆胶囊圆角');
  assert.match(arrowRule, /background:\s*var\(--bg2\)/, '分组箭头静息态不透明背景');
  assert.match(arrowRule, /opacity:\s*0/, '分组箭头默认隐藏');
  assert.match(arrowRule, /pointer-events:\s*none/, '隐藏态不拦截点击');
  assert.match(css, /\.host-group-strip-wrap:is\(:hover,\s*:focus-within\)\s+\.host-group-arrow:not\(\.hidden\)\s*\{[^}]*opacity:\s*1;[^}]*pointer-events:\s*auto;/, '悬停或聚焦分组条时浮现可点');
  const arrowHover = css.match(/\.host-group-arrow:hover\s*\{[^}]*\}/)?.[0] || '';
  assert.match(arrowHover, /background:\s*var\(--row-hover\)/, '分组箭头悬停态使用不透明 --row-hover');
  assert.doesNotMatch(arrowHover, /var\(--hover-bg\)/, '分组箭头悬停态不得使用半透明 --hover-bg');
});

test('窄主机侧栏紧凑模式优先展示主机名：地址先收缩省略并在 <=260px 隐去，<=205px 收紧协议角标与星标留白', async () => {
  const css = await readAllCss(path.join(root, 'src/style.css'));
  assert.match(css, /#host-list\.dense \.host-name\s*\{[^}]*min-width:\s*min\(100%,\s*96px\)/);
  assert.match(css, /#host-list\.dense \.host-sub\s*\{[^}]*flex:\s*0 1 auto;[^}]*min-width:\s*0;[^}]*max-width:\s*45%/);
  assert.match(css, /@container sidebar \(max-width:\s*260px\)\s*\{[\s\S]*?#host-list\.dense \.host-sub\s*\{\s*display:\s*none;/);
  assert.match(css, /@container sidebar \(max-width:\s*205px\)\s*\{[\s\S]*?#host-list\.dense \.host-name \.proto-badge\s*\{\s*display:\s*none;/);
  const ultraNarrow = css.match(/@container sidebar \(max-width:\s*205px\)\s*\{[\s\S]*?\n\}/)?.[0] || '';
  assert.doesNotMatch(ultraNarrow, /^\s*\.host-name \.proto-badge\s*\{/m, '常规双行模式不得在 <=205px 隐藏协议角标');
});
