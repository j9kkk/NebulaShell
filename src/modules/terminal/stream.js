// 终端输出流:ssh:data 两档合帧(空闲首包微任务低延迟 + 连续刷屏 rAF/后台降频)与
// xterm 解析在途背压 + 采集素材环形缓冲。
// 单独成文件是为了让 session.js 只关心会话生命周期;这里只依赖调用表 hub,
// 不反向 import session.js(避免成环)。
import { state } from '../core.js';
import { hub } from './hub.js';
import { createSequenceFilter } from '../../shared/term-text.js';

const OUTPUT_TAIL_LIMIT = 6000;
/// 连续流判定窗口(ms)与字节阈值:24ms 内已输出 >= 4 KiB 或存在在途未解析数据时,
/// 从微任务切入 rAF/定时合帧(避免高速交互打字被误延迟,同时在真实刷屏时立即收敛到屏幕刷新率)。
export const SSH_STREAM_BURST_WINDOW_MS = 24;
export const SSH_STREAM_BURST_BYTES = 4096;
/// xterm 内部未完成解析的在途 UTF-8 字节高水位(512 KiB):超过后暂停继续喂写,等 write 回调回落再续。
export const SSH_STREAM_HIGH_WATER_BYTES = 512 * 1024;
/// 单帧最多送入 xterm.write 的 UTF-8 字节上限(128 KiB),防止单帧长时间阻塞主线程解析。
export const SSH_STREAM_MAX_WRITE_CHARS = 128 * 1024;
export const SSH_STREAM_MAX_WRITE_BYTES = SSH_STREAM_MAX_WRITE_CHARS;
/// 不可见后台标签的连续输出降频合帧周期(ms):优先保障前台 60fps,切回前台立即冲刷。
export const SSH_STREAM_HIDDEN_FLUSH_MS = 64;
/// 渲染层待写队列硬内存上限（2 MiB UTF-8 字节）：防止极端持续洪泛或 xterm 解析停滞时
/// 前端待写缓冲无界增长，超限时在完整 UTF-16 码点边界裁掉最旧前缀并保留最新 2 MiB 尾部。
export const SSH_STREAM_MAX_QUEUED_BYTES = 2 * 1024 * 1024;

const sshDataBatcher = new WeakMap();

function nowMs() {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

/// 计算字符串真实 UTF-8 字节长度（无额外编码器分配，正确处理代理对与多字节字符）。
export function utf8ByteLength(str) {
  if (!str) return 0;
  let bytes = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/// 按 UTF-8 字节上限在完整码点/代理对边界切分字符串前缀，确保返回前缀字节数严格 <= maxBytes。
function sliceByUtf8Bytes(str, maxBytes) {
  if (!str || maxBytes <= 0) return { head: '', rest: str || '', headBytes: 0 };
  let bytes = 0;
  let i = 0;
  while (i < str.length) {
    const code = str.charCodeAt(i);
    let step = 1;
    let cpBytes = 1;
    if (code < 0x80) {
      cpBytes = 1;
    } else if (code < 0x800) {
      cpBytes = 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        step = 2;
        cpBytes = 4;
      } else {
        cpBytes = 3;
      }
    } else {
      cpBytes = 3;
    }
    if (bytes + cpBytes > maxBytes) break;
    bytes += cpBytes;
    i += step;
  }
  if (i === 0) return { head: '', rest: str, headBytes: 0 };
  if (i === str.length) return { head: str, rest: '', headBytes: bytes };
  return { head: str.slice(0, i), rest: str.slice(i), headBytes: bytes };
}

/// 从字符串头部丢弃至少 `dropAtLeastBytes` UTF-8 字节（停在完整码点/代理对边界），保留最新尾部。
function dropLeadingUtf8Bytes(str, dropAtLeastBytes) {
  if (!str || dropAtLeastBytes <= 0) return { rest: str || '', droppedBytes: 0 };
  let dropped = 0;
  let i = 0;
  while (i < str.length && dropped < dropAtLeastBytes) {
    const code = str.charCodeAt(i);
    let step = 1;
    let cpBytes = 1;
    if (code < 0x80) {
      cpBytes = 1;
    } else if (code < 0x800) {
      cpBytes = 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        step = 2;
        cpBytes = 4;
      } else {
        cpBytes = 3;
      }
    } else {
      cpBytes = 3;
    }
    dropped += cpBytes;
    i += step;
  }
  return { rest: i >= str.length ? '' : str.slice(i), droppedBytes: dropped };
}

