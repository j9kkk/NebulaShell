// 终端域子模块:features
import { $, api, closeModal, hasOpenModal, openModal, state, toast } from '../core.js';
import { focusState } from './shared-state.js';
import { icon } from '../../shared/icons.js';
import { escapeHtml } from '../../shared/host-util.js';
import { activeRdpPane, setRdpReadOnly } from '../rdp.js';
import { activeVncPane, setVncReadOnly } from '../vnc.js';
import { appendTrusted, resetLine } from '../../shared/cmdline.js';
import { stripTerminalNoise } from '../../shared/term-text.js';
import { hub } from './hub.js';
import { commandCollections } from './shared-state.js';

/// 全局唯一悬浮按钮:任一会话出现选区时,定位到选区末字符后方。
/// 挂 body(fixed 定位),不随任何窗格 transform/滚动容器裁切。
let explainBubble = null;

let explainBubbleFor = null; // 当前按钮归属的 session(切会话/清选区时隐藏)
const explainReleases = new WeakMap(); // session -> 解绑函数(closeSession 显式清理)

function explainBubbleEl() {
  if (explainBubble) return explainBubble;
  explainBubble = document.createElement('button');
  explainBubble.id = 'ai-explain-bubble';
  explainBubble.type = 'button';
  explainBubble.className = 'ai-explain-bubble';
  explainBubble.textContent = '🔍';
  // tips 与原「解释选中内容」按钮一致
  explainBubble.title = '解释选中内容';
  explainBubble.setAttribute('aria-label', '解释选中内容');
  // 点击即用当前归属会话的选区发起解释;mousedown 先行,避免点击时先清掉 xterm 选区
  explainBubble.addEventListener('mousedown', (e) => e.preventDefault());
  explainBubble.addEventListener('click', (e) => {
    e.stopPropagation();
    // 先取归属会话再隐藏:hideExplainBubble 会清空 explainBubbleFor
    const s = explainBubbleFor;
    hideExplainBubble();
    const sel = s ? s.term.getSelection() : '';
    if (!sel) return toast('请先在终端中选中要解释的内容', 'error');
    (bindSelectionExplain._aiSend || ((sel) => console.warn('aiSend 未注入')))(sel, 'explain', { session: s });
  });
  document.body.appendChild(explainBubble);
  return explainBubble;
}

function hideExplainBubble() {
  if (explainBubble) explainBubble.classList.remove('show');
  explainBubbleFor = null;
}

