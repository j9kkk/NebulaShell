import { $, api, PLATFORM, state, toast } from '../core.js';
import { icon } from '../../shared/icons.js';
import { fmtDateTime, fmtMtime, fmtSize } from '../../shared/format.js';
import { fileActions, fileParent, paneSnapshot, q, remoteEntryPath } from './state.js';
import { renderFileBookmarks } from './bookmarks.js';

export function renderFilePane(pane) {
  if (!pane || !pane.el) return;
  pane.el.classList.toggle('stale', !!pane.stale);
  renderFileList(pane);
  renderFileNav(pane);
  renderFileStaleBar(pane);
  renderFileBookmarks(pane).catch(() => {});
}

function renderFileStaleBar(pane) {
  const bar = q(pane, '.file-stale-bar');
  if (!bar) return;
  bar.classList.toggle('hidden', !pane.stale);
  if (!pane.stale) return;
  const text = q(pane, '.file-stale-text');
  if (text) text.textContent = pane.staleReason || '连接已断开 — 重连后自动恢复';
  const btn = q(pane, '.fp-reconnect');
  if (btn) { btn.disabled = false; btn.title = '重新连接当前标签主机'; }
}

function renderFileNav(pane) {
  const back = q(pane, '.fp-back');
  const fwd = q(pane, '.fp-forward');
  const up = q(pane, '.fp-up');
  if (!back || !fwd || !up) return;
  back.disabled = pane.loading || pane.histIdx <= 0;
  fwd.disabled = pane.loading || pane.histIdx < 0 || pane.histIdx >= pane.hist.length - 1;
  up.disabled = pane.loading || !pane.cwd || fileParent(pane.cwd) === pane.cwd;
  back.title = pane.histIdx > 0 ? `后退到 ${pane.hist[pane.histIdx - 1]}` : '后退(没有更早的目录)';
  fwd.title = pane.histIdx >= 0 && pane.histIdx < pane.hist.length - 1 ? `前进到 ${pane.hist[pane.histIdx + 1]}` : '前进(没有更晚的目录)';
  up.title = pane.cwd ? `上一级:${fileParent(pane.cwd)}` : '上一级';
}

/// OS 原生选择修饰键:macOS 只认 Cmd(metaKey),Windows/Linux 只认 Ctrl(ctrlKey)。
/// 混用(例如 Linux 上按 Win 键)不触发多选,避免与系统快捷键冲突。

export function hasSelectionModifier(e) {
  if (!e) return false;
  return PLATFORM === 'darwin' ? !!e.metaKey : !!e.ctrlKey;
}

/// 多选:单击=单选;OS Mod+单击=切换;Shift+单击=区间(锚点为上次非修饰选择);
/// OS Mod+Shift+单击=在现有选中集上追加区间。
export function selectEntries(pane, en, idx, e) {
  const set = selectionSet(pane);
  const names = [...set];
  const mod = hasSelectionModifier(e);
  const shift = !!(e && e.shiftKey);
  if (shift && pane.anchorIdx != null) {
    const [a, b] = [Math.min(pane.anchorIdx, idx), Math.max(pane.anchorIdx, idx)];
    const range = pane.entries.slice(a, b + 1).map((x) => x.name);
    pane.selectedNames = mod ? [...new Set([...names, ...range])] : range;
  } else if (shift) {
    // 尚无锚点(如刚打开目录):Shift+单击先建立锚点并单选该项
    pane.selectedNames = [en.name];
    pane.anchorIdx = idx;
  } else if (mod) {
    pane.selectedNames = set.has(en.name) ? names.filter((n) => n !== en.name) : [...names, en.name];
    pane.anchorIdx = idx;
  } else {
    pane.selectedNames = [en.name];
    pane.anchorIdx = idx;
  }
  pane.cursorIdx = idx;
  syncFileSelection(pane);
}

export function selectAllEntries(pane) {
  if (!pane) return;
  pane.selectedNames = pane.entries.map((x) => x.name);
  pane.anchorIdx = null;
  pane.cursorIdx = null;
  syncFileSelection(pane);
}

/// 焦点交回列表容器(不滚动复位),让 Esc / 方向键 / Shift 多选等键盘操作立刻生效。
export function focusFileList(pane) {
  q(pane, '.file-list')?.focus?.({ preventScroll: true });
}

/// 清空选区(点空白 / Esc / 全不选共用),同时复位锚点与键盘游标。
export function clearFileSelection(pane) {
  if (!pane) return;
  pane.selectedNames = [];
  pane.anchorIdx = null;
  pane.cursorIdx = null;
  syncFileSelection(pane);
}

