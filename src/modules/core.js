// 共享底座:DOM 查询、IPC 封装、全局状态、通用弹窗/toast、标签与窗格访问器

import { isAppModifier as matchAppModifier } from './interaction.js';
import { closeAllOverlays, handleOverlayEscape, overlaysContaining } from './overlay-manager.js';
import { icon } from '../shared/icons.js';
import {
  JUMP_BUFFER_RESET_MS,
  collapseMenuSeparators,
  filterMenuItems,
  findJumpTarget,
  isMenuSeparator,
  nextJumpBuffer,
  shouldShowMenuFilter,
  visibleMenuCount,
} from '../shared/menu-filter.js';
import { activeThreadOf, installAiThreadState } from '../shared/ai-thread-state.js';

export const $ = (s) => document.querySelector(s);

export async function api(channel, payload) {
  if (channel === 'ssh:write') {
    const session = state.sessions.get(payload?.sessionId);
    if (session?.readOnly) throw new Error('会话处于只读模式');
  }
  const r = await window.nebula.invoke(channel, payload);
  if (!r || r.ok !== true) throw new Error((r && r.error) || channel + ' 调用失败');
  return r.data;
}

// 指纹变更:后端在连接错误里附加可机读标记 [NB-FP host:port|旧指纹|新指纹]。
// 错误通道是纯字符串(见 commands.rs err_msg;跳板链还会套"跳板 X 失败:"前缀),
// 故按标记检索。放在 core 是因为不只连接流程要看它 —— 批量执行的错误列也会
// 原样展示后端错误串,不清理就会把标记漏给用户。
export const FP_MARK = /\[NB-FP ([^|\]]+)\|([^|\]]+)\|([^|\]]+)\]/;

/// 解析指纹变更标记;非指纹错误返回 null(调用方按普通错误处理)。
export function parseFpError(msg) {
  const m = FP_MARK.exec(String(msg || ''));
  if (!m) return null;
  return { key: m[1], stored: m[2], current: m[3], clean: String(msg).replace(FP_MARK, '').trim() };
}

/// 展示用:剥掉可机读标记,只留人话(无标记时原样返回)。
export function stripFpMark(msg) {
  return String(msg || '').replace(FP_MARK, '').trim();
}

export const state = {
  hosts: [],
  sessions: new Map(), // sessionId -> { sessionId, host, term, fit, pane, tab, status, search }
  activeId: null,
  settings: null,
  pickedKey: null, // { path, content }
  cloudAccounts: [],     // 云账号(多 API Key,见 cloud:accounts)
  cloudEditing: null,    // 正在编辑的云账号(null = 新增);见 #cloud-account-form
  cloudResults: [],
  aiThreads: new Map(),  // threadId -> { id, title, hostId, sessionId, history: [], containerEl, req, createdAt }
  activeThreadId: null,
  // sessionId -> 最近一次 ssh:metrics
  metrics: new Map(),
  // hostKey -> { memTotalMB, raw3s, bucket30s, bucket5m } 三层环形时序(见 monitor.js)
  // 按「主机」而非会话索引:同一台机器的多个标签页共用一条历史,关掉一个标签或
  // 重连都不丢曲线。每层是等长对齐的 { cpu, mem, rx, tx, ts, memUsedMB }:
  //  raw3s     3s 直采,1200 点(1h)
  //  bucket30s 30s 算术均值桶,1440 点(12h)
  //  bucket5m  5m 算术均值桶,288 点(1d)
  metricHistory: new Map(),
  // 监控面板的纯内存 UI 状态:与 state.activeId(主终端焦点)无关。
  // L1 总览看哪台、L2 看哪台,都不改变主区活动终端,只有显式「切到终端」才切。
  monitorView: 'auto',        // 'auto' | 'l1' | 'l2';auto 按主机数自适应路由
  monitorHostKey: null,       // L2 当前查看的主机(见 monitor.js hostKeyOf)
  monitorSort: 'current-first', // 'current-first' | 'error-first'
  monitorRange: '1h',         // '1h' | '12h' | '1d';L1 与 L2 共用的时间范围
  monitorQuery: '',           // L1 搜索词(主机 >=5 台时才有搜索框)
  monitorManualExpanded: false, // 「已手动断开 (N)」折叠组是否展开
  // 标签页(E1)与窗格(E3):每个标签页持有独立的布局树与窗格集合,
  // 切换标签只渲染该标签的窗格;其余标签的终端对象保留在内存中(不销毁),
  // 切回时重新挂载并 refresh。state.layout/panes/zoomPaneId/activePaneId
  // 是"当前标签"的访问器(见下方 defineProperties),便于既有分屏代码原样复用。
  tabs: new Map(),     // tabId -> { id, el, layout, panes: Map, zoomPaneId, activePaneId, sessionId }
  activeTabId: null,
  // Runtime-only outer tab layout. Each tab keeps its independent inner tree.
  workspace: { mode: 'single', layout: null, fits: true },
  tabSeq: 0,
  paneSeq: 0,
  broadcast: null,     // E5: Set(sessionId) 广播参与者
  aiModels: [],        // 已拉取的模型候选(含 name/ownedBy/created)
  aiSelected: [],      // 已勾选启用、可用于对话的模型(只读自 settings.ai.models)
};