export function bindSelectionExplain(session) {
  const compute = () => {
    const term = session.term;
    let sel = '';
    try { sel = term.getSelection(); } catch { /* ignore */ }
    if (!sel || session.paneId !== hub.focusedPaneId() || !session.pane?.isConnected) {
      if (explainBubbleFor === session) hideExplainBubble();
      return;
    }
    // 选区末字符的视口坐标:走 xterm 内部选择服务的 selectionEnd([x, y],
    // y 为含 ybase 的绝对 buffer 行),换算到可视行列再乘 cell 尺寸
    let x = 0, y = 0, ok = false;
    try {
      const svc = term._core?._selectionService;
      const end = svc?.selectionEnd;
      if (end) {
        const [endX, endAbsY] = end;
        const buf = term.buffer.active;
        const viewY = endAbsY - buf.viewportY;
        // 只处理可视区内的选区末尾(滚出视口的选区不弹按钮)
        if (viewY >= 0 && viewY < term.rows) {
          const rowsEl = term.element.querySelector('.xterm-rows');
          const dim = rowsEl?.getBoundingClientRect();
          const cellW = dim ? (dim.width / term.cols) : 8;
          const cellH = dim ? (dim.height / term.rows) : 16;
          const paneRect = session.pane.getBoundingClientRect();
          x = paneRect.left + (endX + 1) * cellW;
          y = paneRect.top + (viewY + 1) * cellH;
          ok = true;
        }
      }
    } catch { /* 内部 API 不可用:不弹按钮 */ }
    if (!ok) { if (explainBubbleFor === session) hideExplainBubble(); return; }
    const bubble = explainBubbleEl();
    explainBubbleFor = session;
    bubble.classList.add('show');
    const bw = bubble.offsetWidth || 28, bh = bubble.offsetHeight || 28;
    bubble.style.left = Math.min(x + 6, window.innerWidth - bw - 8) + 'px';
    bubble.style.top = Math.max(8, y - bh - 4) + 'px';
  };
  let selDisposable = null, scrollDisposable = null;
  try {
    selDisposable = session.term.onSelectionChange(compute) || null;
  } catch { /* 老版本 xterm 无此事件:功能降级为无悬浮按钮 */ }
  // 选区随滚动/会话切换变化:滚轮与焦点切换时重算或隐藏
  try {
    scrollDisposable = session.term.onScroll?.(() => { if (explainBubbleFor === session) compute(); }) || null;
  } catch { /* ignore */ }
  // 用户滚动(滚轮/拖滚动条)不触发 term.onScroll;捕获阶段的 scroll 又早于 xterm 自己的
  // 处理,此刻 viewportY 还是滚动前的值。推到下一帧再算,否则按钮总落后一格,选区刚滚出
  // 视口时还留在旧位置压住文字。
  let scrollFrame = 0;
  const onPaneScroll = () => {
    if (explainBubbleFor !== session || scrollFrame) return;
    scrollFrame = requestAnimationFrame(() => { scrollFrame = 0; if (explainBubbleFor === session) compute(); });
  };
  session.pane?.addEventListener?.('scroll', onPaneScroll, true);
  // 关闭会话时必须显式解绑:否则 pane 的 scroll 监听、term 的两个 Disposable 和
  // 待执行的 rAF 会一直持有已销毁的 session(features 域里唯一的手动清理点)。
  explainReleases.set(session, () => {
    if (scrollFrame) { try { cancelAnimationFrame(scrollFrame); } catch { /* ignore */ } scrollFrame = 0; }
    try { selDisposable?.dispose?.(); } catch { /* ignore */ }
    try { scrollDisposable?.dispose?.(); } catch { /* ignore */ }
    try { session.pane?.removeEventListener?.('scroll', onPaneScroll, true); } catch { /* ignore */ }
    if (explainBubbleFor === session) hideExplainBubble();
  });
}

/// 解开选中悬浮解释的全部监听(closeSession 调用),避免已关闭会话被闭包持有。
export function releaseSelectionExplain(session) {
  const release = session ? explainReleases.get(session) : null;
  if (release) { explainReleases.delete(session); release(); return; }
  if (explainBubbleFor === session) hideExplainBubble();
}

/// 历史行点击填入 / 常用命令点击执行:作用于当前活动终端,走 AI 命令块同一条
/// 发送路径(bracketed paste 包裹、拒绝控制字符与无 bracketed 时的多行),作为
/// 可信输入免回显校验;执行类立即更新命令历史与 lastCmd。
export async function feedTrusted(text, { execute = false } = {}) {
  const t = getCommandBlockTarget();
  if (!t.ok) return t;
  return submitCommandBlock(t.target, text, { execute });
}

// Keep owner identities privately: callers cannot retarget a confirmation by
// editing IDs, and replacing a tab/pane with the same ID cannot revive it.
const commandBlockTargets = new WeakMap();

