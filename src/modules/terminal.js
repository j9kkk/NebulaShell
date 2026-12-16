// 终端会话:连接、标签与窗格、分屏、搜索、广播输入、只读、日志
import { $, activeTab, api, askConfirm, askPrompt, bindMenuButton, closeCtxMenu, closeModal, copyText, hasOpenModal, openExternalLink, openModal, parseFpError, showCtxMenu, state, stripFpMark, toast } from './core.js';
import { icon } from '../shared/icons.js';
import { ctxSections } from '../shared/menu-spec.js';
import { accelOf, appShortcutOf, matchAction } from './keymap.js';
import { bindCommandButton, commandMenuItem, refreshCommandStates } from './commands.js';
import { DIVIDER_SIZE, layoutMinSize, paneCapacity, paneMinSize, planGrid } from './terminal-layout.js';
import { renderSplitTree, replaceLayoutContent } from './split-layout-renderer.js';
import { planWorkspace, renderWorkspaceTree, syncWorkspaceChrome, tabMinimum, workspaceSignature } from './terminal-workspace.js';
import { escapeHtml, groupOf, hostAddressLabel } from '../shared/host-util.js';
import { rankItems } from '../shared/palette-match.js';
import { dropSessionMetrics, renderMonitorBar, renderMonitorDrawer } from './monitor.js';
import { buildFilePane, initFilePane, createFilePaneState, syncFilePanesForSession, syncFilePaneTerminalEntries, syncFilePaneTerminalEntry } from './sftp.js';
import { RDP_COMBOS, activeRdpPane, buildRdpPane, connectRdpPane, createRdpPaneState, disposeRdpPane, rdpPanesIn, reconnectRdpPane, renderRdpOverlay, sendRdpCombo, setRdpReadOnly, updateRdpStatusbar } from './rdp.js';
import { MAC_VNC_SHORTCUTS, activeVncPane, buildVncPane, connectVncPane, createVncPaneState, disposeVncPane, sendVncShortcut, setVncReadOnly, updateVncStatusbar, vncPanesIn } from './vnc.js';

/// 远程桌面窗格(RDP / VNC)共用同一套布局、焦点、关闭与回收规则,
/// 只有"连接语义与输入映射"按 kind 分叉到 rdp.js / vnc.js。
const isDesktopKind = (kind) => kind === 'rdp' || kind === 'vnc';
function desktopPanesIn(tab) {
  return tab ? [...tab.panes.values()].filter((p) => isDesktopKind(p.kind)) : [];
}
function disposeDesktopPane(pane) {
  if (pane?.kind === 'vnc') disposeVncPane(pane);
  else if (pane?.kind === 'rdp') disposeRdpPane(pane);
}
import { confirmTransferInterrupt, revealLocalPath } from './file-transfer.js';
import { openCastPlayer } from './cast-player.js';
import { fmtSize } from '../shared/format.js';
import { appendTrusted, createLine, feed as feedLine, firstCommandLine, resetLine } from '../shared/cmdline.js';
import { endsWithCommand, logicalLineEnd, normalizeSpace, readCommandFromBuffer, stripTerminalNoise } from '../shared/term-text.js';
import { findInlineSuggestion } from '../shared/term-suggest.js';
import { startMouseDrag } from '../shared/drag.js';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { WebglAddon } from '@xterm/addon-webgl';
import { ImageAddon } from '@xterm/addon-image';
import { THEMES, clampTermFontSize, termFontStack, termTheme, applyTheme, v } from './theme.js';

export { THEMES, termTheme, applyTheme, v };

/// 读剪贴板文本 —— 终端粘贴的唯一入口(快捷键与「粘贴」命令共用)。
/// Tauri 下必须走原生通道 `clipboard:readText`:WKWebView 的
/// navigator.clipboard.readText() 在无用户手势/跨应用读取时会被隐私策略拦下,
/// 并在窗口上弹一个系统悬浮「Paste」确认按钮;原生 NSPasteboard 读取零弹窗。
/// 浏览器/测试环境没有原生命令,降级到 navigator.clipboard.readText()。
export async function readClipboardText() {
  if (window.nebula?.invoke) {
    try {
      const r = await api('clipboard:readText');
      if (r && r.supported) return r.text || '';
    } catch { /* 原生通道不可用:落到浏览器剪贴板 */ }
  }
  try { return (await navigator.clipboard.readText()) || ''; } catch { return ''; }
}

// —— 标签页(E1):每个标签持有独立的布局树与窗格集合 ——
export function newTabId() { return 'tab-' + (++state.tabSeq); }

export function makeTab(tabId) {
  const el = document.createElement('div');
  el.className = 'tab';
  el.dataset.tab = tabId;
  el.innerHTML = `<span class="tab-dot connecting"></span><span class="tab-title">新标签</span><button class="tab-close" title="关闭标签">${icon('x')}</button>`;
  el.addEventListener('click', (e) => {
    if (e.target.classList.contains('tab-close')) return;
    activateTab(tabId);
  });
  el.querySelector('.tab-close').addEventListener('click', (e) => {
    e.stopPropagation();
    closeTab(tabId);
  });
  // 中键直接关闭(浏览器标签惯例);右键弹标签菜单。
  // 标签是多会话终端里除主机外最高频的操作对象,此前它没有任何右键动作,
  // 只有悬停才看得到的 ✕ —— 与终端/文件行已有右键菜单形成不对称。
  el.addEventListener('auxclick', (e) => {
    if (e.button === 1) { e.preventDefault(); closeTab(tabId); }
  });
  el.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation(); // 别让窗口级处理器(终端菜单)再插一手
    openTabCtxMenu(e.clientX, e.clientY, tabId);
  });
  if (typeof el.classList?.add === 'function' && typeof el.addEventListener === 'function') {
    el.classList.add('tab-entering');
    el.addEventListener('animationend', () => el.classList.remove('tab-entering'), { once: true });
  }
  $('#tabs').appendChild(el);
  return el;
}

export function createTab() {
  const id = newTabId();
  const tab = {
    id,
    el: makeTab(id),
    layout: null,
    panes: new Map(),
    zoomPaneId: null,
    activePaneId: null,
    sessionId: null, // 该标签当前挂载的会话(标签与窗格一一对应,分屏时取主窗格)
    customTitle: null, // 手动重命名的标签名;null = 跟随主会话主机名
  };
  state.tabs.set(id, tab);
  if (state.workspace?.mode === 'tiled') scheduleWorkspaceLayout();
  return tab;
}

/// 新建一个空标签并给出窗格选择器。标签栏 ＋ / ⌘T / 标签右键菜单共用同一入口,
/// 此前这三处的逻辑在 entry.js 里抄了两遍。
export function newTabWithPicker() {
  const tab = createTab();
  activateTab(tab.id);
  const paneId = newPaneId();
  tab.layout = leaf(paneId);
  tab.panes.set(paneId, { id: paneId, el: makePaneEl(paneId), sessionId: null });
  renderLayout();
  updateWelcome();
  return tab;
}

/// 标签右键菜单:按全应用统一的 5 组顺序排(空组省略)——① 常用编辑 → ② 文件操作
/// → ③ 视图/分屏 → ④ 复制/移动 → ⑤ 高级/危险(置底)。
/// 高频提权:「新增文件分屏」与「分屏」直接在一级首屏,一次点击到位;平铺/整理/放大/
/// 远程桌面分屏等低频布局动作仍收在「分屏与布局 ▸」里。
/// "关闭其他/右侧"按标签位置给出禁用态(已是唯一/最右时无意义),而不是藏起来 ——
/// 菜单项位置固定,才不会每次弹出都变一串。
export function openTabCtxMenu(x, y, tabId) {
  const tab = state.tabs.get(tabId);
  if (!tab) return;
  const ids = [...state.tabs.keys()];
  const idx = ids.indexOf(tabId);
  const firstSession = [...state.sessions.values()].find((s) => s.tabId === tabId);
  const live = !!firstSession && ['connected', 'connecting'].includes(firstSession.status);
  const paneCount = tab.panes.size;
  // 布局类命令都要显式窗格目标(pane.zoom / workspace.close 按目标算名称与可用性),
  // 落点 = 该标签的活动窗格,没有则第一个叶子。
  const anchorPane = tab.activePaneId || firstLeafPaneId(tab.layout) || null;
  const layoutCtx = anchorPane ? { tabId, paneId: anchorPane } : { tabId };
  const layoutItems = [
    commandMenuItem('pane.reflow', { tabId }),
    commandMenuItem('workspace.tile'),
    commandMenuItem('pane.zoom', layoutCtx),
    ...(desktopPanesIn(tab).length ? [{
      label: '新增远程桌面分屏',
      icon: 'monitor',
      tooltip: '在这个标签里再开一个远程桌面窗格',
      keywords: ['rdp', 'vnc', 'remote desktop', 'zmm', 'zhuomian'],
      disabled: !!desktopPaneBlocker(tab.id, desktopPanesIn(tab)[0].kind),
      run: () => addDesktopPane(desktopPanesIn(tab)[0].kind, null, tab.id, anchorPane),
    }] : []),
    ...(paneCount > 1 ? [commandMenuItem('workspace.close', layoutCtx, { danger: true })] : []),
  ];
  showCtxMenu(x, y, ctxSections([
    // ① 常用编辑:键位属于「活动标签」而不是右键的这个标签,所以只给名称不给键位(S6)
    [commandMenuItem('tab.new'), commandMenuItem('tab.rename', { tabId })],
    // ② 文件操作:新增文件分屏在首屏一级,2 步直达本标签的远程文件
    [commandMenuItem('tab.file.add', layoutCtx)],
    // ③ 视图/分屏:分屏直达,其余布局动作收进二级
    [commandMenuItem('pane.split', layoutCtx), { label: '分屏与布局', icon: 'layoutGrid', tooltip: '平铺、整理、放大与远程桌面分屏', keywords: ['layout', 'tile', 'reflow', 'zoom', 'buju', 'fenping'], submenu: layoutItems }],
    // ④ 复制/移动:地址与输入分发
    [
      {
        label: '复制主机地址',
        icon: 'clipboard',
        tooltip: '复制这个标签主会话的 username@host:port',
        keywords: ['copy address', 'dz', 'dizhi'],
        disabled: !firstSession,
        run: () => {
          const h = firstSession.host;
          copyText(hostAddressLabel(h)).then((ok) => toast(ok ? '已复制主机地址' : '复制失败', ok ? 'success' : 'error'));
        },
      },
      // 广播:不传 ctx —— 传了 tabId 会让注册表把它当成"这一格的加入/退出",
      // 这里要的是"开始广播…"这个选会话卡(广播中则为「停止广播」)
      commandMenuItem('tools.broadcast'),
      commandMenuItem('tools.forwards', { tabId }),
    ],
    // ⑤ 高级/危险:发送组合键容易误触(RDP R1),关闭类一律置底
    [
      // RDP 组合键只在这里出现:常驻面严禁放容易误触的 Ctrl+Alt+Del(设计稿 R1)
      ...(rdpPanesIn(tab).length ? [{
        label: '发送按键',
        icon: 'keyboard',
        tooltip: '向远程桌面发送 Ctrl+Alt+Del 等组合键',
        keywords: ['send keys', 'combo', 'anjian'],
        submenu: RDP_COMBOS.map((item) => ({
          label: item.label,
          hint: item.hint,
          run: () => sendRdpCombo(rdpPanesIn(tab)[0], item.combo),
        })),
      }] : []),
      // VNC(macOS)快捷键:⌘Space / ⌘C / ⌘V / ⌃⌘Q,低频高危组合只放二级菜单
      ...(vncPanesIn(tab).length ? [{
        label: '发送 macOS 快捷键',
        icon: 'command',
        tooltip: '向 macOS 远程桌面发送 Spotlight、复制、粘贴等系统快捷键',
        keywords: ['mac shortcut', 'combo', 'anjian', 'vnc'],
        submenu: MAC_VNC_SHORTCUTS.map((item) => ({
          label: item.label,
          hint: item.hint,
          run: () => sendVncShortcut(vncPanesIn(tab)[0], item.id),
        })),
      }] : []),
      ...(firstSession ? [live ? commandMenuItem('session.disconnect', { tabId }) : commandMenuItem('session.reconnect', { tabId })] : []),
      { label: '关闭标签', icon: 'x', danger: true, tooltip: '关闭这个标签及其全部窗格', keywords: ['close','gb','guanbi'], run: () => closeTab(tabId) },
      { label: '关闭其他标签', icon: 'x', disabled: ids.length <= 1, tooltip: '只保留这个标签', keywords: ['close others','gbqt'], run: () => { for (const id of ids) if (id !== tabId) closeTab(id); } },
      { label: '关闭右侧标签', icon: 'x', disabled: idx >= ids.length - 1, tooltip: '关闭这个标签右侧的全部标签', keywords: ['close right','gbyc'], run: () => { for (const id of ids.slice(idx + 1)) closeTab(id); } },
    ],
  ]), { label: '标签菜单' });
}

/// 重命名标签:走应用内输入框(原生 prompt 在 WKWebView 下不返回)。
/// 留空 = 清除自定义名,恢复"跟随主会话主机名"的默认行为。
export async function renameTab(tabId) {
  const tab = state.tabs.get(tabId);
  if (!tab) return;
  const name = await askPrompt('输入新的标签名;留空则恢复默认(跟随主机名)。', {
    title: '重命名标签',
    password: false,
    okText: '重命名',
    placeholder: tab.customTitle || '新标签',
  });
  if (name === null) return;
  tab.customTitle = name.trim();
  syncTabChrome();
}

/// 仅切换"活动标签"的标识与高亮,不触碰 DOM。
/// 用于新建会话时先把标签设为活动,避免随后的 activateTab 触发
/// innerHTML 清空 —— 那会把 term.open() 刚挂好的终端摘掉再挂回,造成首屏输出丢失。
export function setActiveTabId(tabId) {
  // Even a chrome-only away-and-back invalidates an outstanding target snapshot.
  const changed = state.activeTabId !== tabId;
  if (changed) focusRevision++;
  state.activeTabId = tabId;
  for (const [id, t] of state.tabs) t.el.classList.toggle('active', id === tabId);
  if (changed) revealActiveTab();
  syncTabPill();
}

/// D2 活动标签滑动药丸：量测活动 .tab 的 offsetLeft/offsetWidth 写入 #tabs CSS 变量，
/// 驱动 #tabs::before 平滑滑移；不向 #tabs 插入任何额外子元素（保持 children 纯标签契约）。
export function syncTabPill() {
  const strip = $('#tabs');
  if (!strip || typeof strip.style?.setProperty !== 'function') return;
  const active = strip.querySelector?.('.tab.active');
  const w = typeof active?.offsetWidth === 'number' ? active.offsetWidth : 0;
  if (!active || !(w > 0)) {
    // 无活动标签时药丸宽/位移也必须归零:只把 opacity 设 0,伪元素仍按旧宽度
    // 撑开空 #tabs 的 scrollWidth(syncTabOverflow 就会误判溢出)。
    strip.style.setProperty('--pill-w', '0px');
    strip.style.setProperty('--pill-x', '0px');
    strip.style.setProperty('--pill-o', '0');
    if (strip.dataset) delete strip.dataset.pill;
    return;
  }
  const x = typeof active.offsetLeft === 'number' ? active.offsetLeft : 0;
  const wasReady = strip.dataset?.pill === 'ready';
  strip.style.setProperty('--pill-x', x + 'px');
  strip.style.setProperty('--pill-w', w + 'px');
  strip.style.setProperty('--pill-o', '1');
  if (!wasReady && strip.dataset) {
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (strip.querySelector?.('.tab.active')) strip.dataset.pill = 'ready';
      });
    } else {
      strip.dataset.pill = 'ready';
    }
  }
}

// —— 标签条溢出:滚动条已隐藏(见 style.css #tabs),改由滚轮横向滚动、活动标签
// 自动滚入视野、溢出时显示「全部标签」按钮 ——

/// 把活动标签滚进 #tabs 可视区。只滚标签条本身(scrollIntoView 会连带滚动祖先);
/// 两端各留出右端淡出遮罩的宽度。只在活动标签变化或其标题变化时调用,
/// 不在每次状态刷新时把用户滚走的标签条拉回来。
function revealActiveTab() {
  const el = state.tabs.get(state.activeTabId)?.el;
  const strip = el?.parentElement;
  if (!strip || typeof strip.getBoundingClientRect !== 'function' || !(strip.scrollWidth > strip.clientWidth)) return;
  const pad = 24;
  const s = strip.getBoundingClientRect();
  const r = el.getBoundingClientRect();
  if (r.left < s.left + pad) strip.scrollLeft -= s.left + pad - r.left;
  else if (r.right > s.right - pad) strip.scrollLeft += r.right - (s.right - pad);
}

function syncTabOverflow() {
  const strip = $('#tabs');
  const button = $('#btn-tab-list');
  if (!strip || !button) return;
  // 0/1 个标签不存在"溢出"可言:即使 #tabs 的 ::before 药丸或测量误差把
  // scrollWidth 撑大,也不能让「全部标签 0 ▾」按钮冒出来。
  const over = state.tabs.size > 1 && strip.scrollWidth > strip.clientWidth + 1;
  strip.classList.toggle('overflowing', over);
  strip.classList.toggle('at-end', strip.scrollLeft + strip.clientWidth >= strip.scrollWidth - 1);
  button.classList.toggle('hidden', !over);
  button.querySelector('.tab-count').textContent = String(state.tabs.size);
  syncTabPill();
}

/// 全部标签列表(「全部标签」按钮与 tabs.list 命令共用):每行 = 状态圆点 + 标题
/// + 活动勾选(右侧 ✓,同时保留 aria-checked 与 .on 激活色),选中即切换;
/// 行尾 action 为 × 关闭按钮(不嵌套按钮,由 core 渲染成 .ctx-row 的兄弟钮)。
export function tabListItems() {
  return [...state.tabs.values()].map((tab) => {
    const active = tab.id === state.activeTabId;
    const title = tab.el.querySelector('.tab-title')?.textContent || '新标签';
    return {
      label: title,
      icon: 'circleDot',
      key: active ? '✓' : undefined,
      checked: active,
      run: () => activateTab(tab.id),
      action: {
        icon: 'x',
        title: '关闭标签',
        label: `关闭标签 ${title}`,
        run: async () => {
          await closeTab(tab.id, { keepMenu: true });
          return tabListRefreshItems();
        },
      },
    };
  });
}

/// 行内关闭后决定原地刷新还是收口:仍有多标签且标签条继续溢出时返回新列表,
/// 剩 0 项或关到标签条不再溢出时返回 null(core 会关闭菜单)。
function tabListRefreshItems() {
  syncTabOverflow();
  const button = $('#btn-tab-list');
  if (!state.tabs.size || button?.classList.contains('hidden')) return null;
  return tabListItems();
}

/// tabs.list 命令:按钮可见时锚在按钮下,否则锚在标签条左下;关闭后焦点回到终端。
export function openTabList() {
  const button = $('#btn-tab-list');
  const visible = !!button?.getClientRects().length;
  const r = (visible ? button : $('#tabs')).getBoundingClientRect();
  const back = document.querySelector('.term-pane.focused .xterm-helper-textarea') || document.activeElement;
  showCtxMenu(r.left, r.bottom + 4, tabListItems(), { label: '全部标签', trigger: visible ? button : undefined, returnFocus: back });
}

export function reorderTabs(orderedIds) {
  if (!Array.isArray(orderedIds) || state.tabs.size <= 1) return false;
  const oldOrder = [...state.tabs.keys()];
  const newTabs = new Map();
  for (const id of orderedIds) {
    const tab = state.tabs.get(id);
    if (tab && !newTabs.has(id)) newTabs.set(id, tab);
  }
  for (const [id, tab] of state.tabs) {
    if (!newTabs.has(id)) newTabs.set(id, tab);
  }
  const newOrder = [...newTabs.keys()];
  const orderChanged = newOrder.length !== oldOrder.length || !newOrder.every((id, i) => id === oldOrder[i]);
  state.tabs = newTabs;
  const strip = $('#tabs');
  if (strip && typeof strip.appendChild === 'function') {
    const domOrder = [...strip.querySelectorAll('.tab')].map((el) => el.dataset.tab);
    if (domOrder.length !== newOrder.length || !domOrder.every((id, i) => id === newOrder[i])) {
      for (const tab of state.tabs.values()) {
        if (tab.el) strip.appendChild(tab.el);
      }
    }
  }
  if (!orderChanged) return false;
  syncTabChrome();
  if (state.workspace?.mode === 'tiled') renderLayout();
  return true;
}

export function bindTabStrip() {
  const strip = $('#tabs');
  const button = $('#btn-tab-list');
  if (!strip) return;
  // 纵向滚轮映射为横向滚动;Shift+滚轮与触控板横扫本来就是横向,交给原生
  strip.addEventListener('wheel', (e) => {
    if (e.shiftKey || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
    if (!(strip.scrollWidth > strip.clientWidth)) return;
    e.preventDefault();
    strip.scrollLeft += e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
  }, { passive: false });
  strip.addEventListener('scroll', syncTabOverflow, { passive: true });
  // 拖拽标签卡片头改变排序(左键按住水平拖动超过 5px 进入排序态)
  strip.addEventListener('mousedown', (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    const tabEl = e.target?.closest?.('.tab');
    if (!tabEl) return;
    // 关闭钮先行排除,再按默认动作拦截:否则会吞掉它的 mousedown 焦点行为
    if (e.target?.closest?.('.tab-close') || state.tabs.size <= 1) return;
    // 按下不走默认动作:WebKit 会从标题起选区,拖动中把沿途标签标题一并选中且松手后
    // 残留(只在 mousemove 里 preventDefault 拦不住,选区在按下时就开始了)
    e.preventDefault?.();
    let ghost = null;
    let grabOffsetX = 0;
    startMouseDrag(e, tabEl, {
      onMove: (ev) => {
        // 创建跟随光标的悬浮卡片 (Floating Ghost)
        if (!ghost && typeof tabEl.getBoundingClientRect === 'function' && typeof document?.createElement === 'function' && document?.body) {
          const tabRect = tabEl.getBoundingClientRect();
          grabOffsetX = (ev.clientX !== undefined ? ev.clientX : tabRect.left) - tabRect.left;
          ghost = document.createElement('div');
          ghost.className = 'tab-ghost';
          const html = tabEl.innerHTML || '';
          if (html) {
            ghost.innerHTML = html;
          } else if (typeof tabEl.querySelector === 'function') {
            const dot = document.createElement('span');
            dot.className = tabEl.querySelector('.tab-dot')?.className || 'tab-dot';
            const title = document.createElement('span');
            title.className = 'tab-title';
            title.textContent = tabEl.querySelector('.tab-title')?.textContent || '';
            ghost.appendChild(dot);
            ghost.appendChild(title);
          }
          if (tabRect.width) ghost.style.width = tabRect.width + 'px';
          if (tabRect.height) ghost.style.height = tabRect.height + 'px';
          ghost.style.left = tabRect.left + 'px';
          ghost.style.top = tabRect.top + 'px';
          document.body.appendChild(ghost);
        }
        if (ghost && ev.clientX !== undefined) {
          ghost.style.left = (ev.clientX - grabOffsetX) + 'px';
        }
        if (strip.scrollWidth > strip.clientWidth && typeof strip.getBoundingClientRect === 'function') {
          const sr = strip.getBoundingClientRect();
          const edge = 28;
          if (ev.clientX < sr.left + edge) strip.scrollLeft -= 10;
          else if (ev.clientX > sr.right - edge) strip.scrollLeft += 10;
        }
        const others = [...strip.querySelectorAll('.tab')].filter((t) => t !== tabEl);
        let beforeEl = null;
        for (const other of others) {
          const r = other.getBoundingClientRect?.();
          if (r && ev.clientX < r.left + r.width / 2) {
            beforeEl = other;
            break;
          }
        }
        // 判定占位槽目标位置是否发生变化:变化时采用 FLIP 技术让其他标签平滑滑移避让
        const targetChanged = beforeEl
          ? tabEl.nextElementSibling !== beforeEl
          : strip.children?.[strip.children.length - 1] !== tabEl;
        if (targetChanged) {
          // 1. FIRST: 记录各兄弟标签移动前的屏幕坐标
          const firstPos = new Map();
          for (const other of others) {
            if (typeof other.getBoundingClientRect === 'function') {
              firstPos.set(other, other.getBoundingClientRect().left);
            }
          }
          // 2. LAST: 将占位节点 tabEl 移动到新插槽
          if (beforeEl) {
            if (typeof strip.insertBefore === 'function') {
              strip.insertBefore(tabEl, beforeEl);
            } else if (Array.isArray(strip.children)) {
              const fromIdx = strip.children.indexOf(tabEl);
              if (fromIdx >= 0) strip.children.splice(fromIdx, 1);
              const toIdx = strip.children.indexOf(beforeEl);
              strip.children.splice(toIdx >= 0 ? toIdx : strip.children.length, 0, tabEl);
            }
          } else if (typeof strip.appendChild === 'function') {
            strip.appendChild(tabEl);
          } else if (Array.isArray(strip.children)) {
            const fromIdx = strip.children.indexOf(tabEl);
            if (fromIdx >= 0) strip.children.splice(fromIdx, 1);
            strip.children.push(tabEl);
          }
          // 3. INVERT & 4. PLAY: 对发生位移的标签应用反向偏移与平滑过渡
          for (const other of others) {
            const oldLeft = firstPos.get(other);
            if (oldLeft === undefined) continue;
            const newRect = other.getBoundingClientRect?.();
            if (!newRect) continue;
            const dx = oldLeft - newRect.left;
            if (Math.abs(dx) > 0.5) {
              other.style.transition = 'none';
              other.style.transform = `translateX(${dx}px)`;
              if (typeof requestAnimationFrame === 'function') {
                requestAnimationFrame(() => {
                  other.style.transition = 'transform 0.18s cubic-bezier(0.2, 0, 0, 1)';
                  other.style.transform = '';
                });
              } else {
                other.style.transform = '';
              }
            }
          }
        }
      },
      onEnd: () => {
        const others = [...strip.querySelectorAll('.tab')].filter((t) => t !== tabEl);
        const cleanOthers = () => {
          for (const other of others) {
            if (other?.style) {
              other.style.transition = '';
              other.style.transform = '';
            }
          }
        };
        const orderedIds = [...strip.querySelectorAll('.tab')].map((el) => el.dataset.tab).filter(Boolean);
        reorderTabs(orderedIds);
        if (tabEl.dataset.tab && state.activeTabId !== tabEl.dataset.tab) {
          activateTab(tabEl.dataset.tab);
        }
        // 松开拖拽:悬浮卡片吸附 (Magnetic Snap) 到占位槽终点坐标
        const targetRect = typeof tabEl.getBoundingClientRect === 'function' ? tabEl.getBoundingClientRect() : null;
        const ghostRect = ghost && typeof ghost.getBoundingClientRect === 'function' ? ghost.getBoundingClientRect() : null;
        if (ghost && targetRect && ghostRect && typeof window !== 'undefined' && typeof ghost.addEventListener === 'function' && typeof requestAnimationFrame === 'function' && (Math.abs(targetRect.left - ghostRect.left) > 0.5 || Math.abs(targetRect.top - ghostRect.top) > 0.5)) {
          const dx = targetRect.left - ghostRect.left;
          const dy = targetRect.top - ghostRect.top;
          tabEl.classList.add('tab-snapping');
          ghost.style.transition = 'transform 0.16s cubic-bezier(0.25, 1, 0.5, 1)';
          ghost.style.transform = `translate(${dx}px, ${dy}px)`;
          let settled = false;
          const settle = () => {
            if (settled) return;
            settled = true;
            tabEl.classList.remove('tab-snapping');
            ghost.remove?.();
            cleanOthers();
            syncTabPill();
          };
          ghost.addEventListener('transitionend', settle, { once: true });
          setTimeout(settle, 180);
        } else {
          ghost?.remove?.();
          cleanOthers();
          syncTabPill();
        }
      },
    });
  });
  // 尺寸变化(窗口/侧栏/右侧栏)与标签增删、标题变化都会改变是否溢出
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(syncTabOverflow).observe(strip);
  if (typeof MutationObserver !== 'undefined') new MutationObserver(syncTabOverflow).observe(strip, { childList: true, subtree: true, characterData: true });
  if (button) bindMenuButton(button, tabListItems, { label: '全部标签', alignRight: true, emptyText: '没有打开的标签' });
  syncTabOverflow();
}

/// 纯文件分屏标签:后台 SSH 会话(headless)没有终端窗格,标签焦点落在文件分屏上。
/// 状态栏/重连仍以该会话为代言人(activeId 保持指向它),但不碰已释放的 xterm。
function activateHeadlessSession(s, { focus = false } = {}) {
  const tab = s && state.tabs.get(s.tabId);
  if (!s || !tab) return;
  const changed = state.activeTabId !== tab.id;
  const selectionChanged = changed || state.activeId !== s.sessionId;
  setActiveTabId(tab.id);
  if (tab.zoomPaneId && !tab.panes.has(tab.zoomPaneId)) tab.zoomPaneId = null;
  else if (changed && state.workspace?.mode !== 'tiled') renderLayout();
  if (selectionChanged) focusRevision++;
  state.activeId = s.sessionId;
  tab.sessionId = s.sessionId;
  const fp = (tab.zoomPaneId && tab.panes.get(tab.zoomPaneId)?.kind === 'file' ? tab.zoomPaneId : null)
    || (tab.activePaneId && tab.panes.get(tab.activePaneId)?.kind === 'file' ? tab.activePaneId : null)
    || [...tab.panes.values()].find((p) => p.kind === 'file')?.id
    || firstLeafPaneId(tab.layout);
  if (fp && tab.activePaneId !== fp) tab.activePaneId = fp;
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('nb:active-session'));
  }
  syncFocusedPane(tab.id, fp);
  syncTabChrome();
  updateStatusbar(s);
  syncAllPaneStatusBanners();
  if (selectionChanged) loadSessionLogState(s);
  renderMonitorBar();
  syncWebglForVisibility();
  if (focus && fp) {
    const el = tab.panes.get(fp)?.el;
    if (el?.isConnected && !hasOpenModal()) { try { el.focus?.({ preventScroll: true }); } catch { /* ignore */ } }
  }
}

