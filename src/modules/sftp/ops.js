import { api, askConfirm, askConflict, askPrompt, copyText, showCtxMenu, state, toast } from '../core.js';
import { ctxSections } from '../../shared/menu-spec.js';
import { fmtSize } from '../../shared/format.js';
import { accelOf } from '../keymap.js';
import { classifyTransferError, isUncertainSftpError } from '../../shared/sftp-error.js';
import { openRemoteEditor } from '../remote-editor.js';
import {
  openLocalPath, registerUploadTask, registerDownloadTask, registerTreeDownloadTask,
  revealLocalPath, taskProgressFromEvent, submitCopyTask,
} from '../file-transfer.js';
import { getTransferActions, releaseTaskOp, tryAcquireTaskOp } from '../file-transfer/actions.js';
import {
  allFilePanes, findFilePane, focusedFilePane, formatModeOctal, isFilePaneCurrent,
  lastCtxPos, noteCtxPos, paneSession, paneSnapshot, q, remoteEntryPath,
  setFilePaneStatus, snapshotFileTarget, validEntryName,
} from './state.js';
import {
  focusFileList, selectedEntryObjects, selectAllEntries, viewDirSize,
} from './list.js';
import { loadFileDir } from './pane.js';

export function openFileCtxMenu(x, y, en, pane) {
  if (!pane) return;
  const connected = !!paneSession(pane) && !pane.loading && !!pane.cwd;
  const target = paneSnapshot(pane);
  const full = pane.cwd ? remoteEntryPath(pane.cwd, en.name) : en.name;
  noteCtxPos(x, y);
  const guarded = (run) => () => {
    if (!isFilePaneCurrent(target)) return toast('目录已切换,请重新选择目标', 'error');
    return run(pane);
  };
  // 右键已选中项时菜单作用于整个选中组(含右键这项);单选退化为旧行为
  const group = (pane.selectedNames || []).length > 1 && (pane.selectedNames || []).includes(en.name)
    ? selectedEntryObjects(pane)
    : null;
  const batchLabel = group ? `(${group.length} 项)` : '';
  const menuTargets = group || [en];
  const allDirs = menuTargets.length > 0 && menuTargets.every((x) => x.dir);
  // 统一 5 组顺序(空组省略):① 常用编辑 → ② 文件操作 → ③ 视图/选择 → ④ 复制/移动 → ⑤ 危险。
  showCtxMenu(x, y, ctxSections([
    // ① 常用编辑:单文件的「打开」首选在线编辑(改完回传远端);重命名对文件与目录都适用
    [
      ...(en.dir ? [] : [
        { label: '在线编辑', icon: 'fileEdit', tooltip: '在应用内打开并直接回写远端文件', keywords: ['edit', 'remote', 'bj', 'bianji'], disabled: !connected || !!group, run: guarded((p) => openRemoteOrEdit(en, p)) },
      ]),
      { label: '重命名…', icon: 'pencil', tooltip: '重命名这一项', keywords: ['rename', 'cmm', 'chongmingming'], disabled: !connected || !!group, run: guarded((p) => startRename(en, p)) },
    ],
    // ② 文件操作:打开/外部程序/下载/新建目录/权限
    [
      ...(en.dir ? [{ label: '打开目录', icon: 'folderOpen', tooltip: '进入这个目录', keywords: ['open','dir','dk','dakai'], disabled: !connected, run: guarded((p) => loadFileDir(p, full)) }] : []),
      ...(allDirs ? [{
        label: group ? `查看大小${batchLabel}` : '查看大小', icon: 'info',
        tooltip: '用 du 统计目录内文件占用的总字节数',
        keywords: ['size', 'du', 'dx', 'daxiao', 'chakan daxiao'],
        disabled: !connected,
        run: guarded((p) => Promise.all(menuTargets.map((dir) => viewDirSize(dir, p)))),
      }] : []),
      ...(en.dir ? [] : [{ label: '用系统程序打开', icon: 'externalLink', tooltip: '下载到临时目录后用系统默认程序打开', keywords: ['open with','external','xt','xitong'], disabled: !connected || !!group, run: guarded((p) => openRemoteEntry(en, p)) }]),
      { label: group ? `下载${batchLabel}…` : '下载…', icon: 'download', tooltip: '把选中的项下载到本地', keywords: ['download', 'xz', 'xiazai'], disabled: !connected, run: guarded((p) => downloadEntry(en, p, group)) },
      { label: '新建文件夹…', icon: 'folderPlus', tooltip: '在当前目录新建目录', keywords: ['new folder', 'mkdir', 'xjj', 'xinjian'], disabled: !connected, run: guarded((p) => startMkdir(p)) },
      ...(group || en.dir ? [] : [{ label: '权限…', icon: 'shield', tooltip: '修改这一项的权限位', keywords: ['chmod', 'permission', 'qx', 'quanxian'], disabled: !connected, run: guarded((p) => startChmod(en, p)) }]),
    ],
    // ③ 视图/选择:选区的整体操作
    [
      // 名称与键位同源:名称取 canonical(全选文件),键位进专用列(S4)
      ...(group ? [{ label: '全选文件', icon: 'checkSquare', key: accelOf('files.selectAll'), tooltip: '选中当前目录的全部项', keywords: ['select all', 'qx', 'quanxuan'], run: () => { selectAllEntries(pane); focusFileList(pane); } }] : []),
    ],
    // ④ 复制/移动:目标位置与文本引用
    [
      { label: group ? `复制到${batchLabel}…` : '复制到…', icon: 'copy', tooltip: '把选中的项复制到另一台主机或目录', keywords: ['copy to', 'move', 'fzd', 'fuzhi'], disabled: !connected, run: guarded((p) => copyEntriesToHost(group || [en], p)) },
      ...(group || en.dir ? [] : [{ label: '创建副本', icon: 'copyPlus', tooltip: '在同一目录复制出一份副本', keywords: ['duplicate', 'copy', 'fuben'], disabled: !connected, run: guarded((p) => duplicateEntry(en, p)) }]),
      { label: '复制名称', icon: 'clipboard', tooltip: '只复制文件名', keywords: ['copy name', 'mc', 'mingcheng'], run: () => { const names = group ? group.map((g) => g.name) : [en.name]; copyText(names.join('\n')).then((ok) => toast(ok ? `已复制 ${names.length} 个名称` : '复制失败', ok ? 'success' : 'error')); } },
      { label: '复制完整路径', icon: 'fileText', tooltip: '复制含目录的绝对路径', keywords: ['copy path', 'lj', 'lujing'], run: () => { const paths = group ? group.map((g) => remoteEntryPath(pane.cwd, g.name)) : [full]; copyText(paths.join('\n')).then((ok) => toast(ok ? `已复制 ${paths.length} 个路径` : '复制失败', ok ? 'success' : 'error')); } },
      // D2-1 入口 1：轻量引用到 AI 对话（只传路径 + 元信息，发送前绝不预读文件内容）
      { label: '引用到 AI 对话', icon: 'sparkles', tooltip: '把这些路径作为上下文带进 AI 对话', keywords: ['ai', 'reference', 'yy', 'yinyong'], disabled: !connected, run: guarded(async (p) => {
        const host = paneSession(p)?.host;
        if (!host) return toast('连接不可用，无法引用', 'error');
        // 走 entry.js 在启动时注册的引用桥（避免 sftp → ai-reference 的模块环）。
        const bridge = state.aiReference;
        if (!bridge?.paths) return toast('AI 助手未就绪，请稍后重试', 'error');
        const items = group || [en];
        await bridge.paths({
          host,
          paths: items.map((it) => ({
            path: remoteEntryPath(p.cwd, it.name),
            kind: it.dir ? 'dir' : 'file',
            size: it.size ?? null,
          })),
        });
      }) },
    ],
    // ⑤ 危险操作:删除置底
    [
      { label: group ? `删除${batchLabel}` : (en.dir ? '删除目录' : '删除文件'), icon: 'trash', danger: true, tooltip: '从远端删除,不可撤销', keywords: ['delete', 'remove', 'sc', 'shanchu'], disabled: !connected, run: guarded((p) => removeEntry(group || en, p)) },
    ],
  ]));
}

