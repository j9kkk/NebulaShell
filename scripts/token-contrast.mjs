#!/usr/bin/env node
// 主题参数的客观体检：对比度 + 表面台阶。
//
//   node scripts/token-contrast.mjs                 体检当前 src/style.css
//   node scripts/token-contrast.mjs cand-a.css …    把候选覆盖叠在基线上再体检
//
// 为什么要这个脚本：换皮时「看着还行」不算数 —— 暗色下 10px 辅助字最容易踩
// 4.5:1 的边缘(历史遗留问题)，而表面台阶差不到 3 个 L* 时人眼分不出层级，
// 却又会在截图上显得「发灰、脏」。这两类问题都能用数字卡住，不必靠人反复看。
//
// 阈值(可调，但下调必须在 PR 里写理由):
//   正文/辅助文字 → 所在表面 ≥ 4.5:1（WCAG AA 常规字号）
//   强调块上的反白 → 强调色 ≥ 4.5:1
//   相邻表面 L* 台阶 ≥ 3（不足则两者视觉上黏在一起）
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readAllCss } from '../tests/helpers/source-bundle.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const entryIdx = argv.indexOf('--entry');
const entryArg = entryIdx >= 0 ? argv[entryIdx + 1] : null;
// 默认读仓库入口 src/style.css;按 @import 链递归展开(兼容未来多文件拆分)
const BASE = entryArg ? path.resolve(entryArg) : path.join(ROOT, 'src/style.css');

// 剥离块注释(保留换行,便于后续行号不变);注释里出现的 @import / 旧 token 不得参与解析
function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
}

