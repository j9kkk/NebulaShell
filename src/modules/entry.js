// 应用入口:右键菜单、事件绑定、启动(被 app.js 引入)
import { $, activeTab, api, applyAccelTitles, askConfirm, askPrompt, bindCtxMenuDismiss, bindExternalLinks, bindMenuButton, bindModalInteractions, closeCtxMenu, closeModal, copyText, hasOpenModal, openModal, PLATFORM, setModalDismissHandler, showCtxMenu, state, toast } from './core.js';
import { bindOverlayManager, closeAllOverlays } from './overlay-manager.js';
import { isDocumentSelectAll, isEditableTarget } from './interaction.js';
import { createSequenceFilter } from '../shared/term-text.js';
import { ctxSections } from '../shared/menu-spec.js';
import { bindCommandButtons, commandMenuItem, commandState, executeCommand, listCommands, refreshCommandStates, registerCommand } from './commands.js';
import { activateSession, activateSessionById, activateTab, addFilePane, applyTheme, autoLayoutTab, bindPaneToolbars, bindTabStrip, openTabList, filePaneBlocker, bindSelectionExplain, clearActiveTerm, closeActivePane, closeTab, closeTermSearch, disconnectSession, doTermSearch, firstPaint, fitAllVisible, focusedPaneId, handleSessionStatus, leafCount, maxPaneCapacity, newTabWithPicker, openBroadcastPicker, openLogFolder, openTermSearch, paneOwner, readClipboardText, reconnectSession, recordTarget, renameTab, scheduleResizeSync, scheduleWorkspaceLayout, splitActive, togglePaneZoom, toggleReadonly, toggleSessionRecord, toggleTabTiling, toggleSessionLog, updateStatusbar, updateTab } from './terminal.js';
import { addHostTag, clearHostPrivateKey, onHostSecretInput, openFingerprints, openHostModal, refreshHosts, removeHostTag, renderHosts, renderTagMenu, saveHostModal, saveUiPrefs, setHostAuthMode, setHostProtocol, toggleAuthRows, toggleHostSecret, toggleJumpMenu, toggleProtocolRows, toggleTagMenu, uiPrefs, updateSessionLogHint } from './hosts.js';
import { bindHostLibrary, openHostLibrary } from './host-library.js';
import { activeRdpPane, bindRdpEvents, disconnectRdpPane, reconnectRdpPane } from './rdp.js';
import { openExportDialog, openImportDialog, setupTransfer } from './transfer.js';
import { bindRailCards, closeRailCard, refreshRailState } from './rail-cards.js';
import { closeCloudForm, cloudFetchAll, cloudImportSelected, editCloudAccount, onCloudSecretInput, refreshCloudAccounts, saveCloudAccountFromForm, syncCloudFormLabels, toggleCloudSecretVisibility } from './cloud.js';
import { addManualAiModel, aiDiagnose, aiFinishHolder, aiMarkNewContent, aiSend, aiSealThinking, aiShowThinking, aiStickScroll, aiTestConnection, aiTouchRequest, appendToThreadView, bindAiCodeActions, bindAiScroll, clearBubbleState, closeAiDrawer, closeContextPopover, closeModelConfigModal, closeModelMenu, closeModelPicker, confirmModelPicker, cycleAiReasoningEffort, delayCloseContextPopover, discardModelConfigDraft, ensureDefaultAiThread, fetchAiModels, fillPreset, filterModelPicker, findRequestHolder, flushThinking, hideAiChipWarn, isAiDrawerOpen, loadAiThreadsFromDisk, markBubbleStreaming, movePickerSelection, newAiThread, onAiApiKeyInput, onAiEndpointChange, openAiBubbleMenu, openContextPopover, openDrawerMoreMenu, openDrawerFilterMenu, openModelMenu, pickerSelectAll, selectAiReasoningEffort, redactComposerDraft, redactTextViaIpc, runManualCompact, takePendingSecretSend, refreshAiModels, refreshSecretGuard, refreshThreadUi, renderAiDrawer, renderAiMessage, renderModelReasoning, renderModelSwitch, requestBatchDelete, requestClearAiThread, requestDeleteAiThread, resetModelConfigModal, savedAiModelId, saveAiSettings, saveModelConfigModal, addEditingReasoningLevel, scheduleThreadPersist, setAiBody, setAiBusy, setAiDrawerFilter, setBatchMode, stopAiGeneration, switchAiThread, switchModel, syncReasoningThumb, threadBusy, activeAiThread, toggleAiApiKeyVisibility, toggleAiDrawer, toggleContextPopover, togglePickerFocus, updateAiContextIndicator, updateModelEffortBadge } from './ai.js';
import { referenceHostPaths, referenceMetricsForHost, referenceTerminalText } from './ai-reference.js';
import {
  clickFromMenu, closeModeMenu, closeTargetMenu, hideModeHelp, onModeMenuKeydown, onTargetMenuKeydown,
  revokeGrant, routeToolOutput, selectMode, showModeHelp, toggleModeMenu, toggleTargetMenu,
} from './ai-agent-ui.js';
import {
  applyPathPickToComposer, bindComposerEvents, closeMentionPop, handleComposerKeydown, isComposerComposing,
} from './ai-composer.js';
import { hostKeyOf, hostLabelOf } from '../shared/ai-target-state.js';
import {
  applyScopeSelection, getScopeMentionHosts, getTargetMenuData, redrawTargetMenu,
  refreshAgentHostBar, removeOutChipsFromComposer, resetExpandedFoldersForMenu, restoreOutChipsToScope,
  syncComposerScopeCheck, targetMenuHandlers,
} from './ai-agent-run.js';
import { aiLinkSession, clearThreadLinks, handleLinkSessionStatus, setLinkLatency, setLinksChangeHandler } from './ai-links.js';
import { addSnippet, currentMonitorHost, openMonitorHost, openMonitorOverview, openSnippetsModal, recordSessionMetrics, renderMonitorBar, renderMonitorDrawer, renderSnippets, sessionIdForHost, setMonitorQuery, setMonitorSort, toggleMonitorManualGroup, toggleMonitorSwitcher } from './monitor.js';
import {
  filePaneBookmarks, filePaneFromEl, focusedFilePane, paneSnapshot, routeProgress,
  selectAllEntries, syncFilePanesForSession, uploadLocalPaths,
} from './sftp.js';
import { bindTransferUi, confirmTransferInterrupt, lastDownloadLocation, revealLastDownload } from './file-transfer.js';
import { bindSettings, dismissSettings, openSettings, settingsOpen, settingsSection } from './settings.js';
import { openCastPlayer, setCastRecordBridge } from './cast-player.js';
import { bindRemoteEditor, ed as remoteEditorState, isEditorOpen, openRemoteEditor, saveRemoteEditor } from './remote-editor.js';
import { bindRightPanel, rightPanelOpen, rightPanelTab, rightTabShown, setRightPanel, toggleRightTab } from './right-panel.js';
import { bindBatchUi, bindHistoryPage, openBatchModal, openForwardModal, openHistoryModal, saveForwardRule } from './tools.js';
import { accelSpec, appShortcutOf, digitOf, invalidateKeymapCache, matchAction } from './keymap.js';
import { bindPalette, isPaletteOpen, openPalette, paletteInput, paletteSnapshot } from './palette.js';
import { buildNativeMenu, nativeMenuSnapshot } from './native-menu.js';
import { bindWindowControls, toggleFullscreen } from './window-controls.js';
import { buildMenubar, menubarSnapshot } from './menubar.js';
import { hydrateIcons } from '../shared/icons.js';
import { bindUpdaterUi, hasAvailableUpdate, openUpdaterSection, setAboutOpener, startUpdater } from './updater.js';
import { installUiContract } from './ui-contract.js';

export function termFromEvent(e) {
  const paneEl = e.target && e.target.closest ? e.target.closest('.term-pane') : null;
  if (!paneEl) return null;
  const sid = paneEl.dataset.session;
  return sid ? state.sessions.get(sid) || null : null;
}

/// 终端右键 = **光标下这一格**的内容与开关,按全应用统一的 5 组顺序排:
/// ① 常用编辑 → ② 文件操作 → ③ 视图/分屏 → ④ 复制/移动 → ⑤ 高级/危险(置底)。
/// 布局类(分屏/放大/关闭)、连接类(断开·重连)、广播、端口转发都在标签菜单里 ——
/// 它们的对象是"标签/连接",不是这一格的内容;「新增文件分屏」的对象是本格的
/// 远程目录,所以留在一级(2 步直达当前会话的文件面板)。状态栏按钮只作用活动格,
/// 右键菜单才是唯一能对非活动格下手的地方。
/// 复制/粘贴同样走命令注册表:禁用态(只读/未连接/无选区)与原因条只写一处。
export function openTermCtxMenu(e, session) {
  const term = session.term;
  // 选区文本在"菜单打开时"快照:若等点击菜单项时再读 getSelection,
  // 选区可能已被右键/焦点变化清掉,复制到的就是空串或别的内容
  // (用户视角的"复制无效/复制错内容")。
  const selText = (() => { try { return term.getSelection() || ''; } catch { return ''; } })();
  const ctx = { sessionId: session.sessionId, paneId: session.paneId, tabId: session.tabId, selectionText: selText };
  const item = (id, overrides) => commandMenuItem(id, ctx, overrides);
  showCtxMenu(e.clientX, e.clientY, ctxSections([
    // ① 常用编辑:光标这一格的内容操作
    [item('term.copy'), item('term.paste'), item('term.selectAll'), item('session.search')],
    // ② 文件操作:本格会话的日志落盘
    [item('session.log')],
    // ③ 视图/分屏:文件分屏与本格相关(它的远程目录就是这一格的 cwd)
    [item('tab.file.add'), item('pane.split'), item('session.clear'), item('session.readonly')],
    // ④ 复制/移动:输入与内容外送
    [
      item('tools.broadcast'),
      // tips 与原 AI 面板「诊断报错」按钮的 title 一致
      {
        label: '引用到 AI 追问',
        icon: 'sparkles',
        tooltip: '把选中的输出作为上下文带进 AI 对话',
        keywords: ['ai', 'quote', 'selection', 'yy', 'yinyong'],
        disabled: !selText,
        reason: '没有选中的内容',
        run: () => { referenceTerminalText(selText, { session }); },
      },
    ],
    // ⑤ 高级/危险:诊断会读取输出片段,断开连接会终止本格会话
    [
      item('session.diagnose', { tooltip: '只取最后一次输入的命令及其控制台输出,让 AI 诊断' }),
      item('session.disconnect', { danger: true }),
    ],
  ]), { label: '终端菜单' });
}

/// 侧栏「⠇」:主机域管理操作 + 列表密度视图开关。
/// 非主机域工具（批量执行、端口转发）已收口至左侧常驻导航轨，不再在此重复堆叠。
/// 项文案一律由注册表给(裸 canonical,零省略号),这里不再存第二份名字;
/// 分隔线按「新建 / 主机集合 / 视图与安全」三段收拢(原 5 条碎分隔线合并)。
function hostManageItems() {
  return ctxSections([
    [commandMenuItem('host.new'), commandMenuItem('hosts.library')],
    [commandMenuItem('cloud.import'), commandMenuItem('hosts.import'), commandMenuItem('hosts.export')],
    [commandMenuItem('settings.fingerprints'), commandMenuItem('view.hostDensity')],
  ]);
}

/// E2 会话条「⋯」更多菜单:收拢会话日志 / 清屏 / 只读 + 广播与 AI 诊断,
/// 会话条主面只留重连与断开,避免五颗灰按钮并排压迫终端区。
function sessionMoreItems() {
  return ctxSections([
    [commandMenuItem('session.log'), commandMenuItem('session.clear'), commandMenuItem('session.readonly')],
    [commandMenuItem('tools.broadcast'), commandMenuItem('session.diagnose')],
  ]);
}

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

export function bindContextMenu() {
  // 全局屏蔽原生菜单:oncontextmenu 返回 false 即阻止默认行为。
  // 文件列表行有自己的菜单(见 sftp.js openFileCtxMenu),那里 stopPropagation
  // 后不会再走到这支;这里只负责终端区与"点空白处收起"。
  window.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    // AI 气泡右键:复制 / 引用 / 重新生成 / 编辑重发(复用 #ctx-menu)
    const bubble = e.target.closest?.('.ai-msg');
    if (bubble && $('#ai-messages')?.contains(bubble)) {
      openAiBubbleMenu(bubble, e.clientX, e.clientY);
      return false;
    }
    const session = termFromEvent(e);
    if (session) openTermCtxMenu(e, session);
    else closeCtxMenu();
    return false;
  });
  bindCtxMenuDismiss();
}

/// 拖拽上传(Tauri 原生拖放)。
/// 为什么不用 HTML5 dragover/drop:Tauri 出于安全默认**禁用** webview 内的
/// HTML5 文件拖放,落到 drop 事件上的 dataTransfer.files 里拿不到本地路径
/// (f.path 为 undefined)—— 旧实现因此在真机上一律"拖了没反应"(浏览器里
/// 调试却正常)。这里改用 Tauri 的 onDragDropEvent,它给出的是绝对路径数组。
/// 仅在文件面板可见时接管:否则会把"拖到终端/其它面板"的意图也吞掉。
/// 多栏后按"命中的栏"落点:上传到那一栏的当前目录(与单栏时代一致,
/// 不因鼠标压在子目录行上而改投子目录)。
export function bindFileDrop() {
  const cur = window.__TAURI__ && window.__TAURI__.webviewWindow
    && window.__TAURI__.webviewWindow.getCurrentWebviewWindow
    && window.__TAURI__.webviewWindow.getCurrentWebviewWindow();
  if (!cur || typeof cur.onDragDropEvent !== 'function') return;
  const dpr = window.devicePixelRatio || 1;
  /// 拖放 position 的坐标语义按 wry 源码(0.55.x)核对,与 Tauri 文档不符:
  /// macOS 的 draggingLocation、Linux GTK 的 widget 坐标都是逻辑点(= CSS 像素),
  /// 只有 Windows/WebView2 的 ScreenToClient 结果是物理像素;而 Tauri JS 端
  /// 统一包装成 PhysicalPosition。照文档在 Retina Mac(dpr=2)上除以 dpr 会把
  /// 坐标砍半,命中检测永远落空 —— 表现为"拖了没反应"(浏览器/e2e 自注入
  /// 事件时两侧用了同一种错误换算,自洽通过,掩盖了这个 bug)。
  const cssPoint = (v) => (PLATFORM === 'windows' ? v / dpr : v);
  /// 命中检测:落在哪个可见文件分屏上(每个分屏自己是上传目标,主机=分屏所在标签)
  const hitPane = (pos) => {
    if (!pos || typeof pos.x !== 'number') return null;
    const x = cssPoint(pos.x);
    const y = cssPoint(pos.y);
    for (const elp of document.querySelectorAll('.term-pane.file-pane')) {
      const r = elp.getBoundingClientRect();
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
        const pane = filePaneFromEl(elp);
        const target = pane ? paneSnapshot(pane) : null;
        return pane && target && !pane.loading && !pane.stale ? { pane, target } : null;
      }
    }
    return null;
  };
  const hintOf = (pane) => pane?.el?.querySelector?.('.file-drop-hint') || null;
  const hideHints = () => { for (const h of document.querySelectorAll('.file-drop-hint')) h.classList.add('hidden'); };
  /// 有弹窗时拖放归弹窗(导入卡 / 主机库自己接 .json),而不是穿到背后仍存在的文件面板:
  /// 以前只看几何,工作区或导入卡开着时拖文件会同时触发 SFTP 上传。
  cur.onDragDropEvent(({ payload }) => {
    if (hasOpenModal()) return;
    if (payload.type === 'enter' || payload.type === 'over') {
      const hit = hitPane(payload.position);
      hideHints();
      if (hit) hintOf(hit.pane)?.classList.remove('hidden');
      return;
    }
    if (payload.type === 'leave') { hideHints(); return; }
    if (payload.type === 'drop') {
      hideHints();
      const hit = hitPane(payload.position);
      if (!hit) return;
      const paths = (payload.paths || []).filter(Boolean);
      if (!paths.length) return;
      uploadLocalPaths(paths, hit.target).catch(() => {});
    }
  });
}

