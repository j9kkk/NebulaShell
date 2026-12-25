// Phase 3 Layer D 静态架构守门测试:
// 验证 scripts/lint-css-contract.mjs 新增的四条动效与视觉契约规则：
//   1) press-scale-token       — :active 禁用裸 scale(0.xx)，须走 var(--press-scale*)
//   2) keyframes-single-source — 禁止跨包重名 @keyframes 及在 animations.css 外复刻通用原语/别名
//   3) hover-transition        — :hover 变色/变底/变框必须有基础态 transition 或 .nb-glide-host 纳管
//   4) overlay-elevation       — 浮层/菜单/Tooltip 禁止使用低海拔阴影 token
// 以及真实入口 src/style.css 在 --strict 下保持 0 error / 0 warn / 0 info。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const BASE_TOKENS = `:root {
  --bg: #070a11;
  --text: #e6edf3;
  --accent: #5b8cff;
  --hover-bg: rgba(91, 140, 255, 0.12);
  --border-hover: #4d5a73;
  --dur-1: 80ms;
  --dur-2: 140ms;
  --ease-out-expo: cubic-bezier(0.16, 1, 0.3, 1);
  --ease-in-out: cubic-bezier(0.65, 0, 0.35, 1);
  --press-scale: 0.97;
  --press-scale-sm: 0.94;
  --press-scale-card: 0.985;
  --z-base: 1;
  --z-popover: 300;
  --z-popover-sub: 310;
  --z-menu: 600;
  --z-menu-sub: 601;
  --z-tooltip: 700;
  --shadow-xs: 0 1px 3px rgba(0, 0, 0, 0.25);
  --shadow-sm: 0 2px 6px rgba(0, 0, 0, 0.25);
  --floating-shadow: var(--shadow-sm);
  --shadow-pop: 0 10px 30px rgba(0, 0, 0, 0.52);
  --shadow-panel: 0 20px 56px rgba(0, 0, 0, 0.52);
  --menu-shadow: var(--shadow-pop);
  --shadow-popover: var(--shadow-pop);
  --shadow-overlay: var(--menu-shadow);
}
`;

function tempDir(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nebula-css-lint-design-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return dir;
}

function runLint(args) {
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'scripts/lint-css-contract.mjs'), ...args], {
      cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, output: out };
  } catch (err) {
    return { status: err.status ?? 1, output: `${err.stdout || ''}${err.stderr || ''}` };
  }
}

/* ---------------- 1. press-scale-token ---------------- */

test('press-scale-token: 拦截 :active 裸数字 scale(0.xx)，放行 var(--press-scale*) / scale(1) / none', (t) => {
  const bad = tempDir(t, {
    'tokens.css': BASE_TOKENS,
    'bad.css': `
.chip:active { transform: scale(0.97); }
.mini:active:not(:disabled) { transform: translateY(-50%) scale(.94); }
.card:active { transform: scale(0.985, 0.985); }
`,
    'entry.css': '@import "./tokens.css";\n@import "./bad.css";\n',
  });
  const rBad = runLint(['--strict', '--all', path.join(bad, 'entry.css')]);
  assert.notEqual(rBad.status, 0, '裸数字 :active scale(0.xx) 必须失败');
  assert.match(rBad.output, /\[press-scale-token\]/);
  assert.match(rBad.output, /press-scale-token\s+3/);

  const ok = tempDir(t, {
    'tokens.css': BASE_TOKENS,
    'ok.css': `
