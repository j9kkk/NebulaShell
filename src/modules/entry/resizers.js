// 入口:侧栏收起/展开与面板边界拖拽调宽。
import { $, hasOpenModal } from '../core.js';
import { beginLayoutResize, endLayoutResize } from '../core/resize-gate.js';
import { closeAllOverlays } from '../overlay-manager.js';
import { refreshCommandStates } from '../commands.js';
import { fitAllVisible, scheduleResizeSync, scheduleWorkspaceLayout } from '../terminal.js';
import { closeRailCard, refreshRailState } from '../rail-cards.js';

/// 侧边栏收缩:面板 + 拖拽把手同步显隐。收起时侧栏塌缩为图标窄条;展开/收起
/// 开关在顶层标题栏(位置固定,收起后仍可点),命令 panel.sidebar、快捷键与
/// 把手双击共用这一个入口。
let expandedSidebarWidth = null;
export function toggleSidebar() {
  const sb = $('#sidebar');
  const collapsed = !sb.classList.contains('collapsed');
  if (collapsed) {
    expandedSidebarWidth = sb.getBoundingClientRect().width;
    sb.style.width = '';
  } else if (expandedSidebarWidth) {
    sb.style.width = Math.min(Math.max(224, expandedSidebarWidth), window.innerWidth * 0.5) + 'px';
  }
  sb.classList.toggle('collapsed', collapsed);
  sb.classList.remove('hidden');
  // 侧栏收起/展开时活动会话浮层必须落掉:它贴在侧栏内部定位,留在屏上会悬空
  closeRailCard();
  refreshRailState();
  $('#sidebar-resizer').classList.toggle('hidden', collapsed);
  syncSidebarToggle(collapsed);
  fitAllVisible();
  scheduleResizeSync();
  refreshCommandStates();
}

/// 左轨「主机」按钮的按下态(.active / aria-expanded)由命令注册表的 checked
/// 驱动,这里维护它与侧栏的展开关系并同步 .side-panel.inert 防止收起态被 Tab 聚焦。
export function syncSidebarToggle(collapsed) {
  const isCollapsed = !!collapsed;
  $('#rail-hosts')?.setAttribute('aria-expanded', String(!isCollapsed));
  const sidePanel = $('#sidebar')?.querySelector?.('.side-panel')
    || (typeof document !== 'undefined' && typeof document.querySelector === 'function' ? document.querySelector('.side-panel') : null);
  if (sidePanel) sidePanel.inert = isCollapsed;
}

/// 面板边界拖拽调宽:sidebar(左边界)、ai-panel(右边界)。
/// 拖动时直接写面板的 width,上下限交给面板自己的 min/max-width 兜底;
/// 结束后 fitAllVisible() 让 xterm 按新宽度重新排字。
export function setupResizers() {
  const sb = $('#sidebar');
  if (sb) syncSidebarToggle(sb.classList.contains('collapsed'));
  const panels = {
    'sidebar-resizer': { el: () => $('#sidebar'), side: 'left' },
    'ai-resizer': { el: () => $('#ai-panel'), side: 'right' },
  };
  for (const [id, { el, side }] of Object.entries(panels)) {
    const grip = document.getElementById(id);
    if (!grip) continue;
    grip.addEventListener('pointerdown', (ev) => {
      const panel = el();
      if (!panel || panel.classList.contains('hidden') || panel.classList.contains('collapsed') || hasOpenModal()) return;
      closeAllOverlays({ kinds: ['popover'], reason: 'resize-drag' });
      ev.preventDefault();
      grip.setPointerCapture?.(ev.pointerId);
      grip.classList.add('dragging');
      beginLayoutResize();
      const startX = ev.clientX;
      const startW = panel.getBoundingClientRect().width;
      const style = typeof getComputedStyle === 'function' ? getComputedStyle(panel) : {};
      const minimum = parseFloat(style.minWidth) || 180;
      const maxCss = parseFloat(style.maxWidth) || Infinity;
      const otherWidth = [...document.querySelectorAll('#sidebar, #ai-panel')]
        .filter((element) => element !== panel && !element.classList.contains('hidden'))
        .reduce((sum, element) => sum + element.getBoundingClientRect().width, 0);
      const viewportLimit = typeof window !== 'undefined' && Number.isFinite(window.innerWidth)
        ? window.innerWidth - otherWidth - 340
        : Infinity;
      const maximum = Math.max(minimum, Math.min(maxCss, viewportLimit));
      let lastWidth = startW;
      let pendingX = startX;
      let rafId = null;
      const applyWidth = () => {
        const dx = pendingX - startX;
        const requested = side === 'left' ? startW + dx : startW - dx;
        const nextW = Math.round(Math.max(minimum, Math.min(maximum, requested)));
        if (nextW !== lastWidth) {
          lastWidth = nextW;
          panel.style.width = nextW + 'px';
        }
        if (id === 'sidebar-resizer') expandedSidebarWidth = nextW;
      };
      const move = (e) => {
        pendingX = e.clientX;
        if (rafId == null) {
          rafId = requestAnimationFrame(() => {
            rafId = null;
            applyWidth();
          });
        }
      };
      let finished = false;
      const up = (e) => {
        if (finished) return;
        finished = true;
        grip.removeEventListener('pointermove', move);
        grip.removeEventListener('pointerup', up);
        grip.removeEventListener('pointercancel', up);
        grip.removeEventListener('lostpointercapture', up);
        if (rafId != null) {
          if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
          rafId = null;
        }
        if (e.type === 'pointerup') {
          if (typeof e.clientX === 'number') pendingX = e.clientX;
          applyWidth();
        }
        grip.classList.remove('dragging');
        if (grip.hasPointerCapture?.(ev.pointerId)) grip.releasePointerCapture?.(ev.pointerId);
        endLayoutResize();
        fitAllVisible();
        scheduleResizeSync();
        scheduleWorkspaceLayout();
        refreshCommandStates();
      };
      grip.addEventListener('pointermove', move);
      grip.addEventListener('pointerup', up);
      grip.addEventListener('pointercancel', up);
      grip.addEventListener('lostpointercapture', up);
    });
    // 双击把手:sidebar 收起(拖到最窄的直觉延伸);其余面板恢复默认宽度。
    // 收起走 toggleSidebar,让工具栏按钮的 active 态同步。
    grip.addEventListener('dblclick', () => {
      closeAllOverlays({ kinds: ['popover'], reason: 'resize-dblclick' });
      if (id === 'sidebar-resizer') { toggleSidebar(); return; }
      el().style.width = '';
      fitAllVisible();
      scheduleResizeSync();
    });
  }
}
