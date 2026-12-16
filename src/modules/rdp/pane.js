// RDP 窗格模型/渲染/状态栏/尺寸与重采样调度。

import { $, api, parseFpError, showCtxMenu, state, stripFpMark, toast } from '../core.js';
import { icon } from '../../shared/icons.js';
import { escapeHtml } from '../../shared/host-util.js';
import {
  REMOTE_PIXEL_BUDGET, beginDesktopOverlay, deviceScale, sizeVisibleCanvas, fitRect,
  updateDesktopStatusbar,
} from '../desktop-pipeline.js';
import { bindRdpInput } from './input.js';

export function createRdpPaneState(host) {
  return {
    kind: 'rdp',
    host: host ? { ...host } : null,
    sessionId: null,
    phase: 'idle', // idle | connecting | cert | connected | down
    reason: '',
    readOnly: false,
    desktop: { width: 0, height: 0 },
    el: null,
    surface: null,
    canvas: null,
    fb: null,
    lastPos: { x: 0, y: 0 },
    wheelAcc: 0,
    connecting: false,
    wantSize: { width: 0, height: 0 },
    frameChannel: null,
  };
}

export function rdpPaneTitle(pane) {
  const host = pane?.host || {};
  return host.name || host.host || '远程桌面';
}

export function rdpPaneAddress(pane) {
  const host = pane?.host || {};
  return `${host.host || ''}:${host.port || 3389}`;
}

function ownerTab(pane) {
  for (const tab of state.tabs.values()) {
    if (tab.panes.get(pane?.id) === pane) return tab;
  }
  return null;
}

export function rdpPanesIn(tab) {
  return tab ? [...tab.panes.values()].filter((p) => p.kind === 'rdp') : [];
}

export function findRdpPane(paneId) {
  if (!paneId) return null;
  for (const tab of state.tabs.values()) {
    const pane = tab.panes.get(paneId);
    if (pane && pane.kind === 'rdp') return pane;
  }
  return null;
}

export function focusedRdpPane() {
  const el = document.querySelector?.('.term-pane.rdp-pane.focused');
  return el ? findRdpPane(el.dataset.pane) : null;
}

export function activeRdpPane() {
  const focused = focusedRdpPane();
  if (focused) return focused;
  const active = state.tabs.get(state.activeTabId);
  const pane = active?.activePaneId ? active.panes.get(active.activePaneId) : null;
  return pane?.kind === 'rdp' ? pane : null;
}

/* ---------------- DOM ---------------- */

export function buildRdpPane(pane) {
  const el = pane.el;
  if (!el) return;
  el.classList.add('rdp-pane');
  // 空窗格上挂着的选主面板必须一起清掉:SSH 路径用 pane.innerHTML = '' 达到同样效果,
  // 桌面窗格若只 append 就会被 .pane-picker(z-index 6)整个盖住,既看不到画面也点不动。
  el.querySelector('.pane-picker')?.remove();
  pane.pickerRendered = false;
  // 标题行常驻:分屏后靠它认出这格是哪台机器,同时给 ✕⤢ 一个不压画面的落脚点
  // (悬浮在右上角会盖住远端窗口自己的关闭按钮)。
  const bar = document.createElement('div');
  bar.className = 'rdp-bar';
  const title = document.createElement('span');
  title.className = 'rdp-bar-title';
  const stateChip = document.createElement('span');
  stateChip.className = 'rdp-bar-state';
  bar.appendChild(title);
  bar.appendChild(stateChip);
  el.appendChild(bar);
  pane.bar = bar;
  const surface = document.createElement('div');
  surface.className = 'rdp-surface';
  surface.tabIndex = 0;
  surface.setAttribute('role', 'application');
  surface.setAttribute('aria-label', '远程桌面');
  const canvas = document.createElement('canvas');
  canvas.className = 'rdp-canvas';
  const overlay = document.createElement('div');
  overlay.className = 'rdp-overlay';
  surface.appendChild(canvas);
  surface.appendChild(overlay);
  el.appendChild(surface);
  pane.surface = surface;
  pane.canvas = canvas;
  pane.ctx = canvas.getContext('2d');
  bindRdpInput(pane);
  bindRdpResize(pane);
  renderRdpOverlay(pane);
}

