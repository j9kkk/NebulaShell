// 入口:主进程 IPC 监听、全局键盘快捷键、AI 流式回传与监控刷新调度。
import { $, api, bindMenuButton, copyText, hasOpenModal, state, toast } from '../core.js';
import { isDocumentSelectAll, isEditableTarget } from '../interaction.js';
import { executeCommand } from '../commands.js';
import { activateSessionById, activateTab, bindSelectionExplain, closeTermSearch, enqueueSshData, flushSshData, handleSessionStatus, openLogFolder, toggleSessionRecord, updateStatusbar, updateTab } from '../terminal.js';
import { aiFinishHolder, aiMarkNewContent, aiSealThinking, aiShowThinking, aiStickScroll, aiTouchRequest, appendToThreadView, clearBubbleState, closeAiDrawer, cycleAiReasoningEffort, findRequestHolder, flushThinking, markBubbleStreaming, newAiThread, openDrawerMoreMenu, openDrawerFilterMenu, renderAiDrawer, requestBatchDelete, scheduleDrawerSearch, setAiBody, setAiDrawerFilter, setBatchMode, activeAiThread, toggleAiDrawer } from '../ai.js';
import { referenceMetricsForHost } from '../ai-reference.js';
import { routeToolOutput } from '../ai-agent-ui.js';
import { redrawTargetMenu, refreshAgentHostBar } from '../ai-agent-run.js';
import { clearThreadLinks, handleLinkSessionStatus, setLinkLatency, setLinksChangeHandler } from '../ai-links.js';
import { currentMonitorHost, openMonitorHost, openMonitorOverview, recordSessionMetrics, refreshMonitorDiskUsage, refreshMonitorPorts, renderMonitorBar, renderMonitorDrawer, resetMonitorZoom, sessionIdForHost, setMonitorPortsProto, setMonitorPortsQuery, setMonitorQuery, setMonitorRange, setMonitorSort, toggleMonitorManualGroup, toggleMonitorPorts, toggleMonitorSwitcher } from '../monitor.js';
import { focusedFilePane, routeProgress, selectAllEntries, syncFilePanesForSession } from '../sftp.js';
import { rightTabShown, toggleRightTab } from '../right-panel.js';
import { appShortcutOf, digitOf, matchAction } from '../keymap.js';
import { sessionMoreItems, confirmAppClose } from './command-registry.js';
import { canAcceptSessionMetrics } from '../../shared/session-metrics.js';
import { isImeKeydown } from '../../shared/ime.js';

