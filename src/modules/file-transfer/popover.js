import { $, api, askConfirm, toast } from '../core.js';
import { setFoldOpen } from '../core/motion.js';
import { closeOverlay, openOverlay } from '../overlay-manager.js';
import { icon } from '../../shared/icons.js';
import { fmtClock, fmtDuration, fmtSize, fmtSpeed, rateOf, remainingMs } from '../../shared/format.js';
import { popupPosition } from '../interaction.js';
import {
  getTransferActions, isTaskOpBusy, releaseTaskOp, tryAcquireTaskOp,
} from './actions.js';
import {
  STAGE_ICON, STAGE_TEXT, VERB, activeCount, conflictOpen, findTask, isTerminal,
  openConflictDialog, openLocalPath, pendingConflicts, revealLastDownload, revealLocalPath, tasks,
} from './store.js';

const isLiveRunning = (t) => !isTerminal(t) && t.stage !== 'paused';

let taskPopoverOpen = false;
/// taskId → 行元素。行按任务复用、原地更新:进度每 0.5s 一次,整表重建会在
/// 按下与松开之间换掉按钮,点击丢失。
const rowEls = new Map();
let renderTimer = null;
let ticker = null;

/// 进度类更新合并到 150ms 一次;结构变化(建条、终态、清除)直接 renderTaskCenter。
export function scheduleRender() {
  if (renderTimer) return;
  renderTimer = setTimeout(() => {
    renderTimer = null;
    renderTaskCenter({ badgeOnly: !taskPopoverOpen });
  }, 150);
}

/// 浮层打开且有活跃运行任务时每秒刷新:没有新数据时速度要能消失;paused 不驱动空转定时器。
function syncTicker() {
  const want = taskPopoverOpen && tasks.some((t) => isLiveRunning(t));
  if (want && !ticker) ticker = setInterval(renderTaskCenter, 1000);
  else if (!want && ticker) {
    clearInterval(ticker);
    ticker = null;
  }
}

let taskAnchorEl = null;
let positionRaf = null;

function cancelPositionRaf() {
  if (positionRaf != null) {
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(positionRaf);
    positionRaf = null;
  }
}

/// 浮层挂 body + fixed 定位:以触发它的入口钮(#rail-transfers,左轨底部唯一入口)
/// 为锚,空间不足时 popupPosition 自动翻到上方。
function positionTaskPopover() {
  const pop = $('#file-task-popover');
  const railBtn = $('#rail-transfers');
  const anchorEl = (taskAnchorEl && !taskAnchorEl.classList.contains('hidden') && taskAnchorEl.offsetParent)
    ? taskAnchorEl
    : railBtn;
  if (!pop || !anchorEl || pop.classList.contains('hidden')) return;
  const anchor = anchorEl.getBoundingClientRect();
  const size = { width: pop.offsetWidth, height: pop.offsetHeight };
  const position = popupPosition(anchor, size, { width: window.innerWidth, height: window.innerHeight });
  const nextLeft = `${position.left}px`;
  const nextTop = `${position.top}px`;
  if (pop.style.left !== nextLeft) pop.style.left = nextLeft;
  if (pop.style.top !== nextTop) pop.style.top = nextTop;
}

function schedulePositionTaskPopover() {
  cancelPositionRaf();
  if (typeof requestAnimationFrame !== 'function') return;
  positionRaf = requestAnimationFrame(() => {
    positionRaf = null;
    positionTaskPopover();
  });
}

const baseName = (p) => String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || String(p || '');
const dirOf = (p) => String(p || '').replace(/[\\/][^\\/]*$/, '') || String(p || '');

/// 多文件任务(批量下载、多文件上传、目录或多项复制)事先不知道总量:
/// 显示文件数与当前文件,不显示进度条和剩余时间。
function isMulti(t) {
  if (t.kind === 'download') return !t.localPath;
  return t.items.length > 1 || !!t.items[0]?.isDir;
}

/// 3 秒没有新数据就不显示速度:卡住的传输不能一直挂着旧速度。
function liveRate(t, now = Date.now()) {
  const last = t.samples[t.samples.length - 1];
  if (!last || now - last[0] > 3000) return 0;
  return rateOf(t.samples);
}

