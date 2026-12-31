// 薄门面：AI 助手 6.3k 行巨无霸已拆为 ./ai/*.js 域子模块（config/threads/stream/send/...）。
// 对外导出签名与原 ai.js 完全一致，调用方无需改动；子模块静态依赖 0 环，跨域动作走 ./ai/bridge.js。

export { AI_DOM_LIMIT, AI_HISTORY_LIMIT, AI_IDLE_GRACE_MS, AI_PENDING_HINT_AFTER_SEC, AI_TIMEOUT_DEFAULT_SEC, AI_TIMEOUT_MAX_SEC, AI_TIMEOUT_MIN_SEC, MASKED_SECRET, aiEndpointIdentity, aiIdleTimeoutMs, aiMaxThreads, aiTimeoutSec, onAiApiKeyInput, onAiEndpointChange, readAiDraft, savedAiModelId, secretMask, toggleAiApiKeyVisibility } from './ai/config.js';
export { releaseConfirmAnchor, syncConfirmAnchorForActiveThread } from './ai/confirm-anchor.js';
export { appendLiveNote, appendLiveThinking, ensureLiveSteps, mountAgentStep, refreshLiveSteps } from './ai/live-steps.js';
export { beginAiTurn, buildTurnFoldFragment, createLiveNote, createStepItem, createThinkingItem, createTurnGroup, fmtClock, fmtStepDuration, fmtWorkDuration, markPreScrollable, setTurnScope, stepIconName, turnSummaryLabel } from './ai/turn-dom.js';
export { endAiTurn } from './ai/turn-end.js';
export { activeAiThread, appendToThreadView, deriveThreadTitle, flushThreadPersist, loadAiThreadsFromDisk, messageEntryOf, persistThreadsDelete, recordAgentEditWritten, recordAgentToolStep, recordThreadEntry, scheduleThreadPersist, threadBusy, toolStepStatus, trimAiHistory } from './ai/threads.js';
export { clearCurrentAiThread, createAiThread, deleteAiThread, ensureDefaultAiThread, ensureThreadContainer, focusAiInput, newAiThread, refreshThreadUi, renameAiThread, renderAiThreadBar, requestClearAiThread, requestDeleteAiThread, switchAiThread } from './ai/thread-ui.js';
export { refreshAiEmptyGuide } from './ai/thread-empty.js';
export { ensureThreadForSession, refreshThreadScopeChips } from './ai/thread-scope.js';
export { THREAD_FILTERS, aiBatchSelection, aiDrawerFilter, cancelDrawerSearch, closeAiDrawer, copyThreadMarkdown, exportThreadMarkdown, isAiDrawerBatchMode, isAiDrawerOpen, openAiDrawer, openDrawerFilterMenu, renderAiDrawer, requestBatchDelete, scheduleDrawerSearch, setAiDrawerFilter, setBatchMode, threadGroupOf, toggleAiDrawer, toggleBatchThread, toggleThreadPin } from './ai/drawer.js';
export { openDrawerMoreMenu } from './ai/drawer-rows.js';
export { aiForceStickScroll, aiMarkNewContent, aiStickScroll, bindAiCodeActions, bindAiScroll, handleAiCodeAction, refreshAiCodeActions, restoreThreadScroll, setAiBody } from './ai/message-dom.js';
export { aiSealThinking, aiShowThinking, cacheHitRateOf, clearBubbleState, finalizeThinking, flushThinking, markBubblePending, markBubbleStreaming, renderAiMessage, setAiBusy, setAiMeta, setSendSubmitting, tokenRateOf } from './ai/stream.js';
export { aiFinishHolder, aiRequest, aiTouchRequest, findRequestHolder, stopAiGeneration, toolCallSummary } from './ai/request.js';
export { compactThread, detectSecretsViaIpc, hideAiChipWarn, isCompactCommandDraft, redactComposerDraft, redactTextViaIpc, refreshSecretGuard, runManualCompact, showAiSecretWarn, takePendingSecretSend } from './ai/compact-guard.js';
export { aiSend, openAiBubbleMenu, regenerateLastAnswer, startEditUserBubble } from './ai/send.js';
export { addManualAiModel, aiTestConnection, applySelectedModels, closeModelPicker, confirmModelPicker, fetchAiModels, filterModelPicker, modelCapabilityBadges, movePickerSelection, openModelPicker, pickerSelectAll, renderModelChips, renderModelTable, togglePickerFocus } from './ai/models-modal.js';
export { addEditingReasoningLevel, closeModelConfigModal, discardModelConfigDraft, openModelConfigModal, resetModelConfigModal, saveModelConfigModal } from './ai/models-config.js';
export { closeModelMenu, cycleAiReasoningEffort, openModelMenu, renderModelReasoning, renderModelSwitch, selectAiReasoningEffort, switchModel, syncReasoningThumb, updateModelEffortBadge } from './ai/models-menu.js';
export { cancelScheduledAiContextIndicator, closeContextPopover, delayCloseContextPopover, openContextPopover, scheduleAiContextIndicator, toggleContextPopover, updateAiContextIndicator } from './ai/context-meter.js';
export { aiDiagnose, closeAiSettings, fillPreset, openAiSettings, refreshAiModels, saveAiSettings, syncSelectedModelsFromSettings } from './ai/settings-panel.js';
export { hostKeyOf, hostLabelOf } from '../shared/ai-target-state.js';
export {
  calculateThreadContextTokens,
  estimateMessageTokens,
  formatCompactNumber,
  formatTokenCount,
  inferModelDefaults,
  normModel,
  reasoningLevelLabel,
  resolveReasoningParams,
  trimMessagesForContext,
} from '../shared/ai-context-reasoning.js';
export { DEFAULT_MAX_THREADS, MIN_MAX_THREADS, MAX_MAX_THREADS } from '../shared/ai-thread-store.js';
export { stripTerminalNoise } from '../shared/term-text.js';

