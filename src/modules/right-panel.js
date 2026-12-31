// 右侧上下文抽屉(E3):统一承接 AI 助手与主机监控/故障诊断两页签(容器沿用 #ai-panel)。
// 980px 窄宽档(<= 1100px)自动切换为浮动覆盖抽屉(body.rp-overlay),避免挤压终端可视宽度。
import { $, state } from './core.js';
import { prefersReducedMotion, syncSegmentedThumb } from './core/motion.js';
import { cancelPanelLayoutTransition, runPanelLayoutTransition } from './core/resize-gate.js';
import { closeAllOverlays, closeOverlay, openOverlay } from './overlay-manager.js';
import { refreshCommandStates } from './commands.js';
import { aiStickScroll, focusAiInput } from './ai.js';
import { renderMonitorDrawer } from './monitor.js';
import { fitAllVisible, scheduleResizeSync } from './terminal.js';

export const RIGHT_TABS = ['ai', 'monitor'];
const OVERLAY_MQ = '(max-width: 1100px)';

const panel = () => $('#ai-panel');
export const rightPanelOpen = () => !panel().classList.contains('hidden');
export const rightPanelTab = () => (RIGHT_TABS.includes(panel().dataset.tab) ? panel().dataset.tab : 'ai');
export const rightTabShown = (tab) => rightPanelOpen() && rightPanelTab() === tab;
export const isRightPanelOverlay = () => document.body?.classList?.contains('rp-overlay') ?? false;

/// 页签变为可见时刷新它的内容。
/// triggerEl: 打开/切换面板的那次点击落在哪个控件上(顶栏 AI 钮、左轨 AI 钮、命令面板…)。
/// 焦点要交给输入框,但不能把「打开动作的触发器持焦」误判成用户跑到了面板外。
function onShown(tab, triggerEl = null) {
  if (tab === 'ai') {
    aiStickScroll();
    // 打开即聚焦输入框:少一次点击就能开始打字(抽屉展开态不抢焦点)。
    focusAiInput(triggerEl);
  } else if (tab === 'monitor') renderMonitorDrawer();
}

function syncTabsThumb(root = panel(), activeBtn = undefined) {
  const group = root?.querySelector?.('.rp-tabs');
  if (!group) return;
  if (root.classList?.contains('hidden')) {
    syncSegmentedThumb(group, null);
    return;
  }
  const active = activeBtn !== undefined
    ? activeBtn
    : ([...root.querySelectorAll('.rp-tab')].find((b) => b.getAttribute('aria-selected') === 'true') || null);
  syncSegmentedThumb(group, active);
}

function selectTab(tab) {
  const root = panel();
  root.dataset.tab = tab;
  let activeBtn = null;
  for (const button of root.querySelectorAll('.rp-tab')) {
    const on = button.dataset.tab === tab;
    button.setAttribute('aria-selected', String(on));
    button.tabIndex = on ? 0 : -1;
    if (on) activeBtn = button;
  }
  for (const page of root.querySelectorAll('.rp-page')) page.classList.toggle('active', page.dataset.page === tab);
  syncTabsThumb(root, activeBtn);
}

function focusTerminal() {
  const session = state.sessions.get(state.activeId);
  if (session?.term) { try { session.term.focus(); return; } catch { /* ignore */ } }
  if (panel().contains(document.activeElement)) document.activeElement.blur();
}

/// 右轨(#right-rail)激活态滑块指示器：追踪当前 .btn.active，
/// 用 --rail-pill-y / --rail-pill-h 驱动 .right-rail::before 纵向平滑滑动。
export function syncRightRailPill() {
  const rail = $('#right-rail');
  if (!rail || typeof rail.style?.setProperty !== 'function') return;
  const active = rail.querySelector?.('.btn.active');
  if (!active || active.hidden) {
    rail.style.setProperty('--rail-pill-o', '0');
    if (rail.dataset) {
      delete rail.dataset.pill;
      delete rail.dataset.pillVisible;
    }
    return;
  }
  const railRect = rail.getBoundingClientRect?.();
  const btnRect = active.getBoundingClientRect?.();
  if (!railRect || !btnRect || !(btnRect.height > 0)) return;
  const h = Math.max(14, Math.round(btnRect.height - 12));
  const y = Math.round(btnRect.top - railRect.top + (btnRect.height - h) / 2);
  const wasReady = rail.dataset?.pill === 'ready';
  rail.style.setProperty('--rail-pill-y', y + 'px');
  rail.style.setProperty('--rail-pill-h', h + 'px');
  rail.style.setProperty('--rail-pill-o', '1');
  if (rail.dataset) rail.dataset.pillVisible = 'true';
  if (!wasReady && typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => {
      if (rail.querySelector?.('.btn.active') && rail.dataset) rail.dataset.pill = 'ready';
    });
  }
}

function syncOverlayRegistration() {
  if (rightPanelOpen() && isRightPanelOverlay()) {
    openOverlay({
      id: 'right-panel-overlay',
      kind: 'drawer-overlay',
      group: 'drawer-overlay',
      el: panel(),
      triggers: () => ['#rail-ai', '#rail-monitor', '#monitor-bar'],
      allowOutside: () => ['#ctx-menu', '#ctx-sub', '.modal', '#ai-model-menu', '#ai-mode-menu', '#ai-mode-help-pop', '#ai-scope-menu', '#ai-context-popover'],
      closeOnResize: false,
      close: () => {
        if (rightPanelOpen() && isRightPanelOverlay()) setRightPanel(false);
      },
    });
  } else {
    closeOverlay('right-panel-overlay');
  }
}

