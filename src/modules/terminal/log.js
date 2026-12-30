// 终端域子模块:log
import { $, api, state, toast } from '../core.js';
import { refreshCommandStates } from '../commands.js';
import { revealLocalPath } from '../file-transfer.js';
import { openCastPlayer } from '../cast-player.js';
import { fmtSize } from '../../shared/format.js';
import { hub } from './hub.js';

/// 待提示的保存结果(停止/关闭会话产生):延时合并,closeTab 一次关掉多个
/// 录制中的会话时只弹一条;单份带「在文件夹中显示」,多份带「打开录像文件夹」。
const pendingLogSaves = [];

let logSaveFlushTimer = null;

function flushLogSaves() {
  logSaveFlushTimer = null;
  const saved = pendingLogSaves.splice(0);
  if (!saved.length) return;
  if (saved.length === 1) {
    const { file, name, bytes } = saved[0];
    toast(`会话录制已保存：${name || file}（${fmtSize(bytes) || '0 B'}）`, 'success', {
      action: { label: '在文件夹中显示', run: () => revealLocalPath(file) },
    });
  } else {
    toast(`已保存 ${saved.length} 份会话录制`, 'success', { action: { label: '打开录像文件夹', run: openLogFolder } });
  }
}

export async function openLogFolder() {
  try {
    const r = await api('log:dir', {});
    await api('local:open', { path: r.dir });
  } catch (e) {
    toast('无法打开录像文件夹：' + (e?.message || e), 'error');
  }
}

/// 普通屏幕缓冲区的内容(逻辑行,isWrapped 拼回):手动开始记录时写入日志,
/// 只取普通屏幕 —— 全屏程序的内容本来就按"不记录"处理,已有内容也不例外。
function collectScreenLines(s) {
  const lines = [];
  try {
    const buf = s.term.buffer.normal;
    for (let i = 0; i < buf.length; i++) {
      const line = buf.getLine(i);
      if (!line) continue;
      const text = line.translateToString(true);
      if (line.isWrapped && lines.length) lines[lines.length - 1] += text;
      else lines.push(text);
    }
  } catch { /* 缓冲不可用时从空内容开始,不影响开始记录 */ }
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines.slice(-5000);
}

