// CSS 契约检查(零依赖):把「UI 布局契约」里能静态判定的规则落成可执行检查。
// 用法:
//   node scripts/lint-css-contract.mjs              报告(warn 不阻断)
//   node scripts/lint-css-contract.mjs --strict     有 warn 即失败(供将来接门禁)
//   node scripts/lint-css-contract.mjs --quiet      只打印汇总
//
// 命名依据 docs/ui-layout-contract.md 的 R1/R1b/R4/R5。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandCssImports } from '../tests/helpers/source-bundle.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const files = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const strict = process.argv.includes('--strict');
const quiet = process.argv.includes('--quiet');
// 检查面:只扫手写样式,产物(dist/)与依赖不参与。
// 入口会按 @import 链递归展开(兼容当前单文件 src/style.css 与未来 src/styles/*.css)。
const targets = files.length ? files : ['src/style.css'];

// 平台覆盖层识别:文件名(platform*.css)或注释锚点「平台覆盖层」
const PLATFORM_FILE = /^platform[^/]*\.css$/i;
const PLATFORM_ANCHOR = '平台覆盖层';

/* ---------------- 极简 CSS 扫描器 ---------------- */

/// 去掉注释与字符串内容,但保留换行(否则行号会整体漂移)
function blank(text) {
  let out = '';
  const keepNewlines = (chunk) => chunk.replace(/[^\n]/g, ' ');
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '/' && text[i + 1] === '*') {
      let j = text.indexOf('*/', i + 2);
      if (j < 0) j = text.length;
      out += keepNewlines(text.slice(i, j + 2));
      i = j + 1;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < text.length && text[j] !== c) j += text[j] === '\\' ? 2 : 1;
      out += c + keepNewlines(text.slice(i + 1, j)) + (text[j] === c ? c : '');
      i = j;
    } else {
      out += c;
    }
  }
  return out;
}

/// 扫描出所有「声明」及其所在的规则链(用于判断 :root / @media / 平台作用域)
function scan(css) {
  const clean = blank(css);
  const lineOf = (idx) => clean.slice(0, idx).split('\n').length;
  const decls = [];
  const stack = []; // { selector | atrule }
  let buf = '';
  let bufStart = 0;
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i];
    if (c === '{') {
      const head = buf.trim();
      stack.push({ head, start: bufStart, isAt: head.startsWith('@') });
      buf = ''; bufStart = i + 1;
    } else if (c === '}') {
      flushDecls(buf, bufStart, stack, decls, lineOf);
      buf = ''; bufStart = i + 1;
      stack.pop();
    } else if (c === ';') {
      flushDecls(buf + ';', bufStart, stack, decls, lineOf);
      buf = ''; bufStart = i + 1;
    } else {
      buf += c;
    }
  }
  return decls;
}

function flushDecls(chunk, start, stack, out, lineOf) {
  const text = chunk.trim();
  if (!text || text.startsWith('@')) return;
  const selectorFrames = stack.filter((f) => !f.isAt);
  if (!selectorFrames.length) return; // 顶层垃圾
  const selector = selectorFrames.map((f) => f.head.trim()).join(' ');
  const atrules = stack.filter((f) => f.isAt).map((f) => f.head.trim());
  // 一个块里可能有多条声明,按位置逐条定位
  let cursor = start;
  for (const part of text.split(';')) {
    const raw = part.trim();
    cursor = start + (chunk.indexOf(part, Math.max(0, cursor - start)) | 0);
    if (!raw || !raw.includes(':')) continue;
    const idx = raw.indexOf(':');
    const prop = raw.slice(0, idx).trim();
    const value = raw.slice(idx + 1).trim();
    if (!prop) continue;
    // scopeStart = 这条声明所在作用域的最上行(最外层 @media / 规则块)，allow 注释从这里往下找
    const starts = stack.map((f) => lineOf(f.start));
    out.push({ prop, value, selector, atrules, line: lineOf(start), frame: stack.length,
      scopeStartLine: Math.min(...starts) });
  }
}