function barPercent(t) {
  if (isMulti(t) || !(t.total > 0)) return null;
  if (t.stage === 'paused') return Math.min(100, Math.floor((t.bytes * 100) / t.total));
  if ((t.stage === 'failed' || t.stage === 'interrupted') && (t.checkpointId || t.bytes > 0)) {
    return Math.min(100, Math.floor((t.bytes * 100) / t.total));
  }
  if (isTerminal(t)) return null;
  return Math.min(100, Math.floor((t.bytes * 100) / t.total));
}

/// 下载落点:单文件 = 文件本身(在文件夹中选中),批量 = 目标根目录(直接打开)。
/// 只有确实写出了内容的下载才给入口。
function downloadLocation(t) {
  if (t.kind !== 'download') return null;
  if (t.localPath) return t.stage === 'done' ? { path: t.localPath, isDir: false } : null;
  if (t.localRoot && t.files.done > 0 && isTerminal(t)) return { path: t.localRoot, isDir: true };
  return null;
}

function progressText(t) {
  if (t.stage === 'waiting') return `「${t.conflict?.name || '同名项'}」有冲突,点击此行处理`;
  if (t.userCancelled || t.stage === 'cancelling') return '正在取消…';
  if (t.pauseRequested) return '正在暂停并保存断点…';
  if (t.stage === 'queued') return '排队中';
  if (t.stage === 'preparing') return '准备中…';
  if (t.stage === 'paused') {
    const parts = ['已暂停'];
    if (t.total > 0) parts.push(`${fmtSize(t.bytes)} / ${fmtSize(t.total)}`);
    else if (t.bytes > 0) parts.push(fmtSize(t.bytes));
    if (t.resumable && t.checkpointId) parts.push('已保留断点');
    return parts.join(' · ');
  }
  if (t.stage === 'stalled') {
    const secs = Math.max(1, Math.round((t.stalledMs || 0) / 1000));
    const parts = [`网络停滞（已等待 ${secs} 秒）`];
    if (t.total > 0) parts.push(`${fmtSize(t.bytes)} / ${fmtSize(t.total)}`);
    else if (t.bytes > 0) parts.push(fmtSize(t.bytes));
    return parts.join(' · ');
  }
  if (t.stage === 'retrying') {
    const parts = [`网络抖动，正在重试 (${t.retryAttempt || 1}/${t.retryMaxAttempts || 3})…`];
    if (t.total > 0) parts.push(`${fmtSize(t.bytes)} / ${fmtSize(t.total)}`);
    else if (t.bytes > 0) parts.push(fmtSize(t.bytes));
    return parts.join(' · ');
  }
  const rate = liveRate(t);
  const parts = [];
  if (isMulti(t)) {
    const done = t.kind === 'download' ? t.filesDone : t.files.done;
    const of = t.kind === 'upload' ? `/${t.items.length}` : '';
    parts.push(`已${VERB[t.kind] || '传输'} ${done}${of} 个文件`);
    if (t.bytes > 0) parts.push(fmtSize(t.bytes));
    if (rate) parts.push(fmtSpeed(rate));
    if (t.current) parts.push('当前 ' + t.current);
  } else {
    if (t.total > 0) parts.push(`${fmtSize(t.bytes)} / ${fmtSize(t.total)}`);
    else if (t.bytes > 0) parts.push(fmtSize(t.bytes));
    if (rate) parts.push(fmtSpeed(rate));
    const eta = remainingMs(t.bytes, t.total, rate);
    if (eta != null) parts.push('剩余 ' + fmtDuration(eta));
    if (t.statusNote) parts.push(t.statusNote);
  }
  return parts.join(' · ') || '准备中…';
}

function placeText(t) {
  if (t.kind === 'download') {
    const dir = t.localPath ? dirOf(t.localPath) : t.localRoot;
    return dir ? '位于 ' + baseName(dir) : '';
  }
  return t.dstDir ? '→ ' + t.dstDir : '';
}

