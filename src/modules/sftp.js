// 文件分屏:文件管理是主机标签内的分屏之一,与终端分屏同级、同布局规则。
//
// 模型:
// - 每个文件分屏有独立的浏览状态(cwd/历史/选择/草稿),直接长在窗格对象上
//   (tab.panes 中 kind:'file' 的窗格)—— 像终端分屏各有各的 shell cwd。
// - 分屏只服务所在标签的主机:传输通道在操作提交时解析为标签内的已连接会话
//   (优先活动会话;同主机任意会话等价)。标签内单个分屏断开无感知;
//   全部断开则灰显,任一会话恢复后自动刷新。
// - 没有全局面板、没有 view 注册表、没有跟随/固定模式。主机身份由标签标题承载,
//   窗格内零重复标识。
// - 所有远端操作以提交时的快照(paneId+sessionId+cwd)为准,确认框期间
//   切换目录不改投目标;后端再做 epoch 校验。

import { $, api, applyAccelTitles, askConfirm, askConflict, askPrompt, bindMenuButton, closeModal, copyText, openModal, PLATFORM, setModalDismissHandler, showCtxMenu, state, toast } from './core.js';
import { icon } from '../shared/icons.js';
import { ctxSections } from '../shared/menu-spec.js';
import { fmtDateTime, fmtMtime, fmtSize } from '../shared/format.js';
import { accelOf } from './keymap.js';
import { escapeHtml } from '../shared/host-util.js';
import { openRemoteEditor } from './remote-editor.js';
import { openLocalPath, registerUploadTask, registerDownloadTask, registerTreeDownloadTask, revealLocalPath, taskProgressFromEvent, wasRecentDrag, submitCopyTask } from './file-transfer.js';

export function fileParent(p) {
  const trimmed = String(p || '/').replace(/\/+$/, '');
  if (!trimmed || trimmed === '') return '/';
  const idx = trimmed.lastIndexOf('/');
  return idx <= 0 ? '/' : trimmed.slice(0, idx);
}

export function validEntryName(name) {
  return typeof name === 'string' && !!name.trim() && name !== '.' && name !== '..'
    && !/[\/\\\0]/.test(name);
}

export function remoteEntryPath(cwd, name) {
  return (cwd === '/' ? '' : cwd.replace(/\/+$/, '')) + '/' + name;
}

/* ---------------- 窗格查找 ---------------- */

/// 窗格状态:浏览数据全在窗格对象上,窗格关闭即丢弃(不落全局)。
export function createFilePaneState() {
  return {
    cwd: null,
    hist: [],
    histIdx: -1,
    entries: [],
    // 目录列表缓存:path → { entries, at }。stale-while-revalidate 用:
    // 导航命中先渲染,TTL 内不再发请求,过期后台重取。与 entries 同生命周期,
    // 随窗格对象跨切标签/reparent 存活,窗格关闭即丢弃。
    dirCache: new Map(),
    selectedNames: [],
    anchorIdx: null,
    cursorIdx: null,
    // 右键「查看大小」的目录大小缓存(cwd+name → 字节数)与在途请求去重。
    dirSizes: new Map(),
    dirSizePending: new Set(),
    loading: false,
    stale: false,
    staleReason: '',
    statusText: '',
    lastSessionId: null,
    reqGen: 0,
    // 列表渲染记忆:上次渲染的目录与最近滚动位置 —— 同目录重绘据此还原
    // scrollTop(选中态/后台刷新都不该把用户滚到的位置顶回顶部)。
    _renderedCwd: null,
    _listScrollTop: 0,
    renameMode: null,
    chmodTarget: null,
    mkdirTarget: null,
    lastOpen: null,
  };
}

function ownerOf(pane) {
  if (!pane) return null;
  for (const tab of state.tabs.values()) {
    if (tab.panes.get(pane.id) === pane) return tab;
  }
  return null;
}

function tabHasTerminalPane(tab) {
  return !!tab && [...tab.panes.values()].some((p) => p.kind !== 'file' && p.kind !== 'rdp' && p.kind !== 'vnc');
}

/// 纯文件分屏(标签内没有终端窗格)时,在文件工具栏提供「打开终端」入口。
/// 终端窗格存在时移除该入口 —— 普通分屏仍用标签右键/命令面板新增终端分屏。
export function syncFilePaneTerminalEntry(pane) {
  const elp = pane?.el;
  if (!elp) return;
  const tab = ownerOf(pane);
  const show = !!tab && !tabHasTerminalPane(tab);
  const bar = elp.querySelector('.file-toolbar');
  let btn = bar?.querySelector?.('.fp-open-terminal') || null;
  if (show && !btn) {
    btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn icon fp-open-terminal';
    btn.title = '打开终端';
    btn.setAttribute('aria-label', '打开终端');
    btn.innerHTML = icon('terminal');
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      import('./terminal.js').then((m) => m.openTerminalPane(tab.id)).catch(() => {});
    });
    const anchor = bar?.querySelector?.('.fp-refresh');
    if (anchor?.parentElement === bar && anchor.after) anchor.after(btn);
    else bar?.appendChild?.(btn);
  } else if (!show && btn?.remove) {
    btn.remove();
  }
}

/// 标签内窗格集合变化(终端窗格关闭/恢复、RDP 新增)后同步所有文件分屏的入口。
export function syncFilePaneTerminalEntries(tab) {
  if (!tab?.panes) return;
  for (const pane of tab.panes.values()) {
    if (pane.kind === 'file') syncFilePaneTerminalEntry(pane);
  }
}

/// 断链态「重连」/Enter:真正触发该标签主机的重连(终端的 reconnectSession),
/// 连上后由 syncFilePanesForTab 解除 stale 并强制刷新目录。
export async function reconnectFilePane(pane) {
  if (!pane) return false;
  const tab = ownerOf(pane);
  if (!tab) return false;
  const candidates = [...state.sessions.values()].filter((s) => s.tabId === tab.id);
  const s = state.sessions.get(tab.sessionId)
    || candidates.find((x) => x.status !== 'connected')
    || candidates[0];
  if (!s) return false;
  try {
    const m = await import('./terminal.js');
    return await m.reconnectSession(s.sessionId);
  } catch { return false; }
}

