import { $, api, applyAccelTitles, bindMenuButton, closeModal, copyText, openModal, PLATFORM, showCtxMenu, state, toast } from '../core.js';
import { icon } from '../../shared/icons.js';
import { fmtDateTime, fmtMtime, fmtSize } from '../../shared/format.js';
import { accelOf } from '../keymap.js';
import { ctxSections } from '../../shared/menu-spec.js';
import { escapeHtml } from '../../shared/host-util.js';
import { isUncertainSftpError } from '../../shared/sftp-error.js';
import {
  fileActions, filePaneFromEl, filePanesIn, fileParent, findFilePane, isFilePaneCurrent,
  ownerOf, paneSession, paneSnapshot, paneTransportSessionOf, q, reconnectFilePane, remoteEntryPath,
  setFilePaneStatus, snapshotFileTarget, tabHasTerminalPane, validEntryName,
} from './state.js';
import {
  cancelFileListRender, clearFileSelection, focusFileList, moveFileSelection, renderFilePane, scheduleStatMeta, selectAllEntries,
} from './list.js';
import { bookmarkMenuItems, isBookmarked, toggleBookmark } from './bookmarks.js';

export function buildFilePane(pane) {
  const elp = pane.el;
  if (!elp || elp.dataset.fpBuilt) return;
  elp.dataset.fpBuilt = '1';
  elp.innerHTML = `
    <div class="file-toolbar">
      <span class="file-pane-badge" title="文件管理器">${icon('folder')}</span>
      <button class="btn icon fp-back" title="后退">${icon('arrowLeft')}</button>
      <button class="btn icon fp-forward" title="前进">${icon('arrowRight')}</button>
      <button class="btn icon fp-up" title="上一级">${icon('arrowUp')}</button>
      <button class="btn icon fp-refresh" title="刷新当前目录">${icon('refresh')}</button>
      <span class="split-group fp-bookmark-group" role="group" aria-label="书签">
        <button class="btn icon fp-bookmark" title="收藏当前目录" aria-label="收藏当前目录" aria-pressed="false">${icon('star')}</button>
        <button class="btn icon split-caret fp-bookmark-menu" title="书签" aria-label="书签列表">${icon('chevronDown')}</button>
      </span>
      <button class="btn icon fp-mkdir" title="新建文件夹">${icon('folderPlus')}</button>
      <button class="btn icon fp-selectall" title="全选/全不选(已全选时点击清空)" aria-label="全选或全不选">${icon('listChecks')}</button>
      <button class="btn icon fp-upload" title="上传文件(也可直接把文件拖进本分屏)" aria-label="上传文件">${icon('upload')}</button>
      <!-- 窄窗格(<400px)时低频按钮收进这里;宽窗格隐藏(见 style.css 容器查询) -->
      <button class="btn icon fp-more" title="更多文件操作" aria-label="更多文件操作">${icon('dots')}</button>
      <span class="spacer"></span>
      <span class="file-toolbar-hint muted" data-title="可多选:%1 点选/Shift 区间,右键批量下载 / 复制 / 删除" data-accel="mod"></span>
    </div>
    <div class="fp-input-row fp-mkdir-row hidden">
      <input class="fp-mkdir-name" type="text" placeholder="名称(新建文件夹 / 重命名)" />
      <button class="btn small primary fp-mkdir-ok">确定</button>
      <button class="btn small fp-mkdir-cancel">取消</button>
    </div>
    <div class="fp-input-row fp-chmod-row hidden">
      <span class="muted">权限(owner/group/other × rwx):</span>
      <input class="fp-chmod-octal" type="text" maxlength="4" placeholder="0644" style="width:70px;" />
      <button class="btn small primary fp-chmod-ok">应用</button>
      <button class="btn small fp-chmod-cancel">取消</button>
    </div>
    <!-- 路径栏是输入框:回车跳转、Esc/失焦还原;右键可收藏 / 取消收藏当前目录 -->
    <input class="file-path" type="text" spellcheck="false" autocomplete="off" />
    <div class="file-stale-bar hidden" role="status">
      <span class="file-stale-text">连接已断开 — 重连后自动恢复</span>
      <button type="button" class="btn fp-reconnect" title="重新连接当前标签主机">重连</button>
    </div>
    <div class="file-list"></div>
    <div class="file-drop-hint hidden">松开即上传到当前目录</div>
  `;
  elp.tabIndex = -1;
  // 提示里的快捷键按平台渲染(动作名查 keymap):buildFilePane 是动态创建,
  // boot 的 applyAccelTitles 扫不到,必须在模板写入后补一次。
  applyAccelTitles(elp);
  const q = (sel) => elp.querySelector(sel);
  q('.fp-back').addEventListener('click', () => fileNavBack(pane));
  q('.fp-forward').addEventListener('click', () => fileNavForward(pane));
  q('.fp-up').addEventListener('click', () => fileNavUp(pane));
  q('.fp-refresh').addEventListener('click', () => fileRefresh(pane));
  q('.fp-bookmark').addEventListener('click', () => toggleBookmark(pane));
  bindMenuButton(q('.fp-bookmark-menu'), () => bookmarkMenuItems(pane), { label: '书签' });
  // 全选/全不选一体:单击 ☑ = 智能切换(全选 ↔ 全不选)。
  // 选中数与条目数相同即视为"已全选",再点一次清空 —— 与资源管理器惯例一致。
  const selectAllBtn = q('.fp-selectall');
  selectAllBtn.addEventListener('click', () => {
    const total = pane.entries.length;
    const picked = (pane.selectedNames || []).length;
    if (total > 0 && picked === total) {
      clearFileSelection(pane);
    } else {
      selectAllEntries(pane);
    }
    // 焦点交回列表:点工具栏/菜单触发全选后 Esc、↑↓、Shift+↓ 等键盘操作立即可用。
    focusFileList(pane);
  });
  // ⋯:只收纳窄窗格里被收起的按钮(前进 / 新建文件夹 / 全选)。
  // 宽窗格工具栏全展开时菜单为空,按钮由容器查询自动隐藏(见 style.css)。
  const folded = (sel) => !q(sel)?.getClientRects().length;
  bindMenuButton(q('.fp-more'), () => {
    // 每次开菜单现算:目录内容与选区在两次打开之间会变(刚上传/刚全选)
    const total = pane.entries.length;
    const allPicked = total > 0 && (pane.selectedNames || []).length === total;
    return ctxSections([
      // ① 导航:只在按钮被收起的窄窗格里出现
      [
        folded('.fp-forward') && {
          label: '前进', icon: 'arrowRight', tooltip: '回到下一个访问过的目录',
          keywords: ['forward','qj','qianjin'],
          disabled: !(pane.histIdx < (pane.hist || []).length - 1), reason: '没有可前进的目录', run: () => fileNavForward(pane),
        },
      ],
      // ② 文件操作:与可见按钮互补(菜单项 ∩ 可见按钮 = ∅)
      [
        folded('.fp-mkdir') && {
          label: '新建文件夹…', icon: 'folderPlus', tooltip: '在当前目录新建目录',
          keywords: ['new folder','mkdir','xjj','xinjian'], run: () => fileActions.startMkdir(pane),
        },
        folded('.fp-selectall') && {
          label: allPicked ? '全不选' : '全选', icon: 'checkSquare', tooltip: '选中或清空当前目录的全部项',
          keywords: ['select all','qx','quanxuan'],
          disabled: !total, reason: '当前目录为空', run: () => selectAllBtn.click(),
        },
      ],
    ]);
  }, { label: '文件操作', alignRight: true });
  q('.fp-mkdir').addEventListener('click', () => fileActions.startMkdir(pane));
  q('.fp-upload').addEventListener('click', async () => {
    const target = paneSnapshot(pane);
    if (!target) return toast('请先连接并打开目录', 'error');
    const paths = await api('dialog:pickAnyFile');
    if (!paths || !paths.length) return;
    fileActions.uploadLocalPaths(paths, target);
  });
  const pathEl = q('.file-path');
  pathEl.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    showCtxMenu(e.clientX, e.clientY, ctxSections([
      // ① 常用编辑:目录的收藏与复制(路径栏就是"当前目录"这个对象)
      [{
        label: isBookmarked(pane) ? '取消收藏当前目录' : '收藏当前目录',
        icon: 'star',
        tooltip: isBookmarked(pane) ? '从本主机书签里移除当前目录' : '把当前目录加入本主机书签',
        keywords: ['bookmark', 'star', 'sc', 'shoucang'],
        disabled: !pane.cwd,
        run: () => toggleBookmark(pane),
      }],
      // ④ 复制/移动:路径文本外带
      [{
        label: '复制当前路径',
        icon: 'clipboard',
        tooltip: '复制当前目录的绝对路径',
        keywords: ['copy path', 'lj', 'lujing'],
        disabled: !pane.cwd,
        run: () => { copyText(pane.cwd).then((ok) => toast(ok ? '已复制路径' : '复制失败', ok ? 'success' : 'error')); },
      }],
    ]), { label: '路径栏菜单' });
  });
  pathEl.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      pathEl.value = pane.cwd || '';
      pathEl.blur();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      commitFilePath(pane);
    }
  });
  pathEl.addEventListener('blur', () => { pathEl.value = pane.cwd || ''; });
  const mkdirName = q('.fp-mkdir-name');
  mkdirName.addEventListener('keydown', (e) => { if (e.key === 'Enter') q('.fp-mkdir-ok')?.click(); });
  q('.fp-mkdir-ok').addEventListener('click', async () => {
    const okBtn = q('.fp-mkdir-ok');
    const name = q('.fp-mkdir-name').value.trim();
    if (!validEntryName(name)) return toast('名称不能为空、包含路径分隔符或为 . / ..', 'error');
    const isRename = !!pane.renameMode;
    const target = isRename ? pane.renameMode : pane.mkdirTarget;
    okBtn.disabled = true;
    try {
      if (isRename) {
        await fileActions.commitFileRename(name, pane);
        toast('已重命名', 'success');
        return;
      }
      if (!isFilePaneCurrent(target)) return toast('目录已切换,请重新新建', 'error');
      await api('sftp:mkdir', { sessionId: target.sessionId, path: remoteEntryPath(target.cwd, name) });
      toast('目录已创建', 'success');
      if (isFilePaneCurrent(target)) {
        q('.fp-mkdir-row').classList.add('hidden');
        q('.fp-mkdir-name').value = '';
        await loadFileDir(pane, target.cwd, { force: true });
      }
    } catch (e) {
      const uncertain = isUncertainSftpError(e);
      const label = isRename ? '重命名失败' : '新建目录失败';
      const msg = uncertain
        ? `${label}（结果不确定，请确认远端目录）:${e.message}`
        : `${isRename ? '重命名失败' : '操作失败'}:${e.message}`;
      if (target) setFilePaneStatus(target, msg);
      toast(msg, 'error');
      if (uncertain && !isRename && isFilePaneCurrent(target) && paneSession(pane)) {
        await loadFileDir(pane, target.cwd, { force: true });
      }
    } finally { okBtn.disabled = false; }
  });
  q('.fp-mkdir-cancel').addEventListener('click', () => {
    pane.renameMode = null;
    q('.fp-mkdir-row').classList.add('hidden');
  });
  q('.fp-chmod-ok').addEventListener('click', async () => {
    const okBtn = q('.fp-chmod-ok');
    const target = pane.chmodTarget;
    const value = q('.fp-chmod-octal').value.trim();
    if (!/^[0-7]{3,4}$/.test(value)) return toast('权限格式错误(八进制,如 0644)', 'error');
    if (!isFilePaneCurrent(target)) return toast('目录已切换,请重新选择目标', 'error');
    okBtn.disabled = true;
    try {
      await api('sftp:chmod', { sessionId: target.sessionId, path: remoteEntryPath(target.cwd, target.name), mode: parseInt(value, 8) });
      toast('权限已更新', 'success');
      if (isFilePaneCurrent(target)) {
        q('.fp-chmod-row').classList.add('hidden');
        await loadFileDir(pane, target.cwd, { force: true });
      }
    } catch (e) {
      const uncertain = isUncertainSftpError(e);
      const msg = uncertain
        ? `修改权限失败（结果不确定，请确认远端权限）:${e.message}`
        : `修改权限失败:${e.message}`;
      setFilePaneStatus(target, msg);
      toast(msg, 'error');
      if (uncertain && isFilePaneCurrent(target) && paneSession(pane)) {
        await loadFileDir(pane, target.cwd, { force: true });
      }
    } finally { okBtn.disabled = false; }
  });
  q('.fp-chmod-cancel').addEventListener('click', () => q('.fp-chmod-row').classList.add('hidden'));
  // 断链提示条的「重连」:真正重连当前标签主机;连上后由 syncFilePanesForTab
  // 解除 stale 并强制刷新目录。
  q('.fp-reconnect').addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    reconnectFilePane(pane);
  });
  // 焦点在文件分屏时按 Enter = 重连(与状态栏「按 Enter 重连」同一语义)。
  // 输入框/按钮里的 Enter 保留各自的原生行为(改路径/提交表单)。
  elp.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    if (e.target?.closest?.('input, textarea, button, select, [contenteditable="true"]')) return;
    if (!pane.stale) return;
    e.preventDefault?.();
    e.stopPropagation?.();
    reconnectFilePane(pane);
  });
  // 纯文件分屏没有终端 textarea 可聚焦:点击空白/行时把焦点留在文件窗格上,
  // 这样 Enter 重连与后续键盘操作都有明确归属。混合分屏不抢终端焦点。
  elp.addEventListener('mousedown', (e) => {
    if (e.target?.closest?.('input, textarea, button, select, .file-path')) return;
    const tab = ownerOf(pane);
    if (tab && !tabHasTerminalPane(tab)) { try { elp.focus?.({ preventScroll: true }); } catch { /* ignore */ } }
  });
  // 文件列表键盘操作(OS 原生选择习惯):
  // 列表容器可聚焦(tabindex=0),↑/↓ 移动选中,Shift+↑/↓ 连续扩选,Esc 或点空白取消选中。
  const listEl = q('.file-list');
  listEl.setAttribute('tabindex', '0');
  listEl.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.isComposing) return;
    if (e.key === 'Escape') {
      if ((pane.selectedNames || []).length) {
        e.preventDefault();
        e.stopPropagation();
        clearFileSelection(pane);
      }
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      // 带 Mod/Alt 的方向键保留给其它快捷键;Shift 用于连续多选。
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      e.preventDefault();
      e.stopPropagation();
      moveFileSelection(pane, e.key === 'ArrowDown' ? 1 : -1, !!e.shiftKey);
    }
  });
  listEl.addEventListener('click', (e) => {
    if (fileActions.wasRecentDrag?.()) return;
    if (e.target?.closest?.('.file-row')) return;
    clearFileSelection(pane);
    listEl.focus?.({ preventScroll: true });
  });
}

