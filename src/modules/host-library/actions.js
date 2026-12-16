// 主机库交互动作:拖拽（行排序 / 拖入分组 / 分组排序）、批量移动/删除/打标签、行内星标。
// 渲染与开始编辑通过 configureHostLibraryActions 注入,保持依赖单向（actions → state）。
import { $, api, askConfirm, askPrompt, toast, state } from '../core.js';
import { refreshHosts, saveUiPrefs, uiPrefs } from '../hosts.js';
import { DEFAULT_GROUP, groupOf } from '../../shared/host-util.js';
import { startMouseDrag } from '../../shared/drag.js';
import { ensureCustomGroup, groupModel, hosts, lib } from './state.js';

let hooks = {
  startCreate: () => {},
  renderLibrary: () => {},
  renderHosts: () => {},
};

/// 由 host-library.js 门面注入 view / editing 的回调。
export function configureHostLibraryActions(next) {
  hooks = { ...hooks, ...next };
}

export function toggleFavorite(id) {
  const next = new Set(uiPrefs().favoriteHostIds);
  if (next.has(id)) next.delete(id); else next.add(id);
  saveUiPrefs({ favoriteHostIds: [...next] });
  hooks.renderLibrary();
  // 侧栏那份列表也要跟着变:显式重绘,不依赖事件(renderHosts 是同步纯渲染)
  hooks.renderHosts();
}

/* ---------------- 拖拽 ---------------- */

/// 拖动行:已被选中的行拖动时整批移动;未选中的单行只移动自己并加入选择。
/// 落点有两种:左栏分组(移动分组)、同组行(排序)。
export function bindRowDrag(tr, host) {
  const grip = tr.querySelector('.hl-grip');
  if (!grip) return;
  grip.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    // 否则 WebKit 会从按下就开始选文字,拖完还残留
    e.preventDefault();
    dragStart(e, host, tr);
  });
}

/// 分组目录排序:整行按下即待拖,位移过阈值才进入拖拽(单击仍是筛选)。
/// 只允许「分组」段里的真实目录互相排序 —— 全部/常用是视图、云厂商是自动归类、
/// 「新建分组」是动作行,默认组「我的主机」按设计钉在段尾,都不参与。
export function bindGroupDrag(el, name) {
  el.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    // 行内 ✎/🗑 与重命名输入框自己处理点击
    if (e.target.closest?.('.hlg-acts, .hlg-input')) return;
    dragGroupStart(e, name, el);
  });
}

function dragGroupStart(ev, name, el) {
  const rows = [...document.querySelectorAll('#hl-groups .hl-group[data-draggable="true"]')];
  let ghost = null;
  let target = null; // { name, after }
  const clearHints = () => {
    for (const n of rows) n.classList.remove('insert-top', 'insert-bottom');
  };
  startMouseDrag(ev, el, {
    onMove: (e) => {
      if (!ghost) {
        ghost = document.createElement('div');
        ghost.className = 'hl-dragon';
        ghost.textContent = name;
        document.body.appendChild(ghost);
        el.classList.add('dragging');
      }
      ghost.style.left = `${e.clientX + 12}px`;
      ghost.style.top = `${e.clientY + 8}px`;
      clearHints();
      target = null;
      const over = document.elementFromPoint(e.clientX, e.clientY)?.closest?.('#hl-groups .hl-group');
      if (over && over !== el && over.dataset.draggable === 'true') {
        const rect = over.getBoundingClientRect();
        const after = (e.clientY - rect.top) > rect.height / 2;
        over.classList.add(after ? 'insert-bottom' : 'insert-top');
        target = { name: over.dataset.group, after };
      }
    },
    onEnd: () => {
      lib.groupDragEndedAt = Date.now();
      clearHints();
      ghost?.remove();
      el.classList.remove('dragging');
      if (target) reorderGroups(name, target.name, target.after);
      else hooks.renderLibrary(); // 落在空白处 = 次序不变,但要清掉拖拽态
    },
  });
}