/// 切换标签:只挂载目标标签的窗格,其余标签的终端保留在内存中不销毁
let focusRevision = 0;

export function activateTab(tabId, focus = true, { keepMenu = false } = {}) {
  const tab = state.tabs.get(tabId);
  if (!tab) return;
  const changed = state.activeTabId !== tabId;
  setActiveTabId(tabId);
  // Tiled focus changes are chrome-only; never reparent an xterm on a click.
  if (changed && state.workspace?.mode !== 'tiled') renderLayout();
  // 下拉列表里关标签时切到后备标签:保活菜单、不抢焦,列表才能原地刷新剩余项。
  if (!keepMenu) closeCtxMenu();
  const empty = tab.activePaneId && tab.panes.get(tab.activePaneId);
  if (empty && !empty.sessionId && empty.kind !== 'file') activatePane(tab.id, empty.id, false);
  else {
    // Headless transport sessions have no pane of their own; a zoomed file pane
    // must not hide the tab's session from activateTab.
    const session = state.sessions.get(tab.sessionId)
      || [...state.sessions.values()].find((s) => s.tabId === tab.id && (s.headless || !tab.zoomPaneId || s.paneId === tab.zoomPaneId));
    if (session?.headless) activateHeadlessSession(session, { focus });
    else if (session) activateSession(session.sessionId, { focus });
    else activatePane(tab.id, firstLeafPaneId(tab.layout), false);
  }
  // Focus can scroll xterm's textarea to the bottom of an oversized tile. Reveal
  // its header afterward; nearest on the whole oversized card may do nothing.
  if (state.workspace?.mode === 'tiled' && !state.workspace.fits) {
    tab.workspaceTile?.querySelector('.workspace-tile-header')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  updateWelcome();
}

export function paneOwner(paneId, tabId) {
  if (tabId) return state.tabs.get(tabId)?.panes.has(paneId) ? state.tabs.get(tabId) : null;
  return [...state.tabs.values()].find((tab) => tab.panes.has(paneId)) || null;
}

export function activatePane(tabId, paneId, focus = false) {
  const tab = state.tabs.get(tabId);
  const pane = tab?.panes.get(paneId);
  // 文件分屏:只取"焦点窗格"身份(⌘A/上传/关闭作用于它),
  // 不抢终端焦点、不动 activeId —— 两条焦点线完全解耦(见设计 7-1)。
  if (pane?.kind === 'file') return activateFilePane(tabId, paneId);
  // 桌面窗格(RDP / VNC)也有 pane.sessionId,但它不在 state.sessions 里;
  // 走 activateSession 会找不到会话提前 return,焦点切屏就失效了。
  if (pane?.sessionId && !isDesktopKind(pane.kind)) return activateSession(pane.sessionId, { focus });
  if (!tab) return;
  const changed = state.activeTabId !== tabId;
  setActiveTabId(tabId);
  if (changed && state.workspace?.mode !== 'tiled') renderLayout();
  if (changed || state.activeId !== null || tab.activePaneId !== (paneId || null)) focusRevision++;
  tab.activePaneId = paneId || null;
  state.activeId = null;
  syncFocusedPane(tab.id, paneId);
  syncTabChrome();
  // 桌面窗格没有 SSH 会话,状态栏要按它自己的状态写,否则底部会显示「尚未建立连接」
  if (pane?.kind === 'rdp') updateRdpStatusbar(pane);
  else if (pane?.kind === 'vnc') updateVncStatusbar(pane);
  else updateStatusbar(null);
  // 桌面窗格没有 SSH 会话:焦点要显式落到画布上,键盘事件才收得到
  if (isDesktopKind(pane?.kind) && focus) pane.surface?.focus?.({ preventScroll: true });
  // 没有活动会话 = 状态栏不再代言任何窗格,断开的窗格都要亮出横幅
  syncAllPaneStatusBanners();
  renderMonitorBar();
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('nb:active-session'));
  }
}

/// 文件分屏获得焦点:标记 .focused + 记为标签活动窗格,其余一概不动。
function activateFilePane(tabId, paneId) {
  const tab = state.tabs.get(tabId);
  if (!tab || !tab.panes.get(paneId)) return;
  const changed = state.activeTabId !== tabId;
  setActiveTabId(tabId);
  if (changed && state.workspace?.mode !== 'tiled') renderLayout();
  if (tab.activePaneId !== paneId) { focusRevision++; tab.activePaneId = paneId; }
  syncFocusedPane(tabId, paneId);
  notifyTerminalStateChange();
}

function syncFocusedPane(tabId, paneId) {
  for (const tab of state.tabs.values()) {
    for (const pane of tab.panes.values()) pane.el.classList.toggle('focused', tab.id === tabId && pane.id === paneId);
  }
}

/// 关闭标签:释放该标签下所有会话。
/// 有传输任务借用标签内连接时,先经确认底座(一次汇总,不逐会话打断)。
export async function closeTab(tabId, { keepMenu = false } = {}) {
  const tab = state.tabs.get(tabId);
  if (!tab) return;
  if (tab.transferConfirming) return;
  const ids = [...state.sessions.values()].filter((s) => s.tabId === tabId).map((s) => s.sessionId);
  if (ids.length && !tab.transferConfirmed) {
    tab.transferConfirming = true;
    let ok = false;
    try { ok = await confirmTransferInterrupt(ids); } finally { tab.transferConfirming = false; }
    if (!ok) return;
    tab.transferConfirmed = true;
  }
  const wasActive = state.activeTabId === tabId;
  tab.closing = true;
  for (const sid of ids) closeSession(sid, { checkTransfers: false });
  // 桌面窗格没有 SSH 会话:关标签时必须显式断开,否则后端会话会留到进程退出
  for (const pane of desktopPanesIn(tab)) disposeDesktopPane(pane);
  tab.el.remove();
  tab.workspaceTile?.remove();
  state.tabs.delete(tabId);
  if (!state.tabs.size) {
    state.activeTabId = null;
    state.activeId = null;
    state.workspace = { mode: 'single', layout: null, fits: true };
    updateStatusbar(null);
    renderMonitorBar();
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent('nb:active-session'));
    }
  } else if (wasActive) {
    state.activeId = null;
    setActiveTabId([...state.tabs.keys()][0]);
  }
  if (wasActive || !state.tabs.size || state.workspace?.mode === 'tiled') renderLayout();
  // keepMenu:从「全部标签」下拉关闭当前活动标签时,切后备标签只换活动态,
  // 不关下拉、不抢焦点(列表由调用方原地刷新剩余项)。
  if (wasActive && state.activeTabId) activateTab(state.activeTabId, !keepMenu, { keepMenu });
  syncTabChrome();
  updateWelcome();
}

/// 同步标签标题/状态点(取该标签主会话;手动重命名的标签优先显示自定义名)
export function notifyTerminalStateChange() {
  // Command availability listens on document; events dispatched on window do not reach it.
  if (typeof document !== 'undefined') document.dispatchEvent(new CustomEvent('nebula:state-change'));
}

export function syncTabChrome() {
  notifyTerminalStateChange();
  let activeRetitled = false;
  for (const [tabId, tab] of state.tabs) {
    const s = [...state.sessions.values()].find((x) => (x.tabId || null) === tabId);
    const title = tab.el.querySelector('.tab-title');
    const dot = tab.el.querySelector('.tab-dot');
    // 录制标记:标签里任一会话在录时标题后显示红点(已暂停时不闪)
    const rec = [...state.sessions.values()].filter((x) => x.tabId === tabId && x.logActive);
    tab.el.classList.toggle('tab-rec', rec.some((x) => x.status === 'connected'));
    tab.el.classList.toggle('tab-rec-paused', rec.length > 0 && rec.every((x) => x.status !== 'connected'));
    const before = title.textContent;
    if (s) {
      title.textContent = tab.customTitle || s.host.name;
      dot.className = 'tab-dot ' + s.status;
    } else if (desktopPanesIn(tab).length) {
      // 桌面标签没有 SSH 会话:标题与状态点由第一个桌面窗格代言
      const pane = desktopPanesIn(tab)[0];
      title.textContent = tab.customTitle || `${pane.host?.name || pane.host?.host || '远程桌面'} [${pane.kind === 'vnc' ? 'VNC' : 'RDP'}]`;
      dot.className = 'tab-dot ' + (pane.phase === 'connected' ? 'connected' : pane.phase === 'connecting' ? 'connecting' : 'disconnected');
    } else {
      title.textContent = tab.customTitle || '新标签';
      dot.className = 'tab-dot';
    }
    if (tabId === state.activeTabId && title.textContent !== before) activeRetitled = true;
  }
  // 活动标签换了标题(新建后连上主机、重命名)宽度会变,可能被挤出可视区
  if (activeRetitled) revealActiveTab();
  // 首页标签:只在"还没有任何标签"(未连接)时出现;一有标签就收起。
  // 它不在 state.tabs 里,所以平铺、⌘1..9、全部标签都不受影响。
  const home = $('#tab-home');
  if (home) home.hidden = state.tabs.size > 0;
  syncWorkspaceChrome(state.tabs, state.activeTabId);
  syncTabPill();
}

// —— 分屏布局(E3):二叉布局树,leaf 持有 paneId ——
export function newPaneId() { return 'pane-' + (++state.paneSeq); }

// 窗格工具条(终端窗格右上角)只放**这一个窗格的框架动作**:[✕ 关闭][⤢ 放大]。
// 并且只在多窗格时出现 —— 单窗格时关掉它就等于关掉标签(标签行已有 ✕)、放大
// 也无意义,这两个按钮在这里是纯噪声。
//
// 2026-11 之前这里有 6 个无文字图标(文件分屏/端口转发/广播/日志/重连/✕⤢),
// 与「终端右键菜单」几乎一一重合,而后者带文字标签;于是右上角留下一排"看不出
// 管什么"的按钮。按作用域拆开后每个动作都只留一个常驻入口:
//   文件分屏 · 重排 · 平铺 · 放大 → 标签行右侧 ▾(entry.js splitMenuItems)
//   端口转发                     → 侧栏「⠇」/ 终端右键菜单
//   会话录制 · 重连 · 广播        → 状态栏「⋯」更多菜单 + 命令注册表
//   关闭窗格 · 放大窗格           → 本工具条(多窗格时)+ 终端右键菜单
const PANE_TOOLS = [];

function paneToolButton(cls, command, paneId, tabId, direct = null) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = cls;
  btn.dataset.command = command;
  btn.dataset.cmdPane = paneId;
  if (tabId) btn.dataset.cmdTab = tabId;
  btn.setAttribute('data-label-title', '');
  // mousedown 不冒泡到窗格:点工具条不等于激活该窗格
  btn.addEventListener('mousedown', (e) => e.stopPropagation());
  // 冒泡阶段拦截:捕获阶段在目标自身上 stopPropagation 会连同本按钮的
  // 普通监听一起跳过(DOM 规范的目标阶段分两轮调用),按钮就点不动了。
  btn.addEventListener('click', (e) => e.stopPropagation());
  if (direct) {
    btn.dataset.commandDirect = '1';
    btn.addEventListener('click', direct);
  } else bindCommandButton(btn);
  return btn;
}

export function appendPaneButtons(el, paneId, tabId = paneOwner(paneId)?.id) {
  const bar = document.createElement('div');
  bar.className = 'pane-toolbar';
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', '窗格操作');
  for (const tool of PANE_TOOLS) {
    const btn = paneToolButton(`pane-tb-btn ${tool.cls}`, tool.command, paneId, tabId);
    btn.innerHTML = icon(tool.icon) + (tool.text ? `<span class="pane-tb-text">${tool.text}</span>` : '');
    bar.appendChild(btn);
  }
  const closeBtn = paneToolButton('pane-close-btn', 'workspace.close', paneId, tabId, () => closeActivePane(paneId, tabId));
  closeBtn.innerHTML = icon('x');
  closeBtn.title = '关闭窗格';
  const zoomBtn = paneToolButton('pane-zoom-btn', 'pane.zoom', paneId, tabId, () => togglePaneZoom(paneId, tabId));
  zoomBtn.innerHTML = icon('zoom');
  zoomBtn.title = '放大窗格';
  for (const child of [closeBtn, zoomBtn]) bar.appendChild(child);
  // 文件分屏:✕⤢ 放进文件工具栏行尾。悬浮在右上角会盖住窄窗格里的工具按钮。
  // 桌面窗格同理:工具条进 .rdp-bar,不叠在远端画面上。
  const host = el.classList?.contains?.('file-pane') ? el.querySelector('.file-toolbar') || el
    : el.classList?.contains?.('rdp-pane') ? el.querySelector('.rdp-bar') || el
      : el.classList?.contains?.('vnc-pane') ? el.querySelector('.vnc-bar') || el
        : el;
  host.appendChild(bar);
  appendRecordBadge(el);
}

/// 录制中的角落图标:常驻 DOM(默认 display:none),只为与内描边呼吸共用同一条
/// 时间轴 —— 录到一半才创建节点会让两者的相位错开(见 style.css 的 rec-breath)。
function appendRecordBadge(el) {
  if (el.querySelector('.pane-rec-badge')) return;
  const badge = document.createElement('span');
  badge.className = 'pane-rec-badge';
  badge.setAttribute('aria-hidden', 'true');
  badge.title = '正在启动会话录制';
  badge.innerHTML = icon('circleDot');
  el.appendChild(badge);
}

/// 工具条的形态随窗格变化:data-kind = term / file / empty,data-conn =
/// connected / connecting / down;data-solo="1" 表示这个标签只有一个窗格 ——
/// 此时两个框架按钮都不成立(关闭=关标签,放大=无意义),整条工具条不画。
export function syncPaneButtons(tab = activeTab()) {
  if (!tab) return;
  const solo = leafCount(tab.layout) <= 1;
  for (const pane of tab.panes.values()) {
    const bar = pane.el.querySelector('.pane-toolbar');
    if (!bar) continue;
    const session = pane.sessionId ? state.sessions.get(pane.sessionId) : null;
    bar.dataset.kind = pane.kind === 'file' ? 'file' : isDesktopKind(pane.kind) ? pane.kind : session ? 'term' : 'empty';
    bar.dataset.conn = session ? (['connected', 'connecting'].includes(session.status) ? session.status : 'down') : '';
    bar.dataset.solo = solo ? '1' : '0';
    // 录制中的窗格:内描边呼吸 + 右下角图标(只是状态,入口在状态栏)
    pane.el.classList.toggle('pane-rec', !!(session && session.logActive));
    const enlarged = tab.zoomPaneId === pane.id;
    const zoom = bar.querySelector('.pane-zoom-btn');
    if (zoom) {
      zoom.setAttribute('aria-pressed', String(enlarged));
      zoom.innerHTML = icon(enlarged ? 'zoomOff' : 'zoom');
    }
    let chip = bar.querySelector('.zoom-chip');
    if (enlarged && !chip) {
      chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'zoom-chip';
      chip.title = `还原窗格(${accelOf('pane.zoom')})`;
      chip.textContent = '已放大 · 还原';
      chip.addEventListener('mousedown', (e) => e.stopPropagation());
      chip.addEventListener('click', (e) => { e.stopPropagation(); togglePaneZoom(pane.id, tab.id); });
      bar.appendChild(chip); // CSS order 把它排到最左
    } else if (!enlarged && chip) chip.remove();
    refreshCommandStates(bar);
  }
}

/// 会话状态、广播、模态变化都会改变工具条:跟随 nebula:state-change 同步
/// 所有已挂载窗格(平铺模式下不止活动标签)。
export function bindPaneToolbars() {
  const sync = () => { for (const tab of state.tabs.values()) syncPaneButtons(tab); };
  document.addEventListener('nebula:state-change', sync);
  document.addEventListener('nebula:modal-scope', sync);
}

export function makePaneEl(paneId, tabId = state.activeTabId, kind = 'term', paneObj = null) {
  const el = document.createElement('div');
  // 文件分屏 / RDP / VNC 桌面复用 .term-pane 的焦点/激活/布局契约,各自再加一层类名
  // 承载内容与最小尺寸
  el.className = kind === 'file' ? 'term-pane file-pane' : kind === 'rdp' ? 'term-pane rdp-pane' : kind === 'vnc' ? 'term-pane vnc-pane' : 'term-pane';
  el.dataset.pane = paneId;
  el.dataset.tab = tabId;
  const activate = (event) => {
    // Buttons are owner-scoped operations, not a request to steal focus.
    if (event.target.closest?.('.pane-toolbar')) return;
    activatePane(tabId, paneId, false);
  };
  el.addEventListener('mousedown', activate);
  el.addEventListener('focusin', activate);
  // 文件分屏的内部 DOM 需要 pane.el 才能渲染:先把元素回填到窗格对象,
  // 否则 buildFilePane 读到 window.pane.el 为空直接返回,分屏永远空白。
  if (kind === 'file' && paneObj) { paneObj.el = el; buildFilePane(paneObj); }
  if (kind === 'rdp' && paneObj) { paneObj.el = el; buildRdpPane(paneObj); }
  if (kind === 'vnc' && paneObj) { paneObj.el = el; buildVncPane(paneObj); }
  appendPaneButtons(el, paneId, tabId);
  return el;
}

// 布局树里的窗格(叶子)数量
export function leafCount(node) {
  if (!node) return 0;
  if (isLeaf(node)) return 1;
  return leafCount(node.a) + leafCount(node.b);
}

// 窗格放大/还原(竖向空间不足时的快速聚焦)
export function togglePaneZoom(paneId, tabId) {
  const tab = paneOwner(paneId, tabId);
  if (!tab) return;
  if (tab.zoomPaneId === paneId) tab.zoomPaneId = null;
  else {
    const pane = tab.panes.get(paneId);
    if (!pane?.sessionId && pane?.kind !== 'file' && !isDesktopKind(pane?.kind)) return toast('空窗格无需放大', 'error');
    if (leafCount(tab.layout) <= 1) return toast('当前只有一个窗格,无需放大', 'error');
    tab.zoomPaneId = paneId;
    // Remember a visible local target without changing the active workspace tile.
    // File panes carry no session: keep the tab's main (possibly headless) session.
    if (pane.sessionId) {
      tab.sessionId = pane.sessionId;
      tab.activePaneId = null;
    } else if (pane.kind === 'file') {
      tab.activePaneId = paneId;
    }
  }
  if (tab.id === state.activeTabId || state.workspace?.mode === 'tiled') renderLayout();
  if (tab.id === state.activeTabId && tab.zoomPaneId) {
    const zoomed = tab.panes.get(tab.zoomPaneId);
    if (zoomed?.sessionId) activateSession(zoomed.sessionId, { focus: false });
    else if (zoomed?.kind === 'file') activateFilePane(tab.id, zoomed.id);
  }
}

export function rebalanceRatios(node) {
  if (!node || isLeaf(node)) return node;
  node.ratio = 0.5; // 关闭窗格后重新均分,避免残留比例导致某侧过窄
  node.a = rebalanceRatios(node.a);
  node.b = rebalanceRatios(node.b);
  return node;
}

// 监控已固定显示在状态栏(不再是终端区上方的独立条),既不占终端高度也无需自动隐藏。
// 保留空实现:调用点较多,删掉反而让"为什么这里不管监控"更难理解。
export function updateMonitorAutoHide() { /* no-op:见上 */ }

export function leaf(paneId) { return { type: 'leaf', paneId }; }
export function isLeaf(n) { return !!n && n.type === 'leaf'; }

export function findLeafPath(node, paneId, path = []) {
  if (!node) return null;
  if (isLeaf(node)) return node.paneId === paneId ? path : null;
  const l = findLeafPath(node.a, paneId, [...path, 'a']);
  if (l) return l;
  return findLeafPath(node.b, paneId, [...path, 'b']);
}

export function nodeAt(node, path) {
  let cur = node;
  for (const k of path) cur = cur[k];
  return cur;
}

export function replaceAt(path, fn) {
  if (!path.length) { state.layout = fn(state.layout); return; }
  const parentPath = path.slice(0, -1);
  const key = path[path.length - 1];
  const parent = nodeAt(state.layout, parentPath);
  parent[key] = fn(parent[key]);
}

// 空窗格判定必须看窗格对象上的 sessionId —— 布局叶节点不持有该字段
// (此前读 node.sessionId 恒为 undefined,导致"永远存在空窗格",
//  新会话复用首个窗格并把已有会话的终端 DOM 清掉)。
export function firstEmptyLeaf(node, tab = activeTab()) {
  if (!node || !tab) return null;
  if (isLeaf(node)) {
    const pane = tab.panes.get(node.paneId);
    // 文件分屏 / 桌面窗格不是"空窗格":新会话绝不复用它们的格子
    return pane && !pane.sessionId && pane.kind !== 'file' && !isDesktopKind(pane.kind) ? node.paneId : null;
  }
  return firstEmptyLeaf(node.a, tab) || firstEmptyLeaf(node.b, tab);
}

