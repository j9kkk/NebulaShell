// contenteditable 草稿模型：段落/Chip DOM 序列化、纯文本与草稿 API、IME 组合态标记。
import { $ } from '../core.js';
import { icon } from '../../shared/icons.js';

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

/// IME composition 事件在外层装配，状态源仍归模型所有（组合态吞 Enter/@/斜杠）。
export function setComposerComposing(v) {
  isComposing = !!v;
}
