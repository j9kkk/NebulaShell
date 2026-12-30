// 共享桌面管线:RDP 与 VNC 共用的 NBFR 帧解码/Zlib、双缓冲 Canvas 合成、
// 网络采样、状态栏、键位/快捷键换算与 VNC 剪贴板。DOM/IPC 依赖集中注入,
// 本文件无顶层副作用,单测可直接 import 纯函数。

import { fitRect } from './desktop-geometry.js';
export { fitRect, desktopPoint } from './desktop-geometry.js';

/* ---------------- NBFR 帧包 ---------------- */

export const FRAME_MAGIC = 0x5246424e;
export const FRAME_HEADER_LEN = 24;
export const FRAME_KIND_DIRTY = 0;
export const FRAME_KIND_FULL = 1;
/// 帧包版本：1 = 像素原样，2 = zlib(deflate) 压缩（见 rdp.rs FRAME_VERSION_*）
export const FRAME_VERSION_RAW = 1;
export const FRAME_VERSION_DEFLATE = 2;
// 3/4 = RGB24(每像素 3 字节,alpha 隐含为 255):后端把恒为 0xFF 的那 1/4 流量去掉了
export const FRAME_VERSION_RGB24 = 3;
export const FRAME_VERSION_RGB24_DEFLATE = 4;

export const REMOTE_PIXEL_BUDGET = 1_600_000;
/// 帧队列容量边界：解压前（压缩帧体）4 MiB，解压后（原始像素队列）8 MiB。
export const MAX_PRE_INFLATE_BYTES = 4 * 1024 * 1024;
export const MAX_FRAME_QUEUE_BYTES = 8 * 1024 * 1024;
/// 溢出触发全帧重同步的最小间隔，避免背压风暴里连续重复发 IPC。
export const FRAME_RESYNC_THROTTLE_MS = 250;

/// 解码一帧:magic(4) version(2) kind(2) x(2) y(2) w(2) h(2) dw(2) dh(2) reserved(4) + RGBA。
/// 全部小端;像素不足一帧视为坏包返回 null(不抛错,丢帧比崩界面好)。
export function decodeFramePacket(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (bytes.length < FRAME_HEADER_LEN) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== FRAME_MAGIC) return null;
  const version = view.getUint16(4, true);
  if (![FRAME_VERSION_RAW, FRAME_VERSION_DEFLATE, FRAME_VERSION_RGB24, FRAME_VERSION_RGB24_DEFLATE].includes(version)) return null;
  const width = view.getUint16(12, true);
  const height = view.getUint16(14, true);
  const body = bytes.subarray(FRAME_HEADER_LEN);
  const rgb = version === FRAME_VERSION_RGB24 || version === FRAME_VERSION_RGB24_DEFLATE;
  const compressed = version === FRAME_VERSION_DEFLATE || version === FRAME_VERSION_RGB24_DEFLATE;
  const rawBytes = width * height * (rgb ? 3 : 4);
  if (!compressed && body.length < rawBytes) return null;
  return {
    version,
    rgb,
    compressed,
    kind: view.getUint16(6, true),
    x: view.getUint16(8, true),
    y: view.getUint16(10, true),
    width,
    height,
    desktopWidth: view.getUint16(16, true),
    desktopHeight: view.getUint16(18, true),
    pixels: compressed ? body : body.subarray(0, rawBytes),
  };
}

export function canInflateFrames() {
  return typeof DecompressionStream === 'function' && typeof Blob === 'function';
}

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([0x01020304]).buffer)[0] === 4;

export function expandRgb24(pixels, width, height, scratch = null) {
  const count = width * height;
  const need = count * 4;
  const out = (scratch && scratch.length >= need) ? scratch.subarray(0, need) : new Uint8ClampedArray(need);
  if (IS_LITTLE_ENDIAN && (out.byteOffset & 3) === 0) {
    const u32 = new Uint32Array(out.buffer, out.byteOffset, count);
    for (let i = 0, src = 0; i < count; i += 1, src += 3) {
      u32[i] = pixels[src] | (pixels[src + 1] << 8) | (pixels[src + 2] << 16) | 0xff000000;
    }
    return out;
  }
  for (let i = 0, src = 0, dst = 0; i < count; i += 1, src += 3, dst += 4) {
    out[dst] = pixels[src];
    out[dst + 1] = pixels[src + 1];
    out[dst + 2] = pixels[src + 2];
    out[dst + 3] = 255;
  }
  return out;
}

/// 解开压缩帧体，返回 RGBA 像素。
export async function inflateFrameBody(body) {
  const stream = new Blob([body]).stream().pipeThrough(new DecompressionStream('deflate'));
  const buffer = await new Response(stream).arrayBuffer();
  return new Uint8Array(buffer);
}

/* ---------------- 键鼠映射 ---------------- */

// XT Set 1 扫描码;扩展键(方向键 / 右 Ctrl / 小键盘除号等)带 0xE000 前缀,
// 与 ironrdp_input::Scancode::from_u16 的约定一致。


/* ---------------- X11 KeySym ---------------- */

