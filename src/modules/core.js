// 共享底座门面：保持原导出路径与签名；实现拆分在 ./core/*.js。
export { $, api, FP_MARK, parseFpError, stripFpMark, PLATFORM, IS_MAC, isAppModifier, accel, applyAccelTitles, toast, copyText, revealLocalPath } from './core/base.js';
export {
  state, activeTab, activeAiThread, PROVIDER_LABEL,
  STATE_DOMAIN_KEYS, stateDomains,
  updateHostState, updateSettingsState, updateMonitorState,
  updateWorkspaceState, updateAiState, resetSessionTransientState,
} from './core/state.js';
export { topModal, hasOpenModal } from './core/modal-registry.js';
export { setModalDismissHandler, setModalEscapeHandler, openModal, closeModal, linkFormGridLabels, bindModalInteractions, askPrompt, askConfirm, askConflict, openExternalLink } from './core/modal-dialogs.js';
export { isMenuItemDisabled, showMenuReason, bindMenuKeyboard, closeCtxMenu, closeCtxSubmenu, showCtxMenu } from './core/ctx-menu.js';
export { bindMenuButton, bindCtxMenuDismiss, bindExternalLinks } from './core/menu-controls.js';
export { bindHelpTips } from './core/help-tips.js';
export { prefersReducedMotion, setFoldOpen, isSurfaceOpen, runExitTransition, cancelExitTransition, syncSegmentedThumb } from './core/motion.js';
export { bindGlideHighlight } from './core/glide.js';
