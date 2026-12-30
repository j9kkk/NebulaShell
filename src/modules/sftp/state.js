import { state } from '../core.js';
import { icon } from '../../shared/icons.js';

/* ---------------- 层间动作注入 ----------------
 * 窗格/列表/书签只向下依赖 state;需要调用 ops / 文件传输侧的入口由门面统一绑定,
 * 避免 sftp 子模块之间以及 sftp ↔ file-transfer 出现静态环。 */
export const fileActions = {
  loadFileDir: null,
  wasRecentDrag: () => false,
  openFileCtxMenu: () => {},
  openRemoteOrEdit: () => {},
  commitFileRename: () => {},
  startMkdir: () => {},
  uploadLocalPaths: () => {},
  openTerminalPane: null,
  reconnectSession: null,
};

export function bindFileActions(actions) {
  Object.assign(fileActions, actions);
}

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

export function ownerOf(pane) {
  if (!pane) return null;
  for (const tab of state.tabs.values()) {
    if (tab.panes.get(pane.id) === pane) return tab;
  }
  return null;
}

export function tabHasTerminalPane(tab) {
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
      Promise.resolve(fileActions.openTerminalPane?.(tab.id)).catch(() => {});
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
  if (!s || typeof fileActions.reconnectSession !== 'function') return false;
  try {
    return await fileActions.reconnectSession(s.sessionId);
  } catch { return false; }
}

export function filePanesIn(tab) {
  return tab ? [...tab.panes.values()].filter((p) => p.kind === 'file') : [];
}

export function allFilePanes() {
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

export function setFilePaneStatus(target, text) {
  const pane = findFilePane(target?.paneId);
  if (!pane || !isFilePaneCurrent(target)) return;
  // 底部状态栏已移除(进度看任务中心、结果看 toast);statusText 保留为
  // 窗格数据(__nbTest 桥与断开态提示仍用),不再落到 DOM。
  pane.statusText = text;
}

/* ---------------- 窗格 DOM ---------------- */

/// 构建文件分屏内部 DOM(由 terminal.js 的 makePaneEl 在创建 file 窗格时调用)。
/// 无身份行/无模式标识;处理器闭包绑定 pane,幂等(el 只建一次)。

export function q(pane, sel) { return pane.el?.querySelector(sel) || null; }

/// 全量渲染一个窗格(列表/路径/导航/书签)。未挂载的窗格(后台标签)
/// 写在 detached el 上,重新挂载时自然可见。

export function formatModeOctal(mode) {
  return (mode & 0o7777).toString(8).padStart(4, '0');
}

/// 行 tooltip:完整权限(含八进制)/属主/大小/创建时间/修改时间。

export let lastCtxPos = { x: 100, y: 100 };
export function noteCtxPos(x, y) { lastCtxPos = { x, y }; }

export function paneTransportSessionOf(tab) {
  const act = state.sessions.get(state.activeId);
  if (act && act.tabId === tab.id && act.status === 'connected') return act;
  return [...state.sessions.values()].find((s) => s.tabId === tab.id && s.status === 'connected') || null;
}

/// 任务终态后刷新仍在浏览同一目录的文件分屏(复制/上传发布结果立即可见)。
/// 目录是归属主键:会话可能已切换(同主机等价),按 cwd 匹配。
export function refreshFilePanesFor(sessionId, dir) {
  if (!dir) return;
  for (const pane of allFilePanes()) {
    if (pane.cwd !== dir || pane.loading) continue;
    if (!paneSession(pane)) continue;
    fileActions.loadFileDir?.(pane, dir, { force: true }).catch(() => {});
  }
}
