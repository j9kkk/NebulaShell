// 多文件 edit_file Diff Chips 聚合与全局单例 Portal 预览浮层（Batch B2）。
import { computeAnchorPosition } from '../../shared/overlay-position.js';
import { icon } from '../../shared/icons.js';
import { cancelExitTransition, runExitTransition } from '../core/motion.js';

const PREVIEW_MAX_LINES = 12;
const HOVER_OPEN_DELAY_MS = 180;
const HOVER_WARM_WINDOW_MS = 450;
const HOVER_CLOSE_DELAY_MS = 140;
const POP_ID = 'ai-diff-preview-pop';

let activeChip = null;
let openTimer = null;
let closeTimer = null;
let lastCloseAt = 0;
let docEscBound = false;

const mk = (tag, cls, text) => {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text != null) el.textContent = text;
  return el;
};

const baseNameOf = (path) => {
  const s = String(path || '').trim();
  const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  return i >= 0 ? s.slice(i + 1) : s;
};

const normalizeDiffLines = (raw) => (Array.isArray(raw) ? raw : [])
  .filter((r) => r && typeof r === 'object')
  .map((r) => ({ kind: r.kind === 'del' ? 'del' : 'add', ln: r.ln ?? '', text: String(r.text ?? '') }));

const makeStatEl = (cls, item) => {
  const stat = mk('span', cls);
  stat.append(mk('span', 'ai-diff-chip-add', `+${item.add}`), mk('span', 'ai-diff-chip-del', `−${item.del}`));
  return stat;
};

/// 归一化单条 edit_file 摘要对象：{ file, path, add, del, lines }。
export function summarizeEditDiff(input = {}) {
  if (!input || typeof input !== 'object') return null;
  const src = input.diffSummary && typeof input.diffSummary === 'object' ? input.diffSummary : input;
  const path = String(src.path || src.args?.path || src.command || input.path || input.args?.path || input.command || '').trim();
  if (!path || path.startsWith('回滚 ')) return null;
  const lines = normalizeDiffLines(Array.isArray(src.lines) ? src.lines : src.diff);
  const add = Number.isFinite(Number(src.add)) ? Math.max(0, Number(src.add)) : lines.filter((l) => l.kind === 'add').length;
  const del = Number.isFinite(Number(src.del)) ? Math.max(0, Number(src.del)) : lines.filter((l) => l.kind === 'del').length;
  return { file: String(src.file || baseNameOf(path) || path), path, add, del, lines };
}

/// 从历史 steps 或实时 DOM 节点聚合本轮多文件 edit_file 修改摘要（同路径累加）。
export function collectDiffSummaries({ steps = null, nodes = null } = {}) {
  const byPath = new Map();
  const merge = (summary) => {
    if (!summary?.path) return;
    const prev = byPath.get(summary.path);
    if (prev) {
      prev.add += summary.add;
      prev.del += summary.del;
      prev.lines.push(...summary.lines);
    } else {
      byPath.set(summary.path, { ...summary, lines: [...summary.lines] });
    }
  };
  for (const s of Array.isArray(steps) ? steps : []) {
    if (!s || String(s.tool || s.name || '') !== 'edit_file') continue;
    if (s.status && !['ok', 'done'].includes(String(s.status))) continue;
    merge(summarizeEditDiff(s));
  }
  for (const n of Array.isArray(nodes) ? nodes : []) {
    if (!n) continue;
    const list = n.matches?.('.ai-step') || n.classList?.contains?.('ai-step')
      ? [n]
      : [...(n.querySelectorAll?.('.ai-step') || [])];
    for (const item of list) {
      if (item.dataset?.tool !== 'edit_file') continue;
      const st = String(item.dataset?.status || '');
      if (st && !['ok', 'done'].includes(st)) continue;
      if (item.__diffSummary) merge(summarizeEditDiff(item.__diffSummary));
      else if (item.dataset?.diffSummary) {
        try { merge(summarizeEditDiff(JSON.parse(item.dataset.diffSummary))); } catch {}
      }
    }
  }
  return [...byPath.values()];
}

const cancelOpen = () => {
  if (openTimer != null) { clearTimeout(openTimer); openTimer = null; }
};

const cancelClose = () => {
  if (closeTimer != null) { clearTimeout(closeTimer); closeTimer = null; }
};

const findPreviewPop = () => (typeof document === 'undefined'
  ? null
  : (document.getElementById?.(POP_ID) || document.body?.querySelector?.(`#${POP_ID}`) || null));

const setPopMotion = (pop, placement) => {
  if (!pop) return;
  const motion = placement === 'top' ? 'pop-up' : 'pop-down';
  if (pop.dataset) pop.dataset.motion = motion;
  else pop.setAttribute?.('data-motion', motion);
};

export function closeDiffPreview() {
  cancelOpen();
  cancelClose();
  if (activeChip) {
    activeChip.setAttribute?.('aria-expanded', 'false');
    activeChip = null;
    lastCloseAt = Date.now();
  }
  const pop = findPreviewPop();
  if (!pop || pop.classList?.contains('hidden')) return;
  runExitTransition(pop, 'is-closing', () => {
    if (!activeChip) pop.classList?.add('hidden');
  }, { targets: [pop] });
}

function scheduleOpenPreview(chip, item) {
  cancelClose();
  if (activeChip || (lastCloseAt && Date.now() - lastCloseAt <= HOVER_WARM_WINDOW_MS)) {
    openDiffPreview(chip, item);
    return;
  }
  cancelOpen();
  openTimer = setTimeout(() => {
    openTimer = null;
    openDiffPreview(chip, item);
  }, HOVER_OPEN_DELAY_MS);
}

