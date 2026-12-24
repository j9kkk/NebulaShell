// 主机 / 路径 / 斜杠三大候选浮层渲染（共用 #ai-mention-pop 与 overlay manager）。
import { $ } from '../core.js';
import { bindGlideHighlight } from '../core/glide.js';
import { matchSlashCommands } from '../../shared/ai-slash.js';
import { composerEl, insertComposerChip, insertComposerText, syncComposerState } from './draft.js';
import { mentionState, closeMentionPop, showMentionPop, replaceTriggerWithText } from './model.js';

const mentionGlides = new WeakMap();

function syncMentionGlide(pop, hasRows) {
  if (!pop) return;
  let glide = mentionGlides.get(pop);
  if (!glide) {
    glide = bindGlideHighlight(pop, {
      itemSelector: '.ai-mention-row',
      activeSelector: '.ai-mention-row.active',
      insetX: 4,
      trackFocus: true,
      trackHover: true,
      hideOnLeave: true,
    });
    if (typeof MutationObserver === 'function') {
      const mo = new MutationObserver(() => {
        if (pop.classList?.contains?.('hidden')) glide.hide();
        else glide.sync();
      });
      try {
        mo.observe(pop, { subtree: true, attributes: true, attributeFilter: ['class', 'aria-selected'] });
      } catch { /* mock DOM */ }
    }
    mentionGlides.set(pop, glide);
  }
  if (!hasRows) { glide.hide(); return; }
  glide.sync({ instant: true });
}

/// 渲染 `#ai-mention-pop` 候选浮层（只展示当前会话 `scope` 内的主机，F9 / A2 / A3）。
export function renderMentionPop({ scopeHosts = [], query = '', onSelect, onSelectAll, onOpenScope } = {}) {
  const pop = $('#ai-mention-pop');
  if (!pop) return;

  const q = String(query || '').trim().toLowerCase();
  const filtered = q
    ? scopeHosts.filter((h) => `${h.name || ''} ${h.address || ''} ${h.group || ''}`.toLowerCase().includes(q))
    : scopeHosts;

  mentionState.open = true;
  mentionState.mode = 'host';
  mentionState.query = query;
  mentionState.candidates = filtered;
  mentionState.onPick = null;
  if (mentionState.activeIndex >= filtered.length) {
    mentionState.activeIndex = 0;
  }
  if (onSelect) mentionState.onInsert = onSelect;
  if (onSelectAll) mentionState.onInsertAll = onSelectAll;
  if (onOpenScope) mentionState.onOpenScope = onOpenScope;

  const doc = pop.ownerDocument || (typeof document !== 'undefined' ? document : null);
  if (!doc) return;

  pop.replaceChildren?.();
  if (!pop.replaceChildren) pop.innerHTML = '';

  const hd = doc.createElement('div');
  hd.className = 'ai-mention-hd';
  hd.textContent = scopeHosts.length > 0
    ? `本会话可引用 ${scopeHosts.length} 台`
    : '本会话尚未勾选可操作主机';
  pop.appendChild(hd);

  if (scopeHosts.length === 0) {
    const empty = doc.createElement('div');
    empty.className = 'ai-mention-empty';
    const msg = doc.createElement('span');
    msg.textContent = '未勾选可操作主机';
    empty.appendChild(msg);
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = 'ai-mention-open-scope';
    btn.textContent = '选择主机…';
    btn.addEventListener('mousedown', (e) => e.preventDefault());
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeMentionPop();
      mentionState.onOpenScope?.();
    });
    empty.appendChild(btn);
    pop.appendChild(empty);
    showMentionPop(pop);
    syncMentionGlide(pop, false);
    return;
  }

  if (filtered.length === 0) {
    const empty = doc.createElement('div');
    empty.className = 'ai-mention-empty';
    empty.textContent = `范围内无匹配「@${query}」的主机`;
    pop.appendChild(empty);
    showMentionPop(pop);
    syncMentionGlide(pop, false);
    return;
  }

  // 多机范围：首行提供 @全部主机（一次引用范围内所有主机），只在不带搜索词时出现。
  if (scopeHosts.length >= 2 && !q) {
    const all = doc.createElement('button');
    all.type = 'button';
    all.className = 'ai-mention-row all';
    all.setAttribute('role', 'option');
    all.setAttribute('aria-selected', 'false');
    const dot = doc.createElement('span');
    dot.className = 'dot';
    const nm = doc.createElement('span');
    nm.className = 'nm';
    nm.textContent = '全部主机';
    const meta = doc.createElement('span');
    meta.className = 'meta';
    meta.textContent = `${scopeHosts.length} 台`;
    all.appendChild(dot);
    all.appendChild(nm);
    all.appendChild(meta);
    all.addEventListener('mousedown', (e) => e.preventDefault());
    all.addEventListener('click', (e) => {
      e.stopPropagation();
      if (typeof mentionState.onInsertAll === 'function') {
        mentionState.onInsertAll(scopeHosts);
      } else {
        for (const h of scopeHosts) mentionState.onInsert?.(h);
      }
      closeMentionPop();
    });
    pop.appendChild(all);
  }

  filtered.forEach((h, idx) => {
    const row = doc.createElement('button');
    row.type = 'button';
    row.className = 'ai-mention-row' + (idx === mentionState.activeIndex ? ' active' : '');
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', idx === mentionState.activeIndex ? 'true' : 'false');
    row.dataset.hostKey = h.hostKey || h.hostId || '';

    const dot = doc.createElement('span');
    dot.className = 'dot' + (h.connected ? '' : ' off');
    const nm = doc.createElement('span');
    nm.className = 'nm';
    nm.textContent = h.name || h.hostKey;
    const meta = doc.createElement('span');
    meta.className = 'meta';
    meta.textContent = h.address || '';

    row.appendChild(dot);
    row.appendChild(nm);
    row.appendChild(meta);

    row.addEventListener('mousedown', (e) => {
      e.preventDefault();
    });
    row.addEventListener('click', (e) => {
      e.stopPropagation();
      mentionState.onInsert?.(h);
    });

    pop.appendChild(row);
  });

  showMentionPop(pop);
  syncMentionGlide(pop, true);
}

