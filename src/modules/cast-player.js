// Asciicast v2 (.cast) 会话录像时间轴回放器。
//
// 纯函数(compressTimeline / eventsUpTo / advanceTime / formatTime / parseResize)
// 不依赖 DOM 与 xterm，供单测直接 import；浏览器部分只在 openCastPlayer() 里
// 按需动态加载 xterm 与 core，避免 node 单测环境被浏览器依赖拖垮。
//
// 回放策略：把原始事件(绝对秒)按 idleTimeLimit 裁剪成展示时间轴，渲染/拖动跳转
// 时 term.reset() 后按目标时间点重放前面的 o 事件、应用 r 事件调整尺寸；播放时
// 用 requestAnimationFrame 按倍速推进，只增量喂入新跨越的事件。

/** 把原始事件裁剪成"展示时间轴"。idleTimeLimit>0 时把相邻事件间隔夹到该秒数。 */
export function compressTimeline(events, idleTimeLimit = 2) {
  const items = [];
  let display = 0;
  let lastRaw = 0;
  let started = false;
  for (const ev of events || []) {
    const raw = Number(ev && ev.t) || 0;
    let delta = started ? Math.max(0, raw - lastRaw) : 0;
    if (idleTimeLimit > 0 && started) delta = Math.min(delta, idleTimeLimit);
    display += delta;
    lastRaw = raw;
    started = true;
    items.push({ at: display, rawAt: raw, code: ev.code, data: ev.data });
  }
  return { items, duration: display };
}

/** 已展示到第几个事件：返回 at <= t 的事件数量(用于 seek 后重放前 N 条)。 */
export function eventsUpTo(timeline, t) {
  const items = Array.isArray(timeline) ? timeline : (timeline && timeline.items) || [];
  let n = 0;
  for (const it of items) {
    if (it.at <= t + 1e-9) n += 1;
    else break;
  }
  return n;
}

/** 倍速推进：cur 前进 dtMs 毫秒 * speed，夹在 [0, duration]。 */
export function advanceTime(cur, dtMs, speed, duration) {
  const next = cur + (dtMs / 1000) * speed;
  return Math.max(0, Math.min(duration, next));
}

/** 秒 -> m:ss（超过 1 小时为 h:mm:ss）。 */
export function formatTime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const mm = h > 0 ? String(m).padStart(2, '0') : String(m);
  return h > 0 ? `${h}:${mm}:${String(ss).padStart(2, '0')}` : `${mm}:${String(ss).padStart(2, '0')}`;
}

/** 解析 `"120x40"` 尺寸事件。 */
export function parseResize(str) {
  const m = /^(\d+)x(\d+)$/.exec(String(str || ''));
  return m ? { cols: Number(m[1]), rows: Number(m[2]) } : null;
}

/**
 * 弹窗级空格快捷键的豁免选择器:命中这些可交互元素(输入框/下拉/按钮,以及录像列表项
 * `.cast-item` / `[role="option"]`)时,空格由该元素自己处理,不回退成播放/暂停切换。
 * 否则在左侧列表按空格打开录像时,keydown 冒泡到弹窗会立刻触发 toggle() 抢跑。
 * 抽成常量 + 纯函数,便于单测断言豁免集合与判定逻辑。
 */
export const SPACE_EXEMPT_SELECTOR =
  'input, select, textarea, button, .btn, .cast-item, [role="option"]';

/** 判断一次 keydown 是否应由弹窗接管为播放/暂停。target.closest 由真实 DOM 提供。 */
export function shouldToggleOnSpace(code, target) {
  if (code !== 'Space') return false;
  if (target && typeof target.closest === 'function' && target.closest(SPACE_EXEMPT_SELECTOR)) {
    return false;
  }
  return true;
}

const IDLE_LIMIT = 2;

const P = {
  term: null,
  fit: null,
  items: [],
  duration: 0,
  cur: 0,
  idx: 0,
  playing: false,
  speed: 1,
  idle: true,
  raf: 0,
  lastTs: 0,
  loaded: false,
  header: null,
  fileName: '',
  // 运行期注入
  Terminal: null,
  FitAddon: null,
  api: null,
  core: null,
  termTheme: null,
};

import { icon as iconByName } from '../shared/icons.js';

let bound = false;

// 录像控制器:由 entry.js 注入(它同时 import terminal.js 与 cast-player.js),
// 避免 cast-player ↔ terminal 相互 import 成环。
//   target()            -> { sessionId, connected, recording, logging } | null
//   toggle(sessionId)   -> { file, name, format, started?|stopped? } | null
let recordBridge = null;

export function setCastRecordBridge(bridge) {
  recordBridge = bridge;
}

function el(id) {
  return document.getElementById(id);
}

