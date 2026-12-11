// 远程在线编辑器的纯逻辑单测:脏态判定、行列计算、缩进、查找命中、冲突/错误分流。
// 这些函数是编辑器与后端契约之间唯一会"算错"的地方(其余是 DOM 绑定)。
import { test } from 'node:test';
import assert from 'node:assert/strict';

// core.js 在模块顶层读 PLATFORM/location,给最小桩后再动态 import
globalThis.navigator ??= { userAgent: 'node' };
globalThis.document ??= { querySelector: () => null, addEventListener() {}, querySelectorAll: () => [] };
globalThis.window ??= globalThis;
const ed = await import('./remote-editor.js');

test('cursorAt: 行列从 1 起,换行即换行', () => {
  const text = 'abc\ndef\n';
  assert.deepEqual(ed.cursorAt(text, 0), { line: 1, col: 1 });
  assert.deepEqual(ed.cursorAt(text, 3), { line: 1, col: 4 }); // 行尾
  assert.deepEqual(ed.cursorAt(text, 4), { line: 2, col: 1 }); // 第二行开头
  assert.deepEqual(ed.cursorAt(text, 7), { line: 2, col: 4 });
  assert.deepEqual(ed.cursorAt(text, text.length), { line: 3, col: 1 });
  // 越界位置被钳住,不抛错(失焦/程序化 setSelectionRange 后可能越界)
  assert.deepEqual(ed.cursorAt(text, 999), { line: 3, col: 1 });
  assert.deepEqual(ed.cursorAt(text, -5), { line: 1, col: 1 });
});

test('lineCount: 空内容也算 1 行,行号栏不会塌成 0', () => {
  assert.equal(ed.lineCount(''), 1);
  assert.equal(ed.lineCount('a'), 1);
  assert.equal(ed.lineCount('a\nb'), 2);
  assert.equal(ed.lineCount('a\nb\n'), 3); // 末尾换行 = 有第 3 个空行(与 textarea 一致)
});

test('isDirty: 与基线逐字比较,换行风格差异也算脏', () => {
  ed.ed.baseline = 'a\nb\n';
  assert.equal(ed.isDirty('a\nb\n'), false);
  assert.equal(ed.isDirty('a\nb\n\n'), true);
  assert.equal(ed.isDirty('a\nB\n'), true);
  ed.ed.baseline = '';
});

test('indentSelection: 单光标插入两空格并移动光标', () => {
  const r = ed.indentSelection('ab', 1, 1);
  assert.equal(r.text, 'a  b');
  assert.deepEqual([r.start, r.end], [3, 3]);
});

test('indentSelection: 单光标 Shift+Tab 吃掉左侧一个缩进单位', () => {
  const r = ed.indentSelection('a  b', 3, 3, true);
  assert.equal(r.text, 'ab');
  assert.deepEqual([r.start, r.end], [1, 1]);
  // 左侧没有缩进时原样返回(不吞字符)
  const same = ed.indentSelection('ab', 1, 1, true);
  assert.equal(same.text, 'ab');
  assert.deepEqual([same.start, same.end], [1, 1]);
});

test('indentSelection: 多行选区整体缩进/反缩进,选区随之平移', () => {
  const text = 'a\nb\nc';
  const ind = ed.indentSelection(text, 0, 5); // 选中 3 行
  assert.equal(ind.text, '  a\n  b\n  c');
  assert.equal(ind.end, 5 + 3 * 2, '每行加 2 空格,选区末端 +6');
  const back = ed.indentSelection(ind.text, ind.start, ind.end, true);
  assert.equal(back.text, text, '反缩进回到原文');
});

test('indentSelection: 反缩进遇到 Tab 缩进也能吃掉一个字符', () => {
  const r = ed.indentSelection('\ta\n\tb', 0, 4, true);
  assert.equal(r.text, 'a\nb');
});

test('findAll: 字面量、大小写不敏感、不重叠、命中上限', () => {
  assert.deepEqual(ed.findAll('aXaXa', 'a'), [0, 2, 4]);
  assert.deepEqual(ed.findAll('ABCabc', 'abc'), [0, 3]);
  assert.deepEqual(ed.findAll('aaaa', 'aa'), [0, 2], '命中不重叠');
  assert.deepEqual(ed.findAll('abc', ''), []);
  assert.deepEqual(ed.findAll('abc', 'zzz'), []);
  assert.equal(ed.findAll('a'.repeat(6000), 'a').length, 5000, '上限 5000');
});