/* ---------------- 规则 ---------------- */

const COLOR_LITERAL = /(#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(|\b(?:red|blue|green|white|black|gray|grey|yellow|orange|purple)\b)/;
const PLATFORM_SCOPE = /platform-(?:darwin|nonmacos)/;
const COLOR_PROPS = new Set(['color', 'background', 'background-color', 'border', 'border-top',
  'border-bottom', 'border-left', 'border-right', 'border-color', 'border-top-color',
  'border-bottom-color', 'border-left-color', 'border-right-color', 'outline', 'outline-color',
  'fill', 'stroke', 'box-shadow', 'text-shadow', 'caret-color', 'text-decoration-color']);
const SIZING_PROPS = new Set(['width', 'height', 'padding', 'padding-top', 'padding-bottom', 'padding-left',
  'padding-right', 'padding-inline', 'padding-block', 'margin', 'margin-top', 'margin-bottom',
  'margin-left', 'margin-right', 'gap', 'row-gap', 'column-gap', 'border-radius']);
const MOTION_PROPS = new Set(['transition', 'transition-duration', 'transition-timing-function',
  'animation', 'animation-duration', 'animation-timing-function']);
const MOTION_DUR_LITERAL = /(?<![\w.-])(?:0?\.[0-9]+|[1-9][0-9]*(?:\.[0-9]+)?)(?:ms|s)\b/;
const MOTION_EASE_LITERAL = /\b(?:ease-in-out|ease-in|ease-out|ease)\b|\bcubic-bezier\s*\(/;
const VAR_OK = /^var\(--/;
// JS 运行时写到元素 style 上的自定义属性(--i/--n 列表序号、--x/--y 拖拽位移等),
// 样式表里查不到定义是正常的,不参与 token-undefined。
const JS_INLINE_VARS = new Set(['--x', '--y', '--s', '--delay', '--i', '--n']);
// 本文件里定义过的自定义属性(scan 后填充),供 token-undefined 判定
let definedVars = new Set();

const rules = [
  {
    // R4:颜色必须来自 token(自定义属性定义处豁免)
    id: 'token-color',
    level: 'warn',
    check: ({ prop, value }) => {
      if (!COLOR_PROPS.has(prop)) return null;
      if (VAR_OK.test(value) || /^(transparent|inherit|currentColor|none|unset|initial)$/i.test(value)) return null;
      if (/^var\(/.test(value)) return null;
      // 剥掉无回落的 var(--name)，避免变量名含颜色词(如 --gray/--red)误报；有回落的 var(--x, #fff) 仍会被拦
      const stripped = value.replace(/var\(\s*--[\w-]+\s*\)/g, '');
      const m = COLOR_LITERAL.exec(stripped);
      return m ? `颜色字面量 ${m[1]} —— 改用 var(--…)` : null;
    },
  },
  {
    // R6:字号必须来自 --fs-* 八档(半像素档一律不许回潮)
    id: 'token-font',
    level: 'warn',
    check: ({ prop, value }) => {
      if (prop === 'font-size') {
        if (/^var\(--fs-/.test(value)) return null;
        if (/^(inherit|initial|unset|smaller|larger|medium)$/.test(value)) return null;
        return `字号字面量 ${value} —— 改用 var(--fs-*)`;
      }
      // font 简写里也藏着字号:`600 11px/1 var(--font-mono)`
      if (prop === 'font') {
        const m = /(?:^|\s)(\d+(?:\.\d+)?px)(?:\/|\s|$)/.exec(value);
        if (!m) return null;
        return `font 简写里的字号 ${m[1]} —— 拆成 font-family/weight/size 或改用 var(--fs-*)`;
      }
      return null;
    },
  },
  {
    // R4 前置:引用了不存在的 token 且没写回落 → 整条声明在浏览器里作废(静默失效)
    id: 'token-undefined',
    level: 'warn',
    check: ({ value }) => {
      const missing = [];
      for (const m of value.matchAll(/var\(\s*(--[a-z0-9-]+)\s*([,)])/gi)) {
        const name = m[1];
        if (m[2] === ',') continue;            // 有回落值,安全
        if (definedVars.has(name)) continue;
        if (JS_INLINE_VARS.has(name)) continue;
        missing.push(name);
      }
      if (!missing.length) return null;
      return `引用未定义的 token ${[...new Set(missing)].join(', ')} —— 没写回落时整条声明会失效`;
    },
  },
  {
    // R4:圆角必须来自 token(0/50%/inherit 例外,胶囊也是 token)
    id: 'token-radius',
    level: 'warn',
    check: ({ prop, value }) => {
      if (prop !== 'border-radius') return null;
      let v = value;
      // calc() 允许同心圆角写法:calc(var(--radius-sm) - 3px)(外层 token 减内边距)
      for (const c of v.match(/calc\(.*\)/g) || []) {
        if (!/var\(--radius/.test(c)) return `圆角 calc 里没引用 token:${c} —— 同心圆角必须是 token 减内边距`;
      }
      v = v.replace(/calc\(.*\)/g, 'var(--radius-calc)');
      // 简写逐角判定:`0 8px 8px 0` 这类只要每一角是 token / 0 / 50% 就合规
      const parts = v.trim().split(/\s+/);
      const ok = parts.every((p) => /^var\(--radius|^(0|50%|inherit|none|unset)$/.test(p));
      if (ok) return null;
      return `圆角裸值 ${value} —— 改用 var(--radius-*)`;
    },
  },
  {
    // D0:动效时长与缓动必须走 token(--dur-1/2/3/4、--ease-out-expo/in-out/spring)
    // 例外:1) prefers-reduced-motion 复位块;2) infinite 循环状态动画(服务状态,不服务切换);3) none / 0s / linear / step-*
    id: 'token-motion',
    level: 'warn',
    check: ({ prop, value, atrules }) => {
      if (!MOTION_PROPS.has(prop)) return null;
      if (atrules.some((a) => /prefers-reduced-motion/.test(a))) return null;
      const v = value.trim();
      if (/^(none|inherit|initial|unset|0m?s)$/i.test(v)) return null;
      if (prop.startsWith('animation') && /\binfinite\b/.test(v)) return null;
      const stripped = v.replace(/var\(\s*--[\w-]+\s*\)/g, '');
      const dur = MOTION_DUR_LITERAL.exec(stripped);
      if (dur) return `动效时长字面量 ${dur[0]} —— 改用 var(--dur-1/2/3/4)`;
      const ease = MOTION_EASE_LITERAL.exec(stripped);
      if (ease) return `缓动曲线字面量 ${ease[0]} —— 改用 var(--ease-out-expo / --ease-in-out / --ease-spring)`;
      return null;
    },
  },
  {
    // M2:全站 z-index 必须走 :root 的 --z-* 单调阶梯(仅允许 0/auto/inherit/unset/initial 或 var(--z-*))
    id: 'token-z-index',
    level: 'warn',
    check: ({ prop, value }) => {
      if (prop !== 'z-index') return null;
      const v = value.trim();
      if (/^(?:0|auto|inherit|initial|unset)$/.test(v)) return null;
      if (/^var\(--z-[a-z0-9-]+\)$/.test(v)) return null;
      return `裸数字 z-index: ${value} —— 改用 :root 的 var(--z-*) 阶梯`;
    },
  },
  {
    // M2:backdrop-filter 仅允许用于命令面板(.palette-modal)遮罩背板，禁止在常驻面板/终端/悬浮卡使用
    id: 'no-rogue-backdrop',
    level: 'warn',
    check: ({ prop, value, selector }) => {
      if (prop !== 'backdrop-filter' && prop !== '-webkit-backdrop-filter') return null;
      if (/^(?:none|inherit|initial|unset)$/.test(value.trim())) return null;
      if (/\.palette-modal\b/.test(selector)) return null;
      return `${selector} 违规使用 ${prop}: ${value} —— 全站仅允许 .palette-modal 使用 backdrop-filter`;
    },
  },
  {
    // R5:平台特值只允许出现在 platform-* 作用域
    id: 'platform-scope',
    level: 'warn',
    check: ({ prop, value, selector, atrules }) => {
      const inPlatform = PLATFORM_SCOPE.test(selector) || atrules.some((a) => PLATFORM_SCOPE.test(a));
      if (inPlatform) return null;
      if (/\b(999px|9999px)\b/.test(value)) return `${prop}: ${value} 是胶囊尺寸,应走平台 token 覆盖层`;
      return null;
    },
  },
  {
    // R5:@media 里不写尺寸(尺寸差异归 platform-* 覆盖层)
    id: 'media-sizing',
    level: 'warn',
    check: ({ prop, atrules, selector }) => {
      // 只有"尺寸查询"才算:prefers-reduced-motion / hover / pointer 这类不是布局断点
      const sizeQuery = atrules.some((a) => a.startsWith('@media') && /(min|max)-(width|height)/.test(a));
      if (!sizeQuery) return null;
      if (PLATFORM_SCOPE.test(selector)) return null;
      if (!SIZING_PROPS.has(prop)) return null;
      return `@media 内声明 ${prop} —— 尺寸差异请移到 platform-* 覆盖层`;
    },
  },
  {
    // R5:平台选择器必须集中在文件末尾的「平台覆盖层」段落(R5 的守门规则)
    // 多文件拆分后:名为 platform*.css 的文件整份视为平台覆盖层,或由「平台覆盖层」注释锚点划界
    id: 'platform-section',
    level: 'warn',
    check: ({ selector, atrules, prop, sectionLine, line, platformFile }) => {
      if (prop.startsWith('--')) return null;
      const hit = PLATFORM_SCOPE.test(selector) || atrules.some((a) => PLATFORM_SCOPE.test(a));
      if (!hit) return null;
      if (platformFile) return null;
      if (!Number.isFinite(sectionLine)) return '未找到「平台覆盖层」段落标记 —— 平台差异必须集中归档';
      if (line >= sectionLine) return null;
      return `平台选择器出现在「平台覆盖层」段落之外(第 ${line} 行 < ${sectionLine} 行)`;
    },
  },
  {
    // R1:td/th/li 上画线需确认「数据槽位只放数据行」;颜色必须走 token(支持 1px solid var(--…))或 none/0
    id: 'row-decoration',
    level: 'info',
    check: ({ prop, value, selector }) => {
      if (!/^(border|border-top|border-bottom|border-left|border-right)$/.test(prop)) return null;
      if (!/\b(td|th|li)\b/.test(selector)) return null;
      const v = value.trim();
      if (/^(none|0)$|^var\(--/.test(v)) return null;
      if (/var\(--/.test(v) && !COLOR_LITERAL.test(v.replace(/var\(\s*--[\w-]+\s*\)/g, ''))) return null;
      return `${selector} 上的 ${prop} 为字面量;行级装饰应走 token,且必须保证空态不占行槽位`;
    },
  },
];

/* ---------------- 执行 ---------------- */

let total = 0;
let allowedTotal = 0;
const allowedByRule = new Map();
const byRule = new Map();

// 「这条尺寸是窗口断点造成的,不是平台差异」—— 注释写在声明的规则块里(块内任意位置),
// 或写在该作用域上方一行,形如:
//   /* css-contract:allow media-sizing — 窄窗(<480px)下把三列表单压成一列 */
// 豁免按「规则 id + 声明所在的整个作用域」生效:只想放行一条声明,就把注释紧贴在
// 那条声明上方,而不是挂在整个 @media 上。
function allowComment(srcLines, d, ruleId) {
  const re = new RegExp('css-contract:allow\\s+(?:' + ruleId + '|all)\\b');
  const from = Math.max(1, (d.scopeStartLine || d.line) - 1);
  for (let i = from; i <= d.line; i++) if (re.test(srcLines[i - 1] || '')) return true;
  return false;
}
const findings = [];

// 收集所有入口及其 @import 链展开出的源文件单元(跨文件聚合 definedVars / 全局唯一检查)
const entries = [];
const displayOf = (abs) => {
  const relFromRoot = path.relative(root, abs);
  return relFromRoot.startsWith('..') ? abs : relFromRoot.split(path.sep).join('/');
};
for (const rel of targets) {
  const file = path.isAbsolute(rel) ? rel : path.join(root, rel);
  if (!fs.existsSync(file)) { console.error(`[css-contract] 跳过不存在的文件 ${rel}`); continue; }
  let units;
  try {
    units = expandCssImports(file);
  } catch (err) {
    console.error(`[css-contract] ${rel}: ${err.message}`);
    process.exit(1);
  }
  entries.push({ rel, units: units.map((u) => ({ ...u, display: displayOf(u.path) })) });
}

// 两阶段:先扫全部单元的声明并跨文件聚合 definedVars(允许跨文件引用 token),再跑规则
// 同一源文件可能经菱形 @import 被多次引入(a/b 同引 tokens.css),按路径去重只检一次,
// 保留首次出现的顺序;循环 @import 已由 expandCssImports 在展开阶段直接抛错。
const prepared = [];
const seenUnitPaths = new Set();
definedVars = new Set();
for (const entry of entries) {
  for (const unit of entry.units) {
    if (seenUnitPaths.has(unit.path)) continue;
    seenUnitPaths.add(unit.path);
    const css = unit.css;
    const srcLines = css.split('\n');
    const decls = scan(css);
    for (const d of decls) if (d.prop.startsWith('--')) definedVars.add(d.prop);
    prepared.push({ ...unit, srcLines, decls });
  }
}

// D0:全局只允许一个 :root 块(补 token 回主块写,避免靠后的 :root 静默盖掉亮色值)
const rootStarts = prepared.flatMap((u) => [...new Set(u.decls.filter((d) => /^:root\b/.test(d.selector)).map((d) => d.scopeStartLine))]
  .sort((a, b) => a - b)
  .map((ln) => ({ line: ln, unit: u })));
for (const dup of rootStarts.slice(1)) {
  const sample = dup.unit.decls.find((d) => d.scopeStartLine === dup.line);
  if (sample && allowComment(dup.unit.srcLines, sample, 'single-root')) {
    allowedByRule.set('single-root', (allowedByRule.get('single-root') || 0) + 1);
    allowedTotal++;
    continue;
  }
  findings.push({
    rule: 'single-root', level: 'warn', file: dup.unit.display, line: dup.line,
    selector: sample?.selector || ':root', prop: ':root', value: '(duplicate block)',
    msg: `第 ${dup.line} 行出现第二个 :root 块(主块在 ${rootStarts[0].unit.display}:${rootStarts[0].line}) —— 补 token 请合回主块`,
  });
  byRule.set('single-root', (byRule.get('single-root') || 0) + 1);
  total++;
}

// D0:全局只允许一个 @media (prefers-reduced-motion: reduce) 兜底块(集中收拢,不散落模块)
const rmBlocks = [];
for (const unit of prepared) {
  const cleanCss = blank(unit.css);
  for (const m of cleanCss.matchAll(/@media[^{]*prefers-reduced-motion\s*:\s*reduce/g)) {
    rmBlocks.push({ line: cleanCss.slice(0, m.index).split('\n').length, unit });
  }
}
for (const dup of rmBlocks.slice(1)) {
  const fakeDecl = { line: dup.line, scopeStartLine: dup.line };
  if (allowComment(dup.unit.srcLines, fakeDecl, 'single-reduced-motion')) {
    allowedByRule.set('single-reduced-motion', (allowedByRule.get('single-reduced-motion') || 0) + 1);
    allowedTotal++;
    continue;
  }
  findings.push({
    rule: 'single-reduced-motion', level: 'warn', file: dup.unit.display, line: dup.line,
    selector: '@media (prefers-reduced-motion: reduce)', prop: '@media', value: '(duplicate block)',
    msg: `第 ${dup.line} 行出现第二个 prefers-reduced-motion 块(主块在 ${rmBlocks[0].unit.display}:${rmBlocks[0].line}) —— 降级规则请集中写进全站单一兜底块`,
  });
  byRule.set('single-reduced-motion', (byRule.get('single-reduced-motion') || 0) + 1);
  total++;
}

for (const unit of prepared) {
  const { decls, srcLines, display, path: unitPath } = unit;
  const platformFile = PLATFORM_FILE.test(path.basename(unitPath));
  // 「平台覆盖层」段落起始行:平台选择器只允许出现在此行之后(见 R5)。
  // 独立 platform*.css 文件整份即平台覆盖层,不再要求文件内锚点。
  let sectionLine = Infinity;
  if (platformFile) sectionLine = 1;
  else {
    const markIdx = unit.css.indexOf(PLATFORM_ANCHOR);
    sectionLine = markIdx < 0 ? Infinity : unit.css.slice(0, markIdx).split('\n').length;
  }
  for (const d of decls) { d.sectionLine = sectionLine; d.platformFile = platformFile; }
  for (const d of decls) {
    // token 定义处(:root 里的 --x)是唯一允许出现裸值的地方
    if (d.prop.startsWith('--') || /^:root\b|^html\b/.test(d.selector)) continue;
    for (const rule of rules) {
      const msg = rule.check(d);
      if (!msg) continue;
      if (allowComment(srcLines, d, rule.id)) { allowedByRule.set(rule.id, (allowedByRule.get(rule.id) || 0) + 1); allowedTotal++; continue; }
      findings.push({ rule: rule.id, level: rule.level, file: display, line: d.line, selector: d.selector, prop: d.prop, value: d.value, msg });
      byRule.set(rule.id, (byRule.get(rule.id) || 0) + 1);
      total++;
    }
  }
}

const counts = { error: 0, warn: 0, info: 0 };
for (const f of findings) counts[f.level]++;

if (!quiet) {
  const order = { error: 0, warn: 1, info: 2 };
  findings.sort((a, b) => order[a.level] - order[b.level] || a.file.localeCompare(b.file) || a.line - b.line);
  // 默认每规则只展示前几条(存量待收敛),--all 看全量
  const showAll = process.argv.includes('--all');
  const perRule = new Map();
  let shown = 0;
  for (const f of findings) {
    const n = perRule.get(f.rule) || 0;
    if (!showAll && n >= 5) { perRule.set(f.rule, n + 1); continue; }
    perRule.set(f.rule, n + 1);
    shown++;
    console.log(`${f.level.padEnd(5)} ${f.file}:${f.line}  [${f.rule}] ${f.prop}: ${f.value}`);
    console.log(`      ${f.selector}`);
    console.log(`      → ${f.msg}`);
  }
  if (shown < findings.length) console.log(`\n(还有 ${findings.length - shown} 条未展示,加 --all 看全量)`);
}

console.log(`\n[css-contract] ${targets.join(', ')} — error ${counts.error} / warn ${counts.warn} / info ${counts.info}`);
for (const [id, n] of byRule) console.log(`  ${id.padEnd(16)} ${n}`);
if (allowedTotal) {
  console.log(`  (另有 ${allowedTotal} 条按 css-contract:allow 注释豁免:` +
    [...allowedByRule].map(([id, n]) => `${id} ${n}`).join(', ') + ')');
}
if (strict && (counts.error || counts.warn)) process.exit(1);