export async function openCastPlayer(opts = {}) {
  const [core, xterm, fitmod, theme] = await Promise.all([
    import('./core.js'),
    import('@xterm/xterm'),
    import('@xterm/addon-fit'),
    import('./theme.js'),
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
  await refreshList();
  updateRecordBtn();
  core.openModal('#modal-cast-player');
  core.setModalDismissHandler('#modal-cast-player', () => stop());
  // 刚录完的录像:列表刷新后直接选中并加载(opts.autoSelectPath 来自停止录像的 toast)
  if (opts && opts.autoSelectPath) await selectPath(opts.autoSelectPath);
  // 打开时把焦点从进度滑杆移到弹窗容器(tabindex=-1,不画焦点环),避免默认聚焦滑杆
  // 触发全局 2px 焦点描边;键盘 Tab 仍会进入列表/控制条。
  el('modal-cast-player').focus();
}

/// 在已渲染的列表里选中并加载指定路径(停止录像后自动衔接回放)。
async function selectPath(path) {
  const list = el('cast-list');
  if (!list || !path) return false;
  const li = Array.from(list.querySelectorAll('.cast-item')).find((n) => n.dataset.path === path);
  if (!li) return false;
  list.querySelectorAll('.cast-item.selected').forEach((n) => n.classList.remove('selected'));
  li.classList.add('selected');
  const nameEl = li.querySelector('.cast-item-name');
  await loadPath(path, nameEl ? nameEl.textContent : undefined);
  return true;
}

function applyTheme() {
  if (P.term && P.termTheme) {
    try {
      P.term.options.theme = P.termTheme();
    } catch (_) { /* 主题读取失败不阻塞回放 */ }
  }
}

function ensureTerm() {
  if (P.term) return;
  P.term = new P.Terminal({
    disableStdin: true,
    cursorBlink: false,
    fontSize: 13,
    fontFamily: '"SF Mono", Menlo, Consolas, "Liberation Mono", monospace',
    scrollback: 5000,
    theme: P.termTheme ? P.termTheme() : undefined,
  });
  P.fit = new P.FitAddon();
  P.term.loadAddon(P.fit);
  const host = el('cast-term');
  P.term.open(host);
  try { P.fit.fit(); } catch (_) { /* 尺寸为 0 时忽略 */ }
}

function feed(it) {
  if (!P.term) return;
  if (it.code === 'o') {
    P.term.write(it.data);
  } else if (it.code === 'r') {
    const d = parseResize(it.data);
    if (d) {
      P.term.resize(d.cols, d.rows);
      // 录制的原始列数可能大于回放窗口:立即按容器宽度重新 fit,避免终端横向越界被截断。
      try { P.fit && P.fit.fit(); } catch (_) { /* 容器尺寸为 0 时忽略 */ }
    }
  }
}

function renderTo(t) {
  if (!P.term) return;
  P.term.reset();
  const n = eventsUpTo(P.items, t);
  for (let i = 0; i < n; i += 1) feed(P.items[i]);
  P.cur = Math.max(0, Math.min(P.duration, t));
  P.idx = n;
  updateProgress();
}

function feedUntil(limit) {
  while (P.idx < P.items.length && P.items[P.idx].at <= limit + 1e-9) {
    feed(P.items[P.idx]);
    P.idx += 1;
  }
}

function tick(ts) {
  if (!P.playing) return;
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

function play() {
  if (!P.loaded || P.playing) return;
  if (P.cur >= P.duration - 1e-6) renderTo(0);
  P.playing = true;
  P.idx = eventsUpTo(P.items, P.cur);
  P.lastTs = 0;
  updatePlayBtn();
  P.raf = requestAnimationFrame(tick);
}

function pause() {
  P.playing = false;
  if (P.raf) cancelAnimationFrame(P.raf);
  P.raf = 0;
  updatePlayBtn();
}

function stop() {
  pause();
  P.cur = 0;
}

function toggle() {
  if (P.playing) pause();
  else play();
}

function seekTo(t) {
  if (!P.loaded) return;
  const wasPlaying = P.playing;
  if (wasPlaying) pause();
  renderTo(t);
  if (wasPlaying) play();
}

function updatePlayBtn() {
  const btn = el('btn-cast-play');
  if (!btn) return;
  const icon = btn.querySelector('.mi');
  if (icon) icon.setAttribute('data-icon', P.playing ? 'pause' : 'play');
  btn.setAttribute('aria-label', P.playing ? '暂停' : '播放');
}

function updateProgress() {
  const seek = el('cast-seek');
  const cur = el('cast-cur');
  const total = el('cast-total');
  if (seek) {
    const max = 1000;
    const v = P.duration > 0 ? Math.round((P.cur / P.duration) * max) : 0;
    seek.value = String(Math.max(0, Math.min(max, v)));
    seek.style.setProperty('--cast-fill', `${(Math.max(0, Math.min(max, v)) / max) * 100}%`);
  }
  if (cur) cur.textContent = formatTime(P.cur);
  if (total) total.textContent = formatTime(P.duration);
}

function recompress() {
  const { items, duration } = compressTimeline(P.events || [], P.idle ? IDLE_LIMIT : 0);
  P.items = items;
  P.duration = duration;
  const seek = el('cast-seek');
  if (seek) seek.max = '1000';
  updateProgress();
}

function loadRecording(data, displayName) {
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

async function loadPath(path, displayName) {
  try {
    const data = await P.api('sessionLog:readCast', { path });
    if (!data) return;
    loadRecording(data, displayName || path.split(/[\\/]/).pop());
  } catch (e) {
    P.core.toast(`无法读取录像：${e && e.message ? e.message : e}`, 'error');
  }
}

async function refreshList() {
  const list = el('cast-list');
  const empty = el('cast-list-empty');
  if (!list) return;
  let items = [];
  try {
    const res = await P.api('sessionLog:list');
    items = (res && res.items) || [];
  } catch (_) {
    items = [];
  }
  list.textContent = '';
  if (!items.length) {
    if (empty) empty.classList.remove('hidden');
    return;
  }
  if (empty) empty.classList.add('hidden');
  for (const item of items) {
    const li = document.createElement('li');
    li.className = 'cast-item';
    li.dataset.path = item.path;
    li.setAttribute('role', 'option');
    li.tabIndex = 0;
    const name = document.createElement('span');
    name.className = 'cast-item-name';
    name.textContent = item.name || '';
    name.title = item.path || '';
    const meta = document.createElement('span');
    meta.className = 'cast-item-meta muted';
    const secs = Number(item.durationSec) || 0;
    meta.textContent = `${formatTime(secs)} · ${formatSize(item.size)}`;
    li.append(name, meta);
    const open = () => {
      list.querySelectorAll('.cast-item.selected').forEach((n) => n.classList.remove('selected'));
      li.classList.add('selected');
      loadPath(item.path, item.name);
    };
    li.addEventListener('click', open);
    li.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        // 阻断冒泡:否则空格打开录像后事件继续冒到 #modal-cast-player,
        // 触发弹窗级 Space → toggle() 立刻把刚加载的录像又切了播放态(抢跑)。
        e.stopPropagation();
        open();
      }
    });
    list.append(li);
  }
}

function formatSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

async function pickLocal() {
  try {
    const path = await P.api('dialog:pickCast');
    if (!path) return;
    await loadPath(path);
  } catch (e) {
    P.core.toast(`打开文件失败：${e && e.message ? e.message : e}`, 'error');
  }
}

/// 左侧录制栏按钮的显示态:无活动 SSH 会话 / 已在记录文本日志 → 置灰并说明原因。
function updateRecordBtn() {
  const btn = el('btn-cast-record');
  if (!btn) return;
  const label = el('btn-cast-record-text');
  const mi = btn.querySelector('.mi');
  const t = recordBridge ? recordBridge.target() : null;
  const recording = !!(t && t.recording);
  btn.disabled = !(t && (recording || (t.connected && !t.logging)));
  btn.classList.toggle('recording', recording);
  btn.title = !t ? '需先连接 SSH 会话'
    : recording ? '停止当前会话录像,停止后自动载入刚录好的文件'
    : t.logging ? '当前会话已在记录文本日志,请先在「会话日志」中停止'
    : t.connected ? '把当前 SSH 会话录制成可回放的 .cast 录像'
    : '需先连接 SSH 会话';
  if (label) label.textContent = recording ? '停止录制' : '录制当前会话';
  // 用 icon() 重渲染 SVG:hydrateIcons 已在 boot 时移除 data-icon,直接改 data-icon 不会重绘
  if (mi) mi.innerHTML = iconByName(recording ? 'stop' : 'circleDot');
}

/// 录制栏按钮:未录像→开始(关弹窗回终端,状态栏变「录像中」);
/// 录像中→停止并刷新列表、选中并加载刚录完的 .cast(录制→回放闭环)。
async function onRecordClick() {
  if (!recordBridge) return;
  const t = recordBridge.target();
  if (!t) return;
  if (t.recording) {
    const r = await recordBridge.toggle(t.sessionId);
    updateRecordBtn();
    if (r && r.file) {
      await refreshList();
      await selectPath(r.file);
    }
    return;
  }
  if (!t.connected || t.logging) return;
  const r = await recordBridge.toggle(t.sessionId);
  updateRecordBtn();
  if (r && r.started) P.core.closeModal('#modal-cast-player');
}

function bindPlayerUi() {
  el('btn-cast-close')?.addEventListener('click', () => P.core.closeModal('#modal-cast-player'));
  el('btn-cast-open')?.addEventListener('click', () => pickLocal());
  el('btn-cast-record')?.addEventListener('click', () => onRecordClick());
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
    seek.addEventListener('input', (e) => {
      if (!P.loaded) return;
      const t = (Number(e.target.value) / 1000) * P.duration;
      seekTo(t);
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
  // 录制状态可能从菜单/状态栏徽标改变:同步左侧按钮的文案与可用性
  if (typeof window !== 'undefined' && window.nebula && typeof window.nebula.on === 'function') {
    window.nebula.on('log:state', () => updateRecordBtn());
  }
}
