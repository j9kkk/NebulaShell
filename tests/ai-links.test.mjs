import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { loadVmGraph } from './helpers/vm-graph.mjs';

const HOSTS = [
  { id: 'h1', name: 'web-a', host: '10.0.0.1', user: 'root', port: 22 },
  { id: 'h2', name: 'db-b', host: '10.0.0.2', user: 'deploy', port: 22 },
  { id: 'h3', name: 'cache-c', host: '10.0.0.3', user: 'root', port: 22 },
];

const tick = () => new Promise((r) => setTimeout(r, 0));
async function waitFor(check, timeoutMs = 800) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('waitFor timeout');
}

/// 起一个真实 ai-links 模块（含 ai-links/pool.js、operations.js、ai-target-state/ai-scope 真代码）。
/// 只把 core.js（IPC + state）替换成可观测桩；后端用独立 liveSids 集合模拟存活会话，
/// 并能按需挂起 ssh:connect / ssh:disconnect 以覆盖并发、超时与清空的真实时序。
async function bootAiLinks({ failConnect = () => false } = {}) {
  const calls = [];
  const state = { hosts: HOSTS.map((h) => ({ ...h })), aiLinks: new Map(), sessions: new Map() };
  let seq = 0;
  const backend = {
    liveSids: new Set(),
    pendingConnects: [],
    pendingDisconnects: [],
    holdConnects: false,
    holdDisconnects: false,
    failDisconnect: 0,
  };
  const api = (channel, args = {}) => {
    calls.push({ channel, args });
    if (channel === 'ssh:connect') {
      const reason = failConnect(args.hostId);
      if (reason) return Promise.reject(new Error(reason));
      if (backend.holdConnects) {
        return new Promise((resolve, reject) => {
          backend.pendingConnects.push({
            args: { ...args },
            succeed: () => {
              backend.liveSids.add(args.sessionId);
              resolve({ ok: true, sessionId: args.sessionId });
            },
            fail: (msg = 'connect failed') => reject(new Error(msg)),
          });
        });
      }
      backend.liveSids.add(args.sessionId);
      return Promise.resolve({ ok: true, sessionId: args.sessionId });
    }
    if (channel === 'ssh:disconnect') {
      if (backend.failDisconnect > 0) {
        backend.failDisconnect -= 1;
        return Promise.reject(new Error('disconnect failed'));
      }
      if (backend.holdDisconnects) {
        return new Promise((resolve, reject) => {
          backend.pendingDisconnects.push({
            args: { ...args },
            succeed: () => {
              backend.liveSids.delete(args.sessionId);
              resolve({ ok: true });
            },
            fail: (msg = 'disconnect failed') => reject(new Error(msg)),
          });
        });
      }
      backend.liveSids.delete(args.sessionId);
      return Promise.resolve({ ok: true });
    }
    if (channel === 'ssh:probeLatency') return Promise.resolve({ latencyMs: 42 + (seq % 2) });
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
    WeakMap,
    Number,
    String,
    Array,
    Object,
    Math,
  });
  const core = new vm.SyntheticModule(['api', 'state'], function () {
    this.setExport('api', api);
    this.setExport('state', state);
  }, { context });
  const { namespace: links } = await loadVmGraph('src/modules/ai-links.js', {
    context,
    stubs: { './core.js': core },
  });
  const changes = [];
  links.setLinksChangeHandler(() => changes.push(Date.now()));

  const control = {
    holdConnects: () => { backend.holdConnects = true; },
    releaseConnects: () => { backend.holdConnects = false; },
    holdDisconnects: () => { backend.holdDisconnects = true; },
    releaseDisconnects: () => { backend.holdDisconnects = false; },
    failNextDisconnect: (n = 1) => { backend.failDisconnect += n; },
    resolveNextConnect: () => {
      const item = backend.pendingConnects.shift();
      if (!item) throw new Error('no pending connect');
      item.succeed();
      return item.args;
    },
    rejectNextConnect: (msg) => {
      const item = backend.pendingConnects.shift();
      if (!item) throw new Error('no pending connect');
      item.fail(msg);
      return item.args;
    },
    resolveNextDisconnect: () => {
      const item = backend.pendingDisconnects.shift();
      if (!item) throw new Error('no pending disconnect');
      item.succeed();
      return item.args;
    },
    rejectNextDisconnect: (msg) => {
      const item = backend.pendingDisconnects.shift();
      if (!item) throw new Error('no pending disconnect');
      item.fail(msg);
      return item.args;
    },
    pendingConnects: () => backend.pendingConnects,
    pendingDisconnects: () => backend.pendingDisconnects,
    liveSids: () => [...backend.liveSids],
  };
  return { links, state, calls, changes, backend, control };
}