function commandBlockTargetAvailability(target) {
  const owner = target && commandBlockTargets.get(target);
  if (!owner) return { ok: false, reason: '命令目标无效，请重新选择当前终端' };
  const s = target.session;
  if (state.sessions.get(target.sessionId) !== s || s.sessionId !== target.sessionId) return { ok: false, reason: '目标会话已关闭或被替换' };
  if (s.connectionEpoch !== target.connectionEpoch) return { ok: false, reason: '目标连接已变化，请重新确认' };
  if (target.activationRevision !== focusState.revision || state.activeId !== target.sessionId || state.activeTabId !== target.tabId) return { ok: false, reason: '活动终端已变化，请重新确认' };
  if (s.tabId !== target.tabId || s.paneId !== target.paneId || state.tabs.get(target.tabId) !== owner.tab
    || owner.tab.closing || owner.tab.panes.get(target.paneId) !== owner.pane
    || owner.pane.sessionId !== target.sessionId || owner.pane.el !== s.pane) return { ok: false, reason: '目标标签或窗格已变化' };
  if (s.manualDisconnect) return { ok: false, reason: '目标会话已手动断开' };
  if (s.status !== 'connected') return { ok: false, reason: '目标会话未连接' };
  if (s.readOnly) return { ok: false, reason: '目标会话处于只读模式' };
  if (!s.term || !hub.visibleSessions().includes(s)) return { ok: false, reason: '目标终端窗格不可见' };
  if (hasOpenModal()) return { ok: false, reason: '请先关闭确认对话框或其他模态窗口' };
  return { ok: true };
}

/** Capture only state.activeId at click time; never fall back to another session. */
export function getCommandBlockTarget() {
  const session = state.sessions.get(state.activeId);
  if (!session) return { ok: false, reason: '当前没有活动终端会话' };
  const tab = state.tabs.get(session.tabId);
  const pane = tab?.panes.get(session.paneId);
  if (!tab || !pane) return { ok: false, reason: '当前终端没有有效标签或窗格' };
  const host = session.host;
  const target = Object.freeze({
    session, sessionId: session.sessionId, connectionEpoch: session.connectionEpoch,
    tabId: session.tabId, paneId: session.paneId, activationRevision: focusState.revision,
    label: `${tab.customTitle || host.name || host.host} · ${host.username}@${host.host}:${host.port} · 窗格 ${[...tab.panes.keys()].indexOf(session.paneId) + 1}`,
  });
  commandBlockTargets.set(target, { tab, pane });
  const status = commandBlockTargetAvailability(target);
  return status.ok ? { ok: true, target } : status;
}

/** Eligibility for both execute and fill-only; checking does not send input. */
export function commandBlockTargetStatus(target, text) {
  const status = commandBlockTargetAvailability(target);
  if (!status.ok) return status;
  if (typeof text !== 'string' || !text.trim()) return { ok: false, reason: '命令文本为空或无效' };
  // TAB/LF/CRLF only. Reject bare CR, ESC (including paste terminators), all
  // other C0 controls, DEL and C1 controls before adding our own input framing.
  if (/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(text.replace(/\r\n/g, '\n'))) return { ok: false, reason: '命令包含不允许的控制字符' };
  if (target.session.term.modes?.bracketedPasteMode !== true) {
    if (text.includes('\n')) return { ok: false, reason: '多行命令需要终端启用 bracketed paste 模式' };
    if (text.includes('\t')) return { ok: false, reason: '含 TAB 的命令需要终端启用 bracketed paste 模式' };
  }
  return { ok: true };
}

