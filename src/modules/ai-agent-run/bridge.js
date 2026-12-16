// ai-agent-run ↔ ai.js 的运行时回调桥。
// ai.js 在初始化期把线程/消息/持久化回调注入这里，ai-agent-run/* 只依赖本模块，
// 从而彻底斩断 ai.js ↔ ai-agent-run.js 的静态循环依赖（src/ 全图 0 环）。
const defaultBridge = (name) => () => { throw new Error('ai bridge 未注册：' + name); };

const BRIDGE_KEYS = [
  'activeAiThread', 'aiRequest', 'aiSend', 'aiStickScroll', 'appendLiveNote', 'appendLiveThinking',
  'appendToThreadView', 'beginAiTurn', 'clearBubbleState', 'endAiTurn', 'focusAiInput',
  'markBubblePending', 'messageEntryOf', 'mountAgentStep', 'recordAgentEditWritten',
  'recordAgentToolStep', 'recordThreadEntry', 'refreshLiveSteps', 'refreshThreadScopeChips',
  'refreshThreadUi', 'renderAiMessage', 'scheduleThreadPersist', 'setAiBusy', 'setTurnScope',
  'threadBusy', 'trimAiHistory',
];

export const bridge = Object.fromEntries(BRIDGE_KEYS.map((k) => [k, defaultBridge(k)]));

/// 由 ai.js 在模块初始化期调用一次；只接受函数值，缺项保持默认 throw，便于尽早暴露漏注入。
export function setAgentRunBridge(impl = {}) {
  for (const key of BRIDGE_KEYS) {
    if (typeof impl[key] === 'function') bridge[key] = impl[key];
  }
}

export { BRIDGE_KEYS };
