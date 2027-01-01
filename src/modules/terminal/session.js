// 终端域子模块:session
import { $, activeTab, api, copyText, hasOpenModal, openExternalLink, state, toast } from '../core.js';
import { focusState, lastResize } from './shared-state.js';
import { appShortcutOf, matchAction } from '../keymap.js';
import { dropSessionMetrics, renderMonitorBar, renderMonitorDrawer } from '../monitor.js';
import { syncFilePaneTerminalEntries } from '../sftp.js';
import { confirmTransferInterrupt } from '../file-transfer.js';
import { feed as feedLine } from '../../shared/cmdline.js';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { ImageAddon } from '@xterm/addon-image';
import { clampTermFontSize, termFontStack, termTheme } from '../theme.js';
import { hub } from './hub.js';
import { readClipboardText } from './clipboard.js';
import { enqueueSshData, flushSshData, appendCollectedOutput, initOutputBuffer } from './stream.js';

export function createSession(host, paneId, tabId, dir, options = {}) {
  // Resolve explicit pane ownership before any active-tab accessor or await.
  let tab = paneId ? hub.paneOwner(paneId, tabId) : (tabId ? state.tabs.get(tabId) : activeTab());
  if ((paneId || tabId) && !tab) return null;
  if (!tab) tab = hub.createTab();
  if (paneId && tab.panes.get(paneId)?.sessionId) return null;
  // 文件分屏绝不能被终端会话占用(它有自己的内容与状态)
  if (paneId && tab.panes.get(paneId)?.kind === 'file') return null;
  const sessionId = crypto.randomUUID();
  const shouldActivate = options.activate !== false;
  if (shouldActivate) hub.setActiveTabId(tab.id);

  let targetPaneId = paneId || (tab.layout && hub.firstEmptyLeaf(tab.layout, tab));
  let addedPane = false;
  if (!targetPaneId) {
    addedPane = true;
    const anchor = tab.layout
      ? (tab.activePaneId || state.sessions.get(tab.sessionId)?.paneId || hub.firstLeafPaneId(tab.layout))
      : null;
    targetPaneId = hub.newPaneId();
    tab.layout = hub.insertPaneIntoLayout(tab.layout, targetPaneId, { anchorPaneId: anchor, ratio: 0.5 });
    tab.panes.set(targetPaneId, { id: targetPaneId, el: hub.makePaneEl(targetPaneId, tab.id), sessionId: null });
  }
  tab.panes.get(targetPaneId).sessionId = sessionId;
  // 标签从纯文件分屏恢复出终端窗格:收起文件工具栏的「打开终端」入口。
  syncFilePaneTerminalEntries(tab);
  // 走到这里说明"该标签原本没有空窗格"(否则会在上面复用),即刚刚新增了一格。
  // 新格是在活动格旁一刀切出来的,布局随之偏斜;与 splitActive 一致地整理成
  // 等分网格。reflow 内部已调用 renderLayout,故不再重复渲染。
  if (addedPane && tab.panes.size > 1) hub.reflowIfSplitting(dir, tab);
  else if (tab.id === state.activeTabId || state.workspace?.mode === 'tiled') hub.renderLayout(); // Mount before opening visible terminals.

  const pane = tab.panes.get(targetPaneId).el;
  pane.innerHTML = '';
  pane.dataset.session = sessionId;
  // 窗格四周的内边距底色跟随终端配色,不能露出外层 --bg(换预设后出现异色边)
  pane.style.background = termTheme().background;

  const ts = (state.settings && state.settings.terminal) || {};
  const term = new Terminal({
    fontSize: clampTermFontSize(ts.fontSize),
    fontFamily: termFontStack(ts.fontFamily),
    // 行距与设置页预览 .term-preview-screen 的 line-height: 1.2 显式对齐,
    // 不依赖 xterm 内部默认值变动导致预览与实机行距不一致。
    lineHeight: 1.2,
    cursorBlink: true,
    scrollback: Number(ts.scrollback) || 2000,
    theme: termTheme(),
    linkHandler: { activate: (_event, uri) => openExternalLink(uri) },
  });
  const fit = new FitAddon();
  const search = new SearchAddon();
  term.loadAddon(fit);
  term.loadAddon(search);
  term.loadAddon(new WebLinksAddon((_event, uri) => openExternalLink(uri))); // D7:链接识别,点击经主进程开系统浏览器
  // 内联图片(D11 子集):iTerm IIP(OSC 1337)的 PNG/JPEG/GIF,渲染进 .xterm-screen
  // 的独立 canvas 层。sixelSupport 关掉有两个目的:本期只承诺 IIP 三种格式;
  // 且关掉后 DA1 回复与不装本 addon 完全一致(\x1b[?1;2c),远端观感零变化 ——
  // 不会因声明 sixel(参数 4)而导致只发六图的工具把图发过来却画不出。
  const image = new ImageAddon({
    sixelSupport: false,
    iipSupport: true,
    enableSizeReports: true,
    pixelLimit: 16 * 1024 * 1024,
    // addon 默认 128MB(按解包后 RGBA 计)。分屏时每个终端各持一份限额,
    // 收到 64MB 避免多开时叠成数倍占用。
    storageLimit: 64,
    showPlaceholder: true,
  });
  term.loadAddon(image);
  const surface = document.createElement('div');
  surface.className = 'term-surface';
  pane.appendChild(surface);
  term.open(surface);
  hub.guardOffscreenSelection(term);
  if (pane.isConnected) { try { fit.fit(); } catch { /* background terminal has no geometry yet */ } }
  // WebGL 渲染器:DOM 渲染器逐字符建 span,大批量输出(构建日志/vim/htop)时
  // 主线程掉帧,是终端输出流畅度的主要瓶颈。上下文丢失(GPU 重置/驱动切换、
  // GL 上下文数超限)时 dispose 自己,xterm 自动退回 DOM 渲染器,可用性不受影响。
  // 挂载时机统一走 syncWebglForVisibility:仅可见会话持有 GL 上下文。
  // innerHTML 清空会抹掉窗格按钮,重新挂回
  hub.appendPaneButtons(pane, targetPaneId, tab.id);

  // 输入:只读拦截(D9) / 广播分发(E5) / 命令历史采集(F2) / AI 诊断素材采集
  // 终端自动回复(DA1、XTSMGRAPHICS 等能力查询的应答)也走 onData,它必须发给
  // 远端(否则对端等不到应答),但不是用户敲的字符,不能喂进命令行模型 ——
  // 否则白白把当前行标脏。xterm 内部 triggerDataEvent(data, wasUserInput) 带来源
  // 标志,却不透传给 onData,只能在外层记录。(私有 API;项目已有同类用法,
  // 见 _selectionService。结构变化时退化为不过滤,不影响输入发送。)
  const inputOrigin = hub.trackUserInputOrigin(term);

  term.onData((d) => {
    const s = state.sessions.get(state.activeId);
    if (!s || s.sessionId !== sessionId) return;
    // 未连接时回车=就地重连(横幅提示的唯一交互),其余输入丢弃。自动重连只覆盖
    // 可重试的网络错误,认证失败/指纹变更仍走 reconnectSession 的原有确认路径。
    if (s.status !== 'connected') {
      if (d === '\r' && !hasOpenModal()) hub.reconnectSession(sessionId);
      return;
    }
    if (s.readOnly || hasOpenModal()) return;
    // 自动应答只跳过历史模型,照常发往远端(协议请求必须回应)。
    if (inputOrigin.isUserInput()) hub.consumeCommandKeys(s, d);
    const targets = state.broadcast && state.broadcast.has(sessionId)
      ? [...state.broadcast].map((id) => state.sessions.get(id)).filter((x) => x && x.status === 'connected' && !x.readOnly)
      : [s];
    for (const t of targets) {
      hub.writeSessionInput(t.sessionId, d);
    }
  });
  term.attachCustomKeyEventHandler((ev) => {
    if (ev.type !== 'keydown') return true;
    // 应用快捷键不进 xterm:否则 Ctrl+Shift+Enter 被当回车发给 shell、
    // Ctrl+3..7 被转成控制字符。返回 false 时 xterm 不处理也不取消事件,
    // 它照常冒泡到 entry.js 的全局分发。
    if (appShortcutOf(ev)) return false;
    // 画着灰字时 Esc = 只收起提示:既不透传 \x1b(远端 Shell 里那是进 vi 模式),
    // 也不让它进行模型 —— feedLine 收到的是没回显的按键,残留转义会让整行永久标脏。
    if (ev.key === 'Escape' && session.ghostSuggestion) {
      ev.preventDefault();
      hub.hideGhost(session);
      return false;
    }
    // 画着 Ghost Text 时 ArrowRight / Alt+ArrowRight = 采纳:这是补全的通用手感。
    // 只在真的有建议时接管,平时仍是纯光标移动;Tab 永远不劫持(远端 Shell 的补全),
    // Shift/Ctrl/⌘+方向键属于选区与程序快捷键,也不接管。
    if (ev.key === 'ArrowRight' && !ev.shiftKey && !ev.ctrlKey && !ev.metaKey
      && session.ghostSuggestion && hub.acceptGhost(session)) {
      ev.preventDefault();
      return false;
    }
    // 复制按"是否存在选区"分流(Windows Terminal 同款规则):
    // 有选区 = 复制意图,绝不把 \x03 发给 shell —— 否则正在跑的命令立即被终止;
    // 无选区的纯 Ctrl+C = 中断意图,放行给 xterm 发 \x03(SIGINT)。
    // macOS 的复制只认 ⌘C,Ctrl+C 不进这里,一律是 SIGINT。
    // preventDefault 拦掉浏览器默认复制:终端选区是 xterm 内部状态(WebGL 渲染下
    // DOM 里没有选中文本),默认行为只会把别处 UI(AI 面板/主机列表)的 DOM 选区
    // 塞进剪贴板 —— 表现为"复制的不是选中的内容"。
    if (matchAction('term.copy', ev)) {
      ev.preventDefault();
      const sel = term.hasSelection() ? term.getSelection() : '';
      if (sel) {
        copyText(sel).then((ok) => { if (!ok) toast('复制失败：剪贴板不可用', 'error'); });
        return false;
      }
      return ev.ctrlKey && !ev.shiftKey && !ev.metaKey;
    }
    if (matchAction('term.paste', ev)) {
      // preventDefault 拦掉浏览器默认粘贴:否则 keydown 的默认动作会在 textarea
      // 上再触发一次原生 paste 事件,xterm 的粘贴监听器插入一次、下面的手动
      // 读取链路又插入一次 —— 粘贴内容出现两遍。
      ev.preventDefault();
      readClipboardText().then((t) => { if (t) term.paste(t); });
      return false;
    }
    if (matchAction('term.selectAll', ev)) {
      ev.preventDefault();
      term.selectAll();
      return false;
    }
    return true;
  });

  // 标签元素由标签模型持有(不再每个会话建一个标签):
  // 一个标签可在其内部承载多个分屏窗格。
  const session = { sessionId, host, term, fit, search, paneId: targetPaneId, pane, tabId: tab.id, status: 'connecting', readOnly: false, histBuf: '', inAltScreen: false, reconnectAttempt: 0, connection: host.quick ? { kind: 'quick', host: { ...host } } : { kind: 'saved', hostId: host.id }, connectionEpoch: 0, remoteCwd: null, lastCmd: '', lastOutput: '', collectOutput: false, ghostEl: null, ghostSuggestion: null, ghostFetching: false };
  initOutputBuffer(session);
  hub.bindSelectionExplain(session);
  // OSC 7(shell 集成):部分 shell 配置后会在每个提示符前上报当前目录
  // (\x1b]7;file://host/path\x07)。顺路记录到 remoteCwd,文件面板首次打开时
  // 若 exec 探测不可用,可作为初始目录的兜底。格式不符一律忽略,不吃掉事件。
  try {
    term.parser.registerOscHandler(7, (data) => {
      let p = String(data || '');
      if (p.startsWith('file://')) {
        const i = p.indexOf('/', 'file://'.length);
        if (i < 0) return false;
        p = p.slice(i);
      }
      if (!p.startsWith('/')) return false;
      try { p = decodeURIComponent(p); } catch { /* 编码异常按原文处理 */ }
      session.remoteCwd = p;
      return false; // 不吞事件:其它观察者(如有)仍可见
    });
  } catch { /* 老版本 xterm 无 parser API:跳过 */ }
  // 备用屏幕(alt screen)跟踪:top/vim/less/htop 等全屏程序用 DEC 私有模式
  // ?1049(老程序 ?47/?1047)切换屏幕缓冲区,期间敲的是程序快捷键,见
  // consumeCommandKeys。返回 false 不吞事件,xterm 自身仍要执行切换。
  try {
    const altScreenEdge = (on) => (params) => {
      for (const p of params) {
        const mode = Array.isArray(p) ? p[0] : p;
        if (mode === 1049 || mode === 47 || mode === 1047) hub.setAltScreen(session, on);
      }
      return false;
    };
    term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, altScreenEdge(true));
    term.parser.registerCsiHandler({ prefix: '?', final: 'l' }, altScreenEdge(false));
  } catch { /* 老版本 xterm 无 parser API:跳过 */ }
  // 命令采集的判定时机(见 consumeCommandKeys):换行在解析过程中同步触发,早于
  // 同一批数据里随后的清屏;每批写入解析完再补一次。ESC c 全屏复位不经 CSI,
  // 由缓冲区切换事件兜底备用屏幕状态。
  try {
    term.onLineFeed?.(() => hub.drainCommands(session));
    // 每批输出解析完:除了补采集,灰字也要按真实光标重新摆一下 —— onData 那一刻
    // buffer 光标还停在上一格,回显落地后才是真位置。
    term.onWriteParsed?.(() => { hub.drainCommands(session); hub.syncGhostPosition(session); });
    // 视口滚动(xterm 的 onScroll 是 IEvent,可多订阅):离底看历史时收起灰字
    term.onScroll?.(() => hub.syncGhostPosition(session));
    term.buffer?.onBufferChange?.((buf) => hub.setAltScreen(session, buf.type === 'alternate'));
  } catch { /* 老版本 xterm:只靠 CSI 钩子与超时 */ }
  // 清屏(CSI 2J / 3J):整屏内容连同灰字一起没了,立即收起,否则清空后的屏幕上
  // 会留一行没有来源的灰字。返回 false 不吞事件,xterm 自己还要擦屏。
  try {
    term.parser.registerCsiHandler({ final: 'J' }, (params) => {
      const mode = Array.isArray(params[0]) ? params[0][0] : params[0];
      if (mode === 2 || mode === 3) hub.hideGhost(session);
      return false;
    });
  } catch { /* 老版本 xterm 无 parser API:跳过 */ }
  state.sessions.set(sessionId, session);
  // 观测与 E2E 钩子：受构建期开关门控，NEBULA_INCLUDE_E2E_PROBES=0 时整段由 esbuild 死代码裁剪。
  if (globalThis.__NB_BUILD_E2E_PROBES__ !== false) {
    if (window.__NB_E2E__ || window.nebula?.testMode) {
      window.__NB_TERM_OPTIONS__ = () => {
        const active = state.sessions.get(state.activeId) || [...state.sessions.values()].at(-1);
        const options = active?.term?.options;
        return options ? { fontFamily: options.fontFamily || '', fontSize: options.fontSize } : null;
      };
    }
    // WebGL 渲染下终端文本不再出现在 .xterm-rows 的 DOM 里，测试统一基于 buffer API 读取。
    if (window.__NB_E2E__) {
      window.__NB_TERM_TEXT__ = () => {
        const s = state.sessions.get(state.activeId);
        if (!s) return '';
        const buf = s.term.buffer.active;
        const lines = [];
        for (let i = 0; i < buf.length; i++) {
          const line = buf.getLine(i);
          lines.push(line ? line.translateToString(true) : '');
        }
        return lines.join('\n');
      };
      // 某段 buffer 文本在屏幕上的单元格坐标（相对 viewportY，避免长会话滚出视口偏移）。
      window.__NB_TERM_CELL__ = (spans) => {
        const s = state.sessions.get(state.activeId);
        if (!s) return null;
        const buf = s.term.buffer.active;
        const screen = document.querySelector('.term-pane.focused .term-surface .xterm-screen')
          || document.querySelector('.term-surface .xterm-screen');
        if (!screen) return null;
        const r = screen.getBoundingClientRect();
        if (!(r.width > 0 && r.height > 0)) return null;
        for (let i = 0; i < buf.length; i++) {
          const line = buf.getLine(i);
          const text = line ? line.translateToString(true) : '';
          const col = text.indexOf(spans);
          if (col < 0) continue;
          const row = i - buf.viewportY;
          if (row < 0 || row >= s.term.rows) continue;
          const cw = r.width / s.term.cols;
          const chh = r.height / s.term.rows;
          return {
            x: Math.round(r.x + (col + 4) * cw + cw / 2),
            y: Math.round(r.y + row * chh + chh / 2),
          };
        }
        return null;
      };
    }
  }
  tab.sessionId = sessionId;
  hub.syncTabChrome();
  // 走统一的激活路径:打上 .focused、刷新状态栏、fit 并聚焦。
  // (activateTab 在"已是当前标签"时提前返回,不会清空 DOM 把刚挂好的终端摘掉。)
  if (shouldActivate) activateSession(sessionId);
  updateWelcome();
  session.pendingFirstPaint = true;
  return session;
}

