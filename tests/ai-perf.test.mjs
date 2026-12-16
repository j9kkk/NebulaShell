// Batch 4B-2 长会话性能回归:
// 1) 流式 Markdown 增量块缓存:已闭合历史块(含代码块)不再重复解析/重建,终态与全量渲染一致;
// 2) AI 输入 Token 估算 150ms 防抖合并、浮层隐藏时跳过内部节点写入并打开时补刷;
// 3) #ai-drawer-search 120ms 防抖 + 清空即刷。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMarkdownBlockStream, renderMarkdownBlocks, renderMarkdownBlocksCached } from '../src/shared/markdown.js';
import { createDebouncer, runSearchDebounced } from '../src/shared/debounce.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readAiBundle() {
  const parts = [readFileSync(join(ROOT, 'src/modules/ai.js'), 'utf8')];
  const dir = join(ROOT, 'src/modules/ai');
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.js')).sort()) {
    parts.push(readFileSync(join(dir, f), 'utf8'));
  }
  return parts.join('\n// ---- split ----\n');
}

/// 构造「多段长文本 + 多个已闭合代码块」的流式追加序列。
function makeStreamFrames() {
  const head = [
    '# 诊断报告',
    '',
    '第一段说明文字，包含 `inline` 与中文标点。',
    '',
    '```bash',
    'ssh web-prod-01',
    'systemctl status nginx',
    '```',
    '',
    '第二段:下面是第二个代码块。',
    '',
    '```sh',
    'df -h',
    'free -m',
    '```',
    '',
    '| 主机 | 状态 | 结果 |',
    '| --- | --- | --- |',
    '| web-01 | ✓ 成功 | ok |',
    '',
  ].join('\n');
  const tail = ['第三段开始，逐个字符追加，用来模拟流式 delta：', '继续增长的内容……'].join('');
  const frames = [];
  // 先把静态头作为一帧(此时后面的尾块还在增长)
  frames.push(head);
  for (let n = 1; n <= tail.length; n += 3) frames.push(head + tail.slice(0, n));
  return frames;
}

test('AC2:流式增量解析不重复解析已闭合代码块,终态与全量渲染字节级一致', () => {
  const frames = makeStreamFrames();
  const finalText = frames[frames.length - 1];

  // 统计 renderCodeBlock 调用次数(每次调用=一次代码块构造)
  const seen = [];
  let calls = 0;
  const renderCodeBlock = (block) => {
    calls += 1;
    seen.push({ index: block.index, text: block.text, closed: block.closed });
    return `<pre data-idx="${block.index}">${block.text}</pre>`;
  };

  const cache = createMarkdownBlockStream();
  let last;
  const perFrameCalls = [];
  for (const text of frames) {
    const before = calls;
    last = renderMarkdownBlocksCached(cache, text, { renderCodeBlock });
    perFrameCalls.push(calls - before);
  }
  // 两个代码块在前 1-2 帧内闭合后,后续帧不得再调用 renderCodeBlock(代码块 HTML 复用)
  const closedAfter = (() => {
    // 找到两个代码块都 closed 的帧
    for (let i = 0; i < frames.length; i++) {
      const r = renderMarkdownBlocks(frames[i]);
      const cbs = r.codeBlocks.filter((b) => b.closed);
      if (cbs.length >= 2) return i;
    }
    return frames.length;
  })();
  const laterCalls = perFrameCalls.slice(closedAfter + 1).reduce((a, b) => a + b, 0);
  assert.equal(laterCalls, 0, '已闭合代码块在后续流式帧里不得重新调用 renderCodeBlock');

  // 终态:缓存结果与一次性全量渲染完全一致(逐块 HTML + 代码块元数据)
  const full = renderMarkdownBlocks(finalText, { renderCodeBlock });
  assert.equal(last.blocks.map((b) => b.html).join(''), full.blocks.map((b) => b.html).join(''),
    '增量终态 HTML 必须与全量渲染字节级一致');
  assert.deepEqual(
    last.codeBlocks.map((b) => ({ index: b.index, language: b.language, text: b.text, closed: b.closed })),
    full.codeBlocks.map((b) => ({ index: b.index, language: b.language, text: b.text, closed: b.closed })),
    '代码块索引/语言/原文/闭合态必须一致',
  );
  // 代码块索引全局连续,不因分段重解析而错位
  assert.deepEqual(last.codeBlocks.map((b) => b.index), last.codeBlocks.map((_, i) => i));
  // 至少两个代码块都被渲染过(否则测试无意义)
  assert.ok(seen.length >= 2, '应渲染过至少两个代码块');
});

