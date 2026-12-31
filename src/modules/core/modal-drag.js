// 模态弹窗拖拽与视口钳制：委托绑定全部带标题栏的标准/动态弹窗，排除命令面板(#modal-palette)。
// 静止态绝不写入 inline translate（避免无谓合成层提升与 Windows ClearType 模糊）；
// 仅在拖拽后按整数像素写独立 CSS `translate`，与 `transform` 上的 card-in/card-out 动画正交合成。
import { $ } from './base.js';
import { closeCtxMenu } from './ctx-menu.js';
import { isSurfaceOpen } from './motion.js';
import { closeAllOverlays } from '../overlay-manager.js';

const MARGIN = 8;
const TITLEBAR_GAP = 4;
const DEFAULT_TITLEBAR_BOTTOM = 36;
const DRAG_THRESHOLD_PX = 3;
const INTERACTIVE_SELECTOR = 'button, input, select, textarea, a, label, [role="button"], [contenteditable="true"], .nb-help-tip';

let activeDrag = null;

function titlebarBottom() {
  const tb = $('#titlebar');
  const r = tb?.getBoundingClientRect?.();
  if (r && r.height > 0 && r.bottom > 0) return r.bottom;
  return DEFAULT_TITLEBAR_BOTTOM;
}

function findDragParts(target) {
  const head = target?.closest?.('.modal-head, .io-head');
  if (!head) return null;
  const card = head.parentElement;
  if (!card?.classList?.contains?.('modal-card')) return null;
  const modal = card.closest?.('.modal');
  if (!modal || modal.classList.contains('palette-modal')) return null;
  return { modal, card, head };
}

function applyDragOffset(card, dx, dy) {
  const ix = Math.round(dx) || 0;
  const iy = Math.round(dy) || 0;
  card._dragDx = ix;
  card._dragDy = iy;
  card.style.translate = (ix || iy) ? `${ix}px ${iy}px` : '';
}

function clampOffset(baseLeft, baseTop, width, height, rawDx, rawDy) {
  const vw = window.innerWidth || 0;
  const vh = window.innerHeight || 0;
  const minX = MARGIN;
  const maxX = Math.max(minX, vw - width - MARGIN);
  const minY = Math.round(titlebarBottom()) + TITLEBAR_GAP;
  // 若卡片高度超过可用视口高度，minY 胜出，保证标题栏与关闭按钮 ✕ 永不被 #titlebar 遮挡。
  const maxY = Math.max(minY, vh - height - MARGIN);
  const clampedLeft = Math.min(maxX, Math.max(minX, baseLeft + rawDx));
  const clampedTop = Math.min(maxY, Math.max(minY, baseTop + rawDy));
  return {
    dx: Math.round(clampedLeft - baseLeft),
    dy: Math.round(clampedTop - baseTop),
  };
}

function dismissTransientOverlays() {
  closeCtxMenu(false, true);
  closeAllOverlays({ kinds: ['popover'], reason: 'modal-drag' });
  const tip = $('#nb-tooltip');
  if (tip) tip.classList.remove('show');
}

function finishActiveDrag() {
  const drag = activeDrag;
  if (!drag) return;
  activeDrag = null;
  document.removeEventListener('pointermove', drag.onMove);
  document.removeEventListener('pointerup', drag.onEnd);
  document.removeEventListener('pointercancel', drag.onEnd);
  drag.head.removeEventListener('lostpointercapture', drag.onEnd);
  if (drag.pointerId != null) {
    try { drag.head.releasePointerCapture?.(drag.pointerId); } catch { /* ignore */ }
  }
  drag.card.classList.remove('is-dragging');
  document.body?.classList?.remove('modal-dragging');
}

export function abortModalDrag(modal = null) {
  if (!activeDrag) return;
  if (modal && activeDrag.modal !== modal) return;
  finishActiveDrag();
}

export function resetModalDrag(modal) {
  if (!modal) return;
  if (activeDrag && activeDrag.modal === modal) finishActiveDrag();
  const card = modal.querySelector?.('.modal-card');
  if (!card) return;
  card._dragDx = 0;
  card._dragDy = 0;
  card.style.translate = '';
  card.classList.remove('is-dragging');
}

