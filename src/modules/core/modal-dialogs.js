// 弹窗栈、模态焦点陷阱、应用内 prompt/confirm/conflict 对话框与外部链接确认。
import { $, api, toast } from './base.js';
import { state } from './state.js';
import { topModal } from './modal-registry.js';
import { closeCtxMenu } from './ctx-menu.js';
import { closeAllOverlays, handleOverlayEscape } from '../overlay-manager.js';
import { cancelExitTransition, isSurfaceOpen, runExitTransition } from './motion.js';
import { abortModalDrag, bindModalDrag, resetModalDrag } from './modal-drag.js';
import { icon } from '../../shared/icons.js';
import { isImeKeydown } from '../../shared/ime.js';

const dialogQueues = new Map();
const modalReturns = new WeakMap();
const modalOwners = new WeakMap();
const modalDismiss = new WeakMap();
// Esc 分层:弹窗内组件(多选/原地编辑)可注册自己的 Esc 处理,
// 返回 true 表示已消化,捕获层不再关闭弹窗。
const modalEscape = new WeakMap();
const activeModals = new Set();
let modalOrder = 0;
let scopedModal = null;

function queueDialog(id, run) {
  const next = (dialogQueues.get(id) || Promise.resolve()).then(run);
  dialogQueues.set(id, next.catch(() => {}));
  return next;
}

function syncModalScope() {
  const top = topModal();
  if (!top) modalOrder = 0;
  const app = $('#app');
  if (app) app.inert = !!top;
  for (const modal of document.querySelectorAll('.modal, dialog')) {
    modal.inert = modal !== top;
    if (!modal.classList.contains('hidden')) {
      const order = Number(modal.dataset.modalOrder || 0);
      const base = Math.min(480, 400 + order * 2);
      modal.style.zIndex = isSurfaceOpen(modal) ? String(base) : '399';
    }
  }
  if (document.body.classList.contains('modal-open') !== !!top) document.body.classList.toggle('modal-open', !!top);
  if (scopedModal !== top) {
    scopedModal = top;
    document.dispatchEvent(new Event('nebula:modal-scope'));
  }
}

export function setModalDismissHandler(id, handler) {
  const modal = typeof id === 'string' ? $(id) : id;
  if (modal) modalDismiss.set(modal, handler);
}

export function setModalEscapeHandler(id, handler) {
  const modal = typeof id === 'string' ? $(id) : id;
  if (modal) modalEscape.set(modal, handler);
}

// 每个已入栈的弹窗单独观察自身 class/open:外部绕过 closeModal 直接加 .hidden
// 或关闭 <dialog> 时也能收口(显隐主路径由 openModal/closeModal 维护,不观察 body 子树)。
const modalWatchers = new WeakMap();
function watchModalOpenState(modal) {
  if (typeof MutationObserver !== 'function' || modalWatchers.has(modal)) return;
  const watcher = new MutationObserver(() => {
    if (modal._closing || modal.classList.contains('is-closing')) return;
    if (modal.classList.contains('hidden') || (modal.tagName === 'DIALOG' && !modal.open)) closeModal(modal);
  });
  watcher.observe(modal, { attributes: true, attributeFilter: ['class', 'open'] });
  modalWatchers.set(modal, watcher);
}

function unwatchModalOpenState(modal) {
  const watcher = modalWatchers.get(modal);
  if (!watcher) return;
  try { watcher.disconnect?.(); } catch { /* ignore */ }
  modalWatchers.delete(modal);
}

