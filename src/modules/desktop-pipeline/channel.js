// 共享桌面管线：带代次守卫、解压前/后双字节边界与全帧重同步的帧消息处理器及 Tauri Channel 封装。
import {
  FRAME_KIND_FULL,
  MAX_FRAME_QUEUE_BYTES,
  MAX_PRE_INFLATE_BYTES,
  decodeFramePacket,
  inflateFrameBody,
  packetByteLength,
} from './codec.js';
import { queueFramePacket, requestFrameResync } from './frame-queue.js';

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