/* ---------------- 复制到…/创建副本 ---------------- */

/// 「复制到…」:目标按"已连接会话 + 目录"选择,跨主机/同主机换目录都可走。
export async function copyEntriesToHost(items, pane) {
  const sessions = [...state.sessions.values()].filter((s) => s.status === 'connected');
  if (!sessions.length) return toast('没有已连接会话', 'error');
  const pick = await new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const menu = sessions.map((s) => ({
      label: `${s.host.name} · ${s.host.username}@${s.host.host}:${s.host.port}`,
      checked: paneSession(pane)?.sessionId === s.sessionId,
      run: () => finish(s),
    }));
    menu.push('-');
    menu.push({ label: '取消', run: () => finish(null) });
    showCtxMenu(lastCtxPos.x, lastCtxPos.y, menu, {
      onClose: ({ selected } = {}) => { if (!selected) finish(null); },
    });
  });
  if (!pick) return;
  const srcSession = paneSession(pane);
  const sameSession = srcSession && pick.sessionId === srcSession.sessionId;
  const dstDir = await askPrompt(`复制 ${items.length} 项到 ${pick.host.name} 的哪个目录?`, {
    title: '复制到 ' + pick.host.name,
    okText: '复制',
    password: false,
    placeholder: pane.cwd || '/',
    validate: (v) => (v.trim().startsWith('/') ? null : '必须是绝对路径'),
  });
  if (!dstDir) return;
  if (sameSession && dstDir.trim() === pane.cwd) {
    return toast('源与目标目录相同;需要副本请用「创建副本」', 'error');
  }
  return submitCopyTask({
    srcSessionId: srcSession.sessionId,
    srcDir: pane.cwd,
    srcPaneId: pane.id,
    dstSessionId: pick.sessionId,
    dstDir: dstDir.trim(),
    dstPaneId: null,
    items: items.map((x) => ({ name: x.name, isDir: !!x.dir })),
  });
}

export async function duplicateEntry(en, pane) {
  // 同目录副本 = 复制任务,目标为同会话同目录,冲突策略自动重命名
  const s = paneSession(pane);
  if (!s) return toast('当前主机没有已连接的会话', 'error');
  return submitCopyTask({
    srcSessionId: s.sessionId,
    srcDir: pane.cwd,
    srcPaneId: pane.id,
    dstSessionId: s.sessionId,
    dstDir: pane.cwd,
    dstPaneId: pane.id,
    items: [{ name: en.name, isDir: !!en.dir }],
    autoRename: true,
  });
}

