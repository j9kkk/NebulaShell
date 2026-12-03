// 主机选择器「数据层」的行为测试:这里加载真实的 ai-agent-run.js,只把界面、连接池与
// 对话模块换成桩,断言打在真实的 getTargetMenuData / targetMenuHandlers 上。
// 守住三件事:标签搜索在数据层就命中(不能等渲染层再匹配)、「已连接 (N)」与它点下去
// 实际加入的范围同源、禁止 AI 的主机在任何入口都进不了范围。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { hostMatchesQuery, hostSearchText } from '../src/shared/ai-host-search.js';

async function loadModule(rel, context) {
  return new vm.SourceTextModule(await readFile(new URL(rel, import.meta.url), 'utf8'), { context });
}

async function evaluate(module, context, linkMap = {}) {
  await module.link((specifier) => {
    if (linkMap[specifier]) return linkMap[specifier];
    throw new Error('unexpected import: ' + specifier);
  });
  await module.evaluate();
  return module.namespace;
}

/// thread.scope 就是连接池的引用清单(与 ai-links 的真实语义一致):
/// link 进来占一个 key,unlink 摘掉,clear 清空。桩只记调用、不做 IO。
function installLinkStubs(context, { state, thread, linkCalls }) {
  const linkMod = new vm.SyntheticModule(
    ['clearThreadLinks', 'linkHost', 'linkHosts', 'linkedSessionIds', 'linksForThread', 'reviveLink', 'unlinkHost'],
    function () {
      const scopeOf = (t) => (Array.isArray(t?.scope) ? t.scope : (t.scope = []));
      const add = (t, key) => { linkCalls.push({ op: 'link', key }); if (!scopeOf(t).includes(key)) scopeOf(t).push(key); };
      const remove = (t, key) => {
        linkCalls.push({ op: 'unlink', key });
        const list = scopeOf(t);
        const idx = list.indexOf(key);
        if (idx >= 0) list.splice(idx, 1);
      };
      this.setExport('linkHost', async (t, key) => { add(t, key); return { ok: true }; });
      this.setExport('linkHosts', async (t, keys) => (keys || []).map((key) => {
        add(t, key);
        return { hostId: key, ok: true };
      }));
      this.setExport('unlinkHost', async (t, key) => { remove(t, key); });
      this.setExport('clearThreadLinks', async (t) => { linkCalls.push({ op: 'clear' }); if (t) t.scope = []; return 0; });
      this.setExport('reviveLink', async () => ({ ok: true }));
      this.setExport('linkedSessionIds', () => []);
      this.setExport('linksForThread', (t) => (Array.isArray(t?.scope) ? t.scope : [])
        .map((key) => state.aiLinks?.get(key))
        .filter(Boolean));
    },
    { context },
  );
  return linkMod;
}

