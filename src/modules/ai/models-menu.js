import { savedAi, savedModels } from './config.js';
import { updateAiContextIndicator } from './context-meter.js';
import { syncSelectedModelsFromSettings } from './settings-panel.js';
import { activeAiThread, threadBusy } from './threads.js';
import { $, api, state, toast } from '../core.js';
import { mergeSettingsPreservingSnippets } from '../../shared/settings-merge.js';
import { bindGlideHighlight } from '../core/glide.js';
import { closeAnchoredPopover, openAnchoredPopover } from '../popover.js';
import { reasoningLevelLabel } from '../../shared/ai-context-reasoning.js';


/* ---------------- 资源监控 ---------------- */

/// 对话页的模型选择:无边框触发钮(圆圈 + 模型名 + chevronDown)+ 自定义浮层菜单。
/// 只列"已勾选启用"的模型 —— 未勾选的模型不应能被选用;菜单尾部带"管理模型"入口。
/// 0 模型时触发钮保持可点:点击直达 AI 设置(首次使用不必去全局设置里找入口)。
export function renderModelSwitch() {
  const current = savedAi().model || '';
  const models = savedModels();
  const active = models.find((m) => m.id === current);
  const nameEl = $('#ai-model-name');
  const trigger = $('#ai-model-trigger');
  if (!active) {
    nameEl.textContent = '未启用模型，点击配置';
    trigger.title = '配置 AI 模型';
    trigger.classList.add('ai-model-unset');
  } else {
    nameEl.textContent = active.name || active.id;
    trigger.title = '切换模型';
    trigger.classList.remove('ai-model-unset');
  }
  // 0 模型不禁用:点击语义是"去配置"(见 openModelMenu);流式中/切换中仍禁用
  trigger.disabled = !!activeAiThread()?.req || modelSwitchPending;
  updateModelEffortBadge(active);
  updateAiContextIndicator();
  // 菜单若开着,同步刷新条目(切换完成/禁用态变化时)
  renderModelMenu();
  if ($('#ai-model-menu').classList.contains('hidden')) return;
  if (models.length === 0 || !!activeAiThread()?.req || modelSwitchPending) closeModelMenu();
}


/// 模型名右侧的思考强度档位。只在"模型名能完整显示"时出现:
/// 默认 360px 面板下模型名刚好占满一行,加上档位会把长名字截短 ——
/// 档位是附加信息,模型名才是主信息,所以宁可藏掉档位也不截模型名。
/// 判据是实测而非固定断点:面板可被用户拖宽/拖窄,断点猜不准。
/// active 省略时按当前选中的模型自行推导(档位滑块变动后直接调用即可)。
export function updateModelEffortBadge(active) {
  const badge = $('#ai-model-effort');
  const nameEl = $('#ai-model-name');
  if (!badge || !nameEl) return;
  if (active === undefined) {
    const current = savedAi().model || '';
    active = savedModels().find((m) => m.id === current) || null;
  }
  const levels = active?.reasoning?.levels || [];
  const th = activeAiThread();
  const effort = th?.reasoningEffort || active?.reasoning?.default || '';
  // 无档位 / 关闭 / 最低档(等同不思考)都不值得占位
  if (!active || !levels.length || !effort || levels.indexOf(effort) <= 0) {
    badge.classList.add('hidden');
    badge.textContent = '';
    badge.removeAttribute?.('title');
    return;
  }
  // 显示名走统一解析(自定义名 > 内置中文名 > key);徽标里只放名字,内部 key 不外露
  const label = reasoningLevelLabel(effort, active.reasoning?.labels);
  badge.textContent = label;
  badge.title = label;
  badge.classList.remove('hidden');
  // 加上档位后模型名是否被挤到截断:一次同步布局后就能判定。
  // 截断就整体收回 —— 不牺牲模型名。
  if (nameEl.scrollWidth > nameEl.clientWidth + 1) {
    badge.classList.add('hidden');
    badge.textContent = '';
    badge.removeAttribute?.('title');
  }
}


let modelMenuGlide = null;

