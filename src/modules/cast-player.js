// Asciicast v2 (.cast) 会话录像回放器薄门面：保持对外导出 100% 兼容，
// 具体实现按职责拆分为 ./cast-player/{timeline,playback,library,index}.js。
export {
  IDLE_LIMIT,
  WRITE_CHUNK_LIMIT,
  SPACE_EXEMPT_SELECTOR,
  compressTimeline,
  eventsUpTo,
  compileOps,
  advanceTime,
  formatTime,
  formatSize,
  parseResize,
  castFileName,
  shouldToggleOnSpace,
  castRenameOutcome,
  castDeleteClearsStage,
  filterCastItems,
  openCastPlayer,
  openCastItemMenu,
  __castPlayerTestHooks,
} from './cast-player/index.js';