const FIRST_PAINT_FALLBACK_MS = 300;

function hasNonZeroGeometry(el) {
  if (!el) return false;
  if (typeof el.getBoundingClientRect === 'function') {
    const rect = el.getBoundingClientRect();
    return !!(rect && rect.width > 0 && rect.height > 0);
  }
  return (el.clientWidth || 0) > 0 && (el.clientHeight || 0) > 0;
}

function clearFirstPaint(session, { cancelNeed = false } = {}) {
  if (!session) return;
  if (session._paintRaf) {
    if (session._paintRafKind === 'raf' && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(session._paintRaf);
    } else {
      clearTimeout(session._paintRaf);
    }
    session._paintRaf = 0;
    session._paintRafKind = null;
  }
  if (session._paintTimer) {
    clearTimeout(session._paintTimer);
    session._paintTimer = null;
  }
  if (session._paintObserver) {
    try { session._paintObserver.disconnect(); } catch { /* ignore */ }
    session._paintObserver = null;
  }
  session._paintPending = false;
  if (cancelNeed) {
    session._needsFirstPaint = false;
    session.pendingFirstPaint = false;
  }
}

/// 首帧重算行几何(会话首个数据绘制完成后触发)。
///
/// 背景:xterm 的 DOM 渲染器在 open() 时缓存一次行几何;新建会话时容器尚未
/// 完成布局,缓存的行高不可用,表现为"缓冲区有数据、DOM 的行却是空的"。
/// 仅在容器已有非零布局尺寸且使用 DOM 渲染器时触发一次 rAF 级重算;
/// 若 `fit.fit()` 已改变行列数则直接复用该次 resize,仅在尺寸未变时执行两次行数切换(始终 <= 2);
/// 若已挂载 WebGL 则跳过 resize 抖动;后台未挂载/不可见时保留 `_needsFirstPaint`
/// 待切回可见或重新挂载时接续;可见但 0×0 几何时用 ResizeObserver + 单次有界超时收口。
function isSessionMountedInLayout(session) {
  if (!session?.pane?.isConnected || !state.sessions.has(session.sessionId)) return false;
  const tab = state.tabs?.get?.(session.tabId);
  if (!tab) return hub.visibleSessions().includes(session);
  const tiled = state.workspace?.mode === 'tiled';
  if (!tiled && tab.id !== state.activeTabId) return false;
  if (tab.zoomPaneId && tab.zoomPaneId !== session.paneId) return false;
  if (typeof hub.findLeafPath === 'function' && tab.layout && !hub.findLeafPath(tab.layout, session.paneId)) {
    return false;
  }
  return true;
}