export function bindIpcListeners() {
/// 工具准备态(D1-3):模型正在拼工具参数时先给一行「正在准备读取文件…」,
/// 让人看得出它在干活;工具真正产出(ai:tool-output)或回合结束时撤掉。
/// 元素走 appendToThreadView,带本轮 __turn 标记,回合收口时会随步骤一起进折叠块。
const TOOL_PREP_LABELS = {
  exec: '执行命令',
  read_file: '读取文件',
  tail_file: '读取日志尾部',
  search_file: '搜索文件内容',
  list_dir: '列出目录',
  file_size: '查看文件大小',
  host_info: '读取主机信息',
  read_journal: '读取系统日志',
  edit_file: '准备修改文件',
};
const toolPrepEls = new Map();

function showToolPrep(requestId, name) {
  if (!requestId) return;
  const match = findRequestHolder(requestId);
  if (!match) return;
  const label = TOOL_PREP_LABELS[name] || '调用工具';
  let el = toolPrepEls.get(requestId);
  if (!el) {
    el = document.createElement('div');
    el.className = 'ai-tool-prep';
    el.innerHTML = '<span class="ai-spinner" aria-hidden="true"></span><span class="ai-tool-prep-text"></span>';
    toolPrepEls.set(requestId, el);
    appendToThreadView(match.thread || activeAiThread(), el);
  }
  const text = el.querySelector('.ai-tool-prep-text');
  if (text) text.textContent = `正在准备${label}…`;
}

function clearToolPrep(requestId) {
  const el = requestId ? toolPrepEls.get(requestId) : null;
  if (!el) return;
  toolPrepEls.delete(requestId);
  el.remove();
}

// 后台主机的指标推送频率与活动会话相同(3s 一档),面板里一次重绘要重建整张
// 卡片网格:合并到 120ms 内只画一次;面板没打开时完全不画。
let monitorRefreshTimer = 0;
function scheduleMonitorRefresh() {
  if (!rightTabShown('monitor') || monitorRefreshTimer) return;
  monitorRefreshTimer = setTimeout(() => {
    monitorRefreshTimer = 0;
    renderMonitorDrawer();
  }, 120);
}

  // 退出拦截:有已连接会话或未完成传输时,后端拦下关闭请求(⌘Q、⇧⌘W、红灯、
  // 窗口 ✕、Alt+F4 都汇到这里),由确认底座决定是否退出
  window.nebula.on('app:closeRequest', (payload) => {
    confirmAppClose({ transfers: payload?.transfers ?? payload?.count ?? 0, sessions: payload?.sessions ?? -1 });
  });

  // 「解释选中内容」按钮已移除:入口迁移为终端选区末尾的悬浮 🔍 按钮
  // (terminal.js bindSelectionExplain)。
  // AI 会话管理（统一走顶栏抽屉开关，已移除冗余的顶部下拉栏）
  $('#ai-thread-new').addEventListener('click', () => {
    closeAiDrawer();
    newAiThread({ focus: true });
  });
  $('#ai-drawer-toggle')?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleAiDrawer();
  });
  $('#ai-drawer-close')?.addEventListener('click', () => {
    closeAiDrawer({ focusToggle: true });
  });
  // 抽屉头唯一的低频菜单钮:清空当前对话 / 清理空对话 / 清空非置顶历史
  $('#ai-drawer-more')?.addEventListener('click', (e) => {
    e.stopPropagation();
    openDrawerMoreMenu(e.currentTarget);
  });
  $('#ai-drawer-search')?.addEventListener('input', (e) => {
    // 120ms 防抖:输入停顿后重绘;清空立即刷新(走 scheduleDrawerSearch 内部分支)。
    scheduleDrawerSearch(e.target.value);
  });
  // 内嵌漏斗：单选菜单（全部 / 当前主机 / 纯对话 / 已置顶），激活非「全部」时出 1 枚过滤标签
  $('#ai-drawer-filter')?.addEventListener('click', (e) => {
    e.stopPropagation();
    openDrawerFilterMenu(e.currentTarget);
  });
  $('#ai-drawer-filter-chip-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    setAiDrawerFilter('all');
  });
  // 批量管理底栏
  $('#ai-batch-delete')?.addEventListener('click', () => requestBatchDelete());
  $('#ai-batch-exit')?.addEventListener('click', () => setBatchMode(false));
  $('#ai-drawer-search')?.addEventListener('keydown', (e) => {
    if (isImeKeydown(e)) return;
    if (e.key === 'Escape') {
      // 我们已消费这次 Esc:标记 defaultPrevented,免得右侧栏/文档层再处理一遍。
      // (stopPropagation 让事件到不了那些监听器,但 prevented 语义要自己给全。)
      e.preventDefault();
      e.stopPropagation();
      closeAiDrawer({ focusToggle: true });
    }
  });

  window.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.isComposing) return;
    // 键位从 keymap 匹配:绑定与提示共用同一张表,自定义键位对两者同时生效。
    // 命中应用快捷键先 preventDefault,再判断当前能否执行:macOS 上网页没消费的
    // ⌘ 键会落到原生菜单(默认菜单的 ⌘W 是"关闭窗口"),弹窗/菜单/输入框里
    // 按 ⌘W 曾因此直接关掉应用。
    const action = appShortcutOf(e);
    if (action) e.preventDefault();
    if (hasOpenModal()) return;
    // 命令面板是键盘总入口:焦点在终端、输入框里,或下拉 / 右键菜单打开时都能打开
    if (action === 'palette.open') { executeCommand(action); return; }
    if (!$('#ctx-menu').classList.contains('hidden')) return;
    // 在 AI 面板内按快捷键新建会话
    if (matchAction('ai.newThread', e) && rightTabShown('ai') && document.activeElement?.closest?.('#ai-panel, #ai-drawer, #rp-ai')) {
      e.preventDefault();
      closeAiDrawer();
      newAiThread({ focus: true });
      return;
    }
    // 在 AI 面板内或模型菜单打开时按快捷键切换思考强度
    if (matchAction('ai.cycleEffort', e) && (rightTabShown('ai') && document.activeElement?.closest?.('#ai-panel, #ai-model-menu, #rp-ai') || !$('#ai-model-menu')?.classList.contains('hidden'))) {
      e.preventDefault();
      cycleAiReasoningEffort();
      return;
    }
    const terminalInput = !!e.target.closest?.('.term-pane:not(.file-pane)');
    if (isEditableTarget(e.target) && !terminalInput) return;
    if (action === 'tab.switch') {
      const target = [...state.tabs.keys()][digitOf(e) - 1];
      if (target) activateTab(target);
      return;
    }
    if (action) { executeCommand(action); return; }
    // 文件分屏内的全选(OS 原生 Mod+A:macOS ⌘A / Windows·Linux Ctrl+A)。
    // 焦点在路径栏等输入框时由上面的 isEditableTarget 早退,保留输入框原生全选。
    if (matchAction('files.selectAll', e) && !terminalInput
      && (e.target.closest?.('.term-pane.file-pane') || document.activeElement?.closest?.('.term-pane.file-pane'))) {
      e.preventDefault();
      import('../sftp.js').then((m) => { const p = m.focusedFilePane(); if (p) m.selectAllEntries(p); });
      return;
    }
    if (e.key !== 'Escape') return;
    if (!$('#term-search').classList.contains('hidden')) closeTermSearch();
  });
  // 界面本身不做全选:输入框、终端、文件分屏的全选各自处理,落到 body 上的
  // 文档级全选只会把整个界面的文字和图标刷成选区
  document.addEventListener('selectstart', (e) => { if (isDocumentSelectAll(e)) e.preventDefault(); });

  // 主进程事件
  window.nebula.on('ssh:data', ({ sessionId, data }) => {
    const s = state.sessions.get(sessionId);
    if (!s) return;
    // 高频 ssh:data 按会话微批合帧后写入(严格 FIFO),见 terminal/session.js:
    // term.write 是异步的,合帧能省掉逐包解析/重排;首个数据块由 flush 回调做首帧重算。
    enqueueSshData(s, data);
  });
  window.nebula.on('ssh:status', (payload) => {
    const { sessionId, state: st, label } = payload;
    // 无头链接会话不在 state.sessions 里：先交给链接池按 sessionId 前缀判定归属。
    // 掉线由链接池标记 disconnected 并 emit —— 范围**不摘**（断链不是用户取消授权），
    // 弹框行、胶囊、底栏就地变成「已断开 + 重连」，用户自己决定重连还是移出。
    if (handleLinkSessionStatus(payload)) return;
    const s = state.sessions.get(sessionId);
    if (!s) return;
    // 断开前把积压的数据立即冲刷掉,别让最后一段输出(通常是断因)丢在队列里。
    if (st !== 'connected') flushSshData(s);
    if (!handleSessionStatus(payload)) return;
    if (label) { s.label = label; updateTab(s); }
    if (st !== 'connected') {
      state.metrics.delete(sessionId);
      // 指标删掉后要重绘:活动会话刷状态栏监控条,后台会话刷监控抽屉
      if (state.activeId === sessionId) renderMonitorBar();
      else renderMonitorDrawer();
    }
    // 文件分屏联动:标签内连接态变化 → 全断灰显 / 恢复连接自动刷新
    syncFilePanesForSession(sessionId);
  });
  window.nebula.on('ssh:metrics', (m) => {
    if (!m || !m.sessionId) return;
    // 入口拒绝已关闭/断开/旧连接代次的迟到监控事件,避免重建已清理记录或污染重连后的新代;
    // 同代新连接的首帧携带精确 connectionEpoch 时即便略早于 ssh:status 到达也放行不丢。
    const s = state.sessions.get(m.sessionId);
    if (!canAcceptSessionMetrics(s, m)) return;
    // 后台主机的采样也要收:监控面板按主机聚合展示所有会话,不再只认活动会话。
    state.metrics.set(m.sessionId, m);
    recordSessionMetrics(m.sessionId, m);
    // 状态栏遥测胶囊只反映活动会话(契约不变);监控抽屉统一走 120ms 节流合并刷新,
    // 不让活动会话每 3s 绕过节流直调 renderMonitorDrawer。
    if (m.sessionId === state.activeId) renderMonitorBar({ deferDrawer: true });
    scheduleMonitorRefresh();
  });
  // 会话录制状态:后端是唯一事实源,这里只做镜像。started/stopped 由发起方
  // (toggleSessionRecord / 关闭会话)弹提示,事件不再重复;error/dropped 由事件弹。
  window.nebula.on('log:state', (st) => {
    if (!st) return;
    const session = state.sessions.get(st.sessionId);
    // 后端在 state.logs 临界区内为每次状态迁移分配全局单调 seq：
    // - 带权威 seq 时以 seq 为唯一时序依据：更小 seq（或同 seq 冲突文件）视为过时通知直接丢弃
    //   （含旧 auto 与过时 error/dropped 提示）；更大 seq 一律生效，避免当前为 A 时 B 先到
    //   stopped(seq3) 被按文件名丢弃、随后后到 auto(seq2) 反而把 B 误标为运行中。
    // - 无 seq 兼容路径沿用 started/auto 放行 + stopped/error/dropped 按文件名过滤。
    const hasSeq = typeof st.seq === 'number' && Number.isFinite(st.seq) && st.seq > 0;
    const prevSeq = typeof session?.logSeq === 'number' && Number.isFinite(session.logSeq) ? session.logSeq : 0;
    const fileMatches = !st.file || !session?.logFile || session.logFile === st.file;
    const staleSeq = !!session && hasSeq && prevSeq > 0
      && (st.seq < prevSeq || (st.seq === prevSeq && !fileMatches));
    if (staleSeq) return;
    const newRun = st.reason === 'started' || st.reason === 'auto';
    if (session && (hasSeq || newRun || fileMatches)) {
      if (hasSeq && st.seq > prevSeq) session.logSeq = st.seq;
      session.logActive = !!st.active;
      if (st.file) session.logFile = st.file;
      if (st.bytes != null) session.logBytes = st.bytes;
      // 事件带 format:录制是否可回放(cast)决定停止后给不给「立即回放」,徽标文案不分叉
      if (st.format) session.logFormat = st.format;
      updateTab(session);
      if (state.activeId === st.sessionId) updateStatusbar(session);
    }
    if (st.reason === 'error') {
      toast(`会话录制写入失败，已停止录制：${st.message || '未知原因'}${st.name ? `（${st.name}）` : ''}`, 'error', { action: { label: '打开录像文件夹', run: openLogFolder } });
    } else if (st.reason === 'dropped') {
      toast(`磁盘写入跟不上，会话录制丢失部分输出，已在文件里标注${st.name ? `（${st.name}）` : ''}`, 'warn');
    }
  });
  // 会话条「⋯」更多菜单(E2:日志 / 清屏 / 只读 / 广播 / AI 诊断)
  if ($('#btn-session-more')) {
    bindMenuButton($('#btn-session-more'), sessionMoreItems, { label: '更多会话操作', placement: 'top', alignRight: true });
  }
  // 会话底条的遥测胶囊(整颗是一个按钮)打开/切换右侧「监控」抽屉
  $('#monitor-bar')?.addEventListener('click', () => toggleRightTab('monitor'));
  // E3:断开态双层诊断卡按钮(立即重连 / 用 AI 诊断 / 复制技术诊断详情)
  // 目标取监控面板当前查看的主机代表会话,而不是写死 state.activeId ——
  // 面板焦点与主终端解耦后,断开的可能不是主终端那一台。
  $('#rp-diag-reconnect')?.addEventListener('click', () => {
    const sessionId = sessionIdForHost();
    if (sessionId) executeCommand('session.reconnect', { sessionId });
  });
  $('#rp-diag-ai')?.addEventListener('click', () => {
    const sessionId = sessionIdForHost();
    // 断开态诊断卡里的原始错误快照一并带上:AI 才有真实报错可看
    const raw = ($('#rp-diag-raw')?.textContent || '').trim();
    if (sessionId) executeCommand('session.diagnose', { sessionId, raw });
  });
  // D2-2：带指标快照问 AI（当前采样 + 峰值/均值 → 轻量 chip，不自动发送）
  $('#rp-mon-ask-ai')?.addEventListener('click', () => {
    const host = currentMonitorHost();
    if (host) referenceMetricsForHost(host);
  });
  $('#rp-diag-copy')?.addEventListener('click', async () => {
    const target = $('#rp-diag-target')?.textContent || '';
    const status = $('#rp-diag-status')?.textContent || '';
    const summary = $('#rp-diag-summary')?.textContent || '';
    const raw = $('#rp-diag-raw')?.textContent || '';
    const payload = `目标主机: ${target}\n会话状态: ${status}\n诊断摘要: ${summary}\n原始错误:\n${raw}`;
    const ok = await copyText(payload);
    toast(ok ? '已复制诊断信息' : '复制失败', ok ? 'ok' : 'error');
  });
  // 会话状态变更时同步右侧监控抽屉(含断开态诊断卡)
  document.addEventListener('nebula:session-status', () => renderMonitorDrawer());

  /* E3 多主机监控面板交互。卡片内容随指标刷新整体重建,故全部走事件委托:
     一次绑定,重绘后仍然有效。核心约束是「监控焦点与主终端解耦」——
     点卡进 L2、L2 内切主机都只改 state.monitorView / monitorHostKey,
     只有显式「切到终端」才激活对应会话的主终端。 */
  const monPage = $('#rp-monitor');
  monPage?.addEventListener('click', (event) => {
    const sortBtn = event.target?.closest?.('[data-mon-sort]');
    if (sortBtn) { setMonitorSort(sortBtn.dataset.monSort); return; }
    // 时间范围分段器:改全局 state.monitorRange,setMonitorRange 内部重绘 L1+L2
    const rangeBtn = event.target?.closest?.('[data-mon-range]');
    if (rangeBtn) { setMonitorRange(rangeBtn.dataset.monRange); return; }
    const protoBtn = event.target?.closest?.('[data-ports-proto]');
    if (protoBtn) { setMonitorPortsProto(protoBtn.dataset.portsProto); return; }
    const action = event.target?.closest?.('[data-mon]');
    if (!action || !monPage.contains(action)) return;
    const hostKey = action.dataset.host || '';
    switch (action.dataset.mon) {
      case 'open-l2':
        openMonitorHost(hostKey);
        break;
      case 'pick-host':
        // 面板内切主机:只移动监控焦点,不动主终端
        openMonitorHost(hostKey);
        break;
      case 'jump-term': {
        const sessionId = sessionIdForHost(hostKey);
        if (sessionId) activateSessionById(sessionId);
        break;
      }
      case 'reconnect': {
        const sessionId = sessionIdForHost(hostKey);
        if (sessionId) executeCommand('session.reconnect', { sessionId });
        break;
      }
      case 'toggle-manual':
        toggleMonitorManualGroup();
        break;
      case 'refresh-disk':
        refreshMonitorDiskUsage();
        break;
      case 'refresh-ports':
        refreshMonitorPorts();
        break;
      case 'toggle-ports':
        toggleMonitorPorts();
        break;
      case 'copy-port': {
        const val = String(action.dataset.copy || '').trim();
        if (val) {
          copyText(val).then((ok) => toast(ok ? `已复制 ${val}` : '复制失败', ok ? 'ok' : 'error'));
        }
        break;
      }
      default:
        break;
    }
  });
  // L2 顶栏:返回总览 / 主机快切菜单 / 切到终端 / 重置时间缩放
  $('#rp-mon-back')?.addEventListener('click', () => openMonitorOverview());
  $('#rp-mon-switcher')?.addEventListener('click', () => toggleMonitorSwitcher());
  $('#rp-mon-l2-zoom-reset')?.addEventListener('click', () => resetMonitorZoom());
  $('#rp-mon-jump-term')?.addEventListener('click', () => {
    const sessionId = currentMonitorHost()?.primarySession?.sessionId;
    if (sessionId) activateSessionById(sessionId);
  });
  // L1 搜索(主机 >=5 台时才有搜索框)
  $('#rp-mon-search')?.addEventListener('input', (event) => setMonitorQuery(event.target.value));
  $('#rp-mon-search-clear')?.addEventListener('click', () => {
    setMonitorQuery('');
    $('#rp-mon-search')?.focus();
  });
  // L2 监听端口筛选
  $('#rp-mon-ports-search')?.addEventListener('input', (event) => setMonitorPortsQuery(event.target.value));
  $('#rp-mon-ports-search-clear')?.addEventListener('click', () => {
    setMonitorPortsQuery('');
    $('#rp-mon-ports-search')?.focus();
  });
  // 快切菜单的点外关闭与 Esc 统一交给全局 overlay-manager(单一弹层栈);
  // 窄屏 body.rp-overlay 下 Esc 先收菜单、再收监控抽屉。
  // 录制徽标悬停:录制中时查一次后端,刷新已落盘的大小(悬停提示)
  const refreshLogHover = () => {
    const s = state.sessions.get(state.activeId);
    if (!s || !s.logActive || s.logBusy) return;
    api('log:status', { sessionId: s.sessionId }).then((r) => {
      if (!s.logActive || !r || r.bytes == null) return;
      const prevSeq = typeof s.logSeq === 'number' && Number.isFinite(s.logSeq) ? s.logSeq : 0;
      const respSeq = typeof r.seq === 'number' && Number.isFinite(r.seq) ? r.seq : 0;
      if (respSeq > 0 && respSeq < prevSeq) return;
      if (r.file && s.logFile && r.file !== s.logFile) return;
      if (respSeq > prevSeq) s.logSeq = respSeq;
      s.logBytes = r.bytes;
      if (state.activeId === s.sessionId) updateStatusbar(s);
    }).catch(() => {});
  };
  $('#log-badge')?.addEventListener('mouseenter', refreshLogHover);
  // 进度按归属路由:任务中心(taskId)+ 会话/目录匹配的视图状态栏,
  // 不再把 A 主机的进度覆盖到 B 的面板上。
  window.nebula.on('sftp:progress', routeProgress);
  window.nebula.on('ai:progress', ({ requestId }) => {
    // 心跳:响应头到达、role/usage/keep-alive 等非内容帧都会触发。
    // 空闲超时的语义因此是"配置的秒数内后端一个活跃信号都没有",而不是
    // "这么久没吐正文" —— 思考型模型纯推理期不再被误判超时。
    aiTouchRequest(requestId);
  });
  window.nebula.on('ai:thinking', ({ requestId, text }) => {
    const match = findRequestHolder(requestId);
    if (!match) return;
    const h = match.holder;
    aiTouchRequest(requestId);
    h.thinking = (h.thinking || '') + text;
    // 首帧到达时刻：胶囊「已深度思考 · Ns」的起点。合帧/同帧收尾都会让渲染
    // 晚于这一刻，用渲染时刻计时会把时长低估。
    if (!h.thinkStartedAt) h.thinkStartedAt = Date.now();
    if (!h.bubble) return;
    // 思考帧按 rAF 合帧:逐 token 直接写 DOM 会让折叠头/摘要每帧重排,
    // 长推理(数十秒、上千帧)会明显掉帧。合帧后视觉上仍是连续增长。
    if (h.thinkRaf) return;
    h.thinkRaf = requestAnimationFrame(() => {
      h.thinkRaf = 0;
      if (h.cancelled || !h.bubble) return;
      const stateNow = h.bubble.dataset.responseState;
      // 回合已收尾(completed/aborted/failed):迟到的思考帧不能再把气泡拉回流式态
      if (stateNow !== 'streaming' && stateNow !== 'pending') return;
      markBubbleStreaming(h.bubble);
      aiShowThinking(h.bubble, h.thinking || '', { startedAt: h.thinkStartedAt });
      // 思考块插入让气泡长高:纯思考阶段(推理型模型可长达数十秒)也要跟住贴底。
      // 只在活动线程跟随,后台线程气泡增长不打扰当前阅读。
      if (match.thread?.id == null || match.thread?.id === state.activeThreadId) {
        aiMarkNewContent();
        aiStickScroll();
      }
    });
  });
  window.nebula.on('ai:delta', ({ requestId, text }) => {
    const match = findRequestHolder(requestId);
    if (!match) return;
    const { holder: h, thread } = match;
    aiTouchRequest(requestId);
    // 首个 token 到达时刻:生成速率的分母从这一刻算起。
    // 用全程耗时会掺进排队与网络等待,算出的速率没有参考意义。
    if (!h.firstTokenAt) h.firstTokenAt = Date.now();
    h.acc += text;
    if (!h.bubble) return;
    // 首个 token:撤掉"正在思考…"占位,转入流式态
    markBubbleStreaming(h.bubble);
    // 正文开始后思考已结束:头部从"思考中…"切换为收起态文案,点击仍可展开回看。
    // 同帧竞态：思考帧可能还排在 rAF 队列里（thinking → delta 同帧），先同步
    // 刷出思考块再 seal —— 否则 seal 空跑、迟到的帧反而在正文流式期建出「思考中」。
    flushThinking(h);
    aiSealThinking(h.bubble);
    // 同一帧内的多个 delta 合并成一次 DOM 写入:逐 token 直接写会让长回复
    // 每帧重排几十次(气泡在滚动容器里,每次都要重算 scrollHeight),
    // 表现为卡顿。用 rAF 合帧后视觉上仍是逐字出现。
    h.bubble.dataset.text = h.acc;
    if (!h.raf) {
      h.raf = requestAnimationFrame(() => {
        h.raf = 0;
        if (h.cancelled || !h.bubble) return;
        // 必须经 setAiBody 写进 .ai-body:直接改 textContent 会把
        // 复制按钮和内容容器一起抹掉,气泡从此渲染成空壳。
        // incremental: 块级增量 —— 已闭合的前置块 DOM 冻结(划词/横滚不被打断)。
        setAiBody(h.bubble, h.bubble.dataset.text || h.acc, { incremental: true });
        if (state.activeThreadId === thread?.id || (!thread && !state.activeThreadId)) {
          aiMarkNewContent(); // 未贴底且下方还在生成:回底胶囊亮「有新内容」
          aiStickScroll();    // 贴底才跟随;用户上滚阅读时不打扰
        }
      });
    }
  });
  window.nebula.on('ai:done', (done) => {
    const match = findRequestHolder(done.requestId);
    clearToolPrep(done.requestId);
    if (match) aiFinishHolder(done);
  });
  // 工具回合:命令输出流进对应步骤行;模型拼工具参数期间也算活跃(防空闲误判)。
  window.nebula.on('ai:tool-output', (payload) => {
    // 工具真开始产出了:准备态提示让位给步骤行
    clearToolPrep(payload?.requestId);
    routeToolOutput(payload);
  });
  window.nebula.on('ai:tool-delta', ({ requestId, name }) => {
    aiTouchRequest(requestId);
    showToolPrep(requestId, name);
  });
  // 会话主机范围与终端标签切换彻底解耦：终端标签的开关不再影响任何 AI 会话范围。
  window.addEventListener('nb:session-status', () => {
    refreshAgentHostBar();
  });
  window.nebula.on('ssh:status', () => setTimeout(refreshAgentHostBar, 0));
  // 后端延迟探活事件：AiLink 链路回填 + 终端会话 exec 瞬时失败期间就地刷新/清空 latencyMs（首帧尚未到达时建 latencyOnly 桩，绝不写假 0% 采样点）。
  window.nebula.on('ssh:latency', (p) => {
    if (!p || !p.sessionId) return;
    if (p.latencyMs != null) setLinkLatency(p);
    const s = state.sessions.get(p.sessionId);
    if (!s || !canAcceptSessionMetrics(s, p)) return;
    const existing = state.metrics.get(p.sessionId);
    if (existing) {
      existing.latencyMs = p.latencyMs ?? null;
    } else {
      state.metrics.set(p.sessionId, {
        sessionId: p.sessionId,
        latencyOnly: true,
        latencyMs: p.latencyMs ?? null,
        ...(p.epoch != null ? { epoch: p.epoch } : {}),
        ...(p.connectionEpoch != null ? { connectionEpoch: p.connectionEpoch } : {}),
      });
    }
    if (p.sessionId === state.activeId) renderMonitorBar({ deferDrawer: true });
    scheduleMonitorRefresh();
  });
  setLinksChangeHandler(() => {
    refreshAgentHostBar();
    redrawTargetMenu();
  });
  window.addEventListener('beforeunload', () => {
    for (const th of state.aiThreads?.values?.() || []) {
      if (th.scope?.length) clearThreadLinks(th);
    }
  });
  window.nebula.on('ai:error', ({ requestId, message, code }) => {
    clearToolPrep(requestId);
    const match = findRequestHolder(requestId);
    if (match) {
      const h = match.holder;
      h.failedCode = code || null;
      // 先撤等待态再写错误文案:clearBubbleState 会清掉"正在思考…"占位,
      // 反过来的话首 token 前报错会把刚写好的错误提示一起抹掉。
      if (h.bubble) {
        clearBubbleState(h.bubble);
        setAiBody(h.bubble, (h.acc ? h.acc + '\n' : '') + '⚠️ ' + message);
      }
      h.failed = message;
      aiFinishHolder({ requestId });
    }
  });
}

