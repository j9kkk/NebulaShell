// 通用右键/下拉菜单：行渲染、键盘导航、子菜单、筛选与锚定。
import { $, toast } from './base.js';
import { bindGlideHighlight } from './glide.js';
import { cancelExitTransition, isSurfaceOpen, runExitTransition } from './motion.js';
import { topModal } from './modal-registry.js';
import { closeAllOverlays, overlaysContaining } from '../overlay-manager.js';
import { icon } from '../../shared/icons.js';
import { isImeKeydown } from '../../shared/ime.js';
import {
  JUMP_BUFFER_RESET_MS,
  collapseMenuSeparators,
  filterMenuItems,
  findJumpTarget,
  isMenuSeparator,
  nextJumpBuffer,
  shouldShowMenuFilter,
  visibleMenuCount,
} from '../../shared/menu-filter.js';

/* ---------------- 右键菜单(通用浮层) ----------------
   放在 core 而不是 entry:文件面板也要用它(下载/重命名/删除挪进右键菜单),
   而 entry 已经依赖 sftp —— 若把菜单留在 entry,文件面板就得反向依赖它,
   绕成一个环。 */

const bindMenuGlide = (host) => bindGlideHighlight(host, {
  itemSelector: '.ctx-item:not([aria-disabled="true"])',
  excludeSelector: '[aria-disabled="true"], :disabled, .ctx-sep',
  trackFocus: true,
  instantHover: true,
});

/// 菜单项是否不可用:菜单里用 aria-disabled(保持可聚焦),也兼容原生 disabled。
export const isMenuItemDisabled = (item) => !!item && (item.disabled || item.getAttribute('aria-disabled') === 'true');

/// 上翻锚定的菜单(状态栏「更多操作」这类)底边必须钉在 _anchorBottom 上:悬停禁用项
/// 加出 .menu-reason、过滤重建行导致高度变化时向上生长,不允许向下撑开盖住
/// 锚点下方的状态栏或溢出视口下缘。
function reflowAnchoredMenu(menu) {
  if (!isSurfaceOpen(menu)) return;
  if (typeof menu._anchorBottom !== 'number') return;
  menu.style.top = `${Math.max(8, Math.round(menu._anchorBottom - menu.offsetHeight))}px`;
}

/// 菜单底部的禁用原因:焦点或鼠标停在禁用项上时显示。原因取自
/// aria-description(命令注册表与右键菜单都写在这里),读屏已从菜单项本身
/// 读到,所以这一行对读屏隐藏。右键菜单每次重建内容,这里按需重新创建。
export function showMenuReason(menu, item) {
  const text = isMenuItemDisabled(item) ? item.getAttribute('aria-description') || '' : '';
  let footer = menu.querySelector('.menu-reason');
  if (!footer && text) {
    footer = document.createElement('div');
    footer.className = 'menu-reason hidden';
    footer.setAttribute('aria-hidden', 'true');
    menu.appendChild(footer);
  }
  if (footer) {
    footer.textContent = text;
    footer.classList.toggle('hidden', !text);
  }
  reflowAnchoredMenu(menu);
}

/// 菜单面板里当前可见的行(过滤后只剩命中项;空态没有任何行)。
function menuSurfaceRows(menu) {
  return [...menu.querySelectorAll('.menu-items-host .ctx-item')]
    .filter((el) => el.getClientRects().length && !el.closest('.hidden'));
}

/// 聚焦菜单面板首个可用行（仅看可见的 .ctx-item，避免先落到禁用行的行尾次操作按钮）；
/// 若全部行均禁用则回落到首行，空态时再回落到面板内按钮。
function focusFirstMenuRow(menu) {
  if (!menu) return null;
  const rows = menuSurfaceRows(menu);
  const target = rows.find((row) => !isMenuItemDisabled(row))
    || rows[0]
    || menu.querySelector('button:not([aria-disabled="true"])')
    || menu.querySelector('button');
  target?.focus?.();
  return target || null;
}

/// 进入父项对应的二级子菜单：已为该父项展开时直接送焦点进入首个可用子项，绝不折叠关闭。
function enterSubmenuForParent(parent) {
  if (!parent || isMenuItemDisabled(parent) || !parent._submenuItems) return false;
  const sub = $('#ctx-sub');
  if (isSurfaceOpen(sub) && sub._parent === parent) {
    focusFirstMenuRow(sub);
  } else {
    openCtxSubmenu(parent, parent._submenuItems);
  }
  return true;
}