export function firstPaint(session) {
  const { term, pane, fit } = session || {};
  if (!term || !pane || !state.sessions.has(session.sessionId)) return;
  session._needsFirstPaint = true;
  if (session._paintPending || session._paintTimer || session._paintRaf) return;

  // 区分「已挂载在当前活动布局中（即使暂为 0×0）」与「具备非零几何尺寸」：
  // 生产 visibleSessions() 会过滤 0×0 窗格，若直接依赖它判定挂载，暂为 0×0 时会漏装 ResizeObserver。
  const mountedInLayout = () => isSessionMountedInLayout(session);
  const readyToPaint = () => mountedInLayout() && hasNonZeroGeometry(pane);

  const watchGeometry = () => {
    if (!mountedInLayout() || session._paintPending || session._paintTimer || session._paintRaf) return;
    session._paintPending = true;
    let observed = false;
    if (typeof ResizeObserver === 'function') {
      try {
        const ro = new ResizeObserver((entries) => {
          const hit = Array.isArray(entries) && entries.some((e) => {
            const cr = e?.contentRect;
            return cr && cr.width > 0 && cr.height > 0;
          });
          if (!state.sessions.has(session.sessionId)) {
            clearFirstPaint(session, { cancelNeed: true });
            return;
          }
          if (!mountedInLayout()) {
            clearFirstPaint(session);
            return;
          }
          if (hit || hasNonZeroGeometry(pane)) {
            scheduleSingleFrame();
          }
        });
        ro.observe(pane);
        session._paintObserver = ro;
        observed = true;
      } catch { /* ignore */ }
    }
    // ResizeObserver 可用时保持零轮询被动监听（直至尺寸恢复、切后台或会话关闭），
    // 不在 300ms 提前断开导致延迟恢复尺寸的已挂载窗格丢首帧；仅在无 RO 环境下启用单次兜底超时。
    if (!observed) {
      session._paintTimer = setTimeout(() => {
        session._paintTimer = null;
        if (readyToPaint()) {
          scheduleSingleFrame();
        } else {
          clearFirstPaint(session);
        }
      }, FIRST_PAINT_FALLBACK_MS);
      if (session._paintTimer?.unref) session._paintTimer.unref();
    }
  };

  const runRecalc = () => {
    if (!state.sessions.has(session.sessionId)) {
      clearFirstPaint(session, { cancelNeed: true });
      return;
    }
    if (!mountedInLayout()) {
      // 布局切换/切后台导致当前不可见：保留 _needsFirstPaint，待下次可见或挂载时接续。
      clearFirstPaint(session);
      return;
    }
    if (!hasNonZeroGeometry(pane)) {
      // rAF 落地时容器恰好暂为 0×0：保留 _needsFirstPaint 并转入 ResizeObserver 等待恢复。
      clearFirstPaint(session);
      watchGeometry();
      return;
    }
    clearFirstPaint(session, { cancelNeed: true });
    try {
      const prevCols = term.cols;
      const prevRows = term.rows;
      fit.fit();
      const c = term.cols;
      const r = term.rows;
      const resizedByFit = c !== prevCols || r !== prevRows;
      if (!session._webgl && !resizedByFit && c > 0 && r > 1) {
        term.resize(c, r - 1);
        term.resize(c, r);
      }
      term.refresh(0, Math.max(0, r - 1));
    } catch { /* ignore */ }
    hub.scheduleResizeSync();
  };

  const scheduleSingleFrame = () => {
    if (session._paintRaf) return;
    if (session._paintTimer) {
      clearTimeout(session._paintTimer);
      session._paintTimer = null;
    }
    if (session._paintObserver) {
      try { session._paintObserver.disconnect(); } catch { /* ignore */ }
      session._paintObserver = null;
    }
    session._paintPending = true;
    const useRaf = typeof requestAnimationFrame === 'function';
    session._paintRafKind = useRaf ? 'raf' : 'timeout';
    const schedule = useRaf ? requestAnimationFrame : (fn) => setTimeout(fn, 16);
    session._paintRaf = schedule(() => {
      session._paintRaf = 0;
      session._paintRafKind = null;
      runRecalc();
    });
  };

  if (!mountedInLayout()) {
    // 后台未挂载/不可见：保留 _needsFirstPaint，不挂无效观察者，切回可见时由 activateSession / renderLayout 接续。
    return;
  }
  if (hasNonZeroGeometry(pane)) {
    scheduleSingleFrame();
    return;
  }
  watchGeometry();
}