function scheduleClosePreview(chip, immediate = false) {
  cancelOpen();
  cancelClose();
  if (immediate) {
    if (!chip || activeChip === chip) closeDiffPreview();
    return;
  }
  closeTimer = setTimeout(() => {
    closeTimer = null;
    if (!chip || activeChip === chip) closeDiffPreview();
  }, HOVER_CLOSE_DELAY_MS);
}

function ensurePreviewPop() {
  if (typeof document === 'undefined' || !document.body) return null;
  let pop = findPreviewPop();
  if (!pop) {
    pop = mk('div', 'ai-diff-preview-pop hidden');
    pop.id = POP_ID;
    setPopMotion(pop, 'bottom');
    pop.setAttribute('role', 'tooltip');
    pop.setAttribute('aria-label', '文件修改预览');
    pop.addEventListener?.('mouseenter', cancelClose);
    pop.addEventListener?.('mouseleave', () => scheduleClosePreview(activeChip));
    document.body.appendChild(pop);
  }
  if (!docEscBound && typeof document.addEventListener === 'function') {
    docEscBound = true;
    document.addEventListener('keydown', (e) => { if (e?.key === 'Escape' && activeChip) closeDiffPreview(); });
  }
  return pop;
}

function positionPreviewPop(pop, chip) {
  const anchor = chip?.getBoundingClientRect?.();
  if (!anchor || !pop) return null;
  const size = { width: pop.offsetWidth || 340, height: pop.offsetHeight || 220 };
  const viewport = {
    width: (typeof window !== 'undefined' && window.innerWidth) || 1280,
    height: (typeof window !== 'undefined' && window.innerHeight) || 800,
  };
  const pos = computeAnchorPosition(anchor, size, viewport, { placement: 'bottom', align: 'start', gap: 6, margin: 8, flip: true });
  if (pop.style) { pop.style.left = `${pos.left}px`; pop.style.top = `${pos.top}px`; }
  if (pop.dataset) pop.dataset.placement = pos.placement;
  setPopMotion(pop, pos.placement);
  return pos;
}

export function openDiffPreview(chip, item) {
  cancelOpen();
  cancelClose();
  const pop = ensurePreviewPop();
  if (!pop || !item) return null;
  cancelExitTransition(pop);
  if (activeChip && activeChip !== chip) activeChip.setAttribute?.('aria-expanded', 'false');
  activeChip = chip;
  chip?.setAttribute?.('aria-expanded', 'true');

  const head = mk('div', 'ai-diff-pop-head');
  const ico = mk('span', 'ai-diff-pop-ico');
  ico.innerHTML = icon('file', { size: 12 });
  const pathEl = mk('span', 'ai-diff-pop-path', item.path);
  pathEl.title = item.path;
  head.append(ico, pathEl, makeStatEl('ai-diff-pop-stat', item));

  const body = mk('div', 'ai-diff-pop-body');
  if (item.lines.length) {
    for (const row of item.lines.slice(0, PREVIEW_MAX_LINES)) {
      const line = mk('div', `ai-diff-pop-line ${row.kind}`);
      line.append(
        mk('span', 'ai-diff-pop-ln', String(row.ln ?? '')),
        mk('span', 'ai-diff-pop-code', `${row.kind === 'del' ? '- ' : '+ '}${row.text}`),
      );
      body.append(line);
    }
    if (item.lines.length > PREVIEW_MAX_LINES) {
      body.append(mk('div', 'ai-diff-pop-more', `还有 ${item.lines.length - PREVIEW_MAX_LINES} 行变更…`));
    }
  } else {
    body.append(mk('div', 'ai-diff-pop-empty', `已写入 ${item.path}`));
  }

  pop.replaceChildren(head, body);
  pop.classList?.remove('hidden');
  positionPreviewPop(pop, chip);
  return pop;
}

/// 在折叠区底部渲染本轮多文件 Diff Chips；无 edit_file 摘要时返回 null。
export function renderTurnDiffChips(host, { steps = null, nodes = null, summaries = null } = {}) {
  if (!host) return null;
  const prev = [...(host.children || [])].find((c) => c.classList?.contains?.('ai-diff-chips'));
  if (prev) prev.remove?.();
  const items = Array.isArray(summaries)
    ? summaries.map(summarizeEditDiff).filter(Boolean)
    : collectDiffSummaries({ steps, nodes });
  if (!items.length) return null;

  const bar = mk('div', 'ai-diff-chips');
  bar.setAttribute('role', 'group');
  bar.setAttribute('aria-label', '本轮修改的文件');
  items.forEach((item, idx) => {
    const chip = mk('button', 'ai-diff-chip');
    chip.type = 'button';
    chip.setAttribute('aria-expanded', 'false');
    chip.title = item.path;
    if (chip.dataset) chip.dataset.path = item.path;
    if (chip.style?.setProperty) chip.style.setProperty('--i', String(idx));
    else if (chip.style) chip.style['--i'] = String(idx);

    const ico = mk('span', 'ai-diff-chip-ico');
    ico.innerHTML = icon('file', { size: 11 });
    chip.append(ico, mk('span', 'ai-diff-chip-name', item.file), makeStatEl('ai-diff-chip-stat', item));
    chip.addEventListener?.('mouseenter', () => scheduleOpenPreview(chip, item));
    chip.addEventListener?.('mouseleave', () => scheduleClosePreview(chip));
    chip.addEventListener?.('focus', () => openDiffPreview(chip, item));
    chip.addEventListener?.('blur', () => scheduleClosePreview(chip, true));
    chip.addEventListener?.('keydown', (e) => { if (e?.key === 'Escape') { e.preventDefault?.(); closeDiffPreview(); } });
    bar.append(chip);
  });
  host.append(bar);
  return bar;
}
