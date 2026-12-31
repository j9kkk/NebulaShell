import { api, askConflict, hasOpenModal, state, toast } from '../core.js';
import { refreshCommandStates } from '../commands.js';
import { pushSample } from '../../shared/format.js';
import { refreshFilePanesFor } from '../sftp/state.js';

/* ---------------- 渲染/调度注入 ----------------
 * store 只做数据与事件接入;任务中心 UI 在 popover.js,门面启动时注入渲染回调,
 * 保持 store → (无 popover) 的单向依赖。 */
import {
  bindTransferActions, getTransferActions, isTaskOpBusy, releaseTaskOp, tryAcquireTaskOp,
} from './actions.js';

let renderNow = () => {};
let renderSoon = () => {};

export function bindTransferRenderer({ render, schedule }) {
  renderNow = render;
  renderSoon = schedule;
}

export {
  bindTransferActions, getTransferActions, isTaskOpBusy, releaseTaskOp, tryAcquireTaskOp,
};

export const STAGE_TEXT = {
  preparing: '准备中',
  queued: '排队中',
  transferring: '传输中',
  stalled: '网络停滞',
  retrying: '正在重试',
  paused: '已暂停',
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
  preparing: { glyph: 'spinner', cls: 'run' },
  queued: { glyph: 'dots', cls: 'muted' },
  transferring: { glyph: 'transfer', cls: 'run' },
  stalled: { glyph: 'clock', cls: 'warn' },
  retrying: { glyph: 'refresh', cls: 'warn' },
  paused: { glyph: 'pause', cls: 'muted' },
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
const MAX_TERMINAL_HISTORY = 100;
const MAX_RECENT_TERMINAL_IDS = 512;

/// 事件先于提交方建条时,合并只取提交方的静态信息,这些字段以事件为准。
const LIVE_FIELDS = ['stage', 'bytes', 'total', 'current', 'error', 'truncated', 'files', 'dirs', 'conflict', 'samples', 'createdAt', 'finishedAt'];

export const VERB = { download: '下载', upload: '上传', copy: '复制' };

export const tasks = [];
export const pendingConflicts = [];
export let conflictOpen = false;
/// 记录任务首次进入终态的严格递增序号,裁剪终态历史时按进入终态顺序(FIFO)淘汰。
let nextTerminalSeq = 0;
const terminalOrder = new WeakMap();
/// 在途 transfer:copy 提交请求(batchId -> { terminal }):按并发在途请求数自然有界,
/// 即使提交返回前任务已终态并被任意数量(>100)终态历史淘汰,也能阻止迟到回包重插 queued 僵尸。
const inFlightCopySubmits = new Map();
/// 有界最近终态 taskId 集合(FIFO 上限 MAX_RECENT_TERMINAL_IDS):兼容未携带 batchId 的事件,
/// 同时防止已淘汰/已清除的终态任务被迟到回包或重复事件复活。
const recentTerminalTaskIds = new Set();
/// 最近一次写出了内容的下载:{ path, isDir }。「在文件夹中显示最近下载」用,清除任务记录不影响它。
let lastDownload = null;

function rememberTerminalTaskId(taskId) {
  if (!taskId || recentTerminalTaskIds.has(taskId)) return;
  recentTerminalTaskIds.add(taskId);
  if (recentTerminalTaskIds.size > MAX_RECENT_TERMINAL_IDS) {
    const oldest = recentTerminalTaskIds.values().next().value;
    recentTerminalTaskIds.delete(oldest);
  }
}

function remoteParentDir(path) {
  if (typeof path !== 'string' || !path) return '';
  const trimmed = path.replace(/\/+$/, '');
  if (!trimmed) return '/';
  const idx = trimmed.lastIndexOf('/');
  if (idx < 0) return '';
  if (idx === 0) return '/';
  return trimmed.slice(0, idx);
}

function remoteBaseName(path) {
  if (typeof path !== 'string' || !path) return '';
  const trimmed = path.replace(/\/+$/, '');
  if (!trimmed) return '/';
  const idx = trimmed.lastIndexOf('/');
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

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
    bytes: 0, total: 0, current: '', error: '', rawError: '', errorCode: '', truncated: false,
    conflict: null, pct: -1, userCancelled: false, pauseRequested: false,
    checkpointId: '', resumable: false, supportsPause: false, hostSummary: '',
    stalledMs: 0, retryAttempt: 0, retryMaxAttempts: 0, retryInMs: 0, retryReason: '', statusNote: '',
    // 速度采样 [时刻, 累计字节];bytesBase/filesBase 是已结束的文件/批次部分
    samples: [], bytesBase: 0, filesBase: 0, filesDone: 0, curTotal: 0, lastFailure: '',
    createdAt: Date.now(), finishedAt: 0,
    ...fields,
  };
}