/// 菜单键盘:由 document 捕获阶段接管,而不是挂在菜单元素上 —— 焦点掉到
/// body 时(点了组标题等),挂在菜单上的监听就收不到按键,Esc 和方向键全失效。
/// 只在菜单可见、且焦点在菜单内或无处可落(body)时生效。
/// 一级 #ctx-menu 与二级 #ctx-sub 共用这一套(二级不再逐行挂 keydown)。
export function bindMenuKeyboard(menu, close, back = null) {
  menu.setAttribute('role', 'menu');
  document.addEventListener('keydown', (event) => {
    if (isImeKeydown(event)) return;
    if (!isSurfaceOpen(menu)) return;
    const active = document.activeElement;
    // 当一级菜单展开二级子菜单且无项聚焦（焦点落回 body）时，将键盘事件让权给 #ctx-sub
    // （依赖 #ctx-menu 早于 #ctx-sub 注册 document 捕获监听的顺序）；
    // 例外：此时悬停在父项上按 ArrowRight / Enter 应将焦点送入已展开的二级子菜单，其余键（含 Escape）仍交 #ctx-sub。
    if (menu.id === 'ctx-menu' && (!active || active === document.body) && isSurfaceOpen($('#ctx-sub'))) {
      if (event.key === 'ArrowRight' || event.key === 'Enter') {
        const hovered = typeof menu._glide?.currentItem === 'function' ? menu._glide.currentItem() : menu._hoverItem;
        const parent = hovered?.closest?.('.ctx-parent');
        if (parent && !isMenuItemDisabled(parent) && parent._submenuItems) {
          event.preventDefault(); event.stopPropagation();
          enterSubmenuForParent(parent);
          return;
        }
      }
      return;
    }
    if (active && active !== document.body && !menu.contains(active)) return;
    // 过滤框里的按键归输入框自己:Home/End 是移光标,↑/↓/Enter/Esc 由 buildFilterBar
    // 的 input 监听处理。捕获阶段抢先改焦点,输入框上那段监听就永远是死代码。
    if (active?.tagName === 'INPUT') return;
    const rows = menuSurfaceRows(menu);
    const filterInput = menu.querySelector('.menu-filter-input');
    const index = rows.indexOf(active);
    const hoverTarget = typeof menu._glide?.currentItem === 'function' ? menu._glide.currentItem() : menu._hoverItem;
    const hoverIdx = hoverTarget ? rows.indexOf(hoverTarget) : -1;
    const baseIndex = index >= 0 ? index : hoverIdx;
    let next = null;
    if (event.key === 'ArrowDown') {
      if (rows.length) next = baseIndex < 0 ? rows[0] : rows[(baseIndex + 1) % rows.length];
    }
    // 过滤框在场时,首行按 ↑ 回到搜索框(↑/↓ 在「搜索框 ↔ 命中项」之间无缝来回);
    // 焦点掉到 body 且无悬停项时同样先回搜索框,没有搜索框才落到末行
    if (event.key === 'ArrowUp') {
      if (filterInput && baseIndex <= 0) next = filterInput;
      else if (rows.length) next = baseIndex < 0 ? rows.at(-1) : rows[(baseIndex - 1 + rows.length) % rows.length];
    }
    if (event.key === 'Home' && rows.length) next = rows[0];
    if (event.key === 'End' && rows.length) next = rows.at(-1);
    if (next) {
      event.preventDefault(); event.stopPropagation();
      menu._hoverItem = null;
      next.focus();
      next.scrollIntoView?.({ block: 'nearest' });
      showMenuReason(menu, next === filterInput ? null : next);
      return;
    }
    const noItemFocus = !active || active === document.body;
    if (event.key === 'Enter' && noItemFocus && hoverIdx >= 0) {
      const hovered = rows[hoverIdx];
      event.preventDefault(); event.stopPropagation();
      if (hovered.classList?.contains?.('ctx-parent') && hovered._submenuItems) {
        enterSubmenuForParent(hovered);
      } else if (!isMenuItemDisabled(hovered)) {
        hovered.click();
      }
      return;
    }
    // Esc 两段式:有搜索词先清空(菜单留着),再按一次才关;Tab 照旧直接关
    if (event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation();
      if (!clearMenuFilter(menu)) close();
      return;
    }
    if (event.key === 'Tab') { event.preventDefault(); event.stopPropagation(); closeCtxMenu(); return; }
    if (event.key === 'ArrowLeft' && back) { event.preventDefault(); event.stopPropagation(); back(); }
    // → 展开二级(标签右键的「分屏与布局」与非 macOS Logo 主菜单):焦点或悬停停在父项上时生效
    if (event.key === 'ArrowRight') {
      const parent = (active?.closest?.('.ctx-parent')) || (noItemFocus ? hoverTarget?.closest?.('.ctx-parent') : null);
      if (parent && !isMenuItemDisabled(parent) && parent._submenuItems) {
        event.preventDefault(); event.stopPropagation();
        enterSubmenuForParent(parent);
      }
      return;
    }
    // 首字母 / 连续键入跳转:焦点在搜索框里时字符归输入框(上面已放行),这里只接管
    // 菜单行上的键入。600ms 内的连击拼成一个词(如 k → kl → klz),命中即聚焦并滚动到可视区。
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (typeof event.key !== 'string' || event.key.length !== 1 || event.key === ' ') return;
    if (!rows.length) return;
    const now = performance.now();
    const buffer = nextJumpBuffer(menu._jumpBuffer || '', event.key, now, menu._jumpAt || 0);
    menu._jumpBuffer = buffer;
    menu._jumpAt = now;
    clearTimeout(menu._jumpTimer);
    menu._jumpTimer = setTimeout(() => { menu._jumpBuffer = ''; }, JUMP_BUFFER_RESET_MS);
    const target = findJumpTarget(rows.map((el) => el._menuItem), buffer, rows.indexOf(active));
    if (target < 0) return;
    event.preventDefault(); event.stopPropagation();
    const hit = rows[target];
    hit.focus();
    hit.scrollIntoView({ block: 'nearest' });
    showMenuReason(menu, hit);
  }, true);
  // 放行按钮与可编辑控件本身（避免阻断原生聚焦/光标定位）；
  // 点击 .menu-filter 容器空白或放大镜图标时阻止失焦并主动聚焦搜索框；
  // 其余点组标题、分隔线、空白处仍 preventDefault，防焦点掉到 body。
  menu.addEventListener('mousedown', (event) => {
    if (event.target?.closest?.('button, input, textarea, select, [contenteditable="true"]')) return;
    event.preventDefault();
    if (event.target?.closest?.('.menu-filter')) {
      menu.querySelector('.menu-filter-input')?.focus();
    }
  });
  menu.addEventListener('focusin', (event) => {
    menu._hoverItem = null;
    showMenuReason(menu, event.target.closest?.('button'));
  });
  // 上翻锚定的菜单(状态栏「更多操作」)悬停禁用项加出原因栏时会向上生长,行整体上移;
  // 浏览器随后会在鼠标没动的情况下对新落点补发 mouseover。照单全收会让菜单在
  // 「长高 → 指针落到下一行 → 原因变短 → 缩回 → 指针又回到原行」之间逐帧抖动。
  // 只认真正移动过指针的 mouseover(坐标与上一次 mousemove 不同),合成边界事件忽略;
  // 指针一动立刻恢复跟随。鼠标离开菜单时清空坐标,下次进入照常生效。
  let pointerX = NaN;
  let pointerY = NaN;
  menu.addEventListener('mousemove', (event) => { pointerX = event.clientX; pointerY = event.clientY; });
  menu.addEventListener('mouseover', (event) => {
    const rowItem = event.target.closest?.('.menu-items-host .ctx-item');
    const usableRow = rowItem && !isMenuItemDisabled(rowItem) ? rowItem : null;
    menu._hoverItem = usableRow;
    // 滑块高亮随悬停移到新可用行时（含布局位移导致的同坐标边界事件），同步清掉其他 .ctx-item 上的残留焦点，
    // 避免高亮与 DOM 焦点分裂；绝不 blur 顶部搜索框 .menu-filter-input。
    if (usableRow && document.activeElement && menu.contains(document.activeElement)
      && document.activeElement.classList?.contains?.('ctx-item') && document.activeElement !== usableRow) {
      document.activeElement.blur?.();
    }
    if (event.clientX === pointerX && event.clientY === pointerY) return;
    const item = event.target.closest?.('button');
    if (item) showMenuReason(menu, item);
  });
  menu.addEventListener('mouseleave', () => {
    pointerX = NaN; pointerY = NaN;
    menu._hoverItem = null;
    showMenuReason(menu, menu.contains(document.activeElement) ? document.activeElement : null);
  });
}

