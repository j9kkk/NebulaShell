// 全局状态与 6 大业务域边界收拢（由 core.js 门面再导出）。
//
// 向后兼容策略：
// - 保留顶层平铺 `state` 对象与全部历史字段/访问器，100% 兼容存量 78 个读取方；
// - 按 6 大业务域组织契约定义与只读/受控域视图 `stateDomains`；
// - 新代码与关键模块优先通过领域写/重置助手收拢写权限，逐步收敛跨模块直写。
import { activeThreadOf, installAiThreadState } from '../../shared/ai-thread-state.js';
export { PROVIDER_LABEL } from '../../shared/host-util.js';

/**
 * 6 大业务域在全局 `state` 上各自负责的键清单（冻结元数据，用于文档对齐与静态审计）。
 * 注：文件传输任务队列（`tasks` / `pendingConflicts`）已内聚在 `file-transfer/store.js`，
 * 全局 `state` 不再承载裸传输数组，仅通过 `stateDomains.transfer` 标注域边界与跨会话关联。
 */
export const STATE_DOMAIN_KEYS = Object.freeze({
  workspace: Object.freeze(['tabs', 'activeTabId', 'workspace', 'tabSeq', 'paneSeq', 'broadcast']),
  session: Object.freeze(['sessions', 'activeId']),
  hostConfig: Object.freeze(['hosts', 'settings', 'pickedKey', 'cloudAccounts', 'cloudEditing', 'cloudResults']),
  transfer: Object.freeze([]),
  ai: Object.freeze(['aiThreads', 'activeThreadId', 'aiModels', 'aiSelected', 'aiReference']),
  monitor: Object.freeze([
    'metrics', 'metricHistory', 'monitorView', 'monitorHostKey',
    'monitorSort', 'monitorRange', 'monitorQuery', 'monitorManualExpanded',
  ]),
});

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

/* ---------------- 6 大业务域实时视图（零拷贝，直连 state 真源） ---------------- */

function makeDomainView(keys, extras = {}) {
  const view = {};
  for (const key of keys) {
    Object.defineProperty(view, key, {
      enumerable: true,
      get: () => state[key],
      set: (v) => { state[key] = v; },
    });
  }
  for (const [k, desc] of Object.entries(extras)) {
    Object.defineProperty(view, k, { enumerable: true, ...desc });
  }
  return Object.freeze(view);
}

export const stateDomains = Object.freeze({
  workspace: makeDomainView(STATE_DOMAIN_KEYS.workspace, {
    activeTab: { get: () => activeTab() },
    layout: { get: () => state.layout, set: (v) => { state.layout = v; } },
    panes: { get: () => state.panes },
    zoomPaneId: { get: () => state.zoomPaneId, set: (v) => { state.zoomPaneId = v; } },
    activePaneId: { get: () => state.activePaneId, set: (v) => { state.activePaneId = v; } },
  }),
  session: makeDomainView(STATE_DOMAIN_KEYS.session, {
    activeSession: { get: () => (state.activeId ? state.sessions.get(state.activeId) || null : null) },
  }),
  hostConfig: makeDomainView(STATE_DOMAIN_KEYS.hostConfig),
  transfer: Object.freeze({
    // 文件传输队列由 file-transfer/store.js 独立维护；此处暴露只读域说明以明确所有权边界。
    ownerModule: 'src/modules/file-transfer/store.js',
  }),
  ai: makeDomainView(STATE_DOMAIN_KEYS.ai, {
    activeThread: { get: () => activeAiThread() },
    history: { get: () => state.aiHistory },
    req: { get: () => state.aiReq },
  }),
  monitor: makeDomainView(STATE_DOMAIN_KEYS.monitor),
});

/* ---------------- 领域受控写与重置辅助函数 ---------------- */

/**
 * 受控更新主机库与云发现状态（白名单字段，数组字段自动兜底为数组）。
 * @param {Partial<Pick<NebulaState, 'hosts'|'pickedKey'|'cloudAccounts'|'cloudEditing'|'cloudResults'>>} patch
 */
