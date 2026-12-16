// 轻量 JS 作用域扫描:找出模块里「未在文件内声明」的自由标识符。
//
// 目的:拦截拆分/重构后漏写 import 的那类 Bug(如 hosts/sidebar.js 拆分后
// 调用 refreshHosts 却没 import,静态编译不报错、运行时才抛 ReferenceError)。
// 词法切分在 js-lexer.mjs;本文件只做声明/引用角色判定,覆盖本项目 ESM 源码写法:
// import/export、function/箭头函数/方法参数(含解构与默认值)、var/let/const(含解构)、
// catch 绑定、class 方法/字段、对象字面量键/方法名、成员访问 `a.b` / `a?.b`、标签。
// 结果交给调用方再套「合法浏览器全局白名单」判定。
import { tokenize } from './js-lexer.mjs';

const KEYWORDS = new Set([
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default',
  'delete', 'do', 'else', 'export', 'extends', 'finally', 'for', 'function', 'if',
  'import', 'in', 'instanceof', 'let', 'new', 'return', 'super', 'switch', 'this',
  'throw', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield',
  'async', 'await', 'of', 'static', 'get', 'set', 'from', 'as',
  'true', 'false', 'null', 'undefined', 'NaN', 'Infinity',
]);

const OBJECT_PREV_PUNC = new Set([
  '=', '(', '[', ',', ':', '?', '&&', '||', '??', '+=', '-=', '*=', '/=', '%=',
  '&&=', '||=', '??=', '...', '**', '==', '===', '!==', '!=', '<', '>', '<=', '>=',
  '+', '-', '*', '/', '%', '!', '~', '&', '|', '^', '<<', '>>', '>>>',
]);
const OBJECT_PREV_KW = new Set([
  'return', 'yield', 'await', 'default', 'case', 'throw', 'typeof', 'void', 'delete',
  'new', 'in', 'of', 'instanceof',
]);
// 可作为属性/方法名使用的上下文关键字(get() {} / set(v) {} / static() {}),其余保留字不行
const CONTEXTUAL = new Set(['async', 'await', 'of', 'static', 'get', 'set', 'from', 'as']);
const RESERVED = new Set([...KEYWORDS].filter((k) => !CONTEXTUAL.has(k)));

/**
 * 扫描模块源码中的自由标识符。
 * @returns {{ declared: Set<string>, refs: Array<{name: string, line: number}> }}
 *   refs 为「不是文件内声明、也不是成员属性/对象键/标签/关键字」的标识符引用,
 *   调用方再按合法全局白名单过滤。
 */