/// restore === false:关闭但不挪焦点(按在菜单外、或开新菜单前先关旧的)。
export function closeCtxMenu(restore = true, immediate = false, meta = null) {
  const m = $('#ctx-menu');
  const inSub = !!$('#ctx-sub')?.contains?.(document.activeElement);
  closeCtxSubmenu(false, immediate);
  if (!isSurfaceOpen(m)) {
    if (immediate && m?._closing) { cancelExitTransition(m); m._closing = false; m.classList.add('hidden'); }
    return;
  }
  // 焦点在主菜单、二级子菜单或掉到 body(点了分隔线、组标题)都算还在菜单上,关闭后还给打开前的位置
  const focused = m.contains(document.activeElement) || inSub || document.activeElement === document.body;
  const trigger = m._trigger;
  m._trigger = null;
  m._anchorBottom = null;
  m._hoverItem = null;
  m._glide?.hide();
  if (trigger) trigger.setAttribute('aria-expanded', 'false');
  // 关闭钩子:菜单的宿主(如抽屉里那行)要靠它复位 hover/焦点留下的临时样式。
  // 不管怎么关(选中项、点外、Esc)都要走到这里。
  const onClose = m._onClose;
  m._onClose = null;
  if (onClose) { try { onClose(meta || { selected: false }); } catch { /* 复位失败不影响菜单关闭 */ } }
  if (restore && focused && m._returnFocus?.isConnected) m._returnFocus.focus();
  if (immediate) { cancelExitTransition(m); m._closing = false; m.classList.add('hidden'); return; }
  m._closing = true;
  runExitTransition(m, 'is-closing', () => { m._closing = false; m.classList.add('hidden'); });
}

/* ---------------- 二级菜单(标签右键的「分屏与布局 ▸」这类) ----------------
   同一个 #ctx-menu 里只放一级;二级是 body 下的 #ctx-sub,由父项 hover / →
   / Enter / 点击打开,←/Esc 收起并回到父项。只做一层 —— 菜单再深没人读得动,
   showCtxMenu 遇到 submenu 里的 submenu 会当普通项忽略。 */
function ctxSubEl() {
  let sub = $('#ctx-sub');
  if (!sub) {
    sub = document.createElement('div');
    sub.id = 'ctx-sub';
    sub.className = 'hidden';
    sub.setAttribute('role', 'menu');
    (document.body || document.documentElement).appendChild(sub);
  }
  return sub;
}