function summaryText(t) {
  if (t.stage === 'failed' || t.stage === 'interrupted') {
    const msg = t.error || t.lastFailure || STAGE_TEXT[t.stage];
    if (t.resumable && t.checkpointId && t.bytes > 0) {
      return `已保留断点 ${fmtSize(t.bytes)} · ${msg}`;
    }
    return msg;
  }
  const parts = [];
  if (t.stage === 'cancelled') parts.push('已取消');
  if (isMulti(t)) {
    parts.push(`${t.files.done} 个文件`);
    if (t.files.skipped) parts.push(`跳过 ${t.files.skipped}`);
    if (t.files.failed) parts.push(`失败 ${t.files.failed}`);
  }
  if (t.bytes > 0) parts.push(fmtSize(t.bytes));
  if (t.stage !== 'cancelled' && t.finishedAt) {
    parts.push('用时 ' + fmtDuration(t.finishedAt - t.createdAt), fmtClock(t.finishedAt) + ' 完成');
  }
  const place = placeText(t);
  if (place && t.stage !== 'cancelled') parts.push(place);
  const why = t.error || t.lastFailure;
  if (why && t.stage !== 'done') parts.push(why);
  return parts.join(' · ');
}

/// 信息行的悬停提示:完整信息 + 完整本地/目标路径(信息行本身会被省略号截断)。
function infoTitle(t, text) {
  const lines = [text];
  if (t.kind === 'download' && (t.localPath || t.localRoot)) lines.push('本地:' + (t.localPath || t.localRoot));
  else if (t.stage === 'waiting' && t.conflict?.dstPath) lines.push('目标:' + t.conflict.dstPath);
  else if (t.dstDir) lines.push('目标:' + t.dstDir);
  return lines.join('\n');
}

function canRetryTask(t) {
  if (t.kind === 'download') return !!(t.localPath || t.retry);
  if (t.kind === 'upload') return !!t.retry;
  if (t.kind === 'copy') return !!t.retry;
  return false;
}

function taskActions(t) {
  if (isLiveRunning(t)) {
    const pending = t.userCancelled || t.stage === 'cancelling';
    const actions = [];
    if (t.kind === 'download' && t.localPath && !isMulti(t) && t.supportsPause) {
      const pauseDisabled = pending || t.pauseRequested || t.stage === 'preparing';
      actions.push({
        action: 'pause',
        glyph: 'pause',
        title: t.pauseRequested ? '正在暂停…' : '暂停并保留断点',
        disabled: pauseDisabled,
      });
    }
    actions.push({ action: 'cancel', glyph: 'stop', title: pending ? '正在取消…' : '取消此任务', disabled: pending });
    return actions;
  }
  if (t.stage === 'paused') {
    return [
      { action: 'resume', glyph: 'play', title: '从断点继续下载' },
      { action: 'retry', glyph: 'rotate', title: '放弃断点并从头重新下载' },
      { action: 'clear', glyph: 'x', title: '清除记录并清理断点临时文件' },
    ];
  }
  const actions = [];
  if (t.stage === 'failed' || t.stage === 'interrupted') {
    if (t.kind === 'download' && t.localPath && t.resumable && t.checkpointId) {
      actions.push({ action: 'resume', glyph: 'play', title: '从断点继续下载' });
      actions.push({ action: 'retry', glyph: 'rotate', title: '放弃断点并从头重新下载' });
    } else if (canRetryTask(t)) {
      actions.push({ action: 'retry', glyph: 'rotate', title: '重试此任务' });
    }
  }
  const loc = downloadLocation(t);
  if (loc?.isDir) actions.push({ action: 'reveal', glyph: 'folderOpen', title: '打开文件夹' });
  else if (loc) {
    actions.push({ action: 'reveal', glyph: 'folderOpen', title: '在文件夹中显示' });
    actions.push({ action: 'open', glyph: 'externalLink', title: '打开文件' });
  }
  actions.push({
    action: 'clear',
    glyph: 'x',
    title: t.checkpointId ? '清除记录并清理断点临时文件' : '清除此任务记录',
  });
  return actions;
}

async function discardCheckpointOrWarn(t, expectedCheckpointId) {
  const cpId = expectedCheckpointId || t?.checkpointId;
  if (!cpId) return true;
  try {
    await api('sftp:discardCheckpoint', { checkpointId: cpId });
    if (t.checkpointId === cpId) {
      t.checkpointId = '';
      t.resumable = false;
    }
    return true;
  } catch (err) {
    toast('清理断点失败:' + (err?.message || String(err)), 'error');
    return false;
  }
}

