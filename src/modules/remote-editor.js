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
  sha256: '',
  eol: 'lf',
  mode: 0,
  size: 0,
  mtime: 0,
  dirty: false,
  saving: false,
  loading: false,
  find: { query: '', hits: [], index: -1 },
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

export function isDirty(content) {
  return content !== ed.baseline;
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
  el.textContent = !query ? '' : hits.length ? `${index + 1}/${hits.length}` : '无匹配';
}

function syncDirty() {
  const next = isDirty(input().value);
  if (next === ed.dirty) return;
  ed.dirty = next;
  renderMeta();
}

function jumpToHit(i, stealFocus = false) {
  const el = input();
  const q = ed.find.query;
  if (i < 0 || !q) return;
  // index 存「命中序号」(给 x/N 计数用),i 是字符偏移(给选区/滚动用),别混用
  ed.find.index = hitOrdinal(ed.find.hits, i);
  if (stealFocus) el.focus();
  el.setSelectionRange(i, i + q.length);
  // 选区滚动:行号 = 命中前的换行数,按行高折算,避免整份内容重排
  const line = cursorAt(el.value, i).line;
  const lineHeight = parseFloat(getComputedStyle(el).lineHeight) || 20;
  el.scrollTop = Math.max(0, (line - 1) * lineHeight - el.clientHeight / 2 + lineHeight);
  gutter().scrollTop = el.scrollTop;
  renderCursor();
  renderFindHits();
}

function openFind(show = true) {
  const bar = $('#remote-editor-find');
  if (!bar) return;
  bar.classList.toggle('hidden', !show);
  if (show) {
    // 新一次查找以「打开查找条时的光标」为锚点:之后每敲一个字符都从这个锚点
    // 重新起算,选区才是完整命中;否则连续输入会一路从上一处命中往后缩。
    ed.find.anchor = input()?.selectionStart ?? 0;
    const field = $('#remote-editor-find-input');
    field.focus();
    field.select();
    if (field.value) runFind(false);
  }
}

function runFind(back = false) {
  const field = $('#remote-editor-find-input');
  const query = field?.value || '';
  const el = input();
  if (!query) {
    ed.find = { ...ed.find, query: '', hits: [], index: -1 };
    renderFindHits();
    return;
  }
  const hits = findAll(el.value, query);
  const sameQuery = query === ed.find.query;
  const anchor = back
    ? Math.max(0, el.selectionStart - 1)
    : sameQuery ? el.selectionEnd : (ed.find.anchor ?? el.selectionStart);
  ed.find = { ...ed.find, query, hits, index: -1 };
  jumpToHit(stepHit(hits, anchor, back ? -1 : 1), !document.activeElement || document.activeElement.id !== 'remote-editor-find-input');
}

/* ---------------- 生命周期 ---------------- */

function reset() {
  ed.baseline = '';
  ed.sha256 = '';
  ed.eol = 'lf';
  ed.mode = 0;
  ed.size = 0;
  ed.mtime = 0;
  ed.dirty = false;
  ed.saving = false;
  ed.loading = false;
  ed.lines = 0;
  ed.find = { query: '', hits: [], index: -1 };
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
  renderMeta();
  renderGutter();
  renderCursor();
}

function applyLoaded(r) {
  ed.path = r.path || ed.path;
  ed.baseline = r.content ?? '';
  ed.sha256 = r.sha256 || '';
  ed.eol = r.eol === 'crlf' ? 'crlf' : 'lf';
  ed.mode = Number(r.mode) || 0;
  ed.size = Number(r.size) || 0;
  ed.mtime = Number(r.mtime) || 0;
  ed.loading = false;
  ed.dirty = false;
  ed.lines = 0; // 强制重绘行号
  const el = input();
  el.value = ed.baseline;
  el.disabled = false;
  el.scrollTop = 0;
  el.setSelectionRange(0, 0);
  renderMeta();
  renderGutter();
  renderCursor();
  setStatus('已加载远端文件,可直接编辑');
  el.focus();
}

