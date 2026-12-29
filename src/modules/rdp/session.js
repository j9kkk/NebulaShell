// RDP 会话生命周期、后端事件、光标/证书恢复与组合键。

import { api, parseFpError, state, stripFpMark, toast } from '../core.js';
import {
  canInflateFrames, disposeFramePipeline, makeFrameChannel, requestFrameResync,
  resetFramePipeline, startNetStat, stopNetStat,
} from '../desktop-pipeline.js';
import {
  activeRdpPane, overlayHost, refreshRdpBar, remoteSizeFor, renderRdpOverlay,
  scheduleRemoteResize,
} from './pane.js';

let rdpSessionSeq = 0;

export function createRdpSessionId(hostId = '') {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `rdp_${crypto.randomUUID()}`;
  }
  rdpSessionSeq += 1;
  return `rdp_${hostId || 'pane'}_${Date.now()}_${rdpSessionSeq}`;
}

function teardownRdpPane(pane, { phase = 'idle', reason = '', dispose = false } = {}) {
  if (!pane) return null;
  if (dispose) pane.disposed = true;
  pane.connectToken = (pane.connectToken || 0) + 1;
  stopNetStat(pane);
  disposeFramePipeline(pane, { releaseFramebuffer: true });
  if (dispose) {
    if (pane.resizeTimer) {
      clearTimeout(pane.resizeTimer);
      pane.resizeTimer = 0;
    }
    try { pane.resizeObserver?.disconnect?.(); } catch { /* ignore */ }
    pane.resizeObserver = null;
  }
  const sessionId = pane.sessionId || pane.pendingSessionId || null;
  pane.sessionId = null;
  pane.pendingSessionId = null;
  pane.cert = null;
  pane.connecting = false;
  pane.phase = phase;
  if (reason !== undefined) pane.reason = reason;
  return sessionId;
}

export async function replyCert(requestId, accept) {
  if (!requestId) return;
  try { await api('rdp:cert_reply', { requestId, accept }); } catch { /* 会话可能已结束 */ }
}

export async function connectRdpPane(pane) {
  if (!pane || pane.disposed || pane.connecting) return;
  if (!pane.host?.id) return toast('找不到 RDP 主机', 'error');
  const size = remoteSizeFor(pane) || { width: 1280, height: 800, scaleFactor: 1 };
  const token = (pane.connectToken = (pane.connectToken || 0) + 1);
  const sessionId = createRdpSessionId(pane.host.id);
  stopNetStat(pane);
  const frameGen = resetFramePipeline(pane, {
    onResync: () => {
      if (pane.disposed || pane.connectToken !== token) return false;
      const sid = pane.sessionId || pane.pendingSessionId;
      if (!sid) return false;
      api('rdp:resync', { sessionId: sid }).catch(() => {
        if (!pane.disposed && pane.connectToken === token) pane.frameResyncPending = false;
      });
      return true;
    },
  });
  pane.connecting = true;
  pane.sessionId = null;
  pane.pendingSessionId = sessionId;
  pane.cert = null;
  pane.phase = 'connecting';
  pane.reason = '';
  pane.frames = 0;
  pane.badFrames = 0;
  pane.bytesIn = 0;
  pane.wantSize = { width: size.width, height: size.height };
  renderRdpOverlay(pane);
  const channel = makeFrameChannel(pane, { generation: frameGen });
  pane.frameChannel = channel;
  try {
    const data = await api('rdp:connect', {
      hostId: pane.host.id,
      sessionId,
      width: size.width,
      height: size.height,
      frameChannel: channel || undefined,
      // 声明能解 deflate：后端会把整帧压缩后再过 IPC，数据量降一个数量级
      compression: canInflateFrames() ? 'deflate' : undefined,
      promptCert: true,
    });
    const resolvedSessionId = data?.sessionId || sessionId;
    // 建连期间窗格已被关闭 / 取消 / 新一轮重连取代：立即发补偿断开，绝不写回状态或重启统计
    if (pane.disposed || pane.connectToken !== token) {
      if (resolvedSessionId) api('rdp:disconnect', { sessionId: resolvedSessionId }).catch(() => {});
      return;
    }
    if (!data?.sessionId) throw new Error('后端未返回会话');
    pane.pendingSessionId = null;
    pane.sessionId = data.sessionId;
    pane.cert = null;
    pane.phase = 'connected';
    if (pane.frameNeedsResync) {
      pane.frameResyncPending = false;
      requestFrameResync(pane, 'post-connect');
    }
    startNetStat(pane, (p) => refreshRdpBar(p));
    renderRdpOverlay(pane);
    scheduleRemoteResize(pane);
    pane.surface?.focus?.({ preventScroll: true });
  } catch (error) {
    if (pane.disposed || pane.connectToken !== token) return;
    pane.pendingSessionId = null;
    pane.cert = null;
    stopNetStat(pane);
    disposeFramePipeline(pane, { releaseFramebuffer: true });
    handleConnectError(pane, error);
  } finally {
    if (pane.connectToken === token) {
      pane.connecting = false;
      if (pane.pendingSessionId === sessionId) pane.pendingSessionId = null;
    }
  }
}

