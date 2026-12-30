// 终端域子模块:tabs
import { $, askPrompt, bindMenuButton, copyText, showCtxMenu, state, toast } from '../core.js';
import { prefersReducedMotion } from '../core/motion.js';
import { isLayoutResizing, scheduleAfterResize } from '../core/resize-gate.js';
import { focusState } from './shared-state.js';
import { icon } from '../../shared/icons.js';
import { ctxSections } from '../../shared/menu-spec.js';
import { commandMenuItem } from '../commands.js';
import { syncWorkspaceChrome } from '../terminal-workspace.js';
import { hostAddressLabel } from '../../shared/host-util.js';
import { RDP_COMBOS, rdpPanesIn, sendRdpCombo } from '../rdp.js';
import { MAC_VNC_SHORTCUTS, sendVncShortcut, vncPanesIn } from '../vnc.js';
import { startMouseDrag } from '../../shared/drag.js';
import { hub } from './hub.js';

// —— 标签页(E1):每个标签持有独立的布局树与窗格集合 ——
export function newTabId() { return 'tab-' + (++state.tabSeq); }

export function makeTab(tabId) {
  const el = document.createElement('div');
  el.className = 'tab';
  el.dataset.tab = tabId;
  el.innerHTML = `<span class="tab-dot connecting"></span><span class="tab-title">新标签</span><button class="tab-close" title="关闭标签">${icon('x')}</button>`;
  el.addEventListener('click', (e) => {
    if (e.target.classList.contains('tab-close')) return;
    hub.activateTab(tabId);
  });
  el.querySelector('.tab-close').addEventListener('click', (e) => {
    e.stopPropagation();
    hub.closeTab(tabId);
  });
  // 中键直接关闭(浏览器标签惯例);右键弹标签菜单。
  // 标签是多会话终端里除主机外最高频的操作对象,此前它没有任何右键动作,
  // 只有悬停才看得到的 ✕ —— 与终端/文件行已有右键菜单形成不对称。
  el.addEventListener('auxclick', (e) => {
    if (e.button === 1) { e.preventDefault(); hub.closeTab(tabId); }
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
  if (state.workspace?.mode === 'tiled') hub.scheduleWorkspaceLayout();
  return tab;
}

/// 新建一个空标签并给出窗格选择器。标签栏 ＋ / ⌘T / 标签右键菜单共用同一入口,
/// 此前这三处的逻辑在 entry.js 里抄了两遍。
export function newTabWithPicker() {
  const tab = createTab();
  hub.activateTab(tab.id);
  const paneId = hub.newPaneId();
  tab.layout = hub.leaf(paneId);
  tab.panes.set(paneId, { id: paneId, el: hub.makePaneEl(paneId), sessionId: null });
  hub.renderLayout();
  hub.updateWelcome();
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
  const anchorPane = tab.activePaneId || hub.firstLeafPaneId(tab.layout) || null;
  const layoutCtx = anchorPane ? { tabId, paneId: anchorPane } : { tabId };
  const layoutItems = [
    commandMenuItem('pane.reflow', { tabId }),
    commandMenuItem('workspace.tile'),
    commandMenuItem('pane.zoom', layoutCtx),
    ...(hub.desktopPanesIn(tab).length ? [{
      label: '新增远程桌面分屏',
      icon: 'monitor',
      tooltip: '在这个标签里再开一个远程桌面窗格',
      keywords: ['rdp', 'vnc', 'remote desktop', 'zmm', 'zhuomian'],
      disabled: !!hub.desktopPaneBlocker(tab.id, hub.desktopPanesIn(tab)[0].kind),
      run: () => hub.addDesktopPane(hub.desktopPanesIn(tab)[0].kind, null, tab.id, anchorPane),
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
      { label: '关闭标签', icon: 'x', danger: true, tooltip: '关闭这个标签及其全部窗格', keywords: ['close','gb','guanbi'], run: () => hub.closeTab(tabId) },
      { label: '关闭其他标签', icon: 'x', disabled: ids.length <= 1, tooltip: '只保留这个标签', keywords: ['close others','gbqt'], run: () => { for (const id of ids) if (id !== tabId) hub.closeTab(id); } },
      { label: '关闭右侧标签', icon: 'x', disabled: idx >= ids.length - 1, tooltip: '关闭这个标签右侧的全部标签', keywords: ['close right','gbyc'], run: () => { for (const id of ids.slice(idx + 1)) hub.closeTab(id); } },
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
  if (changed) focusState.revision++;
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
    if (strip.dataset) {
      delete strip.dataset.pill;
      delete strip.dataset.pillVisible;
    }
    return;
  }
  const x = typeof active.offsetLeft === 'number' ? active.offsetLeft : 0;
  const wasReady = strip.dataset?.pill === 'ready';
  strip.style.setProperty('--pill-x', x + 'px');
  strip.style.setProperty('--pill-w', w + 'px');
  strip.style.setProperty('--pill-o', '1');
  if (strip.dataset) strip.dataset.pillVisible = 'true';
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
      run: () => hub.activateTab(tab.id),
      action: {
        icon: 'x',
        title: '关闭标签',
        label: `关闭标签 ${title}`,
        run: async () => {
          await hub.closeTab(tab.id, { keepMenu: true });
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
  if (state.workspace?.mode === 'tiled') hub.renderLayout();
  return true;
}

// 标签条溢出观察器句柄:bindTabStrip 里显式保存,拆卡/测试可主动解绑。
let tabStripObservers = [];

export function disposeTabStripObservers() {
  for (const observer of tabStripObservers) {
    try { observer.disconnect(); } catch { /* ignore */ }
  }
  tabStripObservers = [];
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
          // 3. INVERT & 4. PLAY: 对发生位移的标签应用反向偏移与平滑过渡（减弱动态下跳过补间）
          const reduced = prefersReducedMotion();
          for (const other of others) {
            const oldLeft = firstPos.get(other);
            if (oldLeft === undefined) continue;
            const newRect = other.getBoundingClientRect?.();
            if (!newRect) continue;
            const dx = oldLeft - newRect.left;
            if (Math.abs(dx) > 0.5 && !reduced) {
              other.style.transition = 'none';
              other.style.transform = `translateX(${dx}px)`;
              if (typeof requestAnimationFrame === 'function') {
                requestAnimationFrame(() => {
                  other.style.transition = 'transform 0.16s cubic-bezier(0.2, 0, 0, 1)';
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
          hub.activateTab(tabEl.dataset.tab);
        }
        // 松开拖拽:悬浮卡片吸附 (Magnetic Snap) 到占位槽终点坐标；提前对齐药丸减少落位闪烁
        syncTabPill();
        const targetRect = typeof tabEl.getBoundingClientRect === 'function' ? tabEl.getBoundingClientRect() : null;
        const ghostRect = ghost && typeof ghost.getBoundingClientRect === 'function' ? ghost.getBoundingClientRect() : null;
        if (!prefersReducedMotion() && ghost && targetRect && ghostRect && typeof window !== 'undefined' && typeof ghost.addEventListener === 'function' && typeof requestAnimationFrame === 'function' && (Math.abs(targetRect.left - ghostRect.left) > 0.5 || Math.abs(targetRect.top - ghostRect.top) > 0.5)) {
          const dx = targetRect.left - ghostRect.left;
          const dy = targetRect.top - ghostRect.top;
          tabEl.classList.add('tab-snapping');
          ghost.style.transition = 'transform 0.16s cubic-bezier(0.2, 0, 0, 1)';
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
  // 尺寸变化(窗口/侧栏/右侧栏)与标签增删、标题变化都会改变是否溢出。
  // 句柄显式保存:重复 bind 先解绑旧观察器,避免热重载/重入后回调叠加。
  disposeTabStripObservers();
  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => {
      if (isLayoutResizing()) { scheduleAfterResize(syncTabOverflow); return; }
      syncTabOverflow();
    });
    ro.observe(strip);
    tabStripObservers.push(ro);
  }
  if (typeof MutationObserver !== 'undefined') {
    const mo = new MutationObserver(syncTabOverflow);
    mo.observe(strip, { childList: true, subtree: true, characterData: true });
    tabStripObservers.push(mo);
  }
  if (button) bindMenuButton(button, tabListItems, { label: '全部标签', alignRight: true, emptyText: '没有打开的标签' });
  syncTabOverflow();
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
    } else if (hub.desktopPanesIn(tab).length) {
      // 桌面标签没有 SSH 会话:标题与状态点由第一个桌面窗格代言
      const pane = hub.desktopPanesIn(tab)[0];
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

// 子模块调用表:注册本文件供其它子模块(与测试替身)调用的函数。
Object.assign(hub, {
  bindTabStrip,
  createTab,
  makeTab,
  newTabId,
  newTabWithPicker,
  notifyTerminalStateChange,
  openTabCtxMenu,
  openTabList,
  renameTab,
  reorderTabs,
  revealActiveTab,
  setActiveTabId,
  syncTabChrome,
  syncTabOverflow,
  syncTabPill,
  tabListItems,
  disposeTabStripObservers,
  tabListRefreshItems,
});
