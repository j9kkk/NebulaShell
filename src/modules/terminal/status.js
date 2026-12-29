// 终端域子模块:status
import { $, activeTab, api, askConfirm, askPrompt, hasOpenModal, parseFpError, state, stripFpMark, toast } from '../core.js';
import { focusState, lastResize } from './shared-state.js';
import { renderMonitorBar, renderMonitorDrawer } from '../monitor.js';
import { syncFilePanesForSession } from '../sftp.js';
import { fmtSize } from '../../shared/format.js';
import { hub } from './hub.js';

/// 会话状态变化后刷新标签外观(标题与状态点取自该标签的主会话)
export function updateTab(session) {
  hub.syncTabChrome();
  hub.syncPaneButtons(state.tabs.get(session?.tabId) || activeTab());
  syncPaneStatusBanner(session);
}

// 断开原因的中文摘要。状态栏只有一行,英文原文(如 "All configured authentication
// methods failed")实测要 480px,在 1080px 以下的窗口必然被省略号截断,而它恰恰是
// 用户最需要读懂的信息。这里把常见的几类归成几个短词,完整原文仍放在 title 里。
// 认不出来的原因原样返回 —— 宁可显示原文被截断,也不要编一个错的分类。
// 注意入参是**未剥离**的 error:指纹标记 [NB-FP ...] 只在这里还认得出来,
// 展示前才 strip(见 updateStatusbar)。
export function disconnectReasonSummary(why) {
  const text = String(why || '').trim();
  if (!text) return '';
  if (parseFpError(text)) return '主机指纹已变更';
  const clean = stripFpMark(text);
  if (/auth|password|credential|private.?key|unknown.?key|permission denied|认证|密码|私钥/i.test(clean)) return '认证失败';
  if (/timed? ?out|timeout|超时/i.test(clean)) return '连接超时';
  if (/refused|拒绝/i.test(clean)) return '连接被拒绝';
  if (/reset|broken pipe|eof|keepalive|断开|重置/i.test(clean)) return '连接被重置';
  if (/unreachable|no route|host is down|无法访问|不可达/i.test(clean)) return '主机不可达';
  if (/dns|resolve|name or service|not known|域名/i.test(clean)) return '域名解析失败';
  return clean;
}

/// 局域网地址判断:RFC1918/回环,mDNS `.local`,以及不带点的裸主机名(单标签名只会
/// 在本地网段被解析)。这类目标在 macOS 15+ 上要先过「本地网络」隐私闸门,被拦时
/// connect() 返回 EHOSTUNREACH,与「主机真不可达」文案完全相同,只能靠地址形态
/// 区分,好在提示里给出可操作的那一条。
export function isPrivateHost(host) {
  const h = String(host || '').trim().replace(/^\[|\]$/g, '');
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
  }
  return /\.local$/i.test(h) || (h !== '' && !h.includes('.') && !h.includes(':'));
}

/// 会话级诊断摘要同步:**与是否为活动会话无关**。监控面板按主机聚合展示所有会话,
/// 后台会话掉线/失败/取消时也必须留下脱敏后的摘要与原文,否则卡片会退回未处理的
/// lastError(指纹变更场景会把 `[NB-FP ...]` 机读标记直接透出),或停留在旧状态。
/// 连上/连接中则清空旧摘要。返回本次摘要与去标记原文,供状态栏文案复用。
export function syncSessionDiag(session, error = session?.lastError) {
  if (!session) return { summary: '', raw: '' };
  if (session.status === 'connected' || session.status === 'connecting') {
    session._diagSummary = '';
    session._diagRaw = '';
    return { summary: '', raw: '' };
  }
  // 手动断开没有"原因"可言,lastError 可能还是上一次失败的残留,一并隐去。
  // 摘要要拿未剥离的原文:指纹标记只在 strip 前认得出来。
  const summary = session.manualDisconnect ? '' : disconnectReasonSummary(error);
  const raw = session.manualDisconnect ? '' : stripFpMark(error);
  session._diagSummary = summary || (session.manualDisconnect ? '已手动断开连接' : '连接已断开');
  session._diagRaw = raw || '';
  return { summary, raw: raw || '' };
}