/** Success means sent to SSH, not that the remote command has completed. */
export async function submitCommandBlock(target, text, { execute = true } = {}) {
  const status = commandBlockTargetStatus(target, text);
  if (!status.ok) return status;
  const s = target.session;
  const normalized = text.replace(/\r\n|\n/g, '\r');
  const pasted = s.term.modes?.bracketedPasteMode === true ? `\x1b[200~${normalized}\x1b[201~` : normalized;
  const previous = { histBuf: s.histBuf, lastCmd: s.lastCmd, lastOutput: s.lastOutput, collectOutput: s.collectOutput, collection: commandCollections.get(s) };
  // Store pasted newlines as LF in the history buffer, not Enter events. A later
  // manual Enter on fill-only records the block once, without protocol framing.
  // Fill-only text is trusted input: that Enter skips echo verification.
  const line = hub.lineOf(s);
  if (execute) { hub.disposeAnchor(line.anchor); resetLine(line); }
  else appendTrusted(line, text, hub.lineHooks(s));
  const histBuf = line.text;
  s.histBuf = histBuf;
  // 可信填入(历史/常用命令/AI 命令块)会整段改写这一行,灰字随之作废
  hub.hideGhost(s);
  const collection = execute ? hub.beginCommandCollection(s, text) : commandCollections.get(s);
  // No await between final eligibility and this one write; never term.paste(),
  // term.input(), broadcast, automatic Ctrl+C or automatic line clearing.
  const sent = await hub.writeSessionInput(target.sessionId, pasted + (execute ? '\r' : ''));
  if (!sent) {
    // Do not roll back newer input/commands or a replacement connection.
    if (state.sessions.get(target.sessionId) === s && s.connectionEpoch === target.connectionEpoch
      && commandCollections.get(s) === collection && s.histBuf === histBuf) {
      s.histBuf = previous.histBuf;
      if (execute) {
        s.lastCmd = previous.lastCmd;
        s.lastOutput = previous.lastOutput;
        s.collectOutput = previous.collectOutput;
        if (previous.collection) commandCollections.set(s, previous.collection);
        else commandCollections.delete(s);
      }
    }
    return { ok: false, reason: '命令发送失败，未确认发送成功' };
  }
  if (execute) hub.addCommandHistory(s, text);
  // A slow write may resolve after the user switches targets or opens a modal.
  // Never steal that focus, or reactivate the captured session after awaiting.
  if (commandBlockTargetAvailability(target).ok) { try { s.term.focus(); } catch { /* ignore */ } }
  return { ok: true };
}

export function activeSearch() {
  const s = state.sessions.get(state.activeId);
  return s ? s.search : null;
}

export function openTermSearch() {
  if (!state.sessions.size) return toast('请先连接主机', 'error');
  $('#term-search').classList.remove('hidden');
  $('#term-search-input').focus();
  $('#term-search-input').select();
}

export function closeTermSearch() {
  $('#term-search').classList.add('hidden');
  const s = state.sessions.get(state.activeId);
  if (s) {
    try { s.search?.clearDecorations?.(); } catch { /* ignore */ }
    if (!s.headless) { try { s.term?.focus(); } catch { /* ignore */ } }
  }
  $('#term-search-count').textContent = '';
}

export function doTermSearch(backwards) {
  const q = $('#term-search-input').value;
  const addon = activeSearch();
  if (!q || !addon) return;
  try {
    addon.findNext(q, { backwards: !!backwards, incremental: true });
    $('#term-search-count').textContent = '';
  } catch { /* ignore */ }
}

export function writableBroadcastSessions() {
  return [...(state.broadcast || [])].map((id) => state.sessions.get(id)).filter((s) => s && s.status === 'connected' && !s.readOnly && !s.manualDisconnect);
}

export function setBroadcast(sessionIds) {
  state.broadcast = sessionIds && sessionIds.size ? new Set(sessionIds) : null;
  refreshBroadcast();
}

export function refreshBroadcast() {
  document.body.classList.toggle('broadcasting', !!state.broadcast);
  hub.notifyTerminalStateChange();
  let bar = $('#broadcast-bar');
  if (state.broadcast) {
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'broadcast-bar';
      $('#tabbar').insertAdjacentElement('afterend', bar);
    }
    bar.classList.remove('hidden');
    bar.innerHTML = `<b>${icon('megaphone')} 广播中 → ${writableBroadcastSessions().length} 个可写会话（已选 ${state.broadcast.size}）</b><span class="grow"></span><button id="btn-broadcast-stop" class="btn sm">停止广播</button>`;
    $('#btn-broadcast-stop').addEventListener('click', () => setBroadcast(null));
  } else if (bar) {
    bar.classList.add('hidden');
  }
  const s = state.sessions.get(state.activeId);
  if (s) hub.updateStatusbar(s);
}

/// 广播范围预设:当前标签全部窗格 / 全部已连接会话 / 自定义(手动勾选即切到自定义)。
/// "当前"指 opts.sessionId(窗格工具条、右键菜单的显式目标),缺省为活动会话。
export const BROADCAST_SCOPES = [
  { value: 'tab', label: '当前标签全部窗格' },
  { value: 'all', label: '全部已连接会话' },
  { value: 'custom', label: '自定义' },
];

