// Asciicast v2 (.cast) 会话录像纯时间轴与业务规则计算（零 DOM / xterm 依赖）。
//
// 提供时间轴压缩（idleTimeLimit 裁剪）、二分查找（O(log n) 定位）、
// 连续输出合批编译（compileOps）、倍速推进、格式化、文件名清洗、
// 列表搜索过滤及快捷键/重命名/删除判定等纯函数，供回放器子模块与 Node 单测直接复用。

/** 默认空闲时间裁剪上限（秒）。 */
export const IDLE_LIMIT = 2;

/** 单次 term.write 的字符上限（按 UTF-16 码元计，ASCII 输出即 64 KiB）。
 *  超长输出拆块写入，避免一次 write 长时间阻塞主线程渲染。 */
export const WRITE_CHUNK_LIMIT = 64 * 1024;

/** 把原始事件裁剪成"展示时间轴"。idleTimeLimit>0 时把相邻事件间隔夹到该秒数。 */
export function compressTimeline(events, idleTimeLimit = IDLE_LIMIT) {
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

/** 已展示到第几个事件：返回 at <= t 的事件数量（用于 seek 后重放前 N 条）。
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

/** 解析 `"120x40"` 尺寸事件。 */
export function parseResize(str) {
  const m = /^(\d+)x(\d+)$/.exec(String(str || ''));
  return m ? { cols: Number(m[1]), rows: Number(m[2]) } : null;
}

/**
 * 把 items[start..end) 编译成有序的终端操作序列：
 * - 连续的 `o` 事件合并成尽量少的 write（单条上限 chunkLimit）；
 * - `r` 事件在正确的位置断开合批，单独作为 resize 操作保留（顺序不能乱）；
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

/** 字节数格式化为 B / KB / MB。 */
export function formatSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * 用户输入 -> 规范录像文件名（与后端 sessionLog:renameCast 的清洗规则同构，
 * 前端的即时校验与后端最终裁决用同一套口径）：
 * 去掉目录成分与首尾空白、把路径分隔/控制符/Windows 非法字符折成 `-`、
 * 自动补 `.cast` 后缀；清洗后为空返回 ''（由表单拦下，不发请求）。
 */
export function castFileName(raw) {
  const base = String(raw || '').trim().replace(/^.*[\\/]/, '');
  const cleaned = base.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '-').replace(/\s+/g, ' ').trim();
  // 被替换成 `-` 的非法字符不能在首尾留残渣（「回放 *」→「回放 -」看着像漏了字）
  const stem = cleaned.replace(/\.cast$/i, '').replace(/^[-\s]+|[-\s]+$/g, '');
  if (!stem || stem === '.' || stem === '..') return '';
  return `${stem}.cast`;
}

/**
 * 弹窗级空格快捷键的豁免选择器：命中这些可交互元素（输入框/下拉/按钮，以及录像列表项
 * `.cast-item` / `[role="option"]`）时，空格由该元素自己处理，不回退成播放/暂停切换。
 * 否则在左侧列表按空格打开录像时，keydown 冒泡到弹窗会立刻触发 toggle() 抢跑。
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

/**
 * 重命名成功后的状态联动（纯函数）：
 * - `selectedPath` 恒为改名后的新路径：列表重建后这里必须点亮新项；
 * - `currentPath` 只在「正在看的正是被改名的那份」时才迁到新路径，且迁移不重载。
 */
export function castRenameOutcome(currentPath, from, to) {
  const watched = !!from && currentPath === from;
  return { watched, currentPath: watched ? to : currentPath, selectedPath: to };
}

/** 删除后的播放态：正在看的文件被删掉就必须回到空舞台。 */
export function castDeleteClearsStage(currentPath, path) {
  return !!path && currentPath === path;
}

/** 按关键词过滤录像列表（忽略大小写，同时匹配文件名与路径）。 */
export function filterCastItems(items, query = '') {
  const list = Array.isArray(items) ? items : [];
  const q = String(query || '').trim().toLowerCase();
  if (!q) return list;
  return list.filter((item) => {
    const name = String(item?.name || '').toLowerCase();
    const path = String(item?.path || '').toLowerCase();
    return name.includes(q) || path.includes(q);
  });
}
