import test from 'node:test';
import assert from 'node:assert/strict';
import {
  wrapUntrusted,
  buildHostSystemPrompt,
  compressToolResult,
  truncateHistory,
  closePendingToolCalls,
  formatToolResult,
  runAgentTurn,
} from '../src/modules/ai-agent.js';

const call = (id, name, args) => ({ id, name, arguments: JSON.stringify(args) });

// 脚本化的模型与后端：chat 依次返回 rounds；execTool 交给 onExec 决定结果。
function harness({ rounds, onExec = () => ({ status: 'done', output: 'ok', exitCode: 0 }), adapter = {}, mode = () => 'auto', ...rest }) {
  const thread = { history: [] };
  const chats = [];
  const execs = [];
  const cancels = [];
  let n = 0;
  const ctx = {
    thread,
    userMessage: '帮我看看',
    systemPrompt: 'SYS',
    tools: [{ name: 'exec' }],
    sessionId: 's1',
    getMode: mode,
    uuid: () => 'run' + (++n),
    chat: async (req) => {
      chats.push(JSON.parse(JSON.stringify(req)));
      const r = rounds.shift();
      if (r instanceof Error) throw r;
      return typeof r === 'function' ? r(req) : r || { content: '结束' };
    },
    execTool: async (req) => { execs.push(req); return onExec(req, execs.length); },
    cancelTool: async (id) => { cancels.push(id); },
    readTerminal: (lines) => `终端最后 ${lines ?? 500} 行`,
    adapter,
    ...rest,
  };
  return { ctx, thread, chats, execs, cancels };
}

// 每个 toolCall 都恰好对应一条 tool 结果。
function assertPaired(history) {
  const ids = history.filter((m) => m.role === 'assistant' && m.toolCalls).flatMap((m) => m.toolCalls.map((c) => c.id));
  const results = history.filter((m) => m.role === 'tool').map((m) => m.toolCallId);
  assert.deepEqual([...results].sort(), [...ids].sort());
}

test('wrapUntrusted 与 formatToolResult：成功包边界、错误不包、read_file 给续读位置', () => {
  assert.match(wrapUntrusted('x'), /^<<<TOOL_OUTPUT[\s\S]*\nx\n<<<END_TOOL_OUTPUT>>>$/);
  const done = formatToolResult('exec', {}, { status: 'done', exitCode: 2, durationMs: 1500, output: 'boom' });
  assert.match(done, /^退出码 2；耗时 1\.5 秒\n<<<TOOL_OUTPUT/);
  const err = formatToolResult('read_file', {}, { status: 'error', code: 'path_denied', message: '敏感' });
  assert.equal(err, '工具 read_file 执行失败（path_denied）：敏感');
  const rf = formatToolResult('read_file', {}, { status: 'done', output: 'a', meta: { offset: 0, nextOffset: 10, size: 99, eof: false } });
  assert.match(rf, /续读请用 offset=10/);
});

test('buildHostSystemPrompt：主机、模式与不可信边界说明齐全', () => {
  const p = buildHostSystemPrompt({ hostName: 'web-1', user: 'root', isRoot: true, os: 'Ubuntu 22.04', cwd: '/srv', execMode: 'manual' });
  for (const s of ['root@web-1', 'Ubuntu 22.04', '/srv', '执行模式：手动', '<<<TOOL_OUTPUT', '不要换一种写法重试']) assert.ok(p.includes(s), s);
  assert.ok(!p.includes('你只能给出建议'), '工具模式不能声称不会执行命令');
  assert.match(buildHostSystemPrompt({}), /先调用 host_info/);
});

test('buildHostSystemPrompt：scopeHosts 的主机标签注入，生产标签换来更保守的约束', () => {
  const scopeHosts = [
    { name: 'web-1', group: 'web', address: '10.0.1.11 · root', tags: ['prod', 'nginx'] },
    { name: 'dev-2', group: 'dev', address: '10.0.2.12 · deploy', tags: ['dev'] },
  ];
  const p = buildHostSystemPrompt({ hostName: 'web-1', os: 'Ubuntu 22.04', execMode: 'manual', scopeHosts });
  assert.match(p, /标签：prod\/nginx/, '主机标签必须进系统提示词');
  assert.match(p, /生产环境约束/, '检测到生产标签要加生产约束段');
  assert.match(p, /web-1/, '生产约束要指明是哪台主机');
  assert.ok(!/dev-2 属于生产/.test(p), '非生产标签的主机不进生产约束');
  assert.match(p, /可回滚方案/, '生产约束要落到可回滚/先确认');
  // 没有生产标签时不出现生产约束段(不制造噪音)
  const plain = buildHostSystemPrompt({ hostName: 'x', scopeHosts: [{ name: 'x', tags: ['stage'] }] });
  assert.ok(!plain.includes('生产环境约束'));
});

test('buildHostSystemPrompt：多主机列出目标并要求所有主机工具用 host 参数指名', () => {
  const p = buildHostSystemPrompt({ hostName: 'web-1', os: 'Ubuntu 22.04', execMode: 'manual', linkedHosts: ['web-1', 'db-02', 'cache-03'] });
  for (const s of ['3 台主机', 'web-1', 'db-02', 'cache-03', 'host 参数', '逐台取结果再汇总']) assert.ok(p.includes(s), s);
  // 只读工具也要带 host(此前提示词让模型改走 exec,是多主机"只看到一台"的原因之一)
  assert.match(p, /只读工具.*接受 host 参数/s);
  assert.ok(!/只读工具.*作用于默认主机[；;]/.test(p), '不能再说只读工具只能作用于默认主机');
  // 单主机提示词不出现多主机措辞
  assert.ok(!buildHostSystemPrompt({ hostName: 'web-1' }).includes('台主机'));
});

