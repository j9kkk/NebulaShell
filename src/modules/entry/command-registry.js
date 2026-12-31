// 入口:命令注册(所有 workspace.*/session.*/panel.* 等命令)与会话/窗口关闭确认。
import { $, activeTab, api, askConfirm, bindMenuButton, copyText, openModal, state, toast } from '../core.js';
import { ctxSections } from '../../shared/menu-spec.js';
import { bindCommandButtons, commandMenuItem, refreshCommandStates, registerCommand } from '../commands.js';
import { activateSession, addFilePane, autoLayoutTab, openTabList, filePaneBlocker, clearActiveTerm, closeActivePane, closeTab, disconnectSession, focusedPaneId, leafCount, maxPaneCapacity, newTabWithPicker, openBroadcastPicker, openLogFolder, openTermSearch, paneOwner, readClipboardText, reconnectSession, renameTab, splitActive, togglePaneZoom, toggleReadonly, toggleSessionRecord, toggleTabTiling } from '../terminal.js';
import { openFingerprints, openHostModal, renderHosts, saveUiPrefs, uiPrefs } from '../hosts.js';
import { openHostLibrary } from '../host-library.js';
import { activeRdpPane, disconnectRdpPane, reconnectRdpPane } from '../rdp.js';
import { activeVncPane, disconnectVncPane, reconnectVncPane } from '../vnc.js';
import { openExportDialog, openImportDialog } from '../transfer.js';
import { closeCloudForm, refreshCloudAccounts } from '../cloud.js';
import { aiDiagnose, cycleAiReasoningEffort, newAiThread } from '../ai.js';
import { openSnippetsModal } from '../snippets.js';
import { confirmTransferInterrupt, lastDownloadLocation, revealLastDownload } from '../file-transfer.js';
import { openSettings } from '../settings.js';
import { openCastPlayer } from '../cast-player.js';
import { rightTabShown, setRightPanel, toggleRightTab } from '../right-panel.js';
import { openBatchModal, openForwardModal, openHistoryModal } from '../tools.js';
import { openPalette } from '../palette.js';
import { toggleFullscreen } from '../window-controls.js';
import { hasAvailableUpdate } from '../updater.js';
import { openAbout } from './about-modal.js';
import { toggleSidebar } from './resizers.js';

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

