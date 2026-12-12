// 远程在线编辑器:文件分屏双击远端文本文件时的内置编辑弹窗。
//
// 后端契约(src-tauri/src/sftp.rs):
//   sftp:readText  → { path, content, sha256, size, mtime, mode, eol }
//   sftp:writeText → { saved, conflict, sha256, size, mtime } | { conflict:true, currentSha256, message }
// content 恒为 `\n` 规范化的文本,eol 只用于回写还原;sha256 是**原始字节**哈希,
// 所以并发冲突按远端当前字节重新计算,不受换行风格影响。
//
// 编辑面是 CodeMirror 6:行号/当前行/括号匹配/自动缩进/撤销栈/语法高亮/行内语法诊断
// 全部由 CM6 承担,本模块只做:读 → 编辑 → 保存(冲突三分支)→ 脏态守卫,
// 以及「语言识别 → 语法校验 → 一键格式化」的接线。语言/校验/格式化的算法在
// shared/editor-format.js 里(纯函数,Node 单测直接跑)。
//
// 交互壳(弹窗、焦点、Esc)复用 core.js 的全局实现,不自定义焦点环/边框/圆角。

import { EditorState, Compartment, StateEffect, StateField } from '@codemirror/state';
import {
  Decoration,
  EditorView,
  ViewPlugin,
  crosshairCursor,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { HighlightStyle, StreamLanguage, bracketMatching, indentOnInput, indentUnit, syntaxHighlighting, syntaxTree } from '@codemirror/language';
import { autocompletion, closeBrackets, closeBracketsKeymap, completeAnyWord, completionKeymap } from '@codemirror/autocomplete';
import { lintGutter, setDiagnostics } from '@codemirror/lint';
import { highlightSelectionMatches } from '@codemirror/search';
import { tags } from '@lezer/highlight';
import { css as cssLang } from '@codemirror/lang-css';
import { html as htmlLang } from '@codemirror/lang-html';
import { javascript as jsLang } from '@codemirror/lang-javascript';
import { json as jsonLang } from '@codemirror/lang-json';
import { markdown as markdownLang } from '@codemirror/lang-markdown';
import { python as pythonLang } from '@codemirror/lang-python';
import { sql as sqlLang } from '@codemirror/lang-sql';
import { xml as xmlLang } from '@codemirror/lang-xml';
import { yaml as yamlLang } from '@codemirror/lang-yaml';
import { dockerFile } from '@codemirror/legacy-modes/mode/dockerfile';
import { nginx } from '@codemirror/legacy-modes/mode/nginx';
import { properties } from '@codemirror/legacy-modes/mode/properties';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { toml } from '@codemirror/legacy-modes/mode/toml';

import { LANGUAGES, detectLanguage, formatDocument, languageMeta, offsetOfLineCol, validateDocument } from '../shared/editor-format.js';
import { $, api, askConfirm, closeModal, openModal, setModalDismissHandler, setModalEscapeHandler, toast } from './core.js';

export const MODAL_ID = '#modal-remote-editor';
export const CONFLICT_ID = '#modal-re-conflict';

/// 语法校验的文本上限:再大就不实时校验了(整篇 parse 会卡住输入),只留高亮。
const MAX_CHECK_CHARS = 512 * 1024;

/// 编辑器会话状态:一次只开一个弹窗,状态挂在模块级(关闭即清空)。
export const ed = {
  sessionId: '',
  path: '',
  baseline: '',
  baselineEol: 'lf', // 加载时的换行风格:切 LF/CRLF 同样算未保存改动
  sha256: '',
  eol: 'lf',
  lang: 'plaintext',
  mode: 0,
  size: 0,
  mtime: 0,
  dirty: false,
  saving: false,
  loading: false,
  // offset = 当前命中的字符偏移(index 只给 x/N 计数用);seq = 加载代次,
  // 用来丢弃「关窗/换文件之后才回来」的迟到响应
  find: { query: '', hits: [], index: -1, offset: -1, anchor: 0, rev: 0 },
  diagnostics: [],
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

/// 光标行列:列从 1 起,与底部状态栏一致(文档恒为 \n 换行)。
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

/// Tab / Shift+Tab 的缩进语义(单测锁定的纯算法):多行选区整体缩进或反缩进,
/// 单光标插入两个空格。CM6 侧 Tab 键由 indentWithTab 走同一份语义(缩进单位 2 空格)。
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

/// 交给后端的 content:eol 已经是独立字段,内容保持 `\n` 原样。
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

/* ---------------- 编辑引擎(CodeMirror 6) ----------------
 * 引擎只对外提供四件事:读整篇文本 / 整篇替换 / 读写主选区 / 聚焦。
 * 有真 DOM(WebView)时这些方法落在 EditorView 上;Node 单测桩没有 Element,
 * 就落在 #remote-editor-input 的文本缓冲上 —— 业务流程(保存/冲突/查找/脏态)
 * 因此只有一条路径,不按环境分叉。 */

const canRender = (() => {
  try {
    return typeof Element !== 'undefined' && typeof document !== 'undefined' && document.body instanceof Element;
  } catch {
    return false;
  }
})();

const langSlot = new Compartment();
const editableSlot = new Compartment();
let state = null; // 无视图时是文档真相;有视图时跟随 view.state
let view = null;
let suppress = 0; // 换文件/重载时自己触发的 update 不要让脏态/校验再跑一遍

function languageExtension(lang) {
  switch (lang) {
    case 'yaml': return yamlLang();
    case 'json': return jsonLang();
    case 'javascript': return jsLang();
    case 'python': return pythonLang();
    case 'xml': return xmlLang();
    case 'html': return htmlLang();
    case 'css': return cssLang();
    case 'sql': return sqlLang();
    case 'markdown': return markdownLang();
    case 'shell': return StreamLanguage.define(shell);
    case 'nginx': return StreamLanguage.define(nginx);
    case 'ini': return StreamLanguage.define(properties);
    case 'toml': return StreamLanguage.define(toml);
    case 'dockerfile': return StreamLanguage.define(dockerFile);
    default: return [];
  }
}

/// 语法配色只引用主题 token(亮/暗由 token 自己翻转),所以这里写的是语义名不是色值。
/// 代码是「正文级」文字,亮色下 --net-rx/--net-tx 单独用只有 3.2~4.1:1(低于 AA 4.5),
/// 所以语义色一律往 --text 拉 26%:色相保留,两套主题的对比度都只升不降。
const syn = (token) => `color-mix(in srgb, var(--${token}) 74%, var(--text))`;

const nebulaHighlight = HighlightStyle.define([
  { tag: [tags.keyword, tags.controlKeyword, tags.moduleKeyword, tags.operatorKeyword, tags.modifier], color: syn('accent') },
  { tag: [tags.propertyName, tags.attributeName, tags.definition(tags.propertyName)], color: syn('net-tx-color') },
  { tag: [tags.string, tags.special(tags.string), tags.regexp, tags.inserted], color: syn('accent2') },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: syn('warn') },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.typeName, tags.className, tags.namespace], color: syn('net-rx-color') },
  { tag: [tags.tagName, tags.angleBracket, tags.processingInstruction], color: syn('net-rx-color') },
  { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment], color: 'var(--muted)', fontStyle: 'italic' },
  { tag: [tags.operator, tags.punctuation, tags.separator, tags.bracket], color: 'var(--muted)' },
  { tag: [tags.invalid], color: 'var(--danger)' },
  { tag: [tags.heading, tags.strong], color: 'var(--text)', fontWeight: '600' },
  { tag: [tags.link, tags.url], color: syn('accent'), textDecoration: 'underline' },
]);