/* ---------------- 标签/窗格访问器 ----------------
   把"当前标签的布局树/窗格集合/放大窗格/空窗格焦点"暴露成 state.layout 等属性,
   让既有分屏代码(renderLayout/splitActive/firstEmptyLeaf...)无需改动即可工作;
   同时这些 setter 会写回标签对象,保证切换标签后改动落在正确的标签上。 */
export function activeTab() {
  return state.activeTabId ? state.tabs.get(state.activeTabId) : null;
}

export function activeAiThread() {
  return activeThreadOf(state);
}

installAiThreadState(state);

Object.defineProperties(state, {
  layout: {
    get: () => { const t = activeTab(); return t ? t.layout : null; },
    set: (v) => { const t = activeTab(); if (t) t.layout = v; },
  },
  panes: {
    get: () => { const t = activeTab(); return t ? t.panes : new Map(); },
  },
  zoomPaneId: {
    get: () => { const t = activeTab(); return t ? t.zoomPaneId : null; },
    set: (v) => { const t = activeTab(); if (t) t.zoomPaneId = v; },
  },
  activePaneId: {
    get: () => { const t = activeTab(); return t ? t.activePaneId : null; },
    set: (v) => { const t = activeTab(); if (t) t.activePaneId = v; },
  },
});

export const PROVIDER_LABEL = { tencent: '腾讯云', lighthouse: '腾讯云轻量', aliyun: '阿里云' };

/* ---------------- 平台与快捷键提示 ----------------
   界面上的快捷键提示必须按运行平台显示:macOS 用 ⌘/⇧/⌥,Windows 与 Linux
   用 Ctrl/Shift/Alt。此前标题里写死 ⌘,在 Windows/Linux 上与实际可用按键
   (Ctrl)不符 —— 功能本身没问题(见 entry.js 的 mod = metaKey||ctrlKey),
   错的是"提示"。
   平台取自 preload/shim 注入的 window.nebula.platform(userAgent 推导),
   取不到时退回 UA 嗅探,保证在浏览器里调试也不显示错。 */
export const PLATFORM = (() => {
  const p = (typeof window !== 'undefined' && window.nebula && window.nebula.platform) || '';
  if (p) return p;
  const ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
  if (/Mac|iPhone|iPad/i.test(ua)) return 'darwin';
  if (/Win/i.test(ua)) return 'windows';
  return 'linux';
})();

export const IS_MAC = PLATFORM === 'darwin';
export const isAppModifier = (event) => matchAppModifier(event, PLATFORM);

const MAC_KEY = { mod: '⌘', cmd: '⌘', meta: '⌘', ctrl: '⌃', shift: '⇧', alt: '⌥', enter: '↵', tab: '⇥', space: 'Space', esc: 'Esc' };
const PC_KEY = { mod: 'Ctrl', cmd: 'Win', meta: 'Win', ctrl: 'Ctrl', shift: 'Shift', alt: 'Alt', enter: 'Enter', tab: 'Tab', space: 'Space', esc: 'Esc' };

