// 远程在线编辑器:文件分屏双击远端文本文件时的内置编辑弹窗。
//
// 后端契约(src-tauri/src/sftp.rs):
//   sftp:readText  → { path, content, sha256, size, mtime, mode, eol }
//   sftp:writeText → { saved, conflict, sha256, size, mtime } | { conflict:true, currentSha256, message }
// content 恒为 `\n` 规范化的文本,eol 只用于回写还原;sha256 是**原始字节**哈希,
// 所以并发冲突按远端当前字节重新计算,不受换行风格影响。
//
// 本模块只做:读 → 编辑(行号/缩进/查找) → 保存(冲突三分支) → 脏态守卫。
// 交互壳(弹窗、焦点、Esc)复用 core.js 的全局实现,不自定义焦点环/边框/圆角。

import { $, api, askConfirm, closeModal, openModal, setModalDismissHandler, setModalEscapeHandler, toast } from './core.js';

export const MODAL_ID = '#modal-remote-editor';
export const CONFLICT_ID = '#modal-re-conflict';

/// 编辑器会话状态:一次只开一个弹窗,状态挂在模块级(关闭即清空)。
export const ed = {
  sessionId: '',
  path: '',
  baseline: '',
  baselineEol: 'lf', // 加载时的换行风格:切 LF/CRLF 同样算未保存改动
  sha256: '',
  eol: 'lf',
  mode: 0,
  size: 0,
  mtime: 0,
  dirty: false,
  saving: false,
  loading: false,
  // offset = 当前命中的字符偏移(index 只给 x/N 计数用);seq = 加载代次,
  // 用来丢弃「关窗/换文件之后才回来」的迟到响应
  find: { query: '', hits: [], index: -1, offset: -1, anchor: 0 },
  seq: 0,
  lines: 0,
};

/* ---------------- 纯函数(单测覆盖) ---------------- */

/// 后端错误串是 `<CODE>: <中文>`;前端按码分流到「改用系统程序打开」。
export function errorCode(message) {
  const head = String(message || '').split(':')[0].trim();
  return head === 'E_BINARY' || head === 'E_TOO_LARGE' || head === 'E_NOT_FILE' ? head : '';
}

export function errorText(message) {
  const msg = String(message || '');
  const idx = msg.indexOf(':');
  return idx >= 0 ? msg.slice(idx + 1).trim() : msg;
}

/// 光标行列:列从 1 起,与底部状态栏一致(textarea 的值恒为 \n 换行)。
export function cursorAt(text, pos) {
  const upto = text.slice(0, Math.max(0, Math.min(pos, text.length)));
  const line = upto.split('\n').length;
  const lastNl = upto.lastIndexOf('\n');
  return { line, col: upto.length - lastNl };
}

export function lineCount(text) {
  return Math.max(1, text.split('\n').length);
}

/// 脏态 = 内容或回写换行风格与加载态不同。EOL 也是要写回远端的决策,
/// 只切 LF/CRLF 同样是一次未保存改动 —— 否则保存按钮永远 disabled。
export function isDirty(content, eol = ed.eol) {
  return content !== ed.baseline || (eol === 'crlf' ? 'crlf' : 'lf') !== ed.baselineEol;
}

