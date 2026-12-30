// 终端选区上下文动作胶囊条（B4）：SVG 同心胶囊动作条 + 复制态 WAAPI 宽度形变 + 视口钳制/翻转。
import * as core from '../core.js';
import { cancelExitTransition, runExitTransition } from '../core/motion.js';
import { icon } from '../../shared/icons.js';
import { hub } from './hub.js';

const runExit = (el, done) => {
  const fn = typeof core.runExitTransition === 'function' ? core.runExitTransition : runExitTransition;
  fn(el, 'is-closing', done, { targets: [el] });
};
const cancelExit = (el) => {
  const fn = typeof core.cancelExitTransition === 'function' ? core.cancelExitTransition : cancelExitTransition;
  fn(el, 'is-closing');
};

const COPY_FEEDBACK_MS = 750, PAD = 8;
const MORPH_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';
const DEFAULT_MORPH_MS = 180;
function readMorphOpts() {
  let duration = DEFAULT_MORPH_MS;
  try {
    if (typeof getComputedStyle === 'function' && typeof document !== 'undefined' && document.documentElement) {
      const raw = String(getComputedStyle(document.documentElement).getPropertyValue('--dur-morph') || '').trim();
      const n = parseFloat(raw);
      if (Number.isFinite(n) && n > 0) duration = raw.endsWith('s') && !raw.endsWith('ms') ? n * 1000 : n;
    }
  } catch { /* ignore */ }
  return { duration, easing: MORPH_EASING };
}
let explainBubble = null, explainBubbleFor = null, copyBtn = null, copyHideTimer = null, morphAnim = null;
const explainReleases = new WeakMap(); // session -> 解绑函数（closeSession 显式清理）
const safeSelection = (s) => { try { return s?.term?.getSelection?.() || ''; } catch { return ''; } };
const cancelMorph = () => { if (morphAnim) { try { morphAnim.cancel?.(); } catch { /* ignore */ } morphAnim = null; } };
const measureBox = (el) => {
  const r = typeof el?.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
  return { w: (r && r.width) || el?.offsetWidth || 0, h: (r && r.height) || el?.offsetHeight || 0 };
};
function isReducedMotion() {
  if (typeof core.prefersReducedMotion === 'function') return core.prefersReducedMotion();
  try { return !!window?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches; } catch { return false; }
}

function clearCopyState() {
  if (copyHideTimer != null) { clearTimeout(copyHideTimer); copyHideTimer = null; }
  cancelMorph();
  if (!copyBtn) return;
  copyBtn.classList?.remove('copied');
  copyBtn.innerHTML = `${icon('copy', { size: 13 })}<span>复制</span>`;
  copyBtn.setAttribute?.('aria-label', '复制选中内容');
}

function runWidthMorph(bubble, prevW, nextW) {
  cancelMorph();
  if (isReducedMotion() || typeof bubble.animate !== 'function') return;
  if (!(prevW > 0 && nextW > 0 && Math.abs(nextW - prevW) > 1)) return;
  const anim = bubble.animate([{ width: `${prevW}px` }, { width: `${nextW}px` }], readMorphOpts());
  morphAnim = anim || null;
  const clear = () => { if (morphAnim === anim) morphAnim = null; };
  if (typeof anim?.addEventListener === 'function') {
    anim.addEventListener('finish', clear, { once: true }); anim.addEventListener('cancel', clear, { once: true });
  } else if (typeof anim?.finished?.then === 'function') anim.finished.then(clear, clear);
}

