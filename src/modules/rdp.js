// RDP 门面:帧/画布在 desktop-pipeline,输入在 rdp/input,窗格在 rdp/pane,会话在 rdp/session。

import { bindRdpActions } from './rdp/pane.js';
import { connectRdpPane, disconnectRdpPane, replyCert } from './rdp/session.js';

// 浮层按钮的连接/断开/证书回执由本门面注入到 pane 层,避免 pane ↔ session 静态环。
bindRdpActions({ connectRdpPane, disconnectRdpPane, replyCert });

export {
  FRAME_MAGIC, FRAME_HEADER_LEN, FRAME_KIND_DIRTY, FRAME_KIND_FULL, FRAME_VERSION_RAW,
  FRAME_VERSION_DEFLATE, FRAME_VERSION_RGB24, FRAME_VERSION_RGB24_DEFLATE, REMOTE_PIXEL_BUDGET,
  MAX_PRE_INFLATE_BYTES, MAX_FRAME_QUEUE_BYTES, FRAME_RESYNC_THROTTLE_MS,
  decodeFramePacket, canInflateFrames, expandRgb24, inflateFrameBody, sizeVisibleCanvas, fitRect,
  compositePackets, applyFramePacket, queueFramePacket, flushFrameQueue, createFrameHandler,
  makeFrameChannel, resetFramePipeline, disposeFramePipeline, getFrameBacklogBytes,
  requestFrameResync,
} from './desktop-pipeline.js';
export * from './rdp/input.js';
export * from './rdp/pane.js';
export * from './rdp/session.js';