const nebulaTheme = EditorView.theme({
  '&': { height: '100%', fontSize: 'var(--fs-sm)', color: 'var(--text)', backgroundColor: 'transparent' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'var(--font-mono)', lineHeight: '20px' },
  '.cm-content': { padding: '8px 0', caretColor: 'var(--accent)' },
  '.cm-line': { padding: '0 10px' },
  '.cm-gutters': { backgroundColor: 'transparent', color: 'var(--muted)', border: 'none', paddingLeft: '4px' },
  '.cm-lineNumbers .cm-gutterElement': { padding: '0 8px 0 4px', minWidth: '34px' },
  '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--text)' },
  '.cm-activeLine': { backgroundColor: 'color-mix(in srgb, var(--accent) 7%, transparent)' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection': { backgroundColor: 'var(--active-bg) !important' },
  '.cm-cursor, &.cm-focused .cm-cursor': { borderLeftColor: 'var(--accent)' },
  '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': { backgroundColor: 'var(--active-bg)', outline: 'none' },
  '.cm-selectionMatch': { backgroundColor: 'color-mix(in srgb, var(--warn) 26%, transparent)' },
  // 页内查找的全部命中(不区分大小写的字面量)与「当前命中」:普通命中淡黄底,
  // 当前命中加 accent 描边,避免只剩一处选区、其余命中看不见(旧版 textarea 的体验)
  '.cm-find-match': { backgroundColor: 'color-mix(in srgb, var(--warn) 20%, transparent)', borderRadius: '2px' },
  '.cm-find-match-current': { backgroundColor: 'color-mix(in srgb, var(--warn) 34%, transparent)', boxShadow: '0 0 0 1px var(--accent)', borderRadius: '2px' },
  '.cm-tooltip': { backgroundColor: 'var(--panel)', color: 'var(--text)', border: '1px solid var(--border)', borderRadius: 'var(--radius-xs)' },
  '.cm-tooltip-autocomplete ul li[aria-selected]': { backgroundColor: 'var(--active-bg)', color: 'var(--text)' },
  '.cm-panels': { backgroundColor: 'var(--panel)', color: 'var(--text)' },
  '.cm-lintRange-error': { textDecoration: 'underline wavy var(--danger)', textUnderlineOffset: '3px' },
});