// keysymdef.h 里的固定键值:修饰键 / 控制键 / 功能键 / 方向键 / 小键盘。
// 可打印 ASCII 不走表:直接取 event.key 的字符码(RFB 的 KeyEvent 就是 Unicode/Latin-1 keysym)。
export const KEYSYMS = {
  ShiftLeft: 0xffe1, ShiftRight: 0xffe2,
  ControlLeft: 0xffe3, ControlRight: 0xffe4,
  // macOS 的 ⌘(Command)在浏览器里是 MetaLeft/MetaRight;ARD 服务端按 Meta_L/Meta_R 接收
  MetaLeft: 0xffe7, MetaRight: 0xffe8,
  AltLeft: 0xffe9, AltRight: 0xffea,
  CapsLock: 0xffe5, NumLock: 0xff7f, ScrollLock: 0xff14,
  Escape: 0xff1b, Tab: 0xff09, Backspace: 0xff08, Enter: 0xff0d,
  Insert: 0xff63, Delete: 0xffff, Home: 0xff50, End: 0xff57,
  PageUp: 0xff55, PageDown: 0xff56,
  ArrowLeft: 0xff51, ArrowUp: 0xff52, ArrowRight: 0xff53, ArrowDown: 0xff54,
  F1: 0xffbe, F2: 0xffbf, F3: 0xffc0, F4: 0xffc1, F5: 0xffc2, F6: 0xffc3,
  F7: 0xffc4, F8: 0xffc5, F9: 0xffc6, F10: 0xffc7, F11: 0xffc8, F12: 0xffc9,
  PrintScreen: 0xff61, Pause: 0xff13, ContextMenu: 0xff67,
  NumpadMultiply: 0xffaa, NumpadAdd: 0xffab, NumpadSeparator: 0xffac,
  NumpadSubtract: 0xffad, NumpadDecimal: 0xffae, NumpadDivide: 0xffaf,
  Numpad0: 0xffb0, Numpad1: 0xffb1, Numpad2: 0xffb2, Numpad3: 0xffb3,
  Numpad4: 0xffb4, Numpad5: 0xffb5, Numpad6: 0xffb6, Numpad7: 0xffb7,
  Numpad8: 0xffb8, Numpad9: 0xffb9, NumpadEnter: 0xff0d,
};

// 物理键位 → ASCII(美式布局):event.key 不是可打印 ASCII(输入法合成、非拉丁布局)时的兜底,
// 保证 a-z / 0-9 / 标点照样能把字符送到远端。
const ASCII_BY_CODE = {
  Minus: 0x2d, Equal: 0x3d, BracketLeft: 0x5b, BracketRight: 0x5d,
  Backslash: 0x5c, Semicolon: 0x3b, Quote: 0x27, Backquote: 0x60,
  Comma: 0x2c, Period: 0x2e, Slash: 0x2f, Space: 0x20,
};

/// 按 KeyboardEvent.code 查固定 KeySym 表;可打印键不在表里(返回 null,交给 keysymForEvent)。
export function keysymForCode(code) {
  const value = KEYSYMS[code];
  return typeof value === 'number' ? value : null;
}

/// KeyboardEvent → X11 KeySym:
/// 1) 固定键表(修饰键/功能键/方向键/小键盘等)
/// 2) event.key 是可打印 Latin-1 字符(0x20–0x7E ASCII 及 0xA0–0xFF)→ 直接取字符码
/// 3) 物理键位兜底(KeyA-Z / Digit0-9 / 标点)
/// 未知按键返回 null(不向后端发无意义的 keysym)。
export function keysymForEvent(event) {
  const code = event?.code || '';
  const fixed = keysymForCode(code);
  if (fixed !== null) return fixed;
  const key = typeof event?.key === 'string' ? event.key : '';
  if (key.length === 1) {
    const cp = key.codePointAt(0);
    if ((cp >= 0x20 && cp <= 0x7e) || (cp >= 0xa0 && cp <= 0xff)) return cp;
  }
  if (/^Key[A-Z]$/.test(code)) return 0x61 + (code.charCodeAt(3) - 65);
  if (/^Digit[0-9]$/.test(code)) return 0x30 + (code.charCodeAt(5) - 48);
  if (Object.prototype.hasOwnProperty.call(ASCII_BY_CODE, code)) return ASCII_BY_CODE[code];
  return null;
}

/* ---------------- RFB 指针 ---------------- */

/// DOM 的 button(0 左 / 1 中 / 2 右)→ RFB 指针位掩码位(1 / 2 / 4)。
export function vncButtonBit(button) {
  if (button === 0) return 1;
  if (button === 1) return 2;
  if (button === 2) return 4;
  return 0;
}

// RFB 滚轮:按下再抬起 Button4(8) / Button5(16)
export const VNC_WHEEL_UP = 8;
export const VNC_WHEEL_DOWN = 16;

/// 滚轮方向:deltaY < 0 向上(Button4),> 0 向下(Button5);0 不发事件。
export function vncWheelBit(deltaY) {
  if (!deltaY) return 0;
  return deltaY < 0 ? VNC_WHEEL_UP : VNC_WHEEL_DOWN;
}

/* ---------------- macOS 快捷键菜单 ---------------- */

