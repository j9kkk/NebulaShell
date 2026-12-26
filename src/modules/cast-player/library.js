// Asciicast 会话录像文件库：列表加载、选择、右键菜单、重命名、定位与删除。
import { icon as iconByName } from '../../shared/icons.js';
import {
  castDeleteClearsStage,
  castFileName,
  castRenameOutcome,
  formatSize,
  formatTime,
} from './timeline.js';
import { P, clearStage, el, loadRecording } from './playback.js';

export async function loadPath(path, displayName) {
  try {
    const data = await P.api('sessionLog:readCast', { path });
    if (!data) return;
    P.currentPath = path;
    loadRecording(data, displayName || path.split(/[\\/]/).pop());
  } catch (e) {
    P.core.toast(`无法读取录像：${e && e.message ? e.message : e}`, 'error');
  }
}

/// 按路径点亮列表项（重命名后旧节点已不在，只能按新路径重找）。
export function markSelected(path) {
  el('cast-list')?.querySelectorAll('.cast-item').forEach((n) => {
    n.classList.toggle('selected', n.dataset.path === path);
  });
}

function selectListItem(li, path, name) {
  markSelected(path);
  li.classList.add('selected');
  loadPath(path, name);
}

/// 在已渲染的列表里选中并加载指定路径（停止录像后自动衔接回放）。
export async function selectPath(path) {
  const list = el('cast-list');
  if (!list || !path) return false;
  const li = Array.from(list.querySelectorAll('.cast-item')).find((n) => n.dataset.path === path);
  if (!li) return false;
  list.querySelectorAll('.cast-item.selected').forEach((n) => n.classList.remove('selected'));
  li.classList.add('selected');
  const nameEl = li.querySelector('.cast-item-name');
  await loadPath(path, nameEl ? nameEl.textContent : undefined);
  return true;
}

export async function refreshList() {
  const list = el('cast-list');
  const empty = el('cast-list-empty');
  if (!list) return;
  let items = [];
  try {
    const res = await P.api('sessionLog:list');
    items = (res && res.items) || [];
  } catch (_) {
    items = [];
  }
  list.textContent = '';
  if (!items.length) {
    if (empty) empty.classList.remove('hidden');
    return;
  }
  if (empty) empty.classList.add('hidden');
  for (const item of items) list.append(castItemEl(item));
  // 列表整个重建会丢掉 .selected：按当前载入的路径复位一次，
  // 否则「正在播 A 时删/改别的录像」刷完列表 A 就丢了选中态。
  if (P.currentPath) markSelected(P.currentPath);
}

/// 单行录像项：静默态只有名字与时长/大小（0 个操作按钮），hover/focus-within
/// 才浮现轻量「⋯」；「⋯」与整行右键都走同一支 #ctx-menu 里的三项动作。
function castItemEl(item) {
  const li = document.createElement('li');
  li.className = 'cast-item';
  li.dataset.path = item.path;
  li.setAttribute('role', 'option');
  li.tabIndex = 0;
  const main = document.createElement('span');
  main.className = 'cast-item-main';
  const name = document.createElement('span');
  name.className = 'cast-item-name';
  name.textContent = item.name || '';
  name.title = item.path || '';
  const meta = document.createElement('span');
  meta.className = 'cast-item-meta muted';
  const secs = Number(item.durationSec) || 0;
  meta.textContent = `${formatTime(secs)} · ${formatSize(item.size)}`;
  main.append(name, meta);
  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'cast-item-more';
  more.title = '录像操作';
  more.setAttribute('aria-label', `录像操作：${item.name || ''}`);
  more.setAttribute('aria-haspopup', 'menu');
  more.innerHTML = iconByName('dots');
  li.append(main, more);
  const open = () => selectListItem(li, item.path, item.name);
  li.addEventListener('click', (e) => {
    if (e.target.closest?.('.cast-item-more')) return;
    open();
  });
  li.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    if (e.target !== li) return;
    e.preventDefault();
    // 阻断冒泡：否则空格打开录像后事件继续冒到 #modal-cast-player，
    // 触发弹窗级 Space → toggle() 立刻把刚加载的录像又切了播放态（抢跑）。
    e.stopPropagation();
    open();
  });
  more.addEventListener('click', (e) => {
    e.stopPropagation();
    const r = more.getBoundingClientRect();
    // 锚在按钮右下角外侧：菜单整个落在列表右边，不盖住被点的行（showCtxMenu 自己会按视口回推）
    openItemMenu(r.right + 2, r.bottom + 2, li, more);
  });
  return li;
}