/// 修饰键的显示顺序(与 spec 的书写顺序无关):macOS 惯例 ⌘ ⌃ ⌥ ⇧,
/// Windows/Linux 惯例 Ctrl Shift Alt Win。spec 里写 'alt+cmd+B' 也渲染成 ⌘⌥B。
const MAC_MOD_ORDER = { cmd: 0, mod: 0, meta: 0, ctrl: 1, alt: 2, shift: 3 };
const PC_MOD_ORDER = { ctrl: 0, mod: 0, shift: 1, alt: 2, cmd: 3, meta: 3 };

/// 把规范化的快捷键写法('mod+shift+D')渲染成当前平台的显示形式。
/// macOS 惯例是不加连接符(⌘⇧D),Windows/Linux 用 +(Ctrl+Shift+D)。
/// 范围写法 'cmd+1..9' 渲染成两端式 '⌘1…⌘9'(菜单不支持范围键,由页面分发)。
export function accel(spec) {
  const parts = String(spec || '').split('+').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return '';
  const table = IS_MAC ? MAC_KEY : PC_KEY;
  const order = IS_MAC ? MAC_MOD_ORDER : PC_MOD_ORDER;
  const mods = [];
  let key = '';
  for (const part of parts) {
    const k = part.toLowerCase();
    if (order[k] !== undefined) mods.push(k);
    else key = part;
  }
  mods.sort((a, b) => order[a] - order[b]);
  const render = (name) => {
    const label = table[name.toLowerCase()] || (name.length === 1 ? name.toUpperCase() : name);
    const out = [...mods.map((m) => table[m]), label];
    return IS_MAC ? out.join('') : out.join('+');
  };
  if (key === '1..9') return `${render('1')}…${render('9')}`;
  return key ? render(key) : mods.map((m) => table[m]).join(IS_MAC ? '' : '+');
}

/// 按平台重写带快捷键的元素标题。
/// 约定:data-title 是文案模板(%1/%2 是占位符),data-accel 用 | 分隔多个快捷键
/// (顺序与占位符一一对应)。data-accel 的取值优先写 keymap 动作名(如
/// 'term.copy',自定义键位生效),也兼容裸 spec(如 'mod+T');动作名解析
/// 由 keymap.accelSpec 提供,这里延迟取用避免 core↔keymap 循环依赖。
/// 用属性而不是在 JS 里写死,是为了让"文案和快捷键"就留在标记旁边 ——
/// 加一个按钮时不必再来改这里。
export function applyAccelTitles(root = document) {
  // 惰性 import 不可用(同步函数),用模块注册:entry.js boot 时注入。
  const resolve = applyAccelTitles._accelSpec || ((s) => accel(s));
  for (const el of root.querySelectorAll('[data-accel]')) {
    const specs = String(el.dataset.accel).split('|').map((s) => resolve(s.trim()));
    let title = el.dataset.title || '';
    specs.forEach((k, i) => { title = title.split('%' + (i + 1)).join(k); });
    el.title = title;
    // data-accel-text:把解析出的键位写进元素文本(徽章类提示用),否则空
    // kbd 会渲染成一个空心小条。放在这里随自定义键位每次重写。
    // 没有 data-title 模板时,title 补成完整键位 —— 徽章在窄宽度下会被
    // 省略(如 Ctrl+Shift+Alt+...),悬停要能看到完整组合。
    if (el.hasAttribute('data-accel-text')) {
      el.textContent = specs.filter(Boolean).join(' / ');
      if (!title) el.title = el.textContent;
    }
  }
}


/* ---------------- 通用 UI ---------------- */

/// 通知图标按类型区分;长消息(如具体失败原因)自动换行完整展示。
const TOAST_ICONS = { success: 'checkCircle', error: 'xCircle', warn: 'alert', info: 'info' };

