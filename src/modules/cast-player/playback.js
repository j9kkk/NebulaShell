// Asciicast 会话录像回放内核：xterm 创建、主题同步、串行重放队列、播放循环与资源清理。
import { clampTermFontSize, termFontStack } from '../theme.js';
import {
  IDLE_LIMIT,
  advanceTime,
  compileOps,
  compressTimeline,
  eventsUpTo,
  formatTime,
} from './timeline.js';

export const P = {
  term: null, fit: null,
  items: [], duration: 0, cur: 0, idx: 0,
  playing: false, speed: 1, idle: true, raf: 0, lastTs: 0,
  loaded: false, header: null, fileName: '',
  // 当前载入的录像绝对路径：重命名/删除后据此判断「是不是正在看这段」
  currentPath: '',
  // 运行期注入
  Terminal: null, FitAddon: null, api: null, core: null, termTheme: null,
  // 回放终端的尺寸监听与重放调度
  ro: null, fitRaf: 0,
  // 递增代次号：新的 seek 会让旧的重放作业在下一块前中止
  seekGen: 0,
  // 是否有一个重放作业正占用 term 写队列（串行化 reset/write）
  busy: false, pendingRender: null,
  // 进度条拖动节流
  seekRaf: 0, dragging: false, resumeAfterDrag: false,
};

export function el(id) {
  return document.getElementById(id);
}

export function ensureTerm() {
  if (P.term) return;
  const ts = (P.core && P.core.state && P.core.state.settings && P.core.state.settings.terminal) || {};
  P.term = new P.Terminal({
    disableStdin: true,
    cursorBlink: false,
    // 与主终端同一份字体配置：回放画面和真实终端长得一样才有参考价值
    fontSize: clampTermFontSize(ts.fontSize),
    fontFamily: termFontStack(ts.fontFamily),
    scrollback: 5000,
    theme: P.termTheme ? P.termTheme() : undefined,
  });
  P.fit = new P.FitAddon();
  P.term.loadAddon(P.fit);
  const host = el('cast-term');
  P.term.open(host);
  try { P.fit.fit(); } catch (_) { /* 尺寸为 0 时忽略 */ }
  // 窗口/弹窗尺寸变化时重算行列：addon-fit 只量父容器，不会自动跟随缩放
  if (typeof ResizeObserver !== 'undefined' && host) {
    if (!P.ro) {
      P.ro = new ResizeObserver(() => scheduleFit());
    }
    P.ro.observe(host);
  }
}

/// 合并同一帧内多次尺寸变化，下一帧统一 fit（避免 ResizeObserver 回调里同步 resize 触发环路）。
export function scheduleFit() {
  if (P.fitRaf) return;
  P.fitRaf = requestAnimationFrame(() => {
    P.fitRaf = 0;
    if (!P.fit) return;
    try { P.fit.fit(); } catch (_) { /* 尺寸为 0 时忽略 */ }
  });
}

/// 应用单个编译后的终端操作（供播放增量喂入使用）。
function applyOp(op) {
  if (!P.term) return;
  if (op.type === 'write') {
    if (op.data) P.term.write(op.data);
  } else if (op.type === 'resize') {
    try { P.term.resize(op.cols, op.rows); } catch (_) { return; }
    // 录制的原始列数可能大于回放窗口：立即按容器宽度重新 fit，避免终端横向越界被截断。
    try { P.fit && P.fit.fit(); } catch (_) { /* 容器尺寸为 0 时忽略 */ }
  }
}

function applyOps(ops) {
  for (const op of ops) applyOp(op);
}

/**
 * 重放目标时间点：先同步更新进度与下标，真正的终端 reset + 分块写入
 * 交给串行作业队列执行。新调用递增 seekGen，旧作业在下一块前看到代次不匹配
 * 就自行中止，避免过时重放与新重放交错。
 */
export function renderTo(t) {
  if (!P.term) return;
  P.seekGen += 1;
  const target = Math.max(0, Math.min(P.duration, Number(t) || 0));
  P.cur = target;
  P.idx = eventsUpTo(P.items, target);
  P.pendingRender = { gen: P.seekGen, t: target };
  updateProgress();
  pumpRender();
}

/// 串行化重放作业：一次只允许一个作业占用 term 的写队列。
export function pumpRender() {
  if (P.busy || !P.pendingRender || !P.term) return;
  const job = P.pendingRender;
  P.pendingRender = null;
  P.busy = true;
  const term = P.term;
  // term.write 的写队列是 FIFO：先排一个空写回调作为栅栏，让播放/旧重放
  // 已入队的数据先落完，再 reset，避免旧数据落到新画面之后。
  term.write('', () => {
    if (P.seekGen !== job.gen) {
      P.busy = false;
      pumpRender();
      return;
    }
    term.reset();
    const n = eventsUpTo(P.items, job.t);
    P.idx = n;
    const ops = compileOps(P.items, 0, n);
    let i = 0;
    const step = () => {
      if (P.seekGen !== job.gen) {
        P.busy = false;
        pumpRender();
        return;
      }
      while (i < ops.length) {
        const op = ops[i];
        i += 1;
        if (op.type === 'resize') {
          applyOp(op);
          continue;
        }
        // 逐块写入并等回调：作业被新 seek 取代时最多只有一块还在解析中
        term.write(op.data, step);
        return;
      }
      P.busy = false;
      pumpRender();
    };
    step();
  });
}

export function feedUntil(limit) {
  if (!P.term || P.busy) return;
  const end = eventsUpTo(P.items, limit);
  if (end <= P.idx) return;
  const ops = compileOps(P.items, P.idx, end);
  P.idx = end;
  applyOps(ops);
}