/* ---------------- 文件操作(快照语义) ---------------- */

function canonicalHostSummary(host) {
  if (!host || !host.host) return '';
  const port = Number.isFinite(Number(host.port)) && Number(host.port) > 0 ? Number(host.port) : 22;
  return `${host.username || ''}@${host.host}:${port}`;
}

function sessionMatchesHostSummary(session, hostSummary) {
  if (!session || session.status !== 'connected') return false;
  if (!hostSummary) return true;
  return canonicalHostSummary(session.host) === hostSummary;
}

function resolveLiveSessionId({ paneId, sessionId, hostId, hostSummary = '' }) {
  const pane = paneId ? findFilePane(paneId) : null;
  const fromPane = pane ? paneSession(pane) : null;
  if (fromPane?.sessionId) {
    const livePaneSess = state.sessions.get(fromPane.sessionId) || { ...fromPane, status: 'connected' };
    if (sessionMatchesHostSummary(livePaneSess, hostSummary)) return fromPane.sessionId;
  }
  const direct = sessionId ? state.sessions.get(sessionId) : null;
  if (direct && sessionMatchesHostSummary(direct, hostSummary)) return direct.sessionId;
  if (hostId) {
    for (const s of state.sessions.values()) {
      if (s.host?.id === hostId && sessionMatchesHostSummary(s, hostSummary)) return s.sessionId;
    }
  }
  if (hostSummary) {
    for (const s of state.sessions.values()) {
      if (sessionMatchesHostSummary(s, hostSummary)) return s.sessionId;
    }
  }
  return null;
}

const ACTIONABLE_DOWNLOAD_STAGES = new Set(['paused', 'failed', 'interrupted']);

function isLiveDownloadActionable(
  live,
  { expectedCheckpointId, requireCheckpoint = false, expectedAttemptGen = null } = {},
) {
  if (!live) return false;
  if (live.stage && !ACTIONABLE_DOWNLOAD_STAGES.has(live.stage)) return false;
  if (expectedAttemptGen != null && live.attemptGen !== expectedAttemptGen) return false;
  if (requireCheckpoint) {
    return !!expectedCheckpointId && live.checkpointId === expectedCheckpointId;
  }
  if (expectedAttemptGen != null && expectedCheckpointId !== undefined) {
    return (live.checkpointId || '') === (expectedCheckpointId || '');
  }
  if (expectedCheckpointId && live.checkpointId !== expectedCheckpointId) return false;
  return true;
}

