// AI 输入区富文本编辑器（contenteditable="true"）
// P3：替代 <textarea id="ai-input">，提供纯文本 / 分段读写、data-empty 占位符同步、
//     纯文本粘贴、IME 组合输入守卫与高度自适应（52px–132px）。
// P4：在此之上扩展内联 @主机 chip（.ai-chip）与 @ 候选浮层（#ai-mention-pop）。

import { $ } from './core.js';
import { closeOverlay, openOverlay } from './overlay-manager.js';
import { matchSlashCommands } from '../shared/ai-slash.js';
import { icon } from '../shared/icons.js';

let isComposing = false;

/// 获取编辑器 DOM 节点（支持传入节点或默认查 #ai-input）。
export function composerEl(el) {
  return el || $('#ai-input');
}

/// 将 DOM 树解析为段列表：[{ type: 'text', text } | { type: 'chip', hostKey, label, out }]。
/// 兼容旧测试环境中直接对 el.value 赋值的场景。
export function getComposerSegs(el) {
  const root = composerEl(el);
  if (!root) return [];

  const children = root.childNodes || root.children || [];
  if (children.length === 0) {
    const raw = typeof root.value === 'string' && root.value.length > 0
      ? root.value
      : (root.textContent || '');
    return raw ? [{ type: 'text', text: String(raw).replace(/\u00a0/g, ' ') }] : [];
  }

  const segs = [];
  const pushText = (str) => {
    if (!str) return;
    const norm = String(str).replace(/\u00a0/g, ' ');
    if (!norm) return;
    const last = segs[segs.length - 1];
    if (last && last.type === 'text') {
      last.text += norm;
    } else {
      segs.push({ type: 'text', text: norm });
    }
  };

  const walk = (node, indexInParent = 0) => {
    if (!node) return;
    const nodeType = node.nodeType;
    if (nodeType === 3) {
      pushText(node.nodeValue ?? node.textContent ?? '');
      return;
    }
    const tag = String(node.tagName || '').toUpperCase();
    if (node.classList?.contains?.('ai-chip') || node.dataset?.hostKey) {
      const hostKey = node.dataset?.hostKey || node.getAttribute?.('data-host-key') || '';
      const rawLabel = (node.textContent || '').trim().replace(/^@/, '');
      const label = node.dataset?.hostLabel || node.dataset?.label || rawLabel || hostKey;
      const out = node.dataset?.out === 'true' || node.getAttribute?.('data-out') === 'true';
      segs.push({
        type: 'chip',
        hostKey,
        label,
        out,
        kind: node.dataset?.kind || 'host',
        hostName: node.dataset?.hostName || label,
        path: node.dataset?.path || '',
        size: node.dataset?.size ? Number(node.dataset.size) : null,
        redact: node.dataset?.redact === 'true',
        policy: node.dataset?.policy || 'allow',
        text: node.dataset?.text || '',
      });
      return;
    }
    if (tag === 'BR') {
      // contenteditable 末尾占位的 <br> 不计入换行
      const parent = node.parentNode;
      const pKids = parent ? (parent.childNodes || parent.children || []) : [];
      const isTrailingOnlyBr = pKids.length === 1 || (indexInParent === pKids.length - 1 && tag === 'BR' && !node._fromShiftEnter);
      if (!isTrailingOnlyBr || pKids.length > 1) {
        pushText('\n');
      }
      return;
    }
    const isBlock = tag === 'DIV' || tag === 'P';
    if (isBlock && segs.length > 0) {
      const last = segs[segs.length - 1];
      if (!last || last.type !== 'text' || !last.text.endsWith('\n')) {
        pushText('\n');
      }
    }
    const kids = node.childNodes || node.children || [];
    if (kids.length > 0) {
      for (let i = 0; i < kids.length; i++) {
        walk(kids[i], i);
      }
    } else if (node.textContent) {
      pushText(node.textContent);
    }
  };

  for (let i = 0; i < children.length; i++) {
    walk(children[i], i);
  }
  return segs;
}