// 每个快捷键是一串 keysym:按下按顺序,抬起逆序 —— 修饰键必须先于主键到位。
export const MAC_VNC_SHORTCUTS = [
  { id: 'spotlight', label: '聚焦搜索 (Spotlight)', hint: '⌘ + Space', keysyms: [KEYSYMS.MetaLeft, 0x20] },
  { id: 'copy', label: '复制', hint: '⌘ + C', keysyms: [KEYSYMS.MetaLeft, 0x63] },
  { id: 'paste', label: '粘贴', hint: '⌘ + V', keysyms: [KEYSYMS.MetaLeft, 0x76] },
  { id: 'lock', label: '锁定屏幕', hint: '⌃ + ⌘ + Q', keysyms: [KEYSYMS.ControlLeft, KEYSYMS.MetaLeft, 0x71] },
];

/// 一个快捷键展开成按顺序的 key 事件(先全按下,再逆序抬起)。
export function shortcutKeyEvents(shortcut) {
  const list = Array.isArray(shortcut?.keysyms) ? shortcut.keysyms : [];
  const down = list.map((keysym) => ({ kind: 'key', keysym, down: true }));
  const up = [...list].reverse().map((keysym) => ({ kind: 'key', keysym, down: false }));
  return [...down, ...up];
}

export function findVncShortcut(id) {
  return MAC_VNC_SHORTCUTS.find((item) => item.id === id) || null;
}

export function hasNonLatin1(text) {
  for (const ch of String(text ?? '')) {
    if (ch.codePointAt(0) > 0xff) return true;
  }
  return false;
}

export function vncClipboardEnabled(pane) {
  return pane?.host?.vncClipboard !== false;
}

/// 本地 → 远端:写入 RFB 剪贴板。超长非 Latin-1 时温和提示并拒绝发送(不静默丢字)。
export function sendVncClipboard(pane, text) {
  const value = String(text ?? '');
  if (!value || !pane) return false;
  if (!pane.sessionId || pane.readOnly || !vncClipboardEnabled(pane)) return false;
  if (hasNonLatin1(value)) {
    deps.toast('剪贴板仅支持 ASCII / Latin-1 文字，含中文等非 Latin-1 字符的内容未发送到远端', 'warn');
    return false;
  }
  deps.api('vnc:input', { sessionId: pane.sessionId, input: { kind: 'clipboard', text: value } }).catch(() => {});
  return true;
}

/// 远端 → 本地:收到 vnc:clipboard 时在 vncClipboard 开启下写入本地剪贴板。
export function applyVncClipboardText(pane, text) {
  if (!vncClipboardEnabled(pane)) return false;
  const value = String(text ?? '');
  if (!value) return false;
  deps.copyText(value).catch(() => {});
  return true;
}

/// 读本地剪贴板 —— 与终端粘贴同一套通道:先走原生 clipboard:readText(WKWebView 无弹窗),
/// 再退回 navigator.clipboard。
async function readLocalClipboard() {
  if (deps.window?.nebula?.invoke) {
    try {
      const r = await deps.api('clipboard:readText');
      if (r && r.supported) return r.text || '';
    } catch { /* 原生通道不可用:落到浏览器剪贴板 */ }
  }
  try { return (await deps.navigator.clipboard.readText()) || ''; } catch { return ''; }
}

/// ⌘V / Ctrl+V 触发:把本地剪贴板经 RFB 送到远端(随后照常下发按键让远端执行粘贴)。
export async function syncVncClipboardFromLocal(pane) {
  if (!pane?.sessionId || pane.readOnly || !vncClipboardEnabled(pane)) return false;
  const text = await readLocalClipboard();
  return sendVncClipboard(pane, text);
}

/* ---------------- 窗格状态 ---------------- */

// 每个窗格独占队列和异步链，避免跨会话共享可变状态。
export function createFrameState() {
  return {
    frameChannel: null,
    frameQueue: [],
    frameQueueBytes: 0,
    framePendingDirty: null,
    frameInflateQueue: [],
    frameInflateQueueBytes: 0,
    frameInflatingBytes: 0,
    frameInflating: false,
    frameGeneration: 0,
    frameResyncEpoch: 0,
    frameNeedsResync: false,
    frameResyncPending: false,
    lastFrameResyncAt: 0,
    frameResyncCount: 0,
    frameCoalescedCount: 0,
    onFrameResync: null,
    frameRaf: 0,
    frameRafKind: null,
    frameChain: Promise.resolve(),
    resizeTimer: 0,
  };
}

export function createVncPaneState(host) {
  return {
    kind: 'vnc',
    host: host ? { ...host } : null,
    sessionId: null,
    phase: 'idle', // idle | connecting | connected | down
    reason: '',
    readOnly: host?.vncViewOnly === true,
    desktop: { width: 0, height: 0 },
    // 主机级显示选项:自适应缩放 / Retina(DPR)开关,画布管线(rdp.js)按此渲染
    view: {
      scaleFit: host?.vncScaleFit !== false,
      retina: host?.vncRetina !== false,
    },
    el: null,
    surface: null,
    canvas: null,
    ctx: null,
    fb: null,
    fbCtx: null,
    lastPos: { x: 0, y: 0 },
    buttonMask: 0,
    pressedKeys: new Set(),
    pendingPaste: null,
    connectToken: 0,
    connecting: false,
    ...createFrameState(),
    disposed: false,
    frames: 0,
    badFrames: 0,
    bytesIn: 0,
    desktopName: '',
    tunneled: false,
    authMode: '',
  };
}

