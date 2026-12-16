// 终端输出流:ssh:data 微批合帧 + 采集素材环形缓冲。
// 单独成文件是为了让 session.js 只关心会话生命周期;这里只依赖调用表 hub,
// 不反向 import session.js(避免成环)。
import { hub } from './hub.js';
import { createSequenceFilter } from '../../shared/term-text.js';

// ---- ssh:data 微批合帧与采集素材环形缓冲 -------------------------------
// 高频 ssh:data(如 cat 大文件、tail -f)若每个包直接 term.write,会让 xterm
// 逐包解析+滚动+光标重排;这里按会话把同一微任务窗口内的多个包合并成一次写入,
// 顺序严格 FIFO(拼接即到达顺序),窗口结束立即冲刷;会话关闭时丢弃、断开时冲刷。
const OUTPUT_TAIL_LIMIT = 6000;
const sshDataBatcher = new WeakMap();

export function enqueueSshData(session, data) {
  if (!session || !data) return;
  let batch = sshDataBatcher.get(session);
  if (!batch) { batch = { chunks: [], scheduled: false }; sshDataBatcher.set(session, batch); }
  batch.chunks.push(data);
  if (!batch.scheduled) {
    batch.scheduled = true;
    queueMicrotask(() => flushSshData(session));
  }
}

export function flushSshData(session, { discard = false } = {}) {
  const batch = session ? sshDataBatcher.get(session) : null;
  if (!batch) return;
  sshDataBatcher.delete(session);
  const chunks = batch.chunks;
  batch.chunks = [];
  if (discard || chunks.length === 0) return;
  const payload = chunks.length === 1 ? chunks[0] : chunks.join('');
  session.term.write(payload);
  if (session.pendingFirstPaint) {
    session.pendingFirstPaint = false;
    hub.firstPaint(session);
  }
  if (session.collectOutput) appendCollectedOutput(session, payload);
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