export function filePanesIn(tab) {
  return tab ? [...tab.panes.values()].filter((p) => p.kind === 'file') : [];
}

function allFilePanes() {
  const out = [];
  for (const tab of state.tabs.values()) {
    for (const pane of tab.panes.values()) if (pane.kind === 'file') out.push(pane);
  }
  return out;
}

export function findFilePane(paneId) {
  if (!paneId) return null;
  for (const tab of state.tabs.values()) {
    const pane = tab.panes.get(paneId);
    if (pane && pane.kind === 'file') return pane;
  }
  return null;
}

/// 从 DOM 元素反查窗格(拖拽落点/OS 拖放入口)
export function filePaneFromEl(el) {
  const elp = el?.closest?.('.file-pane');
  return elp ? findFilePane(elp.dataset.pane) : null;
}

/// 焦点所在的文件分屏(⌘A/上传/「关闭当前窗格」的作用对象)。
/// 焦点判定读 DOM(.focused 由 syncFocusedPane 维护),不改变任何绑定。
export function focusedFilePane() {
  const elp = document.querySelector?.('.term-pane.file-pane.focused');
  return elp ? findFilePane(elp.dataset.pane) : null;
}

/* ---------------- 传输通道解析 ---------------- */

/// 文件分屏的传输会话:优先活动会话(属于本标签且已连接),
/// 否则本标签任一已连接会话 —— 同主机任意会话等价,单个分屏断开无感知。
export function paneSession(pane) {
  const tab = ownerOf(pane);
  if (!tab) return null;
  const act = state.sessions.get(state.activeId);
  if (act && act.tabId === tab.id && act.status === 'connected') return act;
  return [...state.sessions.values()].find((s) => s.tabId === tab.id && s.status === 'connected') || null;
}

/* ---------------- 快照语义 ---------------- */

export function paneSnapshot(pane) {
  if (!pane || !pane.cwd) return null;
  const s = paneSession(pane);
  if (!s) return null;
  return Object.freeze({ paneId: pane.id, sessionId: s.sessionId, cwd: pane.cwd });
}

export function snapshotFileTarget() {
  return paneSnapshot(focusedFilePane());
}

export function isFilePaneCurrent(target) {
  if (!target) return false;
  const pane = findFilePane(target.paneId);
  const s = pane ? state.sessions.get(target.sessionId) : null;
  return !!pane && !!s && s.status === 'connected' && !pane.loading && pane.cwd === target.cwd;
}

function setFilePaneStatus(target, text) {
  const pane = findFilePane(target?.paneId);
  if (!pane || !isFilePaneCurrent(target)) return;
  // 底部状态栏已移除(进度看任务中心、结果看 toast);statusText 保留为
  // 窗格数据(__nbTest 桥与断开态提示仍用),不再落到 DOM。
  pane.statusText = text;
}

/* ---------------- 窗格 DOM ---------------- */

/// 构建文件分屏内部 DOM(由 terminal.js 的 makePaneEl 在创建 file 窗格时调用)。
/// 无身份行/无模式标识;处理器闭包绑定 pane,幂等(el 只建一次)。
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
          keywords: ['new folder','mkdir','xjj','xinjian'], run: () => startMkdir(pane),
        },
        folded('.fp-selectall') && {
          label: allPicked ? '全不选' : '全选', icon: 'checkSquare', tooltip: '选中或清空当前目录的全部项',
          keywords: ['select all','qx','quanxuan'],
          disabled: !total, reason: '当前目录为空', run: () => selectAllBtn.click(),
        },
      ],
    ]);
  }, { label: '文件操作', alignRight: true });
  q('.fp-mkdir').addEventListener('click', () => startMkdir(pane));
  q('.fp-upload').addEventListener('click', async () => {
    const target = paneSnapshot(pane);
    if (!target) return toast('请先连接并打开目录', 'error');
    const paths = await api('dialog:pickAnyFile');
    if (!paths || !paths.length) return;
    uploadLocalPaths(paths, target);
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
    okBtn.disabled = true;
    try {
      if (pane.renameMode) {
        await commitFileRename(name, pane);
        toast('已重命名', 'success');
        return;
      }
      const target = pane.mkdirTarget;
      if (!isFilePaneCurrent(target)) return toast('目录已切换,请重新新建', 'error');
      await api('sftp:mkdir', { sessionId: target.sessionId, path: remoteEntryPath(target.cwd, name) });
      toast('目录已创建', 'success');
      if (isFilePaneCurrent(target)) {
        q('.fp-mkdir-row').classList.add('hidden');
        q('.fp-mkdir-name').value = '';
        await loadFileDir(pane, target.cwd, { force: true });
      }
    } catch (e) {
      toast('操作失败:' + e.message, 'error');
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
    } catch (e) { toast('修改权限失败:' + e.message, 'error'); }
    finally { okBtn.disabled = false; }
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
    if (wasRecentDrag()) return;
    if (e.target?.closest?.('.file-row')) return;
    clearFileSelection(pane);
    listEl.focus?.({ preventScroll: true });
  });
}

