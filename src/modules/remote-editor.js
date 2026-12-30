// 远程在线编辑器门面:UI/校验/生命周期。纯文本算法在 shared/remote-editor-text.js,
// CM6 引擎在 remote-editor/cm-setup.js,底栏渲染在 remote-editor/view.js。

import { LANGUAGES, detectLanguage, formatDocument, languageMeta, offsetOfLineCol, validateDocument } from '../shared/editor-format.js';
import { $, api, askConfirm, askConflict, askPrompt, closeModal, openModal, setModalDismissHandler, setModalEscapeHandler, toast } from './core.js';
import { CONFLICT_ID, MAX_CHECK_CHARS, MODAL_ID, ed, isDirty } from './remote-editor/state.js';
import { cursorAt, errorCode, errorText, findAll, fmtBytes, hitOrdinal, lineCount, normalizeForSave, stepHit } from '../shared/remote-editor-text.js';
import { isUncertainSftpError } from '../shared/sftp-error.js';
import { isImeKeydown } from '../shared/ime.js';
import {
  bumpFind, canRender, docText, focusEditor, loadDocument, mountEditor, refreshView, replaceAllText,
  selectionMain, setEditable, setLanguage, setSelection, showDiagnostics,
} from './remote-editor/cm-setup.js';
import { renderCursor, renderFindHits, renderLint, renderMeta, setStatus } from './remote-editor/view.js';

export { MODAL_ID, CONFLICT_ID, ed, isDirty } from './remote-editor/state.js';
export {
  errorCode, errorText, cursorAt, lineCount, indentSelection, findAll, stepHit, hitOrdinal,
  normalizeForSave, fmtBytes, indentGuideColumns,
} from '../shared/remote-editor-text.js';

const input = () => $('#remote-editor-input');

function onDocChanged() {
  syncDirty();
  renderCursor();
  // 正文编辑只刷新命中计数,绝不重设选区/抢焦点:否则每敲一个字光标都会被
  // 拉去选中下一个命中,下一个字符直接覆写原文(实地破坏编辑)
  refreshFindHits();
  validateSoon();
}

let lintTimer = 0;

/// 清理挂起的「静置后校验」定时器:换文件/关窗后它再触发就是多余的,
/// 甚至会用旧代次的内容跑一次校验。reset()/forceClose() 都要收。
function clearLintTimer() {
  if (lintTimer) {
    clearTimeout(lintTimer);
    lintTimer = 0;
  }
}

function validate() {
  const meta = languageMeta(ed.lang);
  const src = docText();
  const skipped = src.length > MAX_CHECK_CHARS;
  ed.diagnostics = meta.check && !skipped ? validateDocument(ed.lang, src) : [];
  showDiagnostics(ed.diagnostics);
  renderLint(skipped && meta.check ? '文件过大,已跳过校验' : '');
}

/// 输入期间不每个按键都整篇 parse:120ms 静置后再校验(打开/切语言/格式化时直接跑)。
function validateSoon() {
  if (lintTimer) clearTimeout(lintTimer);
  lintTimer = setTimeout(() => {
    lintTimer = 0;
    validate();
  }, 120);
}

function refreshFindHits() {
  const { query } = ed.find;
  if (!query) return;
  const hits = findAll(docText(), query);
  let idx = hitOrdinal(hits, selectionMain().head);
  if (idx < 0) idx = hitOrdinal(hits, ed.find.offset); // 光标不在命中里就保留当前那处
  ed.find.hits = hits;
  ed.find.index = idx;
  if (idx >= 0) ed.find.offset = hits[idx];
  renderFindHits();
}

function syncDirty() {
  const next = isDirty(docText());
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
  const q = ed.find.query;
  if (!q || i < 0) {
    ed.find.index = -1;
    ed.find.offset = -1;
    bumpFind(); // 清掉旧的「当前命中」高亮
    renderFindHits();
    return;
  }
  ed.find.index = hitOrdinal(ed.find.hits, i);
  ed.find.offset = i;
  // 先自增 rev 再设选区:让同一次选区事务就带上新 rev,一次重建到位
  ed.find.rev = (ed.find.rev || 0) + 1;
  setSelection(i, i + q.length, true);
  renderCursor();
  renderFindHits();
}