async function runSingleFileDownload({
  paneId, sessionId, hostId, hostSummary = '', name, remotePath, localPath, target,
  existingTaskId = null, checkpointId = '', resetProgress = false, alreadyLocked = false,
  requireCheckpoint = false, expectedAttemptGen = null,
}) {
  if (requireCheckpoint && !checkpointId) return;
  const lockId = existingTaskId || null;
  let acquiredLockId = null;
  if (lockId && !alreadyLocked) {
    if (!tryAcquireTaskOp(lockId)) return;
    acquiredLockId = lockId;
  }
  try {
    // 持锁后复核实时任务行是否仍处于可操作态、尝试代次与断点精确匹配，防止过期 toast 把已完成/已推进任务误重启或清空新断点。
    if (existingTaskId) {
      const liveFinder = getTransferActions().findTask;
      if (typeof liveFinder === 'function') {
        const live = liveFinder(existingTaskId);
        if (!isLiveDownloadActionable(live, { expectedCheckpointId: checkpointId, requireCheckpoint, expectedAttemptGen })) {
          return;
        }
      }
    }
    const resolvedSessionId = existingTaskId
      ? resolveLiveSessionId({ paneId, sessionId, hostId, hostSummary })
      : sessionId;
    if (!resolvedSessionId) {
      toast(hostSummary ? `目标主机（${hostSummary}）未连接，请先连接原主机后再继续下载` : '当前主机未连接，请先重连后再继续下载', 'error');
      return;
    }
    const resolvedHost = state.sessions.get(resolvedSessionId)?.host;
    const effectiveSummary = hostSummary || canonicalHostSummary(resolvedHost);
    if (target) setFilePaneStatus(target, `下载 ${name}…`);
    const task = registerDownloadTask({
      paneId,
      sessionId: resolvedSessionId,
      hostId,
      hostSummary: effectiveSummary,
      name,
      remotePath,
      localPath,
      existingTaskId,
      resetProgress,
      supportsPause: true,
    });
    const attemptGen = (Number(task.task?.attemptGen) || 0) + 1;
    if (task.task) task.task.attemptGen = attemptGen;
    if (!acquiredLockId && !alreadyLocked) {
      if (!tryAcquireTaskOp(task.taskId)) return;
      acquiredLockId = task.taskId;
    }
    try {
      // 用户已通过系统另存对话框确认目标路径；后端先写独占临时文件并 flush 成功后才替换，
      // 取消或失败绝不破坏目标位置原有文件；resumable:true 在暂停/网络中断时安全保留断点。
      const payload = {
        sessionId: resolvedSessionId,
        remotePath,
        localPath,
        conflictPolicy: 'overwrite',
        taskId: task.taskId,
        resumable: true,
      };
      if (checkpointId) payload.checkpointId = checkpointId;
      const r = await api('sftp:download', payload);
      // 必须在 task.done(...) 之前显式分支处理 paused / cancelled / failed，防止把结构化失败信封误判为成功。
      if (r?.paused) {
        task.paused({ checkpointId: r.checkpointId, bytes: r.bytes, total: r.total });
        if (target) setFilePaneStatus(target, `已暂停下载 ${name}`);
        return;
      }
      if (r?.cancelled) {
        task.cancelled();
        if (target) setFilePaneStatus(target, `已取消下载 ${name}`);
        return;
      }
      if (r?.failed) {
        const info = classifyTransferError(r.error, r.errorCode);
        task.failed(info.summary, {
          rawError: r.error || info.detail,
          errorCode: info.code,
          resumable: !!r.resumable,
          checkpointId: r.checkpointId || '',
          bytes: r.bytes,
          total: r.total,
        });
        if (target) setFilePaneStatus(target, '下载失败:' + info.summary);
        if (r.resumable && r.checkpointId) {
          const expectedCpId = r.checkpointId;
          const bp = typeof r.bytes === 'number' && r.bytes > 0 ? `（已保留断点 ${fmtSize(r.bytes)}）` : '（已保留断点）';
          toast(`下载中断${bp}：${info.summary}`, 'error', {
            action: {
              label: '继续下载',
              run: () => resumeSingleDownloadTask(task.task, {
                expectedCheckpointId: expectedCpId,
                expectedAttemptGen: attemptGen,
                requireCheckpoint: true,
              }),
            },
          });
        } else {
          toast(`下载失败：${info.summary}`, 'error', {
            action: {
              label: '重试',
              run: () => retrySingleDownloadTask(task.task, {
                expectedCheckpointId: '',
                expectedAttemptGen: attemptGen,
              }),
            },
          });
        }
        return;
      }
      if (r?.conflict) {
        throw new Error('目标文件已存在，未覆盖');
      }
      if (r?.skipped) {
        task.done(0);
        if (target) setFilePaneStatus(target, `已跳过下载 ${name}`);
        return;
      }
      const savedPath = r?.localPath || localPath;
      task.done(r?.bytes, savedPath);
      if (target) setFilePaneStatus(target, `已保存到 ${savedPath}`);
      toast(`已下载 ${name}`, 'success', { action: { label: '在文件夹中显示', run: () => revealLocalPath(savedPath) } });
    } catch (e) {
      const info = classifyTransferError(e);
      const keepCheckpoint = !!(checkpointId && info.retryable);
      const expectedCpId = keepCheckpoint ? checkpointId : '';
      task.failed(info.summary, {
        rawError: e?.message || info.detail,
        errorCode: info.code,
        ...(keepCheckpoint
          ? { resumable: true, checkpointId, bytes: task.task?.bytes, total: task.task?.total }
          : {}),
      });
      if (target) setFilePaneStatus(target, '下载失败:' + info.summary);
      toast('下载失败:' + info.summary, 'error', {
        action: keepCheckpoint
          ? {
            label: '继续下载',
            run: () => resumeSingleDownloadTask(task.task, {
              expectedCheckpointId: expectedCpId,
              expectedAttemptGen: attemptGen,
              requireCheckpoint: true,
            }),
          }
          : {
            label: '重试',
            run: () => retrySingleDownloadTask(task.task, {
              expectedCheckpointId: '',
              expectedAttemptGen: attemptGen,
            }),
          },
      });
    }
  } finally {
    if (acquiredLockId) releaseTaskOp(acquiredLockId);
  }
}

export async function resumeSingleDownloadTask(t, opts = {}) {
  if (!t || !t.remotePath || !t.localPath) return;
  const requireCheckpoint = !!opts.requireCheckpoint;
  const hasExpectedCp = Object.prototype.hasOwnProperty.call(opts, 'expectedCheckpointId');
  const expectedCheckpointId = hasExpectedCp ? (opts.expectedCheckpointId || '') : (t.checkpointId || '');
  const expectedAttemptGen = Object.prototype.hasOwnProperty.call(opts, 'expectedAttemptGen')
    ? opts.expectedAttemptGen
    : null;
  if (!isLiveDownloadActionable(t, { expectedCheckpointId, requireCheckpoint, expectedAttemptGen })) return;
  const name = t.items?.[0]?.name || t.current || t.remotePath.split('/').pop() || 'file';
  await runSingleFileDownload({
    paneId: t.paneId,
    sessionId: t.srcSessionId,
    hostId: t.hostId,
    hostSummary: t.hostSummary || '',
    name,
    remotePath: t.remotePath,
    localPath: t.localPath,
    target: null,
    existingTaskId: t.taskId,
    checkpointId: expectedCheckpointId,
    resetProgress: !expectedCheckpointId,
    alreadyLocked: !!opts.alreadyLocked,
    requireCheckpoint,
    expectedAttemptGen,
  });
}

