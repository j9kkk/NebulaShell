import { $, api, askConfirm, closeModal, openModal, PLATFORM, state, toast } from '../core.js';
import { icon } from '../../shared/icons.js';
import { escapeHtml } from '../../shared/host-util.js';
import { fileActions, fileParent, paneSession, q } from './state.js';

let bookmarkCache = null;
let bookmarkLoading = null;
const BOOKMARK_MENU_LIMIT = 15;

function loadBookmarks(force = false) {
  if (bookmarkCache && !force) return Promise.resolve(bookmarkCache);
  if (bookmarkLoading && !force) return bookmarkLoading;
  const loading = api('bookmarks:list')
    .then((list) => { bookmarkCache = Array.isArray(list) ? list : []; return bookmarkCache; })
    .finally(() => { if (bookmarkLoading === loading) bookmarkLoading = null; });
  bookmarkLoading = loading;
  return loading;
}

const hostBookmarks = (hostId) => (bookmarkCache || []).filter((b) => b.hostId === hostId);
const lastSegment = (path) => String(path).replace(/\/+$/, '').split('/').pop() || '/';

export function isBookmarked(pane) {
  const s = paneSession(pane);
  return !!(s && pane.cwd && hostBookmarks(s.host.id).some((b) => b.path === pane.cwd));
}

/// 下拉里的书签名:别名优先,否则末级目录名;末级名重名时带上级目录区分。
export function bookmarkLabels(list) {
  const counts = new Map();
  for (const b of list) if (!b.name) counts.set(lastSegment(b.path), (counts.get(lastSegment(b.path)) || 0) + 1);
  return list.map((b) => {
    if (b.name) return b.name;
    const last = lastSegment(b.path);
    return counts.get(last) > 1 ? `${last}(${fileParent(String(b.path).replace(/\/+$/, '') || '/')})` : last;
  });
}

/// 测试观测:窗格所在主机的书签路径与 ★ 状态。
export function filePaneBookmarks(pane) {
  const s = paneSession(pane);
  return { paths: s ? hostBookmarks(s.host.id).map((b) => b.path) : [], marked: isBookmarked(pane) };
}

function refreshBookmarkButtons() {
  for (const tab of state.tabs.values()) {
    for (const pane of tab.panes.values()) if (pane.kind === 'file') renderFileBookmarks(pane);
  }
}

/// ★ 实心 = 当前目录已收藏;缓存未就绪时先拉取再画。
export function renderFileBookmarks(pane) {
  const star = q(pane, '.fp-bookmark');
  if (!star) return Promise.resolve();
  const paint = () => {
    const marked = isBookmarked(pane);
    const label = marked ? '取消收藏当前目录' : '收藏当前目录';
    star.classList.toggle('marked', marked);
    star.setAttribute('aria-pressed', String(marked));
    star.setAttribute('aria-label', label);
    star.title = label;
  };
  paint();
  return bookmarkCache ? Promise.resolve() : loadBookmarks().then(paint, () => {});
}

export async function toggleBookmark(pane) {
  const s = paneSession(pane);
  if (!s || !pane?.cwd) return toast('请先连接并打开目录', 'error');
  try {
    await loadBookmarks();
    const marked = isBookmarked(pane);
    await api(marked ? 'bookmarks:remove' : 'bookmarks:add', { hostId: s.host.id, path: pane.cwd });
    await loadBookmarks(true);
    refreshBookmarkButtons();
    toast(marked ? '已取消收藏当前目录' : '已收藏当前目录', 'success');
  } catch (e) {
    toast('保存书签失败:' + (e?.message || '未知错误'), 'error');
  }
}

/// ▾ 下拉(同步生成,读缓存):最多 15 个书签,当前目录打勾;之后是「全部书签」与「管理书签」。
export function bookmarkMenuItems(pane) {
  const s = paneSession(pane);
  if (!s) return [{ label: '未连接主机', disabled: true, reason: '请先连接并打开目录' }];
  if (!bookmarkCache) {
    loadBookmarks().catch(() => {});
    return [{ label: '正在读取书签…', disabled: true, reason: '稍后再打开' }];
  }
  const list = hostBookmarks(s.host.id);
  const shown = list.slice(0, BOOKMARK_MENU_LIMIT);
  const labels = bookmarkLabels(shown);
  const items = shown.map((b, i) => ({
    label: labels[i],
    icon: 'star',
    title: b.path,
    tooltip: b.path,
    keywords: ['bookmark', 'sc', 'shoucang'],
    checked: b.path === pane.cwd,
    run: () => fileActions.loadFileDir?.(pane, b.path),
  }));
  if (!items.length) items.push({ label: '还没有书签', disabled: true, reason: '点星标按钮收藏当前目录' });
  items.push('-');
  if (list.length > BOOKMARK_MENU_LIMIT) {
    items.push({
      label: `全部书签(${list.length})…`, icon: 'list', tooltip: '打开书签管理查看全部',
      keywords: ['bookmarks','all','qb','quanbu'], run: () => openBookmarkManager(pane),
    });
  }
  items.push({
    label: '管理书签…', icon: 'squarePen', tooltip: '改名、排序或删除本主机的书签',
    keywords: ['manage bookmarks','gl','guanli'],
    disabled: !list.length, reason: '还没有书签', run: () => openBookmarkManager(pane),
  });
  return items;
}