export function broadcastScopeIds(scope, sessions, anchor) {
  if (scope === 'tab') return sessions.filter((s) => anchor && s.tabId === anchor.tabId).map((s) => s.sessionId);
  if (scope === 'all') return sessions.map((s) => s.sessionId);
  return null;
}

export function openBroadcastPicker(opts = {}) {
  const connected = [...state.sessions.values()].filter((s) => s.status === 'connected' && !s.readOnly);
  if (state.broadcast) return setBroadcast(null); // 再点一次关闭
  if (connected.length < 1) return toast('没有已连接的会话', 'error');
  const currentId = opts.sessionId || state.activeId;
  const anchor = state.sessions.get(currentId) || null;
  document.getElementById('modal-broadcast')?.remove();
  const overlay = document.createElement('div');
  overlay.className = 'modal hidden';
  overlay.id = 'modal-broadcast';
  overlay.dataset.removeOnClose = '1';
  const scopes = BROADCAST_SCOPES.map((o) => `<label><input type="radio" name="bc-scope" value="${o.value}"${o.value === 'all' ? ' checked' : ''} /> ${o.label}</label>`).join('');
  overlay.innerHTML = `<div class="modal-card">
    <div class="modal-head"><h3>广播输入</h3><span class="spacer"></span><button class="btn icon ghost" type="button" data-modal-close title="关闭 (Esc)" aria-label="关闭">${icon('x')}</button></div>
    <div class="bc-scope" role="radiogroup" aria-label="广播范围">${scopes}</div>
    <div class="batch-hosts" id="bc-list"></div>
    <div class="modal-actions"><button class="btn" id="bc-cancel">取消</button><button class="btn primary" id="bc-ok">开始广播</button></div></div>`;
  const list = overlay.querySelector('#bc-list');
  // 默认全部已连接会话(广播的典型意图是"下发到所有"),"当前"会话置顶
  const ordered = [...connected].sort((a, b) => (a.sessionId === currentId ? -1 : b.sessionId === currentId ? 1 : 0));
  for (const s of ordered) {
    const label = document.createElement('label');
    label.innerHTML = `<input type="checkbox" value="${s.sessionId}" checked /> ${escapeHtml(s.host.name)} · ${escapeHtml(s.host.username)}@${escapeHtml(s.host.host)}${s.sessionId === currentId ? ' <span class="tag">当前</span>' : ''}`;
    list.appendChild(label);
  }
  const tabScope = overlay.querySelector('input[name="bc-scope"][value="tab"]');
  if (!anchor || !connected.some((s) => s.tabId === anchor.tabId)) tabScope.disabled = true;
  overlay.querySelector('.bc-scope').addEventListener('change', (event) => {
    const ids = broadcastScopeIds(event.target.value, ordered, anchor);
    if (!ids) return;
    for (const box of list.querySelectorAll('input[type="checkbox"]')) box.checked = ids.includes(box.value);
  });
  list.addEventListener('change', () => {
    const boxes = [...list.querySelectorAll('input[type="checkbox"]')];
    const picked = boxes.filter((b) => b.checked).map((b) => b.value);
    const match = ['tab', 'all'].find((scope) => {
      const ids = broadcastScopeIds(scope, ordered, anchor);
      return !(scope === 'tab' && tabScope.disabled) && ids.length === picked.length && ids.every((id) => picked.includes(id));
    }) || 'custom';
    overlay.querySelector(`input[name="bc-scope"][value="${match}"]`).checked = true;
  });
  overlay.querySelector('#bc-cancel').addEventListener('click', () => closeModal(overlay));
  overlay.querySelector('#bc-ok').addEventListener('click', () => {
    const ids = [...list.querySelectorAll('input:checked')].map((i) => i.value);
    closeModal(overlay);
    if (!ids.length) return toast('请至少选择一个会话', 'error');
    setBroadcast(new Set(ids));
    toast(`广播已开启:${ids.length} 个会话`, 'success');
  });
  document.body.appendChild(overlay);
  openModal(overlay);
}

