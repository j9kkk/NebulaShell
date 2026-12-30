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
/// 同时存活的 WebGL 上下文硬上限：单上下文在 GPU 进程约占 10MB，
/// 限制 <= 6 既守住 ~60MB 显存预算，又避免多宫格平铺触发浏览器静默驱逐上下文导致黑屏。
export const MAX_ACTIVE_WEBGL = 6;

let webglUseSeq = 0;
const activeWebglSessions = new Set();
const liveGls = new Set();

export function activeWebglCount() {
  let noGlSessions = 0;
  for (const s of activeWebglSessions) {
    if (!s?._webglGls || s._webglGls.size === 0) noGlSessions += 1;
  }
  return liveGls.size + noGlSessions;
}

function releaseGlContext(gl) {
  if (!gl) return true;
  try {
    if (typeof gl.isContextLost === 'function' && gl.isContextLost()) {
      liveGls.delete(gl);
      return true;
    }
    const ext = gl.getExtension?.('WEBGL_lose_context');
    if (ext && typeof ext.loseContext === 'function') {
      ext.loseContext();
      liveGls.delete(gl);
      return true;
    }
  } catch { /* ignore */ }
  liveGls.add(gl);
  return false;
}

function removeCanvasNode(canvas) {
  if (!canvas) return;
  try {
    if (canvas.parentElement) canvas.parentElement.removeChild(canvas);
    else canvas.remove?.();
  } catch { /* ignore */ }
}

function cleanupCapturedWebgl(captured, webgl, { extraCanvases = null } = {}) {
  const gls = new Set();
  const canvases = new Set();
  for (const item of captured || []) {
    if (item?.canvas) canvases.add(item.canvas);
    if (item?.gl) gls.add(item.gl);
  }
  for (const c of extraCanvases || []) {
    if (c) canvases.add(c);
  }
  const addonGl = webgl?._gl || webgl?._renderer?._gl;
  if (addonGl) gls.add(addonGl);
  const addonCanvas = webgl?._renderer?._canvas;
  if (addonCanvas) canvases.add(addonCanvas);
  for (const canvas of canvases) removeCanvasNode(canvas);
  let allReleased = true;
  for (const gl of gls) {
    if (!releaseGlContext(gl)) allReleased = false;
  }
  return allReleased;
}

function interceptMethod(obj, prop, makeWrapper, restores) {
  if (!obj || typeof obj[prop] !== 'function') return;
  const hadOwn = Object.prototype.hasOwnProperty.call(obj, prop);
  const orig = obj[prop];
  restores.push(() => {
    if (hadOwn) obj[prop] = orig;
    else delete obj[prop];
  });
  obj[prop] = makeWrapper(orig);
}