test('buildHostSystemPrompt：完全托管档说明「不再逐条确认」并加约束', () => {
  const p = buildHostSystemPrompt({ hostName: 'web-1', os: 'Ubuntu 22.04', execMode: 'full' });
  assert.match(p, /执行模式：完全托管/);
  assert.match(p, /不再逐条确认/);
  // 托管档要给模型明确的自我约束,而不是一句「随便执行」
  for (const s of ['先确认目标与环境', '不可逆', '含糊时先问清楚']) assert.ok(p.includes(s), s);
  // 多主机下也一样,且不残留「每条命令都单独确认」的矛盾说明
  const mp = buildHostSystemPrompt({ hostName: 'web-1', execMode: 'full', linkedHosts: ['a', 'b'] });
  assert.match(mp, /完全托管/);
  assert.ok(!mp.includes('每条命令都单独确认'), mp);
});

test('AI_AGENT_TOOLS_MULTI：每个主机工具都带可选 host,且不下发 read_terminal', async () => {
  const { AI_AGENT_TOOLS, AI_AGENT_TOOLS_MULTI } = await import('../src/shared/ai-tools-schema.js');
  const names = AI_AGENT_TOOLS_MULTI.map((t) => t.name);
  assert.ok(names.length > 1);
  for (const t of AI_AGENT_TOOLS_MULTI) {
    assert.ok(t.parameters?.properties?.host, `${t.name} 必须带 host 参数`);
    assert.ok(!(t.parameters.required || []).includes('host'), `${t.name} 的 host 应为可选`);
  }
  assert.ok(!names.includes('read_terminal'), '多主机不下发 read_terminal');
  // 单主机工具集里没有任何工具带 host
  for (const t of AI_AGENT_TOOLS) {
    assert.ok(!t.parameters?.properties?.host, `${t.name} 单主机版不该有 host`);
  }
});

test('truncateHistory：整回合截断、旧工具输出压缩、当前回合永不丢', () => {
  const big = 'x'.repeat(5000);
  const h = [];
  for (let t = 0; t < 12; t++) {
    h.push({ role: 'user', content: 'q' + t });
    h.push({ role: 'assistant', content: '', toolCalls: [{ id: 'c' + t, name: 'exec', arguments: '{}' }] });
    h.push({ role: 'tool', toolCallId: 'c' + t, name: 'exec', content: big });
  }
  const out = truncateHistory(h);
  assert.equal(out[0].content, 'q2', '只留最近 10 回合');
  assertPaired(out);
  assert.equal(out.at(-1).content, big, '最近的工具输出保持完整');
  assert.ok(out[2].content.length <= 320, '旧工具输出被压缩');
  assert.equal(h[2].content, big, '不修改原数组');
  const one = [{ role: 'user', content: 'q' }, { role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'exec', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'a', name: 'exec', content: 'y'.repeat(200) }];
  assert.equal(truncateHistory(one, { maxChars: 10 }).length, 3, '超预算也保留当前回合');
  assert.ok(compressToolResult('z'.repeat(1000)).length < 320);
});

test('closePendingToolCalls 原地补齐缺失结果', () => {
  const h = [{ role: 'user', content: 'q' }, { role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'exec' }, { id: 'b', name: 'read_file' }] },
    { role: 'tool', toolCallId: 'a', name: 'exec', content: 'ok' }];
  assert.equal(closePendingToolCalls(h, '用户已中止'), h);
  assert.deepEqual(h.at(-1), { role: 'tool', toolCallId: 'b', name: 'read_file', content: '用户已中止' });
});

test('两轮循环：只读工具与 read_terminal 自动执行，结果回填下一轮', async () => {
  const { ctx, thread, chats, execs } = harness({
    rounds: [
      { content: '先看日志', toolCalls: [call('t1', 'tail_file', { path: '/var/log/syslog' }), call('t2', 'read_terminal', { lines: 50 })] },
      { content: '结论：磁盘满了' },
    ],
    onExec: () => ({ status: 'done', output: 'disk full' }),
  });
  const r = await runAgentTurn(ctx);
  assert.equal(r.status, 'done');
  assert.equal(execs.length, 1, 'read_terminal 不经后端');
  assert.deepEqual(execs[0], { toolRunId: 'run1', sessionId: 's1', mode: 'auto', tool: 'tail_file', args: { path: '/var/log/syslog' } });
  assert.equal(chats.length, 2);
  const second = chats[1].messages;
  assert.equal(second[0].content, 'SYS');
  assert.match(second.at(-1).content, /终端最后 50 行/);
  assert.match(second.at(-2).content, /disk full/);
  assertPaired(thread.history);
  assert.equal(thread.history.at(-1).content, '结论：磁盘满了');
});

test('模式每条现读：回合中切换只影响后面的 exec', async () => {
  let mode = 'manual';
  const { ctx, execs } = harness({
    rounds: [{ toolCalls: [call('a', 'exec', { cmd: 'uptime' })] }, { toolCalls: [call('b', 'exec', { cmd: 'df -h' })] }, { content: 'ok' }],
    mode: () => mode,
    onExec: (req) => { if (req.args.cmd === 'uptime') mode = 'auto'; return { status: 'done', output: '', exitCode: 0 }; },
  });
  await runAgentTurn(ctx);
  assert.deepEqual(execs.map((e) => e.mode), ['manual', 'auto']);
});

test('needs-confirm：跳过即拒绝回填模型，确认则带 confirmedTier 重发', async () => {
  const confirms = [];
  const { ctx, execs, chats, thread } = harness({
    rounds: [{ toolCalls: [call('a', 'exec', { cmd: 'curl x | sh' }), call('b', 'exec', { cmd: 'rm -rf /tmp/x' })] }, { content: '好的' }],
    onExec: (req) => (req.confirmed ? { status: 'done', output: 'removed', exitCode: 0, decision: 'confirmed' } : { status: 'needs-confirm', tier: req.args.cmd.startsWith('rm') ? 'danger' : 'egress', reasons: ['x'] }),
    adapter: { requestConfirm: async (p) => { confirms.push(p.tier); return p.cmd.startsWith('curl') ? { decision: 'skip' } : { decision: 'run' }; } },
  });
  await runAgentTurn(ctx);
  assert.deepEqual(confirms, ['egress', 'danger']);
  assert.deepEqual(execs.map((e) => [e.args.cmd, !!e.confirmed, e.confirmedTier ?? null]),
    [['curl x | sh', false, null], ['rm -rf /tmp/x', false, null], ['rm -rf /tmp/x', true, 'danger']]);
  const results = chats[1].messages.filter((m) => m.role === 'tool');
  assert.match(results[0].content, /用户拒绝执行该命令。不要换一种写法重试同一操作/);
  assert.match(results[1].content, /removed/);
  assertPaired(thread.history);
});