export function overlayHost(pane) {
  return pane?.el?.querySelector?.('.rdp-overlay') || null;
}

const RDP_PHASE_TEXT = {
  idle: '未连接',
  connecting: '连接中',
  cert: '待确认证书',
  connected: '已连接',
  down: '已断开',
};

/// 标题行:主机名 + 地址 + 状态。状态文案与浮层同源,只在状态切换时重画。
export function refreshRdpBar(pane) {
  const bar = pane?.el?.querySelector?.('.rdp-bar');
  if (!bar) return;
  const host = pane.host || {};
  const title = bar.querySelector('.rdp-bar-title');
  const state = bar.querySelector('.rdp-bar-state');
  if (title) {
    title.textContent = rdpPaneTitle(pane);
    title.title = `${rdpPaneTitle(pane)} · ${host.username ? `${host.username}@` : ''}${rdpPaneAddress(pane)}`;
  }
  let addr = bar.querySelector('.rdp-bar-addr');
  if (!addr) {
    addr = document.createElement('span');
    addr.className = 'rdp-bar-addr mono';
    bar.insertBefore(addr, state || null);
  }
  addr.textContent = `${host.username ? `${host.username}@` : ''}${rdpPaneAddress(pane)}`;
  // 实时码率 + 帧率:证明「最低网络占用」不是口号,用户能直接看到数
  let stat = bar.querySelector('.rdp-bar-stat');
  if (!stat) {
    stat = document.createElement('span');
    stat.className = 'rdp-bar-stat mono';
    bar.insertBefore(stat, state || null);
  }
  stat.textContent = pane.netStat || '';
  stat.classList.toggle('hidden', pane.phase !== 'connected' || !pane.netStat);
  if (state) {
    state.textContent = RDP_PHASE_TEXT[pane.phase] || RDP_PHASE_TEXT.idle;
    state.dataset.phase = pane.phase;
  }
}

/// 每秒采样一次入站字节与帧数,写进标题行(pane.netStat)。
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
  refreshRdpBar(pane);
}

function startNetStat(pane) {
  stopNetStat(pane);
  pane.netAt = performance.now();
  pane.bytesBase = pane.bytesIn || 0;
  pane.framesBase = pane.frames || 0;
  pane.statTimer = setInterval(() => sampleNetStat(pane), 1000);
  if (pane.statTimer?.unref) pane.statTimer.unref();
}

function stopNetStat(pane) {
  if (pane.statTimer) clearInterval(pane.statTimer);
  pane.statTimer = 0;
  pane.netStat = '';
}

/// 状态栏:RDP 没有 SSH 会话对象,默认那条路径只会写「就绪 — 尚未建立连接」,
/// 于是窗格标题行说「已连接」、底部状态栏说「尚未建立连接」,同一屏自相矛盾。
/// 这里按窗格自己的四态写状态栏,并只点亮远程桌面真正支持的两个动作(断开 / 重连)。
export function updateRdpStatusbar(pane) {
  updateDesktopStatusbar(pane, { kind: 'RDP', defaultPort: 3389, defaultReason: '远程桌面会话已结束' });
}

/// 当前聚焦的桌面窗格才代表状态栏(分屏时其余窗格不抢这条线)。
function syncRdpStatusbar(pane) {
  if (pane?.el?.classList?.contains('focused')) updateRdpStatusbar(pane);
}

