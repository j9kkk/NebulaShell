import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FILTER_VISIBLE_THRESHOLD,
  JUMP_BUFFER_RESET_MS,
  collapseMenuSeparators,
  filterMenuItems,
  findJumpTarget,
  isMenuSeparator,
  matchMenuScore,
  nextJumpBuffer,
  shouldShowMenuFilter,
  visibleMenuCount,
} from './menu-filter.js';

const editItem = { label: '编辑主机…', keywords: ['edit', 'bj', 'host', '编辑'] };
const cloneItem = { label: '克隆主机', keywords: ['clone', 'klzj', 'copy'] };
const deleteItem = { label: '删除主机', keywords: ['delete', 'sc', 'danger'], danger: true };
const newFile = { label: '新增文件分屏', keywords: ['new file split', 'xjwjpf', 'split'] };

test('分隔线判定兼容 "-" 与 { sep: true }', () => {
  assert.equal(isMenuSeparator('-'), true);
  assert.equal(isMenuSeparator({ sep: true }), true);
  assert.equal(isMenuSeparator(editItem), false);
  assert.equal(isMenuSeparator(null), false);
});

test('matchMenuScore:中文子串、英文别名、拼音首字母都命中', () => {
  assert.ok(matchMenuScore(editItem, '编辑') >= 800);
  assert.ok(matchMenuScore(editItem, 'edit') >= 600);
  assert.ok(matchMenuScore(editItem, 'bj') >= 500);
  assert.equal(matchMenuScore(editItem, 'zzzz'), 0);
  assert.equal(matchMenuScore('-', 'bj'), 0);
  // 多词英文短语的缩写也能命中
  assert.ok(matchMenuScore(newFile, 'xjwjpf') > 0);
  assert.ok(matchMenuScore(newFile, 'nfs') > 0);
});

test('matchMenuScore:空查询视为全部命中,大小写与空白不敏感', () => {
  assert.equal(matchMenuScore(editItem, ''), 1);
  assert.equal(matchMenuScore(editItem, '   '), 1);
  assert.ok(matchMenuScore(editItem, ' EDIT ') > 0);
});

test('filterMenuItems 保持原顺序,不重排也不丢分隔线', () => {
  const items = [editItem, '-', cloneItem, '-', deleteItem];
  const hit = filterMenuItems(items, '主机');
  assert.deepEqual(hit.filter((it) => it !== '-'), [editItem, cloneItem, deleteItem]);
  const acronym = filterMenuItems(items, 'klzj');
  assert.deepEqual(acronym.filter((it) => it !== '-'), [cloneItem]);
});

test('filterMenuItems 无命中时只剩分隔线,折叠后为空', () => {
  const items = [editItem, '-', cloneItem];
  const filtered = filterMenuItems(items, 'qqqq');
  assert.equal(visibleMenuCount(filtered), 0);
  assert.deepEqual(collapseMenuSeparators(filtered), []);
});

test('collapseMenuSeparators:首、尾、连续分隔线全部省掉,组间只留一条', () => {
  const a = { label: 'a' };
  const b = { label: 'b' };
  const out = collapseMenuSeparators(['-', a, '-', '-', b, '-']);
  assert.deepEqual(out, [a, '-', b]);
  assert.deepEqual(collapseMenuSeparators(['-', '-']), []);
  assert.deepEqual(collapseMenuSeparators([{ sep: true }, a]), [a]);
});

test('shouldShowMenuFilter:auto 只在可见项 > 8 时出现', () => {
  assert.equal(FILTER_VISIBLE_THRESHOLD, 8);
  assert.equal(shouldShowMenuFilter(8), false);
  assert.equal(shouldShowMenuFilter(9), true);
  assert.equal(shouldShowMenuFilter(9, false), false);
  assert.equal(shouldShowMenuFilter(2, true), true);
  assert.equal(shouldShowMenuFilter(0), false);
});

test('visibleMenuCount 不把分隔线与空槽算作可见项', () => {
  assert.equal(visibleMenuCount([editItem, '-', null, cloneItem]), 2);
});

