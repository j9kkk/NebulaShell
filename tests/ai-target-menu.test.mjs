// 主机选择器「数据层」的行为测试:这里加载真实的 ai-agent-run.js,只把界面、连接池与
// 对话模块换成桩,断言打在真实的 getTargetMenuData / targetMenuHandlers 上。
// 守住三件事:标签搜索在数据层就命中(不能等渲染层再匹配)、「已连接 (N)」与它点下去
// 实际加入的范围同源、禁止 AI 的主机在任何入口都进不了范围。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { loadVmGraph } from './helpers/vm-graph.mjs';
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

/// thread.scope 就是连接池的引用清单(与 ai-links 的真实语义一致):link 进去占一个 key,
/// unlink 摘掉,clear 清空;池条目同时写进 state.aiLinks,因为 getTargetMenuData 的 7 态
/// 严格由连接池驱动,不能用测试自己的猜测代替。
function installLinkStubs(context, { state, linkCalls, connectFails = false, onRevive = null }) {
  const reviveStats = { active: 0, maxActive: 0 };
  const pool = () => (state.aiLinks ||= new Map());
  const entryFor = (key) => {
    const existing = pool().get(key);
    if (existing) return existing;
    const entry = {
      hostKey: key,
      hostId: key,
      status: 'connected',
      error: null,
      sessionId: 'ailink-' + key,
      refs: 0,
      latencyMs: 24,
    };
    pool().set(key, entry);
    return entry;
  };
  const linkMod = new vm.SyntheticModule(
    ['clearThreadLinks', 'getLinkState', 'aiLinkSession', 'linkHost', 'linkHosts',
      'linkedSessionIds', 'linksForThread', 'connectedAiHostKeys', 'probeConnectedLinks',
      'reviveLink', 'unlinkHost', 'beginThreadScopeChange', 'isThreadScopeTokenCurrent', 'threadAlive',
      'ensureScopeOwners'],
    function () {
      this.setExport('connectedAiHostKeys', () => [...pool().values()]
        .filter((e) => e.status === 'connected')
        .map((e) => e.hostKey));
      const scopeOf = (t) => (Array.isArray(t?.scope) ? t.scope : (t.scope = []));
      const add = (t, key) => {
        linkCalls.push({ op: 'link', key });
        if (connectFails) {
          pool().set(key, { hostKey: key, hostId: key, status: 'error', error: 'connect failed', sessionId: null, refs: 0 });
          return null;
        }
        const entry = entryFor(key);
        entry.refs = (entry.refs || 0) + 1;
        entry.status = 'connected';
        if (!scopeOf(t).includes(key)) scopeOf(t).push(key);
        return { hostId: key, ok: true };
      };
      const remove = (t, key) => {
        linkCalls.push({ op: 'unlink', key });
        const list = scopeOf(t);
        const idx = list.indexOf(key);
        if (idx >= 0) list.splice(idx, 1);
        const entry = pool().get(key);
        if (entry) {
          entry.refs = Math.max(0, (entry.refs || 0) - 1);
          if (!entry.refs) pool().delete(key);
        }
      };
      this.setExport('linkHost', async (t, key) => add(t, key));
      this.setExport('linkHosts', async (t, keys) => (keys || []).map((key) => add(t, key)).filter(Boolean));
      this.setExport('unlinkHost', async (t, key) => { remove(t, key); });
      this.setExport('clearThreadLinks', async (t) => {
        linkCalls.push({ op: 'clear' });
        for (const key of scopeOf(t)) {
          const entry = pool().get(key);
          if (entry) pool().delete(key);
        }
        if (t) t.scope = [];
        return 0;
      });
      const reviveImpl = async (t, key, opts) => {
        linkCalls.push({ op: 'revive', key, opts });
        reviveStats.active += 1;
        reviveStats.maxActive = Math.max(reviveStats.maxActive, reviveStats.active);
        try {
          // 让出一次微任务：并行重连时两台主机的 revive 会同时处于飞行中。
          await Promise.resolve();
          if (connectFails) return { ok: false, error: 'connect failed' };
          if (typeof onRevive === 'function') {
            const custom = await onRevive(t, key, opts, pool());
            if (custom) return custom;
          }
          // 与真实 ai-links 一致：不在范围里的主机「重连」顺带进入范围并回 added，
          // 范围内的断链主机原位重连只把池条目标回 connected（scope 不动）。
          if (!scopeOf(t).includes(key)) {
            add(t, key);
            return { ok: true, hostId: key, added: true };
          }
          const entry = entryFor(key);
          entry.status = 'connected';
          entry.error = null;
          return { ok: true, hostId: key, sessionId: entry.sessionId };
        } finally {
          reviveStats.active -= 1;
        }
      };
      this.setExport('reviveLink', reviveImpl);
      // 回合预检：已连主机仅登记 owner（这里桩简化为不重建），idle/断链主机走 revive。
      this.setExport('ensureScopeOwners', async (t, keys) => {
        const out = [];
        for (const key of keys || []) {
          const entry = pool().get(key);
          if (entry && entry.status === 'connected') {
            out.push({ key, status: 'connected', reused: true });
            continue;
          }
          await reviveImpl(t, key);
          out.push({ key, status: pool().get(key)?.status || 'idle' });
        }
        return out;
      });
      this.setExport('linkedSessionIds', () => [...pool().values()]
        .filter((l) => l.status === 'connected' && l.sessionId)
        .map((l) => l.sessionId));
      this.setExport('linksForThread', (t) => (Array.isArray(t?.scope) ? t.scope : [])
        .map((key) => pool().get(key) || {
          hostKey: key, hostId: key, status: 'idle', error: null, sessionId: null, refs: 0,
        }));
      this.setExport('getLinkState', (key) => pool().get(key)
        || { hostKey: key, status: 'idle', error: null, sessionId: null, refs: 0 });
      this.setExport('aiLinkSession', (key) => {
        const entry = pool().get(key);
        return entry && entry.status === 'connected' && entry.sessionId ? entry : null;
      });
      this.setExport('probeConnectedLinks', () => 0);
      let scopeToken = 0;
      this.setExport('beginThreadScopeChange', () => { scopeToken += 1; return scopeToken; });
      this.setExport('isThreadScopeTokenCurrent', () => true);
      this.setExport('threadAlive', () => true);
    },
    { context },
  );
  return { linkMod, reviveStats };
}

