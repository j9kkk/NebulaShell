import { batchMode, batchSelected, closeAiDrawer, copyThreadMarkdown, exportThreadMarkdown, renderAiDrawer, setBatchMode, softDeleteThreads, toggleBatchThread, toggleThreadPin } from './drawer.js';
import { formatThreadTime } from './thread-empty.js';
import { renameAiThread, requestClearAiThread, requestDeleteAiThread } from './thread-ui.js';
import { activeAiThread, threadBusy } from './threads.js';
import { aiBridge } from './bridge.js';
import { $, showCtxMenu, state, toast } from '../core.js';
import { icon } from '../../shared/icons.js';
import { ctxSections } from '../../shared/menu-spec.js';
import { escapeHtml } from '../../shared/host-util.js';
import { hostKeyOf, hostLabelOf, scopeSummary, threadScope } from '../../shared/ai-target-state.js';
import { connectedAiHostKeys } from '../ai-links.js';
import { threadEntriesOf, threadMessageCount } from '../../shared/ai-thread-store.js';


/// 单行会话(无外框紧凑行)。常态 0 颗按钮;悬浮/聚焦时右侧才露一颗 ⋯;
/// 批量管理时行首露复选框(走全局暗色复选框规范,不留原生白块)。
export function buildThreadRow({ thread: th, snippet }, activeId) {
  const isActive = th.id === activeId;
  const isBusy = !!threadBusy(th);
  const isUnread = !!th.unread;
  const msgCount = threadMessageCount(th);

  const row = document.createElement('div');
  row.className = 'ai-drawer-row' + (isActive ? ' active' : '') + (isBusy ? ' busy' : '')
    + (isUnread ? ' unread' : '') + (batchMode ? ' batch' : '');
  row.dataset.threadId = th.id;
  row.tabIndex = 0;
  row.setAttribute('role', 'listitem');
  row.title = `${th.title || '新对话'}\n点击切换到此对话,右键或 ⋯ 打开操作菜单`;

  if (batchMode) {
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.className = 'ai-drawer-row-check';
    check.checked = batchSelected.has(th.id);
    check.setAttribute('aria-label', `选择对话 ${th.title || '新对话'}`);
    check.addEventListener('change', (e) => {
      e.stopPropagation?.();
      toggleBatchThread(th.id, !!check.checked);
    });
    row.appendChild(check);
  }

  const body = document.createElement('div');
  body.className = 'ai-drawer-row-body';
  const top = document.createElement('div');
  top.className = 'ai-drawer-row-top';
  top.innerHTML = (th.pinned ? `<span class="ai-drawer-pin" title="已置顶">${icon('pin', { size: 11 })}</span>` : '')
    + `<span class="ai-drawer-row-title">${escapeHtml(th.title || '新对话')}</span>`
    + scopeTagHtml(th, msgCount);
  body.appendChild(top);

  // 命中片段：1 行省略 + <mark> 高亮命中词（只在这条会话里第一次命中的位置取片段）
  if (snippet && snippet.match) {
    const snip = document.createElement('div');
    snip.className = 'ai-drawer-row-snippet';
    snip.innerHTML = `${escapeHtml(snippet.before)}<mark>${escapeHtml(snippet.match)}</mark>${escapeHtml(snippet.after)}`;
    body.appendChild(snip);
  }

  const meta = document.createElement('div');
  meta.className = 'ai-drawer-row-meta';
  const metaText = document.createElement('span');
  metaText.className = 'ai-drawer-row-meta-text';
  metaText.textContent = `${msgCount} 条对话 · ${formatThreadTime(th.updatedAt)}` + (isBusy ? ' · 生成中…' : (isUnread ? ' · 新回复' : ''));
  meta.appendChild(metaText);
  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'ai-drawer-row-more';
  more.title = '会话操作';
  more.setAttribute('aria-label', '会话操作');
  more.innerHTML = icon('dots', { size: 13 });
  meta.appendChild(more);

  body.appendChild(meta);
  row.appendChild(body);

  const openMenu = (event) => {
    event?.stopPropagation?.();
    event?.preventDefault?.();
    row.classList.add('menu-open');
    const r = (event?.currentTarget || row).getBoundingClientRect?.() || { right: 0, bottom: 0 };
    openThreadRowMenu(th, r.right - 4, r.bottom + 4, more, () => row.classList.remove('menu-open'), row);
  };
  more.addEventListener('click', openMenu);
  row.addEventListener('contextmenu', openMenu);
  more.addEventListener('click', (e) => e.stopPropagation());

  const activate = () => {
    aiBridge.switchAiThread(th.id);
    closeAiDrawer();
    $('#ai-input')?.focus();
  };
  row.addEventListener('click', (e) => {
    if (e.target?.closest?.('.ai-drawer-row-more, .ai-drawer-row-check')) return;
    if (batchMode) {
      toggleBatchThread(th.id, !batchSelected.has(th.id));
      renderAiDrawer($('#ai-drawer-search')?.value || '');
      return;
    }
    activate();
  });
  row.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      activate();
    }
  });
  return row;
}