/// 键盘移动选中(↑/↓,Shift 连续扩选):没有游标时按当前选区推断起点。
export function moveFileSelection(pane, delta, shift = false) {
  if (!pane) return;
  const entries = pane.entries || [];
  const n = entries.length;
  if (!n) return;
  let cur = Number.isInteger(pane.cursorIdx) && pane.cursorIdx >= 0 && pane.cursorIdx < n
    ? pane.cursorIdx : -1;
  if (cur < 0) {
    const sel = selectionSet(pane);
    const found = entries.findIndex((x) => sel.has(x.name));
    cur = found >= 0 ? found : (delta > 0 ? -1 : n);
  }
  const next = Math.max(0, Math.min(n - 1, cur + delta));
  if (shift) {
    const anchor = Number.isInteger(pane.anchorIdx) && pane.anchorIdx >= 0 && pane.anchorIdx < n
      ? pane.anchorIdx : (cur >= 0 && cur < n ? cur : next);
    const [a, b] = [Math.min(anchor, next), Math.max(anchor, next)];
    pane.anchorIdx = anchor;
    pane.cursorIdx = next;
    pane.selectedNames = entries.slice(a, b + 1).map((x) => x.name);
  } else {
    pane.anchorIdx = next;
    pane.cursorIdx = next;
    pane.selectedNames = [entries[next].name];
  }
  syncFileSelection(pane);
  const row = q(pane, '.file-list')?.querySelector?.(`.file-row[data-idx="${next}"]`);
  row?.scrollIntoView?.({ block: 'nearest' });
}

/// 选中集变化就地同步行的 `.selected` 类,不重建 DOM。
/// renderFileList 里 `box.innerHTML = ''` 会把 `.file-list` 的 scrollTop
/// 归零 —— 滚动后单击 / Mod 多选 / Shift 区间 / 右键 / 全选都会跳回顶部。
function syncFileSelection(pane) {
  const box = q(pane, '.file-list');
  if (!box) return renderFileList(pane);
  const set = selectionSet(pane);
  for (const row of box.querySelectorAll('.file-row[data-name]')) {
    row.classList.toggle('selected', set.has(row.dataset.name));
  }
}

/// 当前选中的条目对象(按窗格当前 entries 解析,`..` 行不参与)
export function selectedEntryObjects(pane) {
  const set = selectionSet(pane);
  return pane.entries.filter((x) => set.has(x.name));
}

const DIR_SIZE_PENDING = '计算中…';

/// 目录大小缓存键:严格按 `cwd + name`(目录改名/换目录后自然失效)。
function dirSizeKey(cwd, name) {
  return `${cwd}\u0000${name}`;
}

function formatModeOctal(mode) {
  return (mode & 0o7777).toString(8).padStart(4, '0');
}

/// 行 tooltip:完整权限(含八进制)/属主/大小/创建时间/修改时间。
function entryTitle(en, pane, cwd) {
  const perm = en.perms || '—';
  const modeText = en.perms && Number.isInteger(en.mode) ? ` (${formatModeOctal(en.mode)})` : '';
  const lines = [
    en.dir ? `${en.name}/` : en.name,
    `权限 ${perm}${modeText}`,
    `属主 ${en.owner || '—'}`,
  ];
  const sizeBytes = en.dir
    ? (pane?.dirSizes?.get(dirSizeKey(cwd, en.name)) ?? null)
    : en.size;
  if (sizeBytes != null) lines.push(`大小 ${fmtSize(sizeBytes)} (${sizeBytes} 字节)`);
  else if (en.dir) lines.push('大小 尚未计算');
  lines.push(`创建时间 ${en.btime ? fmtDateTime(en.btime) : '—'}`);
  lines.push(`修改时间 ${en.mtime ? fmtDateTime(en.mtime) : '—'}`);
  return lines.join('\n');
}

function dirSizeCellText(pane, cwd, en) {
  const key = dirSizeKey(cwd, en.name);
  if (pane.dirSizes?.has(key)) return fmtSize(pane.dirSizes.get(key));
  if (pane.dirSizePending?.has(key)) return DIR_SIZE_PENDING;
  return '';
}

function fileRowByName(pane, name) {
  const box = q(pane, '.file-list');
  const rows = box?.querySelectorAll?.('.file-row[data-name]') || [];
  for (const row of rows) if (row.dataset.name === name) return row;
  return null;
}