export async function retrySingleDownloadTask(t, opts = {}) {
  if (!t || !t.remotePath || !t.localPath) return;
  const hasExpectedCp = Object.prototype.hasOwnProperty.call(opts, 'expectedCheckpointId');
  const expectedCheckpointId = hasExpectedCp ? (opts.expectedCheckpointId || '') : undefined;
  const expectedAttemptGen = Object.prototype.hasOwnProperty.call(opts, 'expectedAttemptGen')
    ? opts.expectedAttemptGen
    : null;
  if (!isLiveDownloadActionable(t, { expectedCheckpointId, expectedAttemptGen })) return;
  const ownLock = !opts.alreadyLocked;
  if (ownLock && t.taskId && !tryAcquireTaskOp(t.taskId)) return;
  try {
    const liveFinder = getTransferActions().findTask;
    if (t.taskId && typeof liveFinder === 'function') {
      const live = liveFinder(t.taskId);
      if (!isLiveDownloadActionable(live, {
        expectedCheckpointId: hasExpectedCp ? expectedCheckpointId : (t.checkpointId || ''),
        expectedAttemptGen,
      })) return;
    }
    if (t.checkpointId) {
      const cpId = t.checkpointId;
      try {
        await api('sftp:discardCheckpoint', { checkpointId: cpId });
        if (t.checkpointId === cpId) {
          t.checkpointId = '';
          t.resumable = false;
        }
      } catch (err) {
        toast('清理旧断点失败:' + (err?.message || String(err)), 'error');
        return;
      }
    }
    const name = t.items?.[0]?.name || t.current || t.remotePath.split('/').pop() || 'file';
    await runSingleFileDownload({
      paneId: t.paneId,
      sessionId: t.srcSessionId,
      hostId: t.hostId,
      hostSummary: t.hostSummary || '',
      name,
      remotePath: t.remotePath,
      localPath: t.localPath,
      target: null,
      existingTaskId: t.taskId,
      checkpointId: '',
      resetProgress: true,
      alreadyLocked: true,
    });
  } finally {
    if (ownLock && t.taskId) releaseTaskOp(t.taskId);
  }
}

export async function retryTreeDownloadTask(t) {
  const retry = t?.retry;
  if (!retry || !retry.names?.length || !retry.localRoot || !retry.cwd) return;
  const sessionId = resolveLiveSessionId(retry);
  if (!sessionId) return toast('当前主机未连接，请先重连后再重试', 'error');
  await runTreeDownload(retry.names, { paneId: retry.paneId, sessionId, cwd: retry.cwd, hostId: retry.hostId }, retry.localRoot);
}

export async function retryUploadTask(t) {
  const retry = t?.retry;
  if (!retry || !retry.localPaths?.length || !retry.cwd) return;
  const sessionId = resolveLiveSessionId(retry);
  if (!sessionId) return toast('当前主机未连接，请先重连后再重试', 'error');
  await uploadLocalPaths(retry.localPaths, { paneId: retry.paneId, sessionId, cwd: retry.cwd });
}

/// 下载条目(单选/多选/目录统一入口):
/// - 单文件 → 原有另存对话框(sftp:download);
/// - 多选或含目录 → 选目标文件夹,走 sftp:downloadTree 递归批量下载。
export async function downloadEntry(en, paneArg, groupOverride = null) {
  const pane = paneArg || focusedFilePane();
  if (!pane) return toast('请先连接主机', 'error');
  // 组下载优先:右键多选组时菜单 run 显式带组,避免依赖全局选中集时序
  const sel = groupOverride || (en ? [en] : selectedEntryObjects(pane));
  if (!sel.length) return toast('请先选择要下载的文件', 'error');
  const target = paneSnapshot(pane);
  if (!target) return toast('请先连接并打开目录', 'error');
  const single = sel.length === 1 && !sel[0].dir ? sel[0] : null;
  if (single) {
    const remotePath = remoteEntryPath(target.cwd, single.name);
    const localPath = await api('dialog:saveFile', { defaultName: single.name });
    if (!localPath) return;
    const sessHost = state.sessions.get(target.sessionId)?.host;
    const hostId = sessHost?.id || '';
    const hostSummary = canonicalHostSummary(sessHost);
    await runSingleFileDownload({
      paneId: target.paneId,
      sessionId: target.sessionId,
      hostId,
      hostSummary,
      name: single.name,
      remotePath,
      localPath,
      target,
    });
    return;
  }
  await downloadSelectionToFolder(sel, target);
}

/// 批量/目录下载:选目标根目录 → 后端 downloadTree 逐项递归,
/// 本地同名文件自动加 (n) 后缀,不静默覆盖。
export async function downloadSelectionToFolder(sel, target) {
  const localRoot = await api('dialog:pickDirectory');
  if (!localRoot) return;
  const names = sel.map((x) => x.name);
  await runTreeDownload(names, target, localRoot);
}