let workspaceLayoutFrame = null;
let lastWorkspaceSignature = null;

export function toggleTabTiling() {
  if (!state.tabs.size || (state.workspace?.mode !== 'tiled' && state.tabs.size < 2)) return false;
  state.workspace ||= { mode: 'single', layout: null, fits: true };
  state.workspace.mode = state.workspace.mode === 'tiled' ? 'single' : 'tiled';
  state.workspace.layout = null;
  lastWorkspaceSignature = null;
  renderLayout();
  syncTabChrome();
  return state.workspace.mode === 'tiled';
}

// ResizeObserver/window/panel changes can all converge here. Geometry is the
// only invalidation input: focusing a tile cannot cause a mount/observer loop.
export function scheduleWorkspaceLayout() {
  if (workspaceLayoutFrame !== null) return;
  // rAF + 定时器兜底:窗口被遮挡时 WKWebView 完全停摆 rAF,布局调度会
  // 永远挂起(表现:改了面板尺寸但 fits/溢出提示永不更新)。兜底帧让
  // 布局收敛不依赖前台状态;前台时 rAF 仍先到,行为不变。
  let fired = false;
  const run = () => {
    if (fired) return;
    fired = true;
    workspaceLayoutFrame = null;
    if (state.workspace?.mode === 'tiled') {
      const { width, height } = workspaceDimensions();
      const signature = workspaceSignature(state.tabs, width, height);
      if (signature !== lastWorkspaceSignature) renderLayout();
    }
    fitAllVisible();
    scheduleResizeSync();
  };
  workspaceLayoutFrame = requestAnimationFrame(run);
  setTimeout(run, 120);
}

/// #term-stack 与 #layout-root 共用一个 ResizeObserver:回调只触发上面的合帧
/// 调度(布局 + fit + 防抖 ssh:resize),不再在回调里同步再 fit 一次。
/// entry.js 的侧栏/AI 面板拖拽也走 scheduleWorkspaceLayout(),同一帧内多次
/// 指针事件与观察器回调合并成一次 fit、一次防抖 resize 同步。
export function bindWorkspaceResizeObserver(onResize = null) {
  if (typeof ResizeObserver !== 'function') return null;
  const observer = new ResizeObserver(() => {
    scheduleWorkspaceLayout();
    onResize?.();
  });
  const stack = $('#term-stack');
  const root = $('#layout-root');
  if (stack) observer.observe(stack);
  if (root) observer.observe(root);
  return observer;
}

function workspaceDimensions() {
  // Use the stable full parent box, not the root reduced by its overflow hint.
  const stack = $('#term-stack') || $('#layout-root');
  return { width: stack?.offsetWidth || stack?.clientWidth || 320, height: stack?.offsetHeight || stack?.clientHeight || 180 };
}

export function renderTabLayout(tab, root) {
  replaceLayoutContent(root, () => {
    if (tab.zoomPaneId && leafCount(tab.layout) <= 1) tab.zoomPaneId = null;
    if (tab.zoomPaneId && tab.panes.has(tab.zoomPaneId)) {
      const pane = tab.panes.get(tab.zoomPaneId);
      pane.el.style.flex = '1 1 0';
      root.appendChild(pane.el);
    } else if (tab.layout) {
      root.appendChild(renderSplitTree(tab.layout, {
        document,
        leaf: (node) => tab.panes.get(node.paneId)?.el || document.createElement('div'),
        minimum: (node) => paneMinSize(tab.panes.get(node.paneId)),
        divider: attachDivider,
      }));
    }
    renderPickers(tab);
    for (const pane of tab.panes.values()) {
      if (!pane.el.querySelector('.pane-toolbar')) appendPaneButtons(pane.el, pane.id, tab.id);
    }
    syncPaneButtons(tab);
  });
}

export function renderLayout() {
  const root = $('#layout-root');
  if (!root) return;
  // 布局一换窗格几何全变:已画的灰字先收掉,等下一次输入按新位置重画
  hideAllGhosts();
  const returnFocus = document.activeElement;
  const focusPane = returnFocus?.closest?.('.term-pane');
  state.workspace ||= { mode: 'single', layout: null, fits: true };
  const tiled = state.workspace.mode === 'tiled' && state.tabs.size > 0;
  root.classList.toggle('workspace-tiled', tiled);
  replaceLayoutContent(root, () => {
    if (tiled) {
      const { width, height } = workspaceDimensions();
      let plan = planWorkspace(state.tabs, width, height);
      const overflow = !plan.fits;
      root.style.top = overflow ? '28px' : '';
      if (overflow) plan = planWorkspace(state.tabs, width, Math.max(1, height - 28));
      state.workspace.layout = plan.layout;
      state.workspace.fits = !overflow && plan.fits;
      lastWorkspaceSignature = workspaceSignature(state.tabs, width, height);
      const tree = renderWorkspaceTree(plan.layout, state.tabs, {
        document, activate: activateTab, close: closeTab, reorder: reorderTabs,
      });
      if (tree) root.appendChild(tree);
      for (const tab of state.tabs.values()) {
        const minimum = tabMinimum(tab);
        tab.workspaceTile.style.minWidth = `${minimum.width}px`;
        tab.workspaceTile.style.minHeight = `${minimum.height}px`;
        renderTabLayout(tab, tab.workspaceContent);
      }
    } else {
      root.style.top = '';
      state.workspace.layout = null;
      state.workspace.fits = true;
      lastWorkspaceSignature = null;
      // Single mode must detach inactive tiles, not leave live terminals hidden
      // inside an off-root but previously mounted workspace tree.
      for (const tab of state.tabs.values()) tab.workspaceContent?.replaceChildren();
      const tab = activeTab();
      if (tab) renderTabLayout(tab, root);
    }
  });
  root.classList.toggle('workspace-overflow', tiled && !state.workspace.fits);
  const hint = $('#workspace-layout-hint');
  if (hint) {
    hint.classList.toggle('hidden', !tiled || state.workspace.fits);
    hint.textContent = tiled && !state.workspace.fits ? '空间不足,可滚动查看所有标签;内部布局保持不变。' : '';
  }
  syncWorkspaceChrome(state.tabs, state.activeTabId);
  updateWelcome();
  notifyTerminalStateChange();
  // 可见性在此调用中变化(切标签 reparent/平铺重排):GL 上下文按需挂/卸。
  syncWebglForVisibility();
  // Reparenting can clear the browser's DOM focus. Preserve only the input that
  // was actually focused before this synchronous mount, never an inferred or
  // remembered terminal (and never a removed/hidden/background owner).
  const activePaneId = state.sessions.get(state.activeId)?.paneId || state.activePaneId;
  if (returnFocus?.isConnected && document.activeElement !== returnFocus && focusPane?.dataset.tab === state.activeTabId
    && focusPane.dataset.pane === activePaneId && !hasOpenModal()) {
    returnFocus.focus({ preventScroll: true });
  }
  // Deferred geometry never calls focus(): an intervening modal, background
  // connection or newly selected tile must keep the user's current focus.
  setTimeout(() => {
    for (const s of visibleSessions()) {
      try { s.term.refresh(0, s.term.rows - 1); } catch { /* ignore */ }
    }
    fitAllVisible();
    scheduleResizeSync();
  }, 30);
}

export function visibleSessions() {
  const tiled = state.workspace?.mode === 'tiled';
  return [...state.sessions.values()].filter((s) => {
    const tab = state.tabs.get(s.tabId);
    if (!tab || !s.pane?.isConnected || (!tiled && tab.id !== state.activeTabId)) return false;
    if (tab.zoomPaneId && tab.zoomPaneId !== s.paneId) return false;
    if (!findLeafPath(tab.layout, s.paneId)) return false;
    const rect = s.pane.getBoundingClientRect?.();
    return !rect || (rect.width > 0 && rect.height > 0);
  });
}

export function attachDivider(div, node, aEl, bEl, wrap) {
  div.addEventListener('mousedown', (e) => {
    e.preventDefault();
    let raf = 0;
    const move = (ev) => {
      const rect = wrap.getBoundingClientRect();
      const vertical = node.type === 'v';
      const span = Math.max(1, (vertical ? rect.height : rect.width) - DIVIDER_SIZE);
      const amin = layoutMinSize(node.a), bmin = layoutMinSize(node.b);
      const low = (vertical ? amin.height : amin.width) / span;
      const high = 1 - (vertical ? bmin.height : bmin.width) / span;
      if (low > high) return; // Window shrank below capacity: do not worsen overflow.
      const position = vertical ? ev.clientY - rect.top : ev.clientX - rect.left;
      const ratio = Math.min(high, Math.max(low, (position - DIVIDER_SIZE / 2) / span));
      node.ratio = ratio;
      aEl.style.flex = `0 0 calc(${ratio * 100}% - ${ratio * DIVIDER_SIZE}px)`;
      bEl.style.flex = `0 0 calc(${(1 - ratio) * 100}% - ${(1 - ratio) * DIVIDER_SIZE}px)`;
      if (!raf) raf = requestAnimationFrame(() => { raf = 0; fitAllVisible(); }); // rAF 节流
    };
    const up = () => {
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
      scheduleResizeSync(); // 拖拽结束后统一同步 PTY
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  });
}

// 空窗格渲染主机选择器(分屏新建时)
// 关闭入口只有窗格工具条的 ✕:此前选择器自带一个绝对定位的 ✕,与浮在
// 右上角的工具条 ✕⤢ 叠在同一位置,两个按钮互相压字。空窗格现在让
// 工具条常显(见 style.css [data-kind="empty"]),选择器本身不再画任何控件。
//
// 主机多到上百台时,平铺卡片既找不到也没法快速筛选,故这里按三层收敛:
// 搜索(模糊匹配名称/地址/分组/区域)→ 按分组折叠展示 + 限高滚动 →
// 键盘 ↑↓ 高亮、Enter 连接。快速连接固定在面板底部,不随列表滚动。
const PICKER_RESULT_LIMIT = 100;

/// 检索用的条目形态:名称参与排序主键,地址/分组/区域进关键词,
/// 这样输 `10.0.`、`上海`、`root@10.0.1.22` 都能命中同一台。
export function hostSearchEntry(h) {
  const group = groupOf(h);
  return {
    host: h,
    name: h.name,
    category: group,
    keywords: [h.host, `${h.username}@${h.host}`, `${h.username}@${h.host}:${h.port}`, group, h.cloud?.region || ''].filter(Boolean),
  };
}

/// 空查询保持原始顺序(交给分组展示);有查询时走命令面板同一套模糊排序,
/// 结果按相关度平铺 —— 此时"排第一的那台"比"它属于哪个分组"更重要。
export function rankPickerHosts(query, hosts) {
  const q = String(query || '').trim();
  if (!q) return { hosts, filtered: false };
  return { hosts: rankItems(q, hosts.map(hostSearchEntry)).map((entry) => entry.host), filtered: true };
}

export function renderPickers(tab = activeTab()) {
  if (!tab) return;
  const tabId = tab.id;
  for (const [paneId, pane] of tab.panes) {
    if (pane.sessionId || pane.kind === 'file' || isDesktopKind(pane.kind) || pane.pickerRendered) continue;
    pane.pickerRendered = true;
    const picker = document.createElement('div');
    picker.className = 'pane-picker';
    // 选择器只是"待连接"的临时外观:真正接上的唯一证据是窗格拿到了会话。
    // 快速连接/连接已保存主机都可能以取消或失败收场,那时窗格必须回到选择器,
    // 否则留下一片空白的死格子(此前只有回车取消路径会这样)。
    const closePicker = () => { pane.pickerRendered = false; picker.remove(); };
    const restorePicker = () => {
      if (pane.pickerRendered || pane.sessionId || !pane.el.isConnected) return;
      renderPickers(tab);
    };
    const sheet = document.createElement('div');
    sheet.className = 'pp-sheet';

    const head = document.createElement('div');
    head.className = 'pp-head';
    const headIcon = document.createElement('span');
    headIcon.className = 'pp-head-ic';
    headIcon.innerHTML = icon('terminal', { size: 14 });
    const headText = document.createElement('div');
    headText.className = 'pp-head-text';
    const title = document.createElement('div');
    title.className = 'pp-title';
    title.textContent = '连接到主机';
    const sub = document.createElement('div');
    sub.className = 'pp-sub';
    sub.textContent = state.hosts.length
      ? '搜索已保存的主机，或直接输入地址建立临时连接'
      : '还没有保存的主机，先新建一个，或在下方直接输入地址';
    headText.appendChild(title);
    headText.appendChild(sub);
    head.appendChild(headIcon);
    head.appendChild(headText);
    sheet.appendChild(head);

    if (!state.hosts.length) {
      // 空态给一条直达入口:否则用户得先跑去左侧新建,再回到这个空窗格
      const add = document.createElement('button');
      add.type = 'button';
      add.className = 'pp-add';
      add.dataset.command = 'host.new';
      add.innerHTML = icon('plus', { size: 14 }) + '<span>新建主机连接</span>';
      bindCommandButton(add);
      sheet.appendChild(add);
    }

    let searchInput = null;
    if (state.hosts.length) {
      const searchRow = document.createElement('div');
      searchRow.className = 'pp-search';
      searchRow.insertAdjacentHTML('beforeend', `<span class="pp-search-ic">${icon('search', { size: 14 })}</span>`);
      searchInput = document.createElement('input');
      searchInput.type = 'text';
      searchInput.className = 'inp pp-search-input';
      searchInput.placeholder = '搜索主机名称 / IP / 分组…';
      searchInput.spellcheck = false;
      searchInput.setAttribute('aria-label', '搜索主机');
      searchRow.appendChild(searchInput);
      sheet.appendChild(searchRow);
    }

    const secRow = document.createElement('div');
    secRow.className = 'pp-sec-row';
    const secLabel = document.createElement('span');
    secLabel.className = 'pp-sec';
    secLabel.textContent = '已保存的主机';
    const secCount = document.createElement('span');
    secCount.className = 'pp-count';
    secRow.appendChild(secLabel);
    secRow.appendChild(secCount);

    const list = document.createElement('div');
    list.className = 'pp-list';
    list.setAttribute('role', 'listbox');
    list.setAttribute('aria-label', '已保存的主机');
    if (state.hosts.length) {
      sheet.appendChild(secRow);
      sheet.appendChild(list);
    }

    let rows = [];        // 当前可键盘选择的条目(按显示顺序)
    let highlighted = -1;
    const chooseHost = async (h) => {
      closePicker();
      activatePane(tab.id, paneId, false);
      if (!(await connectHost(h.id, paneId, { force: true, tabId: tab.id }))) restorePicker();
    };
    const chooseQuick = async (parsed) => {
      closePicker();
      activatePane(tab.id, paneId, false);
      if (!(await quickConnect(parsed, paneId, tab.id))) restorePicker();
    };

    const paintHighlight = () => {
      rows.forEach((row, i) => row.classList.toggle('active', i === highlighted));
      const row = rows[highlighted];
      if (row) row.scrollIntoView?.({ block: 'nearest' });
    };

    const hostRow = (h) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'pp-item';
      item.setAttribute('role', 'option');
      item.title = `${h.name} · ${hostAddressLabel(h)}`;
      const main = document.createElement('span');
      main.className = 'pp-main';
      const name = document.createElement('span');
      name.className = 'pp-name';
      const nameText = document.createElement('span');
      nameText.className = 'pp-name-text';
      nameText.textContent = h.name;
      name.appendChild(nameText);
      if (!h.hasPassword && !h.hasKey) {
        const chip = document.createElement('span');
        chip.className = 'pp-chip';
        chip.textContent = '待补全凭据';
        name.appendChild(chip);
      }
      const addr = document.createElement('span');
      addr.className = 'pp-addr';
      addr.textContent = `${hostAddressLabel(h)}` + (h.cloud?.region ? ` · ${h.cloud.region}` : '');
      main.appendChild(name);
      main.appendChild(addr);
      const go = document.createElement('span');
      go.className = 'pp-go';
      go.innerHTML = icon('arrowRight', { size: 14 });
      item.appendChild(main);
      item.appendChild(go);
      item.addEventListener('click', () => chooseHost(h));
      return item;
    };

    // 一次重绘:空查询按分组展示(与左侧栏同一套分组名),有查询按相关度平铺。
    const paint = (query) => {
      list.replaceChildren();
      rows = [];
      highlighted = -1;
      const q = String(query || '').trim();
      const { hosts: matched, filtered } = rankPickerHosts(q, state.hosts);
      secCount.textContent = filtered ? `${matched.length} / ${state.hosts.length} 台` : `共 ${state.hosts.length} 台`;
      if (matched.length > PICKER_RESULT_LIMIT) {
        secCount.textContent += ` · 仅显示前 ${PICKER_RESULT_LIMIT} 台`;
      }

      // 快速连接行放在已保存主机之后:输入完整地址时用户多半想连那台机器,
      // 但如果它恰好也叫这个名字,已保存主机应当先被选中(存储的连接优先)。
      const quick = /[.:@]/.test(q) ? parseQuickTarget(q) : null;

      if (!matched.length && !quick) {
        const empty = document.createElement('div');
        empty.className = 'pp-empty';
        empty.textContent = `没有匹配「${q}」的主机`;
        list.appendChild(empty);
        return;
      }

      const visible = matched.slice(0, PICKER_RESULT_LIMIT);
      if (filtered) {
        for (const h of visible) {
          const row = hostRow(h);
          list.appendChild(row);
          rows.push(row);
        }
      } else {
        // 无查询:按分组折叠,顺序沿用主机列表(云厂商 → 自定义分组 → 我的主机)
        const groups = new Map();
        for (const h of visible) {
          const g = groupOf(h);
          if (!groups.has(g)) groups.set(g, []);
          groups.get(g).push(h);
        }
        for (const [group, members] of groups) {
          const groupEl = document.createElement('div');
          groupEl.className = 'pp-group';
          groupEl.setAttribute('role', 'group');
          groupEl.setAttribute('aria-label', group);
          const groupTitle = document.createElement('div');
          groupTitle.className = 'pp-group-title';
          groupTitle.textContent = `${group} · ${members.length}`;
          groupEl.appendChild(groupTitle);
          for (const h of members) {
            const row = hostRow(h);
            groupEl.appendChild(row);
            rows.push(row);
          }
          list.appendChild(groupEl);
        }
      }

      // 地址形态的检索词额外给一条临时连接:它不保存,所以永远排在已保存主机之后
      if (quick) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'pp-item pp-quick-target';
        row.setAttribute('role', 'option');
        const main = document.createElement('span');
        main.className = 'pp-main';
        const name = document.createElement('span');
        name.className = 'pp-name';
        name.textContent = '快速连接';
        const addr = document.createElement('span');
        addr.className = 'pp-addr';
        addr.textContent = `${quick.username}@${quick.host}:${quick.port}（不保存到主机列表）`;
        main.appendChild(name);
        main.appendChild(addr);
        const go = document.createElement('span');
        go.className = 'pp-go';
        go.innerHTML = icon('arrowRight', { size: 14 });
        row.appendChild(main);
        row.appendChild(go);
        row.addEventListener('click', () => chooseQuick(quick));
        list.appendChild(row);
        rows.push(row);
      }
    };

    paint('');

    if (searchInput) {
      const onKey = (e) => {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          if (!rows.length) return;
          e.preventDefault();
          const step = e.key === 'ArrowDown' ? 1 : -1;
          highlighted = highlighted < 0
            ? (step > 0 ? 0 : rows.length - 1)
            : (highlighted + step + rows.length) % rows.length;
          paintHighlight();
          return;
        }
        if (e.key === 'Enter' && !e.isComposing) {
          e.preventDefault();
          // 回车连第一项(或高亮项):筛选后不必再去找鼠标
          const row = rows[highlighted] || rows[0];
          if (row) row.click();
          else if (searchInput.value.trim()) toast('没有匹配的主机', 'error');
          return;
        }
        if (e.key === 'Escape') {
          // 第一次 Esc 清掉检索词,第二次交回焦点(让快捷键重新生效)
          if (searchInput.value) { searchInput.value = ''; paint(''); }
          else searchInput.blur();
        }
      };
      searchInput.addEventListener('keydown', onKey);
      searchInput.addEventListener('input', () => paint(searchInput.value));
      // 打开即可直接打字筛选 —— 用户刚点的是「新建标签」按钮,焦点本来就停在一个
      // 按钮上,没必要再让他点一下搜索框。只避让真正的输入目标(终端/其它输入框),
      // 否则会把用户正在打字的焦点抢走。
      // 注意:renderPickers 在 replaceLayoutContent 的构建回调里执行,此刻选择器
      // 还没进文档树,focus() 对游离节点无效 —— 必须等样式重算后(下一帧)再聚焦。
      const active = document.activeElement;
      const busy = active && active !== document.body && active !== document.querySelector('#btn-newtab')
        && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT' || active.isContentEditable);
      if (tab.id === state.activeTabId && !busy) {
        requestAnimationFrame(() => {
          if (!picker.isConnected || pane.pickerRendered === false) return;
          // 期间用户已经点到别处(另一个输入框)就让给他
          const now = document.activeElement;
          if (now && now !== document.body && now !== searchInput
            && (now.tagName === 'INPUT' || now.tagName === 'TEXTAREA' || now.tagName === 'SELECT' || now.isContentEditable)) return;
          searchInput.focus();
        });
      }
    }

    const quick = document.createElement('div');
    quick.className = 'pp-quick';
    const label = document.createElement('div');
    label.className = 'pp-sec';
    label.textContent = '快速连接';
    const inp = document.createElement('input');
    inp.className = 'inp';
    inp.placeholder = 'user@host:port 快速连接…';
    inp.spellcheck = false;
    inp.setAttribute('aria-label', '快速连接地址');
    inp.addEventListener('keydown', async (e) => {
      if (e.key !== 'Enter') return;
      const parsed = parseQuickTarget(inp.value);
      if (!parsed) return toast('格式:user@host:port', 'error');
      await chooseQuick(parsed);
    });
    quick.appendChild(label);
    quick.appendChild(inp);
    sheet.appendChild(quick);

    picker.appendChild(sheet);
    pane.el.appendChild(picker);
  }
}

/// 主机列表变化后重建所有空窗格的选择器:从选择器里的「新建主机连接」进去
/// 保存一台主机后,面板必须立刻出现这台主机,而不是停在旧列表上。
/// 重建会丢掉快速连接框里的半截输入,故内容没变时不做无谓重建。
let lastPickerSignature = null;
function pickerSignature() {
  return state.hosts.map((h) => [h.id, h.name, h.username, h.host, h.port, h.cloud?.region || '', h.hasPassword ? 1 : 0, h.hasKey ? 1 : 0].join('\u0001')).join('\u0002');
}

export function refreshPickers() {
  const signature = pickerSignature();
  if (signature === lastPickerSignature) return;
  lastPickerSignature = signature;
  for (const tab of state.tabs.values()) {
    for (const pane of tab.panes.values()) {
      if (pane.sessionId || pane.kind === 'file' || isDesktopKind(pane.kind) || !pane.pickerRendered) continue;
      pane.pickerRendered = false;
      pane.el.querySelector('.pane-picker')?.remove();
    }
    renderPickers(tab);
  }
}

// 可见区域能容纳的最大窗格数:按"每个窗格至少 320×180(再小终端已不可用)"
// 折算 #layout-root 的可视面积。分屏不设硬编码上限,窗口越大可分越多;
// 超出容量继续分屏会因 .term-pane 的 min-width/min-height 溢出可视区,
// 出现横向滚动与错位(此前连开十几个空窗格即此症状)。
export function layoutDimensions(tab = activeTab()) {
  // Inner split capacity is constrained by this tile's actual content box.
  if (state.workspace?.mode === 'tiled' && tab?.workspaceContent?.isConnected) {
    const content = tab.workspaceContent;
    return { width: content.clientWidth || content.offsetWidth || 320, height: content.clientHeight || content.offsetHeight || 180 };
  }
  // Single root has no border/padding: use its full box before stale scrollbar
  // gutters (the shared WebKit overflow reset can remove those on replacement).
  const stack = $('#layout-root');
  return { width: stack?.offsetWidth || stack?.clientWidth || 320, height: stack?.offsetHeight || stack?.clientHeight || 180 };
}

export function maxPaneCapacity() {
  const { width, height } = layoutDimensions();
  return paneCapacity(width, height);
}

// Splitting clones the connected source descriptor (saved or temporary), never a picker.
export function splitActive(dir) {
  const tab = activeTab();
  const source = state.sessions.get(state.activeId);
  if (!tab || !source || source.tabId !== tab.id || source.status !== 'connected') {
    return toast('请先连接当前窗格再分屏', 'error');
  }
  const cap = maxPaneCapacity();
  if (tab.panes.size + 1 > cap) return toast(`当前窗口最多容纳 ${cap} 个分屏窗格`, 'error');
  const session = createSession({ ...source.host }, null, tab.id, dir);
  session.connection = { ...source.connection, host: source.connection?.host ? { ...source.connection.host } : undefined };
  return runSessionConnection(session);
}