export function openModal(id) {
  const modal = typeof id === 'string' ? $(id) : id;
  if (!modal) return;
  cancelExitTransition(modal);
  modal._closing = false;
  closeCtxMenu();
  closeAllOverlays({ kinds: ['popover', 'drawer-overlay'], reason: 'modal' });
  document.dispatchEvent(new Event('nebula:close-menus'));
  if (!activeModals.has(modal)) {
    resetModalDrag(modal);
    modalReturns.set(modal, document.activeElement);
    modalOwners.set(modal, [state.activeTabId, state.activeId, state.activePaneId]);
  }
  activeModals.add(modal);
  watchModalOpenState(modal);
  modal.dataset.modalOrder = String(++modalOrder);
  modal.classList.remove('hidden');
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.tabIndex = -1;
  const heading = modal.querySelector('h3');
  if (heading) {
    if (!heading.id) heading.id = modal.id + '-title';
    modal.setAttribute('aria-labelledby', heading.id);
  }
  syncModalScope();
  const controls = [...modal.querySelectorAll('input:not([type="hidden"]):not(:disabled), select:not(:disabled), textarea:not(:disabled), button:not(:disabled)')]
    .filter((element) => element.getClientRects().length && !element.closest('.hidden'));
  // 跳过头部关闭钮 ✕ 作为默认首焦点：
  // 优先聚焦输入控件（输入框/下拉框/文本域）；若弹窗没有输入控件且属于确认/询问之外的纯展示窗（如关于窗），
  // 焦点落在弹窗容器（tabindex="-1"，无突兀亮蓝框）而非任意按钮，键盘按 Tab 仍可立即进入按钮并触发 :focus-visible。
  const isTextInput = (el) => /^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName || '');
  const bodyControls = controls.filter((el) => el.dataset?.modalClose === undefined && !el.hasAttribute?.('data-modal-close') && !el.closest?.('.modal-head, .io-head'));
  const firstInput = bodyControls.find(isTextInput);
  const control = firstInput || (modal.id === 'modal-about' ? null : bodyControls[0]) || null;
  (control || modal).focus();
}

function restoreModalFocus(modal) {
  const target = modalReturns.get(modal);
  const top = topModal();
  const owner = modalOwners.get(modal);
  const sameOwner = !owner || owner.every((value, index) => value === [state.activeTabId, state.activeId, state.activePaneId][index]);
  // An awaited picker/operation may finish after the user selected a different
  // tile. Restoring its old terminal would activate that tile and steal focus.
  if (target?.isConnected && (!top || top.contains(target)) && (top || sameOwner)) target.focus();
  else if (top && !top.contains(document.activeElement)) top.focus();
}

export function closeModal(id) {
  const modal = typeof id === 'string' ? $(id) : id;
  if (!modal || modal._closing || (modal.classList.contains('hidden') && !activeModals.has(modal))) return;
  // 关闭闸门(D4):X / Esc / 遮罩 / 代码关闭都先问 dismiss handler,
  // 它返回 false 就不关 —— 写入中(导入、导出)不能再被任何路径关掉。
  //
  // 闸门要可重入:设置窗口的 handler(dismissSettings)自己会经 closeAiSettings
  // 再调一次 closeModal —— 不加 _inDismiss 就是无限递归,表现为 Esc 关不掉、
  // 保存时抛 "Maximum call stack size exceeded"。重入那一次直接返回,由外层
  // closeModal 完成真正的关闭。
  const canClose = modalDismiss.get(modal);
  if (canClose && !modal._inDismiss) {
    modal._inDismiss = true;
    let ok = true;
    try { ok = canClose() !== false; } finally { modal._inDismiss = false; }
    if (!ok) return;
  }
  abortModalDrag(modal);
  activeModals.delete(modal);
  unwatchModalOpenState(modal);
  const finalizeVisualClose = () => {
    modal._closing = false;
    resetModalDrag(modal);
    modal.classList.add('hidden');
    if (modal.tagName === 'DIALOG' && modal.open) modal.close();
    modal.style.zIndex = '';
    if (modal.dataset.removeOnClose === '1' && modal.isConnected) modal.remove();
  };
  if (!modal.isConnected || modal.classList.contains('hidden') || (modal.tagName === 'DIALOG' && !modal.open)) {
    cancelExitTransition(modal);
    finalizeVisualClose();
    syncModalScope();
    restoreModalFocus(modal);
    return;
  }
  modal._closing = true;
  modal.inert = true;
  modal.classList.add('is-closing');
  modal.style.zIndex = '399';
  syncModalScope();
  restoreModalFocus(modal);
  const targets = [modal, modal.querySelector?.('.modal-card, .palette-card')].filter(Boolean);
  runExitTransition(modal, 'is-closing', finalizeVisualClose, { targets });
}