/// 右键「查看大小」:仅对文件夹调用。计算中该行 `.f-size` 就地显示「计算中…」,
/// 完成后回填格式化大小并按 `cwd+name` 缓存,同时 toast 精准字节数。

export async function viewDirSize(en, pane) {
  if (!pane || !en?.dir) return null;
  pane.dirSizes ||= new Map();
  pane.dirSizePending ||= new Set();
  const target = paneSnapshot(pane);
  if (!target) return toast('请先连接并打开目录', 'error');
  const key = dirSizeKey(target.cwd, en.name);
  const setCell = (text) => {
    if (pane.cwd !== target.cwd) return;
    const row = fileRowByName(pane, en.name);
    const cell = row?.querySelector?.('.f-size');
    if (cell) cell.textContent = text;
  };
  const announce = (bytes) => toast(`${en.name}:${bytes} 字节 (${fmtSize(bytes)})`, 'success');
  if (pane.dirSizes.has(key)) {
    const bytes = pane.dirSizes.get(key);
    setCell(fmtSize(bytes));
    announce(bytes);
    return bytes;
  }
  if (pane.dirSizePending.has(key)) return null;
  pane.dirSizePending.add(key);
  setCell(DIR_SIZE_PENDING);
  const full = remoteEntryPath(target.cwd, en.name);
  try {
    const r = await api('sftp:dirSize', { sessionId: target.sessionId, path: full });
    const bytes = Number(r?.bytes);
    if (!Number.isFinite(bytes) || bytes < 0) throw new Error('响应无效');
    pane.dirSizes.set(key, bytes);
    pane.dirSizePending.delete(key);
    if (pane.cwd === target.cwd) {
      setCell(fmtSize(bytes));
      const row = fileRowByName(pane, en.name);
      if (row) {
        const current = (pane.entries || []).find((x) => x.name === en.name) || en;
        row.title = entryTitle(current, pane, target.cwd);
      }
    }
    announce(bytes);
    return bytes;
  } catch (e) {
    pane.dirSizePending.delete(key);
    setCell('');
    toast('查看大小失败:' + e.message, 'error');
    return null;
  }
}

/// 目录打开后异步批量回填创建时间与属主(首屏先用 SFTP 的 mode/perms/mtime 秒开)。
/// 纯 SFTP/不支持 exec 时静默降级为「—」,绝不阻塞目录打开或弹错。
export function scheduleStatMeta(pane, path, entries, session) {
  if (!pane || !Array.isArray(entries) || !entries.length) return;
  const sid = session?.sessionId || pane.lastSessionId;
  if (!sid) return;
  const missing = entries.filter((e) => e.btime === undefined || e.owner === undefined);
  if (!missing.length) return;
  pane.metaPending ||= new Set();
  const pendingKey = `${sid}\n${path}\n${missing.length}`;
  if (pane.metaPending.has(pendingKey)) return;
  pane.metaPending.add(pendingKey);
  const paths = missing.map((e) => remoteEntryPath(path, e.name));
  const markMissing = (list) => {
    for (const e of list) {
      if (e.btime === undefined) e.btime = null;
      if (e.owner === undefined) e.owner = '';
    }
  };
  api('sftp:statMeta', { sessionId: sid, paths }).then((r) => {
    pane.metaPending?.delete(pendingKey);
    const rows = Array.isArray(r?.entries) ? r.entries : [];
    if (!rows.length) {
      markMissing(entries);
      if (pane.cwd === path) {
        if (pane.entries !== entries) markMissing(pane.entries);
        patchStatMetaRows(pane, path);
      }
      return;
    }
    const byPath = new Map(rows.map((m) => [String(m.path || ''), m]));
    const apply = (list) => {
      for (const e of list) {
        const m = byPath.get(remoteEntryPath(path, e.name));
        if (m) {
          const btime = Number(m.btime);
          e.btime = Number.isFinite(btime) && btime > 0 ? btime : null;
          e.owner = typeof m.owner === 'string' && m.owner ? m.owner : '';
        } else if (e.btime === undefined) {
          e.btime = null;
          e.owner = e.owner ?? '';
        }
      }
    };
    apply(entries);
    if (pane.cwd === path) {
      if (pane.entries !== entries) apply(pane.entries);
      patchStatMetaRows(pane, path);
    }
  }).catch(() => {
    pane.metaPending?.delete(pendingKey);
    markMissing(entries);
    if (pane.cwd === path) {
      if (pane.entries !== entries) markMissing(pane.entries);
      patchStatMetaRows(pane, path);
    }
  });
}