async function runTaskAction(taskId, action) {
  const t = findTask(taskId);
  if (!t) return;
  if (action === 'clear') {
    if (isLiveRunning(t) || !tryAcquireTaskOp(t.taskId)) return;
    try {
      const cpId = t.checkpointId;
      if (cpId) {
        const ok = await discardCheckpointOrWarn(t, cpId);
        if (!ok) {
          renderTaskCenter();
          return;
        }
      }
      if (findTask(taskId) !== t || isLiveRunning(t)) return;
      const idx = tasks.indexOf(t);
      if (idx >= 0) tasks.splice(idx, 1);
      renderTaskCenter();
    } finally {
      releaseTaskOp(t.taskId);
    }
    return;
  }
  if (action === 'pause') {
    if (!isLiveRunning(t) || t.userCancelled || t.pauseRequested) return;
    t.pauseRequested = true;
    renderTaskCenter();
    try {
      await api('sftp:cancel', { taskId: t.taskId, keepPart: true });
    } catch (err) {
      t.pauseRequested = false;
      renderTaskCenter();
      toast('暂停失败:' + err.message, 'error');
    }
    return;
  }
  if (action === 'cancel') {
    if (t.userCancelled || isTerminal(t) || t.stage === 'paused') return;
    // 先置位:上传/批量下载在文件边界检查它,哪怕此刻没有在途请求可中止
    t.userCancelled = true;
    renderTaskCenter();
    try {
      if (t.kind === 'copy') await api('transfer:cancel', { taskId: t.taskId });
      else await api('sftp:cancel', { taskId: t.taskId, keepPart: false });
    } catch (err) {
      toast('取消失败:' + err.message, 'error');
    }
    return;
  }
  if (action === 'resume') {
    if (isLiveRunning(t) || isTaskOpBusy(t.taskId)) return;
    const handlers = getTransferActions();
    if (typeof handlers.resumeDownload === 'function') {
      await handlers.resumeDownload(t);
    }
    return;
  }
  if (action === 'retry') {
    if (isLiveRunning(t) || isTaskOpBusy(t.taskId)) return;
    const handlers = getTransferActions();
    if (t.kind === 'download' && t.localPath) {
      if (!tryAcquireTaskOp(t.taskId)) return;
      try {
        const cpId = t.checkpointId;
        if (cpId) {
          const ok = await discardCheckpointOrWarn(t, cpId);
          if (!ok) {
            renderTaskCenter();
            return;
          }
        }
        if (findTask(taskId) !== t || isLiveRunning(t)) return;
        if (typeof handlers.retryDownload === 'function') {
          await handlers.retryDownload(t, { alreadyLocked: true });
        }
      } finally {
        releaseTaskOp(t.taskId);
      }
      return;
    }
    if (t.kind === 'download' && t.retry && typeof handlers.retryTreeDownload === 'function') {
      await handlers.retryTreeDownload(t);
      return;
    }
    if (t.kind === 'upload' && t.retry && typeof handlers.retryUpload === 'function') {
      await handlers.retryUpload(t);
      return;
    }
    if (t.kind === 'copy' && t.retry && typeof handlers.retryCopy === 'function') {
      await handlers.retryCopy(t.retry);
      return;
    }
    return;
  }
  const loc = downloadLocation(t);
  if (!loc) return;
  if (action === 'open' || loc.isDir) await openLocalPath(loc.path);
  else await revealLocalPath(loc.path);
}

const NON_TERMINAL_STAGES = new Set(['preparing', 'queued', 'transferring', 'stalled', 'retrying', 'waiting', 'cancelling']);
const SETTLE_STAGES = new Set(['done', 'done-partial', 'partial', 'failed', 'interrupted']);