/// 给表单里的「裸标签」补 for:标签自己不带控件、也没有 for 时,指向同一行的控件。
///
/// 包裹式标签必须跳过 —— `.switch` 就是 `<label>` 里直接包着 checkbox,它的可标注
/// 控件是自己内部那个 input。这里再给它写个 for 指向同行另一个输入框(导出的口令框),
/// 点击就会转发到那个输入框,switch 永远打不开。隐式关联优先于这个补全。
export function linkFormGridLabels(root = document) {
  for (const label of root.querySelectorAll('.form-grid label')) {
    if (label.htmlFor) continue;
    if (label.querySelector('input, select, textarea')) continue;
    const next = label.nextElementSibling;
    const input = next?.matches('input, select, textarea') ? next : next?.querySelector('input:not([type="hidden"]), select, textarea');
    if (input?.id) label.htmlFor = input.id;
  }
}

export function bindModalInteractions() {
  if (bindModalInteractions._bound) return;
  bindModalInteractions._bound = true;
  linkFormGridLabels(document);
  bindModalDrag();
  document.addEventListener('click', (event) => {
    const closeBtn = event.target.closest?.('[data-modal-close]');
    if (!closeBtn) return;
    const modal = closeBtn.closest('.modal');
    if (modal) closeModal(modal);
  });
  document.addEventListener('mousedown', (event) => {
    const top = topModal();
    if (top && event.target === top) closeModal(top);
  });
  document.addEventListener('keydown', (event) => {
    if (isImeKeydown(event)) return;
    const top = topModal();
    if (!top) return;
    const context = $('#ctx-menu');
    const sub = $('#ctx-sub');
    if ((isSurfaceOpen(context) || isSurfaceOpen(sub))
      && (context?.contains(event.target) || sub?.contains(event.target) || event.target === document.body)) return;
    if (event.key === 'Escape') {
      // 无论 Esc 最终由子浮层消费还是被 dismiss 守卫拦截，都先中止在途弹窗拖拽，
      // 避免松手前卡死在 grabbing/dragging 态（保留当前偏移，供退场动画或原地停留使用）。
      abortModalDrag();
      // 1) 弹窗内子浮层（标签/跳板下拉、云账号内联表单、批量结果详情）最先接管 Esc
      if (handleOverlayEscape(event, { modalOpen: true })) return;
      // 2) 弹窗内组件自管钩子(多选/原地编辑)次之
      const intercept = modalEscape.get(top);
      if (intercept && intercept(event) === true) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      closeModal(top);
      return;
    }
    if (event.key !== 'Tab') return;
    const focusable = [...top.querySelectorAll('button:not(:disabled), input:not([type="hidden"]):not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]')]
      .filter((el) => el.getClientRects().length && !el.closest('.hidden'));
    const first = focusable[0];
    const last = focusable.at(-1);
    if (!first) { event.preventDefault(); top.focus(); }
    else if (event.shiftKey && (document.activeElement === first || !top.contains(document.activeElement))) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && (document.activeElement === last || !top.contains(document.activeElement))) { event.preventDefault(); first.focus(); }
  }, true);
  document.addEventListener('focusin', (event) => {
    const top = topModal();
    if (top && !top.contains(event.target) && !event.target.closest?.('#ctx-menu, #ctx-sub')) top.focus();
  });
  // 只观察 body 直接子节点增删:全部静态弹窗都是 body 的直接子元素,动态弹窗
  // (广播 / 冲突确认 / prompt 队列等)也都挂在 body。此前对 body 用 subtree +
  // attributes 观察,页面上任意 class 抖动(终端输出、toast、拖拽态)都会触发
  // 整棵子树扫描;显隐切换现已由 openModal/closeModal 显式维护,观察器只需
  // 兜底「直接子节点被挂载/摘除」这一种外部改动,不再递归 querySelector。
  new MutationObserver((records) => {
    let relevant = false;
    for (const record of records) {
      for (const node of [...(record.addedNodes || []), ...(record.removedNodes || [])]) {
        if (node?.matches?.('.modal, dialog')) { relevant = true; break; }
      }
      if (relevant) break;
    }
    if (!relevant) return;
    for (const modal of [...activeModals]) {
      if (!modal.isConnected || modal.classList.contains('hidden') || (modal.tagName === 'DIALOG' && !modal.open)) closeModal(modal);
    }
    for (const modal of document.querySelectorAll('.modal:not(.hidden), dialog[open]')) {
      if (!activeModals.has(modal) && isSurfaceOpen(modal)) openModal(modal);
    }
    syncModalScope();
  }).observe(document.body, { childList: true });
}