/// 纯文件分屏标签「打开终端」:为当前标签主机重新开一个终端窗格。
/// 复用标签里保活的后台 SSH 会话的主机/连接描述;新终端连上后关掉旧 headless
/// 会话,避免同一主机留下两条 SSH 连接。连接失败则保留旧会话继续供文件分屏使用。
export async function openTerminalPane(tabId) {
  const tab = tabId ? state.tabs.get(tabId) : activeTab();
  if (!tab) return null;
  const existing = [...tab.panes.values()].find((p) => p.kind !== 'file' && !isDesktopKind(p.kind));
  if (existing) {
    if (existing.sessionId) activateSession(existing.sessionId, { focus: true });
    else activatePane(tab.id, existing.id, true);
    return state.sessions.get(existing.sessionId) || null;
  }
  const keep = state.sessions.get(tab.sessionId)
    || [...state.sessions.values()].find((s) => s.tabId === tab.id && s.status === 'connected')
    || [...state.sessions.values()].find((s) => s.tabId === tab.id);
  if (!keep) return toast('当前标签没有可复用的主机连接', 'error');
  const cap = maxPaneCapacity();
  if (tab.panes.size + 1 > cap) return toast(`当前窗口最多容纳 ${cap} 个分屏窗格`, 'error');
  const session = createSession({ ...keep.host }, null, tab.id, keep.lastFileDir || keep.remoteCwd || undefined);
  if (!session) return null;
  if (keep.connection) session.connection = { ...keep.connection, host: keep.connection.host ? { ...keep.connection.host } : undefined };
  const connected = await runSessionConnection(session);
  if (connected && keep !== session && keep.headless && state.sessions.get(keep.sessionId) === keep) {
    closeSessionNow(keep.sessionId);
  }
  return session;
}

/// 新增文件分屏:文件管理是标签内的分屏之一,与「新增分屏」(终端)完全对称。
/// 前置(标签内有已连接会话)、容量、布局(活动分屏右侧分割 + 自动整理)同规则;
/// 不创建会话 —— 传输通道在每次操作提交时解析(见 sftp.js paneSession)。
/// 能否在该标签新增文件分屏:可以返回 '',不能返回原因。⋯ 菜单、标签右键与
/// addFilePane 共用这一个判定,入口的可用状态与执行时的拦截不会各说各的。
export function filePaneBlocker(tabId) {
  const tab = tabId ? state.tabs.get(tabId) : activeTab();
  if (!tab) return '没有打开的标签';
  if (![...state.sessions.values()].some((s) => s.tabId === tab.id && s.status === 'connected')) return '先连接当前标签的主机';
  const cap = maxPaneCapacity();
  if (tab.panes.size + 1 > cap) return `当前窗口最多容纳 ${cap} 个分屏窗格`;
  return '';
}

/// anchorPaneId:窗格工具条传入的显式落点(在该窗格右侧切出);缺省按焦点推断。
export function addFilePane(tabId, anchorPaneId) {
  const blocker = filePaneBlocker(tabId);
  if (blocker) return toast(blocker, 'error');
  const tab = tabId ? state.tabs.get(tabId) : activeTab();
  const paneId = newPaneId();
  const pane = { id: paneId, kind: 'file', ...createFilePaneState() };
  pane.el = makePaneEl(paneId, tab.id, 'file', pane);
  tab.panes.set(paneId, pane);
  syncFilePaneTerminalEntry(pane);
  if (!tab.layout) {
    tab.layout = leaf(paneId);
  } else {
    // 落点:焦点窗格 > 标签主会话窗格 > 首个窗格;在锚点右侧一刀切出
    const anchor = (anchorPaneId && tab.panes.has(anchorPaneId)) ? anchorPaneId
      : (tab.activePaneId && tab.panes.get(tab.activePaneId)) ? tab.activePaneId
      : state.sessions.get(tab.sessionId)?.paneId
      || state.sessions.get(state.activeId)?.paneId
      || firstLeafPaneId(tab.layout);
    const path = findLeafPath(tab.layout, anchor) || [];
    const split = (node) => ({ type: 'h', ratio: 0.62, a: node, b: leaf(paneId) });
    if (!path.length) tab.layout = split(tab.layout);
    else {
      const parent = nodeAt(tab.layout, path.slice(0, -1));
      const key = path.at(-1);
      parent[key] = split(parent[key]);
    }
  }
  // 与终端分屏一致:新增后重排为均衡网格(内部已 renderLayout)
  if (tab.panes.size > 1) reflowIfSplitting(undefined, tab);
  else renderLayout();
  activateFilePane(tab.id, paneId);
  initFilePane(pane).catch(() => {});
  notifyTerminalStateChange();
  return pane;
}

/// 新建一个远程桌面窗格(RDP / VNC)。与文件分屏对称:落点、容量、自动整理规则相同;
/// 区别是它自己持有一条后端远程桌面会话(不是借用标签内的 SSH 连接)。
export function addDesktopPane(kind, host, tabId, anchorPaneId) {
  const tab = tabId ? state.tabs.get(tabId) : activeTab();
  if (!tab) return toast('没有打开的标签', 'error');
  const peers = desktopPanesIn(tab).filter((p) => p.kind === kind);
  const source = host || peers[0]?.host;
  if (!source) return toast('找不到远程桌面主机', 'error');
  const cap = maxPaneCapacity();
  if (tab.panes.size + 1 > cap) return toast(`当前窗口最多容纳 ${cap} 个分屏窗格`, 'error');
  const paneId = newPaneId();
  const pane = { id: paneId, ...(kind === 'vnc' ? createVncPaneState(source) : createRdpPaneState(source)) };
  pane.onClose = () => closeActivePane(paneId, tab.id);
  pane.el = makePaneEl(paneId, tab.id, kind, pane);
  tab.panes.set(paneId, pane);
  if (!tab.layout) {
    tab.layout = leaf(paneId);
  } else {
    const anchor = (anchorPaneId && tab.panes.has(anchorPaneId)) ? anchorPaneId
      : tab.activePaneId && tab.panes.has(tab.activePaneId) ? tab.activePaneId
      : firstLeafPaneId(tab.layout);
    const path = findLeafPath(tab.layout, anchor) || [];
    const split = (node) => ({ type: 'h', ratio: 0.62, a: node, b: leaf(paneId) });
    if (!path.length) tab.layout = split(tab.layout);
    else {
      const parent = nodeAt(tab.layout, path.slice(0, -1));
      const key = path.at(-1);
      parent[key] = split(parent[key]);
    }
  }
  if (tab.panes.size > 1) reflowIfSplitting(undefined, tab);
  else renderLayout();
  activatePane(tab.id, paneId, true);
  if (kind === 'vnc') connectVncPane(pane); else connectRdpPane(pane);
  notifyTerminalStateChange();
  return pane;
}

/// RDP 分屏入口:沿用旧签名,内部走通用桌面窗格落点。
export function addRdpPane(host, tabId, anchorPaneId) {
  return addDesktopPane('rdp', host, tabId, anchorPaneId);
}

/// VNC(macOS 屏幕共享)分屏入口。
export function addVncPane(host, tabId, anchorPaneId) {
  return addDesktopPane('vnc', host, tabId, anchorPaneId);
}

/// 打开一台远程桌面主机:复用空白标签(与 SSH 默认行为一致),否则新建标签。
function openDesktopHost(kind, host, opts = {}) {
  if (!host) return null;
  const panesOf = (tab) => desktopPanesIn(tab).filter((p) => p.kind === kind);
  if (opts.reuseExisting) {
    for (const tab of state.tabs.values()) {
      const pane = panesOf(tab).find((p) => p.host?.id === host.id);
      if (pane) { activateTab(tab.id); return pane; }
    }
  }
  let tab = activeTab();
  let paneId = null;
  if (tab && tab.panes.size === 1 && !tab.sessionId) {
    const only = [...tab.panes.values()][0];
    if (only && !only.sessionId && only.kind !== 'file' && !isDesktopKind(only.kind)) {
      tab.panes.clear();
      tab.activePaneId = null;
      only.el?.remove?.();
      paneId = newPaneId();
      tab.layout = leaf(paneId);
    }
  }
  if (!paneId) {
    tab = createTab();
    paneId = newPaneId();
    tab.layout = leaf(paneId);
  }
  const pane = { id: paneId, ...(kind === 'vnc' ? createVncPaneState(host) : createRdpPaneState(host)) };
  pane.onClose = () => closeActivePane(paneId, tab.id);
  pane.el = makePaneEl(paneId, tab.id, kind, pane);
  tab.panes.set(paneId, pane);
  setActiveTabId(tab.id);
  renderLayout();
  activatePane(tab.id, paneId, true);
  updateWelcome();
  if (kind === 'vnc') connectVncPane(pane); else connectRdpPane(pane);
  notifyTerminalStateChange();
  return pane;
}

/// 打开一台 RDP 主机。
export function openRdpHost(host, opts = {}) {
  return openDesktopHost('rdp', host, opts);
}

/// 打开一台 VNC(macOS 屏幕共享)主机。
export function openVncHost(host, opts = {}) {
  return openDesktopHost('vnc', host, opts);
}

/// 该标签能否新增一个远程桌面窗格:能返回 '',不能返回原因。
/// 入口(命令 / 菜单)与执行共用同一判定,可用状态与拦截不会各说各话。
export function desktopPaneBlocker(tabId, kind = 'rdp') {
  const tab = tabId ? state.tabs.get(tabId) : activeTab();
  if (!tab) return '没有打开的标签';
  const peers = kind === 'vnc' ? vncPanesIn(tab) : rdpPanesIn(tab);
  if (!peers.length) return '该标签没有远程桌面';
  const cap = maxPaneCapacity();
  if (tab.panes.size + 1 > cap) return `当前窗口最多容纳 ${cap} 个分屏窗格`;
  return '';
}

export function rdpPaneBlocker(tabId) {
  return desktopPaneBlocker(tabId, 'rdp');
}

export function vncPaneBlocker(tabId) {
  return desktopPaneBlocker(tabId, 'vnc');
}

export function reflowIfSplitting(dir, tab = activeTab()) {
  if (!tab || !tab.layout) return false;
  const ids = paneIdsInOrder(tab);
  const { width, height } = layoutDimensions(tab);
  // 按窗格类型取最小尺寸(终端 320×180 / 文件 300×220),混排时规划器据此分配
  tab.layout = planGrid(ids, width, height, dir, { minimum: (id) => paneMinSize(tab.panes.get(id)) }).layout;
  tab.zoomPaneId = null;
  if (tab.id === state.activeTabId || state.workspace?.mode === 'tiled') renderLayout();
  return ids.length > 1;
}

export function paneIdsInOrder(tab) {
  const out = [];
  (function walk(n) {
    if (!n) return;
    if (isLeaf(n)) { if (tab.panes.has(n.paneId)) out.push(n.paneId); return; }
    walk(n.a); walk(n.b);
  })(tab.layout);
  return out;
}

export function buildGrid(paneIds, dir) {
  const { width, height } = layoutDimensions();
  return planGrid(paneIds, width, height, dir).layout;
}

export function activeLeafPaneId() {
  if (state.activePaneId) {
    const p = state.panes.get(state.activePaneId);
    // "空窗格复用"只认终端空窗格;文件分屏 / RDP 桌面有自己的内容,绝不能被新会话顶掉
    if (p && !p.sessionId && p.kind !== 'file' && !isDesktopKind(p.kind)) return state.activePaneId;
  }
  const s = state.sessions.get(state.activeId);
  if (s && s.paneId) return s.paneId;
  const first = firstLeafPaneId(state.layout);
  return first;
}

/* ---------------- 关闭窗格 / 自动整理布局 ---------------- */

/// 解析"用户此刻看着的那个窗格"(关闭操作的靶子)。
/// 不能用 activeLeafPaneId():它为了"分屏时复用空窗格"而**优先返回空窗格**,
/// 用作关闭靶子就会把旁边的空窗格关掉、留下用户正用的那个 —— 与直觉相反。
/// 定序:DOM 焦点标记 > 活动会话 > 记下的空窗格 > 首个。
export function focusedPaneId() {
  const tab = activeTab();
  if (!tab || !tab.layout) return null;
  // 1) DOM 上有 focused 标记的窗格(点过/正在输入的)
  const el = document.querySelector('.term-pane.focused');
  if (el && el.dataset.pane && tab.panes.has(el.dataset.pane)) return el.dataset.pane;
  // 2) 活动会话所在窗格
  const s = state.sessions.get(state.activeId);
  if (s && s.paneId && s.tabId === tab.id && tab.panes.has(s.paneId)) return s.paneId;
  // 3) 记下的空窗格(用户刚点过的),最后退回首个
  if (tab.activePaneId && tab.panes.has(tab.activePaneId)) return tab.activePaneId;
  return firstLeafPaneId(tab.layout);
}

/// 「关闭当前窗格」/ ⌘W 关闭的就是焦点窗格,与命令名一致(同类终端都如此)。
/// 曾经优先关空窗格(当年分屏会先生成"选择主机"的空窗格),现在分屏直接复用
/// 当前主机,空窗格自己也有 ✕,不再需要特殊照顾。
export function pickPaneToClose(tab) {
  if (tab.id === state.activeTabId) return focusedPaneId();
  return tab.activePaneId && tab.panes.has(tab.activePaneId) ? tab.activePaneId : firstLeafPaneId(tab.layout);
}

/// 关闭当前活动窗格(窗格内会话一并关闭;空窗格直接摘除)。
/// targetPaneId:窗格右上角 ✕ 传入的显式目标 —— 点哪个格子就关哪个格子;
/// 菜单/⌘W 不传,关闭焦点窗格。
export function closeActivePane(targetPaneId, tabId) {
  const tab = targetPaneId ? paneOwner(targetPaneId, tabId) : (tabId ? state.tabs.get(tabId) : activeTab());
  if (!tab || !tab.layout) return toast('当前没有可分屏的窗格', 'error');
  // An invalid explicit owner/target must never fall back to the active tab.
  if (targetPaneId && !tab.panes.has(targetPaneId)) return;
  if (leafCount(tab.layout) <= 1) return closeTab(tab.id);
  const paneId = targetPaneId || pickPaneToClose(tab);
  const pane = paneId ? tab.panes.get(paneId) : null;
  if (!pane) return toast('找不到当前窗格', 'error');
  // 有会话的窗格走 closeSession:它会断开连接、释放终端并从布局树摘除
  // (桌面窗格同样有 sessionId 但不在 state.sessions 里,必须走 disposeDesktopPane)
  if (pane.sessionId && !isDesktopKind(pane.kind)) { closeSession(pane.sessionId); return; }
  // RDP/VNC 桌面 / 文件分屏:先回收自己的资源(后端会话、观察者),再从布局树摘除
  if (isDesktopKind(pane.kind)) disposeDesktopPane(pane);
  const wasFile = pane.kind === 'file';
  // 空窗格:直接从布局树与窗格表摘除
  removePaneFromTab(tab, paneId);
  tab.panes.delete(paneId);
  if (tab.zoomPaneId === paneId) tab.zoomPaneId = null;
  // 标签最后一个文件分屏关掉后,仅用于保活文件传输的 headless SSH 会话必须真正断开,
  // 否则连接会泄漏到标签关闭才释放。
  if (wasFile && ![...tab.panes.values()].some((p) => p.kind === 'file')) {
    for (const s of [...state.sessions.values()].filter((x) => x.tabId === tab.id && x.headless)) {
      closeSessionNow(s.sessionId);
    }
  }
  const wasFocused = tab.id === state.activeTabId && tab.activePaneId === paneId;
  if (tab.activePaneId === paneId) tab.activePaneId = null;
  reflowIfSplitting(undefined, tab);
  if (wasFocused) activatePane(tab.id, firstLeafPaneId(tab.layout), false);
  updateWelcome();
}

/// 自动整理布局:把当前标签的窗格重排成"接近正方形"的等分网格。
/// 手动分屏容易越分越歪(自定义比例 + 嵌套结构),窗格数一多就出现极窄条。
/// 这里按窗格数算出行列数,重建为行列均衡的二叉布局,比例全部回到等分。
/// 网格算法与"新增分屏后自动整理"共用 buildGrid,避免两处规则漂移。
export function autoLayoutTab(tabId) {
  const tab = tabId ? state.tabs.get(tabId) : activeTab();
  if (!tab || !tab.layout) return toast('当前没有窗格', 'error');
  const paneIds = paneIdsInOrder(tab);
  if (paneIds.length <= 1) return toast('只有一个窗格,无需整理', 'error');
  const { width, height } = layoutDimensions();
  const plan = planGrid(paneIds, width, height, undefined, { minimum: (id) => paneMinSize(tab.panes.get(id)) });
  tab.layout = plan.layout;
  tab.zoomPaneId = null;
  renderLayout();
  toast(`已整理为 ${plan.rows} × ${plan.cols} 布局`, 'success');
}

export function firstLeafPaneId(node) {
  if (!node) return null;
  if (isLeaf(node)) return node.paneId;
  return firstLeafPaneId(node.a) || firstLeafPaneId(node.b);
}

/// 从指定标签的布局树里摘除一个窗格(作用于 tab 对象,不受当前活动标签影响)
export function removePaneFromTab(tab, paneId) {
  if (!tab || !tab.layout) return;
  const path = findLeafPath(tab.layout, paneId);
  if (!path) return;
  const setAt = (node, p, val) => {
    if (!p.length) return val;
    const [k, ...rest] = p;
    node[k] = setAt(node[k], rest, val);
    return node;
  };
  tab.layout = setAt(tab.layout, path, null);
  const collapse = (node) => {
    if (node === null || isLeaf(node)) return node;
    const a = collapse(node.a); const b = collapse(node.b);
    if (a === null) return b;
    if (b === null) return a;
    node.a = a; node.b = b;
    return node;
  };
  tab.layout = collapse(tab.layout);
}

export function fitAllVisible() {
  // 只 fit 当前标签内已挂载的会话:隐藏标签的窗格不在 DOM 上,
  // fit() 会得到 0 尺寸并把 PTY 尺寸推成 0。
  // SSH 尺寸同步统一交给去抖的 scheduleResizeSync():这里不再同步直发
  // ssh:resize,否则拖拽缩放时每帧都会产生一次 fit + 一次 IPC(双重风暴)。
  for (const s of visibleSessions()) {
    try {
      s.fit.fit();
    } catch { /* ignore */ }
    // 格宽/行列变了,已画的灰字要按新几何重摆(否则缩放后停在旧格坐标)
    syncGhostPosition(s);
  }
  updateMonitorAutoHide();
}

export let resizeSyncTimer = null;
// 每个会话上一次已送达的 cols/rows:尺寸不变时跳过 IPC,拖拽/连续布局收敛
// 只会在静止 150ms 后发一次;重连/新建会话(connected)清掉记录强制同步一次。
const lastResizeSent = new WeakMap();
export function scheduleResizeSync() {
  clearTimeout(resizeSyncTimer);
  resizeResizeSync();
}
export function resizeResizeSync() {
  resizeSyncTimer = setTimeout(() => {
    resizeSyncTimer = null;
    for (const s of visibleSessions()) {
      if (s.status !== 'connected') continue;
      const cols = s.term.cols;
      const rows = s.term.rows;
      const prev = lastResizeSent.get(s);
      if (prev && prev.cols === cols && prev.rows === rows) continue;
      lastResizeSent.set(s, { cols, rows });
      api('ssh:resize', { sessionId: s.sessionId, cols, rows }).catch(() => {});
    }
  }, 150);
}

/* ---------------- 选中内容悬浮「解释」按钮 ---------------- */

/// 全局唯一悬浮按钮:任一会话出现选区时,定位到选区末字符后方。
/// 挂 body(fixed 定位),不随任何窗格 transform/滚动容器裁切。
let explainBubble = null;
let explainBubbleFor = null; // 当前按钮归属的 session(切会话/清选区时隐藏)

function explainBubbleEl() {
  if (explainBubble) return explainBubble;
  explainBubble = document.createElement('button');
  explainBubble.id = 'ai-explain-bubble';
  explainBubble.type = 'button';
  explainBubble.className = 'ai-explain-bubble';
  explainBubble.textContent = '🔍';
  // tips 与原「解释选中内容」按钮一致
  explainBubble.title = '解释选中内容';
  explainBubble.setAttribute('aria-label', '解释选中内容');
  // 点击即用当前归属会话的选区发起解释;mousedown 先行,避免点击时先清掉 xterm 选区
  explainBubble.addEventListener('mousedown', (e) => e.preventDefault());
  explainBubble.addEventListener('click', (e) => {
    e.stopPropagation();
    // 先取归属会话再隐藏:hideExplainBubble 会清空 explainBubbleFor
    const s = explainBubbleFor;
    hideExplainBubble();
    const sel = s ? s.term.getSelection() : '';
    if (!sel) return toast('请先在终端中选中要解释的内容', 'error');
    (bindSelectionExplain._aiSend || ((sel) => console.warn('aiSend 未注入')))(sel, 'explain', { session: s });
  });
  document.body.appendChild(explainBubble);
  return explainBubble;
}

function hideExplainBubble() {
  if (explainBubble) explainBubble.classList.remove('show');
  explainBubbleFor = null;
}

export function bindSelectionExplain(session) {
  const compute = () => {
    const term = session.term;
    let sel = '';
    try { sel = term.getSelection(); } catch { /* ignore */ }
    if (!sel || session.paneId !== focusedPaneId() || !session.pane?.isConnected) {
      if (explainBubbleFor === session) hideExplainBubble();
      return;
    }
    // 选区末字符的视口坐标:走 xterm 内部选择服务的 selectionEnd([x, y],
    // y 为含 ybase 的绝对 buffer 行),换算到可视行列再乘 cell 尺寸
    let x = 0, y = 0, ok = false;
    try {
      const svc = term._core?._selectionService;
      const end = svc?.selectionEnd;
      if (end) {
        const [endX, endAbsY] = end;
        const buf = term.buffer.active;
        const viewY = endAbsY - buf.viewportY;
        // 只处理可视区内的选区末尾(滚出视口的选区不弹按钮)
        if (viewY >= 0 && viewY < term.rows) {
          const rowsEl = term.element.querySelector('.xterm-rows');
          const dim = rowsEl?.getBoundingClientRect();
          const cellW = dim ? (dim.width / term.cols) : 8;
          const cellH = dim ? (dim.height / term.rows) : 16;
          const paneRect = session.pane.getBoundingClientRect();
          x = paneRect.left + (endX + 1) * cellW;
          y = paneRect.top + (viewY + 1) * cellH;
          ok = true;
        }
      }
    } catch { /* 内部 API 不可用:不弹按钮 */ }
    if (!ok) { if (explainBubbleFor === session) hideExplainBubble(); return; }
    const bubble = explainBubbleEl();
    explainBubbleFor = session;
    bubble.classList.add('show');
    const bw = bubble.offsetWidth || 28, bh = bubble.offsetHeight || 28;
    bubble.style.left = Math.min(x + 6, window.innerWidth - bw - 8) + 'px';
    bubble.style.top = Math.max(8, y - bh - 4) + 'px';
  };
  try {
    session.term.onSelectionChange(compute);
  } catch { /* 老版本 xterm 无此事件:功能降级为无悬浮按钮 */ }
  // 选区随滚动/会话切换变化:滚轮与焦点切换时重算或隐藏
  session.term.onScroll?.(() => { if (explainBubbleFor === session) compute(); });
  // 用户滚动(滚轮/拖滚动条)不触发 term.onScroll;捕获阶段的 scroll 又早于 xterm 自己的
  // 处理,此刻 viewportY 还是滚动前的值。推到下一帧再算,否则按钮总落后一格,选区刚滚出
  // 视口时还留在旧位置压住文字。
  let scrollFrame = 0;
  session.pane?.addEventListener?.('scroll', () => {
    if (explainBubbleFor !== session || scrollFrame) return;
    scrollFrame = requestAnimationFrame(() => { scrollFrame = 0; if (explainBubbleFor === session) compute(); });
  }, true);
}

/// xterm 5.5 的 DOM 渲染器缺陷(上游 6.0 已修):选区整体滚出视口后,选区模型的行号
/// 被清零,它却照常按第 0 行绘制选区浮层 —— 首行留下一条从选区起始列到结束列的
/// 不透明色带,层级高于未选中的文字,把该行内容盖住。补上上游的守卫:选区与视口无
/// 交集时清空浮层。补在原型上:WebGL 上下文丢失回退时 xterm 会新建 DOM 渲染器实例。
const guardedSelectionRenderers = new WeakSet();
function guardOffscreenSelection(term) {
  try {
    const renderer = term._core?._renderService?._renderer?.value;
    if (!renderer?._selectionRenderModel || !renderer._selectionContainer) return;
    const proto = Object.getPrototypeOf(renderer);
    if (guardedSelectionRenderers.has(proto) || typeof proto.handleSelectionChanged !== 'function') return;
    const draw = proto.handleSelectionChanged;
    proto.handleSelectionChanged = function (start, end, columnSelectMode) {
      draw.call(this, start, end, columnSelectMode);
      if (!this._selectionRenderModel.hasSelection) this._selectionContainer.replaceChildren();
    };
    guardedSelectionRenderers.add(proto);
  } catch { /* 内部结构变化:保持 xterm 原行为 */ }
}

/// —— WebGL 渲染器按需挂载:只有可见会话持有 GL 上下文 ——
/// 每个 GL 上下文在 webview 的 GPU 进程里占约 10MB 物理内存,且后台标签
/// 长期驻留会随标签数线性累积。改为:会话可见(激活标签/平铺瓦片内)时挂
/// WebglAddon,不可见时 dispose 并显式 loseContext 归还显存,回退 DOM 渲染器。
/// dispose 只摘 canvas 不销毁 GL 上下文(addon 源码无 loseContext 调用),
/// 实测 GPU 进程内存不归还;必须补 loseContext 才真正释放。
function attachWebgl(session) {
  if (!session?.term || session._webgl || window.__NB_E2E__) return;
  // e2e 测试桥环境下禁用 WebGL:遮挡窗口的 WebGL 合成器暂停刷新,
  // canvas 尺寸不随 fit 更新,布局审计会得到成片的假"裁切"。
  // DOM 渲染器走主线程布局,无此问题;正常使用仍默认 WebGL。
  try {
    const webgl = new WebglAddon();
    webgl.onContextLoss(() => detachWebgl(session));
    session.term.loadAddon(webgl);
    session._webgl = webgl;
  } catch { /* WebGL 不可用:保持 DOM 渲染器 */ }
}