function buildDetailRows(t) {
  const rows = [];
  const itemNames = Array.isArray(t.items) && t.items.length
    ? t.items.map((it) => it?.name).filter(Boolean).join(', ')
    : '';
  if (t.kind === 'download') {
    const remote = t.remotePath || t.srcDir || itemNames;
    const local = t.localPath || t.localRoot || '';
    if (remote) rows.push(['远端路径', remote]);
    if (local) rows.push(['本地路径', local]);
  } else if (t.kind === 'upload') {
    const src = t.localPath || t.srcDir || itemNames;
    const dst = t.dstDir || t.remotePath || '';
    if (src) rows.push([t.localPath || t.srcDir ? '本地路径' : '上传条目', src]);
    if (dst) rows.push(['远端路径', dst]);
  } else {
    const src = t.srcDir || t.remotePath || itemNames;
    const dst = t.dstDir || t.localPath || t.localRoot || '';
    if (src) rows.push(['源路径', src]);
    if (dst) rows.push(['目标路径', dst]);
  }
  const f = t.files || {};
  const done = (!isTerminal(t) && t.kind === 'download' && isMulti(t)) ? (t.filesDone || 0) : (f.done || 0);
  const totalItems = Array.isArray(t.items) ? t.items.length : 0;
  const hasDir = Array.isArray(t.items) && t.items.some((it) => it?.isDir);
  if (done || f.skipped || f.failed || f.cancelled || totalItems) {
    const count = totalItems > 0 && !hasDir && done <= totalItems ? `${done}/${totalItems}` : String(done);
    const fp = [`完成 ${count}`];
    if (f.skipped) fp.push(`跳过 ${f.skipped}`);
    if (f.failed) fp.push(`失败 ${f.failed}`);
    if (f.cancelled) fp.push(`取消 ${f.cancelled}`);
    rows.push(['文件', fp.join(' · ')]);
  }
  const sizeStr = t.total > 0 ? `${fmtSize(t.bytes)} / ${fmtSize(t.total)}` : (fmtSize(t.bytes) || '0 B');
  const rate = isTerminal(t)
    ? (t.bytes > 0 && t.finishedAt > t.createdAt ? (t.bytes * 1000) / Math.max(100, t.finishedAt - t.createdAt) : 0)
    : liveRate(t);
  const speedStr = fmtSpeed(rate);
  rows.push(['传输', speedStr ? `${sizeStr} · ${isTerminal(t) ? '均速 ' : ''}${speedStr}` : sizeStr]);
  if (t.createdAt) {
    const endAt = t.finishedAt || Date.now();
    const dur = fmtDuration(Math.max(0, endAt - t.createdAt));
    const span = t.finishedAt
      ? `${dur} (${fmtClock(t.createdAt)} → ${fmtClock(t.finishedAt)})`
      : `${dur} (始于 ${fmtClock(t.createdAt)})`;
    rows.push(['耗时', span]);
  }
  const err = t.error || t.lastFailure;
  if (t.resumable && t.checkpointId) {
    const bp = t.total > 0 ? `${fmtSize(t.bytes)} / ${fmtSize(t.total)}（可断点续传）` : `${fmtSize(t.bytes)}（可断点续传）`;
    rows.push(['断点', bp]);
  }
  if (t.retryAttempt > 0) {
    rows.push(['重试', `第 ${t.retryAttempt}/${t.retryMaxAttempts || 3} 次${t.retryReason ? ` (${t.retryReason})` : ''}`]);
  }
  if (err) rows.push(['错误', err, 'is-error']);
  if (t.rawError && t.rawError !== err) rows.push(['详情', t.rawError, 'is-error']);
  return rows;
}

function updateTaskDetail(r, t) {
  const rows = buildDetailRows(t);
  const key = rows.map((x) => x.join('\x1f')).join('\x1e');
  if (key === r.detailKey) return;
  r.detailKey = key;
  r.detailBody.innerHTML = '';
  for (const [k, v, tone] of rows) {
    const item = document.createElement('div');
    item.className = tone ? `fp-task-kv ${tone}` : 'fp-task-kv';
    const kEl = document.createElement('span');
    kEl.className = 'fp-task-kv-k';
    kEl.textContent = k;
    const vEl = document.createElement('span');
    vEl.className = 'fp-task-kv-v';
    vEl.textContent = v;
    vEl.title = v;
    item.append(kEl, vEl);
    r.detailBody.appendChild(item);
  }
}