/// 应用内输入对话框:返回 Promise<string|null>(null = 取消)。
/// 与 askConfirm 同因 —— wry/WKWebView 未实现原生 prompt,直接调用拿不到输入。
/// opts.value 预填初始值(如历史收藏的默认名),非空时聚焦后全选,直接输入即覆盖。
export function askPrompt(message, opts = {}) {
  return queueDialog('prompt', () => runPrompt(message, opts));
}

function runPrompt(message, opts) {
  const {
    title = '请输入',
    okText = '确定',
    hint = '',
    // 口令类输入必须显式声明;普通文本(分组名/标签)默认不遮蔽,
    // 否则用户输入显示为圆点,无法确认自己打了什么。
    password = false,
    placeholder = '',
    value = '',
    defaultValue = '',
    validate = null,
  } = opts;
  const initialValue = value || defaultValue || '';
  return new Promise((resolve) => {
    const modal = $('#modal-prompt');
    const input = $('#prompt-input');
    const hintEl = $('#prompt-hint');
    const okBtn = $('#btn-prompt-ok');
    const cancelBtn = $('#btn-prompt-cancel');
    $('#prompt-title').textContent = title;
    $('#prompt-message').textContent = message;
    hintEl.textContent = hint || '';
    hintEl.style.display = hint ? 'block' : 'none';
    input.type = password ? 'password' : 'text';
    // password 用 new-password 阻止浏览器/WebView 的自动填充与保存提示
    input.autocomplete = password ? 'new-password' : 'off';
    input.value = initialValue;
    input.placeholder = placeholder;
    okBtn.textContent = okText;
    okBtn.disabled = false;

    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      modalDismiss.delete(modal);
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      input.removeEventListener('keydown', onKey);
      closeModal(modal);
      input.value = '';
      resolve(val);
    };
    const onOk = () => {
      const v = input.value;
      const err = validate ? validate(v) : null;
      if (err) { toast(err, 'error'); return; }
      done(v);
    };
    const onCancel = () => done(null);
    const onKey = (e) => {
      if (isImeKeydown(e)) return;
      if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); onOk(); }
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(null); }
    };
    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    input.addEventListener('keydown', onKey);
    setModalDismissHandler(modal, onCancel);
    openModal(modal);
    input.focus();
    if (initialValue) input.select();
  });
}

// 应用内确认对话框:返回 Promise<boolean>
// 替代 window.confirm —— wry/WKWebView 未实现 runJavaScriptConfirmPanel,原生 confirm 会被
// WebKit 直接判为 false,导致删除等操作静默失效(Chromium 正常,两栈行为不一致)。
//
// defaultFocus:'ok' 时焦点与 Enter 落在确认键(默认);涉及安全决策(如指纹变更后
// 重新信任)必须传 'cancel' —— 弹窗一弹出就高亮"信任"会让用户顺手回车放行,
// 而这正是中间人攻击最希望发生的动作。
export function askConfirm(message, opts = {}) {
  if (opts?.signal?.aborted) return Promise.resolve(false);
  return queueDialog('confirm', () => runConfirm(message, opts));
}

function runConfirm(message, { title = '确认操作', okText = '确定', cancelText = '取消', danger = true, defaultFocus = danger ? 'cancel' : 'ok', signal = null } = {}) {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const modal = $('#modal-confirm');
    $('#confirm-title').textContent = title;
    $('#confirm-message').textContent = message;
    const okBtn = $('#btn-confirm-ok');
    const cancelBtn = $('#btn-confirm-cancel');
    okBtn.textContent = okText;
    cancelBtn.textContent = cancelText;
    okBtn.className = 'btn ' + (danger ? 'danger' : 'primary');
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      modalDismiss.delete(modal);
      signal?.removeEventListener?.('abort', onCancel);
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      modal.removeEventListener('keydown', onKey);
      closeModal(modal);
      resolve(val);
    };
    const onOk = () => done(true);
    const onCancel = () => done(false);
    const onKey = (e) => {
      if (e.key !== 'Enter' || isImeKeydown(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (document.activeElement === okBtn) onOk();
      else onCancel();
    };
    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    modal.addEventListener('keydown', onKey);
    signal?.addEventListener?.('abort', onCancel, { once: true });
    setModalDismissHandler(modal, onCancel);
    openModal(modal);
    (defaultFocus === 'cancel' ? cancelBtn : okBtn).focus();
  });
}

