import { api, askConflict, hasOpenModal, state, toast } from '../core.js';
import { refreshCommandStates } from '../commands.js';
import { pushSample } from '../../shared/format.js';
import { refreshFilePanesFor } from '../sftp/state.js';

/* ---------------- 渲染/调度注入 ----------------
 * store 只做数据与事件接入;任务中心 UI 在 popover.js,门面启动时注入渲染回调,
 * 保持 store → (无 popover) 的单向依赖。 */
let renderNow = () => {};
let renderSoon = () => {};

export function bindTransferRenderer({ render, schedule }) {
  renderNow = render;
  renderSoon = schedule;
}

export const STAGE_TEXT = {
  queued: '排队中',
  transferring: '传输中',
  waiting: '待处理冲突',
  cancelling: '正在取消',
  done: '已完成',
  'done-partial': '完成(有跳过)',
  partial: '部分完成',
  failed: '失败',
  cancelled: '已取消',
  interrupted: '已中断',
};

/// 终态/运行态用图标直观区分;title 仍保留文字说明。
export const STAGE_ICON = {
  queued: { glyph: 'dots', cls: 'muted' },
  transferring: { glyph: 'transfer', cls: 'run' },
  waiting: { glyph: 'question', cls: 'warn' },
  cancelling: { glyph: 'transfer', cls: 'run' },
  done: { glyph: 'checkCircle', cls: 'ok' },
  'done-partial': { glyph: 'alert', cls: 'warn' },
  partial: { glyph: 'alert', cls: 'warn' },
  failed: { glyph: 'xCircle', cls: 'bad' },
  cancelled: { glyph: 'x', cls: 'muted' },
  interrupted: { glyph: 'zap', cls: 'bad' },
};

const TERMINAL_STAGES = ['done', 'done-partial', 'partial', 'failed', 'cancelled', 'interrupted'];

/// 事件先于提交方建条时,合并只取提交方的静态信息,这些字段以事件为准。
const LIVE_FIELDS = ['stage', 'bytes', 'total', 'current', 'error', 'truncated', 'files', 'dirs', 'conflict', 'samples', 'createdAt', 'finishedAt'];

export const VERB = { download: '下载', upload: '上传', copy: '复制' };

export const tasks = [];
export const pendingConflicts = [];
export let conflictOpen = false;
/// 最近一次写出了内容的下载:{ path, isDir }。「在文件夹中显示最近下载」用,清除任务记录不影响它。
let lastDownload = null;

function sessionLabel(sessionId) {
  const s = state.sessions.get(sessionId);
  return s ? `${s.host.name}(${s.host.username}@${s.host.host}:${s.host.port})` : sessionId;
}

function newTask(fields) {
  return {
    stage: 'transferring',
    items: [],
    files: { done: 0, skipped: 0, failed: 0, cancelled: 0 },
    dirs: { done: 0, skipped: 0, failed: 0, cancelled: 0 },
    bytes: 0, total: 0, current: '', error: '', truncated: false,
    conflict: null, pct: -1, userCancelled: false,
    // 速度采样 [时刻, 累计字节];bytesBase/filesBase 是已结束的文件/批次部分
    samples: [], bytesBase: 0, filesBase: 0, filesDone: 0, curTotal: 0, lastFailure: '',
    createdAt: Date.now(), finishedAt: 0,
    ...fields,
  };
}

/// 同 taskId 合并并保持对象身份(句柄、冲突队列都持有任务对象):submit_copy 在返回
/// taskId 前就会 emit 首个任务事件,事件先建条、invoke 返回后再 addTask。
function addTask(t) {
  const existing = findTask(t.taskId);
  if (existing) {
    const live = existing.fromEvent ? Object.fromEntries(LIVE_FIELDS.map((k) => [k, existing[k]])) : {};
    Object.assign(existing, t, live, { fromEvent: false });
    renderNow();
    return existing;
  }
  tasks.unshift(t);
  if (tasks.length > 100) tasks.length = 100;
  renderNow();
  return t;
}

export function findTask(taskId) {
  return tasks.find((t) => t.taskId === taskId) || null;
}

export function isTerminal(t) {
  return TERMINAL_STAGES.includes(t.stage);
}

function settle(t, stage) {
  t.stage = stage;
  if (isTerminal(t) && !t.finishedAt) t.finishedAt = Date.now();
}

export function activeCount() {
  return tasks.filter((t) => !isTerminal(t) || t.stage === 'waiting').length;
}

function noteDownload(path, isDir) {
  if (!path) return;
  lastDownload = { path, isDir };
  refreshCommandStates();
}