/// 行内范围标签:纯对话 / 单主机名 / 「首台 +N」+ 三色状态点。无外框、极轻。
/// 连接态只认 AI 连接池 —— 历史对话的范围是授权记录，和终端标签开不开无关。
function scopeTagHtml(th, msgCount) {
  const sc = threadScope(th, state.hosts);
  if (!sc.length) return '<span class="ai-drawer-host-tag chat"><span class="t">纯对话</span></span>';
  const connectedKeys = new Set(connectedAiHostKeys());
  const isConn = (k) => connectedKeys.has(k);
  if (sc.length === 1) {
    const hName = scopeSummary(sc, state.hosts).label || th.hostName || sc[0];
    return `<span class="ai-drawer-host-tag" title="主机范围: ${escapeHtml(hName)}"><span class="dot ${isConn(sc[0]) ? 'connected' : 'idle'}"></span><span class="t">${escapeHtml(hName)}</span></span>`;
  }
  // 多机：首台 +N；状态点按整体连接态三色（全连绿 / 部分黄 / 全断灰）
  const firstKey = sc[0];
  const firstHost = (state.hosts || []).find((h) => hostKeyOf(h) === firstKey);
  const firstName = (firstHost && (hostLabelOf(firstHost) || firstHost.name)) || th.hostName || firstKey;
  const joined = sc.filter(isConn).length;
  const dotCls = joined === sc.length ? 'connected' : (joined > 0 ? 'warn' : 'idle');
  const label = `${escapeHtml(firstName)} +${sc.length - 1}`;
  const fullNames = sc.map((k) => {
    const h = (state.hosts || []).find((x) => hostKeyOf(x) === k);
    return (h && (hostLabelOf(h) || h.name)) || k;
  }).join('、');
  return `<span class="ai-drawer-host-tag multi" title="主机范围: ${escapeHtml(fullNames)}"><span class="dot ${dotCls}"></span><span class="t">${label}</span></span>`;
}