/* ---------------- 状态栏 ---------------- */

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



/* ---------------- 画布合成 ---------------- */
function ensureFramebuffer(pane, width, height, { blit = true } = {}) {
  if (pane.fb && pane.fb.width === width && pane.fb.height === height) return false;
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') return false;
  const fb = document.createElement('canvas');
  fb.width = width;
  fb.height = height;
  const ctx = fb.getContext?.('2d') || null;
  if (!ctx) return false;
  pane.fb = fb;
  pane.fbCtx = ctx;
  pane.desktop = { width, height };
  if (blit) sizeVisibleCanvas(pane);
  return true;
}

/// 设备像素比(单测环境没有 window,退回 globalThis)。
/// pane.view.retina === false 时(远程桌面主机可关 HiDPI)固定按 1 倍渲染,省带宽。
export function deviceScale(pane) {
  if (pane?.view?.retina === false) return 1;
  const dpr = typeof window !== 'undefined' ? window.devicePixelRatio : globalThis.devicePixelRatio;
  return Math.min(2, dpr || 1);
}

export function sizeVisibleCanvas(pane) {
  const canvas = pane.canvas;
  const rect = pane.surface?.getBoundingClientRect?.();
  if (!canvas || !rect) return;
  const dpr = deviceScale(pane);
  // 关闭「自适应窗口缩放」时 1:1 显示远端桌面(等比,只放大到设备像素比),画布按桌面尺寸撑开,超出由 surface 滚动
  const native = pane.view?.scaleFit === false && pane.desktop?.width > 0 && pane.desktop?.height > 0;
  let width = Math.max(1, Math.round(rect.width * dpr));
  let height = Math.max(1, Math.round(rect.height * dpr));
  if (native) {
    width = Math.max(1, Math.round(pane.desktop.width * dpr));
    height = Math.max(1, Math.round(pane.desktop.height * dpr));
    canvas.style.width = `${pane.desktop.width}px`;
    canvas.style.height = `${pane.desktop.height}px`;
  } else {
    canvas.style.width = `${Math.round(rect.width)}px`;
    canvas.style.height = `${Math.round(rect.height)}px`;
  }
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  if (pane.surface && pane.surface.classList) pane.surface.classList.toggle('is-native', native);
  pane.ctx.imageSmoothingEnabled = true;
  pane.ctx.imageSmoothingQuality = 'high';
  blitFull(pane);
}

function blitFull(pane) {
  if (!pane.fb || !pane.ctx) return;
  const { scale, ox, oy } = fitRect(pane);
  pane.ctx.clearRect(0, 0, pane.canvas.width, pane.canvas.height);
  pane.ctx.drawImage(pane.fb, ox, oy, pane.fb.width * scale, pane.fb.height * scale);
}

function packetByteLength(packet) {
  if (!packet) return 0;
  return typeof packet.pixels?.byteLength === 'number' ? packet.pixels.byteLength : 0;
}

function paintPacketToFramebuffer(pane, packet, bounds) {
  const expect = packet.width * packet.height * (packet.rgb ? 3 : 4);
  if (!expect || !packet.pixels || packet.pixels.length < expect) return false;
  // 尺寸已经变过（resize 生效）的旧帧直接丢，别画到新缓冲上
  if (!pane.fb || !pane.fbCtx) return false;
  if (packet.desktopWidth !== pane.fb.width || packet.desktopHeight !== pane.fb.height) return false;
  const need = packet.width * packet.height * 4;
  if (packet.rgb && (!pane.rgbaScratch || pane.rgbaScratch.length < need)) {
    pane.rgbaScratch = new Uint8ClampedArray(need);
  }
  const rgba = packet.rgb
    ? expandRgb24(packet.pixels, packet.width, packet.height, pane.rgbaScratch)
    : new Uint8ClampedArray(packet.pixels.subarray(0, expect));
  const image = new ImageData(rgba, packet.width, packet.height);
  pane.fbCtx.putImageData(image, packet.x, packet.y);
  if (packet.kind === FRAME_KIND_FULL) bounds.full = true;
  bounds.minX = Math.min(bounds.minX, packet.x);
  bounds.minY = Math.min(bounds.minY, packet.y);
  bounds.maxX = Math.max(bounds.maxX, packet.x + packet.width);
  bounds.maxY = Math.max(bounds.maxY, packet.y + packet.height);
  return true;
}

function canCoalesceToFramebuffer(pane, packet) {
  if (!pane || !packet) return false;
  if (!(packet.desktopWidth > 0 && packet.desktopHeight > 0 && packet.width > 0 && packet.height > 0)) {
    return false;
  }
  const expect = packet.width * packet.height * (packet.rgb ? 3 : 4);
  if (!expect || !packet.pixels || packet.pixels.length < expect) return false;
  if (typeof ImageData !== 'function') return false;
  if (pane.fb && pane.fbCtx && pane.fb.width === packet.desktopWidth && pane.fb.height === packet.desktopHeight) {
    return true;
  }
  return typeof document !== 'undefined' && typeof document.createElement === 'function';
}

