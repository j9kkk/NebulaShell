// getScopeMentionHosts 单测（评审第 2 轮第 7 项）：@ 候选主机列表只认 AI 连接池。
// 第 1 轮打回原因：该函数残留 state.sessions + 已删除的 connected()，敲 @ 直接 ReferenceError。
// 这里用最小 vm 模块图加载真实的 ai-agent-run.js（其余模块桩掉），断言：
//   1) 有终端会话时也不抛错；
//   2) connected 只来自 ai-links 的 connectedAiHostKeys()，与终端会话无关；
//   3) 没有活动对话时返回空数组。
// Run: node --experimental-vm-modules --test tests/ai-scope-mention.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { loadVmGraph } from './helpers/vm-graph.mjs';

async function bootAiAgentRun({ state, thread, connectedKeys }) {
  const context = vm.createContext({ console, structuredClone, setTimeout, clearTimeout, Date });
  const load = async (rel) => new vm.SourceTextModule(await readFile(new URL(rel, import.meta.url), 'utf8'), { context });

  const aiScope = await load('../src/shared/ai-scope.js');
  await aiScope.link(() => {});
  await aiScope.evaluate();

  const targetState = await load('../src/shared/ai-target-state.js');
  await targetState.link((specifier) => ({ './ai-scope.js': aiScope }[specifier]));
  await targetState.evaluate();

  const hostSearch = await load('../src/shared/ai-host-search.js');
  await hostSearch.link(() => {});
  await hostSearch.evaluate();

  const toolsSchema = await load('../src/shared/ai-tools-schema.js');
  await toolsSchema.link(() => {});
  await toolsSchema.evaluate();

  const core = new vm.SyntheticModule(['$', 'api', 'askConfirm', 'state', 'toast', 'copyText'], function () {
    this.setExport('$', () => null);
    this.setExport('api', async () => ({}));
    this.setExport('copyText', async () => true);
    this.setExport('askConfirm', async () => true);
    this.setExport('state', state);
    this.setExport('toast', () => {});
  }, { context });

  const agent = new vm.SyntheticModule(['buildHostSystemPrompt', 'runAgentTurn'], function () {
    this.setExport('buildHostSystemPrompt', () => '');
    this.setExport('runAgentTurn', async () => ({}));
  }, { context });

  const agentUi = new vm.SyntheticModule([
    'closeTargetMenu', 'createAgentAdapter', 'createAiNoticeElement',
    'renderTargetMenu', 'updateModePicker', 'updateTargetBar',
  ], function () {
    for (const name of ['closeTargetMenu', 'createAgentAdapter', 'createAiNoticeElement', 'renderTargetMenu', 'updateModePicker', 'updateTargetBar']) {
      this.setExport(name, () => {});
    }
  }, { context });

  const composer = new vm.SyntheticModule(['getComposerChips', 'getComposerText', 'refreshComposerChipsScope', 'removeOutChips'], function () {
    this.setExport('getComposerChips', () => []);
    this.setExport('getComposerText', () => '');
    this.setExport('refreshComposerChipsScope', () => {});
    this.setExport('removeOutChips', () => {});
  }, { context });

  const terminal = new vm.SyntheticModule(['readTerminalLines'], function () {
    this.setExport('readTerminalLines', () => []);
  }, { context });

  // AI 连接池唯一事实源：calls 记录调用次数，确认函数真的在读它。
  const calls = { connected: 0 };
  const aiLinks = new vm.SyntheticModule([
    'clearThreadLinks', 'connectedAiHostKeys', 'getLinkState', 'aiLinkSession', 'linkHost',
    'linkHosts', 'linkedSessionIds', 'linksForThread', 'probeConnectedLinks', 'reviveLink', 'unlinkHost',
    'beginThreadScopeChange', 'isThreadScopeTokenCurrent', 'threadAlive', 'ensureScopeOwners',
  ], function () {
    this.setExport('clearThreadLinks', () => {});
    this.setExport('connectedAiHostKeys', () => { calls.connected += 1; return [...connectedKeys]; });
    this.setExport('getLinkState', () => ({ status: 'idle' }));
    this.setExport('aiLinkSession', () => null);
    this.setExport('linkedSessionIds', () => []);
    this.setExport('linksForThread', () => []);
    this.setExport('probeConnectedLinks', async () => 0);
    this.setExport('beginThreadScopeChange', () => 0);
    this.setExport('isThreadScopeTokenCurrent', () => true);
    this.setExport('threadAlive', () => true);
    for (const name of ['linkHost', 'linkHosts', 'reviveLink', 'unlinkHost']) this.setExport(name, async () => ({ ok: true }));
    this.setExport('ensureScopeOwners', async () => []);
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
    for (const name of [
      'aiRequest', 'aiSend', 'aiStickScroll', 'appendLiveNote', 'appendLiveThinking',
      'appendToThreadView', 'beginAiTurn', 'clearBubbleState',
      'endAiTurn', 'focusAiInput', 'markBubblePending', 'messageEntryOf', 'recordAgentEditWritten',
      'recordAgentToolStep', 'recordThreadEntry',
      'mountAgentStep', 'refreshLiveSteps', 'setTurnScope',
      'refreshThreadScopeChips', 'refreshThreadUi', 'renderAiMessage', 'scheduleThreadPersist',
      'setAiBusy', 'threadBusy', 'trimAiHistory',
    ]) this.setExport(name, () => {});
  }, { context });

  const { namespace: run } = await loadVmGraph('src/modules/ai-agent-run.js', {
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
      './ai-links.js': aiLinks,
    },
  });
  await ai.link(() => {});
  await ai.evaluate();
  run.setAgentRunBridge(ai.namespace);
  return { run, calls };
}

