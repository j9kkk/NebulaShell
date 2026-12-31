// AI 子模块跨域动作运行时桥：拆分前 ai.js 是单文件，线程切换/抽屉重绘/浮层刷新等
// 动作被多个域共用；拆分子模块后为避免静态循环依赖（src/ 全图 0 环），这些函数由所属
// 子模块在门面初始化期经 provideAiBridge 注入，调用方统一走 aiBridge.<name>()。
// 与 ai-agent-run/bridge.js 同构：缺项调用直接抛错，尽早暴露漏注入。
const KEYS = [
  'aiStickScroll',
  'appendToThreadView',
  'buildThreadRow',
  'closeModelPicker',
  'ensureDefaultAiThread',
  'ensureThreadContainer',
  'openAiSettings',
  'refreshAiEmptyGuide',
  'refreshThreadUi',
  'renderModelChips',
  'renderModelSwitch',
  'retryFailedMessage',
  'startEditUserBubble',
  'switchAiThread',
];

function missing(name) {
  return () => { throw new Error(`ai bridge 未注入: ${name}`); };
}

/// 当前实现表。每个键默认是抛错桩；未注入就调用会立刻失败而不是静默 no-op。
export const aiBridge = Object.fromEntries(KEYS.map((k) => [k, missing(k)]));

/// 由 src/modules/ai.js 在模块初始化期调用一次；只接受函数值，缺项抛错。
export function provideAiBridge(impl = {}) {
  for (const k of KEYS) {
    const fn = impl[k];
    if (typeof fn !== 'function') throw new Error(`ai bridge 缺少实现: ${k}`);
    aiBridge[k] = fn;
  }
}