/// 区分「用户输入」与「终端自动应答」。xterm 的 triggerDataEvent(data, wasUserInput)
/// 带来源标志(按键/粘贴=true,能力查询的应答=false),但该标志不透传给 onData,
/// 监听者拿到的只是字符串。这里在外层包一层记录当前来源,onData 里回调读取。
///
/// 只影响命令历史采集,不影响数据发送:自动应答本来就该发往远端。
/// 内部结构变化时返回恒真的判定,退化为"不过滤"(不影响任何输入通路)。
function trackUserInputOrigin(term) {
  let autoDepth = 0;
  try {
    const svc = term._core?.coreService;
    if (typeof svc?.triggerDataEvent !== 'function') return { isUserInput: () => true };
    const orig = svc.triggerDataEvent.bind(svc);
    svc.triggerDataEvent = (data, wasUserInput) => {
      if (wasUserInput) return orig(data, wasUserInput);
      autoDepth += 1;
      try { return orig(data, wasUserInput); } finally { autoDepth -= 1; }
    };
    return { isUserInput: () => autoDepth === 0 };
  } catch {
    return { isUserInput: () => true };
  }
}

function detachWebgl(session) {
  const webgl = session?._webgl;
  if (!webgl) return;
  session._webgl = null;
  try { webgl.dispose(); } catch { /* ignore */ }
  try {
    const gl = webgl._gl || webgl._renderer?._gl;
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
  } catch { /* ignore */ }
}

/// 按当前可见性对齐全量会话的渲染器:可见挂 WebGL,不可见回 DOM。
/// renderLayout 与 activateSession 后调用,覆盖切标签/分屏/缩放/平铺切换。
function syncWebglForVisibility() {
  if (window.__NB_E2E__) return;
  const visible = visibleSessions();
  for (const s of state.sessions.values()) {
    if (visible.includes(s)) attachWebgl(s);
    else detachWebgl(s);
  }
}

export function createSession(host, paneId, tabId, dir, options = {}) {
  // Resolve explicit pane ownership before any active-tab accessor or await.
  let tab = paneId ? paneOwner(paneId, tabId) : (tabId ? state.tabs.get(tabId) : activeTab());
  if ((paneId || tabId) && !tab) return null;
  if (!tab) tab = createTab();
  if (paneId && tab.panes.get(paneId)?.sessionId) return null;
  // 文件分屏绝不能被终端会话占用(它有自己的内容与状态)
  if (paneId && tab.panes.get(paneId)?.kind === 'file') return null;
  const sessionId = crypto.randomUUID();
  const shouldActivate = options.activate !== false;
  if (shouldActivate) setActiveTabId(tab.id);

  let targetPaneId = paneId || (tab.layout && firstEmptyLeaf(tab.layout, tab));
  let addedPane = false;
  if (!targetPaneId) {
    addedPane = true;
    if (!tab.layout) {
      targetPaneId = newPaneId();
      tab.layout = leaf(targetPaneId);
      tab.panes.set(targetPaneId, { id: targetPaneId, el: makePaneEl(targetPaneId, tab.id), sessionId: null });
    } else {
      const anchor = tab.activePaneId || state.sessions.get(tab.sessionId)?.paneId || firstLeafPaneId(tab.layout);
      const path = findLeafPath(tab.layout, anchor) || [];
      targetPaneId = newPaneId();
      const split = (node) => ({ type: 'h', ratio: 0.5, a: node, b: leaf(targetPaneId) });
      if (!path.length) tab.layout = split(tab.layout);
      else {
        const parent = nodeAt(tab.layout, path.slice(0, -1));
        const key = path.at(-1);
        parent[key] = split(parent[key]);
      }
      tab.panes.set(targetPaneId, { id: targetPaneId, el: makePaneEl(targetPaneId, tab.id), sessionId: null });
    }
  }
  tab.panes.get(targetPaneId).sessionId = sessionId;
  // 标签从纯文件分屏恢复出终端窗格:收起文件工具栏的「打开终端」入口。
  syncFilePaneTerminalEntries(tab);
  // 走到这里说明"该标签原本没有空窗格"(否则会在上面复用),即刚刚新增了一格。
  // 新格是在活动格旁一刀切出来的,布局随之偏斜;与 splitActive 一致地整理成
  // 等分网格。reflow 内部已调用 renderLayout,故不再重复渲染。
  if (addedPane && tab.panes.size > 1) reflowIfSplitting(dir, tab);
  else if (tab.id === state.activeTabId || state.workspace?.mode === 'tiled') renderLayout(); // Mount before opening visible terminals.

  const pane = tab.panes.get(targetPaneId).el;
  pane.innerHTML = '';
  pane.dataset.session = sessionId;
  // 窗格四周的内边距底色跟随终端配色,不能露出外层 --bg(换预设后出现异色边)
  pane.style.background = termTheme().background;

  const ts = (state.settings && state.settings.terminal) || {};
  const term = new Terminal({
    fontSize: clampTermFontSize(ts.fontSize),
    fontFamily: termFontStack(ts.fontFamily),
    // 行距与设置页预览 .term-preview-screen 的 line-height: 1.2 显式对齐,
    // 不依赖 xterm 内部默认值变动导致预览与实机行距不一致。
    lineHeight: 1.2,
    cursorBlink: true,
    scrollback: Number(ts.scrollback) || 2000,
    theme: termTheme(),
    linkHandler: { activate: (_event, uri) => openExternalLink(uri) },
  });
  const fit = new FitAddon();
  const search = new SearchAddon();
  term.loadAddon(fit);
  term.loadAddon(search);
  term.loadAddon(new WebLinksAddon((_event, uri) => openExternalLink(uri))); // D7:链接识别,点击经主进程开系统浏览器
  // 内联图片(D11 子集):iTerm IIP(OSC 1337)的 PNG/JPEG/GIF,渲染进 .xterm-screen
  // 的独立 canvas 层。sixelSupport 关掉有两个目的:本期只承诺 IIP 三种格式;
  // 且关掉后 DA1 回复与不装本 addon 完全一致(\x1b[?1;2c),远端观感零变化 ——
  // 不会因声明 sixel(参数 4)而导致只发六图的工具把图发过来却画不出。
  const image = new ImageAddon({
    sixelSupport: false,
    iipSupport: true,
    enableSizeReports: true,
    pixelLimit: 16 * 1024 * 1024,
    // addon 默认 128MB(按解包后 RGBA 计)。分屏时每个终端各持一份限额,
    // 收到 64MB 避免多开时叠成数倍占用。
    storageLimit: 64,
    showPlaceholder: true,
  });
  term.loadAddon(image);
  const surface = document.createElement('div');
  surface.className = 'term-surface';
  pane.appendChild(surface);
  term.open(surface);
  guardOffscreenSelection(term);
  if (pane.isConnected) { try { fit.fit(); } catch { /* background terminal has no geometry yet */ } }
  // WebGL 渲染器:DOM 渲染器逐字符建 span,大批量输出(构建日志/vim/htop)时
  // 主线程掉帧,是终端输出流畅度的主要瓶颈。上下文丢失(GPU 重置/驱动切换、
  // GL 上下文数超限)时 dispose 自己,xterm 自动退回 DOM 渲染器,可用性不受影响。
  // 挂载时机统一走 syncWebglForVisibility:仅可见会话持有 GL 上下文。
  // innerHTML 清空会抹掉窗格按钮,重新挂回
  appendPaneButtons(pane, targetPaneId, tab.id);

  // 输入:只读拦截(D9) / 广播分发(E5) / 命令历史采集(F2) / AI 诊断素材采集
  // 终端自动回复(DA1、XTSMGRAPHICS 等能力查询的应答)也走 onData,它必须发给
  // 远端(否则对端等不到应答),但不是用户敲的字符,不能喂进命令行模型 ——
  // 否则白白把当前行标脏。xterm 内部 triggerDataEvent(data, wasUserInput) 带来源
  // 标志,却不透传给 onData,只能在外层记录。(私有 API;项目已有同类用法,
  // 见 _selectionService。结构变化时退化为不过滤,不影响输入发送。)
  const inputOrigin = trackUserInputOrigin(term);

  term.onData((d) => {
    const s = state.sessions.get(state.activeId);
    if (!s || s.sessionId !== sessionId) return;
    // 未连接时回车=就地重连(横幅提示的唯一交互),其余输入丢弃。自动重连只覆盖
    // 可重试的网络错误,认证失败/指纹变更仍走 reconnectSession 的原有确认路径。
    if (s.status !== 'connected') {
      if (d === '\r' && !hasOpenModal()) reconnectSession(sessionId);
      return;
    }
    if (s.readOnly || hasOpenModal()) return;
    // 自动应答只跳过历史模型,照常发往远端(协议请求必须回应)。
    if (inputOrigin.isUserInput()) consumeCommandKeys(s, d);
    const targets = state.broadcast && state.broadcast.has(sessionId)
      ? [...state.broadcast].map((id) => state.sessions.get(id)).filter((x) => x && x.status === 'connected' && !x.readOnly)
      : [s];
    for (const t of targets) {
      writeSessionInput(t.sessionId, d);
    }
  });
  term.attachCustomKeyEventHandler((ev) => {
    if (ev.type !== 'keydown') return true;
    // 应用快捷键不进 xterm:否则 Ctrl+Shift+Enter 被当回车发给 shell、
    // Ctrl+3..7 被转成控制字符。返回 false 时 xterm 不处理也不取消事件,
    // 它照常冒泡到 entry.js 的全局分发。
    if (appShortcutOf(ev)) return false;
    // 画着灰字时 Esc = 只收起提示:既不透传 \x1b(远端 Shell 里那是进 vi 模式),
    // 也不让它进行模型 —— feedLine 收到的是没回显的按键,残留转义会让整行永久标脏。
    if (ev.key === 'Escape' && session.ghostSuggestion) {
      ev.preventDefault();
      hideGhost(session);
      return false;
    }
    // 画着 Ghost Text 时 ArrowRight / Alt+ArrowRight = 采纳:这是补全的通用手感。
    // 只在真的有建议时接管,平时仍是纯光标移动;Tab 永远不劫持(远端 Shell 的补全),
    // Shift/Ctrl/⌘+方向键属于选区与程序快捷键,也不接管。
    if (ev.key === 'ArrowRight' && !ev.shiftKey && !ev.ctrlKey && !ev.metaKey
      && session.ghostSuggestion && acceptGhost(session)) {
      ev.preventDefault();
      return false;
    }
    // 复制按"是否存在选区"分流(Windows Terminal 同款规则):
    // 有选区 = 复制意图,绝不把 \x03 发给 shell —— 否则正在跑的命令立即被终止;
    // 无选区的纯 Ctrl+C = 中断意图,放行给 xterm 发 \x03(SIGINT)。
    // macOS 的复制只认 ⌘C,Ctrl+C 不进这里,一律是 SIGINT。
    // preventDefault 拦掉浏览器默认复制:终端选区是 xterm 内部状态(WebGL 渲染下
    // DOM 里没有选中文本),默认行为只会把别处 UI(AI 面板/主机列表)的 DOM 选区
    // 塞进剪贴板 —— 表现为"复制的不是选中的内容"。
    if (matchAction('term.copy', ev)) {
      ev.preventDefault();
      const sel = term.hasSelection() ? term.getSelection() : '';
      if (sel) {
        copyText(sel).then((ok) => { if (!ok) toast('复制失败：剪贴板不可用', 'error'); });
        return false;
      }
      return ev.ctrlKey && !ev.shiftKey && !ev.metaKey;
    }
    if (matchAction('term.paste', ev)) {
      // preventDefault 拦掉浏览器默认粘贴:否则 keydown 的默认动作会在 textarea
      // 上再触发一次原生 paste 事件,xterm 的粘贴监听器插入一次、下面的手动
      // 读取链路又插入一次 —— 粘贴内容出现两遍。
      ev.preventDefault();
      readClipboardText().then((t) => { if (t) term.paste(t); });
      return false;
    }
    if (matchAction('term.selectAll', ev)) {
      ev.preventDefault();
      term.selectAll();
      return false;
    }
    return true;
  });

  // 标签元素由标签模型持有(不再每个会话建一个标签):
  // 一个标签可在其内部承载多个分屏窗格。
  const session = { sessionId, host, term, fit, search, paneId: targetPaneId, pane, tabId: tab.id, status: 'connecting', readOnly: false, histBuf: '', inAltScreen: false, reconnectAttempt: 0, connection: host.quick ? { kind: 'quick', host: { ...host } } : { kind: 'saved', hostId: host.id }, connectionEpoch: 0, remoteCwd: null, lastCmd: '', lastOutput: '', collectOutput: false, ghostEl: null, ghostSuggestion: null, ghostFetching: false };
  bindSelectionExplain(session);
  // OSC 7(shell 集成):部分 shell 配置后会在每个提示符前上报当前目录
  // (\x1b]7;file://host/path\x07)。顺路记录到 remoteCwd,文件面板首次打开时
  // 若 exec 探测不可用,可作为初始目录的兜底。格式不符一律忽略,不吃掉事件。
  try {
    term.parser.registerOscHandler(7, (data) => {
      let p = String(data || '');
      if (p.startsWith('file://')) {
        const i = p.indexOf('/', 'file://'.length);
        if (i < 0) return false;
        p = p.slice(i);
      }
      if (!p.startsWith('/')) return false;
      try { p = decodeURIComponent(p); } catch { /* 编码异常按原文处理 */ }
      session.remoteCwd = p;
      return false; // 不吞事件:其它观察者(如有)仍可见
    });
  } catch { /* 老版本 xterm 无 parser API:跳过 */ }
  // 备用屏幕(alt screen)跟踪:top/vim/less/htop 等全屏程序用 DEC 私有模式
  // ?1049(老程序 ?47/?1047)切换屏幕缓冲区,期间敲的是程序快捷键,见
  // consumeCommandKeys。返回 false 不吞事件,xterm 自身仍要执行切换。
  try {
    const altScreenEdge = (on) => (params) => {
      for (const p of params) {
        const mode = Array.isArray(p) ? p[0] : p;
        if (mode === 1049 || mode === 47 || mode === 1047) setAltScreen(session, on);
      }
      return false;
    };
    term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, altScreenEdge(true));
    term.parser.registerCsiHandler({ prefix: '?', final: 'l' }, altScreenEdge(false));
  } catch { /* 老版本 xterm 无 parser API:跳过 */ }
  // 命令采集的判定时机(见 consumeCommandKeys):换行在解析过程中同步触发,早于
  // 同一批数据里随后的清屏;每批写入解析完再补一次。ESC c 全屏复位不经 CSI,
  // 由缓冲区切换事件兜底备用屏幕状态。
  try {
    term.onLineFeed?.(() => drainCommands(session));
    // 每批输出解析完:除了补采集,灰字也要按真实光标重新摆一下 —— onData 那一刻
    // buffer 光标还停在上一格,回显落地后才是真位置。
    term.onWriteParsed?.(() => { drainCommands(session); syncGhostPosition(session); });
    // 视口滚动(xterm 的 onScroll 是 IEvent,可多订阅):离底看历史时收起灰字
    term.onScroll?.(() => syncGhostPosition(session));
    term.buffer?.onBufferChange?.((buf) => setAltScreen(session, buf.type === 'alternate'));
  } catch { /* 老版本 xterm:只靠 CSI 钩子与超时 */ }
  // 清屏(CSI 2J / 3J):整屏内容连同灰字一起没了,立即收起,否则清空后的屏幕上
  // 会留一行没有来源的灰字。返回 false 不吞事件,xterm 自己还要擦屏。
  try {
    term.parser.registerCsiHandler({ final: 'J' }, (params) => {
      const mode = Array.isArray(params[0]) ? params[0][0] : params[0];
      if (mode === 2 || mode === 3) hideGhost(session);
      return false;
    });
  } catch { /* 老版本 xterm 无 parser API:跳过 */ }
  state.sessions.set(sessionId, session);
  // 观测钩子:从活跃终端实例读真实 options(含 WebGL 渲染时也能核字体/字号是否已套用)。
  if (window.__NB_E2E__ || window.nebula?.testMode) {
    window.__NB_TERM_OPTIONS__ = () => {
      const active = state.sessions.get(state.activeId) || [...state.sessions.values()].at(-1);
      const options = active?.term?.options;
      return options ? { fontFamily: options.fontFamily || '', fontSize: options.fontSize } : null;
    };
  }
  // e2e 钩子:WebGL 渲染下终端文本不再出现在 .xterm-rows 的 DOM 里,
  // 测试统一从这里读(基于 buffer API,渲染无关)。
  if (window.__NB_E2E__) {
    window.__NB_TERM_TEXT__ = () => {
      const s = state.sessions.get(state.activeId);
      if (!s) return '';
      const buf = s.term.buffer.active;
      const lines = [];
      for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        lines.push(line ? line.translateToString(true) : '');
      }
      return lines.join('\n');
    };
    // e2e 钩子:某段 buffer 文本在**屏幕上的单元格坐标**。buffer 行号是绝对行,
    // 长会话里早已滚出视口,直接拿它当屏幕行会点到无关单元格(实测差上百行)。
    window.__NB_TERM_CELL__ = (spans) => {
      const s = state.sessions.get(state.activeId);
      if (!s) return null;
      const buf = s.term.buffer.active;
      const screen = document.querySelector('.term-pane.focused .term-surface .xterm-screen')
        || document.querySelector('.term-surface .xterm-screen');
      if (!screen) return null;
      const r = screen.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) return null;
      for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        const text = line ? line.translateToString(true) : '';
        const col = text.indexOf(spans);
        if (col < 0) continue;
        const row = i - buf.viewportY;
        if (row < 0 || row >= s.term.rows) continue;
        const cw = r.width / s.term.cols;
        const chh = r.height / s.term.rows;
        return {
          x: Math.round(r.x + (col + 4) * cw + cw / 2),
          y: Math.round(r.y + row * chh + chh / 2),
        };
      }
      return null;
    };
  }
  tab.sessionId = sessionId;
  syncTabChrome();
  // 走统一的激活路径:打上 .focused、刷新状态栏、fit 并聚焦。
  // (activateTab 在"已是当前标签"时提前返回,不会清空 DOM 把刚挂好的终端摘掉。)
  if (shouldActivate) activateSession(sessionId);
  updateWelcome();
  session.pendingFirstPaint = true;
  return session;
}

/// 首帧重算行几何(仅在会话首个数据绘制完成后调用一次)。
///
/// 背景:xterm 的 DOM 渲染器在 open() 时缓存一次行几何;新建会话时容器尚未
/// 首帧重算行几何(会话首个数据绘制完成后触发)。
///
/// 背景:xterm 的 DOM 渲染器在 open() 时缓存一次行几何;新建会话时容器尚未
/// 完成布局,缓存的行高不可用,表现为"缓冲区有数据、DOM 的行却是空的"。
/// refresh() 会复用该缓存(实测无效),只有 resize 才会重算;而布局完成时机
/// 与帧不对齐。这里做两件事:立即尝试一次,再用有界轮询兜底直到内容可见,
/// 既覆盖慢布局,也不长期占用定时器(可见即停,超时即弃)。
export function firstPaint(session) {
  const { term, pane, fit } = session;
  if (!term || !pane || session._paintTimer) return;

  // 可见性判定读 buffer 而非 DOM:WebGL 渲染下文本画在 canvas 上,
  // .xterm-rows 恒为空,DOM 判定会让下面的有界轮询空转满 1.5 秒(反复 resize 抖动)。
  // buffer 是两种渲染器共用的数据源,"内容已到达"即可停轮询。
  const hasText = () => {
    const buf = term.buffer.active;
    for (let i = 0; i < buf.length; i++) {
      const line = buf.getLine(i);
      if (line && line.translateToString(true).trim()) return true;
    }
    return false;
  };
  const repaint = () => {
    if (!visibleSessions().includes(session)) return;
    try {
      fit.fit();
      const c = term.cols;
      const r = term.rows;
      term.resize(c, Math.max(1, r - 1));
      term.resize(c, r);
      term.refresh(0, Math.max(0, r - 1));
    } catch { /* ignore */ }
    scheduleResizeSync();
  };

  if (!hasText()) repaint();
  if (hasText()) return;

  let elapsed = 0;
  const STEP = 60;
  const LIMIT = 1500; // 覆盖慢首包与布局抖动;可见即停,超时即弃
  session._paintTimer = setInterval(() => {
    elapsed += STEP;
    if (!pane.isConnected || !state.sessions.has(session.sessionId)) {
      clearInterval(session._paintTimer);
      session._paintTimer = null;
      return;
    }
    if (!hasText()) repaint();
    if (hasText() || elapsed >= LIMIT) {
      clearInterval(session._paintTimer);
      session._paintTimer = null;
    }
  }, STEP);
}

export function activateSession(sessionId, { focus = true } = {}) {
  const s = state.sessions.get(sessionId);
  const tab = s && state.tabs.get(s.tabId);
  if (!s || !tab) return;
  if (s.headless) return activateHeadlessSession(s, { focus });
  const changed = state.activeTabId !== tab.id;
  const selectionChanged = changed || state.activeId !== sessionId;
  setActiveTabId(tab.id);
  if (tab.zoomPaneId && tab.zoomPaneId !== s.paneId) {
    tab.zoomPaneId = null;
    renderLayout();
  } else if (changed && state.workspace?.mode !== 'tiled') renderLayout();
  if (selectionChanged) focusRevision++;
  state.activeId = sessionId;
  tab.activePaneId = null;
  tab.sessionId = sessionId;
  if (typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('nb:active-session'));
  }
  syncFocusedPane(tab.id, s.paneId);
  if (visibleSessions().includes(s)) {
    try { s.fit.fit(); } catch { /* ignore */ }
    // focusin re-enters with focus:false. Neither that event nor deferred fits
    // may recursively focus or replace the workspace tree.
    if (focus && !hasOpenModal()) { try { s.term.focus(); } catch { /* ignore */ } }
  }
  syncTabChrome();
  updateStatusbar(s);
  // 活动会话一换,横幅的归属也跟着换:新活动窗格要收起(状态栏接管),
  // 上一个活动窗格若仍断开则要重新挂出来。只刷自己会有一次静默的错位。
  syncAllPaneStatusBanners();
  if (selectionChanged) loadSessionLogState(s);
  renderMonitorBar();
  syncWebglForVisibility();
  // 灰字只属于活动窗格:切走的一律收起,切到的新窗格按已有输入重画。
  for (const other of state.sessions.values()) if (other !== s) hideGhost(other);
  refreshGhost(s);
}

/// 按会话 id 激活它所在的标签与窗格。监控面板的「切到终端」和「重连指定会话」
/// 都按 sessionId 找目标(面板焦点与 state.activeId 解耦,不能依赖活动会话)。
export function activateSessionById(sessionId, { focus = true } = {}) {
  if (!sessionId || !state.sessions.has(sessionId)) return false;
  activateSession(sessionId, { focus });
  return true;
}

/// 关闭会话。有传输任务借用该连接时,先经确认底座;closeTab 已做过
/// 汇总确认,传 checkTransfers:false 直接进入关闭流程。
export function closeSession(sessionId, opts = {}) {
  if (!state.sessions.has(sessionId)) return;
  if (opts.checkTransfers !== false) {
    confirmTransferInterrupt([sessionId]).then((ok) => { if (ok) closeSessionNow(sessionId); });
    return;
  }
  closeSessionNow(sessionId);
}