export function updateStatusbar(session, error = session?.lastError) {
  hub.notifyTerminalStateChange();
  const bar = $('#statusbar');
  const dot = $('#status-dot');
  const text = $('#status-text');
  const btnRe = $('#btn-reconnect');
  const btnDis = $('#btn-disconnect');
  const btnMore = $('#btn-session-more');
  const logBadge = $('#log-badge');
  const logBadgeText = $('#log-badge-text');
  const roBadge = $('#ro-badge');
  const hint = $('#status-hint');
  // 断线提示默认收起,只有"断开"分支按需打开,免得各分支各写一遍显隐
  const setHint = (txt) => {
    if (!hint) return;
    hint.classList.toggle('hidden', !txt);
    if (txt) hint.textContent = txt;
  };
  setHint('');
  // 按钮一律常驻、用禁用态表达可用性,不再随状态显隐 —— 此前"断开↔重连"互换、
  // 三个会话按钮随状态出现/消失,都会让整排按钮左右跳动,热区不固定。
  // 禁用原因写进 title,而不是让用户点了才知道为什么没反应。
  // 处理函数里的状态防御保持不变(禁用按钮本就点不动)。
  const setBtn = (btn, enabled, why) => { if (!btn) return; btn.disabled = !enabled; if (why) btn.title = why; };
  const emitStatus = (s) => {
    if (typeof document !== 'undefined' && typeof CustomEvent !== 'undefined') {
      document.dispatchEvent?.(new CustomEvent('nebula:session-status', { detail: { session: s } }));
    }
  };
  if (!session) {
    bar?.classList?.add?.('session-idle');
    if (dot) dot.className = 'dot idle';
    if (text) { text.textContent = '就绪 — 尚未建立连接'; text.title = ''; }
    for (const b of [btnRe, btnDis, btnMore]) setBtn(b, false, '未建立连接');
    logBadge?.classList?.add?.('hidden');
    logBadge?.classList?.remove?.('paused');
    roBadge?.classList?.add?.('hidden');
    emitStatus(null);
    return;
  }
  bar?.classList?.remove?.('session-idle');
  // 诊断摘要与活动状态无关,统一在这里维护(后台会话由调用方直接 syncSessionDiag)。
  const diag = syncSessionDiag(session, error);
  const label = `${session.host.username}@${session.host.host}:${session.host.port}`;
  const connected = session.status === 'connected';
  const connecting = session.status === 'connecting';
  const logOn = !!session.logActive && connected;
  const logPaused = !!session.logActive && !connected;
  // 徽标是「会话录制」的统一出口:cast(录像)与 text/raw(文本)只是存储格式,
  // 文案不再分两套;红点=正在录制,点击即停止(session.record 的第二个入口)。
  const recName = String(session.logFile || '').replace(/\\/g, '/').split('/').pop();
  const recSize = session.logBytes ? `（${fmtSize(session.logBytes)}）` : '';
  const recTitle = session.logBusy ? '正在处理录制操作…'
    : logOn ? `停止录制${recName ? ' · ' + recName : ''}${recSize}`
    : logPaused ? '录制已暂停（未连接），重连后自动继续 · 点击停止'
    : connected ? '开始录制会话' : '连接后才能录制会话';
  roBadge?.classList?.toggle?.('hidden', !session.readOnly);
  setBtn(btnMore, true, '更多会话操作（录制 / 清屏 / 只读 / 广播 / 诊断）');
  // 录制/清屏/只读三个动作的唯一入口是「⋯」更多菜单与命令注册表(含右键菜单);
  // 状态栏不再有隐藏代理按钮,这里也不再同步它们的 disabled / 录制配色。
  if (logBadge) {
    logBadge.classList?.toggle?.('hidden', !session.logActive);
    logBadge.classList?.toggle?.('paused', logPaused);
    logBadge.title = recTitle;
    if (logBadgeText) logBadgeText.textContent = logPaused ? '录制暂停' : '录制中';
  }
  if (connected) {
    if (dot) dot.className = 'dot connected';
    if (text) {
      const fileOnly = session.headless ? ' · 仅文件' : '';
      const broadcast = state.broadcast && state.broadcast.has(session.sessionId) ? ' · 广播中' : '';
      const busy = session.writeOverflow ? ' · 输入缓冲已满' : session.writeBusy ? ' · 输入繁忙' : '';
      text.textContent = `已连接 ${label}${fileOnly}${broadcast}${busy}`;
      text.title = session.writeOverflow
        ? '终端写入繁忙，本地待发送缓冲已满，请稍候重试'
        : session.writeBusy
          ? '远端写入繁忙，按键正按序排队发送'
          : '';
    }
    if (session.writeOverflow) setHint('输入缓冲已满，请稍候重试');
    else if (session.writeBusy) setHint('输入繁忙，正在排队发送…');
    setBtn(btnRe, false, '已连接');
    setBtn(btnDis, true, '断开连接');
  } else if (connecting) {
    if (dot) dot.className = 'dot connecting';
    if (text) {
      text.textContent = `正在连接 ${label}…`;
      text.title = '';
    }
    setBtn(btnRe, false, '正在连接');
    setBtn(btnDis, true, '取消连接');
  } else {
    if (dot) dot.className = 'dot ' + session.status;
    const seconds = Math.max(0, Math.ceil(((session.reconnectDueAt || 0) - Date.now()) / 1000));
    const retry = session.reconnectScheduled ? ` · 自动重连 ${session.reconnectAttempt}/3（${seconds} 秒后）` : '';
    // 摘要已在函数开头由 syncSessionDiag 统一维护,这里只取来渲染。
    const summary = diag.summary;
    const displayError = diag.raw;
    if (text) {
      text.textContent = `已断开 ${label}` + (summary ? ` · ${summary}` : '') + retry;
      // 完整原因留在这里:状态栏只有一行,英文原文动辄 480px,只能靠悬停读全。
      text.title = displayError || '';
    }
    // 横幅不再覆盖活动窗格,这条提示是用户唯一能看见的「怎么连回去」。
    // 自动重连排期时改成"立即重连",与横幅此前同一套语义。
    // 局域网目标被 macOS「本地网络」隐私闸门拦截时同样报 No route to host(见
    // isPrivateHost 注释),这里直接给出系统设置里的具体开关,省得用户当成主机坏了。
    const lanTip = summary === '主机不可达' && isPrivateHost(session.host.host)
      ? '（局域网连不上：到 系统设置 → 隐私与安全性 → 本地网络 允许 NebulaShell）'
      : '';
    setHint((session.reconnectScheduled ? '按 Enter 立即重连' : '按 Enter 重连') + lanTip);
    setBtn(btnRe, true, '重连（也可按 Enter）');
    setBtn(btnDis, !!session.reconnectScheduled, session.reconnectScheduled ? '取消自动重连' : '连接已断开');
  }
  emitStatus(session);
}