const connects = (calls) => calls.filter((c) => c.channel === 'ssh:connect');
const disconnects = (calls) => calls.filter((c) => c.channel === 'ssh:disconnect');
const sc = (thread) => [...(thread.scope || [])];
const pendingOf = (links, key) => links.getLinkState(key);
void pendingOf;
const tickFast = tick;

test('linkHost 建独立 ailink- 会话，成功后写范围；终端会话表全程不参与', async () => {
  const { links, state, calls, control } = await bootAiLinks();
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
  assert.deepEqual(control.liveSids(), [one[0].args.sessionId], '后端存活集合里恰好这一条 SID');
  assert.equal(state.sessions.get('sess-terminal-1').status, 'connected');
  assert.equal(state.sessions.size, 1, 'AI 建链不产生终端会话');
});

test('单飞去重：同主机并发建链只发一次 ssh:connect，第二个调用者复用同一次在途连接', async () => {
  const { links, calls, control } = await bootAiLinks();
  const t1 = { scope: [] };
  const t2 = { scope: [] };

  const [r1, r2] = await Promise.all([links.linkHost(t1, 'h2'), links.linkHost(t2, 'h2')]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(connects(calls).length, 1, '并发只建一条链路');
  assert.deepEqual(t1.scope, ['h2']);
  assert.deepEqual(t2.scope, ['h2']);
  assert.equal(links.getLinkState('h2').refs, 2, '两个对话各占一个 owner');
  assert.equal(control.liveSids().length, 1);
});

test('owners 集合：同一主机被两个对话引用时不断开，最后一 owner 离开才真断', async () => {
  const { links, calls, control } = await bootAiLinks();
  const t1 = { id: 'thread-1', scope: [] };
  const t2 = { id: 'thread-2', scope: [] };
  await links.linkHost(t1, 'h1');
  await links.linkHost(t2, 'h1');
  const sid = links.connectedAiSessionForKey('h1');
  assert.equal(links.getLinkState('h1').refs, 2);
  assert.equal(control.liveSids().length, 1);

  await links.unlinkHost(t1, 'h1');
  assert.deepEqual(t1.scope, []);
  assert.equal(disconnects(calls).length, 0, '还有一个对话在用，不能断');
  assert.equal(links.getLinkState('h1').status, 'connected');
  assert.equal(links.getLinkState('h1').refs, 1);
  assert.equal(control.liveSids().length, 1);

  await links.unlinkHost(t2, 'h1');
  assert.equal(disconnects(calls).length, 1, 'owners 归零才发 ssh:disconnect');
  assert.equal(disconnects(calls)[0].args.sessionId, sid);
  assert.equal(links.getLinkState('h1').status, 'idle', '摘条目后回到 idle');
  assert.equal(control.liveSids().length, 0, '后端存活 SID 集合归零');
});

test('终端标签关闭 / 断线不影响 AI 连接池', async () => {
  const { links, state, calls } = await bootAiLinks();
  const thread = { scope: [] };
  await links.linkHost(thread, 'h1');
  const sid = links.connectedAiSessionForKey('h1');

  state.sessions.delete('sess-terminal-1');
  assert.equal(links.handleLinkSessionStatus({ sessionId: 'sess-terminal-1', state: 'closed' }), false);
  assert.equal(links.getLinkState('h1').status, 'connected');
  assert.deepEqual(sc(thread), ['h1']);
  assert.equal(disconnects(calls).length, 0);
  assert.equal(sid, links.connectedAiSessionForKey('h1'));
});

test('中途断链：只标 disconnected 并清空读数，范围与 owners 一律保留', async () => {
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
  assert.equal(st.refs, 1, '范围与 owner 保留，等待就地重连');
  assert.deepEqual(sc(thread), ['h1'], '绝不从 thread.scope 摘主机');
  assert.equal(disconnects(calls).length, 0, '掉线不是我们主动断开，不再补发 disconnect');
  assert.deepEqual([...links.linkedSessionIds(thread)], [], '断链后不再出现在可执行会话白名单里');
});

test('error 保留失败原因；自动恢复（reviveLink）拒绝范围外主机，显式选主机（linkHost）才可入范围', async () => {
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
  const auto = await links.reviveLink(thread, 'h3', { force: true });
  assert.equal(auto.ok, false);
  assert.equal(auto.code, 'out_of_scope', '自动恢复不得把已移除主机重新加回范围');
  assert.equal(connects(calls).length, 1, '范围外 revive 不发 ssh:connect');
  assert.deepEqual(sc(thread), []);

  const explicit = await links.linkHost(thread, 'h3');
  assert.equal(explicit.ok, true, '显式选主机入口仍可加入范围');
  assert.equal(links.getLinkState('h3').status, 'connected');
  assert.equal(connects(calls).length, 2, '显式重连是新的一次建链');
  assert.deepEqual(sc(thread), ['h3'], 'explicit linkHost 写入范围');
  assert.equal(links.getLinkState('h3').refs, 1);
  const sidH3 = links.connectedAiSessionForKey('h3');
  await links.unlinkHost(thread, 'h3');
  assert.equal(disconnects(calls).filter((c) => c.args.sessionId === sidH3).length, 1, 'owner 归零后能真正断开');
});

test('同对话并发 linkHost 同一台：只写一次范围、owners 只加一次', async () => {
  const { links, calls } = await bootAiLinks();
  const thread = { id: 'same', scope: [] };
  const [a, b] = await Promise.all([links.linkHost(thread, 'h1'), links.linkHost(thread, 'h1')]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(connects(calls).length, 1, '仍然只建一条链路');
  assert.deepEqual(sc(thread), ['h1'], '范围不得出现重复主机');
  assert.equal(links.getLinkState('h1').refs, 1, '同一对话只占一个 owner');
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
  const quiet = changes.length;
  links.setLinkLatency({ sessionId: sid, latencyMs: 13 });
  assert.equal(links.getLinkState('h1').latencyMs, 13, '读数仍然更新');
  assert.equal(changes.length, quiet, '同档小抖动不触发重绘');
  links.setLinkLatency({ sessionId: sid, latencyMs: 300 });
  assert.ok(changes.length > quiet, '进红档必须重绘');
});

test('reviveLink 对健康连接不做无谓重建，并补登该对话的 owner', async () => {
  const { links, calls } = await bootAiLinks();
  const t1 = { id: 't1', scope: [] };
  const historical = { id: 't2', scope: ['h1'] };
  await links.linkHost(t1, 'h1');
  const sid = links.connectedAiSessionForKey('h1');
  const again = await links.reviveLink(historical, 'h1');
  assert.equal(again.ok, true);
  assert.equal(again.reused, true);
  assert.equal(connects(calls).length, 1, '健康链路不被重建');
  assert.equal(links.connectedAiSessionForKey('h1'), sid);
  assert.equal(links.getLinkState('h1').refs, 2, '历史共享范围恢复后两个对话都是 owner');
});

test('历史对话恢复：scope 有主机但池无条目，reviveLink(force) 原位建链并登记 owner', async () => {
  const { links, calls, control } = await bootAiLinks();
  const thread = { id: 'hist', scope: ['h1'] };
  assert.equal(links.getLinkState('h1').status, 'idle', '重启后池里还没有条目');

  const res = await links.reviveLink(thread, 'h1', { force: true });
  assert.equal(res.ok, true);
  assert.deepEqual(sc(thread), ['h1'], '原位重连不改范围');
  assert.equal(links.getLinkState('h1').status, 'connected');
  assert.equal(links.getLinkState('h1').refs, 1, 'owner 登记后 unlink 才能真断');
  assert.equal(connects(calls).length, 1, '只建一条 ailink- 连接');
  assert.equal(control.liveSids().length, 1);

  await links.unlinkHost(thread, 'h1');
  assert.deepEqual(sc(thread), [], '显式移除才出范围');
  assert.equal(links.getLinkState('h1').status, 'idle', 'owner 归零回收池条目');
  assert.equal(control.liveSids().length, 0);
});

test('历史共享范围恢复：两个历史对话共享同一主机，owners 2→1→0 且后端存活 SID 不误断', async () => {
  const { links, calls, control } = await bootAiLinks();
  const t1 = { id: 'shared-1', scope: ['h1'] };
  const t2 = { id: 'shared-2', scope: ['h1'] };
  assert.equal(links.getLinkState('h1').status, 'idle');

  const [r1, r2] = await Promise.all([links.reviveLink(t1, 'h1'), links.reviveLink(t2, 'h1')]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(connects(calls).length, 1, '共享主机只建一条链路');
  assert.equal(links.getLinkState('h1').refs, 2);
  assert.equal(control.liveSids().length, 1);
  const sid = links.connectedAiSessionForKey('h1');

  await links.clearThreadLinks(t2);
  assert.equal(repaintStillConnected(links, t1), true, '另一个对话仍保有连接');
  assert.equal(links.getLinkState('h1').refs, 1);
  assert.equal(disconnects(calls).length, 0);
  assert.equal(control.liveSids().length, 1);
  assert.equal(links.connectedAiSessionForKey('h1'), sid);

  const closed = await links.clearThreadLinks(t1);
  assert.equal(closed, 1);
  assert.equal(disconnects(calls).length, 1);
  assert.equal(disconnects(calls)[0].args.sessionId, sid);
  assert.equal(control.liveSids().length, 0);
  assert.equal(links.getLinkState('h1').status, 'idle');
  assert.equal(links.getLinkState('h1').refs, 0);
});

test('ensureScopeOwners：健康共享 SID 消费前登记 owner，refs 2→1→0 不误断', async () => {
  const { links, calls, control } = await bootAiLinks();
  const a = { id: 'own-a', scope: [] };
  const b = { id: 'own-b', scope: ['h1'] };
  await links.linkHost(a, 'h1');
  const sid = links.connectedAiSessionForKey('h1');
  assert.equal(links.getLinkState('h1').refs, 1);

  const res = await links.ensureScopeOwners(b, ['h1']);
  assert.equal(res[0].status, 'connected');
  assert.equal(res[0].reused, true);
  assert.equal(links.getLinkState('h1').refs, 2, '历史共享主机在真实回合预检时登记本对话 owner');
  assert.equal(links.connectedAiSessionForKey('h1'), sid, '不重建健康链路');
  assert.equal(connects(calls).length, 1);

  await links.clearThreadLinks(a);
  assert.equal(links.getLinkState('h1').refs, 1);
  assert.equal(control.liveSids().length, 1, '唯一持有者离开不得误断仍在用的共享 SID');
  await links.clearThreadLinks(b);
  assert.equal(control.liveSids().length, 0);
  assert.equal(links.getLinkState('h1').refs, 0);
});

test('ensureScopeOwners：idle 主机走限流 revive 建链并登记 owner', async () => {
  const { links, calls, control } = await bootAiLinks();
  const t = { id: 'own-idle', scope: ['h1'] };
  const res = await links.ensureScopeOwners(t, ['h1']);
  assert.equal(res[0].status, 'connected');
  assert.equal(links.getLinkState('h1').refs, 1);
  assert.equal(connects(calls).length, 1);
  assert.equal(control.liveSids().length, 1);
});

function repaintStillConnected(links, thread) {
  const entry = links.linksForThread(thread)[0];
  return !!(entry && entry.status === 'connected' && entry.sessionId);
}

test('linkHosts 批量超过上限时按 5 并发推进且逐台成败', async () => {
  const many = Array.from({ length: 8 }, (_, i) => ({
    id: `bulk2-${i}`, name: `bulk2-${i}`, host: `10.2.0.${i + 1}`, user: 'root', port: 22,
  }));
  const { links, state, calls } = await bootAiLinks({ failConnect: (id) => (id === 'bulk2-3' ? 'denied' : null) });
  state.hosts.push(...many);
  const thread = { scope: [] };
  const results = await links.linkHosts(thread, many.map((h) => h.id));
  assert.equal(results.length, 8);
  assert.equal(results.filter((r) => r.ok).length, 7, '一台失败不拖垮整批');
  assert.deepEqual(sc(thread), many.map((h) => h.id).filter((id) => id !== 'bulk2-3'));
  assert.equal(connects(calls).length, 8);
  assert.equal(links.getLinkState('bulk2-3').status, 'error');
});

test('linkHosts 批量后续任务与清空竞争：清空后不再发起后续主机连接，已建/在途的全部补断', async () => {
  const many = Array.from({ length: 8 }, (_, i) => ({
    id: `c-${i}`, name: `c-${i}`, host: `10.3.0.${i + 1}`, user: 'root', port: 22,
  }));
  const { links, state, calls, control } = await bootAiLinks();
  state.hosts.push(...many);
  control.holdConnects();
  const thread = { id: 'batch', scope: [] };
  const batch = links.linkHosts(thread, many.map((h) => h.id));
  await waitFor(() => control.pendingConnects().length === 5);
  assert.equal(connects(calls).length, 5, '最多 5 个在途');

  const cleared = links.clearThreadLinks(thread);
  assert.deepEqual(sc(thread), [], '清空范围立即生效');
  while (control.pendingConnects().length) control.resolveNextConnect();
  await Promise.all([batch, cleared]);
  await tickFast();

  assert.equal(connects(calls).length, 5, '清空后剩余 3 台不得再发起 ssh:connect');
  assert.equal(control.liveSids().length, 0, '在途成功一律补断，后端无泄漏 SID');
  assert.equal(disconnects(calls).length, 5, '每条过期成功都按自身 SID 补断');
  assert.equal(state.aiLinks.size, 0, '池内不留下 pending/孤儿条目');
  const results = await batch;
  assert.equal(results.length, 8);
  assert.equal(results.filter((r) => r.cancelled).length, 8, '取消的意图结果标记 cancelled');
});

test('首连期间清空：过期成功只补断自身 SID，不写范围、不残留池条目', async () => {
  const { links, state, calls, control } = await bootAiLinks();
  control.holdConnects();
  const thread = { id: 'clear-mid', scope: [] };
  const p = links.linkHost(thread, 'h1');
  await waitFor(() => control.pendingConnects().length === 1);
  const sidArgs = control.pendingConnects()[0].args;
  assert.deepEqual(sc(thread), [], '第一步建链中还没写范围');

  const c = links.clearThreadLinks(thread);
  assert.deepEqual(sc(thread), []);
  control.resolveNextConnect();
  const [res] = await Promise.all([p, c]);
  assert.equal(res.ok, false, '已撤销意图的 linkHost 返回失败');
  assert.equal(res.cancelled, true);
  assert.deepEqual(sc(thread), [], '过期成功绝不回填范围');
  assert.equal(calls.filter((x) => x.channel === 'ssh:disconnect' && x.args.sessionId === sidArgs.sessionId).length, 1);
  assert.equal(control.liveSids().length, 0);
  assert.equal(links.getLinkState('h1').status, 'idle');
  assert.equal(links.getLinkState('h1').refs, 0);
  assert.equal(state.aiLinks.size, 0, '无 owner 无 pending 后回收条目');
});

test('大范围替换：旧一代建链意图被撤销，迟到成功不写回范围；新选择正常入范围', async () => {
  const { links, state, calls, control } = await bootAiLinks();
  control.holdConnects();
  const thread = { id: 'replace', scope: [] };
  const pOld = links.linkHost(thread, 'h1');
  await waitFor(() => control.pendingConnects().length === 1);
  const oldSid = control.pendingConnects()[0].args.sessionId;

  const token = links.beginThreadScopeChange(thread);
  assert.equal(links.isThreadScopeTokenCurrent(thread, token), true);
  const pNew = links.linkHost(thread, 'h2');
  await waitFor(() => control.pendingConnects().length === 2);

  // 先让旧选择迟到成功：必须补断 h1 自身的 SID，绝不把 h1 写回 scope
  control.resolveNextConnect();
  const oldRes = await pOld;
  assert.equal(oldRes.ok, false);
  assert.equal(calls.filter((x) => x.channel === 'ssh:disconnect' && x.args.sessionId === oldSid).length, 1);
  control.resolveNextConnect();
  const newRes = await pNew;
  assert.equal(newRes.ok, true);
  await tickFast();

  assert.deepEqual(sc(thread), ['h2'], '只剩新选择');
  assert.equal(links.connectedAiSessionForKey('h1'), null);
  assert.equal(links.getLinkState('h1').status, 'idle');
  assert.equal(links.getLinkState('h2').status, 'connected');
  assert.equal(links.getLinkState('h2').refs, 1);
  assert.equal(control.liveSids().length, 1, '后端只留 h2 一条存活 SID');

  const closed = await links.clearThreadLinks(thread);
  assert.equal(closed, 1);
  assert.equal(control.liveSids().length, 0);
  assert.equal(state.aiLinks.size, 0);
});

test('超时撤销自身意图：定时器返回后迟到成功只补断自身 SID', async () => {
  const { links, state, calls, control } = await bootAiLinks();
  control.holdConnects();
  const thread = { id: 'timeout', scope: ['h1'] };
  const res = await links.reviveLink(thread, 'h1', { force: true, timeoutMs: 25 });
  assert.equal(res.ok, false);
  assert.equal(res.timeout, true);
  await waitFor(() => control.pendingConnects().length === 1);
  const sid = control.pendingConnects()[0].args.sessionId;
  control.resolveNextConnect();
  await tickFast();
  await waitFor(() => calls.filter((x) => x.channel === 'ssh:disconnect' && x.args.sessionId === sid).length === 1);
  assert.equal(control.liveSids().length, 0, '超时撤销意图后过期成功必须补断');
  assert.equal(links.getLinkState('h1').status, 'idle');
  assert.equal(links.getLinkState('h1').refs, 0);
  assert.equal(state.aiLinks.size, 0, '超时后无 owner 不残留 pending/条目');
  assert.deepEqual(sc(thread), ['h1'], '超时不改范围');
});

test('强制重连等待断开完成：旧 SID 断开前不发起新 ssh:connect，并发 force 去重', async () => {
  const { links, calls, control } = await bootAiLinks();
  const thread = { id: 'force', scope: [] };
  await links.linkHost(thread, 'h1');
  const oldSid = links.connectedAiSessionForKey('h1');
  assert.equal(connects(calls).length, 1);

  control.holdDisconnects();
  const p1 = links.reviveLink(thread, 'h1', { force: true });
  const p2 = links.reviveLink(thread, 'h1', { force: true });
  await waitFor(() => control.pendingDisconnects().length === 1);
  assert.equal(connects(calls).length, 1, '旧连接断开完成前不得新建 SID');
  assert.ok(control.liveSids().includes(oldSid));
  control.resolveNextDisconnect();
  const results = await Promise.all([p1, p2]);
  await waitFor(() => connects(calls).length === 2);
  assert.equal(results.every((r) => r.ok), true, '并发 force 共享同一次重连');
  const newSid = links.connectedAiSessionForKey('h1');
  assert.notEqual(newSid, oldSid);
  assert.equal(control.liveSids().length, 1, '稳定时后端恰好 1 条存活 SID');
  assert.ok(control.liveSids().includes(newSid));
});

test('100 轮强制重连：每轮稳定恰好 1 条存活 SID，最后一 owner 离开后归零', async () => {
  const { links, state, calls, control } = await bootAiLinks();
  const thread = { id: 'rounds', scope: [] };
  await links.linkHost(thread, 'h1');
  const sids = new Set([links.connectedAiSessionForKey('h1')]);
  for (let i = 0; i < 100; i += 1) {
    const r = await links.reviveLink(thread, 'h1', { force: true });
    assert.equal(r.ok, true, `第 ${i + 1} 轮重连成功`);
    const live = control.liveSids();
    assert.equal(live.length, 1, `第 ${i + 1} 轮稳定后恰好 1 条存活 SID`);
    assert.equal(live[0], links.connectedAiSessionForKey('h1'));
    assert.equal(links.getLinkState('h1').status, 'connected');
    assert.equal(links.getLinkState('h1').refs, 1);
    sids.add(live[0]);
  }
  assert.equal(connects(calls).length, 101, '每轮一次新建链，旧 SID 在下一轮前已断开');
  assert.equal(disconnects(calls).length, 100, '前 100 条旧 SID 每轮都等到断开');
  const closed = await links.unlinkHost(thread, 'h1');
  assert.equal(closed, 1);
  assert.equal(control.liveSids().length, 0, '解除后后端存活 SID 归零');
  assert.equal(links.getLinkState('h1').status, 'idle');
  assert.equal(state.aiLinks.size, 0);
  assert.ok(sids.size >= 2);
});

test('断开失败保留可重试清理：后续重试成功后才归零，新链不会与旧 SID 叠加', async () => {
  const { links, calls, control } = await bootAiLinks();
  const t1 = { id: 'retry-a', scope: [] };
  await links.linkHost(t1, 'h1');
  const oldSid = links.connectedAiSessionForKey('h1');
  control.failNextDisconnect(1);
  const closed = await links.unlinkHost(t1, 'h1');
  assert.equal(closed, 0, '断开失败不计关闭');
  assert.deepEqual(control.liveSids(), [oldSid], '失败后后端旧 SID 仍存活，等待重试');
  assert.equal(links.getLinkState('h1').status, 'idle');

  const remaining = await links.retryPendingLinkCleanups('h1');
  assert.equal(remaining, 0, '重试清理成功');
  assert.equal(control.liveSids().length, 0, '旧 SID 被补断');
  assert.equal(disconnects(calls).filter((x) => x.args.sessionId === oldSid).length, 2, '先失败一次再重试一次');

  // 下一次建链前也应自动补清理失败记录，避免新旧 SID 叠加
  const t2 = { id: 'retry-b', scope: [] };
  await links.linkHost(t2, 'h2');
  const sidH2 = links.connectedAiSessionForKey('h2');
  control.failNextDisconnect(1);
  await links.unlinkHost(t2, 'h2');
  assert.deepEqual(control.liveSids(), [sidH2], 'h2 断开失败保留');
  const t3 = { id: 'retry-c', scope: [] };
  const r = await links.linkHost(t3, 'h2');
  assert.equal(r.ok, true);
  const newH2 = links.connectedAiSessionForKey('h2');
  assert.notEqual(newH2, sidH2);
  assert.deepEqual(control.liveSids(), [newH2], '旧 SID 已补断，新链不与旧 SID 叠加');
  assert.equal(disconnects(calls).filter((x) => x.args.sessionId === sidH2).length, 2);
});

test('clearThreadLinks 清空范围并断开，同时清掉无人引用的失败条目', async () => {
  const { links, calls } = await bootAiLinks({ failConnect: (id) => (id === 'h2' ? 'boom' : null) });
  const t1 = { id: 'clear-1', scope: [] };
  const t2 = { id: 'clear-2', scope: [] };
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
  assert.ok(!disconnects(calls).some((c) => c.args.sessionId === sidH1), 'h1 的活会话没被断开');

  const before = disconnects(calls).length;
  const closed2 = await links.clearThreadLinks(t2);
  assert.equal(closed2, 1, '最后一个 owner 释放时真断（并计数）');
  assert.equal(disconnects(calls).length, before + 1);
  assert.equal(disconnects(calls).at(-1).args.sessionId, sidH1);
  assert.deepEqual([...links.connectedAiHostKeys()], []);
});

test('延迟读数：ssh:latency 只更新连接池，色阶变化才触发重绘', async () => {
  const { links, calls, state } = await bootAiLinks();
  const thread = { scope: [] };
  await links.linkHost(thread, 'h1');
  const sid = links.connectedAiSessionForKey('h1');
  assert.equal(links.getLinkState('h1').latencyMs, null, '建连时还没有延迟读数');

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
