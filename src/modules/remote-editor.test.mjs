// 远程在线编辑器的纯逻辑单测:脏态判定、行列计算、缩进、查找命中、冲突/错误分流。
// 这些函数是编辑器与后端契约之间唯一会"算错"的地方(其余是 DOM 绑定)。
import { test } from 'node:test';
import assert from 'node:assert/strict';

// core.js 在模块顶层读 PLATFORM/location,给最小桩后再动态 import
globalThis.navigator ??= { userAgent: 'node' };
// CodeMirror 6 在模块顶层探测浏览器特性(`'webkitFontSmoothing' in document.documentElement.style`
// 等),桩里必须有 documentElement/style,否则 import 阶段就抛错 ——
// 这些探测只影响样式细节,单测跑到的是纯函数与应用级 DOM 桩,不渲染编辑器。
globalThis.document ??= {
  querySelector: () => null,
  addEventListener() {},
  querySelectorAll: () => [],
  documentElement: { style: {} },
};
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
  assert.equal(ed.errorCode('E_ATOMIC_UNSUPPORTED: 不支持 posix-rename'), 'E_ATOMIC_UNSUPPORTED');
  assert.equal(ed.errorCode('连接已断开'), '');
  assert.equal(ed.errorCode(''), '');
  assert.equal(ed.errorText('E_BINARY: 二进制文件不支持在线编辑'), '二进制文件不支持在线编辑');
  assert.equal(ed.errorText('E_ATOMIC_UNSUPPORTED: 不支持 posix-rename'), '不支持 posix-rename');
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
    appendChild(child) { el.children.push(child); return child; },
    append(...children) { el.children.push(...children); },
    remove() {
      if (el.id) createdById.delete(el.id);
    },
    isConnected: true,
  };
  return el;
}