/// 重刷所有窗格的横幅。横幅显隐取决于"谁在活动",光刷自己那一个会在切换焦点后
/// 留下错位(旧活动窗格该出现的横幅没有出现)。
export function syncAllPaneStatusBanners() {
  for (const s of state.sessions.values()) syncPaneStatusBanner(s);
}

export function syncPaneStatusBanner(session, error = session?.lastError) {
  const pane = session?.pane;
  if (!pane || typeof pane.querySelector !== 'function') return;
  let el = pane.querySelector('.pane-status-banner');
  const active = !!session && state.activeId === session.sessionId;
  if (session.status === 'connected' || active) { if (el) el.remove(); return; }
  // 首次建立连接(打开标签/新建会话未曾连接过)时窗格内不展示横幅,由标签栏与底部状态栏提供连接反馈,避免重复
  if (session.status === 'connecting' && !session.everConnected) {
    if (el) el.remove();
    return;
  }
  if (!el) {
    el = document.createElement('div');
    el.className = 'pane-status-banner';
    pane.appendChild(el);
  }
  const label = `${session.host.username}@${session.host.host}:${session.host.port}`;
  const connecting = session.status === 'connecting';
  const seconds = Math.max(0, Math.ceil(((session.reconnectDueAt || 0) - Date.now()) / 1000));
  const retry = !connecting && session.reconnectScheduled ? ` · 自动重连 ${session.reconnectAttempt}/3（${seconds} 秒后）` : '';
  // 手动断开没有"原因"可言,lastError 可能还是上一次失败的残留,一并隐去。
  const displayError = !connecting && !session.manualDisconnect ? stripFpMark(error) : '';
  const text = connecting ? `正在连接 ${label}…` : `已断开 ${label}` + (displayError ? `（${displayError}）` : '') + retry;
  el.className = 'pane-status-banner' + (connecting ? ' connecting' : ' disconnected');
  // 长错误在横幅里会省略号截断,完整原因放 title 悬停可读。
  el.title = displayError || '';
  el.replaceChildren();
  const dot = document.createElement('span');
  dot.className = 'psb-dot';
  const body = document.createElement('span');
  body.className = 'psb-text';
  body.textContent = text;
  el.appendChild(dot);
  el.appendChild(body);
  if (!connecting) {
    const hint = document.createElement('span');
    hint.className = 'psb-hint';
    hint.textContent = session.reconnectScheduled ? '按 Enter 立即重连' : '按 Enter 重新连接';
    el.appendChild(hint);
  }
}

