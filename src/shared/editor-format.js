// 远程编辑器语言层:语言识别、JSON/YAML 实时语法校验与一键格式化。
//
// 这一层刻意不依赖 DOM、不依赖 CodeMirror —— 它只吃「语言 + 文本」吐「诊断 + 格式化结果」,
// 所以 Node 单测可以直接 import 跑真实用例(语法错误的行列、注释保留、拒绝破坏原文)。
// UI 侧(remote-editor.js)只负责把诊断画成波浪线、把格式化结果作为一次可撤销事务写回。
//
// 诊断对象契约:{ from, to, line, col, message }
//   from/to —— 相对整篇文本的字符偏移(CM6 的 Diagnostic 直接吃这两个字段)
//   line/col —— 从 1 起(底栏「语法错误(第 X 行)」与跳转用)
//   message  —— 中文前缀 + 解析器原话(原话里带着出错构造名,翻译会丢信息)

import { parseDocument } from 'yaml';

/// 语言表:UI 的语言下拉、格式化按钮的可用性、校验能力都从这里派生,不在组件里散写。
///   check  —— 实时诊断的实现(null = 该语言暂不做语法校验)
///   format —— 是否支持一键格式化
export const LANGUAGES = [
  { id: 'plaintext', label: '纯文本', check: null, format: false },
  { id: 'yaml', label: 'YAML', check: 'yaml', format: true },
  { id: 'json', label: 'JSON', check: 'json', format: true },
  { id: 'javascript', label: 'JavaScript', check: null, format: false },
  { id: 'shell', label: 'Shell', check: null, format: false },
  { id: 'nginx', label: 'Nginx', check: null, format: false },
  { id: 'ini', label: 'INI / .env', check: null, format: false },
  { id: 'toml', label: 'TOML', check: null, format: false },
  { id: 'dockerfile', label: 'Dockerfile', check: null, format: false },
  { id: 'python', label: 'Python', check: null, format: false },
  { id: 'xml', label: 'XML', check: null, format: false },
  { id: 'html', label: 'HTML', check: null, format: false },
  { id: 'css', label: 'CSS', check: null, format: false },
  { id: 'sql', label: 'SQL', check: null, format: false },
  { id: 'markdown', label: 'Markdown', check: null, format: false },
];

const BY_ID = new Map(LANGUAGES.map((l) => [l.id, l]));

export function languageMeta(lang) {
  return BY_ID.get(lang) || BY_ID.get('plaintext');
}

export function languageLabel(lang) {
  return languageMeta(lang).label;
}

/// 文件名 → 语言。只认「文件名/后缀」,不嗅探内容(猜错会让语法高亮和校验一起跑偏)。
/// 顺序即优先级:先认整名特例(Dockerfile、.bashrc、nginx.conf),再认后缀。
export function detectLanguage(filePath) {
  const name = String(filePath || '').split(/[\\/]/).pop().toLowerCase();
  if (!name) return 'plaintext';
  if (/^dockerfile([.-].*)?$/.test(name) || name.endsWith('.dockerfile')) return 'dockerfile';
  if (name === 'nginx.conf' || /^nginx([.-].*)?\.conf$/.test(name)) return 'nginx';
  if (name === '.bashrc' || name === '.bash_profile' || name === '.profile' || name === '.zshrc' || name === '.bash_aliases' || name === '.zprofile') return 'shell';
  if (name === 'makefile' || name === 'cmakelists.txt' || name === 'hosts') return 'plaintext';
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot) : '';
  switch (ext) {
    case '.yml':
    case '.yaml':
      return 'yaml';
    case '.json':
    case '.jsonc':
    case '.json5':
      return 'json';
    case '.sh':
    case '.bash':
    case '.zsh':
    case '.ksh':
      return 'shell';
    case '.conf':
    case '.nginx':
      return 'nginx';
    case '.ini':
    case '.cfg':
    case '.properties':
    case '.env':
      return 'ini';
    case '.toml':
      return 'toml';
    case '.js':
    case '.mjs':
    case '.cjs':
    case '.ts':
    case '.jsx':
    case '.tsx':
      return 'javascript';
    case '.py':
      return 'python';
    case '.xml':
    case '.svg':
      return 'xml';
    case '.html':
    case '.htm':
      return 'html';
    case '.css':
    case '.scss':
      return 'css';
    case '.sql':
      return 'sql';
    case '.md':
    case '.markdown':
      return 'markdown';
    default:
      break;
  }
  // .env / .env.production 这类「点开头、无后缀」的配置
  if (name.startsWith('.env')) return 'ini';
  return 'plaintext';
}