function markTerminal(t) {
  if (!isTerminal(t)) return;
  if (!t.finishedAt) t.finishedAt = Date.now();
  if (!terminalOrder.has(t)) terminalOrder.set(t, ++nextTerminalSeq);
  rememberTerminalTaskId(t.taskId);
  if (t.batchId) {
    const pending = inFlightCopySubmits.get(t.batchId);
    if (pending) pending.terminal = true;
  }
}

function trimTerminalHistory() {
  const terminalTasks = [];
  for (let i = tasks.length - 1; i >= 0; i--) {
    const t = tasks[i];
    if (!isTerminal(t)) continue;
    markTerminal(t);
    terminalTasks.push(t);
  }
  const excess = terminalTasks.length - MAX_TERMINAL_HISTORY;
  if (excess <= 0) return;
  terminalTasks.sort((a, b) => terminalOrder.get(a) - terminalOrder.get(b));
  const evict = new Set(terminalTasks.slice(0, excess));
  for (let i = tasks.length - 1; i >= 0; i--) {
    if (evict.has(tasks[i])) tasks.splice(i, 1);
  }
}

function findPendingConflictIndex(taskId, conflictId) {
  return pendingConflicts.findIndex(
    (c) => (c.task?.taskId || c.conflict?.taskId) === taskId && c.conflict?.conflictId === conflictId,
  );
}

function removePendingConflictsForTask(taskId) {
  for (let i = pendingConflicts.length - 1; i >= 0; i--) {
    const entry = pendingConflicts[i];
    if ((entry.task?.taskId || entry.conflict?.taskId) === taskId) {
      pendingConflicts.splice(i, 1);
    }
  }
}

function clearPendingConflictsForTask(taskId) {
  removePendingConflictsForTask(taskId);
  const t = findTask(taskId);
  if (t) t.conflict = null;
}

function isCurrentConflict(task, conflict) {
  return !!task
    && !isTerminal(task)
    && findTask(task.taskId) === task
    && task.conflict?.conflictId === conflict?.conflictId;
}

/// 同 taskId 合并并保持对象身份(句柄、冲突队列都持有任务对象):submit_copy 在返回
/// taskId 前就会 emit 首个任务事件,事件先建条、invoke 返回后再 addTask。
function addTask(t) {
  const existing = findTask(t.taskId);
  if (existing) {
    const live = existing.fromEvent ? Object.fromEntries(LIVE_FIELDS.map((k) => [k, existing[k]])) : {};
    Object.assign(existing, t, live, { fromEvent: false });
    if (isTerminal(existing)) {
      markTerminal(existing);
      clearPendingConflictsForTask(existing.taskId);
    }
    trimTerminalHistory();
    renderNow();
    return existing;
  }
  tasks.unshift(t);
  if (isTerminal(t)) {
    markTerminal(t);
    clearPendingConflictsForTask(t.taskId);
  }
  trimTerminalHistory();
  renderNow();
  return t;
}

export function findTask(taskId) {
  return tasks.find((t) => t.taskId === taskId) || null;
}

export function isTerminal(t) {
  return TERMINAL_STAGES.includes(t.stage);
}

/// 活跃运行态：排除终态与 `paused`（暂停态不计入活跃转圈、不驱动 1s 定时器）。
export function isLiveRunning(t) {
  return !isTerminal(t) && t.stage !== 'paused';
}

