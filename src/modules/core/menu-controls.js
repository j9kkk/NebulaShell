// 菜单按钮绑定、全局菜单收起与 DOM 外链拦截。
import { $ } from './base.js';
import { closeCtxMenu, showCtxMenu } from './ctx-menu.js';
import { openExternalLink } from './modal-dialogs.js';

export function bindMenuButton(button, items, opts = {}) {
  button.setAttribute('aria-haspopup', 'menu');
  button.setAttribute('aria-expanded', 'false');
  let opener = null;
  const captureOpener = () => {
    const active = document.activeElement;
    if (active && active !== button && active !== document.body && active.isConnected
      && (!opts.ignoreFocusClosest || !active.closest?.(opts.ignoreFocusClosest))) return active;
    return document.querySelector('.term-pane.focused .xterm-helper-textarea');
  };
  button.addEventListener('mousedown', (event) => {
    if (opts.stopPropagation) event.stopPropagation();
    const menu = $('#ctx-menu');
    const isOpen = !!menu && !menu.classList.contains('hidden') && menu._trigger === button;
    const justClosed = !!menu && menu._closedTrigger === button && performance.now() - (menu._closedAt || 0) < 300;
    if (!isOpen && !justClosed) opener = captureOpener() ?? null;
  });
  const returnTarget = () => {
    if (opts.preferTerminalFocus) {
      const prior = opener;
      if (prior && prior !== button && prior !== document.body && prior.isConnected) return prior;
      return document.querySelector('.term-pane.focused .xterm-helper-textarea') || button;
    }
    const prior = opener;
    opener = null;
    if (prior === null) return button;
    if (prior && prior !== button && prior !== document.body && prior.isConnected) return prior;
    return document.querySelector('.term-pane.focused .xterm-helper-textarea') || button;
  };
  const open = (event) => {
    if (opts.stopPropagation && event) event.stopPropagation();
    const menu = $('#ctx-menu');
    // 刚被同一个按钮的 mousedown 关掉:这次点击是"收起",不再打开
    if (menu?._closedTrigger === button && performance.now() - (menu._closedAt || 0) < 300) {
      if (opts.preferTerminalFocus) opener?.focus?.();
      return;
    }
    if (menu && !menu.classList.contains('hidden') && menu._trigger === button) { closeCtxMenu(); return; }
    if (opts.preferTerminalFocus && (!opener || !opener.isConnected)) opener = captureOpener();
    const back = returnTarget();
    const r = button.getBoundingClientRect();
    showCtxMenu(opts.alignRight ? r.right : r.left, r.bottom + 4, items(), {
      trigger: button, label: opts.label, returnFocus: back, emptyText: opts.emptyText,
    });
    if (!menu || menu.classList.contains('hidden') || menu._trigger !== button) return;
    // 用 offsetHeight/offsetWidth(布局尺寸)而非 getBoundingClientRect:菜单弹出时挂着
    // pop-in 动画(scale 0.98 + translateY(-6px)),首帧 rect 会被 transform 缩小/上移,
    // 拿它算翻转与右对齐会偏几个 px(实测底边只抬高 1.6px、右缘越出按钮 5px)。
    const menuH = menu.offsetHeight;
    const menuW = menu.offsetWidth;
    const placement = opts.placement === 'top' || opts.placement === 'bottom' ? opts.placement : 'auto';
    const spaceBelow = window.innerHeight - r.bottom - 4;
    menu._anchorBottom = null;
    if (placement === 'top' || (placement === 'auto' && spaceBelow < menuH + 8)) {
      const bar = button.closest?.('#statusbar');
      const barTop = bar && bar.getClientRects().length ? bar.getBoundingClientRect().top : r.top;
      // 锁底边锚点:后续高度变化(.menu-reason 提示栏、过滤重建行)由 reflowAnchoredMenu 往上生长
      menu._anchorBottom = barTop - 6;
      // 同时锁宽:固定定位元素按 left 后的剩余宽度 shrink-to-fit,原因栏文案更长时
      // 面板会被撑宽,而宽度重算会延后一两帧才生效,高度跟着换行变化导致底边半帧错位。
      // 锁宽后原因栏只在原宽度内换行,高度变化同步生效,底边与右缘都稳。
      menu.style.width = `${menuW}px`;
      menu.style.top = `${Math.max(8, Math.round(menu._anchorBottom - menuH))}px`;
    }
    if (opts.alignRight) {
      menu.style.left = `${Math.max(8, Math.min(r.right - menuW, window.innerWidth - menuW - 8))}px`;
    }
  };
  button.addEventListener('click', open);
  button.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowDown') return;
    event.preventDefault();
    if (opts.preferTerminalFocus) {
      const menu = $('#ctx-menu');
      if (!menu || menu.classList.contains('hidden') || menu._trigger !== button) opener = captureOpener();
    }
    open();
  });
}

/// 全局右键菜单的收起逻辑:点击别处/滚动/失焦/缩放都收起。
/// 只绑定一次(entry 启动时调用)。
export function bindCtxMenuDismiss() {
  if (bindCtxMenuDismiss._bound) return;
  bindCtxMenuDismiss._bound = true;
  window.addEventListener('mousedown', (e) => {
    const menu = $('#ctx-menu');
    if (!menu || menu.classList.contains('hidden') || e.target.closest('#ctx-menu, #ctx-sub')) return;
    const trigger = menu._trigger;
    closeCtxMenu(false);
    // 只有按下引起的关闭才记下:紧随其后落在同一按钮上的 click 是"收起",不再打开。
    // Esc、键盘切换菜单等关闭不记,之后立刻重新打开不受影响。
    if (trigger) {
      menu._closedTrigger = trigger;
      menu._closedAt = performance.now();
    }
  }, true);
  window.addEventListener('resize', closeCtxMenu);
  window.addEventListener('blur', closeCtxMenu);
  document.addEventListener('scroll', (event) => {
    const target = event.target;
    if (target?.closest?.('#ctx-menu, #ctx-sub')) return;
    // 标签条滚动/重排不关锚在「全部标签」按钮上的下拉:关闭标签会收缩 scrollWidth
    // 并触发异步 scroll,不豁免会把刚原地刷新的列表误关掉。菜单锚点是固定的按钮,
    // 不受标签条滚动影响;其它滚动仍按原规则收起菜单。
    const m = $('#ctx-menu');
    if (m?._trigger?.id === 'btn-tab-list' && target?.closest?.('#tabs')) return;
    closeCtxMenu();
  }, true);
}

/// 顺手拦下 DOM 里所有外链(<a data-external>,即 Markdown 渲染出来的链接)。
/// 不拦的话 WebView 会把整页导航到目标站点 —— 应用本身就被替掉了。
/// 捕获阶段处理,先于任何局部 click 逻辑。
export function bindExternalLinks() {
  if (bindExternalLinks._bound) return;
  bindExternalLinks._bound = true;
  document.addEventListener('click', (event) => {
    const link = event.target.closest?.('a[data-external]');
    if (!link) return;
    event.preventDefault();
    openExternalLink(link.getAttribute('href'));
  }, true);
}