// 指纹变更:后端在连接错误里附加可机读标记 [NB-FP host:port|旧指纹|新指纹],
// 解析见 core.js 的 parseFpError。这里是"变更后如何恢复"的交互。
/// 指纹变更的一键恢复:确认后删除该记录并重连。
/// 关键在"确认"而非"自动":变更可能是重装,也可能是中间人。弹窗把当前/上次指纹
/// 都摆出来,且默认焦点落在"取消"(见 core.js 的 defaultFocus),
/// 逼用户做出明确判断 —— 这仍是安全提示,只是不再让用户自己去翻指纹列表。
export async function offerFpRetrust(session, info) {
  const ok = await askConfirm(
    `服务器「${info.key}」的 SSH 主机指纹与本地记录不一致。\n\n` +
    `本地记录：${info.stored}\n服务器出示：${info.current}\n\n` +
    '服务器重装系统、更换主机密钥会如此；被中间人冒充也会如此。\n' +
    '确认这是你的服务器后，可删除旧记录并重新信任（若无法确认，请先核实服务器状态）。',
    { title: '服务器指纹已变更', okText: '重新信任并重连', cancelText: '不信任（取消）', danger: true, defaultFocus: 'cancel' },
  );
  if (!ok) return;
  try {
    await api('fingerprints:delete', { id: info.key });
  } catch (e) {
    toast('删除指纹失败:' + (e?.message || '未知错误'), 'error');
    return;
  }
  // Reuse the same terminal, pane and tab; only transport is replaced.
  if (!session || state.sessions.get(session.sessionId) !== session) return;
  await reconnectSession(session.sessionId);
}

const MAX_RETRIES = 3;

export function isRetryableNetworkError(why) {
  const text = String(why || '');
  if (parseFpError(text) || /auth|password|credential|private.?key|fingerprint|unknown.?key|cancel|认证|密码|私钥|指纹|取消/i.test(text)) return false;
  return /network|socket|connection|timed? ?out|timeout|reset|broken pipe|eof|keepalive|disconnect|closed|连接|网络|超时|断开/i.test(text);
}

function cancelReconnect(s) {
  clearTimeout(s.reconnectTimer);
  clearInterval(s.reconnectCountdownTimer);
  s.reconnectCountdownTimer = null;
  s.reconnectDueAt = null;
  s.reconnectTimer = null;
  s.reconnectScheduled = false;
}

export const SSH_WRITE_QUEUE_MAX_BYTES = 256 * 1024;
export const SSH_WRITE_QUEUE_MAX_ENTRIES = 256;
const SSH_WRITE_BUSY_TOAST_COOLDOWN_MS = 3000;
const utf8Encoder = typeof TextEncoder === 'function' ? new TextEncoder() : null;
const sessionWriteQueues = new WeakMap();

