// 文件分屏门面:实现按 state / list / bookmarks / pane / ops 分层,
// 本文件只做导出汇总与层间动作绑定(单向依赖,彻底解除 sftp ↔ file-transfer 环)。

import { bindFileActions } from './sftp/state.js';
import { loadFileDir } from './sftp/pane.js';
import {
  openFileCtxMenu, openRemoteOrEdit, startMkdir, commitFileRename, uploadLocalPaths,
  resumeSingleDownloadTask, retrySingleDownloadTask, retryTreeDownloadTask, retryUploadTask,
} from './sftp/ops.js';
import { wasRecentDrag } from './file-transfer.js';
import { bindTransferActions } from './file-transfer/actions.js';

bindFileActions({
  loadFileDir,
  wasRecentDrag,
  openFileCtxMenu,
  openRemoteOrEdit,
  commitFileRename,
  startMkdir,
  uploadLocalPaths,
});

bindTransferActions({
  resumeDownload: resumeSingleDownloadTask,
  retryDownload: retrySingleDownloadTask,
  retryTreeDownload: retryTreeDownloadTask,
  retryUpload: retryUploadTask,
});

export * from './sftp/state.js';
export * from './sftp/list.js';
export * from './sftp/bookmarks.js';
export * from './sftp/pane.js';
export * from './sftp/ops.js';
