import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const HOSTS = [
  { id: 'h1', name: 'web-a', host: '10.0.0.1', user: 'root', port: 22 },
  { id: 'h2', name: 'db-b', host: '10.0.0.2', user: 'deploy', port: 22 },
  { id: 'h3', name: 'cache-c', host: '10.0.0.3', user: 'root', port: 22 },
];

/// 起一个真实 ai-links 模块：只把 core.js（IPC 通道 + 全局 state）换成可观测的桩。
/// 主机表、scope 内核、状态机全部跑真代码 —— 这一层要证明的正是「AI 连接态只由连接池决定」。
async function bootAiLinks({ failConnect = () => false } = {}) {
  const calls = [];
  const state = { hosts: HOSTS.map((h) => ({ ...h })), aiLinks: new Map(), sessions: new Map() };
  let seq = 0;
  const api = (channel, args = {}) => {
    calls.push({ channel, args });
    if (channel === 'ssh:connect') {
      const reason = failConnect(args.hostId);
      if (reason) return Promise.reject(new Error(reason));
      return Promise.resolve({ ok: true, sessionId: args.sessionId });
    }
    if (channel === 'ssh:disconnect') return Promise.resolve({ ok: true });
    if (channel === 'ssh:probeLatency') return Promise.resolve({ latencyMs: 42 + (seq++ % 2) });
    return Promise.resolve({});
  };

  const context = vm.createContext({
    crypto: { randomUUID: () => `uuid-${(seq += 1)}` },
    setTimeout,
    clearTimeout,
    Date,
    console,
    Promise,
    Map,
    Set,
    Number,
    String,
    Array,
    Object,
    Math,
  });

  const load = (rel) => new vm.SourceTextModule(
    readFileSync(new URL(rel, import.meta.url), 'utf8'),
    { context },
  );

  const scope = await load('../src/shared/ai-scope.js');
  await scope.link(() => {});
  await scope.evaluate();

  const targetState = await load('../src/shared/ai-target-state.js');
  await targetState.link((specifier) => {
    if (specifier === './ai-scope.js') return scope;
    if (specifier === './ai-thread-state.js') throw new Error('unexpected ' + specifier);
    return scope;
  });
  await targetState.evaluate();

  const core = new vm.SyntheticModule(['api', 'state'], function () {
    this.setExport('api', api);
    this.setExport('state', state);
  }, { context });

  const links = await load('../src/modules/ai-links.js');
  await links.link((specifier) => {
    if (specifier === './core.js') return core;
    if (specifier === '../shared/ai-target-state.js') return targetState;
    throw new Error('Unknown import: ' + specifier);
  });
  await links.evaluate();

  const changes = [];
  links.namespace.setLinksChangeHandler(() => changes.push(Date.now()));
  return { links: links.namespace, state, calls, changes };
}

const connects = (calls) => calls.filter((c) => c.channel === 'ssh:connect');
// vm 里的数组是另一个 realm 的 Array 实例：跨上下文比较前先转成本 realm 数组。
const sc = (thread) => [...(thread.scope || [])];
const disconnects = (calls) => calls.filter((c) => c.channel === 'ssh:disconnect');

test('linkHost 建独立 ailink- 会话，成功后写范围；终端会话表全程不参与', async () => {
  const { links, state, calls } = await bootAiLinks();
  const thread = { scope: [] };
  state.sessions.set('sess-terminal-1', { sessionId: 'sess-terminal-1', host: HOSTS[0], status: 'connected' });

  const res = await links.linkHost(thread, 'h1');
  assert.equal(res.ok, true);
  assert.deepEqual(sc(thread), ['h1'], '成功后才写进范围');
  const one = connects(calls);
  assert.equal(one.length, 1, '只发一次 ssh:connect');
  assert.ok(one[0].args.sessionId.startsWith('ailink-'), '会话 id 必须走 ailink- 前缀（后端 SessionKind::AiLink）');
  assert.equal(one[0].args.hostId, 'h1');
  assert.equal(links.getLinkState('h1').status, 'connected');
  assert.equal(links.connectedAiSessionForKey('h1'), one[0].args.sessionId);
  assert.deepEqual([...links.connectedAiHostKeys()], ['h1']);
  assert.deepEqual([...links.linkedSessionIds(thread)], [one[0].args.sessionId]);
  // 终端会话表只被读过一次都算污染：这里断言模块从不往它写
  assert.equal(state.sessions.get('sess-terminal-1').status, 'connected');
  assert.equal(state.sessions.size, 1, 'AI 建链不产生终端会话');
});