test('stepHit: 循环前进/后退,零命中返回 -1', () => {
  const hits = [2, 8, 14];
  assert.equal(ed.stepHit(hits, 0), 2);
  assert.equal(ed.stepHit(hits, 5), 8);
  assert.equal(ed.stepHit(hits, 20), 2, '末尾回到首个');
  assert.equal(ed.stepHit(hits, 9, -1), 8);
  assert.equal(ed.stepHit(hits, 2, -1), 14, '首个回退到末尾');
  assert.equal(ed.stepHit([], 0), -1);
});

test('hitOrdinal: x/N 计数用序号(偏移不能当下标,否则渲染 180/2)', () => {
  const hits = [2, 8, 14];
  assert.equal(ed.hitOrdinal(hits, 2), 0);
  assert.equal(ed.hitOrdinal(hits, 8), 1);
  assert.equal(ed.hitOrdinal(hits, 14), 2);
  assert.equal(ed.hitOrdinal(hits, 9), -1, '不是命中偏移就没有序号');
  assert.equal(`${ed.hitOrdinal(hits, 8) + 1}/${hits.length}`, '2/3');
});

test('normalizeForSave: CRLF/孤立 CR 一律归一成 \\n(与后端顺序一致,避免 \\r\\r\\n)', () => {
  assert.equal(ed.normalizeForSave('a\r\nb'), 'a\nb');
  assert.equal(ed.normalizeForSave('a\rb'), 'a\nb');
  assert.equal(ed.normalizeForSave('a\nb'), 'a\nb');
});

test('errorCode/errorText: 按码分流,中文提示去掉前缀', () => {
  assert.equal(ed.errorCode('E_BINARY: 二进制文件不支持在线编辑'), 'E_BINARY');
  assert.equal(ed.errorCode('E_TOO_LARGE: 文件 3.0 MiB 超限'), 'E_TOO_LARGE');
  assert.equal(ed.errorCode('E_NOT_FILE: 目录不支持'), 'E_NOT_FILE');
  assert.equal(ed.errorCode('连接已断开'), '');
  assert.equal(ed.errorCode(''), '');
  assert.equal(ed.errorText('E_BINARY: 二进制文件不支持在线编辑'), '二进制文件不支持在线编辑');
  assert.equal(ed.errorText('连接已断开'), '连接已断开');
});

test('fmtBytes: B/KiB/MiB 边界', () => {
  assert.equal(ed.fmtBytes(0), '0 B');
  assert.equal(ed.fmtBytes(1023), '1023 B');
  assert.equal(ed.fmtBytes(1024), '1.0 KiB');
  assert.equal(ed.fmtBytes(2 * 1024 * 1024), '2.0 MiB');
});

test('isDirty: 只把回写换行风格从 LF 切到 CRLF 也算脏(否则保存按钮永远 disabled)', () => {
  ed.ed.baseline = 'a\n';
  ed.ed.baselineEol = 'lf';
  ed.ed.eol = 'crlf';
  assert.equal(ed.isDirty('a\n'), true, 'EOL 变化同样是未保存改动');
  ed.ed.eol = 'lf';
  assert.equal(ed.isDirty('a\n'), false);
  ed.ed.baseline = '';
});

/* ---------- 状态机:冲突三分支 / 正文编辑不抢光标 ----------
 * saveRemoteEditor 的冲突处理是唯一把「用户选择」变成二次写/重载的地方,
 * 光测纯函数测不到接线错误;这里给 document + window.nebula 打最小桩,
 * 跑真实的分支代码(按钮 onchange/onclick 都来自模块自己)。 */

function fakeEl(id = '') {
  const cls = new Set();
  const listeners = {};
  const el = {
    id, tagName: 'DIV', value: '', textContent: '', innerHTML: '', className: '',
    disabled: false, placeholder: '', title: '', inert: false, tabIndex: 0,
    scrollTop: 0, scrollLeft: 0, clientHeight: 400, offsetHeight: 400,
    selectionStart: 0, selectionEnd: 0, style: {}, dataset: {}, children: [],
    _on: listeners,
    classList: {
      add: (...c) => c.forEach((x) => cls.add(x)),
      remove: (...c) => c.forEach((x) => cls.delete(x)),
      contains: (c) => cls.has(c),
      toggle: (c, on) => { const want = on === undefined ? !cls.has(c) : !!on; want ? cls.add(c) : cls.delete(c); return want; },
    },
    setAttribute() {}, removeAttribute() {}, getAttribute() { return null; }, hasAttribute() { return false; },
    querySelector: () => null, querySelectorAll: () => [], closest: () => null,
    contains: () => true, getClientRects: () => [], focus() {}, select() {},
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    removeEventListener() {},
    setSelectionRange(s, t) { el.selectionStart = s; el.selectionEnd = t; },
    appendChild() {}, append() {}, remove() {}, isConnected: true,
  };
  return el;
}