function syncOverlayMode() {
  if (typeof window === 'undefined' || !window.matchMedia || !document.body) return;
  const overlay = window.matchMedia(OVERLAY_MQ).matches;
  const changed = document.body.classList.contains('rp-overlay') !== overlay;
  document.body.classList.toggle('rp-overlay', overlay);
  syncOverlayRegistration();
  const cancelled = changed && cancelPanelLayoutTransition(panel());
  // 浮层与停靠切换时刷新终端尺寸(从停靠切到浮层会释放右侧 360px 给主终端)
  if (changed && (rightPanelOpen() || cancelled)) {
    if (rightPanelOpen()) syncTabsThumb(panel());
    fitAllVisible();
    scheduleResizeSync();
  }
}

/// 打开或收起面板;tab 给出时切到该页签(ai / monitor)。收起时焦点若在面板里,还给终端。
export function setRightPanel(open, tab = null) {
  const root = panel();
  const wasOpen = rightPanelOpen();
  const before = rightPanelTab();
  // 记下这次打开动作的触发器(鼠标点击已把焦点交给它),给 focusAiInput 做豁免。
  const triggerEl = typeof document !== 'undefined' ? document.activeElement : null;
  const target = RIGHT_TABS.includes(tab) ? tab : before;
  if (!open && wasOpen && root.contains(document.activeElement)) focusTerminal();
  if (!open || target !== 'ai') {
    closeAllOverlays({ kinds: ['popover'], reason: 'right-panel' });
  }
  root.classList.toggle('hidden', !open);
  $('#ai-resizer')?.classList.toggle('hidden', !open);
  if (open) selectTab(target);
  else if (wasOpen) syncTabsThumb(root, null);
  document.body?.classList?.toggle('rp-monitor-open', open && target === 'monitor');
  syncOverlayRegistration();
  const wasMonitorShown = wasOpen && before === 'monitor';
  const isMonitorShown = open && target === 'monitor';
  if (open && (!wasOpen || target !== before)) onShown(target, triggerEl);
  // 关闭监控抽屉或从监控页签切到 AI 页签时对称通知 monitor 模块收口悬停与后端降频焦点（F-002）。
  if (wasMonitorShown && !isMonitorShown) renderMonitorDrawer();
  // 窄宽覆盖模式下不占用文档流,打开/关闭不触发终端重排;停靠模式走面板过渡帧预算闸门单次收口
  if (open !== wasOpen) {
    if (isRightPanelOverlay()) {
      cancelPanelLayoutTransition(root);
    } else {
      runPanelLayoutTransition(root, () => {
        fitAllVisible();
        scheduleResizeSync();
      }, { reducedMotion: prefersReducedMotion() });
    }
  }
  refreshCommandStates();
}

export const toggleRightPanel = () => setRightPanel(!rightPanelOpen());

export function toggleRightTab(tab) {
  if (rightTabShown(tab)) setRightPanel(false);
  else setRightPanel(true, tab);
}

export function bindRightPanel() {
  const root = panel();
  syncOverlayMode();
  if (typeof window !== 'undefined' && window.matchMedia) {
    const mql = window.matchMedia(OVERLAY_MQ);
    mql.addEventListener?.('change', syncOverlayMode);
  }
  selectTab(rightPanelTab());
  document.body?.classList?.toggle('rp-monitor-open', rightTabShown('monitor'));
  const tabs = [...root.querySelectorAll('.rp-tab')];
  for (const button of tabs) {
    button.addEventListener('click', () => setRightPanel(true, button.dataset.tab));
    // WAI-ARIA 页签:方向键在页签间移动并立即切换
    button.addEventListener('keydown', (event) => {
      const index = tabs.indexOf(button);
      const next = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: tabs.length - 1 }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      const to = tabs[(next + tabs.length) % tabs.length];
      setRightPanel(true, to.dataset.tab);
      to.focus();
    });
  }
  $('#rp-close')?.addEventListener('click', () => setRightPanel(false));
  if (typeof document !== 'undefined') document.addEventListener('nebula:commands-refreshed', syncRightRailPill);
  if (typeof window !== 'undefined') window.addEventListener?.('resize', syncRightRailPill);
  syncRightRailPill();
  // 抽屉宽度/位移动画落定后复算页签滑块(覆盖 <210px 纯图标断点切换后的最终宽度)。
  root.addEventListener('transitionend', (event) => {
    if (event.target !== root) return;
    if (event.propertyName !== 'width' && event.propertyName !== 'transform') return;
    if (rightPanelOpen()) syncTabsThumb(root);
  });
  // 停靠模式下 Esc 把焦点还给终端；浮层模式与内部浮层 Esc 已统一交由 overlay-manager 栈处理。
  root.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return;
    if (event.target.closest?.('.ai-code-menu[open]')) return;
    if (isRightPanelOverlay()) return;
    event.preventDefault();
    focusTerminal();
  });
}
