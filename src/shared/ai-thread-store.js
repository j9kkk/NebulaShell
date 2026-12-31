// AI 会话的「双轨」数据模型与纯函数工具（无 DOM、无 IPC，可直接单测）。
//
// 双轨：
//   thread.history  — 只服务 LLM prompt 与自动压缩（role/content 消息数组，可被 compact 替换）
//   thread.entries  — 完整 UI 时间线（消息、折叠思考、工具步骤摘要、chip 元信息），只增不改
//
// 分开存的原因：`compactThread` 会用一段摘要替换掉较早的 history，如果 UI 也读
// history，切回历史会话时那段对话就「消失」了 —— 用户看到的是对话被吃掉。
// entries 永不参与压缩，切回时按需懒渲染。

export const DEFAULT_MAX_THREADS = 100;
export const MIN_MAX_THREADS = 20;
export const MAX_MAX_THREADS = 500;
/// 单条会话的 UI 时间线上限：足够覆盖一次长排查，又不至于让 ai-threads.json 无限膨胀。
export const MAX_ENTRIES_PER_THREAD = 400;

/// 与 Rust `ai_threads::clamp_max_threads` 同口径：缺省 100，越界夹到 20..=500。
export function normalizeMaxThreads(value, fallback = DEFAULT_MAX_THREADS) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(MAX_MAX_THREADS, Math.max(MIN_MAX_THREADS, Math.round(n)));
}

export function threadEntriesOf(thread) {
  if (!thread) return [];
  if (!Array.isArray(thread.entries)) thread.entries = [];
  return thread.entries;
}

let entrySeq = 0;

/// 追加一条 UI 时间线条目并返回它。超出上限时丢最旧的（连同其配对消息不追）。
export function pushThreadEntry(thread, entry) {
  if (!thread || !entry) return null;
  const list = threadEntriesOf(thread);
  const seq = ++entrySeq;
  const item = {
    id: entry.id || `e-${Date.now().toString(36)}-${seq}`,
    at: entry.at || Date.now(),
    kind: entry.kind || 'text',
    ...entry,
  };
  list.push(item);
  if (list.length > MAX_ENTRIES_PER_THREAD) {
    list.splice(0, list.length - MAX_ENTRIES_PER_THREAD);
  }
  return item;
}

/// 会话涉及的主机键（scope 优先；旧会话退化到 hostId）。
export function threadHostKeys(thread) {
  if (!thread) return [];
  const sc = Array.isArray(thread.scope) ? thread.scope.filter(Boolean) : [];
  if (sc.length) return [...new Set(sc)];
  return thread.hostId ? [thread.hostId] : [];
}

/// 一条 thread 里可被搜索的所有文本片：标题之外主要是正文 / 命令 / 思考。
export function threadSearchCorpus(thread, hosts = [], hostLabelOf = null) {
  if (!thread) return [];
  const chunks = [];
  if (thread.title) chunks.push({ where: 'title', text: String(thread.title) });
  for (const key of threadHostKeys(thread)) {
    const h = (hosts || []).find((x) => (x.__key || x.id || x.name) === key) || null;
    const label = (hostLabelOf && h ? hostLabelOf(h) : null) || (h && (h.name || h.host)) || key;
    chunks.push({ where: 'host', text: String(label) });
    if (h && h.host) chunks.push({ where: 'host', text: String(h.host) });
  }
  const history = Array.isArray(thread.history) ? thread.history : [];
  for (const msg of history) {
    const text = messageText(msg);
    if (text) chunks.push({ where: 'body', text });
  }
  for (const entry of threadEntriesOf(thread)) {
    if (entry.text) chunks.push({ where: entry.kind === 'tool' ? 'command' : 'body', text: String(entry.text) });
    if (entry.thinking) chunks.push({ where: 'body', text: String(entry.thinking) });
    if (entry.command) chunks.push({ where: 'command', text: String(entry.command) });
    if (entry.title) chunks.push({ where: 'body', text: String(entry.title) });
  }
  return chunks;
}