async function runTreeDownload(names, target, localRoot) {
  const hostId = target.hostId || state.sessions.get(target.sessionId)?.host?.id || '';
  const task = registerTreeDownloadTask({ paneId: target.paneId, sessionId: target.sessionId, hostId, cwd: target.cwd, names, localRoot });
  setFilePaneStatus(target, `下载 ${names.length} 项…`);
  try {
    // 逐项提交:同一根目录下按"选中名"分别递归;后端逐文件上报进度
    let done = 0, skipped = 0, failed = 0, cancelled = false;
    for (const name of names) {
      if (task.isCancelled()) { cancelled = true; break; }
      const r = await api('sftp:downloadTree', { sessionId: target.sessionId, remotePath: remoteEntryPath(target.cwd, name), localPath: localRoot, taskId: task.taskId });
      task.itemDone(r);
      done += r.done || 0;
      skipped += r.skipped || 0;
      failed += r.failed || 0;
      if (r.cancelled) { cancelled = true; break; }
    }
    if (cancelled) {
      task.finish('cancelled', { done, skipped, failed });
      setFilePaneStatus(target, `已取消下载(${done} 完成 / ${failed} 失败)`);
      toast('下载已取消', 'error');
      return;
    }
    task.finish(failed ? 'partial' : 'done', { done, skipped, failed });
    const summary = `下载完成:${done} 成功 / ${skipped} 跳过 / ${failed} 失败`;
    setFilePaneStatus(target, summary);
    toast(summary, failed ? 'error' : 'success', done ? { action: { label: '打开文件夹', run: () => openLocalPath(localRoot) } } : undefined);
  } catch (e) {
    const info = classifyTransferError(e);
    task.failed(info.summary);
    setFilePaneStatus(target, '下载失败:' + info.summary);
    toast('下载失败:' + info.summary, 'error');
  }
}

/// 双击/右键「在线编辑」:优先内置编辑器;二进制/超大退回系统程序打开(临时副本)。
export async function openRemoteOrEdit(en, pane) {
  if (!pane) return toast('请先连接主机', 'error');
  if (!en) en = pane.entries.find((x) => x.name === pane.selected);
  if (!en) return toast('请先选择要编辑的文件', 'error');
  if (en.dir) return toast('目录请双击进入,不支持直接编辑', 'error');
  const target = paneSnapshot(pane);
  if (!target) return toast('请先连接并打开目录', 'error');
  const full = remoteEntryPath(target.cwd, en.name);
  setFilePaneStatus(target, `打开 ${en.name}:读取远端内容…`);
  const r = await openRemoteEditor({ sessionId: target.sessionId, remotePath: full, name: en.name });
  if (r.status === 'stale') return; // 弹窗已被关掉/换了文件,迟到的响应不再回写分屏状态
  if (r.status === 'opened') {
    setFilePaneStatus(target, `在线编辑 ${en.name}${r.message ? `(加载失败:${r.message})` : ''}`);
    return;
  }
  if (r.status === 'unsupported') {
    // 只有二进制/超大文件退回临时副本;E_NOT_FILE(已删除/变成目录)走下面的直接报错
    const ok = await askConfirm(`${r.message}\n\n改用系统程序打开(下载临时副本,改完不会回传远端)?`, {
      title: '无法在线编辑',
      okText: '用系统程序打开',
      cancelText: '取消',
      danger: false,
      defaultFocus: 'ok',
    });
    setFilePaneStatus(target, ok ? `打开 ${en.name}:下载临时副本…` : `未打开 ${en.name}`);
    return ok ? openRemoteEntry(en, pane) : undefined;
  }
  setFilePaneStatus(target, `打开失败:${r.message || '未知错误'}`);
}

export async function openRemoteEntry(en, pane) {
  if (!pane) return toast('请先连接主机', 'error');
  if (!en) en = pane.entries.find((x) => x.name === pane.selected);
  if (!en) return toast('请先选择要打开的文件', 'error');
  if (en.dir) return toast('目录请双击进入,不支持直接打开', 'error');
  const target = paneSnapshot(pane);
  if (!target) return toast('请先连接并打开目录', 'error');
  const full = remoteEntryPath(target.cwd, en.name);
  setFilePaneStatus(target, `打开 ${en.name}:下载临时副本…`);
  try {
    const r = await api('sftp:openRemote', { sessionId: target.sessionId, remotePath: full });
    const cur = findFilePane(target.paneId);
    if (cur && isFilePaneCurrent(target)) cur.lastOpen = r || null;
    setFilePaneStatus(target, `已用本地程序打开 ${en.name}`);
    toast(`已用本地程序打开 ${en.name}`, 'success');
  } catch (e) {
    setFilePaneStatus(target, `打开失败:${e.message}`);
    toast('打开失败:' + e.message, 'error');
  }
}

export function startRename(en, pane) {
  if (!pane) return;
  if (!en) return toast('请先选中文件或目录', 'error');
  const target = paneSnapshot(pane);
  if (!target) return toast('请先连接并打开目录', 'error');
  pane.renameMode = { from: en.name, ...target };
  q(pane, '.fp-mkdir-row').classList.remove('hidden');
  const input = q(pane, '.fp-mkdir-name');
  input.placeholder = `重命名为(原名 ${en.name})`;
  input.value = en.name;
  input.focus();
  input.select();
}