/// 队列裁剪后向 xterm 注入的 VT 解析器复位前缀：
/// CAN(0x18) 立即中止任意未闭合的 OSC/DCS/CSI/ESC/APC/PM/SOS 状态回到 GROUND，
/// 随后 ESC[0m 复位 SGR 属性，防止裁剪丢掉序列结束符（如 1 字节 BEL）后后续正常输出被解析器吞掉。
const XTERM_PARSER_RESET_SEQ = '\x18\x1b[0m';
const XTERM_PARSER_RESET_BYTES = XTERM_PARSER_RESET_SEQ.length;

function enforceQueueCap(batch) {
  let droppedAny = false;
  while (batch.queuedBytes > SSH_STREAM_MAX_QUEUED_BYTES && batch.chunks.length > 0) {
    const excess = batch.queuedBytes - SSH_STREAM_MAX_QUEUED_BYTES;
    const head = batch.chunks[0];
    if (head.bytes <= excess) {
      batch.chunks.shift();
      batch.queuedBytes = Math.max(0, batch.queuedBytes - head.bytes);
      batch.droppedBytes += head.bytes;
      droppedAny = true;
    } else {
      const { rest, droppedBytes } = dropLeadingUtf8Bytes(head.text, excess);
      if (!rest) {
        batch.chunks.shift();
      } else {
        batch.chunks[0] = { text: rest, bytes: Math.max(0, head.bytes - droppedBytes) };
      }
      batch.queuedBytes = Math.max(0, batch.queuedBytes - droppedBytes);
      batch.droppedBytes += droppedBytes;
      droppedAny = true;
      break;
    }
  }
  if (droppedAny) batch.needsParserReset = true;
}

function isSessionVisible(session) {
  if (!session) return false;
  if (typeof hub.visibleSessions !== 'function') return true;
  const visible = hub.visibleSessions();
  if (!Array.isArray(visible)) return true;
  if (visible.includes(session)) return true;
  // 区分「尚未挂标签树的轻量单测环境」与「纯 RDP/VNC 活跃标签导致可见 SSH 为空」：
  // 只要标签表非空或会话已归属某标签，visible 为空即真实不可见，必须进入后台降频。
  if (visible.length === 0 && !session.tabId && !(state.tabs?.size > 0)) return true;
  return false;
}

function supportsWriteCallback(term) {
  return typeof term?.write === 'function' && term.write.length >= 2;
}

function cancelScheduled(batch) {
  if (!batch || !batch.scheduledKind) return;
  const kind = batch.scheduledKind;
  const handle = batch.scheduleHandle;
  batch.scheduledKind = null;
  batch.scheduleHandle = 0;
  if (kind === 'raf' && handle && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(handle);
  } else if (kind === 'timer' && handle && typeof clearTimeout === 'function') {
    clearTimeout(handle);
  }
}

function takeNextPayload(batch, maxBytes) {
  if (!batch.chunks.length || maxBytes <= 0) return { text: '', bytes: 0 };
  if (maxBytes === Infinity || batch.queuedBytes <= maxBytes) {
    const text = batch.chunks.length === 1 ? batch.chunks[0].text : batch.chunks.map((c) => c.text).join('');
    const bytes = batch.queuedBytes;
    batch.chunks = [];
    batch.queuedBytes = 0;
    return { text, bytes };
  }
  const picked = [];
  let bytes = 0;
  while (batch.chunks.length > 0 && bytes < maxBytes) {
    const head = batch.chunks[0];
    const remain = maxBytes - bytes;
    if (head.bytes <= remain) {
      picked.push(head.text);
      bytes += head.bytes;
      batch.chunks.shift();
    } else {
      const { head: part, rest, headBytes } = sliceByUtf8Bytes(head.text, remain);
      if (!part) break;
      picked.push(part);
      bytes += headBytes;
      if (rest) {
        batch.chunks[0] = { text: rest, bytes: head.bytes - headBytes };
      } else {
        batch.chunks.shift();
      }
      break;
    }
  }
  batch.queuedBytes = Math.max(0, batch.queuedBytes - bytes);
  return { text: picked.length === 1 ? picked[0] : picked.join(''), bytes };
}