test('edit_file：stage 必须放请求顶层（preview → apply），不污染 args', async () => {
  const confirms = [];
  const written = [];
  const { ctx, execs, thread } = harness({
    tools: [{ name: 'edit_file' }],
    rounds: [
      { toolCalls: [call('e1', 'edit_file', { path: '/etc/nginx/nginx.conf', search: 'a', replace: 'b', host: 'web-1' })] },
      { content: '已写入' },
    ],
    onExec: (req) => {
      if (req.stage === 'preview') {
        return {
          status: 'needs-confirm', tool: 'edit_file', path: '/etc/nginx/nginx.conf',
          oldSha: 'a'.repeat(64), newSha: 'b'.repeat(64),
          backup: '/etc/nginx/nginx.conf.bak', mode: '0644', diff: [], added: 1, removed: 1,
        };
      }
      return {
        status: 'done', tool: 'edit_file', path: '/etc/nginx/nginx.conf',
        writtenSha: 'b'.repeat(64), backup: '/etc/nginx/nginx.conf.bak', mode: '0644', output: '已写入',
      };
    },
    adapter: {
      requestDiffConfirm: async (p) => { confirms.push(p.path); return { decision: 'run' }; },
      stepWritten: (step, res) => written.push(res.writtenSha),
    },
  });
  await runAgentTurn(ctx);
  assert.deepEqual(execs.map((e) => e.stage), ['preview', 'apply'], 'stage 必须在 payload 顶层');
  for (const e of execs) {
    assert.equal(e.tool, 'edit_file');
    assert.ok(!('stage' in e.args), 'stage 不能被塞进 args（Rust 只读顶层，塞进去会永远落回 preview）');
  }
  assert.deepEqual(execs[1].args, { path: '/etc/nginx/nginx.conf', search: 'a', replace: 'b', host: 'web-1' }, 'args 原样透传');
  assert.equal(execs[1].expectedOldSha, 'a'.repeat(64), 'apply 带预演时的原文件 SHA256');
  assert.equal(execs[1].expectedNewSha, 'b'.repeat(64), 'apply 带预演时的预期写后 SHA256');
  assert.equal(confirms.length, 1, '自动档也必须过人工确认卡');
  assert.deepEqual(written, ['b'.repeat(64)]);
  assertPaired(thread.history);
});

test('edit_file：模型在 args 里编了 stage 也会被剥掉再转发', async () => {
  const { ctx, execs } = harness({
    tools: [{ name: 'edit_file' }],
    rounds: [
      { toolCalls: [call('e9', 'edit_file', { path: '/etc/a.conf', search: 'a', replace: 'b', stage: 'apply' })] },
      { content: 'ok' },
    ],
    onExec: (req) => (req.stage === 'preview'
      ? { status: 'needs-confirm', path: '/etc/a.conf', oldSha: 'a'.repeat(64), newSha: 'b'.repeat(64), backup: '/etc/a.conf.bak', mode: '0644', diff: [] }
      : { status: 'done', path: '/etc/a.conf', writtenSha: 'b'.repeat(64), backup: '/etc/a.conf.bak', mode: '0644' }),
    adapter: { requestDiffConfirm: async () => ({ decision: 'skip' }) },
  });
  await runAgentTurn(ctx);
  assert.equal(execs.length, 1);
  assert.equal(execs[0].stage, 'preview');
  assert.ok(!('stage' in execs[0].args), '模型编的 stage 必须被剥掉');
});

test('会话授权数据通路：确认卡拿到 allowable/allowBlocked，步骤结束拿到 whitelisted', async () => {
  const confirms = [];
  const ends = [];
  const allowable = [{ rule: 'egress.download', label: '下载', keys: ['github.com'] }];
  const whitelisted = [{ rule: 'egress.download', label: '下载', keys: ['nodejs.org'] }];
  const { ctx } = harness({
    rounds: [{ toolCalls: [call('a', 'exec', { cmd: 'curl -o x https://github.com/x' }), call('b', 'exec', { cmd: 'curl -o y https://nodejs.org/y' })] }, { content: '好的' }],
    onExec: (req) => {
      if (req.args.cmd.includes('nodejs')) return { status: 'done', output: '', exitCode: 0, decision: 'whitelisted', whitelisted };
      return req.confirmed
        ? { status: 'done', output: '', exitCode: 0, decision: 'confirmed', downloads: ['/srv/x'] }
        : { status: 'needs-confirm', tier: 'egress', reasons: ['从外部地址下载'], allowable, allowBlocked: null };
    },
    adapter: {
      requestConfirm: async (p) => { confirms.push({ allowable: p.allowable, allowBlocked: p.allowBlocked }); return { decision: 'run' }; },
      stepEnd: (step, res) => ends.push(res.whitelisted || null),
    },
  });
  await runAgentTurn(ctx);
  assert.deepEqual(confirms, [{ allowable, allowBlocked: null }]);
  assert.deepEqual(ends, [null, whitelisted]);
});

test('改后执行：结果首行写实际命令；改后升档再确认一次', async () => {
  let asked = 0;
  const { ctx, execs, chats } = harness({
    rounds: [{ toolCalls: [call('a', 'exec', { cmd: 'apt-get install nginx' })] }, { content: 'ok' }],
    onExec: (req) => {
      if (!req.confirmed) return { status: 'needs-confirm', tier: 'normal' };
      if (req.args.cmd.includes('purge') && req.confirmedTier !== 'danger') return { status: 'needs-confirm', tier: 'danger' };
      return { status: 'done', output: 'done', exitCode: 0 };
    },
    adapter: { requestConfirm: async () => (++asked === 1 ? { decision: 'edit', cmd: 'apt-get purge -y nginx' } : { decision: 'run' }) },
  });
  await runAgentTurn(ctx);
  assert.equal(asked, 2);
  assert.deepEqual(execs.map((e) => e.confirmedTier ?? null), [null, 'normal', 'danger']);
  assert.match(chats[1].messages.at(-1).content, /^实际执行：apt-get purge -y nginx\n退出码 0/);
});