function utf8ByteLength(text) {
  const str = String(text ?? '');
  if (utf8Encoder) return utf8Encoder.encode(str).length;
  let bytes = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function syncSessionWriteFeedback(s, { busy, overflow, queuedBytes }) {
  if (!s) return;
  const nextBusy = !!busy;
  const nextOverflow = !!overflow;
  const nextBytes = Math.max(0, Number(queuedBytes) || 0);
  const changed = !!s.writeBusy !== nextBusy || !!s.writeOverflow !== nextOverflow;
  s.writeBusy = nextBusy;
  s.writeOverflow = nextOverflow;
  s.writeQueuedBytes = nextBytes;
  if (changed && state.activeId === s.sessionId) {
    hub.updateStatusbar(s);
  }
}

/// 清空某会话当前连接代次的本地待发写队列：断开/重连/销毁时立即唤醒并拒绝未发出的排队条目，
/// 已在途的那一次 ssh:write 仍按其自身 IPC 结果自然收口，不阻塞新一代连接。
export function resetSessionWriteQueue(s) {
  if (!s) return;
  const q = sessionWriteQueues.get(s);
  if (q) {
    q.cancelled = true;
    sessionWriteQueues.delete(s);
    const pending = q.items.splice(0);
    q.queuedBytes = 0;
    for (const entry of pending) {
      if (entry.rethrow) entry.reject(new Error('会话已断开'));
      else entry.resolve(false);
    }
  }
  syncSessionWriteFeedback(s, { busy: false, overflow: false, queuedBytes: 0 });
}

function dispatchSessionWrite(s, q, entry) {
  let req;
  try {
    req = Promise.resolve(api('ssh:write', { sessionId: s.sessionId, data: entry.data }));
  } catch (err) {
    req = Promise.reject(err);
  }
  req.then(
    () => {
      entry.resolve(true);
      drainSessionWriteQueue(s, q);
    },
    (err) => {
      if (entry.rethrow) entry.reject(err);
      else entry.resolve(false);
      drainSessionWriteQueue(s, q);
    },
  );
}

function drainSessionWriteQueue(s, q) {
  if (q.cancelled || sessionWriteQueues.get(s) !== q) {
    q.inFlight = false;
    return;
  }
  while (q.items.length > 0) {
    const next = q.items.shift();
    q.queuedBytes = Math.max(0, q.queuedBytes - next.bytes);
    const valid = state.sessions.get(s.sessionId) === s
      && (s.connectionEpoch || 0) === next.epoch
      && s.status === 'connected'
      && !s.manualDisconnect
      && !s.readOnly;
    if (!valid) {
      if (next.rethrow) next.reject(new Error('会话已断开或处于只读模式'));
      else next.resolve(false);
      continue;
    }
    const stillOverflow = q.queuedBytes >= SSH_WRITE_QUEUE_MAX_BYTES || q.items.length >= SSH_WRITE_QUEUE_MAX_ENTRIES;
    syncSessionWriteFeedback(s, {
      busy: q.items.length > 0 || !!s.writeBusy,
      overflow: stillOverflow,
      queuedBytes: q.queuedBytes,
    });
    dispatchSessionWrite(s, q, next);
    return;
  }
  q.inFlight = false;
  syncSessionWriteFeedback(s, { busy: false, overflow: false, queuedBytes: 0 });
}

function enqueueSessionWrite(s, data, { lifecycle = false, rethrow = false } = {}) {
  const fail = (msg) => (rethrow ? Promise.reject(new Error(msg)) : Promise.resolve(false));
  if (!s || state.sessions.get(s.sessionId) !== s || s.status !== 'connected' || s.readOnly || s.manualDisconnect || (!lifecycle && hasOpenModal())) {
    return fail('会话不可写');
  }
  const epoch = s.connectionEpoch || 0;
  let q = sessionWriteQueues.get(s);
  if (q && (q.cancelled || q.epoch !== epoch)) {
    resetSessionWriteQueue(s);
    q = null;
  }
  if (!q) {
    q = { epoch, inFlight: false, items: [], queuedBytes: 0, cancelled: false, lastOverflowToastAt: 0 };
    sessionWriteQueues.set(s, q);
  }
  const text = String(data ?? '');
  const bytes = utf8ByteLength(text);

  return new Promise((resolve, reject) => {
    const entry = { data: text, bytes, epoch, lifecycle, rethrow, resolve, reject };
    if (!q.inFlight && q.items.length === 0) {
      q.inFlight = true;
      dispatchSessionWrite(s, q, entry);
      return;
    }
    if (q.queuedBytes + bytes > SSH_WRITE_QUEUE_MAX_BYTES || q.items.length >= SSH_WRITE_QUEUE_MAX_ENTRIES) {
      syncSessionWriteFeedback(s, { busy: true, overflow: true, queuedBytes: q.queuedBytes });
      const now = Date.now();
      if (now - q.lastOverflowToastAt >= SSH_WRITE_BUSY_TOAST_COOLDOWN_MS) {
        q.lastOverflowToastAt = now;
        toast('终端输入繁忙，本地待发送缓冲已满，请稍候重试', 'warn');
      }
      if (rethrow) reject(new Error('终端输入缓冲已满'));
      else resolve(false);
      return;
    }
    q.items.push(entry);
    q.queuedBytes += bytes;
    syncSessionWriteFeedback(s, { busy: true, overflow: false, queuedBytes: q.queuedBytes });
  });
}

export async function disconnectSession(sessionId) {
  const s = state.sessions.get(sessionId);
  if (s) {
    cancelReconnect(s);
    s.connectionEpoch = (s.connectionEpoch || 0) + 1;
    s.manualDisconnect = true;
    s.status = 'disconnected';
    state.metrics?.delete?.(sessionId);
    resetSessionWriteQueue(s);
    hub.hideGhost(s);
    // 后端断连不发 ssh:status(事件只覆盖网络侧断开),这里直接同步文件分屏状态。
    syncFilePanesForSession(sessionId);
    updateTab(s);
    // 后台会话同样要落脱敏诊断摘要并重绘监控面板:面板按主机聚合所有会话,
    // 不是活动会话时状态栏不动,但卡片/诊断卡必须立刻反映断开。
    syncSessionDiag(s);
    if (state.activeId === sessionId) {
      updateStatusbar(s);
      // 断开后监控条要收起,把宽度让给断开原因与重连引导(见 renderMonitorBar)。
      // 后端不发 ssh:status,这条路径不刷就会留下整块空仪表。
      renderMonitorBar();
    } else {
      renderMonitorDrawer();
    }
    hub.refreshBroadcast();
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent('nb:session-status', { detail: { sessionId, status: 'disconnected' } }));
    }
  }
  try { await api('ssh:disconnect', { sessionId }); return true; } catch { return false; }
}