/// chip 的纯文本序列化（发给模型 / 复制 / 草稿镜像共用一套口径）：
/// - 主机 chip → `@主机名`
/// - 文件/目录 chip → `@主机:/路径`（只传路径与元信息锚点，AI 需要时自己调只读工具）
/// - 终端选区 chip → 围栏代码块（用户已显式引用，正文要带上）
/// - 指标快照 chip → `[指标快照] CPU …`
export function chipPlainText(seg) {
  if (!seg || seg.type !== 'chip') return '';
  const kind = seg.kind || 'host';
  if (kind === 'file' || kind === 'dir') {
    const host = seg.hostName || seg.label || seg.hostKey || '';
    return `@${host}:${seg.path || ''}`;
  }
  if (kind === 'term') {
    return `> 终端选区：\n\`\`\`\n${seg.text || ''}\n\`\`\``;
  }
  if (kind === 'snap') {
    return `[指标快照] ${seg.text || seg.label || ''}`;
  }
  return `@${seg.label}`;
}

/// 序列化为纯文本（chip 按上面口径展开），用于发送给模型、计算 token 与复制。
export function getComposerText(el) {
  const root = composerEl(el);
  if (!root) return '';
  const segs = getComposerSegs(root);
  if (segs.length === 0) return '';
  return segs
    .map((s) => (s.type === 'chip' ? chipPlainText(s) : s.text))
    .join('');
}

/// 提取当前编辑器内所有合法的内联 chip 主机键列表（去重，按出现序）。
/// 范围外手打的 `@foo` 纯文本不会成为 `.ai-chip` 节点，因此不会出现在此列表中（F11）。
export function getComposerMentions(el, { includeOut = false } = {}) {
  const segs = getComposerSegs(el);
  const out = [];
  const seen = new Set();
  for (const s of segs) {
    if (s.type !== 'chip' || !s.hostKey) continue;
    if (!includeOut && s.out) continue;
    if (!seen.has(s.hostKey)) {
      seen.add(s.hostKey);
      out.push(s.hostKey);
    }
  }
  return out;
}

/// 读取当前编辑器内的全部 chip 详情（含是否已失效 out）。
export function getComposerChips(el) {
  return getComposerSegs(el).filter((s) => s.type === 'chip');
}

/// 创建单个内联 chip DOM 节点（contenteditable="false" 原子节点）。
/// 除主机 chip 外还支持 file / dir / term / snap 四种轻量引用：
/// 文字只显示短标签，完整路径/正文/元信息挂在 dataset 上（UI 紧凑、序列化不缺信息）。
export function createChipElement(doc, spec = {}) {
  const d = doc || (typeof document !== 'undefined' ? document : null);
  const span = d ? d.createElement('span') : null;
  if (!span) return null;
  const {
    hostKey, label, out = false, kind = 'host', hostName = '', path = '',
    size = null, redact = false, policy = 'allow', text = '',
  } = spec;
  span.className = 'ai-chip';
  if (kind !== 'host') span.classList.add?.(`ai-chip-${kind}`);
  span.setAttribute('contenteditable', 'false');
  span.dataset.hostKey = String(hostKey || '');
  span.dataset.hostLabel = String(label || hostKey || '');
  span.dataset.kind = kind;
  if (hostName) span.dataset.hostName = String(hostName);
  if (path) {
    span.dataset.path = String(path);
    span.title = String(path);
  }
  if (size != null) span.dataset.size = String(size);
  if (redact) {
    span.dataset.redact = 'true';
    span.dataset.policy = 'redact';
  }
  if (policy && policy !== 'allow') span.dataset.policy = policy;
  if (text) span.dataset.text = String(text);
  if (out) {
    span.dataset.out = 'true';
    span.setAttribute('data-out', 'true');
  }
  // 文字：主机 `@name`；文件/目录只显示名字（路径进 title）；终端选区/快照显示摘要。
  let face = `@${label || hostKey}`;
  if (kind === 'file' || kind === 'dir') {
    const base = String(path || label || '').split('/').filter(Boolean).pop() || label || hostKey;
    face = `${kind === 'dir' ? '▸ ' : ''}${base}`;
  } else if (kind === 'term') {
    face = String(label || '终端选区');
  } else if (kind === 'snap') {
    face = String(label || text || '指标快照');
  }
  span.textContent = face;
  // Redact 档（.env / 凭据配置）：琥珀色盾牌 + 「读取时脱敏」，让用户在草稿里
  // 一眼看出这枚引用发出去的是路径，内容会被守卫在读取时打码。
  if (redact) {
    const shield = d.createElement('span');
    shield.className = 'ai-chip-shield';
    shield.setAttribute('aria-hidden', 'true');
    shield.innerHTML = icon('shield', { size: 10 });
    span.insertBefore(shield, span.firstChild);
    span.title = path ? `${path} · 读取时脱敏` : '读取时脱敏';
  }
  return span;
}