const SUBMENU_CLOSE_DELAY_MS = 180;

function clearSubmenuCloseTimer(menu) {
  if (menu?._subCloseTimer) {
    clearTimeout(menu._subCloseTimer);
    menu._subCloseTimer = null;
  }
}

/// 简易安全三角判定：当前指针从 (px, py) 朝向子菜单 #ctx-sub 侧边移动且落在
/// 起点到子菜单上下内角构成的三角形内时，判定用户正在斜向移入子菜单，暂缓关闭。
function isMovingTowardSubmenu(prevX, prevY, currX, currY, sub) {
  if (!Number.isFinite(prevX) || !Number.isFinite(prevY)) return false;
  if (!Number.isFinite(currX) || !Number.isFinite(currY)) return false;
  const r = sub?.getBoundingClientRect?.();
  if (!r || !(r.width > 0 && r.height > 0)) return false;
  const subOnRight = r.left >= prevX;
  if (subOnRight ? currX <= prevX : currX >= prevX) return false;
  const edgeX = subOnRight ? r.left : r.right;
  const topY = r.top - 6;
  const botY = r.bottom + 6;
  const dx = edgeX - prevX;
  if (Math.abs(dx) < 1) return false;
  const t = (currX - prevX) / dx;
  if (t <= 0 || t > 1.05) return false;
  const minY = prevY + (topY - prevY) * t;
  const maxY = prevY + (botY - prevY) * t;
  return currY >= Math.min(minY, maxY) && currY <= Math.max(minY, maxY);
}

export function closeCtxSubmenu(restore = true, immediate = false) {
  clearSubmenuCloseTimer($('#ctx-menu'));
  const sub = $('#ctx-sub');
  if (!isSurfaceOpen(sub)) {
    if (immediate && sub?._closing) { cancelExitTransition(sub); sub._closing = false; sub.classList.add('hidden'); }
    return;
  }
  const parent = sub._parent;
  sub._parent = null;
  sub._hoverItem = null;
  sub._glide?.hide();
  if (parent) parent.setAttribute('aria-expanded', 'false');
  if (restore && parent?.isConnected) parent.focus();
  if (immediate) { cancelExitTransition(sub); sub._closing = false; sub.classList.add('hidden'); return; }
  sub._closing = true;
  runExitTransition(sub, 'is-closing', () => { sub._closing = false; sub.classList.add('hidden'); });
}

function openCtxSubmenu(parent, items, { focus = true } = {}) {
  clearSubmenuCloseTimer($('#ctx-menu'));
  const sub = ctxSubEl();
  if (!sub._enterGuardBound) {
    sub._enterGuardBound = true;
    sub.addEventListener('mouseenter', () => clearSubmenuCloseTimer($('#ctx-menu')));
  }
  cancelExitTransition(sub);
  sub._closing = false;
  if (sub._parent && sub._parent !== parent) sub._parent.setAttribute('aria-expanded', 'false');
  sub._parent = parent;
  parent.setAttribute('aria-expanded', 'true');
  sub.style.zIndex = String((Number($('#ctx-menu')?.style.zIndex) || 600) + 1);
  // 二级与一级共用同一套三列行渲染:图标槽/标签/快捷键或 ›,以及分隔线折叠
  sub._menuItems = items || [];
  sub._menuHasChecks = sub._menuItems.some((it) => it && !isMenuSeparator(it) && it.checked !== undefined);
  sub._filterQuery = '';
  // 每次展开都重置首字母缓冲:子菜单是瞬态面板,不继承上一次展开的键入
  sub._jumpBuffer = '';
  sub._jumpAt = 0;
  // 二级菜单与一级同一套能力:M1 SPEC F1 的 10 项子菜单同样需要 > 8 项过滤框
  // 与首字母跳转;键盘接管也统一交给 bindMenuKeyboard(捕获阶段),不再逐行挂监听
  if (!sub._keyboardBound) {
    sub._keyboardBound = true;
    bindMenuKeyboard(sub, () => closeCtxSubmenu(true), () => closeCtxSubmenu(true));
  }
  sub._searchable = shouldShowMenuFilter(visibleMenuCount(sub._menuItems));
  sub._glide?.destroy();
  sub._glide = null;
  sub.innerHTML = '';
  if (sub._searchable) sub.appendChild(buildFilterBar(sub, () => closeCtxSubmenu(true)));
  sub._rowsHost = document.createElement('div');
  sub._rowsHost.className = 'menu-items-host';
  sub.appendChild(sub._rowsHost);
  sub._glide = bindMenuGlide(sub._rowsHost);
  renderMenuRows(sub);
  sub.classList.remove('hidden');
  // 贴着父项右侧;右边放不下就翻到左侧。
  // 用布局坐标(style.left/top + offsetWidth/offsetTop)而非 getBoundingClientRect(),
  // 避免一级菜单 pop-in 动画(scale/translateY)尚未结束时算偏导致子菜单顶边错位。
  const menu = $('#ctx-menu');
  const pr = parent.getBoundingClientRect();
  const mr = menu?.getBoundingClientRect();
  const sr = sub.getBoundingClientRect();
  const menuLeft = menu && menu.style.left ? parseFloat(menu.style.left) : (mr ? mr.left : pr.left);
  const menuTop = menu && menu.style.top ? parseFloat(menu.style.top) : (mr ? mr.top : pr.top);
  const menuRight = menu && menu.offsetWidth ? menuLeft + menu.offsetWidth : (mr ? mr.right : pr.right);
  const preferred = menuRight + 3;
  const left = preferred + sr.width > window.innerWidth - 8
    ? Math.max(8, menuLeft - sr.width - 3)
    : preferred;
  // 与父项对齐的是「第一行的行首」,不是面板外沿:一级与二级面板各有 1px border + 6px padding,
  // 用 offsetTop 与 clientTop 计算,保证第 0 项与父菜单顶边严丝合缝对齐(永不侵入标题栏)。
  // .menu-items-host 挂 .nb-glide-host (position: relative) 后,parent.offsetTop 相对它计起,补回宿主相对菜单顶的偏移
  const hostOffset = parent.offsetParent === menu?._rowsHost ? (menu._rowsHost.offsetTop || 0) : 0;
  const parentTop = menu && typeof parent.offsetTop === 'number' && menu.offsetHeight
    ? menuTop + (menu.clientTop || 0) + hostOffset + parent.offsetTop - (menu.scrollTop || 0)
    : pr.top;
  const subPadTop = (sub.clientTop || 0) + 6;
  // 下界是 #titlebar 的底边:子菜单不得侵入顶层标题栏(鼠标/键盘都在标题栏下方的
  // 内容区里展开菜单),也不得超出视口下沿。
  const tb = $('#titlebar');
  const tbBottom = tb && tb.getClientRects().length ? tb.getBoundingClientRect().bottom : 0;
  const floor = Math.max(8, tbBottom + 2);
  const top = Math.max(floor, Math.min(parentTop - subPadTop, window.innerHeight - sr.height - 8));
  sub.style.left = `${Math.round(left)}px`;
  sub.style.top = `${Math.round(top)}px`;
  if (focus) focusFirstMenuRow(sub);
}