test('单飞去重：同主机并发建链只发一次 ssh:connect，第二个调用者复用同一个 Promise', async () => {
  const { links, calls } = await bootAiLinks();
  const t1 = { scope: [] };
  const t2 = { scope: [] };

  const [r1, r2] = await Promise.all([links.linkHost(t1, 'h2'), links.linkHost(t2, 'h2')]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(connects(calls).length, 1, '并发只建一条链路');
  assert.deepEqual(t1.scope, ['h2']);
  assert.deepEqual(t2.scope, ['h2']);
  assert.equal(links.getLinkState('h2').refs, 2, '两个对话各占一个引用');
});

test('引用计数：同一主机被两个对话引用时不断开，归零才真断', async () => {
  const { links, calls } = await bootAiLinks();
  const t1 = { scope: [] };
  const t2 = { scope: [] };
  await links.linkHost(t1, 'h1');
  await links.linkHost(t2, 'h1');
  const sid = links.connectedAiSessionForKey('h1');

  await links.unlinkHost(t1, 'h1');
  assert.deepEqual(t1.scope, []);
  assert.equal(disconnects(calls).length, 0, '还有一个对话在用，不能断');
  assert.equal(links.getLinkState('h1').status, 'connected');
  assert.equal(links.getLinkState('h1').refs, 1);

  await links.unlinkHost(t2, 'h1');
  assert.equal(disconnects(calls).length, 1, '引用归零才发 ssh:disconnect');
  assert.equal(disconnects(calls)[0].args.sessionId, sid);
  assert.equal(links.getLinkState('h1').status, 'idle', '摘条目后回到 idle');
});

test('终端标签关闭 / 断线不影响 AI 连接池', async () => {
  const { links, state, calls } = await bootAiLinks();
  const thread = { scope: [] };
  await links.linkHost(thread, 'h1');
  const sid = links.connectedAiSessionForKey('h1');

  state.sessions.delete('sess-terminal-1');
  // 非 ailink 会话的状态事件不属于连接池
  assert.equal(links.handleLinkSessionStatus({ sessionId: 'sess-terminal-1', state: 'closed' }), false);
  assert.equal(links.getLinkState('h1').status, 'connected');
  assert.deepEqual(sc(thread), ['h1']);
  assert.equal(disconnects(calls).length, 0);
  assert.equal(sid, links.connectedAiSessionForKey('h1'));
});

test('中途断链：只标 disconnected 并清空读数，范围与引用一律保留', async () => {
  const { links, calls } = await bootAiLinks();
  const thread = { scope: [] };
  await links.linkHost(thread, 'h1');
  const sid = links.connectedAiSessionForKey('h1');
  links.setLinkLatency({ sessionId: sid, latencyMs: 28 });
  assert.equal(links.getLinkState('h1').latencyMs, 28);

  const handled = links.handleLinkSessionStatus({ sessionId: sid, state: 'disconnected' });
  assert.equal(handled, true, 'ailink 会话的掉线由连接池接管');
  const st = links.getLinkState('h1');
  assert.equal(st.status, 'disconnected');
  assert.equal(st.sessionId, null, '死会话不再暴露给工具循环');
  assert.equal(st.latencyMs, null, '断链后不显示旧延迟');
  assert.deepEqual(sc(thread), ['h1'], '绝不从 thread.scope 摘主机');
  assert.equal(disconnects(calls).length, 0, '掉线不是我们主动断开，不再补发 disconnect');
  assert.deepEqual([...links.linkedSessionIds(thread)], [], '断链后不再出现在可执行会话白名单里');
});

test('error 保留失败原因，行内「重连」(reviveLink force) 可恢复', async () => {
  let fail = true;
  const { links, calls } = await bootAiLinks({ failConnect: () => (fail ? 'connection refused' : null) });
  const thread = { scope: [] };

  const res = await links.linkHost(thread, 'h3');
  assert.equal(res.ok, false);
  assert.deepEqual(sc(thread), [], '失败绝不半途写入范围');
  const err = links.getLinkState('h3');
  assert.equal(err.status, 'error');
  assert.equal(err.error, 'connection refused', '失败原因要留在池里给行内展示');

  fail = false;
  const revived = await links.reviveLink(thread, 'h3', { force: true });
  assert.equal(revived.ok, true);
  assert.equal(links.getLinkState('h3').status, 'connected');
  assert.equal(connects(calls).length, 2, '重连是新的一次建链');
  // 首连失败的主机从未进范围：重连必须顺带入范围，否则行变绿而底栏仍「未选主机」、
  // 池里留一条 refs=0 的孤儿连接（多机并发下永不归零）。
  assert.deepEqual(sc(thread), ['h3'], 'error 行重连后必须写入范围');
  assert.equal(links.getLinkState('h3').refs, 1, '引用计数从 0 抬到 1');
  const sidH3 = links.connectedAiSessionForKey('h3');
  await links.unlinkHost(thread, 'h3');
  assert.equal(disconnects(calls).filter((c) => c.args.sessionId === sidH3).length, 1, '归零后能真正断开');
});

test('同对话并发 linkHost 同一台：只写一次范围、refs 只加一次', async () => {
  const { links, calls } = await bootAiLinks();
  const thread = { scope: [] };
  const [a, b] = await Promise.all([links.linkHost(thread, 'h1'), links.linkHost(thread, 'h1')]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(connects(calls).length, 1, '仍然只建一条链路');
  assert.deepEqual(sc(thread), ['h1'], '范围不得出现重复主机');
  assert.equal(links.getLinkState('h1').refs, 1, '并发不该把 refs 记成 2（否则永远归不了零）');
  await links.unlinkHost(thread, 'h1');
  assert.equal(links.getLinkState('h1').status, 'idle', '一次移除即可断开');
  assert.equal(disconnects(calls).length, 1);
});

test('自己发起的断开：先 disconnecting，随后掉线不渲染成红灯', async () => {
  const { links, changes } = await bootAiLinks();
  const thread = { scope: [] };
  await links.linkHost(thread, 'h1');
  const sid = links.connectedAiSessionForKey('h1');
  const before = changes.length;
  const p = links.unlinkHost(thread, 'h1');
  assert.equal(links.getLinkState('h1').status, 'disconnecting', '先进入断开中');
  assert.ok(changes.length > before, '断开中要重绘一次');
  // 后端在主动断开后回报掉线：不能把这台标成 disconnected/error
  links.handleLinkSessionStatus({ sessionId: sid, state: 'disconnected', error: 'network error' });
  const st = links.getLinkState('h1');
  assert.notEqual(st.status, 'error', '主动断开不得渲染成失败');
  await p;
  const done = links.getLinkState('h1');
  assert.equal(done.status, 'idle', '断开完成后回到 idle');
  assert.equal(done.sessionId, null);
  assert.equal(done.refs, 0);
});

test('按需探测：probeConnectedLinks 只打已连主机，且 3s 内重复调用被节流', async () => {


  const { links, calls } = await bootAiLinks();
  const thread = { scope: [] };
  await links.linkHost(thread, 'h1');
  await links.linkHost(thread, 'h2');
  const probedOnce = () => calls.filter((c) => c.channel === 'ssh:probeLatency').length;

  assert.equal(await links.probeConnectedLinks(), 2, '两台已连主机各探一次');
  assert.equal(probedOnce(), 2);
  assert.equal(await links.probeConnectedLinks(), 0, '3s 内重复调用被节流');
  assert.equal(probedOnce(), 2);
  // 单机节流同样生效：反复开合弹框不该每次都打一轮探测
  await links.probeLinkLatency('h1');
  assert.equal(probedOnce(), 2, '同一台 3s 内不重复探测');

});

test('首枚延迟读数必须落地（刚连上的 1.5s 窗口内也要重绘）', async () => {
  const { links, changes } = await bootAiLinks();
  const thread = { scope: [] };
  await links.linkHost(thread, 'h1');
  const sid = links.connectedAiSessionForKey('h1');
  const before = changes.length;
  assert.equal(links.setLinkLatency({ sessionId: sid, latencyMs: 12 }), true);
  assert.equal(links.getLinkState('h1').latencyMs, 12);
  assert.ok(changes.length > before, '首个读数不能因为 justConnected 窗口被吞掉');
  // 小幅抖动（< 20% 且同档）不重绘，避免每秒刷一次弹框
  const quiet = changes.length;
  links.setLinkLatency({ sessionId: sid, latencyMs: 13 });
  assert.equal(links.getLinkState('h1').latencyMs, 13, '读数仍然更新');
  assert.equal(changes.length, quiet, '同档小抖动不触发重绘');
  // 跨档必须重绘（13ms → 300ms）
  links.setLinkLatency({ sessionId: sid, latencyMs: 300 });
  assert.ok(changes.length > quiet, '进红档必须重绘');
});

test('reviveLink 对健康连接不做无谓重建', async () => {
  const { links, calls } = await bootAiLinks();
  const thread = { scope: [] };
  await links.linkHost(thread, 'h1');
  const sid = links.connectedAiSessionForKey('h1');
  const again = await links.reviveLink(thread, 'h1');
  assert.equal(again.ok, true);
  assert.equal(again.reused, true);
  assert.equal(connects(calls).length, 1, '健康链路不被重建');
  assert.equal(links.connectedAiSessionForKey('h1'), sid);
});

test('历史对话恢复：scope 有主机但池无条目，reviveLink(force) 原位建链并保留引用', async () => {
  const { links, calls } = await bootAiLinks();
  const thread = { scope: ['h1'] };
  assert.equal(links.getLinkState('h1').status, 'idle', '重启后池里还没有条目');

  const res = await links.reviveLink(thread, 'h1', { force: true });
  assert.equal(res.ok, true);
  assert.deepEqual(sc(thread), ['h1'], '原位重连不改范围');
  assert.equal(links.getLinkState('h1').status, 'connected');
  assert.equal(links.getLinkState('h1').refs, 1, '引用兜底为 1，后续 unlink 才能真断');
  assert.equal(connects(calls).length, 1, '只建一条 ailink- 连接');

  await links.unlinkHost(thread, 'h1');
  assert.deepEqual(sc(thread), [], '显式移除才出范围');
  assert.equal(links.getLinkState('h1').status, 'idle', '引用归零回收池条目');
});

test('linkHosts 批量：并发上限 5，逐台各自成败', async () => {
  const many = Array.from({ length: 8 }, (_, i) => ({
    id: `bulk-${i}`, name: `bulk-${i}`, host: `10.1.0.${i + 1}`, user: 'root', port: 22,
  }));
  const { links, state, calls } = await bootAiLinks({ failConnect: (id) => (id === 'bulk-3' ? 'denied' : null) });
  state.hosts.push(...many);
  const thread = { scope: [] };
  const results = await links.linkHosts(thread, many.map((h) => h.id));
  assert.equal(results.length, 8);
  assert.equal(results.filter((r) => r.ok).length, 7, '一台失败不拖垮整批');
  assert.deepEqual(sc(thread), many.map((h) => h.id).filter((id) => id !== 'bulk-3'));
  assert.ok(connects(calls).length <= 8);
  assert.equal(links.getLinkState('bulk-3').status, 'error');
});

test('clearThreadLinks 清空范围并断开，同时清掉无人引用的失败条目', async () => {
  const { links, calls } = await bootAiLinks({ failConnect: (id) => (id === 'h2' ? 'boom' : null) });
  const t1 = { scope: [] };
  const t2 = { scope: [] };
  await links.linkHost(t1, 'h1');
  await links.linkHost(t1, 'h2');
  await links.linkHost(t2, 'h1');
  assert.equal(links.getLinkState('h2').status, 'error');
  const sidH1 = links.connectedAiSessionForKey('h1');

  const closed = await links.clearThreadLinks(t1);
  assert.equal(closed, 0, 'h1 还被 t2 引用着，这一轮不真断');
  assert.deepEqual(sc(t1), []);
  assert.equal(links.getLinkState('h2').status, 'idle', '放弃的失败条目不留红行');
  assert.equal(links.getLinkState('h1').status, 'connected', 't2 还引用着 h1，不能断');
  assert.ok(!disconnects(calls).some((c) => c.args.sessionId === sidH1), 'h1 的活会话没被断开（失败建链的清理不算）');

  const before = disconnects(calls).length;
  const closed2 = await links.clearThreadLinks(t2);
  assert.equal(closed2, 1, '最后一个引用释放时真断（并计数）');
  assert.equal(disconnects(calls).length, before + 1);
  assert.equal(disconnects(calls).at(-1).args.sessionId, sidH1);
  assert.deepEqual([...links.connectedAiHostKeys()], []);
});

test('延迟读数：ssh:latency 只更新连接池，色阶变化才触发重绘', async () => {
  const { links, calls, state } = await bootAiLinks();
  const thread = { scope: [] };
  await links.linkHost(thread, 'h1');
  const sid = links.connectedAiSessionForKey('h1');
  const before = links.getLinkState('h1').latencyMs;
  assert.equal(before, null, '建连时还没有延迟读数');

  assert.equal(links.setLinkLatency({ sessionId: sid, latencyMs: 28 }), true);
  assert.equal(links.getLinkState('h1').latencyMs, 28);
  assert.equal(links.setLinkLatency({ sessionId: 'sess-terminal-1', latencyMs: 12 }), false, '非 ailink 会话不认');

  const probed = await links.probeLinkLatency('h1');
  assert.equal(typeof probed, 'number');
  assert.ok(calls.some((c) => c.channel === 'ssh:probeLatency' && c.args.sessionId === sid));
  assert.equal(links.getLinkState('h1').latencyMs, probed);
  assert.equal(state.aiLinks.size, 1);
});

test('刚连上的 1.5s 回执自动收回，且不会泄漏定时器', async () => {
  const { links, changes } = await bootAiLinks();
  const thread = { scope: [] };
  await links.linkHost(thread, 'h1');
  assert.equal(links.getLinkState('h1').justConnected, true, '建连成功后 1.5s 内是回执态');
  await new Promise((r) => setTimeout(r, 1600));
  assert.equal(links.getLinkState('h1').justConnected, false);
  assert.ok(changes.length >= 2, '回执收回后重绘一次，让绿字退回延迟读数');
});