test('sudo 密码：不进历史与请求，记住后同会话复用，密码错误时清缓存重问', async () => {
  const cache = new Map();
  const prompts = [];
  const { ctx, thread, chats, execs } = harness({
    rounds: [{ toolCalls: [call('a', 'exec', { cmd: 'sudo ls' }), call('b', 'exec', { cmd: 'sudo id' })] }, { content: 'ok' }],
    sudoCache: cache,
    onExec: (req) => {
      if (!req.sudoPassword) return { status: 'needs-sudo-password', host: 'h' };
      if (req.sudoPassword === 'bad') return { status: 'needs-sudo-password', host: 'h', error: 'sudo 密码不正确' };
      return { status: 'done', output: 'root', exitCode: 0 };
    },
    adapter: { requestSudoPassword: async (p) => { prompts.push(p.error || ''); return prompts.length === 1 ? { password: 'bad', remember: true } : { password: 's3cret!', remember: true }; } },
  });
  await runAgentTurn(ctx);
  assert.deepEqual(prompts, ['', 'sudo 密码不正确'], '第二条命令命中缓存，不再弹框');
  assert.equal(cache.get('s1'), 's3cret!');
  assert.equal(execs.filter((e) => e.args.cmd === 'sudo id').length, 2);
  const dump = JSON.stringify({ h: thread.history, c: chats });
  assert.ok(!dump.includes('s3cret!') && !dump.includes('"bad"'), '密码不得进入历史或模型请求');
});

test('停止：立即取消运行中的远端命令，补齐未决结果', async () => {
  const ac = new AbortController();
  let release;
  const { ctx, thread, cancels, chats } = harness({
    rounds: [{ toolCalls: [call('a', 'exec', { cmd: 'apt-get install -y x' }), call('b', 'exec', { cmd: 'ls' })] }],
    signal: ac.signal,
    onExec: () => new Promise((r) => { release = r; }),
  });
  const p = runAgentTurn(ctx);
  await new Promise((r) => setTimeout(r, 10));
  ac.abort();
  assert.deepEqual(cancels, ['run1'], '中止时立刻取消，不等命令自己结束');
  release({ status: 'aborted', output: 'partial', note: '可执行 dpkg --configure -a' });
  const r = await p;
  assert.equal(r.status, 'aborted');
  assert.equal(chats.length, 1);
  assertPaired(thread.history);
  assert.match(thread.history.find((m) => m.toolCallId === 'a').content, /已被用户中止。可执行 dpkg --configure -a/);
  assert.equal(thread.history.find((m) => m.toolCallId === 'b').content, '用户已中止');
});

test('停止也会结束等待中的确认卡', async () => {
  const ac = new AbortController();
  const { ctx, thread } = harness({
    rounds: [{ toolCalls: [call('a', 'exec', { cmd: 'rm -rf /x' })] }],
    signal: ac.signal,
    onExec: () => ({ status: 'needs-confirm', tier: 'danger' }),
    adapter: { requestConfirm: () => new Promise(() => {}) },
  });
  const p = runAgentTurn(ctx);
  setTimeout(() => ac.abort(), 10);
  assert.equal((await p).status, 'aborted');
  assertPaired(thread.history);
});

test('停止：并发的多个只读工具全部取消，不只取消最后一个', async () => {
  const ac = new AbortController();
  const pending = [];
  const { ctx, thread, cancels } = harness({
    rounds: [{ toolCalls: [call('a', 'read_file', { path: '/a' }), call('b', 'read_file', { path: '/b' })] }],
    signal: ac.signal,
    onExec: () => new Promise((resolve) => { pending.push(resolve); }),
  });
  const p = runAgentTurn(ctx);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(pending.length, 2, '两个只读工具同时在途');
  ac.abort();
  assert.deepEqual([...cancels].sort(), ['run1', 'run2'], '停止必须取消全部活跃工具');
  for (const resolve of pending) resolve({ status: 'aborted', output: 'partial' });
  const r = await p;
  assert.equal(r.status, 'aborted');
  assertPaired(thread.history);
});

test('模型不支持工具：标记线程并以无工具重发', async () => {
  let flagged = 0;
  const err = Object.assign(new Error('nope'), { code: 'tools_unsupported' });
  const { ctx, thread, chats } = harness({ rounds: [err, { content: '普通回答' }], adapter: { onToolsUnsupported: () => flagged++ } });
  const r = await runAgentTurn(ctx);
  assert.equal(r.status, 'done');
  assert.equal(flagged, 1);
  assert.equal(thread.toolsCapable, false);
  assert.deepEqual(chats.map((c) => c.tools === null), [false, true]);
});

test('其他请求错误原样返回，不当成中止', async () => {
  const { ctx } = harness({ rounds: [new Error('HTTP 500')] });
  assert.deepEqual(await runAgentTurn(ctx), { status: 'error', error: 'HTTP 500', steps: [] });
});

test('没有步数上限：一个回合里连续执行多少条命令都不打断、不询问', async () => {
  const many = Array.from({ length: 40 }, (_, i) => call('c' + i, 'host_info', {}));
  let asked = 0;
  const { ctx, thread, execs } = harness({
    rounds: [{ toolCalls: many }, { content: '完' }],
    adapter: { confirmContinue: async () => { asked++; return true; } },
  });
  const r = await runAgentTurn(ctx);
  assert.equal(r.status, 'done');
  assert.equal(asked, 0, '不再弹「是否继续」');
  assert.equal(execs.length, 40, '全部步骤照常执行');
  assertPaired(thread.history);
});