function scheduleBatch(session, batch) {
  if (!batch || batch.disposed || batch.scheduledKind || batch.chunks.length === 0) return;
  // 在途解析字节达到高水位时暂停主动调度,由 term.write 完成回调唤醒。
  if (batch.inFlightBytes >= SSH_STREAM_HIGH_WATER_BYTES) return;
  const now = nowMs();
  const windowFresh = batch.lastFlushAt > 0 && now - batch.lastFlushAt < SSH_STREAM_BURST_WINDOW_MS;
  if (!windowFresh) batch.windowBytes = 0;
  const inBurst = batch.inFlightBytes > 0
    || (windowFresh && batch.windowBytes >= SSH_STREAM_BURST_BYTES)
    || batch.queuedBytes > SSH_STREAM_MAX_WRITE_BYTES;
  const visible = isSessionVisible(session);

  if (!inBurst && visible) {
    batch.scheduledKind = 'microtask';
    batch.scheduleHandle = 0;
    queueMicrotask(() => {
      if (batch.scheduledKind !== 'microtask') return;
      batch.scheduledKind = null;
      flushScheduled(session, batch);
    });
    return;
  }

  if (!visible && typeof setTimeout === 'function') {
    batch.scheduledKind = 'timer';
    batch.scheduleHandle = setTimeout(() => {
      if (batch.scheduledKind !== 'timer') return;
      batch.scheduledKind = null;
      batch.scheduleHandle = 0;
      flushScheduled(session, batch);
    }, SSH_STREAM_HIDDEN_FLUSH_MS);
    return;
  }

  if (typeof requestAnimationFrame === 'function') {
    batch.scheduledKind = 'raf';
    batch.scheduleHandle = requestAnimationFrame(() => {
      if (batch.scheduledKind !== 'raf') return;
      batch.scheduledKind = null;
      batch.scheduleHandle = 0;
      flushScheduled(session, batch);
    });
    return;
  }

  if (typeof setTimeout === 'function') {
    batch.scheduledKind = 'timer';
    batch.scheduleHandle = setTimeout(() => {
      if (batch.scheduledKind !== 'timer') return;
      batch.scheduledKind = null;
      batch.scheduleHandle = 0;
      flushScheduled(session, batch);
    }, 16);
    return;
  }

  batch.scheduledKind = 'microtask';
  queueMicrotask(() => {
    if (batch.scheduledKind !== 'microtask') return;
    batch.scheduledKind = null;
    flushScheduled(session, batch);
  });
}

function writePayload(session, batch, payload, payloadBytes) {
  if (!payload || !session?.term) return;
  const trackBackpressure = supportsWriteCallback(session.term);
  if (trackBackpressure) {
    batch.inFlightBytes += payloadBytes;
    let settled = false;
    const onParsed = () => {
      if (settled) return;
      settled = true;
      batch.inFlightBytes = Math.max(0, batch.inFlightBytes - payloadBytes);
      if (!batch.disposed && batch.chunks.length > 0 && batch.inFlightBytes < SSH_STREAM_HIGH_WATER_BYTES) {
        scheduleBatch(session, batch);
      }
    };
    session.term.write(payload, onParsed);
  } else {
    session.term.write(payload);
  }
  const now = nowMs();
  if (batch.lastFlushAt > 0 && now - batch.lastFlushAt < SSH_STREAM_BURST_WINDOW_MS) {
    batch.windowBytes = (batch.windowBytes || 0) + payloadBytes;
  } else {
    batch.windowBytes = payloadBytes;
  }
  batch.lastFlushAt = now;
  if (session.pendingFirstPaint) {
    session.pendingFirstPaint = false;
    hub.firstPaint(session);
  }
  if (session.collectOutput) appendCollectedOutput(session, payload);
}

function commitNextChunk(session, batch, { allowUnboundedSync = false } = {}) {
  if (batch.chunks.length === 0) return;
  const trackBackpressure = supportsWriteCallback(session.term);
  const visible = isSessionVisible(session);
  let limit;
  if (trackBackpressure) {
    const remainingBudget = Math.max(0, SSH_STREAM_HIGH_WATER_BYTES - batch.inFlightBytes);
    if (remainingBudget === 0) return;
    // 不可见后台会话 64ms 定时唤醒时允许吃满剩余 512 KiB 预算（~8 MiB/s），
    // 既避免前台 rAF 抖动，又防止 3.9 MiB/s 级后台流在低频周期内形成积压。
    const perTickCap = visible ? SSH_STREAM_MAX_WRITE_BYTES : SSH_STREAM_HIGH_WATER_BYTES;
    limit = Math.min(perTickCap, remainingBudget);
  } else {
    limit = allowUnboundedSync
      ? Infinity
      : (visible ? SSH_STREAM_MAX_WRITE_BYTES : SSH_STREAM_HIGH_WATER_BYTES);
  }
  const needReset = !!batch.needsParserReset;
  const resetBytes = needReset ? XTERM_PARSER_RESET_BYTES : 0;
  if (trackBackpressure && needReset && limit < resetBytes) return;
  const dataLimit = limit === Infinity ? Infinity : Math.max(0, limit - resetBytes);
  const { text, bytes } = dataLimit > 0 ? takeNextPayload(batch, dataLimit) : { text: '', bytes: 0 };
  if (!text && !needReset) return;
  const outText = needReset ? `${XTERM_PARSER_RESET_SEQ}${text}` : text;
  const outBytes = resetBytes + bytes;
  if (needReset) batch.needsParserReset = false;
  writePayload(session, batch, outText, outBytes);
  if (batch.chunks.length > 0 && (!trackBackpressure || batch.inFlightBytes < SSH_STREAM_HIGH_WATER_BYTES)) {
    scheduleBatch(session, batch);
  }
}