export function findFreeIdentifiers(code) {
  const T = tokenize(code);
  const declared = new Set();
  const skip = new Set();
  const classOpen = new Set();

  const isP = (k, v) => T[k]?.type === 'punc' && T[k].value === v;
  const isI = (k, v) => T[k]?.type === 'ident' && (v === undefined || T[k].value === v);
  const isAnyI = (k) => T[k]?.type === 'ident';
  const isPropName = (k) => isP(k - 1, '.') || isP(k - 1, '?.');

  function skipAll(from, to) {
    for (let k = from; k < to; k += 1) skip.add(k);
  }

  function findMatching(openIdx) {
    const open = T[openIdx].value;
    const close = open === '(' ? ')' : open === '[' ? ']' : '}';
    let depth = 0;
    for (let k = openIdx; k < T.length; k += 1) {
      if (T[k].type !== 'punc') continue;
      if (T[k].value === open) depth += 1;
      else if (T[k].value === close) {
        depth -= 1;
        if (depth === 0) return k;
      }
    }
    return T.length - 1;
  }

  // 跳过默认值/初始化表达式,停在深度 0 的分隔符;表达式内的 token 不标记(后续按引用处理)
  function skipExpr(start, stops, end = T.length) {
    let k = start;
    let depth = 0;
    while (k < end) {
      const t = T[k];
      if (t.type === 'punc') {
        if (depth === 0 && (stops.includes(t.value) || t.value === ';')) return k;
        if (t.value === '(' || t.value === '[' || t.value === '{') depth += 1;
        else if (t.value === ')' || t.value === ']' || t.value === '}') {
          if (depth === 0) return k;
          depth -= 1;
        }
      }
      k += 1;
    }
    return k;
  }

  function parseBinding(start, end = T.length) {
    let k = start;
    if (k >= end) return k;
    const t = T[k];
    if (t.type === 'ident') {
      declared.add(t.value);
      skip.add(k);
      return k + 1;
    }
    if (t.type === 'punc' && t.value === '...') {
      skip.add(k);
      return parseBinding(k + 1, end);
    }
    if (t.type === 'punc' && t.value === '{') {
      skip.add(k);
      k += 1;
      while (k < end && !isP(k, '}')) {
        if (isP(k, ',')) { skip.add(k); k += 1; continue; }
        if (isP(k, '...')) { skip.add(k); k += 1; k = parseBinding(k, end); continue; }
        if (isP(k, '[')) {
          // 计算键:内部表达式保留为引用
          const close = findMatching(k);
          k = close + 1;
          if (isP(k, ':')) { skip.add(k); k += 1; k = parseBinding(k, end); }
          continue;
        }
        const keyTok = T[k];
        if (keyTok && (keyTok.type === 'ident' || keyTok.type === 'str' || keyTok.type === 'num')) {
          const keyIdx = k;
          k += 1;
          if (isP(k, ':')) {
            skip.add(keyIdx);
            skip.add(k);
            k += 1;
            k = parseBinding(k, end);
          } else if (isP(k, '=')) {
            // 解构简写带默认值:{ a = 1 } → a 是绑定
            if (keyTok.type === 'ident') declared.add(keyTok.value);
            skip.add(keyIdx);
            skip.add(k);
            k += 1;
            k = skipExpr(k, [',', '}'], end);
          } else {
            // 解构简写:{ a } → a 是绑定(非引用)
            if (keyTok.type === 'ident') declared.add(keyTok.value);
            skip.add(keyIdx);
          }
        } else {
          k += 1;
        }
        if (k < end && isP(k, '=')) {
          skip.add(k);
          k += 1;
          k = skipExpr(k, [',', '}'], end);
        }
      }
      if (k < end && isP(k, '}')) { skip.add(k); k += 1; }
      return k;
    }
    if (t.type === 'punc' && t.value === '[') {
      skip.add(k);
      k += 1;
      while (k < end && !isP(k, ']')) {
        if (isP(k, ',')) { skip.add(k); k += 1; continue; }
        if (isP(k, '...')) { skip.add(k); k += 1; }
        k = parseBinding(k, end);
        if (k < end && isP(k, '=')) {
          skip.add(k);
          k += 1;
          k = skipExpr(k, [',', ']'], end);
        }
      }
      if (k < end && isP(k, ']')) { skip.add(k); k += 1; }
      return k;
    }
    return k + 1;
  }

  function parseParams(openIdx) {
    const close = findMatching(openIdx);
    skip.add(openIdx);
    skip.add(close);
    let k = openIdx + 1;
    while (k < close) {
      if (isP(k, ',')) { skip.add(k); k += 1; continue; }
      const next = parseBinding(k, close);
      if (next === k) { k += 1; continue; }
      k = next;
      if (k < close && isP(k, '=')) {
        skip.add(k);
        k += 1;
        k = skipExpr(k, [',', ')'], close);
      }
    }
    return close;
  }

  const isObjectLiteralStart = (idx) => {
    const prev = T[idx - 1];
    if (!prev) return false;
    if (prev.type === 'punc') return OBJECT_PREV_PUNC.has(prev.value);
    if (prev.type === 'ident') return OBJECT_PREV_KW.has(prev.value);
    return false;
  };

  const ctx = []; // 'block' | 'object' | 'class'

  function handleImport(start) {
    skip.add(start);
    let j = start + 1;
    let inBrace = false;
    while (j < T.length) {
      const t = T[j];
      if (isP(j, ';')) { skip.add(j); return j + 1; }
      if (isI(j, 'from')) {
        skip.add(j);
        j += 1;
        if (T[j]?.type === 'str') { skip.add(j); j += 1; }
        if (isP(j, ';')) { skip.add(j); j += 1; }
        return j;
      }
      if (!t) break;
      if (t.type === 'str') {
        skip.add(j);
        j += 1;
        if (!inBrace) {
          if (isP(j, ';')) { skip.add(j); j += 1; }
          return j;
        }
        continue;
      }
      if (isP(j, '{')) { skip.add(j); inBrace = true; j += 1; continue; }
      if (isP(j, '}')) { skip.add(j); inBrace = false; j += 1; continue; }
      if (isP(j, ',') || isP(j, '*')) { skip.add(j); j += 1; continue; }
      if (isI(j, 'as')) {
        skip.add(j);
        j += 1;
        if (isAnyI(j)) { declared.add(T[j].value); skip.add(j); j += 1; }
        continue;
      }
      if (t.type === 'ident') {
        if (isI(j + 1, 'as')) { skip.add(j); j += 1; continue; }
        declared.add(t.value);
        skip.add(j);
        j += 1;
        continue;
      }
      j += 1;
    }
    return j;
  }

  function handleExport(start) {
    skip.add(start);
    let j = start + 1;
    if (isP(j, '{') || isP(j, '*')) {
      // export { a, b as c } [from 'x'] / export * [as ns] from 'x'
      let k = j;
      let endClause = j;
      if (isP(j, '{')) endClause = findMatching(j);
      else {
        endClause = j;
        while (endClause < T.length && !isI(endClause, 'from') && !isP(endClause, ';')) endClause += 1;
      }
      const fromIdx = endClause + (isP(j, '{') ? 1 : 0);
      const hasFrom = isI(fromIdx, 'from');
      if (hasFrom) {
        skipAll(j, fromIdx);
        skip.add(fromIdx);
        let e = fromIdx + 1;
        if (T[e]?.type === 'str') { skip.add(e); e += 1; }
        if (isP(e, ';')) { skip.add(e); e += 1; }
        return e;
      }
      if (isP(j, '{')) {
        // 本地具名导出:第一列名是引用,`as` 后面的导出名跳过
        for (let m = j; m <= endClause; m += 1) {
          const t = T[m];
          if (!t) continue;
          if (t.type === 'punc') { skip.add(m); continue; }
          if (isI(m, 'as')) { skip.add(m); if (isAnyI(m + 1)) skip.add(m + 1); continue; }
          if (T[m].type === 'ident' && isAnyI(m - 1) && isI(m - 1, 'as')) { skip.add(m); continue; }
        }
        return endClause + 1;
      }
      return endClause;
    }
    return j; // export default / export function / export const 等由后续 token 处理
  }

  const initFrames = []; // var/let/const 初始化表达式帧:{ baseNest }
  let nest = 0; // ( [ { ${ 的嵌套深度
  let i = 0;
  while (i < T.length) {
    const t = T[i];
    const frame = initFrames.length ? initFrames[initFrames.length - 1] : null;

    // 声明初始化表达式内的顶层 ',' / ';' / ')' / of|in 结束当前初始化器
    if (frame && nest === frame.baseNest) {
      if (isP(i, ',')) {
        skip.add(i);
        initFrames.pop();
        i = parseBinding(i + 1);
        if (isP(i, '=')) {
          skip.add(i);
          i += 1;
          initFrames.push({ baseNest: nest });
        }
        continue;
      }
      if (isP(i, ';') || isP(i, ')')) {
        initFrames.pop();
      } else if (t.type === 'ident' && (t.value === 'of' || t.value === 'in')) {
        initFrames.pop();
      }
    }

    if (t.type === 'ident' && t.value === 'import' && !isPropName(i) && !isP(i + 1, '(') && !isP(i + 1, '.')) {
      i = handleImport(i);
      continue;
    }
    if (t.type === 'ident' && t.value === 'export' && !isPropName(i)) {
      i = handleExport(i);
      continue;
    }

    if (t.type === 'ident' && t.value === 'function' && !isPropName(i)) {
      skip.add(i);
      i += 1;
      if (isP(i, '*')) { skip.add(i); i += 1; }
      if (isAnyI(i)) { declared.add(T[i].value); skip.add(i); i += 1; }
      if (isP(i, '(')) {
        const close = parseParams(i);
        i = close + 1;
      }
      continue;
    }

    if (t.type === 'ident' && t.value === 'class' && !isPropName(i) && !isP(i + 1, ':')) {
      skip.add(i);
      let j = i + 1;
      if (isAnyI(j) && !isI(j, 'extends')) {
        declared.add(T[j].value);
        skip.add(j);
        j += 1;
      }
      // 预扫到 class body 的 '{'
      let d = 0;
      while (j < T.length) {
        if (isP(j, '(') || isP(j, '[')) d += 1;
        else if (isP(j, ')') || isP(j, ']')) d -= 1;
        else if (d === 0 && isP(j, '{')) { classOpen.add(j); break; }
        j += 1;
      }
      i += 1;
      continue;
    }

    if (t.type === 'ident' && t.value === 'catch' && !isPropName(i)) {
      skip.add(i);
      i += 1;
      if (isP(i, '(')) {
        skip.add(i);
        let k = i + 1;
        k = parseBinding(k);
        if (isP(k, ')')) { skip.add(k); k += 1; }
        i = k;
      }
      continue;
    }

    if (t.type === 'ident' && (t.value === 'var' || t.value === 'let' || t.value === 'const') && !isPropName(i)) {
      skip.add(i);
      i += 1;
      while (i < T.length) {
        i = parseBinding(i);
        if (isP(i, '=')) {
          skip.add(i);
          i += 1;
          // 初始化表达式交给主循环继续扫描(内部可能有箭头/嵌套函数),仅登记帧
          initFrames.push({ baseNest: nest });
          break;
        }
        if (isP(i, ',')) { skip.add(i); i += 1; continue; }
        break;
      }
      continue;
    }

    // 对象字面量成员:键 / 方法名 / getter / shorthand
    if (ctx[ctx.length - 1] === 'object' && (isP(i - 1, '{') || isP(i - 1, ','))) {
      if (isI(i) && isP(i + 1, ':')) {
        skip.add(i);
        i += 1;
        continue;
      }
      if ((isI(i, 'get') || isI(i, 'set') || isI(i, 'async'))
        && (isAnyI(i + 1) || T[i + 1]?.type === 'str' || isP(i + 1, '['))
        && isP(i + 2, '(')) {
        skip.add(i);
        skip.add(i + 1);
        const close = parseParams(i + 2);
        i = close + 1;
        continue;
      }
      if (isP(i, '*') && isAnyI(i + 1) && isP(i + 2, '(')) {
        skip.add(i);
        skip.add(i + 1);
        const close = parseParams(i + 2);
        i = close + 1;
        continue;
      }
      if (isI(i) && !RESERVED.has(t.value) && isP(i + 1, '(')) {
        // 方法简写(与语句块里的函数调用区分:这里确定在对象字面量成员起始位)
        skip.add(i);
        const close = parseParams(i + 1);
        i = close + 1;
        continue;
      }
    }

    // class 体成员:方法名 / 字段名
    if (ctx[ctx.length - 1] === 'class'
      && (isP(i - 1, '{') || isP(i - 1, ';') || isP(i - 1, '}')
        || isI(i - 1, 'static') || isI(i - 1, 'async') || isI(i - 1, 'get') || isI(i - 1, 'set')
        || isP(i - 1, '*'))) {
      if ((isI(i, 'static') || isI(i, 'async') || isI(i, 'get') || isI(i, 'set'))
        && (isAnyI(i + 1) || isP(i + 1, '*'))) {
        skip.add(i);
        i += 1;
        continue;
      }
      if (isP(i, '*') && isAnyI(i + 1)) { skip.add(i); i += 1; continue; }
      if (isI(i) && !RESERVED.has(t.value)) {
        if (isP(i + 1, '(')) {
          skip.add(i);
          const close = parseParams(i + 1);
          i = close + 1;
          continue;
        }
        if (isP(i + 1, '=') || isP(i + 1, ';') || (T[i + 1] && T[i + 1].line > t.line)) {
          skip.add(i);
          i += 1;
          continue;
        }
      }
    }

    // 箭头函数:单参数 x => / 参数表 (...) =>
    if (isP(i, '(')) {
      const close = findMatching(i);
      if (isP(close + 1, '=>')) {
        parseParams(i);
        skip.add(close + 1);
        i = close + 2;
        continue;
      }
    }
    if (isI(i) && !KEYWORDS.has(t.value) && isP(i + 1, '=>')) {
      declared.add(t.value);
      skip.add(i);
      skip.add(i + 1);
      i += 2;
      continue;
    }

    // 块/对象/类上下文压栈
    if (isP(i, '${')) {
      nest += 1;
      i += 1;
      continue;
    }
    if (isP(i, '{')) {
      if (classOpen.has(i)) ctx.push('class');
      else if (isObjectLiteralStart(i)) ctx.push('object');
      else ctx.push('block');
      nest += 1;
      i += 1;
      continue;
    }
    if (isP(i, '}')) {
      if (!t.tplClose) ctx.pop();
      nest -= 1;
      i += 1;
      continue;
    }
    if (isP(i, '(') || isP(i, '[')) nest += 1;
    else if (isP(i, ')') || isP(i, ']')) nest -= 1;

    i += 1;
  }

  // Phase B:未标记的标识符 = 引用(排除关键字、声明、成员属性、对象键、标签)
  const refs = [];
  const labels = new Set();
  for (let k = 0; k < T.length; k += 1) {
    const t = T[k];
    if (t.type !== 'ident' || skip.has(k) || t.private) continue;
    const name = t.value;
    if (KEYWORDS.has(name)) continue;
    if (declared.has(name)) continue;
    if (isP(k - 1, '.') || isP(k - 1, '?.')) continue; // 成员属性
    // 对象/解构键:标识符后紧跟 ':' 且前一个是 '{' 或 ','
    if (isP(k + 1, ':') && (isP(k - 1, '{') || isP(k - 1, ','))) continue;
    // 语句标签:`label:` 后紧跟语句
    if (isP(k + 1, ':')) {
      const prev = T[k - 1];
      const atStmtStart = !prev || isP(k - 1, ';') || isP(k - 1, '{') || isP(k - 1, '}');
      if (atStmtStart && !isP(k - 1, '{') && !isP(k - 1, ',')) {
        labels.add(name);
        continue;
      }
    }
    refs.push({ name, line: t.line });
  }
  // break/continue 的标签名等同局部声明
  for (let k = 0; k < T.length; k += 1) {
    if (isI(k, 'break') || isI(k, 'continue')) {
      const next = T[k + 1];
      if (next?.type === 'ident' && labels.has(next.value)) skip.add(k + 1);
    }
  }
  return { declared, refs: refs.filter((r) => !labels.has(r.name)) };
}