/// 把 from 插到 to 的前/后,写回 settings.ui.groupOrder。默认组固定段尾,
/// 不进这个数组(写进去也会被 groupModel 挪回最后)。
function reorderGroups(from, to, after) {
  if (from === to) return;
  const order = groupModel().real.filter((g) => g !== from && g !== DEFAULT_GROUP);
  const at = order.indexOf(to);
  if (at === -1) return;
  order.splice(after ? at + 1 : at, 0, from);
  saveUiPrefs({ groupOrder: order });
  hooks.renderLibrary();
  hooks.renderHosts(); // 侧栏分组条读同一份次序
  toast(`已调整「${from}」的顺序`, 'success');
}

function dragStart(ev, host, tr) {
  // 如果当前行不在 selected 里，拖拽只针对当前行，不要强行污染 selected
  const ids = lib.selected.has(host.id) ? [...lib.selected] : [host.id];
  const rows = [...document.querySelectorAll('#hl-tbody tr[data-id]')]
    .filter((el) => ids.includes(el.dataset.id));
  let ghost = null;
  let dropGroup = null;
  let insertTarget = null; // { id: string, after: boolean }

  const clearHints = () => {
    for (const el of document.querySelectorAll('#hl-tbody tr.insert, #hl-tbody tr.insert-top, #hl-tbody tr.insert-bottom')) {
      el.classList.remove('insert', 'insert-top', 'insert-bottom');
    }
    for (const el of document.querySelectorAll('.hl-group.drop')) el.classList.remove('drop');
  };

  startMouseDrag(ev, tr, {
    onMove: (e) => {
      if (!ghost) {
        ghost = document.createElement('div');
        ghost.className = 'hl-dragon';
        ghost.textContent = ids.length > 1 ? `移动 ${ids.length} 台` : (host.name || host.host);
        document.body.appendChild(ghost);
        for (const el of rows) el.classList.add('drag');
        // 拖拽真正开始才进入拖拽态:此时不可落点分组才置灰(CSS)
        $('#modal-host-library .hl-card')?.classList.add('hl-dragging');
      }
      ghost.style.left = `${e.clientX + 14}px`;
      ghost.style.top = `${e.clientY + 10}px`;

      clearHints();
      dropGroup = null;
      insertTarget = null;

      // ① 落在左栏可接受分组 → 移动分组
      const gEl = document.elementFromPoint(e.clientX, e.clientY)?.closest?.('.hl-group');
      if (gEl && gEl.dataset.droppable === 'true') {
        gEl.classList.add('drop');
        dropGroup = gEl.dataset.group;
        return;
      }
      // ② 落在同组行 → 排序(跨组行不响应:那是"移动分组",不该混进排序)
      const overTr = document.elementFromPoint(e.clientX, e.clientY)?.closest?.('#hl-tbody tr[data-id]');
      if (overTr && overTr !== tr && !ids.includes(overTr.dataset.id)) {
        const overHost = hosts().find((h) => h.id === overTr.dataset.id);
        const srcHost = hosts().find((h) => h.id === host.id);
        // 只有同组内才允许排序 —— 组内次序才有意义,跨组会同时改分组
        if (overHost && srcHost && !lib.keyword.trim() && sameGroupForSort(overHost, srcHost)) {
          const rect = overTr.getBoundingClientRect();
          const isAfter = (e.clientY - rect.top) > (rect.height / 2);
          if (isAfter) {
            overTr.classList.add('insert-bottom');
            insertTarget = { id: overHost.id, after: true };
          } else {
            overTr.classList.add('insert-top');
            insertTarget = { id: overHost.id, after: false };
          }
        }
      }
    },
    onEnd: () => {
      lib.dragEndedAt = Date.now();
      clearHints();
      ghost?.remove();
      $('#modal-host-library .hl-card')?.classList.remove('hl-dragging');
      for (const el of rows) el.classList.remove('drag');
      if (dropGroup === '__new__') {
        // 拖到「新建分组」= 新建并移入:原地输入,提交后整批移入
        hooks.startCreate(ids);
      } else if (dropGroup !== null) {
        moveToGroup(ids, dropGroup);
      } else if (insertTarget) {
        reorderTo(ids, insertTarget.id, insertTarget.after);
      } else {
        hooks.renderLibrary();
      }
    },
  });
}

