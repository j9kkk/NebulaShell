// 入口:侧栏收起/展开与面板边界拖拽调宽。
import { $, hasOpenModal } from '../core.js';
import { prefersReducedMotion } from '../core/motion.js';
import {
  beginLayoutResize,
  cancelPanelLayoutTransition,
  endLayoutResize,
  hasPendingPanelTransition,
  isLayoutResizing,
  runPanelLayoutTransition,
} from '../core/resize-gate.js';
import { closeAllOverlays } from '../overlay-manager.js';
import { refreshCommandStates } from '../commands.js';
import { fitAllVisible, scheduleResizeSync, scheduleWorkspaceLayout } from '../terminal.js';
import { closeRailCard, refreshRailState } from '../rail-cards.js';

function createResizerGhost(gripRect, side, initialWidth) {
  if (typeof document === 'undefined' || !document.body || typeof document.createElement !== 'function') return null;
  const ghost = document.createElement('div');
  ghost.className = 'resizer-ghost';
  ghost.dataset.side = side;
  ghost.setAttribute('aria-hidden', 'true');
  const gripEl = document.createElement('span');
  gripEl.className = 'resizer-ghost-grip';
  const badgeEl = document.createElement('span');
  badgeEl.className = 'resizer-ghost-badge';
  badgeEl.textContent = `${Math.round(initialWidth)}px`;
  ghost.appendChild(gripEl);
  ghost.appendChild(badgeEl);
  ghost.style.top = `${Math.round(gripRect.top)}px`;
  ghost.style.height = `${Math.round(gripRect.height)}px`;
  ghost.style.width = `${Math.max(6, Math.round(gripRect.width || 6))}px`;
  ghost.style.transform = `translate3d(${Math.round(gripRect.left)}px, 0, 0)`;
  document.body.appendChild(ghost);
  return { ghost, badgeEl };
}