function coalesceIntoFramebuffer(pane, packets) {
  if (!pane || !packets || packets.length === 0) return false;
  const last = packets[packets.length - 1];
  if (!canCoalesceToFramebuffer(pane, last)) return false;
  const resized = ensureFramebuffer(pane, last.desktopWidth, last.desktopHeight, { blit: false });
  if (!pane.fb || !pane.fbCtx) return false;
  const bounds = (pane.framePendingDirty && !resized)
    ? pane.framePendingDirty
    : {
      minX: Infinity,
      minY: Infinity,
      maxX: -Infinity,
      maxY: -Infinity,
      full: resized,
      needResize: resized,
    };
  let applied = 0;
  for (const packet of packets) {
    if (paintPacketToFramebuffer(pane, packet, bounds)) applied += 1;
  }
  if (applied > 0 || resized) {
    pane.framePendingDirty = bounds;
    pane.frameCoalescedCount = (pane.frameCoalescedCount || 0) + applied;
  }
  return applied > 0;
}

export function requestFrameResync(pane, reason = 'overflow') {
  if (!pane || pane.disposed) return false;
  const now = typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
  if (pane.frameResyncPending && now - (pane.lastFrameResyncAt || 0) < FRAME_RESYNC_THROTTLE_MS) {
    return false;
  }
  if (pane.onFrameResync && pane.onFrameResync(pane, reason) === false) {
    pane.frameResyncPending = false;
    return false;
  }
  pane.frameResyncPending = true;
  pane.lastFrameResyncAt = now;
  pane.frameResyncCount = (pane.frameResyncCount || 0) + 1;
  return true;
}

export function getFrameBacklogBytes(pane) {
  const preInflateBytes = (pane?.frameInflateQueueBytes || 0) + (pane?.frameInflatingBytes || 0);
  const queueBytes = pane?.frameQueueBytes || 0;
  return {
    preInflateBytes,
    queueBytes,
    totalBytes: preInflateBytes + queueBytes,
  };
}

function cancelScheduledFrame(pane) {
  if (!pane?.frameRaf) return;
  const handle = pane.frameRaf;
  const kind = pane.frameRafKind;
  pane.frameRaf = 0;
  pane.frameRafKind = null;
  if (kind === 'raf' && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(handle);
  } else if (kind === 'timeout') {
    clearTimeout(handle);
  } else if (typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(handle);
  } else {
    clearTimeout(handle);
  }
}

/// 重置帧管线（新连接起跑或重连前调用）：推进代次、取消未执行 RAF、清空两级队列。
export function resetFramePipeline(pane, { onResync = null, releaseFramebuffer = false } = {}) {
  if (!pane) return 0;
  const gen = (pane.frameGeneration = (pane.frameGeneration || 0) + 1);
  pane.frameResyncEpoch = (pane.frameResyncEpoch || 0) + 1;
  cancelScheduledFrame(pane);
  pane.frameQueue = [];
  pane.frameQueueBytes = 0;
  pane.framePendingDirty = null;
  pane.frameInflateQueue = [];
  pane.frameInflateQueueBytes = 0;
  pane.frameInflatingBytes = 0;
  pane.frameInflatingItem = null;
  pane.frameInflating = false;
  pane.frameNeedsResync = false;
  pane.frameResyncPending = false;
  pane.lastFrameResyncAt = 0;
  pane.frameChain = Promise.resolve();
  pane.onFrameResync = onResync;
  if (releaseFramebuffer) {
    if (pane.fb) {
      try { pane.fb.width = 0; pane.fb.height = 0; } catch { /* ignore */ }
    }
    pane.fb = null;
    pane.fbCtx = null;
    pane.rgbaScratch = null;
  }
  return gen;
}

/// 关闭/断开/销毁窗格时彻底回收帧管线：取消 RAF、作废在途解压回调、释放队列与离屏缓冲。
export function disposeFramePipeline(pane, { releaseFramebuffer = true } = {}) {
  if (!pane) return 0;
  const gen = resetFramePipeline(pane, { onResync: null, releaseFramebuffer });
  pane.frameChannel = null;
  return gen;
}

