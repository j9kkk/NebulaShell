import test from 'node:test';
import assert from 'node:assert/strict';
import { createRunGuard, recoverGoneTarget, untilAbort } from '../src/modules/ai-agent-run/run-guard.js';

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
