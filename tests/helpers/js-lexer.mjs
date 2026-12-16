// 轻量 JS 词法切分:ident / punc / str / num / regex token(带行号),
// 模板字符串 ${ ... } 内的表达式也按普通 token 递归切出。
// 无第三方 parser 依赖;供 js-free-identifiers.mjs 做自由标识符/漏 import 扫描。
const REGEX_AFTER_KEYWORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw',
  'case', 'do', 'else', 'yield', 'await',
]);

const PUNCT = [
  '>>>=', '...', '===', '!==', '**=', '<<=', '>>=', '&&=', '||=', '??=', '>>>',
  '=>', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '++', '--',
  '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<', '>>', '**',
];

const ID_START = /[\p{ID_Start}_$]/u;
const ID_PART = /[\p{ID_Continue}$\u200c\u200d]/u;

function isRegexAllowed(prev) {
  if (!prev) return true;
  if (prev.type === 'num' || prev.type === 'str' || prev.type === 'regex') return false;
  if (prev.type === 'ident') return REGEX_AFTER_KEYWORDS.has(prev.value);
  return ![')', ']', '++', '--'].includes(prev.value);
}

export function tokenize(code) {
  const tokens = [];
  let i = 0;
  let line = 1;
  const n = code.length;

  const push = (type, value, ln, extra = null) => {
    const tok = { type, value, line: ln };
    if (extra) Object.assign(tok, extra);
    tokens.push(tok);
  };

  function collect(stopAtBrace) {
    let depth = 0;
    while (i < n) {
      const ch = code[i];
      if (ch === '\n') { line += 1; i += 1; continue; }
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v'
        || ch === '\u00a0' || ch === '\ufeff') { i += 1; continue; }
      // 注释
      if (ch === '/' && code[i + 1] === '/') {
        i += 2;
        while (i < n && code[i] !== '\n') i += 1;
        continue;
      }
      if (ch === '/' && code[i + 1] === '*') {
        i += 2;
        while (i < n && !(code[i] === '*' && code[i + 1] === '/')) {
          if (code[i] === '\n') line += 1;
          i += 1;
        }
        i += 2;
        continue;
      }
      // 字符串
      if (ch === "'" || ch === '"') {
        const ln = line;
        const quote = ch;
        i += 1;
        while (i < n) {
          const c = code[i];
          if (c === '\\') { i += 2; continue; }
          if (c === '\n') line += 1;
          i += 1;
          if (c === quote) break;
        }
        push('str', quote, ln);
        continue;
      }
      // 模板字符串:把 ${ ... } 里的表达式按普通 token 递归切出
      if (ch === '`') {
        const ln = line;
        i += 1;
        push('str', '`', ln);
        while (i < n) {
          const c = code[i];
          if (c === '\\') { i += 2; continue; }
          if (c === '\n') { line += 1; i += 1; continue; }
          if (c === '`') { i += 1; break; }
          if (c === '$' && code[i + 1] === '{') {
            i += 2;
            push('punc', '${', line);
            collect(true);
            if (code[i] === '}') {
              push('punc', '}', line, { tplClose: true });
              i += 1;
            }
            continue;
          }
          i += 1;
        }
        continue;
      }
      // 正则字面量 / 除号
      if (ch === '/' && isRegexAllowed(tokens[tokens.length - 1])) {
        const ln = line;
        i += 1;
        let inClass = false;
        while (i < n) {
          const c = code[i];
          if (c === '\\') { i += 2; continue; }
          if (c === '\n') break;
          if (c === '[') inClass = true;
          else if (c === ']') inClass = false;
          else if (c === '/' && !inClass) { i += 1; break; }
          i += 1;
        }
        while (i < n && /[a-z]/i.test(code[i])) i += 1;
        push('regex', '/re/', ln);
        continue;
      }
      // 标识符
      if (ID_START.test(ch)) {
        const ln = line;
        let j = i + 1;
        while (j < n && ID_PART.test(code[j])) j += 1;
        push('ident', code.slice(i, j), ln);
        i = j;
        continue;
      }
      // 私有字段 #name:当整体当成员名处理(mark 为 ident 且带 private 标记)
      if (ch === '#' && ID_START.test(code[i + 1] || '')) {
        const ln = line;
        let j = i + 2;
        while (j < n && ID_PART.test(code[j])) j += 1;
        push('ident', code.slice(i + 1, j), ln, { private: true });
        i = j;
        continue;
      }
      // 数字
      if (/[0-9]/.test(ch)) {
        const ln = line;
        let j = i + 1;
        while (j < n) {
          const c = code[j];
          if (/[0-9a-zA-Z_.]/.test(c)) {
            j += 1;
            if ((c === 'e' || c === 'E') && (code[j] === '+' || code[j] === '-')) j += 1;
          } else break;
        }
        push('num', code.slice(i, j), ln);
        i = j;
        continue;
      }
      // 模板表达式结束的 '}' 不参与块深度
      if (ch === '}' && stopAtBrace && depth === 0) return;
      if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
      // 标点
      let matched = null;
      for (const p of PUNCT) {
        if (code.startsWith(p, i)) { matched = p; break; }
      }
      if (matched === '?.' && /[0-9]/.test(code[i + 2] || '')) matched = '?';
      if (!matched) matched = ch;
      push('punc', matched, line);
      i += matched.length;
    }
  }

  collect(false);
  return tokens;
}