.chip:active:not(:disabled) { transform: scale(var(--press-scale)); }
.mini:active { transform: translateY(-50%) scale(var(--press-scale-sm)); }
.card:active { transform: translateY(0) scale(var(--press-scale-card)); }
.reset:active { transform: scale(1); }
.flat:active { transform: none; }
.active { transform: scale(0.95); }
/* css-contract:allow press-scale-token — 特殊演示豁免 */
.exempt:active { transform: scale(0.96); }
`,
    'entry.css': '@import "./tokens.css";\n@import "./ok.css";\n',
  });
  const rOk = runLint(['--strict', path.join(ok, 'entry.css')]);
  assert.equal(rOk.status, 0, `合规 press-scale 夹具应 0/0/0:\n${rOk.output}`);
  assert.match(rOk.output, /error 0 \/ warn 0 \/ info 0/);
});

/* ---------------- 2. keyframes-single-source ---------------- */

test('keyframes-single-source: 拦截跨文件重名 @keyframes 与 animations.css 外复刻通用原语/别名', (t) => {
  const dup = tempDir(t, {
    'tokens.css': BASE_TOKENS,
    'animations.css': '@keyframes nb-spin { to { transform: rotate(360deg); } }\n',
    'a.css': '@keyframes custom-glow { from { opacity: 0; } to { opacity: 1; } }\n',
    'b.css': '@keyframes custom-glow { from { opacity: 0.2; } to { opacity: 1; } }\n',
    'entry.css': '@import "./tokens.css";\n@import "./animations.css";\n@import "./a.css";\n@import "./b.css";\n',
  });
  const rDup = runLint(['--strict', path.join(dup, 'entry.css')]);
  assert.notEqual(rDup.status, 0, '跨文件重名 @keyframes 必须失败');
  assert.match(rDup.output, /\[keyframes-single-source\]/);
  assert.match(rDup.output, /重复定义 @keyframes custom-glow/);

  const aliases = tempDir(t, {
    'tokens.css': BASE_TOKENS,
    'animations.css': '@keyframes nb-spin { to { transform: rotate(360deg); } }\n@keyframes nb-pulse { 50% { opacity: 0.35; } }\n',
    'rogue.css': `
@keyframes about-spin { to { transform: rotate(360deg); } }
@keyframes ai-spin { to { transform: rotate(360deg); } }
@keyframes fp-pulse { 50% { opacity: 0.3; } }
@keyframes ai-step-pulse { 50% { opacity: 0.4; } }
@keyframes ai-anchor-in { from { opacity: 0; } to { opacity: 1; } }
@keyframes ai-batch-in { from { opacity: 0; } to { opacity: 1; } }
@keyframes rail-pop-in { from { opacity: 0; } to { opacity: 1; } }
@keyframes pulse { 50% { opacity: 0.3; } }
`,
    'entry.css': '@import "./tokens.css";\n@import "./animations.css";\n@import "./rogue.css";\n',
  });
  const rAliases = runLint(['--strict', '--all', path.join(aliases, 'entry.css')]);
  assert.notEqual(rAliases.status, 0, '在 animations.css 外复刻通用关键帧别名必须失败');
  assert.match(rAliases.output, /keyframes-single-source\s+8/);

  const ok = tempDir(t, {
    'tokens.css': BASE_TOKENS,
    'animations.css': `
@keyframes nb-spin { to { transform: rotate(360deg); } }
@keyframes nb-pulse { 50% { opacity: 0.35; } }
@keyframes fade-up { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }
@keyframes pop-in { from { opacity: 0; } to { opacity: 1; } }
`,
    'feature.css': `
@keyframes rdp-radar { from { opacity: 1; } to { opacity: 0; } }
/* css-contract:allow keyframes-single-source — 特例豁免测试 */
@keyframes custom-spin { to { transform: rotate(360deg); } }
`,
    'entry.css': '@import "./tokens.css";\n@import "./animations.css";\n@import "./feature.css";\n',
  });
  const rOk = runLint(['--strict', path.join(ok, 'entry.css')]);
  assert.equal(rOk.status, 0, `合规 keyframes 夹具应 0/0/0:\n${rOk.output}`);
  assert.match(rOk.output, /error 0 \/ warn 0 \/ info 0/);
});

/* ---------------- 3. hover-transition ---------------- */

test('hover-transition: 拦截缺少基础态 transition 的硬切 :hover（含 hover-only 与未过渡 :not(.nb-glide-host) 兜底）', (t) => {
  const bad = tempDir(t, {
    'tokens.css': BASE_TOKENS,
    'bad.css': `