/// 脏态/保存中的关闭守卫:返回 false 拦住这次关闭(Esc / ✕ / 遮罩同路径)。
function guardClose() {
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
///   opened      — 弹窗已打开(加载失败时 status 仍是 opened,错误显示在弹窗内)
///   unsupported — 二进制/超大/非文件:调用方应询问是否改用系统程序打开
///   failed      — 其它错误(已 toast)
export async function openRemoteEditor({ sessionId, remotePath, name } = {}, { maxBytes } = {}) {
  if (!sessionId || !remotePath) return { status: 'failed', message: '缺少会话或路径' };
  ed.sessionId = sessionId;
  ed.path = remotePath;
  reset();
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
    applyLoaded(r);
    return { status: 'opened' };
  } catch (e) {
    const code = errorCode(e.message);
    ed.loading = false;
    if (code) {
      // 二进制/超大/目录:编辑器对这类目标没有意义,关窗让调用方走系统程序
      forceClose();
      return { status: 'unsupported', code, message: errorText(e.message) };
    }
    el.disabled = true;
    setStatus(`加载失败:${errorText(e.message)}`, 'error');
    toast('读取远端文件失败:' + errorText(e.message), 'error');
    return { status: 'opened', message: e.message };
  }
}

/// 保存。conflict 由后端按原始字节 SHA256 判定;冲突时弹「强制覆盖/重新加载」。
export async function saveRemoteEditor({ force = false } = {}) {
  if (ed.saving || ed.loading || !ed.path) return { saved: false, conflict: false };
  const el = input();
  const content = normalizeForSave(el.value);
  ed.saving = true;
  renderMeta();
  setStatus('保存中…');
  try {
    const r = await api('sftp:writeText', {
      sessionId: ed.sessionId,
      remotePath: ed.path,
      content,
      expectedSha256: ed.sha256,
      eol: ed.eol,
      force: !!force,
    });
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
    ed.baseline = el.value = content;
    ed.sha256 = r.sha256 || '';
    ed.size = Number(r.size) || content.length;
    ed.mtime = Number(r.mtime) || ed.mtime;
    ed.dirty = false;
    ed.saving = false;
    renderMeta();
    renderGutter();
    setStatus(`已保存 · ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`, 'success');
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
      setModalDismissHandler(modal, null);
      closeModal(modal);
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

/// 冲突后「重新加载远端最新内容」:丢弃本地编辑,按远端当前内容重置基线。
export async function reloadRemoteEditor() {
  if (!ed.path) return { saved: false };
  setStatus('重新加载远端内容…');
  try {
    const r = await api('sftp:readText', { sessionId: ed.sessionId, remotePath: ed.path });
    applyLoaded(r);
    setStatus('已重新加载远端最新内容', 'success');
    toast('已重新加载远端最新内容', 'success');
    return { reloaded: true };
  } catch (e) {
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
      if (ed.find.query) runFind(false);
    });
    el.addEventListener('scroll', () => { gutter().scrollTop = el.scrollTop; });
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
        } else {
          el.setSelectionRange(r.start, r.end);
        }
        renderCursor();
        return;
      }
      // Cmd/Ctrl+S 保存、Cmd/Ctrl+F 查找:keydown 在 modal 层拦截也够,但焦点在
      // textarea 时事件不会冒泡到 window 快捷键表,必须在这里就地处理。
      const mod = e.metaKey || e.ctrlKey;
      if (mod && !e.altKey && (e.key === 's' || e.key === 'S')) {
        e.preventDefault();
        e.stopPropagation();
        saveRemoteEditor();
      } else if (mod && !e.altKey && (e.key === 'f' || e.key === 'F')) {
        e.preventDefault();
        e.stopPropagation();
        openFind(true);
      }
      // Enter / Esc 在查找框内由 core 的 Esc 分层(setModalEscapeHandler)与
      // #remote-editor-find-input 自己的 keydown 处理,这里不再转发。
    });
    $('#btn-re-save').addEventListener('click', () => saveRemoteEditor());
    $('#btn-re-reload').addEventListener('click', () => reloadRemoteEditor());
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
      } else if ((e.metaKey || e.ctrlKey) && !e.altKey && (e.key === 'f' || e.key === 'F')) {
        e.preventDefault();
        e.target.select();
      }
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
      // 换行风格只影响回写,内容不变;此处不改脏态
      setStatus(`保存时按 ${ed.eol === 'crlf' ? 'CRLF' : 'LF'} 写回`);
    });
    const closeBtn = $('#btn-re-close');
    if (closeBtn) closeBtn.setAttribute('data-modal-close', ''); // 头部 ✕ 走全局 closeModal(内含脏态闸门)
    setModalDismissHandler(MODAL_ID, guardClose);
  }
  setStatus('就绪');
}
