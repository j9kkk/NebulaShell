// 纯函数单测：双轨会话模型 / 搜索 / 漏斗筛选 / Markdown 导出。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_MAX_THREADS,
  MAX_MAX_THREADS,
  MIN_MAX_THREADS,
  buildSnippet,
  filterThreads,
  hydrateThread,
  normalizeMaxThreads,
  pushThreadEntry,
  snapshotThread,
  threadExportName,
  threadHostKeys,
  threadMessageCount,
  threadToMarkdown,
  MAX_ENTRIES_PER_THREAD,
} from '../src/shared/ai-thread-store.js';

function makeThread(over = {}) {
  return {
    id: 'th-1',
    title: 'Nginx 503 排查',
    scope: ['host-a'],
    history: [
      { role: 'user', content: 'upstream timed out 怎么查' },
      { role: 'assistant', content: '先看 nginx error.log 的 worker_connections' },
    ],
    entries: [
      { kind: 'message', role: 'user', text: 'upstream timed out 怎么查' },
      { kind: 'tool', name: 'tail_file', command: 'tail -n 50 /var/log/nginx/error.log', text: 'upstream timed out' },
    ],
    pinned: false,
    updatedAt: 1000,
    createdAt: 900,
    ...over,
  };
}

test('maxThreads 钳制与 Rust 同口径（默认 100，20..=500）', () => {
  assert.equal(DEFAULT_MAX_THREADS, 100);
  assert.equal(normalizeMaxThreads(undefined), 100);
  assert.equal(normalizeMaxThreads(null), 100);
  assert.equal(normalizeMaxThreads(''), 100);
  assert.equal(normalizeMaxThreads(5), MIN_MAX_THREADS);
  assert.equal(normalizeMaxThreads(19), MIN_MAX_THREADS);
  assert.equal(normalizeMaxThreads(20), 20);
  assert.equal(normalizeMaxThreads(64), 64);
  assert.equal(normalizeMaxThreads(500), 500);
  assert.equal(normalizeMaxThreads(501), MAX_MAX_THREADS);
  assert.equal(normalizeMaxThreads(9999), MAX_MAX_THREADS);
});

test('标题 / 正文 / 命令全文搜索都命中，并给出 1 行片段与高亮片段', () => {
  const t = makeThread();
  const byTitle = filterThreads([t], { query: '503' });
  assert.equal(byTitle.rows.length, 1);
  assert.equal(byTitle.rows[0].where, 'title');

  const byBody = filterThreads([t], { query: 'worker_connections' });
  assert.equal(byBody.rows.length, 1);
  assert.equal(byBody.rows[0].where, 'body');
  assert.equal(byBody.rows[0].snippet.match, 'worker_connections');
  assert.ok(byBody.rows[0].snippet.text.includes('worker_connections'));

  const byCommand = filterThreads([t], { query: 'tail -n 50' });
  assert.equal(byCommand.rows.length, 1);
  assert.equal(byCommand.rows[0].where, 'command');
  assert.equal(byCommand.rows[0].snippet.match, 'tail -n 50');

  const miss = filterThreads([t], { query: '不存在的词' });
  assert.equal(miss.rows.length, 0);
  assert.equal(miss.total, 1, '总数仍然给出，供「命中 / 总数」显示');
  assert.equal(miss.active, true);
});

test('主机名与标签也参与搜索', () => {
  const hosts = [{ __key: 'host-a', name: 'edge-hk-01', host: '10.0.0.9' }];
  const t = makeThread();
  assert.equal(filterThreads([t], { query: 'edge-hk', hosts }).rows.length, 1);
  assert.equal(filterThreads([t], { query: '10.0.0.9', hosts }).rows.length, 1);
  assert.equal(filterThreads([t], { query: 'host-a' }).rows.length, 1);
});

test('漏斗筛选：全部 / 当前主机（交集）/ 纯对话 / 已置顶', () => {
  const a = makeThread({ id: 'a', scope: ['host-a', 'host-b'] });
  const b = makeThread({ id: 'b', scope: [] });
  const c = makeThread({ id: 'c', scope: ['host-c'], pinned: true });
  const all = [a, b, c];

  assert.deepEqual(filterThreads(all, { filter: 'all' }).list.map((t) => t.id), ['a', 'b', 'c']);

  const hostHit = filterThreads(all, { filter: 'host', currentKeys: ['host-b'] });
  assert.deepEqual(hostHit.list.map((t) => t.id), ['a'], '交集命中：host-b 在线程 scope 内');

  const hostMiss = filterThreads(all, { filter: 'host', currentKeys: ['host-z'] });
  assert.equal(hostMiss.rows.length, 0);
  assert.equal(hostMiss.active, true);

  assert.deepEqual(filterThreads(all, { filter: 'chat' }).list.map((t) => t.id), ['b']);
  assert.deepEqual(filterThreads(all, { filter: 'pinned' }).list.map((t) => t.id), ['c']);

  // 筛选 + 搜索叠加
  const both = filterThreads(all, { filter: 'chat', query: 'nginx' });
  assert.deepEqual(both.list.map((t) => t.id), ['b']);
  assert.equal(both.total, 3);
});

