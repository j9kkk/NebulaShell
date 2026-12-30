// 终端域子模块:panes
import { $, activeTab, api, hasOpenModal, state, toast } from '../core.js';
import { beginLayoutResize, endLayoutResize, isLayoutResizing, scheduleAfterResize } from '../core/resize-gate.js';
import { lastResize } from './shared-state.js';
import { icon } from '../../shared/icons.js';
import { accelOf } from '../keymap.js';
import { bindCommandButton, refreshCommandStates } from '../commands.js';
import { DIVIDER_SIZE, layoutMinSize, paneCapacity, paneMinSize } from '../terminal-layout.js';
import { renderSplitTree, replaceLayoutContent } from '../split-layout-renderer.js';
import { planWorkspace, renderWorkspaceTree, syncWorkspaceChrome, tabMinimum, workspaceSignature } from '../terminal-workspace.js';
import { buildFilePane } from '../sftp.js';
import { buildRdpPane } from '../rdp.js';
import { buildVncPane } from '../vnc.js';
import { v } from '../theme.js';
import { hub } from './hub.js';
import { flushSshData } from './stream.js';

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

export function appendPaneButtons(el, paneId, tabId = hub.paneOwner(paneId)?.id) {
  const bar = document.createElement('div');
  bar.className = 'pane-toolbar';
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', '窗格操作');
  for (const tool of PANE_TOOLS) {
    const btn = paneToolButton(`pane-tb-btn ${tool.cls}`, tool.command, paneId, tabId);
    btn.innerHTML = icon(tool.icon) + (tool.text ? `<span class="pane-tb-text">${tool.text}</span>` : '');
    bar.appendChild(btn);
  }
  const closeBtn = paneToolButton('pane-close-btn', 'workspace.close', paneId, tabId, () => hub.closeActivePane(paneId, tabId));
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
  const solo = hub.leafCount(tab.layout) <= 1;
  for (const pane of tab.panes.values()) {
    const bar = pane.el.querySelector('.pane-toolbar');
    if (!bar) continue;
    const session = pane.sessionId ? state.sessions.get(pane.sessionId) : null;
    bar.dataset.kind = pane.kind === 'file' ? 'file' : hub.isDesktopKind(pane.kind) ? pane.kind : session ? 'term' : 'empty';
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
    hub.activatePane(tabId, paneId, false);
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

// 窗格放大/还原(竖向空间不足时的快速聚焦)
export function togglePaneZoom(paneId, tabId) {
  const tab = hub.paneOwner(paneId, tabId);
  if (!tab) return;
  if (tab.zoomPaneId === paneId) tab.zoomPaneId = null;
  else {
    const pane = tab.panes.get(paneId);
    if (!pane?.sessionId && pane?.kind !== 'file' && !hub.isDesktopKind(pane?.kind)) return toast('空窗格无需放大', 'error');
    if (hub.leafCount(tab.layout) <= 1) return toast('当前只有一个窗格,无需放大', 'error');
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
    if (zoomed?.sessionId) hub.activateSession(zoomed.sessionId, { focus: false });
    else if (zoomed?.kind === 'file') hub.activateFilePane(tab.id, zoomed.id);
  }
}

// 监控已固定显示在状态栏(不再是终端区上方的独立条),既不占终端高度也无需自动隐藏。
// 保留空实现:调用点较多,删掉反而让"为什么这里不管监控"更难理解。
export function updateMonitorAutoHide() { /* no-op:见上 */ }

let workspaceLayoutFrame = null;

let lastWorkspaceSignature = null;

export function toggleTabTiling() {
  if (!state.tabs.size || (state.workspace?.mode !== 'tiled' && state.tabs.size < 2)) return false;
  state.workspace ||= { mode: 'single', layout: null, fits: true };
  state.workspace.mode = state.workspace.mode === 'tiled' ? 'single' : 'tiled';
  state.workspace.layout = null;
  lastWorkspaceSignature = null;
  renderLayout();
  hub.syncTabChrome();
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
  let fallbackTimer = null;
  const run = () => {
    if (fired) return;
    fired = true;
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    if (workspaceLayoutFrame !== null) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(workspaceLayoutFrame);
      workspaceLayoutFrame = null;
    }
    if (state.workspace?.mode === 'tiled') {
      const { width, height } = workspaceDimensions();
      const signature = workspaceSignature(state.tabs, width, height);
      if (signature !== lastWorkspaceSignature) renderLayout();
    }
    fitAllVisible();
    scheduleResizeSync();
  };
  workspaceLayoutFrame = requestAnimationFrame(run);
  fallbackTimer = setTimeout(run, 120);
}

/// #term-stack 与 #layout-root 共用一个 ResizeObserver:回调只触发上面的合帧
/// 调度(布局 + fit + 防抖 ssh:resize),不再在回调里同步再 fit 一次。
/// 面板/分屏拖拽期间挂起合帧调度,松手后经 resize-gate 统一收口一次。
export function bindWorkspaceResizeObserver(onResize = null) {
  if (typeof ResizeObserver !== 'function') return null;
  const flush = () => {
    scheduleWorkspaceLayout();
    onResize?.();
  };
  const observer = new ResizeObserver(() => {
    if (isLayoutResizing()) {
      scheduleAfterResize(flush);
      return;
    }
    flush();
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
    if (tab.zoomPaneId && hub.leafCount(tab.layout) <= 1) tab.zoomPaneId = null;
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
    hub.renderPickers(tab);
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
  hub.hideAllGhosts();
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
        document, activate: hub.activateTab, close: hub.closeTab, reorder: hub.reorderTabs,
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
  hub.updateWelcome();
  hub.notifyTerminalStateChange();
  // 可见性在此调用中变化(切标签 reparent/平铺重排):GL 上下文按需挂/卸，并立即提升新可见会话的待发输出与待补首帧。
  hub.syncWebglForVisibility();
  for (const s of visibleSessions()) flushSshData(s);
  if (typeof hub.syncFirstPaintForLayout === 'function') {
    hub.syncFirstPaintForLayout();
  } else {
    for (const s of state.sessions.values()) {
      if (s._needsFirstPaint && s.pane?.isConnected) hub.firstPaint?.(s);
    }
  }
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
    if (!hub.findLeafPath(tab.layout, s.paneId)) return false;
    const rect = s.pane.getBoundingClientRect?.();
    return !rect || (rect.width > 0 && rect.height > 0);
  });
}

export function attachDivider(div, node, aEl, bEl, wrap) {
  div.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const vertical = node.type === 'v';
    const rect = wrap.getBoundingClientRect();
    const rawAxis = vertical ? rect.height : rect.width;
    if (!(rawAxis > 0)) return;
    const span = Math.max(1, rawAxis - DIVIDER_SIZE);
    const amin = layoutMinSize(node.a), bmin = layoutMinSize(node.b);
    const low = (vertical ? amin.height : amin.width) / span;
    const high = 1 - (vertical ? bmin.height : bmin.width) / span;
    if (low > high) return; // Window shrank below capacity: do not worsen overflow.
    const divRect = div.getBoundingClientRect?.();
    const startRatio = node.ratio;
    let ghost = null;
    if (typeof document !== 'undefined' && document.body && typeof document.createElement === 'function') {
      ghost = document.createElement('div');
      ghost.className = 'pane-divider-ghost';
      ghost.setAttribute('aria-hidden', 'true');
      const initOffset = startRatio * span;
      if (vertical) {
        ghost.style.width = `${Math.round(rect.width)}px`;
        ghost.style.height = '2px';
        const y0 = divRect ? divRect.top + (divRect.height - 2) / 2 : rect.top + initOffset;
        ghost.style.transform = `translate3d(${Math.round(rect.left)}px, ${Math.round(y0)}px, 0)`;
      } else {
        ghost.style.width = '2px';
        ghost.style.height = `${Math.round(rect.height)}px`;
        const x0 = divRect ? divRect.left + (divRect.width - 2) / 2 : rect.left + initOffset;
        ghost.style.transform = `translate3d(${Math.round(x0)}px, ${Math.round(rect.top)}px, 0)`;
      }
      document.body.appendChild(ghost);
    }
    if (vertical) document.body?.classList?.add?.('resizing-v');
    beginLayoutResize();
    let rafId = null;
    let pendingPos = vertical ? e.clientY - rect.top : e.clientX - rect.left;
    let moved = false;
    let targetRatio = startRatio;
    const computeRatio = (pos) => Math.min(high, Math.max(low, (pos - DIVIDER_SIZE / 2) / span));
    const renderGhost = () => {
      targetRatio = computeRatio(pendingPos);
      if (!ghost) return;
      const offset = targetRatio * span + (DIVIDER_SIZE - 2) / 2;
      ghost.style.transform = vertical
        ? `translate3d(${Math.round(rect.left)}px, ${Math.round(rect.top + offset)}px, 0)`
        : `translate3d(${Math.round(rect.left + offset)}px, ${Math.round(rect.top)}px, 0)`;
    };
    const move = (ev) => {
      pendingPos = vertical ? ev.clientY - rect.top : ev.clientX - rect.left;
      moved = true;
      if (rafId == null) {
        rafId = requestAnimationFrame(() => {
          rafId = null;
          renderGhost();
        });
      }
    };
    let finished = false;
    const finish = (commit, ev) => {
      if (finished) return;
      finished = true;
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
      document.removeEventListener('keydown', onKeyDown);
      if (rafId != null) {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
        rafId = null;
      }
      ghost?.remove?.();
      ghost = null;
      if (commit && moved) {
        if (ev && typeof ev.clientX === 'number' && typeof ev.clientY === 'number') {
          pendingPos = vertical ? ev.clientY - rect.top : ev.clientX - rect.left;
        }
        const ratio = computeRatio(pendingPos);
        if (ratio !== startRatio) {
          node.ratio = ratio;
          aEl.style.flex = `0 0 calc(${ratio * 100}% - ${ratio * DIVIDER_SIZE}px)`;
          bEl.style.flex = `0 0 calc(${(1 - ratio) * 100}% - ${(1 - ratio) * DIVIDER_SIZE}px)`;
        }
      }
      document.body?.classList?.remove?.('resizing-v');
      endLayoutResize();
      if (commit && moved) {
        fitAllVisible();
        scheduleResizeSync(); // 拖拽结束后统一同步 PTY
      }
    };
    const up = (ev) => finish(true, ev);
    const onKeyDown = (ev) => {
      if (ev.key === 'Escape') {
        ev.preventDefault?.();
        finish(false, null);
      }
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
    document.addEventListener('keydown', onKeyDown);
  });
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
    hub.syncGhostPosition(s);
  }
  updateMonitorAutoHide();
}

