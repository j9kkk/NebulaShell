// 入口:终端右键菜单、通用右键菜单与文件拖拽上传绑定。
import { $, bindCtxMenuDismiss, closeCtxMenu, hasOpenModal, PLATFORM, showCtxMenu, state } from '../core.js';
import { ctxSections } from '../../shared/menu-spec.js';
import { commandMenuItem } from '../commands.js';
import { openAiBubbleMenu } from '../ai.js';
import { referenceTerminalText } from '../ai-reference.js';
import { filePaneFromEl, paneSnapshot, uploadLocalPaths } from '../sftp.js';
import { openCastItemMenu } from '../cast-player.js';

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
    // ② 文件操作:本格会话的录制落盘(录制/回放共用 session.record 这一个入口)
    [item('session.record'), item('session.replay')],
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

export function bindContextMenu() {
  // 全局屏蔽原生菜单:oncontextmenu 返回 false 即阻止默认行为。
  // 文件列表行有自己的菜单(见 sftp.js openFileCtxMenu),那里 stopPropagation
  // 后不会再走到这支;这里只负责终端区与"点空白处收起"。
  window.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (e.target?.closest?.('#ctx-menu, #ctx-sub')) return false;
    // AI 气泡右键:复制 / 引用 / 重新生成 / 编辑重发(复用 #ctx-menu)
    const bubble = e.target.closest?.('.ai-msg');
    if (bubble && $('#ai-messages')?.contains(bubble)) {
      openAiBubbleMenu(bubble, e.clientX, e.clientY);
      return false;
    }
    // 回放器录像列表项右键:重命名 / 在文件夹中显示 / 删除(同一支 #ctx-menu)
    const castItem = e.target.closest?.('#cast-list .cast-item');
    if (castItem) {
      openCastItemMenu(e, castItem);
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