/// E2 会话条「⋯」更多菜单:收拢会话录制 / 清屏 / 只读 + 广播与 AI 诊断,
/// 会话条主面只留重连与断开,避免五颗灰按钮并排压迫终端区。
export function sessionMoreItems() {
  return ctxSections([
    [commandMenuItem('session.record'), commandMenuItem('session.clear'), commandMenuItem('session.readonly')],
    [commandMenuItem('tools.broadcast'), commandMenuItem('session.diagnose')],
  ]);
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
export function requestWindowClose() {
  const win = window.__TAURI__?.window?.getCurrentWindow?.();
  if (!win) { toast('当前环境无法关闭窗口', 'error'); return; }
  return win.close();
}

let closePrompt = null;
/// 关闭确认:会话数优先用后端读到的值;后端读锁失败时(-1)用前端的已连接数。
export async function confirmAppClose({ transfers = 0, sessions = -1 } = {}) {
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

export function setupWorkspaceCommands() {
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
    run: () => openSettings() });
  // 关于弹窗已承载完整检查更新流程:PC 主菜单「更多」只保留这一条,有新版本时带后缀并保留更新检索词
  registerCommand('app.about', {
    icon: 'info', tooltip: '版本信息、检查更新与致谢',
    label: () => (hasAvailableUpdate() ? '关于 NebulaShell (有新版本)' : '关于 NebulaShell'),
    category: 'app',
    keywords: ['about', 'version', 'update', 'check update', 'upgrade', 'gy', 'guanyu', 'banben', 'gx', 'gengxin', 'jcgx', '检查更新'],
    run: openAbout,
  });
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
    return count(ctx) > 1 && (!!t.pane?.sessionId || (t.explicit && (t.pane?.kind === 'file' || t.pane?.kind === 'rdp' || t.pane?.kind === 'vnc')));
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
  // AI 助手:右轨 #rail-ai / 主菜单「视图与面板」/ ⌘⌥B 三处共用这一条正式命令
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
  // 桌面窗格没有 SSH 会话对象:这几条命令对远程桌面(RDP / VNC)走自己的分支,
  // 否则按钮永远是禁用态(状态栏明明写着已连接,断开却点不动)。
  const activeDesktop = () => activeRdpPane() || activeVncPane();
  const desktopLive = (pane) => ['connected', 'connecting', 'cert'].includes(pane?.phase);
  const desktopRetryable = (pane) => ['down', 'idle'].includes(pane?.phase);
  // 显式目标(监控面板传入 sessionId / 窗格工具条传入 paneId)优先于「活动窗格」:
  // 活动窗格是桌面时,重连 SSH 主机的请求不能被桌面分支劫持。
  const desktopTarget = (ctx) => (targetOf(ctx).explicit ? null : activeDesktop());
  registerCommand('session.reconnect', { icon: 'rotate', tooltip: '重新连接当前会话', label: '重新连接', category: 'session', keywords: ['reconnect', 'cl', 'chonglian'],
    enabled: (ctx) => (desktopTarget(ctx) ? desktopRetryable(desktopTarget(ctx)) : !!session(ctx) && !live(session(ctx))),
    reason: (ctx) => (desktopTarget(ctx) ? '远程桌面仍在连接中' : !session(ctx) ? noSession : session(ctx).status === 'connecting' ? '会话正在连接' : '会话已连接'),
    run: (ctx) => {
      const pane = desktopTarget(ctx);
      if (!pane) return reconnectSession(session(ctx).sessionId);
      return pane.kind === 'vnc' ? reconnectVncPane(pane) : reconnectRdpPane(pane);
    } });
  registerCommand('session.disconnect', { icon: 'plug', tooltip: '断开当前会话', label: '断开连接', category: 'session', keywords: ['disconnect', 'dk', 'duankai'],
    enabled: (ctx) => (activeDesktop() ? desktopLive(activeDesktop()) : live(session(ctx)) || !!session(ctx)?.reconnectScheduled),
    reason: (ctx) => (activeDesktop() ? '远程桌面未连接' : sessionReason(ctx)),
    run: async (ctx) => {
      const pane = activeDesktop();
      if (pane) return pane.kind === 'vnc' ? disconnectVncPane(pane) : disconnectRdpPane(pane);
      const id = session(ctx).sessionId;
      if (await confirmTransferInterrupt([id])) disconnectSession(id);
    } });
  registerCommand('session.readonly', { icon: 'lock', tooltip: '切换只读模式，防止误输入', label: '只读模式', category: 'session', keywords: ['read only', 'readonly', 'zd', 'zhidu'],
    enabled: (ctx) => (activeDesktop() ? activeDesktop().phase === 'connected' : session(ctx)?.status === 'connected'),
    reason: (ctx) => (activeDesktop() ? '远程桌面未连接' : sessionReason(ctx)),
    checked: (ctx) => (activeDesktop() ? !!activeDesktop().readOnly : !!session(ctx)?.readOnly),
    run: (ctx) => toggleReadonly(session(ctx)?.sessionId) });
  // 会话录制:唯一入口。原「会话日志」(session.log) 与「开始录像」(session.record)
  // 两条并列命令已合流 —— 录制格式(cast 录像 / text / raw)由设置页决定,
  // 命令只负责「开始/停止」这一件事,不再出现互斥的第二条录制入口。
  // 文案/可用性按目标会话(session(ctx))判定:窗格工具条与右栏传入的显式目标
  // 不能被活动标签替换,否则别的会话在录时会显示错的「停止录制」。
  registerCommand('session.record', { icon: 'video', tooltip: '开始或停止录制本次会话', label: (ctx) => (session(ctx)?.logActive ? '停止录制' : '录制会话'),
    category: 'session', keywords: ['record', 'log', 'cast', 'video', 'luzhi', 'luxiang', 'rizhi'],
    enabled: (ctx) => { const s = session(ctx); return !!s && !s.logBusy && (s.status === 'connected' || !!s.logActive); },
    reason: (ctx) => { const s = session(ctx); if (!s) return noSession; if (s.logBusy) return '正在处理录制操作'; return '会话未连接'; },
    checked: (ctx) => !!session(ctx)?.logActive,
    run: (ctx) => toggleSessionRecord(session(ctx).sessionId) });
  registerCommand('session.replay', { icon: 'play', tooltip: '回放录制好的会话录像', label: '会话回放', category: 'session', kind: 'dialog', keywords: ['cast', 'replay', 'asciicast', 'huifang', 'luzhi'], run: () => openCastPlayer() });
  registerCommand('session.log.folder', { icon: 'folderOpen', tooltip: '打开录像所在文件夹', label: '打开录像文件夹', category: 'session', keywords: ['log folder', 'logs', 'rzwjj', 'rizhi', 'luxiang'], run: () => openLogFolder() });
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
