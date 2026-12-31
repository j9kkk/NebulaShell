// 单向动作注入桥：供 sftp.js 注册续传/重试处理函数、file-transfer/popover.js 消费，
// 零静态/动态环且不向 file-transfer.js / store.js 新增跨模块具名导入破坏既有单测桩。

let transferActions = {
  resumeDownload: null,
  retryDownload: null,
  retryTreeDownload: null,
  retryUpload: null,
  retryCopy: null,
};

/// 跨 popover（clear / clearAll / retry）与 sftp/ops（resume / retry）共享的同步单飞操作锁，
/// 在首个 await 之前同步占位，彻底杜绝清除/重试/续传并发交错修改同一任务行。
const busyTaskOps = new Set();

export function bindTransferActions(actions) {
  transferActions = { ...transferActions, ...(actions || {}) };
}

export function getTransferActions() {
  return transferActions;
}

export function tryAcquireTaskOp(taskId) {
  if (!taskId || busyTaskOps.has(taskId)) return false;
  busyTaskOps.add(taskId);
  return true;
}

export function releaseTaskOp(taskId) {
  if (taskId) busyTaskOps.delete(taskId);
}

export function isTaskOpBusy(taskId) {
  return !!taskId && busyTaskOps.has(taskId);
}