export function activateSession(sessionId, { focus = true } = {}) {
  const s = state.sessions.get(sessionId);
  const tab = s && state.tabs.get(s.tabId);
  if (!s || !tab) return;
  if (s.headless) return hub.activateHeadlessSession(s, { focus });
  const changed = state.activeTabId !== tab.id;
  const selectionChanged = changed || state.activeId !== sessionId;
  hub.setActiveTabId(tab.id);
  if (tab.zoomPaneId && tab.zoomPaneId !== s.paneId) {
    tab.zoomPaneId = null;
    hub.renderLayout();
  } else if (changed && state.workspace?.mode !== 'tiled') hub.renderLayout();
  if (selectionChanged) focusState.revision++;
  state.activeId = sessionId;
  tab.activePaneId = null;
  tab.sessionId = sessionId;
  if (typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('nb:active-session'));
  }
  hub.syncFocusedPane(tab.id, s.paneId);
  if (s._needsFirstPaint && s.pane?.isConnected) firstPaint(s);
  if (hub.visibleSessions().includes(s)) {
    // 后台降频积压的输出在切回前台时立即冲刷，保证切标签瞬间看到最新画面。
    flushSshData(s);
    try { s.fit.fit(); } catch { /* ignore */ }
    // focusin re-enters with focus:false. Neither that event nor deferred fits
    // may recursively focus or replace the workspace tree.
    if (focus && !hasOpenModal()) { try { s.term.focus(); } catch { /* ignore */ } }
  }
  hub.syncTabChrome();
  hub.updateStatusbar(s);
  // 活动会话一换,横幅的归属也跟着换:新活动窗格要收起(状态栏接管),
  // 上一个活动窗格若仍断开则要重新挂出来。只刷自己会有一次静默的错位。
  hub.syncAllPaneStatusBanners();
  if (selectionChanged) hub.loadSessionLogState(s);
  renderMonitorBar();
  hub.syncWebglForVisibility();
  // 灰字只属于活动窗格:切走的一律收起,切到的新窗格按已有输入重画。
  for (const other of state.sessions.values()) if (other !== s) hub.hideGhost(other);
  hub.refreshGhost(s);
}

