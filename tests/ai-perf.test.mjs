// Batch 4B-2 长会话性能回归:
// 1) 流式 Markdown 增量块缓存:只重解析末尾活跃块,已密封历史块(含代码块)不重复解析/重建;
//    表格 / 有序列表 / 无序列表在逐字流式下的每一帧都必须与 renderMarkdownBlocks 完全一致。
// 2) 真实 ai 模块运行时:setAiBody(incremental) 增量 DOM 逐帧与全量渲染一致,已闭合代码块节点零重写。
// 3) 真实 ai 模块运行时:#ai-input Token 估算 150ms 防抖、浮层隐藏跳过内部节点写入、打开即补刷;
//    #ai-drawer-search 120ms 防抖 + 清空即刷。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMarkdownBlockStream, renderMarkdownBlocks, renderMarkdownBlocksCached } from '../src/shared/markdown.js';
import { createDebouncer, runSearchDebounced } from '../src/modules/ai/debounce.js';
import { AI_SYSTEM_PROMPT } from '../src/shared/ai-presets.js';
import { setupAiRuntime } from './helpers/ai-perf-harness.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function readAiBundle() {
  const parts = [readFileSync(join(ROOT, 'src/modules/ai.js'), 'utf8')];
  const dir = join(ROOT, 'src/modules/ai');
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.js')).sort()) {
    parts.push(readFileSync(join(dir, f), 'utf8'));
  }
  return parts.join('\n// ---- split ----\n');
}

function blockShape(res) {
  return res.blocks.map((b) => ({ html: b.html, closed: b.closed, start: b.start, codeIndex: b.codeIndex }));
}

function codeShape(res) {
  return res.codeBlocks.map((b) => ({ index: b.index, language: b.language, text: b.text, closed: b.closed }));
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
  const frames = [head];
  for (let n = 1; n <= tail.length; n += 3) frames.push(head + tail.slice(0, n));
  return frames;
}

