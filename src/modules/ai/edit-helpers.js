// 用户气泡编辑/重发/重新生成的纯计算与双轨匹配辅助（无 DOM 副作用、零循环依赖）。
import { SUMMARY_PREFIX } from '../../shared/ai-compact.js';
import { hostKeyOf, hostLabelOf } from '../../shared/ai-target-state.js';
import { threadEntriesOf } from '../../shared/ai-thread-store.js';

function dedupeMentionItems(items) {
  const out = [];
  const seen = new Set();
  for (const m of Array.isArray(items) ? items : []) {
    const hostKey = String(m?.hostKey || m?.key || '').trim();
    const label = String(m?.label || m?.name || hostKey).trim();
    if (!hostKey && !label) continue;
    const id = (hostKey || label).toLowerCase();
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ hostKey: hostKey || label, label: label || hostKey });
  }
  return out;
}

export function explainPromptOf(text) {
  return `请解释以下终端输出，指出关键信息、潜在问题与建议：\n\`\`\`\n${text}\n\`\`\``;
}

export function isSummaryHistoryMsg(m) {
  return m?.role === 'user' && typeof m.content === 'string' && m.content.startsWith(SUMMARY_PREFIX);
}

export function isUserTimelineEntry(e) {
  return !!e && (e.kind === 'message' || e.kind === 'text') && e.role !== 'assistant';
}

export function historyMatchesTurnContent(msg, rawText) {
  const c = String(msg?.content || '');
  return c === rawText || c === explainPromptOf(rawText);
}

const MENTION_BOUNDARY_RE = /^$|[\s:@/，。；;、,）)\]}!?！？.]/;