function handleConnectError(pane, error) {
  const text = String(error?.message || error || '连接失败');
  const fp = parseFpError(text);
  if (fp) {
    pane.phase = 'down';
    pane.reason = `证书指纹与本地记录不一致(本地 ${fp.stored},服务器 ${fp.current})。确认服务器已重装后可删除旧记录再连。`;
    renderRdpOverlay(pane);
    addRetrustAction(pane, fp);
    return;
  }
  pane.phase = 'down';
  pane.reason = stripFpMark(text) || '连接失败';
  renderRdpOverlay(pane);
}

/// 指纹变更的恢复入口:卡片底部追加一颗按钮,确认后删记录重连。
function addRetrustAction(pane, fp) {
  const host = overlayHost(pane)?.querySelector?.('.rdp-card');
  if (!host) return;
  let actions = host.querySelector('.rdp-card-actions');
  if (!actions) {
    actions = document.createElement('div');
    actions.className = 'rdp-card-actions';
    host.appendChild(actions);
  }
  const retrust = document.createElement('button');
  retrust.type = 'button';
  retrust.className = 'btn danger';
  retrust.textContent = '删除旧指纹并重连';
  retrust.addEventListener('click', async () => {
    retrust.disabled = true;
    try {
      await api('fingerprints:delete', { id: fp.key });
      await connectRdpPane(pane);
    } catch (e) {
      toast('删除指纹失败:' + e.message, 'error');
      retrust.disabled = false;
    }
  });
  actions.appendChild(retrust);
}

export async function disconnectRdpPane(pane) {
  if (!pane) return;
  const sessionId = teardownRdpPane(pane, { phase: 'idle', reason: '', dispose: false });
  renderRdpOverlay(pane);
  if (!sessionId) return;
  try { await api('rdp:disconnect', { sessionId }); } catch { /* 已断开 */ }
}

/// 关闭窗格 / 关标签时回收:断开后端会话、停掉观察者与统计、取消绘制并释放帧引用。
export function disposeRdpPane(pane) {
  if (!pane) return;
  const sessionId = teardownRdpPane(pane, { phase: 'idle', reason: '', dispose: true });
  if (sessionId) api('rdp:disconnect', { sessionId }).catch(() => {});
}

export function reconnectRdpPane(pane) {
  if (!pane || pane.disposed) return;
  const sessionId = teardownRdpPane(pane, { phase: 'idle', reason: '', dispose: false });
  if (sessionId) api('rdp:disconnect', { sessionId }).catch(() => {});
  return connectRdpPane(pane);
}

/* ---------------- 后端事件 ---------------- */

/// 把服务端下发的光标形状画成本地 CSS 光标。
///
/// 关掉软件合成后，远端光标不再画进画面，改由这里一次性转成 PNG dataURL
/// （形状极小，且只在真的换形状时才来一条），之后移动鼠标是浏览器在画，零延迟。
function applyRdpCursor(pane, payload) {
  const surface = pane?.surface;
  if (!surface) return;
  const mode = payload?.mode || 'remote';
  surface.dataset.pointer = mode;
  if (mode === 'local') {
    surface.style.removeProperty('--rdp-cursor');
    return;
  }
  if (mode === 'hidden') {
    surface.style.setProperty('--rdp-cursor', 'none');
    return;
  }
  const cursor = payload?.cursor;
  if (!cursor?.data) {
    // 还没拿到形状：先别显示，避免又出现一只系统箭头
    surface.style.setProperty('--rdp-cursor', 'none');
    return;
  }
  try {
    const raw = Uint8Array.from(atob(cursor.data), (c) => c.charCodeAt(0));
    const width = cursor.width;
    const height = cursor.height;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    canvas.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(raw.buffer), width, height), 0, 0);
    const url = canvas.toDataURL('image/png');
    surface.style.setProperty(
      '--rdp-cursor',
      `url("${url}") ${cursor.hotspotX} ${cursor.hotspotY}, none`,
    );
  } catch {
    surface.style.setProperty('--rdp-cursor', 'none');
  }
}