/// 排序只在"两个主机当前显示在同一个分组视图里"时成立。
/// 全部视图下也允许:此时顺序是全局顺序,拖到谁前面就插到谁前面。
function sameGroupForSort(a, b) {
  if (!lib.activeGroup) return true;
  return groupOf(a) === groupOf(b);
}

export async function moveToGroup(ids, group) {
  const before = hosts().map((h) => h.id);
  ensureCustomGroup(group);
  try {
    const r = await api('hosts:bulkUpdate', { ids, patch: { group } });
    await refreshHosts();
    hooks.renderLibrary();
    const n = r?.updated ?? ids.length;
    toast(`已移动 ${n} 台到「${group}」`, 'success');
  } catch (e) {
    lib.selected = new Set(before.filter((id) => lib.selected.has(id)));
    toast('移动失败：' + e.message, 'error');
    hooks.renderLibrary();
  }
}

async function reorderTo(ids, targetId, after = false) {
  const current = hosts().map((h) => h.id);
  const moving = ids.filter((id) => id !== targetId);
  const rest = current.filter((id) => !moving.includes(id));
  const at = rest.indexOf(targetId);
  if (at < 0) return;
  const insertIndex = after ? at + 1 : at;
  const next = [...rest.slice(0, insertIndex), ...moving, ...rest.slice(insertIndex)];
  // 乐观更新:先把本地数组排好,侧栏与弹窗一起重绘;失败再回滚
  const snapshot = state.hosts.slice();
  const byId = new Map(state.hosts.map((h) => [h.id, h]));
  state.hosts = next.map((id) => byId.get(id)).filter(Boolean);
  hooks.renderLibrary();
  try {
    await api('hosts:reorder', { orderedIds: next });
  } catch (e) {
    state.hosts = snapshot;
    hooks.renderLibrary();
    toast('保存顺序失败：' + e.message, 'error');
  }
}

/* ---------------- 批量操作 ---------------- */

export async function bulkDelete() {
  if (!lib.selected.size) return;
  const ids = [...lib.selected];
  if (!(await askConfirm(`确定删除选中的 ${ids.length} 台主机吗？此操作不可撤销。`, { title: '批量删除', okText: '删除' }))) return;
  try {
    const r = await api('hosts:bulkDelete', { ids });
    lib.selected.clear();
    toast(`已删除 ${r?.deleted ?? ids.length} 台`, 'success');
    await refreshHosts();
    hooks.renderLibrary();
  } catch (e) {
    toast('删除失败：' + e.message, 'error');
  }
}

export async function bulkTag() {
  if (!lib.selected.size) return;
  const allTags = [...new Set(hosts().flatMap((h) => h.tags || []))].filter(Boolean);
  const tagHint = allTags.length ? `\n（已有标签：${allTags.slice(0, 8).join(', ')}${allTags.length > 8 ? '…' : ''}）` : '';
  const raw = await askPrompt(
    `输入标签（逗号分隔；前缀 - 表示移除，如 -old）：${tagHint}`,
    { title: `批量标签 (已选 ${lib.selected.size} 台)`, okText: '应用' },
  );
  if (raw === null) return;
  const addTags = [];
  const removeTags = [];
  for (const part of String(raw).split(',')) {
    const t = part.trim();
    if (!t) continue;
    if (t.startsWith('-')) removeTags.push(t.slice(1).trim());
    else addTags.push(t);
  }
  if (!addTags.length && !removeTags.length) return;
  try {
    const ids = [...lib.selected];
    const r = await api('hosts:bulkUpdate', { ids, patch: { addTags, removeTags } });
    toast(`已更新 ${r?.updated ?? ids.length} 台`, 'success');
    await refreshHosts();
    hooks.renderLibrary();
  } catch (e) {
    toast('更新失败：' + e.message, 'error');
  }
}