/// Tab / Shift+Tab:多行选区整体缩进或反缩进,单光标插入两个空格。
/// 返回新的内容与选区(调用方负责写回 textarea 并恢复选区)。
export function indentSelection(text, start, end, outdent = false) {
  const indent = '  ';
  const multi = text.slice(start, end).includes('\n');
  if (!multi) {
    if (!outdent) return { text: text.slice(0, start) + indent + text.slice(end), start: start + indent.length, end: start + indent.length };
    // 单光标反缩进:吃掉光标左侧一个缩进单位(2 空格或 1 tab)
    const left = text.slice(Math.max(0, start - indent.length), start);
    const cut = left.endsWith(indent) ? indent.length : left.endsWith('\t') ? 1 : 0;
    if (!cut) return { text, start, end };
    return { text: text.slice(0, start - cut) + text.slice(end), start: start - cut, end: start - cut };
  }
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const block = text.slice(lineStart, end);
  let removed = 0;
  let added = 0;
  const out = block
    .split('\n')
    .map((line) => {
      if (outdent) {
        if (line.startsWith(indent)) { removed += indent.length; return line.slice(indent.length); }
        if (line.startsWith('\t')) { removed += 1; return line.slice(1); }
        return line;
      }
      added += indent.length;
      return indent + line;
    })
    .join('\n');
  // 选区随缩进平移:插入时两端各加一份缩进量,删除时只减首行真正被删掉的那份,
  // 保证 Tab 连按多次之后 Shift+Tab 仍能原样回到初始选区。
  if (outdent) {
    const firstLine = block.split('\n')[0];
    const cut = firstLine.startsWith(indent) ? indent.length : firstLine.startsWith('\t') ? 1 : 0;
    return {
      text: text.slice(0, lineStart) + out + text.slice(end),
      start: Math.max(lineStart, start - cut),
      end: Math.max(lineStart, end - removed),
    };
  }
  return {
    text: text.slice(0, lineStart) + out + text.slice(end),
    start: start + indent.length,
    end: end + added,
  };
}

/// 查找命中的全部起始下标(不区分大小写,按字面量匹配,不做正则)。
export function findAll(text, query) {
  if (!query) return [];
  const hay = text.toLowerCase();
  const needle = query.toLowerCase();
  const hits = [];
  let from = 0;
  for (;;) {
    const i = hay.indexOf(needle, from);
    if (i < 0) break;
    hits.push(i);
    from = i + Math.max(1, needle.length);
    if (hits.length >= 5000) break; // 上限:超大文件里高亮全部命中没有意义
  }
  return hits;
}

/// 下一个/上一个命中下标(相对当前选区,循环)。
export function stepHit(hits, from, dir = 1) {
  if (!hits.length) return -1;
  if (dir > 0) return hits.find((i) => i >= from) ?? hits[0];
  const before = hits.filter((i) => i < from);
  return before.length ? before[before.length - 1] : hits[hits.length - 1];
}

/// x/N 计数用的命中序号。offset 是字符偏移,hits 里存的是偏移数组;
/// 把偏移当成下标就会渲染出「180/2」这种越界计数(偏移 179 + 1)。
export function hitOrdinal(hits, offset) {
  return hits.indexOf(offset);
}