/// 打开/收起查找条。收起时清理查找态(查询词/命中一起清):否则残余
/// query 会让后续正文输入继续按旧查询跑查找逻辑。
function openFind(show = true) {
  const bar = $('#remote-editor-find');
  if (!bar) return;
  const field = $('#remote-editor-find-input');
  if (!show) {
    bar.classList.add('hidden');
    if (field) field.value = '';
    ed.find = { query: '', hits: [], index: -1, offset: -1, anchor: ed.find.anchor, rev: (ed.find.rev || 0) + 1 };
    refreshView(); // 清掉查找高亮
    renderFindHits();
    return;
  }
  bar.classList.remove('hidden');
  // 新一次查找以「打开查找条时的光标」为锚点:之后每敲一个字符都从这个锚点
  // 重新起算,选区才是完整命中;否则连续输入会一路从上一处命中往后缩。
  ed.find.anchor = selectionMain().from;
  field.focus();
  field.select();
  if (field.value) runFind(false);
  else renderFindHits();
}

function runFind(back = false) {
  const field = $('#remote-editor-find-input');
  const query = field?.value || '';
  if (!query) {
    ed.find = { ...ed.find, query: '', hits: [], index: -1, offset: -1, rev: (ed.find.rev || 0) + 1 };
    refreshView(); // 清空查找高亮
    renderFindHits();
    return;
  }
  const hits = findAll(docText(), query);
  const sameQuery = query === ed.find.query;
  const sel = selectionMain();
  const anchor = back ? Math.max(0, sel.head - 1) : sameQuery ? sel.to : (ed.find.anchor ?? sel.from);
  ed.find = { ...ed.find, query, hits, index: -1 };
  jumpToHit(stepHit(hits, anchor, back ? -1 : 1));
}

/* ---------------- 语言 / 校验 / 格式化 ---------------- */

function applyLanguage(lang, { revalidate = true } = {}) {
  ed.lang = languageMeta(lang).id;
  const sel = $('#remote-editor-lang');
  if (sel) sel.value = ed.lang;
  const meta = languageMeta(ed.lang);
  const fmt = $('#btn-re-format');
  if (fmt) {
    fmt.disabled = !meta.format;
    fmt.title = meta.format ? '按当前语言重排缩进(Shift+Alt+F)' : `${meta.label} 暂不支持一键格式化`;
  }
  setLanguage(ed.lang);
  if (revalidate) validate();
}

function formatNow() {
  const meta = languageMeta(ed.lang);
  if (!meta.format) {
    setStatus(`${meta.label} 暂不支持一键格式化`, 'error');
    return;
  }
  const before = docText();
  const r = formatDocument(ed.lang, before);
  if (!r.ok) {
    const where = r.line ? `第 ${r.line} 行 ` : '';
    setStatus(`格式化已取消:${where}${r.error}`, 'error');
    // 不再叠 toast:底栏红字 + 波浪线已经说清,浮层会正好盖住工具栏(截图里被点过)
    if (r.line) {
      const at = Number.isFinite(r.from) ? r.from : offsetOfLineCol(before, r.line, r.col);
      setSelection(at, Math.min(before.length, at + 1), true);
      focusEditor();
      renderCursor();
    }
    return;
  }
  if (r.unchanged) {
    setStatus('格式已经是最新的', 'success');
    return;
  }
  replaceAllText(r.text);
  syncDirty();
  validate();
  renderCursor();
  setStatus(`已按 ${meta.label} 规范格式化(可 Cmd/Ctrl+Z 撤销)`, 'success');
}

/// 跳到首个语法错误:Cm6 里就是一次选区设置 + 滚动到可视区。
function jumpToFirstDiagnostic() {
  const first = ed.diagnostics[0];
  if (!first) return;
  setSelection(first.from, first.to, true);
  focusEditor();
  renderCursor();
  setStatus(`第 ${first.line} 行:${first.message}`, 'error');
}

/* ---------------- 生命周期 ---------------- */

function reset() {
  clearLintTimer();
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
  ed.diagnostics = [];
  ed.find = { query: '', hits: [], index: -1, offset: -1, anchor: 0, rev: 0 };
  loadDocument('');
  setEditable(false);
  const el = input();
  if (el && !canRender) el.disabled = true;
  const bar = $('#remote-editor-find');
  if (bar) bar.classList.add('hidden');
  const field = $('#remote-editor-find-input');
  if (field) field.value = '';
  renderFindHits();
  renderLint();
  renderMeta();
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
  ed.lines = 0;
  // 重新加载/重开都清掉旧的查找态:search 命中是旧内容的偏移,不清会指错位置
  ed.find = { query: '', hits: [], index: -1, offset: -1, anchor: 0, rev: 0 };
  const bar = $('#remote-editor-find');
  if (bar) bar.classList.add('hidden');
  const field = $('#remote-editor-find-input');
  if (field) field.value = '';
  loadDocument(ed.baseline);
  setEditable(true);
  applyLanguage(detectLanguage(ed.path), { revalidate: false });
  renderFindHits();
  renderMeta();
  renderCursor();
  validate();
  setStatus('已加载远端文件,可直接编辑');
  focusEditor();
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
  clearLintTimer();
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
  applyLanguage(detectLanguage(remotePath));
  // 代次:关窗/切文件之后才回来的迟到响应一律丢弃(否则会把旧文件内容
  // 灌进新会话,或把已关的弹窗重新点亮)
  const seq = ++ed.seq;
  ed.loading = true;
  openModal(MODAL_ID);
  setModalDismissHandler(MODAL_ID, guardClose);
  setStatus(`加载 ${name || '远端文件'} 中…`);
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
    setEditable(false);
    renderMeta();
    setStatus(`加载失败:${errorText(e.message)}`, 'error');
    toast('读取远端文件失败:' + errorText(e.message), 'error');
    return { status: 'opened', message: e.message };
  }
}