/// 新窗格初始加载:会话记忆目录优先,无则探测 cwd(见设计 7-3)。

export async function initFilePane(pane) {
  if (!pane) return;
  const s = paneSession(pane);
  if (!s) {
    pane.loading = false;
    pane.stale = true;
    pane.staleReason = '当前没有已连接的会话 — 请先连接主机或重连';
    renderFilePane(pane);
    return;
  }
  const initGen = ++pane.reqGen;
  pane.loading = true;
  pane.stale = false;
  pane.staleReason = '';
  pane.statusText = '';
  pane.lastSessionId = s.sessionId;
  // 在 await ssh:probeCwd 之前同步落位「加载中…」与禁用导航，高 RTT 链路首帧即可见加载态
  renderFilePane(pane);
  const remembered = s.lastFileDir || await initialFileDir(s);
  if (initGen !== pane.reqGen) return;
  if (!ownerOf(pane)) {
    pane.loading = false;
    return;
  }
  if (!paneSession(pane)) {
    pane.loading = false;
    pane.stale = true;
    pane.staleReason = '当前没有已连接的会话 — 请先连接主机或重连';
    renderFilePane(pane);
    return;
  }
  await loadFileDir(pane, remembered).catch(() => {});
}

export async function initialFileDir(s) {
  try {
    const r = await api('ssh:probeCwd', { sessionId: s.sessionId });
    if (r && r.cwd) return r.cwd;
  } catch { /* 探测失败不阻断打开 */ }
  return s.remoteCwd || null;
}