.hard-cut:hover { background: var(--hover-bg); }
.hard-color:hover { color: var(--accent); }
.hard-border:hover { border-color: var(--border-hover); }
.hover-only:hover {
  background-color: var(--hover-bg);
  transition: background-color var(--dur-1) var(--ease-out-expo);
}
.none-trans { transition: none; }
.none-trans:hover { background: var(--hover-bg); }
.pseudo-base { transition: background var(--dur-2) var(--ease-in-out); }
.pseudo-base:hover::after { background: var(--hover-bg); }
.glide-fallback-list.nb-glide-host .fallback-item { position: relative; z-index: var(--z-base); }
.glide-fallback-list:not(.nb-glide-host) .fallback-item:hover { background: var(--hover-bg); }
`,
    'entry.css': '@import "./tokens.css";\n@import "./bad.css";\n',
  });
  const rBad = runLint(['--strict', '--all', path.join(bad, 'entry.css')]);
  assert.notEqual(rBad.status, 0, '硬切 :hover 必须失败');
  assert.match(rBad.output, /\[hover-transition\]/);
  assert.match(rBad.output, /hover-transition\s+7/);

  const ok = tempDir(t, {
    'tokens.css': BASE_TOKENS,
    'ok.css': `
.smooth { transition: background var(--dur-2) var(--ease-in-out), color var(--dur-2) var(--ease-in-out), border-color var(--dur-2) var(--ease-in-out); }
.smooth:hover { background: var(--hover-bg); color: var(--text); border-color: var(--border-hover); }
.btn:hover { background: var(--hover-bg); }
input:hover { border-color: var(--border-hover); }
.nb-icon-act:hover { color: var(--text); }
.nb-row-interactive:hover { background: var(--hover-bg); }
.menu.nb-glide-host .menu-item { position: relative; z-index: var(--z-base); }
.menu.nb-glide-host .menu-item:hover { background: transparent; color: var(--text); }
.menu-item-fb { transition: background var(--dur-2) var(--ease-in-out); }
.menu:not(.nb-glide-host) .menu-item-fb:hover { background: var(--hover-bg); }
.tip::after { transition: background var(--dur-2) var(--ease-in-out); }
.tip:hover::after { background: var(--hover-bg); }
.scroll::-webkit-scrollbar-thumb:hover { background: var(--border-hover); }
.locked-item.locked:hover { background: var(--bg); }
.disabled-btn:disabled:hover { color: var(--text); }
/* css-contract:allow hover-transition — 显式豁免测试 */
.explicit-exempt:hover { background: var(--hover-bg); }
`,
    'entry.css': '@import "./tokens.css";\n@import "./ok.css";\n',
  });
  const rOk = runLint(['--strict', path.join(ok, 'entry.css')]);
  assert.equal(rOk.status, 0, `合规 hover-transition 夹具应 0/0/0:\n${rOk.output}`);
  assert.match(rOk.output, /error 0 \/ warn 0 \/ info 0/);
});

/* ---------------- 4. overlay-elevation ---------------- */

test('overlay-elevation: 拦截浮层/菜单/Tooltip 使用低海拔阴影，放行高海拔阴影与普通控件', (t) => {
  const bad = tempDir(t, {
    'tokens.css': BASE_TOKENS,
    'bad.css': `
.pop-xs { z-index: var(--z-popover); box-shadow: var(--shadow-xs); }
.pop-sub-sm { z-index: var(--z-popover-sub); box-shadow: var(--shadow-sm); }
.menu-float { z-index: var(--z-menu); box-shadow: var(--floating-shadow); }
.menu-sub-sm { z-index: var(--z-menu-sub); box-shadow: var(--shadow-sm); }
.tip-xs { z-index: var(--z-tooltip); box-shadow: var(--shadow-xs); }
`,
    'entry.css': '@import "./tokens.css";\n@import "./bad.css";\n',
  });
  const rBad = runLint(['--strict', '--all', path.join(bad, 'entry.css')]);
  assert.notEqual(rBad.status, 0, '浮层使用低海拔阴影必须失败');
  assert.match(rBad.output, /\[overlay-elevation\]/);
  assert.match(rBad.output, /overlay-elevation\s+5/);

  const ok = tempDir(t, {
    'tokens.css': BASE_TOKENS,
    'ok.css': `