/// 新窗格初始加载:会话记忆目录优先,无则探测 cwd(见设计 7-3)。
export async function initFilePane(pane) {
  const s = paneSession(pane);
  if (!s) {
    pane.stale = true;
    pane.staleReason = '当前没有已连接的会话 — 请先连接主机或重连';
    renderFilePane(pane);
    return;
  }
  const remembered = s.lastFileDir || await initialFileDir(s);
  if (!paneSession(pane)) return;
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

function q(pane, sel) { return pane.el?.querySelector(sel) || null; }

/// 全量渲染一个窗格(列表/路径/导航/书签)。未挂载的窗格(后台标签)
/// 写在 detached el 上,重新挂载时自然可见。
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
  const names = pane.selectedNames || [];
  const mod = hasSelectionModifier(e);
  const shift = !!(e && e.shiftKey);
  if (shift && pane.anchorIdx != null) {
    const [a, b] = [Math.min(pane.anchorIdx, idx), Math.max(pane.anchorIdx, idx)];
    const range = pane.entries.slice(a, b + 1).map((x) => x.name);
    pane.selectedNames = mod
      ? [...new Set([...names, ...range])]
      : range;
  } else if (shift) {
    // 尚无锚点(如刚打开目录):Shift+单击先建立锚点并单选该项
    pane.selectedNames = [en.name];
    pane.anchorIdx = idx;
  } else if (mod) {
    pane.selectedNames = names.includes(en.name)
      ? names.filter((n) => n !== en.name)
      : [...names, en.name];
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
function focusFileList(pane) {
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
    const sel = pane.selectedNames || [];
    const found = entries.findIndex((x) => sel.includes(x.name));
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
  const set = new Set(pane.selectedNames || []);
  for (const row of box.querySelectorAll('.file-row[data-name]')) {
    row.classList.toggle('selected', set.has(row.dataset.name));
  }
}

/// 当前选中的条目对象(按窗格当前 entries 解析,`..` 行不参与)
export function selectedEntryObjects(pane) {
  const set = new Set(pane.selectedNames || []);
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
function scheduleStatMeta(pane, path, entries, session) {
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

function renderFileList(pane) {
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
  if (cwd) {
    // 表头与行共用同一组 .f-* 列宽;窄窗格按容器查询有序折叠次要列。
    const head = document.createElement('div');
    head.className = 'file-head';
    head.innerHTML = `<span class="f-ic"></span><span class="f-name">名称</span><span class="f-perm">权限</span><span class="f-size">大小</span><span class="f-ctime">创建时间</span><span class="f-mtime">修改时间</span>`;
    box.appendChild(head);
  }
  if (cwd && fileParent(cwd) !== cwd) {
    const upRow = document.createElement('div');
    upRow.className = 'file-row';
    upRow.innerHTML = `<span class="f-ic">${icon('folder')}</span><span class="f-name">..</span>`;
    upRow.addEventListener('click', () => loadFileDir(pane, fileParent(cwd)));
    box.appendChild(upRow);
  }
  for (const [idx, en] of entries.entries()) {
    const row = document.createElement('div');
    row.className = 'file-row' + ((pane.selectedNames || []).includes(en.name) ? ' selected' : '');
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
    row.addEventListener('click', (e) => {
      if (wasRecentDrag()) return;
      selectEntries(pane, en, idx, e);
      q(pane, '.file-list')?.focus?.({ preventScroll: true });
    });
    row.addEventListener('dblclick', () => {
      if (wasRecentDrag()) return;
      if (en.dir) loadFileDir(pane, (cwd === '/' ? '' : cwd) + '/' + en.name);
      else openRemoteOrEdit(en, pane);
    });
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      // 右键未选中项 = 重置为单选该项;已选中项保持多选集,菜单作用于整组
      if (!(pane.selectedNames || []).includes(en.name)) selectEntries(pane, en, idx, { metaKey: false, shiftKey: false, ctrlKey: false });
      openFileCtxMenu(e.clientX, e.clientY, en, pane);
    });
    box.appendChild(row);
  }
  if (!entries.length && cwd && !pane.loading) {
    const empty = document.createElement('div');
    empty.className = 'file-empty';
    empty.textContent = '目录为空';
    box.appendChild(empty);
  }
  box.scrollTop = prevTop;
  pane._listScrollTop = box.scrollTop;
}

/* ---------------- 导航 ---------------- */

export function fileNavBack(pane) {
  if (!pane || pane.loading || pane.histIdx <= 0) return;
  return loadFileDir(pane, pane.hist[pane.histIdx - 1], { record: false, historyIndex: pane.histIdx - 1 });
}

export function fileNavForward(pane) {
  if (!pane || pane.loading || pane.histIdx < 0 || pane.histIdx >= pane.hist.length - 1) return;
  return loadFileDir(pane, pane.hist[pane.histIdx + 1], { record: false, historyIndex: pane.histIdx + 1 });
}

export function fileNavUp(pane) {
  if (!pane || !pane.cwd) return toast('请先打开一个远程目录', 'error');
  const up = fileParent(pane.cwd);
  if (up === pane.cwd) return;
  loadFileDir(pane, up);
}

export function fileRefresh(pane) {
  if (!pane || !pane.cwd) return;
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
    if (gen !== pane.reqGen) return;
    if (!r || typeof r.path !== 'string' || !r.path.startsWith('/') || !Array.isArray(r.entries)) {
      throw new Error('目录响应无效');
    }
    cacheListing(pane, dir, r.entries);
    if (pane.cwd !== dir) return;
    applyListing(pane, r.path, r.entries, { record: false, historyIndex: pane.histIdx }, s);
  } catch (e) {
    if (gen !== pane.reqGen || pane.cwd !== dir) return;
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
  if (!opts.force) {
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
  const list = q(pane, '.file-list');
  // 加载提示只留列表区居中的一份;写占位符会清空行,先留底真实滚动值,
  // 同目录重绘(renderFileList)据此还原,不让「刷新一下」把用户滚回顶部。
  if (list) {
    pane._listScrollTop = list.scrollTop;
    list.innerHTML = '<div class="file-empty">加载中…</div>';
  }
  pane.statusText = '';
  for (const sel of ['.fp-mkdir-row', '.fp-chmod-row']) q(pane, sel)?.classList.add('hidden');
  try {
    const r = await api('sftp:list', { sessionId: s.sessionId, path: dir });
    if (gen !== pane.reqGen) return false;
    if (!r || typeof r.path !== 'string' || !r.path.startsWith('/') || !Array.isArray(r.entries)) throw new Error('目录响应无效');
    cacheListing(pane, dir, r.entries);
    applyListing(pane, r.path, r.entries, opts, s);
    return true;
  } catch (e) {
    if (gen !== pane.reqGen) return false;
    pane.loading = false;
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

let lastCtxPos = { x: 100, y: 100 };
export function noteCtxPos(x, y) { lastCtxPos = { x, y }; }

export function openFileCtxMenu(x, y, en, pane) {
  if (!pane) return;
  const connected = !!paneSession(pane) && !pane.loading && !!pane.cwd;
  const target = paneSnapshot(pane);
  const full = pane.cwd ? remoteEntryPath(pane.cwd, en.name) : en.name;
  noteCtxPos(x, y);
  const guarded = (run) => () => {
    if (!isFilePaneCurrent(target)) return toast('目录已切换,请重新选择目标', 'error');
    return run(pane);
  };
  // 右键已选中项时菜单作用于整个选中组(含右键这项);单选退化为旧行为
  const group = (pane.selectedNames || []).length > 1 && (pane.selectedNames || []).includes(en.name)
    ? selectedEntryObjects(pane)
    : null;
  const batchLabel = group ? `(${group.length} 项)` : '';
  const menuTargets = group || [en];
  const allDirs = menuTargets.length > 0 && menuTargets.every((x) => x.dir);
  // 统一 5 组顺序(空组省略):① 常用编辑 → ② 文件操作 → ③ 视图/选择 → ④ 复制/移动 → ⑤ 危险。
  showCtxMenu(x, y, ctxSections([
    // ① 常用编辑:单文件的「打开」首选在线编辑(改完回传远端);重命名对文件与目录都适用
    [
      ...(en.dir ? [] : [
        { label: '在线编辑', icon: 'fileEdit', tooltip: '在应用内打开并直接回写远端文件', keywords: ['edit', 'remote', 'bj', 'bianji'], disabled: !connected || !!group, run: guarded((p) => openRemoteOrEdit(en, p)) },
      ]),
      { label: '重命名…', icon: 'pencil', tooltip: '重命名这一项', keywords: ['rename', 'cmm', 'chongmingming'], disabled: !connected || !!group, run: guarded((p) => startRename(en, p)) },
    ],
    // ② 文件操作:打开/外部程序/下载/新建目录/权限
    [
      ...(en.dir ? [{ label: '打开目录', icon: 'folderOpen', tooltip: '进入这个目录', keywords: ['open','dir','dk','dakai'], disabled: !connected, run: guarded((p) => loadFileDir(p, full)) }] : []),
      ...(allDirs ? [{
        label: group ? `查看大小${batchLabel}` : '查看大小', icon: 'info',
        tooltip: '用 du 统计目录内文件占用的总字节数',
        keywords: ['size', 'du', 'dx', 'daxiao', 'chakan daxiao'],
        disabled: !connected,
        run: guarded((p) => Promise.all(menuTargets.map((dir) => viewDirSize(dir, p)))),
      }] : []),
      ...(en.dir ? [] : [{ label: '用系统程序打开', icon: 'externalLink', tooltip: '下载到临时目录后用系统默认程序打开', keywords: ['open with','external','xt','xitong'], disabled: !connected || !!group, run: guarded((p) => openRemoteEntry(en, p)) }]),
      { label: group ? `下载${batchLabel}…` : '下载…', icon: 'download', tooltip: '把选中的项下载到本地', keywords: ['download', 'xz', 'xiazai'], disabled: !connected, run: guarded((p) => downloadEntry(en, p, group)) },
      { label: '新建文件夹…', icon: 'folderPlus', tooltip: '在当前目录新建目录', keywords: ['new folder', 'mkdir', 'xjj', 'xinjian'], disabled: !connected, run: guarded((p) => startMkdir(p)) },
      ...(group || en.dir ? [] : [{ label: '权限…', icon: 'shield', tooltip: '修改这一项的权限位', keywords: ['chmod', 'permission', 'qx', 'quanxian'], disabled: !connected, run: guarded((p) => startChmod(en, p)) }]),
    ],
    // ③ 视图/选择:选区的整体操作
    [
      // 名称与键位同源:名称取 canonical(全选文件),键位进专用列(S4)
      ...(group ? [{ label: '全选文件', icon: 'checkSquare', key: accelOf('files.selectAll'), tooltip: '选中当前目录的全部项', keywords: ['select all', 'qx', 'quanxuan'], run: () => { selectAllEntries(pane); focusFileList(pane); } }] : []),
    ],
    // ④ 复制/移动:目标位置与文本引用
    [
      { label: group ? `复制到${batchLabel}…` : '复制到…', icon: 'copy', tooltip: '把选中的项复制到另一台主机或目录', keywords: ['copy to', 'move', 'fzd', 'fuzhi'], disabled: !connected, run: guarded((p) => copyEntriesToHost(group || [en], p)) },
      ...(group || en.dir ? [] : [{ label: '创建副本', icon: 'copyPlus', tooltip: '在同一目录复制出一份副本', keywords: ['duplicate', 'copy', 'fuben'], disabled: !connected, run: guarded((p) => duplicateEntry(en, p)) }]),
      { label: '复制名称', icon: 'clipboard', tooltip: '只复制文件名', keywords: ['copy name', 'mc', 'mingcheng'], run: () => { const names = group ? group.map((g) => g.name) : [en.name]; copyText(names.join('\n')).then((ok) => toast(ok ? `已复制 ${names.length} 个名称` : '复制失败', ok ? 'success' : 'error')); } },
      { label: '复制完整路径', icon: 'fileText', tooltip: '复制含目录的绝对路径', keywords: ['copy path', 'lj', 'lujing'], run: () => { const paths = group ? group.map((g) => remoteEntryPath(pane.cwd, g.name)) : [full]; copyText(paths.join('\n')).then((ok) => toast(ok ? `已复制 ${paths.length} 个路径` : '复制失败', ok ? 'success' : 'error')); } },
      // D2-1 入口 1：轻量引用到 AI 对话（只传路径 + 元信息，发送前绝不预读文件内容）
      { label: '引用到 AI 对话', icon: 'sparkles', tooltip: '把这些路径作为上下文带进 AI 对话', keywords: ['ai', 'reference', 'yy', 'yinyong'], disabled: !connected, run: guarded(async (p) => {
        const host = paneSession(p)?.host;
        if (!host) return toast('连接不可用，无法引用', 'error');
        // 走 entry.js 在启动时注册的引用桥（避免 sftp → ai-reference 的模块环）。
        const bridge = state.aiReference;
        if (!bridge?.paths) return toast('AI 助手未就绪，请稍后重试', 'error');
        const items = group || [en];
        await bridge.paths({
          host,
          paths: items.map((it) => ({
            path: remoteEntryPath(p.cwd, it.name),
            kind: it.dir ? 'dir' : 'file',
            size: it.size ?? null,
          })),
        });
      }) },
    ],
    // ⑤ 危险操作:删除置底
    [
      { label: group ? `删除${batchLabel}` : (en.dir ? '删除目录' : '删除文件'), icon: 'trash', danger: true, tooltip: '从远端删除,不可撤销', keywords: ['delete', 'remove', 'sc', 'shanchu'], disabled: !connected, run: guarded((p) => removeEntry(en, p)) },
    ],
  ]));
}

/* ---------------- 复制到…/创建副本 ---------------- */

/// 「复制到…」:目标按"已连接会话 + 目录"选择,跨主机/同主机换目录都可走。
export async function copyEntriesToHost(items, pane) {
  const sessions = [...state.sessions.values()].filter((s) => s.status === 'connected');
  if (!sessions.length) return toast('没有已连接会话', 'error');
  const pick = await new Promise((resolve) => {
    const menu = sessions.map((s) => ({
      label: `${s.host.name} · ${s.host.username}@${s.host.host}:${s.host.port}`,
      checked: paneSession(pane)?.sessionId === s.sessionId,
      run: () => resolve(s),
    }));
    menu.push('-');
    menu.push({ label: '取消', run: () => resolve(null) });
    showCtxMenu(lastCtxPos.x, lastCtxPos.y, menu);
  });
  if (!pick) return;
  const srcSession = paneSession(pane);
  const sameSession = srcSession && pick.sessionId === srcSession.sessionId;
  const dstDir = await askPrompt(`复制 ${items.length} 项到 ${pick.host.name} 的哪个目录?`, {
    title: '复制到 ' + pick.host.name,
    okText: '复制',
    password: false,
    placeholder: pane.cwd || '/',
    validate: (v) => (v.trim().startsWith('/') ? null : '必须是绝对路径'),
  });
  if (!dstDir) return;
  if (sameSession && dstDir.trim() === pane.cwd) {
    return toast('源与目标目录相同;需要副本请用「创建副本」', 'error');
  }
  return submitCopyTask({
    srcSessionId: srcSession.sessionId,
    srcDir: pane.cwd,
    srcPaneId: pane.id,
    dstSessionId: pick.sessionId,
    dstDir: dstDir.trim(),
    dstPaneId: null,
    items: items.map((x) => ({ name: x.name, isDir: !!x.dir })),
  });
}

export async function duplicateEntry(en, pane) {
  // 同目录副本 = 复制任务,目标为同会话同目录,冲突策略自动重命名
  const s = paneSession(pane);
  if (!s) return toast('当前主机没有已连接的会话', 'error');
  return submitCopyTask({
    srcSessionId: s.sessionId,
    srcDir: pane.cwd,
    srcPaneId: pane.id,
    dstSessionId: s.sessionId,
    dstDir: pane.cwd,
    dstPaneId: pane.id,
    items: [{ name: en.name, isDir: !!en.dir }],
    autoRename: true,
  });
}

/* ---------------- 文件操作(快照语义) ---------------- */

/// 下载条目(单选/多选/目录统一入口):
/// - 单文件 → 原有另存对话框(sftp:download);
/// - 多选或含目录 → 选目标文件夹,走 sftp:downloadTree 递归批量下载。
export async function downloadEntry(en, paneArg, groupOverride = null) {
  const pane = paneArg || focusedFilePane();
  if (!pane) return toast('请先连接主机', 'error');
  // 组下载优先:右键多选组时菜单 run 显式带组,避免依赖全局选中集时序
  const sel = groupOverride || (en ? [en] : selectedEntryObjects(pane));
  if (!sel.length) return toast('请先选择要下载的文件', 'error');
  const target = paneSnapshot(pane);
  if (!target) return toast('请先连接并打开目录', 'error');
  const single = sel.length === 1 && !sel[0].dir ? sel[0] : null;
  if (single) {
    const remotePath = remoteEntryPath(target.cwd, single.name);
    const localPath = await api('dialog:saveFile', { defaultName: single.name });
    if (!localPath) return;
    setFilePaneStatus(target, `下载 ${single.name}…`);
    const task = registerDownloadTask({ paneId: target.paneId, sessionId: target.sessionId, name: single.name, remotePath, localPath });
    try {
      const r = await api('sftp:download', { sessionId: target.sessionId, remotePath, localPath, taskId: task.taskId });
      if (r?.cancelled) {
        task.cancelled();
        setFilePaneStatus(target, `已取消下载 ${single.name}`);
        return;
      }
      task.done(r?.bytes);
      setFilePaneStatus(target, `已保存到 ${localPath}`);
      toast(`已下载 ${single.name}`, 'success', { action: { label: '在文件夹中显示', run: () => revealLocalPath(localPath) } });
    } catch (e) {
      task.failed(e.message);
      setFilePaneStatus(target, '下载失败:' + e.message);
      toast('下载失败:' + e.message, 'error');
    }
    return;
  }
  await downloadSelectionToFolder(sel, target);
}

/// 批量/目录下载:选目标根目录 → 后端 downloadTree 逐项递归,
/// 本地同名文件自动加 (n) 后缀,不静默覆盖。
export async function downloadSelectionToFolder(sel, target) {
  const localRoot = await api('dialog:pickDirectory');
  if (!localRoot) return;
  const names = sel.map((x) => x.name);
  const task = registerTreeDownloadTask({ paneId: target.paneId, sessionId: target.sessionId, names, localRoot });
  setFilePaneStatus(target, `下载 ${names.length} 项…`);
  try {
    // 逐项提交:同一根目录下按"选中名"分别递归;后端逐文件上报进度
    let done = 0, skipped = 0, failed = 0, cancelled = false;
    for (const name of names) {
      if (task.isCancelled()) { cancelled = true; break; }
      const r = await api('sftp:downloadTree', { sessionId: target.sessionId, remotePath: remoteEntryPath(target.cwd, name), localPath: localRoot, taskId: task.taskId });
      task.itemDone(r);
      done += r.done || 0;
      skipped += r.skipped || 0;
      failed += r.failed || 0;
      if (r.cancelled) { cancelled = true; break; }
    }
    if (cancelled) {
      task.finish('cancelled', { done, skipped, failed });
      setFilePaneStatus(target, `已取消下载(${done} 完成 / ${failed} 失败)`);
      toast('下载已取消', 'error');
      return;
    }
    task.finish(failed ? 'partial' : 'done', { done, skipped, failed });
    const summary = `下载完成:${done} 成功 / ${skipped} 跳过 / ${failed} 失败`;
    setFilePaneStatus(target, summary);
    toast(summary, failed ? 'error' : 'success', done ? { action: { label: '打开文件夹', run: () => openLocalPath(localRoot) } } : undefined);
  } catch (e) {
    task.failed(e.message);
    setFilePaneStatus(target, '下载失败:' + e.message);
    toast('下载失败:' + e.message, 'error');
  }
}

/// 双击/右键「在线编辑」:优先内置编辑器;二进制/超大退回系统程序打开(临时副本)。
export async function openRemoteOrEdit(en, pane) {
  if (!pane) return toast('请先连接主机', 'error');
  if (!en) en = pane.entries.find((x) => x.name === pane.selected);
  if (!en) return toast('请先选择要编辑的文件', 'error');
  if (en.dir) return toast('目录请双击进入,不支持直接编辑', 'error');
  const target = paneSnapshot(pane);
  if (!target) return toast('请先连接并打开目录', 'error');
  const full = remoteEntryPath(target.cwd, en.name);
  setFilePaneStatus(target, `打开 ${en.name}:读取远端内容…`);
  const r = await openRemoteEditor({ sessionId: target.sessionId, remotePath: full, name: en.name });
  if (r.status === 'stale') return; // 弹窗已被关掉/换了文件,迟到的响应不再回写分屏状态
  if (r.status === 'opened') {
    setFilePaneStatus(target, `在线编辑 ${en.name}${r.message ? `(加载失败:${r.message})` : ''}`);
    return;
  }
  if (r.status === 'unsupported') {
    // 只有二进制/超大文件退回临时副本;E_NOT_FILE(已删除/变成目录)走下面的直接报错
    const ok = await askConfirm(`${r.message}\n\n改用系统程序打开(下载临时副本,改完不会回传远端)?`, {
      title: '无法在线编辑',
      okText: '用系统程序打开',
      cancelText: '取消',
      danger: false,
      defaultFocus: 'ok',
    });
    setFilePaneStatus(target, ok ? `打开 ${en.name}:下载临时副本…` : `未打开 ${en.name}`);
    return ok ? openRemoteEntry(en, pane) : undefined;
  }
  setFilePaneStatus(target, `打开失败:${r.message || '未知错误'}`);
}

export async function openRemoteEntry(en, pane) {
  if (!pane) return toast('请先连接主机', 'error');
  if (!en) en = pane.entries.find((x) => x.name === pane.selected);
  if (!en) return toast('请先选择要打开的文件', 'error');
  if (en.dir) return toast('目录请双击进入,不支持直接打开', 'error');
  const target = paneSnapshot(pane);
  if (!target) return toast('请先连接并打开目录', 'error');
  const full = remoteEntryPath(target.cwd, en.name);
  setFilePaneStatus(target, `打开 ${en.name}:下载临时副本…`);
  try {
    const r = await api('sftp:openRemote', { sessionId: target.sessionId, remotePath: full });
    const cur = findFilePane(target.paneId);
    if (cur && isFilePaneCurrent(target)) cur.lastOpen = r || null;
    setFilePaneStatus(target, `已用本地程序打开 ${en.name}`);
    toast(`已用本地程序打开 ${en.name}`, 'success');
  } catch (e) {
    setFilePaneStatus(target, `打开失败:${e.message}`);
    toast('打开失败:' + e.message, 'error');
  }
}

export function startRename(en, pane) {
  if (!pane) return;
  if (!en) return toast('请先选中文件或目录', 'error');
  const target = paneSnapshot(pane);
  if (!target) return toast('请先连接并打开目录', 'error');
  pane.renameMode = { from: en.name, ...target };
  q(pane, '.fp-mkdir-row').classList.remove('hidden');
  const input = q(pane, '.fp-mkdir-name');
  input.placeholder = `重命名为(原名 ${en.name})`;
  input.value = en.name;
  input.focus();
  input.select();
}

export async function commitFileRename(name, pane) {
  const target = pane && pane.renameMode;
  if (!target || !isFilePaneCurrent(target)) throw new Error('目录已切换,请重新选择重命名目标');
  if (!validEntryName(name)) throw new Error('名称不能为空、包含路径分隔符或为 . / ..');
  await api('sftp:rename', {
    sessionId: target.sessionId,
    from: remoteEntryPath(target.cwd, target.from),
    to: remoteEntryPath(target.cwd, name),
  });
  const cur = findFilePane(target.paneId);
  if (cur && cur.renameMode === target) {
    cur.renameMode = null;
    q(cur, '.fp-mkdir-row').classList.add('hidden');
    q(cur, '.fp-mkdir-name').value = '';
  }
  if (isFilePaneCurrent(target)) await loadFileDir(findFilePane(target.paneId), target.cwd, { force: true });
  return true;
}

export function startChmod(en, pane) {
  if (!pane) return;
  if (!en) return toast('请先选中文件或目录', 'error');
  const target = paneSnapshot(pane);
  if (!target) return toast('请先连接并打开目录', 'error');
  pane.chmodTarget = { ...en, ...target };
  q(pane, '.fp-chmod-row').classList.remove('hidden');
  q(pane, '.fp-chmod-octal').value = Number.isInteger(en.mode)
    ? formatModeOctal(en.mode)
    : (en.dir ? '0755' : '0644');
}

export async function removeEntry(en, paneArg) {
  const pane = paneArg || focusedFilePane();
  if (!pane) return toast('请先连接主机', 'error');
  const items = en ? [en] : selectedEntryObjects(pane);
  if (!items.length) return toast('请先选择要删除的项', 'error');
  const target = paneSnapshot(pane);
  if (!target) return toast('请先连接并打开目录', 'error');
  const label = items.length === 1
    ? `「${items[0].name}」${items[0].dir ? '(目录,将连同其全部内容删除)' : ''}`
    : `${items.length} 项(${items.filter((x) => x.dir).length} 个目录,目录将连同内容一起删除)`;
  if (!(await askConfirm(`确定删除 ${label} 吗?`, { title: items.length === 1 ? (items[0].dir ? '删除目录' : '删除文件') : '批量删除', okText: '删除' }))) return;
  let ok = 0;
  const errors = [];
  for (const item of items) {
    try {
      await api('sftp:remove', { sessionId: target.sessionId, path: remoteEntryPath(target.cwd, item.name), isDir: item.dir, recursive: item.dir });
      ok += 1;
    } catch (e) {
      errors.push(`${item.name}: ${e.message}`);
    }
  }
  if (errors.length) toast(`删除失败(${errors.length}):${errors.slice(0, 3).join(';')}${errors.length > 3 ? '…' : ''}`, 'error');
  else toast(`已删除 ${ok} 项`, 'success');
  if (isFilePaneCurrent(target)) await loadFileDir(findFilePane(target.paneId), target.cwd, { force: true });
}

/* ---------------- 书签(按 hostId 共享) ---------------- */

// 书签缓存:首次用到时拉取,增删改后刷新;导航只读缓存,不再每次请求后端。
// 数组顺序即显示顺序(管理对话框可调整)。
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

function isBookmarked(pane) {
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
  await loadBookmarks();
  const marked = isBookmarked(pane);
  await api(marked ? 'bookmarks:remove' : 'bookmarks:add', { hostId: s.host.id, path: pane.cwd });
  await loadBookmarks(true);
  refreshBookmarkButtons();
  toast(marked ? '已取消收藏当前目录' : '已收藏当前目录', 'success');
}

/// ▾ 下拉(同步生成,读缓存):最多 15 个书签,当前目录打勾;之后是「全部书签」与「管理书签」。
function bookmarkMenuItems(pane) {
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
    run: () => loadFileDir(pane, b.path),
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
export function startMkdir(pane) {
  const target = paneSnapshot(pane);
  if (!target) return toast('请先连接并打开目录', 'error');
  pane.renameMode = null;
  pane.mkdirTarget = target;
  q(pane, '.fp-mkdir-row')?.classList.remove('hidden');
  const input = q(pane, '.fp-mkdir-name');
  if (!input) return;
  input.value = '';
  input.placeholder = '新建文件夹名称';
  input.focus();
}

// 管理对话框:本主机的书签,可过滤、改别名、上移/下移、删除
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
      await api('bookmarks:update', { hostId: s.host.id, path: b.path, name: name.value });
      await afterBookmarkChange();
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
      await api('bookmarks:reorder', { hostId: s.host.id, paths: order });
      await afterBookmarkChange();
      const rows = [...box.querySelectorAll('.bm-row')];
      rows[index + delta]?.querySelector(delta < 0 ? '.bm-up:not(:disabled)' : '.bm-down:not(:disabled)')?.focus();
    };
    up.addEventListener('click', () => move(-1));
    down.addEventListener('click', () => move(1));
    row.querySelector('.bm-del').addEventListener('click', async () => {
      await api('bookmarks:remove', { hostId: s.host.id, path: b.path });
      await afterBookmarkChange();
    });
    box.appendChild(row);
  }
}

/* ---------------- 上传(队列快照 + 任务中心) ---------------- */

let uploadQueue = Promise.resolve();

export function chooseUploadConflict(name, target) {
  const session = state.sessions.get(target.sessionId);
  const host = session?.host;
  const label = host ? `${host.username}@${host.host}:${host.port}` : target.sessionId;
  return askConflict({
    id: 'upload-conflict-dialog',
    title: '上传同名文件',
    message: `目标 ${label} 的 ${target.cwd} 中已存在「${name}」。默认不覆盖。`,
    checkboxLabel: '对此队列的后续冲突使用相同策略',
    checkboxChecked: false,
    checkboxId: 'upload-conflict-all',
    cancelPolicy: 'cancel',
    buttons: [
      { policy: 'skip', label: '跳过(默认)' },
      { policy: 'overwrite', label: '覆盖', danger: true },
      { policy: 'rename', label: '自动重命名' },
      { policy: 'cancel', label: '取消剩余队列' },
    ],
  });
}

export function uploadLocalPaths(paths, target = snapshotFileTarget()) {
  const list = [...(paths || [])].filter(Boolean);
  if (!list.length) return Promise.resolve([]);
  if (!target) { toast('请先连接并打开远程目录', 'error'); return Promise.resolve([]); }
  const snapshot = Object.freeze({ paneId: target.paneId, sessionId: target.sessionId, cwd: target.cwd });
  const task = uploadQueue.then(() => runUploadQueue(list, snapshot));
  uploadQueue = task.catch(() => {});
  return task;
}

async function runUploadQueue(paths, target) {
  const results = [];
  let allPolicy = null;
  let cancelled = false;
  const names = paths.map((p) => p.split(/[\/\\]/).pop());
  const handle = registerUploadTask({ paneId: target.paneId, sessionId: target.sessionId, dstDir: target.cwd, names });
  for (const localPath of paths) {
    const name = localPath.split(/[\/\\]/).pop();
    if (cancelled || handle.isCancelled()) {
      cancelled = true;
      results.push({ localPath, cancelled: true });
      handle.mark(name, 'cancelled');
      continue;
    }
    setFilePaneStatus(target, `上传 ${name}…`);
    handle.mark(name, 'active');
    try {
      let conflictPolicy = allPolicy || 'error';
      let result = await api('sftp:upload', { sessionId: target.sessionId, localPath, remoteDir: target.cwd, conflictPolicy, taskId: handle.taskId });
      if (result?.conflict) {
        const choice = await chooseUploadConflict(name, target);
        if (choice.policy === 'cancel') {
          handle.cancelRest();
          cancelled = true;
          results.push({ localPath, cancelled: true });
          handle.mark(name, 'cancelled');
          continue;
        }
        conflictPolicy = choice.policy;
        if (choice.applyToAll) allPolicy = conflictPolicy;
        result = await api('sftp:upload', { sessionId: target.sessionId, localPath, remoteDir: target.cwd, conflictPolicy, taskId: handle.taskId });
      }
      if (result?.conflict) throw new Error('目标仍有同名文件,未上传');
      if (result?.cancelled) {
        cancelled = true;
        results.push({ localPath, cancelled: true });
        handle.mark(name, 'cancelled');
        continue;
      }
      results.push({ localPath, ...result, ok: !result?.skipped });
      handle.mark(name, result?.skipped ? 'skipped' : 'done', undefined, result?.bytes);
      setFilePaneStatus(target, result?.skipped ? `已跳过 ${name}` : `已上传 ${result?.remotePath || name}`);
    } catch (e) {
      results.push({ localPath, error: e.message, ok: false });
      handle.mark(name, 'failed', e.message);
      setFilePaneStatus(target, `上传失败(${name}):${e.message}`);
      toast(`上传失败(${name}):${e.message}`, 'error');
    }
  }
  const okCount = results.filter((r) => r.ok).length;
  const skipped = results.filter((r) => r.skipped).length;
  const failed = results.filter((r) => r.error).length;
  const cancelledCount = results.filter((r) => r.cancelled).length;
  const summary = `上传完成:${okCount} 成功 / ${skipped} 跳过 / ${failed} 失败 / ${cancelledCount} 取消`;
  handle.finish(failed ? 'partial' : cancelledCount ? 'cancelled' : 'done');
  if (isFilePaneCurrent(target)) await loadFileDir(findFilePane(target.paneId), target.cwd, { force: true });
  setFilePaneStatus(target, summary);
  toast(summary, failed ? 'error' : 'success');
  return results;
}

/* ---------------- 进度事件按归属路由 ---------------- */

/// 任务终态后刷新仍在浏览同一目录的文件分屏(复制/上传发布结果立即可见)。
/// 目录是归属主键:会话可能已切换(同主机等价),按 cwd 匹配。
export function refreshFilePanesFor(sessionId, dir) {
  if (!dir) return;
  for (const pane of allFilePanes()) {
    if (pane.cwd !== dir || pane.loading) continue;
    if (!paneSession(pane)) continue;
    loadFileDir(pane, dir, { force: true }).catch(() => {});
  }
}

/// sftp:progress 事件按归属路由:任务中心(有 taskId 时)与匹配的分屏状态行
/// 都更新。目录粒度:upload 事件带 remoteDir;download 事件由后端补 remoteDir
/// (源目录);lastSessionId 是该分屏最近一次操作的通道。
export function routeProgress(evt) {
  if (!evt) return;
  if (evt.taskId) taskProgressFromEvent(evt);
  for (const pane of allFilePanes()) {
    if (evt.sessionId && pane.lastSessionId && pane.lastSessionId !== evt.sessionId) continue;
    if (evt.remoteDir && pane.cwd !== evt.remoteDir) continue;
    // 阶段事件(skip/mkdir-failed/readdir-failed/file-failed)不带 pct,
    // 只报名称;带 pct 才显示百分比,避免 "undefined%"
    const op = evt.op === 'upload' ? '上传' : '下载';
    pane.statusText = evt.stage
      ? `${op} ${evt.name}:${evt.stage}${evt.error ? ' ' + evt.error : ''}`
      : typeof evt.pct === 'number' ? `${op} ${evt.name} ${evt.pct}%` : `${op} ${evt.name}…`;
  }
}

/* ---------------- 连接状态联动 ---------------- */

/// 本标签连接态变化(ssh:status → entry.js):全部断开 → 灰显;
/// 恢复连接 → 清灰显并刷新/补加载。
export function syncFilePanesForTab(tab) {
  const panes = filePanesIn(tab);
  if (!panes.length) return;
  const s = paneTransportSessionOf(tab);
  for (const pane of panes) {
    if (s) {
      if (pane.stale || !pane.cwd) {
        pane.stale = false;
        pane.staleReason = '';
        const dir = pane.cwd || s.lastFileDir || null;
        // 重连恢复强制走网络:断线期间远端可能已变,不吃缓存
        if (dir) {
          loadFileDir(pane, dir, { force: true }).catch(() => {});
          renderFilePane(pane);
        } else { pane.statusText = ''; renderFilePane(pane); }
      }
    } else {
      const changed = !pane.stale || !pane.staleReason;
      pane.stale = true;
      pane.staleReason = '连接已断开 — 重连后自动恢复';
      pane.statusText = pane.staleReason;
      if (changed) renderFilePane(pane);
    }
  }
}

/// 已知 tab 的传输会话解析(避免 ownerOf 反查;语义同 paneSession)
export function paneTransportSessionOf(tab) {
  const act = state.sessions.get(state.activeId);
  if (act && act.tabId === tab.id && act.status === 'connected') return act;
  return [...state.sessions.values()].find((s) => s.tabId === tab.id && s.status === 'connected') || null;
}

export function syncFilePanesForSession(sessionId) {
  const s = state.sessions.get(sessionId);
  const tab = s?.tabId ? state.tabs.get(s.tabId) : null;
  if (tab) syncFilePanesForTab(tab);
}