/// 按会话 id 激活它所在的标签与窗格。监控面板的「切到终端」和「重连指定会话」
/// 都按 sessionId 找目标(面板焦点与 state.activeId 解耦,不能依赖活动会话)。
export function activateSessionById(sessionId, { focus = true } = {}) {
  if (!sessionId || !state.sessions.has(sessionId)) return false;
  activateSession(sessionId, { focus });
  return true;
}

/// 关闭会话。有传输任务借用该连接时,先经确认底座;closeTab 已做过
/// 汇总确认,传 checkTransfers:false 直接进入关闭流程。
export function closeSession(sessionId, opts = {}) {
  if (!state.sessions.has(sessionId)) return;
  if (opts.checkTransfers !== false) {
    confirmTransferInterrupt([sessionId]).then((ok) => { if (ok) closeSessionNow(sessionId); });
    return;
  }
  closeSessionNow(sessionId);
}

function closeSessionNow(sessionId) {
  const s = state.sessions.get(sessionId);
  if (!s) return;
  // 会话即将销毁:丢弃还没冲刷的积压数据,别写进随后 dispose 的 term;
  // 同时解开选中悬浮解释的 pane scroll 监听 / xterm Disposable / 待执行 rAF。
  flushSshData(s, { discard: true });
  hub.releaseSelectionExplain(s);
  const tab = s.tabId ? state.tabs.get(s.tabId) : null;
  const paneId = s.paneId;
  const pane = tab && paneId ? tab.panes.get(paneId) : null;
  // 关闭的是标签内最后一个终端窗格,且还有文件分屏在借用这条连接:只释放前端
  // xterm/WebGL,保留底层 SSH 会话作为文件传输通道(headless),避免文件分屏跟着
  // 断链。标签关闭或最后一个文件分屏关闭时会走下面的正常路径真正断开。
  const hasFilePane = !!tab && [...tab.panes.values()].some((p) => p.kind === 'file');
  const remainingTermPanes = tab
    ? [...tab.panes.values()].filter((p) => p.id !== paneId && p.kind !== 'file' && !hub.isDesktopKind(p.kind))
    : [];
  const keepAsTransport = !!tab && !tab.closing && !!pane && !s.headless
    && s.status === 'connected' && hasFilePane && remainingTermPanes.length === 0;
  if (keepAsTransport) {
    hub.resetSessionWriteQueue?.(s);
    void hub.stopSessionLog(sessionId);
    clearFirstPaint(s, { cancelNeed: true });
    hub.resetCommandCapture(s);
    // 先卸 WebGL 并显式 loseContext:term.dispose() 只会摘 canvas,
    // GL 上下文会滞留在 GPU 进程里不归还(见 attachWebgl 注释)。
    hub.detachWebgl(s);
    try { s.term?.dispose(); } catch { /* ignore */ }
    s.headless = true;
    s.paneId = null;
    s.pane = null;
    pane.sessionId = null;
    pane.el.innerHTML = '';
    pane.el.dataset.session = '';
    hub.removePaneFromTab(tab, paneId);
    tab.panes.delete(paneId);
    pane.el.remove?.();
    if (tab.zoomPaneId === paneId) tab.zoomPaneId = null;
    if (state.broadcast?.has?.(sessionId)) {
      state.broadcast.delete(sessionId);
      if (!state.broadcast.size) hub.setBroadcast(null); else hub.refreshBroadcast();
    }
    tab.sessionId = sessionId;
    const filePane = (tab.activePaneId && tab.panes.get(tab.activePaneId)?.kind === 'file' ? tab.panes.get(tab.activePaneId) : null)
      || [...tab.panes.values()].find((p) => p.kind === 'file');
    if (filePane) tab.activePaneId = filePane.id;
    syncFilePaneTerminalEntries(tab);
    hub.syncTabChrome();
    if (tab.id === state.activeTabId || state.workspace?.mode === 'tiled') hub.renderLayout();
    if (tab.id === state.activeTabId) {
      state.activeId = sessionId;
      hub.syncFocusedPane(tab.id, filePane?.id || tab.activePaneId);
      hub.updateStatusbar(s);
      hub.syncAllPaneStatusBanners();
      renderMonitorBar();
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
        window.dispatchEvent(new CustomEvent('nb:active-session'));
      }
      // 终端窗格已从 DOM 移除:焦点落到文件分屏,断链时无需再点一下就能按 Enter 重连。
      if (filePane?.el?.isConnected && !hasOpenModal()) {
        try { filePane.el.focus?.({ preventScroll: true }); } catch { /* ignore */ }
      }
    }
    hub.refreshBroadcast();
    renderMonitorDrawer();
    updateWelcome();
    return;
  }
  hub.disconnectSession(sessionId);
  void hub.stopSessionLog(sessionId);
  clearFirstPaint(s, { cancelNeed: true });
  hub.resetCommandCapture(s);
  if (!s.headless) {
    // 先卸 WebGL 并显式 loseContext:term.dispose() 只会摘 canvas,
    // GL 上下文会滞留在 GPU 进程里不归还(见 attachWebgl 注释)。
    hub.detachWebgl(s);
    try { s.term?.dispose(); } catch { /* ignore */ }
  }
  // 只在"所属标签"里摘除窗格(可能同时有多个标签各自的分屏)
  if (tab && pane) {
    pane.sessionId = null;
    pane.el.innerHTML = '';
    pane.el.dataset.session = '';
    // 用该标签的布局树做摘除(闭包内操作 tab.layout,避免误动当前标签)
    hub.removePaneFromTab(tab, paneId);
    tab.panes.delete(paneId);
    pane.el.remove?.();
  }
  state.broadcast && state.broadcast.delete(sessionId);
  if (!state.broadcast || !state.broadcast.size) hub.setBroadcast(null);
  if (tab && tab.zoomPaneId === paneId) tab.zoomPaneId = null;
  state.metrics.delete(sessionId);
  dropSessionMetrics(sessionId);
  state.sessions.delete(sessionId);
  // 少了一台主机:总览/L2 与页签告警点都要立刻重算(面板关着也无妨,改动很轻)
  renderMonitorDrawer();
  if (tab?.closing) return;
  if (tab) syncFilePaneTerminalEntries(tab);
  if (tab && tab.layout) hub.reflowIfSplitting(undefined, tab);
  if (tab && tab.sessionId === sessionId) {
    // 该标签的主会话被关闭:改为挂载标签内其余会话,无则保留空标签
    const rest = [...state.sessions.values()].find((x) => x.tabId === tab.id);
    tab.sessionId = rest ? rest.sessionId : null;
  }
  const wasActive = state.activeId === sessionId;
  if (wasActive) state.activeId = null;
  if (tab && !tab.panes.size) { hub.closeTab(tab.id); return; }
  hub.syncTabChrome();
  if (tab?.id === state.activeTabId || state.workspace?.mode === 'tiled') hub.renderLayout();
  if (wasActive && tab) {
    if (tab.sessionId) activateSession(tab.sessionId, { focus: false });
    else hub.activatePane(tab.id, hub.firstLeafPaneId(tab.layout), false);
  }
  hub.refreshBroadcast();
  updateWelcome();
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('nb:session-status', { detail: { sessionId, status: 'closed' } }));
    if (wasActive && !state.activeId) {
      window.dispatchEvent(new CustomEvent('nb:active-session'));
    }
  }
}