export function updateHostState(patch = {}) {
  if (!patch || typeof patch !== 'object') return stateDomains.hostConfig;
  if ('hosts' in patch) state.hosts = Array.isArray(patch.hosts) ? patch.hosts : [];
  if ('pickedKey' in patch) state.pickedKey = patch.pickedKey ?? null;
  if ('cloudAccounts' in patch) state.cloudAccounts = Array.isArray(patch.cloudAccounts) ? patch.cloudAccounts : [];
  if ('cloudEditing' in patch) state.cloudEditing = patch.cloudEditing ?? null;
  if ('cloudResults' in patch) state.cloudResults = Array.isArray(patch.cloudResults) ? patch.cloudResults : [];
  return stateDomains.hostConfig;
}

/**
 * 受控更新全局设置快照：支持直接传入新设置对象 / null，或传入 `(prev) => next` 更新函数。
 * @param {object|null|((prev: object|null) => object|null)} nextOrUpdater
 */
export function updateSettingsState(nextOrUpdater) {
  const next = typeof nextOrUpdater === 'function' ? nextOrUpdater(state.settings) : nextOrUpdater;
  state.settings = next && typeof next === 'object' ? next : null;
  return state.settings;
}

/**
 * 受控更新监控面板 UI 状态（仅允许写入监控 UI 键，不越界触碰主终端 activeId）。
 * @param {Partial<Pick<NebulaState, 'monitorView'|'monitorHostKey'|'monitorSort'|'monitorRange'|'monitorQuery'|'monitorManualExpanded'>>} patch
 */
export function updateMonitorState(patch = {}) {
  if (!patch || typeof patch !== 'object') return stateDomains.monitor;
  if ('monitorView' in patch) state.monitorView = patch.monitorView;
  if ('monitorHostKey' in patch) state.monitorHostKey = patch.monitorHostKey ?? null;
  if ('monitorSort' in patch) state.monitorSort = patch.monitorSort;
  if ('monitorRange' in patch) state.monitorRange = patch.monitorRange;
  if ('monitorQuery' in patch) state.monitorQuery = String(patch.monitorQuery ?? '');
  if ('monitorManualExpanded' in patch) state.monitorManualExpanded = Boolean(patch.monitorManualExpanded);
  return stateDomains.monitor;
}

/**
 * 受控更新工作区与终端布局控制字段。
 * @param {Partial<Pick<NebulaState, 'activeTabId'|'workspace'|'broadcast'>>} patch
 */
export function updateWorkspaceState(patch = {}) {
  if (!patch || typeof patch !== 'object') return stateDomains.workspace;
  if ('activeTabId' in patch) state.activeTabId = patch.activeTabId ?? null;
  if ('workspace' in patch && patch.workspace && typeof patch.workspace === 'object') {
    state.workspace = { ...state.workspace, ...patch.workspace };
  }
  if ('broadcast' in patch) state.broadcast = patch.broadcast instanceof Set ? patch.broadcast : null;
  return stateDomains.workspace;
}

/**
 * 受控更新 AI 运行态字段（线程真源仍以 aiThreads Map 为准）。
 * @param {Partial<Pick<NebulaState, 'activeThreadId'|'aiModels'|'aiSelected'|'aiReference'>>} patch
 */
export function updateAiState(patch = {}) {
  if (!patch || typeof patch !== 'object') return stateDomains.ai;
  if ('activeThreadId' in patch) state.activeThreadId = patch.activeThreadId ?? null;
  if ('aiModels' in patch) state.aiModels = Array.isArray(patch.aiModels) ? patch.aiModels : [];
  if ('aiSelected' in patch) state.aiSelected = Array.isArray(patch.aiSelected) ? patch.aiSelected : [];
  if ('aiReference' in patch) state.aiReference = patch.aiReference ?? null;
  return stateDomains.ai;
}

/**
 * 清理会话级瞬态状态（断开/回收/测试复位时复用）：
 * - 传入 `sessionId`（含空串等显式参数）：仅按单会话摘除（空串为无害 no-op，绝不误清全量会话）；
 * - 未传参数（`sessionId === undefined`）：清空全部会话瞬态（保留主机库、设置与主机级监控历史）。
 * @param {string} [sessionId]
 */
export function resetSessionTransientState(sessionId) {
  if (sessionId !== undefined) {
    if (!sessionId) return;
    state.sessions.delete(sessionId);
    state.metrics.delete(sessionId);
    if (state.broadcast instanceof Set) {
      state.broadcast.delete(sessionId);
      if (state.broadcast.size === 0) state.broadcast = null;
    }
    if (state.activeId === sessionId) state.activeId = null;
    return;
  }
  state.sessions.clear();
  state.metrics.clear();
  state.activeId = null;
  state.broadcast = null;
}