export async function toggleReadonly(sessionId = state.activeId) {
  // RDP / VNC 桌面没有 SSH 会话:只读开关作用于"当前焦点桌面窗格",在输入出口拦截
  const rdpPane = activeRdpPane();
  if (!sessionId && rdpPane) {
    setRdpReadOnly(rdpPane, !rdpPane.readOnly);
    toast(rdpPane.readOnly ? '已开启只读模式' : '已关闭只读模式', 'success');
    return;
  }
  const vncPane = activeVncPane();
  if (!sessionId && vncPane) {
    setVncReadOnly(vncPane, !vncPane.readOnly);
    toast(vncPane.readOnly ? '已开启只读模式' : '已关闭只读模式', 'success');
    return;
  }
  const s = state.sessions.get(sessionId);
  if (!s || s.status !== 'connected') return;
  const previous = s.readOnly;
  s.readOnly = !previous;
  // 只读后输入被丢弃,灰字不可能被采纳,留在屏上只会误导
  if (s.readOnly) hub.hideGhost(s);
  refreshBroadcast();
  try { await api('ssh:setReadonly', { sessionId: s.sessionId, readOnly: s.readOnly }); }
  catch { s.readOnly = previous; refreshBroadcast(); return toast('切换只读失败', 'error'); }
  if (state.activeId === s.sessionId) hub.updateStatusbar(s);
  toast(s.readOnly ? '已开启只读模式' : '已关闭只读模式', 'success');
}

export function clearActiveTerm(sessionId = state.activeId) {
  const s = state.sessions.get(sessionId);
  if (!s) return;
  // 屏幕被清空后灰字没有来源,立刻收起(清屏不经过终端解析器,收不到 CSI 钩子)
  hub.hideGhost(s);
  try { s.term.clear(); s.term.write('\x1b[2J\x1b[H'); } catch { /* ignore */ }
  // 清屏的各入口(底栏按钮/⌘K/命令面板/右键菜单)都会把焦点留在按钮或菜单上,
  // 用户还得再点一下终端才能敲命令。这里把焦点还给刚清的那个终端,后台标签
  // 页里的终端不抢(反正 hidden 聚焦不上),模态开着时也不抢(同 activateSession)。
  const tab = state.tabs.get(s.tabId);
  if (tab && state.activeTabId === tab.id && !hasOpenModal()) {
    try { s.term.focus(); } catch { /* ignore */ }
  }
}

/// AI 工具 read_terminal:读指定会话 xterm 缓冲区最近 n 行(n 上限 500),
/// 过 stripTerminalNoise 去控制序列(写法同上方 __NB_TERM_TEXT__ 的 buffer 遍历)。
/// 空行按屏幕原样保留;只裁掉末尾整段空白,让模型看到的是用户实际可见内容。
export function readTerminalLines(session, n = 500) {
  if (!session || !session.term || !session.term.buffer) return '';
  const limit = Math.max(1, Math.min(500, Number(n) || 500));
  const buf = session.term.buffer.active;
  if (!buf) return '';
  const from = Math.max(0, buf.length - limit);
  const lines = [];
  for (let i = from; i < buf.length; i++) {
    const line = buf.getLine(i);
    lines.push(stripTerminalNoise(line ? line.translateToString(true) : ''));
  }
  return lines.join('\n').replace(/\n+$/, '');
}

// 子模块调用表:注册本文件供其它子模块(与测试替身)调用的函数。
Object.assign(hub, {
  activeSearch,
  bindSelectionExplain,
  broadcastScopeIds,
  clearActiveTerm,
  closeTermSearch,
  commandBlockTargetAvailability,
  commandBlockTargetStatus,
  doTermSearch,
  explainBubbleEl,
  feedTrusted,
  getCommandBlockTarget,
  hideExplainBubble,
  openBroadcastPicker,
  openTermSearch,
  readTerminalLines,
  refreshBroadcast,
  releaseSelectionExplain,
  setBroadcast,
  submitCommandBlock,
  toggleReadonly,
  writableBroadcastSessions,
});
