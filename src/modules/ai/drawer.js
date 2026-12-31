import { releaseConfirmAnchor } from './confirm-anchor.js';
import { activeAiThread, discardHolder, enqueueThreadDelete, markThreadsDeleting, persistThreadsDelete, scheduleThreadPersist, threadBusy } from './threads.js';
import { aiBridge } from './bridge.js';
import { $, api, copyText, showCtxMenu, state, toast } from '../core.js';
import { cancelExitTransition, runExitTransition } from '../core/motion.js';
import { bindGlideHighlight } from '../core/glide.js';
import { closeOverlay, openOverlay } from '../overlay-manager.js';
import { icon } from '../../shared/icons.js';
import { hostKeyOf, hostLabelOf, threadScope } from '../../shared/ai-target-state.js';
import { clearThreadLinks, connectedAiHostKeys } from '../ai-links.js';
import { filterThreads, threadExportName, threadToMarkdown } from '../../shared/ai-thread-store.js';
import { createDebouncer, runSearchDebounced } from './debounce.js';


let drawerGlide = null;

function hideAiDrawer(drawer, toggleBtn, focusTrigger) {
  drawerGlide?.hide();
  if (toggleBtn) {
    toggleBtn.setAttribute('aria-expanded', 'false');
    toggleBtn.classList.remove('active');
    if (focusTrigger && typeof toggleBtn.focus === 'function') toggleBtn.focus();
  }
  if (!drawer) return;
  runExitTransition(drawer, 'is-closing', () => {
    drawer.classList.add('hidden');
  });
}

export function isAiDrawerOpen() {
  const drawer = $('#ai-drawer');
  return !!drawer && !drawer.classList.contains('hidden') && !drawer.classList.contains('is-closing');
}


export function openAiDrawer() {
  const drawer = $('#ai-drawer');
  const toggleBtn = $('#ai-drawer-toggle');
  if (!drawer) return;
  cancelExitTransition(drawer);
  drawer.classList.remove('hidden');
  if (toggleBtn) {
    toggleBtn.setAttribute('aria-expanded', 'true');
    toggleBtn.classList.add('active');
  }
  openOverlay({
    id: 'ai-drawer',
    kind: 'popover',
    group: 'floating',
    el: drawer,
    triggers: toggleBtn ? [toggleBtn] : [],
    // 抽屉里的行菜单 / ⋯ 菜单挂在 body 的 #ctx-menu:点菜单不能把抽屉一起收掉。
    // #toasts 同理：10s 撤销 Toast 是「批量管理」流程的一部分，点「撤销」不该把
    // 抽屉连同批量底栏一起收掉（收掉后用户就看不到刚恢复的行了）。
    allowOutside: () => ['#ctx-menu', '#ctx-sub', '#toasts'],
    closeOnResize: false,
    close: ({ focusTrigger } = {}) => {
      hideAiDrawer(drawer, toggleBtn, focusTrigger);
    },
  });
  const searchInp = $('#ai-drawer-search');
  renderAiDrawer(searchInp ? searchInp.value : '');
  if (searchInp) {
    searchInp.focus();
    searchInp.select?.();
  }
}


export function closeAiDrawer({ focusToggle = false } = {}) {
  const closed = closeOverlay('ai-drawer', { focusTrigger: focusToggle });
  if (!closed) {
    hideAiDrawer($('#ai-drawer'), $('#ai-drawer-toggle'), focusToggle);
  }
}


export function toggleAiDrawer() {
  if (isAiDrawerOpen()) closeAiDrawer();
  else openAiDrawer();
}


// ── 历史抽屉：单行搜索 + 内嵌漏斗 + 行内重命名 + 批量管理 + 10s 撤销 ────────
// 搜索/筛选的纯逻辑在 shared/ai-thread-store.js（可脱离 DOM 单测），这里只做渲染与交互。
export const THREAD_FILTERS = [
  { id: 'all', label: '全部', icon: 'list', tooltip: '不筛选，按时间列出全部对话', keywords: ['all', 'qb', 'quanbu'] },
  { id: 'host', label: '当前主机', icon: 'server', tooltip: '只看与当前主机相关的对话', keywords: ['host', 'zj', 'zhuji'] },
  { id: 'chat', label: '纯对话', icon: 'messageSquare', tooltip: '只看没挂主机的纯对话', keywords: ['chat', 'duihua'] },
  { id: 'pinned', label: '已置顶', icon: 'pin', tooltip: '只看置顶的对话', keywords: ['pinned', 'zd', 'zhiding'] },
];