function syncModelMenuGlide(list, { instant = false } = {}) {
  if (!list) return;
  modelMenuGlide = bindGlideHighlight(list, {
    itemSelector: '.ai-model-menu-item:not(:disabled)',
    excludeSelector: '[aria-disabled="true"], :disabled',
    trackFocus: true,
    trackHover: true,
    hideOnLeave: true,
    instantHover: true,
  });
  if ($('#ai-model-menu')?.classList?.contains?.('hidden')) modelMenuGlide.hide();
  else modelMenuGlide.sync({ instant });
}

function renderModelMenu() {
  const list = $('#ai-model-menu-list');
  if (!list) return;
  const current = savedAi().model || '';
  const models = savedModels();
  const items = models.map((m) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `ai-model-menu-item${m.id === current ? ' active' : ''}`;
    btn.setAttribute('role', 'menuitem');
    btn.dataset.model = m.id;
    const name = document.createElement('span');
    name.className = 'ai-model-menu-name';
    // 模型名是用户输入:只走 textContent,不拼 HTML;菜单定宽,长名字靠省略号
    name.textContent = m.name || m.id;
    name.title = m.name || m.id;
    btn.appendChild(name);
    const check = document.createElement('span');
    check.className = 'check';
    check.setAttribute('aria-hidden', 'true');
    check.textContent = '✓';
    btn.appendChild(check);
    return btn;
  });
  list.replaceChildren(...items);
  syncModelMenuGlide(list, { instant: true });
  renderModelReasoning();
}


/// 滑块行程(thumb 可移动的像素距离)缓存:只由容器 ResizeObserver 更新。
///
/// 每次 input 事件都去量 clientWidth,在填充过渡/布局抖动时会采到不同值,
/// thumb 位移与轨道填充于是对不上(观感就是"闪一下");菜单 hidden 期间
/// 量到的 0 还会把 thumb 摆回原点。行程只取决于容器宽度,交给 RO 一次算清。
let reasoningTravel = null;

let reasoningTravelObserver = null;


function reasoningThumbEl() {
  return $('#ai-reasoning-slider-wrap')?.querySelector('.ai-reasoning-thumb') || null;
}


function measureReasoningTravel() {
  const wrap = $('#ai-reasoning-slider-wrap');
  const thumb = reasoningThumbEl();
  if (!wrap || !thumb) return null;
  const width = wrap.clientWidth;
  if (!(width > 0)) return null;
  return Math.max(0, width - thumb.offsetWidth);
}


function observeReasoningTravel() {
  if (reasoningTravelObserver || typeof ResizeObserver !== 'function') return;
  const wrap = $('#ai-reasoning-slider-wrap');
  if (!wrap) return;
  reasoningTravelObserver = new ResizeObserver(() => {
    const travel = measureReasoningTravel();
    if (travel === null) return;
    reasoningTravel = travel;
    applyReasoningThumbPosition(Number($('#ai-reasoning-slider')?.value) || 0, { animate: false, travel });
  });
  reasoningTravelObserver.observe(wrap);
}


/// 动效参数:时长与缓动都从 CSS token 读(组件层禁止写裸值,JS 也一样)。
/// 系统开启「减弱动态效果」时直接退化为 0 时长 —— 与全站
/// `@media (prefers-reduced-motion: reduce)` 的兜底语义一致。
let reasoningMotionTokens = null;

function reasoningMotionSpec() {
  if (!reasoningMotionTokens) {
    let duration = 220;
    let ease = (t) => 1 - (1 - t) ** 3;
    if (typeof getComputedStyle === 'function' && typeof document !== 'undefined') {
      const cs = getComputedStyle(document.documentElement);
      const rawDur = String(cs.getPropertyValue('--dur-3') || cs.getPropertyValue('--dur') || '').trim();
      const num = parseFloat(rawDur);
      if (Number.isFinite(num) && num > 0) duration = /^[-\d.]+s$/.test(rawDur) && !rawDur.endsWith('ms') ? num * 1000 : num;
      const rawEase = String(cs.getPropertyValue('--ease-panel') || cs.getPropertyValue('--ease-out-expo') || cs.getPropertyValue('--ease') || '').trim();
      ease = cubicBezierEase(rawEase) || ease;
    }
    reasoningMotionTokens = { duration, ease };
  }
  const reduce = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  return reduce ? { duration: 0, ease: (t) => t } : reasoningMotionTokens;
}