async function setup({ hosts = [], sessions = [], activeId = null, links = [], thread = null } = {}) {
  const state = {
    hosts,
    sessions: new Map(sessions.map((s) => [s.id, s])),
    activeId: activeId ?? sessions[0]?.id ?? null,
    settings: {
      ai: { provider: 'custom', protocol: 'openai', baseUrl: 'https://saved.example/v1', model: 'm1', models: ['m1'], apiKeySet: true },
    },
    aiLinks: new Map(links.map((l) => [l.hostKey || l.hostId, l])),
    aiThreads: new Map(),
  };
  const toasts = [];
  const linkCalls = [];
  const refreshCalls = [];
  const context = vm.createContext({ console, Date, performance, setTimeout, clearTimeout });

  const core = new vm.SyntheticModule(['$', 'api', 'state', 'toast', 'askConfirm'], function () {
    this.setExport('$', () => null);
    this.setExport('api', async (_channel, payload) => ({ requestId: payload?.requestId }));
    this.setExport('state', state);
    this.setExport('toast', (message, type) => toasts.push({ message, type }));
    this.setExport('askConfirm', async () => true);
  }, { context });

  const agent = new vm.SyntheticModule(['buildHostSystemPrompt', 'runAgentTurn'], function () {
    this.setExport('buildHostSystemPrompt', () => '');
    this.setExport('runAgentTurn', async () => {});
  }, { context });

  const agentUi = new vm.SyntheticModule(
    ['closeTargetMenu', 'createAgentAdapter', 'createAiNoticeElement', 'renderTargetMenu', 'updateModePicker', 'updateTargetBar'],
    function () {
      this.setExport('closeTargetMenu', () => {});
      this.setExport('createAgentAdapter', () => ({}));
      this.setExport('createAiNoticeElement', () => ({}));
      this.setExport('renderTargetMenu', () => {});
      this.setExport('updateModePicker', () => {});
      this.setExport('updateTargetBar', () => {});
    },
    { context },
  );

  const composer = new vm.SyntheticModule(['getComposerChips', 'refreshComposerChipsScope', 'removeOutChips'], function () {
    this.setExport('getComposerChips', () => []);
    this.setExport('refreshComposerChipsScope', () => ({ outCount: 0, outLabels: [] }));
    this.setExport('removeOutChips', () => {});
  }, { context });

  const terminal = new vm.SyntheticModule(['readTerminalLines'], function () {
    this.setExport('readTerminalLines', () => '');
  }, { context });

  const ai = new vm.SyntheticModule([
    'activeAiThread', 'aiRequest', 'aiSend', 'aiStickScroll', 'appendToThreadView', 'beginAiTurn',
    'clearBubbleState', 'endAiTurn', 'focusAiInput', 'markBubblePending', 'messageEntryOf',
    'recordThreadEntry', 'refreshThreadScopeChips', 'refreshThreadUi', 'renderAiMessage',
    'scheduleThreadPersist', 'setAiBusy', 'threadBusy', 'trimAiHistory',
  ], function () {
    this.setExport('activeAiThread', () => thread);
    this.setExport('aiRequest', async () => {});
    this.setExport('aiSend', async () => {});
    this.setExport('aiStickScroll', () => {});
    this.setExport('appendToThreadView', () => {});
    this.setExport('beginAiTurn', () => {});
    this.setExport('clearBubbleState', () => {});
    this.setExport('endAiTurn', () => {});
    this.setExport('focusAiInput', () => {});
    this.setExport('markBubblePending', () => {});
    this.setExport('messageEntryOf', (text, opts) => ({ kind: 'message', role: opts?.role || 'user', text }));
    this.setExport('recordThreadEntry', (t, entry) => {
      if (t && Array.isArray(t.entries)) t.entries.push(entry);
      return entry;
    });
    this.setExport('refreshThreadScopeChips', () => refreshCalls.push('chips'));
    this.setExport('refreshThreadUi', () => refreshCalls.push('ui'));
    this.setExport('renderAiMessage', () => {});
    this.setExport('scheduleThreadPersist', () => {});
    this.setExport('setAiBusy', () => {});
    this.setExport('threadBusy', () => false);
    this.setExport('trimAiHistory', (h) => h);
  }, { context });

  const linkMod = installLinkStubs(context, { state, thread, linkCalls });
  const scope = await loadModule('../src/shared/ai-scope.js', context);
  const scopeNs = await evaluate(scope, context);
  const targetState = await loadModule('../src/shared/ai-target-state.js', context);
  const targetStateNs = await evaluate(targetState, context, { './ai-scope.js': scope });
  const toolsSchema = await loadModule('../src/shared/ai-tools-schema.js', context);
  const toolsSchemaNs = await evaluate(toolsSchema, context);
  const hostSearch = await loadModule('../src/shared/ai-host-search.js', context);
  const hostSearchNs = await evaluate(hostSearch, context);

  const run = await loadModule('../src/modules/ai-agent-run.js', context);
  const runNs = await evaluate(run, context, {
    './core.js': core,
    './ai-agent.js': agent,
    '../shared/ai-target-state.js': targetState,
    './ai-agent-ui.js': agentUi,
    '../shared/ai-tools-schema.js': toolsSchema,
    '../shared/ai-host-search.js': hostSearch,
    './ai-composer.js': composer,
    './terminal.js': terminal,
    './ai-links.js': linkMod,
    './ai.js': ai,
  });
  return { run: runNs, state, thread, toasts, linkCalls, refreshCalls, scopeNs, targetStateNs, toolsSchemaNs, hostSearchNs };
}

/// 一台库主机(带标签),选择器里看到的是 name / 地址 / 目录 / 标签。
function host(id, name, address, tags = []) {
  return { id, name, host: address, username: 'root', tags };
}

function threadWith(scope = []) {
  return { id: 'th-1', scope: [...scope], history: [], execMode: 'manual' };
}

test('主机搜索口径:仅命中标签(不在名称/IP/目录里)也能搜到', () => {
  const item = { name: 'web-prod-01', address: '10.0.1.11 · root', group: '生产环境', tags: ['prod', 'nginx-edge'] };
  assert.ok(hostMatchesQuery(item, 'nginx-edge'), '标签词能命中');
  assert.ok(hostMatchesQuery(item, 'NGINX-EDGE'), '标签匹配大小写不敏感');
  assert.ok(hostMatchesQuery(item, '10.0.1.11'), 'IP 仍能命中');
  assert.ok(hostMatchesQuery(item, '生产'), '目录仍能命中');
  assert.ok(hostMatchesQuery(item, ''), '空查询恒命中');
  assert.ok(!hostMatchesQuery(item, 'staging'), '不相干的词不命中');
  assert.match(hostSearchText(item), /nginx-edge/);
});