async function setup({ hosts = [], sessions = [], activeId = null, links = [], thread = null, connectFails = false, defaultExecMode, busy = false, onApi = null, onTurn = null, onRevive = null } = {}) {
  const state = {
    hosts,
    sessions: new Map(sessions.map((s) => [s.id, s])),
    activeId: activeId ?? sessions[0]?.id ?? null,
    settings: {
      ai: {
        provider: 'custom', protocol: 'openai', baseUrl: 'https://saved.example/v1', model: 'm1', models: ['m1'], apiKeySet: true,
        ...(defaultExecMode ? { defaultExecMode } : {}),
      },
    },
    aiLinks: new Map(links.map((l) => [l.hostKey || l.hostId, l])),
    aiThreads: new Map(),
  };
  const toasts = [];
  const linkCalls = [];
  const refreshCalls = [];
  const persistCalls = [];
  const barViews = [];
  const noticeCalls = [];
  const turnCalls = [];
  const adapterConfigs = [];
  const context = vm.createContext({
    console, Date, performance, setTimeout, clearTimeout, AbortController,
  });

  const core = new vm.SyntheticModule(['$', 'api', 'state', 'toast', 'askConfirm', 'copyText'], function () {
    this.setExport('$', () => null);
    this.setExport('api', async (channel, payload) => {
      if (typeof onApi === 'function') return onApi(channel, payload);
      return { requestId: payload?.requestId };
    });
    this.setExport('copyText', async () => true);
    this.setExport('state', state);
    this.setExport('toast', (message, type) => toasts.push({ message, type }));
    this.setExport('askConfirm', async () => true);
  }, { context });

  const agent = new vm.SyntheticModule(['buildHostSystemPrompt', 'runAgentTurn'], function () {
    this.setExport('buildHostSystemPrompt', () => '');
    this.setExport('runAgentTurn', async (args) => {
      turnCalls.push(args);
      if (typeof onTurn === 'function') return onTurn(args);
    });
  }, { context });

  const agentUi = new vm.SyntheticModule(
    ['closeTargetMenu', 'createAgentAdapter', 'createAiNoticeElement', 'renderTargetMenu', 'updateModePicker', 'updateTargetBar'],
    function () {
      this.setExport('closeTargetMenu', () => {});
      this.setExport('createAgentAdapter', (cfg) => {
        adapterConfigs.push(cfg);
        return { ...cfg, stepStart: () => {}, stepEnd: () => {} };
      });
      this.setExport('createAiNoticeElement', (opts) => {
        noticeCalls.push(opts);
        return { __notice: opts };
      });
      this.setExport('renderTargetMenu', () => {});
      this.setExport('updateModePicker', () => {});
      this.setExport('updateTargetBar', (view) => barViews.push(view));
    },
    { context },
  );

  const composer = new vm.SyntheticModule(['getComposerChips', 'getComposerText', 'refreshComposerChipsScope', 'removeOutChips'], function () {
    this.setExport('getComposerChips', () => []);
    this.setExport('getComposerText', () => '');
    this.setExport('refreshComposerChipsScope', () => ({ outCount: 0, outLabels: [] }));
    this.setExport('removeOutChips', () => {});
  }, { context });

  const terminal = new vm.SyntheticModule(['readTerminalLines'], function () {
    this.setExport('readTerminalLines', () => '');
  }, { context });

  const ai = new vm.SyntheticModule([
    'activeAiThread', 'aiRequest', 'aiSend', 'aiStickScroll', 'appendLiveNote',
    'appendLiveThinking', 'appendToThreadView', 'beginAiTurn',
    'clearBubbleState', 'endAiTurn', 'focusAiInput', 'markBubblePending', 'messageEntryOf',
    'recordAgentEditWritten', 'recordAgentToolStep', 'recordThreadEntry',
    'mountAgentStep', 'refreshLiveSteps', 'setTurnScope',
    'refreshThreadScopeChips', 'refreshThreadUi', 'renderAiMessage',
    'scheduleThreadPersist', 'setAiBusy', 'threadBusy', 'trimAiHistory',
  ], function () {
    this.setExport('activeAiThread', () => thread);
    this.setExport('aiRequest', async () => {});
    this.setExport('aiSend', async () => {});
    this.setExport('aiStickScroll', () => {});
    this.setExport('appendLiveNote', () => {});
    this.setExport('appendLiveThinking', () => {});
    this.setExport('appendToThreadView', () => {});
    this.setExport('setTurnScope', () => {});
    this.setExport('beginAiTurn', () => {});
    this.setExport('clearBubbleState', () => {});
    this.setExport('endAiTurn', () => {});
    this.setExport('focusAiInput', () => {});
    this.setExport('markBubblePending', () => {});
    this.setExport('messageEntryOf', (text, opts) => ({ kind: 'message', role: opts?.role || 'user', text }));
    this.setExport('recordAgentEditWritten', () => null);
    this.setExport('recordAgentToolStep', () => null);
    this.setExport('mountAgentStep', () => null);
    this.setExport('refreshLiveSteps', () => {});
    this.setExport('recordThreadEntry', (t, entry) => {
      if (t && Array.isArray(t.entries)) t.entries.push(entry);
      return entry;
    });
    this.setExport('refreshThreadScopeChips', () => refreshCalls.push('chips'));
    this.setExport('refreshThreadUi', () => refreshCalls.push('ui'));
    this.setExport('renderAiMessage', () => {});
    this.setExport('scheduleThreadPersist', (t) => persistCalls.push(t));
    this.setExport('setAiBusy', () => {});
    this.setExport('threadBusy', () => !!busy);
    this.setExport('trimAiHistory', (h) => h);
  }, { context });

  const { linkMod, reviveStats } = installLinkStubs(context, { state, linkCalls, connectFails, onRevive });
  const scope = await loadModule('../src/shared/ai-scope.js', context);
  const scopeNs = await evaluate(scope, context);
  const targetState = await loadModule('../src/shared/ai-target-state.js', context);
  const targetStateNs = await evaluate(targetState, context, { './ai-scope.js': scope });
  const toolsSchema = await loadModule('../src/shared/ai-tools-schema.js', context);
  const toolsSchemaNs = await evaluate(toolsSchema, context);
  const hostSearch = await loadModule('../src/shared/ai-host-search.js', context);
  const hostSearchNs = await evaluate(hostSearch, context);

  const { namespace: runNs } = await loadVmGraph('src/modules/ai-agent-run.js', {
    context,
    stubs: {
      './core.js': core,
      './ai-agent.js': agent,
      '../shared/ai-target-state.js': targetState,
      './ai-agent-ui.js': agentUi,
      '../shared/ai-tools-schema.js': toolsSchema,
      '../shared/ai-host-search.js': hostSearch,
      './ai-composer.js': composer,
      './terminal.js': terminal,
      './ai-links.js': linkMod,
    },
  });
  await ai.link(() => {});
  await ai.evaluate();
  runNs.setAgentRunBridge(ai.namespace);
  return {
    run: runNs, state, thread, toasts, linkCalls, refreshCalls, persistCalls,
    barViews, noticeCalls, turnCalls, adapterConfigs, reviveStats, scopeNs, targetStateNs, toolsSchemaNs, hostSearchNs,
  };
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

test('主机行 7 态与范围同源:连接态只认连接池,禁止 AI 的主机不进范围也不建链', async () => {
  const hosts = [
    host('h1', 'web-a', '10.0.0.1'),
    host('h2', 'cache-b', '10.0.0.2'),
    { ...host('h3', 'locked-c', '10.0.0.3'), aiAccess: 'deny' },
  ];
  const links = [{ hostKey: 'h2', hostId: 'h2', status: 'connected', sessionId: 'ailink-h2' }];
  const thread = threadWith(['h2']);
  const { run, linkCalls, state } = await setup({ hosts, links, thread });

  // h1 没有任何 AI 链接(即使终端开着也不算):数据层必须报 idle
  const data = run.getTargetMenuData();
  const byId = Object.fromEntries(data.hosts.map((h) => [h.hostId, h]));
  assert.equal(byId.h2.linkState, 'connected');
  assert.equal(byId.h1.linkState, 'idle');
  assert.equal(byId.h3.denied, true, '禁止 AI 的主机渲染成 deny 态');

  // 连接一台 → 建链 + 进范围
  await run.targetMenuHandlers().onConnectHost('h1');
  assert.deepEqual([...thread.scope].sort(), ['h1', 'h2']);
  assert.ok(linkCalls.some((c) => c.op === 'link' && c.key === 'h1'), '新加入的主机走建链');
  assert.equal(state.aiLinks.get('h1').status, 'connected');

  // 显式断开/移除 → 摘引用,池条目归零即回收
  await run.targetMenuHandlers().onDisconnectHost('h1');
  assert.deepEqual([...thread.scope], ['h2']);
  assert.ok(!state.aiLinks.has('h1'), '引用归零后池里不留条目');
});

test('目录行「全连 / 全断」只按非 deny 主机计算', async () => {
  const hosts = [
    host('h1', 'web-a', '10.0.0.1'),
    host('h2', 'web-b', '10.0.0.2'),
    { ...host('h3', 'locked-c', '10.0.0.3'), aiAccess: 'deny' },
  ];
  const links = [{ hostKey: 'h1', hostId: 'h1', status: 'connected', sessionId: 'ailink-h1' }];
  const thread = threadWith(['h1']);
  const { run } = await setup({ hosts, links, thread });

  const dir = run.getTargetMenuData().groups[0];
  assert.equal(dir.pickableCount, 2, 'deny 主机不计入可操作台数');
  assert.equal(dir.connectedCount, 1);
  assert.equal(dir.allConnected, false);
  assert.equal(dir.action, 'connect');

  await run.targetMenuHandlers().onConnectHost('h2');
  const dir2 = run.getTargetMenuData().groups[0];
  assert.equal(dir2.connectedCount, 2);
  assert.equal(dir2.action, 'disconnect', '全部可用主机已连时目录行给「全断」');
});

test('清空范围必须回收连接池', async () => {
  const hosts = [host('h1', 'web-a', '10.0.0.1'), host('h2', 'web-b', '10.0.0.2')];
  const links = [
    { hostKey: 'h1', hostId: 'h1', status: 'connected', sessionId: 'ailink-h1' },
    { hostKey: 'h2', hostId: 'h2', status: 'connected', sessionId: 'ailink-h2' },
  ];
  const thread = threadWith(['h1', 'h2']);
  const { run, linkCalls } = await setup({ hosts, links, thread });

  await run.targetMenuHandlers().onClearHosts();
  assert.deepEqual([...thread.scope], []);
  assert.ok(linkCalls.some((c) => c.op === 'clear'), '清空走 clearThreadLinks 而不是逐台摘');
});

test('onConnectHost 兜底:禁止 AI 的主机即使被程序化触发也不建链；已进范围的允许显式移除', async () => {
  const hosts = [host('h1', 'web-a', '10.0.0.1'), { ...host('h4', 'locked-d', '10.0.0.4'), aiAccess: 'deny' }];
  const thread = threadWith(['h1']);
  const { run, toasts, linkCalls } = await setup({ hosts, thread });

  await run.targetMenuHandlers().onConnectHost('h4');
  assert.deepEqual(thread.scope, ['h1'], '范围不变');
  assert.ok(!linkCalls.some((c) => c.op === 'link' && c.key === 'h4'), '不建链');
  assert.ok(toasts.some((t) => /已禁止 AI 访问/.test(t.message)), '提示原因');

  // 已经在范围里的(主机后来被标记为禁止 AI)仍允许显式关掉引用,否则摘不掉。
  thread.scope = ['h1', 'h4'];
  await run.targetMenuHandlers().onDisconnectHost('h4');
  assert.deepEqual(thread.scope, ['h1'], '已在范围内时允许摘除');
});

// ---- 安全不变量（评审第 3 轮 P1）：单点改范围也必须复位授权 / 档位 / 落盘 ----
// applyScopeSelection 与 setThreadScope 早就遵守它；单点连接/断开、断链重连入范围
// 之前绕过了它，full（完全托管）档的 allowlist 会直接作用到刚加入的生产主机上。

test('单点新增/移除主机：授权与污点清零、full 档降级并落盘', async () => {
  const hosts = [host('h1', 'web-a', '10.0.0.1'), host('h2', 'prod-b', '10.0.0.2', ['prod'])];
  const links = [{ hostKey: 'h1', hostId: 'h1', status: 'connected', sessionId: 'ailink-h1' }];
  const thread = {
    ...threadWith(['h1']),
    execMode: 'full',
    autoAcked: true,
    allowlist: [{ pattern: 'systemctl restart nginx' }],
    taint: ['/tmp/dump.sql'],
    sendBlocked: 'taint',
  };
  const { run, persistCalls } = await setup({ hosts, links, thread });

  await run.targetMenuHandlers().onConnectHost('h2');
  assert.deepEqual([...thread.scope].sort(), ['h1', 'h2'], '单点新增真的进范围');
  assert.equal(thread.execMode, 'auto', '范围变了 → full 档降级为 auto(全局默认非 manual)');
  // 数组由 vm 沙箱内的模块重建，跨 realm 不能 deepStrictEqual（原型不同），按长度断言。
  assert.equal(thread.allowlist.length, 0, '旧授权清零（否则会作用到新主机）');
  assert.equal(thread.taint.length, 0, '下载污点清零');
  assert.equal(thread.sendBlocked, null, '阻塞标记清零');
  assert.equal(thread.autoAcked, false);
  assert.ok(persistCalls.length > 0, '范围变化必须落盘');

  // 再切回 full，走「移除」路径同样要降级
  persistCalls.length = 0;
  thread.execMode = 'full';
  thread.allowlist = [{ pattern: 'x' }];
  thread.taint = ['t'];
  await run.targetMenuHandlers().onDisconnectHost('h1');
  assert.deepEqual([...thread.scope], ['h2'], '单点移除真的出范围');
  assert.equal(thread.execMode, 'auto', '移除主机 → full 档降级 auto');
  assert.equal(thread.allowlist.length, 0, '移除主机同样清授权');
  assert.ok(persistCalls.length > 0);
});

test('全局默认 manual 时：单点改范围把 full 降级为 manual，manual/auto 保持当前选择', async () => {
  const hosts = [host('h1', 'web-a', '10.0.0.1'), host('h2', 'prod-b', '10.0.0.2', ['prod'])];
  const links = [{ hostKey: 'h1', hostId: 'h1', status: 'connected', sessionId: 'ailink-h1' }];
  const thread = { ...threadWith(['h1']), execMode: 'full', allowlist: [{ pattern: 'x' }] };
  const { run } = await setup({ hosts, links, thread, defaultExecMode: 'manual' });

  await run.targetMenuHandlers().onConnectHost('h2');
  assert.deepEqual([...thread.scope].sort(), ['h1', 'h2']);
  assert.equal(thread.execMode, 'manual', '全局默认 manual → full 降级为 manual');
  assert.equal(thread.allowlist.length, 0);

  // manual / auto 不因范围变动被改写
  thread.execMode = 'manual';
  await run.targetMenuHandlers().onDisconnectHost('h2');
  assert.equal(thread.execMode, 'manual');
  thread.execMode = 'auto';
  await run.targetMenuHandlers().onConnectHost('h2');
  assert.equal(thread.execMode, 'auto', 'auto 档保持');
});

test('范围内断链主机原位重连：不改 scope，也不误清用户已选的执行档位', async () => {
  const hosts = [host('h1', 'web-a', '10.0.0.1')];
  const links = [{ hostKey: 'h1', hostId: 'h1', status: 'disconnected', error: '网络中断', sessionId: null }];
  const thread = { ...threadWith(['h1']), execMode: 'full', allowlist: [{ pattern: 'uptime' }], taint: [] };
  const { run, persistCalls } = await setup({ hosts, links, thread });

  const ok = await run.targetMenuHandlers().onReconnectHost('h1');
  assert.equal(ok, true);
  assert.deepEqual([...thread.scope], ['h1'], '重连不动范围');
  assert.equal(thread.execMode, 'full', 'scope 没变 → 档位保留');
  assert.equal(thread.allowlist.length, 1, '授权保留');
  assert.equal(persistCalls.length, 0, '没有范围变化就不落盘');
});

test('失败主机重连成功才首次入范围，此时 full 档降级', async () => {
  const hosts = [host('h1', 'web-a', '10.0.0.1'), host('h2', 'prod-b', '10.0.0.2', ['prod'])];
  const links = [
    { hostKey: 'h1', hostId: 'h1', status: 'connected', sessionId: 'ailink-h1' },
    { hostKey: 'h2', hostId: 'h2', status: 'error', error: '连接超时', sessionId: null },
  ];
  const thread = { ...threadWith(['h1']), execMode: 'full', allowlist: [{ pattern: 'x' }], taint: ['t'] };
  const { run } = await setup({ hosts, links, thread });

  const ok = await run.targetMenuHandlers().onReconnectHost('h2');
  assert.equal(ok, true);
  assert.deepEqual([...thread.scope].sort(), ['h1', 'h2'], 'error 主机重连成功必须真正入范围');
  assert.equal(thread.execMode, 'auto', '新主机入范围 → full 降级为 auto');
  assert.equal(thread.allowlist.length, 0, '新主机入范围 → 旧授权清零');
});

// ---- #15 历史对话断链主机状态归一 / 动作语义解耦 / 一键重连 ----

test('历史对话恢复：scope 内有主机但连接池为空 → 展示态归一化为 disconnected（三处同源）', async () => {
  const hosts = [
    host('amd-server', 'amd-server', '192.168.31.200'),
    { ...host('locked', 'locked-d', '10.0.0.9'), aiAccess: 'deny' },
  ];
  const thread = {
    ...threadWith(['amd-server', 'locked']),
    execMode: 'full',
    allowlist: [{ pattern: 'uptime' }],
  };
  const { run, barViews, persistCalls } = await setup({ hosts, thread });

  const data = run.getTargetMenuData();
  const byId = Object.fromEntries(data.hosts.map((h) => [h.hostId, h]));
  assert.equal(byId['amd-server'].checked, true, '仍在范围内');
  assert.equal(byId['amd-server'].linkState, 'disconnected', '池里没有条目 → 展示成已断开');
  assert.equal(byId['amd-server'].disconnected, true);
  assert.equal(byId['amd-server'].connected, false);
  assert.equal(byId.locked.linkState, 'idle', 'deny 主机保持 idle（叠加访问控制）');
  assert.equal(data.disconnectedCount, 1, '断链计数与胶囊/底栏同源');

  run.refreshAgentHostBar();
  const view = barViews.at(-1);
  assert.equal(view.tone, 'warn');
  assert.equal(view.statusText, '1 台已断开');
  assert.equal(view.disconnectedCount, 1);
  assert.equal(view.singleLink, null, '多机不取单机读数');
  assert.equal(view.links.find((l) => l.hostKey === 'amd-server').status, 'disconnected');

  // 原位重连：成功后留在范围，档位与授权保留，不落盘
  const ok = await run.targetMenuHandlers().onReconnectHost('amd-server');
  assert.equal(ok, true);
  assert.deepEqual([...thread.scope], ['amd-server', 'locked'], '重连成功不动范围');
  assert.equal(thread.execMode, 'full', 'scope 没变 → 档位保留');
  assert.equal(thread.allowlist.length, 1, '授权保留');
  assert.equal(persistCalls.length, 0);
  assert.equal(run.getTargetMenuData().hosts.find((h) => h.hostId === 'amd-server').linkState, 'connected');
});

test('onConnectHost 对已在范围内的历史断链主机走原位重连，绝不 unlink 移出范围', async () => {
  const hosts = [host('amd-server', 'amd-server', '192.168.31.200')];
  const thread = { ...threadWith(['amd-server']), execMode: 'full', allowlist: [{ pattern: 'uptime' }] };
  const { run, linkCalls, persistCalls } = await setup({ hosts, thread });

  const ok = await run.targetMenuHandlers().onConnectHost('amd-server');
  assert.equal(ok, true);
  assert.deepEqual([...thread.scope], ['amd-server'], '连接误删修复：范围必须还在');
  assert.ok(linkCalls.some((c) => c.op === 'revive' && c.key === 'amd-server'), '走原位重连');
  assert.ok(!linkCalls.some((c) => c.op === 'unlink'), '绝不 unlink');
  assert.equal(thread.execMode, 'full', '原位重连保住档位');
  assert.equal(thread.allowlist.length, 1);
  assert.equal(persistCalls.length, 0);
});

test('全部重连：并行恢复范围内多台断链主机，不改 scope / 档位，重连中防连点', async () => {
  const hosts = [host('h1', 'web-a', '10.0.0.1'), host('h2', 'web-b', '10.0.0.2')];
  const thread = {
    ...threadWith(['h1', 'h2']),
    execMode: 'full',
    allowlist: [{ pattern: 'uptime' }],
  };
  const { run, state, linkCalls, reviveStats, persistCalls } = await setup({ hosts, thread });

  const handlers = run.targetMenuHandlers();
  const p1 = handlers.onReconnectAllHosts();
  assert.equal(run.getTargetMenuData().reconnectingAll, true, '重连中菜单数据带 busy 标记');
  const p2 = handlers.onReconnectAllHosts();
  assert.equal(await p2, false, '重连中再次点击直接忽略（防连点）');
  assert.equal(await p1, true);
  assert.equal(reviveStats.maxActive, 2, '两台主机并行重连，而不是串行');
  assert.deepEqual(
    linkCalls.filter((c) => c.op === 'revive').map((c) => c.key).sort(),
    ['h1', 'h2'],
  );
  assert.equal(state.aiLinks.get('h1').status, 'connected');
  assert.equal(state.aiLinks.get('h2').status, 'connected');
  assert.deepEqual([...thread.scope], ['h1', 'h2'], '范围不变');
  assert.equal(thread.execMode, 'full', '档位保留');
  assert.equal(thread.allowlist.length, 1, '授权保留');
  assert.equal(persistCalls.length, 0, '范围没变不落盘');
  assert.equal(run.getTargetMenuData().reconnectingAll, false, '结束后释放 busy');
});

test('历史对话直接发消息：范围内 idle 主机自动 revive 无感续连，不弹不可达提示', async () => {
  const hosts = [host('h1', 'web-a', '10.0.0.1')];
  const thread = { ...threadWith(['h1']), history: [], execMode: 'full' };
  const { run, linkCalls, noticeCalls, turnCalls } = await setup({ hosts, thread });

  await run.runAgentSend(thread, { session: null }, { content: '查看负载', display: '查看负载', md: false });
  assert.ok(linkCalls.some((c) => c.op === 'revive' && c.key === 'h1'), '发消息前自动续连');
  assert.equal(turnCalls.length, 1, '续连成功继续执行本轮');
  assert.equal(noticeCalls.filter((n) => n.kind === 'unreachable-hosts').length, 0, '成功时不弹提示条');
  assert.deepEqual([...thread.scope], ['h1']);
});

test('自动续连失败：对话流给出清晰的「重连 / 移出范围」操作提示条', async () => {
  const hosts = [host('h1', 'web-a', '10.0.0.1')];
  const thread = { ...threadWith(['h1']), history: [], execMode: 'full' };
  const { run, noticeCalls, turnCalls } = await setup({ hosts, thread, connectFails: true });

  await run.runAgentSend(thread, { session: null }, { content: '查看负载', display: '查看负载', md: false });
  const notice = noticeCalls.find((n) => n.kind === 'unreachable-hosts');
  assert.ok(notice, '续连失败时插入不可达提示条');
  assert.deepEqual([...notice.actions].map((a) => a.label), ['重连', '移出范围']);
  assert.equal(turnCalls.length, 0, '失败不发起注定失败的工具请求');
  assert.deepEqual([...thread.scope], ['h1'], '失败不自动移出范围，交给用户决定');
});

test('忙态切换范围：发出 scope-next-turn 提示条（createAiNoticeElement 已正确导入）', async () => {
  const hosts = [host('h1', 'web-a', '10.0.0.1'), host('h2', 'prod-b', '10.0.0.2', ['prod'])];
  const links = [{ hostKey: 'h1', hostId: 'h1', status: 'connected', sessionId: 'ailink-h1' }];
  const thread = { ...threadWith(['h1']), agentRun: { firstStepEl: null } };
  const { run, noticeCalls } = await setup({ hosts, links, thread, busy: true });

  await run.targetMenuHandlers().onConnectHost('h2');
  const notice = noticeCalls.find((n) => n.kind === 'scope-next-turn');
  assert.ok(notice, '忙态切范围必须发出 scope-next-turn 提示（不得 ReferenceError）');
  assert.match(notice.text, /已调整主机范围为/);
  assert.match(notice.text, /下一轮消息起生效/);
  assert.equal(notice.level, 'info');
  assert.ok(thread.agentRun.scopeChangeNoticeEl, '提示条挂到 thread.agentRun.scopeChangeNoticeEl');
});

test('不可达提示「移出范围」调用 resetScopeGuards：清授权/污点、full 降级并落盘', async () => {
  const hosts = [host('h1', 'web-a', '10.0.0.1')];
  const thread = {
    ...threadWith(['h1']),
    execMode: 'full',
    allowlist: [{ pattern: 'uptime' }],
    taint: ['/tmp/dump.sql'],
    sendBlocked: 'taint',
    history: [],
  };
  const { run, noticeCalls, persistCalls } = await setup({ hosts, thread, connectFails: true });

  await run.runAgentSend(thread, { session: null }, { content: '查看负载', display: '查看负载', md: false });
  const notice = noticeCalls.find((n) => n.kind === 'unreachable-hosts');
  assert.ok(notice, '续连失败插入不可达提示条');
  const action = notice.actions.find((a) => a.action === 'remove-scope-all');
  assert.ok(action, '提示条提供 remove-scope-all 动作');
  const row = { dataset: {}, __label: { textContent: '' }, querySelector: () => null };
  await action.onClick({}, row);
  assert.deepEqual([...thread.scope], [], '移出范围真实清空 scope');
  assert.equal(thread.execMode, 'auto', 'full 档按全局默认降级');
  assert.equal(thread.allowlist.length, 0, '旧授权清零');
  assert.equal(thread.taint.length, 0, '污点清零');
  assert.equal(thread.sendBlocked, null, '阻塞标记清零');
  assert.ok(persistCalls.length > 0, '范围变化必须落盘');
  assert.equal(row.__label.textContent, '已将 web-a 从本会话允许范围移除');
});

test('F1：单机多步回合中工具 1 断链恢复 sid1→sid2 后，工具 2（省略 host）与 sessionIdForHost("") 及回滚立即复用 sid2，不触发二次重连', async () => {
  const hosts = [host('h1', 'web-a', '10.0.0.1')];
  const links = [{ hostKey: 'h1', hostId: 'h1', status: 'connected', sessionId: 'sid1', refs: 1 }];
  const thread = { ...threadWith(['h1']), history: [], execMode: 'auto' };
  const execSids = [];
  const rollbackSids = [];
  let reviveSeq = 1;
  let capturedSessionIdForHost = null;
  let capturedRollbackRes = null;

  const { run, linkCalls, adapterConfigs } = await setup({
    hosts,
    links,
    thread,
    onRevive: async (_t, key, _opts, pool) => {
      reviveSeq += 1;
      const nextSid = `sid${reviveSeq}`;
      pool.set(key, { hostKey: key, hostId: key, status: 'connected', error: null, sessionId: nextSid, refs: 1 });
      return { ok: true, hostId: key, sessionId: nextSid };
    },
    onApi: async (channel, payload) => {
      if (channel === 'ai:tool-exec') {
        execSids.push(payload.sessionId);
        if (payload.sessionId === 'sid1') return { status: 'error', code: 'session_gone', message: 'gone' };
        return { status: 'done', output: `ok@${payload.sessionId}` };
      }
      if (channel === 'ai:rollback-edit') {
        rollbackSids.push(payload.sessionId);
        return { status: 'done', restoredSha: 'abcdef1234567890' };
      }
      return {};
    },
    onTurn: async ({ execTool, sessionIdForHost }) => {
      // 工具 1（单机省略 args.host）：sid1 报 session_gone → 触发一次 revive 得到 sid2 并重试成功
      const r1 = await execTool({ tool: 'read_file', args: { path: '/etc/hosts' }, sessionId: 'sid1' });
      assert.equal(r1.output, 'ok@sid2');
      // 工具 2（省略 args.host，仍带回合初旧 req.sessionId='sid1'）：必须直接解析到实时 sid2，不打 sid1 也不二次 revive
      const r2 = await execTool({ tool: 'read_file', args: { path: '/etc/hostname' }, sessionId: 'sid1' });
      assert.equal(r2.output, 'ok@sid2');
      capturedSessionIdForHost = sessionIdForHost('');
      capturedRollbackRes = await adapterConfigs[0].onRollbackEdit({
        step: { args: {} },
        written: { path: '/etc/hosts', writtenSha: '1234' },
      });
    },
  });

  await run.runAgentSend(thread, { session: null }, { content: '检查并修改配置', display: '检查并修改配置', md: false });

  assert.deepEqual(execSids, ['sid1', 'sid2', 'sid2'], '工具 1 先 sid1→revive→sid2，工具 2 直接发 sid2');
  assert.equal(linkCalls.filter((c) => c.op === 'revive').length, 1, '全回合仅触发一次 reviveLink');
  assert.equal(capturedSessionIdForHost, 'sid2', 'sessionIdForHost("") 同步返回最新 sid2');
  assert.deepEqual(rollbackSids, ['sid2'], 'onRollbackEdit 直接复用最新 sid2');
  assert.equal(capturedRollbackRes?.status, 'done');
});
