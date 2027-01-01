// 共享桌面管线薄门面：实现按 codec / canvas / frame-queue / input-vnc / net-stat 拆分，
// 本文件 100% 保留原有具名导出签名，无顶层副作用，供 RDP/VNC 与单测零改动导入。

export { fitRect, desktopPoint } from './desktop-geometry.js';

export {
  FRAME_MAGIC,
  FRAME_HEADER_LEN,
  FRAME_KIND_DIRTY,
  FRAME_KIND_FULL,
  FRAME_VERSION_RAW,
  FRAME_VERSION_DEFLATE,
  FRAME_VERSION_RGB24,
  FRAME_VERSION_RGB24_DEFLATE,
  REMOTE_PIXEL_BUDGET,
  MAX_PRE_INFLATE_BYTES,
  MAX_FRAME_QUEUE_BYTES,
  FRAME_RESYNC_THROTTLE_MS,
  decodeFramePacket,
  canInflateFrames,
  expandRgb24,
  inflateFrameBody,
} from './desktop-pipeline/codec.js';

export {
  deviceScale,
  sizeVisibleCanvas,
  compositePackets,
  applyFramePacket,
} from './desktop-pipeline/canvas.js';

export {
  createFrameState,
  requestFrameResync,
  getFrameBacklogBytes,
  resetFramePipeline,
  disposeFramePipeline,
  flushFrameQueue,
  queueFramePacket,
} from './desktop-pipeline/frame-queue.js';

export {
  createFrameHandler,
  makeFrameChannel,
} from './desktop-pipeline/channel.js';

export {
  KEYSYMS,
  keysymForCode,
  keysymForEvent,
  vncButtonBit,
  VNC_WHEEL_UP,
  VNC_WHEEL_DOWN,
  vncWheelBit,
  MAC_VNC_SHORTCUTS,
  shortcutKeyEvents,
  findVncShortcut,
  hasNonLatin1,
  vncClipboardEnabled,
  sendVncClipboard,
  applyVncClipboardText,
  syncVncClipboardFromLocal,
  createVncPaneState,
  bindDesktopPointer,
} from './desktop-pipeline/input-vnc.js';

export {
  initDesktopPipeline,
  updateDesktopStatusbar,
  startNetStat,
  stopNetStat,
  beginDesktopOverlay,
  desktopPanesIn,
  findDesktopPane,
  focusedDesktopPane,
  activeDesktopPane,
  routeDesktopEventPane,
} from './desktop-pipeline/net-stat.js';