test('双轨快照只保留可序列化字段，hydrate 后结构完整', () => {
  const t = makeThread();
  t.containerEl = { fake: true };
  t.req = { id: 'r1' };
  t.draft = '草稿';
  const snap = snapshotThread(t);
  assert.equal(snap.containerEl, undefined);
  assert.equal(snap.req, undefined);
  assert.equal(snap.draft, undefined);
  assert.equal(snap.history.length, 2);
  assert.equal(snap.entries.length, 2);
  assert.equal(snap.updatedAt, 1000);

  const back = hydrateThread(snap);
  assert.equal(back.id, 'th-1');
  assert.equal(back.containerEl, null);
  assert.equal(back.req, null);
  assert.deepEqual(back.scope, ['host-a']);
  assert.equal(back.history.length, 2);
  assert.equal(back.entries.length, 2);
});

test('entries 与 history 分离：压缩 history 不影响 UI 时间线', () => {
  const t = makeThread();
  t.entries.push({ kind: 'thinking', text: '先确认 upstream 是否可达' });
  // 模拟 compactThread：history 被摘要替换
  t.history = [{ role: 'assistant', content: '（压缩摘要）' }];
  const snap = snapshotThread(t);
  assert.equal(snap.history.length, 1);
  assert.equal(snap.entries.length, 3);
  const md = threadToMarkdown(hydrateThread(snap));
  assert.match(md, /upstream timed out 怎么查/, 'UI 历史仍在导出里');
  assert.match(md, /思考：先确认 upstream 是否可达/);
});

test('导出 Markdown：entries 优先，缺失时退回 history', () => {
  const withEntries = threadToMarkdown(makeThread());
  assert.match(withEntries, /^# Nginx 503 排查/);
  assert.match(withEntries, /tail -n 50 \/var\/log\/nginx\/error\.log/);
  assert.match(withEntries, /主机：host-a/);

  const historyOnly = threadToMarkdown({ title: '纯对话', history: [{ role: 'user', content: '你好' }] });
  assert.match(historyOnly, /## 我/);
  assert.match(historyOnly, /你好/);
});

test('条目计数按 UI 时间线算，不被压缩过的 history 长度误导', () => {
  const t = makeThread();
  t.entries.push({ kind: 'text', text: '再看连接数' });
  assert.equal(threadMessageCount(t), 2, 'message 条目 + text 条目各算 1 条');
  const toolOnly = { id: 'y', entries: [{ kind: 'tool', name: 'read_file' }], history: [{ role: 'user', content: 'x' }] };
  assert.equal(threadMessageCount(toolOnly), 1, '工具步骤不算对话条数，退回 history 长度');
  assert.equal(threadHostKeys(t).join(','), 'host-a');
  assert.equal(threadHostKeys({ hostId: 'h9' }).join(','), 'h9');
});

test('entries 有上限，超出丢最旧', () => {
  const t = { id: 'x', entries: [] };
  for (let i = 0; i < MAX_ENTRIES_PER_THREAD + 5; i++) {
    pushThreadEntry(t, { kind: 'text', text: `line ${i}` });
  }
  assert.equal(t.entries.length, MAX_ENTRIES_PER_THREAD);
  assert.equal(t.entries[t.entries.length - 1].text, `line ${MAX_ENTRIES_PER_THREAD + 4}`);
});

test('片段生成：长文本按命中词居中截断', () => {
  const long = 'a'.repeat(200) + 'needle' + 'b'.repeat(200);
  const snip = buildSnippet(long, 'needle');
  assert.equal(snip.match, 'needle');
  assert.ok(snip.text.startsWith('…'));
  assert.ok(snip.text.endsWith('…'));
  assert.ok(snip.text.length < 120);
});

test('导出文件名过滤非法字符', () => {
  assert.equal(threadExportName('nginx / 503: 排查'), 'nginx - 503- 排查.md');
  assert.equal(threadExportName('   '), 'ai-thread.md');
});