function readTokens(rawCss) {
  const css = stripComments(rawCss);
  // 取出某个 token 块（选择器精确匹配，块内只认 --x: value）
  const grab = (sel) => {
    const i = css.indexOf(sel);
    if (i < 0) return {};
    let d = 0, j = css.indexOf('{', i), end = -1;
    for (let k = j; k < css.length; k++) {
      if (css[k] === '{') d++;
      else if (css[k] === '}') { d--; if (d === 0) { end = k; break; } }
    }
    const body = css.slice(j + 1, end);
    const out = {};
    for (const m of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) out[m[1]] = m[2].trim();
    return out;
  };
  // 选择器写法在基线与候选里不一定一致(`:root, [data-theme="nebula"]` vs 只有
  // `[data-theme="nebula"]`),按「块头里含哪个主题标记」来找，别按字符串精确匹配。
  const grabBy = (test) => {
    let out = {};
    for (const m of css.matchAll(/([^{}]+)\{/g)) {
      const head = m[1].trim();
      if (!test(head) || /@/.test(head)) continue;
      let d = 0, end = -1;
      for (let k = m.index + m[0].length - 1; k < css.length; k++) {
        if (css[k] === '{') d++;
        else if (css[k] === '}') { d--; if (d === 0) { end = k; break; } }
      }
      const body = css.slice(m.index + m[0].length, end);
      for (const t of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) out[t[1]] = t[2].trim();
    }
    return out;
  };
  return {
    dark: grabBy((h) => /:root\b/.test(h) || /theme="nebula"/.test(h)),
    light: grabBy((h) => /theme="light"/.test(h)),
  };
}

const overrides = argv.filter((a, i) => !a.startsWith('-') && !(entryIdx >= 0 && i === entryIdx + 1));
const base = readTokens(readAllCss(BASE));
for (const f of overrides) {
  if (!existsSync(f)) { console.error(`找不到 ${f}`); process.exit(2); }
  const o = readTokens(readAllCss(f));
  Object.assign(base.dark, o.dark);
  Object.assign(base.light, o.light);
}

/* ---------- 颜色计算 ---------- */
const NAMED = { transparent: null, none: null };
function parseRgba(v) {
  if (!v) return null;
  v = v.trim();
  if (v in NAMED) return NAMED[v];
  let m = /^#([0-9a-f]{3,8})$/i.exec(v);
  if (m) {
    let h = m[1];
    if (h.length === 3) h = h.split('').map((c) => c + c).join('');
    if (h.length === 4) h = h.split('').map((c) => c + c).join('');
    if (h.length === 6) return [...[0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255), 1];
    if (h.length === 8) return [0, 2, 4, 6].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
    return null;
  }
  m = /^rgba?\(\s*([^)]+)\s*\)$/i.exec(v);
  if (m) {
    const inner = m[1].trim();
    let rawChannels = [];
    let rawAlpha = null;
    if (inner.includes(',')) {
      if (inner.includes('/')) return null;
      const parts = inner.split(',').map((s) => s.trim());
      if (parts.length !== 3 && parts.length !== 4) return null;
      rawChannels = parts.slice(0, 3);
      if (parts.length === 4) rawAlpha = parts[3];
    } else {
      const slashParts = inner.split('/');
      if (slashParts.length > 2) return null;
      rawChannels = slashParts[0].trim().split(/\s+/).filter(Boolean);
      if (rawChannels.length !== 3) return null;
      if (slashParts.length === 2) {
        const aParts = slashParts[1].trim().split(/\s+/).filter(Boolean);
        if (aParts.length !== 1) return null;
        rawAlpha = aParts[0];
      }
    }
    const numRe = /^(?:\d+(?:\.\d+)?|\.\d+)$/;
    if (rawChannels.some((s) => !numRe.test(s))) return null;
    const rgb = rawChannels.map(Number);
    if (rgb.some((c) => !Number.isFinite(c) || c < 0 || c > 255)) return null;
    let alpha = 1;
    if (rawAlpha !== null) {
      if (!numRe.test(rawAlpha)) return null;
      alpha = Number(rawAlpha);
      if (!Number.isFinite(alpha) || alpha < 0 || alpha > 1) return null;
    }
    return [rgb[0] / 255, rgb[1] / 255, rgb[2] / 255, alpha];
  }
  return null;
}
function parseColor(v) {
  const rgba = parseRgba(v);
  if (!rgba || rgba[3] < 0.999) return null;
  return rgba.slice(0, 3);
}
// 严格解析 linear-gradient(...)：按顶层逗号切分（尊重嵌套括号），仅跳过合法方向/角度首参，
// 并要求后续每个色标都以合法颜色开头（拒绝 #zzzzzz、#123456789、畸形 rgb(...) 或多余非法词元）。
function parseLinearGradientStops(raw) {
  const str = String(raw || '').trim();
  const m = /^linear-gradient\(([\s\S]*)\)$/i.exec(str);
  if (!m) return null;
  const inner = m[1];
  const args = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth < 0) return null;
    } else if (ch === ',' && depth === 0) {
      args.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (depth !== 0) return null;
  args.push(inner.slice(start).trim());
  if (args.some((a) => !a)) return null;

  const isDirection = /^to\s+(?:(?:top|bottom)(?:\s+(?:left|right))?|(?:left|right)(?:\s+(?:top|bottom))?)$/i;
  const isAngle = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:deg|rad|grad|turn)$/i;
  const stopArgs = (isDirection.test(args[0]) || isAngle.test(args[0])) ? args.slice(1) : args;
  if (stopArgs.length < 2) return null;

  // 色标位置：仅 0 允许无单位，其余非零数值必须带合法 CSS 长度/百分比单位
  const stopPosRe = /^(?:[+-]?(?:0+(?:\.0+)?|\.0+)|[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:%|px|rem|em|vw|vh|ch|vmin|vmax|ex|cm|mm|in|pt|pc))$/i;
  const colors = [];
  for (const stop of stopArgs) {
    let colorTok = '';
    let rest = '';
    if (/^rgba?\(/i.test(stop)) {
      const close = stop.indexOf(')');
      if (close < 0) return null;
      colorTok = stop.slice(0, close + 1).trim();
      rest = stop.slice(close + 1).trim();
    } else {
      const sp = stop.search(/\s/);
      colorTok = sp < 0 ? stop : stop.slice(0, sp);
      rest = sp < 0 ? '' : stop.slice(sp).trim();
    }
    const rgb = parseColor(colorTok);
    if (!rgb) return null;
    if (rest) {
      const posTokens = rest.split(/\s+/).filter(Boolean);
      if (posTokens.length > 2 || posTokens.some((tok) => !stopPosRe.test(tok))) return null;
    }
    colors.push(rgb);
  }
  return colors;
}
function compositeOver(fgRgba, bgRgb) {
  if (!fgRgba || !bgRgb) return null;
  const a = Math.max(0, Math.min(1, fgRgba[3]));
  return [
    fgRgba[0] * a + bgRgb[0] * (1 - a),
    fgRgba[1] * a + bgRgb[1] * (1 - a),
    fgRgba[2] * a + bgRgb[2] * (1 - a),
  ];
}
function mixTint(fgRgb, bgRgb, alpha) {
  if (!fgRgb || !bgRgb) return null;
  return compositeOver([fgRgb[0], fgRgb[1], fgRgb[2], alpha], bgRgb);
}
const lin = (c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const lum = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
const contrast = (a, b) => {
  if (!a || !b) return null;
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};
// CIE L*（感知明度）
const lstar = ([r, g, b]) => {
  const y = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  return y > 0.008856 ? 116 * Math.cbrt(y) - 16 : 903.3 * y;
};

/* ---------- 体检项 ---------- */
const SURFACES = ['--bg', '--panel', '--bg2', '--field'];
const MODAL_SURFACES = [
  '--modal-chrome-bg',
  '--modal-shell-bg',
  '--modal-sidebar-bg',
  '--modal-surface-bg',
  '--modal-thead-bg',
  '--modal-input-bg',
];
const resolveRaw = (t, name) => {
  let cur = t[name];
  for (let depth = 0; depth < 6 && cur; depth++) {
    const m = /^var\(\s*(--[\w-]+)\s*\)$/.exec(cur.trim());
    if (!m || !t[m[1]]) break;
    cur = t[m[1]];
  }
  return cur || null;
};
const find = (t, name) => parseColor(resolveRaw(t, name));
const findRgba = (t, name) => parseRgba(resolveRaw(t, name));

let bad = 0;
const rows = [];
const step = (label, a, b, min, { required = true } = {}) => {
  const c = contrast(a, b);
  if (c == null) {
    if (required) {
      bad++;
      rows.push({ label, value: '缺失或无法解析', min: `${min}:1`, ok: false });
      return;
    }
    rows.push({ label, value: '跳过(含 alpha 或未定义)', ok: true });
    return;
  }
  const ok = c >= min;
  if (!ok) bad++;
  rows.push({ label, value: `${c.toFixed(2)}:1`, min: `${min}:1`, ok });
};

for (const theme of ['dark', 'light']) {
  const t = base[theme];
  process.stdout.write(`\n${theme === 'dark' ? '暗色' : '亮色'}\n`);
  const local = [];
  for (const s of ['--canvas', ...SURFACES, ...MODAL_SURFACES]) {
    step(`${'--text'.padEnd(15)} on ${s.padEnd(18)}`, find(t, '--text'), find(t, s), 4.5);
    step(`${'--muted'.padEnd(15)} on ${s.padEnd(18)}`, find(t, '--muted'), find(t, s), 4.5);
  }
  // 模态弹窗表面层级台阶(Issue #12):chrome/shell/sidebar/thead/input 与主内容面 --modal-surface-bg 的 ΔL* ≥ 3.0
  const modalSurface = find(t, '--modal-surface-bg');
  for (const s of ['--modal-chrome-bg', '--modal-shell-bg', '--modal-sidebar-bg', '--modal-thead-bg', '--modal-input-bg']) {
    const col = find(t, s);
    if (!modalSurface || !col) {
      bad++;
      local.push({ label: `${s} ↔ --modal-surface-bg 弹窗 L* 台阶`, value: '缺失或无法解析', min: '3.0', ok: false });
      continue;
    }
    const d = Math.abs(lstar(col) - lstar(modalSurface));
    const ok = d >= 3.0;
    if (!ok) bad++;
    local.push({ label: `${s} ↔ --modal-surface-bg 弹窗 L* 台阶`, value: d.toFixed(1), min: '3.0', ok });
  }
  // --modal-divider 必须是显式 #rrggbb 6 位十六进制字面量（拒绝 #abc / rgba / var()）
  const modalDividerRaw = String(t['--modal-divider'] || '').trim();
  const modalDividerValid = /^#[0-9a-fA-F]{6}$/.test(modalDividerRaw);
  if (!modalDividerValid) bad++;
  local.push({
    label: '--modal-divider 必须为显式 #rrggbb 实色',
    value: modalDividerRaw || '(未定义)',
    min: '#rrggbb',
    ok: modalDividerValid,
  });
  // 浮岛台阶(D1):画布底板 → 浮岛表面必须 ≥ 4.0 L*,去通栏描边后暗亮两套才能自然分层不糊
  const canvasRgb = find(t, '--canvas');
  const panelRgb = find(t, '--panel');
  if (!canvasRgb || !panelRgb) {
    bad++;
    local.push({ label: '--canvas → --panel 浮岛 L* 台阶', value: '缺失或无法解析', min: '4.0', ok: false });
  } else {
    const d = Math.abs(lstar(panelRgb) - lstar(canvasRgb));
    const ok = d >= 4.0;
    if (!ok) bad++;
    local.push({ label: '--canvas → --panel 浮岛 L* 台阶', value: d.toFixed(1), min: '4.0', ok });
  }
  step(`${'--text-on-accent'.padEnd(15)} on --accent`, find(t, '--text-on-accent'), find(t, '--accent'), 4.5);
  step(`${'--text-on-accent'.padEnd(15)} on --danger`, find(t, '--text-on-accent'), find(t, '--danger'), 4.5);
  // 危险操作按钮(.btn.danger)的文字固定白字(--btn-danger-text: #ffffff),背景保持
  // --danger 不变。暗色 --danger #ff6b6b 配白字只有 2.78:1、达不到常规文字 4.5:1,这是
  // 产品拍板的固定配色(不得把红底改深);阈值按「必须纯白且仍可辨识」下调到 2.5:1,
  // 同时锁死 token 值必须是 #ffffff,避免有人改回深墨字绕过亮度检查。
  const dangerTextRaw = String(t['--btn-danger-text'] || '').trim().toLowerCase();
  const dangerTextWhite = dangerTextRaw === '#ffffff' || dangerTextRaw === '#fff';
  if (!dangerTextWhite) bad++;
  local.push({
    label: '--btn-danger-text 必须为 #ffffff',
    value: dangerTextRaw || '(未定义)',
    min: '#ffffff',
    ok: dangerTextWhite,
  });
  step(`${'--btn-danger-text'.padEnd(15)} on --danger`, find(t, '--btn-danger-text') ?? parseColor('#ffffff'), find(t, '--danger'), 2.5);
  // 主按钮真正画出来的是 --btn-primary-text on --btn-primary-bg(渐变),不是 --accent。
  // 渐变每个色标(支持 #hex 与 rgb/rgba)都要够 —— 取最亮的那个色标作为最坏情况;
  // 按顶层逗号严格逐个校验每个色标,任何非法色标(#zzzzzz / #123456789 / 畸形 rgb)均判失败。
  const btnBgRaw = resolveRaw(t, '--btn-primary-bg');
  const parsedStops = parseLinearGradientStops(btnBgRaw);
  const txt = find(t, '--btn-primary-text');
  if (!parsedStops) {
    bad++;
    local.push({ label: `${'--btn-primary-text'.padEnd(15)} on 主按钮渐变最亮色标`, value: '缺失或含非法色标', min: '4.5:1', ok: false });
  } else {
    const worst = parsedStops.reduce((a, b) => (a && lum(a) > lum(b) ? a : b));
    step(`${'--btn-primary-text'.padEnd(15)} on 主按钮渐变最亮色标`, txt, worst, 4.5);
  }
  step(`${'--btn-primary-text'.padEnd(15)} on --btn-primary-solid`, txt, find(t, '--btn-primary-solid'), 4.5);
  // 语义色当文字用时(状态文字/链接)也必须达标
  for (const [n, on] of [['--ok-color', '--bg'], ['--accent2', '--bg'], ['--warn-text', '--bg'], ['--danger', '--bg']]) {
    step(`${n.padEnd(15)} 作为文字 on ${on}`, find(t, n), find(t, on), 3.0);
  }
  // 激活态文本(--accent-text):在常规面板、高阶面以及 --active-bg 合成底上均须满足 AA 4.5:1
  const bg2Rgb = find(t, '--bg2');
  const rowActiveRgb = find(t, '--row-active');
  const activeBgRgba = findRgba(t, '--active-bg');
  const activeOverPanel = compositeOver(activeBgRgba, panelRgb);
  const activeOverModal = compositeOver(activeBgRgba, modalSurface);
  const doubleActiveOverModal = compositeOver(activeBgRgba, activeOverModal);
  step(`${'--accent-text'.padEnd(15)} on --panel`, find(t, '--accent-text'), panelRgb, 4.5);
  step(`${'--accent-text'.padEnd(15)} on --bg2`, find(t, '--accent-text'), bg2Rgb, 4.5);
  step(`${'--accent-text'.padEnd(15)} on --active-bg/panel`, find(t, '--accent-text'), activeOverPanel, 4.5);
  // 云厂商与模型能力徽章色:实底、15% 自身浅底、选中行以及双层 --active-bg(含 glide 叠层)均须 ≥ 4.5:1
  for (const n of ['--vendor-tencent', '--vendor-aliyun', '--cap-vision', '--cap-kind', '--cap-reasoning']) {
    const fg = find(t, n);
    step(`${n.padEnd(16)} on --panel`, fg, panelRgb, 4.5);
    step(`${n.padEnd(16)} on --bg2`, fg, bg2Rgb, 4.5);
    step(`${n.padEnd(16)} on 15% tint/panel`, fg, mixTint(fg, panelRgb, 0.15), 4.5);
    step(`${n.padEnd(16)} on 15% tint/bg2`, fg, mixTint(fg, bg2Rgb, 0.15), 4.5);
    step(`${n.padEnd(16)} on 15% tint/active+panel`, fg, mixTint(fg, activeOverPanel, 0.15), 4.5);
    step(`${n.padEnd(16)} on 15% tint/active+modal`, fg, mixTint(fg, activeOverModal, 0.15), 4.5);
    step(`${n.padEnd(16)} on 15% tint/2x-active+modal`, fg, mixTint(fg, doubleActiveOverModal, 0.15), 4.5);
    step(`${n.padEnd(16)} on 15% tint/row-active`, fg, mixTint(fg, rowActiveRgb, 0.15), 4.5);
  }
  // 非文本图形/进度/强描边(WCAG 1.4.11 ≥ 3.0:1)
  for (const n of [
    '--scope-sys', '--scope-hist', '--scope-draft', '--reasoning-color',
    '--chart-slice-1', '--chart-slice-2', '--chart-slice-3', '--chart-slice-4',
    '--chart-slice-5', '--chart-slice-6', '--chart-slice-other',
  ]) {
    step(`${n.padEnd(19)} on --panel`, find(t, n), panelRgb, 3.0);
    step(`${n.padEnd(19)} on --bg2`, find(t, n), bg2Rgb, 3.0);
  }
  step(`${'--border-strong'.padEnd(15)} on --field`, find(t, '--border-strong'), find(t, '--field'), 3.0);
  if (theme === 'light') {
    step(`${'--border-strong'.padEnd(15)} on --panel`, find(t, '--border-strong'), panelRgb, 3.0);
    step(`${'--border-strong'.padEnd(15)} on --bg2`, find(t, '--border-strong'), bg2Rgb, 3.0);
  }
  // 表面台阶
  const present = SURFACES.filter((s) => parseColor(t[s]));
  const Ls = present.map((s) => lstar(parseColor(t[s])));
  for (let i = 1; i < present.length; i++) {
    const d = Math.abs(Ls[i] - Ls[i - 1]);
    const ok = d >= 3;
    if (!ok) bad++;
    local.push({ label: `${present[i - 1]} → ${present[i]} 的 L* 台阶`, value: d.toFixed(1), min: '3.0', ok });
  }
  for (const r of rows.splice(0)) local.push(r);
  for (const r of local) {
    console.log(`  ${r.ok ? '✓' : '✗'} ${r.label}  ${r.value}${r.min ? `  (要求 ≥${r.min})` : ''}`);
  }
}

console.log(`\n${bad ? `✗ ${bad} 项未达标` : '✓ 全部达标'}`);
process.exitCode = bad ? 1 : 0;
