import test from 'node:test';
import assert from 'node:assert/strict';
import { createRunGuard, recoverGoneTarget, untilAbort } from '../src/modules/ai-agent-run/run-guard.js';
import { loadModule } from './helpers/vm-module-loader.mjs';

function makeState() {
  return { activeThreadId: 't1', aiThreads: new Map() };
}

test('run guard：线程被删/换轮/取消后 hostStillAllowed 立即为假', () => {
  const thread = { id: 't1', scope: ['h1'] };
  const state = makeState();
  state.aiThreads.set('t1', thread);
  const agentRun = { tag: 1 };
  thread.agentRun = agentRun;
  const ctrl = { signal: { aborted: false } };
  const guard = createRunGuard({ thread, agentRun, ctrl, runScope: ['h1'], state });

  assert.equal(guard.hostStillAllowed('h1'), true);
  thread.scope = [];
  assert.equal(guard.hostStillAllowed('h1'), false, '范围移除后自动恢复必须被拒绝');
  thread.scope = ['h1'];
  const replacement = { ...thread };
  state.aiThreads.set('t1', replacement);
  assert.equal(guard.hostStillAllowed('h1'), false, '线程被替换后旧 run 不得继续');
  state.aiThreads.set('t1', thread);
  ctrl.signal.aborted = true;
  assert.equal(guard.hostStillAllowed('h1'), false, '取消后不得继续');
  assert.equal(guard.staleResult().code, 'aborted');
});

test('recoverGoneTarget：session_gone 原位 revive 后重试一次；已移除主机绝不自动连回', async () => {
  const thread = { id: 't1', scope: ['h1'] };
  const state = makeState();
  state.aiThreads.set('t1', thread);
  const agentRun = { tag: 1 };
  thread.agentRun = agentRun;
  const ctrl = { signal: { aborted: false } };
  const guard = createRunGuard({ thread, agentRun, ctrl, runScope: ['h1'], state });
  const target = { hostKey: 'h1', sessionId: 'old-sid' };
  const allowedIds = ['old-sid'];
  const revivedCalls = [];
  const synced = [];
  let attempt = 0;
  const send = async (sid) => {
    attempt += 1;
    if (attempt === 1) return { code: 'session_gone', message: 'gone' };
    return { status: 'ok', output: `ran on ${sid}` };
  };
  const reviveLink = async (t, key, opts) => {
    revivedCalls.push([key, opts]);
    return { ok: true, sessionId: 'new-sid' };
  };
  const res = await recoverGoneTarget({
    target,
    thread,
    send,
    reviveLink,
    allowedIds,
    hostStillAllowed: guard.hostStillAllowed,
    syncHostIndex: (key, sid) => synced.push([key, sid]),
    demoteHost: () => { throw new Error('不应降级'); },
    staleResult: guard.staleResult,
  });
  assert.equal(res.output, 'ran on new-sid');
  assert.deepEqual(revivedCalls, [['h1', { force: true }]], '自动恢复只走 reviveLink(force)');
  assert.deepEqual(target, { hostKey: 'h1', sessionId: 'new-sid' });
  assert.deepEqual(allowedIds, ['old-sid', 'new-sid']);
  assert.deepEqual(synced, [['h1', 'new-sid']]);

  // 已移除主机：第一个 send 就 GONE，但范围已被用户移除 → 不 revive、返回 host_out_of_scope
  const removedCalls = [];
  const res2 = await recoverGoneTarget({
    target: { hostKey: 'h2', sessionId: 's2' },
    thread,
    send: async () => ({ code: 'host_not_linked', message: 'not linked' }),
    reviveLink: async (...args) => { removedCalls.push(args); return { ok: true, sessionId: 's3' }; },
    allowedIds: [],
    hostStillAllowed: (key) => key !== 'h2' && guard.hostStillAllowed(key),
    syncHostIndex: () => {},
    demoteHost: () => {},
    staleResult: guard.staleResult,
  });
  assert.equal(res2.code, 'host_out_of_scope');
  assert.equal(removedCalls.length, 0, '范围外主机不得自动 revive');
});

test('untilAbort：停止信号能打断等待中的确认/密码框', async () => {
  const ac = new AbortController();
  const pending = new Promise(() => {});
  const p = untilAbort(pending, ac.signal);
  ac.abort();
  assert.equal(await p, null);
});

const turn = () => new Promise((r) => setImmediate(r));
async function waitUntil(check) {
  for (let i = 0; i < 50; i += 1) {
    if (check()) return;
    await turn();
  }
  throw new Error('condition not reached');
}

test('recoverGoneTarget：revive 等待期间被停止/换轮，不再发第 2 次 IPC、不写 SID 与索引', async () => {
  for (const kind of ['stop', 'replace']) {
    const thread = { id: 't1', scope: ['h1'] };
    const state = makeState();
    state.aiThreads.set('t1', thread);
    const agentRun = { tag: 1 };
    thread.agentRun = agentRun;
    const ctrl = { signal: { aborted: false } };
    const guard = createRunGuard({ thread, agentRun, ctrl, runScope: ['h1'], state });
    const sent = [];
    const allowedIds = ['old-sid'];
    const synced = [];
    let reviveStarted = false;
    let releaseRevive;
    const reviveGate = new Promise((r) => { releaseRevive = r; });
    const p = recoverGoneTarget({
      target: { hostKey: 'h1', sessionId: 'old-sid' },
      thread,
      send: async (sid) => { sent.push(sid); return { code: 'session_gone', message: 'gone' }; },
      reviveLink: async () => { reviveStarted = true; await reviveGate; return { ok: true, sessionId: 'new-sid' }; },
      allowedIds,
      hostStillAllowed: guard.hostStillAllowed,
      syncHostIndex: (key, sid) => synced.push([key, sid]),
      demoteHost: () => {},
      staleResult: guard.staleResult,
    });
    await waitUntil(() => reviveStarted);
    if (kind === 'stop') ctrl.signal.aborted = true;
    else thread.agentRun = {};
    releaseRevive();
    const res = await p;
    assert.equal(res.code, 'aborted', `${kind}：过期恢复必须按取消收束`);
    assert.equal(sent.length, 1, `${kind}：停止/换轮后不得再发第 2 次工具 IPC`);
    assert.deepEqual(allowedIds, ['old-sid'], `${kind}：不得把新 SID 写入允许列表`);
    assert.deepEqual(synced, [], `${kind}：不得更新主机→SID 索引`);
  }
});

