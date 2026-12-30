// 全站轻量 hover 提示（单实例 #nb-tooltip）。
/* ---------------- 全站轻量 hover 提示 ---------------- */

/// 全局单实例 #nb-tooltip + 事件委托:悬停或键盘聚焦 .nb-help-tip[data-help-tip]
/// 即显示说明。浮层 fixed 挂 body(样式见 #nb-tooltip),不进入 .settings-sec 等
/// 滚动/吸附容器,不会被子孙 overflow 或 sticky 层裁切;按触发元素 rect 自动避让
/// 视口上下左右边界,滚动时跟随重算,触发元素滚出视口即收起。
export function bindHelpTips() {
  if (bindHelpTips._bound) return;
  bindHelpTips._bound = true;
  let tip = document.getElementById('nb-tooltip');
  if (!tip) {
    tip = document.createElement('div');
    tip.id = 'nb-tooltip';
    tip.setAttribute('role', 'tooltip');
    document.body.appendChild(tip);
  }
  let active = null;
  let pendingTrigger = null;
  let showTimer = null;
  let lastHideAt = 0;
  const MARGIN = 8;
  const GAP = 6;
  const TIP_SHOW_DELAY_MS = 320;
  const TIP_WARM_WINDOW_MS = 500;
  const cancelShowTimer = () => {
    if (showTimer != null) { clearTimeout(showTimer); showTimer = null; }
    pendingTrigger = null;
  };
  const triggerOf = (target) => (target instanceof Element ? target.closest('.nb-help-tip[data-help-tip]') : null);
  const hide = (trigger) => {
    if (trigger && trigger === pendingTrigger) cancelShowTimer();
    if (trigger && trigger !== active) return;
    cancelShowTimer();
    if (active) lastHideAt = Date.now();
    active = null;
    tip.classList.remove('show');
  };
  // 触发元素是否完整可见:先与所有溢出裁剪祖先(如 .settings-sec)求交集,
  // 再用 elementFromPoint 校验中心与四边中点未被 sticky 预览/底栏等覆盖。
  const triggerVisible = (trigger, rect, vw, vh) => {
    let clip = { left: 0, top: 0, right: vw, bottom: vh };
    for (let el = trigger.parentElement; el && el !== document.documentElement; el = el.parentElement) {
      const cs = getComputedStyle(el);
      if (cs.overflowX === 'visible' && cs.overflowY === 'visible') continue;
      const r = el.getBoundingClientRect();
      clip = {
        left: Math.max(clip.left, r.left),
        top: Math.max(clip.top, r.top),
        right: Math.min(clip.right, r.right),
        bottom: Math.min(clip.bottom, r.bottom),
      };
    }
    if (rect.left < clip.left - 0.5 || rect.right > clip.right + 0.5
      || rect.top < clip.top - 0.5 || rect.bottom > clip.bottom + 0.5) return false;
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const points = [
      [cx, cy],
      [cx, rect.top + 2], [cx, rect.bottom - 2],
      [rect.left + 2, cy], [rect.right - 2, cy],
    ];
    for (const [x, y] of points) {
      const hit = document.elementFromPoint(x, y);
      if (!hit || !(hit === trigger || trigger.contains(hit))) return false;
    }
    return true;
  };
  const place = (trigger) => {
    const rect = trigger.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    // 触发元素被滚出可视区/裁剪祖先/被 sticky 层遮挡/隐藏(含弹窗关闭)时直接收起,
    // 避免浮层停在视口边缘或悬空盖在弹窗外的预览画面上
    if (rect.width <= 0 || rect.height <= 0 || rect.bottom <= 0 || rect.top >= vh || rect.right <= 0 || rect.left >= vw
      || !triggerVisible(trigger, rect, vw, vh)) {
      hide(trigger);
      return false;
    }
    // 先归零再测量尺寸(尺寸只由文本与视口宽度决定,与当前位置无关)
    tip.style.left = '0px';
    tip.style.top = '0px';
    const tw = tip.offsetWidth;
    const th = tip.offsetHeight;
    // 默认贴在触发元素下方;下方放不下优先翻到上方,上下都放不下则夹在视口内
    let side = 'bottom';
    let top = rect.bottom + GAP;
    if (top + th > vh - MARGIN) {
      const above = rect.top - GAP - th;
      if (above >= MARGIN) {
        top = above;
        side = 'top';
      } else {
        top = Math.max(MARGIN, Math.min(top, vh - MARGIN - th));
      }
    }
    if (tip.dataset) tip.dataset.side = side;
    else tip.setAttribute?.('data-side', side);
    // 水平居中;左右越界分别夹到视口内边距
    let left = rect.left + rect.width / 2 - tw / 2;
    left = Math.max(MARGIN, Math.min(left, vw - MARGIN - tw));
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
    return true;
  };
  const show = (trigger) => {
    cancelShowTimer();
    if (!trigger || !trigger.isConnected) return;
    const text = trigger.dataset.helpTip || '';
    if (!text) return;
    if (active !== trigger) {
      active = trigger;
      tip.textContent = text;
      tip.classList.remove('show');
    }
    // place() 在触发器不可见/被遮挡时会 hide() 并清空 active,此时不得再亮浮层(否则成僵尸)
    if (!place(trigger)) return;
    tip.classList.add('show');
  };
  const scheduleShow = (trigger) => {
    if (!trigger || !trigger.isConnected) return;
    if (active || (lastHideAt && Date.now() - lastHideAt <= TIP_WARM_WINDOW_MS)) {
      show(trigger);
      return;
    }
    cancelShowTimer();
    pendingTrigger = trigger;
    showTimer = setTimeout(() => {
      showTimer = null;
      const target = pendingTrigger;
      pendingTrigger = null;
      if (target) show(target);
    }, TIP_SHOW_DELAY_MS);
  };
  document.addEventListener('pointerover', (event) => {
    const trigger = triggerOf(event.target);
    if (!trigger || trigger.contains(event.relatedTarget)) return;
    scheduleShow(trigger);
  });
  document.addEventListener('pointerout', (event) => {
    const trigger = triggerOf(event.target);
    if (!trigger || trigger.contains(event.relatedTarget)) return;
    hide(trigger);
  });
  document.addEventListener('focusin', (event) => {
    const trigger = triggerOf(event.target);
    if (trigger) show(trigger);
  });
  document.addEventListener('focusout', (event) => {
    const trigger = triggerOf(event.target);
    if (trigger) hide(trigger);
  });
  document.addEventListener('pointerdown', (event) => {
    const trigger = triggerOf(event.target);
    if (!trigger && active) hide(active);
  }, true);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && active) hide(active);
  }, true);
  document.addEventListener('nebula:modal-scope', () => { if (active) hide(); });
  document.addEventListener('scroll', () => { if (active) place(active); }, true);
  window.addEventListener('resize', () => { if (active) place(active); });
  window.addEventListener('blur', () => hide());
}
