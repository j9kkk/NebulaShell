// 薄门面：AI 工具循环界面已拆为 ./ai-agent-ui/{dom,confirm-cards,step-adapter,mode-picker,scope-menu}.js。
// 对外导出签名与原 ai-agent-ui.js 完全一致，调用方无需改动。
export { stepTitle } from './ai-agent-ui/dom.js';
export { routeToolOutput, createAiNoticeElement, createAgentAdapter } from './ai-agent-ui/step-adapter.js';
export {
  showModeHelp, hideModeHelp, selectMode, revokeGrant, updateModePicker,
  renderModeMenu, openModeMenu, closeModeMenu, toggleModeMenu, onModeMenuKeydown,
} from './ai-agent-ui/mode-picker.js';
export {
  updateTargetBar, renderTargetMenu, positionScopeMenu, openTargetMenu,
  closeTargetMenu, toggleTargetMenu, clickFromMenu, onTargetMenuKeydown,
} from './ai-agent-ui/scope-menu.js';
