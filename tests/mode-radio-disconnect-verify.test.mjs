import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveAiTarget } from '../src/shared/ai-target-state.js';

test('会话主机范围（scope）：与终端窗口解耦，断链后主机仍在 scope 内、状态变 warn', () => {
  const hosts = [{ id: 'host-1', name: 'prod-server', host: '10.0.0.1' }];
  const thread = { scope: ['host-1'] };

  // 1. AI 连接池里这台是 connected
  const target1 = resolveAiTarget({
    thread,
    hosts,
    links: [{ hostKey: 'host-1', status: 'connected', sessionId: 'ailink-1', latencyMs: 31 }],
  });
  assert.equal(target1.kind, 'single');
  assert.equal(target1.hostSummary, 'prod-server');
  assert.equal(target1.tone, 'connected');
  assert.equal(target1.showModeControl, true);

  // 2. 后端推掉线：只把池条目标记 disconnected，范围不摘
  const target2 = resolveAiTarget({
    thread,
    hosts,
    links: [{ hostKey: 'host-1', status: 'disconnected', error: 'connection reset', sessionId: null }],
  });
  assert.equal(target2.kind, 'single');
  assert.equal(target2.hostSummary, 'prod-server');
  assert.equal(target2.tone, 'warn');
  assert.equal(target2.statusText, '已断开');
  assert.deepEqual([...target2.scope], ['host-1'], '掉线绝不从 thread.scope 删除主机');
});

test('未勾选任何主机（scope 为空）时显示「未选主机」并隐藏档位控制（纯对话）', () => {
  const thread = { scope: [] };
  const target = resolveAiTarget({ thread, sessions: new Map(), hosts: [] });
  assert.equal(target.kind, 'chat');
  assert.equal(target.hostSummary, '未选主机');
  assert.equal(target.chatLabel, '纯对话');
  assert.equal(target.showModeControl, false);
  assert.equal(target.tone, 'idle');
});