function attachWebgl(session) {
  if (!session?.term || session._webgl || session._webglFailed
    || (globalThis.__NB_BUILD_E2E_PROBES__ !== false && window.__NB_E2E__)) {
    return false;
  }
  // 分配前先校验名额：防止初始化半途抛错、重入或 Safari <16 探测上下文突破 MAX_ACTIVE_WEBGL 硬上限。
  if (activeWebglCount() >= MAX_ACTIVE_WEBGL) return false;
  // e2e 测试桥环境下禁用 WebGL:遮挡窗口的 WebGL 合成器暂停刷新,
  // canvas 尺寸不随 fit 更新,布局审计会得到成片的假"裁切"。
  // DOM 渲染器走主线程布局,无此问题;正常使用仍默认 WebGL。
  const ctorCaptured = [];
  const activateCaptured = [];
  let activeCaptured = ctorCaptured;
  const createdCanvases = new Set();
  const createdCanvasListeners = [];
  const createdDisposables = [];
  const createdObservers = [];
  const createdTimeouts = [];
  const createdIntervals = [];
  const createdRafs = [];
  const restores = [];
  let webgl = null;
  let attached = false;
  const core = session.term._core;
  const screenEl = core?.screenElement || null;
  const initialScreenChildren = screenEl && screenEl.children
    ? new Set(Array.from(screenEl.children))
    : null;

  try {
    const docs = [];
    if (typeof document !== 'undefined' && typeof document?.createElement === 'function') {
      docs.push(document);
    }
    const mainDoc = core?._coreBrowserService?.mainDocument;
    if (mainDoc && typeof mainDoc.createElement === 'function' && !docs.includes(mainDoc)) {
      docs.push(mainDoc);
    }
    for (const doc of docs) {
      interceptMethod(doc, 'createElement', (origCreate) => function (tag, ...args) {
        const el = origCreate.call(this, tag, ...args);
        if (String(tag).toLowerCase() === 'canvas' && el) {
          createdCanvases.add(el);
          if (typeof el.addEventListener === 'function') {
            interceptMethod(el, 'addEventListener', (origAdd) => function (type, listener, opts) {
              createdCanvasListeners.push({ el, type, listener, opts });
              return origAdd.call(this, type, listener, opts);
            }, restores);
          }
          if (typeof el.getContext === 'function') {
            interceptMethod(el, 'getContext', (origGetCtx) => function (type, ...ctxArgs) {
              const isWebgl = typeof type === 'string' && type.toLowerCase().startsWith('webgl');
              // 每次实际申请 GL 上下文前守住硬上限：杜绝单次挂载内多次分配（如 Safari <16 探测+渲染）越界。
              if (isWebgl && activeWebglCount() >= MAX_ACTIVE_WEBGL) {
                return null;
              }
              const ctx = origGetCtx.call(this, type, ...ctxArgs);
              if (isWebgl && ctx) {
                liveGls.add(ctx);
                activeCaptured.push({ canvas: el, gl: ctx });
              }
              return ctx;
            }, restores);
          }
        }
        return el;
      }, restores);
    }

    // 捕获构造期探测上下文（如 Safari <16），在 loadAddon 真正建渲染器前立刻释放。
    webgl = new WebglAddon();
    if (ctorCaptured.length > 0) {
      cleanupCapturedWebgl(ctorCaptured, null);
      if (activeWebglCount() >= MAX_ACTIVE_WEBGL) {
        throw new Error('WebGL context budget exhausted');
      }
    }

    // 捕获 loadAddon 期间注册的全部事件监听与 ResizeObserver，初始化半途失败时完整回滚。
    activeCaptured = activateCaptured;
    const eventTargets = [
      [core?.optionsService, 'onOptionChange'],
      [core?._themeService, 'onChangeColors'],
      [core?._coreBrowserService, 'onWindowChange'],
      [core?.linkifier, 'onShowLinkUnderline'],
      [core?.linkifier, 'onHideLinkUnderline'],
    ];
    for (const [target, prop] of eventTargets) {
      interceptMethod(target, prop, (origEvent) => function (...args) {
        const disp = origEvent.apply(this, args);
        if (disp && typeof disp.dispose === 'function') createdDisposables.push(disp);
        return disp;
      }, restores);
    }
    const roHosts = [];
    const browserWin = core?._coreBrowserService?.window;
    if (browserWin && typeof browserWin.ResizeObserver === 'function') roHosts.push(browserWin);
    if (typeof globalThis.ResizeObserver === 'function' && !roHosts.includes(globalThis)) roHosts.push(globalThis);
    for (const host of roHosts) {
      interceptMethod(host, 'ResizeObserver', (OrigRO) => class TrackedResizeObserver extends OrigRO {
        constructor(...args) {
          super(...args);
          createdObservers.push(this);
        }
      }, restores);
    }
    // 捕获构造期启动的光标闪烁定时器/rAF（cursorBlink=true 且窗格有焦点时 CursorBlinkStateManager
    // 会在 _initializeWebGLState() 之前调用 setTimeout/setInterval/requestAnimationFrame），失败时完整回收。
    const timerHosts = [];
    if (browserWin) timerHosts.push(browserWin);
    if (typeof window !== 'undefined' && window && !timerHosts.includes(window)) timerHosts.push(window);
    if (!timerHosts.includes(globalThis)) timerHosts.push(globalThis);
    for (const host of timerHosts) {
      interceptMethod(host, 'setTimeout', (origSetTimeout) => function (...args) {
        const id = origSetTimeout.apply(this, args);
        createdTimeouts.push({ host, id });
        return id;
      }, restores);
      interceptMethod(host, 'setInterval', (origSetInterval) => function (...args) {
        const id = origSetInterval.apply(this, args);
        createdIntervals.push({ host, id });
        return id;
      }, restores);
      interceptMethod(host, 'requestAnimationFrame', (origRaf) => function (...args) {
        const id = origRaf.apply(this, args);
        createdRafs.push({ host, id });
        return id;
      }, restores);
    }

    webgl.onContextLoss(() => detachWebgl(session));
    session.term.loadAddon(webgl);

    const sessionGls = new Set();
    for (const item of activateCaptured) {
      if (item?.gl) sessionGls.add(item.gl);
    }
    const addonGl = webgl?._gl || webgl?._renderer?._gl;
    if (addonGl) {
      liveGls.add(addonGl);
      sessionGls.add(addonGl);
    }
    session._webgl = webgl;
    session._webglCaptured = activateCaptured;
    session._webglGls = sessionGls;
    activeWebglSessions.add(session);
    attached = true;
    return true;
  } catch {
    session._webgl = null;
    session._webglCaptured = null;
    session._webglGls = null;
    session._webglFailed = true;
    for (let i = createdDisposables.length - 1; i >= 0; i -= 1) {
      try { createdDisposables[i].dispose(); } catch { /* ignore */ }
    }
    for (let i = createdObservers.length - 1; i >= 0; i -= 1) {
      try { createdObservers[i].disconnect?.(); } catch { /* ignore */ }
    }
    for (let i = createdTimeouts.length - 1; i >= 0; i -= 1) {
      const { host, id } = createdTimeouts[i];
      try { (host.clearTimeout || clearTimeout)(id); } catch { /* ignore */ }
    }
    for (let i = createdIntervals.length - 1; i >= 0; i -= 1) {
      const { host, id } = createdIntervals[i];
      try { (host.clearInterval || clearInterval)(id); } catch { /* ignore */ }
    }
    for (let i = createdRafs.length - 1; i >= 0; i -= 1) {
      const { host, id } = createdRafs[i];
      try { (host.cancelAnimationFrame || cancelAnimationFrame)(id); } catch { /* ignore */ }
    }
    for (let i = createdCanvasListeners.length - 1; i >= 0; i -= 1) {
      const { el, type, listener, opts } = createdCanvasListeners[i];
      try { el.removeEventListener?.(type, listener, opts); } catch { /* ignore */ }
    }
    try { webgl?.dispose?.(); } catch { /* ignore */ }
    cleanupCapturedWebgl([...ctorCaptured, ...activateCaptured], webgl, { extraCanvases: createdCanvases });
    if (initialScreenChildren && screenEl?.children) {
      for (const child of Array.from(screenEl.children)) {
        if (!initialScreenChildren.has(child)) removeCanvasNode(child);
      }
    }
    return false;
  } finally {
    for (let i = restores.length - 1; i >= 0; i -= 1) {
      try { restores[i](); } catch { /* ignore */ }
    }
    if (!attached) activeWebglSessions.delete(session);
  }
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

function unreleasedGlCount() {
  const owned = new Set();
  for (const s of activeWebglSessions) {
    if (s?._webglGls) {
      for (const gl of s._webglGls) owned.add(gl);
    }
  }
  let leaked = 0;
  for (const gl of liveGls) {
    if (!owned.has(gl)) leaked += 1;
  }
  return leaked;
}

function detachWebgl(session) {
  const webgl = session?._webgl;
  const captured = session?._webglCaptured;
  const sessionGls = session?._webglGls;
  if (!webgl && !captured && !sessionGls) {
    activeWebglSessions.delete(session);
    return;
  }
  session._webgl = null;
  session._webglCaptured = null;
  session._webglGls = null;
  activeWebglSessions.delete(session);
  try { webgl?.dispose?.(); } catch { /* ignore */ }
  cleanupCapturedWebgl(captured, webgl);
  if (sessionGls) {
    for (const gl of sessionGls) releaseGlContext(gl);
  }
}

/// 按当前可见性对齐全量会话的渲染器:可见会话按「当前聚焦 > 最近使用 LRU」排序，
/// 严格限制同时挂载的 WebGL 上下文数 <= MAX_ACTIVE_WEBGL，超限可见窗格保留 DOM 渲染器。
/// 先统一卸载超限/不可见会话，再挂载目标会话，避免切换瞬间短暂越过上下文上限。
/// renderLayout 与 activateSession 后调用,覆盖切标签/分屏/缩放/平铺切换。
function syncWebglForVisibility() {
  if (globalThis.__NB_BUILD_E2E_PROBES__ !== false && window.__NB_E2E__) return;
  const visibleRaw = hub.visibleSessions();
  const visible = [];
  const visibleSet = new Set();
  for (const s of Array.isArray(visibleRaw) ? visibleRaw : []) {
    if (!s || !s.term || s.headless || s._webglFailed || visibleSet.has(s)) continue;
    visibleSet.add(s);
    visible.push(s);
  }
  const active = state.activeId ? state.sessions.get(state.activeId) : null;
  if (active && visibleSet.has(active)) {
    active._webglLastUsed = ++webglUseSeq;
  }
  const order = new Map(visible.map((s, idx) => [s, idx]));
  const ranked = [...visible].sort((a, b) => {
    if (a === active) return -1;
    if (b === active) return 1;
    const ua = a._webglLastUsed || 0;
    const ub = b._webglLastUsed || 0;
    if (ua !== ub) return ub - ua;
    const ha = a._webgl ? 1 : 0;
    const hb = b._webgl ? 1 : 0;
    if (ha !== hb) return hb - ha;
    return (order.get(a) ?? 0) - (order.get(b) ?? 0);
  });
  const availableSlots = Math.max(0, MAX_ACTIVE_WEBGL - unreleasedGlCount());
  const wantedList = ranked.slice(0, availableSlots);
  const wanted = new Set(wantedList);

  for (const s of new Set([...state.sessions.values(), ...activeWebglSessions])) {
    if (!wanted.has(s)) detachWebgl(s);
  }
  for (let i = wantedList.length - 1; i >= 0; i -= 1) {
    const s = wantedList[i];
    if (!s._webgl) attachWebgl(s);
    if (s._webgl && !s._webglLastUsed && s !== active) {
      s._webglLastUsed = ++webglUseSeq;
    }
  }
  if (active && wanted.has(active) && active._webgl) {
    active._webglLastUsed = ++webglUseSeq;
  }
}

// 子模块调用表:注册本文件供其它子模块(与测试替身)调用的函数。
Object.assign(hub, {
  MAX_ACTIVE_WEBGL,
  activeWebglCount,
  attachWebgl,
  detachWebgl,
  guardOffscreenSelection,
  syncWebglForVisibility,
  trackUserInputOrigin,
});