/// 把一批帧包合成到离屏缓冲，再整体重采样到可见画布。
///
/// 服务端一次操作会推很多小脏矩形（动画、光标、窗口重绘），每包单独 `putImageData`
/// 再 `drawImage` 会把主线程打满，鼠标事件排到后面，表现就是卡顿与操作延迟。
/// 这里按帧合并：所有脏块先贴进缓冲，最后只按包围盒重绘一次。
export function compositePackets(pane, packets, pendingDirty = null) {
  if (!pane) return;
  const list = Array.isArray(packets) ? packets : [];
  if (list.length === 0 && !pendingDirty) return;
  let needFramebuffer = false;
  if (list.length > 0) {
    const last = list[list.length - 1];
    needFramebuffer = !pane.fb
      || pane.fb.width !== last.desktopWidth
      || pane.fb.height !== last.desktopHeight;
    if (needFramebuffer) ensureFramebuffer(pane, last.desktopWidth, last.desktopHeight);
  }
  if (!pane.fbCtx) return;

  const bounds = {
    minX: pendingDirty ? pendingDirty.minX : Infinity,
    minY: pendingDirty ? pendingDirty.minY : Infinity,
    maxX: pendingDirty ? pendingDirty.maxX : -Infinity,
    maxY: pendingDirty ? pendingDirty.maxY : -Infinity,
    full: !!pendingDirty?.full,
  };
  for (const packet of list) {
    paintPacketToFramebuffer(pane, packet, bounds);
  }
  if (pendingDirty?.needResize && !needFramebuffer) {
    sizeVisibleCanvas(pane);
    return;
  }
  if (!Number.isFinite(bounds.minX)) return;
  if (bounds.full || needFramebuffer) {
    blitFull(pane);
    return;
  }
  if (!pane.ctx) return;
  const { scale, ox, oy } = fitRect(pane);
  // 缩小时高质量重采样在 CPU 上很贵（每帧整块画面），降到 low 肉眼几乎看不出差别
  pane.ctx.imageSmoothingQuality = scale < 1 ? 'low' : 'high';
  pane.ctx.drawImage(
    pane.fb,
    bounds.minX, bounds.minY, bounds.maxX - bounds.minX, bounds.maxY - bounds.minY,
    ox + bounds.minX * scale, oy + bounds.minY * scale,
    (bounds.maxX - bounds.minX) * scale, (bounds.maxY - bounds.minY) * scale,
  );
}

export function applyFramePacket(pane, packet) {
  if (!packet) return;
  compositePackets(pane, [packet]);
}

function scheduleFrameFlush(pane) {
  if (!pane || pane.frameRaf || pane.disposed) return;
  const gen = pane.frameGeneration || 0;
  const useRaf = typeof requestAnimationFrame === 'function';
  pane.frameRafKind = useRaf ? 'raf' : 'timeout';
  const schedule = useRaf ? requestAnimationFrame : (fn) => setTimeout(fn, 16);
  pane.frameRaf = schedule(() => {
    pane.frameRaf = 0;
    pane.frameRafKind = null;
    if ((pane.frameGeneration || 0) !== gen || pane.disposed) return;
    flushFrameQueue(pane);
  });
}

export function flushFrameQueue(pane) {
  if (!pane || pane.disposed) return;
  const queue = pane.frameQueue || [];
  const pending = pane.framePendingDirty || null;
  pane.frameQueue = [];
  pane.frameQueueBytes = 0;
  pane.framePendingDirty = null;
  if (queue.length === 0 && !pending) return;
  compositePackets(pane, queue, pending);
}

/// 按动画帧合帧并执行容量边界：
/// - 正常负载：积压在 `maxQueueBytes` 以内，一帧内到达的包只重绘一次；
/// - 整帧（FULL）到达：直接取代旧积压与挂起脏区，解除重同步等待；
/// - 暂停绘制导致超出字节预算：有固定尺寸离屏背板时把增量脏矩形原序合入背板并释放
///   包引用（像素不丢、内存恒定）；无背板时清空积压并触发全帧重同步，绝不静默丢脏块。
export function queueFramePacket(pane, packet, options = null) {
  if (!pane || !packet || pane.disposed) return false;
  if (options?.generation !== undefined && (pane.frameGeneration || 0) !== options.generation) {
    return false;
  }
  const maxQueueBytes = options?.maxQueueBytes ?? pane.maxFrameQueueBytes ?? MAX_FRAME_QUEUE_BYTES;
  if (pane.frameNeedsResync) {
    if (packet.kind !== FRAME_KIND_FULL) {
      requestFrameResync(pane, 'awaiting-full-frame');
      return false;
    }
    if (!options?.keepResync) {
      pane.frameNeedsResync = false;
      pane.frameResyncPending = false;
    }
  }
  if (!pane.frameQueue) {
    pane.frameQueue = [];
    pane.frameQueueBytes = 0;
  }
  const bytes = packetByteLength(packet);
  if (packet.kind === FRAME_KIND_FULL) {
    pane.frameQueue = [packet];
    pane.frameQueueBytes = bytes;
    pane.framePendingDirty = null;
    scheduleFrameFlush(pane);
    return true;
  }
  if (packet.desktopWidth > 0 && pane.frameQueue.length > 0) {
    const last = pane.frameQueue[pane.frameQueue.length - 1];
    if (last.desktopWidth > 0 && (last.desktopWidth !== packet.desktopWidth || last.desktopHeight !== packet.desktopHeight)) {
      pane.frameQueue = [];
      pane.frameQueueBytes = 0;
      pane.framePendingDirty = null;
    }
  }
  // 暂停绘制期间已进入背板合帧模式：后续脏矩形直接贴进背板，队列保持 0 字节
  if (pane.framePendingDirty && canCoalesceToFramebuffer(pane, packet)) {
    coalesceIntoFramebuffer(pane, [packet]);
    scheduleFrameFlush(pane);
    return true;
  }
  if ((pane.frameQueueBytes || 0) + bytes <= maxQueueBytes) {
    pane.frameQueue.push(packet);
    pane.frameQueueBytes = (pane.frameQueueBytes || 0) + bytes;
    scheduleFrameFlush(pane);
    return true;
  }
  // 超出字节上限：优先把已有队列与新包合入固定尺寸背板（不丢增量像素）
  const batch = pane.frameQueue.length > 0 ? [...pane.frameQueue, packet] : [packet];
  if (coalesceIntoFramebuffer(pane, batch)) {
    pane.frameQueue = [];
    pane.frameQueueBytes = 0;
    scheduleFrameFlush(pane);
    return true;
  }
  // 无可用背板且无法在预算内容纳：丢弃不完整增量队列并请求后端全帧重同步
  pane.frameQueue = [];
  pane.frameQueueBytes = 0;
  pane.framePendingDirty = null;
  pane.frameNeedsResync = true;
  requestFrameResync(pane, 'queue-overflow');
  return false;
}

