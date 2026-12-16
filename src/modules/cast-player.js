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

/** 已展示到第几个事件：返回 at <= t 的事件数量(用于 seek 后重放前 N 条)。
 *  `at` 在 compressTimeline 中单调不减，用二分查找定位上界，
 *  长录像拖动进度条时 O(log n) 而不是每条扫一遍。 */
export function eventsUpTo(timeline, t) {
  const items = Array.isArray(timeline) ? timeline : (timeline && timeline.items) || [];
  const limit = (Number(t) || 0) + 1e-9;
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (items[mid].at <= limit) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** 单次 term.write 的字符上限(按 UTF-16 码元计,ASCII 输出即 64 KiB)。
 *  超长输出拆块写入，避免一次 write 长时间阻塞主线程渲染。 */
export const WRITE_CHUNK_LIMIT = 64 * 1024;

/**
 * 把 items[start..end) 编译成有序的终端操作序列:
 * - 连续的 `o` 事件合并成尽量少的 write(单条上限 chunkLimit)；
 * - `r` 事件在正确的位置断开合批，单独作为 resize 操作保留(顺序不能乱)；
 * - 非法 resize 忽略，空输出不产出操作。
 * 纯函数，供 seek 重放与播放增量喂入共用，便于单测。
 */
export function compileOps(items, start = 0, end, chunkLimit = WRITE_CHUNK_LIMIT) {
  const list = Array.isArray(items) ? items : [];
  const from = Math.max(0, Math.min(list.length, start | 0));
  const to = Math.max(from, Math.min(list.length, end == null ? list.length : end | 0));
  const cap = Math.max(1, chunkLimit | 0);
  const ops = [];
  let buf = '';
  const drain = (final) => {
    if (!buf) return;
    if (!final) {
      let i = 0;
      while (buf.length - i >= cap) {
        ops.push({ type: 'write', data: buf.slice(i, i + cap) });
        i += cap;
      }
      buf = i ? buf.slice(i) : buf;
      return;
    }
    ops.push({ type: 'write', data: buf });
    buf = '';
  };
  for (let i = from; i < to; i += 1) {
    const it = list[i];
    if (!it) continue;
    if (it.code === 'o') {
      if (typeof it.data === 'string' && it.data) {
        buf += it.data;
        drain(false);
      }
    } else if (it.code === 'r') {
      drain(true);
      const d = parseResize(it.data);
      if (d) ops.push({ type: 'resize', cols: d.cols, rows: d.rows });
    }
  }
  drain(true);
  return ops;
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
 * 用户输入 -> 规范录像文件名(与后端 sessionLog:renameCast 的清洗规则同构,
 * 前端的即时校验与后端最终裁决用同一套口径):
 * 去掉目录成分与首尾空白、把路径分隔/控制符/Windows 非法字符折成 `-`、
 * 自动补 `.cast` 后缀;清洗后为空返回 ''(由表单拦下,不发请求)。
 */
export function castFileName(raw) {
  const base = String(raw || '').trim().replace(/^.*[\\/]/, '');
  const cleaned = base.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '-').replace(/\s+/g, ' ').trim();
  // 被替换成 `-` 的非法字符不能在首尾留残渣(「回放 *」→「回放 -」看着像漏了字)
  const stem = cleaned.replace(/\.cast$/i, '').replace(/^[-\s]+|[-\s]+$/g, '');
  if (!stem || stem === '.' || stem === '..') return '';
  return `${stem}.cast`;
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
  // 当前载入的录像绝对路径:重命名/删除后据此判断「是不是正在看这段」
  currentPath: '',
  // 运行期注入
  Terminal: null,
  FitAddon: null,
  api: null,
  core: null,
  termTheme: null,
  // 回放终端的尺寸监听与重放调度
  ro: null,
  fitRaf: 0,
  // 递增代次号:新的 seek 会让旧的重放作业在下一块前中止
  seekGen: 0,
  // 是否有一个重放作业正占用 term 写队列(串行化 reset/write)
  busy: false,
  pendingRender: null,
  // 进度条拖动节流
  seekRaf: 0,
  dragging: false,
  resumeAfterDrag: false,
};

import { icon as iconByName } from '../shared/icons.js';
import { clampTermFontSize, termFontStack } from './theme.js';

let bound = false;
let themeBound = false;

function el(id) {
  return document.getElementById(id);
}

/// 重命名成功后的状态联动。纯函数,单测钉死两条容易踩空的边界:
/// - `selectedPath` 恒为改名后的新路径:列表重建后这里必须点亮新项,
///   否则空舞台改名会出现「刷新完一项都没选中」,或者被误选回旧路径;
/// - `currentPath` 只在「正在看的正是被改名的那份」时才迁到新路径,且迁移不重载;
///   正在看别的录像时当前路径原地不动,不能把另一段播放重新读一遍清掉进度。
export function castRenameOutcome(currentPath, from, to) {
  const watched = !!from && currentPath === from;
  return { watched, currentPath: watched ? to : currentPath, selectedPath: to };
}

/// 删除后的播放态:正在看的文件被删掉就必须回到空舞台。
export function castDeleteClearsStage(currentPath, path) {
  return !!path && currentPath === path;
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
  bindThemeSync();
  await refreshList();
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

/// 设置页改配色时,已经打开着的回放器要跟着换色(theme.js 的 applyTermTheme 会广播)。
/// 事件里带的 21 键就是最终调色板,直接交给 xterm,不再二次解析。
function bindThemeSync() {
  if (themeBound) return;
  themeBound = true;
  window.addEventListener('nebula:term-theme', (event) => {
    const colors = event && event.detail && event.detail.colors;
    if (!P.term || !colors) return;
    try { P.term.options.theme = colors; } catch (_) { /* 单次换色失败不打断回放 */ }
  });
}

function ensureTerm() {
  if (P.term) return;
  const ts = (P.core && P.core.state && P.core.state.settings && P.core.state.settings.terminal) || {};
  P.term = new P.Terminal({
    disableStdin: true,
    cursorBlink: false,
    // 与主终端同一份字体配置:回放画面和真实终端长得一样才有参考价值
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
  // 窗口/弹窗尺寸变化时重算行列:addon-fit 只量父容器,不会自动跟随缩放
  if (typeof ResizeObserver !== 'undefined' && host) {
    if (!P.ro) {
      P.ro = new ResizeObserver(() => scheduleFit());
    }
    P.ro.observe(host);
  }
}

/// 合并同一帧内多次尺寸变化,下一帧统一 fit(避免 ResizeObserver 回调里同步 resize 触发环路)。
function scheduleFit() {
  if (P.fitRaf) return;
  P.fitRaf = requestAnimationFrame(() => {
    P.fitRaf = 0;
    if (!P.fit) return;
    try { P.fit.fit(); } catch (_) { /* 尺寸为 0 时忽略 */ }
  });
}

/// 应用单个编译后的终端操作(供播放增量喂入使用)。
function applyOp(op) {
  if (!P.term) return;
  if (op.type === 'write') {
    if (op.data) P.term.write(op.data);
  } else if (op.type === 'resize') {
    try { P.term.resize(op.cols, op.rows); } catch (_) { return; }
    // 录制的原始列数可能大于回放窗口:立即按容器宽度重新 fit,避免终端横向越界被截断。
    try { P.fit && P.fit.fit(); } catch (_) { /* 容器尺寸为 0 时忽略 */ }
  }
}

function applyOps(ops) {
  for (const op of ops) applyOp(op);
}

/**
 * 重放目标时间点:先同步更新进度与下标，真正的终端 reset + 分块写入
 * 交给串行作业队列执行。新调用递增 seekGen，旧作业在下一块前看到代次不匹配
 * 就自行中止，避免过时重放与新重放交错。
 */
function renderTo(t) {
  if (!P.term) return;
  P.seekGen += 1;
  const target = Math.max(0, Math.min(P.duration, Number(t) || 0));
  P.cur = target;
  P.idx = eventsUpTo(P.items, target);
  P.pendingRender = { gen: P.seekGen, t: target };
  updateProgress();
  pumpRender();
}

/// 串行化重放作业:一次只允许一个作业占用 term 的写队列。
function pumpRender() {
  if (P.busy || !P.pendingRender || !P.term) return;
  const job = P.pendingRender;
  P.pendingRender = null;
  P.busy = true;
  const term = P.term;
  // term.write 的写队列是 FIFO:先排一个空写回调作为栅栏,让播放/旧重放
  // 已入队的数据先落完,再 reset,避免旧数据落到新画面之后。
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
        // 逐块写入并等回调:作业被新 seek 取代时最多只有一块还在解析中
        term.write(op.data, step);
        return;
      }
      P.busy = false;
      pumpRender();
    };
    step();
  });
}