test('getScopeMentionHosts：只读 AI 连接池，终端会话存在也不影响、不抛错', async () => {
  const state = {
    hosts: [
      { id: 'h1', name: 'web-prod-01', host: '10.0.1.11', username: 'root', group: '生产环境' },
      { id: 'h2', name: 'db-prod-02', host: '10.0.1.12', username: 'deploy', group: '生产环境' },
    ],
    // 终端会话表里「连着」的是 h2，但 AI 连接池只连了 h1 —— 两者必须解耦。
    sessions: new Map([
      ['sess-1', { sessionId: 'sess-1', host: { id: 'h2', name: 'db-prod-02' }, status: 'connected' }],
    ]),
    settings: { ai: {} },
  };
  const thread = { id: 't1', scope: ['h1', 'h2'] };
  const { run, calls } = await bootAiAgentRun({ state, thread, connectedKeys: ['h1'] });

  const list = run.getScopeMentionHosts();
  assert.equal(list.length, 2, 'scope 里的每台主机都进 @ 候选');
  assert.deepEqual([...list.map((h) => h.hostKey)], ['h1', 'h2'], '顺序与 thread.scope 一致');
  assert.equal(list[0].connected, true, 'h1 在 AI 连接池里 → 可 @');
  assert.equal(list[1].connected, false, 'h2 只有终端会话、没有 AI 连接 → 不可 @（不再混算终端连接态）');
  assert.ok(calls.connected > 0, '连接态必须来自 ai-links.connectedAiHostKeys()');
  assert.equal(list[0].name, 'web-prod-01');
  assert.equal(list[0].address, '10.0.1.11 · root');
});

test('getScopeMentionHosts：没有活动对话时返回空数组（不抛错）', async () => {
  const state = { hosts: [], sessions: new Map(), settings: { ai: {} } };
  const { run } = await bootAiAgentRun({ state, thread: null, connectedKeys: [] });
  assert.deepEqual([...run.getScopeMentionHosts()], [], '没有活动对话 → 空候选');
});