/* ---------------- 校验 ---------------- */

/// 「第 line 行第 col 列」→ 字符偏移(越过文本长度时钳到末尾)。
export function offsetOfLineCol(text, line, col) {
  const src = String(text);
  let from = 0;
  for (let n = 1; n < line; n++) {
    const nl = src.indexOf('\n', from);
    if (nl < 0) return src.length;
    from = nl + 1;
  }
  return Math.min(src.length, from + Math.max(0, col - 1));
}

/// 偏移 → 行列(均从 1 起),与 cursorAt 同口径。
export function lineColOfOffset(text, offset) {
  const src = String(text);
  const pos = Math.max(0, Math.min(offset, src.length));
  const upto = src.slice(0, pos);
  const nl = upto.lastIndexOf('\n');
  return { line: upto.split('\n').length, col: pos - nl };
}

function diag(text, from, to, message) {
  const total = String(text).length;
  const start = Math.max(0, Math.min(from, total));
  const end = Math.max(start, Math.min(Math.max(to, start + 1), total));
  const { line, col } = lineColOfOffset(text, start);
  return { from: start, to: end, line, col, message };
}

function cleanParserMessage(message, fallback) {
  const first = String(message || fallback || '').split('\n')[0];
  return first
    .replace(/\s*\(\d+:\d+\)\s*$/, '')
    .replace(/\s*at line \d+, column \d+:?\s*$/, '')
    .trim();
}