test('非法参数与未知工具：报错回填，循环继续', async () => {
  const ended = [];
  const { ctx, chats, execs } = harness({
    rounds: [{ toolCalls: [{ id: 'x', name: 'exec', arguments: '{bad' }, call('y', 'format_disk', {}), call('z', 'exec', { cmd: 'uptime' })] }, { content: 'ok' }],
    adapter: { stepEnd: (step, res) => ended.push({ tool: step.tool, status: res.status }) },
  });
  await runAgentTurn(ctx);
  const results = chats[1].messages.filter((m) => m.role === 'tool').map((m) => m.content);
  assert.match(results[0], /不是合法 JSON/);
  assert.match(results[1], /未知工具：format_disk/);
  // 三步都各自收口（错误行由 stepEnd 就地渲染），只有合法的那条真正下发到后端
  assert.deepEqual(ended.map((e) => e.tool), ['exec', 'format_disk', 'exec']);
  assert.deepEqual(execs.map((e) => e.args.cmd), ['uptime']);
});

test('P6 buildHostSystemPrompt：注入范围内主机元数据与本条消息 @ 引用线索（F16/F17/L4）', () => {
  const prompt = buildHostSystemPrompt({
    hostName: 'web-prod-01',
    user: 'root',
    isRoot: true,
    execMode: 'auto',
    scopeHosts: [
      { hostKey: 'h-web-01', name: 'web-prod-01', group: '生产环境', address: '10.0.1.11 · root' },
      { hostKey: 'h-db-02', name: 'db-prod-02', group: '生产环境', address: '10.0.1.12 · postgres' },
    ],
    mentions: [{ hostKey: 'h-db-02', label: 'db-prod-02' }],
  });
  assert.match(prompt, /web-prod-01.*生产环境.*10\.0\.1\.11/);
  assert.match(prompt, /db-prod-02.*生产环境.*10\.0\.1\.12/);
  assert.match(prompt, /用户在当前消息中通过 @ 明确点名了以下范围内主机：@db-prod-02/);
  assert.match(prompt, /严禁连接或操作上述允许范围之外的任何主机/);
});

test('P6 越界硬拦截：第 1 次触发 onOutOfScope 告警回填，连续第 2 次越界自动中止整轮执行（F21/F23/C1）', async () => {
  const oobEvents = [];
  const { ctx, thread, chats } = harness({
    rounds: [
      { toolCalls: [call('c1', 'exec', { cmd: 'cat /etc/shadow', host: 'bastion-jump-01' })] },
      { toolCalls: [call('c2', 'exec', { cmd: 'hostname', host: 'bastion-jump-01' })] },
      { content: '不应该走到第三轮' },
    ],
    onExec: (req) => ({
      status: 'error',
      code: 'out_of_scope',
      message: `越界拒绝：主机 ${req.args.host} 不在允许范围内`,
    }),
    adapter: {
      onOutOfScope: (info) => oobEvents.push({ count: info.count, max: info.max, host: info.args.host }),
    },
  });
  const r = await runAgentTurn(ctx);
  assert.equal(r.status, 'aborted', '连续 2 次越界应自动中止本轮');
  assert.equal(chats.length, 2, '第 2 次越界后立即跳出循环，不发起第 3 轮模型请求');
  assert.deepEqual(oobEvents, [
    { count: 1, max: 2, host: 'bastion-jump-01' },
    { count: 2, max: 2, host: 'bastion-jump-01' },
  ]);
  assertPaired(thread.history);
});

test('P6 确认卡临时改派目标主机：在确认卡将主机从 web-prod-01 改派为 db-prod-02 后按新主机执行（B1/F15）', async () => {
  const stepUpdates = [];
  const { ctx, execs } = harness({
    rounds: [
      { toolCalls: [call('c1', 'exec', { cmd: 'systemctl restart nginx', host: 'web-prod-01' })] },
      { content: '已在 db-prod-02 执行完成' },
    ],
    onExec: (req) => (req.confirmed
      ? { status: 'done', output: 'restarted', exitCode: 0, decision: 'confirmed', host: req.args.host }
      : { status: 'needs-confirm', tier: 'normal', reasons: ['修改服务状态'], host: req.args.host }),
    adapter: {
      stepUpdate: (s) => stepUpdates.push({ hostName: s.hostName, hostKey: s.hostKey }),
      requestConfirm: async () => ({
        decision: 'run',
        host: 'db-prod-02',
        hostKey: 'h-db-02',
      }),
    },
  });
  ctx.scopeHosts = [
    { hostKey: 'h-web-01', name: 'web-prod-01' },
    { hostKey: 'h-db-02', name: 'db-prod-02' },
  ];
  const r = await runAgentTurn(ctx);
  assert.equal(r.status, 'done');
  assert.equal(execs[0].args.host, 'web-prod-01');
  assert.equal(execs[1].args.host, 'db-prod-02');
  assert.ok(stepUpdates.some((u) => u.hostName === 'db-prod-02' && u.hostKey === 'h-db-02'));
});

// ---------------------------------------------------------------
// P0 多主机：批量确认 / prod 独立确认 / 只读并发 / sudo 缓存隔离
// ---------------------------------------------------------------

test('批量确认：同一命令在多台非 prod 主机合并一张卡，取消的主机按跳过收束', async () => {
  const batches = [];
  const confirms = [];
  const { ctx, chats, execs } = harness({
    rounds: [{
      toolCalls: [
        call('a', 'exec', { cmd: 'uptime', host: 'dev-1' }),
        call('b', 'exec', { cmd: 'uptime', host: 'dev-2' }),
        call('c', 'exec', { cmd: 'uptime', host: 'dev-3' }),
      ],
    }, { content: 'ok' }],
    scopeHosts: [
      { name: 'dev-1', tags: ['dev'] },
      { name: 'dev-2', tags: ['dev'] },
      { name: 'dev-3', tags: ['dev'] },
    ],
    onExec: (req) => (req.confirmed
      ? { status: 'done', output: 'up', exitCode: 0, decision: 'confirmed' }
      : { status: 'needs-confirm', tier: 'normal' }),
    adapter: {
      requestBatchConfirm: async (p) => { batches.push(p); return { decision: 'run', hosts: ['dev-1', 'dev-3'] }; },
      requestConfirm: async () => { confirms.push(1); return { decision: 'run' }; },
    },
  });
  await runAgentTurn(ctx);
  assert.equal(batches.length, 1, '同一命令跨 3 台非 prod 主机合并为一张批量卡');
  assert.equal(batches[0].cmd, 'uptime');
  assert.deepEqual([...batches[0].hosts].sort(), ['dev-1', 'dev-2', 'dev-3']);
  assert.equal(confirms.length, 0, '批量卡确认后不再逐台弹确认卡');
  assert.deepEqual(execs.filter((e) => e.confirmed).map((e) => e.args.host).sort(), ['dev-1', 'dev-3']);
  const results = chats[1].messages.filter((m) => m.role === 'tool');
  assert.equal(results.length, 3);
  assert.match(results[1].content, /用户拒绝执行该命令/, '批量卡上取消的主机回填为跳过');
  assertPaired(ctx.thread.history);
});