/* ---------------- 尺寸 ---------------- */

/* ---------------- 网络采样 ---------------- */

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

/// 状态栏:RDP 没有 SSH 会话对象,默认那条路径只会写「就绪 — 尚未建立连接」,
/// 于是窗格标题行说「已连接」、底部状态栏说「尚未建立连接」,同一屏自相矛盾。
/// 这里按窗格自己的四态写状态栏,并只点亮远程桌面真正支持的两个动作(断开 / 重连)。

/* ---------------- 帧通道 ---------------- */

/// 创建带代次守卫、解压前/后双字节边界与全帧重同步的帧消息处理器（供 Tauri Channel 与单测共用）。
export function createFrameHandler(pane, options = {}) {
  const gen = options.generation ?? (pane.frameGeneration || 0);
  const inflateFn = options.inflate || inflateFrameBody;
  const maxPreInflateBytes = options.maxPreInflateBytes ?? pane.maxPreInflateBytes ?? MAX_PRE_INFLATE_BYTES;
  const maxQueueBytes = options.maxQueueBytes ?? pane.maxFrameQueueBytes ?? MAX_FRAME_QUEUE_BYTES;
  if (options.onResync) pane.onFrameResync = options.onResync;

  const isStale = () => !pane || pane.disposed || (pane.frameGeneration || 0) !== gen;

  const triggerResync = (reason, { preserveFull = false } = {}) => {
    if (isStale()) return;
    const inflatingFull = preserveFull && pane.frameInflatingItem?.packet.kind === FRAME_KIND_FULL
      ? pane.frameInflatingItem
      : null;
    const queuedFull = preserveFull
      ? (pane.frameInflateQueue?.find?.((entry) => entry.packet.kind === FRAME_KIND_FULL) || null)
      : null;
    if (inflatingFull || queuedFull) {
      // 正在解压/排队中的整帧必须保留并绘出，仅丢弃其后的溢出脏尾并预约补帧，避免大整帧自毁活锁
      pane.frameInflateQueue = queuedFull ? [queuedFull] : [];
      pane.frameInflateQueueBytes = queuedFull ? queuedFull.bytes : 0;
      (queuedFull || inflatingFull).tailDropped = true;
      pane.frameNeedsResync = true;
      requestFrameResync(pane, reason);
      return;
    }
    pane.frameInflateQueue = [];
    pane.frameInflateQueueBytes = 0;
    pane.frameQueue = [];
    pane.frameQueueBytes = 0;
    pane.framePendingDirty = null;
    pane.frameResyncEpoch = (pane.frameResyncEpoch || 0) + 1;
    pane.frameNeedsResync = true;
    requestFrameResync(pane, reason);
  };

  const pump = () => {
    if (isStale() || pane.frameInflating) return;
    pane.frameInflating = true;
    const chain = (async () => {
      try {
        while (!isStale() && pane.frameInflateQueue && pane.frameInflateQueue.length > 0) {
          const item = pane.frameInflateQueue.shift();
          pane.frameInflateQueueBytes = Math.max(0, (pane.frameInflateQueueBytes || 0) - item.bytes);
          if (item.gen !== (pane.frameGeneration || 0)) continue;
          if (item.resyncEpoch !== (pane.frameResyncEpoch || 0)) continue;
          if (pane.frameNeedsResync && item.packet.kind !== FRAME_KIND_FULL) continue;
          if (!item.packet.compressed) {
            pane.frames = (pane.frames || 0) + 1;
            try {
              queueFramePacket(pane, item.packet, { generation: gen, maxQueueBytes });
            } catch (error) {
              console.error('[desktop] 画布绘制失败', error);
            }
            continue;
          }
          pane.frameInflatingBytes = item.bytes;
          pane.frameInflatingItem = item;
          let pixels;
          try {
            pixels = await inflateFn(item.packet.pixels);
          } catch (error) {
            console.warn('[desktop] 帧解压失败', error);
            if (!isStale() && item.resyncEpoch === (pane.frameResyncEpoch || 0)) {
              triggerResync('inflate-error');
            }
            continue;
          } finally {
            if (!isStale()) {
              pane.frameInflatingBytes = 0;
              pane.frameInflatingItem = null;
            }
          }
          if (isStale()) break;
          if (item.resyncEpoch !== (pane.frameResyncEpoch || 0)) continue;
          if (pane.frameNeedsResync && item.packet.kind !== FRAME_KIND_FULL) continue;
          pane.frames = (pane.frames || 0) + 1;
          try {
            queueFramePacket(pane, { ...item.packet, compressed: false, pixels }, {
              generation: gen,
              maxQueueBytes,
              keepResync: !!item.tailDropped,
            });
          } catch (error) {
            console.error('[desktop] 画布绘制失败', error);
          }
        }
      } finally {
        if (!isStale()) {
          pane.frameInflating = false;
          pane.frameInflatingBytes = 0;
          pane.frameInflatingItem = null;
        }
      }
    })();
    pane.frameChain = chain;
  };

  return (message) => {
    if (isStale()) return;
    const bytes = message instanceof Uint8Array ? message : new Uint8Array(message);
    const packet = decodeFramePacket(bytes);
    if (!packet) {
      pane.badFrames = (pane.badFrames || 0) + 1;
      if (pane.badFrames === 1) console.warn('[desktop] 帧包无法解析', bytes?.length);
      return;
    }
    pane.bytesIn = (pane.bytesIn || 0) + bytes.length;
    if (pane.frameNeedsResync && packet.kind !== FRAME_KIND_FULL) {
      requestFrameResync(pane, 'awaiting-full-frame');
      return;
    }
    if (packet.kind === FRAME_KIND_FULL) {
      // 整帧覆盖所有未解压的旧积压与在途脏帧
      pane.frameInflateQueue = [];
      pane.frameInflateQueueBytes = 0;
      pane.frameResyncEpoch = (pane.frameResyncEpoch || 0) + 1;
      pane.frameNeedsResync = false;
      pane.frameResyncPending = false;
      if (!packet.compressed) {
        pane.frames = (pane.frames || 0) + 1;
        try {
          queueFramePacket(pane, packet, { generation: gen, maxQueueBytes });
        } catch (error) {
          console.error('[desktop] 画布绘制失败', error);
        }
        return;
      }
      const itemBytes = packetByteLength(packet);
      pane.frameInflateQueue = [{
        packet,
        bytes: itemBytes,
        gen,
        resyncEpoch: pane.frameResyncEpoch,
        tailDropped: false,
      }];
      pane.frameInflateQueueBytes = itemBytes;
      pump();
      return;
    }
    // 非整帧且当前无在途解压队列：直接走同步快路径
    if (!packet.compressed && !pane.frameInflating && (!pane.frameInflateQueue || pane.frameInflateQueue.length === 0)) {
      pane.frames = (pane.frames || 0) + 1;
      try {
        queueFramePacket(pane, packet, { generation: gen, maxQueueBytes });
      } catch (error) {
        console.error('[desktop] 画布绘制失败', error);
      }
      return;
    }
    // 压缩帧（或紧随压缩帧之后的未压缩帧）走显式有界 FIFO，保证顺序并严格限制积压字节
    const itemBytes = packetByteLength(packet);
    const preInflateBytes = (pane.frameInflateQueueBytes || 0) + (pane.frameInflatingBytes || 0);
    if (preInflateBytes + itemBytes > maxPreInflateBytes) {
      triggerResync('inflate-overflow', { preserveFull: true });
      return;
    }
    if (!pane.frameInflateQueue) pane.frameInflateQueue = [];
    pane.frameInflateQueue.push({
      packet,
      bytes: itemBytes,
      gen,
      resyncEpoch: pane.frameResyncEpoch || 0,
    });
    pane.frameInflateQueueBytes = (pane.frameInflateQueueBytes || 0) + itemBytes;
    pump();
  };
}