export function writeSessionInput(sessionId, data) {
  const s = state.sessions.get(sessionId);
  return enqueueSessionWrite(s, data, { lifecycle: false, rethrow: false });
}

export async function runSessionConnection(s, automatic = false) {
  if (state.sessions.get(s.sessionId) !== s) return false;
  const epoch = s.connectionEpoch = (s.connectionEpoch || 0) + 1;
  state.metrics?.delete?.(s.sessionId);
  resetSessionWriteQueue(s);
  hub.resetCommandCapture(s);
  s.manualDisconnect = false;
  s.status = 'connecting';
  updateTab(s);
  // 后台会话进入 connecting 也要同步摘要(清空旧错误)并重绘面板
  syncSessionDiag(s);
  if (state.activeId === s.sessionId) {
    updateStatusbar(s);
    // 连接中监控条没有数据,先收起;连上之后由 handleSessionStatus 重新放出
    renderMonitorBar();
  } else {
    renderMonitorDrawer();
  }
  hub.refreshBroadcast();
  try {
    const descriptor = s.connection;
    const result = await api(descriptor.kind === 'quick' ? 'ssh:connectQuick' : 'ssh:connect', descriptor.kind === 'quick'
      ? { host: descriptor.host, sessionId: s.sessionId, connectionEpoch: epoch }
      : { hostId: descriptor.hostId, sessionId: s.sessionId, connectionEpoch: epoch });
    if (state.sessions.get(s.sessionId) !== s || s.connectionEpoch !== epoch || s.manualDisconnect) return false;
    if (result?.cancelled) {
      s.status = 'disconnected';
      updateTab(s);
      syncSessionDiag(s);
      if (state.activeId === s.sessionId) {
        updateStatusbar(s);
        renderMonitorBar();
      } else {
        renderMonitorDrawer();
      }
      hub.refreshBroadcast();
      return false;
    }
    if (s.status === 'connecting') handleSessionStatus({ sessionId: s.sessionId, state: 'connected' });
    if (s.status !== 'connected') return false;
    // 连接即录的日志文件建不了(权限/磁盘):连接本身不受影响,但要让用户看见
    if (result?.logError) toast('自动录制会话失败：' + result.logError, 'error');
    if (s.readOnly) await api('ssh:setReadonly', { sessionId: s.sessionId, readOnly: true });
    // initcmd is lifecycle input, not modal-scoped user input. Epoch/status still gate it.
    if (s.host.initcmd && !s.initcmdExecuted && !s.readOnly && state.sessions.get(s.sessionId) === s && s.connectionEpoch === epoch && !s.manualDisconnect && s.status === 'connected') {
      await enqueueSessionWrite(s, s.host.initcmd + '\r', { lifecycle: true, rethrow: true });
      s.initcmdExecuted = true;
    }
    return true;
  } catch (e) {
    if (state.sessions.get(s.sessionId) !== s || s.connectionEpoch !== epoch || s.manualDisconnect) return false;
    const why = e?.message || String(e);
    s.status = 'error';
    s.lastError = why;
    updateTab(s);
    syncSessionDiag(s, why);
    if (state.activeId === s.sessionId) {
      updateStatusbar(s, why);
      renderMonitorBar();
    } else {
      renderMonitorDrawer();
    }
    hub.refreshBroadcast();
    const fp = parseFpError(why);
    if (fp) offerFpRetrust(s, fp);
    else if (automatic) scheduleReconnect(s.sessionId, why);
    else toast('连接失败：' + stripFpMark(why), 'error');
    return false;
  }
}

