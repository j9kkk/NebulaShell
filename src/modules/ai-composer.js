// AI 输入区门面：键盘导航、粘贴/IME/输入事件装配；草稿模型与三大浮层已拆到 ./ai-composer/*。
import { $ } from './core.js';
import { composerEl, insertComposerText, isComposerComposing, setComposerComposing, syncComposerState } from './ai-composer/draft.js';
import {
  mentionState, closeMentionPop, mentionPopMode, isMentionPopOpen, detectMentionAtCursor,
  detectPathAtCursor, detectSlashAtCursor, insertChipAtMention, applySlashTemplate, applySlashAction,
} from './ai-composer/model.js';
import { renderMentionPop, renderPathPop, renderSlashPop } from './ai-composer/popovers.js';

export * from './ai-composer/model.js';
export * from './ai-composer/popovers.js';

/// 处理 `#ai-mention-pop` 打开时的键盘导航（↑ / ↓ / Enter / Tab / Escape）及 Backspace 整颗删除 chip。
export function handleComposerKeydown(e, el) {
  const root = composerEl(el);
  if (!root || !e) return false;

  if (isMentionPopOpen()) {
    const len = mentionState.candidates.length;
    if (e.key === 'ArrowDown' || e.key === 'Down') {
      if (len > 0) {
        e.preventDefault();
        mentionState.activeIndex = (mentionState.activeIndex + 1) % len;
        updateMentionActiveRow();
        return true;
      }
    }
    if (e.key === 'ArrowUp' || e.key === 'Up') {
      if (len > 0) {
        e.preventDefault();
        mentionState.activeIndex = (mentionState.activeIndex - 1 + len) % len;
        updateMentionActiveRow();
        return true;
      }
    }
    if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey) {
      if (len > 0) {
        e.preventDefault();
        const chosen = mentionState.candidates[mentionState.activeIndex] || mentionState.candidates[0];
        if (chosen) {
          if (typeof mentionState.onPick === 'function') mentionState.onPick(chosen);
          else mentionState.onInsert?.(chosen);
          return true;
        }
      } else {
        closeMentionPop();
        return false;
      }
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation?.();
      closeMentionPop();
      return true;
    }
  }

  // Backspace 紧贴 `.ai-chip` 右侧时整颗删除 chip（F10）
  if (e.key === 'Backspace' && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
    const doc = root.ownerDocument || (typeof document !== 'undefined' ? document : null);
    const win = doc?.defaultView || (typeof window !== 'undefined' ? window : null);
    if (win && typeof win.getSelection === 'function') {
      const sel = win.getSelection();
      if (sel && sel.rangeCount > 0 && sel.isCollapsed) {
        const anchor = sel.anchorNode;
        const offset = sel.anchorOffset;
        let prevChip = null;
        if (anchor && anchor.nodeType === 3 && offset === 0) {
          const prev = anchor.previousSibling;
          if (prev && prev.classList?.contains?.('ai-chip')) prevChip = prev;
        } else if (anchor === root && offset > 0) {
          const prev = root.childNodes[offset - 1];
          if (prev && prev.classList?.contains?.('ai-chip')) prevChip = prev;
        }
        if (prevChip) {
          e.preventDefault();
          prevChip.remove();
          syncComposerState(root);
          root.dispatchEvent?.(new Event('input', { bubbles: true }));
          return true;
        }
      }
    }
  }

  return false;
}

function updateMentionActiveRow() {
  const pop = $('#ai-mention-pop');
  if (!pop || !pop.querySelectorAll) return;
  // 「@全部主机」是额外首行，不参与 ↑/↓ 候选索引
  const rows = [...pop.querySelectorAll('.ai-mention-row')].filter((r) => !r.classList.contains('all'));
  rows.forEach((r, idx) => {
    const on = idx === mentionState.activeIndex;
    r.classList.toggle('active', on);
    r.setAttribute('aria-selected', on ? 'true' : 'false');
  });
}