/// 侧边栏收缩:面板 + 拖拽把手同步显隐。收起时侧栏塌缩为图标窄条;展开/收起
/// 开关在顶层标题栏(位置固定,收起后仍可点),命令 panel.sidebar、快捷键与
/// 把手双击共用这一个入口。
let expandedSidebarWidth = null;
export function toggleSidebar() {
  const sb = $('#sidebar');
  const collapsed = !sb.classList.contains('collapsed');
  if (collapsed) {
    const inlineW = parseFloat(sb.style.width);
    if (hasPendingPanelTransition(sb)) {
      if (Number.isFinite(inlineW) && inlineW > 0) expandedSidebarWidth = inlineW;
    } else {
      expandedSidebarWidth = sb.getBoundingClientRect().width;
    }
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
  runPanelLayoutTransition(sb, () => {
    fitAllVisible();
    scheduleResizeSync();
  }, { reducedMotion: prefersReducedMotion() });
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
/// 拖拽全程走 GPU 合成层导轨(.resizer-ghost + translate3d),零 width 改写、零重排、
/// 零整屏光栅化;松手后一次性提交 panel.style.width 并 fitAllVisible() 收口,按 Esc 可取消。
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
      // 先完成一次性几何快照再写 class/DOM,避免 pointerdown 触发强制同步重排。
      const startX = ev.clientX;
      const startW = panel.getBoundingClientRect().width;
      const gripRect = typeof grip.getBoundingClientRect === 'function'
        ? grip.getBoundingClientRect()
        : { left: startX, top: 0, width: 6, height: 600 };
      const style = typeof getComputedStyle === 'function' ? getComputedStyle(panel) : {};
      const minimum = parseFloat(style.minWidth) || 180;
      const maxCss = parseFloat(style.maxWidth) || Infinity;
      const isOverlay = !!document.body?.classList?.contains('rp-overlay');
      const otherWidth = [...document.querySelectorAll('#sidebar, #ai-panel, #right-rail')]
        .filter((element) => {
          if (element === panel || element.classList.contains('hidden')) return false;
          // 浮层模式下 #ai-panel 脱离文档流，不占用主区可用宽
          if (element.id === 'ai-panel' && isOverlay) return false;
          return true;
        })
        .reduce((sum, element) => {
          const w = element.getBoundingClientRect().width;
          if (element.id === 'right-rail' && w > 0) {
            const cs = typeof getComputedStyle === 'function' ? getComputedStyle(element) : null;
            const ml = parseFloat(cs?.marginLeft);
            return sum + w + (Number.isFinite(ml) ? ml : 6);
          }
          return sum + w;
        }, 0);
      const viewportLimit = typeof window !== 'undefined' && Number.isFinite(window.innerWidth)
        ? window.innerWidth - otherWidth - 340
        : Infinity;
      const maximum = Math.max(minimum, Math.min(maxCss, viewportLimit));
      const gripLeft = Number.isFinite(gripRect.left) ? gripRect.left : startX;
      const ghostRef = createResizerGhost(gripRect, side, startW);

      grip.setPointerCapture?.(ev.pointerId);
      grip.classList.add('dragging');
      beginLayoutResize();
      cancelPanelLayoutTransition(panel);

      let targetW = Math.round(startW);
      let pendingX = startX;
      let moved = false;
      let rafId = null;
      const computeTarget = (clientX) => {
        const dx = clientX - startX;
        const requested = side === 'left' ? startW + dx : startW - dx;
        const clamped = Math.round(Math.max(minimum, Math.min(maximum, requested)));
        const isClamped = requested < minimum || requested > maximum;
        return { width: clamped, clamped: isClamped };
      };
      const renderGhost = () => {
        const { width: nextW, clamped } = computeTarget(pendingX);
        const clampedDx = side === 'left' ? nextW - startW : startW - nextW;
        if (ghostRef) {
          ghostRef.ghost.style.transform = `translate3d(${Math.round(gripLeft + clampedDx)}px, 0, 0)`;
          if (nextW !== targetW) {
            ghostRef.badgeEl.textContent = `${nextW}px`;
          }
          ghostRef.ghost.dataset.clamped = String(clamped);
        }
        targetW = nextW;
      };
      const move = (e) => {
        pendingX = e.clientX;
        moved = true;
        if (rafId == null) {
          rafId = requestAnimationFrame(() => {
            rafId = null;
            renderGhost();
          });
        }
      };
      let finished = false;
      const finish = (commit, e) => {
        if (finished) return;
        finished = true;
        grip.removeEventListener('pointermove', move);
        grip.removeEventListener('pointerup', up);
        grip.removeEventListener('pointercancel', cancel);
        grip.removeEventListener('lostpointercapture', cancel);
        if (typeof document !== 'undefined') document.removeEventListener('keydown', onKeyDown);
        if (rafId != null) {
          if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
          rafId = null;
        }
        ghostRef?.ghost?.remove?.();
        let committed = false;
        if (commit) {
          if (e && typeof e.clientX === 'number') pendingX = e.clientX;
          const { width: nextW } = computeTarget(pendingX);
          if (moved || nextW !== Math.round(startW)) {
            panel.style.transition = 'none';
            panel.style.width = nextW + 'px';
            if (id === 'sidebar-resizer') expandedSidebarWidth = nextW;
            committed = true;
            if (typeof requestAnimationFrame === 'function') {
              requestAnimationFrame(() => {
                if (!isLayoutResizing() && panel.style.transition === 'none') panel.style.transition = '';
              });
            } else {
              panel.style.transition = '';
            }
          }
        }
        grip.classList.remove('dragging');
        if (grip.hasPointerCapture?.(ev.pointerId)) grip.releasePointerCapture?.(ev.pointerId);
        endLayoutResize();
        if (committed) {
          fitAllVisible();
          scheduleResizeSync();
          scheduleWorkspaceLayout();
          refreshCommandStates();
        }
      };
      const up = (e) => finish(true, e);
      const cancel = () => finish(false, null);
      const onKeyDown = (e) => {
        if (e.key === 'Escape') {
          e.preventDefault?.();
          finish(false, null);
        }
      };
      grip.addEventListener('pointermove', move);
      grip.addEventListener('pointerup', up);
      grip.addEventListener('pointercancel', cancel);
      grip.addEventListener('lostpointercapture', cancel);
      if (typeof document !== 'undefined') document.addEventListener('keydown', onKeyDown);
    });
    // 双击把手:sidebar 收起(拖到最窄的直觉延伸);其余面板恢复默认宽度。
    // 收起走 toggleSidebar,让工具栏按钮的 active 态同步。
    grip.addEventListener('dblclick', () => {
      closeAllOverlays({ kinds: ['popover'], reason: 'resize-dblclick' });
      if (id === 'sidebar-resizer') { toggleSidebar(); return; }
      const panel = el();
      cancelPanelLayoutTransition(panel);
      panel.style.width = '';
      fitAllVisible();
      scheduleResizeSync();
    });
  }
}