async function handleCopyAction(bubble, session, sel) {
  let ok = false;
  try { ok = typeof core.copyText === 'function' ? !!(await core.copyText(sel)) : false; } catch { ok = false; }
  if (!ok) { core.toast?.('复制失败：剪贴板不可用', 'error'); return; }
  if (explainBubbleFor !== session || !bubble.classList?.contains('show')) return;
  const prevW = measureBox(bubble).w;
  if (copyBtn) {
    copyBtn.classList?.add('copied');
    copyBtn.innerHTML = `${icon('check', { size: 13 })}<span>已复制</span>`;
    copyBtn.setAttribute?.('aria-label', '已复制');
  }
  const nextW = measureBox(bubble).w;
  const curLeft = parseFloat(bubble.style?.left);
  if (Number.isFinite(curLeft)) {
    const clamped = Math.max(PAD, Math.min(curLeft, Math.max(PAD, (Number(window?.innerWidth) || 1200) - (nextW || 168) - PAD)));
    if (clamped !== curLeft) bubble.style.left = `${Math.round(clamped)}px`;
  }
  runWidthMorph(bubble, prevW, nextW);
  if (copyHideTimer != null) clearTimeout(copyHideTimer);
  copyHideTimer = setTimeout(() => { copyHideTimer = null; hideExplainBubble(); }, COPY_FEEDBACK_MS);
}

function positionBubble(bubble, x, y, cellH) {
  const viewW = Number(window?.innerWidth) || 1200, viewH = Number(window?.innerHeight) || 0;
  const { w, h } = measureBox(bubble);
  const bw = w || 168, bh = h || 32;
  const left = Math.max(PAD, Math.min(x + 6, Math.max(PAD, viewW - bw - PAD)));
  const aboveTop = y - cellH - bh - 6, flipped = aboveTop < PAD;
  let top = flipped ? (y + 6) : aboveTop;
  if (viewH > 0) top = Math.min(top, Math.max(PAD, viewH - bh - PAD));
  bubble.style.left = `${Math.round(left)}px`; bubble.style.top = `${Math.round(top)}px`;
  bubble.setAttribute('data-placement', flipped ? 'bottom' : 'top');
}

export function explainBubbleEl() {
  if (explainBubble) return explainBubble;
  const el = document.createElement('div');
  el.id = 'ai-explain-bubble'; el.className = 'ai-explain-bubble';
  el.setAttribute('data-motion', 'pop-up');
  el.setAttribute('role', 'toolbar'); el.setAttribute('aria-label', '终端选区操作');
  const specs = [
    ['explain', icon('sparkles', { size: 13 }), '解释', '解释选中内容'],
    ['reference', icon('quote', { size: 13 }), '引用', '引用到 AI 对话'],
    ['copy', icon('copy', { size: 13 }), '复制', '复制选中内容'],
  ];
  copyBtn = null;
  for (let i = 0; i < specs.length; i += 1) {
    const [action, svg, text, title] = specs[i];
    const btn = document.createElement('button');
    if (btn === el) break; // 极简测试替身复用同一对象时跳过子项构建
    if (i > 0) {
      const sep = document.createElement('span');
      sep.className = 'ai-explain-sep'; sep.setAttribute('aria-hidden', 'true');
      el.appendChild(sep);
    }
    btn.type = 'button'; btn.className = 'ai-explain-act'; btn.title = title;
    btn.setAttribute('data-sel-action', action); btn.setAttribute('aria-label', title);
    btn.innerHTML = `${svg}<span>${text}</span>`;
    el.appendChild(btn);
    if (action === 'copy') copyBtn = btn;
  }
  el.addEventListener('mousedown', (e) => e.preventDefault());
  el.addEventListener('click', (e) => {
    e.stopPropagation();
    // E2E 向后兼容：直接点击 #ai-explain-bubble 根元素时默认触发「解释」
    const btn = e.target === el ? null : e.target?.closest?.('[data-sel-action]');
    const action = e.target === el ? 'explain' : (btn?.getAttribute?.('data-sel-action') || btn?.dataset?.selAction || '');
    if (!action) return;
    const s = explainBubbleFor, sel = s ? safeSelection(s) : '';
    if (action === 'copy') {
      if (!sel) { hideExplainBubble(); return core.toast?.('没有选中的终端内容', 'info'); }
      handleCopyAction(el, s, sel); return;
    }
    hideExplainBubble();
    if (action === 'reference') {
      if (!sel) return core.toast?.('没有选中的终端内容', 'info');
      (bindSelectionExplain._aiRef || (() => console.warn('aiRef 未注入')))(sel, { session: s }); return;
    }
    if (!sel) return core.toast?.('请先在终端中选中要解释的内容', 'error');
    (bindSelectionExplain._aiSend || (() => console.warn('aiSend 未注入')))(sel, 'explain', { session: s });
  });
  document.body.appendChild(el);
  return (explainBubble = el);
}