test('prod 主机命令不打包：任何一台是 prod 就逐台独立确认', async () => {
  const batches = [];
  const confirms = [];
  const { ctx, execs } = harness({
    rounds: [{
      toolCalls: [
        call('a', 'exec', { cmd: 'systemctl status nginx', host: 'web-prod-01' }),
        call('b', 'exec', { cmd: 'systemctl status nginx', host: 'dev-1' }),
      ],
    }, { content: 'ok' }],
    scopeHosts: [
      { name: 'web-prod-01', tags: ['prod'] },
      { name: 'dev-1', tags: ['dev'] },
    ],
    onExec: (req) => (req.confirmed
      ? { status: 'done', output: 'active', exitCode: 0, decision: 'confirmed' }
      : { status: 'needs-confirm', tier: 'normal' }),
    adapter: {
      requestBatchConfirm: async (p) => { batches.push(p); return { decision: 'run', hosts: p.hosts }; },
      requestConfirm: async (p) => { confirms.push(p.step?.hostName || p.cmd); return { decision: 'run' }; },
    },
  });
  await runAgentTurn(ctx);
  assert.equal(batches.length, 0, '含 prod 的组严禁打包');
  assert.equal(confirms.length, 2, 'prod 与普通主机各自独立确认');
  assert.equal(execs.filter((e) => e.confirmed).length, 2);
});

test('只读工具并发上限 5，结果按调用顺序回填', async () => {
  let inflight = 0;
  let peak = 0;
  const toolCalls = Array.from({ length: 6 }, (_, i) => call('r' + i, 'read_file', { path: '/f' + i }));
  const { ctx, chats } = harness({
    rounds: [{ toolCalls }, { content: 'ok' }],
    onExec: async (req) => {
      inflight += 1;
      peak = Math.max(peak, inflight);
      await new Promise((r) => setTimeout(r, 5));
      inflight -= 1;
      return { status: 'done', output: 'file ' + req.args.path, exitCode: 0 };
    },
  });
  await runAgentTurn(ctx);
  assert.equal(peak, 5, '只读并发上限 5');
  const results = chats[1].messages.filter((m) => m.role === 'tool');
  assert.deepEqual(results.map((r) => (/file \/f(\d)/.exec(r.content) || [])[1]), ['0', '1', '2', '3', '4', '5'],
    '结果仍按调用顺序回填');
});

test('sudo 缓存按目标主机会话隔离（B-4）：两台主机各问一次，互不串用', async () => {
  const cache = new Map();
  const prompts = [];
  const { ctx } = harness({
    rounds: [{
      toolCalls: [
        call('a', 'exec', { cmd: 'sudo ls', host: 'dev-1' }),
        call('b', 'exec', { cmd: 'sudo id', host: 'dev-2' }),
      ],
    }, { content: 'ok' }],
    sudoCache: cache,
    scopeHosts: [{ name: 'dev-1', tags: ['dev'] }, { name: 'dev-2', tags: ['dev'] }],
    sessionIdForHost: (h) => (String(h).includes('dev-1') ? 'sess-1' : (String(h).includes('dev-2') ? 'sess-2' : null)),
    onExec: (req) => (req.sudoPassword
      ? { status: 'done', output: 'root', exitCode: 0 }
      : { status: 'needs-sudo-password', host: req.args.host }),
    adapter: {
      requestSudoPassword: async (p) => { prompts.push(p.host); return { password: 'pw', remember: true }; },
    },
  });
  await runAgentTurn(ctx);
  assert.deepEqual(prompts, ['dev-1', 'dev-2'], '两台主机各自弹一次 sudo，不串用缓存');
  assert.equal(cache.get('sess-1'), 'pw');
  assert.equal(cache.get('sess-2'), 'pw');
});

test('批量确认卡等待期间中止:按「已中止」收束,不写成「已跳过」', async () => {
  const audits = [];
  const steps = [];
  const controller = new AbortController();
  const { ctx } = harness({
    rounds: [{
      toolCalls: [
        call('a', 'exec', { cmd: 'uptime', host: 'dev-1' }),
        call('b', 'exec', { cmd: 'uptime', host: 'dev-2' }),
      ],
    }, { content: 'ok' }],
    scopeHosts: [{ name: 'dev-1', tags: ['dev'] }, { name: 'dev-2', tags: ['dev'] }],
    signal: controller.signal,
    onExec: (req) => (req.confirmed
      ? { status: 'done', output: 'up', exitCode: 0 }
      : { status: 'needs-confirm', tier: 'normal' }),
    adapter: {
      // 用户在中止按钮上点了停止:确认卡应把它当「中止」而不是「跳过」。
      requestBatchConfirm: async () => { controller.abort(); return { decision: 'abort' }; },
      audit: (entry) => audits.push(entry),
      stepStart: (step) => steps.push(step),
    },
  });
  await runAgentTurn(ctx);

  assert.ok(audits.length >= 2);
  assert.ok(audits.every((a) => a.decision === 'aborted'), '中止不写进审计的 skipped');
  assert.ok(steps.every((s) => s.status === 'aborted'), '步骤行收成「已中止」而不是「已跳过」');
});