/// 在 (x, y) 弹出右键菜单。items 元素形如
/// { label, key?, disabled?, reason?, danger?, checked?, icon?, tooltip?, keywords?, accent?, group?, command?, run() }
/// 或字符串 '-' 表示分隔线。
/// reason 是禁用原因,显示在菜单底部;command 写进 data-command,供可达性测试读取;
/// checked 非 undefined 时是开关项(图标槽显示 ✓ 或图标上色)。icon 是 icons.js 的键名;
/// tooltip / keywords 供 title 提示与搜索、首字母跳转使用(M3 从命令注册表透传)。
/// opts.trigger:由按钮打开的下拉菜单(分屏下拉、主机管理),同步 aria-expanded;
/// opts.returnFocus:关闭后焦点的去处(缺省为打开前的焦点);
/// opts.searchable:'auto'(缺省,可见项 > 8 才显示过滤框)/ true / false。

/* ---------------- 三列菜单行 ---------------- */

const MENU_ICON_SIZE = 14;

function menuPart(btn, className, text) {
  const span = document.createElement('span');
  span.className = className;
  if (text !== undefined) span.textContent = text;
  btn.appendChild(span);
  return span;
}

/// 一行 = ①图标/勾选槽(固定 18px) ②标签(弹性,单行省略) ③快捷键或 ›(右对齐)。
/// 槽恒定存在:有没有图标、是不是开关项都不影响标签左缘 —— 旧版按 hasChecks
/// 条件插入 .ctx-check,有勾选的菜单与无勾选的菜单会错开一列(1.9px 误差的来源)。
function menuRowNode(it, { hasChecks }) {
  const btn = document.createElement('button');
  btn.className = `ctx-item${it.danger ? ' danger' : ''}${it.accent ? ' accent' : ''}`;
  // .ctx-check 是早期就存在的类名(可达性测试按它判断勾选列),这里作为别名保留
  const slot = menuPart(btn, `ctx-icon${hasChecks ? ' ctx-check' : ''}`);
  slot.setAttribute('aria-hidden', 'true');
  const glyph = it.icon ? icon(it.icon, { size: MENU_ICON_SIZE }) : (it.checked ? icon('check', { size: MENU_ICON_SIZE }) : '');
  if (glyph) slot.innerHTML = glyph;
  // 图标与开关同时在:图标用 accent2 上色表达激活,不再挤一个勾进 18px 槽;
  // 只有勾没有图标时,勾本身也走同一套上色(否则勾是 muted,看不出开着)
  if (it.checked) slot.classList.add('on');
  menuPart(btn, 'ctx-label', it.label || '');
  if (it.tooltip || it.title) btn.title = it.tooltip || it.title;
  if (it.checked !== undefined) {
    btn.setAttribute('role', 'menuitemcheckbox');
    btn.setAttribute('aria-checked', String(!!it.checked));
    btn.classList.toggle('active', !!it.checked);
  } else btn.setAttribute('role', 'menuitem');
  if (it.submenu) menuPart(btn, 'ctx-sub-arrow ctx-arrow', '›').setAttribute('aria-hidden', 'true');
  else {
    if (it.checked && it.icon) {
      const mark = menuPart(btn, 'ctx-check-mark');
      mark.setAttribute('aria-hidden', 'true');
      mark.innerHTML = icon('check', { size: 13 });
    }
    if (it.key) menuPart(btn, 'ctx-key ctx-shortcut', it.key);
  }
  if (it.command) btn.dataset.command = it.command;
  if (it.disabled) {
    btn.setAttribute('aria-disabled', 'true');
    if (it.reason) btn.setAttribute('aria-description', it.reason);
  }
  btn._menuItem = it;
  return btn;
}