export let resizeSyncTimer = null;

// 每个会话上一次已送达的 cols/rows:尺寸不变时跳过 IPC,拖拽/连续布局收敛
// 只会在静止 150ms 后发一次;重连/新建会话(connected)清掉记录强制同步一次。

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
      const prev = lastResize.get(s);
      if (prev && prev.cols === cols && prev.rows === rows) continue;
      lastResize.set(s, { cols, rows });
      api('ssh:resize', { sessionId: s.sessionId, cols, rows }).catch(() => {
        if (lastResize.get(s)?.cols === cols && lastResize.get(s)?.rows === rows) {
          lastResize.delete(s);
        }
      });
    }
  }, 150);
}

// 子模块调用表:注册本文件供其它子模块(与测试替身)调用的函数。
Object.assign(hub, {
  appendPaneButtons,
  appendRecordBadge,
  attachDivider,
  bindPaneToolbars,
  bindWorkspaceResizeObserver,
  fitAllVisible,
  layoutDimensions,
  makePaneEl,
  maxPaneCapacity,
  newPaneId,
  paneToolButton,
  renderLayout,
  renderTabLayout,
  resizeResizeSync,
  scheduleResizeSync,
  scheduleWorkspaceLayout,
  syncPaneButtons,
  togglePaneZoom,
  toggleTabTiling,
  updateMonitorAutoHide,
  visibleSessions,
  workspaceDimensions,
});