/// 关于弹窗:版本号的正式归宿(此前挤在侧边栏左下角,只能读不能看)。
/// 自动升级区(检查/下载/就绪/降级/失败)由 updater.js 渲染 —— 这里只负责
/// 版本号与平台行,以及「打开即刷新状态;菜单进来就顺手检查一次」。
export async function openAbout({ checkUpdate = false } = {}) {
  const set = (id, txt) => { const el = $(id); if (el) el.textContent = txt; };
  try {
    const info = await api('app:info');
    set('#about-version', 'v' + info.version);
    set('#about-platform', PLATFORM_LABEL[info.platform] || info.platform);
  } catch {
    set('#about-version', '未知');
    set('#about-platform', PLATFORM_LABEL[PLATFORM] || PLATFORM);
  }
  openModal('#modal-about');
  await openUpdaterSection({ checkUpdate });
}

/// 平台显示名。两个来源的平台串不一致,都要认:
/// 后端 app:info 用 std::env::consts::OS(→ "macos"/"windows"/"linux"),
/// shim 的 window.nebula.platform 由 UA 推导(→ "darwin")。
const PLATFORM_LABEL = { darwin: 'macOS', macos: 'macOS', windows: 'Windows', linux: 'Linux' };

/// 侧边栏收缩:面板 + 拖拽把手同步显隐。收起时侧栏塌缩为图标窄条;展开/收起
/// 开关在顶层标题栏(位置固定,收起后仍可点),命令 panel.sidebar、快捷键与
/// 把手双击共用这一个入口。
let expandedSidebarWidth = null;
function toggleSidebar() {
  const sb = $('#sidebar');
  const collapsed = !sb.classList.contains('collapsed');
  if (collapsed) {
    expandedSidebarWidth = sb.getBoundingClientRect().width;
    sb.style.width = '';
  } else if (expandedSidebarWidth) {
    sb.style.width = Math.min(Math.max(224, expandedSidebarWidth), window.innerWidth * 0.5) + 'px';
  }
  sb.classList.toggle('collapsed', collapsed);
  sb.classList.remove('hidden');
  // 侧栏收起/展开时活动会话浮层必须落掉:它贴在侧栏内部定位,留在屏上会悬空
  closeRailCard();
  refreshRailState();
  $('#sidebar-resizer').classList.toggle('hidden', collapsed);
  syncSidebarToggle(collapsed);
  fitAllVisible();
  scheduleResizeSync();
  refreshCommandStates();
}

/// 左轨「主机」按钮的按下态(.active / aria-expanded)由命令注册表的 checked
/// 驱动,这里只维护它与侧栏的展开关系。
function syncSidebarToggle(collapsed) {
  $('#rail-hosts')?.setAttribute('aria-expanded', String(!collapsed));
}

function closeCurrent() {
  const tab = activeTab();
  if (!tab) return;
  if (leafCount(tab.layout) > 1) closeActivePane(focusedPaneId());
  else closeTab(tab.id);
}

/// 云导入:每次打开都回到账号列表视图
async function openCloudImport() {
  closeCloudForm();
  openModal('#modal-cloud');
  try {
    await refreshCloudAccounts();
  } catch (e) {
    toast('读取云账号失败：' + e.message, 'error');
  }
}

async function exportHosts(ctx) {
  // 真正的导出参数(范围 / 凭据 / 口令)与落盘在 transfer.js;这里只负责把入口
  // 收敛到迁移工作区。库内点按钮时会带上勾选的主机(见 host-library.js)。
  openExportDialog({ scope: ctx?.ids?.length ? 'ids' : 'all', ids: ctx?.ids || [] });
}

async function importHosts() {
  // 导入是「选文件 → 预检 → 提交」两段式,口令错误留在预检页重试,
  // 不再出现旧实现那种"选文件 + 弹口令 + toast"的一次性链路。
  openImportDialog();
}

/// 退出与关窗:与红灯、窗口 ✕、Alt+F4 一样走窗口 close(),由 Rust 的
/// CloseRequested 统一拦截(有会话或传输时 emit app:closeRequest 询问)。
/// 应用只有一个窗口,关掉它就是退出。
function requestWindowClose() {
  const win = window.__TAURI__?.window?.getCurrentWindow?.();
  if (!win) { toast('当前环境无法关闭窗口', 'error'); return; }
  return win.close();
}

let closePrompt = null;
/// 关闭确认:会话数优先用后端读到的值;后端读锁失败时(-1)用前端的已连接数。
async function confirmAppClose({ transfers = 0, sessions = -1 } = {}) {
  if (closePrompt) return closePrompt;
  const live = sessions >= 0 ? sessions
    : [...state.sessions.values()].filter((s) => ['connected', 'connecting'].includes(s.status)).length;
  const parts = [];
  if (live > 0) parts.push(`${live} 个已连接的会话`);
  if (transfers > 0) parts.push(`${transfers} 个未完成的传输任务`);
  const what = parts.length ? `当前有 ${parts.join('和')}。` : '可能还有进行中的会话。';
  const effect = transfers > 0 ? '退出将断开所有会话并中断传输(已完成的文件不受影响)。' : '退出将断开所有会话。';
  closePrompt = askConfirm(`${what}${effect}确定退出?`, {
    title: '退出 NebulaShell', okText: '退出', cancelText: '取消',
  }).then(async (ok) => {
    if (ok) await api('app:exit');
    return ok;
  }).finally(() => { closePrompt = null; });
  return closePrompt;
}