/* ---------------- 渲染 ---------------- */

export function fileNavBack(pane) {
  if (!pane || pane.loading || pane.histIdx <= 0) return;
  return loadFileDir(pane, pane.hist[pane.histIdx - 1], { record: false, historyIndex: pane.histIdx - 1 });
}

export function fileNavForward(pane) {
  if (!pane || pane.loading || pane.histIdx < 0 || pane.histIdx >= pane.hist.length - 1) return;
  return loadFileDir(pane, pane.hist[pane.histIdx + 1], { record: false, historyIndex: pane.histIdx + 1 });
}

export function fileNavUp(pane) {
  if (!pane || pane.loading) return;
  if (!pane.cwd) return toast('请先打开一个远程目录', 'error');
  const up = fileParent(pane.cwd);
  if (up === pane.cwd) return;
  loadFileDir(pane, up);
}

export function fileRefresh(pane) {
  if (!pane || pane.loading || !pane.cwd) return;
  loadFileDir(pane, pane.cwd, { force: true });
}

/* ---------------- 目录加载 ---------------- */

const DIR_CACHE_TTL = 20000;
const DIR_CACHE_MAX = 50;

/// 回包/缓存写回缓存表:重插到 Map 尾部做 LRU,超量淘汰最老条目。
function cacheListing(pane, path, entries) {
  const cache = pane.dirCache;
  cache.delete(path);
  cache.set(path, { entries, at: Date.now() });
  while (cache.size > DIR_CACHE_MAX) {
    cache.delete(cache.keys().next().value);
  }
}

