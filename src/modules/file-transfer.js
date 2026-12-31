// 传输任务中心门面:store(数据/事件) → popover(任务中心 UI) / dnd(内部拖拽) 单向分层,
// 本文件只做导出汇总与渲染回调绑定,依赖 sftp/state 而非 sftp 门面,消除静态环。

import { bindTransferRenderer, findTask, hydrateDownloadCheckpoints, onTransferEvent, submitCopyTask } from './file-transfer/store.js';
import { bindTransferActions } from './file-transfer/actions.js';
import { renderTaskCenter, scheduleRender, bindTaskPopoverUi } from './file-transfer/popover.js';
import { bindInternalDrag } from './file-transfer/dnd.js';

bindTransferRenderer({ render: renderTaskCenter, schedule: scheduleRender });
bindTransferActions({ retryCopy: submitCopyTask, findTask });

export function bindTransferUi() {
  window.nebula.on('transfer:event', onTransferEvent);
  bindInternalDrag();
  bindTaskPopoverUi();
  hydrateDownloadCheckpoints();
}

export * from './file-transfer/actions.js';
export * from './file-transfer/store.js';
export * from './file-transfer/popover.js';
export * from './file-transfer/dnd.js';
