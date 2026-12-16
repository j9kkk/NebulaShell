// @ 触发检测、替换与 chip 插入、候选浮层开关/模式；浮层 DOM 渲染在 popovers.js。
import { $ } from '../core.js';
import { closeOverlay, openOverlay } from '../overlay-manager.js';
import { composerEl, createChipElement, insertComposerText, syncComposerState } from './draft.js';

export * from './draft.js';

// -------------------------------------------------------------
// P4：@ 触发检测、#ai-mention-pop 候选浮层与 chip 插入/灰化闭环
// -------------------------------------------------------------

export const mentionState = {
  open: false,
  mode: 'host', // host | path | slash
  query: '',
  activeIndex: 0,
  candidates: [],
  textNode: null,
  atOffset: -1,
  caretOffset: -1,
  slashHit: null,
  pathHit: null,
  onInsert: null,
  onInsertAll: null,
  onOpenScope: null,
  onPick: null,
};

/// 检测当前光标是否紧跟在一个合法的 `@[A-Za-z0-9_.-]*` 触发词后（F9）。
export function detectMentionAtCursor(el) {
  const root = composerEl(el);
  if (!root) return null;
  const doc = root.ownerDocument || (typeof document !== 'undefined' ? document : null);
  const win = doc?.defaultView || (typeof window !== 'undefined' ? window : null);

  let textNode = null;
  let caretOffset = -1;

  if (win && typeof win.getSelection === 'function') {
    const sel = win.getSelection();
    if (sel && sel.rangeCount > 0 && sel.isCollapsed) {
      const anchor = sel.anchorNode;
      if (anchor && root.contains?.(anchor)) {
        if (anchor.nodeType === 3) {
          textNode = anchor;
          caretOffset = sel.anchorOffset;
        } else if (anchor === root && root.childNodes?.length) {
          const idx = Math.min(sel.anchorOffset, root.childNodes.length) - 1;
          const child = root.childNodes[idx];
          if (child && child.nodeType === 3) {
            textNode = child;
            caretOffset = (child.nodeValue || '').length;
          }
        }
      }
    }
  }

  // Fallback（无 selection 或单测环境）：取最后一个文本节点末尾
  if (!textNode) {
    const kids = root.childNodes || root.children || [];
    for (let i = kids.length - 1; i >= 0; i--) {
      if (kids[i]?.nodeType === 3) {
        textNode = kids[i];
        caretOffset = (textNode.nodeValue || '').length;
        break;
      }
    }
  }

  if (!textNode) return null;
  const val = String(textNode.nodeValue ?? textNode.textContent ?? '');
  const before = val.slice(0, caretOffset);
  const atIdx = before.lastIndexOf('@');
  if (atIdx < 0) return null;

  // `@` 前一个字符若为 ASCII 单词字符（user@host），不触发
  if (atIdx > 0 && /[A-Za-z0-9_.-]/.test(before[atIdx - 1])) {
    return null;
  }

  const query = before.slice(atIdx + 1);
  // `@` 后若已出现空格或换行，说明走出了本次 @ 引用
  if (/[\s\n]/.test(query)) return null;

  return {
    textNode,
    atOffset: atIdx,
    caretOffset,
    query,
  };
}

/// 光标所在文本节点与偏移（无 selection 时退化到最后一个文本节点末尾，兼容单测）。
function caretInComposer(root) {
  const doc = root.ownerDocument || (typeof document !== 'undefined' ? document : null);
  const win = doc?.defaultView || (typeof window !== 'undefined' ? window : null);
  let textNode = null;
  let caretOffset = -1;
  if (win && typeof win.getSelection === 'function') {
    const sel = win.getSelection();
    if (sel && sel.rangeCount > 0 && sel.isCollapsed) {
      const anchor = sel.anchorNode;
      if (anchor && root.contains?.(anchor)) {
        if (anchor.nodeType === 3) {
          textNode = anchor;
          caretOffset = sel.anchorOffset;
        } else if (anchor === root && root.childNodes?.length) {
          const idx = Math.min(sel.anchorOffset, root.childNodes.length) - 1;
          const child = root.childNodes[idx];
          if (child && child.nodeType === 3) {
            textNode = child;
            caretOffset = (child.nodeValue || '').length;
          }
        }
      }
    }
  }
  if (!textNode) {
    const kids = root.childNodes || root.children || [];
    for (let i = kids.length - 1; i >= 0; i--) {
      if (kids[i]?.nodeType === 3) {
        textNode = kids[i];
        caretOffset = (textNode.nodeValue || '').length;
        break;
      }
    }
  }
  if (!textNode) return null;
  return { textNode, caretOffset, before: String(textNode.nodeValue ?? textNode.textContent ?? '').slice(0, caretOffset) };
}