/// 缩进参考线:每个缩进单位(2 空格)边界画一条竖线。只取可见区间,
/// 所以打开几万行的配置也不会为整篇建装饰。
///
/// 计算一行里各级参考线应落在哪个「字符偏移」(相对行首)。关键点:
///  - 只遍历**前导空白**,把「视觉列」映射回字符偏移,所以参考线绝不会
///    套到正文字符上(旧实现 `at = from + k - 1` 在 `\t\t\tdeep` 上会把
///    线画到首个正文字母 `d` 上);
///  - 首级也要画(旧实现从 `k = step` 起,2 空格缩进整行一条线都没有);
///  - 制表符按 tabSize(=2) 展开,边界 0/2/4… 恰好落在各制表符起点。
export function indentGuideColumns(text, step = 2) {
  const out = [];
  const at = []; // 视觉列 → 前导空白字符的偏移
  let visual = 0;
  let i = 0;
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) {
    at[visual] = i;
    visual += text[i] === '\t' ? step : 1;
    i += 1;
  }
  for (let k = 0; k < visual; k += step) {
    if (at[k] !== undefined) out.push(at[k]);
  }
  return out;
}

const guideMark = Decoration.mark({ class: 'cm-indent-guide' });

function buildGuides(v) {
  const items = [];
  const docLen = v.state.doc.length;
  for (const range of v.visibleRanges) {
    let pos = range.from;
    while (pos <= range.to && pos <= docLen) {
      const line = v.state.doc.lineAt(pos);
      for (const col of indentGuideColumns(line.text)) {
        const at = line.from + col;
        if (at >= line.to) break;
        items.push(guideMark.range(at, at + 1));
      }
      pos = line.to + 1;
    }
  }
  return Decoration.set(items, true);
}

const indentGuides = ViewPlugin.fromClass(
  class {
    constructor(v) { this.decorations = buildGuides(v); }
    update(u) {
      if (u.docChanged || u.viewportChanged) this.decorations = buildGuides(u.view);
    }
  },
  { decorations: (v) => v.decorations },
);

/// YAML 的语法树把所有标量都归成同一个 Literal 节点(没有 number/bool 之分),
/// 卡片要求「number 与 boolean 区分明显」,所以按字面量再分一次类:
/// 数字 → --warn,true/false/null/on/off → --net-rx。JSON 自带对应节点,不受影响。
const scalarNum = Decoration.mark({ class: 'cm-scalar-num' });
const scalarBool = Decoration.mark({ class: 'cm-scalar-bool' });
const NUM_RE = /^[-+]?(\d[\d_]*\.?[\d_]*|\.\d+)([eE][-+]?\d+)?$/;
const BOOL_RE = /^(true|false|null|yes|no|on|off|~)$/i;

function classifyScalars(v) {
  const items = [];
  const { state } = v;
  for (const range of v.visibleRanges) {
    syntaxTree(state).iterate({
      from: range.from,
      to: range.to,
      enter: (node) => {
        if (node.name !== 'Literal') return;
        const text = state.doc.sliceString(node.from, node.to).trim();
        if (!text) return;
        if (BOOL_RE.test(text)) items.push(scalarBool.range(node.from, node.to));
        else if (NUM_RE.test(text)) items.push(scalarNum.range(node.from, node.to));
      },
    });
  }
  return Decoration.set(items, true);
}

