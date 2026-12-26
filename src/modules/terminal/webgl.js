// 终端域子模块:webgl
import { state } from '../core.js';
import { WebglAddon } from '@xterm/addon-webgl';
import { hub } from './hub.js';

/// xterm 5.5 的 DOM 渲染器缺陷(上游 6.0 已修):选区整体滚出视口后,选区模型的行号
/// 被清零,它却照常按第 0 行绘制选区浮层 —— 首行留下一条从选区起始列到结束列的
/// 不透明色带,层级高于未选中的文字,把该行内容盖住。补上上游的守卫:选区与视口无
/// 交集时清空浮层。补在原型上:WebGL 上下文丢失回退时 xterm 会新建 DOM 渲染器实例。
const guardedSelectionRenderers = new WeakSet();

function guardOffscreenSelection(term) {
  try {
    const renderer = term._core?._renderService?._renderer?.value;
    if (!renderer?._selectionRenderModel || !renderer._selectionContainer) return;
    const proto = Object.getPrototypeOf(renderer);
    if (guardedSelectionRenderers.has(proto) || typeof proto.handleSelectionChanged !== 'function') return;
    const draw = proto.handleSelectionChanged;
    proto.handleSelectionChanged = function (start, end, columnSelectMode) {
      draw.call(this, start, end, columnSelectMode);
      if (!this._selectionRenderModel.hasSelection) this._selectionContainer.replaceChildren();
    };
    guardedSelectionRenderers.add(proto);
  } catch { /* 内部结构变化:保持 xterm 原行为 */ }
}

/// —— WebGL 渲染器按需挂载:只有可见会话持有 GL 上下文 ——
/// 每个 GL 上下文在 webview 的 GPU 进程里占约 10MB 物理内存,且后台标签
/// 长期驻留会随标签数线性累积。改为:会话可见(激活标签/平铺瓦片内)时挂
/// WebglAddon,不可见时 dispose 并显式 loseContext 归还显存,回退 DOM 渲染器。
/// dispose 只摘 canvas 不销毁 GL 上下文(addon 源码无 loseContext 调用),
/// 实测 GPU 进程内存不归还;必须补 loseContext 才真正释放。
function attachWebgl(session) {
  if (!session?.term || session._webgl || (globalThis.__NB_BUILD_E2E_PROBES__ !== false && window.__NB_E2E__)) return;
  // e2e 测试桥环境下禁用 WebGL:遮挡窗口的 WebGL 合成器暂停刷新,
  // canvas 尺寸不随 fit 更新,布局审计会得到成片的假"裁切"。
  // DOM 渲染器走主线程布局,无此问题;正常使用仍默认 WebGL。
  try {
    const webgl = new WebglAddon();
    webgl.onContextLoss(() => detachWebgl(session));
    session.term.loadAddon(webgl);
    session._webgl = webgl;
  } catch { /* WebGL 不可用:保持 DOM 渲染器 */ }
}

/// 区分「用户输入」与「终端自动应答」。xterm 的 triggerDataEvent(data, wasUserInput)
/// 带来源标志(按键/粘贴=true,能力查询的应答=false),但该标志不透传给 onData,
/// 监听者拿到的只是字符串。这里在外层包一层记录当前来源,onData 里回调读取。
///
/// 只影响命令历史采集,不影响数据发送:自动应答本来就该发往远端。
/// 内部结构变化时返回恒真的判定,退化为"不过滤"(不影响任何输入通路)。
function trackUserInputOrigin(term) {
  let autoDepth = 0;
  try {
    const svc = term._core?.coreService;
    if (typeof svc?.triggerDataEvent !== 'function') return { isUserInput: () => true };
    const orig = svc.triggerDataEvent.bind(svc);
    svc.triggerDataEvent = (data, wasUserInput) => {
      if (wasUserInput) return orig(data, wasUserInput);
      autoDepth += 1;
      try { return orig(data, wasUserInput); } finally { autoDepth -= 1; }
    };
    return { isUserInput: () => autoDepth === 0 };
  } catch {
    return { isUserInput: () => true };
  }
}

function detachWebgl(session) {
  const webgl = session?._webgl;
  if (!webgl) return;
  session._webgl = null;
  try { webgl.dispose(); } catch { /* ignore */ }
  try {
    const gl = webgl._gl || webgl._renderer?._gl;
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
  } catch { /* ignore */ }
}

/// 按当前可见性对齐全量会话的渲染器:可见挂 WebGL,不可见回 DOM。
/// renderLayout 与 activateSession 后调用,覆盖切标签/分屏/缩放/平铺切换。
function syncWebglForVisibility() {
  if (globalThis.__NB_BUILD_E2E_PROBES__ !== false && window.__NB_E2E__) return;
  const visible = hub.visibleSessions();
  for (const s of state.sessions.values()) {
    if (visible.includes(s)) attachWebgl(s);
    else detachWebgl(s);
  }
}

// 子模块调用表:注册本文件供其它子模块(与测试替身)调用的函数。
Object.assign(hub, {
  attachWebgl,
  detachWebgl,
  guardOffscreenSelection,
  syncWebglForVisibility,
  trackUserInputOrigin,
});