function suggestSaveAsPath(remotePath) {
  const idx = remotePath.lastIndexOf('/');
  const dir = idx >= 0 ? remotePath.slice(0, idx + 1) : '/';
  const name = idx >= 0 ? remotePath.slice(idx + 1) : remotePath;
  const dot = name.lastIndexOf('.');
  const next = dot > 0 ? `${name.slice(0, dot)} (1)${name.slice(dot)}` : `${name} (1)`;
  return `${dir}${next}`;
}

/// 保存。conflict 由后端按原始字节 SHA256 判定;冲突时弹「强制覆盖/重新加载」。
/// 服务端不支持原子替换时返回 E_ATOMIC_UNSUPPORTED，绝不静默截断，由用户选择另存或显式确认原位覆盖。
export async function saveRemoteEditor({ force = false, allowInPlace = false, saveAsPath = '' } = {}) {
  if (ed.saving || ed.loading || !ed.path) return { saved: false, conflict: false };
  // 快照:这次请求**实际写出去的**正文与换行风格。编辑器在 await 期间仍可
  // 编辑,所以成功回包只能把基线推进到这份快照 —— 直接覆盖正文
  // 会吞掉「请求在途时」用户继续输入的字符(数据丢失),且底栏误报已保存。
  const snapshot = normalizeForSave(docText());
  const snapshotEol = ed.eol === 'crlf' ? 'crlf' : 'lf';
  const seq = ed.seq; // 保存代次:回包时编辑器已关闭或已换文件就丢弃这次结果
  ed.saving = true;
  renderMeta();
  setStatus('保存中…');
  try {
    const payload = {
      sessionId: ed.sessionId,
      remotePath: ed.path,
      content: snapshot,
      expectedSha256: ed.sha256,
      eol: snapshotEol,
      force: !!force,
    };
    if (allowInPlace) payload.allowInPlace = true;
    if (saveAsPath) payload.saveAsPath = saveAsPath;
    const r = await api('sftp:writeText', payload);
    if (seq !== ed.seq || !isEditorOpen()) {
      if (seq === ed.seq) ed.saving = false;
      return { saved: false, stale: true };
    }
    if (r?.conflict) {
      ed.saving = false;
      renderMeta();
      setStatus('远端文件已被修改,未保存', 'error');
      const choice = await askConflictChoice();
      if (seq !== ed.seq || !isEditorOpen()) return { saved: false, stale: true };
      if (choice === 'force') return saveRemoteEditor({ force: true });
      if (choice === 'reload') return reloadRemoteEditor();
      setStatus('已取消保存(远端内容未变)');
      return { saved: false, conflict: true };
    }
    if (!r || r.saved !== true) {
      throw new Error(r?.message || '远端未确认写入成功');
    }
    if (r.path) ed.path = r.path;
    ed.baseline = snapshot;
    ed.baselineEol = snapshotEol;
    ed.sha256 = r.sha256 || '';
    ed.size = Number(r.size) || snapshot.length;
    ed.mtime = Number(r.mtime) || ed.mtime;
    ed.saving = false;
    // 晚于请求的输入(以及保存期间切过的 EOL)继续算脏态:脏点/保存按钮/底栏
    // 全部按当前正文重新计算,第二次保存才能把晚输入写出去。
    syncDirty();
    renderMeta();
    renderCursor();
    const stamp = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    if (ed.dirty) setStatus(`已保存 · ${stamp} · 保存期间的新修改尚未写入`);
    else setStatus(`已保存 · ${stamp}`, 'success');
    // 成功不弹 toast:底栏已就地反馈,连续保存两次会叠两层浮层盖住编辑器底部
    return r;
  } catch (e) {
    const rawMsg = e?.message || String(e || '未知错误');
    if (seq !== ed.seq || !isEditorOpen()) {
      if (seq === ed.seq) ed.saving = false;
      return { saved: false, stale: true, error: rawMsg };
    }
    ed.saving = false;
    // 写入失败绝不推进基线/sha256、绝不覆盖正文，且按当前正文重新核定脏态，
    // 确保未保存草稿不会误标已保存。
    ed.dirty = isDirty(docText());
    renderMeta();
    const code = errorCode(rawMsg);
    if (code === 'E_ATOMIC_UNSUPPORTED' && !allowInPlace && !saveAsPath) {
      const detail = errorText(rawMsg);
      setStatus(`服务端不支持原子保存，原文件未修改:${detail}`, 'error');
      const choice = await askConflict({
        id: 'remote-editor-atomic-fallback-dialog',
        title: '无法原子替换远端文件',
        message: `${detail}\n\n原文件保持不变。你可以另存为新文件，或显式确认原位覆盖（写入中断时原文件可能被截断）。`,
        checkboxLabel: '',
        cancelPolicy: 'cancel',
        buttons: [
          { policy: 'saveAs', label: '另存为新文件', primary: true },
          { policy: 'inPlace', label: '原位覆盖', danger: true },
          { policy: 'cancel', label: '取消' },
        ],
      });
      if (seq !== ed.seq || !isEditorOpen()) {
        return { saved: false, stale: true, error: rawMsg };
      }
      if (choice?.policy === 'inPlace') {
        return saveRemoteEditor({ force, allowInPlace: true });
      }
      if (choice?.policy === 'saveAs') {
        const nextPath = await askPrompt('输入新的远端绝对路径（不会覆盖已存在文件）：', {
          title: '另存为新文件',
          okText: '另存',
          value: suggestSaveAsPath(ed.path),
          validate: (v) => {
            const p = String(v || '').trim();
            if (!p.startsWith('/')) return '必须是绝对路径';
            if (p === ed.path) return '另存路径不能与原路径相同';
            return null;
          },
        });
        if (seq !== ed.seq || !isEditorOpen()) {
          return { saved: false, stale: true, error: rawMsg };
        }
        if (nextPath) {
          return saveRemoteEditor({ force, saveAsPath: nextPath.trim() });
        }
      }
      setStatus('已取消保存(远端原文件未修改)');
      return { saved: false, atomicUnsupported: true, error: rawMsg };
    }
    const uncertain = isUncertainSftpError(rawMsg);
    const detail = errorText(rawMsg);
    const msg = uncertain
      ? `保存失败（结果不确定，本地修改已保留，请先确认远端内容后重试）:${detail}`
      : `保存失败:${detail}`;
    setStatus(msg, 'error');
    toast(msg, 'error');
    return { saved: false, uncertain, error: rawMsg };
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
    $('#btn-re-conflict-force').onclick = () => done('force');
    $('#btn-re-conflict-reload').onclick = () => done('reload');
    $('#btn-re-conflict-cancel').onclick = () => done('cancel');
    setModalDismissHandler(modal, () => done('cancel'));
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
    if (canRender) mountEditor(el, { onDocChanged, onCursorChange: renderCursor });
    // 无视图环境(单测桩)下正文输入只能靠 input 事件;有视图时由 updateListener 触发同一套刷新
    else el.addEventListener('input', onDocChanged);
    el.addEventListener('click', renderCursor);

    const langSel = $('#remote-editor-lang');
    if (langSel) {
      langSel.innerHTML = LANGUAGES.map((l) => `<option value="${l.id}">${l.label}</option>`).join('');
      langSel.value = ed.lang;
      langSel.addEventListener('change', () => applyLanguage(langSel.value));
    }
    // 快捷键绑在弹窗层而不是内容区:F 在查找框里、S 在按钮上同样要生效
    modal.addEventListener('keydown', (e) => {
      const key = String(e.key || '').toLowerCase();
      // Shift+Alt+F:格式化(与 CM6 自己的键位不冲突,先于 mod 分支拦下)
      if (e.shiftKey && e.altKey && !e.metaKey && !e.ctrlKey && key === 'f') {
        e.preventDefault();
        e.stopPropagation();
        formatNow();
        return;
      }
      const mod = e.metaKey || e.ctrlKey;
      if (!mod || e.altKey) return;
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
    $('#btn-re-format').addEventListener('click', () => formatNow());
    $('#remote-editor-lint').addEventListener('click', () => jumpToFirstDiagnostic());
    const findField = $('#remote-editor-find-input');
    findField.addEventListener('input', () => runFind(false));
    findField.addEventListener('keydown', (e) => {
      if (isImeKeydown(e)) return;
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
      focusEditor();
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
