// CodeMirror 6 引擎装配:语言映射、主题/高亮、查找/缩进装饰与文本/选区门面。
// 只依赖 state + shared 纯函数;业务流程通过 hooks 回调回上层。

import { EditorState, Compartment } from '@codemirror/state';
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

import { $ } from '../core.js';
import { ed } from './state.js';
import { findAll, indentGuideColumns } from '../../shared/remote-editor-text.js';

export const canRender = (() => {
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
let langSeq = 0; // 异步语言分包加载代次，防慢 chunk 晚到覆盖新切换的语言或新打开的文件
let hooks = { onDocChanged: () => {}, onCursorChange: () => {} };

/// 14 种远程编辑器语言按需动态导入，配合 esbuild `format: 'esm', splitting: true` 拆离首屏主包。
const LANGUAGE_LOADERS = {
  yaml: async () => (await import('@codemirror/lang-yaml')).yaml(),
  json: async () => (await import('@codemirror/lang-json')).json(),
  javascript: async () => (await import('@codemirror/lang-javascript')).javascript(),
  python: async () => (await import('@codemirror/lang-python')).python(),
  xml: async () => (await import('@codemirror/lang-xml')).xml(),
  html: async () => (await import('@codemirror/lang-html')).html(),
  css: async () => (await import('@codemirror/lang-css')).css(),
  sql: async () => (await import('@codemirror/lang-sql')).sql(),
  markdown: async () => (await import('@codemirror/lang-markdown')).markdown(),
  shell: async () => StreamLanguage.define((await import('@codemirror/legacy-modes/mode/shell')).shell),
  nginx: async () => StreamLanguage.define((await import('@codemirror/legacy-modes/mode/nginx')).nginx),
  ini: async () => StreamLanguage.define((await import('@codemirror/legacy-modes/mode/properties')).properties),
  toml: async () => StreamLanguage.define((await import('@codemirror/legacy-modes/mode/toml')).toml),
  dockerfile: async () => StreamLanguage.define((await import('@codemirror/legacy-modes/mode/dockerfile')).dockerFile),
};

const loadedLanguages = new Map();
const inflightLanguages = new Map();

function cachedLanguageExtension(lang) {
  return loadedLanguages.get(lang) || [];
}

/// 按语言名懒加载并缓存对应 CodeMirror 语言扩展；失败不缓存以允许后续重试。
export function loadLanguageExtension(lang) {
  if (!lang || !Object.prototype.hasOwnProperty.call(LANGUAGE_LOADERS, lang)) {
    return Promise.resolve([]);
  }
  if (loadedLanguages.has(lang)) {
    return Promise.resolve(loadedLanguages.get(lang));
  }
  if (inflightLanguages.has(lang)) {
    return inflightLanguages.get(lang);
  }
  const promise = Promise.resolve()
    .then(() => LANGUAGE_LOADERS[lang]())
    .then((ext) => {
      loadedLanguages.set(lang, ext);
      return ext;
    })
    .finally(() => {
      inflightLanguages.delete(lang);
    });
  inflightLanguages.set(lang, promise);
  return promise;
}

function applyLanguageExtension(ext) {
  if (view) {
    view.dispatch({ effects: langSlot.reconfigure(ext) });
  } else if (state) {
    state = state.update({ effects: langSlot.reconfigure(ext) }).state;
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
      // 语言切换或懒加载语言包完成靠 reconfigure 事务触发,不带 docChanged/viewportChanged;
      // 必须同时比对 ed.lang 与语法树引用,否则懒加载 YAML 后或切语言后标量高亮不会刷新
      if (u.docChanged || u.viewportChanged || ed.lang !== this.lang || syntaxTree(u.state) !== syntaxTree(u.startState)) {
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

/* ---------------- 文本/选区门面 ---------------- */

const input = () => $('#remote-editor-input');

export function docText() {
  if (state) return state.doc.toString();
  const el = input();
  return el ? String(el.value ?? '') : '';
}

export function selectionMain() {
  if (state) {
    const r = state.selection.main;
    return { from: r.from, to: r.to, head: r.head };
  }
  const el = input();
  const head = Number(el?.selectionStart) || 0;
  return { from: head, to: Number(el?.selectionEnd) || head, head };
}

export function setSelection(from, to = from, scroll = false) {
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
export function replaceAllText(next) {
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
export function loadDocument(next) {
  const seq = ++langSeq;
  if (canRender) {
    suppress++;
    try {
      state = buildState(next);
      if (view) view.setState(state);
    } finally {
      suppress--;
    }
    const targetLang = ed.lang;
    if (targetLang && Object.prototype.hasOwnProperty.call(LANGUAGE_LOADERS, targetLang) && !loadedLanguages.has(targetLang)) {
      loadLanguageExtension(targetLang)
        .then((ext) => {
          if (seq !== langSeq || ed.lang !== targetLang) return;
          applyLanguageExtension(ext);
        })
        .catch(() => {});
    }
    return;
  }
  const el = input();
  if (el) el.value = next;
}

export function focusEditor() {
  if (view) {
    view.focus();
    return;
  }
  input()?.focus();
}

/// 只允许编辑由远端载入的文件:加载中/加载失败时内容区不可编辑。
/// (EditorView 没有 setEditable,可编辑性是 compartment 里的一条 facet)
export function setEditable(on) {
  if (!view) return;
  view.dispatch({ effects: editableSlot.reconfigure(EditorView.editable.of(!!on)) });
}

export function setLanguage(lang) {
  const seq = ++langSeq;
  if (!lang || !Object.prototype.hasOwnProperty.call(LANGUAGE_LOADERS, lang)) {
    applyLanguageExtension([]);
    return Promise.resolve([]);
  }
  if (loadedLanguages.has(lang)) {
    const ext = loadedLanguages.get(lang);
    applyLanguageExtension(ext);
    return Promise.resolve(ext);
  }
  // 切换至未缓存语言时先清掉旧语言高亮，待新分包加载完成且代次未过期再应用
  applyLanguageExtension([]);
  return loadLanguageExtension(lang)
    .then((ext) => {
      if (seq !== langSeq) return null;
      applyLanguageExtension(ext);
      return ext;
    })
    .catch(() => null);
}

export function showDiagnostics(list) {
  if (!view) return;
  view.dispatch(setDiagnostics(
    view.state,
    (list || []).map((d) => ({ from: d.from, to: d.to, severity: 'error', message: d.message })),
  ));
}

/// 清空查找/命中装饰(触发空事务)。
export function refreshView() {
  if (view) view.dispatch({});
}

/// 改写查找态后必须 bump:自增 rev 并投一次空事务,触发 findHighlights 重建。
export function bumpFind() {
  ed.find.rev = (ed.find.rev || 0) + 1;
  if (view) view.dispatch({});
}

/// 基础扩展集合:行号/当前行/括号匹配/自动缩进/撤销栈/语法高亮/查找装饰/主题/键位。
/// 语言与可编辑性走 compartment,换语言/切只读只 reconfigure 那一条。
export function baseExtensions() {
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
    langSlot.of(cachedLanguageExtension(ed.lang)),
    editableSlot.of(EditorView.editable.of(false)),
    keymap.of([...closeBracketsKeymap, ...completionKeymap, ...defaultKeymap, ...historyKeymap, indentWithTab]),
    EditorView.contentAttributes.of({ 'aria-label': '远端文件内容', spellcheck: 'false', autocapitalize: 'off' }),
    EditorView.updateListener.of(onViewUpdate),
    EditorView.lineWrapping,
  ];
}

/// 新建编辑器状态(= 新文档 + 新撤销栈)。loadDocument / mountEditor 都走这里。
export function buildState(doc) {
  return EditorState.create({ doc, extensions: baseExtensions() });
}

function onViewUpdate(update) {
  if (suppress) return;
  state = update.state;
  if (update.docChanged) hooks.onDocChanged();
  else if (update.selectionSet || update.focusChanged) hooks.onCursorChange();
}

export function mountEditor(host, nextHooks = {}) {
  langSeq += 1;
  hooks = { onDocChanged: () => {}, onCursorChange: () => {}, ...nextHooks };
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
      hooks.onDocChanged();
    },
  });
}