export function hideExplainBubble() {
  clearCopyState();
  explainBubbleFor = null;
  if (!explainBubble) return;
  const el = explainBubble;
  if (!el.classList?.contains('show')) {
    cancelExit(el);
    el._closing = false;
    return;
  }
  if (el._closing) return;
  el._closing = true;
  runExit(el, () => {
    if (explainBubbleFor) return;
    el._closing = false;
    el.classList?.remove('show');
  });
}

export function bindSelectionExplain(session) {
  const compute = (fromScroll = false) => {
    const term = session.term;
    if (!safeSelection(session) || session.paneId !== hub.focusedPaneId?.() || !session.pane?.isConnected) {
      if (explainBubbleFor === session) hideExplainBubble(); return;
    }
    let x = 0, y = 0, cellH = 16, ok = false;
    try {
      const end = term._core?._selectionService?.selectionEnd;
      const viewY = end ? end[1] - term.buffer.active.viewportY : -1;
      if (end && viewY >= 0 && viewY < term.rows) {
        const dim = term.element.querySelector('.xterm-rows')?.getBoundingClientRect();
        cellH = dim ? (dim.height / term.rows) : 16;
        const pr = session.pane.getBoundingClientRect();
        x = pr.left + (end[0] + 1) * (dim ? (dim.width / term.cols) : 8);
        y = pr.top + (viewY + 1) * cellH; ok = true;
      }
    } catch { /* 内部 API 不可用：不弹工具条 */ }
    if (!ok) { if (explainBubbleFor === session) hideExplainBubble(); return; }
    const bubble = explainBubbleEl();
    cancelExit(bubble);
    bubble._closing = false;
    if (!fromScroll || explainBubbleFor !== session) clearCopyState();
    explainBubbleFor = session;
    positionBubble(bubble, x, y, cellH);
    bubble.classList.add('show');
    // 首次显示后若实际渲染尺寸与预设值不同，再就地校正一次边界位置
    positionBubble(bubble, x, y, cellH);
  };
  let selDisp = null, scrollDisp = null, scrollFrame = 0;
  try { selDisp = session.term.onSelectionChange(() => compute(false)) || null; } catch { /* ignore */ }
  try { scrollDisp = session.term.onScroll?.(() => { if (explainBubbleFor === session) compute(true); }) || null; } catch { /* ignore */ }
  const onPaneScroll = () => {
    if (explainBubbleFor !== session || scrollFrame) return;
    scrollFrame = requestAnimationFrame(() => { scrollFrame = 0; if (explainBubbleFor === session) compute(true); });
  };
  session.pane?.addEventListener?.('scroll', onPaneScroll, true);
  explainReleases.set(session, () => {
    if (scrollFrame) { try { cancelAnimationFrame(scrollFrame); } catch { /* ignore */ } scrollFrame = 0; }
    try { selDisp?.dispose?.(); } catch { /* ignore */ }
    try { scrollDisp?.dispose?.(); } catch { /* ignore */ }
    try { session.pane?.removeEventListener?.('scroll', onPaneScroll, true); } catch { /* ignore */ }
    if (explainBubbleFor === session) hideExplainBubble();
  });
}

export function releaseSelectionExplain(session) {
  const release = session ? explainReleases.get(session) : null;
  if (release) { explainReleases.delete(session); release(); return; }
  if (explainBubbleFor === session) hideExplainBubble();
}