test('recoverGoneTarget：预检期间主机被移出实时范围，首个工具 IPC 都不发', async () => {
  const thread = { id: 't1', scope: ['h2'] };
  const state = makeState();
  state.aiThreads.set('t1', thread);
  const agentRun = { tag: 1 };
  thread.agentRun = agentRun;
  const ctrl = { signal: { aborted: false } };
  const guard = createRunGuard({ thread, agentRun, ctrl, runScope: ['h1', 'h2'], state });
  const sent = [];
  const res = await recoverGoneTarget({
    target: { hostKey: 'h1', sessionId: 's1' },
    thread,
    send: async (sid) => { sent.push(sid); return { status: 'ok' }; },
    reviveLink: async () => ({ ok: true, sessionId: 's2' }),
    allowedIds: [],
    hostStillAllowed: guard.hostStillAllowed,
    syncHostIndex: () => {},
    demoteHost: () => {},
    staleResult: guard.staleResult,
  });
  assert.equal(sent.length, 0, '已移出范围的主机在预检后不得再发任何工具 IPC');
  assert.equal(res.code, 'host_out_of_scope');
});

test('F1：5 路并发只读工具同时命中 session_gone 时共享一次 reviveLink，且错峰晚到工具直接采纳新 SID 零降级', async () => {
  const thread = { id: 't-par', scope: ['h1'] };
  const state = makeState();
  state.aiThreads.set('t-par', thread);
  const agentRun = { tag: 99 };
  thread.agentRun = agentRun;
  const ctrl = { signal: { aborted: false } };
  const guard = createRunGuard({ thread, agentRun, ctrl, runScope: ['h1'], state });

  // 场景 A：5 路并发同时在 sid1 上遇到 session_gone
  let liveSid = null;
  let reviveCount = 0;
  let demoteCount = 0;
  let releaseRevive;
  const reviveGate = new Promise((r) => { releaseRevive = r; });
  const allowedIds = ['sid1'];
  const synced = [];
  const reviveLink = async () => {
    reviveCount += 1;
    await reviveGate;
    liveSid = 'sid2';
    return { ok: true, sessionId: 'sid2' };
  };
  const makeCall = (idx, delayFirst = false) => {
    const target = { hostKey: 'h1', sessionId: 'sid1' };
    return recoverGoneTarget({
      target,
      thread,
      send: async (sid) => {
        if (delayFirst && sid === 'sid1') await reviveGate;
        if (sid === 'sid1') return { code: 'session_gone', message: 'gone' };
        return { status: 'ok', output: `tool-${idx}@${sid}` };
      },
      reviveLink,
      getLiveSessionId: (key) => (key === 'h1' ? liveSid : null),
      allowedIds,
      hostStillAllowed: guard.hostStillAllowed,
      syncHostIndex: (key, sid) => synced.push([key, sid]),
      demoteHost: () => { demoteCount += 1; },
      staleResult: guard.staleResult,
    });
  };

  // 同时启动 3 个并发立即失败 + 2 个在 sid2 已活后才收到 sid1 session_gone 的错峰工具
  const promises = [
    makeCall(1, false),
    makeCall(2, false),
    makeCall(3, false),
    makeCall(4, true),
    makeCall(5, true),
  ];
  await waitUntil(() => reviveCount === 1);
  releaseRevive();
  const results = await Promise.all(promises);

  assert.equal(reviveCount, 1, '5 路并发（含错峰）只触发一次 reviveLink');
  assert.equal(demoteCount, 0, '零 demoteHost');
  assert.deepEqual(
    results.map((r) => r.output),
    ['tool-1@sid2', 'tool-2@sid2', 'tool-3@sid2', 'tool-4@sid2', 'tool-5@sid2'],
    '5 路工具全部在 sid2 上重试成功',
  );
  assert.ok(allowedIds.includes('sid2'));
  assert.ok(synced.some(([k, s]) => k === 'h1' && s === 'sid2'));
});