export async function commitFileRename(name, pane) {
  const target = pane && pane.renameMode;
  if (!target || !isFilePaneCurrent(target)) throw new Error('目录已切换,请重新选择重命名目标');
  if (!validEntryName(name)) throw new Error('名称不能为空、包含路径分隔符或为 . / ..');
  try {
    await api('sftp:rename', {
      sessionId: target.sessionId,
      from: remoteEntryPath(target.cwd, target.from),
      to: remoteEntryPath(target.cwd, name),
    });
  } catch (e) {
    const uncertain = isUncertainSftpError(e);
    setFilePaneStatus(
      target,
      uncertain
        ? `重命名失败（结果不确定，正在刷新目录）:${e.message}`
        : `重命名失败:${e.message}`,
    );
    if (uncertain && isFilePaneCurrent(target)) {
      const cur = findFilePane(target.paneId);
      if (cur && paneSession(cur)) await loadFileDir(cur, target.cwd, { force: true });
    }
    throw e;
  }
  const cur = findFilePane(target.paneId);
  if (cur && cur.renameMode === target) {
    cur.renameMode = null;
    q(cur, '.fp-mkdir-row').classList.add('hidden');
    q(cur, '.fp-mkdir-name').value = '';
  }
  if (isFilePaneCurrent(target)) await loadFileDir(findFilePane(target.paneId), target.cwd, { force: true });
  return true;
}

export function startChmod(en, pane) {
  if (!pane) return;
  if (!en) return toast('请先选中文件或目录', 'error');
  const target = paneSnapshot(pane);
  if (!target) return toast('请先连接并打开目录', 'error');
  pane.chmodTarget = { ...en, ...target };
  q(pane, '.fp-chmod-row').classList.remove('hidden');
  q(pane, '.fp-chmod-octal').value = Number.isInteger(en.mode)
    ? formatModeOctal(en.mode)
    : (en.dir ? '0755' : '0644');
}

export async function removeEntry(en, paneArg) {
  const pane = paneArg || focusedFilePane();
  if (!pane) return toast('请先连接主机', 'error');
  const items = Array.isArray(en) ? en : (en ? [en] : selectedEntryObjects(pane));
  if (!items.length) return toast('请先选择要删除的项', 'error');
  const target = paneSnapshot(pane);
  if (!target) return toast('请先连接并打开目录', 'error');
  const label = items.length === 1
    ? `「${items[0].name}」${items[0].dir ? '(目录,将连同其全部内容删除)' : ''}`
    : `${items.length} 项(${items.filter((x) => x.dir).length} 个目录,目录将连同内容一起删除)`;
  if (!(await askConfirm(`确定删除 ${label} 吗?`, { title: items.length === 1 ? (items[0].dir ? '删除目录' : '删除文件') : '批量删除', okText: '删除' }))) return;
  let ok = 0;
  const errors = [];
  for (const item of items) {
    try {
      await api('sftp:remove', { sessionId: target.sessionId, path: remoteEntryPath(target.cwd, item.name), isDir: item.dir, recursive: item.dir });
      ok += 1;
    } catch (e) {
      errors.push(`${item.name}: ${e.message}`);
    }
  }
  if (errors.length) {
    const detail = `${errors.slice(0, 3).join(';')}${errors.length > 3 ? '…' : ''}`;
    const msg = ok > 0
      ? `已删除 ${ok} 项，删除失败(${errors.length}):${detail}`
      : `删除失败(${errors.length}):${detail}`;
    toast(msg, 'error');
  } else toast(`已删除 ${ok} 项`, 'success');
  if (isFilePaneCurrent(target)) await loadFileDir(findFilePane(target.paneId), target.cwd, { force: true });
}

/* ---------------- 书签(按 hostId 共享) ---------------- */

// 书签缓存:首次用到时拉取,增删改后刷新;导航只读缓存,不再每次请求后端。
// 数组顺序即显示顺序(管理对话框可调整)。

export function startMkdir(pane) {
  const target = paneSnapshot(pane);
  if (!target) return toast('请先连接并打开目录', 'error');
  pane.renameMode = null;
  pane.mkdirTarget = target;
  q(pane, '.fp-mkdir-row')?.classList.remove('hidden');
  const input = q(pane, '.fp-mkdir-name');
  if (!input) return;
  input.value = '';
  input.placeholder = '新建文件夹名称';
  input.focus();
}

// 管理对话框:本主机的书签,可过滤、改别名、上移/下移、删除

let uploadQueue = Promise.resolve();

export function chooseUploadConflict(name, target) {
  const session = state.sessions.get(target.sessionId);
  const host = session?.host;
  const label = host ? `${host.username}@${host.host}:${host.port}` : target.sessionId;
  return askConflict({
    id: 'upload-conflict-dialog',
    title: '上传同名文件',
    message: `目标 ${label} 的 ${target.cwd} 中已存在「${name}」。默认不覆盖。`,
    checkboxLabel: '对此队列的后续冲突使用相同策略',
    checkboxChecked: false,
    checkboxId: 'upload-conflict-all',
    cancelPolicy: 'cancel',
    buttons: [
      { policy: 'skip', label: '跳过(默认)' },
      { policy: 'overwrite', label: '覆盖', danger: true },
      { policy: 'rename', label: '自动重命名' },
      { policy: 'cancel', label: '取消剩余队列' },
    ],
  });
}

export function uploadLocalPaths(paths, target = snapshotFileTarget()) {
  const list = [...(paths || [])].filter(Boolean);
  if (!list.length) return Promise.resolve([]);
  if (!target) { toast('请先连接并打开远程目录', 'error'); return Promise.resolve([]); }
  const snapshot = Object.freeze({ paneId: target.paneId, sessionId: target.sessionId, cwd: target.cwd });
  const task = uploadQueue.then(() => runUploadQueue(list, snapshot));
  uploadQueue = task.catch(() => {});
  return task;
}