export function tick(ts) {
  if (!P.playing) return;
  if (P.busy) {
    // 重放作业占用写队列时只等不推进：否则 cur 先触达 duration 触发 pause，
    // 作业落完后尾段事件再也无人 feedUntil，整段丢失。
    P.lastTs = ts;
    P.raf = requestAnimationFrame(tick);
    return;
  }
  if (!P.lastTs) P.lastTs = ts;
  const dt = ts - P.lastTs;
  P.lastTs = ts;
  P.cur = advanceTime(P.cur, dt, P.speed, P.duration);
  feedUntil(P.cur);
  updateProgress();
  if (P.cur >= P.duration - 1e-6) {
    P.cur = P.duration;
    updateProgress();
    pause();
    return;
  }
  P.raf = requestAnimationFrame(tick);
}

export function play() {
  if (!P.loaded || P.playing) return;
  if (P.cur >= P.duration - 1e-6) renderTo(0);
  P.playing = true;
  P.idx = eventsUpTo(P.items, P.cur);
  P.lastTs = 0;
  updatePlayBtn();
  P.raf = requestAnimationFrame(tick);
}

export function pause() {
  P.playing = false;
  if (P.raf) cancelAnimationFrame(P.raf);
  P.raf = 0;
  updatePlayBtn();
}

export function stop() {
  pause();
  // 取消在途/排队重放：关窗后旧分块不得继续写 term 或覆盖 P.idx
  P.seekGen += 1;
  P.pendingRender = null;
  P.cur = 0;
  P.dragging = false;
  P.resumeAfterDrag = false;
  if (P.seekRaf) {
    cancelAnimationFrame(P.seekRaf);
    P.seekRaf = 0;
  }
  if (P.fitRaf) {
    cancelAnimationFrame(P.fitRaf);
    P.fitRaf = 0;
  }
}

export function toggle() {
  if (P.playing) pause();
  else play();
}

export function seekTo(t) {
  if (!P.loaded) return;
  const wasPlaying = P.playing;
  if (wasPlaying) pause();
  renderTo(t);
  if (wasPlaying) play();
}

export function updatePlayBtn() {
  const btn = el('btn-cast-play');
  if (!btn) return;
  const icon = btn.querySelector('.mi');
  if (icon) icon.setAttribute('data-icon', P.playing ? 'pause' : 'play');
  btn.setAttribute('aria-label', P.playing ? '暂停' : '播放');
}

export function updateProgress() {
  const seek = el('cast-seek');
  const cur = el('cast-cur');
  const total = el('cast-total');
  // 拖动进度条期间滑块/当前时间由用户输入驱动，避免渲染回填把滑块拽回去
  if (seek && !P.dragging) {
    const max = 1000;
    const v = P.duration > 0 ? Math.round((P.cur / P.duration) * max) : 0;
    seek.value = String(Math.max(0, Math.min(max, v)));
    seek.style.setProperty('--cast-fill', `${(Math.max(0, Math.min(max, v)) / max) * 100}%`);
  }
  if (cur && !P.dragging) cur.textContent = formatTime(P.cur);
  if (total) total.textContent = formatTime(P.duration);
}

export function recompress() {
  const { items, duration } = compressTimeline(P.events || [], P.idle ? IDLE_LIMIT : 0);
  P.items = items;
  P.duration = duration;
  const seek = el('cast-seek');
  if (seek) seek.max = '1000';
  updateProgress();
}

export function loadRecording(data, displayName) {
  // 切录像先收掉上一段遗留的拖动态与挂起节流帧，避免旧回调对新录像错位 seek
  P.dragging = false;
  P.resumeAfterDrag = false;
  if (P.seekRaf) {
    cancelAnimationFrame(P.seekRaf);
    P.seekRaf = 0;
  }
  const header = (data && data.header) || {};
  const rawEvents = (data && data.events) || [];
  P.header = header;
  P.events = rawEvents.map((e) => ({ t: Number(e && e[0]) || 0, code: e && e[1], data: e && e[2] }));
  P.fileName = displayName || '';
  P.loaded = true;
  recompress();
  ensureTerm();
  if (header.width && header.height && P.term) {
    try { P.term.resize(Number(header.width) || 80, Number(header.height) || 24); } catch (_) { /* ignore */ }
    try { P.fit && P.fit.fit(); } catch (_) { /* ignore */ }
  }
  renderTo(0);
  const stage = el('cast-stage-empty');
  if (stage) stage.classList.add('hidden');
  const tag = el('cast-player-file');
  if (tag) tag.textContent = P.fileName;
  pause();
}

/// 回到「空舞台」：停止播放、清空回放终端、隐藏文件标签并露出提示文案。
export function clearStage() {
  pause();
  P.dragging = false;
  P.resumeAfterDrag = false;
  if (P.seekRaf) {
    cancelAnimationFrame(P.seekRaf);
    P.seekRaf = 0;
  }
  P.loaded = false;
  P.events = [];
  P.items = [];
  P.duration = 0;
  P.cur = 0;
  P.idx = 0;
  P.header = null;
  P.fileName = '';
  P.currentPath = '';
  // 走同一条串行重放队列清屏：避免和仍在排队的旧写入/reset 抢 xterm 写队列
  renderTo(0);
  const tag = el('cast-player-file');
  if (tag) tag.textContent = '';
  const stage = el('cast-stage-empty');
  if (stage) stage.classList.remove('hidden');
  el('cast-list')?.querySelectorAll('.cast-item.selected').forEach((n) => n.classList.remove('selected'));
  updateProgress();
}

/// 仅供 node 单测驱动内部重放状态机（配合假 term / rAF / document），生产代码不要调用。
export const __castPlayerTestHooks = {
  P,
  renderTo,
  pumpRender,
  tick,
  play,
  pause,
  seekTo,
  stop,
  loadRecording,
  feedUntil,
};