test('B-4 sudo 缓存跟随确认卡改派后的目标主机,不沿用旧主机的会话', async () => {
  const cache = new Map();
  const { ctx, execs } = harness({
    rounds: [{ toolCalls: [call('a', 'exec', { cmd: 'sudo ls', host: 'dev-1' })] }, { content: 'ok' }],
    sudoCache: cache,
    scopeHosts: [{ name: 'dev-1', tags: ['dev'] }, { name: 'dev-2', tags: ['dev'] }],
    sessionIdForHost: (h) => ({
      'dev-1': 'sess-1', 'dev-2': 'sess-2',
    }[String(h || '').replace(/^@/, '').trim()] || null),
    onExec: (req) => {
      if (req.sudoPassword) return { status: 'done', output: 'root', exitCode: 0 };
      if (req.confirmed) return { status: 'needs-sudo-password', host: req.args.host };
      // 首轮判定:回执带的是旧主机(dev-1)的会话 id
      return { status: 'needs-confirm', tier: 'normal', sessionId: 'sess-1' };
    },
    adapter: {
      requestConfirm: async () => ({ decision: 'run', host: 'dev-2', hostKey: 'dev-2' }),
      requestSudoPassword: async () => ({ password: 'pw', remember: true }),
    },
  });
  await runAgentTurn(ctx);

  assert.equal(cache.get('sess-2'), 'pw', '密码记在改派后的主机会话上');
  assert.equal(cache.get('sess-1'), undefined, '不会串到旧主机的缓存');
  assert.deepEqual(execs.at(-1).args.host, 'dev-2');
});

test('B-4 批量卡带预检回执 + 逐台改派:sudo 密码不落旧主机的会话键', async () => {
  const cache = new Map();
  const { ctx } = harness({
    rounds: [{
      toolCalls: [
        call('a', 'exec', { cmd: 'sudo ls', host: 'dev-1' }),
        call('b', 'exec', { cmd: 'sudo ls', host: 'dev-2' }),
      ],
    }, { content: 'ok' }],
    sudoCache: cache,
    scopeHosts: [{ name: 'dev-1', tags: ['dev'] }, { name: 'dev-2', tags: ['dev'] }],
    sessionIdForHost: (h) => ({
      'dev-1': 'sess-1', 'dev-2': 'sess-2',
    }[String(h || '').replace(/^@/, '').trim()] || null),
    onExec: (req) => {
      if (req.sudoPassword) return { status: 'done', output: 'root', exitCode: 0 };
      if (req.confirmed) return { status: 'needs-sudo-password', host: req.args.host };
      // 批量预检:每台回执都带自己旧主机的 sessionId(dev-1 → sess-1)
      return { status: 'needs-confirm', tier: 'normal', sessionId: String(req.args.host).includes('dev-1') ? 'sess-1' : 'sess-2' };
    },
    adapter: {
      // 批量卡上「逐台确认」:各走各的确认卡,第一台改派到 dev-2。
      requestBatchConfirm: async () => ({ decision: 'each' }),
      requestConfirm: async (p) => (p.step.hostName === 'dev-1'
        ? { decision: 'run', host: 'dev-2', hostKey: 'dev-2' }
        : { decision: 'skip' }),
      requestSudoPassword: async () => ({ password: 'pw', remember: true }),
    },
  });
  await runAgentTurn(ctx);

  assert.equal(cache.get('sess-2'), 'pw', '改派后按新主机的会话记密码');
  assert.equal(cache.get('sess-1'), undefined, '预检回执里的旧 sessionId 不能抢占缓存键');
});

// ---------------------------------------------------------------
// P2 · edit_file：Diff 预览 → 人工确认 → 校验 SHA256 写入；多机禁止打包
// ---------------------------------------------------------------

test('edit_file schema：单机与多机工具集都注册，多机版带 host 参数', async () => {
  const { AI_AGENT_TOOLS, AI_AGENT_TOOLS_MULTI, AI_EDIT_TOOL } = await import('../src/shared/ai-tools-schema.js');
  assert.equal(AI_EDIT_TOOL, 'edit_file');
  const single = AI_AGENT_TOOLS.find((t) => t.name === 'edit_file');
  assert.ok(single, '单机工具集必须包含 edit_file');
  assert.deepEqual(single.parameters.required, ['path']);
  assert.ok(single.parameters.properties.search && single.parameters.properties.startLine);
  const multi = AI_AGENT_TOOLS_MULTI.find((t) => t.name === 'edit_file');
  assert.ok(multi?.parameters.properties.host, '多机版 edit_file 必须能带 host');
  assert.match(multi.description, /分别调用|逐台|严禁/);
  // exec 之外的所有主机工具都必须带 host（收口在 withHostParam）
  assert.ok(AI_AGENT_TOOLS_MULTI.every((t) => t.name === 'exec' || t.parameters.properties.host));
});

test('buildHostSystemPrompt：注入运维备注，多机要求按主机对齐 Markdown 对比表', () => {
  const scopeHosts = [
    { name: 'prod-web-01', tags: ['prod'], opsNote: '生产主网关，改 nginx 先 nginx -t\n避开 19:00 流量峰' },
    { name: 'db-01', tags: ['db'] },
  ];
  const p = buildHostSystemPrompt({
    hostName: 'prod-web-01', os: 'Ubuntu 22.04', execMode: 'manual', scopeHosts,
    linkedHosts: ['prod-web-01', 'db-01'],
  });
  assert.ok(p.includes('运维备注：生产主网关'), 'scope 摘要必须注入 opsNote');
  assert.ok(p.includes('避开 19:00 流量峰'), '多行备注应压成单行注入而不是丢弃');
  assert.ok(p.includes('硬约束'), '生产主机的运维备注必须升级为硬约束');
  assert.ok(p.includes('Markdown 对比表'), '多机汇总默认输出对比表');
  assert.ok(p.includes('✓ 成功') && p.includes('⚠ 跳过') && p.includes('✕ 不可达'), '状态列取值固定');
  assert.ok(p.includes('逐台调用 edit_file'), '多机修改必须逐台独立审阅');
  // 单机不应出现多机对比表要求
  const single = buildHostSystemPrompt({ hostName: 'x', scopeHosts: [{ name: 'x', opsNote: '小备注' }] });
  assert.ok(single.includes('运维备注：小备注'));
  assert.ok(!single.includes('Markdown 对比表'));
});