function messageText(msg) {
  if (!msg) return '';
  const c = msg.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c.map((p) => (typeof p === 'string' ? p : (p && (p.text || p.content)) || '')).join(' ');
  }
  return '';
}

/// 生成 1 行省略片段：命中词前后各留一点上下文，UI 再对 match 加 <mark>。
export function buildSnippet(text, query, radius = 34) {
  const raw = String(text || '').replace(/\s+/g, ' ').trim();
  const q = String(query || '').trim();
  if (!raw) return { text: '', before: '', match: '', after: '' };
  if (!q) {
    const cut = Array.from(raw);
    return {
      text: cut.length > 70 ? cut.slice(0, 70).join('') + '…' : raw,
      before: cut.length > 70 ? cut.slice(0, 70).join('') + '…' : raw,
      match: '',
      after: '',
    };
  }
  const idx = raw.toLowerCase().indexOf(q.toLowerCase());
  if (idx < 0) {
    const cut = Array.from(raw);
    return {
      text: cut.length > 70 ? cut.slice(0, 70).join('') + '…' : raw,
      before: cut.length > 70 ? cut.slice(0, 70).join('') + '…' : raw,
      match: '',
      after: '',
    };
  }
  const start = Math.max(0, idx - radius);
  const end = Math.min(raw.length, idx + q.length + radius);
  const before = (start > 0 ? '…' : '') + raw.slice(start, idx);
  const match = raw.slice(idx, idx + q.length);
  const after = raw.slice(idx + q.length, end) + (end < raw.length ? '…' : '');
  return { text: before + match + after, before, match, after };
}

/// 漏斗筛选：
///  - all     全部
///  - host    当前主机（交集命中：线程 scope 与当前作用域/终端有交集即算）
///  - chat    纯对话（scope 为空）
///  - pinned  已置顶
export function matchesThreadFilter(thread, filter, { currentKeys = [] } = {}) {
  switch (filter) {
    case 'host': {
      const keys = threadHostKeys(thread);
      const cur = new Set((currentKeys || []).filter(Boolean));
      if (!cur.size) return false;
      return keys.some((k) => cur.has(k));
    }
    case 'chat':
      return threadHostKeys(thread).length === 0;
    case 'pinned':
      return !!thread?.pinned;
    default:
      return true;
  }
}

/// 搜索 + 筛选的统一入口。返回 { list, total, active, rows }：
///   - rows[i] = { thread, snippet, where }
///   - active 为 true 时抽屉头显示「命中数 / 总数」
export function filterThreads(threads, {
  query = '',
  filter = 'all',
  currentKeys = [],
  hosts = [],
  hostLabelOf = null,
} = {}) {
  const all = Array.isArray(threads) ? threads : [];
  const q = String(query || '').trim();
  const active = !!q || filter !== 'all';
  const rows = [];
  for (const thread of all) {
    if (!matchesThreadFilter(thread, filter, { currentKeys })) continue;
    if (!q) {
      rows.push({ thread, snippet: null, where: '' });
      continue;
    }
    const corpus = threadSearchCorpus(thread, hosts, hostLabelOf);
    const hit = corpus.find((c) => c.text.toLowerCase().includes(q.toLowerCase()));
    if (!hit) continue;
    rows.push({ thread, snippet: buildSnippet(hit.text, q), where: hit.where });
  }
  return { rows, list: rows.map((r) => r.thread), total: all.length, active };
}

/// UI → 持久化：只留可序列化字段（DOM 引用、request holder、容器节点全部剔除）。
export function snapshotThread(thread) {
  if (!thread) return null;
  return {
    id: thread.id,
    title: thread.title || '新对话',
    autoTitle: !!thread.autoTitle,
    ...(thread.manualTitle ? { manualTitle: true } : {}),
    pinned: !!thread.pinned,
    scope: Array.isArray(thread.scope) ? [...thread.scope] : [],
    hostId: thread.hostId || null,
    hostName: thread.hostName || null,
    execMode: thread.execMode || 'manual',
    createdAt: thread.createdAt || Date.now(),
    updatedAt: thread.updatedAt || Date.now(),
    history: Array.isArray(thread.history) ? thread.history : [],
    entries: threadEntriesOf(thread),
  };
}