/// 会话行统一菜单(右键与 ⋯ 共用):按 5 组顺序排 —— ① 常用编辑(置顶/重命名)
/// → ② 文件操作(导出) → ④ 复制/移动(复制为 Markdown) → ⑤ 高级/危险(清空/删除)。
function openThreadRowMenu(th, x, y, trigger, onClosed, row = null) {
  const active = th.id === state.activeThreadId;
  showCtxMenu(x, y, ctxSections([
    [
      {
        label: th.pinned ? '取消置顶' : '置顶对话',
        icon: 'pin',
        tooltip: th.pinned ? '取消置顶,回到时间序' : '固定到历史列表顶部',
        keywords: ['pin', 'top', 'zd', 'zhiding'],
        command: 'ai.thread.pin',
        run: () => toggleThreadPin(th),
      },
      {
        label: '重命名',
        icon: 'pencil',
        tooltip: '在行内直接改名',
        keywords: ['rename', 'cmm', 'chongmingming'],
        command: 'ai.thread.rename',
        run: () => renameThreadInline(th, row),
      },
    ],
    [
      {
        label: '导出 Markdown…',
        icon: 'export',
        tooltip: '把这段对话存成 .md 文件',
        keywords: ['export', 'markdown', 'md', 'dc', 'daochu'],
        command: 'ai.thread.exportMd',
        run: () => exportThreadMarkdown(th),
      },
    ],
    [
      {
        label: '复制为 Markdown',
        icon: 'clipboard',
        tooltip: '把这段对话按 Markdown 复制到剪贴板',
        keywords: ['copy', 'markdown', 'md', 'fz', 'fuzhi'],
        command: 'ai.thread.copyMd',
        run: () => copyThreadMarkdown(th),
      },
    ],
    [
      {
        label: '清空当前对话',
        icon: 'eraser',
        tooltip: '清空消息但保留这个对话(可撤销)',
        keywords: ['clear', 'reset', 'qc', 'qingkong'],
        command: 'ai.thread.clear',
        disabled: !active,
        reason: '只能清空当前活动对话',
        run: () => (active ? requestClearAiThread() : null),
      },
      {
        label: '删除对话',
        icon: 'trash',
        danger: true,
        tooltip: '删除这个对话(10 秒内可撤销)',
        keywords: ['delete', 'remove', 'sc', 'shanchu'],
        command: 'ai.thread.delete',
        run: () => requestDeleteAiThread(th.id),
      },
    ],
  ]), {
    trigger,
    label: '会话菜单',
    // 菜单不管怎么关(选项 / 点外 / Esc)都要把行的 .menu-open 复位:
    // 只监听 pointerdown 会让 Esc 关掉的菜单留下一颗常驻的 ⋯ 钮。
    onClose: () => onClosed?.(),
  });
}