/// `@主机:/路径` 补全浮层：目录在前、文件在后；
/// 每行展示文件大小 / `目录` 标 / `读取时脱敏` 黄标 / `禁止引用` 红标。
export function renderPathPop({
  host = null, dirPath = '', entries = [], prefix = '',
  inScope = true, onPick = null, onAddScope = null,
} = {}) {
  const pop = $('#ai-mention-pop');
  if (!pop) return;
  const doc = pop.ownerDocument || (typeof document !== 'undefined' ? document : null);
  mentionState.open = true;
  mentionState.mode = 'path';
  mentionState.query = prefix;
  mentionState.activeIndex = 0;
  mentionState.onPick = onPick;

  const q = String(prefix || '').toLowerCase();
  const list = (Array.isArray(entries) ? entries : []).filter((e) => {
    if (!q) return true;
    return String(e.name || '').toLowerCase().startsWith(q);
  });
  const dirs = list.filter((e) => e.dir);
  const files = list.filter((e) => !e.dir);
  const ordered = [...dirs, ...files];
  mentionState.candidates = ordered;

  pop.replaceChildren?.();
  if (!pop.replaceChildren) pop.innerHTML = '';

  const hd = doc.createElement('div');
  hd.className = 'ai-mention-hd';
  hd.textContent = host
    ? `@${host.label}:${dirPath || '/'} · ${ordered.length} 项`
    : '未找到对应主机';
  pop.appendChild(hd);

  if (!ordered.length) {
    const empty = doc.createElement('div');
    empty.className = 'ai-mention-empty';
    empty.textContent = q ? `「${prefix}」下无匹配项` : '目录为空';
    pop.appendChild(empty);
  }

  const mkRow = (entry, idx) => {
    const row = doc.createElement('button');
    row.type = 'button';
    row.className = 'ai-mention-row ai-path-row' + (idx === mentionState.activeIndex ? ' active' : '');
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', idx === mentionState.activeIndex ? 'true' : 'false');
    row.dataset.path = entry.path || '';
    row.dataset.policy = entry.policy || 'allow';

    const ico = doc.createElement('span');
    ico.className = 'ai-path-ico';
    ico.textContent = entry.dir ? '▸' : '·';
    const nm = doc.createElement('span');
    nm.className = 'nm';
    nm.textContent = entry.dir ? `${entry.name}/` : entry.name;
    const meta = doc.createElement('span');
    meta.className = 'meta';
    if (entry.policy === 'deny') {
      meta.classList.add('deny');
      meta.textContent = '禁止引用';
    } else if (entry.policy === 'redact') {
      meta.classList.add('redact');
      meta.textContent = '读取时脱敏';
    } else if (entry.dir) {
      meta.textContent = '目录';
    } else {
      meta.textContent = formatChipSize(entry.size);
    }
    row.appendChild(ico);
    row.appendChild(nm);
    row.appendChild(meta);
    row.addEventListener('mousedown', (e) => e.preventDefault());
    row.addEventListener('click', (e) => {
      e.stopPropagation();
      mentionState.onPick?.(entry, { dirPath });
    });
    return row;
  };
  ordered.forEach((entry, idx) => pop.appendChild(mkRow(entry, idx)));

  // 范围外主机：显式扩权行（只保留单一 `+` 图标，文案里不再带 `+`）。
  if (host && !inScope) {
    const add = doc.createElement('button');
    add.type = 'button';
    add.className = 'ai-mention-row ai-path-add-scope';
    const plus = doc.createElement('span');
    plus.className = 'ai-path-plus';
    plus.textContent = '+';
    const nm = doc.createElement('span');
    nm.className = 'nm';
    nm.textContent = `将「${host.label}」加入本会话范围并引用`;
    add.appendChild(plus);
    add.appendChild(nm);
    add.title = '该主机不在当前会话范围内，不会自动扩大范围';
    add.addEventListener('mousedown', (e) => e.preventDefault());
    add.addEventListener('click', (e) => {
      e.stopPropagation();
      closeMentionPop();
      onAddScope?.(host);
    });
    pop.appendChild(add);
  }

  showMentionPop(pop);
  syncMentionGlide(pop, ordered.length > 0 || Boolean(host && !inScope));
}