/// opts.action = { label, run }:提示里带一个按钮(如「在文件夹中显示」),点了即关闭提示;
/// 带按钮的提示默认停留 10 秒,opts.duration 可改。
/// opts.countdown = true:同时渲染「10s」倒计时,让撤销窗口的剩余时间可见(仅 action 场景用)。
export function toast(msg, type = '', opts = {}) {
  const el = document.createElement('div');
  el.className = 'toast ' + type;
  const iconEl = document.createElement('span');
  iconEl.className = 'toast-icon';
  iconEl.innerHTML = icon(TOAST_ICONS[type] || 'info');
  const body = document.createElement('span');
  body.className = 'toast-body';
  body.textContent = msg;
  el.appendChild(iconEl); el.appendChild(body);
  const action = opts?.action;
  const total = opts?.duration ?? (action ? 10000 : 6000);
  let timer = null;
  const close = () => {
    if (timer) clearInterval(timer);
    el.remove();
  };
  if (opts?.countdown && total >= 1000) {
    const count = document.createElement('span');
    count.className = 'toast-count';
    count.textContent = `${Math.round(total / 1000)}s`;
    el.appendChild(count);
    let left = Math.round(total / 1000);
    timer = setInterval(() => {
      left -= 1;
      if (left <= 0) { close(); return; }
      count.textContent = `${left}s`;
    }, 1000);
  }
  if (action?.label && typeof action.run === 'function') {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'toast-action';
    button.textContent = action.label;
    button.addEventListener('click', () => {
      close();
      Promise.resolve().then(action.run).catch((e) => toast(e?.message || String(e), 'error'));
    });
    el.appendChild(button);
  }
  $('#toasts').appendChild(el);
  setTimeout(close, total);
}