/// 行内就地重命名：标题变成 <input>，Enter 保存 / Esc 取消 / 失焦即保存。
function renameThreadInline(th, row = null) {
  const host = row || findDrawerRow(th.id);
  const titleEl = host?.querySelector?.('.ai-drawer-row-title');
  if (!host || !titleEl || typeof document === 'undefined') {
    renameAiThread(th.id, th.title || '新对话');
    return false;
  }
  const doc = host.ownerDocument || document;
  const input = doc.createElement('input');
  input.type = 'text';
  input.className = 'ai-drawer-rename-inp';
  input.value = th.title || '';
  titleEl.classList?.add?.('hidden');
  titleEl.parentNode?.insertBefore?.(input, titleEl);
  // 行上的 keydown 是「Enter/空格 = 打开会话」，重命名输入框的 Enter 若冒泡上去
  // 就会在保存标题的同时切走会话并关掉抽屉 —— 这里必须阻断冒泡。
  // finish 也必须幂等：Enter 后 remove() 会同步触发 blur，blur 再调一次 finish
  // 会在已经脱离文档的 input 上重复 remove()（Chromium 抛 NotFoundError）。
  let done = false;
  const finish = (save) => {
    if (done) return;
    done = true;
    const next = String(input.value || '').trim();
    input.remove?.();
    titleEl.classList?.remove?.('hidden');
    if (save && next && next !== th.title) renameAiThread(th.id, next);
    else renderAiDrawer($('#ai-drawer-search')?.value || '');
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation?.(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation?.(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
  // 菜单关闭会把焦点还给触发器：等这一帧过去再抢回输入框，否则刚出现就失去焦点。
  const focusNow = () => { input.focus?.(); input.select?.(); };
  if (typeof setTimeout === 'function') setTimeout(focusNow, 0);
  else focusNow();
  return true;
}


function findDrawerRow(id) {
  const list = $('#ai-drawer-list');
  for (const node of list?.children || []) {
    if (node?.dataset?.threadId === id) return node;
  }
  return null;
}


/// 抽屉头 ⋯ 菜单:批量管理 / 清理空对话 / 清空当前对话 / 清空非置顶历史。
export function openDrawerMoreMenu(trigger) {
  const btn = trigger || $('#ai-drawer-more');
  const r = btn?.getBoundingClientRect?.() || { right: 0, bottom: 0 };
  // 禁用态必须与真正会删的集合一致:活动会话不会被清理,就不能把它算成「可清理」,
  // 否则按钮可点、点完只弹一句「没有可清理的空对话」。
  const act = activeAiThread();
  const victimsOf = (pred) => [...state.aiThreads.values()]
    .filter((th) => th !== act && !threadBusy(th) && pred(th));
  const emptyCount = victimsOf((th) => !th.history?.length && !threadEntriesOf(th).length).length;
  const unpinnedCount = victimsOf((th) => !th.pinned).length;
  showCtxMenu(r.right - 4, r.bottom + 4, ctxSections([
    // ① 常用编辑:批量管理是这一层唯一的非破坏动作
    [
      {
        label: batchMode ? '退出批量管理' : '批量管理',
        icon: 'listChecks',
        tooltip: '勾选多条对话后一次删除',
        keywords: ['batch','pl','piliang'],
        command: 'ai.thread.batch',
        run: () => setBatchMode(!batchMode),
      },
    ],
    // ⑤ 高级/危险:清理类一律置底,不可用项给出原因
    [
      {
        label: '清理空对话',
        icon: 'broom',
        tooltip: '删掉没有任何消息的对话(活动对话除外)',
        keywords: ['purge', 'empty', 'ql', 'qingli'],
        command: 'ai.thread.purgeEmpty',
        disabled: emptyCount === 0,
        reason: '没有可清理的空对话',
        run: () => purgeEmptyThreads(),
      },
      {
        label: '清空当前对话',
        icon: 'eraser',
        tooltip: '清空消息但保留这个对话(可撤销)',
        keywords: ['clear', 'reset', 'qc', 'qingkong'],
        command: 'ai.thread.clear',
        run: () => requestClearAiThread(),
      },
      {
        label: '清空非置顶历史',
        icon: 'trash',
        danger: true,
        tooltip: '删除全部未置顶的对话(可撤销)',
        keywords: ['purge', 'unpinned', 'ql', 'qingli'],
        command: 'ai.thread.purgeUnpinned',
        disabled: unpinnedCount === 0,
        reason: '没有可清理的非置顶对话',
        run: () => purgeUnpinnedThreads(),
      },
    ],
  ]), { trigger: btn, label: '更多管理操作' });
}


async function purgeEmptyThreads() {
  const act = activeAiThread();
  const victims = [...state.aiThreads.values()]
    .filter((th) => th !== act && !th.history?.length && !threadEntriesOf(th).length && !threadBusy(th))
    .map((th) => th.id);
  if (!victims.length) return toast('没有可清理的空对话', 'info');
  // 软删自己会弹带 10s 倒计时与「撤销」的 Toast，这里不再补第二条，避免双 Toast 叠压。
  await softDeleteThreads(victims, { label: '已清理' });
  renderAiDrawer($('#ai-drawer-search')?.value || '');
}


async function purgeUnpinnedThreads() {
  const act = activeAiThread();
  const victims = [...state.aiThreads.values()]
    .filter((th) => th !== act && !th.pinned && !threadBusy(th))
    .map((th) => th.id);
  if (!victims.length) return toast('没有可清理的非置顶对话', 'info');
  await softDeleteThreads(victims, { label: '已清空' });
  renderAiDrawer($('#ai-drawer-search')?.value || '');
}