/// 同步 data-empty 属性与自适应高度。
export function syncComposerState(el) {
  const root = composerEl(el);
  if (!root) return;
  const segs = getComposerSegs(root);
  const hasContent = segs.some((s) => s.type === 'chip' || (s.type === 'text' && s.text.length > 0));
  if (root.dataset) {
    root.dataset.empty = hasContent ? '0' : '1';
  }
  if (root.setAttribute) {
    root.setAttribute('data-empty', hasContent ? '0' : '1');
  }
  // 同步镜像到 root.value，兼容旧读取点
  const plain = segs.map((s) => (s.type === 'chip' ? chipPlainText(s) : s.text)).join('');
  root.value = plain;
}

/// 用段列表或纯文本/草稿对象重绘编辑器内容（F21）。
/// draft 支持：string | { text, segs, mentions } | Array<seg>
export function setComposerSegs(draft, el) {
  const root = composerEl(el);
  if (!root) return;
  const doc = root.ownerDocument || (typeof document !== 'undefined' ? document : null);

  let segs = [];
  if (Array.isArray(draft)) {
    segs = draft;
  } else if (draft && typeof draft === 'object') {
    if (Array.isArray(draft.segs)) {
      segs = draft.segs;
    } else if (typeof draft.text === 'string' && draft.text) {
      segs = [{ type: 'text', text: draft.text }];
    }
  } else if (typeof draft === 'string' && draft.length > 0) {
    segs = [{ type: 'text', text: draft }];
  }

  if (typeof root.replaceChildren === 'function') {
    root.replaceChildren();
  } else {
    root.innerHTML = '';
    if (Array.isArray(root.children)) root.children.length = 0;
  }
  root.value = '';
  // 重绘草稿(切线程 / 清空)时兜底清掉组合态:compositionend 若被跳帧吞掉,
  // 只清 DOM 会让 JS 状态源 isComposing 永久卡在 true(Enter 发送与 @/斜杠补全被吞),
  // 必须连同 DOM 标记一起复位。
  isComposing = false;
  if (root.dataset) delete root.dataset.composing;
  root.removeAttribute?.('data-composing');

  for (const s of segs) {
    if (!s) continue;
    if (s.type === 'chip') {
      const chip = createChipElement(doc, s);
      if (chip) root.appendChild(chip);
    } else if (s.type === 'text' && s.text) {
      if (doc && typeof doc.createTextNode === 'function') {
        root.appendChild(doc.createTextNode(s.text));
      } else if (doc && typeof doc.createElement === 'function') {
        const span = doc.createElement('span');
        span.textContent = s.text;
        root.appendChild(span);
      } else {
        root.textContent = (root.textContent || '') + s.text;
      }
    }
  }

  syncComposerState(root);
}

/// 设置纯文本内容（清空现有 chip）。
export function setComposerText(text, el) {
  setComposerSegs(typeof text === 'string' ? text : String(text ?? ''), el);
}

/// 清空编辑器内容并恢复空态占位符。
export function clearComposer(el) {
  setComposerSegs([], el);
}