function flushScheduled(session, batch) {
  if (!batch || batch.disposed || sshDataBatcher.get(session) !== batch) return;
  commitNextChunk(session, batch, { allowUnboundedSync: false });
}

export function enqueueSshData(session, data) {
  if (!session || !data) return;
  let batch = sshDataBatcher.get(session);
  if (!batch || batch.disposed) {
    batch = {
      chunks: [],
      queuedBytes: 0,
      inFlightBytes: 0,
      droppedBytes: 0,
      needsParserReset: false,
      scheduledKind: null,
      scheduleHandle: 0,
      lastFlushAt: 0,
      windowBytes: 0,
      disposed: false,
    };
    sshDataBatcher.set(session, batch);
  }
  const bytes = utf8ByteLength(data);
  batch.chunks.push({ text: data, bytes });
  batch.queuedBytes += bytes;
  enforceQueueCap(batch);
  scheduleBatch(session, batch);
}

export function flushSshData(session, { discard = false } = {}) {
  const batch = session ? sshDataBatcher.get(session) : null;
  if (!batch) return;
  cancelScheduled(batch);
  if (discard) {
    batch.disposed = true;
    batch.chunks = [];
    batch.queuedBytes = 0;
    batch.inFlightBytes = 0;
    batch.droppedBytes = 0;
    batch.needsParserReset = false;
    sshDataBatcher.delete(session);
    return;
  }
  if (batch.chunks.length === 0) return;
  // 所有无损冲刷共用在途字节剩余额度：立即提交额度内第一批，余量由解析回调按严格 FIFO 排空。
  commitNextChunk(session, batch, { allowUnboundedSync: true });
}

export function getSshStreamStats(session) {
  const batch = session ? sshDataBatcher.get(session) : null;
  if (!batch) {
    return {
      queuedBytes: 0,
      inFlightBytes: 0,
      droppedBytes: 0,
      queuedChars: 0,
      inFlightChars: 0,
      scheduledKind: null,
    };
  }
  return {
    queuedBytes: batch.queuedBytes,
    inFlightBytes: batch.inFlightBytes,
    droppedBytes: batch.droppedBytes,
    queuedChars: batch.queuedBytes,
    inFlightChars: batch.inFlightBytes,
    scheduledKind: batch.scheduledKind,
  };
}

// 采集素材按块累积,只在读取 lastOutput 时拼接并截到尾部 6000 字符,
// 避免每个 ssh:data 包都复制 6KB 字符串再 .slice(-6000)。
export function appendCollectedOutput(session, text) {
  if (!text) return;
  session.seqFilter ||= createSequenceFilter();
  const filtered = session.seqFilter.push(text);
  if (!filtered) return;
  const chunks = session.outputChunks;
  chunks.push(filtered);
  let total = session.outputLength + filtered.length;
  while (total > OUTPUT_TAIL_LIMIT && chunks.length) {
    const first = chunks[0];
    const over = total - OUTPUT_TAIL_LIMIT;
    if (first.length <= over) { chunks.shift(); total -= first.length; }
    else { chunks[0] = first.slice(over); total -= over; }
  }
  session.outputLength = total;
}

// lastOutput 走块数组按需拼接(见 appendCollectedOutput);赋字符串即重置缓冲。
export function initOutputBuffer(session) {
  session.outputChunks = [];
  session.outputLength = 0;
  Object.defineProperty(session, 'lastOutput', {
    configurable: true,
    enumerable: true,
    get() { return session.outputChunks.join(''); },
    set(value) {
      const text = value ? String(value) : '';
      session.outputChunks = text ? [text] : [];
      session.outputLength = text.length;
    },
  });
}