/* ---------------- 本机文件入口 ---------------- */

export async function revealLocalPath(path) {
  try {
    await api('local:reveal', { path });
    return true;
  } catch (e) {
    toast('无法在文件夹中显示:' + e.message, 'error');
    return false;
  }
}

export async function openLocalPath(path) {
  try {
    await api('local:open', { path });
    return true;
  } catch (e) {
    toast('无法打开:' + e.message, 'error');
    return false;
  }
}

export function lastDownloadLocation() {
  return lastDownload;
}

/// 单文件下载在文件夹中选中该文件;批量下载直接打开目标文件夹。
export function revealLastDownload() {
  if (!lastDownload) {
    toast('还没有完成的下载', 'error');
    return Promise.resolve(false);
  }
  return lastDownload.isDir ? openLocalPath(lastDownload.path) : revealLocalPath(lastDownload.path);
}

/* ---------------- 复制任务提交 ---------------- */

/// 统一提交入口:抓取两端连接代次(拖放/菜单时看到的那条连接),
/// 后端再校验一次 —— 重连/换绑后的静默改投被两层拦截。
export async function submitCopyTask({ srcSessionId, srcDir, srcPaneId, dstSessionId, dstDir, dstPaneId, items, autoRename }) {
  if (!items || !items.length) return toast('没有可复制的条目', 'error');
  const [srcEp, dstEp] = await Promise.all([
    api('session:endpoint', { sessionId: srcSessionId }),
    api('session:endpoint', { sessionId: dstSessionId }),
  ]);
  if (!srcEp) return toast('源连接不可用', 'error');
  if (!dstEp) return toast('目标连接不可用', 'error');
  const batchId = 'b-' + crypto.randomUUID().slice(0, 8);
  let r;
  try {
    r = await api('transfer:copy', {
      srcSessionId, srcDir, srcEpoch: srcEp.epoch,
      dstSessionId, dstDir, dstEpoch: dstEp.epoch,
      items: items.map((it) => it.name),
      autoRename: !!autoRename,
      batchId,
    });
  } catch (e) {
    return toast('复制失败:' + e.message, 'error');
  }
  addTask(newTask({
    taskId: r.taskId,
    batchId,
    kind: 'copy',
    stage: 'queued',
    label: `${srcEp.label} → ${dstEp.label}`,
    srcLabel: srcEp.label,
    dstLabel: dstEp.label,
    srcDir, dstDir,
    items: items.map((it) => ({ name: it.name, isDir: !!it.isDir, state: 'pending' })),
    retry: { srcSessionId, srcDir, srcPaneId, dstSessionId, dstDir, dstPaneId, items },
  }));
  toast('已创建复制任务:' + items.map((i) => i.name).join('、'), 'success');
  return r;
}

/* ---------------- 上传/下载任务句柄 ---------------- */

export function registerUploadTask({ paneId, sessionId, dstDir, names }) {
  const taskId = 'up-' + crypto.randomUUID();
  const t = addTask(newTask({
    taskId,
    kind: 'upload',
    label: `上传 → ${sessionLabel(sessionId)}`,
    dstSessionId: sessionId,
    dstDir,
    paneId,
    items: names.map((n) => ({ name: n, isDir: false, state: 'pending' })),
  }));
  return {
    taskId,
    isCancelled: () => t.userCancelled,
    cancelRest: () => { t.userCancelled = true; },
    /// bytes:sftp:upload 结果里的实传字节(进度事件与命令返回不保证先后,以结果为准)
    mark(name, st, err, bytes) {
      const item = t.items.find((i) => i.name === name && (i.state === 'active' || i.state === 'pending')) || t.items.find((i) => i.name === name);
      if (item) item.state = st;
      if (st === 'active') {
        t.current = name;
        t.curTotal = 0;
      } else if (st === 'done') {
        // 上传进度按文件上报:文件结束时把它的大小并入任务级字节
        t.bytesBase += typeof bytes === 'number' ? bytes : t.curTotal;
        t.bytes = t.bytesBase;
        t.files.done += 1;
      } else if (st === 'skipped') {
        t.files.skipped += 1;
      } else if (st === 'failed') {
        t.files.failed += 1;
        t.error = err || t.error;
      } else if (st === 'cancelled') {
        t.files.cancelled += 1;
      }
      renderNow();
    },
    finish(stage) { settle(t, stage); renderNow(); },
  };
}