import { buildThreadRow } from './ai/drawer-rows.js';
import { appendLiveNote, appendLiveThinking, mountAgentStep, refreshLiveSteps } from './ai/live-steps.js';
import { aiStickScroll } from './ai/message-dom.js';
import { renderModelSwitch } from './ai/models-menu.js';
import { closeModelPicker, renderModelChips } from './ai/models-modal.js';
import { aiRequest } from './ai/request.js';
import { aiSend, retryFailedMessage, startEditUserBubble } from './ai/send.js';
import { openAiSettings } from './ai/settings-panel.js';
import { clearBubbleState, markBubblePending, renderAiMessage, setAiBusy } from './ai/stream.js';
import { refreshAiEmptyGuide } from './ai/thread-empty.js';
import { refreshThreadScopeChips } from './ai/thread-scope.js';
import { ensureDefaultAiThread, ensureThreadContainer, focusAiInput, refreshThreadUi, switchAiThread } from './ai/thread-ui.js';
import { activeAiThread, appendToThreadView, messageEntryOf, recordAgentEditWritten, recordAgentToolStep, recordThreadEntry, scheduleThreadPersist, threadBusy, trimAiHistory } from './ai/threads.js';
import { beginAiTurn, setTurnScope } from './ai/turn-dom.js';
import { endAiTurn } from './ai/turn-end.js';
import { setAgentRunBridge } from './ai-agent-run.js';
import { provideAiBridge } from './ai/bridge.js';

provideAiBridge({
  aiStickScroll,
  appendToThreadView,
  buildThreadRow,
  closeModelPicker,
  ensureDefaultAiThread,
  ensureThreadContainer,
  openAiSettings,
  refreshAiEmptyGuide,
  refreshThreadUi,
  renderModelChips,
  renderModelSwitch,
  retryFailedMessage,
  startEditUserBubble,
  switchAiThread,
});

// AI 工具循环界面 ↔ ai.js 的运行时回调桥（Batch 4B-1 注入；此处按原实现绑定）。
setAgentRunBridge({
  activeAiThread,
  aiRequest,
  aiSend,
  aiStickScroll,
  appendLiveNote,
  appendLiveThinking,
  appendToThreadView,
  beginAiTurn,
  clearBubbleState,
  endAiTurn,
  focusAiInput,
  markBubblePending,
  messageEntryOf,
  mountAgentStep,
  recordAgentEditWritten,
  recordAgentToolStep,
  recordThreadEntry,
  refreshLiveSteps,
  refreshThreadScopeChips,
  refreshThreadUi,
  renderAiMessage,
  scheduleThreadPersist,
  setAiBusy,
  setTurnScope,
  threadBusy,
  trimAiHistory,
});