/// 持久化 → UI：容器按需创建（懒渲染），不在这里碰 DOM。
export function hydrateThread(raw) {
  if (!raw || !raw.id) return null;
  return {
    id: String(raw.id),
    title: raw.title || '新对话',
    autoTitle: raw.autoTitle !== false,
    manualTitle: !!raw.manualTitle,
    pinned: !!raw.pinned,
    scope: Array.isArray(raw.scope) ? [...raw.scope] : [],
    hostId: raw.hostId || null,
    hostName: raw.hostName || null,
    execMode: raw.execMode || 'manual',
    createdAt: raw.createdAt || Date.now(),
    updatedAt: raw.updatedAt || Date.now(),
    history: Array.isArray(raw.history) ? raw.history : [],
    entries: Array.isArray(raw.entries) ? raw.entries : [],
    containerEl: null,
    req: null,
    draft: '',
    unread: false,
    scroll: { top: 0, pinned: true },
  };
}

export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

const KIND_LABEL = {
  text: '',
  thinking: '思考',
  tool: '工具',
  chip: '引用',
};

function entryLines(entry) {
  if (!entry) return [];
  const out = [];
  if (entry.kind === 'thinking' && entry.text) {
    out.push('> 思考：' + String(entry.text).replace(/\n/g, '\n> '));
  } else if (entry.kind === 'tool') {
    const head = `* 工具：${entry.name || entry.command || '调用'}`;
    out.push(head);
    if (entry.command) out.push('```bash\n' + entry.command + '\n```');
    if (entry.text) out.push(entry.text);
  } else if (entry.kind === 'chip') {
    out.push(`> 引用：${entry.label || entry.text || ''}`);
  } else if (entry.text) {
    out.push(entry.text);
  }
  return out;
}

/// 导出 Markdown：优先用 entries（含思考/工具/引用），没有则退回 history。
export function threadToMarkdown(thread) {
  if (!thread) return '';
  const lines = [`# ${thread.title || '新对话'}`, ''];
  const hosts = threadHostKeys(thread);
  const meta = [];
  if (hosts.length) meta.push(`主机：${hosts.join('、')}`);
  if (thread.createdAt) meta.push(`创建：${new Date(thread.createdAt).toLocaleString('zh-CN')}`);
  if (meta.length) lines.push(meta.join(' · '), '');
  const entries = threadEntriesOf(thread);
  if (entries.length) {
    for (const entry of entries) {
      if (entry.kind === 'message' && entry.role) {
        lines.push(entry.role === 'user' ? '## 我' : '## AI', '');
        lines.push(String(entry.text ?? ''), '');
        continue;
      }
      const body = entryLines(entry);
      if (body.length) lines.push(...body, '');
    }
  } else {
    for (const msg of Array.isArray(thread.history) ? thread.history : []) {
      const text = messageText(msg);
      if (!text) continue;
      lines.push(msg.role === 'user' ? '## 我' : '## AI', '', text, '');
    }
  }
  return lines.join('\n').trim() + '\n';
}

/// 会话摘要行（抽屉行「N 条对话」按真实条目算，不用被压缩过的 history 长度）。
export function threadMessageCount(thread) {
  const entries = threadEntriesOf(thread).filter((e) => e.kind === 'message' || e.kind === 'text');
  if (entries.length) return entries.length;
  return Array.isArray(thread?.history) ? thread.history.length : 0;
}

/// 可导出文件名（与 Rust `ai_threads::export_default_name` 同口径）。
export function threadExportName(title) {
  const clean = String(title || '').replace(/[/\\:*?"<>|\r\n\t]/g, '-').trim().replace(/^-+|-+$/g, '').trim();
  return (clean || 'ai-thread') + '.md';
}

export { KIND_LABEL };
