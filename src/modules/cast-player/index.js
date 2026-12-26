// Asciicast 会话录像回放器装配入口：UI 事件绑定、弹窗生命周期与对外导出汇总。
import { formatTime, shouldToggleOnSpace } from './timeline.js';
import {
  P,
  el,
  pause,
  play,
  recompress,
  renderTo,
  seekTo,
  stop,
  toggle,
} from './playback.js';
import {
  openCastItemMenu,
  pickLocal,
  refreshList,
  selectPath,
} from './library.js';

export {
  IDLE_LIMIT,
  WRITE_CHUNK_LIMIT,
  SPACE_EXEMPT_SELECTOR,
  compressTimeline,
  eventsUpTo,
  compileOps,
  advanceTime,
  formatTime,
  formatSize,
  parseResize,
  castFileName,
  shouldToggleOnSpace,
  castRenameOutcome,
  castDeleteClearsStage,
  filterCastItems,
} from './timeline.js';
export { __castPlayerTestHooks } from './playback.js';
export { openCastItemMenu };

let bound = false;
let themeBound = false;

function applyTheme() {
  if (P.term && P.termTheme) {
    try {
      P.term.options.theme = P.termTheme();
    } catch (_) { /* 主题读取失败不阻塞回放 */ }
  }
}

/// 设置页改配色时，已经打开着的回放器要跟着换色（theme.js 的 applyTermTheme 会广播）。
/// 事件里带的 21 键就是最终调色板，直接交给 xterm，不再二次解析。
function bindThemeSync() {
  if (themeBound) return;
  themeBound = true;
  window.addEventListener('nebula:term-theme', (event) => {
    const colors = event && event.detail && event.detail.colors;
    if (!P.term || !colors) return;
    try { P.term.options.theme = colors; } catch (_) { /* 单次换色失败不打断回放 */ }
  });
}

export async function openCastPlayer(opts = {}) {
  const [core, xterm, fitmod, theme] = await Promise.all([
    import('../core.js'),
    import('@xterm/xterm'),
    import('@xterm/addon-fit'),
    import('../theme.js'),
  ]);
  P.core = core;
  P.api = core.api;
  P.Terminal = xterm.Terminal;
  P.FitAddon = fitmod.FitAddon;
  P.termTheme = theme.termTheme;

  const modal = el('modal-cast-player');
  if (!modal) return;
  if (!bound) {
    bindPlayerUi();
    bound = true;
  }
  applyTheme();
  bindThemeSync();
  await refreshList();
  core.openModal('#modal-cast-player');
  core.setModalDismissHandler('#modal-cast-player', () => stop());
  // 刚录完的录像：列表刷新后直接选中并加载（opts.autoSelectPath 来自停止录像的 toast）
  if (opts && opts.autoSelectPath) await selectPath(opts.autoSelectPath);
  // 打开时把焦点从进度滑杆移到弹窗容器（tabindex=-1，不画焦点环），避免默认聚焦滑杆
  // 触发全局 2px 焦点描边；键盘 Tab 仍会进入列表/控制条。
  el('modal-cast-player').focus();
}

function bindPlayerUi() {
  el('btn-cast-close')?.addEventListener('click', () => P.core.closeModal('#modal-cast-player'));
  el('btn-cast-open')?.addEventListener('click', () => pickLocal());
  el('btn-cast-play')?.addEventListener('click', () => toggle());
  el('cast-speed')?.addEventListener('change', (e) => { P.speed = Number(e.target.value) || 1; });
  el('cast-idle')?.addEventListener('change', (e) => {
    P.idle = !!e.target.checked;
    const wasPlaying = P.playing;
    if (wasPlaying) pause();
    // idle 开关改变的是展示时间轴，按原始时间比例重算后回到相近位置
    const ratio = P.duration > 0 ? P.cur / P.duration : 0;
    recompress();
    renderTo(ratio * P.duration);
    if (wasPlaying) play();
  });
  const seek = el('cast-seek');
  if (seek) {
    // input 拖动期间按帧节流重放，change 时取消挂起帧并立即落定
    seek.addEventListener('input', (e) => {
      if (!P.loaded || !P.duration) return;
      const ratio = Math.max(0, Math.min(1, (Number(e.target.value) || 0) / 1000));
      const t = ratio * P.duration;
      if (!P.dragging) {
        // 拖动开始时暂停播放，松手（change）后再按原状态恢复
        P.resumeAfterDrag = P.playing;
        if (P.playing) pause();
        P.dragging = true;
      }
      seek.style.setProperty('--cast-fill', `${ratio * 100}%`);
      const cur = el('cast-cur');
      if (cur) cur.textContent = formatTime(t);
      if (P.seekRaf) return;
      P.seekRaf = requestAnimationFrame(() => {
        P.seekRaf = 0;
        if (!P.loaded) return;
        const r = Math.max(0, Math.min(1, (Number(seek.value) || 0) / 1000));
        seekTo(r * P.duration);
      });
    });
    seek.addEventListener('change', (e) => {
      if (!P.loaded || !P.duration) return;
      if (P.seekRaf) {
        cancelAnimationFrame(P.seekRaf);
        P.seekRaf = 0;
      }
      const resume = P.resumeAfterDrag;
      P.dragging = false;
      P.resumeAfterDrag = false;
      const ratio = Math.max(0, Math.min(1, (Number(e.target.value) || 0) / 1000));
      seekTo(ratio * P.duration);
      if (resume && !P.playing) play();
    });
  }
  const modal = el('modal-cast-player');
  if (modal) {
    modal.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        P.core.closeModal('#modal-cast-player');
        return;
      }
      if (shouldToggleOnSpace(e.code, e.target)) {
        e.preventDefault();
        toggle();
      }
    });
  }
}