/// 原位复用任务行执行断点续传或重试：显式复位终态守卫、采样与错误字段，不产生重复历史行。
export function reopenTaskForResume(t, { sessionId, stage = 'preparing', resetProgress = false } = {}) {
  if (!t) return null;
  terminalOrder.delete(t);
  recentTerminalTaskIds.delete(t.taskId);
  t.stage = stage;
  t.finishedAt = 0;
  t.error = '';
  t.rawError = '';
  t.errorCode = '';
  t.lastFailure = '';
  t.userCancelled = false;
  t.pauseRequested = false;
  t.stalledMs = 0;
  t.retryAttempt = 0;
  t.retryMaxAttempts = 0;
  t.retryInMs = 0;
  t.retryReason = '';
  t.statusNote = '';
  t.samples = [];
  if (sessionId) t.srcSessionId = sessionId;
  if (resetProgress) {
    t.bytes = 0;
    t.pct = -1;
    t.checkpointId = '';
    t.resumable = false;
    t.createdAt = Date.now();
  }
  if (Array.isArray(t.items) && t.items.length) {
    for (const it of t.items) it.state = 'active';
  }
  renderNow();
  return t;
}

function settle(t, stage) {
  if (isTerminal(t)) return;
  t.stage = stage;
  if (isTerminal(t)) {
    markTerminal(t);
    clearPendingConflictsForTask(t.taskId);
    trimTerminalHistory();
  }
}

