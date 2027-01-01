// 薄门面：AI 工具循环已拆为 ./ai-agent-run/{bridge,sessions,scope-controller,chat,runner}.js。
// 对外导出签名与原 ai-agent-run.js 完全一致；ai.js 通过 setAgentRunBridge 注入回调（0 循环依赖）。
export { setAgentRunBridge } from './ai-agent-run/bridge.js';
export {
  modelToolsCapable, markToolsUnsupported, resetThreadGrants, resetScopeGuards, addTaint, addGrant,
  agentAvailable, syncComposerScopeCheck, getScopeMentionHosts, restoreOutChipsToScope,
  removeOutChipsFromComposer, refreshAgentHostBar, resetExpandedFoldersForMenu,
  getTargetMenuData, getTargetMenuQuery, setTargetMenuQuery, redrawTargetMenu,
  applyScopeSelection, targetMenuHandlers, forgetSudoPassword,
} from './ai-agent-run/scope-controller.js';
export {
  hostForKey, terminalForHost, hostUnreachableReason, connectedSessionForKey,
  linkedSessionsFor, primarySessionFor, allowedSessionIds, agentBinding,
} from './ai-agent-run/sessions.js';
export { runAgentSend } from './ai-agent-run/runner.js';