test('getTargetMenuData:标签搜索在数据层就命中,不再被预过滤筛光', async () => {
  const hosts = [host('h1', 'web-prod-01', '10.0.1.11', ['prod', 'nginx-edge']), host('h2', 'cache-03', '10.0.1.12', ['cache'])];
  const { run } = await setup({ hosts, thread: threadWith([]) });

  run.setTargetMenuQuery('nginx-edge');
  const byTag = run.getTargetMenuData();
  assert.equal(byTag.hosts.length, 1, '只保留标签命中的那一台');
  assert.equal(byTag.hosts[0].hostId, 'h1');

  run.setTargetMenuQuery('cache');
  assert.deepEqual(run.getTargetMenuData().hosts.map((h) => h.hostId), ['h2'], '名称命中照旧');

  run.setTargetMenuQuery('');
  assert.equal(run.getTargetMenuData().hosts.length, 2, '清空搜索回到全量');
});

test('已连接 (N) 与点击结果同源:无头链接计入,禁止 AI 的主机不计入', async () => {
  const hosts = [
    host('h1', 'web-a', '10.0.0.1'),
    host('h2', 'cache-b', '10.0.0.2'),
    { ...host('h3', 'headless-c', '10.0.0.3'), aiAccess: 'deny' },
  ];
  const sessions = [{ id: 's1', status: 'connected', host: hosts[0] }];
  const links = [{ hostKey: 'h2', hostId: 'h2', status: 'connected' }];
  const thread = threadWith(['h2', 'h3']);
  const { run, linkCalls, state } = await setup({ hosts, sessions, activeId: 's1', links, thread });

  // 数据层统计:会话 h1 + 无头链接 h2(h3 是禁止 AI,渲染层会滤掉)
  const data = run.getTargetMenuData();
  assert.deepEqual(data.hosts.filter((h) => h.connected).map((h) => h.hostId).sort(), ['h1', 'h2']);

  await run.targetMenuHandlers().onSelectConnected();
  const scope = [...thread.scope].sort();
  assert.deepEqual(scope, ['h1', 'h2'], '点「已连接」把会话与无头链接一并加入,且不踢掉原有的');
  assert.ok(!scope.includes('h3'), '禁止 AI 的主机不进范围');
  assert.ok(linkCalls.some((c) => c.op === 'link' && c.key === 'h1'), '新加入的主机走 linkHost(s) 建链');
  assert.ok(!linkCalls.some((c) => c.op === 'link' && c.key === 'h3'), '禁止 AI 的主机不会被建链');
  assert.equal(state.sessions.get('s1').status, 'connected');
});

test('当前终端是禁止 AI 主机:保持原范围并提示,不静默清空', async () => {
  const hosts = [host('h1', 'web-a', '10.0.0.1'), { ...host('h4', 'locked-d', '10.0.0.4'), aiAccess: 'deny' }];
  const sessions = [{ id: 's4', status: 'connected', host: hosts[1] }];
  const thread = threadWith(['h1']);
  const { run, toasts, linkCalls } = await setup({ hosts, sessions, activeId: 's4', thread });

  await run.targetMenuHandlers().onSelectCurrentTerminal();
  assert.deepEqual(thread.scope, ['h1'], '原范围保持不变');
  assert.ok(!linkCalls.some((c) => c.op === 'link' && c.key === 'h4'), '不会给禁止 AI 的主机建链');
  assert.ok(toasts.some((t) => /已禁止 AI 访问/.test(t.message) && t.type === 'warn'), '给出明确提示');
});

test('onToggleHost 兜底:禁止 AI 的主机即使被程序化触发也不建链', async () => {
  const hosts = [host('h1', 'web-a', '10.0.0.1'), { ...host('h4', 'locked-d', '10.0.0.4'), aiAccess: 'deny' }];
  const thread = threadWith(['h1']);
  const { run, toasts, linkCalls } = await setup({ hosts, thread });

  await run.targetMenuHandlers().onToggleHost('h4');
  assert.deepEqual(thread.scope, ['h1'], '范围不变');
  assert.ok(!linkCalls.some((c) => c.op === 'link' && c.key === 'h4'), '不建链');
  assert.ok(toasts.some((t) => /已禁止 AI 访问/.test(t.message)), '提示原因');

  // 已经在范围里的(主机后来被标记为禁止 AI)仍允许关掉引用,否则摘不掉。
  thread.scope = ['h1', 'h4'];
  await run.targetMenuHandlers().onToggleHost('h4');
  assert.deepEqual(thread.scope, ['h1'], '已在范围内时允许摘除');
});