/// 严格 JSON 扫描器:只在 JSON.parse 已经失败后调用,用来给出**精确**出错偏移。
/// 为什么不用引擎报错里的位置:V8 的 modern 消息(`Unexpected token ']', ...`)经常
/// 不带 line/column,WebKit(WKWebView/macOS 构建)更是只给一句话 —— 依赖引擎文本
/// 就只能把错误糊到第 1 行,底栏的「第 X 行」和点击跳转全错。
/// 这里复刻 JSON 的语法(值/对象/数组/字符串/数字/字面量),在第一个不合语法处停下。
/// 返回 { pos, message } | null(语法合法,理论上不会走到)。
export function locateJsonError(text) {
  const src = String(text);
  const n = src.length;
  let i = 0;
  const at = (pos) => (pos >= n ? '文本意外结束' : `遇到 ${JSON.stringify(src.slice(pos, pos + 1))}`);
  const ws = () => {
    while (i < n && (src[i] === ' ' || src[i] === '\t' || src[i] === '\n' || src[i] === '\r')) i++;
  };

  /// 从当前位置吃掉一个字符串(含两头引号);失败时返回 false,位置停在坏字符上。
  function scanString() {
    i++; // 开引号
    while (i < n) {
      const ch = src[i];
      if (ch === '"') { i++; return true; }
      if (ch === '\\') {
        const esc = src[i + 1];
        if (esc === undefined) return false;
        if (esc === 'u') {
          if (!/^[0-9a-fA-F]{4}$/.test(src.slice(i + 2, i + 6))) return false;
          i += 6;
          continue;
        }
        if ('"\\/bfnrt'.includes(esc)) { i += 2; continue; }
        return false;
      }
      if (ch === '\n' || ch === '\r') return false; // JSON 字符串里不许裸换行
      i++;
    }
    return false;
  }

  function scanNumber() {
    const re = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
    re.lastIndex = i;
    const m = re.exec(src);
    if (!m) return false;
    i += m[0].length;
    return true;
  }

  function scanValue(depth) {
    if (depth > 200) return { pos: i, message: '嵌套层级过深' };
    ws();
    const ch = src[i];
    if (ch === '{') return scanObject(depth);
    if (ch === '[') return scanArray(depth);
    if (ch === '"') {
      const start = i;
      return scanString() ? null : { pos: start, message: '字符串没有正确闭合(缺少结尾引号或转义非法)' };
    }
    if (src.startsWith('true', i)) { i += 4; return null; }
    if (src.startsWith('false', i)) { i += 5; return null; }
    if (src.startsWith('null', i)) { i += 4; return null; }
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      const start = i;
      return scanNumber() ? null : { pos: start, message: '数字格式不合法' };
    }
    return { pos: i, message: `此处应为值(字符串/数字/对象/数组/true/false/null),${at(i)}` };
  }

  function scanObject(depth) {
    i++; // {
    ws();
    if (src[i] === '}') { i++; return null; }
    for (;;) {
      ws();
      if (src[i] !== '"') return { pos: i, message: `对象的键必须是字符串,${at(i)}` };
      const keyStart = i;
      if (!scanString()) return { pos: keyStart, message: '键的字符串没有正确闭合' };
      ws();
      if (src[i] !== ':') return { pos: i, message: `键后缺少冒号,${at(i)}` };
      i++;
      const bad = scanValue(depth + 1);
      if (bad) return bad;
      ws();
      if (src[i] === ',') {
        i++;
        ws();
        if (src[i] === '}') return { pos: i, message: '对象末尾多了一个逗号(JSON 不允许尾随逗号)' };
        continue;
      }
      if (src[i] === '}') { i++; return null; }
      return { pos: i, message: `成员之间缺少逗号或对象未闭合,${at(i)}` };
    }
  }

  function scanArray(depth) {
    i++; // [
    ws();
    if (src[i] === ']') { i++; return null; }
    for (;;) {
      const bad = scanValue(depth + 1);
      if (bad) return bad;
      ws();
      if (src[i] === ',') {
        i++;
        ws();
        if (src[i] === ']') return { pos: i, message: '数组末尾多了一个逗号(JSON 不允许尾随逗号)' };
        continue;
      }
      if (src[i] === ']') { i++; return null; }
      return { pos: i, message: `元素之间缺少逗号或数组未闭合,${at(i)}` };
    }
  }

  try {
    const bad = scanValue(0);
    if (bad) return bad;
    ws();
    if (i < n) return { pos: i, message: `值结束后还有多余内容,${at(i)}` };
    return null;
  } catch {
    return { pos: 0, message: 'JSON 结构无法解析' };
  }
}

/// V8 的 JSON 错误带 "(line 3 column 5)" 或 "at position 12";WebKit 只给一句话
/// (无位置)—— 那就落到第 1 行,至少不会谎报位置。
function jsonDiagnostic(text, err) {
  const raw = String((err && err.message) || err || 'JSON 语法错误');
  const located = locateJsonError(text);
  let from = -1;
  if (located) from = located.pos;
  else {
    const lineCol = /\(line (\d+) column (\d+)\)/.exec(raw);
    const pos = /(?:at |position |offset )(\d+)/.exec(raw);
    if (lineCol) from = offsetOfLineCol(text, Number(lineCol[1]), Number(lineCol[2]));
    else if (pos) from = Number(pos[1]);
  }
  if (!Number.isFinite(from) || from < 0) from = 0;
  const clean = raw
    .replace(/\s*\(line \d+ column \d+\)\s*$/, '')
    .replace(/\s*in JSON at position \d+\s*$/, '')
    .trim();
  // 自己的扫描器给中文定位(引擎无关);扫不出来才退回引擎原话
  const hint = located ? located.message : clean;
  // 一律经 diag() 钳位:未闭合 JSON(如 `{\n  "a": 1\n`)的出错点在 EOF,
  // 朴素 `from+1` 会越界成 len+1,CM6 的 setSelection 就此抛
  // `RangeError: Selection points outside of document`,底栏点跳崩溃。
  return diag(text, from, from + 1, `JSON 语法错误:${hint}`);
}

