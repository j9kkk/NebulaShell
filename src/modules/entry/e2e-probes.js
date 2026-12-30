// 入口:端到端测试钩子(仅 window.__NB_E2E__ / testMode 注入),拆分自 entry.js。
import { $, askConfirm, askPrompt, PLATFORM, state } from '../core.js';
import { focusedPaneId } from '../terminal.js';
import { savedAiModelId } from '../ai.js';
import { referenceMetricsForHost, referenceTerminalText } from '../ai-reference.js';
import { dismissSettings, openSettings, settingsOpen, settingsSection } from '../settings.js';
import { ed as remoteEditorState, isEditorOpen, openRemoteEditor, saveRemoteEditor } from '../remote-editor.js';
import { rightPanelOpen, rightPanelTab } from '../right-panel.js';
import { createUiProbes } from './e2e-ui-probes.js';

export function isE2EEnabled() {
  if (typeof window === 'undefined') return false;
  return Boolean(window.__NB_E2E__ || window.nebula?.testMode);
}

export function installE2EProbes() {
  if (!isE2EEnabled()) return false;
  if (window.__nbTest) return true;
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
        // 会话录制状态(断线续录的 e2e 断言用):logFile 是完整路径,只读字段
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
      aiBubbles: () => [...((document.querySelector('#ai-messages .ai-thread-view.active') || document.querySelector('#ai-messages') || document).querySelectorAll('.ai-msg'))].map((b) => {
        const pixelLoader = b.querySelector('.nb-pixel-loader');
        const spinner = b.querySelector('.ai-spinner');
        const loader = pixelLoader || spinner;
        const body = b.querySelector('.ai-body');
        return {
          role: b.className.replace(/ai-msg\s*/, '').trim(),
          text: b.textContent,
          bodyText: body ? body.textContent : '',
          pending: b.classList.contains('pending'),
          streaming: b.classList.contains('streaming'),
          hasLoader: !!loader,
          loaderKind: pixelLoader ? 'pixel' : (spinner ? 'spinner' : null),
          loaderVariant: pixelLoader ? (pixelLoader.dataset?.variant || pixelLoader.getAttribute?.('data-variant') || null) : null,
          hasSpinner: !!loader,
        };
      }),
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
        // hideExplainBubble 走 runExit 退场动画(160ms 兜底)后才移除 show;
        // scrollAway 后做有界等待:若正常退场则及时返回,若始终未隐藏则超时后 bubbleAfter 仍为 true 判失败。
        const waitBubbleHidden = async (timeoutMs = 600) => {
          const deadline = Date.now() + timeoutMs;
          while (bubbleShown() && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 25));
          }
        };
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
          await waitBubbleHidden();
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
      /// 向指定窗格的会话输入任意文本(会话录制 e2e 用:产生回显进入录像/日志)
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
    ...createUiProbes(),
  };
  return true;
}
