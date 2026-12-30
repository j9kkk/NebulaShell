// 共享桌面管线：双缓冲离屏 Framebuffer、可见 Canvas 缩放与脏矩形合成。
import { fitRect } from '../desktop-geometry.js';
import { FRAME_KIND_FULL, expandRgb24 } from './codec.js';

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

export function canCoalesceToFramebuffer(pane, packet) {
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

export function coalesceIntoFramebuffer(pane, packets) {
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