/// yaml v2 的 YAMLParseError:pos=[start,end](偏移),linePos=[{line,col},…](1 起)。
function yamlDiagnostic(text, err) {
  const start = Array.isArray(err.pos) ? Number(err.pos[0]) : 0;
  const end = Array.isArray(err.pos) ? Number(err.pos[1]) : start + 1;
  const linePos = Array.isArray(err.linePos) && err.linePos[0] ? err.linePos[0] : null;
  const from = linePos ? offsetOfLineCol(text, linePos.line, linePos.col) : start;
  // 同 JSON:未闭合 flow(如 `ports: [80`)的 err.pos[1] 会等于 len+1,
  // 直接透传就让底栏跳转越界崩溃。统一走 diag() 钳到 [0, len]。
  return diag(text, from, Number.isFinite(end) ? end : from + 1, `YAML 语法错误:${cleanParserMessage(err.message, 'YAML 语法错误')}`);
}

/// 实时诊断:返回诊断数组(空数组 = 语法正常;该语言不做校验时同样返回空数组)。
/// 只看语法,不做 schema 校验 —— 配置文件的值合法性是远端程序的事。
export function validateDocument(lang, text) {
  const src = typeof text === 'string' ? text : '';
  const kind = languageMeta(lang).check;
  if (!src.trim() || !kind) return [];
  if (kind === 'json') {
    try {
      JSON.parse(src);
      return [];
    } catch (e) {
      return [jsonDiagnostic(src, e)];
    }
  }
  if (kind === 'yaml') {
    const doc = parseDocument(src, { prettyErrors: false });
    return doc.errors.map((e) => yamlDiagnostic(src, e));
  }
  return [];
}

/* ---------------- 格式化 ---------------- */

function withTrailingNewline(out, original) {
  const body = String(out).replace(/\n+$/, '');
  if (!body) return '';
  return /\n$/.test(String(original)) ? `${body}\n` : body;
}

/// 一键格式化。语法错误时**绝不**返回残缺文本:调用方拿到 ok:false 就只报错不写回。
/// 返回 { ok:true, text } | { ok:false, error, line, col } | { ok:false, unsupported:true }
export function formatDocument(lang, text) {
  const src = typeof text === 'string' ? text : '';
  const meta = languageMeta(lang);
  if (!meta.format) return { ok: false, unsupported: true, error: `${meta.label}暂不支持一键格式化` };
  if (meta.check === 'json') {
    try {
      const value = JSON.parse(src);
      const out = withTrailingNewline(JSON.stringify(value, null, 2), src);
      // 已经是规范格式就别再产生一次内容相同的事务(否则 Shift+Alt+F 会把
      // 一次空改动塞进撤销栈,用户 Cmd/Ctrl+Z 需要多按一次才能回到真实改动)
      if (out === src) return { ok: true, text: out, unchanged: true };
      return { ok: true, text: out };
    } catch (e) {
      const d = jsonDiagnostic(src, e);
      return { ok: false, error: d.message, line: d.line, col: d.col, from: d.from };
    }
  }
  // YAML:走 AST 重新发射,注释/锚点/引号风格都由 yaml 的 AST 保留;
  // 缩进统一 2 空格,lineWidth 0 = 不折行(配置文件里折行会改语义观感)
  const doc = parseDocument(src);
  if (doc.errors.length) {
    const d = yamlDiagnostic(src, doc.errors[0]);
    return { ok: false, error: d.message, line: d.line, col: d.col, from: d.from };
  }
  const out = withTrailingNewline(doc.toString({ indent: 2, lineWidth: 0 }), src);
  if (out === src) return { ok: true, text: out, unchanged: true };
  return { ok: true, text: out };
}