function closeSessionNow(sessionId) {
  const s = state.sessions.get(sessionId);
  if (!s) return;
  const tab = s.tabId ? state.tabs.get(s.tabId) : null;
  const paneId = s.paneId;
  const pane = tab && paneId ? tab.panes.get(paneId) : null;
  // 关闭的是标签内最后一个终端窗格,且还有文件分屏在借用这条连接:只释放前端
  // xterm/WebGL,保留底层 SSH 会话作为文件传输通道(headless),避免文件分屏跟着
  // 断链。标签关闭或最后一个文件分屏关闭时会走下面的正常路径真正断开。
  const hasFilePane = !!tab && [...tab.panes.values()].some((p) => p.kind === 'file');
  const remainingTermPanes = tab
    ? [...tab.panes.values()].filter((p) => p.id !== paneId && p.kind !== 'file' && !isDesktopKind(p.kind))
    : [];
  const keepAsTransport = !!tab && !tab.closing && !!pane && !s.headless
    && s.status === 'connected' && hasFilePane && remainingTermPanes.length === 0;
  if (keepAsTransport) {
    void stopSessionLog(sessionId);
    if (s._paintTimer) { clearInterval(s._paintTimer); s._paintTimer = null; }
    resetCommandCapture(s);
    // 先卸 WebGL 并显式 loseContext:term.dispose() 只会摘 canvas,
    // GL 上下文会滞留在 GPU 进程里不归还(见 attachWebgl 注释)。
    detachWebgl(s);
    try { s.term?.dispose(); } catch { /* ignore */ }
    s.headless = true;
    s.paneId = null;
    s.pane = null;
    pane.sessionId = null;
    pane.el.innerHTML = '';
    pane.el.dataset.session = '';
    removePaneFromTab(tab, paneId);
    tab.panes.delete(paneId);
    pane.el.remove?.();
    if (tab.zoomPaneId === paneId) tab.zoomPaneId = null;
    if (state.broadcast?.has?.(sessionId)) {
      state.broadcast.delete(sessionId);
      if (!state.broadcast.size) setBroadcast(null); else refreshBroadcast();
    }
    tab.sessionId = sessionId;
    const filePane = (tab.activePaneId && tab.panes.get(tab.activePaneId)?.kind === 'file' ? tab.panes.get(tab.activePaneId) : null)
      || [...tab.panes.values()].find((p) => p.kind === 'file');
    if (filePane) tab.activePaneId = filePane.id;
    syncFilePaneTerminalEntries(tab);
    syncTabChrome();
    if (tab.id === state.activeTabId || state.workspace?.mode === 'tiled') renderLayout();
    if (tab.id === state.activeTabId) {
      state.activeId = sessionId;
      syncFocusedPane(tab.id, filePane?.id || tab.activePaneId);
      updateStatusbar(s);
      syncAllPaneStatusBanners();
      renderMonitorBar();
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
        window.dispatchEvent(new CustomEvent('nb:active-session'));
      }
      // 终端窗格已从 DOM 移除:焦点落到文件分屏,断链时无需再点一下就能按 Enter 重连。
      if (filePane?.el?.isConnected && !hasOpenModal()) {
        try { filePane.el.focus?.({ preventScroll: true }); } catch { /* ignore */ }
      }
    }
    refreshBroadcast();
    renderMonitorDrawer();
    updateWelcome();
    return;
  }
  disconnectSession(sessionId);
  void stopSessionLog(sessionId);
  if (s._paintTimer) { clearInterval(s._paintTimer); s._paintTimer = null; }
  resetCommandCapture(s);
  if (!s.headless) {
    // 先卸 WebGL 并显式 loseContext:term.dispose() 只会摘 canvas,
    // GL 上下文会滞留在 GPU 进程里不归还(见 attachWebgl 注释)。
    detachWebgl(s);
    try { s.term?.dispose(); } catch { /* ignore */ }
  }
  // 只在"所属标签"里摘除窗格(可能同时有多个标签各自的分屏)
  if (tab && pane) {
    pane.sessionId = null;
    pane.el.innerHTML = '';
    pane.el.dataset.session = '';
    // 用该标签的布局树做摘除(闭包内操作 tab.layout,避免误动当前标签)
    removePaneFromTab(tab, paneId);
    tab.panes.delete(paneId);
    pane.el.remove?.();
  }
  state.broadcast && state.broadcast.delete(sessionId);
  if (!state.broadcast || !state.broadcast.size) setBroadcast(null);
  if (tab && tab.zoomPaneId === paneId) tab.zoomPaneId = null;
  state.metrics.delete(sessionId);
  dropSessionMetrics(sessionId);
  state.sessions.delete(sessionId);
  // 少了一台主机:总览/L2 与页签告警点都要立刻重算(面板关着也无妨,改动很轻)
  renderMonitorDrawer();
  if (tab?.closing) return;
  if (tab) syncFilePaneTerminalEntries(tab);
  if (tab && tab.layout) reflowIfSplitting(undefined, tab);
  if (tab && tab.sessionId === sessionId) {
    // 该标签的主会话被关闭:改为挂载标签内其余会话,无则保留空标签
    const rest = [...state.sessions.values()].find((x) => x.tabId === tab.id);
    tab.sessionId = rest ? rest.sessionId : null;
  }
  const wasActive = state.activeId === sessionId;
  if (wasActive) state.activeId = null;
  if (tab && !tab.panes.size) { closeTab(tab.id); return; }
  syncTabChrome();
  if (tab?.id === state.activeTabId || state.workspace?.mode === 'tiled') renderLayout();
  if (wasActive && tab) {
    if (tab.sessionId) activateSession(tab.sessionId, { focus: false });
    else activatePane(tab.id, firstLeafPaneId(tab.layout), false);
  }
  refreshBroadcast();
  updateWelcome();
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('nb:session-status', { detail: { sessionId, status: 'closed' } }));
    if (wasActive && !state.activeId) {
      window.dispatchEvent(new CustomEvent('nb:active-session'));
    }
  }
}

/// 会话状态变化后刷新标签外观(标题与状态点取自该标签的主会话)
export function updateTab(session) {
  syncTabChrome();
  syncPaneButtons(state.tabs.get(session?.tabId) || activeTab());
  syncPaneStatusBanner(session);
}

// 断开原因的中文摘要。状态栏只有一行,英文原文(如 "All configured authentication
// methods failed")实测要 480px,在 1080px 以下的窗口必然被省略号截断,而它恰恰是
// 用户最需要读懂的信息。这里把常见的几类归成几个短词,完整原文仍放在 title 里。
// 认不出来的原因原样返回 —— 宁可显示原文被截断,也不要编一个错的分类。
// 注意入参是**未剥离**的 error:指纹标记 [NB-FP ...] 只在这里还认得出来,
// 展示前才 strip(见 updateStatusbar)。
export function disconnectReasonSummary(why) {
  const text = String(why || '').trim();
  if (!text) return '';
  if (parseFpError(text)) return '主机指纹已变更';
  const clean = stripFpMark(text);
  if (/auth|password|credential|private.?key|unknown.?key|permission denied|认证|密码|私钥/i.test(clean)) return '认证失败';
  if (/timed? ?out|timeout|超时/i.test(clean)) return '连接超时';
  if (/refused|拒绝/i.test(clean)) return '连接被拒绝';
  if (/reset|broken pipe|eof|keepalive|断开|重置/i.test(clean)) return '连接被重置';
  if (/unreachable|no route|host is down|无法访问|不可达/i.test(clean)) return '主机不可达';
  if (/dns|resolve|name or service|not known|域名/i.test(clean)) return '域名解析失败';
  return clean;
}

/// 局域网地址判断:RFC1918/回环,mDNS `.local`,以及不带点的裸主机名(单标签名只会
/// 在本地网段被解析)。这类目标在 macOS 15+ 上要先过「本地网络」隐私闸门,被拦时
/// connect() 返回 EHOSTUNREACH,与「主机真不可达」文案完全相同,只能靠地址形态
/// 区分,好在提示里给出可操作的那一条。
export function isPrivateHost(host) {
  const h = String(host || '').trim().replace(/^\[|\]$/g, '');
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
  }
  return /\.local$/i.test(h) || (h !== '' && !h.includes('.') && !h.includes(':'));
}

/// 会话级诊断摘要同步:**与是否为活动会话无关**。监控面板按主机聚合展示所有会话,
/// 后台会话掉线/失败/取消时也必须留下脱敏后的摘要与原文,否则卡片会退回未处理的
/// lastError(指纹变更场景会把 `[NB-FP ...]` 机读标记直接透出),或停留在旧状态。
/// 连上/连接中则清空旧摘要。返回本次摘要与去标记原文,供状态栏文案复用。
export function syncSessionDiag(session, error = session?.lastError) {
  if (!session) return { summary: '', raw: '' };
  if (session.status === 'connected' || session.status === 'connecting') {
    session._diagSummary = '';
    session._diagRaw = '';
    return { summary: '', raw: '' };
  }
  // 手动断开没有"原因"可言,lastError 可能还是上一次失败的残留,一并隐去。
  // 摘要要拿未剥离的原文:指纹标记只在 strip 前认得出来。
  const summary = session.manualDisconnect ? '' : disconnectReasonSummary(error);
  const raw = session.manualDisconnect ? '' : stripFpMark(error);
  session._diagSummary = summary || (session.manualDisconnect ? '已手动断开连接' : '连接已断开');
  session._diagRaw = raw || '';
  return { summary, raw: raw || '' };
}

export function updateStatusbar(session, error = session?.lastError) {
  notifyTerminalStateChange();
  const bar = $('#statusbar');
  const dot = $('#status-dot');
  const text = $('#status-text');
  const btnRe = $('#btn-reconnect');
  const btnDis = $('#btn-disconnect');
  const btnMore = $('#btn-session-more');
  const logBadge = $('#log-badge');
  const logBadgeText = $('#log-badge-text');
  const roBadge = $('#ro-badge');
  const hint = $('#status-hint');
  // 断线提示默认收起,只有"断开"分支按需打开,免得各分支各写一遍显隐
  const setHint = (txt) => {
    if (!hint) return;
    hint.classList.toggle('hidden', !txt);
    if (txt) hint.textContent = txt;
  };
  setHint('');
  // 按钮一律常驻、用禁用态表达可用性,不再随状态显隐 —— 此前"断开↔重连"互换、
  // 三个会话按钮随状态出现/消失,都会让整排按钮左右跳动,热区不固定。
  // 禁用原因写进 title,而不是让用户点了才知道为什么没反应。
  // 处理函数里的状态防御保持不变(禁用按钮本就点不动)。
  const setBtn = (btn, enabled, why) => { if (!btn) return; btn.disabled = !enabled; if (why) btn.title = why; };
  const emitStatus = (s) => {
    if (typeof document !== 'undefined' && typeof CustomEvent !== 'undefined') {
      document.dispatchEvent?.(new CustomEvent('nebula:session-status', { detail: { session: s } }));
    }
  };
  if (!session) {
    bar?.classList?.add?.('session-idle');
    if (dot) dot.className = 'dot idle';
    if (text) { text.textContent = '就绪 — 尚未建立连接'; text.title = ''; }
    for (const b of [btnRe, btnDis, btnMore]) setBtn(b, false, '未建立连接');
    logBadge?.classList?.add?.('hidden');
    logBadge?.classList?.remove?.('paused');
    roBadge?.classList?.add?.('hidden');
    emitStatus(null);
    return;
  }
  bar?.classList?.remove?.('session-idle');
  // 诊断摘要与活动状态无关,统一在这里维护(后台会话由调用方直接 syncSessionDiag)。
  const diag = syncSessionDiag(session, error);
  const label = `${session.host.username}@${session.host.host}:${session.host.port}`;
  const connected = session.status === 'connected';
  const connecting = session.status === 'connecting';
  const logOn = !!session.logActive && connected;
  const logPaused = !!session.logActive && !connected;
  // 徽标是「会话录制」的统一出口:cast(录像)与 text/raw(文本)只是存储格式,
  // 文案不再分两套;红点=正在录制,点击即停止(session.record 的第二个入口)。
  const recName = String(session.logFile || '').replace(/\\/g, '/').split('/').pop();
  const recSize = session.logBytes ? `（${fmtSize(session.logBytes)}）` : '';
  const recTitle = session.logBusy ? '正在处理录制操作…'
    : logOn ? `停止录制${recName ? ' · ' + recName : ''}${recSize}`
    : logPaused ? '录制已暂停（未连接），重连后自动继续 · 点击停止'
    : connected ? '开始录制会话' : '连接后才能录制会话';
  roBadge?.classList?.toggle?.('hidden', !session.readOnly);
  setBtn(btnMore, true, '更多会话操作（录制 / 清屏 / 只读 / 广播 / 诊断）');
  // 录制/清屏/只读三个动作的唯一入口是「⋯」更多菜单与命令注册表(含右键菜单);
  // 状态栏不再有隐藏代理按钮,这里也不再同步它们的 disabled / 录制配色。
  if (logBadge) {
    logBadge.classList?.toggle?.('hidden', !session.logActive);
    logBadge.classList?.toggle?.('paused', logPaused);
    logBadge.title = recTitle;
    if (logBadgeText) logBadgeText.textContent = logPaused ? '录制暂停' : '录制中';
  }
  if (connected) {
    if (dot) dot.className = 'dot connected';
    if (text) {
      const fileOnly = session.headless ? ' · 仅文件' : '';
      text.textContent = `已连接 ${label}${fileOnly}` + (state.broadcast && state.broadcast.has(session.sessionId) ? ' · 广播中' : '');
      text.title = '';
    }
    setBtn(btnRe, false, '已连接');
    setBtn(btnDis, true, '断开连接');
  } else if (connecting) {
    if (dot) dot.className = 'dot connecting';
    if (text) {
      text.textContent = `正在连接 ${label}…`;
      text.title = '';
    }
    setBtn(btnRe, false, '正在连接');
    setBtn(btnDis, true, '取消连接');
  } else {
    if (dot) dot.className = 'dot ' + session.status;
    const seconds = Math.max(0, Math.ceil(((session.reconnectDueAt || 0) - Date.now()) / 1000));
    const retry = session.reconnectScheduled ? ` · 自动重连 ${session.reconnectAttempt}/3（${seconds} 秒后）` : '';
    // 摘要已在函数开头由 syncSessionDiag 统一维护,这里只取来渲染。
    const summary = diag.summary;
    const displayError = diag.raw;
    if (text) {
      text.textContent = `已断开 ${label}` + (summary ? ` · ${summary}` : '') + retry;
      // 完整原因留在这里:状态栏只有一行,英文原文动辄 480px,只能靠悬停读全。
      text.title = displayError || '';
    }
    // 横幅不再覆盖活动窗格,这条提示是用户唯一能看见的「怎么连回去」。
    // 自动重连排期时改成"立即重连",与横幅此前同一套语义。
    // 局域网目标被 macOS「本地网络」隐私闸门拦截时同样报 No route to host(见
    // isPrivateHost 注释),这里直接给出系统设置里的具体开关,省得用户当成主机坏了。
    const lanTip = summary === '主机不可达' && isPrivateHost(session.host.host)
      ? '（局域网连不上：到 系统设置 → 隐私与安全性 → 本地网络 允许 NebulaShell）'
      : '';
    setHint((session.reconnectScheduled ? '按 Enter 立即重连' : '按 Enter 重连') + lanTip);
    setBtn(btnRe, true, '重连（也可按 Enter）');
    setBtn(btnDis, !!session.reconnectScheduled, session.reconnectScheduled ? '取消自动重连' : '连接已断开');
  }
  emitStatus(session);
}

// 窗格内的就地状态横幅:状态栏只反映活动会话,分屏里非活动窗格断开时终端画面
// 静止、毫无反馈,用户甚至不知道哪一格死了。每个窗格底部悬浮一条说明(原因 +
// 重连方式),connected 后移除。仅按 Enter 重连,见 createSession 的 onData 分流;
// 横幅可接收悬停(完整错误进 title)但不拦截任何语义:点击会冒泡到窗格照常激活。
//
// 活动会话不挂横幅:底部状态栏本就是它的代言人,两者同一句话上下相邻,既重影又
// 遮住终端末行。断开原因与"按 Enter 重连"由 updateStatusbar 承载,回车分流不看
// 横幅是否存在(见 createSession 的 onData),因此移除横幅不影响就地重连。
// 只有分屏里用户当前没看着的窗格才需要横幅 —— 那时状态栏显示的是别人的状态。

/// 重刷所有窗格的横幅。横幅显隐取决于"谁在活动",光刷自己那一个会在切换焦点后
/// 留下错位(旧活动窗格该出现的横幅没有出现)。
export function syncAllPaneStatusBanners() {
  for (const s of state.sessions.values()) syncPaneStatusBanner(s);
}

export function syncPaneStatusBanner(session, error = session?.lastError) {
  const pane = session?.pane;
  if (!pane || typeof pane.querySelector !== 'function') return;
  let el = pane.querySelector('.pane-status-banner');
  const active = !!session && state.activeId === session.sessionId;
  if (session.status === 'connected' || active) { if (el) el.remove(); return; }
  // 首次建立连接(打开标签/新建会话未曾连接过)时窗格内不展示横幅,由标签栏与底部状态栏提供连接反馈,避免重复
  if (session.status === 'connecting' && !session.everConnected) {
    if (el) el.remove();
    return;
  }
  if (!el) {
    el = document.createElement('div');
    el.className = 'pane-status-banner';
    pane.appendChild(el);
  }
  const label = `${session.host.username}@${session.host.host}:${session.host.port}`;
  const connecting = session.status === 'connecting';
  const seconds = Math.max(0, Math.ceil(((session.reconnectDueAt || 0) - Date.now()) / 1000));
  const retry = !connecting && session.reconnectScheduled ? ` · 自动重连 ${session.reconnectAttempt}/3（${seconds} 秒后）` : '';
  // 手动断开没有"原因"可言,lastError 可能还是上一次失败的残留,一并隐去。
  const displayError = !connecting && !session.manualDisconnect ? stripFpMark(error) : '';
  const text = connecting ? `正在连接 ${label}…` : `已断开 ${label}` + (displayError ? `（${displayError}）` : '') + retry;
  el.className = 'pane-status-banner' + (connecting ? ' connecting' : ' disconnected');
  // 长错误在横幅里会省略号截断,完整原因放 title 悬停可读。
  el.title = displayError || '';
  el.replaceChildren();
  const dot = document.createElement('span');
  dot.className = 'psb-dot';
  const body = document.createElement('span');
  body.className = 'psb-text';
  body.textContent = text;
  el.appendChild(dot);
  el.appendChild(body);
  if (!connecting) {
    const hint = document.createElement('span');
    hint.className = 'psb-hint';
    hint.textContent = session.reconnectScheduled ? '按 Enter 立即重连' : '按 Enter 重新连接';
    el.appendChild(hint);
  }
}

// 指纹变更:后端在连接错误里附加可机读标记 [NB-FP host:port|旧指纹|新指纹],
// 解析见 core.js 的 parseFpError。这里是"变更后如何恢复"的交互。
/// 指纹变更的一键恢复:确认后删除该记录并重连。
/// 关键在"确认"而非"自动":变更可能是重装,也可能是中间人。弹窗把当前/上次指纹
/// 都摆出来,且默认焦点落在"取消"(见 core.js 的 defaultFocus),
/// 逼用户做出明确判断 —— 这仍是安全提示,只是不再让用户自己去翻指纹列表。
export async function offerFpRetrust(session, info) {
  const ok = await askConfirm(
    `服务器「${info.key}」的 SSH 主机指纹与本地记录不一致。\n\n` +
    `本地记录：${info.stored}\n服务器出示：${info.current}\n\n` +
    '服务器重装系统、更换主机密钥会如此；被中间人冒充也会如此。\n' +
    '确认这是你的服务器后，可删除旧记录并重新信任（若无法确认，请先核实服务器状态）。',
    { title: '服务器指纹已变更', okText: '重新信任并重连', cancelText: '不信任（取消）', danger: true, defaultFocus: 'cancel' },
  );
  if (!ok) return;
  await api('fingerprints:delete', { id: info.key });
  // Reuse the same terminal, pane and tab; only transport is replaced.
  if (!session || state.sessions.get(session.sessionId) !== session) return;
  await reconnectSession(session.sessionId);
}

const MAX_RETRIES = 3;
export function isRetryableNetworkError(why) {
  const text = String(why || '');
  if (parseFpError(text) || /auth|password|credential|private.?key|fingerprint|unknown.?key|cancel|认证|密码|私钥|指纹|取消/i.test(text)) return false;
  return /network|socket|connection|timed? ?out|timeout|reset|broken pipe|eof|keepalive|disconnect|closed|连接|网络|超时|断开/i.test(text);
}

function cancelReconnect(s) {
  clearTimeout(s.reconnectTimer);
  clearInterval(s.reconnectCountdownTimer);
  s.reconnectCountdownTimer = null;
  s.reconnectDueAt = null;
  s.reconnectTimer = null;
  s.reconnectScheduled = false;
}

export async function disconnectSession(sessionId) {
  const s = state.sessions.get(sessionId);
  if (s) {
    cancelReconnect(s);
    s.connectionEpoch = (s.connectionEpoch || 0) + 1;
    s.manualDisconnect = true;
    s.status = 'disconnected';
    hideGhost(s);
    // 后端断连不发 ssh:status(事件只覆盖网络侧断开),这里直接同步文件分屏状态。
    syncFilePanesForSession(sessionId);
    updateTab(s);
    // 后台会话同样要落脱敏诊断摘要并重绘监控面板:面板按主机聚合所有会话,
    // 不是活动会话时状态栏不动,但卡片/诊断卡必须立刻反映断开。
    syncSessionDiag(s);
    if (state.activeId === sessionId) {
      updateStatusbar(s);
      // 断开后监控条要收起,把宽度让给断开原因与重连引导(见 renderMonitorBar)。
      // 后端不发 ssh:status,这条路径不刷就会留下整块空仪表。
      renderMonitorBar();
    } else {
      renderMonitorDrawer();
    }
    refreshBroadcast();
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent('nb:session-status', { detail: { sessionId, status: 'disconnected' } }));
    }
  }
  try { await api('ssh:disconnect', { sessionId }); return true; } catch { return false; }
}

export async function writeSessionInput(sessionId, data) {
  const s = state.sessions.get(sessionId);
  if (!s || s.status !== 'connected' || s.readOnly || s.manualDisconnect || hasOpenModal()) return false;
  try { await api('ssh:write', { sessionId, data }); return true; } catch { return false; }
}

// A command block is one submission, not one submission per pasted newline.
// Share collection with manual input so entry.js's existing output listener works
// unchanged. Start before IPC: output may arrive before ssh:write resolves.
const commandCollections = new WeakMap();
function beginCommandCollection(session, cmd) {
  const revision = {};
  commandCollections.set(session, revision);
  session.lastCmd = cmd;
  session.lastOutput = '';
  // 每轮采集重开都要丢弃上一轮残留的半截序列,否则会串进本轮素材
  session.seqFilter = null;
  session.collectOutput = true;
  return revision;
}

function addCommandHistory(session, cmd) {
  if (!cmd) return;
  api('history:add', { hostId: session.host.id, host: `${session.host.username}@${session.host.host}`, cmd }).catch(() => {});
  rememberGhostHistory(session, cmd);
}

/// 刚执行的命令立刻前插进本机补全缓存:缓存是异步拉的、TTL 30s,不等它过期的话
/// 刚跑过的命令在 30 秒内反而补不出来(偏偏这是最想补的那条)。
function rememberGhostHistory(session, cmd) {
  const key = ghostHostKey(session);
  const hit = ghostHistory.get(key);
  if (!hit) return; // 还没缓存过:下一次查询直接从后端取,天然含这条
  const same = (it) => (typeof it === 'string' ? it : it && it.cmd) === cmd;
  const entry = { hostId: session.host && session.host.id, host: `${session.host.username}@${session.host.host}`, cmd, at: Date.now() };
  // 不刷新 hit.at:缓存仍按 TTL 过期后重新对齐后端
  ghostHistory.set(key, { at: hit.at, list: [entry, ...(hit.list || []).filter((it) => !same(it))].slice(0, GHOST_LIST_LIMIT) });
}

// —— 行内 Ghost Text 补全 ——
// 依据「当前主机命令历史 + 常用命令」做前缀补全,在光标处叠一层只读灰字。
// 只做提示,绝不改变输入状态:Tab 留给远端 Shell 自己的补全,采纳必须显式按
// ArrowRight / Alt+ArrowRight,Esc 或任何让行模型变脏的按键都立即收起。
// 全屏 TUI(备用屏幕)里没有命令行,完全静默。
const GHOST_HISTORY_TTL = 30_000;
const GHOST_LIST_LIMIT = 200;
/** hostId → { at, list }:补全候选来源,按主机缓存(每敲一个字符查一次后端太重)。 */
const ghostHistory = new Map();

function inlineSuggestOn() {
  const t = (state.settings && state.settings.terminal) || {};
  return t.inlineSuggest !== false; // 缺省开:老配置没有这个键
}

/// 常用命令:字符串与 { name, cmd } 两种形态都认,统一成 { cmd } 交给匹配器。
function ghostSnippets() {
  const list = state.settings && state.settings.snippets;
  return Array.isArray(list) ? list : [];
}

function ghostHostKey(s) {
  const id = s.host && s.host.id;
  return id == null ? '' : String(id);
}

/// 该会话所属主机的历史(新→旧)。缓存过期时异步补一次,回来后重算当前行。
function ghostHistoryOf(s) {
  const key = ghostHostKey(s);
  const hit = ghostHistory.get(key);
  if (!hit || Date.now() - hit.at > GHOST_HISTORY_TTL) {
    if (!s.ghostFetching) {
      s.ghostFetching = true;
      const query = key ? { hostId: key, limit: GHOST_LIST_LIMIT } : { limit: GHOST_LIST_LIMIT };
      api('history:list', query)
        .then((list) => { ghostHistory.set(key, { at: Date.now(), list: Array.isArray(list) ? list : [] }); })
        .catch(() => { ghostHistory.set(key, { at: Date.now(), list: hit ? hit.list : [] }); })
        .finally(() => {
          s.ghostFetching = false;
          // 会话可能在这期间被关掉/替换:只有仍是同一个实例才重画
          if (state.sessions.get(s.sessionId) === s) refreshGhost(s);
        });
    }
    // 首次查询还没回来:这一拍先不提示(有旧缓存就先用旧的)
    return hit ? hit.list : [];
  }
  return hit.list;
}

function hideGhost(s) {
  s.ghostSuggestion = null;
  if (s.ghostEl) s.ghostEl.classList.add('hidden');
  s.ghostEl && s.ghostEl.replaceChildren?.();
}

export function hideAllGhosts() {
  for (const s of state.sessions.values()) hideGhost(s);
}

/// 当前行可补全的前缀:只认「从提示符起一直在敲、光标停在末尾」的行。历史调用、
/// Tab 补全、方向键之后 histBuf 只是屏幕猜测,dirty 行干脆不猜(灰字会接错位置)。
function ghostPrefix(s) {
  const line = s.cmdLine;
  if (!line || !line.started || line.dirty) return '';
  return line.text || '';
}

