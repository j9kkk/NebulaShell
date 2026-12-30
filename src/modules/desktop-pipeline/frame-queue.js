// 共享桌面管线：窗格帧状态、两级有界帧队列、rAF 合帧与全帧重同步。
import {
  FRAME_KIND_FULL,
  FRAME_RESYNC_THROTTLE_MS,
  MAX_FRAME_QUEUE_BYTES,
  packetByteLength,
} from './codec.js';
import {
  canCoalesceToFramebuffer,
  coalesceIntoFramebuffer,
  compositePackets,
} from './canvas.js';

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