/// 通用文件冲突决策弹窗（替代各处手写原生 <dialog>.showModal()，统一走 .modal 队列，
/// 避免浏览器 Top Layer 遮挡 #toasts，并保证 Esc / 遮罩 / ✕ 均稳定回传 cancelPolicy）。
export function askConflict(opts = {}) {
  return queueDialog('conflict', () => runConflict(opts));
}

function runConflict({
  id = 'modal-conflict',
  title = '文件冲突',
  message = '',
  checkboxLabel = '对此任务的后续同类冲突使用相同策略',
  checkboxChecked = false,
  checkboxId = '',
  buttons = [],
  cancelPolicy = 'cancel',
} = {}) {
  return new Promise((resolve) => {
    document.getElementById(id)?.remove();
    const overlay = document.createElement('div');
    overlay.id = id;
    overlay.className = 'modal hidden';
    overlay.dataset.removeOnClose = '1';

    const card = document.createElement('div');
    card.className = 'modal-card conflict-card';

    const head = document.createElement('div');
    head.className = 'modal-head';
    const h3 = document.createElement('h3');
    h3.textContent = title;
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'btn icon ghost modal-close';
    closeBtn.setAttribute('aria-label', '关闭');
    closeBtn.title = '关闭';
    closeBtn.innerHTML = icon('x');
    head.appendChild(h3);
    head.appendChild(closeBtn);
    card.appendChild(head);

    const p = document.createElement('p');
    p.className = 'conflict-msg';
    p.textContent = message;
    card.appendChild(p);

    let checkbox = null;
    if (checkboxLabel) {
      const label = document.createElement('label');
      label.className = 'switch conflict-apply-all';
      checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      if (checkboxId) checkbox.id = checkboxId;
      checkbox.checked = !!checkboxChecked;
      const slider = document.createElement('span');
      slider.className = 'switch-slider';
      const text = document.createElement('span');
      text.className = 'switch-label';
      text.textContent = checkboxLabel;
      label.appendChild(checkbox);
      label.appendChild(slider);
      label.appendChild(text);
      card.appendChild(label);
    }

    const foot = document.createElement('div');
    foot.className = 'modal-foot';
    card.appendChild(foot);
    overlay.appendChild(card);

    let settled = false;
    const finish = (policy) => {
      if (settled) return;
      settled = true;
      const applyToAll = !!checkbox?.checked;
      modalDismiss.delete(overlay);
      closeModal(overlay);
      resolve({ policy, applyToAll });
    };

    closeBtn.addEventListener('click', () => finish(cancelPolicy));
    let firstBtn = null;
    for (const item of buttons) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn' + (item.danger ? ' danger' : item.primary ? ' primary' : '');
      button.textContent = item.label;
      button.dataset.policy = item.policy;
      button.addEventListener('click', () => finish(item.policy));
      foot.appendChild(button);
      if (!firstBtn) firstBtn = button;
    }

    setModalDismissHandler(overlay, () => finish(cancelPolicy));
    document.body.appendChild(overlay);
    openModal(overlay);
    firstBtn?.focus();
  });
}

/* ---------------- 外链:确认后交给系统浏览器 ----------------
   终端里的链接(xterm 的 WebLinksAddon / OSC 8)与 AI 回复里的 Markdown 链接
   都走这里。不能依赖 addon 自带的处理器:它 window.open() 一个新窗口再改
   location,而 Tauri 的 WKWebView 不实现 createWebViewWithConfiguration,
   返回 null 后只打一句 console.warn —— 用户看到的就是"确认了却没反应"。
   也不能依赖原生 confirm:wry 未实现 runJavaScriptConfirmPanel,直接判 false。
   所以用应用内确认框,再交给主进程的 app:openExternal(NSWorkspace / start)。 */
export async function openExternalLink(url) {
  const target = String(url || '').trim();
  if (!/^https?:\/\//i.test(target)) {
    toast('只支持打开 http/https 链接', 'error');
    return false;
  }
  const ok = await askConfirm(target, {
    title: '打开外部链接',
    okText: '用浏览器打开',
    cancelText: '取消',
    danger: false,
    defaultFocus: 'ok',
  });
  if (!ok) return false;
  try {
    await api('app:openExternal', { url: target });
    return true;
  } catch (err) {
    toast('无法打开链接：' + err.message, 'error');
    return false;
  }
}