let drawerFilter = 'all';

export let batchMode = false;

export const batchSelected = new Set();


export function aiDrawerFilter() { return drawerFilter; }

export function isAiDrawerBatchMode() { return batchMode; }

export function aiBatchSelection() { return [...batchSelected]; }


/// 「当前主机」的命中口径：当前对话范围 ∪ AI 连接池里已连接的主机。
/// 不再混算终端标签的连接态 —— 那是另一条通道，和 AI 用不用得到这台机器无关。
function currentHostKeys() {
  const keys = new Set();
  const th = activeAiThread();
  if (th) for (const k of threadScope(th, state.hosts)) keys.add(k);
  for (const k of connectedAiHostKeys()) keys.add(k);
  return [...keys];
}


function hostLabelFor(key) {
  const h = (state.hosts || []).find((x) => hostKeyOf(x) === key);
  return (h && hostLabelOf(h)) || key;
}


/// 设置漏斗筛选（'all' 之外的任意值都会点亮漏斗图标并渲染 1 枚过滤标签）。
export function setAiDrawerFilter(filter, { rerender = true } = {}) {
  const next = THREAD_FILTERS.some((f) => f.id === filter) ? filter : 'all';
  drawerFilter = next;
  const bar = $('#ai-batch-bar');
  if (bar) bar.classList.toggle('hidden', !batchMode);
  if (rerender) renderAiDrawer($('#ai-drawer-search')?.value || '');
}


/// 漏斗菜单：单选，勾选当前项，选中即复位到「全部」也不会静默清空搜索词。
export function openDrawerFilterMenu(trigger) {
  const btn = trigger || $('#ai-drawer-filter');
  const r = btn?.getBoundingClientRect?.() || { right: 0, bottom: 0 };
  showCtxMenu(r.right - 4, r.bottom + 4, THREAD_FILTERS.map((f) => ({
    label: f.label,
    icon: f.icon,
    tooltip: f.tooltip,
    keywords: f.keywords,
    command: `ai.thread.filter.${f.id}`,
    checked: drawerFilter === f.id,
    run: () => setAiDrawerFilter(f.id),
  })), { trigger: btn, label: '筛选历史会话', searchable: false });
}


/// 进入 / 退出批量管理（进入时不预选任何会话，避免误删）。
export function setBatchMode(on) {
  batchMode = !!on;
  if (!batchMode) batchSelected.clear();
  const bar = $('#ai-batch-bar');
  if (bar) bar.classList.toggle('hidden', !batchMode);
  if (!batchMode) {
    const list = $('#ai-drawer-list');
    for (const row of list?.children || []) row.classList?.remove?.('batch');
  }
  renderAiDrawer($('#ai-drawer-search')?.value || '');
  syncBatchBar();
}


export function toggleBatchThread(id, checked) {
  if (!id) return;
  if (checked) batchSelected.add(id);
  else batchSelected.delete(id);
  syncBatchBar();
  const count = $('#ai-batch-count');
  if (count) count.textContent = `已选 ${batchSelected.size} 项`;
}


function syncBatchBar() {
  const bar = $('#ai-batch-bar');
  if (!bar) return;
  bar.classList.toggle('hidden', !batchMode);
  const count = $('#ai-batch-count');
  if (count) count.textContent = `已选 ${batchSelected.size} 项`;
  const del = $('#ai-batch-delete');
  if (del) del.disabled = batchSelected.size === 0;
}


export async function requestBatchDelete() {
  const ids = [...batchSelected];
  if (!ids.length) return 0;
  const { removed, failed } = await softDeleteThreadsWithStatus(ids, { label: '批量删除' });
  if (removed > 0) batchSelected.clear();
  else if (!failed) toast('没有可删除的对话', 'info');
  renderAiDrawer($('#ai-drawer-search')?.value || '');
  syncBatchBar();
  return removed;
}


