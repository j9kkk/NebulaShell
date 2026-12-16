// 主机库共享状态与派生模型:选中/活动分组/搜索词/拖拽时间戳/原地编辑会话,
// 以及 hosts / favSet / groupModel / validateGroupName / filterRows / ensureCustomGroup。
import { state } from '../core.js';
import { STAR_NOTE, isCloudGroup, saveUiPrefs, sortGroupsByPref, uiPrefs } from '../hosts.js';
import { DEFAULT_GROUP, groupOf } from '../../shared/host-util.js';

export const lib = {
  selected: new Set(),
  activeGroup: '', // '' = 全部
  keyword: '',
  dragEndedAt: 0,
  groupDragEndedAt: 0,
  // 分组原地编辑会话(取代第二层 askPrompt 弹窗)。渲染以它为准:任何重绘
  // (renderLibrary / nebula:hosts-changed)都从该状态恢复草稿并重新聚焦输入框。
  editing: null, // { mode: 'create'|'rename', from, moveIds, draft, error, _focused }
};

export function hosts() {
  return state.hosts || [];
}

/// 星标集合。收藏是界面偏好,不写进 host 字段。
export function favSet() {
  return new Set(uiPrefs().favoriteHostIds);
}

export function ensureCustomGroup(name) {
  const custom = Array.isArray(uiPrefs().customGroups) ? uiPrefs().customGroups : [];
  if (!custom.includes(name)) {
    saveUiPrefs({ customGroups: [...custom, name] });
  }
}

/// 分组模型。real = 真实目录:customGroups(哪怕为空,保持用户排序)在前,
/// 显式 h.group 出现的组按首次出现顺序补后 —— 含默认组「我的主机」;
/// cloud = 云厂商自动归类:不在 customGroups 且成员全是未显式指定分组的
/// 云主机(按导入来源兜底归组)。判定不硬编码厂商名:用户可以自建
/// 名为「阿里云」的真实分组,那样它就是 real 而不是 cloud。
export function groupModel() {
  const hostsArr = hosts();
  const custom = (Array.isArray(uiPrefs().customGroups) ? uiPrefs().customGroups : [])
    .filter((g) => g && g !== STAR_NOTE);
  const seen = new Set(custom);
  const extra = [];
  for (const h of hostsArr) {
    const g = groupOf(h);
    if (g && !seen.has(g)) { seen.add(g); extra.push(g); }
  }
  const cloud = [];
  const real = [];
  for (const g of [...custom, ...extra]) {
    (isCloudGroup(g, hostsArr, custom) ? cloud : real).push(g);
  }
  // 用户拖拽过的次序优先(settings.ui.groupOrder);没记录过的分组按原相对
  // 次序排在后面 —— 新建/首次出现的组不会插进用户排好的队列中间。
  real.splice(0, real.length, ...sortGroupsByPref(real));
  // 默认组「我的主机」是收件箱桶:固定排在「分组」段最后,不随主机出现顺序跳动
  const di = real.indexOf(DEFAULT_GROUP);
  if (di !== -1) real.splice(di, 1), real.push(DEFAULT_GROUP);
  return { custom, real, cloud };
}

/// 分组名校验,返回错误文案;null = 合法。保留名与任何已有组(含云厂商组)
/// 都不能重名,重命名时豁免自己当前的名字。
export function validateGroupName(raw, entry) {
  const name = String(raw).trim();
  if (!name) return '请输入分组名称';
  if (name.length > 40) return '分组名称不能超过 40 个字符';
  if (name === STAR_NOTE || name === '全部' || name === '常用') return `「${name}」是保留名称`;
  const exempt = entry?.mode === 'rename' && name === entry.from;
  if (!exempt) {
    const { real, cloud } = groupModel();
    if ([...real, ...cloud].includes(name)) return `已存在同名分组「${name}」`;
  }
  return null;
}

/* ---------------- 过滤 ---------------- */

export function filterRows() {
  let list = hosts();
  if (lib.activeGroup === STAR_NOTE) {
    const fav = favSet();
    list = list.filter((h) => fav.has(h.id));
  } else if (lib.activeGroup) {
    list = list.filter((h) => groupOf(h) === lib.activeGroup);
  }
  const kw = lib.keyword.trim().toLowerCase();
  if (!kw) return list;
  return list.filter((h) =>
    `${h.name || ''} ${h.username || ''} ${h.host || ''} ${groupOf(h)} ${(h.tags || []).join(' ')}`
      .toLowerCase()
      .includes(kw));
}