/// 四态浮层:连接中 / 证书确认 / 已连接(无浮层) / 断开或失败。
/// 卡片内容变化走整块重建 —— 状态切换是低频动作,不做增量更新。
export function renderRdpOverlay(pane) {
  const host = beginDesktopOverlay(pane, '.rdp-overlay', refreshRdpBar, syncRdpStatusbar);
  if (!host) return;
  host.innerHTML = '';
  if (pane.phase === 'connected') return;
  const card = document.createElement('div');
  card.className = `rdp-card rdp-card-${pane.phase}`;
  if (pane.phase === 'connecting') {
    card.innerHTML =
      '<div class="rdp-radar" aria-hidden="true"><span></span><span></span><span></span></div>' +
      `<div class="rdp-card-title">正在连接 ${escapeHtml(rdpPaneTitle(pane))}</div>` +
      `<div class="rdp-card-sub mono">${escapeHtml(rdpPaneAddress(pane))}</div>` +
      `<div class="rdp-chain mono">${escapeHtml(chainText(pane))}</div>`;
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'btn rdp-card-btn';
    cancel.textContent = '取消连接';
    cancel.addEventListener('click', () => { disconnectRdpPane(pane); pane.phase = 'idle'; renderRdpOverlay(pane); });
    card.appendChild(cancel);
  } else if (pane.phase === 'cert') {
    const meta = pane.cert || {};
    const fpText = meta.sha256Hex || meta.fingerprint || '';
    card.innerHTML =
      `<div class="rdp-card-title">${icon('alert')}<span>确认远程桌面 TLS 证书指纹</span></div>` +
      '<div class="rdp-fp-row">' +
      `<div class="rdp-fp mono" title="${escapeHtml(fpText)}">${fingerprintRows(fpText)}</div>` +
      '<button type="button" class="btn icon rdp-fp-copy" title="复制完整指纹" aria-label="复制完整指纹"></button>' +
      '</div>' +
      '<dl class="rdp-cert-meta">' +
      `<div><dt>主体</dt><dd class="mono">${escapeHtml(meta.subject || '—')}</dd></div>` +
      `<div><dt>签发者</dt><dd class="mono">${escapeHtml(meta.issuer || '—')}</dd></div>` +
      `<div><dt>有效期</dt><dd class="mono">${escapeHtml(formatCertRange(meta))}</dd></div>` +
      '</dl>' +
      `<div class="rdp-card-note">首次连接需要确认指纹;记录后同一主机的变更会被拒绝。</div>`;
    card.querySelector('.rdp-fp-copy').innerHTML = icon('copy');
    card.querySelector('.rdp-fp-copy').addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(fpText);
        toast('指纹已复制');
      } catch {
        toast('复制失败,请手动选择指纹文本', 'error');
      }
    });
    const actions = document.createElement('div');
    actions.className = 'rdp-card-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'btn';
    cancel.textContent = '取消';
    cancel.addEventListener('click', async () => { await replyCert(pane.cert?.requestId, false); pane.cert = null; pane.phase = 'idle'; renderRdpOverlay(pane); });
    const trust = document.createElement('button');
    trust.type = 'button';
    trust.className = 'btn primary';
    trust.textContent = '信任并连接';
    trust.addEventListener('click', async () => {
      trust.disabled = true;
      await replyCert(pane.cert?.requestId, true);
      pane.cert = null;
      // 回执发出后后端的 rdp:connect 可能已经落地(微任务早于本行执行),
      // 此时再写 connecting 会把刚到的 connected 盖回去,窗格永远停在"正在连接"。
      if (pane.phase !== 'connected') {
        pane.phase = 'connecting';
        renderRdpOverlay(pane);
      }
    });
    actions.appendChild(cancel);
    actions.appendChild(trust);
    card.appendChild(actions);
  } else {
    const down = pane.phase === 'down';
    card.innerHTML =
      `<div class="rdp-card-title">${icon('power')}<span>${down ? '远程桌面已断开' : '尚未连接'}</span></div>` +
      (pane.reason ? `<div class="rdp-card-err">${escapeHtml(pane.reason)}</div>` : '');
    const actions = document.createElement('div');
    actions.className = 'rdp-card-actions';
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'btn';
    close.textContent = '关闭窗格';
    close.addEventListener('click', () => pane.onClose?.());
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'btn primary';
    retry.textContent = '立即重连';
    retry.addEventListener('click', () => connectRdpPane(pane));
    actions.appendChild(close);
    actions.appendChild(retry);
    card.appendChild(actions);
  }
  host.appendChild(card);
}