/// 读取可持久化的草稿结构（若只含纯文本则返回字符串，含 chip 则返回 { text, segs, mentions }）。
export function getComposerDraft(el) {
  const segs = getComposerSegs(el);
  if (segs.length === 0) return '';
  const hasChip = segs.some((s) => s.type === 'chip');
  const text = segs.map((s) => (s.type === 'chip' ? chipPlainText(s) : s.text)).join('');
  if (!hasChip) return text;
  return {
    text,
    segs,
    mentions: getComposerMentions(el, { includeOut: true }),
  };
}

/// 在当前光标处插入纯文本（用于粘贴 text/plain 或快捷插入）。
export function insertComposerText(text, el) {
  const root = composerEl(el);
  if (!root || !text) return;
  const clean = String(text).replace(/\r\n?/g, '\n');
  const doc = root.ownerDocument || (typeof document !== 'undefined' ? document : null);
  const win = doc?.defaultView || (typeof window !== 'undefined' ? window : null);

  if (win && typeof win.getSelection === 'function' && doc?.createTextNode) {
    const sel = win.getSelection();
    if (sel && sel.rangeCount > 0 && root.contains?.(sel.anchorNode)) {
      const range = sel.getRangeAt(0);
      range.deleteContents();
      const node = doc.createTextNode(clean);
      range.insertNode(node);
      range.setStartAfter(node);
      range.setEndAfter(node);
      sel.removeAllRanges();
      sel.addRange(range);
      syncComposerState(root);
      return;
    }
  }

  // 无活动选区时追加到末尾
  if (doc && typeof doc.createTextNode === 'function') {
    root.appendChild(doc.createTextNode(clean));
  } else {
    const prev = getComposerText(root);
    setComposerText(prev + clean, root);
    return;
  }
  syncComposerState(root);
}

/// 当 thread.scope 变化时，实时更新编辑器内已有 chip 的 data-out 状态（F13 / F25）：
/// 不在 scope 内的 chip 标 data-out="true"（灰化+删除线），重新加回 scope 后恢复正常。
/// 只有绑定主机权限语义的 chip（host / file / dir）参与 scope 校验：
/// 终端选区与指标快照不属于任何主机范围，用主机 scope 去判它们只会把合法草稿锁死。
export function refreshComposerChipsScope(scope = [], el) {
  const root = composerEl(el);
  if (!root || !root.querySelectorAll) return { outCount: 0, outLabels: [] };
  const set = new Set(Array.isArray(scope) ? scope : []);
  const chips = root.querySelectorAll('.ai-chip');
  let outCount = 0;
  const outLabels = [];
  for (const chip of chips) {
    const kind = chip.dataset?.kind || 'host';
    const key = chip.dataset?.hostKey || chip.getAttribute?.('data-host-key') || '';
    const isOut = (kind === 'host' || kind === 'file' || kind === 'dir') && !!key && !set.has(key);
    if (isOut) {
      chip.dataset.out = 'true';
      chip.setAttribute?.('data-out', 'true');
      outCount++;
      // 提示条要指名「哪台主机」：hostLabel 是文件名（nginx.conf），hostName 才是主机名。
      outLabels.push(chip.dataset?.hostName || chip.dataset?.hostLabel || key);
    } else {
      delete chip.dataset.out;
      chip.removeAttribute?.('data-out');
    }
  }
  syncComposerState(root);
  return { outCount, outLabels };
}

/// 移除编辑器内所有失效（data-out="true"）的 chip。
export function removeOutChips(el) {
  const root = composerEl(el);
  if (!root || !root.querySelectorAll) return 0;
  const chips = [...root.querySelectorAll('.ai-chip[data-out="true"]')];
  for (const c of chips) c.remove();
  syncComposerState(root);
  return chips.length;
}

// -------------------------------------------------------------
// P1 · 轻量引用：主机文件/目录、终端选区、监控指标快照
// 只插入 chip（路径 + 元信息），发送前绝不预读远程文件内容。
// -------------------------------------------------------------

