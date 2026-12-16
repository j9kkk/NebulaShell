// 共享桌面管线:RDP 与 VNC 共用的 NBFR 帧解码/Zlib、双缓冲 Canvas 合成、
// 网络采样、状态栏、键位/快捷键换算与 VNC 剪贴板。DOM/IPC 依赖集中注入,
// 本文件无顶层副作用,单测可直接 import 纯函数。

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

export function expandRgb24(pixels, width, height) {
  const count = width * height;
  const out = new Uint8ClampedArray(count * 4);
  for (let i = 0; i < count; i += 1) {
    const src = i * 3;
    const dst = i * 4;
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
    frameChannel: null,
    frameQueue: [],
    frameRaf: 0,
    frameChain: Promise.resolve(),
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
function ensureFramebuffer(pane, width, height) {
  if (pane.fb && pane.fb.width === width && pane.fb.height === height) return;
  const fb = document.createElement('canvas');
  fb.width = width;
  fb.height = height;
  pane.fb = fb;
  pane.fbCtx = fb.getContext('2d');
  pane.desktop = { width, height };
  sizeVisibleCanvas(pane);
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

/// 画面按「等比适应」画进可见画布:远端分辨率与窗格比例不一致时(分屏、后端还没
/// 跟上 resize)在两侧留背景色,绝不横向/纵向拉伸 —— 拉伸会让窗口与文字比例失真,
/// 用户看到的桌面就是错的比例。返回 {scale, ox, oy} 供脏矩形复用同一套变换。
/// pane.view.scaleFit === false 时改为 1:1(native):画布已按桌面尺寸撑开,不缩放不留边。
export function fitRect(pane) {
  const dw = Math.max(1, pane.desktop?.width || 0);
  const dh = Math.max(1, pane.desktop?.height || 0);
  const cw = Math.max(1, pane.canvas?.width || 1);
  const ch = Math.max(1, pane.canvas?.height || 1);
  if (pane.view?.scaleFit === false) {
    return { scale: Math.max(cw / dw, ch / dh), ox: 0, oy: 0 };
  }
  const scale = Math.min(cw / dw, ch / dh);
  return { scale, ox: (cw - dw * scale) / 2, oy: (ch - dh * scale) / 2 };
}

function blitFull(pane) {
  if (!pane.fb || !pane.ctx) return;
  const { scale, ox, oy } = fitRect(pane);
  pane.ctx.clearRect(0, 0, pane.canvas.width, pane.canvas.height);
  pane.ctx.drawImage(pane.fb, ox, oy, pane.fb.width * scale, pane.fb.height * scale);
}

/// 把一批帧包合成到离屏缓冲，再整体重采样到可见画布。
///
/// 服务端一次操作会推很多小脏矩形（动画、光标、窗口重绘），每包单独 `putImageData`
/// 再 `drawImage` 会把主线程打满，鼠标事件排到后面，表现就是卡顿与操作延迟。
/// 这里按帧合并：所有脏块先贴进缓冲，最后只按包围盒重绘一次。
export function compositePackets(pane, packets) {
  if (!pane || !packets || packets.length === 0) return;
  const last = packets[packets.length - 1];
  const needFramebuffer = !pane.fb
    || pane.fb.width !== last.desktopWidth
    || pane.fb.height !== last.desktopHeight;
  if (needFramebuffer) ensureFramebuffer(pane, last.desktopWidth, last.desktopHeight);
  if (!pane.fbCtx) return;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let whole = false;
  for (const packet of packets) {
    const expect = packet.width * packet.height * (packet.rgb ? 3 : 4);
    if (!expect || packet.pixels.length < expect) continue;
    // 尺寸已经变过（resize 生效）的旧帧直接丢，别画到新缓冲上
    if (packet.desktopWidth !== pane.fb.width || packet.desktopHeight !== pane.fb.height) continue;
    const rgba = packet.rgb
      ? expandRgb24(packet.pixels, packet.width, packet.height)
      : new Uint8ClampedArray(packet.pixels.slice(0, expect));
    const image = new ImageData(rgba, packet.width, packet.height);
    pane.fbCtx.putImageData(image, packet.x, packet.y);
    if (packet.kind === FRAME_KIND_FULL) whole = true;
    minX = Math.min(minX, packet.x);
    minY = Math.min(minY, packet.y);
    maxX = Math.max(maxX, packet.x + packet.width);
    maxY = Math.max(maxY, packet.y + packet.height);
  }
  if (!Number.isFinite(minX)) return;
  if (whole || needFramebuffer) {
    blitFull(pane);
    return;
  }
  const { scale, ox, oy } = fitRect(pane);
  // 缩小时高质量重采样在 CPU 上很贵（每帧整块画面），降到 low 肉眼几乎看不出差别
  pane.ctx.imageSmoothingQuality = scale < 1 ? 'low' : 'high';
  pane.ctx.drawImage(
    pane.fb,
    minX, minY, maxX - minX, maxY - minY,
    ox + minX * scale, oy + minY * scale,
    (maxX - minX) * scale, (maxY - minY) * scale,
  );
}

export function applyFramePacket(pane, packet) {
  if (!packet) return;
  compositePackets(pane, [packet]);
}

/// 按动画帧合帧：一帧内到达的包只重绘一次。
export function queueFramePacket(pane, packet) {
  if (!pane || !packet) return;
  if (!pane.frameQueue) pane.frameQueue = [];
  pane.frameQueue.push(packet);
  if (pane.frameRaf) return;
  const schedule = typeof requestAnimationFrame === 'function'
    ? requestAnimationFrame
    : (fn) => setTimeout(fn, 16);
  pane.frameRaf = schedule(() => {
    pane.frameRaf = 0;
    const queue = pane.frameQueue || [];
    pane.frameQueue = [];
    compositePackets(pane, queue);
  });
}

/* ---------------- 尺寸 ---------------- */

function bindRdpResize(pane) {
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

export function makeFrameChannel(pane) {
  const api2 = window.__TAURI__?.core;
  if (!api2 || typeof api2.Channel !== 'function') return null;
  const channel = new api2.Channel((message) => {
    const bytes = message instanceof Uint8Array ? message : new Uint8Array(message);
    const packet = decodeFramePacket(bytes);
    if (!packet) {
      pane.badFrames = (pane.badFrames || 0) + 1;
      if (pane.badFrames === 1) console.warn('[rdp] 帧包无法解析', bytes?.length);
      return;
    }
    pane.bytesIn = (pane.bytesIn || 0) + bytes.length;
    if (!packet.compressed) {
      pane.frames = (pane.frames || 0) + 1;
      try {
        queueFramePacket(pane, packet);
      } catch (error) {
        console.error('[rdp] 画布绘制失败', error);
      }
      return;
    }
    // 压缩帧要异步解压：串成一条链保证顺序，乱序贴图会让画面撕裂
    pane.frameChain = (pane.frameChain || Promise.resolve())
      .then(async () => {
        const pixels = await inflateFrameBody(packet.pixels);
        pane.frames = (pane.frames || 0) + 1;
        queueFramePacket(pane, { ...packet, compressed: false, pixels });
      })
      .catch((error) => console.warn('[rdp] 帧解压失败', error));
  });
  return channel;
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
    onMove?.(event);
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
