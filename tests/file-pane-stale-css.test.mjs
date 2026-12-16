// 文件分屏断链(stale)态的灰显规则必须豁免「打开终端」入口 —— 断链后仍要能
// 一键重新打开命令行窗格(验收标准 3),否则工具栏入口被 pointer-events:none 锁死。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readAllCss } from './helpers/source-bundle.mjs';

const css = await readAllCss(new URL('../src/style.css', import.meta.url));

test('文件分屏 stale 灰显规则豁免 .fp-open-terminal', () => {
  const blocks = css.split('}').map((b) => `${b}}`).filter((b) => b.includes('.term-pane.file-pane.stale .file-toolbar'));
  assert.ok(blocks.length > 0, '缺少文件分屏 stale 工具栏灰显规则');
  const rule = blocks.find((b) => b.includes('pointer-events: none'));
  assert.ok(rule, 'gray-out 规则应实际灰显工具栏项');
  assert.match(rule, /\.term-pane\.file-pane\.stale\s+\.file-toolbar\s*>\s*:not\(\.pane-toolbar\):not\(\.fp-open-terminal\)/,
    'stale 灰显选择器必须排除 .fp-open-terminal');
});