function patchStatMetaRows(pane, cwd) {
  const box = q(pane, '.file-list');
  if (!box) return;
  const byName = new Map((pane.entries || []).map((e) => [e.name, e]));
  for (const row of box.querySelectorAll?.('.file-row[data-name]') || []) {
    const en = byName.get(row.dataset.name);
    if (!en) continue;
    const cell = row.querySelector('.f-ctime');
    if (cell) cell.textContent = en.btime ? fmtMtime(en.btime) : '—';
    row.title = entryTitle(en, pane, cwd);
  }
}
const delegatedLists = new WeakSet();

/// 选区集合缓存:selectedNames 数组仍是外部契约(测试/快照直接读写),
/// 行渲染与命中判定走 O(1) 的 Set;数组引用变化时自动重建缓存。
export function selectionSet(pane) {
  if (pane._selSet == null || pane._selRef !== pane.selectedNames) {
    pane._selSet = new Set(pane.selectedNames || []);
    pane._selRef = pane.selectedNames;
  }
  return pane._selSet;
}

function ensureListDelegation(pane, box) {
  if (delegatedLists.has(box)) return;
  delegatedLists.add(box);
  const rowContext = (e) => {
    const row = e?.target?.closest?.('.file-row');
    if (!row) return null;
    if (row.dataset?.up === '1') return { row, up: true };
    const idx = Number(row.dataset?.idx);
    const en = pane.entries?.[idx];
    if (!en) return null;
    return { row, idx, en };
  };
  box.addEventListener('click', (e) => {
    const hit = rowContext(e);
    if (!hit) return;
    if (hit.up) {
      fileActions.loadFileDir?.(pane, fileParent(pane.cwd));
      return;
    }
    if (fileActions.wasRecentDrag?.()) return;
    selectEntries(pane, hit.en, hit.idx, e);
    box.focus?.({ preventScroll: true });
  });
  box.addEventListener('dblclick', (e) => {
    const hit = rowContext(e);
    if (!hit || fileActions.wasRecentDrag?.()) return;
    if (hit.up) {
      fileActions.loadFileDir?.(pane, fileParent(pane.cwd));
      return;
    }
    if (hit.en.dir) fileActions.loadFileDir?.(pane, remoteEntryPath(pane.cwd, hit.en.name));
    else fileActions.openRemoteOrEdit?.(hit.en, pane);
  });
  box.addEventListener('contextmenu', (e) => {
    const hit = rowContext(e);
    if (!hit || hit.up) return;
    e.preventDefault();
    e.stopPropagation();
    // 右键未选中项 = 重置为单选该项;已选中项保持多选集,菜单作用于整组
    if (!selectionSet(pane).has(hit.en.name)) {
      selectEntries(pane, hit.en, hit.idx, { metaKey: false, shiftKey: false, ctrlKey: false });
    }
    fileActions.openFileCtxMenu?.(e.clientX, e.clientY, hit.en, pane);
  });
}

/// 大目录(>300 项)分帧追加,避免一次挂载几千行阻塞主线程。
const FRAGMENT_BATCH = 300;

/// 取消在途的分批渲染:递增渲染代次并清掉挂起的定时器。
/// 切目录 / 同目录重绘 / 写入「加载中…」占位符前都必须先取消 —— 否则旧目录
/// 剩余批次会在定时器回调里继续向 .file-list 追加行,把新目录的行量污染(实测 2 项变 702 项),
/// 并用旧批次的 scrollTop 覆写新目录的滚动位置。
export function cancelFileListRender(pane) {
  if (!pane) return 0;
  pane._renderGen = (pane._renderGen || 0) + 1;
  if (pane._listTimer) {
    clearTimeout(pane._listTimer);
    pane._listTimer = 0;
  }
  return pane._renderGen;
}