function appendMenuEmpty(host, menu) {
  const wrap = document.createElement('div');
  wrap.className = 'menu-empty';
  const filtering = !!(menu && menu._filterQuery);
  const custom = menu && typeof menu._emptyText === 'string' && menu._emptyText ? menu._emptyText : '';
  if (!filtering && custom) {
    // 调用方知道这组菜单为什么空(如「没有打开的标签」),比通用文案准确
    menuPart(wrap, 'menu-empty-title', custom);
  } else if (!menu?._searchable) {
    // 没有搜索框的菜单不存在"关键词没匹配上":不能提示"清空搜索框"穿帮
    menuPart(wrap, 'menu-empty-title', '暂无可用项');
  } else {
    menuPart(wrap, 'menu-empty-title', '无匹配菜单项');
    menuPart(wrap, 'menu-empty-hint', '试试其它关键词,或清空搜索框');
  }
  host.appendChild(wrap);
}

/// 行的行为:父项只展开二级,叶子项执行后关菜单;二级菜单里的行自带方向键。
function bindMenuRow(btn, it, menu) {
  const inSub = menu.id === 'ctx-sub';
  if (it.submenu && !inSub) {
    btn.classList.add('ctx-parent');
    btn.setAttribute('aria-haspopup', 'menu');
    btn.setAttribute('aria-expanded', 'false');
    btn._submenuItems = it.submenu;
    const toggle = () => {
      if (it.disabled) return;
      if (btn.getAttribute('aria-expanded') === 'true') closeCtxSubmenu(true);
      else openCtxSubmenu(btn, it.submenu);
    };
    btn.addEventListener('mouseenter', () => {
      if (it.disabled) return;
      // 指针悬停到别的父项时清掉前一项 .ctx-item 上残留的键盘焦点环(绝不夺走顶部搜索框 .menu-filter-input 焦点)
      if (menu.contains(document.activeElement)
        && document.activeElement.classList?.contains?.('ctx-item')
        && document.activeElement !== btn) document.activeElement.blur?.();
      if (btn.getAttribute('aria-expanded') !== 'true') openCtxSubmenu(btn, it.submenu, { focus: false });
    });
    btn.addEventListener('click', (event) => { event.stopPropagation(); toggle(); });
    return;
  }
  btn.addEventListener('click', () => {
    if (isMenuItemDisabled(btn)) return;
    closeCtxMenu(true, false, { selected: true });
    Promise.resolve().then(() => it.run?.()).catch((error) => toast(error.message || '操作失败', 'error'));
  });
  // 二级菜单的方向键 / Esc / ← 与首字母跳转不再逐行挂 keydown:bindMenuKeyboard 在
  // document 捕获阶段就吃掉了这些键,行级监听永远收不到,留着只是死代码。
}

/// 行尾可选次操作钮(it.action = { icon?, label, title?, run }):与主行按钮并列放在
/// .ctx-row 里,绝不嵌套 <button>(嵌套按钮点击语义与焦点会打架)。点击只执行
/// action.run() 而不触发主行 run;run() 返回新的 items 数组时原地刷新剩余行,
/// 返回 null/空数组(或主行动作已把菜单关掉)时优雅收口。
function menuRowWithAction(btn, it, menu) {
  if (!it.action) return btn;
  const row = document.createElement('div');
  row.className = 'ctx-row';
  row.setAttribute('role', 'none');
  row.appendChild(btn);
  const action = document.createElement('button');
  action.type = 'button';
  action.className = 'ctx-row-action';
  action.setAttribute('aria-label', it.action.label || it.action.title || '操作');
  if (it.action.title) action.title = it.action.title;
  if (it.action.icon) action.innerHTML = icon(it.action.icon, { size: 12 });
  else action.textContent = '×';
  action.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    // 刷新会重建行:记住被点行在可聚焦行里的序号与菜单滚动位置,
    // 重建后落焦到原序号(删末尾则退到前一项)并用 preventScroll 保住视口。
    const prevScroll = Number(menu.scrollTop) || 0;
    const itemButtons = [...menu.querySelectorAll('.menu-items-host .ctx-item')];
    const removedIndex = Math.max(0, itemButtons.indexOf(btn));
    Promise.resolve()
      .then(() => it.action.run?.())
      .then((nextItems) => {
        if (!isSurfaceOpen(menu)) return;
        if (Array.isArray(nextItems) && nextItems.length) {
          menu._menuItems = nextItems;
          menu._menuHasChecks = nextItems.some((x) => x && !isMenuSeparator(x) && x.checked !== undefined);
          renderMenuRows(menu);
          menu.scrollTop = prevScroll;
          const nextItemsEls = [...menu.querySelectorAll('.menu-items-host .ctx-item')];
          const usable = nextItemsEls.filter((el) => el.getAttribute('aria-disabled') !== 'true');
          const target = usable[Math.min(removedIndex, usable.length - 1)]
            || nextItemsEls[0]
            || menu.querySelector('.menu-items-host .ctx-row-action');
          target?.focus?.({ preventScroll: true });
          menu.scrollTop = prevScroll;
        } else {
          closeCtxMenu();
        }
      })
      .catch((error) => toast(error.message || '操作失败', 'error'));
  });
  row.appendChild(action);
  return row;
}