/// 复制文本到剪贴板:优先 async Clipboard API,被拒时退回 execCommand('copy')。
/// WebView2 下 writeText 会因 webview 失焦/激活态丢失抛 NotAllowedError ——
/// 此前各调用点 .catch(() => {}) 把失败静默吞掉,剪贴板残留旧内容,
/// 用户视角就是"复制无效/复制出来的不是选中的内容"。execCommand 虽已废弃,
/// 却是 WebView2 里不依赖 document.focus() 的唯一兜底通道。返回是否成功,
/// 失败必须由调用方可见(toast),不再静默。
export async function copyText(text) {
  const s = String(text ?? '');
  if (!s) return false;
  try {
    await navigator.clipboard.writeText(s);
    return true;
  } catch { /* 失焦/权限拒绝:走 execCommand 兜底 */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = s;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:0;left:-9999px;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, s.length);
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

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

export function topModal() {
  return [...document.querySelectorAll('.modal:not(.hidden), dialog[open]')]
    .sort((a, b) => (Number(a.dataset.modalOrder) || 0) - (Number(b.dataset.modalOrder) || 0)).at(-1) || null;
}

export function hasOpenModal() { return !!topModal(); }

function syncModalScope() {
  const top = topModal();
  if (!top) modalOrder = 0;
  const app = $('#app');
  if (app) app.inert = !!top;
  for (const modal of document.querySelectorAll('.modal, dialog')) {
    modal.inert = modal !== top;
    if (!modal.classList.contains('hidden')) {
      const order = Number(modal.dataset.modalOrder || 0);
      modal.style.zIndex = String(Math.min(480, 400 + order * 2));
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
  closeCtxMenu();
  closeAllOverlays({ kinds: ['popover', 'drawer-overlay'], reason: 'modal' });
  document.dispatchEvent(new Event('nebula:close-menus'));
  if (!activeModals.has(modal)) {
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
  activeModals.delete(modal);
  unwatchModalOpenState(modal);
  modal.classList.add('hidden');
  if (modal.tagName === 'DIALOG' && modal.open) modal.close();
  modal.style.zIndex = '';
  syncModalScope();
  const target = modalReturns.get(modal);
  const top = topModal();
  const owner = modalOwners.get(modal);
  const sameOwner = !owner || owner.every((value, index) => value === [state.activeTabId, state.activeId, state.activePaneId][index]);
  // An awaited picker/operation may finish after the user selected a different
  // tile. Restoring its old terminal would activate that tile and steal focus.
  if (target?.isConnected && (!top || top.contains(target)) && (top || sameOwner)) target.focus();
  else if (top) top.focus();
  if (modal.dataset.removeOnClose === '1' && modal.isConnected) modal.remove();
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
    const top = topModal();
    if (!top) return;
    const context = $('#ctx-menu');
    if (context && !context.classList.contains('hidden') && context.contains(event.target)) return;
    if (event.key === 'Escape') {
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
    if (top && !top.contains(event.target) && !event.target.closest?.('#ctx-menu')) top.focus();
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
      if (!activeModals.has(modal)) openModal(modal);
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
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); e.stopPropagation(); onOk(); }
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
  return queueDialog('confirm', () => runConfirm(message, opts));
}

function runConfirm(message, { title = '确认操作', okText = '确定', cancelText = '取消', danger = true, defaultFocus = danger ? 'cancel' : 'ok' } = {}) {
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
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      modal.removeEventListener('keydown', onKey);
      closeModal(modal);
      resolve(val);
    };
    const onOk = () => done(true);
    const onCancel = () => done(false);
    const onKey = (e) => {
      if (e.key !== 'Enter' || e.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      if (document.activeElement === okBtn) onOk();
      else onCancel();
    };
    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    modal.addEventListener('keydown', onKey);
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

/* ---------------- 右键菜单(通用浮层) ----------------
   放在 core 而不是 entry:文件面板也要用它(下载/重命名/删除挪进右键菜单),
   而 entry 已经依赖 sftp —— 若把菜单留在 entry,文件面板就得反向依赖它,
   绕成一个环。 */

/// 菜单项是否不可用:菜单里用 aria-disabled(保持可聚焦),也兼容原生 disabled。
export const isMenuItemDisabled = (item) => !!item && (item.disabled || item.getAttribute('aria-disabled') === 'true');

/// 上翻锚定的菜单(状态栏「更多操作」这类)底边必须钉在 _anchorBottom 上:悬停禁用项
/// 加出 .menu-reason、过滤重建行导致高度变化时向上生长,不允许向下撑开盖住
/// 锚点下方的状态栏或溢出视口下缘。
function reflowAnchoredMenu(menu) {
  if (!menu || menu.classList.contains('hidden')) return;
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

/// 菜单键盘:由 document 捕获阶段接管,而不是挂在菜单元素上 —— 焦点掉到
/// body 时(点了组标题等),挂在菜单上的监听就收不到按键,Esc 和方向键全失效。
/// 只在菜单可见、且焦点在菜单内或无处可落(body)时生效。
/// 一级 #ctx-menu 与二级 #ctx-sub 共用这一套(二级不再逐行挂 keydown)。
export function bindMenuKeyboard(menu, close, back = null) {
  menu.setAttribute('role', 'menu');
  document.addEventListener('keydown', (event) => {
    if (menu.classList.contains('hidden') || !menu.isConnected) return;
    const active = document.activeElement;
    if (active && active !== document.body && !menu.contains(active)) return;
    // 过滤框里的按键归输入框自己:Home/End 是移光标,↑/↓/Enter/Esc 由 buildFilterBar
    // 的 input 监听处理。捕获阶段抢先改焦点,输入框上那段监听就永远是死代码。
    if (active?.tagName === 'INPUT') return;
    const rows = menuSurfaceRows(menu);
    const filterInput = menu.querySelector('.menu-filter-input');
    const index = rows.indexOf(active);
    let next = null;
    if (event.key === 'ArrowDown') {
      if (rows.length) next = index < 0 ? rows[0] : rows[(index + 1) % rows.length];
    }
    // 过滤框在场时,首行按 ↑ 回到搜索框(↑/↓ 在「搜索框 ↔ 命中项」之间无缝来回);
    // 焦点掉到 body 时同样先回搜索框,没有搜索框才落到末行
    if (event.key === 'ArrowUp') {
      if (filterInput && index <= 0) next = filterInput;
      else if (rows.length) next = index < 0 ? rows.at(-1) : rows[(index - 1 + rows.length) % rows.length];
    }
    if (event.key === 'Home' && rows.length) next = rows[0];
    if (event.key === 'End' && rows.length) next = rows.at(-1);
    if (next) {
      event.preventDefault(); event.stopPropagation();
      next.focus();
      next.scrollIntoView?.({ block: 'nearest' });
      showMenuReason(menu, next === filterInput ? null : next);
      return;
    }
    // Esc 两段式:有搜索词先清空(菜单留着),再按一次才关;Tab 照旧直接关
    if (event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation();
      if (!clearMenuFilter(menu)) close();
      return;
    }
    if (event.key === 'Tab') { event.preventDefault(); event.stopPropagation(); close(); return; }
    if (event.key === 'ArrowLeft' && back) { event.preventDefault(); event.stopPropagation(); back(); }
    // → 展开二级(标签右键的「分屏与布局」与非 macOS Logo 主菜单):只在焦点停在父项上时生效
    if (event.key === 'ArrowRight') {
      const parent = active?.closest?.('.ctx-parent');
      if (parent && !isMenuItemDisabled(parent) && parent._submenuItems) {
        event.preventDefault(); event.stopPropagation();
        openCtxSubmenu(parent, parent._submenuItems);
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
  // 点组标题、分隔线、空白处不挪焦点(否则焦点掉到 body)
  menu.addEventListener('mousedown', (event) => { if (!event.target.closest?.('button')) event.preventDefault(); });
  menu.addEventListener('focusin', (event) => showMenuReason(menu, event.target.closest?.('button')));
  // 上翻锚定的菜单(状态栏「更多操作」)悬停禁用项加出原因栏时会向上生长,行整体上移;
  // 浏览器随后会在鼠标没动的情况下对新落点补发 mouseover。照单全收会让菜单在
  // 「长高 → 指针落到下一行 → 原因变短 → 缩回 → 指针又回到原行」之间逐帧抖动。
  // 只认真正移动过指针的 mouseover(坐标与上一次 mousemove 不同),合成边界事件忽略;
  // 指针一动立刻恢复跟随。鼠标离开菜单时清空坐标,下次进入照常生效。
  let pointerX = NaN;
  let pointerY = NaN;
  menu.addEventListener('mousemove', (event) => { pointerX = event.clientX; pointerY = event.clientY; });
  menu.addEventListener('mouseover', (event) => {
    if (event.clientX === pointerX && event.clientY === pointerY) return;
    const item = event.target.closest?.('button');
    if (item) showMenuReason(menu, item);
  });
  menu.addEventListener('mouseleave', () => {
    pointerX = NaN; pointerY = NaN;
    showMenuReason(menu, menu.contains(document.activeElement) ? document.activeElement : null);
  });
}

/// restore === false:关闭但不挪焦点(按在菜单外、或开新菜单前先关旧的)。
export function closeCtxMenu(restore = true) {
  const m = $('#ctx-menu');
  const inSub = !!$('#ctx-sub')?.contains?.(document.activeElement);
  closeCtxSubmenu(false);
  if (!m || m.classList.contains('hidden')) return;
  // 焦点在主菜单、二级子菜单或掉到 body(点了分隔线、组标题)都算还在菜单上,关闭后还给打开前的位置
  const focused = m.contains(document.activeElement) || inSub || document.activeElement === document.body;
  m.classList.add('hidden');
  const trigger = m._trigger;
  m._trigger = null;
  m._anchorBottom = null;
  if (trigger) trigger.setAttribute('aria-expanded', 'false');
  // 关闭钩子:菜单的宿主(如抽屉里那行)要靠它复位 hover/焦点留下的临时样式。
  // 不管怎么关(选中项、点外、Esc)都要走到这里。
  const onClose = m._onClose;
  m._onClose = null;
  if (onClose) { try { onClose(); } catch { /* 复位失败不影响菜单关闭 */ } }
  if (restore && focused && m._returnFocus?.isConnected) m._returnFocus.focus();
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

export function closeCtxSubmenu(restore = true) {
  const sub = $('#ctx-sub');
  if (!sub || sub.classList.contains('hidden')) return;
  const parent = sub._parent;
  sub.classList.add('hidden');
  sub._parent = null;
  if (parent) parent.setAttribute('aria-expanded', 'false');
  if (restore && parent?.isConnected) parent.focus();
}

function openCtxSubmenu(parent, items, { focus = true } = {}) {
  const sub = ctxSubEl();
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
  sub.innerHTML = '';
  if (sub._searchable) sub.appendChild(buildFilterBar(sub, () => closeCtxSubmenu(true)));
  sub._rowsHost = document.createElement('div');
  sub._rowsHost.className = 'menu-items-host';
  sub.appendChild(sub._rowsHost);
  renderMenuRows(sub);
  sub.classList.remove('hidden');
  // 禁用原因同样显示在二级菜单底部(与一级同一套 showMenuReason)
  if (!sub._reasonBound) {
    sub._reasonBound = true;
    sub.addEventListener('focusin', (event) => showMenuReason(sub, event.target.closest?.('button')));
    sub.addEventListener('mouseover', (event) => {
      const item = event.target.closest?.('button');
      if (item) showMenuReason(sub, item);
    });
  }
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
  const parentTop = menu && typeof parent.offsetTop === 'number' && menu.offsetHeight
    ? menuTop + (menu.clientTop || 0) + parent.offsetTop - (menu.scrollTop || 0)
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
  if (focus) (sub.querySelector('button:not([aria-disabled="true"])') || sub.querySelector('button'))?.focus();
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
  else if (it.key) menuPart(btn, 'ctx-key ctx-shortcut', it.key);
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
      // 指针悬停到别的父项时清掉前一项上残留的键盘焦点环,避免"焦点停在首项、展开在第三项"的割裂感
      if (menu.contains(document.activeElement) && document.activeElement !== btn) document.activeElement.blur?.();
      if (btn.getAttribute('aria-expanded') !== 'true') openCtxSubmenu(btn, it.submenu, { focus: false });
    });
    btn.addEventListener('click', (event) => { event.stopPropagation(); toggle(); });
    return;
  }
  btn.addEventListener('click', () => {
    if (isMenuItemDisabled(btn)) return;
    closeCtxMenu();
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
        if (menu.classList.contains('hidden')) return;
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
  if (menu.id === 'ctx-menu') closeCtxSubmenu(false);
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
    if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      const first = menu.querySelector('.menu-items-host .ctx-item:not([aria-disabled="true"])');
      first?.click();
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
  closeCtxMenu(false);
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
  renderMenuRows(menu);
  // 悬停到非父项上就收起二级(父项之间切换由各自的 mouseenter 重开)
  if (!menu._subHoverBound) {
    menu._subHoverBound = true;
    menu.addEventListener('mouseover', (event) => {
      const item = event.target.closest?.('.ctx-item');
      if (item && !item.classList.contains('ctx-parent')) closeCtxSubmenu(false);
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

/// 按钮触发的下拉菜单:点击 / Enter / Space / ↓ 打开,挂在按钮下方(右边缘对齐
/// 时向左回推);再点一次关闭。items 每次打开时重新求值,状态总是最新的。
/// opts.placement:'auto'(缺省)/ 'top' / 'bottom'。'top' 或 'auto' 且下方空间不足时,
/// 菜单底边抬到触发器上方;触发器在 #statusbar 内则锚定状态栏顶边,零遮挡整个状态栏。
/// 焦点归还与 ⋯ 一致:用鼠标打开时还给打开前的位置(通常是终端,接着打字
/// 不丢),用键盘打开时还给按钮。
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
  const MARGIN = 8;
  const GAP = 6;
  const triggerOf = (target) => (target instanceof Element ? target.closest('.nb-help-tip[data-help-tip]') : null);
  const hide = (trigger) => {
    if (trigger && trigger !== active) return;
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
    let top = rect.bottom + GAP;
    if (top + th > vh - MARGIN) {
      const above = rect.top - GAP - th;
      top = above >= MARGIN ? above : Math.max(MARGIN, Math.min(top, vh - MARGIN - th));
    }
    // 水平居中;左右越界分别夹到视口内边距
    let left = rect.left + rect.width / 2 - tw / 2;
    left = Math.max(MARGIN, Math.min(left, vw - MARGIN - tw));
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
    return true;
  };
  const show = (trigger) => {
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
  document.addEventListener('pointerover', (event) => {
    const trigger = triggerOf(event.target);
    if (!trigger || trigger.contains(event.relatedTarget)) return;
    show(trigger);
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
  document.addEventListener('scroll', () => { if (active) place(active); }, true);
  window.addEventListener('resize', () => { if (active) place(active); });
  window.addEventListener('blur', () => hide());
}

/* ---------------- 主机列表 ---------------- */