/// 应用一次目录结果到窗格(网络回包与缓存命中共用):cwd/entries/按名保留
/// 的选中集/历史定位/lastFileDir,然后整格渲染。
function applyListing(pane, path, entries, { record, historyIndex }, session) {
  Object.assign(pane, {
    cwd: path,
    entries,
    selectedNames: (pane.selectedNames || []).filter((n) => entries.some((e) => e.name === n)),
    anchorIdx: null,
    cursorIdx: null,
    loading: false,
    stale: false,
    staleReason: '',
    statusText: '',
    renameMode: null,
    chmodTarget: null,
    mkdirTarget: null,
  });
  if (session) session.lastFileDir = path;
  if (record === false && Number.isInteger(historyIndex)) {
    pane.histIdx = historyIndex;
  } else if (record !== false && pane.hist[pane.histIdx] !== path) {
    pane.hist = pane.hist.slice(0, pane.histIdx + 1);
    pane.hist.push(path);
    if (pane.hist.length > 50) pane.hist = pane.hist.slice(-50);
    pane.histIdx = pane.hist.length - 1;
  }
  renderFilePane(pane);
  scheduleStatMeta(pane, path, entries, session);
}

/// stale-while-revalidate 的后台重取:不置 loading(导航键不禁用、
/// 任务终态刷新不被跳过),沿用 reqGen 防乱序;失败保留缓存内容。
async function refreshCachedDir(pane, s, dir, gen) {
  try {
    const r = await api('sftp:list', { sessionId: s.sessionId, path: dir });
    if (gen !== pane.reqGen || !ownerOf(pane) || !paneSession(pane) || pane.stale) return;
    if (!r || typeof r.path !== 'string' || !r.path.startsWith('/') || !Array.isArray(r.entries)) {
      throw new Error('目录响应无效');
    }
    cacheListing(pane, r.path, r.entries);
    if (pane.cwd !== dir) return;
    applyListing(pane, r.path, r.entries, { record: false, historyIndex: pane.histIdx }, s);
  } catch (e) {
    if (gen !== pane.reqGen || !ownerOf(pane) || pane.stale || pane.cwd !== dir) return;
    pane.statusText = '后台刷新失败:' + e.message;
  }
}