/// 把 `cubic-bezier(x1, y1, x2, y2)` 解析成 y = f(x):先牛顿迭代求参,发散时二分兜底。
function cubicBezierEase(spec) {
  const m = /^cubic-bezier\(\s*([-\d.]+)\s*,\s*([-\d.]+)\s*,\s*([-\d.]+)\s*,\s*([-\d.]+)\s*\)$/.exec(spec);
  if (!m) return null;
  const [x1, y1, x2, y2] = m.slice(1).map(Number);
  const cx = 3 * x1; const bx = 3 * (x2 - x1) - cx; const ax = 1 - cx - bx;
  const cy = 3 * y1; const by = 3 * (y2 - y1) - cy; const ay = 1 - cy - by;
  const sampleX = (t) => ((ax * t + bx) * t + cx) * t;
  const sampleY = (t) => ((ay * t + by) * t + cy) * t;
  const slopeX = (t) => (3 * ax * t + 2 * bx) * t + cx;
  return (x) => {
    if (!(x > 0)) return 0;
    if (x >= 1) return 1;
    let t = x;
    for (let i = 0; i < 6; i += 1) {
      const d = slopeX(t);
      if (Math.abs(d) < 1e-6) break;
      t -= (sampleX(t) - x) / d;
      if (t < 0 || t > 1) break;
    }
    if (!(t >= 0 && t <= 1) || Math.abs(sampleX(t) - x) > 1e-4) {
      let lo = 0; let hi = 1;
      t = x;
      for (let i = 0; i < 24; i += 1) {
        const v = sampleX(t);
        if (Math.abs(v - x) < 1e-5) break;
        if (v < x) lo = t; else hi = t;
        t = (lo + hi) / 2;
      }
    }
    return sampleY(t);
  };
}


/// 滑块/进度填充/渐变裁切的**唯一动画源**。
/// 三者共用同一个像素值:球心 = --fill,绿色填充 = --fill - 轨道左内缩,
/// 渐变裁切 = 轨道宽 - (--fill - 轨道左内缩),都由 CSS calc 从同一个变量算。
/// 分别交给 CSS 过渡时,任何一帧的插值差都会变成"球心到了、填充还在补间"
/// (旧实现拖拽时实测落后 67px);rAF 逐帧写一个值则在任何引擎上都不会错位。
let reasoningAnim = 0;

let reasoningFillPx = 0; // 当前绘制位置(px,球心相对 wrap 左缘)