const elements = new Map();
const createdById = new Map();
function findButtons(root, out = []) {
  for (const c of root?.children || []) {
    if (c?.dataset?.policy) out.push(c);
    findButtons(c, out);
  }
  return out;
}
const doc = {
  querySelector(sel) {
    if (!elements.has(sel)) elements.set(sel, fakeEl(String(sel).replace(/^#/, '')));
    return elements.get(sel);
  },
  getElementById(id) {
    return createdById.get(id) || elements.get(`#${id}`) || null;
  },
  querySelectorAll: () => [],
  createElement(tag = 'div') {
    const el = fakeEl();
    el.tagName = String(tag).toUpperCase();
    return el;
  },
  createTextNode: (t) => ({ nodeValue: t }),
  addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
  get activeElement() { return null; }, body: fakeEl('body'), documentElement: fakeEl('html'),
};
const origBodyAppend = doc.body.appendChild.bind(doc.body);
doc.body.appendChild = (child) => {
  if (child?.id) createdById.set(child.id, child);
  return origBodyAppend(child);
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
  createdById.clear();
  doc.body.children.length = 0;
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

test('保存失败(超时/断连结果不确定):保留本地草稿与脏态、不推进基线、明确提示结果不确定', async () => {
  seedDirty('local-unsaved-draft\n');
  writeQueue.push({ ok: false, error: 'SFTP write Timeout' });
  const r = await ed.saveRemoteEditor();
  assert.equal(r.saved, false);
  assert.equal(r.uncertain, true);
  assert.equal(writeCount(), 1, '写失败后前端不得自动重放');
  assert.equal(ed.ed.saving, false, '保存中标志已释放');
  assert.equal(ed.ed.dirty, true, '绝不能误标为已保存');
  assert.equal(ed.ed.baseline, 'remote\n', '基线保持原值');
  assert.equal(ed.ed.sha256, 'a'.repeat(64), 'sha256 保持原值');
  assert.equal(bodyEl().value, 'local-unsaved-draft\n', '用户未保存草稿必须完整保留');
  assert.equal(elements.get('#btn-re-save').disabled, false, '保存按钮保持可重试');
  assert.equal(elements.get('#remote-editor-dirty').classList.contains('hidden'), false, '脏点保持亮起');
  const status = elements.get('#remote-editor-status').textContent;
  assert.match(status, /保存失败/);
  assert.match(status, /结果不确定/);
  assert.match(status, /本地修改已保留/);
  assert.match(status, /Timeout/);
});

test('保存失败(确定性业务错误):保留本地草稿与脏态、清晰展示原始原因', async () => {
  seedDirty('local-perm-draft\n');
  writeQueue.push({ ok: false, error: 'Permission denied' });
  const r = await ed.saveRemoteEditor();
  assert.equal(r.saved, false);
  assert.equal(r.uncertain, false);
  assert.equal(ed.ed.dirty, true);
  assert.equal(ed.ed.baseline, 'remote\n');
  assert.equal(bodyEl().value, 'local-perm-draft\n');
  const status = elements.get('#remote-editor-status').textContent;
  assert.equal(status, '保存失败:Permission denied');
});

test('保存迟到失败(已切文件/换代):不得污染新文件的 saving 与状态栏', async () => {
  seedDirty('old-file-draft\n');
  const d = deferredResponse();
  writeQueue.push(() => d.promise);
  const p = ed.saveRemoteEditor();
  await tick();
  // 模拟切到另一份文件（代次推进）且新文件也在保存中
  ed.ed.seq += 1;
  ed.ed.saving = true;
  elements.get('#remote-editor-status').textContent = '新文件保存中…';
  d.release({ ok: false, error: 'session closed' });
  const r = await p;
  assert.equal(r.saved, false);
  assert.equal(r.stale, true);
  assert.equal(ed.ed.saving, true, '旧文件迟到失败不得误清当前新文件的 saving');
  assert.equal(elements.get('#remote-editor-status').textContent, '新文件保存中…', '旧文件失败不得覆盖新文件状态栏');
});

test('保存迟到成功(已切文件/换代):不得误清当前新编辑器的 saving，也不得推进基线/哈希', async () => {
  seedDirty('old-file-draft\n');
  const d = deferredResponse();
  writeQueue.push(() => d.promise);
  const p = ed.saveRemoteEditor();
  await tick();
  // 模拟切到新文件并开始新文件的保存
  ed.ed.seq += 1;
  ed.ed.saving = true;
  ed.ed.baseline = 'new-file-base\n';
  ed.ed.sha256 = 'f'.repeat(64);
  d.release({ ok: true, data: { saved: true, conflict: false, sha256: 'e'.repeat(64), size: 15, mtime: 9 } });
  const r = await p;
  assert.equal(r.saved, false);
  assert.equal(r.stale, true);
  assert.equal(ed.ed.saving, true, '迟到成功回包绝不能误清当前新编辑器的 saving');
  assert.equal(ed.ed.baseline, 'new-file-base\n', '迟到成功回包不得推进新文件基线');
  assert.equal(ed.ed.sha256, 'f'.repeat(64), '迟到成功回包不得覆盖新文件 sha256');
});

test('保存响应缺少 saved:true 时拒绝推进基线，保留草稿与脏态', async () => {
  seedDirty('local-unconfirmed\n');
  writeQueue.push({ ok: true, data: { sha256: 'e'.repeat(64) } });
  const r = await ed.saveRemoteEditor();
  assert.equal(r.saved, false);
  assert.equal(ed.ed.dirty, true);
  assert.equal(ed.ed.baseline, 'remote\n');
  assert.equal(ed.ed.sha256, 'a'.repeat(64));
  assert.equal(bodyEl().value, 'local-unconfirmed\n');
});

test('errorText: 仅剥离 E_* 机器码前缀，完整保留后端双原因重试错误', () => {
  assert.equal(ed.errorText('E_BINARY: 二进制文件不支持在线编辑'), '二进制文件不支持在线编辑');
  assert.equal(ed.errorText('E_NOT_FILE: 目标是目录'), '目标是目录');
  assert.equal(
    ed.errorText('首次失败: Timeout；重试(建连)失败: session closed'),
    '首次失败: Timeout；重试(建连)失败: session closed',
  );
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

function clickDialogPolicy(policy) {
  const dlg = createdById.get('remote-editor-atomic-fallback-dialog');
  assert.ok(dlg, '应弹出原子替换降级选择框');
  const btn = findButtons(dlg).find((b) => b.dataset.policy === policy);
  assert.ok(btn, `应存在策略按钮 ${policy}`);
  for (const fn of btn._on.click || []) fn();
}

test('不支持原子替换(E_ATOMIC_UNSUPPORTED) → 取消:不二次写、原草稿与脏态保留', async () => {
  seedDirty('local-atomic\n');
  writeQueue.push({ ok: false, error: 'E_ATOMIC_UNSUPPORTED: 服务端不支持 posix-rename' });
  const p = ed.saveRemoteEditor();
  await tick();
  clickDialogPolicy('cancel');
  const r = await p;
  assert.equal(r.saved, false);
  assert.equal(r.atomicUnsupported, true);
  assert.equal(writeCount(), 1, '取消不得再发写请求');
  assert.equal(ed.ed.dirty, true);
  assert.equal(ed.ed.baseline, 'remote\n');
  assert.equal(bodyEl().value, 'local-atomic\n');
});

test('不支持原子替换(E_ATOMIC_UNSUPPORTED) → 显式确认原位覆盖:带 allowInPlace:true 成功保存', async () => {
  seedDirty('local-inplace\n');
  writeQueue.push({ ok: false, error: 'E_ATOMIC_UNSUPPORTED: 服务端不支持 posix-rename' });
  writeQueue.push({ ok: true, data: { saved: true, conflict: false, fallbackInPlace: true, sha256: 'e'.repeat(64), size: 14, mtime: 5 } });
  const p = ed.saveRemoteEditor();
  await tick();
  clickDialogPolicy('inPlace');
  const r = await p;
  assert.equal(r.saved, true);
  const writes = apiCalls.filter((c) => c.channel === 'sftp:writeText');
  assert.equal(writes.length, 2);
  assert.equal(writes[0].payload.allowInPlace, undefined);
  assert.equal(writes[1].payload.allowInPlace, true);
  assert.equal(ed.ed.dirty, false);
  assert.equal(ed.ed.baseline, 'local-inplace\n');
});

test('不支持原子替换(E_ATOMIC_UNSUPPORTED) → 另存为新文件:带 saveAsPath 保存并更新路径', async () => {
  seedDirty('local-saveas\n');
  writeQueue.push({ ok: false, error: 'E_ATOMIC_UNSUPPORTED: 服务端不支持 posix-rename' });
  writeQueue.push({ ok: true, data: { saved: true, conflict: false, savedAs: true, path: '/home/user/x (1).conf', sha256: 'f'.repeat(64), size: 13, mtime: 6 } });
  const p = ed.saveRemoteEditor();
  await tick();
  clickDialogPolicy('saveAs');
  await tick();
  assert.equal(elements.get('#prompt-input').value, '/home/user/x (1).conf');
  for (const fn of elements.get('#btn-prompt-ok')._on.click || []) fn();
  const r = await p;
  assert.equal(r.saved, true);
  const writes = apiCalls.filter((c) => c.channel === 'sftp:writeText');
  assert.equal(writes.length, 2);
  assert.equal(writes[1].payload.saveAsPath, '/home/user/x (1).conf');
  assert.equal(ed.ed.path, '/home/user/x (1).conf');
  assert.equal(ed.ed.dirty, false);
});

test('不支持原子替换弹窗期间切换文件(换代):选择降级不得写向新文件', async () => {
  seedDirty('old-draft\n');
  writeQueue.push({ ok: false, error: 'E_ATOMIC_UNSUPPORTED: 服务端不支持 posix-rename' });
  const p = ed.saveRemoteEditor();
  await tick();
  ed.ed.seq += 1;
  clickDialogPolicy('inPlace');
  const r = await p;
  assert.equal(r.saved, false);
  assert.equal(r.stale, true);
  assert.equal(writeCount(), 1, '换代后绝不能发起二次原位写入');
});


/* ---------------- 语言识别 / 语法校验 / 格式化(src/shared/editor-format.js) ----------------
 * 这几条是卡片验收 1/3/4 的可判定部分:识别对不对、错误行号准不准、格式化会不会
 * 破坏原文或吞注释。UI 里的波浪线/徽标/跳转都以这些值为唯一输入。 */

const fmt = await import('../shared/editor-format.js');

test('detectLanguage: 按文件名与后缀识别,未知回落纯文本', () => {
  const table = [
    ['/opt/app/docker-compose.override.yml', 'yaml'],
    ['conf/app.yaml', 'yaml'],
    ['/etc/nginx/nginx.conf', 'nginx'],
    ['/etc/nginx/conf.d/site.conf', 'nginx'],
    ['/root/k8s.json', 'json'],
    ['Cargo.toml', 'toml'],
    ['deploy/prod.env', 'ini'],
    ['.env.local', 'ini'],
    ['/root/.bashrc', 'shell'],
    ['/root/.zshrc', 'shell'],
    ['run.sh', 'shell'],
    ['Dockerfile', 'dockerfile'],
    ['Dockerfile.dev', 'dockerfile'],
    ['app.mjs', 'javascript'],
    ['tools/sync.py', 'python'],
    ['logo.svg', 'xml'],
    ['index.htm', 'html'],
    ['site.css', 'css'],
    ['dump.sql', 'sql'],
    ['README.md', 'markdown'],
    ['/etc/hosts', 'plaintext'],
    ['blob.bin', 'plaintext'],
    ['Makefile', 'plaintext'],
  ];
  for (const [path, want] of table) assert.equal(fmt.detectLanguage(path), want, path);
});

test('locateJsonError: 不靠引擎报错文本也能精确定位(WebKit 只给一句话)', () => {
  // 尾随逗号:错误必须落在 "]"/"}" 上,而不是糊到第 1 行
  const trailing = '{\n  "name": "nebula",\n  "services": ["api", "worker",]\n}';
  const a = fmt.locateJsonError(trailing);
  assert.equal(fmt.lineColOfOffset(trailing, a.pos).line, 3, '尾随逗号在第 3 行');
  assert.equal(trailing[a.pos], ']', '定位到多余的逗号后的 ]');
  assert.match(a.message, /尾随逗号/);

  // 成员之间缺逗号
  const noComma = '{\n  "a": 1\n  "b": 2\n}';
  const b = fmt.locateJsonError(noComma);
  assert.equal(fmt.lineColOfOffset(noComma, b.pos).line, 3);
  assert.match(b.message, /缺少逗号/);

  // 未闭合:定位到文本末尾
  const open = '{\n  "a": 1\n';
  const c = fmt.locateJsonError(open);
  assert.equal(c.pos, open.length);

  // 非法转义 / 字符串里裸换行
  assert.match(fmt.locateJsonError('{"a": "\\q"}').message, /转义|闭/);
  assert.match(fmt.locateJsonError('{"a": "x\ny"}').message, /闭/);

  // 合法 JSON(转义、负数、科学计数、空数组/对象)一律不报
  const good = '{"a":"x\\u00e9\\n\\t","b":[1,-2.5e3,true,false,null],"c":{"d":[]},"e":""}';
  assert.equal(fmt.locateJsonError(good), null);
  assert.equal(fmt.locateJsonError('[]'), null);
  assert.equal(fmt.locateJsonError('3'), null);
});

test('validateDocument(json): 尾随逗号报在真实行,格式化失败也带 from 供跳转', () => {
  const text = '{\n  "services": ["api", "worker",]\n}';
  const diags = fmt.validateDocument('json', text);
  assert.equal(diags.length, 1);
  assert.equal(diags[0].line, 2, '第 2 行的数组尾随逗号');
  assert.equal(text.slice(diags[0].from, diags[0].to), ']');
  assert.match(diags[0].message, /尾随逗号/);

  const r = fmt.formatDocument('json', text);
  assert.equal(r.ok, false);
  assert.equal(r.line, 2);
  assert.equal(r.from, text.indexOf(']'), 'format 失败要给光标跳转用的 from');
});

test('validateDocument(json): 合法返回空,语法错误给精确行号且区间落在文本内', () => {
  assert.deepEqual(fmt.validateDocument('json', '{"a": 1}'), []);
  assert.deepEqual(fmt.validateDocument('json', '   \n\t\n'), [], '空白文本不做语法报警');
  const text = '{\n  "a": 1,\n  "b" 2\n}';
  const diags = fmt.validateDocument('json', text);
  assert.equal(diags.length, 1);
  assert.equal(diags[0].line, 3, '缺少冒号在第 3 行');
  assert.match(diags[0].message, /^JSON 语法错误:/);
  assert.equal(text.slice(diags[0].from, diags[0].to), '2', '波浪线落在出错的 token 上');
  for (const d of diags) {
    assert.ok(d.from >= 0 && d.to >= d.from && d.to <= text.length, 'CM6 的 Diagnostic 必须 0<=from<=to<=len');
  }
});

test('validateDocument(EOF): 未闭合 JSON/YAML 的诊断钳在 [0,len] 内,底栏跳转不越界', () => {
  // P0 回归:这两个文档的解析器出错点恰在 EOF,旧实现返回 to = len+1,
  // 点击底栏报错徽标 setSelection 就抛 RangeError 崩溃。断言 from/to 都在文档内。
  const json = '{\n  "a": 1\n'; // len 11,缺闭合 }
  const dj = fmt.validateDocument('json', json);
  assert.equal(dj.length, 1);
  assert.ok(dj[0].from >= 0 && dj[0].from <= json.length, 'JSON EOF from 不越界');
  assert.ok(dj[0].to >= dj[0].from && dj[0].to <= json.length, 'JSON EOF to 钳到 len');
  assert.equal(json.slice(dj[0].from, dj[0].to), '', 'EOF 处是空区间');

  const yaml = 'ports: [80'; // len 10,缺 ]
  const dy = fmt.validateDocument('yaml', yaml);
  assert.ok(dy.length >= 1);
  for (const d of dy) {
    assert.ok(d.from >= 0 && d.to >= d.from && d.to <= yaml.length, 'YAML EOF 区间在文档内');
  }

  // 多行文档的 EOF 错误同样不越界
  const yaml2 = 'services:\n  web:\n    image: nginx\n    ports: [80\n';
  for (const d of fmt.validateDocument('yaml', yaml2)) {
    assert.ok(d.from >= 0 && d.to >= d.from && d.to <= yaml2.length, 'YAML 多行 EOF 区间在文档内');
  }
});

test('indentGuideColumns: 含首级导轨、不落入正文、Tab 按 tabSize 展开', () => {
  // 2 空格缩进:首级(视觉列 0)必须有一条,旧实现从 k=step 起会整行没有
  assert.deepEqual(ed.indentGuideColumns('  a'), [0]);
  // 4 空格缩进:视觉列 0 与 2 各一条
  assert.deepEqual(ed.indentGuideColumns('    image: x'), [0, 2]);
  // 制表符:参考线必须落在各制表符起点(字符偏移 0/1/2),绝不套到正文字母 d 上
  assert.deepEqual(ed.indentGuideColumns('\t\t\tdeep: 1'), [0, 1, 2]);
  // 制表符 + 空格混排:tab 占视觉列 0-2,首个空格起于视觉列 2(字符偏移 1)
  assert.deepEqual(ed.indentGuideColumns('\t  a'), [0, 1]);
  // 无缩进/空行无参考线
  assert.deepEqual(ed.indentGuideColumns('top: 1'), []);
  assert.deepEqual(ed.indentGuideColumns(''), []);
  assert.deepEqual(ed.indentGuideColumns('   '), [0, 2], '纯空白行也按前导空白算');
});

test('validateDocument(yaml): 用 yaml 的 linePos 定位首错行(缩进错位)', () => {
  const text = 'services:\n  web:\n    image: nginx\n   ports: 80\n';
  const diags = fmt.validateDocument('yaml', text);
  assert.ok(diags.length >= 1);
  assert.equal(diags[0].line, 4, '缩进回退到 3 空格,首错在第 4 行');
  assert.match(diags[0].message, /^YAML 语法错误:/);
  const back = fmt.lineColOfOffset(text, diags[0].from);
  assert.deepEqual(back, { line: diags[0].line, col: diags[0].col }, 'from 与 line/col 必须自洽');
});

test('validateDocument: 不做校验的语言与超长文本都不误报', () => {
  assert.deepEqual(fmt.validateDocument('shell', 'if [ -f x ]; then fi fi fi'), []);
  assert.deepEqual(fmt.validateDocument('plaintext', '}{'), []);
});

test('formatDocument(json): 2 空格缩进、保留末尾换行习惯、合法时只改空白', () => {
  const out = fmt.formatDocument('json', '{"a":[1,2],"b":{"c":null}}');
  assert.equal(out.ok, true);
  assert.equal(out.text, '{\n  "a": [\n    1,\n    2\n  ],\n  "b": {\n    "c": null\n  }\n}');
  assert.deepEqual(JSON.parse(out.text), JSON.parse('{"a":[1,2],"b":{"c":null}}'), '不改变语义');
  assert.equal(fmt.formatDocument('json', '{"a":1}\n').text.endsWith('}\n'), true, '原文有末尾换行就保留');
  assert.equal(fmt.formatDocument('json', '{"a":1}').text.endsWith('}'), true, '原文没有末尾换行就不加');
});

test('formatDocument(json): 已规范格式返回 unchanged,不产生空撤销步', () => {
  const already = '{\n  "a": 1\n}\n';
  const r = fmt.formatDocument('json', already);
  assert.equal(r.ok, true);
  assert.equal(r.text, already);
  assert.equal(r.unchanged, true, '内容相同必须标记 unchanged,否则会往撤销栈塞空改动');
});

test('formatDocument(yaml): 统一 2 空格缩进并保留注释,原文不被静默破坏', () => {
  const src = '# 部署入口\nservices:\n    web:\n        image: nginx:1.27  # 保留这行注释\n        ports:\n            - "8080:80"\n';
  const out = fmt.formatDocument('yaml', src);
  assert.equal(out.ok, true);
  assert.match(out.text, /^# 部署入口\nservices:\n  web:\n    image: nginx:1\.27/);
  assert.match(out.text, /# 保留这行注释/, 'YAML 格式化必须保留注释');
  assert.match(out.text, /- "8080:80"/, '带引号的标量风格不被改写');
  // 幂等:再格式化一次不产生新改动
  assert.equal(fmt.formatDocument('yaml', out.text).text, out.text);
});

test('formatDocument: 语法错误时拒绝改写并报出行号(绝不返回半成品)', () => {
  const bad = '{"a":}';
  const r = fmt.formatDocument('json', bad);
  assert.equal(r.ok, false);
  assert.equal(r.text, undefined, '失败不返回任何可写回的文本');
  assert.equal(r.line, 1);
  assert.match(r.error, /JSON 语法错误/);

  const badYaml = 'a: 1\n  b: 2\n';
  const ry = fmt.formatDocument('yaml', badYaml);
  assert.equal(ry.ok, false);
  assert.equal(ry.text, undefined);
  assert.match(ry.error, /YAML 语法错误/);
  assert.equal(typeof ry.line, 'number');
});

test('formatDocument: 不支持格式化的语言明确报 unsupported(按钮据此置灰)', () => {
  const r = fmt.formatDocument('shell', 'echo hi\n');
  assert.equal(r.ok, false);
  assert.equal(r.unsupported, true);
  assert.ok(r.error.includes('Shell'));
  assert.equal(fmt.languageMeta('shell').format, false);
  assert.equal(fmt.languageMeta('yaml').format, true);
});

test('offsetOfLineCol / lineColOfOffset: 互为逆运算(跳转与波浪线都靠它)', () => {
  const text = 'ab\ncd\n\nef';
  assert.equal(fmt.offsetOfLineCol(text, 1, 1), 0);
  assert.equal(fmt.offsetOfLineCol(text, 2, 2), 4);
  assert.equal(fmt.offsetOfLineCol(text, 3, 1), 6);
  assert.equal(fmt.offsetOfLineCol(text, 99, 1), text.length, '越界行钳到末尾');
  for (let i = 0; i <= text.length; i++) {
    const { line, col } = fmt.lineColOfOffset(text, i);
    assert.equal(fmt.offsetOfLineCol(text, line, col), i, `offset ${i}`);
  }
});