/// 在正文中按「最长主机名优先」匹配所有 `@主机名`（支持含空格的多词主机名如 `@Ops Server`）。
function findAtHostCandidates(text, candidates) {
  const str = String(text || '');
  if (!str || !candidates.length) return [];
  const lowerStr = str.toLowerCase();
  const sorted = [...candidates]
    .filter((c) => c && c.pattern)
    .sort((a, b) => b.pattern.length - a.pattern.length);
  const hits = [];
  const re = /(?:^|[\s(（[【,，。；;、])@/g;
  let m;
  while ((m = re.exec(str))) {
    const start = m.index + m[0].length;
    const rest = lowerStr.slice(start);
    const matched = sorted.find((cand) => {
      if (!rest.startsWith(cand.lower)) return false;
      const after = str.slice(start + cand.pattern.length, start + cand.pattern.length + 1);
      return MENTION_BOUNDARY_RE.test(after);
    });
    if (matched) hits.push(matched);
  }
  return hits;
}

function buildHostCandidates(origMentions, hosts) {
  const out = [];
  const add = (pattern, hostKey, label) => {
    const clean = String(pattern || '').replace(/^@/, '').trim();
    if (!clean) return;
    out.push({ pattern: clean, lower: clean.toLowerCase(), hostKey, label });
  };
  for (const m of Array.isArray(origMentions) ? origMentions : []) {
    if (!m) continue;
    const hk = String(m.hostKey || '').trim();
    const lbl = String(m.label || hk).trim();
    add(lbl, hk || lbl, lbl);
    if (hk && hk !== lbl) add(hk, hk, lbl);
  }
  for (const h of Array.isArray(hosts) ? hosts : []) {
    if (!h) continue;
    const hk = String(hostKeyOf(h) || '').trim();
    const lbl = String(hostLabelOf(h) || h.name || hk).trim();
    if (!hk && !lbl) continue;
    add(lbl, hk || lbl, lbl);
    if (h.name && h.name !== lbl) add(h.name, hk || lbl, lbl);
    if (h.host) add(h.host, hk || lbl, lbl);
    if (hk && hk !== lbl) add(hk, hk, lbl);
  }
  return out;
}

/// 校验文件路径引用在编辑后的正文中是否仍属于同一主机且满足边界约束：
/// 1) 必须包含完整 `chip.path` 且左右边界闭合（如 `/etc/nginx.conf` 绝不误匹配 `/etc/nginx.conf.bak`）；
/// 2) 若正文里写成 `@其他主机:<path>`，且不存在属于原主机或裸路径的出现，则判定文件引用已换主机并剔除。
function filePathBelongsToChip(text, pathStr, chipHosts) {
  let idx = text.indexOf(pathStr);
  if (idx < 0) return false;
  while (idx >= 0) {
    const prevCh = idx > 0 ? text[idx - 1] : '';
    const nextCh = text.slice(idx + pathStr.length, idx + pathStr.length + 1);
    const leftOk = !prevCh || !/[A-Za-z0-9_.-]/.test(prevCh);
    const rightOk = !nextCh || !/[A-Za-z0-9_./~-]/.test(nextCh);
    if (leftOk && rightOk) {
      let matchedHere = true;
      if (chipHosts.length && idx > 0 && text[idx - 1] === ':') {
        const before = text.slice(0, idx - 1);
        const atIdx = before.lastIndexOf('@');
        if (atIdx >= 0) {
          const prefix = before.slice(atIdx + 1);
          // 同行且中间无第二个冒号/换行 → 属于 `@host:<path>` 语法
          if (!/[\r\n:]/.test(prefix)) {
            const boundHost = prefix.trim().toLowerCase();
            if (boundHost && !chipHosts.includes(boundHost)) {
              matchedHere = false;
            }
          }
        }
      }
      if (matchedHere) return true;
    }
    idx = text.indexOf(pathStr, idx + 1);
  }
  return false;
}

export function chipAnchorMatchesText(chip, text, { hosts = [], resolvedMentions = null } = {}) {
  if (!chip || !text) return false;
  const kind = chip.kind || (chip.path ? 'file' : 'host');
  if (kind === 'file' || kind === 'dir' || chip.path) {
    const chipHosts = [chip.hostName, chip.hostKey]
      .filter(Boolean)
      .map((s) => String(s).replace(/^@/, '').trim().toLowerCase());
    if (chip.path) {
      return filePathBelongsToChip(text, String(chip.path), chipHosts);
    }
    if (chip.label && chip.label !== chip.hostName && chip.label !== chip.hostKey) {
      return text.includes(String(chip.label));
    }
    return false;
  }
  if (kind === 'term' || kind === 'snap') {
    const needles = [chip.text, chip.label].filter(Boolean);
    return needles.some((n) => text.includes(String(n)));
  }
  // 主机 chip 必须与「最长主机名优先」解析出的 mentions 对齐，
  // 避免 `@Ops` 改成 `@Ops Server` 时仍残留旧 `Ops` chip。
  const hk = String(chip.hostKey || '').trim().toLowerCase();
  const lbl = String(chip.label || chip.hostName || '').replace(/^@/, '').trim().toLowerCase();
  const seed = [{ hostKey: chip.hostKey || chip.label || chip.hostName || '', label: chip.label || chip.hostName || chip.hostKey || '' }];
  const mentions = Array.isArray(resolvedMentions)
    ? resolvedMentions
    : resolveEditedMentions(seed, text, hosts);
  return mentions.some((m) => {
    const mKey = String(m?.hostKey || '').trim().toLowerCase();
    const mLbl = String(m?.label || '').replace(/^@/, '').trim().toLowerCase();
    if (hk && mKey) return mKey === hk;
    return !!(lbl && mLbl === lbl);
  });
}

/// 根据编辑后的正文重算 `@host` mentions：移除已删掉的旧主机，保留仍存在的（含多词主机名），
/// 并从 `hosts` 中补解析用户新输入的 `@主机`。
export function resolveEditedMentions(origMentions, text, hosts = []) {
  const candidates = buildHostCandidates(origMentions, hosts);
  const hits = findAtHostCandidates(text, candidates);
  if (!hits.length) return [];
  return dedupeMentionItems(hits.map((h) => ({ hostKey: h.hostKey, label: h.label })));
}

/// 判定一条（可能缺 `entry.mode` 的旧版）用户时间线条目在原历史/DOM 中是否属于 explain 模式。
export function isLegacyExplainUserEntry(entry, history, userOrdinal, totalUserEntries, userBubbles = []) {
  if (!entry) return false;
  if (entry.mode === 'explain') return true;
  // 先看同线程已渲染/回放的 DOM 气泡 dataset.aiMode
  if (Array.isArray(userBubbles) && userBubbles.length) {
    const domBubble = (entry.id ? userBubbles.find((b) => b?.dataset?.entryId === entry.id) : null)
      || userBubbles[userOrdinal]
      || null;
    if (domBubble?.dataset?.aiMode === 'explain') return true;
  }
  const list = Array.isArray(history) ? history : [];
  if (!list.length) return false;
  const raw = String(entry.text ?? '');
  const expected = explainPromptOf(raw);
  if (entry.id) {
    const byId = list.find((m) => m?.role === 'user' && m.entryId === entry.id);
    if (byId) return String(byId.content || '') === expected;
  }
  // 历史可能已被裁剪或移位：直接检查是否存在与本条原文匹配的 Explain 包装用户消息，不依赖位置索引。
  return list.some((m) => m?.role === 'user' && !isSummaryHistoryMsg(m) && String(m.content || '') === expected);
}

/// 当目标轮次缺失于 `thread.history`（如被压缩或裁剪）时，从 `entries.slice(0, entryIdx)` 重建前序 history，
/// 保留旧版 explain 条目的包装 prompt。
export function rebuildHistoryFromEntries(entriesSlice, prevHistory, userBubbles, trimAiHistory, thread) {
  const totalUsers = entriesSlice.filter(isUserTimelineEntry).length;
  let userOrd = 0;
  const nextHistory = [];
  for (const e of entriesSlice) {
    if (!e || (e.kind !== 'message' && e.kind !== 'text')) continue;
    if (e.role === 'assistant') {
      const body = String(e.text ?? '');
      if (body) nextHistory.push({ role: 'assistant', content: body });
    } else {
      const rawText = String(e.text ?? '');
      const isExplain = isLegacyExplainUserEntry(e, prevHistory, userOrd, totalUsers, userBubbles);
      userOrd += 1;
      const content = isExplain ? explainPromptOf(rawText) : rawText;
      nextHistory.push({ role: 'user', content, ...(e.id ? { entryId: e.id } : {}) });
    }
  }
  thread.history = nextHistory;
  trimAiHistory(thread);
  delete thread.compactedAt;
  thread.compactedTurns = 0;
}

/// 判定失败重发是否为「末尾失败回合」：
/// 只要 DOM 中不存在更晚的 `.ai-msg` 用户气泡，且 `thread.entries` 中在该用户条目之后
/// 不存在更晚的用户消息条目（允许本失败回合自身残留部分流式助手正文/工具条目），即为末尾回合。
export function isRetryTailTurn(thread, userBubble, rootNode) {
  const container = thread?.containerEl;
  const allMsgs = [...(container?.querySelectorAll?.('.ai-msg') || [])];
  const userIdxDom = allMsgs.indexOf(userBubble);
  if (userIdxDom >= 0) {
    if (allMsgs.slice(userIdxDom + 1).some((n) => n.dataset?.role === 'user')) return false;
  }
  let lastRootMsgIdx = -1;
  if (rootNode) {
    const directIdx = allMsgs.indexOf(rootNode);
    if (directIdx >= 0) {
      lastRootMsgIdx = directIdx;
    } else if (typeof rootNode.querySelectorAll === 'function') {
      const inner = [...(rootNode.querySelectorAll('.ai-msg') || [])];
      for (const n of inner) {
        const p = allMsgs.indexOf(n);
        if (p > lastRootMsgIdx) lastRootMsgIdx = p;
      }
    }
  }
  if (lastRootMsgIdx >= 0) {
    if (allMsgs.slice(lastRootMsgIdx + 1).some((n) => n.dataset?.role === 'user')) return false;
  }

  const entries = threadEntriesOf(thread);
  if (!entries.length) return true;
  const entryId = userBubble?.dataset?.entryId || '';
  let entryIdx = entryId ? entries.findIndex((e) => e?.id === entryId) : -1;
  if (entryIdx < 0 && !entryId) {
    const userBubbles = allMsgs.filter((n) => n.dataset?.role === 'user');
    const domPos = userBubbles.indexOf(userBubble);
    const ordinalFromEnd = domPos >= 0 ? userBubbles.length - domPos : -1;
    const userEntryIndices = [];
    for (let i = 0; i < entries.length; i += 1) {
      if (isUserTimelineEntry(entries[i])) userEntryIndices.push(i);
    }
    const mapped = ordinalFromEnd > 0 ? userEntryIndices.length - ordinalFromEnd : -1;
    if (mapped >= 0 && mapped < userEntryIndices.length) entryIdx = userEntryIndices[mapped];
  }
  if (entryIdx >= 0 && entries.slice(entryIdx + 1).some(isUserTimelineEntry)) return false;
  return true;
}
