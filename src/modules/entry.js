// 应用入口装配:启动流程与对外导出(原 entry.js 的薄门面)。
import { $, api, applyAccelTitles, bindExternalLinks, bindHelpTips, bindModalInteractions, state, toast } from './core.js';
import { bindOverlayManager } from './overlay-manager.js';
import { applyTheme, bindPaneToolbars, bindTabStrip, bindSelectionExplain, setWelcomeRenderer, syncTabChrome } from './terminal.js';
import { bindHostAiAction, refreshHosts, renderWelcomeLaunchpad } from './hosts.js';
import { bindRdpEvents } from './rdp.js';
import { bindVncEvents } from './vnc.js';
import { aiSend, bindAiCodeActions, bindAiScroll, ensureDefaultAiThread, loadAiThreadsFromDisk, refreshAiModels, renderAiMessage, setAiBusy, activeAiThread, updateAiContextIndicator } from './ai.js';
import { referenceHostPaths, referenceMetricsForHost, referenceTerminalText } from './ai-reference.js';
import { bindRemoteEditor } from './remote-editor.js';
import { setRightPanel } from './right-panel.js';
import { accelSpec, invalidateKeymapCache } from './keymap.js';
import { bindPalette } from './palette.js';
import { buildNativeMenu } from './native-menu.js';
import { bindWindowControls } from './window-controls.js';
import { buildMenubar } from './menubar.js';
import { hydrateIcons } from '../shared/icons.js';
import { bindUpdaterUi, setAboutOpener, startUpdater } from './updater.js';
import { bindContextMenu, termFromEvent, openTermCtxMenu, bindFileDrop } from './entry/context-menus.js';
import { openAbout } from './entry/about-modal.js';
import { toggleSidebar, syncSidebarToggle, setupResizers } from './entry/resizers.js';
import { installUiContract } from './ui-contract.js';
import { bindDomEvents } from './entry/dom-bindings.js';
import { bindIpcListeners } from './entry/ipc-listeners.js';
import { installE2EProbes } from './entry/e2e-probes.js';
import { startAiThreadForHost } from './entry/host-ai-launcher.js';

export { termFromEvent, openTermCtxMenu, bindContextMenu, bindFileDrop } from './entry/context-menus.js';
export { openAbout } from './entry/about-modal.js';

export function bindEvents() {
  bindDomEvents();
  bindIpcListeners();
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
  // 解 terminal→ai 循环依赖:选中「解释 / 引用」按钮点击时经此回调 aiSend / referenceTerminalText;
  // 回复/引用在 AI 页签里,先把它切出来
  bindSelectionExplain._aiSend = (text, mode, opts) => {
    setRightPanel(true, 'ai');
    return aiSend(text, mode, opts);
  };
  bindSelectionExplain._aiRef = (sel, opts) => {
    setRightPanel(true, 'ai');
    return referenceTerminalText(sel, opts);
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
  bindHelpTips();
  bindAiCodeActions();
  bindAiScroll();
  bindEvents();
  buildMenubar();
  bindPalette();
  bindPaneToolbars();
  bindRdpEvents();
  bindVncEvents();
  // 桌面窗格 phase 变化后同步标签标题与状态点(连上/断开经过 renderVncOverlay)
  window.addEventListener('nebula:desktop-state', () => syncTabChrome());
  bindTabStrip();
  setupResizers();
  bindContextMenu();
  bindWindowControls();
  bindUpdaterUi();
  setAboutOpener(openAbout);
  setWelcomeRenderer(renderWelcomeLaunchpad);
  bindHostAiAction(startAiThreadForHost);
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

function installRuntimeHooks() {
  installUiContract();
  if (globalThis.__NB_BUILD_E2E_PROBES__ !== false) {
    installE2EProbes();
  }
}

installRuntimeHooks();
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  // 兜底:若 Rust 侧在 page load 完成后再派发 nebula:e2e-enable(仅 test_mode),
  // 补装测试探针与 UI 契约观察器(幂等)。正常生产运行不会触发此事件。
  window.addEventListener('nebula:e2e-enable', installRuntimeHooks, { once: true });
}