/// 软删：经统一串行持久化队列先基于最新列表校验「至少保留 1 条」，等待后端确认删除后再提交本地移除。
/// `force` 用于用户已二次确认中止生成的忙碌会话（请求持有者会被解绑）。
function softDeleteThreadsWithStatus(ids, { label = '删除', force = false } = {}) {
  const requestedIds = (Array.isArray(ids) ? ids : [ids]).filter(Boolean);
  return enqueueThreadDelete(async () => {
    const pool = requestedIds
      .map((id) => state.aiThreads?.get(id))
      .filter(Boolean);
    const candidates = [];
    let remaining = state.aiThreads?.size || 0;
    for (const th of pool) {
      if (remaining <= 1) break;
      if (!force && threadBusy(th)) continue;
      candidates.push(th);
      remaining -= 1;
    }
    if (!candidates.length) return { removed: 0, failed: false };
    const candidateIds = candidates.map((th) => th.id);
    const releaseDeleting = markThreadsDeleting(candidateIds);
    // 确认删除后、后端 IPC 落定前即刻标定 __deleting 并递增 __clearEpoch，
    // 防止在途自动压缩完成时继续启动 Agent 回合或回填历史。
    for (const th of candidates) {
      th.__deleting = true;
      th.__clearEpoch = (th.__clearEpoch || 0) + 1;
    }
    try {
      const ok = await persistThreadsDelete(candidateIds);
      if (!ok) return { removed: 0, failed: true };
      const removed = [];
      for (const th of candidates) {
        if (state.aiThreads.size <= 1) break;
        if (state.aiThreads.get(th.id) !== th) continue;
        if (th.req) {
          discardHolder(th.req);
          th.req = null;
        }
        th.agentRun?.ctrl.abort();
        releaseConfirmAnchor(th.id);
        th.pendingConfirm = false;
        clearThreadLinks(th);
        th.containerEl?.remove?.();
        state.aiThreads.delete(th.id);
        removed.push(th);
      }
      if (!removed.length) return { removed: 0, failed: false };
      if (removed.some((th) => th.id === state.activeThreadId)) {
        const latest = [...state.aiThreads.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
        if (latest) aiBridge.switchAiThread(latest.id);
      } else {
        aiBridge.refreshThreadUi();
      }
      toast(`${label} ${removed.length} 条对话`, 'info', {
        countdown: true,
        action: {
          label: '撤销',
          run: () => {
            for (const th of removed) {
              if (state.aiThreads.has(th.id)) continue;
              th.__deleting = false;
              state.aiThreads.set(th.id, th);
              scheduleThreadPersist(th);
            }
            aiBridge.refreshThreadUi();
            renderAiDrawer($('#ai-drawer-search')?.value || '');
            toast(`已撤销，恢复 ${removed.length} 条对话`, 'success');
          },
        },
      });
      return { removed: removed.length, failed: false };
    } finally {
      for (const th of candidates) {
        if (state.aiThreads?.get(th.id) === th) th.__deleting = false;
      }
      releaseDeleting();
    }
  });
}

export async function softDeleteThreads(ids, opts) {
  const { removed } = await softDeleteThreadsWithStatus(ids, opts);
  return removed;
}


/// 导出当前会话为 Markdown（走后端保存对话框；纯 Web 预览无 IPC 时给出提示）。
export async function exportThreadMarkdown(th) {
  if (!th) return false;
  const markdown = threadToMarkdown(th);
  try {
    const res = await api('ai:threadsExport', {
      markdown,
      defaultName: threadExportName(th.title),
    });
    if (res?.path) {
      toast(`已导出到 ${res.path}`, 'success');
      return true;
    }
  } catch (e) {
    toast(`导出失败：${e?.message || e}`, 'error');
    return false;
  }
  return false;
}


/// 复制为 Markdown（不落盘，直接进剪贴板）。
export async function copyThreadMarkdown(th) {
  if (!th) return false;
  const ok = await copyText(threadToMarkdown(th));
  toast(ok ? '已复制为 Markdown' : '复制失败：剪贴板不可用', ok ? 'success' : 'error');
  return ok;
}


/// 置顶 / 取消置顶：置顶会话始终排在「已置顶」分组，且不参与上限淘汰。
export function toggleThreadPin(th) {
  if (!th) return;
  th.pinned = !th.pinned;
  scheduleThreadPersist(th);
  aiBridge.refreshThreadUi();
  renderAiDrawer($('#ai-drawer-search')?.value || '');
  toast(th.pinned ? '已置顶对话' : '已取消置顶', 'info');
}


export function renderAiDrawer(kw = '') {
  const list = $('#ai-drawer-list');
  if (!list) return;
  aiBridge.ensureDefaultAiThread();
  const allThreads = [...state.aiThreads.values()];
  // 全主机搜索：标题 / 主机名与地址 / 命令 / 正文都进 corpus，命中位置给出 1 行片段。
  const result = filterThreads(allThreads, {
    query: kw || '',
    filter: drawerFilter,
    currentKeys: currentHostKeys(),
    hosts: state.hosts || [],
    hostLabelOf,
  });
  const rows = [...result.rows].sort((a, b) => (b.thread.updatedAt || 0) - (a.thread.updatedAt || 0));

  // 抽屉头计数:筛选或搜索激活时显示「命中 / 总数」,与列表内容始终对得上。
  const countEl = $('#ai-drawer-count');
  if (countEl) {
    countEl.textContent = result.active
      ? `${rows.length} / ${result.total}`
      : String(result.total);
  }
  // 漏斗激活态 + 过滤标签（仅非「全部」时出现 1 枚）
  const filterBtn = $('#ai-drawer-filter');
  if (filterBtn) filterBtn.classList.toggle('active', drawerFilter !== 'all');
  const chip = $('#ai-drawer-filter-chip');
  const chipLabel = $('#ai-drawer-filter-chip-label');
  const activeFilter = THREAD_FILTERS.find((f) => f.id === drawerFilter) || THREAD_FILTERS[0];
  if (chip) chip.classList.toggle('hidden', drawerFilter === 'all');
  if (chipLabel) chipLabel.textContent = activeFilter.label;
  syncBatchBar();

  list.innerHTML = '';
  if (!result.total) {
    drawerGlide?.hide();
    list.innerHTML = '<div class="ai-drawer-empty">暂无对话记录</div>';
    return;
  }
  if (!rows.length) {
    drawerGlide?.hide();
    list.innerHTML = '<div class="ai-drawer-empty">未找到匹配的对话</div>';
    return;
  }

  const activeId = state.activeThreadId;
  // 四段轻分组:已置顶 / 今天 / 最近 7 天 / 更早。分组头是纯文本,不参与行交互。
  for (const [group, label] of THREAD_GROUPS) {
    const groupRows = rows.filter((r) => threadGroupOf(r.thread) === group);
    if (!groupRows.length) continue;
    const title = document.createElement('div');
    title.className = 'ai-drawer-group-title';
    title.textContent = label;
    list.appendChild(title);
    for (const r of groupRows) list.appendChild(aiBridge.buildThreadRow(r, activeId));
  }
  drawerGlide = bindGlideHighlight(list, {
    itemSelector: '.ai-drawer-row',
    insetX: 6,
    trackFocus: true,
    trackHover: true,
    hideOnLeave: true,
  });
  drawerGlide.sync({ instant: true });
}


const THREAD_GROUPS = [
  ['pinned', '已置顶'],
  ['today', '今天'],
  ['week', '最近 7 天'],
  ['older', '更早'],
];


const WEEK_MS = 7 * 24 * 60 * 60 * 1000;


/// 会话落在哪一段:置顶优先,其后按最近更新时间分今天 / 7 天内 / 更早。
export function threadGroupOf(th, now = Date.now()) {
  if (th?.pinned) return 'pinned';
  const ts = th?.updatedAt || th?.createdAt || 0;
  if (!ts) return 'older';
  if (new Date(ts).toDateString() === new Date(now).toDateString()) return 'today';
  return now - ts < WEEK_MS ? 'week' : 'older';
}


/// #ai-drawer-search 120ms 防抖:连续输入只在停顿后重绘一次列表;
/// 清空输入立即刷新(用户按退格清空时期望瞬时看到全量会话)。
const drawerSearchDebouncer = createDebouncer((value) => renderAiDrawer(value), 120);

export function scheduleDrawerSearch(raw) {
  return runSearchDebounced(drawerSearchDebouncer, (value) => renderAiDrawer(value), raw);
}


export function cancelDrawerSearch() {
  drawerSearchDebouncer.cancel();
}