const scalarClasses = ViewPlugin.fromClass(
  class {
    constructor(v) { this.lang = ed.lang; this.decorations = this.build(v); }
    build(v) {
      // 只有 YAML 需要这层再分类;其余语言(含切回 plaintext)一律清空,
      // 否则手动切语言会留下上一门语言的标量高亮
      return ed.lang === 'yaml' ? classifyScalars(v) : Decoration.none;
    }
    update(u) {
      // 语言切换靠 reconfigure 事务触发,不带 docChanged/viewportChanged;
      // 必须比对 ed.lang,否则 plaintext→yaml 标量不着色、yaml→plaintext 残留
      if (u.docChanged || u.viewportChanged || ed.lang !== this.lang) {
        this.lang = ed.lang;
        this.decorations = this.build(u.view);
      }
    }
  },
  { decorations: (v) => v.decorations },
);

/// 页内查找的全部命中高亮:普通命中 .cm-find-match,当前命中 .cm-find-match-current。
/// 旧版 textarea 只在选区留住一处命中,其余命中看不见;这里用 CM6 装饰补齐。
/// 命中集合直接由 `findAll`(不区分大小写字面量)从当前文档现算,不依赖
/// ed.find.hits,避免「打字后 hits 已更新、装饰却用旧值」的时序问题。
const findMatchMark = Decoration.mark({ class: 'cm-find-match' });
const findCurrentMark = Decoration.mark({ class: 'cm-find-match-current' });

function buildFindDecorations(v) {
  const { query, offset } = ed.find;
  if (!query) return Decoration.none;
  const text = v.state.doc.toString();
  const len = v.state.doc.length;
  const items = [];
  for (const i of findAll(text, query)) {
    if (items.length >= 2000) break; // 极端长文档防止一次性塞爆装饰
    const to = Math.min(i + query.length, len);
    if (to <= i) continue;
    items.push((i === offset ? findCurrentMark : findMatchMark).range(i, to));
  }
  return Decoration.set(items, true);
}

const findHighlights = ViewPlugin.fromClass(
  class {
    constructor(v) { this.rev = ed.find.rev || 0; this.decorations = buildFindDecorations(v); }
    update(u) {
      const rev = ed.find.rev || 0;
      // 查找条里敲字只改 ed.find(不带 docChanged/viewportChanged),靠 rev 触发
      if (u.docChanged || u.viewportChanged || rev !== this.rev) {
        this.rev = rev;
        this.decorations = buildFindDecorations(u.view);
      }
    }
  },
  { decorations: (v) => v.decorations },
);

/// 改写查找态后必须 bump:自增 rev 并投一次空事务,触发 findHighlights 重建。
function bumpFind() {
  ed.find.rev = (ed.find.rev || 0) + 1;
  if (view) view.dispatch({});
}

function baseExtensions() {
  return [
    lineNumbers(),
    highlightActiveLineGutter(),
    highlightSpecialChars(),
    history(),
    drawSelection(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    indentOnInput(),
    indentUnit.of('  '),
    bracketMatching(),
    closeBrackets(),
    rectangularSelection(),
    crosshairCursor(),
    autocompletion({ activateOnTyping: true, icons: false, defaultKeymap: true, sources: [completeAnyWord] }),
    lintGutter(),
    indentGuides,
    scalarClasses,
    findHighlights,
    syntaxHighlighting(nebulaHighlight),
    nebulaTheme,
    EditorState.tabSize.of(2),
    langSlot.of(languageExtension(ed.lang)),
    editableSlot.of(EditorView.editable.of(false)),
    keymap.of([...closeBracketsKeymap, ...completionKeymap, ...defaultKeymap, ...historyKeymap, indentWithTab]),
    EditorView.contentAttributes.of({ 'aria-label': '远端文件内容', spellcheck: 'false', autocapitalize: 'off' }),
    EditorView.updateListener.of(onViewUpdate),
    EditorView.lineWrapping,
  ];
}

function buildState(doc) {
  return EditorState.create({ doc, extensions: baseExtensions() });
}

function onDocChanged() {
  syncDirty();
  renderCursor();
  // 正文编辑只刷新命中计数,绝不重设选区/抢焦点:否则每敲一个字光标都会被
  // 拉去选中下一个命中,下一个字符直接覆写原文(实地破坏编辑)
  refreshFindHits();
  validateSoon();
}

function onViewUpdate(update) {
  if (suppress) return;
  state = update.state;
  if (update.docChanged) onDocChanged();
  else if (update.selectionSet || update.focusChanged) renderCursor();
}

/* ---------------- 文本/选区门面 ---------------- */

const input = () => $('#remote-editor-input');

function docText() {
  if (state) return state.doc.toString();
  const el = input();
  return el ? String(el.value ?? '') : '';
}

function selectionMain() {
  if (state) {
    const r = state.selection.main;
    return { from: r.from, to: r.to, head: r.head };
  }
  const el = input();
  const head = Number(el?.selectionStart) || 0;
  return { from: head, to: Number(el?.selectionEnd) || head, head };
}

function setSelection(from, to = from, scroll = false) {
  // 防御性钳位:诊断区间来自解析器,即便上层已钳到 [0,len],这里再钳一次,
  // 保证 CM6 的 setSelection 永远不抛 `Selection points outside of document`
  const len = docText().length;
  const clamp = (n) => { const v = Number(n); return Number.isFinite(v) ? Math.max(0, Math.min(v, len)) : 0; };
  from = clamp(from);
  to = clamp(to);
  if (view) {
    view.dispatch({ selection: { anchor: from, head: to }, scrollIntoView: scroll });
    return;
  }
  if (state) {
    state = state.update({ selection: { anchor: from, head: to } }).state;
    return;
  }
  const el = input();
  if (!el) return;
  if (typeof el.setSelectionRange === 'function') el.setSelectionRange(from, to);
  el.selectionStart = from;
  el.selectionEnd = to;
}

/// 整篇替换:有视图时走一次事务(因此 Cmd/Ctrl+Z 能撤销格式化)。
function replaceAllText(next) {
  if (view) {
    const head = Math.min(selectionMain().head, next.length);
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: next }, selection: { anchor: head } });
    return;
  }
  if (state) {
    state = state.update({ changes: { from: 0, to: state.doc.length, insert: next } }).state;
    return;
  }
  const el = input();
  if (el) el.value = next;
}