function createTaskRow(taskId) {
  const el = (tag, cls) => {
    const node = document.createElement(tag);
    node.className = cls;
    return node;
  };
  const row = el('div', 'fp-task');
  row.dataset.taskId = taskId;
  const head = el('div', 'fp-task-head');
  const dot = el('span', 'fp-task-dot');
  const label = el('span', 'fp-task-label');
  const actions = el('span', 'fp-task-actions');
  const expandBtn = el('button', 'btn icon fp-task-btn fp-task-expand');
  expandBtn.type = 'button';
  expandBtn.setAttribute('aria-expanded', 'false');
  expandBtn.setAttribute('aria-label', '展开传输详情');
  expandBtn.title = '展开传输详情';
  expandBtn.innerHTML = icon('chevronDown');
  head.append(dot, label, actions, expandBtn);
  const bar = el('div', 'fp-task-bar hidden');
  const fill = el('i', '');
  bar.appendChild(fill);
  const info = el('div', 'fp-task-info muted');
  const detail = el('div', 'fp-task-detail nb-fold');
  const detailInner = el('div', 'nb-fold-inner');
  const detailBody = el('div', 'fp-task-detail-body');
  detailInner.appendChild(detailBody);
  detail.appendChild(detailInner);
  setFoldOpen(detail, false);
  row.append(head, bar, info, detail);
  const rec = {
    row, dot, label, actions, expandBtn, bar, fill, info, detail, detailInner, detailBody,
    stage: null, settled: false, expanded: false, actionKey: '', detailKey: '',
  };
  expandBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    rec.expanded = !rec.expanded;
    if (rec.expanded) {
      const cur = findTask(taskId);
      if (cur) updateTaskDetail(rec, cur);
    }
    setFoldOpen(detail, rec.expanded);
    expandBtn.setAttribute('aria-expanded', rec.expanded ? 'true' : 'false');
    const tip = rec.expanded ? '收起传输详情' : '展开传输详情';
    expandBtn.setAttribute('aria-label', tip);
    expandBtn.title = tip;
    positionTaskPopover();
    schedulePositionTaskPopover();
  });
  // 整行点击只用于打开待处理的冲突;取消只走 ⏹
  row.addEventListener('click', () => {
    const t = findTask(taskId);
    const pending = t && pendingConflicts.find(
      (c) => c.task === t || c.task?.taskId === taskId || c.conflict?.taskId === taskId,
    );
    if (pending && !conflictOpen) openConflictDialog(pending.task, pending.conflict);
  });
  return rec;
}

function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

function updateTaskRow(r, t) {
  if (r.stage !== t.stage) {
    const prevStage = r.stage;
    const si = STAGE_ICON[t.stage] || { glyph: 'circleDot', cls: 'muted' };
    const shouldSettle = !r.settled && NON_TERMINAL_STAGES.has(prevStage) && SETTLE_STAGES.has(t.stage);
    if (shouldSettle) r.settled = true;
    r.dot.className = 'fp-task-dot ' + si.cls + (shouldSettle ? ' is-settled' : '');
    r.dot.innerHTML = icon(si.glyph);
    r.dot.title = STAGE_TEXT[t.stage] || t.stage;
    r.stage = t.stage;
  }
  setText(r.label, t.label);
  r.label.title = t.label;
  const conflict = t.stage === 'waiting' && pendingConflicts.some(
    (c) => c.task === t || c.task?.taskId === t.taskId || c.conflict?.taskId === t.taskId,
  );
  r.row.classList.toggle('has-conflict', conflict);
  r.row.classList.toggle('active', isLiveRunning(t));
  const pct = barPercent(t);
  r.bar.classList.toggle('hidden', pct == null);
  r.bar.classList.toggle('is-running', pct != null && (t.stage === 'transferring' || t.stage === 'preparing'));
  r.bar.classList.toggle('is-stalled', pct != null && t.stage === 'stalled');
  r.bar.classList.toggle('is-retrying', pct != null && t.stage === 'retrying');
  r.bar.classList.toggle('is-paused', pct != null && t.stage === 'paused');
  r.bar.classList.toggle('is-failed', pct != null && (t.stage === 'failed' || t.stage === 'interrupted'));
  if (pct != null) {
    const ratio = String(Math.max(0, Math.min(1, Number(pct) / 100)));
    if (typeof r.fill.style?.setProperty === 'function') r.fill.style.setProperty('--pct', ratio);
    else if (r.fill.style) r.fill.style['--pct'] = ratio;
    r.fill.dataset.pct = pct + '%';
  } else {
    if (typeof r.fill.style?.setProperty === 'function') r.fill.style.setProperty('--pct', '0');
    else if (r.fill.style) r.fill.style['--pct'] = '0';
    delete r.fill.dataset.pct;
  }
  const text = isTerminal(t) ? summaryText(t) : progressText(t);
  setText(r.info, text);
  r.info.title = infoTitle(t, text);
  if (r.expanded) updateTaskDetail(r, t);
  const actions = taskActions(t);
  const key = actions.map((a) => `${a.action}:${a.title}`).join('|');
  if (key === r.actionKey) {
    // 原位同步 disabled 状态而不重建按钮节点，避免按下与松开之间丢失点击。
    const btns = r.actions.children || [];
    for (let i = 0; i < actions.length; i++) {
      if (btns[i]) btns[i].disabled = !!actions[i].disabled;
    }
    return;
  }
  r.actionKey = key;
  r.actions.innerHTML = '';
  for (const a of actions) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `btn icon fp-task-btn fp-task-${a.action}`;
    b.dataset.action = a.action;
    b.title = a.title;
    b.setAttribute('aria-label', a.title);
    b.disabled = !!a.disabled;
    b.innerHTML = icon(a.glyph);
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      runTaskAction(t.taskId, a.action);
    });
    r.actions.appendChild(b);
  }
}