/// 在 `@主机:/路径` 补全浮层里选中一项（键盘 Enter 与鼠标点击共用）：
/// - 目录：把触发词补成该目录并继续下钻（重新触发 sftp:list）
/// - 文件：触发词换成轻量路径 chip（只带路径/大小/脱敏策略，不读内容）
export function applyPathPickToComposer(entry, hit, el, { hostKey = '', hostName = '' } = {}) {
  const root = composerEl(el);
  if (!root || !entry || !hit?.textNode) return false;
  // chip + `:` 触发的补全：chip 本身就是 `@host` 的那半截，落定后不能留两颗 `@host`，
  // 目录下钻直接把 chip 换成 `@host:/path/` 文本，文件引用则换成文件 chip。
  const dropChip = () => { hit.chipEl?.remove?.(); };
  if (entry.dir) {
    dropChip();
    const ok = replaceTriggerWithText(hit, `@${hit.hostLabel}:${entry.path}/`, root);
    if (ok && typeof Event === 'function') {
      root.dispatchEvent(new Event('input', { bubbles: true }));
    }
    return ok;
  }
  dropChip();
  const ok = replaceTriggerWithText(hit, '', root);
  if (!ok) return false;
  insertComposerChip({
    kind: 'file',
    hostKey,
    hostName: hostName || hit.hostLabel,
    label: entry.name,
    path: entry.path,
    size: entry.size ?? null,
    policy: entry.policy || 'allow',
    redact: entry.policy === 'redact',
  }, root);
  return true;
}

/// 行首 `/` 斜杠指令浮层（复用同一个 `#ai-mention-pop`）。
export function renderSlashPop({ query = '', onPick = null, hit = null } = {}) {
  const pop = $('#ai-mention-pop');
  if (!pop) return;
  const doc = pop.ownerDocument || (typeof document !== 'undefined' ? document : null);
  const list = matchSlashCommands(query);
  mentionState.open = true;
  mentionState.mode = 'slash';
  mentionState.query = query;
  mentionState.activeIndex = 0;
  mentionState.slashHit = hit;
  mentionState.candidates = list;
  mentionState.onPick = onPick;

  pop.replaceChildren?.();
  if (!pop.replaceChildren) pop.innerHTML = '';

  const hd = doc.createElement('div');
  hd.className = 'ai-mention-hd';
  hd.textContent = '斜杠指令（↑↓ 选择 · Enter 执行/填入 · Esc 关闭）';
  pop.appendChild(hd);

  list.forEach((cmd, idx) => {
    const row = doc.createElement('button');
    row.type = 'button';
    row.className = 'ai-mention-row ai-slash-row' + (idx === mentionState.activeIndex ? ' active' : '');
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', idx === mentionState.activeIndex ? 'true' : 'false');
    row.dataset.slash = cmd.id;
    row.dataset.kind = cmd.kind === 'action' ? 'action' : 'template';
    const nm = doc.createElement('span');
    nm.className = 'nm';
    nm.textContent = cmd.name;
    const lbl = doc.createElement('span');
    lbl.className = 'ai-slash-label';
    lbl.textContent = cmd.label;
    const meta = doc.createElement('span');
    meta.className = 'meta';
    meta.textContent = cmd.hint;
    row.appendChild(nm);
    row.appendChild(lbl);
    row.appendChild(meta);
    row.addEventListener('mousedown', (e) => e.preventDefault());
    row.addEventListener('click', (e) => {
      e.stopPropagation();
      mentionState.onPick?.(cmd, { hit: mentionState.slashHit });
    });
    pop.appendChild(row);
  });

  showMentionPop(pop);
  syncMentionGlide(pop, list.length > 0);
}

function formatChipSize(size) {
  const n = Number(size);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}