test('edit_file：预览 → 确认 → 校验写入，落定后回调 onEditWritten', async () => {
  const written = [];
  const confirms = [];
  const harnessResult = harness({
    rounds: [
      { content: '', toolCalls: [call('c1', 'edit_file', { path: '/etc/nginx/nginx.conf', search: '1024', replace: '4096' })] },
      { content: '已改好' },
    ],
    onExec: (req, n) => {
      if (req.tool !== 'edit_file') return { status: 'done', output: 'ok' };
      // stage 只在请求顶层：args.stage 存在就是协议错位，直接失败（这才是真实 Rust 的行为）。
      if (req.stage === 'preview') {
        return {
          status: 'needs-confirm', path: '/etc/nginx/nginx.conf', mode: '0644',
          oldSha: 'oldsha', newSha: 'newsha', backup: '/etc/nginx/nginx.conf.bak',
          added: 1, removed: 1, diff: [{ kind: 'del', ln: 4, text: '1024' }, { kind: 'add', ln: 4, text: '4096' }],
        };
      }
      return {
        status: 'done', path: '/etc/nginx/nginx.conf', writtenSha: 'newsha',
        previousSha: 'oldsha', mode: '0644', backup: '/etc/nginx/nginx.conf.bak',
        output: '已写入',
      };
    },
    adapter: {
      requestDiffConfirm: async (p) => {
        confirms.push(p);
        return { decision: 'run' };
      },
      stepWritten: (s, res) => written.push(res),
    },
  });
  // runAgentTurn 的 ctx 需要 onEditWritten，harness 的 ...rest 透传
  harnessResult.ctx.onEditWritten = ({ res }) => written.push(res);
  await runAgentTurn(harnessResult.ctx);

  const callsReq = harnessResult.execs.filter((e) => e.tool === 'edit_file');
  assert.equal(callsReq.length, 2, '必须先预览再写入');
  assert.equal(callsReq[0].stage, 'preview');
  assert.equal(callsReq[1].stage, 'apply');
  assert.ok(!('stage' in callsReq[0].args) && !('stage' in callsReq[1].args), 'stage 不得塞进 args');
  assert.equal(callsReq[1].expectedOldSha, 'oldsha');
  assert.equal(callsReq[1].expectedNewSha, 'newsha');
  assert.equal(confirms.length, 1, '写盘前必须有且只有一张审阅卡');
  assert.equal(written.length, 2, 'stepWritten 与 onEditWritten 都要收到落定结果');
  const toolMsg = harnessResult.thread.history.find((m) => m.role === 'tool');
  assert.ok(String(toolMsg.content).includes('路径 /etc/nginx/nginx.conf'));
  assertPaired(harnessResult.thread.history);
});

test('edit_file：用户跳过则不写入，也不会自动重试', async () => {
  const h = harness({
    rounds: [
      { content: '', toolCalls: [call('c1', 'edit_file', { path: '/etc/redis.conf', startLine: 3, endLine: 3, content: 'port 6380' })] },
      { content: '好的' },
    ],
    onExec: (req) => (req.stage === 'preview'
      ? { status: 'needs-confirm', path: '/etc/redis.conf', mode: '0600', oldSha: 'a', newSha: 'b', backup: '/etc/redis.conf.bak', diff: [] }
      : { status: 'error', code: 'failed', message: '不应写入' }),
    adapter: { requestDiffConfirm: async () => ({ decision: 'skip' }) },
  });
  await runAgentTurn(h.ctx);
  const editCalls = h.execs.filter((e) => e.tool === 'edit_file');
  assert.equal(editCalls.length, 1, '跳过之后不能再发 apply');
  assert.equal(editCalls[0].stage, 'preview');
  const msg = h.thread.history.find((m) => m.role === 'tool');
  assert.match(String(msg.content), /拒绝写入/);
});

test('工具轮次软上限：默认防无限循环并在用户确认后可续跑', async () => {
  const infinite = () => ({ toolCalls: [call('c' + Math.random(), 'host_info', {})] });
  let maxNotified = 0;
  const h1 = harness({
    rounds: [infinite, infinite, infinite, infinite],
    maxRounds: 2,
    adapter: { onMaxRoundsReached: () => { maxNotified += 1; } },
  });
  const r1 = await runAgentTurn(h1.ctx);
  assert.equal(r1.status, 'max_rounds', '超过 maxRounds 且未确认继续时应自动暂停');
  assert.equal(h1.execs.length, 2, '只应执行 2 轮工具调用');
  assert.equal(maxNotified, 1);
  assertPaired(h1.thread.history);

  // 用户在软上限确认继续后可完成剩余轮次
  let confirmCalls = 0;
  const h2 = harness({
    rounds: [infinite, infinite, infinite, { content: '完成' }],
    maxRounds: 2,
    adapter: { confirmContinueRounds: async () => { confirmCalls += 1; return true; } },
  });
  const r2 = await runAgentTurn(h2.ctx);
  assert.equal(r2.status, 'done');
  assert.equal(confirmCalls, 1);
  assert.equal(h2.execs.length, 3);
  assertPaired(h2.thread.history);

  // 确认弹窗挂起期间点击停止（AbortController.abort），回合必须立即中止而非卡死
  const ctrl = new AbortController();
  const h3 = harness({
    rounds: [infinite, infinite, infinite],
    maxRounds: 1,
    signal: ctrl.signal,
    adapter: {
      confirmContinueRounds: () => new Promise(() => {
        setTimeout(() => ctrl.abort(), 5);
      }),
    },
  });
  const r3 = await runAgentTurn(h3.ctx);
  assert.equal(r3.status, 'aborted', '等待继续确认期间中止必须立刻结束回合');
  assert.equal(h3.execs.length, 1);
  assertPaired(h3.thread.history);
});