function ghostBlocked(s) {
  if (!inlineSuggestOn()) return true;
  if (s.status !== 'connected' || s.readOnly || s.manualDisconnect) return true;
  if (s.inAltScreen || state.activeId !== s.sessionId) return true;
  if (hasOpenModal()) return true;
  const term = s.term;
  // 全屏应用(vim/htop/less/tmux)在备用缓冲区里,那里的按键不是命令行
  return !term || !term.buffer || !term.buffer.active || term.buffer.active.type !== 'normal';
}

function computeGhost(s) {
  if (ghostBlocked(s)) return null;
  const prefix = ghostPrefix(s);
  if (!prefix) return null;
  return findInlineSuggestion(prefix, { hostHistory: ghostHistoryOf(s), snippets: ghostSnippets() });
}

function ensureGhostEl(s) {
  // s.pane 是窗格元素本身(见文件中 s.pane.getBoundingClientRect 等用法),
  // 不是 { el } 容器:灰字直接挂在它下面,绝对定位相对它的内边距框。
  const host = s.pane;
  if (!host || !host.isConnected) return null;
  if (s.ghostEl && s.ghostEl.parentNode === host) return s.ghostEl;
  const el = document.createElement('span');
  el.className = 'term-ghost hidden';
  el.setAttribute('aria-hidden', 'true');
  host.appendChild(el);
  s.ghostEl = el;
  return el;
}

/// 灰字该从哪一格开始。行模型(提示符结束列 + 已键入字符数)才是可信来源:
/// term.onData 里读到的 buffer.cursorX 还没收到远端回显,落后一格 —— 按它摆会把
/// 灰字画到刚敲的字符上(叠字)。回显到达后 onWriteParsed 调 syncGhostPosition 用
/// 真实光标再摆一次;行模型还原不了的(chained 行 / 补全等脏行)退回 buffer 光标。
function ghostCell(s) {
  const buffer = s.term.buffer.active;
  const cursorX = Number(buffer.cursorX) || 0;
  const line = s.cmdLine;
  const anchor = line && line.anchor;
  if (anchor && !anchor.chained && Number.isFinite(anchor.startCol) && line.started && !line.dirty) {
    return Math.max(anchor.startCol + Array.from(line.text || '').length, cursorX);
  }
  return cursorX;
}

/// 实心块光标正好占着输入末尾那一格:灰字从下一格起排,首字符才不会被光标块盖住
/// (看起来像吞字)。竖线/下划线光标不挡字,精确对齐即可。
function ghostCursorGap(term) {
  return String((term.options && term.options.cursorStyle) || 'block') === 'block' ? 1 : 0;
}

/// 把灰字摆到光标格之后:位置与格宽都取自 xterm 的 .xterm-screen(它正好是
/// rows×cols 的绘制区),按格数换算,不依赖字体度量。窗格被折叠(width=0)时放弃。
function placeGhost(s, el) {
  const host = s.pane;
  const screen = host && host.querySelector ? host.querySelector('.xterm-screen') : null;
  if (!screen) return false;
  const term = s.term;
  if (!term || !term.cols || !term.rows) return false;
  const box = screen.getBoundingClientRect();
  const outer = host.getBoundingClientRect();
  if (!box.width || !box.height || !outer.width) return false;
  const buffer = term.buffer.active;
  const cellW = box.width / term.cols;
  const cellH = box.height / term.rows;
  const cell = ghostCell(s) + ghostCursorGap(term);
  // 折行到下一行 / 顶到最后一列时单行浮层画不出来:宁可不提示,也不画半截错位
  if (cell + Array.from(el.textContent || '').length > term.cols) return false;
  // left/top 相对窗格的内边距框(position:absolute 的包含块),要扣掉边框与内边距
  el.style.left = `${(box.left - outer.left - host.clientLeft) + cell * cellW}px`;
  el.style.top = `${(box.top - outer.top - host.clientTop) + (buffer.cursorY || 0) * cellH}px`;
  el.style.lineHeight = `${cellH}px`;
  el.style.fontSize = `${clampTermFontSize(term.options && term.options.fontSize)}px`;
  // 与终端同字体(xterm 的 fontFamily 可被设置页改成任意字体,不能靠 CSS 变量)
  el.style.fontFamily = (term.options && term.options.fontFamily) || '';
  return true;
}

/// 回显/缩放/滚动之后按真实光标重定位。onData 那一刻只用行模型预判位置,远端回显
/// 写入 buffer 后必须再校正一次;回滚到历史(视口离底)时屏幕上的行不是当前输入行,
/// 灰字没有可对齐的位置 —— 直接收起。
function syncGhostPosition(s) {
  if (!s.ghostSuggestion || !s.ghostEl) return;
  const term = s.term;
  const buffer = term && term.buffer && term.buffer.active;
  if (!buffer || buffer.type !== 'normal' || buffer.viewportY !== buffer.baseY) { hideGhost(s); return; }
  if (!placeGhost(s, s.ghostEl)) hideGhost(s);
}

function refreshGhost(s) {
  const suggestion = computeGhost(s);
  if (!suggestion) { hideGhost(s); return; }
  const el = ensureGhostEl(s);
  if (!el) { hideGhost(s); return; }
  el.textContent = suggestion.suffix;
  if (!placeGhost(s, el)) { hideGhost(s); return; }
  s.ghostSuggestion = suggestion;
  el.classList.remove('hidden');
}

/// 设置页切换开关后调用:关掉时立刻隐去所有已画的灰字。
export function refreshInlineSuggest() {
  for (const s of state.sessions.values()) {
    if (inlineSuggestOn()) refreshGhost(s);
    else hideGhost(s);
  }
}

/// 采纳建议:把尾巴当用户输入写进当前会话(行模型与远端同步推进),然后收起 ——
/// 采纳后不立刻给下一条,先让用户看清整行再决定。
function acceptGhost(s) {
  const suggestion = s.ghostSuggestion;
  if (!suggestion || !suggestion.suffix) return false;
  hideGhost(s);
  consumeCommandKeys(s, suggestion.suffix);
  writeSessionInput(s.sessionId, suggestion.suffix);
  hideGhost(s);
  return true;
}

// 跨模块通知:设置页切换开关、命令历史被清空(弹窗里「清空」)时,补全缓存与
// 已画的灰字都可能过期。
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('nb:inline-suggest', () => refreshInlineSuggest());
  window.addEventListener('nb:history-changed', () => {
    ghostHistory.clear();
    hideAllGhosts();
  });
}

// —— 命令历史采集:按键模型为主,屏幕为证 ——
// 输入经 shared/cmdline.js 的行模型还原成命令文本(histBuf 是它的文本)。回车时
// 不立即入库,等远端回显后核对屏幕:键盘输入的行必须在提示符后看得到回显才记录
// —— sudo/ssh 的密码提示关闭了回显,密码因此不会进历史;含光标移动、补全、
// 历史调用的行模型还原不了,改读屏幕上的命令。历史填入、常用命令、AI 命令块
// 是可信来源,免校验。判定在命令行换行时进行(早于随后的清屏等输出被解析),
// 最迟 ECHO_TIMEOUT;校验不了一律不记。xterm 缓冲区不可用时(单测替身)退化为
// 只看模型。行位置一律用 marker 保存:回滚区写满后旧行被裁掉,绝对行号会整体前移。
//
// 备用屏幕(alt screen)期间的按键是 top/vim/less 等全屏 TUI 的程序快捷键而非
// 命令行,不采集 —— 否则快捷键会拼进下一条命令,TUI 里的回车(:wq)还会被误记
// 成命令。边界由 createSession 的 CSI ?1049/?47/?1047 钩子与 buffer.onBufferChange
// (ESC c 全屏复位不经 CSI)驱动。代价:tmux 客户端整体运行在备用屏幕里,其内层
// 会话的命令采集会暂停,lastOutput 仍在累积,诊断素材不至完全失效。
const ECHO_TIMEOUT = 1500;
const SCAN_LIMIT = 200;

const canVerify = (term) => !!(term?.buffer?.normal && typeof term.registerMarker === 'function');
const cursorRow = (buf) => buf.baseY + buf.cursorY;
const liveMarker = (marker) => !!marker && !marker.isDisposed && marker.line >= 0;

function disposeAnchor(anchor) {
  try { anchor?.marker?.dispose(); } catch { /* ignore */ }
}

/// 会话上的行模型。histBuf 被外部直接改写(命令块回滚等)时以它为准重建,来源未知按键盘输入处理。
function lineOf(s) {
  const text = s.histBuf || '';
  if (!s.cmdLine || s.cmdLine.text !== text) {
    disposeAnchor(s.cmdLine?.anchor);
    s.cmdLine = createLine();
    if (text) Object.assign(s.cmdLine, { text, started: true, typed: true });
  }
  return s.cmdLine;
}

/// 新行开始时的锚点:提示符结束位置(光标所在行与列)和此刻的提示符文字。
/// 上一次回车的回显还没到(连续输入、非 bracketed 的多行粘贴)时,光标还停在
/// 上一条命令所在行,锚点不可信:记为 chained,判定时到之后的行里找"提示符 + 命令"。
function anchorNewLine(s) {
  const term = s.term;
  if (!canVerify(term) || term.buffer.active?.type === 'alternate') return null;
  const buf = term.buffer.normal;
  const marker = term.registerMarker(0);
  if (!marker) return null;
  const enter = s.cmdEnterMarker;
  const chained = liveMarker(enter) && cursorRow(buf) <= enter.line;
  const startCol = buf.cursorX;
  return { marker, startCol, chained, promptText: buf.getLine(marker.line)?.translateToString(false, 0, startCol) ?? '' };
}

function lineHooks(s) {
  return {
    onStart: (line) => { line.anchor = anchorNewLine(s); },
    onSubmit: (item) => submitTypedLine(s, item),
    onAbort: disposeAnchor,
  };
}

function consumeCommandKeys(s, d) {
  if (s.inAltScreen) return;
  const line = lineOf(s);
  feedLine(line, d, lineHooks(s));
  s.histBuf = line.text;
  // 控制字符(回车/退格/Tab/Ctrl+* )与转义序列(方向键、Esc、粘贴帧)都会让这一行
  // 不再可信或改写屏幕,建议立刻收起;只有普通字符输入才重算。
  if (/[\x00-\x1f\x7f\x1b]/.test(d)) hideGhost(s);
  else refreshGhost(s);
}

/// 回车提交。输出采集立即开始(输出可能先于判定到达),lastCmd 却要等判定通过
/// 才写入 —— 判定前它可能是一条没回显的密码。
function submitTypedLine(s, item) {
  const term = s.term;
  const verify = canVerify(term);
  if (verify && term.buffer.active?.type !== 'alternate') {
    try { s.cmdEnterMarker?.dispose(); } catch { /* ignore */ }
    s.cmdEnterMarker = term.registerMarker(0) || null;
  }
  const text = item.text.trim();
  const instant = item.trusted && !item.typed && !item.dirty;
  const prev = { lastCmd: s.lastCmd, lastOutput: s.lastOutput, collectOutput: s.collectOutput, collection: commandCollections.get(s) };
  const collection = beginCommandCollection(s, instant || (!verify && !item.dirty) ? text : '');
  const entry = { item, text, anchor: item.anchor, collection, prev, at: Date.now(), scanOffset: null, scanBudget: SCAN_LIMIT };
  // 空行回车只开启新的采集;脏行的模型文本可以是空的(↑ 调出的命令只在屏幕上)
  if (!text && !item.dirty) { disposeAnchor(entry.anchor); return; }
  if (!verify) { settleCommand(s, entry, item.dirty ? null : text); return; }
  (s.cmdPending ||= []).push(entry);
  drainCommands(s);
}

/// 记录或放弃一条提交。放弃(没校验到回显)时,本次回车之后的输出仍属于上一条
/// 命令(如 sudo apt update 输入密码后的输出),采集回滚并接上。
function settleCommand(s, entry, verdict) {
  disposeAnchor(entry.anchor);
  const current = commandCollections.get(s) === entry.collection;
  if (verdict) {
    const cmd = verdict.trim();
    if (current) s.lastCmd = cmd;
    addCommandHistory(s, cmd);
    return;
  }
  if (!current) return;
  const prev = entry.prev;
  s.lastCmd = prev.lastCmd;
  s.lastOutput = prev.collectOutput ? ((prev.lastOutput || '') + (s.lastOutput || '')).slice(-6000) : prev.lastOutput;
  s.collectOutput = prev.collectOutput;
  if (prev.collection) commandCollections.set(s, prev.collection);
  else commandCollections.delete(s);
}

/// 按提交顺序逐条判定;队首没到判定时机就等下一次换行 / 写入解析完 / 超时。
/// 等待上限从各自提交时算起,一条没回显的行不会把后面每一条都再拖一个周期。
function drainCommands(s) {
  const queue = s.cmdPending;
  if (!queue?.length) return;
  const now = Date.now();
  while (queue.length) {
    const entry = queue[0];
    const verdict = judgeCommand(s, entry, now - entry.at >= ECHO_TIMEOUT);
    if (verdict === undefined) break;
    queue.shift();
    settleCommand(s, entry, verdict);
  }
  clearTimeout(s.cmdTimer);
  s.cmdTimer = queue.length ? setTimeout(() => drainCommands(s), Math.max(20, queue[0].at + ECHO_TIMEOUT - Date.now())) : null;
}

/// 返回要记录的命令文本;null = 不记;undefined = 还没到判定时机。
function judgeCommand(s, entry, timedOut) {
  const { item, anchor } = entry;
  if (item.trusted && !item.typed && !item.dirty) return entry.text;
  if (!anchor || item.lost || !liveMarker(anchor.marker)) return null;
  const term = s.term;
  const buf = term.buffer.normal;
  const cur = cursorRow(buf);
  const needle = normalizeSpace(firstCommandLine(item.text));
  if (!anchor.chained) {
    const row = anchor.marker.line;
    const end = logicalLineEnd(buf, row);
    if (cur <= end && !timedOut) return undefined;
    const region = readCommandFromBuffer(buf, row, anchor.startCol, term.cols) ?? '';
    if (item.dirty) return readDirtyCommand(buf, entry, row, region);
    // 锚点在行首 = 开始输入时提示符还没出现。行首的文字可能是程序关闭回显之前
    // tty 替它回显的密码(sudo 启动慢时提前敲好),这种行只认"提示符 + 命令"
    if (anchor.startCol > 0 && normalizeSpace(region).startsWith(needle)) return entry.text;
    if (endsWithCommand(readCommandFromBuffer(buf, row, 0, term.cols) ?? '', needle)) return entry.text;
    // 回显不在锚点行:提示符是在输入之后才出现的(边输出边敲),转为向后查找
    anchor.chained = true;
    entry.scanOffset = end + 1 - row;
  }
  if (item.dirty) return null;
  if (scanForEcho(s, entry, needle, cur)) return entry.text;
  return timedOut ? null : undefined;
}

/// 含导航/补全键的行:命令以屏幕为准。提示符必须没变(Ctrl+R 搜索界面、重绘过的
/// 行读不准),多行与行首锚点不读;模型里第一次变脏前的文字必须是屏幕命令的开头。
function readDirtyCommand(buf, entry, row, region) {
  const { item, anchor } = entry;
  if (item.text.includes('\n') || anchor.startCol === 0) return null;
  const prompt = buf.getLine(row)?.translateToString(false, 0, anchor.startCol) ?? '';
  if (prompt !== anchor.promptText) return null;
  const cmd = region.trim();
  // 只有星号:pwfeedback 的密码提示下误按了方向键或 Tab
  if (!cmd || /^\*+$/.test(cmd)) return null;
  const clean = normalizeSpace(item.cleanPrefix);
  return !clean || normalizeSpace(cmd).startsWith(clean) ? cmd : null;
}

/// 在锚点之后已经结束的行里找"提示符 + 命令"(只看光标之上的完整行),增量推进,
/// 最多 SCAN_LIMIT 行。偏移相对锚点 marker 保存,不受回滚区裁剪影响。
function scanForEcho(s, entry, needle, cur) {
  const buf = s.term.buffer.normal;
  const base = entry.anchor.marker.line;
  if (entry.scanOffset == null) entry.scanOffset = logicalLineEnd(buf, base) + 1 - base;
  let row = base + entry.scanOffset;
  while (row < cur && entry.scanBudget > 0) {
    const end = logicalLineEnd(buf, row);
    if (end >= cur) break;
    if (endsWithCommand(readCommandFromBuffer(buf, row, 0, s.term.cols) ?? '', needle)) return true;
    entry.scanBudget -= end + 1 - row;
    row = end + 1;
  }
  entry.scanOffset = row - base;
  return false;
}

/// 连接重建、会话关闭时丢弃未完成的行与未判定的提交(新 shell 与它们无关)。
function resetCommandCapture(s) {
  disposeAnchor(s.cmdLine?.anchor);
  s.cmdLine = null;
  s.histBuf = '';
  for (const entry of s.cmdPending || []) disposeAnchor(entry.anchor);
  s.cmdPending = [];
  clearTimeout(s.cmdTimer);
  s.cmdTimer = null;
  try { s.cmdEnterMarker?.dispose(); } catch { /* ignore */ }
  s.cmdEnterMarker = null;
}

// 备用屏幕切换边界。进入时清一次行模型:切换序列被解析前的一瞬间敲下的按键
// 已不可能属于命令行,丢弃最干净。退出不需要清:TUI 期间的按键从未入模型。
function setAltScreen(s, on) {
  if (s.inAltScreen === on) return;
  s.inAltScreen = on;
  // 进出全屏 TUI 时命令行语义都变了:灰字立刻收起,退出后重新输入再提示
  hideGhost(s);
  if (on) {
    disposeAnchor(s.cmdLine?.anchor);
    s.cmdLine = null;
    s.histBuf = '';
  }
}

/// 历史行点击填入 / 常用命令点击执行:作用于当前活动终端,走 AI 命令块同一条
/// 发送路径(bracketed paste 包裹、拒绝控制字符与无 bracketed 时的多行),作为
/// 可信输入免回显校验;执行类立即更新命令历史与 lastCmd。
export async function feedTrusted(text, { execute = false } = {}) {
  const t = getCommandBlockTarget();
  if (!t.ok) return t;
  return submitCommandBlock(t.target, text, { execute });
}

// Keep owner identities privately: callers cannot retarget a confirmation by
// editing IDs, and replacing a tab/pane with the same ID cannot revive it.
const commandBlockTargets = new WeakMap();
function commandBlockTargetAvailability(target) {
  const owner = target && commandBlockTargets.get(target);
  if (!owner) return { ok: false, reason: '命令目标无效，请重新选择当前终端' };
  const s = target.session;
  if (state.sessions.get(target.sessionId) !== s || s.sessionId !== target.sessionId) return { ok: false, reason: '目标会话已关闭或被替换' };
  if (s.connectionEpoch !== target.connectionEpoch) return { ok: false, reason: '目标连接已变化，请重新确认' };
  if (target.activationRevision !== focusRevision || state.activeId !== target.sessionId || state.activeTabId !== target.tabId) return { ok: false, reason: '活动终端已变化，请重新确认' };
  if (s.tabId !== target.tabId || s.paneId !== target.paneId || state.tabs.get(target.tabId) !== owner.tab
    || owner.tab.closing || owner.tab.panes.get(target.paneId) !== owner.pane
    || owner.pane.sessionId !== target.sessionId || owner.pane.el !== s.pane) return { ok: false, reason: '目标标签或窗格已变化' };
  if (s.manualDisconnect) return { ok: false, reason: '目标会话已手动断开' };
  if (s.status !== 'connected') return { ok: false, reason: '目标会话未连接' };
  if (s.readOnly) return { ok: false, reason: '目标会话处于只读模式' };
  if (!s.term || !visibleSessions().includes(s)) return { ok: false, reason: '目标终端窗格不可见' };
  if (hasOpenModal()) return { ok: false, reason: '请先关闭确认对话框或其他模态窗口' };
  return { ok: true };
}

/** Capture only state.activeId at click time; never fall back to another session. */
export function getCommandBlockTarget() {
  const session = state.sessions.get(state.activeId);
  if (!session) return { ok: false, reason: '当前没有活动终端会话' };
  const tab = state.tabs.get(session.tabId);
  const pane = tab?.panes.get(session.paneId);
  if (!tab || !pane) return { ok: false, reason: '当前终端没有有效标签或窗格' };
  const host = session.host;
  const target = Object.freeze({
    session, sessionId: session.sessionId, connectionEpoch: session.connectionEpoch,
    tabId: session.tabId, paneId: session.paneId, activationRevision: focusRevision,
    label: `${tab.customTitle || host.name || host.host} · ${host.username}@${host.host}:${host.port} · 窗格 ${[...tab.panes.keys()].indexOf(session.paneId) + 1}`,
  });
  commandBlockTargets.set(target, { tab, pane });
  const status = commandBlockTargetAvailability(target);
  return status.ok ? { ok: true, target } : status;
}

/** Eligibility for both execute and fill-only; checking does not send input. */
export function commandBlockTargetStatus(target, text) {
  const status = commandBlockTargetAvailability(target);
  if (!status.ok) return status;
  if (typeof text !== 'string' || !text.trim()) return { ok: false, reason: '命令文本为空或无效' };
  // TAB/LF/CRLF only. Reject bare CR, ESC (including paste terminators), all
  // other C0 controls, DEL and C1 controls before adding our own input framing.
  if (/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(text.replace(/\r\n/g, '\n'))) return { ok: false, reason: '命令包含不允许的控制字符' };
  if (target.session.term.modes?.bracketedPasteMode !== true) {
    if (text.includes('\n')) return { ok: false, reason: '多行命令需要终端启用 bracketed paste 模式' };
    if (text.includes('\t')) return { ok: false, reason: '含 TAB 的命令需要终端启用 bracketed paste 模式' };
  }
  return { ok: true };
}

/** Success means sent to SSH, not that the remote command has completed. */
export async function submitCommandBlock(target, text, { execute = true } = {}) {
  const status = commandBlockTargetStatus(target, text);
  if (!status.ok) return status;
  const s = target.session;
  const normalized = text.replace(/\r\n|\n/g, '\r');
  const pasted = s.term.modes?.bracketedPasteMode === true ? `\x1b[200~${normalized}\x1b[201~` : normalized;
  const previous = { histBuf: s.histBuf, lastCmd: s.lastCmd, lastOutput: s.lastOutput, collectOutput: s.collectOutput, collection: commandCollections.get(s) };
  // Store pasted newlines as LF in the history buffer, not Enter events. A later
  // manual Enter on fill-only records the block once, without protocol framing.
  // Fill-only text is trusted input: that Enter skips echo verification.
  const line = lineOf(s);
  if (execute) { disposeAnchor(line.anchor); resetLine(line); }
  else appendTrusted(line, text, lineHooks(s));
  const histBuf = line.text;
  s.histBuf = histBuf;
  // 可信填入(历史/常用命令/AI 命令块)会整段改写这一行,灰字随之作废
  hideGhost(s);
  const collection = execute ? beginCommandCollection(s, text) : commandCollections.get(s);
  // No await between final eligibility and this one write; never term.paste(),
  // term.input(), broadcast, automatic Ctrl+C or automatic line clearing.
  const sent = await writeSessionInput(target.sessionId, pasted + (execute ? '\r' : ''));
  if (!sent) {
    // Do not roll back newer input/commands or a replacement connection.
    if (state.sessions.get(target.sessionId) === s && s.connectionEpoch === target.connectionEpoch
      && commandCollections.get(s) === collection && s.histBuf === histBuf) {
      s.histBuf = previous.histBuf;
      if (execute) {
        s.lastCmd = previous.lastCmd;
        s.lastOutput = previous.lastOutput;
        s.collectOutput = previous.collectOutput;
        if (previous.collection) commandCollections.set(s, previous.collection);
        else commandCollections.delete(s);
      }
    }
    return { ok: false, reason: '命令发送失败，未确认发送成功' };
  }
  if (execute) addCommandHistory(s, text);
  // A slow write may resolve after the user switches targets or opens a modal.
  // Never steal that focus, or reactivate the captured session after awaiting.
  if (commandBlockTargetAvailability(target).ok) { try { s.term.focus(); } catch { /* ignore */ } }
  return { ok: true };
}

async function runSessionConnection(s, automatic = false) {
  if (state.sessions.get(s.sessionId) !== s) return false;
  const epoch = s.connectionEpoch = (s.connectionEpoch || 0) + 1;
  resetCommandCapture(s);
  s.manualDisconnect = false;
  s.status = 'connecting';
  updateTab(s);
  // 后台会话进入 connecting 也要同步摘要(清空旧错误)并重绘面板
  syncSessionDiag(s);
  if (state.activeId === s.sessionId) {
    updateStatusbar(s);
    // 连接中监控条没有数据,先收起;连上之后由 handleSessionStatus 重新放出
    renderMonitorBar();
  } else {
    renderMonitorDrawer();
  }
  refreshBroadcast();
  try {
    const descriptor = s.connection;
    const result = await api(descriptor.kind === 'quick' ? 'ssh:connectQuick' : 'ssh:connect', descriptor.kind === 'quick'
      ? { host: descriptor.host, sessionId: s.sessionId }
      : { hostId: descriptor.hostId, sessionId: s.sessionId });
    if (state.sessions.get(s.sessionId) !== s || s.connectionEpoch !== epoch || s.manualDisconnect) return false;
    if (result?.cancelled) {
      s.status = 'disconnected';
      updateTab(s);
      syncSessionDiag(s);
      if (state.activeId === s.sessionId) {
        updateStatusbar(s);
        renderMonitorBar();
      } else {
        renderMonitorDrawer();
      }
      refreshBroadcast();
      return false;
    }
    if (s.status === 'connecting') handleSessionStatus({ sessionId: s.sessionId, state: 'connected' });
    if (s.status !== 'connected') return false;
    // 连接即录的日志文件建不了(权限/磁盘):连接本身不受影响,但要让用户看见
    if (result?.logError) toast('自动录制会话失败：' + result.logError, 'error');
    if (s.readOnly) await api('ssh:setReadonly', { sessionId: s.sessionId, readOnly: true });
    // initcmd is lifecycle input, not modal-scoped user input. Epoch/status still gate it.
    if (s.host.initcmd && !s.initcmdExecuted && !s.readOnly && state.sessions.get(s.sessionId) === s && s.connectionEpoch === epoch && !s.manualDisconnect && s.status === 'connected') {
      await api('ssh:write', { sessionId: s.sessionId, data: s.host.initcmd + '\r' });
      s.initcmdExecuted = true;
    }
    return true;
  } catch (e) {
    if (state.sessions.get(s.sessionId) !== s || s.connectionEpoch !== epoch || s.manualDisconnect) return false;
    const why = e?.message || String(e);
    s.status = 'error';
    s.lastError = why;
    updateTab(s);
    syncSessionDiag(s, why);
    if (state.activeId === s.sessionId) {
      updateStatusbar(s, why);
      renderMonitorBar();
    } else {
      renderMonitorDrawer();
    }
    refreshBroadcast();
    const fp = parseFpError(why);
    if (fp) offerFpRetrust(s, fp);
    else if (automatic) scheduleReconnect(s.sessionId, why);
    else toast('连接失败：' + stripFpMark(why), 'error');
    return false;
  }
}