/// 绑定 contenteditable 编辑器的基础事件（input / composition / paste）。
/// P1 起额外支持三种浮层：`@主机`、`@主机:/路径` 实时补全、行首 `/` 斜杠指令。
export function bindComposerEvents(el, {
  onInput, getScopeHosts, onOpenScope,
  getHostByLabel, loadPathRows, pickPathEntry, addScopeForHost,
  onSlashAction,
} = {}) {
  const root = composerEl(el);
  if (!root || root._composerBound) return;
  root._composerBound = true;

  syncComposerState(root);
  let pathSeq = 0;

  const checkPath = async (hit) => {
    if (!hit || typeof getHostByLabel !== 'function' || typeof loadPathRows !== 'function') return false;
    const found = getHostByLabel(hit.hostLabel);
    if (!found) return false;
    // 主库里的主机只有 name/host 字段，补全浮层与扩权行统一按 label 取展示名。
    const host = found.label
      ? found
      : { ...found, label: found.name || found.hostKey || found.host || hit.hostLabel };
    const seq = ++pathSeq;
    let payload = null;
    try {
      payload = await loadPathRows(host, hit.dir || '');
    } catch {
      payload = null;
    }
    if (seq !== pathSeq) return true;
    if (!payload) {
      // 主机未连接时不开浮层：保留手打路径，发送前仍会走路径守卫。
      if (isMentionPopOpen() && mentionPopMode() === 'path') closeMentionPop();
      return true;
    }
    renderPathPop({
      host,
      dirPath: payload.dir || hit.dir || '',
      entries: payload.entries || [],
      prefix: hit.prefix || '',
      inScope: payload.inScope !== false,
      // 契约：范围外的显式扩权行是「加入本会话范围并引用」——加完范围要把该主机
      // 直接换成一枚 @chip 落在草稿里，否则用户点完还得自己再打一遍 @主机。
      onAddScope: (h) => {
        // 扩权先落地（含禁止 AI 主机拦截），失败就不插 chip，避免出现「已引用但不在范围」的死草稿。
        Promise.resolve(addScopeForHost?.(h)).then((ok) => {
          if (ok === false) return;
          insertChipAtMention(h, root, hit);
          onInput?.();
        });
      },
      onPick: (entry, ctx) => {
        pickPathEntry?.(entry, { ...ctx, host, hit });
      },
    });
    return true;
  };

  const checkMention = () => {
    if (isComposerComposing()) return;
    // 冒号后的空格自动吞掉（`@host:  /etc` → `@host:/etc`）
    trimPathSpaces(root);
    const slashHit = detectSlashAtCursor(root);
    if (slashHit) {
      renderSlashPop({
        query: slashHit.query,
        hit: slashHit,
        onPick: (cmd, ctx) => {
          // 动作型指令(如 /compact)选中即执行:清掉 `/...` 片段,不填模板。
          if (cmd?.kind === 'action') {
            applySlashAction(cmd, root, ctx?.hit || slashHit);
            onInput?.();
            onSlashAction?.(cmd);
            return;
          }
          applySlashTemplate(cmd, root, ctx?.hit || slashHit);
          onInput?.();
        },
      });
      return;
    }
    const pathHit = detectPathAtCursor(root);
    if (pathHit) {
      checkPath(pathHit);
      return;
    }
    if (typeof getScopeHosts !== 'function') return;
    const hit = detectMentionAtCursor(root);
    if (!hit) {
      if (isMentionPopOpen()) closeMentionPop();
      return;
    }
    mentionState.textNode = hit.textNode;
    mentionState.atOffset = hit.atOffset;
    mentionState.caretOffset = hit.caretOffset;
    const scopeHosts = getScopeHosts() || [];
    renderMentionPop({
      scopeHosts,
      query: hit.query,
      onSelect: (h) => {
        insertChipAtMention(h, root, hit);
        onInput?.();
      },
      onSelectAll: (hosts) => {
        // 第一台替换当前 @ 片段，其余依次追加为独立 chip。
        (hosts || []).forEach((h, i) => insertChipAtMention(h, root, i === 0 ? hit : null));
        onInput?.();
      },
      onOpenScope,
    });
  };

  root.addEventListener('compositionstart', () => {
    setComposerComposing(true);
    // 组合起手就藏占位语:IME 预编辑文本在首个 input 之前就已在编辑器里,
    // 只靠 data-empty 切换会有一帧「预编辑文字压在提示语上」的重影。
    if (root.dataset) root.dataset.composing = '1';
    root.setAttribute?.('data-composing', '1');
  });
  root.addEventListener('compositionend', () => {
    setComposerComposing(false);
    if (root.dataset) delete root.dataset.composing;
    root.removeAttribute?.('data-composing');
    syncComposerState(root);
    checkMention();
    onInput?.();
  });
  root.addEventListener('input', () => {
    syncComposerState(root);
    checkMention();
    onInput?.();
  });
  root.addEventListener('click', () => {
    checkMention();
  });
  root.addEventListener('paste', (e) => {
    const text = e.clipboardData?.getData?.('text/plain');
    if (typeof text === 'string') {
      e.preventDefault?.();
      insertComposerText(text, root);
      closeMentionPop();
      onInput?.();
    }
  });
}