/// 批量/目录下载任务:前端逐项调用 sftp:downloadTree,每项结束调 itemDone 累计。
export function registerTreeDownloadTask({ paneId, sessionId, names, localRoot }) {
  const taskId = 'dt-' + crypto.randomUUID();
  const t = addTask(newTask({
    taskId,
    kind: 'download',
    label: `下载 ${names.length} 项 ← ${sessionLabel(sessionId)}`,
    srcSessionId: sessionId,
    paneId,
    localRoot,
    items: names.map((n) => ({ name: n, isDir: true, state: 'active' })),
    current: names[0] || '',
  }));
  return {
    taskId,
    isCancelled: () => t.userCancelled,
    /// 一次 sftp:downloadTree 结束:进度事件的 taskBytes/filesDone 只在该次调用内累计
    itemDone(r) {
      t.bytesBase += r?.bytes || 0;
      t.filesBase += r?.done || 0;
      t.bytes = Math.max(t.bytes, t.bytesBase);
      t.filesDone = t.filesBase;
      renderSoon();
    },
    finish(stage, { done = 0, skipped = 0, failed = 0 } = {}) {
      t.files.done = done;
      t.files.skipped = skipped;
      t.files.failed = failed;
      for (const it of t.items) it.state = 'done';
      if (done > 0) noteDownload(localRoot, true);
      settle(t, stage);
      renderNow();
    },
    failed(msg) { t.error = msg; t.files.failed += 1; settle(t, 'failed'); renderNow(); },
    cancelled() { t.files.cancelled += 1; settle(t, 'cancelled'); renderNow(); },
  };
}

export function registerDownloadTask({ paneId, sessionId, name, remotePath, localPath }) {
  const taskId = 'dl-' + crypto.randomUUID();
  const t = addTask(newTask({
    taskId,
    kind: 'download',
    label: `下载 ${name} ← ${sessionLabel(sessionId)}`,
    srcSessionId: sessionId,
    paneId,
    remotePath,
    localPath,
    items: [{ name, isDir: false, state: 'active' }],
    current: name,
  }));
  return {
    taskId,
    /// bytes:sftp:download 结果里的实收字节(进度事件可能晚于命令返回到达)
    done(bytes) {
      t.files.done += 1;
      t.items[0].state = 'done';
      if (typeof bytes === 'number') {
        t.bytes = bytes;
        if (!(t.total > 0)) t.total = bytes;
      } else if (t.total > 0) t.bytes = t.total;
      noteDownload(localPath, false);
      settle(t, 'done');
      renderNow();
    },
    failed(msg) { t.error = msg; t.files.failed += 1; t.items[0].state = 'failed'; settle(t, 'failed'); renderNow(); },
    cancelled() { t.files.cancelled += 1; t.items[0].state = 'cancelled'; settle(t, 'cancelled'); renderNow(); },
  };
}

/// sftp:progress 事件按 taskId 归属到任务;找到返回 true。
/// 单文件事件带 bytes/total;批量下载另带 taskBytes/filesDone(本次 downloadTree 内累计)。
export function taskProgressFromEvent(evt) {
  const t = evt.taskId ? findTask(evt.taskId) : null;
  if (!t) return false;
  if (t.stage !== 'transferring' && t.stage !== 'waiting') return true; // 迟到进度不影响终态
  if (typeof evt.pct === 'number') t.pct = evt.pct;
  if (evt.name) t.current = evt.name;
  if (evt.error) t.lastFailure = `${evt.name || ''}: ${evt.error}`;
  if (typeof evt.taskBytes === 'number') {
    t.bytes = t.bytesBase + evt.taskBytes;
    if (typeof evt.filesDone === 'number') t.filesDone = t.filesBase + evt.filesDone;
  } else if (typeof evt.bytes === 'number') {
    if (t.kind === 'upload') {
      t.curTotal = evt.total || 0;
      t.bytes = t.bytesBase + evt.bytes;
      if (t.items.length === 1) t.total = evt.total || 0;
    } else {
      t.bytes = evt.bytes;
      t.total = evt.total || 0;
    }
  }
  if (typeof evt.bytes === 'number' || typeof evt.taskBytes === 'number') {
    t.samples = pushSample(t.samples, Date.now(), t.bytes);
  }
  renderSoon();
  return true;
}

/* ---------------- 事件接入 ---------------- */

