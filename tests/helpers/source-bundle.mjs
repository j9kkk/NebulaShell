// 源码静态测试共用的读取助手。
//
// 背景:Batch 3 会把单文件 src/style.css 与 src/modules/ 拆成多文件/子目录,
// 静态契约测试不能再硬编码「只读 src/style.css」「只 readdir 一层」。
// 统一从这里读,拆文件时测试零改动。
//
//   readAllCss(entryPath)        递归展开 @import 链,按序拼接为一份 CSS 文本
//   expandCssImports(entryPath)  同上但不拼接,返回 [{ path, css }] 按展开顺序
//   readAllHtml(entryPath)       读取入口 HTML 文本
//   listFilesRecursive(dir, pred) 递归列出目录下满足条件的文件(绝对路径,字典序)
//
// entryPath / dir 既接受绝对路径字符串,也接受 file:// URL。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function toAbsPath(p) {
  return p instanceof URL ? fileURLToPath(p) : path.resolve(String(p));
}

/// 把注释替换成等量换行(保持后续行号/位置语义不变),字符串原样保留
function blankComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
}

// @import "a.css";  @import 'a.css';  @import url("a.css");  @import url(a.css) screen;
const IMPORT_RE = /@import\s+(?:url\(\s*(?:"([^"]+)"|'([^']+)'|([^)'"\s]+))\s*\)\s*|"([^"]+)"\s*|'([^']+)'\s*)([^;]*);/g;

function importSpecsOf(css) {
  const clean = blankComments(css);
  const specs = [];
  for (const m of clean.matchAll(IMPORT_RE)) {
    const spec = m[1] || m[2] || m[3] || m[4] || m[5];
    if (!spec) continue;
    // 远程/协议相对地址不参与本地展开
    if (/^(?:https?:|data:|\/\/)/i.test(spec)) continue;
    specs.push({ spec, media: (m[6] || '').trim() });
  }
  return specs;
}

/// 递归展开入口 CSS 的 @import 链。
/// 返回按「遇到即展开」顺序排列的源文件单元;循环 @import 直接抛错。
export function expandCssImports(entryPath, stack = []) {
  const abs = toAbsPath(entryPath);
  if (stack.includes(abs)) {
    const chain = [...stack, abs].map((p) => path.basename(p)).join(' -> ');
    throw new Error(`检测到循环 @import: ${chain}`);
  }
  if (!fs.existsSync(abs)) throw new Error(`@import 入口文件不存在: ${abs}`);
  const css = fs.readFileSync(abs, 'utf8');
  const nextStack = [...stack, abs];
  const units = [{ path: abs, css }];
  for (const { spec, media } of importSpecsOf(css)) {
    const child = path.resolve(path.dirname(abs), spec);
    const children = expandCssImports(child, nextStack);
    // 带媒体查询的 @import 仍展开内容(静态门禁/读取场景只看声明本身),
    // 但保留媒体信息便于未来需要时按条件判定。
    if (media) children[0].importMedia = media;
    units.push(...children);
  }
  return units;
}

/// 递归展开 @import 并把所有源文件按展开顺序拼接为一份 CSS。
/// 语义与浏览器一致:@import 声明处原位替换为被导入文件的展开内容(嵌套 @import 同样展开)。
export function readAllCss(entryPath) {
  return inlineCss(toAbsPath(entryPath), []);
}

function inlineCss(abs, stack) {
  if (stack.includes(abs)) {
    const chain = [...stack, abs].map((p) => path.basename(p)).join(' -> ');
    throw new Error(`检测到循环 @import: ${chain}`);
  }
  if (!fs.existsSync(abs)) throw new Error(`@import 入口文件不存在: ${abs}`);
  const css = fs.readFileSync(abs, 'utf8');
  const clean = blankComments(css);
  const nextStack = [...stack, abs];
  const parts = [];
  let last = 0;
  for (const m of clean.matchAll(IMPORT_RE)) {
    const spec = m[1] || m[2] || m[3] || m[4] || m[5];
    if (!spec || /^(?:https?:|data:|\/\/)/i.test(spec)) continue;
    const child = path.resolve(path.dirname(abs), spec);
    parts.push(css.slice(last, m.index));
    const inlined = inlineCss(child, nextStack);
    parts.push(inlined.endsWith('\n') ? inlined : `${inlined}\n`);
    last = m.index + m[0].length;
  }
  parts.push(css.slice(last));
  return parts.join('');
}

/// 读取入口 HTML(URL 或路径)。HTML 没有 @import 展开语义,直接读文本。
export function readAllHtml(entryPath) {
  return fs.readFileSync(toAbsPath(entryPath), 'utf8');
}

/// 递归列出目录下所有文件(绝对路径,按路径字典序)。
/// predicate 接收文件绝对路径;省略时列出全部文件。
export function listFilesRecursive(dir, predicate = () => true) {
  const rootDir = toAbsPath(dir);
  const out = [];
  const walk = (d) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && predicate(full)) out.push(full);
    }
  };
  walk(rootDir);
  out.sort();
  return out;
}