export function activeCount() {
  return tasks.filter((t) => isLiveRunning(t) || t.stage === 'waiting').length;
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
  const pending = { terminal: false };
  inFlightCopySubmits.set(batchId, pending);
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
  } finally {
    inFlightCopySubmits.delete(batchId);
  }
  const existing = findTask(r.taskId);
  if (!existing && (pending.terminal || recentTerminalTaskIds.has(r.taskId))) {
    return r;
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

export function registerUploadTask({ paneId, sessionId, hostId, dstDir, names, localPaths }) {
  const taskId = 'up-' + crypto.randomUUID();
  const t = addTask(newTask({
    taskId,
    kind: 'upload',
    label: `上传 → ${sessionLabel(sessionId)}`,
    dstSessionId: sessionId,
    hostId: hostId || state.sessions.get(sessionId)?.host?.id || '',
    dstDir,
    paneId,
    items: names.map((n) => ({ name: n, isDir: false, state: 'pending' })),
    retry: Array.isArray(localPaths) && localPaths.length
      ? { paneId, sessionId, hostId: hostId || state.sessions.get(sessionId)?.host?.id || '', cwd: dstDir, localPaths: [...localPaths] }
      : null,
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
export function registerTreeDownloadTask({ paneId, sessionId, hostId, cwd, names, localRoot }) {
  const taskId = 'dt-' + crypto.randomUUID();
  const resolvedHostId = hostId || state.sessions.get(sessionId)?.host?.id || '';
  const t = addTask(newTask({
    taskId,
    kind: 'download',
    label: `下载 ${names.length} 项 ← ${sessionLabel(sessionId)}`,
    srcSessionId: sessionId,
    hostId: resolvedHostId,
    paneId,
    localRoot,
    srcDir: cwd || '',
    items: names.map((n) => ({ name: n, isDir: true, state: 'active' })),
    current: names[0] || '',
    retry: cwd ? { paneId, sessionId, hostId: resolvedHostId, cwd, names: [...names], localRoot } : null,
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

export function registerDownloadTask({ paneId, sessionId, hostId, hostSummary = '', name, remotePath, localPath, existingTaskId, resetProgress = false, supportsPause = false }) {
  const sessHost = state.sessions.get(sessionId)?.host;
  const resolvedHostId = hostId || sessHost?.id || '';
  const port = Number.isFinite(Number(sessHost?.port)) && Number(sessHost?.port) > 0 ? Number(sessHost.port) : 22;
  const resolvedHostSummary = hostSummary || (sessHost?.host ? `${sessHost.username || ''}@${sessHost.host}:${port}` : '');
  let t = existingTaskId ? findTask(existingTaskId) : null;
  if (t) {
    t.label = `下载 ${name} ← ${sessionLabel(sessionId)}`;
    t.paneId = paneId || t.paneId;
    t.hostId = resolvedHostId || t.hostId;
    t.hostSummary = resolvedHostSummary || t.hostSummary || '';
    t.remotePath = remotePath;
    t.localPath = localPath;
    t.supportsPause = !!(supportsPause || t.supportsPause);
    reopenTaskForResume(t, { sessionId, stage: 'preparing', resetProgress });
  } else {
    const taskId = 'dl-' + crypto.randomUUID();
    t = addTask(newTask({
      taskId,
      kind: 'download',
      stage: supportsPause ? 'preparing' : 'transferring',
      label: `下载 ${name} ← ${sessionLabel(sessionId)}`,
      srcSessionId: sessionId,
      hostId: resolvedHostId,
      hostSummary: resolvedHostSummary,
      paneId,
      remotePath,
      localPath,
      supportsPause: !!supportsPause,
      items: [{ name, isDir: false, state: 'active' }],
      current: name,
    }));
  }
  return {
    taskId: t.taskId,
    task: t,
    /// bytes:sftp:download 结果里的实收字节(进度事件可能晚于命令返回到达)
    done(bytes, savedPath) {
      t.files.done += 1;
      t.items[0].state = 'done';
      t.checkpointId = '';
      t.resumable = false;
      t.stalledMs = 0;
      t.retryAttempt = 0;
      t.statusNote = '';
      if (savedPath) t.localPath = savedPath;
      if (typeof bytes === 'number') {
        t.bytes = bytes;
        if (!(t.total > 0)) t.total = bytes;
      } else if (t.total > 0) t.bytes = t.total;
      noteDownload(savedPath || localPath, false);
      settle(t, 'done');
      renderNow();
    },
    paused({ checkpointId, bytes, total } = {}) {
      t.pauseRequested = false;
      t.userCancelled = false;
      t.stalledMs = 0;
      t.retryAttempt = 0;
      t.samples = [];
      if (checkpointId) {
        t.checkpointId = checkpointId;
        t.resumable = true;
      }
      if (typeof bytes === 'number') t.bytes = bytes;
      if (typeof total === 'number' && total > 0) t.total = total;
      if (t.total > 0) t.pct = Math.min(100, Math.floor((t.bytes * 100) / t.total));
      if (t.items[0]) t.items[0].state = 'paused';
      t.stage = 'paused';
      renderNow();
    },
    failed(msg, opts = {}) {
      t.error = msg;
      t.rawError = opts.rawError || msg;
      t.errorCode = opts.errorCode || '';
      t.pauseRequested = false;
      t.stalledMs = 0;
      t.samples = [];
      if (opts.resumable && opts.checkpointId) {
        t.resumable = true;
        t.checkpointId = opts.checkpointId;
      } else {
        t.resumable = false;
        t.checkpointId = '';
      }
      if (typeof opts.bytes === 'number') t.bytes = opts.bytes;
      if (typeof opts.total === 'number' && opts.total > 0) t.total = opts.total;
      t.files.failed += 1;
      t.items[0].state = 'failed';
      settle(t, 'failed');
      renderNow();
    },
    cancelled() {
      t.checkpointId = '';
      t.resumable = false;
      t.pauseRequested = false;
      t.stalledMs = 0;
      t.files.cancelled += 1;
      t.items[0].state = 'cancelled';
      settle(t, 'cancelled');
      renderNow();
    },
  };
}

/// 启动/恢复时从后端台账水合尚未清理的下载断点，使应用重启或崩溃后用户能直接发现并继续下载。
export async function hydrateDownloadCheckpoints() {
  let res;
  try {
    res = await api('sftp:listCheckpoints', {});
  } catch {
    return 0;
  }
  const list = Array.isArray(res?.checkpoints) ? res.checkpoints : [];
  let added = 0;
  for (const cp of list) {
    if (!cp || !cp.checkpointId || !cp.remotePath || !cp.localPath) continue;
    if (tasks.some((t) => t.checkpointId === cp.checkpointId)) continue;
    const name = remoteBaseName(cp.remotePath) || 'download';
    const total = typeof cp.remoteSize === 'number' ? cp.remoteSize : 0;
    const bytes = typeof cp.writtenBytes === 'number' ? cp.writtenBytes : 0;
    const pct = total > 0 ? Math.min(100, Math.floor((bytes * 100) / total)) : -1;
    const hostLabel = cp.hostSummary || '远端主机';
    addTask(newTask({
      taskId: 'dl-cp-' + cp.checkpointId,
      kind: 'download',
      stage: 'paused',
      label: `下载 ${name} ← ${hostLabel}`,
      srcSessionId: '',
      hostId: '',
      hostSummary: cp.hostSummary || '',
      paneId: '',
      remotePath: cp.remotePath,
      localPath: cp.localPath,
      checkpointId: cp.checkpointId,
      resumable: true,
      supportsPause: true,
      bytes,
      total,
      pct,
      createdAt: cp.updatedAtMs || Date.now(),
      items: [{ name, isDir: false, state: 'paused' }],
      current: name,
    }));
    added += 1;
  }
  return added;
}

/// sftp:progress 事件按 taskId 归属到任务;找到返回 true。
/// 单文件事件带 bytes/total 及阶段 phase(preparing/transferring/stalled/retrying/restarting);
/// 批量下载另带 taskBytes/filesDone(本次 downloadTree 内累计)。
export function taskProgressFromEvent(evt) {
  const t = evt.taskId ? findTask(evt.taskId) : null;
  if (!t) return false;
  if (!isLiveRunning(t) && t.stage !== 'waiting') return true; // 迟到进度不影响终态/暂停态
  if (typeof evt.pct === 'number') t.pct = evt.pct;
  if (evt.name) t.current = evt.name;
  if (evt.error) t.lastFailure = `${evt.name || ''}: ${evt.error}`;
  const phase = evt.phase;
  if (phase === 'preparing') {
    t.stage = 'preparing';
    t.stalledMs = 0;
  } else if (phase === 'stalled') {
    t.stage = 'stalled';
    t.stalledMs = typeof evt.stalledMs === 'number' ? evt.stalledMs : t.stalledMs;
  } else if (phase === 'retrying') {
    t.stage = 'retrying';
    t.stalledMs = 0;
    t.retryAttempt = evt.attempt || t.retryAttempt;
    t.retryMaxAttempts = evt.maxAttempts || t.retryMaxAttempts || 3;
    t.retryInMs = evt.retryInMs || 0;
    t.retryReason = evt.reason || '';
    t.samples = [];
  } else if (phase === 'restarting') {
    t.stage = 'transferring';
    t.stalledMs = 0;
    t.retryAttempt = 0;
    t.statusNote = evt.note || '远端文件已变化，从头重新下载';
    t.bytes = 0;
    t.pct = 0;
    t.checkpointId = '';
    t.resumable = false;
    t.samples = [];
  } else if (phase === 'transferring'
    || (!phase && t.stage === 'preparing' && (typeof evt.bytes === 'number' || typeof evt.taskBytes === 'number'))) {
    t.stage = 'transferring';
    t.stalledMs = 0;
    t.retryAttempt = 0;
  }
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
      if (typeof evt.total === 'number' && evt.total > 0) t.total = evt.total;
    }
  }
  if (typeof evt.resumedFrom === 'number') {
    // 断点续传起跑基线：从续传偏移开始采样，避免把历史已传字节算成瞬时超大速度。
    t.samples = [[Date.now(), evt.resumedFrom]];
  } else if (phase !== 'stalled' && phase !== 'retrying' && phase !== 'preparing' && phase !== 'restarting'
    && (typeof evt.bytes === 'number' || typeof evt.taskBytes === 'number')) {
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
    // 已经进入终态并被历史裁剪/手动清除的任务不得被迟到或重复事件复活
    if (recentTerminalTaskIds.has(v.taskId)) return;
    if (v.batchId && inFlightCopySubmits.get(v.batchId)?.terminal) return;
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
  if (v.batchId && !t.batchId) t.batchId = v.batchId;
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
  if (!t || isTerminal(t)) return;
  const conflict = { ...evt };
  t.conflict = conflict;
  t.stage = 'waiting';
  const existingIdx = findPendingConflictIndex(t.taskId, conflict.conflictId);
  if (existingIdx >= 0) {
    pendingConflicts[existingIdx] = { task: t, conflict };
    for (let i = pendingConflicts.length - 1; i >= 0; i--) {
      if (i === existingIdx) continue;
      const entry = pendingConflicts[i];
      if ((entry.task?.taskId || entry.conflict?.taskId) === t.taskId) {
        pendingConflicts.splice(i, 1);
      }
    }
  } else {
    removePendingConflictsForTask(t.taskId);
    pendingConflicts.push({ task: t, conflict });
  }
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
  if (isTerminal(task)) {
    clearPendingConflictsForTask(task.taskId);
    renderNow();
    setTimeout(showNextConflict, 0);
    return;
  }
  if (!isCurrentConflict(task, conflict)) {
    const staleIdx = findPendingConflictIndex(task.taskId, conflict.conflictId);
    if (staleIdx >= 0) pendingConflicts.splice(staleIdx, 1);
    renderNow();
    setTimeout(showNextConflict, 0);
    return;
  }
  conflictOpen = true;
  let shouldAdvance = false;
  try {
    const kindScope = conflict.kindScope || (conflict.srcKind === 'dir' ? 'dirs' : 'files');
    const mismatch = conflict.srcKind !== conflict.dstKind;
    const dstDir = conflict.dstPath
      ? (remoteParentDir(conflict.dstPath) || conflict.dstDir || task.dstDir)
      : (conflict.dstDir || task.dstDir);
    const conflictName = (conflict.dstPath && (!conflict.name || conflict.name.includes('/')))
      ? (remoteBaseName(conflict.dstPath) || conflict.name)
      : conflict.name;
    const message =
      `目标 ${conflict.dstLabel || task.dstLabel} 的 ${dstDir} 中已存在「${conflictName}」` +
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
    if (isTerminal(task)) {
      clearPendingConflictsForTask(task.taskId);
      shouldAdvance = true;
      return;
    }
    if (!isCurrentConflict(task, conflict)) {
      const staleIdx = findPendingConflictIndex(task.taskId, conflict.conflictId);
      if (staleIdx >= 0) pendingConflicts.splice(staleIdx, 1);
      shouldAdvance = true;
      return;
    }
    try {
      await api('transfer:resolve', {
        taskId: task.taskId,
        conflictId: conflict.conflictId,
        decision: { policy, applyToAll },
      });
      if (isTerminal(task)) {
        clearPendingConflictsForTask(task.taskId);
      } else {
        const idx = findPendingConflictIndex(task.taskId, conflict.conflictId);
        if (idx >= 0) pendingConflicts.splice(idx, 1);
        if (task.conflict?.conflictId === conflict.conflictId) {
          const nextForTask = pendingConflicts.find(
            (c) => (c.task?.taskId || c.conflict?.taskId) === task.taskId,
          );
          task.conflict = nextForTask ? nextForTask.conflict : null;
        }
      }
      shouldAdvance = true;
    } catch (e) {
      if (isTerminal(task)) {
        clearPendingConflictsForTask(task.taskId);
        shouldAdvance = true;
      } else if (isCurrentConflict(task, conflict)) {
        task.conflict = task.conflict || conflict;
        if (findPendingConflictIndex(task.taskId, conflict.conflictId) < 0) {
          pendingConflicts.push({ task, conflict });
        }
      } else {
        const staleIdx = findPendingConflictIndex(task.taskId, conflict.conflictId);
        if (staleIdx >= 0) pendingConflicts.splice(staleIdx, 1);
        shouldAdvance = true;
      }
      toast('冲突决策失败:' + (e?.message || String(e)), 'error');
    }
  } finally {
    conflictOpen = false;
    renderNow();
    if (shouldAdvance) setTimeout(showNextConflict, 0);
  }
}

/* ---------------- 任务中心 UI ---------------- */