/// 按缓存行程落位。translate 而不是 transform(见文件头部说明与 keymap 防回归)。
function applyReasoningThumbPosition(idx, { animate = true, travel = reasoningTravel } = {}) {
  const wrap = $('#ai-reasoning-slider-wrap');
  const slider = $('#ai-reasoning-slider');
  const thumb = reasoningThumbEl();
  if (!wrap || !slider || !thumb) return;
  const max = Number(slider.max) || 0;
  const clamped = Math.max(0, Math.min(Number(idx) || 0, max));
  const pos = max > 0 ? clamped / max : 0;
  const target = (travel ?? 0) * pos;
  const half = thumb.offsetWidth / 2;
  const isMax = max > 0 && clamped >= max;
  wrap.classList.toggle('is-max', isMax);
  // 粒子动态强度档位:按档位同步周期(不触碰 --fill / thumb rAF 逻辑)
  wrap.dataset.effortTier = isMax ? 'max' : (clamped <= 0 ? 'low' : (pos >= 0.6 ? 'high' : 'mid'));

  const paint = (tx) => {
    reasoningFillPx = tx;
    thumb.style.translate = `${tx}px 0`;
    // 轨道进度 = 滑块圆心相对 wrap 左缘的位置;填充层是 .ai-reasoning-track 的
    // 子元素,由 CSS 的 calc(--fill - --track-inset) 减掉轨道左内缩 2px,
    // JS 不混用 wrap/track 两套坐标基准(否则边沿比球心右移 2px)。
    if (travel !== null) wrap.style.setProperty('--fill', `${tx + half}px`);
  };

  if (reasoningAnim) { cancelAnimationFrame(reasoningAnim); reasoningAnim = 0; }
  const { duration, ease } = reasoningMotionSpec();
  // 拖拽中一律直落:手指在动,球心必须跟手,不能再按 220ms 补间
  const dragging = wrap.classList.contains('dragging');
  if (!animate || dragging || !(duration > 0) || travel === null) {
    // 无动画落位(菜单刚打开/切模型/拖拽跟手/减弱动态效果)
    paint(target);
    return;
  }
  const from = reasoningFillPx;
  const delta = target - from;
  const startedAt = performance.now();
  const step = (now) => {
    const p = Math.min(1, (now - startedAt) / duration);
    paint(p >= 1 ? target : from + delta * ease(p));
    reasoningAnim = p < 1 ? requestAnimationFrame(step) : 0;
  };
  reasoningAnim = requestAnimationFrame(step);
}


/// 可视 thumb 位置同步:idx 为档位索引,直接算出像素位移写进 inline
/// `translate`(独立变换属性)。硬约束:
/// 1) 位移不能写进 transform —— 独立属性合成顺序是 translate → rotate → scale →
///    transform,hover 的 scale 在 transform 外层,位移会被一起放大,球心
///    横甩出 位移×0.08(最高档 13px)。translate 在 scale 内层,放大只作用于球体;
/// 2) 动画不能只交给 CSS —— 进度填充/渐变裁切派生自同一个 --fill,必须同帧写。
/// animate=false 用于菜单打开/切模型等"瞬间落位"场景;input 事件(拖拽/
/// 点击轨道/键盘)传 animate:true 逐帧补间。
export function syncReasoningThumb(idx, { animate = true } = {}) {
  const wrap = $('#ai-reasoning-slider-wrap');
  const slider = $('#ai-reasoning-slider');
  if (!wrap || !slider || !reasoningThumbEl()) return;
  observeReasoningTravel();
  if (reasoningTravel === null) reasoningTravel = measureReasoningTravel();
  applyReasoningThumbPosition(idx, { animate });
}


export function renderModelReasoning() {
  const section = $('#ai-model-reasoning');
  if (!section) return;
  const current = savedAi().model || '';
  const models = savedModels();
  const active = models.find((m) => m.id === current);
  const levels = active?.reasoning?.levels || [];
  const labels = active?.reasoning?.labels;

  if (levels.length < 2) {
    section.classList.add('hidden');
    return;
  }
  section.classList.remove('hidden');

  const th = activeAiThread();
  let currentEffort = th?.reasoningEffort || active.reasoning?.default || levels[0];
  if (!levels.includes(currentEffort)) {
    currentEffort = levels[0];
  }
  // 菜单刚打开/切模型后重绘:直接落位,避免从旧位置滑过去的错觉
  const instant = renderModelReasoning._initial;
  renderModelReasoning._initial = false;
  applyReasoningEffortState(levels, labels, currentEffort, {
    animate: !instant && !$('#ai-model-menu')?.classList.contains('hidden'),
  });
}


/// 档位变化时所有显示面一起更新:当前值文字 / aria-valuetext / 刻度 aria-current / 滑块。
function applyReasoningEffortState(levels, labels, effort, { animate = true } = {}) {
  const label = reasoningLevelLabel(effort, labels);
  const labelEl = $('#ai-reasoning-label');
  if (labelEl) {
    labelEl.textContent = label;
    // 长中文名不得撑开菜单:单行省略 + title 给全文;完整名另由滑块 valuetext 承担
    labelEl.title = label;
  }
  const slider = $('#ai-reasoning-slider');
  if (slider) {
    slider.min = '0';
    slider.max = String(levels.length - 1);
    slider.value = String(levels.indexOf(effort));
    slider.setAttribute('aria-valuetext', label);
  }
  syncReasoningThumb(levels.indexOf(effort), { animate });
}