let eventsBound = false;

/// rdp:state / rdp:cert_confirm 是全局通道,按 sessionId 路由到对应窗格。
export function bindRdpEvents() {
  if (eventsBound || typeof window === 'undefined' || !window.nebula?.on) return;
  eventsBound = true;
  const route = (sessionId) => {
    if (sessionId) {
      for (const tab of state.tabs.values()) {
        for (const pane of tab.panes.values()) {
          if (
            pane.kind === 'rdp'
            && !pane.disposed
            && (pane.sessionId === sessionId || pane.pendingSessionId === sessionId)
          ) {
            return pane;
          }
        }
      }
    }
    // 兼容未预填 pendingSessionId 的孤立单连接场景；若已有明确 pendingSessionId 则绝不误路由旧代事件。
    let pending = null;
    for (const tab of state.tabs.values()) {
      for (const pane of tab.panes.values()) {
        if (pane.kind === 'rdp' && !pane.disposed && !pane.sessionId && !pane.pendingSessionId && pane.connecting) {
          if (pending) return null; // 多个在连的窗格无法判定归属,不猜
          pending = pane;
        }
      }
    }
    return pending;
  };
  window.nebula.on('rdp:state', (payload) => {
    const next = payload?.state;
    if (next === 'cert-warning') {
      toast(payload.warning || '远程桌面证书指纹已在本进程中信任，写盘失败，将稍后重试', 'warn');
      return;
    }
    const pane = route(payload?.sessionId);
    if (!pane || pane.disposed) return;
    if (next === 'connected' || next === 'resized') {
      pane.phase = 'connected';
      if (payload.width && payload.height) {
        // 后端确认的新桌面尺寸:整帧会自动跟上,这里只对齐内部记录
        pane.desktop = { width: payload.width, height: payload.height };
      }
      renderRdpOverlay(pane);
    } else if (next === 'cert-confirm') {
      pane.phase = 'cert';
      renderRdpOverlay(pane);
    } else if (next === 'disconnected') {
      teardownRdpPane(pane, {
        phase: 'down',
        reason: payload.reason || payload.message || '远端已断开',
        dispose: false,
      });
      renderRdpOverlay(pane);
    } else if (next === 'pointer') {
      applyRdpCursor(pane, payload);
    } else if (next === 'error') {
      teardownRdpPane(pane, { phase: 'down', reason: '', dispose: false });
      handleConnectError(pane, new Error(payload.message || payload.rawError || '远程桌面连接失败'));
    }
  });
  window.nebula.on('rdp:cert_confirm', (payload) => {
    const pane = route(payload?.sessionId);
    if (!pane || pane.disposed) return;
    pane.cert = payload;
    pane.phase = 'cert';
    renderRdpOverlay(pane);
  });
}

/* ---------------- 组合键 ---------------- */

export const RDP_COMBOS = [
  { combo: 'ctrl_alt_del', label: 'Ctrl + Alt + Del', hint: '安全选项' },
  { combo: 'win_r', label: 'Win + R', hint: '运行对话框' },
  { combo: 'alt_tab', label: 'Alt + Tab', hint: '切换窗口' },
  { combo: 'win_l', label: 'Win + L', hint: '锁定桌面' },
];

export function sendRdpCombo(pane, combo) {
  const target = pane?.kind === 'rdp' ? pane : activeRdpPane();
  if (!target) return toast('当前没有可操作的远程桌面', 'error');
  if (!target.sessionId) return toast('远程桌面尚未连接', 'error');
  if (target.readOnly) return toast('只读模式下不能发送按键', 'error');
  api('rdp:input', { sessionId: target.sessionId, input: { kind: 'combo', combo } }).catch((e) => toast('发送按键失败:' + e.message, 'error'));
  target.surface?.focus?.({ preventScroll: true });
}

export function setRdpReadOnly(pane, value) {
  if (!pane || pane.kind !== 'rdp') return;
  pane.readOnly = !!value;
  if (pane.readOnly && pane.sessionId) api('rdp:input', { sessionId: pane.sessionId, input: { kind: 'release_all' } }).catch(() => {});
}