/// 传输通道在提交时解析:快照冻结(paneId+sessionId+cwd),后端 epoch 校验兜底。
/// 导航类调用(opts.force 未设)命中缓存先渲染:TTL 内零请求,过期后台重取;
/// 刷新按钮/写操作后/任务终态/重连恢复必须传 opts.force 走网络并回写缓存。
export async function loadFileDir(pane, dir, opts = {}) {
  if (!pane) return false;
  const s = paneSession(pane);
  if (!s) { toast('当前主机没有已连接的会话', 'error'); return false; }
  const gen = ++pane.reqGen;
  if (!opts.force && dir != null) {
    const hit = pane.dirCache.get(dir);
    if (hit) {
      pane.dirCache.delete(dir);
      pane.dirCache.set(dir, hit);
      pane.lastSessionId = s.sessionId;
      for (const sel of ['.fp-mkdir-row', '.fp-chmod-row']) q(pane, sel)?.classList.add('hidden');
      applyListing(pane, dir, hit.entries, opts, s);
      if (Date.now() - hit.at <= DIR_CACHE_TTL) return true;
      refreshCachedDir(pane, s, dir, gen);
      return true;
    }
  }
  pane.loading = true;
  pane.lastSessionId = s.sessionId;
  pane.statusText = '';
  for (const sel of ['.fp-mkdir-row', '.fp-chmod-row']) q(pane, sel)?.classList.add('hidden');
  // 统一经 renderFilePane 写入「加载中…」占位符、取消在途分批渲染、留底滚动位置并同步导航/断链栏。
  renderFilePane(pane);
  try {
    const r = await api('sftp:list', { sessionId: s.sessionId, path: dir });
    if (gen !== pane.reqGen) return false;
    if (!ownerOf(pane)) { pane.loading = false; return false; }
    if (!r || typeof r.path !== 'string' || !r.path.startsWith('/') || !Array.isArray(r.entries)) throw new Error('目录响应无效');
    cacheListing(pane, r.path, r.entries);
    applyListing(pane, r.path, r.entries, opts, s);
    return true;
  } catch (e) {
    if (gen !== pane.reqGen) return false;
    pane.loading = false;
    if (!ownerOf(pane)) return false;
    pane.statusText = '加载失败:' + e.message;
    toast('加载失败:' + e.message, 'error');
    renderFilePane(pane);
    return false;
  }
}