export function clampOpenModals() {
  const modals = document.querySelectorAll?.('.modal:not(.hidden)') || [];
  for (const modal of modals) {
    if (modal.classList.contains('palette-modal') || !isSurfaceOpen(modal)) continue;
    const card = modal.querySelector?.('.modal-card');
    if (!card) continue;
    const curDx = card._dragDx || 0;
    const curDy = card._dragDy || 0;
    const isActiveCard = !!(activeDrag && activeDrag.card === card);
    if (!curDx && !curDy && !isActiveCard) continue;
    const rect = card.getBoundingClientRect?.();
    if (!rect || !(rect.width > 0 && rect.height > 0)) continue;
    const baseLeft = rect.left - curDx;
    const baseTop = rect.top - curDy;
    if (curDx || curDy) {
      const next = clampOffset(baseLeft, baseTop, rect.width, rect.height, curDx, curDy);
      applyDragOffset(card, next.dx, next.dy);
    }
    if (isActiveCard) {
      // 拖拽期间窗口缩放会改变 flex 居中基线与视口边界：立即用最新基线重锚在途拖拽，
      // 避免下一次 pointermove 仍沿用缩放前快照导致卡片越界跳变。
      activeDrag.baseLeft = baseLeft;
      activeDrag.baseTop = baseTop;
      activeDrag.width = rect.width;
      activeDrag.height = rect.height;
      activeDrag.curDx = card._dragDx || 0;
      activeDrag.curDy = card._dragDy || 0;
      activeDrag.startX = activeDrag.lastX;
      activeDrag.startY = activeDrag.lastY;
    }
  }
}

export function bindModalDrag() {
  if (bindModalDrag._bound) return;
  bindModalDrag._bound = true;

  document.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0 || ev.isPrimary === false) return;
    if (ev.target?.closest?.(INTERACTIVE_SELECTOR)) return;
    const parts = findDragParts(ev.target);
    if (!parts) return;
    const { modal, card, head } = parts;
    if (modal._closing || modal.classList.contains('is-closing') || modal.classList.contains('hidden')) return;
    if (!isSurfaceOpen(modal)) return;

    const rect = card.getBoundingClientRect?.();
    if (!rect || !(rect.width > 0 && rect.height > 0)) return;

    finishActiveDrag();

    const curDx = card._dragDx || 0;
    const curDy = card._dragDy || 0;
    const pointerId = ev.pointerId;
    const drag = {
      modal,
      card,
      head,
      pointerId,
      baseLeft: rect.left - curDx,
      baseTop: rect.top - curDy,
      width: rect.width,
      height: rect.height,
      curDx,
      curDy,
      startX: ev.clientX,
      startY: ev.clientY,
      lastX: ev.clientX,
      lastY: ev.clientY,
      moved: false,
      onMove: null,
      onEnd: null,
    };

    try { head.setPointerCapture?.(pointerId); } catch { /* ignore */ }

    const onMove = (e) => {
      if (activeDrag !== drag) return;
      if (pointerId != null && e.pointerId != null && e.pointerId !== pointerId) return;
      drag.lastX = e.clientX;
      drag.lastY = e.clientY;
      const deltaX = e.clientX - drag.startX;
      const deltaY = e.clientY - drag.startY;
      if (!drag.moved) {
        if (Math.hypot(deltaX, deltaY) < DRAG_THRESHOLD_PX) return;
        drag.moved = true;
        card.classList.add('is-dragging');
        document.body?.classList?.add('modal-dragging');
        dismissTransientOverlays();
      }
      e.preventDefault?.();
      const next = clampOffset(
        drag.baseLeft,
        drag.baseTop,
        drag.width,
        drag.height,
        drag.curDx + deltaX,
        drag.curDy + deltaY,
      );
      applyDragOffset(card, next.dx, next.dy);
    };

    const onEnd = (e) => {
      if (activeDrag !== drag) return;
      if (pointerId != null && e?.pointerId != null && e.pointerId !== pointerId) return;
      finishActiveDrag();
    };

    drag.onMove = onMove;
    drag.onEnd = onEnd;
    activeDrag = drag;
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onEnd);
    document.addEventListener('pointercancel', onEnd);
    head.addEventListener('lostpointercapture', onEnd);
  });

  document.addEventListener('dblclick', (ev) => {
    if (ev.target?.closest?.(INTERACTIVE_SELECTOR)) return;
    const parts = findDragParts(ev.target);
    if (!parts) return;
    const { modal } = parts;
    if (modal._closing || modal.classList.contains('is-closing') || modal.classList.contains('hidden')) return;
    resetModalDrag(modal);
  });

  window.addEventListener('resize', clampOpenModals);
}