/// 在光标处插入一颗引用 chip（尾部补一个空格，便于继续输入追问）。
export function insertComposerChip(spec, el) {
  const root = composerEl(el);
  if (!root) return null;
  const doc = root.ownerDocument || (typeof document !== 'undefined' ? document : null);
  const chip = createChipElement(doc, spec);
  if (!chip) return null;
  const win = doc?.defaultView || (typeof window !== 'undefined' ? window : null);
  const sel = win && typeof win.getSelection === 'function' ? win.getSelection() : null;
  const inRoot = sel && sel.rangeCount > 0 && root.contains?.(sel.anchorNode);
  if (inRoot) {
    const range = sel.getRangeAt(0);
    range.deleteContents();
    range.insertNode(chip);
    const space = doc.createTextNode(' ');
    if (chip.nextSibling) root.insertBefore(space, chip.nextSibling);
    else root.appendChild(space);
    const after = doc.createRange();
    after.setStart(space, 1);
    after.setEnd(space, 1);
    sel.removeAllRanges();
    sel.addRange(after);
  } else {
    root.appendChild(chip);
    if (doc?.createTextNode) root.appendChild(doc.createTextNode(' '));
  }
  syncComposerState(root);
  return chip;
}

/// 批量引用（SFTP 右键 / 拖拽落点）：Deny 直接拦下不插入。
/// 返回 { added: spec[], denied: spec[] }；越界主机的 chip 先按正常态插入，
/// 由 ai.js 在事件回执里统一置 data-out 并弹 #ai-chip-warn 二选一。
export function referencePathsToComposer(specs, el) {
  const root = composerEl(el);
  const added = [];
  const denied = [];
  if (!root) return { added, denied };
  for (const spec of Array.isArray(specs) ? specs : []) {
    if (!spec) continue;
    if (spec.policy === 'deny') {
      denied.push(spec);
      continue;
    }
    insertComposerChip({
      kind: spec.kind === 'dir' ? 'dir' : 'file',
      hostKey: spec.hostKey || '',
      hostName: spec.hostName || spec.label || '',
      label: spec.label || String(spec.path || '').split('/').filter(Boolean).pop() || '',
      path: spec.path || '',
      size: spec.size ?? null,
      redact: !!spec.redact || spec.policy === 'redact',
      policy: spec.policy || 'allow',
    }, root);
    added.push(spec);
  }
  return { added, denied };
}

/// 终端选区 → 可折叠 chip `>_ 终端选区 · N 行`（不自动发送，用户还能补追问）。
export function referenceTerminalSelection(text, { hostKey = '', hostName = '', el } = {}) {
  const body = String(text || '');
  if (!body.trim()) return null;
  const lines = body.split('\n').length;
  return insertComposerChip({
    kind: 'term',
    hostKey,
    hostName,
    label: `>_ 终端选区 · ${lines} 行`,
    text: body,
  }, el);
}

/// 监控指标快照 → 轻量 chip（CPU/内存峰值均值摘要）。
export function referenceMetricsSnapshot({ label, text, hostKey = '', hostName = '', el } = {}) {
  if (!text) return null;
  return insertComposerChip({
    kind: 'snap',
    hostKey,
    hostName,
    label: label || text,
    text,
  }, el);
}

/// 当前是否处于 IME 组合输入中。
export function isComposerComposing() {
  return isComposing;
}

// -------------------------------------------------------------
// P4：@ 触发检测、#ai-mention-pop 候选浮层与 chip 插入/灰化闭环
// -------------------------------------------------------------

let mentionState = {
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
function replaceTriggerWithText(hit, text, el) {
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

function showMentionPop(pop) {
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
    return;
  }

  if (filtered.length === 0) {
    const empty = doc.createElement('div');
    empty.className = 'ai-mention-empty';
    empty.textContent = `范围内无匹配「@${query}」的主机`;
    pop.appendChild(empty);
    showMentionPop(pop);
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
}

function formatChipSize(size) {
  const n = Number(size);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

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
    if (isComposing) return;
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
    isComposing = true;
    // 组合起手就藏占位语:IME 预编辑文本在首个 input 之前就已在编辑器里,
    // 只靠 data-empty 切换会有一帧「预编辑文字压在提示语上」的重影。
    if (root.dataset) root.dataset.composing = '1';
    root.setAttribute?.('data-composing', '1');
  });
  root.addEventListener('compositionend', () => {
    isComposing = false;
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