export async function reconnectSession(sessionId) {
  const s = state.sessions.get(sessionId);
  if (!s || s.reconnectStarting || s.status === 'connected' || s.status === 'connecting') return false;
  s.reconnectStarting = true;
  cancelReconnect(s);
  s.reconnectAttempt = 0;
  const disconnectEpoch = (s.connectionEpoch || 0) + 1;
  try {
    await disconnectSession(sessionId);
    if (state.sessions.get(sessionId) !== s || s.connectionEpoch !== disconnectEpoch) return false;
    return await runSessionConnection(s);
  } finally {
    s.reconnectStarting = false;
  }
}

// Retry only a previously established connection, never initial auth/setup failure.
export function scheduleReconnect(sessionId, why) {
  const s = state.sessions.get(sessionId);
  if (!s || !s.everConnected || s.manualDisconnect || s.reconnectTimer || s.reconnectAttempt >= MAX_RETRIES || !isRetryableNetworkError(why)) return false;
  s.reconnectAttempt += 1;
  s.reconnectScheduled = true;
  const delay = 1000 * 2 ** (s.reconnectAttempt - 1);
  s.reconnectDueAt = Date.now() + delay;
  s.reconnectCountdownTimer = setInterval(() => {
    if (state.activeId === sessionId) updateStatusbar(s, why);
    // 倒计时也要推进非活动窗格的横幅,否则后台分屏显示的秒数会冻结。
    syncPaneStatusBanner(s, why);
  }, 1000);
  s.reconnectTimer = setTimeout(() => {
    cancelReconnect(s);
    if (state.sessions.get(sessionId) !== s || s.manualDisconnect || s.status === 'connected' || s.status === 'connecting') return;
    runSessionConnection(s, true);
  }, delay);
  if (state.activeId === sessionId) updateStatusbar(s, why);
  syncPaneStatusBanner(s, why);
  return true;
}

export function handleSessionStatus({ sessionId, state: status, error, reason, code }) {
  const s = state.sessions.get(sessionId);
  if (!s || s.manualDisconnect) return false;
  s.status = status;
  s.lastError = error || '';
  if (status === 'connected') {
    cancelReconnect(s);
    s.everConnected = true;
    s.reconnectAttempt = 0;
    // 新连接(含重连)的远端 PTY 是全新 shell:即使行列与上次相同也必须同步一次。
    lastResizeSent.delete(s);
    scheduleResizeSync();
    // 后台/手动重连成功不一定会再收到 ssh:status 事件:在这里主动解除文件分屏
    // 的 stale 并强制刷新目录(含纯文件分屏的 headless 传输会话)。
    syncFilePanesForSession(sessionId);
  } else if (status === 'disconnected' || status === 'error' || status === 'exited') {
    lastResizeSent.delete(s);
    hideGhost(s);
    // 日志跟会话走:断开只写标记并显示"已暂停",不停止录制,重连后继续写
    // 同一个文件。唯一停止入口是用户操作、关闭会话/标签和应用退出。
    const why = error || (reason === 'network' ? 'network connection closed' : '');
    if (why && code == null) scheduleReconnect(sessionId, why);
  }
  updateTab(s);
  // 诊断摘要与活动状态无关:后台会话掉线/失败也要留下脱敏摘要与原文
  syncSessionDiag(s, error);
  if (state.activeId === sessionId) updateStatusbar(s, error);
  refreshBroadcast();
  renderMonitorBar();
  // 状态栏只反映活动会话;后台会话的状态变化靠重绘监控抽屉体现
  if (state.activeId !== sessionId) renderMonitorDrawer();
  if (typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('nb:session-status', { detail: { sessionId, status } }));
  }
  return true;
}

export async function connectHost(hostId, paneId, opts = {}) {
  const host = state.hosts.find((h) => h.id === hostId);
  if (!host) return;
  // 远程桌面主机走图形桌面窗格,不创建 SSH 会话(协议在主机库里就是唯一分叉点)
  const proto = String(host.protocol || 'ssh');
  if (proto === 'rdp') return openRdpHost(host, opts);
  if (proto === 'vnc') return openVncHost(host, opts);
  // 仅当显式传入 reuseExisting 时才切到已有会话;默认行为直接新建标签(或就地复用当前空白标签)
  if (opts.reuseExisting && !opts.force) {
    const existing = [...state.sessions.values()].find((s) => s.host.id === hostId && ['connected', 'connecting'].includes(s.status));
    if (existing) { activateSession(existing.sessionId); return existing; }
  }
  let targetTabId = opts.tabId;
  let targetPaneId = paneId;
  if (!targetPaneId && !targetTabId) {
    const curTab = activeTab();
    if (curTab && curTab.panes.size === 1 && !curTab.sessionId) {
      const onlyPane = [...curTab.panes.values()][0];
      if (onlyPane && !onlyPane.sessionId && onlyPane.kind !== 'file' && !isDesktopKind(onlyPane.kind) && !onlyPane.fileView) {
        targetTabId = curTab.id;
        targetPaneId = onlyPane.id;
      }
    }
  }
  const owner = targetPaneId ? paneOwner(targetPaneId, targetTabId) : null;
  if (targetPaneId && (!owner || owner.panes.get(targetPaneId).sessionId)) return null;
  const session = createSession(host, targetPaneId, targetPaneId ? owner.id : createTab().id);
  if (!session) return null;
  await runSessionConnection(session);
  return session;
}

// 快速连接(A2):不入库,凭据仅驻内存
export function parseQuickTarget(text) {
  const m = String(text || '').trim().match(/^(?:([\w.-]+)@)?([\w.-]+)(?::(\d+))?$/);
  if (!m) return null;
  return { username: m[1] || 'root', host: m[2], port: Number(m[3]) || 22 };
}

export async function quickConnect(parsed, paneId, tabId) {
  const owner = paneId ? paneOwner(paneId, tabId) : null;
  if (paneId && (!owner || owner.panes.get(paneId).sessionId)) return null;
  const revision = focusRevision;
  const credentials = { ...parsed, authType: parsed.authType || 'password' };
  if (credentials.authType === 'password' && credentials.password == null) {
    const password = await askPrompt(`输入 ${parsed.username}@${parsed.host} 的密码`, { title: '快速连接', password: true, okText: '连接' });
    if (password === null) return null;
    credentials.password = password;
  }
  // A picker/password dialog can outlive its tab. Never resurrect a closed
  // target, overwrite an occupied pane, or activate a different tab after await.
  if (paneId && (paneOwner(paneId, owner.id) !== owner || owner.panes.get(paneId).sessionId)) return null;
  const host = { id: 'quick-' + crypto.randomUUID(), quick: true, name: `${parsed.host}:${parsed.port}`, ...credentials };
  const session = createSession(host, paneId, paneId ? owner.id : createTab().id, undefined, { activate: revision === focusRevision && (!owner || state.activeTabId === owner.id) });
  if (!session) return null;
  await runSessionConnection(session);
  return session;
}

export function fitActive() {
  const s = state.sessions.get(state.activeId);
  if (!s || !visibleSessions().includes(s)) return;
  try {
    s.fit.fit();
    if (s.status === 'connected') {
      api('ssh:resize', { sessionId: s.sessionId, cols: s.term.cols, rows: s.term.rows }).catch(() => {});
    }
  } catch { /* ignore */ }
}

export function updateWelcome() {
  $('#welcome').classList.toggle('hidden', state.workspace?.mode === 'tiled' ? state.tabs.size > 0 : !!state.layout);
}

/* ---------------- 云主机导入(多账号 + 全区域一键拉取) ---------------- */

export function activeSearch() {
  const s = state.sessions.get(state.activeId);
  return s ? s.search : null;
}

export function openTermSearch() {
  if (!state.sessions.size) return toast('请先连接主机', 'error');
  $('#term-search').classList.remove('hidden');
  $('#term-search-input').focus();
  $('#term-search-input').select();
}

export function closeTermSearch() {
  $('#term-search').classList.add('hidden');
  const s = state.sessions.get(state.activeId);
  if (s) {
    try { s.search?.clearDecorations?.(); } catch { /* ignore */ }
    if (!s.headless) { try { s.term?.focus(); } catch { /* ignore */ } }
  }
  $('#term-search-count').textContent = '';
}

export function doTermSearch(backwards) {
  const q = $('#term-search-input').value;
  const addon = activeSearch();
  if (!q || !addon) return;
  try {
    addon.findNext(q, { backwards: !!backwards, incremental: true });
    $('#term-search-count').textContent = '';
  } catch { /* ignore */ }
}

/* ---------------- 终端设置 ---------------- */

export function writableBroadcastSessions() {
  return [...(state.broadcast || [])].map((id) => state.sessions.get(id)).filter((s) => s && s.status === 'connected' && !s.readOnly && !s.manualDisconnect);
}

export function setBroadcast(sessionIds) {
  state.broadcast = sessionIds && sessionIds.size ? new Set(sessionIds) : null;
  refreshBroadcast();
}

export function refreshBroadcast() {
  document.body.classList.toggle('broadcasting', !!state.broadcast);
  notifyTerminalStateChange();
  let bar = $('#broadcast-bar');
  if (state.broadcast) {
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'broadcast-bar';
      $('#tabbar').insertAdjacentElement('afterend', bar);
    }
    bar.classList.remove('hidden');
    bar.innerHTML = `<b>${icon('megaphone')} 广播中 → ${writableBroadcastSessions().length} 个可写会话（已选 ${state.broadcast.size}）</b><span class="grow"></span><button id="btn-broadcast-stop" class="btn sm">停止广播</button>`;
    $('#btn-broadcast-stop').addEventListener('click', () => setBroadcast(null));
  } else if (bar) {
    bar.classList.add('hidden');
  }
  const s = state.sessions.get(state.activeId);
  if (s) updateStatusbar(s);
}

/// 广播范围预设:当前标签全部窗格 / 全部已连接会话 / 自定义(手动勾选即切到自定义)。
/// "当前"指 opts.sessionId(窗格工具条、右键菜单的显式目标),缺省为活动会话。
export const BROADCAST_SCOPES = [
  { value: 'tab', label: '当前标签全部窗格' },
  { value: 'all', label: '全部已连接会话' },
  { value: 'custom', label: '自定义' },
];

export function broadcastScopeIds(scope, sessions, anchor) {
  if (scope === 'tab') return sessions.filter((s) => anchor && s.tabId === anchor.tabId).map((s) => s.sessionId);
  if (scope === 'all') return sessions.map((s) => s.sessionId);
  return null;
}

export function openBroadcastPicker(opts = {}) {
  const connected = [...state.sessions.values()].filter((s) => s.status === 'connected' && !s.readOnly);
  if (state.broadcast) return setBroadcast(null); // 再点一次关闭
  if (connected.length < 1) return toast('没有已连接的会话', 'error');
  const currentId = opts.sessionId || state.activeId;
  const anchor = state.sessions.get(currentId) || null;
  document.getElementById('modal-broadcast')?.remove();
  const overlay = document.createElement('div');
  overlay.className = 'modal hidden';
  overlay.id = 'modal-broadcast';
  overlay.dataset.removeOnClose = '1';
  const scopes = BROADCAST_SCOPES.map((o) => `<label><input type="radio" name="bc-scope" value="${o.value}"${o.value === 'all' ? ' checked' : ''} /> ${o.label}</label>`).join('');
  overlay.innerHTML = `<div class="modal-card">
    <div class="modal-head"><h3>广播输入</h3><span class="spacer"></span><button class="btn icon ghost" type="button" data-modal-close title="关闭 (Esc)" aria-label="关闭">${icon('x')}</button></div>
    <div class="bc-scope" role="radiogroup" aria-label="广播范围">${scopes}</div>
    <div class="batch-hosts" id="bc-list"></div>
    <div class="modal-actions"><button class="btn" id="bc-cancel">取消</button><button class="btn primary" id="bc-ok">开始广播</button></div></div>`;
  const list = overlay.querySelector('#bc-list');
  // 默认全部已连接会话(广播的典型意图是"下发到所有"),"当前"会话置顶
  const ordered = [...connected].sort((a, b) => (a.sessionId === currentId ? -1 : b.sessionId === currentId ? 1 : 0));
  for (const s of ordered) {
    const label = document.createElement('label');
    label.innerHTML = `<input type="checkbox" value="${s.sessionId}" checked /> ${escapeHtml(s.host.name)} · ${escapeHtml(s.host.username)}@${escapeHtml(s.host.host)}${s.sessionId === currentId ? ' <span class="tag">当前</span>' : ''}`;
    list.appendChild(label);
  }
  const tabScope = overlay.querySelector('input[name="bc-scope"][value="tab"]');
  if (!anchor || !connected.some((s) => s.tabId === anchor.tabId)) tabScope.disabled = true;
  overlay.querySelector('.bc-scope').addEventListener('change', (event) => {
    const ids = broadcastScopeIds(event.target.value, ordered, anchor);
    if (!ids) return;
    for (const box of list.querySelectorAll('input[type="checkbox"]')) box.checked = ids.includes(box.value);
  });
  list.addEventListener('change', () => {
    const boxes = [...list.querySelectorAll('input[type="checkbox"]')];
    const picked = boxes.filter((b) => b.checked).map((b) => b.value);
    const match = ['tab', 'all'].find((scope) => {
      const ids = broadcastScopeIds(scope, ordered, anchor);
      return !(scope === 'tab' && tabScope.disabled) && ids.length === picked.length && ids.every((id) => picked.includes(id));
    }) || 'custom';
    overlay.querySelector(`input[name="bc-scope"][value="${match}"]`).checked = true;
  });
  overlay.querySelector('#bc-cancel').addEventListener('click', () => closeModal(overlay));
  overlay.querySelector('#bc-ok').addEventListener('click', () => {
    const ids = [...list.querySelectorAll('input:checked')].map((i) => i.value);
    closeModal(overlay);
    if (!ids.length) return toast('请至少选择一个会话', 'error');
    setBroadcast(new Set(ids));
    toast(`广播已开启:${ids.length} 个会话`, 'success');
  });
  document.body.appendChild(overlay);
  openModal(overlay);
}

/* ---------------- 批量执行(F6) ---------------- */

export async function toggleReadonly(sessionId = state.activeId) {
  // RDP / VNC 桌面没有 SSH 会话:只读开关作用于"当前焦点桌面窗格",在输入出口拦截
  const rdpPane = activeRdpPane();
  if (!sessionId && rdpPane) {
    setRdpReadOnly(rdpPane, !rdpPane.readOnly);
    toast(rdpPane.readOnly ? '已开启只读模式' : '已关闭只读模式', 'success');
    return;
  }
  const vncPane = activeVncPane();
  if (!sessionId && vncPane) {
    setVncReadOnly(vncPane, !vncPane.readOnly);
    toast(vncPane.readOnly ? '已开启只读模式' : '已关闭只读模式', 'success');
    return;
  }
  const s = state.sessions.get(sessionId);
  if (!s || s.status !== 'connected') return;
  const previous = s.readOnly;
  s.readOnly = !previous;
  // 只读后输入被丢弃,灰字不可能被采纳,留在屏上只会误导
  if (s.readOnly) hideGhost(s);
  refreshBroadcast();
  try { await api('ssh:setReadonly', { sessionId: s.sessionId, readOnly: s.readOnly }); }
  catch { s.readOnly = previous; refreshBroadcast(); return toast('切换只读失败', 'error'); }
  if (state.activeId === s.sessionId) updateStatusbar(s);
  toast(s.readOnly ? '已开启只读模式' : '已关闭只读模式', 'success');
}

export function clearActiveTerm(sessionId = state.activeId) {
  const s = state.sessions.get(sessionId);
  if (!s) return;
  // 屏幕被清空后灰字没有来源,立刻收起(清屏不经过终端解析器,收不到 CSI 钩子)
  hideGhost(s);
  try { s.term.clear(); s.term.write('\x1b[2J\x1b[H'); } catch { /* ignore */ }
  // 清屏的各入口(底栏按钮/⌘K/命令面板/右键菜单)都会把焦点留在按钮或菜单上,
  // 用户还得再点一下终端才能敲命令。这里把焦点还给刚清的那个终端,后台标签
  // 页里的终端不抢(反正 hidden 聚焦不上),模态开着时也不抢(同 activateSession)。
  const tab = state.tabs.get(s.tabId);
  if (tab && state.activeTabId === tab.id && !hasOpenModal()) {
    try { s.term.focus(); } catch { /* ignore */ }
  }
}

/* ---------------- 会话录制(J1/J2) ----------------
   录制属于会话,不属于某一次连接:断开(网络中断/远端退出/手动断开)只写标记
   并显示"已暂停",重连后继续写同一个文件;只有手动停止、关闭会话/标签、退出
   应用会结束录制。界面状态以后端 log:state 事件为准(entry.js 镜像),
   这里的 api 调用是发起方,提示也由发起方弹,避免与事件重复。
   格式(cast 录像 / text 纯文本 / raw 原始终端流)只在设置页选,命令入口唯一。 */

/// 待提示的保存结果(停止/关闭会话产生):延时合并,closeTab 一次关掉多个
/// 录制中的会话时只弹一条;单份带「在文件夹中显示」,多份带「打开录像文件夹」。
const pendingLogSaves = [];
let logSaveFlushTimer = null;

function flushLogSaves() {
  logSaveFlushTimer = null;
  const saved = pendingLogSaves.splice(0);
  if (!saved.length) return;
  if (saved.length === 1) {
    const { file, name, bytes } = saved[0];
    toast(`会话录制已保存：${name || file}（${fmtSize(bytes) || '0 B'}）`, 'success', {
      action: { label: '在文件夹中显示', run: () => revealLocalPath(file) },
    });
  } else {
    toast(`已保存 ${saved.length} 份会话录制`, 'success', { action: { label: '打开录像文件夹', run: openLogFolder } });
  }
}

export async function openLogFolder() {
  try {
    const r = await api('log:dir', {});
    await api('local:open', { path: r.dir });
  } catch (e) {
    toast('无法打开录像文件夹：' + (e?.message || e), 'error');
  }
}

/// 普通屏幕缓冲区的内容(逻辑行,isWrapped 拼回):手动开始记录时写入日志,
/// 只取普通屏幕 —— 全屏程序的内容本来就按"不记录"处理,已有内容也不例外。
function collectScreenLines(s) {
  const lines = [];
  try {
    const buf = s.term.buffer.normal;
    for (let i = 0; i < buf.length; i++) {
      const line = buf.getLine(i);
      if (!line) continue;
      const text = line.translateToString(true);
      if (line.isWrapped && lines.length) lines[lines.length - 1] += text;
      else lines.push(text);
    }
  } catch { /* 缓冲不可用时从空内容开始,不影响开始记录 */ }
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines.slice(-5000);
}

/// 开始一次「会话录制」。格式不再由调用方指定:一律沿用设置页当前的
/// settings.sessionLog.format(默认 cast 录像),后端是最终事实源并把结果回填。
async function startLogFor(s) {
  // 已有内容只对普通屏幕有效;全屏程序里开始录制 = 从退出全屏后开始
  const inAlt = !!s.inAltScreen;
  const includeScreen = !(state.settings && state.settings.sessionLog) || state.settings.sessionLog.includeScreen !== false;
  const payload = {
    sessionId: s.sessionId,
    hostLabel: `${s.host.name || s.host.host}`,
    altScreen: inAlt,
    // 真实几何写进 .cast 文件头:回放按录制时的列宽重放,后端缺省兜底 80x24
    cols: s.term?.cols || 80,
    rows: s.term?.rows || 24,
    preamble: !inAlt && includeScreen ? collectScreenLines(s) : [],
  };
  const r = await api('log:start', payload);
  s.logActive = true;
  s.logFile = r.file;
  s.logFormat = (r && r.format) || 'cast';
  toast(`开始录制会话：${r.name || r.file || ''}`, 'success', {
    action: { label: '在文件夹中显示', run: () => revealLocalPath(r.file) },
  });
  return { file: r.file, name: r.name || '', format: s.logFormat };
}

/// 停止该会话的录制并给出收尾提示。录像(.cast)单独给「立即回放」入口,
/// 不进汇总队列 —— 否则关标签时会被合并成「已保存 N 份」而丢掉回放入口。
async function stopLogFor(s, reason) {
  const r = await api('log:stop', { sessionId: s.sessionId, reason });
  const format = (r && r.format) || s.logFormat || 'cast';
  s.logActive = false;
  s.logFormat = format;
  const file = (r && r.file) || null;
  if (!file) return { file: null, name: '', format };
  if (format === 'cast') {
    toast(`录像已保存：${r.name || file}`, 'success', {
      action: { label: '立即回放', run: () => openCastPlayer({ autoSelectPath: file }) },
    });
  } else {
    pendingLogSaves.push(r);
    if (!logSaveFlushTimer) logSaveFlushTimer = setTimeout(flushLogSaves, 200);
  }
  return { file, name: r.name || '', format };
}

/// 「会话录制」的唯一入口(session.record):录制中→停止,否则按设置页当前格式
/// 开始录制。cast 与 text/raw 只是同一动作的三种存储格式,不再有「日志在录所以
/// 拒绝录像」的第二入口与互斥报错。
export async function toggleSessionRecord(sessionId = state.activeId) {
  const s = state.sessions.get(sessionId);
  if (!s || s.logBusy) return null;
  // 开始仍要求已连接;停止不要求 —— 断开期间徽标是唯一的停止入口。
  if (!s.logActive && s.status !== 'connected') return toast('请先连接主机', 'error');
  s.logBusy = true;
  refreshCommandStates();
  try {
    if (s.logActive) return { ...(await stopLogFor(s, 'manual')), stopped: true };
    return { ...(await startLogFor(s)), started: true };
  } catch (e) {
    toast('会话录制操作失败：' + (e?.message || e), 'error');
    return null;
  } finally {
    s.logBusy = false;
    if (state.activeId === s.sessionId) updateStatusbar(s);
    else refreshCommandStates();
  }
}

/// 停止该会话的日志(关闭会话/标签时调用)。不直接弹提示:结果进汇总队列,
/// 由 flushLogSaves 统一展示。停止失败不阻塞会话关闭,退出应用还有兜底收尾。
export async function stopSessionLog(sessionId) {
  const s = state.sessions.get(sessionId);
  if (!s || !s.logActive) return;
  s.logActive = false;
  try {
    const r = await api('log:stop', { sessionId, reason: 'closed' });
    if (r && r.format) s.logFormat = r.format;
    if (r && r.file) {
      pendingLogSaves.push(r);
      if (!logSaveFlushTimer) logSaveFlushTimer = setTimeout(flushLogSaves, 400);
    }
  } catch { /* 静默:会话关闭流程不应被日志收尾打断 */ }
}

export function loadSessionLogState(s) {
  api('log:status', { sessionId: s.sessionId }).then((r) => {
    s.logActive = !!r.active;
    if (r.file) s.logFile = r.file;
    // 后端是格式的唯一事实源(cast 录像 / text / raw),徽标文案不随格式分叉
    if (r.format) s.logFormat = r.format;
    if (state.activeId === s.sessionId && state.sessions.get(s.sessionId) === s) updateStatusbar(s);
  }).catch(() => {});
}

/// AI 工具 read_terminal:读指定会话 xterm 缓冲区最近 n 行(n 上限 500),
/// 过 stripTerminalNoise 去控制序列(写法同上方 __NB_TERM_TEXT__ 的 buffer 遍历)。
/// 空行按屏幕原样保留;只裁掉末尾整段空白,让模型看到的是用户实际可见内容。
export function readTerminalLines(session, n = 500) {
  if (!session || !session.term || !session.term.buffer) return '';
  const limit = Math.max(1, Math.min(500, Number(n) || 500));
  const buf = session.term.buffer.active;
  if (!buf) return '';
  const from = Math.max(0, buf.length - limit);
  const lines = [];
  for (let i = from; i < buf.length; i++) {
    const line = buf.getLine(i);
    lines.push(stripTerminalNoise(line ? line.translateToString(true) : ''));
  }
  return lines.join('\n').replace(/\n+$/, '');
}

/* ---------------- AI 模型切换(K6) + 诊断(K7) ---------------- */