function seqOf(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

/// 判断 log:start / log:stop / log:status 回包是否已过时:
/// - 带权威 seq 时以 seq 为准(更小 seq 或同 seq 不同文件视为过时);
/// - 无 seq 兼容路径下,若在途期间推进了权威 seq 或当前已切到另一份录制文件,则不得覆盖新录制。
function isStaleLogReply(s, r, reqSeq, reqFile, { matchFile = false } = {}) {
  const prevSeq = seqOf(s.logSeq);
  const respSeq = seqOf(r?.seq);
  const respFile = r?.file || null;
  if (respSeq > 0) {
    if (respSeq < prevSeq) return true;
    if (respSeq === prevSeq && respFile && s.logFile && respFile !== s.logFile) return true;
    return false;
  }
  if (prevSeq > reqSeq) return true;
  if (matchFile && respFile && s.logFile && respFile !== s.logFile) return true;
  if (s.logFile && s.logFile !== reqFile && s.logFile !== respFile) return true;
  return false;
}

/// 开始一次「会话录制」。格式不再由调用方指定:一律沿用设置页当前的
/// settings.sessionLog.format(默认 cast 录像),后端是最终事实源并把结果回填。
async function startLogFor(s) {
  // 已有内容只对普通屏幕有效;全屏程序里开始录制 = 从退出全屏后开始
  const inAlt = !!s.inAltScreen;
  const includeScreen = !(state.settings && state.settings.sessionLog) || state.settings.sessionLog.includeScreen !== false;
  const payload = {
    sessionId: s.sessionId,
    hostLabel: `${s.host.name || s.host.host}`,
    altScreen: inAlt,
    // 真实几何写进 .cast 文件头:回放按录制时的列宽重放,后端缺省兜底 80x24
    cols: s.term?.cols || 80,
    rows: s.term?.rows || 24,
    preamble: !inAlt && includeScreen ? collectScreenLines(s) : [],
  };
  const reqSeq = seqOf(s.logSeq);
  const reqFile = s.logFile || null;
  const r = await api('log:start', payload);
  const format = (r && r.format) || 'cast';
  if (!isStaleLogReply(s, r, reqSeq, reqFile)) {
    const respSeq = seqOf(r?.seq);
    if (respSeq > seqOf(s.logSeq)) s.logSeq = respSeq;
    s.logActive = true;
    s.logFile = r.file;
    s.logFormat = format;
  }
  toast(`开始录制会话：${r.name || r.file || ''}`, 'success', {
    action: { label: '在文件夹中显示', run: () => revealLocalPath(r.file) },
  });
  return { file: r.file, name: r.name || '', format };
}

/// 停止该会话的录制并给出收尾提示。录像(.cast)单独给「立即回放」入口,
/// 不进汇总队列 —— 否则关标签时会被合并成「已保存 N 份」而丢掉回放入口。
async function stopLogFor(s, reason) {
  const reqSeq = seqOf(s.logSeq);
  const reqFile = s.logFile || null;
  const reqFormat = s.logFormat;
  const r = await api('log:stop', { sessionId: s.sessionId, reason });
  const format = (r && r.format) || reqFormat || 'cast';
  if (!isStaleLogReply(s, r, reqSeq, reqFile, { matchFile: true })) {
    const respSeq = seqOf(r?.seq);
    if (respSeq > seqOf(s.logSeq)) s.logSeq = respSeq;
    s.logActive = false;
    s.logFormat = format;
  }
  const file = (r && r.file) || null;
  if (!file) return { file: null, name: '', format };
  if (format === 'cast') {
    toast(`录像已保存：${r.name || file}`, 'success', {
      action: { label: '立即回放', run: () => openCastPlayer({ autoSelectPath: file }) },
    });
  } else {
    pendingLogSaves.push(r);
    if (!logSaveFlushTimer) logSaveFlushTimer = setTimeout(flushLogSaves, 200);
  }
  return { file, name: r.name || '', format };
}

/// 「会话录制」的唯一入口(session.record):录制中→停止,否则按设置页当前格式
/// 开始录制。cast 与 text/raw 只是同一动作的三种存储格式,不再有「日志在录所以
/// 拒绝录像」的第二入口与互斥报错。
export async function toggleSessionRecord(sessionId = state.activeId) {
  const s = state.sessions.get(sessionId);
  if (!s || s.logBusy) return null;
  // 开始仍要求已连接;停止不要求 —— 断开期间徽标是唯一的停止入口。
  if (!s.logActive && s.status !== 'connected') return toast('请先连接主机', 'error');
  s.logBusy = true;
  refreshCommandStates();
  try {
    if (s.logActive) return { ...(await stopLogFor(s, 'manual')), stopped: true };
    return { ...(await startLogFor(s)), started: true };
  } catch (e) {
    toast('会话录制操作失败：' + (e?.message || e), 'error');
    return null;
  } finally {
    s.logBusy = false;
    if (state.activeId === s.sessionId) hub.updateStatusbar(s);
    else refreshCommandStates();
  }
}

/// 停止该会话的日志(关闭会话/标签时调用)。不直接弹提示:结果进汇总队列,
/// 由 flushLogSaves 统一展示。停止失败不阻塞会话关闭,退出应用还有兜底收尾。
export async function stopSessionLog(sessionId) {
  const s = state.sessions.get(sessionId);
  if (!s || !s.logActive) return;
  const reqSeq = seqOf(s.logSeq);
  const reqFile = s.logFile || null;
  s.logActive = false;
  try {
    const r = await api('log:stop', { sessionId, reason: 'closed' });
    if (!isStaleLogReply(s, r, reqSeq, reqFile, { matchFile: true })) {
      const respSeq = seqOf(r?.seq);
      if (respSeq > seqOf(s.logSeq)) s.logSeq = respSeq;
      if (r && r.format) s.logFormat = r.format;
    }
    if (r && r.file) {
      pendingLogSaves.push(r);
      if (!logSaveFlushTimer) logSaveFlushTimer = setTimeout(flushLogSaves, 400);
    }
  } catch { /* 静默:会话关闭流程不应被日志收尾打断 */ }
}

export function loadSessionLogState(s) {
  const reqSeq = seqOf(s.logSeq);
  const reqFile = s.logFile || null;
  api('log:status', { sessionId: s.sessionId }).then((r) => {
    if (!r) return;
    if (isStaleLogReply(s, r, reqSeq, reqFile)) return;
    const respSeq = seqOf(r.seq);
    if (respSeq > seqOf(s.logSeq)) s.logSeq = respSeq;
    s.logActive = !!r.active;
    if (r.file) s.logFile = r.file;
    // 后端是格式的唯一事实源(cast 录像 / text / raw),徽标文案不随格式分叉
    if (r.format) s.logFormat = r.format;
    if (state.activeId === s.sessionId && state.sessions.get(s.sessionId) === s) hub.updateStatusbar(s);
  }).catch(() => {});
}

// 子模块调用表:注册本文件供其它子模块(与测试替身)调用的函数。
Object.assign(hub, {
  collectScreenLines,
  flushLogSaves,
  loadSessionLogState,
  openLogFolder,
  startLogFor,
  stopLogFor,
  stopSessionLog,
  toggleSessionRecord,
});