test('AC2:非追加式变化(重写)自动回退全量解析,结果仍与全量一致', () => {
  const cache = createMarkdownBlockStream();
  renderMarkdownBlocksCached(cache, '开头\n\n```sh\na\n```\n', {});
  const rewritten = '全新内容\n\n```sh\nb\n```\n';
  const out = renderMarkdownBlocksCached(cache, rewritten, {});
  const full = renderMarkdownBlocks(rewritten, {});
  assert.equal(out.blocks.map((b) => b.html).join(''), full.blocks.map((b) => b.html).join(''));
});

test('AC3:150ms 防抖合并连续击键,只为最后一帧估算一次', async () => {
  let calls = 0;
  let lastArg = null;
  const debounced = createDebouncer((v) => { calls += 1; lastArg = v; }, 40);
  debounced('a');
  debounced('ab');
  debounced('abc');
  await sleep(10);
  assert.equal(calls, 0, '未到延迟前不应触发');
  await sleep(70);
  assert.equal(calls, 1, '连续击键应合并为一次');
  assert.equal(lastArg, 'abc', '应使用最后一次输入');
  debounced.cancel();
});

test('AC3:抽屉搜索防抖合并,清空立即刷新并取消待执行任务', async () => {
  const rendered = [];
  const debouncer = createDebouncer((v) => rendered.push(v), 40);
  const render = (v) => rendered.push(v);

  assert.equal(runSearchDebounced(debouncer, render, 'web'), 'debounced');
  assert.equal(runSearchDebounced(debouncer, render, 'web-'), 'debounced');
  await sleep(70);
  assert.deepEqual(rendered, ['web-'], '只按最后一次输入重绘一次');

  // 再输入后立刻清空:待执行任务被取消,并以空串立即重绘
  runSearchDebounced(debouncer, render, 'db');
  assert.equal(debouncer.pending(), true);
  rendered.length = 0;
  assert.equal(runSearchDebounced(debouncer, render, ''), 'immediate');
  assert.deepEqual(rendered, [''], '清空必须立即重绘全量');
  assert.equal(debouncer.pending(), false, '清空应取消防抖任务');
  await sleep(70);
  assert.deepEqual(rendered, [''], '取消后不得再补一次重绘');
});

test('AC3:绑定与浮层跳过写入的源码契约', () => {
  const ai = readAiBundle();
  const domBindings = readFileSync(join(ROOT, 'src/modules/entry/dom-bindings.js'), 'utf8');
  const ipc = readFileSync(join(ROOT, 'src/modules/entry/ipc-listeners.js'), 'utf8');
  const ctx = readFileSync(join(ROOT, 'src/modules/ai/context-meter.js'), 'utf8');

  // #ai-input 输入走 150ms 防抖入口,而不是每次击键直算
  assert.match(domBindings, /onInput:[\s\S]*?scheduleAiContextIndicator\(\)/,
    '#ai-input onInput 必须调用 scheduleAiContextIndicator()');
  assert.match(ctx, /createDebouncer\(\(\) => updateAiContextIndicator\(\), 150\)/,
    'Token 估算防抖必须是 150ms');
  // 浮层隐藏时提前返回,不写 15+ 内部节点
  assert.match(ctx, /if \(!pop \|\| pop\.classList\.contains\('hidden'\) \|\| pop\.hidden\) return ctx;/,
    '浮层隐藏时必须跳过内部详情写入');
  // 打开浮层后立即补刷
  assert.match(ctx, /openAnchoredPopover\(\{[\s\S]*?\}\);[\s\S]*?updateAiContextIndicator\(\);/,
    'openContextPopover 打开后必须补刷一次完整详情');
  // 抽屉搜索走 120ms 防抖
  assert.match(ipc, /ai-drawer-search'\)\?\.addEventListener\('input'[\s\S]*?scheduleDrawerSearch\(e\.target\.value\)/);
  assert.match(ai, /createDebouncer\(\(value\) => renderAiDrawer\(value\), 120\)/,
    '抽屉搜索防抖必须是 120ms');
});