export function renderTaskCenter({ badgeOnly = false } = {}) {
  if (renderTimer) {
    clearTimeout(renderTimer);
    renderTimer = null;
  }
  const active = activeCount();
  const failed = tasks.filter((t) => ['failed', 'partial', 'interrupted'].includes(t.stage)).length;
  const warned = tasks.some((t) => ['stalled', 'retrying'].includes(t.stage));
  const total = active + failed;
  const tipText = failed
    ? `传输任务：${active} 进行中，${failed} 需要注意`
    : warned
      ? `传输任务：${active} 进行中（网络抖动/停滞）`
      : `传输任务：${active} 进行中`;
  // 左轨底部传输入口是唯一入口(状态栏那颗按钮已下线),徽标与提示只维护这一处
  const railBtn = $('#rail-transfers');
  const railTip = $('#rail-transfers-tip');
  const railBadge = $('#rail-transfer-badge');
  if (railBtn) {
    railBtn.classList.toggle('hidden', !tasks.length);
    railBtn.classList.toggle('attention', !!(failed || warned));
    railBtn.setAttribute('aria-label', tipText);
  }
  if (railTip) {
    railTip.hidden = !tasks.length;
    railTip.dataset.tip = tipText;
  }
  if (railBadge) {
    railBadge.textContent = String(total);
    railBadge.classList.toggle('hidden', !total);
  }
  const pop = $('#file-task-popover');
  if (pop) pop.classList.toggle('hidden', !taskPopoverOpen || !tasks.length);
  if (!taskPopoverOpen || !tasks.length) cancelPositionRaf();
  // 右下角「清除所有任务」:仅清除终态历史记录,保留活跃任务与待决冲突
  const clearAll = $('#btn-file-tasks-clear-all');
  const hasTerminal = tasks.some((t) => isTerminal(t));
  if (clearAll) clearAll.classList.toggle('hidden', !hasTerminal);
  syncTicker();
  const list = $('#file-task-list');
  if (!list) return;
  list.classList.toggle('hidden', !taskPopoverOpen);
  if (badgeOnly && !taskPopoverOpen) return;
  if (!tasks.length) {
    rowEls.clear();
    list.innerHTML = '<div class="fp-task-empty muted">暂无传输任务。跨主机复制、上传、下载都会出现在这里。</div>';
    return;
  }
  list.querySelector('.fp-task-empty')?.remove();
  const live = new Set(tasks.map((t) => t.taskId));
  for (const [id, r] of rowEls) {
    if (live.has(id)) continue;
    r.row.remove();
    rowEls.delete(id);
  }
  // 按任务顺序就位,已在正确位置的行不挪动
  let prev = null;
  for (const t of tasks) {
    let r = rowEls.get(t.taskId);
    if (!r) {
      r = createTaskRow(t.taskId);
      rowEls.set(t.taskId, r);
    }
    updateTaskRow(r, t);
    const slot = prev ? prev.nextSibling : list.firstChild;
    if (slot !== r.row) list.insertBefore(r.row, slot);
    prev = r.row;
  }
  // 任务事件会随时重渲染,浮层每次都重新贴住锚点(高度随内容变化)
  cancelPositionRaf();
  positionTaskPopover();
}