export function fitActive() {
  const s = state.sessions.get(state.activeId);
  if (!s || !hub.visibleSessions().includes(s)) return;
  try {
    s.fit.fit();
    if (s.status === 'connected') {
      const cols = s.term.cols;
      const rows = s.term.rows;
      const prev = lastResize.get(s);
      if (prev && prev.cols === cols && prev.rows === rows) return;
      lastResize.set(s, { cols, rows });
      api('ssh:resize', { sessionId: s.sessionId, cols, rows }).catch(() => {
        if (lastResize.get(s)?.cols === cols && lastResize.get(s)?.rows === rows) {
          lastResize.delete(s);
        }
      });
    }
  } catch { /* ignore */ }
}

let welcomeRenderer = null;

export function setWelcomeRenderer(fn) {
  welcomeRenderer = typeof fn === 'function' ? fn : null;
}

export function updateWelcome() {
  const welcome = $('#welcome');
  if (!welcome) return;
  const hide = state.workspace?.mode === 'tiled' ? state.tabs.size > 0 : !!state.layout;
  const wasHidden = typeof welcome.classList?.contains === 'function' ? welcome.classList.contains('hidden') : false;
  welcome.classList.toggle('hidden', hide);
  if (!hide && wasHidden) {
    welcomeRenderer?.();
  }
}

export function syncFirstPaintForLayout() {
  for (const s of state.sessions.values()) {
    if (isSessionMountedInLayout(s)) {
      if (s._needsFirstPaint) firstPaint(s);
    } else if (s._paintPending || s._paintObserver || s._paintTimer || s._paintRaf) {
      clearFirstPaint(s);
    }
  }
}

// 子模块调用表:注册本文件供其它子模块(与测试替身)调用的函数。
Object.assign(hub, {
  activateSession,
  activateSessionById,
  closeSession,
  closeSessionNow,
  createSession,
  firstPaint,
  fitActive,
  syncFirstPaintForLayout,
  updateWelcome,
});

// 输出流相关的写入/采集函数实现搬到 ./stream.js,这里按原路径再导出。
export { enqueueSshData, flushSshData, appendCollectedOutput, initOutputBuffer } from './stream.js';