async function commitFilePath(pane) {
  const pathEl = q(pane, '.file-path');
  if (!pathEl) return;
  const p = pathEl.value.trim();
  if (!p || p === pane.cwd) {
    pathEl.value = pane.cwd || '';
    return;
  }
  await loadFileDir(pane, p);
  pathEl.value = pane.cwd || '';
}

/* ---------------- 右键菜单 ---------------- */

export function syncFilePanesForTab(tab) {
  const panes = filePanesIn(tab);
  if (!panes.length) return;
  const s = paneTransportSessionOf(tab);
  for (const pane of panes) {
    if (s) {
      if (pane.stale || (!pane.cwd && !pane.loading)) {
        pane.stale = false;
        pane.staleReason = '';
        const dir = pane.cwd || s.lastFileDir || null;
        // 重连恢复强制走网络:断线期间远端可能已变,不吃缓存;
        // loadFileDir / initFilePane 内部已同步 renderFilePane,不再追加二次重绘覆写「加载中…」。
        if (dir) {
          loadFileDir(pane, dir, { force: true }).catch(() => {});
        } else {
          initFilePane(pane).catch(() => {});
        }
      }
    } else {
      // 断链时无条件递增 reqGen，使在途前台加载与后台 SWR 刷新一并失效，防迟到回包清空 stale 抑制重连恢复。
      const wasLoading = !!pane.loading;
      pane.reqGen += 1;
      if (wasLoading) pane.loading = false;
      const changed = wasLoading || !pane.stale || !pane.staleReason;
      pane.stale = true;
      pane.staleReason = '连接已断开 — 重连后自动恢复';
      pane.statusText = pane.staleReason;
      if (changed) renderFilePane(pane);
    }
  }
}

/// 已知 tab 的传输会话解析(避免 ownerOf 反查;语义同 paneSession)
export function syncFilePanesForSession(sessionId) {
  const s = state.sessions.get(sessionId);
  const tab = s?.tabId ? state.tabs.get(s.tabId) : null;
  if (tab) syncFilePanesForTab(tab);
}
