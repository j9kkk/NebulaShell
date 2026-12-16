// 远程编辑器底栏/元信息/查找命中/语法徽标的 DOM 渲染。

import { $ } from '../core.js';
import { languageMeta } from '../../shared/editor-format.js';
import { cursorAt, fmtBytes, lineCount } from '../../shared/remote-editor-text.js';
import { ed } from './state.js';
import { docText, selectionMain } from './cm-setup.js';

export function setStatus(text, kind = '') {
  const el = $('#remote-editor-status');
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('is-error', kind === 'error');
  el.classList.toggle('is-success', kind === 'success');
}

export function renderMeta() {
  ed.lines = lineCount(docText());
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

export function renderCursor() {
  const pos = cursorAt(docText(), selectionMain().head);
  const out = $('#remote-editor-cursor');
  if (out) out.textContent = `行 ${pos.line},列 ${pos.col}`;
}

export function renderFindHits() {
  const el = $('#remote-editor-find-hits');
  if (!el) return;
  const { query, hits, index } = ed.find;
  el.textContent = !query ? '' : !hits.length ? '无匹配' : `${index + 1}/${hits.length}`;
}

/// 语法校验结果:底栏徽标「语法正常 / 语法错误 · 第 X 行」,点它跳到首个错误。
export function renderLint(note = '') {
  const el = $('#remote-editor-lint');
  if (!el) return;
  const meta = languageMeta(ed.lang);
  if (!meta.check) {
    el.classList.add('hidden');
    el.textContent = '';
    return;
  }
  el.classList.remove('hidden');
  el.disabled = true;
  el.classList.remove('is-error', 'is-ok');
  if (note) {
    el.textContent = note;
    el.title = note;
    return;
  }
  if (!ed.diagnostics.length) {
    el.classList.add('is-ok');
    el.textContent = '语法正常';
    el.title = `${meta.label} 语法校验通过`;
    return;
  }
  const first = ed.diagnostics[0];
  el.disabled = false;
  el.classList.add('is-error');
  el.textContent = ed.diagnostics.length > 1 ? `语法错误 · 第 ${first.line} 行(共 ${ed.diagnostics.length} 处)` : `语法错误 · 第 ${first.line} 行`;
  el.title = `${first.message}(点击跳到第 ${first.line} 行)`;
}