export function onTransferEvent(payload) {
  if (payload?.kind === 'conflict') return onConflictEvent(payload);
  if (payload?.kind !== 'task' || !payload.task) return;
  const v = payload.task;
  const t = findTask(v.taskId);
  if (!t) {
    // 事件先于 transfer:copy 的返回到达,或应用重启后收到的任务事件:补记一条
    // (fromEvent:随后的 addTask 只补静态信息,进度以事件为准)
    addTask(newTask({
      taskId: v.taskId, batchId: v.batchId, kind: 'copy', stage: v.stage,
      label: `${v.src?.label || '?'} → ${v.dst?.label || '?'}`,
      srcLabel: v.src?.label, dstLabel: v.dst?.label,
      srcDir: v.srcDir, dstDir: v.dstDir,
      items: (v.items || []).map((n) => ({ name: n, isDir: false, state: 'pending' })),
      files: v.files || { done: 0, skipped: 0, failed: 0, cancelled: 0 },
      dirs: v.dirs || { done: 0, skipped: 0, failed: 0, cancelled: 0 },
      bytes: v.bytes || 0, total: v.total || 0,
      current: v.current || '', error: v.error || '', truncated: !!v.truncated,
      fromEvent: true,
    }));
    return;
  }
  // 终态单向推进:迟到事件不能把终态改回传输中
  if (isTerminal(t)) return;
  t.bytes = v.bytes ?? t.bytes;
  t.total = v.total ?? t.total;
  t.current = v.current ?? t.current;
  t.truncated = !!v.truncated;
  if (v.files) t.files = v.files;
  if (v.dirs) t.dirs = v.dirs;
  t.error = v.error || '';
  t.samples = pushSample(t.samples, Date.now(), t.bytes);
  settle(t, v.stage);
  if (!isTerminal(t)) {
    renderSoon();
    return;
  }
  // 复制任务进入终态:刷新仍在浏览目标目录的文件分屏(发布结果立即可见)
  if (t.kind === 'copy') refreshFilePanesFor(t.retry?.dstSessionId, t.dstDir);
  renderNow();
}

function onConflictEvent(evt) {
  const t = findTask(evt.taskId);
  if (!t) return;
  const conflict = { ...evt };
  t.conflict = conflict;
  t.stage = 'waiting';
  pendingConflicts.push({ task: t, conflict });
  renderNow();
  showNextConflict();
}

/// 冲突框:空闲即弹(与上传冲突一致的即时处理体验);已有 modal 时挂起,
/// 避免后台任务打断正在进行的操作 —— 挂起项在任务中心可手动打开。
function showNextConflict() {
  if (conflictOpen || hasOpenModal()) return;
  const next = pendingConflicts[0];
  if (!next) return;
  openConflictDialog(next.task, next.conflict);
}

export async function openConflictDialog(task, conflict) {
  conflictOpen = true;
  const kindScope = conflict.kindScope || (conflict.srcKind === 'dir' ? 'dirs' : 'files');
  const mismatch = conflict.srcKind !== conflict.dstKind;
  const message =
    `目标 ${conflict.dstLabel || task.dstLabel} 的 ${task.dstDir} 中已存在「${conflict.name}」` +
    (mismatch ? `(类型不一致:源${conflict.srcKind === 'dir' ? '目录' : '文件'}/目标${conflict.dstKind === 'dir' ? '目录' : '文件'})` : '') +
    '。';
  const buttons = mismatch
    ? [
      { policy: 'skip', label: '跳过(默认)' },
      { policy: 'rename', label: '重命名' },
      { policy: 'cancelRest', label: '取消剩余' },
    ]
    : kindScope === 'dirs'
      ? [
        { policy: 'merge', label: '合并' },
        { policy: 'skip', label: '跳过整个目录' },
        { policy: 'rename', label: '整体重命名' },
        { policy: 'cancelRest', label: '取消剩余' },
      ]
      : [
        { policy: 'skip', label: '跳过(默认)' },
        { policy: 'overwrite', label: '覆盖', danger: true },
        { policy: 'rename', label: '自动重命名' },
        { policy: 'cancelRest', label: '取消剩余队列' },
      ];
  const { policy, applyToAll } = await askConflict({
    id: 'copy-conflict-dialog',
    title: '复制冲突',
    message,
    checkboxLabel: '对此任务的后续同类冲突使用相同策略',
    checkboxChecked: true,
    cancelPolicy: 'cancelRest',
    buttons,
  });
  conflictOpen = false;
  task.conflict = null;
  const idx = pendingConflicts.findIndex((c) => c.conflict.conflictId === conflict.conflictId);
  if (idx >= 0) pendingConflicts.splice(idx, 1);
  api('transfer:resolve', { taskId: task.taskId, conflictId: conflict.conflictId, decision: { policy, applyToAll } })
    .catch((e) => toast('冲突决策失败:' + e.message, 'error'));
  renderNow();
  setTimeout(showNextConflict, 0);
}

/* ---------------- 任务中心 UI ---------------- */