function chainText(pane) {
  const jump = Array.isArray(pane.host?.jumpIds) ? pane.host.jumpIds.length : 0;
  const target = `${rdpPaneAddress(pane)} (TLS + NLA)`;
  return jump ? `本机 → 跳板机 ×${jump} → ${target}` : `本机 → ${target}`;
}

function formatCertRange(meta) {
  if (!meta.validTo) return '—';
  return `${meta.validFrom || '—'} → ${meta.validTo}`;
}

/// 指纹按 16 字节一行折成固定两行(共 32 字节)。
/// 不靠"卡片够宽就不折行":等宽字体在缺字的环境里会回退到比例字体,字符宽度能涨到 1.5 倍,
/// 那时长串必然被省略号切掉,用户就没法逐字节核对证书了。固定分行在任何字体下都完整。
export function fingerprintRows(fpText) {
  const raw = String(fpText || '');
  const bytes = raw.replace(/^SHA256:/i, '').split(':').filter(Boolean);
  if (bytes.length !== 32) return escapeHtml(raw);
  const line = (list) => escapeHtml(list.join(':'));
  return `<div class="rdp-fp-line">${line(bytes.slice(0, 16))}</div>`
    + `<div class="rdp-fp-line">${line(bytes.slice(16))}</div>`;
}

/* ---------------- 输入 ---------------- */

/* ---------------- 尺寸 ---------------- */

export function bindRdpResize(pane) {
  if (typeof ResizeObserver !== 'function') return;
  let timer = null;
  const observer = new ResizeObserver(() => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      sizeVisibleCanvas(pane);
      scheduleRemoteResize(pane);
    }, 180);
  });
  observer.observe(pane.surface);
  pane.resizeObserver = observer;
}

/// 可见尺寸变化后把远端桌面分辨率推过去。整两个偶数像素(后端还会再规整)。
export function remoteSizeFor(pane) {
  // 主机钉死了分辨率就照它连,窗格怎么拖都不改远端
  const fixed = pane.host?.rdpDisplay?.resolution;
  if (fixed && fixed !== 'auto') {
    const [fw, fh] = String(fixed).split('x').map(Number);
    if (fw >= 320 && fh >= 240) {
      return { width: fw, height: fh, scaleFactor: Math.round(deviceScale()), fixed: true };
    }
  }
  const rect = pane.surface?.getBoundingClientRect?.();
  if (!rect) return null;
  const dpr = deviceScale();
  // 像素预算：远端每帧都是未压缩 RGBA 过 IPC，2 倍屏下 (width*dpr)² 会让整帧
  // 数据量翻四倍。超过预算就按比例缩，画布再放大显示，视觉上几乎无感但要快得多。
  // 主机级像素上限(mstsc 没有这一项,但我们每帧都是未压缩 RGBA 过 IPC,必须能调)
  const budget = Number(pane.host?.rdpDisplay?.pixelBudget) || REMOTE_PIXEL_BUDGET;
  let w = rect.width * dpr;
  let h = rect.height * dpr;
  const area = w * h;
  if (area > budget) {
    const k = Math.sqrt(budget / area);
    w *= k;
    h *= k;
  }
  const width = Math.max(320, Math.floor(w / 2) * 2);
  const height = Math.max(240, Math.floor(h / 2) * 2);
  return { width, height, scaleFactor: Math.round(dpr) };
}

export function scheduleRemoteResize(pane) {
  if (!pane.sessionId || pane.phase !== 'connected') return;
  const size = remoteSizeFor(pane);
  if (!size) return;
  if (pane.wantSize.width === size.width && pane.wantSize.height === size.height) return;
  pane.wantSize = { width: size.width, height: size.height };
  api('rdp:resize', { sessionId: pane.sessionId, width: size.width, height: size.height, scaleFactor: size.scaleFactor }).catch(() => {});
}

/* ---------------- 连接 / 断开 ---------------- */