test('AC2:流式增量解析不重复解析已闭合代码块,终态与全量渲染字节级一致', () => {
  const frames = makeStreamFrames();
  const finalText = frames[frames.length - 1];

  let calls = 0;
  const renderCodeBlock = (block) => {
    calls += 1;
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
  const closedAfter = (() => {
    for (let i = 0; i < frames.length; i++) {
      const cbs = renderMarkdownBlocks(frames[i]).codeBlocks.filter((b) => b.closed);
      if (cbs.length >= 2) return i;
    }
    return frames.length;
  })();
  const laterCalls = perFrameCalls.slice(closedAfter + 1).reduce((a, b) => a + b, 0);
  assert.equal(laterCalls, 0, '已闭合代码块在后续流式帧里不得重新调用 renderCodeBlock');

  const full = renderMarkdownBlocks(finalText, { renderCodeBlock });
  assert.equal(last.blocks.map((b) => b.html).join(''), full.blocks.map((b) => b.html).join(''),
    '增量终态 HTML 必须与全量渲染字节级一致');
  assert.deepEqual(codeShape(last), codeShape(full), '代码块索引/语言/原文/闭合态必须一致');
  assert.deepEqual(last.codeBlocks.map((b) => b.index), last.codeBlocks.map((_, i) => i));
  assert.ok(calls >= 2, '应渲染过至少两个代码块');
});

test('AC2:表格/有序列表/无序列表/引用的逐个前缀流式帧均与全量渲染一致', () => {
  const docs = [
    [
      '# 部署报告', '',
      '| 主机 | 服务 | 状态 |', '| --- | --- | --- |',
      '| web-01 | nginx | ✓ 成功 |', '| web-02 | redis | ⚠ 跳过 |', '| db-01 | postgres | 正常 |', '',
      '- 第一项检查', '- 第二项检查', '- 第三项检查', '',
      '1. 拉取镜像', '2. 重启服务', '3. 验证健康', '',
      '> 引用说明', '> 第二行', '',
      '```bash', 'echo ok', '```', '',
      '结尾段落',
    ].join('\n') + '\n',
    [
      'para first', '',
      '| a | b |', '| --- | --- |', '| x- | y |', 'tail | row |', '',
      '- u', '- v', '2. o?', '- z', '',
      '1. one', '2. two', '3', '. three', '',
      '```', 'code', '```', 'after fence no blank',
    ].join('\n'),
    [
      '正文', '',
      '| 主机 | 状态 |', '| --- | --- |', '| web-', '| db- |', '',
      '-', '- 第一项', '- 第二项', '',
      '2.', '2. 第一步', '3. 第二步', '',
      '结尾',
    ].join('\n'),
  ];

  for (const doc of docs) {
    const cache = createMarkdownBlockStream();
    const renderCodeBlock = (block) => `<pre data-idx="${block.index}" data-closed="${block.closed}">${block.text}</pre>`;
    for (let n = 1; n <= doc.length; n++) {
      const text = doc.slice(0, n);
      const got = renderMarkdownBlocksCached(cache, text, { renderCodeBlock });
      const full = renderMarkdownBlocks(text, { renderCodeBlock });
      assert.deepEqual(blockShape(got), blockShape(full), `前缀 ${n} 的块 HTML/起点/闭合态必须一致`);
      assert.deepEqual(codeShape(got), codeShape(full), `前缀 ${n} 的代码块元数据必须一致`);
    }
  }
});

test('AC2:非追加式重写自动回退全量解析,cache=null 安全不抛错', () => {
  const cache = createMarkdownBlockStream();
  renderMarkdownBlocksCached(cache, '开头\n\n```sh\na\n```\n', {});
  const rewritten = '全新内容\n\n```sh\nb\n```\n';
  const out = renderMarkdownBlocksCached(cache, rewritten, {});
  const full = renderMarkdownBlocks(rewritten, {});
  assert.equal(out.blocks.map((b) => b.html).join(''), full.blocks.map((b) => b.html).join(''));

  const nullSafe = renderMarkdownBlocksCached(null, '# 标题\n\n正文', {});
  const nullFull = renderMarkdownBlocks('# 标题\n\n正文', {});
  assert.equal(nullSafe.blocks.map((b) => b.html).join(''), nullFull.blocks.map((b) => b.html).join(''));
});

test('AC2(真实 ai 模块):setAiBody 增量复用已闭合代码块,逐帧 DOM 与全量渲染一致', async () => {
  const { ai, doc } = await setupAiRuntime();
  const makeBubble = () => {
    const bubble = doc.createElement('div');
    bubble.dataset.role = 'assistant';
    bubble.dataset.responseState = 'completed';
    const body = doc.createElement('div');
    body.className = 'ai-body';
    bubble.appendChild(body);
    return { bubble, body };
  };
  const head = [
    '# 诊断报告', '', '第一段说明文字。', '',
    '```bash', 'ssh web-prod-01', 'systemctl status nginx', '```', '',
    '第二段:下面是第二个代码块。', '',
    '```sh', 'df -h', 'free -m', '```', '',
  ].join('\n') + '\n';
  const tail = [
    '| 主机 | 状态 | 结果 |', '| --- | --- | --- |',
    '| web-01 | ✓ 成功 | ok |', '| web-02 | ⚠ 跳过 | no |', '',
    '- 第一项检查', '- 第二项检查', '- 第三项检查', '',
    '1. 拉取镜像', '2. 重启服务', '3. 验证健康', '',
    '第三段开始,逐个字符追加,模拟流式 delta', '继续增长的内容……',
  ].join('\n');
  const frames = [head];
  for (let n = 1; n <= tail.length; n += 4) frames.push(head + tail.slice(0, n));
  if (frames[frames.length - 1] !== head + tail) frames.push(head + tail);

  const inc = makeBubble();
  const full = makeBubble();
  let codeNodes = null;
  let codeWrites = null;
  for (let fi = 0; fi < frames.length; fi++) {
    const text = frames[fi];
    ai.setAiBody(inc.bubble, text, { incremental: true });
    ai.setAiBody(full.bubble, text, {});
    const incHtml = inc.body.children.map((c) => c.innerHTML).join('');
    assert.equal(incHtml, full.body.innerHTML, `第 ${fi} 帧增量 DOM 必须与全量渲染逐字节一致`);
    if (fi === 0) {
      codeNodes = inc.body.children.filter((c) => c.innerHTML.includes('ai-code-block'));
      assert.ok(codeNodes.length >= 2, '头帧应至少包含 2 个已闭合代码块');
      codeWrites = codeNodes.map((n) => n._htmlWrites);
    }
  }
  for (const [i, node] of codeNodes.entries()) {
    assert.equal(node._htmlWrites, codeWrites[i], `已闭合代码块 #${i} 节点在后续帧不得重写`);
    assert.ok(inc.body.children.includes(node), `已闭合代码块 #${i} 节点必须保持同一引用`);
  }
  assert.deepEqual(inc.bubble.__codeBlocks.map((b) => b.index), inc.bubble.__codeBlocks.map((_, i) => i));
});

test('AC3(真实 ai 模块):Token 估算 150ms 防抖合并、浮层隐藏跳过内部写入、打开即补刷', async () => {
  const { ai, state, $, doc, timers, flushTimers } = await setupAiRuntime();
  const trigger = $('#ai-context-trigger');
  const ring = doc.createElement('span');
  ring.className = 'mon-ring-fg';
  trigger.appendChild(ring);
  const label = $('#ai-context-label');
  const pop = $('#ai-context-popover');
  pop.hidden = false;
  pop.classList.add('hidden');
  const input = $('#ai-input');

  const internalIds = [
    '#ai-ctx-pop-usage', '#ai-ctx-bar-system', '#ai-ctx-bar-history', '#ai-ctx-bar-draft',
    '#ai-ctx-val-system', '#ai-ctx-count-history', '#ai-ctx-val-history', '#ai-ctx-val-draft',
    '#ai-ctx-pop-trimmed', '#ai-ctx-pop-stats', '#ai-ctx-pop-rate-row', '#ai-ctx-pop-cache-row',
  ];
  const nodes = Object.fromEntries(internalIds.map((id) => [id, $(id)]));

  // 连续三次击键 → 只保留一个 150ms 定时器;定时器触发前不写角标。
  input.value = 'first';
  ai.scheduleAiContextIndicator();
  input.value = 'first draft';
  ai.scheduleAiContextIndicator();
  input.value = 'first draft updated';
  ai.scheduleAiContextIndicator();
  assert.equal(label._textWrites, 0, '防抖期内不得写角标');
  assert.equal(timers.size, 1, '连续击键必须合并为单个待执行定时器');
  const [pending] = [...timers.values()];
  assert.equal(pending.ms, 150, 'Token 估算防抖必须为 150ms');

  assert.deepEqual(flushTimers(), [150]);
  assert.equal(label._textWrites, 1, '防抖后只估算一次');
  const limit = ai.normModel('m1').contextWindow || 128000;
  let ctx = ai.calculateThreadContextTokens({ thread: null, systemPrompt: AI_SYSTEM_PROMPT, inputDraft: 'first draft updated', contextLimit: limit });
  assert.equal(label.textContent, `${ai.formatTokenCount(ctx.totalTokens)} / ${ai.formatTokenCount(ctx.contextLimit)}`);
  assert.equal(trigger.dataset.status, ctx.status);
  assert.match(trigger.title, new RegExp(`${ai.formatTokenCount(ctx.totalTokens)} / ${ai.formatTokenCount(ctx.contextLimit)} \\(${ctx.percent}%\\)`));
  assert.equal(ring.style.strokeDashoffset, (47.12 * (1 - Math.min(ctx.ratio, 1))).toFixed(2));

  // 隐藏态:只刷外显角标/圆环,所有内部详情节点零写入。
  assert.equal(pop.dataset.status, undefined, '隐藏时不得写浮层 status');
  for (const id of internalIds) {
    assert.equal(nodes[id]._textWrites, 0, `隐藏时 ${id} 不得写文本`);
    assert.equal(nodes[id].style.width, undefined, `隐藏时 ${id} 不得写宽度`);
  }
  assert.equal(nodes['#ai-ctx-pop-stats'].style.width, undefined);

  // 打开浮层即补刷完整详情。
  ai.openContextPopover();
  assert.equal(pop.classList.contains('hidden'), false, '打开后浮层必须可见');
  assert.equal(pop.dataset.status, ctx.status);
  assert.equal(nodes['#ai-ctx-pop-usage'].textContent, `${ai.formatCompactNumber(ctx.totalTokens)} / ${ai.formatCompactNumber(ctx.contextLimit)} (${ctx.percent}%)`);
  assert.equal(nodes['#ai-ctx-pop-usage']._textWrites, 1);
  assert.equal(nodes['#ai-ctx-val-system'].textContent, `${ctx.systemTokens.toLocaleString('en-US')} tokens`);
  assert.equal(nodes['#ai-ctx-val-history'].textContent, `${ctx.historyTokens.toLocaleString('en-US')} tokens`);
  assert.equal(nodes['#ai-ctx-val-draft'].textContent, `${ctx.draftTokens.toLocaleString('en-US')} tokens`);
  const maxRatio = Math.max(ctx.ratio, 1);
  const pct = (tokens) => Math.min(100, Math.max(0, ((tokens / ctx.contextLimit) / maxRatio * 100))).toFixed(1);
  assert.equal(nodes['#ai-ctx-bar-system'].style.width, `${pct(ctx.systemTokens)}%`);
  assert.equal(nodes['#ai-ctx-bar-history'].style.width, `${pct(ctx.historyTokens)}%`);
  assert.equal(nodes['#ai-ctx-bar-draft'].style.width, `${pct(ctx.draftTokens)}%`);
  assert.equal(nodes['#ai-ctx-pop-trimmed'].classList.contains('hidden'), ctx.trimmedCount === 0);
  assert.equal(nodes['#ai-ctx-pop-stats'].classList.contains('hidden'), true, '无统计时性能行整块收起');

  // 浮层可见后,新的击键仍走 150ms 防抖且能刷新内部详情。
  input.value = 'second draft after open';
  ai.scheduleAiContextIndicator();
  assert.equal(nodes['#ai-ctx-pop-usage']._textWrites, 1, '可见态防抖期内也不得立即写详情');
  flushTimers();
  ctx = ai.calculateThreadContextTokens({ thread: null, systemPrompt: AI_SYSTEM_PROMPT, inputDraft: 'second draft after open', contextLimit: limit });
  assert.equal(nodes['#ai-ctx-pop-usage']._textWrites, 2, '防抖后详情只刷新一次');
  assert.equal(nodes['#ai-ctx-pop-usage'].textContent, `${ai.formatCompactNumber(ctx.totalTokens)} / ${ai.formatCompactNumber(ctx.contextLimit)} (${ctx.percent}%)`);
});

test('AC3(真实 ai 模块):#ai-drawer-search 120ms 防抖合并,清空立即刷新并取消待执行', async () => {
  const { ai, state, $, timers, flushTimers } = await setupAiRuntime();
  const now = Date.now();
  const mkThread = (id, title, updatedAt) => ({
    id, title, autoTitle: false, scope: [], hostId: null, hostName: null, sessionId: null,
    history: [], entries: [], createdAt: updatedAt, updatedAt, pinned: false, unread: false,
  });
  state.aiThreads.clear();
  state.aiThreads.set('th-a', mkThread('th-a', 'web-01 排查', now));
  state.aiThreads.set('th-b', mkThread('th-b', 'db 备份', now - 1000));
  state.activeThreadId = 'th-a';

  const list = $('#ai-drawer-list');
  list.innerHTML = '<span data-sentinel="1"></span>';
  const base = list._htmlWrites;
  const rowIds = () => list.children
    .filter((c) => c.classList.contains('ai-drawer-row'))
    .map((r) => r.dataset.threadId);

  ai.scheduleDrawerSearch('web');
  ai.scheduleDrawerSearch('web-0');
  assert.equal(list._htmlWrites, base, '防抖期内不得重绘列表');
  assert.equal(timers.size, 1, '连续输入必须合并为单个待执行定时器');
  assert.equal([...timers.values()][0].ms, 120, '抽屉搜索防抖必须为 120ms');
  assert.deepEqual(flushTimers(), [120]);
  assert.equal(list._htmlWrites, base + 1, '停顿后只重绘一次');
  assert.deepEqual(rowIds(), ['th-a'], '只保留命中会话');

  // 再输入后立刻清空:取消防抖任务并立即重绘全量。
  const afterFirst = list._htmlWrites;
  ai.scheduleDrawerSearch('db');
  assert.equal(timers.size, 1);
  assert.equal(list._htmlWrites, afterFirst, '清空前不得重绘');
  ai.scheduleDrawerSearch('');
  assert.equal(timers.size, 0, '清空必须取消防抖任务');
  assert.equal(list._htmlWrites, afterFirst + 1, '清空必须立即重绘全量');
  assert.deepEqual(rowIds().sort(), ['th-a', 'th-b']);
  flushTimers();
  assert.equal(list._htmlWrites, afterFirst + 1, '取消后不得再补一次重绘');
});

test('AC3:绑定入口与防抖常量的源码契约', () => {
  const ai = readAiBundle();
  const domBindings = readFileSync(join(ROOT, 'src/modules/entry/dom-bindings.js'), 'utf8');
  const ipc = readFileSync(join(ROOT, 'src/modules/entry/ipc-listeners.js'), 'utf8');
  const ctx = readFileSync(join(ROOT, 'src/modules/ai/context-meter.js'), 'utf8');

  assert.match(domBindings, /onInput:[\s\S]*?scheduleAiContextIndicator\(\)/,
    '#ai-input onInput 必须调用 scheduleAiContextIndicator()');
  assert.match(ctx, /createDebouncer\(\(\) => updateAiContextIndicator\(\), 150\)/,
    'Token 估算防抖必须是 150ms');
  assert.match(ctx, /if \(!pop \|\| pop\.classList\.contains\('hidden'\) \|\| pop\.hidden\) return ctx;/,
    '浮层隐藏时必须跳过内部详情写入');
  assert.match(ctx, /openAnchoredPopover\(\{[\s\S]*?\}\);[\s\S]*?updateAiContextIndicator\(\);/,
    'openContextPopover 打开后必须补刷一次完整详情');
  assert.match(ipc, /ai-drawer-search'\)\?\.addEventListener\('input'[\s\S]*?scheduleDrawerSearch\(e\.target\.value\)/);
  assert.match(ai, /createDebouncer\(\(value\) => renderAiDrawer\(value\), 120\)/,
    '抽屉搜索防抖必须是 120ms');
});

test('AC3:debounce 工具语义(防抖合并/取消/清空即刷)', async () => {
  let calls = 0;
  let lastArg = null;
  const debounced = createDebouncer((v) => { calls += 1; lastArg = v; }, 40);
  debounced('a');
  debounced('ab');
  debounced('abc');
  assert.equal(calls, 0, '未到延迟前不应触发');
  assert.equal(debounced.pending(), true);
  debounced.cancel();
  assert.equal(debounced.pending(), false);

  const rendered = [];
  const debouncer = createDebouncer((v) => rendered.push(v), 40);
  const render = (v) => rendered.push(v);
  assert.equal(runSearchDebounced(debouncer, render, 'web'), 'debounced');
  assert.equal(runSearchDebounced(debouncer, render, 'web-'), 'debounced');
  runSearchDebounced(debouncer, render, 'db');
  assert.equal(debouncer.pending(), true);
  rendered.length = 0;
  assert.equal(runSearchDebounced(debouncer, render, ''), 'immediate');
  assert.deepEqual(rendered, [''], '清空必须立即重绘全量');
  assert.equal(debouncer.pending(), false, '清空应取消防抖任务');
  assert.equal(lastArg, null, '被取消的防抖不得执行');
});