/// 紧贴光标前方的主机 chip（chip 是 contenteditable=false 的原子节点，正则跨不过去）。
function precedingHostChip(textNode) {
  let prev = textNode?.previousSibling;
  while (prev && prev.nodeType === 3 && !String(prev.nodeValue || '').trim()) {
    prev = prev.previousSibling;
  }
  if (!prev || !prev.classList?.contains?.('ai-chip')) return null;
  const kind = prev.dataset?.kind || 'host';
  return kind === 'host' ? prev : null;
}

/// 检测 `@主机:/路径` 二段补全触发点。返回 `{ hostLabel, path, dir, prefix, atOffset, caretOffset }`。
/// `path` 为空串表示刚敲完冒号（列出根目录）。
/// 两种形态都认：手打的 `@host:/etc` 文本，以及「选中 @主机 chip 后紧接着敲 `:`」——
/// 后者在 DOM 里是 `[span.ai-chip, Text(":/etc")]`，从前驱 chip 取 hostLabel 继续下钻。
export function detectPathAtCursor(el) {
  const root = composerEl(el);
  if (!root) return null;
  const hit = caretInComposer(root);
  if (!hit) return null;
  const withPath = (hostLabel, path, extra = {}) => {
    const slash = path.lastIndexOf('/');
    const dir = slash >= 0 ? path.slice(0, slash + 1) : '';
    const prefix = slash >= 0 ? path.slice(slash + 1) : path;
    return { ...extra, hostLabel, path, dir, prefix };
  };
  const m = /@([^\s:@]{1,64}):([^\s]*)$/.exec(hit.before);
  if (m) {
    const atOffset = hit.caretOffset - m[0].length;
    if (atOffset > 0 && /[A-Za-z0-9_.-]/.test(hit.before[atOffset - 1])) return null;
    return {
      textNode: hit.textNode,
      atOffset,
      caretOffset: hit.caretOffset,
      ...withPath(m[1], m[2] || ''),
    };
  }
  const chip = precedingHostChip(hit.textNode);
  if (!chip) return null;
  const m2 = /^:[ \t]*([^\s]*)$/.exec(hit.before);
  if (!m2) return null;
  const hostLabel = chip.dataset?.hostLabel || String(chip.textContent || '').replace(/^@/, '');
  return {
    textNode: hit.textNode,
    atOffset: 0,
    caretOffset: hit.caretOffset,
    chipEl: chip,
    ...withPath(hostLabel, m2[1] || ''),
  };
}

/// 检测行首 `/` 斜杠指令触发点（只在行首第一个词、还没出现空格时触发）。
export function detectSlashAtCursor(el) {
  const root = composerEl(el);
  if (!root) return null;
  const hit = caretInComposer(root);
  if (!hit) return null;
  const m = /(^|\n)\/([A-Za-z]*)$/.exec(hit.before);
  if (!m) return null;
  const atOffset = hit.caretOffset - m[2].length - 1;
  return {
    textNode: hit.textNode,
    atOffset,
    caretOffset: hit.caretOffset,
    query: m[2],
  };
}

/// 把 `@host:/旧片段` 或 `/cmd` 的触发词替换成给定文本，并把光标放到文本末尾。
export function replaceTriggerWithText(hit, text, el) {
  const root = composerEl(el);
  if (!root || !hit?.textNode || hit.textNode.parentNode !== root) return false;
  const doc = root.ownerDocument || (typeof document !== 'undefined' ? document : null);
  const win = doc?.defaultView || (typeof window !== 'undefined' ? window : null);
  const raw = String(hit.textNode.nodeValue ?? hit.textNode.textContent ?? '');
  const prefix = raw.slice(0, hit.atOffset);
  const suffix = raw.slice(hit.caretOffset);
  const node = doc.createTextNode(prefix + text + suffix);
  root.replaceChild(node, hit.textNode);
  if (win && typeof win.getSelection === 'function' && doc.createRange) {
    try {
      const range = doc.createRange();
      const pos = prefix.length + text.length;
      range.setStart(node, pos);
      range.setEnd(node, pos);
      const sel = win.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    } catch { /* mock DOM */ }
  }
  syncComposerState(root);
  return true;
}

