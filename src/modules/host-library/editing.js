// 主机库分组原地编辑状态机:新建/重命名校验、Enter 提交、失焦提交、重命名与删除。
// 渲染入口由门面通过 configureHostLibraryEditing 注入,避免 editing ↔ view 循环依赖。
import { $, api, askConfirm, toast } from '../core.js';
import { refreshHosts, renderHosts, saveUiPrefs, uiPrefs } from '../hosts.js';
import { ensureCustomGroup, hosts, lib, validateGroupName } from './state.js';

let hooks = {
  renderLibrary: () => {},
  renderGroups: () => {},
  moveToGroup: async () => {},
};

/// 由 host-library.js 门面注入 view/actions 的渲染与移动回调。
export function configureHostLibraryEditing(next) {
  hooks = { ...hooks, ...next };
}

export function startCreate(moveIds) {
  lib.editing = { mode: 'create', from: null, moveIds: moveIds?.length ? [...moveIds] : null, draft: '', error: null, _focused: false };
  hooks.renderLibrary();
}

export function startRename(from) {
  lib.editing = { mode: 'rename', from, moveIds: null, draft: from, error: null, _focused: false };
  hooks.renderLibrary();
}

export function cancelEdit() {
  if (!lib.editing) return;
  lib.editing = null;
  hooks.renderLibrary();
}

/// Enter 提交:非法时保持编辑,就地显示错误(草稿不丢)
export function commitEditByKey() {
  const entry = lib.editing;
  if (!entry) return;
  const name = entry.draft.trim();
  if (entry.mode === 'rename' && name === entry.from) { cancelEdit(); return; }
  const error = validateGroupName(entry.draft, entry);
  if (error) {
    lib.editing.error = error;
    hooks.renderGroups(); // 从状态重绘:草稿保留、错误显示、输入重新聚焦
    return;
  }
  commitEdit(name);
}

/// 失焦提交:空/未改 = 放弃;非法 = 放弃并 toast;合法且变更 = 提交
export function finishBlur(entry) {
  if (lib.editing !== entry) return;
  const name = entry.draft.trim();
  if (!name) { cancelEdit(); return; }
  const error = validateGroupName(entry.draft, entry);
  if (error) { cancelEdit(); toast(error, 'error'); return; }
  if (entry.mode === 'rename' && name === entry.from) { cancelEdit(); return; }
  commitEdit(name);
}

async function commitEdit(name) {
  const entry = lib.editing;
  if (!entry) return;
  lib.editing = null;
  if (entry.mode === 'create') await commitCreate(name, entry.moveIds);
  else await commitRename(entry.from, name);
}

async function commitCreate(name, moveIds) {
  ensureCustomGroup(name);
  if (moveIds?.length) { await hooks.moveToGroup(moveIds, name); return; }
  // 新建后停在当前视图,方便马上把主机拖进新组
  hooks.renderLibrary();
  renderHosts(); // 侧栏分组条同步出现新组
  const el = [...($('#hl-groups')?.children || [])].find((n) => n.dataset?.group === name);
  if (el) {
    el.classList.add('just-added');
    el.scrollIntoView({ block: 'nearest' });
    setTimeout(() => el.classList.remove('just-added'), 1200);
  }
  toast(`已创建分组「${name}」,把主机拖到这里即可移入`, 'success');
}

async function commitRename(from, to) {
  const ids = hosts().filter((h) => h.group === from).map((h) => h.id);
  try {
    if (ids.length) await api('hosts:bulkUpdate', { ids, patch: { group: to } });
    const custom = uiPrefs().customGroups;
    const order = uiPrefs().groupOrder;
    // 排序表里的名字跟着改名走,否则该组会被当成"没记录过"掉到队列末尾
    saveUiPrefs({
      customGroups: custom.includes(from) ? custom.map((g) => (g === from ? to : g)) : custom,
      groupOrder: order.includes(from) ? order.map((g) => (g === from ? to : g)) : order,
    });
    if (lib.activeGroup === from) lib.activeGroup = to;
    await refreshHosts();
  } catch (e) {
    toast('重命名失败：' + e.message, 'error');
    hooks.renderLibrary();
    return;
  }
  hooks.renderLibrary();
  toast(`已重命名为「${to}」`, 'success');
}

export async function deleteGroup(name) {
  const ids = hosts().filter((h) => h.group === name).map((h) => h.id);
  if (ids.length && !(await askConfirm(
    `删除分组「${name}」？其中 ${ids.length} 台主机会移出该分组（归入「我的主机」或其云厂商分组），主机本身不会删除。`,
    { title: '删除分组', okText: '删除分组' },
  ))) return;
  try {
    if (ids.length) await api('hosts:bulkUpdate', { ids, patch: { group: '' } });
  } catch (e) {
    toast('删除分组失败：' + e.message, 'error');
    return;
  }
  const custom = uiPrefs().customGroups;
  const order = uiPrefs().groupOrder;
  saveUiPrefs({
    customGroups: custom.includes(name) ? custom.filter((g) => g !== name) : custom,
    groupOrder: order.filter((g) => g !== name),
  });
  if (lib.activeGroup === name) lib.activeGroup = '';
  await refreshHosts();
  hooks.renderLibrary();
  toast(ids.length ? `已删除分组「${name}」，${ids.length} 台主机已移出` : `已删除空分组「${name}」`, 'success');
}
