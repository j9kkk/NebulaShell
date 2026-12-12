/// 菜单过滤与首字母快速定位(纯函数,不碰 DOM)。
/// 背景:右键菜单/下拉菜单项数超过 8 个后靠肉眼扫读找目标很慢。这里把
/// 「关键词匹配 + 分组分隔线折叠 + 首字母缓冲跳转」收敛成一组可单测的纯函数,
/// 由 core.showCtxMenu 负责 DOM 与键盘,本文件只管算。
/// 匹配语义与 src/shared/palette-match.js 同源(名称前缀 > 包含 > 关键词 > 缩写 > 模糊),
/// 但排序不参与:菜单必须保持调用方的分组顺序,过滤只做筛选、不重排。

export const FILTER_VISIBLE_THRESHOLD = 8;
export const JUMP_BUFFER_RESET_MS = 600;

const isSep = (it) => it === '-' || (!!it && it.sep === true);

/// 分隔线判定:'-' 是历史写法,{ sep: true } 是 M2 分组写法。
export function isMenuSeparator(item) {
  return isSep(item);
}

function keywordList(item) {
  const raw = item?.keywords;
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : String(raw).split(/[\s,]+/);
  return list.map((k) => String(k).toLowerCase()).filter(Boolean);
}

export function normalizeMenuQuery(query) {
  return String(query ?? '').trim().toLowerCase();
}

/// 菜单项匹配分:0 = 未命中。分值只用于「谁更相关」和跳转目标选择,不用于排序。
export function matchMenuScore(item, query) {
  const q = normalizeMenuQuery(query);
  if (!q) return 1;
  if (!item || isSep(item)) return 0;
  const label = String(item.label ?? '').toLowerCase();
  const keywords = keywordList(item);
  if (!label && !keywords.length) return 0;
  if (label.startsWith(q)) return 1000;
  const at = label.indexOf(q);
  if (at >= 0) return 800 - Math.min(at, 99);
  for (const k of keywords) if (k === q) return 700;
  for (const k of keywords) if (k.startsWith(q)) return 600;
  for (const k of keywords) if (k.includes(q)) return 500;
  // 拼音首字母 / 英文缩写:关键字里的多词短语取首字母(xin jian → xj),
  // 调用方(M3)把拼音首字母直接写进 keywords('bj'、'klzj'),两种写法都能命中。
  for (const k of keywords) {
    const words = k.split(/[\s_\-/]+/).filter(Boolean);
    if (words.length > 1 && words.map((w) => w[0]).join('').startsWith(q)) return 420;
  }
  // 子序列模糊:标签在前、关键字在后,跳越越远分越低
  const hay = `${label} ${keywords.join(' ')}`;
  let qi = 0;
  let first = -1;
  let spread = 0;
  for (let i = 0; i < hay.length && qi < q.length; i++) {
    if (hay[i] !== q[qi]) continue;
    if (first < 0) first = i;
    qi++;
    spread = i - first - (qi - 1);
  }
  if (qi === q.length) return Math.max(1, 100 - spread * 5 - first);
  return 0;
}

/// 过滤:保持原顺序,不重排;分隔线原样保留,交给 collapseMenuSeparators 折叠。
export function filterMenuItems(items, query) {
  const q = normalizeMenuQuery(query);
  const out = [];
  for (const it of items ?? []) {
    if (!it) continue;
    if (isSep(it)) { out.push(it); continue; }
    if (!q || matchMenuScore(it, q) > 0) out.push(it);
  }
  return out;
}

/// 分隔线只出现在两组之间:开头、连续、结尾的都省掉(M3 空组省略依赖这条)。
export function collapseMenuSeparators(entries) {
  const out = [];
  let pending = null;
  for (const it of entries ?? []) {
    if (!it) continue;
    if (isSep(it)) { if (out.length) pending = it; continue; }
    if (pending) { out.push(pending); pending = null; }
    out.push(it);
  }
  return out;
}

/// 菜单真实可见项数(分隔线不算)。
export function visibleMenuCount(items) {
  return (items ?? []).filter((it) => it && !isSep(it)).length;
}

/// 是否渲染顶部过滤框:mode === true 强制、false 关闭、其余('auto')按可见项数判定。
export function shouldShowMenuFilter(visibleCount, mode = 'auto') {
  if (mode === true) return true;
  if (mode === false) return false;
  return visibleCount > FILTER_VISIBLE_THRESHOLD;
}

/// 首字母键入的缓冲串:600ms 内的连续按键拼成一个词,超时重新开始。
export function nextJumpBuffer(prev, key, now, lastAt = 0) {
  if (typeof key !== 'string' || key.length !== 1) return '';
  const base = now - lastAt < JUMP_BUFFER_RESET_MS ? String(prev ?? '') : '';
  return base + key;
}

/// 首字母/连续键入跳转:返回命中项在「非分隔线项」列表里的下标,-1 表示无命中。
/// 两种键入语义分开:
///  · 单字符(或同字符重复 s→s→s)是轮转:每次都落到当前项之后的下一命中项;
///  · 多字符(d→k→w→j)是前缀细化:当前项仍然匹配就留在原处,只有不再匹配才向后找。
///    若对多字符也一律「i > fromIndex」,相邻的「打开文件(kw dkwj)」「打开目录(kw dkml)」
///    在 d→k 时会把仍匹配 dk 的第 0 项跳过去,菜单自己往下跑(R1 实测)。
export function findJumpTarget(items, buffer, fromIndex = -1) {
  const q = normalizeMenuQuery(buffer);
  if (!q) return -1;
  const rows = (items ?? []).filter((it) => it && !isSep(it));
  if (!rows.length) return -1;
  const rotating = q.length === 1 || new Set(q).size === 1;
  if (rotating) {
    const needle = q[0];
    for (let step = 1; step <= rows.length; step++) {
      const i = (((fromIndex + step) % rows.length) + rows.length) % rows.length;
      if (matchMenuScore(rows[i], needle) > 0) return i;
    }
    return -1;
  }
  // 细化也必须环形扫描:焦点落在中后段时,首字母可能先命中了下方项,
  // 后续字符要继续回绕到上方项(线性扫描会在 fromIndex..末尾 找不到时直接 -1)。
  const n = rows.length;
  const start = Math.max(fromIndex, 0) % n;
  for (let step = 0; step < n; step++) {
    const i = (start + step) % n;
    if (matchMenuScore(rows[i], q) > 0) return i;
  }
  return -1;
}