/// 选中斜杠指令：把模板填进输入框（不自动发送）。
export function applySlashTemplate(cmd, el, hitOverride = null) {
  const root = composerEl(el);
  if (!root || !cmd) return false;
  const hit = hitOverride || mentionState.slashHit || detectSlashAtCursor(root);
  const ok = hit ? replaceTriggerWithText(hit, cmd.template, root) : false;
  if (!ok) {
    insertComposerText(cmd.template, root);
  }
  closeMentionPop();
  syncComposerState(root);
  return true;
}

/// 选中动作型斜杠指令：清掉行首 `/...` 片段、收起浮层，交给调用方执行动作。
/// 不往输入框填任何文本 —— 动作指令没有可编辑的参数（如 `/compact`）。
export function applySlashAction(cmd, el, hitOverride = null) {
  const root = composerEl(el);
  if (!root || !cmd) return false;
  const hit = hitOverride || mentionState.slashHit || detectSlashAtCursor(root);
  if (hit) replaceTriggerWithText(hit, '', root);
  closeMentionPop();
  syncComposerState(root);
  return true;
}

/// 在当前 `@query` 位置替换为 `.ai-chip` 原子节点 + 尾随空格，并把光标放到空格后（F9 / F10）。
export function insertChipAtMention(host, el, hitOverride = null) {
  const root = composerEl(el);
  if (!root || !host) return false;
  const doc = root.ownerDocument || (typeof document !== 'undefined' ? document : null);
  const win = doc?.defaultView || (typeof window !== 'undefined' ? window : null);

  const hostKey = host.hostKey || host.hostId || host.id || host.name || '';
  const label = host.label || host.name || host.host || hostKey;
  const chip = createChipElement(doc, { hostKey, label, out: false });
  if (!chip) return false;

  const hit = hitOverride || (mentionState.textNode ? {
    textNode: mentionState.textNode,
    atOffset: mentionState.atOffset,
    caretOffset: mentionState.caretOffset,
  } : detectMentionAtCursor(root));

  if (hit && hit.textNode && hit.textNode.parentNode === root) {
    const raw = String(hit.textNode.nodeValue ?? hit.textNode.textContent ?? '');
    const prefix = raw.slice(0, hit.atOffset);
    const suffix = raw.slice(hit.caretOffset);
    const afterText = suffix.startsWith(' ') ? suffix : ' ' + suffix;
    const afterNode = doc.createTextNode(afterText);

    if (prefix) {
      hit.textNode.nodeValue = prefix;
      if (hit.textNode.nextSibling) {
        root.insertBefore(chip, hit.textNode.nextSibling);
      } else {
        root.appendChild(chip);
      }
    } else {
      root.insertBefore(chip, hit.textNode);
      root.removeChild(hit.textNode);
    }

    if (chip.nextSibling) {
      root.insertBefore(afterNode, chip.nextSibling);
    } else {
      root.appendChild(afterNode);
    }

    if (win && typeof win.getSelection === 'function' && doc?.createRange) {
      try {
        const range = doc.createRange();
        range.setStart(afterNode, 1);
        range.setEnd(afterNode, 1);
        const sel = win.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      } catch { /* ignore in mock DOM */ }
    }
  } else {
    root.appendChild(chip);
    if (doc?.createTextNode) {
      root.appendChild(doc.createTextNode(' '));
    }
  }

  closeMentionPop();
  syncComposerState(root);
  return true;
}

/// 关闭 `#ai-mention-pop` 浮层。
export function closeMentionPop() {
  mentionState.open = false;
  mentionState.mode = 'host';
  mentionState.candidates = [];
  mentionState.textNode = null;
  mentionState.atOffset = -1;
  mentionState.caretOffset = -1;
  mentionState.slashHit = null;
  mentionState.pathHit = null;
  mentionState.onPick = null;
  const pop = $('#ai-mention-pop');
  if (pop) {
    pop.classList.add('hidden');
  }
  closeOverlay('ai-mention-pop');
}

/// 当前浮层模式（host / path / slash），供测试与 Esc 语义断言。
export function mentionPopMode() {
  return mentionState.open ? mentionState.mode : null;
}

export function showMentionPop(pop) {
  pop.classList.remove('hidden');
  openOverlay({
    id: 'ai-mention-pop',
    kind: 'popover',
    group: 'floating',
    el: pop,
    triggers: () => [$('#ai-input')].filter(Boolean),
    close: () => {
      if (mentionState.open) closeMentionPop();
    },
  });
}

/// 当前 `@` 候选浮层是否打开。
export function isMentionPopOpen() {
  const pop = $('#ai-mention-pop');
  return !!(mentionState.open && pop && !pop.classList.contains('hidden'));
}