/// 把 `@host:` 后面多余的空格删掉（只作用于最后一个文本节点）。
/// 另外处理「@主机 chip + 空格 + :」：chip 是原子节点，冒号落在它后面的文本节点里
/// （`" :"`），这里把 chip 与冒号之间的空格吃掉，让 detectPathAtCursor 能接上二段补全。
function trimPathSpaces(root) {
  const kids = root.childNodes || root.children || [];
  for (let i = kids.length - 1; i >= 0; i--) {
    const node = kids[i];
    if (!node) continue;
    if (node.nodeType !== 3) return;
    const raw = String(node.nodeValue ?? '');
    if (!raw) return;
    const m = /(@[^\s:@]{1,64}:)[ \t]+$/.exec(raw);
    if (m) {
      rewriteTextKeepingCaret(root, node, raw.slice(0, m.index) + m[1]);
      return;
    }
    const prev = node.previousSibling;
    if (prev?.classList?.contains?.('ai-chip')) {
      const lead = /^[ \t]+:/.exec(raw);
      if (lead) {
        rewriteTextKeepingCaret(root, node, raw.slice(lead[0].length - 1).replace(/^:[ \t]+/, ':'));
      }
    }
    return;
  }
}

/// 改写 `Text.nodeValue` 后把 Selection caret 恢复到同一逻辑位置。
/// 真实 Chromium 里直接赋值 `nodeValue` 会把 selection 坍缩到节点偏移 0（而不是保留
/// 原 offset），随后 detectPathAtCursor 读到空前缀、二段补全浮层直接失效、继续输入
/// 还会倒插在 `:` 前面。被删掉的字符都位于 caret 之前，因此按长度差回推即可。
function rewriteTextKeepingCaret(root, node, next) {
  const value = String(next ?? '');
  const before = String(node.nodeValue ?? '');
  if (before === value) return;
  const doc = root.ownerDocument || (typeof document !== 'undefined' ? document : null);
  const win = doc?.defaultView || (typeof window !== 'undefined' ? window : null);
  let caret = -1;
  if (win && typeof win.getSelection === 'function') {
    const sel = win.getSelection();
    if (sel && sel.rangeCount > 0 && sel.isCollapsed && sel.anchorNode === node) {
      caret = sel.anchorOffset;
    }
  }
  node.nodeValue = value;
  if (caret < 0) return;
  const nextCaret = Math.max(0, Math.min(value.length, caret - Math.max(0, before.length - value.length)));
  if (win && doc?.createRange) {
    try {
      const range = doc.createRange();
      range.setStart(node, nextCaret);
      range.setEnd(node, nextCaret);
      const sel = win.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    } catch { /* mock DOM：无 Range 实现时忽略 */ }
  }
  syncComposerState(root);
}