const elements = new Map();
const doc = {
  querySelector(sel) {
    if (!elements.has(sel)) elements.set(sel, fakeEl(String(sel).replace(/^#/, '')));
    return elements.get(sel);
  },
  querySelectorAll: () => [],
  createElement: () => fakeEl(),
  createTextNode: (t) => ({ nodeValue: t }),
  addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
  get activeElement() { return null; }, body: fakeEl('body'), documentElement: fakeEl('html'),
};
globalThis.document = doc;
globalThis.getComputedStyle ??= () => ({ lineHeight: '20px' });

const writeQueue = [];
const apiCalls = [];
globalThis.nebula = {
  invoke: async (channel, payload) => {
    apiCalls.push({ channel, payload });
    if (channel === 'sftp:readText') {
      return { ok: true, data: { path: payload.remotePath, content: 'remote\n', sha256: 'b'.repeat(64), size: 7, mtime: 1, mode: 0o644, eol: 'lf' } };
    }
    // 队列项可以是普通响应对象,也可以是返回 Promise 的函数(延迟回包用)
    const next = writeQueue.shift() || { ok: false, error: 'no queued response' };
    return typeof next === 'function' ? next() : next;
  },
};

const bodyEl = () => doc.querySelector('#remote-editor-input');
const tick = () => new Promise((r) => setTimeout(r, 0));

function seedDirty(local = 'local\n') {
  elements.clear();
  writeQueue.length = 0;
  apiCalls.length = 0;
  ed.ed.sessionId = 's1';
  ed.ed.path = '/home/user/x.conf';
  ed.ed.baseline = 'remote\n';
  ed.ed.baselineEol = 'lf';
  ed.ed.eol = 'lf';
  ed.ed.sha256 = 'a'.repeat(64);
  ed.ed.dirty = true;
  ed.ed.saving = false;
  ed.ed.loading = false;
  bodyEl().value = local;
  bodyEl().selectionStart = local.length;
  bodyEl().selectionEnd = local.length;
}

const conflictResp = { ok: true, data: { saved: false, conflict: true, currentSha256: 'c'.repeat(64), message: '远端文件已被修改' } };
const writeCount = () => apiCalls.filter((c) => c.channel === 'sftp:writeText').length;

test('冲突 → 取消:只写一次,保留脏态与本地内容', async () => {
  seedDirty();
  writeQueue.push(conflictResp);
  const p = ed.saveRemoteEditor();
  await tick();
  elements.get('#btn-re-conflict-cancel').onclick();
  const r = await p;
  assert.equal(r.conflict, true);
  assert.equal(r.saved, false);
  assert.equal(writeCount(), 1, '取消不能再发一次写');
  assert.equal(ed.ed.dirty, true, '取消后仍是脏态');
  assert.equal(bodyEl().value, 'local\n');
});

test('冲突 → 强制覆盖:第二次写带 force:true,成功后清脏态', async () => {
  seedDirty();
  writeQueue.push(conflictResp);
  writeQueue.push({ ok: true, data: { saved: true, conflict: false, sha256: 'd'.repeat(64), size: 6, mtime: 2 } });
  const p = ed.saveRemoteEditor();
  await tick();
  elements.get('#btn-re-conflict-force').onclick();
  const r = await p;
  assert.equal(r.saved, true);
  const writes = apiCalls.filter((c) => c.channel === 'sftp:writeText');
  assert.equal(writes.length, 2);
  assert.equal(writes[1].payload.force, true, '强制覆盖必须带 force');
  assert.equal(ed.ed.dirty, false);
  assert.equal(ed.ed.baseline, 'local\n', '基线跟到刚写回的内容');
  assert.equal(ed.ed.sha256, 'd'.repeat(64));
});

test('冲突 → 重新加载:按远端内容重置,不写远端', async () => {
  seedDirty();
  writeQueue.push(conflictResp);
  const p = ed.saveRemoteEditor();
  await tick();
  elements.get('#btn-re-conflict-reload').onclick();
  const r = await p;
  assert.equal(r.reloaded, true);
  assert.equal(writeCount(), 1, '重新加载不能回写远端');
  assert.ok(apiCalls.some((c) => c.channel === 'sftp:readText'));
  assert.equal(ed.ed.baseline, 'remote\n');
  assert.equal(bodyEl().value, 'remote\n');
  assert.equal(ed.ed.dirty, false);
  assert.equal(ed.ed.sha256, 'b'.repeat(64));
});

test('正文编辑:只刷新命中计数,不抢光标/不改选区(P0 覆写回归)', () => {
  elements.clear();
  seedDirty('aXaXa');
  ed.ed.find = { query: 'a', hits: [0, 2, 4], index: 0, offset: 0, anchor: 0 };
  ed.bindRemoteEditor();
  const el = bodyEl();
  el.selectionStart = 1;
  el.selectionEnd = 1;
  for (const fn of el._on.input || []) fn({ target: el, preventDefault() {}, stopPropagation() {} });
  assert.deepEqual([el.selectionStart, el.selectionEnd], [1, 1], '编辑正文绝不能重设选区');
  assert.deepEqual(ed.ed.find.hits, [0, 2, 4], '命中集合要跟着新内容刷新');
  assert.equal(doc.querySelector('#remote-editor-find-hits').textContent, '1/3');
});

/* ---------- 保存期间的并发编辑:成功回包不能覆盖晚输入(P0 数据丢失回归) ----------
 * 真实时序:点保存 → IPC pending(数百 ms) → 用户继续敲字 → 首个写回包成功。
 * 旧实现成功分支 `ed.baseline = el.value = content` 会把晚输入直接抹掉并报「已保存;
 * 这里用可控 deferred 回包把 IPC pending 窗口显式拉长,跑真实 saveRemoteEditor。 */

function deferredResponse() {
  let release;
  const promise = new Promise((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

test('保存期间继续输入:成功回包只前移基线到请求快照,晚输入保留为脏态', async () => {
  seedDirty('local\n');
  const d = deferredResponse();
  writeQueue.push(() => d.promise);
  const el = bodyEl();
  const p = ed.saveRemoteEditor();
  await tick();
  assert.equal(ed.ed.saving, true, '回包前处于保存中');
  // IPC pending 期间用户继续输入(第二个写请求尚未发出)
  el.value = 'local\nlate';
  el.selectionStart = el.selectionEnd = el.value.length;
  d.release({ ok: true, data: { saved: true, conflict: false, sha256: 'd'.repeat(64), size: 14, mtime: 2 } });
  const r = await p;
  assert.equal(r.saved, true);
  assert.equal(el.value, 'local\nlate', '晚于请求的输入必须原样保留');
  assert.equal(ed.ed.baseline, 'local\n', '基线只能前移到请求写出的快照');
  assert.equal(ed.ed.sha256, 'd'.repeat(64), '并发校验基线跟到新远端哈希');
  assert.equal(ed.ed.dirty, true, '晚输入仍是未保存修改');
  assert.equal(elements.get('#btn-re-save').disabled, false, '保存按钮必须重新可用');
  assert.equal(elements.get('#remote-editor-dirty').classList.contains('hidden'), false, '脏点仍亮');
  const status = elements.get('#remote-editor-status').textContent;
  assert.match(status, /已保存/);
  assert.match(status, /尚未写入/, '底栏不能只报已保存(与脏点矛盾)');
  assert.equal(ed.ed.saving, false);

  // 第二次保存必须写出晚输入,并以第一次回包的 sha256 做并发校验
  writeQueue.push({ ok: true, data: { saved: true, conflict: false, sha256: 'e'.repeat(64), size: 14, mtime: 3 } });
  await ed.saveRemoteEditor();
  const writes = apiCalls.filter((c) => c.channel === 'sftp:writeText');
  assert.equal(writes.length, 2);
  assert.equal(writes[0].payload.content, 'local\n');
  assert.equal(writes[1].payload.content, 'local\nlate', '晚输入必须被第二次保存写出去');
  assert.equal(writes[1].payload.expectedSha256, 'd'.repeat(64));
  assert.equal(ed.ed.baseline, 'local\nlate');
  assert.equal(ed.ed.dirty, false, '两次保存后回到干净态');
});

test('保存期间切 LF/CRLF:晚于请求的换行决策同样保留为脏态', async () => {
  seedDirty('local\n');
  const d = deferredResponse();
  writeQueue.push(() => d.promise);
  const p = ed.saveRemoteEditor();
  await tick();
  // 回包前把写回风格切到 CRLF:第一次请求写出的是 LF,不能把它算成已保存的决策
  ed.ed.eol = 'crlf';
  d.release({ ok: true, data: { saved: true, conflict: false, sha256: 'd'.repeat(64), size: 6, mtime: 2 } });
  await p;
  assert.equal(ed.ed.baselineEol, 'lf', '基线换行风格是请求快照');
  assert.equal(ed.ed.dirty, true, '切到 CRLF 后仍是脏态');
  assert.equal(ed.ed.eol, 'crlf', '用户的换行选择不能被回包改回');
});

