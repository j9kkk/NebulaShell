// 行内 Ghost Text 补全的前缀匹配:纯函数,不碰 DOM/时间,全部用例是确定的。
import test from 'node:test';
import assert from 'node:assert/strict';
import { findInlineSuggestion } from './term-suggest.js';

const hist = (...cmds) => cmds.map((cmd, i) => ({ hostId: 'h1', host: 'root@a', cmd, at: 1000 - i }));

test('历史优先于常用命令,且历史内部按给定顺序(新→旧)取第一条', () => {
  const r = findInlineSuggestion('git st', {
    hostHistory: hist('git status --short', 'git stash list'),
    snippets: [{ name: 'status', cmd: 'git status --short' }],
  });
  assert.deepEqual(r, { full: 'git status --short', suffix: 'atus --short', source: 'history' });
});

test('历史无匹配时回落到常用命令;字符串与 {cmd} 两种形态都认', () => {
  const r = findInlineSuggestion('systemctl re', {
    hostHistory: hist('ls -la'),
    snippets: ['systemctl restart nginx', { name: 'x', cmd: 'systemctl reload sshd' }],
  });
  assert.deepEqual(r, { full: 'systemctl restart nginx', suffix: 'start nginx', source: 'snippet' });
});

test('与 prefix 完全相同的候选被跳过(没有可补的尾巴),继续找更长的', () => {
  const r = findInlineSuggestion('df -h', {
    hostHistory: hist('df -h', 'df -hT'),
  });
  assert.deepEqual(r, { full: 'df -hT', suffix: 'T', source: 'history' });
  // 只剩空白尾巴也算没有内容
  assert.equal(findInlineSuggestion('df -h', { hostHistory: hist('df -h  ') }), null);
});

test('前缀不足 2 个非空白字符 / 纯空白 / 单字符:静默', () => {
  const opts = { hostHistory: hist('sudo systemctl restart nginx') };
  assert.equal(findInlineSuggestion('', opts), null);
  assert.equal(findInlineSuggestion(' ', opts), null);
  assert.equal(findInlineSuggestion('   ', opts), null);
  assert.equal(findInlineSuggestion('\t\t', opts), null);
  assert.equal(findInlineSuggestion('s', opts), null);
  // 两个字符就够
  assert.equal(findInlineSuggestion('su', opts).suffix, 'do systemctl restart nginx');
});

test('多行/含控制字符的行不猜(续行、粘贴块、方向键残留)', () => {
  const opts = { hostHistory: hist('echo hi && ls -la') };
  assert.equal(findInlineSuggestion('echo hi\nls', opts), null);
  assert.equal(findInlineSuggestion('echo hi\r', opts), null);
  assert.equal(findInlineSuggestion('echo hi\x1b[C', opts), null);
  assert.equal(findInlineSuggestion('echo hi\x7f', opts), null);
  // 候选自身带换行/控制序列时跳过,不把脏数据画成灰字
  assert.equal(findInlineSuggestion('echo', { hostHistory: hist('echo a\necho b') }), null);
  assert.equal(findInlineSuggestion('echo', { hostHistory: hist('echo \x1b[31mred') }), null);
});

test('特殊字符按字面比较:引号、反斜杠、$、( 都参与前缀', () => {
  const opts = { hostHistory: hist('grep -rn "a|b" .', "awk '{print $1}' f", 'docker ps --format "{{.Names}}"') };
  assert.deepEqual(findInlineSuggestion('grep -rn "a|', opts), {
    full: 'grep -rn "a|b" .',
    suffix: 'b" .',
    source: 'history',
  });
  assert.equal(findInlineSuggestion("awk '{print $1", opts).suffix, "}' f");
  assert.equal(findInlineSuggestion('docker ps --format "{{.Na', opts).suffix, 'mes}}"');
  // 大小写敏感:shell 也敏感,避免 "GIT st" 补成混合大小写的残句
  assert.equal(findInlineSuggestion('GIT st', opts), null);
});

test('以空格开头的行视为刻意隐藏历史(HISTCONTROL=ignorespace),不猜', () => {
  assert.equal(findInlineSuggestion(' ls -la', { hostHistory: hist('ls -la /tmp') }), null);
});

test('空/缺省来源与坏数据不抛错', () => {
  assert.equal(findInlineSuggestion('df -h'), null);
  assert.equal(findInlineSuggestion('df -h', {}), null);
  assert.equal(findInlineSuggestion('df -h', { hostHistory: null, snippets: undefined }), null);
  assert.equal(findInlineSuggestion(null, { hostHistory: hist('df -h') }), null);
  assert.equal(findInlineSuggestion('df', { hostHistory: [null, 42, {}, { cmd: 7 }] }), null);
  assert.equal(findInlineSuggestion('df', { hostHistory: [{ cmd: '' }], snippets: [''] }), null);
});