export async function reconnectSession(sessionId) {
  const s = state.sessions.get(sessionId);
  if (!s || s.reconnectStarting || s.status === 'connected' || s.status === 'connecting') return false;
  s.reconnectStarting = true;
  cancelReconnect(s);
  s.reconnectAttempt = 0;
  const disconnectEpoch = (s.connectionEpoch || 0) + 1;
  try {
    await disconnectSession(sessionId);
    if (state.sessions.get(sessionId) !== s || s.connectionEpoch !== disconnectEpoch) return false;
    return await runSessionConnection(s);
  } finally {
    s.reconnectStarting = false;
  }
}

// Retry only a previously established connection, never initial auth/setup failure.
export function scheduleReconnect(sessionId, why) {
  const s = state.sessions.get(sessionId);
  if (!s || !s.everConnected || s.manualDisconnect || s.reconnectTimer || s.reconnectAttempt >= MAX_RETRIES || !isRetryableNetworkError(why)) return false;
  s.reconnectAttempt += 1;
  s.reconnectScheduled = true;
  const delay = 1000 * 2 ** (s.reconnectAttempt - 1);
  s.reconnectDueAt = Date.now() + delay;
  s.reconnectCountdownTimer = setInterval(() => {
    if (state.activeId === sessionId) updateStatusbar(s, why);
    // 倒计时也要推进非活动窗格的横幅,否则后台分屏显示的秒数会冻结。
    syncPaneStatusBanner(s, why);
  }, 1000);
  s.reconnectTimer = setTimeout(() => {
    cancelReconnect(s);
    if (state.sessions.get(sessionId) !== s || s.manualDisconnect || s.status === 'connected' || s.status === 'connecting') return;
    runSessionConnection(s, true);
  }, delay);
  if (state.activeId === sessionId) updateStatusbar(s, why);
  syncPaneStatusBanner(s, why);
  return true;
}

export function handleSessionStatus({ sessionId, state: status, error, reason, code }) {
  const s = state.sessions.get(sessionId);
  if (!s || s.manualDisconnect) return false;
  s.status = status;
  s.lastError = error || '';
  if (status === 'connected') {
    cancelReconnect(s);
    s.everConnected = true;
    s.reconnectAttempt = 0;
    // 新连接(含重连)的远端 PTY 是全新 shell:即使行列与上次相同也必须同步一次。
    lastResize.delete(s);
    hub.scheduleResizeSync();
    // 后台/手动重连成功不一定会再收到 ssh:status 事件:在这里主动解除文件分屏
    // 的 stale 并强制刷新目录(含纯文件分屏的 headless 传输会话)。
    syncFilePanesForSession(sessionId);
  } else if (status === 'disconnected' || status === 'error' || status === 'exited') {
    lastResize.delete(s);
    resetSessionWriteQueue(s);
    hub.hideGhost(s);
    // 日志跟会话走:断开只写标记并显示"已暂停",不停止录制,重连后继续写
    // 同一个文件。唯一停止入口是用户操作、关闭会话/标签和应用退出。
    const why = error || (reason === 'network' ? 'network connection closed' : '');
    if (why && code == null) scheduleReconnect(sessionId, why);
  }
  updateTab(s);
  // 诊断摘要与活动状态无关:后台会话掉线/失败也要留下脱敏摘要与原文
  syncSessionDiag(s, error);
  if (state.activeId === sessionId) updateStatusbar(s, error);
  hub.refreshBroadcast();
  renderMonitorBar();
  // 状态栏只反映活动会话;后台会话的状态变化靠重绘监控抽屉体现
  if (state.activeId !== sessionId) renderMonitorDrawer();
  if (typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('nb:session-status', { detail: { sessionId, status } }));
  }
  return true;
}