/// 交给后端的 content:eol 已经是独立字段,内容保持 textarea 的 `\n` 原样。
/// 这里只做一件事 —— 去掉尾部粘贴进来的孤立 `\r`(它们会被后端当成 \n 再
/// 还原成 \r\r\n),即把 CRLF 先归一,与后端 normalize_newlines 顺序一致。
export function normalizeForSave(content) {
  return String(content).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export function fmtBytes(n) {
  const bytes = Number(n) || 0;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

/* ---------------- DOM ---------------- */

const input = () => $('#remote-editor-input');
const gutter = () => $('#remote-editor-gutter');

function setStatus(text, kind = '') {
  const el = $('#remote-editor-status');
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('is-error', kind === 'error');
  el.classList.toggle('is-success', kind === 'success');
}

function renderMeta() {
  $('#remote-editor-path').textContent = ed.path || '—';
  $('#remote-editor-path').title = ed.path || '';
  $('#remote-editor-size').textContent = `${fmtBytes(ed.size)} · UTF-8`;
  const eol = $('#remote-editor-eol');
  if (eol) eol.value = ed.eol === 'crlf' ? 'crlf' : 'lf';
  const modeEl = $('#remote-editor-mode');
  if (modeEl) modeEl.textContent = ed.mode ? `0${ed.mode.toString(8)}` : '';
  $('#remote-editor-dirty').classList.toggle('hidden', !ed.dirty);
  const save = $('#btn-re-save');
  if (save) {
    save.disabled = ed.saving || ed.loading || !ed.dirty;
    save.classList.toggle('is-dirty', ed.dirty);
  }
}

function renderGutter() {
  const box = gutter();
  if (!box) return;
  const count = lineCount(input()?.value || '');
  if (count === ed.lines) {
    box.scrollTop = input().scrollTop;
    return;
  }
  ed.lines = count;
  let html = '';
  for (let i = 1; i <= count; i++) html += `<div>${i}</div>`;
  box.innerHTML = html;
  box.scrollTop = input().scrollTop;
}

function renderCursor() {
  const el = input();
  const pos = cursorAt(el.value, el.selectionStart);
  const out = $('#remote-editor-cursor');
  if (out) out.textContent = `行 ${pos.line},列 ${pos.col}`;
}

function renderFindHits() {
  const el = $('#remote-editor-find-hits');
  if (!el) return;
  const { query, hits, index } = ed.find;
  el.textContent = !query ? '' : !hits.length ? '无匹配' : `${index + 1}/${hits.length}`;
}

/// 正文编辑时只刷新命中集合与高亮层,绝不重设选区/抢焦点:否则每敲一个字
/// 光标都会跳到下一个命中并选中它,下一个字符直接覆写原文(实地破坏编辑)。
function refreshFindHits() {
  const { query } = ed.find;
  if (!query) return;
  const el = input();
  const hits = findAll(el.value, query);
  let idx = hitOrdinal(hits, el.selectionStart);
  if (idx < 0) idx = hitOrdinal(hits, ed.find.offset); // 光标不在命中里就保留当前那处
  ed.find.hits = hits;
  ed.find.index = idx;
  if (idx >= 0) ed.find.offset = hits[idx];
  renderFindHits();
  renderHighlight();
}

/// 正文高亮层:textarea 失焦时浏览器不渲染自己的选区,所以查找命中的可见性
/// 必须由这一层提供。它盖在 textarea 之下(文字全透明,只有 mark 背景可见),
/// 字号/行高/内边距与 .re-input 同源,滚动逐像素同步。
function renderHighlight() {
  const layer = $('#remote-editor-highlight');
  if (!layer) return;
  const el = input();
  const { query, hits, index } = ed.find;
  layer.textContent = '';
  if (query && hits.length) {
    const slice = [];
    const current = index >= 0 ? hits[index] : -1;
    let pos = 0;
    for (const start of hits) {
      if (start > pos) slice.push(document.createTextNode(el.value.slice(pos, start)));
      const mark = document.createElement('mark');
      mark.className = start === current ? 're-hit re-hit-current' : 're-hit';
      mark.textContent = el.value.slice(start, start + query.length);
      slice.push(mark);
      pos = start + query.length;
    }
    if (pos < el.value.length) slice.push(document.createTextNode(el.value.slice(pos)));
    layer.append(...slice);
  }
  syncHighlightScroll();
}

function syncHighlightScroll() {
  const layer = $('#remote-editor-highlight');
  const el = input();
  if (!layer || !el) return;
  layer.scrollTop = el.scrollTop;
  layer.scrollLeft = el.scrollLeft;
}

function syncDirty() {
  const next = isDirty(input().value);
  if (next === ed.dirty) return;
  ed.dirty = next;
  renderMeta();
  // 底栏文案必须跟着脏态走:保存后再改一行,底栏不能还挂着「已保存 · 12:30」
  if (next) setStatus('有未保存的修改');
  else if (ed.sha256) setStatus('已恢复到已保存的内容');
}

/// 定位到字符偏移 i(命中起点)。index 存「命中序号」给 x/N 计数,i 是字符
/// 偏移给选区/滚动用,别混用;零命中也要走到 renderFindHits,否则计数卡旧值。
function jumpToHit(i) {
  const el = input();
  const q = ed.find.query;
  if (!q || i < 0) {
    ed.find.index = -1;
    renderFindHits();
    renderHighlight();
    return;
  }
  ed.find.index = hitOrdinal(ed.find.hits, i);
  ed.find.offset = i;
  el.setSelectionRange(i, i + q.length);
  // 选区滚动:行号 = 命中前的换行数,按行高折算,避免整份内容重排
  const line = cursorAt(el.value, i).line;
  const lineHeight = parseFloat(getComputedStyle(el).lineHeight) || 20;
  el.scrollTop = Math.max(0, (line - 1) * lineHeight - el.clientHeight / 2 + lineHeight);
  syncHighlightScroll();
  gutter().scrollTop = el.scrollTop;
  renderCursor();
  renderFindHits();
  renderHighlight();
}

/// 打开/收起查找条。收起时清理查找态(查询词/命中/高亮一起清):否则残余
/// query 会让后续正文输入继续按旧查询跑查找逻辑。
function openFind(show = true) {
  const bar = $('#remote-editor-find');
  if (!bar) return;
  const field = $('#remote-editor-find-input');
  if (!show) {
    bar.classList.add('hidden');
    if (field) field.value = '';
    ed.find = { query: '', hits: [], index: -1, offset: -1, anchor: ed.find.anchor };
    renderFindHits();
    renderHighlight();
    return;
  }
  bar.classList.remove('hidden');
  // 新一次查找以「打开查找条时的光标」为锚点:之后每敲一个字符都从这个锚点
  // 重新起算,选区才是完整命中;否则连续输入会一路从上一处命中往后缩。
  ed.find.anchor = input()?.selectionStart ?? 0;
  field.focus();
  field.select();
  if (field.value) runFind(false);
  else {
    renderFindHits();
    renderHighlight();
  }
}

function runFind(back = false) {
  const field = $('#remote-editor-find-input');
  const query = field?.value || '';
  const el = input();
  if (!query) {
    ed.find = { ...ed.find, query: '', hits: [], index: -1, offset: -1 };
    renderFindHits();
    renderHighlight();
    return;
  }
  const hits = findAll(el.value, query);
  const sameQuery = query === ed.find.query;
  const anchor = back
    ? Math.max(0, el.selectionStart - 1)
    : sameQuery ? el.selectionEnd : (ed.find.anchor ?? el.selectionStart);
  ed.find = { ...ed.find, query, hits, index: -1 };
  jumpToHit(stepHit(hits, anchor, back ? -1 : 1));
}

/* ---------------- 生命周期 ---------------- */

function reset() {
  ed.baseline = '';
  ed.baselineEol = 'lf';
  ed.sha256 = '';
  ed.eol = 'lf';
  ed.mode = 0;
  ed.size = 0;
  ed.mtime = 0;
  ed.dirty = false;
  ed.saving = false;
  ed.loading = false;
  ed.lines = 0;
  ed.find = { query: '', hits: [], index: -1, offset: -1, anchor: 0 };
  const el = input();
  if (el) {
    el.value = '';
    el.disabled = true;
  }
  const bar = $('#remote-editor-find');
  if (bar) bar.classList.add('hidden');
  const field = $('#remote-editor-find-input');
  if (field) field.value = '';
  renderFindHits();
  renderHighlight();
  renderMeta();
  renderGutter();
  renderCursor();
}

function applyLoaded(r) {
  ed.path = r.path || ed.path;
  ed.baseline = r.content ?? '';
  ed.baselineEol = r.eol === 'crlf' ? 'crlf' : 'lf';
  ed.sha256 = r.sha256 || '';
  ed.eol = ed.baselineEol;
  ed.mode = Number(r.mode) || 0;
  ed.size = Number(r.size) || 0;
  ed.mtime = Number(r.mtime) || 0;
  ed.loading = false;
  ed.dirty = false;
  ed.lines = 0; // 强制重绘行号
  // 重新加载/重开都清掉旧的查找态:search 命中是旧内容的偏移,不清会指错位置
  ed.find = { query: '', hits: [], index: -1, offset: -1, anchor: 0 };
  const bar = $('#remote-editor-find');
  if (bar) bar.classList.add('hidden');
  const field = $('#remote-editor-find-input');
  if (field) field.value = '';
  const el = input();
  el.value = ed.baseline;
  el.disabled = false;
  el.scrollTop = 0;
  el.setSelectionRange(0, 0);
  renderFindHits();
  renderHighlight();
  renderMeta();
  renderGutter();
  renderCursor();
  setStatus('已加载远端文件,可直接编辑');
  el.focus();
}

/// 脏态/保存中的关闭守卫:返回 false 拦住这次关闭(Esc / ✕ / 遮罩同路径)。
function guardClose() {
  if (ed.loading) {
    toast('正在加载远端内容,请稍候', 'error');
    return false;
  }
  if (ed.saving) {
    toast('正在保存,请稍候', 'error');
    return false;
  }
  if (!ed.dirty) return true;
  askConfirm('当前文件有未保存的修改,关闭后会全部丢失。确定放弃?', {
    title: '放弃修改',
    okText: '放弃修改',
    cancelText: '继续编辑',
    danger: true,
  }).then((ok) => {
    if (ok) forceClose();
  });
  return false;
}

function forceClose() {
  ed.dirty = false;
  ed.saving = false;
  setModalDismissHandler(MODAL_ID, null);
  closeModal(MODAL_ID);
}

export function isEditorOpen() {
  const modal = $(MODAL_ID);
  return !!modal && !modal.classList.contains('hidden');
}

/// 打开内置编辑器。返回 { status, message, code }:
///   opened      — 弹窗已打开(普通加载失败时 status 仍是 opened,错误显示在弹窗内)
///   unsupported — 二进制/超大:调用方应询问是否改用系统程序打开(临时副本)
///   failed      — 缺少参数 / E_NOT_FILE(文件已删除或变成目录):直接报错,不再问系统打开
///   stale       — 响应回来前弹窗已关闭或已切换文件,调用方不应回写任何状态
export async function openRemoteEditor({ sessionId, remotePath, name } = {}, { maxBytes } = {}) {
  if (!sessionId || !remotePath) return { status: 'failed', message: '缺少会话或路径' };
  ed.sessionId = sessionId;
  ed.path = remotePath;
  reset();
  // 代次:关窗/切文件之后才回来的迟到响应一律丢弃(否则会把旧文件内容
  // 灌进新会话,或把已关的弹窗重新点亮)
  const seq = ++ed.seq;
  ed.loading = true;
  openModal(MODAL_ID);
  setModalDismissHandler(MODAL_ID, guardClose);
  setStatus('加载中…');
  const el = input();
  el.value = '';
  el.placeholder = `正在读取 ${name || remotePath} …`;
  try {
    const payload = { sessionId, remotePath };
    if (maxBytes) payload.maxBytes = maxBytes;
    const r = await api('sftp:readText', payload);
    if (seq !== ed.seq || !isEditorOpen()) return { status: 'stale' };
    applyLoaded(r);
    return { status: 'opened' };
  } catch (e) {
    if (seq !== ed.seq || !isEditorOpen()) return { status: 'stale' };
    const code = errorCode(e.message);
    ed.loading = false;
    if (code === 'E_BINARY' || code === 'E_TOO_LARGE') {
      // 只有二进制/超大才值得退回「用系统程序打开(临时副本)」
      forceClose();
      return { status: 'unsupported', code, message: errorText(e.message) };
    }
    if (code === 'E_NOT_FILE') {
      // 文件已删除/变成目录:临时副本路线没有意义,直接报错(不进 unsupported)
      forceClose();
      toast(`无法在线编辑:${errorText(e.message)}`, 'error');
      return { status: 'failed', code, message: errorText(e.message) };
    }
    el.disabled = true;
    renderMeta();
    setStatus(`加载失败:${errorText(e.message)}`, 'error');
    toast('读取远端文件失败:' + errorText(e.message), 'error');
    return { status: 'opened', message: e.message };
  }
}

/// 保存。conflict 由后端按原始字节 SHA256 判定;冲突时弹「强制覆盖/重新加载」。
export async function saveRemoteEditor({ force = false } = {}) {
  if (ed.saving || ed.loading || !ed.path) return { saved: false, conflict: false };
  const el = input();
  // 快照:这次请求**实际写出去的**正文与换行风格。textarea 在 await 期间仍可
  // 编辑,所以成功回包只能把基线推进到这份快照 —— 直接 `el.value = content`
  // 会吞掉「请求在途时」用户继续输入的字符(数据丢失),且底栏误报已保存。
  const snapshot = normalizeForSave(el.value);
  const snapshotEol = ed.eol === 'crlf' ? 'crlf' : 'lf';
  const seq = ed.seq; // 保存代次:回包时编辑器已关闭或已换文件就丢弃这次结果
  ed.saving = true;
  renderMeta();
  setStatus('保存中…');
  try {
    const r = await api('sftp:writeText', {
      sessionId: ed.sessionId,
      remotePath: ed.path,
      content: snapshot,
      expectedSha256: ed.sha256,
      eol: snapshotEol,
      force: !!force,
    });
    if (seq !== ed.seq || !isEditorOpen()) {
      ed.saving = false;
      return { saved: false, stale: true };
    }
    if (r?.conflict) {
      ed.saving = false;
      renderMeta();
      setStatus('远端文件已被修改,未保存', 'error');
      const choice = await askConflictChoice();
      if (choice === 'force') return saveRemoteEditor({ force: true });
      if (choice === 'reload') return reloadRemoteEditor();
      setStatus('已取消保存(远端内容未变)');
      return { saved: false, conflict: true };
    }
    ed.baseline = snapshot;
    ed.baselineEol = snapshotEol;
    ed.sha256 = r.sha256 || '';
    ed.size = Number(r.size) || snapshot.length;
    ed.mtime = Number(r.mtime) || ed.mtime;
    ed.saving = false;
    // 晚于请求的输入(以及保存期间切过的 EOL)继续算脏态:脏点/保存按钮/底栏
    // 全部按当前 textarea 重新计算,第二次保存才能把晚输入写出去。
    syncDirty();
    renderMeta();
    renderGutter();
    renderCursor();
    const stamp = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    if (ed.dirty) setStatus(`已保存 · ${stamp} · 保存期间的新修改尚未写入`);
    else setStatus(`已保存 · ${stamp}`, 'success');
    // 成功不弹 toast:底栏已就地反馈,连续保存两次会叠两层浮层盖住编辑器底部
    return r;
  } catch (e) {
    ed.saving = false;
    renderMeta();
    setStatus(`保存失败:${errorText(e.message)}`, 'error');
    toast('保存失败:' + errorText(e.message), 'error');
    return { saved: false, error: e.message };
  }
}

function askConflictChoice() {
  return new Promise((resolve) => {
    const modal = $(CONFLICT_ID);
    if (!modal) return resolve('cancel');
    const done = (val) => {
      setModalDismissHandler(CONFLICT_ID, null);
      closeModal(CONFLICT_ID);
      resolve(val);
    };
    const onForce = () => done('force');
    const onReload = () => done('reload');
    const onCancel = () => done('cancel');
    const $id = (s) => $(s);
    $id('#btn-re-conflict-force').onclick = onForce;
    $id('#btn-re-conflict-reload').onclick = onReload;
    $id('#btn-re-conflict-cancel').onclick = onCancel;
    setModalDismissHandler(modal, onCancel);
    openModal(modal);
  });
}

/// 「重新加载远端最新内容」:按远端当前内容重置基线并丢弃本地编辑。
/// confirmDirty=true 时(用户主动点按钮)脏态必须先二次确认;冲突弹窗里
/// 用户已经选过「重新加载」,那条路径不再问一遍。
export async function reloadRemoteEditor({ confirmDirty = false } = {}) {
  if (!ed.path) return { reloaded: false };
  // 防重入:保存中/加载中再点会并发读同一路径,后到的响应覆盖先到的状态
  if (ed.saving || ed.loading) return { reloaded: false, busy: true };
  if (confirmDirty && ed.dirty) {
    const ok = await askConfirm('重新加载会丢弃本地未保存的修改。确定继续?', {
      title: '重新加载远端内容',
      okText: '丢弃修改并重载',
      cancelText: '继续编辑',
      danger: true,
    });
    if (!ok) return { reloaded: false, cancelled: true };
  }
  const seq = ++ed.seq;
  ed.loading = true;
  renderMeta();
  setStatus('重新加载远端内容…');
  try {
    const r = await api('sftp:readText', { sessionId: ed.sessionId, remotePath: ed.path });
    if (seq !== ed.seq || !isEditorOpen()) return { reloaded: false, stale: true };
    applyLoaded(r);
    setStatus('已重新加载远端最新内容', 'success');
    toast('已重新加载远端最新内容', 'success');
    return { reloaded: true };
  } catch (e) {
    if (seq !== ed.seq || !isEditorOpen()) return { reloaded: false, stale: true };
    ed.loading = false;
    renderMeta();
    setStatus(`重新加载失败:${errorText(e.message)}`, 'error');
    toast('重新加载失败:' + errorText(e.message), 'error');
    return { reloaded: false };
  }
}

/* ---------------- 事件绑定 ---------------- */

let bound = false;

export function bindRemoteEditor() {
  const modal = $(MODAL_ID);
  if (!modal) return;
  const el = input();
  if (!el) return;

  if (!bound) {
    bound = true;
    el.addEventListener('input', () => {
      syncDirty();
      renderGutter();
      renderCursor();
      // 正文编辑只刷新命中计数/高亮层,**绝不重设选区或抢焦点**:否则每敲一个
      // 字符光标都会被拉去选中下一个命中,下一个字符直接覆写原文。
      refreshFindHits();
    });
    el.addEventListener('scroll', () => {
      const g = gutter();
      if (g) g.scrollTop = el.scrollTop;
      syncHighlightScroll();
    });
    el.addEventListener('click', renderCursor);
    el.addEventListener('keyup', renderCursor);
    el.addEventListener('select', renderCursor);
    el.addEventListener('keydown', (e) => {
      // Tab 缩进 / Shift+Tab 反缩进(编辑器语义,把焦点困在编辑区)
      if (e.key === 'Tab') {
        e.preventDefault();
        const { selectionStart: s, selectionEnd: t } = el;
        const r = indentSelection(el.value, s, t, e.shiftKey);
        if (r.text !== el.value) {
          el.value = r.text;
          el.setSelectionRange(r.start, r.end);
          syncDirty();
          renderGutter();
          refreshFindHits();
        } else {
          el.setSelectionRange(r.start, r.end);
        }
        renderCursor();
      }
      // Cmd/Ctrl+S / Cmd/Ctrl+F 统一由 modal 层的 keydown 处理(焦点在查找框、
      // 按钮、正文任意子节点都能生效),这里不再各自拦截。
    });
    // 快捷键绑在弹窗层而不是 textarea:F 在查找框里、S 在按钮上同样要生效
    modal.addEventListener('keydown', (e) => {
      const mod = e.metaKey || e.ctrlKey;
      if (!mod || e.altKey) return;
      const key = String(e.key || '').toLowerCase();
      if (key === 's') {
        e.preventDefault();
        e.stopPropagation();
        saveRemoteEditor();
        return;
      }
      if (key !== 'f') return;
      e.preventDefault();
      e.stopPropagation();
      const bar = $('#remote-editor-find');
      if (bar && !bar.classList.contains('hidden')) {
        const field = $('#remote-editor-find-input');
        field.focus();
        field.select();
      } else {
        openFind(true);
      }
    });
    $('#btn-re-save').addEventListener('click', () => saveRemoteEditor());
    $('#btn-re-reload').addEventListener('click', () => reloadRemoteEditor({ confirmDirty: true }));
    $('#btn-re-find').addEventListener('click', () => {
      openFind($('#remote-editor-find').classList.contains('hidden'));
    });
    $('#btn-re-find-next').addEventListener('click', () => runFind(false));
    $('#btn-re-find-prev').addEventListener('click', () => runFind(true));
    const findField = $('#remote-editor-find-input');
    findField.addEventListener('input', () => runFind(false));
    findField.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        runFind(e.shiftKey);
      }
      // Cmd/Ctrl+F 由 modal 层处理(查找框已开时把焦点留在框内并全选)
    });
    // Esc 分层:查找条打开时先收查找条(焦点回到正文),再按一次才是脏态守卫。
    setModalEscapeHandler(MODAL_ID, () => {
      const bar = $('#remote-editor-find');
      if (!bar || bar.classList.contains('hidden')) return false;
      openFind(false);
      input()?.focus();
      return true;
    });
    $('#remote-editor-eol').addEventListener('change', (e) => {
      ed.eol = e.target.value === 'crlf' ? 'crlf' : 'lf';
      // 换行风格也是要写回远端的决策:切了就进入脏态(否则保存按钮永远 disabled)
      syncDirty();
      renderMeta();
      if (!ed.dirty) setStatus(`保存时按 ${ed.eol === 'crlf' ? 'CRLF' : 'LF'} 写回`);
    });
    const closeBtn = $('#btn-re-close');
    if (closeBtn) closeBtn.setAttribute('data-modal-close', ''); // 头部 ✕ 走全局 closeModal(内含脏态闸门)
    setModalDismissHandler(MODAL_ID, guardClose);
  }
  setStatus('就绪');
}