/// 换文件:重建状态以清空撤销栈(否则 Cmd/Ctrl+Z 会退回到上一个文件的内容)。
function loadDocument(next) {
  if (canRender) {
    suppress++;
    try {
      state = buildState(next);
      if (view) view.setState(state);
    } finally {
      suppress--;
    }
    return;
  }
  const el = input();
  if (el) el.value = next;
}

function focusEditor() {
  if (view) {
    view.focus();
    return;
  }
  input()?.focus();
}

/// 只允许编辑由远端载入的文件:加载中/加载失败时内容区不可编辑。
/// (EditorView 没有 setEditable,可编辑性是 compartment 里的一条 facet)
function setEditable(on) {
  if (!view) return;
  view.dispatch({ effects: editableSlot.reconfigure(EditorView.editable.of(!!on)) });
}

function mountEditor(host) {
  state = buildState('');
  view = new EditorView({ state, parent: host });
  setEditable(false);
  // #remote-editor-input 这个 id 是 entry.js 取证钩子(__nbTest.remoteEditor)的入口,
  // 它读写 .value 并派发 input —— 这里把 .value 直接接到 CM6 文档,
  // 一个 id 一个真相,不再维护影子 textarea。
  Object.defineProperty(host, 'value', {
    configurable: true,
    get: () => docText(),
    set: (v) => {
      replaceAllText(String(v ?? ''));
      onDocChanged();
    },
  });
}

/* ---------------- DOM 渲染 ---------------- */

function setStatus(text, kind = '') {
  const el = $('#remote-editor-status');
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('is-error', kind === 'error');
  el.classList.toggle('is-success', kind === 'success');
}

function renderMeta() {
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

function renderCursor() {
  const pos = cursorAt(docText(), selectionMain().head);
  const out = $('#remote-editor-cursor');
  if (out) out.textContent = `行 ${pos.line},列 ${pos.col}`;
}

function renderFindHits() {
  const el = $('#remote-editor-find-hits');
  if (!el) return;
  const { query, hits, index } = ed.find;
  el.textContent = !query ? '' : !hits.length ? '无匹配' : `${index + 1}/${hits.length}`;
}

/// 语法校验结果:底栏徽标「语法正常 / 语法错误 · 第 X 行」,点它跳到首个错误。
function renderLint(note = '') {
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
  if (view) {
    view.dispatch(
      setDiagnostics(
        view.state,
        ed.diagnostics.map((d) => ({ from: d.from, to: d.to, severity: 'error', message: d.message })),
      ),
    );
  }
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
    if (view) view.dispatch({}); // 清掉查找高亮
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
    if (view) view.dispatch({}); // 清空查找高亮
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
  if (view) view.dispatch({ effects: langSlot.reconfigure(languageExtension(ed.lang)) });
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

/// 保存。conflict 由后端按原始字节 SHA256 判定;冲突时弹「强制覆盖/重新加载」。
export async function saveRemoteEditor({ force = false } = {}) {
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
    if (canRender) mountEditor(el);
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