.pop-ok { z-index: var(--z-popover); box-shadow: var(--shadow-pop); }
.pop-panel { z-index: var(--z-popover-sub); box-shadow: var(--shadow-panel); }
.menu-ok { z-index: var(--z-menu); box-shadow: var(--menu-shadow); }
.menu-sub-ok { z-index: var(--z-menu-sub); box-shadow: var(--shadow-popover); }
.tip-ok { z-index: var(--z-tooltip); box-shadow: var(--shadow-overlay); }
.inline-ctl { z-index: var(--z-base); box-shadow: var(--shadow-sm); }
/* css-contract:allow overlay-elevation — 特例豁免测试 */
.pop-exempt { z-index: var(--z-popover); box-shadow: var(--shadow-sm); }
`,
    'entry.css': '@import "./tokens.css";\n@import "./ok.css";\n',
  });
  const rOk = runLint(['--strict', path.join(ok, 'entry.css')]);
  assert.equal(rOk.status, 0, `合规 overlay-elevation 夹具应 0/0/0:\n${rOk.output}`);
  assert.match(rOk.output, /error 0 \/ warn 0 \/ info 0/);
});

/* ---------------- 5. no-layout-transition ---------------- */

test('no-layout-transition: 拦截高危布局属性过渡，放行合成层属性、width/height 与显式豁免', (t) => {
  const bad = tempDir(t, {
    'tokens.css': BASE_TOKENS,
    'bad.css': `
.fold-grid { transition: grid-template-rows var(--dur-2) var(--ease-out-expo), opacity var(--dur-1) var(--ease-out-expo); }
.fold-maxh { transition: max-height var(--dur-2) var(--ease-out-expo); }
.pad-anim { transition: padding var(--dur-2) var(--ease-out-expo); }
.margin-anim { transition: margin-top var(--dur-2) var(--ease-out-expo); }
.pos-anim { transition: left var(--dur-1) var(--ease-out-expo), top var(--dur-1) var(--ease-out-expo); }
.all-anim { transition: all var(--dur-2) var(--ease-out-expo); }
.implicit-all { transition: var(--dur-2) var(--ease-out-expo); }
.prop-list { transition-property: opacity, flex-basis, gap, font-size, border-width; }
`,
    'entry.css': '@import "./tokens.css";\n@import "./bad.css";\n',
  });
  const rBad = runLint(['--strict', '--all', path.join(bad, 'entry.css')]);
  assert.notEqual(rBad.status, 0, '高危布局属性过渡必须被拦截');
  assert.match(rBad.output, /\[no-layout-transition\]/);
  assert.match(rBad.output, /no-layout-transition\s+8/);

  const ok = tempDir(t, {
    'tokens.css': BASE_TOKENS,
    'ok.css': `
.gpu-ok { transition: transform var(--dur-2) var(--ease-out-expo), opacity var(--dur-1) var(--ease-out-expo); }
.color-ok { transition: background var(--dur-2) var(--ease-in-out), color var(--dur-2) var(--ease-in-out), border-color var(--dur-2) var(--ease-in-out); }
.panel-w { transition: width var(--dur-2) var(--ease-out-expo), height var(--dur-2) var(--ease-out-expo); }
.none-ok { transition: none; }
/* css-contract:allow no-layout-transition — 特例豁免测试 */
.exempt-pad { transition: padding var(--dur-2) var(--ease-out-expo); }
@media (prefers-reduced-motion: reduce) {
  .reduced-ok { transition-property: all; }
}
`,
    'entry.css': '@import "./tokens.css";\n@import "./ok.css";\n',
  });
  const rOk = runLint(['--strict', path.join(ok, 'entry.css')]);
  assert.equal(rOk.status, 0, `合规 no-layout-transition 夹具应 0/0/0:\n${rOk.output}`);
  assert.match(rOk.output, /error 0 \/ warn 0 \/ info 0/);
});

/* ---------------- 6. 真实全站 src/style.css 门禁 ---------------- */

test('real src/style.css: lint-css-contract --strict 保持 0 error / 0 warn / 0 info', () => {
  const r = runLint(['--strict', 'src/style.css']);
  assert.equal(r.status, 0, `真实 src/style.css 门禁必须通过:\n${r.output}`);
  assert.match(r.output, /error 0 \/ warn 0 \/ info 0/);
});
