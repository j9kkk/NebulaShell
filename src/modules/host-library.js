// 主机库:百台级批量管理弹窗(薄门面)。
//
// 为什么单独做一个弹窗而不是把多选塞进侧栏:侧栏 264px,行的点击语义已经是
// "左键连接 / 中键新标签连接 / 右键菜单"三种,再叠一个多选模式是明确的 bug
// 温床;而批量改分组/打标签/删除是低频但要横向空间的活。职责拆开:
// 侧栏负责快速访问,主机库负责库管理。
//
// 本模块不从 hosts.js 取渲染函数:hosts.js 的 vm 单测依赖映射只有
// core/terminal/icons 三项,给它加 import 会直接 link 失败。这里反向
// import hosts.js 是安全的(方向是 新模块 → 旧模块)。
//
// 拆分(Batch 4 收尾):1006 行单文件按职责拆为 host-library/ 子模块 ——
//   state.js   共享状态(选中/活动分组/搜索词/拖拽时间戳/编辑会话)+ 派生模型
//   view.js    分组左栏 / 主机表格 / 空态 / 批量条渲染 + 搜索防抖 + 行内星标
//   editing.js 分组原地新建/重命名/删除状态机
//   actions.js 拖拽(行排序/拖入分组/分组排序)、批量移动/删除/打标签、星标
// 本门面保留 openHostLibrary / bindHostLibrary 两个原导出签名,并经
// configureHostLibraryEditing / configureHostLibraryActions 注入渲染与编辑回调,
// 保证子模块依赖单向、无循环依赖。

import { $, bindMenuButton, closeModal, openModal, setModalEscapeHandler, toast } from './core.js';
import { bindGlideHighlight } from './core/glide.js';
import { openHostModal, renderHosts } from './hosts.js';
import { openExportDialog, openImportDialog } from './transfer.js';
import { connectHost } from './terminal.js';
import { filterRows, groupModel, hosts, lib } from './host-library/state.js';
import { cancelEdit, configureHostLibraryEditing, startCreate } from './host-library/editing.js';
import { bulkDelete, bulkTag, configureHostLibraryActions, moveToGroup } from './host-library/actions.js';
import { cancelSearchDebounce, flushSearchRender, renderGroups as renderGroupsView, renderLibrary as renderLibraryView, scheduleSearchRender } from './host-library/view.js';
import { isImeKeydown } from '../shared/ime.js';

let hlGroupsGlide = null;
function ensureHlGroupsGlide() {
  const box = $('#hl-groups');
  if (!box) return null;
  hlGroupsGlide = bindGlideHighlight(box, {
    itemSelector: '.hl-group',
    activeSelector: '.hl-group.on',
    excludeSelector: '.hl-group-edit, [data-droppable="false"]',
    insetX: 8,
  });
  return hlGroupsGlide;
}

function syncHlGroupsGlide(opts) {
  const box = $('#hl-groups');
  if (!box) return;
  const ctrl = ensureHlGroupsGlide();
  const active = [...(box.children || [])].find(
    (c) => c?.classList?.contains?.('hl-group')
      && c.classList.contains('on')
      && !c.classList.contains('hl-group-edit')
      && c.dataset?.droppable !== 'false',
  );
  if (active) ctrl?.sync(opts);
  else ctrl?.hide();
}

function renderGroups() {
  renderGroupsView();
  syncHlGroupsGlide();
}

export function renderLibrary() {
  renderLibraryView();
  syncHlGroupsGlide();
}

// 注入回调:editing / actions 需要重绘与开始编辑,但不能反向 import view / editing(会成环)
configureHostLibraryEditing({ renderLibrary, renderGroups, moveToGroup });
configureHostLibraryActions({ startCreate, renderLibrary, renderHosts });

export function openHostLibrary() {
  lib.selected = new Set();
  lib.activeGroup = '';
  lib.keyword = '';
  cancelSearchDebounce();
  lib.editing = null; // 上次可能带着未完成的编辑直接关了弹窗
  const card = $('#modal-host-library');
  if (!card) return;
  const inp = $('#hl-search');
  if (inp) inp.value = '';
  ensureHlGroupsGlide();
  renderLibrary();
  openModal('#modal-host-library');
  syncHlGroupsGlide({ instant: true });
  inp?.focus();
}

