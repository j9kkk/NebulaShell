// 主机界面偏好、分组判定与主机检索(原 hosts.js 头部逻辑)。
import { api, state, toast } from '../core.js';
import { groupOf } from '../../shared/host-util.js';
import { rankPickerHosts } from '../terminal.js';

/// 「⭐ 常用」虚拟分组的规范名。星标归属只由 settings.ui.favoriteHostIds 表达,
/// 这个名字**不能**成为 h.group 的值 —— 否则它会同时是虚拟分组和真实分组,
/// 列表里出现两个同名目录(实施首日真实发生过的 bug)。
export const STAR_NOTE = '⭐ 常用';

/// 界面偏好(收藏/折叠/密度)存在 settings.ui。读写都经这里,前端各处不必判空。
export function uiPrefs() {
  const ui = state.settings?.ui;
  return {
    favoriteHostIds: Array.isArray(ui?.favoriteHostIds) ? ui.favoriteHostIds : [],
    collapsedGroups: Array.isArray(ui?.collapsedGroups) ? ui.collapsedGroups : [],
    customGroups: Array.isArray(ui?.customGroups) ? ui.customGroups : [],
    // 分组目录的显示次序(用户拖拽的结果)。不存在 = 按创建/出现次序。
    groupOrder: Array.isArray(ui?.groupOrder) ? ui.groupOrder : [],
    hostDensity: ui?.hostDensity === 'compact' ? 'compact' : 'comfortable',
  };
}

/// 按用户拖拽过的次序排分组名;没记录过的分组保持传入的相对次序排在后面
/// (Array#sort 稳定,同 rank 不重排)。默认「我的主机」的兜底位置由调用方决定。
export function sortGroupsByPref(names, order = uiPrefs().groupOrder) {
  if (!order.length || !names.length) return [...names];
  const rank = (g) => {
    const i = order.indexOf(g);
    return i === -1 ? order.length : i;
  };
  return [...names].sort((a, b) => rank(a) - rank(b));
}

/// 写界面偏好:乐观更新本地 state,去抖后落盘(切换密度/折叠会连续触发,
/// 每次全量写配置没有意义)。失败只提示,不回滚 —— 这些是纯视图状态。
let uiSaveTimer = null;
export function saveUiPrefs(patch) {
  state.settings = state.settings || {};
  state.settings.ui = { ...uiPrefs(), ...patch };
  clearTimeout(uiSaveTimer);
  uiSaveTimer = setTimeout(() => {
    api('settings:save', { ui: uiPrefs() }).catch((e) => {
      toast('保存界面偏好失败:' + e.message, 'error');
    });
  }, 400);
}

/// 分组名是否是「云厂商自动归类」:不在自建分组里、有成员,且所有成员都是
/// 未显式指定 h.group 的云主机(按导入来源 provider 标签兜底归组)。
/// 不能硬编码厂商名 —— 用户可以自建名为「阿里云」的真实分组。
export function isCloudGroup(name, hosts, customGroups = []) {
  if (customGroups.includes(name)) return false;
  const members = hosts.filter((h) => groupOf(h) === name);
  if (!members.length) return false;
  return members.every((h) => !h.group && h.cloud);
}

/// 检索语法:`#标签` / `@分组` 与普通关键词可混用。
/// 返回 { hosts, filtered } —— 有查询时走命令面板同一套模糊排序。
export function filterHosts(query, hosts) {
  const raw = String(query || '').trim();
  if (!raw) return { hosts, filtered: false };
  const tags = [];
  const groups = [];
  const words = [];
  for (const token of raw.split(/\s+/)) {
    if (token.startsWith('#') && token.length > 1) tags.push(token.slice(1).toLowerCase());
    else if (token.startsWith('@') && token.length > 1) groups.push(token.slice(1).toLowerCase());
    else if (token) words.push(token);
  }
  let out = hosts;
  if (tags.length) {
    out = out.filter((h) =>
      tags.every((t) => (h.tags || []).some((x) => String(x).toLowerCase().includes(t))));
  }
  if (groups.length) {
    out = out.filter((h) => groups.every((g) => groupOf(h).toLowerCase().includes(g)));
  }
  if (!words.length) return { hosts: out, filtered: true };
  // 关键词交给已有的模糊排序(palette-match),与空窗格选择器同一套打分
  const ranked = rankPickerHosts(words.join(' '), out);
  return { hosts: ranked.hosts, filtered: true };
}

/// 数据自愈:把 h.group === STAR_NOTE 的主机摘出错误分组。
/// 「常用」是星标标记(favoriteHostIds),不是目录 —— 早期版本允许把它作为
/// 拖拽落点,写入了这个非法值,导致列表出现两个同名「常用」目录。
let healedStarGroup = false;
export async function healStarGroup() {
  const bad = state.hosts.filter((h) => h.group === STAR_NOTE);
  if (!bad.length || healedStarGroup) return;
  healedStarGroup = true;
  try {
    await api('hosts:bulkUpdate', { ids: bad.map((h) => h.id), patch: { group: '' } });
    state.hosts = await api('hosts:list');
    toast('已修复主机的错误分组:「常用」是星标标记,不是目录', 'warn');
  } catch { /* 修正失败不阻塞列表;下次启动再试 */ }
}