export async function connectHost(hostId, paneId, opts = {}) {
  const host = state.hosts.find((h) => h.id === hostId);
  if (!host) return;
  // 远程桌面主机走图形桌面窗格,不创建 SSH 会话(协议在主机库里就是唯一分叉点)
  const proto = String(host.protocol || 'ssh');
  if (proto === 'rdp') return hub.openRdpHost(host, opts);
  if (proto === 'vnc') return hub.openVncHost(host, opts);
  // 仅当显式传入 reuseExisting 时才切到已有会话;默认行为直接新建标签(或就地复用当前空白标签)
  if (opts.reuseExisting && !opts.force) {
    const existing = [...state.sessions.values()].find((s) => s.host.id === hostId && ['connected', 'connecting'].includes(s.status));
    if (existing) { hub.activateSession(existing.sessionId); return existing; }
  }
  let targetTabId = opts.tabId;
  let targetPaneId = paneId;
  if (!targetPaneId && !targetTabId) {
    const curTab = activeTab();
    if (curTab && curTab.panes.size === 1 && !curTab.sessionId) {
      const onlyPane = [...curTab.panes.values()][0];
      if (onlyPane && !onlyPane.sessionId && onlyPane.kind !== 'file' && !hub.isDesktopKind(onlyPane.kind) && !onlyPane.fileView) {
        targetTabId = curTab.id;
        targetPaneId = onlyPane.id;
      }
    }
  }
  const owner = targetPaneId ? hub.paneOwner(targetPaneId, targetTabId) : null;
  if (targetPaneId && (!owner || owner.panes.get(targetPaneId).sessionId)) return null;
  const session = hub.createSession(host, targetPaneId, targetPaneId ? owner.id : hub.createTab().id);
  if (!session) return null;
  await runSessionConnection(session);
  return session;
}

// 快速连接(A2):不入库,凭据仅驻内存
export function parseQuickTarget(text) {
  const m = String(text || '').trim().match(/^(?:([\w.-]+)@)?([\w.-]+)(?::(\d+))?$/);
  if (!m) return null;
  return { username: m[1] || 'root', host: m[2], port: Number(m[3]) || 22 };
}

export async function quickConnect(parsed, paneId, tabId) {
  const owner = paneId ? hub.paneOwner(paneId, tabId) : null;
  if (paneId && (!owner || owner.panes.get(paneId).sessionId)) return null;
  const revision = focusState.revision;
  const credentials = { ...parsed, authType: parsed.authType || 'password' };
  if (credentials.authType === 'password' && credentials.password == null) {
    const password = await askPrompt(`输入 ${parsed.username}@${parsed.host} 的密码`, { title: '快速连接', password: true, okText: '连接' });
    if (password === null) return null;
    credentials.password = password;
  }
  // A picker/password dialog can outlive its tab. Never resurrect a closed
  // target, overwrite an occupied pane, or activate a different tab after await.
  if (paneId && (hub.paneOwner(paneId, owner.id) !== owner || owner.panes.get(paneId).sessionId)) return null;
  const host = { id: 'quick-' + crypto.randomUUID(), quick: true, name: `${parsed.host}:${parsed.port}`, ...credentials };
  const session = hub.createSession(host, paneId, paneId ? owner.id : hub.createTab().id, undefined, { activate: revision === focusState.revision && (!owner || state.activeTabId === owner.id) });
  if (!session) return null;
  await runSessionConnection(session);
  return session;
}

// 子模块调用表:注册本文件供其它子模块(与测试替身)调用的函数。
Object.assign(hub, {
  cancelReconnect,
  connectHost,
  disconnectReasonSummary,
  disconnectSession,
  handleSessionStatus,
  isPrivateHost,
  isRetryableNetworkError,
  offerFpRetrust,
  parseQuickTarget,
  quickConnect,
  reconnectSession,
  resetSessionWriteQueue,
  runSessionConnection,
  scheduleReconnect,
  syncAllPaneStatusBanners,
  syncPaneStatusBanner,
  syncSessionDiag,
  updateStatusbar,
  updateTab,
  writeSessionInput,
});