export function makeFrameChannel(pane, options = {}) {
  const api2 = typeof window !== 'undefined' ? window.__TAURI__?.core : null;
  if (!api2 || typeof api2.Channel !== 'function') return null;
  return new api2.Channel(createFrameHandler(pane, options));
}


/* ---------------- 公共覆盖层/指针 ---------------- */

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

/// 桌面画布通用鼠标绑定:按下/抬起/移动(rAF 合帧)/滚轮/右键禁默认。
export function bindDesktopPointer(pane, { onDown, onUp, onMove, flushMove, onWheel, fallbackImmediate = false }) {
  const surface = pane.surface;
  if (!surface) return;
  let frame = 0;
  const flush = () => { frame = 0; flushMove?.(); };
  surface.addEventListener('mousedown', (event) => {
    event.preventDefault();
    surface.focus?.();
    onDown?.(event);
  });
  surface.addEventListener('mouseup', (event) => onUp?.(event));
  surface.addEventListener('mousemove', (event) => {
    if (onMove?.(event) === false) return;
    if (frame) return;
    if (typeof requestAnimationFrame !== 'function') {
      if (fallbackImmediate) flush();
      return;
    }
    frame = requestAnimationFrame(flush);
  });
  surface.addEventListener('contextmenu', (event) => event.preventDefault());
  surface.addEventListener('wheel', (event) => {
    event.preventDefault();
    onWheel?.(event);
  }, { passive: false });
}
