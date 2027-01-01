// 共享桌面管线：依赖注入容器、状态栏同步、覆盖层状态与网络吞吐采样。

let deps = {
  $: (sel) => (typeof document !== 'undefined' ? document.querySelector(sel) : null),
  api: async () => ({}),
  toast: () => {},
  copyText: async () => {},
  window: null,
  navigator: null,
};

export function initDesktopPipeline(next) {
  deps = { ...deps, ...next };
}

export function getPipelineDeps() {
  return deps;
}

/// 状态栏:RDP 没有 SSH 会话对象,默认那条路径只会写「就绪 — 尚未建立连接」,
/// 于是窗格标题行说「已连接」、底部状态栏说「尚未建立连接」,同一屏自相矛盾。
/// 这里按窗格自己的四态写状态栏,并只点亮远程桌面真正支持的两个动作(断开 / 重连)。
export function updateDesktopStatusbar(pane, { kind, defaultPort, defaultReason }) {
  const bar = deps.$('#statusbar');
  const dot = deps.$('#status-dot');
  const text = deps.$('#status-text');
  if (!dot || !text || !pane) return;
  bar?.classList.remove('session-idle');
  const host = pane.host || {};
  const label = `${host.username ? `${host.username}@` : ''}${host.host || ''}:${host.port || defaultPort}`;
  const connected = pane.phase === 'connected';
  const busy = pane.phase === 'connecting' || pane.phase === 'cert';
  const stateKey = connected ? 'connected' : busy ? 'connecting' : pane.phase === 'down' ? 'disconnected' : 'idle';
  dot.className = `dot ${stateKey}`;
  text.textContent = connected ? `已连接 ${label} · ${kind}`
    : busy ? `正在连接 ${label} · ${kind}`
      : pane.phase === 'down' ? `已断开 ${label} · ${pane.reason || defaultReason}`
        : `就绪 — ${label} · ${kind}`;
  text.title = pane.phase === 'down' ? (pane.reason || '') : '';
  const setBtn = (id, enabled, why) => {
    const btn = deps.$(id);
    if (!btn) return;
    btn.disabled = !enabled;
    if (why) btn.title = why;
  };
  setBtn('#btn-disconnect', connected || busy, connected ? '断开连接' : '取消连接');
  setBtn('#btn-reconnect', pane.phase === 'down' || pane.phase === 'idle', '重新连接远程桌面');
  setBtn('#btn-session-more', true, '更多会话操作');
  deps.$('#log-badge')?.classList.add('hidden');
  deps.$('#ro-badge')?.classList.toggle('hidden', !pane.readOnly);
  deps.$('#status-hint')?.classList.add('hidden');
}

function sampleNetStat(pane) {
  const now = performance.now();
  const dt = (now - (pane.netAt || now)) / 1000;
  const bytes = (pane.bytesIn || 0) - (pane.bytesBase || 0);
  const frames = (pane.frames || 0) - (pane.framesBase || 0);
  pane.netAt = now;
  pane.bytesBase = pane.bytesIn || 0;
  pane.framesBase = pane.frames || 0;
  if (dt <= 0) return;
  const bps = bytes / dt;
  const rate = bps >= 1024 * 1024 ? `${(bps / 1024 / 1024).toFixed(1)} MB/s`
    : bps >= 1024 ? `${Math.round(bps / 1024)} KB/s`
      : `${Math.round(bps)} B/s`;
  pane.netStat = `↓ ${rate} · ${Math.round(frames / dt)} fps`;
  pane.onNetStat?.(pane);
}

export function startNetStat(pane, onNetStat) {
  pane.onNetStat = onNetStat;
  stopNetStat(pane);
  pane.netAt = performance.now();
  pane.bytesBase = pane.bytesIn || 0;
  pane.framesBase = pane.frames || 0;
  pane.statTimer = setInterval(() => sampleNetStat(pane), 1000);
  if (pane.statTimer?.unref) pane.statTimer.unref();
}

export function stopNetStat(pane) {
  if (pane.statTimer) clearInterval(pane.statTimer);
  pane.statTimer = 0;
  pane.netStat = '';
}

export function beginDesktopOverlay(pane, selector, refreshBar, syncStatus) {
  const host = pane?.el?.querySelector?.(selector) || null;
  if (!host) return null;
  host.dataset.state = pane.phase;
  // 连上后本地光标交给远端画面里的指针,别叠成双鼠标
  if (pane.surface) pane.surface.dataset.pointer = pane.phase === 'connected' ? 'remote' : 'local';
  refreshBar?.(pane);
  syncStatus?.(pane);
  return host;
}

/* ---------------- 远程桌面窗格查找与事件路由（RDP / VNC 共享） ---------------- */

export function desktopPanesIn(tab, kind) {
  return tab ? [...tab.panes.values()].filter((p) => p.kind === kind) : [];
}

export function findDesktopPane(tabs, kind, paneId) {
  if (!paneId || !tabs) return null;
  for (const tab of tabs.values()) {
    const pane = tab.panes.get(paneId);
    if (pane && pane.kind === kind) return pane;
  }
  return null;
}

export function focusedDesktopPane(tabs, kind, paneClass) {
  const el = typeof document !== 'undefined' ? document.querySelector?.(`.term-pane.${paneClass}.focused`) : null;
  return el ? findDesktopPane(tabs, kind, el.dataset.pane) : null;
}

export function activeDesktopPane(stateObj, kind, paneClass) {
  const focused = focusedDesktopPane(stateObj?.tabs, kind, paneClass);
  if (focused) return focused;
  const active = stateObj?.tabs?.get?.(stateObj.activeTabId);
  const pane = active?.activePaneId ? active.panes.get(active.activePaneId) : null;
  return pane?.kind === kind ? pane : null;
}

/// 全局通道按 sessionId 精准路由到对应远程桌面窗格（含握手期 pendingSessionId）。
export function routeDesktopEventPane(tabs, kind, sessionId) {
  if (!tabs) return null;
  if (sessionId) {
    for (const tab of tabs.values()) {
      for (const pane of tab.panes.values()) {
        if (
          pane.kind === kind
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
  for (const tab of tabs.values()) {
    for (const pane of tab.panes.values()) {
      if (pane.kind === kind && !pane.disposed && !pane.sessionId && !pane.pendingSessionId && pane.connecting) {
        if (pending) return null;
        pending = pane;
      }
    }
  }
  return pending;
}