test('nextJumpBuffer:600ms 内的连击拼接,超时重新开始', () => {
  assert.equal(JUMP_BUFFER_RESET_MS, 600);
  assert.equal(nextJumpBuffer('', 'k', 1000, 0), 'k');
  assert.equal(nextJumpBuffer('k', 'l', 1300, 1000), 'kl');
  assert.equal(nextJumpBuffer('kl', 'z', 2500, 1900), 'z');
  // 非单字符(方向键、功能键)清空缓冲
  assert.equal(nextJumpBuffer('kl', 'ArrowDown', 1100, 1000), '');
});

test('findJumpTarget:从当前项之后环形查找,并跳过分隔线', () => {
  const items = [editItem, '-', cloneItem, '-', deleteItem];
  const rows = [editItem, cloneItem, deleteItem];
  assert.equal(findJumpTarget(items, 'k'), 1);
  assert.equal(findJumpTarget(rows, 'kl'), 1);
  assert.equal(findJumpTarget(rows, 'kl', 0), 1);
  assert.equal(findJumpTarget(rows, 'kl', 1), 1);
  assert.equal(findJumpTarget(rows, 'qqq'), -1);
  assert.equal(findJumpTarget(rows, ''), -1);
  assert.equal(findJumpTarget(['-'], 'a'), -1);
});

test('findJumpTarget:多字符是前缀细化(不跳过当前命中项),同字符重复才轮转', () => {
  const openFile = { label: '打开文件', keywords: ['dkwj'] };
  const openDir = { label: '打开目录', keywords: ['dkml'] };
  const rows = [openFile, openDir];
  assert.equal(findJumpTarget(rows, 'd'), 0, '敲 d 落到第 0 项');
  // d→k 是细化:第 0 项仍然匹配 dk,必须停在原处 —— 旧实现用 i > fromIndex 会跳到第 1 项
  assert.equal(findJumpTarget(rows, 'dk', 0), 0);
  // 继续敲 m:只有第 1 项匹配,才向后跳
  assert.equal(findJumpTarget(rows, 'dkm', 0), 1);
  // 单字符在候选间轮转:停在第 0 项再敲 d → 下一项
  assert.equal(findJumpTarget(rows, 'd', 0), 1);
  // 同字符重复按轮转处理,不当作 "dd" 细化
  assert.equal(findJumpTarget(rows, 'dd', 0), 1);
  // 细化失败就停在原处(返回 -1),不再回落跳去别的命中项
  assert.equal(findJumpTarget(rows, 'dkz', 0), -1);
});

test('findJumpTarget:中后段起步的多字符细化必须环形回绕(不线性截断)', () => {
  // R2 回归:焦点在索引 2 敲 d 先命中下方「只读模式(readonly)」→ 索引 3;
  // 继续敲 k 时上方「打开文件(dkwj)」才是 dk 的真命中,必须回绕,不能只扫 [3..末尾]。
  const openFile = { label: '打开文件', keywords: ['dkwj'] };
  const openDir = { label: '打开目录', keywords: ['dkml'] };
  const editHost = { label: '编辑主机', keywords: ['bj'] };
  const readonly = { label: '只读模式', keywords: ['readonly', 'zd'] };
  const delHost = { label: '删除主机', keywords: ['delete', 'sc'] };
  const rows = [openFile, openDir, editHost, readonly, delHost];
  assert.equal(findJumpTarget(rows, 'd', 2), 3, '单字符 d 从索引 2 轮转到只读模式');
  assert.equal(findJumpTarget(rows, 'dk', 3), 0, 'dk 回绕命中上方的打开文件');
  assert.equal(findJumpTarget(rows, 'dkm', 3), 1, 'dkm 继续回绕命中打开目录');
  // 末项起跳同样能回绕;当前项自身仍参与匹配(step 0)
  assert.equal(findJumpTarget(rows, 'dkml', 4), 1);
  assert.equal(findJumpTarget(rows, 'dkwj', 1), 0);
});

test('findJumpTarget 命中禁用项也返回(菜单里禁用项可聚焦、显示原因)', () => {
  const rows = [{ label: '删除主机', keywords: ['delete', 'sc'], disabled: true }];
  assert.equal(findJumpTarget(rows, 'sc'), 0);
});

test('菜单项缺 keywords 时不抛错,只按标签匹配', () => {
  const bare = { label: '重命名…' };
  assert.ok(matchMenuScore(bare, '重命名') > 0);
  assert.equal(matchMenuScore(bare, 'rename'), 0);
  assert.equal(findJumpTarget([bare], 'ren'), -1);
});