// 全局状态与标签/窗格访问器（由 core.js 门面再导出）。
import { activeThreadOf, installAiThreadState } from '../../shared/ai-thread-state.js';
export { PROVIDER_LABEL } from '../../shared/host-util.js';

export const state = {
  hosts: [],
  sessions: new Map(), // sessionId -> { sessionId, host, term, fit, pane, tab, status, search }
  activeId: null,
  settings: null,
  pickedKey: null, // { path, content }
  cloudAccounts: [],     // 云账号(多 API Key,见 cloud:accounts)
  cloudEditing: null,    // 正在编辑的云账号(null = 新增);见 #cloud-account-form
  cloudResults: [],
  aiThreads: new Map(),  // threadId -> { id, title, hostId, sessionId, history: [], containerEl, req, createdAt }
  activeThreadId: null,
  // sessionId -> 最近一次 ssh:metrics
  metrics: new Map(),
  // hostKey -> { memTotalMB, raw3s, bucket30s, bucket5m } 三层环形时序(见 monitor.js)
  // 按「主机」而非会话索引:同一台机器的多个标签页共用一条历史,关掉一个标签或
  // 重连都不丢曲线。每层是等长对齐的 { cpu, mem, rx, tx, ts, memUsedMB }:
  //  raw3s     3s 直采,1200 点(1h)
  //  bucket30s 30s 算术均值桶,1440 点(12h)
  //  bucket5m  5m 算术均值桶,288 点(1d)
  metricHistory: new Map(),
  // 监控面板的纯内存 UI 状态:与 state.activeId(主终端焦点)无关。
  // L1 总览看哪台、L2 看哪台,都不改变主区活动终端,只有显式「切到终端」才切。
  monitorView: 'auto',        // 'auto' | 'l1' | 'l2';auto 按主机数自适应路由
  monitorHostKey: null,       // L2 当前查看的主机(见 monitor.js hostKeyOf)
  monitorSort: 'current-first', // 'current-first' | 'error-first'
  monitorRange: '1h',         // '1h' | '12h' | '1d';L1 与 L2 共用的时间范围
  monitorQuery: '',           // L1 搜索词(主机 >=5 台时才有搜索框)
  monitorManualExpanded: false, // 「已手动断开 (N)」折叠组是否展开
  // 标签页(E1)与窗格(E3):每个标签页持有独立的布局树与窗格集合,
  // 切换标签只渲染该标签的窗格;其余标签的终端对象保留在内存中(不销毁),
  // 切回时重新挂载并 refresh。state.layout/panes/zoomPaneId/activePaneId
  // 是"当前标签"的访问器(见下方 defineProperties),便于既有分屏代码原样复用。
  tabs: new Map(),     // tabId -> { id, el, layout, panes: Map, zoomPaneId, activePaneId, sessionId }
  activeTabId: null,
  // Runtime-only outer tab layout. Each tab keeps its independent inner tree.
  workspace: { mode: 'single', layout: null, fits: true },
  tabSeq: 0,
  paneSeq: 0,
  broadcast: null,     // E5: Set(sessionId) 广播参与者
  aiModels: [],        // 已拉取的模型候选(含 name/ownedBy/created)
  aiSelected: [],      // 已勾选启用、可用于对话的模型(只读自 settings.ai.models)
};

/* ---------------- 标签/窗格访问器 ----------------
   把"当前标签的布局树/窗格集合/放大窗格/空窗格焦点"暴露成 state.layout 等属性,
   让既有分屏代码(renderLayout/splitActive/firstEmptyLeaf...)无需改动即可工作;
   同时这些 setter 会写回标签对象,保证切换标签后改动落在正确的标签上。 */
export function activeTab() {
  return state.activeTabId ? state.tabs.get(state.activeTabId) : null;
}

export function activeAiThread() {
  return activeThreadOf(state);
}

installAiThreadState(state);

Object.defineProperties(state, {
  layout: {
    get: () => { const t = activeTab(); return t ? t.layout : null; },
    set: (v) => { const t = activeTab(); if (t) t.layout = v; },
  },
  panes: {
    get: () => { const t = activeTab(); return t ? t.panes : new Map(); },
  },
  zoomPaneId: {
    get: () => { const t = activeTab(); return t ? t.zoomPaneId : null; },
    set: (v) => { const t = activeTab(); if (t) t.zoomPaneId = v; },
  },
  activePaneId: {
    get: () => { const t = activeTab(); return t ? t.activePaneId : null; },
    set: (v) => { const t = activeTab(); if (t) t.activePaneId = v; },
  },
});