function rowsFragment(pane, entries, cwd, selected, baseIdx = 0) {
  const frag = document.createDocumentFragment?.() || document.createElement('div');
  for (const [localIdx, en] of entries.entries()) {
    const idx = baseIdx + localIdx;
    const row = document.createElement('div');
    row.className = 'file-row' + (selected.has(en.name) ? ' selected' : '');
    row.dataset.name = en.name;
    row.dataset.dir = en.dir ? '1' : '0';
    row.dataset.idx = String(idx);
    row.innerHTML = `<span class="f-ic">${icon(en.dir ? 'folder' : 'file')}</span><span class="f-name"></span><span class="f-perm"></span><span class="f-size"></span><span class="f-ctime"></span><span class="f-mtime"></span>`;
    row.querySelector('.f-name').textContent = en.name;
    row.querySelector('.f-perm').textContent = en.perms || '—';
    row.querySelector('.f-size').textContent = en.dir ? dirSizeCellText(pane, cwd, en) : fmtSize(en.size);
    row.querySelector('.f-ctime').textContent = en.btime ? fmtMtime(en.btime) : '—';
    row.querySelector('.f-mtime').textContent = en.mtime ? fmtMtime(en.mtime) : '—';
    row.title = entryTitle(en, pane, cwd);
    frag.appendChild(row);
  }
  return frag;
}

export function renderFileList(pane) {
  // 每次渲染开启新代次:旧的未完成分批批次在回调入口即被丢弃,不会污染本次渲染。
  const gen = cancelFileListRender(pane);
  const box = q(pane, '.file-list');
  if (!box) return;
  const { cwd, entries } = pane;
  // 同目录重绘(选中态/后台 SWR 刷新/传输进度)必须保住滚动位置:行还在时
  // 读真实 scrollTop,已被「加载中…」占位符清空时用 scroll 监听留下的值;
  // 只有切到别的目录才归零。
  const sameDir = pane._renderedCwd === cwd;
  const prevTop = !sameDir ? 0 : (box.querySelector('.file-row') ? box.scrollTop : (pane._listScrollTop || 0));
  box.innerHTML = '';
  pane._renderedCwd = cwd;
  ensureListDelegation(pane, box);
  const pathEl = q(pane, '.file-path');
  if (pathEl) {
    pathEl.value = cwd || '';
    pathEl.disabled = !cwd;
    pathEl.title = cwd ? `${cwd}\n可直接改路径后回车跳转;右键:收藏此目录 / 复制路径` : '';
  }
  renderFileNav(pane);
  if (pane.loading && !cwd) {
    box.innerHTML = '<div class="file-empty">加载中…</div>';
    return;
  }
  if (!cwd) {
    box.scrollTop = prevTop;
    pane._listScrollTop = box.scrollTop;
    return;
  }
  const selected = selectionSet(pane);
  const frag = document.createDocumentFragment?.() || document.createElement('div');
  // 表头与行共用同一组 .f-* 列宽;窄窗格按容器查询有序折叠次要列。
  const head = document.createElement('div');
  head.className = 'file-head';
  head.innerHTML = `<span class="f-ic"></span><span class="f-name">名称</span><span class="f-perm">权限</span><span class="f-size">大小</span><span class="f-ctime">创建时间</span><span class="f-mtime">修改时间</span>`;
  frag.appendChild(head);
  if (fileParent(cwd) !== cwd) {
    const upRow = document.createElement('div');
    upRow.className = 'file-row file-row-up';
    upRow.dataset.up = '1';
    upRow.innerHTML = `<span class="f-ic">${icon('folder')}</span><span class="f-name">..</span>`;
    frag.appendChild(upRow);
  }
  if (entries.length <= FRAGMENT_BATCH) {
    frag.appendChild(rowsFragment(pane, entries, cwd, selected));
    box.appendChild(frag);
  } else {
    // 超过阈值:先挂表头 + 首屏,再按帧追加剩余行;每批仍是同一套委托事件。
    box.appendChild(frag);
    let cursor = 0;
    const paint = () => {
      pane._listTimer = 0;
      if (gen !== pane._renderGen) return; // 已切目录/重绘:丢弃旧批次
      const chunk = entries.slice(cursor, cursor + FRAGMENT_BATCH);
      cursor += chunk.length;
      const part = rowsFragment(pane, chunk, cwd, selected, cursor - chunk.length);
      box.appendChild(part);
      syncFileSelection(pane);
      if (gen !== pane._renderGen) return;
      if (cursor < entries.length) pane._listTimer = setTimeout(paint, 0);
      else { box.scrollTop = prevTop; pane._listScrollTop = box.scrollTop; }
    };
    pane._listTimer = setTimeout(paint, 0);
    return;
  }
  if (!entries.length && !pane.loading) {
    const empty = document.createElement('div');
    empty.className = 'file-empty';
    empty.textContent = '目录为空';
    box.appendChild(empty);
  }
  box.scrollTop = prevTop;
  pane._listScrollTop = box.scrollTop;
}