/// 按当前过滤词重建行列表:分隔线折叠、空组省略、无命中时给空状态。
function renderMenuRows(menu) {
  const host = menu._rowsHost;
  if (!host) return;
  // 过滤会重建行:已展开的二级菜单挂在一个可能被筛掉的父项上,先收起再重建,
  // 否则会留下一个没有归属的孤儿浮层(R1 实测:展开子菜单后过滤父菜单)。
  menu._hoverItem = null;
  if (menu.id === 'ctx-menu') closeCtxSubmenu(false, true);
  host.innerHTML = '';
  const entries = collapseMenuSeparators(filterMenuItems(menu._menuItems || [], menu._filterQuery || ''));
  for (const it of entries) {
    if (isMenuSeparator(it)) {
      const sep = document.createElement('div');
      sep.className = 'ctx-sep';
      host.appendChild(sep);
      continue;
    }
    const btn = menuRowNode(it, { hasChecks: !!menu._menuHasChecks });
    bindMenuRow(btn, it, menu);
    host.appendChild(menuRowWithAction(btn, it, menu));
  }
  if (!entries.length) appendMenuEmpty(host, menu);
  menu._glide?.sync();
  showMenuReason(menu, host.querySelector('.ctx-item'));
}

/// 清空过滤词(不关菜单)。返回是否真的清掉了内容,供 Esc 两段式判断。
function clearMenuFilter(menu) {
  if (!menu._filterQuery) return false;
  menu._filterQuery = '';
  const input = menu.querySelector('.menu-filter-input');
  if (input) input.value = '';
  renderMenuRows(menu);
  return true;
}

/// 顶部过滤框:> 8 项才有价值,少于此数直接扫读更快(见 shouldShowMenuFilter)。
/// close:Esc 且查询词已清空时要关的是哪个面板 —— 一级关整个菜单,二级只收二级
/// (否则在子菜单搜索框里按 Esc 会把父菜单一起关掉)。
function buildFilterBar(menu, close = closeCtxMenu) {
  const wrap = document.createElement('div');
  wrap.className = 'menu-filter-wrap';
  const box = document.createElement('div');
  box.className = 'menu-filter';
  const ico = menuPart(box, 'menu-filter-ico');
  ico.innerHTML = icon('search', { size: 13 });
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'menu-filter-input ctx-filter';
  input.placeholder = '搜索菜单项';
  input.setAttribute('aria-label', '搜索菜单项');
  input.setAttribute('autocomplete', 'off');
  box.appendChild(input);
  wrap.appendChild(box);
  input.addEventListener('input', () => {
    menu._filterQuery = input.value;
    renderMenuRows(menu);
  });
  input.addEventListener('keydown', (event) => {
    if (isImeKeydown(event)) return;
    if (event.key === 'Tab') {
      event.preventDefault();
      event.stopPropagation();
      closeCtxMenu();
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      const enabledRows = menuSurfaceRows(menu).filter((el) => !isMenuItemDisabled(el));
      const highlighted = typeof menu._glide?.currentItem === 'function' ? menu._glide.currentItem() : menu._hoverItem;
      const target = (highlighted && enabledRows.includes(highlighted)) ? highlighted : enabledRows[0];
      if (!target) return;
      if (target.classList?.contains?.('ctx-parent') && target._submenuItems) {
        enterSubmenuForParent(target);
        return;
      }
      target.click();
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      const rows = [...menu.querySelectorAll('.menu-items-host .ctx-item')];
      (event.key === 'ArrowDown' ? rows[0] : rows.at(-1))?.focus();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (!clearMenuFilter(menu)) close();
    }
  });
  return wrap;
}