function feedUntil(limit) {
  if (!P.term || P.busy) return;
  const end = eventsUpTo(P.items, limit);
  if (end <= P.idx) return;
  const ops = compileOps(P.items, P.idx, end);
  P.idx = end;
  applyOps(ops);
}

function tick(ts) {
  if (!P.playing) return;
  if (P.busy) {
    // 重放作业占用写队列时只等不推进:否则 cur 先触达 duration 触发 pause,
    // 作业落完后尾段事件再也无人 feedUntil,整段丢失。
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
  // 取消在途/排队重放:关窗后旧分块不得继续写 term 或覆盖 P.idx
  P.seekGen += 1;
  P.pendingRender = null;
  P.cur = 0;
  P.dragging = false;
  P.resumeAfterDrag = false;
  if (P.seekRaf) {
    cancelAnimationFrame(P.seekRaf);
    P.seekRaf = 0;
  }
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
  // 拖动进度条期间滑块/当前时间由用户输入驱动,避免渲染回填把滑块拽回去
  if (seek && !P.dragging) {
    const max = 1000;
    const v = P.duration > 0 ? Math.round((P.cur / P.duration) * max) : 0;
    seek.value = String(Math.max(0, Math.min(max, v)));
    seek.style.setProperty('--cast-fill', `${(Math.max(0, Math.min(max, v)) / max) * 100}%`);
  }
  if (cur && !P.dragging) cur.textContent = formatTime(P.cur);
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
  // 切录像先收掉上一段遗留的拖动态与挂起节流帧,避免旧回调对新录像错位 seek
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

async function loadPath(path, displayName) {
  try {
    const data = await P.api('sessionLog:readCast', { path });
    if (!data) return;
    P.currentPath = path;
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
  for (const item of items) list.append(castItemEl(item));
  // 列表整个重建会丢掉 .selected:按当前载入的路径复位一次,
  // 否则「正在播 A 时删/改别的录像」刷完列表 A 就丢了选中态。
  if (P.currentPath) markSelected(P.currentPath);
}

/// 单行录像项:静默态只有名字与时长/大小(0 个操作按钮),hover/focus-within
/// 才浮现轻量「⋯」;「⋯」与整行右键都走同一支 #ctx-menu 里的三项动作。
function castItemEl(item) {
  const li = document.createElement('li');
  li.className = 'cast-item';
  li.dataset.path = item.path;
  li.setAttribute('role', 'option');
  li.tabIndex = 0;
  const main = document.createElement('span');
  main.className = 'cast-item-main';
  const name = document.createElement('span');
  name.className = 'cast-item-name';
  name.textContent = item.name || '';
  name.title = item.path || '';
  const meta = document.createElement('span');
  meta.className = 'cast-item-meta muted';
  const secs = Number(item.durationSec) || 0;
  meta.textContent = `${formatTime(secs)} · ${formatSize(item.size)}`;
  main.append(name, meta);
  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'cast-item-more';
  more.title = '录像操作';
  more.setAttribute('aria-label', `录像操作：${item.name || ''}`);
  more.setAttribute('aria-haspopup', 'menu');
  more.innerHTML = iconByName('dots');
  li.append(main, more);
  const open = () => selectListItem(li, item.path, item.name);
  li.addEventListener('click', (e) => {
    if (e.target.closest?.('.cast-item-more')) return;
    open();
  });
  li.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    if (e.target !== li) return;
    e.preventDefault();
    // 阻断冒泡:否则空格打开录像后事件继续冒到 #modal-cast-player,
    // 触发弹窗级 Space → toggle() 立刻把刚加载的录像又切了播放态(抢跑)。
    e.stopPropagation();
    open();
  });
  more.addEventListener('click', (e) => {
    e.stopPropagation();
    const r = more.getBoundingClientRect();
    // 锚在按钮右下角外侧:菜单整个落在列表右边,不盖住被点的行(showCtxMenu 自己会按视口回推)
    openItemMenu(r.right + 2, r.bottom + 2, li, more);
  });
  return li;
}

function selectListItem(li, path, name) {
  markSelected(path);
  li.classList.add('selected');
  loadPath(path, name);
}

/// 按路径点亮列表项(重命名后旧节点已不在,只能按新路径重找)。
function markSelected(path) {
  el('cast-list')?.querySelectorAll('.cast-item').forEach((n) => {
    n.classList.toggle('selected', n.dataset.path === path);
  });
}

/// 右键菜单入口(entry.js 的全局 contextmenu 把 `.cast-item` 分支交给这里),
/// 与「⋯」按钮共用同一套动作定义,保证两条路径不会漂移。
export function openCastItemMenu(e, li) {
  if (!P.core || !li) return;
  openItemMenu(e.clientX, e.clientY, li);
}

function openItemMenu(x, y, li, trigger) {
  const path = li.dataset.path;
  const name = li.querySelector('.cast-item-name')?.textContent || '';
  const item = (label, icon, run, extra = {}) => ({ label, icon, run: () => { li.classList.add('selected'); run(); }, ...extra });
  P.core.showCtxMenu(x, y, [
    item('重命名', 'pencil', () => renameItem(path, name)),
    item('在文件夹中显示', 'folderOpen', () => revealCast(path)),
    item('删除', 'trash', () => deleteItem(path, name), { danger: true }),
  ], { label: '录像操作', trigger, returnFocus: trigger });
}

/// 在文件夹中显示:复用传输中心的 revealLocalPath(后端 local:open)。
async function revealCast(path) {
  try {
    const { revealLocalPath } = await import('./file-transfer.js');
    await revealLocalPath(path);
  } catch (e) {
    P.core.toast(`无法打开录像所在文件夹：${e && e.message ? e.message : e}`, 'error');
  }
}

/// 重命名:askPrompt 预填不含 .cast 的主名,前端先按同一规则清洗并即时校验,
/// 后端 sessionLog:renameCast 再裁决(目录穿越/同名覆盖)。成功后刷新列表、
/// 选中新路径;若正在看这段录像,标题栏文件名与内部当前路径同步更新。
async function renameItem(path, currentName) {
  const stem = String(currentName || path.split(/[\\/]/).pop() || '').replace(/\.cast$/i, '');
  const input = await P.core.askPrompt('重命名这段会话录像', {
    title: '重命名录像',
    okText: '重命名',
    value: stem,
    hint: '扩展名 .cast 会自动补齐;同名文件已存在时不会覆盖',
    validate: (v) => (castFileName(v) ? '' : '名字不能为空'),
  });
  if (input == null) return;
  const newName = castFileName(input);
  if (!newName || newName === currentName) return;
  try {
    const r = await P.api('sessionLog:renameCast', { path, newName });
    const nextPath = (r && r.path) || path;
    const finalName = (r && r.name) || newName;
    const outcome = castRenameOutcome(P.currentPath, path, nextPath);
    if (outcome.watched) {
      // 正在看这份:只把当前路径与标题栏文件名迁过去,不重载回放(否则进度被清)
      P.currentPath = outcome.currentPath;
      P.fileName = finalName;
      const tag = el('cast-player-file');
      if (tag) tag.textContent = finalName;
    }
    // 刷新列表(名字变了);刷新后统一点亮改名后的新项,别的录像的播放态一律不动
    await refreshList();
    markSelected(outcome.selectedPath);
    P.core.toast(`已重命名为 ${finalName}`, 'success');
  } catch (e) {
    P.core.toast(`重命名失败：${e && e.message ? e.message : e}`, 'error');
  }
}

/// 删除:二次确认(danger 默认落在取消键),成功后刷新列表;若正在播放这段,
/// 立即停止、清空终端并回到空舞台提示。
async function deleteItem(path, name) {
  const ok = await P.core.askConfirm(`删除录像「${name || path}」？文件会从磁盘移除,无法恢复。`, {
    title: '删除录像',
    okText: '删除',
  });
  if (!ok) return;
  try {
    await P.api('sessionLog:deleteCast', { path });
  } catch (e) {
    P.core.toast(`删除失败：${e && e.message ? e.message : e}`, 'error');
    return;
  }
  if (castDeleteClearsStage(P.currentPath, path)) clearStage();
  await refreshList();
  P.core.toast(`已删除 ${name || path}`, 'success');
}

/// 回到「空舞台」:停止播放、清空回放终端、隐藏文件标签并露出提示文案。
function clearStage() {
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
  // 走同一条串行重放队列清屏:避免和仍在排队的旧写入/reset 抢 xterm 写队列
  renderTo(0);
  const tag = el('cast-player-file');
  if (tag) tag.textContent = '';
  const stage = el('cast-stage-empty');
  if (stage) stage.classList.remove('hidden');
  el('cast-list')?.querySelectorAll('.cast-item.selected').forEach((n) => n.classList.remove('selected'));
  updateProgress();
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
    // input 拖动期间按帧节流重放,change 时取消挂起帧并立即落定
    seek.addEventListener('input', (e) => {
      if (!P.loaded || !P.duration) return;
      const ratio = Math.max(0, Math.min(1, (Number(e.target.value) || 0) / 1000));
      const t = ratio * P.duration;
      if (!P.dragging) {
        // 拖动开始时暂停播放,松手(change)后再按原状态恢复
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

/// 仅供 node 单测驱动内部重放状态机(配合假 term / rAF / document),
/// 生产代码不要调用。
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
