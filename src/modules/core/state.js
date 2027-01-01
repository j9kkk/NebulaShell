// 全局前端运行时状态（唯一事实源，由 core.js 门面再导出）。
// 文件传输任务队列（`tasks` / `pendingConflicts`）已内聚在 `file-transfer/store.js`。
import { activeThreadOf, installAiThreadState } from '../../shared/ai-thread-state.js';
export { PROVIDER_LABEL } from '../../shared/host-util.js';

/**
 * 全局前端运行时状态（6 大业务域分节组织）：
 * @typedef {object} NebulaState
 *
 * —— 1. 工作区与终端域（workspace） ——
 * @property {Map<string, object>} tabs          tabId -> { id, el, layout, panes: Map, zoomPaneId, activePaneId, sessionId }
 * @property {string|null}         activeTabId   当前活动标签 ID
 * @property {{ mode: string, layout: object|null, fits: boolean }} workspace 运行期外层标签布局（单标签/平铺）
 * @property {number}              tabSeq        标签自增序号
 * @property {number}              paneSeq       窗格自增序号
 * @property {Set<string>|null}    broadcast     E5 广播输入参与者 sessionId 集合
 *
 * —— 2. 连接与会话域（session） ——
 * @property {Map<string, object>} sessions      sessionId -> { sessionId, host, term, fit, pane, tab, status, search }
 * @property {string|null}         activeId      主终端当前聚焦的 sessionId
 *
 * —— 3. 主机库与配置域（hostConfig） ——
 * @property {Array<object>}       hosts         主机库条目（持久化真源在 Rust Store）
 * @property {object|null}         settings      当前已加载应用设置快照
 * @property {{ path: string, content: string }|null} pickedKey 主机编辑弹窗临时选中的私钥
 * @property {Array<object>}       cloudAccounts 云账号列表（见 cloud:accounts）
 * @property {object|null}         cloudEditing  正在编辑的云账号（null = 新增）
 * @property {Array<object>}       cloudResults  云主机发现结果缓存
 *
 * —— 4. 文件传输域（transfer） ——
 * 任务队列/冲突队列由 `src/modules/file-transfer/store.js` 独占维护，此处不重复存副本。
 *
 * —— 5. AI 助手域（ai） ——
 * @property {Map<string, object>} aiThreads     threadId -> { id, title, hostId, sessionId, history, containerEl, req, createdAt }
 * @property {string|null}         activeThreadId 当前活动 AI 会话线程 ID
 * @property {Array<object>}       aiModels      已拉取的模型候选列表
 * @property {Array<string>}       aiSelected    已勾选启用的模型 ID 列表
 * @property {object|null}         aiReference   运行期注入的引用到 AI 桥接（paths/terminal/metrics）
 *
 * —— 6. 监控域（monitor） ——
 * @property {Map<string, object>} metrics       sessionId -> 最近一次 ssh:metrics
 * @property {Map<string, object>} metricHistory hostKey -> { memTotalMB, raw3s, bucket30s, bucket5m } 三层环形时序
 * @property {'auto'|'l1'|'l2'}    monitorView   监控面板视图模式（与主终端焦点解耦）
 * @property {string|null}         monitorHostKey L2 当前查看的主机键
 * @property {'current-first'|'error-first'} monitorSort L1 排序策略
 * @property {'1h'|'12h'|'1d'}     monitorRange  L1 与 L2 共用的时间窗口范围
 * @property {string}              monitorQuery  L1 搜索关键词（主机 >=5 台时展示）
 * @property {boolean}             monitorManualExpanded 「已手动断开 (N)」折叠组展开态
 */
/** @type {NebulaState} */
export const state = {
  // 1. 工作区与终端域（workspace）
  // 每个标签页持有独立的布局树与窗格集合；切换标签只渲染该标签的窗格，
  // 其余标签的终端对象保留在内存中。state.layout/panes/zoomPaneId/activePaneId
  // 是"当前标签"的访问器（见下方 defineProperties）。
  tabs: new Map(),
  activeTabId: null,
  workspace: { mode: 'single', layout: null, fits: true },
  tabSeq: 0,
  paneSeq: 0,
  broadcast: null,

  // 2. 连接与会话域（session）
  sessions: new Map(),
  activeId: null,

  // 3. 主机库与配置域（hostConfig）
  hosts: [],
  settings: null,
  pickedKey: null,
  cloudAccounts: [],
  cloudEditing: null,
  cloudResults: [],

  // 4. 文件传输域（transfer）：数据所有权位于 file-transfer/store.js

  // 5. AI 助手域（ai）
  aiThreads: new Map(),
  activeThreadId: null,
  aiModels: [],
  aiSelected: [],
  aiReference: null,

  // 6. 监控域（monitor）
  // metricHistory 按主机（hostKey）而非会话索引：同机多标签共用一条历史，关闭/重连不丢曲线。
  // raw3s (3s/1200点=1h) · bucket30s (30s/1440点=12h) · bucket5m (5m/288点=1d)
  metrics: new Map(),
  metricHistory: new Map(),
  monitorView: 'auto',
  monitorHostKey: null,
  monitorSort: 'current-first',
  monitorRange: '1h',
  monitorQuery: '',
  monitorManualExpanded: false,
};

/* ---------------- 标签/窗格与 AI 线程访问器 ----------------
   把"当前标签的布局树/窗格集合/放大窗格/空窗格焦点"暴露成 state.layout 等属性，
   让既有分屏代码（renderLayout/splitActive/firstEmptyLeaf...）无需改动即可工作；
   同时这些 setter 会写回标签对象，保证切换标签后改动落在正确的标签上。 */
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