export function showCtxMenu(x, y, items, opts = {}) {
  const menu = $('#ctx-menu');
  if (!menu) return;
  const modal = topModal();
  // 对话框打开时只允许它里面的菜单:按钮下拉看按钮本身(背景按钮被程序点击也不弹),右键菜单看焦点
  if (modal && !modal.contains(opts.trigger || document.activeElement)) return;
  // 菜单宿主(如会话抽屉)必须留在原处:打开菜单不能顺带把它收掉。
  const hostIds = overlaysContaining(opts.trigger || document.activeElement);
  closeAllOverlays({ kinds: ['popover'], exceptIds: hostIds, reason: 'menu' });
  // 宿主浮层 id 挂在事件对象上(不用 CustomEvent:测试沙箱里没有该构造器)。
  const closeEvt = new Event('nebula:close-menus');
  closeEvt.exceptIds = hostIds;
  document.dispatchEvent(closeEvt);
  closeCtxMenu(false, true);
  cancelExitTransition(menu);
  menu._closing = false;
  menu._returnFocus = opts.returnFocus || opts.trigger || document.activeElement;
  menu._trigger = opts.trigger || null;
  // 每次打开都重新判定翻转锚点(普通右键菜单 / placement bottom 保持 null)
  menu._anchorBottom = null;
  // 上翻菜单在 open() 里会锁宽;其它菜单恢复按内容自适应,别继承上一次的宽度
  menu.style.width = '';
  // 关闭钩子(可选):宿主用它复位 ⋯ 的常显态 / aria 等。见 closeCtxMenu。
  menu._onClose = typeof opts.onClose === 'function' ? opts.onClose : null;
  menu.setAttribute('aria-label', opts.label || '上下文菜单');
  if (opts.trigger) opts.trigger.setAttribute('aria-expanded', 'true');
  menu.style.zIndex = modal ? String(Math.max(600, Number(modal.style.zIndex) + 10)) : '600';
  if (!menu._keyboardBound) { bindMenuKeyboard(menu, closeCtxMenu); menu._keyboardBound = true; }
  menu._glide?.destroy();
  menu._glide = null;
  menu.innerHTML = '';
  // 每次打开都重置搜索/跳转缓冲:菜单是瞬态面板,不该继承上一次的查询词
  menu._menuItems = items;
  menu._menuHasChecks = items.some((it) => it && !isMenuSeparator(it) && it.checked !== undefined);
  menu._filterQuery = '';
  menu._emptyText = typeof opts.emptyText === 'string' ? opts.emptyText : '';
  menu._jumpBuffer = '';
  menu._jumpAt = 0;
  if (!menu._rowsHost || !menu._rowsHost.isConnected) {
    menu._rowsHost = document.createElement('div');
    menu._rowsHost.className = 'menu-items-host';
  }
  // 过滤框只在项多到需要时出现:'auto' 按可见项数(> 8)判定,也可由调用方强制开关
  menu._searchable = shouldShowMenuFilter(visibleMenuCount(items), opts.searchable ?? 'auto');
  if (menu._searchable) menu.appendChild(buildFilterBar(menu));
  menu.appendChild(menu._rowsHost);
  menu._glide = bindMenuGlide(menu._rowsHost);
  renderMenuRows(menu);
  // 悬停到非父项上时：若指针正沿安全三角斜向移入二级菜单，暂缓 180ms 关闭防误断；
  // 若二级菜单正在使用中（焦点在二级内或已有搜索词），不因指针轻扫而关闭，避免打字搜索时丢词与失焦。
  if (!menu._subHoverBound) {
    menu._subHoverBound = true;
    menu._subPrevX = NaN;
    menu._subPrevY = NaN;
    menu.addEventListener('mousemove', (event) => {
      if (Number.isFinite(event.clientX) && Number.isFinite(event.clientY)) {
        menu._subPrevX = event.clientX;
        menu._subPrevY = event.clientY;
      }
    });
    menu.addEventListener('mouseleave', () => {
      menu._subPrevX = NaN;
      menu._subPrevY = NaN;
    });
    menu.addEventListener('mouseover', (event) => {
      const item = event.target.closest?.('.ctx-item');
      if (!item || item.classList.contains('ctx-parent')) {
        if (item?.classList.contains('ctx-parent')) clearSubmenuCloseTimer(menu);
        return;
      }
      const sub = $('#ctx-sub');
      if (!isSurfaceOpen(sub)) return;
      if (sub.contains(document.activeElement) || sub._filterQuery) return;
      if (isMovingTowardSubmenu(menu._subPrevX, menu._subPrevY, event.clientX, event.clientY, sub)) {
        clearSubmenuCloseTimer(menu);
        menu._subCloseTimer = setTimeout(() => {
          menu._subCloseTimer = null;
          const curSub = $('#ctx-sub');
          if (!isSurfaceOpen(curSub)) return;
          if (curSub.contains(document.activeElement) || curSub._filterQuery) return;
          closeCtxSubmenu(false);
        }, SUBMENU_CLOSE_DELAY_MS);
        return;
      }
      closeCtxSubmenu(false);
    });
  }
  // 先显示以便量取尺寸,再按视口边缘回推,避免菜单溢出屏幕
  menu.classList.remove('hidden');
  const r = menu.getBoundingClientRect();
  const px = Math.min(x, window.innerWidth - r.width - 8);
  const py = Math.min(y, window.innerHeight - r.height - 8);
  menu.style.left = `${Math.max(8, px)}px`;
  menu.style.top = `${Math.max(8, py)}px`;
  // 没有可用项(如未连接时的「会话」菜单)也把焦点放进菜单,方向键与 Esc 才有落点。
  // 有列表时优先落在第一行
  (menu.querySelector('.menu-items-host .ctx-item:not([aria-disabled="true"])')
    || menu.querySelector('.menu-items-host .ctx-item')
    || menu.querySelector('button:not([aria-disabled="true"])')
    || menu.querySelector('button'))?.focus();
}