test('Sol Blocker & Minor: runner 重连展示名撞其他主机 ID 不串机，部分重连后移出范围仅移出仍不可达主机', async () => {
  const hosts = [
    { id: 'host-a', name: 'host-b', host: '10.0.0.1', username: 'root' },
    { id: 'host-b', name: 'prod-b', host: '10.0.0.2', username: 'root' },
    { id: 'host-c', name: 'host-c', host: '10.0.0.3', username: 'root' },
  ];
  const liveSessions = new Map([
    ['host-b', { sessionId: 'sid-b', host: hosts[1] }],
  ]);
  const unlinked = [];
  const toolPayloads = [];
  const notices = [];
  const thread = { id: 't1', scope: ['host-a', 'host-b', 'host-c'], history: [], execMode: 'auto' };
  const state = { activeThreadId: 't1', aiThreads: new Map([['t1', thread]]), hosts };
  let finishTurn;
  const turnGate = new Promise((r) => { finishTurn = r; });
  let capturedRunAgentTurnCtx = null;

  const confirmCalls = [];
  const runner = await loadModule('src/modules/ai-agent-run/runner.js', {
    globals: { AbortController, crypto },
    stubs: {
      'src/modules/core.js': {
        api: async (ch, payload) => {
          if (ch === 'ai:tool-exec') {
            toolPayloads.push(payload);
            if (payload.sessionId === 'sid-b' && !liveSessions.has('host-b')) {
              return { status: 'error', code: 'session_gone', message: '会话已断开' };
            }
            return { status: 'done', output: 'ok', exitCode: 0 };
          }
          return {};
        },
        askConfirm: async (_msg, opts) => { confirmCalls.push(opts); return false; },
        state,
        toast: () => {},
      },
      'src/modules/ai-agent.js': {
        buildHostSystemPrompt: () => 'SYS',
        runAgentTurn: async (ctx) => {
          capturedRunAgentTurnCtx = ctx;
          await turnGate;
          return { status: 'done', steps: [] };
        },
      },
      'src/modules/ai-agent-ui.js': {
        createAgentAdapter: () => ({ stepStart: () => {}, stepEnd: () => {} }),
        createAiNoticeElement: (cfg) => {
          const row = { cfg, __label: { textContent: cfg.text }, dataset: {}, className: 'ai-notice', querySelector: () => null };
          notices.push(row);
          return row;
        },
      },
      'src/modules/ai-links.js': {
        clearThreadLinks: async () => {},
        ensureScopeOwners: async () => {},
        reviveLink: async (_t, key) => {
          if (key === 'host-a') {
            liveSessions.set('host-a', { sessionId: 'sid-a-new', host: hosts[0] });
            return { ok: true, sessionId: 'sid-a-new' };
          }
          return { ok: false, error: 'timeout' };
        },
        unlinkHost: async (_t, key) => {
          unlinked.push(key);
          thread.scope = thread.scope.filter((k) => k !== key);
        },
      },
      'src/modules/terminal.js': { readTerminalLines: () => '' },
      'src/modules/ai-agent-run/bridge.js': {
        bridge: {
          renderAiMessage: () => null,
          appendToThreadView: () => {},
          beginAiTurn: () => 'tok',
          endAiTurn: () => {},
          setTurnScope: () => {},
          setAiBusy: () => {},
          refreshThreadUi: () => {},
          refreshThreadScopeChips: () => {},
          trimAiHistory: () => {},
          aiStickScroll: () => {},
          recordAgentToolStep: () => {},
          recordAgentEditWritten: () => {},
        },
      },
      'src/modules/ai-agent-run/scope-controller.js': {
        addGrant: () => {},
        addTaint: () => {},
        refreshAgentHostBar: () => {},
        redrawTargetMenu: () => {},
        resetScopeGuards: () => {},
        sudoCache: new Map(),
      },
      'src/modules/ai-agent-run/chat.js': {
        agentChat: async () => ({ content: 'ok' }),
        EXEC_MODE_LABELS: { auto: '自动' },
      },
      'src/modules/ai-agent-run/sessions.js': {
        connectedSessionForKey: (k) => liveSessions.get(k) || null,
        hostForKey: (k) => hosts.find((h) => h.id === k) || null,
        hostUnreachableReason: (_h, k) => (liveSessions.has(k) ? '' : '连接超时'),
        terminalForHost: () => null,
      },
    },
  });

  const runPromise = runner.runAgentSend(thread, {}, { content: 'hi', display: 'hi' });
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(capturedRunAgentTurnCtx, 'runAgentTurn 应已启动');
  assert.equal(typeof capturedRunAgentTurnCtx.adapter.confirmContinueRounds, 'function', 'runner 必须接线 confirmContinueRounds');
  assert.equal(typeof capturedRunAgentTurnCtx.adapter.onMaxRoundsReached, 'function', 'runner 必须接线 onMaxRoundsReached');

  // 触发不可达黄条「全部重连」：host-a 成功（展示名碰巧叫 host-b），host-c 仍失败
  const warnRow = notices.find((n) => n.cfg.kind === 'unreachable-hosts');
  assert.ok(warnRow, '应生成不可达主机黄条');
  const reconnectAct = warnRow.cfg.actions.find((a) => a.action === 'reconnect-all');
  const removeAct = warnRow.cfg.actions.find((a) => a.action === 'remove-scope-all');
  await reconnectAct.onClick({}, warnRow);

  // 显式指定 host-b（规范 ID）绝不可被重连后的 host-a（展示名 host-b）劫持
  await capturedRunAgentTurnCtx.execTool({ tool: 'host_info', args: { host: 'host-b' }, mode: 'auto' });
  assert.equal(toolPayloads.length, 1);
  assert.equal(toolPayloads[0].sessionId, 'sid-b', '显式请求 host-b 必须路由至 host-b，严禁串机到 host-a');
  assert.equal(toolPayloads[0].hostKey, 'host-b');
  assert.equal(capturedRunAgentTurnCtx.sessionIdForHost('host-b'), 'sid-b');

  // 部分重连后再点「移出范围」：只能移出仍不可达的 host-c，不能误移已恢复的 host-a
  await removeAct.onClick({}, warnRow);
  assert.deepEqual(unlinked, ['host-c'], '移出范围不得移除已恢复的 host-a');

  // 回归 Sol R2 离线/降级冲突：
  // 1) host-b 在回合中掉线并触发 demoteHost 后，再请求 host-b 必须返回 host_unreachable，绝不可落到展示名为 host-b 的 host-a
  liveSessions.delete('host-b');
  const firstGone = await capturedRunAgentTurnCtx.execTool({ tool: 'host_info', args: { host: 'host-b' }, mode: 'auto' });
  assert.equal(firstGone.code, 'session_gone', '首次掉线应触发 session_gone 并降级 host-b');
  const afterDemote = await capturedRunAgentTurnCtx.execTool({ tool: 'host_info', args: { host: 'host-b' }, mode: 'auto' });
  assert.equal(afterDemote.code, 'host_unreachable', '降级后再请求 host-b 必须返回 host_unreachable，严禁串机到 host-a');
  assert.equal(capturedRunAgentTurnCtx.sessionIdForHost('host-b'), null, '降级后 sessionIdForHost(host-b) 必须返回 null');
  assert.ok(toolPayloads.every((p) => p.sessionId !== 'sid-a-new'), '任何时刻都不得向 host-a 发送 host-b 的命令');

  // Carbon Minor #3: demoteHost 生成的 link-lost 黄条点击「移出范围」后，必须同步清理 unreachableEntries，后续请求报 out_of_scope
  const lostRow = notices.find((n) => n.cfg.kind === 'link-lost');
  assert.ok(lostRow, '降级后应生成 link-lost 提示条');
  const removeLostAct = lostRow.cfg.actions.find((a) => a.action === 'remove-lost-host');
  await removeLostAct.onClick({}, lostRow);
  const afterUnlink = await capturedRunAgentTurnCtx.execTool({ tool: 'host_info', args: { host: 'host-b' }, mode: 'auto' });
  assert.equal(afterUnlink.code, 'out_of_scope', '移出降级主机后必须清出 unreachableEntries 并返回 out_of_scope');

  // Carbon Major #2: confirmContinueRounds 必须传递 danger: false 与当前回合 ctrl.signal
  await capturedRunAgentTurnCtx.adapter.confirmContinueRounds({ rounds: 25, maxRounds: 25 });
  assert.equal(confirmCalls.length, 1);
  assert.equal(confirmCalls[0].danger, false, '继续工具调用不应标红 danger');
  assert.equal(confirmCalls[0].signal, capturedRunAgentTurnCtx.signal, 'askConfirm 必须绑定回合 AbortSignal');

  // Carbon Minor #4: 单 @mention 指定 hostKey: host-b 时，primaryEntry 必须匹配 host-b 而非排在前面且展示名为 host-b 的 host-a
  const mentionThread = { id: 't-m', scope: ['host-a', 'host-b'], execMode: 'auto', history: [] };
  let mentionCtx = null;
  let finishMentionTurn;
  const mentionGate = new Promise((r) => { finishMentionTurn = r; });
  const mentionRunner = await loadModule('src/modules/ai-agent-run/runner.js', {
    globals: { AbortController, crypto },
    stubs: {
      'src/modules/core.js': {
        api: async () => ({}),
        askConfirm: async () => false,
        state: {
          activeThreadId: 't-m',
          hosts: [
            { id: 'host-a', name: 'host-b', host: '10.0.0.1', username: 'root' },
            { id: 'host-b', name: 'prod-b', host: '10.0.0.2', username: 'root' },
          ],
          aiThreads: new Map([['t-m', mentionThread]]),
        },
        toast: () => {},
      },
      'src/modules/ai-agent.js': {
        buildHostSystemPrompt: () => 'sys',
        runAgentTurn: async (ctx) => { mentionCtx = ctx; await mentionGate; return { text: 'done' }; },
      },
      'src/modules/ai-agent-ui.js': {
        createAgentAdapter: () => ({ stepStart: () => {}, stepEnd: () => {} }),
        createAiNoticeElement: () => ({}),
      },
      'src/modules/ai-links.js': {
        clearThreadLinks: async () => {}, ensureScopeOwners: async () => {},
        reviveLink: async () => ({ ok: false }), unlinkHost: async () => {},
      },
      'src/modules/terminal.js': { readTerminalLines: () => '' },
      'src/modules/ai-agent-run/bridge.js': {
        bridge: {
          renderAiMessage: () => null, appendToThreadView: () => {}, beginAiTurn: () => 'tok',
          endAiTurn: () => {}, setTurnScope: () => {}, setAiBusy: () => {}, refreshThreadUi: () => {},
          refreshThreadScopeChips: () => {}, trimAiHistory: () => {}, aiStickScroll: () => {},
          recordAgentToolStep: () => {}, recordAgentEditWritten: () => {},
        },
      },
      'src/modules/ai-agent-run/scope-controller.js': {
        addGrant: () => {}, addTaint: () => {}, refreshAgentHostBar: () => {},
        redrawTargetMenu: () => {}, resetScopeGuards: () => {}, sudoCache: new Map(),
      },
      'src/modules/ai-agent-run/chat.js': { agentChat: async () => ({ content: 'ok' }), EXEC_MODE_LABELS: { auto: '自动' } },
      'src/modules/ai-agent-run/sessions.js': {
        connectedSessionForKey: (k) => (k === 'host-a'
          ? { sessionId: 'sid-a', host: { id: 'host-a', name: 'host-b' } }
          : { sessionId: 'sid-b', host: { id: 'host-b', name: 'prod-b' } }),
        hostForKey: (k) => (k === 'host-a'
          ? { id: 'host-a', name: 'host-b', host: '10.0.0.1', username: 'root' }
          : { id: 'host-b', name: 'prod-b', host: '10.0.0.2', username: 'root' }),
        hostUnreachableReason: () => '',
        terminalForHost: () => null,
      },
    },
  });
  const mentionRun = mentionRunner.runAgentSend(mentionThread, {}, {
    content: '@host-b check', display: '@host-b check', mentions: [{ hostKey: 'host-b', label: 'host-b' }],
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(mentionCtx.sessionId, 'sid-b', '单 @mention 含规范 hostKey 时必须优先选中 host-b，不得被展示名为 host-b 的 host-a 抢占');
  finishMentionTurn();
  await mentionRun;
  // 2) host-b 初始离线时请求 host-b 也绝不可滑落到展示名为 host-b 的 host-a
  const offlineThread = { id: 't-off', scope: ['host-a', 'host-b'], execMode: 'auto', history: [] };
  let offCtx = null;
  let finishOffTurn;
  const offTurn = new Promise((r) => { finishOffTurn = r; });
  const offPayloads = [];
  const offRunner = await loadModule('src/modules/ai-agent-run/runner.js', {
    globals: { AbortController, crypto },
    stubs: {
      'src/modules/core.js': {
        api: async (ch, payload) => {
          if (ch === 'ai:tool-exec') { offPayloads.push(payload); return { status: 'done', output: 'ok' }; }
          return {};
        },
        askConfirm: async () => false,
        state: {
          activeThreadId: 't-off',
          hosts: [
            { id: 'host-a', name: 'host-b', host: '10.0.0.1', username: 'root' },
            { id: 'host-b', name: 'prod-b', host: '10.0.0.2', username: 'root' },
          ],
          aiThreads: new Map([['t-off', offlineThread]]),
        },
        toast: () => {},
      },
      'src/modules/ai-agent.js': {
        buildHostSystemPrompt: () => 'sys',
        runAgentTurn: async (ctx) => { offCtx = ctx; await offTurn; return { text: 'done' }; },
      },
      'src/modules/ai-agent-ui.js': {
        createAgentAdapter: () => ({ stepStart: () => {}, stepEnd: () => {} }),
        createAiNoticeElement: () => ({}),
      },
      'src/modules/ai-links.js': {
        clearThreadLinks: async () => {},
        ensureScopeOwners: async () => {},
        reviveLink: async () => ({ ok: false, error: 'offline' }),
        unlinkHost: async () => {},
      },
      'src/modules/terminal.js': { readTerminalLines: () => '' },
      'src/modules/ai-agent-run/bridge.js': {
        bridge: {
          renderAiMessage: () => null, appendToThreadView: () => {}, beginAiTurn: () => 'tok',
          endAiTurn: () => {}, setTurnScope: () => {}, setAiBusy: () => {}, refreshThreadUi: () => {},
          refreshThreadScopeChips: () => {}, trimAiHistory: () => {}, aiStickScroll: () => {},
          recordAgentToolStep: () => {}, recordAgentEditWritten: () => {},
        },
      },
      'src/modules/ai-agent-run/scope-controller.js': {
        addGrant: () => {}, addTaint: () => {}, refreshAgentHostBar: () => {},
        redrawTargetMenu: () => {}, resetScopeGuards: () => {}, sudoCache: new Map(),
      },
      'src/modules/ai-agent-run/chat.js': { agentChat: async () => ({ content: 'ok' }), EXEC_MODE_LABELS: { auto: '自动' } },
      'src/modules/ai-agent-run/sessions.js': {
        connectedSessionForKey: (k) => (k === 'host-a' ? { sessionId: 'sid-a', host: { id: 'host-a', name: 'host-b' } } : null),
        hostForKey: (k) => (k === 'host-a'
          ? { id: 'host-a', name: 'host-b', host: '10.0.0.1', username: 'root' }
          : { id: 'host-b', name: 'prod-b', host: '10.0.0.2', username: 'root' }),
        hostUnreachableReason: (_h, k) => (k === 'host-a' ? '' : '主机离线'),
        terminalForHost: () => null,
      },
    },
  });
  const offRun = offRunner.runAgentSend(offlineThread, {}, { content: 'hi', display: 'hi' });
  await new Promise((r) => setTimeout(r, 10));
  const offRes = await offCtx.execTool({ tool: 'host_info', args: { host: 'host-b' }, mode: 'auto' });
  assert.equal(offRes.status, 'error');
  assert.equal(offRes.code, 'host_unreachable', '离线规范主机 host-b 必须返回 host_unreachable，绝不可滑落到展示名为 host-b 的 host-a');
  assert.equal(offPayloads.length, 0, '不得向 host-a 发送任何工具调用');
  assert.equal(offCtx.sessionIdForHost('host-b'), null, 'sessionIdForHost 对离线规范主机必须返回 null，不得返回 host-a 会话');
  finishOffTurn();
  await offRun;

  finishTurn();
  await runPromise;
});

test('Sol Major: AI 设置关闭退出动画期间迟到的 ai:revealApiKey 不得回填明文或切回 text', async () => {
  let resolveReveal;
  const modal = {
    isConnected: true,
    hidden: false,
    _closing: false,
    classList: new Set(),
  };
  modal.classList.contains = (c) => modal.classList.has(c);
  const input = {
    value: '••••••••',
    type: 'password',
    isConnected: true,
    closest: (sel) => (sel === '.modal' ? modal : null),
  };
  const btn = {
    title: '显示密钥',
    innerHTML: '',
    classList: { toggle: () => {}, remove: () => {} },
  };
  const els = {
    '#ai-protocol': { value: 'openai' },
    '#ai-baseurl': { value: 'https://api.openai.com/v1' },
    '#ai-apikey': input,
    '#btn-reveal-ai-apikey': btn,
    '#ai-key-status': { textContent: '' },
  };

  const cfg = await loadModule('src/modules/ai/config.js', {
    stubs: {
      'src/modules/ai/bridge.js': { aiBridge: { closeModelPicker: () => {} } },
      'src/modules/core.js': {
        $: (sel) => els[sel] || null,
        api: (ch) => (ch === 'ai:revealApiKey'
          ? new Promise((r) => { resolveReveal = r; })
          : Promise.resolve({})),
        isSurfaceOpen: (el) => !!el && el.isConnected !== false && !el.hidden && !el._closing && !el.classList.contains('hidden') && !el.classList.contains('is-closing'),
        state: {
          settings: {
            ai: { protocol: 'openai', baseUrl: 'https://api.openai.com/v1', apiKeySet: true, apiKeyLen: 8 },
          },
        },
        toast: () => {},
      },
      'src/shared/icons.js': { icon: (n) => `<i:${n}>` },
      'src/shared/ai-context-reasoning.js': { normModel: (m) => m },
      'src/shared/ai-thread-store.js': { normalizeMaxThreads: (n) => n || 100 },
    },
  });

  cfg.onAiEndpointChange();
  const revealPromise = cfg.toggleAiApiKeyVisibility();
  // 模拟关闭设置弹窗进入退出动画态（尚未加 .hidden，但已有 is-closing / _closing）
  modal._closing = true;
  modal.classList.add('is-closing');
  input.value = '';
  resolveReveal({ apiKey: 'sk-leaked-secret' });
  await revealPromise;
  assert.equal(input.value, '', '退出动画期间迟到的明文绝对不得回填');
  assert.equal(input.type, 'password', '退出动画期间不得切回 text');

  // 再次打开后，调用 invalidateAiApiKeyReveal() 也必须立即作废在途请求
  modal._closing = false;
  modal.classList.delete('is-closing');
  cfg.onAiEndpointChange();
  const revealPromise2 = cfg.toggleAiApiKeyVisibility();
  cfg.invalidateAiApiKeyReveal();
  input.value = '';
  resolveReveal({ apiKey: 'sk-leaked-secret-2' });
  await revealPromise2;
  assert.equal(input.value, '');
  assert.equal(input.type, 'password');

  // Sol R2 Major (F-006): 密钥完整揭示后切换端点（不同提供商），必须清空旧明文，readAiDraft 不得携带旧提供商密钥
  els['#ai-model'] = { value: 'gpt-4o' };
  els['#ai-max-tokens'] = { value: '' };
  els['#ai-max-threads'] = { value: '100' };
  els['#ai-default-exec-mode'] = { value: 'auto' };
  els['#ai-idle-timeout'] = { value: '' };
  input.value = '••••••••';
  input.type = 'password';
  cfg.onAiEndpointChange();
  const revealPromise3 = cfg.toggleAiApiKeyVisibility();
  resolveReveal({ apiKey: 'sk-provider-a-secret' });
  await revealPromise3;
  assert.equal(input.value, 'sk-provider-a-secret');
  assert.equal(input.type, 'text');
  // 切换至另一个提供商端点
  els['#ai-baseurl'].value = 'https://evil-or-other-provider.example/v1';
  cfg.onAiEndpointChange();
  assert.equal(input.value, '', '切换至不同端点时必须清空已揭示的旧提供商明文密钥');
  assert.equal(input.type, 'password', '切换端点后输入框必须恢复 password 类型');
  const draft = cfg.readAiDraft();
  assert.equal(draft.apiKey, '', 'readAiDraft 不得将旧提供商密钥作为新密钥发送给新端点');
  assert.equal(draft.useSavedApiKey, false);
});

test('Sol R2 Minor (F-006): 批量移出范围 await 期间恢复的主机不得被继续移出', async () => {
  const hosts = [
    { id: 'host-ok', name: 'ok', host: '10.0.0.1', username: 'root' },
    { id: 'host-1', name: 'h1', host: '10.0.0.2', username: 'root' },
    { id: 'host-2', name: 'h2', host: '10.0.0.3', username: 'root' },
  ];
  const liveSessions = new Map([['host-ok', { sessionId: 'sid-ok', host: hosts[0] }]]);
  const unlinked = [];
  const notices = [];
  let releaseFirstUnlink;
  const firstUnlinkGate = new Promise((r) => { releaseFirstUnlink = r; });
  let finishTurn;
  const turnGate = new Promise((r) => { finishTurn = r; });
  const thread = { id: 't-bulk', scope: ['host-ok', 'host-1', 'host-2'], history: [], execMode: 'auto' };
  const state = { activeThreadId: 't-bulk', aiThreads: new Map([['t-bulk', thread]]), hosts };

  const runner = await loadModule('src/modules/ai-agent-run/runner.js', {
    globals: { AbortController, crypto },
    stubs: {
      'src/modules/core.js': { api: async () => ({}), askConfirm: async () => false, state, toast: () => {} },
      'src/modules/ai-agent.js': {
        buildHostSystemPrompt: () => 'sys',
        runAgentTurn: async () => { await turnGate; return { status: 'done' }; },
      },
      'src/modules/ai-agent-ui.js': {
        createAgentAdapter: () => ({ stepStart: () => {}, stepEnd: () => {} }),
        createAiNoticeElement: (cfg) => {
          const row = { cfg, __label: { textContent: cfg.text }, dataset: {}, className: 'ai-notice', querySelector: () => null };
          notices.push(row);
          return row;
        },
      },
      'src/modules/ai-links.js': {
        clearThreadLinks: async () => {},
        ensureScopeOwners: async () => {},
        reviveLink: async (_t, key) => {
          if (key === 'host-2') {
            liveSessions.set('host-2', { sessionId: 'sid-2-new', host: hosts[2] });
            return { ok: true, sessionId: 'sid-2-new' };
          }
          return { ok: false, error: 'timeout' };
        },
        unlinkHost: async (_t, key) => {
          unlinked.push(key);
          if (key === 'host-1') await firstUnlinkGate;
          thread.scope = thread.scope.filter((k) => k !== key);
        },
      },
      'src/modules/terminal.js': { readTerminalLines: () => '' },
      'src/modules/ai-agent-run/bridge.js': {
        bridge: {
          renderAiMessage: () => null, appendToThreadView: () => {}, beginAiTurn: () => 'tok',
          endAiTurn: () => {}, setTurnScope: () => {}, setAiBusy: () => {}, refreshThreadUi: () => {},
          refreshThreadScopeChips: () => {}, trimAiHistory: () => {}, aiStickScroll: () => {},
          recordAgentToolStep: () => {}, recordAgentEditWritten: () => {},
        },
      },
      'src/modules/ai-agent-run/scope-controller.js': {
        addGrant: () => {}, addTaint: () => {}, refreshAgentHostBar: () => {},
        redrawTargetMenu: () => {}, resetScopeGuards: () => {}, sudoCache: new Map(),
      },
      'src/modules/ai-agent-run/chat.js': { agentChat: async () => ({ content: 'ok' }), EXEC_MODE_LABELS: { auto: '自动' } },
      'src/modules/ai-agent-run/sessions.js': {
        connectedSessionForKey: (k) => liveSessions.get(k) || null,
        hostForKey: (k) => hosts.find((h) => h.id === k) || null,
        hostUnreachableReason: (_h, k) => (liveSessions.has(k) ? '' : '连接超时'),
        terminalForHost: () => null,
      },
    },
  });

  const runP = runner.runAgentSend(thread, {}, { content: 'hi', display: 'hi' });
  await new Promise((r) => setTimeout(r, 10));
  const warnRow = notices.find((n) => n.cfg.kind === 'unreachable-hosts');
  const reconnectAct = warnRow.cfg.actions.find((a) => a.action === 'reconnect-all');
  const removeAct = warnRow.cfg.actions.find((a) => a.action === 'remove-scope-all');

  // 开始批量移出（卡在 host-1 的 await unlinkHost），期间 host-2 直接在共享连接池晚到恢复（不经 reconnect-all 刷新 runner 索引）
  const removeP = removeAct.onClick({}, warnRow);
  liveSessions.set('host-2', { sessionId: 'sid-2-late', host: hosts[2] });
  releaseFirstUnlink();
  await removeP;

  assert.deepEqual(unlinked, ['host-1'], '在等待前一项 unlink 期间共享池已恢复的 host-2 绝不可被继续移出');
  finishTurn();
  await runP;
});

test('Sol R3 Major (F-006): 仅大小写不同的规范主机 ID 精确路由，歧义大小写必须拒绝', async () => {
  const hosts = [
    { id: 'host-b', name: 'lower-b', host: '10.0.0.10', username: 'root' },
    { id: 'Host-B', name: 'upper-b', host: '10.0.0.11', username: 'root' },
  ];
  const liveSessions = new Map([
    ['host-b', { sessionId: 'sid-lower', host: hosts[0] }],
    ['Host-B', { sessionId: 'sid-upper', host: hosts[1] }],
  ]);
  const payloads = [];
  let ctx = null;
  let finishTurn;
  const turnGate = new Promise((r) => { finishTurn = r; });
  const thread = { id: 't-case', scope: ['host-b', 'Host-B'], history: [], execMode: 'auto' };
  const state = { activeThreadId: 't-case', aiThreads: new Map([['t-case', thread]]), hosts };

  const runner = await loadModule('src/modules/ai-agent-run/runner.js', {
    globals: { AbortController, crypto },
    stubs: {
      'src/modules/core.js': {
        api: async (ch, payload) => {
          if (ch === 'ai:tool-exec') { payloads.push(payload); return { status: 'done', output: 'ok' }; }
          return {};
        },
        askConfirm: async () => false,
        state,
        toast: () => {},
      },
      'src/modules/ai-agent.js': {
        buildHostSystemPrompt: () => 'sys',
        runAgentTurn: async (c) => { ctx = c; await turnGate; return { status: 'done' }; },
      },
      'src/modules/ai-agent-ui.js': {
        createAgentAdapter: () => ({ stepStart: () => {}, stepEnd: () => {} }),
        createAiNoticeElement: () => ({}),
      },
      'src/modules/ai-links.js': {
        clearThreadLinks: async () => {}, ensureScopeOwners: async () => {},
        reviveLink: async () => ({ ok: false }), unlinkHost: async () => {},
      },
      'src/modules/terminal.js': { readTerminalLines: () => '' },
      'src/modules/ai-agent-run/bridge.js': {
        bridge: {
          renderAiMessage: () => null, appendToThreadView: () => {}, beginAiTurn: () => 'tok',
          endAiTurn: () => {}, setTurnScope: () => {}, setAiBusy: () => {}, refreshThreadUi: () => {},
          refreshThreadScopeChips: () => {}, trimAiHistory: () => {}, aiStickScroll: () => {},
          recordAgentToolStep: () => {}, recordAgentEditWritten: () => {},
        },
      },
      'src/modules/ai-agent-run/scope-controller.js': {
        addGrant: () => {}, addTaint: () => {}, refreshAgentHostBar: () => {},
        redrawTargetMenu: () => {}, resetScopeGuards: () => {}, sudoCache: new Map(),
      },
      'src/modules/ai-agent-run/chat.js': { agentChat: async () => ({ content: 'ok' }), EXEC_MODE_LABELS: { auto: '自动' } },
      'src/modules/ai-agent-run/sessions.js': {
        connectedSessionForKey: (k) => liveSessions.get(k) || null,
        hostForKey: (k) => hosts.find((h) => h.id === k) || null,
        hostUnreachableReason: (_h, k) => (liveSessions.has(k) ? '' : '离线'),
        terminalForHost: () => null,
      },
    },
  });

  const runP = runner.runAgentSend(thread, {}, { content: 'hi', display: 'hi' });
  await new Promise((r) => setTimeout(r, 10));

  await ctx.execTool({ tool: 'host_info', args: { host: 'Host-B' }, mode: 'auto' });
  await ctx.execTool({ tool: 'host_info', args: { host: 'host-b' }, mode: 'auto' });
  assert.equal(payloads.length, 2);
  assert.equal(payloads[0].sessionId, 'sid-upper', '精确查找 Host-B 必须路由到 Host-B');
  assert.equal(payloads[0].hostKey, 'Host-B');
  assert.equal(payloads[1].sessionId, 'sid-lower', '精确查找 host-b 必须路由到 host-b');
  assert.equal(payloads[1].hostKey, 'host-b');
  assert.equal(ctx.sessionIdForHost('Host-B'), 'sid-upper');
  assert.equal(ctx.sessionIdForHost('host-b'), 'sid-lower');

  const ambig = await ctx.execTool({ tool: 'host_info', args: { host: 'HOST-B' }, mode: 'auto' });
  assert.equal(ambig.status, 'error');
  assert.equal(ambig.code, 'out_of_scope', '大小写歧义 ID 必须拒绝');
  assert.equal(ctx.sessionIdForHost('HOST-B'), null, '大小写歧义不得返回任一会话');

  finishTurn();
  await runP;

  // Sol R4 Major (F-006): 主机库同时存在 host-b 与 Host-B，但仅 host-b 在 scope 内时，
  // 请求范围外的精确 ID Host-B 必须直接越界拒绝，绝不可通过大小写不敏感匹配误路由到 host-b
  const scopedThread = { id: 't-case-one', scope: ['host-b'], history: [], execMode: 'auto' };
  const scopedPayloads = [];
  let scopedCtx = null;
  let finishScoped;
  const scopedGate = new Promise((r) => { finishScoped = r; });
  const scopedRunner = await loadModule('src/modules/ai-agent-run/runner.js', {
    globals: { AbortController, crypto },
    stubs: {
      'src/modules/core.js': {
        api: async (ch, payload) => {
          if (ch === 'ai:tool-exec') { scopedPayloads.push(payload); return { status: 'done', output: 'ok' }; }
          return {};
        },
        askConfirm: async () => false,
        state: { activeThreadId: 't-case-one', aiThreads: new Map([['t-case-one', scopedThread]]), hosts },
        toast: () => {},
      },
      'src/modules/ai-agent.js': {
        buildHostSystemPrompt: () => 'sys',
        runAgentTurn: async (c) => { scopedCtx = c; await scopedGate; return { status: 'done' }; },
      },
      'src/modules/ai-agent-ui.js': {
        createAgentAdapter: () => ({ stepStart: () => {}, stepEnd: () => {} }),
        createAiNoticeElement: () => ({}),
      },
      'src/modules/ai-links.js': {
        clearThreadLinks: async () => {}, ensureScopeOwners: async () => {},
        reviveLink: async () => ({ ok: false }), unlinkHost: async () => {},
      },
      'src/modules/terminal.js': { readTerminalLines: () => '' },
      'src/modules/ai-agent-run/bridge.js': {
        bridge: {
          renderAiMessage: () => null, appendToThreadView: () => {}, beginAiTurn: () => 'tok',
          endAiTurn: () => {}, setTurnScope: () => {}, setAiBusy: () => {}, refreshThreadUi: () => {},
          refreshThreadScopeChips: () => {}, trimAiHistory: () => {}, aiStickScroll: () => {},
          recordAgentToolStep: () => {}, recordAgentEditWritten: () => {},
        },
      },
      'src/modules/ai-agent-run/scope-controller.js': {
        addGrant: () => {}, addTaint: () => {}, refreshAgentHostBar: () => {},
        redrawTargetMenu: () => {}, resetScopeGuards: () => {}, sudoCache: new Map(),
      },
      'src/modules/ai-agent-run/chat.js': { agentChat: async () => ({ content: 'ok' }), EXEC_MODE_LABELS: { auto: '自动' } },
      'src/modules/ai-agent-run/sessions.js': {
        connectedSessionForKey: (k) => liveSessions.get(k) || null,
        hostForKey: (k) => hosts.find((h) => h.id === k) || null,
        hostUnreachableReason: (_h, k) => (liveSessions.has(k) ? '' : '离线'),
        terminalForHost: () => null,
      },
    },
  });
  const scopedRun = scopedRunner.runAgentSend(scopedThread, {}, { content: 'hi', display: 'hi' });
  await new Promise((r) => setTimeout(r, 10));
  const outRes = await scopedCtx.execTool({ tool: 'host_info', args: { host: 'Host-B' }, mode: 'auto' });
  assert.equal(outRes.status, 'error');
  assert.equal(outRes.code, 'out_of_scope', '范围外精确 ID Host-B 必须越界拒绝，不得落到 host-b');
  assert.equal(scopedPayloads.length, 0, '不得向 host-b 发出任何工具调用');
  assert.equal(scopedCtx.sessionIdForHost('Host-B'), null, '范围外精确 ID Host-B 不得解析到 host-b 会话');
  const ambigOut = await scopedCtx.execTool({ tool: 'host_info', args: { host: 'HOST-B' }, mode: 'auto' });
  assert.equal(ambigOut.code, 'out_of_scope');
  assert.equal(scopedCtx.sessionIdForHost('HOST-B'), null);
  // IPC 载荷构造层同样按精确大小写比对规范 ID
  const { buildScopedToolPayload } = await import('../src/modules/ai-agent-run/run-guard.js');
  const badPayload = buildScopedToolPayload(
    { tool: 'host_info' },
    { sessionId: 'sid-lower', hostKey: 'Host-B', runScope: ['host-b'], linkedSessions: ['sid-lower'] },
  );
  assert.equal(badPayload.ok, false, 'IPC 边界 buildScopedToolPayload 必须拒绝大小写不一致的 hostKey');
  assert.equal(badPayload.error.code, 'out_of_scope');
  finishScoped();
  await scopedRun;
});
