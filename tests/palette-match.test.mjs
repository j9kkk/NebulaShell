// 命令面板检索与排序(纯函数)。命令数据取自真实入口注册模块
// src/modules/entry/command-registry.js 的执行结果(不再从 entry.js 源码切片),
// 改名或删关键词导致常见查询搜不到时,这里会失败。
import assert from 'node:assert/strict';
import test from 'node:test';
import { fuzzyScore, matchScore, quickTargetOf, rankItems } from '../src/shared/palette-match.js';
import { captureCommandRegistry } from './helpers/entry-wiring.mjs';

const firstQuoted = (source) => {
  const m = source.match(/'([^']+)'/) || source.match(/`([^`]+)`/);
  return m ? m[1] : null;
};

async function registeredCommands() {
  const { definitions } = await captureCommandRegistry();
  return [...definitions].map(([id, def]) => {
    // 名称可以是字符串,也可以是 (ctx) => … 函数(取其中第一个字符串字面量)
    const name = typeof def.label === 'string' ? def.label : firstQuoted(def.label.toString()) || id;
    const keywords = Array.isArray(def.keywords) ? def.keywords : [];
    return { id, name, keywords: [...keywords, id] };
  });
}

const top = (query, items) => rankItems(query, items)[0]?.id;

test('常见查询:拼音首字母、英文别名、中文名都能找到分屏', async () => {
  const items = await registeredCommands();
  for (const q of ['fp', 'split', '分屏', 'FenPing']) assert.equal(top(q, items), 'pane.split', q);
});

test('更多常见查询命中预期命令', async () => {
  const items = await registeredCommands();
  const cases = {
    清屏: 'session.clear', clear: 'session.clear', qp: 'session.clear',
    重连: 'session.reconnect', reconnect: 'session.reconnect',
    广播: 'tools.broadcast', broadcast: 'tools.broadcast',
    端口: 'tools.forwards', tunnel: 'tools.forwards',
    导出: 'hosts.export', export: 'hosts.export',
    quit: 'app.quit', 退出: 'app.quit',
    设置: 'settings.open', preferences: 'settings.open', 终端设置: 'settings.open', 'api key': 'settings.open', 快捷键: 'settings.open',
    sftp: 'tab.file.add', 文件: 'tab.file.add',
    平铺: 'workspace.tile', 'new tab': 'tab.new', 指纹: 'settings.fingerprints',
  };
  for (const [q, id] of Object.entries(cases)) assert.equal(top(q, items), id, q);
});

test('排序:名称前缀 > 名称包含 > 关键词 > 模糊;同分保持原顺序', () => {
  const items = [
    { id: 'fuzzy', name: 'Spaced Long Item', keywords: [] },
    { id: 'keyword', name: 'Other', keywords: ['sli'] },
    { id: 'contains', name: 'Has sli inside', keywords: [] },
    { id: 'prefix', name: 'Slice', keywords: [] },
  ];
  assert.deepEqual(rankItems('sli', items).map((i) => i.id), ['prefix', 'contains', 'keyword', 'fuzzy']);
  assert.deepEqual(rankItems('', items).map((i) => i.id), items.map((i) => i.id), '空查询原样返回');
  assert.equal(matchScore('zzz', items[0]), 0);
});

test('多个词必须全部命中;不区分大小写', () => {
  const item = { name: '关闭当前窗格', keywords: ['close pane'] };
  assert.ok(matchScore('CLOSE pane', item) > 0);
  assert.equal(matchScore('close tab', item), 0);
});

test('模糊匹配:越紧凑得分越高', () => {
  assert.ok(fuzzyScore('abc', 'abc') > fuzzyScore('abc', 'a-b-c'));
  assert.equal(fuzzyScore('abd', 'abc'), 0);
  assert.equal(fuzzyScore('', 'abc'), 0);
});

test('快速连接目标必须带 user@,端口合法', () => {
  assert.deepEqual(quickTargetOf('root@10.0.0.8:2222'), { username: 'root', host: '10.0.0.8', port: 2222 });
  assert.deepEqual(quickTargetOf(' deploy@example.com '), { username: 'deploy', host: 'example.com', port: 22 });
  assert.equal(quickTargetOf('example.com'), null, '不带 user@ 不出现快速连接(否则每个检索词都会冒出来)');
  assert.equal(quickTargetOf('root@host:70000'), null);
  assert.equal(quickTargetOf('root@host:0'), null, '显式端口 0 非法,不能被 || 22 兜底成静默连 22');
  assert.equal(quickTargetOf('分屏'), null);
});