async function runUploadQueue(paths, target) {
  const results = [];
  let allPolicy = null;
  let cancelled = false;
  const names = paths.map((p) => p.split(/[\/\\]/).pop());
  const handle = registerUploadTask({ paneId: target.paneId, sessionId: target.sessionId, dstDir: target.cwd, names, localPaths: paths });
  for (const localPath of paths) {
    const name = localPath.split(/[\/\\]/).pop();
    if (cancelled || handle.isCancelled()) {
      cancelled = true;
      results.push({ localPath, cancelled: true });
      handle.mark(name, 'cancelled');
      continue;
    }
    setFilePaneStatus(target, `上传 ${name}…`);
    handle.mark(name, 'active');
    try {
      let conflictPolicy = allPolicy || 'error';
      let result = await api('sftp:upload', { sessionId: target.sessionId, localPath, remoteDir: target.cwd, conflictPolicy, taskId: handle.taskId });
      if (result?.conflict) {
        const choice = await chooseUploadConflict(name, target);
        if (choice.policy === 'cancel') {
          handle.cancelRest();
          cancelled = true;
          results.push({ localPath, cancelled: true });
          handle.mark(name, 'cancelled');
          continue;
        }
        conflictPolicy = choice.policy;
        if (choice.applyToAll) allPolicy = conflictPolicy;
        result = await api('sftp:upload', { sessionId: target.sessionId, localPath, remoteDir: target.cwd, conflictPolicy, taskId: handle.taskId });
      }
      if (result?.conflict) throw new Error('目标仍有同名文件,未上传');
      if (result?.cancelled) {
        cancelled = true;
        results.push({ localPath, cancelled: true });
        handle.mark(name, 'cancelled');
        continue;
      }
      results.push({ localPath, ...result, ok: !result?.skipped });
      handle.mark(name, result?.skipped ? 'skipped' : 'done', undefined, result?.bytes);
      setFilePaneStatus(target, result?.skipped ? `已跳过 ${name}` : `已上传 ${result?.remotePath || name}`);
    } catch (e) {
      const uncertain = isUncertainSftpError(e);
      const errMsg = uncertain
        ? `上传失败(${name})（结果不确定，请确认远端状态）:${e.message}`
        : `上传失败(${name}):${e.message}`;
      results.push({ localPath, error: e.message, uncertain, ok: false });
      handle.mark(name, 'failed', e.message);
      setFilePaneStatus(target, errMsg);
      toast(errMsg, 'error');
    }
  }
  const okCount = results.filter((r) => r.ok).length;
  const skipped = results.filter((r) => r.skipped).length;
  const failed = results.filter((r) => r.error).length;
  const cancelledCount = results.filter((r) => r.cancelled).length;
  const summary = `上传完成:${okCount} 成功 / ${skipped} 跳过 / ${failed} 失败 / ${cancelledCount} 取消`;
  handle.finish(failed ? 'partial' : cancelledCount ? 'cancelled' : 'done');
  if (isFilePaneCurrent(target)) await loadFileDir(findFilePane(target.paneId), target.cwd, { force: true });
  setFilePaneStatus(target, summary);
  toast(summary, failed ? 'error' : 'success');
  return results;
}

/* ---------------- 进度事件按归属路由 ---------------- */

/// 任务终态后刷新仍在浏览同一目录的文件分屏(复制/上传发布结果立即可见)。
/// 目录是归属主键:会话可能已切换(同主机等价),按 cwd 匹配。

export function routeProgress(evt) {
  if (!evt) return;
  if (evt.taskId) taskProgressFromEvent(evt);
  for (const pane of allFilePanes()) {
    if (evt.sessionId && pane.lastSessionId && pane.lastSessionId !== evt.sessionId) continue;
    if (evt.remoteDir && pane.cwd !== evt.remoteDir) continue;
    // 阶段事件(skip/mkdir-failed/readdir-failed/file-failed)不带 pct,
    // 只报名称;带 pct 才显示百分比,避免 "undefined%"
    const op = evt.op === 'upload' ? '上传' : '下载';
    if (evt.phase === 'stalled') {
      const secs = Math.max(1, Math.round((evt.stalledMs || 0) / 1000));
      pane.statusText = `${op} ${evt.name}：网络停滞（已等待 ${secs} 秒）`;
    } else if (evt.phase === 'retrying') {
      pane.statusText = `${op} ${evt.name}：正在重试 (${evt.attempt || 1}/${evt.maxAttempts || 3})…`;
    } else if (evt.phase === 'preparing') {
      pane.statusText = `准备${op} ${evt.name}…`;
    } else {
      pane.statusText = evt.stage
        ? `${op} ${evt.name}:${evt.stage}${evt.error ? ' ' + evt.error : ''}`
        : typeof evt.pct === 'number' && evt.pct >= 0 ? `${op} ${evt.name} ${evt.pct}%` : `${op} ${evt.name}…`;
    }
  }
}

/* ---------------- 连接状态联动 ---------------- */

/// 本标签连接态变化(ssh:status → entry.js):全部断开 → 灰显;
/// 恢复连接 → 清灰显并刷新/补加载。