let boundToCard = false;
export function bindHostLibrary() {
  if (boundToCard) return;
  const card = $('#modal-host-library');
  if (!card) return;
  boundToCard = true;
  ensureHlGroupsGlide();
  $('#hl-groups')?.addEventListener('click', () => syncHlGroupsGlide());

  $('#hl-search')?.addEventListener('input', (e) => {
    lib.keyword = e.target.value;
    if (!String(lib.keyword || '').trim()) flushSearchRender();
    else scheduleSearchRender();
  });
  $('#hl-search')?.addEventListener('keydown', (e) => {
    if (isImeKeydown(e)) return;
    if (e.key !== 'Enter') return;
    e.preventDefault?.();
    flushSearchRender();
  });
  $('#hl-search-clear')?.addEventListener('click', () => {
    lib.keyword = '';
    const inp = $('#hl-search');
    if (inp) { inp.value = ''; inp.focus(); }
    flushSearchRender();
  });
  $('#hl-close')?.addEventListener('click', () => closeModal('#modal-host-library'));

  // Esc 分层:编辑中 → 取消编辑;有选择 → 清空选择;都否则交给 core 关闭弹窗。
  // core 在 document 捕获阶段拦 Esc,这里的 handler 返回 true 即视为已消化。
  setModalEscapeHandler(card, () => {
    if (lib.editing) { cancelEdit(); return true; }
    if (lib.selected.size) { lib.selected.clear(); renderLibrary(); return true; }
    return false;
  });

  $('#hl-check-all')?.addEventListener('click', () => {
    const rows = filterRows();
    const all = rows.length > 0 && rows.every((h) => lib.selected.has(h.id));
    if (all) for (const h of rows) lib.selected.delete(h.id);
    else for (const h of rows) lib.selected.add(h.id);
    renderLibrary();
  });
  $('#hl-cancel-sel')?.addEventListener('click', () => {
    lib.selected.clear();
    renderLibrary();
  });

  // 批量移动下拉菜单(只列真实分组;云厂商组与视图不是目录)
  bindMenuButton($('#hl-bulk-move'), () => {
    if (!lib.selected.size) return [];
    const ids = [...lib.selected];
    const items = groupModel().real.map((g) => ({
      label: g,
      icon: 'folder',
      run: () => moveToGroup(ids, g),
    }));
    if (items.length) items.push('-');
    items.push({
      label: '新建分组并移入…',
      icon: 'plus',
      // run 在 closeCtxMenu 恢复焦点后的微任务里执行,原地输入框聚焦安全
      run: () => startCreate(ids),
    });
    return items;
  }, { label: '移动到分组' });

  // 批量连接
  $('#hl-bulk-connect')?.addEventListener('click', () => {
    if (!lib.selected.size) return;
    const ids = [...lib.selected];
    closeModal('#modal-host-library');
    for (const id of ids) {
      connectHost(id, null, { newTab: true });
    }
    toast(`已在新标签打开 ${ids.length} 台主机连接`, 'success');
  });

  $('#hl-bulk-tag')?.addEventListener('click', bulkTag);
  $('#hl-bulk-del')?.addEventListener('click', bulkDelete);
  // 库级动作收在工具栏右侧(搜索旁),底部只留提示。
  // 直接调 transfer.js 而不是 executeCommand:后者会先过 commands.js 的模态守卫,
  // 顶层弹窗是主机库时命令被判禁用并静默 return false —— 这正是按钮"点了没反应"的原因。
  // 范围在入口决定:导出全部 / 导出所选。两者都不经过 commands.js 的模态守卫
  // (那条路径会把命令判为禁用并静默 return,本页按钮曾经因此完全没反应)。
  // 范围在卡内可改(设计 D2):这里只给默认值 —— 有勾选用勾选,有筛选用筛选,否则全部
  $('#hl-import')?.addEventListener('click', () => openImportDialog());
  $('#hl-export')?.addEventListener('click', () => {
    const ids = [...lib.selected];
    const filteredIds = filterRows().map((h) => h.id);
    const scope = ids.length ? 'ids' : filteredIds.length !== hosts().length ? 'filtered' : 'all';
    openExportDialog({ scope, ids, filteredIds });
  });
  $('#hl-new-host')?.addEventListener('click', () => openHostModal(null));

  // 主机保存/删除后,若弹窗开着就刷新
  document.addEventListener('nebula:hosts-changed', () => {
    if ($('#modal-host-library')?.classList.contains('hidden') === false) renderLibrary();
  });
}