/// 右键菜单入口（entry/context-menus.js 的全局 contextmenu 把 `.cast-item` 分支交给这里），
/// 与「⋯」按钮共用同一套动作定义，保证两条路径不会漂移。
export function openCastItemMenu(e, li) {
  if (!P.core || !li) return;
  openItemMenu(e.clientX, e.clientY, li);
}

function openItemMenu(x, y, li, trigger) {
  const path = li.dataset.path;
  const name = li.querySelector('.cast-item-name')?.textContent || '';
  const item = (label, icon, run, extra = {}) => ({
    label,
    icon,
    run: () => { li.classList.add('selected'); run(); },
    ...extra,
  });
  P.core.showCtxMenu(x, y, [
    item('重命名', 'pencil', () => renameItem(path, name)),
    item('在文件夹中显示', 'folderOpen', () => revealCast(path)),
    item('删除', 'trash', () => deleteItem(path, name), { danger: true }),
  ], { label: '录像操作', trigger, returnFocus: trigger });
}

/// 在文件夹中显示：复用共享底座的 revealLocalPath（后端 local:reveal），不再反向动态依赖 file-transfer.js。
async function revealCast(path) {
  try {
    if (P.core && typeof P.core.revealLocalPath === 'function') {
      await P.core.revealLocalPath(path);
      return;
    }
    await P.api('local:reveal', { path });
  } catch (e) {
    P.core.toast(`无法打开录像所在文件夹：${e && e.message ? e.message : e}`, 'error');
  }
}

/// 重命名：askPrompt 预填不含 .cast 的主名，前端先按同一规则清洗并即时校验，
/// 后端 sessionLog:renameCast 再裁决（目录穿越/同名覆盖）。成功后刷新列表、
/// 选中新路径；若正在看这段录像，标题栏文件名与内部当前路径同步更新。
async function renameItem(path, currentName) {
  const stem = String(currentName || path.split(/[\\/]/).pop() || '').replace(/\.cast$/i, '');
  const input = await P.core.askPrompt('重命名这段会话录像', {
    title: '重命名录像',
    okText: '重命名',
    value: stem,
    hint: '扩展名 .cast 会自动补齐;同名文件已存在时不会覆盖',
    validate: (v) => (castFileName(v) ? '' : '名字不能为空'),
  });
  if (input == null) return;
  const newName = castFileName(input);
  if (!newName || newName === currentName) return;
  try {
    const r = await P.api('sessionLog:renameCast', { path, newName });
    const nextPath = (r && r.path) || path;
    const finalName = (r && r.name) || newName;
    const outcome = castRenameOutcome(P.currentPath, path, nextPath);
    if (outcome.watched) {
      // 正在看这份：只把当前路径与标题栏文件名迁过去，不重载回放（否则进度被清）
      P.currentPath = outcome.currentPath;
      P.fileName = finalName;
      const tag = el('cast-player-file');
      if (tag) tag.textContent = finalName;
    }
    // 刷新列表（名字变了）；刷新后统一点亮改名后的新项，别的录像的播放态一律不动
    await refreshList();
    markSelected(outcome.selectedPath);
    P.core.toast(`已重命名为 ${finalName}`, 'success');
  } catch (e) {
    P.core.toast(`重命名失败：${e && e.message ? e.message : e}`, 'error');
  }
}

/// 删除：二次确认（danger 默认落在取消键），成功后刷新列表；若正在播放这段，
/// 立即停止、清空终端并回到空舞台提示。
async function deleteItem(path, name) {
  const ok = await P.core.askConfirm(`删除录像「${name || path}」？文件会从磁盘移除,无法恢复。`, {
    title: '删除录像',
    okText: '删除',
  });
  if (!ok) return;
  try {
    await P.api('sessionLog:deleteCast', { path });
  } catch (e) {
    P.core.toast(`删除失败：${e && e.message ? e.message : e}`, 'error');
    return;
  }
  if (castDeleteClearsStage(P.currentPath, path)) clearStage();
  await refreshList();
  P.core.toast(`已删除 ${name || path}`, 'success');
}

export async function pickLocal() {
  try {
    const path = await P.api('dialog:pickCast');
    if (!path) return;
    await loadPath(path);
  } catch (e) {
    P.core.toast(`打开文件失败：${e && e.message ? e.message : e}`, 'error');
  }
}