/// 点档位(或快捷键切档)只用显示面更新;档位选择本身由滑块 input(点击轨道/
/// 拖拽/方向键)与 `⌘⌥E` 循环驱动。
export function selectAiReasoningEffort(level) {
  const active = savedModels().find((m) => m.id === (savedAi().model || ''));
  const levels = active?.reasoning?.levels || [];
  if (!levels.includes(level)) return;
  const th = activeAiThread();
  if (!th) return;
  th.reasoningEffort = level;
  applyReasoningEffortState(levels, active.reasoning?.labels, level, {
    animate: !$('#ai-model-menu')?.classList.contains('hidden'),
  });
  updateModelEffortBadge(active);
}


export function cycleAiReasoningEffort() {
  const current = savedAi().model || '';
  const models = savedModels();
  const active = models.find((m) => m.id === current);
  const levels = active?.reasoning?.levels || [];
  if (levels.length < 2) return;

  const th = activeAiThread();
  if (!th) return;
  const currentEffort = th.reasoningEffort || active.reasoning?.default || levels[0];
  let idx = levels.indexOf(currentEffort);
  if (idx < 0) idx = 0;
  const nextEffort = levels[(idx + 1) % levels.length];
  th.reasoningEffort = nextEffort;

  renderModelReasoning();
  updateModelEffortBadge(active);
  toast(`思考强度：${reasoningLevelLabel(nextEffort, active.reasoning?.labels)}`, 'info');
}


export function openModelMenu() {
  const menu = $('#ai-model-menu');
  const trigger = $('#ai-model-trigger');
  if (!menu || !trigger || trigger.disabled) return;
  $('#ai-mode-menu')?.classList.add('hidden');
  // 首次渲染标记:让 renderModelReasoning 直接落位,thumb 不从旧位置滑过来
  renderModelReasoning._initial = true;
  renderModelMenu();
  openAnchoredPopover({
    id: 'ai-model-menu',
    el: menu,
    trigger,
    placement: 'top',
    align: 'end',
    gap: 6,
    width: 252,
    height: 200,
    reparent: false,
    onClose: () => modelMenuGlide?.hide(),
  });
  syncModelMenuGlide($('#ai-model-menu-list'), { instant: true });
  // 菜单可见后 wrap 才有真实宽度:hidden 期间 renderModelReasoning 量不出
  // 行程(见 measureReasoningTravel),这里补一次落位,把 thumb 摆到正确位置;
  // 之后行程只由容器的 ResizeObserver 更新。
  syncReasoningThumb($('#ai-reasoning-slider')?.value ?? 0, { animate: false });
}


export function closeModelMenu({ focusTrigger = false } = {}) {
  modelMenuGlide?.hide();
  const closed = closeAnchoredPopover('ai-model-menu', { focusTrigger });
  if (!closed) {
    $('#ai-model-menu')?.classList.add('hidden');
    $('#ai-model-trigger')?.setAttribute?.('aria-expanded', 'false');
  }
}


let modelSwitchPending = false;

export async function switchModel(model) {
  if (!model || modelSwitchPending) return;
  if (threadBusy(activeAiThread())) { renderModelSwitch(); return toast('生成结束后再切换模型', 'error'); }
  if (!savedModels().some((m) => m.id === model)) { renderModelSwitch(); return; }
  modelSwitchPending = true;
  renderModelSwitch();
  try {
    const settings = await api('settings:save', { ai: { model } });
    state.settings = mergeSettingsPreservingSnippets(state.settings, settings);
    syncSelectedModelsFromSettings();
    toast('模型已切换:' + model, 'success');
  } catch (e) {
    toast('模型切换失败：' + e.message, 'error');
    throw e;
  } finally {
    modelSwitchPending = false;
    renderModelSwitch();
  }
}