function setupWorkspaceCommands() {
  // 作用目标:ctx 缺省为当前焦点(活动标签、焦点窗格、活动会话);窗格工具条、
  // 右键菜单传入显式的 paneId / sessionId / tabId,只作用于该目标。
  const targetOf = (ctx) => {
    if (ctx?.paneId) {
      const tab = paneOwner(ctx.paneId, ctx.tabId || undefined);
      const pane = tab?.panes.get(ctx.paneId) || null;
      return { explicit: true, tab, pane, paneId: pane ? ctx.paneId : null, session: pane?.sessionId ? state.sessions.get(pane.sessionId) || null : null };
    }
    if (ctx?.sessionId) {
      const session = state.sessions.get(ctx.sessionId) || null;
      const tab = session ? state.tabs.get(session.tabId) || null : null;
      return { explicit: true, tab, pane: tab?.panes.get(session.paneId) || null, paneId: session?.paneId || null, session };
    }
    if (ctx?.tabId) {
      const tab = state.tabs.get(ctx.tabId) || null;
      const session = tab ? state.sessions.get(tab.sessionId) || [...state.sessions.values()].find((s) => s.tabId === tab.id) || null : null;
      return { explicit: true, tab, pane: null, paneId: null, session };
    }
    const tab = activeTab();
    const paneId = tab ? focusedPaneId() : null;
    return { explicit: false, tab, pane: paneId ? tab.panes.get(paneId) || null : null, paneId, session: state.sessions.get(state.activeId) || null };
  };
  const session = (ctx) => targetOf(ctx).session;
  const count = (ctx) => leafCount(targetOf(ctx).tab?.layout);
  // 右键菜单里的会话命令要先把该会话设为活动会话(搜索框、AI 诊断只认活动会话)
  const focusTarget = (ctx) => {
    const s = session(ctx);
    if (ctx && s && s.sessionId !== state.activeId) activateSession(s.sessionId);
    return s;
  };
  // 字段约定见 commands.js registerCommand。有 enabled 的命令都要给出 reason:
  // 菜单底部、命令面板副标题、按钮 title、读屏都显示它。
  const noSession = '没有活动会话';
  const noTab = '没有打开的标签';
  const sessionReason = (ctx) => (session(ctx) ? '会话未连接' : noSession);
  const live = (s) => !!s && ['connected', 'connecting'].includes(s.status);

  // 应用
  registerCommand('palette.open', { icon: 'command', tooltip: '搜索并执行任意命令', label: '命令面板', category: 'app', kind: 'dialog', keywords: ['command palette', 'commands', 'shortcuts', 'mlmb', 'mingling', 'kuaijiejian'], run: () => openPalette() });
  registerCommand('settings.open', { icon: 'settings', tooltip: '打开设置', label: '设置', category: 'app', kind: 'dialog',
    keywords: ['settings', 'preferences', 'font', 'theme', 'ai settings', 'model', 'api key', 'llm', 'keyboard shortcuts', 'sz', 'shezhi', '终端设置', 'zdsz', 'AI 配置', 'aipz', 'peizhi', '快捷键', 'kjj'],
    run: () => openSettings('terminal') });
  registerCommand('app.about', { icon: 'info', tooltip: '版本信息与致谢', label: '关于 NebulaShell', category: 'app', keywords: ['about', 'version', 'gy', 'guanyu', 'banben'], run: openAbout });
  // 检查更新:菜单面自动补「…」(kind: dialog);有新版本时名称带后缀,
  // 提示点与名称共用 hasAvailableUpdate() 这一条判定(启动静默检查发现新版时点亮)。
  registerCommand('app.checkUpdate', {
    icon: 'refresh', tooltip: '检查是否有新版本', label: () => (hasAvailableUpdate() ? '检查更新 (有新版本)' : '检查更新'),
    category: 'app', kind: 'dialog',
    keywords: ['update', 'check update', 'upgrade', 'gx', 'gengxin', 'jcgx'],
    run: () => openAbout({ checkUpdate: true }),
  });
  registerCommand('window.close', { icon: 'x', tooltip: '关闭当前窗口', label: '关闭窗口', category: 'app', allowInModal: true, keywords: ['close window', 'gbck', 'chuangkou'], run: requestWindowClose });
  registerCommand('app.quit', { icon: 'power', tooltip: '退出 NebulaShell', label: '退出 NebulaShell', category: 'app', allowInModal: true, keywords: ['quit', 'exit', 'tc', 'tuichu'], run: requestWindowClose });
  // 全屏:Windows/Linux 的 F11 与菜单栏「视图 › 全屏」;macOS 菜单栏用系统的「进入全屏」
  registerCommand('window.fullscreen', { icon: 'maximize', tooltip: '切换全屏显示', label: '全屏', category: 'app', keywords: ['fullscreen', 'full screen', 'quanping'], run: () => toggleFullscreen() });
  // 前置全部窗口:系统「前置全部窗口」(AppKit arrangeInFront:)只重排已可见的窗口,
  // 最小化到 Dock 的原样留在 Dock —— 用户点完看不到任何反应。走原生命令逐个
  // unminimize + show + set_focus,已最小化的窗口也会被拉回来。
  registerCommand('window.bringAllToFront', { icon: 'layout', tooltip: '还原并前置全部应用窗口', label: '前置全部窗口', category: 'app', allowInModal: true, keywords: ['bring all to front', 'front', 'qianzhi', 'qzck'], run: () => window.nebula?.bringAllToFront?.() });
  // 编辑:Windows/Linux 菜单栏的复制 / 粘贴(macOS 菜单栏用系统预定义的拷贝/粘贴),
  // 作用于活动终端,与终端右键菜单同一套行为。
  // 右键菜单在打开瞬间把选区快照进 ctx.selectionText:菜单项点击时再读
  // getSelection 会拿到空串(右键/焦点变化已经清掉选区)。
  const selectionOf = (s) => { try { return s?.term?.getSelection() || ''; } catch { return ''; } };
  const snapText = (ctx) => (typeof ctx?.selectionText === 'string' ? ctx.selectionText : null);
  registerCommand('term.copy', { icon: 'copy', tooltip: '复制终端里选中的内容', label: '复制', category: 'session', keywords: ['copy', 'fz', 'fuzhi'],
    enabled: (ctx) => { const snap = snapText(ctx); return snap === null ? !!selectionOf(session(ctx)) : snap.length > 0; },
    reason: '没有选中的内容',
    run: (ctx) => {
      const snap = snapText(ctx);
      const text = snap === null ? selectionOf(session(ctx)) : snap;
      return copyText(text).then((ok) => toast(ok ? `已复制 ${text.length} 个字符` : '复制失败：剪贴板不可用', ok ? 'success' : 'error'));
    } });
  registerCommand('term.paste', { icon: 'clipboard', tooltip: '把剪贴板内容粘贴到终端', label: '粘贴', category: 'session', keywords: ['paste', 'zt', 'zhantie'],
    enabled: (ctx) => { const s = session(ctx); return !!s && s.status === 'connected' && !s.readOnly; },
    reason: (ctx) => (!session(ctx) ? noSession : session(ctx).readOnly ? '只读会话不能粘贴' : '会话未连接'),
    run: (ctx) => {
      const s = session(ctx);
      focusTarget(ctx);
      return readClipboardText().then((text) => { if (text && !s.readOnly) s.term.paste(text); });
    } });
  // 全选:终端右键菜单与 PC 的「编辑」菜单共用这一条(键位进槽位,不再写进文案)
  registerCommand('term.selectAll', { icon: 'checkSquare', tooltip: '选中当前终端的全部内容', label: '全选', category: 'session', keywords: ['select all', 'qx', 'quanxuan'],
    enabled: (ctx) => !!session(ctx), reason: noSession,
    run: (ctx) => { const s = session(ctx); focusTarget(ctx); try { s.term.selectAll(); } catch { /* dispose 中的终端直接忽略 */ } } });

  // 标签与分屏
  registerCommand('tab.new', { icon: 'plus', tooltip: '新建一个标签页', label: '新建标签', category: 'layout', keywords: ['new tab', 'xjbq', 'biaoqian'], run: newTabWithPicker });
  registerCommand('tab.rename', { icon: 'pencil', tooltip: '重命名当前标签', label: '重命名标签', category: 'layout', kind: 'dialog', keywords: ['rename tab', 'cmm', 'cmmbq', 'chongmingming'], enabled: (ctx) => !!targetOf(ctx).tab, reason: noTab, run: (ctx) => renameTab(targetOf(ctx).tab.id) });
  registerCommand('pane.split', { icon: 'splitSquare', tooltip: '在右侧新建分屏', label: '分屏', category: 'layout', keywords: ['split', 'split pane', 'fenping', 'fp'], enabled: (ctx) => session(ctx)?.status === 'connected' && count(ctx) < maxPaneCapacity(),
    reason: (ctx) => (session(ctx)?.status !== 'connected' ? '先连接当前窗格的主机' : `当前窗口最多容纳 ${maxPaneCapacity()} 个分屏窗格`), run: (ctx) => { focusTarget(ctx); return splitActive(); } });
  // 文件分屏:与「分屏」对称的入口;显式目标时在该窗格右侧切出
  registerCommand('tab.file.add', { icon: 'folderPlus', tooltip: '在新分屏中打开远程文件', label: '新增文件分屏', category: 'layout', keywords: ['files', 'sftp', 'file manager', 'wenjian', 'wjfp', 'xzwjfp'],
    enabled: (ctx) => !filePaneBlocker(targetOf(ctx).tab?.id), reason: (ctx) => filePaneBlocker(targetOf(ctx).tab?.id),
    run: (ctx) => { const t = targetOf(ctx); addFilePane(t.tab?.id, t.explicit ? t.paneId : undefined); refreshCommandStates(); } });
  // 远程桌面分屏:只在已有 RDP 桌面窗格的标签里出现(没有桌面就没有可分的东西)。
  // 低频、目标天然是该标签的桌面,直接给菜单项而不注册命令 —— 命令表是
  // 菜单栏/native 菜单的索引面,分屏动作不属于那一层。
  // 单文件下载:在文件夹中选中该文件;批量下载:打开目标文件夹
  registerCommand('files.revealLastDownload', { icon: 'folderOpen', tooltip: '在系统文件管理器中定位最近下载', label: '在文件夹中显示最近下载', category: 'layout',
    keywords: ['downloads', 'show in folder', 'reveal', 'open folder', 'xiazai', 'zjxz', 'dkzjxzwz', 'wenjianjia'],
    enabled: () => !!lastDownloadLocation(), reason: '还没有完成的下载', run: () => revealLastDownload() });
  // 显式目标(窗格工具条 ⤢、右键菜单)时名称随状态换成「还原窗格」,不打 ✓
  registerCommand('pane.zoom', { icon: 'maximize', tooltip: '放大当前窗格或还原', label: (ctx) => {
    const t = targetOf(ctx);
    if (!t.explicit) return '放大或还原窗格';
    return t.tab?.zoomPaneId && t.tab.zoomPaneId === t.paneId ? '还原窗格' : '放大窗格';
  }, category: 'layout', keywords: ['zoom', 'maximize pane', 'fd', 'fangda', 'fdck'],
  enabled: (ctx) => {
    const t = targetOf(ctx);
    if (t.explicit && t.tab?.zoomPaneId === t.paneId && t.paneId) return true;
    return count(ctx) > 1 && (!!t.pane?.sessionId || (t.explicit && t.pane?.kind === 'file'));
  },
  reason: (ctx) => (count(ctx) <= 1 ? '当前标签只有一个窗格' : targetOf(ctx).explicit ? '连接后可放大' : '焦点窗格不是终端会话'),
  checked: (ctx) => (targetOf(ctx).explicit ? undefined : !!state.zoomPaneId),
  run: (ctx) => {
    const t = targetOf(ctx);
    if (t.explicit) return togglePaneZoom(t.paneId, t.tab.id);
    return togglePaneZoom(state.zoomPaneId || focusedPaneId());
  } });
  registerCommand('pane.reflow', { icon: 'layoutGrid', tooltip: '整理当前标签内的分屏布局', label: '整理标签分屏', category: 'layout', keywords: ['reflow', 'arrange', 'layout', 'zl', 'zhengli', 'buju'],
    enabled: (ctx) => count(ctx) > 1, reason: '当前标签只有一个窗格', run: (ctx) => autoLayoutTab(targetOf(ctx).tab?.id) });
  registerCommand('tabs.list', { icon: 'list', tooltip: '列出并切换全部标签', label: '全部标签', category: 'layout', keywords: ['all tabs', 'tab list', 'switch tab', 'qbbq', 'biaoqian', 'liebiao'], enabled: () => state.tabs.size > 0, reason: '没有打开的标签', run: () => openTabList() });
  registerCommand('workspace.tile', { icon: 'columns2', tooltip: '平铺全部标签', label: '标签平铺', category: 'layout', keywords: ['tile tabs', 'grid', 'bqpp', 'pingpu'], checked: () => state.workspace.mode === 'tiled', enabled: () => state.workspace.mode === 'tiled' || state.tabs.size >= 2, reason: '需要至少 2 个标签', run: toggleTabTiling });
  registerCommand('workspace.close', { icon: 'x', tooltip: '关闭窗格、标签或工作区', label: (ctx) => {
    const t = targetOf(ctx);
    // 无显式目标(菜单栏/命令面板)时用中性名;右侧菜单指向具体窗格才按窗格数分叉
    if (!t.explicit || !t.paneId) return '关闭窗格或标签';
    return count(ctx) > 1 ? '关闭窗格' : '关闭标签';
  }, category: 'layout', keywords: ['close', 'close pane', 'close tab', 'gb', 'guanbi'], enabled: (ctx) => !!targetOf(ctx).tab, reason: noTab,
  run: (ctx) => {
    const t = targetOf(ctx);
    if (t.explicit && t.paneId) return closeActivePane(t.paneId, t.tab.id);
    return closeCurrent();
  } });

  // 面板
  registerCommand('panel.sidebar', { icon: 'panelLeft', tooltip: '显示或收起主机侧栏', label: '主机侧栏', category: 'panel', keywords: ['sidebar', 'hosts', 'zjcl', 'cebianlan'], checked: () => !$('#sidebar').classList.contains('collapsed'), run: toggleSidebar });
  // AI 助手:左轨 #rail-ai / 主菜单「视图与面板」/ ⌘⌥B 三处共用这一条正式命令
  registerCommand('panel.ai', { icon: 'sparkles', tooltip: '显示或收起 AI 助手', label: 'AI 助手', category: 'panel', keywords: ['ai', 'assistant', 'chat', 'tools', 'right panel', 'gongjulan', 'youce', 'zhushou', 'ycgjl'], checked: () => rightTabShown('ai'), run: () => toggleRightTab('ai') });
  registerCommand('panel.monitor', { icon: 'activity', tooltip: '显示或收起主机监控', label: '主机监控', category: 'panel', keywords: ['monitor', 'metrics', 'cpu', 'memory', 'disk', 'network', 'diagnose', 'jk', 'jiankong', 'zjjk', 'xinneng'], checked: () => rightTabShown('monitor'), run: () => toggleRightTab('monitor') });
  // AI 面板内的微操作:命令面板与快捷键照常可达,不进全局主菜单
  registerCommand('ai.newThread', { icon: 'messageSquare', tooltip: '开始一段新的 AI 对话', label: '新建 AI 对话', category: 'panel', exposure: 'localOnly', keywords: ['new chat', 'ai', 'xjdh', 'xinjianduihua'], run: () => { setRightPanel(true, 'ai'); newAiThread({ focus: true }); } });
  registerCommand('ai.cycleEffort', { icon: 'brain', tooltip: '循环切换思考强度', label: '切换思考强度', category: 'panel', exposure: 'localOnly', keywords: ['reasoning', 'thinking', 'effort', 'qiehuan', 'sikaoqiangdu'], run: () => cycleAiReasoningEffort() });

  // 会话
  // 这两个管理弹窗互斥:带 modalSwitch,顶层是兄弟弹窗时仍可唤起对方(见 commands.js)
  registerCommand('session.history', { icon: 'clock', tooltip: '查看执行过的命令历史', label: '命令历史', category: 'session', kind: 'dialog', modalSwitch: true, keywords: ['history', 'command history', 'mlls', 'lishi'], run: openHistoryModal });
  registerCommand('tools.snippets', { icon: 'listChecks', tooltip: '管理常用命令片段', label: '常用命令', category: 'session', kind: 'dialog', modalSwitch: true, keywords: ['snippets', '片段', 'cyml', 'changyong', 'cypd', 'pianduan'], run: openSnippetsModal });
  registerCommand('session.search', { icon: 'search', tooltip: '在当前终端里查找文本', label: '在终端中查找', category: 'session', kind: 'dialog', keywords: ['find', 'search', 'cz', 'chazhao', 'sousuo'], enabled: (ctx) => !!session(ctx), reason: noSession, run: (ctx) => { focusTarget(ctx); return openTermSearch(); } });
  registerCommand('session.clear', { icon: 'eraser', tooltip: '清空终端可视区域', label: '清屏', category: 'session', keywords: ['clear', 'cls', 'qp', 'qingping'], enabled: (ctx) => !!session(ctx), reason: noSession, run: (ctx) => clearActiveTerm(session(ctx).sessionId) });
  // 桌面窗格没有 SSH 会话对象:这三条命令对 RDP 走自己的分支,
  // 否则按钮永远是禁用态(状态栏明明写着已连接,断开却点不动)。
  const rdpLive = () => ['connected', 'connecting', 'cert'].includes(activeRdpPane()?.phase);
  const rdpRetryable = () => ['down', 'idle'].includes(activeRdpPane()?.phase);
  // 显式目标(监控面板传入 sessionId / 窗格工具条传入 paneId)优先于「活动窗格」:
  // 活动窗格是 RDP 时,重连 SSH 主机的请求不能被 RDP 分支劫持。
  const rdpTarget = (ctx) => (targetOf(ctx).explicit ? null : activeRdpPane());
  registerCommand('session.reconnect', { icon: 'rotate', tooltip: '重新连接当前会话', label: '重新连接', category: 'session', keywords: ['reconnect', 'cl', 'chonglian'],
    enabled: (ctx) => (rdpTarget(ctx) ? rdpRetryable() : !!session(ctx) && !live(session(ctx))),
    reason: (ctx) => (rdpTarget(ctx) ? '远程桌面仍在连接中' : !session(ctx) ? noSession : session(ctx).status === 'connecting' ? '会话正在连接' : '会话已连接'),
    run: (ctx) => { const rdp = rdpTarget(ctx); return rdp ? reconnectRdpPane(rdp) : reconnectSession(session(ctx).sessionId); } });
  registerCommand('session.disconnect', { icon: 'plug', tooltip: '断开当前会话', label: '断开连接', category: 'session', keywords: ['disconnect', 'dk', 'duankai'],
    enabled: (ctx) => (activeRdpPane() ? rdpLive() : live(session(ctx)) || !!session(ctx)?.reconnectScheduled),
    reason: (ctx) => (activeRdpPane() ? '远程桌面未连接' : sessionReason(ctx)),
    run: async (ctx) => {
      const rdp = activeRdpPane();
      if (rdp) return disconnectRdpPane(rdp);
      const id = session(ctx).sessionId;
      if (await confirmTransferInterrupt([id])) disconnectSession(id);
    } });
  registerCommand('session.readonly', { icon: 'lock', tooltip: '切换只读模式，防止误输入', label: '只读模式', category: 'session', keywords: ['read only', 'readonly', 'zd', 'zhidu'],
    enabled: (ctx) => (activeRdpPane() ? activeRdpPane().phase === 'connected' : session(ctx)?.status === 'connected'),
    reason: (ctx) => (activeRdpPane() ? '远程桌面未连接' : sessionReason(ctx)),
    checked: (ctx) => (activeRdpPane() ? !!activeRdpPane().readOnly : !!session(ctx)?.readOnly),
    run: (ctx) => toggleReadonly(session(ctx)?.sessionId) });
  registerCommand('session.log', { icon: 'fileText', tooltip: '开始或停止记录本次会话输出', label: '会话日志', category: 'session', keywords: ['log', 'record', 'jlrz', 'rizhi'],
    enabled: (ctx) => { const s = session(ctx); return !!s && !s.logBusy && (s.status === 'connected' || !!s.logActive); },
    reason: (ctx) => { const s = session(ctx); if (!s) return noSession; if (s.logBusy) return '正在处理日志操作'; return '会话未连接'; },
    checked: (ctx) => !!session(ctx)?.logActive, run: (ctx) => toggleSessionLog(session(ctx).sessionId) });
  registerCommand('session.log.folder', { icon: 'folderOpen', tooltip: '打开会话日志所在文件夹', label: '打开日志文件夹', category: 'session', keywords: ['log folder', 'logs', 'rzwjj', 'rizhi'], run: () => openLogFolder() });
  registerCommand('session.replay', { icon: 'play', tooltip: '回放录制好的终端录像', label: '回放录像', category: 'session', kind: 'dialog', keywords: ['cast', 'replay', 'asciicast', 'huifang', 'luzhi'], run: () => openCastPlayer() });
  // 会话录像(.cast):与「会话日志」共用一套录制状态,只是格式固定 cast。
  // 已录像时 checked 且文案切「停止录像」,点一下就停(停止后 toast 给「立即回放」)。
  // 文案/可用性都按目标会话(session(ctx))判定:窗格工具条与右栏传入的显式目标
  // 不能被活动标签替换,否则别的会话在录时会显示错的「停止录像」。
  // 文本/原始日志运行中一律禁用:「开始录像」绝不能变成静默停掉文本日志的动作。
  registerCommand('session.record', { icon: 'video', tooltip: '开始或停止录制终端录像', label: (ctx) => { const s = session(ctx); return s && s.logActive && s.logFormat === 'cast' ? '停止录像' : '开始录像'; },
    category: 'session', keywords: ['record', 'cast', 'video', 'luzhi', 'luxiang'],
    enabled: (ctx) => { const s = session(ctx); if (!s || s.logBusy) return false; if (s.logActive && s.logFormat !== 'cast') return false; return s.status === 'connected' || !!s.logActive; },
    reason: (ctx) => { const s = session(ctx); if (!s) return noSession; if (s.logBusy) return '正在处理日志操作'; if (s.logActive && s.logFormat !== 'cast') return '会话日志正在记录中，请先停止日志'; return '会话未连接'; },
    checked: (ctx) => !!session(ctx)?.logActive && session(ctx)?.logFormat === 'cast',
    run: (ctx) => toggleSessionRecord(session(ctx).sessionId) });
  registerCommand('session.diagnose', { icon: 'brain', tooltip: '把最近的报错交给 AI 诊断', label: '用 AI 诊断报错', category: 'session', keywords: ['diagnose', 'error', 'ai', 'zdbc', 'zhenduan'], enabled: (ctx) => !!session(ctx), reason: noSession, run: async (ctx) => { focusTarget(ctx); if (await aiDiagnose(ctx?.raw)) setRightPanel(true, 'ai'); } });
  // 广播:只有"开始(选会话)/停止"两个动作 —— 退出广播看横幅,成员中途不可改
  // (2026-11 明确:要改范围就停止再重选)。逐格加入/退出已从菜单移除,
  // 相应的 broadcastMember 分支与 toggleBroadcastMember 一并下线。
  registerCommand('tools.broadcast', { icon: 'megaphone', tooltip: '把输入同步到多个会话', label: () => (state.broadcast ? '停止广播' : '广播输入'),
    kind: 'action', category: 'session', keywords: ['broadcast', 'multi input', 'gbsr', 'guangbo'],
    enabled: () => !!state.broadcast || [...state.sessions.values()].some((s) => s.status === 'connected' && !s.readOnly),
    reason: () => '没有可写入的已连接会话（只读会话不参与广播）',
    run: () => openBroadcastPicker() });
  registerCommand('tools.batch', { icon: 'hammer', tooltip: '在多台主机上批量执行命令', label: '批量执行', category: 'host', kind: 'dialog', keywords: ['batch', 'run on hosts', 'plzx', 'piliang'], run: openBatchModal });
  registerCommand('tools.forwards', { icon: 'transfer', tooltip: '管理 SSH 端口转发', label: '端口转发', category: 'session', kind: 'dialog', keywords: ['port forward', 'tunnel', 'dkzf', 'zhuanfa'],
    run: (ctx) => openForwardModal({ hostId: targetOf(ctx).explicit ? session(ctx)?.host?.id : undefined }) });

  // 主机
  registerCommand('host.new', { icon: 'server', tooltip: '添加一台新主机', label: '新建主机', category: 'host', kind: 'dialog', keywords: ['new host', 'add host', 'xjzj', 'zhuji'], run: () => openHostModal(null) });
  registerCommand('cloud.import', { icon: 'cloud', tooltip: '从云厂商导入主机列表', label: '从云导入', category: 'host', kind: 'dialog', keywords: ['cloud', 'tencent', 'aliyun', 'cydr', 'yun'], run: openCloudImport });
  registerCommand('hosts.import', { icon: 'import', tooltip: '从文件导入主机', label: '导入主机', category: 'host', kind: 'dialog', keywords: ['import hosts', 'drzj', 'daoru'], run: importHosts });
  registerCommand('hosts.export', { icon: 'export', tooltip: '把主机导出为文件', label: '导出主机', category: 'host', kind: 'dialog', keywords: ['export hosts', 'backup', 'dczj', 'daochu'], run: exportHosts });
  registerCommand('settings.fingerprints', { icon: 'shield', tooltip: '查看与管理主机指纹', label: '主机指纹', category: 'host', kind: 'dialog', keywords: ['fingerprints', 'known hosts', 'zjzw', 'zhiwen'], run: openFingerprints });
  registerCommand('hosts.library', { icon: 'server', tooltip: '批量管理主机库', label: '主机库', category: 'host', kind: 'dialog', keywords: ['library', 'manage hosts', 'batch edit', 'zjk', 'zhujiku', 'piliang'], run: openHostLibrary });
  // 列表密度:checked 让菜单显示勾选态,切换后立即重绘侧栏
  registerCommand('view.hostDensity', {
    icon: 'list', tooltip: '切换主机列表的紧凑或宽松密度', label: '紧凑列表', category: 'host',
    keywords: ['density', 'compact', 'dense', 'jc', 'jincou', 'midu'],
    checked: () => uiPrefs().hostDensity === 'compact',
    run: () => {
      const next = uiPrefs().hostDensity === 'compact' ? 'comfortable' : 'compact';
      saveUiPrefs({ hostDensity: next });
      renderHosts();
      refreshCommandStates();
    },
  });

  const buttons = {
    'btn-newtab': 'tab.new',
    'btn-reconnect': 'session.reconnect', 'btn-disconnect': 'session.disconnect',
    'btn-add-host': 'host.new', 'btn-welcome-add': 'host.new', 'btn-welcome-import': 'hosts.import', 'btn-welcome-cloud': 'cloud.import',
  };
  // 元素可能不存在(按钮随设计演进被移除到菜单里):这里必须判空,
  // 否则 boot 会在一句 TypeError 上中断,后续所有连接/终端接线都注册不上。
  for (const [id, command] of Object.entries(buttons)) {
    const el = document.getElementById(id);
    if (el) el.dataset.command = command;
  }
  bindCommandButtons();
  bindMenuButton($('#btn-host-manage'), hostManageItems, { label: '主机管理' });
  document.addEventListener('nebula:state-change', refreshCommandStates);
  document.addEventListener('nebula:modal-scope', refreshCommandStates);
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

export function bindEvents() {
  $('#btn-cloud-add-account').addEventListener('click', () => editCloudAccount(null));
  $('#cloud-form-vendor').addEventListener('change', syncCloudFormLabels);
  $('#btn-cloud-form-save').addEventListener('click', saveCloudAccountFromForm);
  $('#btn-cloud-form-cancel').addEventListener('click', closeCloudForm);
  $('#btn-reveal-cloud-secret')?.addEventListener('click', toggleCloudSecretVisibility);
  $('#cloud-form-secret')?.addEventListener('input', onCloudSecretInput);
  // 密钥帮助里的跳转链接:仅白名单控制台域名(后端 regex_lite 二次校验)
  $('#cloud-form-help').addEventListener('click', (e) => {
    const link = e.target.closest('.help-link');
    if (!link) return;
    api('app:openExternal', { url: link.dataset.url }).catch((err) =>
      toast('无法打开链接：' + err.message, 'error'),
    );
  });
  // 表单内回车 = 保存(密钥输入框不再走 askPrompt 链路)
  $('#cloud-account-form').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.tagName === 'INPUT') {
      e.preventDefault();
      saveCloudAccountFromForm();
    }
  });

  $('#host-search').addEventListener('input', renderHosts);
  // 清空钮:命令历史/常用命令同款 .search-clear-btn。清空后焦点留在输入框,
  // 便于继续输入(而不是跳到别处)。
  $('#host-search-clear').addEventListener('click', () => {
    const inp = $('#host-search');
    inp.value = '';
    renderHosts();
    inp.focus();
  });
  bindRailCards();
  $('#host-auth').addEventListener('change', toggleAuthRows);

  // 协议分段控件:唯一切换点(R1)。切换时联动端口/用户名默认值与表单行显隐
  $('#host-protocol').addEventListener('change', toggleProtocolRows);
  $('#host-protocol-slider')?.addEventListener('click', (e) => {
    const item = e.target.closest('.segmented-item');
    if (item && item.dataset.value) setHostProtocol(item.dataset.value);
  });
  $('#host-protocol-slider')?.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') { e.preventDefault(); setHostProtocol('ssh'); }
    else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') { e.preventDefault(); setHostProtocol('rdp'); }
  });

  // 认证方式滑块:点击分段项切换 + 键盘左右箭头支持
  $('#host-auth-slider')?.addEventListener('click', (e) => {
    const item = e.target.closest('.segmented-item');
    if (item && item.dataset.value) {
      setHostAuthMode(item.dataset.value);
    }
  });
  $('#host-auth-slider')?.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      e.preventDefault();
      setHostAuthMode('password');
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      e.preventDefault();
      setHostAuthMode('key');
    }
  });

  // 标签交互:点击容器聚焦输入框并展开候选菜单
  $('#host-tags-container')?.addEventListener('click', (e) => {
    if (!e.target.closest('.tag-chip')) {
      $('#host-tag-input')?.focus();
      toggleTagMenu(true);
    }
  });
  $('#host-tag-input')?.addEventListener('input', () => {
    toggleTagMenu(true);
  });
  $('#host-tag-input')?.addEventListener('focus', () => {
    toggleTagMenu(true);
  });
  $('#host-tag-input')?.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ',' || e.key === '，') && !e.isComposing) {
      e.preventDefault();
      const val = $('#host-tag-input').value.trim().replace(/^[，,]+|[，,]+$/g, '');
      if (val) {
        addHostTag(val);
        $('#host-tag-input').value = '';
        renderTagMenu('');
      }
    } else if (e.key === 'Backspace' && $('#host-tag-input').value === '') {
      const chips = $('#host-tags-list')?.querySelectorAll('.tag-chip');
      if (chips && chips.length > 0) {
        const lastTag = chips[chips.length - 1].dataset.tag;
        if (lastTag) removeHostTag(lastTag);
      }
    }
  });

  $('#btn-host-save').addEventListener('click', saveHostModal);
  $('#btn-host-cancel').addEventListener('click', () => closeModal('#modal-host'));
  $('#btn-reveal-host-password')?.addEventListener('click', () => toggleHostSecret('password'));
  $('#host-password')?.addEventListener('input', () => onHostSecretInput('password'));
  $('#btn-reveal-host-passphrase')?.addEventListener('click', () => toggleHostSecret('passphrase'));
  $('#host-passphrase')?.addEventListener('input', () => onHostSecretInput('passphrase'));
  $('#btn-clear-key')?.addEventListener('click', clearHostPrivateKey);

  $('#btn-host-add-jump')?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleJumpMenu();
  });
  $('#host-jump-chips')?.addEventListener('click', (e) => {
    if (!e.target.closest('.jump-chip')) {
      e.stopPropagation();
      toggleJumpMenu();
    }
  });

  $('#host-sessionlog')?.addEventListener('change', updateSessionLogHint);

  $('#btn-pick-key').addEventListener('click', async () => {
    try {
      const r = await api('dialog:pickKey');
      if (r) {
        state.pickedKey = r;
        $('#key-path').textContent = r.path;
        $('#btn-clear-key')?.classList.remove('hidden');
      }
    } catch (e) {
      toast('读取私钥失败：' + e.message, 'error');
    }
  });

  $('#btn-cloud-fetch').addEventListener('click', cloudFetchAll);
  $('#btn-cloud-import-selected').addEventListener('click', cloudImportSelected);
  $('#btn-cloud-close').addEventListener('click', () => closeModal('#modal-cloud'));
  const jumpToCloudSettings = () => {
    closeModal('#modal-cloud');
    openSettings('cloud');
  };
  $('#btn-cloud-manage-accounts')?.addEventListener('click', jumpToCloudSettings);
  $('#btn-cloud-guide-config')?.addEventListener('click', jumpToCloudSettings);

  bindRightPanel();
  bindHistoryPage();
  bindSettings();
  $('#btn-ai-cancel').addEventListener('click', dismissSettings);
  // 设置窗口任何方式关闭(Esc、遮罩、各分区的取消/保存)都走统一出口:回滚主题预览+丢弃 AI 分区草稿
  setModalDismissHandler('#modal-settings', dismissSettings);
  setModalDismissHandler('#modal-model-picker', closeModelPicker);
  $('#ai-baseurl').addEventListener('input', onAiEndpointChange);
  $('#ai-protocol').addEventListener('change', onAiEndpointChange);
  $('#ai-model-inline').addEventListener('keydown', (event) => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); addManualAiModel(); } });
  // 点列表框空白处(chip 之间/空态提示)把焦点交给输入框,让整个框看起来可输入
  $('#ai-model-chips').addEventListener('click', (event) => {
    if (!event.target.closest('.model-chip, .model-chips-input')) $('#ai-model-inline').focus();
  });
  $('#btn-ai-save').addEventListener('click', saveAiSettings);
  $('#btn-reveal-ai-apikey')?.addEventListener('click', toggleAiApiKeyVisibility);
  $('#ai-apikey')?.addEventListener('input', onAiApiKeyInput);
  $('#btn-ai-test').addEventListener('click', aiTestConnection);
  $('#ai-provider').addEventListener('change', () => fillPreset($('#ai-provider').value));
  $('#btn-ai-fetch-models').addEventListener('click', fetchAiModels);
  $('#btn-model-picker-ok').addEventListener('click', confirmModelPicker);
  $('#btn-model-picker-cancel').addEventListener('click', closeModelPicker);
  $('#btn-model-picker-all').addEventListener('click', () => pickerSelectAll(true));
  $('#btn-model-picker-none').addEventListener('click', () => pickerSelectAll(false));
  $('#model-picker-search').addEventListener('input', (e) => filterModelPicker(e.target.value));
  $('#model-picker-search').addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); movePickerSelection(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); movePickerSelection(-1); }
    // 空格切换勾选:多选列表的常规操作,不能像单选那样回车即关闭
    else if (e.key === ' ') { e.preventDefault(); togglePickerFocus(); }
    else if (e.key === 'Enter') { e.preventDefault(); confirmModelPicker(); }
  });

  // 编辑模型能力配置弹窗
  $('#btn-model-config-cancel')?.addEventListener('click', closeModelConfigModal);
  // Esc / 点遮罩 / X 也走 closeModal:统一在 dismiss 闸门里丢弃未保存的显示名草稿
  setModalDismissHandler('#modal-model-config', () => { discardModelConfigDraft(); return true; });
  $('#btn-model-config-save')?.addEventListener('click', saveModelConfigModal);
  $('#btn-model-config-reset')?.addEventListener('click', resetModelConfigModal);
  $('#btn-cfg-add-level')?.addEventListener('click', () => addEditingReasoningLevel());
  $('#cfg-reasoning-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); addEditingReasoningLevel(); }
  });
  // 模型选择:触发钮开菜单,菜单项切换,「管理模型」进 AI 设置;
  // 面板外点击/Esc/窗口缩放 关闭。菜单定位 fixed,不随面板滚动。
  $('#ai-model-trigger').addEventListener('click', () => {
    // 0 模型:无可切换项,点击语义变为"去配置"——直达 AI 设置分区
    // (分支放这里:openSettings 在 settings.js,ai.js 反向导入会成环)
    if (!savedAiModelId() && $('#ai-model-menu').classList.contains('hidden')) {
      closeAllOverlays({ kinds: ['popover'], reason: 'open-settings' });
      openSettings('ai');
      return;
    }
    const menu = $('#ai-model-menu');
    if (menu.classList.contains('hidden')) openModelMenu();
    else closeModelMenu();
  });
  $('#ai-model-menu-list').addEventListener('click', (e) => {
    const item = e.target.closest('.ai-model-menu-item');
    if (!item) return;
    closeModelMenu();
    switchModel(item.dataset.model).then(renderModelSwitch).catch(() => {});
  });
  $('#ai-reasoning-slider')?.addEventListener('input', (e) => {
    const current = savedAiModelId() || '';
    const models = state.aiSelected || [];
    const active = models.find((m) => m.id === current);
    const levels = active?.reasoning?.levels || [];
    const val = Number(e.target.value);
    if (levels[val]) {
      const th = activeAiThread();
      if (th) th.reasoningEffort = levels[val];
      // 显示面(当前值 / aria-valuetext / 刻度 aria-current / 滑块行程 / 徽标)
      // 统一在 ai.js 里更新:档位名要按模型级 labels 解析,分散写就会漏掉某处。
      selectAiReasoningEffort(levels[val]);
      return;
    }
    // 档位表还没同步(极端竞态)时至少把可视滑块跟上,别让拇指原地不动
    syncReasoningThumb(val, { animate: true });
  });
  // 只有"按下后确实移动了"才算拖拽:单击轨道/按下不动时保持过渡,值一步跨到
  // 目标档位是平滑滑过去的。pointerdown 就加 .dragging 会让单击也瞬移。
  const reasoningWrap = $('#ai-reasoning-slider-wrap');
  const reasoningSlider = $('#ai-reasoning-slider');
  let reasoningDown = null;
  reasoningSlider?.addEventListener('pointerdown', (e) => {
    reasoningDown = { x: e.clientX, y: e.clientY };
  });
  reasoningSlider?.addEventListener('pointermove', (e) => {
    if (!reasoningDown || reasoningWrap?.classList.contains('dragging')) return;
    if (Math.abs(e.clientX - reasoningDown.x) >= 3 || Math.abs(e.clientY - reasoningDown.y) >= 3) {
      reasoningWrap?.classList.add('dragging');
    }
  });
  const endReasoningDrag = () => { reasoningDown = null; reasoningWrap?.classList.remove('dragging'); };
  window.addEventListener('pointerup', endReasoningDrag);
  window.addEventListener('pointercancel', endReasoningDrag);
  $('#ai-model-reasoning')?.addEventListener('click', (e) => {
    e.stopPropagation();
  });
  $('#ai-model-manage').addEventListener('click', () => { closeModelMenu(); openSettings('ai'); });

  // 会话主机范围选择器: 输入框左下角触发钮开合菜单
  $('#ai-scope-trigger')?.addEventListener('click', () => {
    const menu = $('#ai-scope-menu');
    if (menu?.classList.contains('hidden')) {
      resetExpandedFoldersForMenu();
    }
    const data = getTargetMenuData();
    toggleTargetMenu(data, targetMenuHandlers());
  });
  $('#ai-scope-menu-list')?.addEventListener('keydown', onTargetMenuKeydown);
  $('#ai-scope-menu')?.addEventListener('click', (e) => e.stopPropagation());

  // 执行模式选择器:触发钮开菜单(绑定单点在这里,updateModePicker 不再设 onclick,
  // 否则双绑定一次点击开又关);菜单项切换模式,切 auto 的确认在 ai-agent-run.js;
  // 「?」悬停/聚焦立即展开帮助浮层(原生 title 要停约 1 秒),移进浮层保持展开;
  // 点击不外抛以免关掉菜单。
  $('#ai-mode-trigger').addEventListener('click', () => {
    // 打开前按当前绑定重算一次，头部「主机 · 名称」不依赖上一次状态事件是否到达。
    refreshAgentHostBar();
    toggleModeMenu();
  });
  $('#ai-mode-menu-list').addEventListener('click', (e) => {
    const item = e.target.closest('.ai-mode-menu-item');
    if (!item || item.disabled) return;
    closeModeMenu();
    selectMode(item.dataset.mode);
  });
  $('#ai-mode-menu-list').addEventListener('keydown', onModeMenuKeydown);
  const modeHelp = $('#ai-mode-help');
  modeHelp.addEventListener('click', (e) => { e.stopPropagation(); showModeHelp(); });
  modeHelp.addEventListener('mouseenter', showModeHelp);
  modeHelp.addEventListener('focus', showModeHelp);
  modeHelp.addEventListener('mouseleave', () => hideModeHelp({ delay: 150 }));
  modeHelp.addEventListener('blur', () => hideModeHelp());
  $('#ai-mode-help-pop').addEventListener('mouseenter', showModeHelp);
  $('#ai-mode-help-pop').addEventListener('mouseleave', () => hideModeHelp({ delay: 150 }));
  // 撤销会话授权：菜单保持打开，便于连续撤销多项（撤销会重绘列表，被点的按钮
  // 随即脱离文档，不拦冒泡的话 document 的「点外部关菜单」会误判为点在外面）。
  $('#ai-mode-grants').addEventListener('click', (e) => {
    e.stopPropagation();
    const revoke = e.target.closest('[data-revoke]');
    if (revoke) revokeGrant(Number(revoke.dataset.revoke));
  });
  // 「诊断报错」按钮已移除:入口迁移至终端右键菜单(openTermCtxMenu)。

  setupWorkspaceCommands();
  // 回放弹窗左侧「录制当前会话 / 停止录制」:把会话侧的状态与启停注入回放器,
  // 避免 cast-player 反向 import terminal.js 形成循环依赖。
  setCastRecordBridge({ target: () => recordTarget(), toggle: (id) => toggleSessionRecord(id) });
  $('#btn-fw-save').addEventListener('click', saveForwardRule);
  $('#btn-fw-close').addEventListener('click', () => closeModal('#modal-forward'));
  bindBatchUi();
  bindHostLibrary();
  setupTransfer();

  // 文件分屏:窗格内交互(导航/路径/新建/重命名/权限/上传/右键菜单)
  // 全部在 sftp.js buildFilePane 里按窗格闭包绑定;这里只接拖拽上传与任务中心。
  bindFileDrop();

  // 任务中心:事件接入 + 内部拖拽 + 状态栏入口
  bindTransferUi();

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
    renderAiDrawer(e.target.value);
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
    if (e.key === 'Escape') {
      // 我们已消费这次 Esc:标记 defaultPrevented,免得右侧栏/文档层再处理一遍。
      // (stopPropagation 让事件到不了那些监听器,但 prevented 语义要自己给全。)
      e.preventDefault();
      e.stopPropagation();
      closeAiDrawer({ focusToggle: true });
    }
  });

  // 上下文窗口指示器交互
  const ctxTrigger = $('#ai-context-trigger');
  const ctxPopover = $('#ai-context-popover');
  ctxTrigger?.addEventListener('mouseenter', () => openContextPopover());
  ctxTrigger?.addEventListener('mouseleave', () => delayCloseContextPopover(200));
  ctxTrigger?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleContextPopover();
  });
  ctxPopover?.addEventListener('mouseenter', () => openContextPopover());
  ctxPopover?.addEventListener('mouseleave', () => delayCloseContextPopover(200));
  // 浮层底部的「立即压缩较早对话」旧入口已下线:压缩走 `/compact` 斜杠指令
  // (浮层选中即执行,或在输入框直接输入 /compact),这里不再挂任何按钮监听。

  // 发送/停止同钮:空闲时发送,流式期间点击中止当前生成。
  $('#ai-send').addEventListener('click', () => (state.aiReq || threadBusy(activeAiThread()) ? stopAiGeneration() : aiSend()));
  bindComposerEvents($('#ai-input'), {
    onInput: () => {
      // 凭据警示条要先复核（用户可能已删掉密钥），再走范围检查。
      refreshSecretGuard();
      syncComposerScopeCheck();
      updateAiContextIndicator();
    },
    getScopeHosts: () => getScopeMentionHosts(),
    onOpenScope: () => $('#ai-scope-trigger')?.click(),
    // 动作型斜杠指令:选中即执行(清掉 `/...` 片段),不往输入框填模板。
    onSlashAction: (cmd) => {
      if (cmd?.id === 'compact') runManualCompact();
    },
    // D2-1 入口 3：`@主机:/路径` 二段补全。`@主机` 后敲 `:` 即自动吞空格并拉 sftp:list。
    getHostByLabel: (label) => {
      const key = String(label || '').trim();
      if (!key) return null;
      return (state.hosts || []).find((h) => hostLabelOf(h) === key || h.name === key
        || hostKeyOf(h) === key || h.host === key) || null;
    },
    loadPathRows: async (host, dir) => {
      const key = hostKeyOf(host);
      // 路径补全要走 AI 自己的连接：AI 通道是独立的 ailink- 会话，用户没开终端也连着；
      // 只看 state.sessions 会出现「AI 已连上但补全打不开」。
      const link = aiLinkSession(key);
      if (!link?.sessionId) return null; // 未连接：不开补全，手打路径仍会在发送前走守卫
      const res = await api('sftp:list', { sessionId: link.sessionId, path: dir || '/' });
      if (!res || !Array.isArray(res.entries)) return null;
      const base = String(res.path || dir || '/');
      const items = res.entries.filter((e) => e && e.name && e.name !== '.' && e.name !== '..');
      const paths = items.map((e) => (base === '/' ? '' : base.replace(/\/+$/, '')) + '/' + e.name);
      let policies = [];
      try {
        const guard = await api('ai:guard-path', { paths });
        policies = Array.isArray(guard?.policies) ? guard.policies : [];
      } catch { policies = []; }
      const scope = activeAiThread()?.scope || [];
      return {
        dir: base,
        inScope: scope.includes(key),
        entries: items.map((e, i) => ({
          name: e.name,
          dir: !!e.dir,
          size: e.size ?? null,
          path: paths[i],
          policy: policies[i] || 'allow',
        })),
      };
    },
    pickPathEntry: (entry, ctx) => {
      if (!entry) return;
      // Deny 档（私钥 / shadow / 凭据目录）硬拦截：绝不插进草稿。
      if (entry.policy === 'deny') {
        toast(`「${entry.path}」属于禁止引用的敏感路径`, 'error');
        return;
      }
      const host = ctx?.host || null;
      applyPathPickToComposer(entry, ctx?.hit, $('#ai-input'), {
        hostKey: host ? hostKeyOf(host) : '',
        hostName: host ? (hostLabelOf(host) || host.name || '') : '',
      });
    },
    // 越界主机不静默扩 scope：由浮层底部的显式扩权行触发这里。
    // 扩权走与范围选择器完全相同的 applyScopeSelection（linkHosts + 授权复位 +
    // 禁止 AI 主机拦截 + 落盘），并在这里再拦一次 aiAccess === 'deny' 的主机。
    addScopeForHost: async (host) => {
      const th = activeAiThread();
      const key = host ? hostKeyOf(host) : '';
      if (!th || !key) return false;
      if (host.aiAccess === 'deny') {
        toast(`${hostLabelOf(host) || host.name || key} 已禁止 AI 访问，无法加入范围`, 'warn');
        return false;
      }
      const cur = Array.isArray(th.scope) ? [...th.scope] : [];
      if (cur.includes(key)) return true;
      await applyScopeSelection(th, [...cur, key]);
      if (!Array.isArray(th.scope) || !th.scope.includes(key)) return false;
      th.hostId = th.hostId || key;
      th.hostName = th.hostName || (hostLabelOf(host) || host.name || null);
      scheduleThreadPersist?.(th);
      refreshThreadUi();
      refreshAgentHostBar();
      redrawTargetMenu();
      syncComposerScopeCheck();
      toast(`已把「${hostLabelOf(host) || host.name || key}」加入本会话范围`, 'success');
      return true;
    },
  });
  $('#ai-chip-warn-restore')?.addEventListener('click', () => restoreOutChipsToScope());
  $('#ai-chip-warn-remove')?.addEventListener('click', () => removeOutChipsFromComposer());
  // D2-3 凭据守卫二选一：自动脱敏后发送（推荐）/ 仍按原文发送。
  // 诊断这类非草稿文本会暂存待发内容（takePendingSecretSend），优先按它发送。
  $('#ai-chip-warn-redact')?.addEventListener('click', async () => {
    const pending = takePendingSecretSend();
    hideAiChipWarn();
    if (pending) {
      const r = await redactTextViaIpc(pending.text);
      if (r.count > 0) toast(`已脱敏 ${r.count} 处凭据后发送`, 'info');
      aiSend(r.text, pending.mode, { ...(pending.opts || {}), secretAck: true });
      return;
    }
    const n = await redactComposerDraft();
    if (n > 0) toast(`已脱敏 ${n} 处凭据后发送`, 'info');
    aiSend(null, undefined, { secretAck: true });
  });
  $('#ai-chip-warn-raw')?.addEventListener('click', () => {
    const pending = takePendingSecretSend();
    hideAiChipWarn();
    if (pending) {
      aiSend(pending.text, pending.mode, { ...(pending.opts || {}), secretAck: true });
      return;
    }
    aiSend(null, undefined, { secretAck: true });
  });
  $('#ai-input').addEventListener('keydown', (e) => {
    if (e.isComposing || isComposerComposing()) return;
    if (handleComposerKeydown(e, $('#ai-input'))) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      aiSend();
    }
  });

  // 片段 / 指纹 / 关于
  $('#btn-snippet-add').addEventListener('click', addSnippet);
  $('#snippet-cmd').addEventListener('keydown', (e) => { if (e.key === 'Enter') addSnippet(); });
  // 常用命令过滤:输入即过滤(名称/命令模糊匹配);✕ 一键清空过滤词并还焦点
  $('#snippet-search').addEventListener('input', renderSnippets);
  $('#snippet-clear').addEventListener('click', () => {
    const q = $('#snippet-search');
    q.value = '';
    renderSnippets();
    q.focus();
  });
  $('#btn-fp-close').addEventListener('click', () => closeModal('#modal-fp'));
  $('#btn-about-close').addEventListener('click', () => closeModal('#modal-about'));
  $('#btn-snippet-close')?.addEventListener('click', () => closeModal('#modal-snippets'));

  // 终端搜索
  $('#term-search-next').addEventListener('click', () => doTermSearch(false));
  $('#term-search-prev').addEventListener('click', () => doTermSearch(true));
  $('#term-search-close').addEventListener('click', closeTermSearch);
  $('#term-search-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); doTermSearch(e.shiftKey); }
    if (e.key === 'Escape') { e.preventDefault(); closeTermSearch(); }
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
    const terminalInput = !!e.target.closest?.('.term-pane');
    if (isEditableTarget(e.target) && !terminalInput) return;
    if (action === 'tab.switch') {
      const target = [...state.tabs.keys()][digitOf(e) - 1];
      if (target) activateTab(target);
      return;
    }
    if (action) { executeCommand(action); return; }
    // 文件分屏内的全选(焦点在路径栏等输入框时由上面的 isEditableTarget
    // 早退,是输入框原生全选,不抢)
    if (matchAction('files.selectAll', e) && !terminalInput && document.activeElement?.closest?.('.term-pane.file-pane')) {
      e.preventDefault();
      import('./sftp.js').then((m) => { const p = m.focusedFilePane(); if (p) m.selectAllEntries(p); });
      return;
    }
    if (e.key !== 'Escape') return;
    if (!$('#term-search').classList.contains('hidden')) closeTermSearch();
  });
  // 界面本身不做全选:输入框、终端、文件分屏的全选各自处理,落到 body 上的
  // 文档级全选只会把整个界面的文字和图标刷成选区
  document.addEventListener('selectstart', (e) => { if (isDocumentSelectAll(e)) e.preventDefault(); });

  // Workspace scheduling coalesces frames and ignores unchanged geometry; observing
  // the fixed outer stack (not its rendered children) avoids layout feedback loops.
  // 分屏容量按 #layout-root 的尺寸折算:尺寸变了,分屏 / 新增文件分屏的可用状态也要跟着变
  let commandRefresh = null;
  let effortBadgeTimer = null;
  const ro = new ResizeObserver(() => {
    scheduleWorkspaceLayout(); fitAllVisible(); scheduleResizeSync();
    clearTimeout(commandRefresh);
    commandRefresh = setTimeout(refreshCommandStates, 100);
  });
  ro.observe($('#term-stack'));
  ro.observe($('#layout-root'));

  // AI 面板宽度变化时重算"模型名是否被截断",它决定档位标签能否显示
  // (面板可被拖拽调宽,固定断点猜不准)
  const aiPanelRo = new ResizeObserver(() => {
    // 拖拽时每帧都触发,节流到停顿后判定,避免每帧强制同步布局
    clearTimeout(effortBadgeTimer);
    effortBadgeTimer = setTimeout(renderModelSwitch, 120);
  });
  aiPanelRo.observe($('#ai-panel'));

  // 主进程事件
  window.nebula.on('ssh:data', ({ sessionId, data }) => {
    const s = state.sessions.get(sessionId);
    if (!s) return;
    // term.write 是异步的:数据先入队、稍后解析绘制。首个数据块用回调在
    // "已解析并绘制"之后做一次尺寸重算,修正 open() 期间过早缓存的行几何。
    s.term.write(data);
    if (s.pendingFirstPaint) {
      s.pendingFirstPaint = false;
      firstPaint(s);
    }
    // AI 诊断素材:只累积"最后一次命令提交之后"的输出,留尾部(报错通常在末尾)。
    // 采集窗口由 terminal.js 的 onData 在每次回车提交时重开。
    // 先过序列过滤器:内联图片的 base64 动辄数十万字符,直接累积会把 6000 字符
    // 的窗口全部灌满,真正的报错反而被挤出去。
    if (s.collectOutput) {
      s.seqFilter ||= createSequenceFilter();
      s.lastOutput = ((s.lastOutput || '') + s.seqFilter.push(data)).slice(-6000);
    }
  });
  window.nebula.on('ssh:status', (payload) => {
    const { sessionId, state: st, label } = payload;
    // 无头链接会话不在 state.sessions 里：先交给链接池按 sessionId 前缀判定归属。
    // 掉线由链接池标记 disconnected 并 emit —— 范围**不摘**（断链不是用户取消授权），
    // 弹框行、胶囊、底栏就地变成「已断开 + 重连」，用户自己决定重连还是移出。
    if (handleLinkSessionStatus(payload)) return;
    const s = state.sessions.get(sessionId);
    if (!s || !handleSessionStatus(payload)) return;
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
    // 后台主机的采样也要收:监控面板按主机聚合展示所有会话,不再只认活动会话。
    state.metrics.set(m.sessionId, m);
    recordSessionMetrics(m.sessionId, m);
    // 状态栏遥测胶囊仍只反映活动会话(契约不变)
    if (m.sessionId === state.activeId) renderMonitorBar();
    else scheduleMonitorRefresh();
  });
  // 会话日志状态:后端是唯一事实源,这里只做镜像。started/stopped 由发起方
  // (toggleSessionLog / 关闭会话)弹提示,事件不再重复;error/dropped 由事件弹。
  window.nebula.on('log:state', (st) => {
    const session = state.sessions.get(st.sessionId);
    // started/auto 是该会话新一轮录制(手动重开/重连自动接续)携带的新文件名,必须放行
    // 同步 file/format/active —— 只比 logFile 会把它们当成旧文件的迟到事件丢掉,导致
    // 重连后仍在录而状态栏/回放弹窗读到旧态。stopped/error/dropped 继续按文件名过滤,
    // 防止上一个文件迟到的收尾事件把新录制的状态抹掉。
    const newRun = st.reason === 'started' || st.reason === 'auto';
    if (session && (newRun || !st.file || !session.logFile || session.logFile === st.file)) {
      session.logActive = !!st.active;
      if (st.file) session.logFile = st.file;
      if (st.bytes != null) session.logBytes = st.bytes;
      // 事件带 format:状态栏据此区分「录像中」与「记录中」
      if (st.format) session.logFormat = st.format;
      updateTab(session);
      if (state.activeId === st.sessionId) updateStatusbar(session);
    }
    if (st.reason === 'error') {
      toast(`会话日志写入失败，已停止记录：${st.message || '未知原因'}${st.name ? `（${st.name}）` : ''}`, 'error', { action: { label: '打开日志文件夹', run: openLogFolder } });
    } else if (st.reason === 'dropped') {
      toast(`磁盘写入跟不上，会话日志丢失部分输出，已在日志里标注${st.name ? `（${st.name}）` : ''}`, 'warn');
    }
  });
  // 会话条「⋯」更多菜单(E2:日志 / 清屏 / 只读 / 广播 / AI 诊断)
  if ($('#btn-session-more')) {
    bindMenuButton($('#btn-session-more'), sessionMoreItems, { label: '更多会话操作' });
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
      default:
        break;
    }
  });
  // L2 顶栏:返回总览 / 主机快切菜单 / 切到终端
  $('#rp-mon-back')?.addEventListener('click', () => openMonitorOverview());
  $('#rp-mon-switcher')?.addEventListener('click', () => toggleMonitorSwitcher());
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
  // 快切菜单的点外关闭与 Esc 统一交给全局 overlay-manager(单一弹层栈);
  // 窄屏 body.rp-overlay 下 Esc 先收菜单、再收监控抽屉。
  // 会话日志按钮/录制徽标悬停:录制中时查一次后端,刷新已记录的大小(悬停提示)
  const refreshLogHover = () => {
    const s = state.sessions.get(state.activeId);
    if (!s || !s.logActive || s.logBusy) return;
    api('log:status', { sessionId: s.sessionId }).then((r) => {
      if (s.logActive && r && r.bytes != null) {
        s.logBytes = r.bytes;
        if (state.activeId === s.sessionId) updateStatusbar(s);
      }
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
  // 后端对 AiLink 会话的轻量延迟探活（建连即测 + 15s 周期）：只回填读数，不建连不断连。
  window.nebula.on('ssh:latency', (p) => {
    if (!p || !p.sessionId || p.latencyMs == null) return;
    setLinkLatency(p);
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

/// 面板边界拖拽调宽:sidebar(左边界)、ai-panel(右边界)。
/// 拖动时直接写面板的 width,上下限交给面板自己的 min/max-width 兜底;
/// 结束后 fitAllVisible() 让 xterm 按新宽度重新排字。
function setupResizers() {
  const panels = {
    'sidebar-resizer': { el: () => $('#sidebar'), side: 'left' },
    'ai-resizer': { el: () => $('#ai-panel'), side: 'right' },
  };
  for (const [id, { el, side }] of Object.entries(panels)) {
    const grip = document.getElementById(id);
    if (!grip) continue;
    grip.addEventListener('pointerdown', (ev) => {
      const panel = el();
      if (!panel || panel.classList.contains('hidden') || panel.classList.contains('collapsed') || hasOpenModal()) return;
      closeAllOverlays({ kinds: ['popover'], reason: 'resize-drag' });
      ev.preventDefault();
      grip.setPointerCapture(ev.pointerId);
      grip.classList.add('dragging');
      document.body.classList.add('resizing');
      const startX = ev.clientX;
      const startW = panel.getBoundingClientRect().width;
      let lastFit = 0;
      const move = (e) => {
        const dx = e.clientX - startX;
        const style = getComputedStyle(panel);
        const minimum = parseFloat(style.minWidth) || 180;
        const otherWidth = [...document.querySelectorAll('#sidebar, #ai-panel')]
          .filter((element) => element !== panel && !element.classList.contains('hidden'))
          .reduce((sum, element) => sum + element.getBoundingClientRect().width, 0);
        const maximum = Math.max(minimum, Math.min(parseFloat(style.maxWidth) || Infinity, window.innerWidth - otherWidth - 340));
        const requested = side === 'left' ? startW + dx : startW - dx;
        panel.style.width = Math.round(Math.max(minimum, Math.min(maximum, requested))) + 'px';
        if (id === 'sidebar-resizer') expandedSidebarWidth = panel.getBoundingClientRect().width;
        // 拖动过程中节流重排终端,松手后再精排一次
        const now = performance.now();
        if (now - lastFit > 100) { lastFit = now; fitAllVisible(); }
      };
      const up = (e) => {
        grip.removeEventListener('pointermove', move);
        grip.removeEventListener('pointerup', up);
        grip.removeEventListener('pointercancel', up);
        grip.removeEventListener('lostpointercapture', up);
        grip.classList.remove('dragging');
        document.body.classList.remove('resizing');
        if (e.type === 'pointerup') move(e);
        if (grip.hasPointerCapture(ev.pointerId)) grip.releasePointerCapture(ev.pointerId);
        fitAllVisible();
        scheduleResizeSync();
        refreshCommandStates();
      };
      grip.addEventListener('pointermove', move);
      grip.addEventListener('pointerup', up);
      grip.addEventListener('pointercancel', up);
      grip.addEventListener('lostpointercapture', up);
    });
    // 双击把手:sidebar 收起(拖到最窄的直觉延伸);其余面板恢复默认宽度。
    // 收起走 toggleSidebar,让工具栏按钮的 active 态同步。
    grip.addEventListener('dblclick', () => {
      closeAllOverlays({ kinds: ['popover'], reason: 'resize-dblclick' });
      if (id === 'sidebar-resizer') { toggleSidebar(); return; }
      el().style.width = '';
      fitAllVisible();
    });
  }
}

export async function boot() {
  // data-accel 里的动作名(如 'term.copy')在 core.applyAccelTitles 渲染时
  // 经此查 keymap(core 不反向依赖 keymap,由这里注入解析器)。
  applyAccelTitles._accelSpec = accelSpec;
  // SFTP 右键 / 指针拖拽等模块通过 state.aiReference 调「引用到 AI 对话」，
  // 走运行期桥接而不是 import，避免 sftp → ai-reference → right-panel → ai → terminal → sftp 的模块环。
  state.aiReference = {
    paths: referenceHostPaths,
    terminal: referenceTerminalText,
    metrics: referenceMetricsForHost,
  };
  // 解 terminal→ai 循环依赖:选中「解释」按钮点击时经此回调 aiSend;
  // 回复在 AI 页签里,先把它切出来
  bindSelectionExplain._aiSend = (text, mode, opts) => {
    setRightPanel(true, 'ai');
    return aiSend(text, mode, opts);
  };
  // 快捷键提示必须在渲染前按平台重写:HTML 里不带写死的 ⌘,全靠这一步填入。
  // 先按内置默认填一遍(设置尚未到达),拿到 settings 后按自定义键位再填一遍。
  applyAccelTitles();
  // 静态 HTML 里的 data-icon 占位符统一注入 SVG(见 shared/icons.js)
  hydrateIcons(document);
  bindOverlayManager();
  bindModalInteractions();
  bindRemoteEditor();
  bindExternalLinks();
  bindAiCodeActions();
  bindAiScroll();
  bindEvents();
  buildMenubar();
  bindPalette();
  bindPaneToolbars();
  bindRdpEvents();
  bindTabStrip();
  setupResizers();
  bindContextMenu();
  bindWindowControls();
  bindUpdaterUi();
  setAboutOpener(openAbout);
  // 发送钮初始图标:HTML 里不放 SVG,统一由 setAiBusy 渲染(否则首帧按钮为空,
  // 要等第一次发送才有图标)
  setAiBusy(false);
  // 启动时同步一次收起按钮的状态(侧栏默认展开):此后由 toggleSidebar 维护
  syncSidebarToggle($('#sidebar').classList.contains('collapsed'));
  // 设置就位后才能确定生效键位:清掉 keymap 的解析缓存,重写全部 data-accel
  // 提示,再生成 macOS 菜单栏(加速键取自 specOf,带自定义覆盖)。
  state.settings = await api('settings:get');
  invalidateKeymapCache();
  applyAccelTitles();
  // macOS 菜单栏在命令注册之后生成;生成前仍是 Tauri 默认菜单(其 ⌘W 已由
  // 全局 keydown 的 preventDefault 挡住)
  buildNativeMenu();
  applyTheme(state.settings?.terminal?.theme || 'nebula');
  await refreshHosts();
  await refreshAiModels();
  // 先把磁盘上的历史会话灌回内存（独立 ai-threads.json，已脱敏），再决定显示哪条。
  await loadAiThreadsFromDisk();
  ensureDefaultAiThread();
  const opened = activeAiThread();
  const openedHasContent = !!opened && ((opened.history?.length || 0) > 0 || (opened.entries?.length || 0) > 0);
  if (!openedHasContent) renderAiMessage('assistant', '你好，我是 NebulaShell 内置 AI 助手');
  updateAiContextIndicator();
  // 自动升级:启动静默检查(不阻塞启动、无 Tauri/测试桥时自行跳过)。
  // 只有「发现未忽略的新版本」才弹一次带动作的 toast 并点亮 #btn-app-menu 提示点。
  startUpdater();
}

boot();

// UI 布局契约自检:只在 ?ui-contract / localStorage 开关 / 测试模式下挂载,
// 生产默认不安装观察器(见 modules/ui-contract.js)。
installUiContract();

// 端到端测试钩子(仅 Tauri 测试桥环境注入):模拟键盘输入走完整广播/历史链路
if (window.__NB_E2E__ || window.nebula && window.nebula.testMode) {
  // Identity tokens are observation-only: never tag production objects or mutate
  // layout trees. Repeated snapshots can detect recreation even when IDs match.
  const identities = new WeakMap();
  let identitySeq = 0;
  const identity = (object) => {
    if (!object || (typeof object !== 'object' && typeof object !== 'function')) return null;
    if (!identities.has(object)) identities.set(object, ++identitySeq);
    return identities.get(object);
  };
  const rect = (element) => {
    if (!element) return null;
    const r = element.getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
  };
  const layoutSnapshot = (layout) => layout ? JSON.parse(JSON.stringify(layout)) : null;
  const workspaceState = (details = false) => ({
    mode: state.workspace.mode,
    fits: state.workspace.fits,
    layout: layoutSnapshot(state.workspace.layout),
    activeTabId: state.activeTabId,
    activeId: state.activeId,
    focusedPaneId: focusedPaneId(),
    zoomPaneId: state.zoomPaneId,
    broadcast: [...(state.broadcast || [])],
    root: rect($('#layout-root')),
    focus: { tabId: document.activeElement?.closest('.workspace-tile')?.dataset.tab || null, paneId: document.activeElement?.closest('.term-pane')?.dataset.pane || null },
    tabs: [...state.tabs.values()].map((tab) => {
      const tile = [...document.querySelectorAll('.workspace-tile')].find((el) => el.dataset.tab === tab.id);
      return {
        id: tab.id, activePaneId: tab.activePaneId, zoomPaneId: tab.zoomPaneId,
        layout: layoutSnapshot(tab.layout),
        ...(details ? { identity: identity(tab), layoutIdentity: identity(tab.layout), tile: rect(tile), header: rect(tile?.querySelector('.workspace-tile-header')), content: rect(tile?.querySelector('.workspace-tile-content')) } : {}),
        panes: [...tab.panes.values()].map((pane) => ({
          id: pane.id, sessionId: pane.sessionId, mounted: pane.el.isConnected, rect: rect(pane.el),
          ...(details ? { identity: identity(pane), elementIdentity: identity(pane.el) } : {}),
        })),
      };
    }),
    sessions: [...state.sessions.values()].map((session) => {
      const r = session.pane?.getBoundingClientRect();
      const visible = !!(session.pane?.isConnected && session.pane.getClientRects().length && r?.width > 0 && r?.height > 0);
      let buffer = '';
      if (details) {
        try {
          const b = session.term.buffer.active;
          buffer = Array.from({ length: b.length }, (_, i) => b.getLine(i)?.translateToString(true) || '').join('\n');
        } catch { /* disposed terminals are reported through identity/status */ }
      }
      let proposed = null;
      if (details && visible) { try { proposed = session.fit.proposeDimensions(); } catch { /* unavailable before first paint */ } }
      return {
        id: session.sessionId, host: session.host.id, tabId: session.tabId, paneId: session.paneId,
        status: session.status, readOnly: !!session.readOnly, mounted: !!session.pane?.isConnected, visible,
        cols: session.term.cols, rows: session.term.rows,
        // 会话日志状态(断线续录的 e2e 断言用):logFile 是完整路径,日志只读字段
        logActive: !!session.logActive, logFile: session.logFile || null,
        ...(details ? { identity: identity(session), termIdentity: identity(session.term), fitIdentity: identity(session.fit), paneIdentity: identity(session.pane), surface: rect(session.pane?.querySelector('.term-surface')), proposed, buffer } : {}),
      };
    }),
  });
  window.__nbTest = {
    workspaceState,
    // 远程在线编辑器:真实入口(openRemoteEditor/saveRemoteEditor),供 Playwright 取证
    remoteEditor: {
      open: (opts) => openRemoteEditor(opts || {}),
      save: (opts) => saveRemoteEditor(opts || {}),
      isOpen: () => isEditorOpen(),
      state: () => ({
        path: remoteEditorState.path, dirty: remoteEditorState.dirty, saving: remoteEditorState.saving,
        loading: remoteEditorState.loading, eol: remoteEditorState.eol, mode: remoteEditorState.mode,
        size: remoteEditorState.size, sha: remoteEditorState.sha256.slice(0, 8), lines: remoteEditorState.lines,
      }),
      setValue: (v) => {
        const el = document.querySelector('#remote-editor-input');
        el.value = v;
        el.dispatchEvent(new Event('input'));
        return el.value.length;
      },
      conflictOpen: () => !document.querySelector('#modal-re-conflict').classList.contains('hidden'),
      conflictClick: (which) => document.querySelector(`#btn-re-conflict-${which}`)?.click(),
    },
    // P1 轻量引用取证：直接调用真实入口函数（不是伪造 DOM），供 Playwright 稳定态截图。
    aiReferenceTerminal: (text) => !!referenceTerminalText(text, { focus: true }),
    aiReferenceMetrics: (host) => !!referenceMetricsForHost(host),
    // AI 输入区落点高亮：与 SFTP 拖拽 moveDrag 用的是同一个类，仅用于视觉取证。
    aiComposerDropState: (on) => {
      const el = document.querySelector('.ai-composer');
      if (!el) return false;
      el.classList.toggle('drop-active', !!on);
      return el.classList.contains('drop-active');
    },
    askPrompt,
    askConfirm,
    confirmOpen: () => !$('#modal-confirm').classList.contains('hidden'),
    confirmClickOk: () => $('#btn-confirm-ok').click(),
    confirmClickCancel: () => $('#btn-confirm-cancel').click(),
    confirmText: () => $('#confirm-message').textContent,
    confirmTitle: () => $('#confirm-title').textContent,
    // 默认焦点落在哪个键 —— 用于断言安全决策(指纹变更)不会默认选中"信任"
    confirmFocus: () => (document.activeElement === $('#btn-confirm-ok') ? 'ok' : document.activeElement === $('#btn-confirm-cancel') ? 'cancel' : 'other'),
    // 口令输入框(导出/导入用)
    promptOpen: () => !$('#modal-prompt').classList.contains('hidden'),
    promptTitle: () => $('#prompt-title').textContent,
    promptValue: () => $('#prompt-input').value,
    promptFill: (v) => { $('#prompt-input').value = v; },
    promptClickOk: () => $('#btn-prompt-ok').click(),
    promptClickCancel: () => $('#btn-prompt-cancel').click(),
    // 模型选择弹框:候选列表来自真实拉取结果,断言用
    modelPickerOpen: () => !$('#modal-model-picker').classList.contains('hidden'),
    // 候选项文本(名称 + 属性分行渲染,这里合并成一行便于断言)
    modelPickerItems: () => [...document.querySelectorAll('#model-picker-list .picker-item')].map((b) => b.textContent.replace(/\s+/g, ' ').trim()),
    modelPickerIds: () => [...document.querySelectorAll('#model-picker-list .picker-item')].map((b) => b.dataset.model),
    // 已勾选的模型 id —— "只有勾中的才能用"这条契约的观测点
    modelPickerChecked: () => [...document.querySelectorAll('#model-picker-list .picker-item.active')].map((b) => b.dataset.model),
    modelPickerToggle: (id) => {
      const el = document.querySelector(`#model-picker-list .picker-item[data-model="${CSS.escape(id)}"]`);
      if (!el) return false;
      el.click();
      return true;
    },
    modelPickerSelectAll: () => $('#btn-model-picker-all').click(),
    modelPickerSelectNone: () => $('#btn-model-picker-none').click(),
    modelPickerCount: () => $('#model-picker-count').textContent,
    modelPickerFilter: (kw) => { $('#model-picker-search').value = kw; $('#model-picker-search').dispatchEvent(new Event('input', { bubbles: true })); },
    modelPickerKey: (key) => $('#model-picker-search').dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })),
    modelPickerValue: () => $('#ai-model').value,
    // "模型"一栏展示的 chip(选中的模型必须都在这里);读模型名 span,
    // 不能读整 chip 的 textContent —— 里面还有 ✕ 移除按钮的文字
    modelChips: () => [...document.querySelectorAll('#ai-model-chips .model-chip')].map((b) => (b.querySelector('.model-chip-name') || b).textContent),
    modelChipActive: () => ($('#ai-model-chips .model-chip.active .model-chip-name') || {}).textContent || '',
    modelChipDefaultBadge: () => ($('#ai-model-chips .model-chip.active .model-chip-default') || {}).textContent || '',
    modelSwitchOptions: () => [...document.querySelectorAll('#ai-model-menu-list .ai-model-menu-item')].map((b) => b.dataset.model),
    modelSwitchValue: () => savedAiModelId(),
    // 对话气泡的状态类与文本:等待态/流式态渲染的观测点
    aiBubbles: () => [...((document.querySelector('#ai-messages .ai-thread-view.active') || document.querySelector('#ai-messages') || document).querySelectorAll('.ai-msg'))].map((b) => ({
      role: b.className.replace(/ai-msg\s*/, '').trim(),
      text: b.textContent,
      pending: b.classList.contains('pending'),
      streaming: b.classList.contains('streaming'),
      hasSpinner: !!b.querySelector('.ai-spinner'),
    })),
    // 设置窗口的 AI 分区是否还开着(验证 Esc 只关最上层)
    aiSettingsOpen: () => settingsOpen() && settingsSection() === 'ai',
    settingsOpen: () => settingsOpen(),
    settingsSection: () => settingsSection(),
    openSettings: (sec) => openSettings(sec),
    dismissSettings: () => dismissSettings(),
    // 已保存的自定义键位(动作名 → 键位数组);空对象 = 全部默认
    keybindings: () => ({ ...((state.settings && state.settings.keybindings) || {}) }),
    // 右侧工具栏:是否打开、当前页签、焦点是否在面板内
    rightPanel: () => ({ open: rightPanelOpen(), tab: rightPanelTab(), focusInside: $('#ai-panel').contains(document.activeElement) }),
    // 温度设置是否已移除
    hasTempField: () => !!$('#ai-temp'),
    // AI 输入行:发送按钮与输入框是否等高
    aiInputHeights: () => {
      const i = $('#ai-input');
      const b = $('#ai-send').getBoundingClientRect();
      return {
        input: Math.round(i.getBoundingClientRect().height),
        inputScroll: i.scrollHeight, inputClient: i.clientHeight,
        send: Math.round(b.height), sendW: Math.round(b.width),
      };
    },
    // 生成命令是否已移除(按钮 + 快捷按钮行内都不该再有)
    genButtonGone: () => !$('#btn-ai-gen') && !String(document.querySelector('#ai-messages')?.textContent || '').includes('生成命令'),
    // 助手消息的渲染形态:Markdown 结构 / 复制按钮 / 诊断素材
    aiMsgDetail: () => [...((document.querySelector('#ai-messages .ai-thread-view.active') || document.querySelector('#ai-messages') || document).querySelectorAll('.ai-msg'))].map((b) => ({
      role: b.dataset.role,
      text: b.querySelector('.ai-body')?.textContent || '',
      hasCopy: !!b.querySelector('.ai-copy'),
      hasCode: !!b.querySelector('.ai-body pre code'),
      mdBlocks: b.querySelectorAll('.ai-body > p, .ai-body > pre, .ai-body > ul, .ai-body > ol, .ai-body > h3').length,
    })),
    aiCopyClick: (idx) => {
      const c = document.querySelector('#ai-messages .ai-thread-view.active') || document.querySelector('#ai-messages') || document;
      const b = c.querySelectorAll('.ai-msg')[idx];
      if (!b) return false;
      b.querySelector('.ai-copy')?.click();
      return true;
    },
    aiThreads: () => [...(state.aiThreads?.values() || [])].map((t) => ({
      id: t.id,
      title: t.title,
      hostId: t.hostId,
      hostName: t.hostName,
      scope: [...(t.scope || [])],
      historyLength: t.history?.length || 0,
      active: t.id === state.activeThreadId,
      busy: !!t.req,
      unread: !!t.unread,
      draft: t.draft || '',
      execMode: t.execMode || 'manual',
      allowlistLength: t.allowlist?.length || 0,
      sendBlocked: !!t.sendBlocked,
    })),
    aiActiveText: () => {
      const activeView = document.querySelector('#ai-messages .ai-thread-view.active');
      return (activeView || document.querySelector('#ai-messages'))?.textContent || '';
    },
    // 诊断素材:最后一次命令 + 输出采集(直接断言采集层,不经过 AI 请求)
    diagSource: () => {
      const s = state.sessions.get(state.activeId);
      return s ? { cmd: s.lastCmd || '', output: (s.lastOutput || '').slice(0, 300), collecting: !!s.collectOutput } : null;
    },
    /// 选中悬浮「解释」按钮(T9z):全选当前会话(制造可视选区)返回按钮状态;
    /// hide=true 时清除选区并断言按钮隐藏。
    explainBubble: async (opts) => {
      const o = opts || {};
      const s = state.sessions.get(state.activeId);
      if (!s) return { hasBubble: !!document.querySelector('#ai-explain-bubble'), shown: false };
      if (o.clear) s.term.clearSelection();
      else s.term.selectAll();
      await new Promise((r) => setTimeout(r, 120)); // onSelectionChange 异步定位
      const b = document.querySelector('#ai-explain-bubble');
      const rect = b?.getBoundingClientRect();
      return { hasBubble: !!b, shown: !!b && !b.classList.contains('hidden') && b.classList.contains('show') && b.getClientRects().length > 0,
        top: rect ? Math.round(rect.top) : 0, left: rect ? Math.round(rect.left) : 0 };
    },
    /// 选区整体滚出视口(T9z3/T9z4):在 nb-lines 输出上建多行选区,先滚到可见处记下浮层块数
    /// 与 🔍 状态(对照,应可见),再滚到让它整体落在视口上方/下方,记下仍有面积的浮层块数
    /// (应为 0)与 🔍 是否还显示(应隐藏)。
    selectionOverlayOffscreen: async () => {
      const s = state.sessions.get(state.activeId);
      if (!s) return null;
      const t = s.term;
      const buf = t.buffer.active;
      // 选区重绘挂在 rAF 上;窗口被遮挡时 rAF 暂停,超时兜底免得钩子挂死
      const settle = () => Promise.race([
        new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
        new Promise((r) => setTimeout(r, 400)),
      ]);
      const blocks = () => [...s.pane.querySelectorAll('.xterm-selection > div')]
        .filter((d) => { const r = d.getBoundingClientRect(); return r.width > 0 && r.height > 0; }).length;
      const rowOf = (prefix) => {
        for (let i = 0; i < buf.length; i++) if (buf.getLine(i)?.translateToString(true).startsWith(prefix)) return i;
        return -1;
      };
      const bubbleShown = () => !!document.querySelector('#ai-explain-bubble')?.classList.contains('show');
      const probe = async (prefix, scrollAway) => {
        const row = rowOf(prefix);
        if (row < 0) return { row };
        t.scrollToLine(Math.max(0, row - 2));
        t.select(7, row, t.cols * 2 + 8); // 跨 3 行、起止列不同:缺陷下首行色带宽 8 列
        await settle();
        const visible = blocks();
        const bubbleBefore = bubbleShown();
        scrollAway();
        await settle();
        return { row, visible, offscreen: blocks(), bubbleBefore, bubbleAfter: bubbleShown(), selected: t.getSelection().length };
      };
      // 与滚轮/拖滚动条同一条路径:改 viewport 的 scrollTop,由 xterm 的 scroll 处理换算成行
      const vp = s.pane.querySelector('.xterm-viewport');
      const above = await probe('nb-line-005', () => { vp.scrollTop = vp.scrollHeight; });
      const below = await probe('nb-line-145', () => { vp.scrollTop = 0; });
      t.clearSelection();
      t.scrollToBottom();
      return { rows: t.rows, above, below };
    },
    write: (d) => {
      const s = state.sessions.get(state.activeId);
      if (s && s.status === 'connected' && !s.readOnly) s.term.input(d);
    },
    // 断开横幅回车探针(T85):未连接会话无法走 write(有状态门槛),
    // 这里按窗格直达 term.input('\r') —— 与真实键盘一致地经 onData 交付,
    // 聚焦"未连接回车 = 就地重连"这条分支本身。
    sendEnter: (paneId) => {
      const s = [...state.sessions.values()].find((x) => x.paneId === paneId);
      if (!s) return false;
      s.term.input('\r');
      return true;
    },
    /// 向指定窗格的会话输入任意文本(会话日志 e2e 用:产生回显进入日志)
    sendText: (paneId, text) => {
      const s = [...state.sessions.values()].find((x) => x.paneId === paneId);
      if (!s) return false;
      s.term.input(String(text));
      return true;
    },
    /// 终端按键路由探针:在活动会话的 xterm textarea 上派发 keydown(完整走
    /// attachCustomKeyEventHandler → xterm → 冒泡到全局分发),用临时
    /// term.onData 记录 shell 实际收到的数据。回报:是否 preventDefault、
    /// shell 收到什么、执行了哪个命令、活动标签是否变化。
    /// 修饰键取 { ctrl, meta, shift, alt };keyCode 缺省按键名推导 —— new
    /// KeyboardEvent 的 keyCode 恒为 0,而 xterm 按 keyCode 求值(ctrl+c → \x03
    /// 依赖 67),不补就会出现"放行后 xterm 什么都不发"的假象。
    /// select=true 时先写一行标记并选中,false 时清掉选区,缺省不动选区。
    termKeyProbe: async (opts) => {
      const o = opts || {};
      const s = state.sessions.get(state.activeId);
      if (!s) return { ok: false, why: 'no-session' };
      const term = s.term;
      if (o.select === true) {
        await new Promise((r) => term.write('\r\nPROBE-COPY-MARK-9137\r\n', r));
        const buf = term.buffer.active;
        let row = -1;
        for (let i = buf.length - 1; i >= 0; i--) {
          const l = buf.getLine(i);
          if (l && l.translateToString(true).includes('PROBE-COPY-MARK-9137')) { row = i; break; }
        }
        if (row < 0) return { ok: false, why: 'mark-not-found' };
        term.select(0, row, 'PROBE-COPY-MARK-9137'.length);
      } else if (o.select === false) { try { term.clearSelection(); } catch { /* ignore */ } }
      const key = o.key || 'c';
      const letter = /^[a-z]$/i.test(key);
      const digit = /^[0-9]$/.test(key);
      const code = o.code || (letter ? 'Key' + key.toUpperCase() : digit ? 'Digit' + key : key);
      const keyCode = o.keyCode || (letter ? key.toUpperCase().charCodeAt(0) : digit ? key.charCodeAt(0) : key === 'Enter' ? 13 : 0);
      const emitted = [];
      const commands = [];
      const onCommand = (e) => commands.push(e.detail.id);
      document.addEventListener('nebula:command', onCommand);
      const disp = term.onData((d) => emitted.push(d));
      const tabBefore = state.activeTabId;
      // 只观测、不投递:派发期间置只读,onData 不会把 \x04 之类真的写进会话
      // (Ctrl+D 会让远端 shell 登出,影响后续用例)。派发是同步的,随即恢复。
      const prevRo = s.readOnly;
      s.readOnly = true;
      let err = '';
      let kbd = null;
      try {
        kbd = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, code,
          ctrlKey: !!o.ctrl, metaKey: !!o.meta, shiftKey: !!o.shift, altKey: !!o.alt });
        Object.defineProperty(kbd, 'keyCode', { get: () => keyCode });
        term.textarea.dispatchEvent(kbd);
      } catch (e) { err = e.message; }
      s.readOnly = prevRo;
      disp.dispose();
      document.removeEventListener('nebula:command', onCommand);
      const all = emitted.join('');
      return { ok: !err, err, prevented: !!(kbd && kbd.defaultPrevented), hadSelection: !!term.hasSelection(), selection: term.getSelection(),
        sigintSent: all.includes('\x03'), emitted: all, commands, tabChanged: state.activeTabId !== tabBefore };
    },
    /// 终端复制链路探针(T61):有选区/无选区下按复制键(缺省为平台应用修饰键
    /// +C),回报是否把 \x03(SIGINT)发给了 shell。观测点选在 onData 而非
    /// ssh:write:后者要求会话已连接,而契约就是"有选区 = 不向 shell 发任何数据"。
    termCopyProbe: (opts) => {
      const o = opts || {};
      return window.__nbTest.termKeyProbe({ select: o.select !== false, key: o.key || 'c', keyCode: 67,
        ctrl: o.ctrl ?? PLATFORM !== 'darwin', meta: o.meta ?? PLATFORM === 'darwin', shift: !!o.shift });
    },
    /// 终端粘贴探针(T62):派发真实粘贴键 keydown(缺省 ⌘V / Ctrl+V),统计"插入次数"(stub
    /// term.paste)与"原生 paste 事件数" —— 修复前手动 readText 链路 + 浏览器
    /// 默认粘贴(→ xterm 的 paste 监听器)各插一次,粘贴内容翻倍。
    /// stub 不真正粘贴,避免把测试机剪贴板内容打进会话;readOnly 期间 onData
    /// 也不落盘,双保险。
    termPasteProbe: async (opts) => {
      const o = opts || {};
      const s = state.sessions.get(state.activeId);
      if (!s) return { ok: false, why: 'no-session' };
      const term = s.term;
      const origPaste = term.paste;
      let pasteCalls = 0;
      term.paste = () => { pasteCalls++; };
      let pasteEvents = 0;
      const onPaste = () => { pasteEvents++; };
      term.textarea.addEventListener('paste', onPaste);
      const prevRo = s.readOnly;
      s.readOnly = true;
      let kbd = null;
      let err = '';
      try {
        kbd = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: o.shift ? 'V' : 'v', code: 'KeyV',
          ctrlKey: o.ctrl ?? PLATFORM !== 'darwin', metaKey: o.meta ?? PLATFORM === 'darwin', shiftKey: !!o.shift });
        Object.defineProperty(kbd, 'keyCode', { get: () => 86 });
        term.textarea.dispatchEvent(kbd);
      } catch (e) { err = e.message; }
      await new Promise((r) => setTimeout(r, 150)); // 手动 readText 与原生 paste 事件都在此窗口内到达
      s.readOnly = prevRo;
      term.textarea.removeEventListener('paste', onPaste);
      term.paste = origPaste;
      return { ok: !err, err, prevented: !!(kbd && kbd.defaultPrevented), pasteEvents, pasteCalls };
    },
    /// 命令面板(T90 系列):打开、查询、执行当前项、快照
    palette: () => paletteSnapshot(),
    paletteOpen: () => isPaletteOpen(),
    paletteQuery: (q) => { paletteInput(q); return paletteSnapshot(); },
    paletteKey: (key, mods = {}) => {
      const input = $('#palette-input');
      const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, metaKey: !!mods.meta, ctrlKey: !!mods.ctrl, shiftKey: !!mods.shift });
      input.dispatchEvent(ev);
      return ev.defaultPrevented;
    },
    /// 命令注册表:全部命令及当前状态
    commands: () => listCommands(),
    commandState: (id) => commandState(id),
    runCommand: (id) => executeCommand(id),
    /// macOS 菜单栏:规格覆盖的命令 + 最近一次写入原生菜单的状态
    nativeMenu: () => nativeMenuSnapshot(),
    menubar: () => menubarSnapshot(),
    /// 关闭拦截:与红灯/✕ 同一条路(窗口 close() → Rust CloseRequested)
    requestWindowClose: () => requestWindowClose(),
    paneCount: () => state.panes.size,
    // 标签/窗格状态:供 e2e 断言"同主机可多开标签且互不干扰"
    tabState: () => ({
      tabs: state.tabs.size,
      activeTab: state.activeTabId,
      panes: state.panes.size,
      // 每个会话的窗格是否仍挂载在 DOM 上(用于回归"新会话顶掉旧会话终端")
      sessions: [...state.sessions.values()].map((s) => ({
        id: s.sessionId,
        host: s.host.id,
        tabId: s.tabId,
        mounted: !!(s.pane && s.pane.isConnected),
        hasText: (() => { try { return s.term.buffer.active.length > 0; } catch { return false; } })(),
      })),
    }),
    broadcastCount: () => (state.broadcast ? state.broadcast.size : 0),
    // 云账号凭据表单:供 e2e 驱动"一次性填写 + 测试连接"链路
    cloudForm: () => ({
      open: !$('#cloud-account-form').classList.contains('hidden'),
      inline: $('#cloud-account-form').classList.contains('inline'),
      hostRow: $('#cloud-account-form').parentElement?.classList?.contains('cloud-account-row') || false,
      editingId: state.cloudEditing ? state.cloudEditing.id : null,
      keyIdLabel: $('#cloud-form-keyid-label').textContent,
      secretLabel: $('#cloud-form-secret').placeholder,
      secretValue: $('#cloud-form-secret').value,
      eyeHidden: $('#btn-reveal-cloud-secret').classList.contains('hidden'),
      focused: document.activeElement?.id || null,
      hasFormTestBtn: !!document.querySelector('#btn-cloud-test'),
      accountCount: state.cloudAccounts.length,
      helpHtml: $('#cloud-form-help').innerHTML,
    }),
    cloudFormFill: (o) => {
      // 派发真实 input/change 事件,与用户敲键盘走完全相同的路径
      // (否则"改动后清空校验结论"这类绑定在测试里不会被触发)
      const setVal = (sel, v, evt) => {
        const el = $(sel);
        el.value = v;
        el.dispatchEvent(new Event(evt, { bubbles: true }));
      };
      if (o.vendor !== undefined) setVal('#cloud-form-vendor', o.vendor, 'change');
      if (o.label !== undefined) setVal('#cloud-form-label', o.label, 'input');
      if (o.keyId !== undefined) setVal('#cloud-form-keyid', o.keyId, 'input');
      if (o.secret !== undefined) setVal('#cloud-form-secret', o.secret, 'input');
      if (o.endpoint !== undefined) setVal('#cloud-form-endpoint', o.endpoint, 'input');
    },
    cloudFormSave: () => $('#btn-cloud-form-save').click(),
    // 文件面板状态:供 e2e 断言"面板标识的目标 = 当前会话",以及切换后是否跟随
    sidebar: () => ({
      open: !$('#sidebar').classList.contains('collapsed'),
      resizerOpen: !$('#sidebar-resizer').classList.contains('hidden'),
      btnActive: $('#rail-hosts').classList.contains('active'),
      mainW: Math.round($('#main').getBoundingClientRect().width),
    }),
    /// 文件分屏探针:index 选择可见文件分屏(0 = 第一个),返回该屏内容状态。
    filePanel: (index = 0) => {
      const elp = [...document.querySelectorAll('.term-pane.file-pane')][index];
      if (!elp) return null;
      const pane = filePaneFromEl(elp);
      const g = (sel) => elp.querySelector(sel);
      return {
        paneId: elp.dataset.pane,
        mounted: elp.isConnected,
        focused: elp.classList.contains('focused'),
        cwd: pane?.cwd ?? null,
        loading: !!pane?.loading,
        stale: !!pane?.stale,
        // 最近一次操作使用的传输通道(同主机内可能随提交切换)
        sessionId: pane?.lastSessionId ?? null,
        histLen: pane?.hist?.length ?? 0,
        histIdx: pane?.histIdx ?? -1,
        selections: pane?.selectedNames ?? [],
        // 路径栏是输入框:textContent 恒空,断言读 value;nav 是导航三连的可用态
        pathValue: g('.file-path')?.value ?? '',
        nav: {
          back: !g('.fp-back')?.disabled,
          forward: !g('.fp-forward')?.disabled,
          up: !g('.fp-up')?.disabled,
        },
        // 底部状态栏已移除:状态文案读窗格数据(statusText),不再读 DOM
        status: pane?.statusText ?? '',
        lastOpen: pane?.lastOpen ?? null,
        rows: elp.querySelectorAll('.file-list .file-row').length,
        names: [...elp.querySelectorAll('.file-list .file-row .f-name')].map((e) => e.textContent),
        toolbar: [...elp.querySelectorAll('.file-toolbar .btn')].map((b) => ({
          cls: b.className, text: b.textContent.trim(), title: b.title,
        })),
        // 书签读缓存(下拉与管理对话框的数据源);bookmarked = 当前目录的 ★ 是否实心
        bookmarks: filePaneBookmarks(pane).paths,
        bookmarked: filePaneBookmarks(pane).marked,
        // 状态:加载中的输入行可见性(重命名/新建共用)
        mkdirRowOpen: !g('.fp-mkdir-row')?.classList.contains('hidden'),
        chmodRowOpen: !g('.fp-chmod-row')?.classList.contains('hidden'),
      };
    },
    /// 文件分屏结构探针:所有标签的文件分屏状态(多屏回归用)
    filePanes: () => ({
      focusedPaneId: focusedFilePane()?.id ?? null,
      panes: [...state.tabs.values()].flatMap((tab) => [...tab.panes.values()]
        .filter((p) => p.kind === 'file')
        .map((p) => ({
          paneId: p.id, tabId: tab.id, mounted: p.el.isConnected,
          cwd: p.cwd, loading: !!p.loading, stale: !!p.stale,
          histLen: p.hist?.length ?? 0, histIdx: p.histIdx ?? -1,
          selections: p.selectedNames ?? [],
        }))),
    }),
    /// 任务中心探针(DOM 渲染结果,不暴露内部存储)
    fileTasks: () => ({
      badge: $('#rail-transfer-badge')?.textContent ?? null,
      badgeVisible: !$('#rail-transfer-badge')?.classList.contains('hidden'),
      popoverOpen: !$('#file-task-popover')?.classList.contains('hidden'),
      statusBarBtn: !$('#rail-transfers')?.classList.contains('hidden'),
      tasks: [...document.querySelectorAll('#file-task-list .fp-task')].map((row) => ({
        label: row.querySelector('.fp-task-label')?.textContent ?? '',
        // 状态文字在行首图标的 title;sub = 信息行(进度/速度/剩余,完成后大小/用时/位置)
        stage: row.querySelector('.fp-task-dot')?.title ?? '',
        dot: row.querySelector('.fp-task-dot')?.className.replace('fp-task-dot', '').trim() ?? '',
        sub: row.querySelector('.fp-task-info')?.textContent ?? '',
        subTitle: row.querySelector('.fp-task-info')?.title ?? '',
        bar: (() => {
          const fill = row.querySelector('.fp-task-bar:not(.hidden) > i');
          return fill ? (fill.dataset.pct || fill.style.width || null) : null;
        })(),
        actions: [...row.querySelectorAll('.fp-task-actions button')].map((b) => b.dataset.action + (b.disabled ? ':disabled' : '')),
      })),
    }),
    /// 任务中心操作:按标签(精确,其次包含)找任务行。'行' = 点整行;
    /// 取消/显示/打开/清除 = 点行尾对应按钮
    fileTaskClick: (label, action) => {
      const rows = [...document.querySelectorAll('#file-task-list .fp-task')];
      const text = (r) => r.querySelector('.fp-task-label')?.textContent ?? '';
      const row = rows.find((r) => text(r) === label) || rows.find((r) => text(r).includes(label));
      if (!row) return false;
      if (action === '行') { row.click(); return true; }
      const cls = { 取消: 'cancel', 显示: 'reveal', 打开: 'open', 清除: 'clear' }[action];
      const btn = cls && row.querySelector('.fp-task-' + cls);
      if (!btn || btn.disabled) return false;
      btn.click();
      return true;
    },
    /// 内部拖拽(应用内复制):从 fromName 行按下,移动到 toName 目录行或
    /// 'pane:<index>'(第 N 个可见文件分屏空白处),松开 —— 完整走 pointer 事件链。
    fileDragTo: (fromName, toSpec) => {
      const paneRows = '.term-pane.file-pane .file-row';
      const fromRow = [...document.querySelectorAll(paneRows)]
        .find((r) => r.querySelector('.f-name')?.textContent === fromName);
      if (!fromRow) return { ok: false, why: 'no-source' };
      let target, tRect;
      if (typeof toSpec === 'string' && toSpec.startsWith('pane:')) {
        target = [...document.querySelectorAll('.term-pane.file-pane')][Number(toSpec.slice(5))];
      } else {
        target = [...document.querySelectorAll(paneRows)]
          .find((r) => r.querySelector('.f-name')?.textContent === toSpec);
      }
      if (!target) return { ok: false, why: 'no-target' };
      tRect = target.getBoundingClientRect();
      const r = fromRow.getBoundingClientRect();
      const sx = r.left + 20, sy = r.top + 6;
      const tx = tRect.left + Math.min(40, tRect.width / 2), ty = tRect.top + Math.min(12, tRect.height / 2);
      const pe = (type, x, y) => new PointerEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 7, pointerType: 'mouse', isPrimary: true, buttons: 1 });
      fromRow.dispatchEvent(pe('pointerdown', sx, sy));
      document.dispatchEvent(pe('pointermove', sx + 4, sy + 4));
      document.dispatchEvent(pe('pointermove', (sx + tx) / 2, (sy + ty) / 2));
      document.dispatchEvent(pe('pointermove', tx, ty));
      const ghostOk = !document.querySelector('.file-drag-ghost.deny');
      document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, clientX: tx, clientY: ty, pointerId: 7, pointerType: 'mouse', isPrimary: true }));
      return { ok: true, ghostOk };
    },
    /// 多选语义探针:直接驱动 selectEntries(与行 click 同一函数),
    /// 渲染结果经 .selected 类名断言 —— DOM dispatch 在长链路实例上偶发挂起,
    /// 语义测试不必依赖事件派发路径。index 省略 = 焦点分屏,否则第 N 个可见分屏。
    fileSelect: (idx, mods, paneIndex = null) => {
      import('./sftp.js').then((m) => {
        const elp = paneIndex == null
          ? document.querySelector('.term-pane.file-pane.focused') || document.querySelector('.term-pane.file-pane')
          : [...document.querySelectorAll('.term-pane.file-pane')][paneIndex];
        const pane = elp ? m.filePaneFromEl(elp) : null;
        const en = pane && pane.entries[idx];
        if (!pane || !en) return;
        m.selectEntries(pane, en, idx, mods || {});
      });
      return true;
    },
    /// 文件行右键菜单:按名字在列表里找行并派发真实 contextmenu 事件
    fileCtxMenu: (name) => {
      const rows = [...document.querySelectorAll('.term-pane.file-pane .file-row')];
      const row = rows.find((r) => r.querySelector('.f-name').textContent === name);
      if (!row) return null;
      const r = row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.top + 6 }));
      return [...document.querySelectorAll('#ctx-menu .ctx-item')].map((b) => ({ label: b.querySelector('.ctx-label').textContent, disabled: b.disabled }));
    },
    ctxItemClick: (label) => {
      const btn = [...document.querySelectorAll('#ctx-menu .ctx-item')].find((b) => b.querySelector('.ctx-label').textContent === label);
      if (!btn) return false;
      btn.click();
      return true;
    },
    ctxMenuOpen: () => !$('#ctx-menu').classList.contains('hidden'),
    /// 注入 Tauri 拖放事件(与真机走同一条 onDragDropEvent 通道)。
    /// 用 event.emit 触发 webview 已注册的监听器 —— 测试因此覆盖的是真实链路,
    /// 而不是"手工调用上传函数"这种绕开事件绑定的假通过。
    fireDragDrop: (type, paths, pos) => {
      const payload = { position: pos || null };
      if (paths) payload.paths = paths;
      return window.__TAURI__.event.emit('tauri://drag-' + type, payload);
    },
    /// 拖拽上传提示条是否可见(拖到文件分屏上方时应出现)
    dropHintVisible: () => !!document.querySelector('.file-drop-hint:not(.hidden)'),
    // 关于弹窗:版本号的新家
    about: () => ({
      open: !$('#modal-about').classList.contains('hidden'),
      version: $('#about-version').textContent,
      platform: $('#about-platform').textContent,
    }),
    // 快捷键提示:断言按平台渲染(mac ⌘ / win·linux Ctrl)
    accelTitles: () => ({
      platform: window.nebula.platform,
      newtab: $('#btn-newtab').title,
      split: commandMenuItem('pane.split').key,
      // 关闭窗格的快捷键提示改在终端右键等菜单里显示,取同一份渲染结果
      closePane: commandMenuItem('workspace.close').key,
      hasDirectionMenus: !!$('#btn-split-left-right') || !!$('#btn-split-top-bottom'),
      zoom: (document.querySelector('.pane-zoom-btn') || {}).title || '',
    }),
    // 侧边栏底部:版本号与导入/导出均已移除(分别移入关于弹窗与侧栏「管理」菜单)
    footer: () => ({
      version: $('#app-version') ? $('#app-version').textContent : null,
      hasVersion: !!$('#app-version'),
      hasFingerprintBtn: !!$('#btn-fingerprints') && $('#btn-fingerprints').closest('.side-footer') !== null,
      // .side-footer 元素已整体移除:底部只剩快捷连接框
      text: document.querySelector('.side-footer') ? document.querySelector('.side-footer').textContent.trim() : '',
    }),
    // 顶层标题栏:各控件矩形、带拖拽属性的元素(须全在标题栏子树)、与二级区是否重叠
    titlebar: () => {
      const box = (el) => {
        if (!el || !el.getClientRects().length) return null;
        const r = el.getBoundingClientRect();
        return { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom) };
      };
      const bar = $('#titlebar');
      const hit = (a, b) => !!a && !!b && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
      const self = box(bar);
      const secondary = { tabbar: box($('#tabbar')), sidebar: box($('#sidebar')), aiHeader: box($('.ai-header')), statusbar: box($('#statusbar')) };
      return {
        bar: self,
        railHosts: box($('#rail-hosts')), railAi: box($('#rail-ai')),
        brand: box(bar.querySelector('.tb-brand')), traffic: box(bar.querySelector('.tb-traffic')),
        menubar: box($('#menubar')), winControls: box($('#win-controls')),
        dragRegions: [...document.querySelectorAll('[data-tauri-drag-region]')].map((el) => ({
          sel: el.id ? '#' + el.id : '.' + String(el.className).split(' ')[0], value: el.getAttribute('data-tauri-drag-region'), inTitlebar: bar.contains(el) })),
        overlaps: Object.entries(secondary).filter(([, r]) => hit(self, r)).map(([name]) => name),
        fullscreen: document.body.classList.contains('is-fullscreen'),
      };
    },
    // 窗格几何网格:用于断言"新增分屏后自动整理为均衡网格"
    paneGrid: () => {
      const panes = [...document.querySelectorAll('.term-pane')].map((p) => {
        const r = p.getBoundingClientRect();
        return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)];
      });
      const tops = [...new Set(panes.map((p) => p[1]))].sort((a, b) => a - b);
      const rows = tops.map((t) => panes.filter((p) => p[1] === t).length);
      const widths = panes.map((p) => p[2]);
      const heights = panes.map((p) => p[3]);
      // 逐行明细:同一行内的窗格应等宽、各行应等高(等分网格的判据)。
      // 注意"最后一行只放 1 个窗格"时它会占满整行 —— 宽度自然与上一行不同,
      // 这是 tmux 式 2+1 的常态,不是缺陷。
      const rowDetail = tops.map((t) => {
        const inRow = panes.filter((p) => p[1] === t);
        const ws = inRow.map((p) => p[2]);
        return { count: inRow.length, minW: Math.min(...ws), maxW: Math.max(...ws), h: inRow[0][3] };
      });
      return {
        count: panes.length,
        rows,
        cols: rows.length ? Math.max(...rows) : 0,
        rowDetail,
        // 行内等宽 / 行间等高;以及"最窄窗格"是否仍可用
        withinRowWidthSpread: rowDetail.length ? Math.max(...rowDetail.map((r) => r.maxW - r.minW)) : 0,
        acrossRowHeightSpread: rowDetail.length ? Math.max(...rowDetail.map((r) => r.h)) - Math.min(...rowDetail.map((r) => r.h)) : 0,
        minW: widths.length ? Math.min(...widths) : 0,
        minH: heights.length ? Math.min(...heights) : 0,
        widthSpread: widths.length ? Math.max(...widths) - Math.min(...widths) : 0,
        heightSpread: heights.length ? Math.max(...heights) - Math.min(...heights) : 0,
      };
    },
    // 终端缓冲状态:供 e2e 断言(回滚上限是否生效、内容是否送达)
    termBuffer: () => {
      const s = state.sessions.get(state.activeId);
      if (!s) return null;
      const b = s.term.buffer.active;
      return {
        scrollback: Number(s.term.options.scrollback),
        length: b.length,
        baseY: b.baseY,
      };
    },
    // 资源监控条:用给定采样值驱动**真实**渲染路径,并回报各元素几何。
    // 用于回归"数据不定长导致布局抖动" —— 断言不同取值下每个元素的 left/width 恒定。
    // 同时回报渲染文本:测试据此确认"值确实变了",否则几何不变可能只是没渲染出来的假通过。
    monitorProbe: (samples) => {
      const s = state.sessions.get(state.activeId);
      if (!s) return null;
      const ids = ['#mon-lat', '#mon-cpu', '#mon-mem-det', '#mon-disk-det', '#mon-rx', '#mon-tx', '#mon-spark-cpu', '#mon-note', '#mon-cpu-bar', '#mon-mem-bar'];
      const prev = state.metrics.get(state.activeId);
      const history = state.metricHistory.get(state.activeId);
      const out = [];
      for (const sample of samples) {
        state.metrics.set(state.activeId, { supported: true, sessionId: state.activeId, ...sample });
        // 固定历史:sparkline 方格数随采样增长会独立改变自身宽度,先隔离这一变量
        state.metricHistory.set(state.activeId, new Array(16).fill(sample.cpuPct == null ? 0 : sample.cpuPct));
        renderMonitorBar();
        const geo = {};
        for (const id of ids) {
          const el = document.querySelector(id);
          if (!el) continue;
          const r = el.getBoundingClientRect();
          geo[id] = [Math.round(r.left * 10) / 10, Math.round(r.width * 10) / 10];
        }
        // 状态栏(监控块的容器)几何:高度变化说明整行折了;行尾按钮的位置
        // 更能说明"监控是否把按钮挤走"——监控数据变化绝不该推动按钮。
        const bar = document.querySelector('#monitor-bar');
        const br = bar.getBoundingClientRect();
        const sb = document.querySelector('#statusbar');
        const btns = ['#btn-session-more', '#btn-disconnect', '#btn-reconnect']
          .map((id) => document.querySelector(id))
          .filter((e) => e && !e.classList.contains('hidden'))
          .map((e) => Math.round(e.getBoundingClientRect().right * 10) / 10);
        geo.__bar = [
          Math.round(sb.getBoundingClientRect().height * 10) / 10,
          sb.scrollWidth - sb.clientWidth,
          Math.round(br.width * 10) / 10,
          btns,
        ];
        // 渲染文本:证明这次采样真的反映到了界面上
        geo.__text = { cpu: $('#mon-cpu').textContent, mem: $('#mon-mem-det').textContent, disk: $('#mon-disk-det').textContent, rx: $('#mon-rx').textContent, tx: $('#mon-tx').textContent, lat: $('#mon-lat').textContent, note: $('#mon-note').textContent };
        out.push(geo);
      }
      if (prev === undefined) state.metrics.delete(state.activeId); else state.metrics.set(state.activeId, prev);
      if (history === undefined) state.metricHistory.delete(state.activeId); else state.metricHistory.set(state.activeId, history);
      return out;
    },
  };
}