/// 打开「新建文件夹」输入行:工具栏按钮、⋯ 菜单与文件右键共用这一份实现,
/// 避免同一个动作在三个入口各写一遍(行为漂移的来源)。

let managerPane = null;

export function openBookmarkManager(pane) {
  const s = paneSession(pane);
  if (!s) return toast('请先连接并打开目录', 'error');
  if (!openBookmarkManager.bound) {
    openBookmarkManager.bound = true;
    $('#bm-filter').addEventListener('input', renderBookmarkManager);
    $('#btn-bm-done').addEventListener('click', () => closeModal('#modal-bookmarks'));
  }
  managerPane = pane;
  $('#bm-host').textContent = `${s.host.name} · ${s.host.username}@${s.host.host}`;
  $('#bm-filter').value = '';
  // 打开时重新拉取:先画缓存,拿到最新列表后重画
  loadBookmarks(true).then(() => { refreshBookmarkButtons(); renderBookmarkManager(); }, () => {});
  renderBookmarkManager();
  openModal('#modal-bookmarks');
  $('#bm-filter').focus();
}

async function afterBookmarkChange() {
  await loadBookmarks(true);
  refreshBookmarkButtons();
  renderBookmarkManager();
}

function renderBookmarkManager() {
  const box = $('#bm-list');
  const s = managerPane && paneSession(managerPane);
  if (!box) return;
  box.innerHTML = '';
  if (!s) { box.innerHTML = '<div class="file-empty">主机已断开</div>'; return; }
  const all = hostBookmarks(s.host.id);
  const kw = $('#bm-filter').value.trim().toLowerCase();
  const list = kw ? all.filter((b) => `${b.path} ${b.name || ''}`.toLowerCase().includes(kw)) : all;
  if (!list.length) { box.innerHTML = `<div class="file-empty">${all.length ? '没有匹配的书签' : '还没有书签'}</div>`; return; }
  for (const b of list) {
    const index = all.indexOf(b);
    const row = document.createElement('div');
    row.className = 'bm-row';
    row.innerHTML = '<input class="inp bm-name" type="text" maxlength="64" spellcheck="false" autocomplete="off" />'
      + '<span class="bm-path"></span>'
      + `<button class="btn icon bm-up" type="button">${icon('arrowUp')}</button>`
      + `<button class="btn icon bm-down" type="button">${icon('arrowDown')}</button>`
      + `<button class="btn icon bm-del" type="button" title="删除书签" aria-label="删除书签">${icon('trash')}</button>`;
    const name = row.querySelector('.bm-name');
    name.value = b.name || '';
    name.placeholder = `别名(默认 ${lastSegment(b.path)})`;
    name.setAttribute('aria-label', `${b.path} 的别名`);
    const pathEl = row.querySelector('.bm-path');
    pathEl.textContent = b.path;
    pathEl.title = b.path;
    name.addEventListener('change', async () => {
      if (name.value.trim() === (b.name || '')) return;
      try {
        await api('bookmarks:update', { hostId: s.host.id, path: b.path, name: name.value });
        await afterBookmarkChange();
      } catch (e) {
        name.value = b.name || '';
        toast('保存书签失败:' + (e?.message || '未知错误'), 'error');
      }
    });
    name.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); name.blur(); } });
    const up = row.querySelector('.bm-up');
    const down = row.querySelector('.bm-down');
    // 过滤时位置关系不完整,不允许调整顺序
    up.disabled = !!kw || index === 0;
    down.disabled = !!kw || index === all.length - 1;
    up.title = kw ? '清空过滤后才能调整顺序' : '上移';
    down.title = kw ? '清空过滤后才能调整顺序' : '下移';
    up.setAttribute('aria-label', '上移');
    down.setAttribute('aria-label', '下移');
    const move = async (delta) => {
      const order = all.map((x) => x.path);
      const [moved] = order.splice(index, 1);
      order.splice(index + delta, 0, moved);
      try {
        await api('bookmarks:reorder', { hostId: s.host.id, paths: order });
        await afterBookmarkChange();
        const rows = [...box.querySelectorAll('.bm-row')];
        rows[index + delta]?.querySelector(delta < 0 ? '.bm-up:not(:disabled)' : '.bm-down:not(:disabled)')?.focus();
      } catch (e) {
        toast('调整书签顺序失败:' + (e?.message || '未知错误'), 'error');
      }
    };
    up.addEventListener('click', () => move(-1));
    down.addEventListener('click', () => move(1));
    row.querySelector('.bm-del').addEventListener('click', async () => {
      try {
        await api('bookmarks:remove', { hostId: s.host.id, path: b.path });
        await afterBookmarkChange();
      } catch (e) {
        toast('删除书签失败:' + (e?.message || '未知错误'), 'error');
      }
    });
    box.appendChild(row);
  }
}

/* ---------------- 上传(队列快照 + 任务中心) ---------------- */