export function toggleTaskPopover(force) {
  const next = force === undefined ? !taskPopoverOpen : !!force;
  taskPopoverOpen = next;
  renderTaskCenter();
  const pop = $('#file-task-popover');
  if (taskPopoverOpen && tasks.length && pop) {
    openOverlay({
      id: 'file-task-popover',
      kind: 'popover',
      group: 'floating',
      el: pop,
      triggers: () => [$('#rail-transfers')].filter(Boolean),
      closeOnResize: false,
      onResize: positionTaskPopover,
      close: ({ focusTrigger } = {}) => {
        if (!taskPopoverOpen) return;
        taskPopoverOpen = false;
        renderTaskCenter();
        if (focusTrigger) (taskAnchorEl || $('#rail-transfers'))?.focus?.();
      },
    });
  } else {
    closeOverlay('file-task-popover');
  }
}

/* ---------------- 关闭连接前的确认 ---------------- */

/// 关闭会话/标签/断开前调用:相关传输任务需要用户确认中断。
/// 返回 true = 可以继续关闭。
export async function confirmTransferInterrupt(sessionIds) {
  const ids = (sessionIds || []).filter(Boolean);
  if (!ids.length) return true;
  let list = [];
  try { list = await api('transfer:activeFor', { sessionIds: ids }); } catch { return true; }
  if (!list.length) return true;
  const detail = list.map((t) => `${t.src?.label || '?'} → ${t.dst?.label || '?'}`).join('、');
  return askConfirm(
    `有 ${list.length} 个传输任务正在进行,关闭连接会中断它们:\n${detail}\n确定继续?`,
    { title: '传输进行中', okText: '中断任务并继续' },
  );
}

/* ---------------- 内部拖拽(应用内令牌) ---------------- */

/* ---------------- 启动绑定(任务中心) ---------------- */

export function bindTaskPopoverUi() {
  const pop = $('#file-task-popover');
  // fixed 定位的浮层必须挂在 body:留在 #statusbar 里会被它的 overflow-y:hidden 裁掉
  if (pop && pop.parentElement !== document.body) document.body.appendChild(pop);
  const railBtn = $('#rail-transfers');
  if (railBtn) railBtn.addEventListener('click', () => { taskAnchorEl = railBtn; toggleTaskPopover(); });
  const clearAll = $('#btn-file-tasks-clear-all');
  if (clearAll) {
    clearAll.addEventListener('click', async () => {
      // 只清已结束的历史记录:保留活跃任务、暂停任务、正在操作的任务与待决冲突。
      const candidates = tasks.filter((item) => isTerminal(item));
      for (const item of candidates) {
        if (!isTerminal(item) || !tryAcquireTaskOp(item.taskId)) continue;
        try {
          if (item.checkpointId) {
            const ok = await discardCheckpointOrWarn(item, item.checkpointId);
            if (!ok) continue;
          }
          if (!isTerminal(item)) continue;
          const curIdx = tasks.indexOf(item);
          if (curIdx >= 0) tasks.splice(curIdx, 1);
        } finally {
          releaseTaskOp(item.taskId);
        }
      }
      for (let i = pendingConflicts.length - 1; i >= 0; i--) {
        const entry = pendingConflicts[i];
        const entryTask = entry?.task || (entry?.conflict?.taskId ? findTask(entry.conflict.taskId) : null);
        if (!entryTask || isTerminal(entryTask) || !tasks.includes(entryTask)) {
          pendingConflicts.splice(i, 1);
        }
      }
      if (!tasks.length) closeOverlay('file-task-popover');
      renderTaskCenter();
    });
  }
  renderTaskCenter();
}
